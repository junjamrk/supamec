import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { createSuperAgentDaemon, HostPackRegistry, loadCoreMainConfig } from '../main.ts'
import { VirtualClock } from '../clock.ts'
import { readPackChoices } from '../storage/pack-choices.ts'
import { runToolInitWizard } from '../tools/init.ts'
import { autoEnableDetectedPacks, DEFAULT_ENABLED_PACKS } from '../../packs/catalog.ts'
import { loopbackClient } from './loopback.ts'

function environment(t: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), 'optional-messaging-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const configPath = join(stateDir, 'config.json')
  const config = { stateDir, apiPort: 0, owner: 'alice', observeOnly: true }
  const options = {
    token: 'optional-pack-fixture-token',
    hasModelCredentials: () => false,
    binaryProber: () => null,
  }
  return { stateDir, configPath, config, options }
}

test('live CLI composition has no dependency on messaging modules, account SDKs or probes', t => {
  const { stateDir, configPath } = environment(t)
  assert.deepEqual(loadCoreMainConfig(configPath).packs.enabled, ['coding', 'research', 'github', 'work'])
  // A fresh module graph catches eager imports that an in-process test could miss.
  const script = `
    import { registerHooks } from 'node:module'
    import assert from 'node:assert/strict'
    registerHooks({
      resolve(specifier, context, next) {
        const resolved = next(specifier, context)
        if (resolved.url.includes('/packs/feishu/') || resolved.url.includes('/packs/im-ingress/') ||
            specifier.includes('larksuiteoapi')) {
          throw Error('Messaging module requested by default host: ' + specifier)
        }
        return resolved
      },
    })
    const { createSuperAgentDaemon } = await import('./core/main.ts')
    const probes = []
    const daemon = createSuperAgentDaemon({
      liveCliMode: true,
      binaryProber: name => { probes.push(name); return '/fake/bin/' + name },
      hasModelCredentials: () => false,
      config: { stateDir: process.env.HOME, proactivity: { frontAppPoll: false, macosNotifications: false } },
    })
    assert.deepEqual(daemon.connectors, [])
    assert.ok(!daemon.packsEnabled.includes('feishu') && !daemon.packsEnabled.includes('im-ingress'))
    assert.ok(!probes.some(name => /lark|feishu|telegram|slack|wechat|dingtalk/i.test(name)))
  `
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { HOME: stateDir, PATH: '/usr/bin:/bin', MEC_VAULT_SECRETS_JSON: '{}' }, timeout: 30_000,
  })
  const registry = new HostPackRegistry()
  const candidatePacks = ['feishu', 'im-ingress'].map(id => registry.loadBuiltin(id)!)
  const ids = autoEnableDetectedPacks(registry, { candidatePacks, binaryProber() { throw Error('Unexpected probe') } })
  assert.deepEqual(ids, DEFAULT_ENABLED_PACKS)
  assert.deepEqual(registry.list(), [])
})

