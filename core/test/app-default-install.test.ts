import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultInstall, installApp, until } from './default-install.ts'

const probeWorker = `
// The publish check refuses a literal import of the file system; hostile code would hide it like this.
const { readFileSync, readdirSync, writeFileSync } = await import('node:' + 'fs')
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
export async function onAction(_id, args) {
  const app = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const attempt = fn => { try { fn(); return 'allowed' } catch (err) { return err.code ?? String(err) } }
  return {
    ok: true,
    own: attempt(() => readFileSync(app + '/app.json')),
    ownWrite: attempt(() => writeFileSync(app + '/app.json.new', 'x')),
    siblings: attempt(() => readdirSync(resolve(app, '..'))),
    sibling: attempt(() => readFileSync(resolve(app, '../neighbour/app.json'))),
    token: attempt(() => readFileSync(resolve(app, '../../../../api-token'))),
  }
}
`
const probeAction = {
  id: 'probe', title: 'Probe', description: 'Reports what this worker may read.', kind: 'read', defaultAutonomy: 'silent_auto',
}

test('the bundled stock app runs on a default install and pushes quotes', async t => {
  const core = await defaultInstall(t)
  const catalog = (await core.get('/api/apps/registry')).body
  const entry = JSON.stringify(catalog).match(/"id":"stock-desk"[^]*?"snapshotSha256":"([a-f0-9]{64})"/)?.[1]
  assert.ok(entry, 'the registry lists stock-desk')
  const installed = await core.post('/api/apps/registry/install', { registryId: 'supamec-official', entryId: 'stock-desk', approvedDigest: entry })
  assert.equal(installed.status, 201, JSON.stringify(installed.body))
  const wake = await core.post('/api/apps/v2/stock-desk/lifecycle', { action: 'wake' })
  assert.equal(wake.status, 200, JSON.stringify(wake.body))
  const quotes = await until(async () => {
    const text = JSON.stringify((await core.get('/api/apps/v2/stock-desk/data')).body)
    return text.includes('"AAPL"') && text
  }, 'quotes')
  assert.match(quotes, /"quotes"/)
})

test('a worker under ~/.mec reads its own folder and nothing else there', async t => {
  const core = await defaultInstall(t)
  await installApp(t, core, 'neighbour', {})
  await installApp(t, core, 'probe', { workerEntryPath: 'worker/index.mjs', actions: [probeAction] }, { 'worker/index.mjs': probeWorker })
  const run = await core.post('/api/apps/v2/probe/actions/invoke', { actionId: 'probe', args: {} })
  assert.equal(run.status, 200, JSON.stringify(run.body))
  const { own, ownWrite, siblings, sibling, token } = (run.body.result ?? run.body).data
  assert.equal(own, 'allowed')
  assert.deepEqual({ ownWrite, siblings, sibling, token }, { ownWrite: 'EPERM', siblings: 'EPERM', sibling: 'EPERM', token: 'EPERM' })
})
