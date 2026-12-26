import { canSessionDelegate, checkDelegate, rosterTool } from './delegation.ts'
import { HELPER_STRIPPED_TOOLS } from '../../tools/registry.ts'
import { checkMcpPolicy } from './policy.ts'
import { sessionMemory } from '../../sessions/memory.ts'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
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
import type { Capabilities } from '../../capabilities.ts'
import {
  createChiefTools,
  type ChiefToolContext,
  type McpShapeTool,
} from '../../chief/tools.ts'
import { SystemClock, type Clock } from '../../clock.ts'
import type { Ref } from '../../domain.ts'
import type { HarnessFacade } from '../../harness/facade.ts'
import { shelveChiefTools } from '../../harness/chief-spec.ts'
import { delegationActor, sessionReplyView } from '../../harness/delegation-guard.ts'
import { isSensitivityPermitted, sensitivityFromTaintTags } from '../../harness/schema.ts'
import type { DualBrainKB } from '../../knowledge/dual-brain.ts'
import type { MemoryCitation, MemoryCitationLike, TrustTag } from '../../knowledge/trust.ts'
import type { OutboundGate } from '../../outbound/gate.ts'
import { OutboundError } from '../../outbound/intent-types.ts'
import type { PersonalLedger } from '../../personal/ledger.ts'
import type { PolicyGatePort } from '../../ports.ts'
import type { Store } from '../../storage/store.ts'
import type { MemoryOrigin } from '../../storage/owner-memory.ts'
import type {
  MemoryRouterPort,
  SensitivityLevel,
  SkillLoaderPort,
  UnifiedToolPlane,
} from '../../tools/registry.ts'
import { FIND_TOOL, findTools, shelfCall, shelfTools, toolDefinition } from '../../tools/tool-shelf.ts'
import { MCP_SERVER_NAME, MCP_SERVER_VERSION } from './env.ts'
import {
  createCoreExtendedMcpTools,
  filterStandaloneMcpTools,
  isResourceSensitivityAllowed,
  toMcpToolSchema,
} from './extended-tools.ts'

export type ChiefToolCategory =
  | 'draft' | 'matter' | 'clue_canvas' | 'archive_search' | 'memory'
  | 'delegate' | 'author_assistant' | 'author_app' | 'author_source' | 'app_action'

export interface ChiefMcpToolSpec {
  readonly name: string; readonly category: ChiefToolCategory; readonly description: string; readonly readOnly: boolean
  readonly requiresCanDelegate?: boolean; readonly appBinding?: { readonly appId: string; readonly actionId: string }
  readonly inputJsonSchema: Readonly<Record<string, unknown>>
}

export interface CoreMcpServerOptions {
  binding?: { sessionId: string; runId: string }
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
  harness?: HarnessFacade
  skillLoader?: SkillLoaderPort
  toolPlane?: UnifiedToolPlane
  allowedTools?: readonly string[]
  toolsDeny?: readonly string[]
  policyGate?: PolicyGatePort
  approvalTimeoutMs?: number
  connectionSignal?: () => AbortSignal | undefined
  authorizationCurrent?: () => boolean
  taintTags?: readonly string[]
  /** When true (or when `harness` is provided and `tools` is omitted), expose extended controlled tools. */
  extendedTools?: boolean
  memoryCitations?: readonly MemoryCitationLike[]
  onMemoryCitation?: (citation: MemoryCitation) => void
  getCitedMemoryTrustTags?: () => readonly TrustTag[]
  tools?: readonly McpShapeTool[]
  citedEventRefs?: Set<string>
  onCitation?: (ref: string) => void
  onDraftCreated?: (idempotencyKey: string) => void
  packRuntime?: {
    snapshotActiveTools?(): readonly McpShapeTool[]
    onCapabilitiesChanged?(listener: (ev: { tools?: boolean; resources?: boolean }) => void | Promise<void>): () => void
  }
  /** Optional provider of dynamic `app.<id>.<action>` Chief tools from installed directory apps (H6, A1). */
  appActionTools?: () => readonly McpShapeTool[]
  onNotification?: (notification: McpListChangedJsonRpcNotification) => void | Promise<void>
  serverName?: string
  serverVersion?: string
}

export interface McpListChangedJsonRpcNotification {
  readonly jsonrpc: '2.0'
  readonly method: 'notifications/tools/list_changed' | 'notifications/resources/list_changed'
}

export interface CoreMcpServerHandle {
  readonly server: Server
  readonly tools: readonly McpShapeTool[]
  readonly context: ChiefToolContext
  notifyCapabilitiesChanged(opts?: { tools?: boolean; resources?: boolean }): Promise<void>
  onNotification(listener: (notification: McpListChangedJsonRpcNotification) => void | Promise<void>): () => void
  connect(transport: Transport): Promise<void>
  close(): Promise<void>
}

