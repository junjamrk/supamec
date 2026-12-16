/**
 * Sending a reply goes through Core's outbound gate: create a draft intent (`POST /api/drafts`),
 * which evaluates red lines and the owner's autonomy level, then approve that exact revision
 * (`POST /api/intents/{key}/approve`). Target, audience and provenance are derived the same way as
 * the Mac client (DeskProjection.outboundMetadata). Only `send` and `reply` ops are ever built:
 * the web client never marks messages read or reacts.
 */

const GRANT_VERSION = 'supamec-web-v1'

const refParts = ref => {
  const parts = typeof ref === 'string' ? ref.split('/') : []
  if (parts.length !== 4 || !parts[0].startsWith('ref:') || parts[0].length <= 4 || !parts[1] || !parts[3] || parts.some(p => /\s/.test(p))) return null
  return { platform: parts[0].slice(4), tenant: parts[1], kind: parts[2], nativeId: parts[3] }
}
const isRef = (ref, kind) => refParts(ref)?.kind === kind

function participantRef(raw, platform, tenant) {
  const name = String(raw ?? '').trim()
  if (!name) return null
  if (isRef(name, 'participant')) return name
  return `ref:${platform}/${tenant}/participant/${encodeURIComponent(name)}`
}

/** Everything `POST /api/drafts` needs for a reply on this episode, or an error message. */
export function outboundRequest(ep, text) {
  const primary = ep.members[0]
  if (!primary) return { error: 'empty episode' }
  const target = [primary.entityKey, ...primary.streams, ...Object.keys(primary.sourceNames)].find(r => isRef(r, 'conversation'))
  if (!target) return { error: 'no_conversation' }
  const { platform, tenant } = refParts(target)
  const messageRef = [...primary.history].reverse().flatMap(h => h.evidence ?? []).map(e => e.ref).find(r => isRef(r, 'message'))
    ?? primary.evidence.map(e => e.ref).find(r => isRef(r, 'message'))
  const participants = Object.keys(primary.sourceNames).filter(r => isRef(r, 'participant') && r !== primary.owner)
  const audience = new Set(participants)
  if (primary.waitingFor) audience.add(participantRef(primary.waitingFor, platform, tenant))
  if (!audience.size) audience.add(participantRef(ep.person || primary.id, platform, tenant))
  audience.delete(null)
  const provenance = []
  const seen = new Set()
  for (const m of ep.members) {
    for (const ref of [m.entityKey, ...m.streams].filter(Boolean)) {
      const kind = isRef(ref, 'conversation') ? 'conversation' : 'entity'
      if (seen.has(kind + ref)) continue
      seen.add(kind + ref)
      provenance.push({ kind, ref, sensitivity: 'unknown' })
    }
  }
  const knowledgeRevisions = ep.knowledgeRef ? [`${ep.knowledgeRef.id}@${ep.knowledgeRef.revision}`] : []
  return {
    body: {
      project: ep.project || 'default', sourceRef: primary.id, target, targetKind: participants.length > 1 ? 'group' : 'dm',
      op: messageRef ? { kind: 'reply', text, target: messageRef } : { kind: 'send', text },
      knowledgeRevisions, audience: [...audience].sort(), grantVersion: GRANT_VERSION, provenance,
      actionKind: 'message', contextScopeKey: target, contextRev: ep.contextRev ?? 1,
    },
  }
}

/**
 * Drafts and, unless Core needs the owner to confirm red lines, approves. `confirmRedLines` is asked
 * with the hits and must return true for the send to go on.
 */
export async function sendReply(core, ep, text, confirmRedLines) {
  const request = outboundRequest(ep, text)
  if (request.error) return { ok: false, error: request.error }
  const draft = await core.post('/api/drafts', request.body)
  const key = draft.intent.idempotencyKey
  const redLines = draft.redLines ?? []
  if (redLines.length && !(await confirmRedLines(redLines))) {
    await core.post(`/api/intents/${encodeURIComponent(key)}/cancel`, {}).catch(() => undefined)
    return { ok: false, cancelled: true, idempotencyKey: key }
  }
  if (draft.autonomy === 'auto_undo' || draft.autonomy === 'silent_auto') {
    return { ok: true, idempotencyKey: key, state: draft.intent.state, autonomy: draft.autonomy }
  }
  const outcome = await core.post(`/api/intents/${encodeURIComponent(key)}/approve`, {
    draftRevision: draft.intent.draftRevision, knowledgeRevisions: request.body.knowledgeRevisions, audience: request.body.audience,
    grantVersion: GRANT_VERSION, expectedContextRev: request.body.contextRev, acknowledgedRedLines: redLines.length > 0,
  })
  return { ok: outcome.state !== 'denied', idempotencyKey: key, state: outcome.state, receipt: outcome.receipt ?? null, deeplink: outcome.deeplink ?? null }
}
