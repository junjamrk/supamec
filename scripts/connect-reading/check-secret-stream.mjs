import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { z } from 'zod'
import { createModelRouter, providersStoreSchema } from '../../core/model/router.ts'
import { loadAiSdk } from '../../core/model/router/wire.ts'
import { callProvider, fetchProviderModels } from '../../core/model/provider-call.ts'
import { UsageLedger } from '../../core/model/usage.ts'
import { Store } from '../../core/storage/store.ts'
import { leakCheck } from './scan.mjs'

async function checkSecretStream() {
  const state = process.env.MEC_STATE_DIR
  if (process.env.MEC_NETWORK_DISABLED !== '1' || !state || state === process.env.HOME) throw Error('Requires isolation')

  // Never print output, assertion operands, SDK errors or request headers.
  const tokens = Array.from({ length: 2 }, () => randomBytes(32).toString('hex'))
  const scan = leakCheck(tokens)
  const telemetry = []
  const failures = []
  let mode = 'clean', requests = 0, lookups = 0, mismatch = false
  let release, rotation = 0
  const encoded = text => [...text].map(char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')).join('')
  const frame = data => 'data: ' + JSON.stringify(data) + '\n\n'
  const chat = (delta, end = false) => frame({
    id: 'reply', model: 'fixture', created: 1,
    choices: [{ index: 0, delta, finish_reason: end ? 'stop' : null }],
  })
  const done = chat({}, true) + 'data: [DONE]\n\n'
  const server = createServer((request, response) => {
    request.resume()
    requests++
    const index = request.url.startsWith('/one/') ? 0 : 1
    const token = mode === 'rotate' ? tokens.find(entry => request.headers.authorization === 'Bearer ' + entry) : tokens[index]
    if (!token) { mismatch = true; return response.writeHead(401).end() }
    mismatch ||= (request.headers.authorization !== 'Bearer ' + token && request.headers['x-api-key'] !== token)
    const a = token.slice(0, 32), b = token.slice(32)
    const json = value => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    const payload = content => ({ model: 'fixture', created: 1,
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }] })
    if (mode === 'escaped' || mode === 'models') {
      const body = mode === 'models' ? { data: [{ id: token }] } : payload(token)
      return response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify(body).replace(token, encoded(token)))
    }
    if (mode === 'nested') return json(payload('{"answer":"' + encoded(token) + '"}'))
    if (mode === 'blocks') return json({ content: [{ type: 'text', text: a }, { type: 'text', text: b }] })
    if (mode === 'approved') return json(payload('ordinary reply'))
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    if (mode === 'clean') {
      response.write(chat({ content: 'first.' }))
      release = () => response.end(chat({ content: ' second.' }) + done)
      return
    }
    if (mode === 'prefix') return response.end(chat({ content: a }) + chat({ content: '!' }) + done)
    if (mode === 'inner-escape') {
      const inner = encoded(token)
      return response.end(chat({ content: inner.slice(0, 35) }) + chat({ content: inner.slice(35) }) + done)
    }
    if (mode === 'combined') return response.end(chat({ reasoning_content: a }) + chat({ content: b }) + done)
    if (mode === 'mixed') {
      return response.end(chat({ content: a }) + chat({ reasoning_content: 'unrelated' }) + chat({ content: b }) + done)
    }
    if (mode === 'tool') {
      const tool = (args, first) => chat({ tool_calls: [{
        index: 0, ...(first ? { id: 'call', type: 'function' } : {}),
        function: { ...(first ? { name: 'lookup' } : {}), arguments: args },
      }] })
      return response.end(tool('{"q":"' + a, true) + tool(b + '"}', false) + done)
    }
    if (mode === 'responses') {
      return response.end(frame({ type: 'response.output_text.delta', delta: a }) +
        frame({ type: 'response.output_text.delta', delta: b }) + 'data: [DONE]\n\n')
    }
    if (mode === 'anthropic') {
      const piece = text => frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
      return response.end(piece(a) + piece(b) + frame({ type: 'message_stop' }))
    }
    const channel = mode === 'reasoning' ? 'reasoning_content' : 'content'
    const first = chat({ [channel]: a })
    const next = chat({ [channel]: b }).replace(b, encoded(b))
    response.write(first.slice(0, 12))
    setImmediate(() => response.end(first.slice(12) + next + done))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const store = new Store(join(state, 'stream.sqlite'))
  const ledger = new UsageLedger({ db: store.rawDb, owner: 'fixture', now: Date.now })
  const source = (wireApi, index) => ({
    id: 'fixed-' + index, revision: randomUUID(), baseUrl: origin + (index === 0 ? '/one' : '/two'),
    wireApi, kind: wireApi === 'anthropic' ? 'anthropic' : 'openai-compatible', models: ['fixture'],
    authCommand: { command: 'supamec-provider-key', args: [String(index).repeat(64)] },
  })
  function client(wireApi = 'chat', index = 0) {
    const item = source(wireApi, index)
    return createModelRouter({
      role: 'chief', providersStore: providersStoreSchema.parse({ customProviders: [item] }),
      providerId: item.id, getUsage: () => ledger, hasSecret: () => true,
      onTelemetry: entry => telemetry.push(entry),
      secretFor(id, url, account) {
        lookups++
        if (id === item.id && url === item.baseUrl && account === item.authCommand.args[0]) return mode === 'rotate' ? tokens[rotation++ % 2] : tokens[index]
        mismatch = true
      },
      transport(input, init) {
        if (new URL(String(input)).origin !== origin) throw Error('Unexpected destination')
        return fetch(input, init)
      },
    })
  }
  const router = client()
  const input = { instructions: 'test', messages: [], tools: [], sensitivity: 'normal' }
  const sdk = router.resolveSdkModel('fixed-0', 'fixture')
  const { ai } = loadAiSdk()
  const api = { model: sdk, prompt: 'hi', maxRetries: 0, onError() {} }
  const http = (model = router) => model.streamTurn(input)
  const sdkStream = () => ai.streamText(api).fullStream
  async function blocked(label, operation) {
    let refused = false, exposed = false
    const collected = []
    const emit = value => collected.push(value)
    try { emit(await operation(emit)) } catch (error) {
      refused = true
      emit(inspect(error, { depth: null }))
    }
    const combined = collected.map(value => typeof value === 'string' ? value : JSON.stringify(value)).join('')
    try { scan.clean(combined) } catch { exposed = true }
    if (tokens.some(value => combined.includes(value.slice(0, 32)))) exposed = true
    if (!refused || exposed) failures.push(label)
  }
  async function stream(iterable, emit) {
    let text = ''
    for await (const item of iterable) {
      if (item.type === 'error') throw item.error
      emit(item)
      text += item.delta ?? item.text ?? ''
      emit(text)
    }
  }
  async function incremental(iterable) {
    let text = '', early = true
    const timer = setTimeout(() => { early = false; release?.() }, 1_500)
    try {
      for await (const item of iterable) {
        if (item.type !== 'text-delta' && item.type !== 'text_delta') continue
        text += item.delta ?? item.text
        if (text === 'first.') release()
      }
      return early && text === 'first. second.'
    } finally { clearTimeout(timer) }
  }
  try {
    if (!await incremental(http()) || !await incremental(sdkStream())) failures.push('incremental')
    for await (const item of http()) {
      if (item.type === 'text_delta') break
    }
    release?.()
    mode = 'prefix'
    let prefix = ''
    for await (const item of http()) if (item.type === 'text_delta') prefix += item.delta
    if (prefix !== tokens[0].slice(0, 32) + '!') failures.push('diverged-prefix')
    for (mode of ['split', 'reasoning', 'tool', 'responses', 'anthropic', 'inner-escape', 'mixed', 'combined']) {
      const model = mode === 'responses' || mode === 'anthropic' ? client(mode) : router
      await blocked(mode, emit => stream(http(model), emit))
      if (mode === 'split') await blocked('sdk-split', emit => stream(sdkStream(), emit))
    }
    mode = 'rotate'
    await Promise.all([0, 1].map(index => blocked('sdk-rotate-' + index, emit => stream(sdkStream(), emit))))
    if (rotation !== 2) failures.push('rotation')
    mode = 'escaped'
    await blocked('http-json', () => router.turn(input))
    await blocked('sdk-json', () => ai.generateText(api))
    mode = 'blocks'
    await blocked('joined-blocks', () => client('anthropic').turn(input))
    mode = 'nested'
    await blocked('structured', () => router.structured.generate({
      purpose: 'chief', promptVersion: '1', sensitivity: 'normal', instructions: 'test', context: 'hi',
      schemaName: 'reply', output: z.object({ answer: z.string() }),
    }))
    const provider = source('chat', 0)
    await blocked('compact', () => callProvider({
      provider: { ...provider, local: true }, operation: 'chat/completions', context: { origin: 'owner', purpose: 'test' },
      body: {}, model: 'fixture', secret: tokens[0], ledger,
      decode: result => JSON.parse(result.choices[0].message.content),
    }))
    mode = 'models'
    await blocked('models', () => fetchProviderModels(provider.baseUrl, 'chat', tokens[0]))
    mode = 'approved'
    const both = await Promise.all([router.turn(input), client('chat', 1).turn(input)])
    if (both.some(row => row.text !== 'ordinary reply')) failures.push('concurrency')
    if (mismatch || lookups !== requests - 2) failures.push('route')
    const rows = store.rawDb.prepare('SELECT * FROM model_usage').all()
    if (rows.length !== requests - 1 || rows.filter(row => row.outcome === 'ok').length !== 5 ||
        rows.filter(row => row.outcome === 'interrupted').length !== 1 || rows.some(row => row.outcome === 'pending')) failures.push('accounting')
    scan.clean(JSON.stringify({ telemetry, rows }))
    scan.ps()
    scan.files(state)
    if (failures.length) {
      console.log('FAIL blocked or protected behavior missing in', failures.join(', '))
      process.exitCode = 1
    } else {
      console.log('PASS HTTP and SDK reject split or escaped output, including reasoning, tools, joined blocks and structured fields')
      console.log('PASS clean deltas arrive before completion, harmless partial matches round-trip, cancellation settles, concurrent routes resolve once per call')
      console.log('PASS no echo found in error details, telemetry, isolated state, SQLite or process arguments. Attempts', rows.length)
    }
  } catch {
    console.log('FAIL isolated stream check did not complete', mode)
    process.exitCode = 1
  } finally {
    server.closeAllConnections()
    server.close()
    store.close()
  }
}

if (import.meta.main) await checkSecretStream()
