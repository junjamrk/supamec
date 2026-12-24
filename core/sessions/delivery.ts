import { isDeepStrictEqual } from 'node:util'
import { cardOf, currentDelivery, pauseSuggestions } from './cards.ts'
import type { SourceService } from '../connectors/source-service.ts'
import { messageRefSchema, parseRef, participantRefSchema, refSchema, type Ref } from '../domain.ts'
import type { OutboundGate, CreateDraftInput } from '../outbound/gate.ts'
import { OutboundError, type OutboundIntentRecord, type ProvenanceItem } from '../outbound/intents.ts'
import type { AutonomyLevel } from '../policy/autonomy.ts'
import type { Store } from '../storage/store.ts'
import type { DeliveryDecision, SessionMessage, SessionRecord, StreamSeed } from './model.ts'
import { replyPermit } from '../reading/task-gate.ts'
import { pendingReply } from './reply-obligations.ts'
import { currentReply, ownerSpoke, replyContext, replyHead } from './reply-context.ts'
import { sessionChanges, sessionMessages } from './streams.ts'

export type Conversation = { record: SessionRecord; seed: StreamSeed }

export function canDeliver(sources: SourceService | undefined, seed: StreamSeed) {
  const member = seed.key[2]
  return seed.kind !== 'connection' && seed.streams.length === 1 && !!member && sources?.canDeliver(seed.readers ?? [seed.source.id], member) === true
}

const project = (session: SessionRecord) => 'session/' + session.id

export function belongs({ record, seed }: Conversation, intent: OutboundIntentRecord) {
  const kindMatches = seed.kind === 'person' ? intent.targetKind === 'dm' : intent.targetKind !== 'dm'
  return kindMatches && intent.owner === record.owner && intent.project === project(record) && seed.streams.includes(intent.target)
    && intent.sendChannel?.startsWith('source.') && intent.grantVersion.startsWith('source:')
    && (intent.op.kind === 'send' || intent.op.kind === 'reply')
}

export function deliveryView(row: OutboundIntentRecord, gate?: OutboundGate) {
  const card = cardOf(row)
  return {
    ...(card && { channel: card.channel, messageId: card.messageId }),
    ...(row.autonomy === 'auto_undo' && gate && { undo: gate.undoStatus(row.owner, row.idempotencyKey) }),
    id: row.idempotencyKey, state: row.state, level: row.autonomy ?? 'ask' as const,
    text: gate?.pendingSessionText(row) ?? row.effectiveText ?? (row.op.kind === 'send' || row.op.kind === 'reply' ? row.op.text : ''),
    redLines: row.redLines.map(hit => hit.code), version: row.draftRevision,
    createdAt: row.createdAt, receipt: row.receipt, evidence: row.evidence?.kind,
  }
}

/**
 * E5 (Blocker #3 fix): Returns a verified synced directory group roster ONLY when the conversation
 * directory explicitly stored a COMPLETE, well-formed member list (`members.length >= 2`,
 * `rosterComplete !== false`, EVERY member is a valid participant ref, includes `member`,
 * AND contains every observed author in the session). Never accepts partial/inconsistent rosters!
 */
export function resolveVerifiedDirectoryRoster(
  store: Store | undefined,
  target: Ref,
  member: Ref,
  observedAuthors: readonly string[],
): string[] | null {
  if (!store) return null
  const row = store.rawDb.prepare('SELECT data FROM conversations WHERE ref = ?').get(target) as { data?: string } | undefined
  if (!row?.data) return null
  try {
    const conv = JSON.parse(String(row.data)) as { members?: unknown; rosterComplete?: unknown }
    if (!Array.isArray(conv.members) || conv.rosterComplete === false) return null
    if (conv.members.length < 2) return null
    if (!conv.members.every((m): m is string => typeof m === 'string' && participantRefSchema.safeParse(m).success)) {
      return null
    }
    const memberSet = new Set(conv.members)
    if (memberSet.size < 2 || !memberSet.has(member)) return null
    if (observedAuthors.some(a => !memberSet.has(a))) return null
    return [...memberSet]
  } catch {
    return null
  }
}

/**
 * E5 (Blocker #4 fix): Universal delivery & group roster resolution across ALL connectors.
 * Requires `rosterComplete !== false` and a complete, valid roster containing the owner AND
 * every observed participant; sets `rosterSource` so `authority.ts` can re-verify inside `permit()`.
 */
