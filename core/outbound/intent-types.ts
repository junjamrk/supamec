import type { AutonomyLevel } from '../policy/autonomy.ts'
import type { OutcomeEvidence } from '../ports.ts'
import type { DatabaseSync } from 'node:sqlite'
import type {
  ActionIntent,
  DomainActionIntent,
  ExtensibleSendChannel,
  OutboundOp,
  RedLineCode as DomainRedLineCode,
  Ref,
} from '../domain.ts'
import { outboundStates } from '../domain.ts'
import {
  CHANNELS_AND_POLICY_TABLES_SQL,
  ensurePolicyAndChannelsSchema as ensurePolicyAndChannelsSchemaMigration,
  outboundMigration,
  outboundV2Migration,
  policyAndChannelsMigration,
} from '../storage/migrations/index.ts'

export {
  CHANNELS_AND_POLICY_TABLES_SQL,
  outboundMigration,
  outboundV2Migration,
  policyAndChannelsMigration,
}

export interface ChannelRecord {
  channelId: ExtensibleSendChannel
  packId: string
  kind: string
  displayName: string
  requiresRedlineCheck: boolean
  createdAt: string
}

export function ensurePolicyAndChannelsSchema(db: DatabaseSync): void {
  ensurePolicyAndChannelsSchemaMigration(db)
}

export type OutboundState = typeof outboundStates[number]
export type TargetKind = 'dm' | 'group' | 'topic' | 'agent' | 'entity' | 'unknown'
export type Sensitivity = 'normal' | 'l4' | 'unknown'
export type RedLineCode = DomainRedLineCode
export type OutboundActionKind = 'message' | 'business_write' | 'git_push_or_mr'
export type AudienceWarningCode = 'outside_members' | 'external_members'
export type OutboundErrorStatus = 400 | 403 | 404 | 409 | 423
export type OutboundErrorCode =
  | 'stopped'
  | 'not_found'
  | 'conflict'
  | 'stale_approval'
  /** The matter this answers waits for another one, or conflicts with it. */
  | 'held_by_task'
  | 'invalid_state'
  | 'p1_manual_only'

export class OutboundError extends Error {
  readonly status: OutboundErrorStatus
  readonly code: OutboundErrorCode

  constructor(status: OutboundErrorStatus, code: OutboundErrorCode, message: string) {
    super(message)
    this.name = 'OutboundError'
    this.status = status
    this.code = code
  }
}

export interface ProvenanceItem {
  kind: 'conversation' | 'entity'
  ref: string
  sensitivity: Sensitivity
}

export interface RedLineHit {
  code: RedLineCode
  reason: string
  refs: string[]
}

export interface RedLineInput {
  target: Ref
  targetKind?: TargetKind
  provenance: readonly ProvenanceItem[]
  actionKind?: OutboundActionKind
  ownerHasSentToTarget?: boolean
  ownerHasPostedInTarget?: boolean
  op?: OutboundOp
  domainIntent?: DomainActionIntent
  text?: string
  inbound?: readonly { id: string; text: string }[]
  audience?: readonly Ref[]
  externalMembers?: readonly Ref[]
  ownerTenant?: string
  hasMentionAll?: boolean
}

export interface AudienceWarning {
  code: AudienceWarningCode
  count: number
  message: string
}

export interface GroupAudienceInput {
  targetKind: TargetKind
  targetMembers: readonly Ref[]
  sourceMembers?: readonly Ref[]
  ownerTenant?: string
  externalMembers?: readonly Ref[]
}

export interface IntentIdempotencyKeyInput {
  owner: string
  sourceRef: string
  target: Ref
  op: OutboundOp
  draftRevision: number
  resendIndex?: number
}

export interface ApprovalBinding {
  draftRevision: number
  knowledgeRevisions: readonly string[]
  audience: readonly Ref[]
  grantVersion: string
}

export interface NormalizedApprovalBinding {
  draftRevision: number
  knowledgeRevisions: string[]
  audience: Ref[]
  grantVersion: string
}

export interface StopState {
  owner: string
  stopped: boolean
  stoppedAt: number | null
  reason: string | null
  updatedAt: number
}

export type AppliedRuleProvenance = 'explicit_generation' | 'scope_at_creation'

export interface AppliedRuleSnapshot {
  ruleId: string
  ruleText: string
  scopeKey: string
  sourceKind?: string
  statusAtGeneration?: string
  ruleRevision?: number
  provenance?: AppliedRuleProvenance
  verifiedEffective?: boolean
}

/** Bind a delayed auto-send to its original policy and inbound message, without copying inbound text. */
export interface SourceAutoContext {
  sessionLevel: AutonomyLevel | null
  inboundMessageId: string
  inboundModel?: string
  inboundAuthorKind: 'human' | 'bot' | 'agent'
  inboundReplyTo?: string
}

