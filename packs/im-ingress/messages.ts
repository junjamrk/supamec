import { z } from 'zod'

export const platforms = ['dingtalk','wechat'] as const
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
}

const dingtalk = z.object({
  robotCode:identifier, chatbotCorpId:identifier, senderCorpId:identifier, senderId:identifier,
  chatbotUserId:identifier.optional(), conversationId:identifier, conversationType:z.enum(['1','2']),
  msgtype:z.literal('text'), msgId:identifier, createAt:epoch, text:z.object({content:text}),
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
    case 'dingtalk': {
      const d = dingtalk.parse(payload)
      if (d.robotCode !== accountId || d.chatbotCorpId !== tenant || d.senderCorpId !== tenant ||
          d.senderId === d.chatbotUserId) throw new Error('DingTalk installation mismatch')
      return {room:d.conversationId, kind:d.conversationType === '1' ? 'dm' : 'group', sender:d.senderId,
        id:d.msgId, timestamp:d.createAt, text:d.text.content}
    }
    case 'wechat': {
      const w = wechat.parse(payload)
      if (w.to_user_id !== accountId || w.from_user_id === accountId) throw new Error('WeChat installation mismatch')
      return {room:w.from_user_id, kind:'dm', sender:w.from_user_id,
        id:String(w.message_id), timestamp:w.create_time_ms, text:w.item_list[0].text_item.text}
    }
  }
}
