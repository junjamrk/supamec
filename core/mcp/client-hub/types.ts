import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { z } from 'zod'
import type { McpShapeTool } from '../../chief/tools.ts'
import type { HarnessLoopTool } from '../../harness/agent-loop.ts'
import type { AgentSpec, ToolReplayPolicy } from '../../harness/schema.ts'
import type { HarnessTool } from '../../harness/tools.ts'
import type { PolicyGatePort } from '../../ports.ts'
import type { SandboxBinaryResolver } from '../../runtime/sandbox.ts'
import type { EgressBroker } from '../../security/egress-broker.ts'
import type { SecretVault } from '../../security/vault.ts'
import type { RegisteredTool, SensitivityLevel, UnifiedToolPlane } from '../../tools/registry.ts'
import type {
  McpHubConfig,
  NormalizedMcpHttpServerConfig,
  NormalizedMcpServerConfig,
} from './config.ts'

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
  egressBroker?: EgressBroker
  toolPlane?: UnifiedToolPlane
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

export interface McpServerStatusEntry {
  readonly id: string
  readonly transport: 'stdio' | 'streamable-http'
  readonly enabled: boolean
  readonly connected: boolean
  readonly managed: boolean
  readonly toolCount: number
  readonly sensitivityCeiling: SensitivityLevel
  readonly replay: ToolReplayPolicy
  readonly requiresApproval: boolean
  readonly command?: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly sandbox?: 'none' | 'seatbelt' | 'srt'
  readonly readOnly?: boolean
  readonly allowNetwork?: boolean
  readonly envSecretRefs?: Readonly<Record<string, string>>
  readonly url?: string
  readonly vaultSecretRef?: string
  readonly hasBearerToken?: boolean
}

export interface ServerConnection {
  config: NormalizedMcpServerConfig
  client: Client
  transport: Transport
  tools: RegisteredMcpTool[]
  cleanupDirs: string[]
  customCleanup?: () => void
}

export interface AgentMcpServerFilter {
  server: string
  allowTools?: string[]
  denyTools?: string[]
  maxSensitivity?: SensitivityLevel
}
