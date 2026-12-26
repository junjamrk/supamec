import type { ActionIntent, DomainActionIntent, DomainActionIntentInput, ExtensibleSendChannel, Op, Ref } from '../domain.ts'
import type { IndependentReviewerPort, ScopedAutoAuthorityFact } from '../contracts/plan-to-nine.ts'
import type { AutonomyLevel } from '../policy/autonomy.ts'
import type { HookBus } from '../hooks/bus.ts'
import type { DraftRepository } from '../intents/drafts.ts'
import type { ContrastiveStyleLearningResult, DraftEditDiffAnalysis } from '../knowledge/curator/style-learner.ts'
import type { MemFS } from '../knowledge/memfs.ts'
import type { MemoryAttributionLedger, MemoryAttributionSourceKind } from '../knowledge/memory/attribution.ts'
import type { BrainKind } from '../knowledge/trust.ts'
import type { ChannelWriterPreview, OutboundDriftWarning } from '../pack-ports.ts'
import type { ScopeKey, UnifiedPolicyGate } from '../policy/gate.ts'
import type { Clock, UserSessionConnector } from '../ports.ts'
import type { ConversationTurnSample } from '../proactivity/anti-pingpong.ts'
import type { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { type AutoSendBreaker } from './breaker.ts'
import type { OutboundEchoRegistry } from './echo.ts'
import type {
  ApprovalBinding,
  OutboundActionKind,
  OutboundIntentRecord,
  OutboundStore,
  ProvenanceItem,
  TargetKind,
} from './intents.ts'
import type { OutboundChannelRouter } from './router.ts'
import type { SendTransportPlan } from './send-plan.ts'

export const RECOVERY_APPROVAL_TTL_MS = 300_000

export type OutboundConnector = Pick<UserSessionConnector, 'write' | 'reconcile'>
export type DraftInitiator = 'owner' | 'agent' | 'background' | 'rule' | (string & {})
export type UnknownResolutionAction = 'mark_sent' | 'abandon' | 'resend'

export type SnapshotProvider = (
  intent: OutboundIntentRecord,
) => ApprovalBinding | null | Promise<ApprovalBinding | null>

export type ContextRevProvider = (owner: string, scopeKey: string) => number

export interface KnowledgeRevisionSnapshot {
  claimRevisions?: Readonly<Record<string, string>> | readonly string[]
  kbPageShas?: Readonly<Record<string, string>> | readonly string[]
  dreamReverted?: boolean
}

export type KnowledgeRevisionProvider = (
  intent: OutboundIntentRecord,
) => KnowledgeRevisionSnapshot | null | Promise<KnowledgeRevisionSnapshot | null>

/** Returned after remote checks. Run the local check inside the submission transaction. */
export type SessionPermit = false | (() => boolean)
/** `settings` rechecks only the owner's settings (level, mute, matrix), with no source reads. */
export type SessionCheck = 'approve' | 'auto' | 'settings'
/** A settings change holds the pending automatic sends it no longer allows; `failed` ones still cannot send. */
export interface AutoUndoRecheck {
  held: string[]
  failed: { id: string; error: string }[]
}

export interface OutboundGateDeps {
  store: OutboundStore
  connector: OutboundConnector
  clock: Clock
  breaker: AutoSendBreaker
  drafts?: DraftRepository
  sessionAllowed?: (intent: OutboundIntentRecord, mode: SessionCheck) => SessionPermit | Promise<SessionPermit>
  snapshotProvider?: SnapshotProvider
  contextRevProvider?: ContextRevProvider
  knowledgeRevisionProvider?: KnowledgeRevisionProvider
  approvalTtlMs?: number
  echoRegistry?: OutboundEchoRegistry
  policyGate?: UnifiedPolicyGate
  channelRouter?: OutboundChannelRouter
  hookBus?: HookBus
  openLoops?: UnifiedLoopLedger
  styleMemfs?: MemFS
  stylePlaybookPath?: string
  attributionLedger?: MemoryAttributionLedger
  evolutionService?: import('../knowledge/evolution/service.ts').EvolutionService
  onDraftEditIntake?: (signal: DraftEditIntakeSignal) => void
  autoSendConnector?: OutboundConnector
  /** D4: Clean-context independent out-of-band reviewer invoked before any `auto_undo`/`silent_auto` dispatch. */
  independentReviewer?: IndependentReviewerPort
  /** When true, automatic sends fail closed if no `independentReviewer` is attached. */
  requireIndependentReview?: boolean
  /** Explicit observe-only start: nothing is sent, whatever the saved mode says. */
  observeOnly?: boolean
  /** Observe until the owner turns sending on via `/api/outbound/mode`; that choice is saved. */
  observeByDefault?: boolean
  sleep?: (ms: number) => Promise<void>
}

export interface DraftEditIntakeSignal {
  readonly owner: string
  readonly idempotencyKey: string
  readonly scopeKey: string
  readonly originalText: string
  readonly editedText: string
  readonly diff: DraftEditDiffAnalysis
  readonly publicSafeRules: string[]
  readonly styleResult?: ContrastiveStyleLearningResult
  readonly citedSources: Array<{ brain?: BrainKind; sourceKind: MemoryAttributionSourceKind; sourceId: string }>
  readonly at: number
}

export type CreateDraftResult = OutboundIntentRecord & {
  driftWarning?: OutboundDriftWarning
  previewDiff?: ChannelWriterPreview
}

export interface PreviewIntentResult {
  readonly intent: OutboundIntentRecord
  readonly preview: ChannelWriterPreview | null
  readonly driftWarning?: OutboundDriftWarning
}

export interface CreateDraftInput {
  owner: string
  initiatedBy: DraftInitiator
  project: string
  sourceRef: string
  draftId?: string
  draftRevision?: number
  target: Ref
  targetKind?: TargetKind
  op?: Op
  domainIntent?: DomainActionIntent | DomainActionIntentInput
  knowledgeRevisions: readonly string[]
  audience: readonly Ref[]
  grantVersion: string
  provenance?: readonly ProvenanceItem[]
  sourceReply?: OutboundIntentRecord['sourceReply']
  actionKind?: OutboundActionKind
  contextScopeKey?: string
  contextRev?: number
  ownerHasSentToTarget?: boolean
  ownerHasPostedInTarget?: boolean
  sourceMembers?: readonly Ref[]
  ownerTenant?: string
  externalMembers?: readonly Ref[]
  contactRef?: string
  category?: string
  isChildSession?: boolean
  /** Trusted source delivery only. Null follows the matrix, omission keeps the ordinary draft policy. */
  sessionLevel?: AutonomyLevel | null
  /** Ask for less than the configured level (never more). */
  requestedLevel?: AutonomyLevel
  memoryTrustTags?: readonly string[]
  hasMentionAll?: boolean
  requestedJitterMs?: number
  inboundMessageId?: string
  inboundModel?: string
  inboundReplyTo?: string
  /** Earlier messages this reply also answers (quoted parent, unanswered burst). Scored for red lines only. */
  inboundContext?: readonly { id: string; text: string }[]
  /** The answered messages hold words no participant typed, or more than was scored. Caps the session level at ask. */
  untrustedInput?: boolean
  stillAllowed?: () => boolean
  inboundAuthorKind?: 'human' | 'bot' | 'agent'
  inboundIsSelf?: boolean
  inboundText?: string
  /** 同一轮拟稿只能追加红线，不能撤销规则命中。 */
  inboundRisk?: 'commitment' | 'sensitive_disclosure'
  recentTurns?: readonly ConversationTurnSample[]
  consecutiveBotTurns?: number
  maxConsecutiveBotTurns?: number
  runId?: string
  kbPageShas?: Readonly<Record<string, string>> | readonly string[]
  claimRevisions?: Readonly<Record<string, string>> | readonly string[]
  /** What an action sends out. Its own description holds ids Core made, which are not content. */
  outwardText?: string
  actionIntent?: ActionIntent
  sendChannel?: ExtensibleSendChannel
  scopeChain?: readonly ScopeKey[]
  situationId?: string
  /** D4: Drafter context/thread ID (reviewer MUST NOT share this context). */
  drafterContextId?: string
  /** D4/E2: Strictly scoped facts authorized for `auto_undo`/`silent_auto` citation. */
  scopedFacts?: readonly ScopedAutoAuthorityFact[]
  /** C1/E7: Bound unified matter ID so matter resolution cancels this draft atomically. */
  matterId?: string
}

export interface ExecuteAutoSendResult {
  executed: boolean
  intent: OutboundIntentRecord
  transportPlan: SendTransportPlan
  /** Why a check could not finish; the draft was handed to the owner. */
  error?: unknown
}

export interface ExecuteAutoUndoResult {
  executed: boolean
  reason?: string
  remainingMs?: number
  /** Why the sweep could not settle this card; it was held at ask. */
  error?: unknown
  intent: OutboundIntentRecord
}

export interface ApprovalInput {
  draftRevision: number
  knowledgeRevisions: readonly string[]
  audience: readonly Ref[]
  grantVersion: string
  expectedContextRev?: number
  acknowledgedRedLines?: boolean
  edited?: boolean
  disclosureCorrected?: boolean
}

export type ResolveUnknownResult =
  | { action: 'mark_sent', intent: OutboundIntentRecord }
  | { action: 'abandon', intent: OutboundIntentRecord }
  | { action: 'resend', intent: OutboundIntentRecord, previous: OutboundIntentRecord }

export interface RecoveryReport {
  reconciled: OutboundIntentRecord[]
  submitted: OutboundIntentRecord[]
  reverted: OutboundIntentRecord[]
  paused: OutboundIntentRecord[]
}
