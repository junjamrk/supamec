import assert from 'node:assert/strict'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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

test('files that raise a limit or drop the asking wait for the owner, who approves exactly those files', async t => {
  const core = await defaultInstall(t)
  const order = (max: number, more: object = {}) => ({
    id: 'order', title: 'Order', description: 'Places a paper order.', kind: 'financial_order', defaultAutonomy: 'ask',
    spendLimits: { currency: 'USD', maxAmountPerAction: max }, ...more,
  })
  const files = (action: object) => ({
    'app.json': JSON.stringify({
      protocol: 'supamec.app.v2', id: 'desk', name: 'Desk', version: '1.0.0', author: 'Owner', description: 'Orders.',
      tabs: [{ id: 'main', title: 'Main', entryPath: 'ui/index.html' }], actions: [action],
    }),
    'ui/index.html': '<!doctype html><html><head></head><body>desk</body></html>',
  })
  const made = await core.post('/api/apps/v2/create', { id: 'desk', name: 'Desk', prompt: 'orders', files: files(order(100)) })
  assert.ok(made.status < 300, JSON.stringify(made.body))
  const app = async () => (await core.get('/api/apps/v2/desk')).body
  const digest = JSON.stringify(made.body).match(/"approval":\{[^]*?"snapshotSha256":"([a-f0-9]{64})"/)![1]
  assert.equal((await core.post('/api/apps/v2/desk/lifecycle', { action: 'enable', approvedDigest: digest })).status, 200)

  const [tenant] = readdirSync(join(core.state, 'apps')).filter(name => /^[a-f0-9]{32}$/.test(name))
  const manifestPath = join(core.state, 'apps', tenant!, 'installed/desk/app.json')
  const pending = async () => (await core.get('/api/apps/v2/desk/permissions')).body.requests.find((r: any) => r.status === 'pending')
  const limit = async () => JSON.stringify(await app()).match(/"maxAmountPerAction":(\d+)/)![1]

  writeFileSync(manifestPath, files(order(9_000, { defaultAutonomy: 'silent_auto' }))['app.json'])
  const first = await until(pending, 'a question for the owner')
  assert.match(first.reason, /ask -> silent_auto.*limit per action 100 -> 9000/)
  assert.equal(await limit(), '100', 'the approved limit still holds')

  writeFileSync(manifestPath, files(order(50_000))['app.json'])
  const stale = await core.post('/api/apps/v2/desk/permissions/decide', { grantId: first.grantId, approve: true })
  assert.ok(stale.status >= 400, 'an answer about older files does not approve newer ones')
  const second = await until(async () => { const next = await pending(); return next?.grantId !== first.grantId && next }, 'the new question')
  assert.equal(await limit(), '100')
  assert.equal((await core.post('/api/apps/v2/desk/permissions/decide', { grantId: second.grantId, approve: true })).status, 200)
  assert.equal(await limit(), '50000')

  writeFileSync(manifestPath, files(order(10))['app.json'])
  await until(async () => await limit() === '10', 'a lower limit to apply by itself')
})
