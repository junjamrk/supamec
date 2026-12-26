import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { it } from 'node:test'
import { defaultInstall } from './default-install.ts'

// Webhooks set in the owner's config file. source-proposal.test.ts covers those of a connected source.
it('a webhook is accepted only when signed with the shared secret in the last few minutes, and only once', async t => {
  const core = await defaultInstall(t, state => {
    writeFileSync(join(state, 'config.json'), JSON.stringify({ webhooks: { shop: { secret: 'the-shared-secret' } } }), { mode: 0o600 })
  })
  const now = Math.floor(Date.now() / 1000)
  const sign = (body: string, at = now, secret = 'the-shared-secret') =>
    `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${body}`).digest('hex')}`
  const deliver = async (body: string, signature?: string, id?: string) => (await fetch(core.url + '/api/webhooks/shop', {
    method: 'POST', body, headers: { 'content-type': 'application/json', ...(signature && { 'x-webhook-signature': signature }), ...(id && { 'x-webhook-id': id }) },
  })).status
  const order = JSON.stringify({ text: 'Order 1 paid' })
  assert.equal(await deliver(order), 401, 'unsigned')
  assert.equal(await deliver(order, sign(order, now, 'a-guess')), 401)
  assert.equal(await deliver(JSON.stringify({ text: 'Order 2 paid' }), sign(order)), 401, 'the signature of another delivery')
  assert.equal(await deliver(order, sign(order, now - 3600)), 401, 'an hour old')
  assert.equal(await deliver(order, sign(order)), 200)
  assert.equal(await deliver(order, sign(order)), 409, 'sent again')
  assert.equal(await deliver(order, sign(order), 'another-id'), 409, 'the id is not signed, so a new one proves nothing')
  assert.equal(await deliver(order, sign(order, now + 1)), 200, 'the same order sent and signed anew')
})
