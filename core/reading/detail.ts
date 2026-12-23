import { taskPermit, taskTrigger } from './task-gate.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { parseGroundedDeadline, type ChatLine, type ChatScope } from '../derive/chat-intake.ts'
import type { Store } from '../storage/store.ts'
import { detailRequest } from './conversation.ts'
import type { ReadingContext, ReadingModels } from './models.ts'
import type { TwinContext } from './twin.ts'
import type { ReadingWork, WorkBatch, WorkItem } from './work.ts'
import { validHeading } from './window.ts'

export async function readDetail(
  store: Store, work: ReadingWork, scope: ChatScope, job: WorkBatch, line: ChatLine,
  models: ReadingModels, context: ReadingContext, recheck: () => Promise<boolean>, now: () => number,
  background: (entry: WorkItem) => Promise<{ twin: TwinContext; claimRevisions: Record<string, string>; untrusted: boolean; current: () => boolean }>,
) {
  const entry = work.get(job, line.id)
  if (!entry?.judgment) return work.wait(job, 'permission')
  const author = store.archive.forAccount(line.id, scope)
  const speak = job.lane === 'live' && !line.own && author?.authorKind === 'human' &&
    entry.direct === 1 && entry.judgment.should_speak && !scope.observeOnly
  const draft = speak && (!scope.session || new SessionPreferences(store.rawDb).list(scope.owner).get(scope.session)?.level !== 'observe')
  const task = store.chats.atAnchor(job.scope, job.version, line.id)
  if (job.lane === 'history' && (!task || task.signal.kind === 'resolution' ||
    store.chats.signals(job.scope, job.version, task.signal.item).some(row => row.signal.kind === 'resolution'))) {
    work.resolved(job, line.id, now())
    return
  }
  const bound = speak && task ? { scope: job.scope, version: job.version, item: task.signal.item, anchor: line.id } : undefined
  const permit = bound && await taskPermit(store, scope.owner, bound, now())
  if (bound && !permit) return work.wait(job, 'prerequisite')
  const material = draft ? await background(entry) : undefined
  const stillAllowed = () => (!permit || permit.current()) && (!material || material.current()) && context.stillAllowed?.() !== false
  const reason = () => permit && !permit.current() ? 'prerequisite' : 'permission'
  if (!stillAllowed()) return work.wait(job, reason())
  const result = await models.extract(detailRequest(line, material?.twin ?? false), { ...context, stillAllowed })
  if (result.status === 'unavailable') {
    if (result.reason === 'permission') await recheck()
    return work.wait(job, result.reason === 'permission' ? reason() : result.reason)
  }
  if (!await recheck() || !stillAllowed()) return work.wait(job, reason())
  const { summary, quote, dueAt, replyText } = result.answers
  const at = now()
  if (!line.text.includes(quote) || (!draft && replyText) || !validHeading(store, line.id, summary, at)) {
    return work.wait(job, 'invalid_response')
  }
  store.transaction(() => {
    const saved = store.chats.atAnchor(job.scope, job.version, line.id)
    if (saved && !saved.signal.progress && saved.signal.kind !== 'resolution') {
      const deadline = parseGroundedDeadline(line.at, line.text, dueAt, scope.timeZone)
      const signal = { ...saved.signal, summary, quote, dueAt: deadline.dueAt, dueBasis: deadline.basis }
      store.rawDb.prepare('UPDATE chat_signals SET data=? WHERE scope=? AND version=? AND item=? AND anchor=?')
        .run(JSON.stringify({ ...saved, signal }), job.scope, job.version, signal.item, line.id)
      const kind = signal.kind === 'commitment' ? 'commitment' : 'task'
      work.finding(job, { id: line.id, kind, summary, quote, related: null }, at, result.call)
      if (deadline.dueAt && deadline.basis !== 'inferred') {
        work.finding(job, { id: line.id, kind: 'deadline', summary, quote, related: null }, at, result.call)
      }
    }
  })
  if (material && author && replyText && stillAllowed()) {
    const trigger = permit ? taskTrigger(store, author, permit.ticket, permit.completed, scope) : author
    const ticket = permit && { ...permit.ticket, completion: trigger.id === author.id ? undefined : trigger.id }
    const published = await store.context.services.readingDraft?.({
      owner: scope.owner, connector: scope.connector, member: scope.sessionOwner, stream: scope.stream,
      version: job.version, event: trigger.id, rev: trigger.rev, receivedAt: entry.received, replyText, task: ticket,
      replyRisk: result.answers.replyRisk,
      claimRevisions: material.claimRevisions, untrusted: material.untrusted, stillAllowed, model: result.usage.model, needsOwner: entry.judgment.needs_owner,
    })
    if (permit && !permit.current()) return work.wait(job, 'prerequisite')
    if (published) store.rawDb.prepare('UPDATE reading_items SET notified_at=?,draft=? WHERE scope=? AND version=? AND event=? AND rules IS NULL')
      .run(now(), published, job.scope, job.version, line.id)
  }
  work.finishStage(job, 'deep', at, result.call)
}
