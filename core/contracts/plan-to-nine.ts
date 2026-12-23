/**
 * Stage-0 Shared TypeScript Contracts for `13-plan-to-nine.md` (Stages 0–4 + Architectural Upgrades).
 *
 * Pure types module: zero runtime side effects, zero runtime imports, erasable-syntax clean (<600 lines).
 * All parallel tracks build against these seven contracts and ports:
 *   1. Unified Inbox & Trust-Domain-Isolated Worker Pool (`InboxEntry`, `InboxPort`)
 *   2. Declarative & MCP Sources (`SourceDeclaration`, `McpSourceMapping`)
 *   3. Unified Matter Ledger & Clue Relations (`MatterRecord`, `MatterLedgerPort`)
 *   4. Typed Rubric Judgment & Clean-Context Reviewer (`TypedDecisionSpec`, `IndependentReviewerPort`)
 *   5. Chief Default MCP Toolset & Dual-Native Warm Sessions (`ChiefToolsetContract`, `WarmAgentSessionPort`)
 *   6. Directory Apps (`supamec.app.v2`) & Per-App Child Process Host (`DirectoryAppManifest`, `AppHostRpcContract`)
 *   7. Decision Audit Log & Autonomy Calibration (`DecisionAuditEntry`, `DecisionLogPort`)
 */

import type { Ref } from '../domain.ts'
import type { AgentSessionLevel, AutonomyLevel } from '../policy/autonomy.ts'
import type { RuntimeSensitivity, SandboxTier, WorkspaceMode, WorkspacePermission } from '../runtime/types.ts'

export type { AgentSessionLevel, AutonomyLevel, Ref, RuntimeSensitivity, SandboxTier, WorkspaceMode, WorkspacePermission }

// ============================================================================
// 1. Unified Deduplicated Inbox & Trust-Domain-Isolated Worker Pool (B1–B4, B7)
// ============================================================================

export type InboxEntryKind = 'chat_change' | 'observation_v1' | 'poll_item' | 'webhook' | 'timer_due' | 'app_event'
export type SourceItemLifecycleStatus = 'new' | 'progress' | 'progressed' | 'resolved'
export type InboxTimerKind = 'follow_up' | 'periodic' | 'reminder' | 'proactive_opening' | 'subscription_renewal'
export type InboxEntryStatus = 'queued' | 'leased' | 'merged_next_window' | 'processed' | 'skipped_silent' | 'failed'

/**
 * Isolation boundary for concurrent background inference: untrusted sources/apps never share
 * an LLM prompt batch across domains, while all SQLite commits serialize through a single writer.
 */
export interface TrustDomain {
  readonly domainId: string
  readonly trusted: boolean
  readonly localOnly: boolean
  readonly sensitivity: RuntimeSensitivity
  readonly sourceId?: string
  readonly appId?: string
}

export type InboxPayload =
  | {
      readonly kind: 'chat_change'
      readonly streamRef: Ref | string
      readonly messageRef?: Ref | string
      readonly authorRef: Ref | string
      readonly conversationKind: 'dm' | 'group' | 'topic' | 'agent'
      readonly changeKind: 'message.created' | 'message.edited' | 'message.recalled' | 'reaction.added' | 'read.updated'
      readonly isSelf: boolean
      readonly mentionsOrRepliesToOwner: boolean
      readonly plainExcerpt?: string
      readonly rawRef?: string
    }
  | {
      readonly kind: 'observation_v1'
      readonly itemId: string
      readonly status: SourceItemLifecycleStatus
      readonly entityRef: Ref | string
      readonly title: string
      readonly summary?: string
      readonly fields: Readonly<Record<string, unknown>>
    }
  | {
      readonly kind: 'poll_item'
      readonly itemId: string
      readonly status: SourceItemLifecycleStatus
      readonly ref: Ref | string
      readonly title: string
      readonly body?: string
      readonly cursor?: string
      readonly attributes?: Readonly<Record<string, unknown>>
    }
  | {
      readonly kind: 'webhook'
      readonly deliveryId: string
      readonly eventType: string
      readonly signatureVerified: boolean
      readonly itemId?: string
      readonly status?: SourceItemLifecycleStatus
      readonly ref?: Ref | string
      readonly body: unknown
    }
  | {
      readonly kind: 'timer_due'
      readonly timerId: string
      readonly timerKind: InboxTimerKind
      readonly matterId?: string
      readonly scheduledForMs: number
      readonly firedAtMs: number
      /** Non-zero after Mac sleep catch-up (B7): periodic runs once; follow-up carries `delayedByMs`. */
      readonly delayedByMs: number
      readonly coalescedMissCount: number
      readonly instructions?: string
    }
  | {
      readonly kind: 'app_event'
      readonly appId: string
      readonly eventName: string
      readonly summary: string
      readonly status?: SourceItemLifecycleStatus
      readonly ref?: string
      readonly stateDelta?: Readonly<Record<string, unknown>>
    }

