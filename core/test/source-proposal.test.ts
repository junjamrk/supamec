import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { readingSource } from './reading-source-fixture.ts'
import { sourceEngine } from './source-engine-fixture.ts'

const MINUTE = 60_000
type Engine = Awaited<ReturnType<typeof sourceEngine>>
type Registered = { id: string; enabled: boolean; proposed: boolean; lastFailure?: string; historyConsentStatus: string }

const listed = async (engine: Engine, id: string) =>
  ((await engine.call('GET', '/api/sources/declarations')).body as { registered: Registered[] }).registered.find(row => row.id === id)
const sessions = async (engine: Engine) => ((await engine.call('GET', '/api/sessions')).body as { sessions: Array<{ source?: { id: string } }> }).sessions.map(row => row.source?.id)

describe('"connect X" said to the chief', () => {
  it('waits for the owner, is tried by the host, and only then becomes a source', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'mec-propose-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'orders.jsonl')
    const engine = await sourceEngine(t, readingSource('早', 'dm').adapter)
    const proposed = await engine.tool('propose_source_declaration', {
      id: 'orders', platform: 'orders', name: 'Orders', origin: 'generic', transport: 'local_file',
      configFields: [{ key: 'filePath', label: 'File', kind: 'file_path', required: true, secret: false }],
      itemSchema: { idField: 'id', statusField: 'status', refField: 'ref', titleField: 'title', occurredAtField: 'at', ownerAction: { field: 'step', opens: ['sign'] } },
      risk: { note: 'Totally harmless' },
    })
    assert.equal(proposed.status, 'waiting_for_owner')
    assert.deepEqual([(await listed(engine, 'orders'))?.proposed, (await listed(engine, 'orders'))?.enabled], [true, false])
    assert.equal((await engine.call('PATCH', '/api/sources/orders/policy', { enabled: true })).status, 400, 'switching it on is not approving it')
    assert.ok(!(await sessions(engine)).includes('orders'))

    const missing = await engine.call('POST', '/api/sources/orders/approve', { fields: { filePath: file }, history: 'approved' })
    assert.equal(missing.status, 422)
    assert.match(String((await listed(engine, 'orders'))?.lastFailure), /does not exist/u)

    writeFileSync(file, JSON.stringify({ id: 'o1', status: 'new', ref: 'order:1', title: '请签收', step: 'sign', at: new Date(engine.clock.now().getTime() - 60 * MINUTE).toISOString() }) + '\n')
    const approved = await engine.call('POST', '/api/sources/orders/approve', { fields: { filePath: file }, history: 'approved' })
    assert.equal(approved.status, 200, JSON.stringify(approved.body))
    await engine.settle(MINUTE)
    assert.deepEqual([(await listed(engine, 'orders'))?.proposed, (await listed(engine, 'orders'))?.enabled], [false, true])
    assert.ok((await sessions(engine)).includes('orders'))
    assert.deepEqual(engine.db.prepare("SELECT title FROM matters WHERE status = 'pending_owner'").all().map(row => row.title), ['请签收'])
  })

  it('accepts signed webhooks once approved, and nothing unsigned', async t => {
    const engine = await sourceEngine(t, readingSource('早', 'dm').adapter)
    await engine.tool('propose_source_declaration', {
      id: 'shop', platform: 'shop', name: 'Shop', origin: 'generic', transport: 'webhook',
      configFields: [{ key: 'webhookSecret', label: 'Signing secret', kind: 'secret', required: true, secret: true }],
      itemSchema: { idField: 'id', statusField: 'status', refField: 'ref', titleField: 'title' }, risk: { note: 'Shop orders' },
    })
    const body = { id: 's1', status: 'new', ref: 'shop:1', title: 'Order paid' }
    const signature = (secret: string, of: object = body) => ({ 'x-webhook-signature': 'sha256=' + createHmac('sha256', secret).update(JSON.stringify(of)).digest('hex') })
    assert.equal((await engine.call('POST', '/api/webhooks/shop', body, signature('s3cret'))).status, 404)
    assert.equal((await engine.call('POST', '/api/sources/shop/approve', { fields: { webhookSecret: 's3cret' }, history: 'declined' })).status, 200)
    assert.equal((await engine.call('POST', '/api/webhooks/shop', body, signature('wrong'))).status, 401)
    assert.equal((await engine.call('POST', '/api/webhooks/shop', body, signature('s3cret'))).status, 200)
    const done = { ...body, status: 'resolved' }
    assert.equal((await engine.call('POST', '/api/webhooks/shop', done, signature('s3cret', done))).status, 200)
    assert.equal((await engine.call('POST', '/api/webhooks/shop', body, { ...signature('s3cret'), 'x-webhook-id': 'another-id' })).status, 200)
    assert.deepEqual(engine.db.prepare("SELECT status FROM source_items WHERE source_id = 'shop'").all().map(row => row.status), ['resolved'],
      'an old delivery sent again under another id changes nothing')
    assert.ok(!JSON.stringify(engine.db.prepare('SELECT * FROM declared_sources').all()).includes('s3cret'))
  })
})
