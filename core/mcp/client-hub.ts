import { lookup as dnsLookupCallback } from 'node:dns'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { ToolListChangedNotificationSchema, type Tool as McpRemoteTool } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import type { ChiefToolContext, McpShapeTool } from '../chief/tools.ts'
import type { HarnessLoopTool } from '../harness/agent-loop.ts'
import {
  isSensitivityPermitted,
  sensitivityFromTaintTags,
  type AgentSpec,
  type ToolReplayPolicy,
} from '../harness/schema.ts'
import type { HarnessTool, HarnessToolContext, HarnessToolset } from '../harness/tools.ts'
import type { PolicyGatePort } from '../ports.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import {
  buildSeatbeltProfile,
  buildSrtSandboxSpec,
  sanitizeChildEnv,
  type SandboxBinaryResolver,
} from '../runtime/sandbox.ts'
import type { SecretVault } from '../security/vault.ts'
import {
  ToolPolicyBlockedError,
  type RegisteredTool,
  type SensitivityLevel,
  type ToolExecutionContext,
} from '../tools/registry.ts'

export const DEFAULT_MCP_HUB_CONFIG_PATH = join(homedir(), '.supamec', 'v2', 'mcp.json')

const sensitivitySchema = z.enum(['normal', 'unknown', 'l4'])
const replaySchema = z.enum(['safe', 'unsafe'])
const sandboxModeSchema = z.enum(['none', 'seatbelt', 'srt'])