export async function resolveDelivery(sources: SourceService, { seed }: Conversation, store?: Store) {
  if (!canDeliver(sources, seed)) throw new OutboundError(403, 'invalid_state', 'Select a connected conversation')
  const target = refSchema.parse(seed.streams[0])
  const member = participantRefSchema.parse(seed.key[2])
  const routed = await sources.route(seed.readers ?? [seed.source.id], member, target) as
    Awaited<ReturnType<SourceService['route']>> & { rosterComplete?: boolean }
  const { groupMembers, outsideMembers = [], confirmMessage, confirmHead, rosterComplete, ...route } = routed
  let rosterVerified = true
  let rosterSource: 'dm' | 'connector' | 'directory' | 'unverified' = 'dm'
  let recipients: readonly string[]
  if (seed.kind === 'person') {
    recipients = seed.authors
  } else if (groupMembers !== undefined) {
    const allValid = rosterComplete !== false
      && Array.isArray(groupMembers)
      && groupMembers.every(m => typeof m === 'string' && participantRefSchema.safeParse(m).success)
    const set = allValid ? new Set(groupMembers) : new Set<string>()
    rosterVerified = allValid && set.size >= 2 && set.has(member) && seed.authors.every(a => set.has(a))
    rosterSource = rosterVerified ? 'connector' : 'unverified'
    recipients = rosterVerified ? [...set] : []
  } else {
    const dirRoster = resolveVerifiedDirectoryRoster(store, target, member, seed.authors)
    rosterVerified = dirRoster !== null
    rosterSource = rosterVerified ? 'directory' : 'unverified'
    recipients = dirRoster ?? seed.authors
  }
  const audience = [...new Set(recipients.map(ref => participantRefSchema.parse(ref)))].sort()
  return { route, target, member, audience, outsideMembers, rosterVerified, rosterSource, confirmMessage, confirmHead }
}

function replySource({ provenance }: Pick<CreateDraftInput, 'provenance'>) {
  return provenance?.find(item => item.kind === 'entity' && messageRefSchema.safeParse(item.ref).success)?.ref
}

function threadOrigin(store: Store, seed: StreamSeed, member: Ref, last: SessionMessage | undefined) {
  if (!last) return
  const reader = { connector: seed.source.id, sessionOwner: member }
  const row = store.archive.forAccount(messageRefSchema.parse(last.id), reader)
  if (!row || row.stream !== seed.streams[0] || row.isSelf !== last.isSelf ||
      row.thread !== row.replyTo || row.thread === row.id) {
    throw new OutboundError(409, 'stale_approval', 'Original message is no longer available')
  }
  if (!row.isSelf || row.thread) return row
}

/** 回答某条来信的自动发送：先让来源证明本地看到的最新一条仍是会话里最新的一条。 */
async function headIsCurrent(
  store: Store, seed: StreamSeed, member: Ref, confirmHead: Awaited<ReturnType<typeof resolveDelivery>>['confirmHead'],
) {
  const last = sessionMessages(store, seed, 1)[0]
  if (!confirmHead || !last) return false
  const row = store.archive.forAccount(messageRefSchema.parse(last.id), { connector: seed.source.id, sessionOwner: member })
  return !!row && await confirmHead(row)
}

