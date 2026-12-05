import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { Capabilities } from '../capabilities.ts'
import {
  createChiefTools,
  type ChiefToolContext,
  type McpShapeTool,
  type SensitivityLevel,
} from '../chief/tools.ts'
import { SystemClock, type Clock } from '../clock.ts'
import type { Ref } from '../domain.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { MemoryCitation, MemoryCitationLike, TrustTag } from '../knowledge/trust.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import { OutboundError } from '../outbound/intents.ts'
import type { PersonalLedger } from '../personal-ledger.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import { sanitizeChildEnv } from '../runtime/sandbox.ts'
import type { Store } from '../storage/store.ts'
import type { MemoryOrigin } from '../storage/super-agent.ts'

export const MCP_SERVER_NAME = 'aiu-spy-core'
export const MCP_SERVER_VERSION = '2.0.0'

const MCP_ADDITIONAL_SECRET_ENV_PATTERNS: readonly RegExp[] = [
  /^AIU_CORE_TOKEN$/i,
  /^AIU_GATEWAY_/i,
  /^SUPERAGENT_VAULT_/i,
  /^KEYCHAIN_/i,
  /^PACHAT_FIXTURE_TOKEN$/i,
  /VAULT.*(?:SECRET|TOKEN|KEY)/i,
  /(?:FEISHU|LARK).*(?:SECRET|TOKEN|KEY|COOKIE)/i,
]

export interface CreateSanitizedMcpEnvOptions {
  baseEnv?: NodeJS.ProcessEnv
  envAllowlist?: Readonly<Record<string, string>>
  extraEnv?: Readonly<Record<string, string | undefined>>
}

function isSecretMcpEnvKey(key: string): boolean {
  return MCP_ADDITIONAL_SECRET_ENV_PATTERNS.some(re => re.test(key))
}

/**
 * Produces a clean environment map for local MCP processes, reusing `sanitizeChildEnv`
 * and additionally stripping Vault, Keychain, Feishu/Lark, and Core API tokens.
 */
export function createSanitizedMcpEnv(options: CreateSanitizedMcpEnvOptions = {}): Record<string, string> {
  const sanitized = sanitizeChildEnv({
    baseEnv: options.baseEnv,
    envAllowlist: options.envAllowlist,
    extraEnv: options.extraEnv,
    runtimeId: 'mcp',
  })

  for (const key of Object.keys(sanitized)) {
    if (isSecretMcpEnvKey(key)) {
      delete sanitized[key]
    }
  }

  for (const source of [options.envAllowlist, options.extraEnv]) {
    if (!source) continue
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined && isSecretMcpEnvKey(key)) {
        throw new RuntimeSandboxError('policy_violation', {
          runtimeId: 'mcp',
          detail: `Refusing to inject secret env var into MCP environment: ${key}`,
        })
      }
    }
  }

  return sanitized
}

export interface CoreMcpServerOptions {
  owner: string
  store: Store
  clock?: Clock
  ledger?: PersonalLedger
  caps?: Capabilities
  outboundGate?: OutboundGate
  defaultProject?: string
  grantVersion?: string
  /** Session-level sensitivity ceiling. Defaults to `'normal'` (blocks `'l4'` and `'unknown'`). */
  maxSensitivity?: SensitivityLevel
  streamSensitivity?: (stream: Ref) => SensitivityLevel
  entitySensitivity?: (entityKey: string) => SensitivityLevel
  excludedStreams?: () => readonly Ref[]
  /** Provenance origin stamped onto tool calls. Defaults to `'agent_inferred'`. */
  origin?: MemoryOrigin
  dualBrain?: DualBrainKB
  memoryCitations?: readonly MemoryCitationLike[]
  onMemoryCitation?: (citation: MemoryCitation) => void
  getCitedMemoryTrustTags?: () => readonly TrustTag[]
  tools?: readonly McpShapeTool[]
  onCitation?: (ref: string) => void
  onDraftCreated?: (idempotencyKey: string) => void
  serverName?: string
  serverVersion?: string
}

