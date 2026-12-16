import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join, relative } from 'node:path'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type Resource,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { Capabilities } from '../capabilities.ts'
import {
  createChiefTools,
  createExtendedChiefTools,
  type ChiefToolContext,
  type McpShapeTool,
} from '../chief/tools.ts'
import { SystemClock, type Clock } from '../clock.ts'
import type { Ref } from '../domain.ts'
import type { HarnessEngine } from '../harness/engine.ts'
import { isSensitivityPermitted, sensitivityFromTaintTags } from '../harness/schema.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { MemoryCitation, MemoryCitationLike, TrustTag } from '../knowledge/trust.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import { OutboundError } from '../outbound/intents.ts'
import type { PersonalLedger } from '../personal-ledger.ts'
import type { PolicyGatePort } from '../ports.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import { sanitizeChildEnv } from '../runtime/sandbox.ts'
import type { Store } from '../storage/store.ts'
import type { MemoryOrigin } from '../storage/super-agent.ts'
import type { MemoryRouterPort, SensitivityLevel, SkillLoaderPort } from '../tools/registry.ts'

export const MCP_SERVER_NAME = 'supamec-core'
export const MCP_SERVER_VERSION = '2.0.0'

const MCP_ADDITIONAL_SECRET_ENV_PATTERNS: readonly RegExp[] = [
  /^SUPAMEC_CORE_TOKEN$/i,
  /^LOCAL_GATEWAY_/i,
  /^SUPERAGENT_VAULT_/i,
  /^KEYCHAIN_/i,
  /^SUPAMEC_FIXTURE_TOKEN$/i,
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
  memoryRouter?: MemoryRouterPort
  harness?: HarnessEngine
  skillLoader?: SkillLoaderPort
  policyGate?: PolicyGatePort
  taintTags?: readonly string[]
  /** When true (or when `harness` is provided and `tools` is omitted), expose extended controlled tools. */
  extendedTools?: boolean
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

export function createCoreExtendedMcpTools(): readonly McpShapeTool[] {
  const base = createChiefTools()
  const extended = createExtendedChiefTools()
  const byName = new Map(extended.map(t => [t.name, t]))

  const harnessStatusSchema = z.object({
    runId: z.string().trim().min(1).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }).strict()

  const harnessStatus: McpShapeTool<z.infer<typeof harnessStatusSchema>> = {
    name: 'harness_status',
    description: 'Inspect Harness runs, session states, and shared task DAG progress (read-only).',
    inputSchema: harnessStatusSchema,
    readOnly: true,
    replay: 'safe',
    execute(input, ctx) {
      const harnessStore = ctx.harness?.store ?? ctx.store.harness
      if (input.runId) {
        const run = harnessStore.getRun(input.runId)
        if (!run || run.owner !== ctx.owner) {
          return { ok: false, found: false, error: `Run not found: ${input.runId}` }
        }
        const sessions = harnessStore.listSessions({ runId: run.runId }).map(s => ({
          sessionId: s.sessionId,
          role: s.role,
          runtimeId: s.runtimeId,
          model: s.model,
          state: s.state,
          blockedReason: s.blockedReason,
          summary: s.summary,
          usedTokens: s.usedTokens,
        }))
        const tasks = harnessStore.listTasks(run.runId)
        return { ok: true, found: true, run, sessions, tasks }
      }
      const runs = harnessStore.listRuns({ owner: ctx.owner, limit: input.limit ?? 20 })
      return {
        ok: true,
        count: runs.length,
        runs: runs.map(r => ({
          runId: r.runId,
          title: r.title,
          state: r.state,
          outboxFrozen: r.outboxFrozen,
          sessions: harnessStore.listSessions({ runId: r.runId }).length,
          tasks: harnessStore.listTasks(r.runId).length,
        })),
      }
    },
  }

  const capsListSchema = z.object({}).strict()
  const capsList: McpShapeTool<z.infer<typeof capsListSchema>> = {
    name: 'caps_list',
    description: 'List shared non-private SoR capabilities and last run statuses on this host (read-only).',
    inputSchema: capsListSchema,
    readOnly: true,
    replay: 'safe',
    execute(_input, ctx) {
      if (!ctx.caps) {
        return { ok: true, configured: false, capabilities: [] }
      }
      const statuses = ctx.caps.status()
      return { ok: true, configured: true, count: statuses.length, capabilities: statuses }
    },
  }

  const ledgerSummarySchema = z.object({
    project: z.string().trim().min(1).optional(),
  }).strict()
  const ledgerSummary: McpShapeTool<z.infer<typeof ledgerSummarySchema>> = {
    name: 'ledger_summary',
    description: 'Return sensitivity-filtered semantic obligation counts across interrupt/pending_me/waiting_other/brief (read-only).',
    inputSchema: ledgerSummarySchema,
    readOnly: true,
    replay: 'safe',
    async execute(input, ctx) {
      const listObs = base.find(t => t.name === 'list_obligations')!
      const res = await listObs.execute(
        { disposition: 'all', ...(input.project ? { project: input.project } : {}), limit: 10 },
        ctx,
      ) as { asOf: string; counts: Record<string, number> }
      return {
        ok: true,
        asOf: res.asOf,
        counts: res.counts,
      }
    },
  }

  const readSkillReferenceSchema = z.object({
    name: z.string().trim().min(1).max(160),
    relPath: z.string().trim().min(1).max(400),
  }).strict()
  const readSkillReference: McpShapeTool<z.infer<typeof readSkillReferenceSchema>> = {
    name: 'read_skill_reference',
    description: 'Read a reference/template file inside an installed SKILL.md directory (read-only, traversal-guarded).',
    inputSchema: readSkillReferenceSchema,
    readOnly: true,
    replay: 'safe',
    execute(input, ctx) {
      const loader = ctx.skillLoader as (SkillLoaderPort & {
        readSkillReference?: (name: string, relPath: string) => { path: string; relPath: string; content: string }
      }) | undefined
      if (!loader || typeof loader.readSkillReference !== 'function') {
        return { ok: false, error: 'SkillLoader.readSkillReference is not configured on this host' }
      }
      return { ok: true, ...loader.readSkillReference(input.name, input.relPath) }
    },
  }

  const runSkillScriptSchema = z.object({
    name: z.string().trim().min(1).max(160),
    relPath: z.string().trim().min(1).max(400),
    args: z.array(z.string()).max(32).optional(),
    timeoutMs: z.number().int().min(500).max(60_000).optional(),
  }).strict()
  const runSkillScript: McpShapeTool<z.infer<typeof runSkillScriptSchema>> = {
    name: 'run_skill_script',
    description: 'Execute a script under <skillDir>/scripts/ inside a read-only no-network Seatbelt/sanitized sandbox.',
    inputSchema: runSkillScriptSchema,
    readOnly: false,
    replay: 'unsafe',
    execute(input, ctx) {
      const loader = ctx.skillLoader as (SkillLoaderPort & {
        runSkillScript?: (
          name: string,
          relPath: string,
          opts?: { args?: readonly string[]; timeoutMs?: number },
        ) => unknown
      }) | undefined
      if (!loader || typeof loader.runSkillScript !== 'function') {
        return { ok: false, error: 'SkillLoader.runSkillScript is not configured on this host' }
      }
      return loader.runSkillScript(input.name, input.relPath, {
        args: input.args,
        timeoutMs: input.timeoutMs,
      })
    },
  }

  const selected: McpShapeTool[] = [...base]
  for (const name of ['query_knowledge_base', 'harness_spawn', 'harness_board', 'read_skill']) {
    const tool = byName.get(name)
    if (tool) selected.push(tool)
  }
  selected.push(
    readSkillReference as McpShapeTool,
    runSkillScript as McpShapeTool,
    harnessStatus as McpShapeTool,
    capsList as McpShapeTool,
    ledgerSummary as McpShapeTool,
  )
  return selected
}

function collectMarkdownSlugs(dir: string): string[] {
  if (!existsSync(dir)) return []
  const slugs: string[] = []
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'index') continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const rel = relative(dir, full).replace(/\\/g, '/')
        if (rel === 'MEMORY.md' || rel === 'SOUL.md' || rel === 'ARCHIVE.md') continue
        slugs.push(rel.replace(/\.md$/iu, ''))
      }
    }
  }
  walk(dir)
  return slugs.sort()
}

