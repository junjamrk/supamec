// Run with Node 24+: node scripts/session-model/verify-configuration.mjs
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { Socket } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

process.umask(0o077)
const root = process.argv[2]
if (!root) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'session-configuration-')))
  try {
    childProcess.execFileSync(process.execPath, [import.meta.filename, home], {
      cwd: home, stdio: 'inherit',
      env: { HOME: home, TMPDIR: home, MEC_STATE_DIR: join(home, 'state'), PATH: '', MEC_NETWORK_DISABLED: '1' },
    })
  } finally { rmSync(home, { recursive: true, force: true }) }
} else {
  assert.equal(root, homedir())
  assert.equal(root, process.cwd())
  assert.equal(root, tmpdir())
  assert.equal(process.env.MEC_STATE_DIR, join(root, 'state'))
  assert.equal(process.env.PATH, '')
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
  await verify()
}

async function verify() {
  const legacy = {
    packs: { enabled: ['slack', 'telegram', 'github'], config: { github: { repositories: ['team/red', 'team/blue'] } } },
    connectors: { slack: { excludeConversations: ['C200'] }, telegram: { excludePeers: ['-100'] } },
  }
  const { withDemo } = await import('./demo-driver.mjs')
  await withDemo(['--verify-sources', '--empty-github'], async ({ stateDir, command, api, rows }) => {
    writeFileSync(join(stateDir, 'config.json'), JSON.stringify(legacy))
    await command('restart')
    const { items } = await api('sources')
    for (const id of ['slack.user', 'telegram.user', 'github.user']) {
      assert.equal(items.find(item => item.id === id)?.phase, 'available')
    }
    assert.deepEqual(rows('SELECT source_id FROM source_installations'), [])
  })
  console.log('Demo restart left all sources uninstalled')

  function blocked() { throw new Error('Unexpected external operation') }
  Socket.prototype.connect = globalThis.fetch = blocked
  for (const name of ['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork']) childProcess[name] = blocked
  syncBuiltinESMExports()
  registerHooks({
    resolve(specifier, context, next) {
      if (/^(?:@slack\/|@larksuiteoapi\/|telegram(?:\/|$)|@mtcute\/)/u.test(specifier)) blocked()
      return next(specifier, context)
    },
  })

  const { createSuperAgentDaemon, HostPackRegistry } = await import('../../core/main.ts')
  const { buildPersonalCapabilities } = await import('../../core/bootstrap/connectors.ts')
  const { InMemoryTestVault } = await import('../../core/security/vault.ts')
  const { packChoicesSql } = await import('../../core/storage/migrations/049-delegation-lifecycle.ts')
  const { sourceInstallationsMigration } = await import('../../core/storage/migrations/070-source-installations.ts')
  const { runToolInitWizard } = await import('../../core/tools/init.ts')
  const { createGitHubPack } = await import('../../packs/github/index.ts')
  const { createGitHubSource } = await import('../../packs/github/source.ts')
  const { SourceService } = await import('../../core/connectors/source-service.ts')
  const { SourceStore } = await import('../../core/connectors/source-store.ts')
  const { VirtualClock } = await import('../../core/clock.ts')
  const owner = 'fixture-owner'
  const clock = new VirtualClock('2026-01-01T00:00:00Z')

  // Construct the production host without starting its listeners or workers.
  async function configure(input, choices = {}, overrides = {}) {
    const stateDir = mkdtempSync(join(root, 'state-'))
    const configPath = join(stateDir, 'config.json')
    writeFileSync(configPath, JSON.stringify(input))
    if (Object.keys(choices).length) {
      const db = new DatabaseSync(join(stateDir, 'super-agent.sqlite'))
      try {
        db.exec(packChoicesSql)
        for (const [id, enabled] of Object.entries(choices)) {
          db.prepare('INSERT INTO scenario_pack_choices VALUES (?,?,?)').run(owner, id, Number(enabled))
        }
      } finally { db.close() }
    }
    const host = createSuperAgentDaemon({
      configPath, profile: 'minimal', liveCliMode: false, hasModelCredentials: () => false,
      binaryProber: () => null, config: { ...overrides, owner, stateDir, observeOnly: true },
    })
    try {
      assert(host.vault instanceof InMemoryTestVault)
      assert.deepEqual(host.connectors, [])
      assert.equal(readFileSync(configPath, 'utf8'), JSON.stringify(input))
      return host.config
    } finally { await host.stop() }
  }

  async function reconnect(config) {
    const queries = []
    const reads = []
    const github = createGitHubSource({
      async get(path) { reads.push(path); return { login: owner, id: 42 } },
      async paginate(path, { q }) {
        assert.equal(path, '/search/issues')
        queries.push(q.split(' ').filter(part => part.startsWith('repo:')))
        return []
      },
    })
    const vault = new InMemoryTestVault()
    vault.setSecret('github/account', JSON.stringify({ id: owner, label: 'Fixture' }))
    const db = new DatabaseSync(':memory:')
    db.exec(sourceInstallationsMigration.sql)
    db.prepare("INSERT INTO source_installations VALUES (?, 'github.user', 'fixture', ?, 'active', 0)")
      .run(owner, 'ref:github/github.com/participant/' + owner)
    const service = new SourceService({
      owner, vault, configs: config.connectors, adapters: [github], live: false, writeEnabled: false,
      clock, store: new SourceStore(db, owner),
      mount: (_, connector) => ({ start: () => connector.streams(), ready: () => true, stop: async () => {} }),
    })
    try {
      await service.restore()
      const phase = service.list()[0].phase
      assert.deepEqual(reads, phase === 'connected' ? ['/user'] : [])
      return { phase, queries }
    } finally {
      await service.close()
      db.close()
    }
  }

  const oldWizard = {
    packs: { enabled: ['coding', 'research', 'voice', 'github'] },
    tools: { detectedBinaries: { git: '/fixture/git' } }, initializedAt: '2026-01-01T00:00:00Z',
  }
  const migrated = await configure(legacy)
  const fresh = runToolInitWizard({ stateDir: join(root, 'fresh'), dryRun: true })
  const scoped = { phase: 'connected', queries: [['repo:team/blue', 'repo:team/red']] }
  assert.deepEqual({
    packs: migrated.packs.enabled.toSorted(),
    previousWizard: (await configure(oldWizard)).packs.enabled.includes('work'),
    freshWizard: fresh.config.packs.enabled,
    restored: await reconnect(migrated),
  }, {
    packs: ['github', 'work'], previousWizard: true, freshWizard: ['coding', 'research', 'work'], restored: scoped,
  })
  for (const retired of ['slack', 'telegram']) {
    assert.equal(Object.hasOwn(migrated.connectors, retired), false)
    assert.deepEqual(migrated.connectors[retired + '.user'], legacy.connectors[retired])
  }
  assert.deepEqual((await configure(legacy, { work: false })).packs.enabled, ['github'])
  assert(!(await configure(oldWizard, { work: false })).packs.enabled.includes('work'))
  assert.deepEqual((await configure({ ...oldWizard, packs: { enabled: [] } })).packs.enabled, [])
  assert.deepEqual((await configure({ ...oldWizard, packs: { enabled: ['coding'] } })).packs.enabled, ['coding'])
  const custom = await configure({ packs: { enabled: ['slack', 'unknown-pack', 'work', 'telegram'] } })
  assert.deepEqual(custom.packs.enabled, ['unknown-pack', 'work'])
  assert.deepEqual((await configure({ packs: { enabled: ['telegram'] } })).packs.enabled, ['work'])
  assert.deepEqual((await configure({ packs: { enabled: ['slack'] } }, { slack: false })).packs.enabled, [])
  assert.deepEqual((await configure({ packs: { enabled: ['slack'] }, connectors: { slack: { enabled: false } } })).packs.enabled, [])
  assert.deepEqual((await configure(oldWizard, {}, { packs: { enabled: [] } })).packs.enabled, [])
  assert((await configure({}, {}, oldWizard)).packs.enabled.includes('work'))
  assert.deepEqual((await configure(oldWizard, {}, { packs: oldWizard.packs })).packs.enabled, oldWizard.packs.enabled)
  const detected = await configure({
    packs: { enabled: ['coding', 'research', 'voice', 'feishu'] },
    tools: { detectedBinaries: { 'lark-cli': '/fixture/lark-cli' } },
  })
  assert.deepEqual(detected.packs.enabled, ['coding', 'research', 'voice', 'work'])
  const explicit = await configure({ packs: { enabled: [] }, connectors: { feishu: { cli: { enabled: true } } } })
  assert.deepEqual(explicit.packs.enabled, [])
  const again = await configure({ packs: migrated.packs, connectors: migrated.connectors })
  assert.deepEqual(again.packs, migrated.packs)
  assert.deepEqual(again.connectors, migrated.connectors)
  console.log('Pack selection, saved choices, wizard defaults and explicit lists passed')

  const denied = { phase: 'failed', queries: [] }
  const narrowed = { phase: 'connected', queries: [['repo:team/blue']] }
  const restore = async connectors => reconnect(await configure({ ...legacy, connectors }))
  for (const id of ['github', 'github-read', 'github.user']) {
    assert.deepEqual(await restore({ [id]: { repositories: ['team/blue', 'team/other'] } }), narrowed)
    assert.deepEqual(await restore({ [id]: { repositories: ['team/other'] } }), denied)
    assert.deepEqual(await restore({ [id]: { repositories: [] } }), denied)
    assert.deepEqual(await restore({ [id]: { enabled: false } }), denied)
  }
  assert.deepEqual(await restore({ github: { repositories: ['team/blue'] }, 'github-read': {}, 'github.user': {} }), narrowed)
  assert.deepEqual(await restore({ github: { repositories: ['Team/BLUE'] }, 'github-read': { repositories: ['team/red'] } }), denied)
  assert.deepEqual(await restore({ github: { repositories: ['Team/BLUE'] }, 'github.user': { repositories: ['team/blue'] } }), narrowed)
  assert.deepEqual(await restore({ 'github.user': { repositories: 'team/blue' } }), denied)
  assert.deepEqual(await restore({ 'github.user': { repositories: ['team/blue', null] } }), denied)
  assert.deepEqual(await reconnect({ connectors: { 'github.user': { repositories: [] } } }), denied)
  assert.deepEqual(await reconnect(await configure({ packs: { config: { github: { repositories: [] } } } })), denied)
  assert.deepEqual(await reconnect(await configure({ packs: { config: { github: { repositories: null } } } })), denied)
  assert.deepEqual(await reconnect(await configure(legacy, {}, { connectors: { 'github.user': {} } })), scoped)
  const overridden = await configure({ ...legacy, connectors: { github: { repositories: ['team/blue'] } } }, {}, {
    packs: { config: { github: { selfId: owner } } }, connectors: { 'github.user': {} },
  })
  assert.deepEqual(await reconnect(overridden), narrowed)
  assert.equal(overridden.packs.config.github.selfId, owner)
  assert.deepEqual(await reconnect(await configure({})), { phase: 'connected', queries: [[]] })
  console.log('GitHub restore kept repository scopes and sent no query for denied selections')

  const polled = []
  const registry = new HostPackRegistry()
  registry.register(createGitHubPack({ capabilityTransport: {
    async listIssues(repo) { polled.push(repo); return [] },
  } }))
  const capabilities = buildPersonalCapabilities({ clock, packConfigs: migrated.packs.config }, registry)
  for (const capability of capabilities ?? []) await capability.discover('issues')

  const directory = mkdtempSync(join(root, 'personal-'))
  const host = createSuperAgentDaemon({
    liveCliMode: false, hasModelCredentials: () => false, config: { packs: legacy.packs, observeOnly: true },
    assembledHost: {
      owner, tenant: 'fixture', directory, dbPath: join(directory, 'core.sqlite'), clock, port: 0,
      connectors: {}, personalWorker: { owner },
    },
    packs: [{ id: 'fixture', displayName: 'Fixture', version: '1.0.0',
      createRuntimeConnectors: () => ({ connectors: { unrelated: {} } }) }],
  })
  try {
    assert.deepEqual({ polled, mounted: host.connectors }, { polled: [], mounted: [] })
  } finally { await host.stop() }
  console.log('Migration left the CLI poller and unrelated host connectors inactive')
}
