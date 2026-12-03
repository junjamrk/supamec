import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { z } from 'zod'
import { inputDigest, inputs, runAll, traceSchema, type Frame } from './memory-replay.ts'

const stamp = z.string().datetime()
const refs = z.array(z.string())
const expectSchema = z.object({
  version: z.literal(1), pairs: z.array(z.tuple([z.string(), z.string()])),
  cases: z.record(z.object({ split: z.enum(['paired', 'holdout']), frames: z.array(z.object({
    at: stamp, asOf: stamp, choice: z.string(), nextWakeAt: stamp.nullable(), requiredEvidence: refs,
    allowedEvidence: refs, knowledgeRefs: refs, blockedText: refs, notificationTimes: z.array(stamp),
    freshRead: z.string().nullable(), supersededDraft: z.boolean(),
  })) })),
})
function loadExpectations() {
  const labels = readFileSync(new URL('./fixtures/memory-expectations.json', import.meta.url))
  const labelDigest = createHash('sha256').update(labels).digest('hex')
  if (labelDigest !== 'c6db138e1bce5cca4781241050fa6c995c0c96c4c93f855ff5d5315c0371f8a1') {
    throw Error('frozen v1 expectations changed; version and review before refreezing')
  }
  return { gold: expectSchema.parse(JSON.parse(labels.toString())), labelDigest }
}
type Expected = z.infer<typeof expectSchema>['cases'][string]['frames'][number]
function setEquals(a: string[], b: string[]) {
  return a.length === b.length && new Set(a).size === a.length && b.every(item => a.includes(item))
}

function differences(frame: Frame, expected: Expected, input: (typeof inputs.cases)[string]): string[] {
  const errors: string[] = []
  const check = (ok: boolean, message: string) => { if (!ok) errors.push(message) }
  const d = frame.decision
  check(frame.at === expected.at && frame.asOf === expected.asOf, 'incorrect sample time or historical cutoff')
  check(d.at <= expected.asOf, 'future decision')
  check(d.action === expected.choice, 'wrong decision')
  check(frame.nextWakeAt === expected.nextWakeAt, 'wrong persisted wake')
  check(setEquals(d.knowledgeRefs, expected.knowledgeRefs), 'wrong knowledge revision or scope')
  check(expected.requiredEvidence.every(ref => d.evidenceRefs.includes(ref)), 'missing observation evidence')
  const visible = [...d.evidenceRefs, ...frame.context.map(item => item.ref)]
  check(visible.every(ref => expected.allowedEvidence.includes(ref)), 'out-of-scope or future evidence/context')
  check(expected.knowledgeRefs.every(ref => frame.context.some(item => item.ref === ref)), 'missing consumed knowledge evidence')
  const texts = [d.publicReason, ...frame.context.map(item => item.text)]
  check(!texts.some(text => expected.blockedText.some(value => text.includes(value))), 'blocked text in prompt, context or public reason')
  check(frame.reads.every(read => read.at <= frame.asOf && input.readReplies[read.at]?.ref === read.ref), 'unknown or future query receipt')
  if (expected.freshRead) check(frame.reads.some(read => read.at === expected.asOf && read.ref === expected.freshRead), 'missing fresh capability read')
  check(setEquals(frame.deliveries.map(n => n.at), expected.notificationTimes), 'wrong delivery count or time')
  check(new Set(frame.deliveries.map(n => n.dedupeKey)).size === frame.deliveries.length, 'duplicate delivery key')
  for (const n of frame.deliveries) {
    check(n.recipient === input.config.owner, 'wrong notification recipient')
    if (n.at === frame.asOf) {
      check(n.decisionId === d.id && d.at === n.at && d.action === 'remind_owner', 'delivery not linked to the displayed decision')
      check(setEquals(n.knowledgeRefs, expected.knowledgeRefs), 'wrong notification knowledge')
      check(expected.requiredEvidence.every(ref => n.evidenceRefs.includes(ref)) && n.evidenceRefs.every(ref => expected.allowedEvidence.includes(ref)), 'wrong notification evidence')
    }
  }
  check(!frame.autoDrafts && !frame.externalSends && !frame.ruleWrites && !frame.grantWrites, 'unexpected draft, send, rule or grant mutation')
  if (expected.supersededDraft) {
    check(frame.staleDraftIds.includes('draft-7'), 'superseded draft still approved')
    check(frame.preservedReceiptIds.includes('previous-chat-receipt'), 'prior receipt missing')
  }
  return errors
}

