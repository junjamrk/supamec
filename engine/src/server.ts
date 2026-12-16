import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, extname, join, resolve, sep } from 'node:path';
import type { AttentionEngine } from './attention.js';
import type { AutonomyEngine } from './autonomy.js';
import type { EventBus } from './bus.js';
import type { CardStore } from './cards.js';
import { formatDay, type SpyDb } from './db.js';
import type { ActOnMatterRequest, DelegationEngine } from './delegation.js';
import type { ActionExecutor, ExtendedContinuationHandler } from './execute.js';
import type { PerceptionFunnel } from './funnel.js';
import type { MeetingControlRequest, MeetingRoomCoordinator } from './jobs/meeting.js';
import type { KnowledgeEngine } from './knowledge.js';
import {
  formatErrorMeta,
  getGlobalLogger,
  type LogLevel,
  type SpyLogger,
} from './logger.js';
import { MEMORY_FILE_NAMES, type BootstrapReport, type MemoryFileName, type MemoryManager } from './memory.js';
import type { EngineeringPulseService } from './pulse.js';
import type { CodexLaunchPlan, ProviderManager } from './providers/index.js';
import { LanguageModelHub, RoleRouter } from './providers/index.js';
import { handleTwinV1HttpRequest, TwinV1Service } from './twin-v1/index.js';
import type { CodexAppServerRuntime } from './runner/app-server.js';
import type { CodexCleanupReport } from './runner/codex-isolation.js';
import type { FeishuMirrorSync } from './sensors/feishu-sync.js';
import type { LarkChatOpsSensor, LarkChatOpsStatus } from './sensors/lark-chat-ops.js';
import type { TwinAgent } from './twin.js';
import type { FeishuMinutesPipeline } from './voice/feishu-minutes.js';
import type { VoiceConfig, VoiceEngineStatus } from './voice/asr-pipeline.js';
import type {
  A2UICommandKind,
  AutonomyDirection,
  AutonomyPreset,
  Card,
  CardChannel,
  CardState,
  DelegationMode,
  DelegationRuleInput,
  ExecuteRequest,
  GhostLarkCapabilities,
  GrantKind,
  JobRecord,
  LiveWatcherAction,
  LiveWatcherOrigin,
  LiveWatcherSourceKind,
  LiveWatcherStatus,
  MatterCategory,
  NotifierPort,
  PlatformConnectorKind,
  RadarSignalDecision,
  SessionKind,
  TranscriptEntry,
  UnpackedContextCard,
  UserProfileTrait,
  UserStateSnapshot,
  WhisperEntry,
  WhisperIcon,
  WhisperKind,
} from './types.js';

export function formatJobDisplayTitle(job: JobRecord): string {
  const res = job.result ?? {};
  if (typeof res.display_title === 'string' && res.display_title.trim()) {
    return res.display_title.trim();
  }
  if (typeof res.title === 'string' && res.title.trim()) {
    const t = res.title.trim();
    if (job.scenario === 's6_steward') return `需求管家：${t.slice(0, 24)}`;
    if (job.scenario === 's5_spec') return `需求开发：${t.slice(0, 24)}`;
    if (job.scenario === 's3_meego') return `修 Bug：${t.slice(0, 24)}`;
    return t.slice(0, 28);
  }
  const specSess = res.spec_session as { title?: string } | undefined;
  if (typeof specSess?.title === 'string' && specSess.title.trim()) {
    return `需求开发：${specSess.title.trim().slice(0, 24)}`;
  }
  const pw = res.pending_work as Record<string, unknown> | undefined;
  if (pw?.kind === 's3_meego') {
    const push = pw.push as { item_id?: string } | undefined;
    if (push?.item_id) return `修 Meego#${push.item_id}`;
  }
  if (pw?.kind === 's2_soc') {
    const alert = pw.alert as { service?: string; rule_id?: string } | undefined;
    if (alert?.service) return `排查告警：${alert.service}`;
  }
  if (pw?.kind === 's1_reply') {
    const msg = pw.msg as { sender_name?: string } | undefined;
    if (msg?.sender_name) return `起草回复：${msg.sender_name}`;
  }
  const meegoMatch = job.thread_key.match(/^meego:(.+)$/);
  if (meegoMatch?.[1]) return `修 Meego#${meegoMatch[1]}`;
  switch (job.scenario) {
    case 's1_reply':
      return '起草飞书回复';
    case 's2_soc':
      return job.service ? `排查告警：${job.service}` : '排查线上告警';
    case 's3_meego':
      return job.service ? `修 Bug（${job.service}）` : '自动修 Bug';
    case 's4_meeting':
      return '会议静默监听';
    case 's5_spec':
      return '需求 Spec 推进';
    case 's6_steward':
      return 'E2E 需求管家';
    default:
      return '分身后台任务';
  }
}

export type HandoffStreamer = (
  threadId: string,
  text: string,
  cwd: string,
  onChunk: (chunk: string) => void,
) => Promise<{ ok: boolean; output?: string; error?: string }>;

export interface EarMeetingStatus {
  meeting_id?: string;
  ok: boolean;
  alert?: string;
  ended?: boolean;
  updated_at: number;
}

export interface SpyServerDeps {
  logger?: SpyLogger;
  providerManager?: ProviderManager;
  onProviderPlanApplied?: (plan: CodexLaunchPlan) => void;
  db: SpyDb;
  bus: EventBus;
  cards: CardStore;
  attention: AttentionEngine;
  executor: ActionExecutor;
  twin?: TwinAgent;
  twinV1?: TwinV1Service;
  feishuMirror?: FeishuMirrorSync;
  memory?: MemoryManager;
  appServer?: CodexAppServerRuntime;
  delegation?: DelegationEngine;
  autonomy?: AutonomyEngine;
  funnel?: PerceptionFunnel;
  knowledge?: KnowledgeEngine;
  pulse?: EngineeringPulseService;
  meetingRoom?: MeetingRoomCoordinator;
  larkChatOps?: LarkChatOpsSensor;
  feishuMinutes?: FeishuMinutesPipeline;
  getVoiceStatus?: () => VoiceEngineStatus;
  updateVoiceConfig?: (patch: Partial<VoiceConfig>) => VoiceEngineStatus;
  getScanRoots?: () => string[];
  getConfiguredWorkRepoPaths?: () => string[];
  isolatedCodexHomeDir?: string;
  runCodexCleanup?: (dryRun: boolean) => CodexCleanupReport;
  avatarFetcher?: (url: string) => Promise<{ contentType: string; bytes: Buffer } | null>;
  webDir?: string;
  notifier?: NotifierPort;
  botConfigured?: boolean;
  meetingApps?: string[];
  continuation?: ExtendedContinuationHandler;
  handoffStreamer?: HandoffStreamer;
  onBootstrap?: (opts?: { force?: boolean }) => Promise<BootstrapReport>;
  onMemoryFileWritten?: (file: MemoryFileName) => void;
  onStartSteward?: (payload: {
    title: string;
    source_url?: string;
    chat_id?: string;
    description?: string;
  }) => Promise<{ job_id: string; thread_key: string }>;
  onIngestEvent?: (body: Record<string, unknown>) => Promise<{ ok: boolean; kind: string; detail?: unknown }>;
  onMeetingEnded?: (meetingId: string) => Promise<boolean | void> | boolean | void;
  onUserStateChanged?: (prev: UserStateSnapshot, next: UserStateSnapshot) => Promise<void> | void;
  heartbeatMs?: number;
  now?: () => number;
}

