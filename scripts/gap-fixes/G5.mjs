import assert from 'node:assert/strict'
import { Store } from '../../core/storage/store.ts'
import { HarnessAgentLoop } from '../../core/harness/agent-loop.ts'
import { LcmContextManager, createLcmTools } from '../../core/harness/lcm.ts'
import { buildHttpRequestForCandidate } from '../../core/model/router/wire.ts'
import { estimateTokens } from '../../core/model/tokens.ts'
import { usageCostUsd } from '../../core/model/router/pricing.ts'

export function readStep(i, length) {
  return {
    step: i, sensitivity: 'l4', claimId: 'clm_evidence_' + i, draftKey: 'draft_proof_' + i,
    body: ('第' + i + '份报告。Sources and decisions 123456789. ').repeat(length),
  }
}

export function meter(requests) {
  const rows = []
  const changes = []
  const cost = (input, cached, rate) => usageCostUsd(
    { inputPerMillionUsd: 1, cachedInputPerMillionUsd: rate }, { input, cached, output: 0 })
  for (const [index, { tools, messages }] of requests.entries()) {
    const raw = messages.map(message => JSON.stringify(message))
    const last = requests[index - 1]?.messages ?? []
    const changed = []
    for (const [i, previous] of last.entries()) {
      if (Buffer.from(raw[i]).equals(Buffer.from(JSON.stringify(previous)))) continue
      assert.equal(previous.role, 'tool')
      assert.equal(previous.tool_call_id, messages[i].tool_call_id)
      assert.match(messages[i].content, /LCM Tier-1 folded/)
      assert.doesNotMatch(previous.content, /LCM Tier-1 folded/)
      changed.push(previous.tool_call_id)
    }
    if (changed.length) changes.push([index + 1, changed])
    assert.deepEqual(tools, requests[0].tools)
    const common = changed.length ? last.findIndex(m => m.tool_call_id === changed[0]) : last.length
    const lengths = [JSON.stringify(tools), ...raw].map(estimateTokens)
    const input = lengths.reduce((n,m) => n + m, 0)
    const cached = index ? lengths.slice(0, common + 1).reduce((n,m) => n + m, 0) : 0
    rows.push({ input, cached, discount: cost(input, cached, 0.10), full: cost(input, cached, 1) })
  }
  const sum = key => +rows.reduce((n, row) => n + row[key], 0).toFixed(9)
  return { rows, changes, input: sum('input'), cached: sum('cached'), discount: sum('discount'), full: sum('full') }
}

