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
import { Gate } from './gate.js';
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
  feishu: { chatsChecked: number; messagesProcessed: number; triaged: number };
  claimedSocFps: string[];
  clock: ClockTickSummary;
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
    mkdirSync(join(stateDir, 'ctx'), { recursive: true });
    mkdirSync(join(stateDir, 'memory'), { recursive: true });
    mkdirSync(join(stateDir, 'meetings'), { recursive: true });
  }

  let repos = options.repos ?? loadReposConfig(reposConfigPath);
  const triggers = options.triggers ?? loadTriggersConfig(triggersConfigPath);
  const selfUserId = options.selfUserId ?? process.env.FEISHU_USER_OPEN_ID ?? 'ou_self';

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
  const notifier =
    options.notifier ??
    new FeishuNotifier({
      appId: options.feishuAppId ?? process.env.FEISHU_APP_ID,
      appSecret: options.feishuAppSecret ?? process.env.FEISHU_APP_SECRET,
      userOpenId: options.feishuUserOpenId ?? process.env.FEISHU_USER_OPEN_ID,
    });

  const cards = new CardStore(db, bus, { notifier, triggers, now });

  // Track background async promises (remote interrupt sends, watch nudges, ws callbacks) for deterministic flush/shutdown
  const pendingAsync = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    pendingAsync.add(p);
    p.finally(() => {
      pendingAsync.delete(p);
    }).catch(() => {});
    return p;
  };

  // State shared across SOC alerts / Meego pushes / remote Interrupt dispatch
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

  // FreshnessProbe combining explicit override or live FeishuSensor self-reply probe
  const freshnessProbe: FreshnessProbe = {
    hasHumanReply: async (chatId, afterMsgId) => {
      if (options.freshness?.hasHumanReply) {
        return options.freshness.hasHumanReply(chatId, afterMsgId);
      }
      return feishuSensor.hasHumanReply(chatId, afterMsgId);
    },
    getMeegoStatus: options.freshness?.getMeegoStatus
      ? (url) => options.freshness!.getMeegoStatus!(url)
      : undefined,
  };

  // JobContinuationHandler routes `job.choose`, `job.resume`, and `POST /api/spec/start`
  const continuation: JobContinuationHandler = {
    onChoice: async (jobId, choice, edits) => {
      // 1. S5 Spec sessions (Grill answers or Spec approval)
      const specSession = specRunner.getSession(jobId);
      if (specSession) {
        if (choice === 'approve_spec') {
          const specOverride =
            typeof edits?.draft === 'string' && edits.draft.trim() ? edits.draft : undefined;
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
      const job = db.getJob(jobId);
      const card = job ? cards.get(job.thread_key) : null;
      if (job?.scenario === 's3_meego' && card?.detail.meego_url) {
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
      }
    },
    onWaitReply: async (wait, replyText, replyMsgId) => {
      db.deleteWait(wait.job_id);
      const job = db.getJob(wait.job_id);
      const card =
        (job ? cards.get(job.thread_key) : null) ??
        cards.list().find((c) => c.job_id === wait.job_id) ??
        null;
      if (!card) return;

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
        return;
      }

      await replyRunner.resumeOnWaitReply(wait, replyText, replyMsgId, card);
    },
    onStartSpec: async (payload) => {
      const started = await specRunner.start(payload);
      return started.card;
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
      isAlertRecovered: (fp) => recoveredAlertFps.has(fp),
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
        // Avoid duplicating whispers already persisted by server.ts (`id` assigned)
        if (whisper.id === undefined) {
          db.addWhisper(whisper);
        }
      },
      getTranscripts: (meetingId) => db.getMeetingDetails(meetingId).transcripts,
      getBookmarkedWhispers: (meetingId) => db.getMeetingDetails(meetingId).bookmarks,
      matchServicesByKeywords: (text) => router.routeAll({ text }).map((m) => m.service),
    },
  });

  // EventBus listener #1: Single-Device Interrupt Delivery (§4.1)
  // When an open Interrupt card is surfaced:
  // - If Mac is active (`delivery === 'mac'`), spy-mac receives it over SSE (0 Feishu bot cards!).
  // - Otherwise (`delivery === 'remote'`), send 1 Feishu bot card and attach its `feishu_msg_id` so future updates patch in-place.
  bus.subscribeType('card.upsert', (ev) => {
    const card = ev.card;
    if (card.state !== 'open' || card.channel !== 'interrupt') return;
    if (card.feishu_msg_id || remoteInterruptSent.has(card.thread_key)) return;

    const target = attention.selectDeliveryTarget();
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

  // Clear remote dispatch tracking if a card closes so future re-opened threads can deliver cleanly
  bus.subscribeType('card.state', (ev) => {
    if (ev.state !== 'open') {
      remoteInterruptSent.delete(ev.thread_key);
    }
  });

  // EventBus listener #2: Meeting whisper Watch nudge (`🎯` mentioned ONLY!)
  bus.subscribeType('whisper', (ev) => {
    track(meetingRunner.onWhisper(ev.whisper));
  });

  const runClaimedSocAlert = async (
    fp: string,
    mergedHits: number,
  ): Promise<FixJobOutcome | null> => {
    const alert = pendingSocAlerts.get(fp);
    if (!alert) return null;
    const budget = gate.checkBudget('fix', now());
    if (!budget.allowed) {
      gate.cancelFingerprint(fp, now());
      return null;
    }
    const isP0 = alert.is_p0 || gate.isP0Alert({ rule_id: alert.rule_id, rate_per_min: alert.rate_per_min ?? undefined });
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
      gate.completeFingerprint(fp, now());
      return outcome;
    } catch (err) {
      gate.cancelFingerprint(fp, now());
      throw err;
    }
  };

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
          recoveredAlertFps.add(fp);
          gate.cancelFingerprint(fp, now());
          const existingHits = db.getFingerprint(fp)?.hits ?? 0;
          await fixRunner.runSocAlert(alert, { fp, mergedHits: existingHits, channel: 'digest' });
          return;
        }

        recoveredAlertFps.delete(fp);
        pendingSocAlerts.set(fp, alert);
        const decision = gate.ingestAlert({
          fp,
          jobId: `s2_${fp}_${now()}`,
          scenario: 's2_soc',
          now: now(),
        });

        if (decision.action === 'claim') {
          await runClaimedSocAlert(fp, decision.hits);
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
        if (!budget.allowed) return;
        const decision = attention.evaluate({
          intent: 'decision',
          policyKey: `meego:${push.item_id}`,
          now: now(),
        });
        attention.recordChannelEvent(decision.channel, { now: now() });
        gate.consumeCodexRun(`meego:${push.item_id}`, now());
        await fixRunner.runMeegoBug(push, { channel: decision.channel });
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
        if (!budget.allowed) return;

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
      activeMeetingIds.delete(meetingId);
      await meetingRunner.generatePostMeetingDigest(meetingId);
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
      fetchMeegoStatus: options.freshness?.getMeegoStatus
        ? (url) => options.freshness!.getMeegoStatus!(url)
        : undefined,
    },
  });

  // Note: `notifier` is intentionally omitted from `createSpyServer` here so meeting whisper
  // Watch nudges flow through the single `EventBus` listener -> `meetingRunner.onWhisper` (no duplicate nudges).
  const httpServer = createSpyServer({
    db,
    bus,
    cards,
    attention,
    executor,
    webDir,
    continuation,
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

  const tick = async (): Promise<RuntimeTickResult> => {
    const feishu = await feishuSensor.poll();
    const dueClaimed = gate.flushDueGroupWaits((fpRec) => `s2_${fpRec.fp}_${now()}`, now());
    const claimedSocFps: string[] = [];
    for (const item of dueClaimed) {
      claimedSocFps.push(item.fp);
      await runClaimedSocAlert(item.fp, item.hits);
    }
    const clock = await clockSensor.tick();
    return { feishu, claimedSocFps, clock };
  };

  const flushPending = async (): Promise<void> => {
    await larkWsSensor.flushPending();
    while (pendingAsync.size > 0) {
      await Promise.allSettled([...pendingAsync]);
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
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    larkWsSensor.stop();
    for (const mtgId of [...activeMeetingIds]) {
      meetingRunner.stopEar(mtgId);
    }
    activeMeetingIds.clear();
    await flushPending();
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
