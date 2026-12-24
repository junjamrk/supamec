import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { z } from 'zod'
import type {
  McpServerEndpointSpec,
  McpSourceMapping,
  McpSourceSampleVerification,
  NormalizedSourceItem,
  SourceDeclaration,
} from '../contracts/plan-to-nine.ts'
import type { McpShapeTool } from '../chief/tools.ts'
import { programLaunch } from '../runtime/programs/launch.ts'
import type { SecretVault } from '../security/vault.ts'
import {
  DeclarativeSourceRegistry,
  filterPolledItemsByHistoryConsent,
  normalizeItemStatus,
  resolveDotPath,
  validateSourceConfig,
  validateSourceDeclaration,
  type RegisteredDeclaredSource,
} from './declarative-source.ts'
import type { MatterTransitionOutcome, SourceItemMatterBridge } from './matter-bridge.ts'
import {
  assertSafeRemoteUrl,
  assertScopedSourceVaultKey,
} from './network-safety.ts'
import type { UnifiedInbox } from './unified-inbox.ts'

export interface McpToolDescriptor {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: Record<string, unknown>
  readonly annotations?: {
    readonly readOnlyHint?: boolean
    readonly destructiveHint?: boolean
    readonly idempotentHint?: boolean
  }
}

export interface McpClientConnection {
  listTools(): Promise<readonly McpToolDescriptor[]>
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>
  close(): Promise<void>
}

export type McpClientFactory = (
  endpoint: McpServerEndpointSpec,
  resolvedEnv: Record<string, string>,
  resolvedHeaders: Record<string, string>,
) => Promise<McpClientConnection>

/**
 * Verify that an MCP tool is strictly declared read-only via protocol annotations (F2, §14).
 * Zero name-prefix heuristics: requires explicit `readOnlyHint === true` and `destructiveHint !== true`.
 */
export function isVerifiedReadOnlyMcpTool(tool: McpToolDescriptor): boolean {
  return tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true
}

function createPrivateStdioSandboxDir(): string {
  // Allocate a private per-session temp directory (never shared across sources; fail closed on error).
  return mkdtempSync(join(tmpdir(), 'supamec-mcp-'))
}

function buildSafeStdioEnv(
  sourceId: string,
  endpoint: Extract<McpServerEndpointSpec, { kind: 'stdio' }>,
  isolatedHome: string,
  vault?: SecretVault,
): Record<string, string> {
  // Strip ambient host secrets & real HOME; isolate HOME/TMPDIR to private session dir + scoped Vault secrets only.
  const env: Record<string, string> = {
    HOME: isolatedHome,
    TMPDIR: isolatedHome,
  }
  for (const key of ['PATH', 'LANG', 'LC_ALL']) {
    const val = process.env[key]
    if (val) env[key] = val
  }
  if (endpoint.secretEnvVaultKeys) {
    if (!vault) throw new Error('SecretVault is required to resolve MCP stdio secretEnvVaultKeys')
    for (const [envName, vaultKey] of Object.entries(endpoint.secretEnvVaultKeys)) {
      const scopedKey = assertScopedSourceVaultKey(sourceId, vaultKey)
      const secret = vault.getSecret(scopedKey)
      if (!secret) throw new Error(`Missing vault secret for MCP env key: ${scopedKey}`)
      env[envName] = secret
    }
  }
  return env
}

