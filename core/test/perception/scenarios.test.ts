import assert from 'node:assert/strict'
import test from 'node:test'
import { runMatchingScenario } from './eval/gray-zone.ts'
import { runGoldChaosBenchmark } from './eval/gold-chaos-suite.ts'

test('Gold Chaos scenarios retain decisions, commitments, focus and audience boundaries', async () => {
  await runGoldChaosBenchmark()
})

test('one recorded reading links the target PR and rejects its distractor', async () => {
  const recordedResult = await runMatchingScenario()
  assert.equal(recordedResult.calls, 1)
  assert.equal(recordedResult.before, 3)
  assert.equal(recordedResult.after, 2)
  assert.equal(recordedResult.linkedTargetPr, true, 'Target keepalive PR #502 must be linked')
  assert.equal(recordedResult.rejectedDistractorPr, true, 'Distractor billing PR #501 must be excluded')
})
