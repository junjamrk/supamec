import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { RuntimeRegistry } from '../runtime/adapter.ts'
import { ProgramAssistants } from '../runtime/program-assistants.ts'
import { ProgramDirectory } from '../runtime/programs.ts'
import { ensureKeyProgram } from '../runtime/programs/key.ts'
import { InstallError, installProgram, type InstallScope } from '../runtime/programs/install.ts'
import { parseSystemProxy } from '../runtime/programs/system-proxy.ts'
import { seedChiefSpec } from '../harness/chief-spec.ts'
import type { ProviderAccess } from '../model/provider-access.ts'
import { ConnectionError } from '../model/connection-types.ts'
import { ProviderConnections } from '../model/provider-connections.ts'
import { UsageLedger } from '../model/usage.ts'
import { keyCarriers, providerPresets } from '../model/provider-catalog.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { sessionId } from '../sessions/model.ts'
import { Store } from '../storage/store.ts'
import { bootAcpDaemon } from './acp-daemon-fixture.ts'
import { defaultInstall, until } from './default-install.ts'

const mac = { skip: process.platform !== 'darwin' }
const owner = 'first-run'
type Installer = typeof installProgram

/** A Mac with Claude Code and Codex on the PATH and none of the packages that connect them. */
function machine(t: TestContext, install: (id: string, scope: InstallScope | undefined, place: () => void) => Promise<void>, signedIn = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'first-run-')))
  const previous = { HOME: process.env.HOME, MEC_STATE_DIR: process.env.MEC_STATE_DIR, PATH: process.env.PATH }
  const store = new Store(':memory:')
  const shutdown = () => {
    store.context.services.clear()
    if (store.rawDb.isOpen) store.close()
  }
  t.after(() => { shutdown(); Object.assign(process.env, previous); rmSync(root, { recursive: true, force: true }) })
  const state = join(root, 'state')
  for (const name of ['home', 'state', 'bin']) mkdirSync(join(root, name))
  Object.assign(process.env, { HOME: join(root, 'home'), MEC_STATE_DIR: state, PATH: join(root, 'bin') })
  const script = (path: string, body: string) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, body, { mode: 0o700 })
  }
  script(join(root, 'bin', 'claude'), `#!/bin/sh\ncase "$1" in --version) echo '2.1.400 (Claude Code)' ;; *) echo '{"loggedIn":${signedIn}}' ;; esac\n`)
  script(join(root, 'bin', 'codex'), `#!/bin/sh\ncase "$1" in --version) echo 'codex 0.180.0' ;; *) echo 'Logged in' ;; esac\n`)

  seedChiefSpec(store.harness, owner, '', 1)
  const runtime = new RuntimeRegistry()
  const assistants = new ProgramAssistants({ store, owner, runtime, now: () => 1 })
  const packages: Record<string, string> = {
    'claude-code': '@agentclientprotocol/claude-agent-acp/dist/index.js', codex: '@agentclientprotocol/codex-acp/dist/index.js',
  }
  const installer: Installer = async (dir, id, offline, options, scope) => {
    await install(id, scope, () => script(join(dir, 'programs', id, 'node_modules', packages[id]!), ''))
    // The real installer accepts the folder and writes the launcher, so only the download is replaced.
    await installProgram(dir, id, offline, options, scope)
  }
  const programs = new ProgramDirectory({
    stateDir: state, isolated: true, bundled: false, installer,
    reconcile: (statuses, agents) => assistants.reconcile(statuses, agents),
  })
  Object.assign(store.context.services, { programs, programAssistants: assistants })
  const access = { account: () => 'a'.repeat(64), has: () => true, get: () => undefined, change() {} } as unknown as ProviderAccess
  const connections = new ProviderConnections({ store, owner, stateDir: state, access, now: () => 1 })
  store.context.services.connections = connections
  const see = (id: string) => assistants.view().find(row => row.id === id)!
  return { programs, connections, see, shutdown }
}

const claude = { purpose: 'thinking', selected: { kind: 'program', id: 'claude-code', model: '' } } as const

it('a detected agent gets its bridge without being asked, and says so while it waits', mac, async t => {
  const release = Promise.withResolvers<void>()
  const other = Promise.withResolvers<void>()
  const asked: string[] = []
  const { programs, connections, see, shutdown } = machine(t, async (id, scope, place) => {
    asked.push(`${id}:${scope}`)
    await (id === 'codex' ? other : release).promise
    place()
  })
  await programs.refresh()
  assert.deepEqual(asked.sort(), ['claude-code:bridge', 'codex:bridge'], 'only the small package, and only for agents that are there')
  assert.equal(see('claude-code').preparing, true)
  assert.equal(see('pi').preparing, undefined)

  // The owner is quicker than the download. The click waits for it instead of failing.
  const click = connections.prepareProgram(claude).then(() => connections.assign(claude))
  release.resolve()
  await click
  assert.equal(see('claude-code').state, 'ready')
  assert.equal(see('claude-code').preparing, undefined)
  assert.equal(connections.state().thinking?.id, 'claude-code')
  assert.equal(asked.length, 2, 'nothing was downloaded twice')

  // The other bridge can finish on disk after the owner has quit.
  const late = programs.install('codex')
  shutdown()
  other.resolve()
  await late
})

