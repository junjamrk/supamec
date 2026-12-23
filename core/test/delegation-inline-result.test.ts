import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createExtendedChiefTools, type ChiefToolContext, type McpShapeTool } from '../chief/tools.ts'
import { SystemClock } from '../clock.ts'
import { HarnessEngine } from '../harness/engine.ts'
import type { ChatModelPort } from '../ports.ts'
import { Store } from '../storage/store.ts'

const owner = 'inline-owner'

function harnessFixture(t: TestContext, childDelayMs: number) {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-inline-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const prompts: string[] = []
  const modelPort: ChatModelPort = {
    model: 'internal/inline-test',
    async turn(req) {
      const text = req.messages.map(m => ('content' in m ? String(m.content) : '')).join('\n')
      prompts.push(text)
      if (text.includes('CHILD JOB')) await delay(childDelayMs)
      return {
        model: 'internal/inline-test',
        text: text.includes('CHILD JOB') ? 'CHILD RESULT' : 'parent reply',
        toolCalls: [],
        latencyMs: 1,
        usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 },
      }
    },
  }
  const harness = new HarnessEngine({ store: store.harness, modelPort, wakeupCoalesceMs: 20, runCanaryProbeOnSpawn: false })
  t.after(async () => { await harness.shutdownActiveExecutions() })
  store.harness.upsertAgentSpec({
    owner, specId: 'child', name: 'child', description: 'child helper', model: 'internal/inline-test',
    role: 'custom', runtimeId: 'internal', tools: ['*'], sandboxTier: 'seatbelt_rw',
  })
  const { run, rootSession } = harness.startRun({
    owner, title: 'inline', rootSession: { runtimeId: 'internal', role: 'chief_coordinator', cwd: dir },
  })
  const context = (signal?: AbortSignal): ChiefToolContext => ({
    owner, store, clock: new SystemClock(), origin: 'owner_local', harness,
    runId: run.runId, sessionId: rootSession!.sessionId, ...(signal ? { signal } : {}),
  })
  const tool = (name: string): McpShapeTool => createExtendedChiefTools().find(t2 => t2.name === name)!
  return { store, harness, run, parentId: rootSession!.sessionId, prompts, context, tool, dir }
}

describe('Inline delegation results', () => {
  it('keeps a helper result deliverable when the caller stops waiting mid-flight', async (t) => {
    const fx = harnessFixture(t, 600)
    const abort = new AbortController()
    const tool = fx.tool('invoke_subagent')
    const call = tool.execute(
      tool.inputSchema.parse({ specId: 'child', prompt: 'CHILD JOB', waitForResultMs: 5_000 }),
      fx.context(abort.signal),
    )
    await delay(80)
    abort.abort()
    await call
    const child = fx.store.harness.listSessions({ runId: fx.run.runId }).find(s => s.agentSpecId === 'child')!
    assert.equal(await fx.harness.waitForSessionIdle(child.sessionId, 5_000), true)
    assert.equal(fx.store.harness.getSession(child.sessionId)!.summary, 'CHILD RESULT')

    for (let i = 0; i < 200 && fx.store.harness.listEvents(fx.run.runId, { kind: 'wakeup.delivered' }).length === 0; i += 1) {
      await delay(20)
    }
    assert.ok(
      fx.store.harness.listEvents(fx.run.runId, { kind: 'wakeup.delivered' }).length >= 1,
      'an abandoned inline wait must leave the child_completed wakeup for normal delivery',
    )
    assert.ok(
      fx.prompts.some(p => p.includes('CHILD RESULT')),
      'the caller must still be told about the result it stopped waiting for',
    )
  })

  it('does not steer the caller again with a result harness_spawn already returned inline', async (t) => {
    const fx = harnessFixture(t, 50)
    const tool = fx.tool('harness_spawn')
    const result = await tool.execute(
      tool.inputSchema.parse({ specId: 'child', prompt: 'CHILD JOB', waitForResultMs: 5_000 }),
      fx.context(),
    ) as { sessions?: Array<{ summary?: string }> }
    assert.equal(result.sessions?.[0]?.summary, 'CHILD RESULT')
    await delay(200)
    assert.equal(fx.store.harness.listEvents(fx.run.runId, { kind: 'wakeup.delivered' }).length, 0)
    assert.equal(fx.harness.listPendingWakeups(fx.parentId).length, 0)
  })

  it('consumes the wakeup only when the inline result actually reached the caller', async (t) => {
    const fx = harnessFixture(t, 50)
    const tool = fx.tool('invoke_subagent')
    const result = await tool.execute(
      tool.inputSchema.parse({ specId: 'child', prompt: 'CHILD JOB', waitForResultMs: 5_000 }),
      fx.context(),
    ) as { summary?: string }
    assert.equal(result.summary, 'CHILD RESULT')
    await delay(200)
    assert.equal(fx.store.harness.listEvents(fx.run.runId, { kind: 'wakeup.delivered' }).length, 0)
    assert.equal(fx.harness.listPendingWakeups(fx.parentId).length, 0)
  })
})
