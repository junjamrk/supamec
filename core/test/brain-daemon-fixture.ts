import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { chiefSpecId } from '../harness/chief-spec.ts'
import { createSuperAgentDaemon } from '../main.ts'
import type { ReadingModels } from '../reading/models.ts'
import type { Extraction, ReadingContext } from '../reading/models.ts'
import type { Store } from '../storage/store.ts'
import { upsertPresenceCurrent } from '../storage/retention.ts'
import { loopbackClient } from './loopback.ts'

export interface ReaderCall { purpose: string, instruction: string, evidence: string, output: Extraction<unknown>['output'] }

/**
 * Core booted from `createSuperAgentDaemon` with default settings and an agent Chief (no model key).
 * Only the reader's answers are scripted; that is where the owner's own agent would run.
 */
export async function bootBrain(t: TestContext, answer: (call: ReaderCall) => unknown) {
  const stateDir = mkdtempSync(join(tmpdir(), 'supamec-brain-'))
  const calls: ReaderCall[] = []
  const daemon = createSuperAgentDaemon({ config: { stateDir, apiPort: 0, observeOnly: true } })
  const url = await daemon.start()
  t.after(async () => {
    await daemon.stop()
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const request = await loopbackClient(t)
  const harness = daemon.harness()!
  const store = (daemon.dreamEngine() as unknown as { store: Store }).store
  const { owner } = daemon.config
  const choice = { kind: 'program', id: 'claude-code', model: '' } as const
  const reader = {
    describe: () => ({ choice, local: false, judge: 'scripted', format: 'cli', available: true }),
    pool: () => ({ sourceKind: 'subscription', program: 'claude-code' }),
    quality: { feedback() {} },
    async decide() { return { status: 'unavailable', reason: 'no_reading_source' } },
    async extract(task: Extraction<unknown>, ctx: ReadingContext) {
      if (ctx.stillAllowed?.() === false) return { status: 'unavailable', reason: 'permission' }
      const call = { purpose: task.purpose, instruction: task.instruction, evidence: JSON.stringify(task.evidence), output: task.output }
      calls.push(call)
      const answers = task.output.parse(answer(call))
      return { status: 'answered', judge: 'scripted', answers, call: 'call', usage: { model: 'scripted', input: 1, output: 1, cached: 0 } }
    },
  } as unknown as ReadingModels
  const spec = harness.store.getAgentSpec(chiefSpecId(owner))!
  harness.store.upsertAgentSpec({ ...spec, runtimeId: 'acp:claude-code', model: '' })
  const api = async (path: string, init: { method?: string, body?: unknown } = {}) => {
    const response = await request(`${url}${path}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    })
    const body = await response.json() as Record<string, any>
    if (!response.ok) throw Error(`${path}: ${response.status} ${JSON.stringify(body)}`)
    return body
  }
  /** Makes the reader available, as finishing sign-in to an agent program does. */
  const connectReader = () => { store.context.services.readingModels = reader }
  /** Runs the built-in 03:00 job the way the schedule does, with the Mac idle and charging. */
  const runNightly = async () => {
    upsertPresenceCurrent(store.rawDb, { owner, idleSeconds: 3_600, charging: true, updatedAt: Date.now() })
    const routine = daemon.routineScheduler()!.listRoutines(owner).find(row => row.match?.builtin === 'dream')!
    const run = await api(`/api/routines/${routine.routineId}/run`, { body: {} })
    const failed = daemon.routineScheduler()!.listRuns(owner, routine.routineId)[0]
    if (failed?.state !== 'completed' && failed?.state !== 'idle') throw Error(JSON.stringify(failed))
    return run
  }
  return { runNightly, daemon, store, owner, harness, calls, api, connectReader, stateDir }
}