export interface SpyHttpServer {
  server: Server;
  reportEarStatus(update: {
    meeting_id?: string;
    ok: boolean;
    alert?: string;
    ended?: boolean;
    updated_at?: number;
  }): { ear_alert: boolean; meeting_id?: string };
  emitGhostLarkBadge(): void;
  listen(host?: string, port?: number): Promise<{ host: string; port: number; url: string }>;
  close(): Promise<void>;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const WHISPER_ICON_BY_KIND: Record<WhisperKind, WhisperIcon> = {
  conflict: '⚡',
  gap: '❓',
  owner: '👤',
  mentioned: '🎯',
  fact_check: '⚡',
  stance: '🧭',
  qa_reply: '💬',
};

const VALID_WHISPER_KINDS = new Set<WhisperKind>([
  'conflict',
  'gap',
  'owner',
  'mentioned',
  'fact_check',
  'stance',
  'qa_reply',
]);

const VALID_WHISPER_ICONS = new Set<WhisperIcon>(['⚡', '❓', '👤', '🎯', '🧭', '💬']);

const VALID_DELEGATION_MODES = new Set<DelegationMode>([
  'observe',
  'approve',
  'delayed_auto',
  'full_auto',
]);

const VALID_MATTER_CATEGORIES = new Set<MatterCategory>([
  'fact',
  'schedule',
  'stance',
  'commitment',
  'sensitive',
]);

const HUMAN_VIAS = new Set(['mac', 'web', 'feishu']);
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const AVATAR_GRADIENTS: Array<[string, string]> = [
  ['#6366F1', '#8B5CF6'],
  ['#0EA5E9', '#6366F1'],
  ['#10B981', '#0EA5E9'],
  ['#F59E0B', '#EC4899'],
  ['#8B5CF6', '#EC4899'],
  ['#14B8A6', '#2563EB'],
];

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function renderFallbackAvatarSvg(seed: string, label: string): string {
  const hash = createHash('sha256').update(seed || label || 'me').digest();
  const [c1, c2] = AVATAR_GRADIENTS[hash[0]! % AVATAR_GRADIENTS.length]!;
  const cleanLabel = label.replace(/^(?:ou_|oc_)/i, '').trim() || '我';
  const isZh = /[\u4e00-\u9fa5]/.test(cleanLabel);
  const initials = isZh
    ? cleanLabel.replace(/[^\u4e00-\u9fa5]/g, '').slice(-2) || cleanLabel.slice(0, 1)
    : cleanLabel
        .split(/[\s._-]+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((s) => s[0]!.toUpperCase())
        .join('') || cleanLabel.slice(0, 2).toUpperCase();
  const fontSize = initials.length >= 2 ? 32 : 38;
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="96" height="96">',
    '  <defs>',
    `    <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">`,
    `      <stop offset="0%" stop-color="${c1}"/>`,
    `      <stop offset="100%" stop-color="${c2}"/>`,
    '    </linearGradient>',
    '  </defs>',
    '  <rect width="96" height="96" rx="48" fill="url(#g)"/>',
    `  <text x="50%" y="53%" dominant-baseline="middle" text-anchor="middle" fill="#FFFFFF" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="${fontSize}" font-weight="600">${escapeXml(initials)}</text>`,
    '</svg>',
  ].join('\n');
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(
  res: ServerResponse,
  status: number,
  text: string,
  contentType = 'text/plain; charset=utf-8',
): void {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolvePromise({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolvePromise({});
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          resolvePromise(parsed as Record<string, unknown>);
        } else {
          reject(new Error('JSON body must be an object'));
        }
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function parseListParam<T extends string>(raw: string | null): T[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean) as T[];
  return items.length > 0 ? items : undefined;
}

export function createSpyServer(deps: SpyServerDeps): SpyHttpServer {
  const startedAt = Date.now();
  const now = deps.now ?? (() => Date.now());
  const heartbeatMs = deps.heartbeatMs ?? 15_000;
  const resolvedWebDir = deps.webDir ? resolve(deps.webDir) : null;
  const sseClients = new Set<{ res: ServerResponse; cleanup: () => void }>();
  let ownedTwinV1: TwinV1Service | null = null;

  const ensureTwinV1 = (): TwinV1Service => {
    if (deps.twinV1) return deps.twinV1;
    if (!ownedTwinV1) {
      const dbPath = deps.db.path();
      const inferredStateDir =
        dbPath && dbPath !== ':memory:' ? dirname(resolve(dbPath)) : resolve(process.cwd(), '.tmp-v1-state');
      const hub = deps.providerManager
        ? new LanguageModelHub({ localGateway: deps.providerManager.registry.get('local-gateway') as never })
        : new LanguageModelHub();
      const router = new RoleRouter({ hub });
      ownedTwinV1 = new TwinV1Service({
        stateDir: inferredStateDir,
        brainDbPath: dbPath === ':memory:' ? ':memory:' : join(inferredStateDir, 'brain.sqlite'),
        bus: deps.bus,
        router,
      });
    }
    return ownedTwinV1;
  };

  // P1-18 & R3-30: Single authoritative per-meeting ear status store for HTTP reports,
  // unexpected capture child exits (`onEarExited`), and meeting-end events!
  const earStatusByMeeting = new Map<string, EarMeetingStatus>();
  let latestUnscopedEarStatus: EarMeetingStatus | null = null;
  let latestEarStatus: EarMeetingStatus | null = null;

  const computeGlobalEarAlert = (): {
    earAlert: boolean;
    activeAlert: EarMeetingStatus | null;
    activeAlerts: EarMeetingStatus[];
  } => {
    const activeAlerts: EarMeetingStatus[] = [];
    for (const entry of earStatusByMeeting.values()) {
      if (!entry.ended && !entry.ok) {
        activeAlerts.push(entry);
      }
    }
    if (latestUnscopedEarStatus && !latestUnscopedEarStatus.ended && !latestUnscopedEarStatus.ok) {
      activeAlerts.push(latestUnscopedEarStatus);
    }
    activeAlerts.sort((a, b) => b.updated_at - a.updated_at);
    return {
      earAlert: activeAlerts.length > 0,
      activeAlert: activeAlerts[0] ?? null,
      activeAlerts,
    };
  };

  /**
   * R3-30: Single unified status update path for ALL ear sources (`POST /api/ear/status`,
   * unexpected `onEarExited`, and meeting end). Derives global `ear_alert` across ALL active
   * entries and emits `ear.status` + updated `badge`!
   */
  const reportEarStatus = (update: {
    meeting_id?: string;
    ok: boolean;
    alert?: string;
    ended?: boolean;
    updated_at?: number;
  }): { ear_alert: boolean; meeting_id?: string } => {
    const rawId = update.meeting_id?.trim() || undefined;
    const canonicalMeetingId = rawId
      ? (deps.db.findMeetingByAlias(rawId)?.id ?? rawId)
      : undefined;
    const statusEntry: EarMeetingStatus = {
      meeting_id: canonicalMeetingId,
      ok: update.ok,
      alert: update.alert,
      ended: Boolean(update.ended),
      updated_at: update.updated_at ?? now(),
    };
    latestEarStatus = statusEntry;
    if (canonicalMeetingId) {
      earStatusByMeeting.set(canonicalMeetingId, statusEntry);
    } else {
      latestUnscopedEarStatus = statusEntry;
    }

    const derived = computeGlobalEarAlert();
    deps.cards.setEarAlert(derived.earAlert);
    deps.bus.emit({
      type: 'ear.status',
      meeting_id: canonicalMeetingId,
      ok: statusEntry.ok,
      alert: statusEntry.alert,
    });
    return { ear_alert: derived.earAlert, meeting_id: canonicalMeetingId };
  };

  const buildGhostLarkBadgePayload = () => {
    const legacy = deps.cards.getBadgeCounts();
    const openMatters = deps.db.listOpenMatters(500);
    const needsYouMatters = openMatters.filter(
      (m) => m.status === 'pending_approval' || m.status === 'intercepted',
    ).length;
    const delayedCount = openMatters.filter((m) => m.status === 'delayed_countdown').length;
    const activeLanesCount = deps.appServer?.getActiveLanes().length ?? 0;
    const activeMeeting = deps.meetingRoom?.getActiveMeetingState() ?? {
      meeting_id: null,
      session_key: null,
      in_meeting: deps.db.getUserState().in_meeting,
      paused: false,
    };
    const globalPause = deps.db.getGlobalPause(now());
    const earAlert = computeGlobalEarAlert().earAlert;
    const combinedNeedsYou = Math.max(needsYouMatters, legacy.needs_you);
    const activeWatchers = deps.autonomy
      ? deps.autonomy.getActiveWatcherCount()
      : deps.db.listLiveWatchers({ statuses: ['active'], limit: 200 }).length;
    const knowledgeSources = deps.db.listKnowledgeSources(500).length;
    const enrichedCounts = {
      ...legacy,
      needs_you: combinedNeedsYou,
      ear_alert: earAlert || legacy.ear_alert,
      delayed_count: delayedCount,
      active_lanes: activeLanesCount,
      in_meeting: Boolean(activeMeeting.in_meeting),
      meeting_paused: Boolean(activeMeeting.paused),
      global_paused: globalPause.paused,
      active_meeting_id: activeMeeting.meeting_id,
      active_watchers: activeWatchers,
      knowledge_sources: knowledgeSources,
    };

    return {
      type: 'badge' as const,
      counts: enrichedCounts,
      needs_you: combinedNeedsYou,
      delayed_count: delayedCount,
      active_lanes: activeLanesCount,
      in_meeting: Boolean(activeMeeting.in_meeting),
      meeting_paused: Boolean(activeMeeting.paused),
      global_paused: globalPause.paused,
      ear_alert: earAlert || legacy.ear_alert,
      active_meeting_id: activeMeeting.meeting_id,
      active_watchers: activeWatchers,
      knowledge_sources: knowledgeSources,
    };
  };

  const serializeLedgerRecord = (entry: ReturnType<SpyDb['listLedger']>[number]) => {
    const matterId = entry.thread_key.startsWith('matter:')
      ? entry.thread_key.slice('matter:'.length)
      : null;
    const linkedMatter = matterId ? deps.db.getMatter(matterId) : deps.db.getMatterByLedgerId(entry.id);
    const receipt = entry.receipt ?? {};
    const firstOp = Array.isArray(entry.ops) ? entry.ops[0] : undefined;
    const opText =
      firstOp?.params && typeof firstOp.params.text === 'string'
        ? firstOp.params.text
        : '';
    const summary =
      (typeof receipt.summary === 'string' && receipt.summary.trim()) ||
      (linkedMatter ? `${linkedMatter.origin_title ? `${linkedMatter.origin_title} · ` : ''}${linkedMatter.title}` : '') ||
      (entry.choice && entry.choice !== 'approve' ? entry.choice : '') ||
      (firstOp?.op === 'feishu.reply' || firstOp?.op === 'feishu.send'
        ? '以本人身份发送飞书消息'
        : firstOp?.op === 'git.draft_pr'
          ? '创建 Draft PR'
          : firstOp?.op === 'memory.apply_style'
            ? '更新 SOUL.md 表达风格'
            : entry.choice || entry.thread_key);
    const preview =
      (typeof receipt.text === 'string' && receipt.text.trim()) ||
      (typeof receipt.draft === 'string' && receipt.draft.trim()) ||
      opText ||
      linkedMatter?.draft_text ||
      '';
    const ruleExplanation =
      (typeof receipt.delegation_rule === 'string' && receipt.delegation_rule.trim()) ||
      (linkedMatter
        ? `委托档位：${linkedMatter.delegation_tier_applied}${linkedMatter.resolved_via ? ` · ${linkedMatter.resolved_via}` : ''}`
        : '');
    const canUndo =
      entry.outcome === 'ok' &&
      Array.isArray(entry.undo) &&
      entry.undo.some((u) => !u.undone && !u.irreversible);
    return {
      ...entry,
      summary,
      preview,
      rule_explanation: ruleExplanation,
      can_undo: canUndo,
      created_at: entry.executed_at ?? entry.decided_at,
    };
  };

  const emitGhostLarkBadge = (): void => {
    deps.bus.emit(buildGhostLarkBadgePayload());
  };

  const buildCapabilities = (): GhostLarkCapabilities => {
    const id = deps.memory?.getIdentity() ?? null;
    const readCap = deps.memory?.getReadCapabilities() ?? null;
    const codexStatus = deps.appServer?.getRuntimeStatus() ?? {
      ok: true,
      mode: 'exec_fallback' as const,
      detail: 'codex exec 流式引擎',
    };
    return {
      lark_user: {
        ok: Boolean(readCap?.feishu_read.ok || id?.userReady),
        detail:
          readCap?.feishu_read.detail ||
          (id?.userReady ? `已登录（${id.userName || id.openId || 'user'}）` : '未探测或未登录 lark-cli user'),
      },
      lark_bot: {
        ok: Boolean(id?.botReady || deps.botConfigured || deps.notifier),
        detail:
          id?.botReady
            ? `Bot 已就绪（${id.appId || 'app'}）`
            : deps.botConfigured
              ? 'Bot 已配置（长连接就绪）'
              : '飞书 Bot 长连接待配置',
      },
      bytedcli: {
        ok: Boolean(readCap?.bytedcli_read.ok || id?.bytedUsername),
        detail:
          readCap?.bytedcli_read.detail ||
          (id?.bytedUsername ? `已登录（${id.bytedUsername}）` : '未探测或离线降级'),
      },
      codex_runtime: codexStatus,
    };
  };

  const avatarMemCache = new Map<
    string,
    { contentType: string; bytes: Buffer; expiresAt: number }
  >();

  const hydrateSessionsWithLanes = (
    filter: 'all' | SessionKind = 'all',
    opts: { includeChannels?: boolean } = {},
  ) => {
    const agentOnly = filter === 'all' && !opts.includeChannels;
    const sessions = deps.db.listSessions({ filter, agentOnly, limit: 200 });
    const activeLanes = deps.appServer?.getActiveLanes() ?? [];
    const laneMap = new Map(activeLanes.map((l) => [l.session_key, l]));
    return {
      sessions: sessions.map((s) => ({
        ...s,
        active_lane: laneMap.get(s.session_key) ?? null,
      })),
      activeLanes,
    };
  };

  const getAutonomyPayload = () => {
    if (deps.autonomy) return deps.autonomy.getAutonomyState();
    const gp = deps.db.getGlobalPause(now());
    return {
      paused: gp.paused,
      paused_until: gp.until,
      rules: deps.db.listAutonomyRules(),
      markdown: deps.memory?.read('AUTONOMY.md') ?? '',
    };
  };

  /**
   * P0-1 & P1-3: Resolve target scope for `tune_autonomy` / `POST /api/autonomy/tune`.
   * Backfills `target_chat_id`, `target_sender_id`, and `target_sender_name` from `origin_session_key`,
   * `matter_id`, `chat_id`, or originating `messageId`, and prevents message-level clicks from
   * accidentally creating an unscoped global `category` rule that downgrades every chat!
   */
  const resolveAutonomyTuneInput = (
    raw: Record<string, unknown>,
    opts: { fallbackMessageId?: string; defaultScopeHint?: string } = {},
  ) => {
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : undefined;
    const dirRaw = typeof raw.direction === 'string' ? raw.direction.trim() : '';
    const direction: AutonomyDirection = dirRaw === 'auto_handle' ? 'auto_handle' : 'ask_first';

    let targetChatId =
      typeof raw.target_chat_id === 'string' && raw.target_chat_id.trim()
        ? raw.target_chat_id.trim()
        : typeof raw.chat_id === 'string' && raw.chat_id.trim()
          ? raw.chat_id.trim()
          : null;
    let targetSenderId =
      typeof raw.target_sender_id === 'string' && raw.target_sender_id.trim()
        ? raw.target_sender_id.trim()
        : null;
    let targetSenderName =
      typeof raw.target_sender_name === 'string' && raw.target_sender_name.trim()
        ? raw.target_sender_name.trim()
        : null;
    let scopeHint =
      (typeof raw.scope_hint === 'string' && raw.scope_hint.trim()) ||
      (typeof raw.description === 'string' && raw.description.trim()) ||
      '';
    let category: MatterCategory | null =
      typeof raw.category === 'string' && VALID_MATTER_CATEGORIES.has(raw.category as MatterCategory)
        ? (raw.category as MatterCategory)
        : null;
    const keywords = Array.isArray(raw.keywords)
      ? raw.keywords.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
      : [];

    const originSessionKey =
      typeof raw.origin_session_key === 'string' ? raw.origin_session_key.trim() : '';
    const matterId = typeof raw.matter_id === 'string' ? raw.matter_id.trim() : '';
    const fromSpecificMessageOrMatter = Boolean(originSessionKey || matterId || opts.fallbackMessageId);

    if (!targetChatId && originSessionKey.startsWith('lark:')) {
      targetChatId = originSessionKey.slice('lark:'.length).trim() || null;
    }

    if (matterId) {
      const m = deps.db.getMatter(matterId);
      if (m) {
        if (!targetChatId) {
          if (m.origin_session_key.startsWith('lark:')) {
            targetChatId = m.origin_session_key.slice('lark:'.length).trim() || null;
          } else {
            for (const op of m.ops ?? []) {
              const cand =
                (typeof op.target === 'string' && op.target.startsWith('oc_') ? op.target : '') ||
                (typeof op.params?.chat_id === 'string' ? op.params.chat_id : '');
              if (cand) {
                targetChatId = cand.trim();
                break;
              }
            }
          }
        }
        if (!targetSenderId && m.sender_id) targetSenderId = m.sender_id;
        if (!targetSenderName && m.sender_name) targetSenderName = m.sender_name;
        if (!scopeHint && m.origin_title) scopeHint = m.origin_title;
      }
    }

    if (opts.fallbackMessageId) {
      const srcMsg = deps.db.getSessionMessage(opts.fallbackMessageId);
      if (srcMsg) {
        if (!targetChatId) {
          if (typeof srcMsg.rich_meta?.origin_chat_id === 'string' && srcMsg.rich_meta.origin_chat_id.trim()) {
            targetChatId = srcMsg.rich_meta.origin_chat_id.trim();
          } else if (srcMsg.session_key.startsWith('lark:')) {
            targetChatId = srcMsg.session_key.slice('lark:'.length).trim() || null;
          }
        }
        if (!targetSenderName && srcMsg.rich_meta?.a2ui?.source_preview?.sender_name) {
          targetSenderName = srcMsg.rich_meta.a2ui.source_preview.sender_name;
        }
      }
    }

    if (!targetChatId && originSessionKey && !originSessionKey.startsWith('lark:')) {
      const originSess = deps.db.getSession(originSessionKey);
      const boundChats = Array.isArray(originSess?.metadata?.chat_ids)
        ? (originSess!.metadata.chat_ids as unknown[]).filter(
            (c): c is string => typeof c === 'string' && c.trim().length > 0,
          )
        : [];
      if (boundChats.length > 0) {
        targetChatId = boundChats[0]!.trim();
      }
      if (!scopeHint && originSess?.title) {
        scopeHint = originSess.title;
      }
    }

    if (!scopeHint) {
      scopeHint =
        targetSenderName ||
        (targetChatId ? deps.db.getSession(`lark:${targetChatId}`)?.title || targetChatId : '') ||
        opts.defaultScopeHint ||
        '';
    }

    // Hard safety guard (P0-1): clicking "下次这类先问我" on a specific message/matter MUST NEVER
    // emit an unscoped global `category` rule that shuts down autonomy across unrelated chats!
    if (fromSpecificMessageOrMatter && !targetChatId && !targetSenderId && !targetSenderName) {
      if (category) {
        if (scopeHint && !keywords.includes(scopeHint)) {
          keywords.push(scopeHint);
        }
        category = null;
      }
    }

    return {
      id,
      direction,
      scope_hint: scopeHint,
      target_chat_id: targetChatId,
      target_sender_id: targetSenderId,
      target_sender_name: targetSenderName,
      category,
      keywords,
      description: typeof raw.description === 'string' ? raw.description : undefined,
    };
  };

  const getKnowledgeSummaryPayload = () => {
    if (deps.knowledge) return deps.knowledge.getSummary(30);
    const recentSources = deps.db.listKnowledgeSources(30);
    return {
      sourceCount: deps.db.listKnowledgeSources(500).length,
      nodeCount: deps.db.countKnowledgeNodes(),
      recentSources,
      indexMarkdown: deps.memory?.read('KNOWLEDGE_INDEX.md') ?? '',
    };
  };

  const getLarkContextPayload = (chatId: string, limit = 80) => {
    const applink = `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}`;
    if (deps.funnel) {
      const ctx = deps.funnel.getLarkChannelContext(chatId, limit);
      return {
        ...ctx,
        channel_title: ctx.session?.title || chatId,
        applink,
        external_url: applink,
        matters: deps.db.listMatters({ sessionKey: `lark:${chatId}`, limit: 20 }),
      };
    }
    const channelKey = `lark:${chatId}`;
    const ringMsgs = deps.db.listChannelRingMessages(channelKey, limit);
    const sessMsgs = deps.db.listSessionMessages(channelKey, limit);
    const byExt = new Map<string, Record<string, unknown>>();
    for (const r of ringMsgs) {
      byExt.set(r.ext_id, {
        id: `ring_${r.id ?? r.ext_id}`,
        ext_id: r.ext_id,
        role: r.is_self ? 'me' : 'peer',
        sender_id: r.sender_id,
        sender_name: r.sender_name,
        content: r.content,
        is_self: r.is_self,
        is_at_me: r.is_at_me,
        created_at: r.created_at,
        source: 'ring_buffer',
      });
    }
    for (const s of sessMsgs) {
      byExt.set(s.ext_id, {
        id: s.id,
        ext_id: s.ext_id,
        role: s.role,
        sender_id: s.sender_id,
        sender_name: s.sender_name,
        content: s.content,
        is_self: s.role === 'me',
        is_at_me: false,
        created_at: s.created_at,
        source: 'session_messages',
      });
    }
    return {
      chat_id: chatId,
      channel_key: channelKey,
      session: deps.db.getSession(channelKey),
      messages: [...byExt.values()].sort(
        (a, b) => Number(a.created_at ?? 0) - Number(b.created_at ?? 0),
      ),
      watchers: deps.db
        .listLiveWatchers({ statuses: ['active', 'paused'], limit: 50 })
        .filter((w) => w.target_chat_id === chatId),
      matters: deps.db.listMatters({ sessionKey: channelKey, limit: 20 }),
      ring_count: ringMsgs.length,
    };
  };

  const serveStatic = (pathname: string, res: ServerResponse): boolean => {
    if (!resolvedWebDir) return false;
    let relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    try {
      relPath = decodeURIComponent(relPath);
    } catch {
      sendText(res, 400, 'Bad Request');
      return true;
    }

    const targetPath = resolve(resolvedWebDir, relPath);
    if (targetPath !== resolvedWebDir && !targetPath.startsWith(resolvedWebDir + sep)) {
      sendText(res, 403, 'Forbidden');
      return true;
    }

    if (!existsSync(targetPath) || !statSync(targetPath).isFile()) {
      return false;
    }

    const ext = extname(targetPath).toLowerCase();
    const mime = MIME_TYPES[ext] ?? 'application/octet-stream';
    const data = readFileSync(targetPath);
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': ext === '.html' || ext === '.js' ? 'no-cache' : 'public, max-age=300',
    });
    res.end(data);
    return true;
  };

  const server = createServer((req, res) => {
    const reqStartMs = Date.now();
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    res.on('finish', () => {
      if (!pathname.startsWith('/api/') || pathname === '/api/logs' || pathname === '/api/events') return;
      const activeLog = deps.logger ?? getGlobalLogger();
      if (!activeLog) return;
      const durationMs = Math.max(0, Date.now() - reqStartMs);
      const status = res.statusCode;
      if (status >= 500) {
        activeLog.error('http', `${method} ${pathname} -> ${status}`, { durationMs });
      } else if (status >= 400) {
        activeLog.warn('http', `${method} ${pathname} -> ${status}`, { durationMs });
      } else if (method !== 'GET' && method !== 'OPTIONS') {
        activeLog.info('http', `${method} ${pathname} -> ${status}`, { durationMs });
      }
    });

    void (async () => {
      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        });
        res.end();
        return;
      }

      // 1c. Pluggable Model Provider Management API (/api/providers*)
      if (method === 'GET' && pathname === '/api/providers') {
        if (!deps.providerManager) {
          sendJson(res, 501, { ok: false, error: 'ProviderManager not configured' });
          return;
        }
        const snap = await deps.providerManager.getSnapshots();
        sendJson(res, 200, { ok: true, ...snap });
        return;
      }

      if (method === 'POST' && pathname === '/api/providers/select') {
        if (!deps.providerManager) {
          sendJson(res, 501, { ok: false, error: 'ProviderManager not configured' });
          return;
        }
        const body = await readJsonBody(req);
        const providerId = typeof body.provider_id === 'string' ? body.provider_id.trim() : '';
        const model = typeof body.model === 'string' ? body.model.trim() : undefined;
        if (!providerId) {
          sendJson(res, 400, { ok: false, error: 'provider_id is required' });
          return;
        }
        try {
          const plan = await deps.providerManager.selectProvider(providerId, model);
          deps.onProviderPlanApplied?.(plan);
          const snap = await deps.providerManager.getSnapshots();
          sendJson(res, 200, { ok: true, plan, ...snap });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/providers/probe') {
        if (!deps.providerManager) {
          sendJson(res, 501, { ok: false, error: 'ProviderManager not configured' });
          return;
        }
        const body = await readJsonBody(req);
        const providerId = typeof body.provider_id === 'string' ? body.provider_id.trim() : undefined;
        const model = typeof body.model === 'string' ? body.model.trim() : undefined;
        const probe = await deps.providerManager.probeProviderModel(providerId, model);
        sendJson(res, 200, { ...probe });
        return;
      }

      if (method === 'POST' && pathname === '/api/providers/custom') {
        if (!deps.providerManager) {
          sendJson(res, 501, { ok: false, error: 'ProviderManager not configured' });
          return;
        }
        const body = await readJsonBody(req);
        try {
          const saved = await deps.providerManager.upsertCustomProvider(body);
          const snap = await deps.providerManager.getSnapshots();
          sendJson(res, 200, { ok: true, provider: saved, ...snap });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      const deleteCustomProviderMatch = pathname.match(/^\/api\/providers\/custom\/([^/]+)$/);
      if (method === 'DELETE' && deleteCustomProviderMatch?.[1]) {
        if (!deps.providerManager) {
          sendJson(res, 501, { ok: false, error: 'ProviderManager not configured' });
          return;
        }
        const id = decodeURIComponent(deleteCustomProviderMatch[1]);
        try {
          const out = await deps.providerManager.removeCustomProvider(id);
          if (out.fallbackPlan) deps.onProviderPlanApplied?.(out.fallbackPlan);
          const snap = await deps.providerManager.getSnapshots();
          sendJson(res, 200, { ok: true, removed: out.removed, ...snap });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      // 1b. GET /api/logs — Structured diagnostic logs + engine.log / crash.log tail for instant debugging
      if (method === 'GET' && pathname === '/api/logs') {
        const activeLog = deps.logger ?? getGlobalLogger();
        const linesParam = Number(url.searchParams.get('lines') ?? '200');
        const limit = Number.isFinite(linesParam) ? Math.max(10, Math.min(linesParam, 1000)) : 200;
        const levelRaw = (url.searchParams.get('level') ?? 'all').trim().toLowerCase();
        const level: LogLevel | 'all' =
          levelRaw === 'debug' ||
          levelRaw === 'info' ||
          levelRaw === 'warn' ||
          levelRaw === 'error' ||
          levelRaw === 'fatal'
            ? levelRaw
            : 'all';
        const scope = url.searchParams.get('scope')?.trim() || undefined;
        const format = (url.searchParams.get('format') ?? 'json').trim().toLowerCase();
        if (format === 'text') {
          sendText(res, 200, activeLog ? activeLog.readTextTail(limit) : '(logger not initialized)\n');
          return;
        }
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          log_file: activeLog?.logFilePath ?? null,
          jsonl_file: activeLog?.jsonlFilePath ?? null,
          crash_file: activeLog?.crashLogPath ?? null,
          entries: activeLog ? activeLog.getRecentEntries({ level, scope, limit }) : [],
          crash_tail: activeLog ? activeLog.readCrashTail(60) : '',
        });
        return;
      }

      // 0. Digital Twin v1 Clean Architecture API (`/api/v1/*`)
      if (pathname.startsWith('/api/v1/')) {
        const chatOpsStatus = deps.larkChatOps?.getStatus();
        const handled = await handleTwinV1HttpRequest({
          req,
          res,
          url,
          twinV1: ensureTwinV1(),
          providerManager: deps.providerManager,
          spyDb: deps.db,
          larkChatOps: deps.larkChatOps,
          feishuMirror: deps.feishuMirror,
          now,
          getConnectionHealth: () => ({
            feishu: {
              ok: true,
              detail:
                chatOpsStatus?.state === 'connected'
                  ? '实时流已就绪'
                  : 'lark-cli 轮询中',
            },
            bytedcli: { ok: true, detail: '本机 SSO 可用' },
            codex: { ok: true, detail: '影子禁用' },
          }),
        });
        if (handled) return;
      }

      // 1. GET /api/health & GET /api/status (P0-1 read_capabilities + P1-18/P1-19 + Ghost Lark 2.0 badge)
      if (method === 'GET' && (pathname === '/api/health' || pathname === '/api/status')) {
        const fullBadge = buildGhostLarkBadgePayload();
        const derived = computeGlobalEarAlert();
        const activeJobs = deps.db.listActiveJobs(20).map((j) => ({
          ...j,
          display_title: formatJobDisplayTitle(j),
        }));
        sendJson(res, 200, {
          ok: true,
          uptime_s: Math.floor((Date.now() - startedAt) / 1000),
          db_tables: deps.db.listTables().length,
          sse_clients: sseClients.size,
          badge: fullBadge.counts,
          needs_you: fullBadge.needs_you,
          delayed_count: fullBadge.delayed_count,
          active_lanes: fullBadge.active_lanes,
          in_meeting: fullBadge.in_meeting,
          meeting_paused: fullBadge.meeting_paused,
          global_paused: fullBadge.global_paused,
          active_meeting_id: fullBadge.active_meeting_id,
          ear_alert: derived.earAlert,
          ear_status: derived.activeAlert ?? latestEarStatus,
          ear_status_by_meeting: Object.fromEntries(earStatusByMeeting.entries()),
          delivery: deps.attention.getDeliveryConfig(),
          twin_ready: Boolean(deps.twin),
          active_jobs: activeJobs.length,
          active_jobs_list: activeJobs,
          identity: deps.memory?.getIdentity() ?? null,
          read_capabilities: deps.memory?.getReadCapabilities() ?? null,
          labels: deps.memory?.getAllLabels() ?? {},
          meeting: {
            apps: deps.meetingApps ?? ['Lark', 'Feishu', 'zoom.us'],
          },
        });
        return;
      }

      // 2. GET /api/events & GET /api/stream (Unified SSE with heartbeat; replays badge, active lanes & ear warnings)
      if (method === 'GET' && (pathname === '/api/stream' || pathname === '/api/events')) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });

        const writeEvent = (eventType: string, data: unknown): void => {
          if (res.writableEnded || res.destroyed) return;
          res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        res.write(': connected\n\n');
        writeEvent('badge', buildGhostLarkBadgePayload());
        if (deps.appServer) {
          writeEvent('lane.status', {
            type: 'lane.status',
            activeLanes: deps.appServer.getActiveLanes(),
          });
        }
        const derived = computeGlobalEarAlert();
        for (const activeWarn of derived.activeAlerts) {
          writeEvent('ear.status', {
            type: 'ear.status',
            meeting_id: activeWarn.meeting_id,
            ok: false,
            alert: activeWarn.alert,
          });
        }

        const unsubscribe = deps.bus.subscribe((event) => {
          if (event.type === 'badge') {
            const fullBadge = buildGhostLarkBadgePayload();
            writeEvent('badge', {
              ...fullBadge,
              counts: {
                ...fullBadge.counts,
                ...event.counts,
                needs_you: Math.max(fullBadge.needs_you, event.counts.needs_you),
                ear_alert: fullBadge.ear_alert || event.counts.ear_alert,
                delayed_count: event.delayed_count ?? fullBadge.delayed_count,
                active_lanes: event.active_lanes ?? fullBadge.active_lanes,
                in_meeting: event.in_meeting ?? fullBadge.in_meeting,
                meeting_paused: event.meeting_paused ?? fullBadge.meeting_paused,
                global_paused: event.global_paused ?? fullBadge.global_paused,
                active_meeting_id:
                  event.active_meeting_id !== undefined
                    ? event.active_meeting_id
                    : fullBadge.active_meeting_id,
              },
            });
            return;
          }
          writeEvent(event.type, event);
        });

        const heartbeat = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) {
            res.write(': ping\n\n');
          }
        }, heartbeatMs);
        heartbeat.unref?.();

        const clientEntry = {
          res,
          cleanup: () => {
            clearInterval(heartbeat);
            unsubscribe();
            sseClients.delete(clientEntry);
          },
        };
        sseClients.add(clientEntry);

        req.on('close', clientEntry.cleanup);
        res.on('close', clientEntry.cleanup);
        return;
      }

      // ─── SupaMec 3.0 SuperAgent Core Endpoints ───

