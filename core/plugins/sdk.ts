import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import type { ScenarioPack, ScenarioPackRegistry } from '../../packs/types.ts'
import type { Change } from '../domain.ts'
import { bridgePluginRegistryToHookBus, type HookBus, type HookRegistration } from '../hooks/bus.ts'
import { McpClientHub, parseMcpHubConfig, type McpTransportFactory } from '../mcp/client-hub.ts'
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

export const CURRENT_PLUGIN_ENGINE_VERSION = '4.0.0'

export const PLUGIN_PERMISSION_SCOPES = [
  'tools',
  'network',
  'fs',
  'memory',
  'outbound',
  'hooks:read',
  'hooks:write',
] as const

export type PluginPermissionScope = (typeof PLUGIN_PERMISSION_SCOPES)[number]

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
  engineVersion: z.string().trim().min(1).optional(),
  engines: z.object({
    supamec: z.string().trim().min(1).optional(),
  }).strict().optional(),
  integrity: z.string().trim().min(1).optional(),
  trust: z.enum(['trusted', 'untrusted']).optional(),
  enabled: z.boolean().optional(),
  mcp: z.object({
    command: z.string().trim().min(1),
    args: z.array(z.string()).default([]),
    sandbox: z.enum(['seatbelt', 'srt']).optional(),
  }).strict().optional(),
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
    'X-SupaMec-Timestamp': string
    'X-SupaMec-Signature': string
    'X-SupaMec-Body-SHA256': string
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
      'X-SupaMec-Timestamp': String(timestampSec),
      'X-SupaMec-Signature': signature,
      'X-SupaMec-Body-SHA256': bodySha256,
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

// ---- Dynamic ExtensionPack & Plugin Loader (v4) ----

interface ParsedSemver {
  major: number
  minor: number
  patch: number
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, '').split('-')[0]?.split('+')[0] ?? ''
  const m = /^(\d+)\.(\d+)\.(\d+)$/u.exec(cleaned)
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) }
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
}

export function isSemverCompatible(hostVersion: string, rangeExpr: string): boolean {
  const host = parseSemver(hostVersion)
  if (!host) return false
  const expr = rangeExpr.trim()
  if (!expr || expr === '*') return true

  const clauses = expr.split(/\s+/u).filter(Boolean)
  for (const clause of clauses) {
    if (clause.startsWith('^')) {
      const base = parseSemver(clause.slice(1))
      if (!base) return false
      if (compareSemver(host, base) < 0) return false
      const upper: ParsedSemver = base.major > 0
        ? { major: base.major + 1, minor: 0, patch: 0 }
        : base.minor > 0
          ? { major: 0, minor: base.minor + 1, patch: 0 }
          : { major: 0, minor: 0, patch: base.patch + 1 }
      if (compareSemver(host, upper) >= 0) return false
    } else if (clause.startsWith('~')) {
      const base = parseSemver(clause.slice(1))
      if (!base) return false
      if (compareSemver(host, base) < 0) return false
      const upper: ParsedSemver = { major: base.major, minor: base.minor + 1, patch: 0 }
      if (compareSemver(host, upper) >= 0) return false
    } else if (clause.startsWith('>=')) {
      const base = parseSemver(clause.slice(2))
      if (!base || compareSemver(host, base) < 0) return false
    } else if (clause.startsWith('<=')) {
      const base = parseSemver(clause.slice(2))
      if (!base || compareSemver(host, base) > 0) return false
    } else if (clause.startsWith('>')) {
      const base = parseSemver(clause.slice(1))
      if (!base || compareSemver(host, base) <= 0) return false
    } else if (clause.startsWith('<')) {
      const base = parseSemver(clause.slice(1))
      if (!base || compareSemver(host, base) >= 0) return false
    } else {
      const exact = parseSemver(clause)
      if (!exact || compareSemver(host, exact) !== 0) return false
    }
  }
  return true
}

