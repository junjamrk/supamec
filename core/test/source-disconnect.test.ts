import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { publishResult } from '../proactivity/automation-results.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { agentConversation } from './agent-conversation-fixture.ts'
import { defaultInstall, installApp, until } from './default-install.ts'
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
  return { pages, left: () => traces(store.rawDb, word) }
}

it('disconnect clears source messages from the conversation list, person page and canvas', async t => {
  const { pages, left } = await disconnected(t)
  assert.equal(await pages(), false)
  const kept = left()
  assert.deepEqual(['events', 'events_fts', 'chat_signals', 'matters', 'matter_fts', 'situations', 'situation_episodes', 'reading_findings'].filter(table => kept.includes(table)), [])
})

it('disconnect leaves no text in the database when nobody saved a copy', async t => {
  const { left } = await disconnected(t)
  assert.deepEqual(left(), [], 'the database still holds a message')
})

it('disconnect removes the original but keeps quotes in a separate agent chat, published result and saved page', async t => {
  const { api, conversation, eventually, reading, store, owner, harness, daemon, clock } = await agentConversation(t)
  const text = word + '的发布清单放哪儿了？'
  const event = conversation.say('peer', text)
  await eventually(() => !!reading(event)?.deep_at, 'the original to be read')
  const { rootSession } = harness.startRun({ owner, title: 'Planning',
    rootSession: { kind: 'chief', runtimeId: 'acp:claude-code', role: 'chief' } })
  const sessionId = rootSession!.sessionId
  store.harness.appendTranscriptMessage(sessionId, { role: 'user', content: 'Discuss: ' + text })
  publishResult(store.rawDb, { owner, routineId: 'report', occurrenceKey: 'once' }, {
    sessionId, agentSpecId: 'chief', title: 'Report', session: true, briefing: false, kind: 'result', lines: [],
  }, 'Quoted: ' + text, clock.now().getTime())
  const brain = daemon.dualBrain()!
  await brain.writePage({ brain: 'work', slug: 'projects/list', title: 'List',
    compiledTruth: 'Saved: ' + text, trustTag: 'owner_verified', sourceRef: event })

  await api(`/api/sources/${conversation.adapter.id}/disconnect`, { body: {} })
  assert.equal(reading(event), undefined)
  assert.equal(store.harness.loadTranscript(sessionId).at(-1)?.content, 'Discuss: ' + text)
  const { items } = await api('/api/routines/results')
  assert.equal(items.find((item: { routineId: string }) => item.routineId === 'report')?.text, 'Quoted: ' + text)
  assert.equal(brain.readPage('work', 'projects/list', 'owner')?.compiledTruth.trim(), 'Saved: ' + text)
  assert.deepEqual(traces(store.rawDb, word).sort(), ['automation_results', 'durable_transcript'])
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

it('what an app fetched goes when the owner uninstalls it, and stays when they keep its data', async t => {
  const core = await defaultInstall(t)
  const db = new DatabaseSync(join(core.state, 'super-agent.sqlite'))
  t.after(() => db.close())
  const install = (id: string, says: string) => installApp(t, core, id, {
    workerEntryPath: 'worker/index.mjs', permissions: { notifications: true }, alerts: [{ eventName: 'news', title: 'News', description: 'Something new.' }],
    sources: [{ id: 'news', declaration: {
      id: 'news', platform: 'news', name: 'News', version: '1.0.0', origin: 'app', transport: 'http_poll', configFields: [], pollIntervalMs: 1_000,
      itemSchema: { idField: 'id', statusField: 'status', refField: 'ref', titleField: 'title', occurredAtField: 'at' },
      risk: { level: 'low', readOnly: true, allowedDomains: [], identityMode: 'anonymous', note: 'Made up here' },
    } }],
  }, { 'worker/index.mjs': `export async function onPoll(id, sdk) { sdk.emitChange({ eventName: 'news', summary: '${says}', ref: '${id}:n2', externalId: 'n2' }); return { items: [{ id: 'n1', status: 'new', ref: '${id}:n1', title: '${says}', at: '2026-12-26T00:00:00Z' }] } }` })
  const uninstall = async (id: string, keepData: boolean) =>
    assert.equal((await core.post(`/api/apps/v2/${id}/lifecycle`, { action: 'uninstall', keepData })).status, 200)
  const kept = '白瓷计划', delivered = ['inbox_entries', 'situation_episodes', 'situations', 'artifacts_index', 'app_notices', 'outbox_schedule_queue']
  await install('fetcher', word)
  await install('keeper', kept)
  for (const says of [word, kept]) await until(() => delivered.every(table => traces(db, says).includes(table)), 'the item to become a clue')

  await uninstall('keeper', true)
  await uninstall('fetcher', false)
  assert.deepEqual(traces(db, word), [], 'the uninstalled app left what it fetched')
  assert.deepEqual(delivered.filter(table => !traces(db, kept).includes(table)), [])
})
