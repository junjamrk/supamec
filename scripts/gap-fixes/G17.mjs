import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { Store } from '../../core/storage/store.ts'
import { bindChiefModel } from '../../core/chief/dispatch.ts'
import { wrapSessionModelPort } from '../../core/harness/runner/shared.ts'
import { HarnessAgentLoop } from '../../core/harness/agent-loop.ts'
import { LcmContextManager, createLcmTools } from '../../core/harness/lcm.ts'
import { createModelRouter } from '../../core/model/router.ts'
import { UsageLedger } from '../../core/model/usage.ts'
import { meter, readStep } from './G5.mjs'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
const [, , directory, baseline] = process.argv
assert.ok(directory, '需要空的输出目录')
mkdirSync(directory)

function respond(res, provider, body, i) {
  const { model } = body
  const id = 'read_' + i
  const json = data => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(data))
  }
  if (provider === 'messages') {
    return json({ model, id: 'msg', role: 'assistant', type: 'message', stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id, name: 'read', input: { i } }], usage: { input_tokens: 40, output_tokens: 10 } })
  }
  const usage = { prompt_tokens: 40, completion_tokens: 10 }
  if (provider === 'report' || provider === 'zero') {
    usage.prompt_tokens_details = { cached_tokens: provider === 'zero' || i === 1 ? 0 : 12 }
  }
  const call = { index: 0, id, type: 'function', function: { name: 'read', arguments: JSON.stringify({ i }) } }
  const message = { role: 'assistant', tool_calls: [call] }
  if (!body.stream) return json({ model, choices: [{ message, finish_reason: 'tool_calls' }], usage })
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write('data: ' + JSON.stringify({ model, choices: [{ index: 0, delta: message, finish_reason: 'tool_calls' }] }) + '\n\n')
  res.end('data: ' + JSON.stringify({ model, choices: [], usage }) + '\n\ndata: [DONE]\n\n')
}

