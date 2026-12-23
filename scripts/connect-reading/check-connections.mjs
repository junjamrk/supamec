import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ProviderKeychain } from '../../core/model/provider-keychain.ts'
import { providersStoreSchema } from '../../core/model/router/types.ts'
import { isolate } from './core.mjs'
import { startFixture } from './fixture-server.mjs'
import { leakCheck } from './scan.mjs'

async function checkConnections() {
  const random = () => randomBytes(32).toString('hex')
  const secret = random(), password = random(), replacement = random()
  const scan = leakCheck([secret, password, replacement])
  let current = secret, checks = 0, attempts = 0, transferred = false
  const server = await startFixture({
    authorize(req) {
      attempts++
      if (req.headers.authorization !== 'Bearer ' + current) return false
      if (req.method === 'GET') checks++
      return true
    },
    capabilities: { decisions: true },
    respond: body => body.messages?.at(-1)?.content === 'OK' ? 'OK' : 'Fixture reply 1462',
  })
  const newServer = await startFixture({ authorize(req) { transferred ||= !!req.headers.authorization; return true } })
  const core = await isolate({ allow: [server.url, newServer.url] })
  const temporaryKeychain = { password, path: join(core.root, 'provider-fixture.keychain') }
  const keychain = new ProviderKeychain(core.stateDir, temporaryKeychain)
  const path = 'models/connections'
  const api = async (...args) => {
    const result = await core.api(...args)
    scan.clean(JSON.stringify(result))
    return result
  }
  const use = (purpose, selected) => api(path + '/uses', 'PUT', { purpose, selected })
  const stored = () => JSON.parse(readFileSync(join(core.stateDir, 'providers.json'), 'utf8'))
  const restart = async () => {
    await core.stop()
    return core.start({ temporaryKeychain })
  }
  try {
    await restart()
    const initial = await api(path)
    assert(!initial.thinking && !initial.reading && !initial.providers.length)
    const { presets } = await api(path + '/catalog')
    assert.equal(new Set(presets.map(p => p.id)).size, 43)
    assert(!presets.some(p => Object.hasOwn(p, 'models')))
    const sample = { name: 'Loopback', baseUrl: server.url, wireApi: 'chat', models: ['fixture-a', 'fixture-b'] }
    await api(path, 'POST', { ...sample, apiKey: secret }, 400)
    await api(path, 'POST', { ...sample, authCommand: { command: 'arbitrary' } }, 400)
    await api(path, 'POST', { ...sample, secret, name: secret }, 400)
    for (const field of [{ apiKey: secret }, { httpHeaders: { Authorization: secret } }, { models: [{ id: 'a', apiKey: secret }] }]) {
      assert.equal(providersStoreSchema.safeParse({ customProviders: [{ id: 'test', ...field }] }).success, false)
    }
    const inferred = await api(path + '/inspect', 'POST', { baseUrl: server.url + '/chat/completions', inferOnly: true })
    assert.equal(inferred.wireApi, 'chat')
    assert.equal(attempts, 0)
    await api(path + '/inspect', 'POST', { baseUrl: server.url, secret: replacement }, 400)
    const result = await api(path + '/inspect', 'POST', { baseUrl: server.url, secret })
    assert.equal(result.decision, 'openai')
    assert.deepEqual(result.models, sample.models)
    const added = await api(path, 'POST', { ...sample, secret, decision: result.decision })
    const { id, revision } = added
    assert(added.local && added.keyStored)
    assert.equal((await api('models/providers')).providers.find(item => item.id === id).name, sample.name)
    const ref = stored().customProviders[0].authCommand
    assert.equal(ref.command, 'supamec-provider-key')
    assert(keychain.has(ref.args[0]) && keychain.get(ref.args[0]) === secret)
    assert.equal(server.calls.length, 0)
    assert.equal(checks, 1)
    assert.equal((await api('models/usage')).totals.calls, 0)
    console.log('PASS 43 presets, unsafe inputs rejected, free URL inference and GET /models, decision capability, isolated key saved')
    const selection = { kind: 'provider', id, model: 'fixture-a' }
    await use('thinking', selection)
    await use('reading', { ...selection, model: 'fixture-b' })
    const setup = (await api('setup')).models
    assert(setup.ready && setup.activeProvider === id && setup.model === selection.model)
    await api(path + '/test', 'POST', { id, revision, model: selection.model })
    assert.equal(server.calls.length, 1)
    const query = { question: 'Reply 1462', requestId: randomUUID(), mainConversation: true }
    const reply = await api('chief/ask', 'POST', query)
    assert(reply.answer.includes('Fixture reply 1462'), 'Chief did not use its assigned provider')
    assert(server.calls.length >= 2)
    assert.equal((await api('models/usage')).totals.calls, server.calls.length)
    console.log('PASS paid test billed separately, chief used its selected model, no model requests on assignment')
    scan.ps()
    const rotated = await api(path + '/' + id, 'PUT', { ...sample, name: 'Renamed', secret: replacement, revision })
    current = replacement
    await api(path + '/' + id, 'PUT', { ...sample, secret, revision }, 409)
    assert(keychain.get(ref.args[0]) === replacement)
    await restart()
    const summary = await api(path)
    assert.equal(summary.providers[0].name, 'Renamed')
    assert.deepEqual(summary.reading, { ...selection, model: 'fixture-b' })
    assert.deepEqual(summary.thinking, selection)
    await api(path + '/inspect', 'POST', { id, revision: rotated.revision, baseUrl: server.url })
    assert.equal(checks, 2)
    await api(path + '/inspect', 'POST', { id, revision: rotated.revision, baseUrl: newServer.url })
    assert(!transferred)
    const moved = await api(path + '/' + id, 'PUT', { ...sample, baseUrl: newServer.url, revision: rotated.revision })
    assert(!moved.keyStored && !keychain.has(ref.args[0]))
    assert(!(await api(path)).reading && !(await api(path)).thinking)
    console.log('PASS revision checks, key rotation, role persistence, URL change did not transfer the credential or trust')
    const back = await api(path + '/' + id, 'PUT', { ...sample, revision: moved.revision, secret: replacement })
    await use('reading', selection)
    assert(keychain.has(ref.args[0]))
    await api(path + '/' + id + '?revision=' + revision, 'DELETE', undefined, 409)
    const deleted = await api(path + '/' + id + '?revision=' + back.revision, 'DELETE')
    assert(!deleted.providers.length && !deleted.reading && !keychain.has(ref.args[0]))
    assert.equal((await api('setup')).models.ready, false)
    console.log('PASS deleted provider and actual Keychain item, revoked uses, startup state empty')
    const count = scan.files(core.root)
    scan.ps()
    console.log('PASS no plaintext in', count, 'isolated files including SQLite, WAL, config, logs and encrypted keychain, or process arguments')
  } finally {
    await core.stop()
    await server.close()
    await newServer.close()
  }
}

if (import.meta.main) await checkConnections()
