// Only the event socket is controlled. Reads and policy changes use the demo Core.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as pause } from 'node:timers/promises'
import { until } from './demo-driver.mjs'

async function listen() {
  const streams = []
  const server = createServer((request, response) => {
    if (request.url !== '/api/events' || request.method !== 'GET') {
      response.writeHead(404).end()
      return
    }
    const cursor = request.headers['last-event-id']
    console.log('SSE connection', streams.length + 1, 'cursor', cursor ?? 'none')
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    response.write(': connected\n\n')
    streams.push({ response, cursor })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    streams,
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}

export async function eventPeer(api) {
  const person = (await api('sessions')).sessions.find(row => row.kind === 'person' && row.title === '小林')
  assert(person && !person.pinned && !person.muted)
  const path = 'sessions/' + encodeURIComponent(person.id)
  const first = await listen()
  const second = await listen()
  return {
    env: { CHECK_EVENTS: first.origin, CHECK_NEXT_EVENTS: second.origin, CHECK_PERSON: person.id },
    close() { first.close(); second.close() },
    async verify(exchange) {
      await exchange('events-open', async () => {
        const channel = await until(() => first.streams[0], 'initial subscription')
        channel.response.write('id: 37\nevent: heartbeat\ndata: {}\n\n')
      })
      await exchange('events-cut', async () => {
        first.streams[0].response.end()
        await api(path, 'PATCH', { pinned: true })
        const reopened = await until(() => first.streams[1], 'native reconnect', 4800)
        assert.equal(reopened.cursor, '37')
        assert.equal(first.streams.length, 2)
      })
      await exchange('events-resumed', async () => {
        await api(path, 'PATCH', { muted: true })
        first.streams[1].response.write('id: 38\nevent: session.updated\ndata: {}\n\n')
      })
      await exchange('events-changed', async () => {
        const changed = await until(() => second.streams[0], 'replacement subscription', 3800)
        assert.equal(changed.cursor, undefined)
        await until(() => first.streams[1].response.destroyed, 'old socket closure')
        changed.response.write('id: 7\nevent: session.updated\ndata: {}\n\n')
      })
      await exchange('events-finished', async () => {
        await until(() => second.streams[0].response.destroyed, 'workspace shutdown')
        await pause(1250)
        assert.equal(first.streams.length, 2)
        assert.equal(second.streams.length, 1)
      })
    },
  }
}
