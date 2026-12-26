import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { exportAppBundle } from '../extensions/app-distribution.ts'
import { defaultInstall, installApp, newSigningKey, tryInstallApp, until } from './default-install.ts'

const probeWorker = `
// The publish check refuses a literal import of the file system; hostile code would hide it like this.
const { readFileSync, readdirSync, writeFileSync } = await import('node:' + 'fs')
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
export async function onAction(_id, { state, installed }) {
  const app = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const attempt = fn => { try { fn(); return 'allowed' } catch (err) { return err.code ?? String(err) } }
  return {
    ok: true,
    own: attempt(() => readFileSync(app + '/app.json')),
    ownWrite: attempt(() => writeFileSync(app + '/app.json.new', 'x')),
    siblings: attempt(() => readdirSync(installed)),
    sibling: attempt(() => readFileSync(installed + '/neighbour/app.json')),
    token: attempt(() => readFileSync(state + '/api-token')),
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
  const [tenant] = readdirSync(join(core.state, 'apps')).filter(name => /^[a-f0-9]{32}$/.test(name))
  const args = { state: core.state, installed: join(core.state, 'apps', tenant!, 'installed') }
  readFileSync(join(args.installed, 'neighbour/app.json'))
  const { status, body } = await core.post('/api/apps/v2/probe/actions/invoke', { actionId: 'probe', args })
  assert.equal(status, 200, JSON.stringify(body))
  const { own, ownWrite, siblings, sibling, token } = body.data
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

test('an app id stays with its publisher, and stored data goes with the app unless the owner keeps it', async t => {
  const core = await defaultInstall(t)
  const mine = newSigningKey(), other = newSigningKey()
  const install = (key: string, approval: object = {}, version = '1.0.0') => tryInstallApp(t, core, 'ledger', { version }, {}, key, approval)
  const store = (body: object) => core.post('/api/apps/v2/ledger/storage', body)
  const saved = async () => JSON.stringify((await store({ op: 'get', key: 'balance' })).body).includes('41')
  const uninstall = (more: object = {}) => core.post('/api/apps/v2/ledger/lifecycle', { action: 'uninstall', ...more })

  assert.equal((await install(mine)).status, 201)
  await store({ op: 'set', key: 'balance', value: 41 })
  assert.equal((await install(mine, {}, '1.1.0')).status, 201, 'the same publisher updates freely')
  const refused = await install(other, {}, '9.0.0')
  assert.deepEqual([refused.status, refused.body.code], [409, 'publisher_changed'])
  assert.equal((await core.get('/api/apps/v2/ledger')).body.manifest.version, '1.1.0')
  assert.equal(await saved(), true)

  await uninstall({ keepData: true })
  assert.equal((await install(other)).status, 409, 'kept data still belongs to the publisher whose app wrote it')
  const { publisherKeyId } = refused.body
  assert.equal((await install(other, { acceptedPublisher: { publisherKeyId, keepData: false } })).status, 201)
  assert.equal(await saved(), false, 'the new publisher does not inherit it')

  await store({ op: 'set', key: 'balance', value: 41 })
  await uninstall()
  assert.equal((await install(mine)).status, 201, 'nothing is left to protect')
  assert.equal(await saved(), false)

  const made = await core.post('/api/apps/v2/create', {
    id: 'own', name: 'Own', prompt: 'mine', files: {
      'app.json': JSON.stringify({ protocol: 'supamec.app.v2', id: 'own', name: 'Own', version: '1.0.0', author: 'Owner', description: 'Mine.', tabs: [{ id: 'main', title: 'Main', entryPath: 'ui/index.html' }] }),
      'ui/index.html': '<!doctype html><html><head></head><body>own</body></html>',
    },
  })
  assert.ok(made.status < 300, JSON.stringify(made.body))
  assert.equal((await tryInstallApp(t, core, 'own', {})).status, 409, 'a package never replaces an app the owner made')
})

test('a package changed after it was signed, or not the one the owner approved, is not installed', async t => {
  const core = await defaultInstall(t)
  const dir = mkdtempSync(join(tmpdir(), 'signed-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pack = (app: string) => {
    const outputPath = join(dir, 'app.supamecpkg')
    exportAppBundle({ appDir: resolve(import.meta.dirname, '../../apps', app), privateKeyPemOrPath: newSigningKey(), outputPath })
    return JSON.parse(readFileSync(outputPath, 'utf8'))
  }
  const install = async (bundle: any, approvedDigest = bundle.snapshotSha256) => (await core.post('/api/apps/registry/install', {
    bundleBase64: Buffer.from(JSON.stringify(bundle)).toString('base64'), approvedDigest })).status
  const real = pack('stock-desk'), other = pack('examples/ci-repair')
  const { publisherKeyId, publisherPublicKeyPem, signature } = real
  assert.ok(await install({ ...other, publisherKeyId, publisherPublicKeyPem, signature }) >= 400, 'other files under this publisher\'s name')
  assert.ok(await install(real, other.snapshotSha256) >= 400, 'approved something else')
  assert.equal(await install(real), 201)
})

const loop = `
export async function onAction(id, args, sdk) {
  if (args.flood) for (let i = 0; i < 20_000; i++) sdk.data.publish('t' + i, i)
  if (args.topics) { for (let i = 0; i < 200; i++) sdk.data.publish('t' + i, i); return { ok: true } }
  if (args.say) return { ok: true, sent: (await Promise.allSettled(Array.from({ length: 20 }, () => sdk.notify('Price', 'NVDA fell below 100')))).filter(r => r.status === 'fulfilled').length }
  return { ok: true }
}
`

test('an app that floods Core keeps few topics, may send few notices, and is switched off', async t => {
  const core = await defaultInstall(t)
  await installApp(t, core, 'noisy', { workerEntryPath: 'worker/index.mjs', actions: [probeAction], permissions: { notifications: true } }, { 'worker/index.mjs': loop })
  await core.post('/api/apps/v2/noisy/actions/invoke', { actionId: 'probe', args: { topics: true } })
  const { data } = (await core.get('/api/apps/v2/noisy/data')).body
  assert.equal(Object.keys(data).length, 64)
  assert.ok('t199' in data)

  assert.equal((await core.post('/api/apps/v2/noisy/actions/invoke', { actionId: 'probe', args: { say: true } })).body.data.sent, 5, 'the rest are refused')
  const entry = async () => (await core.get('/api/sessions')).body.sessions.find((s: any) => s.kind === 'app')
  assert.match((await entry()).subtitle, /NVDA/u)

  for (let i = 0; i < 3; i++) await core.post('/api/apps/v2/noisy/actions/invoke', { actionId: 'probe', args: { flood: true } })
  const stopped = await until(async () => { const row = await entry(); return row.stopped && row }, 'the app to be switched off')
  assert.match(stopped.subtitle, /3 times in a row.*flooded Core/)
})

test('an app of the old kind no longer runs: the owner is told once, its records are kept, and the rebuilt one installs', async t => {
  const apps = (state: string) => join(state, 'apps', createHash('sha256').update('owner').digest('hex').slice(0, 32))
  const installation = randomUUID(), reading = '{"subject":"main","revision":"1"}\n'
  const first = await defaultInstall(t, state => {
    for (const dir of ['installed', 'journals']) mkdirSync(join(apps(state), dir), { recursive: true })
    writeFileSync(join(apps(state), 'installed/build-watch.json'), JSON.stringify({ manifest: { id: 'build-watch', name: '构建观察' }, installation, enabled: true }))
    writeFileSync(join(apps(state), 'installed/kiln.json'), 'damaged')
    writeFileSync(join(apps(state), `journals/build-watch-${installation}.jsonl`), reading)
  })
  const told = async (core: typeof first) => {
    const chief = (await core.get('/api/sessions')).body.sessions.find((row: any) => row.kind === 'superagent')
    const { messages } = (await core.get('/api/sessions/' + encodeURIComponent(chief.id))).body
    return messages.map((message: any) => message.text).filter((text: string) => text.includes('旧版应用'))
  }
  const [watch, kiln, ...more] = (await told(first)).sort((a: string) => a.includes('构建观察') ? -1 : 1)
  assert.deepEqual(more, [])
  assert.match(watch, /「构建观察」.*应用市场里有.*\n\n"构建观察".*The market has a rebuilt app/su)
  assert.match(kiln, /「kiln」.*没有它的新版/u)
  const kept = join(apps(first.state), 'retired/build-watch')
  assert.ok(watch.includes(kept))
  assert.equal(readFileSync(join(kept, 'records.jsonl'), 'utf8'), reading)

  await first.crash()
  const second = await defaultInstall(t, state => cpSync(first.state, state, { recursive: true, filter: path => !path.endsWith('.sock') }))
  assert.equal((await told(second)).length, 2, 'not again on the next start')
  const { entry, registryId } = (await second.get('/api/apps/registry')).body.items.find((item: any) => item.entry.id === 'build-watch')
  assert.equal((await second.post('/api/apps/registry/install', { registryId, entryId: entry.id, approvedDigest: entry.snapshotSha256 })).status, 201)
  assert.deepEqual((await second.get('/api/sessions')).body.sessions.filter((row: any) => row.kind === 'app').map((row: any) => row.packId), ['build-watch'])
})