function buildSafeHttpHeaders(
  sourceId: string,
  endpoint: Extract<McpServerEndpointSpec, { kind: 'streamable_http' | 'sse' }>,
  vault?: SecretVault,
): Record<string, string> {
  const headers: Record<string, string> = {}
  if (endpoint.secretHeaderVaultKeys) {
    if (!vault) throw new Error('SecretVault is required to resolve MCP HTTP secretHeaderVaultKeys')
    for (const [headerName, vaultKey] of Object.entries(endpoint.secretHeaderVaultKeys)) {
      const scopedKey = assertScopedSourceVaultKey(sourceId, vaultKey)
      const secret = vault.getSecret(scopedKey)
      if (!secret) throw new Error(`Missing vault secret for MCP header key: ${scopedKey}`)
      headers[headerName] = secret
    }
  }
  if (endpoint.oauthVaultKey) {
    if (!vault) throw new Error('SecretVault is required to resolve MCP OAuth token')
    const scopedKey = assertScopedSourceVaultKey(sourceId, endpoint.oauthVaultKey)
    const raw = vault.getSecret(scopedKey)
    if (!raw) throw new Error(`Missing vault OAuth token: ${scopedKey}`)
    try {
      const parsed = JSON.parse(raw) as { accessToken?: string; tokenType?: string }
      if (parsed.accessToken) {
        headers.Authorization = `${parsed.tokenType ?? 'Bearer'} ${parsed.accessToken}`
      }
    } catch {
      headers.Authorization = `Bearer ${raw}`
    }
  }
  return headers
}

const noRedirectFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: 'error' })

async function defaultMcpClientFactory(
  endpoint: McpServerEndpointSpec,
  resolvedEnv: Record<string, string>,
  resolvedHeaders: Record<string, string>,
): Promise<McpClientConnection> {
  const client = new Client({ name: 'supamec-mcp-source', version: '1.0.0' }, { capabilities: {} })
  let transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport
  if (endpoint.kind === 'stdio') {
    // Sandbox stdio MCP servers under macOS Seatbelt blocking private-brain, super-agent.sqlite*, vault*, ~/.ssh, ~/.claude, ~/.codex.
    const launch = programLaunch(endpoint.command, endpoint.args, process.env.HOME)
    const sandboxCwd = resolvedEnv.HOME
    transport = new StdioClientTransport({
      command: launch.command,
      args: [...launch.args],
      env: resolvedEnv,
      ...(sandboxCwd ? { cwd: sandboxCwd } : {}),
      stderr: 'pipe',
    })
  } else if (endpoint.kind === 'streamable_http') {
    transport = new StreamableHTTPClientTransport(new URL(endpoint.url), {
      requestInit: { headers: resolvedHeaders, redirect: 'error' },
      fetch: noRedirectFetch,
    })
  } else {
    transport = new SSEClientTransport(new URL(endpoint.url), {
      requestInit: { headers: resolvedHeaders, redirect: 'error' },
      fetch: noRedirectFetch,
    })
  }
  await client.connect(transport)
  return {
    async listTools() {
      const res = await client.listTools()
      return res.tools.map(t => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema as Record<string, unknown>,
        ...(t.annotations ? { annotations: t.annotations } : {}),
      }))
    },
    async callTool(name, args) {
      return client.callTool({ name, arguments: args })
    },
    async close() {
      await client.close()
    },
  }
}

function unwrapMcpToolPayload(rawResult: unknown): unknown {
  if (!rawResult || typeof rawResult !== 'object') return rawResult
  const rec = rawResult as Record<string, unknown>
  if (rec.isError === true) {
    throw new Error('MCP tool returned isError=true')
  }
  if (rec.structuredContent !== undefined) return rec.structuredContent
  if (Array.isArray(rec.content)) {
    for (const part of rec.content) {
      if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text') {
        const text = (part as { text?: unknown }).text
        if (typeof text === 'string' && text.trim()) {
          try {
            return JSON.parse(text) as unknown
          } catch {
            return { text }
          }
        }
      }
    }
  }
  return rawResult
}

