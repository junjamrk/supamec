import { CorrectionError } from '../knowledge/correction.ts'
import { cancelBlocked, resumeTasks } from '../reading/task-gate.ts'
import type { Store } from '../storage/store.ts'
import type { ChatWorker } from '../derive/chat-worker.ts'
import { recordResponsibility } from './matter-obligations.ts'
import { isTerminalMatterStatus } from './matters-types.ts'
import { UnifiedMatterLedger } from './matters.ts'

interface Closure {
  store: Store
  chats?: Pick<ChatWorker, 'rewriteMatter' | 'resumeTasks'>
}

/** The owner says this is finished. What waited for it may go ahead. */
export function closeByOwner({ store, chats }: Closure, owner: string, id: string, nowMs: number) {
  const ledger = new UnifiedMatterLedger(store.rawDb, { nowMs: () => nowMs })
  if (!ledger.getMatter(owner, id)) throw new CorrectionError(404, 'Not found')
  const closed = ledger.resolveMatter({ owner, matterId: id, reason: 'completed', nowMs })
  if (chats) chats.resumeTasks(owner)
  else resumeTasks(store, owner, nowMs)
  return closed
}

/**
 * The owner takes back a close they made themselves. The source beside the matter supplies the state it returns to.
 * Where that source says it is finished, there is nothing to return to: a close read from a message is taken back
 * with `undo_progress`, and a merged change or a cancelled meeting stays closed.
 */
export function reopenByOwner({ store, chats }: Closure, owner: string, id: string, nowMs: number) {
  const ledger = new UnifiedMatterLedger(store.rawDb, { nowMs: () => nowMs })
  return store.transaction(() => {
    const matter = ledger.getMatter(owner, id)
    if (!matter) throw new CorrectionError(404, 'Not found')
    if (matter.status !== 'resolved' || matter.resolutionReason !== 'completed') throw new CorrectionError(409, 'Item changed')
    ledger.upsertMatter({ owner, matterId: matter.matterId, title: matter.title, status: 'pending_owner', nowMs })
    recordResponsibility(store.rawDb, store.personal, id, nowMs)
    chats?.rewriteMatter(owner, id)
    const reopened = ledger.getMatter(owner, id)!
    if (isTerminalMatterStatus(reopened.status)) throw new CorrectionError(409, 'Closed by its source')
    cancelBlocked(store, owner, nowMs)
    return { matter: reopened }
  })
}
