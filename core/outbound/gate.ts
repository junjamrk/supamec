import { opSchema, participantRefSchema, streamSchema } from '../domain.ts'
import type { Op, Ref } from '../domain.ts'
import { writeResultSchema } from '../ports.ts'
import type { Clock, UserSessionConnector, WriteResult } from '../ports.ts'
import type { DraftRepository } from '../intents/drafts.ts'
import { P1_GATE, P1_INITIATIVE } from './breaker.ts'
import type { AutoSendBreaker } from './breaker.ts'
import {
  bindingOf,
  bindingsMatch,
  computeIntentIdempotencyKey,
  evaluateGroupAudience,
  evaluateRedLines,
  normalizeBinding,
  OutboundError,
} from './intents.ts'
import type {
  ApprovalBinding,
  IntentFilter,
  OutboundActionKind,
  OutboundIntentRecord,
  OutboundStore,
  ProvenanceItem,
  StopState,
  TargetKind,
} from './intents.ts'

export { P1_GATE, P1_INITIATIVE }
export const RECOVERY_APPROVAL_TTL_MS = 300_000

export type OutboundConnector = Pick<UserSessionConnector, 'write' | 'reconcile'>
export type DraftInitiator = 'owner' | 'agent' | 'background' | 'rule' | (string & {})
export type UnknownResolutionAction = 'mark_sent' | 'abandon' | 'resend'

export type SnapshotProvider = (
  intent: OutboundIntentRecord,
) => ApprovalBinding | null | Promise<ApprovalBinding | null>

export type ContextRevProvider = (owner: string, scopeKey: string) => number

export interface OutboundGateDeps {
  store: OutboundStore
  connector: OutboundConnector
  clock: Clock
  breaker: AutoSendBreaker
  drafts?: DraftRepository
  snapshotProvider?: SnapshotProvider
  contextRevProvider?: ContextRevProvider
  approvalTtlMs?: number
}

export interface CreateDraftInput {
  owner: string
  initiatedBy: DraftInitiator
  project: string
  sourceRef: string
  draftId?: string
  draftRevision?: number
  target: Ref
  targetKind: TargetKind
  op: Op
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
}

export interface ApprovalInput {
  draftRevision: number
  knowledgeRevisions: readonly string[]
  audience: readonly Ref[]
  grantVersion: string
  expectedContextRev?: number
  acknowledgedRedLines?: boolean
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

function validateParticipants(refs: readonly Ref[] | undefined, label: string): Ref[] | undefined {
  if (refs === undefined) return undefined
  const validated: Ref[] = []
  for (const ref of refs) {
    const parsed = participantRefSchema.safeParse(ref)
    if (!parsed.success) {
      throw new OutboundError(400, 'invalid_state', `Invalid participant ref in ${label}`)
    }
    validated.push(parsed.data)
  }
  return validated
}

function draftBodyForOp(op: Op): string {
  if ((op.kind === 'send' || op.kind === 'reply' || op.kind === 'edit') && op.text.trim().length > 0) {
    return op.text
  }
  return JSON.stringify(op)
}

export class OutboundGate {
  private readonly store: OutboundStore
  private readonly connector: OutboundConnector
  private readonly clock: Clock
  private readonly breaker: AutoSendBreaker
  private readonly drafts?: DraftRepository
  private readonly snapshotProvider?: SnapshotProvider
  private readonly contextRevProvider?: ContextRevProvider
  private readonly approvalTtlMs: number
  private readonly inFlight = new Map<string, Promise<OutboundIntentRecord>>()

  constructor(deps: OutboundGateDeps) {
    const ttl = deps.approvalTtlMs ?? RECOVERY_APPROVAL_TTL_MS
    if (!Number.isSafeInteger(ttl) || ttl < 0) {
      throw new RangeError('approvalTtlMs must be a non-negative safe integer')
    }
    this.store = deps.store
    this.connector = deps.connector
    this.clock = deps.clock
    this.breaker = deps.breaker
    this.drafts = deps.drafts
    this.snapshotProvider = deps.snapshotProvider
    this.contextRevProvider = deps.contextRevProvider
    this.approvalTtlMs = ttl
  }

  private nowMs(): number {
    return this.clock.now().getTime()
  }

  private async safeReconcile(idempotencyKey: string): Promise<WriteResult> {
    try {
      const raw = await this.connector.reconcile(idempotencyKey)
      return writeResultSchema.parse(raw)
    } catch {
      return { state: 'unknown' }
    }
  }

