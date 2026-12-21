import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { isolate } from './core.mjs'

if (process.argv[2] === '--receipt-peer') {
  await receiptPeer()
} else {
  await withDemo(['--verify-sources'], checkDemo)
  await checkReceipts()
}

async function checkDemo({ api, command, workspace }) {
  const ledger = async () => (await api('models/usage?days=7')).items.filter(row => row.purpose === 'assistant')
  const launch = async (specId, prompt) => {
    const { run } = await api('harness/runs', 'POST', { title: 'ACP usage' })
    const path = 'harness/runs/' + run.runId
    const { session } = await api(path + '/agents', 'POST', { specId, prompt, autoStart: true })
    return { path, sessionId: session.sessionId }
  }
  const done = ({ path, sessionId }, marker) => until(async () => {
    const current = (await api(path)).sessions.find(s => s.sessionId === sessionId)
    return current.state === 'waiting' && !current.hasLiveExec && current.summary?.includes(marker)
  }, 'completed ACP response')
  assert.deepEqual(await ledger(), [])
  const first = await launch('demo-researcher', 'Check version A')
  await done(first, 'Check version A')
  const [row] = await ledger()
  assert(row, 'A completed session/prompt needs a usage record')
  assert.equal(row.session, first.sessionId)
  assert.equal(row.model, 'fixture-a')
  assert.equal(row.origin, 'owner')
  assert.equal(row.program, 'demo-opencode')
  assert.equal(row.provider, 'acp')
  assert.equal(row.sourceKind, 'subscription')
  assert.equal(row.outcome, 'ok')
  assert.equal(row.measurement, 'unreported')
  assert.equal(row.costUsd, null)
  console.log('PASS a completed ACP prompt is attributed to the owner and program with no invented usage')

  await api('harness/sessions/' + first.sessionId + '/steer', 'POST', { message: 'Check version B' })
  await done(first, 'Check version B')
  const afterSteer = await ledger()
  assert.equal(afterSteer.length, 2)
  assert(afterSteer.every(x => x.session === first.sessionId && x.outcome === 'ok' && x.measurement === 'unreported'))
  assert.notEqual(afterSteer[0].id, afterSteer[1].id)
  console.log('PASS two prompts for one session have distinct durable identities')

  const pending = await launch('demo-engineer', '[checkpoint] Wait for approval')
  await until(async () => (await api('harness/approvals')).approvals.some(a => a.sessionId === pending.sessionId),
    'pending ACP permission')
  const active = await ledger()
  assert.equal(active.length, 3)
  assert.equal(active[0].outcome, 'pending')
  assert.equal(active[0].session, pending.sessionId)
  await api(pending.path + '/stop', 'POST', { reason: 'Fixture interrupted' })
  const final = await until(async () => {
    const records = await ledger()
    return records[0]?.outcome === 'interrupted' && records
  }, 'ACP cancellation settled')
  assert.equal(final.length, 3)
  assert.equal(final[0].id, active[0].id)
  assert.equal(final[0].measurement, 'unreported')
  assert.equal(readFileSync(join(workspace, 'sample.txt'), 'utf8'), 'sample before\n')
  console.log('PASS owner cancellation settles the pending row once and does not approve a write')
  await command('restart')
  assert.deepEqual(await ledger(), final)
  console.log('PASS restart preserved all ACP records and did not replay a prompt')
}

// Each turn sees the same usage_update. Only the successful steer response
// includes a usable per-prompt receipt. These are independent wire fixtures.
async function receiptPeer() {
  let held
  const send = payload => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n')
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id, params } = JSON.parse(line)
    if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
    if (method === 'session/new') send({ id, result: { sessionId: 'fixed' } })
    if (method === 'session/cancel') send({ id: held, result: { stopReason: 'cancelled' } })
    if (method !== 'session/prompt') continue
    const text = params.prompt[0].text
    const update = { sessionUpdate: 'usage_update', used: 8000, size: 16000, cost: { currency: 'USD', amount: 5 } }
    send({ method: 'session/update', params: { sessionId: 'fixed', update } })
    if (text === 'hold') held = id
    else if (text === 'fail') send({ id, error: { code: -32603, message: 'Fixed provider error' } })
    else if (text === 'no-stop') send({ id, result: {} })
    else send({ id, result: {
      stopReason: 'end_turn',
      usage: { inputTokens: 101, outputTokens: 19, cachedReadTokens: text === 'malformed' ? 202 : 12, totalTokens: 120 },
    } })
  }
}

async function checkReceipts() {
  const core = await isolate()
  try {
    const daemon = await core.start({ config: { runtime: {
      workspaceDir: core.workspace, watchWorkspace: false, runCanaryProbeOnSpawn: false,
      acpAgents: [{ name: 'receipt', command: process.execPath, args: [import.meta.filename, '--receipt-peer'] }],
    } } })
    const adapter = daemon.runtimeRegistry().require('acp:receipt')
    const handle = await adapter.start({
      sessionId: 'fixture', runId: 'receipt', cwd: core.workspace, prompt: 'hold', sandboxTier: 'seatbelt_ro',
    })
    try {
      await until(() => handle.usedTokens === 8000, 'live context update')
      for (const [index, message] of ['measured', 'malformed', 'no-stop', 'fail'].entries()) {
        await adapter.steer(handle, { action: 'steer', message })
        await until(async () => {
          const { items } = await core.api('models/usage?days=7')
          return items.length === index + 2 && items[0].outcome !== 'pending'
        }, 'receipt for ' + message)
      }
      const { items, totals } = await core.api('models/usage?days=7')
      assert.deepEqual(items.map(item => [item.outcome, item.measurement]), [
        ['failed', 'unreported'], ['invalid', 'unreported'], ['ok', 'unreported'],
        ['ok', 'measured'], ['interrupted', 'unreported'],
      ])
      assert.deepEqual([totals.calls, totals.input, totals.output, totals.cached, totals.costUsd], [5, 101, 19, 12, null])
      console.log('PASS live steer, malformed receipt, missing stop reason and RPC failure. Only one prompt supplied tokens', totals)
    } finally {
      await adapter.dispose(handle)
    }
  } finally {
    await core.stop()
  }
}
