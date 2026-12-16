import type { ActionIntent, DomainActionIntent, DomainActionIntentInput, ExtensibleSendChannel, Op, Ref } from '../domain.ts'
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
import { P1_GATE, P1_INITIATIVE, type AutoSendBreaker } from './breaker.ts'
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

export { P1_GATE, P1_INITIATIVE }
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

export interface OutboundGateDeps {
  store: OutboundStore
  connector: OutboundConnector
  clock: Clock
  breaker: AutoSendBreaker
  drafts?: DraftRepository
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
  /** Ask for less than the configured level (never more). */
  requestedLevel?: AutonomyLevel
  memoryTrustTags?: readonly string[]
  hasMentionAll?: boolean
  requestedJitterMs?: number
  inboundMessageId?: string
  inboundReplyTo?: string
  inboundAuthorKind?: 'human' | 'bot' | 'agent'
  inboundIsSelf?: boolean
  inboundText?: string
  recentTurns?: readonly ConversationTurnSample[]
  consecutiveBotTurns?: number
  maxConsecutiveBotTurns?: number
  runId?: string
  kbPageShas?: Readonly<Record<string, string>> | readonly string[]
  claimRevisions?: Readonly<Record<string, string>> | readonly string[]
  actionIntent?: ActionIntent
  sendChannel?: ExtensibleSendChannel
  scopeChain?: readonly ScopeKey[]
  situationId?: string
}

export interface ExecuteAutoSendResult {
  executed: boolean
  intent: OutboundIntentRecord
  transportPlan: SendTransportPlan
}

export interface ExecuteAutoUndoResult {
  executed: boolean
  reason?: string
  remainingMs?: number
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
