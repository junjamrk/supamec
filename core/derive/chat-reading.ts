import { cancelBlocked, resumeTasks, taskPermit } from '../reading/task-gate.ts'
import { saveRelation } from '../reading/task-relations.ts'
import { progressAction, subjectMatchScore } from '../reading/progress.ts'
import { consumeFollowUpTimer, dueFollowUps, followUpActive } from '../reading/follow-up.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { attributed, DecisionParts, type Adoption } from '../reading/decision-parts.ts'
import { DispatchEvidence, isReadingEcho, type ReadingReference } from '../reading/evidence.ts'
import { references } from '../reading/references.ts'
import { projectReading } from '../reading/projection.ts'
import { digestRequest, grounded, validHeading } from '../reading/window.ts'
import { isDeepStrictEqual } from 'node:util'
import { typedBySender } from '../sessions/reply-context.ts'
import { buildAutoScopedFacts, twinCards, twinPages, wakePages, wakeSources } from '../reading/twin.ts'
import { verifyEvidenceQuotes } from '../reading/decision.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { isNativeMatterVisible } from '../personal/matters-projection.ts'
import { formatOwnerRulesForPrompt, OwnerRulesStore } from '../policy/owner-rules.ts'
import { readDetail } from '../reading/detail.ts'
import type { ReadingContext } from '../reading/models.ts'
import { readJudgment } from '../reading/rubric.ts'
import { actionFrom, detailRequest, conversationRequest, decideConversation, embeddedDetail, type Subject } from '../reading/conversation.ts'
import type { Store } from '../storage/store.ts'
import { CHAT_FALLBACK_TITLE, degradeChatTitle, validateVerdict } from '../contract/validate.ts'
import type { LinkedSignal } from '../storage/chat-links.ts'
import { ruleItem } from '../rules/facts.ts'
import type { Change, Ref } from '../domain.ts'
import type { Clock, ModelPort } from '../ports.ts'
import { artifactEvidence, artifactSensitivity, readingLine } from '../reading/artifacts.ts'
import type { Candidates, ReadingWork, WorkBatch, WorkItem } from '../reading/work.ts'
import type { SavedChatSignal } from '../storage/chat-intake.ts'
import { sameProject, type CrossRoomChats, type ChatLane as Lane, type ChatAccess as Access } from './chat-cross-room.ts'
import { accepted, chatEntity, intakeEligibility, transition, type ChatItem, type ChatLine, type ChatScope, type ChatVerdict } from './chat-intake.ts'

interface Sources {
  lanes(): readonly Lane[]
  scope(lane: Lane, version: string): ChatScope | undefined
  current(lane: Lane, version: string): boolean
  readingLane(owner: string, scope: string, version: string): Lane | undefined
  access(lane: Lane): Promise<Access | null>
  verifiedRows(lane: Lane, ids: Ref[], access: Access): Promise<Change[]>
  lines(lane: Lane, ids: Ref[], access: Access): Promise<Map<Ref, ChatLine>>
  projected(lane: Lane, access: Access, asOf?: string): Promise<Map<string, ChatItem>>
}

interface Hooks {
  permitsReading(lane: Lane, job: Pick<WorkBatch, 'stage'>): boolean
  intervalMs(lane: Lane, job: WorkBatch): number | undefined
  assess(lane: Lane, at: number): void
  refuse(lane: Lane, lines: ChatLine[], sensitivity: ChatScope['sensitivity']): void
  enroll(lane: Lane, version: string, signal: SavedChatSignal): void
  linked(lane: Lane, version: string, row: LinkedSignal, at: number): void
  resumeChecks(lane: Lane, version: string): void
  changed?: () => void
}

/** One independent dispatch per batch. Grants, timers and watch lifetimes belong to
 * the worker. Evidence, selected candidates and partial results belong to a batch. */
