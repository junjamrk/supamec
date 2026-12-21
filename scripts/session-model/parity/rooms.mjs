// Session apps of people, the group, GitHub and the paper-trading pack: /api/sessions/<id> details (runs after work.mjs).
// Content follows prototype/sessions.js (appPerson, appGroup, appGithub, appPack) wherever Core's session detail has a
// field for it. Only detail fields and list fields the sidebar does not draw change; the list record stays the detail's session.
import { createHash } from 'node:crypto'
import { ID, NOW, SPEC } from './ids.mjs'

const MINUTE = 60_000
const hex = text => createHash('sha256').update(text).digest('hex').slice(0, 24)
const path = id => '/api/sessions/' + encodeURIComponent(id)
const RELATED = [ID.group, ID.github]

// The person card Core derives from traffic (core/sessions/model.ts sessionCard). `title` carries the prototype's role.
function card(name, title, { waitingOnMe = 0, waitingOnThem = 0, messages }) {
  const inbound = messages.filter(m => !m.isSelf)
  return {
    displayName: name, aliases: [], title, waitingOnMe, waitingOnThem, received: inbound.length, sent: messages.length - inbound.length,
    evidence: messages.map(m => ({ id: hex(m.id), at: m.at, direction: m.isSelf ? 'outbound' : 'inbound' })).reverse(),
  }
}

export function rooms(r) {
  const list = new Map(r['/api/sessions'].sessions.map(s => [s.id, s]))
  const room = (id, fields = {}) => {
    const detail = r[path(id)]
    detail.session = Object.assign(list.get(id), fields)
    return detail
  }

  // 小林: one message 14 minutes ago that asks two things; the ledger merges both into one draft.
  const lin = room(ID.lin, { canDeliver: true, foregroundSpecId: SPEC.analyst })
  lin.messages = [{
    id: 'ref:feishu/demo/message/two-things', stream: lin.session.streams[0], author: lin.session.authors[0], name: '小林', isSelf: false,
    text: '两件事：周报里的发布指标帮我核一下；下周迭代排期你这边能定吗？', at: NOW - 14 * MINUTE,
  }]
  lin.person = card('小林', '发布负责人', { waitingOnMe: 1, waitingOnThem: 1, messages: lin.messages })
  lin.related = RELATED

  const zhou = room(ID.zhou, { canDeliver: true, foregroundSpecId: SPEC.analyst })
  // Nothing waits on 小周 in the ledger, so his card counts none (the prototype reused 小林's panel for him).
  zhou.person = card('小周', '测试负责人', { waitingOnMe: 1, waitingOnThem: 0, messages: zhou.messages })
  zhou.related = RELATED

  // 陈默 follows the default level. The twin's reply waits in its undo window (a `delivery` with `undo`, Core holds it
  // until the window ends, 07 §4), so it is the card's text, not yet a sent message. visual-server.mjs answers the
  // card's visibility pulse with this delivery, so the countdown stays at the prototype's 0:42.
  const chen = room(ID.chen, { level: null, canDeliver: true, foregroundSpecId: SPEC.analyst })
  const reply = chen.messages.find(m => m.isSelf)
  chen.messages = chen.messages.filter(m => !m.isSelf)
  chen.delivery = {
    id: 'dlv_chen_weekly', state: 'draft', level: 'auto_undo', text: reply.text, redLines: [], version: 1,
    createdAt: reply.at, channel: 'needs', messageId: chen.messages.at(-1).id,
    undo: { phase: 'counting', remainingMs: 42000, visibleMs: 18000 },
  }
  chen.person = card('陈默', '运营', { messages: chen.messages })
  chen.related = RELATED

  const zhao = room(ID.zhao, { canDeliver: true, foregroundSpecId: SPEC.analyst })
  zhao.person = card('赵宁', '外部顾问', { messages: zhao.messages })
  zhao.related = RELATED

  // The group: 小林's call for a rollout decision; the people in the thread come from the authors.
  const group = room(ID.group, { canDeliver: true })
  group.messages = group.messages.filter(m => m.text.startsWith('@你'))
  group.related = [ID.github]

  // A pack declares a built-in or a ui:// surface (core/extensions/scenario-manifest.ts); this one uses the built-in feed.
  room(ID.trade, { surface: 'builtin:feed' })
}