export interface InboxEntry {
  readonly inboxId: string
  readonly owner: string
  readonly sourceId: string
  /** Source-native item/event ID; deduplicated on `(owner, sourceId, externalId, revision)`. */
  readonly externalId: string
  readonly revision: string
  readonly kind: InboxEntryKind
  readonly sessionId?: string
  readonly streamRef?: Ref | string
  readonly matterId?: string
  readonly trustDomain: TrustDomain
  readonly batchWindowKey: string
  readonly occurredAtMs: number
  readonly receivedAtMs: number
  readonly status: InboxEntryStatus
  readonly attemptCount: number
  readonly payload: InboxPayload
  readonly lastError?: string
}

export interface InboxEnqueueInput {
  readonly owner: string
  readonly sourceId: string
  readonly externalId: string
  readonly revision?: string
  readonly sessionId?: string
  readonly streamRef?: Ref | string
  readonly matterId?: string
  readonly trustDomain: TrustDomain
  readonly batchWindowKey?: string
  readonly occurredAtMs: number
  readonly receivedAtMs?: number
  readonly payload: InboxPayload
}

export interface InboxEnqueueResult {
  readonly entry: InboxEntry
  readonly deduplicated: boolean
}

export interface InboxBatchLease {
  readonly leaseId: string
  readonly owner: string
  readonly trustDomain: TrustDomain
  readonly batchWindowKey: string
  readonly entries: readonly InboxEntry[]
  readonly leasedAtMs: number
  readonly expiresAtMs: number
}

export interface InboxWorkerPoolPolicy {
  readonly singleSqliteWriter: true
  readonly maxConcurrentTrustDomains: number
  readonly coalesceWindowMs: number
  readonly leaseTtlMs: number
}

export interface InboxBatchCommitInput {
  readonly leaseId: string
  readonly processedEntryIds: readonly string[]
  readonly silentEntryIds?: readonly string[]
  readonly mergeToNextWindowIds?: readonly string[]
  readonly failedEntries?: readonly { readonly inboxId: string; readonly error: string }[]
  readonly completedAtMs: number
}

export interface InboxPort {
  readonly policy: InboxWorkerPoolPolicy
  enqueue(input: InboxEnqueueInput): InboxEnqueueResult
  enqueueBatch(inputs: readonly InboxEnqueueInput[]): readonly InboxEnqueueResult[]
  leaseNextDomainBatch(options: {
    readonly owner: string
    readonly nowMs: number
    readonly excludeDomainIds?: readonly string[]
    readonly maxEntries?: number
  }): InboxBatchLease | null
  commitBatch(input: InboxBatchCommitInput): void
  inspectBacklog(owner: string): {
    readonly queuedCount: number
    readonly leasedCount: number
    readonly activeDomainIds: readonly string[]
    readonly oldestQueuedAtMs: number | null
  }
}

export interface OutboxSchedulePolicy {
  readonly throttleWindowMs: number
  readonly maxInterruptsPerDay: number
  readonly quietHours?: { readonly startMinuteOfDay: number; readonly endMinuteOfDay: number; readonly timeZone: string }
  readonly replayDeferredAlertsOnUnlock: boolean
}

// ============================================================================
// 2. Source Declaration & MCP-Server-as-Source Mapping (F1–F8, B6)
// ============================================================================

export interface SourceOAuth2PkceMetadata {
  readonly authorizationEndpoint: string
  readonly tokenEndpoint: string
  readonly revocationEndpoint?: string
  readonly scopes: readonly string[]
  readonly clientId?: string
  readonly codeChallengeMethod: 'S256'
  readonly redirectMode: 'loopback' | 'custom_scheme'
  readonly extraAuthParams?: Readonly<Record<string, string>>
}

export type SourceConfigFieldKind = 'text' | 'secret' | 'url' | 'number' | 'boolean' | 'select' | 'file_path' | 'oauth2_pkce'

export interface SourceConfigField {
  readonly key: string
  readonly label: string
  readonly description?: string
  readonly kind: SourceConfigFieldKind
  readonly required: boolean
  /** Stored strictly in `SecretVault`; never exposed to Agent context (F1, F2). */
  readonly secret: boolean
  readonly placeholder?: string
  readonly pattern?: string
  readonly defaultValue?: string | number | boolean
  readonly options?: readonly { readonly value: string; readonly label: string }[]
  readonly oauth2?: SourceOAuth2PkceMetadata
}

export interface SourceItemAttributeSchema {
  readonly type: 'string' | 'number' | 'boolean' | 'timestamp' | 'string_array' | 'json'
  readonly description?: string
  readonly optional?: boolean
}

export interface SourceItemSchema {
  readonly idField: string
  readonly statusField: string
  readonly refField: string
  readonly titleField?: string
  readonly bodyField?: string
  readonly occurredAtField?: string
  readonly sessionKeyField?: string
  readonly counterpartField?: string
  readonly crossRefsField?: string
  readonly attributes?: Readonly<Record<string, SourceItemAttributeSchema>>
}

export interface SourceRiskManifest {
  readonly level: 'low' | 'medium' | 'high'
  readonly readOnly: boolean
  readonly allowedDomains: readonly string[]
  readonly identityMode: 'owner' | 'bot' | 'api_key' | 'oauth_user' | 'anonymous'
  readonly note: string
}

export type SourceTransportKind = 'builtin_connector' | 'mcp_readonly_tool' | 'http_poll' | 'webhook' | 'local_file' | 'cron_synthetic'

