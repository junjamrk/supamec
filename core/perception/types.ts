export type SensitivityLevel = 'normal' | 'l4' | 'unknown'
export type BrainKind = 'private' | 'work'
export type TrustTag = 'owner_verified' | 'sor_authoritative' | 'repo_declared' | 'agent_inferred' | 'third_party_untrusted'
export type EdgeTrustTier = 'hard_structural' | 'owner_pinned' | 'soft_inferred' | 'candidate_weak'

export type WorkflowStateKind =
  | 'IDLE'
  | 'NORMAL_ACTIVE'
  | 'DEEP_FLOW'
  | 'STUCK_THRASHING'
  | 'CONTEXT_SWITCH_RESUMPTION'
  | 'IN_MEETING'
  | 'POST_MEETING_ACTION_WINDOW'

export type ReleaseBoundaryKind =
  | 'git_commit'
  | 'agent_completed'
  | 'window_focus_5s'
  | 'mic_released_15s'

export type AudienceScope =
  | `dm:${string}`
  | `group:${string}`
  | `repo:${string}`
  | `system:${string}`
  | 'local_private'

export interface RegisteredActor {
  personId: string
  canonicalName: string
  aliases?: readonly string[]
  handles?: readonly string[]
  email?: string
  pinyin?: string
  surname?: string
  team?: string
  vipWeight?: number
  isOwner?: boolean
}

export interface StreamRoster {
  streamId: string
  audienceScope: AudienceScope
  memberPersonIds: readonly string[]
  externalMemberIds?: readonly string[]
  sensitivity?: SensitivityLevel
  isPlayfulOrNoiseGroup?: boolean
}

// ============================================================================
// Southbound Port: Standardized 4 Perception Event Kinds
// ============================================================================

export interface ChatPerceptionEvent {
  kind: 'chat'
  accountId?: string
  grantVersion?: string
  eventId: string
  owner: string
  streamId: string
  audienceScope: AudienceScope
  senderId: string
  senderKind?: 'human' | 'bot'
  isSelf: boolean
  text: string
  timestampMs: number
  replyToEventId?: string | null
  threadRootId?: string | null
  forwardedFromEventId?: string | null
  mentions?: readonly string[]
  sensitivity?: SensitivityLevel
  projectHint?: string | null
  cardMeta?: {
    category?: import('../domain.ts').Category
    entityKey?: string
    terminalState?: 'open' | 'resolved' | 'recovered' | 'build_failed' | 'build_ok' | 'merged' | 'auto_approved' | 'expired_notice'
    actionableForOwner?: boolean
    isP0?: boolean
  }
}

export interface ArtifactPerceptionEvent {
  kind: 'artifact'
  eventId: string
  owner: string
  artifactKey: string
  artifactKind: 'pr' | 'git_branch' | 'commit' | 'doc' | 'ticket' | 'alert' | 'build' | 'calendar_meeting' | 'signal'
  title: string
  summary?: string
  authorId?: string | null
  collaboratorIds?: readonly string[]
  touchedPaths?: readonly string[]
  state: 'open' | 'updated' | 'merged' | 'closed' | 'build_failed' | 'build_ok' | 'alert_firing' | 'recovered'
  audienceScope: AudienceScope
  timestampMs: number
  explicitRefs?: readonly string[]
  projectHint?: string | null
  sensitivity?: SensitivityLevel
  attributes?: Readonly<Record<string, string | number | boolean>>
}

export interface MeetingPerceptionEvent {
  kind: 'meeting'
  eventId: string
  owner: string
  meetingId: string
  title: string
  speakerId: string
  isSelf: boolean
  text: string
  attendeeIds: readonly string[]
  audienceScope: AudienceScope
  timestampMs: number
  meetingEnded?: boolean
  sensitivity?: SensitivityLevel
}

export interface PresencePerceptionEvent {
  kind: 'presence'
  eventId?: string
  owner: string
  timestampMs: number
  frontApp: string
  windowTitle?: string | null
  activeUrl?: string | null
  repoPath?: string | null
  gitBranch?: string | null
  axErrorSnippet?: string | null
  idleSeconds: number
  micActive: boolean
  inMeeting?: boolean
  gitChanged?: boolean
  locked?: boolean
  inCalendarMeetingId?: string | null
  focusMode?: string | null
}

