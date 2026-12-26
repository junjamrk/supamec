import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { AppProcessHost, type AppProcessNotification } from '../extensions/app-process-host.ts'
import { AppHostStorage } from '../extensions/app-storage.ts'
import { validateAppDirectory } from '../extensions/directory-app-manifest.ts'
import { until } from './default-install.ts'

// Only the period is shortened; the page stays open, which keeps an idle worker alive for good.
test('a worker that stops answering is stopped although its page is open', async t => {
  const root = mkdtempSync('/tmp/app-heartbeat-')
  const app = join(root, 'app')
  for (const dir of ['ui', 'worker']) mkdirSync(join(app, dir), { recursive: true })
  writeFileSync(join(app, 'app.json'), JSON.stringify({
    protocol: 'supamec.app.v2', id: 'stuck', name: 'Stuck', version: '1.0.0', author: 'T', description: 'Hangs.',
    tabs: [{ id: 'main', title: 'Main', entryPath: 'ui/index.html' }], workerEntryPath: 'worker/index.mjs',
  }))
  writeFileSync(join(app, 'ui/index.html'), '<p>x</p>')
  writeFileSync(join(app, 'worker/index.mjs'), 'export function start() { setTimeout(() => { for (;;) {} }, 50) }')
  const db = new DatabaseSync(':memory:'), storage = new AppHostStorage(db)
  const notices: AppProcessNotification[] = []
  const host = new AppProcessHost({
    storage, owner: 'alice', heartbeatMs: 60, rpcTimeoutMs: 300, restartBaseDelayMs: 1,
    sandboxMode: process.platform === 'darwin' ? 'seatbelt' : 'none', onNotification: notice => notices.push(notice),
  })
  t.after(async () => { await host.close(); db.close(); rmSync(root, { recursive: true, force: true }) })
  const { manifest, snapshotSha256 } = validateAppDirectory(app)
  storage.upsertInstall({
    owner: 'alice', appId: 'stuck', provenance: 'owner_authored', directoryPath: app, snapshotSha256, approvedPermissions: manifest.permissions, manifest,
  })
  t.after(host.subscribeData('stuck', null, () => {}))
  await host.wakeAppProcess('stuck', 'open_ui')
  await until(() => host.getStatus('stuck').state === 'disabled_repeated_crash', 'the worker to be given up on')
  assert.match(notices.at(-1)!.body, /stopped answering/)
})
