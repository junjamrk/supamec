import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { Change } from '../domain.ts'
import type { OutboundIntentRecord } from '../outbound/intents.ts'

export const pluginKinds = [
  'connector',
  'capability',
  'recognizer',
  'memory',
  'tool',
  'pack',
] as const

export type PluginKind = (typeof pluginKinds)[number]

export const pluginManifestSchema = z.object({
  id: z.string().trim().min(1).regex(/^[a-zA-Z0-9._-]+$/u),
  name: z.string().trim().min(1),
  version: z.string().trim().min(1),
  kind: z.enum(pluginKinds),
  description: z.string().optional(),
  author: z.string().optional(),
  permissions: z.array(z.string().trim().min(1)).default([]),
  hooks: z.array(z.enum([
    'beforeToolCall',
    'afterToolCall',
    'onEventIngested',
    'onSessionCompleted',
    'beforeDraftSubmit',
  ])).optional(),
  entrypoint: z.string().optional(),
}).strict()

export type PluginManifest = z.infer<typeof pluginManifestSchema>

export interface BeforeToolCallHookContext {
  toolName: string
  args: Record<string, unknown>
  owner?: string
  sessionId?: string
  runId?: string
}

export interface BeforeToolCallHookResult {
  block?: boolean
  reason?: string
  args?: Record<string, unknown>
}

export interface AfterToolCallHookContext {
  toolName: string
  args: Record<string, unknown>
  result?: unknown
  error?: string
  durationMs?: number
  owner?: string
  sessionId?: string
  runId?: string
}

export interface EventIngestedHookContext {
  source: string
  stream: string
  change: Change
  receivedAt: number
}

export interface SessionCompletedHookContext {
  runId: string
  sessionId: string
  runtimeId: string
  role: string
  state: string
  summary?: string | null
  exitCode?: number | null
}

export interface BeforeDraftSubmitHookContext {
  owner: string
  target: string
  targetKind: string
  text: string
  sourceRef: string
  actionKind?: string
  intent?: OutboundIntentRecord
}

export interface BeforeDraftSubmitHookResult {
  block?: boolean
  reason?: string
  text?: string
  metadata?: Record<string, unknown>
}

export interface PluginHooks {
  beforeToolCall?: (ctx: BeforeToolCallHookContext) => Promise<BeforeToolCallHookResult | void> | BeforeToolCallHookResult | void
  afterToolCall?: (ctx: AfterToolCallHookContext) => Promise<void> | void
  onEventIngested?: (ctx: EventIngestedHookContext) => Promise<void> | void
  onSessionCompleted?: (ctx: SessionCompletedHookContext) => Promise<void> | void
  beforeDraftSubmit?: (ctx: BeforeDraftSubmitHookContext) => Promise<BeforeDraftSubmitHookResult | void> | BeforeDraftSubmitHookResult | void
}

export interface RegisteredPlugin {
  manifest: PluginManifest
  hooks?: PluginHooks
  priority?: number
  dispose?: () => Promise<void> | void
}

export interface HookExecutionError {
  pluginId: string
  hook: keyof PluginHooks
  error: string
}

export class PluginRegistry {
  private readonly plugins = new Map<string, RegisteredPlugin>()

  register(plugin: RegisteredPlugin): PluginManifest {
    const manifest = pluginManifestSchema.parse(plugin.manifest)
    if (this.plugins.has(manifest.id)) {
      throw new Error(`Duplicate plugin id: ${manifest.id}`)
    }
    this.plugins.set(manifest.id, {
      ...plugin,
      manifest,
      priority: plugin.priority ?? 100,
    })
    return manifest
  }

  async unregister(pluginId: string): Promise<boolean> {
    const existing = this.plugins.get(pluginId)
    if (!existing) return false
    this.plugins.delete(pluginId)
    await existing.dispose?.()
    return true
  }

  get(pluginId: string): RegisteredPlugin | undefined {
    return this.plugins.get(pluginId)
  }

