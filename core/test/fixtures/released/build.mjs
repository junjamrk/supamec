// Makes the database a release leaves behind, for upgrades.test.ts:
//   node core/test/fixtures/released/build.mjs <commit> <name>
// The release's own Core starts on an empty home, and its own storage code writes the invented rows below.
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { gzipSync } from 'node:zlib'

const [commit, name] = process.argv.slice(2)
const root = mkdtempSync('/tmp/released-'), code = join(root, 'code'), home = join(root, 'home'), file = join(home, '.mec/super-agent.sqlite')
for (const dir of [code, join(home, '.mec')]) mkdirSync(dir, { recursive: true, mode: 0o700 })
const repository = join(import.meta.dirname, '../../../..')
execFileSync('tar', ['-x', '-C', code], { input: execFileSync('git', ['-C', repository, 'archive', commit], { maxBuffer: 2 ** 30 }) })
symlinkSync(join(repository, 'node_modules'), join(code, 'node_modules'))

/** Starts the release's Core, lets `use` drive it over its API, and stops it. */
async function run(use = async () => {}) {
  const core = spawn(process.execPath, ['core/main.ts', '--port', '0'], { cwd: code, stdio: ['ignore', 'pipe', 'inherit'],
    env: { HOME: home, TMPDIR: root, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', MEC_NETWORK_DISABLED: '1' } })
  const exited = new Promise(done => core.once('exit', done))
  let url
  for await (const chunk of core.stdout) if ((url = /http:\/\/127\.0\.0\.1:\d+/.exec(String(chunk))?.[0])) break
  try { await use(url) } finally { core.kill(); await exited }
}
await run()

const { Store } = await import(join(code, 'core/storage/store.ts'))
let store = new Store(file), db = store.rawDb
const at = Date.parse('2026-12-10T02:00:00.000Z'), iso = new Date(at).toISOString(), day = 86_400_000
const has = table => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
const ref = (kind, id) => `ref:slack/acme/${kind}/${id}`
const me = ref('participant', 'owner'), ada = ref('participant', 'ada'), room = ref('conversation', 'ada')

store.directory(room, { ref: room, kind: 'dm', title: 'Ada', members: [me, ada] }, iso)
store.participant({ ref: ada, displayName: 'Ada', kind: 'human' }, iso)
for (const [id, author, text] of [['m1', ada, 'Can you send the contract?'], ['m2', me, 'Tomorrow morning.']]) {
  store.ingest('slack', { id: ref('message', id), stream: room, kind: 'message.created', author, authorKind: 'human', isSelf: author === me, conversationKind: 'dm',
    occurredAt: iso, content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] } }, room, true, iso, me)
}
db.prepare("INSERT INTO kb_people_v2(person_id, owner, display_name, vip_weight, page_slug, updated_at) VALUES ('ada', 'owner', 'Ada', 2, 'people/ada', ?)").run(iso)
db.prepare("INSERT INTO kb_person_identities VALUES ('owner', ?, 'slack', ?, 'ada', 'ada', 'owner_confirmed', NULL)").run(me, ada)
const paged = has('session_state')
store.close()
// The two latest releases have a page per conversation, where the owner sets this.
if (paged) await run(async url => {
  const call = async (path, init) => {
    const response = await fetch(url + path, { ...init, headers: { authorization: 'Bearer ' + readFileSync(join(home, '.mec/api-token'), 'utf8').trim(), 'content-type': 'application/json' } })
    if (!response.ok) throw new Error(path + ' ' + await response.text())
    return response.json()
  }
  const { id } = (await call('/api/sessions')).sessions.find(row => row.title === 'Ada')
  await call('/api/sessions/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ level: 'observe', muted: true, pinned: true }) })
})
store = new Store(file)
db = store.rawDb

for (const [id, title, state, extra] of [
  ['contract', 'Send the contract to Ada', 'pending_me', { dueAt: at + 30 * day }],
  ['invoice', 'Ada sends the invoice', 'waiting_other', { direction: 'waiting_on' }],
  ['visa', 'Renew the visa', 'snoozed', { snoozeUntil: at + 60 * day }],
  ['slides', 'Finish the slides', 'done', {}],
]) store.openLoops.upsertLoop({ owner: 'owner', loopId: id, stream: room, dedupeKey: 'note:' + id, kind: 'task', direction: 'i_owe', title, state, nowMs: at, ...extra })
const { ClaimsStore } = await import(join(code, 'core/knowledge/claims-store.ts'))
for (const [subjectId, value, brain, sensitivity] of [['ada', 'Ada leads procurement', 'work', 'normal'], ['salary', 'The salary is 100', 'private', 'l4']]) {
  new ClaimsStore(db).reconcileClaim({ owner: 'owner', brain, subjectId, predicate: 'decision', qualifier: 'note', value, trustTag: 'owner_verified', sensitivity,
    occurredAt: iso, recordedAt: iso, sourceRef: 'note:' + subjectId })
}
store.outbound.saveDraftIntent({ owner: 'owner', idempotencyKey: 'draft-1', project: 'P', draftRevision: 1, sourceRef: 'note:1', target: room, targetKind: 'dm',
  op: { kind: 'send', text: 'Here is the contract.' }, knowledgeRevisions: [], audience: [ada], grantVersion: 'g', provenance: [], redLines: [], audienceWarnings: [] }, at)

const spec = store.harness.getAgentSpec(db.prepare('SELECT spec_id FROM agent_specs LIMIT 1').get().spec_id)
store.harness.upsertAgentSpec({ ...spec, specId: 'my-writer', name: 'My writer', systemPrompt: 'Write short.' })
db.prepare(`INSERT INTO routines(routine_id, owner, agent_spec_id, kind, title, schedule_expr, state, created_at, updated_at)
  VALUES ('my-routine', 'owner', 'my-writer', 'cron', 'Friday summary', '0 17 * * 5', 'paused', ?, ?)`).run(at, at)
db.prepare("INSERT INTO quick_mutes VALUES ('mute-1', 'owner', 'stream', ?, 'Noisy room', 1, ?, NULL)").run(ref('conversation', 'noise'), at)
// Nothing goes to Ada unless the owner writes it. The oldest release had other words for that.
if (has('outbound_send_modes')) {
  const { SendModeStore } = await import(join(code, 'core/outbound/send-mode.ts'))
  new SendModeStore(db).setPolicy({ owner: 'owner', contactRef: ada, category: 'general', sendMode: 'strict', at })
} else db.prepare("INSERT INTO policy_dials VALUES ('owner', ?, 'autonomyLevel', '\"observe\"', 1, ?)").run('contact:' + ada, at)
// A duty read from another system, which the owner put off.
const scope = { owner: 'owner', project: 'P' }, entity = 'ref:approvals/acme/entity/7', receipt = { contract: 'v1', grant: 'grant', fields: {} }
const ticket = store.responsibilities.ticket(scope, 'approvals', entity)
const read = store.recordPrivateRead(scope, { status: 'ok', entityKey: entity, entityType: 'approval', fields: {}, observedAt: iso,
  source: { capability: 'approvals', command: 'get', args: [] }, freshness: { maxAgeSec: 60, swrSec: 0, sieSec: 0 } }, iso, receipt)
store.responsibilities.record(scope, read, receipt, { policy: 'p', phase: 'pending_me', revision: 1, category: 'approval', conclusion: 'Approve the budget' }, ticket)
const { Snoozes } = await import(join(code, 'core/storage/snoozes.ts'))
const [{ data: duty }] = store.responsibilities.candidates('owner', iso), snoozes = new Snoozes(db)
snoozes.apply('owner', duty, { action: 'snooze', requestId: 'put-off', baseVersion: snoozes.project(duty, at).actionVersion, until: { time: new Date(at + 60 * day).toISOString() } }, at)
if (has('reading_items')) {
  // A promise Ada made, read by the agent.
  db.prepare(`INSERT INTO reading_items(owner, source, member, stream, session, scope, version, event, revision, occurred, received, direct, lane, rubric)
    VALUES ('owner', 'slack', ?, ?, ?, 'lane', 'g', ?, '', ?, ?, 1, 'live', 'conversation-1')`).run(me, room, room, ref('message', 'm1'), iso, at)
  db.prepare("INSERT INTO chat_signals(scope, version, item, anchor, root, data) VALUES ('lane', 'g', 'report', ?, ?, ?)").run(ref('message', 'm1'), ref('message', 'm1'),
    JSON.stringify({ root: ref('message', 'm1'), proofs: [], signal: { id: 's1', item: 'report', kind: 'commitment', summary: 'Ada sends the report', quote: 'report', anchor: ref('message', 'm1'), peer: ada, at: iso } }))
}
store.close()

const packed = new DatabaseSync(file)
packed.exec('PRAGMA journal_mode=DELETE; PRAGMA page_size=1024; VACUUM')
packed.close()
writeFileSync(join(import.meta.dirname, name + '.sqlite.gz'), gzipSync(readFileSync(file), { level: 9 }))
rmSync(root, { recursive: true, force: true })
