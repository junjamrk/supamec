import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { chiefSpecId } from '../harness/chief-spec.ts'
import type { HarnessStore } from '../harness/store.ts'
import { ChiefSpecError } from './dispatch.ts'

export const mainSessionPrefix = 'chief_main_'

// A follow-up is visible on its own. Only an owner question selects the next execution thread.
export function mainQuestion(input: { mainConversation?: boolean; sessionId?: string; question: string }, summarizing?: boolean) {
  if (input.mainConversation) return input.question.trim()
  return summarizing && input.sessionId?.startsWith(mainSessionPrefix) ? '' : null
}

export function mainRevision(store: HarnessStore, owner: string): number {
  const current = store.specRevisions.latest(owner, chiefSpecId(owner))
  if (!current) throw new ChiefSpecError(409, 'Chief has no active configuration')
  return current.revision
}

// An execution thread belongs to one configuration. The owner's visible history spans revisions.
// A retried request that was in flight when the Core stopped continues on its own thread.
export function mainThread(
  db: DatabaseSync, store: HarnessStore, owner: string, revision: number, requestId: string,
  prior = store.getDurableRequest(owner, 'chief_ask', requestId),
): string {
  const prefix = `${mainSessionPrefix}${chiefSpecId(owner)}_${revision}_`
  const last = db.prepare(`SELECT status, session_id, request_id FROM durable_requests
    WHERE owner=? AND scope='chief_ask' AND main_question <> '' ORDER BY rowid DESC LIMIT 1`).get(owner)
  const id = typeof last?.session_id === 'string' && last.session_id.startsWith(prefix) ? last.session_id : undefined
  if (prior && (prior.status !== 'in_flight' || last?.status !== 'in_flight' || last.request_id !== requestId || prior.sessionId !== id)) {
    throw new ChiefSpecError(409, 'Start a new Chief request')
  }
  if (id && (last?.status === 'completed' || prior)) {
    const session = store.getSession(id)
    const run = session && store.getRun(session.runId)
    if (session && run && run.state !== 'stopped' && !run.outboxFrozen && session.state !== 'stopped') {
      if (session.state !== 'waiting') throw new ChiefSpecError(409, 'Chief is still working on a previous request')
      return id
    }
    // Startup recovery stops a new internal thread when the Core died before its first prompt was written.
    if (prior && session?.state === 'stopped' && session.runtimeId === 'internal'
      && run?.owner === owner && run.state === 'stopped' && !run.outboxFrozen
      && store.latestSessionEvent(run.runId, id, 'recovery.stopped') && !store.hasResumableTranscript(id)) {
      return prefix + randomUUID()
    }
    if (prior) return id
  }
  return prefix + createHash('sha256').update(requestId).digest('hex').slice(0, 24)
}
