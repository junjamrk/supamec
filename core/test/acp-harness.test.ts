import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { collectWorktreeEvidence } from '../harness/coding-evidence.ts'
import { repositoryTestCommand } from '../harness/host-checks.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { ensureHarnessV3Schema } from '../harness/schema.ts'
import { HarnessStore } from '../harness/store.ts'
import { verifierBindingError } from '../harness/verifier-binding.ts'
import { AcpRuntimeAdapter } from '../runtime/acp-adapter.ts'
import { RuntimeRegistry, type RuntimeAdapter, type RuntimeEvent } from '../runtime/adapter.ts'
import { verifySessionToken } from '../security/session-token.ts'
import { Store } from '../storage/store.ts'
import { runIsolatedGit } from '../workspace/worktree-manager.ts'

const OWNER = 'owner'

function openHarnessStore(t: { after: (fn: () => void) => void }): { dir: string; hStore: HarnessStore } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'acp-harness-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const db = (store as unknown as { db: DatabaseSync }).db
  ensureHarnessV3Schema(db)
  return { dir, hStore: new HarnessStore(db) }
}

const PERMISSION_AGENT = `
import fs from 'node:fs'
import readline from 'node:readline'
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } })
let prompt = null
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === undefined) {
    fs.writeFileSync(process.env.MOCK_LOG, JSON.stringify(msg.result))
    update('nat_1', { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed' })
    update('nat_1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'edited a.ts' } })
    send({ jsonrpc: '2.0', id: prompt, result: { stopReason: 'end_turn' } })
    return
  }
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result })
  if (msg.method === 'initialize') return reply({ protocolVersion: 1 })
  if (msg.method === 'session/new') return reply({ sessionId: 'nat_1' })
  if (msg.method === 'session/prompt') {
    prompt = msg.id
    update('nat_1', { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'Edit a.ts', kind: 'edit', status: 'pending' })
    send({ jsonrpc: '2.0', id: 'perm_1', method: 'session/request_permission', params: {
      sessionId: 'nat_1', toolCall: { toolCallId: 'tc1', title: 'Edit a.ts', kind: 'edit', rawInput: { path: 'a.ts' } },
      options: [{ optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'once', name: 'Once', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }],
    } })
  }
})
`

const USAGE_AGENT = `
import fs from 'node:fs'
import readline from 'node:readline'
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line)
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result })
  if (msg.method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } })
  if (msg.method === 'session/new') return reply({ sessionId: 'nat_1' })
  if (msg.method === 'session/load') {
    if (process.env.MOCK_LOAD_FAIL) return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'no rollout found for thread id' } })
    return reply({})
  }
  if (msg.method === 'session/prompt') {
    fs.appendFileSync(process.env.MOCK_LOG, JSON.stringify(msg.params.prompt.map((p) => p.text).join('')) + '\\n')
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'nat_1', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixed the bug in a.ts' },
    } } })
    if (process.env.MOCK_COST) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'nat_1', update: {
        sessionUpdate: 'usage_update', used: 1000, size: 200000, cost: { amount: Number(process.env.MOCK_COST), currency: 'USD' },
      } } })
    }
    if (process.env.MOCK_STALL) return
    return reply({ stopReason: 'end_turn', usage: { inputTokens: 38000, outputTokens: 1200, totalTokens: 39200 } })
  }
  if (msg.id != null) reply({})
})
`

