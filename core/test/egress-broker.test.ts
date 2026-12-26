import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { it, type TestContext } from 'node:test'
import { gzipSync } from 'node:zlib'
import { HookBus } from '../hooks/bus.ts'
import { EgressBroker, type EgressBrokerOptions, type UpstreamForwardRequest } from '../security/egress-broker.ts'
import { signSessionToken } from '../security/session-token.ts'
import { InMemoryTestVault } from '../security/vault.ts'
import { noLoopback } from './runner-limits.ts'

const KEY = 'sk-the-owners-real-key-0123456789'
const STAND_IN = 'mec-placeholder-model'
const SECRET = 'a-signing-secret-for-this-test'
const PUBLIC_IP = '93.184.216.34'

async function listen(t: TestContext, handler: RequestListener) {
  const server = createServer(handler)
  t.after(() => { server.closeAllConnections(); server.close() })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  return (server.address() as AddressInfo).port
}

/** The proxy as Core sets it up, with real curl behind it. Only the servers on the internet are played by the test. */
async function proxy(t: TestContext, options: Partial<EgressBrokerOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'egress-'))
  const vault = new InMemoryTestVault()
  vault.setSecret('model-key', KEY)
  const seen: UpstreamForwardRequest[] = []
  const broker = new EgressBroker({
    socketPath: join(dir, 'e.sock'), caCertDir: join(dir, 'certs'), tlsMitm: 'credentials_only', vault, sessionTokenSecret: SECRET,
    allowedDomains: ['api.model.test', 'other.test'], dnsResolver: async () => [PUBLIC_IP],
    credentialRules: [{ hostPattern: 'api.model.test', vaultKey: 'model-key', placeholderValue: STAND_IN }],
    upstreamHandler: async request => { seen.push(request); return { statusCode: 200, body: 'answer' } },
    ...options,
  })
  await broker.listenLoopback()
  t.after(async () => { await broker.close(); rmSync(dir, { recursive: true, force: true }) })
  const curl = (url: string, session: string | undefined, ...args: string[]) => new Promise<{ status: number; output: string }>(resolve => {
    const env = broker.getLoopbackProxyEnv(session)
    execFile('/usr/bin/curl', ['-q', '-sSi', '--max-time', '10', '-w', '\n%{http_code} %{http_connect}', ...args, url], { env }, (_error, stdout, stderr) => {
      const [answer, tunnel] = stdout.split('\n').at(-1)!.split(' ').map(Number)
      resolve({ status: answer || tunnel!, output: stdout + stderr })
    })
  })
  return { dir, broker, seen, curl, session: (limits: Parameters<EgressBroker['mintSessionToken']>[0] = {}) => broker.mintSessionToken(limits) }
}

const withKey = ['-H', `Authorization: Bearer ${STAND_IN}`]

it('a program uses the owner\'s key without ever seeing it, even when the server repeats it back, packed or not, or fails', async t => {
  if (await noLoopback(t)) return
  const sent: unknown[] = []
  const bytes = Buffer.from([0, 0xff, 0xfe, 0x80, 0xc3, 0x28])
  const { dir, broker, curl, session } = await proxy(t, {
    upstreamHandler: async ({ url, headers }) => {
      sent.push(headers.authorization)
      if (url.endsWith('/download')) {
        const file = Buffer.concat([bytes, Buffer.from(KEY), bytes])
        const packed = url.includes('/always/') || /gzip/u.test(String(headers['accept-encoding'])) || headers.te !== undefined
        const extra: Record<string, string> = packed ? { 'content-encoding': 'gzip' } : { 'content-length': String(file.length) }
        return { statusCode: 200, headers: { 'content-type': 'application/octet-stream', ...extra } as Record<string, string>, body: packed ? gzipSync(file) : file }
      }
      if (url.endsWith('/fails')) throw new Error('could not connect with ' + KEY)
      return {
        statusCode: 200, headers: { 'content-type': 'text/plain', 'x-you-sent': KEY }, body: '',
        stream: Readable.from([Buffer.from('you sent ' + KEY.slice(0, 12)), Buffer.from(KEY.slice(12) + ' to me')]),
      }
    },
  })
  const echoed = await curl('https://api.model.test/echo', session(), ...withKey)
  assert.equal(echoed.status, 200, echoed.output)
  assert.match(echoed.output, /you sent \[REDACTED\]\** to me/u)
  const saved = join(dir, 'saved'), asksForGzip = ['-H', 'Accept-Encoding: gzip', '-H', 'TE: gzip', '-o', saved]
  assert.equal((await curl('https://api.model.test/download', session(), ...withKey, ...asksForGzip)).status, 200)
  const file = readFileSync(saved)
  const body = file.subarray(file.indexOf('\r\n\r\n', file.indexOf('octet-stream')) + 4)
  assert.deepEqual(body, Buffer.concat([bytes, Buffer.from('[REDACTED]'.padEnd(KEY.length, '*')), bytes]), 'the rest of a binary file is untouched')
  assert.equal((await curl('https://api.model.test/always/download', session(), ...withKey)).status, 502, 'packed although asked not to')
  const failed = await curl('https://api.model.test/fails', session(), ...withKey)
  assert.equal(failed.status, 502)
  assert.deepEqual(sent, Array(4).fill('Bearer ' + KEY), 'the server got the real key')
  assert.ok(!JSON.stringify([echoed, failed, broker.getLoopbackProxyEnv(session()), broker.getAuditLog()]).includes(KEY))
})

