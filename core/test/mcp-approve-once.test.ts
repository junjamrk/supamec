import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { SystemClock } from '../clock.ts'
import { HarnessFacade } from '../harness/facade.ts'
import { assertApprovalForTool } from '../mcp/client-hub/security-and-schema.ts'
import { createCoreMcpServer } from '../mcp/server/core-server.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { registerSkillTools, type SkillLoader } from '../skills/loader.ts'
import { Store } from '../storage/store.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'

const owner = 'approve-once-owner'

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-approve-once-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const counters = { skill: 0, hub: 0 }
  const loader = {
    runSkillScript: () => { counters.skill += 1; return { ok: true, stdout: 'ran' } },
    isToolAllowed: () => true,
  } as unknown as SkillLoader
  const plane = new UnifiedToolPlane()
  registerSkillTools(plane, loader)
  const hubTool = { name: 'mcp.tracker.create_ticket', serverId: 'tracker', readOnly: false, requiresApproval: true }
  plane.register({
    name: hubTool.name, description: 'Create a ticket on a connected MCP server',
    inputSchema: z.object({ title: z.string() }), readOnly: false, replay: 'unsafe', toolKind: 'write',
    connector: 'tracker', source: 'mcp:tracker', category: 'external_write',
    defaultPolicy: 'require_approval', sandboxRequirement: 'in_process_safe',
    execute: (input, ctx) => {
      assertApprovalForTool(hubTool, input as Record<string, unknown>, {
        taintTags: ctx.taintTags, policyGate: ctx.policyGate, owner: ctx.owner, enforceApproval: true,
      })
      counters.hub += 1
      return { ok: true }
    },
  })
  const policyGate = new UnifiedPolicyGate(store.rawDb)
  for (const entry of plane.policyDefaults()) {
    policyGate.upsertToolRule({ owner, scopeLevel: 'tool', targetPattern: entry.tool, effect: entry.defaultPolicy, priority: -10 })
  }
  const harness = new HarnessFacade({ store: store.harness, policyGate, toolRegistry: plane, runCanaryProbeOnSpawn: false })
  t.after(async () => { await harness.shutdownActiveExecutions() })
  store.harness.upsertAgentSpec({
    owner, specId: 'lead', name: 'lead', description: 'lead', model: 'internal/default',
    role: 'custom', runtimeId: 'internal', tools: ['*'], sandboxTier: 'seatbelt_rw',
  })
  const { run, rootSession } = harness.startRun({
    owner, title: 'approve once', rootSession: { agentSpecId: 'lead', role: 'coordinator', cwd: dir },
  })
  const handle = createCoreMcpServer({
    owner, store, clock: new SystemClock(), harness, policyGate, toolPlane: plane, skillLoader: loader,
    allowedTools: ['*'], binding: { sessionId: rootSession!.sessionId, runId: run.runId },
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'approve-once-client', version: '1.0.0' })
  await handle.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(async () => { await client.close(); await handle.close() })

  const resolveNextApproval = async (approved: boolean) => {
    let pending = harness.listPendingApprovals(run.runId)[0]
    for (let i = 0; i < 200 && !pending; i += 1) {
      await delay(10)
      pending = harness.listPendingApprovals(run.runId)[0]
    }
    assert.ok(pending, 'the owner must see a pending approval')
    await harness.resolvePendingApproval(pending.sessionId, {
      approved, approvalId: pending.approvalId, resumeAfterApprove: approved,
    })
    return pending.approvalId
  }
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 20_000 })
    return JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as { ok?: boolean; error?: string }
  }
  return { store, harness, counters, call, resolveNextApproval }
}

describe('Approve once over MCP', () => {
  it('runs a skill script and a connected MCP write exactly once after a single approval', async (t) => {
    const fx = await fixture(t)
    for (const [name, args, counter] of [
      ['run_skill_script', { name: 'demo', relPath: 'scripts/a.sh' }, 'skill'],
      ['mcp.tracker.create_ticket', { title: 'hi' }, 'hub'],
    ] as const) {
      const pending = fx.call(name, args)
      await fx.resolveNextApproval(true)
      assert.deepEqual(await pending, { ok: true, ...(counter === 'skill' ? { stdout: 'ran' } : {}) })
      assert.equal(fx.counters[counter], 1, `${name} must run exactly once`)
    }
  })

  it('asks again for the next identical call and runs nothing when the owner declines', async (t) => {
    const fx = await fixture(t)
    const args = { name: 'demo', relPath: 'scripts/a.sh' }
    const first = fx.call('run_skill_script', args)
    await fx.resolveNextApproval(true)
    assert.equal((await first).ok, true)

    const second = fx.call('run_skill_script', args)
    await fx.resolveNextApproval(false)
    const result = await second
    assert.equal(result.ok, false)
    assert.equal(fx.counters.skill, 1, 'a declined repeat of the same call must not reuse the earlier approval')
  })
})
