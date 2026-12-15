import { z } from 'zod'
import { instantSchema } from '../domain.ts'
import { gapSchema, type Gap } from '../ports.ts'


const key = z.string().trim().min(1).max(256).regex(/^[^\p{Cc}]+$/u)
export const signalV1 = z.object({
  subject: key, revision: key, observedAt: instantSchema,
  title: z.string().trim().min(1).max(256),
  summary: z.string().max(4096).optional(),
  fields: z.record(key, z.union([z.boolean(), z.number().finite(), z.string().max(1024)]))
    .refine(fields => Object.keys(fields).length <= 64),
}).strict()
export type SignalV1 = z.input<typeof signalV1>

// A bounded range read. The host owns archival, scope, checkpoint, retry, dispatch and deduplication.
// A signal carries evidence only. No recipients, delegated authority or closing state can be supplied.
export interface ObservationSourceV1 {
  protocol: 'observation.v1'
  tenant: string
  installation: string
  grantVersion: string
  pollIntervalMs: number
  archive: 'public' | 'private'
  initialSync?: 'baseline_only' | 'backfill'
  read(input: { from: string; to: string; page?: string }): Promise<{ items: SignalV1[]; gaps: Gap[]; next?: string }>
  revoke?(): Promise<void>
}

export interface ObservationEntry {
  id: string
  displayName: string
  open(options: Record<string,unknown>): ObservationSourceV1
}

export function observationSource(id: string, displayName: string,
  open: ObservationEntry['open']): ObservationEntry {
  if (!/^[a-z][a-z0-9._-]{0,63}$/u.test(id)) throw new Error('Invalid observation source id')
  return { id, displayName, open(options) {
    const source = open(options)
    if (source.protocol !== 'observation.v1') throw new Error('Unsupported observation protocol')
    let revoked = false
    const check = () => { if (revoked) throw new Error('Observation source revoked') }
    return {
      protocol:'observation.v1', installation:key.parse(source.installation), tenant:key.parse(source.tenant),
      grantVersion:key.parse(source.grantVersion), archive:z.enum(['private','public']).parse(source.archive),
      initialSync:z.enum(['baseline_only','backfill']).parse(source.initialSync ?? 'baseline_only'),
      pollIntervalMs:z.number().int().min(1000).max(86_400_000).parse(source.pollIntervalMs),
      async read({from,to,page}) {
        check()
        if (!Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to)) ||
            Date.parse(from)>Date.parse(to)) throw new Error('Invalid observation range')
        const result = await source.read({from,to,page})
        check()
        if (result.next !== undefined && (!result.next || result.next === page)) throw new Error('Invalid observation cursor')
        const items = result.items.map(item=>{
          const signal = signalV1.parse(item)
          if (Date.parse(signal.observedAt) < Date.parse(from) || Date.parse(signal.observedAt) > Date.parse(to)) {
            throw new Error('Observation outside requested range')
          }
          return {...signal,fields:Object.fromEntries(Object.keys(signal.fields).sort().map(k=>[k,signal.fields[k]!]))}
        })
        return {items, gaps:gapSchema.array().parse(result.gaps), next:result.next}
      },
      async revoke() { if (!revoked) { revoked = true; await source.revoke?.() } },
    }
  } }
}
