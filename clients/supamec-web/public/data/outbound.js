import { t } from '../i18n.js'

const redLineLabels = {
  first_contact: 'delivery_first', commitment: 'delivery_commitment', sensitive_disclosure: 'delivery_sensitive',
  large_audience: 'delivery_group', mention_all: 'delivery_all', external_members: 'delivery_external',
  business_write: 'scenario_write_warning', git_push_or_mr: 'desk_reply_git',
}
export const replyWarnings = codes => codes.map(code => ({
  code, reason: t(Object.hasOwn(redLineLabels, code) ? redLineLabels[code] : 'delivery_check'),
}))
const nonempty = value => typeof value === 'string' && value.trim().length > 0
const singleStream = (streams, target) => Array.isArray(streams) && streams.length === 1 && streams[0] === target

// ChatWorker verifies chat availability when projecting the ledger. Only business
// observations have the separate freshness clock.
function currentMember(item) {
  return item.freshness == null || item.freshness === 'FRESH' ||
    (item.systemOfRecord === 'chat' && item.freshness === 'UNVERIFIED')
}

function destination(ep, session) {
  if (!session || session.id !== ep.roomId || !nonempty(session.owner) || !nonempty(session.title) ||
    !['person', 'group'].includes(session.kind) ||
    session.remote || session.canDeliver !== true || session.level === 'observe' || session.sessionLevel === 0 ||
    !singleStream(session.streams, ep.originStream) || !Array.isArray(session.episodeIds)) return
  const replies = session.obligationReplies ?? []
  if (!Array.isArray(replies) || !replies.every(row => nonempty(row?.id))) return
  const submitted = new Set(replies.map(row => row.id))
  if (!ep.members.every(m => m.owner === session.owner &&
    session.episodeIds.includes(m.id) && !submitted.has(m.id))) return
  return JSON.stringify([session.id, session.owner, session.kind, session.streams[0], session.title,
    session.sourceId ?? session.source?.id, session.level, session.updatedAt, session.episodeIds])
}

export function outboundRequest(ep, data, room) {
  if (data?.connection?.mode !== 'local' || data.can?.send !== true || data.can.sessions !== true ||
    !data.workspace?.sessionsAvailable || data.meta?.frozen !== false || data.meta.stopUnknown ||
    ep?.status !== 'pending' || ep.staleReason || !nonempty(ep.roomId) || !nonempty(ep.originStream) ||
    !/^ref:[^/\s]+\/[^/\s]+\/conversation\/[^/\s]+$/u.test(ep.originStream)) return
  const members = ep.members
  if (!Array.isArray(members) || !members.length || members.length > 100 || ep.primaryId !== members[0]?.id ||
    !members.every(m => m?.state === 'pending_me' && !m.staleReason && currentMember(m) &&
      nonempty(m.id) && m.id.length <= 512 && nonempty(m.actionVersion) && m.actionVersion.length <= 2048 &&
      singleStream(m.streams, ep.originStream) && (!m.entityKey?.includes('/conversation/') || m.entityKey === ep.originStream)) ||
    new Set(members.map(m => m.id)).size !== members.length ||
    (ep.memberIds && (ep.memberIds.length !== members.length || members.some((m, i) => ep.memberIds[i] !== m.id)))) return
  const matches = data.workspace.sessions.filter(s => s.id === ep.roomId ||
    (['person', 'group'].includes(s.kind) && s.streams?.includes(ep.originStream)))
  if (matches.length !== 1) return
  const session = matches[0]
  if (ep.targetLabel && ep.targetLabel.replace(/^(?:拟发往|发送至|To)\s*·\s*/, '') !== session.title) return
  const target = destination(ep, session)
  if (!target || (room && (room.delivery || !nonempty(room.replyRevision) || destination(ep, room) !== target ||
    (room.replySession && destination(ep, room.replySession) !== target)))) return
  const obligations = members.map(({ id, actionVersion }) => ({ id, actionVersion }))
  const knowledgeRevisions = ep.knowledgeRef ? [ep.knowledgeRef.id + '@' + ep.knowledgeRef.revision] : undefined
  const version = JSON.stringify([target, obligations, knowledgeRevisions, ep.id, ep.draftVersion, ep.ownership, ep.contextRev,
    ep.targetLabel, ep.project, members.map(m => [m.entityKey, m.waitingFor]), ep.customDraft ?? ep.draftParts?.map(p => p.text).join('')])
  return { sessionId: session.id, recipient: session.title, target, obligations, knowledgeRevisions, version }
}

export async function sendReply(core, data, { episodeId, text, replyRevision, isCurrent }, confirmRedLines) {
  const episode = () => data.episodes.find(e => e.id === episodeId)
  const ep = episode()
  const request = outboundRequest(ep, data)
  if (!request || !nonempty(text) || text.length > 4000) return { ok: false, error: 'conv_blocked' }
  const current = () => outboundRequest(episode(), data)?.version === request.version && (!isCurrent || isCurrent())
  const path = '/api/sessions/' + encodeURIComponent(request.sessionId)
  const changed = { ok: false, error: 'desk_action_changed' }
  const blocked = { ok: false, error: 'desk_reply_room_card' }
  const detail = await core.get(path)
  if (!current() || destination(ep, detail?.session) !== request.target) return changed
  if (detail.delivery) return blocked
  if (!nonempty(detail.replyRevision) || (replyRevision != null && replyRevision !== detail.replyRevision)) return changed
  const draft = await core.post(path + '/deliveries', {
    requestId: crypto.randomUUID(), text, replyRevision: detail.replyRevision, obligations: request.obligations,
    ...(request.knowledgeRevisions && { knowledgeRevisions: request.knowledgeRevisions }),
  })
  if (draft?.state !== 'draft' || !['ask', 'draft'].includes(draft.level) || draft.undo || draft.channel || draft.messageId ||
    !nonempty(draft.id) || draft.id === '.' || draft.id === '..' || !Number.isSafeInteger(draft.version) || draft.version < 1) {
    return { ...draft, ok: false }
  }
  const { id, version, redLines } = draft
  const decide = (decision, acknowledgedRedLines = false) =>
    core.post(path + '/deliveries/' + encodeURIComponent(id) + '/decision', { decision, version, acknowledgedRedLines })
  if (!current()) return changed
  if (draft.text !== text || !Array.isArray(redLines) || !redLines.every(nonempty)) {
    await decide('reject')
    return changed
  }
  if (redLines.length) {
    const confirmed = await confirmRedLines(replyWarnings(redLines), { recipient: request.recipient, text })
    if (!current()) return changed
    if (confirmed !== true) {
      const result = await decide('reject')
      const cancelled = result?.id === id && result.version === version && result.state === 'denied'
      return { ...result, ok: false, cancelled, idempotencyKey: id }
    }
  }
  const latest = await core.get(path)
  if (!current() || destination(ep, latest?.session) !== request.target) return changed
  if (latest.delivery || latest.replyRevision !== detail.replyRevision ||
    latest.messages?.at(-1)?.id !== detail.messages?.at(-1)?.id) {
    await decide('reject')
    return latest.delivery ? blocked : changed
  }
  const result = await decide('approve', redLines.length > 0)
  const ok = result?.id === id && result.version === version && result.text === text && result.state === 'confirmed' &&
    result.evidence === 'read_back' && nonempty(result.receipt)
  return { ...result, ok, idempotencyKey: id }
}