function startUsageAgent(
  t: { after: (fn: () => void) => void },
  budget?: { maxTokens?: number; maxCostUsd?: number; timeoutMs?: number },
  stall = false,
  ephemeral = false,
  loadFails = false,
  reportedCostUsd?: number,
): { engine: HarnessEngine; hStore: HarnessStore; prompts: () => string[]; dir: string } {
  const { dir, hStore } = openHarnessStore(t)
  const script = join(dir, 'usage-agent.mjs')
  const logPath = join(dir, 'prompts.log')
  writeFileSync(script, USAGE_AGENT, 'utf8')
  writeFileSync(logPath, '', 'utf8')
  const registry = new RuntimeRegistry()
  registry.register(new AcpRuntimeAdapter({
    id: 'acp:usage', command: process.execPath, args: [script],
    env: {
      MOCK_LOG: logPath,
      ...(stall ? { MOCK_STALL: '1' } : {}),
      ...(reportedCostUsd !== undefined ? { MOCK_COST: String(reportedCostUsd) } : {}),
      ...(loadFails ? { MOCK_LOAD_FAIL: '1' } : {}),
    },
    ...(ephemeral ? { ephemeral } : {}),
  }))
  const engine = new HarnessEngine({ store: hStore, runtimeRegistry: registry, runCanaryProbeOnSpawn: false })
  hStore.upsertAgentSpec({
    owner: OWNER, specId: 'coder', name: 'coder', description: 'coder', role: 'custom', runtimeId: 'acp:usage',
    model: '', tools: [], sandboxTier: 'seatbelt_rw', ...(budget ? { budget } : {}),
  })
  return { engine, hStore, dir, prompts: () => readFileSync(logPath, 'utf8').split('\n').filter(Boolean) }
}

