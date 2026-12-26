import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { readingSource } from './reading-source-fixture.ts'
import { sourceEngine } from './source-engine-fixture.ts'

const MINUTE = 60_000

async function connected(t: Parameters<typeof sourceEngine>[0], kind: 'dm' | 'group') {
  const source = readingSource('早', kind)
  const engine = await sourceEngine(t, source.adapter)
  await engine.connect('feishu.test', 'declined')
  await engine.settle(MINUTE)
  return { ...source, engine, decisions: () => engine.db.prepare('SELECT kind, note FROM decision_logs').all().map(row => ({ ...row })) }
}

describe('the inbox is where reading starts', () => {
  it('wakes the reader once for a direct message', async t => {
    const { engine, deliver, decisions } = await connected(t, 'dm')
    const id = deliver('om_2', '合同今天能看吗', engine.clock.now())
    await engine.settle(3 * MINUTE)
    assert.deepEqual(engine.asked.map(ask => ask.ids), [[id]])
    assert.deepEqual(decisions(), [{ kind: 'wake', note: 'reason=direct' }])
  })

  it('keeps group chatter without asking a model or claiming it did', async t => {
    const { engine, deliver, decisions } = await connected(t, 'group')
    const ids = Array.from({ length: 20 }, (_, i) => deliver(`om_g${i}`, `中午吃什么 ${i}`, engine.clock.now()))
    await engine.settle(3 * MINUTE)
    assert.deepEqual(engine.asked, [])
    assert.equal(engine.db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n, ids.length)
    assert.deepEqual(new Set(decisions().map(row => `${String(row.kind)} ${String(row.note)}`)), new Set(['silence reason=briefing']))
    assert.equal(decisions().length, ids.length)
  })

  it('reads an item of a declared source only when it mentions something the owner watches, and a yes makes it a to-do', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'mec-feed-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'feed.jsonl')
    const { adapter } = readingSource('早', 'dm')
    const engine = await sourceEngine(t, adapter, { judge: () => ({ needs_owner: true }) })
    engine.db.prepare("INSERT INTO reading_watches(owner, term) VALUES (?, '护照')").run(engine.owner)
    const line = (id: string, title: string) => JSON.stringify({ id, status: 'new', ref: `parcel:${id}`, title, occurredAt: engine.clock.now().toISOString() }) + '\n'
    writeFileSync(file, '')
    const registered = await engine.call('POST', '/api/sources/declarative', {
      declaration: {
        id: 'generic.parcels', platform: 'parcels', name: 'Parcels', version: '1.0.0', origin: 'generic', transport: 'local_file',
        configFields: [{ key: 'filePath', label: 'File', kind: 'file_path', required: true, secret: false }],
        itemSchema: { idField: 'id', statusField: 'status', refField: 'ref', titleField: 'title', occurredAtField: 'occurredAt' },
        risk: { level: 'low', readOnly: true, allowedDomains: [], identityMode: 'owner', note: 'Local file' },
      },
      config: { filePath: file },
    })
    assert.equal(registered.status, 200, JSON.stringify(registered.body))
    await engine.settle(MINUTE)
    writeFileSync(file, line('p1', '周报摘要') + line('p2', '护照快递待签收'))
    assert.equal((await engine.call('POST', '/api/sources/generic.parcels/poll', {})).status, 200)
    await engine.settle(MINUTE)

    assert.equal(engine.judged.length, 1)
    assert.match(engine.judged[0]!, /护照快递待签收/u)
    assert.deepEqual(engine.db.prepare("SELECT title FROM matters WHERE status = 'pending_owner'").all().map(row => row.title), ['护照快递待签收'])
    assert.equal(engine.db.prepare("SELECT COUNT(*) AS n FROM source_items WHERE source_id = 'generic.parcels'").get()?.n, 2)
  })
})