export interface SourceSessionProjectionSpec {
  readonly unit: 'per-counterpart-per-source' | 'per-stream' | 'per-connection' | 'singleton'
  readonly surface: 'builtin:conversation' | 'builtin:feed' | 'builtin:review' | 'builtin:table' | 'builtin:board'
  readonly supportsOutboundReply: boolean
  readonly supportedActions: readonly string[]
}

export interface InitialHistoryScanBudget {
  readonly maxLookbackDays: number
  readonly maxItems: number
  readonly estimatedEventQuotaCost: number
  readonly requiresExplicitOwnerConsent: boolean
}

export interface SourceDeclaration {
  readonly id: string
  readonly platform: string
  readonly name: string
  readonly version: string
  readonly origin: 'builtin' | 'mcp' | 'generic' | 'app'
  readonly transport: SourceTransportKind
  readonly configFields: readonly SourceConfigField[]
  readonly itemSchema: SourceItemSchema
  readonly risk: SourceRiskManifest
  /** Defaults to `false` for 3rd-party/MCP sources, capping downstream automatic actions at `'ask'` (F6). */
  readonly trusted: boolean
  /** Per-source local-only privacy switch replacing blanket platform hardcoding (F7). */
  readonly localOnly: boolean
  readonly pollIntervalMs?: number
  readonly sessionProjection?: SourceSessionProjectionSpec
  readonly initialHistoryBudget?: InitialHistoryScanBudget
}

export interface McpFieldSelector {
  readonly path: string
  readonly fallback?: string | number | boolean
}

export interface McpStatusSelector {
  readonly path: string
  readonly statusMap: Readonly<Record<string, SourceItemLifecycleStatus>>
  readonly defaultStatus: SourceItemLifecycleStatus
}

export type McpServerEndpointSpec =
  | {
      readonly kind: 'stdio'
      readonly command: string
      readonly args: readonly string[]
      readonly secretEnvVaultKeys?: Readonly<Record<string, string>>
      readonly sandbox?: 'seatbelt' | 'srt'
    }
  | {
      readonly kind: 'streamable_http' | 'sse'
      readonly url: string
      readonly secretHeaderVaultKeys?: Readonly<Record<string, string>>
      readonly oauthVaultKey?: string
    }

export interface McpSourceSampleVerification {
  readonly verifiedAtMs: number
  readonly sampleItemCount: number
  readonly sampleItemIds: readonly string[]
  readonly schemaValid: boolean
  readonly failureReason?: string
}

export interface McpSourceMapping {
  readonly sourceId: string
  readonly serverId: string
  readonly endpoint: McpServerEndpointSpec
  readonly toolName: string
  /** Invariant (F2): only read-only MCP tools may be polled as sources. */
  readonly readOnlyToolVerified: boolean
  readonly staticArguments: Readonly<Record<string, unknown>>
  readonly cursorBinding?: { readonly cursorArgumentName: string; readonly nextCursorResponsePath: string }
  readonly itemsArrayPath: string
  readonly itemMapping: {
    readonly id: McpFieldSelector
    readonly status: McpStatusSelector
    readonly ref: McpFieldSelector
    readonly title?: McpFieldSelector
    readonly body?: McpFieldSelector
    readonly occurredAt?: McpFieldSelector
    readonly sessionKey?: McpFieldSelector
    readonly counterpart?: McpFieldSelector
    readonly crossRefs?: McpFieldSelector
  }
  readonly sampleVerification?: McpSourceSampleVerification
}

export interface NormalizedSourceItem {
  readonly sourceId: string
  readonly id: string
  readonly status: SourceItemLifecycleStatus
  readonly ref: Ref | string
  readonly title: string
  readonly body?: string
  readonly occurredAtMs: number
  readonly sessionKey?: string
  readonly counterpartRef?: Ref | string
  readonly crossRefs?: readonly string[]
  readonly attributes: Readonly<Record<string, unknown>>
}

// ============================================================================
// 3. Unified Matter Ledger & Clue Relations (C1–C8, E7, F5, G1)
// ============================================================================

export type MatterStatus = 'pending_owner' | 'waiting_other' | 'in_progress' | 'snoozed' | 'resolved' | 'cancelled' | 'ignored'
export type MatterResolutionReason = 'completed' | 'answered' | 'source_resolved' | 'owner_dismissed' | 'merged' | 'superseded' | 'rule_ignored'
export type MatterRelationKind = 'wait' | 'order' | 'conflict'

export interface MatterBoundTimer {
  readonly timerId: string
  readonly owner: string
  readonly matterId: string
  readonly kind: InboxTimerKind
  readonly dueAtMs: number
  readonly repeatIntervalMs?: number
  readonly note?: string
  readonly status: 'scheduled' | 'fired' | 'cancelled_with_matter'
  readonly createdAtMs: number
}

export interface MatterEvidence {
  readonly sourceId: string
  readonly sessionId?: string
  readonly ref: Ref | string
  readonly inboxId?: string
  readonly excerpt?: string
  readonly observedAtMs: number
}

export interface MatterRescheduleMarker {
  readonly detectedAtMs: number
  readonly previousDueAtMs: number | null
  readonly updatedDueAtMs: number | null
  readonly evidenceRef: Ref | string
  readonly confirmedByOwner: boolean
}

