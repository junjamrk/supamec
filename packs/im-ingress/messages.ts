import { z } from 'zod'

export const platforms = ['slack','dingtalk','telegram','wechat'] as const
export type Platform = (typeof platforms)[number]
export const identifier = z.string().min(1).max(256).regex(/^[^\s\p{Cc}]+$/u)
const text = z.string().max(64 * 1024).refine(s => s.trim().length > 0)
const integer = z.number().int().safe()
const epoch = integer.positive().max(8_640_000_000_000_000)
const scope = z.object({ platform:z.enum(platforms), tenant:identifier, accountId:identifier })
export const envelope = scope.extend({payload:z.unknown()}).strict()

export interface Message {
  room: string
  kind: 'dm' | 'group'
  sender: string
  id: string
  text: string
  timestamp: number
  thread?: string
  reply?: string
}

const slackTime = z.string().regex(/^\d{9,11}\.\d{1,9}$/u)
const slack = z.object({
  type:z.literal('event_callback'), team_id:identifier, api_app_id:identifier,
  context_team_id:identifier.optional(), is_ext_shared_channel:z.literal(false).optional(),
  event:z.object({
    type:z.literal('message'), channel:identifier, channel_type:z.enum(['im','channel','group','mpim']),
    ts:slackTime, thread_ts:slackTime.optional(), text, user:identifier, team:identifier.optional(),
    subtype:z.never().optional(), bot_id:z.never().optional(),
  }),
})

const dingtalk = z.object({
  robotCode:identifier, chatbotCorpId:identifier, senderCorpId:identifier, senderId:identifier,
  chatbotUserId:identifier.optional(), conversationId:identifier, conversationType:z.enum(['1','2']),
  msgtype:z.literal('text'), msgId:identifier, createAt:epoch, text:z.object({content:text}),
})

const telegram = z.object({
  update_id: integer.nonnegative(),
  message:z.object({
    message_id:integer.positive(), date:integer.positive(), text,
    chat:z.object({id:integer, type:z.enum(['private','group','supergroup'])}),
    from:z.object({id:integer.positive(), is_bot:z.literal(false)}),
    sender_chat:z.never().optional(),
    message_thread_id:integer.positive().optional(),
    reply_to_message:z.object({message_id:integer.positive(),chat:z.object({id:integer})}).optional(),
  }),
})

// Gateways can encode 64-bit ids as strings. Never round an unsafe numeric id.
const wechat = z.object({
  message_id:z.union([integer.positive(),z.string().regex(/^[1-9]\d{0,19}$/u)]),
  from_user_id:identifier, to_user_id:identifier, group_id:z.literal('').optional(),
  create_time_ms:epoch, message_type:z.literal(1), message_state:z.literal(2).optional(),
  item_list:z.tuple([z.object({type:z.literal(1),text_item:z.object({text})})]),
})

/** Already authenticated by the gateway. Native account fields are checked again
 * where available. No payload can provide an owner, grant, tool call or role. */
export function decode(input: z.infer<typeof envelope>): Message {
  const {platform,tenant,accountId,payload} = input
  switch (platform) {
    case 'slack': {
      const data = slack.parse(payload)
      const e = data.event
      if (data.team_id !== tenant || data.api_app_id !== accountId ||
          (e.team && e.team !== tenant) || (data.context_team_id && data.context_team_id !== tenant)) {
        throw new Error('Slack installation mismatch')
      }
      return {room:e.channel, kind:e.channel_type === 'im' ? 'dm' : 'group', sender:e.user,
        id:e.ts, timestamp:Math.floor(Number(e.ts)*1000), text:e.text, thread:e.thread_ts}
    }
    case 'dingtalk': {
      const d = dingtalk.parse(payload)
      if (d.robotCode !== accountId || d.chatbotCorpId !== tenant || d.senderCorpId !== tenant ||
          d.senderId === d.chatbotUserId) throw new Error('DingTalk installation mismatch')
      return {room:d.conversationId, kind:d.conversationType === '1' ? 'dm' : 'group', sender:d.senderId,
        id:d.msgId, timestamp:d.createAt, text:d.text.content}
    }
    case 'telegram': {
      const {message:m} = telegram.parse(payload)
      if (String(m.from.id) === accountId || (m.chat.type === 'private' && m.chat.id !== m.from.id)
        || (m.reply_to_message && m.reply_to_message.chat.id !== m.chat.id)) throw new Error('Telegram peer mismatch')
      return {room:String(m.chat.id), kind:m.chat.type === 'private' ? 'dm' : 'group', sender:String(m.from.id),
        id:String(m.message_id), timestamp:m.date*1000, text:m.text,
        thread:m.message_thread_id?.toString(), reply:m.reply_to_message?.message_id.toString()}
    }
    case 'wechat': {
      const w = wechat.parse(payload)
      if (w.to_user_id !== accountId || w.from_user_id === accountId) throw new Error('WeChat installation mismatch')
      return {room:w.from_user_id, kind:'dm', sender:w.from_user_id,
        id:String(w.message_id), timestamp:w.create_time_ms, text:w.item_list[0].text_item.text}
    }
  }
}
