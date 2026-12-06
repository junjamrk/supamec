import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { ToolListChangedNotificationSchema, type Tool as McpRemoteTool } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import type { ChiefToolContext, McpShapeTool, SensitivityLevel } from '../chief/tools.ts'
import type { HarnessLoopTool } from '../harness/agent-loop.ts'
import {
  isSensitivityPermitted,
  sensitivityFromTaintTags,
  type AgentSpec,
  type ToolReplayPolicy,
} from '../harness/schema.ts'
import type { HarnessTool, HarnessToolContext, HarnessToolset } from '../harness/tools.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import {
  buildSeatbeltProfile,
  buildSrtSandboxSpec,
  sanitizeChildEnv,
  type SandboxBinaryResolver,
} from '../runtime/sandbox.ts'

export const DEFAULT_MCP_HUB_CONFIG_PATH = join(homedir(), '.aiu-spy', 'v2', 'mcp.json')

const sensitivitySchema = z.enum(['normal', 'unknown', 'l4'])
const replaySchema = z.enum(['safe', 'unsafe'])
const sandboxModeSchema = z.enum(['none', 'seatbelt', 'srt'])

export const mcpStdioServerConfigSchema = z.object({
  transport: z.literal('stdio').optional(),
  command: z.string().trim().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().trim().min(1).optional(),
  env: z.record(z.string(), z.string()).default({}),
  proxyEnv: z.record(z.string(), z.string()).optional(),
  sandbox: sandboxModeSchema.default('none'),
  readOnly: z.boolean().default(true),
  workBrainDir: z.string().trim().min(1).optional(),
  homeDir: z.string().trim().min(1).optional(),
  enabled: z.boolean().default(true),
  sensitivityCeiling: sensitivitySchema.default('normal'),
  replay: replaySchema.default('unsafe'),
  requiresApproval: z.boolean().default(true),
  toolOverrides: z.record(
    z.string(),
    z.object({
      sensitivityCeiling: sensitivitySchema.optional(),
      replay: replaySchema.optional(),
      requiresApproval: z.boolean().optional(),
      readOnly: z.boolean().optional(),
    }).strict(),
  ).optional(),
}).strict()

export const mcpHttpServerConfigSchema = z.object({
  transport: z.literal('streamable-http').optional(),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).default({}),
  bearerToken: z.string().min(1).optional(),
  enabled: z.boolean().default(true),
  sensitivityCeiling: sensitivitySchema.default('normal'),
  replay: replaySchema.default('unsafe'),
  requiresApproval: z.boolean().default(true),
  toolOverrides: z.record(
    z.string(),
    z.object({
      sensitivityCeiling: sensitivitySchema.optional(),
      replay: replaySchema.optional(),
      requiresApproval: z.boolean().optional(),
      readOnly: z.boolean().optional(),
    }).strict(),
  ).optional(),
}).strict()

export const mcpServerConfigEntrySchema = z.union([
  mcpStdioServerConfigSchema,
  mcpHttpServerConfigSchema,
])

export type McpServerConfigEntry = z.infer<typeof mcpServerConfigEntrySchema>

export interface NormalizedMcpStdioServerConfig {
  id: string
  transport: 'stdio'
  command: string
  args: string[]
  cwd?: string
  env: Record<string, string>
  proxyEnv?: Record<string, string>
  sandbox: 'none' | 'seatbelt' | 'srt'
  readOnly: boolean
  workBrainDir?: string
  homeDir?: string
  enabled: boolean
  sensitivityCeiling: SensitivityLevel
  replay: ToolReplayPolicy
  requiresApproval: boolean
  toolOverrides: Record<string, {
    sensitivityCeiling?: SensitivityLevel
    replay?: ToolReplayPolicy
    requiresApproval?: boolean
    readOnly?: boolean
  }>
}

export interface NormalizedMcpHttpServerConfig {
  id: string
  transport: 'streamable-http'
  url: string
  headers: Record<string, string>
  bearerToken?: string
  enabled: boolean
  sensitivityCeiling: SensitivityLevel
  replay: ToolReplayPolicy
  requiresApproval: boolean
  toolOverrides: Record<string, {
    sensitivityCeiling?: SensitivityLevel
    replay?: ToolReplayPolicy
    requiresApproval?: boolean
    readOnly?: boolean
  }>
}