  private recordOutcome(owner: string, key: string, result: WriteResult): OutboundIntentRecord {
    const at = this.nowMs()
    const saved = this.store.markOutcome(owner, key, result, at)
    if (saved.state === 'confirmed' && saved.receipt !== undefined && saved.draftId !== undefined && this.drafts) {
      const linked = this.drafts.getAt(saved.owner, saved.draftId, at)
      if (linked && linked.project === saved.project && linked.revision >= saved.draftRevision && at >= linked.recordedAt) {
        this.drafts.recordConfirmed(
          {
            owner: saved.owner,
            project: saved.project,
            id: saved.idempotencyKey,
            receipt: saved.receipt,
            draftId: saved.draftId,
            draftRevision: saved.draftRevision,
          },
          at,
        )
      }
    }
    return saved
  }

  private async dispatchSubmitted(intent: OutboundIntentRecord): Promise<OutboundIntentRecord> {
    let result: WriteResult
    try {
      const raw = await this.connector.write(intent.target, intent.op, intent.idempotencyKey, intent.grantVersion)
      result = writeResultSchema.parse(raw)
    } catch {
      result = await this.safeReconcile(intent.idempotencyKey)
    }
    return this.recordOutcome(intent.owner, intent.idempotencyKey, result)
  }

  private isLinkedDraftStale(intent: OutboundIntentRecord, expectedRevision: number, at: number): boolean {
    if (!this.drafts || intent.draftId === undefined) return false
    const draft = this.drafts.getAt(intent.owner, intent.draftId, at)
    if (!draft) return true
    return draft.revision !== expectedRevision || draft.staleRefs.length > 0
  }

  createDraft(input: CreateDraftInput): OutboundIntentRecord {
    if (input.initiatedBy !== 'owner') {
      throw new OutboundError(403, 'p1_manual_only', 'P1 allows owner-initiated drafts only')
    }
    const parsedTarget = streamSchema.safeParse(input.target)
    if (!parsedTarget.success) {
      throw new OutboundError(400, 'invalid_state', 'Invalid target conversation ref')
    }
    const parsedOp = opSchema.safeParse(input.op)
    if (!parsedOp.success) {
      throw new OutboundError(400, 'invalid_state', 'Unsupported outbound operation')
    }
    const audience = validateParticipants(input.audience, 'audience')!
    const sourceMembers = validateParticipants(input.sourceMembers, 'sourceMembers')
    const externalMembers = validateParticipants(input.externalMembers, 'externalMembers')
    const draftRevision = input.draftRevision ?? 1
    const provenance = input.provenance ?? []

    const idempotencyKey = computeIntentIdempotencyKey({
      owner: input.owner,
      sourceRef: input.sourceRef,
      target: parsedTarget.data,
      op: parsedOp.data,
      draftRevision,
      resendIndex: 0,
    })

    const redLines = evaluateRedLines({
      target: parsedTarget.data,
      targetKind: input.targetKind,
      provenance,
      ...(input.actionKind !== undefined ? { actionKind: input.actionKind } : {}),
      ...(input.ownerHasSentToTarget !== undefined ? { ownerHasSentToTarget: input.ownerHasSentToTarget } : {}),
      ...(input.ownerHasPostedInTarget !== undefined ? { ownerHasPostedInTarget: input.ownerHasPostedInTarget } : {}),
    })
    const contextScopeKey = input.contextScopeKey
    const contextRev =
      input.contextRev !== undefined
        ? input.contextRev
        : contextScopeKey !== undefined && this.contextRevProvider
          ? this.contextRevProvider(input.owner, contextScopeKey)
          : undefined
    const audienceWarnings = evaluateGroupAudience({
      targetKind: input.targetKind,
      targetMembers: audience,
      ...(sourceMembers !== undefined ? { sourceMembers } : {}),
      ...(input.ownerTenant !== undefined ? { ownerTenant: input.ownerTenant } : {}),
      ...(externalMembers !== undefined ? { externalMembers } : {}),
    })

    const at = this.nowMs()
    const saved = this.store.saveDraftIntent(
      {
        owner: input.owner,
        idempotencyKey,
        project: input.project,
        sourceRef: input.sourceRef,
        ...(input.draftId !== undefined ? { draftId: input.draftId } : {}),
        draftRevision,
        resendIndex: 0,
        target: parsedTarget.data,
        targetKind: input.targetKind,
        op: parsedOp.data,
        knowledgeRevisions: input.knowledgeRevisions,
        audience,
        grantVersion: input.grantVersion,
        provenance,
        redLines,
        audienceWarnings,
        ...(input.actionKind !== undefined ? { actionKind: input.actionKind } : {}),
        ...(contextScopeKey !== undefined ? { contextScopeKey } : {}),
        ...(contextRev !== undefined ? { contextRev } : {}),
      },
      at,
    )

    if (this.drafts && saved.draftId !== undefined && draftRevision === 1) {
      if (!this.drafts.getAt(saved.owner, saved.draftId, at)) {
        this.drafts.recordManual(
          {
            owner: saved.owner,
            project: saved.project,
            id: saved.draftId,
            target: saved.target,
            body: draftBodyForOp(saved.op),
            knowledgeRefs: saved.knowledgeRevisions,
          },
          at,
        )
      }
    }

    return saved
  }