export interface MatterRelationEdge {
  readonly fromMatterId: string
  readonly toMatterId: string
  readonly kind: MatterRelationKind
  readonly origin: 'agent' | 'owner' | 'reply'
  readonly reasonQuote?: string
  readonly enforcedOnOutbound: boolean
  readonly updatedAtMs: number
}

export interface MatterRecord {
  readonly matterId: string
  readonly owner: string
  readonly title: string
  readonly summary: string
  readonly status: MatterStatus
  readonly urgency: 'low' | 'normal' | 'high'
  readonly category: 'work' | 'life'
  readonly primarySessionId?: string
  readonly sessionIds: readonly string[]
  readonly sourceIds: readonly string[]
  readonly counterpartRefs: readonly (Ref | string)[]
  readonly entityRefs: readonly (Ref | string)[]
  readonly clueFrameId: string | null
  /** Drag-out records "not in this clue frame" (preserved across frame merges), never "never group" (C4, C7). */
  readonly excludedClueFrameIds: readonly string[]
  /** Delegating a card turns it into a Dynamic Harness task inheriting `wait`/`order` lines (G1). */
  readonly linkedHarnessTaskId?: string
  readonly dueAtMs: number | null
  readonly snoozedUntilMs: number | null
  readonly reschedule?: MatterRescheduleMarker
  readonly activeTimerIds: readonly string[]
  readonly evidence: readonly MatterEvidence[]
  readonly touchedByUntrustedSource: boolean
  readonly createdAtMs: number
  readonly updatedAtMs: number
  readonly resolvedAtMs: number | null
  readonly resolutionReason?: MatterResolutionReason
}

export interface MatterReadinessView {
  readonly matterId: string
  readonly canStart: boolean
  readonly waitingOnMatterIds: readonly string[]
  readonly predecessorOrderMatterIds: readonly string[]
  readonly conflictMatterIds: readonly string[]
  readonly pausedBecause?: string
}

export interface MatterSourceTransitionInput {
  readonly owner: string
  readonly sourceId: string
  readonly trustedSource: boolean
  readonly sessionId?: string
  readonly item: NormalizedSourceItem
  readonly inboxId?: string
  readonly matchedMatterId?: string
  readonly clueFrameId?: string | null
  readonly urgency?: 'low' | 'normal' | 'high'
  readonly category?: 'work' | 'life'
  readonly dueAtMs?: number | null
  readonly nowMs: number
}

export interface MatterLedgerPort {
  getMatter(owner: string, matterId: string): MatterRecord | null
  listMatters(
    owner: string,
    filter?: { readonly statuses?: readonly MatterStatus[]; readonly sessionId?: string; readonly clueFrameId?: string; readonly includeResolvedSinceMs?: number },
  ): readonly MatterRecord[]
  applySourceItem(input: MatterSourceTransitionInput): {
    readonly matter: MatterRecord
    readonly effect: 'opened' | 'updated' | 'resolved' | 'noop'
    readonly cancelledTimerIds: readonly string[]
  }
  bindTimer(input: Omit<MatterBoundTimer, 'status'>): MatterBoundTimer
  listBoundTimers(owner: string, matterId: string): readonly MatterBoundTimer[]
  /** Atomically closes a matter and cancels every bound timer, reminder, follow-up, and pending draft (C1, E7). */
  resolveMatter(input: {
    readonly owner: string
    readonly matterId: string
    readonly status?: 'resolved' | 'cancelled' | 'ignored'
    readonly reason: MatterResolutionReason
    readonly evidence?: MatterEvidence
    readonly nowMs: number
  }): { readonly matter: MatterRecord; readonly cancelledTimerIds: readonly string[] }
  evaluateReadiness(owner: string, matterId: string): MatterReadinessView
  upsertRelation(owner: string, edge: MatterRelationEdge): void
  removeRelation(input: { readonly owner: string; readonly fromMatterId: string; readonly toMatterId: string; readonly kind: MatterRelationKind; readonly actor: 'owner' | 'agent'; readonly nowMs: number }): void
  listRelations(owner: string, filter?: { readonly clueFrameId?: string; readonly matterId?: string }): readonly MatterRelationEdge[]
  assignClueFrame(input: { readonly owner: string; readonly matterId: string; readonly clueFrameId: string; readonly actor: 'owner' | 'agent'; readonly nowMs: number }): MatterRecord
  detachFromClueFrame(input: { readonly owner: string; readonly matterId: string; readonly clueFrameId: string; readonly nowMs: number }): MatterRecord
  mergeClueFrames(input: { readonly owner: string; readonly fromFrameId: string; readonly intoFrameId: string; readonly actor: 'owner' | 'agent'; readonly nowMs: number }): {
    readonly movedMatterIds: readonly string[]
    readonly preservedExclusions: number
  }
  confirmReschedule(owner: string, matterId: string, nowMs: number): MatterRecord | null
  linkHarnessTask(input: { readonly owner: string; readonly matterId: string; readonly harnessTaskId: string; readonly nowMs: number }): MatterRecord
}

// ============================================================================
// 4. Typed Rubric Decision & Clean-Context Independent Reviewer (D1–D5, E2)
// ============================================================================

export interface DecisionEvidenceItem {
  readonly itemId: string
  readonly sourceRef: Ref | string
  readonly text: string
  readonly trusted: boolean
}

