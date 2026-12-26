import { z } from 'zod'
import { formatRef, type Block, type Change, type Conversation, type Ref } from '../../core/sdk/index.ts'

export const profile = z.string().regex(/^[\w.-]{1,128}:[\w.-]{1,128}$/u).refine(value => !value.startsWith('-'))
export const identifier = z.string().max(512).regex(/^[a-zA-Z0-9_][\w+:./=-]*$/u)
const stringId = z.union([identifier, z.number().int().safe().nonnegative().transform(String)])
const openIds = {
  openDingTalkId: identifier.nullish(), openDingtalkId: identifier.nullish(), userId: stringId.nullish(),
}
const person = z.object({ ...openIds, id: stringId.nullish(), name: z.string().nullish(), type: z.string().nullish() })
const employee = z.object({ ...openIds, userId: stringId, corpId: stringId.optional(), orgUserName: z.string().optional() })
const self = z.object({
  result: z.array(z.object({ orgEmployeeModel: employee, ...openIds })).nonempty(),
})

export function identity(value: unknown, selected: string) {
  const [corp, user] = selected.split(':')
  const row = self.parse(value).result.find(item => item.orgEmployeeModel.userId === user &&
    (!item.orgEmployeeModel.corpId || item.orgEmployeeModel.corpId === corp))
  if (!row || !corp || !user) throw new Error('DingTalk account mismatch')
  const info = row.orgEmployeeModel
  return {
    id: user, realm: corp, name: info.orgUserName?.trim() || user,
    openId: info.openDingTalkId ?? info.openDingtalkId ?? row.openDingTalkId ?? row.openDingtalkId,
  }
}
export type Account = ReturnType<typeof identity>

export function native(account: Account, kind: 'participant' | 'conversation' | 'message' | 'entity', id: string): Ref {
  return formatRef({ platform: 'dingtalk', tenant: account.realm, kind, nativeId: id })
}

const chatFields = {
  openConversationId: identifier.nullish(), conversationId: identifier.nullish(),
  conversationType: z.union([z.string(), z.number()]).nullish(),
}
export const conversationRow = z.object({
  ...chatFields, title: z.string().nullish(), name: z.string().nullish(), conversationTitle: z.string().nullish(),
  type: z.union([z.string(), z.number()]).nullish(),
  peer: person.nullish(), peerUserId: stringId.nullish(), peerOpenDingTalkId: identifier.nullish(),
  members: z.array(z.union([stringId, person])).optional(),
  memberIds: z.array(stringId).optional(),
  ...openIds,
})
export type Room = {
  id: string
  conversation: Conversation
  target: ['--chat-id' | '--user' | '--open-dingtalk-id', string]
}

export function roomFor(row: z.infer<typeof conversationRow>, account: Account): Room | undefined {
  const id = row.openConversationId ?? row.conversationId
  const type = String(row.conversationType ?? row.type).toLowerCase()
  const group = ['group', '2'].includes(type)
  if (!id || (!group && !['single', 'dm', 'p2p', 'o2o', '1'].includes(type))) return
  const ref = native(account, 'conversation', id)
  const title = row.title?.trim() || row.conversationTitle?.trim() || row.name?.trim() || row.peer?.name?.trim() || id
  if (group) {
    const parsedMembers = new Set<Ref>([native(account, 'participant', account.id)])
    for (const idItem of row.memberIds ?? []) parsedMembers.add(native(account, 'participant', String(idItem)))
    for (const m of row.members ?? []) {
      if (typeof m === 'string') parsedMembers.add(native(account, 'participant', m))
      else {
        const uid = m.openDingTalkId ?? m.openDingtalkId ?? m.userId ?? m.id
        if (uid) parsedMembers.add(native(account, 'participant', String(uid)))
      }
    }
    const members = parsedMembers.size >= 2 ? [...parsedMembers].sort() : undefined
    return { id, conversation: { ref, kind: 'group', title, ...(members ? { members } : {}) }, target: ['--chat-id', id] }
  }
  const openId = row.peerOpenDingTalkId ?? row.peer?.openDingTalkId ?? row.peer?.openDingtalkId ?? row.openDingTalkId ?? row.openDingtalkId
  const userId = row.peerUserId ?? row.peer?.userId ?? row.userId
  const peer = openId ?? userId
  if (!peer || peer === account.openId || peer === account.id || row.peer?.type === 'bot') return
  return {
    id, target: openId ? ['--open-dingtalk-id', openId] : ['--user', peer],
    conversation: { ref, kind: 'dm', title, members: [native(account, 'participant', account.id), native(account, 'participant', peer)] },
  }
}

const timestamp = z.union([z.string(), z.number()]).transform(value => {
  const ms = /^\d{10,13}$/u.test(String(value)) ? Number(value) * (String(value).length === 10 ? 1000 : 1) : Date.parse(String(value))
  return ms
}).pipe(z.number().int().safe().positive().max(8.64e15)).transform(ms => new Date(ms).toISOString())