async function sample(foldBatchSize, length) {
  const db = new Store(':memory:')
  const store = db.harness
  const run = store.createRun({ owner: 'owner', title: 'G5' })
  const { sessionId } = store.createSession({ runId: run.runId, runtimeId: 'internal', role: 'worker',
    cwd: process.env.TMPDIR, sandboxTier: 'seatbelt_rw', bootEpoch: 'test', budgetTokens: 2000000 })
  const opts = { store, sessionId, foldBatchSize }
  const lcm = new LcmContextManager(opts)
  const requests = []
  const providers = new Map([['demo', { baseUrl: 'http://127.0.0.1:1/v1', kind: 'openai-compatible' }]])
  const route = { providerId: 'demo', model: 'fixture', wireApi: 'chat' }
  const modelPort = {
    model: 'fixture',
    async turn(req) {
      const body = JSON.parse(buildHttpRequestForCandidate(providers, route, req, false).body)
      requests.push(body)
      const i = requests.length
      const toolCalls = [{ callId: 'read_' + i, name: 'read', argumentsJson: JSON.stringify({ i }) }]
      return { text: '', toolCalls, model: 'fixture', latencyMs: 1,
        usage: { inputTokens: 40, cachedInputTokens: 0, outputTokens: 10, totalTokens: 50 } }
    },
  }
  try {
    const loop = new HarnessAgentLoop({
      sessionId, modelPort, model: modelPort.model, maxTurns: 12, budgetTokens: 2000000, lcm, durableStore: store,
      systemPrompt: '按顺序检查材料，保留所有证据编号。', tools: [{
        name: 'read', description: '取第 i 份材料', readOnly: true,
        parameters: { type: 'object', properties: { i: { type: 'integer' } }, required: ['i'] },
        async execute({ i }) { return readStep(i, length) },
      }],
    })
    const outcome = await loop.run('检查十二份报告。')
    assert.equal(requests.length, 12, outcome.text)
    assert.equal(outcome.stoppedReason, 'max_turns')
    assert.equal(store.listSummaryNodes(sessionId).length, 0)
    const transcript = store.loadTranscript(sessionId)
    assert.equal(transcript.filter(m => m.role === 'tool').length, 12)
    const expand = createLcmTools(store).find(t => t.name === 'lcm_expand')
    for (const [i, request] of requests.entries()) {
      assert.equal(request.messages.filter(m => m.role === 'tool').length, i)
      const prior = transcript.slice(0, i * 2 + 1)
      const rebuilt = new LcmContextManager(opts).assembleMessages('', prior).messages
      assert.deepEqual(rebuilt.filter(m => m.role === 'tool').map(m => m.output),
        request.messages.filter(m => m.role === 'tool').map(m => m.content))
      for (const tool of request.messages.filter(m => m.role === 'tool' && m.content.includes('LCM Tier-1'))) {
        const step = +tool.tool_call_id.slice(5)
        const row = prior.find(m => m.toolCallId === tool.tool_call_id)
        assert(row.seq <= prior.at(-1).seq - 6)
        const range = { startSeq: row.seq, endSeq: row.seq, includeTranscript: true }
        const original = expand.execute(range, sessionId).transcript[0]
        assert.equal(original.content, JSON.stringify(readStep(step, length)))
        assert.throws(() => expand.execute({ ...range, sessionId: 'outside' }, sessionId), /current session/)
        for (const tag of ['sensitivity:l4','clm_evidence_' + step,'draft_proof_' + step]) assert(tool.content.includes(tag), tag)
      }
    }
    const measured = meter(requests)
    const control = new LcmContextManager({ ...opts, contextWindowTokens: 128000, summarizer: () => '已核对' })
    assert.equal(await control.scheduleAsyncCompaction('', { observedInputTokens: 89599 }), null)
    const summary = await control.scheduleAsyncCompaction('', { observedInputTokens: 89600 })
    assert(summary?.metadata.taintTags.includes('sensitivity:l4'))
    assert.deepEqual(expand.execute({ nodeId: summary.nodeId, includeTranscript: true }, sessionId).transcript.map(m => m.content),
      transcript.filter(m => m.seq <= summary.endSeq).map(m => m.content))
    assert.deepEqual(store.loadTranscript(sessionId), transcript)
    return measured
  } finally { db.close() }
}

async function main() {
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
  const results = []
  for (const length of [40, 10, 100]) {
    for (const batch of [undefined,2,3,4,5,6,7,8,9]) {
      const { rows, ...stats } = await sample(batch, length)
      if (!batch && length === 40) console.log('默认逐步', JSON.stringify(rows))
      console.log(JSON.stringify({ 长度倍数: length, 每批: batch ?? '默认', ...stats }))
      results.push({ length, batch, ...stats })
    }
  }
  const selected = results[0]
  assert.deepEqual(selected.changes, [
    [6,['read_1','read_2']], [8,['read_3','read_4']], [10,['read_5','read_6']], [12,['read_7','read_8']],
  ], '默认仅在四次一级批量压缩时改写旧消息')
  for (const result of results) {
    const size = result.batch ?? 2
    const count = Math.floor(8 / size)
    assert.deepEqual(result.changes, Array.from({ length: count }, (_,n) => [4 + (n + 1) * size,
      Array.from({ length: size }, (_, i) => 'read_' + (n * size + i + 1))]))
    const sameLength = results.filter(other => other.length === result.length)
    assert.equal(sameLength[0].full, Math.min(...sameLength.map(other => other.full)))
  }
  console.log('通过。每组 12 次真实执行、逐字节与压缩次数、重建、展开和越权、标记以及 70% 临界值。')
}
if (import.meta.main !== false) await main()
