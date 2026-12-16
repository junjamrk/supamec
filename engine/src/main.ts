import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AttentionEngine, type IntentKind } from './attention.js';
import { AutonomyEngine } from './autonomy.js';
import { EventBus } from './bus.js';
import { CardStore, computeFeishuRenderSignature } from './cards.js';
import {
  bindServiceMatch,
  expandHome,
  getDefaultStateDir,
  loadReposConfig,
  loadTriggersConfig,
  type ServiceMatchField,
} from './config.js';
import { SpyDb } from './db.js';
import { DelegationEngine, type ActOnMatterRequest } from './delegation.js';
import {
  ActionExecutor,
  findUnverifiedSharedRepoWorkspaces,
  type ExtendedContinuationHandler,
} from './execute.js';
import { PerceptionFunnel } from './funnel.js';
import { Gate, type BudgetLane } from './gate.js';
import {
  FixJobRunner,
  parseMeegoContextOutput,
  type FixJobOutcome,
  type FixJobPorts,
} from './jobs/fix.js';
import { MeetingJobRunner, MeetingRoomCoordinator, type MeetingJobPorts } from './jobs/meeting.js';
import { ReplyJobRunner } from './jobs/reply.js';
import { SpecJobRunner, type PinnedSpecTicket } from './jobs/spec.js';
import { StewardJobRunner } from './jobs/steward.js';
import { KnowledgeEngine } from './knowledge.js';
import {
  formatErrorMeta,
  installProcessErrorHooks,
  setGlobalLogger,
  SpyLogger,
} from './logger.js';
import { MemoryManager, type BootstrapReport } from './memory.js';
import {
  CodexAppServerCodingRuntime,
  LanguageModelHub,
  ProviderManager,
  RoleRouter,
  type CodexLaunchPlan,
} from './providers/index.js';
import { TwinV1Service } from './twin-v1/index.js';
import { FeishuNotifier, buildDeterministicInterruptUuid } from './notify.js';
import { EngineeringPulseService } from './pulse.js';
import { RepoRouter } from './router.js';
import { SentinelShimManager, TwinAgent } from './twin.js';
import { CodexAppServerRuntime } from './runner/app-server.js';
import {
  cleanupPollutedCodexSessions,
  ensureIsolatedCodexHome,
  type CodexCleanupReport,
} from './runner/codex-isolation.js';
import {
  CodexRunner,
  createDefaultCommandRunner,
  streamCodexResume,
} from './runner/codex.js';
import { GitWorktreeManager } from './runner/worktree.js';
import { ClockSensor, type ClockTickSummary } from './sensors/clock.js';
import {
  extractLarkItems,
  FeishuSensor,
  type IncomingReplyEvent,
  type ParsedMeegoPush,
  type ParsedSocAlert,
} from './sensors/feishu.js';
import { FeishuMirrorSync, feishuDisplayName } from './sensors/feishu-sync.js';
import {
  isNumericLarkId,
  LarkChatOpsSensor,
  type LarkChatOpsStatus,
} from './sensors/lark-chat-ops.js';
import {
  formatFeishuContentPreview,
  LarkWsSensor,
  type NormalizedMeetingEventIds,
} from './sensors/lark-ws.js';
import {
  createSpyServer,
  formatJobDisplayTitle,
  type SpyHttpServer,
  type SpyServerDeps,
} from './server.js';
import {
  loadVoiceConfig,
  probeVoiceEngineStatus,
  saveVoiceConfig,
} from './voice/asr-pipeline.js';
import { FeishuMinutesPipeline } from './voice/feishu-minutes.js';
import type {
  Card,
  CardChannel,
  ChoiceContinuationContext,
  CodexRunnerPort,
  CommandRunner,
  FreshnessProbe,
  JobOrigin,
  JobRecord,
  JobScenario,
  NotifierPort,
  RepairWorktreePort,
  ReposConfig,
  TriggersConfig,
  TwinChatMessage,
  WaitRecord,
  WorktreePort,
} from './types.js';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

function resolveRepoRoot(): string {
  for (const rel of ['..', join('..', '..'), join('..', '..', '..')]) {
    const candidate = resolve(MODULE_DIR, rel);
    if (existsSync(join(candidate, 'package.json'))) {
      return candidate;
    }
  }
  return resolve(MODULE_DIR, '..', '..');
}

function parseBindAddress(bind: string): { host: string; port: number } {
  const lastColon = bind.lastIndexOf(':');
  if (lastColon <= 0) {
    return { host: '127.0.0.1', port: 7788 };
  }
  const host = bind.slice(0, lastColon).trim() || '127.0.0.1';
  const port = Number(bind.slice(lastColon + 1).trim());
  return {
    host,
    port: Number.isFinite(port) && port >= 0 ? port : 7788,
  };
}

function mapIntentHint(hint: IncomingReplyEvent['intent_hint']): IntentKind {
  switch (hint) {
    case 'chatter':
      return 'chatter';
    case 'fyi':
      return 'inform';
    case 'decision':
      return 'decision';
    case 'question':
    case 'ambiguous':
    default:
      return 'question';
  }
}

/**
 * R3-03 & R4-04: Node-owned OS-kernel `fcntl.flock(LOCK_EX | LOCK_NB)` on a stable, NEVER-unlinked
 * `<stateDir>/engine.lock` open file description!
 * - Node opens `lockFd` itself and passes it as fd 3 to a short-lived bounded `spawnSync('python3', ..., timeout: 5000)`.
 * - The helper applies `flock(3, LOCK_EX | LOCK_NB)`, writes parent PID to fd 3, and exits immediately.
 * - Because BSD/macOS `flock(2)` locks belong to the kernel open file description, the lock stays held
 *   by Node's `lockFd` AFTER the helper exits (helper death can NEVER drop the lock while Node serves!),
 *   drops immediately on `closeSync(lockFd)` or Node `SIGKILL`, and has zero FIFO hang risk!
 */
const SHORT_FLOCK_SCRIPT = `
import fcntl, os, sys
try:
    fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(2)
os.ftruncate(3, 0)
os.lseek(3, 0, os.SEEK_SET)
os.write(3, f"{os.getppid()}\\n".encode("utf-8"))
sys.exit(0)
`;

interface KernelFlockHandle {
  lockPath: string;
  fd: number;
  releaseSync(): void;
}

function acquireKernelFlock(lockPath: string): KernelFlockHandle {
  mkdirSync(dirname(lockPath), { recursive: true });
  const lockFd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_RDWR, 0o600);
  const res = spawnSync('python3', ['-c', SHORT_FLOCK_SCRIPT], {
    stdio: ['ignore', 'pipe', 'pipe', lockFd],
    timeout: 5_000,
    encoding: 'utf8',
  });

  if (res.status === 2) {
    try {
      closeSync(lockFd);
    } catch {
      // ignore
    }
    throw new Error(`SupaMec engine runtime lock already held (${lockPath})`);
  }

  if (res.error || res.signal || res.status !== 0) {
    try {
      closeSync(lockFd);
    } catch {
      // ignore
    }
    const detail = res.error
      ? res.error.message
      : res.signal
        ? `signal=${res.signal}`
        : `status=${String(res.status)} stderr=${(res.stderr ?? '').trim()}`;
    throw new Error(`Failed to acquire SupaMec kernel flock (${lockPath}): ${detail}`);
  }

  let closed = false;
  return {
    lockPath,
    fd: lockFd,
    releaseSync(): void {
      if (closed) return;
      closed = true;
      try {
        closeSync(lockFd);
      } catch {
        // ignore
      }
    },
  };
}

type PendingJobWork =
  | {
      kind: 's1_reply';
      msg: IncomingReplyEvent;
      channel: CardChannel;
      why: string;
      wouldInterrupt: boolean;
      calibrationPending: boolean;
    }
  | {
      kind: 's2_soc';
      fp: string;
      episodeGen: number;
      mergedHits: number;
      alert: ParsedSocAlert;
    }
  | {
      kind: 's2_soc_recovered';
      fp: string;
      mergedHits: number;
      alert: ParsedSocAlert;
      recoveryGen?: number;
      recoveredAt?: number;
    }
  | {
      kind: 's3_meego';
      push: ParsedMeegoPush;
      channel: CardChannel;
      preferredServiceId?: string;
      resumeAnswer?: string;
      existingThread?: string | null;
    }
  | {
      kind: 'wait_reply';
      wait: WaitRecord;
      replyText: string;
      replyMsgId: string;
      replyCreateTime?: number;
      latestReplyMsgId?: string;
      latestReplyCreateTime?: number;
      replyRev?: number;
    }
  | {
      kind: 'star_handoff';
      title: string;
      description: string;
      rawMessageId: string;
      sourceUrl?: string;
    }
  | {
      kind: 'repo_bound';
      resume: { job_id: string; scenario: JobScenario; payload: Record<string, unknown> };
      serviceId: string;
    };

export interface CreateSpyRuntimeOptions {
  stateDir?: string;
  dbPath?: string;
  reposConfigPath?: string;
  triggersConfigPath?: string;
  webDir?: string;
  vendorDir?: string;
  meegoMutateScriptPath?: string;
  promptsDir?: string;
  schemasDir?: string;
  selfUserId?: string;
  feishuAppId?: string;
  feishuAppSecret?: string;
  feishuUserOpenId?: string;
  repos?: ReposConfig;
  triggers?: TriggersConfig;
  commandRunner?: CommandRunner;
  codexRunner?: CodexRunnerPort;
  notifier?: NotifierPort;
  worktree?: RepairWorktreePort;
  freshness?: FreshnessProbe;
  spawnEar?: MeetingJobPorts['spawnEar'];
  earStopTimeoutMs?: number;
  scanRoots?: string[];
  acquireLock?: boolean;
  unifiedCognition?: boolean;
  preferAppServer?: boolean;
  codexHomeDir?: string;
  browserHistorySources?: Array<{ path: string; browser: 'chrome' | 'arc' | 'edge' | 'custom' }>;
  countdownTickMs?: number;
  burstWindowMs?: number;
  useCodexKnowledgeSkill?: boolean;
  avatarFetcher?: SpyServerDeps['avatarFetcher'];
  now?: () => number;
  heartbeatMs?: number;
  waitRetryBackoffMs?: number;
}

export interface RuntimeTickResult {
  feishu: { chatsChecked: number; messagesProcessed: number; triaged: number } | null;
  feishuError?: string;
  claimedSocFps: string[];
  clock: ClockTickSummary | null;
  clockError?: string;
}

export interface SpyRuntime {
  logger: SpyLogger;
  providerManager: ProviderManager;
  db: SpyDb;
  bus: EventBus;
  repos: ReposConfig;
  triggers: TriggersConfig;
  gate: Gate;
  attention: AttentionEngine;
  router: RepoRouter;
  cards: CardStore;
  notifier: NotifierPort;
  commandRunner: CommandRunner;
  codex: CodexRunnerPort;
  appServer: CodexAppServerRuntime;
  delegation: DelegationEngine;
  autonomy: AutonomyEngine;
  funnel: PerceptionFunnel;
  knowledge: KnowledgeEngine;
  pulse: EngineeringPulseService;
  feishuMirror: FeishuMirrorSync;
  meetingRoom: MeetingRoomCoordinator;
  worktree: WorktreePort;
  executor: ActionExecutor;
  replyRunner: ReplyJobRunner;
  fixRunner: FixJobRunner;
  specRunner: SpecJobRunner;
  stewardRunner: StewardJobRunner;
  meetingRunner: MeetingJobRunner;
  memory: MemoryManager;
  twin: TwinAgent;
  twinV1: TwinV1Service;
  feishuSensor: FeishuSensor;
  larkWsSensor: LarkWsSensor;
  larkChatOps: LarkChatOpsSensor;
  feishuMinutes: FeishuMinutesPipeline;
  clockSensor: ClockSensor;
  httpServer: SpyHttpServer;
  recoveredOrphanFps: string[];
  resumedQueuedJobIds: string[];
  cancelledStalePendingDecisions: number;
  reconciledPendingDigests: { completed: string[]; resetToFailed: string[] };
  bootstrap(opts?: { force?: boolean; discoverCli?: boolean }): Promise<BootstrapReport>;
  tick(): Promise<RuntimeTickResult>;
  flushPending(): Promise<void>;
  start(listenOpts?: {
    host?: string;
    port?: number;
    startWs?: boolean;
    startTimer?: boolean;
    bootstrap?: boolean;
  }): Promise<{
    host: string;
    port: number;
    url: string;
    wsStarted: boolean;
  }>;
  stop(): Promise<void>;
}

interface QueuedWorkItem {
  id: string;
  lane: BudgetLane;
  scenario: JobScenario;
  threadKey: string;
  fp?: string;
  episodeGen?: number;
  run: () => Promise<void>;
}