export function mapMcpItems(mapping: McpSourceMapping, payload: unknown, nowMs: number): {
  readonly items: readonly NormalizedSourceItem[]
  readonly nextCursor?: string
} {
  const rawList = resolveDotPath(payload, mapping.itemsArrayPath)
  if (!Array.isArray(rawList)) {
    throw new Error(`MCP response path '${mapping.itemsArrayPath}' did not resolve to an array`)
  }
  const items: NormalizedSourceItem[] = []
  for (const raw of rawList) {
    const idVal = resolveDotPath(raw, mapping.itemMapping.id.path) ?? mapping.itemMapping.id.fallback
    const id = idVal == null ? '' : String(idVal).trim()
    if (!id) throw new Error(`MCP item missing mapped id at '${mapping.itemMapping.id.path}'`)

    const refVal = resolveDotPath(raw, mapping.itemMapping.ref.path) ?? mapping.itemMapping.ref.fallback
    const ref = refVal == null ? '' : String(refVal).trim()
    if (!ref) throw new Error(`MCP item '${id}' missing mapped ref at '${mapping.itemMapping.ref.path}'`)

    const statusVal = resolveDotPath(raw, mapping.itemMapping.status.path)
    const status = normalizeItemStatus(statusVal, mapping.itemMapping.status.statusMap, mapping.itemMapping.status.defaultStatus)

    const titleRaw = mapping.itemMapping.title
      ? resolveDotPath(raw, mapping.itemMapping.title.path) ?? mapping.itemMapping.title.fallback
      : undefined
    const title = titleRaw != null && String(titleRaw).trim() ? String(titleRaw).trim() : id

    const bodyRaw = mapping.itemMapping.body
      ? resolveDotPath(raw, mapping.itemMapping.body.path) ?? mapping.itemMapping.body.fallback
      : undefined
    const body = bodyRaw != null && String(bodyRaw).trim() ? String(bodyRaw).trim().slice(0, 4_000) : undefined

    const occurredRaw = mapping.itemMapping.occurredAt
      ? resolveDotPath(raw, mapping.itemMapping.occurredAt.path)
      : undefined
    let occurredAtMs = nowMs
    let hasExplicitTimestamp = false
    if (typeof occurredRaw === 'number' && Number.isFinite(occurredRaw)) {
      occurredAtMs = occurredRaw < 10_000_000_000 ? occurredRaw * 1000 : occurredRaw
      hasExplicitTimestamp = true
    } else if (typeof occurredRaw === 'string' && occurredRaw.trim()) {
      const parsed = Date.parse(occurredRaw)
      if (Number.isFinite(parsed)) {
        occurredAtMs = parsed
        hasExplicitTimestamp = true
      }
    }

    const sessionKeyRaw = mapping.itemMapping.sessionKey
      ? resolveDotPath(raw, mapping.itemMapping.sessionKey.path) ?? mapping.itemMapping.sessionKey.fallback
      : undefined
    const sessionKey = sessionKeyRaw != null && String(sessionKeyRaw).trim()
      ? String(sessionKeyRaw).trim()
      : mapping.sourceId

    const counterpartRaw = mapping.itemMapping.counterpart
      ? resolveDotPath(raw, mapping.itemMapping.counterpart.path)
      : undefined
    const counterpartRef = counterpartRaw != null && String(counterpartRaw).trim() ? String(counterpartRaw).trim() : undefined

    const crossRaw = mapping.itemMapping.crossRefs
      ? resolveDotPath(raw, mapping.itemMapping.crossRefs.path)
      : undefined
    const crossRefs = Array.isArray(crossRaw) ? crossRaw.map(v => String(v).trim()).filter(Boolean) : undefined

    const baseAttrs = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {}
    if (!hasExplicitTimestamp) baseAttrs.__undated = true

    items.push({
      sourceId: mapping.sourceId,
      id,
      status,
      ref,
      title,
      ...(body ? { body } : {}),
      occurredAtMs,
      sessionKey,
      ...(counterpartRef ? { counterpartRef } : {}),
      ...(crossRefs?.length ? { crossRefs } : {}),
      attributes: baseAttrs,
    })
  }
  const nextCursorRaw = mapping.cursorBinding
    ? resolveDotPath(payload, mapping.cursorBinding.nextCursorResponsePath)
    : undefined
  const nextCursor = nextCursorRaw != null && String(nextCursorRaw).trim() ? String(nextCursorRaw).trim() : undefined
  return { items, ...(nextCursor ? { nextCursor } : {}) }
}

export interface McpSourceServiceOptions {
  readonly registry: DeclarativeSourceRegistry
  readonly inbox: UnifiedInbox
  readonly bridge: SourceItemMatterBridge
  readonly vault?: SecretVault
  readonly clientFactory?: McpClientFactory
  readonly nowMs?: () => number
  readonly onEnqueued?: () => void
}

