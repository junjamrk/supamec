import type { McpServer } from '@agentclientprotocol/sdk'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { createSanitizedMcpEnv, MCP_SERVER_NAME } from './env.ts'

export interface AcpMcpMountOptions {
  sensitiveEnvPrefixes?: readonly string[]
  transport?: 'streamable-http' | 'stdio'
  serverName?: string
  url?: string
  token?: string
  dbPath?: string
  owner?: string
  brainsDir?: string
  configPath?: string
  maxSensitivity?: 'normal' | 'unknown'
  extendedTools?: boolean
  stdioEntrypoint?: string
  baseEnv?: NodeJS.ProcessEnv
}

export interface AcpMcpMountConfig {
  transport: 'streamable-http' | 'stdio'
  serverName: string
  token: string
  maxSensitivity: 'normal' | 'unknown'
  /** Passed to the agent in `session/new`; never on argv. */
  mcpServers: McpServer[]
  env: Record<string, string>
}

/**
 * Mounts SupaMec's core MCP server into an ACP agent session with a session-scoped token and a
 * sanitized environment (never `l4` sensitivity or host secrets).
 */
export function createAcpMcpMountConfig(options: AcpMcpMountOptions): AcpMcpMountConfig {
  const serverName = options.serverName?.trim() || MCP_SERVER_NAME
  const token = options.token?.trim() || randomBytes(24).toString('hex')
  const maxSensitivity: 'normal' | 'unknown' = options.maxSensitivity === 'unknown' ? 'unknown' : 'normal'
  const transport = options.transport ?? (options.url ? 'streamable-http' : 'stdio')
  const sanitizedEnv = createSanitizedMcpEnv({ baseEnv: options.baseEnv, sensitiveEnvPrefixes: options.sensitiveEnvPrefixes })

  if (transport === 'streamable-http') {
    if (!options.url) throw new Error('createAcpMcpMountConfig requires url when transport is streamable-http')
    return {
      transport,
      serverName,
      token,
      maxSensitivity,
      mcpServers: [{ type: 'http', name: serverName, url: options.url, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] }],
      env: { ...sanitizedEnv, MEC_MCP_SESSION_TOKEN: token },
    }
  }

  const stdioArgs: string[] = [
    options.stdioEntrypoint ?? join(process.cwd(), 'core', 'mcp', 'stdio.ts'),
    '--sensitivity',
    maxSensitivity,
    ...(options.dbPath ? ['--db', options.dbPath] : []),
    ...(options.owner ? ['--owner', options.owner] : []),
    ...(options.brainsDir ? ['--brains-dir', options.brainsDir] : []),
    ...(options.configPath ? ['--config', options.configPath] : []),
    ...(options.extendedTools ? ['--extended'] : []),
  ]
  return {
    transport,
    serverName,
    token,
    maxSensitivity,
    mcpServers: [{
      name: serverName,
      command: process.execPath,
      args: stdioArgs,
      env: Object.entries(sanitizedEnv).map(([name, value]) => ({ name, value })),
    }],
    env: sanitizedEnv,
  }
}
