import { request, Server } from 'node:http'
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import { duplexPair, Readable } from 'node:stream'
import type { TestContext } from 'node:test'

// Keep HTTP parsing, serialization, routing and SSE intact on runners that forbid bind(2) or loopback connect(2).
// Only the listening socket and the client's connection to that socket are substituted.
export async function loopbackClient(t: TestContext): Promise<typeof fetch> {
  const probe = createServer()
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject).listen(0, '127.0.0.1', () => {
        const addr = probe.address() as AddressInfo | null
        const port = addr?.port
        if (!port) {
          probe.close(e => (e ? reject(e) : resolve()))
          return
        }
        const client = connect(port, '127.0.0.1')
        const finish = (err?: Error) => {
          client.destroy()
          probe.close(closeErr => {
            if (err) reject(err)
            else if (closeErr) reject(closeErr)
            else resolve()
          })
        }
        client.once('connect', () => finish())
        client.once('error', err => finish(err))
      })
    })
    return fetch
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EPERM' && code !== 'EACCES') throw error
    t.diagnostic(`Loopback socket denied (${code}); using node:http over an in-memory socket pair`)
  }
  return inMemoryLoopbackClient(t)
}

export function inMemoryLoopbackClient(t: TestContext): typeof fetch {
  const listeners = new Map<number, Server>()
  t.mock.method(
    Server.prototype,
    'listen',
    function (this: Server, port: number, hostOrCb?: string | (() => void), maybeCb?: () => void) {
      const host = typeof hostOrCb === 'string' ? hostOrCb : '127.0.0.1'
      const cb = typeof hostOrCb === 'function' ? hostOrCb : maybeCb
      if (!Number.isInteger(port) || port < 0 || (host !== '127.0.0.1' && host !== '')) {
        throw new Error('Expected loopback listener (127.0.0.1, port >= 0)')
      }
      if (port > 0 && listeners.has(port)) {
        const err = Object.assign(
          new Error(`listen EADDRINUSE: address already in use ${host || '127.0.0.1'}:${port}`),
          { code: 'EADDRINUSE', syscall: 'listen' },
        )
        queueMicrotask(() => this.emit('error', err))
        return this
      }
      let assigned = port > 0 ? port : 10000 + listeners.size
      if (port === 0) {
        while (listeners.has(assigned)) assigned += 1
      }
      listeners.set(assigned, this)
      t.mock.method(this, 'address', () => ({ family: 'IPv4', address: host || '127.0.0.1', port: assigned }))
      t.mock.getter(this, 'listening', () => listeners.has(assigned))
      t.mock.method(this, 'close', (done?: () => void) => {
        listeners.delete(assigned)
        if (done) queueMicrotask(done)
        return this
      })
      if (cb) this.once('listening', cb)
      queueMicrotask(() => this.emit('listening'))
      return this
    },
  )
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
