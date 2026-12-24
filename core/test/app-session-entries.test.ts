import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { exportAppBundle } from '../extensions/app-distribution.ts'
import { defaultInstall, until } from './default-install.ts'

const stockDesk = resolve(import.meta.dirname, '../../apps/stock-desk')

test('an installed app is one entry in the owner list until it is uninstalled, and a stopped app says why', async t => {
  const core = await defaultInstall(t, state => {
    // Dropped into the plugins folder and never approved.
    const dropped = join(state, 'plugins', 'unapproved')
    cpSync(stockDesk, dropped, { recursive: true })
    const manifest = JSON.parse(readFileSync(join(dropped, 'app.json'), 'utf8'))
    writeFileSync(join(dropped, 'app.json'), JSON.stringify({ ...manifest, id: 'unapproved' }))
  })
  const apps = async () => (await core.get('/api/sessions')).body.sessions.filter((row: any) => row.kind === 'app')
  const installed = async () => (await core.get('/api/apps/v2')).body.items
  await until(async () => (await installed()).some((app: any) => app.id === 'unapproved'), 'the dropped app to be found')
  assert.deepEqual(await apps(), [], 'an app awaiting approval is not an entry')

  const listed = (await core.get('/api/apps/registry')).body.items.find((item: any) => item.entry.id === 'stock-desk')
  const install = () => core.post('/api/apps/registry/install', {
    registryId: listed.registryId, entryId: 'stock-desk', approvedDigest: listed.entry.snapshotSha256,
  })
  const receipt = await install()
  assert.equal(receipt.status, 201)

  const [entry, ...others] = await apps()
  assert.deepEqual(others, [])
  assert.equal(entry.packId, 'stock-desk')
  assert.equal(entry.surface, 'ui://stock-desk')
  assert.equal(entry.title, receipt.body.install.manifest.name)
  assert.equal(entry.attention, 'quiet')
  assert.equal('stopped' in entry, false)
  assert.deepEqual((await core.get('/api/sessions/' + entry.id)).body.messages, [])

  const surface = await core.get(`/api/sessions/${entry.id}/surface?tab=trading`)
  assert.equal(surface.status, 200)
  assert.equal(surface.body.resource, 'ui://stock-desk/trading')
  assert.deepEqual(surface.body.tabs.map((tab: any) => tab.id), ['watchlist', 'trading', 'alerts'])
  assert.match(surface.body.html, /<script/)

  // The level the owner sets on the entry applies to what the page asks for.
  const order = { actionId: 'place_paper_order', args: { symbol: 'AAPL', side: 'buy', quantity: 1, limitPrice: 10 } }
  await core.patch('/api/sessions/' + entry.id, { level: 'observe' })
  assert.equal((await core.post('/api/apps/v2/stock-desk/actions/invoke', order)).body.outcome, 'denied')
  await core.patch('/api/sessions/' + entry.id, { level: null })
  const asked = (await core.post('/api/apps/v2/stock-desk/actions/invoke', order)).body
  assert.equal(asked.outcome, 'pending_owner_approval')
  assert.deepEqual((({ attention, attentionCount }) => ({ attention, attentionCount }))((await apps())[0]), { attention: 'needs', attentionCount: 1 })
  await core.post(`/api/apps/v2/stock-desk/actions/${asked.actionLogId}/decision`, { decision: 'reject' })
  assert.equal((await apps())[0].attention, 'quiet')

  // Files that no longer match the approved package stop the app. It stays in the list with the reason.
  appendFileSync(join(receipt.body.install.directoryPath, 'ui', 'watchlist.html'), '<!-- changed -->')
  const changed = await until(async () => (await apps()).find((row: any) => row.stopped), 'the changed app to be stopped')
  assert.equal(changed.id, entry.id)
  assert.equal(changed.stopped, 'integrity_mismatch')
  assert.equal(changed.attention, 'needs')
  assert.equal((await core.get(`/api/sessions/${entry.id}/surface`)).status, 409)

  const lifecycle = (action: string, id = 'stock-desk') => core.post(`/api/apps/v2/${id}/lifecycle`, { action })
  assert.deepEqual((await lifecycle('uninstall')).body, { ok: true })
  assert.deepEqual(await apps(), [])
  assert.equal((await core.get('/api/sessions/' + entry.id)).status, 404)
  assert.equal((await core.get(`/api/sessions/${entry.id}/surface`)).status, 404)

  assert.equal((await install()).status, 201)
  assert.equal((await apps()).length, 1)
  assert.equal((await lifecycle('disable')).status, 200)
  assert.deepEqual(await apps(), [], 'an app the owner switched off is not an entry')
})

test('an app that keeps crashing stays in the owner list as stopped, and enabling it clears that', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'crashing-app-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const part of ['ui', 'worker']) mkdirSync(join(dir, part))
  writeFileSync(join(dir, 'app.json'), JSON.stringify({
    protocol: 'supamec.app.v2', id: 'crasher', name: 'Crasher', version: '1.0.0', author: 'Test', description: 'Exits at once.',
    provenance: 'owner_authored', zeroNpmInstall: true, tabs: [{ id: 'main', title: 'Main', entryPath: 'ui/index.html', default: true }],
    workerEntryPath: 'worker/index.mjs', sources: [], actions: [],
  }))
  writeFileSync(join(dir, 'ui', 'index.html'), '<!doctype html><html><head></head><body>Crasher</body></html>')
  writeFileSync(join(dir, 'worker', 'index.mjs'), 'process.exit(1)\n')
  const { privateKey } = generateKeyPairSync('ed25519')
  const outputPath = join(dir, '..', 'crasher-' + process.pid + '.supamecpkg')
  t.after(() => rmSync(outputPath, { force: true }))
  exportAppBundle({ appDir: dir, privateKeyPemOrPath: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), outputPath })
  const bundleBase64 = readFileSync(outputPath).toString('base64')

  const core = await defaultInstall(t)
  const { snapshotSha256 } = (await core.post('/api/apps/registry/inspect', { bundleBase64 })).body
  assert.equal((await core.post('/api/apps/registry/install', { bundleBase64, approvedDigest: snapshotSha256 })).status, 201)
  const row = async () => (await core.get('/api/sessions')).body.sessions.find((s: any) => s.packId === 'crasher')
  assert.equal((await row()).stopped, undefined)
  await core.post('/api/apps/v2/crasher/lifecycle', { action: 'wake' })
  const stopped = await until(async () => { const r = await row(); return r.stopped && r }, 'the crash limit')
  assert.equal(stopped.stopped, 'repeated_crash')
  assert.equal(stopped.attention, 'needs')
  assert.equal((await core.post('/api/apps/v2/crasher/lifecycle', { action: 'enable' })).status, 200)
  assert.equal((await row()).stopped, undefined)
})
