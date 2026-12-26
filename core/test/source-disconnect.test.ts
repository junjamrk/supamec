import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import type { DatabaseSync } from 'node:sqlite'
import { agentConversation } from './agent-conversation-fixture.ts'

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

// The eraser misses the inbox entry, the record of what the reader decided (also served by /api/observe) and the waiting draft.
it('after the owner disconnects a source, its messages are gone from the database', { expectFailure: /still holds/ }, async t => {
  const { api, left } = await disconnected(t)
  assert.ok(!JSON.stringify(await api('/api/observe')).includes(word), '/api/observe still holds a message')
  assert.deepEqual(left(), [], 'the database still holds a message')
})
