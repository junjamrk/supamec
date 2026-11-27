import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AttentionEngine, type IntentKind } from './attention.js';
import { EventBus } from './bus.js';
import { CardStore } from './cards.js';
import {
  expandHome,
  getDefaultStateDir,
  loadReposConfig,
  loadTriggersConfig,
} from './config.js';
import { SpyDb } from './db.js';
import { ActionExecutor, type ExtendedContinuationHandler } from './execute.js';
import { Gate, type BudgetLane } from './gate.js';
import {
  FixJobRunner,
  parseMeegoContextOutput,
  type FixJobOutcome,
} from './jobs/fix.js';
import { MeetingJobRunner, type MeetingJobPorts } from './jobs/meeting.js';
import { ReplyJobRunner } from './jobs/reply.js';
import { SpecJobRunner } from './jobs/spec.js';
import { FeishuNotifier } from './notify.js';
import { RepoRouter } from './router.js';
import {
  CodexRunner,
  createDefaultCommandRunner,
  streamCodexResume,
} from './runner/codex.js';
import { GitWorktreeManager } from './runner/worktree.js';
import { ClockSensor, type ClockTickSummary } from './sensors/clock.js';
import {
  FeishuSensor,
  type IncomingReplyEvent,
  type ParsedMeegoPush,
  type ParsedSocAlert,
} from './sensors/feishu.js';
import { LarkWsSensor, type NormalizedMeetingEventIds } from './sensors/lark-ws.js';
import { createSpyServer, type SpyHttpServer } from './server.js';
import type {
  CardChannel,
  CodexRunnerPort,
  CommandRunner,
  FreshnessProbe,
  JobScenario,
  NotifierPort,
  ReposConfig,
  TriggersConfig,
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

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

/**
 * P0-06: Acquires an exclusive runtime lockfile (`<stateDir>/engine.lock`) using `O_CREAT|O_EXCL`
 * BEFORE opening SQLite or running orphan recovery, so starting a second engine instance can NEVER
 * clear a live instance's in-flight fingerprint claims!
 */
function acquireRuntimeLock(lockPath: string, token: string): void {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeSync(
          fd,
          JSON.stringify({ pid: process.pid, token, started_at: Date.now() }) + '\n',
        );
      } finally {
        closeSync(fd);
      }
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') throw err;

      let existingPid = -1;
      try {
        const raw = readFileSync(lockPath, 'utf8').trim();
        const parsed = JSON.parse(raw) as { pid?: unknown };
        if (typeof parsed.pid === 'number') existingPid = parsed.pid;
      } catch {
        // Corrupt/unreadable lockfile: if attempt 0, treat as stale and retry
      }

      if (existingPid > 0 && isPidAlive(existingPid)) {
        throw new Error(
          `AIU-SPY engine runtime lock already held by live process pid=${existingPid} (${lockPath})`,
        );
      }
      // Former owner is dead — remove stale lockfile and retry exclusive creation
      rmSync(lockPath, { force: true });
    }
  }
  throw new Error(`Failed to acquire AIU-SPY runtime lock (${lockPath})`);
}

function releaseRuntimeLock(lockPath: string, token: string): void {
  try {
    if (!existsSync(lockPath)) return;
    const raw = readFileSync(lockPath, 'utf8').trim();
    const parsed = JSON.parse(raw) as { pid?: unknown; token?: unknown };
    if (parsed.pid === process.pid && parsed.token === token) {
      rmSync(lockPath, { force: true });
    }
  } catch {
    // Ignore cleanup errors on shutdown.
  }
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
      kind: 's3_meego';
      push: ParsedMeegoPush;
      channel: CardChannel;
      resumeAnswer?: string;
      existingThread?: string | null;
    }
  | {
      kind: 'wait_reply';
      wait: WaitRecord;
      replyText: string;
      replyMsgId: string;
    }
  | {
      kind: 'star_handoff';
      title: string;
      description: string;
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
  worktree?: WorktreePort;
  freshness?: FreshnessProbe;
  spawnEar?: MeetingJobPorts['spawnEar'];
  acquireLock?: boolean;
  now?: () => number;
  heartbeatMs?: number;
}

export interface RuntimeTickResult {
  feishu: { chatsChecked: number; messagesProcessed: number; triaged: number } | null;
  feishuError?: string;
  claimedSocFps: string[];
  clock: ClockTickSummary | null;
  clockError?: string;
}

