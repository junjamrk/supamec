import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { inspect } from 'node:util'
import { ProviderAccess } from '../model/provider-access.ts'
import { ProviderConnections } from '../model/provider-connections.ts'
import type { ProviderKeychain } from '../model/provider-keychain.ts'
import { createModelRouter, providerCommandAuthSchema, providersStoreSchema, type ModelRouterOptions } from '../model/router.ts'
import { UsageLedger } from '../model/usage.ts'
import type { ChatTurnRequest } from '../ports.ts'
import { Store } from '../storage/store.ts'

const KEY = 'sk-the-owners-real-key-0123456789'
const REMOTE = 'https://remote.test/v1'

function openStore(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'providers-'))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, store }
}

async function listen(t: TestContext, handler: RequestListener) {
  const server = createServer((req, res) => { req.resume(); handler(req, res) })
  t.after(() => { server.closeAllConnections(); server.close() })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
}

type Provider = { id: string; baseUrl: string; firstParty?: boolean }

/** The router Core builds for the chief, with a key saved for each provider. */
function router(store: Store, providers: Provider[], options: ModelRouterOptions = {}) {
  const usage = new UsageLedger({ db: store.rawDb, owner: 'owner', now: Date.now })
  const [first, ...others] = providers.map(({ id }) => ({ providerId: id, model: 'm' }))
  return createModelRouter({
    role: 'chief', getUsage: () => usage, hasSecret: () => true, secretFor: () => KEY, sleep: async () => {},
    providersStore: providersStoreSchema.parse({ roleBindings: { chief: { primary: first, fallbacks: others } } }),
    customProviders: providers.map(provider => ({
      ...provider, kind: 'openai-compatible' as const, wireApi: 'chat' as const, defaultModel: 'm',
      authCommand: providerCommandAuthSchema.parse({ command: 'supamec-provider-key', args: ['a'.repeat(64)] }),
    })),
    ...options,
  })
}

const question = (sensitivity: ChatTurnRequest['sensitivity'] = 'normal'): ChatTurnRequest =>
  ({ instructions: '', messages: [{ role: 'user', content: 'a question' }], tools: [], sensitivity })
const completion = (content: string) => ({
  model: 'm', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
  usage: { prompt_tokens: 60, completion_tokens: 40, total_tokens: 100 },
})

it('saving a provider writes its key to no file, and a key pasted into another field is refused', t => {
  const { dir, store } = openStore(t)
  const keys = new Map<string, string>()
  const keychain = { put: (id: string, key: string) => keys.set(id, key), get: (id: string) => keys.get(id) }
  const connections = new ProviderConnections({
    store, owner: 'owner', stateDir: dir, access: new ProviderAccess(dir, keychain as unknown as ProviderKeychain), now: () => 1, reload() {},
  })
  const save = (name: string) => connections.save({ name, baseUrl: REMOTE, wireApi: 'chat', models: ['m'], defaultModel: 'm', secret: KEY })
  assert.throws(() => save('my ' + KEY), { message: 'credential_in_metadata' })
  save('mine')
  assert.deepEqual([...keys.values()], [KEY])
  assert.ok(readdirSync(dir).includes('providers.json'))
  for (const file of readdirSync(dir)) assert.ok(!readFileSync(join(dir, file)).includes(KEY), file)
})