export interface EvidenceQuoteCitation {
  readonly itemId: string
  readonly quote: string
}

export interface OwnerPlaintextRule {
  readonly ruleId: string
  readonly text: string
  readonly scope: 'global' | 'session' | 'source'
  readonly targetId?: string
}

export type TypedRubricQuestion =
  | { readonly kind: 'boolean'; readonly instructions?: string; readonly criteria: { readonly yes: string; readonly no: string }; readonly requireEvidenceQuote: 'when_yes' | 'when_no' | 'always' }
  | { readonly kind: 'choice'; readonly instructions?: string; readonly options: Readonly<Record<string, string>>; readonly quoteRequiredForChoices: readonly string[] }
  | { readonly kind: 'proposed_datetime'; readonly instructions?: string; readonly referenceNowIso: string; readonly timeZone: string }

export type TypedDecisionPurpose =
  | 'wake_filter'
  | 'matter_lifecycle'
  | 'same_matter_recall'
  | 'clue_relation'
  | 'outbound_risk'
  | 'interrupt_vs_briefing'
  | 'deadline_proposal'
  | 'shadow_draft_match'
  | 'alert_feedback'

export interface TypedDecisionSpec<QKey extends string = string> {
  readonly specId: string
  readonly purpose: TypedDecisionPurpose
  readonly rubricVersion: string
  readonly items: readonly DecisionEvidenceItem[]
  readonly questions: Readonly<Record<QKey, TypedRubricQuestion>>
  readonly ownerRules?: readonly OwnerPlaintextRule[]
}

export type TypedDecisionAnswer =
  | { readonly kind: 'boolean'; readonly value: boolean; readonly probabilityYes: number | null; readonly citations: readonly EvidenceQuoteCitation[] }
  | { readonly kind: 'choice'; readonly choice: string; readonly probabilities: Readonly<Record<string, number>> | null; readonly citations: readonly EvidenceQuoteCitation[] }
  | { readonly kind: 'proposed_datetime'; readonly proposedIso: string | null; readonly hostValidatedMs: number | null; readonly citations: readonly EvidenceQuoteCitation[] }

export interface TypedDecisionResult<QKey extends string = string> {
  readonly specId: string
  readonly rubricVersion: string
  readonly answersByItem: Readonly<Record<string, Readonly<Record<QKey, TypedDecisionAnswer>>>>
  readonly modelId: string
  readonly latencyMs: number
}

export interface ScopedAutoAuthorityFact {
  readonly factId: string
  readonly scope: 'current_session' | 'matter_clue_frame' | 'about_owner' | 'shared_with_counterpart' | 'agent_consolidated' | 'host_hard_fact'
  readonly content: string
  readonly revision: string
}

export interface OutboundHardFacts {
  readonly priorSentCountToCounterpart: number
  readonly audienceSize: number
  readonly hasExternalParticipants: boolean
  readonly structuredMoneyAmount?: { readonly currency: string; readonly amount: number }
  readonly touchedUntrustedSource: boolean
  readonly requestedAutoLevel: 'auto_undo' | 'silent_auto'
}

export type AutoReviewRedline =
  | 'money_or_financial_order'
  | 'new_commitment_or_promise'
  | 'sensitive_or_unshared_fact'
  | 'first_contact'
  | 'untrusted_source_influence'
  | 'ungrounded_claim'
  | 'missing_rule_or_fact_citation'

export interface IndependentReviewRequest {
  readonly reviewId: string
  readonly owner: string
  readonly sessionId: string
  readonly matterId?: string
  readonly actionKind: string
  readonly candidateDraftText: string
  readonly drafterContextId: string
  readonly hardFacts: OutboundHardFacts
  readonly scopedFacts: readonly ScopedAutoAuthorityFact[]
  readonly ownerRules: readonly OwnerPlaintextRule[]
  readonly recentConversationEvidence: readonly DecisionEvidenceItem[]
}

export interface IndependentReviewVerdict {
  readonly reviewId: string
  readonly approved: boolean
  readonly effectiveLevel: 'auto_undo' | 'silent_auto' | 'ask'
  readonly redlines: readonly AutoReviewRedline[]
  readonly citedRuleIds: readonly string[]
  readonly citedFactIds: readonly string[]
  readonly citations: readonly EvidenceQuoteCitation[]
  readonly explanation: string
  readonly reviewerModelId: string
  readonly isolatedCleanContext: true
  readonly reviewedAtMs: number
}

export interface IndependentReviewerPort {
  reviewBeforeAutoSend(request: IndependentReviewRequest): Promise<IndependentReviewVerdict>
}

export interface RubricEvalBenchmarkSummary {
  readonly suiteId: string
  readonly rubricVersion: string
  readonly runsPerCase: 5
  readonly totalCases: number
  readonly fiveOfFivePassedCases: number
  readonly mustAskRecall: number
  readonly falsePositiveAskRate: number
  readonly meetsReleaseBar: boolean
}

// ============================================================================
// 5. Chief Toolset Contract & Dual-Native Warm Agent Sessions (A1–A5, G1–G4)
// ============================================================================

export type ChiefToolCategory =
  | 'draft'
  | 'matter'
  | 'clue_canvas'
  | 'archive_search'
  | 'memory'
  | 'delegate'
  | 'author_assistant'
  | 'author_app'
  | 'author_source'
  | 'app_action'