it('a key is given only to its own server, and only to a session that was granted it', async t => {
  if (await noLoopback(t)) return
  const { curl, session, seen } = await proxy(t)
  assert.equal((await curl('http://other.test/', session())).status, 200, 'without a key the other server is allowed')
  assert.equal((await curl('http://other.test/', session(), ...withKey)).status, 403)
  assert.equal((await curl('https://api.model.test/', session({ egressAllowedSecrets: ['another-key'] }), ...withKey)).status, 403)
  assert.equal((await curl('https://api.model.test/', undefined, ...withKey)).status, 401)
  assert.equal(seen.length, 1, 'nothing else left')
  assert.equal((await curl('https://api.model.test/', session({ egressAllowedSecrets: ['model-key'] }), ...withKey)).status, 200)
})

it('a program reaches only servers that both Core and its own session allow', async t => {
  if (await noLoopback(t)) return
  const { curl, session, seen } = await proxy(t)
  const limited = session({ allowedDomains: ['api.model.test', 'not-approved.test'] })
  assert.equal((await curl('https://api.model.test/', limited)).status, 200)
  assert.equal((await curl('http://other.test/', limited)).status, 403, 'approved for Core, not for this session')
  assert.equal((await curl('http://not-approved.test/', limited)).status, 403, 'a session cannot widen what Core allows')
  assert.equal((await curl('https://not-approved.test/', limited)).status, 403)
  assert.deepEqual(seen.map(request => request.targetHost), ['api.model.test'])
})

it('no program reaches this Mac or the local network, by address, by name or through a public name', async t => {
  if (await noLoopback(t)) return
  const { curl, session, seen } = await proxy(t, {
    allowedDomains: ['*'], dnsResolver: async host => host === 'rebound.test' ? ['192.168.1.1'] : [PUBLIC_IP],
  })
  assert.equal((await curl('http://public.test/', session())).status, 200)
  for (const url of [
    'http://127.0.0.1:8766/', 'http://localhost:8766/', 'http://2130706433/', 'http://10.1.2.3/', 'http://172.16.0.5/', 'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/', 'http://[::1]:8766/', 'http://[fd00::1]/', 'http://[::ffff:a00:1]/',
    'https://127.0.0.1/', 'http://rebound.test/', 'https://rebound.test/',
  ]) assert.equal((await curl(url, session())).status, 403, url)
  assert.equal(seen.length, 1)
})

it('the connection goes to the address that was checked, not to what a second lookup says', async t => {
  if (await noLoopback(t)) return
  const port = await listen(t, (_req, res) => res.end('the checked address'))
  // The name exists only in this resolver. Private addresses are let through so that a local server can answer.
  const { curl, session } = await proxy(t, {
    upstreamHandler: undefined, checkDnsPrivateIp: false, allowedDomains: ['rebinding.test'], dnsResolver: async () => ['127.0.0.1'],
  })
  assert.match((await curl(`http://rebinding.test:${port}/`, session())).output, /the checked address/u)
})

it('a session that handles private content cannot send anything out', async t => {
  if (await noLoopback(t)) return
  const { curl, seen } = await proxy(t)
  const session = (maxSensitivity: 'normal' | 'l4') =>
    signSessionToken({ sessionId: 's', runId: 'r', owner: 'owner', maxSensitivity, allowedTools: ['*'] }, SECRET)
  assert.equal((await curl('http://other.test/', session('normal'))).status, 200)
  assert.equal((await curl('http://other.test/', session('l4'))).status, 403)
  assert.equal((await curl('https://other.test/', session('l4'))).status, 403)
  assert.equal(seen.length, 1)
})

it('a plug-in\'s web hook cannot call this Mac or the local network', async () => {
  const called: string[] = []
  const call = (url: string, address = PUBLIC_IP) => {
    const hooks = new HookBus()
    hooks.register({
      id: 'hook', event: 'beforeToolCall', kind: 'http', url, dnsResolver: async () => [address],
      transport: async input => { called.push(String(input)); return new Response('{}') },
    })
    return hooks.emitBeforeToolCall({ toolName: 'any', args: {} })
  }
  assert.equal((await call('https://hooks.test/')).blocked, false)
  for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '::1', 'fe80::1']) {
    assert.equal((await call('https://hooks.test/', address)).blocked, true, address)
  }
  for (const host of ['127.0.0.1:8766', 'localhost:8766', '192.168.1.10', '169.254.169.254', '[::1]:8766', '[::ffff:127.0.0.1]']) {
    assert.throws(() => call(`http://${host}/`), { code: 'policy_violation' }, host)
  }
  assert.deepEqual(called, ['https://hooks.test/'])
})

it('a plug-in\'s web hook does not follow a redirect', async t => {
  if (await noLoopback(t)) return
  const paths: string[] = []
  const port = await listen(t, (req, res) => {
    paths.push(req.url!)
    if (req.url === '/moved') res.writeHead(307, { location: '/elsewhere' })
    res.end()
  })
  const blocked = async (path: string) => {
    const hooks = new HookBus()
    hooks.register({ id: 'hook', event: 'beforeToolCall', kind: 'http', allowLoopback: true, url: `http://127.0.0.1:${port}${path}` })
    return (await hooks.emitBeforeToolCall({ toolName: 'any', args: {} })).blocked
  }
  assert.equal(await blocked('/hook'), false)
  assert.equal(await blocked('/moved'), true)
  assert.deepEqual(paths, ['/hook', '/moved'])
})
