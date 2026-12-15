import { rmSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { ToolListChangedNotificationSchema, type Tool as McpRemoteTool } from '@modelcontextprotocol/sdk/types.js'
import type { McpShapeTool } from '../chief/tools.ts'
import type { HarnessLoopTool } from '../harness/agent-loop.ts'
import { isSensitivityPermitted, type AgentSpec, type ToolReplayPolicy } from '../harness/schema.ts'
import type { HarnessTool } from '../harness/tools.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import type { SandboxBinaryResolver } from '../runtime/sandbox.ts'
import type { EgressBroker } from '../security/egress-broker.ts'
import type { SecretVault } from '../security/vault.ts'
import type { CanonicalToolDescriptor, RegisteredTool, UnifiedToolPlane } from '../tools/registry.ts'
import {
  DEFAULT_MCP_HUB_CONFIG_PATH,
  loadMcpHubConfig,
  normalizeServerEntry,
  parseMcpHubConfig,
  resolveMcpConfigPath,
  sanitizeServerId,
  SECRET_ENV_PERSIST_RE,
  writeMcpHubConfigAtomic,
  type McpHubConfig,
  type NormalizedMcpServerConfig,
} from './client-hub/config.ts'
import { buildMcpStdioSpawnSpec } from './client-hub/sandbox-spawn.ts'
import {
  assertApprovalForTool,
  assertSafeMcpHttpUrl,
  assertSensitivityAllowedForTool,
  jsonSchemaToZod,
  parseAgentMcpServerEntry,
  parseMcpToolResult,
} from './client-hub/security-and-schema.ts'
import {
  buildCodemodeLoopTools,
  mapMcpToChiefTools,
  mapMcpToHarnessTools,
  mapMcpToLoopTools,
  mapMcpToRegisteredTools,
  registerMcpToolsIntoToolset,
} from './client-hub/tool-adapters.ts'
import type {
  AgentMcpServerFilter,
  McpClientHubOptions,
  McpServerStatusEntry,
  McpToolLoopOptions,
  McpToolRegistry,
  McpTransportFactory,
  RegisteredMcpTool,
  ServerConnection,
} from './client-hub/types.ts'

export {
  DEFAULT_MCP_HUB_CONFIG_PATH,
  loadMcpHubConfig,
  mcpHttpServerConfigSchema,
  mcpOAuthConfigSchema,
  mcpServerConfigEntrySchema,
  mcpStdioServerConfigSchema,
  parseMcpHubConfig,
  resolveMcpConfigPath,
  writeMcpHubConfigAtomic,
  type McpHubConfig,
  type McpOAuthConfig,
  type McpServerConfigEntry,
  type NormalizedMcpHttpServerConfig,
  type NormalizedMcpServerConfig,
  type NormalizedMcpStdioServerConfig,
} from './client-hub/config.ts'
export { buildMcpStdioSpawnSpec, type McpStdioSpawnSpec } from './client-hub/sandbox-spawn.ts'
export { assertSafeMcpHttpUrl, jsonSchemaToZod } from './client-hub/security-and-schema.ts'
export { registerMcpToolsIntoToolset } from './client-hub/tool-adapters.ts'
export type {
  AgentMcpServerFilter,
  McpClientHubOptions,
  McpServerStatusEntry,
  McpToolExecuteContext,
  McpToolLoopOptions,
  McpToolRegistry,
  McpTransportFactory,
  RegisteredMcpTool,
} from './client-hub/types.ts'

export class McpClientHub implements McpToolRegistry {
  private readonly configPath?: string
  private readonly config: McpHubConfig
  private readonly baseEnv?: NodeJS.ProcessEnv
  private readonly binaryResolver?: SandboxBinaryResolver
  private readonly transportFactory?: McpTransportFactory
  private readonly onListChanged?: (serverId: string, tools: readonly RegisteredMcpTool[]) => void
  private readonly vault?: SecretVault
  private readonly egressBroker?: EgressBroker
  private readonly toolPlane?: UnifiedToolPlane
  private readonly oauthTokenProvider?: McpClientHubOptions['oauthTokenProvider']
  private readonly dnsResolver?: (hostname: string) => Promise<string[]>
  private readonly allowLoopbackHttp: boolean
  private readonly defaultCodemodeThreshold?: number
  private readonly reconnectDefaults: {
    enabled: boolean
    maxAttempts: number
    baseDelayMs: number
    maxDelayMs: number
  }
  private readonly connections = new Map<string, ServerConnection>()
  private readonly toolsByName = new Map<string, RegisteredMcpTool>()
  private readonly managedServerIds = new Set<string>()
  private readonly skipToolPlaneSyncIds = new Set<string>()
  private closed = false

  constructor(options: McpClientHubOptions = {}) {
    this.configPath = options.configPath ? resolveMcpConfigPath(options.configPath) : undefined
    this.config = options.config ?? loadMcpHubConfig(options.configPath)
    this.baseEnv = options.baseEnv
    this.binaryResolver = options.binaryResolver
    this.transportFactory = options.transportFactory
    this.onListChanged = options.onListChanged
    this.vault = options.vault
    this.egressBroker = options.egressBroker
    this.toolPlane = options.toolPlane
    this.oauthTokenProvider = options.oauthTokenProvider
    this.dnsResolver = options.dnsResolver
    this.allowLoopbackHttp = options.allowLoopbackHttp ?? false
    this.defaultCodemodeThreshold = options.codemodeThreshold
    this.reconnectDefaults = {
      enabled: options.reconnect?.enabled ?? false,
      maxAttempts: options.reconnect?.maxAttempts ?? 4,
      baseDelayMs: options.reconnect?.baseDelayMs ?? 150,
      maxDelayMs: options.reconnect?.maxDelayMs ?? 5_000,
    }
  }

  private persistConfig(): void {
    if (!this.configPath) return
    writeMcpHubConfigAtomic(this.configPath, this.config, {
      excludeServerIds: this.managedServerIds,
    })
  }

  private vaultifyServerSecrets(server: NormalizedMcpServerConfig): NormalizedMcpServerConfig {
    if (!this.vault) return server
    if (server.transport === 'streamable-http' && server.bearerToken) {
      const ref = server.vaultSecretRef ?? `mcp/${server.id}/bearer-token`
      this.vault.setSecret(ref, server.bearerToken)
      const { bearerToken: _dropped, ...rest } = server
      return { ...rest, vaultSecretRef: ref }
    }
    if (server.transport === 'stdio') {
      const nextEnv: Record<string, string> = {}
      const nextRefs: Record<string, string> = { ...(server.envSecretRefs ?? {}) }
      let migrated = false
      for (const [k, v] of Object.entries(server.env)) {
        if (SECRET_ENV_PERSIST_RE.test(k) && v.length > 0) {
          const ref = nextRefs[k] ?? `mcp/${server.id}/env/${k}`
          this.vault.setSecret(ref, v)
          nextRefs[k] = ref
          migrated = true
        } else {
          nextEnv[k] = v
        }
      }
      if (migrated) {
        return {
          ...server,
          env: nextEnv,
          envSecretRefs: nextRefs,
        }
      }
    }
    return server
  }

  listServers(): McpServerStatusEntry[] {
    return Object.values(this.config.servers)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((server): McpServerStatusEntry => {
        const conn = this.connections.get(server.id)
        const base = {
          id: server.id,
          transport: server.transport,
          enabled: server.enabled,
          connected: Boolean(conn),
          managed: this.managedServerIds.has(server.id),
          toolCount: conn?.tools.length ?? 0,
          sensitivityCeiling: server.sensitivityCeiling,
          replay: server.replay,
          requiresApproval: server.requiresApproval,
        }
        if (server.transport === 'stdio') {
          return {
            ...base,
            command: server.command,
            args: server.args,
            ...(server.cwd ? { cwd: server.cwd } : {}),
            sandbox: server.sandbox,
            readOnly: server.readOnly,
            allowNetwork: server.allowNetwork,
            ...(server.envSecretRefs ? { envSecretRefs: server.envSecretRefs } : {}),
          }
        }
        return {
          ...base,
          url: server.url,
          ...(server.vaultSecretRef ? { vaultSecretRef: server.vaultSecretRef } : {}),
          hasBearerToken: Boolean(server.bearerToken || server.vaultSecretRef),
        }
      })
  }

  async upsertServer(
    id: string,
    rawEntry: unknown,
    opts: { connect?: boolean } = {},
  ): Promise<{ server: NormalizedMcpServerConfig; tools: RegisteredMcpTool[] }> {
    const normalized = this.vaultifyServerSecrets(normalizeServerEntry(id, rawEntry))
    this.managedServerIds.delete(normalized.id)
    this.skipToolPlaneSyncIds.delete(normalized.id)
    this.config.servers[normalized.id] = normalized
    this.persistConfig()

    if (!normalized.enabled || opts.connect === false) {
      if (!normalized.enabled) {
        await this.disconnectServer(normalized.id)
      }
      return { server: normalized, tools: [] }
    }

    const tools = this.reconnectDefaults.enabled
      ? await this.connectServerWithBackoff(normalized.id)
      : await this.connectServer(normalized.id)
    return { server: normalized, tools }
  }

  async removeServer(id: string): Promise<boolean> {
    const safeId = sanitizeServerId(id)
    const existed = Object.hasOwn(this.config.servers, safeId)
    await this.disconnectServer(safeId)
    this.managedServerIds.delete(safeId)
    this.skipToolPlaneSyncIds.delete(safeId)
    delete this.config.servers[safeId]
    this.toolPlane?.unregisterBySource(`mcp:${safeId}`)
    if (existed) {
      this.persistConfig()
    }
    return existed
  }

  async registerManagedServer(
    id: string,
    rawEntry: unknown,
    opts: { skipToolPlaneSync?: boolean } = {},
  ): Promise<RegisteredMcpTool[]> {
    const normalized = this.vaultifyServerSecrets(normalizeServerEntry(id, rawEntry))
    this.managedServerIds.add(normalized.id)
    if (opts.skipToolPlaneSync) {
      this.skipToolPlaneSyncIds.add(normalized.id)
    } else {
      this.skipToolPlaneSyncIds.delete(normalized.id)
    }
    this.config.servers[normalized.id] = normalized
    if (!normalized.enabled) {
      await this.disconnectServer(normalized.id)
      return []
    }
    return await this.connectServer(normalized.id)
  }

  async unregisterManagedServer(id: string): Promise<boolean> {
    const safeId = sanitizeServerId(id)
    const existed = this.managedServerIds.delete(safeId) || Object.hasOwn(this.config.servers, safeId)
    this.skipToolPlaneSyncIds.delete(safeId)
    await this.disconnectServer(safeId)
    delete this.config.servers[safeId]
    this.toolPlane?.unregisterBySource(`mcp:${safeId}`)
    return existed
  }

  private syncServerToolsToToolPlane(serverId: string, tools: readonly RegisteredMcpTool[]): void {
    if (!this.toolPlane) return
    if (this.skipToolPlaneSyncIds.has(serverId)) return
    const source = `mcp:${serverId}` as const
    this.toolPlane.unregisterBySource(source)
    for (const tool of tools) {
      const descriptor: CanonicalToolDescriptor<Record<string, unknown>, unknown> = {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        readOnly: tool.readOnly,
        replay: tool.replay,
        toolKind: tool.readOnly ? 'read' : 'write',
        connector: tool.serverId,
        source,
        category: tool.readOnly ? 'read' : 'external_write',
        defaultPolicy: tool.requiresApproval ? 'require_approval' : 'always_allow',
        sandboxRequirement: 'in_process_safe',
        sensitivityCeiling: tool.sensitivityCeiling,
        execute: (input, ctx) => {
          return tool.execute((input ?? {}) as Record<string, unknown>, {
            maxSensitivity: ctx.maxSensitivity,
            taintTags: ctx.taintTags,
            policyGate: ctx.policyGate,
            owner: ctx.owner,
            enforceApproval: tool.requiresApproval,
          })
        },
      }
      this.toolPlane.register(descriptor, { replace: true })
    }
  }

  get configuredServers(): readonly NormalizedMcpServerConfig[] {
    return Object.values(this.config.servers)
  }

  async connectAll(): Promise<{ connected: string[]; failed: Array<{ serverId: string; error: string }> }> {
    const connected: string[] = []
    const failed: Array<{ serverId: string; error: string }> = []
    for (const server of Object.values(this.config.servers)) {
      if (!server.enabled) continue
      try {
        if (this.reconnectDefaults.enabled) {
          await this.connectServerWithBackoff(server.id)
        } else {
          await this.connectServer(server.id)
        }
        connected.push(server.id)
      } catch (err) {
        failed.push({
          serverId: server.id,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return { connected, failed }
  }

  async connectServerWithBackoff(
    serverId: string,
    opts: {
      maxAttempts?: number
      baseDelayMs?: number
      maxDelayMs?: number
      signal?: AbortSignal
    } = {},
  ): Promise<RegisteredMcpTool[]> {
    const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts ?? this.reconnectDefaults.maxAttempts))
    const baseDelayMs = Math.max(10, Math.floor(opts.baseDelayMs ?? this.reconnectDefaults.baseDelayMs))
    const maxDelayMs = Math.max(baseDelayMs, Math.floor(opts.maxDelayMs ?? this.reconnectDefaults.maxDelayMs))
    let lastErr: unknown
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (this.closed || opts.signal?.aborted) {
        throw new Error(`MCP reconnect aborted for '${serverId}'`)
      }
      try {
        return await this.connectServer(serverId)
      } catch (err) {
        lastErr = err
        if (err instanceof RuntimeSandboxError && err.code === 'policy_violation') {
          throw err
        }
        if (attempt + 1 >= maxAttempts) break
        const expDelay = Math.min(maxDelayMs, baseDelayMs * (2 ** attempt))
        const jitter = Math.floor(expDelay * 0.2 * Math.random())
        await new Promise<void>((resolvePromise, rejectPromise) => {
          const timer = setTimeout(() => {
            opts.signal?.removeEventListener('abort', onAbort)
            resolvePromise()
          }, expDelay + jitter)
          timer.unref?.()
          const onAbort = () => {
            clearTimeout(timer)
            rejectPromise(new Error(`MCP reconnect aborted for '${serverId}'`))
          }
          opts.signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
  }

  async connectServer(serverId: string): Promise<RegisteredMcpTool[]> {
    this.closed = false
    const server = this.config.servers[sanitizeServerId(serverId)]
    if (!server) {
      throw new Error(`Unknown MCP server in hub config: ${serverId}`)
    }
    if (!server.enabled) {
      throw new Error(`MCP server '${server.id}' is disabled`)
    }
    await this.disconnectServer(server.id)

    let transport: Transport
    let cleanupDirs: string[] = []
    let customCleanup: (() => void) | undefined

    if (this.transportFactory) {
      const created = await this.transportFactory(server)
      transport = created.transport
      customCleanup = created.cleanup
    } else if (server.transport === 'stdio') {
      const spawnSpec = buildMcpStdioSpawnSpec(server, {
        baseEnv: this.baseEnv,
        binaryResolver: this.binaryResolver,
        vault: this.vault,
        egressBroker: this.egressBroker,
      })
      cleanupDirs = spawnSpec.cleanupDirs
      transport = new StdioClientTransport({
        command: spawnSpec.command,
        args: spawnSpec.args,
        cwd: spawnSpec.cwd,
        env: spawnSpec.env,
        stderr: 'pipe',
      })
    } else {
      const safeUrl = await assertSafeMcpHttpUrl(server.url, {
        allowLoopback: server.allowLoopback || this.allowLoopbackHttp,
        dnsResolver: this.dnsResolver,
      })
      const headers: Record<string, string> = { ...server.headers }
      let resolvedToken = server.bearerToken
      if (!resolvedToken && server.vaultSecretRef && this.vault) {
        resolvedToken = this.vault.getSecret(server.vaultSecretRef) ?? undefined
      }
      if (!resolvedToken && server.oauth && this.oauthTokenProvider) {
        const clientSecret = server.oauth.clientSecretRef && this.vault
          ? this.vault.getSecret(server.oauth.clientSecretRef)
          : null
        resolvedToken = await this.oauthTokenProvider(server, clientSecret)
      }
      if (resolvedToken && !headers.Authorization && !headers.authorization) {
        headers.Authorization = `Bearer ${resolvedToken}`
      }
      transport = new StreamableHTTPClientTransport(safeUrl, {
        requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
      })
    }

    const client = new Client(
      { name: `mec-hub-${server.id}`, version: '2.0.0' },
      { capabilities: {} },
    )

    const conn: ServerConnection = {
      config: server,
      client,
      transport,
      tools: [],
      cleanupDirs,
      customCleanup,
    }

    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      try {
        const refreshed = await this.refreshServerTools(server.id)
        this.onListChanged?.(server.id, refreshed)
      } catch {
        // Ignore transient listChanged refresh errors; next explicit refresh will retry.
      }
    })

    try {
      await client.connect(transport)
      this.connections.set(server.id, conn)
      return await this.refreshServerTools(server.id)
    } catch (err) {
      this.connections.delete(server.id)
      try {
        await client.close()
      } catch {
        // ignore close failure
      }
      customCleanup?.()
      for (const dir of cleanupDirs) {
        rmSync(dir, { recursive: true, force: true })
      }
      throw err
    }
  }

  async refreshServerTools(serverId: string): Promise<RegisteredMcpTool[]> {
    const safeId = sanitizeServerId(serverId)
    const conn = this.connections.get(safeId)
    if (!conn) {
      throw new Error(`MCP server '${serverId}' is not connected`)
    }

    for (const prev of conn.tools) {
      this.toolsByName.delete(prev.name)
    }

    const listed = await conn.client.listTools()
    const registered: RegisteredMcpTool[] = listed.tools.map((remote: McpRemoteTool) => {
      const qualifiedName = `mcp.${conn.config.id}.${remote.name}`
      const override = conn.config.toolOverrides[remote.name]
      const readOnly = override?.readOnly ?? remote.annotations?.readOnlyHint ?? false
      const sensitivityCeiling = override?.sensitivityCeiling ?? conn.config.sensitivityCeiling
      const replay: ToolReplayPolicy = override?.replay ?? (readOnly ? conn.config.replay : 'unsafe')
      // Do NOT blindly trust remote readOnlyHint to bypass host requiresApproval policy
      const requiresApproval = override?.requiresApproval ?? conn.config.requiresApproval
      const inputJsonSchema = (remote.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} }

      const entry: RegisteredMcpTool = {
        name: qualifiedName,
        serverId: conn.config.id,
        remoteName: remote.name,
        description: remote.description ?? `Remote MCP tool ${remote.name} on ${conn.config.id}`,
        inputJsonSchema,
        inputSchema: jsonSchemaToZod(inputJsonSchema),
        readOnly,
        sensitivityCeiling,
        replay,
        requiresApproval,
        execute: async (args, ctx) => {
          assertSensitivityAllowedForTool(entry, ctx)
          assertApprovalForTool(entry, args ?? {}, ctx)
          const result = await conn.client.callTool({
            name: remote.name,
            arguments: args ?? {},
          })
          return parseMcpToolResult(result)
        },
      }
      this.toolsByName.set(qualifiedName, entry)
      return entry
    })

    conn.tools = registered
    this.syncServerToolsToToolPlane(safeId, registered)
    return registered
  }

  async disconnectServer(serverId: string): Promise<void> {
    const safeId = sanitizeServerId(serverId)
    const conn = this.connections.get(safeId)
    if (!conn) return
    this.connections.delete(safeId)
    for (const t of conn.tools) {
      this.toolsByName.delete(t.name)
    }
    this.toolPlane?.unregisterBySource(`mcp:${safeId}`)
    try {
      await conn.client.close()
    } catch {
      // ignore
    }
    conn.customCleanup?.()
    for (const dir of conn.cleanupDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  async close(): Promise<void> {
    this.closed = true
    const ids = [...this.connections.keys()]
    await Promise.all(ids.map(id => this.disconnectServer(id)))
  }

  list(): RegisteredMcpTool[] {
    return [...this.toolsByName.values()]
  }

  get(qualifiedName: string): RegisteredMcpTool | undefined {
    return this.toolsByName.get(qualifiedName)
  }

  forAgentSpec(
    spec: Pick<AgentSpec, 'mcpServers' | 'toolsDeny' | 'maxSensitivity'>,
  ): RegisteredMcpTool[] {
    const configured = spec.mcpServers ?? []
    if (configured.length === 0) return []

    const filters = configured
      .map(parseAgentMcpServerEntry)
      .filter((f): f is AgentMcpServerFilter => f !== null)
    if (filters.length === 0) return []

    const denySet = new Set(spec.toolsDeny ?? [])
    const wildcard = filters.find(f => f.server === '*')
    const out: RegisteredMcpTool[] = []

    for (const tool of this.toolsByName.values()) {
      if (denySet.has(tool.name) || denySet.has(tool.remoteName)) continue
      const match = filters.find(f => f.server === tool.serverId) ?? wildcard
      if (!match) continue
      if (match.allowTools && match.allowTools.length > 0) {
        if (!match.allowTools.includes(tool.remoteName) && !match.allowTools.includes(tool.name)) continue
      }
      if (match.denyTools && (match.denyTools.includes(tool.remoteName) || match.denyTools.includes(tool.name))) {
        continue
      }
      const effCeiling = match.maxSensitivity ?? spec.maxSensitivity
      if (!isSensitivityPermitted(tool.sensitivityCeiling, effCeiling)) {
        continue
      }
      out.push(tool)
    }
    return out
  }

  toChiefTools(filter?: readonly RegisteredMcpTool[]): McpShapeTool[] {
    return mapMcpToChiefTools(filter ?? this.list())
  }

  toHarnessTools(filter?: readonly RegisteredMcpTool[]): HarnessTool[] {
    return mapMcpToHarnessTools(filter ?? this.list())
  }

  toRegisteredTools(filter?: readonly RegisteredMcpTool[]): RegisteredTool[] {
    return mapMcpToRegisteredTools(filter ?? this.list())
  }

  toCodemodeLoopTools(source: readonly RegisteredMcpTool[], opts: McpToolLoopOptions = {}): HarnessLoopTool[] {
    return buildCodemodeLoopTools(source, opts)
  }

  toLoopTools(filter?: readonly RegisteredMcpTool[], opts?: McpToolLoopOptions): HarnessLoopTool[] {
    return mapMcpToLoopTools(filter ?? this.list(), this.defaultCodemodeThreshold, opts)
  }
}