export function createBatchReader(input: {
  store: Store
  clock: Clock
  work: ReadingWork
  cross: CrossRoomChats
  model?: ModelPort
  signal: AbortSignal
  sources: Sources
  hooks: Hooks
}) {
  const { store, clock, work, cross, model, signal, sources, hooks } = input

  async function history(l: Lane, access: Access, fresh: ChatLine[], batch: Map<Ref, ChatLine>) {
    const first = fresh[0]!
    const contextIds = store.chats.preceding(l.key, access.version, first.at, first.position ?? 0, first.id)
    const parents = fresh.flatMap(m => m.replyTo ? [m.replyTo] : [])
    const threads = fresh.flatMap(m => {
      const root = m.thread && store.chats.ownThread(l.key, access.version, m.thread, m.at)
      return root ? [root] : []
    })
    const past = await sources.lines(l, [...new Set([...contextIds, ...parents, ...threads])], access)
    const all = new Map([...past, ...batch])
    return { contextIds, past, all }
  }

  function dispatchEvidence() {
    return new DispatchEvidence(store, (lane, version) => sources.current(lane, version), async (lane, version, ids) => {
      const access = await sources.access(lane)
      return access?.version === version && (await sources.verifiedRows(lane, ids, access)).length === ids.length
    }, (lane, version, id) => work.exclude({ scope: lane.key, version }, id, 'echo'))
  }

  async function prepare(l: Lane, job: WorkBatch, access: Access) {
    const rows = await sources.verifiedRows(l, job.ids, access)
    const scoped = sources.scope(l, job.version)
    if (!scoped) throw Error('Reading permission changed')
    const authorized = new Map<Ref, ChatLine>()
    for (const id of job.ids) {
      const row = rows.find(r => r.id === id)
      const queued = work.get(job, id)
      if (!row || !queued || String(row.rev ?? '') !== queued.revision) {
        work.wait({ ...job, ids: [id] }, 'permission')
        continue
      }
      if (scoped.muted || store.funnel.isMuted(l.scope.owner, { stream: l.scope.stream, sender: row.author })) {
        work.exclude(job, id, 'muted')
        continue
      }
      const message = readingLine(l, row)
      if (!message) { work.exclude(job, id, 'unsupported'); continue }
      if (isReadingEcho(store, l, row, message)) { work.exclude(job, id, 'echo'); continue }
      authorized.set(id, message)
    }
    return authorized
  }

  async function renewedSubjects(l: Lane, job: WorkBatch, access: Access, evidence: DispatchEvidence) {
    const renewed = await prepare(l, job, access)
    if (!await evidence.confirmed('paid', { lane: l, subjects: new Set(job.ids) })) return
    for (const id of job.ids) {
      if (!evidence.retained(id)) renewed.delete(id)
      else if (!renewed.has(id)) return
    }
    return renewed
  }

  async function outsideCandidates(l: Lane, fresh: ChatLine[]) {
    const candidates = new Map<Ref, { lane?: Lane; ref: Candidates[number]; title: string; sensitivity: ChatScope['sensitivity'] }>()
    const target = store.context.services.readingModels?.describe()
    if (!model && !target?.available) return candidates
    const allowL4 = model ? false : Boolean(target?.local)
    const matterLedger = store.rawDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matters'").get()
      ? new UnifiedMatterLedger(store.rawDb, { nowMs: () => clock.now().getTime() })
      : null
    for (const record of references(store, l, fresh, { includeSameConnector: true, allowL4 })) {
      if (record.messages.every(id => candidates.has(id))) continue
      const { scope, version, event, matterId } = record

      // Blocker #6 fix: Non-chat matters nominated via FTS5+facets must pass centralized origin, mute & L4 checks!
      if (record.kind === 'matter' && matterId && matterLedger) {
        const liveMatter = matterLedger.getMatter(l.scope.owner, matterId)
        if (!liveMatter || liveMatter.status === 'resolved' || liveMatter.status === 'cancelled' || liveMatter.status === 'ignored') {
          continue
        }
        if (!isNativeMatterVisible(store.rawDb, l.scope.owner, liveMatter, {
          isMuted: q => Boolean(store.funnel.isMuted(l.scope.owner, {
            ...(q.stream ? { stream: q.stream } : {}),
            ...(q.sender ? { sender: q.sender } : {}),
          })),
          allowL4,
        })) {
          continue
        }
        for (const id of record.messages) {
          if (!candidates.has(id)) {
            candidates.set(id, {
              ref: { event, scope, version, item: liveMatter.matterId },
              title: liveMatter.title,
              sensitivity: liveMatter.touchedByUntrustedSource ? 'unknown' : 'normal',
            })
          }
        }
        continue
      }

      const other = sources.readingLane(l.scope.owner, scope, version)
      if (!other || other.key === l.key) continue
      const sensitivity = artifactSensitivity(store, other, [event])
      // A remote reader may still read the current conversation without this private candidate.
      if (sensitivity === 'l4' && !allowL4) continue
      try {
        const grant = await sources.access(other)
        if (!grant || grant.version !== version) continue
        const [row] = await sources.verifiedRows(other, [event], grant)
        if (!row || !sources.current(other, version) || !readingLine(other, row)?.text.includes(record.quote) ||
          store.funnel.isMuted(l.scope.owner, { stream: other.scope.stream, sender: row.author })) continue
        const linkedItem = matterId ?? store.chats.atAnchor(scope, version, event)?.signal.item
        for (const id of record.messages) {
          if (!candidates.has(id)) {
            candidates.set(id, {
              lane: other,
              ref: { event, scope, version, ...(linkedItem ? { item: linkedItem } : {}) },
              title: record.summary,
              sensitivity,
            })
          }
        }
      } catch { continue }
    }
    return candidates
  }

  async function prepareSubjects(l: Lane, access: Access, batch: Map<Ref, ChatLine>, live: boolean) {
    const fresh = [...batch.values()]
    const { past, all } = await history(l, access, fresh, batch)
    const open = [...(await sources.projected(l, access, fresh[0]!.at)).values()].filter(i => i.data.state !== 'done')
    const outside = await outsideCandidates(l, fresh)
    const refs = new Map<Ref, Candidates>()
    const subjects: Subject[] = []
    const dependencies = new Map<Ref, ReadingReference[]>()
    const pages = new Map<Ref, Awaited<ReturnType<typeof wakePages>>>()
    const materials = wakeSources(sources)
    const evidence = dispatchEvidence()
    const forwards = new Map<Ref, NonNullable<Awaited<ReturnType<CrossRoomChats['candidate']>>>>()
    let sensitivity = artifactSensitivity(store, l, [...all.keys(), ...open.map(item => item.anchor)])
    for (const message of fresh) {
      const candidates: Candidates = [], titles: string[] = []
      // The budget can narrow a request after sizing. Only the actual prefix
      // may depend on a quoted parent, candidate or cross-room path.
      const quoted: ReadingReference[] = []
      const select = (...path: ReadingReference[]) => {
        if (!path.every(ref => evidence.canQuote(ref))) return false
        quoted.push(...path)
        return true
      }
      const local = (id: Ref, peer?: Ref) => ({ lane: l, version: access.version, id, peer })
      const forwarded = await cross.candidate(l, access, message)
      if (forwarded && select(...forwarded.path.map(id => local(id)),
        { lane: forwarded.origin, version: forwarded.version, id: forwarded.event, peer: forwarded.peer })) {
        forwards.set(message.id, forwarded)
        if (forwarded.sensitivity === 'l4' || (sensitivity === 'normal' && forwarded.sensitivity === 'unknown')) sensitivity = forwarded.sensitivity
        const { scope, version, event, item } = forwarded
        candidates.push({ scope, version, event, item })
        titles.push('A verified forwarded item, direction ' + forwarded.direction + '. Only link an explicit continuation.')
      }
      const other = outside.get(message.id)
      const localItemIds = new Set(open.map(i => i.data.id))
      if (
        other
        && !(other.ref.item && localItemIds.has(other.ref.item))
        && (!other.lane || select({ lane: other.lane, version: other.ref.version, id: other.ref.event }))
      ) {
        if (other.sensitivity === 'l4' || (sensitivity === 'normal' && other.sensitivity === 'unknown')) sensitivity = other.sensitivity
        candidates.push(other.ref)
        titles.push(other.title)
      }
      const parent = message.replyTo && all.get(message.replyTo)
      // 只给两个候选。说清楚事由的那件先挑进来，否则三件以上时较早的事永远选不到。
      const asked = (a: ChatItem, b: ChatItem) => Number(b.anchor === message.replyTo) - Number(a.anchor === message.replyTo)
        || b.data.pendingSince.localeCompare(a.data.pendingSince)
      const eligible = open.filter(i => i.data.pendingSince <= message.at).sort(asked)
      const peerTitles = eligible.map(i => i.data.conclusion)
      const named = (item: ChatItem) => subjectMatchScore(message.text, item.data.conclusion, peerTitles)
      const picked: ChatItem[] = []
      for (const item of [...eligible].sort((a, b) => named(b) - named(a))) {
        if (candidates.length + picked.length === 2) break
        if (!select(local(item.anchor, item.peer))) continue
        picked.push(item)
      }
      // 挑中之后仍按原来的次序报出：引用的那件在前，其次最近。挑选顺序不改变甲乙。
      for (const item of picked.sort(asked)) {
        candidates.push({ event: item.anchor, scope: l.key, version: access.version, item: item.data.id })
        titles.push(item.data.conclusion)
      }
      refs.set(message.id, candidates)
      // C3: Include cross-session/cross-app candidates in `roles` so `conversationRequest`
      // ALWAYS passes them to both `same_matter` AND `wait / order / conflict` (`relation`) rubrics!
      const roles = candidates.map(c => {
        if (c.scope === l.key) {
          const item = eligible.find(i => i.data.id === c.item)
          return item ? item.data.direction === 'owe_other' ? 'owner' : item.peer === message.author ? 'speaker' : 'other' : null
        }
        return other && c === other.ref && c.item ? 'other' : null
      })
      const responsible = roles.some(Boolean) ? roles : undefined
      const material = live && (!l.client.projectPerception || l.client.readsConversation)
        ? await wakePages(store, materials, l, access.version, message,
          candidates.filter(c => c.scope === l.key && c.version === access.version).map(c => c.event),
          dispatchEvidence(), () => clock.now()) : undefined
      if (material) pages.set(message.id, material)
      const cards = material?.sensitivity
      if (cards === 'l4' || (sensitivity === 'normal' && cards === 'unknown')) sensitivity = cards
      subjects.push({ line: message, candidates: titles, responsible, ...material?.context,
        parent: parent && select(local(parent.id)) ? parent.text : undefined })
      dependencies.set(message.id, quoted)
    }
    return { subjects, refs, open, forwards, past, all, sensitivity, evidence, dependencies, pages }
  }

  async function graph(l: Lane, job: WorkBatch, batch: Map<Ref, ChatLine>) {
    const now = clock.now().getTime()
    const allowed = () => sources.current(l, job.version)
    for (const message of batch.values()) {
      await projectReading(store, work, l, job, message, now, async ref => {
        const other = ref.scope === l.key ? l : sources.readingLane(l.scope.owner, ref.scope, ref.version)
        if (!other || !sources.current(other, ref.version)) return
        const grant = await sources.access(other)
        if (!grant || grant.version !== ref.version) return
        const [row] = await sources.verifiedRows(other, [ref.event], grant)
        if (!row || !sources.current(other, ref.version) || store.funnel.isMuted(other.scope.owner, { stream: other.scope.stream, sender: row.author })) return
        return artifactEvidence(other, row) ?? { accountId: other.scope.sessionOwner, stream: other.scope.stream, eventId: ref.event }
      }, allowed)
    }
    hooks.changed?.()
  }

  async function knowledge(l: Lane, access: Access, before: string, evidence: DispatchEvidence) {
    if (l.scope.sensitivity === 'l4') return
    const candidates = store.rawDb.prepare(`SELECT f.event,f.summary,f.quote FROM reading_findings f
      JOIN reading_items i USING(scope,version,event)
      WHERE f.kind='knowledge' AND f.scope=? AND f.version=? AND i.rules IS NULL AND i.occurred<?
      ORDER BY i.occurred DESC LIMIT 6`).all(l.key, access.version, before)
    if (!candidates.length) return
    const ids = candidates.map(row => String(row.event) as Ref)
    if (artifactSensitivity(store, l, ids) === 'l4') return
    const lines = await sources.lines(l, ids, access)
    const memories = candidates.flatMap(row => {
      const message = lines.get(String(row.event) as Ref)
      if (!message?.text.includes(String(row.quote)) ||
        !evidence.optional(l, access.version, message.id)) return []
      return [{ section: 'untrusted_evidence', project: l.scope.project, key: message.at, value: String(row.summary) }]
    })
    if (memories.length) return { ownerAliases: [], entityAliases: [], activeRules: [], openLoops: [], memories }
  }

  async function background(l: Lane, access: Access, line: ChatLine, entry: WorkItem, context: ReadingContext,
    evidence: DispatchEvidence) {
    const { past } = await history(l, access, [line], new Map([[line.id, line]]))
    const recent = [...past.values()].filter(m => evidence.optional(l, access.version, m.id))
    const { cards, local, outside, sensitivity, frameCurrent } = await twinCards(store, sources, l, access.version, line, { entry }, evidence, () => clock.now())
    const refs = new Set([...local, ...recent.map(m => m.id)])
    const own = artifactSensitivity(store, l, refs)
    context.sensitivity = sensitivity === 'l4' || (own === 'normal' && sensitivity === 'unknown') ? sensitivity : own
    const untrusted = outside || [...refs].some(id => {
      const row = store.archive.forAccount(id, l.scope)
      return !row || !typedBySender(row)
    })
    const peer = line.own ? recent.findLast(m => !m.own)?.author : line.author
    const pages = () => twinPages(store, l.scope, peer ?? line.author, clock.now().getTime())
    const snapshot = pages()
    const boundMatter = store.chats.atAnchor(l.key, access.version, line.id)?.signal.item
    const scopedFacts = buildAutoScopedFacts(store, l.scope, peer ?? line.author, clock.now().getTime(), {
      cards,
      ...(boundMatter ? { matterId: boundMatter } : {}),
    })
    return {
      peer, claimRevisions: snapshot.claimRevisions, scopedFacts,
      twin: { aboutYou: snapshot.aboutYou, person: snapshot.person, cards, recent: recent.map(({ at, own, text }) => ({ at, own, text: text.slice(0, 1200) })) },
      untrusted, current: () => frameCurrent() && isDeepStrictEqual(snapshot, pages()),
    }
  }

  /** @returns the timers whose question was asked or found unnecessary. The rest are still open. */
  async function followUp(owner: string, late: ReadonlyMap<string, string>) {
    const settled = new Set<string>()
    const models = store.context.services.readingModels
    if (!models) return settled
    const now = () => clock.now().getTime()
    for (const { lane, entry, action, line, level } of dueFollowUps(store, work, owner, now())) {
      const { session } = entry
      const { scope, version, event } = action
      const permitsStage = () => hooks.permitsReading(lane, { stage: 'deep' })
      if (!permitsStage() || signal.aborted) continue
      const access = await sources.access(lane)
      if (!access || access.version !== version || (access.kind !== 'dm' && !line.mentions.includes(lane.scope.sessionOwner))) continue
      const permit = action.item && await taskPermit(store, owner, { scope, version, item: action.item, anchor: event }, now())
      if (action.item && !permit) continue
      const evidence = dispatchEvidence()
      if (!action.receipt) evidence.include(lane, version, [event])
      const context: ReadingContext = { source: lane.scope.connector, session, lane: 'live', signal,
        sensitivity: lane.scope.sensitivity, permitsStage }
      const material = await background(lane, access, line, entry, context, evidence)
      if (!material.peer) continue
      if (action.item && !material.twin.cards.some(c => c.current && (action.kind === 'time' || c.state === 'waiting_other'))) continue
      const stillAllowed = () => (!permit || permit.current()) && !signal.aborted && sources.current(lane, version) && evidence.valid() && material.current()
        && new SessionPreferences(store.rawDb).list(owner).get(session)?.level === level
        && followUpActive(store, owner, session, action, now()) && !store.outbound.isStopped(owner)
      const verified = async () => stillAllowed() && (await sources.verifiedRows(lane, [event], access)).length === 1
        && await evidence.confirmed(undefined, { lane, subjects: new Set([event]) }) && stillAllowed()
      if (!await verified()) continue
      const task = detailRequest(line, material.twin)
      task.instruction += action.kind === 'time'
        ? ' The meeting time has changed. Only propose a question checking the new time in the message. Never accept or confirm attendance.'
        : ' The owner is waiting for a response. Only propose a short, polite question asking the other party for progress. If already answered return null.'
      const note = action.timerId && late.get(action.timerId)
      if (note) task.instruction += ` This check should have happened earlier. ${note}. Account for the time that has passed.`
      const result = await models.extract(task, { ...context, stillAllowed })
      if (result.status !== 'answered' || !await verified()) continue
      const { replyText, quote } = result.answers
      const row = store.archive.forAccount(event, lane.scope)
      const quoteOk = verifyEvidenceQuotes(
        [{ itemId: event, sourceRef: event, text: line.text, trusted: !material.untrusted }],
        [{ itemId: event, quote }],
      ).valid
      if (!row || !quoteOk) continue
      let published: string | undefined
      if (replyText && /[?？]$/u.test(replyText)) {
        published = await store.context.services.readingDraft?.({
          owner, connector: lane.scope.connector, member: lane.scope.sessionOwner, stream: lane.scope.stream,
          version, event, rev: row.rev, receivedAt: entry.received, replyText, replyRisk: result.answers.replyRisk,
          claimRevisions: material.claimRevisions, scopedFacts: material.scopedFacts,
          untrusted: material.untrusted, stillAllowed, model: result.usage.model, needsOwner: true, followUp: action, task: permit ? permit.ticket : undefined,
        })
      }
      // Major #10 (M2): Never mark timer `'fired'` while a follow-up draft is still pending (`state === 'draft'`).
      // Consume timer ONLY when delivery is already `'confirmed'` OR model definitively returned `replyText === null`.
      if (published) {
        store.rawDb.prepare('UPDATE reading_items SET notified_at=?,draft=? WHERE scope=? AND version=? AND event=? AND draft IS NULL')
          .run(now(), published, scope, version, event)
        if (store.outbound.getIntent(owner, published)?.state === 'confirmed') {
          consumeFollowUpTimer(store.rawDb, owner, action.timerId, now())
        }
        if (action.timerId) settled.add(action.timerId)
        hooks.changed?.()
      } else if (replyText === null && stillAllowed()) {
        store.rawDb.prepare('UPDATE reading_items SET notified_at=? WHERE scope=? AND version=? AND event=? AND draft IS NULL')
          .run(now(), scope, version, event)
        consumeFollowUpTimer(store.rawDb, owner, action.timerId, now())
        if (action.timerId) settled.add(action.timerId)
        hooks.changed?.()
      }
    }
    return settled
  }

  async function extract(l: Lane, job: WorkBatch, access: Access, batch: Map<Ref, ChatLine>) {
    const models = store.context.services.readingModels
    if (!models) return work.wait(job, 'no_reading_source')
    const evidence = dispatchEvidence()
    const current = () => evidence.valid()
    const check = async () => !excludeMuted(l, job) && sources.current(l, job.version) &&
      (await prepare(l, job, access)).size === batch.size && current()
    const now = () => clock.now().getTime()
    const context: ReadingContext = {
      source: l.scope.connector, session: l.scope.session ?? l.scope.stream, lane: job.lane, sensitivity: artifactSensitivity(store, l, batch.keys()),
      signal, stillAllowed: current, permitsStage: () => hooks.permitsReading(l, job),
      onStart: call => work.start(job, call),
    }
    if (job.stage === 'deep') {
      evidence.include(l, access.version, batch.keys())
      const line = batch.get(job.ids[0]!)!
      const recheck = async () => await check() && evidence.confirmed(undefined, { lane: l, subjects: new Set(job.ids) })
      await readDetail(store, work, l.scope, job, line, models, context, recheck, now, entry =>
        background(l, access, line, entry, context, evidence))
      hooks.changed?.()
      return
    }
    const open = [...(await sources.projected(l, access)).values()].filter(item => item.data.state !== 'done')
      .slice(-20).filter(item => evidence.optional(l, access.version, item.anchor, item.peer))
    context.sensitivity = artifactSensitivity(store, l, [...batch.keys(), ...open.map(i => i.anchor)])
    const memory = await knowledge(l, access, [...batch.values()].map(line => line.at).sort()[0]!, evidence)
    if (!hooks.permitsReading(l, job)) return work.wait(job, 'depth')
    const request = (n: number) => digestRequest(l.scope, access.kind, new Map([...batch].slice(0, n)), open, memory)
    // 群的一个简报窗口只提交一次。预算不够时按原有准入规则等待，不能逐段偷跑。
    const count = job.lane === 'live' && access.kind !== 'dm' ? batch.size : models.digestCount(batch.size, job.lane, request)
    if (count < batch.size) {
      batch = new Map([...batch].slice(0, count))
      job = { ...job, ids: [...batch.keys()] }
    }
    evidence.include(l, access.version, batch.keys())
    const result = await models.extract(request(count), { ...context, stillAllowed: phase => evidence.valid(phase) })
    if (result.status === 'unavailable') {
      if (result.reason === 'permission') await check()
      return work.wait(job, result.reason)
    }
    const renewed = await renewedSubjects(l, job, access, evidence)
    if (!renewed) return work.wait(job, 'permission')
    if (!renewed.size) return
    const at = now()
    // Resolve wire indexes against the original paid window, never a re-numbered subset.
    const findings = grounded(result.answers, batch, open,
      (id, title) => validHeading(store, id, title, at), id => evidence.retained(id))
    batch = renewed
    job = { ...job, ids: [...batch.keys()] }
    if (!findings) return work.wait(job, 'invalid_response')
    const choices: ChatVerdict[] = []
    for (const item of findings) {
      if (item.kind !== 'task' && item.kind !== 'commitment') continue
      const line = batch.get(item.id)!
      const decision = work.get(job, item.id)?.judgment
      if (store.chats.atAnchor(job.scope, job.version, item.id)) continue
      const action = actionFrom(line, { urgency: decision?.urgency ?? 'normal', needs_owner: item.kind === 'task', commitment: item.kind === 'commitment' })
      if (action) choices.push({ ...action, summary: item.summary, quote: item.quote })
    }
    store.transaction(() => {
      if (choices.length) projectActions(l, access, [...batch.values()], open, new Map(), batch, choices, result.judge)
      for (const item of findings) {
        if ((item.kind === 'task' || item.kind === 'commitment') && !store.chats.atAnchor(job.scope, job.version, item.id)) continue
        work.finding(job, item, at, result.call)
      }
      work.finishStage(job, 'digest', at, result.call)
      hooks.resumeChecks(l, job.version)
      if (job.lane === 'live') hooks.assess(l, at)
    })
    hooks.changed?.()
  }

  async function readBatch(l: Lane, job: WorkBatch) {
    const { version } = job
    const access = await sources.access(l)
    if (!access || access.version !== version) { work.wait(job, 'permission'); return }
    let batch = await prepare(l, job, access)
    if (!batch.size) return
    job = { ...job, ids: [...batch.keys()] }
    if (job.stage === 'graph') return graph(l, job, batch)
    if (!hooks.permitsReading(l, job)) return work.wait(job, 'depth')
    if (job.stage !== 'judge') return extract(l, job, access, batch)
    const { subjects, refs, open, forwards, past, all, sensitivity, evidence, dependencies, pages } = await prepareSubjects(l, access, batch, job.lane === 'live')
    if (!sources.current(l, version)) { work.wait(job, 'permission'); return }
    const models = store.context.services.readingModels
    if (!hooks.permitsReading(l, job)) return work.wait(job, 'depth')
    const baseRequest = conversationRequest(l.scope, access.kind, subjects)
    // Major #16 (D5): Inject active scoped 1-sentence owner rules into rubric decisions.
    const scopedOwnerRules = store.rawDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_plaintext_rules'").get()
      ? new OwnerRulesStore(store.rawDb).listRules(l.scope.owner, {
          ...(l.scope.session ? { sessionId: l.scope.session } : {}),
          sourceId: l.scope.connector,
        })
      : []
    const rulesNote = formatOwnerRulesForPrompt(scopedOwnerRules)
    const request = rulesNote
      ? {
          ...baseRequest,
          ownerRules: scopedOwnerRules.map(r => `[${r.ruleId}] ${r.text}`),
          questions: Object.fromEntries(
            Object.entries(baseRequest.questions).map(([k, q]) => [
              k,
              { ...q, instructions: `${q.instructions ? `${q.instructions} ` : ''}Owner rules:\n${rulesNote}` },
            ]),
          ),
        }
      : baseRequest
    const count = !model && models ? models.decisionCount(request, job.lane) : batch.size
    if (count < batch.size) {
      batch = new Map([...batch].slice(0, count))
      job = { ...job, ids: [...batch.keys()] }
    }
    for (const id of batch.keys()) {
      for (const ref of dependencies.get(id) ?? []) evidence.quote(ref)
      const material = pages.get(id)
      if (material) evidence.includeMaterial(material.evidence, material.current)
    }
    evidence.include(l, version, batch.keys())
    const result = await decideConversation(models, model, { ...request, items: request.items.slice(0, count) }, {
      sensitivity, source: l.scope.connector, session: l.scope.session ?? l.scope.stream, lane: job.lane,
      signal, stillAllowed: phase => evidence.valid(phase), confirmEvidence: phase => evidence.confirmed(phase),
      retained: id => evidence.retained(id),
      parts: new DecisionParts(work.db, job, refs),
      permitsStage: () => hooks.permitsReading(l, job), onStart: call => work.start(job, call),
    })
    if (result.status === 'unavailable') {
      if (result.reason === 'permission' && !excludeMuted(l, job)) await prepare(l, job, access)
      work.wait(job, result.reason)
      if (result.reason === 'privacy') hooks.refuse(l, [...batch.values()], sensitivity)
      return
    }
    const now = clock.now().getTime()
    const renewed = await renewedSubjects(l, job, access, evidence)
    if (!renewed) return work.wait(job, 'permission')
    if (!renewed.size) return
    batch = renewed
    job = { ...job, ids: [...batch.keys()] }
    const decisions = new Map(job.ids.map(id => {
      const { progress: _progress, relation: _relation, ...judgment } = result.answers[id]!
      return [id, readJudgment(judgment)]
    }))
    const linked = new Map<Ref, LinkedSignal>()
    const choices: ChatVerdict[] = []
    const relationCitations = new Map<Ref, readonly { itemId: string; quote: string }[]>()
    const extractQuoteFor = async (msg: ChatLine) => {
      if (!sources.current(l, version) || !hooks.permitsReading(l, { stage: 'deep' })) return null
      if (model) {
        return embeddedDetail(model, msg, { sensitivity, source: l.scope.connector, session: l.scope.session ?? l.scope.stream, lane: job.lane, signal }).catch(() => null)
      }
      if (models) {
        const ex = await models.extract(detailRequest(msg, false), {
          sensitivity, source: l.scope.connector, session: l.scope.session ?? l.scope.stream, lane: job.lane, signal,
          stillAllowed: () => evidence.valid(), permitsStage: () => hooks.permitsReading(l, { stage: 'deep' }),
        }).catch(() => null)
        return ex?.status === 'answered' ? ex.answers : null
      }
      return null
    }
    for (const [id, message] of batch) {
      const answer = decisions.get(id)!
      const candidate = refs.get(id)?.[answer.same_matter === 'A' ? 0 : answer.same_matter === 'B' ? 1 : -1]
      const forward = forwards.get(id)
      if (candidate && forward && candidate.scope === forward.scope) {
        const action = actionFrom(message, answer, forward.item, forward.peer)
        const row = action && await forward.apply(attributed(result, action.kind === 'commitment' ? 'commitment' : 'needs_owner').judge, [action])
        if (row) { linked.set(id, row); continue }
      }
      const progAns = result.answers[id]?.progress
      const relAns = result.answers[id]?.relation
      const isLocalCandidate = candidate?.scope === l.key && candidate.version === version
      const needsProgQuote = Boolean(isLocalCandidate && progAns?.type === 'choice' && progAns.choice !== 'unrelated' && !progAns.citations?.length)
      // Blocker #11 fix: Always extract proposed ISO deadline on `rescheduled` progress even when citations are already present!
      const needsRescheduleDue = Boolean(isLocalCandidate && progAns?.type === 'choice' && progAns.choice === 'rescheduled')
      const needsRelQuote = Boolean(relAns?.type === 'choice' && relAns.choice !== 'none' && !relAns.citations?.length)
      const detailSnap = (needsProgQuote || needsRescheduleDue || needsRelQuote) ? await extractQuoteFor(message) : null
      const extractedCites = detailSnap?.quote && verifyEvidenceQuotes(
        [{ itemId: id, sourceRef: id, text: message.text, trusted: true }], [{ itemId: id, quote: detailSnap.quote }],
      ).valid ? [{ itemId: id, quote: detailSnap.quote }] : undefined
      if (extractedCites) relationCitations.set(id, extractedCites)
      const update = candidate?.scope === l.key && candidate.version === version &&
        progressAction(message, progAns, candidate, open, { proposedDueAt: detailSnap?.dueAt ?? null, citations: extractedCites })
      if (update) { choices.push(update); continue }
      const action = actionFrom(message, answer)
      if (action && model && sources.current(l, version) && hooks.permitsReading(l, { stage: 'deep' })) {
        // An embedded host extracts the title only after the versioned judgment.
        const detail = await embeddedDetail(model, message, {
          sensitivity, source: l.scope.connector, session: l.scope.session ?? l.scope.stream, lane: job.lane, signal,
        }).catch(() => null)
        if (detail && validHeading(store, id, detail.summary, now)) {
          action.summary = detail.summary
          action.quote = detail.quote
          action.dueAt = detail.dueAt
        } else work.wait({ ...job, stage: 'deep', ids: [id] }, 'invalid_response')
      }
      if (action) choices.push(action)
    }
    if (!evidence.valid()) { work.wait(job, 'permission'); return }
    store.transaction(() => {
      const interval = hooks.intervalMs(l, job)
      const next = interval === undefined ? null : work.window(job, now, interval)
      for (const [id, decision] of decisions) {
        work.accept(job, id, decision, refs.get(id) ?? [], result.judge, result.call, now, next, result.adoption)
      }
      for (const row of linked.values()) if (store.links.record(row)) {
        hooks.linked(l, version, row, now)
      }
      const selected = [...batch.values()].filter(m => !linked.has(m.id))
      projectActions(l, access, selected, open, past, all, choices, result.judge, result.adoption)
      for (const id of job.ids) {
        const signal = linked.get(id)?.signal ?? store.chats.atAnchor(l.key, version, id)?.signal
        if (signal && !linked.has(id)) {
          const message = batch.get(id)!
          const source = store.archive.forAccount(id, l.scope)
          const rawRel = source && typedBySender(source) ? result.answers[id]?.relation : undefined
          const relation = rawRel && !rawRel.citations?.length && relationCitations.has(id)
            ? { ...rawRel, citations: relationCitations.get(id) }
            : rawRel
          saveRelation(store.rawDb, l.scope.owner, job, message, refs.get(id) ?? [], relation, now)
          if (relation?.type === 'choice' && relation.choice !== 'none') cancelBlocked(store, l.scope.owner, now)
        }
        if (signal?.kind === 'resolution') resumeTasks(store, l.scope.owner)
        if (signal?.progress) {
          if (!decisions.get(id)?.should_speak) work.resolved(job, id, now)
          continue
        }
        if (!signal || signal.kind === 'resolution') continue
        const kind = signal.kind === 'commitment' ? 'commitment' : 'task'
        const source = attributed(result, kind === 'commitment' ? 'commitment' : 'needs_owner')
        work.finding(job, { id, kind, summary: signal.summary, quote: signal.quote, related: null }, now, source.call)
      }
      store.chats.finish(l.key, version, job.ids)
      hooks.resumeChecks(l, version)
    })
    hooks.changed?.()
  }

  function projectActions(l: Lane, access: Access, selected: ChatLine[], open: ChatItem[], past: Map<Ref, ChatLine>,
    current: Map<Ref, ChatLine>, choices: ChatVerdict[], model: string, adoption?: Adoption) {
    const { version } = access
    const signals = accepted(l.scope, version, model, access.kind, selected, [...past.values()], open, choices, undefined, undefined, store.context.packRegistry.allUrgentCategories())
    const roots = new Map(open.map(i => [i.data.id, i.anchor]))
    const savedAnchors = new Set<Ref>()
    const nowMs = clock.now().getTime()
    for (const s of signals) {
      if (adoption?.kinds.includes(s.kind === 'commitment' ? 'commitment' : 'needs_owner')) s.model = adoption.judge
      const source = current.get(s.anchor)!, root = roots.get(s.item) ?? s.anchor
      const verdictCtx = { allowedActionProtocols: store.context.packRegistry.mergedPolicyDefaults().allowedActionProtocols, now: new Date(nowMs), allowedEvents: new Set<string>([s.anchor]), entities: new Map() }
      const validated = validateVerdict({ conclusion: s.summary, evidence: { events: [s.anchor], entities: [] } }, verdictCtx)
      if (!validated.ok) {
        const degraded = degradeChatTitle(source.text, s.anchor)
        const recheck = validateVerdict(degraded.verdict, verdictCtx)
        s.summary = recheck.ok ? degraded.verdict.conclusion : CHAT_FALLBACK_TITLE
        if (validated.violations.some(v => v.code === 'ungrounded_state')) {
          s.confidence = 'low'
          if (s.kind !== 'resolution') s.tier = 'L3'
        }
      }
      const elig = intakeEligibility(source, l.scope, access.kind, current)
      const tier = s.tier ?? (s.kind === 'resolution' ? 'L0' : 'L2')
      const confidence = s.confidence ?? 'high'
      const urgency = s.urgency ?? 'soon'
      store.funnel.recordObserve({
        owner: l.scope.owner, project: l.scope.project, stream: l.scope.stream, anchor: s.anchor, kind: s.kind,
        tier, confidence, urgency, wouldNotify: tier === 'L1' && !l.scope.observeOnly,
        sensitivity: l.scope.sensitivity, sensitivityBlocked: false,
        passthrough: !!source.replyTo && roots.has(source.replyTo),
        summary: s.summary, quote: s.quote, reason: s.reason ?? '', dueAt: s.dueAt,
        entityKey: chatEntity(s.item), model: s.model, promptVersion: s.promptVersion,
        occurredAt: s.at, recordedAt: nowMs,
      })
      const proofs: Ref[] = []
      if (source.replyTo && current.has(source.replyTo)) proofs.push(source.replyTo)
      if (source.thread && access.kind !== 'dm' && !source.own && !source.mentions.includes(l.scope.sessionOwner)) {
        const own = [...current.values()].find(p => p.own && (p.id === source.thread || p.thread === source.thread) && p.at <= source.at)
        if (own) proofs.push(own.id)
      }
      const saved = { signal: s, root, proofs }
      const isExtraForAnchor = savedAnchors.has(s.anchor) || (!!store.chats.atAnchor(l.key, version, s.anchor) && root === s.anchor)
      if (tier === 'L3' || isExtraForAnchor) {
        if (isExtraForAnchor) {
          store.funnel.saveExtraChatSignal(l.key, version, s.id, s.item, s.anchor, root, saved)
        }
        if (s.kind !== 'resolution') {
          const sourceKind = elig === 'broadcast' ? 'broadcast' : (elig === 'ambient_mention' || elig === 'unaddressed') ? 'ambient_mention' : 'chat_low_conf'
          store.funnel.upsertCandidate({
            owner: l.scope.owner, project: l.scope.project, tier: tier === 'L0' ? 'L3' : tier, sourceKind,
            stream: l.scope.stream, anchor: s.anchor, entityKey: chatEntity(s.item), sender: source.author,
            template: null, title: s.summary, quote: s.quote,
            reason: s.reason ?? (sourceKind === 'broadcast' ? '@所有人 行动项（默认归入 L3 待核）' : '低置信度或同条拆分事项'),
            confidence, urgency, dueAt: s.dueAt, evidence: [{ kind: 'event', ref: s.anchor }],
            occurredAt: s.at, updatedAt: nowMs,
          })
        }
        continue
      }
      savedAnchors.add(s.anchor)
      if (l.scope.observeOnly) continue
      const newRoot = root === s.anchor && !store.chats.atAnchor(l.key, version, root)
      store.chats.save(l.key, version, saved)
      // C1 (Blocker #3): Route chat lifecycle mutations into the authoritative UnifiedMatterLedger!
      const matterLedger = new UnifiedMatterLedger(store.rawDb, { nowMs: () => nowMs })
      const evidenceItem = {
        sourceId: l.scope.connector,
        ...(l.scope.session ? { sessionId: l.scope.session } : {}),
        ref: s.anchor,
        excerpt: s.quote.slice(0, 240),
        observedAtMs: Date.parse(s.at) || nowMs,
      }
      if (s.kind === 'resolution') {
        const existingMatter = matterLedger.getMatter(l.scope.owner, s.item)
        if (existingMatter) {
          matterLedger.resolveMatter({
            owner: l.scope.owner,
            matterId: existingMatter.matterId,
            reason: 'completed',
            evidence: evidenceItem,
            nowMs,
          })
        }
        store.funnel.markCandidateDoneByEntity(l.scope.owner, chatEntity(s.item), nowMs)
      } else {
        // Major #10 fix: Incoming peer commitments (`kind === 'commitment' && !source.own`) represent
        // `waiting_other`, NOT `pending_owner`; progress updates without a new due date preserve existing `dueAtMs`.
        const derivedStatus =
          s.kind === 'waiting' || (s.kind === 'commitment' && !source.own)
            ? 'waiting_other'
            : 'pending_owner'
        const parsedDueMs = s.dueAt && Number.isFinite(Date.parse(s.dueAt)) ? Date.parse(s.dueAt) : undefined
        matterLedger.upsertMatter({
          matterId: s.item,
          legacyOrigin: 'chat',
          legacyId: s.item,
          owner: l.scope.owner,
          title: s.summary,
          summary: s.quote,
          status: derivedStatus,
          urgency: s.urgency === 'immediate' ? 'high' : s.urgency === 'fyi' ? 'low' : 'normal',
          category: s.kind === 'life' ? 'life' : 'work',
          primarySessionId: l.scope.session ?? l.scope.stream,
          sessionIds: l.scope.session ? [l.scope.session, l.scope.stream] : [l.scope.stream],
          sourceIds: [l.scope.connector],
          counterpartRefs: [s.peer],
          entityRefs: [chatEntity(s.item), s.anchor],
          ...(parsedDueMs !== undefined ? { dueAtMs: parsedDueMs } : (s.progress === 'progress' ? {} : { dueAtMs: null })),
          evidence: [evidenceItem],
          nowMs,
        })
      }
      if (newRoot) {
        // Owner rules see a new request in the transaction that records it, before its Watch exists.
        const created = transition(l.scope, s, source)
        if (created && created.data.state !== 'done') store.personal.rules.apply(l.scope.owner,
          ruleItem({ ...created.data, project: l.scope.project, counterparty: { ref: s.peer, name: '' } }), nowMs)
      }
      if (newRoot) for (const id of store.links.forwards(root)) {
        const bridge = store.archive.forAccount(id, l.scope)
        const other = bridge && sources.lanes().find(o => sameProject(l, o) && o.scope.stream === bridge.stream)
        if (other) store.links.recheckReplies(id, other.key, version)
      }
      hooks.enroll(l, version, saved); roots.set(s.item, root)
    }
  }

  // Preferences can change without a new room event. A muted subject must
  // neither start a call nor remain stuck waiting for a source grant. Muting
  // a quoted room does not change the subject's own rule.
  function excludeMuted(l: Lane, job: WorkBatch) {
    if (!sources.scope(l, job.version)?.muted) return false
    store.transaction(() => {
      for (const id of job.ids) {
        if (work.get(job, id)?.rules === null) work.exclude(job, id, 'muted')
      }
    })
    return true
  }

  async function read(l: Lane, job: WorkBatch) {
    if (excludeMuted(l, job)) return
    try { await readBatch(l, job) }
    finally { excludeMuted(l, job) }
  }
  return { read, followUp }
}
