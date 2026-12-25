import type {
  ChiefSurfaceFocus,
  FixedTurnContextEnvelope,
  MatterLedgerPort,
  MatterReadinessView,
  MatterRelationKind,
  MatterStatus,
} from '../contracts/plan-to-nine.ts'
import type { Ref } from '../domain.ts'
import type { Store } from '../storage/store.ts'
import { TaskLines } from '../storage/task-lines.ts'
import { readCounterpartyMarkdown, readShareableAboutYouMarkdown } from './about-you.ts'
import type { DualBrainKB } from './dual-brain.ts'
import type { MemoryRouter } from './memory/router.ts'
import { formatSessionAttachedDocumentsPrompt } from './scoped-documents.ts'
import type { SensitivityLevel } from './trust.ts'

export interface ClueLineView {
  readonly fromId: string
  readonly toId: string
  readonly kind: MatterRelationKind
}

export interface ClueFrameCardSummary {
  readonly matterId: string
  readonly title: string
  readonly status: MatterStatus
  readonly clueFrameId: string | null
  readonly readiness: MatterReadinessView
}

export interface ClueFramesInspectionView {
  readonly cards: readonly ClueFrameCardSummary[]
  readonly lines: readonly ClueLineView[]
  readonly clueFrames: ReadonlyArray<{
    readonly clueFrameId: string
    readonly totalCards: number
    readonly readyCards: number
    readonly blockedOrWaitingCards: number
    readonly cardIds: readonly string[]
  }>
}

export interface FixedContextAccessFilter {
  readonly caller?: 'owner' | 'external'
  readonly maxSensitivity?: SensitivityLevel
  readonly streamSensitivity?: (stream: Ref) => SensitivityLevel
  readonly entitySensitivity?: (entityKey: string) => SensitivityLevel
  readonly excludedStreams?: () => ReadonlySet<string> | readonly string[] | undefined
  readonly onTaintObserved?: (level: SensitivityLevel, tags?: readonly string[]) => void
}

function resolveExcludedStreams(
  access: FixedContextAccessFilter | undefined,
): ReadonlySet<string> | undefined {
  const raw = access?.excludedStreams?.()
  if (!raw) return undefined
  return raw instanceof Set ? raw : new Set(Array.from(raw))
}

const L4_ENTITY_HINT_RE = /(?:^|[:/_-])l4(?:$|[:/_-])|private[-_]brain/iu

function isSensitivityWithin(actual: SensitivityLevel, ceiling: SensitivityLevel): boolean {
  if (ceiling === 'l4') return true
  if (ceiling === 'unknown') return actual !== 'l4'
  return actual === 'normal'
}

function checkStreamAccess(
  rawStream: string,
  access: FixedContextAccessFilter | undefined,
  effectiveMaxSens: SensitivityLevel,
  excluded: ReadonlySet<string> | undefined,
): { allowed: boolean; sensitivity: SensitivityLevel } {
  const refIdx = rawStream.indexOf('ref:')
  const canonicalRef = refIdx >= 0 ? rawStream.slice(refIdx) : rawStream
  if (excluded?.has(rawStream) || excluded?.has(canonicalRef)) return { allowed: false, sensitivity: 'l4' }
  if (!access) return { allowed: true, sensitivity: 'normal' }
  if (!canonicalRef.startsWith('ref:')) {
    return { allowed: effectiveMaxSens === 'l4', sensitivity: 'unknown' }
  }
  const sens: SensitivityLevel = access.streamSensitivity
    ? access.streamSensitivity(canonicalRef as Ref)
    : (effectiveMaxSens === 'l4' ? 'normal' : 'unknown')
  return { allowed: isSensitivityWithin(sens, effectiveMaxSens), sensitivity: sens }
}

function checkEntityAccess(
  entityKey: string,
  access: FixedContextAccessFilter | undefined,
  effectiveMaxSens: SensitivityLevel,
): { allowed: boolean; sensitivity: SensitivityLevel } {
  if (!access) return { allowed: true, sensitivity: 'normal' }
  const sens: SensitivityLevel = access.entitySensitivity
    ? access.entitySensitivity(entityKey)
    : (L4_ENTITY_HINT_RE.test(entityKey) ? 'l4' : 'normal')
  return { allowed: isSensitivityWithin(sens, effectiveMaxSens), sensitivity: sens }
}