it('a bridge is prepared before the owner signs in', mac, async t => {
  const { programs, see } = machine(t, async (_id, _scope, place) => place(), false)
  await programs.refresh()
  await until(() => !programs.installing(), 'the bridge')
  assert.equal(see('claude-code').state, 'signed_out')
  assert.equal(see('claude-code').prepareFailure, undefined)
})

it('a failed bridge keeps its reason and an explicit retry clears it', mac, async t => {
  let online = false, tries = 0
  const { programs, see } = machine(t, async (id, _scope, place) => {
    if (id === 'claude-code') tries++
    if (!online) throw new InstallError('install_network', 'offline')
    place()
  })
  await programs.refresh()
  await until(() => !programs.installing(), 'the installs to stop')
  assert.equal(see('claude-code').state, 'adapter_missing')
  assert.equal(see('claude-code').prepareFailure, 'install_network')
  await programs.refresh()
  assert.equal(tries, 1, 'a rescan right after a failure does not hammer the network')
  online = true
  await programs.install('claude-code')
  assert.equal(see('claude-code').state, 'ready')
  assert.equal(see('claude-code').prepareFailure, undefined)
})

it('choosing the agent does not turn on background reading; each answer is remembered', mac, async t => {
  const { programs, connections } = machine(t, async (_id, _scope, place) => place())
  await programs.refresh()
  await connections.prepareProgram(claude)
  connections.assign(claude)
  assert.deepEqual(connections.state().subscriptions, [])
  assert.equal(connections.state().readingAnswered, false)
  assert.equal(connections.selection('reading'), undefined)

  connections.assign({ purpose: 'reading', selected: null })
  assert.equal(connections.state().readingAnswered, true)
  assert.equal(connections.selection('reading'), undefined, '"later" leaves it off')

  connections.assign({ ...claude, purpose: 'reading', subscriptionAcknowledged: true })
  assert.deepEqual(connections.state().subscriptions, ['claude-code'])
  assert.equal(connections.selection('reading')?.id, 'claude-code')
})

it('every service says which of the owner\'s agents carry its key', () => {
  const agents = (id: string) => providerPresets.find(row => row.id === id)!.carriers.map(row => row.agent)
  assert.deepEqual(agents('anthropic'), ['claude-code', 'pi'])
  assert.deepEqual(agents('openai'), ['codex', 'pi'])
  assert.deepEqual(agents('google-gemini-api'), ['pi'])
  const deepseek = providerPresets.find(row => row.id === 'deepseek')!.carriers
  assert.deepEqual(deepseek.map(row => row.baseUrl), ['https://api.deepseek.com/anthropic/v1', 'https://api.deepseek.com'],
    'each agent gets the address it can speak to')
  assert.deepEqual(keyCarriers([{ baseUrl: 'https://x.example/v1', wireApi: 'responses' }]).map(row => row.agent), ['codex', 'pi'])
})

it('downloads follow the proxy macOS uses', () => {
  const on = `<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : 192.168.0.0/16
    2 : *.local
    3 : <local>
  }
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
}`
  assert.deepEqual(parseSystemProxy(on), {
    HTTPS_PROXY: 'http://127.0.0.1:7897/', HTTP_PROXY: 'http://127.0.0.1:7897/', NO_PROXY: 'localhost,127.0.0.1,::1,.local',
  })
  assert.deepEqual(parseSystemProxy(on.replaceAll('Enable : 1', 'Enable : 0')), {})
  assert.deepEqual(parseSystemProxy('<dictionary> {\n}'), {})
})

it('the supplied assistants wait behind "add", stay dispatchable, and appear once the owner adds one', async t => {
  const core = await defaultInstall(t)
  const assistants = async () => (await core.get('/api/sessions')).body.sessions.filter((row: any) => row.kind === 'assistant')
  const before = await assistants()
  assert.ok(before.length >= 3)
  assert.deepEqual(before.filter((row: any) => row.listed !== false), [], 'nothing the owner did not add')
  const { specs } = (await core.get('/api/harness/specs')).body
  for (const row of before) assert.equal(specs.find((spec: any) => spec.specId === row.specId)?.enabled, true, 'the chief can still send it out')

  const research = before.find((row: any) => row.specId === 'research-analyst')
  assert.equal((await core.patch('/api/sessions/' + research.id, { listed: true })).status, 200)
  assert.deepEqual((await assistants()).filter((row: any) => row.listed !== false).map((row: any) => row.specId), ['research-analyst'])
  await core.patch('/api/sessions/' + research.id, { muted: true })
  assert.equal((await assistants()).find((row: any) => row.id === research.id).listed, undefined, 'other changes leave it in place')
  await core.patch('/api/sessions/' + research.id, { listed: false })
  assert.equal((await assistants()).find((row: any) => row.id === research.id).listed, false)

  const made = await core.post('/api/harness/specs', { spec_id: 'mine', name: 'Mine', role: 'assistant', runtime_id: 'internal' })
  assert.equal(made.status, 200, JSON.stringify(made.body))
  assert.equal((await assistants()).find((row: any) => row.specId === 'mine').listed, undefined, 'the owner\'s own is shown at once')

  const brain = (await core.get('/api/sessions')).body.sessions.find((row: any) => row.kind === 'brain')
  assert.equal((await core.patch('/api/sessions/' + brain.id, { listed: false })).status, 400)
})

