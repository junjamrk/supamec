import { Output, generateText, streamText } from 'ai';
import type { z } from 'zod';
import { isAutomatedSystemNotification } from '../funnel.js';
import { LanguageModelHub, ModelBudgetExceededError } from './ai-sdk-plane.js';
import type {
  LogicalModelRole,
  ModelDescriptor,
  RoleModelOverrides,
  RoleRouteBinding,
  RoleRouteTarget,
} from './types.js';

const PREFERRED_FAST_PATTERNS: RegExp[] = [
  /^aiden\/.*deepseek.*(?:v3|chat|fast)/i,
  /^supamec\/.*deepseek.*(?:v3|chat|fast)/i,
  /deepseek.*(?:v3|chat)/i,
  /deepseek/i,
];

const PREFERRED_DEEP_MODELS = [
  'Aiden/pro-gpt-6.1-sol',
  'Aiden/gpt-6.1-sol',
  'Gateway/gpt-6.1-sol',
  'Aiden/pro-gpt-6-astra',
  'Aiden/gpt-6-astra',
  'Traex/GPT-6-Astra',
];

function pickCatalogModelByPatterns(models: ModelDescriptor[], patterns: RegExp[]): string | null {
  for (const re of patterns) {
    const hit = models.find((m) => !m.isCustom && re.test(m.id));
    if (hit) return hit.id;
  }
  for (const re of patterns) {
    const hit = models.find((m) => re.test(m.id));
    if (hit) return hit.id;
  }
  return null;
}

function pickPreferredDeepModel(models: ModelDescriptor[]): string | null {
  const byId = new Map(models.map((m) => [m.id.toLowerCase(), m.id]));
  for (const pref of PREFERRED_DEEP_MODELS) {
    const found = byId.get(pref.toLowerCase());
    if (found) return found;
  }
  const anySol = models.find((m) => /6\.1.*sol/i.test(m.id));
  if (anySol) return anySol.id;
  const anyAstra = models.find((m) => !m.isCustom && /astra/i.test(m.id));
  return anyAstra?.id ?? null;
}

function extractFirstJsonBlock(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  const firstBrace = trimmed.indexOf('{');
  const firstBracket = trimmed.indexOf('[');
  let start = -1;
  if (firstBrace >= 0 && firstBracket >= 0) start = Math.min(firstBrace, firstBracket);
  else start = Math.max(firstBrace, firstBracket);
  if (start >= 0) {
    const endBrace = trimmed.lastIndexOf('}');
    const endBracket = trimmed.lastIndexOf(']');
    const end = Math.max(endBrace, endBracket);
    if (end > start) return trimmed.slice(start, end + 1);
  }
  return trimmed;
}

export interface RoleRouterOptions {
  hub: LanguageModelHub;
  roleBindings?: Partial<Record<LogicalModelRole, RoleRouteBinding>>;
  roleOverrides?: RoleModelOverrides;
  defaultProviderId?: string;
  defaultFastModel?: string;
  defaultDeepModel?: string;
}

export interface RoleTextResult {
  text: string;
  providerId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  usedFallback: boolean;
}

export interface RoleStructuredResult<T> {
  object: T;
  providerId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  usedFallback: boolean;
}

/**
 * Logical Role Router (`fast` / `deep` / `judge` / `coding`).
 *
 * Business modules ONLY ask for logical roles — never concrete provider IDs or model names.
 * Supports explicit bindings, automatic `deepseek` (fast) + `gpt-6.1-sol` (deep) discovery
 * on `local-gateway`, ordered fallback chains, and resilient Zod structured output.
 */
export class RoleRouter {
  private readonly hub: LanguageModelHub;
  private readonly bindings = new Map<LogicalModelRole, RoleRouteBinding>();
  private readonly defaultProviderId: string;
  private readonly defaultFastModel: string;
  private readonly defaultDeepModel: string;
  private discoveredCatalog: ModelDescriptor[] | null = null;

