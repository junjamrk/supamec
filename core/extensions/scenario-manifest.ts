import { z } from 'zod'
import { autonomyLevelSchema } from '../policy/autonomy.ts'
import { validSchedule } from '../proactivity/scheduler/cron.ts'
import { automationPlanSchema } from '../proactivity/automation-plan.ts'
import { sessionKind } from '../sessions/model.ts'

export const scenarioTrust = z.enum(['data', 'declarative', 'sandboxed-ui', 'trusted-worker'])

const id = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/u)
const identifier = z.string().regex(/^[a-z][a-z0-9._-]{0,79}$/u)
const label = z.string().trim().min(1).max(100).regex(/^[^\p{Cc}\p{Cf}]+$/u)
const field = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u).refine(value => value !== '__proto__')
const relativePath = z.string().max(240).regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/u)
const predicate = z.object({
  field, equals: z.union([z.string().max(256), z.number().finite(), z.boolean()]),
}).strict()
const observation = z.object({
  protocol: z.literal('observation.v1'),
  pollIntervalMs: z.number().int().min(10_000).max(86_400_000),
}).strict()
const sessionUnits = {
  superagent: 'singleton', brain: 'singleton', assistant: 'per-assistant', person: 'per-counterpart-per-source',
  group: 'per-stream', connection: 'per-connection', worktree: 'per-worktree', app: 'per-installation',
} as const satisfies Record<z.infer<typeof sessionKind>, string>
export const appSurfaces = Object.freeze(['builtin:feed', 'builtin:review'])
const sessionSurfaces: Readonly<Record<z.infer<typeof sessionKind>, readonly string[]>> = {
  superagent: ['builtin:chief'], brain: ['builtin:brain'], assistant: ['builtin:assistant'],
  person: ['builtin:conversation'], group: ['builtin:conversation'], connection: ['builtin:review'],
  worktree: ['builtin:worktree'], app: appSurfaces,
}
const session = z.object({
  kind: sessionKind, unit: z.enum(['singleton', 'per-assistant', 'per-counterpart-per-source', 'per-stream',
    'per-connection', 'per-worktree', 'per-installation']),
  surface: z.string().max(256),
}).strict().superRefine(({ kind, surface }, ctx) => {
  if (sessionSurfaces[kind].includes(surface) || (kind === 'app' && surface.startsWith('ui://'))) return
  const name = /^builtin:[a-z0-9-]{1,64}$/u.test(surface) ? surface : 'this surface'
  ctx.addIssue({ code: 'custom', path: ['surface'], message: 'No renderer for ' + name + ' in ' + kind + ' sessions' })
})
export const scenarioActionSchema = z.object({
  id: identifier, audience: z.literal('from-session'), defaultLevel: autonomyLevelSchema,
  kind: z.enum(['reply', 'review', 'order', 'local_work']), delivery: z.enum(['source', 'simulation']),
}).strict()
const worker = z.object({
  kind: z.enum(['connector', 'capability', 'recognizer', 'memory', 'tool', 'pack']),
  entrypoint: relativePath,
  permissions: z.array(label).max(64),
  hooks: z.array(z.enum(['beforeToolCall', 'afterToolCall', 'onEventIngested',
    'onSessionCompleted', 'beforeDraftSubmit'])).max(5).optional(),
  engineVersion: label.optional(),
}).strict()
const mcpServer = z.object({
  command: z.string().trim().min(1).max(1024),
  args: z.array(z.string().max(4096)).max(64).default([]),
  sandbox: z.enum(['seatbelt', 'srt']).optional(),
  permissions: z.array(label).max(64),
}).strict()
const scheduledAssistant = automationPlanSchema.extend({
  id, title: label, by: id,
  when: z.object({
    kind: z.literal('cron'), scheduleExpr: z.string().trim().min(1).max(120),
    timeZone: z.string().trim().min(1).max(80),
  }).strict().refine(when => validSchedule(when.scheduleExpr, when.timeZone), 'Invalid automation schedule'),
  origin: z.literal('pack'), instructions: z.string().trim().min(1).max(4000),
  runsIn: z.object({ kind: z.literal('new') }).strict(),
  resultsTo: z.object({ session: z.boolean(), briefing: z.boolean() }).strict(),
  silentWhenIdle: z.boolean().default(true),
})

const common = z.object({
  protocol: z.literal('supamec.scenario.v1'), id: identifier, name: label,
  author: label, version: z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/u),
  description: z.string().trim().min(1).max(512),
  sources: z.object({
    reads: z.array(z.string().regex(/^[a-z][a-z0-9._-]{0,79}(?:\.\*)?$/u)).max(64),
    brings: z.array(identifier).max(64), observation: observation.optional(),
  }).strict(),
  sessions: z.array(session).max(8),
  assistants: z.array(z.object({
    id, name: label, task: z.string().trim().min(1).max(1200),
    after: z.array(id).max(3).optional(), when: predicate.optional(), route: field.optional(),
  }).strict()).max(4),
  tools: z.object({ mcp: z.array(mcpServer).max(16) }).strict(),
  actions: z.array(scenarioActionSchema).max(64),
  automations: z.array(scheduledAssistant).max(16),
  skills: z.array(relativePath).max(32),
  memory: z.object({ recent: z.number().int().min(1).max(8) }).strict().optional(),
  acceptance: predicate.extend({ agent: id }).strict().optional(),
  maxRunsPerHour: z.number().int().min(1).max(240).optional(),
  learning: z.object({
    feature: field, allowed: z.array(field).min(2).max(32), fallback: field,
    autoBatchSize: z.number().int().min(3).max(64).optional(),
  }).strict().optional(),
  workflow: z.object({ capability: id, transfer: z.boolean().optional() }).strict().optional(),
}).strict()

