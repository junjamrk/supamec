import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import type { DatabaseSync } from 'node:sqlite'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { agentConversation } from './agent-conversation-fixture.ts'
import { readingSource } from './reading-source-fixture.ts'
import { sourceEngine } from './source-engine-fixture.ts'

/** Every table that still holds the word, whatever the table is for. */
function traces(db: DatabaseSync, word: string) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => String(row.name))
  return tables.filter(table => {
    const columns = db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(row => `instr(CAST("${String(row.name)}" AS TEXT), $word)`)
    return db.prepare(`SELECT 1 FROM "${table}" WHERE ${columns.join(' OR ')} LIMIT 1`).get({ $word: word })
  })
}

const word = '青瓷计划'

/** One question arrives, is read and gets a draft. Then the owner disconnects the source it came from. */
async function disconnected(t: TestContext) {
  const { api, conversation, eventually, reading, store } = await agentConversation(t, { reply: '在共享目录里。' })
  const event = conversation.say('peer', word + '的发布清单放哪儿了？')
  await eventually(() => !!reading(event)?.deep_at, 'the draft')
  const pages = async () => {
    const { sessions } = await api('/api/sessions') as { sessions: { id: string; kind: string }[] }
    const shown = { sessions, opened: await Promise.all(sessions.filter(row => row.kind === 'person').map(row => api('/api/sessions/' + encodeURIComponent(row.id)))),
      canvas: await api('/api/canvas') }
    return JSON.stringify(shown).includes(word)
  }
  assert.equal(await pages(), true)
  assert.ok(traces(store.rawDb, word).includes('events'))
  await api(`/api/sources/${conversation.adapter.id}/disconnect`, { body: {} })
  return { api, pages, left: () => traces(store.rawDb, word) }
}

it('after the owner disconnects a source, no page shows what it delivered', async t => {
  const { pages, left } = await disconnected(t)
  assert.equal(await pages(), false)
  const kept = left()
  assert.deepEqual(['events', 'events_fts', 'chat_signals', 'matters', 'matter_fts', 'situations', 'situation_episodes', 'reading_findings'].filter(table => kept.includes(table)), [])
})

it('after the owner disconnects a source, its messages are gone from the database', async t => {
  const { api, left } = await disconnected(t)
  assert.ok(!JSON.stringify(await api('/api/observe')).includes(word), '/api/observe still holds a message')
  assert.deepEqual(left(), [], 'the database still holds a message')
})

it('after the owner removes a declared source, its items, to-dos and reminders are gone from the database', async t => {
  const minute = 60_000, dir = mkdtempSync(join(tmpdir(), 'mec-feed-')), filePath = join(dir, 'feed.jsonl')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const engine = await sourceEngine(t, readingSource('早', 'dm').adapter, { judge: () => ({ needs_owner: true }) })
  const { db, owner, call, settle, clock } = engine
  await engine.presence({ locked: true })
  db.prepare("INSERT INTO reading_watches(owner, term) VALUES (?, '护照')").run(owner)
  writeFileSync(filePath, '')
  assert.equal((await call('POST', '/api/sources/declarative', {
    declaration: {
      id: 'generic.parcels', platform: 'parcels', name: 'Parcels', version: '1.0.0', origin: 'generic', transport: 'local_file',
      configFields: [{ key: 'filePath', label: 'File', kind: 'file_path', required: true, secret: false }],
      itemSchema: { idField: 'id', statusField: 'status', refField: 'ref', titleField: 'title', occurredAtField: 'occurredAt' },
      risk: { level: 'low', readOnly: true, allowedDomains: [], identityMode: 'owner', note: 'Local file' },
    },
    config: { filePath },
  })).status, 200)
  await settle(minute)
  writeFileSync(filePath, JSON.stringify({ id: 'p1', status: 'new', ref: 'parcel:p1', title: word + '的护照待签收', occurredAt: clock.now().toISOString() }) + '\n')
  assert.equal((await call('POST', '/api/sources/generic.parcels/poll', {})).status, 200)
  await settle(minute)
  const { id, title } = db.prepare('SELECT matter_id AS id, title FROM matters').get() as { id: string; title: string }
  const now = clock.now().getTime()
  new UnifiedMatterLedger(db).upsertMatter({ owner, matterId: id, title, dueAtMs: now + 20 * minute, nowMs: now })
  await settle(30 * minute)
  for (const table of ['inbox_entries', 'source_items', 'matters']) assert.ok(traces(db, word).includes(table), table)
  for (const table of ['timers', 'inbox_entries', 'outbox_schedule_queue']) assert.ok(traces(db, id).includes(table), table)

  assert.equal((await call('DELETE', '/api/sources/generic.parcels')).status, 200, 'an approved source cannot be removed')
  await settle(10 * minute)
  assert.deepEqual(traces(db, word), [])
  // What Core decided and when stays, by id only. The search index keeps the id until it merges its pages.
  assert.deepEqual(traces(db, id).filter(table => table !== 'decision_logs' && table !== 'matter_fts_data'), [])
  assert.equal((await call('POST', '/api/sources/generic.parcels/poll', {})).status, 404)
})
