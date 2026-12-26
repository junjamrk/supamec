import assert from 'node:assert/strict'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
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
  const run = await core.post('/api/apps/v2/probe/actions/invoke', { actionId: 'probe', args })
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

const loop = `
export async function onAction(id, args, sdk) {
  if (args.hang) for (;;) {}
  if (args.flood) for (let i = 0; i < 20_000; i++) sdk.data.publish('t' + i, i)
  if (args.topics) { for (let i = 0; i < 200; i++) sdk.data.publish('t' + i, i); return { ok: true } }
  if (args.say) return { ok: true, sent: (await Promise.allSettled(Array.from({ length: 20 }, () => sdk.notify('Price', 'NVDA fell below 100')))).filter(r => r.status === 'fulfilled').length }
  return { ok: true }
}
`

// The default quiet hours (22:30-08:30) hold notices at night, so a test on the real clock moves them twelve hours away.
function awakeNow(): string {
  const away = new Date(Date.now() + 12 * 3_600_000)
  const at = (d: Date) => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
  return at(away) + '-' + at(new Date(away.getTime() + 60_000))
}

test('an app that floods Core is stopped, keeps few topics, and its notice reaches the owner', async t => {
  const core = await defaultInstall(t, state => writeFileSync(join(state, 'config.json'), JSON.stringify({ proactivity: { quietHours: awakeNow() } })))
  const events: string[] = []
  const stream = await fetch(core.url + '/api/events', { headers: { authorization: 'Bearer ' + readFileSync(join(core.state, 'api-token'), 'utf8').trim() }, signal: t.signal })
  void (async () => { for await (const chunk of stream.body as unknown as AsyncIterable<Uint8Array>) events.push(Buffer.from(chunk).toString()) })().catch(() => {})
  await installApp(t, core, 'noisy', { workerEntryPath: 'worker/index.mjs', actions: [probeAction], permissions: { notifications: true } }, { 'worker/index.mjs': loop })
  const run = (args: object) => core.post('/api/apps/v2/noisy/actions/invoke', { actionId: 'probe', args })
  await run({ topics: true })
  const { data } = (await core.get('/api/apps/v2/noisy/data')).body
  assert.equal(Object.keys(data).length, 64)
  assert.ok('t199' in data)

  assert.equal((await run({ say: true })).body.data.sent, 5, 'the rest are refused')
  const entry = await until(async () => (await core.get('/api/sessions')).body.sessions.find((s: any) => s.kind === 'app' && s.subtitle.includes('NVDA')), 'the notice on the entry')
  // The owner is at the Mac with the client open; without that the outbox holds the notice.
  const present = () => core.post('/api/presence', { locked: false, idleSeconds: 0, canNotify: true, frontApp: 'Finder' })
  assert.equal((await present()).status, 200)
  const beat = setInterval(() => void present().catch(() => {}), 10_000)
  t.after(() => clearInterval(beat))
  await until(() => events.join('').split('\n').some(line => line.includes(entry.id) && line.includes('NVDA fell below 100')), 'the alert', 90_000)

  for (let i = 0; i < 3; i++) await run({ flood: true })
  const stopped = await until(async () => (await core.get('/api/sessions')).body.sessions.find((s: any) => s.stopped), 'the app to be switched off')
  assert.match(stopped.subtitle, /3 times in a row.*flooded Core/)
})

test('the store offers each bundled app once', async t => {
  const core = await defaultInstall(t)
  const offered = (await core.get('/api/apps/registry')).body.items.filter((i: any) => i.entry.kind === 'app').map((i: any) => i.entry.id)
  const older = (await core.get('/api/apps')).body.items.map((app: any) => app.id)
  assert.ok(offered.includes('ci-repair'))
  assert.deepEqual(older.filter((id: string) => offered.includes(id)), [])
})
