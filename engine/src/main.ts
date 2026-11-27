import { existsSync, mkdirSync } from 'node:fs';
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
import { ActionExecutor } from './execute.js';
import { Gate, type BudgetLane } from './gate.js';
import { FixJobRunner, type FixJobOutcome } from './jobs/fix.js';
import { MeetingJobRunner } from './jobs/meeting.js';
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
import { LarkWsSensor } from './sensors/lark-ws.js';
import { createSpyServer, type SpyHttpServer } from './server.js';
import type {
  Card,
  CodexRunnerPort,
  CommandRunner,
  FreshnessProbe,
  JobContinuationHandler,
  JobScenario,
  NotifierPort,
  ReposConfig,
  TriggersConfig,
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

function extractMeegoOwners(obj: Record<string, unknown>): string[] {
  const out: string[] = [];
  const pushStr = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) out.push(v.trim().toLowerCase());
  };
  pushStr(obj.assignee);
  pushStr(obj.owner);
  for (const key of ['owners', 'current_owners', 'assignees']) {
    const arr = obj[key];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === 'string') pushStr(item);
        else if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          pushStr(rec.user_key);
          pushStr(rec.email);
          pushStr(rec.username);
          pushStr(rec.name);
        }
      }
    }
  }
  const assignments = obj.assignments;
  if (Array.isArray(assignments)) {
    for (const a of assignments) {
      if (a && typeof a === 'object') {
        const rec = a as Record<string, unknown>;
        if (Array.isArray(rec.owners)) {
          for (const o of rec.owners) pushStr(o);
        }
      }
    }
  }
  return out;
}

export interface CreateSpyRuntimeOptions {
  stateDir?: string;
  dbPath?: string;
  reposConfigPath?: string;
  triggersConfigPath?: string;
  webDir?: string;
  vendorDir?: string;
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
  const promptsDir = options.promptsDir ?? join(repoRoot, 'engine', 'prompts');
  const schemasDir = options.schemasDir ?? join(repoRoot, 'engine', 'schemas');
  const now = options.now ?? (() => Date.now());

  if (dbPath !== ':memory:') {
    mkdirSync(stateDir, { recursive: true });
    // P2-05: Ensure logs directory exists on startup so launchd / runtime logs never fail on fresh installs.
    mkdirSync(join(stateDir, 'logs'), { recursive: true });
    mkdirSync(join(stateDir, 'ctx'), { recursive: true });
    mkdirSync(join(stateDir, 'memory'), { recursive: true });
    mkdirSync(join(stateDir, 'meetings'), { recursive: true });
  }

  let repos = options.repos ?? loadReposConfig(reposConfigPath);
  const triggers = options.triggers ?? loadTriggersConfig(triggersConfigPath);
  const selfUserId =
    options.selfUserId ??
    triggers.feishu.self_user_id ??
    process.env.FEISHU_USER_OPEN_ID ??
    'ou_self';

  const db = new SpyDb(dbPath);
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

  // P0-06: On startup, recover any orphaned `inflight_job` claims from a prior crash so they don't stay locked.
  const recoveredOrphanFps = gate.recoverOrphanedClaims(new Set(), now());