export const messageRow = z.object({
  ...chatFields, messageId: stringId.nullish(), openMessageId: stringId.nullish(), msgId: stringId.nullish(),
  sender: person.nullish(), senderId: stringId.nullish(), senderName: z.string().nullish(),
  senderType: z.string().nullish(), senderOpenDingTalkId: identifier.nullish(), senderUserId: stringId.nullish(),
  messageType: z.string().nullish(), msgType: z.string().nullish(),
  text: z.string().nullish(), content: z.union([z.string(), z.object({ text: z.string().optional(), content: z.string().optional() })]).nullish(),
  createTime: timestamp.nullish(), createdAt: timestamp.nullish(), timestamp: timestamp.nullish(),
  threadId: identifier.nullish(), replyToMessageId: identifier.nullish(),
  recalled: z.boolean().optional(), deleted: z.boolean().optional(),
})
export function messageFor(row: z.infer<typeof messageRow>, account: Account, room: Room) {
  const id = row.openMessageId ?? row.messageId ?? row.msgId
  const sender = row.senderOpenDingTalkId ?? row.sender?.openDingTalkId ?? row.sender?.openDingtalkId ??
    row.senderId ?? row.sender?.id ?? row.senderUserId ?? row.sender?.userId
  const occurredAt = row.createTime ?? row.createdAt ?? row.timestamp
  if (!id || !sender || !occurredAt || (row.openConversationId ?? row.conversationId) !== room.id) {
    throw new Error('Incomplete or mismatched DingTalk message')
  }
  const senderType = (row.senderType ?? row.sender?.type)?.toLowerCase()
  const bot = ['robot', 'bot', 'system', 'app'].includes(senderType ?? '') || (row.messageType ?? row.msgType)?.toLowerCase() === 'system'
  const isSelf = !bot && (sender === account.id || sender === account.openId)
  const author = native(account, 'participant', isSelf ? account.id : sender)
  const text = row.text ?? (typeof row.content === 'string' ? row.content : row.content?.text ?? row.content?.content)
  const recalled = row.recalled || row.deleted
  const type = (row.messageType ?? row.msgType)?.toLowerCase()
  const ref = native(account, 'message', id)
  const blocks: Block[] = []
  if (type === 'image' || type === 'picture') blocks.push({ type: 'image', ref, alt: text })
  else if (type === 'file') blocks.push({ type: 'file', ref, name: text ?? '' })
  else if (type && type !== 'text') blocks.push({ type: 'system', text: text ?? '' })
  else if (text != null) blocks.push({ type: 'text', spans: [{ type: 'text', text }] })
  const change: Change = {
    id: native(account, 'message', recalled ? id + '#recalled' : id),
    stream: room.conversation.ref, conversationKind: room.conversation.kind, occurredAt,
    author, isSelf, authorKind: bot ? 'bot' : 'human',
    kind: recalled ? 'message.recalled' : 'message.created',
    ...(recalled ? { target: native(account, 'message', id) } : {}),
    ...(row.threadId ? { thread: native(account, 'message', row.threadId) } : {}),
    ...(row.replyToMessageId ? { replyTo: native(account, 'message', row.replyToMessageId) } : {}),
    ...(!recalled && blocks.length ? { content: { blocks } } : {}),
  }
  return { change, name: row.senderName?.trim() || row.sender?.name?.trim() }
}

const eventEnvelope = z.object({
  event_type: z.string().optional(), eventType: z.string().optional(), event_key: z.string().optional(),
  eventId: identifier.optional(), event_id: identifier.optional(), timestamp: timestamp.optional(),
  data: z.unknown(), payload: z.unknown(), body: z.unknown(),
  corpId: stringId.optional(), userId: stringId.optional(),
})
const eventPayload = z.object({ body: z.unknown(), message: z.unknown(), ...chatFields })
const action = z.object({
  ...chatFields, operatorDTO: person, eventId: identifier.optional(), timestamp: timestamp.optional(),
  openMessageId: identifier.optional(),
})

export async function eventFor(input: unknown, account: Account, lookup: (ref: Ref) => Promise<Room | undefined>) {
  const envelope = eventEnvelope.safeParse(input)
  if (!envelope.success) return
  const event = envelope.data
  if (event.corpId && event.corpId !== account.realm) return
  const type = event.event_type ?? event.eventType ?? event.event_key ?? ''
  let raw = event.payload ?? event.data ?? event.body ?? input
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) } catch { return }
  }
  const payload = eventPayload.safeParse(raw)
  if (!payload.success) return
  const body = payload.data.body ?? payload.data.message ?? raw
  if (type === 'user_card_action_triggered') {
    const result = action.safeParse(body)
    if (!result.success) return
    const card = result.data
    const id = event.eventId ?? event.event_id ?? card.eventId
    const at = card.timestamp ?? event.timestamp
    const chat = card.openConversationId ?? card.conversationId ?? payload.data.openConversationId
    const actor = card.operatorDTO.openDingTalkId ?? card.operatorDTO.openDingtalkId ?? card.operatorDTO.userId
    if (!id || !at || !chat || !actor || !card.openMessageId) return
    const room = await lookup(native(account, 'conversation', chat))
    if (!room) return
    const isSelf = actor === account.id || actor === account.openId
    const change: Change = {
      kind: 'reaction.added', id: native(account, 'entity', 'card:' + id),
      stream: room.conversation.ref, conversationKind: room.conversation.kind,
      author: native(account, 'participant', isSelf ? account.id : actor), authorKind: 'human',
      occurredAt: at, isSelf,
      target: native(account, 'message', card.openMessageId),
      content: { blocks: [{ type: 'system', text: 'DingTalk card action' }] },
    }
    return { change, name: card.operatorDTO.name }
  }
  if (type && !type.startsWith('user_im_message_')) return
  const parsed = messageRow.safeParse(body)
  if (!parsed.success) return
  const row = parsed.data
  const id = row.openConversationId ?? row.conversationId
  const room = id && await lookup(native(account, 'conversation', id))
  if (!room) return
  if (type.includes('recall')) row.recalled = true
  return messageFor(row, account, room)
}
