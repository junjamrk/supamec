import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Store } from '../../core/storage/store.ts'
import { createModelRouter } from '../../core/model/router.ts'
import { buildHttpRequestForCandidate } from '../../core/model/router/wire.ts'
import { UsageLedger } from '../../core/model/usage.ts'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')

function request(model, history = []) {
  const user = content => ({ role: 'user', content })
  return { model, instructions: '固定', sensitivity: 'normal', tools: [],
    messages: [user('折叠'), ...history], selectMessages: supported => [user(supported ? '完整' : '折叠'), ...history] }
}

test('只按实际协议、已有断点和原生地址判断，未知兼容地址不得仅凭路径或模型名开启', () => {
  const proxy = 'https://openrouter.ai/api/v1'
  const openai = 'https://api.openai.com/v1'
  for (const [baseUrl, model, wireApi, known] of [
    [openai, 'm', 'chat', true], [openai, 'm', 'responses', true],
    [proxy, 'anthropic/m', 'responses', true], [proxy, 'anthropic/m', 'chat', true],
    [proxy, 'qwen/qwen-plus', 'chat', true], [proxy, 'qwen/qwen3.5-plus-02-15', 'chat', false],
    ['https://openrouter.ai.invalid/api/v1', 'anthropic/m', 'chat', false],
    ['https://example.invalid/v1', 'm', 'responses', false],
  ]) {
    const providers = new Map([['p', { kind: 'openai-compatible', baseUrl }]])
    const history = []
    let previous = []
    for (let i = 1; i <= 5; ++i) {
      const result = buildHttpRequestForCandidate(providers, { providerId: 'p', model, wireApi }, request(model, history), true)
      const body = JSON.parse(result.body)
      const messages = body.messages ?? body.input
      assert.equal(result.body.includes('完整'), known, baseUrl + ' ' + model + ' ' + wireApi)
      assert.equal(result.body.includes('折叠'), !known)
      assert.equal(JSON.stringify(messages.slice(0, previous.length)), JSON.stringify(previous))
      if (known && baseUrl === proxy && i > 1) {
        assert(body.cache_control || JSON.stringify(messages.slice(1)).includes('cache_control'))
      }
      previous = messages
      history.push({ role: 'assistant', content: '答' + i }, { role: 'user', content: '问' + i })
    }
    console.log(baseUrl, wireApi, model, '五轮前缀不变，完整', known)
  }
})

test('明确为零、漏报、估计、无效值分开处理，换模型和重绑地址不串用', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const ledger = new UsageLedger({ db: store.rawDb, owner: 'owner', now: () => Date.now() })
  const contents = []
  const provider = { id: 'p', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1', defaultModel: 'm' }
  const router = createModelRouter({ providerId: 'p', customProviders: [provider], role: 'chief', getUsage: () => ledger,
    async transport(url, opts) {
      const { model, messages } = JSON.parse(opts.body)
      contents.push(messages[1].content)
      const usage = { prompt_tokens: 20, completion_tokens: 2 }
      if (model === 'estimate') delete usage.completion_tokens
      if (model !== 'none' && contents.length !== 2 && new URL(url).port === '1') {
        usage.prompt_tokens_details = { cached_tokens: model === 'invalid' ? 21 : 0 }
      }
      return Response.json({ model, choices: [{ message: { role: 'assistant', content: '好' } }], usage })
    },
  })
  for (const name of ['m', 'm', 'm', 'none', 'none', 'invalid', 'invalid', 'estimate', 'estimate']) {
    assert.equal((await router.turn(request('p:' + name))).text, '好')
  }
  router.registerProvider({ ...provider, baseUrl: 'http://127.0.0.1:2/v1' })
  await router.turn(request('p:m'))
  const rows = store.rawDb.prepare('SELECT cacheReported FROM model_usage ORDER BY seq').all()
  assert.deepEqual(rows.map(r => r.cacheReported), [1, 0, 1, 0, 0, 0, 0, 0, 0, 0])
  console.log('实际历史', contents)
  assert.deepEqual(contents, ['折叠', '完整', '完整', ...Array(7).fill('折叠')])
})

test('显式注册的 SDK 实测后也保护原历史，重新注册后需重新确认', async t => {
  const db = new Store(':memory:')
  t.after(() => db.close())
  const ledger = new UsageLedger({ db: db.rawDb, owner: 'owner', now: () => Date.now() })
  const router = createModelRouter({ role: 'chief', getUsage: () => ledger })
  const contents = []
  const finishReason = { unified: 'stop', raw: 'stop' }
  const usage = { inputTokens: { total: 10, noCache: 8, cacheRead: 2, cacheWrite: 0 },
    outputTokens: { total: 2, text: 2, reasoning: 0 } }
  const provider = { specificationVersion: 'v4', languageModel: modelId => ({
    specificationVersion: 'v4', provider: 'fixture', modelId, supportedUrls: {},
    async doGenerate({ prompt }) {
      contents.push(prompt.at(-1).content[0].text)
      return { content: [{ type: 'text', text: '好' }], finishReason, usage, warnings: [] }
    },
    async doStream({ prompt }) {
      contents.push(prompt.at(-1).content[0].text)
      return { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: 'stream-start', warnings: [] })
        controller.enqueue({ type: 'text-start', id: 't' })
        controller.enqueue({ type: 'text-delta', id: 't', delta: '好' })
        controller.enqueue({ type: 'text-end', id: 't' })
        controller.enqueue({ type: 'finish', finishReason, usage })
        controller.close()
      } }) }
    },
  }) }
  router.registerSdkProvider('fixture', provider)
  const req = request('fixture:m')
  assert.equal((await router.turn(req)).text, '好')
  const stream = await Array.fromAsync(router.streamTurn(req))
  assert(stream.some(c => c.type === 'text_delta' && c.delta === '好'))
  assert.equal((await router.turn(req)).text, '好')
  router.registerSdkProvider('fixture', provider)
  assert.equal((await router.turn(req)).text, '好')
  assert.equal(db.rawDb.prepare('SELECT count(*) n FROM model_usage WHERE cacheReported=1 AND cached=2').get().n, 4)
  assert.deepEqual(contents, ['折叠', '完整', '完整', '折叠'])
})