export interface DecoupledAgentAuthority {
  readonly workspacePermission: WorkspacePermission
  readonly canDelegate: boolean
  readonly maxDelegatedWorkspacePermission: WorkspacePermission
  readonly sandboxTier: SandboxTier
  readonly maxSensitivity: RuntimeSensitivity
}

export interface ChiefSurfaceFocus {
  readonly kind: 'session' | 'app' | 'clue_frame'
  readonly targetId: string
  readonly title: string
  readonly activeTabId?: string
  readonly editAppRequested?: boolean
  readonly stateSummary?: string
}

export interface FixedTurnContextEnvelope {
  readonly aboutOwnerMarkdown: string
  readonly counterpartMarkdown: string | null
  readonly mattersAndClues: readonly {
    readonly matterId: string
    readonly title: string
    readonly status: MatterStatus
    readonly clueFrameId: string | null
    readonly readiness: MatterReadinessView
  }[]
  readonly recentMessages: readonly {
    readonly ref: Ref | string
    readonly authorLabel: string
    readonly isOwner: boolean
    readonly occurredAtIso: string
    readonly text: string
  }[]
  readonly chiefFocus?: ChiefSurfaceFocus
}

export interface ChiefMcpToolSpec {
  readonly name: string
  readonly category: ChiefToolCategory
  readonly description: string
  readonly readOnly: boolean
  readonly requiresCanDelegate?: boolean
  readonly appBinding?: { readonly appId: string; readonly actionId: string }
  readonly inputJsonSchema: Readonly<Record<string, unknown>>
}

export interface ChiefToolsetContract {
  readonly mcpMountName: 'supamec-core'
  readonly chiefAuthority: DecoupledAgentAuthority
  listDefaultTools(owner: string, options?: { readonly includeAppActions?: boolean }): readonly ChiefMcpToolSpec[]
  buildFixedTurnContext(
    owner: string,
    options: { readonly sessionId?: string; readonly counterpartRef?: Ref | string; readonly chiefFocus?: ChiefSurfaceFocus },
  ): Promise<FixedTurnContextEnvelope>
  executeTool(input: {
    readonly owner: string
    readonly callerSessionId: string
    readonly callerAuthority: DecoupledAgentAuthority
    readonly toolName: string
    readonly arguments: Readonly<Record<string, unknown>>
    readonly signal?: AbortSignal
  }): Promise<{ readonly ok: boolean; readonly result?: unknown; readonly verifiedEvidenceRefs: readonly string[]; readonly error?: string }>
}

export type DualNativeExecutionLane = 'warm_acp_cli' | 'fast_cached_wire_rpc'
export type WarmSessionRole = 'chief' | 'inbox_worker' | 'independent_reviewer' | 'delegated_assistant' | 'app_sdk_agent'

export type WarmAgentStreamEvent =
  | { readonly type: 'heartbeat'; readonly warmSessionId: string; readonly elapsedMs: number }
  | { readonly type: 'text_delta' | 'reasoning_delta'; readonly warmSessionId: string; readonly delta: string }
  | { readonly type: 'tool_start'; readonly warmSessionId: string; readonly callId: string; readonly toolName: string; readonly inputPreview: string }
  | { readonly type: 'tool_end'; readonly warmSessionId: string; readonly callId: string; readonly toolName: string; readonly ok: boolean; readonly durationMs: number }
  | { readonly type: 'self_check_retry'; readonly warmSessionId: string; readonly attempt: number; readonly missingEvidenceReason: string }

export interface WarmAgentSessionDescriptor {
  readonly warmSessionId: string
  readonly owner: string
  readonly role: WarmSessionRole
  readonly lane: DualNativeExecutionLane
  readonly runtimeId: string
  readonly nativeSessionId: string | null
  readonly trustDomainId: string
  readonly state: 'starting' | 'warm_idle' | 'busy' | 'recovering' | 'terminated'
  readonly authority: DecoupledAgentAuthority
  readonly worktreePath?: string
  readonly createdAtMs: number
  readonly lastTurnAtMs: number | null
}

export interface WarmAgentTurnResult {
  readonly warmSessionId: string
  readonly text: string
  readonly stopReason: 'completed' | 'aborted' | 'timeout' | 'budget_exceeded' | 'error'
  readonly threadPreserved: true
  readonly verifiedEvidenceRefs: readonly string[]
  readonly usage: { readonly inputTokens: number; readonly cachedInputTokens: number; readonly outputTokens: number; readonly totalTokens: number; readonly estimatedCostUsd?: number }
  readonly latencyToFirstTokenMs?: number
  readonly errorMessage?: string
}