export function createSpyRuntime(options: CreateSpyRuntimeOptions = {}): SpyRuntime {
  const repoRoot = resolveRepoRoot();
  const stateDir = expandHome(options.stateDir ?? getDefaultStateDir());
  const dbPath = options.dbPath ?? join(stateDir, 'spy.db');
  const reposConfigPath = options.reposConfigPath ?? join(stateDir, 'repos.yaml');
  const triggersConfigPath = options.triggersConfigPath ?? join(stateDir, 'triggers.yaml');
  const webDir = options.webDir ?? join(repoRoot, 'web');
  const vendorDir = options.vendorDir ?? join(repoRoot, 'vendor', 'integrations');
  const meegoMutateScriptPath =
    options.meegoMutateScriptPath ?? join(repoRoot, 'engine', 'scripts', 'meego_mutate.py');
  const promptsDir = options.promptsDir ?? join(repoRoot, 'engine', 'prompts');
  const schemasDir = options.schemasDir ?? join(repoRoot, 'engine', 'schemas');
  const now = options.now ?? (() => Date.now());
  const waitRetryBackoffMs = Math.max(0, options.waitRetryBackoffMs ?? 30_000);

  const useExclusiveLock = options.acquireLock ?? dbPath !== ':memory:';
  const lockPath = join(stateDir, 'engine.lock');

  if (dbPath !== ':memory:') {
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(stateDir, 'logs'), { recursive: true });
    mkdirSync(join(stateDir, 'ctx'), { recursive: true });
    mkdirSync(join(stateDir, 'memory'), { recursive: true });
    mkdirSync(join(stateDir, 'meetings'), { recursive: true });
  }

  const logger = new SpyLogger(join(stateDir, 'logs'), {
    mirrorToConsole: isDirectEntrypoint,
  });
  setGlobalLogger(logger);
  logger.info('engine', 'Creating SpyRuntime', {
    pid: process.pid,
    node: process.version,
    stateDir,
    dbPath,
  });

  // R3-03 & R4-04: Acquire Node-owned OS-kernel flock BEFORE opening DB or running orphan recovery!
  // Wrap ALL post-lock initialization in try/catch so ANY construction failure immediately releases `lockFd`!
  const flockHandle = useExclusiveLock ? acquireKernelFlock(lockPath) : null;
  let openedDb: SpyDb | null = null;
  try {
  let repos = options.repos ?? loadReposConfig(reposConfigPath);
  const triggers = options.triggers ?? loadTriggersConfig(triggersConfigPath);
  const db = new SpyDb(dbPath, { socConfig: triggers.soc });
  openedDb = db;
  // R3-12: NEVER default selfUserId to bogus `'ou_self'`! Leave empty when unconfigured so freshness
  // checks return `unavailable` and suppress automatic replies until real identity is configured!
  const selfUserId = (
    options.selfUserId ??
    triggers.feishu.self_user_id ??
    process.env.FEISHU_SELF_USER_ID ??
    process.env.FEISHU_USER_OPEN_ID ??
    ''
  ).trim();

  const bus = new EventBus();
  const gate = new Gate(db, triggers, now);
  const attention = new AttentionEngine(db, triggers, now);
  const router = new RepoRouter(repos);
  const commandRunner = options.commandRunner ?? createDefaultCommandRunner();
  // v5: Isolate ALL internal `supamec` Codex executions into `<stateDir>/codex-home`
  // (symlinking only `auth.json` + `config.toml` from `~/.codex`) so we NEVER pollute
  // the user's real `~/.codex/sessions/` or Codex App sidebar!
  const isolatedCodexHomeDir = options.codexHomeDir
    ? expandHome(options.codexHomeDir)
    : ensureIsolatedCodexHome({ stateDir }).codexHomeDir;

  const providerManager = new ProviderManager({
    stateDir,
    codexHomeDir: isolatedCodexHomeDir,
    defaultModel: triggers.codex?.model,
    autoPreferRunningLocalGateway: isDirectEntrypoint,
    onLog: (level, msg, meta) => {
      logger.log(level, 'provider', msg, meta);
    },
  });

  const codex: CodexRunnerPort =
    options.codexRunner ??
    new CodexRunner({
      defaultModel: triggers.codex?.model,
      skillsDir: triggers.codex?.skills_dir,
      defaultStallTimeoutMs: repos.defaults.stall_timeout_s * 1000,
      codexHomeDir: isolatedCodexHomeDir,
      defaultEphemeral: true,
      beforeRetryAttempt: () =>
        db.transaction(() => {
          const ts = now();
          const used = db.countCodexRunsToday(ts);
          const cap = triggers.budget.codex_runs_per_day;
          if (used + scheduledBudgetedJobIds.size >= cap) {
            return { allowed: false, error: `daily_codex_cap_reached:${used}/${cap}` };
          }
          gate.consumeCodexRun('codex_retry', ts);
          return { allowed: true };
        }),
    });
  const worktree: RepairWorktreePort = options.worktree ?? new GitWorktreeManager(commandRunner);
  const publicBaseUrl = triggers.server.public_base_url ?? `http://${triggers.server.bind}`;
  const notifier =
    options.notifier ??
    new FeishuNotifier({
      appId: options.feishuAppId ?? process.env.FEISHU_APP_ID,
      appSecret: options.feishuAppSecret ?? process.env.FEISHU_APP_SECRET,
      userOpenId: options.feishuUserOpenId ?? process.env.FEISHU_USER_OPEN_ID,
      publicBaseUrl,
    });

  const cards = new CardStore(db, bus, { notifier, triggers, now });

  // Startup recovery under exclusive kernel flock (R3-03, R3-07, R3-26):
  // 1. Cancel prior-process stale `pending` ledger reservations (preserving `executing` uncertainty separately!)
  const cancelledStalePendingDecisions = db.cancelStalePendingDecisions('runtime_restart_stale_pending');
  // 2. Reconcile orphaned `digest_state = 'pending'` meetings against persisted digest cards
  const reconciledPendingDigests = db.reconcileOrphanedPendingDigests();
  // 3. Recover orphaned `inflight_job` SOC fingerprint claims while PRESERVING valid queued cap-deferred
  //    `s2_soc` AND `repo_bound(s2_soc)` owners so restart never forfeits their `rowid` FIFO position (`41-P1-07`, `42-P1-06`)!
  const preservedSocOwnerIds = new Set<string>();
  for (const qj of db.listAllJobsByStates(['queued'])) {
    if (qj.scenario !== 's2_soc') continue;
    const pw = qj.result?.pending_work as PendingJobWork | undefined;
    if (pw?.kind === 's2_soc' && gate.verifyOwner(pw.fp, qj.id, pw.episodeGen)) {
      preservedSocOwnerIds.add(qj.id);
    } else if (pw?.kind === 'repo_bound' && pw.resume.scenario === 's2_soc') {
      const rawP = pw.resume.payload ?? {};
      const fp = String(rawP.fp ?? rawP.alert_fp ?? qj.fp ?? '');
      const rawGen = rawP.episode_gen ?? rawP.episodeGen;
      const expectedGen =
        typeof rawGen === 'number' && Number.isFinite(rawGen) && rawGen > 0 ? rawGen : undefined;
      if (fp && gate.verifyOwner(fp, qj.id, expectedGen)) {
        preservedSocOwnerIds.add(qj.id);
      }
    }
  }
  const recoveredOrphanFps = gate.recoverOrphanedClaims(preservedSocOwnerIds, now());

  const pendingAsync = new Set<Promise<unknown>>();
  const activeTickPromises = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    pendingAsync.add(p);
    p.finally(() => {
      pendingAsync.delete(p);
    }).catch(() => {});
    return p;
  };

  let stopping = false;
  let stopped = false;
  const laneQueues: Record<BudgetLane, QueuedWorkItem[]> = {
    reply: [],
    fix: [],
    grill: [],
  };
  const laneActiveCount: Record<BudgetLane, number> = {
    reply: 0,
    fix: 0,
    grill: 0,
  };
  const activeJobPromises = new Set<Promise<void>>();
  const scheduledJobIds = new Set<string>();
  const scheduledBudgetedJobIds = new Set<string>();
  const budgetReservationAlias = new Map<string, string>();
  const inFlightSpecJobIds = new Set<string>();

  const isAlertObjectP0 = (p: Record<string, unknown> | undefined | null): boolean => {
    if (!p) return false;
    if (p.is_p0 === true) return true;
    return gate.isP0Alert({
      rule_id: typeof p.rule_id === 'string' ? p.rule_id : undefined,
      rate_per_min: typeof p.rate_per_min === 'number' ? p.rate_per_min : undefined,
    });
  };

  const isSocFpEffectivelyP0 = (
    fp: string,
    fallbackAlert?: Record<string, unknown> | null,
  ): boolean => {
    if (isAlertObjectP0(fallbackAlert)) return true;
    const fpPayload = db.getFingerprint(fp)?.payload;
    if (isAlertObjectP0(fpPayload)) return true;
    const mem = pendingSocAlerts.get(fp);
    return isAlertObjectP0(mem as unknown as Record<string, unknown> | undefined);
  };

  const isDailyBudgetedWork = (work?: PendingJobWork): boolean => {
    if (!work) return false;
    if (work.kind === 's1_reply' || work.kind === 's3_meego' || work.kind === 'wait_reply') {
      return true;
    }
    if (work.kind === 's2_soc') {
      // R41 P0-09: Consult live authoritative fingerprint & pending escalation state so a queued non-P0 job
      // that escalated to P0 while scheduled NEVER gets trapped behind `codex_runs_per_day`!
      return !isSocFpEffectivelyP0(
        work.fp,
        work.alert as unknown as Record<string, unknown>,
      );
    }
    if (work.kind === 'repo_bound') {
      // R41 P1-05: Cover non-P0 `s2_soc` and `s3_meego` `repo_bound` continuations under `codex_runs_per_day`!
      if (work.resume.scenario === 's3_meego') {
        return true;
      }
      if (work.resume.scenario === 's2_soc') {
        const rawPayload = work.resume.payload ?? {};
        const fp = String(rawPayload.fp ?? rawPayload.alert_fp ?? '');
        const rawAlert =
          rawPayload.alert && typeof rawPayload.alert === 'object'
            ? (rawPayload.alert as Record<string, unknown>)
            : rawPayload;
        return !isSocFpEffectivelyP0(fp, rawAlert);
      }
    }
    return false;
  };

  const canReserveDailyCodexSlot = (ts: number = now()): boolean =>
    db.countCodexRunsToday(ts) + scheduledBudgetedJobIds.size <
    triggers.budget.codex_runs_per_day;

  const extractExpectedEpisodeGen = (payload: Record<string, unknown>): number | undefined => {
    const raw = payload.episode_gen ?? payload.episodeGen;
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined;
  };

  const drainLane = (lane: BudgetLane): void => {
    if (stopping) return;
    const cap = Math.max(1, triggers.budget.lanes[lane]);
    while (laneActiveCount[lane] < cap && laneQueues[lane].length > 0) {
      const item = laneQueues[lane].shift()!;
      laneActiveCount[lane] += 1;

      const execPromise = (async () => {
        try {
          await item.run();
        } catch (err) {
          const existingJob = db.getJob(item.id);
          if (existingJob && (existingJob.state === 'queued' || existingJob.state === 'running')) {
            db.mergeJobResult(
              item.id,
              { error: err instanceof Error ? err.message : String(err) },
              now(),
            );
            db.updateJob(item.id, {
              state: 'reported',
              heartbeat_at: now(),
            });
          }
          if (item.fp) {
            gate.releaseSingleFlight(item.fp, item.id, 0, now(), item.episodeGen);
          }
        } finally {
          scheduledJobIds.delete(item.id);
          const releasedUnusedBudgetSlot = scheduledBudgetedJobIds.delete(item.id);
          laneActiveCount[lane] = Math.max(0, laneActiveCount[lane] - 1);
          if (releasedUnusedBudgetSlot && !stopping) {
            drainDeferredBudgetedQueue(now());
          }
          drainLane(lane);
        }
      })();

      activeJobPromises.add(execPromise);
      execPromise.finally(() => {
        activeJobPromises.delete(execPromise);
      });
    }
  };

  const enqueueLaneWork = (item: QueuedWorkItem): 'running' | 'queued' | 'skipped' => {
    if (stopping) return 'skipped';
    if (scheduledJobIds.has(item.id)) return 'queued';
    scheduledJobIds.add(item.id);
    const cap = Math.max(1, triggers.budget.lanes[item.lane]);
    const willRunImmediately = laneActiveCount[item.lane] < cap && laneQueues[item.lane].length === 0;
    laneQueues[item.lane].push(item);
    drainLane(item.lane);
    return willRunImmediately ? 'running' : 'queued';
  };

  const pendingSocAlerts = new Map<string, ParsedSocAlert>();
  const recoveredAlertFps = new Set<string>();
  const remoteInterruptSent = new Set<string>();
  const interruptInitialAttemptSig = new Map<string, string>();
  const activeMeetingIds = new Set<string>();
  const inFlightMeetingDigests = new Set<string>();

  // Forward-declared references so circular callbacks bind cleanly
  let specRunner!: SpecJobRunner;
  let fixRunner!: FixJobRunner;
  let replyRunner!: ReplyJobRunner;
  let meetingRunner!: MeetingJobRunner;
  let feishuSensor!: FeishuSensor;
  let executor!: ActionExecutor;
  let httpServer!: SpyHttpServer;
  let meetingRoom!: MeetingRoomCoordinator;
  let memory!: MemoryManager;
  let wsNotifier!: NotifierPort;
  let syncSensorTiersFromMemory: () => void = () => {};
  let notifyJobMilestone: (
    jobId: string,
    phase: 'started' | 'needs_input' | 'completed' | 'failed',
    summaryLine: string,
    card?: Card,
  ) => Promise<void> = async () => {};
  let emitS3MeegoMilestone: (
    jobId: string,
    meegoRes: Awaited<ReturnType<FixJobRunner['runMeegoBug']>>,
  ) => Promise<void> = async () => {};

  // P1-07 & R3-18: Shared Meego context decoder (`parseMeegoContextOutput`)
  const fetchMeegoStatusImpl = async (
    url: string,
    expectedAssignee?: string,
  ): Promise<{
    status: string;
    closed?: boolean;
    assigneeChanged?: boolean;
    unavailable?: boolean;
    reason?: string;
  } | null> => {
    if (options.freshness?.getMeegoStatus) {
      return options.freshness.getMeegoStatus(url, expectedAssignee);
    }
    const script = join(vendorDir, 'meego', 'fetch_meego_context.py');
    if (!existsSync(script)) {
      return { status: 'unknown', unavailable: true, reason: 'fetch_meego_context.py not found' };
    }
    const args = [script, '--url', url];
    if (triggers.meego.user_key) {
      args.push('--user-key', triggers.meego.user_key);
    }
    if (triggers.meego.requester_email) {
      args.push('--requester-email', triggers.meego.requester_email);
    }
    if (triggers.meego.allow_local_caller === true) {
      args.push('--allow-local-caller');
    }
    let res;
    try {
      res = await commandRunner.run('python3', args, { timeoutMs: 20_000 });
    } catch (err) {
      return {
        status: 'unknown',
        unavailable: true,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
    if (res.timedOut || res.code !== 0) {
      return {
        status: 'unknown',
        unavailable: true,
        reason: res.timedOut
          ? 'meego_fetch_timeout'
          : (res.stderr || res.stdout).trim().slice(0, 200) || `exit_${res.code}`,
      };
    }

    const ctx = parseMeegoContextOutput(res.stdout);
    if (!ctx.ok || ctx.unavailable) {
      return {
        status: 'unknown',
        unavailable: true,
        reason: ctx.reason ?? 'meego_openapi_error',
      };
    }
    // R4-15: Enforce the exact same authoritative assignee-conflict decision as admission/reconciliation!
    if ((ctx as { assignee_conflict?: boolean }).assignee_conflict === true) {
      return {
        status: ctx.status ?? 'unknown',
        unavailable: true,
        reason: 'Meego 负责人与当前开发节点存在冲突，无法核验新鲜度',
      };
    }
    if (!ctx.status || !ctx.status.trim()) {
      return {
        status: 'unknown',
        unavailable: true,
        reason: 'missing_meego_status',
      };
    }

    const expectedCandidates = new Set<string>();
    const pushExpected = (raw?: string) => {
      if (!raw || !raw.trim()) return;
      const norm = raw.trim().toLowerCase();
      expectedCandidates.add(norm);
      if (norm.includes('@')) expectedCandidates.add(norm.split('@')[0]!);
    };
    if (expectedAssignee) {
      pushExpected(expectedAssignee);
    } else if (triggers.meego.only_assigned_to_me) {
      pushExpected(triggers.meego.user_key);
      pushExpected(triggers.meego.requester_email);
      pushExpected(triggers.feishu.self_user_id);
      if (selfUserId) pushExpected(selfUserId);
    }

    let assigneeChanged = false;
    if (expectedCandidates.size > 0) {
      const owners = new Set<string>();
      if (ctx.assignee && ctx.assignee.trim()) owners.add(ctx.assignee.trim().toLowerCase());
      for (const a of ctx.assignees ?? []) {
        if (a.trim()) owners.add(a.trim().toLowerCase());
      }
      if (owners.size === 0) {
        return {
          status: ctx.status,
          unavailable: true,
          reason: 'missing_meego_assignee',
        };
      }
      let matched = false;
      for (const owner of owners) {
        if (expectedCandidates.has(owner)) {
          matched = true;
          break;
        }
      }
      if (!matched) {
        assigneeChanged = true;
      }
    }

    return {
      status: ctx.status,
      closed: Boolean(ctx.closed),
      assigneeChanged,
    };
  };

  let larkChatOps!: LarkChatOpsSensor;

  const freshnessProbe: FreshnessProbe = {
    hasHumanReply: async (chatId, afterMsgId) => {
      if (options.freshness?.hasHumanReply) {
        return options.freshness.hasHumanReply(chatId, afterMsgId);
      }
      if (larkChatOps?.isReady() && (isNumericLarkId(chatId) || larkChatOps.resolveNumericChatId(chatId))) {
        const fastCheck = await larkChatOps.hasHumanReply(chatId, afterMsgId);
        if (fastCheck.status === 'stale' || fastCheck.status === 'fresh') {
          return fastCheck;
        }
      }
      return feishuSensor.hasHumanReply(chatId, afterMsgId);
    },
    getMeegoStatus: (url, expectedAssignee) => fetchMeegoStatusImpl(url, expectedAssignee),
  };

  const hasFreshInMeetingEvidence = (
    userState: { in_meeting: boolean; in_meeting_at?: number },
    tsNow: number,
  ): boolean => {
    if (userState.in_meeting !== true) return false;
    const inMeetingAt = userState.in_meeting_at;
    if (typeof inMeetingAt !== 'number' || !Number.isFinite(inMeetingAt) || inMeetingAt <= 0) {
      return false;
    }
    const staleMs = Math.max(1, triggers.delivery.mac_heartbeat_stale_s ?? 20) * 1000;
    const age = tsNow - inMeetingAt;
    return age >= 0 && age <= staleMs;
  };

  const maybeStartPendingMeetingCapture = (ts: number): boolean => {
    const pending = db.findPendingMeetingForCapture(ts);
    if (!pending) return false;
    // NEVER restart ear capture when user explicitly paused this meeting!
    if (meetingRoom?.isMeetingPaused(pending.id)) {
      return true;
    }
    if (meetingRunner.isEarRunning(pending.id)) {
      activeMeetingIds.add(pending.id);
      meetingRoom?.attachLiveMeeting(pending);
      return true;
    }
    const launched = meetingRunner.startEarCapture(pending.id, {
      startedAt: ts,
      meetingDir: pending.dir,
    });
    if (launched.started) {
      activeMeetingIds.add(pending.id);
      meetingRoom?.attachLiveMeeting(pending);
    }
    return launched.started;
  };

  /**
   * P1-13, P1-14, R2-05, R3-26 & R3-30:
   * - Resolves canonical meeting ID via SQLite aliases
   * - Awaits graceful `stopEar()` child exit BEFORE reading transcripts
   * - Routes ended state through unified `httpServer.reportEarStatus`
   * - Claims digest atomically in SQLite (`digest_state: idle|failed -> pending`)
   * - Marks `'completed'` ONLY when `generatePostMeetingDigest` returns `{ ok: true, digestSuccess: true }`;
   *   otherwise marks `'failed'` so retry works cleanly!
   */
  const handleMeetingEndedIdempotent = async (
    rawMeetingId: string,
    links?: NormalizedMeetingEventIds,
  ): Promise<boolean> => {
    const aliasMatch =
      db.findMeetingByAlias(rawMeetingId) ??
      (links?.vcMeetingId ? db.findMeetingByAlias(links.vcMeetingId) : null) ??
      (links?.calEventId ? db.findMeetingByAlias(links.calEventId) : null) ??
      (links?.minuteToken ? db.findMeetingByAlias(links.minuteToken) : null);

    const canonicalId = meetingRunner.linkMeetingIds(aliasMatch?.id ?? rawMeetingId, {
      vcMeetingId: links?.vcMeetingId,
      calEventId: links?.calEventId,
      minuteToken: links?.minuteToken,
      chatId: links?.chatId,
    });

    activeMeetingIds.delete(canonicalId);
    activeMeetingIds.delete(rawMeetingId);

    // R4-18: Check typed stopEar outcome; if reap timed out (`!stopped`), persist `partial_capture = true`
    // and leave `digest_state = 'pending'` (retryable!) WITHOUT generating digest on unconfirmed child exit!
    const stopRes = (await meetingRunner.stopEar(canonicalId)) as
      | boolean
      | { stopped: boolean; partialCapture: boolean; timedOut: boolean; reason?: string };
    const stoppedOk = typeof stopRes === 'boolean' ? stopRes : stopRes.stopped;
    const partialCapture = typeof stopRes === 'boolean' ? false : Boolean(stopRes.partialCapture);

    if (partialCapture) {
      db.setMeetingPartialCapture(canonicalId, true);
    }
    if (!stoppedOk) {
      db.endMeeting(canonicalId, now());
      db.setMeetingPartialCapture(canonicalId, true);
      db.claimMeetingDigest(canonicalId, now(), { allowReclaimPending: !inFlightMeetingDigests.has(canonicalId) });
      if (httpServer) {
        httpServer.reportEarStatus({
          meeting_id: canonicalId,
          ok: false,
          alert: `spy-ear 退出确认超时（${typeof stopRes === 'object' && stopRes.reason ? stopRes.reason : 'ear_reap_timeout'}），等待进程退出后重试纪要`,
          ended: false,
          updated_at: now(),
        });
      }
      return false;
    }

    db.endMeeting(canonicalId, now());
    if (httpServer) {
      httpServer.reportEarStatus({
        meeting_id: canonicalId,
        ok: true,
        ended: true,
        updated_at: now(),
      });
    }

    if (inFlightMeetingDigests.has(canonicalId)) {
      return false;
    }
    const claimed = db.claimMeetingDigest(canonicalId, now(), { allowReclaimPending: true });
    if (!claimed) {
      return false;
    }

    inFlightMeetingDigests.add(canonicalId);
    try {
      const digestRes = await meetingRunner.generatePostMeetingDigest(canonicalId, {
        vcMeetingId: links?.vcMeetingId,
        calEventId: links?.calEventId,
        chatId: links?.chatId,
        minutesToken: links?.minuteToken,
      });
      // R3-26: ONLY transition to `'completed'` when Codex digest ACTUALLY succeeded!
      const succeeded =
        digestRes !== null &&
        digestRes !== undefined &&
        (digestRes as { ok?: boolean }).ok !== false &&
        (digestRes as { digestSuccess?: boolean }).digestSuccess !== false;
      if (!succeeded) {
        db.setMeetingDigestState(canonicalId, 'failed');
        throw new Error(
          (digestRes as { error?: string })?.error ?? 'meeting_digest_generation_failed',
        );
      }
      db.setMeetingDigestState(canonicalId, 'completed');
      if (meetingRoom && digestRes?.digest) {
        await meetingRoom.syncMeetingCloseout(canonicalId, digestRes.digest, {
          chatId: links?.chatId,
        });
      }
      return true;
    } catch (err) {
      db.setMeetingDigestState(canonicalId, 'failed');
      throw err;
    } finally {
      inFlightMeetingDigests.delete(canonicalId);
    }
  };

  const runClaimedSocAlert = async (
    fp: string,
    jobId: string,
    episodeGen: number,
    mergedHits: number,
    persistedPayload?: Record<string, unknown> | null,
    preferredServiceId?: string,
  ): Promise<FixJobOutcome | null> => {
    if (!gate.verifyOwner(fp, jobId, episodeGen)) {
      return null;
    }

    const fpRec = db.getFingerprint(fp);
    if (fpRec?.recovered_at !== null && fpRec?.recovered_at !== undefined) {
      gate.releaseSingleFlight(fp, jobId, 0, now(), episodeGen);
      return null;
    }

    // R33 P0-3: Authoritative SQLite payload takes precedence over any out-of-order in-memory cache entry,
    // while preserving peak P0 / rate_per_min within the active episode!
    const dbAlert =
      fpRec?.payload && typeof fpRec.payload.rule_id === 'string'
        ? (fpRec.payload as unknown as ParsedSocAlert)
        : undefined;
    const jobAlert =
      persistedPayload && typeof persistedPayload.rule_id === 'string'
        ? (persistedPayload as unknown as ParsedSocAlert)
        : undefined;
    const memAlert = pendingSocAlerts.get(fp);
    const candidates = [dbAlert, jobAlert, memAlert].filter(
      (a): a is ParsedSocAlert => a !== undefined,
    );
    if (candidates.length === 0) {
      gate.releaseSingleFlight(fp, jobId, 0, now(), episodeGen);
      return null;
    }
    const alert = candidates.reduce((best, cur) => {
      const base = cur.received_at > best.received_at ? cur : best;
      const maxRate =
        best.rate_per_min !== null && cur.rate_per_min !== null
          ? Math.max(best.rate_per_min, cur.rate_per_min)
          : (best.rate_per_min ?? cur.rate_per_min);
      return {
        ...base,
        is_p0: Boolean(best.is_p0 || cur.is_p0),
        rate_per_min: maxRate,
      };
    });

    const isP0 =
      alert.is_p0 ||
      gate.isP0Alert({ rule_id: alert.rule_id, rate_per_min: alert.rate_per_min ?? undefined });
    const decision = attention.evaluate({
      intent: 'decision',
      isP0,
      policyKey: `soc_rules:${alert.rule_id}`,
      now: now(),
    });

    const maxAttempts = Math.min(2, Math.max(1, repos.defaults.max_fix_rounds || 2));
    const persistedAttempts = db.getFixAttempts(`soc:${fp}:g${episodeGen}`);
    if (persistedAttempts >= maxAttempts) {
      const reportCard = cards.upsertIfFingerprintOwned(
        {
          thread_key: `soc:${fp}`,
          job_id: jobId,
          type: 'report',
          channel: decision.channel,
          lines: [
            `🧾 【SOC·${alert.rule_id}】重启恢复后修复轮次已达上限（${persistedAttempts}/${maxAttempts}）`,
            `证据：崩溃前已消耗 ${persistedAttempts} 轮绿色修复预算，拒绝重置轮次`,
            '已做：保留现场 worktree 与单测证据，停止自动重试',
            '最小诉求：请接手终端排查或人工介入',
            '因为：修复轮次硬上限 <= 2（跨崩溃持久化）',
          ],
          buttons: [
            { id: 'handoff', label: '我来', primary: true, action: 'handoff_terminal' },
            { id: 'close', label: '关闭', action: 'dismiss' },
          ],
          detail: {
            scenario: 's2_soc',
            alert_fp: fp,
            episode_gen: episodeGen,
            evidence: [`persisted_fix_attempts=${persistedAttempts}/${maxAttempts}`],
            freshness: { alert_fp: fp, episode_gen: episodeGen },
          },
        },
        { fp, jobId, episodeGen },
      );
      if (!reportCard) {
        return { status: 'superseded', job_id: jobId, thread_key: `soc:${fp}` };
      }
      db.updateJob(jobId, { state: 'reported', heartbeat_at: now() });
      gate.completeFingerprint(fp, jobId, now(), episodeGen);
      return {
        status: 'report',
        job_id: jobId,
        thread_key: `soc:${fp}`,
        card: reportCard,
        roundsUsed: persistedAttempts,
        failureReason: `persisted fix attempts exhausted (${persistedAttempts}/${maxAttempts})`,
      };
    }

    attention.recordChannelEvent(decision.channel, { isP0, now: now() });

    try {
      const outcome = await fixRunner.runSocAlert(alert, {
        fp,
        jobId,
        episodeGen,
        mergedHits,
        channel: decision.channel,
        preferredServiceId,
      });
      if (outcome.status === 'superseded') {
        return outcome;
      }
      if (outcome.status === 'unmatched_repo') {
        gate.releaseSingleFlight(fp, jobId, 0, now(), episodeGen);
      } else {
        gate.completeFingerprint(fp, jobId, now(), episodeGen);
      }
      return outcome;
    } catch (err) {
      gate.releaseSingleFlight(fp, jobId, 0, now(), episodeGen);
      throw err;
    }
  };

  // R5/R6/R8 S5 single-owner guard: distinguishes genuinely active/completed implementation
  // from a stranded `awaiting_decision` + `spec_review` bind card carrying stale `implementation_owner`!
  const isParentSpecActivelyImplementing = (
    specJobId: string,
    resumedSet?: ReadonlySet<string>,
  ): boolean => {
    if (inFlightSpecJobIds.has(specJobId) || resumedSet?.has(specJobId)) {
      return true;
    }
    const parentJob = db.getJob(specJobId);
    if (!parentJob) return false;
    const parentStage = (parentJob.result?.spec_session as { stage?: string } | undefined)?.stage;
    const parentImplOwner =
      typeof parentJob.result?.implementation_owner === 'string'
        ? parentJob.result.implementation_owner
        : undefined;

    if (
      parentJob.state === 'awaiting_decision' &&
      parentStage === 'spec_review' &&
      parentImplOwner === specJobId
    ) {
      db.mergeJobResult(
        specJobId,
        { implementation_owner: null, checkpoint: 'reconciled_stale_impl_owner' },
        now(),
      );
      return false;
    }

    return (
      parentStage === 'implementing' ||
      parentStage === 'pr_ready' ||
      parentJob.state === 'done' ||
      (parentImplOwner === specJobId &&
        (parentJob.state === 'running' || parentJob.state === 'queued'))
    );
  };

  // Explicit status mapper for S3 Meego continuation outcomes (R3-17)
  const mapS3ContinuationOutcome = (
    res: FixJobOutcome,
  ): { ok: boolean; outcome: 'ok' | 'failed'; error?: string; card?: FixJobOutcome['card'] } => {
    switch (res.status) {
      case 'ready':
      case 'choose':
      case 'ask':
        return { ok: true, outcome: 'ok', card: res.card };
      case 'report':
      case 'unmatched_repo':
      case 'skipped_human_activity':
      case 'skipped_not_assigned':
      case 'recovered_downgraded':
      case 'superseded':
      default:
        return {
          ok: false,
          outcome: 'failed',
          error: res.failureReason ?? `s3_continuation_${res.status}`,
          card: res.card,
        };
    }
  };

  // R3-16, R3-17 & R4-13: Executes ONE wait-reply model turn with atomic revision-gated publication
  // so a superseded Turn 1 NEVER publishes an actionable draft after Reply #2 has merged!
  const executeWaitReplyTurn = async (
    wait: WaitRecord,
    replyText: string,
    replyMsgId: string,
    opts?: { continuationJobId?: string; snapshotRev?: number; replyCreateTime?: number },
  ): Promise<'ok' | 'superseded'> => {
    const job = db.getJob(wait.job_id);
    const contJob = opts?.continuationJobId ? db.getJob(opts.continuationJobId) : null;
    const threadCard = job ? cards.get(job.thread_key) : null;
    const ownedCard =
      (threadCard && threadCard.job_id === wait.job_id ? threadCard : null) ??
      cards.list().find((c) => c.job_id === wait.job_id) ??
      null;
    // R42 P1-07: If another newer job (`jobB`) already replaced `job.thread_key`, NEVER pass `jobB`'s card
    // (or `jobB.codex_thread`!) into `wait.job_id`'s continuation! Synthesize an owner-isolated card snapshot
    // carrying ONLY `wait.job_id`'s own `codex_thread` (`job?.codex_thread ?? contJob?.codex_thread`).
    const card: Card | null =
      ownedCard ??
      (job || threadCard
        ? {
            thread_key: job?.thread_key ?? threadCard!.thread_key,
            job_id: wait.job_id,
            type: 'ready',
            channel: threadCard?.channel === 'interrupt' ? 'decide' : (threadCard?.channel ?? 'decide'),
            lines: threadCard?.lines ?? [wait.chat_id],
            buttons: [],
            links: {},
            codex_thread: job?.codex_thread ?? contJob?.codex_thread ?? null,
            payload_sha: '',
            state: 'collapsed',
            feishu_msg_id: null,
            grant_offer: false,
            detail: {
              scenario: job?.scenario ?? 's1_reply',
              chat_id: wait.chat_id,
              sender_id: wait.target_user ?? undefined,
              ...(job?.scenario === 's3_meego' && threadCard?.detail.meego_url
                ? { meego_url: threadCard.detail.meego_url, meego_id: threadCard.detail.meego_id }
                : {}),
            },
            updated_at: now(),
          }
        : null);
    if (!card) {
      throw new Error(`No card found for wait job "${wait.job_id}"`);
    }

    const revisionOpts =
      opts?.continuationJobId !== undefined && opts?.snapshotRev !== undefined
        ? {
            isRevisionCurrent: (): boolean => {
              const latest = db.getJob(opts.continuationJobId!);
              const latestWork = latest?.result?.pending_work as
                | { kind?: string; replyRev?: number }
                | undefined;
              const latestRev =
                latestWork?.kind === 'wait_reply' &&
                typeof latestWork.replyRev === 'number' &&
                Number.isFinite(latestWork.replyRev)
                  ? latestWork.replyRev
                  : 1;
              return latestRev === opts.snapshotRev;
            },
            runAtomicPublish: <T>(fn: () => T): T => db.transaction(fn),
            replyCreateTime: opts.replyCreateTime,
          }
        : opts?.replyCreateTime !== undefined
          ? { replyCreateTime: opts.replyCreateTime }
          : undefined;

    if (job?.scenario === 's3_meego' && card.detail.meego_url) {
      const push: ParsedMeegoPush = {
        chat_id: wait.chat_id,
        message_id: replyMsgId,
        url: card.detail.meego_url,
        item_type: 'issue',
        item_id: card.detail.meego_id ?? wait.job_id,
        raw_text: replyText,
        received_at: now(),
      };
      const res = await fixRunner.runMeegoBug(push, {
        jobId: wait.job_id,
        channel: card.channel,
        resumeAnswer: replyText,
        existingThread: card.codex_thread,
        ...(revisionOpts ?? {}),
      });
      if (res.status === 'superseded') {
        return 'superseded';
      }
      const mapped = mapS3ContinuationOutcome(res);
      if (!mapped.ok) {
        throw new Error(mapped.error ?? `S3 wait continuation returned ${res.status}`);
      }
      return 'ok';
    }

    const res = await replyRunner.resumeOnWaitReply(
      wait,
      replyText,
      replyMsgId,
      card,
      revisionOpts,
    );
    if (res.status === 'superseded') {
      return 'superseded';
    }
    if (res.status === 'failed') {
      throw new Error(`Wait reply continuation failed: ${res.reason ?? 'unknown'}`);
    }
    return 'ok';
  };

  // Executes a single durable `PendingJobWork` record under ONE canonical `jobId`!
  const executePendingWork = async (jobId: string, work: PendingJobWork): Promise<void> => {
    if (
      isDailyBudgetedWork(work) &&
      db.countCodexRunsToday(now()) >= triggers.budget.codex_runs_per_day
    ) {
      db.mergeJobResult(jobId, { checkpoint: 'deferred_daily_cap', checkpoint_at: now() }, now());
      db.updateJob(jobId, { state: 'queued', heartbeat_at: now() });
      return;
    }
    db.mergeJobResult(jobId, { checkpoint: 'started', checkpoint_at: now() }, now());
    db.updateJob(jobId, { state: 'running', heartbeat_at: now() });

    switch (work.kind) {
      case 's1_reply': {
        scheduledBudgetedJobIds.delete(jobId);
        gate.consumeCodexRun(`feishu:${work.msg.chat_id}`, now());
        // R3-13: Pass the SINGLE pre-allocated durable `jobId` into `ReplyJobRunner.run`!
        const res = await replyRunner.run(
          work.msg,
          {
            channel: work.channel,
            why: work.why,
          },
          jobId,
        );
        // R3-13 & R4-24: Condition metadata patch atomically on BOTH originating `jobId` AND `payload_sha`
        // so an older S1 completion NEVER corrupts a newer card in the same chat!
        if (res.card && (work.wouldInterrupt || work.calibrationPending)) {
          cards.patchDetailMetadata(
            res.card.thread_key,
            {
              would_interrupt: work.wouldInterrupt,
              calibration_pending: work.calibrationPending,
            },
            {
              expectedJobId: jobId,
              expectedPayloadSha: res.card.payload_sha,
            },
          );
        }
        const terminalState =
          res.status === 'collapsed'
            ? 'cancelled'
            : res.status === 'failed'
              ? 'reported'
              : res.status === 'auto_executed'
                ? 'done'
                : 'awaiting_decision';
        db.mergeJobResult(jobId, { checkpoint: 'completed', status: res.status }, now());
        db.updateJob(jobId, { state: terminalState, heartbeat_at: now() });
        return;
      }

      case 's2_soc': {
        // Keep `scheduledBudgetedJobIds` held across async worktree prep until `tryConsumeCodexRun`
        // atomically swaps the reservation into `db.recordCodexRun` (or `finally` releases it on unmatched_repo)!
        // R41 P0-09: Reload latest persisted `pending_work` & authoritative fingerprint severity before running!
        const latestSocJob = db.getJob(jobId);
        const latestSocWork = latestSocJob?.result?.pending_work as PendingJobWork | undefined;
        const effectiveSocWork =
          latestSocWork && latestSocWork.kind === 's2_soc' ? latestSocWork : work;
        const isNowP0 = isSocFpEffectivelyP0(
          effectiveSocWork.fp,
          effectiveSocWork.alert as unknown as Record<string, unknown>,
        );
        if (isNowP0) {
          scheduledBudgetedJobIds.delete(jobId);
        }
        const effectiveAlertPayload: Record<string, unknown> = {
          ...(effectiveSocWork.alert as unknown as Record<string, unknown>),
          ...(isNowP0 ? { is_p0: true } : {}),
        };
        if (!gate.verifyOwner(effectiveSocWork.fp, jobId, effectiveSocWork.episodeGen)) {
          const fpRec = db.getFingerprint(effectiveSocWork.fp);
          if (fpRec && fpRec.recovered_at === null && fpRec.inflight_job === null) {
            gate.claimSingleFlight(
              effectiveSocWork.fp,
              jobId,
              's2_soc',
              now(),
              undefined,
              effectiveSocWork.episodeGen,
            );
          }
        }
        await runClaimedSocAlert(
          effectiveSocWork.fp,
          jobId,
          effectiveSocWork.episodeGen,
          effectiveSocWork.mergedHits,
          effectiveAlertPayload,
        );
        return;
      }

      case 's2_soc_recovered': {
        await fixRunner.runSocAlert(work.alert, {
          fp: work.fp,
          jobId,
          mergedHits: work.mergedHits,
          channel: 'digest',
          recoveryGen: work.recoveryGen,
          recoveredAt: work.recoveredAt,
        } as Parameters<FixJobRunner['runSocAlert']>[1] & {
          recoveryGen?: number;
          recoveredAt?: number;
        });
        db.mergeJobResult(jobId, { checkpoint: 'completed', recovered: true }, now());
        db.updateJob(jobId, { state: 'done', heartbeat_at: now() });
        return;
      }

      case 's3_meego': {
        await notifyJobMilestone(jobId, 'started', '正在拉取 Meego 工单与代码上下文');
        const meegoRes = await fixRunner.runMeegoBug(work.push, {
          jobId,
          channel: work.channel,
          preferredServiceId: work.preferredServiceId,
          resumeAnswer: work.resumeAnswer,
          existingThread: work.existingThread,
        });
        await emitS3MeegoMilestone(jobId, meegoRes);
        return;
      }

      case 'wait_reply': {
        while (true) {
          const liveWait = db.getWait(work.wait.job_id);
          if (!liveWait || liveWait.after_msg_id !== work.wait.after_msg_id) {
            db.mergeJobResult(jobId, { checkpoint: 'wait_anchor_gone' }, now());
            db.updateJob(jobId, { state: 'cancelled', heartbeat_at: now() });
            return;
          }
          const latestJob = db.getJob(jobId);
          const latestPending = latestJob?.result?.pending_work as PendingJobWork | undefined;
          const activeWork =
            latestPending && latestPending.kind === 'wait_reply' ? latestPending : work;
          // R40 P1-11 & R41 P1-06: Enforce & record `codex_runs_per_day` on EVERY `wait_reply` turn!
          if (db.countCodexRunsToday(now()) >= triggers.budget.codex_runs_per_day) {
            scheduledBudgetedJobIds.delete(jobId);
            db.mergeJobResult(jobId, { checkpoint: 'deferred_daily_cap', checkpoint_at: now() }, now());
            db.updateJob(jobId, { state: 'queued', heartbeat_at: now() });
            return;
          }
          const origWaitJob = db.getJob(work.wait.job_id);
          if (origWaitJob?.scenario !== 's3_meego') {
            scheduledBudgetedJobIds.delete(jobId);
            gate.consumeCodexRun(latestJob?.thread_key ?? `feishu:${work.wait.chat_id}`, now());
          } else {
            budgetReservationAlias.set(work.wait.job_id, jobId);
          }

          const snapshotRev =
            typeof activeWork.replyRev === 'number' && Number.isFinite(activeWork.replyRev)
              ? activeWork.replyRev
              : 1;
          const effectiveReplyText = activeWork.replyText;
          // R40 P1-19 & R42 P1-09: Recompute the MAXIMUM causal `(msgId, createTime)` across original, extra,
          // latest, and persisted `wait_reply` event records so parent-written queued continuations (`A@500`
          // followed by `B@300`) ALWAYS publish with `A@500` after upgrade!
          const candidateAnchors: Array<{ id: string; ts: number }> = [];
          const pushCandidateAnchor = (id: string | undefined, explicitTs?: number): void => {
            if (!id) return;
            const resolvedTs =
              typeof explicitTs === 'number' && explicitTs > 0
                ? explicitTs
                : db.findAnchorMessageTimestamp(work.wait.chat_id, id, work.wait.job_id);
            candidateAnchors.push({ id, ts: resolvedTs > 0 ? resolvedTs : 0 });
          };
          pushCandidateAnchor(activeWork.replyMsgId, activeWork.replyCreateTime);
          const extraIds = (activeWork as { extraReplyMsgIds?: unknown }).extraReplyMsgIds;
          if (Array.isArray(extraIds)) {
            for (const eid of extraIds) {
              if (typeof eid === 'string' && eid) {
                pushCandidateAnchor(
                  eid,
                  eid === activeWork.latestReplyMsgId ? activeWork.latestReplyCreateTime : undefined,
                );
              }
            }
          }
          if (activeWork.latestReplyMsgId) {
            pushCandidateAnchor(activeWork.latestReplyMsgId, activeWork.latestReplyCreateTime);
          }
          let bestAnchor = candidateAnchors[0] ?? { id: activeWork.replyMsgId, ts: 0 };
          for (let idx = 1; idx < candidateAnchors.length; idx++) {
            const c = candidateAnchors[idx]!;
            if (c.ts > 0 ? c.ts >= bestAnchor.ts : bestAnchor.ts <= 0) {
              bestAnchor = c;
            }
          }
          const publishReplyMsgId = bestAnchor.id;
          const publishReplyCreateTime = bestAnchor.ts > 0 ? bestAnchor.ts : undefined;
          const claimedWait: WaitRecord = {
            ...liveWait,
            claim_job_id: jobId,
            claim_reply_msg_id: activeWork.replyMsgId,
          };

          let turnStatus: 'ok' | 'superseded' = 'ok';
          try {
            turnStatus = await executeWaitReplyTurn(
              claimedWait,
              effectiveReplyText,
              publishReplyMsgId,
              {
                continuationJobId: jobId,
                snapshotRev,
                replyCreateTime: publishReplyCreateTime,
              },
            );
          } catch (err) {
            budgetReservationAlias.delete(work.wait.job_id);
            db.releaseWaitContinuation(work.wait.job_id, work.wait.after_msg_id, jobId);
            const ts = now();
            const existingJob = db.getJob(jobId);
            const prevRetries = Number(existingJob?.result?.retry_count ?? 0);
            const nextRetries = (Number.isFinite(prevRetries) ? prevRetries : 0) + 1;
            const errMsg = err instanceof Error ? err.message : String(err);
            const maxRetries = 3;
            if (nextRetries <= maxRetries) {
              db.mergeJobResult(
                jobId,
                {
                  checkpoint: 'retry_queued',
                  retry_count: nextRetries,
                  next_retry_at: ts + waitRetryBackoffMs,
                  last_error: errMsg,
                },
                ts,
              );
              db.updateJob(jobId, { state: 'queued', heartbeat_at: ts });
            } else {
              db.mergeJobResult(
                jobId,
                {
                  checkpoint: 'retry_exhausted',
                  retry_count: nextRetries,
                  last_error: errMsg,
                },
                ts,
              );
              db.updateJob(jobId, { state: 'reported', heartbeat_at: ts });
            }
            return;
          }

          const commitDecision = db.transaction(() => {
            const curJob = db.getJob(jobId);
            const curPending = curJob?.result?.pending_work as PendingJobWork | undefined;
            const latestRev =
              curPending &&
              curPending.kind === 'wait_reply' &&
              typeof curPending.replyRev === 'number' &&
              Number.isFinite(curPending.replyRev)
                ? curPending.replyRev
                : 1;
            if (turnStatus === 'superseded' || latestRev > snapshotRev) {
              db.mergeJobResult(
                jobId,
                {
                  checkpoint: 'followup_merged_rerun',
                  processed_reply_rev: snapshotRev,
                  retry_count: 0,
                },
                now(),
              );
              db.updateJob(jobId, { state: 'running', heartbeat_at: now() });
              return 'rerun' as const;
            }
            db.finalizeWaitContinuation(work.wait.job_id, work.wait.after_msg_id, jobId);
            db.mergeJobResult(
              jobId,
              { checkpoint: 'completed', processed_reply_rev: snapshotRev },
              now(),
            );
            db.updateJob(jobId, { state: 'done', heartbeat_at: now() });
            return 'done' as const;
          });

          if (commitDecision === 'done') {
            return;
          }
          if (stopping) {
            db.mergeJobResult(
              jobId,
              { checkpoint: 'followup_queued_for_restart', next_retry_at: 0 },
              now(),
            );
            db.updateJob(jobId, { state: 'queued', heartbeat_at: now() });
            return;
          }
        }
      }

      case 'star_handoff': {
        // R6 Additional S5 restart gap: NEVER let a stale `star_handoff` pending_work wipe an already
        // generated/approved `spec_review`, `implementing`, or `pr_ready` session with a fresh grill!
        const existingSpecJob = db.getJob(jobId);
        const existingSess = existingSpecJob?.result?.spec_session as
          | { stage?: string; spec?: unknown }
          | undefined;
        if (
          existingSess &&
          (existingSess.stage === 'spec_review' ||
            existingSess.stage === 'implementing' ||
            existingSess.stage === 'pr_ready' ||
            Boolean(existingSess.spec))
        ) {
          db.mergeJobResult(jobId, { pending_work: null }, now());
          if (existingSess.stage !== 'implementing') {
            db.updateJob(jobId, { state: 'awaiting_decision', heartbeat_at: now() });
          }
          return;
        }
        await specRunner.start({
          job_id: jobId,
          title: work.title,
          description: work.description,
          source_url: work.sourceUrl,
        });
        return;
      }

      case 'repo_bound': {
        const latestRepoJob = db.getJob(jobId);
        const latestRepoWork = latestRepoJob?.result?.pending_work as PendingJobWork | undefined;
        const effectiveRepoWork =
          latestRepoWork && latestRepoWork.kind === 'repo_bound' ? latestRepoWork : work;
        const { resume, serviceId } = effectiveRepoWork;
        if (resume.scenario === 's5_spec') {
          scheduledBudgetedJobIds.delete(jobId);
        }
        if (resume.scenario === 's2_soc') {
          const rawPayload = resume.payload;
          const rawAlert = (
            rawPayload.alert && typeof rawPayload.alert === 'object' ? rawPayload.alert : rawPayload
          ) as unknown as ParsedSocAlert;
          const fp =
            typeof rawPayload.fp === 'string'
              ? rawPayload.fp
              : gate.computeSocFingerprint({
                  rule_id: rawAlert.rule_id,
                  service: rawAlert.service,
                  error: rawAlert.error,
                });
          const expectedGen = extractExpectedEpisodeGen(rawPayload);
          const fpRow = db.getFingerprint(fp);
          // R4-03: Require persisted matching non-recovered `episode_gen` — NEVER reclaim a recovered
          // or superseded fingerprint episode!
          if (
            expectedGen === undefined ||
            !fpRow ||
            fpRow.recovered_at !== null ||
            fpRow.episode_gen !== expectedGen
          ) {
            db.mergeJobResult(
              jobId,
              {
                cancelled_reason: 'stale_or_recovered_soc_episode',
                expected_episode_gen: expectedGen ?? null,
                current_episode_gen: fpRow?.episode_gen ?? null,
                recovered_at: fpRow?.recovered_at ?? null,
              },
              now(),
            );
            db.updateJob(jobId, { state: 'cancelled', heartbeat_at: now() });
            return;
          }
          const isNowP0 = isSocFpEffectivelyP0(
            fp,
            rawAlert as unknown as Record<string, unknown>,
          );
          if (isNowP0) {
            scheduledBudgetedJobIds.delete(jobId);
          }
          const alert: ParsedSocAlert = isNowP0 ? { ...rawAlert, is_p0: true } : rawAlert;
          pendingSocAlerts.set(fp, alert);
          const owned = gate.verifyOwner(fp, jobId, expectedGen);
          if (!owned) {
            const claim = gate.claimSingleFlight(
              fp,
              jobId,
              's2_soc',
              now(),
              alert as unknown as Record<string, unknown>,
              expectedGen,
            );
            if (!claim.claimed || claim.record.episode_gen !== expectedGen) {
              db.updateJob(jobId, { state: 'cancelled', heartbeat_at: now() });
              return;
            }
            await runClaimedSocAlert(
              fp,
              jobId,
              claim.record.episode_gen,
              typeof rawPayload.mergedHits === 'number' ? rawPayload.mergedHits : claim.record.hits,
              alert as unknown as Record<string, unknown>,
              serviceId,
            );
          } else {
            await runClaimedSocAlert(
              fp,
              jobId,
              expectedGen,
              typeof rawPayload.mergedHits === 'number' ? rawPayload.mergedHits : (fpRow.hits ?? 1),
              alert as unknown as Record<string, unknown>,
              serviceId,
            );
          }
          return;
        }

        if (resume.scenario === 's3_meego') {
          const rawPayload = resume.payload;
          const push = (
            rawPayload.push && typeof rawPayload.push === 'object' ? rawPayload.push : rawPayload
          ) as unknown as ParsedMeegoPush;
          const meegoRes = await fixRunner.runMeegoBug(push, {
            jobId,
            preferredServiceId: serviceId,
            channel:
              rawPayload.channel === 'interrupt' ||
              rawPayload.channel === 'decide' ||
              rawPayload.channel === 'digest' ||
              rawPayload.channel === 'silent'
                ? rawPayload.channel
                : 'decide',
            resumeAnswer:
              typeof rawPayload.resumeAnswer === 'string' ? rawPayload.resumeAnswer : undefined,
            existingThread:
              typeof rawPayload.existingThread === 'string' ? rawPayload.existingThread : null,
          });
          await emitS3MeegoMilestone(jobId, meegoRes);
          return;
        }

        if (resume.scenario === 's5_spec') {
          // R5/R6/R8 S5 single-owner guard: deduplicate ONLY when parent is genuinely active/completed;
          // stranded `awaiting_decision` + `spec_review` bind cards clear stale `implementation_owner` and proceed!
          const targetSpecJobId = String(resume.payload.spec_job_id ?? resume.job_id);
          if (isParentSpecActivelyImplementing(targetSpecJobId)) {
            db.mergeJobResult(
              jobId,
              {
                deduped_by_parent_spec: true,
                parent_spec_job_id: targetSpecJobId,
                checkpoint: 'deduped',
              },
              now(),
            );
            db.updateJob(jobId, { state: 'done', heartbeat_at: now() });
            return;
          }
          inFlightSpecJobIds.add(targetSpecJobId);
          try {
            const res = await specRunner.onRepoBound(resume, serviceId);
            db.updateJob(jobId, {
              state: res.ok ? 'done' : 'reported',
              heartbeat_at: now(),
            });
          } finally {
            inFlightSpecJobIds.delete(targetSpecJobId);
          }
          return;
        }
      }
    }
  };

  let drainDeferredBudgetedQueue: (ts?: number, excludeJobId?: string) => void = () => {};

  const persistAndEnqueueJob = (opts: {
    id: string;
    lane: BudgetLane;
    scenario: JobScenario;
    threadKey: string;
    fp?: string;
    episodeGen?: number;
    work: PendingJobWork;
    skipCreate?: boolean;
    fromDeferredSweep?: boolean;
  }): 'running' | 'queued' | 'skipped' => {
    if (!opts.skipCreate) {
      db.createJob({
        id: opts.id,
        scenario: opts.scenario,
        fp: opts.fp ?? null,
        thread_key: opts.threadKey,
        service: null,
        worktree: null,
        state: 'queued',
        round: 0,
        codex_thread: null,
        heartbeat_at: now(),
        result: { pending_work: opts.work, lane: opts.lane, checkpoint: 'queued' },
        created_at: now(),
      });
    }
    if (isDailyBudgetedWork(opts.work)) {
      // R40 P1-12: Always admit older FIFO backlog jobs (`rowid ASC`) BEFORE letting a newer arrival claim today's slot!
      if (!opts.fromDeferredSweep) {
        drainDeferredBudgetedQueue(now(), opts.id);
      }
      if (!scheduledBudgetedJobIds.has(opts.id) && !canReserveDailyCodexSlot(now())) {
        return 'queued';
      }
      scheduledBudgetedJobIds.add(opts.id);
    }
    return enqueueLaneWork({
      id: opts.id,
      lane: opts.lane,
      scenario: opts.scenario,
      threadKey: opts.threadKey,
      fp: opts.fp,
      episodeGen: opts.episodeGen,
      run: () => executePendingWork(opts.id, opts.work),
    });
  };

  const continuation: ExtendedContinuationHandler = {
    onChoice: async (jobId, choice, edits, ctx?: ChoiceContinuationContext) => {
      // 1. S5 Spec sessions (in-memory OR rehydrated from SQLite after restart!)
      const specSession = specRunner.getSession(jobId);
      const dbJob = db.getJob(jobId);
      if (specSession || dbJob?.scenario === 's5_spec') {
        if (choice === 'approve_spec') {
          // R4-01: Forward claimed op's immutable `pinned_tickets` & `spec_markdown` into `onSpecApproved`!
          const hasOpPlan = Array.isArray(ctx?.opParams?.pinned_tickets);
          const pinnedTickets = hasOpPlan
            ? (ctx!.opParams!.pinned_tickets as PinnedSpecTicket[])
            : undefined;
          const approvedSpecMarkdown =
            typeof ctx?.opParams?.spec_markdown === 'string'
              ? ctx.opParams.spec_markdown
              : ctx?.card?.detail?.spec_markdown;
          const specOverride =
            typeof edits?.spec_markdown === 'string' && edits.spec_markdown.trim()
              ? edits.spec_markdown
              : typeof edits?.draft === 'string' && edits.draft.trim()
                ? edits.draft
                : undefined;
          const specEdits =
            typeof edits?.spec_markdown === 'string' || typeof edits?.draft === 'string'
              ? {
                  ...(typeof edits?.spec_markdown === 'string'
                    ? { spec_markdown: edits.spec_markdown }
                    : {}),
                  ...(typeof edits?.draft === 'string' ? { draft: edits.draft } : {}),
                }
              : undefined;
          if (inFlightSpecJobIds.has(jobId)) {
            return {
              ok: false,
              outcome: 'failed',
              error: 'spec_implementation_already_in_flight',
            };
          }
          inFlightSpecJobIds.add(jobId);
          try {
            const res = await (specRunner.onSpecApproved as (
              id: string,
              opts?: Record<string, unknown>,
            ) => ReturnType<SpecJobRunner['onSpecApproved']>)(jobId, {
              specMarkdownOverride: specOverride,
              edits: specEdits,
              pinnedTickets,
              approvedSpecMarkdown,
              hasOpPlan,
            });
            return {
              ok: res.ok,
              outcome: res.outcome,
              error: res.error,
              card: res.card,
            };
          } finally {
            inFlightSpecJobIds.delete(jobId);
          }
        }
        const answers =
          edits?.answers && typeof edits.answers === 'object'
            ? (edits.answers as Record<string, string>)
            : undefined;
        const freeformNote =
          typeof edits?.draft === 'string' && edits.draft.trim() ? edits.draft.trim() : undefined;
        const res = await specRunner.onAnswers(jobId, {
          acceptAll: choice === 'accept_all' && !answers && !freeformNote,
          answers,
          freeformNote,
        });
        return {
          ok: res.ok,
          outcome: res.outcome,
          error: res.error,
          card: res.card,
        };
      }

      // 2. S3 Meego design-choice resume (R3-17: explicit status mapping — NEVER treating skipped/failed as ok!)
      const card = dbJob ? cards.get(dbJob.thread_key) : null;
      if (dbJob?.scenario === 's3_meego' && card?.detail.meego_url) {
        const push: ParsedMeegoPush = {
          chat_id: card.detail.chat_id ?? '',
          message_id: card.detail.message_id ?? jobId,
          url: card.detail.meego_url,
          item_type: 'issue',
          item_id: card.detail.meego_id ?? jobId,
          raw_text: card.lines.join('\n'),
          received_at: now(),
        };
        const resumeAnswer =
          choice === 'natural_answer' && typeof edits?.draft === 'string' && edits.draft.trim()
            ? edits.draft.trim()
            : `用户选择了方案：${choice}${edits?.draft ? ` (${String(edits.draft)})` : ''}`;
        const res = await fixRunner.runMeegoBug(push, {
          jobId,
          channel: card.channel,
          resumeAnswer,
          existingThread: card.codex_thread,
        });
        await emitS3MeegoMilestone(jobId, res);
        return mapS3ContinuationOutcome(res);
      }

      throw new Error(`No continuation target found for job "${jobId}" (choice="${choice}")`);
    },

    onWaitReply: async (wait, replyText, replyMsgId) => {
      // Direct fallback entry point (runtime `case 'wait_reply'` calls `executeWaitReplyTurn`
      // inside its atomic `replyRev` loop).
      try {
        await executeWaitReplyTurn(wait, replyText, replyMsgId);
      } catch (err) {
        if (wait.claim_job_id) {
          db.releaseWaitContinuation(wait.job_id, wait.after_msg_id, wait.claim_job_id);
        }
        throw err;
      }
      if (wait.claim_job_id) {
        db.finalizeWaitContinuation(wait.job_id, wait.after_msg_id, wait.claim_job_id);
      } else {
        db.deleteWait(wait.job_id);
      }
    },

    onStartSpec: async (payload) => {
      const started = await specRunner.start(payload);
      return started.card;
    },

    // P0-12, P1-09, R3-19 & R4-03: Consistent DB state vs returned status even during shutdown,
    // plus strict episode_gen / non-recovered guard on SOC bind continuation and single-owner guard on S5!
    onRepoBound: async (resume, serviceId) => {
      if (resume.scenario === 's2_soc') {
        const rawPayload = resume.payload;
        const alert = (
          rawPayload.alert && typeof rawPayload.alert === 'object' ? rawPayload.alert : rawPayload
        ) as unknown as ParsedSocAlert;
        const fp =
          typeof rawPayload.fp === 'string'
            ? rawPayload.fp
            : gate.computeSocFingerprint({
                rule_id: alert.rule_id,
                service: alert.service,
                error: alert.error,
              });
        const expectedGen = extractExpectedEpisodeGen(rawPayload);
        const fpRow = db.getFingerprint(fp);
        if (
          expectedGen === undefined ||
          !fpRow ||
          fpRow.recovered_at !== null ||
          fpRow.episode_gen !== expectedGen
        ) {
          return {
            status: 'skipped',
            reason: 'stale_or_recovered_soc_episode',
          };
        }
        pendingSocAlerts.set(fp, alert);
        const resumedJobId = `${resume.job_id}_resumed_${now()}`;

        if (stopping) {
          // Persist durable queued continuation for restart recovery WITHOUT holding an orphan lock,
          // and honestly report `status: 'queued'` (never contradicting durable DB state!).
          db.createJob({
            id: resumedJobId,
            scenario: 's2_soc',
            fp,
            thread_key: `soc:${fp}`,
            service: serviceId,
            worktree: null,
            state: 'queued',
            round: 0,
            codex_thread: null,
            heartbeat_at: now(),
            result: {
              pending_work: { kind: 'repo_bound', resume, serviceId } satisfies PendingJobWork,
              lane: 'fix',
              checkpoint: 'queued_for_restart',
            },
            created_at: now(),
          });
          return { status: 'queued', job_id: resumedJobId };
        }

        const claim = gate.claimSingleFlight(
          fp,
          resumedJobId,
          's2_soc',
          now(),
          alert as unknown as Record<string, unknown>,
          expectedGen,
        );
        if (!claim.claimed || claim.record.episode_gen !== expectedGen) {
          return {
            status: 'skipped',
            reason: 'fingerprint_busy_or_cooldown',
          };
        }
        const status = persistAndEnqueueJob({
          id: resumedJobId,
          lane: 'fix',
          scenario: 's2_soc',
          threadKey: `soc:${fp}`,
          fp,
          episodeGen: expectedGen,
          work: {
            kind: 'repo_bound',
            resume,
            serviceId,
          },
        });
        if (status === 'skipped') {
          // If shutdown raced in, release fingerprint and keep durable job queued -> report 'queued'!
          gate.releaseSingleFlight(fp, resumedJobId, 0, now(), expectedGen);
          return { status: 'queued', job_id: resumedJobId };
        }
        return { status, job_id: resumedJobId };
      }

      if (resume.scenario === 's3_meego') {
        const rawPayload = resume.payload;
        const push = (
          rawPayload.push && typeof rawPayload.push === 'object' ? rawPayload.push : rawPayload
        ) as unknown as ParsedMeegoPush;
        const resumedJobId = `${resume.job_id}_resumed_${now()}`;
        const status = persistAndEnqueueJob({
          id: resumedJobId,
          lane: 'fix',
          scenario: 's3_meego',
          threadKey: `meego:${push.item_id}`,
          work: {
            kind: 'repo_bound',
            resume,
            serviceId,
          },
        });
        // R3-19: Durable queued row WILL execute on restart even if lane is stopping -> return 'queued'!
        return {
          status: status === 'skipped' ? 'queued' : status,
          job_id: resumedJobId,
        };
      }

      if (resume.scenario === 's5_spec') {
        const specJobId = String(resume.payload.spec_job_id ?? resume.job_id);
        if (isParentSpecActivelyImplementing(specJobId)) {
          return {
            status: 'skipped',
            reason: 'spec_already_implementing',
          };
        }
        const resumedJobId = `${specJobId}_bind_${now()}`;
        const status = persistAndEnqueueJob({
          id: resumedJobId,
          lane: 'grill',
          scenario: 's5_spec',
          threadKey: `spec:${specJobId}`,
          work: {
            kind: 'repo_bound',
            resume,
            serviceId,
          },
        });
        return {
          status: status === 'skipped' ? 'queued' : status,
          job_id: resumedJobId,
        };
      }

      return { status: 'skipped', reason: `unsupported_scenario:${String(resume.scenario)}` };
    },
  };

  executor = new ActionExecutor({
    db,
    cards,
    bus,
    triggers,
    repos,
    reposConfigPath,
    stateDir,
    vendorDir,
    meegoMutateScriptPath,
    runner: commandRunner,
    worktree,
    notifier,
    freshness: freshnessProbe,
    continuation,
    onReposUpdated: (updated) => {
      repos = updated;
      router.updateConfig(updated);
    },
    onMemoryUpdated: (file, summary) => {
      if (file === 'CONTACTS.md') {
        memory?.hydrateLabelsFromMemory();
        syncSensorTiersFromMemory();
      } else if (file === 'REPOS.md' && memory) {
        if (memory.applyRepoBindingsFromMemory(repos)) {
          router.updateConfig(repos);
          executor.updateRepos(repos);
          syncSensorTiersFromMemory();
        }
      }
      bus.emit({
        type: 'memory.updated',
        file,
        summary: summary ?? `已更新 ${file}`,
        updated_at: now(),
      });
    },
    onS1Sent: ({ chatId }) => {
      if (!chatId) return;
      const ts = now();
      db.setCursor(`s1:dismiss_count:${chatId}`, '0', ts);
    },
    onS1Dismissed: async ({ chatId, chatName, senderName }) => {
      if (!chatId) return;
      const countKey = `s1:dismiss_count:${chatId}`;
      const prevCount = Number(db.getCursor(countKey) ?? '0') || 0;
      const nextCount = prevCount + 1;
      const ts = now();
      db.setCursor(countKey, String(nextCount), ts);

      if (nextCount < 3) return;
      if (memory?.getContactTiers().mutedChats.includes(chatId)) return;
      const suggestedKey = `s1:mute_suggested:${chatId}`;
      if (db.getCursor(suggestedKey)) return;
      db.setCursor(suggestedKey, String(ts), ts);

      const label = chatName || memory?.resolveLabel(chatId) || senderName || '该群聊';
      const card = await cards.upsert({
        thread_key: `twin:suggest_mute:${chatId}`,
        type: 'ready',
        channel: 'decide',
        lines: [
          `【降噪建议】「${label}」已连续忽略 ${nextCount} 次`,
          '建议：将该会话设为静默（0 Token 跳过），不再打扰',
          '随时可在记忆库 CONTACTS.md 或一键撤销恢复关注',
          '因为：连续忽略同类回复卡片，主动为你降噪',
        ],
        buttons: [
          {
            id: 'mute_chat',
            label: '设为静默',
            primary: true,
            ops: [
              {
                op: 'memory.update',
                params: {
                  file: 'CONTACTS.md',
                  chat_id: chatId,
                  tier: 'muted',
                  label,
                  summary: `已将「${label}」设为静默（0 Token 跳过）`,
                },
              },
            ],
          },
          { id: 'keep', label: '继续关注', action: 'dismiss' },
        ],
        detail: {
          chat_id: chatId,
          chat_name: label,
          display_title: `降噪建议：静默「${label}」`,
        },
      });
      const sysMsg: TwinChatMessage = {
        id: `msg_${ts}_${randomUUID().slice(0, 8)}`,
        session_key: 'twin:chief',
        role: 'system',
        content: `💡 你已连续 ${nextCount} 次忽略「${label}」的回复建议，已生成一键静默确认卡。`,
        via: 'routine',
        card_keys: [card.thread_key],
        created_at: ts,
      };
      db.appendTwinMessage(sysMsg);
      bus.emit({ type: 'twin.message', message: sysMsg });
    },
    now,
  });

  const getJobRowId = (jobId: string): number => {
    const row = db
      .raw()
      .prepare('SELECT rowid AS rid FROM jobs WHERE id = ?')
      .get(jobId) as { rid?: number } | undefined;
    return Number(row?.rid ?? 0) || 0;
  };

  const isCardNewerThanReplyJob = (
    threadKey: string,
    myJobId: string,
    mySourceMsgTs: number,
  ): boolean => {
    const cur = db.getCard(threadKey);
    // R41 P1-08: Preserve ordering evidence on `cur` even after `cur` leaves `'open'` (`done` or `collapsed`
    // via dismiss/manual reply) so an older slower worker NEVER resurrects its superseded draft!
    if (!cur || !cur.job_id || cur.job_id === myJobId) {
      return false;
    }
    const curAnchorId = cur.detail.freshness?.after_msg_id ?? cur.detail.message_id;
    const curTs =
      cur.detail.source_msg_ts ??
      (curAnchorId
        ? db.findAnchorMessageTimestamp(cur.detail.chat_id ?? '', curAnchorId, cur.job_id)
        : 0);
    if (mySourceMsgTs > 0 && curTs > mySourceMsgTs) {
      return true;
    }
    const curRid = getJobRowId(cur.job_id);
    const myRid = getJobRowId(myJobId);
    if (curRid > 0 && myRid > 0 && curRid > myRid && !(mySourceMsgTs > 0 && curTs > 0 && mySourceMsgTs > curTs)) {
      return true;
    }
    return false;
  };

  replyRunner = new ReplyJobRunner({
    triggers,
    codex,
    cmd: commandRunner,
    ctxDir: join(stateDir, 'ctx'),
    memoryUserPath: join(stateDir, 'memory', 'USER.md'),
    promptsDir,
    schemasDir,
    now,
    ports: {
      isSupersededByNewerCard: (threadKey, jobId, sourceMsgTs) =>
        isCardNewerThanReplyJob(threadKey, jobId, sourceMsgTs),
      upsertCard: (input) =>
        db.transaction(() => {
          if (
            input.job_id &&
            isCardNewerThanReplyJob(
              input.thread_key,
              input.job_id,
              input.detail?.source_msg_ts ?? 0,
            )
          ) {
            return db.getCard(input.thread_key)!;
          }
          return cards.upsertSync(input);
        }),
      collapseCard: (threadKey, reason, opts) => {
        const cur = db.getCard(threadKey);
        if (!cur || cur.state !== 'open') return;
        if (
          opts?.expectedJobId &&
          isCardNewerThanReplyJob(threadKey, opts.expectedJobId, opts.maxSourceMsgTs ?? 0)
        ) {
          return;
        }
        track(
          cards.collapse(threadKey, reason, {
            expectedPayloadSha: cur.payload_sha,
            requireOpen: true,
          }),
        );
      },
      getCard: (threadKey) => cards.get(threadKey),
      createJob: (job) => {
        db.createJob(job);
      },
      updateJob: (id, patch) => {
        db.updateJob(id, patch);
      },
      tryAutoExecuteWithGrant: (card) => executor.tryAutoExecuteWithGrant(card),
      matchServicesByKeywords: (text) => router.routeAll({ text }).map((m) => m.service),
      freshness: freshnessProbe,
    },
  });

  const enrichSocCardDetail = <T extends Parameters<FixJobPorts['upsertCard']>[0]>(input: T): T => {
    const fp = input.detail?.alert_fp;
    if (!fp) return input;
    const memAlert = pendingSocAlerts.get(fp);
    const fpPayload = db.getFingerprint(fp)?.payload;
    const alertService =
      input.detail?.alert_service ??
      memAlert?.service ??
      (typeof fpPayload?.service === 'string' ? fpPayload.service : undefined);
    const socRule =
      input.detail?.soc_rule ??
      memAlert?.rule_id ??
      (typeof fpPayload?.rule_id === 'string' ? fpPayload.rule_id : undefined);
    if (!alertService && !socRule) return input;
    return {
      ...input,
      detail: {
        ...input.detail,
        ...(alertService ? { alert_service: alertService } : {}),
        ...(socRule ? { soc_rule: socRule } : {}),
      },
    };
  };

  // R3-04 & R4-03: Wire atomic `upsertIfFingerprintOwned` + `upsertIfRecoveryCurrent`!
  const fixPorts: FixJobPorts & {
    upsertIfRecoveryCurrent?: (
      input: Parameters<FixJobPorts['upsertCard']>[0],
      recovery: { fp: string; episodeGen?: number; recoveredAt?: number },
    ) => { upserted: boolean; card?: Card };
  } = {
    upsertCard: (input) => cards.upsertSync(enrichSocCardDetail(input)),
    upsertIfFingerprintOwned: (input, ownership) => {
      const card = cards.upsertIfFingerprintOwned(enrichSocCardDetail(input), ownership);
      return card ? { upserted: true, card } : { upserted: false };
    },
    upsertIfRecoveryCurrent: (input, recovery) => {
      const card = cards.upsertIfRecoveryCurrent(enrichSocCardDetail(input), recovery);
      return card ? { upserted: true, card } : { upserted: false };
    },
    collapseCard: (threadKey, reason) => {
      track(cards.collapse(threadKey, reason));
    },
    createJob: (job) => {
      db.createJob(job);
    },
    updateJob: (id, patch) => {
      db.updateJob(id, patch);
    },
    getJob: (id) => db.getJob(id),
    mergeJobResult: (id, patch) => {
      db.mergeJobResult(id, patch, now());
    },
    routeService: (criteria) =>
      router.route({
        soc_rule: criteria.socRule,
        alert_service: criteria.alertService,
        meego_module: criteria.meegoModule,
        text: criteria.text,
      })?.service ?? null,
    listServices: () => router.getConfig().services,
    isAlertRecovered: (fp) => {
      if (recoveredAlertFps.has(fp)) return true;
      const rec = db.getFingerprint(fp);
      return rec?.recovered_at !== null && rec?.recovered_at !== undefined;
    },
    isEpisodeP0: (fp) => {
      const mem = pendingSocAlerts.get(fp);
      const fpPayload = db.getFingerprint(fp)?.payload;
      const checkObj = (p: Record<string, unknown> | undefined | null): boolean => {
        if (!p) return false;
        if (p.is_p0 === true) return true;
        return gate.isP0Alert({
          rule_id: typeof p.rule_id === 'string' ? p.rule_id : undefined,
          rate_per_min: typeof p.rate_per_min === 'number' ? p.rate_per_min : undefined,
        });
      };
      return checkObj(fpPayload) || checkObj(mem as unknown as Record<string, unknown> | undefined);
    },
    isEpisodeStillOwned: (fp, jobId, episodeGen) => {
      if (episodeGen !== undefined) {
        return gate.verifyOwner(fp, jobId, episodeGen);
      }
      const existing = db.getFingerprint(fp);
      if (!existing) return true;
      return gate.verifyOwner(fp, jobId);
    },
    consumeFixAttempt: (episodeKey, maxAttempts) =>
      db.consumeFixAttempt(episodeKey, maxAttempts, now()),
    tryConsumeCodexRun: (ownerJobId, threadKey, opts) =>
      db.transaction(() => {
        const ts = now();
        const resKey = budgetReservationAlias.get(ownerJobId) ?? ownerJobId;
        // Atomically transition any held initial reservation (`resKey`) into `countCodexRunsToday`!
        const hadOwnReservation = scheduledBudgetedJobIds.delete(resKey);
        const used = db.countCodexRunsToday(ts);
        const cap = triggers.budget.codex_runs_per_day;
        if (!opts?.bypassCap && used + scheduledBudgetedJobIds.size >= cap) {
          if (hadOwnReservation) {
            scheduledBudgetedJobIds.add(resKey);
          }
          return { allowed: false, used, cap };
        }
        budgetReservationAlias.delete(ownerJobId);
        const nextUsed = gate.consumeCodexRun(threadKey, ts);
        return { allowed: true, used: nextUsed, cap };
      }),
    saveEpisodeState: (episodeKey, state) => {
      db.saveEpisodeRedState(
        episodeKey,
        state.base_sha,
        { red_locks: state.red_locks },
        now(),
      );
    },
    tryAutoExecuteWithGrant: (card) => executor.tryAutoExecuteWithGrant(card),
  };

  fixRunner = new FixJobRunner({
    repos,
    triggers,
    codex,
    worktree,
    cmd: commandRunner,
    vendorDir,
    promptsDir,
    schemasDir,
    selfUserId,
    now,
    ports: fixPorts,
  });

  specRunner = new SpecJobRunner({
    repos,
    triggers,
    codex,
    worktree,
    cmd: commandRunner,
    fixRunner,
    vendorDir,
    promptsDir,
    schemasDir,
    ctxDir: join(stateDir, 'ctx'),
    now,
    ports: {
      upsertCard: (input) => {
        const saved = cards.upsertSync(input);
        if (saved.job_id) {
          const phase =
            saved.type === 'choose' || saved.type === 'ask'
              ? 'needs_input'
              : saved.type === 'ready'
                ? 'completed'
                : 'failed';
          track(notifyJobMilestone(saved.job_id, phase, saved.lines[0] ?? '需求进度更新', saved));
        }
        return saved;
      },
      transaction: <T>(fn: () => T) => db.transaction(fn),
      createJob: (job) => {
        db.createJob(job);
        bus.emit({ type: 'job.update', job });
      },
      updateJob: (id, patch) => {
        db.updateJob(id, patch);
        const updated = db.getJob(id);
        if (updated) bus.emit({ type: 'job.update', job: updated });
      },
      mergeJobResult: (id, patch) => {
        db.mergeJobResult(id, patch, now());
      },
      getJob: (id) => db.getJob(id),
      routeService: (criteria) =>
        router.route({
          soc_rule: criteria.socRule,
          alert_service: criteria.alertService,
          meego_module: criteria.meegoModule,
          text: criteria.text,
        })?.service ?? null,
      listServices: () => router.getConfig().services,
    },
  });

  meetingRunner = new MeetingJobRunner({
    triggers,
    codex,
    notifier,
    cmd: commandRunner,
    meetingsDir: join(stateDir, 'meetings'),
    earScriptPath: join(repoRoot, 'ear', 'ear.py'),
    engineUrl: `http://${triggers.server.bind}`,
    promptsDir,
    schemasDir,
    now,
    ports: {
      upsertCard: (input) => cards.upsertSync(input),
      getCard: (threadKey: string) => cards.get(threadKey),
      upsertMeeting: (meeting) => {
        if (meeting.ended_at === null) {
          activeMeetingIds.add(meeting.id);
        }
        db.upsertMeeting(meeting);
      },
      getMeeting: (meetingId) => db.getMeeting(meetingId),
      findMeetingByAlias: (anyId) => db.findMeetingByAlias(anyId),
      recordWhisper: (whisper) => {
        if (whisper.id === undefined) {
          db.addWhisper(whisper);
        }
      },
      getTranscripts: (meetingId) => db.getMeetingDetails(meetingId).transcripts,
      getBookmarkedWhispers: (meetingId) => db.getMeetingDetails(meetingId).bookmarks,
      matchServicesByKeywords: (text) => router.routeAll({ text }).map((m) => m.service),
      spawnEar: options.spawnEar,
      // R3-30 & R4-19: `MeetingJobRunner` ONLY invokes `onEarExited` for non-intentional exits or spawn
      // errors (intentional `stopEar` suppresses this callback). Therefore EVERY invocation — including
      // clean `code === 0, signal === null` when Python catches an external `SIGTERM`/`SIGINT` — MUST
      // mark ear degraded via the unified per-meeting tracker!
      onEarExited: (meetingId: string, code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
        const alert = error
          ? `spy-ear 启动或运行异常 (${error.message})，请检查系统音频录制权限`
          : signal
            ? `spy-ear 被信号异常终止 (signal=${signal})，请检查系统音频录制权限`
            : code === 0
              ? 'spy-ear 在会议结束前意外退出 (code=0，可能被外部信号终止)，请检查录制进程'
              : `spy-ear 意外退出 (code=${code ?? 'unknown'})，请检查系统音频录制权限`;
        if (httpServer) {
          httpServer.reportEarStatus({
            meeting_id: meetingId,
            ok: false,
            alert,
            ended: false,
            updated_at: now(),
          });
        } else {
          cards.setEarAlert(true);
          bus.emit({
            type: 'ear.status',
            meeting_id: meetingId,
            ok: false,
            alert,
          });
        }
      },
    } as MeetingJobPorts & { getCard?: (threadKey: string) => Card | null },
  });

  interface PersistedInterruptInflight {
    threadKey: string;
    uuid: string;
    firstRenderSig: string;
    attemptedRenderSigs?: string[];
    bindingEpoch: number;
    episodeGen?: number;
    uncertain: boolean;
    snapshotCard: Card;
  }

  const readInterruptInflightMap = (): Record<string, PersistedInterruptInflight> => {
    const raw = db.getCursor('feishu:interrupt_inflight');
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, PersistedInterruptInflight>;
      }
    } catch {
      // ignore malformed cursor
    }
    return {};
  };

  const writeInterruptInflightMap = (map: Record<string, PersistedInterruptInflight>): void => {
    const keys = Object.keys(map);
    db.setCursor('feishu:interrupt_inflight', keys.length > 0 ? JSON.stringify(map) : '', now());
  };

  const remoteInterruptKey = (card: Card): string => {
    const ep = cards.getRemoteBindingEpoch(card.thread_key);
    const gen = typeof card.detail.episode_gen === 'number' ? card.detail.episode_gen : 0;
    return `${card.thread_key}:ep${ep}:g${gen}`;
  };

  const clearRemoteInterruptKeysForThread = (threadKey: string): void => {
    const prefix = `${threadKey}:`;
    for (const k of [...remoteInterruptSent]) {
      if (k === threadKey || k.startsWith(prefix)) {
        remoteInterruptSent.delete(k);
      }
    }
  };

  // EventBus listener #1 & R35/R39/R40: Single-Device Interrupt Delivery with durable epoch UUID & uncertain-send reconciliation!
  const tryDeliverRemoteInterrupt = (card: Card): void => {
    if (card.state !== 'open' || card.channel !== 'interrupt' || card.detail.alert_recovered) return;
    const dedupKey = remoteInterruptKey(card);
    if (card.feishu_msg_id || remoteInterruptSent.has(dedupKey)) return;

    const target = attention.selectDeliveryTarget(undefined, now());
    if (target !== 'remote') return;

    const sentRenderSig = computeFeishuRenderSignature(card);
    const sentEpisodeGen =
      typeof card.detail.episode_gen === 'number' ? card.detail.episode_gen : undefined;
    const sentBindingEpoch = cards.getRemoteBindingEpoch(card.thread_key);

    const inflightMap = readInterruptInflightMap();
    const existingInf = inflightMap[dedupKey];
    const hadPriorUncertainAttempt = Boolean(existingInf?.uncertain);
    // R42 P1-10: A legacy parent inflight entry lacks `attemptedRenderSigs` (`!Array.isArray(...)`) and may have
    // sent a different render `B` after recording `firstRenderSig = A` -> treat legacy inflight as ambiguous!
    const hadLegacyInflightWithoutSigs =
      existingInf !== undefined && !Array.isArray(existingInf.attemptedRenderSigs);
    const firstRenderSig =
      existingInf?.firstRenderSig ??
      interruptInitialAttemptSig.get(dedupKey) ??
      sentRenderSig;
    const attemptedSigs = new Set<string>(existingInf?.attemptedRenderSigs ?? []);
    if (existingInf?.firstRenderSig) attemptedSigs.add(existingInf.firstRenderSig);
    attemptedSigs.add(sentRenderSig);
    const interruptUuid =
      existingInf?.uuid ??
      buildDeterministicInterruptUuid(
        card.thread_key,
        sentBindingEpoch,
        sentEpisodeGen ?? 0,
      );
    // R41 P1-12 & R42 P1-13: Persist `uncertain: true` BEFORE dispatching the network request AND ONLY mark
    // `remoteInterruptSent.add(dedupKey)` AFTER `writeInterruptInflightMap` succeeds so a transient SQLite write
    // error never permanently suppresses retries for the rest of the process!
    inflightMap[dedupKey] = {
      threadKey: card.thread_key,
      uuid: interruptUuid,
      firstRenderSig,
      attemptedRenderSigs: [...attemptedSigs],
      bindingEpoch: sentBindingEpoch,
      episodeGen: sentEpisodeGen,
      uncertain: true,
      snapshotCard: existingInf?.snapshotCard ?? card,
    };
    writeInterruptInflightMap(inflightMap);
    interruptInitialAttemptSig.set(dedupKey, firstRenderSig);
    remoteInterruptSent.add(dedupKey);

    track(
      (async () => {
        try {
          const sent = await notifier.sendInterruptCard(card, { uuid: interruptUuid });
          if (sent?.messageId) {
            // R41 P1-11, R42 P1-10 & R42 P1-11: Atomically bind `feishu_msg_id` (plus any compensating patch)
            // BEFORE deleting `feishu:interrupt_inflight[dedupKey]` inside ONE SQLite transaction so neither a
            // DB failure nor mid-handoff process death can ever strand a remote card unbound!
            db.transaction(() => {
              const latestInf = readInterruptInflightMap();
              const curInf = latestInf[dedupKey];
              const isLegacyInf =
                hadLegacyInflightWithoutSigs ||
                (curInf !== undefined && !Array.isArray(curInf.attemptedRenderSigs));
              const allAttempted = new Set<string>(
                curInf?.attemptedRenderSigs ?? [...attemptedSigs],
              );
              const unambiguousBaselineSig =
                !isLegacyInf && allAttempted.size <= 1 ? sentRenderSig : undefined;
              cards.attachFeishuMessage(
                card.thread_key,
                sent.messageId,
                unambiguousBaselineSig,
                sentEpisodeGen,
                sentBindingEpoch,
              );
              delete latestInf[dedupKey];
              writeInterruptInflightMap(latestInf);
            });
            interruptInitialAttemptSig.delete(dedupKey);
          } else {
            const latestInf = readInterruptInflightMap();
            if (!hadPriorUncertainAttempt) {
              delete latestInf[dedupKey];
              writeInterruptInflightMap(latestInf);
            }
            remoteInterruptSent.delete(dedupKey);
          }
        } catch {
          try {
            const latestInf = readInterruptInflightMap();
            if (latestInf[dedupKey]) {
              latestInf[dedupKey] = { ...latestInf[dedupKey]!, uncertain: true };
              writeInterruptInflightMap(latestInf);
            }
          } catch {
            // preserve existing durable cursor for retry on next tick
          }
          remoteInterruptSent.delete(dedupKey);
        }
      })(),
    );
  };

  const reconcileUncertainClosedInterruptSends = async (): Promise<void> => {
    const inflightMap = readInterruptInflightMap();
    const entries = Object.entries(inflightMap);
    if (entries.length === 0) return;
    for (const [dKey, inf] of entries) {
      if (!inf.uncertain || remoteInterruptSent.has(dKey)) continue;
      const curCard = db.getCard(inf.threadKey);
      const curEpoch = cards.getRemoteBindingEpoch(inf.threadKey);
      const isSupersededOrClosed =
        !curCard ||
        curCard.state !== 'open' ||
        curCard.detail.alert_recovered === true ||
        curEpoch !== inf.bindingEpoch ||
        (inf.episodeGen !== undefined && (curCard.detail.episode_gen ?? null) !== inf.episodeGen);
      if (!isSupersededOrClosed) continue;

      const compCard =
        cards.buildSupersededCompensatingCard(
          inf.threadKey,
          '',
          inf.bindingEpoch,
          inf.episodeGen,
        ) ?? {
          ...inf.snapshotCard,
          state: 'collapsed' as const,
          buttons: [],
          detail: {
            ...inf.snapshotCard.detail,
            collapse_reason: inf.snapshotCard.detail.collapse_reason ?? '已自动折叠',
          },
        };
      try {
        const res = await notifier.sendInterruptCard(compCard, { uuid: inf.uuid });
        if (res?.messageId) {
          db.transaction(() => {
            const latestCard = db.getCard(inf.threadKey);
            const latestEpoch = cards.getRemoteBindingEpoch(inf.threadKey);
            if (
              latestCard &&
              !latestCard.feishu_msg_id &&
              latestEpoch === inf.bindingEpoch &&
              (inf.episodeGen === undefined ||
                (latestCard.detail.episode_gen ?? null) === inf.episodeGen)
            ) {
              db.setCardFeishuMsgId(inf.threadKey, res.messageId);
            }
            cards.enqueueCompensatingPatch(res.messageId, {
              ...compCard,
              feishu_msg_id: res.messageId,
            });
            const latest = readInterruptInflightMap();
            delete latest[dKey];
            writeInterruptInflightMap(latest);
          });
          await cards.retryPendingCompensatingPatches();
        }
      } catch {
        // Keep persisted in `feishu:interrupt_inflight` for next tick!
      }
    }
  };

  bus.subscribeType('card.upsert', (ev) => {
    if (ev.card.state !== 'open' || ev.card.detail.alert_recovered) {
      clearRemoteInterruptKeysForThread(ev.card.thread_key);
      return;
    }
    tryDeliverRemoteInterrupt(ev.card);
  });

  bus.subscribeType('card.state', (ev) => {
    if (ev.state !== 'open') {
      clearRemoteInterruptKeysForThread(ev.thread_key);
    }
  });

  bus.subscribeType('whisper', (ev) => {
    track(meetingRunner.onWhisper(ev.whisper));
  });

  feishuSensor = new FeishuSensor({
    triggers,
    cmd: commandRunner,
    codex,
    codexCwd: existsSync(join(stateDir, 'ctx')) ? join(stateDir, 'ctx') : process.cwd(),
    selfUserId,
    promptsDir,
    schemasDir,
    now,
    ports: {
      getCursor: (source) => db.getCursor(source),
      setCursor: (source, cursor, updatedAt) => db.setCursor(source, cursor, updatedAt),
      getWaitByChat: (chatId) => db.listWaitsByChat(chatId)[0] ?? null,
      listWaitsByChat: (chatId) => db.listWaitsByChat(chatId),
      consumeWait: (jobId) => {
        db.deleteWait(jobId);
      },
      hasProcessedEvent: (extId) => db.getEventByExtId(extId) !== null,
      onSelfReply: async (chatId, selfMsgId, selfCreateTime, selfParentId) => {
        const openCards = db.findOpenCardsByChatId(chatId);
        let transientProbeError: Error | null = null;
        for (const c of openCards) {
          // R40 P1-21: `onSelfReply` ONLY collapses S1 Feishu reply cards anchored on a chat message —
          // NEVER S4 meeting digests, S2 SOC cards, S3 Meego cards, or S5 spec cards!
          if (c.detail.scenario && c.detail.scenario !== 's1_reply') {
            continue;
          }
          const anchorMsgId = c.detail.freshness?.after_msg_id ?? c.detail.message_id;
          if (!anchorMsgId) {
            continue;
          }
          if (selfMsgId === anchorMsgId) continue;

          const isDirectChildOfAnchor = Boolean(selfParentId && selfParentId === anchorMsgId);
          const hasValidSelfTs = selfCreateTime !== undefined && selfCreateTime > 0;
          const anchorTs =
            c.detail.source_msg_ts ??
            db.findAnchorMessageTimestamp(chatId, anchorMsgId, c.job_id);

          // R38 P1-11 & R40 P1-18: Skip strictly older self-messages ONLY when NOT an explicit child reply of `anchorMsgId`!
          if (!isDirectChildOfAnchor && hasValidSelfTs && anchorTs > 0 && selfCreateTime < anchorTs) {
            continue;
          }
          // R40 P1-18, P1-20 & R41 P1-10: Probe `hasHumanReply` whenever `selfCreateTime` is missing (`<= 0`),
          // `anchorTs === 0` (legacy `wait_reply` without `msg_create_time`), OR `selfCreateTime === anchorTs`!
          // If the probe reports `unavailable`, throw after the loop so `FeishuSensor` does NOT mark the
          // self-message processed or commit the cursor past it!
          const needsDisambiguationProbe =
            !isDirectChildOfAnchor &&
            (!hasValidSelfTs || anchorTs === 0 || selfCreateTime === anchorTs);
          if (needsDisambiguationProbe) {
            if (!freshnessProbe?.hasHumanReply) {
              transientProbeError = new Error('self_reply_freshness_probe_missing');
              continue;
            }
            const check = await freshnessProbe.hasHumanReply(chatId, anchorMsgId);
            if (typeof check === 'object' && check !== null && check.status === 'unavailable') {
              transientProbeError = new Error(check.reason ?? 'self_reply_freshness_unavailable');
              continue;
            }
            const isConfirmedStale =
              check === true ||
              (typeof check === 'object' && check !== null && check.status === 'stale');
            if (!isConfirmedStale) {
              continue;
            }
          }
          await cards.collapse(c.thread_key, '你已在飞书手动回复', {
            expectedPayloadSha: c.payload_sha,
            requireOpen: true,
          });
        }
        if (transientProbeError) {
          throw transientProbeError;
        }
      },
      // R3-16 & R4-13: Atomically claim wait `(job_id, after_msg_id)` + record event + durable job in ONE tx!
      onWaitReply: async (wait, replyText, replyMsgId, replyCreateTime) => {
        const origJob = db.getJob(wait.job_id);
        const lane: BudgetLane = origJob?.scenario === 's3_meego' ? 'fix' : 'reply';
        const scenario: JobScenario = origJob?.scenario ?? 's1_reply';
        const waitJobId = `wait_${wait.job_id}_${replyMsgId}`;
        const hasValidReplyTs = typeof replyCreateTime === 'number' && replyCreateTime > 0;
        const effectiveEventTs = hasValidReplyTs ? replyCreateTime : now();
        const work: PendingJobWork = {
          kind: 'wait_reply',
          wait,
          replyText,
          replyMsgId,
          ...(hasValidReplyTs ? { replyCreateTime } : {}),
          replyRev: 1,
        };

        let collapsedSupersededCard: Card | null = null;
        const collapseReason = '收到补充回复，正在重新生成草稿';
        const inserted = db.transaction(() => {
          const extId = `wait_reply:${wait.job_id}:${replyMsgId}`;
          if (db.getEventByExtId(extId)) return false;

          const existingCont = db.findActiveWaitContinuation(wait.job_id, wait.after_msg_id);
          if (existingCont) {
            const evRes = db.insertEvent({
              source: 'feishu',
              ext_id: extId,
              chat_id: wait.chat_id,
              sender_id: wait.target_user ?? 'reporter',
              kind: 'wait_reply',
              fp: null,
              score: 0,
              channel: 'decide',
              payload: {
                wait_job_id: wait.job_id,
                reply_msg_id: replyMsgId,
                ...(hasValidReplyTs ? { msg_create_time: replyCreateTime } : {}),
                text: replyText,
                combined_into_job_id: existingCont.id,
              },
              received_at: effectiveEventTs,
            });
            if (!evRes.inserted) return false;
            const prevWork = existingCont.result?.pending_work as
              | (Extract<PendingJobWork, { kind: 'wait_reply' }> & { extraReplyMsgIds?: string[] })
              | undefined;
            if (prevWork && prevWork.kind === 'wait_reply') {
              const combinedText = prevWork.replyText
                ? `${prevWork.replyText}\n${replyText}`
                : replyText;
              const extraIds = Array.isArray(prevWork.extraReplyMsgIds)
                ? [...prevWork.extraReplyMsgIds, replyMsgId]
                : [replyMsgId];
              const nextRev =
                (typeof prevWork.replyRev === 'number' && Number.isFinite(prevWork.replyRev)
                  ? prevWork.replyRev
                  : 1) + 1;
              // R41 P1-09: Keep `(latestReplyMsgId, latestReplyCreateTime)` coupled to the reply with the
              // MAXIMUM causal timestamp so a delayed older clarification (`B@300` merged after `A@500`) or
              // an undated reply NEVER moves the anchor backwards or inherits another message's timestamp!
              const prevAnchorId = prevWork.latestReplyMsgId ?? prevWork.replyMsgId;
              const prevAnchorTs = prevWork.latestReplyCreateTime ?? prevWork.replyCreateTime ?? 0;
              let nextAnchorId = prevAnchorId;
              let nextAnchorTs: number | undefined = prevAnchorTs > 0 ? prevAnchorTs : undefined;
              if (hasValidReplyTs) {
                if (replyCreateTime >= prevAnchorTs) {
                  nextAnchorId = replyMsgId;
                  nextAnchorTs = replyCreateTime;
                }
              } else if (prevAnchorTs <= 0) {
                nextAnchorId = replyMsgId;
                nextAnchorTs = undefined;
              }
              const nextPendingWork: Extract<PendingJobWork, { kind: 'wait_reply' }> & {
                extraReplyMsgIds?: string[];
              } = {
                ...prevWork,
                replyText: combinedText,
                extraReplyMsgIds: extraIds,
                latestReplyMsgId: nextAnchorId,
                latestReplyCreateTime: nextAnchorTs,
                replyRev: nextRev,
              };
              if (nextAnchorTs === undefined) {
                delete nextPendingWork.latestReplyCreateTime;
              }
              db.mergeJobResult(
                existingCont.id,
                {
                  pending_work: nextPendingWork,
                },
                now(),
              );
            }
            const targetThreadKey = origJob?.thread_key ?? existingCont.thread_key;
            const openCard = db.getCard(targetThreadKey);
            // R42 P1-07: Only collapse `openCard` if it is STILL owned by `wait.job_id` — NEVER collapse an
            // independent newer draft `B` that was already published on the same `thread_key`!
            if (openCard && openCard.state === 'open' && openCard.job_id === wait.job_id) {
              db.cancelPendingDecisions(targetThreadKey, collapseReason);
              const collapsed = db.updateCardState(
                targetThreadKey,
                'collapsed',
                { collapse_reason: collapseReason },
                now(),
                undefined,
                undefined,
                true,
              );
              if (collapsed.updated) {
                collapsedSupersededCard = collapsed.card;
              }
            }
            return false;
          }

          const claimed = db.claimWaitContinuation(
            wait.job_id,
            wait.after_msg_id,
            waitJobId,
            replyMsgId,
            now(),
          );
          if (!claimed) return false;
          const evRes = db.insertEvent({
            source: 'feishu',
            ext_id: extId,
            chat_id: wait.chat_id,
            sender_id: wait.target_user ?? 'reporter',
            kind: 'wait_reply',
            fp: null,
            score: 0,
            channel: 'decide',
            payload: {
              wait_job_id: wait.job_id,
              reply_msg_id: replyMsgId,
              ...(hasValidReplyTs ? { msg_create_time: replyCreateTime } : {}),
              text: replyText,
            },
            received_at: effectiveEventTs,
          });
          if (!evRes.inserted) {
            db.releaseWaitContinuation(wait.job_id, wait.after_msg_id, waitJobId);
            return false;
          }
          db.createJob({
            id: waitJobId,
            scenario,
            fp: null,
            thread_key: origJob?.thread_key ?? `feishu:${wait.chat_id}`,
            service: origJob?.service ?? null,
            worktree: origJob?.worktree ?? null,
            state: 'queued',
            round: 0,
            codex_thread: origJob?.codex_thread ?? null,
            heartbeat_at: now(),
            result: { pending_work: work, lane, checkpoint: 'queued' },
            created_at: now(),
          });
          return true;
        });

        if (collapsedSupersededCard) {
          const cc = collapsedSupersededCard as Card;
          bus.emit({
            type: 'card.state',
            thread_key: cc.thread_key,
            state: 'collapsed',
            reason: collapseReason,
          });
          bus.emit({ type: 'card.upsert', card: cc });
          if (cc.feishu_msg_id) {
            void cards.scheduleFeishuPatch(cc.feishu_msg_id, cc.thread_key);
          }
        }

        if (inserted) {
          persistAndEnqueueJob({
            id: waitJobId,
            lane,
            scenario,
            threadKey: origJob?.thread_key ?? `feishu:${wait.chat_id}`,
            work,
            skipCreate: true,
          });
        }
      },
      // R3-05 & R4-03: Commit SOC dedup event, fingerprint transition, immediate open-card invalidation + pending cancellation, AND pending work in ONE atomic SQLite transaction!
      onSocAlert: async (alert) => {
        const rawFp = gate.computeSocFingerprint({
          rule_id: alert.rule_id,
          service: alert.service,
          error: alert.error,
        });
        const ts = now();

        type SocTxOutcome =
          | { kind: 'duplicate' }
          | {
              kind: 'recovered';
              recoveredFps: string[];
              recoveryJobs: Array<{ jobId: string; fp: string; work: PendingJobWork }>;
              invalidatedCards: Card[];
            }
          | {
              kind: 'claim';
              fp: string;
              jobId: string;
              episodeGen: number;
              work: PendingJobWork;
              effectiveAlert: ParsedSocAlert;
            }
          | { kind: 'merge'; fp: string; hits: number; episodeGen: number; effectiveAlert: ParsedSocAlert }
          | { kind: 'wait'; fp: string; effectiveAlert: ParsedSocAlert };

        const txOutcome = db.transaction((): SocTxOutcome => {
          const preActiveRuleSvcCount =
            alert.recovered && (!alert.error || !alert.error.trim())
              ? db.countActiveSocFingerprintsByRuleAndService(alert.rule_id, alert.service)
              : 0;
          const targetFps = alert.recovered
            ? gate.resolveSocRecoveryFingerprints(alert)
            : [rawFp];
          const primaryFp = targetFps[0] ?? rawFp;

          // R35 P1-1: Check causal staleness BEFORE inserting into `events` so rejected out-of-order
          // alerts are stored as `soc_alert_stale` / `soc_recovered_stale` (preserving `ext_id` dedup
          // without polluting `kind = 'soc_alert'` / `'soc_recovered'`)!
          let isStaleFiring = false;
          if (!alert.recovered) {
            const preFiringRec = db.getFingerprint(rawFp);
            const ruleSvcRecWm = db.getRuleServiceRecoveryWatermark(alert.rule_id, alert.service);
            const lastRecoveredAt = Math.max(Number(preFiringRec?.max_recovered_at ?? 0) || 0, ruleSvcRecWm);
            if (alert.received_at > 0 && lastRecoveredAt > 0 && alert.received_at < lastRecoveredAt) {
              isStaleFiring = true;
            }
          }

          const evRes = db.insertEvent({
            source: 'soc',
            ext_id: alert.message_id,
            chat_id: alert.chat_id,
            sender_id: 'soc',
            kind: alert.recovered ? 'soc_recovered' : isStaleFiring ? 'soc_alert_stale' : 'soc_alert',
            fp: primaryFp,
            score: alert.is_p0 ? 18 : 6,
            channel: alert.is_p0 ? 'interrupt' : 'decide',
            payload: alert as unknown as Record<string, unknown>,
            received_at: alert.received_at,
          });
          if (!evRes.inserted || isStaleFiring) {
            return { kind: 'duplicate' };
          }

          if (alert.recovered) {
            const isErrorlessRecovery = !alert.error || !alert.error.trim();
            const candidates = new Map<string, Card>();
            const invalidatedCards: Card[] = [];
            const recoveryJobs: Array<{ jobId: string; fp: string; work: PendingJobWork }> = [];
            const appliedFps: string[] = [];

            for (const targetFp of targetFps) {
              const preRec = db.getFingerprint(targetFp);
              const firingReceivedAt =
                Number(preRec?.max_firing_at || 0) || Number(preRec?.payload?.received_at || 0) || 0;
              // R31 P0-5, R32 P0-4, R33 P0-2, R40 P0-09 & R41 P0-04:
              // - An undated (`<= 0`) error-less recovery has ZERO causal evidence and MUST NEVER cancel ANY
              //   active episode (dated OR undated)!
              // - On a dated active episode (`firingReceivedAt > 0`), NEVER allow an undated or older recovery!
              if (
                (isErrorlessRecovery && alert.received_at <= 0) ||
                (preRec &&
                  firingReceivedAt > 0 &&
                  (alert.received_at <= 0 || alert.received_at < firingReceivedAt))
              ) {
                continue;
              }

              appliedFps.push(targetFp);
              gate.cancelFingerprint(targetFp, ts, undefined, alert.received_at);
              const fpRec = db.getFingerprint(targetFp);
              const existingHits = fpRec?.hits ?? 0;
              const recoveryGen = fpRec?.episode_gen;
              const recoveredAt = fpRec?.recovered_at ?? ts;

              candidates.clear();
              const directCard = db.getCard(`soc:${targetFp}`);
              if (directCard && directCard.state === 'open') {
                candidates.set(directCard.thread_key, directCard);
              }
              for (const c of db.findOpenCardsByAlertFp(targetFp)) {
                candidates.set(c.thread_key, c);
              }
              for (const c of candidates.values()) {
                db.cancelPendingDecisions(c.thread_key, '告警已自动恢复');
                const upd = db.updateCardState(
                  c.thread_key,
                  'collapsed',
                  {
                    alert_recovered: true,
                    collapse_reason: '告警已自动恢复',
                    ...(recoveryGen !== undefined ? { recovery_gen: recoveryGen } : {}),
                    recovered_at: recoveredAt,
                  },
                  ts,
                  undefined,
                  c.payload_sha,
                  true,
                );
                if (upd.updated && upd.card) {
                  invalidatedCards.push(upd.card);
                }
              }

              const recJobId = `s2_rec_${targetFp}_${ts}`;
              const work: PendingJobWork = {
                kind: 's2_soc_recovered',
                fp: targetFp,
                mergedHits: existingHits,
                alert,
                recoveryGen,
                recoveredAt,
              };
              db.createJob({
                id: recJobId,
                scenario: 's2_soc',
                fp: targetFp,
                thread_key: `soc:${targetFp}`,
                service: null,
                worktree: null,
                state: 'queued',
                round: 0,
                codex_thread: null,
                heartbeat_at: ts,
                result: { pending_work: work, lane: 'fix', checkpoint: 'queued' },
                created_at: ts,
              });
              recoveryJobs.push({ jobId: recJobId, fp: targetFp, work });
            }

            // R39 P0-06/P0-07 & R40 P0-05/P0-06/P0-09: ONLY advance `(rule_id, service)` recovery watermark AFTER
            // verifying positive `received_at`, valid `(rule_id, service)` (`recordRuleServiceRecoveryWatermark` -> `true`),
            // and NO newer known firing across BOTH `fingerprints` AND `events`!
            let recordedPreArrivalWatermark = false;
            if (isErrorlessRecovery && alert.received_at > 0) {
              if (preActiveRuleSvcCount === 1 && appliedFps.length > 0) {
                db.recordRuleServiceRecoveryWatermark(alert.rule_id, alert.service, alert.received_at, ts);
              } else if (preActiveRuleSvcCount === 0) {
                const maxKnownFiring = db.getMaxFiringTimestampForRuleService(
                  alert.rule_id,
                  alert.service,
                );
                if (maxKnownFiring <= alert.received_at) {
                  recordedPreArrivalWatermark = db.recordRuleServiceRecoveryWatermark(
                    alert.rule_id,
                    alert.service,
                    alert.received_at,
                    ts,
                  );
                }
              }
            }

            if (appliedFps.length === 0 && !recordedPreArrivalWatermark && evRes.id !== undefined) {
              // R38 P0-5 & R39 P0-06/P0-07: Mark rejected out-of-order / ambiguous recoveries as `soc_recovered_stale`!
              db.raw()
                .prepare("UPDATE events SET kind = 'soc_recovered_stale' WHERE id = ?")
                .run(evRes.id);
            }

            return {
              kind: 'recovered',
              recoveredFps: appliedFps,
              recoveryJobs,
              invalidatedCards,
            };
          }

          // R32 P1-2 & R34 P1-1: Drop out-of-order delayed firing messages older than the latest applied
          // exact-fingerprint OR error-less `(rule_id, service)` recovery watermark!
          const preFiringRec = db.getFingerprint(rawFp);
          const ruleSvcRecWm = db.getRuleServiceRecoveryWatermark(alert.rule_id, alert.service);
          const lastRecoveredAt = Math.max(Number(preFiringRec?.max_recovered_at ?? 0) || 0, ruleSvcRecWm);
          if (
            alert.received_at > 0 &&
            lastRecoveredAt > 0 &&
            alert.received_at < lastRecoveredAt
          ) {
            return { kind: 'duplicate' };
          }

          const claimedJobId = `s2_${rawFp}_${ts}`;
          const decision = gate.ingestAlert({
            fp: rawFp,
            jobId: claimedJobId,
            scenario: 's2_soc',
            payload: alert as unknown as Record<string, unknown>,
            now: ts,
          });

          const latestFpPayload = db.getFingerprint(rawFp)?.payload;
          const effectiveAlert =
            latestFpPayload && typeof latestFpPayload.rule_id === 'string'
              ? (latestFpPayload as unknown as ParsedSocAlert)
              : alert;

          if (decision.action === 'claim') {
            const work: PendingJobWork = {
              kind: 's2_soc',
              fp: rawFp,
              episodeGen: decision.episodeGen,
              mergedHits: decision.hits,
              alert: effectiveAlert,
            };
            db.createJob({
              id: decision.jobId,
              scenario: 's2_soc',
              fp: rawFp,
              thread_key: `soc:${rawFp}`,
              service: null,
              worktree: null,
              state: 'queued',
              round: 0,
              codex_thread: null,
              heartbeat_at: ts,
              result: { pending_work: work, lane: 'fix', checkpoint: 'queued' },
              created_at: ts,
            });
            return {
              kind: 'claim',
              fp: rawFp,
              jobId: decision.jobId,
              episodeGen: decision.episodeGen,
              work,
              effectiveAlert,
            };
          }
          if (decision.action === 'merge') {
            return {
              kind: 'merge',
              fp: rawFp,
              hits: decision.hits,
              episodeGen: decision.episodeGen,
              effectiveAlert,
            };
          }
          return { kind: 'wait', fp: rawFp, effectiveAlert };
        });

        if (txOutcome.kind === 'duplicate' || txOutcome.kind === 'wait') {
          if (txOutcome.kind === 'wait') {
            recoveredAlertFps.delete(txOutcome.fp);
            pendingSocAlerts.set(txOutcome.fp, txOutcome.effectiveAlert);
          }
          return;
        }

        if (txOutcome.kind === 'merge') {
          recoveredAlertFps.delete(txOutcome.fp);
          pendingSocAlerts.set(txOutcome.fp, txOutcome.effectiveAlert);
          const mergedIsP0 = Boolean(
            txOutcome.effectiveAlert.is_p0 ||
              gate.isP0Alert({
                rule_id: txOutcome.effectiveAlert.rule_id,
                rate_per_min: txOutcome.effectiveAlert.rate_per_min ?? undefined,
              }),
          );
          if (mergedIsP0) {
            const fpOwner = db.getFingerprint(rawFp)?.inflight_job ?? null;
            if (fpOwner) {
              const deferredOwnerJob = db.getJob(fpOwner);
              const deferredPw = deferredOwnerJob?.result?.pending_work as PendingJobWork | undefined;
              if (
                deferredOwnerJob?.state === 'queued' ||
                deferredOwnerJob?.state === 'running'
              ) {
                let promotedWork: PendingJobWork | null = null;
                let expectedGen: number | undefined;
                if (
                  deferredPw?.kind === 's2_soc' &&
                  gate.verifyOwner(rawFp, fpOwner, deferredPw.episodeGen)
                ) {
                  expectedGen = deferredPw.episodeGen;
                  promotedWork = {
                    ...deferredPw,
                    mergedHits: txOutcome.hits,
                    alert: { ...txOutcome.effectiveAlert, is_p0: true },
                  };
                } else if (
                  deferredPw?.kind === 'repo_bound' &&
                  deferredPw.resume.scenario === 's2_soc'
                ) {
                  // R42 P0-09: Promote cap-deferred `repo_bound(s2_soc)` owners immediately on P0 escalation!
                  const rawP = deferredPw.resume.payload ?? {};
                  expectedGen = extractExpectedEpisodeGen(rawP);
                  if (gate.verifyOwner(rawFp, fpOwner, expectedGen)) {
                    const escalatedAlert = { ...txOutcome.effectiveAlert, is_p0: true };
                    const nextPayload: Record<string, unknown> =
                      rawP.alert && typeof rawP.alert === 'object'
                        ? {
                            ...rawP,
                            mergedHits: txOutcome.hits,
                            is_p0: true,
                            alert: escalatedAlert,
                          }
                        : {
                            ...rawP,
                            ...escalatedAlert,
                            fp: rawFp,
                            episode_gen: expectedGen,
                            mergedHits: txOutcome.hits,
                          };
                    promotedWork = {
                      ...deferredPw,
                      resume: {
                        ...deferredPw.resume,
                        payload: nextPayload,
                      },
                    };
                  }
                }
                if (promotedWork) {
                  db.mergeJobResult(
                    fpOwner,
                    { pending_work: promotedWork, checkpoint: 'promoted_p0_immediate' },
                    now(),
                  );
                  // R41 P0-09 & R42 P0-09: Release any reserved non-P0 budget slot even if ALREADY in `scheduledJobIds`!
                  const freedSlot = scheduledBudgetedJobIds.delete(fpOwner);
                  if (!scheduledJobIds.has(fpOwner)) {
                    persistAndEnqueueJob({
                      id: fpOwner,
                      lane: 'fix',
                      scenario: 's2_soc',
                      threadKey: deferredOwnerJob.thread_key,
                      fp: rawFp,
                      episodeGen: expectedGen,
                      work: promotedWork,
                      skipCreate: true,
                    });
                  } else if (freedSlot) {
                    drainDeferredBudgetedQueue(now(), fpOwner);
                  }
                }
              }
            }
          }
          const openSocCards = db.findOpenCardsByAlertFp(rawFp);
          for (const card of openSocCards) {
            // R38 P1-9: Never merge Generation 2's hit count or P0 channel onto Generation 1's open diagnosis card!
            if (
              card.detail.alert_recovered ||
              (typeof card.detail.episode_gen === 'number' &&
                card.detail.episode_gen !== txOutcome.episodeGen) ||
              (card.detail.episode_gen === undefined && txOutcome.episodeGen > 1)
            ) {
              continue;
            }
            const existingLines = [...card.lines];
            const mergeSuffix = `（+${txOutcome.hits} 已合并）`;
            if (existingLines[0] && !existingLines[0].includes('已合并')) {
              existingLines[0] = `${existingLines[0]}${mergeSuffix}`;
            } else if (existingLines[0]) {
              existingLines[0] = existingLines[0].replace(/（\+\d+ 已合并）/, mergeSuffix);
            }
            cards.upsertSync({
              thread_key: card.thread_key,
              job_id: card.job_id,
              type: card.type,
              channel: mergedIsP0 ? 'interrupt' : card.channel,
              lines: existingLines,
              buttons: card.buttons,
              links: card.links,
              codex_thread: card.codex_thread,
              detail: { ...card.detail, merged_hits: txOutcome.hits },
            });
          }
          return;
        }

        if (txOutcome.kind === 'recovered') {
          for (const recFp of txOutcome.recoveredFps) {
            recoveredAlertFps.add(recFp);
            pendingSocAlerts.delete(recFp);
          }
          for (const inv of txOutcome.invalidatedCards) {
            bus.emit({
              type: 'card.state',
              thread_key: inv.thread_key,
              state: 'collapsed',
              reason: '告警已自动恢复',
            });
            bus.emit({ type: 'card.upsert', card: inv });
            if (inv.feishu_msg_id) {
              void cards.scheduleFeishuPatch(inv.feishu_msg_id, inv.thread_key);
            }
          }
          for (const recJob of txOutcome.recoveryJobs) {
            persistAndEnqueueJob({
              id: recJob.jobId,
              lane: 'fix',
              scenario: 's2_soc',
              threadKey: `soc:${recJob.fp}`,
              work: recJob.work,
              skipCreate: true,
            });
          }
          return;
        }

        if (txOutcome.kind === 'claim') {
          recoveredAlertFps.delete(txOutcome.fp);
          pendingSocAlerts.set(txOutcome.fp, txOutcome.effectiveAlert);
          persistAndEnqueueJob({
            id: txOutcome.jobId,
            lane: 'fix',
            scenario: 's2_soc',
            threadKey: `soc:${txOutcome.fp}`,
            fp: txOutcome.fp,
            episodeGen: txOutcome.episodeGen,
            work: txOutcome.work,
            skipCreate: true,
          });
          return;
        }
      },
      onMeegoPush: async (push) => {
        const decision = attention.evaluate({
          intent: 'decision',
          policyKey: `meego:${push.item_id}`,
          now: now(),
        });
        attention.recordChannelEvent(decision.channel, { now: now() });
        // R39 P1-14: Include `push.message_id` in `canonicalJobId` so two distinct Meego messages for the
        // same `item_id` within the same millisecond NEVER overwrite each other in `jobs`!
        const canonicalJobId = `s3_${push.item_id}_${push.message_id}_${now()}`;
        const work: PendingJobWork = {
          kind: 's3_meego',
          push,
          channel: decision.channel,
        };
        // R38 P0-7: Always durably record `events` + `queued` `jobs` even when `daily_codex_cap` is exhausted
        // so incoming work is NEVER dropped while advancing the Feishu cursor!
        const inserted = db.transaction(() => {
          const evRes = db.insertEvent({
            source: 'meego',
            ext_id: push.message_id,
            chat_id: push.chat_id,
            sender_id: 'meego',
            kind: 'meego_push',
            fp: `meego:${push.item_id}`,
            score: decision.score,
            channel: decision.channel,
            payload: push as unknown as Record<string, unknown>,
            received_at: push.received_at,
          });
          if (!evRes.inserted) return false;
          db.createJob({
            id: canonicalJobId,
            scenario: 's3_meego',
            fp: `meego:${push.item_id}`,
            thread_key: `meego:${push.item_id}`,
            service: null,
            worktree: null,
            state: 'queued',
            round: 0,
            codex_thread: null,
            heartbeat_at: now(),
            result: { pending_work: work, lane: 'fix', checkpoint: 'queued' },
            created_at: now(),
          });
          return true;
        });
        if (inserted) {
          const budget = gate.checkBudget('fix', now());
          if (budget.allowed || !budget.reason?.startsWith('daily_codex_cap')) {
            persistAndEnqueueJob({
              id: canonicalJobId,
              lane: 'fix',
              scenario: 's3_meego',
              threadKey: `meego:${push.item_id}`,
              work,
              skipCreate: true,
            });
          }
        }
      },
      onReplyMessage: async (msg) => {
        if (msg.sender_id && msg.sender_name) {
          memory.registerLabel(msg.sender_id, msg.sender_name);
          if (msg.chat_type === 'p2p' && msg.chat_id) {
            memory.registerLabel(msg.chat_id, msg.sender_name);
          }
        }
        const ignoreCheck = gate.shouldIgnoreMessage({
          text: msg.text,
          isSelf: Boolean(selfUserId) && msg.sender_id === selfUserId,
        });
        if (ignoreCheck.ignore) return;

        const decision = attention.evaluate({
          senderId: msg.sender_id,
          isBoss: msg.is_boss,
          isVip: msg.is_vip,
          intent: mapIntentHint(msg.intent_hint),
          ddlHours: msg.urgency_hint === 2 ? 2 : undefined,
          policyKey: `feishu:${msg.sender_id}`,
          now: now(),
        });

        attention.recordChannelEvent(decision.channel, { now: now() });

        if (decision.channel === 'silent') {
          db.insertEvent({
            source: 'feishu',
            ext_id: msg.ext_id,
            chat_id: msg.chat_id,
            sender_id: msg.sender_id,
            kind: 'reply',
            fp: null,
            score: decision.score,
            channel: decision.channel,
            payload: msg as unknown as Record<string, unknown>,
            received_at: msg.received_at,
          });
          return;
        }

        const canonicalJobId = `s1_${msg.message_id}_${now()}`;
        const work: PendingJobWork = {
          kind: 's1_reply',
          msg,
          channel: decision.channel,
          why: decision.reasons.join(' · '),
          wouldInterrupt: decision.wouldInterrupt,
          calibrationPending: decision.calibrationPending,
        };
        const inserted = db.transaction(() => {
          const evRes = db.insertEvent({
            source: 'feishu',
            ext_id: msg.ext_id,
            chat_id: msg.chat_id,
            sender_id: msg.sender_id,
            kind: 'reply',
            fp: null,
            score: decision.score,
            channel: decision.channel,
            payload: msg as unknown as Record<string, unknown>,
            received_at: msg.received_at,
          });
          if (!evRes.inserted) return false;
          db.createJob({
            id: canonicalJobId,
            scenario: 's1_reply',
            fp: null,
            thread_key: `feishu:${msg.chat_id}`,
            service: null,
            worktree: null,
            state: 'queued',
            round: 0,
            codex_thread: null,
            heartbeat_at: now(),
            result: { pending_work: work, lane: 'reply', checkpoint: 'queued' },
            created_at: now(),
          });
          return true;
        });

        if (inserted) {
          const budget = gate.checkBudget('reply', now());
          if (budget.allowed || !budget.reason?.startsWith('daily_codex_cap')) {
            persistAndEnqueueJob({
              id: canonicalJobId,
              lane: 'reply',
              scenario: 's1_reply',
              threadKey: `feishu:${msg.chat_id}`,
              work,
              skipCreate: true,
            });
          }
        }
      },
      // R3-15: Persist EXACT `star:<message_id>` dedup key and create/enqueue S5 job ONLY if newly inserted!
      onStarHandoff: async (msg) => {
        const starDedupKey = `star:${msg.message_id}`;
        const title = msg.text.replace(/\s+/g, ' ').trim().slice(0, 40) || '飞书星标需求';
        const canonicalJobId = `s5_star_${msg.message_id}`;
        const work: PendingJobWork = {
          kind: 'star_handoff',
          title,
          description: msg.text,
          rawMessageId: msg.message_id,
        };
        const inserted = db.transaction(() => {
          const evRes = db.insertEvent({
            source: 'feishu',
            ext_id: starDedupKey,
            chat_id: msg.chat_id,
            sender_id: msg.sender_id,
            kind: 'star_handoff',
            fp: null,
            score: 9,
            channel: 'decide',
            payload: { ...(msg as unknown as Record<string, unknown>), raw_message_id: msg.message_id },
            received_at: msg.received_at,
          });
          if (!evRes.inserted) return false;
          db.createJob({
            id: canonicalJobId,
            scenario: 's5_spec',
            fp: null,
            thread_key: `spec:${canonicalJobId}`,
            service: null,
            worktree: null,
            state: 'queued',
            round: 0,
            codex_thread: null,
            heartbeat_at: now(),
            result: { pending_work: work, lane: 'grill', checkpoint: 'queued' },
            created_at: now(),
          });
          return true;
        });
        if (inserted) {
          persistAndEnqueueJob({
            id: canonicalJobId,
            lane: 'grill',
            scenario: 's5_spec',
            threadKey: `spec:${canonicalJobId}`,
            work,
            skipCreate: true,
          });
        }
      },
    },
  });

  // R3-32: Route LarkWsSensor patches through CardStore's serialized per-message canonical patch queue!
  wsNotifier = {
    sendInterruptCard: (card) => notifier.sendInterruptCard(card),
    patchCard: async (messageId, card) => cards.patchFromCanonical(card.thread_key, messageId),
    sendWatchNudge: (text) => notifier.sendWatchNudge(text),
    sendDigestMessage: (lines) => notifier.sendDigestMessage(lines),
    ...(notifier.sendTwinReply
      ? { sendTwinReply: (text, opts) => notifier.sendTwinReply!(text, opts) }
      : {}),
    ...(notifier.sendCardToChat
      ? { sendCardToChat: (card, chatId) => notifier.sendCardToChat!(card, chatId) }
      : {}),
    ...(notifier.addMessageReaction
      ? {
          addMessageReaction: (messageId, emojiType) =>
            notifier.addMessageReaction!(messageId, emojiType),
        }
      : {}),
    ...(notifier.getMessageDetail
      ? { getMessageDetail: (messageId) => notifier.getMessageDetail!(messageId) }
      : {}),
  };

  memory = new MemoryManager({
    stateDir,
    cmd: commandRunner,
    scanRoots: options.scanRoots,
    now,
  });

  if (memory.applyRepoBindingsFromMemory(repos)) {
    router.updateConfig(repos);
    executor.updateRepos(repos);
  }

  syncSensorTiersFromMemory = (): void => {
    const tiers = memory.getContactTiers();
    const hints = new Set<string>();
    for (const svc of repos.services) {
      hints.add(svc.id);
      for (const kw of svc.match.keywords ?? []) hints.add(kw);
      for (const asvc of svc.match.alert_services ?? []) hints.add(asvc);
    }
    feishuSensor.setContactTiers({
      watchedChats: tiers.watchedChats,
      mutedChats: tiers.mutedChats,
      alertChats: tiers.alertChats,
      serviceHints: hints,
    });
  };
  syncSensorTiersFromMemory();

  const emitEnrichedJob = (job: JobRecord): void => {
    const displayTitle = formatJobDisplayTitle(job);
    const enriched: JobRecord = {
      ...job,
      result: { ...(job.result ?? {}), display_title: displayTitle },
    };
    bus.emit({ type: 'job.update', job: enriched });
  };

  const inFlightFeishuCardPushes = new Map<string, Promise<void>>();

  /**
   * P0-4: Per-`thread_key` serialized Feishu card push deduplicator shared by BOTH
   * `notifyJobMilestone` and `TwinAgent.deliverFeishuReplyIfNeeded`, guaranteeing a card
   * is NEVER double-sent to Feishu 1v1 even under concurrent un-awaited milestone callbacks!
   */
  const pushCardToFeishuOnce = async (card: Card, chatId?: string): Promise<void> => {
    if (!wsNotifier) return;
    const key = card.thread_key;
    const prev = inFlightFeishuCardPushes.get(key) ?? Promise.resolve();
    let releaseSelf!: () => void;
    const selfGate = new Promise<void>((r) => {
      releaseSelf = r;
    });
    const chained = prev.then(() => selfGate);
    inFlightFeishuCardPushes.set(key, chained);
    try {
      await prev;
      const latest = cards.get(key) ?? card;
      if (latest.state !== 'open' || latest.feishu_msg_id) {
        return;
      }
      const sent = wsNotifier.sendCardToChat
        ? await wsNotifier.sendCardToChat(latest, chatId)
        : await wsNotifier.sendInterruptCard(latest);
      if (sent?.messageId) {
        db.setCardFeishuMsgId(key, sent.messageId);
      }
    } finally {
      releaseSelf();
      if (inFlightFeishuCardPushes.get(key) === chained) {
        inFlightFeishuCardPushes.delete(key);
      }
    }
  };

  emitS3MeegoMilestone = async (
    jobId: string,
    meegoRes: Awaited<ReturnType<FixJobRunner['runMeegoBug']>>,
  ): Promise<void> => {
    if (
      meegoRes.status === 'ask' ||
      meegoRes.status === 'choose' ||
      meegoRes.status === 'unmatched_repo'
    ) {
      await notifyJobMilestone(
        jobId,
        'needs_input',
        meegoRes.card?.lines[0] ?? '需要你的确认',
        meegoRes.card,
      );
    } else if (meegoRes.status === 'ready') {
      await notifyJobMilestone(
        jobId,
        'completed',
        meegoRes.card?.lines[0] ?? '修复分支与确认卡已就绪',
        meegoRes.card,
      );
    } else if (meegoRes.status === 'failed' || meegoRes.status === 'report') {
      await notifyJobMilestone(
        jobId,
        'failed',
        meegoRes.failureReason ?? meegoRes.error ?? meegoRes.card?.lines[0] ?? '自动修复受阻',
        meegoRes.card,
      );
    }
  };

  notifyJobMilestone = async (
    jobId: string,
    phase: 'started' | 'needs_input' | 'completed' | 'failed',
    summaryLine: string,
    card?: Card,
  ): Promise<void> => {
    const job = db.getJob(jobId);
    if (!job) return;
    const dedupKey = `job:milestone:${jobId}:${phase}:${card?.payload_sha ?? 'none'}`;
    if (db.getCursor(dedupKey)) return;
    const ts = now();
    db.setCursor(dedupKey, String(ts), ts);

    const displayTitle = formatJobDisplayTitle(job);
    const origin = job.result?.origin as JobOrigin | undefined;

    // P1-5: Surface background job milestones/completions back into chief conversation
    if (phase === 'needs_input' || phase === 'completed' || phase === 'failed') {
      const icon = phase === 'completed' ? '✅' : phase === 'failed' ? '⚠️' : '❓';
      const sysMsg: TwinChatMessage = {
        id: `msg_${ts}_${randomUUID().slice(0, 8)}`,
        session_key: 'twin:chief',
        role: 'system',
        content: `${icon} 后台任务「${displayTitle}」：${summaryLine}`,
        via: 'routine',
        ...(card ? { card_keys: [card.thread_key] } : {}),
        job_ids: [jobId],
        created_at: ts,
      };
      db.appendTwinMessage(sysMsg);
      bus.emit({ type: 'twin.message', message: sysMsg });
    }

    // P0-4: Push milestone progress + decision cards back to originating Feishu 1v1 thread
    if (origin?.via === 'feishu' && wsNotifier) {
      const statusText =
        phase === 'started'
          ? `⚙ 已开工：${displayTitle}（${summaryLine}）`
          : phase === 'needs_input'
            ? `❓ ${displayTitle} 需要你确认：${summaryLine}`
            : phase === 'completed'
              ? `✅ ${displayTitle} 已完成：${summaryLine}`
              : `⚠️ ${displayTitle} 受阻：${summaryLine}`;
      try {
        await wsNotifier.sendTwinReply?.(statusText, {
          chatId: origin.chat_id,
          replyToMsgId: origin.reply_to,
        });
        if (card && card.state === 'open') {
          await pushCardToFeishuOnce(card, origin.chat_id);
        }
      } catch {
        // Best-effort milestone notification
      }
    }
  };

  const stewardRunner = new StewardJobRunner({
    triggers,
    codex,
    cmd: commandRunner,
    vendorDir,
    ctxDir: join(stateDir, 'ctx'),
    cwd: repoRoot,
    now,
    ports: {
      upsertCard: async (input) => {
        const saved = await cards.upsert(input);
        if (saved.job_id) {
          const phase =
            saved.type === 'report'
              ? 'failed'
              : saved.type === 'choose' || saved.type === 'ask'
                ? 'needs_input'
                : 'completed';
          await notifyJobMilestone(saved.job_id, phase, saved.lines[0] ?? '方案已就绪', saved);
        }
        return saved;
      },
      createJob: (job) => {
        db.createJob(job);
        emitEnrichedJob(job);
        track(notifyJobMilestone(job.id, 'started', '正在拉取文档/工单/群聊上下文'));
      },
      updateJob: (id, patch) => {
        db.updateJob(id, patch);
        const updated = db.getJob(id);
        if (updated) emitEnrichedJob(updated);
      },
    },
  });

  const launchStewardAsync = async (payload: {
    title: string;
    source_url?: string;
    chat_id?: string;
    chat_name?: string;
    description?: string;
    origin?: JobOrigin;
  }): Promise<{ job_id: string; thread_key: string }> => {
    const jobId = `s6_${now()}_${Math.random().toString(36).slice(2, 7)}`;
    const threadKey = `steward:${jobId}`;
    track(
      stewardRunner
        .run({ ...payload, job_id: jobId })
        .then(() => {})
        .catch(() => {}),
    );
    return { job_id: jobId, thread_key: threadKey };
  };

  const runtimeShim = new SentinelShimManager(stateDir);
  const appServerSentinelPath = join(stateDir, 'ctx', 'app-server-sentinel.jsonl');
  const appServerBaseEnv = runtimeShim.buildGuardedEnv(appServerSentinelPath);
  const appServer = new CodexAppServerRuntime({
    db,
    bus,
    defaultModel: triggers.codex?.model,
    defaultCwd: join(stateDir, 'ctx', 'twin-ws'),
    baseEnv: appServerBaseEnv,
    sentinelProposalPath: appServerSentinelPath,
    fallbackRunner: codex,
    preferAppServer: options.preferAppServer ?? !options.codexRunner,
    codexHomeDir: isolatedCodexHomeDir,
    isolateCodexHome: true,
    now,
  });

  const delegation = new DelegationEngine({
    db,
    bus,
    executor,
    triggers,
    notifier: wsNotifier,
    freshness: freshnessProbe,
    countdownTickMs: options.countdownTickMs,
    onBadgeChanged: () => {
      httpServer?.emitGhostLarkBadge();
    },
    now,
  });

  let knowledge!: KnowledgeEngine;

  const pulse = new EngineeringPulseService({
    db,
    bus,
    memory,
    cmd: commandRunner,
    appServer,
    scanRoots: options.scanRoots,
    getServices: () => repos.services,
    browserHistorySources: options.browserHistorySources,
    onAutoLearnCandidate: (candidate) => {
      if (!knowledge || stopping) return;
      track(knowledge.enqueueAutoIngest(candidate));
    },
    now,
  });

  // SupaMec 3.0 · Personal SuperAgent engines:
  // 1) AutonomyEngine (AB natural autonomy + 100% white-box LiveWatchers + Confirmation Point 6 sniffer)
  // 2) KnowledgeEngine (`PageIndex × Karpathy LLM Wiki` Codex memory skill)
  // 3) PerceptionFunnel (4-tier anti-explosion sieve + 80-msg ring buffer + BurstCoalescer + PlatformConnectors)
  const autonomy = new AutonomyEngine({
    db,
    bus,
    memory,
    triggers,
    delegation,
    onBadgeChanged: () => {
      httpServer?.emitGhostLarkBadge();
    },
    now,
  });

  knowledge = new KnowledgeEngine({
    stateDir,
    db,
    bus,
    memory,
    cmd: commandRunner,
    codex,
    larkProfileProvider: () => triggers.feishu.app_profile,
    useCodexSkill: options.useCodexKnowledgeSkill ?? false,
    onBadgeChanged: () => {
      httpServer?.emitGhostLarkBadge();
    },
    now,
  });

  // v5 startup hygiene: purge legacy unapproved `auto_repo` personal projects (e.g. autotrader/GBot/Graphloom)
  // AND collapse any legacy duplicate open Matters or duplicate active Watchers per chat_id!
  if (dbPath !== ':memory:') {
    knowledge.cleanupUnapprovedAutoRepos({
      configuredWorkPaths: repos.services.map((s) => s.repo),
    });
    delegation.reconcileDuplicateOpenMatters();
    autonomy.reconcileDuplicateActiveWatchers();
  }

  let twin!: TwinAgent;
  let feishuMirror!: FeishuMirrorSync;

  const funnel = new PerceptionFunnel({
    db,
    bus,
    cmd: commandRunner,
    burstWindowMs: options.burstWindowMs ?? 2_500,
    getSelfIdentity: () => ({
      openId: memory.getIdentity()?.openId || feishuSensor?.getSelfUserId() || selfUserId,
      userName: memory.getIdentity()?.userName,
      aliases: triggers.meeting.my_names,
    }),
    getContactTiers: () => memory.getContactTiers(),
    getBossIds: () => triggers.feishu.boss,
    getLocalCodebaseRepos: () => repos.services.map((s) => expandHome(s.repo)).filter(Boolean),
    getBytedUsername: () => memory.getIdentity()?.bytedUsername,
    onSelfOutboundMessage: (sig) => {
      autonomy.sniffOutboundFollowup({
        chat_id: sig.chat_id,
        chat_name: sig.chat_name,
        text: sig.text,
        message_id: sig.ext_id,
        created_at: sig.created_at,
      });
    },
    onCoalescedBurst: async (burst) => {
      await feishuMirror.handleCoalescedBurst(burst);
    },
    onConnectorItem: async (conn, item) => {
      await twin.routeConnectorItemToSession(conn, item);
    },
    onPollFeishuIm: async () => {
      if (!options.commandRunner) {
        if (larkChatOps?.getStatus().hasLogin) {
          const res = await larkChatOps.syncRecentChatsFromServer({
            maxChats: 10,
            perChatCount: 15,
          });
          funnel.connectors.recordFeishuActivity(res.newMessages, now());
          return { newMessages: res.newMessages };
        }
        return { newMessages: 0 };
      }
      if (larkChatOps?.isConnected()) {
        const caughtUp = await larkChatOps.catchUpMissedHistory(15);
        funnel.connectors.recordFeishuActivity(caughtUp, now());
        return { newMessages: caughtUp };
      }
      const r = await feishuMirror.syncOnce({ triggerCognition: true });
      return { newMessages: r.newMessages, ...(r.error ? { error: r.error } : {}) };
    },
    now,
  });

  twin = new TwinAgent({
    stateDir,
    db,
    bus,
    cards,
    executor,
    memory,
    codex,
    appServer,
    delegation,
    autonomy,
    funnel,
    knowledge,
    worktree,
    pulse,
    worktreeRoot: expandHome(repos.defaults.worktree_root),
    baseBranch: repos.defaults.base_branch,
    cmd: commandRunner,
    larkProfileProvider: () => triggers.feishu.app_profile,
    notifier: wsNotifier,
    pushCardToFeishu: (card, chatId) => pushCardToFeishuOnce(card, chatId),
    promptsDir,
    cwd: repoRoot,
    now,
    consumeCodexBudget: () => {
      const ts = now();
      const used = db.countCodexRunsToday(ts);
      const cap = triggers.budget.codex_runs_per_day;
      if (used + scheduledBudgetedJobIds.size >= cap) {
        return { allowed: false, error: `daily_codex_cap_reached:${used}/${cap}` };
      }
      gate.consumeCodexRun('twin_chat', ts);
      return { allowed: true };
    },
    callbacks: {
      onSpawnFix: async ({ meego_url, service_id, origin }) => {
        const m = meego_url.match(new RegExp(triggers.meego.url_regex, 'i'));
        const itemType = m?.[1] ?? 'issue';
        const itemId = m?.[2] ?? `${now()}`;
        const msgId = `twin_meego_${itemId}_${now()}`;
        const push: ParsedMeegoPush = {
          chat_id: origin?.chat_id ?? 'twin:chief',
          message_id: msgId,
          url: meego_url,
          item_type: itemType,
          item_id: itemId,
          raw_text: meego_url,
          received_at: now(),
        };
        const canonicalJobId = `s3_${itemId}_${msgId}_${now()}`;
        const work: PendingJobWork = {
          kind: 's3_meego',
          push,
          channel: 'decide',
          ...(service_id ? { preferredServiceId: service_id } : {}),
        };
        const displayTitle = service_id
          ? `修 Meego#${itemId}（${service_id}）`
          : `修 Meego#${itemId}`;
        db.createJob({
          id: canonicalJobId,
          scenario: 's3_meego',
          fp: `meego:${itemId}`,
          thread_key: `meego:${itemId}`,
          service: service_id ?? null,
          worktree: null,
          state: 'queued',
          round: 0,
          codex_thread: null,
          heartbeat_at: now(),
          result: {
            pending_work: work,
            lane: 'fix',
            checkpoint: 'queued',
            title: displayTitle,
            display_title: displayTitle,
            ...(service_id ? { service_id } : {}),
            ...(origin ? { origin } : {}),
          },
          created_at: now(),
        });
        const created = db.getJob(canonicalJobId);
        if (created) emitEnrichedJob(created);
        persistAndEnqueueJob({
          id: canonicalJobId,
          lane: 'fix',
          scenario: 's3_meego',
          threadKey: `meego:${itemId}`,
          work,
          skipCreate: true,
        });
        return { job_id: canonicalJobId };
      },
      onSpawnSpec: async (specPayload) => {
        const ts = now();
        const safeSlug = specPayload.title.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 24) || 'spec';
        const jobId = `s5_${safeSlug}_${ts}`;
        const threadKey = `spec:${jobId}`;
        const displayTitle = `需求开发：${specPayload.title.slice(0, 24)}`;
        db.createJob({
          id: jobId,
          scenario: 's5_spec',
          fp: null,
          thread_key: threadKey,
          service: specPayload.service_id ?? null,
          worktree: null,
          state: 'running',
          round: 1,
          codex_thread: null,
          heartbeat_at: ts,
          result: {
            title: specPayload.title,
            display_title: displayTitle,
            ...(specPayload.origin ? { origin: specPayload.origin } : {}),
          },
          created_at: ts,
        });
        const created = db.getJob(jobId);
        if (created) emitEnrichedJob(created);
        await notifyJobMilestone(jobId, 'started', '正在拉取文档并启动 Grill 澄清');
        const started = await specRunner.start({
          job_id: jobId,
          title: specPayload.title,
          source_url: specPayload.source_url,
          description: specPayload.description,
          service_id: specPayload.service_id,
        });
        return { job_id: started.job_id, thread_key: started.thread_key };
      },
      onSpawnSteward: async (stewardPayload) => launchStewardAsync(stewardPayload),
      onChatTierUpdated: () => syncSensorTiersFromMemory(),
      onBindRepo: async (payload) => {
        const boundFields: Array<{ field: ServiceMatchField; value: string }> = [];
        const pairs: Array<[ServiceMatchField, string | undefined]> = [
          ['alert_services', payload.alert_service],
          ['soc_rules', payload.soc_rule],
          ['meego_modules', payload.meego_module],
          ['keywords', payload.keyword],
        ];
        const persistPath = existsSync(reposConfigPath) ? reposConfigPath : undefined;
        let nextRepos = repos;
        for (const [field, rawVal] of pairs) {
          const val = rawVal?.trim();
          if (!val) continue;
          nextRepos = bindServiceMatch(nextRepos, payload.service_id, field, val, persistPath);
          boundFields.push({ field, value: val });
        }
        repos = nextRepos;
        router.updateConfig(repos);
        executor.updateRepos(repos);
        syncSensorTiersFromMemory();
        return { ok: true, boundFields };
      },
      onAnswerCard: async ({ thread_key, text, choice, via }) => {
        const execVia = via === 'mac' || via === 'feishu' ? via : 'web';
        let targetCard = thread_key ? cards.get(thread_key) : null;
        if (!targetCard) {
          const openInteractive = cards
            .list({ channel: ['interrupt', 'decide'], state: ['open'], limit: 10 })
            .filter((c) => c.type === 'ask' || c.type === 'choose');
          if (openInteractive.length === 1) {
            targetCard = openInteractive[0]!;
          }
        }
        if (!targetCard || targetCard.state !== 'open') {
          return {
            ok: false,
            summary: '未找到处于待答复状态的卡片。',
            error: 'target_card_not_found_or_closed',
          };
        }

        // 1. S5 Grill questions card -> map natural language into answers + draft
        if (targetCard.detail.questions?.length) {
          const answers: Record<string, string> = {};
          if (targetCard.detail.questions.length === 1) {
            answers[targetCard.detail.questions[0]!.id] = text;
          } else {
            for (const q of targetCard.detail.questions) {
              answers[q.id] = q.recommended;
            }
          }
          const execRes = await executor.execute({
            thread_key: targetCard.thread_key,
            choice: choice || 'submit_answers',
            payload_sha: targetCard.payload_sha,
            edits: { answers, draft: text },
            via: execVia,
          });
          return {
            ok: execRes.ok,
            summary: execRes.ok
              ? `已把你的答复同步给「${targetCard.lines[0] ?? targetCard.thread_key}」并继续推进。`
              : `答复推进失败：${execRes.error ?? '未知错误'}`,
            card: cards.get(targetCard.thread_key) ?? execRes.card,
            error: execRes.error,
          };
        }

        // 2. Explicit matching button choice or S5 spec_review approval
        const explicitBtn = choice
          ? targetCard.buttons.find((b) => b.id === choice)
          : targetCard.detail.spec_stage === 'spec_review' && /同意|可以|批准|开工|通过|ok/i.test(text)
            ? targetCard.buttons.find((b) => b.id === 'approve_spec')
            : undefined;
        if (explicitBtn) {
          const execRes = await executor.execute({
            thread_key: targetCard.thread_key,
            choice: explicitBtn.id,
            payload_sha: targetCard.payload_sha,
            edits: { draft: text },
            via: execVia,
          });
          return {
            ok: execRes.ok,
            summary: execRes.ok
              ? `已按你的答复推进「${targetCard.lines[0] ?? targetCard.thread_key}」。`
              : `推进失败：${execRes.error ?? '未知错误'}`,
            card: cards.get(targetCard.thread_key) ?? execRes.card,
            error: execRes.error,
          };
        }

        // 3. Job continuation (e.g. S3 Meego choose/ask)
        if (targetCard.job_id) {
          const execRes = await executor.execute({
            thread_key: targetCard.thread_key,
            choice: 'natural_answer',
            payload_sha: targetCard.payload_sha,
            edits: { draft: text },
            via: execVia,
          });
          return {
            ok: execRes.ok,
            summary: execRes.ok
              ? `已把你的补充意见转交任务继续执行。`
              : `任务继续执行失败：${execRes.error ?? '未知错误'}`,
            card: cards.get(targetCard.thread_key) ?? execRes.card,
            error: execRes.error,
          };
        }

        // 4. Direct Codex thread resume fallback
        if (targetCard.codex_thread) {
          const resumeCwd =
            targetCard.detail.worktree_path ?? targetCard.detail.repo_path ?? twin.getWorkspaceDir();
          const resStream = await streamCodexResume(targetCard.codex_thread, text, resumeCwd, () => {}, {
            model: triggers.codex?.model,
            stallTimeoutMs: repos.defaults.stall_timeout_s * 1000,
            runner: codex,
          });
          return {
            ok: resStream.ok,
            summary: resStream.rawText
              ? `已续跑对应线程：${resStream.rawText.slice(0, 140)}`
              : resStream.ok
                ? '已续跑对应线程。'
                : `续跑失败：${resStream.error ?? '未知错误'}`,
            error: resStream.error,
          };
        }

        return {
          ok: false,
          summary: '该卡片不支持自然语言续跑，请直接点击卡片按钮。',
          error: 'card_not_continuable',
        };
      },
      listServices: () => router.getConfig().services,
      tryAutoExecuteWithGrant: (card) => executor.tryAutoExecuteWithGrant(card),
    },
  });

  autonomy.setLifecycleCallbacks({
    onWatcherTriggered: (watcher, signal) => {
      track(twin.handleWatcherTriggered(watcher, signal));
    },
    onWatcherExpired: (watcher) => {
      track(twin.handleWatcherExpired(watcher));
    },
  });

  delegation.setPlanStepRunner(async (matter, step) => {
    const params = step.params ?? {};
    const ts = now();
    const originChatId = matter.origin_session_key.startsWith('lark:')
      ? matter.origin_session_key.slice('lark:'.length)
      : undefined;

    if (step.kind === 'create_watcher') {
      const targetChatId =
        typeof params.target_chat_id === 'string' && params.target_chat_id.trim()
          ? params.target_chat_id.trim()
          : originChatId;
      const keywords = Array.isArray(params.match_keywords)
        ? (params.match_keywords as unknown[]).map((k) => String(k).trim()).filter(Boolean)
        : [];
      const w = autonomy.createWatcher({
        title: String(params.title ?? step.label).trim().slice(0, 80),
        origin: 'agent_followup',
        source_kind:
          params.source_kind === 'meego' ||
          params.source_kind === 'codebase' ||
          params.source_kind === 'bits' ||
          params.source_kind === 'any'
            ? params.source_kind
            : 'feishu',
        target_chat_id: targetChatId ?? null,
        target_sender_name:
          typeof params.target_sender_name === 'string' && params.target_sender_name.trim()
            ? params.target_sender_name.trim()
            : matter.sender_name || matter.origin_title || null,
        match_keywords: keywords,
        condition_desc: String(params.condition_desc ?? step.detail ?? step.label).trim(),
        on_match_action:
          params.on_match_action === 'notify' ||
          params.on_match_action === 'auto_reply' ||
          params.on_match_action === 'run_prompt'
            ? params.on_match_action
            : 'propose_reply',
        route_session_key:
          typeof params.route_session_key === 'string' && params.route_session_key.trim()
            ? params.route_session_key.trim()
            : 'chief',
        matter_id: matter.id,
        progress_note: '已按你的批准开启实时盯盘，等待对方/群内新回复…',
      });
      return { ok: true, note: `已开启追踪线「${w.watcher.title}」` };
    }

    if (step.kind === 'followup_send') {
      let targetChatId =
        typeof params.target_chat_id === 'string' && params.target_chat_id.trim()
          ? params.target_chat_id.trim()
          : typeof params.chat_id === 'string' && params.chat_id.trim()
            ? params.chat_id.trim()
            : '';
      const targetName =
        typeof params.target_chat_name === 'string' ? params.target_chat_name.trim() : '';
      if (!targetChatId && targetName) {
        const larkSessions = db.listSessions({ filter: 'lark', limit: 300 });
        const needle = targetName.toLowerCase();
        const found =
          larkSessions.find((s) => s.title.toLowerCase() === needle) ??
          larkSessions.find((s) => s.title.toLowerCase().includes(needle));
        if (found?.session_key.startsWith('lark:')) {
          targetChatId = found.session_key.slice('lark:'.length);
        }
      }
      const msgText = String(params.text ?? '').trim();
      if (!targetChatId || !msgText) {
        // Gracefully create a watcher/reminder so user knows why target wasn't auto-resolved
        const w = autonomy.createWatcher({
          title: `待补发核查：${targetName || step.label}`.slice(0, 80),
          origin: 'agent_followup',
          source_kind: 'feishu',
          target_chat_id: originChatId ?? null,
          condition_desc: `未在已同步会话里找到「${targetName || '目标群'}」，待你指定后发送：${msgText.slice(0, 80)}`,
          on_match_action: 'notify',
          route_session_key: 'chief',
          matter_id: matter.id,
          progress_note: `未匹配到「${targetName || '目标群'}」会话 ID，已挂入追踪提醒`,
        });
        return {
          ok: false,
          note: `未找到「${targetName || '目标群'}」会话，已转为追踪提醒（${w.watcher.title}）`,
        };
      }
      const sendRes = await executor.executeDirectOps({
        threadKey: `matter:${matter.id}:followup:${step.id}`,
        choice: 'plan_followup_send',
        ops: [{ op: 'feishu.send', target: targetChatId, params: { chat_id: targetChatId, text: msgText } }],
        payloadSha: `${matter.payload_sha}_${step.id}_${ts}`,
        via: 'web',
        chatId: targetChatId,
        ruleExplanation: `plan_step:${step.id}`,
      });
      if (sendRes.ok) {
        // Also auto-create a watcher on the target chat so we track their reply back!
        autonomy.createWatcher({
          title: `盯「${targetName || targetChatId}」核查回复`,
          origin: 'agent_followup',
          source_kind: 'feishu',
          target_chat_id: targetChatId,
          condition_desc: `等待 ${targetName || '对方'} 回复核查问题并汇总给「${matter.origin_title}」`,
          on_match_action: 'propose_reply',
          route_session_key: 'chief',
          matter_id: matter.id,
          progress_note: '已发出核查消息，正在盯对方回复…',
        });
        return { ok: true, note: `已向「${targetName || targetChatId}」发送核查并开启自动盯盘` };
      }
      return { ok: false, note: `发送核查失败：${sendRes.error ?? 'unknown'}` };
    }

    if (step.kind === 'investigate_worktree') {
      const promptText = String(params.prompt ?? step.detail ?? step.label).trim();
      const repoHint =
        typeof params.repo_path === 'string' && params.repo_path.trim()
          ? params.repo_path.trim()
          : typeof params.repo_name === 'string' && params.repo_name.trim()
            ? params.repo_name.trim()
            : undefined;
      const started = await twin.openOrCreateSession({
        kind: 'codex',
        repo_path: repoHint,
        prompt: promptText,
        title: String(params.title ?? step.label).trim(),
        create_worktree: true,
      });
      return {
        ok: started.ok,
        note: started.ok
          ? `已拉起独立代码隔离区排查（${started.session?.title || step.label}）`
          : `拉起代码隔离区失败：${started.error ?? 'unknown'}`,
      };
    }

    if (step.kind === 'create_todo') {
      const title = String(params.title ?? step.label).trim();
      const res = await executor.executeDirectOps({
        threadKey: `matter:${matter.id}:todo:${step.id}`,
        choice: 'plan_create_todo',
        ops: [{ op: 'todo.create', params: { title, due: params.due } }],
        payloadSha: `${matter.payload_sha}_${step.id}_${ts}`,
        via: 'web',
        ruleExplanation: `plan_step:${step.id}`,
      });
      return {
        ok: res.ok,
        note: res.ok ? `已创建飞书待办「${title}」` : `创建待办失败：${res.error ?? 'unknown'}`,
      };
    }

    if (step.kind === 'remember') {
      const bullet = String(params.bullet ?? step.label).trim();
      if (bullet) {
        const file =
          typeof params.file === 'string' &&
          ['SOUL.md', 'CODING_SOUL.md', 'USER.md', 'CONTACTS.md', 'REPOS.md', 'ROUTINES.md', 'MEMORY.md'].includes(
            params.file,
          )
            ? (params.file as 'MEMORY.md')
            : 'MEMORY.md';
        memory.appendBullet(file, bullet);
        return { ok: true, note: `已沉淀长期记忆：${bullet.slice(0, 40)}` };
      }
    }

    return { ok: true, note: `已执行：${step.label}` };
  });

  // ============================================================================
  // Digital Twin v1 Live Feishu Bridge (`lark-chat-ops` WS + `lark-cli` Mirror <-> TwinV1Service)
  // ============================================================================
  const repoRootPath = resolveRepoRoot();
  const v1AuthorizedRepos: Record<string, string> = {};
  for (const svc of repos.services) {
    if (svc.id && svc.repo) {
      v1AuthorizedRepos[svc.id] = expandHome(svc.repo);
    }
  }
  if (!v1AuthorizedRepos['supamec'] && existsSync(join(repoRootPath, '.git'))) {
    v1AuthorizedRepos['supamec'] = repoRootPath;
  }
  const v1Hub = new LanguageModelHub({
    localGateway: providerManager.registry.get('local-gateway') as never,
  });
  const v1Router = new RoleRouter({ hub: v1Hub });
  const v1CodingRuntime = new CodexAppServerCodingRuntime(providerManager);

  const resolveFeishuSenderName = (
    isSelf: boolean, senderName: string | null | undefined, senderId: string | null | undefined,
    chatId: string, chatType: string, title: string,
  ): string => {
    if (isSelf) return '我';
    const id = senderId?.trim() ?? '';
    return feishuDisplayName(senderName) ||
      (id && feishuDisplayName(feishuMirror?.resolveKnownMemberName(id, chatId))) ||
      (id && feishuDisplayName(memory.resolveLabel(id))) ||
      (chatType === 'p2p' && feishuDisplayName(title)) ||
      `待核验 · #${id.slice(-4).toUpperCase() || '????'}`;
  };

  const mapDbMessagesForV1History = (chatId: string) => {
    const channelKey = chatId.startsWith('lark:') ? chatId : `lark:${chatId}`;
    const sess = db.getSession(channelKey);
    const persisted = db.listSessionMessages(channelKey, 80);
    const ring = db.listChannelRingMessages(channelKey, 80);
    const byId = new Map<string, {
      msgId: string;
      sessionKey: string;
      chatId: string;
      sessionTitle: string;
      chatType: 'p2p' | 'group' | 'topic';
      memberCount?: number;
      isExternal?: boolean;
      replyToMsgId?: string;
      position: number;
      senderId?: string;
      senderName: string;
      isSelf: boolean;
      isAtMe: boolean;
      text: string;
      occurredAt: number;
    }>();

    const chatType: 'p2p' | 'group' | 'topic' =
      sess?.subkind === 'p2p' ? 'p2p' : sess?.subkind === 'topic' ? 'topic' : 'group';
    const title = sess?.title || chatId;

    let posIdx = 1;
    for (const r of [...ring].sort((a, b) => a.created_at - b.created_at)) {
      byId.set(r.ext_id, {
        msgId: r.ext_id,
        sessionKey: channelKey,
        chatId: channelKey.replace(/^lark:/, ''),
        sessionTitle: title,
        chatType,
        replyToMsgId: r.reply_to_ext_id ?? undefined,
        position: posIdx++,
        senderId: r.sender_id ?? undefined,
        senderName: resolveFeishuSenderName(r.is_self, r.sender_name, r.sender_id, channelKey.slice(5), chatType, title),
        isSelf: r.is_self,
        isAtMe: r.is_at_me,
        text: r.content,
        occurredAt: r.created_at,
      });
    }
    for (const m of [...persisted].sort((a, b) => a.created_at - b.created_at)) {
      const msgKey = m.ext_id || m.id;
      if (!m.content.trim()) continue;
      if (m.role !== 'me' && m.role !== 'peer') continue;
      byId.set(msgKey, {
        msgId: msgKey,
        sessionKey: channelKey,
        chatId: channelKey.replace(/^lark:/, ''),
        sessionTitle: title,
        chatType,
        replyToMsgId: m.reply_to_ext_id ?? undefined,
        position: posIdx++,
        senderId: m.sender_id ?? undefined,
        senderName: resolveFeishuSenderName(m.role === 'me', m.sender_name, m.sender_id, channelKey.slice(5), chatType, title),
        isSelf: m.role === 'me',
        isAtMe: false,
        text: m.content,
        occurredAt: m.created_at,
      });
    }
    return [...byId.values()].sort((a, b) => a.occurredAt - b.occurredAt);
  };

  const missingFeishuTarget = '缺少标准飞书会话 ID (oc_)，个人实时通道未就绪，已拦截假发送';
  const sendFeishuText = async ({
    sessionKey, text, replyToMsgId, idempotencyKey, attemptCount = 1,
  }: {
    sessionKey: string; text: string; replyToMsgId?: string; idempotencyKey?: string; attemptCount?: number;
  }, previousErrorReason?: string): Promise<{ feishuMsgId: string }> => {
    const rawTarget = sessionKey.replace(/^(?:lark|p2p|chat):/, '').trim();
    // A CLI retry must use the same transport and idempotency key as the first submission.
    const canTryPersonal = attemptCount === 1 || (attemptCount === 2 && previousErrorReason === missingFeishuTarget);
    if (canTryPersonal && larkChatOps?.isReady()) {
      const numericId = isNumericLarkId(rawTarget) ? rawTarget : larkChatOps.resolveNumericChatId(rawTarget);
      if (numericId) {
        try {
          const receipt = replyToMsgId && isNumericLarkId(replyToMsgId)
            ? await larkChatOps.replyText(numericId, replyToMsgId, text)
            : await larkChatOps.sendText(numericId, text);
          const mid = receipt?.messageId?.trim();
          if (mid) return { feishuMsgId: mid };
          throw new Error('飞书未返回有效 message_id 回执');
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code === 'ETIMEDOUT' || /timed?\s*out|timeout|超时/i.test(reason)) {
            throw new Error(`indeterminate_timeout: ${reason}`);
          }
          // Only a known pre-submission rejection permits switching transports.
          if (reason !== 'lark_chat_ops_not_logged_in' && code !== 'ENOENT') {
            throw new Error(`indeterminate_personal_send: ${reason}`);
          }
        }
      }
    }

    let target = rawTarget;
    if (isNumericLarkId(rawTarget)) {
      const matches = db.listSessions({ filter: 'lark', limit: 300 }).filter(
        (s) => s.session_key.startsWith('lark:oc_') && String(s.metadata?.numeric_chat_id ?? '') === rawTarget,
      );
      target = matches.length === 1 ? matches[0]!.session_key.slice(5) : '';
    }
    if (!/^(?:oc|ou)_[a-z0-9_-]+$/i.test(target)) {
      throw new Error(missingFeishuTarget);
    }

    const args = replyToMsgId?.startsWith('om_')
      ? ['im', '+messages-reply', '--message-id', replyToMsgId]
      : ['im', '+messages-send', target.startsWith('ou_') ? '--user-id' : '--chat-id', target];
    args.push('--text', text, '--as', 'user', '--idempotency-key', idempotencyKey ?? randomUUID());
    if (triggers.feishu.app_profile) args.push('--profile', triggers.feishu.app_profile);
    const res = await commandRunner.run('lark-cli', args, { timeoutMs: 15_000 });
    if (res.code !== 0) throw new Error(res.stderr.trim() || res.stdout.trim() || `lark-cli exit ${res.code}`);
    let parsed;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      throw new Error('飞书未返回有效 message_id 回执');
    }
    const data = parsed?.data ?? parsed;
    const mid = [data?.message_id, data?.msg_id].find((id) => typeof id === 'string' && id.trim());
    if (parsed?.ok === false || !mid) throw new Error('飞书未返回有效 message_id 回执');
    return { feishuMsgId: mid.trim() };
  };

  let lastChiefJitRecentSyncAt = 0;
  let twinV1Ref: TwinV1Service | undefined;
  const twinV1: TwinV1Service = new TwinV1Service({
    stateDir,
    brainDbPath: dbPath === ':memory:' ? ':memory:' : join(stateDir, 'brain.sqlite'),
    workspaceRoot: repoRootPath,
    bus,
    spyDb: db,
    router: options.commandRunner ? undefined : v1Router,
    appServer: options.commandRunner ? undefined : appServer,
    appServerEnv: appServerBaseEnv,
    worktreeManager: options.commandRunner ? undefined : worktree,
    commandRunner,
    codingRuntime: v1CodingRuntime,
    authorizedRepos: v1AuthorizedRepos,
    socChatIds: triggers.soc.chats,
    selfUserId: () => feishuMirror?.getSelfUserId() || selfUserId || undefined,
    getMyNames: () =>
      [
        memory?.getIdentity()?.userName || '',
        ...(triggers.meeting.my_names ?? []),
      ].filter((n) => n.trim().length > 0),
    resolveFeishuImage: async (imageKey, msgId) => {
      if (larkChatOps) {
        const fromOps = await larkChatOps.downloadImageAttachment(imageKey, { messageId: msgId });
        if (fromOps) return fromOps;
      }
      return feishuMirror ? feishuMirror.resolveOrDownloadImage(imageKey, msgId) : null;
    },
    historySource: {
      fetchThreadMessages: async (chatId, threadId) =>
        mapDbMessagesForV1History(chatId).filter(
          (m) => m.msgId === threadId || m.replyToMsgId === threadId,
        ),
      fetchNeighborMessages: async (chatId, _anchorPos, beforeCount, afterCount) =>
        mapDbMessagesForV1History(chatId).slice(-(beforeCount + afterCount + 4)),
      fetchBeforePosition: async (chatId, beforePos, limit) =>
        mapDbMessagesForV1History(chatId)
          .filter((m) => m.position < beforePos || beforePos <= 0)
          .slice(-limit),
    },
    sendFeishuText,
    recallFeishuMessage: async (record) => {
      const mid = record.feishuMsgId?.trim();
      if (!mid) return;
      if (isNumericLarkId(mid) && larkChatOps?.isReady()) {
        await larkChatOps.recallMessage(mid);
        return;
      }
      if (mid.startsWith('om_')) {
        const args = ['api', 'DELETE', `/open-apis/im/v1/messages/${mid}`, '--as', 'user'];
        if (triggers.feishu.app_profile) {
          args.push('--profile', triggers.feishu.app_profile);
        }
        await commandRunner.run('lark-cli', args, { timeoutMs: 10_000 });
      }
    },
    pushMobileRemoteCard: async (clue) => {
      if (!wsNotifier.sendTwinReply) return undefined;
      try {
        await wsNotifier.sendTwinReply(
          `[待你拍板 · ${clue.sessionTitle}] ${clue.summary}${
            clue.draftText ? `\n拟回草稿：${clue.draftText}` : ''
          }`,
        );
      } catch {
        // best-effort mobile push
      }
      return undefined;
    },
    syncFreshnessBeforeChief: async ({ sessionKeys, isSituational }) => {
      if (!larkChatOps) return;
      const st = larkChatOps.getStatus();
      if (!st.hasLogin && st.state !== 'connected') return;
      await Promise.all(
        sessionKeys.slice(0, 6).map((sk) =>
          larkChatOps!.syncSingleChatHistory(sk, { count: 18 }).catch(() => null),
        ),
      );
      const curNow = now();
      if (isSituational && curNow - lastChiefJitRecentSyncAt > 15_000) {
        lastChiefJitRecentSyncAt = curNow;
        await larkChatOps
          .syncRecentChatsFromServer({ maxChats: 10, perChatCount: 12 })
          .catch(() => null);
      }
    },
    getPresence: (): {
      isUserAtDesk: boolean;
      inLiveMeeting: boolean;
      isAppWindowFocused?: boolean;
    } => {
      const us = db.getUserState();
      return {
        isUserAtDesk: !us.locked && us.idle < 600,
        inLiveMeeting: hasFreshInMeetingEvidence(us, now()),
        isAppWindowFocused: twinV1Ref?.isAppWindowFocused(now()) ?? false,
      };
    },
  });
  twinV1Ref = twinV1;

  // The outbox transport receives the persisted key and attempt number for each dispatch.
  twinV1.autonomy.setSendCallback(sendFeishuText);

  const seenV1FeishuMsgIds = new Set<string>();
  const liveV1BurstTimers = new Map<string, ReturnType<typeof setTimeout>>();

  feishuMirror = new FeishuMirrorSync({
    db,
    bus,
    cmd: commandRunner,
    triggers,
    notifier: wsNotifier,
    funnel,
    selfUserId,
    mediaDir: join(stateDir, 'media'),
    downloadNumericImage: (imageKey, imgOpts) =>
      larkChatOps ? larkChatOps.downloadImageAttachment(imageKey, imgOpts) : Promise.resolve(null),
    getContactTiers: () => memory.getContactTiers(),
    onNewPeerMessage: async (sess, msg, ctx) => {
      // Q1 Single Control Plane: in live production runtime, disable legacy `twin.ts` cognitive dual-write!
      // In-memory / commandRunner unit-test harnesses retain legacy behavior for backward test coverage.
      if (!options.commandRunner && dbPath !== ':memory:') {
        return;
      }
      await twin.processIncomingLarkMessage(sess, msg, ctx);
    },
    onSelfMessage: async (sess, raw) => {
      const pendingTimer = liveV1BurstTimers.get(sess.session_key);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        liveV1BurstTimers.delete(sess.session_key);
      }
      funnel.cancelPendingForChannel(sess.session_key);
      delegation.resolveMattersExternally(sess.session_key, {
        selfMsgTs: raw.create_time || now(),
        reason: 'human_replied_in_feishu',
      });
      // v8.0: NEVER abort an active Autonomous Autopilot / Task turn on self-echo!
      if (!db.findActiveTaskForSession(sess.session_key)) {
        void appServer.interruptActiveTurn(sess.session_key);
      }
    },
    onDocLinkDiscovered: (info) => {
      if (stopping) return;
      track(
        knowledge.enqueueAutoIngest({
          input: info.url,
          title: info.title,
          origin_mode: 'auto_doc',
          category: 'doc',
          note: info.chat_name ? `来自飞书会话「${info.chat_name}」` : undefined,
        }),
      );
    },
    onRawMessageObserved: async ({ session, raw, isSelf, isStaleHistory, ts }) => {
      if (stopping) return;
      const dedupKey = `${session.session_key}:${raw.message_id}`;
      if (seenV1FeishuMsgIds.has(dedupKey)) return;
      if (seenV1FeishuMsgIds.size > 4_000) {
        seenV1FeishuMsgIds.clear();
      }
      seenV1FeishuMsgIds.add(dedupKey);

      const myAliases = [
        memory.getIdentity()?.userName || '',
        ...(triggers.meeting.my_names ?? []),
      ].filter((n) => n.trim().length > 0);
      const isAtMe =
        Boolean(raw.is_at_me) ||
        myAliases.some((name) => raw.text.includes(`@${name}`));

      const chatType: 'p2p' | 'group' | 'topic' =
        session.subkind === 'p2p' || raw.chat_type === 'p2p'
          ? 'p2p'
          : session.subkind === 'topic'
            ? 'topic'
            : 'group';

      const inboundPayload = {
        msgId: raw.message_id,
        sessionKey: session.session_key,
        chatId: raw.chat_id,
        sessionTitle: session.title || raw.sender_name || raw.chat_id,
        chatType,
        memberCount: Number(session.metadata?.member_count ?? (chatType === 'p2p' ? 2 : 12)),
        isExternal: Boolean(session.metadata?.is_external),
        threadId: raw.root_id || undefined,
        replyToMsgId: raw.parent_id || raw.root_id || undefined,
        position: (raw as { position?: number }).position,
        senderId: raw.sender_id,
        senderName: resolveFeishuSenderName(
          isSelf,
          raw.sender_name,
          raw.sender_id,
          raw.chat_id,
          chatType,
          session.title,
        ),
        senderType: raw.sender_type,
        isSelf,
        isAtMe,
        text: raw.text,
        occurredAt: ts,
      };

      // Q3 Live Burst Coalescer (5.5s): when a colleague sends rapid consecutive short lines + screenshots in real time,
      // record each message into the session window immediately (`recordOnly`), then fire ONE unified cognitive pass!
      const shouldCoalesceLiveBurst =
        !options.commandRunner &&
        dbPath !== ':memory:' &&
        !isStaleHistory &&
        !isSelf;

      if (shouldCoalesceLiveBurst) {
        twinV1.recordEphemeralInboundOnly(inboundPayload);
        const existingTimer = liveV1BurstTimers.get(session.session_key);
        if (existingTimer) clearTimeout(existingTimer);
        const burstTimer = setTimeout(() => {
          liveV1BurstTimers.delete(session.session_key);
          if (stopping) return;
          void twinV1
            .ingestInboundFeishu(inboundPayload, { nowMs: now(), useLlm: true })
            .catch(() => {});
        }, 5_500);
        burstTimer.unref?.();
        liveV1BurstTimers.set(session.session_key, burstTimer);
        return;
      }

      await twinV1.ingestInboundFeishu(inboundPayload, {
        nowMs: ts,
        useLlm: !isStaleHistory && !options.commandRunner,
      });
    },
    now,
  });

  larkChatOps = new LarkChatOpsSensor({
    db,
    bus,
    stateDir,
    onInboundEvent: async ({ chatMeta, raw, direction, triggerCognition }) => {
      if (stopping) return;
      funnel.connectors.recordFeishuActivity(1, now());
      const allowCognition = triggerCognition !== undefined ? triggerCognition : direction === 'in';
      await feishuMirror.ingestMessage(raw, chatMeta, {
        triggerCognition: allowCognition,
        skipRawObserver: triggerCognition === false,
        useCoalescer: allowCognition,
        asyncTriage: true,
        forceIsSelf: direction === 'out',
      });
    },
    onStatusChanged: (st: LarkChatOpsStatus) => {
      const feishuConn = db.findPlatformConnectorByKind('feishu_im');
      if (feishuConn) {
        if (st.state === 'connected') {
          funnel.connectors.recordFeishuActivity(0, now());
        } else {
          db.upsertPlatformConnector({
            ...feishuConn,
            last_error:
              st.state === 'lock_conflict'
                ? st.lastError || '检测到个人飞书监听锁冲突（单源模式绝不静默回退双写）'
                : st.state === 'needs_login'
                  ? '个人实时通道待扫码登录（单源模式已停用旧轮询双写）'
                  : st.lastError || feishuConn.last_error,
            updated_at: now(),
          });
          bus.emit({
            type: 'connector.updated',
            connectors: db.listPlatformConnectors(),
          });
        }
      }
    },
    now,
  });
  executor.setPersonalChatTransport(larkChatOps);

  if (!options.commandRunner && dbPath !== ':memory:') {
    try {
      db.purgeLegacyOcLarkData();
      (twinV1 as { purgeLegacyOcData?: () => unknown }).purgeLegacyOcData?.();
    } catch (err) {
      logger.warn('engine', 'Failed to purge legacy lark:oc_ data on startup', formatErrorMeta(err));
    }
  }

  // Hydrate TwinV1 on startup ONLY with recent (<= 24h) unreplied human messages — NEVER auto-pin legacy `watching` chats!
  if (dbPath !== ':memory:') {
    try {
      const noisySessionTitleRe =
        /(?:告警|监控|通知|日报|周报|巡检|订阅|机器人|小助手|群助手|系统消息|审批通知|工单推送|Alert|Monitor|Bot\b|Oncall\s*Push)/i;
      const recentCutoff = now() - 24 * 3_600_000;
      const existingClueMsgIds = new Set(
        twinV1.clues.listActiveClues().map((c) => c.triggerMsgId),
      );
      void (async () => {
        for (const sess of db.listSessions({ filter: 'lark', limit: 40 })) {
          if ((sess.last_activity_at || 0) < recentCutoff || sess.attention_state === 'muted') {
            continue;
          }
          const rawCid = sess.session_key.replace(/^lark:/, '');
          const isSocChat = triggers.soc.chats.includes(rawCid);
          const isRawOcTitle = /^oc_[a-z0-9_]{8,}$/i.test((sess.title || '').trim());
          if (!isSocChat && !isRawOcTitle && noisySessionTitleRe.test(sess.title || '')) {
            continue;
          }
          const chatType: 'p2p' | 'group' | 'topic' =
            sess.subkind === 'p2p' ? 'p2p' : sess.subkind === 'topic' ? 'topic' : 'group';
          const recentMsgs = db
            .listSessionMessages(sess.session_key, 6)
            .filter((m) => (m.role === 'peer' || m.role === 'me') && m.content.trim().length > 0)
            .sort((a, b) => a.created_at - b.created_at);
          const ringFallback =
            recentMsgs.length === 0
              ? db
                  .listChannelRingMessages(sess.session_key, 6)
                  .filter((r) => r.content.trim().length > 0)
                  .sort((a, b) => a.created_at - b.created_at)
                  .map((r) => ({
                    id: r.ext_id,
                    ext_id: r.ext_id,
                    role: (r.is_self ? 'me' : 'peer') as 'me' | 'peer',
                    sender_id: r.sender_id ?? undefined,
                    sender_name: r.sender_name ?? undefined,
                    reply_to_ext_id: r.reply_to_ext_id,
                    content: r.content,
                    created_at: r.created_at,
                  }))
              : [];
          const candidateMsgs = recentMsgs.length > 0 ? recentMsgs : ringFallback;
          if (candidateMsgs.length === 0) continue;
          // Skip if user already sent the latest message in this chat
          const lastMsg = candidateMsgs[candidateMsgs.length - 1]!;
          if (lastMsg.role === 'me' || lastMsg.created_at < recentCutoff) continue;
          const myHydrationNames = [
            memory.getIdentity()?.userName || '',
            ...(triggers.meeting.my_names ?? []),
          ]
            .map((n) => n.trim())
            .filter((n) => n.length >= 2);
          const isSocBugMsg =
            isSocChat ||
            /(?:\bsoc\b|安全漏洞|漏洞工单|cve-\d+|meego\.(?:feishu\.cn|larkoffice\.com)\/[^\s]+(?:issue|bug)|bug\s*单|缺陷单)/i.test(
              lastMsg.content,
            );
          const isBotP2p =
            /(?:飞连|seal\b|vpn\b|database\s*alarm|\balarm\b|通知|提醒|助手|服务台|机器人|\bbot\b|审批|考勤|日程|云文档|日报|周报|流水线|变更周知|任务创建|连接通知)/i.test(
              `${sess.title || ''} ${lastMsg.sender_name || ''} ${lastMsg.content.slice(0, 80)}`,
            );
          if (isBotP2p && !isSocBugMsg) continue;

          const mentionsMeExplicitly =
            lastMsg.content.includes('@我') ||
            myHydrationNames.some((n) => lastMsg.content.includes(`@${n}`) || lastMsg.content.includes(n));
          // For unpinned groups, only hydrate if there is a genuine personal mention or SOC/Bug ticket
          if (chatType !== 'p2p' && !mentionsMeExplicitly && !isSocBugMsg) continue;

          for (const m of candidateMsgs.slice(-3)) {
            const mid = m.ext_id || m.id;
            if (existingClueMsgIds.has(mid)) continue;
            seenV1FeishuMsgIds.add(`${sess.session_key}:${mid}`);
            if (m.role !== 'me' && chatType !== 'p2p' && m.sender_id && !feishuDisplayName(m.sender_name)) {
              await feishuMirror.getOrSyncChatMemberNames(rawCid);
            }
            const msgMentionsMe =
              m.role !== 'me' &&
              (m.content.includes('@我') ||
                myHydrationNames.some((n) => m.content.includes(`@${n}`)));
            await twinV1
              .ingestInboundFeishu(
                {
                  msgId: mid,
                  sessionKey: sess.session_key,
                  chatId: sess.session_key.replace(/^lark:/, ''),
                  sessionTitle: sess.title,
                  chatType,
                  memberCount: Number(sess.metadata?.member_count ?? (chatType === 'p2p' ? 2 : 12)),
                  isExternal: Boolean(sess.metadata?.is_external),
                  replyToMsgId: m.reply_to_ext_id ?? undefined,
                  senderId: m.sender_id ?? undefined,
                  senderName: resolveFeishuSenderName(m.role === 'me', m.sender_name, m.sender_id, rawCid, chatType, sess.title),
                  isSelf: m.role === 'me',
                  isAtMe: msgMentionsMe,
                  text: m.content,
                  occurredAt: m.created_at,
                },
                { nowMs: m.created_at, useLlm: false },
              )
              .catch(() => {});
          }
        }
      })();
    } catch (err) {
      logger.warn('engine', 'TwinV1 initial Feishu hydration skipped', formatErrorMeta(err));
    }
  }

  // v5 startup hygiene: collapse duplicate open conversation Matters, clear already-replied ghost Matters,
  // re-link orphan Autopilot worktrees / heal interrupted Autopilot timelines, and purge legacy `local_codex`.
  delegation.reconcileOpenConversationMatters();
  twin.reconcileStaleAutopilotState({ isStartup: true });
  if (dbPath !== ':memory:') {
    db.deleteLocalCodexSessions();
  }

  const feishuMinutes = new FeishuMinutesPipeline({
    db,
    bus,
    cmd: commandRunner,
    knowledge,
    delegation,
    stateDir,
    profileProvider: () => triggers.feishu.app_profile,
    selfNamesProvider: () => [
      memory.getIdentity()?.userName || '',
      ...(triggers.meeting.my_names ?? ['我']),
    ].filter(Boolean),
    now,
  });

  meetingRoom = new MeetingRoomCoordinator({
    db,
    bus,
    meetingRunner,
    delegation,
    meetingsDir: join(stateDir, 'meetings'),
    onAskQuestion: (ctx) => twin.answerMidMeetingQuestion(ctx),
    onMeetingClosedOut: (meetingId, title) => {
      twin.generateChiefBriefing('meeting_ended', {
        extraNote: `🎙️ 会议「${title}」已结束并收口，结论与跟进草稿已同步。`,
      });
      // Automatically distill closed-out meeting takeaways into the knowledge brain!
      const mtgMsgs = db.listSessionMessages(`meeting:${meetingId}`, 40);
      const digestBody = mtgMsgs
        .filter((m) => m.content.trim().length > 0)
        .map((m) => `## ${m.sender_name || m.role}\n${m.content}`)
        .join('\n\n');
      if (digestBody.trim().length >= 30 && !stopping) {
        track(
          knowledge.enqueueAutoIngest({
            input: `# 会议纪要：${title}\n\n${digestBody.slice(0, 12_000)}`,
            title: `会议纪要 · ${title}`,
            origin_mode: 'auto_meeting',
            category: 'doc',
            scope: 'work',
            trust_tier: 'tool_observed',
          }),
        );
      }
      // v5: If SpyMac recorded a local WAV file and auto-upload is enabled, generate official Feishu Minutes!
      const mtgRec = db.getMeeting(meetingId);
      const wavPath = mtgRec?.dir ? join(mtgRec.dir, 'meeting_recording.wav') : '';
      if (
        wavPath &&
        existsSync(wavPath) &&
        !stopping &&
        !options.commandRunner &&
        loadVoiceConfig(stateDir).autoUploadToFeishuMinutes
      ) {
        track(
          feishuMinutes
            .uploadAudioToFeishuMinutes({ audioPath: wavPath, title, meetingId })
            .catch(() => null),
        );
      }
    },
    onBadgeChanged: () => {
      httpServer?.emitGhostLarkBadge();
    },
    now,
  });

  const bootstrap = async (
    bootOpts: { force?: boolean; discoverCli?: boolean } = {},
  ): Promise<BootstrapReport> => {
    const report = await memory.bootstrap({
      triggers,
      repos,
      force: bootOpts.force,
      discoverCli: bootOpts.discoverCli,
    });
    router.updateConfig(repos);
    executor.updateRepos(repos);
    if (report.identity.openId) {
      feishuSensor.setSelfUserId(report.identity.openId);
      feishuMirror.setSelfUserId(report.identity.openId, report.identity.userName);
      if (notifier instanceof FeishuNotifier) {
        notifier.setUserOpenId(report.identity.openId);
      }
    }
    if (report.readCapabilities?.bytedcli_read?.ok) {
      funnel.connectors.autoEnableAvailableConnectors({ bytedReady: true });
    }
    syncSensorTiersFromMemory();
    bus.emit({
      type: 'memory.updated',
      file: 'USER.md',
      summary: '启动自画像与只读能力探针已完成',
      updated_at: now(),
    });
    return report;
  };

  const expandMergeForwardMessage = async (messageId: string): Promise<string | null> => {
    const formatItems = (items: Array<Record<string, unknown>>): string | null => {
      const subItems = items.filter((it) => {
        const mid = String(it.message_id ?? it.id ?? '').trim();
        const mType = String(it.msg_type ?? it.message_type ?? '').toLowerCase();
        if (mid === messageId && mType === 'merge_forward') return false;
        return Boolean(it.body || it.content || it.text);
      });
      if (subItems.length === 0) return null;
      const formattedLines = subItems.slice(0, 20).map((it, idx) => {
        const sender = (it.sender as Record<string, unknown> | undefined) ?? {};
        const senderLabel =
          (typeof sender.sender_name === 'string' && sender.sender_name.trim()) ||
          (typeof it.sender_name === 'string' && it.sender_name.trim()) ||
          (typeof sender.id === 'string' && (memory.resolveLabel(sender.id) || sender.id)) ||
          '成员';
        const mType = String(it.msg_type ?? it.message_type ?? 'text');
        const bodyObj = (it.body as Record<string, unknown> | undefined) ?? {};
        const rawContent =
          typeof bodyObj.content === 'string'
            ? bodyObj.content
            : typeof it.content === 'string'
              ? it.content
              : typeof it.text === 'string'
                ? JSON.stringify({ text: it.text })
                : '';
        const preview = formatFeishuContentPreview(mType, rawContent);
        return `${idx + 1}. ${senderLabel}：${preview}`;
      });
      return `[合并转发消息，共 ${subItems.length} 条]\n${formattedLines.join('\n')}`;
    };

    // 1. Official Bot SDK `im.v1.message.get`
    if (wsNotifier.getMessageDetail) {
      try {
        const items = await wsNotifier.getMessageDetail(messageId);
        if (items && items.length > 0) {
          const text = formatItems(items);
          if (text) return text;
        }
      } catch {
        // fall back to lark-cli
      }
    }

    // 2. Fallback: official `lark-cli im +messages-mget --message-ids <id> --as user --json`
    try {
      const args = ['im', '+messages-mget', '--message-ids', messageId, '--as', 'user', '--json'];
      if (triggers.feishu.app_profile) {
        args.push('--profile', triggers.feishu.app_profile);
      }
      const res = await commandRunner.run('lark-cli', args, { timeoutMs: 10_000 });
      if (res.code === 0 && res.stdout.trim()) {
        const parsed: unknown = JSON.parse(res.stdout);
        const items = extractLarkItems(parsed);
        if (items.length > 0) {
          const text = formatItems(items);
          if (text) return text;
        }
      }
    } catch {
      // keep fallback placeholder
    }
    return null;
  };

  const larkWsSensor = new LarkWsSensor({
    appId: options.feishuAppId ?? process.env.FEISHU_APP_ID,
    appSecret: options.feishuAppSecret ?? process.env.FEISHU_APP_SECRET,
    executor,
    notifier: wsNotifier,
    cards: { get: (threadKey) => cards.get(threadKey) },
    onMatterAction: async (matterId, action, payload) => {
      const validAction: ActOnMatterRequest['action'] =
        action === 'approve' ||
        action === 'edit_and_send' ||
        action === 'intercept' ||
        action === 'dismiss' ||
        action === 'hand_to_me' ||
        action === 'followup_correction'
          ? action
          : 'intercept';
      const res = await delegation.actOnMatter(matterId, {
        action: validAction,
        payload_sha: payload?.payload_sha,
        via: 'feishu',
      });
      return { ok: res.ok, matter: res.matter, error: res.error };
    },
    onDirectMessage: async (dm) => {
      if (dm.senderType === 'bot' || dm.senderType === 'app') return;
      const curSelf = feishuSensor.getSelfUserId();
      if (curSelf && dm.senderOpenId && dm.senderOpenId !== curSelf) {
        return;
      }
      if (!curSelf && dm.chatType === 'p2p' && dm.senderOpenId) {
        // Zero-config owner auto-binding on first 1v1 DM to personal bot
        triggers.feishu.self_user_id = dm.senderOpenId;
        feishuSensor.setSelfUserId(dm.senderOpenId);
        if (notifier instanceof FeishuNotifier) {
          notifier.setUserOpenId(dm.senderOpenId);
        }
      }
      const dedupRes = db.insertEvent({
        source: 'feishu.ws.dm',
        ext_id: `ws:dm:${dm.messageId}`,
        chat_id: dm.chatId,
        sender_id: dm.senderOpenId || 'owner',
        kind: 'twin_dm',
        fp: null,
        score: 1,
        channel: 'decide',
        payload: { text: dm.text, chat_type: dm.chatType, message_type: dm.messageType },
        received_at: now(),
      });
      if (!dedupRes.inserted) return;

      // P0-4: Immediate <2s receipt ack (Bot official reaction preferred; falls back to concise text ack)
      let ackedByReaction = false;
      if (wsNotifier.addMessageReaction) {
        try {
          ackedByReaction = await wsNotifier.addMessageReaction(dm.messageId, 'OnIt');
        } catch {
          ackedByReaction = false;
        }
      }
      if (!ackedByReaction && wsNotifier.sendTwinReply) {
        try {
          await wsNotifier.sendTwinReply('收到，我查一下…', {
            chatId: dm.chatId,
            replyToMsgId: dm.messageId,
          });
        } catch {
          // Best-effort ack
        }
      }

      // P0-4: Expand merge_forward child messages cleanly so forwarded threads are understood in full
      let effectiveText = dm.text;
      if (dm.messageType === 'merge_forward') {
        const expanded = await expandMergeForwardMessage(dm.messageId);
        effectiveText =
          expanded ?? `[合并转发消息 (message_id=${dm.messageId})，子消息拉取暂不可用]`;
      }

      // Ghost Lark 2.0: Route mobile Matter card thread replies directly into the Matter's original session whisper thread!
      const replyAnchorId = dm.rootId || dm.parentId;
      const linkedMatter = replyAnchorId ? db.getMatterByFeishuMsgId(replyAnchorId) : null;
      if (linkedMatter) {
        const res = await twin.handleSessionMessage(linkedMatter.origin_session_key, {
          mode: 'whisper',
          text: effectiveText,
          via: 'feishu',
        });
        const replyOut = res.assistant_message?.content?.trim();
        if (replyOut && wsNotifier.sendTwinReply) {
          await wsNotifier
            .sendTwinReply(replyOut, { chatId: dm.chatId, replyToMsgId: dm.messageId })
            .catch(() => {});
        }
        return;
      }

      if (options.unifiedCognition) {
        // Mirror Feishu 1v1 Bot DM into TwinV1 Chief stream as well!
        void twinV1
          .sendToChief(effectiveText, { via: 'feishu_dm', useLlm: !options.commandRunner })
          .catch(() => {});
        // Unified Ghost Lark 2.0: Feishu 1v1 Bot DM flows directly into `chief` session with live L1 traces!
        const res = await twin.handleSessionMessage('chief', {
          mode: 'whisper',
          text: effectiveText,
          via: 'feishu',
        });
        const replyOut = res.assistant_message?.content?.trim();
        if (replyOut && wsNotifier.sendTwinReply) {
          await wsNotifier
            .sendTwinReply(replyOut, { chatId: dm.chatId, replyToMsgId: dm.messageId })
            .catch(() => {});
        }
        return;
      }

      const legacyTurn = await twin.chat({
        text: effectiveText,
        via: 'feishu',
        feishuChatId: dm.chatId,
        feishuReplyToMsgId: dm.messageId,
      });
      // Mirror into Ghost Lark `chief` session so desktop users also see mobile Feishu DM exchanges
      if (legacyTurn.user_message) {
        const { message: uMsg } = db.upsertSessionMessage({
          session_key: 'chief',
          ext_id: `feishu_dm_u_${dm.messageId}`,
          role: 'whisper_user',
          sender_name: '我（飞书私聊）',
          content: effectiveText,
          rich_meta: { via: 'feishu' },
          created_at: legacyTurn.user_message.created_at,
        });
        bus.emit({ type: 'message.created', session_key: 'chief', message: uMsg });
      }
      if (legacyTurn.assistant_message) {
        const { message: aMsg } = db.upsertSessionMessage({
          session_key: 'chief',
          ext_id: `feishu_dm_a_${dm.messageId}`,
          role: 'chief_twin',
          sender_name: '🏠 主分身',
          content: legacyTurn.assistant_message.content,
          rich_meta: { via: 'feishu' },
          created_at: legacyTurn.assistant_message.created_at,
        });
        bus.emit({ type: 'message.created', session_key: 'chief', message: aMsg });
      }
    },
    onMeetingEnded: async (meetingId, payload) => {
      const normalized = payload?._normalized as NormalizedMeetingEventIds | undefined;
      await handleMeetingEndedIdempotent(meetingId, normalized);
    },
    onMinutesGenerated: async (meetingId, minutesToken, payload) => {
      const normalized = payload?._normalized as NormalizedMeetingEventIds | undefined;
      await meetingRunner.reconcileWithMinutes(meetingId, minutesToken, undefined, {
        vcMeetingId: normalized?.vcMeetingId,
        calEventId: normalized?.calEventId,
        chatId: normalized?.chatId,
      });
    },
  });

  const clockSensor = new ClockSensor({
    triggers,
    cmd: commandRunner,
    vendorDir,
    now,
    ports: {
      getCursor: (source) => db.getCursor(source),
      setCursor: (source, cursor, updatedAt) => db.setCursor(source, cursor, updatedAt),
      listWaits: () => db.listWaits(),
      hasQueuedWaitContinuation: (waitJobId: string, afterMsgId: string) =>
        db.hasQueuedWaitContinuation(waitJobId, afterMsgId),
      updateWaitNudged: (jobId, nextDeadline) => db.markWaitNudged(jobId, nextDeadline),
      deleteWait: (jobId) => {
        db.deleteWait(jobId);
      },
      getCardByJobId: (jobId) => cards.list().find((c) => c.job_id === jobId) ?? null,
      upsertCard: (input) => cards.upsertSync(input),
      collapseCard: (threadKey, reason) => {
        track(cards.collapse(threadKey, reason));
      },
      markJobState: (jobId, state) => {
        db.updateJob(jobId, { state });
      },
      listOpenMeegoCards: () =>
        cards
          .list({ state: 'open' })
          .filter((c) => c.detail.scenario === 's3_meego' && Boolean(c.detail.meego_url)),
      getPendingStyleDiffs: (dayKey) => {
        const dayStart = Date.parse(`${dayKey}T00:00:00`);
        const diffs = db.listStyleDiffs(Number.isFinite(dayStart) ? dayStart : 0, 20);
        if (diffs.length === 0) return null;
        return {
          count: diffs.length,
          samples: diffs.map((d) => ({ original: d.original_draft, edited: d.edited_draft })),
        };
      },
      formatEveningLedger: (dayKey) => attention.formatEveningLedger(dayKey).text,
      onMeetingPreload: async (meeting) => {
        const preloaded = await meetingRunner.preloadMeeting(meeting);
        meetingRoom.syncPreloadedMeeting(meeting, preloaded.meetingDir, preloaded.contextPath);
        activeMeetingIds.add(meeting.id);
        const tsNow = now();
        if (hasFreshInMeetingEvidence(db.getUserState(), tsNow)) {
          maybeStartPendingMeetingCapture(tsNow);
        }
      },
      onDigestSlot: async (slot, dayKey) => {
        const lines = attention.formatDigest(slot, { day: dayKey });
        twin.generateChiefBriefing('routine', {
          extraNote: `例行汇总（${slot}）：${lines.slice(0, 2).join('；')}`,
        });
        cards.upsertSync({
          thread_key: `digest:${dayKey}:${slot}`,
          type: 'report',
          channel: 'digest',
          lines: lines.slice(0, 5),
          buttons: [{ id: 'dismiss', label: '知道了', primary: true, action: 'dismiss' }],
          detail: { evidence: lines },
        });
        if (slot === '09:30') {
          try {
            await notifier.sendDigestMessage(lines);
          } catch {
            // Digest Feishu copy is best-effort.
          }
        }
      },
      onStyleProposal: async ({ dayKey, count, rules, ruleText }) => {
        await delegation.createOrUpdateMatter({
          id: `mtr_style_${dayKey}`,
          origin_session_key: 'chief',
          origin_title: '🏠 主分身',
          kind: 'doc_comment',
          category: 'stance',
          priority: 'briefing',
          title: `SOUL.md 表达风格进化（${dayKey}）`,
          judgment: `今日你共修改了 ${count} 条分身草稿，提炼出 ${rules.length} 条表达习惯建议，批准后写入 SOUL.md。`,
          confidence: 0.92,
          draft_text: rules.map((r) => `- ${r}`).join('\n'),
          ops: [
            {
              op: 'memory.apply_style',
              target: 'SOUL.md',
              params: {
                rule: ruleText,
                rules,
                target_file: 'SOUL.md',
                day: dayKey,
              },
            },
          ],
          force_approve: true,
        });
        twin.generateChiefBriefing('routine', {
          extraNote: `今日修改了 ${count} 条草稿，已提炼 SOUL.md 表达风格进化建议待你拍板。`,
        });
      },
      fetchMeegoStatus: (url, expectedAssignee) => fetchMeegoStatusImpl(url, expectedAssignee),
      listRoutines: () => memory.getRoutines(),
      onRoutineDue: (routine) => {
        track(
          twin
            .runRoutine(routine)
            .then(() => {})
            .catch(() => {}),
        );
      },
    },
  });

  const applyProviderPlan = (plan: CodexLaunchPlan): void => {
    if (codex instanceof CodexRunner) {
      codex.applyProviderLaunchPlan(plan);
    }
    appServer.applyProviderLaunchPlan(plan);
    logger.info('provider', 'Applied active Codex provider launch plan', {
      providerId: plan.providerId,
      codexModelProvider: plan.codexModelProvider ?? 'openai-native',
      model: plan.model,
      baseUrl: plan.baseUrl ?? 'default',
    });
  };

  httpServer = createSpyServer({
    logger,
    providerManager,
    onProviderPlanApplied: applyProviderPlan,
    db,
    bus,
    cards,
    attention,
    executor,
    twin,
    twinV1,
    feishuMirror,
    memory,
    appServer,
    delegation,
    autonomy,
    funnel,
    knowledge,
    pulse,
    meetingRoom,
    larkChatOps,
    feishuMinutes,
    getVoiceStatus: () => probeVoiceEngineStatus(stateDir, repoRoot),
    updateVoiceConfig: (patch) => {
      saveVoiceConfig(stateDir, patch);
      return probeVoiceEngineStatus(stateDir, repoRoot);
    },
    getScanRoots: () => options.scanRoots ?? [expandHome('~/Documents')],
    getConfiguredWorkRepoPaths: () => repos.services.map((s) => s.repo),
    isolatedCodexHomeDir,
    runCodexCleanup: (dryRun) =>
      cleanupPollutedCodexSessions({
        db,
        dryRun,
      }),
    webDir,
    botConfigured: Boolean(options.feishuAppId ?? process.env.FEISHU_APP_ID),
    meetingApps: triggers.meeting.apps,
    avatarFetcher: options.avatarFetcher,
    continuation,
    onBootstrap: (bOpts) => bootstrap({ force: bOpts?.force, discoverCli: true }),
    onMemoryFileWritten: (file) => {
      if (file === 'CONTACTS.md') {
        memory.hydrateLabelsFromMemory();
        syncSensorTiersFromMemory();
      } else if (file === 'REPOS.md') {
        if (memory.applyRepoBindingsFromMemory(repos)) {
          router.updateConfig(repos);
          executor.updateRepos(repos);
          syncSensorTiersFromMemory();
        }
      } else if (file === 'AUTONOMY.md') {
        autonomy.updateAutonomyMarkdown(memory.read('AUTONOMY.md'));
      }
    },
    onStartSteward: (sPayload) => launchStewardAsync(sPayload),
    onIngestEvent: async (rawBody) => {
      const kind = typeof rawBody.kind === 'string' ? rawBody.kind.trim() : '';
      if (kind === 'chat') {
        const text = typeof rawBody.text === 'string' ? rawBody.text.trim() : '';
        if (!text) return { ok: false, kind, detail: 'text is required' };
        const turn = await twin.chat({ text, via: 'web' });
        return { ok: true, kind, detail: { message_id: turn.assistant_message.id, cards: turn.cards.length } };
      }
      if (kind === 'feishu_message') {
        const msgId = typeof rawBody.message_id === 'string' ? rawBody.message_id.trim() : `ingest_${now()}`;
        const chatId = typeof rawBody.chat_id === 'string' ? rawBody.chat_id.trim() : '';
        const text = typeof rawBody.text === 'string' ? rawBody.text.trim() : '';
        if (!chatId || !text) return { ok: false, kind, detail: 'chat_id and text are required' };
        if (options.unifiedCognition) {
          const mirrored = await feishuMirror.ingestMessage(
            {
              message_id: msgId,
              chat_id: chatId,
              chat_type: typeof rawBody.chat_type === 'string' ? rawBody.chat_type : 'p2p',
              sender_id: typeof rawBody.sender_id === 'string' ? rawBody.sender_id : 'ou_external',
              sender_name: typeof rawBody.sender_name === 'string' ? rawBody.sender_name : 'External',
              sender_type: 'user',
              text,
              create_time: typeof rawBody.create_time === 'number' ? rawBody.create_time : now(),
              is_at_me: Boolean(rawBody.is_at_me),
              is_starred: Boolean(rawBody.is_starred),
            },
            { name: typeof rawBody.chat_name === 'string' ? rawBody.chat_name : undefined },
            { useCoalescer: true },
          );
          return { ok: true, kind, detail: { mirrored: true, message_id: mirrored.message.id } };
        }
        const processed = await feishuSensor.processMessage({
          message_id: msgId,
          chat_id: chatId,
          chat_type: typeof rawBody.chat_type === 'string' ? rawBody.chat_type : 'p2p',
          sender_id: typeof rawBody.sender_id === 'string' ? rawBody.sender_id : 'ou_external',
          sender_name: typeof rawBody.sender_name === 'string' ? rawBody.sender_name : 'External',
          sender_type: 'user',
          text,
          create_time: typeof rawBody.create_time === 'number' ? rawBody.create_time : now(),
          is_at_me: Boolean(rawBody.is_at_me),
          is_starred: Boolean(rawBody.is_starred),
        });
        return { ok: true, kind, detail: { processed } };
      }
      return { ok: false, kind: kind || 'unknown', detail: 'supported kinds: chat, feishu_message' };
    },
    onMeetingEnded: (meetingId) => handleMeetingEndedIdempotent(meetingId),
    onUserStateChanged: (prev, next) => {
      const tsNow = now();
      if (hasFreshInMeetingEvidence(db.getUserState(), tsNow)) {
        const startedPending = maybeStartPendingMeetingCapture(tsNow);
        // Q13: Auto-create live Meeting Room when active meeting audio/state starts without preload
        const activeMtgState = meetingRoom.getActiveMeetingState();
        if (
          !startedPending &&
          !activeMtgState.paused &&
          options.unifiedCognition &&
          (!prev.in_meeting || next.mic_busy)
        ) {
          const live = meetingRoom.ensureAutoLiveMeeting({ frontApp: next.front_app });
          activeMeetingIds.add(live.meetingId);
        }
      }
      // Q12: Track accurate away start timestamp and generate return-from-idle Chief Briefing
      // even when all items were auto-handled cleanly while away!
      const isNowAway = next.locked || next.idle >= triggers.delivery.mac_idle_s;
      const wasAway = prev.locked || prev.idle >= triggers.delivery.mac_idle_s;
      if (isNowAway && awayStartedAt === null) {
        awayStartedAt = Math.max(0, tsNow - Math.max(0, next.idle) * 1000);
      }
      if (wasAway && !isNowAway) {
        const effectiveAwayStart = awayStartedAt ?? Math.max(0, tsNow - Math.max(prev.idle, 60) * 1000);
        awayStartedAt = null;
        const awayMin = Math.max(1, Math.round((tsNow - effectiveAwayStart) / 60_000));
        const hasOpen = db.listOpenMatters(10).length > 0;
        const hasHandledWhileAway = db
          .listMatters({ statuses: ['sent', 'undone'], limit: 20 })
          .some((m) => m.updated_at >= effectiveAwayStart);
        if (hasOpen || hasHandledWhileAway) {
          twin.generateChiefBriefing('return_from_idle', { awayMinutes: awayMin });
        }
      }
      httpServer?.emitGhostLarkBadge();
    },
    heartbeatMs: options.heartbeatMs,
    now,
    handoffStreamer: async (threadId, text, cwd, onChunk) => {
      const res = await streamCodexResume(threadId, text, cwd, onChunk, {
        model: triggers.codex?.model,
        stallTimeoutMs: repos.defaults.stall_timeout_s * 1000,
        runner: codex,
      });
      return {
        ok: res.ok,
        output: res.rawText,
        error: res.error,
      };
    },
  });

  // R27 P1-8: Reconcile any Undo descriptors stranded in `status: 'undoing'` across an engine crash
  // so uncertainty about whether the external reversal committed is preserved (`outcome: 'unknown'`)
  // AND subsequent Undo attempts are never permanently blocked by `'undo_in_progress'`.
  const recoveredUndoLedgers = db.recoverOrphanedUndoDescriptors();
  for (const recLedger of recoveredUndoLedgers) {
    const card = db.getCard(recLedger.thread_key);
    if (card && card.state === 'done' && card.payload_sha === recLedger.payload_sha) {
      void cards.markDone(recLedger.thread_key, {
        outcome: 'unknown',
        ledgerId: recLedger.id,
        summaryLine: '⚠️ 撤销结果不确定，请核对或重试撤销核验',
        expectedPayloadSha: recLedger.payload_sha,
        requireOpen: false,
      });
    }
    bus.emit({ type: 'ledger.update', ledger: recLedger });
  }

  // R3-14, R4-13, R4-17 & R5/R8/R9 S5 restart recovery:
  // 1. Reconcile stranded Round 7 bind-card parents in `awaiting_decision` + `spec_review` carrying
  //    stale `implementation_owner` so binding a repo after upgrade proceeds cleanly.
  // 2. R4-17: Scan `awaiting_decision` + `pr_ready` jobs for shared repositories (>1 distinct service)
  //    lacking verified `reviewedGateFingerprints` covering EVERY mapped service; atomically invalidate
  //    the open PR card and queue `implementing` revalidation so ALL services' gates run first!
  for (const awaitingJob of db.listAllJobsByStates(['awaiting_decision'])) {
    if (awaitingJob.scenario !== 's5_spec') continue;
    const awaitingSess = awaitingJob.result?.spec_session as
      | (Record<string, unknown> & { stage?: string })
      | undefined;
    if (awaitingSess?.stage === 'spec_review' && awaitingJob.result?.implementation_owner != null) {
      db.mergeJobResult(
        awaitingJob.id,
        { implementation_owner: null, checkpoint: 'reconciled_stale_impl_owner_on_restart' },
        now(),
      );
      continue;
    }
    if (awaitingSess?.stage === 'pr_ready') {
      // R4-17: ONLY invalidate & requeue when an OPEN PR card is still awaiting decision!
      // NEVER requeue already-completed (`done`) or `collapsed` deliveries!
      const existingPrCard = cards.get(awaitingJob.thread_key);
      if (!existingPrCard || existingPrCard.state !== 'open') {
        continue;
      }
      const unverifiedShared = findUnverifiedSharedRepoWorkspaces(awaitingJob, repos.services);
      if (unverifiedShared.length > 0) {
        const revalReason = `升级复验：共享仓库缺少完整服务门禁覆盖（${unverifiedShared.join(', ')}）`;
        let collapsedPrCard: Card | null = null;
        let requeued = false;
        db.transaction(() => {
          const openPrCard = db.getCard(awaitingJob.thread_key);
          if (!openPrCard || openPrCard.state !== 'open') {
            return;
          }
          db.cancelPendingDecisions(awaitingJob.thread_key, revalReason);
          const collapsed = db.updateCardState(
            awaitingJob.thread_key,
            'collapsed',
            { collapse_reason: revalReason },
            now(),
            undefined,
            undefined,
            true,
          );
          if (!collapsed.updated) {
            return;
          }
          collapsedPrCard = collapsed.card;
          db.mergeJobResult(
            awaitingJob.id,
            {
              spec_session: {
                ...awaitingSess,
                stage: 'implementing',
              },
              implementation_owner: awaitingJob.id,
              pending_work: null,
              checkpoint: 'shared_repo_gate_revalidation_queued',
            },
            now(),
          );
          db.updateJob(awaitingJob.id, { state: 'queued', heartbeat_at: now() });
          requeued = true;
        });
        if (requeued && collapsedPrCard) {
          const cc = collapsedPrCard as Card;
          bus.emit({
            type: 'card.state',
            thread_key: cc.thread_key,
            state: 'collapsed',
            reason: revalReason,
          });
          bus.emit({ type: 'card.upsert', card: cc });
          if (cc.feishu_msg_id) {
            void cards.scheduleFeishuPatch(cc.feishu_msg_id, cc.thread_key);
          }
        }
      }
    }
  }

  // R42 P1-06: Preserve `rowid ASC` FIFO across `s1_reply`, `s2_soc`, `s3_meego`, `wait_reply`, and non-S5
  // `repo_bound` continuations on restart; ONLY defer child `s5_spec` `repo_bound` jobs behind parent `s5_spec` jobs!
  const resumedQueuedJobIds: string[] = [];
  const resumedSpecJobIds = new Set<string>();
  const allRecoverable = db.listAllJobsByStates(['queued', 'running']);
  const isS5RepoBoundJob = (j: (typeof allRecoverable)[number]): boolean => {
    const pw = j.result?.pending_work as PendingJobWork | undefined;
    return pw?.kind === 'repo_bound' && pw.resume.scenario === 's5_spec';
  };
  const orderedRecoverable = [
    ...allRecoverable.filter((j) => !isS5RepoBoundJob(j)),
    ...allRecoverable.filter((j) => isS5RepoBoundJob(j)),
  ];

  for (const job of orderedRecoverable) {
    // Interrupted external write: preserve ambiguity rather than blindly re-executing!
    if (job.state === 'running' && job.result?.external_write_started === true) {
      db.mergeJobResult(job.id, { interrupted_external_write: true, checkpoint: 'ambiguous' }, now());
      db.updateJob(job.id, { state: 'reported', heartbeat_at: now() });
      continue;
    }

    // Interrupted S5 implementing stage: resume `onSpecApproved` with `{ resumeImplementing: true }` (R4-01, R5 & R6)
    const specSess = job.result?.spec_session as
      | { stage?: string; jobId?: string; codexThread?: string | null; spec?: unknown }
      | undefined;
    const implOwner =
      typeof job.result?.implementation_owner === 'string'
        ? job.result.implementation_owner
        : undefined;
    if (
      job.scenario === 's5_spec' &&
      (job.state === 'running' || job.state === 'queued') &&
      (specSess?.stage === 'implementing' || implOwner === job.id) &&
      (!specSess?.jobId || specSess.jobId === job.id)
    ) {
      resumedSpecJobIds.add(job.id);
      resumedQueuedJobIds.push(job.id);
      enqueueLaneWork({
        id: job.id,
        lane: 'grill',
        scenario: 's5_spec',
        threadKey: job.thread_key,
        run: async () => {
          inFlightSpecJobIds.add(job.id);
          try {
            await (specRunner.onSpecApproved as (
              id: string,
              opts?: Record<string, unknown>,
            ) => ReturnType<SpecJobRunner['onSpecApproved']>)(job.id, {
              resumeImplementing: true,
            });
          } finally {
            inFlightSpecJobIds.delete(job.id);
          }
        },
      });
      continue;
    }

    // R6 Additional S5 restart gap: If an `s5_spec` parent ALREADY progressed to `spec_review` / `pr_ready`
    // or has a persisted `spec_session.spec`, NEVER fall through to stale `pending_work: star_handoff`
    // (which would call `specRunner.start()` and wipe the approved session with a fresh grill)!
    if (
      job.scenario === 's5_spec' &&
      (specSess?.stage === 'spec_review' || specSess?.stage === 'pr_ready' || Boolean(specSess?.spec)) &&
      (job.result?.pending_work as { kind?: string } | undefined)?.kind !== 'repo_bound'
    ) {
      if (specSess?.stage === 'pr_ready') {
        resumedSpecJobIds.add(job.id);
      }
      db.mergeJobResult(
        job.id,
        {
          pending_work: null,
          ...(specSess?.stage === 'spec_review' ? { implementation_owner: null } : {}),
          checkpoint: 'preserved_spec_session_on_restart',
        },
        now(),
      );
      db.updateJob(job.id, { state: 'awaiting_decision', heartbeat_at: now() });
      continue;
    }

    // R4-11: Interrupted S5 initial grill (entered `SpecJobRunner.start()` before first model response!)
    if (
      job.scenario === 's5_spec' &&
      (job.state === 'running' || job.state === 'queued') &&
      specSess?.stage === 'grill' &&
      !specSess.codexThread
    ) {
      const savedInput = job.result?.initial_input as
        | { title?: string; source_url?: string; description?: string; service_id?: string }
        | undefined;
      const pendingStar = job.result?.pending_work as
        | { kind?: string; title?: string; description?: string; sourceUrl?: string }
        | undefined;
      const startTitle =
        savedInput?.title ?? (pendingStar?.kind === 'star_handoff' ? pendingStar.title : undefined);
      if (startTitle) {
        resumedQueuedJobIds.push(job.id);
        enqueueLaneWork({
          id: job.id,
          lane: 'grill',
          scenario: 's5_spec',
          threadKey: job.thread_key,
          run: async () => {
            await specRunner.start({
              job_id: job.id,
              title: startTitle,
              description:
                savedInput?.description ??
                (pendingStar?.kind === 'star_handoff' ? pendingStar.description : undefined),
              source_url:
                savedInput?.source_url ??
                (pendingStar?.kind === 'star_handoff' ? pendingStar.sourceUrl : undefined),
              service_id: savedInput?.service_id,
            });
          },
        });
        continue;
      }
    }

    const work = job.result?.pending_work as PendingJobWork | undefined;
    if (!work || typeof work !== 'object' || !('kind' in work)) {
      if (job.state === 'running' || job.state === 'queued') {
        db.mergeJobResult(job.id, { interrupted_no_checkpoint: true }, now());
        db.updateJob(job.id, { state: 'reported', heartbeat_at: now() });
      }
      continue;
    }

    // Note: orphaned `s2_soc` rows were already cancelled & re-armed on `fingerprints` by `recoverOrphanedClaims`;
    // only resume `s2_soc` here if it still genuinely owns its fingerprint!
    if (work.kind === 's2_soc' && !gate.verifyOwner(work.fp, job.id, work.episodeGen)) {
      db.updateJob(job.id, { state: 'cancelled', heartbeat_at: now() });
      continue;
    }

    // R5/R6/R8 S5 restart single-owner check: deduplicate child `repo_bound` when parent spec is genuinely
    // resumed / implementing / pr_ready / done, while reconciling stranded `awaiting_decision/spec_review`!
    if (work.kind === 'repo_bound' && work.resume.scenario === 's5_spec') {
      const targetSpecJobId = String(work.resume.payload.spec_job_id ?? work.resume.job_id);
      if (isParentSpecActivelyImplementing(targetSpecJobId, resumedSpecJobIds)) {
        db.mergeJobResult(
          job.id,
          {
            deduped_by_parent_spec: true,
            parent_spec_job_id: targetSpecJobId,
            checkpoint: 'deduped_on_restart',
          },
          now(),
        );
        db.updateJob(job.id, { state: 'done', heartbeat_at: now() });
        continue;
      }
      resumedSpecJobIds.add(targetSpecJobId);
    }

    // R4-13: Wait reply continuations honor retry backoff & original outbound wait anchor!
    if (work.kind === 'wait_reply') {
      const liveWait = db.getWait(work.wait.job_id);
      if (!liveWait || liveWait.after_msg_id !== work.wait.after_msg_id) {
        db.mergeJobResult(job.id, { checkpoint: 'wait_anchor_gone' }, now());
        db.updateJob(job.id, { state: 'cancelled', heartbeat_at: now() });
        continue;
      }
      const nextRetryAt =
        typeof job.result?.next_retry_at === 'number' && Number.isFinite(job.result.next_retry_at)
          ? job.result.next_retry_at
          : 0;
      if (job.state === 'queued' && nextRetryAt > now()) {
        // Still inside backoff window — keep `queued` for `tick()` without premature run!
        continue;
      }
      const alreadyOwned =
        liveWait.claim_job_id === job.id &&
        liveWait.claim_reply_msg_id === work.replyMsgId;
      const claimed =
        alreadyOwned ||
        db.claimWaitContinuation(
          liveWait.job_id,
          liveWait.after_msg_id,
          job.id,
          work.replyMsgId,
          now(),
        );
      if (!claimed) {
        continue;
      }
      if (job.state === 'running') {
        db.mergeJobResult(job.id, { checkpoint: 'requeued_after_restart' }, now());
        db.updateJob(job.id, { state: 'queued', heartbeat_at: now() });
      }
      const lane: BudgetLane =
        job.result?.lane === 'reply' || job.result?.lane === 'fix' || job.result?.lane === 'grill'
          ? job.result.lane
          : job.scenario === 's3_meego'
            ? 'fix'
            : 'reply';
      resumedQueuedJobIds.push(job.id);
      persistAndEnqueueJob({
        id: job.id,
        lane,
        scenario: job.scenario,
        threadKey: job.thread_key,
        work: { ...work, wait: liveWait },
        skipCreate: true,
      });
      continue;
    }

    if (job.state === 'running') {
      db.mergeJobResult(job.id, { checkpoint: 'requeued_after_restart' }, now());
      db.updateJob(job.id, { state: 'queued', heartbeat_at: now() });
    }

    const lane: BudgetLane =
      job.result?.lane === 'reply' || job.result?.lane === 'fix' || job.result?.lane === 'grill'
        ? job.result.lane
        : job.scenario === 's1_reply'
          ? 'reply'
          : job.scenario === 's5_spec'
            ? 'grill'
            : 'fix';
    if (work.kind === 's2_soc') {
      pendingSocAlerts.set(work.fp, work.alert);
    } else if (work.kind === 'repo_bound' && work.resume.scenario === 's2_soc') {
      const rawP = work.resume.payload ?? {};
      const fp = String(rawP.fp ?? rawP.alert_fp ?? job.fp ?? '');
      const expectedGen = extractExpectedEpisodeGen(rawP);
      const fpRow = fp ? db.getFingerprint(fp) : null;
      if (
        !fpRow ||
        fpRow.recovered_at !== null ||
        (expectedGen !== undefined && fpRow.episode_gen !== expectedGen)
      ) {
        db.updateJob(job.id, { state: 'cancelled', heartbeat_at: now() });
        continue;
      }
      const alert = (
        rawP.alert && typeof rawP.alert === 'object' ? rawP.alert : rawP
      ) as unknown as ParsedSocAlert;
      pendingSocAlerts.set(fp, alert);
    }
    resumedQueuedJobIds.push(job.id);
    persistAndEnqueueJob({
      id: job.id,
      lane,
      scenario: job.scenario,
      threadKey: job.thread_key,
      fp: job.fp ?? undefined,
      episodeGen:
        work.kind === 's2_soc'
          ? work.episodeGen
          : work.kind === 'repo_bound' && work.resume.scenario === 's2_soc'
            ? extractExpectedEpisodeGen(work.resume.payload)
            : undefined,
      work,
      skipCreate: true,
    });
  }

  // R4-13: Release orphaned wait continuation claims whose continuation job is no longer queued/running!
  db.releaseStaleWaitClaims(new Set(resumedQueuedJobIds));

  // R4-13: Periodically schedule due retryable `wait_reply` continuations under their original outbound anchor!
  const scheduleDueRetryableWaitJobs = (ts: number): string[] => {
    if (stopping) return [];
    const dueJobs = db.listDueRetryableWaitJobs(ts);
    const scheduled: string[] = [];
    for (const job of dueJobs) {
      if (scheduledJobIds.has(job.id)) continue;
      const work = job.result?.pending_work as PendingJobWork | undefined;
      if (!work || work.kind !== 'wait_reply') continue;
      const liveWait = db.getWait(work.wait.job_id);
      if (!liveWait || liveWait.after_msg_id !== work.wait.after_msg_id) {
        db.mergeJobResult(job.id, { checkpoint: 'wait_anchor_gone' }, ts);
        db.updateJob(job.id, { state: 'cancelled', heartbeat_at: ts });
        continue;
      }
      const alreadyOwned =
        liveWait.claim_job_id === job.id &&
        liveWait.claim_reply_msg_id === work.replyMsgId;
      const claimed =
        alreadyOwned ||
        db.claimWaitContinuation(
          liveWait.job_id,
          liveWait.after_msg_id,
          job.id,
          work.replyMsgId,
          ts,
        );
      if (!claimed) continue;
      const lane: BudgetLane =
        job.result?.lane === 'reply' || job.result?.lane === 'fix' || job.result?.lane === 'grill'
          ? job.result.lane
          : job.scenario === 's3_meego'
            ? 'fix'
            : 'reply';
      persistAndEnqueueJob({
        id: job.id,
        lane,
        scenario: job.scenario,
        threadKey: job.thread_key,
        work: { ...work, wait: liveWait },
        skipCreate: true,
      });
      scheduled.push(job.id);
    }
    return scheduled;
  };

  drainDeferredBudgetedQueue = (ts: number = now(), excludeJobId?: string): void => {
    if (stopping) return;
    for (const qJob of db.listAllJobsByStates(['queued'])) {
      if (qJob.id === excludeJobId || scheduledJobIds.has(qJob.id)) continue;
      const pw = qJob.result?.pending_work as PendingJobWork | undefined;
      if (!pw) continue;
      const isBudgeted = isDailyBudgetedWork(pw);
      const isExemptSocContinuation =
        !isBudgeted &&
        (pw.kind === 's2_soc' || (pw.kind === 'repo_bound' && pw.resume.scenario === 's2_soc'));
      // R42 P0-09: Never skip a queued `s2_soc` or `repo_bound(s2_soc)` job that escalated to P0 (`!isBudgeted`),
      // and never `break` early before inspecting later P0-exempt SOC jobs!
      if (!isBudgeted && !isExemptSocContinuation) continue;
      if (isBudgeted && !canReserveDailyCodexSlot(ts)) continue;

      if (pw.kind === 's1_reply') {
        persistAndEnqueueJob({
          id: qJob.id,
          lane: 'reply',
          scenario: 's1_reply',
          threadKey: qJob.thread_key,
          work: pw,
          skipCreate: true,
          fromDeferredSweep: true,
        });
      } else if (pw.kind === 's3_meego') {
        persistAndEnqueueJob({
          id: qJob.id,
          lane: 'fix',
          scenario: 's3_meego',
          threadKey: qJob.thread_key,
          work: pw,
          skipCreate: true,
          fromDeferredSweep: true,
        });
      } else if (pw.kind === 'wait_reply') {
        const nextRetryAt = Number(qJob.result?.next_retry_at ?? 0) || 0;
        if (nextRetryAt > ts) continue;
        const liveWait = db.getWait(pw.wait.job_id);
        if (!liveWait || liveWait.after_msg_id !== pw.wait.after_msg_id) {
          db.mergeJobResult(qJob.id, { checkpoint: 'wait_anchor_gone' }, ts);
          db.updateJob(qJob.id, { state: 'cancelled', heartbeat_at: ts });
          continue;
        }
        const alreadyOwned =
          liveWait.claim_job_id === qJob.id &&
          liveWait.claim_reply_msg_id === pw.replyMsgId;
        const claimed =
          alreadyOwned ||
          db.claimWaitContinuation(
            liveWait.job_id,
            liveWait.after_msg_id,
            qJob.id,
            pw.replyMsgId,
            ts,
          );
        if (!claimed) continue;
        const lane: BudgetLane =
          qJob.result?.lane === 'reply' || qJob.result?.lane === 'fix' || qJob.result?.lane === 'grill'
            ? qJob.result.lane
            : qJob.scenario === 's3_meego'
              ? 'fix'
              : 'reply';
        persistAndEnqueueJob({
          id: qJob.id,
          lane,
          scenario: qJob.scenario,
          threadKey: qJob.thread_key,
          work: { ...pw, wait: liveWait },
          skipCreate: true,
          fromDeferredSweep: true,
        });
      } else if (pw.kind === 's2_soc') {
        if (!gate.verifyOwner(pw.fp, qJob.id, pw.episodeGen)) {
          db.updateJob(qJob.id, { state: 'cancelled', heartbeat_at: ts });
          continue;
        }
        persistAndEnqueueJob({
          id: qJob.id,
          lane: 'fix',
          scenario: 's2_soc',
          threadKey: qJob.thread_key,
          fp: pw.fp,
          episodeGen: pw.episodeGen,
          work: pw,
          skipCreate: true,
          fromDeferredSweep: true,
        });
      } else if (pw.kind === 'repo_bound') {
        // R41 P1-05: Drain deferred non-P0 `s2_soc` and `s3_meego` `repo_bound` continuations in FIFO order!
        if (pw.resume.scenario === 's2_soc') {
          const rawP = pw.resume.payload ?? {};
          const fp = String(rawP.fp ?? rawP.alert_fp ?? '');
          const expectedGen = extractExpectedEpisodeGen(rawP);
          const fpRow = fp ? db.getFingerprint(fp) : null;
          if (
            !fpRow ||
            fpRow.recovered_at !== null ||
            (expectedGen !== undefined && fpRow.episode_gen !== expectedGen)
          ) {
            db.updateJob(qJob.id, { state: 'cancelled', heartbeat_at: ts });
            continue;
          }
          persistAndEnqueueJob({
            id: qJob.id,
            lane: 'fix',
            scenario: 's2_soc',
            threadKey: qJob.thread_key,
            fp,
            episodeGen: expectedGen,
            work: pw,
            skipCreate: true,
            fromDeferredSweep: true,
          });
        } else if (pw.resume.scenario === 's3_meego') {
          persistAndEnqueueJob({
            id: qJob.id,
            lane: 'fix',
            scenario: 's3_meego',
            threadKey: qJob.thread_key,
            work: pw,
            skipCreate: true,
            fromDeferredSweep: true,
          });
        }
      }
    }
  };

  let tickTimer: NodeJS.Timeout | null = null;
  let focusTimer: NodeJS.Timeout | null = null;
  let focusTickInFlight = false;
  let pulseTimer: NodeJS.Timeout | null = null;
  let awayStartedAt: number | null = null;
  let lastServerHistorySyncAt = 0;
  let tickInFlight = false;
  let startedHttp = false;

  const tick = (): Promise<RuntimeTickResult> => {
    const runPromise = (async (): Promise<RuntimeTickResult> => {
      if (stopping) {
        return { feishu: null, claimedSocFps: [], clock: null };
      }

      // R40 P1-12: Drain existing FIFO backlog (`rowid ASC`) BEFORE polling fresh traffic so yesterday's
      // deferred work can NEVER be starved by new arrivals at the day boundary!
      try {
        drainDeferredBudgetedQueue(now());
      } catch {
        // Best-effort FIFO drain.
      }

      // R4-13: Re-claim & retry any due saved `wait_reply` continuations BEFORE polling & deadline sweeps!
      try {
        scheduleDueRetryableWaitJobs(now());
      } catch {
        // Best-effort retry scheduling.
      }

      // R3-16: Retry resolving canonical `oc_...` chat_id for any pending DM waits before polling!
      try {
        const unresolvedWaits = db.listUnresolvedWaits();
        for (const w of unresolvedWaits) {
          await executor.resolveWaitChatId(w);
        }
      } catch {
        // Best-effort retry.
      }

      let feishu: RuntimeTickResult['feishu'] = null;
      let feishuError: string | undefined;
      try {
        if (!options.commandRunner) {
          const opsStatus = larkChatOps.getStatus();
          if (opsStatus.hasLogin && now() - lastServerHistorySyncAt >= 30_000) {
            lastServerHistorySyncAt = now();
            const syncRes = await larkChatOps.syncRecentChatsFromServer({
              maxChats: 10,
              perChatCount: 15,
            });
            funnel.connectors.recordFeishuActivity(syncRes.newMessages, now());
            feishu = {
              chatsChecked: syncRes.checkedChats,
              messagesProcessed: syncRes.newMessages,
              triaged: syncRes.newMessages,
            };
          } else {
            if (larkChatOps.isConnected()) {
              funnel.connectors.recordFeishuActivity(0, now());
            }
            feishu = {
              chatsChecked: opsStatus.knownChats,
              messagesProcessed: 0,
              triaged: 0,
            };
          }
        } else if (options.unifiedCognition) {
          if (larkChatOps.isConnected()) {
            // Personal real-time Feishu WebSocket is live — keep connector heartbeat healthy without redundant lark-cli polling!
            funnel.connectors.recordFeishuActivity(0, now());
            feishu = {
              chatsChecked: larkChatOps.getStatus().knownChats,
              messagesProcessed: 0,
              triaged: 0,
            };
          } else {
            const mirrorRes = await feishuMirror.syncOnce();
            feishu = {
              chatsChecked: mirrorRes.syncedChats,
              messagesProcessed: mirrorRes.newMessages,
              triaged: mirrorRes.newMessages,
            };
          }
        } else {
          feishu = await feishuSensor.poll();
        }
      } catch (err) {
        feishuError = err instanceof Error ? err.message : String(err);
      }

      try {
        await delegation.tickCountdowns();
      } catch {
        // Best-effort countdown execution tick.
      }

      try {
        await funnel.connectors.pollDueConnectors();
      } catch {
        // Best-effort incremental platform connector polling.
      }

      try {
        autonomy.sweepExpiredWatchers(now());
      } catch {
        // Best-effort live watcher deadline sweep.
      }

      const claimedSocFps: string[] = [];
      if (!options.unifiedCognition) {
        try {
          const dueClaimed = gate.flushDueGroupWaits((fpRec) => `s2_${fpRec.fp}_${now()}`, now());
          for (const item of dueClaimed) {
            claimedSocFps.push(item.fp);
            const alertPayload = item.payload as unknown as ParsedSocAlert;
            persistAndEnqueueJob({
              id: item.jobId,
              lane: 'fix',
              scenario: 's2_soc',
              threadKey: `soc:${item.fp}`,
              fp: item.fp,
              episodeGen: item.episodeGen,
              work: {
                kind: 's2_soc',
                fp: item.fp,
                episodeGen: item.episodeGen,
                mergedHits: item.hits,
                alert: alertPayload,
              },
            });
          }
        } catch {
          // Never let due-wait flushing prevent clock ticks.
        }
      }

      try {
        drainDeferredBudgetedQueue(now());
      } catch {
        // Best-effort deferred queue sweep.
      }

      // R35 P0-5, R36 P1-5, R39 P1-15 & R40 P1-17: Retry remote Feishu interrupt delivery,
      // failed compensating patches, AND uncertain closed/superseded interrupt sends!
      try {
        await reconcileUncertainClosedInterruptSends();
        await cards.retryPendingCompensatingPatches();
        for (const openIntCard of db.listUnsentOpenInterruptCards()) {
          tryDeliverRemoteInterrupt(openIntCard);
        }
      } catch {
        // Best-effort interrupt retry.
      }

      let clock: ClockTickSummary | null = null;
      let clockError: string | undefined;
      try {
        clock = await clockSensor.tick();
      } catch (err) {
        clockError = err instanceof Error ? err.message : String(err);
      }

      // R4-19: Require FRESH live `in_meeting` evidence (`in_meeting_at`, NEVER refreshed by unrelated
      // idle/front_app patches!) before restarting ear capture inside `tick()`!
      if (!stopping) {
        const tsNow = now();
        if (hasFreshInMeetingEvidence(db.getUserState(), tsNow)) {
          maybeStartPendingMeetingCapture(tsNow);
        }
      }

      return {
        feishu,
        ...(feishuError ? { feishuError } : {}),
        claimedSocFps,
        clock,
        ...(clockError ? { clockError } : {}),
      };
    })();

    activeTickPromises.add(runPromise);
    runPromise.finally(() => {
      activeTickPromises.delete(runPromise);
    });
    return runPromise;
  };

  const flushPending = async (): Promise<void> => {
    await funnel.flushPending();
    await feishuMirror.drainTriageQueue();
    await knowledge.drainAutoQueue();
    await larkWsSensor.flushPending();
    await cards.flushPatches();
    await reconcileUncertainClosedInterruptSends();
    await cards.retryPendingCompensatingPatches();
    while (
      activeTickPromises.size > 0 ||
      activeJobPromises.size > 0 ||
      pendingAsync.size > 0 ||
      laneQueues.reply.length > 0 ||
      laneQueues.fix.length > 0 ||
      laneQueues.grill.length > 0
    ) {
      drainLane('reply');
      drainLane('fix');
      drainLane('grill');
      await Promise.allSettled([...activeTickPromises, ...activeJobPromises, ...pendingAsync]);
      await larkWsSensor.flushPending();
      await cards.flushPatches();
      await reconcileUncertainClosedInterruptSends();
      await cards.retryPendingCompensatingPatches();
    }
  };

  const start = async (
    listenOpts: {
      host?: string;
      port?: number;
      startWs?: boolean;
      startTimer?: boolean;
      bootstrap?: boolean;
    } = {},
  ): Promise<{ host: string; port: number; url: string; wsStarted: boolean }> => {
    const parsed = parseBindAddress(triggers.server.bind);
    const host = listenOpts.host ?? parsed.host;
    const port = listenOpts.port ?? parsed.port;

    const bound = await httpServer.listen(host, port);
    startedHttp = true;

    // Materialize isolated `$CODEX_HOME/config.toml` for the active Provider (e.g. SupaMec Gateway Codex)
    if (dbPath !== ':memory:') {
      try {
        const plan = await providerManager.materializeActiveLaunchPlan();
        applyProviderPlan(plan);
      } catch (err) {
        logger.warn('provider', 'Failed to materialize initial provider launch plan', formatErrorMeta(err));
      }
    }

    let bootstrapPromise: Promise<void> = Promise.resolve();
    if (listenOpts.bootstrap === true) {
      await bootstrap({ discoverCli: true }).catch(() => {});
    } else if (listenOpts.bootstrap !== false && !options.commandRunner) {
      bootstrapPromise = bootstrap({ discoverCli: true })
        .then(() => undefined)
        .catch(() => {});
      track(bootstrapPromise);
    }

    let wsStarted = false;
    if (listenOpts.startWs !== false) {
      wsStarted = await larkWsSensor.start();
      if (!options.commandRunner) {
        track(larkChatOps.start().catch(() => {}));
      }
    }

    if (listenOpts.startTimer !== false && !tickTimer) {
      delegation.startScheduler();
      const intervalMs = Math.max(1000, triggers.feishu.poll_interval_s * 1000);
      tickTimer = setInterval(() => {
        if (tickInFlight || stopping) return;
        tickInFlight = true;
        void tick()
          .catch(() => {})
          .finally(() => {
            tickInFlight = false;
          });
      }, intervalMs);
      tickTimer.unref?.();

      if (options.unifiedCognition && !focusTimer) {
        if (!options.commandRunner) {
          // Single-source WebSocket zombie / sleep-wake safety net: every ~30s pull server `history()` directly!
          focusTimer = setInterval(() => {
            if (focusTickInFlight || stopping || !larkChatOps.getStatus().hasLogin) return;
            if (now() - lastServerHistorySyncAt < 25_000) return;
            focusTickInFlight = true;
            lastServerHistorySyncAt = now();
            void larkChatOps
              .syncRecentChatsFromServer({ maxChats: 10, perChatCount: 15 })
              .then((res) => {
                funnel.connectors.recordFeishuActivity(res.newMessages, now());
              })
              .catch(() => {})
              .finally(() => {
                focusTickInFlight = false;
              });
          }, 30_000);
          focusTimer.unref?.();
        } else {
          focusTimer = setInterval(() => {
            if (focusTickInFlight || stopping || larkChatOps.isConnected()) return;
            focusTickInFlight = true;
            void feishuMirror
              .syncFocusChatsOnly({ triggerCognition: true, asyncTriage: true })
              .catch(() => {})
              .finally(() => {
                focusTickInFlight = false;
              });
          }, 6_000);
          focusTimer.unref?.();
        }
      }
    }

    if (options.unifiedCognition && !options.commandRunner) {
      track(pulse.refresh().catch(() => {}));
      track(
        bootstrapPromise
          .then(async () => {
            if (stopping || !larkChatOps.getStatus().hasLogin) return;
            lastServerHistorySyncAt = now();
            await larkChatOps
              .syncRecentChatsFromServer({ maxChats: 10, perChatCount: 15 })
              .catch(() => {});
          })
          .catch(() => {}),
      );
      if (!pulseTimer) {
        pulseTimer = setInterval(() => {
          if (stopping) return;
          track(pulse.refresh().catch(() => {}));
        }, 15 * 60_000);
        pulseTimer.unref?.();
      }
    }

    return { ...bound, wsStarted };
  };

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopping = true;
    stopped = true;

    delegation.stopScheduler();
    funnel.dispose();
    appServer.close();

    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (focusTimer) {
      clearInterval(focusTimer);
      focusTimer = null;
    }
    if (pulseTimer) {
      clearInterval(pulseTimer);
      pulseTimer = null;
    }
    await feishuMirror.drainTriageQueue().catch(() => {});

    // Clear in-memory queues (persisted SQLite `state = 'queued'` rows remain intact for restart recovery!)
    for (const q of [laneQueues.reply, laneQueues.fix, laneQueues.grill]) {
      for (const item of q) {
        scheduledJobIds.delete(item.id);
      }
      q.length = 0;
    }

    for (const t of liveV1BurstTimers.values()) {
      clearTimeout(t);
    }
    liveV1BurstTimers.clear();
    larkWsSensor.stop();
    await larkChatOps.stop().catch(() => {});

    while (activeTickPromises.size > 0) {
      await Promise.allSettled([...activeTickPromises]);
    }

    // R4-18: Inspect EVERY stopEar outcome during runtime shutdown and persist `partial_capture = true`
    // in SQLite BEFORE `db.close()` whenever capture required forced kill or did not confirm clean exit!
    const activeToStop = [...activeMeetingIds];
    activeMeetingIds.clear();
    // R32 P1-5 & P1-7: Give ALL children (both native and `spawnEar` adapters) the full 60s graceful drain default!
    const shutdownStopTimeoutMs = options.earStopTimeoutMs ?? 60_000;
    await Promise.allSettled(
      activeToStop.map(async (mtgId) => {
        try {
          const stopRes = (await meetingRunner.stopEar(mtgId, shutdownStopTimeoutMs)) as
            | boolean
            | { stopped: boolean; partialCapture: boolean; timedOut: boolean; reason?: string };
          const stoppedOk = typeof stopRes === 'boolean' ? stopRes : Boolean(stopRes.stopped);
          const partialCapture = typeof stopRes === 'boolean' ? false : Boolean(stopRes.partialCapture);
          if (partialCapture || !stoppedOk) {
            db.setMeetingPartialCapture(mtgId, true);
          }
        } catch {
          db.setMeetingPartialCapture(mtgId, true);
        }
      }),
    );

    await larkWsSensor.flushPending();
    while (activeJobPromises.size > 0 || pendingAsync.size > 0) {
      await Promise.allSettled([...activeJobPromises, ...pendingAsync]);
    }
    await cards.flushPatches();

    if (startedHttp) {
      await httpServer.close();
      startedHttp = false;
    }
    try {
      twinV1.close();
    } catch {
      // ignore
    }
    db.close();
    // R3-03 & R4-04: Release Node-owned kernel flock AFTER DB closes (NEVER unlinking `<stateDir>/engine.lock`!)
    if (flockHandle) {
      flockHandle.releaseSync();
    }
  };

  return {
    logger,
    providerManager,
    db,
    bus,
    repos,
    triggers,
    gate,
    attention,
    router,
    cards,
    notifier,
    commandRunner,
    codex,
    appServer,
    delegation,
    autonomy,
    funnel,
    knowledge,
    pulse,
    feishuMirror,
    meetingRoom,
    worktree,
    executor,
    replyRunner,
    fixRunner,
    specRunner,
    stewardRunner,
    meetingRunner,
    memory,
    twin,
    twinV1,
    feishuSensor,
    larkWsSensor,
    larkChatOps,
    feishuMinutes,
    clockSensor,
    httpServer,
    recoveredOrphanFps,
    resumedQueuedJobIds,
    cancelledStalePendingDecisions,
    reconciledPendingDigests,
    bootstrap,
    tick,
    flushPending,
    start,
    stop,
  };
  } catch (err) {
    try {
      openedDb?.close();
    } catch {
      // ignore
    }
    flockHandle?.releaseSync();
    throw err;
  }
}