export function verifyFileIntegrity(filePath: string, expectedIntegrity: string): boolean {
  const trimmed = expectedIntegrity.trim().toLowerCase()
  const hex = trimmed.startsWith('sha256-')
    ? trimmed.slice(7)
    : trimmed.startsWith('sha256:')
      ? trimmed.slice(7)
      : trimmed
  if (!/^[a-f0-9]{64}$/u.test(hex)) {
    throw new Error(`Invalid SHA-256 integrity format: '${expectedIntegrity}'`)
  }
  const actualHex = sha256Hex(readFileSync(filePath))
  return timingSafeEqual(Buffer.from(actualHex, 'hex'), Buffer.from(hex, 'hex'))
}

const KNOWN_PERMISSION_SET = new Set<string>(PLUGIN_PERMISSION_SCOPES)

export function validateDeclaredPermissions(
  manifest: Pick<PluginManifest, 'id' | 'permissions'>,
  required: readonly PluginPermissionScope[] = [],
): void {
  for (const perm of manifest.permissions) {
    if (!KNOWN_PERMISSION_SET.has(perm)) {
      throw new Error(`Plugin '${manifest.id}' declares unknown permission '${perm}'`)
    }
  }
  const declared = new Set(manifest.permissions)
  for (const req of required) {
    if (!declared.has(req)) {
      throw new Error(`Plugin '${manifest.id}' lacks required declared permission '${req}'`)
    }
  }
}