it('a provider that repeats the key back gets no answer shown, and the key is in no error or usage record', async t => {
  const { store } = openStore(t)
  let reply: { status: number; type: string; body: string } | undefined
  const baseUrl = await listen(t, (_req, res) => {
    const { status, type, body } = reply!
    res.writeHead(status, { 'content-type': type })
    res.write(body.slice(0, body.indexOf(KEY) + 9))
    setImmediate(() => res.end(body.slice(body.indexOf(KEY) + 9)))
  })
  const telemetry: unknown[] = []
  const chief = router(store, [{ id: 'local', baseUrl }], { onTelemetry: entry => telemetry.push(entry) })
  const streamed = async () => {
    let text = ''
    for await (const chunk of chief.streamTurn(question())) if (chunk.type === 'text_delta') text += chunk.delta
    return text
  }
  const events = (...pieces: string[]) => pieces.map(content => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`).join('') + 'data: [DONE]\n\n'

  reply = { status: 200, type: 'application/json', body: JSON.stringify(completion('fine')) }
  assert.equal((await chief.turn(question())).text, 'fine')
  reply = { status: 200, type: 'text/event-stream', body: events('fi', 'ne') }
  assert.equal(await streamed(), 'fine')

  for (const [ask, status, type, body] of [
    [() => chief.turn(question()), 200, 'application/json', JSON.stringify(completion('you sent ' + KEY))],
    [() => chief.turn(question()), 401, 'application/json', JSON.stringify({ error: { message: 'bad key ' + KEY } })],
    [streamed, 200, 'text/event-stream', events('you sent ' + KEY.slice(0, 12), KEY.slice(12))],
  ] as const) {
    reply = { status, type, body }
    const error = await ask().then(answer => assert.fail('answered: ' + inspect(answer)), (error: unknown) => error)
    assert.ok(!inspect(error, { depth: null, showHidden: true }).includes(KEY))
  }
  assert.ok(!inspect([telemetry, store.rawDb.prepare('SELECT * FROM model_usage').all()], { depth: null }).includes(KEY))
})

it('a redirect is not followed, so the key and the question stay with the provider the owner chose', async t => {
  const { store } = openStore(t)
  let elsewhere = 0, asked = 0
  const other = await listen(t, (_req, res) => {
    elsewhere++
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(completion('hello')))
  })
  const chosen = await listen(t, (_req, res) => { asked++; res.writeHead(307, { location: other + '/chat/completions' }).end() })
  await assert.rejects(router(store, [{ id: 'chosen', baseUrl: chosen }]).turn(question()))
  assert.ok(asked > 0)
  assert.equal(elsewhere, 0)
})

it('a provider on another computer is refused unless the connection is encrypted', t => {
  const { store } = openStore(t)
  assert.doesNotThrow(() => router(store, [{ id: 'remote', baseUrl: REMOTE }]))
  assert.throws(() => router(store, [{ id: 'remote', baseUrl: 'http://remote.test/v1' }]), { kind: 'route' })
})

it('private content is never sent to a remote model, not even one marked as trusted', async t => {
  const { store } = openStore(t)
  let sent = 0
  const chief = router(store, [{ id: 'remote', baseUrl: REMOTE, firstParty: true }], {
    transport: async () => { sent++; return Response.json(completion('hello')) },
  })
  await assert.rejects(chief.turn(question('l4')), { code: 'policy_violation' })
  await assert.rejects(chief.turn(question('unknown')), { code: 'policy_violation' })
  assert.equal(sent, 0)
  assert.equal((await chief.turn(question())).text, 'hello')
})

it('when the model on this Mac fails, private content does not go to its remote fallback', async t => {
  const { store } = openStore(t)
  const sent: string[] = []
  const chief = router(store, [{ id: 'local', baseUrl: 'http://127.0.0.1:9/v1' }, { id: 'remote', baseUrl: REMOTE }], {
    transport: async input => {
      const { hostname } = new URL(String(input))
      sent.push(hostname)
      return hostname === '127.0.0.1' ? new Response('down', { status: 503 }) : Response.json(completion('from afar'))
    },
  })
  await assert.rejects(chief.turn(question('l4')))
  assert.ok(sent.length > 0 && !sent.includes('remote.test'))
  assert.equal((await chief.turn(question())).text, 'from afar')
})

it('requests stop at the owner\'s daily token limit, also after a restart', async t => {
  const { store } = openStore(t)
  let sent = 0
  const start = () => router(store, [{ id: 'remote', baseUrl: REMOTE }], {
    maxDailyTokens: 150, transport: async () => { sent++; return Response.json(completion('hello')) },
  })
  await start().turn(question())
  await start().turn(question())
  await assert.rejects(start().turn(question()), { code: 'MODEL_BUDGET_EXCEEDED' })
  assert.equal(sent, 2)
})