function isSubjectAccessible(params: {
  streams: readonly string[]
  entities: readonly string[]
  explicitSensitivity?: SensitivityLevel
  access: FixedContextAccessFilter | undefined
}): boolean {
  const { streams, entities, explicitSensitivity, access } = params
  if (!access) return true
  const effectiveMaxSens: SensitivityLevel = access.caller === 'external'
    ? 'normal'
    : (access.maxSensitivity ?? 'l4')
  const excluded = resolveExcludedStreams(access)

  if (explicitSensitivity && !isSensitivityWithin(explicitSensitivity, effectiveMaxSens)) {
    return false
  }
  if (effectiveMaxSens !== 'l4' && streams.length === 0 && entities.length === 0 && !explicitSensitivity) {
    return false
  }

  let highestObserved: SensitivityLevel = explicitSensitivity ?? 'normal'
  const taintTags: string[] = []
  for (const s of streams) {
    const res = checkStreamAccess(s, access, effectiveMaxSens, excluded)
    if (!res.allowed) return false
    if (res.sensitivity === 'l4') {
      highestObserved = 'l4'
      taintTags.push(`stream:${s}`)
    } else if (res.sensitivity === 'unknown' && highestObserved === 'normal') {
      highestObserved = 'unknown'
      taintTags.push(`stream:${s}`)
    }
  }
  for (const e of entities) {
    const res = checkEntityAccess(e, access, effectiveMaxSens)
    if (!res.allowed) return false
    if (res.sensitivity === 'l4') {
      highestObserved = 'l4'
      taintTags.push(`entity:${e}`)
    } else if (res.sensitivity === 'unknown' && highestObserved === 'normal') {
      highestObserved = 'unknown'
      taintTags.push(`entity:${e}`)
    }
  }
  if (highestObserved !== 'normal') {
    access.onTaintObserved?.(highestObserved, taintTags.length > 0 ? taintTags : [`matter:${highestObserved}`])
  }
  return true
}

function mapLegacyStateToMatterStatus(rawState: string | undefined): MatterStatus {
  switch (rawState) {
    case 'waiting_other':
    case 'owed_by_other':
      return 'waiting_other'
    case 'done':
    case 'resolved':
      return 'resolved'
    case 'snoozed':
      return 'snoozed'
    case 'ignored':
      return 'ignored'
    case 'in_progress':
      return 'in_progress'
    default:
      return 'pending_owner'
  }
}