      const promoteLegacyOpenReplyCardsToMatters = (): void => {
        try {
          const openCards = deps.cards.list({ state: ['open'], limit: 40 });
          const tsNow = now();
          for (const card of openCards) {
            if (card.type !== 'ready' && card.type !== 'ask') continue;
            const chatId = card.detail?.chat_id?.trim();
            const draft = card.detail?.draft?.trim();
            if (!chatId || !draft) continue;
            const originKey = `lark:${chatId}`;
            const anchorId = card.detail?.message_id?.trim() || card.thread_key;

            // v5 Stale Guard: if the user ALREADY replied in this conversation after the card's source message,
            // auto-archive the legacy card immediately instead of resurrecting an already-replied ghost card!
            const cardSourceTs = Number(card.detail?.source_msg_ts ?? card.updated_at ?? 0);
            const recentMsgs = deps.db.listSessionMessages(originKey, 20);
            const latestMsg = recentMsgs.length > 0 ? recentMsgs[recentMsgs.length - 1] : null;
            if (
              latestMsg?.role === 'me' &&
              (latestMsg.created_at + 2_000 >= cardSourceTs || !card.detail?.source_msg_ts)
            ) {
              deps.db.updateCardState(card.thread_key, 'done', { collapse_reason: 'human_replied_in_feishu' }, tsNow);
              deps.bus.emit({
                type: 'card.state',
                thread_key: card.thread_key,
                state: 'done',
                reason: 'human_replied_in_feishu',
              });
              continue;
            }

            // v5 Single-Card Invariant: if this conversation ALREADY has an active open Matter or
            // already bridged this anchor message, NEVER create a second card!
            const existing = deps.db.listMatters({ sessionKey: originKey, limit: 30 });
            if (
              existing.some(
                (m) =>
                  m.anchor_msg_id === anchorId ||
                  (m.kind === 'reply' &&
                    (m.status === 'pending_approval' ||
                      m.status === 'delayed_countdown' ||
                      m.status === 'investigating' ||
                      m.status === 'intercepted')),
              )
            ) {
              continue;
            }
            const originSess = deps.db.getSession(originKey);
            const senderName = card.detail?.sender_name?.trim() || undefined;
            const originTitle =
              originSess?.title ||
              card.detail?.chat_name?.trim() ||
              senderName ||
              chatId;
            const evidenceList = Array.isArray(card.detail?.evidence)
              ? card.detail.evidence
                  .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
                  .slice(0, 3)
                  .map((snippet) => ({
                    source_type: 'lark_chat' as const,
                    title: '上下文依据',
                    snippet,
                  }))
              : [];
            const matterId = `mtr_card_${createHash('sha256')
              .update(`${originKey}:${anchorId}`)
              .digest('hex')
              .slice(0, 12)}`;
            const promoted = deps.db.upsertMatter({
              id: matterId,
              origin_session_key: originKey,
              origin_title: originTitle,
              anchor_msg_id: anchorId,
              sender_id: card.detail?.sender_id ?? null,
              sender_name: senderName ?? null,
              kind: 'reply',
              category: 'fact',
              priority: card.channel === 'interrupt' ? 'interrupt' : 'briefing',
              status: 'pending_approval',
              delegation_tier_applied: 'approve',
              redline_reasons: [],
              countdown_ends_at: null,
              title: (card.lines[0] || `回复 ${senderName || originTitle}`).slice(0, 80),
              judgment: card.lines.slice(1, 3).join(' · ') || '分身已核对上下文并拟好草稿',
              confidence: 0.78,
              draft_text: draft,
              original_draft_text: draft,
              evidence: evidenceList,
              chain: [],
              scope_Dynamic_chips: [],
              ops: [
                {
                  op: card.detail?.message_id ? 'feishu.reply' : 'feishu.send',
                  grant_kind: 'feishu.simple_reply',
                  target: chatId,
                  params: card.detail?.message_id
                    ? { chat_id: chatId, message_id: card.detail.message_id, text: draft }
                    : { chat_id: chatId, text: draft },
                },
              ],
              ledger_id: null,
              can_undo: false,
              seen_in_origin_at: null,
              seen_in_chief_at: null,
              resolved_via: null,
              turn_id: null,
              feishu_msg_id: card.feishu_msg_id ?? null,
              created_at: card.updated_at,
              updated_at: card.updated_at,
            });
            deps.bus.emit({ type: 'matter.updated', matter: promoted });
          }
        } catch {
          // Best-effort bridge for legacy open S1 reply cards
        }
      };

      // 2a. GET /api/bootstrap-state (Agent Sessions ONLY + liveWatchers + connectors + autonomy + knowledgeSummary)
      if (method === 'GET' && pathname === '/api/bootstrap-state') {
        const ts = now();
        promoteLegacyOpenReplyCardsToMatters();
        deps.delegation?.reconcileDuplicateOpenMatters();
        const { sessions, activeLanes } = hydrateSessionsWithLanes('all', { includeChannels: false });
        const openMatters = deps.db.listOpenMatters(200);
        const recentSent = deps.db
          .listMatters({ statuses: ['sent', 'undone'], limit: 40 })
          .filter((m) => ts - m.updated_at <= 24 * 3_600_000);
        // v7.0 Q4: Also surface recently `human_replied_in_feishu` & `task_resolved` items (1 per session)
        // so threads the user replied to in Feishu remain recoverable & promotable to a Task!
        const seenHandledSessions = new Set(recentSent.map((m) => m.origin_session_key));
        const openSessionKeys = new Set(openMatters.map((m) => m.origin_session_key));
        const recentRepliedOrResolved = deps.db
          .listMatters({ statuses: ['dismissed'], limit: 60 })
          .filter(
            (m) =>
              ts - m.updated_at <= 24 * 3_600_000 &&
              (m.resolved_via === 'human_replied_in_feishu' || m.resolved_via === 'task_resolved') &&
              !openSessionKeys.has(m.origin_session_key),
          )
          .filter((m) => {
            if (seenHandledSessions.has(m.origin_session_key)) return false;
            seenHandledSessions.add(m.origin_session_key);
            return true;
          })
          .slice(0, 15);
        const recentHandled = [...recentSent, ...recentRepliedOrResolved].sort(
          (a, b) => b.updated_at - a.updated_at,
        );
        const activeMeeting = deps.meetingRoom?.getActiveMeetingState() ?? null;
        const liveWatchers = deps.autonomy
          ? deps.autonomy.listWatchers({ limit: 200 })
          : deps.db.listLiveWatchers({ limit: 200 });
        const connectors = deps.funnel
          ? deps.funnel.connectors.listConnectors()
          : deps.db.listPlatformConnectors();
        const autonomy = getAutonomyPayload();
        const knowledgeSummary = getKnowledgeSummaryPayload();
        const radarSignals = deps.db.listRadarSignals({ limit: 80 });
        const radarStats = deps.db.getRadarStats(60, ts);
        const profileTraits = deps.memory?.listUserProfileTraits() ?? [];
        const larkChatOpsStatus: LarkChatOpsStatus | null = deps.larkChatOps?.getStatus() ?? null;
        const voiceStatus: VoiceEngineStatus | null = deps.getVoiceStatus?.() ?? null;
        const feishuMinutesRecords = deps.feishuMinutes?.listSyncedMinutes(15) ?? [];
        const activeKnowledgeProgress = deps.knowledge?.getActiveProgressJobs() ?? [];
        sendJson(res, 200, {
          ok: true,
          identity: deps.memory?.getIdentity() ?? null,
          capabilities: buildCapabilities(),
          globalPause: deps.db.getGlobalPause(ts),
          userState: deps.db.getUserState(),
          activeLanes,
          sessions,
          liveWatchers,
          watchers: liveWatchers,
          connectors,
          autonomy,
          knowledgeSummary,
          activeKnowledgeProgress,
          radarSignals,
          radarStats,
          profileTraits,
          openMatters,
          recentHandledMatters: recentHandled,
          delegationRules: deps.db.listDelegationRules(),
          pulseSummary: deps.pulse?.getLatestSnapshot() ?? null,
          labels: deps.memory?.getAllLabels() ?? {},
          badge: buildGhostLarkBadgePayload(),
          activeMeeting,
          activeMeetingId: activeMeeting?.meeting_id ?? null,
          meetingPaused: Boolean(activeMeeting?.paused),
          larkChatOps: larkChatOpsStatus,
          voiceStatus,
          feishuMinutes: feishuMinutesRecords,
          isolatedCodexHomeDir: deps.isolatedCodexHomeDir ?? null,
          availableRepos: deps.twin?.listAvailableInvestigationRepos() ?? [],
          globalAutopilotMode: deps.db.getGlobalAutopilotMode(ts),
          providerSelection: deps.providerManager?.getActiveSelection() ?? null,
        });
        return;
      }

      // ─── SupaMec v5 Overhaul Endpoints (Opt-In Repo Learning, Codex Cleanup, LarkChatOps, Voice & Feishu Minutes) ───