test('init preserves explicit empty lists and legacy generated selections without resuming discovery', t => {
  const { stateDir, configPath, config, options } = environment(t)
  const fresh = runToolInitWizard({ stateDir })
  assert.ok(!('lark-cli' in fresh.environment.binaries))
  assert.ok(!fresh.environment.recommendedPacks.includes('feishu'))
  const legacy = {
    initializedAt: '2026-09-01T00:00:00.000Z',
    tools: { detectedBinaries: { 'lark-cli': '/example/bin/lark-cli' } },
    packs: { enabled: ['coding', 'research', 'voice', 'github', 'feishu'], config: { feishu: {} } },
  }
  writeFileSync(configPath, JSON.stringify(legacy))
  runToolInitWizard({ stateDir })
  const before = readFileSync(configPath, 'utf8')
  assert.deepEqual(JSON.parse(before).packs, legacy.packs)
  const warnings: string[] = []
  t.mock.method(console, 'warn', (msg: string) => warnings.push(msg))
  const paused = createSuperAgentDaemon({ ...options, config })
  assert.deepEqual(paused.packsEnabled, ['coding', 'research', 'voice', 'github', 'work'])
  assert.deepEqual(paused.connectors, [])
  assert.ok(warnings.some(line => line.includes('connectors.feishu') && line.includes('restart')))
  assert.equal(readFileSync(configPath, 'utf8'), before)
  const connectors = { feishu: { cli: { profile: 'work' } } }
  const confirmed = createSuperAgentDaemon({ ...options, config: { ...config, connectors } })
  assert.deepEqual(confirmed.connectors, ['feishu-cli'])
  writeFileSync(configPath, JSON.stringify({ packs: { enabled: [] }, connectors }))
  runToolInitWizard({ stateDir })
  const empty = createSuperAgentDaemon({ ...options, config })
  assert.deepEqual(empty.packsEnabled, [])
  assert.deepEqual(empty.connectors, [])
  writeFileSync(configPath, JSON.stringify({ connectors }))
  runToolInitWizard({ stateDir })
  const previous = createSuperAgentDaemon({ ...options, config })
  assert.ok(previous.packsEnabled.includes('feishu'))
  assert.deepEqual(previous.connectors, ['feishu-cli'])
  writeFileSync(configPath, '{broken')
  assert.throws(() => runToolInitWizard({ stateDir }))
  assert.equal(readFileSync(configPath, 'utf8'), '{broken')
})

test('selecting the Feishu extension never implies a default account, sibling source or CLI writer', async t => {
  const { config, options } = environment(t)
  const pack = new HostPackRegistry().loadBuiltin('feishu')!
  const runtime = (connectorConfig: Record<string, unknown>, enabledInConfig = true) => pack.createRuntimeConnectors!({
    connectorConfig, enabledInConfig, owner: config.owner, tenant: 'local', grantVersion: 'fixture',
    liveCliMode: true, writeEnabled: true, clock: new VirtualClock(0),
  })
  assert.equal(runtime({}), undefined)
  assert.equal(runtime({ cli: {}, larkx: {} }), undefined)
  assert.equal(runtime({ cli: { enabled: false, profile: 'work' } }), undefined)
  assert.equal(runtime({ cli: { enabled: true } }, false), undefined)
  assert.equal(runtime({ enabled: false, larkx: { account: 'work' } }), undefined)
  const read = runtime({ larkx: { account: 'work' } })
  assert.deepEqual(Object.keys(read?.connectors ?? {}), ['feishu-read'])
  assert.equal(read?.outboundConnector, undefined)
  const cli = runtime({ cli: { enabled: true } })
  assert.deepEqual(Object.keys(cli?.connectors ?? {}), ['feishu-cli'])
  assert.ok(cli?.outboundConnector)
  const daemon = createSuperAgentDaemon({
    ...options, config: { ...config, packs: { enabled: ['feishu'], config: { feishu: {} } } },
  })
  t.after(() => daemon.stop())
  const request = await loopbackClient(t)
  const base = await daemon.start()
  assert.deepEqual(daemon.connectors, [])
  const response = await request(base + '/api/status', { headers: { 'X-Mec-Token': options.token } })
  assert.equal(response.status, 200)
  const status = await response.json() as { connectors: unknown[] }
  assert.deepEqual(status.connectors, [])
})

