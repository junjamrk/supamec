import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { chiefSpecId } from '../harness/chief-spec.ts'
import { namesNoAgent } from '../harness/agent-binding.ts'
import { isSensitivityPermitted } from '../harness/schema.ts'
import type { HarnessSession } from '../harness/schema.ts'
import type { HarnessStore } from '../harness/store/harness-store.ts'
import type { WakeupQueueItem } from '../harness/store/types.ts'
import type { SensitivityLevel } from '../tools/registry.ts'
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
  /** The thread holds text its agent may no longer read, so the next question starts another. */
  outgrown: (session: HarnessSession) => boolean = () => false,
): string {
  const prefix = `${mainSessionPrefix}${chiefSpecId(owner)}_${revision}_`
  const last = db.prepare(`SELECT status, session_id, request_id FROM durable_requests
    WHERE owner=? AND scope='chief_ask' AND main_question <> '' ORDER BY rowid DESC LIMIT 1`).get(owner)
  const id = typeof last?.session_id === 'string' && last.session_id.startsWith(prefix) ? last.session_id : undefined
  if (prior && (prior.status !== 'in_flight' || last?.status !== 'in_flight' || last.request_id !== requestId || prior.sessionId !== id)) {
    throw new ChiefSpecError(409, 'Start a new Chief request')
  }
  // A turn that failed ended, so the next question continues its thread.
  if (id && (last?.status === 'completed' || last?.status === 'failed' || prior)) {
    const session = store.getSession(id)
    const run = session && store.getRun(session.runId)
    if (session && run && run.state !== 'stopped' && !run.outboxFrozen && session.state !== 'stopped') {
      if (session.state === 'waiting') {
        if (!outgrown(session)) return id
      } else if (last?.status !== 'failed') throw new ChiefSpecError(409, 'Chief is still working on a previous request')
    }
    // Startup recovery stops a new internal thread when the Core died before its first prompt was written.
    if (prior && session?.state === 'stopped' && namesNoAgent(session.runtimeId)
      && run?.owner === owner && run.state === 'stopped' && !run.outboxFrozen
      && store.latestSessionEvent(run.runId, id, 'recovery.stopped')
      && !store.loadTranscript(id).some(row => row.createdAt >= prior.createdAt)) {
      return prefix + randomUUID()
    }
    if (prior) return id
  }
  return prefix + createHash('sha256').update(requestId).digest('hex').slice(0, 24)
}

/**
 * What the owner still sees of earlier threads, for a new one to start from: changed settings or a stopped run
 * begin a new thread, never a new conversation. Exchanges above the new thread's ceiling stay behind.
 */
export function carriedConversation(db: DatabaseSync, store: HarnessStore, owner: string, ceiling: SensitivityLevel) {
  const rows = db.prepare(`SELECT session_id, main_question, json_extract(response_json, '$.answer') AS answer, created_at, updated_at
    FROM durable_requests WHERE owner=? AND scope='chief_ask' AND main_question IS NOT NULL AND status='completed'
    ORDER BY rowid DESC LIMIT 10`).all(owner)
  const messages: { role: 'user' | 'assistant'; content: string; at: number }[] = []
  const taints: { sensitivity: SensitivityLevel; tags: readonly string[] }[] = []
  for (const row of rows.reverse()) {
    const source = store.getSession(String(row.session_id))
    if (!source || typeof row.answer !== 'string' || !isSensitivityPermitted(source.maxSensitivity, ceiling)) continue
    taints.push({ sensitivity: source.maxSensitivity, tags: source.taintTags })
    if (row.main_question) messages.push({ role: 'user', content: String(row.main_question).slice(0, 4000), at: Number(row.created_at) })
    messages.push({ role: 'assistant', content: row.answer.slice(0, 4000), at: Number(row.updated_at) })
  }
  return { messages, taints }
}

/**
 * Puts finished assistants' own results in the conversation without running the chief, for a chief on a
 * subscription the owner has not enabled for unattended work.
 */
export function postChildResults(
  store: HarnessStore, owner: string, session: HarnessSession, wakeups: readonly WakeupQueueItem[], requestId: string, nowMs: number,
): string | undefined {
  const lines = wakeups.flatMap(({ kind, payload, sourceSessionId }) => {
    if (kind !== 'child_completed' && kind !== 'child_blocked') return []
    const specId = sourceSessionId ? store.getSession(sourceSessionId)?.agentSpecId : undefined
    const name = (specId && store.getAgentSpec(specId, { includeDeleted: true })?.name) || '助手'
    const { summary, reason } = (payload ?? {}) as { summary?: unknown; reason?: unknown }
    const detail = [summary, reason].find(text => typeof text === 'string' && text.trim())
    return [`${name}${kind === 'child_completed' ? '已完成' : '停下了'}${detail ? `：${String(detail).trim()}` : ''}`]
  })
  if (!lines.length || store.getDurableRequest(owner, 'chief_ask', requestId)) return undefined
  const answer = lines.join('\n')
  store.runInTransaction(() => {
    store.appendTranscriptMessage(session.sessionId, { role: 'assistant', content: answer }, nowMs)
    store.upsertDurableRequest({
      owner, scope: 'chief_ask', requestId, status: 'completed', sessionId: session.sessionId, nowMs,
      responseJson: JSON.stringify({ answer, citations: [] }),
      ...(session.sessionId.startsWith(mainSessionPrefix) ? { mainQuestion: '' } : {}),
    })
  })
  return answer
}