async function sample(label, { route = () => 'silent', foldBatchSize, window, plain, fallback, short } = {}) {
  const db = new Store(':memory:')
  const store = db.harness
  const ledger = new UsageLedger({ db: db.rawDb, owner: 'owner', now: () => Date.now() })
  const attempts = []
  const raw = []
  const server = createServer(async (req, res) => {
    const parts = []
    for await (const chunk of req) parts.push(chunk)
    const line = Buffer.concat(parts).toString()
    const provider = req.url.split('/')[1]
    const i = raw.length + 1
    const failed = fallback && provider === 'report' && i === 7
    attempts.push({ provider, i, failed: Boolean(failed), line })
    if (failed) return res.writeHead(400).end()
    raw.push(line)
    respond(res, provider, JSON.parse(line), i)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const origin = 'http://127.0.0.1:' + server.address().port
    const customProviders = ['silent', 'report', 'zero', 'messages'].map(id => ({
      id, baseUrl: origin + '/' + id, defaultModel: 'fixture',
      kind: id === 'messages' ? 'anthropic' : 'openai-compatible',
    }))
    const router = createModelRouter({ providerId: route(1), customProviders, role: 'chief', getUsage: () => ledger,
      fallbacks: fallback ? [{ providerId: 'silent', model: 'fixture' }] : [],
      transport(url, opts) {
        assert.equal(new URL(url).origin, origin)
        return fetch(url, opts)
      },
    })
    const run = store.createRun({ owner: 'owner', title: 'G5' })
    const { sessionId } = store.createSession({ runId: run.runId, runtimeId: 'internal', role: 'worker',
      cwd: process.env.TMPDIR, sandboxTier: 'seatbelt_rw', bootEpoch: 'test', budgetTokens: 2000000 })
    const summaries = []
    const prompts = []
    const report = i => short ? { ...readStep(i, 40), body: 'x'.repeat(108) } : readStep(i, 40)
    const lcm = new LcmContextManager({ store, sessionId, foldBatchSize, contextWindowTokens: window,
      summarizer: prompt => { prompts.push(prompt); return '已核对' }, onCompacted: ({ node }) => summaries.push(node) })
    let modelPort = plain ? { model: router.model, turn: req => router.turn(req) } : router
    if (short) {
      const dispatch = bindChiefModel({ kind: 'model', spec: {}, model: route(1) + ':fixture', port: modelPort }, () => 'normal')
      modelPort = wrapSessionModelPort(dispatch.port, new AbortController().signal)
    }
    const loop = new HarnessAgentLoop({
      modelContext: short ? { scope: 'owner', prefix: '仅本模型可见。' } : undefined,
      sessionId, modelPort, model: route(1) + ':fixture', maxTurns: 12, budgetTokens: 2000000, lcm, durableStore: store,
      systemPrompt: '按顺序检查材料，保留所有证据编号。', tools: [{
        name: 'read', description: '取第 i 份材料', readOnly: true,
        parameters: { type: 'object', properties: { i: { type: 'integer' } }, required: ['i'] },
        async execute({ i }) {
          if (route(i) !== route(i + 1)) loop.switchModel(route(i + 1) + ':fixture')
          return report(i)
        },
      }],
    })
    const outcome = await loop.run('检查十二份报告。')
    const receipts = db.rawDb.prepare('SELECT provider,model,outcome,measurement,cacheReported,cached,input FROM model_usage ORDER BY seq').all()
    writeFileSync(join(directory, label + '.jsonl'), raw.join('\n') + '\n')
    writeFileSync(join(directory, label + '-收据.json'), JSON.stringify(receipts, null, 2))
    assert.equal(raw.length, 12, outcome.text)
    assert.equal(outcome.stoppedReason, 'max_turns')
    assert.equal(receipts.length, fallback ? 13 : 12)
    for (const [k, { provider, failed, i }] of attempts.entries()) {
      assert.equal(provider, fallback && i === 7 && !failed ? 'silent' : route(i))
      const receipt = receipts[k]
      assert.equal(receipt.provider, provider)
      assert.equal(receipt.model, 'fixture')
      assert.equal(receipt.outcome, failed ? 'failed' : 'ok')
      if (failed) continue
      assert.equal(receipt.measurement, 'measured')
      assert.equal(receipt.cacheReported, Number(['report', 'zero'].includes(provider)))
      assert.equal(receipt.cached, provider === 'report' && i !== 1 ? 12 : 0)
      assert.equal(receipt.input, 40)
    }
    const transcript = store.loadTranscript(sessionId)
    const tools = transcript.filter(m => m.role === 'tool')
    assert.equal(tools.length, 12)
    const expand = createLcmTools(store).find(t => t.name === 'lcm_expand')
    for (const [index, tool] of tools.entries()) {
      const range = { startSeq: tool.seq, endSeq: tool.seq, includeTranscript: true }
      assert.equal(expand.execute(range, sessionId).transcript[0].content, JSON.stringify(report(index + 1)))
      assert.throws(() => expand.execute({ ...range, sessionId: 'outside' }, sessionId), /current session/)
    }
    assert.equal(store.listSummaryNodes(sessionId).length, summaries.length)
    if (!window) assert.equal(summaries.length, 0)
    if (short) {
      assert(raw[0].includes('仅本模型可见。'))
      assert.equal(tools[0].content.length, 201)
      assert.equal(prompts.length, 1)
      assert(prompts[0].includes('检查十二份报告。'))
      assert(!prompts[0].includes('仅本模型可见。'))
    }
    for (const node of summaries) {
      assert(node.metadata.taintTags.includes('sensitivity:l4'))
      assert.deepEqual(expand.execute({ nodeId: node.nodeId, includeTranscript: true }, sessionId).transcript.map(m => m.content),
        transcript.filter(m => m.seq >= node.startSeq && m.seq <= node.endSeq).map(m => m.content))
    }
    return { raw, bodies: raw.map(line => JSON.parse(line)), attempts, summaries }
  } finally {
    server.close()
    db.close()
  }
}

function measure(label, trace) {
  const { rows, ...stats } = meter(trace.bodies)
  writeFileSync(join(directory, label + '-计价.json'), JSON.stringify({ rows, ...stats }, null, 2))
  console.log(label, JSON.stringify(stats))
  return stats
}

function same(raw, expected, label) {
  assert.equal(raw.length, 12)
  assert.equal(expected.length, raw.length)
  const changed = raw.flatMap((line, index) => Buffer.from(line).equals(Buffer.from(expected[index])) ? [] : [index + 1])
  console.log(label, '整次请求不同的步数', changed)
  assert.deepEqual(changed, [], label)
}

const folded = await sample('每批2', { foldBatchSize: 2 })
const full = await sample('每批9', { foldBatchSize: 9 })
const low = measure('每批2', folded)
const high = measure('每批9', full)
assert.deepEqual([low.input, low.cached, low.discount], [22796, 11764, 0.0122084])
assert.deepEqual([high.input, high.cached, high.discount], [36012, 30064, 0.0089544])

test('无缓存报告的 12 步与原请求逐字节相同', async () => {
  const silent = await sample('未报')
  assert.deepEqual(measure('未报', silent), low)
  same(silent.raw, folded.raw, '每批2')
  if (baseline) same(silent.raw, readFileSync(join(baseline, '未报.jsonl'), 'utf8').trimEnd().split('\n'), '原版')
})

for (const provider of ['report', 'zero']) {
  test(provider + ' 的有效收据保留原始长结果，包括明确报告零命中', async () => {
    const cached = await sample(provider, { route: () => provider })
    const stats = measure(provider, cached)
    assert.deepEqual(stats.changes, [])
    assert.deepEqual(stats, high)
    same(cached.raw, full.raw, '每批9')
  })
}

test('同模型在两个连接间往返，每一步按本次连接决定', async () => {
  const route = i => i >= 7 && i < 10 ? 'silent' : 'report'
  const mixed = await sample('切换', { route })
  same(mixed.raw, full.raw.map((line, k) => route(k + 1) === 'report' ? line : folded.raw[k]), '切换')
})

test('流式主连接第 7 步失败时，备用连接仍按自己的能力组装', async () => {
  const trace = await sample('回退', { route: () => 'report', fallback: true })
  const failed = trace.attempts.filter(a => a.failed)
  assert.equal(failed.length, 1)
  assert.ok(Buffer.from(failed[0].line).equals(Buffer.from(full.raw[6])))
  same(trace.raw, full.raw.map((line, k) => k === 6 ? folded.raw[k] : line), '回退')
})

test('普通 Messages 请求即使漏报，仍按协议保留已发消息和缓存标记', async () => {
  const { bodies } = await sample('协议', { route: () => 'messages', plain: true })
  const changes = []
  for (const [k, body] of bodies.entries()) {
    assert.equal(body.system.at(-1).cache_control.type, 'ephemeral')
    assert.equal(body.messages.length, 1 + 2 * k)
    if (!k) continue
    const last = bodies[k - 1].messages
    if (JSON.stringify(body.messages.slice(0, last.length)) !== JSON.stringify(last)) changes.push(k + 1)
    assert(body.cache_control?.type === 'ephemeral' || body.messages.at(-2).content.at(-1).cache_control?.type === 'ephemeral')
  }
  console.log('Messages 改写步数', changes)
  assert.deepEqual(changes, [])
})

test('按实际发送长度触发 70% 压缩，并能安全展开', async () => {
  const window = 5000
  const first = t => t.bodies.findIndex(body => JSON.stringify(body).includes('LCM Summary node=')) + 1
  const control = await sample('水位对照', { window, foldBatchSize: 9 })
  const cached = await sample('水位实测', { window, route: () => 'report' })
  console.log('窗口', window, '首次携带摘要的请求', first(control), first(cached))
  assert.ok(first(control) > 1)
  assert.equal(first(cached), first(control))
  assert.ok(cached.summaries.length > 0)
})

test('短工具结果折叠后反而更长时，按选中视图的水位调度，摘要排除私有上下文', async () => {
  const first = t => t.raw.findIndex(line => line.includes('LCM Summary node=')) + 1
  const opts = { window: 920, short: true }
  const folded = await sample('短输出未报', opts)
  const full = await sample('短输出未折', { ...opts, foldBatchSize: 9 })
  const cached = await sample('短输出缓存', { ...opts, route: () => 'report' })
  console.log('窗口 920，首次携带摘要的请求，折叠、完整、实报', first(folded), first(full), first(cached))
  assert.equal(first(folded), 11)
  assert.equal(first(full), 12)
  assert.equal(first(cached), first(full))
})
