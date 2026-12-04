import { z } from 'zod'
import { freshnessSchema, instantSchema, refSchema } from './domain.ts'
import type { Change, Conversation, Freshness, Obligation, Observation, Op, Participant, Ref } from './domain.ts'
import type { BusinessGrant, EvidenceContract, EvidenceSubject } from './capability-evidence.ts'

export type { Clock } from './clock.ts'
export type { BusinessGrant, EvidenceContract, EvidenceSubject } from './capability-evidence.ts'
export const gapSchema = z.object({ from: instantSchema, to: instantSchema, reason: z.string() })
export const unverifiedLocalGap = 'unverified_local_record'
export type Gap = z.infer<typeof gapSchema>
export interface Page<T> { items: T[], next?: string, gaps: Gap[] }
export const probeSchema = z.object({
  live: z.enum(['push', 'poll', 'none']), history: z.enum(['range', 'snapshot', 'none']),
  actions: z.record(z.enum(['send', 'reply', 'edit', 'recall', 'react', 'markRead']), z.enum(['user', 'deeplink'])),
})
export type Probe = z.infer<typeof probeSchema>
export const linkSchema = z.enum(['online', 'degraded', 'offline', 'revoked'])
export type Link = z.infer<typeof linkSchema>
export const writeResultSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('confirmed'), receipt: refSchema, degraded: z.boolean().optional() }),
  z.object({ state: z.enum(['unknown', 'denied', 'unsupported']), deeplink: z.string().optional(), degraded: z.boolean().optional() }),
])
export type WriteResult = z.infer<typeof writeResultSchema>
// An expired opaque token requires overlapping backfill and a fresh subscription.
export class WatchCursorExpired extends Error {}
export interface UserSessionConnector {
  readonly archiveAccess?: 'private'
  readonly initialHistoryMs?: number
  readonly watchResume?: 'history'
  me(): Promise<{ owner: Ref, grantVersion: string }>
  resolve(alias: Ref): Promise<Ref | null>
  streams(page?: string): Promise<Page<Ref>>
  probe(target: Ref): Promise<Probe>
  status(): Promise<{ link: Link }>
  watch(cursor?: string, signal?: AbortSignal): AsyncIterable<Change>
  backfill(stream: Ref, from: string, to: string, page?: string): Promise<Page<Change>>
  write(target: Ref, op: Op, idempotencyKey: string, grant: string): Promise<WriteResult>
  reconcile(idempotencyKey: string): Promise<WriteResult>
  revoke(): Promise<void>
  conversation?(ref: Ref): Promise<Conversation | null>
  historyHead?(stream:Ref,sessionOwner:Ref,grantVersion:string):Promise<number|null>
  verifyHistoryWindow?(stream:Ref,owner:Ref,version:string,first:number,last:number,matches:(row:Change)=>boolean):Promise<boolean>
  confirmMessages?(expectedOwner:Ref,rows:readonly Change[]):Promise<Set<Ref>>
  participant?(ref: Ref): Promise<Participant | null>
}
export interface DiscoveryQuery { name: string, intervalSec: number, freshness: Freshness, slowScanMs?:number }
export const entityLookupRouteSchema = z.object({
  platform: z.string().regex(/\S/u), tenant: z.string().regex(/\S/u),
  nativeIdPrefix: z.string().regex(/\S/u), entityType: z.string().min(1), freshness: freshnessSchema,
}).strict()
export type EntityLookupRoute = z.infer<typeof entityLookupRouteSchema>
export type ResponsibilityFact = {
  phase: 'pending_me' | 'waiting_other' | 'released' | 'done'
  revision: number
  /** Optional business time of the new assignment needed to reopen a personally completed step. */
  reopenAt?: number
  policy: string
  conclusion: string
  conclusionEn?: string
  resolutionScope?: 'personal-step' | 'final-instance'
  category: Obligation['category']
}

export interface Capability {
  /** Reads labels from archives created before responsibilities had bilingual conclusions. */
  legacyConclusionEn?(value:string):string | undefined
  responsibility?(item: Observation): ResponsibilityFact | null
  descriptor: { name: string, entityTypes: string[], queries: DiscoveryQuery[], enabled?: boolean, lookupRoutes?: EntityLookupRoute[],
    evidence?: EvidenceContract[] }
  authorizeEvidence?(subject: EvidenceSubject): Promise<BusinessGrant | null>
  /** One live object read, bracketed by source-side principal and grant checks. */
  getAuthorized?(subject: EvidenceSubject): Promise<{observation:Observation,grant:BusinessGrant}>
  /** An adapter may attest the grant used to enumerate membership. Object access still needs getAuthorized. */
  discoverAuthorized?(query:string,scope:{owner:string,project:string,nativeIdPrefix?:string}):Promise<{keys:string[],grant:BusinessGrant}>
  discoverKeys?(query:string,scope:{owner:string,project:string,nativeIdPrefix?:string}):Promise<string[]>
  discover(queryName: string): Promise<Observation[]>
  get(entityKey: string): Promise<Observation>
}
export interface ModelRequest<T> {
  purpose:'classify'|'knowledge'|'chief'|'draft'|'rule'
  promptVersion:string
  sensitivity:'normal'|'l4'|'unknown'
  instructions:string
  context:string
  schemaName:string
  output:z.ZodType<T>
}
export interface ModelPort {
  readonly model:string
  generate<T>(request:ModelRequest<T>):Promise<T>
}