  constructor(opts: RoleRouterOptions) {
    this.hub = opts.hub;
    this.defaultProviderId = opts.defaultProviderId ?? 'local-gateway';
    this.defaultFastModel = opts.defaultFastModel ?? 'Aiden/deepseek-v3';
    this.defaultDeepModel = opts.defaultDeepModel ?? 'Aiden/pro-gpt-6.1-sol';

    if (opts.roleOverrides) {
      if (opts.roleOverrides.fast ?? opts.roleOverrides.triage) {
        this.bindings.set('fast', { primary: (opts.roleOverrides.fast ?? opts.roleOverrides.triage)! });
      }
      if (opts.roleOverrides.deep ?? opts.roleOverrides.chat) {
        this.bindings.set('deep', { primary: (opts.roleOverrides.deep ?? opts.roleOverrides.chat)! });
      }
      if (opts.roleOverrides.judge) {
        this.bindings.set('judge', { primary: opts.roleOverrides.judge });
      }
      if (opts.roleOverrides.coding ?? opts.roleOverrides.code) {
        this.bindings.set('coding', { primary: (opts.roleOverrides.coding ?? opts.roleOverrides.code)! });
      }
    }

    for (const [role, binding] of Object.entries(opts.roleBindings ?? {}) as Array<
      [LogicalModelRole, RoleRouteBinding | undefined]
    >) {
      if (binding) {
        this.bindings.set(role, binding);
      }
    }
  }

  getHub(): LanguageModelHub {
    return this.hub;
  }

  setRoleBinding(role: LogicalModelRole, binding: RoleRouteBinding): void {
    this.bindings.set(role, binding);
  }

  getRoleBinding(role: LogicalModelRole): RoleRouteBinding | undefined {
    return this.bindings.get(role);
  }

  /** Refreshes live model catalog from `local-gateway` so `deepseek` and `gpt-6.1-sol` slugs auto-bind. */
  async refreshCatalogDiscovery(): Promise<ModelDescriptor[]> {
    try {
      this.discoveredCatalog = await this.hub.getLocalGatewayAdapter().listModels();
    } catch {
      this.discoveredCatalog = [];
    }
    return this.discoveredCatalog;
  }

  async resolveRouteChain(role: LogicalModelRole): Promise<RoleRouteTarget[]> {
    const explicit = this.bindings.get(role);
    if (explicit) {
      return [explicit.primary, ...(explicit.fallbacks ?? [])];
    }

    if (this.defaultProviderId === 'local-gateway' && this.discoveredCatalog === null) {
      await this.refreshCatalogDiscovery();
    }
    const catalog = this.discoveredCatalog ?? [];
    const deepSlug = pickPreferredDeepModel(catalog) ?? this.defaultDeepModel;
    const fastSlug = pickCatalogModelByPatterns(catalog, PREFERRED_FAST_PATTERNS) ?? this.defaultFastModel;

    if (role === 'fast') {
      const chain: RoleRouteTarget[] = [{ providerId: this.defaultProviderId, model: fastSlug }];
      if (deepSlug !== fastSlug) {
        chain.push({ providerId: this.defaultProviderId, model: deepSlug });
      }
      return chain;
    }

    // `deep`, `judge`, and `coding` default to flagship reasoning model (`gpt-6.1-sol` -> `gpt-6-astra`)
    const chain: RoleRouteTarget[] = [{ providerId: this.defaultProviderId, model: deepSlug }];
    if (deepSlug !== 'Aiden/pro-gpt-6-astra') {
      chain.push({ providerId: this.defaultProviderId, model: 'Aiden/pro-gpt-6-astra' });
    }
    return chain;
  }

  async generateText(
    role: LogicalModelRole,
    opts: {
      system?: string;
      prompt: string;
      temperature?: number;
      maxOutputTokens?: number;
      abortSignal?: AbortSignal;
    },
  ): Promise<RoleTextResult> {
    const chain = await this.resolveRouteChain(role);
    let lastError: unknown;

    for (let idx = 0; idx < chain.length; idx++) {
      const target = chain[idx]!;
      try {
        const model = this.hub.resolveModel(target.providerId, target.model, role);
        const res = await generateText({
          model,
          system: opts.system,
          prompt: opts.prompt,
          temperature: opts.temperature,
          maxOutputTokens: opts.maxOutputTokens,
          abortSignal: opts.abortSignal,
        });
        return {
          text: res.text,
          providerId: target.providerId,
          model: target.model,
          inputTokens: res.usage?.inputTokens ?? 0,
          outputTokens: res.usage?.outputTokens ?? 0,
          usedFallback: idx > 0,
        };
      } catch (err) {
        if (err instanceof ModelBudgetExceededError) throw err;
        lastError = err;
      }
    }

    throw lastError instanceof Error ? lastError : new Error(`All routes failed for role ${role}`);
  }

  async streamText(
    role: LogicalModelRole,
    opts: {
      system?: string;
      prompt: string;
      temperature?: number;
      maxOutputTokens?: number;
      abortSignal?: AbortSignal;
    },
  ) {
    const chain = await this.resolveRouteChain(role);
    const target = chain[0]!;
    const model = this.hub.resolveModel(target.providerId, target.model, role);
    return streamText({
      model,
      system: opts.system,
      prompt: opts.prompt,
      temperature: opts.temperature,
      maxOutputTokens: opts.maxOutputTokens,
      abortSignal: opts.abortSignal,
    });
  }