export type PerceptionEvent =
  | ChatPerceptionEvent
  | ArtifactPerceptionEvent
  | MeetingPerceptionEvent
  | PresencePerceptionEvent

// ============================================================================
// Core Situation Graph, Claims & Loops Domain Records
// ============================================================================

export type SituationLifecycle = 'emerging' | 'active' | 'blocked' | 'resolved' | 'collapsed'

export interface SituationRecord {
  situationId: string
  owner: string
  brain: BrainKind
  title: string
  lifecycle: SituationLifecycle
  synthesizedContext: string
  contextRevision: number
  primaryDriId: string | null
  bottleneckActorId: string | null
  maxSensitivity: SensitivityLevel
  projectKey: string | null
  firstSeenAt: number
  lastActivityAt: number
  resolvedAt: number | null
}

export interface EpisodeRecord {
  episodeId: string
  accountId?: string
  owner: string
  situationId: string | null
  sourceKind: 'im_subthread' | 'meeting_window' | 'workstream_rollup' | 'artifact_event'
  streamId: string
  audienceScope: AudienceScope
  sensitivity: SensitivityLevel
  startTs: number
  endTs: number
  participantIds: string[]
  eventRefs: string[]
  ackActors: Array<{ actorId: string; text: string; ts: number }>
  cleanDigest: string
  disentangleMode: 'hard_anchor' | 'centroid_fast' | 'llm_dla_sc'
}

export type ClaimPredicate =
  | 'owner_of'
  | 'primary_dri'
  | 'reviewer_for'
  | 'on_call_for'
  | 'member_of'
  | 'reports_to'
  | 'current_role'
  | 'depends_on'
  | 'deployed_at'
  | 'policy_sla'
  | 'deadline'
  | 'commitment'
  | 'preference'
  | 'comm_style'
  | 'decision'
  | 'invariant'
  | 'risk'
  | 'alias_of'
  | 'status_note'
  | `custom:${string}.${string}`

export type ClaimStatus = 'active' | 'contested' | 'superseded' | 'retracted' | 'expired'

export interface SituationClaimRecord {
  claimId: string
  owner: string
  brain: BrainKind
  situationId: string | null
  subjectId: string
  predicate: ClaimPredicate
  topicKey: string
  value: string
  cardinality: 'single' | 'multi'
  trustTag: TrustTag
  sensitivity: SensitivityLevel
  audienceScope: AudienceScope
  status: ClaimStatus
  supersedesId: string | null
  tValidFrom: number
  tValidTo: number | null
  tRecordedAt: number
  tExpiredAt: number | null
  sourceRef: string
  sourceQuote: string | null
  holderId: string | null
  confidence: number
  reinforcementCount: number
}

export type LoopState =
  | 'pending_me'
  | 'waiting_other'
  | 'peer_claimed'
  | 'answered_unverified'
  | 'done'
  | 'snoozed'
  | 'ignored'

export interface SituationLoopRecord {
  loopId: string
  entityKey?: string | null
  accountId?: string
  grantVersion?: string
  sensitivity?: SensitivityLevel
  owner: string
  situationId: string | null
  streamId: string
  audienceScope: AudienceScope
  dedupeKey: string
  state: LoopState
  direction: 'i_owe' | 'waiting_on'
  priority: 'P0' | 'P1' | 'P2' | 'P3'
  category: string
  title: string
  sourceQuote: string
  sourceRef: string
  counterpartyId: string | null
  claimedByPeerId: string | null
  resolution: string | null
  dueAt: number | null
  openedAt: number
  updatedAt: number
  closedAt: number | null
}

export type RelationKind =
  | 'BELONGS_TO'
  | 'REFERENCES'
  | 'BLOCKS'
  | 'CAUSED_BY'
  | 'CAUSED_BY_MEETING'
  | 'SUPERSEDES'
  | 'CONTRADICTS'
  | 'FULFILLS_LOOP'
  | 'SELF_HEALS'
  | 'PEER_CLAIMED'
  | 'DECISION_MAKER'
  | 'BOTTLENECK_OWNER'
  | 'SYNONYM_OF'
  | 'RELATED_CANDIDATE'

