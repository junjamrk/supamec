import { readMecEnv } from '../bootstrap/legacy-compat.ts'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SystemClock, type Clock } from '../clock.ts'
import { createEngine } from '../main.ts'
import { Store } from '../storage/store.ts'
import type { PersonalPolicy } from '../personal/agent.ts'
import type { Claim } from '../knowledge/select.ts'

const owner = 'fixture-engineer'
const project = 'synthetic-handoff'
const subject = 'receiver-after-signoff'
const entity = 'handoff/bench-unit'
const now = Date.parse('2031-05-19T10:07:00Z')
const agreed = Date.parse('2031-05-19T09:14:00Z')
const observed = 'fixture/quality/signoff-18'
const goal = 'fixture/owner/track-handoff'

function canRead(claim: Claim): boolean {
  return claim.owner === owner && claim.project === project && claim.readers.includes(owner)
}

const policy: PersonalPolicy = { knowledgeEnabled: true, canRead,
  settings: () => ({ version: 'fixture-private-v1', privateEnabled: true }), readSource: async () => null }

async function seed(path: string) {
  const store = new Store(path)
  try {
    store.personal.remember({ owner, project, subject, id: 'fixture/handoff-agreement',
      revision: 1, supersedes: null, status: 'accepted', authority: 'project_decider', value: owner,
      validFrom: agreed, validTo: null, readers: [owner],
      source: { kind: 'document', ref: 'fixture/handoff-sheet', version: 'v1', anchor: 'receiver' } }, agreed)
    store.personal.create({ owner, project, subject, entity, id: 'fixture/track-signoff', goalRef: goal,
      predicate: { kind: 'assignee' }, requires: { 'quality.signed': true, 'quality.role': 'reviewer' } }, agreed)
    store.personal.observe({ owner, project, entity, ref: observed, observedAt: now,
      recordedAt: now, checkedAt: null, freshUntil: now + 300_000, closed: false,
      measures: { 'quality.signed': true, 'quality.role': 'reviewer' } })
    await store.personal.run(owner, now, policy)
    const page = store.personal.inbox.page(owner)
    if (page.items.length !== 1 || !page.items[0]!.evidenceRefs.includes(observed)) throw Error('Synthetic handoff did not yield its private notice')
  } finally { store.close() }
}

function portArgument(args: string[]) {
  if (!args.length) return 0
  const raw = args.length === 2 && args[0] === '--port' ? args[1] :
    args.length === 1 && args[0]?.startsWith('--port=') ? args[0].slice('--port='.length) : undefined
  if (!raw || !/^\d+$/.test(raw) || Number(raw) > 65535) throw Error('Usage: personal-fixture.ts [--port 0..65535]')
  return Number(raw)
}

async function main() {
  const port = portArgument(process.argv.slice(2))
  const token = readMecEnv(process.env, 'MEC_CORE_TOKEN')
  if (!token?.trim()) throw Error('The launcher must supply MEC_CORE_TOKEN in the environment')
  const dir = mkdtempSync(join(tmpdir(), 'aiu-personal-fixture-'))
  const path = join(dir, 'core.sqlite')
  const wall = new SystemClock(), started = performance.now()
  const clock: Clock = {
    now: () => new Date(now + Math.floor(performance.now() - started)),
    schedule: (delay, task) => wall.schedule(delay, task),
  }
  const engine = createEngine({ connectors: {}, capabilities: [], dbPath: path, apiPort: port,
    clock, personalWorker: {owner,policy}, personalAccess: {
      knowledge: {canRead, canCorrect:canRead, canViewWatch:id => id === 'fixture/track-signoff'},
      owner, token, canView: (decision, evidence) => decision.owner === owner && decision.project === project &&
        evidence.claims.every(canRead) && evidence.observation?.owner === owner && evidence.observation.project === project,
    } })
  const stopping = new AbortController()
  const stop = () => stopping.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    await seed(path)
    if (stopping.signal.aborted) return
    const url = await engine.start()
    if (stopping.signal.aborted) return
    const stopped = once(stopping.signal, 'abort')
    process.stdout.write(url + '\n')
    await stopped
  } finally {
    try { await engine.stop() }
    finally {
      rmSync(dir, { recursive: true, force: true })
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
  }
}

main().catch(error => { process.stderr.write((error instanceof Error ? error.message : 'Fixture failed') + '\n'); process.exitCode = 1 })
