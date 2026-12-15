import { zodToJsonSchema } from 'zod-to-json-schema'
import type { SensitivityLevel } from '../chief/tools.ts'
import type { Ref } from '../domain.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import {
  resolveDraftRuleProvenance,
  type EvolutionContextRuleReader,
} from '../knowledge/evolution/causal-attribution.ts'
import type { MemoryRouter } from '../knowledge/memory-router.ts'
import { isPrivateMemoryScope } from '../knowledge/trust.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { FunnelStore } from '../storage/funnel.ts'
import type { ToolRegistry } from '../tools/registry.ts'
import { resolveToolReplayPolicy, type HarnessLoopTool } from './agent-loop.ts'
import type { HarnessEngine } from './engine.ts'
import type { SpawnSource } from './schema.ts'
import { createControlAndLifecycleTools } from './tools/control-tools.ts'
import { createCoordinationTools } from './tools/coordination-tools.ts'
import { createKnowledgeAndDraftTools } from './tools/knowledge-tools.ts'
import {
  enrichHarnessToolDescriptor,
  registerAsEngineTool,
  type HarnessTool,
  type HarnessToolContext,
  type HarnessToolset,
} from './tools/types.ts'

export type { HarnessTool, HarnessToolContext, HarnessToolset }

export function createHarnessTools(
  engine: HarnessEngine,
  opts: {
    defaultOwner?: string
    registerOnEngine?: boolean
    dualBrain?: DualBrainKB
    memoryRouter?: MemoryRouter
    outboundGate?: OutboundGate
    evolutionService?: EvolutionContextRuleReader
    funnelStore?: FunnelStore
    streamSensitivity?: (stream: Ref) => SensitivityLevel
  } = {},
): HarnessToolset {
  const defaultOwner = opts.defaultOwner ?? 'owner'
  const knowledge = createKnowledgeAndDraftTools(engine, opts)
  const coordinationTools = createCoordinationTools(engine, knowledge.recordSessionTrustTag)
  const controlTools = createControlAndLifecycleTools(engine)
  const wrapCreateDraftForAgent = (tool: HarnessTool): HarnessTool => ({
    ...tool,
    async execute(rawInput, ctx) {
      const gate = ctx.outboundGate ?? opts.outboundGate
      if (!gate || ctx.isAgentTurn !== true) {
        return tool.execute(rawInput, ctx)
      }
      const evo =
        opts.evolutionService
        ?? gate.getEvolutionService()
        ?? (
          (ctx.memoryRouter ?? opts.memoryRouter) as unknown as {
            store?: { context?: { services?: { evolutionService?: EvolutionContextRuleReader } } }
          }
        )?.store?.context?.services?.evolutionService
      const inputObj = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
      const session = ctx.sessionId ? engine.store.getSession(ctx.sessionId) : null
      const allowPrivate = Boolean(session && session.runtimeId === 'internal' && session.maxSensitivity === 'l4')
      const project = typeof inputObj.project === 'string' ? inputObj.project : undefined
      const contextScopeKey = typeof inputObj.contextScopeKey === 'string' ? inputObj.contextScopeKey : undefined
      const contactRef = typeof inputObj.contactRef === 'string' ? inputObj.contactRef : undefined
      const target = typeof inputObj.target === 'string' ? inputObj.target : undefined
      const draftText = typeof inputObj.text === 'string'
        ? inputObj.text
        : (inputObj.op && typeof inputObj.op === 'object' && typeof (inputObj.op as { text?: unknown }).text === 'string'
          ? (inputObj.op as { text: string }).text
          : undefined)
      const appliedRules = resolveDraftRuleProvenance({
        initiatedBy: 'agent',
        evolutionService: evo,
        owner: ctx.owner,
        defaultScopeKey: contextScopeKey ?? contactRef ?? target,
        draftText,
        scopes: [
          contextScopeKey,
          contactRef,
          target,
          project ? `project:${project}` : undefined,
          project,
        ],
        filterRule: (rule) => !isPrivateMemoryScope(rule.scopeKey) || allowPrivate,
      })
      const wrappedGate = new Proxy(gate, {
        get(targetGate, prop) {
          if (prop === 'executeAutoSend') {
            return (payload: Parameters<OutboundGate['executeAutoSend']>[0]) =>
              targetGate.executeAutoSend(payload.appliedRules !== undefined ? payload : { ...payload, appliedRules })
          }
          if (prop === 'createDraft') {
            return (payload: Parameters<OutboundGate['createDraft']>[0]) =>
              targetGate.createDraft(payload.appliedRules !== undefined ? payload : { ...payload, appliedRules })
          }
          if (prop === 'createDraftAsync') {
            return (payload: Parameters<OutboundGate['createDraftAsync']>[0]) =>
              targetGate.createDraftAsync(payload.appliedRules !== undefined ? payload : { ...payload, appliedRules })
          }
          const val = Reflect.get(targetGate, prop, targetGate)
          return typeof val === 'function' ? val.bind(targetGate) : val
        },
      })
      return tool.execute(rawInput, { ...ctx, outboundGate: wrappedGate })
    },
  })

  const toolOrder = [
    'define_agent',
    'spawn',
    'post_board',
    'read_board',
    'message_agent',
    'wait',
    'task_create',
    'task_claim',
    'task_update',
    'task_verify',
    'steer',
    'interrupt',
    'switch_model',
    'kill',
    'run_workflow',
    'query_kb',
    'create_draft',
    'handoff_to_agent',
    'harness_control',
    'lcm_grep',
    'lcm_describe',
    'lcm_expand',
  ]
  const rawMap = new Map<string, HarnessTool>()
  for (const t of [...controlTools, ...coordinationTools, ...knowledge.tools]) {
    rawMap.set(t.name, t.name === 'create_draft' ? wrapCreateDraftForAgent(t) : t)
  }
  const tools: readonly HarnessTool[] = toolOrder
    .map((name) => rawMap.get(name)!)
    .map(enrichHarnessToolDescriptor)

  const byName = new Map<string, HarnessTool>()
  for (const tool of tools) {
    byName.set(tool.name, tool)
    if (opts.registerOnEngine !== false) {
      registerAsEngineTool(engine, tool, defaultOwner)
    }
  }

  return {
    tools,
    byName,
    async invoke(name, rawArgs, ctx) {
      const tool = byName.get(name)
      if (!tool) {
        throw new Error(`Unknown harness orchestration tool: ${name}`)
      }
      const parsed = tool.inputSchema.parse(rawArgs ?? {})
      return tool.execute(parsed, ctx)
    },
    toLoopTools(ctx) {
      const agentTurnCtx: HarnessToolContext = {
        ...ctx,
        source: 'agent',
        isAgentTurn: true,
      }
      const session = ctx.sessionId ? engine.store.getSession(ctx.sessionId) : null
      const allowedNames = engine.resolveSessionAllowedTools(
        session,
        tools.map((t) => t.name),
        ctx.parentAllowedTools,
      )
      return tools
        .filter((tool) => allowedNames.has(tool.name))
        .map((tool): HarnessLoopTool => {
          const schemaObj = zodToJsonSchema(tool.inputSchema, {
            name: tool.name,
            $refStrategy: 'none',
          }) as { definitions?: Record<string, Record<string, unknown>> } & Record<string, unknown>
          const parameters = schemaObj.definitions?.[tool.name] ?? schemaObj
          return {
            name: tool.name,
            description: tool.description,
            parameters,
            replay: resolveToolReplayPolicy(tool),
            execute: async (params) => {
              const parsed = tool.inputSchema.parse(params ?? {})
              return tool.execute(parsed, agentTurnCtx)
            },
          }
        })
    },
  }
}