export const mcpStdioServerConfigSchema = z.object({
  transport: z.literal('stdio').optional(),
  command: z.string().trim().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().trim().min(1).optional(),
  env: z.record(z.string(), z.string()).default({}),
  envSecretRefs: z.record(z.string(), z.string()).optional(),
  proxyEnv: z.record(z.string(), z.string()).optional(),
  sandbox: sandboxModeSchema.default('seatbelt'),
  readOnly: z.boolean().default(true),
  allowNetwork: z.boolean().default(false),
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

export const mcpOAuthConfigSchema = z.object({
  tokenUrl: z.string().url(),
  clientId: z.string().trim().min(1),
  clientSecretRef: z.string().trim().min(1).optional(),
  scopes: z.array(z.string().trim().min(1)).default([]),
}).strict()

export type McpOAuthConfig = z.infer<typeof mcpOAuthConfigSchema>

export const mcpHttpServerConfigSchema = z.object({
  transport: z.literal('streamable-http').optional(),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).default({}),
  bearerToken: z.string().min(1).optional(),
  vaultSecretRef: z.string().trim().min(1).optional(),
  oauth: mcpOAuthConfigSchema.optional(),
  allowLoopback: z.boolean().default(false),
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
  envSecretRefs?: Record<string, string>
  proxyEnv?: Record<string, string>
  sandbox: 'none' | 'seatbelt' | 'srt'
  readOnly: boolean
  allowNetwork?: boolean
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
  vaultSecretRef?: string
  oauth?: McpOAuthConfig
  allowLoopback?: boolean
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
      ...(parsed.vaultSecretRef ? { vaultSecretRef: parsed.vaultSecretRef } : {}),
      ...(parsed.oauth ? { oauth: parsed.oauth } : {}),
      allowLoopback: parsed.allowLoopback,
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
    ...(parsed.envSecretRefs ? { envSecretRefs: parsed.envSecretRefs } : {}),
    ...(parsed.proxyEnv ? { proxyEnv: parsed.proxyEnv } : {}),
    sandbox: parsed.sandbox,
    readOnly: parsed.readOnly,
    allowNetwork: parsed.allowNetwork,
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
    vault?: SecretVault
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

  const resolvedEnvSecrets: Record<string, string> = {}
  if (config.envSecretRefs && opts.vault) {
    for (const [envKey, vaultKey] of Object.entries(config.envSecretRefs)) {
      const secret = opts.vault.getSecret(vaultKey)
      if (secret !== null) resolvedEnvSecrets[envKey] = secret
    }
  }

  const cleanupDirs: string[] = []

  if (config.sandbox === 'srt') {
    const tempDir = mkdtempSync(join(tmpdir(), `smc-mcp-srt-${config.id}-`))
    cleanupDirs.push(tempDir)
    const srtSpec = buildSrtSandboxSpec({
      cwd,
      homeDir: config.homeDir,
      workBrainDir: config.workBrainDir,
      allowWrite: !config.readOnly,
      ...(config.allowNetwork ? {} : { extraDeniedDomains: ['*'] }),
      sandboxTier: 'srt',
      sessionTmpDir: tempDir,
      runtimeId: `mcp:${config.id}`,
      envAllowlist: { ...config.env, ...resolvedEnvSecrets, ...proxyOverlay },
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
    envAllowlist: { ...config.env, ...resolvedEnvSecrets, ...proxyOverlay },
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
    const tempDir = mkdtempSync(join(tmpdir(), `smc-mcp-sb-${config.id}-`))
    cleanupDirs.push(tempDir)
    const profile = buildSeatbeltProfile({
      homeDir: config.homeDir,
      workBrainDir: config.workBrainDir,
      extraAllowRead: [cwd],
      readOnly: config.readOnly,
      writableRoots: config.readOnly ? [] : [cwd],
      sessionTmpDir: tempDir,
      allowNetwork: config.allowNetwork ?? false,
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

export interface McpToolExecuteContext {
  maxSensitivity?: SensitivityLevel
  taintTags?: readonly string[]
  policyGate?: PolicyGatePort
  owner?: string
  approved?: boolean
  enforceApproval?: boolean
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
    ctx?: McpToolExecuteContext,
  ): Promise<unknown>
}

export interface McpToolLoopOptions {
  maxSensitivity?: SensitivityLevel
  taintTags?: readonly string[]
  getContext?: () => McpToolExecuteContext
  policyGate?: PolicyGatePort
  owner?: string
  approved?: boolean
  enforceApproval?: boolean
  codemodeThreshold?: number
}

export interface McpToolRegistry {
  list(): RegisteredMcpTool[]
  get(qualifiedName: string): RegisteredMcpTool | undefined
  forAgentSpec(spec: Pick<AgentSpec, 'mcpServers' | 'toolsDeny' | 'maxSensitivity'>): RegisteredMcpTool[]
  toChiefTools(filter?: readonly RegisteredMcpTool[]): McpShapeTool[]
  toHarnessTools(filter?: readonly RegisteredMcpTool[]): HarnessTool[]
  toLoopTools(filter?: readonly RegisteredMcpTool[], opts?: McpToolLoopOptions): HarnessLoopTool[]
  toRegisteredTools?(filter?: readonly RegisteredMcpTool[]): RegisteredTool[]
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
  vault?: SecretVault
  oauthTokenProvider?: (server: NormalizedMcpHttpServerConfig, clientSecret: string | null) => Promise<string>
  dnsResolver?: (hostname: string) => Promise<string[]>
  allowLoopbackHttp?: boolean
  codemodeThreshold?: number
  reconnect?: {
    enabled?: boolean
    maxAttempts?: number
    baseDelayMs?: number
    maxDelayMs?: number
  }
}

interface ServerConnection {
  config: NormalizedMcpServerConfig
  client: Client
  transport: Transport
  tools: RegisteredMcpTool[]
  cleanupDirs: string[]
  customCleanup?: () => void
}

function isPrivateMcpIp(rawIp: string): boolean {
  const clean = rawIp.replace(/^\[|\]$/g, '').split('%')[0]?.toLowerCase() ?? ''
  if (!clean) return true
  if (clean === '::1' || clean === '::' || clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80')) {
    return true
  }
  const v4 = clean.startsWith('::ffff:') ? clean.slice(7) : clean
  const parts = v4.split('.')
  if (parts.length === 4 && parts.every(p => /^\d{1,3}$/.test(p))) {
    const [b0, b1] = parts.map(Number)
    if (b0 === undefined || b1 === undefined) return true
    if (b0 === 0 || b0 === 10 || b0 === 127) return true
    if (b0 === 100 && b1 >= 64 && b1 <= 127) return true
    if (b0 === 169 && b1 === 254) return true
    if (b0 === 172 && b1 >= 16 && b1 <= 31) return true
    if (b0 === 192 && b1 === 168) return true
    if (b0 >= 224) return true
  }
  return false
}

async function defaultMcpDnsResolver(hostname: string): Promise<string[]> {
  return new Promise((resolvePromise, reject) => {
    dnsLookupCallback(hostname, { all: true }, (err, records) => {
      if (err) return reject(err)
      resolvePromise(records.map(r => r.address))
    })
  })
}

export async function assertSafeMcpHttpUrl(
  rawUrl: string,
  opts: { allowLoopback?: boolean; dnsResolver?: (hostname: string) => Promise<string[]> } = {},
): Promise<URL> {
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'mcp-http',
      detail: `Unsupported MCP HTTP protocol '${parsed.protocol}'`,
    })
  }
  if (parsed.username || parsed.password) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'mcp-http',
      detail: 'MCP HTTP URL must not contain embedded credentials',
    })
  }
  const host = parsed.hostname.toLowerCase()
  if (!opts.allowLoopback) {
    if (host === 'localhost' || host === 'localhost.localdomain' || host.endsWith('.local') || host.endsWith('.internal')) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId: 'mcp-http',
        detail: `SSRF guard blocked private/local MCP HTTP host '${host}'`,
      })
    }
    if (isIP(host) !== 0 && isPrivateMcpIp(host)) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId: 'mcp-http',
        detail: `SSRF guard blocked private IP MCP HTTP host '${host}'`,
      })
    }
    if (isIP(host) === 0) {
      const resolver = opts.dnsResolver ?? defaultMcpDnsResolver
      try {
        const ips = await resolver(host)
        if (ips.length === 0 || ips.some(ip => isPrivateMcpIp(ip))) {
          throw new RuntimeSandboxError('policy_violation', {
            runtimeId: 'mcp-http',
            detail: `SSRF guard blocked MCP HTTP host '${host}' resolving to private IP`,
          })
        }
      } catch (err) {
        if (err instanceof RuntimeSandboxError) throw err
        throw new RuntimeSandboxError('policy_violation', {
          runtimeId: 'mcp-http',
          detail: `SSRF guard DNS check failed for MCP HTTP host '${host}'`,
        })
      }
    }
  }
  return parsed
}

