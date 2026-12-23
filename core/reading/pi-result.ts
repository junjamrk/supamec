import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { ConnectionError } from '../model/connection-types.ts'
import type { UsageReading } from '../model/usage.ts'

const count = z.number().int().nonnegative().safe()
const usage = z.object({ input:count, output:count, cacheRead:count.optional(), cacheWrite:count.optional() })
const counters = z.object({
  prompt_tokens:count.optional(), completion_tokens:count.optional(),
  total_tokens:count.optional(), prompt_cache_hit_tokens:count.optional(),
}).strict()
const frame = z.object({ type:z.enum(['session','agent_start','turn_start','message_start','message_update',
  'message_end','turn_end','agent_end','agent_settled','supamec_usage']), message:z.unknown().optional() })
const assistant = z.object({
  role:z.literal('assistant'), stopReason:z.literal('stop'), usage:z.unknown().optional(),
  content:z.array(z.discriminatedUnion('type', [
    z.object({ type:z.literal('text'), text:z.string() }), z.object({ type:z.literal('thinking') }),
  ])),
})
const terminal = z.object({ message:assistant, toolResults:z.array(z.unknown()).length(0) })
const completedMessage = z.union([assistant, z.object({role:z.enum(['system','user'])})])
const end = z.object({ willRetry:z.literal(false), messages:z.array(completedMessage) })
const update = z.object({
  assistantMessageEvent:z.object({ type:z.enum([
    'start','text_start','text_delta','text_end','thinking_start','thinking_delta','thinking_end','done',
  ]) }),
})

function invalid():never { throw new ConnectionError('provider_invalid',502) }

// 只接受一次完整的正常回答。agent_end 中的累计历史不能重复计入本轮。
export function piResult(meteredChat = false) {
  let wire: z.infer<typeof counters> | undefined
  let turn = false
  let finished = false
  let settled = false
  let reply: z.infer<typeof assistant> | undefined
  let result: { text:string; usage:UsageReading; wire?:z.infer<typeof counters> } | undefined
  return {
    accept(raw:unknown) {
      const event=frame.parse(raw)
      const {type}=event
      if (finished && type==='agent_settled' && !settled) { settled=true; return }
      if (finished || (result && !['agent_end','agent_settled'].includes(type))) invalid()
      if (type==='supamec_usage') {
        if (!meteredChat || !turn || reply) invalid()
        wire = { ...wire, ...z.object({ type:z.literal('supamec_usage'), counts:counters }).strict().parse(raw).counts }
      } else if (type==='message_update') {
        if (!turn || reply) invalid()
        update.parse(raw)
      } else if (type==='message_end') {
        if (!turn || reply) invalid()
        const message=completedMessage.parse(event.message)
        if (message.role==='assistant') reply=message
      } else if (type==='turn_start') {
        if (turn) invalid()
        turn=true
      } else if (type==='turn_end') {
        if (!turn || result) invalid()
        const {message}=terminal.parse(raw)
        if (!reply || !isDeepStrictEqual(reply,message)) invalid()
        const text=message.content.flatMap(block=>block.type==='text'?[block.text]:[]).join('')
        if (!text.trim()) invalid()
        const measured=usage.safeParse(message.usage)
        let reading:UsageReading={kind:'unreported'}
        if (measured.success) {
          const {input,output,cacheRead=0,cacheWrite=0}=measured.data
          if (Number.isSafeInteger(input+output+cacheRead+cacheWrite))
            reading={kind:'measured',input:input+cacheRead+cacheWrite,output,cached:cacheRead,cacheReported:measured.data.cacheRead!=null}
        }
        result={text,usage:reading,...(wire && {wire})}
      } else if (type==='agent_end') {
        const replies=end.parse(raw).messages.filter(m=>m.role==='assistant')
        if (!result || replies.length!==1 || !isDeepStrictEqual(reply,replies[0])) invalid()
        finished=true
      } else if (type==='agent_settled') invalid()
    },
    result() { return finished && result ? result : invalid() },
  }
}
