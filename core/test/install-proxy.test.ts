import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { it } from 'node:test'
import { fetchWithInstallProxy } from '../runtime/programs/install.ts'

it('a download goes through the proxy the system uses', async t => {
  const origin = createServer((_req, res) => res.end('the package'))
  const reached: string[] = []
  const toOrigin = () => connect((origin.address() as AddressInfo).port, '127.0.0.1')
  const proxy = createServer((req, res) => { reached.push(req.url!); res.end('the package') })
  proxy.on('connect', (req, socket) => {
    reached.push(req.url!)
    const upstream = toOrigin()
    socket.write('HTTP/1.1 200 OK\r\n\r\n')
    upstream.pipe(socket).pipe(upstream)
  })
  await Promise.all([origin, proxy].map(server => new Promise<void>(done => server.listen(0, '127.0.0.1', done))))
  t.after(() => { origin.closeAllConnections(); origin.close(); proxy.closeAllConnections(); proxy.close() })
  const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
  const response = await fetchWithInstallProxy('http://downloads.example.invalid/agy.tgz', { env: { HTTP_PROXY: url, HTTPS_PROXY: url } }, { redirect: 'error' })
  assert.equal(await response.text(), 'the package')
  assert.equal(reached.length, 1)
  assert.match(reached[0]!, /downloads\.example\.invalid/u)
})