function jsonSchemaNodeToZod(node: unknown): z.ZodTypeAny {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return z.unknown()
  }
  const schema = node as Record<string, unknown>
  const desc = typeof schema.description === 'string' ? schema.description : undefined
  const withDesc = <T extends z.ZodTypeAny>(s: T): T => (desc ? s.describe(desc) : s)

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const vals = schema.enum
    if (vals.every((v): v is string => typeof v === 'string')) {
      return withDesc(z.enum(vals as [string, ...string[]]))
    }
    const literals = vals.map(v => z.literal(v as string | number | boolean | null))
    if (literals.length === 1) return withDesc(literals[0]!)
    return withDesc(z.union(literals as unknown as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]))
  }

  const unions = (Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null)
  if (unions && unions.length > 0) {
    const members = unions.map(jsonSchemaNodeToZod)
    if (members.length === 1) return withDesc(members[0]!)
    return withDesc(z.union(members as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]))
  }

  const typeVal = Array.isArray(schema.type)
    ? schema.type.find(t => t !== 'null') ?? schema.type[0]
    : schema.type

  if (typeVal === 'string') {
    let s = z.string()
    if (typeof schema.minLength === 'number') s = s.min(schema.minLength)
    if (typeof schema.maxLength === 'number') s = s.max(schema.maxLength)
    return withDesc(s)
  }
  if (typeVal === 'integer') {
    let n = z.number().int()
    if (typeof schema.minimum === 'number') n = n.min(schema.minimum)
    if (typeof schema.maximum === 'number') n = n.max(schema.maximum)
    return withDesc(n)
  }
  if (typeVal === 'number') {
    let n = z.number()
    if (typeof schema.minimum === 'number') n = n.min(schema.minimum)
    if (typeof schema.maximum === 'number') n = n.max(schema.maximum)
    return withDesc(n)
  }
  if (typeVal === 'boolean') {
    return withDesc(z.boolean())
  }
  if (typeVal === 'array') {
    return withDesc(z.array(jsonSchemaNodeToZod(schema.items)))
  }
  if (typeVal === 'object' || (schema.properties && typeof schema.properties === 'object')) {
    const props = (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties))
      ? (schema.properties as Record<string, unknown>)
      : {}
    const requiredSet = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === 'string') : [])
    const shape: Record<string, z.ZodTypeAny> = {}
    for (const [key, propSchema] of Object.entries(props)) {
      const child = jsonSchemaNodeToZod(propSchema)
      shape[key] = requiredSet.has(key) ? child : child.optional()
    }
    const baseObj = z.object(shape)
    return withDesc(schema.additionalProperties === false ? baseObj.strict() : baseObj.passthrough())
  }

  return withDesc(z.unknown())
}