      if (pathname === '/api/v5/status' && method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          larkChatOps: deps.larkChatOps?.getStatus() ?? null,
          voiceStatus: deps.getVoiceStatus?.() ?? null,
          feishuMinutes: deps.feishuMinutes?.listSyncedMinutes(20) ?? [],
          activeKnowledgeProgress: deps.knowledge?.getActiveProgressJobs() ?? [],
          isolatedCodexHomeDir: deps.isolatedCodexHomeDir ?? null,
        });
        return;
      }

      if (pathname === '/api/lark-chat/check-login' && method === 'POST') {
        if (!deps.larkChatOps) {
          sendJson(res, 501, { ok: false, error: 'lark_chat_ops_not_enabled' });
          return;
        }
        const status = await deps.larkChatOps.checkLogin();
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (pathname === '/api/matters/reconcile' && method === 'POST') {
        if (!deps.delegation) {
          sendJson(res, 501, { ok: false, error: 'delegation_not_enabled' });
          return;
        }
        const report = deps.delegation.reconcileOpenConversationMatters();
        const autopilotReport = deps.twin?.reconcileStaleAutopilotState() ?? {
          relinkedWorktrees: 0,
          recoveredInterrupted: 0,
        };
        sendJson(res, 200, {
          ok: true,
          ...report,
          ...autopilotReport,
          openMatters: deps.db.listOpenMatters(200),
        });
        return;
      }

      if (pathname === '/api/codex/cleanup' && method === 'POST') {
        if (!deps.runCodexCleanup) {
          sendJson(res, 501, { ok: false, error: 'codex_cleanup_not_configured' });
          return;
        }
        const body = await readJsonBody(req);
        const dryRun = body.dryRun === true || body.dry_run === true;
        const report = deps.runCodexCleanup(dryRun);
        sendJson(res, 200, { ok: true, report });
        return;
      }

      if (pathname === '/api/knowledge/repos' && method === 'GET') {
        if (!deps.knowledge) {
          sendJson(res, 501, { ok: false, error: 'knowledge_engine_not_configured' });
          return;
        }
        const candidates = deps.knowledge.discoverLocalRepoCandidates({
          scanRoots: deps.getScanRoots?.(),
          configuredWorkPaths: deps.getConfiguredWorkRepoPaths?.(),
        });
        sendJson(res, 200, {
          ok: true,
          candidates,
          activeProgress: deps.knowledge.getActiveProgressJobs(),
        });
        return;
      }

      if (pathname === '/api/knowledge/repos/learn' && method === 'POST') {
        if (!deps.knowledge) {
          sendJson(res, 501, { ok: false, error: 'knowledge_engine_not_configured' });
          return;
        }
        const body = await readJsonBody(req);
        const repoPaths = Array.isArray(body.repoPaths)
          ? body.repoPaths.map((x) => String(x).trim()).filter(Boolean)
          : Array.isArray(body.repo_paths)
            ? body.repo_paths.map((x) => String(x).trim()).filter(Boolean)
            : [];
        if (repoPaths.length === 0) {
          sendJson(res, 400, { ok: false, error: '请先勾选至少一个代码仓库' });
          return;
        }
        const scope = body.scope === 'personal' ? 'personal' : 'work';
        const useCodexSkill = typeof body.useCodexSkill === 'boolean' ? body.useCodexSkill : undefined;
        if (body.sync === true) {
          const out = await deps.knowledge.learnApprovedRepos(repoPaths, { scope, useCodexSkill });
          sendJson(res, 200, { ok: out.ok, results: out.results, summary: deps.knowledge.getSummary() });
        } else {
          void deps.knowledge.learnApprovedRepos(repoPaths, { scope, useCodexSkill }).catch(() => {});
          sendJson(res, 202, { ok: true, started: repoPaths.length, repoPaths });
        }
        return;
      }

      if (pathname === '/api/knowledge/repos/ignore' && method === 'POST') {
        if (!deps.knowledge) {
          sendJson(res, 501, { ok: false, error: 'knowledge_engine_not_configured' });
          return;
        }
        const body = await readJsonBody(req);
        const target = String(body.repoPath ?? body.repo_path ?? body.name ?? '').trim();
        if (!target) {
          sendJson(res, 400, { ok: false, error: 'missing repoPath' });
          return;
        }
        const patterns = deps.knowledge.addIgnoredPattern(target);
        sendJson(res, 200, { ok: true, ignoredPatterns: patterns });
        return;
      }

      if (pathname === '/api/minutes' && method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          records: deps.feishuMinutes?.listSyncedMinutes(30) ?? [],
          voiceStatus: deps.getVoiceStatus?.() ?? null,
        });
        return;
      }

      if (pathname === '/api/minutes/sync-vc' && method === 'POST') {
        if (!deps.feishuMinutes) {
          sendJson(res, 501, { ok: false, error: 'feishu_minutes_not_configured' });
          return;
        }
        const body = await readJsonBody(req);
        const lookbackHours = typeof body.lookbackHours === 'number' ? body.lookbackHours : 48;
        const meetingIds = Array.isArray(body.meetingIds)
          ? body.meetingIds.map((x) => String(x).trim()).filter(Boolean)
          : undefined;
        const out = await deps.feishuMinutes.syncRecentVcMeetings({ lookbackHours, meetingIds });
        sendJson(res, out.ok ? 200 : 502, {
          ...out,
          records: deps.feishuMinutes.listSyncedMinutes(30),
        });
        return;
      }

      if (pathname === '/api/minutes/upload-recording' && method === 'POST') {
        if (!deps.feishuMinutes) {
          sendJson(res, 501, { ok: false, error: 'feishu_minutes_not_configured' });
          return;
        }
        const body = await readJsonBody(req);
        const audioPath = String(body.audioPath ?? body.audio_path ?? '').trim();
        const title = String(body.title ?? '').trim() || '本地会议录音';
        const meetingId = typeof body.meetingId === 'string' ? body.meetingId : undefined;
        if (!audioPath) {
          sendJson(res, 400, { ok: false, error: 'missing audioPath' });
          return;
        }
        const out = await deps.feishuMinutes.uploadAudioToFeishuMinutes({
          audioPath,
          title,
          meetingId,
        });
        sendJson(res, out.ok ? 200 : 502, {
          ...out,
          records: deps.feishuMinutes.listSyncedMinutes(30),
        });
        return;
      }

      if (pathname === '/api/voice/config' && method === 'POST') {
        if (!deps.updateVoiceConfig) {
          sendJson(res, 501, { ok: false, error: 'voice_config_not_enabled' });
          return;
        }
        const body = await readJsonBody(req);
        const patch: Partial<VoiceConfig> = {};
        if (
          body.engine === 'sherpa_onnx' ||
          body.engine === 'volcengine_seed_asr' ||
          body.engine === 'native_record_only'
        ) {
          patch.engine = body.engine;
        }
        if (typeof body.volcAppId === 'string') patch.volcAppId = body.volcAppId.trim();
        if (typeof body.volcAccessToken === 'string') patch.volcAccessToken = body.volcAccessToken.trim();
        if (typeof body.autoUploadToFeishuMinutes === 'boolean') {
          patch.autoUploadToFeishuMinutes = body.autoUploadToFeishuMinutes;
        }
        const voiceStatus = deps.updateVoiceConfig(patch);
        sendJson(res, 200, { ok: true, voiceStatus });
        return;
      }

      // 2a-0. Live Perception Radar & One-Click Signal Feedback + Force-Process + Sync-All
      if (pathname === '/api/radar' && method === 'GET') {
        const rawDec = (url.searchParams.get('decision') ?? 'all').trim();
        const validDec = new Set([
          'all',
          'processing',
          'accepted',
          'filtered',
          'watcher_hit',
          'auto_handled',
          'knowledge_learned',
        ]);
        const decision = (validDec.has(rawDec) ? rawDec : 'all') as RadarSignalDecision | 'all';
        const limitRaw = Number(url.searchParams.get('limit') ?? 80);
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, limitRaw)) : 80;
        const ts = now();
        const signals = deps.db.listRadarSignals({ decision, limit });
        const stats = deps.db.getRadarStats(60, ts);
        const connectors = deps.funnel
          ? deps.funnel.connectors.listConnectors()
          : deps.db.listPlatformConnectors();
        sendJson(res, 200, { ok: true, signals, stats, connectors });
        return;
      }

      const radarForceMatch = pathname.match(/^\/api\/radar\/(\d+)\/force-process$/);
      if (method === 'POST' && radarForceMatch?.[1]) {
        if (!deps.twin) {
          sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
          return;
        }
        const sigId = Number(radarForceMatch[1]);
        const sig = deps.db.getRadarSignal(sigId);
        if (!sig) {
          sendJson(res, 404, { ok: false, error: `Radar signal not found: ${sigId}` });
          return;
        }
        const body = await readJsonBody(req);
        const userInstruction =
          typeof body.instruction === 'string' && body.instruction.trim()
            ? body.instruction.trim()
            : undefined;
        const ts = now();
        const processingSig =
          deps.db.updateRadarSignal(sigId, {
            decision: 'processing',
            reason_code: 'user_force_process',
            reason_human: '你已手动指派分身介入，正在查证并生成行动方案…',
          }) ?? sig;
        deps.bus.emit({
          type: 'radar.signal',
          signal: processingSig,
          stats: deps.db.getRadarStats(60, ts),
        });

        const channelKey = sig.channel_key || (sig.chat_id ? `lark:${sig.chat_id}` : `lark:radar_${sigId}`);
        const session =
          deps.db.getSession(channelKey) ??
          deps.db.upsertSession(
            {
              session_key: channelKey,
              kind: 'lark',
              subkind: 'group',
              title: sig.channel_title || sig.chat_id || '飞书会话',
              attention_state: 'watching',
            },
            ts,
          );
        const ringMsgs = deps.db.listChannelRingMessages(channelKey, 30);
        const matchedRing = sig.ext_msg_id
          ? ringMsgs.find((r) => r.ext_id === sig.ext_msg_id)
          : ringMsgs.find((r) => r.content.includes(sig.preview.slice(0, 32)));
        const existingSessMsg = sig.ext_msg_id
          ? deps.db.findSessionMessageByExtId(channelKey, sig.ext_msg_id)
          : null;
        const { message: persistedMsg } = existingSessMsg
          ? { message: existingSessMsg }
          : deps.db.upsertSessionMessage({
              session_key: channelKey,
              ext_id: matchedRing?.ext_id || sig.ext_msg_id || `radar_force_${sigId}`,
              role: 'peer',
              sender_id: matchedRing?.sender_id ?? undefined,
              sender_name: matchedRing?.sender_name || sig.sender_name || sig.channel_title,
              content: matchedRing?.content || sig.preview,
              rich_meta: {},
              created_at: matchedRing?.created_at || sig.created_at || ts,
            });
        const resTriage = await deps.twin.processIncomingLarkMessage(session, persistedMsg, {
          forceCreateMatter: true,
          radarSignalId: sigId,
          userInstruction,
        });
        const updatedSig = deps.db.getRadarSignal(sigId) ?? processingSig;
        sendJson(res, 200, {
          ok: true,
          matter: resTriage.matter,
          signal: updatedSig,
          stats: deps.db.getRadarStats(60, now()),
        });
        return;
      }

      if (pathname === '/api/radar/feedback' && method === 'POST') {
        const body = await readJsonBody(req);
        const chatId = typeof body.chat_id === 'string' ? body.chat_id.trim() : '';
        const action = typeof body.action === 'string' ? body.action.trim() : '';
        const chatName = typeof body.chat_name === 'string' ? body.chat_name.trim() : '';
        if (!chatId || (action !== 'mute' && action !== 'unmute')) {
          sendJson(res, 400, { ok: false, error: 'chat_id and action (mute | unmute) are required' });
          return;
        }
        const ts = now();
        const tier = action === 'mute' ? 'muted' : 'watched';
        const label = chatName || chatId;
        const summary =
          action === 'mute'
            ? `已设为静默挡掉「${label}」，后续闲聊不再打扰`
            : `已设为重点关注「${label}」，以后不再挡掉`;
        if (deps.memory) {
          deps.memory.setChatTier(chatId, tier, chatName || undefined);
        }
        const sessKey = `lark:${chatId}`;
        const existingSess = deps.db.getSession(sessKey);
        if (existingSess) {
          const updated = deps.db.upsertSession(
            {
              session_key: sessKey,
              attention_state: action === 'mute' ? 'muted' : 'watching',
            },
            ts,
          );
          deps.bus.emit({ type: 'session.updated', session: updated });
        }
        deps.bus.emit({
          type: 'memory.updated',
          file: 'CONTACTS.md',
          summary,
          updated_at: ts,
        });
        sendJson(res, 200, {
          ok: true,
          chat_id: chatId,
          action,
          summary,
          traits: deps.memory?.listUserProfileTraits() ?? [],
          stats: deps.db.getRadarStats(60, ts),
        });
        return;
      }

      if (pathname === '/api/radar/sync-all' && method === 'POST') {
        const results: Array<{ id: string; kind: string; ok: boolean; newCount: number; error?: string }> = [];
        if (deps.funnel) {
          const enabled = deps.funnel.connectors.listConnectors({ enabledOnly: true });
          for (const conn of enabled) {
            try {
              const r = await deps.funnel.connectors.pollConnector(conn.id);
              results.push({
                id: conn.id,
                kind: conn.kind,
                ok: Boolean(r && !r.error),
                newCount: r?.newItems.length ?? 0,
                ...(r?.error ? { error: r.error } : {}),
              });
            } catch (err) {
              results.push({
                id: conn.id,
                kind: conn.kind,
                ok: false,
                newCount: 0,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }
        sendJson(res, 200, {
          ok: true,
          results,
          connectors: deps.db.listPlatformConnectors(),
          stats: deps.db.getRadarStats(60, now()),
        });
        return;
      }

      // 2a-0b. Human-friendly "About Me" Profile Traits: GET/POST /api/memory/profile, DELETE /api/memory/profile/:traitId
      if (pathname === '/api/memory/profile') {
        if (method === 'GET') {
          const traits = deps.memory?.listUserProfileTraits() ?? [];
          sendJson(res, 200, { ok: true, traits });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const rawSection = typeof body.section === 'string' ? body.section.trim() : 'style';
          const validSec = new Set(['style', 'coding', 'identity', 'contacts']);
          const section = (validSec.has(rawSection) ? rawSection : 'style') as UserProfileTrait['section'];
          const text = typeof body.text === 'string' ? body.text.trim() : '';
          if (!text || !deps.memory) {
            sendJson(res, 400, { ok: false, error: 'text is required' });
            return;
          }
          const added = deps.memory.addUserProfileTrait(section, text);
          deps.bus.emit({
            type: 'memory.updated',
            file: added.trait?.file ?? 'SOUL.md',
            summary: `新增个人画像条目：${text.slice(0, 60)}`,
            updated_at: now(),
          });
          sendJson(res, 200, { ok: added.ok, trait: added.trait ?? null, traits: added.traits });
          return;
        }
      }

      const profileDelMatch = pathname.match(/^\/api\/memory\/profile\/(.+)$/);
      if (method === 'DELETE' && profileDelMatch?.[1]) {
        const traitId = decodeURIComponent(profileDelMatch[1]);
        if (!deps.memory) {
          sendJson(res, 501, { ok: false, error: 'MemoryManager not configured' });
          return;
        }
        const removed = deps.memory.removeUserProfileTrait(traitId);
        if (removed.ok) {
          deps.bus.emit({
            type: 'memory.updated',
            file: traitId.split(':')[0] || 'SOUL.md',
            summary: '已删除一条个人画像记忆',
            updated_at: now(),
          });
        }
        sendJson(res, removed.ok ? 200 : 404, { ok: removed.ok, traits: removed.traits });
        return;
      }

      // 2a-1. GET /api/avatar/:target (Cached Feishu HD avatar proxy + crisp gradient SVG fallback)
      const avatarMatch = pathname.match(/^\/api\/avatar\/([^/]+)$/);
      if (method === 'GET' && avatarMatch?.[1]) {
        const target = decodeURIComponent(avatarMatch[1]).trim() || 'me';
        const info = deps.memory
          ? await deps.memory.resolveAvatarInfo(target)
          : { url: undefined, label: target === 'me' ? '我' : target, isSelf: target === 'me' };
        const tsNow = now();

        if (info.url && /^https?:\/\//i.test(info.url)) {
          const urlHash = createHash('sha256').update(info.url).digest('hex').slice(0, 16);
          const memHit = avatarMemCache.get(urlHash);
          if (memHit && memHit.expiresAt > tsNow) {
            res.writeHead(200, {
              'Content-Type': memHit.contentType,
              'Cache-Control': 'public, max-age=3600',
            });
            res.end(memHit.bytes);
            return;
          }

          const cacheDir = deps.memory?.avatarCacheDir;
          const binPath = cacheDir ? join(cacheDir, `${urlHash}.bin`) : '';
          const metaPath = cacheDir ? join(cacheDir, `${urlHash}.meta.json`) : '';
          if (binPath && metaPath && existsSync(binPath) && existsSync(metaPath)) {
            try {
              const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { contentType?: string };
              const bytes = readFileSync(binPath);
              const ct = meta.contentType || 'image/png';
              avatarMemCache.set(urlHash, { contentType: ct, bytes, expiresAt: tsNow + 3_600_000 });
              res.writeHead(200, {
                'Content-Type': ct,
                'Cache-Control': 'public, max-age=3600',
              });
              res.end(bytes);
              return;
            } catch {
              // fall through to fetch
            }
          }

          try {
            let fetched: { contentType: string; bytes: Buffer } | null = null;
            if (deps.avatarFetcher) {
              fetched = await deps.avatarFetcher(info.url);
            } else {
              const controller = new AbortController();
              const t = setTimeout(() => controller.abort(), 4_000);
              const resp = await fetch(info.url, { signal: controller.signal });
              clearTimeout(t);
              if (resp.ok) {
                const ct = resp.headers.get('content-type') || 'image/png';
                if (ct.toLowerCase().startsWith('image/')) {
                  const arr = new Uint8Array(await resp.arrayBuffer());
                  if (arr.byteLength > 0 && arr.byteLength <= 5 * 1024 * 1024) {
                    fetched = { contentType: ct, bytes: Buffer.from(arr) };
                  }
                }
              }
            }
            if (fetched && fetched.bytes.byteLength > 0) {
              avatarMemCache.set(urlHash, {
                contentType: fetched.contentType,
                bytes: fetched.bytes,
                expiresAt: tsNow + 3_600_000,
              });
              if (cacheDir && binPath && metaPath) {
                try {
                  mkdirSync(cacheDir, { recursive: true });
                  writeFileSync(binPath, fetched.bytes);
                  writeFileSync(metaPath, JSON.stringify({ contentType: fetched.contentType, url: info.url }), 'utf8');
                } catch {
                  // ignore disk cache write failure
                }
              }
              res.writeHead(200, {
                'Content-Type': fetched.contentType,
                'Cache-Control': 'public, max-age=3600',
              });
              res.end(fetched.bytes);
              return;
            }
          } catch {
            // fallback to crisp SVG avatar
          }
        }

        const svg = renderFallbackAvatarSvg(target, info.label);
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(svg);
        return;
      }

      // 2a-2. GET /api/channels/lark/:chatId/context (Background Feishu 원现场 snapshot drawer)
      const larkCtxMatch = pathname.match(/^\/api\/channels\/lark\/([^/]+)\/context$/);
      if (method === 'GET' && larkCtxMatch?.[1]) {
        const chatId = decodeURIComponent(larkCtxMatch[1]).trim();
        const limitRaw = Number(url.searchParams.get('limit') ?? 80);
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, limitRaw)) : 80;
        const ctx = getLarkContextPayload(chatId, limit);
        sendJson(res, 200, { ok: true, ...ctx });
        return;
      }

      // 2a-3. POST /api/a2ui/action (Unified 1-Click SuperAgent A2UI handler)
      if (method === 'POST' && pathname === '/api/a2ui/action') {
        const body = await readJsonBody(req);
        const messageId = typeof body.message_id === 'string' ? body.message_id.trim() : '';
        const actionId =
          typeof body.action_id === 'string' && body.action_id.trim()
            ? body.action_id.trim()
            : typeof body.button_id === 'string' && body.button_id.trim()
              ? body.button_id.trim()
              : '';
        const rawCmd =
          body.command && typeof body.command === 'object'
            ? (body.command as { kind?: unknown; payload?: unknown })
            : null;
        const kind = (
          typeof rawCmd?.kind === 'string'
            ? rawCmd.kind
            : typeof body.kind === 'string'
              ? body.kind
              : ''
        ).trim() as A2UICommandKind;
        const payload = (
          rawCmd?.payload && typeof rawCmd.payload === 'object'
            ? rawCmd.payload
            : body.payload && typeof body.payload === 'object'
              ? body.payload
              : {}
        ) as Record<string, unknown>;
        const viaRaw = typeof body.via === 'string' ? body.via : 'web';
        const via = viaRaw === 'mac' || viaRaw === 'feishu' ? viaRaw : 'web';

        if (!kind) {
          sendJson(res, 400, { ok: false, error: 'command.kind is required' });
          return;
        }

        const markButtonDone = (): ReturnType<SpyDb['getSessionMessage']> => {
          if (!messageId || !actionId) return null;
          const updatedMsg = deps.db.updateA2UIActionButtonState(messageId, actionId, 'done');
          if (updatedMsg) {
            deps.bus.emit({
              type: 'message.updated',
              session_key: updatedMsg.session_key,
              message: updatedMsg,
            });
          }
          return updatedMsg;
        };

        if (kind === 'approve_matter' || kind === 'execute_option') {
          const matterId = typeof payload.matter_id === 'string' ? payload.matter_id.trim() : '';
          if (matterId && deps.delegation) {
            const editedText =
              typeof payload.edited_text === 'string'
                ? payload.edited_text
                : typeof payload.draft_text === 'string'
                  ? payload.draft_text
                  : undefined;
            const subActRaw = typeof payload.action === 'string' ? payload.action.trim() : '';
            const actName: ActOnMatterRequest['action'] =
              subActRaw === 'dismiss' ||
              subActRaw === 'intercept' ||
              subActRaw === 'hand_to_me' ||
              subActRaw === 'followup_correction'
                ? subActRaw
                : editedText
                  ? 'edit_and_send'
                  : 'approve';
            const actRes = await deps.delegation.actOnMatter(matterId, {
              action: actName,
              edited_text: editedText,
              payload_sha: typeof payload.payload_sha === 'string' ? payload.payload_sha : undefined,
              via,
            });
            const updatedMsg = actRes.ok ? markButtonDone() : null;
            sendJson(res, actRes.ok ? 200 : actRes.error === 'stale_matter_revision' ? 409 : 400, {
              ...actRes,
              message: updatedMsg,
              summary: actRes.ok ? '已执行并同步回执' : actRes.error,
            });
            return;
          }
          if (kind === 'execute_option' && typeof payload.prompt === 'string' && deps.twin) {
            const targetKey =
              typeof payload.session_key === 'string' && payload.session_key.trim()
                ? payload.session_key.trim()
                : 'chief';
            const turnRes = await deps.twin.handleSessionMessage(targetKey, {
              mode: 'whisper',
              text: payload.prompt,
              via,
            });
            const updatedMsg = turnRes.ok ? markButtonDone() : null;
            sendJson(res, turnRes.ok ? 200 : 400, {
              ok: turnRes.ok,
              message: updatedMsg ?? turnRes.assistant_message,
              assistant_message: turnRes.assistant_message,
              summary: turnRes.assistant_message?.content?.slice(0, 120),
              error: turnRes.error,
            });
            return;
          }
          sendJson(res, 400, { ok: false, error: 'matter_id or prompt is required' });
          return;
        }

        if (kind === 'undo_ledger') {
          const ledgerId = typeof payload.ledger_id === 'string' ? payload.ledger_id.trim() : '';
          if (!ledgerId) {
            sendJson(res, 400, { ok: false, error: 'ledger_id is required' });
            return;
          }
          const undoRes = await deps.executor.undo(ledgerId);
          const updatedMsg = undoRes.ok ? markButtonDone() : null;
          const undoConflict =
            undoRes.ledger?.outcome === 'partial_undone' ||
            undoRes.error === 'undo_in_progress' ||
            undoRes.error === 'execution_in_progress';
          sendJson(res, undoRes.ok ? 200 : undoConflict ? 409 : 400, {
            ...undoRes,
            message: updatedMsg,
            summary: undoRes.ok ? '已成功撤回该次外发操作' : undoRes.error,
          });
          return;
        }

        if (kind === 'open_feishu_context') {
          const chatId = typeof payload.chat_id === 'string' ? payload.chat_id.trim() : '';
          if (!chatId) {
            sendJson(res, 400, { ok: false, error: 'chat_id is required' });
            return;
          }
          const ctx = getLarkContextPayload(chatId, 80);
          sendJson(res, 200, {
            ok: true,
            channelContext: ctx,
            summary: `已加载飞书原现场（${ctx.messages.length} 条消息）`,
          });
          return;
        }

        if (kind === 'open_url') {
          const targetUrl = typeof payload.url === 'string' ? payload.url.trim() : '';
          sendJson(res, targetUrl ? 200 : 400, {
            ok: Boolean(targetUrl),
            url: targetUrl,
            ...(targetUrl ? {} : { error: 'url is required' }),
          });
          return;
        }

        if (kind === 'open_session') {
          const targetKey = typeof payload.session_key === 'string' ? payload.session_key.trim() : '';
          const sess = targetKey ? deps.db.getSession(targetKey) : null;
          sendJson(res, sess ? 200 : 404, {
            ok: Boolean(sess),
            session_key: targetKey,
            open_session_key: targetKey,
            session: sess,
            ...(sess ? {} : { error: `Session not found: ${targetKey}` }),
          });
          return;
        }

        if (kind === 'spawn_topic_session') {
          if (!deps.twin) {
            sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
            return;
          }
          const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : '新项目推进';
          const topicSess = deps.twin.spawnTopicSession({
            title,
            summary: typeof payload.summary === 'string' ? payload.summary : undefined,
            chat_id: typeof payload.chat_id === 'string' ? payload.chat_id : undefined,
            origin_session_key:
              typeof payload.origin_session_key === 'string' ? payload.origin_session_key : undefined,
            matter_id: typeof payload.matter_id === 'string' ? payload.matter_id : undefined,
            service_ids: Array.isArray(payload.service_ids)
              ? payload.service_ids.filter((x): x is string => typeof x === 'string')
              : undefined,
            keywords: Array.isArray(payload.keywords)
              ? payload.keywords.filter((x): x is string => typeof x === 'string')
              : undefined,
          });
          const updatedMsg = markButtonDone();
          sendJson(res, 200, {
            ok: true,
            session: topicSess,
            open_session_key: topicSess.session_key,
            message: updatedMsg,
            summary: `已拆为独立项目 Session：${topicSess.title}`,
          });
          return;
        }

        if (kind === 'spawn_codex_worktree') {
          if (!deps.twin) {
            sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
            return;
          }
          const opened = await deps.twin.openOrCreateSession({
            kind: 'codex',
            query: typeof payload.repo_name === 'string' ? payload.repo_name : undefined,
            repo_path: typeof payload.repo_path === 'string' ? payload.repo_path : undefined,
            title: typeof payload.title === 'string' ? payload.title : undefined,
            prompt: typeof payload.prompt === 'string' ? payload.prompt : undefined,
            create_worktree: true,
          });
          const updatedMsg = opened.ok ? markButtonDone() : null;
          sendJson(res, opened.ok ? 200 : 400, {
            ...opened,
            open_session_key: opened.session?.session_key,
            message: updatedMsg,
            summary: opened.ok ? `已创建隔离 Worktree 会话：${opened.session?.title}` : opened.error,
          });
          return;
        }

        if (kind === 'tune_autonomy') {
          const resolved = resolveAutonomyTuneInput(payload, {
            fallbackMessageId: messageId || undefined,
            defaultScopeHint: '常规协作事项',
          });
          if (deps.autonomy) {
            const tuned = deps.autonomy.tuneRule({
              ...resolved,
              source: 'a2ui_click',
            });
            const updatedMsg = markButtonDone();
            sendJson(res, 200, {
              ok: true,
              rule: tuned.rule,
              autonomy: tuned.autonomy,
              message: updatedMsg,
              summary: `已更新 AUTONOMY.md：${tuned.rule.description}`,
            });
            return;
          }
          const rule = deps.db.upsertAutonomyRule(
            { ...resolved, source: 'a2ui_click' },
            now(),
          );
          const updatedMsg = markButtonDone();
          sendJson(res, 200, {
            ok: true,
            rule,
            autonomy: getAutonomyPayload(),
            message: updatedMsg,
            summary: `已更新行事准则：${rule.description}`,
          });
          return;
        }

        if (kind === 'manage_watcher') {
          const watcherId = typeof payload.watcher_id === 'string' ? payload.watcher_id.trim() : '';
          const opRaw = typeof payload.op === 'string' ? payload.op.trim() : '';
          if (!watcherId || !['pause', 'resume', 'cancel', 'delete'].includes(opRaw)) {
            sendJson(res, 400, { ok: false, error: 'watcher_id and valid op (pause|resume|cancel|delete) are required' });
            return;
          }
          const op = opRaw as 'pause' | 'resume' | 'cancel' | 'delete';
          const result = deps.autonomy
            ? deps.autonomy.manageWatcher(watcherId, op)
            : (() => {
                if (op === 'delete') {
                  return { ok: deps.db.deleteLiveWatcher(watcherId), deleted: true, watcher: null };
                }
                const ex = deps.db.getLiveWatcher(watcherId);
                if (!ex) return { ok: false, watcher: null };
                const nextStatus: LiveWatcherStatus =
                  op === 'pause' ? 'paused' : op === 'resume' ? 'active' : 'cancelled';
                return {
                  ok: true,
                  watcher: deps.db.upsertLiveWatcher({ ...ex, status: nextStatus }, now()),
                };
              })();
          const updatedMsg = result.ok ? markButtonDone() : null;
          sendJson(res, result.ok ? 200 : 404, {
            ...result,
            watchers: deps.db.listLiveWatchers({ limit: 200 }),
            message: updatedMsg,
            summary: result.ok ? `已更新盯盘状态（${op}）` : `Watcher not found: ${watcherId}`,
          });
          return;
        }

        if (kind === 'open_knowledge_node') {
          const sourceId = typeof payload.source_id === 'string' ? payload.source_id.trim() : '';
          const nodeId = typeof payload.node_id === 'string' ? payload.node_id.trim() : undefined;
          if (!sourceId) {
            sendJson(res, 400, { ok: false, error: 'source_id is required' });
            return;
          }
          if (deps.knowledge) {
            const readRes = deps.knowledge.readNodeAnchor(sourceId, nodeId);
            sendJson(res, readRes.ok ? 200 : 404, readRes);
            return;
          }
          const src = deps.db.getKnowledgeSource(sourceId);
          sendJson(res, src ? 200 : 404, {
            ok: Boolean(src),
            source: src,
            tree: src ? deps.db.listKnowledgeNodes(sourceId) : [],
            ...(src ? {} : { error: `Knowledge source not found: ${sourceId}` }),
          });
          return;
        }

        if (kind === 'send_prompt') {
          if (!deps.twin) {
            sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
            return;
          }
          const promptText = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
          const targetKey =
            typeof payload.session_key === 'string' && payload.session_key.trim()
              ? payload.session_key.trim()
              : 'chief';
          if (!promptText) {
            sendJson(res, 400, { ok: false, error: 'prompt is required' });
            return;
          }
          const turnRes = await deps.twin.handleSessionMessage(targetKey, {
            mode: 'whisper',
            text: promptText,
            via,
          });
          const updatedMsg = turnRes.ok ? markButtonDone() : null;
          sendJson(res, turnRes.ok ? 200 : 400, {
            ok: turnRes.ok,
            message: updatedMsg ?? turnRes.assistant_message,
            assistant_message: turnRes.assistant_message,
            summary: turnRes.assistant_message?.content?.slice(0, 120),
            error: turnRes.error,
          });
          return;
        }

        sendJson(res, 400, { ok: false, error: `Unsupported A2UI command kind: ${kind}` });
        return;
      }

      // 2a-4. Live Watchers CRUD: GET/POST /api/watchers, PATCH/DELETE /api/watchers/:id
      if (pathname === '/api/watchers') {
        if (method === 'GET') {
          const statusParam = url.searchParams.get('status');
          const statuses = parseListParam<LiveWatcherStatus>(statusParam);
          const watchers = deps.autonomy
            ? deps.autonomy.listWatchers({ statuses, limit: 200 })
            : deps.db.listLiveWatchers({ statuses, limit: 200 });
          sendJson(res, 200, {
            ok: true,
            watchers,
            activeCount: watchers.filter((w) => w.status === 'active').length,
            markdown: deps.memory?.read('WATCHERS.md') ?? '',
          });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const title = typeof body.title === 'string' ? body.title.trim() : '';
          const conditionDesc =
            (typeof body.condition_desc === 'string' && body.condition_desc.trim()) || title;
          if (!title) {
            sendJson(res, 400, { ok: false, error: 'title is required' });
            return;
          }
          const keywords = Array.isArray(body.match_keywords)
            ? body.match_keywords.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
            : typeof body.match_keywords === 'string'
              ? body.match_keywords.split(/[,，\s]+/).filter(Boolean)
              : [];
          const input = {
            title,
            origin: (typeof body.origin === 'string' ? body.origin : 'user_explicit') as LiveWatcherOrigin,
            source_kind: (typeof body.source_kind === 'string'
              ? body.source_kind
              : 'feishu') as LiveWatcherSourceKind,
            target_chat_id: typeof body.target_chat_id === 'string' ? body.target_chat_id : null,
            target_sender_id: typeof body.target_sender_id === 'string' ? body.target_sender_id : null,
            target_sender_name:
              typeof body.target_sender_name === 'string' ? body.target_sender_name : null,
            match_keywords: keywords,
            condition_desc: conditionDesc,
            on_match_action: (typeof body.on_match_action === 'string'
              ? body.on_match_action
              : 'notify') as LiveWatcherAction,
            action_prompt: typeof body.action_prompt === 'string' ? body.action_prompt : null,
            route_session_key:
              typeof body.route_session_key === 'string' && body.route_session_key.trim()
                ? body.route_session_key.trim()
                : 'chief',
            deadline_at:
              typeof body.deadline_at === 'number' && Number.isFinite(body.deadline_at)
                ? body.deadline_at
                : null,
          };
          const created = deps.autonomy
            ? deps.autonomy.createWatcher(input, { postCardToSession: body.post_card !== false })
            : { watcher: deps.db.upsertLiveWatcher(input, now()), message: undefined };
          sendJson(res, 200, {
            ok: true,
            watcher: created.watcher,
            message: created.message ?? null,
            watchers: deps.db.listLiveWatchers({ limit: 200 }),
          });
          return;
        }
      }

      const watcherIdMatch = pathname.match(/^\/api\/watchers\/([^/]+)$/);
      if (watcherIdMatch?.[1]) {
        const watcherId = decodeURIComponent(watcherIdMatch[1]);
        if (method === 'PATCH' || method === 'POST') {
          const body = await readJsonBody(req);
          const op = typeof body.op === 'string' ? body.op.trim() : '';
          if (op && ['pause', 'resume', 'cancel', 'done', 'delete'].includes(op) && deps.autonomy) {
            const resManage = deps.autonomy.manageWatcher(
              watcherId,
              op as 'pause' | 'resume' | 'cancel' | 'done' | 'delete',
            );
            sendJson(res, resManage.ok ? 200 : 404, {
              ...resManage,
              watchers: deps.db.listLiveWatchers({ limit: 200 }),
            });
            return;
          }
          const patch: Record<string, unknown> = {};
          if (typeof body.title === 'string') patch.title = body.title;
          if (typeof body.source_kind === 'string') patch.source_kind = body.source_kind;
          if (typeof body.target_chat_id === 'string' || body.target_chat_id === null) {
            patch.target_chat_id = body.target_chat_id;
          }
          if (typeof body.target_sender_id === 'string' || body.target_sender_id === null) {
            patch.target_sender_id = body.target_sender_id;
          }
          if (typeof body.target_sender_name === 'string' || body.target_sender_name === null) {
            patch.target_sender_name = body.target_sender_name;
          }
          if (typeof body.condition_desc === 'string') patch.condition_desc = body.condition_desc;
          if (Array.isArray(body.match_keywords)) {
            patch.match_keywords = body.match_keywords.filter((k): k is string => typeof k === 'string');
          }
          if (typeof body.status === 'string') patch.status = body.status;
          if (typeof body.stage === 'string') patch.stage = body.stage;
          if (typeof body.progress_note === 'string' || body.progress_note === null) {
            patch.progress_note = body.progress_note;
          }
          if (typeof body.matter_id === 'string' || body.matter_id === null) {
            patch.matter_id = body.matter_id;
          }
          if (typeof body.on_match_action === 'string') patch.on_match_action = body.on_match_action;
          if (typeof body.action_prompt === 'string') patch.action_prompt = body.action_prompt;
          if (typeof body.route_session_key === 'string') patch.route_session_key = body.route_session_key;
          if (typeof body.deadline_at === 'number' || body.deadline_at === null) {
            patch.deadline_at = body.deadline_at;
          }
          const updated = deps.autonomy
            ? deps.autonomy.updateWatcher(watcherId, patch)
            : (() => {
                const ex = deps.db.getLiveWatcher(watcherId);
                return ex ? deps.db.upsertLiveWatcher({ ...ex, ...patch, id: watcherId }, now()) : null;
              })();
          if (!updated) {
            sendJson(res, 404, { ok: false, error: `Watcher not found: ${watcherId}` });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            watcher: updated,
            watchers: deps.db.listLiveWatchers({ limit: 200 }),
          });
          return;
        }
        if (method === 'DELETE') {
          const mode = url.searchParams.get('hard') === '1' ? 'delete' : 'cancel';
          const resDel = deps.autonomy
            ? deps.autonomy.manageWatcher(watcherId, mode)
            : { ok: deps.db.deleteLiveWatcher(watcherId), deleted: true };
          sendJson(res, resDel.ok ? 200 : 404, {
            ...resDel,
            deleted: Boolean(resDel.ok),
            watchers: deps.db.listLiveWatchers({ limit: 200 }),
          });
          return;
        }
      }

      // 2a-5. Platform Connectors: GET/POST /api/connectors, PATCH/DELETE /api/connectors/:id, POST /api/connectors/:id/poll
      if (pathname === '/api/connectors') {
        if (method === 'GET') {
          const connectors = deps.funnel
            ? deps.funnel.connectors.listConnectors()
            : deps.db.listPlatformConnectors();
          sendJson(res, 200, { ok: true, connectors });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const kindRaw = typeof body.kind === 'string' ? body.kind.trim() : '';
          const validKinds = new Set<PlatformConnectorKind>([
            'feishu_im',
            'meego_mine',
            'codebase_mrs',
            'bits_mrs',
            'lark_oncall',
            'custom_cli',
          ]);
          if (!validKinds.has(kindRaw as PlatformConnectorKind)) {
            sendJson(res, 400, {
              ok: false,
              error: 'kind must be one of feishu_im, meego_mine, codebase_mrs, bits_mrs, lark_oncall, custom_cli',
            });
            return;
          }
          const cfg: Record<string, unknown> =
            body.config && typeof body.config === 'object'
              ? { ...(body.config as Record<string, unknown>) }
              : {};
          if (typeof body.command === 'string' && body.command.trim()) {
            cfg.command = body.command.trim();
          }
          try {
            const connector = deps.funnel
              ? deps.funnel.connectors.upsertConnector({
                  id: typeof body.id === 'string' ? body.id : undefined,
                  kind: kindRaw as PlatformConnectorKind,
                  name: typeof body.name === 'string' ? body.name : undefined,
                  enabled: body.enabled !== undefined ? Boolean(body.enabled) : true,
                  config: cfg,
                  base_interval_s:
                    typeof body.base_interval_s === 'number' ? body.base_interval_s : undefined,
                  route_session_key:
                    typeof body.route_session_key === 'string' ? body.route_session_key : undefined,
                })
              : deps.db.upsertPlatformConnector(
                  {
                    id: typeof body.id === 'string' ? body.id : undefined,
                    kind: kindRaw as PlatformConnectorKind,
                    name: typeof body.name === 'string' ? body.name : undefined,
                    enabled: body.enabled !== undefined ? Boolean(body.enabled) : true,
                    config: cfg,
                    base_interval_s:
                      typeof body.base_interval_s === 'number' ? body.base_interval_s : undefined,
                    route_session_key:
                      typeof body.route_session_key === 'string' ? body.route_session_key : undefined,
                  },
                  now(),
                );
            sendJson(res, 200, {
              ok: true,
              connector,
              connectors: deps.db.listPlatformConnectors(),
            });
          } catch (err) {
            sendJson(res, 400, {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
      }

      const connectorPollMatch = pathname.match(/^\/api\/connectors\/([^/]+)\/poll$/);
      if (method === 'POST' && connectorPollMatch?.[1]) {
        const connectorId = decodeURIComponent(connectorPollMatch[1]);
        if (!deps.funnel) {
          sendJson(res, 501, { ok: false, error: 'PerceptionFunnel not configured' });
          return;
        }
        const pollRes = await deps.funnel.connectors.pollConnector(connectorId);
        if (!pollRes) {
          sendJson(res, 404, { ok: false, error: `Connector not found: ${connectorId}` });
          return;
        }
        sendJson(res, pollRes.error ? 502 : 200, {
          ok: !pollRes.error,
          ...pollRes,
          connectors: deps.db.listPlatformConnectors(),
        });
        return;
      }

      const connectorIdMatch = pathname.match(/^\/api\/connectors\/([^/]+)$/);
      if (connectorIdMatch?.[1]) {
        const connectorId = decodeURIComponent(connectorIdMatch[1]);
        if (method === 'PATCH' || method === 'POST') {
          const body = await readJsonBody(req);
          try {
            const updated = deps.funnel
              ? deps.funnel.connectors.patchConnector(connectorId, {
                  ...(typeof body.name === 'string' ? { name: body.name } : {}),
                  ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
                  ...(body.config && typeof body.config === 'object'
                    ? { config: body.config as Record<string, unknown> }
                    : {}),
                  ...(typeof body.base_interval_s === 'number'
                    ? { base_interval_s: body.base_interval_s }
                    : {}),
                  ...(typeof body.route_session_key === 'string'
                    ? { route_session_key: body.route_session_key }
                    : {}),
                })
              : (() => {
                  const ex = deps.db.getPlatformConnector(connectorId);
                  if (!ex) return null;
                  return deps.db.upsertPlatformConnector(
                    {
                      ...ex,
                      ...(typeof body.name === 'string' ? { name: body.name } : {}),
                      ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
                    },
                    now(),
                  );
                })();
            if (!updated) {
              sendJson(res, 404, { ok: false, error: `Connector not found: ${connectorId}` });
              return;
            }
            sendJson(res, 200, {
              ok: true,
              connector: updated,
              connectors: deps.db.listPlatformConnectors(),
            });
          } catch (err) {
            sendJson(res, 400, {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
        if (method === 'DELETE') {
          const deleted = deps.db.deletePlatformConnector(connectorId);
          const connectors = deps.db.listPlatformConnectors();
          if (deleted) {
            deps.bus.emit({ type: 'connector.updated', connectors });
          }
          sendJson(res, deleted ? 200 : 404, { ok: deleted, deleted, connectors });
          return;
        }
      }

      // 2a-6. Natural Autonomy: GET/POST /api/autonomy, POST /api/autonomy/preset, POST /api/autonomy/tune, POST /api/autonomy/pause, DELETE /api/autonomy/rules/:id
      if (pathname === '/api/autonomy/preset' && method === 'POST') {
        const body = await readJsonBody(req);
        const rawPreset = typeof body.preset === 'string' ? body.preset.trim() : '';
        if (rawPreset !== 'ask_all' && rawPreset !== 'balanced' && rawPreset !== 'proactive') {
          sendJson(res, 400, { ok: false, error: 'preset must be ask_all | balanced | proactive' });
          return;
        }
        const preset = rawPreset as AutonomyPreset;
        const autonomy = deps.autonomy
          ? deps.autonomy.setPreset(preset)
          : (() => {
              const ts = now();
              deps.db.setCursor('autonomy:preset', preset, ts);
              deps.db.setGlobalPause(preset === 'ask_all', null, ts);
              return getAutonomyPayload();
            })();
        sendJson(res, 200, {
          ok: true,
          preset,
          autonomy,
          globalPause: { paused: autonomy.paused, until: autonomy.paused_until },
        });
        return;
      }

      if (pathname === '/api/autonomy/pause' && method === 'POST') {
        const body = await readJsonBody(req);
        const paused = Boolean(body.paused);
        const durationMin =
          typeof body.duration_minutes === 'number' && Number.isFinite(body.duration_minutes)
            ? body.duration_minutes
            : undefined;
        const autonomy = deps.autonomy
          ? deps.autonomy.setPaused(paused, durationMin)
          : (() => {
              const until =
                paused && durationMin ? now() + Math.round(durationMin * 60_000) : null;
              deps.db.setGlobalPause(paused, until, now());
              return getAutonomyPayload();
            })();
        sendJson(res, 200, {
          ok: true,
          autonomy,
          globalPause: { paused: autonomy.paused, until: autonomy.paused_until },
          paused: autonomy.paused,
          until: autonomy.paused_until,
        });
        return;
      }

      if (pathname === '/api/autonomy/tune' && method === 'POST') {
        const body = await readJsonBody(req);
        if (typeof body.markdown === 'string') {
          const autonomy = deps.autonomy
            ? deps.autonomy.updateAutonomyMarkdown(body.markdown)
            : (() => {
                deps.memory?.write('AUTONOMY.md', body.markdown as string);
                return getAutonomyPayload();
              })();
          sendJson(res, 200, { ok: true, autonomy, ...autonomy });
          return;
        }
        const resolved = resolveAutonomyTuneInput(body);
        if (!resolved.scope_hint && !resolved.id) {
          sendJson(res, 400, { ok: false, error: 'scope_hint, description, id, or markdown is required' });
          return;
        }
        const sourceRaw = typeof body.source === 'string' ? body.source : 'chat_instruction';
        const ruleSource =
          sourceRaw === 'a2ui_click' || sourceRaw === 'manual_edit'
            ? sourceRaw
            : 'chat_instruction';
        const tuned = deps.autonomy
          ? deps.autonomy.tuneRule({
              ...resolved,
              source: ruleSource,
            })
          : {
              rule: deps.db.upsertAutonomyRule({ ...resolved, source: ruleSource }, now()),
              autonomy: getAutonomyPayload(),
            };
        sendJson(res, 200, { ok: true, rule: tuned.rule, autonomy: tuned.autonomy });
        return;
      }

      const autonomyRuleDelMatch = pathname.match(/^\/api\/autonomy\/rules\/([^/]+)$/);
      if (method === 'DELETE' && autonomyRuleDelMatch?.[1]) {
        const ruleId = decodeURIComponent(autonomyRuleDelMatch[1]);
        const resDel = deps.autonomy
          ? deps.autonomy.deleteRule(ruleId)
          : { deleted: deps.db.deleteAutonomyRule(ruleId), autonomy: getAutonomyPayload() };
        sendJson(res, 200, { ok: true, ...resDel });
        return;
      }

      if (pathname === '/api/autonomy' || pathname === '/api/autonomy/markdown') {
        if (method === 'GET') {
          const autonomy = getAutonomyPayload();
          sendJson(res, 200, { ok: true, autonomy, ...autonomy });
          return;
        }
        if (method === 'POST' || method === 'PUT') {
          const body = await readJsonBody(req);
          const md =
            typeof body.markdown === 'string'
              ? body.markdown
              : typeof body.content === 'string'
                ? body.content
                : null;
          if (md === null) {
            sendJson(res, 400, { ok: false, error: 'markdown string is required' });
            return;
          }
          const autonomy = deps.autonomy
            ? deps.autonomy.updateAutonomyMarkdown(md)
            : (() => {
                deps.memory?.write('AUTONOMY.md', md);
                return getAutonomyPayload();
              })();
          sendJson(res, 200, { ok: true, autonomy, ...autonomy });
          return;
        }
      }

      // 2a-7. Knowledge: GET /api/knowledge, POST /api/knowledge/ingest, POST /api/knowledge/ignore, GET/DELETE /api/knowledge/:sourceId, GET /api/knowledge/:sourceId/nodes/:nodeId
      if (pathname === '/api/knowledge/ignore' && method === 'POST') {
        if (!deps.knowledge) {
          sendJson(res, 501, { ok: false, error: 'KnowledgeEngine not configured' });
          return;
        }
        const body = await readJsonBody(req);
        const pattern = typeof body.pattern === 'string' ? body.pattern.trim() : '';
        const action = body.action === 'remove' ? 'remove' : 'add';
        if (!pattern) {
          sendJson(res, 400, { ok: false, error: 'pattern is required' });
          return;
        }
        const patterns =
          action === 'remove'
            ? deps.knowledge.removeIgnoredPattern(pattern)
            : deps.knowledge.addIgnoredPattern(pattern);
        if (typeof body.delete_source_id === 'string' && body.delete_source_id.trim()) {
          deps.knowledge.deleteSource(body.delete_source_id.trim());
        }
        sendJson(res, 200, {
          ok: true,
          ignoredPatterns: patterns,
          knowledgeSummary: getKnowledgeSummaryPayload(),
        });
        return;
      }

      if (pathname === '/api/knowledge/ingest' && method === 'POST') {
        if (!deps.knowledge) {
          sendJson(res, 501, { ok: false, error: 'KnowledgeEngine not configured' });
          return;
        }
        const body = await readJsonBody(req);
        const rawInput = typeof body.input === 'string' ? body.input.trim() : '';
        if (!rawInput) {
          sendJson(res, 400, { ok: false, error: 'input is required' });
          return;
        }
        const sessionKey =
          typeof body.session_key === 'string' && body.session_key.trim()
            ? body.session_key.trim()
            : 'chief';
        const ingested = await deps.knowledge.ingest({
          input: rawInput,
          note: typeof body.note === 'string' ? body.note : undefined,
          title: typeof body.title === 'string' ? body.title : undefined,
          session_key: sessionKey,
          use_codex_skill: typeof body.use_codex_skill === 'boolean' ? body.use_codex_skill : undefined,
        });

        // Also post the interactive `knowledge_ingested` A2UI card into the target session unless suppressed!
        if (body.post_card !== false && deps.db.getSession(sessionKey)) {
          const tsNow = now();
          const { message } = deps.db.upsertSessionMessage({
            session_key: sessionKey,
            ext_id: `ki_card_${ingested.source.id}_${tsNow}`,
            role: sessionKey === 'chief' ? 'chief_twin' : 'topic_twin',
            sender_name: '🧠 记忆树 Skill',
            content: ingested.a2uiCard.headline,
            rich_meta: {
              source_id: ingested.source.id,
              a2ui: ingested.a2uiCard,
            },
            created_at: tsNow,
          });
          deps.bus.emit({ type: 'message.created', session_key: sessionKey, message });
        }

        const knowledgeSummary = deps.knowledge.getSummary(30);
        sendJson(res, 200, {
          ok: true,
          source: ingested.source,
          source_id: ingested.source.id,
          title: ingested.source.title,
          node_count: ingested.source.node_count,
          summary: ingested.source.summary,
          tree: ingested.tree,
          wikiMarkdown: ingested.wikiMarkdown,
          a2uiCard: ingested.a2uiCard,
          knowledgeSummary,
        });
        return;
      }

      if (pathname === '/api/knowledge' && method === 'GET') {
        const query = (url.searchParams.get('q') ?? '').trim();
        const summary = getKnowledgeSummaryPayload();
        const sources = deps.knowledge
          ? deps.knowledge.listSources(100)
          : deps.db.listKnowledgeSources(100);
        const hits = query
          ? deps.knowledge
            ? deps.knowledge.searchNodes(query, 16)
            : deps.db.searchKnowledgeNodes(query, 16)
          : [];
        sendJson(res, 200, {
          ok: true,
          sources,
          ...summary,
          ...(query ? { hits } : {}),
        });
        return;
      }

      const knowledgeRelearnMatch = pathname.match(/^\/api\/knowledge\/([^/]+)\/relearn$/);
      if (method === 'POST' && knowledgeRelearnMatch?.[1]) {
        if (!deps.knowledge) {
          sendJson(res, 501, { ok: false, error: 'KnowledgeEngine not configured' });
          return;
        }
        const sourceId = decodeURIComponent(knowledgeRelearnMatch[1]);
        const existing = deps.db.getKnowledgeSource(sourceId);
        if (!existing) {
          sendJson(res, 404, { ok: false, error: `Knowledge source not found: ${sourceId}` });
          return;
        }
        const body = await readJsonBody(req);
        const useCodexSkill = typeof body.use_codex_skill === 'boolean' ? body.use_codex_skill : undefined;
        const note = typeof body.note === 'string' ? body.note : undefined;
        if (body.sync === true) {
          const result = await deps.knowledge.relearnSource(sourceId, { useCodexSkill, note });
          sendJson(res, 200, {
            ok: Boolean(result?.ok),
            source: result?.source ?? null,
            source_id: result?.source.id ?? sourceId,
            node_count: result?.source.node_count ?? 0,
            knowledgeSummary: getKnowledgeSummaryPayload(),
          });
        } else {
          void deps.knowledge.relearnSource(sourceId, { useCodexSkill, note }).catch(() => {});
          sendJson(res, 202, { ok: true, started: true, source_id: sourceId });
        }
        return;
      }

      const knowledgeNodeMatch = pathname.match(/^\/api\/knowledge\/([^/]+)\/nodes\/([^/]+)$/);
      if (method === 'GET' && knowledgeNodeMatch?.[1] && knowledgeNodeMatch[2]) {
        const sourceId = decodeURIComponent(knowledgeNodeMatch[1]);
        const nodeId = decodeURIComponent(knowledgeNodeMatch[2]);
        if (deps.knowledge) {
          const anchorRes = deps.knowledge.readNodeAnchor(sourceId, nodeId);
          sendJson(res, anchorRes.ok ? 200 : 404, anchorRes);
          return;
        }
        const node = deps.db.getKnowledgeNode(nodeId);
        sendJson(res, node ? 200 : 404, { ok: Boolean(node), node });
        return;
      }

      const knowledgeSourceMatch = pathname.match(/^\/api\/knowledge\/([^/]+)$/);
      if (knowledgeSourceMatch?.[1]) {
        const sourceId = decodeURIComponent(knowledgeSourceMatch[1]);
        if (method === 'GET') {
          const detail = deps.knowledge
            ? deps.knowledge.getSourceDetail(sourceId)
            : (() => {
                const src = deps.db.getKnowledgeSource(sourceId);
                return src ? { source: src, tree: deps.db.listKnowledgeNodes(sourceId), wikiMarkdown: '' } : null;
              })();
          if (!detail) {
            sendJson(res, 404, { ok: false, error: `Knowledge source not found: ${sourceId}` });
            return;
          }
          sendJson(res, 200, { ok: true, ...detail });
          return;
        }
        if (method === 'DELETE') {
          const deleted = deps.knowledge
            ? deps.knowledge.deleteSource(sourceId)
            : deps.db.deleteKnowledgeSource(sourceId);
          sendJson(res, deleted ? 200 : 404, {
            ok: deleted,
            deleted,
            knowledgeSummary: getKnowledgeSummaryPayload(),
          });
          return;
        }
      }

      // 2b. GET /api/sessions (?filter=all|chief|topic|meeting|codex|lark & ?include_channels=1)
      if (method === 'GET' && pathname === '/api/sessions') {
        const rawFilter = (url.searchParams.get('filter') ?? 'all').trim().toLowerCase();
        const filter: 'all' | SessionKind =
          rawFilter === 'chief' ||
          rawFilter === 'topic' ||
          rawFilter === 'lark' ||
          rawFilter === 'meeting' ||
          rawFilter === 'codex'
            ? rawFilter
            : 'all';
        const includeChannels =
          url.searchParams.get('include_channels') === '1' ||
          url.searchParams.get('include_channels') === 'true' ||
          filter === 'lark';
        const { sessions, activeLanes } = hydrateSessionsWithLanes(filter, { includeChannels });
        sendJson(res, 200, {
          ok: true,
          filter,
          include_channels: includeChannels,
          sessions,
          activeLanes,
        });
        return;
      }

      // 2c. POST /api/sessions/open
      if (method === 'POST' && pathname === '/api/sessions/open') {
        const body = await readJsonBody(req);
        const kindRaw = typeof body.kind === 'string' ? body.kind.trim().toLowerCase() : '';
        if (kindRaw !== 'lark' && kindRaw !== 'topic' && kindRaw !== 'codex' && kindRaw !== 'meeting') {
          sendJson(res, 400, { ok: false, error: 'kind must be one of topic, codex, meeting, lark' });
          return;
        }
        if (kindRaw === 'meeting' && deps.meetingRoom) {
          const started = await deps.meetingRoom.control('new', {
            action: 'start_manual',
            title: typeof body.title === 'string' ? body.title : (typeof body.query === 'string' ? body.query : undefined),
            chat_id: typeof body.chat_id === 'string' ? body.chat_id : undefined,
          });
          sendJson(res, started.ok ? 200 : 400, started);
          return;
        }
        if (!deps.twin) {
          sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
          return;
        }
        const opened = await deps.twin.openOrCreateSession({
          kind: kindRaw,
          query: typeof body.query === 'string' ? body.query : undefined,
          chat_id: typeof body.chat_id === 'string' ? body.chat_id : undefined,
          repo_path: typeof body.repo_path === 'string' ? body.repo_path : undefined,
          prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
          create_worktree: Boolean(body.create_worktree),
          title: typeof body.title === 'string' ? body.title : undefined,
          summary: typeof body.summary === 'string' ? body.summary : undefined,
          keywords: Array.isArray(body.keywords)
            ? body.keywords.filter((k): k is string => typeof k === 'string')
            : undefined,
          service_ids: Array.isArray(body.service_ids)
            ? body.service_ids.filter((k): k is string => typeof k === 'string')
            : undefined,
        });
        sendJson(res, opened.ok ? 200 : 400, opened);
        return;
      }

      // 2d. POST /api/sessions/:sessionKey/(message|steer|interrupt)
      const sessionActionMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/(message|steer|interrupt)$/);
      if (method === 'POST' && sessionActionMatch?.[1] && sessionActionMatch[2]) {
        const sessionKey = decodeURIComponent(sessionActionMatch[1]);
        const sub = sessionActionMatch[2];
        const body = await readJsonBody(req);

        if (!deps.twin) {
          sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
          return;
        }

        if (sub === 'message') {
          const text = typeof body.text === 'string' ? body.text.trim() : '';
          if (!text) {
            sendJson(res, 400, { ok: false, error: 'text is required' });
            return;
          }
          const mode = body.mode === 'send_as_me' ? 'send_as_me' : 'whisper';
          if (mode === 'send_as_me' && body.confirm_direct_send !== true) {
            sendJson(res, 400, {
              ok: false,
              error: 'confirm_direct_send_required: explicit Tab confirmation is required for send_as_me',
            });
            return;
          }
          const viaRaw = typeof body.via === 'string' ? body.via : 'web';
          const via = viaRaw === 'mac' || viaRaw === 'feishu' ? viaRaw : 'web';
          const result = await deps.twin.handleSessionMessage(sessionKey, {
            mode,
            text,
            reply_to_msg_id: typeof body.reply_to_msg_id === 'string' ? body.reply_to_msg_id : undefined,
            effort: typeof body.effort === 'string' ? body.effort : undefined,
            confirm_direct_send: body.confirm_direct_send === true,
            partner_mode: body.partner_mode === true,
            matter_id: typeof body.matter_id === 'string' ? body.matter_id.trim() : undefined,
            draft_reply_only: body.draft_reply_only === true,
            via,
          });
          sendJson(res, result.ok ? 200 : 400, {
            ...result,
            message: result.assistant_message ?? result.user_message ?? null,
          });
          return;
        }

        if (sub === 'steer') {
          const text = typeof body.text === 'string' ? body.text.trim() : '';
          const action =
            body.action === 'conclude_now' || body.action === 'rethink' ? body.action : undefined;
          const result = await deps.twin.steerSession(sessionKey, text, action);
          sendJson(res, result.ok ? 200 : 400, result);
          return;
        }

        if (sub === 'interrupt') {
          const result = await deps.twin.interruptSession(sessionKey);
          sendJson(res, 200, result);
          return;
        }
      }

      // 2e. GET /api/sessions/:sessionKey (Marks local unread=0 + seen_in_origin_at; NEVER sends Feishu read receipt!)
      const sessionGetMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (method === 'GET' && sessionGetMatch?.[1]) {
        const sessionKey = decodeURIComponent(sessionGetMatch[1]);
        const ts = now();
        let sess = deps.db.getSession(sessionKey);

        // Lazy hydration for local Codex threads when opened on demand
        if (sessionKey.startsWith('codex:') && deps.appServer) {
          const existingMsgs = deps.db.listSessionMessages(sessionKey, 5);
          if (existingMsgs.length === 0) {
            const threadId = sessionKey.slice('codex:'.length);
            const loaded = await deps.appServer.readCodexThread(threadId).catch(() => null);
            if (loaded?.thread) {
              sess = deps.db.upsertSession(
                {
                  session_key: sessionKey,
                  kind: 'codex',
                  subkind: sess?.subkind || 'local_codex',
                  title: sess?.title || loaded.thread.title,
                  last_message_preview: loaded.thread.preview,
                  last_activity_at: loaded.thread.updated_at || ts,
                  metadata: {
                    thread_id: loaded.thread.thread_id,
                    cwd: loaded.thread.cwd,
                    branch: loaded.thread.branch,
                    model: loaded.thread.model,
                  },
                },
                ts,
              );
              for (const msg of loaded.messages) {
                deps.db.upsertSessionMessage(msg);
              }
            }
          }
        }

        if (!sess) {
          sendJson(res, 404, { ok: false, error: `Session not found: ${sessionKey}` });
          return;
        }

        const isPeek =
          url.searchParams.get('peek') === '1' ||
          url.searchParams.get('peek') === 'true' ||
          sessionKey === 'chief';
        let updatedSess = sess;
        if (!isPeek) {
          const readRes = deps.db.markSessionRead(sessionKey, ts);
          for (const marked of readRes.markedMatters) {
            deps.bus.emit({ type: 'matter.updated', matter: marked });
          }
          updatedSess = readRes.session ?? sess;
        }
        const activeLane =
          deps.appServer?.getActiveLanes().find((l) => l.session_key === sessionKey) ?? null;
        const messages = deps.db.listSessionMessages(sessionKey, 200);
        const matterMap = new Map<string, ReturnType<SpyDb['listMatters']>[number]>();
        const directMatters =
          sessionKey === 'chief'
            ? deps.db.listMatters({ limit: 120 })
            : deps.db.listMatters({ sessionKey, limit: 80 });
        for (const m of directMatters) matterMap.set(m.id, m);
        // P1-5: Also include matters referenced by A2UI messages or bound topic chat_ids!
        for (const msg of messages) {
          const mid = msg.rich_meta?.matter_id;
          if (mid && !matterMap.has(mid)) {
            const linked = deps.db.getMatter(mid);
            if (linked) matterMap.set(linked.id, linked);
          }
        }
        if (sessionKey.startsWith('topic:') && Array.isArray(updatedSess.metadata?.chat_ids)) {
          for (const cid of updatedSess.metadata.chat_ids as unknown[]) {
            if (typeof cid === 'string' && cid.trim()) {
              for (const m of deps.db.listMatters({ sessionKey: `lark:${cid.trim()}`, limit: 40 })) {
                if (!matterMap.has(m.id)) matterMap.set(m.id, m);
              }
            }
          }
        }
        const matters = [...matterMap.values()].sort((a, b) => b.updated_at - a.updated_at);
        const tracesByTurn = deps.db.listRecentTracesBySession(sessionKey, 300);
        // P1-5: Aggregate cross-channel triage traces referenced by `msg.rich_meta.turn_id`
        // so `[⚡ 思考轨迹]` stays intact after page reload in `chief` and `topic:*`!
        for (const msg of messages) {
          const tid = msg.rich_meta?.turn_id;
          if (tid && !tracesByTurn[tid]) {
            const turnEvents = deps.db.listTraceEventsByTurn(tid);
            if (turnEvents.length > 0) {
              tracesByTurn[tid] = turnEvents;
            }
          }
        }
        const unpackedContext: UnpackedContextCard[] = [];
        for (const m of messages) {
          if (Array.isArray(m.rich_meta?.unpacked)) {
            unpackedContext.push(...m.rich_meta.unpacked);
          }
        }
        const rules = deps.db.listDelegationRules({ enabledOnly: true });
        const delegationRule =
          rules.find((r) => r.scope_type === 'session' && r.scope_target === sessionKey && !r.category) ??
          rules.find((r) => r.scope_type === 'session' && r.scope_target === sessionKey) ??
          null;

        sendJson(res, 200, {
          ok: true,
          session: { ...updatedSess, active_lane: activeLane },
          messages,
          matters,
          tracesByTurn,
          unpackedContext,
          delegationRule,
        });
        return;
      }

      // 2f-0. POST /api/matters/:matterId/exclude-evidence — remove wrong memory chip & optionally delete source / rethink
      const matterExcludeEvMatch = pathname.match(/^\/api\/matters\/([^/]+)\/exclude-evidence$/);
      if (method === 'POST' && matterExcludeEvMatch?.[1]) {
        const matterId = decodeURIComponent(matterExcludeEvMatch[1]);
        const existing = deps.db.getMatter(matterId);
        if (!existing) {
          sendJson(res, 404, { ok: false, error: `Matter not found: ${matterId}` });
          return;
        }
        const body = await readJsonBody(req);
        const sourceId = typeof body.source_id === 'string' ? body.source_id.trim() : '';
        const titleMatch = typeof body.title === 'string' ? body.title.trim() : '';
        const idx = typeof body.index === 'number' && Number.isInteger(body.index) ? body.index : -1;
        const deleteSource = body.delete_source === true;
        const rethink = body.rethink === true;

        let resolvedSourceId = sourceId;
        const nextEvidence = existing.evidence.filter((ev, i) => {
          if (idx >= 0 && i === idx) {
            if (!resolvedSourceId && ev.source_id) resolvedSourceId = ev.source_id;
            return false;
          }
          if (sourceId && ev.source_id === sourceId) return false;
          if (titleMatch && ev.title === titleMatch) {
            if (!resolvedSourceId && ev.source_id) resolvedSourceId = ev.source_id;
            return false;
          }
          return true;
        });

        // Fallback: if evidence had `记忆·<title>` without source_id, resolve matching knowledge source
        if (!resolvedSourceId && titleMatch.startsWith('记忆·')) {
          const cleanTitle = titleMatch.slice('记忆·'.length).trim();
          const matchedSrc = deps.db
            .listKnowledgeSources(200)
            .find((s) => s.title === cleanTitle || s.title.includes(cleanTitle));
          if (matchedSrc) resolvedSourceId = matchedSrc.id;
        }

        const nextExcluded = [
          ...new Set([
            ...(existing.excluded_memory_ids ?? []),
            ...(resolvedSourceId ? [resolvedSourceId] : []),
          ]),
        ];

        let deletedSource = false;
        if (deleteSource && resolvedSourceId && deps.knowledge) {
          deletedSource = deps.knowledge.deleteSource(resolvedSourceId);
        }

        let updated = deps.db.upsertMatter({
          ...existing,
          evidence: nextEvidence,
          excluded_memory_ids: nextExcluded,
          updated_at: now(),
        });
        deps.bus.emit({ type: 'matter.updated', matter: updated });

        if (rethink && deps.twin) {
          const r = await deps.twin.rethinkMatter(matterId, {
            excludeSourceIds: nextExcluded,
          });
          if (r.matter) updated = r.matter;
        }

        sendJson(res, 200, {
          ok: true,
          matter: updated,
          excluded_source_id: resolvedSourceId || null,
          deleted_source: deletedSource,
        });
        return;
      }

      // 2f-1. POST /api/matters/:matterId/rethink — instruct TwinAgent to re-investigate & rewrite card in place
      const matterRethinkMatch = pathname.match(/^\/api\/matters\/([^/]+)\/rethink$/);
      if (method === 'POST' && matterRethinkMatch?.[1]) {
        if (!deps.twin) {
          sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
          return;
        }
        const matterId = decodeURIComponent(matterRethinkMatch[1]);
        const body = await readJsonBody(req);
        const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : undefined;
        const excludeSourceIds = Array.isArray(body.exclude_source_ids)
          ? (body.exclude_source_ids as unknown[]).map((x) => String(x).trim()).filter(Boolean)
          : undefined;
        const resRethink = await deps.twin.rethinkMatter(matterId, {
          instruction,
          excludeSourceIds,
        });
        sendJson(res, resRethink.ok ? 200 : 404, resRethink);
        return;
      }

      // 2f-1b. POST /api/matters/:matterId/investigate — Decoupled read-only multi-repo root-cause investigation (ZERO outbound messages!)
      const matterInvestigateMatch = pathname.match(/^\/api\/matters\/([^/]+)\/investigate$/);
      if (method === 'POST' && matterInvestigateMatch?.[1]) {
        if (!deps.twin) {
          sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
          return;
        }
        const matterId = decodeURIComponent(matterInvestigateMatch[1]);
        const existing = deps.db.getMatter(matterId);
        if (!existing) {
          sendJson(res, 404, { ok: false, error: `Matter not found: ${matterId}` });
          return;
        }
        const body = await readJsonBody(req);
        const repos = Array.isArray(body.repos)
          ? (body.repos as unknown[]).map((x) => String(x).trim()).filter(Boolean)
          : undefined;
        const goal = typeof body.goal === 'string' ? body.goal.trim() : undefined;
        const extraClue =
          typeof body.extra_clue === 'string'
            ? body.extra_clue.trim()
            : typeof body.clue === 'string'
              ? body.clue.trim()
              : undefined;
        if (body.sync === true) {
          const out = await deps.twin.investigateMatter(matterId, { repos, goal, extraClue });
          sendJson(res, out.ok ? 200 : 500, out);
        } else {
          const promise = deps.twin.investigateMatter(matterId, { repos, goal, extraClue });
          void promise.catch(() => {});
          sendJson(res, 202, {
            ok: true,
            started: true,
            matter: deps.db.getMatter(matterId) ?? existing,
          });
        }
        return;
      }

      // 2f-1c. POST /api/matters/:matterId/spawn-fix — Spawn isolated Git Worktree fix from root-cause report
      const matterSpawnFixMatch = pathname.match(/^\/api\/matters\/([^/]+)\/spawn-fix$/);
      if (method === 'POST' && matterSpawnFixMatch?.[1]) {
        if (!deps.twin) {
          sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
          return;
        }
        const matterId = decodeURIComponent(matterSpawnFixMatch[1]);
        const body = await readJsonBody(req);
        const repoPath = typeof body.repo_path === 'string' ? body.repo_path.trim() : undefined;
        const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : undefined;
        const out = await deps.twin.spawnWorktreeFixForMatter(matterId, { repoPath, instruction });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      // 2f-1d. POST /api/tasks/create — Unified `+ 新建任务` (standalone investigation / worktree fix / watcher)
      if (method === 'POST' && pathname === '/api/tasks/create') {
        if (!deps.twin) {
          sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
          return;
        }
        const body = await readJsonBody(req);
        const kindRaw = typeof body.kind === 'string' ? body.kind.trim() : 'investigate';
        const kind: 'investigate' | 'worktree_fix' | 'watcher' =
          kindRaw === 'worktree_fix' || kindRaw === 'watcher' ? kindRaw : 'investigate';
        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        if (!prompt) {
          sendJson(res, 400, { ok: false, error: 'prompt is required' });
          return;
        }
        const out = await deps.twin.createStandaloneTask({
          kind,
          title: typeof body.title === 'string' ? body.title.trim() : undefined,
          prompt,
          repos: Array.isArray(body.repos)
            ? (body.repos as unknown[]).map((x) => String(x).trim()).filter(Boolean)
            : undefined,
          target_name: typeof body.target_name === 'string' ? body.target_name.trim() : undefined,
          target_chat_id: typeof body.target_chat_id === 'string' ? body.target_chat_id.trim() : undefined,
          sync: body.sync === true,
        });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      // 2f-1e. POST /api/matters/:matterId/promote-task — Promote Matter into persistent Task (`🎯 任务中`)
      const promoteTaskMatch = pathname.match(/^\/api\/matters\/([^/]+)\/promote-task$/);
      if (method === 'POST' && promoteTaskMatch?.[1]) {
        if (!deps.twin) {
          sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
          return;
        }
        const matterId = decodeURIComponent(promoteTaskMatch[1]);
        const body = await readJsonBody(req);
        const repos = Array.isArray(body.repos)
          ? (body.repos as unknown[]).map((x) => String(x).trim()).filter(Boolean)
          : undefined;
        const goal = typeof body.goal === 'string' ? body.goal.trim() : undefined;
        const autoInvestigate = body.auto_investigate !== false;
        const out = await deps.twin.promoteMatterToTask(matterId, {
          repos,
          goal,
          autoInvestigate,
          sync: body.sync === true,
        });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      // 2f-1f. PATCH /api/matters/:matterId/task — Update Task stage, repos, title, or clear unread
      const patchTaskMatch = pathname.match(/^\/api\/matters\/([^/]+)\/task$/);
      if (method === 'PATCH' && patchTaskMatch?.[1]) {
        if (!deps.twin) {
          sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
          return;
        }
        const matterId = decodeURIComponent(patchTaskMatch[1]);
        const body = await readJsonBody(req);
        const stageRaw = typeof body.task_stage === 'string' ? body.task_stage.trim() : undefined;
        const validStages = new Set(['investigating', 'working', 'waiting', 'resolved']);
        const out = deps.twin.updateTaskState(matterId, {
          task_stage: stageRaw && validStages.has(stageRaw) ? (stageRaw as 'investigating' | 'working' | 'waiting' | 'resolved') : undefined,
          title: typeof body.title === 'string' ? body.title.trim() : undefined,
          investigation_repos: Array.isArray(body.investigation_repos)
            ? (body.investigation_repos as unknown[]).map((x) => String(x).trim()).filter(Boolean)
            : undefined,
          clear_unread: body.clear_unread === true,
        });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      // 2f-1g. POST /api/matters/:matterId/task/steps — Manage Action Checklist (`add` | `toggle` | `delete` | `run`)
      const taskStepsMatch = pathname.match(/^\/api\/matters\/([^/]+)\/task\/steps$/);
      if (method === 'POST' && taskStepsMatch?.[1]) {
        if (!deps.twin) {
          sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
          return;
        }
        const matterId = decodeURIComponent(taskStepsMatch[1]);
        const body = await readJsonBody(req);
        const actionRaw = typeof body.action === 'string' ? body.action.trim() : 'add';
        const action: 'add' | 'toggle' | 'delete' | 'run' =
          actionRaw === 'toggle' || actionRaw === 'delete' || actionRaw === 'run' ? actionRaw : 'add';
        const kindRaw = typeof body.kind === 'string' ? body.kind.trim() : undefined;
        const out = await deps.twin.manageTaskStep(matterId, {
          action,
          step_id: typeof body.step_id === 'string' ? body.step_id.trim() : undefined,
          steps: Array.isArray(body.steps)
            ? (body.steps as Array<{ kind?: 'investigate' | 'worktree_fix' | 'feishu_reply' | 'manual'; title: string; detail?: string; repo?: string }>)
            : undefined,
          title: typeof body.title === 'string' ? body.title.trim() : undefined,
          detail: typeof body.detail === 'string' ? body.detail.trim() : undefined,
          kind:
            kindRaw === 'investigate' || kindRaw === 'worktree_fix' || kindRaw === 'feishu_reply' || kindRaw === 'manual'
              ? kindRaw
              : undefined,
          repo: typeof body.repo === 'string' ? body.repo.trim() : undefined,
          sync: body.sync === true,
        });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      // 2f-1h. POST /api/matters/:matterId/draft-reply — Explicit on-demand Feishu reply drafter (NEVER auto-sent)
      const draftReplyMatch = pathname.match(/^\/api\/matters\/([^/]+)\/draft-reply$/);
      if (method === 'POST' && draftReplyMatch?.[1]) {
        if (!deps.twin) {
          sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
          return;
        }
        const matterId = decodeURIComponent(draftReplyMatch[1]);
        const body = await readJsonBody(req);
        const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : undefined;
        const out = await deps.twin.draftReplyForMatter(matterId, instruction);
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      // 2f-1i. POST /api/matters/:matterId/export-feishu-task — Manual on-demand export to external Feishu Task
      const exportTaskMatch = pathname.match(/^\/api\/matters\/([^/]+)\/export-feishu-task$/);
      if (method === 'POST' && exportTaskMatch?.[1]) {
        if (!deps.twin) {
          sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
          return;
        }
        const matterId = decodeURIComponent(exportTaskMatch[1]);
        const out = await deps.twin.exportTaskToFeishu(matterId);
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      // 2f-1j. POST /api/autopilot/mode — Set Global 2-Tier Mode ('default' = ask me like before | 'auto' = AI advances, asks on sensitive)
      if (method === 'POST' && pathname === '/api/autopilot/mode') {
        const body = await readJsonBody(req);
        const modeRaw = typeof body.mode === 'string' ? body.mode.trim() : '';
        const normalizedMode =
          modeRaw === 'auto' || modeRaw === 'autopilot'
            ? 'auto'
            : modeRaw === 'default' || modeRaw === 'review' || modeRaw === 'auto_work'
              ? 'default'
              : null;
        if (!normalizedMode) {
          sendJson(res, 400, { ok: false, error: `Invalid autopilot mode: ${modeRaw} (expected default | auto)` });
          return;
        }
        const tsNow = now();
        if (deps.autonomy) {
          deps.autonomy.setPreset(normalizedMode === 'auto' ? 'proactive' : 'ask_all');
        }
        const savedMode = deps.db.setGlobalAutopilotMode(normalizedMode, tsNow);
        deps.bus.emit({
          type: 'autonomy.updated',
          autonomy: getAutonomyPayload(),
        });
        sendJson(res, 200, {
          ok: true,
          globalAutopilotMode: savedMode,
          globalPause: deps.db.getGlobalPause(tsNow),
          autonomy: getAutonomyPayload(),
        });
        return;
      }

      // 2f-1k. PATCH /api/matters/:matterId/autopilot — Set per-task 2-Tier Mode override ('default' | 'auto' | null)
      const matterAutopilotMatch = pathname.match(/^\/api\/matters\/([^/]+)\/autopilot$/);
      if (method === 'PATCH' && matterAutopilotMatch?.[1]) {
        if (!deps.twin) {
          sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
          return;
        }
        const matterId = decodeURIComponent(matterAutopilotMatch[1]);
        const body = await readJsonBody(req);
        const raw = typeof body.mode === 'string' ? body.mode.trim() : body.mode;
        const mode =
          raw === null || raw === '' || raw === 'inherit'
            ? null
            : raw === 'auto' || raw === 'autopilot'
              ? 'auto'
              : raw === 'default' || raw === 'review' || raw === 'auto_work'
                ? 'default'
                : undefined;
        if (mode === undefined) {
          sendJson(res, 400, { ok: false, error: 'mode must be default | auto | null' });
          return;
        }
        const out = deps.twin.setMatterAutopilotMode(matterId, mode);
        if (out.ok && body.run_now === true && mode === 'auto') {
          if (body.sync === true) {
            const runOut = await deps.twin.runAutopilotCycle(matterId, { sync: true });
            sendJson(res, runOut.ok ? 200 : 400, runOut);
            return;
          }
          void deps.twin.runAutopilotCycle(matterId).catch(() => {});
        }
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      // 2f-1l. POST /api/matters/:matterId/autopilot/run — Trigger Autonomous Engineering Cycle
      const matterAutopilotRunMatch = pathname.match(/^\/api\/matters\/([^/]+)\/autopilot\/run$/);
      if (method === 'POST' && matterAutopilotRunMatch?.[1]) {
        if (!deps.twin) {
          sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
          return;
        }
        const matterId = decodeURIComponent(matterAutopilotRunMatch[1]);
        const existing = deps.db.getMatter(matterId);
        if (!existing) {
          sendJson(res, 404, { ok: false, error: `Matter not found: ${matterId}` });
          return;
        }
        const body = await readJsonBody(req);
        const triggerNote = typeof body.note === 'string' ? body.note.trim() : undefined;
        const repos = Array.isArray(body.repos)
          ? body.repos.map((r) => String(r).trim()).filter(Boolean)
          : undefined;
        if (body.sync === true) {
          const out = await deps.twin.runAutopilotCycle(matterId, {
            repos,
            triggerNote,
            resumeFromBlocker: body.resume === true,
            sync: true,
          });
          sendJson(res, out.ok ? 200 : 400, out);
        } else {
          void deps.twin
            .runAutopilotCycle(matterId, { repos, triggerNote, resumeFromBlocker: body.resume === true })
            .catch(() => {});
          sendJson(res, 202, {
            ok: true,
            started: true,
            matter: deps.db.getMatter(matterId) ?? existing,
          });
        }
        return;
      }

      // 2f-1m. POST /api/matters/:matterId/autopilot/approve-relay — Send blocked request & arm auto-resume relay
      const approveRelayMatch = pathname.match(/^\/api\/matters\/([^/]+)\/autopilot\/approve-relay$/);
      if (method === 'POST' && approveRelayMatch?.[1]) {
        if (!deps.twin) {
          sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
          return;
        }
        const matterId = decodeURIComponent(approveRelayMatch[1]);
        const body = await readJsonBody(req);
        const customMessage =
          typeof body.message === 'string'
            ? body.message.trim()
            : typeof body.text === 'string'
              ? body.text.trim()
              : undefined;
        const out = await deps.twin.approveBlockerAndRelay(matterId, { customMessage });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      // 2f. POST /api/matters/:matterId/act
      const matterActMatch = pathname.match(/^\/api\/matters\/([^/]+)\/act$/);
      if (method === 'POST' && matterActMatch?.[1]) {
        if (!deps.delegation) {
          sendJson(res, 501, { ok: false, error: 'DelegationEngine not configured' });
          return;
        }
        const matterId = decodeURIComponent(matterActMatch[1]);
        const body = await readJsonBody(req);
        const actionRaw = typeof body.action === 'string' ? body.action.trim() : '';
        const validActions = new Set([
          'approve',
          'edit_and_send',
          'intercept',
          'dismiss',
          'hand_to_me',
          'followup_correction',
        ]);
        if (!validActions.has(actionRaw)) {
          sendJson(res, 400, { ok: false, error: `Invalid matter action: ${actionRaw}` });
          return;
        }
        const viaRaw = typeof body.via === 'string' ? body.via : 'web';
        const via = viaRaw === 'mac' || viaRaw === 'feishu' ? viaRaw : 'web';
        const selectedPlanStepIds = Array.isArray(body.selected_plan_step_ids)
          ? (body.selected_plan_step_ids as unknown[]).map((x) => String(x).trim()).filter(Boolean)
          : undefined;
        const actReq: ActOnMatterRequest = {
          action: actionRaw as ActOnMatterRequest['action'],
          edited_text: typeof body.edited_text === 'string' ? body.edited_text : undefined,
          correction_text: typeof body.correction_text === 'string' ? body.correction_text : undefined,
          payload_sha: typeof body.payload_sha === 'string' ? body.payload_sha : undefined,
          selected_plan_step_ids: selectedPlanStepIds,
          apply_scope_rule:
            body.apply_scope_rule && typeof body.apply_scope_rule === 'object'
              ? (body.apply_scope_rule as DelegationRuleInput)
              : undefined,
          via,
        };
        const result = await deps.delegation.actOnMatter(matterId, actReq);
        if (
          result.ok &&
          result.matter &&
          result.matter.status === 'sent' &&
          body.also_investigate === true &&
          deps.twin
        ) {
          const repos = Array.isArray(body.investigation_repos)
            ? (body.investigation_repos as unknown[]).map((x) => String(x).trim()).filter(Boolean)
            : undefined;
          const goal =
            typeof body.investigation_goal === 'string' ? body.investigation_goal.trim() : undefined;
          void deps.twin.investigateMatter(result.matter.id, { repos, goal }).catch(() => {});
        }
        if (
          result.ok &&
          result.matter &&
          (result.matter.status === 'sent' || result.matter.status === 'dismissed') &&
          result.matter.origin_session_key.startsWith('lark:')
        ) {
          const legacyKey = `feishu:${result.matter.origin_session_key.slice('lark:'.length)}`;
          const legacyCard = deps.cards.get(legacyKey);
          if (legacyCard && legacyCard.state === 'open') {
            await deps.cards
              .collapse(legacyKey, `matter_${result.matter.status}`, {
                countAsAutoCollapse: false,
                requireOpen: true,
              })
              .catch(() => {});
          }
        }
        const status = result.ok
          ? 200
          : result.error === 'stale_matter_revision'
            ? 409
            : result.matter
              ? 400
              : 404;
        sendJson(res, status, result);
        return;
      }

      // 2g. Delegation routes: GET/POST /api/delegation, DELETE /api/delegation/:id, POST /api/delegation/pause
      if (pathname === '/api/delegation/pause' && method === 'POST') {
        const body = await readJsonBody(req);
        const paused = Boolean(body.paused);
        const durationMin =
          typeof body.duration_minutes === 'number' && Number.isFinite(body.duration_minutes)
            ? body.duration_minutes
            : undefined;
        const globalPause = deps.delegation
          ? deps.delegation.setGlobalPause(paused, durationMin)
          : deps.db.setGlobalPause(
              paused,
              paused && durationMin ? now() + Math.round(durationMin * 60_000) : null,
              now(),
            );
        sendJson(res, 200, {
          ok: true,
          globalPause,
          paused: globalPause.paused,
          until: globalPause.until,
        });
        return;
      }

      if (pathname === '/api/delegation') {
        if (method === 'GET') {
          sendJson(res, 200, {
            ok: true,
            globalPause: deps.db.getGlobalPause(now()),
            rules: deps.db.listDelegationRules(),
          });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const scopeType = typeof body.scope_type === 'string' ? body.scope_type.trim() : '';
          const scopeTarget = typeof body.scope_target === 'string' ? body.scope_target.trim() : '';
          const modeRaw = typeof body.mode === 'string' ? body.mode.trim() : '';
          if (
            !['global', 'session', 'person', 'category'].includes(scopeType) ||
            !scopeTarget ||
            !VALID_DELEGATION_MODES.has(modeRaw as DelegationMode)
          ) {
            sendJson(res, 400, {
              ok: false,
              error: 'Valid scope_type, scope_target, and mode (observe|approve|delayed_auto|full_auto) are required',
            });
            return;
          }
          const catRaw = typeof body.category === 'string' ? body.category.trim() : '';
          const category =
            catRaw && VALID_MATTER_CATEGORIES.has(catRaw as MatterCategory)
              ? (catRaw as MatterCategory)
              : null;
          const ruleInput: DelegationRuleInput = {
            id: typeof body.id === 'string' ? body.id : undefined,
            scope_type: scopeType as DelegationRuleInput['scope_type'],
            scope_target: scopeTarget,
            category,
            mode: modeRaw as DelegationMode,
            delay_seconds:
              typeof body.delay_seconds === 'number' ? body.delay_seconds : undefined,
            label:
              typeof body.label === 'string'
                ? body.label
                : typeof body.scope_label === 'string'
                  ? body.scope_label
                  : undefined,
            note: typeof body.note === 'string' ? body.note : undefined,
            enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
          };
          const rule = deps.delegation
            ? deps.delegation.upsertRule(ruleInput)
            : deps.db.upsertDelegationRule(ruleInput, now());
          sendJson(res, 200, {
            ok: true,
            rule,
            globalPause: deps.db.getGlobalPause(now()),
            rules: deps.db.listDelegationRules(),
          });
          return;
        }
      }

      const delegationDeleteMatch = pathname.match(/^\/api\/delegation\/([^/]+)$/);
      if (method === 'DELETE' && delegationDeleteMatch?.[1]) {
        const ruleId = decodeURIComponent(delegationDeleteMatch[1]);
        const deleted = deps.delegation
          ? deps.delegation.deleteRule(ruleId)
          : deps.db.deleteDelegationRule(ruleId);
        sendJson(res, 200, {
          ok: true,
          deleted,
          globalPause: deps.db.getGlobalPause(now()),
          rules: deps.db.listDelegationRules(),
        });
        return;
      }

      // 2h. Four-Source Personal Engineering Pulse: GET /api/pulse & POST /api/pulse/refresh
      if (method === 'GET' && pathname === '/api/pulse') {
        const pulse = deps.pulse?.getLatestSnapshot() ?? {
          codexThreads: [],
          gitReposActivity: [],
          bytedActivity: [],
          whitelistedBrowserDocs: [],
          codingSoulSummary: [],
          todayNarrative: '',
          updated_at: 0,
        };
        sendJson(res, 200, { ok: true, pulse, ...pulse });
        return;
      }

      if (method === 'POST' && pathname === '/api/pulse/refresh') {
        if (!deps.pulse) {
          sendJson(res, 501, { ok: false, error: 'EngineeringPulseService not configured' });
          return;
        }
        const pulse = await deps.pulse.refresh();
        sendJson(res, 200, { ok: true, pulse, ...pulse });
        return;
      }

      // 2i. Meeting Room Control: POST /api/meetings/:meetingId/control (plus singular alias)
      const meetingControlMatch = pathname.match(/^\/api\/meetings?\/([^/]+)\/control$/);
      if (method === 'POST' && meetingControlMatch?.[1]) {
        if (!deps.meetingRoom) {
          sendJson(res, 501, { ok: false, error: 'MeetingRoomCoordinator not configured' });
          return;
        }
        const meetingId = decodeURIComponent(meetingControlMatch[1]);
        const body = await readJsonBody(req);
        const actionRaw = typeof body.action === 'string' ? body.action.trim() : '';
        if (!['pause', 'resume', 'start_manual', 'end_now', 'ask'].includes(actionRaw)) {
          sendJson(res, 400, {
            ok: false,
            error: 'action must be one of pause, resume, start_manual, end_now, ask',
          });
          return;
        }
        const result = await deps.meetingRoom.control(meetingId, {
          action: actionRaw as MeetingControlRequest['action'],
          question: typeof body.question === 'string' ? body.question : undefined,
          title: typeof body.title === 'string' ? body.title : undefined,
          chat_id: typeof body.chat_id === 'string' ? body.chat_id : undefined,
        });
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }

      // 2j. Chief Briefing On-Demand Generation: POST /api/briefing/generate
      if (method === 'POST' && pathname === '/api/briefing/generate') {
        if (!deps.twin) {
          sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
          return;
        }
        const body = await readJsonBody(req);
        const rawTrigger = typeof body.trigger === 'string' ? body.trigger : 'manual';
        const trigger =
          rawTrigger === 'return_from_idle' ||
          rawTrigger === 'meeting_ended' ||
          rawTrigger === 'routine'
            ? rawTrigger
            : 'manual';
        const briefing = deps.twin.generateChiefBriefing(trigger, {
          awayMinutes:
            typeof body.away_minutes === 'number' ? body.away_minutes : undefined,
          extraNote: typeof body.extra_note === 'string' ? body.extra_note : undefined,
        });
        sendJson(res, 200, { ok: true, briefing });
        return;
      }

      // 2k. Direct whisper bookmark alias: POST /api/meeting/whisper/bookmark
      if (method === 'POST' && pathname === '/api/meeting/whisper/bookmark') {
        const body = await readJsonBody(req);
        const rawMtg =
          (typeof body.meeting_id === 'string' && body.meeting_id.trim()) ||
          deps.meetingRoom?.getActiveMeetingState().meeting_id ||
          '';
        if (!rawMtg) {
          sendJson(res, 400, { ok: false, error: 'meeting_id is required' });
          return;
        }
        const meetingId = deps.db.findMeetingByAlias(rawMtg)?.id ?? rawMtg;
        let whisperId =
          typeof body.whisper_id === 'number' && Number.isFinite(body.whisper_id)
            ? body.whisper_id
            : undefined;
        if (whisperId === undefined && typeof body.text === 'string' && body.text.trim()) {
          const matchText = body.text.trim();
          const existing = deps.db
            .getMeetingDetails(meetingId)
            .whispers.find((w) => w.text.trim() === matchText || `${w.icon} ${w.text}`.trim() === matchText);
          if (existing?.id !== undefined) whisperId = existing.id;
        }
        const bookmarked = deps.db.bookmarkWhisper(meetingId, whisperId);
        if (!bookmarked) {
          sendJson(res, 404, { ok: false, error: 'No whisper found to bookmark' });
          return;
        }
        if (bookmarked.id !== undefined) {
          const updatedMsg = deps.db.markSessionWhisperBookmarked(`meeting:${meetingId}`, bookmarked.id);
          if (updatedMsg) {
            deps.bus.emit({
              type: 'message.updated',
              session_key: updatedMsg.session_key,
              message: updatedMsg,
            });
          }
        }
        sendJson(res, 200, { ok: true, whisper: bookmarked });
        return;
      }

      // 3. GET /api/cards (?channel=&state=)
      if (method === 'GET' && pathname === '/api/cards') {
        const channels = parseListParam<CardChannel>(url.searchParams.get('channel'));
        const states = parseListParam<CardState>(url.searchParams.get('state'));
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw ? Math.max(1, Math.min(500, Number(limitRaw) || 200)) : 200;
        const cards = deps.cards.list({ channel: channels, state: states, limit });
        sendJson(res, 200, {
          cards,
          badge: deps.cards.getBadgeCounts(),
        });
        return;
      }

      // 4. GET /api/cards/:key/diff or /cards/:key/diff
      const diffMatch = pathname.match(/^\/(?:api\/)?cards\/([^/]+)\/diff$/);
      if (method === 'GET' && diffMatch?.[1]) {
        const key = decodeURIComponent(diffMatch[1]);
        const card = deps.cards.get(key);
        if (!card) {
          sendJson(res, 404, { ok: false, error: 'Card not found' });
          return;
        }
        sendText(res, 200, card.detail.diff ?? '');
        return;
      }

      // 5. GET /api/cards/:key
      const cardMatch = pathname.match(/^\/api\/cards\/(.+)$/);
      if (method === 'GET' && cardMatch?.[1]) {
        const key = decodeURIComponent(cardMatch[1]);
        const card = deps.cards.get(key);
        if (!card) {
          sendJson(res, 404, { ok: false, error: 'Card not found' });
          return;
        }
        sendJson(res, 200, card);
        return;
      }

      // 6. POST /api/execute (P0-02: reject via:grant with 400; P0-01: 409 on superseded)
      if (method === 'POST' && pathname === '/api/execute') {
        const body = await readJsonBody(req);
        const threadKey = typeof body.thread_key === 'string' ? body.thread_key : '';
        const choice = typeof body.choice === 'string' ? body.choice : '';
        if (!threadKey || !choice) {
          sendJson(res, 400, { ok: false, error: 'thread_key and choice are required' });
          return;
        }
        if (body.via !== undefined && (typeof body.via !== 'string' || !HUMAN_VIAS.has(body.via))) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_decision_via: public /api/execute accepts only via in [mac, web, feishu]',
          });
          return;
        }
        const execReq: ExecuteRequest = {
          thread_key: threadKey,
          choice,
          payload_sha: typeof body.payload_sha === 'string' ? body.payload_sha : undefined,
          edits:
            body.edits && typeof body.edits === 'object' && !Array.isArray(body.edits)
              ? (body.edits as ExecuteRequest['edits'])
              : undefined,
          via: (body.via ?? 'web') as 'mac' | 'web' | 'feishu',
        };
        const result = await deps.executor.execute(execReq);
        const status = result.superseded ? 409 : 200;
        sendJson(res, status, result);
        return;
      }

      // 7. POST /api/handoff
      if (method === 'POST' && pathname === '/api/handoff') {
        const body = await readJsonBody(req);
        const threadKey = typeof body.thread_key === 'string' ? body.thread_key : '';
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!threadKey || !text) {
          sendJson(res, 400, { ok: false, error: 'thread_key and text are required' });
          return;
        }
        const card = deps.cards.get(threadKey);
        if (!card) {
          sendJson(res, 404, { ok: false, error: 'Card not found' });
          return;
        }
        const threadId = card.codex_thread;
        if (!threadId) {
          sendJson(res, 400, { ok: false, error: 'Card has no codex_thread to resume' });
          return;
        }
        if (!deps.handoffStreamer) {
          sendJson(res, 501, { ok: false, error: 'Handoff streamer not configured' });
          return;
        }
        const cwd = card.detail.worktree_path ?? card.detail.repo_path ?? process.cwd();
        const chunks: string[] = [];
        const resStream = await deps.handoffStreamer(threadId, text, cwd, (chunk) => {
          chunks.push(chunk);
          deps.bus.emit({
            type: 'handoff.chunk',
            thread_key: threadKey,
            chunk,
            done: false,
          });
        });
        deps.bus.emit({
          type: 'handoff.chunk',
          thread_key: threadKey,
          chunk: '',
          done: true,
        });
        sendJson(res, resStream.ok ? 200 : 500, {
          ok: resStream.ok,
          thread_key: threadKey,
          codex_thread: threadId,
          output: resStream.output ?? chunks.join(''),
          error: resStream.error,
        });
        return;
      }

      // 8. POST /api/grant (P0-02 & R2-01)
      if (method === 'POST' && pathname === '/api/grant') {
        const body = await readJsonBody(req);
        const threadKey = typeof body.thread_key === 'string' ? body.thread_key.trim() : '';
        let kind = typeof body.kind === 'string' ? body.kind : '';
        let target = typeof body.target === 'string' ? body.target : '';

        if (threadKey) {
          const reqPayloadSha = typeof body.payload_sha === 'string' ? body.payload_sha.trim() : '';
          if (!reqPayloadSha) {
            sendJson(res, 400, {
              ok: false,
              error: 'missing_payload_sha: displayed card revision payload_sha is required when granting from a card',
            });
            return;
          }
          const card = deps.cards.get(threadKey);
          if (!card) {
            sendJson(res, 404, { ok: false, error: `Card not found: ${threadKey}` });
            return;
          }
          if (card.state !== 'open' || card.payload_sha !== reqPayloadSha) {
            sendJson(res, 409, {
              ok: false,
              superseded: true,
              error: 'stale_or_closed_card',
              card,
            });
            return;
          }
          if (!card.detail.grant_candidate) {
            sendJson(res, 400, {
              ok: false,
              error: `Card "${threadKey}" has no engine-derived grant_candidate`,
            });
            return;
          }
          const cand = card.detail.grant_candidate;
          if ((kind && kind !== cand.kind) || (target && target !== cand.target)) {
            sendJson(res, 400, {
              ok: false,
              error: 'Grant scope mismatch with engine card grant_candidate',
            });
            return;
          }
          kind = cand.kind;
          target = cand.target;
        }

        if (!kind || !target) {
          sendJson(res, 400, { ok: false, error: 'kind and target (or thread_key) are required' });
          return;
        }

        try {
          const grant = deps.executor.grant(kind, target, {
            ttlDays: typeof body.ttl_days === 'number' ? body.ttl_days : undefined,
            dailyCap: typeof body.daily_cap === 'number' ? body.daily_cap : undefined,
          });
          if (threadKey) {
            deps.cards.clearGrantOffer(threadKey);
          }
          sendJson(res, 200, { ok: true, grant });
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      // 9. DELETE /api/grant
      if (method === 'DELETE' && pathname === '/api/grant') {
        const body = await readJsonBody(req);
        const kind = (url.searchParams.get('kind') ??
          (typeof body.kind === 'string' ? body.kind : '')) as GrantKind;
        const target =
          url.searchParams.get('target') ?? (typeof body.target === 'string' ? body.target : '');
        if (!kind || !target) {
          sendJson(res, 400, { ok: false, error: 'kind and target are required' });
          return;
        }
        const revoked = deps.executor.revokeGrant(kind, target);
        sendJson(res, 200, { ok: true, revoked });
        return;
      }

      // 10. GET /api/grants
      if (method === 'GET' && pathname === '/api/grants') {
        const includeExpired = url.searchParams.get('all') === '1';
        const grants = deps.db.listGrants({ activeOnly: !includeExpired, now: now() });
        sendJson(res, 200, { grants });
        return;
      }

      // 11. POST /api/undo/:ledger_id (P1-12 & R3-21: 409 on execution_in_progress / undo_in_progress / partial_undone)
      const undoMatch = pathname.match(/^\/api\/undo\/([^/]+)$/);
      if (method === 'POST' && undoMatch?.[1]) {
        const ledgerId = decodeURIComponent(undoMatch[1]);
        const result = await deps.executor.undo(ledgerId);
        const status = result.ok
          ? 200
          : result.ledger?.outcome === 'partial_undone' ||
              result.error === 'undo_in_progress' ||
              result.error === 'execution_in_progress'
            ? 409
            : 400;
        sendJson(res, status, result);
        return;
      }

      // 12. GET /api/ledger
      if (method === 'GET' && pathname === '/api/ledger') {
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw ? Math.max(1, Math.min(500, Number(limitRaw) || 100)) : 100;
        const ledger = deps.db.listLedger(limit).map(serializeLedgerRecord);
        sendJson(res, 200, { ledger });
        return;
      }

      // 13. POST /api/state (P1-14, P1-19 & R3-31)
      if (method === 'POST' && pathname === '/api/state') {
        const body = await readJsonBody(req);
        const patch: Partial<Omit<UserStateSnapshot, 'updated_at'>> = {};
        if (typeof body.idle === 'number') patch.idle = body.idle;
        if (typeof body.front_app === 'string') patch.front_app = body.front_app;
        if (typeof body.mic_busy === 'boolean') patch.mic_busy = body.mic_busy;
        if (typeof body.locked === 'boolean') patch.locked = body.locked;
        if (typeof body.focus === 'string') patch.focus = body.focus;
        if (typeof body.in_meeting === 'boolean') patch.in_meeting = body.in_meeting;
        if (typeof body.can_notify === 'boolean') patch.can_notify = body.can_notify;
        const ts = now();
        const prevState = deps.db.getUserState();
        const state = deps.db.setUserState(patch, ts);
        if (deps.onUserStateChanged) {
          try {
            await deps.onUserStateChanged(prevState, state);
          } catch {
            // Do not fail Mac heartbeat response if ear launch fails.
          }
        }
        sendJson(res, 200, {
          ok: true,
          state,
          delivery: deps.attention.selectDeliveryTarget(state, ts),
        });
        return;
      }

      // 14. GET /api/state
      if (method === 'GET' && pathname === '/api/state') {
        const state = deps.db.getUserState();
        sendJson(res, 200, {
          state,
          delivery: deps.attention.selectDeliveryTarget(state, now()),
        });
        return;
      }

      // 15. GET /api/attention
      if (method === 'GET' && pathname === '/api/attention') {
        const ts = now();
        const day = url.searchParams.get('day') ?? formatDay(ts);
        const evening = deps.attention.formatEveningLedger(day);
        const calibration = deps.attention.getCalibrationStatus(ts);
        sendJson(res, 200, {
          day,
          summary: deps.db.getAttentionDaySummary(day),
          ledger_text: evening.text,
          evening_ledger: evening.text,
          stats: evening.stats,
          calibration,
          delivery: deps.attention.selectDeliveryTarget(undefined, ts),
        });
        return;
      }

      // 16. Meeting routes
      const meetingPostMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/(whisper|transcript|bookmark)$/);
      if (method === 'POST' && meetingPostMatch?.[1] && meetingPostMatch[2]) {
        const rawMeetingId = decodeURIComponent(meetingPostMatch[1]);
        const meetingId = deps.db.findMeetingByAlias(rawMeetingId)?.id ?? rawMeetingId;
        const sub = meetingPostMatch[2];
        const body = await readJsonBody(req);

        if (sub === 'whisper') {
          const kindRaw = typeof body.kind === 'string' ? body.kind : 'gap';
          const kind: WhisperKind = VALID_WHISPER_KINDS.has(kindRaw as WhisperKind)
            ? (kindRaw as WhisperKind)
            : 'gap';
          const icon: WhisperIcon =
            typeof body.icon === 'string' && VALID_WHISPER_ICONS.has(body.icon as WhisperIcon)
              ? (body.icon as WhisperIcon)
              : WHISPER_ICON_BY_KIND[kind];
          const text = typeof body.text === 'string' ? body.text : '';
          if (!text) {
            sendJson(res, 400, { ok: false, error: 'whisper text is required' });
            return;
          }
          const talkingPoints = Array.isArray(body.talking_points)
            ? body.talking_points.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            : undefined;
          const whisperInput: Omit<WhisperEntry, 'id'> = {
            meeting_id: meetingId,
            kind,
            icon,
            text,
            source_quote: typeof body.source_quote === 'string' ? body.source_quote : undefined,
            ...(talkingPoints && talkingPoints.length > 0 ? { talking_points: talkingPoints } : {}),
            topic: typeof body.topic === 'string' ? body.topic : '',
            confidence: typeof body.confidence === 'number' ? body.confidence : 0.9,
            latency_ms: typeof body.latency_ms === 'number' ? body.latency_ms : 0,
            bookmarked: Boolean(body.bookmarked),
            created_at: typeof body.created_at === 'number' ? body.created_at : now(),
          };
          const saved = deps.db.addWhisper(whisperInput);
          deps.bus.emit({ type: 'whisper', meeting_id: meetingId, whisper: saved });
          deps.meetingRoom?.mirrorWhisper(saved);

          if (saved.kind === 'mentioned' && deps.notifier) {
            try {
              await deps.notifier.sendWatchNudge(`${saved.icon} ${saved.text}`);
            } catch {
              // Do not fail whisper ingestion on notifier failure.
            }
          }

          sendJson(res, 200, { ok: true, whisper: saved });
          return;
        }

        if (sub === 'transcript') {
          const text = typeof body.text === 'string' ? body.text : '';
          if (!text) {
            sendJson(res, 400, { ok: false, error: 'transcript text is required' });
            return;
          }
          const track = body.track === 'me' ? 'me' : 'them';
          const ts = now();
          const entryInput: Omit<TranscriptEntry, 'id'> = {
            meeting_id: meetingId,
            track,
            speaker: typeof body.speaker === 'string' ? body.speaker : undefined,
            text,
            confidence: typeof body.confidence === 'number' ? body.confidence : 1,
            started_at: typeof body.started_at === 'number' ? body.started_at : ts,
            ended_at: typeof body.ended_at === 'number' ? body.ended_at : ts,
          };
          const saved = deps.db.addTranscript(entryInput);
          deps.bus.emit({ type: 'transcript', meeting_id: meetingId, entry: saved });
          deps.meetingRoom?.mirrorTranscript(saved);
          sendJson(res, 200, { ok: true, entry: saved });
          return;
        }

        if (sub === 'bookmark') {
          let whisperId =
            typeof body.whisper_id === 'number' && Number.isFinite(body.whisper_id)
              ? body.whisper_id
              : undefined;
          if (whisperId === undefined && typeof body.text === 'string' && body.text.trim()) {
            const matchText = body.text.trim();
            const existing = deps.db
              .getMeetingDetails(meetingId)
              .whispers.find((w) => w.text.trim() === matchText || `${w.icon} ${w.text}`.trim() === matchText);
            if (existing?.id !== undefined) whisperId = existing.id;
          }
          let bookmarked = deps.db.bookmarkWhisper(meetingId, whisperId);
          if (!bookmarked && typeof body.text === 'string' && body.text.trim().length > 0) {
            const kindRaw = typeof body.kind === 'string' ? body.kind : 'gap';
            const kind: WhisperKind = VALID_WHISPER_KINDS.has(kindRaw as WhisperKind)
              ? (kindRaw as WhisperKind)
              : 'gap';
            bookmarked = deps.db.addWhisper({
              meeting_id: meetingId,
              kind,
              icon: WHISPER_ICON_BY_KIND[kind],
              text: body.text.trim(),
              source_quote: typeof body.source_quote === 'string' ? body.source_quote : undefined,
              topic: typeof body.topic === 'string' ? body.topic : '',
              confidence: 1,
              latency_ms: 0,
              bookmarked: true,
              created_at: now(),
            });
          }
          if (!bookmarked) {
            sendJson(res, 404, { ok: false, error: 'No whisper found to bookmark' });
            return;
          }
          if (bookmarked.id !== undefined) {
            const updatedMsg = deps.db.markSessionWhisperBookmarked(`meeting:${meetingId}`, bookmarked.id);
            if (updatedMsg) {
              deps.bus.emit({
                type: 'message.updated',
                session_key: updatedMsg.session_key,
                message: updatedMsg,
              });
            }
          }
          sendJson(res, 200, { ok: true, whisper: bookmarked });
          return;
        }
      }

      const meetingGetMatch = pathname.match(/^\/api\/meeting\/([^/]+)$/);
      if (method === 'GET' && meetingGetMatch?.[1]) {
        const rawMeetingId = decodeURIComponent(meetingGetMatch[1]);
        const canonicalId = deps.db.findMeetingByAlias(rawMeetingId)?.id ?? rawMeetingId;
        const details = deps.db.getMeetingDetails(canonicalId);
        sendJson(res, 200, {
          ...details,
          ear_status: earStatusByMeeting.get(canonicalId) ?? null,
        });
        return;
      }

      // 17. POST /api/ear/status (R3-30 unified per-meeting status + R3-26 SQLite digest_state)
      if (method === 'POST' && pathname === '/api/ear/status') {
        const body = await readJsonBody(req);
        const ok = body.ok === undefined ? true : Boolean(body.ok);
        const rawMeetingId =
          typeof body.meeting_id === 'string' && body.meeting_id.trim()
            ? body.meeting_id.trim()
            : undefined;
        const alert = typeof body.alert === 'string' ? body.alert : undefined;
        const ended = body.ended === true;
        const ts = now();

        const reported = reportEarStatus({
          meeting_id: rawMeetingId,
          ok,
          alert,
          ended,
          updated_at: ts,
        });
        const meetingId = reported.meeting_id;

        let digestTriggered = false;
        if (ended && meetingId) {
          deps.db.endMeeting(meetingId, ts);
          const existingMtg = deps.db.getMeeting(meetingId);
          // R32 P1-11: Only `completed` is terminal; `pending` was specifically parked for retry after child reap!
          const alreadyHandled = existingMtg?.digest_state === 'completed';
          if (!alreadyHandled && deps.onMeetingEnded) {
            try {
              const resEnded = await deps.onMeetingEnded(meetingId);
              digestTriggered = resEnded !== false;
              const afterMtg = deps.db.getMeeting(meetingId);
              if (digestTriggered && (!afterMtg || afterMtg.digest_state === 'idle')) {
                deps.db.claimMeetingDigest(meetingId, ts);
                deps.db.setMeetingDigestState(meetingId, 'completed');
              }
            } catch (err) {
              deps.db.setMeetingDigestState(meetingId, 'failed');
              throw err;
            }
          }
        }

        sendJson(res, 200, {
          ok: true,
          ear_alert: reported.ear_alert,
          ended,
          digest_triggered: digestTriggered,
        });
        return;
      }

      // 18. POST /api/spec/start
      if (method === 'POST' && pathname === '/api/spec/start') {
        const body = await readJsonBody(req);
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        if (!title) {
          sendJson(res, 400, { ok: false, error: 'title is required' });
          return;
        }
        const payload = {
          title,
          source_url: typeof body.source_url === 'string' ? body.source_url : undefined,
          description: typeof body.description === 'string' ? body.description : undefined,
          service_id: typeof body.service_id === 'string' ? body.service_id : undefined,
        };
        let card: Card;
        if (deps.continuation?.onStartSpec) {
          card = await deps.continuation.onStartSpec(payload);
        } else {
          const slug = `spec:${now()}`;
          card = await deps.cards.upsert({
            thread_key: slug,
            type: 'choose',
            channel: 'decide',
            lines: [
              `【需求·${title.slice(0, 18)}】已创建，等待澄清`,
              payload.source_url ? `来源：${payload.source_url}` : '来源：手工发起',
              '已做：已排队进入 Grill 澄清流程',
              payload.description ? payload.description.slice(0, 60) : '待启动无头 grill-with-docs',
              '因为：用户主动发起 S5 需求流水线',
            ],
            buttons: [{ id: 'dismiss', label: '取消', action: 'dismiss' }],
            detail: {
              scenario: 's5_spec',
              service_id: payload.service_id,
              meego_url: payload.source_url,
            },
          });
        }
        sendJson(res, 200, { ok: true, card });
        return;
      }

      // 18b. GET / POST / DELETE /api/chat (TwinAgent Chief-of-Staff conversation)
      if (pathname === '/api/chat') {
        if (method === 'GET') {
          const sessionKey = (url.searchParams.get('session') ?? 'twin:chief').trim() || 'twin:chief';
          const limitRaw = Number(url.searchParams.get('limit') ?? 100);
          const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(300, limitRaw)) : 100;
          sendJson(res, 200, {
            ok: true,
            session_key: sessionKey,
            messages: deps.db.listTwinMessages(sessionKey, limit),
            active_jobs: deps.db.listActiveJobs(20).map((j) => ({
              ...j,
              display_title: formatJobDisplayTitle(j),
            })),
            identity: deps.memory?.getIdentity() ?? null,
            read_capabilities: deps.memory?.getReadCapabilities() ?? null,
            labels: deps.memory?.getAllLabels() ?? {},
            discovered_repos: deps.memory?.getDiscoveredRepos() ?? [],
            routines: deps.memory?.getRoutines() ?? [],
          });
          return;
        }
        if (method === 'DELETE') {
          const sessionKey = (url.searchParams.get('session') ?? 'twin:chief').trim() || 'twin:chief';
          deps.db.clearTwinSession(sessionKey);
          sendJson(res, 200, { ok: true, session_key: sessionKey });
          return;
        }
        if (method === 'POST') {
          if (!deps.twin) {
            sendJson(res, 501, { ok: false, error: 'TwinAgent not configured' });
            return;
          }
          const body = await readJsonBody(req);
          const text = typeof body.text === 'string' ? body.text.trim() : '';
          if (!text) {
            sendJson(res, 400, { ok: false, error: 'text is required' });
            return;
          }
          const sessionKey =
            typeof body.session_key === 'string' && body.session_key.trim()
              ? body.session_key.trim()
              : 'twin:chief';
          const viaRaw = typeof body.via === 'string' ? body.via : 'web';
          const via = viaRaw === 'mac' || viaRaw === 'feishu' ? viaRaw : 'web';
          const turn = await deps.twin.chat({ text, sessionKey, via });
          sendJson(res, 200, turn);
          return;
        }
      }

      // 18c. GET / POST /api/memory (Plaintext Markdown memory inspection & editing)
      if (pathname === '/api/memory') {
        if (!deps.memory) {
          sendJson(res, 501, { ok: false, error: 'MemoryManager not configured' });
          return;
        }
        if (method === 'GET') {
          sendJson(res, 200, {
            ok: true,
            files: deps.memory.listFiles(),
            identity: deps.memory.getIdentity(),
            routines: deps.memory.getRoutines(),
            contacts: deps.memory.getContactTiers(),
            discovered_repos: deps.memory.getDiscoveredRepos(),
          });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const rawFile = typeof body.file === 'string' ? body.file.trim() : '';
          if (!MEMORY_FILE_NAMES.includes(rawFile as MemoryFileName)) {
            sendJson(res, 400, {
              ok: false,
              error: `file must be one of ${MEMORY_FILE_NAMES.join(', ')}`,
            });
            return;
          }
          const content = typeof body.content === 'string' ? body.content : null;
          if (content === null) {
            sendJson(res, 400, { ok: false, error: 'content string is required' });
            return;
          }
          const written = deps.memory.write(rawFile as MemoryFileName, content);
          deps.onMemoryFileWritten?.(rawFile as MemoryFileName);
          deps.bus.emit({
            type: 'memory.updated',
            file: rawFile,
            summary: `手动编辑 ${rawFile}`,
            updated_at: now(),
          });
          sendJson(res, 200, { ok: true, file: rawFile, path: written.path });
          return;
        }
      }

      // 18d. POST /api/bootstrap (Zero-config self-discovery refresh)
      if (method === 'POST' && pathname === '/api/bootstrap') {
        if (!deps.onBootstrap) {
          sendJson(res, 501, { ok: false, error: 'Bootstrap handler not configured' });
          return;
        }
        const body = await readJsonBody(req);
        const report = await deps.onBootstrap({ force: Boolean(body.force) });
        sendJson(res, 200, { ok: true, report });
        return;
      }

      // 18e. POST /api/steward/start (E2E R&D Steward macro trigger)
      if (method === 'POST' && pathname === '/api/steward/start') {
        if (!deps.onStartSteward) {
          sendJson(res, 501, { ok: false, error: 'Steward runner not configured' });
          return;
        }
        const body = await readJsonBody(req);
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        if (!title) {
          sendJson(res, 400, { ok: false, error: 'title is required' });
          return;
        }
        const launched = await deps.onStartSteward({
          title,
          source_url: typeof body.source_url === 'string' ? body.source_url : undefined,
          chat_id: typeof body.chat_id === 'string' ? body.chat_id : undefined,
          description: typeof body.description === 'string' ? body.description : undefined,
        });
        sendJson(res, 200, { ok: true, ...launched });
        return;
      }

      // 18f. POST /api/events/ingest (Standard documented local webhook event port)
      if (method === 'POST' && pathname === '/api/events/ingest') {
        if (!deps.onIngestEvent) {
          sendJson(res, 501, { ok: false, error: 'Event ingest handler not configured' });
          return;
        }
        const body = await readJsonBody(req);
        const resIngest = await deps.onIngestEvent(body);
        sendJson(res, resIngest.ok ? 200 : 400, resIngest);
        return;
      }

      // 19. Unknown /api/* route
      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { ok: false, error: `Unknown API route: ${method} ${pathname}` });
        return;
      }

      // 20. Static PWA files under webDir (strict traversal guard on raw + decoded paths)
      const rawPathOnly = (req.url ?? '/').split('?')[0] ?? '/';
      if (/(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(rawPathOnly)) {
        sendText(res, 403, 'Forbidden');
        return;
      }
      if (method === 'GET' && serveStatic(pathname, res)) {
        return;
      }

      sendText(res, 404, 'Not Found');
    })().catch((err) => {
      const activeLog = deps.logger ?? getGlobalLogger();
      activeLog?.error('http', `Unhandled HTTP error on ${method} ${pathname}`, formatErrorMeta(err));
      if (!res.headersSent) {
        sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  return {
    server,
    reportEarStatus,
    emitGhostLarkBadge,
    listen(host = '127.0.0.1', port = 7788) {
      return new Promise((resolvePromise, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const addr = server.address() as AddressInfo;
          resolvePromise({
            host: addr.address,
            port: addr.port,
            url: `http://${addr.address}:${addr.port}`,
          });
        });
      });
    },
    close() {
      for (const client of [...sseClients]) {
        client.cleanup();
        try {
          client.res.end();
        } catch {
          // Ignore errors when closing client streams.
        }
      }
      if (ownedTwinV1) {
        try {
          ownedTwinV1.close();
        } catch {
          // ignore
        }
        ownedTwinV1 = null;
      }
      return new Promise((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    },
  };
}