  getIntent(owner: string, key: string): OutboundIntentRecord | null {
    return this.store.getIntent(owner, key)
  }

  listIntents(owner: string, filter?: IntentFilter): OutboundIntentRecord[] {
    return this.store.listIntents(owner, filter)
  }

  approveAndSubmit(owner: string, key: string, approval: ApprovalInput): Promise<OutboundIntentRecord> {
    const flightKey = `${owner}\0${key}`
    const active = this.inFlight.get(flightKey)
    if (active) return active
    const task = this.runApproveAndSubmit(owner, key, approval).finally(() => {
      this.inFlight.delete(flightKey)
    })
    this.inFlight.set(flightKey, task)
    return task
  }

  private async runApproveAndSubmit(
    owner: string,
    key: string,
    approval: ApprovalInput,
  ): Promise<OutboundIntentRecord> {
    if (this.store.isStopped(owner)) {
      throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
    }
    const existing = this.store.getIntent(owner, key)
    if (!existing) {
      throw new OutboundError(404, 'not_found', 'Outbound intent not found')
    }
    if (
      existing.state === 'confirmed' ||
      existing.state === 'unknown' ||
      existing.state === 'denied' ||
      existing.state === 'unsupported'
    ) {
      return existing
    }
    if (existing.state === 'submitted') {
      const reconciled = await this.safeReconcile(existing.idempotencyKey)
      return this.recordOutcome(owner, existing.idempotencyKey, reconciled)
    }

    const expected = normalizeBinding({
      draftRevision: approval.draftRevision,
      knowledgeRevisions: approval.knowledgeRevisions,
      audience: approval.audience,
      grantVersion: approval.grantVersion,
    })

    const now = this.nowMs()
    let stale = !bindingsMatch(bindingOf(existing), expected) || this.isLinkedDraftStale(existing, expected.draftRevision, now)
    if (!stale && existing.contextScopeKey !== undefined && existing.contextRev !== undefined) {
      const liveRev = this.contextRevProvider ? this.contextRevProvider(owner, existing.contextScopeKey) : existing.contextRev
      if (liveRev !== existing.contextRev) {
        stale = true
      } else if (approval.expectedContextRev !== undefined && approval.expectedContextRev !== liveRev) {
        stale = true
      }
    } else if (!stale && approval.expectedContextRev !== undefined && existing.contextRev !== undefined && approval.expectedContextRev !== existing.contextRev) {
      stale = true
    }
    if (!stale && this.snapshotProvider) {
      const live = await this.snapshotProvider(existing)
      if (live === null || !bindingsMatch(live, expected)) {
        stale = true
      }
    }
    if (stale) {
      if (existing.state === 'approved') {
        this.store.revertToDraft(owner, key, 'stale_approval', this.nowMs())
      }
      throw new OutboundError(409, 'stale_approval', 'Approval binding is stale; review before sending')
    }
    if (this.store.isStopped(owner)) {
      throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
    }
    if (existing.redLines.length > 0 && approval.acknowledgedRedLines !== true) {
      throw new OutboundError(409, 'conflict', 'Confirm triggered red lines before sending')
    }

    const approvedAt = this.nowMs()
    this.store.markApproved(owner, key, expected, approvedAt, approval.acknowledgedRedLines)
    this.breaker.recordHumanIntervention(owner, approvedAt)

    // WAL pre-write: commit `submitted` before invoking the external connector.
    const submitted = this.store.markSubmitted(owner, key, this.nowMs())
    return this.dispatchSubmitted(submitted)
  }

