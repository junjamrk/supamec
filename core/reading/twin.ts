import { isDeepStrictEqual } from 'node:util'
import type { ScopedAutoAuthorityFact } from '../contracts/plan-to-nine.ts'
import { hasSensitiveText } from '../outbound/intent-policy.ts'
import { TaskLines } from '../storage/task-lines.ts'
import { candidateAt } from './rubric.ts'
import { artifactEpisodeId, chatEpisodeId } from '../perception/episode-ids.ts'
import type { ChatLane, ChatAccess } from '../derive/chat-cross-room.ts'
import { parseRef, refSchema } from '../domain.ts'
import { artifactSensitivity } from './artifacts.ts'
import { isHearsay, saidBy, sharedInConversation } from './shared-facts.ts'
import { isAutoLevel } from '../policy/autonomy.ts'
import type { DispatchEvidence } from './evidence.ts'
import { ReadingWork, type WorkItem } from './work.ts'
import type { ChatItem, ChatLine, ChatScope } from '../derive/chat-intake-types.ts'
import { SessionPreferences } from '../sessions/state.ts'
import type { Ref } from '../domain.ts'
import type { ConversationDocument } from '../knowledge/conversation-documents.ts'
import { namedPersonSlug, PERSON_NOTE } from '../knowledge/about-you.ts'
import type { KbClaimRecord } from '../knowledge/claims-schema.ts'
import { referencesScopedPage } from '../knowledge/claims-store/scope.ts'
import type { Store } from '../storage/store.ts'

const strictness = { normal: 0, unknown: 1, l4: 2 }

function usableFact(c: KbClaimRecord) {
  return c.predicate !== PERSON_NOTE && c.status === 'active' && c.brain === 'work' && c.sensitivity === 'normal' &&
    (c.trustTag === 'owner_verified' || c.trustTag === 'agent_consolidated') &&
    !c.holderId && typeof c.value === 'string' &&
    !referencesScopedPage(JSON.stringify(c)) && !hasSensitiveText(c.qualifier + ' ' + c.value)
}

/**
 * The subjects that hold facts about one participant: their directory page, their address from before it existed, and
 * their name, if the owner spoke of them earlier and nobody else has that name.
 */
function personSubjects(store: Store, scope: ChatScope, author: Ref): string[] {
  const slug = store.context.services.twinDirectory?.pageSlug(scope.owner, { accountId: scope.sessionOwner, participantRef: author })
  const name = store.archive.accountName(scope, author)
  const namesakes = store.context.services.twinDirectory?.findByName(scope.owner, name) ?? []
  const byName = name && name !== parseRef(author).nativeId && namesakes.every(other => other === slug) ? [namedPersonSlug(name)] : []
  return [...slug ? [slug] : [], author, ...byName]
}

/**
 * What an automatic draft may rest on: this conversation, its card and clue box, the about-you page and facts
 * already said in this conversation. Each entry carries its own content, because a reviewer has to quote it.
 */
export function buildAutoScopedFacts(
  store: Store,
  scope: ChatScope,
  author: Ref,
  at: number,
  opts: {
    readonly cards?: TwinContext['cards']
    /** Earlier lines of this conversation. The message being answered is a request, not a fact, so leave it out. */
    readonly said?: readonly { id: string; own: boolean; text: string }[]
  } = {},
): readonly ScopedAutoAuthorityFact[] {
  const out: ScopedAutoAuthorityFact[] = []
  const seen = new Set<string>()
  const push = (fact: ScopedAutoAuthorityFact) => {
    if (!fact.content.trim() || seen.has(fact.factId) || hasSensitiveText(fact.content)) return
    seen.add(fact.factId)
    out.push(fact)
  }
  const claims = (subjectIds: string[]) => store.claims.queryActiveClaims({
    owner: scope.owner, subjectIds, status: 'active', asOfIso: new Date(at).toISOString(), isExternalCaller: true,
  }).filter(usableFact)
  const claimFact = (c: KbClaimRecord, kind: 'about_owner' | 'shared_with_counterpart') => push({
    factId: c.claimId, scope: c.trustTag === 'agent_consolidated' ? 'agent_consolidated' : kind,
    content: `${c.qualifier || c.predicate}: ${String(c.value).slice(0, 300)}`, revision: `${c.status}:${c.tRecordedAt}`,
  })

  if (!store.knowledgeJournal.isMemoryPaused(scope.owner).paused) {
    const identity = store.context.services.twinDirectory?.identity(scope.owner)
    if (identity) push({ factId: 'owner_identity', scope: 'about_owner', content: identity.slice(0, 1_000), revision: 'live' })
    for (const c of claims(['global', scope.owner]).slice(0, 12)) claimFact(c, 'about_owner')
    // A missing `direct` never counts as a direct conversation.
    const subjects = scope.direct === true ? personSubjects(store, scope, author) : [scope.stream]
    for (const c of claims(subjects).filter(c => knownToThem(store, scope, author, c)).slice(0, 12)) claimFact(c, 'shared_with_counterpart')
  }
  for (const line of (opts.said ?? []).slice(-12)) {
    push({ factId: `said:${line.id}`, scope: 'current_session',
      content: `${line.own ? 'Owner' : 'They'} said: ${line.text.slice(0, 300)}`, revision: 'live' })
  }
  for (const [idx, card] of (opts.cards ?? []).entries()) {
    push({
      factId: `clue_card:${idx}:${card.state}`,
      scope: 'matter_clue_frame',
      content: `${card.title} (${card.state}${card.dueAt ? `, due ${card.dueAt}` : ''})`,
      revision: 'live',
    })
  }
  return out
}