export interface CoreMcpServerHandle {
  readonly server: Server
  readonly tools: readonly McpShapeTool[]
  readonly context: ChiefToolContext
  connect(transport: Transport): Promise<void>
  close(): Promise<void>
}

function toMcpToolSchema(tool: McpShapeTool): {
  type: 'object'
  properties?: Record<string, object>
  required?: string[]
  [key: string]: unknown
} {
  const raw = zodToJsonSchema(tool.inputSchema, { $refStrategy: 'none' }) as Record<string, unknown>
  const { $schema: _ignored, ...rest } = raw
  return {
    type: 'object',
    ...rest,
  }
}

export function createCoreMcpServer(options: CoreMcpServerOptions): CoreMcpServerHandle {
  const tools = options.tools ?? createChiefTools()
  const toolMap = new Map<string, McpShapeTool>(tools.map(t => [t.name, t]))
  const sessionCitedTrustTags = new Set<TrustTag>()

  const context: ChiefToolContext = {
    owner: options.owner,
    store: options.store,
    clock: options.clock ?? new SystemClock(),
    origin: options.origin ?? 'agent_inferred',
    ...(options.ledger ? { ledger: options.ledger } : {}),
    ...(options.caps ? { caps: options.caps } : {}),
    ...(options.outboundGate ? { outboundGate: options.outboundGate } : {}),
    ...(options.defaultProject ? { defaultProject: options.defaultProject } : {}),
    ...(options.grantVersion ? { grantVersion: options.grantVersion } : {}),
    maxSensitivity: options.maxSensitivity ?? 'normal',
    ...(options.streamSensitivity ? { streamSensitivity: options.streamSensitivity } : {}),
    ...(options.entitySensitivity ? { entitySensitivity: options.entitySensitivity } : {}),
    ...(options.excludedStreams ? { excludedStreams: options.excludedStreams } : {}),
    ...(options.dualBrain ? { dualBrain: options.dualBrain } : {}),
    ...(options.memoryCitations ? { memoryCitations: options.memoryCitations } : {}),
    onMemoryCitation: (citation) => {
      sessionCitedTrustTags.add(citation.trustTag)
      options.onMemoryCitation?.(citation)
    },
    getCitedMemoryTrustTags: () => {
      const merged = new Set<TrustTag>(sessionCitedTrustTags)
      for (const tag of options.getCitedMemoryTrustTags?.() ?? []) {
        merged.add(tag)
      }
      return [...merged]
    },
    ...(options.onCitation ? { onCitation: options.onCitation } : {}),
    ...(options.onDraftCreated ? { onDraftCreated: options.onDraftCreated } : {}),
  }

  const server = new Server(
    {
      name: options.serverName ?? MCP_SERVER_NAME,
      version: options.serverVersion ?? MCP_SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {
          listChanged: false,
        },
      },
    },
  )

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: toMcpToolSchema(tool),
      annotations: {
        readOnlyHint: tool.readOnly,
        destructiveHint: false,
      },
    })),
  }))

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = toolMap.get(request.params.name)
    if (!tool) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${request.params.name}`)
    }

    const rawArgs: unknown = request.params.arguments ?? {}
    const parsed = tool.inputSchema.safeParse(rawArgs)
    if (!parsed.success) {
      const detail = parsed.error.issues
        .slice(0, 5)
        .map(issue => `${issue.path.join('.') || 'root'}: ${issue.message}`)
        .join('; ')
      throw new McpError(
        ErrorCode.InvalidParams,
        `Invalid arguments for tool ${tool.name}: ${detail}`,
      )
    }

    try {
      const result = await tool.execute(parsed.data, context)
      const structuredContent =
        result && typeof result === 'object' && !Array.isArray(result)
          ? (result as Record<string, unknown>)
          : undefined
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        ...(structuredContent ? { structuredContent } : {}),
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const code = error instanceof OutboundError ? error.code : undefined
      return {
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false,
            error: message,
            ...(code ? { code } : {}),
          }),
        }],
      }
    }
  })

  return {
    server,
    tools,
    context,
    connect: transport => server.connect(transport),
    close: () => server.close(),
  }
}
