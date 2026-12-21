import { t } from '../i18n.js'

export async function chiefMessages(core, room) {
  if (!room) return null
  try {
    const { session, messages } = await core.get('/api/sessions/' + encodeURIComponent(room.id))
    if (session.kind !== 'superagent' || session.id !== room.id || session.owner !== room.owner ||
        session.specId !== room.specId || !Array.isArray(messages) || messages.length % 2) return null
    const seen = new Set()
    const result = []
    for (let i = 0; i < messages.length; i += 2) {
      const user = messages[i]
      const reply = messages[i + 1]
      if (!user.id.endsWith(':user') || reply.id !== user.id.slice(0, -5) + ':assistant' ||
          user.isSelf !== true || reply.isSelf !== false || user.author !== room.owner ||
          reply.author !== (room.specId ?? room.id)) return null
      if (seen.has(user.id)) continue
      seen.add(user.id)
      for (const message of [user, reply]) {
        const { id, stream, author, at, text, isSelf, reference, verificationBadge, slowSourceLabel } = message
        if (stream !== room.id || typeof text !== 'string' || !Number.isFinite(at)) return null
        result.push({ id, stream, author, at, text, isSelf, reference, verificationBadge, slowSourceLabel })
      }
    }
    return result
  } catch { return null }
}

async function ask(post, question, scope) {
  if (!question.trim()) throw Error(t('conv_empty_text'))
  if (question.length > 4000) throw Error(t('mac_room_replyLimit'))
  const requestId = crypto.randomUUID?.() ?? 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, digit => {
    const value = crypto.getRandomValues(new Uint8Array(1))[0]
    return (digit === 'x' ? value & 15 : (value & 3) | 8).toString(16)
  })
  let result
  try {
    result = await post({ question, requestId, ...scope })
  } catch (error) {
    throw Object.assign(Error(t('mac_room_askUnavailable')), { status: error?.status })
  }
  if (result?.stoppedReason !== 'completed' || result.blockedReason != null ||
      (result.requestId != null && result.requestId !== requestId) ||
      typeof result.answer !== 'string' || !result.answer.trim()) throw Error(t('mac_room_askUnavailable'))
  return result.answer
}

export async function askMain(core, desk, { text }) {
  if (!desk.can.chief) throw Error(t('mac_room_askUnavailable'))
  const reply = await ask(body => core.post('/api/chief/ask', body), text.trim(), { mainConversation: true })
  return { ok: true, reply }
}

export function askPrivately(apiPost, question, stream) {
  return ask(body => apiPost('/core/chief/ask', body), question, stream ? { stream } : {})
}
