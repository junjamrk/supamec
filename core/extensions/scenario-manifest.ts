import { z } from 'zod'
import { autonomyLevelSchema } from '../policy/autonomy.ts'
import { sessionKind } from '../sessions/model.ts'

export const scenarioTrust = z.enum(['declarative', 'trusted-worker'])

const id = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/u)
const identifier = z.string().regex(/^[a-z][a-z0-9._-]{0,79}$/u)
const label = z.string().trim().min(1).max(100).regex(/^[^\p{Cc}\p{Cf}]+$/u)
const relativePath = z.string().max(240).regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/u)
const sessionUnits = {
  superagent: 'singleton', brain: 'singleton', assistant: 'per-assistant', person: 'per-counterpart-per-source',
  group: 'per-stream', connection: 'per-connection', worktree: 'per-worktree', app: 'per-installation',
} as const satisfies Record<z.infer<typeof sessionKind>, string>
const sessionSurfaces: Readonly<Record<z.infer<typeof sessionKind>, readonly string[]>> = {
  superagent: ['builtin:chief'], brain: ['builtin:brain'], assistant: ['builtin:assistant'],
  person: ['builtin:conversation'], group: ['builtin:conversation'], connection: ['builtin:review'],
  worktree: ['builtin:worktree'], app: [],
}
const session = z.object({
  kind: sessionKind, unit: z.enum(['singleton', 'per-assistant', 'per-counterpart-per-source', 'per-stream',
    'per-connection', 'per-worktree', 'per-installation']),
  surface: z.string().max(256),
}).strict().superRefine(({ kind, surface }, ctx) => {
  if (sessionSurfaces[kind].includes(surface)) return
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
const common = z.object({
  protocol: z.literal('supamec.scenario.v1'), id: identifier, name: label,
  author: label, version: z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/u),
  description: z.string().trim().min(1).max(512),
  sources: z.object({
    reads: z.array(z.string().regex(/^[a-z][a-z0-9._-]{0,79}(?:\.\*)?$/u)).max(64),
    brings: z.array(identifier).max(64),
  }).strict(),
  sessions: z.array(session).max(8),
  assistants: z.array(z.object({ id, name: label, task: z.string().trim().min(1).max(1200) }).strict()).max(4),
  tools: z.object({ mcp: z.array(mcpServer).max(16) }).strict(),
  actions: z.array(scenarioActionSchema).max(64),
  automations: z.tuple([]),
  skills: z.array(relativePath).max(32),
}).strict()

const verification = {
  integrity: label.optional(), signature: z.string().trim().min(1).max(1024).optional(),
  publicKeyId: label.optional(), enabled: z.boolean().optional(),
}

export const scenarioManifestSchema = z.discriminatedUnion('trust', [
  common.extend({ trust: z.literal('declarative'), ...verification }),
  common.extend({ trust: z.literal('trusted-worker'), worker, ...verification }),
]).superRefine((m, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message })
  const unique = (values: readonly string[]) => new Set(values).size === values.length
  if (!unique(m.sessions.map(s => s.kind)) || !unique(m.actions.map(a => a.id)) || !unique(m.assistants.map(a => a.id)) ||
      !unique(m.skills) || !unique(m.sources.reads) || !unique(m.sources.brings)) issue('Duplicate declaration')
  if (m.sessions.some(s => s.unit !== sessionUnits[s.kind])) issue('Unknown session unit')
  if (m.actions.some(a => a.kind === 'order' && ['silent_auto', 'auto_undo'].includes(a.defaultLevel))) {
    issue('Orders require confirmation')
  }
})

export type ScenarioManifest = z.infer<typeof scenarioManifestSchema>