/** Said in this conversation, or said by this person themselves anywhere. */
function knownToThem(store: Store, scope: ChatScope, author: Ref, claim: KbClaimRecord) {
  return sharedInConversation(store.rawDb, claim, scope.stream, scope.direct === true ? [author] : undefined)
    || (scope.direct === true && saidBy(store.rawDb, claim, author))
}

/** 只重取这份拟稿引用的事实。计时中跨过有效期、停止记忆或撤权，原稿就失效。 */
export function twinRevisions(store: Store, owner: string, ids: string[], at: Date) {
  const result: Record<string, string> = {}
  if (!ids.length || store.knowledgeJournal.isMemoryPaused(owner).paused) return result
  const instant = at.toISOString()
  for (const id of ids) {
    const fact = store.claims.getClaimAt(owner, id, instant)
    if (fact && usableFact(fact)) result[id] = fact.status + ':' + fact.tRecordedAt
  }
  return result
}

/** 从夜间整理后的事实和语气手册即时投影。撤销或过期的事实不能留在另一份缓存里。 */
function pages(store: Store, scope: ChatScope, author: Ref, at: number) {
  const { owner, sessionOwner: accountId } = scope
  const paused = store.knowledgeJournal.isMemoryPaused(owner).paused
  const directory = store.context.services.twinDirectory
  const profile = paused ? null : directory?.person(owner, { accountId, participantRef: author })
  const claimRevisions: Record<string, string> = {}
  const level = scope.session ? new SessionPreferences(store.rawDb).list(owner).get(scope.session)?.level : undefined
  // A draft that may leave without the owner's eyes on it only sees what this person already knows.
  const unattended = !!level && isAutoLevel(level)
  const facts = (subjectIds: string[], keep: (c: KbClaimRecord) => boolean = () => true) => paused ? [] : store.claims.queryActiveClaims({
    owner, subjectIds, status: 'active', asOfIso: new Date(at).toISOString(), isExternalCaller: true,
  }).filter(c => usableFact(c) && keep(c)).slice(0, 12)
    .map(c => {
      claimRevisions[c.claimId] = c.status + ':' + c.tRecordedAt
      return { key: c.qualifier || c.predicate, value: String(c.value).slice(0, 400) }
    })
  return {
    claimRevisions,
    paused,
    aboutYou: () => ({
      identity: paused ? '' : directory?.identity(owner) ?? '',
      facts: facts(unattended ? ['global', owner] : ['global', owner, scope.project]),
      style: paused ? '' : directory?.style(owner, {
        scopes: [scope.session, scope.stream, `contact:${scope.stream}`, ...(scope.direct ? [author, `contact:${author}`] : [])].filter(id => id !== undefined),
        channels: [parseRef(scope.stream).platform, scope.connector],
      }) ?? '',
      level,
    }),
    person: {
      displayName: profile?.displayName ?? store.archive.accountName(scope, author), title: profile?.title, organization: profile?.organization,
      summary: unattended ? undefined : profile?.summary,
      facts: scope.direct === true ? facts(personSubjects(store, scope, author), c => !isHearsay(store.rawDb, c, author)
        && (!unattended || knownToThem(store, scope, author, c))) : [],
    },
  }
}

export function twinPages(store: Store, scope: ChatScope, author: Ref, at: number) {
  const { aboutYou, ...other } = pages(store, scope, author, at)
  return { ...other, aboutYou: aboutYou() }
}

type Pages = Pick<ReturnType<typeof pages>, 'claimRevisions' | 'paused' | 'person'>

/**
 * Whether what the agent read still holds when its answer arrives, seconds later. The directory profile is left out:
 * it counts messages, so the very message being read changes it. Everything the owner can withdraw is compared.
 */
