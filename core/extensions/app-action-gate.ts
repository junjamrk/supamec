import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import type { AppActionManifest } from '../contracts/plan-to-nine.ts'
import { formatRef, type Ref, type ActionIntent } from '../domain.ts'
import { stricterLevel, type AutonomyLevel } from '../policy/autonomy.ts'
import type { InstalledDirectoryAppRecord, AppHostStorage } from './app-storage.ts'
import { validateAppDirectory } from './directory-app-manifest.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import { OutboundError } from '../outbound/intents.ts'
import { registerChannelDb } from '../outbound/intent-store-channels.ts'
import { formatAttentionDay } from '../proactivity/attention-math.ts'
import { withStoreSavepoint } from '../storage/savepoint.ts'
import { readSentWrite, type AppActionLedgerEntry } from './app-action-ledger.ts'
import { AppActionExecutor, type SendWrite } from './app-action-executor.ts'
import { unresolvedReason, type ExecutionResult, type PendingDispatchMeta } from './app-action-settlement.ts'
import { describeRequest } from './app-plain-permissions.ts'
import type { AppWriteRequest } from './app-outbound-writes.ts'
import type { AppProcessHost } from './app-process-host.ts'
import {
  extractReportedNotional,
  classifyAction,
  leavesThisMac,
  resolveActionLevel,
  checkAmount,
} from './app-action-policy.ts'

export function appChannelId(install: InstalledDirectoryAppRecord): string {
  const hash = createHash('sha256').update(`${install.installationId}:${install.appId}`).digest('hex').slice(0, 24)
  return `app.${install.appId}.${hash}`
}

export function appActionTarget(install: InstalledDirectoryAppRecord, actionId: string): Ref {
  return formatRef({
    platform: 'app',
    tenant: install.installationId,
    kind: 'entity',
    nativeId: `${install.appId}:${actionId}`,
  })
}

/** The words and numbers an app asks to send, one value per line. */
export function outwardText(args: Readonly<Record<string, unknown>>): string {
  return Object.values(args).map(value => typeof value === 'string' ? value : JSON.stringify(value)).join('\n')
}

/** Tells this process from an earlier one that had the same number. */
const THIS_PROCESS = randomUUID()

interface ActionExecutionLease {
  readonly pid: number
  readonly process: unknown
  readonly gateId: string
  readonly startedAt: number
}

export function makeExecutionLease(gateId: string, nowMs: number): { readonly _execLease: ActionExecutionLease } {
  return { _execLease: { pid: process.pid, process: THIS_PROCESS, gateId, startedAt: nowMs } }
}

