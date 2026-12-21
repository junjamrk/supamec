import { parseGroundedDeadline, type ChatLine, type ChatScope } from '../derive/chat-intake.ts'
import type { Store } from '../storage/store.ts'
import { detailRequest } from './conversation.ts'
import type { ReadingContext, ReadingModels } from './models.ts'
import type { ReadingWork, WorkBatch } from './work.ts'
import { validHeading } from './window.ts'

export async function readDetail(
  store: Store, work: ReadingWork, scope: ChatScope, job: WorkBatch, line: ChatLine,
  models: ReadingModels, context: ReadingContext, recheck: () => Promise<boolean>, now: () => number,
) {
  const entry = work.get(job, line.id)
  if (!entry?.judgment) return work.wait(job, 'permission')
  const author = store.archive.forAccount(line.id, scope)
  const draft = job.lane === 'live' && !line.own && author?.authorKind === 'human' &&
    entry.direct === 1 && entry.judgment.should_speak && !scope.observeOnly
  const task = store.chats.atAnchor(job.scope, job.version, line.id)
  if (job.lane === 'history' && (!task || task.signal.kind === 'resolution' ||
    store.chats.signals(job.scope, job.version, task.signal.item).some(row => row.signal.kind === 'resolution'))) {
    work.resolved(job, line.id, now())
    return
  }
  const result = await models.extract(detailRequest(line, draft), context)
  if (result.status === 'unavailable') {
    if (result.reason === 'permission') await recheck()
    return work.wait(job, result.reason)
  }
  if (!await recheck()) return work.wait(job, 'permission')
  const { summary, quote, dueAt, replyText } = result.answers
  const at = now()
  if (!line.text.includes(quote) || (!draft && replyText) || !validHeading(store, line.id, summary, at)) {
    return work.wait(job, 'invalid_response')
  }
  store.transaction(() => {
    const saved = store.chats.atAnchor(job.scope, job.version, line.id)
    if (saved && saved.signal.kind !== 'resolution') {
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
    work.finishStage(job, 'deep', at, result.call)
  })
  if (draft && author && replyText && context.stillAllowed?.()) {
    const published = await store.context.services.readingDraft?.({
      owner: scope.owner, connector: scope.connector, member: scope.sessionOwner, stream: scope.stream,
      version: job.version, event: line.id, rev: author.rev, replyText,
      model: result.usage.model, needsOwner: entry.judgment.needs_owner,
    })
    if (published) store.rawDb.prepare('UPDATE reading_items SET notified_at=?,draft=? WHERE scope=? AND version=? AND event=? AND rules IS NULL')
      .run(now(), published, job.scope, job.version, line.id)
  }
}
