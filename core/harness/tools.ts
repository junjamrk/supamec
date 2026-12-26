import type { SensitivityLevel } from '../chief/tools.ts'
import type { Ref } from '../domain.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { MemoryRouter } from '../knowledge/memory-router.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { FunnelStore } from '../storage/funnel.ts'
import type { ToolRegistry } from '../tools/registry.ts'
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
    funnelStore?: FunnelStore
    streamSensitivity?: (stream: Ref) => SensitivityLevel
  } = {},
): HarnessToolset {
  const defaultOwner = opts.defaultOwner ?? 'owner'
  const knowledge = createKnowledgeAndDraftTools(engine, opts)
  const coordinationTools = createCoordinationTools(engine, knowledge.recordSessionTrustTag)
  const controlTools = createControlAndLifecycleTools(engine)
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
    rawMap.set(t.name, t)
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
      replay: tool.replay ?? (tool.readOnly ? 'safe' : 'unsafe'),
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