export function pagesHold<T extends Pages>(before: T | undefined, now: T | undefined) {
  const settled = (page: T | undefined) => page && { ...page, person: page.person.facts }
  return isDeepStrictEqual(settled(before), settled(now))
}

export type TwinContext = Omit<ReturnType<typeof twinPages>, 'claimRevisions' | 'paused'> & {
  recent: Pick<ChatLine, 'at' | 'text' | 'own'>[]
  cards: { title: string; state: string; dueAt?: string; current: boolean }[]
  /** Passages from files attached to this conversation. */
  documents?: ConversationDocument[]
}

type Sources = {
  readingLane(owner: string, scope: string, version: string): ChatLane | undefined
  access(lane: ChatLane): Promise<ChatAccess | null>
  projected(lane: ChatLane, access: ChatAccess): Promise<Map<string, ChatItem>>
}

/** 同一轮里只有一份当前投影。回看消息时点的投影、拟稿和权限复查都独立读取。 */
export function wakeSources(source: Sources): Sources {
  const access = new Map<ChatLane, ChatAccess | null>()
  const items = new Map<ChatLane, Map<string, ChatItem>>()
  return {
    readingLane: (owner, scope, version) => source.readingLane(owner, scope, version),
    async access(lane) {
      if (!access.has(lane)) access.set(lane, await source.access(lane))
      return access.get(lane) ?? null
    },
    async projected(lane, grant) {
      if (grant !== access.get(lane)) throw Error('Conversation authorization changed')
      const current = items.get(lane)
      if (current) return current
      const snapshot = await source.projected(lane, grant)
      items.set(lane, snapshot)
      return snapshot
    },
  }
}