export function jsonSchemaToZod(
  schema: Record<string, unknown> | undefined,
): z.ZodType<Record<string, unknown>, z.ZodTypeDef, unknown> {
  if (!schema || typeof schema !== 'object') {
    return z.record(z.string(), z.unknown())
  }
  if (schema.type === 'object' || schema.properties) {
    return jsonSchemaNodeToZod(schema) as z.ZodType<Record<string, unknown>, z.ZodTypeDef, unknown>
  }
  return z.record(z.string(), z.unknown())
}

function assertSensitivityAllowedForTool(
  tool: Pick<RegisteredMcpTool, 'name' | 'sensitivityCeiling'>,
  ctx?: McpToolExecuteContext,
): void {
  if (!ctx) return
  const taintSens = ctx.taintTags && ctx.taintTags.length > 0
    ? sensitivityFromTaintTags(ctx.taintTags, 'normal')
    : 'normal'
  if (!isSensitivityPermitted(taintSens, tool.sensitivityCeiling)) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: tool.name,
      detail: `MCP tool '${tool.name}' sensitivityCeiling '${tool.sensitivityCeiling}' forbids caller taint '${taintSens}'`,
    })
  }
  if (ctx.maxSensitivity && !isSensitivityPermitted(tool.sensitivityCeiling, ctx.maxSensitivity)) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: tool.name,
      detail: `MCP tool '${tool.name}' sensitivityCeiling '${tool.sensitivityCeiling}' exceeds caller maxSensitivity '${ctx.maxSensitivity}'`,
    })
  }
}