export interface SpyRuntime {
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
  worktree: WorktreePort;
  executor: ActionExecutor;
  replyRunner: ReplyJobRunner;
  fixRunner: FixJobRunner;
  specRunner: SpecJobRunner;
  meetingRunner: MeetingJobRunner;
  feishuSensor: FeishuSensor;
  larkWsSensor: LarkWsSensor;
  clockSensor: ClockSensor;
  httpServer: SpyHttpServer;
  recoveredOrphanFps: string[];
  resumedQueuedJobIds: string[];
  tick(): Promise<RuntimeTickResult>;
  flushPending(): Promise<void>;
  start(listenOpts?: { host?: string; port?: number; startWs?: boolean; startTimer?: boolean }): Promise<{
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
  const vendorDir = options.vendorDir ?? join(repoRoot, 'vendor', 'aiu');
  const meegoMutateScriptPath =
    options.meegoMutateScriptPath ?? join(repoRoot, 'engine', 'scripts', 'meego_mutate.py');
  const promptsDir = options.promptsDir ?? join(repoRoot, 'engine', 'prompts');
  const schemasDir = options.schemasDir ?? join(repoRoot, 'engine', 'schemas');
  const now = options.now ?? (() => Date.now());

  const useExclusiveLock = options.acquireLock ?? dbPath !== ':memory:';
  const lockPath = join(stateDir, 'engine.lock');
  const lockToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  if (dbPath !== ':memory:') {
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(stateDir, 'logs'), { recursive: true });
    mkdirSync(join(stateDir, 'ctx'), { recursive: true });
    mkdirSync(join(stateDir, 'memory'), { recursive: true });
    mkdirSync(join(stateDir, 'meetings'), { recursive: true });
  }

  // P0-06: Establish exclusive runtime ownership BEFORE opening DB or running orphan recovery!
  if (useExclusiveLock) {
    acquireRuntimeLock(lockPath, lockToken);
  }

  let db: SpyDb;
  try {
    db = new SpyDb(dbPath);
  } catch (err) {
    if (useExclusiveLock) releaseRuntimeLock(lockPath, lockToken);
    throw err;
  }

  let repos = options.repos ?? loadReposConfig(reposConfigPath);
  const triggers = options.triggers ?? loadTriggersConfig(triggersConfigPath);
  const selfUserId =
    options.selfUserId ??
    triggers.feishu.self_user_id ??
    process.env.FEISHU_USER_OPEN_ID ??
    'ou_self';

  const bus = new EventBus();
  const gate = new Gate(db, triggers, now);
  const attention = new AttentionEngine(db, triggers, now);
  const router = new RepoRouter(repos);
  const commandRunner = options.commandRunner ?? createDefaultCommandRunner();
  const codex: CodexRunnerPort =
    options.codexRunner ??
    new CodexRunner({
      defaultModel: triggers.codex?.model,
      skillsDir: triggers.codex?.skills_dir,
      defaultStallTimeoutMs: repos.defaults.stall_timeout_s * 1000,
    });
  const worktree = options.worktree ?? new GitWorktreeManager(commandRunner);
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

  // P0-06: Recover orphaned `inflight_job` claims ONLY AFTER exclusive lock is acquired!
  const recoveredOrphanFps = gate.recoverOrphanedClaims(new Set(), now());