/** Immutable conversation state reviewed with a reply. No message content is duplicated. */
export type SourceReply = {
  head: string
  task?: import('../reading/task-gate.ts').TaskTicket
  /** The drafting agent said that sending this leaves the owner owing nothing more on `task`. */
  settles?: boolean
  /** What kept a reply on an automatic level from going out by itself. */
  askedBecause?: readonly import('../sessions/ask-reasons.ts').AskReason[]
  followUp?: import('../reading/follow-up.ts').FollowUp
  obligations?: ReadonlyArray<{ id: string; actionVersion: string }>
  replaces?: { id: string; version: number }
}

/** How long the source is still asked, and the owner still told, about a message whose arrival nobody confirmed. */
export const UNCONFIRMED_SEND_MS = 7 * 86_400_000

export interface OutboundIntentRecord {
  owner: string
  idempotencyKey: string
  project: string
  sourceRef: string
  draftId?: string
  draftRevision: number
  resendIndex: number
  target: Ref
  targetKind: TargetKind
  op: OutboundOp
  knowledgeRevisions: string[]
  audience: Ref[]
  grantVersion: string
  provenance: ProvenanceItem[]
  redLines: RedLineHit[]
  audienceWarnings: AudienceWarning[]
  state: OutboundState
  createdAt: number
  approvedAt: number | null
  submittedAt: number | null
  resolvedAt: number | null
  updatedAt: number
  acknowledgedRedLines?: boolean
  receipt?: Ref
  deeplink?: string
  degraded?: boolean
  evidence?: OutcomeEvidence
  lastError?: string
  manualResolution?: boolean
  resolution?: 'mark_sent' | 'abandon' | 'resend'
  resolutionNote?: string
  resubmittedAs?: string
  revertedReason?: string
  actionKind?: OutboundActionKind
  contextScopeKey?: string
  contextRev?: number
  contactRef?: string
  category?: string
  autonomy?: AutonomyLevel
  sourceAuto?: SourceAutoContext
  sourceReply?: SourceReply
  sendChannel?: ExtensibleSendChannel
  isChildSession?: boolean
  memoryTrustTags?: string[]
  effectiveText?: string
  jitterMs?: number
  banRiskWarning?: string
  runId?: string
  visibleAt?: number | null
  expired?: boolean
  rejectedExplicit?: boolean
  originalBody?: string
  kbPageShas?: Record<string, string> | string[]
  claimRevisions?: Record<string, string> | string[]
  actionIntent?: ActionIntent
  domainIntent?: DomainActionIntent
  appliedRules?: AppliedRuleSnapshot[]
  matterId?: string
  drafterContextId?: string
  scopedFacts?: readonly import('../contracts/plan-to-nine.ts').ScopedAutoAuthorityFact[]
  reviewEvidence?: readonly import('../contracts/plan-to-nine.ts').DecisionEvidenceItem[]
}

export interface SaveDraftIntentInput {
  owner: string
  idempotencyKey: string
  project: string
  sourceRef: string
  draftId?: string
  draftRevision: number
  resendIndex?: number
  target: Ref
  targetKind: TargetKind
  op: OutboundOp
  knowledgeRevisions: readonly string[]
  audience: readonly Ref[]
  grantVersion: string
  provenance: readonly ProvenanceItem[]
  redLines: readonly RedLineHit[]
  audienceWarnings: readonly AudienceWarning[]
  actionKind?: OutboundActionKind
  contextScopeKey?: string
  contextRev?: number
  contactRef?: string
  category?: string
  autonomy?: AutonomyLevel
  sourceAuto?: SourceAutoContext
  sourceReply?: SourceReply
  sendChannel?: ExtensibleSendChannel
  isChildSession?: boolean
  memoryTrustTags?: readonly string[]
  effectiveText?: string
  jitterMs?: number
  banRiskWarning?: string
  runId?: string
  visibleAt?: number | null
  expired?: boolean
  rejectedExplicit?: boolean
  originalBody?: string
  kbPageShas?: Readonly<Record<string, string>> | readonly string[]
  claimRevisions?: Readonly<Record<string, string>> | readonly string[]
  actionIntent?: ActionIntent
  domainIntent?: DomainActionIntent
  appliedRules?: readonly AppliedRuleSnapshot[]
  matterId?: string
  drafterContextId?: string
  scopedFacts?: readonly import('../contracts/plan-to-nine.ts').ScopedAutoAuthorityFact[]
  reviewEvidence?: readonly import('../contracts/plan-to-nine.ts').DecisionEvidenceItem[]
}

export interface IntentFilter {
  state?: OutboundState | readonly OutboundState[]
  project?: string
  sourceRef?: string
  limit?: number
  /** `desc` returns the most recently updated first, so `limit` keeps the newest. */
  order?: 'asc' | 'desc'
}
