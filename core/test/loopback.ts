import { request, Server } from 'node:http'
import { createServer } from 'node:net'
import type { Socket } from 'node:net'
import { duplexPair, Readable } from 'node:stream'
import type { TestContext } from 'node:test'

// Keep HTTP parsing, serialization, routing and SSE intact on runners that forbid bind(2).
// Only the listening socket and the client's connection to that socket are substituted.
export async function loopbackClient(t: TestContext): Promise<typeof fetch> {
  const probe = createServer()
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject).listen(0, '127.0.0.1', () => probe.close(e => e ? reject(e) : resolve()))
    })
    return fetch
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    t.diagnostic('Loopback bind denied (EPERM); using node:http over an in-memory socket pair')
  }
  const listeners = new Map<number, Server>()
  t.mock.method(Server.prototype, 'listen', function (this: Server, port: number, host: string) {
    if (port !== 0 || host !== '127.0.0.1') throw new Error('Expected ephemeral loopback listener')
    const assigned = 10000 + listeners.size
    listeners.set(assigned, this)
    t.mock.method(this, 'address', () => ({ family: 'IPv4', address: host, port: assigned }))
    t.mock.getter(this, 'listening', () => listeners.has(assigned))
    t.mock.method(this, 'close', (done: () => void) => {
      listeners.delete(assigned)
      queueMicrotask(done)
      return this
    })
    queueMicrotask(() => this.emit('listening'))
    return this
  })
  return async (input, init) => {
    const url = new URL(String(input))
    const server = listeners.get(Number(url.port))
    if (!server || url.hostname !== '127.0.0.1') throw new Error('Unknown loopback listener')
    return new Promise<Response>((resolve, reject) => {
      const req = request(url, {
        method: init?.method ?? 'GET',
        signal: init?.signal ?? undefined,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        createConnection: () => {
          const [client, peer] = duplexPair()
          server.emit('connection', peer)
          return client as Socket
        },
      }, res => {
        const headers = new Headers()
        for (const [key, value] of Object.entries(res.headers)) {
          if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value)
        }
        resolve(new Response(Readable.toWeb(res) as ConstructorParameters<typeof Response>[0], {
          status: res.statusCode, headers,
        }))
      })
      req.on('error', reject)
      if (init?.body != null && typeof init.body !== 'string') throw Error('Expected a string HTTP body in loopback fixture')
      req.end(init?.body ?? undefined)
    })
  }
}