function isResourceSensitivityAllowed(
  itemSensitivity: SensitivityLevel,
  maxSensitivity: SensitivityLevel = 'normal',
): boolean {
  return isSensitivityPermitted(itemSensitivity, maxSensitivity)
}

export function createCoreMcpServer(options: CoreMcpServerOptions): CoreMcpServerHandle {
  const useExtended = options.extendedTools ?? Boolean(options.harness)
  let tools: readonly McpShapeTool[]
  if (options.tools) {
    tools = options.tools
  } else if (useExtended) {
    tools = createCoreExtendedMcpTools()
  } else if (options.skillLoader) {
    const ext = createCoreExtendedMcpTools()
    const skillTools = ext.filter(
      t => t.name === 'read_skill' || t.name === 'read_skill_reference' || t.name === 'run_skill_script',
    )
    tools = [...createChiefTools(), ...skillTools]
  } else {
    tools = createChiefTools()
  }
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
    ...(options.memoryRouter ? { memoryRouter: options.memoryRouter } : {}),
    ...(options.harness ? { harness: options.harness } : {}),
    ...(options.skillLoader ? { skillLoader: options.skillLoader } : {}),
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
        resources: {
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
        destructiveHint: !tool.readOnly,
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

    if (options.policyGate) {
      const parsedObj = (parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data))
        ? (parsed.data as Record<string, unknown>)
        : {}
      const targetUrl = typeof parsedObj.url === 'string'
        ? parsedObj.url
        : typeof parsedObj.targetUrl === 'string'
          ? parsedObj.targetUrl
          : undefined
      const cwd = typeof parsedObj.cwd === 'string'
        ? parsedObj.cwd
        : typeof parsedObj.workspaceRoot === 'string'
          ? parsedObj.workspaceRoot
          : undefined
      const verdict = options.policyGate.evaluateToolCall({
        owner: options.owner,
        tool: tool.name,
        args: parsedObj,
        toolKind: tool.readOnly ? 'read' : 'write',
        cwd,
        targetUrl,
        taintTags: options.taintTags,
      })
      // P0-4 fail-closed: block both 'deny' and 'require_approval'
      if (verdict.decision !== 'always_allow') {
        const code = verdict.decision === 'require_approval' ? 'policy_approval_required' : 'policy_denied'
        return {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: false,
              blocked: true,
              decision: verdict.decision,
              code,
              error: verdict.reason,
            }),
          }],
        }
      }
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

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    const resources: Resource[] = []
    const maxSens = context.maxSensitivity ?? 'normal'
    const isOwnerL4 = context.origin === 'owner_local' && maxSens === 'l4'

    if (context.dualBrain) {
      for (const slug of collectMarkdownSlugs(context.dualBrain.workBrainDir)) {
        resources.push({
          uri: `kb://work/${slug}`,
          name: `work:${slug}`,
          description: `Work Brain knowledge page (${slug})`,
          mimeType: 'text/markdown',
        })
      }
      if (isOwnerL4) {
        for (const slug of collectMarkdownSlugs(context.dualBrain.privateBrainDir)) {
          resources.push({
            uri: `kb://private/${slug}`,
            name: `private:${slug}`,
            description: `Private Brain knowledge page (${slug})`,
            mimeType: 'text/markdown',
          })
        }
      }
    }

    const harnessStore = context.harness?.store ?? context.store.harness
    try {
      const runs = harnessStore.listRuns({ owner: context.owner, limit: 25 })
      for (const run of runs) {
        resources.push({
          uri: `harness://runs/${run.runId}`,
          name: `run:${run.runId}`,
          description: `${run.title} (${run.state})`,
          mimeType: 'application/json',
        })
      }
    } catch {
      // Harness tables may not be initialized in minimal test stores.
    }

    return { resources }
  })

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri
    const maxSens = context.maxSensitivity ?? 'normal'

    if (uri.startsWith('kb://')) {
      if (!context.dualBrain) {
        throw new McpError(ErrorCode.InvalidRequest, 'DualBrainKB is not configured on this MCP server')
      }
      const match = /^kb:\/\/(work|private)\/(.+)$/u.exec(uri)
      if (!match) {
        throw new McpError(ErrorCode.InvalidParams, `Invalid kb:// resource URI: ${uri}`)
      }
      const brain = match[1] as 'work' | 'private'
      const slug = match[2]!
      const caller = context.origin === 'owner_local' ? 'owner' : 'external'
      if (brain === 'private' && (caller !== 'owner' || maxSens !== 'l4')) {
        throw new McpError(ErrorCode.InvalidRequest, 'Access to kb://private/... is blocked by sensitivity ceiling')
      }
      const page = context.dualBrain.readPage(brain, slug, caller)
      if (!page) {
        throw new McpError(ErrorCode.InvalidRequest, `KB page not found: ${uri}`)
      }
      if (!isResourceSensitivityAllowed(page.sensitivity, maxSens)) {
        throw new McpError(ErrorCode.InvalidRequest, `KB page ${uri} exceeds maxSensitivity=${maxSens}`)
      }
      context.onMemoryCitation?.({
        brain,
        slug: page.slug,
        sourceRef: page.sourceRef,
        sensitivity: page.sensitivity,
        trustTag: page.trustTag,
      })
      context.onCitation?.(`${brain}:${page.slug}`)
      const markdown = [
        `# ${page.title}`,
        '',
        `> brain: ${page.brain} | trust_tag: ${page.trustTag} | sensitivity: ${page.sensitivity}`,
        '',
        page.compiledTruth,
        ...(page.timeline ? ['', '<!-- timeline -->', page.timeline] : []),
      ].join('\n')
      return {
        contents: [{
          uri,
          mimeType: 'text/markdown',
          text: markdown,
        }],
      }
    }

    if (uri.startsWith('harness://runs/')) {
      const runId = uri.slice('harness://runs/'.length).trim()
      if (!runId) {
        throw new McpError(ErrorCode.InvalidParams, `Invalid harness:// resource URI: ${uri}`)
      }
      const harnessStore = context.harness?.store ?? context.store.harness
      const run = harnessStore.getRun(runId)
      if (!run || run.owner !== context.owner) {
        throw new McpError(ErrorCode.InvalidRequest, `Harness run not found: ${runId}`)
      }
      const sessions = harnessStore.listSessions({ runId: run.runId })
      const tasks = harnessStore.listTasks(run.runId)
      const boardMessages = harnessStore.readBoardMessages(run.runId, { limit: 50 }).filter(m => {
        const msgSens = sensitivityFromTaintTags(m.taintTags, 'normal')
        return isResourceSensitivityAllowed(msgSens, maxSens)
      })
      return {
        contents: [{
          uri,
          mimeType: 'application/json',
          text: JSON.stringify({ run, sessions, tasks, boardMessages }, null, 2),
        }],
      }
    }

    throw new McpError(ErrorCode.InvalidParams, `Unsupported resource URI: ${uri}`)
  })

  return {
    server,
    tools,
    context,
    connect: transport => server.connect(transport),
    close: () => server.close(),
  }
}

