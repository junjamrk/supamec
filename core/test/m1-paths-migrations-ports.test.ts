import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { Capabilities } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import { createApi } from '../api/router.ts'
import { createSuperAgentDaemon } from '../main.ts'
import { TASK_STATUSES } from '../harness/schema.ts'
import type { SandboxCommandRunner } from '../runtime/sandbox.ts'
import { migrate } from '../storage/migrate.ts'
import { applyUnifiedSchemaModules } from '../storage/migrations/index.ts'
import { migrateLegacyStateDir } from '../storage/legacy-state-migration.ts'
import { resolveMecPaths } from '../storage/paths.ts'
import { MIGRATIONS, Store } from '../storage/store.ts'
import { createWebhookAndCliPack } from '../../packs/templates/webhook-cli.ts'
import { loopbackClient } from './loopback.ts'

const NESTED_SEATBELT = (() => {
  if (process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec')) return false
  const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return probe.status === 71 && /sandbox_apply:\s*Operation not permitted/i.test(probe.stderr ?? '')
})()

const nestedSandboxRunner: SandboxCommandRunner | undefined = NESTED_SEATBELT
  ? async (cmd, args, opts) => {
      const inner = cmd.endsWith('sandbox-exec') && args[0] === '-f'
        ? { bin: args[2]!, argv: args.slice(3) }
        : { bin: cmd, argv: [...args] }
      const res = spawnSync(inner.bin, inner.argv, {
        cwd: opts.cwd,
        env: opts.env,
        encoding: 'utf8',
        timeout: opts.timeoutMs,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      return {
        exitCode: res.status ?? (res.error ? 1 : 0),
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
        timedOut: false,
      }
    }
  : undefined

describe('M1: Canonical Paths, Unified Migrations 039, PackKVStore & Templates', () => {
  it('resolves canonical ~/.mec/ paths while preserving work-brain and private-brain', () => {
    const fakeHome = '/tmp/fake-mec-home'
    const paths = resolveMecPaths({ homeDir: fakeHome, env: {} })
    assert.equal(paths.rootDir, join(fakeHome, '.mec'))
    assert.equal(paths.stateDir, paths.rootDir)
    assert.equal(paths.configPath, join(paths.rootDir, 'config.json'))
    assert.equal(paths.mcpConfigPath, join(paths.rootDir, 'mcp.json'))
    assert.equal(paths.dbPath, join(paths.rootDir, 'super-agent.sqlite'))
    assert.equal(paths.agentsDir, join(paths.rootDir, 'agents'))
    assert.equal(paths.skillsDir, join(paths.rootDir, 'skills'))
    assert.equal(paths.pluginsDir, join(paths.rootDir, 'plugins'))
    assert.equal(paths.brainsDir, join(paths.rootDir, 'brains'))
    assert.equal(paths.workBrainDir, join(paths.rootDir, 'brains', 'work-brain'))
    assert.equal(paths.privateBrainDir, join(paths.rootDir, 'brains', 'private-brain'))
    assert.equal(paths.stateFilesDir, join(paths.rootDir, 'state'))
    assert.equal(paths.binDir, join(paths.rootDir, 'bin'))
    assert.equal(paths.vmDir, join(paths.rootDir, 'vm'))
    assert.equal(paths.filesDir, join(paths.rootDir, 'files'))
    assert.equal(paths.logsDir, join(paths.rootDir, 'logs'))
    assert.equal(paths.providersPath, join(paths.rootDir, 'providers.json'))
    assert.equal(paths.vaultPath, join(paths.rootDir, 'vault.json'))
    assert.equal(paths.vaultEncPath, join(paths.rootDir, 'vault.enc.json'))

    const overridden = resolveMecPaths({
      homeDir: fakeHome,
      env: { MEC_STATE_DIR: '~/custom-mec' },
    })
    assert.equal(overridden.rootDir, join(fakeHome, 'custom-mec'))
    assert.equal(overridden.workBrainDir, join(fakeHome, 'custom-mec', 'brains', 'work-brain'))
  })

  it('losslessly migrates legacy ~/.aiu-spy/ and ~/.aiu-spy/v2/ into ~/.mec/ without overwriting newer files or deleting legacy dirs', (t) => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'm1-legacy-v2-'))
    t.after(() => rmSync(fakeHome, { recursive: true, force: true }))

    const legacyDir = join(fakeHome, '.aiu-spy', 'v2')
    mkdirSync(join(legacyDir, 'agents'), { recursive: true })
    mkdirSync(join(legacyDir, 'skills', 'demo-skill'), { recursive: true })
    mkdirSync(join(legacyDir, 'plugins'), { recursive: true })
    mkdirSync(join(legacyDir, 'files'), { recursive: true })
    mkdirSync(join(legacyDir, 'logs'), { recursive: true })

    // Create a valid legacy SQLite DB in v2/
    const legacyDb = new DatabaseSync(join(legacyDir, 'super-agent.sqlite'))
    legacyDb.exec('CREATE TABLE legacy_marker (v TEXT); INSERT INTO legacy_marker VALUES (\'ok\');')
    legacyDb.close()
    writeFileSync(join(legacyDir, 'config.json'), '{"apiPort":8766}\n', 'utf8')
    writeFileSync(join(legacyDir, 'mcp.json'), '{"servers":{}}\n', 'utf8')
    writeFileSync(join(legacyDir, 'vault.enc.json'), '{"cipher":"x"}\n', 'utf8')
    writeFileSync(join(legacyDir, 'agents', 'reviewer.md'), '# Reviewer\n', 'utf8')
    writeFileSync(join(legacyDir, 'skills', 'demo-skill', 'SKILL.md'), '# Skill\n', 'utf8')
    writeFileSync(join(legacyDir, 'files', 'note.txt'), 'from v2\n', 'utf8')
    writeFileSync(join(legacyDir, 'logs', 'daemon.log'), 'started\n', 'utf8')

    // Pre-seed a newer file in canonical root that MUST NOT be overwritten
    const canonicalPaths = resolveMecPaths({ homeDir: fakeHome, env: {} })
    mkdirSync(canonicalPaths.filesDir, { recursive: true })
    writeFileSync(join(canonicalPaths.filesDir, 'note.txt'), 'newer canonical\n', 'utf8')

    const res = migrateLegacyStateDir(canonicalPaths, fakeHome)
    assert.equal(res.migrated, true)
    assert.ok(existsSync(res.markerPath))
    assert.ok(existsSync(canonicalPaths.dbPath))
    assert.equal(readFileSync(canonicalPaths.configPath, 'utf8'), '{"apiPort":8766}\n')
    assert.equal(readFileSync(canonicalPaths.mcpConfigPath, 'utf8'), '{"servers":{}}\n')
    assert.equal(readFileSync(canonicalPaths.vaultEncPath, 'utf8'), '{"cipher":"x"}\n')
    assert.equal(readFileSync(join(canonicalPaths.agentsDir, 'reviewer.md'), 'utf8'), '# Reviewer\n')
    assert.equal(readFileSync(join(canonicalPaths.skillsDir, 'demo-skill', 'SKILL.md'), 'utf8'), '# Skill\n')
    assert.equal(readFileSync(join(canonicalPaths.filesDir, 'note.txt'), 'utf8'), 'newer canonical\n')
    assert.equal(readFileSync(join(canonicalPaths.logsDir, 'daemon.log'), 'utf8'), 'started\n')
    assert.ok(res.skippedExisting.includes('files/note.txt'))
    assert.ok(existsSync(join(legacyDir, 'super-agent.sqlite')))

    const migratedDb = new DatabaseSync(canonicalPaths.dbPath)
    const markerRow = migratedDb.prepare('SELECT v FROM legacy_marker').get() as { v: string }
    migratedDb.close()
    assert.equal(markerRow.v, 'ok')

    // Second run is an idempotent no-op
    const second = migrateLegacyStateDir(canonicalPaths, fakeHome)
    assert.equal(second.migrated, false)

    // Direct ~/.aiu-spy/ -> ~/.mec/ migration (including brains/) prefers newer ~/.aiu-spy over older ~/.aiu-spy/v2
    const fakeHome2 = mkdtempSync(join(tmpdir(), 'm1-legacy-aiu-to-mec-'))
    t.after(() => rmSync(fakeHome2, { recursive: true, force: true }))
    const legacyAiu = join(fakeHome2, '.aiu-spy')
    const legacyV2 = join(fakeHome2, '.aiu-spy', 'v2')
    mkdirSync(join(legacyAiu, 'brains', 'work-brain'), { recursive: true })
    mkdirSync(legacyV2, { recursive: true })
    writeFileSync(join(legacyAiu, 'config.json'), '{"apiPort":8766,"from":"aiu-root"}\n', 'utf8')
    writeFileSync(join(legacyV2, 'config.json'), '{"apiPort":8766,"from":"aiu-v2"}\n', 'utf8')
    writeFileSync(join(legacyV2, 'mcp.json'), '{"servers":{"fromV2":true}}\n', 'utf8')
    writeFileSync(join(legacyAiu, 'brains', 'work-brain', 'MEMORY.md'), '# Work Brain\n', 'utf8')

    const mecPaths = resolveMecPaths({ homeDir: fakeHome2, env: {} })
    const res2 = migrateLegacyStateDir(mecPaths, fakeHome2)
    assert.equal(res2.migrated, true)
    assert.equal(readFileSync(mecPaths.configPath, 'utf8'), '{"apiPort":8766,"from":"aiu-root"}\n')
    assert.equal(readFileSync(mecPaths.mcpConfigPath, 'utf8'), '{"servers":{"fromV2":true}}\n')
    assert.equal(readFileSync(join(mecPaths.workBrainDir, 'MEMORY.md'), 'utf8'), '# Work Brain\n')
  })

  it('exposes paths on GET /api/status when configured', async (t) => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'm1-status-paths-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const paths = resolveMecPaths({ stateDir: dir })
    const store = new Store(paths.dbPath)
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-07T00:00:00Z')
    const caps = new Capabilities([], clock, store, () => {})
    const api = createApi(store, [], caps, clock, undefined, undefined, undefined, undefined, { paths })
    const baseUrl = await api.listen(0)
    t.after(() => api.close())

    const res = await request(`${baseUrl}/api/status`)
    assert.equal(res.status, 200)
    const body = await res.json() as { paths?: Record<string, string> }
    assert.equal(body.paths?.rootDir, paths.rootDir)
    assert.equal(body.paths?.workBrainDir, paths.workBrainDir)
    assert.equal(body.paths?.privateBrainDir, paths.privateBrainDir)
    assert.equal(body.paths?.configPath, paths.configPath)
    assert.equal(body.paths?.vmDir, paths.vmDir)
  })

  it('upgrades pre-039 databases cleanly via 039-schema-unification and supports PackKVStore', (t) => {
    assert.ok(TASK_STATUSES.includes('ready_for_verification'))

    const dir = mkdtempSync(join(tmpdir(), 'm1-mig-039-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const dbPath = join(dir, 'upgrade.sqlite')
    const db = new DatabaseSync(dbPath)
    try {
      const pre039 = MIGRATIONS.filter(m => Number(m.id.slice(0, 3)) < 39)
      migrate(db, pre039)
      db.prepare("INSERT INTO runs (run_id, owner, title, goal, state, budget_tokens, used_tokens, created_at, updated_at) VALUES ('r1','owner','T','','running',50000,12000,1,1)").run()
      db.prepare("INSERT INTO agent_specs (spec_id, owner, name, role, runtime_id, model, sandbox_tier, max_sensitivity, system_prompt, tools_json, created_at, updated_at) VALUES ('sp1','owner','Coder','coder','pty','m','seatbelt_rw','normal','','[]',1,1)").run()
      db.prepare("INSERT INTO sessions (session_id, run_id, agent_spec_id, runtime_id, role, cwd, sandbox_tier, boot_epoch, state, created_at, updated_at) VALUES ('s1','r1','sp1','pty','coder','/tmp','seatbelt_rw','b1','running',1,1)").run()
      db.prepare("INSERT INTO shared_tasks (task_id, run_id, title, status, claimed_by_session_id, created_at, updated_at) VALUES ('t1','r1','Implement feature','claimed','s1',1,1)").run()

      migrate(db, MIGRATIONS)
      assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1)

      const runRow = db.prepare('SELECT budget_tokens_remaining FROM runs WHERE run_id = ?').get('r1') as { budget_tokens_remaining: number }
      assert.equal(runRow.budget_tokens_remaining, 38000)

      // seatbelt_egress and ready_for_verification are now valid in SQL CHECK constraints
      db.prepare("INSERT INTO agent_specs (spec_id, owner, name, role, runtime_id, model, sandbox_tier, max_sensitivity, system_prompt, tools_json, created_at, updated_at) VALUES ('sp2','owner','Egress','coder','pty','m','seatbelt_egress','normal','','[]',2,2)").run()
      db.prepare("INSERT INTO sessions (session_id, run_id, parent_session_id, agent_spec_id, runtime_id, role, cwd, sandbox_tier, boot_epoch, state, created_at, updated_at) VALUES ('s2','r1','s1','sp2','pty','coder','/tmp','seatbelt_egress','b1','running',2,2)").run()
      db.prepare("UPDATE shared_tasks SET status = 'ready_for_verification', requires_verification = 1 WHERE task_id = 't1'").run()

      for (const table of ['pack_kv_state', 'memory_attributions', 'deferred_agency_cards', 'watched_research_sources']) {
        assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table), `Missing table ${table}`)
      }
    } finally {
      db.close()
    }

    const store = new Store(dbPath)
    t.after(() => store.close())
    store.packKv.set('owner', 'research', 'watch:aiu-spy', { url: 'https://example.com' }, 100)
    store.packKv.set('owner', 'research', 'watch:100%_test', { url: 'https://example.org' }, 200)
    assert.deepEqual(store.packKv.get('owner', 'research', 'watch:aiu-spy')?.value, { url: 'https://example.com' })
    assert.equal(store.packKv.list('owner', 'research', 'watch:100%').length, 1)
    assert.equal(store.packKv.delete('owner', 'research', 'watch:aiu-spy'), true)
    assert.equal(store.packKv.get('owner', 'research', 'watch:aiu-spy'), null)
  })

  it('creates a working WebhookAndCliPack that enforces cliAllowlist, PackKVStore, and LoopLedgerPort', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm1-pack-tmpl-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const upserted: Array<{ title: string; sourceRef?: string }> = []
    const pack = createWebhookAndCliPack({
      id: 'ci-monitor',
      name: 'CI Monitor',
      cliAllowlist: ['node'],
      ...(nestedSandboxRunner ? { commandRunner: nestedSandboxRunner } : {}),
      webhookValidator(payload) {
        const p = payload as { id?: string; type?: string; title?: string } | null
        if (!p?.id || !p?.title) return { ok: false, reason: 'missing_fields' }
        return { ok: true, eventId: p.id, eventType: p.type ?? 'ci.failed', data: p }
      },
      mapEventToLoop(event, owner) {
        const d = event.data as { title: string }
        return {
          owner,
          kind: 'follow_up',
          title: d.title,
          sourceRef: `ci:${event.eventId}`,
        }
      },
    })

    await assert.rejects(() => pack.runAllowlistedCli('sh', ['-c', 'echo pwned']), /not in cliAllowlist/i)
    const cliOut = await pack.runAllowlistedCli('node', ['-e', 'process.stdout.write("ok-cli")'])
    assert.equal(cliOut.ok, true)
    assert.equal(cliOut.stdout, 'ok-cli')

    const rejected = pack.handleWebhookEvent({}, { owner: 'owner', packKv: store.packKv })
    assert.equal(rejected.accepted, false)

    const accepted = pack.handleWebhookEvent(
      { id: 'build_42', title: 'Fix flaky CI test' },
      {
        owner: 'owner',
        packKv: store.packKv,
        loopLedger: {
          upsertLoop(input) {
            upserted.push({ title: input.title, sourceRef: input.sourceRef })
            return { loopId: 'loop_42', status: 'pending_me' }
          },
          resolveLoop: () => true,
          listOpenLoops: () => [],
        },
        nowMs: 1234,
      },
    )
    assert.equal(accepted.accepted, true)
    assert.equal(accepted.loop?.loopId, 'loop_42')
    assert.equal(upserted[0]?.title, 'Fix flaky CI test')
    assert.ok(store.packKv.get('owner', 'ci-monitor', 'webhook:build_42'))
  })

  it('exposes authoritative paths on GET /api/status when booted via createSuperAgentDaemon', async (t) => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'm1-daemon-status-paths-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const daemon = createSuperAgentDaemon({
      profile: 'minimal',
      token: 'test-token-0123456789',
      config: {
        stateDir: dir,
        apiPort: 0,
        observeOnly: true,
      },
    })
    const baseUrl = await daemon.start()
    t.after(() => daemon.stop())

    const res = await request(`${baseUrl}/api/status`, {
      headers: { 'x-mec-token': 'test-token-0123456789' },
    })
    assert.equal(res.status, 200)
    const body = await res.json() as { paths?: Record<string, string> }
    assert.ok(body.paths, 'GET /api/status from Core daemon must populate paths')
    assert.equal(body.paths.rootDir, dir)
    assert.equal(body.paths.stateDir, dir)
    assert.equal(body.paths.dbPath, join(dir, 'super-agent.sqlite'))
    assert.equal(body.paths.workBrainDir, join(dir, 'brains', 'work-brain'))
    assert.equal(body.paths.privateBrainDir, join(dir, 'brains', 'private-brain'))
  })

  it('applyUnifiedSchemaModules upgrades pre-039 DB with PRAGMA foreign_keys=ON without FK errors or cascade data loss', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm1-unified-fk-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const db = new DatabaseSync(join(dir, 'pre039.sqlite'))
    t.after(() => db.close())

    const pre039 = MIGRATIONS.filter(m => Number(m.id.slice(0, 3)) < 39)
    migrate(db, pre039)
    db.prepare("INSERT INTO runs (run_id, owner, title, goal, state, budget_tokens, used_tokens, created_at, updated_at) VALUES ('r1','alice','Run','g','running',5000,1000,1,1)").run()
    db.prepare("INSERT INTO agent_specs (spec_id, owner, name, role, runtime_id, model, sandbox_tier, max_sensitivity, system_prompt, tools_json, created_at, updated_at) VALUES ('sp1','alice','Coder','coder','pty','m','seatbelt_rw','normal','','[]',1,1)").run()
    db.prepare("INSERT INTO sessions (session_id, run_id, parent_session_id, agent_spec_id, runtime_id, role, cwd, sandbox_tier, boot_epoch, state, created_at, updated_at) VALUES ('s1','r1',NULL,'sp1','pty','coder','/tmp','seatbelt_rw','b1','running',1,1), ('s2','r1','s1','sp1','pty','coder','/tmp','seatbelt_rw','b1','running',2,2)").run()
    db.prepare("INSERT INTO harness_events (run_id, session_id, kind, payload_json, created_at) VALUES ('r1','s1','ev','{}',1)").run()

    assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1)
    applyUnifiedSchemaModules(db)
    assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal((db.prepare('SELECT count(*) AS c FROM harness_events').get() as { c: number }).c, 1)
    assert.equal((db.prepare('SELECT agent_spec_id FROM sessions WHERE session_id = ?').get('s1') as { agent_spec_id: string | null }).agent_spec_id, 'sp1')
  })

  it('preserves uncheckpointed WAL data during migrateLegacyStateDir and enforces PackKVStore isolation', (t) => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'm1-wal-kv-'))
    t.after(() => rmSync(fakeHome, { recursive: true, force: true }))

    const legacyDir = join(fakeHome, '.aiu-spy', 'v2')
    mkdirSync(legacyDir, { recursive: true })
    const v2Db = new DatabaseSync(join(legacyDir, 'super-agent.sqlite'))
    migrate(v2Db, MIGRATIONS)
    v2Db.exec('PRAGMA wal_autocheckpoint=0;')
    v2Db.prepare("INSERT INTO pack_kv_state (owner, pack_id, scope_key, value_json, updated_at) VALUES ('alice', 'research', 'wal_key', '{\"from\":\"wal\"}', 50)").run()

    const paths = resolveMecPaths({ homeDir: fakeHome, env: {} })
    const migRes = migrateLegacyStateDir(paths, fakeHome)
    v2Db.close()
    assert.equal(migRes.migrated, true)

    // Re-opening Store twice is idempotent, preserves WAL-only rows, and enforces PackKVStore (owner, packId) isolation
    const store1 = new Store(paths.dbPath)
    assert.deepEqual(store1.packKv.get('alice', 'research', 'wal_key')?.value, { from: 'wal' })
    store1.packKv.set('alice', 'research', 'k1', { v: 'a-r' }, 100)
    store1.packKv.set('alice', 'voice', 'k1', { v: 'a-v' }, 200)
    store1.packKv.set('bob', 'research', 'k1', { v: 'b-r' }, 300)
    assert.equal(store1.packKv.delete('bob', 'voice', 'k1'), false)
    assert.equal(store1.packKv.delete('alice', 'voice', 'k1'), true)
    assert.deepEqual(store1.packKv.get('alice', 'research', 'k1')?.value, { v: 'a-r' })
    assert.deepEqual(store1.packKv.get('bob', 'research', 'k1')?.value, { v: 'b-r' })
    assert.equal(store1.packKv.list('bob', 'research').length, 1)
    store1.close()

    const store2 = new Store(paths.dbPath)
    assert.deepEqual(store2.packKv.get('alice', 'research', 'wal_key')?.value, { from: 'wal' })
    assert.deepEqual(store2.packKv.get('alice', 'research', 'k1')?.value, { v: 'a-r' })
    assert.deepEqual(store2.packKv.get('bob', 'research', 'k1')?.value, { v: 'b-r' })
    store2.close()
  })
})
