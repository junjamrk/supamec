import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import type { ToolReplayPolicy } from '../../harness/schema.ts'
import { resolveMecPaths } from '../../storage/paths.ts'
import type { SensitivityLevel } from '../../tools/registry.ts'

export const DEFAULT_MCP_HUB_CONFIG_PATH = resolveMecPaths().mcpConfigPath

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
  allowedDomains: z.array(z.string().trim().min(1)).optional(),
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
  allowedDomains?: string[]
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

export function sanitizeServerId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]+/g, '_')
  if (!cleaned) throw new Error(`Invalid MCP server id: '${raw}'`)
  return cleaned
}

export function normalizeServerEntry(id: string, raw: unknown): NormalizedMcpServerConfig {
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
    ...(parsed.allowedDomains ? { allowedDomains: parsed.allowedDomains } : {}),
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

export function resolveMcpConfigPath(configPath: string = DEFAULT_MCP_HUB_CONFIG_PATH): string {
  return configPath.startsWith('~/') ? join(homedir(), configPath.slice(2)) : resolve(configPath)
}

export function loadMcpHubConfig(configPath: string = DEFAULT_MCP_HUB_CONFIG_PATH): McpHubConfig {
  const resolved = resolveMcpConfigPath(configPath)
  if (!existsSync(resolved)) {
    return { servers: {} }
  }
  const content = readFileSync(resolved, 'utf8')
  if (!content.trim()) {
    return { servers: {} }
  }
  return parseMcpHubConfig(JSON.parse(content) as unknown)
}

export const SECRET_ENV_PERSIST_RE = /(?:SECRET|TOKEN|KEY|PASSWORD|COOKIE|CREDENTIAL|AUTH)/i

function toPersistableServerEntry(server: NormalizedMcpServerConfig): Record<string, unknown> {
  if (server.transport === 'streamable-http') {
    const { id: _id, bearerToken: _secret, ...rest } = server
    const cleanHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(rest.headers)) {
      if (!/authorization/i.test(k) && !SECRET_ENV_PERSIST_RE.test(k)) {
        cleanHeaders[k] = v
      }
    }
    return {
      ...rest,
      headers: cleanHeaders,
    }
  }
  const { id: _id, ...rest } = server
  const cleanEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(rest.env)) {
    if (!SECRET_ENV_PERSIST_RE.test(k)) {
      cleanEnv[k] = v
    }
  }
  return {
    ...rest,
    env: cleanEnv,
  }
}

export function writeMcpHubConfigAtomic(
  configPath: string,
  config: McpHubConfig,
  opts: { excludeServerIds?: ReadonlySet<string> } = {},
): void {
  const abs = resolveMcpConfigPath(configPath)
  const dir = dirname(abs)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {
    // best-effort directory permission hardening
  }
  const mcpServers: Record<string, Record<string, unknown>> = {}
  for (const [id, entry] of Object.entries(config.servers).sort(([a], [b]) => a.localeCompare(b))) {
    if (opts.excludeServerIds?.has(id)) continue
    mcpServers[id] = toPersistableServerEntry(entry)
  }
  const json = `${JSON.stringify({ mcpServers }, null, 2)}\n`
  const tmpPath = join(dir, `.tmp-mcp-${process.pid}-${randomBytes(8).toString('hex')}`)
  writeFileSync(tmpPath, json, { mode: 0o600 })
  try {
    chmodSync(tmpPath, 0o600)
  } catch {
    // best-effort permission hardening
  }
  renameSync(tmpPath, abs)
  try {
    chmodSync(abs, 0o600)
  } catch {
    // best-effort permission hardening
  }
}