  /**
   * Generates a Zod-validated structured object (`all-or-nothing` barrier).
   * Tries native AI SDK `Output.object({ schema })` first, then falls back cleanly to
   * JSON prompt + fence extraction + `schema.parse()` for providers without `json_schema` support.
   */
  async generateStructured<T>(
    role: LogicalModelRole,
    opts: {
      schema: z.ZodType<T>;
      schemaHint?: string;
      system?: string;
      prompt: string;
      temperature?: number;
      maxOutputTokens?: number;
      abortSignal?: AbortSignal;
    },
  ): Promise<RoleStructuredResult<T>> {
    const chain = await this.resolveRouteChain(role);
    let lastError: unknown;

    for (let idx = 0; idx < chain.length; idx++) {
      const target = chain[idx]!;
      const model = this.hub.resolveModel(target.providerId, target.model, role);
      try {
        const res = await generateText({
          model,
          output: Output.object({ schema: opts.schema }),
          system: opts.system,
          prompt: opts.prompt,
          temperature: opts.temperature ?? 0,
          maxOutputTokens: opts.maxOutputTokens,
          abortSignal: opts.abortSignal,
        });
        return {
          object: res.output,
          providerId: target.providerId,
          model: target.model,
          inputTokens: res.usage?.inputTokens ?? 0,
          outputTokens: res.usage?.outputTokens ?? 0,
          usedFallback: idx > 0,
        };
      } catch (structuredErr) {
        if (structuredErr instanceof ModelBudgetExceededError) throw structuredErr;
        // Fallback for endpoints (e.g. certain DeepSeek / compatible proxies) that reject strict json_schema
        try {
          const jsonSystem = [
            opts.system ?? '',
            'You MUST respond with ONLY a single valid JSON object matching the required schema. Do not include commentary.',
            opts.schemaHint ? `Required JSON shape: ${opts.schemaHint}` : '',
          ]
            .filter(Boolean)
            .join('\n\n');
          const rawRes = await generateText({
            model,
            system: jsonSystem,
            prompt: opts.prompt,
            temperature: opts.temperature ?? 0,
            maxOutputTokens: opts.maxOutputTokens,
            abortSignal: opts.abortSignal,
          });
          const extracted = extractFirstJsonBlock(rawRes.text);
          const parsedJson: unknown = JSON.parse(extracted);
          const validated = opts.schema.parse(parsedJson);
          return {
            object: validated,
            providerId: target.providerId,
            model: target.model,
            inputTokens: rawRes.usage?.inputTokens ?? 0,
            outputTokens: rawRes.usage?.outputTokens ?? 0,
            usedFallback: idx > 0,
          };
        } catch (fallbackErr) {
          if (fallbackErr instanceof ModelBudgetExceededError) throw fallbackErr;
          lastError = fallbackErr;
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error(`Structured generation failed across all routes for role ${role}`);
  }
}

// ============================================================================
// L0 Deterministic Script Sieve (< 1ms, extensible rules, zero LLM cost)
// ============================================================================

export type L0VerdictKind =
  | 'drop_noise'
  | 'pure_ack'
  | 'soft_commitment'
  | 'direct_hit'
  | 'needs_fast_check';

export interface L0SignalEnvelope {
  chatId: string;
  chatType: 'p2p' | 'group' | 'topic' | string;
  chatName?: string;
  senderId?: string;
  senderName?: string;
  senderType?: string;
  text: string;
  isSelf: boolean;
  isAtMe: boolean;
  isReplyToMe?: boolean;
  isPinnedTracked?: boolean;
  isMuted?: boolean;
  occurredAt: number;
}

export interface L0DictionaryContext {
  ownedModuleAliases: string[];
  ownedSymbols: string[];
  activeMrIds: string[];
  activeMeegoIds: string[];
  socChatIds?: string[];
  myNames?: string[];
}

export interface L0SieveVerdict {
  kind: L0VerdictKind;
  reasons: string[];
  matchedKeys: string[];
  ruleId: string;
}

export interface CustomL0Rule {
  id: string;
  evaluate: (signal: L0SignalEnvelope, dict: L0DictionaryContext) => L0SieveVerdict | null;
}

export const SOC_BUG_MESSAGE_RE =
  /(?:\bsoc\b|安全漏洞|漏洞工单|cve-\d{4}-\d+|meego\.(?:feishu\.cn|larkoffice\.com)\/[^\s]+(?:issue|bug|story)|bug\s*单|缺陷单)/i;

export const CORPORATE_BOT_NOTIFICATION_RE =
  /(?:飞连|seal\b|vpn\b|database\s*alarm|\balarm\b|告警|监控|\bmonitor\b|通知助手|消息通知|系统通知|系统消息|提醒|小助手|群助手|服务台|机器人|\bbot\b|审批|考勤|打卡|日程|日历|云文档|妙记|邮箱助手|订阅|日报|周报|月报|巡检|流水线|构建(?:成功|失败)|发布单|变更单|变更周知|周知群|全员|公告|任务创建|状态变更|登录通知|连接通知|byteconf|bytecycle|bytecloud|bytebrain|bytedoc|argos|grafana|sentry|gitlab|codebase\s*bot|it\s*服务|安全中心|资产|权限申请)/i;

const PURE_ACK_RE =
  /^(?:收到|好的?|好嘞|ok|okay|嗯+|哈哈+|666|辛苦了?|谢谢|多谢|感谢|明白|了解|没问题|👍|👌|🙏|\+1)+[。.!！~～\s]*$/i;
const SOFT_COMMITMENT_RE =
  /^(?:我看(?:一下|下|看)|我查(?:一下|下)|稍后(?:回|看|同步)|晚点(?:回|看|给)|等下看|我跟进下)[。.!！~～\s]*$/i;
const RND_DISCUSSION_CUE_RE =
  /(?:接口|字段|超时|报错|回滚|灰度|上线|发布|压测|延迟|p99|ci|mr|pr|idl|thrift|proto|schema|鉴权|偶现|死锁|oom|panic|迁移|排期|阻塞|挂了)/i;

/**
 * Tier-0 Engineering Script Coarse Sieve (`工程脚本粗筛 < deepseek < gpt6.1sol`).
 *
 * Works out-of-the-box with built-in deterministic rules and allows optional user/config
 * rule extensions (`registerRule`) without requiring configuration.
 */
export class L0ScriptSieve {
  private readonly customRules: CustomL0Rule[] = [];

  registerRule(rule: CustomL0Rule): void {
    const idx = this.customRules.findIndex((r) => r.id === rule.id);
    if (idx >= 0) this.customRules[idx] = rule;
    else this.customRules.push(rule);
  }

  evaluate(signal: L0SignalEnvelope, dict: L0DictionaryContext): L0SieveVerdict {
    const text = (signal.text ?? '').trim();
    if (!text) {
      if (signal.chatType === 'p2p' && !signal.isSelf) {
        return {
          kind: 'direct_hit',
          reasons: ['p2p_direct', 'p2p_media_or_attachment'],
          matchedKeys: [],
          ruleId: 'builtin:p2p_media',
        };
      }
      return { kind: 'drop_noise', reasons: ['empty_message'], matchedKeys: [], ruleId: 'builtin:empty' };
    }

    // 1. Optional user-extensible rules run first if registered
    for (const rule of this.customRules) {
      const hit = rule.evaluate(signal, dict);
      if (hit) return hit;
    }

    const rawChatId = signal.chatId.replace(/^lark:/, '').trim();
    const isSocChat = Boolean(
      dict.socChatIds?.some((cid) => {
        const clean = cid.replace(/^lark:/, '').trim();
        return Boolean(clean && clean === rawChatId);
      }),
    );
    const trimmedChatName = (signal.chatName ?? '').trim();
    const isRawOcChat = /^oc_[a-z0-9_]{8,}$/i.test(trimmedChatName);
    const lower = text.toLowerCase();
    const mentionsMyName = Boolean(
      dict.myNames?.some((n) => {
        const clean = n.trim().toLowerCase();
        return clean.length >= 2 && lower.includes(clean);
      }),
    );
    const hasSocBugCue =
      SOC_BUG_MESSAGE_RE.test(text) ||
      Boolean(trimmedChatName && !isRawOcChat && /(?:\bsoc\b|漏洞工单|安全漏洞|bug\s*单)/i.test(trimmedChatName));

    // 1b. First-class SOC / Bug / Meego tickets (even when delivered by a bot or into an unnamed `oc_...` chat!)
    if (
      !signal.isSelf &&
      !PURE_ACK_RE.test(text) &&
      ((isSocChat && (hasSocBugCue || text.length >= 4)) ||
        (hasSocBugCue &&
          (signal.isAtMe ||
            signal.isReplyToMe ||
            mentionsMyName ||
            isRawOcChat ||
            signal.chatType === 'p2p')))
    ) {
      return {
        kind: 'direct_hit',
        reasons: ['soc_bug_alert'],
        matchedKeys: ['soc_bug'],
        ruleId: 'builtin:soc_bug',
      };
    }

    // 2. Automated system/bot notifications in BOTH P2P and group chats (unless explicitly @me or naming user!)
    //    Fixes P2P corporate bots (`飞连 VPN`, `Database Alarm`, `任务创建提醒`, `审批`) generating bogus "收到" drafts!
    const isBotLike =
      isAutomatedSystemNotification(text, signal.senderId, signal.senderType, signal.chatName) ||
      CORPORATE_BOT_NOTIFICATION_RE.test(trimmedChatName) ||
      CORPORATE_BOT_NOTIFICATION_RE.test(signal.senderName ?? '') ||
      /^(?:\[(?:卡片|系统消息|通知|交互卡片)\]|.*(?:连接通知|登录通知|任务创建提醒|Database\s*Alarm))/i.test(text);

    if (!signal.isAtMe && !mentionsMyName && !signal.isSelf && isBotLike) {
      return {
        kind: 'drop_noise',
        reasons: ['automated_bot_notification'],
        matchedKeys: [],
        ruleId: 'builtin:bot_noise',
      };
    }

    // 3. Distinguish pure ack ("收到/👍") vs soft commitment ("我看下") per commitment ledger spec
    if (SOFT_COMMITMENT_RE.test(text)) {
      return {
        kind: 'soft_commitment',
        reasons: ['soft_commitment_phrase'],
        matchedKeys: [],
        ruleId: 'builtin:soft_commitment',
      };
    }
    if (PURE_ACK_RE.test(text) && !signal.isAtMe) {
      return {
        kind: 'pure_ack',
        reasons: ['pure_acknowledgement'],
        matchedKeys: [],
        ruleId: 'builtin:pure_ack',
      };
    }

    // 4. Direct deterministic hits: P2P, @me, reply-to-me, named-me, or exact module/symbol/MR/Meego dictionary hit
    const directReasons: string[] = [];
    const matchedKeys: string[] = [];
    if (signal.chatType === 'p2p') directReasons.push('p2p_direct');
    if (signal.isAtMe) directReasons.push('at_me');
    if (signal.isReplyToMe) directReasons.push('reply_to_me');
    if (mentionsMyName) directReasons.push('named_me');
    for (const mod of dict.ownedModuleAliases) {
      if (mod.length >= 2 && lower.includes(mod.toLowerCase())) {
        directReasons.push('owned_module_alias');
        matchedKeys.push(`module:${mod}`);
      }
    }
    for (const sym of dict.ownedSymbols) {
      if (sym.length >= 4 && text.includes(sym)) {
        directReasons.push('owned_code_symbol');
        matchedKeys.push(`symbol:${sym}`);
      }
    }
    for (const mr of dict.activeMrIds) {
      if (mr && lower.includes(mr.toLowerCase())) {
        directReasons.push('active_mr');
        matchedKeys.push(`mr:${mr}`);
      }
    }
    for (const meego of dict.activeMeegoIds) {
      if (meego && lower.includes(meego.toLowerCase())) {
        directReasons.push('active_meego');
        matchedKeys.push(`meego:${meego}`);
      }
    }

    if (directReasons.length > 0) {
      return {
        kind: 'direct_hit',
        reasons: directReasons,
        matchedKeys,
        ruleId: 'builtin:direct_hit',
      };
    }

    // 5. Muted unpinned group without any direct/dictionary hit -> drop immediately at L0
    if (signal.isMuted && !signal.isPinnedTracked) {
      return {
        kind: 'drop_noise',
        reasons: ['muted_group_unmatched'],
        matchedKeys: [],
        ruleId: 'builtin:muted_drop',
      };
    }

    // 6. Pinned-tracked chat or engineering discussion cue in active group -> escalate to L1 (`fast` / deepseek)
    if (signal.isPinnedTracked || RND_DISCUSSION_CUE_RE.test(text)) {
      return {
        kind: 'needs_fast_check',
        reasons: [signal.isPinnedTracked ? 'pinned_tracked_chat' : 'rnd_discussion_cue'],
        matchedKeys: [],
        ruleId: 'builtin:escalate_fast',
      };
    }

    return {
      kind: 'drop_noise',
      reasons: ['unmatched_group_chatter'],
      matchedKeys: [],
      ruleId: 'builtin:group_chatter_drop',
    };
  }
}
