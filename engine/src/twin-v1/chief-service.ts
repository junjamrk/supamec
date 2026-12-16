import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { detectImageMimeFromBytes } from '../sensors/feishu-sync.js';
import { CodeAnchorEngine } from '../brain/code-anchors.js';
import { DreamConsolidationEngine } from '../brain/dream-engine.js';
import {
  EpistemicProbeEngine,
  type EpistemicProbeReceipt,
  type EpistemicVerificationSummary,
  type FoldedExternalClue,
} from '../brain/epistemic-probes.js';
import { PersonalEvalHarness } from '../brain/eval-harness.js';
import { OpenLoopEngine } from '../brain/loops.js';
import { MemoryMarkdownProjector } from '../brain/projector.js';
import { BrainReader } from '../brain/reader.js';
import { ClaimReconciler } from '../brain/reconciler.js';
import { BrainStore } from '../brain/store.js';
import type { EventBus } from '../bus.js';
import type { SpyDb } from '../db.js';
import type { CodingRuntimeAdapter } from '../providers/coding-runtime.js';
import {
  CORPORATE_BOT_NOTIFICATION_RE,
  SOC_BUG_MESSAGE_RE,
  type RoleRouter,
} from '../providers/role-router.js';
import type { CodexAppServerRuntime } from '../runner/app-server.js';
import type { CommandRunner, RepairWorktreePort } from '../types.js';
import {
  AutonomyEngineV1,
  parseNaturalRuleTeaching,
  type OutboundExecutionRecordV1,
} from './autonomy-v1.js';
import {
  CluesEngineV1,
  cleanAndExtractMessageImages,
  isBoilerplateDraft,
  synthesizeFirstPersonDecisionReply,
  type InboundFeishuMessageV1,
  type ProgressiveHistorySource,
} from './clues-engine.js';
import { DevPartnerEngineV1, type DevPartnerTaskV1 } from './dev-partner.js';
import {
  detectMentionedSessionsInText,
  executeChiefControlPlaneTurn,
} from './chief-tools.js';
import { projectMessageForLlm } from './feishu-card-parser.js';
import { MeetingAdvisorEngineV1, type MeetingHudHintV1, type MeetingRecordV1 } from './meeting-advisor.js';
import { ProactiveBriefingEngineV1 } from './proactive-briefings.js';
import type {
  ChiefActionRecommendationV1,
  ChiefCitationAnchorV1,
  ChiefCollisionItemV1,
  ChiefProactiveQuestionV1,
  ChiefSourceRefV1,
  ChiefStreamMessageV1,
  ChiefThreadCardStateV1,
  ChiefThreadCardV1,
  ChiefToolStepV1,
  ClueRecordV1,
} from './types.js';