export interface SituationEdgeRecord {
  edgeId: string
  owner: string
  srcNode: string
  dstNode: string
  relationKind: RelationKind
  trustTier: EdgeTrustTier
  confidence: number
  rationale: string
  sourceEpisodeId: string | null
  sourceAudienceScope: AudienceScope
  sensitivity: SensitivityLevel
  tValidFrom: number
  tValidTo: number | null
  tCreatedAt: number
  tExpiredAt: number | null
}

// ============================================================================
// Northbound Port (To Agent): Pull Context + Push Proposals + Feedback
// ============================================================================

export type ProactiveLevel = 'L0_silent' | 'L1_ambient_badge' | 'L2_staged_draft' | 'L3_boundary_pill' | 'L4_interrupt'

export type ProactiveKind =
  | 'jit_context_surfacing'
  | 'cross_source_reconciliation'
  | 'contradiction_drift_alert'
  | 'bottleneck_stagnation_nudge'
  | 'urgent_obligation_interrupt'
  | 'stuck_thrashing_assist'

export interface ProactiveProposal {
  proposalId: string
  owner: string
  situationId: string | null
  kind: ProactiveKind
  level: ProactiveLevel
  title: string
  rationale: string
  suggestedDraft: string | null
  targetAudienceScope: AudienceScope | null
  evidenceRefs: string[]
  softEdgeTainted: boolean
  redlineFlags: string[]
  intrinsicMotivationScore: number
  netUtility: number
  workflowStateAtEmit: WorkflowStateKind
  status: 'active' | 'cancelled_oob' | 'accepted' | 'dismissed' | 'expired'
  createdAt: number
  cancelledReason?: string
}

export interface PullContextQuery {
  owner: string
  focusQuery?: string
  streamId?: string
  gitBranch?: string
  repoPath?: string
  artifactKey?: string
  asOfMs?: number
  validAtMs?: number
  caller: 'owner' | 'external_draft'
  targetAudienceMembers?: readonly string[]
  targetAudienceScope?: AudienceScope
  hasExternalTenantMembers?: boolean
  tokenBudget?: number
}

export interface AgentSituationContext {
  nonce: string
  caller: 'owner' | 'external_draft'
  workflowState: WorkflowStateKind
  matchedSituations: SituationRecord[]
  activeClaims: SituationClaimRecord[]
  conflicts: Array<{
    situationId: string | null
    subjectId: string
    predicate: string
    topicKey: string
    claims: SituationClaimRecord[]
    crossChannelDrift: boolean
  }>
  openLoops: SituationLoopRecord[]
  relatedArtifacts: Array<{
    artifactKey: string
    artifactKind: string
    title: string
    state: string
    trustTier: EdgeTrustTier
    confidence: number
    rationale: string
  }>
  strippedByAudienceTaint: Array<{
    ref: string
    sourceAudienceScope: AudienceScope
    reason: string
  }>
  redlineWarnings: string[]
  fencedPromptBlock: string
  estimatedTokens: number
  latencyMs: number
}

export type FeedbackSignal =
  | {
      kind: 'proposal_accepted' | 'proposal_edited' | 'proposal_fast_dismissed' | 'proposal_unattended_expired'
      owner: string
      proposalId: string
      dwellMs?: number
      editDistanceRatio?: number
      timestampMs?: number
    }
  | {
      kind: 'unlink_edge' | 'pin_edge'
      owner: string
      nodeA: string
      nodeB: string
      timestampMs?: number
    }
  | {
      kind: 'retract_claim'
      owner: string
      claimId: string
      blockDays?: number
      timestampMs?: number
    }

// ============================================================================
// Pluggable Model Port (Tier B 10% Semantic Gray-Zone)
// ============================================================================

export interface StructuredModelRequest<T> {
  purpose: 'disentangle_dla_sc' | 'artifact_judge' | 'situation_synthesis'
  systemPrompt: string
  userPrompt: string
  schemaName: string
  jsonSchema: Record<string, unknown>
  parse: (rawJson: unknown) => T
  sensitivity?: SensitivityLevel
}

export interface StructuredModelPort {
  readonly providerName: string
  readonly isLiveModel: boolean
  generateStructured<T>(req: StructuredModelRequest<T>): Promise<T>
}