export function createCoreMcpServer(options: CoreMcpServerOptions): CoreMcpServerHandle {
  if (options.binding && !options.policyGate) options = { ...options, policyGate: options.harness?.policyGate }
  const useExtended = options.extendedTools ?? Boolean(options.harness)
  const maxSensCeiling = options.maxSensitivity ?? 'normal'
  const getPackRuntime = (): CoreMcpServerOptions['packRuntime'] =>
    options.packRuntime ?? (options.store?.context?.packRegistry?.runtime as CoreMcpServerOptions['packRuntime'])
  const isDynamicToolSource = (): boolean => !options.tools && Boolean(options.toolPlane || getPackRuntime()?.snapshotActiveTools || options.appActionTools)

  const sourceTools = (): readonly McpShapeTool[] => {
    if (options.tools) {
      return filterStandaloneMcpTools(options.tools, options.allowedTools, options.toolsDeny, maxSensCeiling)
    }
    let collected: readonly McpShapeTool[]
    if (options.toolPlane) {
      const planeTools = options.toolPlane.toMcpTools({
        ...(options.allowedTools !== undefined ? { allowedTools: options.allowedTools } : {}),
        ...(options.toolsDeny !== undefined ? { toolsDeny: options.toolsDeny } : {}),
        maxSensitivity: maxSensCeiling,
      })
      // Supplement with built-in Chief extended tools (matters, clues, declarative builders)
      // when allowed and not already registered on toolPlane.
      const seenPlane = new Set(planeTools.map(t => t.name))
      const extra = useExtended
        ? filterStandaloneMcpTools(
            createCoreExtendedMcpTools().filter(t => !seenPlane.has(t.name)),
            options.allowedTools,
            options.toolsDeny,
            maxSensCeiling,
          )
        : []
      collected = [...planeTools, ...extra]
    } else {
      let standalone: readonly McpShapeTool[]
      if (useExtended) {
        standalone = createCoreExtendedMcpTools()
      } else if (options.skillLoader) {
        const ext = createCoreExtendedMcpTools()
        const skillTools = ext.filter(
          t => t.name === 'read_skill' || t.name === 'read_skill_reference' || t.name === 'run_skill_script',
        )
        standalone = [...createChiefTools(), ...skillTools]
      } else {
        standalone = createChiefTools()
      }
      const packSnap = getPackRuntime()?.snapshotActiveTools?.()
      if (packSnap && packSnap.length > 0) {
        const seen = new Set(standalone.map(t => t.name))
        standalone = [...standalone, ...packSnap.filter(t => !seen.has(t.name))]
      }
      collected = filterStandaloneMcpTools(standalone, options.allowedTools, options.toolsDeny, maxSensCeiling)
    }
    const appTools = options.appActionTools?.()
    if (appTools && appTools.length > 0) {
      const seen = new Set(collected.map(t => t.name))
      const extraApps = filterStandaloneMcpTools(
        appTools.filter(t => !seen.has(t.name)),
        options.allowedTools,
        options.toolsDeny,
        maxSensCeiling,
      )
      return [...collected, ...extraApps]
    }
    return collected
  }
  const { binding, harness } = options
  const resolveTools = () => binding && harness ? sourceTools().map(rosterTool) : sourceTools()
  const initialTools = resolveTools()
  const sessionCitedTrustTags = new Set<TrustTag>()
  const citedEventRefs = options.citedEventRefs ?? new Set<string>()

  const context: ChiefToolContext = {
    ...options.binding,
    ...(binding && harness && {
      getTurnTaint() {
        const session = harness.store.getSession(binding.sessionId)
        const taintTags = [...new Set([...(options.taintTags ?? []), ...(session?.taintTags ?? [])])]
        return { taintTags, maxSensitivity: sensitivityFromTaintTags(taintTags, session?.maxSensitivity) }
      },
      onTaintObserved(sensitivity, tags = []) {
        const incoming = sensitivity === 'normal' ? tags : [...tags, sensitivity]
        if (incoming.length) harness.store.addSessionTaint(binding.sessionId, incoming, context.clock.now().getTime())
      },
    }),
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
    citedEventRefs,
    onCitation(ref) {
      if (ref.startsWith('ref:')) citedEventRefs.add(ref)
      options.onCitation?.(ref)
    },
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
          listChanged: true,
        },
        resources: {
          listChanged: true,
        },
      },
    },
  )

  /** A session that must hand in a structured result does so here, whichever program runs it. */
  function finishTool() {
    const session = binding && harness?.store.getSession(binding.sessionId)
    return session && session.state !== 'stopped' ? harness?.sessionFinishTool(session) : undefined
  }

  function activeTools(requested?: string): readonly McpShapeTool[] {
    const all = isDynamicToolSource() ? resolveTools() : initialTools
    const tools = requested === undefined ? all : all.filter(t => t.name === requested)
    if (!binding || !harness) return tools.filter(t => !['list_agent_specs', 'invoke_subagent', 'send_message'].includes(t.name))
    const session = harness.store.getSession(binding.sessionId)
    const run = harness.store.getRun(binding.runId)
    if (!session || session.runId !== binding.runId || session.state === 'stopped') return []
    if (!run || run.owner !== options.owner || run.state === 'stopped' || run.outboxFrozen) return []
    const allowed = harness.resolveSessionAllowedTools(session, tools.map(tool => tool.name))
    if ([...HELPER_STRIPPED_TOOLS].some(name => allowed.has(name)) && !canSessionDelegate(options, options.owner, session)) {
      for (const name of HELPER_STRIPPED_TOOLS) allowed.delete(name)
    }
    return tools.filter(tool => allowed.has(tool.name))
  }

  /** What the chief carries and what it looks up. Every other session carries all it may use. */
  function shelved() {
    const tools = activeTools()
    const session = binding && harness?.store.getSession(binding.sessionId)
    return shelveChiefTools(session?.kind === 'chief' ? harness?.store.executionSpec(session) : null, tools)
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const finish = finishTool()
    const { carried, shelf } = shelved()
    // Claude Code keeps the tools of a server back until it searches for them. These few are wanted at once.
    const atOnce = shelf.length ? { _meta: { 'anthropic/alwaysLoad': true } } : {}
    return {
      tools: [
        ...carried.map(tool => ({
          name: tool.name,
          description: tool.description,
          inputSchema: toMcpToolSchema(tool),
          annotations: {
            readOnlyHint: tool.readOnly,
            destructiveHint: !tool.readOnly,
          },
          ...atOnce,
        })),
        ...shelfTools(shelf).map(tool => ({
          name: tool.name, description: tool.description,
          inputSchema: { ...tool.parameters, type: 'object' as const },
          annotations: { readOnlyHint: tool.name === FIND_TOOL, destructiveHint: tool.name !== FIND_TOOL },
          ...atOnce,
        })),
        ...(finish ? [{
          name: finish.name, description: finish.description,
          inputSchema: { ...finish.parameters, type: 'object' as const },
          annotations: { readOnlyHint: true, destructiveHint: false },
        }] : []),
      ],
    }
  })

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const finish = request.params.name === 'finish' ? finishTool() : undefined
    if (finish) {
      const result = await finish.execute(request.params.arguments ?? {})
      return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: (result as { ok?: boolean })?.ok === false }
    }
    if (request.params.name === FIND_TOOL) {
      const { shelf } = shelved()
      if (shelf.length) return { content: [{ type: 'text', text: JSON.stringify(findTools(shelf, request.params.arguments)) }] }
    }
    // From here on a looked-up tool is an ordinary call of that tool, with every check below.
    const looked = shelfCall(request.params.name, request.params.arguments)
    const { name, arguments: given } = looked ?? request.params
    const tool = activeTools(name)[0]
    if (!tool) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`)
    const toolCeiling = (tool as { sensitivityCeiling?: SensitivityLevel }).sensitivityCeiling
    if (toolCeiling && !isSensitivityPermitted(toolCeiling, maxSensCeiling)) {
      throw new McpError(ErrorCode.InvalidParams, `Tool sensitivity exceeds ceiling: ${tool.name}`)
    }

    const rawArgs: unknown = given ?? {}
    const parsed = tool.inputSchema.safeParse(rawArgs)
    if (!parsed.success) {
      const detail = parsed.error.issues
        .slice(0, 5)
        .map(issue => `${issue.path.join('.') || 'root'}: ${issue.message}`)
        .join('; ')
      throw new McpError(
        ErrorCode.InvalidParams,
        `Invalid arguments for tool ${tool.name}: ${detail}${looked ? `. Definition: ${JSON.stringify(toolDefinition(tool))}` : ''}`,
      )
    }

    // Aborts once this call returns, so no authorization granted for it outlives it.
    const call = new AbortController()
    try {
      // The call belongs to the turn it arrived in, so it ends with that turn whatever the agent does.
      const signal = AbortSignal.any([
        extra.signal, call.signal, options.connectionSignal?.(), binding && harness?.turnSignal(binding.sessionId),
      ].filter(item => item !== undefined))
      checkDelegate(options, tool.name, parsed.data as Record<string, unknown>)
      const checked = await checkMcpPolicy(options, tool, parsed.data, signal, activeTools)
      if ('error' in checked) return checked.error
      if (signal.aborted) throw new Error('MCP request cancelled')
      checkDelegate(options, tool.name, parsed.data as Record<string, unknown>)
      const execContext: ChiefToolContext = {
        ...context,
        signal,
        ...(options.policyGate
          ? { policyGate: (checked.registryGate ?? options.policyGate) as ChiefToolContext['policyGate'] }
          : {}),
      }
      const result = await tool.execute(parsed.data, execContext)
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
    } finally {
      call.abort()
    }
  })

  function resourceDirectory() {
    if (options.binding) {
      if (options.allowedTools && !options.allowedTools.some(name => name === '*' || name === 'memory_read')) return
      if (options.harness && !activeTools().some(tool => tool.name === 'memory_read')) return
      if (!sessionMemory(context.store.harness, context)) return
    }
    return context.memoryRouter?.directory
  }

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    const resources: Resource[] = []
    const maxSens = context.maxSensitivity ?? 'normal'
    const isOwnerL4 = context.origin === 'owner_local' && maxSens === 'l4'

    const directory = resourceDirectory()
    const scope = { caller: context.origin === 'owner_local' ? 'owner' : 'external', maxSensitivity: maxSens } as const
    if (directory) {
      for (const slug of directory.listPages('work', scope)) {
        resources.push({
          uri: `kb://work/${slug}`,
          name: `work:${slug}`,
          description: `Work Brain knowledge page (${slug})`,
          mimeType: 'text/markdown',
        })
      }
      if (isOwnerL4) {
        for (const slug of directory.listPages('private', scope)) {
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
        if (context.runId && context.runId !== run.runId) continue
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
      const directory = resourceDirectory()
      if (!directory) {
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
      const page = directory.readPage(brain, slug, { caller, maxSensitivity: maxSens })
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
      if (!run || run.owner !== context.owner || (context.runId && context.runId !== runId)) {
        throw new McpError(ErrorCode.InvalidRequest, `Harness run not found: ${runId}`)
      }
      const reader = delegationActor(binding ? harnessStore.getSession(binding.sessionId) : null)
      const sessions = harnessStore.listSessions({ runId: run.runId }).map(s => sessionReplyView(reader, s))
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

  const notificationListeners = new Set<(notification: McpListChangedJsonRpcNotification) => void | Promise<void>>()
  const connectedTransports = new Set<Transport>()
  let unsubscribePackRuntime: (() => void) | null = null

  const notifyCapabilitiesChanged = async (opts?: { tools?: boolean; resources?: boolean }): Promise<void> => {
    const defaultBoth = opts === undefined || (opts.tools === undefined && opts.resources === undefined)
    const sendTools = defaultBoth ? true : opts.tools === true
    const sendResources = defaultBoth ? true : opts.resources === true

    const emitMsg = async (
      msg: McpListChangedJsonRpcNotification,
      sendViaServer: () => Promise<void>,
    ): Promise<void> => {
      if (server.transport) {
        await sendViaServer().catch(err => {
          process.stderr.write(`[supamec][mcp-server] Notification send via primary transport failed (${msg.method}): ${err instanceof Error ? err.message : String(err)}\n`)
        })
      }
      for (const tr of [...connectedTransports]) {
        if (tr !== server.transport) {
          await tr.send(msg).catch(err => {
            process.stderr.write(`[supamec][mcp-server] Notification send via secondary transport failed (${msg.method}): ${err instanceof Error ? err.message : String(err)}\n`)
          })
        }
      }
      if (options.onNotification) await options.onNotification(msg)
      for (const listener of [...notificationListeners]) {
        await listener(msg)
      }
    }

    if (sendTools) {
      await emitMsg({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }, () => server.sendToolListChanged())
    }
    if (sendResources) {
      await emitMsg({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' }, () => server.sendResourceListChanged())
    }
  }

  const ensurePackSubscription = (): void => {
    if (unsubscribePackRuntime) return
    const rt = getPackRuntime()
    if (rt?.onCapabilitiesChanged) {
      unsubscribePackRuntime = rt.onCapabilitiesChanged((ev) => notifyCapabilitiesChanged(ev))
    }
  }
  ensurePackSubscription()

  return {
    server,
    get tools(): readonly McpShapeTool[] {
      return activeTools()
    },
    context,
    notifyCapabilitiesChanged,
    onNotification(listener) {
      notificationListeners.add(listener)
      return () => { notificationListeners.delete(listener) }
    },
    async connect(transport: Transport): Promise<void> {
      ensurePackSubscription()
      connectedTransports.add(transport)
      const prevClose = transport.onclose
      transport.onclose = () => {
        connectedTransports.delete(transport)
        prevClose?.()
      }
      if (!server.transport) {
        await server.connect(transport)
      }
    },
    async close(): Promise<void> {
      unsubscribePackRuntime?.()
      unsubscribePackRuntime = null
      connectedTransports.clear()
      await server.close()
    },
  }
}