const verification = {
  integrity: label.optional(), signature: z.string().trim().min(1).max(1024).optional(),
  publicKeyId: label.optional(), enabled: z.boolean().optional(),
}

export const scenarioManifestSchema = z.discriminatedUnion('trust', [
  common.extend({ trust: z.literal('data') }),
  common.extend({ trust: z.literal('declarative'), ...verification }),
  common.extend({
    trust: z.literal('sandboxed-ui'),
    ui: z.object({ resource: z.string().max(256), html: z.string().min(1).max(256_000) }).strict(),
  }),
  common.extend({ trust: z.literal('trusted-worker'), worker, ...verification }),
]).superRefine((m, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message })
  const unique = (values: readonly string[]) => new Set(values).size === values.length
  if (!unique(m.sessions.map(s => s.kind)) || !unique(m.actions.map(a => a.id)) ||
      !unique(m.skills) || !unique(m.sources.reads) || !unique(m.sources.brings)) issue('Duplicate declaration')
  for (const s of m.sessions) {
    if (s.unit !== sessionUnits[s.kind]) issue('Unknown session unit')
    if (s.surface.startsWith('ui://') && (m.trust !== 'sandboxed-ui' || m.ui.resource !== s.surface)) {
      issue('Undeclared surface')
    }
  }
  if (m.trust === 'sandboxed-ui' && (m.ui.resource !== `ui://${m.id}/index.html` ||
      !m.sessions.some(s => s.surface === m.ui.resource))) issue('Invalid UI resource')
  if (m.trust === 'data' && (m.actions.length || m.skills.length || m.automations.length)) {
    issue('Data-only scenarios cannot declare executable capabilities')
  }
  if ((m.trust === 'data' || m.trust === 'sandboxed-ui') && m.tools.mcp.length) issue('MCP requires a host grant')
  if (m.actions.some(a => a.kind === 'order' && ['silent_auto', 'auto_undo'].includes(a.defaultLevel))) {
    issue('Orders require confirmation')
  }
  const seen = new Set<string>()
  for (const a of m.assistants) {
    if (seen.has(a.id)) issue('Duplicate agent id')
    if (a.route && (!m.workflow || !m.learning?.allowed.includes(a.route))) issue('Unknown workflow route')
    if (a.after?.some(dep => !seen.has(dep)) || !unique(a.after ?? [])) issue('Dependencies must be unique earlier agents')
    seen.add(a.id)
  }
  if (!unique(m.automations.map(a => a.id))) issue('Duplicate automation id')
  if (m.automations.some(a => !seen.has(a.by))) issue('Unknown automation assistant')
  if (m.automations.length && !m.sources.observation) issue('Scheduled assistants require an installation')
  if (m.acceptance && !seen.has(m.acceptance.agent)) issue('Missing acceptance agent')
  if (m.learning?.autoBatchSize && !m.workflow) issue('Automatic evaluation requires host verification')
  if (m.workflow && (!m.acceptance || !m.learning || m.acceptance.equals !== true ||
    m.assistants.some(a => a.when || a.id === m.acceptance?.agent && a.route) ||
    m.assistants.length > (m.maxRunsPerHour ?? 10))) issue('Invalid host workflow')
  if (m.learning && (m.learning.feature === 'decision' || !m.acceptance || !m.learning.allowed.includes(m.learning.fallback) ||
      !unique(m.learning.allowed))) issue('Invalid decision contract')
})

export type ScenarioManifest = z.infer<typeof scenarioManifestSchema>
export type ScenarioAction = z.infer<typeof scenarioActionSchema>
export type CatalogScenario = Extract<ScenarioManifest, { trust: 'data' | 'sandboxed-ui' | 'declarative' }> & {
  sources: { observation: z.infer<typeof observation> }
}
export const catalogScenarioSchema = scenarioManifestSchema.refine((m): m is CatalogScenario =>
  m.trust !== 'trusted-worker' && !!m.sources.observation && id.safeParse(m.id).success &&
  m.actions.every(action => action.delivery === 'simulation') &&
  m.sessions.length === 1 && m.sessions[0]?.kind === 'app' && !m.tools.mcp.length &&
  !m.sources.reads.length && !m.sources.brings.length && !m.skills.length,
'Catalog scenarios must use a single installation, isolated observations and host capabilities')
