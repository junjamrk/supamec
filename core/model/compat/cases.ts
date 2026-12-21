import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { ModelRequest } from '../../ports.ts'

/**
 * A compatibility case is one real production request (exact instructions, context and output
 * schema) plus the output of the model that served it. Cases are captured locally from normal
 * sensitivity traffic only and kept as a bounded rolling window per prompt version.
 */
export const compatCaseSchema = z.object({
  id: z.string().min(1),
  purpose: z.enum(['classify', 'decision', 'knowledge', 'chief', 'draft', 'rule']),
  promptVersion: z.string().min(1),
  schemaName: z.string().min(1),
  instructions: z.string(),
  context: z.string(),
  jsonSchema: z.record(z.unknown()),
  reference: z.unknown(),
  referenceModel: z.string(),
  capturedAt: z.number().int().nonnegative(),
}).strict()
export type CompatCase = z.infer<typeof compatCaseSchema>

const MAX_CASES_PER_PROMPT = 40

function promptDir(root: string, req: Pick<ModelRequest<unknown>, 'purpose' | 'promptVersion' | 'schemaName'>) {
  const key = createHash('sha256').update(JSON.stringify([req.purpose, req.promptVersion, req.schemaName])).digest('hex').slice(0, 16)
  return join(root, `${req.purpose}-${key}`)
}

export function captureCompatCase<T>(root: string, req: ModelRequest<T>, output: T, model: string, nowMs: number): void {
  if (req.sensitivity !== 'normal') return
  const dir = promptDir(root, req)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const id = createHash('sha256').update(JSON.stringify([req.instructions, req.context])).digest('hex').slice(0, 24)
  const record: CompatCase = {
    id, purpose: req.purpose, promptVersion: req.promptVersion, schemaName: req.schemaName,
    instructions: req.instructions, context: req.context,
    jsonSchema: zodToJsonSchema(req.output, { target: 'jsonSchema7', $refStrategy: 'none' }) as Record<string, unknown>,
    reference: output, referenceModel: model, capturedAt: nowMs,
  }
  const tmp = join(dir, `.${randomUUID()}`)
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 })
  renameSync(tmp, join(dir, `${id}.json`))
  const files = readdirSync(dir).filter(f => f.endsWith('.json'))
  if (files.length <= MAX_CASES_PER_PROMPT) return
  files.map(f => ({ f, t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => a.t - b.t)
    .slice(0, files.length - MAX_CASES_PER_PROMPT).forEach(({ f }) => rmSync(join(dir, f), { force: true }))
}

export function loadCompatCases(root: string): CompatCase[] {
  const out: CompatCase[] = []
  let dirs: string[]
  try { dirs = readdirSync(root) } catch { return out }
  for (const dir of dirs) {
    let files: string[]
    try { files = readdirSync(join(root, dir)).filter(f => f.endsWith('.json')) } catch { continue }
    for (const file of files) {
      try { out.push(compatCaseSchema.parse(JSON.parse(readFileSync(join(root, dir, file), 'utf8')))) } catch { /* skip corrupt case */ }
    }
  }
  return out.sort((a, b) => a.capturedAt - b.capturedAt)
}

export function compatReportPath(stateDir: string, model: string): string {
  return join(stateDir, 'model-compat', 'reports', `${model.replace(/[^\w.-]+/gu, '_')}.json`)
}

/** Tier recorded by the last compatibility run for `model`, if one was run. */
export function readCompatTier(stateDir: string, model: string): 'certified' | 'degraded' | 'unsupported' | undefined {
  if (!model) return undefined
  try {
    const report = JSON.parse(readFileSync(compatReportPath(stateDir, model), 'utf8')) as { tier?: unknown }
    return report.tier === 'certified' || report.tier === 'degraded' || report.tier === 'unsupported' ? report.tier : undefined
  } catch {
    return undefined
  }
}