function resolveContainedPluginFile(pluginDir: string, relEntry: string): string {
  if (!relEntry || relEntry.includes('\0') || isAbsolute(relEntry)) {
    throw new Error(`Unsafe plugin entrypoint path: '${relEntry}'`)
  }
  const normalized = relEntry.replace(/\\/g, '/')
  if (normalized.split('/').some(seg => seg === '..')) {
    throw new Error(`Path traversal rejected in plugin entrypoint: '${relEntry}'`)
  }
  const dirReal = realpathSync(resolve(pluginDir))
  const candidate = resolve(dirReal, normalized)
  if (!existsSync(candidate)) {
    throw new Error(`Plugin entrypoint not found: '${relEntry}'`)
  }
  const entryReal = realpathSync(candidate)
  const rel = relative(dirReal, entryReal)
  if (!rel || rel.startsWith('..') || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Plugin entrypoint symlink escapes plugin directory: '${relEntry}'`)
  }
  return entryReal
}

export interface PluginApiContext {
  readonly manifest: PluginManifest
  registerHook<H extends HookRegistration>(hook: H): void
  registerPack(pack: ScenarioPack): void
  registerHooks(hooks: PluginHooks): void
}

export interface PluginStatusEntry {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly kind: PluginKind
  readonly enabled: boolean
  readonly loaded: boolean
  readonly trust: 'trusted' | 'untrusted'
  readonly permissions: readonly string[]
  readonly sourceDir: string
  readonly mcpServerId?: string
  readonly error?: string
}

export interface DynamicPluginLoaderOptions {
  pluginsDir?: string
  hostVersion?: string
  trustedPluginIds?: readonly string[]
  registry?: PluginRegistry
  hookBus?: HookBus
  packRegistry?: ScenarioPackRegistry
  requireIntegrity?: boolean
  mcpTransportFactory?: McpTransportFactory
}

interface LoadedPluginRecord {
  manifest: PluginManifest
  sourceDir: string
  trust: 'trusted' | 'untrusted'
  enabled: boolean
  loaded: boolean
  mcpServerId?: string
  error?: string
  cleanupFns: Array<() => Promise<void> | void>
}

export class DynamicPluginLoader {
  readonly pluginsDir: string
  readonly hostVersion: string
  readonly registry: PluginRegistry
  readonly hookBus?: HookBus
  readonly packRegistry?: ScenarioPackRegistry
  private readonly trustedPluginIds: Set<string>
  private readonly requireIntegrity: boolean
  private readonly mcpTransportFactory?: McpTransportFactory
  private readonly states = new Map<string, LoadedPluginRecord>()
  private readonly disabledIds = new Set<string>()
  private importNonce = 0

  constructor(options: DynamicPluginLoaderOptions = {}) {
    this.pluginsDir = resolve(options.pluginsDir ?? join(homedir(), '.supamec', 'plugins'))
    this.hostVersion = options.hostVersion ?? CURRENT_PLUGIN_ENGINE_VERSION
    this.trustedPluginIds = new Set(options.trustedPluginIds ?? [])
    this.registry = options.registry ?? new PluginRegistry()
    this.hookBus = options.hookBus
    this.packRegistry = options.packRegistry
    this.requireIntegrity = options.requireIntegrity ?? false
    this.mcpTransportFactory = options.mcpTransportFactory
    if (this.hookBus) {
      bridgePluginRegistryToHookBus(this.registry, this.hookBus)
    }
  }

  async loadAll(): Promise<{ loaded: string[]; failed: Array<{ id: string; error: string }> }> {
    const loaded: string[] = []
    const failed: Array<{ id: string; error: string }> = []
    if (!existsSync(this.pluginsDir)) {
      return { loaded, failed }
    }
    const entries = readdirSync(this.pluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const pluginDir = join(this.pluginsDir, entry.name)
      const manifestPath = join(pluginDir, 'plugin.json')
      if (!existsSync(manifestPath)) continue
      try {
        const record = await this.loadPlugin(pluginDir)
        if (record.loaded) loaded.push(record.manifest.id)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        failed.push({ id: entry.name, error: msg })
      }
    }
    return { loaded, failed }
  }

  async loadPlugin(pluginDirInput: string): Promise<LoadedPluginRecord> {
    const pluginDir = resolve(pluginDirInput)
    const manifestPath = join(pluginDir, 'plugin.json')
    if (!existsSync(manifestPath)) {
      throw new Error(`Missing plugin.json in ${pluginDir}`)
    }
    const rawJson = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
    const manifest = pluginManifestSchema.parse(rawJson)

    const engineConstraint = manifest.engineVersion ?? manifest.engines?.supamec
    if (engineConstraint && !isSemverCompatible(this.hostVersion, engineConstraint)) {
      throw new Error(
        `Plugin '${manifest.id}' requires engine '${engineConstraint}', incompatible with host '${this.hostVersion}'`,
      )
    }

    validateDeclaredPermissions(manifest, [])

    const isDisabled = this.disabledIds.has(manifest.id) || manifest.enabled === false
    const trust: 'trusted' | 'untrusted' =
      this.trustedPluginIds.has(manifest.id)
        ? 'trusted'
        : (manifest.trust === 'trusted' && Boolean(manifest.integrity) ? 'trusted' : 'untrusted')

    await this.unloadPlugin(manifest.id)

    const cleanupFns: Array<() => Promise<void> | void> = []

    if (isDisabled) {
      const disabledRecord: LoadedPluginRecord = {
        manifest,
        sourceDir: pluginDir,
        trust,
        enabled: false,
        loaded: false,
        cleanupFns,
      }
      this.states.set(manifest.id, disabledRecord)
      return disabledRecord
    }

    const entrypointName = manifest.entrypoint ?? (
      existsSync(join(pluginDir, 'index.ts'))
        ? 'index.ts'
        : existsSync(join(pluginDir, 'index.mjs'))
          ? 'index.mjs'
          : 'index.js'
    )

    if (trust === 'untrusted') {
      // Untrusted external plugins are sandboxed to an isolated MCP subprocess (never imported in-process).
      let entryReal: string | undefined
      if (!manifest.mcp) {
        entryReal = resolveContainedPluginFile(pluginDir, entrypointName)
        if (manifest.integrity) {
          if (!verifyFileIntegrity(entryReal, manifest.integrity)) {
            throw new Error(`SHA-256 integrity mismatch for plugin '${manifest.id}'`)
          }
        } else if (this.requireIntegrity) {
          throw new Error(`Plugin '${manifest.id}' missing required SHA-256 integrity hash`)
        }
      }

      const cmd = manifest.mcp?.command ?? process.execPath
      const args = manifest.mcp?.args ?? (entryReal ? [entryReal] : [])
      const sandboxMode = manifest.mcp?.sandbox ?? 'seatbelt'
      const allowNetwork = manifest.permissions.includes('network')
      const serverId = `plugin_${manifest.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`
      const hubConfig = parseMcpHubConfig({
        mcpServers: {
          [serverId]: {
            command: cmd,
            args,
            cwd: pluginDir,
            sandbox: sandboxMode,
            readOnly: !manifest.permissions.includes('fs'),
            allowNetwork,
            sensitivityCeiling: 'normal',
            requiresApproval: !manifest.permissions.includes('tools'),
          },
        },
      })
      const hub = new McpClientHub({
        config: hubConfig,
        ...(this.mcpTransportFactory ? { transportFactory: this.mcpTransportFactory } : {}),
      })
      await hub.connectServer(serverId)
      cleanupFns.push(async () => {
        await hub.close()
      })

      this.registry.register({
        manifest,
        dispose: async () => {
          await hub.close()
        },
      })
      cleanupFns.push(async () => {
        await this.registry.unregister(manifest.id)
      })

      const record: LoadedPluginRecord = {
        manifest,
        sourceDir: pluginDir,
        trust,
        enabled: true,
        loaded: true,
        mcpServerId: serverId,
        cleanupFns,
      }
      this.states.set(manifest.id, record)
      return record
    }

    // Trusted plugin: verify containment + SHA-256 integrity before dynamic import()
    const entryReal = resolveContainedPluginFile(pluginDir, entrypointName)
    if (manifest.integrity) {
      if (!verifyFileIntegrity(entryReal, manifest.integrity)) {
        throw new Error(`SHA-256 integrity mismatch for plugin '${manifest.id}'`)
      }
    } else if (this.requireIntegrity) {
      throw new Error(`Plugin '${manifest.id}' missing required SHA-256 integrity hash`)
    }

    this.importNonce += 1
    const modUrl = `${pathToFileURL(entryReal).href}?v=${this.importNonce}`
    const imported = await import(modUrl) as Record<string, unknown>

    let registeredHooks: PluginHooks | undefined
    let registeredDispose: (() => Promise<void> | void) | undefined

    const candidatePack = (imported.pack ?? (
      imported.default && typeof imported.default === 'object' && 'id' in (imported.default as object) && 'channels' in (imported.default as object)
        ? imported.default
        : undefined
    )) as ScenarioPack | undefined

    if (candidatePack) {
      if (candidatePack.tools.length > 0) {
        validateDeclaredPermissions(manifest, ['tools'])
      }
      if ((candidatePack.channelWriters?.length ?? 0) > 0) {
        validateDeclaredPermissions(manifest, ['outbound'])
      }
      this.packRegistry?.register(candidatePack)
    }

    const exportedPlugin = (imported.plugin ?? (
      imported.default && typeof imported.default === 'object' && 'hooks' in (imported.default as object)
        ? imported.default
        : undefined
    )) as { hooks?: PluginHooks; dispose?: () => Promise<void> | void } | undefined

    if (exportedPlugin?.hooks) {
      registeredHooks = exportedPlugin.hooks
      registeredDispose = exportedPlugin.dispose
    }

    const registerFn = (typeof imported.register === 'function'
      ? imported.register
      : typeof imported.default === 'function'
        ? imported.default
        : undefined) as ((api: PluginApiContext) => Promise<void> | void) | undefined

    if (registerFn) {
      const api: PluginApiContext = {
        manifest,
        registerHook: (hook) => {
          if (hook.event === 'beforeMemoryWrite' || hook.event === 'onMemoryRead') {
            validateDeclaredPermissions(manifest, ['memory'])
          }
          if (hook.event === 'beforeDraftCreate' || hook.event === 'beforeOutboundSubmit') {
            validateDeclaredPermissions(manifest, ['outbound'])
          }
          if (hook.kind === 'http') {
            validateDeclaredPermissions(manifest, ['network'])
          }
          if (!this.hookBus) return
          const unreg = this.hookBus.register({ ...hook, id: `${manifest.id}:${hook.id}` } as HookRegistration)
          cleanupFns.push(unreg)
        },
        registerPack: (pack) => {
          if (pack.tools.length > 0) validateDeclaredPermissions(manifest, ['tools'])
          if ((pack.channelWriters?.length ?? 0) > 0) validateDeclaredPermissions(manifest, ['outbound'])
          this.packRegistry?.register(pack)
        },
        registerHooks: (hooks) => {
          registeredHooks = { ...(registeredHooks ?? {}), ...hooks }
        },
      }
      await registerFn(api)
    }

    if (registeredHooks?.beforeDraftSubmit) {
      validateDeclaredPermissions(manifest, ['outbound'])
    }
    if (registeredHooks?.beforeToolCall) {
      validateDeclaredPermissions(manifest, ['tools'])
    }

    this.registry.register({
      manifest,
      ...(registeredHooks ? { hooks: registeredHooks } : {}),
      ...(registeredDispose ? { dispose: registeredDispose } : {}),
    })
    cleanupFns.push(async () => {
      await this.registry.unregister(manifest.id)
    })

    const record: LoadedPluginRecord = {
      manifest,
      sourceDir: pluginDir,
      trust,
      enabled: true,
      loaded: true,
      cleanupFns,
    }
    this.states.set(manifest.id, record)
    return record
  }

  async unloadPlugin(pluginId: string): Promise<boolean> {
    const existing = this.states.get(pluginId)
    if (!existing) {
      return await this.registry.unregister(pluginId)
    }
    for (const fn of [...existing.cleanupFns].reverse()) {
      await fn()
    }
    existing.loaded = false
    this.states.delete(pluginId)
    return true
  }

  async enablePlugin(pluginId: string): Promise<PluginStatusEntry | null> {
    this.disabledIds.delete(pluginId)
    const existing = this.states.get(pluginId)
    if (!existing) return null
    const reloaded = await this.loadPlugin(existing.sourceDir)
    return this.toStatusEntry(reloaded)
  }

  async disablePlugin(pluginId: string): Promise<PluginStatusEntry | null> {
    this.disabledIds.add(pluginId)
    const existing = this.states.get(pluginId)
    if (!existing) return null
    for (const fn of [...existing.cleanupFns].reverse()) {
      await fn()
    }
    existing.cleanupFns = []
    existing.enabled = false
    existing.loaded = false
    return this.toStatusEntry(existing)
  }

  private toStatusEntry(r: LoadedPluginRecord): PluginStatusEntry {
    return {
      id: r.manifest.id,
      name: r.manifest.name,
      version: r.manifest.version,
      kind: r.manifest.kind,
      enabled: r.enabled,
      loaded: r.loaded,
      trust: r.trust,
      permissions: [...r.manifest.permissions],
      sourceDir: r.sourceDir,
      ...(r.mcpServerId ? { mcpServerId: r.mcpServerId } : {}),
      ...(r.error ? { error: r.error } : {}),
    }
  }

  listPlugins(): PluginStatusEntry[] {
    return [...this.states.values()]
      .map(r => this.toStatusEntry(r))
      .sort((a, b) => a.id.localeCompare(b.id))
  }

  async closeAll(): Promise<void> {
    for (const id of [...this.states.keys()]) {
      await this.unloadPlugin(id)
    }
    await this.registry.closeAll()
  }
}
