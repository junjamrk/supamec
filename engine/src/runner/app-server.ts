import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { EventBus } from '../bus.js';
import type { SpyDb } from '../db.js';
import { logError, logInfo, logWarn } from '../logger.js';
import type { CodexLaunchPlan } from '../providers/types.js';
import type {
  ActiveLaneStatus,
  AdaptiveReasoningEffort,
  CodexRunnerPort,
  CodexThreadSummary,
  SessionMessage,
  TraceEvent,
  TraceEventKind,
} from '../types.js';
import { extractAgentText, extractThreadId } from './codex.js';

export type AppServerSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface AdaptiveEffortInput {
  sessionKey: string;
  prompt: string;
  /** Prefer classifying effort from the new user/peer message alone rather than full memory-stuffed prompt. */
  userText?: string;
  explicitEffort?: string;
  taskKind?: 'triage' | 'chat' | 'investigate' | 'code' | 'meeting' | 'briefing' | 'routine';
}

export function selectAdaptiveEffort(input: AdaptiveEffortInput): {
  effort: AdaptiveReasoningEffort;
  summary: 'auto' | 'concise' | 'detailed';
} {
  const explicit = (input.explicitEffort ?? '').trim().toLowerCase();
  if (explicit === 'low' || explicit === 'medium' || explicit === 'high' || explicit === 'xhigh') {
    return {
      effort: explicit,
      summary: explicit === 'high' || explicit === 'xhigh' ? 'detailed' : 'concise',
    };
  }

  const p = (input.userText !== undefined ? input.userText : input.prompt) ?? '';
  const isComplex =
    input.taskKind === 'code' ||
    input.taskKind === 'investigate' ||
    input.taskKind === 'meeting' ||
    input.sessionKey.startsWith('codex:') ||
    input.sessionKey.startsWith('meeting:') ||
    /bytedcli|排查|排障|根因|架构|方案评审|代码|diff|worktree|\bmr\b|\bpr\b|单测|回归|崩溃|panic|oom|latency|慢查询|为什么|进不去|打不开|转圈|报错|白屏|端上|安卓|android|\bios\b|\bppe\b|多机房|华北|部署|配置|\btcc\b|权限|参与码|剧本|ugflow|息流|lynx|超时|卡住/i.test(
      p,
    );

  if (
    input.taskKind === 'code' ||
    /深挖|彻底排查|全链路|跨仓|重构|\bxhigh\b/i.test(p)
  ) {
    return { effort: 'xhigh', summary: 'detailed' };
  }
  if (isComplex) {
    return { effort: 'high', summary: 'detailed' };
  }
  if (input.taskKind === 'triage' || input.taskKind === 'routine' || p.length < 140) {
    return { effort: 'low', summary: 'concise' };
  }
  return { effort: 'medium', summary: 'concise' };
}

export function classifyToolFromCommand(command: string): {
  toolName: string;
  title: string;
  laneVerb: string;
} {
  const clean = command.replace(/\s+/g, ' ').trim();
  const low = clean.toLowerCase();
  if (/\blark-cli\b/.test(low)) {
    if (low.includes('docs')) {
      return { toolName: 'lark-cli', title: '📄 读取飞书云文档 / Wiki', laneVerb: '正在用 lark-cli 读飞书文档' };
    }
    if (low.includes('calendar')) {
      return { toolName: 'lark-cli', title: '📅 查询飞书日历日程', laneVerb: '正在用 lark-cli 查日历冲突' };
    }
    if (low.includes('sheets') || low.includes('base')) {
      return { toolName: 'lark-cli', title: '📊 读取飞书表格 / 多维表', laneVerb: '正在用 lark-cli 查飞书表格' };
    }
    if (low.includes('mail')) {
      return { toolName: 'lark-cli', title: '✉️ 查询飞书邮箱', laneVerb: '正在用 lark-cli 查邮件' };
    }
    return { toolName: 'lark-cli', title: '💬 检索飞书消息上下文', laneVerb: '正在用 lark-cli 查飞书上下文' };
  }
  if (/\bbytedcli\b/.test(low)) {
    return { toolName: 'bytedcli', title: '🧰 查询字节内部研发平台 (bytedcli)', laneVerb: '正在用 bytedcli 查研发信息' };
  }
  if (/\bgit\b/.test(low)) {
    return { toolName: 'git', title: '🔍 检查本地 Git 仓库历史与变更', laneVerb: '正在用 git 查仓库提交与改动' };
  }
  if (/\b(rg|grep|ag|fd|find)\b/.test(low)) {
    return { toolName: 'rg', title: '🔎 检索本地代码库', laneVerb: '正在检索代码库' };
  }
  const shortCmd = clean.slice(0, 48);
  return {
    toolName: 'shell',
    title: shortCmd ? `⚙️ 执行命令：${shortCmd}` : '⚙️ 执行只读排查命令',
    laneVerb: '正在执行本地排查命令',
  };
}

export interface StreamTurnOptions {
  sessionKey: string;
  sessionTitle: string;
  prompt: string;
  /** Full cold-start prompt used automatically if `thread/resume` fails and falls back to `thread/start`. */
  fallbackFreshPrompt?: string;
  /** Raw new message / user instruction for adaptive effort selection (avoids memory keyword false positives). */
  userText?: string;
  cwd: string;
  imagePaths?: string[];
  sandboxMode?: 'read-only' | 'workspace-write';
  threadId?: string | null;
  /** When true, fallback `codex exec` persists threads inside isolated CODEX_HOME (`ephemeral: false`) so future turns can resume. */
  persistThread?: boolean;
  matterId?: string | null;
  effort?: string;
  taskKind?: AdaptiveEffortInput['taskKind'];
  model?: string;
  developerInstructions?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  onDelta?: (delta: string) => void;
  onTrace?: (event: TraceEvent) => void;
}

export interface StreamTurnResult {
  ok: boolean;
  threadId: string | null;
  turnId: string;
  rawText: string;
  reasoningText: string;
  preliminaryJudgment?: string;
  traceSummary: string;
  toolCount: number;
  durationMs: number;
  interrupted?: boolean;
  usedFallback?: boolean;
  error?: string;
}

export interface SteerResult {
  steered: boolean;
  interrupted_previous?: boolean;
  turn_id?: string;
  thread_id?: string;
  error?: string;
}

export interface InterruptResult {
  interrupted: boolean;
  turn_id?: string;
  thread_id?: string;
  error?: string;
}

export interface SentinelProposalRecord {
  tool: 'lark-cli' | 'bytedcli' | 'git' | 'gh';
  args: string[];
  reason: string;
  timestamp: number;
}

export interface CodexAppServerRuntimeOptions {
  db?: SpyDb;
  bus?: EventBus;
  codexBin?: string;
  defaultModel?: string;
  defaultCwd?: string;
  baseEnv?: Record<string, string | undefined>;
  sentinelProposalPath?: string;
  fallbackRunner?: CodexRunnerPort;
  preferAppServer?: boolean;
  codexHomeDir?: string;
  /** When true, passes `CODEX_HOME=<codexHomeDir>` to the spawned `codex app-server` so internal turns never pollute `~/.codex/sessions/`. */
  isolateCodexHome?: boolean;
  spawnFn?: AppServerSpawnFn;
  rpcTimeoutMs?: number;
  now?: () => number;
}

