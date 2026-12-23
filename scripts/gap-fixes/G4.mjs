import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { z } from 'zod'
import { isolate } from '../connect-reading/core.mjs'
import { chatReply, nativeReply } from '../connect-reading/fixture-model.mjs'
import { examples, toItem } from '../connect-reading/corpus.mjs'
import { conversationDecision, readJudgment } from '../../core/reading/rubric.ts'
import { digestRequest } from '../../core/reading/window.ts'
import { buildHttpRequestForCandidate } from '../../core/model/router/wire.ts'

function content(blocks) {
  return Array.isArray(blocks) ? blocks.map(block => block.text).join('') : blocks
}
function marked(block) {
  return block?.cache_control?.type === 'ephemeral'
}
function counter(path, model) {
  if (model === 'estimate') return undefined
  if (model === 'none') return { prompt_tokens: 100, completion_tokens: 5 }
  if (model === 'other') return { prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 30 }
  if (path === '/v1/messages') return { input_tokens: 40, cache_creation_input_tokens: 30, cache_read_input_tokens: 30, output_tokens: 5 }
  if (path === '/v1/chat/completions') return { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: model === 'zero' ? 0 : 30 } }
  return { input_tokens: 100, output_tokens: 5, input_tokens_details: { cached_tokens: 30 } }
}
function serve(calls) {
  return createServer(async (req, res) => {
    const chunks = []
    for await (const part of req) chunks.push(part)
    const body = JSON.parse(Buffer.concat(chunks))
    const path = req.url
    const { model } = body
    const usage = counter(path, model)
    const input = body.messages ?? body.input
    const user = content(Array.isArray(input) ? input.at(-1).content : input)
    const parsed = user?.startsWith('{') && JSON.parse(user)
    calls.push({ path, body, user, parsed })
    const send = reply => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ...reply, usage }))
    }
    if (body.questions) return send(nativeReply(body, 1, path === '/v1/systemone'))
    const text = JSON.stringify(parsed?.questions ? chatReply(parsed, 1) : { findings: [] })
    if (path === '/v1/messages' && body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of [
        { type: 'message_start', message: { model, usage: { ...usage, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
      return res.end()
    }
    if (path === '/v1/messages') return send({ model, id: 'm', role: 'assistant', type: 'message',
      content: [{ type: 'text', text }], stop_reason: 'end_turn' })
    if (path === '/v1/responses') return send({ model, output_text: text, status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] })
    return send({ model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] })
  })
}

