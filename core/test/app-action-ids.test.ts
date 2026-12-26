import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { SystemClock } from '../clock.ts'
import { validateAppDirectory } from '../extensions/directory-app-manifest.ts'
import { DirectoryAppRuntime } from '../extensions/directory-app-runtime.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundStore } from '../outbound/intents.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { migrate } from '../storage/migrate.ts'
import { MIGRATIONS } from '../storage/migrations/index.ts'

test('an id Core made is not read as a card number, and a card number an app wants to send is', async t => {
  const root = mkdtempSync('/tmp/app-ids-'), dir = join(root, 'src')
  const db = new DatabaseSync(join(root, 'core.sqlite'))
  migrate(db, MIGRATIONS)
  const outboundGate = new OutboundGate({
    store: new OutboundStore(db), clock: new SystemClock(), breaker: new AutoSendBreaker(db), channelRouter: new OutboundChannelRouter(),
    connector: { write: async () => ({ state: 'denied' }), reconcile: async () => ({ state: 'unknown' }) },
  })
  const runtime = new DirectoryAppRuntime({
    owner: 'alice', stateDir: join(root, 'state'), db, outboundGate, sandboxMode: process.platform === 'darwin' ? 'seatbelt' : 'none',
  })
  t.after(async () => { await runtime.close(); db.close(); rmSync(root, { recursive: true, force: true }) })

  for (const folder of ['ui', 'worker']) mkdirSync(join(dir, folder), { recursive: true })
  writeFileSync(join(dir, 'ui/index.html'), '<p>x</p>')
  writeFileSync(join(dir, 'worker/index.mjs'), 'export async function onAction() { return { ok: true } }')
  writeFileSync(join(dir, 'app.json'), JSON.stringify({
    protocol: 'supamec.app.v2', id: 'notes', name: 'Notes', version: '1.0.0', author: 'T', description: 'Notes.', provenance: 'owner_authored',
    tabs: [{ id: 'main', title: 'Main', entryPath: 'ui/index.html' }], workerEntryPath: 'worker/index.mjs',
    actions: [
      { id: 'save', title: 'Save', description: 'Saves.', kind: 'local_state', defaultAutonomy: 'silent_auto' },
      { id: 'post', title: 'Post', description: 'Posts.', kind: 'external_write', defaultAutonomy: 'silent_auto', egressDomains: ['api.notes.test'] },
    ],
    permissions: { egressDomains: ['api.notes.test'] },
  }))
  const { manifest } = validateAppDirectory(dir)
  await runtime.registerOrReloadDirectoryApp({ owner: 'alice', directoryPath: dir, manifest, approvedPermissions: manifest.permissions, nowMs: 0 })
  // Its digits pass the check for card numbers, as those of about one random id in 300 do.
  db.prepare('UPDATE app_directory_installs SET installation_id = ?').run('41111111-1111-1111-aaaa-aaaaaaaaaaaa')

  const invoke = (actionId: string, text: string) =>
    runtime.invokeGatedAction({ owner: 'alice', appId: 'notes', actionId, caller: 'app_worker', args: { text } })
  const saved = await invoke('save', 'hello')
  assert.equal(saved.outcome, 'executed', saved.reason)

  assert.ok(!(await invoke('post', 'hello')).redLines?.includes('sensitive_disclosure'))
  const card = await invoke('post', '4111 1111 1111 1111')
  assert.equal(card.outcome, 'pending_owner_approval')
  assert.ok(card.redLines?.includes('sensitive_disclosure'))
})
