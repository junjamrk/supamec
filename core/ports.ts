import { z } from 'zod'
import type { UsageContext } from './model/usage.ts'
import { freshnessSchema, instantSchema, participantRefSchema, refSchema } from './domain.ts'
import type { Change, Conversation, Freshness, Initiative, Obligation, Observation, Op, Participant, Ref } from './domain.ts'
import type { AutonomyLevel } from './policy/autonomy.ts'
import type { BusinessGrant, EvidenceContract, EvidenceSubject } from './capability-evidence.ts'
import type { OutboundIntentRecord } from './outbound/intent-types.ts'

export type { Clock } from './clock.ts'
export type { BusinessGrant, EvidenceContract, EvidenceSubject } from './capability-evidence.ts'
export const gapSchema = z.object({ from: instantSchema, to: instantSchema, reason: z.string() })
export const unverifiedLocalGap = 'unverified_local_record'
export type Gap = z.infer<typeof gapSchema>
export interface Page<T> { items: T[], next?: string, gaps: Gap[] }
export const probeSchema = z.object({
  /** Complete current group roster, including the owner. Omit when membership cannot be verified. */
  groupMembers: z.array(participantRefSchema).min(2).optional(),
  /** Recipients the source reports as outside the owner's organisation (other workspace, guest, stranger). */
  outsideMembers: z.array(participantRefSchema).min(1).optional(),
  live: z.enum(['push', 'poll', 'none']), history: z.enum(['range', 'snapshot', 'none']),
  actions: z.record(z.enum(['send', 'reply', 'edit', 'recall', 'react', 'markRead']), z.enum(['user', 'deeplink'])),
})
export type Probe = z.infer<typeof probeSchema>
export const linkSchema = z.enum(['online', 'degraded', 'offline', 'revoked'])
export type Link = z.infer<typeof linkSchema>
export const outcomeEvidenceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('not_configured') }),
  z.object({ kind: z.literal('provider_accepted'), reference: z.string().min(1).optional() }),
  z.object({ kind: z.literal('read_back'), reference: z.string().min(1), version: z.string().min(1) }),
  z.object({ kind: z.literal('historical_unverified') }),
])
export type OutcomeEvidence = z.infer<typeof outcomeEvidenceSchema>
export const writeResultSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('confirmed'), receipt: refSchema, evidence: z.object({ kind: z.literal('read_back'), reference: z.string().min(1), version: z.string().min(1) }).optional(), degraded: z.boolean().optional() }),
  z.object({ state: z.enum(['unknown', 'denied', 'unsupported']), evidence: outcomeEvidenceSchema.optional(), deeplink: z.string().optional(), degraded: z.boolean().optional() }),
])
export type WriteResult = z.infer<typeof writeResultSchema>
// An expired opaque token requires overlapping backfill and a fresh subscription.
export class WatchCursorExpired extends Error {}
/** An exact-target route owned by an installation. Never eligible for automatic writes. */
export interface ManualDelivery {
  readonly targets: readonly Ref[]
  readonly grantVersion: string
  submit(intent: OutboundIntentRecord, op: Op): Promise<WriteResult>
  inspect(intent: OutboundIntentRecord): Promise<WriteResult>
}
/** A claimed message as it was stored before the source was called. It outlives the process that sent it. */
export interface SentRecord { readonly target: Ref, readonly op: Op, readonly grant: string, readonly at: number }
export interface UserSessionConnector {
  /** A thread reply must stay under its verified root, never fall back to a room post. */
  readonly threadReplies?: true
  readonly ownerDeliveryEnabled?: boolean
  /** Release an active client while retaining the saved installation. */
  close?(): Promise<void>
  readonly manualDelivery?: ManualDelivery
  /** Advance upstream acknowledgements only after the entire polling batch committed. */
  commitPoll?(): void
  /** Pure projection of the persisted public Change. null keeps the input archived only. */
  projectPerception?(row: Readonly<Change>): import('./perception/source-events.ts').SourcePerception | null
  /** A mixed source explicitly exposes native conversation rows in addition to mapped artifacts. */
  readonly readsConversation?: true
  readonly archiveAccess?: 'private'
  readonly deliveryMode?: 'push' | 'poll'
  readonly pollIntervalMs?: number
  readonly initialHistoryMs?: number
  readonly watchResume?: 'history'
  me(): Promise<{ owner: Ref, grantVersion: string }>
  resolve(alias: Ref): Promise<Ref | null>
  /** Include every readable stream on a full archive scan. Always honor the connector's authorized scope. */
  streams(page?: string, allHistory?: boolean): Promise<Page<Ref>>
  probe(target: Ref, options?: { audience: boolean }): Promise<Probe>
  status(): Promise<{ link: Link }>
  watch(cursor?: string, signal?: AbortSignal): AsyncIterable<Change>
  backfill(stream: Ref, from: string, to: string, page?: string): Promise<Page<Change>>
  /** 同一目标仍需等候的毫秒数。仅供自动回复在最终复核前安排发送，写入仍须独立校验。 */
  autoSendDelayMs?(target: Ref): number
  /** Confirm the automatic audience and call canWrite after the last await before posting.
   * If it returns false, post nothing and return denied. */
  write(target: Ref, op: Op, idempotencyKey: string, grant: string, automaticAudience?: readonly Ref[], canWrite?: () => boolean): Promise<WriteResult>
  /** Did this message arrive? `sent` answers for an earlier process. With it, throw when the source could not be read:
   * `unknown` means the source was read and does not show the message. */
  reconcile(idempotencyKey: string, sent?: SentRecord): Promise<WriteResult>
  revoke(): Promise<void>
  conversation?(ref: Ref): Promise<Conversation | null>
  historyHead?(stream:Ref,sessionOwner:Ref,grantVersion:string):Promise<number|null>
  /** 直接回答「这条之后这个会话里没有更新的消息」。来源自己答得出时，闸门不再翻历史窗口。 */
  confirmHead?(stream:Ref,row:Change,to:string,sessionOwner:Ref,grantVersion:string):Promise<boolean>
  verifyHistoryWindow?(stream:Ref,owner:Ref,version:string,first:number,last:number,matches:(row:Change)=>boolean):Promise<boolean>
  /** Absent when backfill already indexes revisions by their own occurrence time. */
  readonly readingEdits?:
    | { readonly kind: 'creation-time' }
    | { readonly kind: 'target'; read(input: { owner: Ref; stream: Ref; target: Ref; thread?: Ref; rev: string }): Promise<Change | null> }
  /** Verify a reading page only. Delivery and reply review always use confirmMessages. */
  confirmReadingMessages?(expectedOwner: Ref, rows: readonly Change[], recheck: () => Promise<void>): Promise<Set<Ref>>
  confirmMessages?(expectedOwner: Ref, rows: readonly Change[], automaticAudience?: readonly Ref[]): Promise<Set<Ref>>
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

export interface ProjectedObligation {
  readonly phase: 'pending_me' | 'waiting_other' | 'released' | 'done'
  readonly direction?: 'i_owe' | 'owed_to_me' | 'waiting_on'
  readonly revision: number
  readonly reopenAt?: number
  readonly policy: string
  readonly conclusion: string
  readonly conclusionEn?: string
  readonly resolutionScope?: 'personal-step' | 'final-instance'
  readonly category: Obligation['category']
  readonly entityKey?: string
  readonly stream?: string
  readonly staleAfterMs?: number
}

export interface Capability {
  /** Reads labels from archives created before responsibilities had bilingual conclusions. */
  legacyConclusionEn?(value:string):string | undefined
  responsibility?(item: Observation): ResponsibilityFact | null
  projectObligation?(entity: Observation, selfId: string, prev?: Obligation | null): ProjectedObligation | null
  descriptor: { name: string, entityTypes: string[], queries: DiscoveryQuery[], enabled?: boolean, lookupRoutes?: EntityLookupRoute[],
    evidence?: EvidenceContract[], aclScope?: 'shared' | 'owner', schedulable?: boolean }
  authorizeEvidence?(subject: EvidenceSubject): Promise<BusinessGrant | null>
  /** One live object read, bracketed by source-side principal and grant checks. */
  getAuthorized?(subject: EvidenceSubject): Promise<{observation:Observation,grant:BusinessGrant}>
  /** An adapter may attest the grant used to enumerate membership. Object access still needs getAuthorized. */
  discoverAuthorized?(query:string,scope:{owner:string,project:string,nativeIdPrefix?:string}):Promise<{keys:string[],grant:BusinessGrant}>
  discoverKeys?(query:string,scope:{owner:string,project:string,nativeIdPrefix?:string}):Promise<string[]>
  discover(queryName: string): Promise<Observation[]>
  get(entityKey: string): Promise<Observation>
}

export interface EvaluateToolCallInput {
  owner: string
  tool: string
  args?: Record<string, unknown>
  toolKind?: string
  cwd?: string
  targetUrl?: string
  connector?: string
  category?: string
  site?: string
  scopeChain?: readonly string[]
  taintTags?: readonly string[]
  redLines?: readonly { code: string; reason?: string; refs?: readonly string[] }[]
  redLineInput?: Record<string, unknown>
}

export interface ToolGateVerdict {
  decision: 'deny' | 'require_approval' | 'always_allow'
  reason: string
  matchedRules: readonly unknown[]
  winningScopeLevel?: 'deny' | 'site' | 'tool' | 'connector' | 'category'
  redLines: readonly { code: string; reason?: string; refs?: readonly string[] }[]
  taintNarrowed: boolean
  effectiveLevel: AutonomyLevel
  dials?: {
    autonomyLevel: { value: AutonomyLevel; source: string; revision: number }
    initiative: { value: Initiative; source: string; revision: number }
  }
}

export interface PolicyGatePort {
  evaluateToolCall(input: EvaluateToolCallInput): ToolGateVerdict
}
export interface ModelRequest<T> {
  usageContext?: UsageContext
  purpose:'decision'|'classify'|'knowledge'|'chief'|'draft'|'rule'
  promptVersion:string
  sensitivity:'normal'|'l4'|'unknown'
  instructions:string
  context:string
  schemaName:string
  output:z.ZodType<T>
  signal?: AbortSignal
  abortSignal?: AbortSignal
}
export interface ModelPort {
  readonly model:string
  generate<T>(request:ModelRequest<T>):Promise<T>
}

export interface ToolDefinitionSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ToolCallItem {
  callId: string
  name: string
  argumentsJson: string
}

export type ChatTurnMessage =
  | { role: 'user', content: string }
  | { role: 'assistant', content: string, toolCalls?: ToolCallItem[] }
  | { role: 'tool', callId: string, name: string, output: string }

export interface ChatTurnRequest {
  usageContext?: UsageContext
  instructions: string
  messages: readonly ChatTurnMessage[]
  selectMessages?: (supportsCache: boolean) => readonly ChatTurnMessage[]
  tools: readonly ToolDefinitionSpec[]
  sensitivity: 'normal' | 'l4' | 'unknown'
  timeoutMs?: number
  model?: string
  effort?: 'low' | 'medium' | 'high' | 'max'
  signal?: AbortSignal
  abortSignal?: AbortSignal
}

export interface ChatTurnUsage {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  totalTokens: number
  costUsd?: number
}

export interface ChatTurnResponse {
  text: string
  toolCalls: ToolCallItem[]
  usage: ChatTurnUsage
  model: string
  latencyMs: number
}

export type StreamChunk =
  | { type: 'text_delta', delta: string }
  | { type: 'reasoning_delta', delta: string }
  | { type: 'tool_call', call: ToolCallItem }
  | { type: 'tool_result', callId: string, name: string, output: string, isError?: boolean }
  | { type: 'usage', usage: ChatTurnUsage }
  | { type: 'done', response?: ChatTurnResponse }

export interface ChatModelPort {
  readonly model: string
  turn(request: ChatTurnRequest): Promise<ChatTurnResponse>
  streamTurn?(request: ChatTurnRequest): AsyncIterable<StreamChunk>
}

export * from './pack-ports.ts'