  // Track background async promises and decoupled lane-bounded job execution (P1-04)
  const pendingAsync = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    pendingAsync.add(p);
    p.finally(() => {
      pendingAsync.delete(p);
    }).catch(() => {});
    return p;
  };

  let stopping = false;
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
          // P1-04: Guarantee failure updates job state & releases owning fingerprint lock on ANY exit.
          const existingJob = db.getJob(item.id);
          if (existingJob && (existingJob.state === 'queued' || existingJob.state === 'running')) {
            db.updateJob(item.id, {
              state: 'reported',
              heartbeat_at: now(),
              result: {
                ...(existingJob.result ?? {}),
                error: err instanceof Error ? err.message : String(err),
              },
            });
          }
          if (item.fp) {
            gate.releaseSingleFlight(item.fp, item.id, 0, now());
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

  const enqueueLaneWork = (item: QueuedWorkItem): void => {
    if (stopping) return;
    laneQueues[item.lane].push(item);
    drainLane(item.lane);
  };

  // State shared across SOC alerts / remote Interrupt dispatch / meetings
  const pendingSocAlerts = new Map<string, ParsedSocAlert>();
  const recoveredAlertFps = new Set<string>();
  const remoteInterruptSent = new Set<string>();
  const activeMeetingIds = new Set<string>();
  const digestedMeetingIds = new Set<string>();

  // Forward-declared references so circular callbacks bind cleanly
  let specRunner!: SpecJobRunner;
  let fixRunner!: FixJobRunner;
  let replyRunner!: ReplyJobRunner;
  let meetingRunner!: MeetingJobRunner;
  let feishuSensor!: FeishuSensor;
  let executor!: ActionExecutor;

  // P1-07: Real Meego status & assignee freshness probe using vendored `fetch_meego_context.py`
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
    if (triggers.meego.allow_local_caller) {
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
        reason: res.timedOut ? 'meego_fetch_timeout' : (res.stderr || res.stdout).trim().slice(0, 200) || `exit_${res.code}`,
      };
    }
    try {
      const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
      if (parsed.ok === false) {
        return {
          status: 'unknown',
          unavailable: true,
          reason: String(parsed.reason ?? 'meego_openapi_error'),
        };
      }
      const workItem = (parsed.workItem ?? parsed.work_item ?? parsed.data ?? parsed) as Record<string, unknown>;
      const status = String(
        workItem.status ?? workItem.work_item_status ?? workItem.state_name ?? parsed.status ?? 'open',
      );
      const closed =
        workItem.closed === true ||
        /关闭|已关闭|已完成|完成|closed|done|resolved|cancelled|canceled/i.test(status);

      let assigneeChanged = false;
      const expected = (
        expectedAssignee ??
        triggers.meego.user_key ??
        triggers.meego.requester_email ??
        ''
      )
        .trim()
        .toLowerCase();
      if (expected) {
        const owners = extractMeegoOwners({ ...parsed, ...workItem });
        if (owners.length > 0 && !owners.includes(expected)) {
          assigneeChanged = true;
        }
      }
      return { status, closed, assigneeChanged };
    } catch {
      return { status: 'unknown', unavailable: true, reason: 'invalid_meego_json' };
    }
  };

  // FreshnessProbe combining explicit override or live FeishuSensor / Meego probes
  const freshnessProbe: FreshnessProbe = {
    hasHumanReply: async (chatId, afterMsgId) => {
      if (options.freshness?.hasHumanReply) {
        return options.freshness.hasHumanReply(chatId, afterMsgId);
      }
      return feishuSensor.hasHumanReply(chatId, afterMsgId);
    },
    getMeegoStatus: (url, expectedAssignee) => fetchMeegoStatusImpl(url, expectedAssignee),
  };

  const handleMeetingEndedIdempotent = async (meetingId: string): Promise<void> => {
    activeMeetingIds.delete(meetingId);
    meetingRunner.stopEar(meetingId);
    db.endMeeting(meetingId, now());
    if (digestedMeetingIds.has(meetingId)) return;
    digestedMeetingIds.add(meetingId);
    try {
      await meetingRunner.generatePostMeetingDigest(meetingId);
    } catch {
      // Allow retry if digest generation failed completely.
      digestedMeetingIds.delete(meetingId);
    }
  };

  const runClaimedSocAlert = async (
    fp: string,
    jobId: string,
    mergedHits: number,
    persistedPayload?: Record<string, unknown> | null,
  ): Promise<FixJobOutcome | null> => {
    const alert =
      pendingSocAlerts.get(fp) ??
      (persistedPayload && typeof persistedPayload.rule_id === 'string'
        ? (persistedPayload as unknown as ParsedSocAlert)
        : undefined);
    if (!alert) {
      gate.releaseSingleFlight(fp, jobId, 0, now());
      return null;
    }

    const fpRec = db.getFingerprint(fp);
    if (fpRec?.recovered_at !== null && fpRec?.recovered_at !== undefined) {
      gate.releaseSingleFlight(fp, jobId, 0, now());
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
    attention.recordChannelEvent(decision.channel, { isP0, now: now() });
    gate.consumeCodexRun(`soc:${fp}`, now());

    try {
      const outcome = await fixRunner.runSocAlert(alert, {
        fp,
        mergedHits,
        channel: decision.channel,
      });
      // P0-06 & P1-09: If unmatched repo, release without cooldown so onRepoBound can resume immediately!
      if (outcome.status === 'unmatched_repo') {
        gate.releaseSingleFlight(fp, jobId, 0, now());
      } else {
        gate.completeFingerprint(fp, jobId, now());
      }
      return outcome;
    } catch (err) {
      gate.releaseSingleFlight(fp, jobId, 0, now());
      throw err;
    }
  };

  // JobContinuationHandler routes `job.choose`, `job.resume`, `onWaitReply`, `onStartSpec`, and `onRepoBound`
  const continuation: JobContinuationHandler = {
    onChoice: async (jobId, choice, edits) => {
      // 1. S5 Spec sessions (in-memory OR persisted in db.jobs after restart!)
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
          await specRunner.onSpecApproved(jobId, { specMarkdownOverride: specOverride });
          return;
        }
        const answers =
          edits?.answers && typeof edits.answers === 'object'
            ? (edits.answers as Record<string, string>)
            : undefined;
        await specRunner.onAnswers(jobId, {
          acceptAll: choice === 'accept_all' && !answers,
          answers,
        });
        return;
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
        await fixRunner.runMeegoBug(push, {
          channel: card.channel,
          resumeAnswer: `用户选择了方案：${choice}${edits?.draft ? ` (${String(edits.draft)})` : ''}`,
          existingThread: card.codex_thread,
        });
        return;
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

    // P1-09: Re-enqueue and run the exact triggering S2/S3 incident once user binds repository!
    onRepoBound: async (resume, _serviceId) => {
      if (resume.scenario === 's2_soc') {
        const rawPayload = resume.payload;
        const alert = (
          rawPayload.alert && typeof rawPayload.alert === 'object'
            ? rawPayload.alert
            : rawPayload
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
        enqueueLaneWork({
          id: resumedJobId,
          lane: 'fix',
          scenario: 's2_soc',
          threadKey: `soc:${fp}`,
          fp,
          run: async () => {
            const claim = gate.claimSingleFlight(
              fp,
              resumedJobId,
              's2_soc',
              now(),
              alert as unknown as Record<string, unknown>,
            );
            if (!claim.claimed) return;
            await runClaimedSocAlert(
              fp,
              resumedJobId,
              typeof rawPayload.mergedHits === 'number' ? rawPayload.mergedHits : claim.record.hits,
              alert as unknown as Record<string, unknown>,
            );
          },
        });
        return;
      }

      if (resume.scenario === 's3_meego') {
        const rawPayload = resume.payload;
        const push = (
          rawPayload.push && typeof rawPayload.push === 'object'
            ? rawPayload.push
            : rawPayload
        ) as unknown as ParsedMeegoPush;
        const resumedJobId = `${resume.job_id}_resumed_${now()}`;
        enqueueLaneWork({
          id: resumedJobId,
          lane: 'fix',
          scenario: 's3_meego',
          threadKey: `meego:${push.item_id}`,
          run: async () => {
            await fixRunner.runMeegoBug(push, {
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
          },
        });
      }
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
        activeMeetingIds.add(meeting.id);
        db.upsertMeeting(meeting);
      },
      getMeeting: (meetingId) => db.getMeeting(meetingId),
      recordWhisper: (whisper) => {
        if (whisper.id === undefined) {
          db.addWhisper(whisper);
        }
      },
      getTranscripts: (meetingId) => db.getMeetingDetails(meetingId).transcripts,
      getBookmarkedWhispers: (meetingId) => db.getMeetingDetails(meetingId).bookmarks,
      matchServicesByKeywords: (text) => router.routeAll({ text }).map((m) => m.service),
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
      onWaitReply: async (wait, replyText, replyMsgId) => {
        await continuation.onWaitReply?.(wait, replyText, replyMsgId);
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
          // P0-06: Mark recovered in DB -> clears inflight_job AND cancels pending group_until!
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
          enqueueLaneWork({
            id: decision.jobId,
            lane: 'fix',
            scenario: 's2_soc',
            threadKey: `soc:${fp}`,
            fp,
            run: async () => {
              await runClaimedSocAlert(
                fp,
                decision.jobId,
                decision.hits,
                alert as unknown as Record<string, unknown>,
              );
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
      onMeegoPush: async (push) => {
        const budget = gate.checkBudget('fix', now());
        if (!budget.allowed && budget.reason?.startsWith('daily_codex_cap')) return;
        const decision = attention.evaluate({
          intent: 'decision',
          policyKey: `meego:${push.item_id}`,
          now: now(),
        });
        attention.recordChannelEvent(decision.channel, { now: now() });
        const queueJobId = `s3_q_${push.item_id}_${now()}`;
        enqueueLaneWork({
          id: queueJobId,
          lane: 'fix',
          scenario: 's3_meego',
          threadKey: `meego:${push.item_id}`,
          run: async () => {
            gate.consumeCodexRun(`meego:${push.item_id}`, now());
            await fixRunner.runMeegoBug(push, { channel: decision.channel });
          },
        });
      },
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
        attention.recordChannelEvent(decision.channel, { now: now() });

        if (decision.channel === 'silent') return;

        const budget = gate.checkBudget('reply', now());
        if (!budget.allowed && budget.reason?.startsWith('daily_codex_cap')) return;

        const queueJobId = `s1_q_${msg.message_id}_${now()}`;
        enqueueLaneWork({
          id: queueJobId,
          lane: 'reply',
          scenario: 's1_reply',
          threadKey: `feishu:${msg.chat_id}`,
          run: async () => {
            gate.consumeCodexRun(`feishu:${msg.chat_id}`, now());
            const res = await replyRunner.run(msg, {
              channel: decision.channel,
              why: decision.reasons.join(' · '),
            });
            if (res.card && (decision.wouldInterrupt || decision.calibrationPending)) {
              cards.upsertSync({
                thread_key: res.card.thread_key,
                job_id: res.card.job_id,
                type: res.card.type,
                channel: res.card.channel,
                lines: res.card.lines,
                buttons: res.card.buttons,
                links: res.card.links,
                codex_thread: res.card.codex_thread,
                detail: {
                  ...res.card.detail,
                  would_interrupt: decision.wouldInterrupt,
                  calibration_pending: decision.calibrationPending,
                },
              });
            }
          },
        });
      },
      onStarHandoff: async (msg) => {
        const title = msg.text.replace(/\s+/g, ' ').trim().slice(0, 40) || '飞书星标需求';
        await specRunner.start({
          title,
          description: msg.text,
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
    onMeetingEnded: async (meetingId) => {
      await handleMeetingEndedIdempotent(meetingId);
    },
    onMinutesGenerated: async (meetingId, minutesToken) => {
      await meetingRunner.reconcileWithMinutes(meetingId, minutesToken);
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
        cards.list({ state: 'open' }).filter((c) => c.detail.scenario === 's3_meego' && Boolean(c.detail.meego_url)),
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

  // Note: `notifier` is omitted here so meeting whisper Watch nudges flow through the single
  // `EventBus` listener -> `meetingRunner.onWhisper` (never duplicate).
  const httpServer = createSpyServer({
    db,
    bus,
    cards,
    attention,
    executor,
    webDir,
    continuation,
    onMeetingEnded: (meetingId) => handleMeetingEndedIdempotent(meetingId),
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

  let tickTimer: NodeJS.Timeout | null = null;
  let tickInFlight = false;
  let startedHttp = false;

  /**
   * P1-04: Decoupled tick loop — Feishu poll, SOC group_wait dispatch, and Clock ticks run in
   * separate try/catch blocks, and accepted repair/reply jobs execute asynchronously on bounded lanes
   * so long repairs NEVER block clock ticks, recovery detection, or meeting preloads!
   */
  const tick = async (): Promise<RuntimeTickResult> => {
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
        enqueueLaneWork({
          id: item.jobId,
          lane: 'fix',
          scenario: 's2_soc',
          threadKey: `soc:${item.fp}`,
          fp: item.fp,
          run: async () => {
            await runClaimedSocAlert(item.fp, item.jobId, item.hits, item.payload);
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

    return {
      feishu,
      ...(feishuError ? { feishuError } : {}),
      claimedSocFps,
      clock,
      ...(clockError ? { clockError } : {}),
    };
  };

  const flushPending = async (): Promise<void> => {
    await larkWsSensor.flushPending();
    while (
      activeJobPromises.size > 0 ||
      pendingAsync.size > 0 ||
      laneQueues.reply.length > 0 ||
      laneQueues.fix.length > 0 ||
      laneQueues.grill.length > 0
    ) {
      drainLane('reply');
      drainLane('fix');
      drainLane('grill');
      await Promise.allSettled([...activeJobPromises, ...pendingAsync]);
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
        if (tickInFlight) return;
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
    stopping = true;
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    // Drop unstarted queued items on shutdown, but await all actively running background jobs!
    laneQueues.reply.length = 0;
    laneQueues.fix.length = 0;
    laneQueues.grill.length = 0;

    larkWsSensor.stop();
    for (const mtgId of [...activeMeetingIds]) {
      meetingRunner.stopEar(mtgId);
    }
    activeMeetingIds.clear();

    await larkWsSensor.flushPending();
    while (activeJobPromises.size > 0 || pendingAsync.size > 0) {
      await Promise.allSettled([...activeJobPromises, ...pendingAsync]);
    }

    if (startedHttp) {
      await httpServer.close();
      startedHttp = false;
    }
    db.close();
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