interface PendingRpc {
  method: string;
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface ActiveTurnContext {
  sessionKey: string;
  sessionTitle: string;
  threadId: string;
  /** Canonical stable turn ID emitted in all TraceEvents for this turn (never splits L1 card). */
  turnId: string;
  /** Remote turnId returned by `codex app-server` `turn/start` (used for `turn/steer` & `turn/interrupt`). */
  serverTurnId?: string;
  matterId?: string | null;
  effort: AdaptiveReasoningEffort;
  sandboxMode: 'read-only' | 'workspace-write';
  startedAt: number;
  stepCount: number;
  toolNames: Set<string>;
  reasoningBuf: string;
  draftBuf: string;
  completedAgentText: string;
  emittedPreliminary: boolean;
  preliminaryJudgment?: string;
  interrupted: boolean;
  finished: boolean;
  mode: 'app_server' | 'exec_fallback';
  itemMeta: Map<string, { toolName: string; command: string; title: string; startedAt: number }>;
  abortController?: AbortController;
  settledPromise?: Promise<void>;
  resolveSettled?: () => void;
  onDelta?: (delta: string) => void;
  onTrace?: (event: TraceEvent) => void;
  resolveTurn?: (res: StreamTurnResult) => void;
  turnTimeout?: NodeJS.Timeout;
}

function extractMeaningfulPreliminary(text: string): string | null {
  const tagMatch = text.match(/<preliminary>([\s\S]{6,160}?)<\/preliminary>/i);
  if (tagMatch?.[1]) {
    return tagMatch[1].replace(/\s+/g, ' ').trim();
  }
  const clean = text.replace(/\s+/g, ' ').trim();
  // Require substantive CJK summary rather than raw English chain-of-thought fragments
  if (clean.length < 12 || !/[\u4e00-\u9fff]{4,}/.test(clean)) return null;
  if (/^(?:let me|i need to|i should|first,|okay,|alright,|thinking)/i.test(clean)) return null;
  const match = clean.match(/^([^。\n!?！？]{10,110}[。!?！？]?)/);
  if (!match?.[1]) return null;
  const sentence = match[1].trim();
  return /[\u4e00-\u9fff]{4,}/.test(sentence) ? sentence : null;
}

export class CodexAppServerRuntime {
  private readonly db?: SpyDb;
  private readonly bus?: EventBus;
  private readonly codexBin: string;
  private defaultModel?: string;
  private defaultModelProvider?: string;
  private providerEnv?: Record<string, string | undefined>;
  private readonly defaultCwd: string;
  private readonly baseEnv?: Record<string, string | undefined>;
  private readonly sentinelProposalPath: string | null;
  private readonly fallbackRunner?: CodexRunnerPort;
  private readonly preferAppServer: boolean;
  private codexHomeDir: string;
  private readonly isolateCodexHome: boolean;
  private readonly spawnFn: AppServerSpawnFn;
  private readonly rpcTimeoutMs: number;
  private readonly now: () => number;

  private proc: ChildProcess | null = null;
  private initialized = false;
  private connectingPromise: Promise<boolean> | null = null;
  private stdoutBuf = '';
  private stdoutDecoder = new StringDecoder('utf8');
  private stderrTail: string[] = [];
  private nextRpcId = 1;
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private readonly activeTurnsBySession = new Map<string, ActiveTurnContext>();
  private readonly activeTurnsByTurnId = new Map<string, ActiveTurnContext>();
  private readonly activeTurnsByServerTurnId = new Map<string, ActiveTurnContext>();
  private readonly activeLanes = new Map<string, ActiveLaneStatus>();
  private lastError: string | null = null;
  private closed = false;

  constructor(opts: CodexAppServerRuntimeOptions = {}) {
    this.db = opts.db;
    this.bus = opts.bus;
    this.codexBin = opts.codexBin ?? process.env.CODEX_BIN ?? 'codex';
    this.defaultModel = opts.defaultModel;
    this.defaultCwd = opts.defaultCwd ?? process.cwd();
    this.baseEnv = opts.baseEnv;
    this.sentinelProposalPath =
      opts.sentinelProposalPath ??
      (typeof opts.baseEnv?.SUPAMEC_SENTINEL_PROPOSALS === 'string' &&
      opts.baseEnv.SUPAMEC_SENTINEL_PROPOSALS.trim()
        ? opts.baseEnv.SUPAMEC_SENTINEL_PROPOSALS.trim()
        : null);
    this.fallbackRunner = opts.fallbackRunner;
    this.preferAppServer = opts.preferAppServer ?? !opts.fallbackRunner;
    this.codexHomeDir = opts.codexHomeDir ?? join(homedir(), '.codex');
    this.isolateCodexHome = opts.isolateCodexHome ?? Boolean(opts.codexHomeDir);
    this.spawnFn = opts.spawnFn ?? ((cmd, args, options) => spawn(cmd, args, options));
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? 15_000;
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * Hot-applies a `CodexLaunchPlan` from `ProviderManager`.
   * If the provider, model_catalog_json, or CODEX_HOME changed while a warm `app-server` is running,
   * tears down the warm child cleanly so the next turn reconnects against the new isolated `config.toml`!
   */
  applyProviderLaunchPlan(plan: CodexLaunchPlan): void {
    const providerChanged =
      this.defaultModelProvider !== (plan.codexModelProvider || undefined) ||
      this.codexHomeDir !== plan.codexHomeDir;
    this.defaultModel = plan.model || undefined;
    this.defaultModelProvider = plan.codexModelProvider || undefined;
    this.codexHomeDir = plan.codexHomeDir;
    this.providerEnv = plan.extraEnv;
    if (providerChanged && this.proc) {
      logInfo('app-server', 'Restarting warm codex app-server after provider switch', {
        providerId: plan.providerId,
        codexModelProvider: plan.codexModelProvider ?? 'openai-native',
        model: plan.model,
      });
      this.teardownProcess('provider_switched');
    }
  }

  getSentinelProposalPath(): string | null {
    return this.sentinelProposalPath;
  }

  snapshotSentinelOffset(): number {
    if (!this.sentinelProposalPath || !existsSync(this.sentinelProposalPath)) {
      return 0;
    }
    try {
      return statSync(this.sentinelProposalPath).size;
    } catch {
      return 0;
    }
  }

  readSentinelProposalsSince(offset: number): {
    proposals: SentinelProposalRecord[];
    nextOffset: number;
  } {
    if (!this.sentinelProposalPath || !existsSync(this.sentinelProposalPath)) {
      return { proposals: [], nextOffset: offset };
    }
    try {
      const buf = readFileSync(this.sentinelProposalPath);
      const safeStart = Math.max(0, Math.min(offset, buf.length));
      const slice = buf.subarray(safeStart).toString('utf8');
      const proposals: SentinelProposalRecord[] = [];
      for (const line of slice.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as Partial<SentinelProposalRecord>;
          if (
            (parsed.tool === 'lark-cli' ||
              parsed.tool === 'bytedcli' ||
              parsed.tool === 'git' ||
              parsed.tool === 'gh') &&
            Array.isArray(parsed.args)
          ) {
            proposals.push({
              tool: parsed.tool,
              args: parsed.args.map((a) => String(a)),
              reason: typeof parsed.reason === 'string' ? parsed.reason : 'External write intercepted',
              timestamp: typeof parsed.timestamp === 'number' ? parsed.timestamp : this.now(),
            });
          }
        } catch {
          // ignore malformed line
        }
      }
      return { proposals, nextOffset: buf.length };
    } catch {
      return { proposals: [], nextOffset: offset };
    }
  }

  getRuntimeStatus(): { ok: boolean; mode: 'app_server' | 'exec_fallback' | 'mock'; detail: string } {
    if (this.initialized && this.proc && !this.proc.killed) {
      return { ok: true, mode: 'app_server', detail: 'codex app-server 常驻热连接已就绪' };
    }
    if (this.fallbackRunner && !this.preferAppServer) {
      return { ok: true, mode: 'mock', detail: '已启用注入式 CodexRunnerPort 流式回退' };
    }
    if (this.fallbackRunner) {
      return {
        ok: true,
        mode: 'exec_fallback',
        detail: this.lastError ? `app-server 降级 (${this.lastError.slice(0, 60)})` : '待按需热启动 app-server',
      };
    }
    return {
      ok: !this.lastError,
      mode: 'app_server',
      detail: this.lastError ? `待重连：${this.lastError.slice(0, 80)}` : '待按需热启动 codex app-server',
    };
  }

  getActiveLanes(): ActiveLaneStatus[] {
    return [...this.activeLanes.values()].sort((a, b) => a.started_at - b.started_at);
  }

  hasActiveTurn(sessionKey: string): boolean {
    return this.activeTurnsBySession.has(sessionKey);
  }

  private broadcastLanes(): void {
    this.bus?.emit({
      type: 'lane.status',
      activeLanes: this.getActiveLanes(),
    });
  }

  private updateLane(
    sessionKey: string,
    sessionTitle: string,
    turnId: string,
    stepLabel: string,
    effort: AdaptiveReasoningEffort,
    startedAt: number,
  ): void {
    this.activeLanes.set(sessionKey, {
      session_key: sessionKey,
      session_title: sessionTitle,
      turn_id: turnId,
      step_label: stepLabel,
      effort,
      started_at: startedAt,
      updated_at: this.now(),
    });
    this.broadcastLanes();
  }