export interface WarmAgentSessionPort {
  ensureWarmSession(input: {
    readonly owner: string
    readonly role: WarmSessionRole
    readonly lane: DualNativeExecutionLane
    readonly runtimeId?: string
    readonly trustDomain?: TrustDomain
    readonly authority: DecoupledAgentAuthority
    readonly worktreePath?: string
    readonly mountCoreMcpTools?: boolean
  }): Promise<WarmAgentSessionDescriptor>
  executeTurn(input: {
    readonly warmSessionId: string
    readonly prompt: string
    readonly fixedContext?: FixedTurnContextEnvelope
    readonly enforceSelfCheckAndEvidence?: boolean
    readonly onStreamEvent?: (event: WarmAgentStreamEvent) => void | Promise<void>
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
  }): Promise<WarmAgentTurnResult>
  executeStructuredDecision<QKey extends string>(input: {
    readonly owner: string
    readonly spec: TypedDecisionSpec<QKey>
    readonly trustDomain?: TrustDomain
    readonly isolatedCleanContext?: boolean
    readonly timeoutMs?: number
  }): Promise<TypedDecisionResult<QKey>>
  listWarmSessions(owner: string): readonly WarmAgentSessionDescriptor[]
  recycleWarmSession(warmSessionId: string, reason: string): Promise<void>
}

// ============================================================================
// 6. Directory Apps (`supamec.app.v2`) & Per-App Process Host RPC (H1–H10, H12)
// ============================================================================

export type AppChiefToolName<AppId extends string = string, ActionId extends string = string> =
  | `app.${AppId}.${ActionId}`
  | `app_${AppId}_${ActionId}`

export interface AppTabManifest {
  readonly id: string
  readonly title: string
  readonly entryPath: string
  readonly icon?: string
  readonly default?: boolean
}

export interface AppPermissionManifest {
  readonly egressDomains: readonly string[]
  readonly sourceIdsReadOnly: readonly string[]
  readonly accountBindings: readonly string[]
  readonly scopedFilesystemPaths: readonly string[]
  readonly agent: { readonly enabled: boolean; readonly maxTokensPerHour?: number; readonly maxCostUsdPerDay?: number }
  readonly notifications: boolean
}

export interface AppMonetaryGuard {
  readonly risk: 'normal' | 'money' | 'paper_trade'
  readonly involvesMoney: boolean
  readonly tradingMode: 'none' | 'paper_simulation' | 'live_ask_every_time'
  readonly currency?: string
  readonly maxAmountPerAction?: number
  readonly maxDailyAmount?: number
}

export interface AppActionManifest {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly kind: 'read' | 'local_state' | 'outbound_send' | 'external_write' | 'financial_order'
  readonly defaultAutonomy: AutonomyLevel
  readonly monetary: AppMonetaryGuard
  readonly inputJsonSchema: Readonly<Record<string, unknown>>
  readonly exposeToChief: boolean
}

export interface AppSourceManifest {
  readonly id: string
  readonly declaration: SourceDeclaration
  readonly exportName?: string
}

export interface DirectoryAppManifest {
  readonly protocol: 'supamec.app.v2'
  readonly id: string
  readonly name: string
  readonly version: string
  readonly author: string
  readonly description: string
  readonly provenance: 'owner_authored' | 'signed_package' | 'builtin_sample'
  readonly zeroNpmInstall: true
  readonly tabs: readonly AppTabManifest[]
  readonly workerEntryPath?: string
  readonly sources: readonly AppSourceManifest[]
  readonly actions: readonly AppActionManifest[]
  readonly permissions: AppPermissionManifest
  readonly packageSignature?: { readonly snapshotSha256: string; readonly signatureBase64?: string; readonly publicKeyId?: string }
}

export type AppProcessState = 'idle_stopped' | 'spawning' | 'running' | 'crash_backoff' | 'disabled_repeated_crash'

export interface AppPublishAuditReport {
  readonly passed: boolean
  readonly embeddedSecretFindings: readonly string[]
  readonly undeclaredEgressFindings: readonly string[]
  readonly undeclaredPermissionFindings: readonly string[]
}

export interface AppDataSseFrame {
  readonly appId: string
  readonly topic: string
  readonly seq: number
  readonly payload: unknown
  readonly pushedAtMs: number
}

export type AppChildIpcMessage =
  | { readonly type: 'data.subscribe'; readonly requestId: string; readonly topic: string; readonly params?: unknown }
  | { readonly type: 'data.push'; readonly topic: string; readonly payload: unknown; readonly emitToCoreInbox?: { readonly eventName: string; readonly summary: string; readonly status?: SourceItemLifecycleStatus } }
  | { readonly type: 'storage.op'; readonly requestId: string; readonly op: 'get' | 'set' | 'delete' | 'list'; readonly key?: string; readonly prefix?: string; readonly value?: unknown }
  | { readonly type: 'actions.invoke'; readonly requestId: string; readonly actionId: string; readonly caller: 'ui' | 'worker' | 'chief'; readonly args: Readonly<Record<string, unknown>>; readonly structuredAmount?: { readonly currency: string; readonly amount: number } }
  | { readonly type: 'agent.invoke'; readonly requestId: string; readonly mode: 'ask' | 'decide'; readonly prompt?: string; readonly rubric?: TypedDecisionSpec }
  | { readonly type: 'permissions.request'; readonly requestId: string; readonly requested: Partial<AppPermissionManifest>; readonly reason: string }