export function resolveSessionBackedStreams(store: Store, owner: string, rawValues: readonly string[]): string[] {
  const out: string[] = []
  let hasReadingTable: boolean | undefined
  for (const val of rawValues) {
    if (!val) continue
    if (val.includes('ref:')) { out.push(val); continue }
    if (hasReadingTable === undefined) {
      hasReadingTable = Boolean(store.rawDb.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reading_items'").get())
    }
    if (hasReadingTable) {
      const mapped = store.rawDb.prepare('SELECT DISTINCT stream FROM reading_items WHERE owner = ? AND session = ? LIMIT 8')
        .all(owner, val) as Array<{ stream?: string }>
      if (mapped.length > 0) {
        for (const r of mapped) if (r.stream) out.push(r.stream)
        continue
      }
    }
    out.push(val)
  }
  return out
}

function sanitizeMatterReadiness(
  raw: MatterReadinessView,
  allById: ReadonlyMap<string, { title: string }>,
  allowedIds: ReadonlySet<string>,
): MatterReadinessView {
  const hadHiddenWait = raw.waitingOnMatterIds.some(id => !allowedIds.has(id))
  const hadHiddenOrder = raw.predecessorOrderMatterIds.some(id => !allowedIds.has(id))
  const hadHiddenConflict = raw.conflictMatterIds.some(id => !allowedIds.has(id))
  const waitingOnMatterIds = raw.waitingOnMatterIds.filter(id => allowedIds.has(id))
  const predecessorOrderMatterIds = raw.predecessorOrderMatterIds.filter(id => allowedIds.has(id))
  const conflictMatterIds = raw.conflictMatterIds.filter(id => allowedIds.has(id))
  let pausedBecause = raw.pausedBecause
  if (pausedBecause) {
    let leakedHidden = hadHiddenWait || hadHiddenOrder || hadHiddenConflict
    if (!leakedHidden) {
      for (const [id, meta] of allById.entries()) {
        if (!allowedIds.has(id) && (pausedBecause.includes(id) || (meta.title && pausedBecause.includes(meta.title)))) {
          leakedHidden = true
          break
        }
      }
    }
    if (leakedHidden) {
      const parts: string[] = []
      for (const id of [...waitingOnMatterIds, ...predecessorOrderMatterIds]) {
        const t = allById.get(id)?.title
        if (t) parts.push(`因「${t}」未完成而暂缓`)
      }
      for (const id of conflictMatterIds) {
        const t = allById.get(id)?.title
        if (t) parts.push(`因与「${t}」冲突而暂缓`)
      }
      parts.push('因存在未核实或受限的前置事项而暂缓')
      pausedBecause = [...new Set(parts)].join('；')
    }
  }
  return {
    matterId: raw.matterId,
    canStart: raw.canStart,
    waitingOnMatterIds,
    predecessorOrderMatterIds,
    conflictMatterIds,
    ...(pausedBecause ? { pausedBecause } : {}),
  }
}

export function inspectClueFramesAndReadiness(
  store: Store,
  owner: string,
  now = new Date(),
  access?: FixedContextAccessFilter,
): ClueFramesInspectionView {
  const svcs = store.context.services as {
    matterLedger?: MatterLedgerPort
    inboxSourceRuntime?: { matterLedger?: MatterLedgerPort }
  }
  const matterLedger = svcs.matterLedger ?? svcs.inboxSourceRuntime?.matterLedger
  if (matterLedger) {
    const allMatters = matterLedger.listMatters(owner)
    const allById = new Map(allMatters.map(m => [m.matterId, { title: m.title }]))
    const matters = allMatters.filter((m) => {
      const mRec = m as unknown as {
        stream?: string | null
        streams?: readonly string[]
        primarySessionId?: string | null
        sessionIds?: readonly string[]
        sourceRefs?: readonly string[]
        counterpartRefs?: readonly string[]
        entityRefs?: readonly string[]
        evidence?: readonly { sessionId?: string; ref?: string }[]
        sensitivity?: SensitivityLevel
      }
      const rawStreams = [
        ...(typeof mRec.stream === 'string' && mRec.stream ? [mRec.stream] : []),
        ...(Array.isArray(mRec.streams) ? mRec.streams.filter((x): x is string => typeof x === 'string' && x.length > 0) : []),
        ...(typeof mRec.primarySessionId === 'string' && mRec.primarySessionId ? [mRec.primarySessionId] : []),
        ...(Array.isArray(mRec.sessionIds) ? mRec.sessionIds.filter((x): x is string => typeof x === 'string' && x.length > 0) : []),
        ...(Array.isArray(mRec.sourceRefs) ? mRec.sourceRefs.filter((x): x is string => typeof x === 'string' && x.length > 0) : []),
        ...(Array.isArray(mRec.evidence) ? mRec.evidence.flatMap(ev => [ev?.sessionId, ev?.ref]).filter((x): x is string => typeof x === 'string' && x.length > 0) : []),
      ]
      const streams = resolveSessionBackedStreams(store, owner, rawStreams)
      const entities = [
        ...(Array.isArray(mRec.entityRefs) ? mRec.entityRefs.filter((x): x is string => typeof x === 'string' && x.length > 0) : []),
        ...(Array.isArray(mRec.counterpartRefs) ? mRec.counterpartRefs.filter((x): x is string => typeof x === 'string' && x.length > 0) : []),
      ]
      return isSubjectAccessible({
        streams,
        entities,
        explicitSensitivity: mRec.sensitivity,
        access,
      })
    })
    const allowedIds = new Set(matters.map(m => m.matterId))
    const relations = matterLedger
      .listRelations(owner)
      .filter(r => allowedIds.has(r.fromMatterId) && allowedIds.has(r.toMatterId))
    const evalWithVisibility = matterLedger.evaluateReadiness.bind(matterLedger) as (
      o: string,
      mid: string,
      opts?: { readonly isMatterVisible?: (cand: { readonly matterId: string }) => boolean },
    ) => MatterReadinessView
    const cards: ClueFrameCardSummary[] = matters.map(m => ({
      matterId: m.matterId,
      title: m.title,
      status: m.status,
      clueFrameId: m.clueFrameId,
      readiness: sanitizeMatterReadiness(
        evalWithVisibility(owner, m.matterId, { isMatterVisible: cand => allowedIds.has(cand.matterId) }),
        allById,
        allowedIds,
      ),
    }))
    const lines: ClueLineView[] = relations.map(r => ({
      fromId: r.fromMatterId,
      toId: r.toMatterId,
      kind: r.kind,
    }))
    return {
      cards,
      lines,
      clueFrames: summarizeFrames(cards),
    }
  }

  const taskLines = new TaskLines(store.rawDb, owner)
  const rawLines = taskLines.list()
  const allLines: ClueLineView[] = rawLines.map(l => ({
    fromId: l.from,
    toId: l.to,
    kind: l.kind,
  }))

  const midnight = new Date(now)
  midnight.setHours(0, 0, 0, 0)
  const ledger = store.ledger(midnight.toISOString())
  const openItems = [...ledger.pending_me, ...ledger.waiting_other].filter(item =>
    isSubjectAccessible({
      streams: item.streams ?? [],
      entities: item.entityKey ? [item.entityKey] : [],
      access,
    }),
  )
  const doneSet = new Set(ledger.done_today.map(d => d.id))

  const cards: ClueFrameCardSummary[] = openItems.slice(0, 40).map((item) => {
    const waitingOn = allLines
      .filter(l => l.kind === 'wait' && l.toId === item.id && !doneSet.has(l.fromId))
      .map(l => l.fromId)
    const predOrder = allLines
      .filter(l => l.kind === 'order' && l.toId === item.id && !doneSet.has(l.fromId))
      .map(l => l.fromId)
    const conflicts = allLines
      .filter(l => l.kind === 'conflict' && (l.fromId === item.id || l.toId === item.id))
      .map(l => (l.fromId === item.id ? l.toId : l.fromId))
    const canStart = waitingOn.length === 0 && conflicts.length === 0
    const pausedBecause = conflicts.length > 0
      ? `conflict_with:${conflicts.join(',')}`
      : waitingOn.length > 0
        ? `waiting_on:${waitingOn.join(',')}`
        : undefined
    const clueFrameId = item.entityKey ? `clue:${item.entityKey}` : null
    return {
      matterId: item.id,
      title: item.conclusion,
      status: mapLegacyStateToMatterStatus(item.state),
      clueFrameId,
      readiness: {
        matterId: item.id,
        canStart,
        waitingOnMatterIds: waitingOn,
        predecessorOrderMatterIds: predOrder,
        conflictMatterIds: conflicts,
        ...(pausedBecause ? { pausedBecause } : {}),
      },
    }
  })

  const allowedCardIds = new Set(cards.map(c => c.matterId))
  const lines = access
    ? allLines.filter(l => allowedCardIds.has(l.fromId) && allowedCardIds.has(l.toId))
    : allLines

  return {
    cards,
    lines,
    clueFrames: summarizeFrames(cards),
  }
}

function summarizeFrames(cards: readonly ClueFrameCardSummary[]) {
  const byFrame = new Map<string, ClueFrameCardSummary[]>()
  for (const card of cards) {
    const fid = card.clueFrameId ?? 'unframed'
    let arr = byFrame.get(fid)
    if (!arr) {
      arr = []
      byFrame.set(fid, arr)
    }
    arr.push(card)
  }
  return [...byFrame.entries()].map(([clueFrameId, list]) => ({
    clueFrameId,
    totalCards: list.length,
    readyCards: list.filter(c => c.readiness.canStart && c.status !== 'resolved').length,
    blockedOrWaitingCards: list.filter(c => !c.readiness.canStart).length,
    cardIds: list.map(c => c.matterId),
  }))
}

/**
 * Characters each block may take in every turn, however much the owner has. An agent keeps each turn it was sent,
 * so whatever goes over is paid for again at every later step. The rest is reached with the tool named where it is cut.
 */
const BLOCK_CHARS = { aboutOwner: 1_500, counterpart: 1_200, matters: 1_800, messages: 2_400, documents: 1_600 } as const

/** Whole lines up to `max` characters, then how to get the rest. */
function capLines(lines: readonly string[], max: number, rest: (left: number) => string): string {
  let used = 0
  const kept = lines.findIndex(line => (used += line.length + 1) > max)
  if (kept < 0) return lines.join('\n')
  const shown = kept === 0 ? [lines[0]!.slice(0, max)] : lines.slice(0, kept)
  return [...shown, `[${rest(lines.length - shown.length)}]`].join('\n')
}

export function buildChiefFixedTurnContextEnvelope(params: {
  owner: string
  store: Store
  dualBrain?: DualBrainKB
  memoryRouter?: MemoryRouter | object
  activeSessionId?: string
  activeStream?: Ref
  counterpartRef?: Ref | string
  chiefFocus?: ChiefSurfaceFocus
  access?: FixedContextAccessFilter
  /** How private the selected chat may be, where that differs from the rest of the context. */
  chatCeiling?: SensitivityLevel
  now?: Date
}): { envelope: FixedTurnContextEnvelope; attachedDocsPrompt: string } {
  const { owner, store, access } = params
  const fullRouter = params.memoryRouter && 'dualBrain' in params.memoryRouter
    ? (params.memoryRouter as MemoryRouter)
    : undefined
  const dualBrain = params.dualBrain ?? fullRouter?.dualBrain
  const paused = store.knowledgeJournal.isMemoryPaused(owner).paused
  const isExternal = access?.caller === 'external'
  const effectiveMaxSens: SensitivityLevel = isExternal ? 'normal' : (access?.maxSensitivity ?? 'l4')
  const chatMaxSens = isExternal ? 'normal' : params.chatCeiling ?? effectiveMaxSens
  const excluded = resolveExcludedStreams(access)

  const customStandaloneRouter = Boolean(params.memoryRouter && !fullRouter && !params.dualBrain)
  const aboutOwnerMarkdown = paused || customStandaloneRouter
    ? ''
    : readShareableAboutYouMarkdown({ owner, store, dualBrain })

  const counterpartAllowed = !params.counterpartRef
    || (typeof params.counterpartRef === 'string' && params.counterpartRef.startsWith('ref:')
        ? checkStreamAccess(params.counterpartRef, access, chatMaxSens, excluded).allowed
        : checkEntityAccess(String(params.counterpartRef), access, effectiveMaxSens).allowed)

  const counterpartMarkdown = paused || !counterpartAllowed
    ? null
    : readCounterpartyMarkdown({
        owner,
        counterpartRef: params.counterpartRef,
        store,
        dualBrain,
        people: fullRouter?.people,
        claims: fullRouter?.claims ?? store.claims,
      })

  const clueView = inspectClueFramesAndReadiness(store, owner, params.now, access)
  const mattersAndClues = clueView.cards.filter(card => card.status !== 'resolved' && card.status !== 'ignored')

  const recentMessages: Array<FixedTurnContextEnvelope['recentMessages'][number]> = []
  let activeStreamPermitted = true
  if (params.activeStream) {
    const streamCheck = checkStreamAccess(params.activeStream, access, chatMaxSens, excluded)
    activeStreamPermitted = streamCheck.allowed
    if (streamCheck.allowed) {
      if (streamCheck.sensitivity !== 'normal') {
        access?.onTaintObserved?.(streamCheck.sensitivity, [`stream:${params.activeStream}`])
      }
      const rows = store.rawDb
        .prepare('SELECT id, data, plain_text, occurred_at FROM events WHERE stream = ? ORDER BY occurred_at DESC LIMIT 8')
        .all(params.activeStream) as Array<{ id: string; data: string; plain_text: string; occurred_at: string }>
      for (const r of rows) {
        // Chat messages keep their words here. Older records may carry them in the event itself.
        let text = r.plain_text.trim()
        let authorLabel = 'participant'
        let isOwner = false
        try {
          const parsed = JSON.parse(r.data) as Record<string, unknown>
          text ||= typeof parsed.text === 'string' ? parsed.text.trim() : (typeof parsed.summary === 'string' ? parsed.summary.trim() : '')
          authorLabel = typeof parsed.authorName === 'string' ? parsed.authorName : (typeof parsed.author === 'string' ? parsed.author : 'participant')
          isOwner = parsed.isSelf === true || parsed.author === owner
        } catch {
          // The text above stands on its own.
        }
        if (!text) continue
        recentMessages.push({
          ref: r.id,
          authorLabel,
          isOwner,
          occurredAtIso: r.occurred_at,
          text: text.slice(0, 400),
        })
      }
    }
  }

  let attachedDocsPrompt = ''
  if (!paused && !isExternal && activeStreamPermitted && params.activeSessionId && dualBrain) {
    try {
      attachedDocsPrompt = formatSessionAttachedDocumentsPrompt(
        dualBrain.workAdapter.getDatabase(),
        owner,
        params.activeSessionId,
        BLOCK_CHARS.documents,
      )
    } catch {
      attachedDocsPrompt = ''
    }
  }

  return {
    envelope: {
      aboutOwnerMarkdown,
      counterpartMarkdown,
      mattersAndClues,
      recentMessages,
      ...(params.chiefFocus ? { chiefFocus: params.chiefFocus } : {}),
    },
    attachedDocsPrompt,
  }
}

export function formatChiefFixedTurnContextPrompt(
  envelope: FixedTurnContextEnvelope,
  attachedDocsPrompt = '',
): string {
  const blocks: string[] = []
  if (envelope.aboutOwnerMarkdown.trim()) {
    blocks.push(`[Block 1 · About You]\n${capLines(envelope.aboutOwnerMarkdown.trim().split('\n'), BLOCK_CHARS.aboutOwner,
      () => 'Shortened. The whole page: memory_read, brain work, slug system/about-you')}`)
  }
  if (envelope.counterpartMarkdown?.trim()) {
    blocks.push(`[Block 2 · Counterparty]\n${capLines(envelope.counterpartMarkdown.trim().split('\n'), BLOCK_CHARS.counterpart,
      () => 'Shortened. More about this person: query_kb')}`)
  }
  if (envelope.mattersAndClues.length > 0) {
    const lines = envelope.mattersAndClues.map((m) => {
      const ready = m.readiness.canStart ? 'canStart=true' : `canStart=false (${m.readiness.pausedBecause ?? 'blocked'})`
      const frame = m.clueFrameId ? ` frame=${m.clueFrameId}` : ''
      return `- [${m.matterId}] ${m.title.length > 80 ? `${m.title.slice(0, 79)}…` : m.title} | status=${m.status}${frame} | ${ready}`
    })
    blocks.push(`[Block 3 · Matters & Clue Frames]\n${capLines(lines, BLOCK_CHARS.matters, left => `${left} more open: list_matters`)}`)
  }
  if (envelope.recentMessages.length > 0 || attachedDocsPrompt.trim()) {
    const msgLines = envelope.recentMessages.map(
      m => `- (${m.occurredAtIso}) ${m.isOwner ? '[You]' : m.authorLabel} [${m.ref}]: ${m.text}`,
    )
    const parts = [
      ...(msgLines.length > 0 ? [capLines(msgLines, BLOCK_CHARS.messages, () => 'Earlier messages: get_thread')] : []),
      ...(attachedDocsPrompt.trim() ? [`[Session-Attached Documents]\n${attachedDocsPrompt.trim()}`] : []),
    ]
    blocks.push(`[Block 4 · Recent Messages & Session Attachments]\n${parts.join('\n\n')}`)
  }
  if (envelope.chiefFocus) {
    const f = envelope.chiefFocus
    const extras = [
      f.activeTabId ? `tab=${f.activeTabId}` : '',
      f.editAppRequested ? 'editAppRequested=true' : '',
      f.stateSummary ? `state=${f.stateSummary}` : '',
    ].filter(Boolean).join(' | ')
    blocks.push(`[Block 5 · Selected Surface Focus]\nkind=${f.kind} target=${f.targetId} title="${f.title}"${extras ? ` | ${extras}` : ''}`)
  }
  return blocks.join('\n\n')
}