  private removeLane(sessionKey: string, turnId: string): void {
    const existing = this.activeLanes.get(sessionKey);
    if (existing && existing.turn_id === turnId) {
      this.activeLanes.delete(sessionKey);
      this.broadcastLanes();
    }
  }

  private emitTrace(
    ctx: ActiveTurnContext,
    kind: TraceEventKind,
    fields: Partial<Omit<TraceEvent, 'id' | 'seq' | 'turn_id' | 'session_key' | 'kind' | 'created_at'>> = {},
  ): TraceEvent {
    const base: Omit<TraceEvent, 'id' | 'seq'> = {
      turn_id: ctx.turnId,
      session_key: ctx.sessionKey,
      matter_id: fields.matter_id ?? ctx.matterId ?? null,
      kind,
      title: fields.title,
      content: fields.content,
      tool_name: fields.tool_name,
      command: fields.command,
      exit_code: fields.exit_code ?? null,
      duration_ms: fields.duration_ms ?? null,
      confidence: fields.confidence ?? null,
      created_at: this.now(),
    };
    const saved = this.db
      ? this.db.appendTraceEvent(base)
      : { ...base, seq: ++ctx.stepCount };
    this.bus?.emit({ type: 'trace.event', event: saved });
    ctx.onTrace?.(saved);
    return saved;
  }

