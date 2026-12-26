import type { McpServer } from '@agentclientprotocol/sdk'
import { randomBytes } from 'node:crypto'
import type { SensitivityLevel } from '../../tools/registry.ts'
import { createSanitizedMcpEnv, MCP_SERVER_NAME } from './env.ts'

export interface AcpMcpMountOptions {
  sensitiveEnvPrefixes?: readonly string[]
  serverName?: string
  url: string
  token?: string
  maxSensitivity?: SensitivityLevel
  baseEnv?: NodeJS.ProcessEnv
}

export interface AcpMcpMountConfig {
  serverName: string
  token: string
  maxSensitivity: SensitivityLevel
  /** Passed to the agent in `session/new`; never on argv. */
  mcpServers: McpServer[]
  env: Record<string, string>
}

/**
 * Mounts SupaMec's core MCP server into an ACP agent session with a session-scoped token and a
 * sanitized environment without host secrets.
 */
export function createAcpMcpMountConfig(options: AcpMcpMountOptions): AcpMcpMountConfig {
  const serverName = options.serverName?.trim() || MCP_SERVER_NAME
  const token = options.token?.trim() || randomBytes(24).toString('hex')
  const maxSensitivity: SensitivityLevel = options.maxSensitivity ?? 'normal'
  const sanitizedEnv = createSanitizedMcpEnv({ baseEnv: options.baseEnv, sensitiveEnvPrefixes: options.sensitiveEnvPrefixes })
  return {
    serverName,
    token,
    maxSensitivity,
    mcpServers: [{ type: 'http', name: serverName, url: options.url, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] }],
    env: { ...sanitizedEnv, MEC_MCP_SESSION_TOKEN: token },
  }
}
