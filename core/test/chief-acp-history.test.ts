import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { executeChiefAcpTurn } from '../chief/acp-turn.ts'
import type { LoopExecutionStageInput } from '../chief/stages/loop-execution.ts'
import { chiefSpecId } from '../harness/chief-spec.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { ensureHarnessV3Schema } from '../harness/schema.ts'
import { HarnessStore } from '../harness/store.ts'
import { AcpRuntimeAdapter } from '../runtime/acp-adapter.ts'
import { RuntimeRegistry } from '../runtime/adapter.ts'
import { Store } from '../storage/store.ts'

const OWNER = 'owner'
const ANSWER = '这一轮的回答'

const PROMPT_AGENT = `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.id === undefined) return
  const reply = (result) => send({ id: msg.id, result })
  if (msg.method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: {} })
  if (msg.method === 'session/new') return reply({ sessionId: 'native-chief' })
  if (msg.method === 'session/prompt') {
    appendFileSync(process.env.MOCK_LOG, JSON.stringify(msg.params.prompt.map((p) => p.text).join('')) + '\\n')
    send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ${JSON.stringify(ANSWER)} },
    } } })
    return reply({ stopReason: 'end_turn' })
  }
  reply({})
})
`

/** 跑在本机程序上的幕僚。程序不保存原生会话，和 Pi 一样每轮重开线索。 */
function chiefOnProgram(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'chief-acp-history-')))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  ensureHarnessV3Schema(store.rawDb)
  const durableStore = new HarnessStore(store.rawDb)
  const script = join(dir, 'agent.mjs')
  const log = join(dir, 'prompts.log')
  writeFileSync(script, PROMPT_AGENT)
  writeFileSync(log, '')
  const registry = new RuntimeRegistry()
  registry.register(new AcpRuntimeAdapter({
    id: 'acp:stub', command: process.execPath, args: [script], env: { MOCK_LOG: log }, ephemeral: true,
  }))
  const harness = new HarnessEngine({ store: durableStore, runtimeRegistry: registry, runCanaryProbeOnSpawn: false })
  const specId = chiefSpecId(OWNER)
  const spec = durableStore.upsertAgentSpec({
    specId, owner: OWNER, name: 'Mec', role: 'chief', runtimeId: 'acp:stub', model: '',
    sandboxTier: 'seatbelt_ro', workspacePermission: 'read_only', maxSensitivity: 'normal',
    memoryScope: 'work', autonomy: 'ask', tools: [], nowMs: 1,
  })
  const runId = 'run-chief'
  const sessionId = 'sess-chief'
  durableStore.createRun({ runId, owner: OWNER, title: 'chief', goal: '', state: 'running', nowMs: 1 })
  durableStore.createSession({
    sessionId, runId, parentSessionId: null, depth: 0, kind: 'chief', agentSpecId: specId, runtimeId: 'acp:stub',
    model: '', role: 'chief', workspaceMode: 'inherit', cwd: dir, sandboxTier: 'seatbelt_ro',
    maxSensitivity: 'normal', state: 'running', hasLiveExec: true, bootEpoch: 'boot-1', nowMs: 1,
  }, spec)

  async function ask(question: string, input: Record<string, unknown> = {}) {
    const startedAt = Date.now()
    const turn = {
      question, sessionId, runId, durableStore, harness, shouldResume: false, startedAt,
      timeoutMs: 20_000, maxTotalTokens: 100_000, maxToolChars: 4_000, effectiveModel: '',
      contextNonce: durableStore.contextNonce(sessionId), instructions: '你是本人的幕僚。',
      modelContext: { prefix: '' }, resolvedCtx: {}, dispatch: {},
    } as unknown as LoopExecutionStageInput['turn']
    const stage = {
      input: { mainConversation: false, ...input }, turn, now: () => Date.now(), activeSessions: new Map(),
    } as unknown as LoopExecutionStageInput
    return executeChiefAcpTurn(stage, question)
  }

  return {
    ask, durableStore, sessionId,
    prompts: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
  }
}

const occurrences = (text: string, needle: string) => text.split(needle).length - 1

describe('幕僚跑在不保存原生会话的程序上', () => {
  it('主对话里先前的每一轮只送一次', async t => {
    const { ask, durableStore, sessionId, prompts } = chiefOnProgram(t)
    durableStore.appendTranscriptMessage(sessionId, { role: 'user', content: '列出三个缺陷' }, 10)
    durableStore.appendTranscriptMessage(sessionId, { role: 'assistant', content: '缺陷甲、缺陷乙、缺陷丙' }, 11)

    const result = await ask('现在修第二个', { mainConversation: true })
    assert.equal(result.loopRes.stoppedReason, 'completed')
    const prompt = prompts().at(-1) ?? ''
    assert.match(prompt, /现在修第二个/u)
    assert.equal(occurrences(prompt, '列出三个缺陷'), 1, '先前的提问被送了两遍')
    assert.equal(occurrences(prompt, '缺陷甲、缺陷乙、缺陷丙'), 1, '先前的回答被送了两遍')
    assert.equal(occurrences(prompt, 'UNTRUSTED_DATA nonce='), 2, '历史应当只包成一段不可信数据')
  })

  it('主对话之外只带调用方给的历史，本机记录里别的内容一律不带', async t => {
    const { ask, durableStore, sessionId, prompts } = chiefOnProgram(t)
    durableStore.appendTranscriptMessage(sessionId, { role: 'user', content: '别的助手留下的记录' }, 10)
    durableStore.appendTranscriptMessage(sessionId, { role: 'assistant', content: '旧配置下的回答' }, 11)

    await ask('按这次的交代办', { history: [{ role: 'user', content: '调用方明确给的历史' }] })
    const explicit = prompts().at(-1) ?? ''
    assert.match(explicit, /调用方明确给的历史/u)
    assert.equal(occurrences(explicit, '别的助手留下的记录'), 0, '本机记录里的别人内容被塞进了提示')
    assert.equal(occurrences(explicit, '旧配置下的回答'), 0, '旧配置的回答被塞进了提示')

    await ask('再办一件')
    const bare = prompts().at(-1) ?? ''
    assert.match(bare, /再办一件/u)
    assert.equal(occurrences(bare, '别的助手留下的记录'), 0, '没有给历史时仍然塞了本机记录')
    assert.equal(occurrences(bare, '旧配置下的回答'), 0, '没有给历史时仍然塞了本机记录')
    assert.equal(occurrences(bare, 'UNTRUSTED_DATA nonce='), 0, '没有历史就不该有不可信数据段')
  })
})