async function exercise(core, url, calls) {
  const routes = ['anthropic', 'chat', 'responses']
  writeFileSync(join(core.stateDir, 'providers.json'), JSON.stringify({
    version: 1, activeProviderId: 'p-anthropic', activeModel: 'sample',
    customProviders: routes.map(wireApi => ({
      id: 'p-' + wireApi, kind: wireApi === 'anthropic' ? 'anthropic' : 'openai-compatible',
      baseUrl: url, wireApi, defaultModel: 'sample',
    })),
  }))
  const daemon = await core.start()
  const router = daemon.roleRouters.chief
  const failures = []
  function check(ok, label) {
    if (!ok) failures.push(label)
  }
  const request = {
    instructions: '固定指令', sensitivity: 'normal',
    tools: [{ name: 'read', description: '读取', parameters: { type: 'object', properties: {} } }],
    messages: [{ role: 'user', content: '第一次' }, { role: 'assistant', content: '回复' }, { role: 'user', content: '第二次' }],
  }
  const sys = body => marked(body.system?.at(-1)) && content(body.system) === request.instructions
  const history = body => marked(body.messages.at(-2).content.at(-1))
  for (const route of routes) {
    const req = { ...request, model: 'p-' + route + ':sample' }
    for (const stream of [false, true]) {
      if (stream) {
        const chunks = []
        for await (const chunk of router.streamTurn(req)) chunks.push(chunk)
        assert(chunks.some(c => c.type === 'text_delta'))
      } else await router.turn(req)
      const { body, user } = calls.at(-1)
      assert.equal(user, '第二次')
      assert.equal(Boolean(body.stream), stream)
      if (route === 'anthropic') {
        console.log('对话', { stream, 系统: sys(body), 历史: history(body) })
        check(sys(body) && history(body), '系统与历史断点 ' + stream)
        assert(!JSON.stringify(body.messages.at(-1)).includes('cache_control'))
        assert.equal(body.tools[0].description, '读取')
      } else assert(!JSON.stringify(body).includes('cache_control'))
    }
  }
  await router.turn({ ...request, instructions: '', model: 'p-anthropic:sample',
    messages: [{ role: 'user', content: '一次' }] })
  check(marked(calls.at(-1).body.tools.at(-1)), '无系统指令时工具末尾')
  assert(!JSON.stringify(calls.at(-1).body.messages).includes('cache_control'))
  const toolCall = { name: 'read', callId: 'id', argumentsJson: '{}' }
  const chain = [{ role: 'user', content: '读取' }, { role: 'assistant', content: '', toolCalls: [toolCall] },
    { role: 'tool', name: 'read', callId: 'id', output: '材料' }, { role: 'user', content: '解释' }]
  for (const n of [3, 4]) {
    await router.turn({ ...request, model: 'p-anthropic:sample', messages: chain.slice(0,n) })
    assert(history(calls.at(-1).body))
    assert.equal(calls.at(-1).body.messages.at(-2).content.at(-1).type, n === 3 ? 'tool_use' : 'tool_result')
  }
  await router.structured.generate({ purpose: 'knowledge', promptVersion: '1', sensitivity: 'normal',
    instructions: '抽取', context: '测试', schemaName: 'empty', output: z.object({ findings: z.array(z.string()) }) })
  assert.equal(calls.at(-1).path, '/v1/messages')
  check(marked(calls.at(-1).body.system.at(-1)), '结构化请求断点')
  for (const model of ['zero','none','estimate','other']) await router.turn({ ...request, model: 'p-chat:' + model })
  const port = daemon.readingModels()
  const ctx = { source: 'fixture', session: 'demo', sensitivity: 'normal' }
  const row = examples[0]
  const judge = conversationDecision([toItem(row)])
  const lines = new Map([['a', { id: 'a', at: 1, own: true, text: '测试材料' }]])
  const digest = digestRequest(ctx, 'group', lines, [])
  for (const route of [...routes, 'openai', 'systemone']) {
    const native = !routes.includes(route)
    const { id } = await core.api('models/connections', 'POST', {
      name: 'read-' + route, baseUrl: url, wireApi: native ? 'chat' : route, models: ['fixture-a'],
      ...(native && { decision: route }),
    })
    await core.api('models/connections/uses','PUT',{ purpose: 'reading', selected: { kind: 'provider', id, model: 'fixture-a' } })
    for (const stage of native ? ['judge'] : ['judge', 'digest']) {
      const decision = stage === 'judge'
      const result = decision ? await port.decide(judge, ctx) : await port.extract(digest, ctx)
      assert.equal(result.status, 'answered', route + ' ' + stage + ' ' + result.reason)
      if (decision) assert.deepEqual(readJudgment(result.answers[row.id]), row.expected)
      else assert.deepEqual(result.answers, { findings: [] })
      const { body, parsed, user } = calls.at(-1)
      const key = decision ? 'questions' : 'schema'
      const text = native ? JSON.stringify(body) : user
      const keys = Object.keys(native ? body : parsed)
      const index = Buffer.byteLength(text.slice(0, text.indexOf('"' + key + '"')))
      console.log(route, stage, '顺序', keys, '标准前字节', index, '共', Buffer.byteLength(text))
      check(keys[0] === key, route + '/' + stage + ' 标准在材料前')
      if (route === 'anthropic') {
        const blocks = body.messages[0].content
        check(marked(body.system.at(-1)) && marked(blocks[0]) && !marked(blocks.at(-1)) &&
          blocks[0].text === JSON.stringify({ [key]: parsed[key] }).slice(0,-1), '阅读断点 ' + stage)
      } else assert(!JSON.stringify(body).includes('cache_control'))
      if (!native && decision) assert.deepEqual(parsed.questions, judge.questions)
      if (!decision) assert.deepEqual(parsed.evidence, digest.evidence)
    }
  }
  const report = await core.api('models/usage')
  assert.equal(report.items.length, calls.length)
  for (const row of report.items.toReversed()) {
    const expected = ['none','estimate'].includes(row.model) ? null : row.model === 'zero' ? 0 : 0.3
    console.log(row.seq, row.model, row.stage ?? row.purpose, row.measurement, row.cached, '/', row.input, '占比', row.cacheHitRatio)
    check(row.cacheHitRatio === expected, '第 ' + row.seq + ' 次占比应为 ' + expected)
    if (expected != null) check(row.input === 100 && row.cached === expected * 100, '回执计数 ' + row.seq)
  }
  for (const host of ['openrouter.ai','openrouter.ai.invalid']) {
    const route = { providerId: 'proxy', model: 'anthropic/claude-fixture', wireApi: 'chat' }
    const providers = new Map([['proxy', { kind: 'openai-compatible', baseUrl: 'https://' + host + '/api/v1' }]])
    const { messages } = JSON.parse(buildHttpRequestForCandidate(providers, route, request, false).body)
    check((marked(messages[0].content.at(-1)) && marked(messages.at(-2).content.at(-1))) === (host === 'openrouter.ai'), '代理域名 ' + host)
  }
  const proxy = { providerId: 'proxy', model: 'anthropic/claude-fixture', wireApi: 'responses' }
  const providers = new Map([['proxy', { kind: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1' }]])
  const bodyOf = candidate => JSON.parse(buildHttpRequestForCandidate(providers, candidate, request, false).body)
  assert(marked(bodyOf(proxy)))
  assert(marked(bodyOf({ ...proxy, wireApi: 'chat', model: 'qwen/qwen-plus' }).messages[0].content[0]))
  assert(!JSON.stringify(bodyOf({ ...proxy, wireApi: 'chat', model: 'qwen/qwen3.5-plus-02-15' })).includes('cache_control'))
  await core.stop()
  await core.start()
  assert.deepEqual((await core.api('models/usage')).items, report.items)
  assert.deepEqual(failures, [])
  console.log('通过。回环逐次收据、重开、普通与流式、结构化、双原生决策、判断及摘读。')
}

async function main() {
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
  const calls = []
  const server = serve(calls).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port + '/v1'
  const core = await isolate({ allow: [url] })
  try { await exercise(core, url, calls) } finally {
    await core.stop()
    server.close()
    server.closeAllConnections()
  }
}
await main()