export async function matchesThread(
  store: Store, { seed }: Conversation, delivery: Awaited<ReturnType<typeof resolveDelivery>>, row: OutboundIntentRecord, automatic = false,
) {
  const { member, confirmMessage } = delivery
  const card = cardOf(row)
  if (automatic && card?.messageId && !await headIsCurrent(store, seed, member, delivery.confirmHead)) return false
  const latest = () => sessionMessages(store, seed, 1)[0]
  const timerFollowUp = row.sourceReply?.followUp
  const source = replySource(row)
  // Major #10/#11 (M3): Route timer-driven follow-ups strictly from the timer anchor's thread context
  // (preserving threaded replies even when `confirmMessage` is absent!), verifying head separately.
  if (timerFollowUp?.timerId && card?.messageId === timerFollowUp.event) {
    const anchorRow = store.archive.forAccount(messageRefSchema.parse(card.messageId), { connector: seed.source.id, sessionOwner: member })
    if (!anchorRow || anchorRow.stream !== row.target || anchorRow.thread !== anchorRow.replyTo || anchorRow.thread === anchorRow.id) {
      return false
    }
    if (anchorRow.thread) {
      if (row.op.kind !== 'reply' || !row.op.inThread || row.op.target !== anchorRow.thread || source !== anchorRow.id) return false
    } else if (row.op.kind !== 'send' || source || row.sourceAuto?.inboundReplyTo) {
      return false
    }
    if (confirmMessage && !await confirmMessage(anchorRow, automatic ? row.audience : undefined)) return false
    const head = latest()
    if (!head) return true
    const headRow = store.archive.forAccount(messageRefSchema.parse(head.id), { connector: seed.source.id, sessionOwner: member })
    if (!headRow || headRow.stream !== row.target) return false
    if (confirmMessage && !await confirmMessage(headRow, automatic ? row.audience : undefined)) return false
    return latest()?.id === headRow.id
  }
  if (!confirmMessage) return row.op.kind !== 'reply'
  if (card && !card.messageId) {
    return row.op.kind === 'send' && row.runId?.startsWith('automation-') === true &&
      row.provenance.some(item => item.kind === 'entity' && item.ref === row.sourceRef)
  }
  const replaced = row.sourceReply?.replaces && store.outbound.getIntent(row.owner, row.sourceReply.replaces.id)
  const scheduled = replaced && cardOf(replaced)
  if (scheduled && !scheduled.messageId) return row.op.kind === 'send'
  const original = threadOrigin(store, seed, member, latest())
  if (original?.thread) {
    if (row.op.kind !== 'reply' || !row.op.inThread || row.op.target !== original.thread || source !== original.id) return false
  } else if (row.op.kind !== 'send' || source || row.sourceAuto?.inboundReplyTo) return false
  const completion = row.sourceReply?.task?.completion
  if (!original && (timerFollowUp?.kind === 'reminder' || (completion && completion === card?.messageId)) && latest()?.isSelf) {
    const head = latest()
    if (!head || head.id !== card?.messageId) return false
    const sent = store.archive.forAccount(messageRefSchema.parse(head.id), { connector: seed.source.id, sessionOwner: member })
    return !!sent && sent.isSelf && sent.author === member && sent.stream === row.target &&
      await confirmMessage(sent, automatic ? row.audience : undefined) && latest()?.id === sent.id
  }
  if (!original) return !card?.messageId
  if (card?.messageId && card.messageId !== original.id) return false
  return await confirmMessage(original, automatic ? row.audience : undefined) && latest()?.id === original.id
}

type ReplyReview = {
  now: number
  replyRevision: string
  obligations?: NonNullable<OutboundIntentRecord['sourceReply']>['obligations']
  knowledgeRevisions?: readonly string[]
}

export async function deliveryDraft(
  store: Store, sources: SourceService, entry: Conversation, text: string, requestId: string,
  level: AutonomyLevel, purpose: 'reply' | 'scheduled' | 'inbound' = 'reply', review?: ReplyReview,
  anchorMessageId?: Ref,
): Promise<CreateDraftInput> {
  const { seed, record } = entry
  if (level === 'observe') throw new OutboundError(403, 'invalid_state', 'Observation only')
  const history = sessionChanges(store, seed)
  const last = anchorMessageId
    ? history.find(item => item.message.id === anchorMessageId)?.message
    : history.at(-1)?.message
  const context = purpose === 'reply' ? replyContext(store, sources, entry) : undefined
  const obligations = review?.obligations
  if (review && obligations && (context?.card || !pendingReply(store, entry, obligations) ||
      !(await replyPermit(store, record.owner, obligations, review.now))?.())) {
    throw new OutboundError(409, 'stale_approval', 'Review the current items in the conversation')
  }
  if (review && review.replyRevision !== context?.revision) {
    throw new OutboundError(409, 'stale_approval', 'The conversation changed before review')
  }
  const sourceReply = context ? { ...context.sourceReply, ...(obligations && { obligations }) }
    : purpose === 'inbound' ? { head: replyHead(store, seed) } : undefined
  const { route, member, audience, outsideMembers, target, confirmMessage } = await resolveDelivery(sources, entry, store)
  const threaded = purpose !== 'scheduled' && (!context?.card || cardOf(context.card)?.messageId)
  const original = threaded && (confirmMessage || Boolean(anchorMessageId)) ? threadOrigin(store, seed, member, last) : undefined
  const provenance: ProvenanceItem[] = [{ kind: 'conversation', ref: target, sensitivity: 'unknown' }]
  if (original?.thread) provenance.push({ kind: 'entity', ref: original.id, sensitivity: 'unknown' })
  const hasSent = history.some(item => ownerSpoke(item) && item.message.stream === target && item.message.author === member)
  const { tenant: ownerTenant, platform } = parseRef(member)
  const externalMembers = [...new Set([...outsideMembers,
    ...audience.filter(ref => parseRef(ref).tenant !== ownerTenant || parseRef(ref).platform !== platform)])]
  return {
    owner: record.owner, initiatedBy: 'owner', project: project(record),
    ...(sourceReply && { sourceReply }),
    sourceRef: JSON.stringify(['session', record.id, requestId]),
    target, targetKind: seed.kind === 'person' ? 'dm' : 'group',
    op: original?.thread ? { kind: 'reply', target: original.thread, inThread: true, text } : { kind: 'send', text },
    ...route, audience, ownerTenant, externalMembers, sourceMembers: audience,
    ownerHasSentToTarget: hasSent, ownerHasPostedInTarget: hasSent,
    contactRef: seed.kind === 'person' ? seed.authors[0] : target,
    hasMentionAll: /@(all|channel|here|everyone|所有人|全体成员)|<!(channel|here|everyone)>/iu.test(text),
    knowledgeRevisions: review?.knowledgeRevisions ?? [], provenance,
    requestedLevel: level,
  }
}