export interface CoreMcpHttpHandlerOptions extends CoreMcpServerOptions {
  /** Session-scoped bearer token. Auto-generated with CSPRNG if omitted. */
  token?: string
  /** Allow non-loopback remoteAddress (default false: loopback only). */
  allowNonLoopback?: boolean
  /** Return JSON response instead of SSE when possible (default true for low-overhead loopback RPC). */
  enableJsonResponse?: boolean
  /** Disable stateful sessions if explicitly set to `undefined`; defaults to `() => randomUUID()`. */
  sessionIdGenerator?: (() => string) | undefined
  /** Session idle TTL in milliseconds (default 30 minutes). */
  sessionTtlMs?: number
  /** Maximum concurrent HTTP MCP sessions (default 64). */
  maxSessions?: number
  /** Clock source for deterministic TTL expiration in tests. */
  nowMs?: () => number
}

export interface CoreMcpHttpHandler {
  readonly token: string
  handler(req: IncomingMessage, res: ServerResponse, parsedBody?: unknown): Promise<void>
  handleWebRequest(req: Request): Promise<Response>
  activeSessionCount(): number
  pruneExpiredSessions(): Promise<number>
  close(): Promise<void>
}

function safeTokenMatch(actual: string | null | undefined, expected: string): boolean {
  if (!actual) return false
  const a = Buffer.from(actual, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function extractBearerOrHeaderToken(
  authHeader: string | string[] | undefined,
  mcpTokenHeader: string | string[] | undefined,
): string | null {
  const rawAuth = Array.isArray(authHeader) ? authHeader[0] : authHeader
  if (typeof rawAuth === 'string') {
    const m = /^Bearer\s+(.+)$/iu.exec(rawAuth.trim())
    if (m?.[1]) return m[1].trim()
  }
  const rawMcp = Array.isArray(mcpTokenHeader) ? mcpTokenHeader[0] : mcpTokenHeader
  if (typeof rawMcp === 'string' && rawMcp.trim()) {
    return rawMcp.trim()
  }
  return null
}

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false
  return (
    remoteAddress === '127.0.0.1'
    || remoteAddress === '::1'
    || remoteAddress === '::ffff:127.0.0.1'
  )
}

/**
 * Creates a Streamable HTTP loopback handler factory for Core MCP Server (`createCoreMcpServer`),
 * supporting both Node.js `http.Server` (`handler(req, res)`) and Web Standard `Request`/`Response` (`handleWebRequest(req)`).
 */
export function createCoreMcpHttpHandler(options: CoreMcpHttpHandlerOptions): CoreMcpHttpHandler {
  const token = options.token?.trim() || randomBytes(24).toString('hex')
  const allowNonLoopback = options.allowNonLoopback === true
  const enableJsonResponse = options.enableJsonResponse ?? true
  const hasExplicitGen = Object.hasOwn(options, 'sessionIdGenerator')
  const sessionIdGenerator = hasExplicitGen ? options.sessionIdGenerator : (() => randomUUID())
  const sessionTtlMs = Math.max(1_000, Math.floor(options.sessionTtlMs ?? 30 * 60_000))
  const maxSessions = Math.max(1, Math.floor(options.maxSessions ?? 64))
  const nowMs = options.nowMs ?? (() => options.clock?.now().getTime() ?? Date.now())

  interface NodeSession {
    transport: StreamableHTTPServerTransport
    mcp: CoreMcpServerHandle
    lastSeenAt: number
  }
  interface WebSession {
    transport: WebStandardStreamableHTTPServerTransport
    mcp: CoreMcpServerHandle
    lastSeenAt: number
  }

  const nodeSessions = new Map<string, NodeSession>()
  const webSessions = new Map<string, WebSession>()
  let closed = false

  const cleanupNodeSession = async (sessionId: string) => {
    const entry = nodeSessions.get(sessionId)
    if (!entry) return
    nodeSessions.delete(sessionId)
    try {
      await entry.mcp.close()
    } catch {
      // ignore
    }
  }

  const cleanupWebSession = async (sessionId: string) => {
    const entry = webSessions.get(sessionId)
    if (!entry) return
    webSessions.delete(sessionId)
    try {
      await entry.mcp.close()
    } catch {
      // ignore
    }
  }

  const pruneExpiredSessions = async (): Promise<number> => {
    const cutoff = nowMs() - sessionTtlMs
    const expiredNode = [...nodeSessions.entries()]
      .filter(([, s]) => s.lastSeenAt <= cutoff)
      .map(([id]) => id)
    const expiredWeb = [...webSessions.entries()]
      .filter(([, s]) => s.lastSeenAt <= cutoff)
      .map(([id]) => id)
    await Promise.all([
      ...expiredNode.map(id => cleanupNodeSession(id)),
      ...expiredWeb.map(id => cleanupWebSession(id)),
    ])
    return expiredNode.length + expiredWeb.length
  }

  return {
    token,
    activeSessionCount() {
      return nodeSessions.size + webSessions.size
    },
    pruneExpiredSessions,
    async handler(req, res, parsedBody) {
      if (closed) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'MCP HTTP server closed' }))
        return
      }
      if (!allowNonLoopback && !isLoopbackAddress(req.socket?.remoteAddress)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Loopback address required' }))
        return
      }
      const presented = extractBearerOrHeaderToken(req.headers.authorization, req.headers['x-supamec-mcp-token'])
      if (!safeTokenMatch(presented, token)) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Unauthorized MCP session token' }))
        return
      }

      await pruneExpiredSessions()

      const rawSessionId = req.headers['mcp-session-id']
      const sessionId = Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId

      if (sessionId && nodeSessions.has(sessionId)) {
        const existing = nodeSessions.get(sessionId)!
        existing.lastSeenAt = nowMs()
        await existing.transport.handleRequest(req, res, parsedBody)
        return
      }

      if (!sessionIdGenerator) {
        const mcp = createCoreMcpServer(options)
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse,
        })
        await mcp.connect(transport)
        try {
          await transport.handleRequest(req, res, parsedBody)
        } finally {
          await mcp.close()
        }
        return
      }

      if (nodeSessions.size + webSessions.size >= maxSessions) {
        res.writeHead(429, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Maximum MCP HTTP sessions reached' }))
        return
      }

      const mcp = createCoreMcpServer(options)
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator,
        enableJsonResponse,
        onsessioninitialized: (sid) => {
          nodeSessions.set(sid, { transport, mcp, lastSeenAt: nowMs() })
        },
        onsessionclosed: (sid) => {
          void cleanupNodeSession(sid)
        },
      })
      transport.onclose = () => {
        if (transport.sessionId) {
          void cleanupNodeSession(transport.sessionId)
        }
      }
      await mcp.connect(transport)
      await transport.handleRequest(req, res, parsedBody)
    },

    async handleWebRequest(req: Request): Promise<Response> {
      if (closed) {
        return new Response(JSON.stringify({ error: 'MCP HTTP server closed' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      const presented = extractBearerOrHeaderToken(
        req.headers.get('authorization') ?? undefined,
        req.headers.get('x-supamec-mcp-token') ?? undefined,
      )
      if (!safeTokenMatch(presented, token)) {
        return new Response(JSON.stringify({ error: 'Unauthorized MCP session token' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      await pruneExpiredSessions()

      const sessionId = req.headers.get('mcp-session-id') ?? undefined
      if (sessionId && webSessions.has(sessionId)) {
        const existing = webSessions.get(sessionId)!
        existing.lastSeenAt = nowMs()
        return existing.transport.handleRequest(req)
      }

      if (!sessionIdGenerator) {
        const mcp = createCoreMcpServer(options)
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse,
        })
        await mcp.connect(transport)
        try {
          return await transport.handleRequest(req)
        } finally {
          await mcp.close()
        }
      }

      if (nodeSessions.size + webSessions.size >= maxSessions) {
        return new Response(JSON.stringify({ error: 'Maximum MCP HTTP sessions reached' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      const mcp = createCoreMcpServer(options)
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator,
        enableJsonResponse,
        onsessioninitialized: (sid) => {
          webSessions.set(sid, { transport, mcp, lastSeenAt: nowMs() })
        },
        onsessionclosed: (sid) => {
          void cleanupWebSession(sid)
        },
      })
      transport.onclose = () => {
        if (transport.sessionId) {
          void cleanupWebSession(transport.sessionId)
        }
      }
      await mcp.connect(transport)
      return transport.handleRequest(req)
    },

    async close() {
      if (closed) return
      closed = true
      await Promise.all([
        ...[...nodeSessions.keys()].map(id => cleanupNodeSession(id)),
        ...[...webSessions.keys()].map(id => cleanupWebSession(id)),
      ])
    },
  }
}

export type ExternalCliTarget = 'codex' | 'claude' | 'cursor' | 'acp'

export interface ExternalCliMcpMountOptions {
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

  const sanitizedEnv = createSanitizedMcpEnv({ baseEnv: options.baseEnv })
  const tokenEnvVar = 'SUPAMEC_MCP_SESSION_TOKEN'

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
