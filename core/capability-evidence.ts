import { createHash } from 'node:crypto'
import { z } from 'zod'

const safeText = (limit: number) => z.string().min(1).max(limit).refine(s =>
  s.trim().length > 0 && Buffer.byteLength(s,'utf8') <= limit && !/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(s))
const label = z.object({zh:safeText(80),en:safeText(120)}).strict()
const textValue = safeText(320)
export function privateReadId(ref: string) {
  const match=/^observation\/private\/([1-9]\d*)$/u.exec(ref)
  const id=match && Number(match[1])
  return id && Number.isSafeInteger(id) ? id : null
}
const key = z.string().max(64).regex(/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/u)
  .refine(s => s.split('.').every(part => !Object.hasOwn(Object.prototype,part) && part !== 'prototype'))
const field = z.object({key,label,kind:z.enum(['text','number','boolean','instant'])}).strict()
export const evidenceContract = z.object({
  entityType:safeText(80),version:safeText(64),title:label,fields:z.array(field).min(1).max(16),identifierField:key.optional(),
}).strict().refine(c => new Set(c.fields.map(f => f.key)).size === c.fields.length &&
  (!c.identifierField || c.fields.some(f=>f.key===c.identifierField && f.kind==='text')))
export type EvidenceContract = z.infer<typeof evidenceContract>
export interface EvidenceSubject { owner:string, project:string, entityKey:string, entityType:string }
export interface BusinessGrant { principal:string, generation:string }
const digest = (parts: readonly unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const grantPart = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && Buffer.byteLength(v,'utf8') <= 512
export const grantDigest = (g: BusinessGrant | null) => g && grantPart(g.principal) && grantPart(g.generation) ?
  digest([g.principal,g.generation]) : null
export function contractDigest(capability: string, c: EvidenceContract) {
  const fields=[...c.fields].sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0)
  return digest([capability,c.entityType,c.version,c.title.zh,c.title.en,fields.map(f=>[f.key,f.kind,f.label.zh,f.label.en]),
    ...(c.identifierField?[c.identifierField]:[])])
}
export type EvidenceField = EvidenceContract['fields'][number] & {value:string | number | boolean}
export interface EvidenceReceipt { contract:string, grant:string, fields:EvidenceField[] }
const tick=z.number().int().safe()
export const observationDetail = z.object({
  decisionId:tick.positive(),owner:z.string(),project:z.string(),asOf:tick,ref:z.string().regex(/^observation\/private\/[1-9]\d*$/u),
  title:label,version:safeText(64),capability:safeText(128),entity:z.string(),observedAt:tick,checkedAt:tick,freshUntil:tick,
  fields:z.array(field.extend({value:z.union([z.string(),z.number().finite(),z.boolean()])}).strict()).min(1).max(16),
}).strict()

export const obligationObservationDetail=observationDetail.omit({decisionId:true,asOf:true,freshUntil:true})
  .extend({obligationId:z.string().regex(/^[a-f0-9]{64}$/u),transitionAt:tick}).strict()

// This projection is the only part of the business response retained for the inspector.
export function projectFields(c: EvidenceContract, values: Record<string,unknown>): EvidenceField[] | null {
  const prototype=Object.getPrototypeOf(values)
  if ((prototype!==null && prototype!==Object.prototype) || Reflect.ownKeys(values).length>128) return null
  const result: EvidenceField[] = []
  for (const field of c.fields) {
    const entry=Object.getOwnPropertyDescriptor(values,field.key)
    if (!entry || !('value' in entry)) return null
    const value: unknown = entry.value
    let valid: boolean
    switch (field.kind) {
      case 'text': valid=textValue.safeParse(value).success; break
      case 'boolean': valid=typeof value==='boolean'; break
      case 'number': valid=typeof value==='number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)); break
      case 'instant': valid=typeof value==='number' && Number.isSafeInteger(value) && Math.abs(value)<=8.64e15; break
    }
    if (!valid) return null
    result.push({...field,value:Object.is(value,-0) ? 0 : value as string|number|boolean})
  }
  return result
}