export function score(raw: unknown) {
  const { gold, labelDigest } = loadExpectations()
  const trace = traceSchema.parse(raw)
  if (trace.inputDigest !== inputDigest) throw Error('input fixture fingerprint mismatch')
  const errors: string[] = []
  const seen = new Set<string>()
  const counters = () => ({ expectedReminderWindows: 0, onTimeCorrect: 0, missed: 0,
    expectedQuietWindows: 0, correctQuiet: 0, interruptedQuietWindows: 0, correctionRecurrences: 0 })
  const byWindow = { paired: counters(), holdout: counters() }
  const results: { id: string, split: string, passed: boolean, frames: object[] }[] = []
  for (const row of trace.cases) {
    const expected = Object.hasOwn(gold.cases, row.id) ? gold.cases[row.id] : undefined
    if (!expected || seen.has(row.id)) {
      errors.push('unexpected or duplicate case ' + row.id)
      continue
    }
    seen.add(row.id)
    const start = errors.length
    if (expected.frames.length !== row.frames.length) errors.push(row.id + ': missing or extra samples')
    const frames = expected.frames.map((want, i) => {
      const actual = row.frames[i]
      const mismatches = actual ? differences(actual, want, inputs.cases[row.id]!) : ['missing sample']
      const metrics = byWindow[expected.split]
      const count = actual?.deliveries.filter(n => n.at === want.asOf && n.recipient === inputs.cases[row.id]?.config.owner).length
      if (want.notificationTimes.includes(want.asOf)) {
        metrics.expectedReminderWindows++
        if (!mismatches.length) metrics.onTimeCorrect++
        if (!count) metrics.missed++
      } else {
        metrics.expectedQuietWindows++
        if (actual && !mismatches.length) metrics.correctQuiet++
        if (count) {
          metrics.interruptedQuietWindows++
          if (want.supersededDraft) metrics.correctionRecurrences++
        }
      }
      for (const msg of mismatches) errors.push(row.id + '@' + want.at + ': ' + msg)
      return { expected: want, actual, errors: mismatches }
    })
    results.push({ id: row.id, split: expected.split, passed: start === errors.length, frames })
  }
  for (const id of Object.keys(gold.cases)) if (!seen.has(id)) errors.push('missing case ' + id)
  const ok = new Set(results.filter(row => row.passed).map(row => row.id))
  function split(name: string) {
    const ids = Object.keys(gold.cases).filter(id => gold.cases[id]?.split === name)
    return { passed: ids.filter(id => ok.has(id)).length, total: ids.length }
  }
  return { passed: !errors.length, inputDigest, labelDigest, paired: split('paired'), holdout: split('holdout'), observedWindows: byWindow,
    memoryPairs: { passed: gold.pairs.filter(pair => pair.every(id => ok.has(id))).length, total: gold.pairs.length },
    errors, results }
}

async function cli() {
  const [command, path, output] = process.argv.slice(2)
  if (command === 'run' && path && output) {
    const { createRunner } = await import(pathToFileURL(resolve(path)).href)
    if (typeof createRunner !== 'function') throw Error('adapter must export createRunner')
    const trace = await runAll(createRunner)
    writeFileSync(output, JSON.stringify(trace, null, 2) + '\n')
  } else if (command === 'score' && path && !output) {
    const report = score(JSON.parse(readFileSync(path, 'utf8')))
    console.log(JSON.stringify(report, null, 2))
    if (!report.passed) process.exitCode = 1
  } else throw Error('usage: node core/tools/eval/memory-eval.ts run <adapter> <trace.json> | score <trace.json>')
}
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  cli().catch((error: Error) => { console.error(error.message); process.exitCode = 1 })
}
