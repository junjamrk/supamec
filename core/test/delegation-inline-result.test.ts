import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createExtendedChiefTools, type ChiefToolContext, type McpShapeTool } from '../chief/tools.ts'
import { SystemClock } from '../clock.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { registerHarnessToolsInRegistry } from '../harness/tools.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import type { ChatModelPort } from '../ports.ts'
import { Store } from '../storage/store.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'

const owner = 'inline-owner'

function harnessFixture(
  t: TestContext,
  childDelayMs: number,
  opts: { wakeupCoalesceMs?: number; orchestration?: boolean } = {},
) {
  const wakeupCoalesceMs = opts.wakeupCoalesceMs ?? 20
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
      if (text.includes('SLOW JOB')) await delay(500)
      return {
        model: 'internal/inline-test',
        text: text.includes('CHILD JOB')
          ? 'CHILD RESULT'
          : text.includes('SLOW JOB')
            ? 'SLOW RESULT'
            : text.includes('FAST JOB')
              ? 'FAST RESULT'
              : 'parent reply',
        toolCalls: [],
        latencyMs: 1,
        usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 },
      }
    },
  }
  const plane = opts.orchestration ? new UnifiedToolPlane() : undefined
  const policyGate = opts.orchestration ? new UnifiedPolicyGate(store.rawDb) : undefined
  const harness = new HarnessEngine({
    store: store.harness, modelPort, wakeupCoalesceMs, runCanaryProbeOnSpawn: false,
    ...(plane ? { toolRegistry: plane } : {}), ...(policyGate ? { policyGate } : {}),
  })
  t.after(async () => { await harness.shutdownActiveExecutions() })
  if (plane && policyGate) {
    registerHarnessToolsInRegistry(plane, harness, { defaultOwner: owner })
    for (const entry of plane.policyDefaults()) {
      policyGate.upsertToolRule({ owner, scopeLevel: 'tool', targetPattern: entry.tool, effect: entry.defaultPolicy, priority: -10 })
    }
  }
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

/** A workflow whose steps are the caller's own children, mixing a slow step with a fast one. */
function workflowSteps(slowFirst: boolean) {
  const slow = { id: 'slow', agent: { handle: 'slow', agentSpecId: 'child', prompt: 'SLOW JOB', timeoutMs: 8_000 } }
  const fast = { id: 'fast', agent: { handle: 'fast', agentSpecId: 'child', prompt: 'FAST JOB', timeoutMs: 8_000 } }
  return slowFirst ? [slow, fast] : [fast, slow]
}

describe('Inline workflow results', () => {
  for (const mode of ['pipeline', 'parallel'] as const) {
    for (const slowFirst of [true, false]) {
      it(`returns both step results and wakes nobody again (${mode}, slow ${slowFirst ? 'first' : 'last'})`, async (t) => {
        const fx = harnessFixture(t, 50, { wakeupCoalesceMs: 300, orchestration: true })
        const tool = fx.tool('run_workflow')
        const result = await tool.execute(
          tool.inputSchema.parse({ mode, steps: workflowSteps(slowFirst) }),
          fx.context(),
        ) as { ok?: boolean; results?: Array<{ id: string; output: unknown }> }
        assert.equal(result.ok, true)
        assert.deepEqual(
          result.results?.map(r => r.id).sort(), ['fast', 'slow'],
          'the caller must get every step result inline',
        )
        assert.ok(
          JSON.stringify(result.results).includes('SLOW RESULT')
            && JSON.stringify(result.results).includes('FAST RESULT'),
          'both step texts must reach the caller',
        )
        await delay(800)
        assert.equal(
          fx.store.harness.listEvents(fx.run.runId, { kind: 'wakeup.delivered' }).length, 0,
          'a step result returned inline must not wake the caller a second time',
        )
        assert.equal(fx.harness.listPendingWakeups(fx.parentId).length, 0)
      })
    }
  }

  it('runs every step of a long pipeline, because finished steps free the run allowance', async (t) => {
    const fx = harnessFixture(t, 0, { orchestration: true })
    const tool = fx.tool('run_workflow')
    const result = await tool.execute(
      tool.inputSchema.parse({
        mode: 'pipeline',
        steps: Array.from({ length: 7 }, (_, i) => ({
          id: `s${i}`,
          agent: { handle: `h${i}`, agentSpecId: 'child', prompt: `CHILD JOB ${i}`, timeoutMs: 5_000 },
        })),
      }),
      fx.context(),
    ) as { ok?: boolean; error?: string; results?: Array<{ id: string }> }
    assert.equal(result.ok, true, `a seven-step pipeline must finish: ${result.error ?? ''}`)
    assert.equal(result.results?.length, 7)
    assert.equal(
      fx.store.harness.listSessions({ runId: fx.run.runId }).filter(s => s.agentSpecId === 'child').length, 7,
      'each step ran as its own child of the caller',
    )
  })

  it('stops the workflow and keeps the wakeup when the caller aborts the request', async (t) => {
    const fx = harnessFixture(t, 50, { wakeupCoalesceMs: 300, orchestration: true })
    const abort = new AbortController()
    const tool = fx.tool('run_workflow')
    const call = Promise.resolve(tool.execute(
      tool.inputSchema.parse({ mode: 'pipeline', steps: workflowSteps(true) }),
      fx.context(abort.signal),
    )).then((r: unknown) => r, (e: Error) => ({ aborted: e.message }))
    await delay(120)
    abort.abort()
    const started = Date.now()
    await call
    assert.ok(Date.now() - started < 400, 'an aborted request must not keep waiting for the slow step')
    assert.ok(!fx.prompts.some(p => p.includes('FAST JOB')), 'the workflow must not start later steps after the abort')
    assert.equal(await fx.harness.waitForSessionIdle(
      fx.store.harness.listSessions({ runId: fx.run.runId }).find(s => s.agentSpecId === 'child')!.sessionId, 5_000,
    ), true)
    for (let i = 0; i < 200 && fx.store.harness.listEvents(fx.run.runId, { kind: 'wakeup.delivered' }).length === 0; i += 1) {
      await delay(20)
    }
    assert.ok(
      fx.store.harness.listEvents(fx.run.runId, { kind: 'wakeup.delivered' }).length >= 1,
      'an abandoned step result must still reach the caller by wakeup',
    )
  })
})
