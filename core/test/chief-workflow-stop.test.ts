import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { ChiefAgent } from '../chief/agent.ts'
import { createExtendedChiefTools, registerChiefToolsInRegistry } from '../chief/tools.ts'
import { SystemClock } from '../clock.ts'
import { seedChiefSpec } from '../harness/chief-spec.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { registerHarnessToolsInRegistry } from '../harness/tools.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import type { ChatModelPort } from '../ports.ts'
import { AsyncEventQueue, RuntimeRegistry, type RuntimeEvent } from '../runtime/adapter.ts'
import { Store } from '../storage/store.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'
import { until } from './default-install.ts'

const owner = 'chief-stop-owner'

/** A real Chief turn whose workflow step has asked the owner, who has not answered yet. */
async function waitingChief(t: { after: (fn: () => unknown) => void }, limits: { turnMs: number; stepMs: number }) {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-chief-stop-'))
  const store = new Store(join(dir, 'state.sqlite'))
  const q = new AsyncEventQueue<RuntimeEvent>()
  const registry = new RuntimeRegistry()
  registry.register({
    id: 'acp:coder',
    async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_ro', 'seatbelt_rw'] } },
    async start(input) {
      const base = { sessionId: input.sessionId, runId: input.runId, runtimeId: 'acp:coder', ts: new Date().toISOString() }
      queueMicrotask(() => {
        q.push({ type: 'started', ...base })
        void input.permissionBridge?.(
          { nativeSessionId: 'n', toolCallId: 'tc1', title: 'npm test', kind: 'execute', rawInput: { command: 'npm test' }, locations: [] },
          new AbortController().signal,
        ).then(() => q.push({ type: 'completed', ...base, text: 'CODE WRITTEN', stopReason: 'end_turn' }), () => {})
      })
      return { sessionId: input.sessionId, runId: input.runId, runtimeId: 'acp:coder', sandboxTier: input.sandboxTier, nativeSessionId: 'n' }
    },
    async steer() {},
    async abort() { q.close() },
    async dispose() { q.close() },
    events() { return q },
  })
  const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 }
  let turns = 0
  const model: ChatModelPort & { firstParty: boolean } = {
    model: 'internal/chief', firstParty: true,
    async turn() {
      turns += 1
      return {
        model: 'internal/chief', latencyMs: 1, usage, text: turns === 1 ? '' : 'answer ' + turns,
        toolCalls: turns > 1 ? [] : [{ callId: 'w1', name: 'run_workflow', argumentsJson: JSON.stringify({
          mode: 'pipeline', steps: [{ id: 'a', agent: { handle: 'coder', agentSpecId: 'coder', prompt: 'write', timeoutMs: limits.stepMs } }],
        }) }],
      }
    },
  }
  const policyGate = new UnifiedPolicyGate(store.rawDb)
  const plane = new UnifiedToolPlane()
  const harness = new HarnessEngine({
    store: store.harness, policyGate, runtimeRegistry: registry, toolRegistry: plane, modelPort: model,
    runCanaryProbeOnSpawn: false, wakeupCoalesceMs: 100,
  })
  t.after(async () => {
    q.close()
    await harness.shutdownActiveExecutions()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  registerChiefToolsInRegistry(plane, createExtendedChiefTools(), () => ({
    owner, store, clock: new SystemClock(), harness, policyGate, origin: 'agent_inferred', maxSensitivity: 'normal',
  }))
  registerHarnessToolsInRegistry(plane, harness, { defaultOwner: owner })
  for (const entry of plane.policyDefaults()) {
    policyGate.upsertToolRule({ owner, scopeLevel: 'tool', targetPattern: entry.tool, effect: 'always_allow', priority: 90 })
  }
  seedChiefSpec(store.harness, owner, model.model, Date.now())
  store.harness.upsertAgentSpec({
    owner, specId: 'coder', name: 'coder', description: 'coder', model: '', role: 'custom',
    runtimeId: 'acp:coder', tools: ['*'], sandboxTier: 'seatbelt_ro',
  })
  const chief = new ChiefAgent(model, createExtendedChiefTools(), () => Date.now(), 'boot', {})
  const ctx = { owner, store, clock: new SystemClock(), origin: 'owner_local' as const, harness, policyGate }
  const stop = new AbortController()
  const ask = (question: string) => chief.ask(
    { question, requestId: question, mainConversation: true, limits: { timeoutMs: limits.turnMs }, abortSignal: stop.signal }, ctx)
  const turn = ask('have the coder write it').then(r => r.stoppedReason, (e: Error) => 'threw ' + e.message)
  await until(() => harness.listPendingApprovals().length === 1, 'the step to ask the owner', 30_000)
  // A turn that ends does so long before this; the limit only keeps a broken one from hanging the suite.
  return { stop, ask, over: () => Promise.race([turn, delay(30_000, 'still open', { ref: false })]) }
}

describe('A Chief turn whose workflow step waits for the owner', () => {
  it('ends when the owner presses stop', async (t) => {
    const fx = await waitingChief(t, { turnMs: 60_000, stepMs: 60_000 })
    fx.stop.abort()
    assert.notEqual(await fx.over(), 'still open')
  })

  it('ends at its own time limit', async (t) => {
    const fx = await waitingChief(t, { turnMs: 3_000, stepMs: 60_000 })
    assert.notEqual(await fx.over(), 'still open')
  })

  it('goes on at the step limit, and the next question is answered while the approval is still open', async (t) => {
    const fx = await waitingChief(t, { turnMs: 20_000, stepMs: 300 })
    assert.equal(await fx.over(), 'completed')
    assert.match((await fx.ask('what time is my meeting?')).answer, /answer/u)
  })
})
