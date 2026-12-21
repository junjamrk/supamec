import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createCore, watchCoreEvents } from '../../clients/supamec-web/public/data/transport.js'

test('one live Core stream catches up after gaps and stops cleanly', async t => {
  const document = globalThis.document = Object.assign(new EventTarget(), { hidden: false })
  const window = globalThis.window = new EventTarget()
  const visibility = hidden => {
    document.hidden = hidden
    document.dispatchEvent(new Event('visibilitychange'))
  }
  const page = type => window.dispatchEvent(Object.assign(new Event(type), { persisted: true }))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const advance = async ms => {
    await setImmediate()
    t.mock.timers.tick(ms)
  }

  const requests = []
  const encoder = new TextEncoder()
  t.mock.method(globalThis, 'fetch', (url, { method, signal }) => {
    assert.equal(url, '/core/api/events')
    assert.equal(method, 'GET')
    const response = Promise.withResolvers()
    let source
    const body = new ReadableStream({ start(controller) { source = controller } })
    // Deliberately let aborted requests deliver late headers, frames and EOF.
    requests.push({
      signal,
      open: () => response.resolve(new Response(body)),
      fail: () => response.reject(new Error('offline')),
      send: type => source.enqueue(encoder.encode('event: ' + type + '\ndata: {"id":"s1"}\n\n')),
      end: () => source.close(),
    })
    return response.promise
  })

  const events = []
  const states = []
  let changes = 0
  const core = createCore({ base: '/core' })
  const stop = watchCoreEvents(core, () => changes++, {
    debounceMs: 50,
    onState: live => states.push(live),
    onEvent: event => events.push(event.type),
  })
  const first = requests[0]
  first.open()
  await advance(100)
  assert.deepEqual(states, [true])
  // /api/events has no replay, so the first live frame also refreshes once (data/transport.js onOpen).
  assert.equal(changes, 1, 'the first connection refreshes the catalog once')
  changes = 0

  first.send('connector.status')
  await advance(40)
  first.send('harness.event')
  await advance(40)
  assert.equal(changes, 0, 'ordinary events use trailing debounce')
  await advance(10)
  assert.equal(changes, 1)
  first.send('session.updated')
  await advance(40)
  first.send('session.removed')
  first.send('harness.event')
  first.end()
  await advance(10)
  assert.equal(changes, 2, 'EOF and later frames must not swallow a pending session change')
  assert.deepEqual(events, ['connector.status', 'harness.event', 'session.updated', 'session.removed', 'harness.event'])
  assert.deepEqual(states, [true, false])

  await advance(1990)
  const second = requests[1]
  second.open()
  await advance(100)
  assert.equal(changes, 3, 'a quiet reconnect must invalidate the catalog once')

  second.send('session.updated')
  await setImmediate()
  visibility(true)
  await advance(60000)
  assert.equal(second.signal.aborted, true)
  assert.equal(changes, 3)
  visibility(false)
  visibility(false)
  page('pageshow')
  assert.equal(requests.length, 3)
  const third = requests[2]
  await advance(50)
  assert.equal(changes, 4, 'a slow handshake must not block the pending change on visibility return')
  third.open()
  await setImmediate()
  second.send('session.removed')
  second.end()
  await advance(60000)
  assert.equal(requests.length, 3, 'late EOF must not schedule a second stream')
  assert.equal(states.at(-1), true)
  assert.equal(events.length, 6)
  assert.equal(changes, 5, 'the catalog can also change during the handshake')

  third.end()
  await setImmediate()
  page('pagehide')
  await advance(60000)
  assert.equal(requests.length, 3, 'pagehide cancels retries even before document.hidden changes')
  page('pageshow')
  const stale = requests[3]
  page('pagehide')
  page('pageshow')
  assert.equal(stale.signal.aborted, true)
  assert.equal(requests.length, 5)
  const restored = requests[4]
  restored.open()
  restored.send('connector.status')
  await setImmediate()
  stale.open()
  stale.send('session.updated')
  stale.end()
  await advance(100)
  assert.equal(changes, 6, 'bfcache restore, fast reconnect and initial status frames coalesce')
  assert.equal(events.length, 7)
  assert.equal(events.at(-1), 'connector.status')
  assert.deepEqual(states, [true, false, true, false, true, false, true])
  restored.end()
  await setImmediate()
  for (const delay of [2000, 4000, 8000, 16000, 30000, 30000]) {
    const count = requests.length
    await advance(delay - 1)
    assert.equal(requests.length, count)
    await advance(1)
    assert.equal(requests.length, count + 1)
    requests.at(-1).fail()
    await setImmediate()
  }

  const beforeResume = requests.length
  visibility(true)
  visibility(false)
  const last = requests.at(-1)
  last.open()
  await advance(60000)
  assert.equal(requests.length, beforeResume + 1, 'returning during backoff leaves no old retry')
  assert.equal(changes, 7)
  last.send('session.removed')
  await setImmediate()
  const beforeStop = { events: [...events], states: [...states], changes }
  stop()
  stop()
  assert.equal(last.signal.aborted, true)
  last.send('harness.event')
  last.end()
  visibility(true)
  visibility(false)
  page('pagehide')
  page('pageshow')
  await advance(60000)
  assert.deepEqual({ events, states, changes }, beforeStop)
  assert.equal(requests.length, beforeResume + 1)
  assert.equal(getEventListeners(document, 'visibilitychange').length, 0)
  assert.equal(getEventListeners(window, 'pagehide').length, 0)
  assert.equal(getEventListeners(window, 'pageshow').length, 0)
})
