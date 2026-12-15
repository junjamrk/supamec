import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { createSanitizedMcpEnv, MCP_SERVER_NAME } from './env.ts'

export type ExternalCliTarget = 'codex' | 'claude' | 'cursor' | 'acp'

export interface ExternalCliMcpMountOptions {
  sensitiveEnvPrefixes?: readonly string[]
  targetCli: ExternalCliTarget
  transport?: 'streamable-http' | 'stdio'
  serverName?: string
  url?: string
  token?: string
  dbPath?: string
  owner?: string
  brainsDir?: string
  configPath?: string
  mcpConfigPath?: string
  maxSensitivity?: 'normal' | 'unknown'
  extendedTools?: boolean
  stdioEntrypoint?: string
  baseEnv?: NodeJS.ProcessEnv
}

export interface ExternalCliMcpMountConfig {
  cli: ExternalCliTarget
  transport: 'streamable-http' | 'stdio'
  serverName: string
  token: string
  maxSensitivity: 'normal' | 'unknown'
  cliArgs: string[]
  mcpConfigJson?: string
  acpMcpServers?: Array<Record<string, unknown>>
  env: Record<string, string>
}

/**
 * Generates auto-mount MCP configuration for external CLI adapters (`codex`, `claude`, `cursor`, `acp`)
 * with a session-scoped token and sanitized environment (never passing `l4` sensitivity, host secrets,
 * or raw Bearer tokens in CLI `argv`).
 */
export function createExternalCliMcpMountConfig(
  options: ExternalCliMcpMountOptions,
): ExternalCliMcpMountConfig {
  const serverName = options.serverName?.trim() || MCP_SERVER_NAME
  const token = options.token?.trim() || randomBytes(24).toString('hex')
  const maxSensitivity: 'normal' | 'unknown' = options.maxSensitivity === 'unknown' ? 'unknown' : 'normal'
  const transport = options.transport ?? (options.url ? 'streamable-http' : 'stdio')

  if (transport === 'streamable-http' && !options.url) {
    throw new Error('createExternalCliMcpMountConfig requires url when transport is streamable-http')
  }

  const sanitizedEnv = createSanitizedMcpEnv({ baseEnv: options.baseEnv, sensitiveEnvPrefixes: options.sensitiveEnvPrefixes })
  const tokenEnvVar = 'MEC_MCP_SESSION_TOKEN'

  if (transport === 'streamable-http') {
    const url = options.url!
    if (options.targetCli === 'codex') {
      return {
        cli: 'codex',
        transport,
        serverName,
        token,
        maxSensitivity,
        cliArgs: [
          '-c',
          `mcp_servers.${serverName}.url=${JSON.stringify(url)}`,
          '-c',
          `mcp_servers.${serverName}.bearer_token_env_var=${JSON.stringify(tokenEnvVar)}`,
        ],
        env: { ...sanitizedEnv, [tokenEnvVar]: token },
      }
    }
    if (options.targetCli === 'claude') {
      const mcpConfigJson = JSON.stringify({
        mcpServers: {
          [serverName]: {
            type: 'http',
            url,
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
        },
      })
      return {
        cli: 'claude',
        transport,
        serverName,
        token,
        maxSensitivity,
        // Never place Bearer tokens directly into CLI argv; pass via 0600 config file path + env var.
        cliArgs: options.mcpConfigPath ? ['--mcp-config', options.mcpConfigPath] : [],
        mcpConfigJson,
        env: { ...sanitizedEnv, [tokenEnvVar]: token },
      }
    }
    if (options.targetCli === 'cursor') {
      const mcpConfigJson = JSON.stringify({
        mcpServers: {
          [serverName]: {
            url,
            headers: {
              Authorization: `Bearer \${env:${tokenEnvVar}}`,
            },
          },
        },
      })
      return {
        cli: 'cursor',
        transport,
        serverName,
        token,
        maxSensitivity,
        cliArgs: [],
        mcpConfigJson,
        env: { ...sanitizedEnv, [tokenEnvVar]: token },
      }
    }
    return {
      cli: 'acp',
      transport,
      serverName,
      token,
      maxSensitivity,
      cliArgs: [],
      acpMcpServers: [
        {
          name: serverName,
          type: 'http',
          url,
          headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
        },
      ],
      env: { ...sanitizedEnv, [tokenEnvVar]: token },
    }
  }

  const stdioEntrypoint = options.stdioEntrypoint ?? join(process.cwd(), 'core', 'mcp', 'stdio.ts')
  const stdioArgs: string[] = [
    stdioEntrypoint,
    '--sensitivity',
    maxSensitivity,
    ...(options.dbPath ? ['--db', options.dbPath] : []),
    ...(options.owner ? ['--owner', options.owner] : []),
    ...(options.brainsDir ? ['--brains-dir', options.brainsDir] : []),
    ...(options.configPath ? ['--config', options.configPath] : []),
    ...(options.extendedTools ? ['--extended'] : []),
  ]

  if (options.targetCli === 'codex') {
    return {
      cli: 'codex',
      transport: 'stdio',
      serverName,
      token,
      maxSensitivity,
      cliArgs: [
        '-c',
        `mcp_servers.${serverName}.command=${JSON.stringify(process.execPath)}`,
        '-c',
        `mcp_servers.${serverName}.args=${JSON.stringify(stdioArgs)}`,
      ],
      env: sanitizedEnv,
    }
  }

  if (options.targetCli === 'claude' || options.targetCli === 'cursor') {
    const mcpConfigJson = JSON.stringify({
      mcpServers: {
        [serverName]: {
          command: process.execPath,
          args: stdioArgs,
          env: sanitizedEnv,
        },
      },
    })
    return {
      cli: options.targetCli,
      transport: 'stdio',
      serverName,
      token,
      maxSensitivity,
      cliArgs: options.targetCli === 'claude' && options.mcpConfigPath
        ? ['--mcp-config', options.mcpConfigPath]
        : [],
      mcpConfigJson,
      env: sanitizedEnv,
    }
  }

  return {
    cli: 'acp',
    transport: 'stdio',
    serverName,
    token,
    maxSensitivity,
    cliArgs: [],
    acpMcpServers: [
      {
        name: serverName,
        command: process.execPath,
        args: stdioArgs,
        env: Object.entries(sanitizedEnv).map(([name, value]) => ({ name, value })),
      },
    ],
    env: sanitizedEnv,
  }
}
