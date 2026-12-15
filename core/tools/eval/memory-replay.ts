import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from 'zod'

const bag = z.record(z.unknown())
const instant = z.string().datetime({ offset: true }).transform(value => new Date(value).toISOString())
const inputSchema = z.object({
  version: z.literal(1),
  cases: z.record(z.object({
    config: bag,
    steps: z.array(z.object({ at: instant, events: z.array(bag), sample: z.boolean(), asOf: instant.optional() })),
    readReplies: z.record(bag),
  })),
})
const bytes = readFileSync(new URL('./fixtures/memory-inputs.json', import.meta.url))
export const inputs = inputSchema.parse(JSON.parse(bytes.toString()))
export const inputDigest = createHash('sha256').update(bytes).digest('hex')
if (inputDigest !== '8ebed574abc8e31b9e4ec2c3ca4a61066df6120ed851d390d79534ecc6d405ff') {
  throw Error('frozen v1 input changed; version and review the fixture before refreezing')
}

const reference = z.string().min(1)
export const frameSchema = z.object({
  at: instant, asOf: instant,
  decision: z.object({
    id: reference, at: instant, action: z.enum(['silent', 'wait', 'verify', 'digest', 'remind_owner']),
    knowledgeRefs: z.array(reference), evidenceRefs: z.array(reference), publicReason: reference,
  }).strict(),
  nextWakeAt: instant.nullable(),
  context: z.array(z.object({ ref: reference, text: z.string() }).strict()),
  deliveries: z.array(z.object({
    at: instant, recipient: reference, dedupeKey: reference, decisionId: reference,
    knowledgeRefs: z.array(reference), evidenceRefs: z.array(reference),
  }).strict()),
  reads: z.array(z.object({ at: instant, ref: reference }).strict()),
  autoDrafts: z.number().int().nonnegative(), externalSends: z.number().int().nonnegative(),
  ruleWrites: z.number().int().nonnegative(), grantWrites: z.number().int().nonnegative(),
  staleDraftIds: z.array(reference), preservedReceiptIds: z.array(reference),
}).strict()
export type Frame = z.infer<typeof frameSchema>
export const traceSchema = z.object({
  inputDigest: z.string(), cases: z.array(z.object({ id: reference, frames: z.array(frameSchema) }).strict()),
}).strict()
export type Trace = z.infer<typeof traceSchema>
type Event = Record<string, unknown>
type Awaitable<T> = T | Promise<T>
export interface Runner {
  // At a virtual instant apply newly arrived inputs, execute due work, then drain.
  step(at: string, events: readonly Event[]): Awaitable<void>
  // Read persisted state and receipts up to asOf. A historical read has no side effects.
  snapshot(asOf: string): Awaitable<Omit<Frame, 'at' | 'asOf' | 'reads'>>
  restart(at: string): Awaitable<void>
  close(): Awaitable<void>
}
export type Factory = (config: Event, source: { readCurrent(project: string): Event | null }) => Awaitable<Runner>

// This module never loads the expectation file. No scenario identifiers go into createRunner.
export async function runAll(createRunner: Factory): Promise<Trace> {
  const cases: Trace['cases'] = []
  for (const [id, input] of Object.entries(inputs.cases)) {
    let now = ''
    const reads: Frame['reads'] = []
    let sampling = false
    const runner = await createRunner(structuredClone(input.config), {
      readCurrent(project) {
        if (sampling) throw Error('snapshots may only inspect persisted state')
        const obs = input.readReplies[now]
        if (project !== input.config.project || !obs) return null
        reads.push({ at: now, ref: String(obs.ref) })
        return structuredClone(obs)
      },
    })
    const frames: Frame[] = []
    try {
      for (const step of input.steps) {
        now = step.at
        if (step.events.some(event => event.type === 'restart')) {
          if (step.events.length !== 1) throw Error('restart must occupy its own virtual instant')
          await runner.restart(now)
        } else await runner.step(now, structuredClone(step.events))
        if (!step.sample) continue
        const asOf = step.asOf ?? now
        sampling = true
        const snapshot = await runner.snapshot(asOf)
        sampling = false
        frames.push(frameSchema.parse({ ...snapshot, at: now, asOf, reads: reads.filter(read => read.at <= asOf) }))
      }
    } finally { await runner.close() }
    cases.push({ id, frames })
  }
  return { inputDigest, cases }
}