export function deliveryHistory(gate: OutboundGate, entry: Conversation, sources: SourceService | undefined) {
  return gate.listIntents(entry.record.owner, { project: project(entry.record), limit: 50, order: 'desc' })
    .filter(row => belongs(entry, row) && currentDelivery(sources, entry.seed, row)).map(row => deliveryView(row, gate))
}

export async function prepareDelivery(gate: OutboundGate, draft: CreateDraftInput, entry: Conversation) {
  const previous = gate.listIntents(draft.owner, { sourceRef: draft.sourceRef, limit: 1 })[0]
  if (previous) {
    if (!belongs(entry, previous) || previous.grantVersion !== draft.grantVersion || !isDeepStrictEqual(previous.op, draft.op)
      || !isDeepStrictEqual(previous.sourceReply, draft.sourceReply) || replySource(previous) !== replySource(draft)
      || !isDeepStrictEqual(previous.knowledgeRevisions, [...new Set(draft.knowledgeRevisions)].sort())) {
      throw new OutboundError(409, 'invalid_state', 'Delivery request already used')
    }
    return deliveryView(previous)
  }
  return deliveryView(await gate.createDraftAsync(draft))
}

export async function decideDelivery(
  gate: OutboundGate, sources: SourceService, entry: Conversation, id: string,
  decision: DeliveryDecision,
  store: Store, nowMs: number,
) {
  const owner = entry.record.owner
  const row = gate.getIntent(owner, id)
  if (!row || !belongs(entry, row)) throw new OutboundError(404, 'invalid_state', 'Unknown delivery')
  if (!currentDelivery(sources, entry.seed, row)) throw new OutboundError(409, 'stale_approval', 'Source installation changed')
  if (row.draftRevision !== decision.version) throw new OutboundError(409, 'stale_approval', 'The draft changed')
  if (row.state !== 'draft') return deliveryView(row)
  if (decision.decision === 'visible') {
    if (row.autonomy !== 'auto_undo' || !cardOf(row)) return deliveryView(row, gate)
    gate.markVisible(owner, id, decision.continuousMs)
    if (gate.undoStatus(owner, id).phase === 'elapsed') await gate.tryExecuteAutoUndo(owner, id)
    return deliveryView(gate.getIntent(owner, id) ?? row, gate)
  }
  if (decision.decision === 'pause_suggestions') {
    if (cardOf(row)?.channel !== 'suggest') throw new OutboundError(400, 'invalid_state', 'Suggestion required')
    const dismissed = gate.rejectDraft(owner, id)
    pauseSuggestions(store, owner, entry.record.id, nowMs)
    return deliveryView(dismissed)
  }
  if (decision.decision === 'reject') {
    return deliveryView(cardOf(row) ? gate.rejectDraft(owner, id) : gate.discardDraft(owner, id, 'cancelled_preview'))
  }
  if (entry.record.level === 'observe') throw new OutboundError(403, 'invalid_state', 'Observation only')
  if (gate.getStop(owner).stopped) throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
  const delivery = await resolveDelivery(sources, entry, store)
  const { route, audience } = delivery
  if (route.sendChannel !== row.sendChannel || route.grantVersion !== row.grantVersion || !isDeepStrictEqual(audience, row.audience)) {
    throw new OutboundError(409, 'stale_approval', 'Sender or audience changed')
  }
  const items = row.sourceReply?.obligations
  if (items && !(await replyPermit(store, owner, items, nowMs))?.()) {
    throw new OutboundError(409, 'stale_approval', '请先核对前件和冲突，再回复这组待办')
  }
  if (!await matchesThread(store, entry, delivery, row) || !currentReply(store, sources, entry, row)) {
    throw new OutboundError(409, 'stale_approval', 'Reply target changed or could not be verified')
  }
  return deliveryView(await gate.approveAndSubmit(owner, id, {
    draftRevision: decision.version, grantVersion: route.grantVersion, audience, knowledgeRevisions: row.knowledgeRevisions,
    acknowledgedRedLines: decision.acknowledgedRedLines,
  }))
}
