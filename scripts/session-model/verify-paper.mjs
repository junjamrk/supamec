import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { withDemo } from './demo-driver.mjs'

await withDemo(['--paper', '--verify-sources'], async ({ api, command, stateDir, rows }) => {
  const id = 'paper-desk'
  const installed = async () => (await api('sessions')).sessions.find(s => s.packId === id)
  const apps = async () => (await api('apps')).items.find(a => a.id === id)
  const item = await apps()
  assert(item?.publisher && !item.installed, 'Expected an external signed package, still uninstalled')
  assert(item.permissions.includes('action:limit-order:order:simulation:ask'))
  const candidate = JSON.parse(readFileSync(join(stateDir, 'apps/catalog', id + '.json')))
  assert.equal(candidate.trust, 'sandboxed-ui')
  assert.equal(candidate.actions.length, 1)
  const change = (name, digest = item.digest, code = 200) => api('apps/' + id + '/' + name, 'POST', { digest }, code)
  await change('install', '0'.repeat(64), 409)
  assert.equal(await installed(), undefined)
  await change('install')
  const session = await installed()
  const path = 'sessions/' + encodeURIComponent(session.id)
  const { html, digest, resource } = await api(path + '/surface')
  assert.equal(digest, item.digest)
  assert.equal(html, candidate.ui.html)
  assert.equal(resource, 'ui://paper-desk/index.html')
  console.log('PASS signed external release, digest grant and isolated session surface.', digest)

  const input = { symbol: 'COVE', side: 'buy', quantity: 12, limitPrice: 84.25 }
  const action = { digest, requestId: 'ticket-a', action: 'limit-order', input }
  const propose = (patch = {}, code) => api(path + '/actions', 'POST', { ...action, ...patch }, code)
  const decide = (draft, decision, acknowledgedRedLines = false, code) =>
    api(path + '/actions/' + encodeURIComponent(draft.id) + '/decision', 'POST', { decision, acknowledgedRedLines }, code)
  const read = async () => (await api(path + '/actions')).items
  const level = value => api(path, 'PATCH', { level: value })
  const ledger = () => rows(`SELECT state, approved_at, submitted_at, rejected_explicit, target,
    idempotency_key AS id, action_intent_json AS intent FROM personal_outbound_intents
    WHERE source_ref LIKE 'scenario:%' ORDER BY rowid`)
  for (const invalid of [{ symbol: 'bad' }, { quantity: 1.5 }, { limitPrice: 0 }, { quantity: 0 },
    { channel: 'production' }, { side: 'bid' }]) await propose({ input: { ...input, ...invalid } }, 400)
  await propose({ action: 'send' }, 403)
  await propose({ digest: '0'.repeat(64) }, 409)
  await propose({ approved: true }, 400)
  await level('observe')
  await propose({}, 403)
  assert.equal(ledger().length, 0)
  await level('silent_auto')
  const [first, repeated] = await Promise.all([propose(), propose()])
  assert.equal(first.status, 'pending')
  assert.deepEqual(first, repeated)
  assert(first.redLines.length)
  await propose({ input: { ...input, quantity: 11 } }, 409)
  await decide(first, 'approve', false, 409)
  await level('observe')
  await decide(first, 'approve', true, 403)
  assert.equal(ledger().length, 1)
  assert(!ledger()[0].approved_at && !ledger()[0].submitted_at)
  assert.equal((await decide(first, 'reject')).status, 'rejected')
  await level('ask')
  assert.equal((await decide(first, 'approve', true)).status, 'rejected')
  assert.equal(ledger()[0].rejected_explicit, 1)
  console.log('PASS malformed input, passive mode, no silent approval, red lines, replay conflicts and explicit rejection.')

  const second = await propose({ requestId: 'ticket-b', input: { ...input, side: 'sell' } })
  await command('restart')
  assert.equal((await installed()).id, session.id)
  assert.deepEqual((await read()).find(s => s.id === second.id), second)
  const result = await decide(second, 'approve', true)
  assert.equal(result.status, 'approved')
  assert.match(result.receipt, /^ref:simulation\//u)
  assert.deepEqual(await decide(second, 'approve', true), result)
  assert.deepEqual((await read()).find(s => s.id === second.id), result)
  const log = ledger()
  assert.equal(log.length, 2)
  const confirmed = log.filter(e => e.state === 'confirmed')
  assert.equal(confirmed.length, 1)
  const [entry] = confirmed
  assert.equal(entry.id, second.id)
  assert(entry.approved_at && entry.submitted_at)
  assert.match(entry.target, /^ref:simulation\//u)
  assert.deepEqual(JSON.parse(entry.intent).payload.input, second.input)
  await command('receipts')
  assert(!JSON.stringify(JSON.parse(readFileSync(join(stateDir, 'receipts.json')))).includes('COVE'))
  console.log('PASS durable review after restart, explicit approval, one simulation receipt and independent SQL readback.')

  const stale = await propose({ requestId: 'ticket-c' })
  await change('disable')
  assert.equal(await installed(), undefined)
  await decide(stale, 'approve', true, 404)
  assert.equal(ledger().filter(e => e.submitted_at).length, 1)
  console.log('PASS disabled package removed the session and could not approve a stale order.')
})
