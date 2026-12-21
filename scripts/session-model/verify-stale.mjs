import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { activeDetail } from '../../clients/supamec-web/public/data/active-detail.js'
import { createDeskApi } from '../../clients/supamec-web/public/data/desk-api.js'
import { until, withDemo } from './demo-driver.mjs'

registerHooks({
  resolve(specifier, context, next) {
    assert.doesNotMatch(specifier, /^(?:@slack\/|@larksuiteoapi\/|telegram(?:\/|$)|@mtcute\/)/)
    return next(specifier, context)
  },
})
const { MessageArchive } = await import('../../core/storage/message-context.ts')
const failures = []
function check(label, ok) {
  console.log(ok ? 'PASS' : 'FAIL', label)
  if (!ok) failures.push(label)
}

async function sameIdRecall(original, account, owner) {
  const { Store } = await import('../../core/storage/store.ts')
  const { SessionEvents } = await import('../../core/api/session-events.ts')
  const { workPack } = await import('../../packs/work/index.ts')
  const { sessionDirectory } = await import('../../core/sessions/providers.ts')
  const { SessionPreferences } = await import('../../core/sessions/state.ts')
  const { PassThrough } = await import('node:stream')
  const store = new Store(':memory:')
  store.context.packRegistry.register(workPack)
  const deps = { store, clock: { now: () => new Date() } }
  const events = new SessionEvents(deps, owner)
  const neighbor = new SessionEvents(deps, 'neighbor')
  try {
    const at = new Date().toISOString()
    const stream = original.stream
    const alias = stream + '-alias'
    store.directory(alias, { ref: stream, title: 'Room', kind: 'group' }, at)
    const ingest = (row, member = account) => store.transaction(() => store.ingest('feishu', row, stream, false, at, member))
    assert(ingest({ ...original, stream: alias }))
    const newer = { ...original, id: original.id + '-newer', occurredAt: at }
    assert(ingest(newer))
    assert(ingest({ ...newer, id: original.id + '-neighbor' }, account.replace(owner, 'neighbor')))
    const session = (await sessionDirectory(deps, owner)).list().find(s => s.kind === 'group')
    const other = (await sessionDirectory(deps, 'neighbor')).list()
    const marker = other.find(s => s.kind === 'brain')
    assert.notEqual(session.id, other.find(s => s.kind === 'group').id)
    const pipe = new PassThrough()
    const quiet = new PassThrough()
    let output = ''
    let unrelated = ''
    pipe.on('data', chunk => { output += chunk })
    quiet.on('data', chunk => { unrelated += chunk })
    events.subscribe(pipe)
    neighbor.subscribe(quiet)
    assert.equal(ingest({ ...original, kind: 'message.recalled' }), false)
    assert.equal(store.archive.event(original.id), null)
    assert.deepEqual((await sessionDirectory(deps, owner)).get(session.id).record, session)
    await until(() => output, 'same-ID withdrawal without change.ingested', 3000)
    const frame = 'event: session.updated\ndata: ' + JSON.stringify({ id: session.id }) + '\n\n'
    assert.equal(output, frame)
    check('same-ID recall during subscribe without publish', true)
    new SessionPreferences(store.rawDb).apply(marker, { muted: true }, Date.now())
    neighbor.invalidate()
    await until(() => unrelated.includes(marker.id), 'second owner marker')
    assert.equal(unrelated, 'event: session.updated\ndata: ' + JSON.stringify({ id: marker.id }) + '\n\n')
    check('other owner on same stream stays quiet', output === frame)

    await neighbor.close()
    const query = store.rawDb.prepare.bind(store.rawDb)
    const batches = []
    let fail = true
    store.rawDb.prepare = sql => {
      if (sql.includes('FROM json_each($requests)') && sql.includes('stream_alias')) {
        const stmt = query(sql)
        const iterate = stmt.iterate.bind(stmt)
        stmt.iterate = bindings => {
          if (bindings.limit > 1) {
            batches.push(JSON.parse(bindings.requests).length)
            if (fail) {
              fail = false
              throw Error('Interrupted content read')
            }
          }
          return iterate(bindings)
        }
        return stmt
      }
      return query(sql)
    }
    query('DELETE FROM message_withdrawals WHERE target=?').run(original.id)
    events.invalidate()
    await until(() => output === frame + frame, 'retry after interrupted snapshot', 3000)
    check('retry after interrupted snapshot', !fail)
    assert.equal(ingest({ ...original, stream: alias, kind: 'message.edited' }), false)
    await until(() => output === frame.repeat(3), 'silent same-ID edit after initial snapshot', 3000)
    check('same-ID alias edit without publish', true)

    batches.length = 0
    output = ''
    const count = 12
    for (let i = 0; i < count; i++) {
      const ref = stream + '-' + i
      store.directory(ref, { ref, title: 'Batch ' + i, kind: 'group' }, at)
      store.transaction(() => store.ingest('feishu', { ...newer, stream: ref, id: newer.id + '-' + i }, ref, false, at, account))
    }
    events.invalidate()
    await until(() => output.match(/event: session.updated/g)?.length === count, 'twelve new rooms')
    assert.deepEqual(batches, [count])
    check('one batch for twelve changed rooms', true)
    const brain = (await sessionDirectory(deps, owner)).list().find(s => s.kind === 'brain')
    new SessionPreferences(store.rawDb).apply(brain, { muted: true }, Date.now())
    events.invalidate()
    await until(() => output.includes(brain.id), 'unrelated catalog change')
    assert.deepEqual(batches, [count])
    check('no transcript read on unrelated catalog change', true)
  } finally {
    await Promise.all([events.close(), neighbor.close()])
    assert.equal(store.rawDb.prepare("SELECT count(*) AS n FROM sqlite_temp_schema WHERE type='trigger'").get().n, 0)
    store.close()
  }
}

