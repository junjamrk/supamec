import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { it, type TestContext } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { migrateLegacyStateDir } from '../storage/legacy-state-migration.ts'
import { resolveMecPaths } from '../storage/paths.ts'
import { agentConversation } from './agent-conversation-fixture.ts'
import { defaultInstall } from './default-install.ts'

const released = join(import.meta.dirname, 'fixtures/released')

// One database per schema that was published, written by that release itself. See build.mjs beside them for the invented rows.
for (const file of readdirSync(released).filter(name => name.endsWith('.gz')).sort()) {
  const [date] = file.split('.') as [string]
  it(`an owner upgrading from the release of ${date} keeps everything`, async t => {
    const before = gunzipSync(readFileSync(join(released, file)))
    const core = await defaultInstall(t, state => writeFileSync(join(state, 'super-agent.sqlite'), before))
    const get = async (path: string) => {
      const { status, body } = await core.get(path)
      assert.equal(status, 200, path + ' ' + JSON.stringify(body))
      return body
    }

    const sessions = (await get('/api/sessions')).sessions as { id: string; title: string; level: string | null; muted: boolean; pinned: boolean }[]
    const ada = sessions.find(row => row.title === 'Ada')!
    const { messages } = await get('/api/sessions/' + encodeURIComponent(ada.id)) as { messages: { text: string }[] }
    assert.deepEqual(messages.map(row => row.text), ['Can you send the contract?', 'Tomorrow morning.'])
    // Before 2026-12-21 there was nothing to choose for a conversation.
    if (date >= '2026-12-21') assert.deepEqual([ada.level, ada.muted, ada.pinned], ['observe', true, true])

    const cards = (await get('/api/canvas')).cards as { id: string; state: string; dueAt?: string }[]
    const state = (id: string) => cards.find(card => card.id === id)?.state
    assert.deepEqual(['contract', 'invoice', 'visa', 'slides'].map(state), ['pending_me', 'waiting_other', 'snoozed', 'done'])
    assert.equal(cards.find(card => card.id === 'contract')?.dueAt, '2027-01-09T02:00:00.000Z')

    const facts = (await get('/api/memory/inspect')).claims as { subjectId: string; value: string; brain: string; sensitivity: string }[]
    assert.deepEqual(facts.map(fact => [fact.subjectId, fact.value, fact.brain, fact.sensitivity]).sort(),
      [['ada', 'Ada leads procurement', 'work', 'normal'], ['salary', 'The salary is 100', 'private', 'l4']])
    const writer = (await get('/api/harness/specs')).specs.find((spec: { specId: string }) => spec.specId === 'my-writer')
    assert.deepEqual([writer?.name, writer?.systemPrompt], ['My writer', 'Write short.'])
    const routine = (await get('/api/routines')).items.find((row: { routineId: string }) => row.routineId === 'my-routine')
    assert.deepEqual([routine?.title, routine?.scheduleExpr, routine?.state], ['Friday summary', '0 17 * * 5', 'paused'])
    const { dials } = await get('/api/policy/dials') as { dials: { scopeKey: string; field: string; value: unknown }[] }
    assert.deepEqual(dials.filter(dial => dial.field === 'autonomyLevel').map(dial => [dial.scopeKey, dial.value]), [['contact:ref:slack/acme/participant/ada', 'observe']])

    // What no page shows on a fresh start without the source connected.
    const db = new DatabaseSync(join(core.state, 'super-agent.sqlite'), { readOnly: true })
    t.after(() => db.close())
    const row = (sql: string) => ({ ...db.prepare(sql).get() })
    assert.deepEqual(row("SELECT status, snoozed_until_ms FROM matters WHERE title='Approve the budget'"), { status: 'snoozed', snoozed_until_ms: Date.parse('2027-02-08T02:00:00.000Z') })
    if (date >= '2026-12-21') assert.deepEqual(row("SELECT status FROM matters WHERE title='Ada sends the report'"), { status: 'waiting_other' })
    assert.deepEqual(row("SELECT state, json_extract(data, '$.op.text') AS text FROM personal_outbound_intents"), { state: 'draft', text: 'Here is the contract.' })
    assert.deepEqual(row(`SELECT p.display_name, i.verified_source FROM kb_people_v2 p JOIN kb_person_identities i USING(person_id)`), { display_name: 'Ada', verified_source: 'owner_confirmed' })
    assert.deepEqual(row('SELECT label, active FROM quick_mutes'), { label: 'Noisy room', active: 1 })
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])

    // The database as it was, to go back to.
    const backup = new DatabaseSync(join(core.state, readdirSync(core.state).find(name => name.includes('.bak-'))!), { readOnly: true })
    t.after(() => backup.close())
    assert.equal(backup.prepare('SELECT count(*) AS n FROM events').get()?.n, 2)
    assert.equal(backup.prepare("SELECT 1 FROM sqlite_schema WHERE name='matters'").get(), undefined)
  })
}