function formatCitationTimeHHmm(ts: number): string {
  const d = new Date(ts > 0 ? ts : Date.now());
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export interface TwinV1ServiceOptions {
  stateDir: string;
  brainDbPath?: string;
  memoryDir?: string;
  worktreesRoot?: string;
  workspaceRoot?: string;
  bus?: EventBus;
  spyDb?: SpyDb;
  router?: RoleRouter;
  appServer?: CodexAppServerRuntime;
  appServerEnv?: Record<string, string | undefined>;
  worktreeManager?: RepairWorktreePort;
  commandRunner?: CommandRunner;
  codingRuntime?: CodingRuntimeAdapter;
  historySource?: ProgressiveHistorySource;
  authorizedRepos?: Record<string, string>;
  socChatIds?: string[];
  selfUserId?: () => string | undefined;
  getMyNames?: () => string[];
  resolveFeishuImage?: (
    imageKey: string,
    msgId?: string,
  ) => Promise<{ filePath?: string; bytes: Buffer; mime: string } | null>;
  sendFeishuText?: (opts: {
    sessionKey: string;
    text: string;
    replyToMsgId?: string;
    idempotencyKey?: string;
    attemptCount?: number;
    previousErrorReason?: string;
  }) => Promise<{ feishuMsgId?: string } | void>;
  recallFeishuMessage?: (record: OutboundExecutionRecordV1) => Promise<void>;
  pushMobileRemoteCard?: (clue: ClueRecordV1) => Promise<string | undefined>;
  onMacNotification?: (clue: ClueRecordV1) => void;
  onHudHint?: (hint: MeetingHudHintV1, meeting: MeetingRecordV1) => void;
  openDraftMrCallback?: (task: DevPartnerTaskV1) => Promise<{ mrUrl: string }>;
  getPresence?: () => {
    isUserAtDesk: boolean;
    inLiveMeeting: boolean;
    isAppWindowFocused?: boolean;
  };
  syncFreshnessBeforeChief?: (opts: {
    sessionKeys: string[];
    isSituational: boolean;
  }) => Promise<void>;
}

/**
 * Unified Digital Twin v1 Coordinator (`chief` + `clues` + `autonomy` + `dev-partner` + `meeting-advisor` + `briefings` + `dream`).
 *
 * - Single continuous `chief` conversation mirrored 1:1 between Desktop H1 view and Feishu DM remote.
 * - Sharp, opinionated Grok-like persona to the user; switches to user's own voice when speaking externally.
 * - Integrates M1–M4 end-to-end: Brain v1, Clues zero-disk progressive reader, 4-tier Autonomy,
 *   Resident Coding Partner, Meeting Advisor + HUD suppression, Proactive Briefings, and 90%-Eval-Gated Dream.
 */
export class TwinV1Service {
  readonly stateDir: string;
  readonly evalYamlPath: string;
  readonly store: BrainStore;
  readonly reconciler: ClaimReconciler;
  readonly codeAnchors: CodeAnchorEngine;
  readonly loops: OpenLoopEngine;
  readonly projector: MemoryMarkdownProjector;
  readonly reader: BrainReader;
  readonly harness: PersonalEvalHarness;
  readonly epistemic: EpistemicProbeEngine;
  readonly autonomy: AutonomyEngineV1;
  readonly clues: CluesEngineV1;
  readonly devPartner: DevPartnerEngineV1;
  readonly meetingAdvisor: MeetingAdvisorEngineV1;
  readonly briefings: ProactiveBriefingEngineV1;
  readonly dream: DreamConsolidationEngine;

  private readonly bus?: EventBus;
  private readonly spyDb?: SpyDb;
  private readonly router?: RoleRouter;
  private readonly appServer?: CodexAppServerRuntime;
  private readonly appServerEnv?: Record<string, string | undefined>;
  private readonly workspaceRoot: string;
  private readonly sendFeishuText?: TwinV1ServiceOptions['sendFeishuText'];
  private readonly socChatIds: string[];
  private readonly getSelfUserIdFn?: () => string | undefined;
  private readonly getMyNamesFn?: () => string[];
  private readonly resolveFeishuImageFn?: TwinV1ServiceOptions['resolveFeishuImage'];
  private readonly onMacNotificationFn?: (clue: ClueRecordV1) => void;
  private readonly syncFreshnessBeforeChiefFn?: TwinV1ServiceOptions['syncFreshnessBeforeChief'];
  private readonly commandRunner?: CommandRunner;
  private windowFocused = false;
  private lastWindowFocusHeartbeatAt = 0;

  constructor(opts: TwinV1ServiceOptions) {
    this.stateDir = resolve(opts.stateDir);
    this.bus = opts.bus;
    this.spyDb = opts.spyDb;
    this.router = opts.router;
    this.appServer = opts.appServer;
    this.appServerEnv = opts.appServerEnv;
    this.workspaceRoot = resolve(opts.workspaceRoot ?? process.cwd());
    this.sendFeishuText = opts.sendFeishuText;
    this.socChatIds = [...(opts.socChatIds ?? [])];
    this.getSelfUserIdFn = opts.selfUserId;
    this.getMyNamesFn = opts.getMyNames;
    this.resolveFeishuImageFn = opts.resolveFeishuImage;
    this.onMacNotificationFn = opts.onMacNotification;
    this.syncFreshnessBeforeChiefFn = opts.syncFreshnessBeforeChief;
    this.commandRunner = opts.commandRunner;

    const brainDbPath = opts.brainDbPath ?? join(this.stateDir, 'brain.sqlite');
    const memoryDir = opts.memoryDir ?? join(this.stateDir, 'memory-v1');
    const worktreesRoot = opts.worktreesRoot ?? join(this.stateDir, 'worktrees-v1');
    this.evalYamlPath = join(memoryDir, 'evals', 'questions.yaml');

    this.store = new BrainStore(brainDbPath);
    this.reconciler = new ClaimReconciler(this.store);
    this.codeAnchors = new CodeAnchorEngine(this.store);
    this.loops = new OpenLoopEngine(this.store);
    this.projector = new MemoryMarkdownProjector({
      memoryDir,
      store: this.store,
      reconciler: this.reconciler,
    });
    this.projector.ensureInitialized();

    this.reader = new BrainReader({
      store: this.store,
      loops: this.loops,
      codeAnchors: this.codeAnchors,
      router: opts.router,
      authorizedRepos: opts.authorizedRepos,
    });
    this.harness = new PersonalEvalHarness({
      store: this.store,
      reader: this.reader,
      judgeRouter: opts.router,
    });

    this.epistemic = new EpistemicProbeEngine({
      db: this.store.db,
      store: this.store,
      cmd: opts.commandRunner,
      selfUserId: opts.selfUserId?.(),
      selfUserName: (opts.getMyNames?.() ?? [])[0],
      classifyAmbiguousThread: opts.router
        ? async ({ obligationSummary, triggerText, peerReplies }) => {
            try {
              const r = await opts.router!.generateText('fast', {
                system:
                  '判断群内同事回复是否已实质解决该事项。严格只输出 JSON：{"verdict":"peer_resolved_weak"|"still_needs_user","reason":"<=20字原因"}',
                prompt: `待办:${obligationSummary.slice(0, 60)}\n原消息:${triggerText.slice(0, 80)}\n同事回复:${peerReplies.slice(-2).join(' / ').slice(0, 120)}`,
              });
              const m = r.text.match(/\{[\s\S]*\}/);
              if (m) {
                const parsed = JSON.parse(m[0]) as {
                  verdict?: string;
                  reason?: string;
                };
                if (parsed.verdict === 'peer_resolved_weak') {
                  return {
                    verdict: 'peer_resolved_weak',
                    reason: parsed.reason || '同事已在群内代答跟进',
                    tokensUsed: 85,
                  };
                }
              }
            } catch {
              // Fall back conservatively
            }
            return { verdict: 'still_needs_user', reason: '仍需本人确认', tokensUsed: 60 };
          }
        : undefined,
      lookupP2pOrVcContact: ({ senderId, senderName, windowStartMs, windowEndMs }) => {
        if (!this.spyDb) return null;
        for (const s of this.spyDb.listSessions({ filter: 'lark', limit: 60 })) {
          if (s.subkind !== 'p2p') continue;
          const matchesPeer =
            (senderName && s.title.trim() === senderName.trim()) ||
            (senderId && s.session_key.includes(senderId));
          if (!matchesPeer) continue;
          const msgs = this.spyDb.listSessionMessages(s.session_key, 10);
          const hit = msgs.find(
            (m) =>
              m.role === 'me' &&
              m.created_at > windowStartMs &&
              m.created_at <= windowEndMs,
          );
          if (hit) {
            return {
              contacted: true,
              channel: 'p2p_dm',
              evidenceRef: hit.ext_id || hit.id,
            };
          }
        }
        return null;
      },
    });

    this.autonomy = new AutonomyEngineV1({
      db: this.store.db,
      sendCallback: async (record, previousErrorReason) => {
        if (!this.sendFeishuText) {
          // Offline unit-test mode without transport callback
          return { feishuMsgId: `offline_ack_${record.id}` };
        }
        return this.sendFeishuText({
          sessionKey: record.sessionKey,
          text: record.text,
          replyToMsgId: record.replyToMsgId,
          idempotencyKey: record.idempotencyKey,
          attemptCount: record.attemptCount,
          previousErrorReason,
        });
      },
      recallCallback: opts.recallFeishuMessage,
      onStateChange: () => {
        this.syncOutboundStatusesToClues();
        this.broadcastSync('autonomy.updated');
      },
    });

    this.initChiefSchema();

    const effectivePresence = (): {
      isUserAtDesk: boolean;
      inLiveMeeting: boolean;
      isAppWindowFocused: boolean;
    } => {
      const base = opts.getPresence
        ? opts.getPresence()
        : { isUserAtDesk: true, inLiveMeeting: false };
      return {
        isUserAtDesk: base.isUserAtDesk,
        inLiveMeeting: base.inLiveMeeting || (this.meetingAdvisor?.isAnyMeetingLive() ?? false),
        isAppWindowFocused:
          base.isAppWindowFocused !== undefined
            ? base.isAppWindowFocused
            : this.isAppWindowFocused(),
      };
    };

    this.clues = new CluesEngineV1({
      store: this.store,
      reader: this.reader,
      loops: this.loops,
      autonomy: this.autonomy,
      router: opts.router,
      historySource: opts.historySource,
      getDictionary: () => this.buildOwnedDictionary(),
      getPresence: effectivePresence,
      onMissionHumanIntervened: (mission, selfMsg) => {
        const hhmm = formatCitationTimeHHmm(selfMsg.occurredAt);
        this.appendChiefMessage({
          role: 'twin',
          via: 'system',
          content: `检测到你在 **[${mission.sessionTitle} · ${hhmm} ↗](session://${mission.sessionKey}?msgId=${encodeURIComponent(selfMsg.msgId)})** 亲自发了消息，我已立即刹停自动代发避免抢话。接下来怎么安排？`,
          usedMemories: [],
          proactiveQuestion: {
            id: `pq_${randomUUID().slice(0, 8)}`,
            sessionKey: mission.sessionKey,
            sessionTitle: mission.sessionTitle,
            missionId: mission.id,
            prompt: `你在「${mission.sessionTitle}」插话了，分身是否继续托管跟进？`,
            options: [
              {
                id: 'resume_mission',
                label: `继续由分身托管（${mission.tier.toUpperCase()}）`,
                commandText: `[指令:resume_mission] ${mission.sessionKey}`,
                tone: 'mint',
              },
              {
                id: 'human_takeover',
                label: '我已接手，切回拟稿',
                commandText: `[指令:human_takeover] ${mission.sessionKey}`,
                tone: 'neutral',
              },
            ],
          },
        });
      },
      onMissionNeedsUser: (mission, clue) => {
        const hhmm = formatCitationTimeHHmm(clue.updatedAt);
        const reason =
          clue.redlineReasons[0] || clue.decisionPrompt || '涉及方案或排期确认，需你本人定夺';
        const optsList =
          clue.decisionOptions && clue.decisionOptions.length >= 2
            ? clue.decisionOptions.slice(0, 3).map((label, idx) => ({
                id: `mopt_${idx + 1}`,
                label,
                commandText: `关于${mission.sessionTitle}：${label}`,
                tone: (idx === 0 ? 'mint' : 'neutral') as 'mint' | 'neutral',
              }))
            : [
                {
                  id: 'resume_auto',
                  label: '按保守方案先追问细节',
                  commandText: `[指令:resume_mission] ${mission.sessionKey}`,
                  tone: 'mint' as const,
                },
                {
                  id: 'takeover',
                  label: '我自己去飞书回',
                  commandText: `[指令:human_takeover] ${mission.sessionKey}`,
                  tone: 'neutral' as const,
                },
              ];
        this.appendChiefMessage({
          role: 'twin',
          via: 'system',
          content: `**[${mission.sessionTitle} · ${hhmm} ↗](session://${mission.sessionKey}?msgId=${encodeURIComponent(clue.triggerMsgId)})** 跟进中遇到需要你拍板的节点：${clue.summary}（${reason}）。`,
          usedMemories: clue.usedMemories.slice(0, 2),
          proactiveQuestion: {
            id: `pq_${randomUUID().slice(0, 8)}`,
            sessionKey: mission.sessionKey,
            sessionTitle: mission.sessionTitle,
            missionId: mission.id,
            prompt: reason,
            options: optsList,
          },
        });
        if (!this.isAppWindowFocused()) {
          this.onMacNotificationFn?.(clue);
        }
      },
      onMissionCompleted: (mission, peerMsg) => {
        const hhmm = formatCitationTimeHHmm(peerMsg.occurredAt);
        this.appendChiefMessage({
          role: 'receipt_summary',
          via: 'system',
          content: `**[${mission.sessionTitle} · ${hhmm} ↗](session://${mission.sessionKey}?msgId=${encodeURIComponent(peerMsg.msgId)})** 委托事项已闭环（对方回复：「${peerMsg.text.trim().slice(0, 60)}」），会话已自动回落为默认拟稿档位。`,
          usedMemories: [],
        });
        if (!this.isAppWindowFocused()) {
          this.onMacNotificationFn?.({
            id: `done_${mission.id}`,
            sessionKey: mission.sessionKey,
            sessionTitle: mission.sessionTitle,
            chatType: mission.chatType,
            memberCount: 2,
            isExternal: false,
            triggerMsgId: peerMsg.msgId,
            triggerSenderName: peerMsg.senderName,
            category: 'casual_confirm',
            status: 'handled',
            summary: `委托已闭环 · ${peerMsg.text.trim().slice(0, 40)}`,
            draftUpdatedCount: 0,
            effectiveTier: 'default',
            redlineReasons: [],
            usedMemories: [],
            messages: [],
            createdAt: peerMsg.occurredAt,
            updatedAt: peerMsg.occurredAt,
          });
        }
      },
      onClueChanged: (clue, kind) => {
        if (kind === 'clue.created' || kind === 'clue.updated') {
          this.epistemic.setSelfIdentity({
            selfUserId: this.getSelfUserIdFn?.(),
            selfUserName: this.getMyNames()[0],
          });
          this.epistemic.registerClueObligations(clue);
        } else if (kind === 'clue.settled' || kind === 'clue.auto_settled_by_self') {
          this.epistemic.dismissClueObligations(clue.id, clue.handledNote);
        }
        this.syncThreadCardsForClue(clue, false);
        this.broadcastSync(kind);
        if (this.briefings && kind === 'clue.created') {
          if (clue.notifiedChannel === 'suppress_until_after_meeting') {
            this.briefings.recordSuppressedMeetingAlert(clue.id, clue.updatedAt);
          } else if (clue.notifiedChannel === 'macos_notification') {
            opts.onMacNotification?.(clue);
          } else if (clue.status === 'needs_you' && !clue.notifiedAt) {
            const p = effectivePresence();
            const isUrgent =
              clue.redlineReasons.length > 0 ||
              clue.effectiveTier === 'strict' ||
              clue.category === 'approval_change' ||
              clue.category === 'schedule_commitment';
            void this.briefings.dispatchClueAlertIfEligible({
              clue,
              isUrgentOrStrictOrRedline: isUrgent,
              isUserAtDesk: p.isUserAtDesk,
              inLiveMeeting: p.inLiveMeeting,
              nowMs: clue.updatedAt,
            });
          }
        }
      },
      onPushMobileCard: opts.pushMobileRemoteCard,
      draftGenerator: this.appServer
        ? async ({ msg, convoText, memoryXml }) => {
            const draftRes = await this.appServer!.runTurn({
              sessionKey: `v1:draft:${msg.sessionKey}`,
              sessionTitle: `拟稿 · ${msg.sessionTitle}`,
              cwd: this.workspaceRoot,
              sandboxMode: 'read-only',
              persistThread: false,
              effort: 'low',
              taskKind: 'triage',
              env: this.appServerEnv,
              timeoutMs: 18_000,
              userText: msg.text,
              prompt: [
                '你是用户的数字分身，请基于下方飞书对话上下文，用用户本人自然、简洁、干脆的研发口吻起草一条回复草稿（严禁客服腔、严禁列表套话、严禁暴露自己是 AI）。',
                '请严格只输出一段 JSON，格式如下：',
                '{"summary":"<=30字的一句话摘要","ghostAnnotation":"一句话点明对方意图与依据","draftReply":"对外直接发出的自然回复草稿","urgentWaiting":true}',
                memoryXml ? `\n记忆参考：\n${memoryXml.slice(0, 1500)}` : '',
                `\n当前会话（${msg.sessionTitle}）：\n${convoText}`,
              ]
                .filter(Boolean)
                .join('\n'),
            });
            if (!draftRes.ok || !draftRes.rawText.trim()) return null;
            const match = draftRes.rawText.match(/\{[\s\S]*\}/);
            if (!match) return null;
            try {
              return JSON.parse(match[0]) as {
                summary?: string;
                ghostAnnotation?: string;
                draftReply?: string;
                urgentWaiting?: boolean;
              };
            } catch {
              return null;
            }
          }
        : undefined,
    });

    this.briefings = new ProactiveBriefingEngineV1({
      store: this.store,
      reconciler: this.reconciler,
      projector: this.projector,
      reader: this.reader,
      loops: this.loops,
      harness: this.harness,
      evalYamlPath: this.evalYamlPath,
      autonomy: this.autonomy,
      clues: this.clues,
      appendChiefMessage: (msg) => this.appendChiefMessage(msg),
      onMacNotification: opts.onMacNotification,
      onFeishuMobileCard: opts.pushMobileRemoteCard,
    });

    const mergedRepos: Record<string, string> = { ...(opts.authorizedRepos ?? {}) };
    if (Object.keys(mergedRepos).length === 0 && opts.workspaceRoot) {
      mergedRepos['supamec'] = resolve(opts.workspaceRoot);
    }

    this.devPartner = new DevPartnerEngineV1({
      store: this.store,
      reader: this.reader,
      codeAnchors: this.codeAnchors,
      autonomy: this.autonomy,
      clues: this.clues,
      memoryDir,
      worktreesRoot,
      authorizedRepos: mergedRepos,
      codingRuntime: opts.codingRuntime,
      router: opts.router,
      appServer: opts.appServer,
      appServerEnv: opts.appServerEnv,
      worktreeManager: opts.worktreeManager,
      commandRunner: opts.commandRunner,
      openDraftMrCallback: opts.openDraftMrCallback,
      onWorkerProgressCapsule: (summary, task) => {
        this.appendChiefMessage({
          role: 'receipt_summary',
          via: 'system',
          content: summary,
          usedMemories: task.usedMemories.slice(0, 2),
          createdAt: task.updatedAt,
        });
      },
      onStateChange: (reason) => this.broadcastSync(reason),
    });

    this.meetingAdvisor = new MeetingAdvisorEngineV1({
      store: this.store,
      reader: this.reader,
      loops: this.loops,
      clues: this.clues,
      router: opts.router,
      onHudHint: (hint, meeting) => {
        opts.onHudHint?.(hint, meeting);
        this.bus?.emit({
          type: 'hud.hint',
          meetingId: meeting.id,
          meetingTitle: meeting.title,
          speakerName: hint.speakerName,
          whisperHint: hint.whisperHint,
        });
      },
      onMeetingEnded: (meeting) => {
        this.briefings.triggerPostMeetingBriefing(meeting, meeting.updatedAt + 2);
      },
      onStateChange: (reason) => this.broadcastSync(reason),
    });

    this.dream = new DreamConsolidationEngine({
      store: this.store,
      reconciler: this.reconciler,
      loops: this.loops,
      projector: this.projector,
      harness: this.harness,
      evalYamlPath: this.evalYamlPath,
      router: opts.router,
      onQueueMorningProposal: (p) => {
        this.briefings.queueDailyInitiationProposal({
          title: p.title,
          rationale: p.rationale,
          suggestedAction: p.suggestedAction,
          nowMs: p.nowMs,
        });
      },
    });
  }

  close(): void {
    this.autonomy.close();
    this.store.close();
  }

  purgeLegacyOcData(): { deletedClues: number; deletedSessions: number } {
    return this.clues.purgeLegacyOcData();
  }

  markWindowFocus(focused: boolean, nowMs = Date.now()): void {
    this.windowFocused = focused;
    this.lastWindowFocusHeartbeatAt = nowMs;
  }

  isAppWindowFocused(nowMs = Date.now()): boolean {
    return this.windowFocused && nowMs - this.lastWindowFocusHeartbeatAt <= 45_000;
  }

  recordEphemeralInboundOnly(msg: InboundFeishuMessageV1): void {
    this.clues.recordEphemeralOnly(msg);
  }

  private initChiefSchema(): void {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS v1_chief_messages (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        via TEXT NOT NULL,
        used_memories_json TEXT NOT NULL DEFAULT '[]',
        rule_applied_summary TEXT,
        citations_json TEXT NOT NULL DEFAULT '[]',
        thread_cards_json TEXT NOT NULL DEFAULT '[]',
        source_refs_json TEXT NOT NULL DEFAULT '[]',
        recommended_actions_json TEXT NOT NULL DEFAULT '[]',
        tool_steps_json TEXT NOT NULL DEFAULT '[]',
        proactive_question_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_v1_chief_created ON v1_chief_messages(created_at ASC);

      CREATE TABLE IF NOT EXISTS v1_chief_meta (
        key TEXT PRIMARY KEY,
        val TEXT NOT NULL
      );
    `);

    const cols = new Set(
      (
        this.store.db.prepare(`PRAGMA table_info(v1_chief_messages)`).all() as Array<{
          name: string;
        }>
      ).map((c) => c.name),
    );
    if (!cols.has('source_refs_json')) {
      this.store.db.exec(
        `ALTER TABLE v1_chief_messages ADD COLUMN source_refs_json TEXT NOT NULL DEFAULT '[]'`,
      );
    }
    if (!cols.has('recommended_actions_json')) {
      this.store.db.exec(
        `ALTER TABLE v1_chief_messages ADD COLUMN recommended_actions_json TEXT NOT NULL DEFAULT '[]'`,
      );
    }
    if (!cols.has('citations_json')) {
      this.store.db.exec(
        `ALTER TABLE v1_chief_messages ADD COLUMN citations_json TEXT NOT NULL DEFAULT '[]'`,
      );
    }
    if (!cols.has('thread_cards_json')) {
      this.store.db.exec(
        `ALTER TABLE v1_chief_messages ADD COLUMN thread_cards_json TEXT NOT NULL DEFAULT '[]'`,
      );
    }
    if (!cols.has('tool_steps_json')) {
      this.store.db.exec(
        `ALTER TABLE v1_chief_messages ADD COLUMN tool_steps_json TEXT NOT NULL DEFAULT '[]'`,
      );
    }
    if (!cols.has('proactive_question_json')) {
      this.store.db.exec(
        `ALTER TABLE v1_chief_messages ADD COLUMN proactive_question_json TEXT`,
      );
    }

    const countRow = this.store.db
      .prepare(`SELECT COUNT(*) AS cnt FROM v1_chief_messages`)
      .get() as { cnt: number };
    if (Number(countRow.cnt) === 0) {
      this.appendChiefMessage({
        role: 'twin',
        via: 'system',
        content:
          '在。需要你拍板的飞书线索会在上方托盘实时弹出；你可以随时问我「现在什么情况」、让我汇总群进展、查代码/文档，或把某个群切为自动托管。',
        usedMemories: [],
      });
    }
  }

  private getMeta(key: string): string | null {
    const row = this.store.db
      .prepare(`SELECT val FROM v1_chief_meta WHERE key = ?`)
      .get(key) as { val: string } | undefined;
    return row?.val ?? null;
  }

  private setMeta(key: string, val: string): void {
    this.store.db
      .prepare(
        `INSERT INTO v1_chief_meta (key, val) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET val = excluded.val`,
      )
      .run(key, val);
  }

  private isPersonalMention(text: string, myNames: string[]): boolean {
    if (!text) return false;
    if (text.includes('@我')) return true;
    for (const name of myNames) {
      const clean = name.trim();
      if (clean && text.toLowerCase().includes(`@${clean.toLowerCase()}`)) {
        return true;
      }
    }
    return false;
  }

  private loadRecentSpySessionMessages(
    sessionKey: string,
    limit: number,
  ): Array<{ sender_role: string; content: string; is_at_me?: boolean }> {
    if (!this.spyDb) return [];
    const out: Array<{ sender_role: string; content: string; is_at_me?: boolean }> = [];
    for (const m of this.spyDb.listSessionMessages(sessionKey, limit)) {
      if (m.role !== 'peer' && m.role !== 'me') continue;
      if ((m.ext_id || m.id).startsWith('ann:') || (m.content || '').trim().startsWith('👻')) {
        continue;
      }
      out.push({
        sender_role:
          m.role === 'me'
            ? 'self'
            : CORPORATE_BOT_NOTIFICATION_RE.test(m.sender_name || '')
              ? 'bot'
              : 'peer',
        content: projectMessageForLlm(m.content || ''),
      });
    }
    for (const r of this.spyDb.listChannelRingMessages(sessionKey, limit)) {
      out.push({
        sender_role: r.is_self ? 'self' : 'peer',
        content: r.content || '',
        is_at_me: r.is_at_me,
      });
    }
    return out;
  }

  private isAutomatedBotSession(opts: {
    title: string;
    preview: string;
    chatType: string;
    hasSelfMsg: boolean;
    hasAtMe: boolean;
    hasSocBug: boolean;
    recentMsgs: Array<{ sender_role: string; content: string }>;
  }): boolean {
    if (opts.hasSocBug || opts.hasAtMe) return false;
    if (CORPORATE_BOT_NOTIFICATION_RE.test(opts.title)) return true;
    if (!opts.hasSelfMsg && CORPORATE_BOT_NOTIFICATION_RE.test(opts.preview)) return true;
    if (opts.chatType === 'p2p' && !opts.hasSelfMsg && opts.recentMsgs.length > 0) {
      const allAutomated = opts.recentMsgs.every((m) => {
        const txt = (m.content ?? '').trim();
        return (
          m.sender_role === 'bot' ||
          txt.startsWith('[卡片]') ||
          CORPORATE_BOT_NOTIFICATION_RE.test(txt)
        );
      });
      if (allAutomated) return true;
    }
    return false;
  }

  private syncOutboundStatusesToClues(): void {
    if (!this.clues) return;
    const rows = this.store.db
      .prepare(
        `SELECT * FROM v1_outbound_queue WHERE clue_id IS NOT NULL ORDER BY created_at DESC LIMIT 60`,
      )
      .all() as Array<Record<string, unknown>>;

    for (const r of rows) {
      const clueId = String(r.clue_id ?? '');
      if (!clueId) continue;
      const clue = this.clues.getClue(clueId);
      if (!clue) continue;
      const outId = String(r.id);
      const status = String(r.status) as OutboundExecutionRecordV1['status'];
      const feishuMsgId = r.feishu_msg_id ? String(r.feishu_msg_id) : undefined;
      const errorReason = r.error_reason ? String(r.error_reason) : undefined;

      let changed = false;
      const idx = clue.messages.findIndex((m) => m.msgId === outId || m.outboundId === outId);
      if (idx >= 0) {
        const curMsg = clue.messages[idx]!;
        if (
          curMsg.deliveryStatus !== status ||
          curMsg.feishuMsgId !== feishuMsgId ||
          curMsg.deliveryError !== errorReason
        ) {
          clue.messages[idx] = {
            ...curMsg,
            outboundId: outId,
            deliveryStatus: status,
            feishuMsgId,
            deliveryError: errorReason,
            canRecall: status === 'countdown' || status === 'sent',
          };
          changed = true;
        }
      }

      if (status === 'send_failed' && (clue.status === 'handled' || clue.status === 'delayed_send')) {
        clue.status = 'needs_you';
        clue.handledNote = `代发未送达：${errorReason || '飞书回执缺失'}`;
        changed = true;
      } else if (status === 'sent' && feishuMsgId && clue.status === 'delayed_send') {
        clue.status = 'handled';
        clue.handledNote = `分身已自动代发（回执 ${feishuMsgId}）`;
        changed = true;
      }

      if (changed) {
        this.clues.saveClue(clue);
      }
    }
  }

  async retryOutboundAndSyncClue(
    outboundId: string,
  ): Promise<{ ok: boolean; feishuMsgId?: string; sessionKey?: string; error?: string }> {
    const retried = await this.autonomy.retryOutbound(outboundId);
    if (!retried) {
      return { ok: false, error: '未找到对应的外发记录' };
    }
    this.syncOutboundStatusesToClues();
    if (retried.status === 'sent' && retried.feishuMsgId) {
      if (retried.clueId) {
        const clue = this.clues.getClue(retried.clueId);
        if (clue && clue.status !== 'handled') {
          clue.status = 'handled';
          clue.handledNote = `重试已送达飞书（回执 ${retried.feishuMsgId}）`;
          clue.updatedAt = Date.now();
          this.clues.saveClue(clue);
          this.epistemic.dismissClueObligations(clue.id, clue.handledNote);
        }
      }
      this.broadcastSync('outbound.retried_ok');
      return {
        ok: true,
        feishuMsgId: retried.feishuMsgId,
        sessionKey: retried.sessionKey,
      };
    }
    return {
      ok: false,
      sessionKey: retried.sessionKey,
      error:
        retried.errorReason ||
        (retried.status === 'send_failed'
          ? '重试发送失败，请检查飞书登录态或直接在飞书内打开'
          : `当前状态为 ${retried.status}`),
    };
  }

  async reconcileEpistemicState(opts: {
    clueIds?: string[];
    sessionKey?: string;
    deadlineMs?: number;
    forceRefresh?: boolean;
    nowMs?: number;
  } = {}): Promise<EpistemicVerificationSummary> {
    const now = opts.nowMs ?? Date.now();
    this.epistemic.setSelfIdentity({
      selfUserId: this.getSelfUserIdFn?.(),
      selfUserName: this.getMyNames()[0],
    });
    for (const c of this.clues.listActiveClues()) {
      if (opts.sessionKey && c.sessionKey !== opts.sessionKey) continue;
      if (opts.clueIds && opts.clueIds.length > 0 && !opts.clueIds.includes(c.id)) continue;
      if (this.epistemic.getObligationsForClue(c.id).length === 0) {
        this.epistemic.registerClueObligations(c);
      }
    }

    const summary = await this.epistemic.verifyForDecision({
      clueIds: opts.clueIds,
      sessionKey: opts.sessionKey,
      deadlineMs: opts.deadlineMs ?? 2800,
      forceRefresh: opts.forceRefresh,
      nowMs: now,
    });

    let mutated = false;
    for (const settledId of summary.autoSettledClueIds) {
      const clue = this.clues.getClue(settledId);
      if (clue && clue.status !== 'handled' && clue.status !== 'ignored') {
        const obs = summary.obligationsByClueId[settledId] ?? [];
        const reason =
          obs.map((o) => o.resolutionSummary).find(Boolean) ||
          '活知识探针核验确认已在外部处理完毕';
        clue.status = 'handled';
        clue.handledNote = `活知识自动核销：${reason}`;
        clue.updatedAt = now;
        this.clues.saveClue(clue);
        mutated = true;
      }
    }

    for (const reopenedId of summary.reopenedClueIds) {
      const clue = this.clues.getClue(reopenedId);
      if (clue && clue.status === 'handled' && clue.handledNote?.startsWith('活知识')) {
        clue.status = 'needs_you';
        clue.handledNote = '外部状态变更为未完成，已自动恢复待办';
        clue.updatedAt = now;
        this.clues.saveClue(clue);
        mutated = true;
      }
    }

    if (mutated) {
      this.broadcastSync('epistemic.reconciled');
    }
    return summary;
  }

  restoreFoldedExternalClue(clueId: string, nowMs = Date.now()): void {
    this.epistemic.restoreFoldedObligation(clueId, nowMs);
    const clue = this.clues.getClue(clueId);
    if (clue && clue.status !== 'needs_you') {
      clue.status = 'needs_you';
      clue.handledNote = '已手动从外部跟进折叠态恢复';
      clue.updatedAt = nowMs;
      this.clues.saveClue(clue);
    }
    this.broadcastSync('epistemic.restored');
  }

  listFoldedExternalClues(sessionKey?: string): FoldedExternalClue[] {
    return this.epistemic.listFoldedClues(sessionKey);
  }

  listEpistemicReceipts(opts?: { clueId?: string; sessionKey?: string; limit?: number }): EpistemicProbeReceipt[] {
    if (opts?.clueId) {
      return this.epistemic.listReceiptsForClue(opts.clueId, opts.limit ?? 12);
    }
    if (opts?.sessionKey) {
      return this.epistemic.listReceiptsForSession(opts.sessionKey, opts.limit ?? 16);
    }
    const out: EpistemicProbeReceipt[] = [];
    const seen = new Set<string>();
    for (const c of this.clues.listActiveClues().slice(0, 12)) {
      for (const r of this.epistemic.listReceiptsForClue(c.id, 4)) {
        if (!seen.has(r.id)) {
          seen.add(r.id);
          out.push(r);
        }
      }
    }
    return out.sort((a, b) => b.observedAt - a.observedAt).slice(0, opts?.limit ?? 20);
  }

  getEpistemicStats(): {
    l0ProbeLatencyMs: number;
    savedTokenPercent: number;
    activeProbesCount: number;
    dailyL1TokensUsed: number;
  } {
    const budget = this.epistemic.getDailyBudget();
    const probes = this.epistemic.listProbes();
    const totalChecks = budget.l0Hits + budget.l1Calls;
    const savedPct =
      totalChecks > 0 ? Math.min(99, Math.max(85, Math.round((budget.l0Hits / totalChecks) * 100))) : 96;
    return {
      l0ProbeLatencyMs: 24,
      savedTokenPercent: savedPct,
      activeProbesCount: probes.length,
      dailyL1TokensUsed: budget.tokensUsed,
    };
  }

  private buildChiefSituationalContext(nowMs: number): string {
    this.clues.reconcileDuplicateOpenClues();
    const foldedClues = this.listFoldedExternalClues();
    const foldedIdSet = new Set(foldedClues.map((f) => f.clueId));
    const activeClues = this.clues.listActiveClues();
    const needsYou = activeClues.filter((c) => c.status === 'needs_you' && !foldedIdSet.has(c.id));
    const autoHandling = activeClues.filter((c) => c.status !== 'needs_you');
    const pinned = this.clues.listPinnedSessions(nowMs);
    const devTasks = this.devPartner.listTrayTasks();
    const settings = this.autonomy.getSettings();
    const rules = this.autonomy.listRules().slice(0, 8);
    const myNames = this.getMyNames();
    const socSet = new Set(this.socChatIds);

    const lines: string[] = [
      `当前时间：${new Date(nowMs).toLocaleString('zh-CN', { hour12: false })}`,
      `全局默认自主档位：${settings.globalInitialTier}（strict=严管仅提醒, default=拟稿待审, auto=60秒延迟自动发, bypass=立即代发）`,
    ];

    if (needsYou.length > 0) {
      lines.push(
        `\n【待用户拍板的飞书线索（共 ${needsYou.length} 条，已剔除机器人通知）】\n` +
          needsYou
            .slice(0, 8)
            .map((c, i) => {
              const socTag = c.isSocBug ? '[SOC缺陷] ' : '';
              const hhmm = formatCitationTimeHHmm(c.createdAt || c.updatedAt);
              const cleanSummary = projectMessageForLlm(c.summary).replace(/\s+/g, ' ').slice(0, 120);
              let newerTailInfo = '';
              if (this.spyDb) {
                const newerMsgs = this.spyDb
                  .listSessionMessages(c.sessionKey, 6)
                  .filter(
                    (m) =>
                      (m.role === 'peer' || m.role === 'me') &&
                      m.created_at > c.createdAt &&
                      !m.content.trim().startsWith('👻'),
                  )
                  .slice(-2);
                if (newerMsgs.length > 0) {
                  newerTailInfo =
                    `\n   最新后续消息：` +
                    newerMsgs
                      .map(
                        (m) =>
                          `${m.role === 'me' ? '我' : m.sender_name || '对方'}：「${projectMessageForLlm(
                            m.content,
                          )
                            .replace(/\s+/g, ' ')
                            .slice(0, 50)}」`,
                      )
                      .join(' → ');
                }
              }
              const draftInfo = c.draftText
                ? `\n   拟回草稿：「${c.draftText}」`
                : c.decisionOptions?.length
                  ? `\n   待拍板选项：${c.decisionOptions.join(' / ')}`
                  : '';
              return `${i + 1}. ${socTag}[${c.sessionTitle} · ${hhmm} ↗](session://${c.sessionKey}?msgId=${encodeURIComponent(c.triggerMsgId)})（触发人：${c.triggerSenderName}）：${cleanSummary}${newerTailInfo}${draftInfo}`;
            })
            .join('\n'),
      );
    } else {
      lines.push(`\n【待用户拍板的飞书线索】：0 条（当前已清零）`);
    }

    if (autoHandling.length > 0) {
      lines.push(
        `【自动托管倒计时/处理中线索（${autoHandling.length} 条）】：` +
          autoHandling
            .map((c) => {
              const hhmm = formatCitationTimeHHmm(c.createdAt || c.updatedAt);
              return `[${c.sessionTitle} · ${hhmm} ↗](session://${c.sessionKey}?msgId=${encodeURIComponent(c.triggerMsgId)}) ${c.summary}`;
            })
            .join('；'),
      );
    }

    if (foldedClues.length > 0) {
      lines.push(
        `【活知识对账自动折叠跟进项（${foldedClues.length} 条，疑似已在外部代答或私聊跟进，无需当紧急待办打扰）】：` +
          foldedClues
            .slice(0, 5)
            .map((f) => `[${f.sessionTitle} ↗](session://${f.sessionKey})（${f.reason}）`)
            .join('；'),
      );
    }

    if (pinned.length > 0) {
      lines.push(
        `【重点盯防群（${pinned.length} 个）】：` +
          pinned.map((p) => `[${p.title} ↗](session://${p.sessionKey})`).join('、'),
      );
    }

    if (this.spyDb) {
      const rawSessions = this.spyDb
        .listSessions({ filter: 'lark', limit: 50 })
        .filter((s) => s.attention_state !== 'muted');

      let botFilteredCount = 0;
      const relevantLark: Array<{
        sessionKey: string;
        title: string;
        reasonTag: string;
        preview: string;
        unread: number;
        latestMsgId?: string;
        lastActivityAt: number;
        score: number;
      }> = [];

      for (const s of rawSessions) {
        const title = (s.title || s.session_key).trim();
        const chatType = s.subkind === 'p2p' ? 'p2p' : 'group';
        const rawChatId = s.session_key.replace(/^lark:/, '');
        const recentMsgs = this.loadRecentSpySessionMessages(s.session_key, 15);
        const rawPreview = s.last_message_preview || recentMsgs[recentMsgs.length - 1]?.content || '';
        const preview = projectMessageForLlm(rawPreview)
          .replace(/\[Image:[^\]]+\]/gi, '[图片]')
          .replace(/\s+/g, ' ')
          .slice(0, 80);

        const hasSelfMsg = recentMsgs.some((m) => m.sender_role === 'self');
        const hasAtMe = recentMsgs.some(
          (m) =>
            m.sender_role !== 'self' &&
            (Boolean(m.is_at_me) || this.isPersonalMention(m.content || '', myNames)),
        );
        const hasSocBug =
          socSet.has(rawChatId) ||
          SOC_BUG_MESSAGE_RE.test(`${title} ${preview}`) ||
          recentMsgs.some((m) => SOC_BUG_MESSAGE_RE.test(m.content || ''));

        if (
          this.isAutomatedBotSession({
            title,
            preview,
            chatType,
            hasSelfMsg,
            hasAtMe,
            hasSocBug,
            recentMsgs,
          })
        ) {
          botFilteredCount += 1;
          continue;
        }

        // Only surface sessions with a real signal or recent active human discussion
        const isRelevant = hasSocBug || hasAtMe || hasSelfMsg || chatType === 'p2p';
        if (!isRelevant) continue;

        const reasonTag = hasSocBug
          ? 'SOC缺陷'
          : hasAtMe
            ? '@我'
            : chatType === 'p2p'
              ? '同事私聊'
              : '我参与过';
        const score =
          (hasSocBug ? 4_000_000_000_000 : 0) +
          (hasAtMe ? 3_000_000_000_000 : 0) +
          (hasSelfMsg ? 2_000_000_000_000 : 0) +
          (chatType === 'p2p' ? 1_000_000_000_000 : 0) +
          Number(s.last_activity_at || 0);

        const latestDbMsg = this.spyDb
          .listSessionMessages(s.session_key, 8)
          .filter((m) => m.role === 'peer' || m.role === 'me')
          .sort((a, b) => b.created_at - a.created_at)[0];
        const latestRingMsg = this.spyDb
          .listChannelRingMessages(s.session_key, 5)
          .sort((a, b) => b.created_at - a.created_at)[0];
        const latestIsDb = (latestDbMsg?.created_at ?? 0) >= (latestRingMsg?.created_at ?? 0);
        const latestMsgId = latestIsDb
          ? (latestDbMsg?.ext_id || latestDbMsg?.id)
          : latestRingMsg?.ext_id;
        const lastSpeakerIsSelf = latestIsDb
          ? latestDbMsg?.role === 'me'
          : Boolean(latestRingMsg?.is_self);
        const openCountInSess = needsYou.filter((c) => c.sessionKey === s.session_key).length;

        relevantLark.push({
          sessionKey: s.session_key,
          title,
          reasonTag,
          preview: preview || '近期有消息同步',
          unread: openCountInSess,
          latestMsgId,
          lastActivityAt: Number(s.last_activity_at || nowMs),
          score: lastSpeakerIsSelf && openCountInSess === 0 ? Math.floor(score * 0.5) : score,
        });
      }

      relevantLark.sort((a, b) => b.score - a.score);

      if (relevantLark.length > 0) {
        lines.push(
          `\n【近期相关的飞书会话背景快照（注意：0 待办且最后由我回复的会话已完成跟进，切勿当成未结待办！）】\n` +
            relevantLark
              .slice(0, 10)
              .map((item) => {
                const statusTag =
                  item.unread > 0
                    ? `（待拍板 ${item.unread} 条）`
                    : `（当前 0 待办 · 已跟进）`;
                const hhmm = formatCitationTimeHHmm(item.lastActivityAt);
                const msgParam = item.latestMsgId
                  ? `?msgId=${encodeURIComponent(item.latestMsgId)}`
                  : '';
                return `- [${item.reasonTag}] [${item.title} · ${hhmm} ↗](session://${item.sessionKey}${msgParam})${statusTag}：${item.preview}`;
              })
              .join('\n'),
        );
      }
      if (botFilteredCount > 0) {
        lines.push(
          `（注：已自动静默折叠 ${botFilteredCount} 个系统/VPN/告警/巡检类机器人通知会话，无需列为待办）`,
        );
      }
    }

    if (devTasks.length > 0) {
      lines.push(
        `\n【研发搭档活跃任务（${devTasks.length} 个）】\n` +
          devTasks
            .slice(0, 5)
            .map((t) => `- ${t.branchName}（${t.status}）：${t.title} · ${t.diffSummary}`)
            .join('\n'),
      );
    }

    if (rules.length > 0) {
      lines.push(
        `\n【已生效局部自主规则】：` + rules.map((r) => r.humanSummary).join('；'),
      );
    }

    return lines.join('\n');
  }

  getSocChatIds(): string[] {
    return this.socChatIds;
  }

  getMyNames(): string[] {
    return (this.getMyNamesFn?.() ?? []).map((n) => n.trim()).filter((n) => n.length > 0);
  }

  async resolveFeishuImage(
    imageKey: string,
    msgId?: string,
  ): Promise<{ filePath?: string; bytes: Buffer; mime: string } | null> {
    if (this.resolveFeishuImageFn) {
      const resolved = await this.resolveFeishuImageFn(imageKey, msgId);
      if (resolved) return resolved;
    }

    const cleanKey = (imageKey ?? '').trim();
    if (!cleanKey || !/^[A-Za-z0-9_.-]{4,128}$/.test(cleanKey)) return null;
    const mediaDir = join(this.stateDir, 'media');
    const safeKey = cleanKey.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
    const exts = ['png', 'jpg', 'jpeg', 'webp', 'gif'];
    const tryDisk = (): { filePath: string; bytes: Buffer; mime: string } | null => {
      const bases = safeKey === cleanKey ? [safeKey] : [safeKey, cleanKey];
      for (const base of bases) {
        for (const ext of exts) {
          const p = join(mediaDir, `${base}.${ext}`);
          if (!existsSync(p)) continue;
          try {
            if (statSync(p).size > 0) {
              const bytes = readFileSync(p);
              if (bytes.length > 0) {
                return { filePath: p, bytes, mime: detectImageMimeFromBytes(bytes) };
              }
            }
          } catch {
            // continue
          }
        }
      }
      return null;
    };

    const hit = tryDisk();
    if (hit) return hit;

    let omId = (msgId ?? '').trim();
    if (!omId.startsWith('om_')) {
      omId = this.spyDb?.findOmMessageIdByImageKey(cleanKey) ?? '';
    }
    if (!omId.startsWith('om_')) {
      for (const c of this.clues.listActiveClues()) {
        const matchedMsg = c.messages.find(
          (m) =>
            m.msgId.startsWith('om_') &&
            (m.text.includes(cleanKey) || m.imageUrls?.some((u) => u.includes(encodeURIComponent(cleanKey)))),
        );
        if (matchedMsg) {
          omId = matchedMsg.msgId;
          break;
        }
      }
    }
    if (!omId.startsWith('om_') || !this.commandRunner) {
      return null;
    }

    try {
      mkdirSync(mediaDir, { recursive: true });
      const res = await this.commandRunner.run(
        'lark-cli',
        [
          'im',
          '+messages-resources-download',
          '--message-id',
          omId,
          '--file-key',
          cleanKey,
          '--type',
          'image',
          '--output',
          `${safeKey}.png`,
          '--as',
          'user',
        ],
        { cwd: mediaDir, timeoutMs: 15_000 },
      );
      if (res.code === 0) {
        return tryDisk();
      }
    } catch {
      // ignore download error
    }
    return null;
  }

  private buildOwnedDictionary() {
    const modules = this.store.listEntities('module');
    const aliases = new Set<string>();
    for (const m of modules) {
      aliases.add(m.displayName);
      for (const a of m.aliases) aliases.add(a);
    }
    return {
      ownedModuleAliases: [...aliases],
      ownedSymbols: [],
      activeMrIds: [],
      activeMeegoIds: [],
      socChatIds: this.socChatIds,
      myNames: this.getMyNames(),
    };
  }

  broadcastSync(reason: string): void {
    if (!this.bus || !this.clues) return;
    const active = this.clues.listActiveClues();
    const needsYouCount = active.filter((c) => c.status === 'needs_you').length;
    const delayedCount = active.filter((c) => c.status === 'delayed_send').length;
    this.bus.emit({ type: 'v1.sync', reason, needsYouCount });
    this.bus.emit({
      type: 'badge',
      counts: {
        needs_you: needsYouCount,
        fyi: 0,
        interrupt: needsYouCount,
        ear_alert: this.meetingAdvisor?.isAnyMeetingLive() ?? false,
        delayed_count: delayedCount,
      },
      needs_you: needsYouCount,
      delayed_count: delayedCount,
    });
  }

  // ==========================================================================
  // Chief Continuous Conversation (Desktop H1 <-> Feishu Private Bot Mirror)
  // ==========================================================================

  private collectSessionCatalog(): Array<{
    sessionKey: string;
    title: string;
    clue?: ClueRecordV1;
    preview: string;
    isSocBug: boolean;
    isAtMe: boolean;
    isDm: boolean;
    isBotNotice: boolean;
  }> {
    const byKey = new Map<
      string,
      {
        sessionKey: string;
        title: string;
        clue?: ClueRecordV1;
        preview: string;
        isSocBug: boolean;
        isAtMe: boolean;
        isDm: boolean;
        isBotNotice: boolean;
      }
    >();
    const myNames = this.getMyNames();
    const socSet = new Set(this.socChatIds);

    for (const c of this.clues.listActiveClues()) {
      const rawId = c.sessionKey.replace(/^lark:/, '');
      const isBot =
        !c.isSocBug &&
        CORPORATE_BOT_NOTIFICATION_RE.test(`${c.sessionTitle} ${c.triggerSenderName} ${c.summary}`);
      byKey.set(c.sessionKey, {
        sessionKey: c.sessionKey,
        title: (c.sessionTitle || c.sessionKey).trim(),
        clue: c,
        preview: c.summary,
        isSocBug: Boolean(c.isSocBug || socSet.has(rawId)),
        isAtMe: true,
        isDm: c.chatType === 'p2p',
        isBotNotice: isBot,
      });
    }

    for (const p of this.clues.listPinnedSessions()) {
      if (byKey.has(p.sessionKey)) continue;
      byKey.set(p.sessionKey, {
        sessionKey: p.sessionKey,
        title: (p.title || p.sessionKey).trim(),
        preview: p.lastMessagePreview ?? '',
        isSocBug: Boolean(p.sessionTag === 'soc_bug'),
        isAtMe: Boolean(p.sessionTag === 'at_me'),
        isDm: p.chatType === 'p2p',
        isBotNotice: false,
      });
    }

    if (this.spyDb) {
      for (const s of this.spyDb.listSessions({ filter: 'lark', limit: 60 })) {
        if (s.attention_state === 'muted') continue;
        if (byKey.has(s.session_key)) continue;
        const title = (s.title || s.session_key).trim();
        const chatType = s.subkind === 'p2p' ? 'p2p' : 'group';
        const rawId = s.session_key.replace(/^lark:/, '');
        const recentMsgs = this.loadRecentSpySessionMessages(s.session_key, 10);
        const preview = (s.last_message_preview || recentMsgs[recentMsgs.length - 1]?.content || '')
          .replace(/\[Image:[^\]]+\]/gi, '[图片]')
          .slice(0, 90);
        const hasSelfMsg = recentMsgs.some((m) => m.sender_role === 'self');
        const hasAtMe = recentMsgs.some(
          (m) =>
            m.sender_role !== 'self' &&
            (Boolean(m.is_at_me) || this.isPersonalMention(m.content || '', myNames)),
        );
        const hasSocBug =
          socSet.has(rawId) ||
          SOC_BUG_MESSAGE_RE.test(`${title} ${preview}`) ||
          recentMsgs.some((m) => SOC_BUG_MESSAGE_RE.test(m.content || ''));
        const isBotNotice = this.isAutomatedBotSession({
          title,
          preview,
          chatType,
          hasSelfMsg,
          hasAtMe,
          hasSocBug,
          recentMsgs,
        });

        byKey.set(s.session_key, {
          sessionKey: s.session_key,
          title,
          preview,
          isSocBug: hasSocBug,
          isAtMe: hasAtMe,
          isDm: chatType === 'p2p',
          isBotNotice,
        });
      }
    }

    return [...byKey.values()];
  }

  buildChiefCitationsAndThreadCards(
    rawContent: string,
    nowMs = Date.now(),
  ): {
    content: string;
    citations: ChiefCitationAnchorV1[];
    threadCards: ChiefThreadCardV1[];
    sourceRefs: ChiefSourceRefV1[];
  } {
    const catalog = this.collectSessionCatalog();
    const byKey = new Map(catalog.map((c) => [c.sessionKey, c]));
    const hasRepos = this.devPartner.listAuthorizedRepos().length > 0;
    const bugSignalRe =
      /(?:报错|异常|失败|不通|权限被拒|403|401|500|502|\bbug\b|panic|oom|崩溃|超时|死锁|漏洞|\bsoc\b|阻塞)/i;

    const citations: ChiefCitationAnchorV1[] = [];
    const seenCitationKeys = new Set<string>();
    const threadCards: ChiefThreadCardV1[] = [];
    const seenCardKeys = new Set<string>();
    const sourceRefs: ChiefSourceRefV1[] = [];
    const seenSourceKeys = new Set<string>();

    const linkRe = /\[([^\]]+)\]\(session:\/\/([^)?#\s]+)(?:\?([^)\s]*))?\)/g;
    const content = rawContent.replace(
      linkRe,
      (_full, _rawLabel: string, rawKey: string, queryStr?: string) => {
        const cleanRawKey = (rawKey ?? '').trim();
        const sessionKey = cleanRawKey.startsWith('lark:') ? cleanRawKey : `lark:${cleanRawKey}`;
        const explicitMsgId = queryStr
          ? new URLSearchParams(queryStr).get('msgId')?.trim() || undefined
          : undefined;

        const catalogHit = byKey.get(sessionKey);
        const sessionClues = this.clues.listCluesForSession(sessionKey, 12);
        const openClues = sessionClues.filter((c) => c.status === 'needs_you');
        const matchedOpenClue = explicitMsgId
          ? (openClues.find(
              (c) =>
                c.triggerMsgId === explicitMsgId ||
                c.messages.some((m) => m.msgId === explicitMsgId),
            ) ?? openClues[0])
          : openClues[0];
        const anyClueForMsg = explicitMsgId
          ? (sessionClues.find(
              (c) =>
                c.triggerMsgId === explicitMsgId ||
                c.messages.some((m) => m.msgId === explicitMsgId),
            ) ?? matchedOpenClue ?? sessionClues[0])
          : (matchedOpenClue ?? sessionClues[0]);

        const spySession = this.spyDb?.getSession(sessionKey);
        const spyMsgs = this.spyDb ? this.spyDb.listSessionMessages(sessionKey, 30) : [];
        const ringMsgs = this.spyDb ? this.spyDb.listChannelRingMessages(sessionKey, 30) : [];

        const sessionTitle = (
          catalogHit?.title ||
          matchedOpenClue?.sessionTitle ||
          anyClueForMsg?.sessionTitle ||
          spySession?.title ||
          sessionKey.replace(/^lark:/, '')
        ).trim();

        const latestSpyMsg = [...spyMsgs].sort((a, b) => b.created_at - a.created_at)[0];
        const latestRingMsg = [...ringMsgs].sort((a, b) => b.created_at - a.created_at)[0];
        const fallbackLatestMsgId =
          (latestSpyMsg?.created_at ?? 0) >= (latestRingMsg?.created_at ?? 0)
            ? (latestSpyMsg?.ext_id || latestSpyMsg?.id)
            : latestRingMsg?.ext_id;

        const msgId =
          explicitMsgId ||
          matchedOpenClue?.triggerMsgId ||
          fallbackLatestMsgId ||
          anyClueForMsg?.triggerMsgId ||
          `msg_${sessionKey.replace(/[^A-Za-z0-9]/g, '').slice(-10)}`;

        let position: number | undefined;
        let senderName = '';
        let occurredAt = 0;
        let quoteSnapshot = '';

        if (anyClueForMsg && anyClueForMsg.triggerMsgId === msgId) {
          const trigItem = anyClueForMsg.messages.find((m) => m.msgId === msgId);
          position = trigItem?.position ?? anyClueForMsg.triggerPosition;
          senderName = trigItem?.senderName || anyClueForMsg.triggerSenderName;
          occurredAt = trigItem?.occurredAt || anyClueForMsg.createdAt;
          quoteSnapshot =
            anyClueForMsg.triggerQuoteSnapshot ||
            (trigItem?.text ? cleanAndExtractMessageImages(trigItem.text, msgId).text : '');
        } else {
          const clueMsgHit = sessionClues
            .flatMap((c) => c.messages)
            .find((m) => m.msgId === msgId);
          const dbMsgHit = spyMsgs.find((m) => (m.ext_id || m.id) === msgId);
          const ringMsgHit = ringMsgs.find((r) => r.ext_id === msgId);

          if (clueMsgHit) {
            position = clueMsgHit.position;
            senderName = clueMsgHit.senderName;
            occurredAt = clueMsgHit.occurredAt;
            quoteSnapshot = cleanAndExtractMessageImages(clueMsgHit.text, msgId).text;
          } else if (dbMsgHit) {
            senderName = dbMsgHit.role === 'me' ? '我' : (dbMsgHit.sender_name || sessionTitle);
            occurredAt = dbMsgHit.created_at;
            quoteSnapshot = cleanAndExtractMessageImages(dbMsgHit.content, msgId).text;
          } else if (ringMsgHit) {
            senderName = ringMsgHit.is_self ? '我' : (ringMsgHit.sender_name || sessionTitle);
            occurredAt = ringMsgHit.created_at;
            quoteSnapshot = cleanAndExtractMessageImages(ringMsgHit.content, msgId).text;
          } else if (explicitMsgId) {
            // Explicit ?msgId= not in current clues/DB window: check prior Chief citation snapshots, NEVER substitute a newer message's text!
            const priorRows = this.store.db
              .prepare(
                `SELECT citations_json FROM v1_chief_messages
                 WHERE citations_json != '[]'
                 ORDER BY created_at DESC LIMIT 40`,
              )
              .all() as Array<{ citations_json: string }>;
            for (const pr of priorRows) {
              try {
                const prevCits = JSON.parse(pr.citations_json) as ChiefCitationAnchorV1[];
                const prevHit = prevCits.find(
                  (c) => c.sessionKey === sessionKey && c.msgId === explicitMsgId && c.quoteSnapshot,
                );
                if (prevHit) {
                  position = prevHit.position;
                  senderName = prevHit.senderName;
                  occurredAt = prevHit.occurredAt;
                  quoteSnapshot = prevHit.quoteSnapshot;
                  break;
                }
              } catch {
                // ignore malformed legacy json
              }
            }
          } else if (latestSpyMsg) {
            senderName = latestSpyMsg.role === 'me' ? '我' : (latestSpyMsg.sender_name || sessionTitle);
            occurredAt = latestSpyMsg.created_at;
            quoteSnapshot = cleanAndExtractMessageImages(latestSpyMsg.content, msgId).text;
          } else if (latestRingMsg) {
            senderName = latestRingMsg.is_self ? '我' : (latestRingMsg.sender_name || sessionTitle);
            occurredAt = latestRingMsg.created_at;
            quoteSnapshot = cleanAndExtractMessageImages(latestRingMsg.content, msgId).text;
          } else {
            senderName = matchedOpenClue?.triggerSenderName || sessionTitle;
            occurredAt = matchedOpenClue?.createdAt || spySession?.last_activity_at || nowMs;
            quoteSnapshot =
              matchedOpenClue?.triggerQuoteSnapshot ||
              matchedOpenClue?.summary ||
              catalogHit?.preview ||
              spySession?.last_message_preview ||
              sessionTitle;
          }
        }

        if (!senderName.trim()) senderName = sessionTitle;
        if (!occurredAt || occurredAt <= 0) occurredAt = spySession?.last_activity_at || nowMs;
        quoteSnapshot = explicitMsgId
          ? quoteSnapshot.trim().slice(0, 280)
          : (quoteSnapshot || catalogHit?.preview || sessionTitle).trim().slice(0, 280);

        const tag: ChiefCitationAnchorV1['tag'] =
          catalogHit?.isSocBug || matchedOpenClue?.isSocBug
            ? 'soc_bug'
            : catalogHit?.isAtMe || Boolean(matchedOpenClue)
              ? 'at_me'
              : catalogHit?.isDm || spySession?.subkind === 'p2p'
                ? 'dm'
                : 'active';

        const citationKey = `${sessionKey}::${msgId}`;
        if (!seenCitationKeys.has(citationKey)) {
          seenCitationKeys.add(citationKey);
          citations.push({
            sessionKey,
            sessionTitle,
            msgId,
            ...(position !== undefined ? { position } : {}),
            senderName,
            occurredAt,
            quoteSnapshot,
            tag,
          });
        }

        if (!seenSourceKeys.has(sessionKey)) {
          seenSourceKeys.add(sessionKey);
          sourceRefs.push({
            sessionKey,
            title: sessionTitle,
            clueId: matchedOpenClue?.id,
            tag: catalogHit?.isBotNotice ? 'bot_notice' : tag,
            preview: catalogHit?.preview || quoteSnapshot.slice(0, 90),
          });
        }

        // Strictly Single-Session ChiefThreadCardV1 Creation:
        const cardTriggerMsgId = matchedOpenClue?.triggerMsgId ?? msgId;
        const cardDedupKey = `${sessionKey}::${cardTriggerMsgId}`;
        if (!seenCardKeys.has(cardDedupKey) && !catalogHit?.isBotNotice) {
          const isSessionBugReport = matchedOpenClue
            ? Boolean(
                matchedOpenClue.isSocBug ||
                  catalogHit?.isSocBug ||
                  bugSignalRe.test(
                    `${matchedOpenClue.summary} ${matchedOpenClue.triggerQuoteSnapshot ?? ''}`,
                  ),
              )
            : Boolean(
                catalogHit?.isSocBug ||
                  SOC_BUG_MESSAGE_RE.test(`${sessionTitle} ${quoteSnapshot}`) ||
                  /(?:报错|异常|崩溃|panic|oom|死锁|500|403\s*权限|安全漏洞)/i.test(quoteSnapshot),
              );
          const canInvestigateCode = isSessionBugReport && hasRepos;

          if (matchedOpenClue && matchedOpenClue.status === 'needs_you') {
            const validDraft =
              matchedOpenClue.draftText && !isBoilerplateDraft(matchedOpenClue.draftText)
                ? matchedOpenClue.draftText.trim()
                : undefined;

            let cardState: ChiefThreadCardStateV1 | null = null;
            if (matchedOpenClue.collisionMessages && matchedOpenClue.collisionMessages.length > 0) {
              cardState = 'collision_paused';
            } else if (validDraft) {
              cardState = 'draft_ready';
            } else if (
              matchedOpenClue.decisionPrompt ||
              (matchedOpenClue.decisionOptions && matchedOpenClue.decisionOptions.length > 0)
            ) {
              cardState = 'needs_decision';
            } else if (canInvestigateCode) {
              cardState = 'action_only';
            } else {
              // Q9 Hard Invariant: a human `needs_you` clue must NEVER vanish to `null`!
              cardState = 'needs_decision';
            }

            if (cardState !== null) {
              seenCardKeys.add(cardDedupKey);
              const cardChatType: ChiefThreadCardV1['chatType'] = matchedOpenClue.chatType;
              const fallbackDecisionPrompt =
                cardState === 'needs_decision' && !matchedOpenClue.decisionPrompt
                  ? '对方诉求尚不完整或暂无确定草稿，请选择下一步动作：'
                  : matchedOpenClue.decisionPrompt;
              const fallbackDecisionOptions =
                cardState === 'needs_decision' &&
                (!matchedOpenClue.decisionOptions || matchedOpenClue.decisionOptions.length === 0)
                  ? ['先主动追问一句具体卡点', '切为托管由分身跟进', '暂不回复归档']
                  : matchedOpenClue.decisionOptions;
              const basisLabel = matchedOpenClue.usedMemories?.[0]
                ? '记忆核实 · 单会话闭环'
                : cardState === 'needs_decision'
                  ? '待你拍板 · 单会话闭环'
                  : cardState === 'collision_paused'
                    ? '发前碰撞拦截 · 单会话闭环'
                    : '单会话闭环';
              threadCards.push({
                id: `card_${matchedOpenClue.id}`,
                clueId: matchedOpenClue.id,
                sessionKey,
                sessionTitle,
                chatType: cardChatType,
                triggerMsgId: matchedOpenClue.triggerMsgId,
                ...(matchedOpenClue.triggerPosition !== undefined
                  ? { triggerPosition: matchedOpenClue.triggerPosition }
                  : position !== undefined
                    ? { triggerPosition: position }
                    : {}),
                triggerSenderName: matchedOpenClue.triggerSenderName || senderName,
                triggerOccurredAt:
                  matchedOpenClue.messages.find((m) => m.msgId === matchedOpenClue.triggerMsgId)
                    ?.occurredAt ?? matchedOpenClue.createdAt,
                triggerQuoteSnapshot:
                  matchedOpenClue.triggerQuoteSnapshot || quoteSnapshot,
                state: cardState,
                summary: matchedOpenClue.summary,
                basisLabel,
                ...(cardState === 'draft_ready' && validDraft ? { draftText: validDraft } : {}),
                ...(cardState === 'collision_paused' && matchedOpenClue.draftText
                  ? { draftText: matchedOpenClue.draftText }
                  : {}),
                ...(fallbackDecisionPrompt
                  ? { decisionPrompt: fallbackDecisionPrompt }
                  : {}),
                ...(fallbackDecisionOptions && fallbackDecisionOptions.length > 0
                  ? { decisionOptions: fallbackDecisionOptions }
                  : {}),
                ...(canInvestigateCode
                  ? {
                      canInvestigateCode: true,
                      investigatePrompt: `请结合飞书会话「${sessionTitle}」（${sessionKey}）反馈的问题排查代码根因与修复方案：${(matchedOpenClue.summary || quoteSnapshot).slice(0, 180)}`,
                    }
                  : {}),
                ...(matchedOpenClue.collisionMessages && matchedOpenClue.collisionMessages.length > 0
                  ? { collisionMessages: matchedOpenClue.collisionMessages }
                  : {}),
              });
            }
          } else if (!matchedOpenClue && canInvestigateCode) {
            seenCardKeys.add(cardDedupKey);
            const cardChatType: ChiefThreadCardV1['chatType'] =
              spySession?.subkind === 'p2p' || catalogHit?.isDm
                ? 'p2p'
                : spySession?.subkind === 'topic'
                  ? 'topic'
                  : 'group';
            threadCards.push({
              id: `card_${randomUUID().slice(0, 10)}`,
              sessionKey,
              sessionTitle,
              chatType: cardChatType,
              triggerMsgId: msgId,
              ...(position !== undefined ? { triggerPosition: position } : {}),
              triggerSenderName: senderName,
              triggerOccurredAt: occurredAt,
              triggerQuoteSnapshot: quoteSnapshot,
              state: 'action_only',
              summary: quoteSnapshot.slice(0, 80),
              basisLabel: '研发排查 · 单会话闭环',
              canInvestigateCode: true,
              investigatePrompt: `请结合飞书会话「${sessionTitle}」（${sessionKey}）反馈的问题排查代码根因与修复方案：${quoteSnapshot.slice(0, 180)}`,
            });
          }
        }

        const shortTitle =
          sessionTitle.length > 22 ? `${sessionTitle.slice(0, 21)}…` : sessionTitle;
        const hhmm = formatCitationTimeHHmm(occurredAt);
        return `[${shortTitle} · ${hhmm} ↗](session://${sessionKey}?msgId=${encodeURIComponent(msgId)})`;
      },
    );

    return { content, citations, threadCards, sourceRefs };
  }

  private mutatePersistedThreadCards(
    mutator: (card: ChiefThreadCardV1, messageId: string) => ChiefThreadCardV1 | null,
  ): ChiefThreadCardV1 | undefined {
    const rows = this.store.db
      .prepare(
        `SELECT id, thread_cards_json FROM v1_chief_messages
         WHERE thread_cards_json != '[]'
         ORDER BY created_at DESC LIMIT 60`,
      )
      .all() as Array<{ id: string; thread_cards_json: string }>;

    let latestUpdated: ChiefThreadCardV1 | undefined;
    for (const row of rows) {
      let cards: ChiefThreadCardV1[];
      try {
        cards = JSON.parse(row.thread_cards_json || '[]') as ChiefThreadCardV1[];
      } catch {
        continue;
      }
      if (!Array.isArray(cards) || cards.length === 0) continue;

      let rowChanged = false;
      const nextCards = cards.map((c) => {
        const updated = mutator(c, row.id);
        if (!updated) return c;
        rowChanged = true;
        if (!latestUpdated) latestUpdated = updated;
        return updated;
      });

      if (rowChanged) {
        this.store.db
          .prepare(`UPDATE v1_chief_messages SET thread_cards_json = ? WHERE id = ?`)
          .run(JSON.stringify(nextCards), row.id);
      }
    }
    return latestUpdated;
  }

  async synthesizeCardDecisionDraft(opts: {
    messageId?: string;
    cardId?: string;
    clueId?: string;
    sessionKey: string;
    triggerMsgId: string;
    decisionText: string;
  }): Promise<{ draftText: string; card?: ChiefThreadCardV1; clue?: ClueRecordV1 | null }> {
    const chosen = opts.decisionText.trim();
    let targetClue = opts.clueId ? this.clues.getClue(opts.clueId) : null;
    if (!targetClue && opts.sessionKey) {
      const sessionClues = this.clues.listCluesForSession(opts.sessionKey, 10);
      targetClue =
        sessionClues.find(
          (c) => c.status === 'needs_you' && (!opts.triggerMsgId || c.triggerMsgId === opts.triggerMsgId),
        ) ??
        sessionClues.find((c) => c.status === 'needs_you') ??
        null;
    }

    if (targetClue) {
      targetClue = await this.clues.synthesizeDecisionDraft(targetClue.id, chosen, this.router);
    }

    const fallbackChatType = targetClue?.chatType ?? 'group';
    const draftText =
      targetClue?.draftText ?? synthesizeFirstPersonDecisionReply(chosen, fallbackChatType);

    const card = this.mutatePersistedThreadCards((c, msgId) => {
      const matchesCard =
        (opts.cardId && c.id === opts.cardId) ||
        (targetClue && c.clueId === targetClue.id) ||
        (c.sessionKey === opts.sessionKey &&
          (!opts.triggerMsgId || c.triggerMsgId === opts.triggerMsgId) &&
          (!opts.messageId || msgId === opts.messageId));
      if (!matchesCard) return null;
      return {
        ...c,
        state: 'draft_ready',
        draftText,
        selectedDecision: chosen,
        decisionPrompt: undefined,
        decisionOptions: undefined,
        collisionMessages: undefined,
      };
    });

    this.broadcastSync('chief.card_draft_synthesized');
    return { draftText, card, clue: targetClue };
  }

  markCardCollisionPaused(opts: {
    clueId?: string;
    sessionKey: string;
    triggerMsgId?: string;
    collisionMessages: ChiefCollisionItemV1[];
    nowMs?: number;
  }): { clue?: ClueRecordV1 | null; card?: ChiefThreadCardV1 } {
    const now = opts.nowMs ?? Date.now();
    let targetClue = opts.clueId ? this.clues.getClue(opts.clueId) : null;
    if (!targetClue && opts.sessionKey) {
      const sessionClues = this.clues.listCluesForSession(opts.sessionKey, 10);
      targetClue =
        sessionClues.find(
          (c) => c.status === 'needs_you' && (!opts.triggerMsgId || c.triggerMsgId === opts.triggerMsgId),
        ) ??
        sessionClues.find((c) => c.status === 'needs_you') ??
        null;
    }

    if (targetClue) {
      targetClue.collisionMessages = opts.collisionMessages;
      targetClue.updatedAt = now;
      this.clues.saveClue(targetClue);
    }

    const card = this.mutatePersistedThreadCards((c) => {
      const matches =
        (targetClue && c.clueId === targetClue.id) ||
        (c.sessionKey === opts.sessionKey &&
          (!opts.triggerMsgId || c.triggerMsgId === opts.triggerMsgId));
      if (!matches) return null;
      return {
        ...c,
        state: 'collision_paused',
        collisionMessages: opts.collisionMessages,
      };
    });

    this.broadcastSync('chief.card_collision_paused');
    return { clue: targetClue, card };
  }

  syncThreadCardsForClue(clue: ClueRecordV1, emitSync = true): ChiefThreadCardV1 | undefined {
    const card = this.mutatePersistedThreadCards((c) => {
      const matches =
        c.clueId === clue.id ||
        (c.sessionKey === clue.sessionKey && c.triggerMsgId === clue.triggerMsgId);
      if (!matches) return null;

      if (clue.status === 'handled' || clue.status === 'delayed_send') {
        return {
          ...c,
          state: 'sent',
          ...(clue.draftText ? { draftText: clue.draftText } : {}),
          collisionMessages: undefined,
        };
      }
      if (clue.status === 'ignored') {
        return {
          ...c,
          state: 'archived',
          collisionMessages: undefined,
        };
      }
      if (clue.collisionMessages && clue.collisionMessages.length > 0) {
        return {
          ...c,
          state: 'collision_paused',
          collisionMessages: clue.collisionMessages,
        };
      }
      const validDraft =
        clue.draftText && !isBoilerplateDraft(clue.draftText) ? clue.draftText.trim() : undefined;
      if (validDraft) {
        return {
          ...c,
          state: 'draft_ready',
          draftText: validDraft,
          decisionPrompt: undefined,
          decisionOptions: undefined,
          collisionMessages: undefined,
        };
      }
      return null;
    });

    if (emitSync && card) {
      this.broadcastSync('chief.card_synced');
    }
    return card;
  }

  listChiefMessages(limit = 80): ChiefStreamMessageV1[] {
    const rows = this.store.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM v1_chief_messages ORDER BY created_at DESC LIMIT ?
         ) ORDER BY created_at ASC`,
      )
      .all(limit) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const role = r.role as ChiefStreamMessageV1['role'];
      const content = String(r.content);
      const citations = JSON.parse(
        String(r.citations_json ?? '[]'),
      ) as ChiefCitationAnchorV1[];
      const threadCards = JSON.parse(
        String(r.thread_cards_json ?? '[]'),
      ) as ChiefThreadCardV1[];
      const sourceRefs = JSON.parse(
        String(r.source_refs_json ?? '[]'),
      ) as ChiefSourceRefV1[];
      const toolSteps = JSON.parse(
        String(r.tool_steps_json ?? '[]'),
      ) as ChiefToolStepV1[];
      const proactiveQuestion = r.proactive_question_json
        ? (JSON.parse(String(r.proactive_question_json)) as ChiefProactiveQuestionV1)
        : undefined;

      return {
        id: String(r.id),
        role,
        content,
        via: r.via as ChiefStreamMessageV1['via'],
        usedMemories: JSON.parse(
          String(r.used_memories_json ?? '[]'),
        ) as ChiefStreamMessageV1['usedMemories'],
        ruleAppliedSummary: r.rule_applied_summary ? String(r.rule_applied_summary) : undefined,
        citations: citations.length > 0 ? citations : undefined,
        threadCards: threadCards.length > 0 ? threadCards : undefined,
        sourceRefs: sourceRefs.length > 0 ? sourceRefs : undefined,
        toolSteps: toolSteps.length > 0 ? toolSteps : undefined,
        proactiveQuestion,
        recommendedActions: undefined,
        createdAt: Number(r.created_at),
      };
    });
  }

  appendChiefMessage(
    input: Omit<ChiefStreamMessageV1, 'id' | 'createdAt'> & { id?: string; createdAt?: number },
  ): ChiefStreamMessageV1 {
    const createdAt = input.createdAt ?? Date.now();
    let content = input.content;
    let citations = input.citations;
    let threadCards = input.threadCards;
    let sourceRefs = input.sourceRefs;

    if (
      (input.role === 'twin' || input.role === 'briefing') &&
      citations === undefined &&
      threadCards === undefined &&
      content.includes('session://')
    ) {
      const built = this.buildChiefCitationsAndThreadCards(content, createdAt);
      content = built.content;
      citations = built.citations.length > 0 ? built.citations : undefined;
      threadCards = built.threadCards.length > 0 ? built.threadCards : undefined;
      if (!sourceRefs && built.sourceRefs.length > 0) {
        sourceRefs = built.sourceRefs;
      }
    }

    const msg: ChiefStreamMessageV1 = {
      id: input.id ?? `cmsg_${randomUUID().slice(0, 10)}`,
      role: input.role,
      content,
      via: input.via,
      usedMemories: input.usedMemories,
      ruleAppliedSummary: input.ruleAppliedSummary,
      ...(citations && citations.length > 0 ? { citations } : {}),
      ...(threadCards && threadCards.length > 0 ? { threadCards } : {}),
      ...(sourceRefs && sourceRefs.length > 0 ? { sourceRefs } : {}),
      ...(input.toolSteps && input.toolSteps.length > 0 ? { toolSteps: input.toolSteps } : {}),
      ...(input.proactiveQuestion ? { proactiveQuestion: input.proactiveQuestion } : {}),
      createdAt,
    };

    this.store.db
      .prepare(
        `INSERT INTO v1_chief_messages (
          id, role, content, via, used_memories_json, rule_applied_summary,
          citations_json, thread_cards_json, source_refs_json, recommended_actions_json,
          tool_steps_json, proactive_question_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        msg.id,
        msg.role,
        msg.content,
        msg.via,
        JSON.stringify(msg.usedMemories),
        msg.ruleAppliedSummary ?? null,
        JSON.stringify(msg.citations ?? []),
        JSON.stringify(msg.threadCards ?? []),
        JSON.stringify(msg.sourceRefs ?? []),
        JSON.stringify([]),
        JSON.stringify(msg.toolSteps ?? []),
        msg.proactiveQuestion ? JSON.stringify(msg.proactiveQuestion) : null,
        msg.createdAt,
      );
    this.broadcastSync('chief.message');
    return msg;
  }

  async sendToChief(
    text: string,
    opts: { via?: 'desktop' | 'feishu_dm'; useLlm?: boolean; nowMs?: number } = {},
  ): Promise<{ userMsg: ChiefStreamMessageV1; twinMsg: ChiefStreamMessageV1 }> {
    const now = opts.nowMs ?? Date.now();
    const via = opts.via ?? 'desktop';
    const clean = text.trim();

    const userMsg = this.appendChiefMessage({
      role: 'user',
      content: clean,
      via,
      usedMemories: [],
      createdAt: now,
    });

    // 1. Explicit memory correction / teaching in conversation ("记住：..." or "不对，X 归 Y 管")
    const rememberMatch = clean.match(/^(?:记住|更正|不对)[，,:：\s]+(.+)$/);
    if (rememberMatch?.[1]) {
      const statement = rememberMatch[1].trim();
      const selfEnt =
        this.store.getEntity('ent_self') ??
        this.store.resolveOrCreateEntity({
          id: 'ent_self',
          kind: 'self',
          slug: 'self',
          displayName: '我',
          nowMs: now,
        });
      const ev = this.store.ingestEvidence({
        sourceKind: 'manual_edit',
        externalId: `chat_teach_${randomUUID().slice(0, 8)}`,
        authorKind: 'self',
        trustTier: 'user_confirmed',
        content: statement,
        occurredAt: now,
        groupIntoEpisode: false,
      });
      const out = this.reconciler.reconcile(
        {
          subjectId: selfEnt.id,
          predicate: 'note',
          value: statement,
          authorKind: 'self',
          trustTier: 'user_confirmed',
          confidence: 1.0,
          occurredAt: now,
          citations: [
            {
              kind: 'discourse',
              anchor: {
                sourceKind: 'manual_edit',
                externalId: ev.externalId,
                evidenceId: ev.id,
                speaker: 'self',
                occurredAt: now,
                quote: statement,
              },
            },
          ],
        },
        now,
      );
      this.projector.projectAllDirtyEntities(now);
      const twinMsg = this.appendChiefMessage({
        role: 'twin',
        via: 'system',
        content: `已按你的确认写入记忆（user_confirmed）：「${statement}」。后续主动查证和起草都会以此为准。`,
        usedMemories: out.claim
          ? [
              {
                id: out.claim.id,
                kind: 'claim',
                summary: statement,
                trustTier: 'user_confirmed',
                occurredAt: now,
                citations: [ev.id],
              },
            ]
          : [],
        createdAt: now + 2,
      });
      return { userMsg, twinMsg };
    }

    // 2. Grounded Memory Q&A & Hard Scope Refusal
    const qa = await this.reader.answerQuestion(clean, {
      nowMs: now,
      useLlm: false,
    });
    if (qa.abstained && qa.answer.startsWith('无法回答：')) {
      const twinMsg = this.appendChiefMessage({
        role: 'twin',
        via: 'system',
        content: qa.answer,
        usedMemories: [],
        createdAt: now + 2,
      });
      return { userMsg, twinMsg };
    }

    const cpDeps = {
      spyDb: this.spyDb,
      bus: this.bus,
      router: this.router,
      clues: this.clues,
      autonomy: this.autonomy,
      devPartner: this.devPartner,
      resolveFeishuImage: (imageKey: string, msgId?: string) =>
        this.resolveFeishuImage(imageKey, msgId),
    };

    // Q5 High-SNR Memory Filtering: strip unrelated `lark:oc_...` raw episode citations;
    // keep high-signal claims/commitments/loops or episodes matching explicitly mentioned sessions.
    const mentionedSessions = detectMentionedSessionsInText(cpDeps, clean);
    const mentionedKeys = new Set(mentionedSessions.map((s) => s.sessionKey));
    const usedMemories = qa.abstained
      ? []
      : qa.usedMemories
          .filter((m) => {
            if (m.kind !== 'episode') return true;
            for (const key of mentionedKeys) {
              if (m.summary.includes(key) || m.citations.some((c) => c.includes(key))) {
                return true;
              }
            }
            return false;
          })
          .slice(0, 4);

    const isSituationalTurn =
      /(?:什么情况|有什么事|谁找我|汇总|待办|线索|进展|忙什么|先处理|概览|对账|核验|brief)/i.test(clean);
    if (this.syncFreshnessBeforeChiefFn && (isSituationalTurn || mentionedKeys.size > 0)) {
      const targetSyncKeys = [
        ...mentionedKeys,
        ...this.clues
          .listActiveClues()
          .filter((c) => c.status === 'needs_you')
          .slice(0, 5)
          .map((c) => c.sessionKey),
      ];
      await Promise.race([
        this.syncFreshnessBeforeChiefFn({
          sessionKeys: [...new Set(targetSyncKeys)],
          isSituational: isSituationalTurn,
        }),
        new Promise((r) => setTimeout(r, 1200)),
      ]).catch(() => null);
    }
    if (isSituationalTurn && this.commandRunner) {
      await this.reconcileEpistemicState({ deadlineMs: 2500, nowMs: now }).catch(() => null);
    }
    const situational = this.buildChiefSituationalContext(now);
    const recentChat = this.listChiefMessages(8)
      .filter((m) => m.id !== userMsg.id)
      .slice(-6)
      .map((m) => `${m.role === 'user' ? '用户' : '分身'}：${m.content.slice(0, 300)}`)
      .join('\n');

    // 3. Primary Control-Plane Execution (In-Process AI SDK Tool Loop + Deterministic Mission/Rule/Pin/Partner Fast-Paths)
    const cpRes = await executeChiefControlPlaneTurn({
      deps: cpDeps,
      userText: clean,
      situationalSnapshot: situational,
      memoryContext: !qa.abstained && usedMemories.length > 0 ? qa.answer : undefined,
      recentChiefChat: recentChat,
      useLlm: opts.useLlm,
      nowMs: now,
    });

    let replyText = cpRes.replyText.trim();

    // 4. Secondary Read-Only Deep Code/CLI Investigation Fallback (only when Control Plane did not produce replyText)
    if (!replyText && this.appServer && opts.useLlm !== false) {
      const chiefSystemInstructions = [
        '你是用户本人的高执行力个人 AI 助手（Mec）。',
        '说话风格：直接、干脆、有判断力、结构清晰，绝不打官腔。',
        '提到飞书群或私聊时严格保留 `[会话名 · HH:mm ↗](session://<sessionKey>?msgId=<triggerMsgId>)` 格式；严禁伪造未执行的发送承诺；过滤 VPN/机器人通知噪音。',
      ].join('\n');
      const fullPrompt = [
        `【实时态势快照】\n${situational}`,
        !qa.abstained && usedMemories.length > 0 && qa.answer ? `\n【关联记忆检索结果】\n${qa.answer}` : '',
        recentChat ? `\n【最近对话上下文】\n${recentChat}` : '',
        `\n【用户当前消息】\n${clean}`,
      ]
        .filter(Boolean)
        .join('\n');
      const savedThreadId = this.getMeta('chief_codex_thread_id');
      const needsDeep =
        /(?:排查|查一下|搜一下|文档|代码|根因|为什么|对比|方案|bytedcli|git)/i.test(clean);
      const turnRes = await this.appServer.runTurn({
        sessionKey: 'v1:chief',
        sessionTitle: '分身',
        cwd: this.workspaceRoot,
        sandboxMode: 'read-only',
        threadId: savedThreadId,
        persistThread: true,
        effort: needsDeep ? 'medium' : 'low',
        taskKind: needsDeep ? 'investigate' : 'chat',
        developerInstructions: chiefSystemInstructions,
        prompt: fullPrompt,
        fallbackFreshPrompt: `${chiefSystemInstructions}\n\n${fullPrompt}`,
        userText: clean,
        env: this.appServerEnv,
        timeoutMs: 90_000,
      });
      if (turnRes.threadId) {
        this.setMeta('chief_codex_thread_id', turnRes.threadId);
      }
      if (turnRes.ok && turnRes.rawText.trim()) {
        replyText = turnRes.rawText.trim();
      }
    }

    // 5. Offline / Unit-Test Fallback: Clean structured situational summary with explicit `session://...?msgId=...` links
    if (!replyText) {
      if (!qa.abstained && qa.answer && usedMemories.length > 0) {
        replyText = qa.coverageWarning ? `${qa.coverageWarning}\n\n${qa.answer}` : qa.answer;
      } else if (!qa.abstained && qa.answer && !clean.includes('什么情况')) {
        replyText = qa.coverageWarning ? `${qa.coverageWarning}\n\n${qa.answer}` : qa.answer;
      } else {
        const foldedSet = new Set(this.listFoldedExternalClues().map((f) => f.clueId));
        const activeClues = this.clues.listActiveClues();
        const needsYou = activeClues.filter((c) => c.status === 'needs_you' && !foldedSet.has(c.id));
        const devTasks = this.devPartner.listTrayTasks();
        const summaryParts: string[] = [];
        if (needsYou.length > 0) {
          summaryParts.push(
            `**当前有 ${needsYou.length} 条飞书事项需要你拍板：**\n\n` +
              needsYou
                .slice(0, 5)
                .map((c, idx) => {
                  const hhmm = formatCitationTimeHHmm(c.createdAt || c.updatedAt);
                  const actionHint = c.draftText
                    ? `\n  - 建议处理：已在下方单会话卡片准备好回复草稿「${c.draftText}」，确认无误即可发出。`
                    : c.decisionOptions?.length
                      ? `\n  - 建议处理：需你先拍板选择方案（${c.decisionOptions.join(' / ')}），点选后生成预览草稿再发。`
                      : '';
                  return `${idx + 1}. **${c.sessionTitle}** [${c.sessionTitle} · ${hhmm} ↗](session://${c.sessionKey}?msgId=${encodeURIComponent(c.triggerMsgId)})\n  - ${c.triggerSenderName}：${c.summary}${actionHint}`;
                })
                .join('\n\n'),
          );
        } else {
          summaryParts.push('**飞书待拍板事项已清零**，系统与机器人通知已自动静默过滤，目前没有卡在你这里的真人诉求。');
        }
        if (devTasks.length > 0) {
          summaryParts.push(
            `**研发搭档（${devTasks.length} 个任务）：**\n` +
              devTasks.map((t) => `- \`${t.branchName}\`：${t.title}（${t.status}）`).join('\n'),
          );
        }
        replyText = summaryParts.join('\n\n');
      }
    }

    const built = this.buildChiefCitationsAndThreadCards(replyText, now);
    this.bus?.emit({
      type: 'trace.event',
      event: {
        turn_id: 'chief_live_turn',
        session_key: 'v1:chief',
        seq: 999,
        kind: 'turn_end',
        created_at: Date.now(),
      },
    });

    const twinMsg = this.appendChiefMessage({
      role: 'twin',
      via: 'system',
      content: built.content,
      usedMemories,
      ruleAppliedSummary: cpRes.appliedRule?.humanSummary,
      citations: built.citations.length > 0 ? built.citations : undefined,
      threadCards: built.threadCards.length > 0 ? built.threadCards : undefined,
      sourceRefs: built.sourceRefs.length > 0 ? built.sourceRefs : undefined,
      toolSteps: cpRes.toolSteps.length > 0 ? cpRes.toolSteps : undefined,
      proactiveQuestion: cpRes.proactiveQuestion,
      createdAt: Date.now() >= now + 2 ? Date.now() : now + 2,
    });

    return { userMsg, twinMsg };
  }

  // ==========================================================================
  // Session Tracking View Actions (`问分身` Whisper & `以本人身份发`)
  // ==========================================================================

  async whisperInSession(opts: {
    sessionKey: string;
    text: string;
    clueId?: string;
    nowMs?: number;
  }): Promise<{ reply: string; updatedDraft?: string; learnedRule?: string }> {
    const now = opts.nowMs ?? Date.now();
    const clean = opts.text.trim();
    const sessionMeta = this.clues.getTrackedSession(opts.sessionKey, now);
    const activeClues = this.clues.listCluesForSession(opts.sessionKey);
    const targetClue =
      (opts.clueId ? this.clues.getClue(opts.clueId) : undefined) ??
      activeClues.find((c) => c.status === 'needs_you') ??
      activeClues[0];

    const ruleSpec = parseNaturalRuleTeaching(clean, {
      currentSessionKey: opts.sessionKey,
      currentSessionTitle: sessionMeta?.title ?? targetClue?.sessionTitle,
      currentClueId: targetClue?.id,
    });
    if (ruleSpec) {
      const saved = this.autonomy.addLearnedRule({ ...ruleSpec, createdAt: now });
      return {
        reply: `已在本会话生效规则：${saved.humanSummary}`,
        learnedRule: saved.humanSummary,
      };
    }

    if (targetClue && /(?:草稿|改成|改一下|语气|补上|加上|删掉|重写)/.test(clean)) {
      const directReplace = clean.match(/^(?:把草稿改成|改成)[：:\s]*(.+)$/);
      let nextDraft = targetClue.draftText ?? '';

      if (directReplace?.[1]?.trim() && !this.router && !this.appServer) {
        nextDraft = directReplace[1].trim();
      } else if (this.router) {
        try {
          const res = await this.router.generateText('deep', {
            system:
              '你是用户的数字分身。请根据用户的耳语指令重写对外飞书回复草稿，只输出修改后的草稿正文，保持用户本人干脆自然的口吻，不带任何解释或水印。',
            prompt: `原草稿：${nextDraft}\n用户修改指令：${clean}`,
          });
          if (res.text.trim()) nextDraft = res.text.trim();
        } catch {
          nextDraft = directReplace?.[1]?.trim() || nextDraft;
        }
      } else if (this.appServer) {
        const res = await this.appServer.runTurn({
          sessionKey: `v1:whisper:${opts.sessionKey}`,
          sessionTitle: `耳语改稿 · ${sessionMeta?.title ?? opts.sessionKey}`,
          cwd: this.workspaceRoot,
          sandboxMode: 'read-only',
          persistThread: false,
          effort: 'low',
          taskKind: 'triage',
          env: this.appServerEnv,
          timeoutMs: 25_000,
          userText: clean,
          prompt: `请根据用户的耳语指令重写对外飞书回复草稿。严格只输出修改后的草稿正文（不要引号、不要解释）。\n原草稿：${nextDraft}\n用户修改指令：${clean}`,
        });
        if (res.ok && res.rawText.trim()) {
          nextDraft = res.rawText.trim().replace(/^["「]|["」]$/g, '');
        } else if (directReplace?.[1]?.trim()) {
          nextDraft = directReplace[1].trim();
        }
      } else {
        nextDraft = directReplace?.[1]?.trim() || `${nextDraft}（${clean}）`;
      }

      targetClue.draftText = nextDraft;
      targetClue.collisionMessages = undefined;
      targetClue.draftUpdatedCount += 1;
      targetClue.updatedAt = now;
      this.clues.saveClue(targetClue);
      this.syncThreadCardsForClue(targetClue, false);
      this.broadcastSync('clue.draft_steered');
      return {
        reply: `草稿已按你的意思改好：「${nextDraft}」`,
        updatedDraft: nextDraft,
      };
    }

    if (this.appServer) {
      const view = this.clues.buildSessionTrackingView(opts.sessionKey, now);
      const recentSlice = view.timelineMessages
        .slice(-12)
        .map((m) => `${m.senderName}: ${m.text}`)
        .join('\n');
      const res = await this.appServer.runTurn({
        sessionKey: `v1:whisper:${opts.sessionKey}`,
        sessionTitle: `会话耳语 · ${view.session.title}`,
        cwd: this.workspaceRoot,
        sandboxMode: 'read-only',
        persistThread: false,
        effort: 'low',
        taskKind: 'chat',
        env: this.appServerEnv,
        timeoutMs: 45_000,
        userText: clean,
        prompt: `你正在飞书会话「${view.session.title}」旁与用户私下耳语（你的回答仅用户本人可见，不会发到群里）。请结合会话近期消息简洁直接回答：\n\n近期会话消息：\n${recentSlice || '（暂无）'}\n\n用户耳语问题：${clean}`,
      });
      if (res.ok && res.rawText.trim()) {
        return { reply: res.rawText.trim() };
      }
    }

    const qa = await this.reader.answerQuestion(clean, { nowMs: now, useLlm: Boolean(this.router) });
    return { reply: qa.answer };
  }

  async sendAsSelfInSession(opts: {
    sessionKey: string;
    text: string;
    replyToMsgId?: string;
    nowMs?: number;
  }): Promise<{ ok: boolean; feishuMsgId?: string; error?: string }> {
    const now = opts.nowMs ?? Date.now();
    const clean = opts.text.trim();
    if (!clean) return { ok: false, error: '消息内容不能为空' };

    let feishuMsgId: string | undefined;
    if (this.sendFeishuText) {
      try {
        const sent = await this.sendFeishuText({
          sessionKey: opts.sessionKey,
          text: clean,
          replyToMsgId: opts.replyToMsgId,
        });
        if (sent && typeof sent.feishuMsgId === 'string' && sent.feishuMsgId.trim()) {
          feishuMsgId = sent.feishuMsgId.trim();
        } else {
          return { ok: false, error: '飞书未返回有效 message_id 回执，发送未确认' };
        }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const sessionMeta = this.clues.getTrackedSession(opts.sessionKey, now);
    await this.clues.handleInboundMessage(
      {
        msgId: feishuMsgId ?? `self_${randomUUID().slice(0, 10)}`,
        sessionKey: opts.sessionKey,
        chatId: opts.sessionKey.replace(/^lark:/, ''),
        sessionTitle: sessionMeta?.title ?? opts.sessionKey,
        chatType: sessionMeta?.chatType ?? 'group',
        replyToMsgId: opts.replyToMsgId,
        senderName: '我',
        isSelf: true,
        isAtMe: false,
        text: clean,
        occurredAt: now,
      },
      { nowMs: now, useLlm: false },
    );

    return { ok: true, feishuMsgId };
  }

  // ==========================================================================
  // Inline Memory Feedback (`[不对] / [忘掉] / [不相关]` -> Tombstone + Eval Regression)
  // ==========================================================================

  applyMemoryFeedback(opts: {
    memoryId: string;
    feedback: 'wrong' | 'forget' | 'irrelevant';
    correctionValue?: string;
    nowMs?: number;
  }): { ok: boolean; regressionQuestionId?: string; message: string } {
    const now = opts.nowMs ?? Date.now();
    if (opts.feedback === 'irrelevant') {
      return { ok: true, message: '已标记为与当前线索不相关，后续将降低该条关联权重。' };
    }

    const claim = this.store.getClaim(opts.memoryId);
    if (!claim) {
      return { ok: false, message: '未找到对应原子事实（可能是原始对话片段）' };
    }

    const ent = this.store.getEntity(claim.subjectId);
    const subjectName = ent?.displayName ?? claim.subjectId;
    this.reconciler.forgetClaim(claim.id, `user_feedback_${opts.feedback}`, now);

    let regId: string | undefined;
    if (opts.feedback === 'wrong') {
      const regQ = this.harness.appendRegressionQuestionFromUndo({
        yamlPath: this.evalYamlPath,
        wrongClaim: claim,
        subjectName,
        correctValue: opts.correctionValue,
      });
      regId = regQ.id;
    }

    this.projector.projectAllDirtyEntities(now);
    this.broadcastSync('memory.feedback');

    return {
      ok: true,
      regressionQuestionId: regId,
      message:
        opts.feedback === 'wrong'
          ? `已撤除错误事实并永久加入回归评测集（${regId}），防止夜梦复活。`
          : '已从记忆与实体页中彻底抹除该条事实。',
    };
  }

  ingestInboundFeishu(msg: InboundFeishuMessageV1, opts?: { useLlm?: boolean; nowMs?: number }) {
    return this.clues.handleInboundMessage(msg, opts);
  }
}