  list(kind?: PluginKind): RegisteredPlugin[] {
    const all = [...this.plugins.values()]
    const filtered = kind ? all.filter(p => p.manifest.kind === kind) : all
    return filtered.sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100) || a.manifest.id.localeCompare(b.manifest.id))
  }

  async runBeforeToolCall(ctx: BeforeToolCallHookContext): Promise<{
    blocked: boolean
    reason?: string
    blockedBy?: string
    args: Record<string, unknown>
  }> {
    let currentArgs = { ...ctx.args }
    for (const plugin of this.list()) {
      const fn = plugin.hooks?.beforeToolCall
      if (!fn) continue
      const res = await fn({ ...ctx, args: currentArgs })
      if (!res) continue
      if (res.block) {
        return {
          blocked: true,
          reason: res.reason ?? `Blocked by plugin ${plugin.manifest.id}`,
          blockedBy: plugin.manifest.id,
          args: currentArgs,
        }
      }
      if (res.args) {
        currentArgs = { ...res.args }
      }
    }
    return { blocked: false, args: currentArgs }
  }

  async runAfterToolCall(ctx: AfterToolCallHookContext): Promise<HookExecutionError[]> {
    const errors: HookExecutionError[] = []
    for (const plugin of this.list()) {
      const fn = plugin.hooks?.afterToolCall
      if (!fn) continue
      try {
        await fn(ctx)
      } catch (err) {
        errors.push({
          pluginId: plugin.manifest.id,
          hook: 'afterToolCall',
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return errors
  }

  async runOnEventIngested(ctx: EventIngestedHookContext): Promise<HookExecutionError[]> {
    const errors: HookExecutionError[] = []
    for (const plugin of this.list()) {
      const fn = plugin.hooks?.onEventIngested
      if (!fn) continue
      try {
        await fn(ctx)
      } catch (err) {
        errors.push({
          pluginId: plugin.manifest.id,
          hook: 'onEventIngested',
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return errors
  }

  async runOnSessionCompleted(ctx: SessionCompletedHookContext): Promise<HookExecutionError[]> {
    const errors: HookExecutionError[] = []
    for (const plugin of this.list()) {
      const fn = plugin.hooks?.onSessionCompleted
      if (!fn) continue
      try {
        await fn(ctx)
      } catch (err) {
        errors.push({
          pluginId: plugin.manifest.id,
          hook: 'onSessionCompleted',
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return errors
  }

  async runBeforeDraftSubmit(ctx: BeforeDraftSubmitHookContext): Promise<{
    blocked: boolean
    reason?: string
    blockedBy?: string
    text: string
    metadata: Record<string, unknown>
  }> {
    let text = ctx.text
    const metadata: Record<string, unknown> = {}
    for (const plugin of this.list()) {
      const fn = plugin.hooks?.beforeDraftSubmit
      if (!fn) continue
      const res = await fn({ ...ctx, text })
      if (!res) continue
      if (res.block) {
        return {
          blocked: true,
          reason: res.reason ?? `Blocked by plugin ${plugin.manifest.id}`,
          blockedBy: plugin.manifest.id,
          text,
          metadata,
        }
      }
      if (typeof res.text === 'string') {
        text = res.text
      }
      if (res.metadata) {
        Object.assign(metadata, res.metadata)
      }
    }
    return { blocked: false, text, metadata }
  }

  async closeAll(): Promise<void> {
    for (const plugin of [...this.plugins.values()]) {
      await plugin.dispose?.()
    }
    this.plugins.clear()
  }
}

export interface SignWebhookPayloadInput {
  secret: string
  body: string | Buffer
  timestampSec?: number
}

export interface SignedWebhookHeaders {
  signature: string
  timestampSec: number
  bodySha256: string
  headers: {
    'X-AIU-Timestamp': string
    'X-AIU-Signature': string
    'X-AIU-Body-SHA256': string
  }
}

export function sha256Hex(rawBody: string | Buffer): string {
  return createHash('sha256').update(rawBody).digest('hex')
}

export function signWebhookPayload(input: SignWebhookPayloadInput): SignedWebhookHeaders {
  if (!input.secret) {
    throw new Error('Webhook signing secret must be non-empty')
  }
  const timestampSec = input.timestampSec ?? Math.floor(Date.now() / 1000)
  const rawStr = typeof input.body === 'string' ? input.body : input.body.toString('utf8')
  const signedPayload = `${timestampSec}.${rawStr}`
  const hmacHex = createHmac('sha256', input.secret).update(signedPayload, 'utf8').digest('hex')
  const signature = `t=${timestampSec},v1=${hmacHex}`
  const bodySha256 = sha256Hex(input.body)
  return {
    signature,
    timestampSec,
    bodySha256,
    headers: {
      'X-AIU-Timestamp': String(timestampSec),
      'X-AIU-Signature': signature,
      'X-AIU-Body-SHA256': bodySha256,
    },
  }
}

export class WebhookDeduplicator {
  private readonly entries = new Map<string, number>()
  private readonly ttlMs: number
  private readonly maxEntries: number

  constructor(opts: { ttlMs?: number; maxEntries?: number } = {}) {
    this.ttlMs = Math.max(1_000, Math.floor(opts.ttlMs ?? 15 * 60_000))
    this.maxEntries = Math.max(16, Math.floor(opts.maxEntries ?? 4_096))
  }

  private prune(nowMs: number): void {
    for (const [key, expiresAt] of this.entries) {
      if (expiresAt <= nowMs) {
        this.entries.delete(key)
      }
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  checkAndRecord(dedupeKey: string, nowMs: number = Date.now()): boolean {
    this.prune(nowMs)
    const existing = this.entries.get(dedupeKey)
    if (existing !== undefined && existing > nowMs) {
      return false
    }
    this.entries.set(dedupeKey, nowMs + this.ttlMs)
    return true
  }

  has(dedupeKey: string, nowMs: number = Date.now()): boolean {
    const existing = this.entries.get(dedupeKey)
    return existing !== undefined && existing > nowMs
  }

  get size(): number {
    return this.entries.size
  }
}

export interface VerifyWebhookRequestInput {
  secret: string
  rawBody: string | Buffer
  signatureHeader?: string | null
  timestampHeader?: string | null
  eventId?: string | null
  nowMs?: number
  maxSkewMs?: number
  deduplicator?: WebhookDeduplicator
}

export interface VerifyWebhookRequestResult {
  ok: boolean
  bodyHash?: string
  timestampSec?: number
  duplicate?: boolean
  reason?:
    | 'missing_secret'
    | 'missing_signature'
    | 'invalid_signature'
    | 'invalid_timestamp'
    | 'timestamp_skew'
    | 'duplicate_replay'
}

function parseSignatureHeader(
  sigHeader: string,
  tsHeader?: string | null,
): { timestampSec: number; v1Hex: string } | null {
  const trimmed = sigHeader.trim()
  if (!trimmed) return null
  if (trimmed.includes('v1=')) {
    let tPart: number | null = null
    let v1Hex: string | null = null
    for (const segment of trimmed.split(',')) {
      const [k, v] = segment.trim().split('=')
      if (k === 't' && v && /^\d+$/u.test(v)) tPart = Number(v)
      if (k === 'v1' && v && /^[a-f0-9]{64}$/iu.test(v)) v1Hex = v.toLowerCase()
    }
    if (tPart === null && tsHeader && /^\d+$/u.test(tsHeader.trim())) {
      tPart = Number(tsHeader.trim())
    }
    if (tPart === null || v1Hex === null) return null
    return { timestampSec: tPart, v1Hex }
  }
  const cleanHex = trimmed.replace(/^sha256=/iu, '').toLowerCase()
  if (!/^[a-f0-9]{64}$/iu.test(cleanHex)) return null
  if (!tsHeader || !/^\d+$/u.test(tsHeader.trim())) return null
  return { timestampSec: Number(tsHeader.trim()), v1Hex: cleanHex }
}

export function verifyWebhookRequest(input: VerifyWebhookRequestInput): VerifyWebhookRequestResult {
  if (!input.secret) {
    return { ok: false, reason: 'missing_secret' }
  }
  if (!input.signatureHeader) {
    return { ok: false, reason: 'missing_signature' }
  }

  const parsed = parseSignatureHeader(input.signatureHeader, input.timestampHeader)
  if (!parsed || !Number.isSafeInteger(parsed.timestampSec) || parsed.timestampSec <= 0) {
    return { ok: false, reason: 'invalid_timestamp' }
  }

  const nowMs = input.nowMs ?? Date.now()
  const maxSkewMs = input.maxSkewMs ?? 300_000
  const skewMs = Math.abs(nowMs - parsed.timestampSec * 1000)
  if (skewMs > maxSkewMs) {
    return {
      ok: false,
      timestampSec: parsed.timestampSec,
      reason: 'timestamp_skew',
    }
  }

  const rawStr = typeof input.rawBody === 'string' ? input.rawBody : input.rawBody.toString('utf8')
  const expectedHex = createHmac('sha256', input.secret)
    .update(`${parsed.timestampSec}.${rawStr}`, 'utf8')
    .digest('hex')

  const actualBuf = Buffer.from(parsed.v1Hex, 'hex')
  const expectedBuf = Buffer.from(expectedHex, 'hex')
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return {
      ok: false,
      timestampSec: parsed.timestampSec,
      reason: 'invalid_signature',
    }
  }

  const bodyHash = sha256Hex(input.rawBody)
  if (input.deduplicator) {
    const dedupeKey = input.eventId ? `${input.eventId}:${bodyHash}` : bodyHash
    const accepted = input.deduplicator.checkAndRecord(dedupeKey, nowMs)
    if (!accepted) {
      return {
        ok: false,
        bodyHash,
        timestampSec: parsed.timestampSec,
        duplicate: true,
        reason: 'duplicate_replay',
      }
    }
  }

  return {
    ok: true,
    bodyHash,
    timestampSec: parsed.timestampSec,
    duplicate: false,
  }
}