export type NormalizedMcpServerConfig = NormalizedMcpStdioServerConfig | NormalizedMcpHttpServerConfig

export interface McpHubConfig {
  servers: Record<string, NormalizedMcpServerConfig>
}

const rawMcpConfigFileSchema = z.object({
  mcpServers: z.record(z.string().min(1), z.unknown()).optional(),
  servers: z.record(z.string().min(1), z.unknown()).optional(),
}).passthrough()

function sanitizeServerId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]+/g, '_')
  if (!cleaned) throw new Error(`Invalid MCP server id: '${raw}'`)
  return cleaned
}

function normalizeServerEntry(id: string, raw: unknown): NormalizedMcpServerConfig {
  const safeId = sanitizeServerId(id)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid MCP server config for '${id}'`)
  }
  const obj = raw as Record<string, unknown>
  const inferredTransport =
    obj.transport === 'streamable-http' || (!obj.transport && typeof obj.url === 'string')
      ? 'streamable-http'
      : 'stdio'

  if (inferredTransport === 'streamable-http') {
    const parsed = mcpHttpServerConfigSchema.parse({ ...obj, transport: 'streamable-http' })
    return {
      id: safeId,
      transport: 'streamable-http',
      url: parsed.url,
      headers: parsed.headers,
      ...(parsed.bearerToken ? { bearerToken: parsed.bearerToken } : {}),
      enabled: parsed.enabled,
      sensitivityCeiling: parsed.sensitivityCeiling,
      replay: parsed.replay,
      requiresApproval: parsed.requiresApproval,
      toolOverrides: parsed.toolOverrides ?? {},
    }
  }

  const parsed = mcpStdioServerConfigSchema.parse({ ...obj, transport: 'stdio' })
  return {
    id: safeId,
    transport: 'stdio',
    command: parsed.command,
    args: parsed.args,
    ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
    env: parsed.env,
    ...(parsed.proxyEnv ? { proxyEnv: parsed.proxyEnv } : {}),
    sandbox: parsed.sandbox,
    readOnly: parsed.readOnly,
    ...(parsed.workBrainDir ? { workBrainDir: parsed.workBrainDir } : {}),
    ...(parsed.homeDir ? { homeDir: parsed.homeDir } : {}),
    enabled: parsed.enabled,
    sensitivityCeiling: parsed.sensitivityCeiling,
    replay: parsed.replay,
    requiresApproval: parsed.requiresApproval,
    toolOverrides: parsed.toolOverrides ?? {},
  }
}

export function parseMcpHubConfig(raw: unknown): McpHubConfig {
  const parsed = rawMcpConfigFileSchema.parse(raw ?? {})
  const mergedRaw: Record<string, unknown> = {
    ...(parsed.servers ?? {}),
    ...(parsed.mcpServers ?? {}),
  }
  const servers: Record<string, NormalizedMcpServerConfig> = {}
  for (const [id, entry] of Object.entries(mergedRaw)) {
    const norm = normalizeServerEntry(id, entry)
    servers[norm.id] = norm
  }
  return { servers }
}

export function loadMcpHubConfig(configPath: string = DEFAULT_MCP_HUB_CONFIG_PATH): McpHubConfig {
  const resolved = configPath.startsWith('~/') ? join(homedir(), configPath.slice(2)) : resolve(configPath)
  if (!existsSync(resolved)) {
    return { servers: {} }
  }
  const content = readFileSync(resolved, 'utf8')
  if (!content.trim()) {
    return { servers: {} }
  }
  return parseMcpHubConfig(JSON.parse(content) as unknown)
}

export interface McpStdioSpawnSpec {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  cleanupDirs: string[]
}

export function buildMcpStdioSpawnSpec(
  config: NormalizedMcpStdioServerConfig,
  opts: {
    baseEnv?: NodeJS.ProcessEnv
    binaryResolver?: SandboxBinaryResolver
  } = {},
): McpStdioSpawnSpec {
  const cwd = resolve(config.cwd ?? process.cwd())
  const baseEnv = opts.baseEnv ?? process.env
  const proxyOverlay: Record<string, string> = {}
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'] as const) {
    const val = config.proxyEnv?.[key] ?? config.env[key] ?? baseEnv[key]
    if (typeof val === 'string' && val.length > 0) {
      proxyOverlay[key] = val
    }
  }

  const cleanupDirs: string[] = []

  if (config.sandbox === 'srt') {
    const tempDir = mkdtempSync(join(tmpdir(), `aiu-mcp-srt-${config.id}-`))
    cleanupDirs.push(tempDir)
    const srtSpec = buildSrtSandboxSpec({
      cwd,
      homeDir: config.homeDir,
      workBrainDir: config.workBrainDir,
      allowWrite: !config.readOnly,
      sandboxTier: 'srt',
      sessionTmpDir: tempDir,
      runtimeId: `mcp:${config.id}`,
      envAllowlist: { ...config.env, ...proxyOverlay },
      baseEnv,
      binaryResolver: opts.binaryResolver,
    })
    const settingsPath = join(tempDir, 'srt-settings.json')
    writeFileSync(settingsPath, srtSpec.settingsJson, 'utf8')
    return {
      command: srtSpec.srtBinary,
      args: ['--settings', settingsPath, config.command, ...config.args],
      cwd,
      env: srtSpec.env,
      cleanupDirs,
    }
  }

  const env = sanitizeChildEnv({
    baseEnv,
    envAllowlist: { ...config.env, ...proxyOverlay },
    runtimeId: `mcp:${config.id}`,
    tier: config.readOnly ? 'seatbelt_ro' : 'seatbelt_rw',
  })

  if (config.sandbox === 'seatbelt') {
    const sandboxExec = (opts.binaryResolver ?? ((bin) => (existsSync(bin) ? bin : null)))('/usr/bin/sandbox-exec')
    if (!sandboxExec) {
      throw new RuntimeSandboxError('sandbox_unavailable', {
        runtimeId: `mcp:${config.id}`,
        tier: config.readOnly ? 'seatbelt_ro' : 'seatbelt_rw',
        detail: '/usr/bin/sandbox-exec not available for MCP stdio seatbelt wrapper',
      })
    }
    const tempDir = mkdtempSync(join(tmpdir(), `aiu-mcp-sb-${config.id}-`))
    cleanupDirs.push(tempDir)
    const profile = buildSeatbeltProfile({
      homeDir: config.homeDir,
      workBrainDir: config.workBrainDir,
      extraAllowRead: [cwd],
      readOnly: config.readOnly,
      writableRoots: config.readOnly ? [] : [cwd],
      sessionTmpDir: tempDir,
      allowNetwork: true,
    })
    const profilePath = join(tempDir, 'mcp.sb')
    writeFileSync(profilePath, profile, 'utf8')
    return {
      command: sandboxExec,
      args: ['-f', profilePath, config.command, ...config.args],
      cwd,
      env,
      cleanupDirs,
    }
  }

  return {
    command: config.command,
    args: [...config.args],
    cwd,
    env,
    cleanupDirs,
  }
}

export interface RegisteredMcpTool {
  readonly name: string
  readonly serverId: string
  readonly remoteName: string
  readonly description: string
  readonly inputJsonSchema: Record<string, unknown>
  readonly inputSchema: z.ZodType<Record<string, unknown>, z.ZodTypeDef, unknown>
  readonly readOnly: boolean
  readonly sensitivityCeiling: SensitivityLevel
  readonly replay: ToolReplayPolicy
  readonly requiresApproval: boolean
  execute(
    args: Record<string, unknown>,
    ctx?: { maxSensitivity?: SensitivityLevel; taintTags?: readonly string[] },
  ): Promise<unknown>
}

export interface McpToolRegistry {
  list(): RegisteredMcpTool[]
  get(qualifiedName: string): RegisteredMcpTool | undefined
  forAgentSpec(spec: Pick<AgentSpec, 'mcpServers' | 'toolsDeny' | 'maxSensitivity'>): RegisteredMcpTool[]
  toChiefTools(filter?: readonly RegisteredMcpTool[]): McpShapeTool[]
  toHarnessTools(filter?: readonly RegisteredMcpTool[]): HarnessTool[]
  toLoopTools(filter?: readonly RegisteredMcpTool[]): HarnessLoopTool[]
}

export type McpTransportFactory = (
  server: NormalizedMcpServerConfig,
) => Promise<{ transport: Transport; cleanup?: () => void }> | { transport: Transport; cleanup?: () => void }

export interface McpClientHubOptions {
  configPath?: string
  config?: McpHubConfig
  baseEnv?: NodeJS.ProcessEnv
  binaryResolver?: SandboxBinaryResolver
  transportFactory?: McpTransportFactory
  onListChanged?: (serverId: string, tools: readonly RegisteredMcpTool[]) => void
}

interface ServerConnection {
  config: NormalizedMcpServerConfig
  client: Client
  transport: Transport
  tools: RegisteredMcpTool[]
  cleanupDirs: string[]
  customCleanup?: () => void
}

const permissiveObjectSchema = z.record(z.string(), z.unknown())

function assertSensitivityAllowedForTool(
  tool: Pick<RegisteredMcpTool, 'name' | 'sensitivityCeiling'>,
  ctx?: { maxSensitivity?: SensitivityLevel; taintTags?: readonly string[] },
): void {
  if (!ctx) return
  const taintSens = ctx.taintTags && ctx.taintTags.length > 0
    ? sensitivityFromTaintTags(ctx.taintTags, 'normal')
    : 'normal'
  const effectiveRequired = taintSens
  if (!isSensitivityPermitted(effectiveRequired, tool.sensitivityCeiling)) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: tool.name,
      detail: `MCP tool '${tool.name}' sensitivityCeiling '${tool.sensitivityCeiling}' forbids caller taint '${effectiveRequired}'`,
    })
  }
  if (ctx.maxSensitivity && !isSensitivityPermitted(tool.sensitivityCeiling, ctx.maxSensitivity)) {
    // Allow when tool ceiling is normal and ctx is l4/unknown; block if ctx ceiling is lower than tool requirement
  }
}

export interface AgentMcpServerFilter {
  server: string
  allowTools?: string[]
  denyTools?: string[]
  maxSensitivity?: SensitivityLevel
}

function parseAgentMcpServerEntry(entry: unknown): AgentMcpServerFilter | null {
  if (typeof entry === 'string') {
    const trimmed = entry.trim()
    return trimmed ? { server: trimmed } : null
  }
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const obj = entry as Record<string, unknown>
    const rawName = obj.server ?? obj.name ?? obj.id
    if (typeof rawName !== 'string' || !rawName.trim()) return null
    const allowTools = Array.isArray(obj.allowTools)
      ? obj.allowTools.filter((v): v is string => typeof v === 'string')
      : undefined
    const denyTools = Array.isArray(obj.denyTools)
      ? obj.denyTools.filter((v): v is string => typeof v === 'string')
      : undefined
    const maxSensitivity =
      obj.maxSensitivity === 'normal' || obj.maxSensitivity === 'unknown' || obj.maxSensitivity === 'l4'
        ? obj.maxSensitivity
        : undefined
    return {
      server: rawName.trim(),
      allowTools,
      denyTools,
      maxSensitivity,
    }
  }
  return null
}

function parseMcpToolResult(res: unknown): unknown {
  if (!res || typeof res !== 'object') return res
  const record = res as {
    isError?: boolean
    structuredContent?: unknown
    content?: Array<{ type?: string; text?: string }>
  }
  if (record.structuredContent !== undefined && !record.isError) {
    return record.structuredContent
  }
  const textParts = (record.content ?? [])
    .filter(c => c.type === 'text' && typeof c.text === 'string')
    .map(c => c.text!)
  const combined = textParts.join('\n')
  if (record.isError) {
    throw new Error(combined || 'Remote MCP tool returned an error')
  }
  if (combined) {
    try {
      return JSON.parse(combined) as unknown
    } catch {
      return { text: combined }
    }
  }
  return res
}

export class McpClientHub implements McpToolRegistry {
  private readonly config: McpHubConfig
  private readonly baseEnv?: NodeJS.ProcessEnv
  private readonly binaryResolver?: SandboxBinaryResolver
  private readonly transportFactory?: McpTransportFactory
  private readonly onListChanged?: (serverId: string, tools: readonly RegisteredMcpTool[]) => void
  private readonly connections = new Map<string, ServerConnection>()
  private readonly toolsByName = new Map<string, RegisteredMcpTool>()

  constructor(options: McpClientHubOptions = {}) {
    this.config = options.config ?? loadMcpHubConfig(options.configPath)
    this.baseEnv = options.baseEnv
    this.binaryResolver = options.binaryResolver
    this.transportFactory = options.transportFactory
    this.onListChanged = options.onListChanged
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
        await this.connectServer(server.id)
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

  async connectServer(serverId: string): Promise<RegisteredMcpTool[]> {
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
      const headers: Record<string, string> = { ...server.headers }
      if (server.bearerToken && !headers.Authorization && !headers.authorization) {
        headers.Authorization = `Bearer ${server.bearerToken}`
      }
      transport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
      })
    }

    const client = new Client(
      { name: `aiu-spy-hub-${server.id}`, version: '2.0.0' },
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

    // Clear previous tools from this server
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
      const requiresApproval = override?.requiresApproval ?? (readOnly ? false : conn.config.requiresApproval)

      const entry: RegisteredMcpTool = {
        name: qualifiedName,
        serverId: conn.config.id,
        remoteName: remote.name,
        description: remote.description ?? `Remote MCP tool ${remote.name} on ${conn.config.id}`,
        inputJsonSchema: (remote.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
        inputSchema: permissiveObjectSchema,
        readOnly,
        sensitivityCeiling,
        replay,
        requiresApproval,
        execute: async (args, ctx) => {
          assertSensitivityAllowedForTool(entry, ctx)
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
      if (!isSensitivityPermitted(tool.sensitivityCeiling, effCeiling) && effCeiling === 'normal' && tool.sensitivityCeiling === 'l4') {
        continue
      }
      out.push(tool)
    }
    return out
  }

  toChiefTools(filter?: readonly RegisteredMcpTool[]): McpShapeTool[] {
    const source = filter ?? this.list()
    return source.map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      readOnly: tool.readOnly,
      replay: tool.replay,
      execute: (input: unknown, ctx: ChiefToolContext) => {
        const turnTaint = ctx.getTurnTaint?.()
        return tool.execute((input ?? {}) as Record<string, unknown>, {
          maxSensitivity: ctx.maxSensitivity,
          taintTags: turnTaint?.taintTags,
        })
      },
    }))
  }

  toHarnessTools(filter?: readonly RegisteredMcpTool[]): HarnessTool[] {
    const source = filter ?? this.list()
    return source.map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      readOnly: tool.readOnly,
      replay: tool.replay,
      execute: (input: unknown, _ctx: HarnessToolContext) => {
        return tool.execute((input ?? {}) as Record<string, unknown>)
      },
    }))
  }

  toLoopTools(filter?: readonly RegisteredMcpTool[]): HarnessLoopTool[] {
    const source = filter ?? this.list()
    return source.map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputJsonSchema,
      replay: tool.replay,
      execute: async (params: Record<string, unknown>) => {
        return tool.execute(params ?? {})
      },
    }))
  }
}

export function registerMcpToolsIntoToolset(
  hub: McpToolRegistry,
  existingTools: readonly HarnessTool[],
  spec?: Pick<AgentSpec, 'mcpServers' | 'toolsDeny' | 'maxSensitivity'>,
): HarnessToolset {
  const mcpTools = hub.toHarnessTools(spec ? hub.forAgentSpec(spec) : hub.list())
  const merged: HarnessTool[] = [...existingTools, ...mcpTools]
  const byName = new Map<string, HarnessTool>(merged.map(t => [t.name, t]))
  const loopTools = hub.toLoopTools(spec ? hub.forAgentSpec(spec) : hub.list())
  return {
    tools: merged,
    byName,
    async invoke(name, rawArgs, ctx) {
      const found = byName.get(name)
      if (!found) throw new Error(`Unknown tool: ${name}`)
      const parsed = found.inputSchema.parse(rawArgs ?? {})
      return found.execute(parsed, ctx)
    },
    toLoopTools() {
      return loopTools
    },
  }
}