/** 线索只用来找卡片。其他会话仍需按各自的账号、授权版本和原文核对可见性。 */
export async function twinCards(store: Store, sources: Sources, lane: ChatLane, version: string,
  line: ChatLine, focus: { entry: WorkItem } | { candidates: Ref[] }, evidence: DispatchEvidence, now: () => Date) {
  const { owner } = lane.scope
  const links = new TaskLines(store.rawDb, owner)
  const detached = links.detached()
  const relevant = new Set<string>()
  function apart(item: string) {
    relevant.add(item)
    return detached.has(item)
  }
  const task = store.chats.atAnchor(lane.key, version, line.id)
  const alone = !!task && apart(task.signal.item)
  const groups = new Map<ChatLane, { version: string; ids: Set<Ref> }>()
  const include = (target: ChatLane, grant: string, id: Ref) => {
    if (target !== lane || line.id !== id) {
      const anchor = store.chats.atAnchor(target.key, grant, id)
      if (alone && anchor?.signal.item !== task?.signal.item || anchor && apart(anchor.signal.item) && anchor.signal.item !== task?.signal.item) return
    }
    const group = groups.get(target) ?? { version: grant, ids: new Set<Ref>() }
    if (group.ids.has(id)) return false
    group.ids.add(id)
    groups.set(target, group)
    return true
  }
  // 本轮可能尚未合并线索。
  include(lane, version, line.id)
  if (task) include(lane, version, task.root)
  if (line.replyTo) include(lane, version, line.replyTo)
  if (line.thread) include(lane, version, line.thread)
  if ('candidates' in focus) for (const id of focus.candidates) include(lane, version, id)
  // 连续追问可能早于上一轮的线索归并。只回溯本会话尚未入框、仍有权限的判断。
  const work = new ReadingWork(store.rawDb)
  let pending: WorkItem | undefined = 'entry' in focus ? focus.entry : undefined
  while (pending && !pending.rules && !pending.projected_at) {
    const same = pending.judgment?.same_matter
    const selected = candidateAt(pending.candidates, same)
    if (!selected) break
    const other = sources.readingLane(owner, selected.scope, selected.version)
    if (!other || !include(other, selected.version, selected.event) || other !== lane ||
      !evidence.optional(other, selected.version, selected.event)) break
    pending = work.get(selected, selected.event)
  }
  const episode = (l: ChatLane, eventId: Ref) =>
    chatEpisodeId(owner, { accountId: l.scope.sessionOwner, stream: l.scope.stream, eventId })
  const roots = alone ? [] : [...groups].flatMap(([target, group]) =>
    [...group.ids].flatMap(id => target.client.projectPerception ? [episode(target, id), artifactEpisodeId(owner, id)] : [episode(target, id)]))
  // 任务在哪条线索里以事项账本为准，本人拖动过的也在其中。还没成为任务的原话才看它自己落在哪里。
  const items = alone ? [] : [...groups].flatMap(([target, group]) => [...group.ids].flatMap(id =>
    store.chats.atAnchor(target.key, group.version, id)?.signal.item ?? []))
  const frames = items.length ? links.framesOf(items) : links.frameIds(roots)
  const siblings = frames.length ? store.rawDb.prepare(`SELECT e.episode_id,e.source_kind,i.scope,i.version,i.event
    FROM situation_episodes e JOIN reading_items i ON i.owner=e.owner AND (i.stream=e.stream_id OR e.source_kind='artifact_event')
      AND i.event=json_extract(e.event_refs_json,'$[0]') AND i.rules IS NULL
    WHERE e.owner=? AND e.situation_id IN (SELECT value FROM json_each(?))`)
    .all(owner, JSON.stringify(frames)) : []
  for (const row of siblings) {
    const other = sources.readingLane(owner, String(row.scope), String(row.version))
    const id = refSchema.parse(row.event)
    if (!other) continue
    const expected = row.source_kind === 'artifact_event' && other.client.projectPerception ? artifactEpisodeId(owner, id) : episode(other, id)
    const item = store.chats.atAnchor(other.key, String(row.version), id)?.signal.item
    if (expected === row.episode_id && (!item || links.framesOf([item]).some(frame => frames.includes(frame)))) include(other, String(row.version), id)
  }
  for (const row of links.frameRoots(frames)) {
    const other = sources.readingLane(owner, String(row.scope), String(row.version))
    if (other) include(other, String(row.version), refSchema.parse(row.event))
  }

  const cards: TwinContext['cards'] = []
  let outside = false
  // 别处会话的任务标题会进入这次判断，所以它的级别也要跟着带出去。
  let sensitivity: ChatScope['sensitivity'] | undefined
  const lookup = 'entry' in focus || frames.length || focus.candidates.length
  for (const [target, group] of lookup ? groups : []) {
    const grant = await sources.access(target)
    if (grant?.version !== group.version || target.scope.muted) continue
    const level = artifactSensitivity(store, target, group.ids)
    if (target !== lane && level === 'l4') continue
    for (const [id, item] of await sources.projected(target, grant)) {
      if (!group.ids.has(item.anchor) || apart(id) && id !== task?.signal.item || !evidence.optional(target, grant.version, item.anchor, item.peer)) continue
      if (target !== lane) {
        outside = true
        if (!sensitivity || strictness[level] > strictness[sensitivity]) sensitivity = level
      }
      cards.push({ current: target === lane && (item.anchor === line.id || item.progress?.event === line.id), title: item.data.conclusion,
        state: item.data.state, dueAt: item.data.dueAt })
    }
  }
  // 日程、PR 等非聊天任务必须从原账本独立验证。跨应用材料一律先交本人审核。
  const records = links.frameRecords(frames)
  const ledger = store.context.services.taskLedger?.()
  if (ledger) for (const record of records) {
    const read = async () => {
      const { detail } = await ledger.read(owner, now(), String(record.id), 0)
      if (!detail || detail.entityKey !== record.entity || detail.state === 'ignored' || detail.category === 'life' ||
          detail.freshness === 'UNVERIFIED' || hasSensitiveText(detail.conclusion) ||
          detail.streams.some(stream => store.funnel.isMuted(owner, { stream }))) return
      return { current: false, title: detail.conclusion, state: detail.state, dueAt: detail.dueAt }
    }
    const verified = await read()
    if (!verified) continue
    evidence.includeRecord(async () => isDeepStrictEqual(await read(), verified))
    cards.push(verified)
    outside = true
  }
  const frameCurrent = () => {
    return [...relevant].every(id => links.isDetached(id) === detached.has(id)) &&
      (!records.length || isDeepStrictEqual(records, links.frameRecords(items.length ? links.framesOf(items) : links.frameIds(roots))))
  }
  return { cards, outside, sensitivity, local: groups.get(lane)!.ids, frameCurrent }
}

/** 唤醒时只读对方资料和相关任务。本人工作页、语气和近文留到拟稿。 */
export async function wakePages(store: Store, sources: Sources, lane: ChatLane, version: string,
  line: ChatLine, candidates: Ref[], evidence: DispatchEvidence, now: () => Date) {
  const { cards, sensitivity, frameCurrent } = await twinCards(store, sources, lane, version, line, { candidates }, evidence, now)
  const read = () => {
    if (line.own || line.authorKind && line.authorKind !== 'human') return
    const { person, claimRevisions, paused } = pages(store, lane.scope, line.author, now().getTime())
    return { person, claimRevisions, paused }
  }
  const page = read()
  return {
    context: { person: page?.person, cards: cards.length ? cards : undefined },
    sensitivity,
    current: () => frameCurrent() && pagesHold(page, read()),
    evidence,
  }
}