/**
 * "Any MCP Server is a Source" runtime service (F2).
 * - Host resolves credentials strictly from scoped `SecretVault` namespace (`source/<id>/*` & `oauth/<id>`).
 * - Sandboxes `stdio` MCP servers under Seatbelt blocking private-brain, SQLite, vault, and ~/.ssh.
 * - Requires explicit `readOnlyHint === true` & `destructiveHint !== true` both at dry-run and on every poll.
 * - Executes a real sample dry-run verification (>=1 validated item unless explicitly opted-in) before enabling.
 * - Enforces `trusted: false` default (F6).
 */
export class McpSourceService {
  private readonly registry: DeclarativeSourceRegistry
  private readonly inbox: UnifiedInbox
  private readonly bridge: SourceItemMatterBridge
  private readonly vault?: SecretVault
  private readonly clientFactory: McpClientFactory
  private readonly nowMs: () => number
  private readonly onEnqueued?: () => void

  constructor(options: McpSourceServiceOptions) {
    this.registry = options.registry
    this.inbox = options.inbox
    this.bridge = options.bridge
    this.vault = options.vault
    this.clientFactory = options.clientFactory ?? defaultMcpClientFactory
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.onEnqueued = options.onEnqueued
  }

  private async openClient(
    sourceId: string,
    endpoint: McpServerEndpointSpec,
    opts: { allowedDomains?: readonly string[]; requireAllowedDomains?: boolean; allowLoopback?: boolean } = {},
  ): Promise<McpClientConnection> {
    if (endpoint.kind !== 'stdio') {
      // Security #1: Never infer allowLoopback from caller-supplied allowedDomains!
      assertSafeRemoteUrl(endpoint.url, {
        allowedDomains: opts.allowedDomains,
        requireAllowedDomains: opts.requireAllowedDomains ?? false,
        allowLoopback: opts.allowLoopback === true,
      })
    }
    const sandboxDir = endpoint.kind === 'stdio' ? createPrivateStdioSandboxDir() : undefined
    try {
      const env = endpoint.kind === 'stdio' ? buildSafeStdioEnv(sourceId, endpoint, sandboxDir!, this.vault) : {}
      const headers = endpoint.kind === 'stdio' ? {} : buildSafeHttpHeaders(sourceId, endpoint, this.vault)
      const client = await this.clientFactory(endpoint, env, headers)
      if (!sandboxDir) return client
      return {
        listTools: () => client.listTools(),
        callTool: (name, args) => client.callTool(name, args),
        async close() {
          try { await client.close() } finally {
            try { rmSync(sandboxDir, { recursive: true, force: true }) } catch { /* best-effort cleanup */ }
          }
        },
      }
    } catch (error) {
      if (sandboxDir) {
        try { rmSync(sandboxDir, { recursive: true, force: true }) } catch { /* best-effort cleanup */ }
      }
      throw error
    }
  }

  async discoverReadOnlyTools(
    endpoint: McpServerEndpointSpec,
    opts: { sourceId?: string; allowedDomains?: readonly string[]; allowLoopback?: boolean } = {},
  ): Promise<readonly McpToolDescriptor[]> {
    const scopeId = opts.sourceId?.trim() || '__discover__'
    // Security #13: Consistent non-empty allowedDomains across discover, dry-run & poll, independent of allowLoopback!
    const client = await this.openClient(scopeId, endpoint, {
      allowedDomains: opts.allowedDomains,
      requireAllowedDomains: endpoint.kind !== 'stdio',
      allowLoopback: opts.allowLoopback,
    })
    try {
      const all = await client.listTools()
      return all.filter(isVerifiedReadOnlyMcpTool)
    } finally {
      await client.close().catch(() => undefined)
    }
  }