describe('ACP agents in the harness', () => {
  it('keeps answering after an automatically sliced budget is spent, and keeps the result in the summary', async (t) => {
    const { engine, hStore, dir, prompts } = startUsageAgent(t)
    const { run } = engine.startRun({ owner: OWNER, title: 'auto slice' })
    const spawned = await engine.spawn({
      runId: run.runId, mode: 'single', agentSpecId: 'coder', source: 'owner_ui', cwd: dir,
      prompt: 'fix the bug', autoStart: true, skipCanaryProbe: true, postResultToBoard: false,
    })
    const sessionId = spawned.sessions[0]!.sessionId
    assert.equal(await engine.waitForSessionIdle(sessionId, 10_000), true)
    const afterFirst = hStore.getSession(sessionId)!
    assert.ok(afterFirst.usedTokens >= afterFirst.budgetTokens, 'the automatic slice is spent')
    assert.match(afterFirst.summary ?? '', /fixed the bug in a\.ts/)

    await engine.steerSession(sessionId, 'now update the docs')
    assert.equal(await engine.waitForSessionIdle(sessionId, 10_000), true)
    assert.deepEqual(prompts().map((p) => p.includes('update the docs')), [false, true])
    assert.notEqual(hStore.getSession(sessionId)!.blockedReason, 'budget_exceeded')
    assert.ok(hStore.loadTranscript(sessionId).some((m) => m.role === 'user' && m.content.includes('update the docs')))
  })

  it('不保存原生会话的程序，续问带上先前的对话，定时任务第二次也续得上', async (t) => {
    const { engine, hStore, dir, prompts } = startUsageAgent(t, undefined, false, true)
    const { run } = engine.startRun({ owner: OWNER, title: 'pi follow-up' })
    const spawned = await engine.spawn({
      runId: run.runId, mode: 'single', agentSpecId: 'coder', source: 'owner_ui', cwd: dir,
      prompt: '列出三个缺陷', autoStart: true, skipCanaryProbe: true, postResultToBoard: false,
    })
    const sessionId = spawned.sessions[0]!.sessionId
    assert.equal(await engine.waitForSessionIdle(sessionId, 10_000), true)
    assert.equal(hStore.getSession(sessionId)!.nativeSessionId, null, '这类程序本来就不存原生会话')
    assert.doesNotMatch(prompts()[0]!, /UNTRUSTED_DATA/u, '第一轮没有先前的对话')

    await engine.steerSession(sessionId, '现在修第二个')
    assert.equal(await engine.waitForSessionIdle(sessionId, 10_000), true)
    const second = prompts()[1] ?? ''
    assert.match(second, /现在修第二个/u)
    assert.match(second, /fixed the bug in a\.ts/u, '续问没有带上先前的回答')
    assert.match(second, /列出三个缺陷/u, '续问没有带上先前的问题')
    assert.match(second, /UNTRUSTED_DATA nonce=/u, '先前的对话要当成不可信数据')

    // 定时任务的第二次运行走这条路，原先它直接报「没有可续的原生会话」。
    await engine.resumeSession(sessionId, { prompt: '继续上次的事', postResultToBoard: false })
    assert.equal(await engine.waitForSessionIdle(sessionId, 10_000), true)
    assert.match(prompts()[2] ?? '', /继续上次的事/u)
    assert.match(prompts()[2] ?? '', /UNTRUSTED_DATA nonce=/u)
  })

  it('原生会话载入失败时既不重复也不丢掉本机记录', async (t) => {
    const { engine, hStore, dir, prompts } = startUsageAgent(t, undefined, false, false, true)
    const { run } = engine.startRun({ owner: OWNER, title: 'load fails' })
    const spawned = await engine.spawn({
      runId: run.runId, mode: 'single', agentSpecId: 'coder', source: 'owner_ui', cwd: dir,
      prompt: 'fix the bug', autoStart: true, skipCanaryProbe: true, postResultToBoard: false,
    })
    const sessionId = spawned.sessions[0]!.sessionId
    assert.equal(await engine.waitForSessionIdle(sessionId, 10_000), true)
    assert.equal(hStore.getSession(sessionId)!.nativeSessionId, 'nat_1')

    // 程序常常留不住自己的会话。接着问要能继续：另开一条，把先前的对话带上一次，本机记录不丢也不重。
    await engine.steerSession(sessionId, 'now update the docs')
    assert.equal(await engine.waitForSessionIdle(sessionId, 10_000), true)
    assert.equal(prompts().length, 2)
    assert.match(prompts()[1]!, /update the docs/u)
    assert.equal(prompts()[1]!.split('fix the bug').length, 2, '先前的对话只带一次')
    assert.match(prompts()[1]!, /UNTRUSTED_DATA nonce=/u)
    assert.equal(hStore.getSession(sessionId)!.state, 'waiting')
    const asked = hStore.loadTranscript(sessionId).filter((m) => m.role === 'user').map((m) => m.content)
    assert.deepEqual(asked, ['fix the bug', 'now update the docs'])
  })

  it('still refuses a launch over an owner token limit, keeps the owner message and promises no continuation here', async (t) => {
    const { engine, hStore, dir, prompts } = startUsageAgent(t, { maxTokens: 30_000 })
    const { run } = engine.startRun({ owner: OWNER, title: 'owner limit' })
    const spawned = await engine.spawn({
      runId: run.runId, mode: 'single', agentSpecId: 'coder', source: 'owner_ui', cwd: dir,
      prompt: 'fix the bug', autoStart: true, skipCanaryProbe: true, postResultToBoard: false,
    })
    const sessionId = spawned.sessions[0]!.sessionId
    assert.equal(await engine.waitForSessionIdle(sessionId, 10_000), true)

    const steered = await engine.steerSession(sessionId, 'now update the docs')
    assert.equal(steered.state, 'blocked')
    assert.equal(steered.blockedReason, 'budget_exceeded')
    assert.deepEqual(prompts().length, 1)
    const transcript = hStore.loadTranscript(sessionId)
    assert.ok(transcript.some((m) => m.role === 'user' && m.content.includes('update the docs')))
    assert.match(transcript.at(-1)!.content, /提高上限后可继续/)
  })

  it('stops the program at the cost limit the owner set', async (t) => {
    const { engine, hStore, dir, prompts } = startUsageAgent(t, { maxCostUsd: 0.5 }, false, false, false, 2)
    const { run } = engine.startRun({ owner: OWNER, title: 'cost limit' })
    const spawned = await engine.spawn({
      runId: run.runId, mode: 'single', agentSpecId: 'coder', source: 'owner_ui', cwd: dir,
      prompt: 'fix the bug', autoStart: true, skipCanaryProbe: true, postResultToBoard: false,
    })
    const sessionId = spawned.sessions[0]!.sessionId
    assert.equal(await engine.waitForSessionIdle(sessionId, 10_000), true)
    assert.ok((hStore.getSession(sessionId)!.costUsd ?? 0) >= 2, 'the cost the program reported is kept on the session')

    const steered = await engine.steerSession(sessionId, 'now update the docs')
    assert.equal(steered.state, 'blocked')
    assert.equal(steered.blockedReason, 'budget_exceeded')
    assert.deepEqual(prompts().length, 1, 'the program never gets the second turn')
    assert.match(hStore.loadTranscript(sessionId).at(-1)!.content, /费用上限/)
  })

  it('keeps the partial answer in the summary when a turn stops at the time limit', async (t) => {
    const { engine, hStore, dir } = startUsageAgent(t, { timeoutMs: 400 }, true)
    const { run } = engine.startRun({ owner: OWNER, title: 'time limit' })
    const spawned = await engine.spawn({
      runId: run.runId, mode: 'single', agentSpecId: 'coder', source: 'owner_ui', cwd: dir,
      prompt: 'fix the bug', autoStart: true, skipCanaryProbe: true, postResultToBoard: false,
    })
    const sessionId = spawned.sessions[0]!.sessionId
    assert.equal(await engine.waitForSessionIdle(sessionId, 10_000), true)
    const summary = hStore.getSession(sessionId)!.summary ?? ''
    assert.match(summary, /fixed the bug in a\.ts/)
    assert.match(summary, /时间上限/)
  })

  it('signs the session token for the whole turn the owner allowed', async (t) => {
    const { dir, hStore } = openHarnessStore(t)
    const secret = 'acp-harness-session-token-secret-32'
    const timeoutMs = 3_600_000
    let minted: string | undefined
    let duringTurn: { ok: boolean } | undefined
    const registry = new RuntimeRegistry()
    registry.register({
      id: 'acp:stub',
      async probe() { return { ok: true, available: true, runtimeId: 'acp:stub', canaryPassed: true, supportedTiers: ['seatbelt_rw'] } },
      async start(req) {
        minted = req.envAllowlist?.MEC_SESSION_TOKEN
        return { sessionId: req.sessionId, runId: req.runId, runtimeId: 'acp:stub', sandboxTier: req.sandboxTier }
      },
      async steer() {},
      events(handle): AsyncIterable<RuntimeEvent> {
        return { async *[Symbol.asyncIterator]() {
          const { db } = hStore as unknown as { db: DatabaseSync }
          duringTurn = { ok: verifySessionToken(minted, secret, { db }).ok }
          yield { type: 'completed', sessionId: handle.sessionId, runId: handle.runId, runtimeId: 'acp:stub', ts: new Date().toISOString(), text: 'ok' }
        } }
      },
      async abort() {},
      async dispose() {},
    } satisfies RuntimeAdapter)
    const engine = new HarnessEngine({ store: hStore, runtimeRegistry: registry, runCanaryProbeOnSpawn: false, sessionTokenSecret: secret })
    hStore.upsertAgentSpec({
      owner: OWNER, specId: 'long-turn', name: 'Long Turn', description: 'an hour per turn', role: 'custom',
      runtimeId: 'acp:stub', model: '', tools: [], sandboxTier: 'seatbelt_rw', budget: { timeoutMs },
    })
    const { run } = engine.startRun({ owner: OWNER, title: 'token lifetime' })
    const spawned = await engine.spawn({
      runId: run.runId, mode: 'single', agentSpecId: 'long-turn', source: 'owner_ui', cwd: dir,
      prompt: 'work for an hour', autoStart: true, skipCanaryProbe: true, postResultToBoard: false,
    })
    assert.equal(await engine.waitForSessionIdle(spawned.sessions[0]!.sessionId, 5_000), true)
    const { db } = hStore as unknown as { db: DatabaseSync }
    assert.deepEqual(duringTurn, { ok: true }, 'the token works while the turn runs')
    const after = verifySessionToken(minted, secret, { db })
    assert.equal(after.ok ? 'accepted' : after.reason, 'revoked', 'the token dies with the execution')
    const verified = verifySessionToken(minted, secret)
    assert.equal(verified.ok, true)
    assert.ok(verified.ok && verified.claims.iat !== undefined)
    assert.ok(verified.ok && verified.claims.exp - verified.claims.iat! > timeoutMs / 1000,
      'the token outlives the turn limit the owner set')
  })

  it('keeps the token alive past a short limit, because a steer restarts that limit', async (t) => {
    const { dir, hStore } = openHarnessStore(t)
    const secret = 'acp-harness-session-token-secret-32'
    const timeoutMs = 2_000
    let minted: string | undefined
    const registry = new RuntimeRegistry()
    registry.register({
      id: 'acp:stub',
      async probe() { return { ok: true, available: true, runtimeId: 'acp:stub', canaryPassed: true, supportedTiers: ['seatbelt_rw'] } },
      async start(req) {
        minted = req.envAllowlist?.MEC_SESSION_TOKEN
        return { sessionId: req.sessionId, runId: req.runId, runtimeId: 'acp:stub', sandboxTier: req.sandboxTier }
      },
      async steer() {},
      events(handle): AsyncIterable<RuntimeEvent> {
        return { async *[Symbol.asyncIterator]() {
          yield { type: 'completed', sessionId: handle.sessionId, runId: handle.runId, runtimeId: 'acp:stub', ts: new Date().toISOString(), text: 'ok' }
        } }
      },
      async abort() {},
      async dispose() {},
    } satisfies RuntimeAdapter)
    const engine = new HarnessEngine({ store: hStore, runtimeRegistry: registry, runCanaryProbeOnSpawn: false, sessionTokenSecret: secret })
    hStore.upsertAgentSpec({
      owner: OWNER, specId: 'short-turn', name: 'Short Turn', description: 'two seconds per turn', role: 'custom',
      runtimeId: 'acp:stub', model: '', tools: [], sandboxTier: 'seatbelt_rw', budget: { timeoutMs },
    })
    const { run } = engine.startRun({ owner: OWNER, title: 'steered limit' })
    const spawned = await engine.spawn({
      runId: run.runId, mode: 'single', agentSpecId: 'short-turn', source: 'owner_ui', cwd: dir,
      prompt: 'work briefly', autoStart: true, skipCanaryProbe: true, postResultToBoard: false,
    })
    assert.equal(await engine.waitForSessionIdle(spawned.sessions[0]!.sessionId, 10_000), true)
    const verified = verifySessionToken(minted, secret)
    assert.ok(verified.ok && verified.claims.iat !== undefined)
    assert.ok(
      verified.ok && verified.claims.exp - verified.claims.iat! >= 12 * 3_600,
      'every steer restarts the limit, so the token lasts a workday and ends by revocation instead',
    )
  })

  for (const shape of ['a running total', 'a fresh count each turn', 'a fresh count under a new id each turn'] as const) {
    it(`adds up what a program reports as ${shape}`, async (t) => {
      const { dir, hStore } = openHarnessStore(t)
      const keepsNativeSession = shape === 'a running total'
      let reported = 0
      const turns: string[] = []
      const registry = new RuntimeRegistry()
      registry.register({
        id: 'acp:priced',
        async probe() { return { ok: true, available: true, runtimeId: 'acp:priced', canaryPassed: true, supportedTiers: ['seatbelt_rw'] } },
        async start(req) {
          turns.push(req.prompt ?? '')
          // Pi opens a new native session every turn and never hands its id back to be stored.
          return {
            sessionId: req.sessionId, runId: req.runId, runtimeId: 'acp:priced', sandboxTier: req.sandboxTier,
            ...(keepsNativeSession ? { nativeSessionId: 'nat-priced' }
              : shape.includes('new id') ? { nativeSessionId: 'nat-' + turns.length } : {}),
          }
        },
        async steer() {},
        events(handle): AsyncIterable<RuntimeEvent> {
          return { async *[Symbol.asyncIterator]() {
            const base = { sessionId: handle.sessionId, runId: handle.runId, runtimeId: 'acp:priced', ts: new Date().toISOString() }
            reported = keepsNativeSession ? reported + 0.4 : 0.4
            yield { type: 'usage', ...base, used: 10, size: 100, costUsd: reported }
            yield { type: 'completed', ...base, text: 'ok', stopReason: 'end_turn' }
          } }
        },
        async abort() {},
        async dispose() {},
      } satisfies RuntimeAdapter)
      const engine = new HarnessEngine({ store: hStore, runtimeRegistry: registry, runCanaryProbeOnSpawn: false })
      hStore.upsertAgentSpec({
        owner: OWNER, specId: 'priced', name: 'Priced', description: 'reports a cost', role: 'custom',
        runtimeId: 'acp:priced', model: '', tools: [], sandboxTier: 'seatbelt_rw', budget: { maxCostUsd: 1 },
      })
      const { run } = engine.startRun({ owner: OWNER, title: 'cost shape' })
      const sessionId = (await engine.spawn({
        runId: run.runId, mode: 'single', agentSpecId: 'priced', source: 'owner_ui', cwd: dir,
        prompt: 'turn 1', autoStart: true, skipCanaryProbe: true, postResultToBoard: false,
      })).sessions[0]!.sessionId
      assert.equal(await engine.waitForSessionIdle(sessionId, 10_000), true)
      for (let i = 2; i <= 6; i += 1) {
        const steered = await engine.steerSession(sessionId, 'turn ' + i)
        if (steered.state === 'blocked') break
        assert.equal(await engine.waitForSessionIdle(sessionId, 10_000), true)
      }
      const session = hStore.getSession(sessionId)!
      assert.equal(
        Number((session.costUsd ?? 0).toFixed(2)), Number((turns.length * 0.4).toFixed(2)),
        `every turn of $0.40 must be counted once (${turns.length} turns ran)`,
      )
      assert.equal(session.blockedReason, 'budget_exceeded', "the owner's cost limit must stop it")
      assert.equal(turns.length, 3, 'three turns of $0.40 reach a $1.00 limit')
    })
  }

  it('revokes the session token when the program fails to launch', async (t) => {
    const { dir, hStore } = openHarnessStore(t)
    const secret = 'acp-harness-session-token-secret-32'
    let minted: string | undefined
    const registry = new RuntimeRegistry()
    registry.register({
      id: 'acp:stub',
      async probe() { return { ok: true, available: true, runtimeId: 'acp:stub', canaryPassed: true, supportedTiers: ['seatbelt_rw'] } },
      async start(req) { minted = req.envAllowlist?.MEC_SESSION_TOKEN; throw new Error('no such program') },
      async steer() {},
      events(): AsyncIterable<RuntimeEvent> { return { async *[Symbol.asyncIterator]() {} } },
      async abort() {},
      async dispose() {},
    } satisfies RuntimeAdapter)
    const engine = new HarnessEngine({ store: hStore, runtimeRegistry: registry, runCanaryProbeOnSpawn: false, sessionTokenSecret: secret })
    hStore.upsertAgentSpec({
      owner: OWNER, specId: 'broken', name: 'Broken', description: 'never starts', role: 'custom',
      runtimeId: 'acp:stub', model: '', tools: [], sandboxTier: 'seatbelt_rw',
    })
    const { run } = engine.startRun({ owner: OWNER, title: 'failed launch' })
    await engine.spawn({
      runId: run.runId, mode: 'single', agentSpecId: 'broken', source: 'owner_ui', cwd: dir,
      prompt: 'start', autoStart: true, skipCanaryProbe: true, postResultToBoard: false,
    }).catch(() => {})
    assert.ok(minted)
    const after = verifySessionToken(minted, secret, { db: (hStore as unknown as { db: DatabaseSync }).db })
    assert.equal(after.ok ? 'accepted' : after.reason, 'revoked')
  })

  it('delivers a wakeup that came due while the session was blocked on an approval', async (t) => {
    const { dir, hStore } = openHarnessStore(t)
    const script = join(dir, 'agent.mjs')
    writeFileSync(script, PERMISSION_AGENT, 'utf8')
    const registry = new RuntimeRegistry()
    registry.register(new AcpRuntimeAdapter({ id: 'acp:mock', command: process.execPath, args: [script], env: { MOCK_LOG: join(dir, 'answer.json') } }))
    const engine = new HarnessEngine({ store: hStore, runtimeRegistry: registry, runCanaryProbeOnSpawn: false, wakeupCoalesceMs: 50 })

    const { run } = engine.startRun({ owner: OWNER, title: 'wakeup while blocked' })
    const spawned = await engine.spawn({
      runId: run.runId, mode: 'single', runtimeId: 'acp:mock', sandboxTier: 'seatbelt_rw', cwd: dir,
      role: 'coder', prompt: 'edit a.ts', autoStart: true, skipCanaryProbe: true, postResultToBoard: false,
    })
    const sessionId = spawned.sessions[0]!.sessionId
    const until = async (done: () => boolean, ms: number) => {
      const deadline = Date.now() + ms
      while (!done() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
      return done()
    }
    assert.equal(await until(() => engine.listPendingApprovals(run.runId).length > 0, 5_000), true)
    const [pending] = engine.listPendingApprovals(run.runId)
    assert.equal(hStore.getSession(sessionId)!.state, 'blocked')

    engine.enqueueWakeup({ targetSessionId: sessionId, kind: 'child_completed', payload: { childSessionId: 'sess_helper' } })
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(engine.listPendingWakeups(sessionId).length, 1, 'a blocked session takes no wakeup yet')

    await engine.resolvePendingApproval(sessionId, { approved: true, approvalId: pending!.approvalId })
    assert.equal(await until(() => engine.listPendingWakeups(sessionId).length === 0, 5_000), true,
      'the wakeup is delivered once the turn that was blocked ends')
    // The delivery starts another turn that asks for permission again; stop it so the agent exits.
    await engine.shutdownActiveExecutions()
  })

  it('persists an agent permission prompt as an owner approval and answers allow_once once the owner approves', async (t) => {
    const { dir, hStore } = openHarnessStore(t)
    const script = join(dir, 'agent.mjs')
    const logPath = join(dir, 'answer.json')
    writeFileSync(script, PERMISSION_AGENT, 'utf8')
    const registry = new RuntimeRegistry()
    registry.register(new AcpRuntimeAdapter({ id: 'acp:mock', command: process.execPath, args: [script], env: { MOCK_LOG: logPath } }))
    const engine = new HarnessEngine({ store: hStore, runtimeRegistry: registry, runCanaryProbeOnSpawn: false })

    const { run } = engine.startRun({ owner: OWNER, title: 'ACP approval' })
    const spawned = await engine.spawn({
      runId: run.runId, mode: 'single', runtimeId: 'acp:mock', sandboxTier: 'seatbelt_rw', cwd: dir,
      role: 'coder', prompt: 'edit a.ts', autoStart: true, skipCanaryProbe: true, postResultToBoard: false,
    })
    const sessionId = spawned.sessions[0]!.sessionId

    const deadline = Date.now() + 5_000
    while (engine.listPendingApprovals(run.runId).length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    const [pending] = engine.listPendingApprovals(run.runId)
    assert.ok(pending, 'the agent prompt became a persisted owner approval')
    assert.equal(pending.source, 'acp')
    assert.equal(pending.toolName, 'acp.edit')
    assert.equal(pending.toolCallId, 'tc1')
    assert.equal(pending.nativeSessionId, 'nat_1')
    assert.equal(hStore.getSession(sessionId)!.blockedReason, 'policy_approval_required')

    await engine.resolvePendingApproval(sessionId, { approved: true, approvalId: pending.approvalId })
    assert.equal(await engine.waitForSessionIdle(sessionId, 5_000), true)
    assert.equal(hStore.getSession(sessionId)!.state, 'waiting')
    assert.equal(hStore.approvals.get(pending.approvalId)!.status, 'approved')

    const claim = hStore.listEvents(run.runId, { kind: 'evidence.recorded' })
      .map((e) => e.payload as { tier: string; evidence: { kind: string; claim?: string }; chain: { toolCallIds: string[]; approvalIds: string[]; nativeSessionId: string } })
      .find((p) => p.evidence.kind === 'agent_claim')
    assert.ok(claim)
    assert.equal(claim.tier, 'unverified')
    assert.equal(claim.evidence.claim, 'edited a.ts')
    assert.deepEqual(claim.chain.toolCallIds, ['tc1'])
    assert.deepEqual(claim.chain.approvalIds, [pending.approvalId])
    assert.equal(claim.chain.nativeSessionId, 'nat_1')
    assert.deepEqual(JSON.parse(readFileSync(logPath, 'utf8')), { outcome: { outcome: 'selected', optionId: 'once' } })
  })

  it('stores approvals durably and spends an owner grant exactly once', (t) => {
    const { hStore } = openHarnessStore(t)
    const run = hStore.createRun({ owner: OWNER, title: 'grants' })
    const session = hStore.createSession({ runId: run.runId, runtimeId: 'internal', role: 'worker', sandboxTier: 'seatbelt_rw', bootEpoch: 'b1', cwd: '/tmp' })
    hStore.approvals.create({
      approvalId: 'appr_1', runId: run.runId, sessionId: session.sessionId, owner: OWNER, toolName: 'file_edit',
      args: { path: 'a.ts' }, reason: 'default_require_approval', source: 'loop', createdAt: 1,
    })
    assert.deepEqual(hStore.approvals.listPending({ runId: run.runId }).map((a) => a.approvalId), ['appr_1'])
    assert.equal(hStore.approvals.consumeGrant(session.sessionId, 'file_edit', 2), false)
    assert.equal(hStore.approvals.decide('appr_1', 'approved', 3)?.status, 'approved')
    assert.equal(hStore.approvals.decide('appr_1', 'rejected', 4), null)
    assert.equal(hStore.approvals.listPending({ runId: run.runId }).length, 0)
    assert.equal(hStore.approvals.consumeGrant(session.sessionId, 'file_edit', 5), true)
    assert.equal(hStore.approvals.consumeGrant(session.sessionId, 'file_edit', 6), false)
  })

  it('binds task verification to a verifier session of the same run that did not produce the work', (t) => {
    const { hStore } = openHarnessStore(t)
    const run = hStore.createRun({ owner: OWNER, title: 'verify' })
    const other = hStore.createRun({ owner: OWNER, title: 'other' })
    const mk = (runId: string, role: string) => hStore.createSession({ runId, runtimeId: 'internal', role, sandboxTier: 'seatbelt_ro', bootEpoch: 'b1', cwd: '/tmp' })
    const gen = mk(run.runId, 'generator')
    const ver = mk(run.runId, 'verifier')
    const foreign = mk(other.runId, 'verifier')
    const task = hStore.createTask({ runId: run.runId, title: 'ship it', requiresVerification: true })
    hStore.claimTask({ taskId: task.taskId, sessionId: gen.sessionId })
    const claimed = hStore.getTask(task.taskId)!

    assert.equal(verifierBindingError(hStore, claimed, ver.sessionId), null)
    assert.match(verifierBindingError(hStore, claimed, foreign.sessionId)!, /not part of run/)
    assert.match(verifierBindingError(hStore, claimed, gen.sessionId)!, /not the verifier/)
    assert.match(verifierBindingError(hStore, claimed, 'sess_missing')!, /not part of run/)
    const reviewerTask = hStore.createTask({ runId: run.runId, title: 'review', requiredRole: 'reviewer', requiresVerification: true })
    assert.match(verifierBindingError(hStore, reviewerTask, ver.sessionId)!, /not the verifier/)
  })

  it('turns a worktree into commit, diff and host test evidence, and ignores a test script the agent rewrote', async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'acp-evidence-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    runIsolatedGit(dir, ['init', '-b', 'main'])
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }), 'utf8')
    runIsolatedGit(dir, ['add', '-A'])
    runIsolatedGit(dir, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-m', 'base'])
    const baseSha = runIsolatedGit(dir, ['rev-parse', 'HEAD']).trim()
    assert.ok(repositoryTestCommand(dir, baseSha))

    writeFileSync(join(dir, 'a.ts'), 'export const a = 1\n', 'utf8')
    const evidence = await collectWorktreeEvidence({
      worktreePath: dir,
      baseSha,
      subject: 'harness:r/s',
      commitMessage: 'agent turn',
      testCommand: () => ({ command: process.execPath, args: ['-e', 'process.exit(3)'] }),
      nowMs: () => 10,
    })
    const head = runIsolatedGit(dir, ['rev-parse', 'HEAD']).trim()
    const commit = evidence.find((e) => e.kind === 'commit')
    const diff = evidence.find((e) => e.kind === 'diff')
    assert.ok(commit?.kind === 'commit' && diff?.kind === 'diff')
    assert.equal(commit.sha, head)
    assert.notEqual(head, baseSha)
    assert.equal(commit.diffIdentity, diff.diffIdentity)
    assert.deepEqual(diff.files, ['a.ts'])
    const test = evidence.find((e) => e.kind === 'test_run')
    if (test?.kind === 'test_run') {
      assert.equal(test.rerunByHost, true)
      assert.equal(test.exitCode, 3)
    }

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'true' } }), 'utf8')
    runIsolatedGit(dir, ['add', '-A'])
    runIsolatedGit(dir, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-m', 'agent rewrote tests'])
    assert.equal(repositoryTestCommand(dir, baseSha), null)
  })
})