test('owner choices take effect before connectors are built, including configured packs after restart', async t => {
  const request = await loopbackClient(t)
  const { stateDir, config, options } = environment(t)
  const journalPath = join(stateDir, 'events.jsonl')
  writeFileSync(journalPath, '')
  const account = { tenant: 'T', accountId: 'A', journalPath, rooms: [{ id: 'R', kind: 'dm' }] }
  const connectors = { 'im-ingress': { slack: account, dingtalk: account } }
  const start = () => createSuperAgentDaemon({ ...options, config: { ...config, packs: { enabled: [] }, connectors } })
  const toggle = async (base: string, action: string) => {
    const response = await request(base + '/api/packs/im-ingress/' + action, {
      method: 'POST', headers: { 'X-Mec-Token': options.token },
    })
    assert.equal(response.status, 202)
    const result = await response.json() as { enabled: boolean, restartRequired: boolean }
    assert.equal(result.restartRequired, true)
    assert.equal(result.enabled, action === 'disable')
  }
  const first = start()
  try {
    const base = await first.start()
    assert.deepEqual(first.connectors, [])
    const response = await request(base + '/api/packs', { headers: { 'X-Mec-Token': options.token } })
    const { available } = await response.json() as { available: { id: string, enabled: boolean }[] }
    for (const id of ['feishu', 'im-ingress']) assert.equal(available.find(pack => pack.id === id)?.enabled, false)
    await toggle(base, 'enable')
  } finally { await first.stop() }
  const retired = createSuperAgentDaemon({ ...options, config: {
    ...config, packs: { enabled: [] }, connectors: { 'im-ingress': { slack: account } },
  } })
  assert.deepEqual(retired.packsEnabled, ['im-ingress'])
  assert.deepEqual(retired.connectors, [])
  const active = start()
  try {
    assert.deepEqual(active.packsEnabled, ['im-ingress'])
    assert.deepEqual(active.connectors, ['im-dingtalk'])
    const base = await active.start()
    assert.equal(active.packRegistry()?.get('im-ingress')?.id, 'im-ingress')
    await toggle(base, 'disable')
  } finally { await active.stop() }
  const disabled = createSuperAgentDaemon({ ...options, config: {
    ...config, packs: { enabled: ['im-ingress'], config: { 'im-ingress': { dingtalk: { invalid: true } } } },
    connectors: { 'im-ingress': { dingtalk: { ...account, journalPath: undefined, live: { credentialEnv: 'MEC_IM_DINGTALK_MISSING' } } } },
  } })
  assert.deepEqual(disabled.packsEnabled, [])
  assert.deepEqual(disabled.connectors, [])
  const other = createSuperAgentDaemon({ ...options, config: { ...config, owner: 'bob', connectors } })
  assert.deepEqual(other.connectors, ['im-dingtalk'])
  const configured = createSuperAgentDaemon({ ...options, config: { ...config, owner: 'bob',
    packs: { enabled: ['im-ingress'], config: connectors },
  } })
  assert.deepEqual(configured.connectors, ['im-dingtalk'])
})

test('pre-migration databases are untouched and unreadable choices prevent connector assembly', t => {
  const { stateDir, config, options } = environment(t)
  const dbPath = join(stateDir, 'old.db')
  const db = new DatabaseSync(dbPath)
  db.close()
  assert.equal(readPackChoices(dbPath, 'owner').size, 0)
  const check = new DatabaseSync(dbPath, { readOnly: true })
  try { assert.deepEqual(check.prepare('SELECT name FROM sqlite_schema').all(), []) }
  finally { check.close() }
  writeFileSync(dbPath, 'invalid database')
  let built = false
  assert.throws(() => createSuperAgentDaemon({ ...options, config: { ...config, dbPath },
    packs: [{ id: 'custom', displayName: 'Custom', version: '1', createRuntimeConnectors() { built = true; return undefined } }],
  }), /database/)
  assert.equal(built, false)
})

test('connector disable cannot be bypassed by a second pack configuration', async t => {
  const request = await loopbackClient(t)
  const { stateDir, config, options } = environment(t)
  const journalPath = join(stateDir, 'events.jsonl')
  writeFileSync(journalPath, '')
  const account = { tenant: 'T', accountId: 'A', journalPath, rooms: [{ id: 'R', kind: 'dm' }] }
  const daemon = createSuperAgentDaemon({ ...options, config: {
    ...config, packs: { enabled: ['im-ingress'], config: { 'im-ingress': { slack: account, dingtalk: account } } },
    connectors: { 'im-ingress': { enabled: false } },
  } })
  try {
    const base = await daemon.start()
    assert.deepEqual(daemon.connectors, [])
    const response = await request(base + '/api/status', { headers: { 'X-Mec-Token': options.token } })
    const status = await response.json() as { connectors: unknown[] }
    assert.deepEqual(status.connectors, [])
  } finally { await daemon.stop() }
})