  async dryRunVerify(
    mapping: McpSourceMapping,
    opts: { allowedDomains?: readonly string[]; allowEmptySample?: boolean; allowLoopback?: boolean } = {},
  ): Promise<{ readonly verification: McpSourceSampleVerification; readonly sampleItems: readonly NormalizedSourceItem[] }> {
    const now = this.nowMs()
    let client: McpClientConnection | undefined
    try {
      client = await this.openClient(mapping.sourceId, mapping.endpoint, {
        allowedDomains: opts.allowedDomains,
        requireAllowedDomains: mapping.endpoint.kind !== 'stdio',
        allowLoopback: opts.allowLoopback,
      })
      const tools = await client.listTools()
      const targetTool = tools.find(t => t.name === mapping.toolName)
      if (!targetTool) {
        return {
          verification: {
            verifiedAtMs: now,
            sampleItemCount: 0,
            sampleItemIds: [],
            schemaValid: false,
            failureReason: `MCP tool '${mapping.toolName}' not found on server`,
          },
          sampleItems: [],
        }
      }
      if (!isVerifiedReadOnlyMcpTool(targetTool)) {
        return {
          verification: {
            verifiedAtMs: now,
            sampleItemCount: 0,
            sampleItemIds: [],
            schemaValid: false,
            failureReason: `MCP tool '${mapping.toolName}' lacks verified readOnlyHint=true annotation`,
          },
          sampleItems: [],
        }
      }
      const rawResponse = await client.callTool(mapping.toolName, { ...mapping.staticArguments })
      const payload = unwrapMcpToolPayload(rawResponse)
      const { items } = mapMcpItems(mapping, payload, now)
      if (items.length === 0 && !opts.allowEmptySample) {
        return {
          verification: {
            verifiedAtMs: now,
            sampleItemCount: 0,
            sampleItemIds: [],
            schemaValid: false,
            failureReason: 'MCP dry-run returned 0 sample items; at least 1 validated sample item is required',
          },
          sampleItems: [],
        }
      }
      return {
        verification: {
          verifiedAtMs: now,
          sampleItemCount: items.length,
          sampleItemIds: items.slice(0, 10).map(i => i.id),
          schemaValid: true,
        },
        sampleItems: items,
      }
    } catch (error) {
      return {
        verification: {
          verifiedAtMs: now,
          sampleItemCount: 0,
          sampleItemIds: [],
          schemaValid: false,
          failureReason: error instanceof Error ? error.message : String(error),
        },
        sampleItems: [],
      }
    } finally {
      await client?.close().catch(() => undefined)
    }
  }