function readExecutionLease(result: unknown): ActionExecutionLease | null {
  if (!result || typeof result !== 'object') return null
  const lease = (result as { _execLease?: unknown })._execLease
  if (!lease || typeof lease !== 'object') return null
  const rec = lease as Record<string, unknown>
  if (typeof rec.pid !== 'number' || !Number.isInteger(rec.pid) || rec.pid <= 0 || typeof rec.gateId !== 'string') {
    return null
  }
  return { pid: rec.pid, process: rec.process, gateId: rec.gateId, startedAt: Number(rec.startedAt ?? 0) }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

/** Whether the process that had this number at `atMs` still runs. After a restart of the Mac another program may have it. */
function isStillProcess(pid: number, atMs: number): boolean {
  if (!isPidAlive(pid)) return false
  try {
    const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' } })
    return !(Date.parse(`${started.trim()} UTC`) > atMs)
  } catch {
    // It ended in between, or there is no `ps` to ask.
    return isPidAlive(pid)
  }
}

/** Whether the Core that started this execution still runs, so that its row must be left to it. */
export function isBeingRun(result: unknown): boolean {
  const lease = readExecutionLease(result)
  if (!lease) return false
  return lease.pid === process.pid ? lease.process === THIS_PROCESS : isStillProcess(lease.pid, lease.startedAt)
}

/**
 * Verifies that a deferred action's bound `(installationId, snapshotSha256)` is present,
 * matches the installed SQLite record, AND matches the live disk snapshot hash (B2 / #3).
 */
/**
 * Reconciles OutboundGate's resolved draft autonomy and red lines into AppActionGate's
 * confirmation decision so owner-authored external writes can never bypass OutboundGate caps (#137).
 */
export function resolveDraftConfirmation(
  draft: { readonly autonomy?: AutonomyLevel; readonly redLines?: readonly { readonly code: string }[] },
  currentLevel: AutonomyLevel,
  redLines: string[],
  opts: { readonly isExternalOrMoney: boolean; readonly simulatedPaperExecution: boolean },
): { readonly effectiveLevel: AutonomyLevel; readonly requiresHumanConfirmation: boolean } {
  let effectiveLevel = currentLevel
  if (draft.autonomy === 'observe') {
    effectiveLevel = 'observe'
  } else if (opts.isExternalOrMoney && draft.autonomy) {
    effectiveLevel = stricterLevel(currentLevel, draft.autonomy)
  }
  const blockingRedLines: string[] = []
  for (const hit of draft.redLines ?? []) {
    // OutboundGate synthetically marks every `op.kind === 'action'` as `business_write` (and currency
    // payloads in paper trades as `commitment`). External/money actions honor EVERY red line; app-internal
    // local_state / paper_simulation still enforce sensitive_disclosure / large_audience / git_push_or_mr!
    const syntheticForInternal =
      !opts.isExternalOrMoney
      && (hit.code === 'business_write' || (opts.simulatedPaperExecution && hit.code === 'commitment'))
    if (syntheticForInternal) continue
    blockingRedLines.push(hit.code)
    if (!redLines.includes(hit.code)) redLines.push(hit.code)
  }
  const requiresHumanConfirmation =
    effectiveLevel === 'ask'
    || effectiveLevel === 'draft'
    || blockingRedLines.length > 0
  return { effectiveLevel, requiresHumanConfirmation }
}

export function hasActionSnapshotDrifted(
  entry: { readonly installationId: string | null; readonly snapshotSha256: string | null },
  install: InstalledDirectoryAppRecord,
): boolean {
  if (!entry.installationId || !entry.snapshotSha256) return true
  if (entry.installationId !== install.installationId) return true
  if (entry.snapshotSha256 !== install.snapshotSha256) return true
  try {
    const liveDisk = validateAppDirectory(install.directoryPath)
    return liveDisk.manifest.id !== install.appId || liveDisk.snapshotSha256 !== entry.snapshotSha256
  } catch {
    return true
  }
}

export const DEFAULT_AUTO_UNDO_WINDOW_MS = 60_000

export interface InvokeDirectoryAppActionInput {
  readonly owner: string
  readonly appId: string
  readonly actionId: string
  readonly caller: 'app_ui' | 'chief' | 'app_worker'
  readonly args: Readonly<Record<string, unknown>>
  readonly sessionLevel?: AutonomyLevel | null
  readonly structuredAmount?: { readonly currency: string; readonly amount: number }
}

export interface InvokeDirectoryAppActionResult {
  readonly actionLogId: string
  readonly outcome: 'executed' | 'scheduled_auto_undo' | 'pending_owner_approval' | 'denied' | 'unknown'
  readonly simulatedPaperExecution: boolean
  readonly outboundIntentId?: string
  readonly undoDeadlineMs?: number
  readonly data?: unknown
  readonly reason?: string
  readonly redLines?: readonly string[]
  /** What the owner is asked to approve, line by line. */
  readonly asks?: readonly string[]
}

export interface AppActionGateDeps {
  readonly owner?: string
  readonly storage: AppHostStorage
  readonly processHost: AppProcessHost
  readonly outboundGate?: OutboundGate
  /** Performs an approved write over the network. Absent when this host has no egress proxy. */
  readonly sendWrite?: SendWrite
  /** Called for every action that ends as `unknown`, in the transaction that says so. */
  readonly onUnknownOutcome?: (entry: AppActionLedgerEntry) => void
  readonly autoUndoWindowMs?: number
  readonly onError?: (context: string, error: unknown) => void
  readonly nowMs?: () => number
  readonly timeZone?: string
}

export class AppActionGate {
  private readonly deps: AppActionGateDeps
  private readonly gateId = randomUUID()
  private readonly registeredChannels = new Set<string>()
  private readonly pendingUndoTimers = new Map<string, NodeJS.Timeout>()
  private readonly inFlightExecutions = new Map<string, Promise<InvokeDirectoryAppActionResult>>()
  private readonly pendingDispatchMeta = new Map<string, PendingDispatchMeta>()
  private readonly lastWorkerResult = new Map<string, ExecutionResult>()
  private readonly executor: AppActionExecutor
  private closed = false

  constructor(deps: AppActionGateDeps) {
    this.deps = deps
    this.executor = new AppActionExecutor(deps)
    // An action another live gate is running keeps its row.
    for (const entry of this.deps.storage.listExecutingActions(this.deps.owner)) {
      if (!isBeingRun(entry.result)) this.settle(() => this.deps.storage.settleInterruptedAction(entry))
    }
    this.recoverScheduledAutoUndo()
  }

  /** Ends an execution. An unknown outcome and the notice about it are written together, so neither is lost alone. */
  private settle(write: () => AppActionLedgerEntry | null): AppActionLedgerEntry | null {
    return withStoreSavepoint(this.deps.storage.rawDb, () => {
      const entry = write()
      if (entry?.outcome === 'unknown') this.deps.onUnknownOutcome?.(entry)
      return entry
    })
  }

  private rejectDraftIfPending(owner: string, outboundIntentId: string | null | undefined): void {
    if (!this.deps.outboundGate || !outboundIntentId) return
    try {
      const draft = this.deps.outboundGate.getIntent(owner, outboundIntentId)
      if (draft && draft.state === 'draft') this.deps.outboundGate.rejectDraft(owner, outboundIntentId)
    } catch (err) {
      this.deps.onError?.(`rejectDraft:${outboundIntentId}`, err)
    }
  }

  private assertOwnerScope(owner: string): void {
    if (this.deps.owner && owner !== this.deps.owner) {
      throw new OutboundError(403, 'invalid_state', `Cross-owner action gate call rejected: expected '${this.deps.owner}'`)
    }
  }

  private runExecutingDispatch(opts: {
    readonly owner: string
    readonly actionLogId: string
    readonly install: InstalledDirectoryAppRecord
    readonly action: AppActionManifest
    readonly outboundIntentId?: string
    readonly meta: PendingDispatchMeta
    readonly acknowledgedRedLines: boolean
    readonly day: string
    readonly reservedAmount: number | null
    readonly redLines?: readonly string[]
  }): Promise<InvokeDirectoryAppActionResult> {
    const work = (async (): Promise<InvokeDirectoryAppActionResult> => {
      let settled = false
      try {
        let execRes: ExecutionResult
        try {
          execRes = await this.dispatchThroughGate(
            opts.install, opts.action, opts.outboundIntentId, opts.meta, opts.acknowledgedRedLines,
          )
        } catch (err) {
          execRes = { outcome: 'denied', error: err instanceof Error ? err.message : String(err) }
        }
        const desiredOutcome = execRes.outcome
        const row = this.deps.storage.getAction(opts.owner, opts.actionLogId)
        const outboundIntentId = row?.outboundIntentId
        if (desiredOutcome === 'denied') this.rejectDraftIfPending(opts.owner, outboundIntentId)
        const sent = readSentWrite(row?.result)
        const resultPayload = {
          ...(desiredOutcome === 'executed'
            ? (execRes.data && typeof execRes.data === 'object' ? execRes.data : { data: execRes.data })
            : { error: execRes.error, data: execRes.data }),
          ...(sent && { _sentWrite: sent }),
        }
        const settledNotional = desiredOutcome === 'executed' ? extractReportedNotional(execRes.data) : null
        const recordedAmount = opts.reservedAmount !== null
          ? Math.max(opts.reservedAmount, settledNotional ?? 0)
          : settledNotional
        const updated = this.settle(() => this.deps.storage.updateActionOutcome(
          opts.owner, opts.actionLogId, desiredOutcome, resultPayload,
          { day: opts.day, amount: recordedAmount, expectedOutcome: 'executing' },
        ))
        settled = true
        const actualOutcome = updated && updated.outcome !== desiredOutcome
          ? (updated.outcome === 'executing' ? 'denied' : updated.outcome)
          : desiredOutcome
        return {
          actionLogId: opts.actionLogId,
          outcome: actualOutcome,
          simulatedPaperExecution: opts.meta.simulatedPaperExecution,
          ...(outboundIntentId ? { outboundIntentId } : {}),
          ...(execRes.data !== undefined ? { data: execRes.data } : {}),
          ...(execRes.error ? { reason: execRes.error } : {}),
          ...(opts.redLines ? { redLines: opts.redLines } : {}),
        }
      } finally {
        if (!settled) {
          try {
            this.settle(() => this.deps.storage.updateActionOutcome(
              opts.owner, opts.actionLogId, 'unknown', undefined, { day: opts.day, expectedOutcome: 'executing' },
            ))
          } catch (err) {
            this.deps.onError?.(`settleFallback:${opts.actionLogId}`, err)
          }
        }
        this.inFlightExecutions.delete(opts.actionLogId)
      }
    })()
    this.inFlightExecutions.set(opts.actionLogId, work)
    return work
  }

  private now(): number {
    return this.deps.nowMs ? this.deps.nowMs() : Date.now()
  }

  private today(): string {
    return formatAttentionDay(this.now(), this.deps.timeZone)
  }

  /** Recovers persisted `scheduled_auto_undo` rows across Core restarts so undo windows never orphan. */
  recoverScheduledAutoUndo(): void {
    if (this.closed) return
    const pending = this.deps.storage.listScheduledAutoUndoActions(this.deps.owner)
    const nowMs = this.now()
    for (const entry of pending) {
      if (this.pendingUndoTimers.has(entry.actionLogId) || this.inFlightExecutions.has(entry.actionLogId)) continue
      const remainingMs = Math.max(0, (entry.undoDeadlineMs ?? nowMs) - nowMs)
      this.armUndoTimer(entry.owner, entry.appId, entry.actionLogId, remainingMs)
    }
  }

  private armUndoTimer(owner: string, appId: string, actionLogId: string, delayMs: number): void {
    const existing = this.pendingUndoTimers.get(actionLogId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.pendingUndoTimers.delete(actionLogId)
      if (this.closed) return
      void this.commitScheduledUndo(owner, appId, actionLogId).catch((err) => {
        this.deps.onError?.(`autoUndoCommit:${actionLogId}`, err)
      })
    }, Math.max(0, delayMs))
    timer.unref?.()
    this.pendingUndoTimers.set(actionLogId, timer)
  }

  /** The owner looked at the account and says whether an action with an unknown outcome took effect. */
  resolveUnknown(input: { readonly owner: string; readonly appId: string; readonly actionLogId: string; readonly happened: boolean }): InvokeDirectoryAppActionResult {
    this.assertOwnerScope(input.owner)
    if (this.executor.awaitsAnswer(input.actionLogId)) {
      throw new OutboundError(409, 'invalid_state', 'The server has not answered yet. Its answer settles this action by itself; if none comes, say what happened in a minute')
    }
    const outcome = input.happened ? 'executed' : 'denied'
    if (!this.deps.storage.claimActionOutcome(input.owner, input.appId, input.actionLogId, 'unknown', outcome)) {
      throw new OutboundError(409, 'invalid_state', 'This action has no unknown outcome to settle')
    }
    const entry = this.deps.storage.getAction(input.owner, input.actionLogId)!
    return { actionLogId: entry.actionLogId, outcome, simulatedPaperExecution: entry.simulatedPaper, data: entry.result }
  }

  private ensureGateChannel(install: InstalledDirectoryAppRecord): string {
    const channelId = appChannelId(install)
    if (!this.registeredChannels.has(channelId)) {
      this.registeredChannels.add(channelId)
      const hasChannelsTable = Boolean(
        this.deps.storage.rawDb
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'channels'")
          .get(),
      )
      if (hasChannelsTable) {
        registerChannelDb(this.deps.storage.rawDb, {
          channelId, packId: `app.${install.appId}`, kind: 'app_worker',
          displayName: install.manifest.name, requiresRedlineCheck: true,
        })
      }
      const router = this.deps.outboundGate?.getChannelRouter()
      if (router) {
        router.registerWriter({
          channelId,
          redlineCheck: () => ({ blocked: false, redLines: [] }),
          write: async (intent) => {
            const key = intent.idempotencyKey
            const meta = key ? this.pendingDispatchMeta.get(key) : undefined
            if (!key || !meta) return { state: 'denied' }
            this.pendingDispatchMeta.delete(key)
            const currentInstall = this.deps.storage.getInstall(install.owner, meta.appId)
            const action = currentInstall?.manifest.actions.find((a) => a.id === meta.actionId)
            if (!currentInstall || !currentInstall.enabled || !action) {
              this.lastWorkerResult.set(key, { outcome: 'denied', error: 'Application or action is no longer active' })
              return { state: 'denied' }
            }
            // Limits and domains belong to the version too: the ones the owner approved, or none.
            if (currentInstall.installationId !== install.installationId || currentInstall.snapshotSha256 !== meta.snapshotSha256) {
              this.lastWorkerResult.set(key, { outcome: 'denied', error: 'The app changed after the action was approved, so nothing was run. Ask for it again' })
              return { state: 'denied' }
            }
            const execRes = await this.executor.execute(currentInstall, action, meta, key)
            this.lastWorkerResult.set(key, execRes)
            if (execRes.outcome !== 'executed') return { state: execRes.outcome }
            return {
              state: 'confirmed',
              receipt: formatRef({ platform: 'app', tenant: currentInstall.installationId, kind: 'entity', nativeId: key }),
            }
          },
        })
      }
    }
    return channelId
  }

  private createDraft(
    gate: OutboundGate,
    install: InstalledDirectoryAppRecord,
    action: AppActionManifest,
    request: Pick<PendingDispatchMeta, 'caller' | 'args'> & { readonly amount: { readonly currency: string; readonly amount: number } | null },
    requestedLevel: AutonomyLevel,
  ) {
    const tier = classifyAction(install, action)
    const destination = appActionTarget(install, action.id)
    const actionIntent: ActionIntent = {
      channel: this.ensureGateChannel(install), kind: `app.${action.kind}`, target: destination,
      redLines: leavesThisMac(tier) ? ['business_write'] : [],
      payload: {
        appId: install.appId, actionId: action.id, caller: request.caller, args: request.args,
        simulatedPaperExecution: tier.paper, involvesMoney: tier.money,
        ...(request.amount && { structuredAmount: { currency: request.amount.currency, amount: request.amount.amount } }),
      },
    }
    return gate.createDraft({
      owner: install.owner, initiatedBy: request.caller === 'app_ui' ? 'owner' : 'agent',
      project: `app.${install.appId}`, sourceRef: `app:${install.appId}:${randomUUID()}`,
      target: destination, grantVersion: install.snapshotSha256, audience: [],
      provenance: [{ kind: 'entity', ref: destination, sensitivity: 'normal' }],
      knowledgeRevisions: [], requestedLevel, actionIntent,
      outwardText: leavesThisMac(tier) ? outwardText(request.args) : '',
    })
  }

  /**
   * An unattended draft expires after half an hour, but a request waits for the owner as long as it is shown.
   * An expired draft never reached the worker, so the owner's approval continues with a new one for the same request.
   */
  private renewDraft(gate: OutboundGate, install: InstalledDirectoryAppRecord, action: AppActionManifest, meta: PendingDispatchMeta): string {
    const entry = this.deps.storage.getAction(install.owner, meta.actionLogId)!
    const amount = entry.amount === null ? null : { amount: entry.amount, currency: entry.currency ?? action.monetary.currency ?? 'USD' }
    const { idempotencyKey } = this.createDraft(gate, install, action, { caller: meta.caller, args: meta.args, amount }, 'ask')
    this.deps.storage.setOutboundIntent(install.owner, meta.actionLogId, idempotencyKey)
    return idempotencyKey
  }

  private async dispatchThroughGate(
    install: InstalledDirectoryAppRecord,
    action: AppActionManifest,
    outboundIntentId: string | undefined,
    meta: PendingDispatchMeta,
    acknowledgedRedLines: boolean,
  ): Promise<ExecutionResult> {
    if (outboundIntentId && !this.deps.outboundGate) {
      // M2 / #11: Never bypass OutboundGate by executing directly when a persisted outboundIntentId exists!
      return { outcome: 'denied', error: `OutboundGate is unavailable to settle persisted outbound intent '${outboundIntentId}'` }
    }
    if (this.deps.outboundGate && outboundIntentId) {
      const gate = this.deps.outboundGate
      const expired = () => meta.approvedByOwner && gate.getIntent(install.owner, outboundIntentId!)?.expired === true
      if (expired()) outboundIntentId = this.renewDraft(gate, install, action, meta)
      // M2: Always ensure channel writer is registered even after Core restart with a fresh OutboundChannelRouter!
      this.ensureGateChannel(install)
      const draft = this.deps.outboundGate.getIntent(install.owner, outboundIntentId)
      if (!draft || draft.state !== 'draft') {
        return { outcome: 'denied', error: `OutboundGate draft '${outboundIntentId}' is no longer pending` }
      }
      this.pendingDispatchMeta.set(outboundIntentId, meta)
      try {
        const submitted = await this.deps.outboundGate.approveAndSubmit(install.owner, outboundIntentId, {
          draftRevision: draft.draftRevision,
          grantVersion: install.snapshotSha256,
          audience: draft.audience,
          knowledgeRevisions: draft.knowledgeRevisions,
          acknowledgedRedLines,
        }, { local: !leavesThisMac(classifyAction(install, action)) })
        // Once the worker has run, only its settled result counts, whatever became of the gate's own record.
        const result = this.lastWorkerResult.get(outboundIntentId)
        // It can also expire between the approval and the hand-over.
        if (!result && expired()) return await this.dispatchThroughGate(install, action, outboundIntentId, meta, acknowledgedRedLines)
        return result
          ?? { outcome: 'denied', error: `OutboundGate state=${submitted.state}` }
      } catch (err) {
        return this.lastWorkerResult.get(outboundIntentId)
          ?? { outcome: 'denied', error: err instanceof Error ? err.message : String(err) }
      } finally {
        this.pendingDispatchMeta.delete(outboundIntentId)
        this.lastWorkerResult.delete(outboundIntentId)
      }
    }
    return this.executor.execute(install, action, meta, outboundIntentId)
  }

  private recordDenied(
    input: InvokeDirectoryAppActionInput,
    day: string,
    reason: string,
    opts: { simulatedPaper?: boolean; involvesMoney?: boolean; currency?: string | null; amount?: number | null; resultReason?: string } = {},
  ): InvokeDirectoryAppActionResult {
    const simulatedPaper = opts.simulatedPaper ?? true
    const log = this.deps.storage.recordAction({
      owner: input.owner, appId: input.appId, actionId: input.actionId, caller: input.caller,
      outcome: 'denied', simulatedPaper, involvesMoney: opts.involvesMoney ?? false,
      currency: opts.currency ?? null, amount: opts.amount ?? null, day,
      args: { ...input.args }, result: { reason: opts.resultReason ?? reason }, nowMs: this.now(),
    })
    return { actionLogId: log.actionLogId, outcome: 'denied', simulatedPaperExecution: simulatedPaper, reason }
  }

  async invoke(input: InvokeDirectoryAppActionInput): Promise<InvokeDirectoryAppActionResult> {
    this.assertOwnerScope(input.owner)
    const install = this.deps.storage.getInstall(input.owner, input.appId)
    const day = this.today()
    if (!install || !install.enabled) {
      return this.recordDenied(input, day, 'Application is inactive or not installed', { resultReason: 'app_unavailable' })
    }
    if (hasActionSnapshotDrifted({ installationId: install.installationId, snapshotSha256: install.snapshotSha256 }, install)) {
      return this.recordDenied(input, day, 'App directory changed on disk since last reconciled snapshot; reload required', { resultReason: 'snapshot_drifted' })
    }

    const action = install.manifest.actions.find((a) => a.id === input.actionId)
    if (!action) {
      return this.recordDenied(input, day, `Undeclared action '${input.actionId}'`, { resultReason: 'undeclared_action' })
    }

    const tier = classifyAction(install, action)
    const { money: isLiveMoney, paper: simulatedPaperExecution, writesOutside } = tier
    const checked = checkAmount(tier, action, input.args, input.structuredAmount, currency => this.deps.storage.getDailyMonetarySpend(
      input.owner, input.appId, day, { mode: simulatedPaperExecution ? 'paper' : 'live', includePending: true, currency },
    ))
    if (!checked.ok) {
      return this.recordDenied(input, day, checked.reason, {
        simulatedPaper: simulatedPaperExecution, involvesMoney: isLiveMoney, currency: checked.currency, amount: checked.amount,
      })
    }
    const amountInfo = checked.amount
    const unresolved = writesOutside ? this.deps.storage.findUnresolvedAction(input.owner, input.appId, action.id, isLiveMoney) : null
    if (unresolved) {
      return this.recordDenied(input, day, unresolvedReason(unresolved), {
        simulatedPaper: simulatedPaperExecution, involvesMoney: isLiveMoney,
        currency: amountInfo?.currency ?? null, amount: amountInfo?.amount ?? null, resultReason: 'earlier_outcome_unknown',
      })
    }
    let effectiveLevel = resolveActionLevel(tier, action.defaultAutonomy, input.sessionLevel)

    if (effectiveLevel === 'observe') {
      return this.recordDenied(input, day, 'Session or action autonomy is observe-only', {
        simulatedPaper: simulatedPaperExecution, involvesMoney: isLiveMoney,
        currency: amountInfo?.currency ?? null, amount: amountInfo?.amount ?? null,
      })
    }

    // Said before the owner is asked: approving something that cannot be sent would be for nothing.
    if (leavesThisMac(tier) && this.deps.outboundGate?.getRuntimeMode(input.owner).liveWrites === false) {
      return this.recordDenied(input, day, '现在是「只看模式」，不会对外发出任何内容。切到「允许外发」后再试。', {
        simulatedPaper: simulatedPaperExecution, involvesMoney: isLiveMoney,
        currency: amountInfo?.currency ?? null, amount: amountInfo?.amount ?? null, resultReason: 'observe_mode',
      })
    }

    const redLines: string[] = []
    if (isLiveMoney) redLines.push('money_or_financial_order')
    if (writesOutside) redLines.push('business_write')

    let outboundIntentId: string | undefined
    let draftRequiresConfirmation = false
    if (this.deps.outboundGate) {
      const draft = this.createDraft(this.deps.outboundGate, install, action, { caller: input.caller, args: input.args, amount: amountInfo }, effectiveLevel)
      outboundIntentId = draft.idempotencyKey
      const isExternalOrMoney = isLiveMoney || writesOutside
      const resolved = resolveDraftConfirmation(draft, effectiveLevel, redLines, { isExternalOrMoney, simulatedPaperExecution })
      effectiveLevel = resolved.effectiveLevel
      draftRequiresConfirmation = resolved.requiresHumanConfirmation
    }

    if (effectiveLevel === 'observe') {
      this.rejectDraftIfPending(input.owner, outboundIntentId)
      return this.recordDenied(input, day, 'OutboundGate policy restricts this action to observe-only', {
        simulatedPaper: simulatedPaperExecution, involvesMoney: isLiveMoney,
        currency: amountInfo?.currency ?? null, amount: amountInfo?.amount ?? null,
      })
    }

    const needsHumanConfirmation =
      isLiveMoney || effectiveLevel === 'ask' || effectiveLevel === 'draft' || draftRequiresConfirmation

    if (needsHumanConfirmation) {
      const log = this.deps.storage.recordAction({
        owner: input.owner, appId: input.appId, actionId: input.actionId, caller: input.caller,
        outcome: 'pending_owner_approval', simulatedPaper: simulatedPaperExecution, involvesMoney: isLiveMoney,
        currency: amountInfo?.currency ?? null, amount: amountInfo?.amount ?? null, day,
        outboundIntentId: outboundIntentId ?? null, installationId: install.installationId,
        snapshotSha256: install.snapshotSha256, args: { ...input.args },
        result: { redLines, requiresExplicitConfirmation: true }, nowMs: this.now(),
      })
      return {
        actionLogId: log.actionLogId, outcome: 'pending_owner_approval', simulatedPaperExecution,
        ...(outboundIntentId ? { outboundIntentId } : {}), redLines, asks: describeRequest(action, input.args, amountInfo),
        reason: isLiveMoney ? 'Monetary actions always require explicit human confirmation' : 'Action awaiting owner confirmation',
      }
    }

    // Cancellable auto_undo scheduling for ALL mutating actions (including local_state) (H8):
    if (effectiveLevel === 'auto_undo' && action.kind !== 'read') {
      const windowMs = Math.max(10, this.deps.autoUndoWindowMs ?? DEFAULT_AUTO_UNDO_WINDOW_MS)
      const undoDeadlineMs = this.now() + windowMs
      const log = this.deps.storage.recordAction({
        owner: input.owner, appId: input.appId, actionId: input.actionId, caller: input.caller,
        outcome: 'scheduled_auto_undo', simulatedPaper: simulatedPaperExecution, involvesMoney: isLiveMoney,
        currency: amountInfo?.currency ?? null, amount: amountInfo?.amount ?? null, day,
        outboundIntentId: outboundIntentId ?? null, undoDeadlineMs, installationId: install.installationId,
        snapshotSha256: install.snapshotSha256, args: { ...input.args },
        result: { undoDeadlineMs, cancellable: true }, nowMs: this.now(),
      })
      this.armUndoTimer(input.owner, input.appId, log.actionLogId, windowMs)

      return {
        actionLogId: log.actionLogId,
        outcome: 'scheduled_auto_undo',
        simulatedPaperExecution,
        ...(outboundIntentId ? { outboundIntentId } : {}),
        undoDeadlineMs,
        redLines,
        reason: `Scheduled for execution after ${windowMs}ms cancellable undo window`,
      }
    }

    // B1 / #2: Atomically insert `'executing'` row with process lease BEFORE awaiting dispatch!
    const execLog = this.deps.storage.recordAction({
      owner: input.owner, appId: input.appId, actionId: input.actionId, caller: input.caller,
      outcome: 'executing', simulatedPaper: simulatedPaperExecution, involvesMoney: isLiveMoney,
      currency: amountInfo?.currency ?? null, amount: amountInfo?.amount ?? null, day,
      outboundIntentId: outboundIntentId ?? null, installationId: install.installationId,
      snapshotSha256: install.snapshotSha256, args: { ...input.args },
      result: makeExecutionLease(this.gateId, this.now()),
      nowMs: this.now(),
    })

    return this.runExecutingDispatch({
      owner: input.owner,
      actionLogId: execLog.actionLogId,
      install,
      action,
      outboundIntentId,
      meta: {
        actionLogId: execLog.actionLogId, appId: install.appId, actionId: action.id, snapshotSha256: install.snapshotSha256, args: input.args,
        caller: input.caller, approvedByOwner: false, simulatedPaperExecution,
        ...(amountInfo ? { authorizedAmount: amountInfo.amount } : {}),
      },
      acknowledgedRedLines: true,
      day,
      reservedAmount: amountInfo?.amount ?? null,
      redLines,
    })
  }

  async cancelScheduledUndo(owner: string, appId: string, actionLogId: string): Promise<InvokeDirectoryAppActionResult> {
    this.assertOwnerScope(owner)
    const entry = this.deps.storage.getAction(owner, actionLogId)
    if (!entry || entry.appId !== appId) {
      throw new OutboundError(404, 'invalid_state', `Unknown app action '${actionLogId}'`)
    }
    const timer = this.pendingUndoTimers.get(actionLogId)
    if (timer) {
      clearTimeout(timer)
      this.pendingUndoTimers.delete(actionLogId)
    }
    // Atomically claim scheduled_auto_undo -> denied BEFORE touching gate or reporting cancelled!
    const claimedCancel = this.deps.storage.claimActionOutcome(
      owner, appId, actionLogId, 'scheduled_auto_undo', 'denied',
      { result: { cancelledDuringUndoWindow: true } },
    )
    if (!claimedCancel) {
      const inFlight = this.inFlightExecutions.get(actionLogId)
      if (inFlight) {
        const settled = await inFlight
        return { ...settled, reason: settled.reason ?? 'Action already entered execution before cancellation' }
      }
      const latest = this.deps.storage.getAction(owner, actionLogId) ?? entry
      return {
        actionLogId: latest.actionLogId,
        outcome: latest.outcome === 'executing' ? 'denied' : latest.outcome,
        simulatedPaperExecution: latest.simulatedPaper,
        ...(latest.outboundIntentId ? { outboundIntentId: latest.outboundIntentId } : {}),
        data: latest.result,
        reason: latest.outcome === 'executing' ? 'Action execution was interrupted' : 'Action is no longer in the cancellable undo window',
      }
    }
    this.rejectDraftIfPending(owner, entry.outboundIntentId)
    return {
      actionLogId,
      outcome: 'denied',
      simulatedPaperExecution: entry.simulatedPaper,
      ...(entry.outboundIntentId ? { outboundIntentId: entry.outboundIntentId } : {}),
      reason: 'Cancelled by owner during auto_undo window',
    }
  }

  private async commitScheduledUndo(owner: string, appId: string, actionLogId: string): Promise<InvokeDirectoryAppActionResult | null> {
    const entry = this.deps.storage.getAction(owner, actionLogId)
    if (!entry || entry.appId !== appId || entry.outcome !== 'scheduled_auto_undo') return null

    const executionDay = this.today()
    const install = this.deps.storage.getInstall(owner, appId)
    const action = install?.manifest.actions.find((a) => a.id === entry.actionId)

    // Atomically claim scheduled_auto_undo -> executing with process lease BEFORE awaiting dispatch!
    if (!this.deps.storage.claimActionOutcome(
      owner, appId, actionLogId, 'scheduled_auto_undo', 'executing',
      { day: executionDay, result: makeExecutionLease(this.gateId, this.now()) },
    )) {
      return null
    }

    if (!install || !install.enabled || !action) {
      const reason = 'App or action disabled before undo deadline'
      this.rejectDraftIfPending(owner, entry.outboundIntentId)
      this.deps.storage.updateActionOutcome(owner, actionLogId, 'denied', { reason }, { day: executionDay, expectedOutcome: 'executing' })
      return { actionLogId, outcome: 'denied', simulatedPaperExecution: entry.simulatedPaper, reason }
    }
    if (hasActionSnapshotDrifted(entry, install)) {
      const reason = 'App snapshot changed or unbound since action was scheduled; re-request required'
      this.rejectDraftIfPending(owner, entry.outboundIntentId)
      this.deps.storage.updateActionOutcome(owner, actionLogId, 'denied', { reason }, { day: executionDay, expectedOutcome: 'executing' })
      return { actionLogId, outcome: 'denied', simulatedPaperExecution: entry.simulatedPaper, reason }
    }
    const tier = classifyAction(install, action)
    const unresolved = tier.writesOutside ? this.deps.storage.findUnresolvedAction(owner, appId, entry.actionId, tier.money) : null
    if (unresolved) {
      const reason = unresolvedReason(unresolved)
      this.rejectDraftIfPending(owner, entry.outboundIntentId)
      this.deps.storage.updateActionOutcome(owner, actionLogId, 'denied', { reason }, { day: executionDay, expectedOutcome: 'executing' })
      return { actionLogId, outcome: 'denied', simulatedPaperExecution: entry.simulatedPaper, reason }
    }
    if (entry.amount !== null && action.monetary.maxDailyAmount !== undefined) {
      const spentWithSelf = this.deps.storage.getDailyMonetarySpend(owner, appId, executionDay, {
        mode: entry.simulatedPaper ? 'paper' : 'live',
        includePending: false,
        ...(entry.currency ? { currency: entry.currency } : {}),
      })
      if (spentWithSelf > action.monetary.maxDailyAmount) {
        const reason = `Daily spend limit exceeded upon undo execution (${spentWithSelf} > ${action.monetary.maxDailyAmount})`
        this.rejectDraftIfPending(owner, entry.outboundIntentId)
        this.deps.storage.updateActionOutcome(owner, actionLogId, 'denied', { reason }, { day: executionDay, expectedOutcome: 'executing' })
        return { actionLogId, outcome: 'denied', simulatedPaperExecution: entry.simulatedPaper, reason }
      }
    }

    return this.runExecutingDispatch({
      owner,
      actionLogId,
      install,
      action,
      outboundIntentId: entry.outboundIntentId ?? undefined,
      meta: {
        actionLogId: entry.actionLogId, appId: install.appId, actionId: action.id, snapshotSha256: install.snapshotSha256, args: entry.args,
        caller: entry.caller, approvedByOwner: false, simulatedPaperExecution: entry.simulatedPaper,
        ...(entry.amount !== null ? { authorizedAmount: entry.amount } : {}),
      },
      acknowledgedRedLines: true,
      day: executionDay,
      reservedAmount: entry.amount,
    })
  }

  async decidePendingAction(input: {
    readonly owner: string
    readonly appId: string
    readonly actionLogId: string
    readonly decision: 'approve' | 'reject'
    readonly acknowledgedRedLines?: boolean
  }): Promise<InvokeDirectoryAppActionResult> {
    this.assertOwnerScope(input.owner)
    const entry = this.deps.storage.getAction(input.owner, input.actionLogId)
    if (!entry || entry.appId !== input.appId) {
      throw new OutboundError(404, 'invalid_state', `Unknown app action '${input.actionLogId}'`)
    }
    if (entry.outcome === 'scheduled_auto_undo' && input.decision === 'reject') {
      return this.cancelScheduledUndo(input.owner, input.appId, input.actionLogId)
    }
    if (entry.outcome === 'executing') {
      const inFlight = this.inFlightExecutions.get(input.actionLogId)
      if (inFlight) return inFlight
      if (isBeingRun(entry.result)) {
        throw new OutboundError(409, 'invalid_state', 'Action is currently executing in another active host instance')
      }
      const settled = this.settle(() => this.deps.storage.settleInterruptedAction(entry))
      return {
        actionLogId: entry.actionLogId,
        outcome: settled?.outcome === 'unknown' ? 'unknown' : 'denied',
        simulatedPaperExecution: entry.simulatedPaper,
        ...(entry.outboundIntentId ? { outboundIntentId: entry.outboundIntentId } : {}),
        reason: 'Action execution was interrupted',
      }
    }
    if (entry.outcome !== 'pending_owner_approval') {
      return {
        actionLogId: entry.actionLogId,
        outcome: entry.outcome,
        simulatedPaperExecution: entry.simulatedPaper,
        ...(entry.outboundIntentId ? { outboundIntentId: entry.outboundIntentId } : {}),
        data: entry.result,
      }
    }

    // #10: Allow rejecting a pending action even if the app was disabled or action removed from manifest, freeing spend reservation!
    if (input.decision === 'reject') {
      const claimed = this.deps.storage.claimActionOutcome(
        input.owner, input.appId, input.actionLogId, 'pending_owner_approval', 'denied',
        { result: { rejectedByOwner: true } },
      )
      if (!claimed) {
        const inFlight = this.inFlightExecutions.get(input.actionLogId)
        if (inFlight) return inFlight
        const latest = this.deps.storage.getAction(input.owner, input.actionLogId) ?? entry
        return {
          actionLogId: latest.actionLogId,
          outcome: latest.outcome === 'executing' ? 'denied' : latest.outcome,
          simulatedPaperExecution: latest.simulatedPaper,
          data: latest.result,
        }
      }
      this.rejectDraftIfPending(input.owner, entry.outboundIntentId)
      return {
        actionLogId: entry.actionLogId, outcome: 'denied', simulatedPaperExecution: entry.simulatedPaper,
        ...(entry.outboundIntentId ? { outboundIntentId: entry.outboundIntentId } : {}), reason: 'Rejected by owner',
      }
    }

    const install = this.deps.storage.getInstall(input.owner, input.appId)
    if (!install || !install.enabled) throw new OutboundError(409, 'invalid_state', 'Application is no longer active')
    const action = install.manifest.actions.find((a) => a.id === entry.actionId)
    if (!action) throw new OutboundError(409, 'invalid_state', 'Action no longer declared by application')

    if (entry.involvesMoney && input.acknowledgedRedLines !== true) {
      throw new OutboundError(400, 'invalid_state', 'Monetary action approval requires acknowledgedRedLines=true')
    }

    const tier = classifyAction(install, action)
    const unresolved = tier.writesOutside ? this.deps.storage.findUnresolvedAction(input.owner, input.appId, entry.actionId, tier.money) : null
    if (unresolved) throw new OutboundError(409, 'invalid_state', unresolvedReason(unresolved))
    if (tier.money && !entry.involvesMoney) {
      throw new OutboundError(409, 'invalid_state', 'This action now counts as moving money; request it again')
    }

    if (hasActionSnapshotDrifted(entry, install)) {
      const reason = 'App snapshot changed or unbound since action was requested; re-request required'
      this.deps.storage.claimActionOutcome(
        input.owner, input.appId, input.actionLogId, 'pending_owner_approval', 'denied',
        { result: { reason } },
      )
      this.rejectDraftIfPending(input.owner, entry.outboundIntentId)
      return { actionLogId: entry.actionLogId, outcome: 'denied', simulatedPaperExecution: entry.simulatedPaper, reason }
    }

    const executionDay = this.today()
    // Atomically check execution-day spend AND claim `pending_owner_approval -> executing` synchronously before awaiting!
    if (entry.amount !== null && action.monetary.maxDailyAmount !== undefined) {
      const executedOnExecutionDay = this.deps.storage.getDailyMonetarySpend(input.owner, input.appId, executionDay, {
        mode: entry.simulatedPaper ? 'paper' : 'live',
        includePending: false,
        ...(entry.currency ? { currency: entry.currency } : {}),
      })
      if (executedOnExecutionDay + entry.amount > action.monetary.maxDailyAmount) {
        const reason = `Daily spend limit exceeded upon approval (${executedOnExecutionDay + entry.amount} > ${action.monetary.maxDailyAmount})`
        this.deps.storage.claimActionOutcome(
          input.owner, input.appId, input.actionLogId, 'pending_owner_approval', 'denied',
          { day: executionDay, result: { reason } },
        )
        this.rejectDraftIfPending(input.owner, entry.outboundIntentId)
        return { actionLogId: entry.actionLogId, outcome: 'denied', simulatedPaperExecution: entry.simulatedPaper, reason }
      }
    }

    const claimedExec = this.deps.storage.claimActionOutcome(
      input.owner, input.appId, input.actionLogId, 'pending_owner_approval', 'executing',
      { day: executionDay, result: makeExecutionLease(this.gateId, this.now()) },
    )
    if (!claimedExec) {
      const inFlight = this.inFlightExecutions.get(input.actionLogId)
      if (inFlight) return inFlight
      const latest = this.deps.storage.getAction(input.owner, input.actionLogId) ?? entry
      return {
        actionLogId: latest.actionLogId,
        outcome: latest.outcome === 'executing' ? 'denied' : latest.outcome,
        simulatedPaperExecution: latest.simulatedPaper,
        ...(latest.outboundIntentId ? { outboundIntentId: latest.outboundIntentId } : {}),
        data: latest.result,
      }
    }

    return this.runExecutingDispatch({
      owner: input.owner,
      actionLogId: entry.actionLogId,
      install,
      action,
      outboundIntentId: entry.outboundIntentId ?? undefined,
      meta: {
        actionLogId: entry.actionLogId, appId: install.appId, actionId: action.id, snapshotSha256: install.snapshotSha256, args: entry.args,
        caller: entry.caller, approvedByOwner: true, simulatedPaperExecution: entry.simulatedPaper,
        ...(entry.amount !== null ? { authorizedAmount: entry.amount } : {}),
      },
      acknowledgedRedLines: Boolean(input.acknowledgedRedLines || !entry.involvesMoney),
      day: executionDay,
      reservedAmount: entry.amount,
    })
  }

  /** `appId` is the process that asked, never something it said. */
  sendWrite(appId: string, request: AppWriteRequest): Promise<unknown> {
    return this.executor.sendWrite(this.deps.owner ?? '', appId, request)
  }

  close(): void {
    this.closed = true
    this.executor.close()
    for (const timer of this.pendingUndoTimers.values()) clearTimeout(timer)
    this.pendingUndoTimers.clear()
    this.pendingDispatchMeta.clear()
    this.lastWorkerResult.clear()
  }
}