it('an owner who already worked with a supplied assistant keeps it on the left after the update', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'listed-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'state.sqlite')
  new Store(path).close()
  const db = new DatabaseSync(path)
  db.exec("PRAGMA foreign_keys=OFF; ALTER TABLE session_state DROP COLUMN listed; DELETE FROM schema_migrations WHERE id='102-session-listed'")
  const insert = (table: string, values: Record<string, string | number>) => {
    const required = db.prepare(`PRAGMA table_info(${table})`).all().filter(c => c.notnull && c.dflt_value === null && !(String(c.name) in values))
    const row = { ...Object.fromEntries(required.map(c => [String(c.name), c.type === 'TEXT' ? '' : 0])), ...values }
    db.prepare(`INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row))
  }
  for (const id of ['used', 'untouched']) insert('pack_preset_owners', { owner, pack: 'p', id, revision: 1 })
  insert('runs', { run_id: 'r', owner, state: 'stopped' })
  insert('sessions', { session_id: 's', run_id: 'r', agent_spec_id: 'used', state: 'stopped', sandbox_tier: 'seatbelt_ro' })
  db.close()
  const store = new Store(path)
  t.after(() => store.close())
  const choice = (id: string) => new SessionPreferences(store.rawDb).list(owner).get(sessionId({ scenario: 'core', kind: 'assistant', key: [id] }))
  assert.equal(choice('used')?.listed, true)
  assert.equal(choice('untouched'), undefined)
})

it('the install button gets its reason from the real installer', mac, async t => {
  const core = await bootAcpDaemon(t)
  // Tests run offline and nothing is cached.
  const refused = await core.api('POST', '/api/runtimes/programs/install', { id: 'pi' })
  assert.deepEqual([refused.status, refused.body.code], [503, 'install_offline'])
})

/** Programs that can carry a key. Only looking for them and downloading them is replaced. */
function keyPrograms(installable: boolean) {
  const installed = new Set<string>(), asked: string[] = []
  const programs = {
    keyReader: (id: string) => installed.has(id) ? { kind: id, command: '/bin/echo', searchPath: '/usr/bin:/bin', args: [], modelFlag: '-m', schemaFlag: '-s' } : undefined,
    async install(id: string) {
      asked.push(id)
      if (!installable) throw Error('no room')
      installed.add(id)
    },
  } as unknown as ProgramDirectory
  return { programs, asked }
}

it('a key pasted on a clean Mac installs the agent that carries it, or says that it could not', async () => {
  const works = keyPrograms(true)
  assert.equal((await ensureKeyProgram(works.programs, { wireApi: 'chat' }))?.program, 'pi')
  assert.deepEqual(works.asked, ['pi'])
  await assert.rejects(ensureKeyProgram(keyPrograms(false).programs, { wireApi: 'chat' }),
    (error: unknown) => error instanceof ConnectionError && error.message === 'install_failed')
})

it('a key saved before the update gets its agent at start, and reading then catches up once', async t => {
  const start = async (installable: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), 'saved-key-')), store = new Store(':memory:')
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
    const { programs, asked } = keyPrograms(installable)
    Object.assign(store.context.services, { programs, usage: new UsageLedger({ db: store.rawDb, owner, now: () => 1 }) })
    writeFileSync(join(dir, 'providers.json'), JSON.stringify({
      activeModel: 'chat-1', activeProviderId: 'p-1', roleBindings: { chief: { primary: { providerId: 'p-1', model: 'chat-1' } } },
      customProviders: [{ id: 'p-1', name: 'Loop', baseUrl: 'http://127.0.0.1:9/v1', wireApi: 'chat', enabled: true, models: ['chat-1'], defaultModel: 'chat-1',
        revision: '6f1d3b0c-2a4e-4a9b-9c7d-5e8f0a1b2c3d', authCommand: { command: 'supamec-provider-key', args: ['a'.repeat(64)] } }],
    }))
    const access = { account: () => 'a'.repeat(64), has: () => true, get: () => 'FAKE-KEY', require: () => 'FAKE-KEY', change() {} } as unknown as ProviderAccess
    let resumed = 0
    store.context.services.onReadingResume.add(async () => { resumed += 1 })
    const connections = new ProviderConnections({ store, owner, stateDir: dir, access, now: () => 1 })
    await connections.ensurePrograms()
    await connections.ensurePrograms()
    return { asked, resumed }
  }
  assert.deepEqual(await start(true), { asked: ['pi'], resumed: 1 })
  assert.equal((await start(false)).resumed, 0, 'nothing can read yet')
})