export function registerHarnessToolsInRegistry(
  registry: ToolRegistry,
  engine: HarnessEngine,
  opts: {
    defaultOwner?: string
    runId?: string
    dualBrain?: DualBrainKB
    memoryRouter?: MemoryRouter
    outboundGate?: OutboundGate
    evolutionService?: EvolutionContextRuleReader
    funnelStore?: FunnelStore
    streamSensitivity?: (stream: Ref) => SensitivityLevel
  } = {},
): HarnessToolset {
  const toolset = createHarnessTools(engine, opts)
  for (const tool of toolset.tools) {
    if (registry.get(tool.name)) continue
    registry.register({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      readOnly: tool.readOnly,
      replay: resolveToolReplayPolicy(tool),
      toolKind: tool.readOnly ? 'read' : 'harness',
      source: tool.source ?? 'harness',
      category: tool.category ?? (tool.readOnly ? 'read' : 'orchestration'),
      defaultPolicy: tool.defaultPolicy ?? (tool.readOnly ? 'always_allow' : 'require_approval'),
      sandboxRequirement: tool.sandboxRequirement ?? 'in_process_safe',
      execute(args, ctx) {
        const parsed = tool.inputSchema.parse(args ?? {})
        return tool.execute(parsed, {
          runId: ctx.runId ?? opts.runId ?? 'default',
          owner: ctx.owner ?? opts.defaultOwner ?? 'owner',
          sessionId: ctx.sessionId,
          source: (ctx.source === 'owner_ui' || ctx.source === 'system' || ctx.source === 'agent' ? ctx.source : 'agent') as SpawnSource,
          isAgentTurn: ctx.source !== 'owner_ui',
          dualBrain: ctx.dualBrain ?? opts.dualBrain,
          memoryRouter: (ctx.memoryRouter as MemoryRouter | undefined) ?? opts.memoryRouter,
          outboundGate: ctx.outboundGate ?? opts.outboundGate,
          funnelStore: opts.funnelStore,
          streamSensitivity: ctx.streamSensitivity ?? opts.streamSensitivity,
          onMemoryCitation: ctx.onMemoryCitation as HarnessToolContext['onMemoryCitation'],
        })
      },
    })
  }
  return toolset
}