it('a conversation silenced with a quick mute of an earlier release shows as muted, and unmuting it works', async t => {
  const { conversation, session, api, calls, eventually, clock, store, owner } = await agentConversation(t)
  for (const [kind, target] of [['stream', conversation.room], ['sender', conversation.peer]] as const) {
    store.rawDb.prepare('INSERT INTO quick_mutes VALUES (?, ?, ?, ?, ?, 1, ?, NULL)').run(kind, owner, kind, target, 'Noisy', clock.now().getTime())
    const wasRead = (text: string) => calls().some(call => JSON.stringify(call).includes(text))
    conversation.say('peer', `Before, by ${kind}?`)
    await clock.advanceBy(60_000)
    const { session: { id, muted } } = await session()
    assert.equal(muted, true, kind)
    assert.equal((await api('/api/sessions/' + encodeURIComponent(id), { method: 'PATCH', body: { muted: false } })).session.muted, false)
    conversation.say('peer', `After, by ${kind}?`)
    await eventually(() => wasRead(`After, by ${kind}?`), 'the message after unmuting to be read')
  }
})

function legacyHome(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'legacy-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

it('the state folder of the product\'s earlier name moves over without replacing anything newer', t => {
  const home = legacyHome(t), old = join(home, '.aiu-spy/v2'), paths = resolveMecPaths({ homeDir: home, env: {} })
  for (const dir of ['agents', 'files']) mkdirSync(join(old, dir), { recursive: true })
  mkdirSync(paths.filesDir, { recursive: true })
  writeFileSync(join(old, 'agents/reviewer.md'), '# Reviewer\n')
  writeFileSync(join(old, 'vault.enc.json'), '{"cipher":"x"}\n')
  writeFileSync(join(old, 'files/note.txt'), 'old\n')
  writeFileSync(join(paths.filesDir, 'note.txt'), 'newer\n')
  // Still open, as after a crash, so its last row is only in the write-ahead log.
  const db = new DatabaseSync(join(old, 'super-agent.sqlite'))
  t.after(() => db.close())
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE kept(v TEXT); INSERT INTO kept VALUES('last row')")

  assert.equal(migrateLegacyStateDir(paths, home).migrated, true)
  assert.equal(readFileSync(join(paths.agentsDir, 'reviewer.md'), 'utf8'), '# Reviewer\n')
  assert.equal(readFileSync(paths.vaultEncPath, 'utf8'), '{"cipher":"x"}\n')
  assert.equal(readFileSync(join(paths.filesDir, 'note.txt'), 'utf8'), 'newer\n')
  const moved = new DatabaseSync(paths.dbPath, { readOnly: true })
  t.after(() => moved.close())
  assert.equal(moved.prepare('SELECT v FROM kept').get()?.v, 'last row')
  assert.ok(existsSync(join(old, 'super-agent.sqlite')), 'the old folder stays')
  assert.equal(migrateLegacyStateDir(paths, home).migrated, false)
})