  async registerSource(input: {
    readonly owner: string
    readonly declaration: SourceDeclaration
    readonly mapping: McpSourceMapping
    readonly config?: Record<string, unknown>
    readonly secrets?: Record<string, string>
    readonly allowEmptySample?: boolean
    readonly allowLoopback?: boolean
  }): Promise<{
    readonly source: RegisteredDeclaredSource
    readonly verification: McpSourceSampleVerification
    readonly sampleItems: readonly NormalizedSourceItem[]
  }> {
    if (input.declaration.transport !== 'mcp_readonly_tool') {
      throw new Error('MCP source declaration must have transport=mcp_readonly_tool')
    }
    if (input.declaration.id !== input.mapping.sourceId) {
      throw new Error('Declaration id and MCP mapping sourceId must match')
    }
    const sourceId = input.declaration.id
    const validatedDecl = validateSourceDeclaration({ ...input.declaration, origin: 'mcp', trusted: false })

    // Normalize caller secrets into scoped vault keys + unscoped logical field map for complete config validation (#8).
    const scopedToWrite = new Map<string, string>()
    const logicalSecrets: Record<string, string> = {}
    if (input.secrets && Object.keys(input.secrets).length > 0) {
      if (!this.vault) throw new Error('SecretVault is required to save MCP source credentials')
      const sourcePrefix = `source/${sourceId}/`
      for (const [rawKey, val] of Object.entries(input.secrets)) {
        const scopedKey = rawKey.includes('/')
          ? assertScopedSourceVaultKey(sourceId, rawKey)
          : assertScopedSourceVaultKey(sourceId, `${sourcePrefix}${rawKey}`)
        scopedToWrite.set(scopedKey, val)
        if (scopedKey.startsWith(sourcePrefix)) {
          logicalSecrets[scopedKey.slice(sourcePrefix.length)] = val
        }
      }
    }

    // Validate full logical config + secrets BEFORE mutating Vault so invalid payloads never orphan secrets (#8)!
    const existingSecretKeys = new Set<string>()
    if (this.vault) {
      for (const field of validatedDecl.configFields) {
        if ((field.secret || field.kind === 'secret') && this.vault.hasSecret(`source/${sourceId}/${field.key}`)) {
          existingSecretKeys.add(field.key)
        }
      }
    }
    validateSourceConfig(
      validatedDecl,
      { ...(input.config ?? {}), ...logicalSecrets },
      { existingSecretKeys, allowLoopback: input.allowLoopback },
    )

    // Security #6: Wrap Vault snapshot + writes + dry-run + DB persistence inside ONE rollback guard!
    const priorVaultValues = new Map<string, string | null>()
    try {
      if (this.vault && scopedToWrite.size > 0) {
        for (const [scopedKey, val] of scopedToWrite) {
          priorVaultValues.set(scopedKey, this.vault.getSecret(scopedKey))
          this.vault.setSecret(scopedKey, val)
        }
      }
      const { verification, sampleItems } = await this.dryRunVerify(input.mapping, {
        allowedDomains: validatedDecl.risk.allowedDomains,
        allowEmptySample: input.allowEmptySample,
        allowLoopback: input.allowLoopback,
      })
      if (!verification.schemaValid) {
        throw new Error(`MCP dry-run verification failed: ${verification.failureReason ?? 'invalid schema'}`)
      }
      const verifiedMapping: McpSourceMapping = {
        ...input.mapping,
        readOnlyToolVerified: true,
        sampleVerification: verification,
      }
      const source = this.registry.register({
        owner: input.owner,
        declaration: validatedDecl,
        config: input.config,
        secrets: logicalSecrets,
        mcpMapping: verifiedMapping,
        sampleVerification: verification,
        enabled: true,
        vault: this.vault,
        allowLoopback: input.allowLoopback,
      })
      return { source, verification, sampleItems }
    } catch (error) {
      if (this.vault) {
        for (const [scopedKey, prev] of priorVaultValues) {
          if (prev === null) this.vault.deleteSecret(scopedKey)
          else this.vault.setSecret(scopedKey, prev)
        }
      }
      throw error
    }
  }

  async pollSource(owner: string, sourceId: string): Promise<{
    readonly polledCount: number
    readonly outcomes: readonly MatterTransitionOutcome[]
    readonly nextCursor?: string
  }> {
    const source = this.registry.get(owner, sourceId)
    if (!source || !source.enabled || !source.mcpMapping) {
      throw new Error(`Enabled MCP source not found: ${sourceId}`)
    }
    if (!source.sampleVerification?.schemaValid || !source.mcpMapping.readOnlyToolVerified) {
      throw new Error(`MCP source '${sourceId}' failed verification gate`)
    }
    const mapping = source.mcpMapping
    const priorCursor = this.inbox.getCursor(owner, sourceId)
    const args: Record<string, unknown> = { ...mapping.staticArguments }
    if (mapping.cursorBinding && priorCursor?.cursor) {
      args[mapping.cursorBinding.cursorArgumentName] = priorCursor.cursor
    }
    const client = await this.openClient(sourceId, mapping.endpoint, {
      allowedDomains: source.declaration.risk.allowedDomains,
      requireAllowedDomains: mapping.endpoint.kind !== 'stdio',
    })
    const now = this.nowMs()
    try {
      // Security: re-verify tool read-only annotations on every poll (guards against server tool drift).
      const tools = await client.listTools()
      const targetTool = tools.find(t => t.name === mapping.toolName)
      if (!targetTool || !isVerifiedReadOnlyMcpTool(targetTool)) {
        throw new Error(`MCP tool '${mapping.toolName}' failed runtime read-only re-verification`)
      }
      const rawResponse = await client.callTool(mapping.toolName, args)
      const payload = unwrapMcpToolPayload(rawResponse)
      const { items: rawItems, nextCursor } = mapMcpItems(mapping, payload, now)
      // B6 (#1/#2/#4): Enforce consent/baseline/budget & deduct atomically inside cursor CAS transaction!
      const baselineSeen = this.registry.getBaselineSeenUndated(owner, sourceId)
      const currentItemIds = this.registry.getIngestedItemIds(owner, sourceId)
      const hasMorePages = Boolean(nextCursor && nextCursor !== priorCursor?.cursor)
      const gated = filterPolledItemsByHistoryConsent(source, rawItems, now, baselineSeen, { currentItemIds, hasMorePages })
      const maxOccurred = gated.items.reduce((max, i) => Math.max(max, i.occurredAtMs), priorCursor?.watermarkMs ?? now)
      const outcomes = this.bridge.ingestItems(owner, sourceId, gated.items, {
        nowMs: now,
        cursorUpdate: {
          // Reset terminal pagination cursor to null when cursorBinding is active so next poll doesn't stick on last page (#145.3).
          cursor: mapping.cursorBinding ? (nextCursor ?? null) : (priorCursor?.cursor ?? null),
          watermarkMs: maxOccurred,
          expectedCursor: priorCursor?.cursor ?? null,
          expectedGeneration: priorCursor?.generation ?? 0,
        },
        historyProgressUpdate: {
          consumedBudget: gated.consumedBudget,
          fallbackMaxItems: source.historyBudget?.maxItems,
          baselineAtMs: gated.nextBaselineAtMs,
          baselineUndatedSeen: gated.baselineUndatedToRecord,
        },
        expectedHistoryConsent: {
          status: source.historyConsentStatus,
          budget: source.historyBudget,
        },
      })
      if (outcomes.some(o => !o.deduplicated && !o.staleSkipped)) this.onEnqueued?.()
      return { polledCount: gated.items.length, outcomes, ...(nextCursor ? { nextCursor } : {}) }
    } finally {
      await client.close().catch(() => undefined)
    }
  }
}

