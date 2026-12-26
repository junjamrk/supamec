import type { ScopedAutoAuthorityFact } from '../contracts/plan-to-nine.ts'
import { ShadowAutonomyCalibrator } from '../policy/shadow-calibration.ts'
import { verifyEvidenceQuotes } from './decision.ts'
import { taskPermit, taskTrigger } from './task-gate.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { parseGroundedDeadline, type ChatLine, type ChatScope } from '../derive/chat-intake.ts'
import type { Store } from '../storage/store.ts'
import { detailRequest, extractQuoted } from './conversation.ts'
import type { ReadingContext, ReadingModels } from './models.ts'
import type { TwinContext } from './twin.ts'
import type { ReadingWork, WorkBatch, WorkItem } from './work.ts'
import { validHeading } from './window.ts'

export async function readDetail(
  store: Store, work: ReadingWork, scope: ChatScope, job: WorkBatch, line: ChatLine,
  models: ReadingModels, context: ReadingContext, recheck: () => Promise<boolean>, now: () => number,
  background: (entry: WorkItem) => Promise<{
    twin: TwinContext
    claimRevisions: Record<string, string>
    scopedFacts?: readonly ScopedAutoAuthorityFact[]
    untrusted: boolean
    current: () => boolean
  }>,
) {
  const entry = work.get(job, line.id)
  if (!entry?.judgment) return work.wait(job, 'permission')
  const author = store.archive.forAccount(line.id, scope)
  const speak = job.lane === 'live' && !line.own && author?.authorKind === 'human' &&
    entry.direct === 1 && entry.judgment.should_speak && !scope.observeOnly
  const sessionLevel = scope.session
    ? new SessionPreferences(store.rawDb).list(scope.owner).get(scope.session)?.level ?? null
    : null
  // Major #14 fix: Sample `observe` turns BEFORE deciding whether to draft so E4 shadow
  // calibration can record budget-guarded shadow drafts without ever creating outbound intents!
  const shadowObserveSample = Boolean(
    speak
    && sessionLevel === 'observe'
    && scope.session
    && new ShadowAutonomyCalibrator(store.rawDb).shouldSample({
      owner: scope.owner,
      sessionId: scope.session,
      inboundEventId: line.id,
      level: 'observe',
      nowMs: now(),
    }),
  )
  const draft = speak && (sessionLevel !== 'observe' || shadowObserveSample)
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
  const outdated = () => permit && !permit.current() ? work.wait(job, 'prerequisite') : work.outdated(job)
  if (!stillAllowed()) return outdated()
  const result = await extractQuoted(models, detailRequest(line, material?.twin ?? false), line.text, { ...context, stillAllowed })
  if (result.status === 'unavailable') {
    if (result.reason !== 'permission') return work.wait(job, result.reason)
    await recheck()
    return outdated()
  }
  if (!await recheck() || !stillAllowed()) return outdated()
  const { summary, quote, dueAt, replyText } = result.answers
  const at = now()
  const quoteValid = verifyEvidenceQuotes(
    [{ itemId: line.id, sourceRef: line.id, text: line.text, trusted: !(material?.untrusted) }],
    [{ itemId: line.id, quote }],
  ).valid
  // Without the words that show it, a title or a deadline is not taken over. The matter keeps the message as its title,
  // and a reply still reaches the owner, who reads both before anything is sent.
  const heading = quoteValid && validHeading(store, line.id, summary, at)
  if ((!draft && replyText) || !heading && !(draft && replyText)) return work.wait(job, 'invalid_response')
  if (heading) store.transaction(() => {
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
  if (material && author && replyText) {
    const trigger = permit ? taskTrigger(store, author, permit.ticket, permit.completed, scope) : author
    const ticket = permit && { ...permit.ticket, completion: trigger.id === author.id ? undefined : trigger.id }
    const published = !stillAllowed() ? null : await store.context.services.readingDraft?.({
      owner: scope.owner, connector: scope.connector, member: scope.sessionOwner, stream: scope.stream,
      version: job.version, event: trigger.id, rev: trigger.rev, receivedAt: entry.received, replyText, task: ticket,
      replyRisk: heading ? result.answers.replyRisk : 'unsure', settles: heading && result.answers.settles,
      claimRevisions: material.claimRevisions,
      scopedFacts: material.scopedFacts,
      ...(shadowObserveSample ? { shadowOnly: true } : {}),
      untrusted: material.untrusted, stillAllowed, model: result.usage.model, needsOwner: entry.judgment.needs_owner,
    })
    if (permit && !permit.current()) return work.wait(job, 'prerequisite')
    // The reply was refused, so the message has no answer yet. It is asked about again, or shown as not read.
    if (published === null || !published && !stillAllowed()) return outdated()
    if (published) store.rawDb.prepare('UPDATE reading_items SET notified_at=?,draft=? WHERE scope=? AND version=? AND event=? AND rules IS NULL')
      .run(now(), published, job.scope, job.version, line.id)
  }
  work.finishStage(job, 'deep', at, result.call)
}
