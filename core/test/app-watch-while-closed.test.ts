import assert from 'node:assert/strict'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { defaultInstall, installApp, until } from './default-install.ts'

const stockDesk = resolve(import.meta.dirname, '../../apps/stock-desk')

test('a stop-loss line is watched while the app is closed, and a fall below it reaches the owner and the chief', async t => {
  const files = Object.fromEntries(readdirSync(stockDesk, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => [join(entry.parentPath, entry.name).slice(stockDesk.length + 1), readFileSync(join(entry.parentPath, entry.name), 'utf8')]))
  const manifest = JSON.parse(files['app.json']!)
  assert.equal(manifest.sources[0].declaration.pollIntervalMs, 60_000)
  delete files['app.json']
  // The same app, checked every second and without the minute for undoing.
  manifest.sources[0].declaration.pollIntervalMs = 1_000
  manifest.actions.find((action: { id: string }) => action.id === 'set_stop_loss').defaultAutonomy = 'silent_auto'
  const agent = resolve(import.meta.dirname, 'app-coding-agent.mjs')
  const core = await defaultInstall(t, state => {
    writeFileSync(join(state, 'config.json'), JSON.stringify({ runtime: { acpAgents: [{ name: 'coder', command: process.execPath, args: [agent] }] } }))
  })
  const { body: { specs } } = await core.get('/api/harness/specs')
  const chief = specs.find((spec: { role: string }) => spec.role === 'chief')
  await core.patch('/api/harness/specs/' + encodeURIComponent(chief.specId), { runtime_id: 'acp:coder', model: '' })
  await installApp(t, core, 'stock-desk', { ...manifest, provenance: 'owner_authored' }, files)
  const line = { actionId: 'set_stop_loss', args: { symbol: 'AAPL', stopPrice: 100 } }
  assert.equal((await core.post('/api/apps/v2/stock-desk/actions/invoke', line)).body.outcome, 'executed')
  await core.post('/api/apps/v2/stock-desk/actions/invoke', line)

  await core.post('/api/apps/v2/stock-desk/lifecycle', { action: 'disable' })
  const db = new DatabaseSync(join(core.state, 'super-agent.sqlite'))
  t.after(() => db.close())
  const stored = (key: string) => JSON.parse(String(db.prepare('SELECT value_json FROM app_kv_storage WHERE app_id=? AND key=?').get('stock-desk', key)?.value_json ?? 'null'))
  assert.equal(stored('alerts').length, 1, 'the same line saved twice is one line')
  db.prepare("UPDATE app_kv_storage SET value_json=? WHERE app_id='stock-desk' AND key='last_prices'").run(JSON.stringify({ AAPL: 90 }))
  const before = Date.now()
  await core.post('/api/apps/v2/stock-desk/lifecycle', { action: 'enable' })

  await until(() => stored('alerts')[0].triggered, 'the line to be crossed without opening the app')
  // The app notes the time of its check after it has marked the line.
  await until(() => stored('stop_loss_watch').checkedAt >= before, 'the check to be noted')
  await until(() => db.prepare("SELECT 1 FROM decision_logs WHERE source_id='app:stock-desk' AND kind='wake' AND note='reason=app_alert'").get(), 'the chief to be woken')
  await until(() => db.prepare("SELECT 1 FROM app_notices WHERE app_id='stock-desk' AND body LIKE '%跌破止损线%'").get(), 'the owner to be told')
})
