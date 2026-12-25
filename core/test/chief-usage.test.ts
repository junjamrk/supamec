import assert from 'node:assert/strict'
import { it } from 'node:test'
import { bootAcpDaemon, script, type StubStep } from './acp-daemon-fixture.ts'

/** A turn as Claude Code reports it: what came from its cache is not part of its input. */
const used = (fresh: number, cached: number, out: number): StubStep => ({ op: 'usage', usage: {
  inputTokens: 10, cachedWriteTokens: fresh - 10, cachedReadTokens: cached, outputTokens: out, totalTokens: fresh + cached + out,
} })

it('what an agent re-read is kept apart from what was new, in the receipts, the briefing line and the run', async t => {
  const d = await bootAcpDaemon(t)
  for (let i = 0; i < 6; i++) await d.ask(script(used(2_400, 64_000, 300)))
  const { totals } = (await d.api('GET', '/api/models/reading/receipts?days=1')).body
  assert.deepEqual([totals.input - totals.cached, totals.output, totals.cached], [14_400, 1_800, 384_000])
  const owner = { ...totals, calls: 6, measured: 6, estimated: 0, unreported: 0, pending: 0, costUsd: null }
  const { briefCopy } = await import(new URL('../../clients/supamec-web/public/reading-notes.js', import.meta.url).href) as
    { briefCopy: (entry: unknown) => { text: string } }
  const { text } = briefCopy({ note: { kind: 'usage', day: '2026-12-25', reading: { ...owner, calls: 0, measured: 0 }, owner } })
  assert.match(text, /本人 6 次，新发 14,400、写出 1,800 Token，重读旧内容 384,000/u)

  const [run] = (await d.api('GET', '/api/harness/runs')).body.runs
  const { cockpit } = (await d.api('GET', `/api/harness/runs/${run.runId}/cockpit`)).body
  assert.deepEqual([cockpit.cost.newTokens, cockpit.cost.writtenTokens, cockpit.cost.rereadTokens], [14_400, 1_800, 384_000])
  assert.ok(cockpit.cost.usedTokens > cockpit.cost.budgetTokens)
  assert.equal(cockpit.cost.budgetExceeded, false, 'a few short questions do not use up the run')
  assert.notEqual(run.state, 'blocked')
})

it('a long turn is not cut short for what it re-read, and still is for what it sent', async t => {
  const d = await bootAcpDaemon(t)
  const long = await d.ask(script(used(20_000, 400_000, 3_000)))
  assert.equal(long.body.stoppedReason, 'completed', long.body.answer)
  assert.doesNotMatch(long.body.answer, /上限/u)
  const heavy = await d.ask(script(used(260_000, 0, 3_000)))
  assert.equal(heavy.body.stoppedReason, 'max_tokens')
  assert.match(heavy.body.answer, /上限/u)
})
