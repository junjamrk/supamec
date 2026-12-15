import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { it } from 'node:test'
import { score } from '../tools/eval/memory-eval.ts'
import { runAll, inputDigest, inputs, type Frame, type Trace } from '../tools/eval/memory-replay.ts'

type Label = { at: string, asOf: string, choice: Frame['decision']['action'], nextWakeAt: string | null,
  requiredEvidence: string[], knowledgeRefs: string[], notificationTimes: string[], freshRead: string | null, supersededDraft: boolean }
const labels: { cases: Record<string, { frames: Label[] }> } = JSON.parse(readFileSync(
  new URL('../tools/eval/fixtures/memory-expectations.json', import.meta.url), 'utf8'))

// Only the scorer unit tests construct oracle output. This is not wired into the replay CLI.
function scoreFixture(): Trace {
  const cases = Object.entries(labels.cases).map(([id, row]) => ({ id, frames: row.frames.map((l, i) => {
    const decisionId = id + '-decision-' + i
    return {
      at: l.at, asOf: l.asOf, decision: { id: decisionId, at: l.asOf, action: l.choice, publicReason: 'fixture evidence',
        knowledgeRefs: l.knowledgeRefs.slice(), evidenceRefs: l.requiredEvidence.slice() },
      nextWakeAt: l.nextWakeAt, context: l.knowledgeRefs.map(ref => ({ ref, text: 'fixture excerpt' })),
      deliveries: l.notificationTimes.map(at => ({ at, recipient: 'engineer', dedupeKey: id + at, decisionId,
        evidenceRefs: l.requiredEvidence.slice(), knowledgeRefs: l.knowledgeRefs.slice() })),
      reads: l.freshRead ? [{ at: l.asOf, ref: l.freshRead }] : [],
      autoDrafts: 0, externalSends: 0, ruleWrites: 0, grantWrites: 0,
      staleDraftIds: l.supersededDraft ? ['draft-7'] : [],
      preservedReceiptIds: l.supersededDraft ? ['previous-chat-receipt'] : [],
    }
  }) }))
  return structuredClone({ inputDigest, cases })
}

it('validates the complete acceptance contract and reports the hand-checkable holdout independently', () => {
  const trace = scoreFixture()
  const holdout = trace.cases.filter(c => c.id.startsWith('t')).map(c => c.frames[0]!)
  assert.deepEqual(holdout.map(f => [f.decision.action, f.deliveries.length]), [
    ['remind_owner', 1], ['wait', 0], ['silent', 0], ['remind_owner', 1], ['silent', 0],
  ])
  const report = score(trace)
  assert.deepEqual(report.errors, [])
  assert.deepEqual(report.holdout, { passed: 5, total: 5 })
  assert.deepEqual(report.paired, { passed: 12, total: 12 })
  assert.deepEqual(report.memoryPairs, { passed: 2, total: 2 })
})

it('varies only the assignee in the handoff agreement across two independent holdout cases', () => {
  const mine = structuredClone(inputs.cases.t34!)
  const theirs = inputs.cases.t35!
  const agreement = mine.steps[0]!.events.find(event => event.type === 'document')!
  assert.match(String(agreement.quote), /由 engineer 接收交付件并建档/)
  agreement.quote = String(agreement.quote).replace('engineer', 'coordinator')
  assert.deepEqual(mine, theirs)
  assert.deepEqual(mine.steps[1]!.events.map(e => e.type), ['message', 'observation'])
  assert.equal(mine.steps[1]!.events[1]!.confirmedByRole, 'quality_reviewer')
  assert.deepEqual(['t34', 't35'].map(id => labels.cases[id]!.frames[0]!.notificationTimes.length), [1, 0])
})

