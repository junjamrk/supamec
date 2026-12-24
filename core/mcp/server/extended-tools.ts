import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import {
  createChiefTools,
  createExtendedChiefTools,
  type ChiefToolContext,
  type McpShapeTool,
} from '../../chief/tools.ts'
import type { ChiefMcpToolSpec, ChiefToolCategory } from '../../contracts/plan-to-nine.ts'
import { isSensitivityPermitted } from '../../harness/schema.ts'
import type { SensitivityLevel, SkillLoaderPort } from '../../tools/registry.ts'
import { createChiefCanvasTools } from './chief-canvas.ts'
import { proposeSourceDeclaration } from './chief-source-proposal.ts'

export function toMcpToolSchema(tool: McpShapeTool): {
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
    name: z.string().trim().min(1).max(120),
    relPath: z.string().trim().min(1).max(260),
  }).strict()
  const readSkillReference: McpShapeTool<z.infer<typeof readSkillReferenceSchema>> = {
    name: 'read_skill_reference',
    description: 'Read a Layer-3 reference document inside an installed skill directory (strictly path-traversal guarded, read-only).',
    inputSchema: readSkillReferenceSchema,
    readOnly: true,
    replay: 'safe',
    async execute(input, ctx) {
      const loader = ctx.skillLoader as (SkillLoaderPort & {
        readSkillReference?(name: string, relPath: string): Promise<string | null> | string | null
      }) | undefined
      if (!loader || typeof loader.readSkillReference !== 'function') {
        return { ok: false, error: 'SkillLoader.readSkillReference is not configured on this host' }
      }
      const content = await loader.readSkillReference(input.name, input.relPath)
      if (content === null) {
        return { ok: false, found: false, error: `Skill reference not found: ${input.name}/${input.relPath}` }
      }
      return { ok: true, found: true, name: input.name, relPath: input.relPath, content }
    },
  }

  const runSkillScriptSchema = z.object({
    name: z.string().trim().min(1).max(120),
    relPath: z.string().trim().min(1).max(260),
    args: z.array(z.string()).max(20).optional(),
    timeoutMs: z.number().int().min(500).max(30_000).optional(),
  }).strict()
  const runSkillScript: McpShapeTool<z.infer<typeof runSkillScriptSchema>> = {
    name: 'run_skill_script',
    description: 'Run a Layer-3 script inside an installed skill scripts/ directory in a sanitized subprocess.',
    inputSchema: runSkillScriptSchema,
    readOnly: false,
    replay: 'unsafe',
    async execute(input, ctx) {
      const loader = ctx.skillLoader as (SkillLoaderPort & {
        runSkillScript?(
          name: string,
          relPath: string,
          opts?: { args?: readonly string[]; timeoutMs?: number },
        ): Promise<unknown>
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
  const seen = new Set(selected.map(t => t.name))
  for (const name of [
    'query_kb',
    'query_knowledge_base',
    'write_knowledge_page',
    'harness_spawn',
    'harness_board',
    'harness_control',
    'handoff_to_agent',
    'wait',
    'run_workflow',
    'read_skill',
    'list_agent_specs',
    'define_agent',
    'delete_agent_spec',
    'invoke_subagent',
    'send_message',
  ]) {
    const tool = byName.get(name)
    if (tool && !seen.has(tool.name)) {
      selected.push(tool)
      seen.add(tool.name)
    }
  }
  for (const extra of [
    ...createChiefCanvasTools(base),
    proposeSourceDeclaration as McpShapeTool,
    readSkillReference as McpShapeTool,
    runSkillScript as McpShapeTool,
    harnessStatus as McpShapeTool,
    capsList as McpShapeTool,
    ledgerSummary as McpShapeTool,
  ]) {
    if (!seen.has(extra.name)) {
      selected.push(extra)
      seen.add(extra.name)
    }
  }
  return selected
}

function categoryForChiefTool(name: string): ChiefToolCategory {
  if (name.startsWith('app.')) return 'app_action'
  if (name === 'create_draft') return 'draft'
  if (name === 'list_matters' || name === 'list_obligations' || name === 'ledger_summary' || name === 'get_entity_status') return 'matter'
  if (name === 'list_clue_frames') return 'clue_canvas'
  if (name === 'search_events' || name === 'get_thread') return 'archive_search'
  if (name === 'query_kb' || name === 'query_knowledge_base' || name === 'manage_memory' || name === 'write_knowledge_page') return 'memory'
  if (name === 'define_agent' || name === 'delete_agent_spec') return 'author_assistant'
  if (name === 'create_app' || name === 'modify_app') return 'author_app'
  if (name === 'source_register_mcp' || name === 'propose_source_declaration') return 'author_source'
  return 'delegate'
}

export function toChiefMcpToolSpecs(tools: readonly McpShapeTool[]): readonly ChiefMcpToolSpec[] {
  return tools.map(tool => {
    const category = categoryForChiefTool(tool.name)
    const appMatch = /^app\.([^.]+)\.([^.]+)$/u.exec(tool.name)
    return {
      name: tool.name,
      category,
      description: tool.description,
      readOnly: tool.readOnly,
      ...(category === 'delegate' && !tool.readOnly ? { requiresCanDelegate: true } : {}),
      ...(appMatch ? { appBinding: { appId: appMatch[1]!, actionId: appMatch[2]! } } : {}),
      inputJsonSchema: toMcpToolSchema(tool),
    }
  })
}

export function isResourceSensitivityAllowed(
  itemSensitivity: SensitivityLevel,
  maxSensitivity: SensitivityLevel = 'normal',
): boolean {
  return isSensitivityPermitted(itemSensitivity, maxSensitivity)
}

const SENS_RANK: Record<SensitivityLevel, number> = { normal: 0, unknown: 1, l4: 2 }

export function tighterSensitivity(a?: SensitivityLevel, b?: SensitivityLevel): SensitivityLevel {
  if (!a) return b ?? 'normal'
  if (!b) return a
  return SENS_RANK[a] <= SENS_RANK[b] ? a : b
}

export function intersectAllowedTools(a?: readonly string[], b?: readonly string[]): readonly string[] | undefined {
  const aWild = !a || a.length === 0 || a.includes('*')
  const bWild = !b || b.length === 0 || b.includes('*')
  if (aWild && bWild) return undefined
  if (aWild) return b
  if (bWild) return a
  const bSet = new Set(b)
  return a.filter(t => bSet.has(t))
}

export function filterStandaloneMcpTools(
  tools: readonly McpShapeTool[],
  allowedTools?: readonly string[],
  toolsDeny?: readonly string[],
  maxSensitivity: SensitivityLevel = 'normal',
): readonly McpShapeTool[] {
  let out = tools.filter((t) => {
    const ceiling = (t as { sensitivityCeiling?: SensitivityLevel }).sensitivityCeiling
    return !ceiling || isSensitivityPermitted(ceiling, maxSensitivity)
  })
  if (allowedTools && allowedTools.length > 0 && !allowedTools.includes('*')) {
    const allowSet = new Set(allowedTools)
    out = out.filter(t => allowSet.has(t.name))
  }
  if (toolsDeny && toolsDeny.length > 0) {
    if (toolsDeny.includes('*')) return []
    const denySet = new Set(toolsDeny)
    out = out.filter(t => !denySet.has(t.name))
  }
  return out
}
