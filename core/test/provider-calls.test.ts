import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { ProviderAccess } from '../model/provider-access.ts'
import { ProviderConnections } from '../model/provider-connections.ts'
import { ProviderKeychain } from '../model/provider-keychain.ts'
import { Store } from '../storage/store.ts'
import { fileURLToPath } from 'node:url'
import { ProgramDirectory } from '../runtime/programs.ts'
import { noSandbox } from './runner-limits.ts'
import { bootAcpDaemon, OWNER, script } from './acp-daemon-fixture.ts'

const KEY = 'sk-the-owners-real-key-0123456789'
const REMOTE = 'https://remote.test/v1'

function openStore(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'providers-'))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, store }
}

it('saving a provider writes its key to no file, and a key pasted into another field is refused', t => {
  const { dir, store } = openStore(t)
  const keys = new Map<string, string>()
  const keychain = { put: (id: string, key: string) => keys.set(id, key), get: (id: string) => keys.get(id) }
  const connections = new ProviderConnections({
    store, owner: 'owner', stateDir: dir, access: new ProviderAccess(dir, keychain as unknown as ProviderKeychain), now: () => 1,
  })
  const save = (name: string) => connections.save({ name, baseUrl: REMOTE, wireApi: 'chat', models: ['m'], defaultModel: 'm', secret: KEY })
  assert.throws(() => save('my ' + KEY), { message: 'credential_in_metadata' })
  save('mine')
  assert.deepEqual([...keys.values()], [KEY])
  assert.ok(readdirSync(dir).includes('providers.json'))
  for (const file of readdirSync(dir)) assert.ok(!readFileSync(join(dir, file)).includes(KEY), file)
})

it('the daily token limit stops the next agent prompt even after restarting Core', async t => {
  const options = { config: { gateway: { maxDailyTokens: 20 } } }
  const d = await bootAcpDaemon(t, options)
  assert.equal((await d.ask('first')).body.stoppedReason, 'completed')
  assert.equal((await d.ask('second')).body.stoppedReason, 'completed')
  await d.stop()
  const reopened = await bootAcpDaemon(t, options, d.state)
  const refused = await reopened.ask('keep this here')
  assert.equal(refused.body.stoppedReason, 'model_error')
  assert.equal(reopened.log().filter(row => row.prompt).length, 2)
})

// Supply a one-shot CLI for the provider test and a real ACP subprocess for Mec and its assistants.
// Only the key store and program discovery are substituted. No network or login is needed.
function keyAgent(t: TestContext) {
  const keys = new Map<string, string>()
  t.mock.method(ProviderKeychain.prototype, 'has', (account: string) => keys.has(account))
  t.mock.method(ProviderKeychain.prototype, 'get', (account: string) => keys.get(account))
  t.mock.method(ProviderKeychain.prototype, 'put', (account: string, secret: string) => keys.set(account, secret))
  t.mock.method(ProviderKeychain.prototype, 'remove', (account: string) => keys.delete(account))
  const command = process.execPath
  const searchPath = '/usr/bin:/bin'
  const cli = 'process.stdin.resume(); console.log(JSON.stringify({type:"result",subtype:"success",result:"OK"}))'
  t.mock.method(ProgramDirectory.prototype, 'keyReader', (id: string) => id === 'claude-code'
    ? { kind: 'claude', command, args: ['-e', cli, '--'], searchPath, modelFlag: '--model' } : undefined)
  t.mock.method(ProgramDirectory.prototype, 'keyAgentExecutable', () => ({
    agent: 'claude-code', acpCommand: command, acpArgs: [fileURLToPath(new URL('./acp-stub-agent.mjs', import.meta.url))],
    cliCommand: command, executableEnvKey: 'CLAUDE_CODE_EXECUTABLE', searchPath,
  }))
  return keys
}

it('connecting a key, changing it and reconnecting locally keeps the owner in charge of all three roles', { skip: noSandbox }, async t => {
  const keys = keyAgent(t)
  const d = await bootAcpDaemon(t)
  const base = '/api/models/connections'
  const assign = (purpose: string, selected: object | null) => d.api('PUT', base + '/uses', { purpose, selected })
  const state = async () => (await d.api('GET', base)).body
  assert.equal((await assign('reading', null)).status, 200)
  const details = { name: 'Example', baseUrl: REMOTE, wireApi: 'anthropic' }
  const connect = await d.api('POST', base + '/connect', { ...details, model: 'm', secret: KEY })
  assert.equal(connect.status, 200, JSON.stringify(connect.body))
  const { id, revision } = connect.body.provider
  const chosen = { kind: 'provider', id, model: 'm' }
  assert.deepEqual((await state()).thinking, chosen)
  assert.equal((await state()).reading, null, 'a prior refusal survives connection')
  assert.deepEqual([...keys.values()], [KEY])
  const ask = async (text: string) => {
    const answer = await d.ask(script({ op: 'reply', text }))
    assert.equal(answer.body.answer, text, JSON.stringify(answer.body))
  }
  await ask('first turn')
  const nextKey = 'sk-updated-test-key'
  const changes = { ...details, models: ['m', 'second'], defaultModel: 'second', revision, secret: nextKey }
  const edit = await d.api('PUT', base + '/' + id, changes)
  assert.equal(edit.status, 200, JSON.stringify(edit.body))
  assert.deepEqual([...keys.values()], [nextKey])
  assert.equal((await d.api('PUT', base + '/' + id, changes)).status, 409)
  assert.equal((await assign('reading', { ...chosen, model: 'second' })).status, 200)
  assert.equal((await assign('shadow', chosen)).status, 200)
  const bound = await state()
  assert.deepEqual([bound.thinking.model, bound.reading.model, bound.shadow.model], ['m', 'second', 'm'])
  await ask('after replacing the key')
  // An upstream echo can straddle two ACP updates. Neither the streamed answer nor its history may contain the key.
  const echo = await d.ask(script({ op: 'say', chunks: [nextKey.slice(0, 9), nextKey.slice(9)] }))
  assert.ok(!JSON.stringify(echo.body).includes(nextKey))
  assert.ok(!(await d.conversation()).some(text => text.includes(nextKey)))
  const helper = await d.api('POST', '/api/harness/specs', {
    spec_id: 'reviewer', name: 'Reviewer', role: 'assistant', runtime_id: 'default', workspace_permission: 'read_only',
  })
  assert.equal(helper.status, 200, JSON.stringify(helper.body))
  const { run } = (await d.api('POST', '/api/harness/runs', { owner: OWNER, title: 'Check', goal: 'Review' })).body
  const assigned = await d.api('POST', '/api/harness/runs/' + run.runId + '/agents', {
    specId: 'reviewer', source: 'owner_ui', prompt: script({ op: 'reply', text: 'reviewed' }), autoStart: true, requestId: randomUUID(),
  })
  assert.equal(assigned.status, 200, JSON.stringify(assigned.body))
  assert.equal(assigned.body.sessions[0].runtimeId, 'acp:provider:' + id)
  const moved = await d.api('PUT', base + '/' + id, {
    ...changes, baseUrl: 'http://127.0.0.1:9/v1', secret: undefined, revision: edit.body.revision,
  })
  assert.equal(moved.status, 200, JSON.stringify(moved.body))
  assert.equal(keys.size, 0)
  const reset = await state()
  assert.deepEqual([reset.thinking, reset.reading, reset.shadow], [null, null, null])
  assert.equal((await d.ask('no destination')).status, 409)
  assert.equal((await assign('thinking', chosen)).status, 200)
  await ask('on this Mac')
})