export interface AppHostRpcContract {
  registerOrReloadDirectoryApp(input: {
    readonly owner: string
    readonly directoryPath: string
    readonly manifest: DirectoryAppManifest
    readonly approvedPermissions?: AppPermissionManifest
    readonly nowMs: number
  }): Promise<{ readonly appId: string; readonly activeSnapshotSha256: string; readonly permissionApprovalRequired: boolean; readonly hotReloadApplied: boolean; readonly audit: AppPublishAuditReport }>
  wakeAppProcess(appId: string, trigger: 'open_ui' | 'source_poll_due' | 'inbox_event' | 'chief_tool_call'): Promise<{ readonly state: AppProcessState; readonly pid: number | null }>
  stopIdleAppProcess(appId: string): Promise<void>
  subscribeDataStream(input: { readonly owner: string; readonly appId: string; readonly topic: string; readonly params?: Readonly<Record<string, unknown>>; readonly onFrame: (frame: AppDataSseFrame) => void; readonly signal?: AbortSignal }): Promise<void>
  storage(input: { readonly owner: string; readonly appId: string; readonly op: 'get' | 'set' | 'delete' | 'list'; readonly key?: string; readonly prefix?: string; readonly value?: unknown }): Promise<unknown>
  invokeGatedAction(input: {
    readonly owner: string
    readonly appId: string
    readonly actionId: string
    readonly caller: 'app_ui' | 'chief' | 'app_worker'
    readonly args: Readonly<Record<string, unknown>>
    readonly structuredAmount?: { readonly currency: string; readonly amount: number }
  }): Promise<{ readonly outcome: 'executed' | 'scheduled_auto_undo' | 'pending_owner_approval' | 'denied'; readonly simulatedPaperExecution: boolean; readonly outboundIntentId?: string; readonly data?: unknown; readonly reason?: string }>
  invokeScopedAgent(input: { readonly owner: string; readonly appId: string; readonly prompt?: string; readonly rubricSpec?: TypedDecisionSpec }): Promise<{ readonly text?: string; readonly decision?: TypedDecisionResult; readonly consumedTokens: number }>
  requestPermissions(input: { readonly owner: string; readonly appId: string; readonly requested: Partial<AppPermissionManifest>; readonly reason: string }): Promise<{ readonly granted: boolean; readonly effectivePermissions: AppPermissionManifest }>
  exportChiefActionTools(owner: string): readonly ChiefMcpToolSpec[]
}

// ============================================================================
// 7. Decision Audit Log & Autonomy Calibration (B5, E4)
// ============================================================================

export type DecisionAuditKind =
  | 'wake'
  | 'silence'
  | 'interrupt'
  | 'defer_to_briefing'
  | 'adoption'
  | 'edit'
  | 'rejection'
  | 'undo'
  | 'auto_sent'
  | 'shadow_draft_match'
  | 'shadow_draft_mismatch'
  | 'missed_reply'

export interface DecisionAuditEntry {
  readonly auditId: string
  readonly owner: string
  readonly kind: DecisionAuditKind
  readonly occurredAtMs: number
  readonly sessionId?: string
  readonly sourceId?: string
  readonly matterId?: string
  readonly inboxId?: string
  readonly outboundIntentId?: string
  readonly reviewId?: string
  readonly sessionAutonomyLevel?: AutonomyLevel
  readonly rubricSpecId?: string
  readonly rubricVersion?: string
  readonly citedRuleOrFactIds?: readonly string[]
  readonly editDetail?: { readonly editDistanceRatio: number; readonly autoDowngraded: boolean }
  readonly shadowDraftDetail?: { readonly similarityScore: number; readonly matchedOwnerSend: boolean }
  readonly handledByOwnerBeforeAgent?: boolean
  readonly tokensUsed?: number
  readonly costUsd?: number
  readonly note?: string
}

export interface SessionAutonomyCalibration {
  readonly sessionId: string
  readonly currentLevel: AutonomyLevel
  readonly recommendedLevel: AutonomyLevel
  readonly kind: 'suggest_one_click_upgrade' | 'applied_automatic_downgrade'
  readonly trigger: 'sustained_shadow_match' | 'owner_undo' | 'heavy_owner_edit'
  readonly comparedSampleCount: number
  readonly shadowMatchRate?: number
  readonly evaluatedAtMs: number
}

export interface DecisionWeeklyReport {
  readonly owner: string
  readonly periodStartMs: number
  readonly periodEndMs: number
  readonly countsByKind: Readonly<Record<DecisionAuditKind, number>>
  readonly wakeCount: number
  readonly silenceCount: number
  readonly interruptCount: number
  readonly adoptedCount: number
  readonly editedCount: number
  readonly rejectedCount: number
  readonly undoCount: number
  readonly missedReplyCount: number
  readonly ownerHandledFirstCount: number
  readonly shadowDraftMatchRate: number | null
  readonly calibrations: readonly SessionAutonomyCalibration[]
  readonly totalTokensUsed: number
  readonly totalCostUsd: number
}

export interface DecisionLogPort {
  append(entry: Omit<DecisionAuditEntry, 'auditId'> & { readonly auditId?: string }): DecisionAuditEntry
  list(owner: string, filter?: { readonly sinceMs?: number; readonly untilMs?: number; readonly kinds?: readonly DecisionAuditKind[]; readonly sessionId?: string; readonly matterId?: string; readonly limit?: number }): readonly DecisionAuditEntry[]
  buildWeeklyReport(owner: string, periodStartMs: number, periodEndMs: number): DecisionWeeklyReport
  evaluateSessionCalibration(owner: string, sessionId: string, nowMs: number): SessionAutonomyCalibration | null
}
