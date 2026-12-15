import { z } from 'zod'
import { signalV1 } from '../connectors/observation-source.ts'

export const eventProtocol = 'supamec.events.v1'
const protocol = z.literal(eventProtocol)
const fields = z.preprocess((raw,ctx)=>{
  // Never collapse two distinct keys during SignalV1 trimming or silently drop a special key.
  if (raw && typeof raw==='object' && Object.keys(raw).some(k=>k!==k.trim() || k==='__proto__')) {
    ctx.addIssue({code:'custom',message:'Invalid field name'})
  }
  return raw
},signalV1.shape.fields)
export const publishEvent = z.object({protocol,signal:signalV1.extend({fields})}).strict()
export const lookupEvent = signalV1.pick({subject:true,revision:true}).extend({protocol}).strict()
export const eventReceipt = z.object({
  protocol, persisted:z.literal(true), eventId:z.string().min(1),
  version:z.string(), digest:z.string().regex(/^[0-9a-f]{64}$/u),
  status:z.enum(['baseline','pending','running','completed','verified','rejected','failed','revoked']),
  evidenceId:z.string().regex(/^[0-9a-f]{64}$/u).nullable(),
}).strict()
