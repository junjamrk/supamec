import { z } from 'zod'
import { instantSchema } from '../../core/sdk/index.ts'
import { identifier, type Message } from '../im-ingress/messages.ts'

export const sourceIds = z.enum(['wechat.reader', 'wechat.pad', 'wechat.desktop', 'wecom.reader', 'wecom.desktop'])
export type SourceId = z.infer<typeof sourceIds>
export type Platform = 'wechat' | 'wecom'

export const nativeId = identifier.regex(/^[A-Za-z0-9_@-][A-Za-z0-9_@.-]{0,127}$/u)
export const scopeSchema = z.object({ tenant: nativeId, accountId: nativeId, grantId: nativeId }).strict()
export type Scope = z.infer<typeof scopeSchema>
export const endpoint = z.object({
  port: z.string().regex(/^[1-9]\d{3,4}$/u).refine(p => Number(p) >= 1024 && Number(p) <= 65535),
  token: z.string().regex(/^[A-Za-z0-9_-]{24,256}$/u),
}).strict()
export type Endpoint = z.infer<typeof endpoint>

const label = z.string().min(1).max(160).regex(/^[^\p{Cc}\p{Cf}]+$/u).refine(s => !!s.trim())
const contact = z.object({ id: nativeId, name: label, kind: z.enum(['human', 'bot']) }).strict()
const dm = z.object({ kind: z.literal('dm'), roomId: nativeId, peerId: nativeId }).strict()
const group = z.object({ kind: z.literal('group'), roomId: nativeId }).strict()
const destination = z.discriminatedUnion('kind', [dm, group])
const room = z.discriminatedUnion('kind', [
  dm, group.extend({ title: label, memberIds: z.array(nativeId).max(4096) }),
])
export type Destination = z.infer<typeof destination>

export function sameTarget(a: Destination | undefined | null, b: Destination) {
  return a?.roomId === b.roomId && a.kind === b.kind &&
    (a.kind === 'group' || (b.kind === 'dm' && a.peerId === b.peerId))
}

const media = z.discriminatedUnion('type', [
  z.object({ type: z.literal('image'), id: nativeId, alt: label.optional() }).strict(),
  z.object({ type: z.literal('file'), id: nativeId, name: label.refine(s => !/[/\\:]/u.test(s)) }).strict(),
])
export const position = z.number().int().positive().safe()
export const text = z.string().max(64 * 1024).refine(s => !!s.trim() && !s.includes('\0'))
const message = z.object({
  room: nativeId, kind: z.enum(['dm', 'group']), sender: nativeId, id: nativeId,
  timestamp: position.max(253402300799999), text: z.union([text, z.literal('')]),
  position, replyTo: nativeId.optional(), media: z.array(media).max(16).optional(),
  mentionIds: z.array(nativeId).max(4096).optional(),
}).strict().refine(row => !!row.text || !!row.media?.length)
export type Row = Message & z.infer<typeof message>
const rows = z.array(message).max(100)
const gap = z.object({
  from: instantSchema, to: instantSchema,
  reason: z.enum(['expired', 'deleted', 'incomplete', 'unverified_local_record']),
}).strict()

export type ReadCommand =
  | { op: 'directory' }
  | { op: 'history', roomId: string, from: string, to: string, after: number }
  | { op: 'head', roomId: string }
  | { op: 'window', roomId: string, first: number, last: number }
  | { op: 'events', since: string } | { op: 'events', after: number }

const delivery = z.object({
  target: destination, text, replyTo: nativeId.optional(), idempotencyKey: nativeId,
  grantVersion: z.string().max(128), binding: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict()
export type Delivery = z.infer<typeof delivery>
export type DeliveryCommand =
  | { op: 'resolve', target: Destination }
  | { op: 'write', delivery: Delivery }
  | { op: 'receipt', idempotencyKey: string, grantVersion: string }

export type Command = { op: 'session' } | { op: 'qr.start' } | { op: 'qr.check', challenge: string }
  | (ReadCommand & { scope: Scope }) | (DeliveryCommand & { scope: Scope })

export const results = {
  session: scopeSchema,
  'qr.start': z.object({ challenge: nativeId }).strict(),
  'qr.check': z.discriminatedUnion('state', [
    z.object({ state: z.literal('pending') }).strict(),
    z.object({ state: z.literal('expired') }).strict(),
    z.object({ state: z.literal('ready'), scope: scopeSchema }).strict(),
  ]),
  directory: z.object({ contacts: z.array(contact).max(20_000), rooms: z.array(room).max(10_000) }).strict(),
  history: z.object({ roomId: nativeId, rows, more: z.boolean(), gaps: z.array(gap).max(100) }).strict(),
  head: z.object({ roomId: nativeId, position: position.nullable() }).strict(),
  window: z.object({ roomId: nativeId, rows }).strict(),
  events: z.object({ sequence: position, rows }).strict(),
  resolve: destination.nullable(),
  write: z.object({ accepted: z.boolean(), messageId: nativeId.optional() }).strict(),
  receipt: delivery.extend({ messageId: nativeId, sender: nativeId, version: nativeId }).strict().nullable(),
} satisfies Record<Command['op'], z.ZodTypeAny>
export type Result<K extends Command['op']> = z.infer<(typeof results)[K]>
export type Read = <C extends ReadCommand & { scope: Scope }>(command: C, signal?: AbortSignal) => Promise<Result<C['op']>>

type DesktopId = 'wechat.desktop' | 'wecom.desktop'
export type DesktopRequest = { source: DesktopId } & ({ op: 'session' } | (DeliveryCommand & { scope: Scope }))
export type DesktopResponse = {
  [K in DesktopRequest['op']]: { source: DesktopId, op: K, result: Result<K> } &
    (K extends 'session' ? object : { scope: Scope })
}[DesktopRequest['op']]
export type LocalComputerUse = (request: DesktopRequest, signal: AbortSignal) => Promise<DesktopResponse>
export interface LocalSourceOptions {
  fetch?: typeof fetch
  computerUse?: LocalComputerUse
}