function assertApprovalForTool(
  tool: Pick<RegisteredMcpTool, 'name' | 'serverId' | 'readOnly' | 'requiresApproval'>,
  args: Record<string, unknown>,
  ctx?: McpToolExecuteContext,
): void {
  if (!ctx) return
  if (ctx.policyGate) {
    const verdict = ctx.policyGate.evaluateToolCall({
      owner: ctx.owner ?? 'owner',
      tool: tool.name,
      args,
      toolKind: tool.readOnly ? 'read' : 'write',
      connector: tool.serverId,
      taintTags: ctx.taintTags,
    })
    if (verdict.decision !== 'always_allow') {
      const code = verdict.decision === 'require_approval' ? 'policy_approval_required' : 'policy_denied'
      throw new ToolPolicyBlockedError(code, tool.name, verdict.reason)
    }
    return
  }
  if (tool.requiresApproval && (ctx.enforceApproval || ctx.approved === false) && ctx.approved !== true) {
    throw new ToolPolicyBlockedError(
      'policy_approval_required',
      tool.name,
      `MCP tool '${tool.name}' requires explicit approval before execution`,
    )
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
  private readonly vault?: SecretVault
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
  private closed = false

  constructor(options: McpClientHubOptions = {}) {
    this.config = options.config ?? loadMcpHubConfig(options.configPath)
    this.baseEnv = options.baseEnv
    this.binaryResolver = options.binaryResolver
    this.transportFactory = options.transportFactory
    this.onListChanged = options.onListChanged
    this.vault = options.vault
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
      { name: `supamec-hub-${server.id}`, version: '2.0.0' },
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
    const source = filter ?? this.list()
    return source.map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      readOnly: tool.readOnly,
      replay: tool.replay,
      execute: (input: unknown, ctx: ChiefToolContext) => {
        const turnTaint = ctx?.getTurnTaint?.()
        const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as {
          policyGate?: PolicyGatePort
          owner?: string
          approved?: boolean
        }
        return tool.execute((input ?? {}) as Record<string, unknown>, {
          maxSensitivity: ctx?.maxSensitivity,
          taintTags: turnTaint?.taintTags,
          policyGate: rec.policyGate,
          owner: rec.owner,
          approved: rec.approved,
          enforceApproval: tool.requiresApproval,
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
      execute: (input: unknown, ctx: HarnessToolContext) => {
        const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as {
          maxSensitivity?: SensitivityLevel
          taintTags?: readonly string[]
          policyGate?: PolicyGatePort
          owner?: string
          approved?: boolean
        }
        return tool.execute((input ?? {}) as Record<string, unknown>, {
          maxSensitivity: rec.maxSensitivity,
          taintTags: rec.taintTags,
          policyGate: rec.policyGate,
          owner: rec.owner,
          approved: rec.approved,
          enforceApproval: tool.requiresApproval,
        })
      },
    }))
  }

  toRegisteredTools(filter?: readonly RegisteredMcpTool[]): RegisteredTool[] {
    const source = filter ?? this.list()
    return source.map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      readOnly: tool.readOnly,
      replay: tool.replay,
      toolKind: tool.readOnly ? 'read' : 'write',
      connector: tool.serverId,
      source: 'mcp',
      execute: (input: unknown, ctx: ToolExecutionContext) => {
        return tool.execute((input ?? {}) as Record<string, unknown>, {
          maxSensitivity: ctx.maxSensitivity,
          taintTags: ctx.taintTags,
          policyGate: ctx.policyGate,
          owner: ctx.owner,
          enforceApproval: tool.requiresApproval,
        })
      },
    }))
  }

  toCodemodeLoopTools(
    source: readonly RegisteredMcpTool[],
    opts: McpToolLoopOptions = {},
  ): HarnessLoopTool[] {
    const byName = new Map(source.map(t => [t.name, t]))
    const resolveExecCtx = (): McpToolExecuteContext => {
      const dynamic = opts.getContext?.()
      return {
        maxSensitivity: dynamic?.maxSensitivity ?? opts.maxSensitivity,
        taintTags: dynamic?.taintTags ?? opts.taintTags,
        policyGate: dynamic?.policyGate ?? opts.policyGate,
        owner: dynamic?.owner ?? opts.owner,
        approved: dynamic?.approved ?? opts.approved,
        enforceApproval: opts.enforceApproval ?? true,
      }
    }

    const discoverTool: HarnessLoopTool = {
      name: 'mcp_discover',
      description: `Discover available remote MCP tools (${source.length} registered) by keyword or serverId before calling mcp_call.`,
      replay: 'safe',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional substring filter over tool name/description' },
          serverId: { type: 'string', description: 'Optional MCP serverId filter' },
        },
      },
      execute: async (params) => {
        const q = typeof params?.query === 'string' ? params.query.trim().toLowerCase() : ''
        const sid = typeof params?.serverId === 'string' ? params.serverId.trim() : ''
        const matches = source
          .filter(t => (!sid || t.serverId === sid) && (!q || t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)))
          .map(t => ({
            name: t.name,
            serverId: t.serverId,
            description: t.description,
            readOnly: t.readOnly,
            requiresApproval: t.requiresApproval,
            sensitivityCeiling: t.sensitivityCeiling,
            inputSchema: t.inputJsonSchema,
          }))
        return { count: matches.length, tools: matches }
      },
    }

    const callTool: HarnessLoopTool = {
      name: 'mcp_call',
      description: 'Invoke a discovered MCP tool by qualified name (e.g. mcp.<server>.<tool>) with validated arguments.',
      replay: 'unsafe',
      parameters: {
        type: 'object',
        properties: {
          tool: { type: 'string', description: 'Qualified MCP tool name' },
          arguments: { type: 'object', description: 'Arguments matching the tool inputSchema' },
        },
        required: ['tool'],
      },
      execute: async (params) => {
        const name = typeof params?.tool === 'string' ? params.tool.trim() : ''
        const target = byName.get(name)
        if (!target) {
          throw new Error(`Unknown MCP tool in codemode: ${name}`)
        }
        const args = (params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments))
          ? (params.arguments as Record<string, unknown>)
          : {}
        const parsed = target.inputSchema.parse(args)
        const execCtx = resolveExecCtx()
        return target.execute(parsed, {
          ...execCtx,
          enforceApproval: execCtx.enforceApproval ?? target.requiresApproval,
        })
      },
    }

    return [discoverTool, callTool]
  }

  toLoopTools(filter?: readonly RegisteredMcpTool[], opts?: McpToolLoopOptions): HarnessLoopTool[] {
    const source = filter ?? this.list()
    const threshold = opts?.codemodeThreshold ?? this.defaultCodemodeThreshold
    if (threshold !== undefined && threshold >= 0 && source.length > threshold) {
      return this.toCodemodeLoopTools(source, opts)
    }
    return source.map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputJsonSchema,
      replay: tool.replay,
      execute: async (params: Record<string, unknown>) => {
        const dynamic = opts?.getContext?.()
        return tool.execute(params ?? {}, {
          maxSensitivity: dynamic?.maxSensitivity ?? opts?.maxSensitivity,
          taintTags: dynamic?.taintTags ?? opts?.taintTags,
          policyGate: dynamic?.policyGate ?? opts?.policyGate,
          owner: dynamic?.owner ?? opts?.owner,
          approved: dynamic?.approved ?? opts?.approved,
          enforceApproval: opts?.enforceApproval ?? tool.requiresApproval,
        })
      },
    }))
  }
}