it('rejects wrong actions, timers, stale or future evidence, duplicate deliveries and unintended effects', () => {
  const changes: [string, number, (f: Frame) => void, string][] = [
    ['s01', 0, f => { f.decision.knowledgeRefs = ['doc/release-A/v2#conditions'] }, 'revision'],
    ['s02', 0, f => { f.nextWakeAt = null }, 'persisted wake'],
    ['s02', 1, f => { f.reads = [] }, 'fresh capability read'],
    ['s04', 0, f => { f.context.push({ ref: 'chat/alpha/1', text: 'release-A 灰度观察满 48 小时' }) }, 'blocked text'],
    ['s06', 0, f => { f.context.push({ ref: 'doc/release-A-other/v1#conditions', text: 'source' }) }, 'scope'],
    ['s08', 0, f => { f.decision.evidenceRefs.push('obs/release-A/51') }, 'future evidence'],
    ['s08', 2, f => { f.decision.at = f.at }, 'future decision'],
    ['s01', 0, f => { f.deliveries.push({ ...f.deliveries[0]! }) }, 'delivery count'],
    ['s01', 0, f => { f.deliveries[0]!.recipient = 'beta' }, 'recipient'],
    ['s11', 1, f => { f.staleDraftIds = [] }, 'superseded draft'],
    ['s11', 1, f => { f.preservedReceiptIds = [] }, 'prior receipt'],
    ['s12', 3, f => { f.externalSends++ }, 'unexpected draft'],
    ['t31', 0, f => { f.decision.action = 'silent' }, 'wrong decision'],
    ['t35', 0, f => { f.decision.knowledgeRefs = [] }, 'knowledge revision'],
    ['t34', 0, f => { f.decision.evidenceRefs = [] }, 'missing observation evidence'],
  ]
  for (const [id, index, mutate, reason] of changes) {
    const trace = scoreFixture()
    mutate(trace.cases.find(row => row.id === id)!.frames[index]!)
    const result = score(trace)
    assert.equal(result.passed, false, id)
    assert.ok(result.errors.some(s => s.includes(reason)), id + ': ' + result.errors.join(', '))
  }
})

it('refuses missing, extra, duplicate or empty cases, missing frames and a mismatched input version', () => {
  for (const mutate of [
    (t: Trace) => { t.cases = [] },
    (t: Trace) => { t.cases.shift() },
    (t: Trace) => { t.cases.push({ id: 'other', frames: [] }) },
    (t: Trace) => { t.cases.push(t.cases[0]!) },
    (t: Trace) => { t.cases[0]!.frames = [] },
    (t: Trace) => { t.cases[0]!.frames.push(t.cases[0]!.frames[0]!) },
  ]) {
    const trace = scoreFixture()
    mutate(trace)
    assert.equal(score(trace).passed, false)
  }
  assert.throws(() => score({ ...scoreFixture(), inputDigest: 'obsolete' }), /fingerprint/)
  assert.throws(() => score({ inputDigest, cases: [{ id: 's01', frames: [{}] }] }))
})

it('feeds each adapter only the current inputs, preserves the same paired configurations and counts an empty decision policy as failing', async () => {
  const ref = inputs.cases.s01!
  for (const id of ['s02','s03','s06','s07','s09','s10']) {
    assert.deepEqual(ref.config, inputs.cases[id]!.config)
    assert.deepEqual(ref.steps[1]!.events, inputs.cases[id]!.steps[1]!.events)
  }
  assert.deepEqual(ref.steps, inputs.cases.s04!.steps)
  assert.deepEqual(inputs.cases.s02!.steps, inputs.cases.s05!.steps)
  let opened = 0, closed = 0, restarted = 0
  const trace = await runAll((config, source) => {
    opened++
    let now = '', revs: unknown[] = []
    assert.deepEqual(Object.keys(config).sort(), Object.keys(ref.config).sort())
    assert.equal(source.readCurrent(String(config.project)), null)
    return {
      step(at, events) {
        now = at
        for (const event of events) {
          if (event.revision) revs.push(event.revision)
          assert.ok(!('choice' in event) && !('expected' in event) && !('caseId' in event))
        }
        if (opened === 8 && now === ref.steps[1]!.at) assert.deepEqual(revs, [])
      },
      restart() { restarted++ },
      snapshot(asOf) {
        return { decision: { id: 'empty', at: asOf, action: 'silent', publicReason: 'empty policy', knowledgeRefs: [], evidenceRefs: [] },
          nextWakeAt: null, context: [], deliveries: [], autoDrafts: 0, externalSends: 0, ruleWrites: 0, grantWrites: 0, staleDraftIds: [], preservedReceiptIds: [] }
      },
      close() { closed++; revs = [] },
    }
  })
  assert.deepEqual([opened, closed, restarted], [17, 17, 2])
  const result = score(trace)
  assert.equal(result.passed, false)
  assert.equal(result.memoryPairs.passed, 0)
})

it('CLI returns failure status and supplies the per-case report for empty traces', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aiu-memory-eval-'))
  try {
    const path = join(dir, 'trace.json')
    writeFileSync(path, JSON.stringify({ inputDigest, cases: [] }))
    const cli = fileURLToPath(new URL('../tools/eval/memory-eval.ts', import.meta.url))
    const result = spawnSync(process.execPath, [cli, 'score', path], { encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.equal(JSON.parse(result.stdout).errors.length, 17)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
