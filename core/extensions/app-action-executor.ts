import type { AppActionManifest } from '../contracts/plan-to-nine.ts'
import { classifyAction } from './app-action-policy.ts'
import { settleExecution, unresolvedReason, type ExecutionResult, type PendingDispatchMeta, type WorkerReply } from './app-action-settlement.ts'
import { AppOutboundWrites, refusedByServer, type AppWriteRequest, type ObservedWrite } from './app-outbound-writes.ts'
import type { AppProcessHost } from './app-process-host.ts'
import { reachableHosts } from './app-process-spawn.ts'
import type { AppHostStorage, InstalledDirectoryAppRecord } from './app-storage.ts'

export type SendWrite = ConstructorParameters<typeof AppOutboundWrites>[0]

export interface AppActionExecutorDeps {
  readonly storage: AppHostStorage
  readonly processHost: AppProcessHost
  readonly sendWrite?: SendWrite
}

/** Runs one approved action in the app's process, with the right to send at most one request that changes something. */
export class AppActionExecutor {
  private readonly deps: AppActionExecutorDeps
  private readonly writes: AppOutboundWrites
  /** Actions whose request is out while the proxy still waits for the server. */
  private readonly awaitingAnswer = new Set<string>()

  constructor(deps: AppActionExecutorDeps) {
    this.deps = deps
    this.writes = new AppOutboundWrites(deps.sendWrite)
  }

  async execute(
    install: InstalledDirectoryAppRecord,
    action: AppActionManifest,
    meta: PendingDispatchMeta,
    outboundIntentId?: string,
  ): Promise<ExecutionResult> {
    if (!install.manifest.workerEntryPath) {
      return { outcome: 'denied', error: `Action '${action.id}' cannot execute: app '${install.appId}' has no workerEntryPath` }
    }
    const { owner, appId } = install
    const { writeDomains, money } = classifyAction(install, action)
    const grant = writeDomains.length === 0 ? undefined : this.writes.issue({
      owner, appId, domains: reachableHosts(writeDomains),
      // An earlier one may have become unknown since the owner approved this one.
      heldBack: () => {
        const unresolved = this.deps.storage.findUnresolvedAction(owner, appId, action.id, money)
        return unresolved && unresolvedReason(unresolved)
      },
      onSending: (sent) => {
        const row = this.deps.storage.getAction(owner, meta.actionLogId)
        this.deps.storage.updateActionOutcome(
          owner, meta.actionLogId, 'executing', { ...(row?.result as object | null), _sentWrite: sent }, { expectedOutcome: 'executing' },
        )
        this.awaitingAnswer.add(meta.actionLogId)
      },
      onSettled: (observed) => {
        this.awaitingAnswer.delete(meta.actionLogId)
        this.settleLateAnswer(owner, meta.actionLogId, observed)
      },
    })
    let reply: WorkerReply
    try {
      const { handled, data, reason } = await this.deps.processHost.invokeWorkerAction(appId, meta.snapshotSha256, action.id, meta.args, {
        caller: meta.caller,
        approvedByOwner: meta.approvedByOwner,
        simulatedPaperExecution: meta.simulatedPaperExecution,
        ...(meta.authorizedAmount !== undefined ? { authorizedAmount: meta.authorizedAmount } : {}),
        outboundIntentId,
      }, grant?.token)
      const refused = data && typeof data === 'object' && (data as { ok?: unknown }).ok === false
      if (!handled) reply = { kind: 'refused', error: reason ?? `Worker for '${appId}' did not handle action '${action.id}'` }
      else if (refused) reply = { kind: 'refused', data, error: String((data as { error?: unknown }).error ?? `Action '${action.id}' rejected by worker`) }
      else reply = { kind: 'done', data }
    } catch (err) {
      reply = { kind: 'silent', error: err instanceof Error ? err.message : String(err) }
    } finally {
      grant?.revoke()
    }
    return settleExecution(reply, grant?.observed() ?? { state: 'unused' }, meta.simulatedPaperExecution && meta.authorizedAmount !== undefined)
  }

  /** An answer that arrives after the worker was given up on still says what happened. */
  private settleLateAnswer(owner: string, actionLogId: string, observed: ObservedWrite): void {
    if (observed.state !== 'answered' && observed.state !== 'not_sent') return
    const happened = observed.state === 'answered' && observed.statusCode >= 200 && observed.statusCode < 300
    const refused = observed.state === 'not_sent' || refusedByServer(observed.statusCode)
    if (happened || refused) {
      this.deps.storage.updateActionOutcome(owner, actionLogId, happened ? 'executed' : 'denied', undefined, { expectedOutcome: 'unknown' })
    }
  }

  /** The server may still say what happened to this action. */
  awaitsAnswer(actionLogId: string): boolean {
    return this.awaitingAnswer.has(actionLogId)
  }

  sendWrite(owner: string, appId: string, request: AppWriteRequest): Promise<unknown> {
    return this.writes.redeem(owner, appId, request)
  }

  close(): void {
    this.writes.close()
  }
}