  async ensureConnected(envOverride?: Record<string, string | undefined>): Promise<boolean> {
    if (this.closed) return false;
    if (!this.preferAppServer) return false;
    if (this.initialized && this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return true;
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.connectingPromise = (async () => {
      try {
        if (this.proc) {
          this.teardownProcess('reconnecting');
        }
        const args: string[] = [];
        if (this.defaultModelProvider) {
          args.push('-c', `model_provider=${JSON.stringify(this.defaultModelProvider)}`);
        }
        if (this.defaultModel) {
          args.push('-c', `model=${JSON.stringify(this.defaultModel)}`);
        }
        args.push(
          'app-server',
          '--stdio',
          '-c',
          'sandbox_mode="workspace-write"',
          '-c',
          'sandbox_workspace_write.network_access=true',
        );

        const mergedEnv: NodeJS.ProcessEnv = { ...process.env };
        if (this.isolateCodexHome && this.codexHomeDir) {
          mergedEnv.CODEX_HOME = this.codexHomeDir;
        }
        for (const src of [this.baseEnv, this.providerEnv, envOverride]) {
          if (!src) continue;
          for (const [k, v] of Object.entries(src)) {
            if (v === undefined) delete mergedEnv[k];
            else mergedEnv[k] = v;
          }
        }
        // Persistent app-server MUST always write intercepted proposals to its shared cursor-tracked file
        // rather than a per-turn ephemeral path passed via `envOverride`.
        if (this.sentinelProposalPath) {
          mergedEnv.SUPAMEC_SENTINEL_PROPOSALS = this.sentinelProposalPath;
        }

        const child = this.spawnFn(this.codexBin, args, {
          cwd: this.defaultCwd,
          env: mergedEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        this.proc = child;
        this.stdoutBuf = '';
        this.stdoutDecoder = new StringDecoder('utf8');
        this.initialized = false;

        child.stdout?.on('data', (chunk: Buffer | string) => {
          this.stdoutBuf += typeof chunk === 'string' ? chunk : this.stdoutDecoder.write(chunk);
          let nlIdx: number;
          while ((nlIdx = this.stdoutBuf.indexOf('\n')) !== -1) {
            const line = this.stdoutBuf.slice(0, nlIdx).trim();
            this.stdoutBuf = this.stdoutBuf.slice(nlIdx + 1);
            if (line) this.handleInboundLine(line);
          }
        });

        child.stderr?.on('data', (chunk: Buffer | string) => {
          const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          for (const line of text.split(/\r?\n/)) {
            const t = line.trim();
            if (t) {
              this.stderrTail.push(t);
              if (this.stderrTail.length > 40) this.stderrTail.shift();
            }
          }
        });

        child.stdin?.on('error', () => {
          // Ignore EPIPE when child terminates unexpectedly
        });

        child.on('error', (err) => {
          this.lastError = err.message;
          logError('app-server', 'codex app-server spawn error', { error: err.message });
          this.handleProcessExit(`spawn error: ${err.message}`);
        });

        child.on('close', (code, signal) => {
          logWarn('app-server', 'codex app-server process closed', {
            code: String(code),
            signal: String(signal),
            stderrTail: this.stderrTail.slice(-3).join(' | '),
          });
          this.handleProcessExit(`exited code=${String(code)} signal=${String(signal)}`);
        });

        // Full JSON-RPC 2.0 initialize -> response -> initialized handshake
        await this.sendRpc('initialize', {
          clientInfo: { name: 'supamec-engine', version: '2.0.0' },
          capabilities: null,
        });
        this.sendNotification('initialized', {});
        this.initialized = true;
        this.lastError = null;
        logInfo('app-server', 'codex app-server connected and initialized', {
          pid: child.pid,
          model: this.defaultModel || 'default',
        });
        return true;
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        logError('app-server', 'codex app-server handshake failed', {
          error: this.lastError,
          stderrTail: this.stderrTail.slice(-3).join(' | '),
        });
        this.teardownProcess(this.lastError);
        return false;
      } finally {
        this.connectingPromise = null;
      }
    })();

    return this.connectingPromise;
  }

  private handleProcessExit(reason: string): void {
    this.initialized = false;
    this.proc = null;

    for (const [id, pending] of this.pendingRpcs.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`codex app-server ${pending.method} aborted: ${reason}`));
      this.pendingRpcs.delete(id);
    }

    for (const ctx of [...this.activeTurnsByTurnId.values()]) {
      if (ctx.mode !== 'app_server') continue;
      this.finishTurn(ctx, {
        ok: false,
        interrupted: ctx.interrupted,
        error: `codex app-server ${reason}`,
      });
    }
  }

  private teardownProcess(reason: string): void {
    const p = this.proc;
    this.proc = null;
    this.initialized = false;
    if (p) {
      try {
        p.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    this.handleProcessExit(reason);
  }

  private sendFrame(frame: Record<string, unknown>): void {
    if (!this.proc?.stdin || this.proc.stdin.destroyed || !this.proc.stdin.writable) {
      throw new Error('codex app-server stdin is not writable');
    }
    this.proc.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.sendFrame({ jsonrpc: '2.0', method, params });
  }

  private sendRpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number = this.rpcTimeoutMs,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolvePromise, reject) => {
      const id = this.nextRpcId++;
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`codex app-server RPC ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pendingRpcs.set(id, {
        method,
        resolve: resolvePromise,
        reject,
        timer,
      });

      try {
        this.sendFrame({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleInboundLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to a client RPC request
    if (msg.id !== undefined && msg.method === undefined) {
      const reqId = Number(msg.id);
      const pending = this.pendingRpcs.get(reqId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRpcs.delete(reqId);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as Record<string, unknown>;
        pending.reject(
          new Error(
            typeof errObj.message === 'string' ? errObj.message : JSON.stringify(errObj),
          ),
        );
      } else {
        const res =
          msg.result && typeof msg.result === 'object'
            ? (msg.result as Record<string, unknown>)
            : {};
        pending.resolve(res);
      }
      return;
    }

    // Server-initiated request (e.g. approval request) — auto-decline external write approvals or honor policy
    if (msg.id !== undefined && typeof msg.method === 'string') {
      try {
        this.sendFrame({
          jsonrpc: '2.0',
          id: msg.id,
          result: { decision: 'decline' },
        });
      } catch {
        // ignore
      }
      return;
    }

    // Server notification
    if (typeof msg.method === 'string') {
      const params =
        msg.params && typeof msg.params === 'object'
          ? (msg.params as Record<string, unknown>)
          : {};
      this.handleNotification(msg.method, params);
    }
  }

  private findTurnContext(params: Record<string, unknown>): ActiveTurnContext | null {
    const turnId =
      (typeof params.turnId === 'string' && params.turnId) ||
      (typeof params.turn_id === 'string' && params.turn_id) ||
      (params.turn && typeof params.turn === 'object'
        ? String((params.turn as Record<string, unknown>).id ?? '')
        : '');
    if (turnId) {
      const byServer = this.activeTurnsByServerTurnId.get(turnId);
      if (byServer) return byServer;
      const byCanonical = this.activeTurnsByTurnId.get(turnId);
      if (byCanonical) return byCanonical;
    }
    const threadId =
      (typeof params.threadId === 'string' && params.threadId) ||
      (typeof params.thread_id === 'string' && params.thread_id) ||
      '';
    if (threadId) {
      for (const ctx of this.activeTurnsByTurnId.values()) {
        if (ctx.threadId === threadId) return ctx;
      }
    }
    return null;
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    const ctx = this.findTurnContext(params);
    if (!ctx) return;

    if (
      method === 'item/reasoning/summaryTextDelta' ||
      method === 'item/reasoning/textDelta'
    ) {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (!delta) return;
      ctx.reasoningBuf += delta;
      this.emitTrace(ctx, 'reasoning_delta', { content: delta });
      if (!ctx.emittedPreliminary) {
        const prelim = extractMeaningfulPreliminary(ctx.reasoningBuf);
        if (prelim) {
          ctx.emittedPreliminary = true;
          ctx.preliminaryJudgment = prelim;
          this.emitTrace(ctx, 'preliminary_judgment', {
            title: '初步判断',
            content: prelim,
            confidence: null,
          });
        }
      }
      this.updateLane(
        ctx.sessionKey,
        ctx.sessionTitle,
        ctx.turnId,
        `思考推演中 · 第 ${Math.max(1, ctx.toolNames.size + 1)} 步`,
        ctx.effort,
        ctx.startedAt,
      );
      return;
    }

    if (method === 'item/started') {
      const item =
        params.item && typeof params.item === 'object'
          ? (params.item as Record<string, unknown>)
          : null;
      if (!item) return;
      const itemType = String(item.type ?? '');
      const itemId = String(item.id ?? '');
      if (itemType === 'commandExecution' || itemType === 'command_execution') {
        const command = String(item.command ?? '');
        const info = classifyToolFromCommand(command);
        ctx.toolNames.add(info.toolName);
        ctx.itemMeta.set(itemId, {
          toolName: info.toolName,
          command,
          title: info.title,
          startedAt: this.now(),
        });
        this.emitTrace(ctx, 'tool_start', {
          tool_name: info.toolName,
          command,
          title: info.title,
        });
        this.updateLane(
          ctx.sessionKey,
          ctx.sessionTitle,
          ctx.turnId,
          `${info.laneVerb} · 第 ${ctx.toolNames.size} 步`,
          ctx.effort,
          ctx.startedAt,
        );
      } else if (itemType === 'mcpToolCall' || itemType === 'webSearch' || itemType === 'fileChange') {
        const toolName =
          itemType === 'mcpToolCall'
            ? String(item.tool ?? item.server ?? 'mcp')
            : itemType === 'webSearch'
              ? 'web_search'
              : 'file_change';
        const title =
          itemType === 'webSearch'
            ? '🌐 检索外部资料'
            : itemType === 'fileChange'
              ? '✏️ 修改工作区代码文件'
              : `🔌 调用工具 ${toolName}`;
        ctx.toolNames.add(toolName);
        ctx.itemMeta.set(itemId, {
          toolName,
          command: JSON.stringify(item.arguments ?? item.query ?? ''),
          title,
          startedAt: this.now(),
        });
        this.emitTrace(ctx, 'tool_start', { tool_name: toolName, title });
        this.updateLane(
          ctx.sessionKey,
          ctx.sessionTitle,
          ctx.turnId,
          `${title} · 第 ${ctx.toolNames.size} 步`,
          ctx.effort,
          ctx.startedAt,
        );
      }
      return;
    }

    if (
      method === 'item/commandExecution/outputDelta' ||
      method === 'item/fileChange/outputDelta'
    ) {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (!delta) return;
      const itemId = String(params.itemId ?? '');
      const meta = ctx.itemMeta.get(itemId);
      this.emitTrace(ctx, 'tool_output', {
        tool_name: meta?.toolName ?? 'shell',
        command: meta?.command,
        content: delta.slice(0, 1500),
      });
      return;
    }

    if (method === 'item/agentMessage/delta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (!delta) return;
      ctx.draftBuf += delta;
      this.emitTrace(ctx, 'draft_delta', { content: delta });
      ctx.onDelta?.(delta);
      this.updateLane(
        ctx.sessionKey,
        ctx.sessionTitle,
        ctx.turnId,
        '正在生成结论与草稿…',
        ctx.effort,
        ctx.startedAt,
      );
      return;
    }

    if (method === 'item/completed') {
      const item =
        params.item && typeof params.item === 'object'
          ? (params.item as Record<string, unknown>)
          : null;
      if (!item) return;
      const itemType = String(item.type ?? '');
      const itemId = String(item.id ?? '');
      if (itemType === 'commandExecution' || itemType === 'command_execution') {
        const meta = ctx.itemMeta.get(itemId);
        const command = String(item.command ?? meta?.command ?? '');
        const info = meta ?? { ...classifyToolFromCommand(command), startedAt: ctx.startedAt };
        const durationMs =
          typeof item.durationMs === 'number'
            ? item.durationMs
            : Math.max(0, this.now() - info.startedAt);
        const exitCode = typeof item.exitCode === 'number' ? item.exitCode : 0;
        const aggregated =
          typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput.slice(0, 2000) : undefined;
        this.emitTrace(ctx, 'tool_end', {
          tool_name: info.toolName,
          command,
          title: info.title,
          exit_code: exitCode,
          duration_ms: durationMs,
          content: aggregated,
        });
      } else if (itemType === 'agentMessage' || itemType === 'agent_message') {
        if (typeof item.text === 'string' && item.text.length > 0) {
          ctx.completedAgentText = item.text;
        }
      } else if (itemType === 'reasoning') {
        const summaryArr = Array.isArray(item.summary) ? item.summary : [];
        const summaryText = summaryArr.filter((s): s is string => typeof s === 'string').join('\n').trim();
        if (summaryText && !ctx.reasoningBuf) {
          ctx.reasoningBuf = summaryText;
          this.emitTrace(ctx, 'reasoning_delta', { content: summaryText });
        }
      }
      return;
    }

    if (method === 'turn/completed') {
      const turnObj =
        params.turn && typeof params.turn === 'object'
          ? (params.turn as Record<string, unknown>)
          : {};
      const status = String(turnObj.status ?? 'completed').toLowerCase();
      const errObj =
        turnObj.error && typeof turnObj.error === 'object'
          ? (turnObj.error as Record<string, unknown>)
          : null;
      const errMsg =
        errObj && typeof errObj.message === 'string' ? errObj.message : undefined;
      this.finishTurn(ctx, {
        ok: status !== 'failed' && status !== 'interrupted',
        interrupted: status === 'interrupted' || ctx.interrupted,
        error: errMsg,
      });
      return;
    }

    if (method === 'error') {
      const errMsg =
        typeof params.message === 'string'
          ? params.message
          : JSON.stringify(params).slice(0, 200);
      this.emitTrace(ctx, 'error', { title: '推理异常', content: errMsg });
    }
  }

  private buildTraceSummary(ctx: ActiveTurnContext, durationMs: number): string {
    const tools = [...ctx.toolNames];
    const secs = (Math.max(100, durationMs) / 1000).toFixed(1);
    if (tools.length === 0) {
      return `直接推理完成 · ${secs}s`;
    }
    return `查了 ${tools.length} 处（${tools.join('、')}）· ${secs}s`;
  }

  private finishTurn(
    ctx: ActiveTurnContext,
    outcome: { ok: boolean; interrupted?: boolean; error?: string; usedFallback?: boolean },
  ): void {
    if (ctx.finished) return;
    ctx.finished = true;
    if (ctx.turnTimeout) {
      clearTimeout(ctx.turnTimeout);
      ctx.turnTimeout = undefined;
    }
    if (this.activeTurnsBySession.get(ctx.sessionKey) === ctx) {
      this.activeTurnsBySession.delete(ctx.sessionKey);
    }
    if (this.activeTurnsByTurnId.get(ctx.turnId) === ctx) {
      this.activeTurnsByTurnId.delete(ctx.turnId);
    }
    if (ctx.serverTurnId && this.activeTurnsByServerTurnId.get(ctx.serverTurnId) === ctx) {
      this.activeTurnsByServerTurnId.delete(ctx.serverTurnId);
    }
    this.removeLane(ctx.sessionKey, ctx.turnId);

    const durationMs = Math.max(0, this.now() - ctx.startedAt);
    const traceSummary = this.buildTraceSummary(ctx, durationMs);
    const finalText = ctx.completedAgentText || ctx.draftBuf;

    this.emitTrace(ctx, 'turn_end', {
      title: outcome.interrupted ? '已停止本次思考' : traceSummary,
      duration_ms: durationMs,
      content: outcome.error,
    });

    ctx.resolveSettled?.();
    const resolveFn = ctx.resolveTurn;
    ctx.resolveTurn = undefined;
    resolveFn?.({
      ok: outcome.ok,
      threadId: ctx.threadId || null,
      turnId: ctx.turnId,
      rawText: finalText,
      reasoningText: ctx.reasoningBuf,
      preliminaryJudgment: ctx.preliminaryJudgment,
      traceSummary,
      toolCount: ctx.toolNames.size,
      durationMs,
      interrupted: outcome.interrupted,
      usedFallback: outcome.usedFallback,
      error: outcome.error,
    });
  }

  async runTurn(opts: StreamTurnOptions): Promise<StreamTurnResult> {
    const { effort, summary } = selectAdaptiveEffort({
      sessionKey: opts.sessionKey,
      prompt: opts.prompt,
      userText: opts.userText,
      explicitEffort: opts.effort,
      taskKind: opts.taskKind,
    });
    const sandboxMode = opts.sandboxMode ?? 'workspace-write';
    const startedAt = this.now();
    const canonicalTurnId = `turn_${randomUUID().slice(0, 12)}`;

    let resolveSettledFn!: () => void;
    const settledPromise = new Promise<void>((r) => {
      resolveSettledFn = r;
    });

    // Emit turn_start & lane.status immediately at 0ms so UI never waits silently for RPC handshakes
    const ctx: ActiveTurnContext = {
      sessionKey: opts.sessionKey,
      sessionTitle: opts.sessionTitle,
      threadId: opts.threadId?.trim() || '',
      turnId: canonicalTurnId,
      matterId: opts.matterId,
      effort,
      sandboxMode,
      startedAt,
      stepCount: 0,
      toolNames: new Set<string>(),
      reasoningBuf: '',
      draftBuf: '',
      completedAgentText: '',
      emittedPreliminary: false,
      interrupted: false,
      finished: false,
      mode: 'exec_fallback',
      itemMeta: new Map(),
      settledPromise,
      resolveSettled: resolveSettledFn,
      onDelta: opts.onDelta,
      onTrace: opts.onTrace,
    };

    this.activeTurnsBySession.set(opts.sessionKey, ctx);
    this.activeTurnsByTurnId.set(canonicalTurnId, ctx);
    this.emitTrace(ctx, 'turn_start', {
      title: `开始分析（深度：${effort}）`,
    });
    this.updateLane(
      ctx.sessionKey,
      ctx.sessionTitle,
      canonicalTurnId,
      `正在分析上下文（${effort}）`,
      effort,
      startedAt,
    );

    const connected = await this.ensureConnected(opts.env);
    if (connected && !ctx.interrupted) {
      ctx.mode = 'app_server';
      try {
        let threadId = opts.threadId?.trim() || '';
        let resumedExisting = false;
        if (threadId) {
          try {
            await this.sendRpc('thread/resume', {
              threadId,
              cwd: opts.cwd,
              ...(this.defaultModelProvider ? { modelProvider: this.defaultModelProvider } : {}),
            });
            resumedExisting = true;
          } catch {
            threadId = '';
          }
        }
        if (!threadId) {
          const started = await this.sendRpc('thread/start', {
            cwd: opts.cwd,
            sandbox: sandboxMode,
            approvalPolicy: 'never',
            ...(opts.model ?? this.defaultModel ? { model: opts.model ?? this.defaultModel } : {}),
            ...(this.defaultModelProvider ? { modelProvider: this.defaultModelProvider } : {}),
            ...(opts.developerInstructions
              ? { developerInstructions: opts.developerInstructions }
              : {}),
          });
          const threadObj =
            started.thread && typeof started.thread === 'object'
              ? (started.thread as Record<string, unknown>)
              : {};
          threadId = String(started.threadId ?? threadObj.id ?? '');
          if (!threadId) {
            throw new Error('thread/start returned empty threadId');
          }
        }
        ctx.threadId = threadId;

        if (ctx.interrupted) {
          this.finishTurn(ctx, { ok: false, interrupted: true });
          return {
            ok: false,
            threadId: ctx.threadId || null,
            turnId: canonicalTurnId,
            rawText: '',
            reasoningText: '',
            traceSummary: '已停止本次思考',
            toolCount: 0,
            durationMs: Math.max(0, this.now() - startedAt),
            interrupted: true,
          };
        }

        const turnPromise = new Promise<StreamTurnResult>((resolveTurn) => {
          ctx.resolveTurn = resolveTurn;
        });

        const turnPrompt = resumedExisting
          ? opts.prompt
          : (opts.fallbackFreshPrompt ?? opts.prompt);
        const validImages = (opts.imagePaths ?? []).filter((p) => p && existsSync(p)).slice(0, 4);
        const turnInput: Array<Record<string, unknown>> = [
          { type: 'text', text: turnPrompt, text_elements: [] },
          ...validImages.map((imgPath) => ({ type: 'localImage', path: imgPath })),
        ];
        const turnStartRes = await this.sendRpc('turn/start', {
          threadId,
          cwd: opts.cwd,
          effort,
          summary,
          approvalPolicy: 'never',
          ...(opts.model ?? this.defaultModel ? { model: opts.model ?? this.defaultModel } : {}),
          input: turnInput,
        });

        const turnObj =
          turnStartRes.turn && typeof turnStartRes.turn === 'object'
            ? (turnStartRes.turn as Record<string, unknown>)
            : {};
        const realTurnId = String(turnStartRes.turnId ?? turnObj.id ?? '');
        if (realTurnId) {
          ctx.serverTurnId = realTurnId;
          this.activeTurnsByServerTurnId.set(realTurnId, ctx);
        }

        const timeoutMs = opts.timeoutMs ?? 180_000;
        if (timeoutMs > 0) {
          ctx.turnTimeout = setTimeout(() => {
            logWarn('app-server', 'Turn exceeded timeoutMs; interrupting active turn', {
              sessionKey: opts.sessionKey,
              turnId: canonicalTurnId,
              timeoutMs,
            });
            void this.interruptActiveTurn(opts.sessionKey);
          }, timeoutMs);
          ctx.turnTimeout.unref?.();
        }

        return await turnPromise;
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        if (ctx.serverTurnId) {
          this.activeTurnsByServerTurnId.delete(ctx.serverTurnId);
          ctx.serverTurnId = undefined;
        }
        if (!this.fallbackRunner || ctx.interrupted) {
          const fallbackErr = this.lastError;
          this.finishTurn(ctx, {
            ok: false,
            interrupted: ctx.interrupted,
            error: ctx.interrupted ? undefined : fallbackErr,
          });
          return {
            ok: false,
            threadId: ctx.threadId || opts.threadId || null,
            turnId: canonicalTurnId,
            rawText: '',
            reasoningText: '',
            traceSummary: ctx.interrupted ? '已停止本次思考' : `调用失败：${fallbackErr}`,
            toolCount: 0,
            durationMs: Math.max(0, this.now() - startedAt),
            interrupted: ctx.interrupted,
            error: ctx.interrupted ? undefined : fallbackErr,
          };
        }
      }
    }

    if (ctx.interrupted) {
      this.finishTurn(ctx, { ok: false, interrupted: true, usedFallback: true });
      return {
        ok: false,
        threadId: ctx.threadId || opts.threadId || null,
        turnId: canonicalTurnId,
        rawText: '',
        reasoningText: '',
        traceSummary: '已停止本次思考',
        toolCount: 0,
        durationMs: Math.max(0, this.now() - startedAt),
        interrupted: true,
        usedFallback: true,
      };
    }

    // Fallback to CodexRunnerPort (`codex exec --json` or injected test mock), reusing the SAME canonical ctx/turnId
    return this.runViaFallback(opts, ctx);
  }

  private async runViaFallback(
    opts: StreamTurnOptions,
    ctx: ActiveTurnContext,
  ): Promise<StreamTurnResult> {
    ctx.mode = 'exec_fallback';
    const turnId = ctx.turnId;
    const startedAt = ctx.startedAt;
    const effort = ctx.effort;

    if (!this.fallbackRunner) {
      this.finishTurn(ctx, { ok: false, usedFallback: true, error: 'codex_runtime_unavailable' });
      return {
        ok: false,
        threadId: opts.threadId ?? null,
        turnId,
        rawText: '',
        reasoningText: '',
        traceSummary: 'Codex 运行时未配置',
        toolCount: 0,
        durationMs: 0,
        usedFallback: true,
        error: 'codex_runtime_unavailable',
      };
    }

    const abortController = new AbortController();
    ctx.abortController = abortController;

    const onEvent = (ev: Record<string, unknown>) => {
      if (ctx.interrupted || ctx.finished) return;
      const tid = extractThreadId(ev);
      if (tid) ctx.threadId = tid;

      const evType = String(ev.type ?? '');
      const item =
        ev.item && typeof ev.item === 'object' ? (ev.item as Record<string, unknown>) : null;
      const itemType = item ? String(item.type ?? '') : '';

      if (evType === 'reasoning.delta' || itemType === 'reasoning') {
        const text =
          (typeof ev.delta === 'string' && ev.delta) ||
          (typeof item?.text === 'string' && item.text) ||
          '';
        if (text) {
          ctx.reasoningBuf += text;
          this.emitTrace(ctx, 'reasoning_delta', { content: text });
          if (!ctx.emittedPreliminary) {
            const prelim = extractMeaningfulPreliminary(ctx.reasoningBuf);
            if (prelim) {
              ctx.emittedPreliminary = true;
              ctx.preliminaryJudgment = prelim;
              this.emitTrace(ctx, 'preliminary_judgment', {
                title: '初步判断',
                content: prelim,
                confidence: null,
              });
            }
          }
        }
      } else if (
        (evType === 'item.started' || evType === 'item.completed') &&
        (itemType === 'command_execution' || itemType === 'commandExecution')
      ) {
        const cmd = String(item?.command ?? '');
        const info = classifyToolFromCommand(cmd);
        ctx.toolNames.add(info.toolName);
        if (evType === 'item.started') {
          this.emitTrace(ctx, 'tool_start', {
            tool_name: info.toolName,
            command: cmd,
            title: info.title,
          });
          this.updateLane(
            ctx.sessionKey,
            ctx.sessionTitle,
            turnId,
            `${info.laneVerb} · 第 ${ctx.toolNames.size} 步`,
            effort,
            startedAt,
          );
        } else {
          this.emitTrace(ctx, 'tool_end', {
            tool_name: info.toolName,
            command: cmd,
            title: info.title,
            exit_code: typeof item?.exit_code === 'number' ? item.exit_code : 0,
            content:
              typeof item?.aggregated_output === 'string'
                ? item.aggregated_output.slice(0, 1500)
                : undefined,
          });
        }
      }

      const extracted = extractAgentText(ev);
      if (extracted) {
        if (extracted.isDelta) {
          ctx.draftBuf += extracted.text;
          this.emitTrace(ctx, 'draft_delta', { content: extracted.text });
          opts.onDelta?.(extracted.text);
        } else {
          ctx.completedAgentText = extracted.text;
        }
      }
    };

    try {
      const mergedEnv =
        this.baseEnv || opts.env
          ? { ...(this.baseEnv ?? {}), ...(opts.env ?? {}) }
          : undefined;
      let res = opts.threadId
        ? await this.fallbackRunner.resume({
            threadId: opts.threadId,
            cwd: opts.cwd,
            sandbox: ctx.sandboxMode,
            networkAccess: true,
            prompt: opts.prompt,
            ...(opts.imagePaths?.length ? { imagePaths: opts.imagePaths } : {}),
            model: opts.model ?? this.defaultModel,
            skipGitRepoCheck: true,
            disableRetry: true,
            env: mergedEnv,
            signal: abortController.signal,
            onEvent,
          })
        : await this.fallbackRunner.exec({
            cwd: opts.cwd,
            sandbox: ctx.sandboxMode,
            networkAccess: true,
            prompt: opts.fallbackFreshPrompt ?? opts.prompt,
            ...(opts.imagePaths?.length ? { imagePaths: opts.imagePaths } : {}),
            model: opts.model ?? this.defaultModel,
            skipGitRepoCheck: true,
            disableRetry: true,
            ...(opts.persistThread ? { ephemeral: false } : {}),
            env: mergedEnv,
            signal: abortController.signal,
            onEvent,
          });
      if (opts.threadId && !res.ok && !ctx.interrupted) {
        ctx.completedAgentText = '';
        ctx.draftBuf = '';
        ctx.threadId = '';
        res = await this.fallbackRunner.exec({
          cwd: opts.cwd,
          sandbox: ctx.sandboxMode,
          networkAccess: true,
          prompt: opts.fallbackFreshPrompt ?? opts.prompt,
          ...(opts.imagePaths?.length ? { imagePaths: opts.imagePaths } : {}),
          model: opts.model ?? this.defaultModel,
          skipGitRepoCheck: true,
          disableRetry: true,
          ...(opts.persistThread ? { ephemeral: false } : {}),
          env: mergedEnv,
          signal: abortController.signal,
          onEvent,
        });
      }

      if (res.threadId) ctx.threadId = res.threadId;
      if (!ctx.interrupted && res.rawText && !ctx.completedAgentText && !ctx.draftBuf) {
        ctx.completedAgentText = res.rawText;
        this.emitTrace(ctx, 'draft_delta', { content: res.rawText });
        opts.onDelta?.(res.rawText);
      }

      const durationMs = Math.max(0, this.now() - startedAt);
      const traceSummary = this.buildTraceSummary(ctx, durationMs);
      this.finishTurn(ctx, {
        ok: res.ok && !ctx.interrupted,
        interrupted: ctx.interrupted,
        usedFallback: true,
        error: ctx.interrupted ? undefined : res.error,
      });

      return {
        ok: res.ok && !ctx.interrupted,
        threadId: ctx.threadId || res.threadId || null,
        turnId,
        rawText: ctx.interrupted ? '' : ctx.completedAgentText || ctx.draftBuf || res.rawText,
        reasoningText: ctx.reasoningBuf,
        preliminaryJudgment: ctx.preliminaryJudgment,
        traceSummary,
        toolCount: ctx.toolNames.size,
        durationMs,
        interrupted: ctx.interrupted,
        usedFallback: true,
        error: ctx.interrupted ? undefined : res.error,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!ctx.interrupted) {
        this.emitTrace(ctx, 'error', { title: '推理异常', content: errMsg });
      }
      this.finishTurn(ctx, {
        ok: false,
        interrupted: ctx.interrupted,
        usedFallback: true,
        error: ctx.interrupted ? undefined : errMsg,
      });
      return {
        ok: false,
        threadId: ctx.threadId || null,
        turnId,
        rawText: ctx.interrupted ? '' : ctx.completedAgentText || ctx.draftBuf,
        reasoningText: ctx.reasoningBuf,
        traceSummary: ctx.interrupted ? '已停止本次思考' : `执行异常：${errMsg.slice(0, 60)}`,
        toolCount: ctx.toolNames.size,
        durationMs: Math.max(0, this.now() - startedAt),
        interrupted: ctx.interrupted,
        usedFallback: true,
        error: ctx.interrupted ? undefined : errMsg,
      };
    }
  }

  async steerActiveTurn(
    sessionKey: string,
    text: string,
    opts: { action?: 'conclude_now' | 'rethink' } = {},
  ): Promise<SteerResult> {
    const active = this.activeTurnsBySession.get(sessionKey);
    if (!active) {
      return { steered: false };
    }

    const steerPrompt =
      opts.action === 'conclude_now'
        ? `【用户插话：信息够了，请停止继续调工具，直接基于已有依据给出结论与草稿】${text ? `\n补充说明：${text}` : ''}`
        : opts.action === 'rethink'
          ? `【用户插话：请调整思路重新判断】${text}`
          : text;

    if (active.mode === 'app_server' && this.initialized && this.proc) {
      try {
        await this.sendRpc('turn/steer', {
          threadId: active.threadId,
          expectedTurnId: active.serverTurnId ?? active.turnId,
          input: [{ type: 'text', text: steerPrompt, text_elements: [] }],
        });
        this.emitTrace(active, 'steered', {
          title: opts.action === 'conclude_now' ? '⏭ 用户催促直接给结论' : '💬 实时插话纠偏',
          content: steerPrompt,
        });
        this.updateLane(
          active.sessionKey,
          active.sessionTitle,
          active.turnId,
          opts.action === 'conclude_now' ? '收到插话：正在收束结论…' : '收到插话：正在按新方向调整…',
          active.effort,
          active.startedAt,
        );
        return { steered: true, turn_id: active.turnId, thread_id: active.threadId };
      } catch (err) {
        return {
          steered: false,
          turn_id: active.turnId,
          thread_id: active.threadId,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // In exec_fallback mode: abort and wait for the running child process to exit BEFORE starting the steered turn
    // so the old and new turns NEVER race or overwrite each other!
    this.emitTrace(active, 'steered', {
      title: '💬 实时插话纠偏：终止旧进程并按新方向重推',
      content: steerPrompt,
    });
    active.interrupted = true;
    active.abortController?.abort();
    if (active.settledPromise) {
      await Promise.race([
        active.settledPromise,
        new Promise<void>((r) => {
          const t = setTimeout(r, 2_000);
          t.unref?.();
        }),
      ]);
    }
    this.finishTurn(active, { ok: false, interrupted: true, usedFallback: true });
    return {
      steered: false,
      interrupted_previous: true,
      turn_id: active.turnId,
      thread_id: active.threadId,
    };
  }

  async interruptActiveTurn(sessionKey: string): Promise<InterruptResult> {
    const active = this.activeTurnsBySession.get(sessionKey);
    if (!active) {
      return { interrupted: false };
    }
    active.interrupted = true;
    if (active.mode === 'app_server' && this.initialized && this.proc) {
      try {
        await this.sendRpc('turn/interrupt', {
          threadId: active.threadId,
          turnId: active.serverTurnId ?? active.turnId,
        });
      } catch {
        // Still clean up active turn locally even if RPC races with completion
      }
      this.finishTurn(active, { ok: false, interrupted: true });
      return { interrupted: true, turn_id: active.turnId, thread_id: active.threadId };
    }

    // Fallback mode: signal AbortController so CodexRunner kills the child process group (-pid)
    active.abortController?.abort();
    if (active.settledPromise) {
      await Promise.race([
        active.settledPromise,
        new Promise<void>((r) => {
          const t = setTimeout(r, 2_000);
          t.unref?.();
        }),
      ]);
    }
    this.finishTurn(active, { ok: false, interrupted: true, usedFallback: true });
    return { interrupted: true, turn_id: active.turnId, thread_id: active.threadId };
  }

  async listLocalCodexThreads(opts: { limit?: number; cwd?: string } = {}): Promise<CodexThreadSummary[]> {
    const limit = Math.max(1, Math.min(100, opts.limit ?? 30));
    const byId = new Map<string, CodexThreadSummary>();

    // 1. Live app-server `thread/list` when available
    if (this.preferAppServer) {
      const ok = await this.ensureConnected();
      if (ok) {
        try {
          const res = await this.sendRpc(
            'thread/list',
            {
              limit,
              sortKey: 'updated_at',
              sortDirection: 'desc',
              ...(opts.cwd ? { cwd: opts.cwd } : {}),
            },
            6_000,
          );
          const data = Array.isArray(res.data) ? res.data : [];
          for (const raw of data) {
            if (!raw || typeof raw !== 'object') continue;
            const t = raw as Record<string, unknown>;
            const id = String(t.id ?? '').trim();
            if (!id) continue;
            const preview = String(t.preview ?? '').trim();
            const cwd = String(t.cwd ?? '');
            const gitInfo =
              t.gitInfo && typeof t.gitInfo === 'object'
                ? (t.gitInfo as Record<string, unknown>)
                : null;
            const name = typeof t.name === 'string' && t.name.trim() ? t.name.trim() : '';
            const createdSec = Number(t.createdAt ?? 0);
            const updatedSec = Number(t.updatedAt ?? createdSec);
            const createdAt = createdSec > 1e12 ? createdSec : createdSec * 1000;
            const updatedAt = updatedSec > 1e12 ? updatedSec : updatedSec * 1000;
            byId.set(id, {
              thread_id: id,
              session_key: `codex:${id}`,
              title: name || preview.slice(0, 42) || `Codex · ${basename(cwd || id)}`,
              preview: preview.slice(0, 140),
              cwd,
              branch: typeof gitInfo?.branch === 'string' ? gitInfo.branch : undefined,
              model: typeof t.model === 'string' ? t.model : undefined,
              source: typeof t.source === 'string' ? t.source : 'codex',
              updated_at: updatedAt || this.now(),
              created_at: createdAt || this.now(),
            });
          }
        } catch {
          // Fall through to filesystem scan
        }
      }
    }

    // 2. Scan `~/.codex/sessions/**/*.jsonl` metadata (read-only) to merge / fallback cleanly
    for (const diskThread of scanCodexRolloutFiles(this.codexHomeDir, limit)) {
      if (opts.cwd && diskThread.cwd !== opts.cwd) continue;
      if (!byId.has(diskThread.thread_id)) {
        byId.set(diskThread.thread_id, diskThread);
      }
    }

    return [...byId.values()]
      .sort((a, b) => b.updated_at - a.updated_at)
      .slice(0, limit);
  }

  async readCodexThread(threadId: string): Promise<{
    thread: CodexThreadSummary | null;
    messages: SessionMessage[];
  }> {
    const cleanId = threadId.trim();
    if (!cleanId) return { thread: null, messages: [] };
    const sessionKey = `codex:${cleanId}`;

    // 1. Live app-server `thread/read`
    if (this.preferAppServer) {
      const ok = await this.ensureConnected();
      if (ok) {
        try {
          const res = await this.sendRpc(
            'thread/read',
            { threadId: cleanId, includeTurns: true },
            8_000,
          );
          const t =
            res.thread && typeof res.thread === 'object'
              ? (res.thread as Record<string, unknown>)
              : null;
          if (t) {
            const preview = String(t.preview ?? '').trim();
            const cwd = String(t.cwd ?? '');
            const gitInfo =
              t.gitInfo && typeof t.gitInfo === 'object'
                ? (t.gitInfo as Record<string, unknown>)
                : null;
            const createdSec = Number(t.createdAt ?? 0);
            const updatedSec = Number(t.updatedAt ?? createdSec);
            const createdAt = createdSec > 1e12 ? createdSec : createdSec * 1000;
            const updatedAt = updatedSec > 1e12 ? updatedSec : updatedSec * 1000;
            const turns = Array.isArray(t.turns) ? t.turns : [];
            const messages: SessionMessage[] = [];
            let idx = 0;
            for (const rawTurn of turns) {
              if (!rawTurn || typeof rawTurn !== 'object') continue;
              const turn = rawTurn as Record<string, unknown>;
              const turnId = String(turn.id ?? `t_${idx}`);
              const turnTsSec = Number(turn.startedAt ?? updatedSec);
              const turnTs = turnTsSec > 1e12 ? turnTsSec : turnTsSec * 1000;
              const items = Array.isArray(turn.items) ? turn.items : [];
              for (const rawItem of items) {
                if (!rawItem || typeof rawItem !== 'object') continue;
                const item = rawItem as Record<string, unknown>;
                const itemType = String(item.type ?? '');
                const itemId = String(item.id ?? `${turnId}_${idx++}`);
                if (itemType === 'userMessage') {
                  const contentArr = Array.isArray(item.content) ? item.content : [];
                  const txt = contentArr
                    .map((c) =>
                      c && typeof c === 'object' && typeof (c as Record<string, unknown>).text === 'string'
                        ? String((c as Record<string, unknown>).text)
                        : '',
                    )
                    .filter(Boolean)
                    .join('\n')
                    .trim();
                  if (txt) {
                    messages.push({
                      id: `codex_msg_${itemId}`,
                      session_key: sessionKey,
                      ext_id: itemId,
                      role: 'codex_user',
                      sender_name: '我',
                      content: txt,
                      rich_meta: { turn_id: turnId },
                      created_at: Number(item.startedAtMs ?? turnTs),
                    });
                  }
                } else if (itemType === 'agentMessage') {
                  const txt = typeof item.text === 'string' ? item.text.trim() : '';
                  if (txt) {
                    messages.push({
                      id: `codex_msg_${itemId}`,
                      session_key: sessionKey,
                      ext_id: itemId,
                      role: 'codex_twin',
                      sender_name: 'Codex',
                      content: txt,
                      rich_meta: { turn_id: turnId },
                      created_at: Number(item.completedAtMs ?? turnTs),
                    });
                  }
                }
              }
            }
            return {
              thread: {
                thread_id: cleanId,
                session_key: sessionKey,
                title:
                  (typeof t.name === 'string' && t.name.trim()) ||
                  preview.slice(0, 42) ||
                  `Codex · ${basename(cwd || cleanId)}`,
                preview: preview.slice(0, 140),
                cwd,
                branch: typeof gitInfo?.branch === 'string' ? gitInfo.branch : undefined,
                model: typeof t.model === 'string' ? t.model : undefined,
                updated_at: updatedAt || this.now(),
                created_at: createdAt || this.now(),
                turn_count: turns.length,
              },
              messages,
            };
          }
        } catch {
          // Fall back to rollout JSONL
        }
      }
    }

    // 2. Fallback: read from `~/.codex/sessions/**/*.jsonl`
    return readCodexRolloutThreadFromDisk(this.codexHomeDir, cleanId);
  }

  close(): void {
    this.closed = true;
    for (const ctx of [...this.activeTurnsByTurnId.values()]) {
      if (ctx.mode === 'exec_fallback') {
        ctx.interrupted = true;
        ctx.abortController?.abort();
      }
    }
    this.teardownProcess('runtime_closed');
    this.activeLanes.clear();
  }
}

function walkJsonlFiles(dir: string, out: Array<{ path: string; mtimeMs: number }>, maxDepth = 4): void {
  if (maxDepth < 0 || !existsSync(dir)) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name.startsWith('.')) continue;
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (st.isDirectory()) {
        walkJsonlFiles(full, out, maxDepth - 1);
      } else if (st.isFile() && name.endsWith('.jsonl')) {
        out.push({ path: full, mtimeMs: st.mtimeMs });
      }
    } catch {
      // skip inaccessible file
    }
  }
}

export function scanCodexRolloutFiles(codexHomeDir: string, limit = 30): CodexThreadSummary[] {
  const sessionsDir = join(codexHomeDir, 'sessions');
  if (!existsSync(sessionsDir)) return [];
  const files: Array<{ path: string; mtimeMs: number }> = [];
  walkJsonlFiles(sessionsDir, files, 4);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const threads: CodexThreadSummary[] = [];
  for (const f of files.slice(0, limit * 2)) {
    if (threads.length >= limit) break;
    const parsed = parseCodexRolloutSummary(f.path, f.mtimeMs);
    if (parsed) threads.push(parsed);
  }
  return threads;
}

function parseCodexRolloutSummary(filePath: string, mtimeMs: number): CodexThreadSummary | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  const lines = raw.split(/\r?\n/).slice(0, 120);
  let threadId = '';
  let cwd = '';
  let branch: string | undefined;
  let model: string | undefined;
  let preview = '';
  let createdAt = Math.round(mtimeMs);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const payload =
      obj.payload && typeof obj.payload === 'object'
        ? (obj.payload as Record<string, unknown>)
        : obj;
    if (obj.type === 'session_meta' || typeof payload.id === 'string') {
      if (!threadId && typeof payload.id === 'string') threadId = payload.id.trim();
      if (!cwd && typeof payload.cwd === 'string') cwd = payload.cwd.trim();
      if (payload.git && typeof payload.git === 'object') {
        const g = payload.git as Record<string, unknown>;
        if (typeof g.branch === 'string' && g.branch.trim()) branch = g.branch.trim();
      }
      if (typeof payload.model === 'string') model = payload.model;
      if (typeof payload.timestamp === 'string') {
        const ts = Date.parse(payload.timestamp);
        if (!Number.isNaN(ts)) createdAt = ts;
      }
    }
    if (!preview) {
      const role = String(payload.role ?? obj.role ?? '');
      if (role === 'user' || obj.type === 'user_message') {
        if (typeof payload.text === 'string' && payload.text.trim()) {
          preview = payload.text.trim();
        } else if (typeof payload.message === 'string' && payload.message.trim()) {
          preview = payload.message.trim();
        } else if (Array.isArray(payload.content)) {
          const textPart = payload.content
            .map((c) =>
              c && typeof c === 'object' && typeof (c as Record<string, unknown>).text === 'string'
                ? String((c as Record<string, unknown>).text)
                : '',
            )
            .filter(Boolean)
            .join(' ')
            .trim();
          if (textPart) preview = textPart;
        }
      }
    }
  }

  if (!threadId) {
    const base = basename(filePath, '.jsonl');
    const uuidMatch = base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
    threadId = uuidMatch?.[1] ?? base;
  }

  return {
    thread_id: threadId,
    session_key: `codex:${threadId}`,
    title: preview ? preview.slice(0, 42) : `Codex · ${basename(cwd || threadId)}`,
    preview: preview.slice(0, 140) || `工作目录：${cwd || '未知'}`,
    cwd,
    branch,
    model,
    source: 'local_codex',
    updated_at: Math.round(mtimeMs),
    created_at: createdAt,
  };
}

export function readCodexRolloutThreadFromDisk(
  codexHomeDir: string,
  threadId: string,
): { thread: CodexThreadSummary | null; messages: SessionMessage[] } {
  const sessionsDir = join(codexHomeDir, 'sessions');
  if (!existsSync(sessionsDir)) return { thread: null, messages: [] };
  const files: Array<{ path: string; mtimeMs: number }> = [];
  walkJsonlFiles(sessionsDir, files, 4);

  let matchedFile: { path: string; mtimeMs: number } | null = null;
  for (const f of files) {
    if (f.path.includes(threadId)) {
      matchedFile = f;
      break;
    }
    const summary = parseCodexRolloutSummary(f.path, f.mtimeMs);
    if (summary?.thread_id === threadId) {
      matchedFile = f;
      break;
    }
  }
  if (!matchedFile) return { thread: null, messages: [] };

  const summary = parseCodexRolloutSummary(matchedFile.path, matchedFile.mtimeMs);
  const messages: SessionMessage[] = [];
  const sessionKey = `codex:${threadId}`;
  try {
    const raw = readFileSync(matchedFile.path, 'utf8');
    let idx = 0;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      const payload =
        obj.payload && typeof obj.payload === 'object'
          ? (obj.payload as Record<string, unknown>)
          : obj;
      const role = String(payload.role ?? obj.role ?? '');
      const tsStr = String(obj.timestamp ?? payload.timestamp ?? '');
      const ts = tsStr && !Number.isNaN(Date.parse(tsStr)) ? Date.parse(tsStr) : Math.round(matchedFile.mtimeMs);
      let text = '';
      if (typeof payload.text === 'string') text = payload.text.trim();
      else if (typeof payload.message === 'string') text = payload.message.trim();
      else if (Array.isArray(payload.content)) {
        text = payload.content
          .map((c) =>
            c && typeof c === 'object' && typeof (c as Record<string, unknown>).text === 'string'
              ? String((c as Record<string, unknown>).text)
              : '',
          )
          .filter(Boolean)
          .join('\n')
          .trim();
      }
      if (!text) continue;
      if (role === 'user' || obj.type === 'user_message') {
        messages.push({
          id: `codex_disk_${idx}`,
          session_key: sessionKey,
          ext_id: `disk_${idx++}`,
          role: 'codex_user',
          sender_name: '我',
          content: text,
          rich_meta: {},
          created_at: ts,
        });
      } else if (role === 'assistant' || obj.type === 'agent_message') {
        messages.push({
          id: `codex_disk_${idx}`,
          session_key: sessionKey,
          ext_id: `disk_${idx++}`,
          role: 'codex_twin',
          sender_name: 'Codex',
          content: text,
          rich_meta: {},
          created_at: ts,
        });
      }
    }
  } catch {
    // ignore read error
  }
  return { thread: summary, messages };
}