  // Track background async promises, active tick promises, and lane-bounded job execution (P1-04 / R2-04)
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
          // P1-04 / P2-03: Update the single canonical job row & release owner-checked fingerprint lock on exit!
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
          laneActiveCount[lane] = Math.max(0, laneActiveCount[lane] - 1);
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
    const cap = Math.max(1, triggers.budget.lanes[item.lane]);
    const willRunImmediately = laneActiveCount[item.lane] < cap && laneQueues[item.lane].length === 0;
    laneQueues[item.lane].push(item);
    drainLane(item.lane);
    return willRunImmediately ? 'running' : 'queued';
  };

  // State shared across SOC alerts / remote Interrupt dispatch / meetings
  const pendingSocAlerts = new Map<string, ParsedSocAlert>();
  const recoveredAlertFps = new Set<string>();
  const remoteInterruptSent = new Set<string>();
  const activeMeetingIds = new Set<string>();

  // Forward-declared references so circular callbacks bind cleanly
  let specRunner!: SpecJobRunner;
  let fixRunner!: FixJobRunner;
  let replyRunner!: ReplyJobRunner;
  let meetingRunner!: MeetingJobRunner;
  let feishuSensor!: FeishuSensor;
  let executor!: ActionExecutor;

  // P1-07: Shared Meego context decoder (`parseMeegoContextOutput`) across admission, execution, & clock!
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
    if (
      triggers.meego.allow_local_caller ||
      (!triggers.meego.user_key && !triggers.meego.requester_email)
    ) {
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
      pushExpected(selfUserId);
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

  const freshnessProbe: FreshnessProbe = {
    hasHumanReply: async (chatId, afterMsgId) => {
      if (options.freshness?.hasHumanReply) {
        return options.freshness.hasHumanReply(chatId, afterMsgId);
      }
      return feishuSensor.hasHumanReply(chatId, afterMsgId);
    },
    getMeegoStatus: (url, expectedAssignee) => fetchMeegoStatusImpl(url, expectedAssignee),
  };

  /**
   * P1-14: Starts `spy-ear` idempotently for the pending preloaded calendar meeting
   * whenever Mac transitions to `in_meeting: true` (or when preload fires while already `in_meeting`).
   */
  const maybeStartPendingMeetingCapture = (ts: number): boolean => {
    const pending = db.findPendingMeetingForCapture(ts);
    if (!pending) return false;
    if (meetingRunner.isEarRunning(pending.id)) {
      activeMeetingIds.add(pending.id);
      return true;
    }
    const launched = meetingRunner.startEarCapture(pending.id, {
      startedAt: ts,
      meetingDir: pending.dir,
    });
    if (launched.started) {
      activeMeetingIds.add(pending.id);
    }
    return launched.started;
  };

  /**
   * P1-13 & P1-14 / R2-05:
   * - Resolves canonical meeting ID through persisted SQLite aliases
   * - Awaits graceful `stopEar()` SIGTERM drain BEFORE reading transcripts
   * - Claims digest generation in SQLite (`digest_state: idle|failed -> pending -> completed|failed`)
   *   so it is idempotent across restarts AND retryable on failure!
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

    // P1-14 / R2-05: Wait for `spy-ear` SIGTERM drain & transcript flush BEFORE digest!
    await meetingRunner.stopEar(canonicalId);
    db.endMeeting(canonicalId, now());

    const claimed = db.claimMeetingDigest(canonicalId, now());
    if (!claimed) {
      return false;
    }

    try {
      await meetingRunner.generatePostMeetingDigest(canonicalId, {
        vcMeetingId: links?.vcMeetingId,
        calEventId: links?.calEventId,
        chatId: links?.chatId,
        minutesToken: links?.minuteToken,
      });
      db.setMeetingDigestState(canonicalId, 'completed');
      return true;
    } catch (err) {
      db.setMeetingDigestState(canonicalId, 'failed');
      throw err;
    }
  };

  const runClaimedSocAlert = async (
    fp: string,
    jobId: string,
    episodeGen: number,
    mergedHits: number,
    persistedPayload?: Record<string, unknown> | null,
  ): Promise<FixJobOutcome | null> => {
    // P0-06: Verify episode owner AND generation at dequeue before doing ANY work!
    if (!gate.verifyOwner(fp, jobId, episodeGen)) {
      return null;
    }

    const alert =
      pendingSocAlerts.get(fp) ??
      (persistedPayload && typeof persistedPayload.rule_id === 'string'
        ? (persistedPayload as unknown as ParsedSocAlert)
        : undefined);
    if (!alert) {
      gate.releaseSingleFlight(fp, jobId, 0, now(), episodeGen);
      return null;
    }

    const fpRec = db.getFingerprint(fp);
    if (fpRec?.recovered_at !== null && fpRec?.recovered_at !== undefined) {
      gate.releaseSingleFlight(fp, jobId, 0, now(), episodeGen);
      return null;
    }

    const isP0 =
      alert.is_p0 ||
      gate.isP0Alert({ rule_id: alert.rule_id, rate_per_min: alert.rate_per_min ?? undefined });
    const decision = attention.evaluate({
      intent: 'decision',
      isP0,
      policyKey: `soc_rules:${alert.rule_id}`,
      now: now(),
    });

    // P0-05: If crash recovery resumed an episode that already exhausted its persisted 2-attempt cap,
    // surface 🧾 Report immediately with ZERO additional Codex/green launches!
    const maxAttempts = Math.min(2, Math.max(1, repos.defaults.max_fix_rounds || 2));
    const persistedAttempts = db.getFixAttempts(`soc:${fp}:g${episodeGen}`);
    if (persistedAttempts >= maxAttempts) {
      const reportCard = cards.upsertSync({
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
          evidence: [`persisted_fix_attempts=${persistedAttempts}/${maxAttempts}`],
        },
      });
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
    gate.consumeCodexRun(`soc:${fp}`, now());

    try {
      const outcome = await fixRunner.runSocAlert(alert, {
        fp,
        jobId,
        episodeGen,
        mergedHits,
        channel: decision.channel,
      });
      if (outcome.status === 'superseded') {
        // Newer episode owns `fp` now — do NOT touch fingerprint state!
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

  // Executes a single durable `PendingJobWork` record under ONE canonical `jobId`!
  const executePendingWork = async (jobId: string, work: PendingJobWork): Promise<void> => {
    db.updateJob(jobId, { state: 'running', heartbeat_at: now() });

    switch (work.kind) {
      case 's1_reply': {
        gate.consumeCodexRun(`feishu:${work.msg.chat_id}`, now());
        const res = await replyRunner.run(work.msg, {
          channel: work.channel,
          why: work.why,
        });
        if (res.card && (work.wouldInterrupt || work.calibrationPending)) {
          cards.upsertSync({
            thread_key: res.card.thread_key,
            job_id: jobId,
            type: res.card.type,
            channel: res.card.channel,
            lines: res.card.lines,
            buttons: res.card.buttons,
            links: res.card.links,
            codex_thread: res.card.codex_thread,
            detail: {
              ...res.card.detail,
              would_interrupt: work.wouldInterrupt,
              calibration_pending: work.calibrationPending,
            },
          });
        }
        const terminalState =
          res.status === 'collapsed'
            ? 'cancelled'
            : res.status === 'failed'
              ? 'reported'
              : res.status === 'auto_executed'
                ? 'done'
                : 'awaiting_decision';
        db.updateJob(jobId, { state: terminalState, heartbeat_at: now() });
        return;
      }

      case 's2_soc': {
        await runClaimedSocAlert(work.fp, jobId, work.episodeGen, work.mergedHits, work.alert as unknown as Record<string, unknown>);
        return;
      }

      case 's3_meego': {
        gate.consumeCodexRun(`meego:${work.push.item_id}`, now());
        await fixRunner.runMeegoBug(work.push, {
          jobId,
          channel: work.channel,
          resumeAnswer: work.resumeAnswer,
          existingThread: work.existingThread,
        });
        return;
      }

      case 'wait_reply': {
        // P1-04 / R2-04: Wait continuation runs on bounded lane & deletes wait ONLY AFTER success!
        await continuation.onWaitReply?.(work.wait, work.replyText, work.replyMsgId);
        db.updateJob(jobId, { state: 'done', heartbeat_at: now() });
        return;
      }

      case 'star_handoff': {
        await specRunner.start({
          job_id: jobId,
          title: work.title,
          description: work.description,
          source_url: work.sourceUrl,
        });
        return;
      }

      case 'repo_bound': {
        const { resume, serviceId } = work;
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
          pendingSocAlerts.set(fp, alert);
          const fpRow = db.getFingerprint(fp);
          const episodeGen = fpRow?.episode_gen ?? 1;
          const owned = gate.verifyOwner(fp, jobId, episodeGen);
          if (!owned) {
            const claim = gate.claimSingleFlight(
              fp,
              jobId,
              's2_soc',
              now(),
              alert as unknown as Record<string, unknown>,
            );
            if (!claim.claimed) {
              db.updateJob(jobId, { state: 'cancelled', heartbeat_at: now() });
              return;
            }
            await runClaimedSocAlert(
              fp,
              jobId,
              claim.record.episode_gen,
              typeof rawPayload.mergedHits === 'number' ? rawPayload.mergedHits : claim.record.hits,
              alert as unknown as Record<string, unknown>,
            );
          } else {
            await runClaimedSocAlert(
              fp,
              jobId,
              episodeGen,
              typeof rawPayload.mergedHits === 'number' ? rawPayload.mergedHits : (fpRow?.hits ?? 1),
              alert as unknown as Record<string, unknown>,
            );
          }
          return;
        }

        if (resume.scenario === 's3_meego') {
          const rawPayload = resume.payload;
          const push = (
            rawPayload.push && typeof rawPayload.push === 'object' ? rawPayload.push : rawPayload
          ) as unknown as ParsedMeegoPush;
          await fixRunner.runMeegoBug(push, {
            jobId,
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
          return;
        }

        if (resume.scenario === 's5_spec') {
          const res = await specRunner.onRepoBound(resume, serviceId);
          db.updateJob(jobId, {
            state: res.ok ? 'done' : 'reported',
            heartbeat_at: now(),
          });
          return;
        }
      }
    }
  };

  const persistAndEnqueueJob = (opts: {
    id: string;
    lane: BudgetLane;
    scenario: JobScenario;
    threadKey: string;
    fp?: string;
    episodeGen?: number;
    work: PendingJobWork;
    skipCreate?: boolean;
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
        result: { pending_work: opts.work, lane: opts.lane },
        created_at: now(),
      });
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

  // JobContinuationHandler routes `job.choose`, `job.resume`, `onWaitReply`, `onStartSpec`, and `onRepoBound`
  const continuation: ExtendedContinuationHandler = {
    onChoice: async (jobId, choice, edits) => {
      // 1. S5 Spec sessions (in-memory OR rehydrated from SQLite after restart!)
      const specSession = specRunner.getSession(jobId);
      const dbJob = db.getJob(jobId);
      if (specSession || dbJob?.scenario === 's5_spec') {
        if (choice === 'approve_spec') {
          const specOverride =
            typeof edits?.spec_markdown === 'string' && edits.spec_markdown.trim()
              ? edits.spec_markdown
              : typeof edits?.draft === 'string' && edits.draft.trim()
                ? edits.draft
                : undefined;
          const res = await specRunner.onSpecApproved(jobId, {
            specMarkdownOverride: specOverride,
          });
          return {
            ok: res.ok,
            outcome: res.outcome,
            error: res.error,
            card: res.card,
          };
        }
        const answers =
          edits?.answers && typeof edits.answers === 'object'
            ? (edits.answers as Record<string, string>)
            : undefined;
        const res = await specRunner.onAnswers(jobId, {
          acceptAll: choice === 'accept_all' && !answers,
          answers,
        });
        return {
          ok: res.ok,
          outcome: res.outcome,
          error: res.error,
          card: res.card,
        };
      }

      // 2. S3 Meego / S2 SOC design-choice resume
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
        const res = await fixRunner.runMeegoBug(push, {
          jobId,
          channel: card.channel,
          resumeAnswer: `用户选择了方案：${choice}${edits?.draft ? ` (${String(edits.draft)})` : ''}`,
          existingThread: card.codex_thread,
        });
        return {
          ok: res.status !== 'report',
          outcome: res.status === 'report' ? 'failed' : 'ok',
          error: res.failureReason,
          card: res.card,
        };
      }

      throw new Error(`No continuation target found for job "${jobId}" (choice="${choice}")`);
    },

    onWaitReply: async (wait, replyText, replyMsgId) => {
      // P1-06: Delete wait ONLY AFTER continuation succeeds!
      const job = db.getJob(wait.job_id);
      const card =
        (job ? cards.get(job.thread_key) : null) ??
        cards.list().find((c) => c.job_id === wait.job_id) ??
        null;
      if (!card) {
        throw new Error(`No card found for wait job "${wait.job_id}"`);
      }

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
        await fixRunner.runMeegoBug(push, {
          jobId: wait.job_id,
          channel: card.channel,
          resumeAnswer: replyText,
          existingThread: card.codex_thread,
        });
        db.deleteWait(wait.job_id);
        return;
      }

      const res = await replyRunner.resumeOnWaitReply(wait, replyText, replyMsgId, card);
      if (res.status === 'failed') {
        throw new Error(`Wait reply continuation failed: ${res.reason ?? 'unknown'}`);
      }
      db.deleteWait(wait.job_id);
    },

    onStartSpec: async (payload) => {
      const started = await specRunner.start(payload);
      return started.card;
    },

    // P0-12 & P1-09: Persist durable continuation keyed to original incident for S2, S3, AND S5,
    // and return ACTUAL `{ status: 'queued' | 'running' | 'skipped', job_id, reason? }`!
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
        pendingSocAlerts.set(fp, alert);
        const resumedJobId = `${resume.job_id}_resumed_${now()}`;
        const claim = gate.claimSingleFlight(
          fp,
          resumedJobId,
          's2_soc',
          now(),
          alert as unknown as Record<string, unknown>,
        );
        if (!claim.claimed) {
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
          episodeGen: claim.record.episode_gen,
          work: {
            kind: 'repo_bound',
            resume,
            serviceId,
          },
        });
        if (status === 'skipped') {
          gate.releaseSingleFlight(fp, resumedJobId, 0, now(), claim.record.episode_gen);
          return { status: 'skipped', job_id: resumedJobId, reason: 'runtime_stopping' };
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
        return {
          status,
          job_id: resumedJobId,
          ...(status === 'skipped' ? { reason: 'runtime_stopping' } : {}),
        };
      }

      if (resume.scenario === 's5_spec') {
        const specJobId = String(resume.payload.spec_job_id ?? resume.job_id);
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
          status,
          job_id: resumedJobId,
          ...(status === 'skipped' ? { reason: 'runtime_stopping' } : {}),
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
    now,
  });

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
      upsertCard: (input) => cards.upsertSync(input),
      collapseCard: (threadKey, reason) => {
        track(cards.collapse(threadKey, reason));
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
    ports: {
      upsertCard: (input) => cards.upsertSync(input),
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
      saveEpisodeState: (episodeKey, state) => {
        db.saveEpisodeRedState(
          episodeKey,
          state.base_sha,
          { red_locks: state.red_locks },
          now(),
        );
      },
      tryAutoExecuteWithGrant: (card) => executor.tryAutoExecuteWithGrant(card),
    },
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
      upsertCard: (input) => cards.upsertSync(input),
      createJob: (job) => {
        db.createJob(job);
      },
      updateJob: (id, patch) => {
        db.updateJob(id, patch);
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
      onEarExited: (meetingId, code, signal) => {
        if (code !== 0 && code !== null && !signal) {
          cards.setEarAlert(true);
          bus.emit({
            type: 'ear.status',
            meeting_id: meetingId,
            ok: false,
            alert: `spy-ear 意外退出 (code=${code})，请检查系统音频录制权限`,
          });
        }
      },
    },
  });

  // EventBus listener #1: Single-Device Interrupt Delivery (§4.1 & P1-19)
  bus.subscribeType('card.upsert', (ev) => {
    const card = ev.card;
    if (card.state !== 'open' || card.channel !== 'interrupt') return;
    if (card.feishu_msg_id || remoteInterruptSent.has(card.thread_key)) return;

    const target = attention.selectDeliveryTarget(undefined, now());
    if (target !== 'remote') return;

    remoteInterruptSent.add(card.thread_key);
    track(
      (async () => {
        try {
          const sent = await notifier.sendInterruptCard(card);
          if (sent?.messageId) {
            cards.attachFeishuMessage(card.thread_key, sent.messageId);
          } else {
            remoteInterruptSent.delete(card.thread_key);
          }
        } catch {
          remoteInterruptSent.delete(card.thread_key);
        }
      })(),
    );
  });

  bus.subscribeType('card.state', (ev) => {
    if (ev.state !== 'open') {
      remoteInterruptSent.delete(ev.thread_key);
    }
  });

  // EventBus listener #2: Meeting whisper Watch nudge (`🎯` mentioned ONLY!)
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
      onSelfReply: async (chatId) => {
        const openCards = db.findOpenCardsByChatId(chatId);
        for (const c of openCards) {
          await cards.collapse(c.thread_key, '你已在飞书手动回复');
        }
      },
      // P1-04 / R2-04: Route wait replies onto durable bounded lanes instead of blocking poll()!
      onWaitReply: async (wait, replyText, replyMsgId) => {
        const origJob = db.getJob(wait.job_id);
        const lane: BudgetLane = origJob?.scenario === 's3_meego' ? 'fix' : 'reply';
        const scenario: JobScenario = origJob?.scenario ?? 's1_reply';
        const waitJobId = `wait_${wait.job_id}_${replyMsgId}`;
        db.transaction(() => {
          db.insertEvent({
            source: 'feishu',
            ext_id: replyMsgId,
            chat_id: wait.chat_id,
            sender_id: wait.target_user ?? 'reporter',
            kind: 'wait_reply',
            fp: null,
            score: 0,
            channel: 'decide',
            payload: { wait_job_id: wait.job_id, reply_msg_id: replyMsgId, text: replyText },
            received_at: now(),
          });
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
            result: {
              pending_work: { kind: 'wait_reply', wait, replyText, replyMsgId } satisfies PendingJobWork,
              lane,
            },
            created_at: now(),
          });
        });
        persistAndEnqueueJob({
          id: waitJobId,
          lane,
          scenario,
          threadKey: origJob?.thread_key ?? `feishu:${wait.chat_id}`,
          work: { kind: 'wait_reply', wait, replyText, replyMsgId },
          skipCreate: true,
        });
      },
      onSocAlert: async (alert) => {
        const fp = gate.computeSocFingerprint({
          rule_id: alert.rule_id,
          service: alert.service,
          error: alert.error,
        });
        db.insertEvent({
          source: 'soc',
          ext_id: alert.message_id,
          chat_id: alert.chat_id,
          sender_id: 'soc',
          kind: alert.recovered ? 'soc_recovered' : 'soc_alert',
          fp,
          score: alert.is_p0 ? 18 : 6,
          channel: alert.is_p0 ? 'interrupt' : 'decide',
          payload: alert as unknown as Record<string, unknown>,
          received_at: alert.received_at,
        });

        if (alert.recovered) {
          recoveredAlertFps.add(fp);
          gate.cancelFingerprint(fp, now());
          const existingHits = db.getFingerprint(fp)?.hits ?? 0;
          await fixRunner.runSocAlert(alert, { fp, mergedHits: existingHits, channel: 'digest' });
          return;
        }

        recoveredAlertFps.delete(fp);
        pendingSocAlerts.set(fp, alert);
        const claimedJobId = `s2_${fp}_${now()}`;
        const decision = gate.ingestAlert({
          fp,
          jobId: claimedJobId,
          scenario: 's2_soc',
          payload: alert as unknown as Record<string, unknown>,
          now: now(),
        });

        if (decision.action === 'claim') {
          persistAndEnqueueJob({
            id: decision.jobId,
            lane: 'fix',
            scenario: 's2_soc',
            threadKey: `soc:${fp}`,
            fp,
            episodeGen: decision.episodeGen,
            work: {
              kind: 's2_soc',
              fp,
              episodeGen: decision.episodeGen,
              mergedHits: decision.hits,
              alert,
            },
          });
        } else if (decision.action === 'merge') {
          const openSocCards = db.findOpenCardsByAlertFp(fp);
          for (const card of openSocCards) {
            const existingLines = [...card.lines];
            const mergeSuffix = `（+${decision.hits} 已合并）`;
            if (existingLines[0] && !existingLines[0].includes('已合并')) {
              existingLines[0] = `${existingLines[0]}${mergeSuffix}`;
            } else if (existingLines[0]) {
              existingLines[0] = existingLines[0].replace(/（\+\d+ 已合并）/, mergeSuffix);
            }
            cards.upsertSync({
              thread_key: card.thread_key,
              job_id: card.job_id,
              type: card.type,
              channel: card.channel,
              lines: existingLines,
              buttons: card.buttons,
              links: card.links,
              codex_thread: card.codex_thread,
              detail: { ...card.detail, merged_hits: decision.hits },
            });
          }
        }
      },
      // P1-04 / P2-03: Atomically persist dedup event + durable queued job with ONE canonical job ID!
      onMeegoPush: async (push) => {
        const budget = gate.checkBudget('fix', now());
        if (!budget.allowed && budget.reason?.startsWith('daily_codex_cap')) return;
        const decision = attention.evaluate({
          intent: 'decision',
          policyKey: `meego:${push.item_id}`,
          now: now(),
        });
        attention.recordChannelEvent(decision.channel, { now: now() });
        const canonicalJobId = `s3_${push.item_id}_${now()}`;
        const work: PendingJobWork = {
          kind: 's3_meego',
          push,
          channel: decision.channel,
        };
        db.transaction(() => {
          db.insertEvent({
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
            result: { pending_work: work, lane: 'fix' },
            created_at: now(),
          });
        });
        persistAndEnqueueJob({
          id: canonicalJobId,
          lane: 'fix',
          scenario: 's3_meego',
          threadKey: `meego:${push.item_id}`,
          work,
          skipCreate: true,
        });
      },
      // P1-04 / P2-03: Atomically persist dedup event + durable queued job together!
      onReplyMessage: async (msg) => {
        const ignoreCheck = gate.shouldIgnoreMessage({
          text: msg.text,
          isSelf: msg.sender_id === selfUserId,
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

        const budget = gate.checkBudget('reply', now());
        if (!budget.allowed && budget.reason?.startsWith('daily_codex_cap')) return;

        const canonicalJobId = `s1_${msg.message_id}_${now()}`;
        const work: PendingJobWork = {
          kind: 's1_reply',
          msg,
          channel: decision.channel,
          why: decision.reasons.join(' · '),
          wouldInterrupt: decision.wouldInterrupt,
          calibrationPending: decision.calibrationPending,
        };
        db.transaction(() => {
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
            result: { pending_work: work, lane: 'reply' },
            created_at: now(),
          });
        });

        persistAndEnqueueJob({
          id: canonicalJobId,
          lane: 'reply',
          scenario: 's1_reply',
          threadKey: `feishu:${msg.chat_id}`,
          work,
          skipCreate: true,
        });
      },
      // P1-04 / R2-04: Route star handoff S5 onto durable `'grill'` lane instead of running inline in poll()!
      onStarHandoff: async (msg) => {
        const title = msg.text.replace(/\s+/g, ' ').trim().slice(0, 40) || '飞书星标需求';
        const canonicalJobId = `s5_star_${msg.message_id}`;
        const work: PendingJobWork = {
          kind: 'star_handoff',
          title,
          description: msg.text,
        };
        db.transaction(() => {
          db.insertEvent({
            source: 'feishu',
            ext_id: msg.ext_id,
            chat_id: msg.chat_id,
            sender_id: msg.sender_id,
            kind: 'star_handoff',
            fp: null,
            score: 9,
            channel: 'decide',
            payload: msg as unknown as Record<string, unknown>,
            received_at: msg.received_at,
          });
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
            result: { pending_work: work, lane: 'grill' },
            created_at: now(),
          });
        });
        persistAndEnqueueJob({
          id: canonicalJobId,
          lane: 'grill',
          scenario: 's5_spec',
          threadKey: `spec:${canonicalJobId}`,
          work,
          skipCreate: true,
        });
      },
    },
  });

  const larkWsSensor = new LarkWsSensor({
    appId: options.feishuAppId ?? process.env.FEISHU_APP_ID,
    appSecret: options.feishuAppSecret ?? process.env.FEISHU_APP_SECRET,
    executor,
    notifier,
    cards: { get: (threadKey) => cards.get(threadKey) },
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
        activeMeetingIds.add(meeting.id);
        await meetingRunner.preloadMeeting(meeting);
        // P1-14: If user is already in a meeting when preload fires, start ear capture immediately!
        if (db.getUserState().in_meeting) {
          maybeStartPendingMeetingCapture(now());
        }
      },
      onDigestSlot: async (slot, dayKey) => {
        const lines = attention.formatDigest(slot, { day: dayKey });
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
      fetchMeegoStatus: (url, expectedAssignee) => fetchMeegoStatusImpl(url, expectedAssignee),
    },
  });

  // P1-14: Wire `onUserStateChanged` so Mac `in_meeting: true` starts ear capture for pending calendar meeting!
  const httpServer = createSpyServer({
    db,
    bus,
    cards,
    attention,
    executor,
    webDir,
    continuation,
    onMeetingEnded: (meetingId) => handleMeetingEndedIdempotent(meetingId),
    onUserStateChanged: (_prev, next) => {
      if (next.in_meeting) {
        maybeStartPendingMeetingCapture(now());
      }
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

  // P1-04 / P2-03 / P1-11: Resume any durable queued jobs (and interrupted S5 implementation jobs) on startup!
  const resumedQueuedJobIds: string[] = [];
  const persistedQueued = db.listJobs({ state: 'queued', limit: 200 }).reverse();
  for (const job of persistedQueued) {
    const work = job.result?.pending_work as PendingJobWork | undefined;
    if (!work || typeof work !== 'object' || !('kind' in work)) continue;
    const lane: BudgetLane =
      job.result?.lane === 'reply' || job.result?.lane === 'fix' || job.result?.lane === 'grill'
        ? job.result.lane
        : job.scenario === 's1_reply'
          ? 'reply'
          : job.scenario === 's5_spec'
            ? 'grill'
            : 'fix';
    resumedQueuedJobIds.push(job.id);
    persistAndEnqueueJob({
      id: job.id,
      lane,
      scenario: job.scenario,
      threadKey: job.thread_key,
      fp: job.fp ?? undefined,
      episodeGen: work.kind === 's2_soc' ? work.episodeGen : undefined,
      work,
      skipCreate: true,
    });
  }

  // Also resume interrupted S5 spec implementation jobs that crashed mid-`implementing`!
  const persistedRunningSpecs = db.listJobs({ state: 'running', scenario: 's5_spec', limit: 50 });
  for (const specJob of persistedRunningSpecs) {
    const sess = specJob.result?.spec_session as { stage?: string; jobId?: string } | undefined;
    if (sess?.stage === 'implementing' && sess.jobId === specJob.id) {
      resumedQueuedJobIds.push(specJob.id);
      enqueueLaneWork({
        id: specJob.id,
        lane: 'grill',
        scenario: 's5_spec',
        threadKey: specJob.thread_key,
        run: async () => {
          await specRunner.onSpecApproved(specJob.id);
        },
      });
    }
  }

  let tickTimer: NodeJS.Timeout | null = null;
  let tickInFlight = false;
  let startedHttp = false;

  /**
   * P1-04 / R2-04: Decoupled tick loop tracked in `activeTickPromises` so `stop()` awaits
   * any in-flight poll/clock tick BEFORE closing SQLite!
   */
  const tick = (): Promise<RuntimeTickResult> => {
    const runPromise = (async (): Promise<RuntimeTickResult> => {
      if (stopping) {
        return { feishu: null, claimedSocFps: [], clock: null };
      }

      let feishu: RuntimeTickResult['feishu'] = null;
      let feishuError: string | undefined;
      try {
        feishu = await feishuSensor.poll();
      } catch (err) {
        feishuError = err instanceof Error ? err.message : String(err);
      }

      const claimedSocFps: string[] = [];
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

      let clock: ClockTickSummary | null = null;
      let clockError: string | undefined;
      try {
        clock = await clockSensor.tick();
      } catch (err) {
        clockError = err instanceof Error ? err.message : String(err);
      }

      if (!stopping && db.getUserState().in_meeting) {
        maybeStartPendingMeetingCapture(now());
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
    await larkWsSensor.flushPending();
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
    }
  };

  const start = async (
    listenOpts: { host?: string; port?: number; startWs?: boolean; startTimer?: boolean } = {},
  ): Promise<{ host: string; port: number; url: string; wsStarted: boolean }> => {
    const parsed = parseBindAddress(triggers.server.bind);
    const host = listenOpts.host ?? parsed.host;
    const port = listenOpts.port ?? parsed.port;

    const bound = await httpServer.listen(host, port);
    startedHttp = true;

    let wsStarted = false;
    if (listenOpts.startWs !== false) {
      wsStarted = await larkWsSensor.start();
    }

    if (listenOpts.startTimer !== false && !tickTimer) {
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
    }

    return { ...bound, wsStarted };
  };

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopping = true;
    stopped = true;

    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }

    // Clear in-memory queues (persisted SQLite `state = 'queued'` rows remain intact for restart recovery!)
    laneQueues.reply.length = 0;
    laneQueues.fix.length = 0;
    laneQueues.grill.length = 0;

    larkWsSensor.stop();

    // R2-04: Await any in-flight poll/clock tick BEFORE stopping DB!
    while (activeTickPromises.size > 0) {
      await Promise.allSettled([...activeTickPromises]);
    }

    // Gracefully drain any running spy-ear processes
    const earStops = [...activeMeetingIds].map((mtgId) => meetingRunner.stopEar(mtgId));
    activeMeetingIds.clear();
    await Promise.allSettled(earStops);

    await larkWsSensor.flushPending();
    while (activeJobPromises.size > 0 || pendingAsync.size > 0) {
      await Promise.allSettled([...activeJobPromises, ...pendingAsync]);
    }

    if (startedHttp) {
      await httpServer.close();
      startedHttp = false;
    }
    db.close();
    if (useExclusiveLock) {
      releaseRuntimeLock(lockPath, lockToken);
    }
  };

  return {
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
    worktree,
    executor,
    replyRunner,
    fixRunner,
    specRunner,
    meetingRunner,
    feishuSensor,
    larkWsSensor,
    clockSensor,
    httpServer,
    recoveredOrphanFps,
    resumedQueuedJobIds,
    tick,
    flushPending,
    start,
    stop,
  };
}

async function runCli(): Promise<void> {
  const runtime = createSpyRuntime();
  const bound = await runtime.start();
  process.stdout.write(
    `[spy-engine] listening on ${bound.url} (ws=${bound.wsStarted ? 'on' : 'off'})\n`,
  );

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`[spy-engine] received ${signal}, shutting down...\n`);
    void runtime
      .stop()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const isDirectEntrypoint =
  Boolean(process.argv[1]) &&
  resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]!);

if (isDirectEntrypoint) {
  void runCli().catch((err) => {
    process.stderr.write(`[spy-engine] fatal startup error: ${String(err)}\n`);
    process.exit(1);
  });
}