async function runCli(): Promise<void> {
  const runtime = createSpyRuntime({
    unifiedCognition: true,
    preferAppServer: true,
    useCodexKnowledgeSkill: true,
  });
  installProcessErrorHooks(runtime.logger);
  const bound = await runtime.start();
  runtime.logger.info('engine', 'SupaMec engine started and listening', {
    pid: process.pid,
    url: bound.url,
    wsStarted: bound.wsStarted,
    logFile: runtime.logger.logFilePath,
  });
  process.stdout.write(
    `[spy-engine] SupaMec 3.0 · Personal SuperAgent listening on ${bound.url} (ws=${bound.wsStarted ? 'on' : 'off'}, logs=${runtime.logger.logFilePath})\n`,
  );

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    runtime.logger.info('engine', `Received ${signal}, shutting down`, { pid: process.pid });
    process.stdout.write(`[spy-engine] received ${signal}, shutting down...\n`);
    void runtime
      .stop()
      .then(() => {
        runtime.logger.info('engine', 'Graceful shutdown completed', { pid: process.pid });
        process.exit(0);
      })
      .catch((err) => {
        runtime.logger.error('engine', 'Shutdown error', formatErrorMeta(err));
        process.exit(1);
      });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const isDirectEntrypoint =
  Boolean(process.argv[1]) &&
  resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]!);

if (isDirectEntrypoint) {
  void runCli().catch((err) => {
    const fallbackLogger = new SpyLogger(join(getDefaultStateDir(), 'logs'), { mirrorToConsole: true });
    fallbackLogger.fatal('engine', 'Fatal startup error', formatErrorMeta(err));
    process.stderr.write(`[spy-engine] fatal startup error: ${String(err)}\n`);
    process.exit(1);
  });
}