export function registerMcpToolsIntoToolset(
  hub: McpToolRegistry,
  existingTools: readonly HarnessTool[],
  spec?: Pick<AgentSpec, 'mcpServers' | 'toolsDeny' | 'maxSensitivity'>,
): HarnessToolset {
  const selected = spec ? hub.forAgentSpec(spec) : hub.list()
  const mcpTools = hub.toHarnessTools(selected)
  const merged: HarnessTool[] = [...existingTools, ...mcpTools]
  const byName = new Map<string, HarnessTool>(merged.map(t => [t.name, t]))
  return {
    tools: merged,
    byName,
    async invoke(name, rawArgs, ctx) {
      const found = byName.get(name)
      if (!found) throw new Error(`Unknown tool: ${name}`)
      const parsed = found.inputSchema.parse(rawArgs ?? {})
      return found.execute(parsed, ctx)
    },
    toLoopTools(ctx) {
      const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as {
        maxSensitivity?: SensitivityLevel
        taintTags?: readonly string[]
        policyGate?: PolicyGatePort
        owner?: string
      }
      return hub.toLoopTools(selected, {
        maxSensitivity: rec.maxSensitivity ?? spec?.maxSensitivity,
        taintTags: rec.taintTags,
        policyGate: rec.policyGate,
        owner: rec.owner,
      })
    },
  }
}
