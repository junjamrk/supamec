import type { AppActionLedgerEntry } from './app-action-ledger.ts'
import { refusedByServer, type ObservedWrite } from './app-outbound-writes.ts'

export interface PendingDispatchMeta {
  readonly actionLogId: string
  readonly appId: string
  readonly actionId: string
  /** The version of the app this action was approved for. */
  readonly snapshotSha256: string
  readonly args: Readonly<Record<string, unknown>>
  readonly caller: 'app_ui' | 'chief' | 'app_worker'
  readonly approvedByOwner: boolean
  readonly simulatedPaperExecution: boolean
  readonly authorizedAmount?: number
}

/** `denied` is only for an execution that is known to have changed nothing outside. */
export interface ExecutionResult {
  readonly outcome: 'executed' | 'denied' | 'unknown'
  readonly data?: unknown
  readonly error?: string
}

export type WorkerReply =
  | { readonly kind: 'done'; readonly data: unknown }
  | { readonly kind: 'refused'; readonly data?: unknown; readonly error: string }
  /** It timed out or its process ended. */
  | { readonly kind: 'silent'; readonly error: string }

/**
 * Settles one execution on what Core saw leave the machine. The worker's account can add a cost, never remove one:
 * a request that was sent and not clearly refused by the server stays open until the owner knows.
 */
export function settleExecution(reply: WorkerReply, observed: ObservedWrite, movesPaperMoney: boolean): ExecutionResult {
  const data = reply.kind === 'silent' || reply.data === undefined ? {} : { data: reply.data }
  const error = reply.kind === 'done' ? undefined : reply.error
  if (observed.state === 'waiting' || observed.state === 'unanswered') {
    return { outcome: 'unknown', ...data, error: `The request was sent and no answer came back. ${error ?? ''}`.trim() }
  }
  if (reply.kind === 'done') return { outcome: 'executed', ...data }
  if (observed.state === 'answered' && !refusedByServer(observed.statusCode)) {
    return { outcome: 'unknown', ...data, error: `The server answered ${observed.statusCode}, but the app did not confirm the result. ${error}` }
  }
  // A paper book lives in the app's own storage, so an app that went silent may still have changed it.
  return { outcome: reply.kind === 'silent' && movesPaperMoney ? 'unknown' : 'denied', ...data, error }
}

export function unresolvedReason(entry: AppActionLedgerEntry): string {
  const amount = entry.amount === null ? '' : ` (${entry.amount} ${entry.currency ?? ''})`
  return `An earlier '${entry.actionId}'${amount} was sent and its outcome is unknown. Check the account, settle that one first (action ${entry.actionLogId}), then ask again`
}