export interface RegisterMcpSourceToolOptions {
  /** Host approval predicate for stdio commands or newly introduced remote domains. */
  readonly isOwnerApproved?: (proposal: {
    readonly sourceId: string
    readonly endpoint: McpServerEndpointSpec
    readonly allowedDomains: readonly string[]
  }) => boolean
}

/**
 * Chief/Agent-callable tool allowing Chief to register any read-only MCP server as a source (F2).
 * Security:
 * - Vault key references are strictly scoped to `source/<sourceId>/*` or `oauth/<sourceId>` (zero cross-source access).
 * - `stdio` transports and unapproved remote endpoints require explicit owner approval before connecting/spawning.
 */
export function createRegisterMcpSourceTool(
  owner: string,
  mcpSourceService: McpSourceService,
  options: RegisterMcpSourceToolOptions = {},
): McpShapeTool {
  const selectorSchema = z.object({ path: z.string().min(1), fallback: z.union([z.string(), z.number(), z.boolean()]).optional() }).strict()
  const inputSchema = z.object({
    sourceId: z.string().regex(/^[a-z][a-z0-9._-]{1,63}$/u),
    name: z.string().min(1).max(120),
    platform: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
    serverId: z.string().min(1).max(120),
    endpoint: z.union([
      z.object({
        kind: z.literal('stdio'),
        command: z.string().min(1),
        args: z.array(z.string()).default([]),
        secretEnvVaultKeys: z.record(z.string(), z.string()).optional(),
      }).strict(),
      z.object({
        kind: z.enum(['streamable_http', 'sse']),
        url: z.string().url(),
        secretHeaderVaultKeys: z.record(z.string(), z.string()).optional(),
        oauthVaultKey: z.string().optional(),
      }).strict(),
    ]),
    toolName: z.string().min(1),
    staticArguments: z.record(z.string(), z.unknown()).default({}),
    itemsArrayPath: z.string().min(1).default('items'),
    itemMapping: z.object({
      id: selectorSchema,
      ref: selectorSchema,
      status: z.object({
        path: z.string().min(1),
        statusMap: z.record(z.string(), z.enum(['new', 'progress', 'progressed', 'resolved'])).default({}),
        defaultStatus: z.enum(['new', 'progress', 'progressed', 'resolved']).default('new'),
      }).strict(),
      title: selectorSchema.optional(),
      body: selectorSchema.optional(),
      occurredAt: selectorSchema.optional(),
      sessionKey: selectorSchema.optional(),
    }).strict(),
    allowedDomains: z.array(z.string()).default([]),
    pollIntervalMs: z.number().int().min(10_000).max(86_400_000).default(300_000),
    localOnly: z.boolean().default(false),
  }).strict()

  return {
    name: 'source_register_mcp',
    description: 'Register a read-only MCP server tool as a declarative SupaMec source after owner approval and host dry-run verification. Secrets stay strictly in scoped SecretVault keys.',
    readOnly: false,
    inputSchema,
    async execute(input) {
      const parsed = inputSchema.parse(input)
      // Enforce strict per-source vault key scoping before ANY connection or approval.
      if (parsed.endpoint.kind === 'stdio') {
        for (const key of Object.values(parsed.endpoint.secretEnvVaultKeys ?? {})) {
          assertScopedSourceVaultKey(parsed.sourceId, key)
        }
      } else {
        for (const key of Object.values(parsed.endpoint.secretHeaderVaultKeys ?? {})) {
          assertScopedSourceVaultKey(parsed.sourceId, key)
        }
        if (parsed.endpoint.oauthVaultKey) {
          assertScopedSourceVaultKey(parsed.sourceId, parsed.endpoint.oauthVaultKey)
        }
      }

      const approved = options.isOwnerApproved?.({
        sourceId: parsed.sourceId,
        endpoint: parsed.endpoint,
        allowedDomains: parsed.allowedDomains,
      }) ?? false
      if (!approved) {
        return {
          ok: false,
          requiresOwnerApproval: true,
          sourceId: parsed.sourceId,
          reason: parsed.endpoint.kind === 'stdio'
            ? 'Explicit owner approval is required before spawning a stdio MCP source'
            : 'Explicit owner approval is required before connecting an Agent-proposed remote MCP domain',
        }
      }

      const declaration: SourceDeclaration = {
        id: parsed.sourceId,
        platform: parsed.platform,
        name: parsed.name,
        version: '1.0.0',
        origin: 'mcp',
        transport: 'mcp_readonly_tool',
        configFields: [],
        itemSchema: {
          idField: parsed.itemMapping.id.path,
          statusField: parsed.itemMapping.status.path,
          refField: parsed.itemMapping.ref.path,
          ...(parsed.itemMapping.title ? { titleField: parsed.itemMapping.title.path } : {}),
          ...(parsed.itemMapping.body ? { bodyField: parsed.itemMapping.body.path } : {}),
          ...(parsed.itemMapping.occurredAt ? { occurredAtField: parsed.itemMapping.occurredAt.path } : {}),
          ...(parsed.itemMapping.sessionKey ? { sessionKeyField: parsed.itemMapping.sessionKey.path } : {}),
        },
        risk: {
          level: 'medium',
          readOnly: true,
          allowedDomains: parsed.allowedDomains,
          identityMode: 'api_key',
          note: `Read-only MCP tool '${parsed.toolName}' on server '${parsed.serverId}'.`,
        },
        trusted: false,
        localOnly: parsed.localOnly,
        pollIntervalMs: parsed.pollIntervalMs,
        sessionProjection: {
          unit: 'per-connection',
          surface: 'builtin:feed',
          supportsOutboundReply: false,
          supportedActions: [],
        },
      }
      const mapping: McpSourceMapping = {
        sourceId: parsed.sourceId,
        serverId: parsed.serverId,
        endpoint: parsed.endpoint,
        toolName: parsed.toolName,
        readOnlyToolVerified: false,
        staticArguments: parsed.staticArguments,
        itemsArrayPath: parsed.itemsArrayPath,
        itemMapping: parsed.itemMapping,
      }
      const result = await mcpSourceService.registerSource({ owner, declaration, mapping })
      return {
        ok: true,
        sourceId: result.source.sourceId,
        trusted: result.source.trusted,
        sampleItemCount: result.verification.sampleItemCount,
        sampleItemIds: result.verification.sampleItemIds,
      }
    },
  }
}
