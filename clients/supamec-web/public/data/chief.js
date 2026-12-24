import { t } from '../i18n.js'

export async function chiefMessages(core, room) {
  if (!room) return null
  try {
    const { session, messages } = await core.get('/api/sessions/' + encodeURIComponent(room.id))
    if (session.kind !== 'superagent' || session.id !== room.id || session.owner !== room.owner ||
        session.specId !== room.specId || !Array.isArray(messages)) return null
    const seen = new Set()
    const result = []
    // The chief also speaks on its own, for example when an app is built, so an answer may have no question.
    let asked = null
    for (const message of messages) {
      const { id, stream, author, at, text, isSelf, reference, verificationBadge, slowSourceLabel, appPreview } = message
      const request = id.replace(/:(?:user|assistant)$/u, '')
      if (id !== request + (isSelf ? ':user' : ':assistant') || author !== (isSelf ? room.owner : room.specId ?? room.id) ||
          (isSelf ? asked !== null : asked !== null && asked !== request)) return null
      asked = isSelf ? request : null
      if (stream !== room.id || typeof text !== 'string' || !Number.isFinite(at)) return null
      if (seen.has(id)) continue
      seen.add(id)
      result.push({ id, stream, author, at, text, isSelf, reference, verificationBadge, slowSourceLabel, ...(appPreview && { appPreview }) })
    }
    return asked === null ? result : null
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