await withDemo([], async ({ stateDir, api }) => {
  const db = new DatabaseSync(join(stateDir, 'super-agent.sqlite'), { timeout: 2000 })
  const archive = new MessageArchive(db)
  const request = globalThis.fetch
  let origin
  globalThis.fetch = (path, options) => {
    const url = new URL(path, origin)
    assert.match(url.origin, /^http:\/\/127\.0\.0\.1:\d+$/)
    origin ??= url.origin
    assert.equal(url.origin, origin)
    assert(url.pathname.startsWith('/core/api/'))
    return request(url, { ...options, redirect: 'error' })
  }
  globalThis.document = new EventTarget()
  globalThis.window = new EventTarget()
  globalThis.location = { hash: '' }
  let stop
  try {
    const { sessions } = await api('sessions')
    const room = sessions.find(s => s.kind === 'group')
    const other = sessions.find(s => s.kind === 'person')
    const path = 'sessions/' + encodeURIComponent(room.id)
    const { messages } = await api(path)
    const [old, second, newest] = messages
    assert.equal(messages.length, 3)
    const original = JSON.parse(db.prepare('SELECT data FROM events WHERE id=?').get(old.id).data)
    function edit(text) {
      const row = db.prepare(`UPDATE events SET data=json_set(data, '$.content.blocks[0].spans[0].text', ?),
        plain_text=? WHERE id=?`).run(text, text, old.id)
      assert.equal(row.changes, 1)
    }

    let data
    const desk = await createDeskApi({ getData: () => data })
    const cache = activeDetail(row => desk.apiGet('/core/sessions/' + encodeURIComponent(row.id)), () => {})
    async function read() {
      data = await desk.apiGet('/desk/bootstrap')
      const row = data.workspace.sessions.find(s => s.id === room.id)
      const entry = cache.open(row)
      await until(() => !entry.loading, 'Web session detail')
      if (entry.error) throw entry.error
      return entry.value.messages
    }
    assert.deepEqual(await read(), messages)
    const frames = []
    const stream = desk.core.stream
    desk.core.stream = (method, path, options) => stream(method, path, {
      ...options, onEvent(event) {
        if (event.type.startsWith('session.')) frames.push(event)
        options.onEvent(event)
      },
    })
    let live = false
    let changes = 0
    const prefix = 'visible '.repeat(30)
    edit(prefix + 'before')
    stop = desk.watch(() => { changes++ }, value => { live = value })
    await until(() => live, 'local SSE subscription')
    async function detail() {
      const actual = await api(path)
      assert.deepEqual(actual.session, room)
      assert.deepEqual(actual.messages.at(-1), newest)
      return actual.messages
    }
    await until(() => changes > 0, 'initial Web revalidation')
    const initial = await detail()
    assert.equal(initial[0].text, prefix + 'before')
    check('initial subscription gap', (await read())[0].text === initial[0].text)

    async function verify(label, mutate, expected) {
      const start = frames.length
      const before = changes
      mutate()
      await until(() => changes > before && frames.slice(start).some(e => e.data.id === room.id), label + ' SSE', 4000)
      const actual = await detail()
      assert.deepEqual(actual, expected)
      const events = frames.slice(start).filter(e => e.data.id === room.id)
      for (const event of events) assert.deepEqual(event, { type: 'session.updated', data: { id: room.id } })
      const cached = await read()
      console.log(label, 'list unchanged, SSE', events.length, 'API/Web rows', actual.length, cached.length)
      check(label, events.length === 1 && JSON.stringify(cached) === JSON.stringify(actual))
    }
    await verify('old edit', () => edit(prefix + 'edited'), [{ ...old, text: prefix + 'edited' }, second, newest])
    await verify('old recall', () => archive.record('feishu', undefined, {
      ...original, id: old.id + '%23recalled', kind: 'message.recalled', target: old.id,
    }, old.stream, true), [second, newest])

    document.hidden = true
    document.dispatchEvent(new Event('visibilitychange'))
    assert(!live)
    db.prepare('DELETE FROM message_withdrawals WHERE target=?').run(old.id)
    edit('offline change')
    const atDisconnect = changes
    document.hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    await until(() => live && changes > atDisconnect, 'reconnect refresh')
    check('reconnect gap', (await read())[0].text === 'offline change')

    await verify('old message.edited', () => archive.record('feishu', undefined, {
      ...original, id: old.id + '%40edited', kind: 'message.edited', target: old.id,
    }, old.stream, true), [second, newest])
    await verify('old deletion', () => {
      db.exec('BEGIN IMMEDIATE')
      db.prepare('DELETE FROM message_receipts WHERE event=?').run(second.id)
      assert.equal(db.prepare('DELETE FROM events WHERE id=?').run(second.id).changes, 1)
      db.exec('COMMIT')
    }, [newest])
    check('unrelated room untouched', !frames.some(e => e.data.id === other.id))
    assert.deepEqual(frames.filter(e => e.data.id === room.id), Array(4).fill({ type: 'session.updated', data: { id: room.id } }))
    const { session_owner } = db.prepare('SELECT session_owner FROM message_receipts WHERE event=?').get(old.id)
    await sameIdRecall(original, session_owner, room.owner)
  } finally {
    stop?.()
    globalThis.fetch = request
    db.close()
  }
})
const row = { owner: 'one', id: 'room', kind: 'person', updatedAt: 1, streams: ['a'] }
const cache = activeDetail(async value => value, () => {}, { keepPrevious: true })
const first = cache.open(row)
await until(() => !first.loading, 'owner detail')
const next = cache.open({ ...row, owner: 'two' })
check('owner change discards cached value', next !== first && !next.value)
check('changed selection at same timestamp', cache.open({ ...row, owner: 'two', streams: ['b'] }) !== next)
const pending = Promise.withResolvers()
const settled = []
const race = activeDetail(selection => selection.owner === 'one' ? pending.promise : Promise.resolve('new'), id => settled.push(id))
const late = race.open(row)
const active = race.open({ ...row, owner: 'two' })
await until(() => !active.loading, 'next owner')
pending.resolve('recalled')
await until(() => !late.loading, 'late detail')
check('stale response discarded', active.value === 'new' && !late.value && settled.length === 1)

// A finished ACP turn can still be capturing a checkpoint. Switching away must cancel that read.
const phases = ['capturing', 'reverting', 'ready']
const seen = []
const snapshots = activeDetail(async () => phases.shift(), id => seen.push(id), { refreshWhile: phase => phase !== 'ready' })
const cancelled = snapshots.open({ id: 'left' })
await until(() => !cancelled.loading, 'first temporary phase')
snapshots.clear()
const visible = snapshots.open({ id: 'visible' })
await until(() => visible.value === 'ready', 'checkpoint completion without a session revision')
check('checkpoint refresh belongs only to the current view',
  visible === snapshots.open({ id: 'visible' }) && cancelled.value === 'capturing' && seen.join() === 'left,visible,visible')
snapshots.clear()
assert.deepEqual(failures, [])