  /**
   * Resolves an `unknown` intent manually.
   * For `resend`, atomically transitions the prior `unknown` intent to `denied` (`resolution: 'resend'`,
   * linked via `resubmittedAs`) so it cannot be resolved twice, and creates a new `draft` intent
   * with `resendIndex + 1` and a brand-new `idempotencyKey` requiring fresh owner approval.
   */
  resolveUnknown(
    owner: string,
    key: string,
    action: UnknownResolutionAction,
    note?: string,
  ): ResolveUnknownResult {
    const at = this.nowMs()
    if (action === 'mark_sent' || action === 'abandon') {
      const intent = this.store.resolveUnknown(owner, key, action, at, note)
      this.breaker.recordHumanIntervention(owner, at)
      return { action, intent }
    }
    const existing = this.store.getIntent(owner, key)
    if (!existing) {
      throw new OutboundError(404, 'not_found', 'Outbound intent not found')
    }
    if (existing.state !== 'unknown') {
      throw new OutboundError(409, 'invalid_state', `Cannot resolve intent in state ${existing.state}`)
    }
    const nextResendIndex = existing.resendIndex + 1
    const newKey = computeIntentIdempotencyKey({
      owner: existing.owner,
      sourceRef: existing.sourceRef,
      target: existing.target,
      op: existing.op,
      draftRevision: existing.draftRevision,
      resendIndex: nextResendIndex,
    })
    const { previous, next } = this.store.resubmitUnknown(
      owner,
      key,
      {
        owner: existing.owner,
        idempotencyKey: newKey,
        project: existing.project,
        sourceRef: existing.sourceRef,
        ...(existing.draftId !== undefined ? { draftId: existing.draftId } : {}),
        draftRevision: existing.draftRevision,
        resendIndex: nextResendIndex,
        target: existing.target,
        targetKind: existing.targetKind,
        op: existing.op,
        knowledgeRevisions: existing.knowledgeRevisions,
        audience: existing.audience,
        grantVersion: existing.grantVersion,
        provenance: existing.provenance,
        redLines: existing.redLines,
        audienceWarnings: existing.audienceWarnings,
      },
      at,
      note,
    )
    this.breaker.recordHumanIntervention(owner, at)
    return { action: 'resend', intent: next, previous }
  }

  async recoverOnStartup(
    owner: string,
    deps?: { currentSnapshot?: SnapshotProvider },
  ): Promise<RecoveryReport> {
    const report: RecoveryReport = { reconciled: [], submitted: [], reverted: [], paused: [] }

    for (const intent of this.store.listIntents(owner, { state: 'submitted' })) {
      const result = await this.safeReconcile(intent.idempotencyKey)
      report.reconciled.push(this.recordOutcome(owner, intent.idempotencyKey, result))
    }

    const resolver = deps?.currentSnapshot ?? this.snapshotProvider
    for (const intent of this.store.listIntents(owner, { state: 'approved' })) {
      if (this.store.isStopped(owner)) {
        report.paused.push(intent)
        continue
      }
      const now = this.nowMs()
      if (intent.approvedAt === null || now < intent.approvedAt || now - intent.approvedAt > this.approvalTtlMs) {
        report.reverted.push(this.store.revertToDraft(owner, intent.idempotencyKey, 'approval_expired', now))
        continue
      }
      if (intent.redLines.length > 0 && intent.acknowledgedRedLines !== true) {
        report.reverted.push(this.store.revertToDraft(owner, intent.idempotencyKey, 'red_lines_unacknowledged', now))
        continue
      }
      let dependencyChanged = this.isLinkedDraftStale(intent, intent.draftRevision, now)
      if (!dependencyChanged && intent.contextScopeKey !== undefined && intent.contextRev !== undefined && this.contextRevProvider) {
        if (this.contextRevProvider(owner, intent.contextScopeKey) !== intent.contextRev) {
          dependencyChanged = true
        }
      }
      if (!dependencyChanged && resolver) {
        const current = await resolver(intent)
        if (current === null || !bindingsMatch(current, bindingOf(intent))) {
          dependencyChanged = true
        }
      }
      if (dependencyChanged) {
        report.reverted.push(this.store.revertToDraft(owner, intent.idempotencyKey, 'dependency_changed', this.nowMs()))
        continue
      }
      if (this.store.isStopped(owner)) {
        report.paused.push(intent)
        continue
      }
      const submitted = this.store.markSubmitted(owner, intent.idempotencyKey, this.nowMs())
      report.submitted.push(await this.dispatchSubmitted(submitted))
    }

    return report
  }

  setStop(owner: string, stopped: boolean, reason?: string): StopState {
    return this.store.setStopped(owner, stopped, this.nowMs(), reason)
  }

  getStop(owner: string): StopState {
    return this.store.getStopState(owner)
  }

  confirmedToday(owner: string, dayStartMs: number, dayEndMs: number): number {
    return this.store.confirmedCountInWindow(owner, dayStartMs, dayEndMs)
  }
}
