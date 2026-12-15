import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { defaultSandboxCommandRunner } from '../runtime/sandbox/env.ts'
import { promisify } from 'node:util'
import { X509Certificate } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import tls from 'node:tls'
import { describe, it } from 'node:test'
import { AcpRuntimeAdapter } from '../runtime/acp-adapter.ts'
import { type RuntimeEvent, type RuntimeForkResult } from '../runtime/adapter.ts'
import { ClaudeRuntimeAdapter } from '../runtime/claude-adapter.ts'
import { CodexRuntimeAdapter } from '../runtime/codex-adapter.ts'
import { PtyRuntimeAdapter, type NodePtyProcess } from '../runtime/pty-adapter.ts'
import {
  buildLinuxBwrapSandboxSpec,
  buildRlimitShellPrefix,
  buildSeatbeltProfile,
  defaultBinaryResolver,
  runSandboxedCommand,
  type SandboxCommandRunner,
} from '../runtime/sandbox.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import { EgressBroker, type UpstreamForwardRequest } from '../security/egress-broker.ts'
import { signSessionToken } from '../security/session-token.ts'
import { HeadlessFileVault } from '../security/vault.ts'

const NESTED_SEATBELT = (() => {
  if (process.platform !== 'darwin') return false
  const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    encoding: 'utf8',
  })
  return probe.status === 71 && /sandbox_apply:\s*Operation not permitted/i.test(probe.stderr ?? '')
})()

async function collectEvents(
  iter: AsyncIterable<RuntimeEvent>,
  stopWhen: (ev: RuntimeEvent, all: RuntimeEvent[]) => boolean,
  timeoutMs = 15_000,
): Promise<RuntimeEvent[]> {
  const events: RuntimeEvent[] = []
  const iterator = iter[Symbol.asyncIterator]()
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now())
    const res = await Promise.race([
      iterator.next(),
      new Promise<null>((resolve) => {
        const timer = setTimeout(() => resolve(null), remaining)
        timer.unref?.()
      }),
    ])
    if (res === null) {
      throw new Error(`Timed out waiting for runtime event after ${timeoutMs}ms (got ${events.map((e) => e.type).join(', ')})`)
    }
    if (res.done) break
    events.push(res.value)
    if (stopWhen(res.value, events)) break
  }
  return events
}

async function inProcessHttpRequest(opts: {
  broker: EgressBroker
  method?: string
  url: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: 'localhost',
        method: opts.method ?? 'GET',
        path: opts.url,
        headers: opts.headers,
        createConnection: () => opts.broker.createInProcessSocket(),
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    if (opts.body) req.write(opts.body)
    req.end()
  })
}

async function inProcessConnectMitmHttpsRequest(opts: {
  broker: EgressBroker
  connectAuthority: string
  sniServername?: string
  caCertPem: string | string[]
  proxyHeaders?: Record<string, string>
  method?: string
  path: string
  headers?: Record<string, string>
  body?: string
}): Promise<{
  connectStatusCode: number
  statusCode?: number
  headers?: http.IncomingHttpHeaders
  body?: string
  tlsError?: Error
}> {
  const tunnelSocket = opts.broker.createInProcessSocket()
  return new Promise((resolve, reject) => {
    const connectReq = http.request({
      method: 'CONNECT',
      path: opts.connectAuthority,
      headers: {
        Host: opts.connectAuthority,
        ...(opts.proxyHeaders ?? {}),
      },
      createConnection: () => tunnelSocket,
    })

    connectReq.on('connect', (connectRes, upgradedSocket) => {
      if (connectRes.statusCode !== 200) {
        upgradedSocket.destroy()
        resolve({ connectStatusCode: connectRes.statusCode ?? 0 })
        return
      }

      const tlsSock = tls.connect({
        socket: upgradedSocket,
        servername: opts.sniServername ?? opts.connectAuthority.split(':')[0]!,
        ca: opts.caCertPem,
        rejectUnauthorized: true,
      })

      tlsSock.once('error', (err) => {
        resolve({ connectStatusCode: 200, tlsError: err })
      })

      tlsSock.once('close', () => {
        resolve({ connectStatusCode: 200, tlsError: new Error('TLS socket closed during handshake') })
      })

      tlsSock.once('secureConnect', () => {
        const hostHeader = opts.connectAuthority.split(':')[0]!
        const socketAgent = new http.Agent()
        ;(socketAgent as unknown as { createConnection: () => tls.TLSSocket }).createConnection = () => tlsSock
        const innerReq = http.request(
          {
            agent: socketAgent,
            host: hostHeader,
            method: opts.method ?? 'GET',
            path: opts.path,
            headers: {
              Host: hostHeader,
              Connection: 'close',
              ...(opts.headers ?? {}),
            },
          },
          (innerRes) => {
            const chunks: Buffer[] = []
            innerRes.on('data', (c: Buffer) => chunks.push(c))
            innerRes.on('end', () => {
              tlsSock.destroy()
              resolve({
                connectStatusCode: 200,
                statusCode: innerRes.statusCode ?? 0,
                headers: innerRes.headers,
                body: Buffer.concat(chunks).toString('utf8'),
              })
            })
          },
        )
        innerReq.on('error', (err) => {
          tlsSock.destroy()
          resolve({ connectStatusCode: 200, tlsError: err })
        })
        if (opts.body) innerReq.write(opts.body)
        innerReq.end()
      })
    })

    connectReq.on('response', (res) => {
      res.resume()
      resolve({ connectStatusCode: res.statusCode ?? 0 })
    })

    connectReq.on('error', reject)
    connectReq.end()
  })
}

describe('Secretless Sandbox, TLS MITM EgressBroker & R5 Runtime Contracts', () => {
  it('enforces (deny default) Seatbelt allowlist blocking Keychains, gpg, env, private-brain, vault and history', { skip: process.platform !== 'darwin' }, () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'r9-seatbelt-')))
    try {
      const fakeHome = join(tmp, 'home')
      const workspace = join(tmp, 'workspace')
      const sessionTmpDir = join(tmp, 'session-tmp')
      const mecDir = join(fakeHome, '.mec')
      const workBrainDir = join(mecDir, 'brains', 'work-brain')
      const privateBrainDir = join(mecDir, 'brains', 'private-brain')

      mkdirSync(workspace, { recursive: true })
      mkdirSync(sessionTmpDir, { recursive: true })
      mkdirSync(workBrainDir, { recursive: true })
      mkdirSync(privateBrainDir, { recursive: true })

      writeFileSync(join(workspace, 'allowed.txt'), 'WORKSPACE_OK', 'utf8')
      writeFileSync(join(workBrainDir, 'work.md'), 'WORK_OK', 'utf8')
      writeFileSync(join(sessionTmpDir, 'scratch.txt'), 'TMP_OK', 'utf8')
      writeFileSync(join(workspace, '.env'), 'SECRET_ENV=1', 'utf8')
      writeFileSync(join(workspace, '.env.local'), 'SECRET_LOCAL=1', 'utf8')
      writeFileSync(join(privateBrainDir, 'diary.md'), 'PRIVATE_DENIED', 'utf8')
      writeFileSync(join(mecDir, 'vault.enc.json'), '{}', 'utf8')
      writeFileSync(join(mecDir, 'super-agent.sqlite'), 'SQLITE', 'utf8')

      const sensitiveFiles: string[] = [
        join(workspace, '.env'),
        join(workspace, '.env.local'),
        join(privateBrainDir, 'diary.md'),
        join(mecDir, 'vault.enc.json'),
        join(mecDir, 'super-agent.sqlite'),
      ]

      const sensitiveHomeFiles: Array<[string[], string]> = [
        [['Library', 'Keychains'], 'login.keychain-db'],
        [['.gnupg'], 'secring.gpg'],
        [['.kube'], 'config'],
        [['.docker'], 'config.json'],
        [['.ssh'], 'id_ed25519'],
        [['.aws'], 'credentials'],
        [['Library', 'Cookies'], 'Cookies.binarycookies'],
        [[], '.npmrc'],
        [[], '.netrc'],
        [[], '.git-credentials'],
        [[], '.zsh_history'],
        [[], '.bash_history'],
      ]
      for (const [segments, file] of sensitiveHomeFiles) {
        const dir = join(fakeHome, ...segments)
        mkdirSync(dir, { recursive: true })
        const filePath = join(dir, file)
        writeFileSync(filePath, 'TOP_SECRET', 'utf8')
        sensitiveFiles.push(filePath)
      }

      const profile = buildSeatbeltProfile({
        cwd: workspace,
        homeDir: fakeHome,
        workBrainDir,
        sessionTmpDir,
        readOnly: true,
      })

      assert.match(profile, /\(deny default\)/)
      assert.match(profile, /\(deny file-read\* \(regex/)
      assert.ok(profile.includes(`(allow file-read* (subpath "${workspace}"))`))
      assert.ok(profile.includes(`(allow file-read* (subpath "${workBrainDir}"))`))
      assert.ok(profile.includes('vault\\.enc\\.json'))
      assert.ok(profile.includes('super-agent\\.sqlite'))
      assert.ok(profile.includes('private-brain'))

      // Verify SBPL syntax always compiles cleanly (exit 65 indicates SBPL syntax error)
      const syntax = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/usr/bin/true'], {
        encoding: 'utf8',
      })
      assert.notEqual(syntax.status, 65, `Invalid SBPL syntax: ${syntax.stderr}`)

      if (!NESTED_SEATBELT) {
        const okWork = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/cat', join(workspace, 'allowed.txt')], {
          encoding: 'utf8',
        })
        assert.equal(okWork.status, 0, okWork.stderr)
        assert.equal(okWork.stdout, 'WORKSPACE_OK')

        const okBrain = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/cat', join(workBrainDir, 'work.md')], {
          encoding: 'utf8',
        })
        assert.equal(okBrain.status, 0, okBrain.stderr)
        assert.equal(okBrain.stdout, 'WORK_OK')

        for (const secretPath of sensitiveFiles) {
          const denied = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/cat', secretPath], {
            encoding: 'utf8',
          })
          assert.notEqual(denied.status, 0, `Expected sandbox-exec EPERM block for ${secretPath}`)
          assert.equal(denied.stdout, '', `Must not leak contents of ${secretPath}`)
          assert.match(denied.stderr, /Operation not permitted|Permission denied/i)
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('builds Linux bwrap + ulimit rlimit spec and rejects private-brain overlap or absent bwrap', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'r9-bwrap-')))
    try {
      const homeDir = join(tmp, 'home')
      const workDir = join(tmp, 'workspace')
      const workBrainDir = join(homeDir, '.mec', 'brains', 'work-brain')
      const privateBrainDir = join(homeDir, '.mec', 'brains', 'private-brain')
      mkdirSync(workDir, { recursive: true })
      mkdirSync(workBrainDir, { recursive: true })
      mkdirSync(privateBrainDir, { recursive: true })

      const rlimitSpec = buildRlimitShellPrefix({
        maxCpuSeconds: 120,
        maxMemoryMb: 1024,
        maxProcs: 32,
        maxOpenFiles: 512,
      })
      assert.match(rlimitSpec.ulimitSnippet, /ulimit -t 120/)
      assert.match(rlimitSpec.ulimitSnippet, /ulimit -v 1048576/)
      assert.match(rlimitSpec.ulimitSnippet, /ulimit -u 32/)
      assert.match(rlimitSpec.ulimitSnippet, /ulimit -n 512/)

      assert.throws(
        () =>
          buildLinuxBwrapSandboxSpec({
            cwd: workDir,
            command: '/usr/bin/env',
            homeDir,
            binaryResolver: () => null,
          }),
        (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'missing_dependency',
      )

      assert.throws(
        () =>
          buildLinuxBwrapSandboxSpec({
            cwd: workDir,
            command: '/usr/bin/env',
            homeDir,
            workBrainDir: privateBrainDir,
            binaryResolver: (bin) => (bin === 'bwrap' ? '/usr/bin/bwrap' : null),
          }),
        (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
      )

      const spec = buildLinuxBwrapSandboxSpec({
        cwd: workDir,
        command: '/usr/bin/node',
        args: ['-v'],
        homeDir,
        workBrainDir,
        readOnly: false,
        rlimits: { maxCpuSeconds: 90, maxMemoryMb: 512, maxProcs: 24, maxOpenFiles: 256 },
        binaryResolver: (bin) => (bin === 'bwrap' ? '/usr/bin/bwrap' : null),
      })
      assert.equal(spec.bwrapBinary, '/usr/bin/bwrap')
      assert.ok(spec.args.includes('--unshare-all'))
      assert.ok(spec.args.includes('--die-with-parent'))
      assert.ok(spec.args.includes('--ro-bind'))
      assert.ok(spec.args.includes(workBrainDir))
      assert.ok(spec.args.includes('--bind'))
      assert.ok(spec.args.includes(workDir))
      assert.ok(spec.args.includes('/bin/sh'))
      assert.match(spec.args.join(' '), /ulimit -t 90/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('implements Secretless TLS MITM EgressBroker with ephemeral CA, SNI==Host, DNS IP pinning, and chunk-split streaming redaction', async (t) => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'r9-mitm-')))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))

    const caDir = join(tmp, 'ca')
    const vault = new HeadlessFileVault({
      filePath: join(tmp, 'vault.enc.json'),
      masterKey: 'r9-master-key-for-mitm-test',
    })
    await vault.setSecret('openai.apiKey', 'sk-real-secret-value-9876543210')

    const tokenSecret = 'r9-session-hmac-secret'
    const token = signSessionToken(
      {
        sessionId: 'sess_mitm_1',
        runId: 'run_mitm_1',
        owner: 'agent-worker',
        maxSensitivity: 'normal',
        allowedTools: [],
        nowSeconds: 10_000,
        ttlSeconds: 1_000,
      },
      tokenSecret,
    )

    let rebindDnsCount = 0
    const capturedRequests: UpstreamForwardRequest[] = []

    const broker = new EgressBroker({
      socketPath: join(tmp, 'egress.sock'),
      caCertDir: caDir,
      allowedDomains: ['api.openai.com', 'rebind.example.org', 'cdn.example.org'],
      isolatedDomainExclusions: ['*.feishu.cn', '*.internal.example'],
      allowedConnectPorts: [443],
      requireSniMatch: true,
      tlsMitm: true,
      vault,
      sessionTokenSecret: tokenSecret,
      requireSessionToken: true,
      nowSeconds: () => 10_200,
      maxResponseBytes: 4096,
      checkDnsPrivateIp: true,
      dnsResolver: async (hostname) => {
        if (hostname === 'rebind.example.org') {
          rebindDnsCount += 1
          // 1st call returns public IP; 2nd call simulates DNS rebinding attack to loopback
          return rebindDnsCount === 1 ? ['93.184.216.34'] : ['127.0.0.1']
        }
        return ['93.184.216.34']
      },
      credentialRules: [
        {
          id: 'openai_placeholder',
          hostPattern: 'api.openai.com',
          vaultKey: 'openai.apiKey',
          placeholderValue: 'aiu-decoy-openai-token',
          sourceHeader: 'authorization',
          targetHeader: 'authorization',
          headerPrefix: 'Bearer ',
        },
      ],
      upstreamHandler: async (req) => {
        capturedRequests.push(req)
        if (req.url.includes('/split-secret')) {
          // Split the real secret across two chunks AND include it in response headers
          const secret = 'sk-real-secret-value-9876543210'
          const half = Math.floor(secret.length / 2)
          const stream = Readable.from([
            Buffer.from(`prefix:${secret.slice(0, half)}`),
            Buffer.from(`${secret.slice(half)}:suffix`),
          ])
          return {
            statusCode: 200,
            headers: {
              'content-type': 'text/plain; charset=utf-8',
              'content-length': '999', // must be stripped and switched to chunked
              'x-leaked-key': `Bearer ${secret}`,
            },
            body: '',
            stream,
          }
        }
        if (req.url.includes('/binary-skip')) {
          const rawBinary = Buffer.from('PNG_HEADER_sk-real-secret-value-9876543210_RAW')
          const binHeaders: Record<string, string | string[]> = { 'content-type': 'image/png' }
          return {
            statusCode: 200,
            headers: binHeaders,
            body: rawBinary,
          }
        }
        if (req.url.includes('/oversize')) {
          const overHeaders: Record<string, string | string[]> = { 'content-type': 'text/plain' }
          return {
            statusCode: 200,
            headers: overHeaders,
            body: 'A'.repeat(8192),
          }
        }
        const okHeaders: Record<string, string | string[]> = { 'content-type': 'application/json' }
        return {
          statusCode: 200,
          headers: okHeaders,
          body: JSON.stringify({
            authHeader: req.headers.authorization,
            pinnedIp: req.pinnedIp,
          }),
        }
      },
    })

    // Verify broker ephemeral CA is X.509 CA=true & written cert has 0600 perms without private key on disk
    const certPath = broker.writeCaCertFile(caDir)
    assert.equal(existsSync(certPath), true)
    assert.equal(existsSync(join(caDir, 'ephemeral-ca.key')), false)
    const caX509 = new X509Certificate(broker.getCaCertPem())
    assert.equal(caX509.ca, true)

    try {
      await broker.listen()

      // Verify loopback HTTP_PROXY / HTTPS_PROXY + http_proxy/https_proxy + GIT_SSL_CAINFO + MEC_EGRESS_PROXY_PORT
      try {
        const loopback = await broker.listenLoopback()
        assert.ok(loopback.port > 0)
        const proxyEnv = broker.getLoopbackProxyEnv(token)
        assert.match(proxyEnv.HTTP_PROXY ?? '', /^http:\/\/mec:.*@127\.0\.0\.1:\d+$/)
        assert.equal(proxyEnv.HTTPS_PROXY, proxyEnv.HTTP_PROXY)
        assert.equal(proxyEnv.http_proxy, proxyEnv.HTTP_PROXY)
        assert.equal(proxyEnv.https_proxy, proxyEnv.HTTP_PROXY)
        assert.equal(proxyEnv.SSL_CERT_FILE, certPath)
        assert.equal(proxyEnv.NODE_EXTRA_CA_CERTS, certPath)
        assert.equal(proxyEnv.GIT_SSL_CAINFO, certPath)
        assert.equal(proxyEnv.MEC_EGRESS_PROXY_PORT, String(loopback.port))
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code !== 'EPERM' && code !== 'EACCES') throw err
      }

      // 1. Reject CONNECT to non-443 ports
      const badPort = await inProcessConnectMitmHttpsRequest({
        broker,
        connectAuthority: 'api.openai.com:8443',
        caCertPem: broker.getCaCertPem(),
        proxyHeaders: { 'Proxy-Authorization': `Bearer ${token}` },
        path: '/v1/models',
      })
      assert.equal(badPort.connectStatusCode, 403)

      // 2. Reject CONNECT with SNI != Host mismatch
      const badSni = await inProcessConnectMitmHttpsRequest({
        broker,
        connectAuthority: 'api.openai.com:443',
        sniServername: 'evil.attacker.com',
        caCertPem: broker.getCaCertPem(),
        proxyHeaders: { 'Proxy-Authorization': `Bearer ${token}` },
        path: '/v1/models',
      })
      assert.equal(badSni.connectStatusCode, 200)
      assert.ok(badSni.tlsError, 'Expected TLS handshake abort on SNI != Host')

      // 3. Full TLS MITM CONNECT handshake swapping decoy -> real Vault secret via Proxy-Authorization
      const mitmOk = await inProcessConnectMitmHttpsRequest({
        broker,
        connectAuthority: 'api.openai.com:443',
        caCertPem: broker.getCaCertPem(),
        proxyHeaders: { 'Proxy-Authorization': `Bearer ${token}` },
        method: 'POST',
        path: '/v1/responses',
        headers: { Authorization: 'Bearer aiu-decoy-openai-token' },
        body: '{"input":"hello"}',
      })
      assert.equal(mitmOk.connectStatusCode, 200)
      assert.equal(mitmOk.statusCode, 200)
      const mitmBody = JSON.parse(mitmOk.body ?? '{}') as { authHeader?: string; pinnedIp?: string }
      // Request header saw real secret upstream, AND response redacted the real secret before returning to guest!
      assert.ok(capturedRequests.some((r) => r.headers.authorization === 'Bearer sk-real-secret-value-9876543210'))
      assert.equal(mitmBody.authHeader?.includes('sk-real-secret-value-9876543210'), false)
      assert.match(mitmBody.authHeader ?? '', /\[REDACTED\]/)
      assert.equal(mitmBody.pinnedIp, '93.184.216.34')

      // 4. DNS IP pinning on 1st call + DNS rebinding rejection on 2nd call
      const rebindPass = await inProcessHttpRequest({
        broker,
        url: 'https://rebind.example.org/ok',
        headers: { 'Proxy-Authorization': `Bearer ${token}` },
      })
      assert.equal(rebindPass.statusCode, 200)
      const rebindFail = await inProcessHttpRequest({
        broker,
        url: 'https://rebind.example.org/rebound',
        headers: { 'Proxy-Authorization': `Bearer ${token}` },
      })
      assert.equal(rebindFail.statusCode, 403)

      // 5. Streaming header + chunk-split text body redaction strips Content-Length & switches to chunked
      const splitRes = await inProcessHttpRequest({
        broker,
        url: 'https://api.openai.com/split-secret',
        headers: {
          'Proxy-Authorization': `Bearer ${token}`,
          Authorization: 'Bearer aiu-decoy-openai-token',
        },
      })
      assert.equal(splitRes.statusCode, 200)
      assert.equal(splitRes.body, 'prefix:[REDACTED]:suffix')
      assert.equal(splitRes.headers['x-leaked-key'], 'Bearer [REDACTED]')
      assert.equal(splitRes.headers['content-length'], undefined)
      assert.equal(splitRes.headers['transfer-encoding'], 'chunked')

      // 6. Binary Content-Type is not scanned/corrupted as text even when secret is active
      const binRes = await inProcessHttpRequest({
        broker,
        url: 'https://api.openai.com/binary-skip',
        headers: {
          'Proxy-Authorization': `Bearer ${token}`,
          Authorization: 'Bearer aiu-decoy-openai-token',
        },
      })
      assert.equal(binRes.statusCode, 200)
      assert.match(binRes.body, /PNG_HEADER_sk-real-secret-value-9876543210_RAW/)

      // 7. maxResponseBytes enforcement
      const overRes = await inProcessHttpRequest({
        broker,
        url: 'https://cdn.example.org/oversize',
        headers: { 'Proxy-Authorization': `Bearer ${token}` },
      })
      assert.equal(overRes.statusCode, 502)
    } finally {
      await broker.close()
    }
  })

  it('enforces R5 Claude & Codex contracts (deduped partial messages, fork without resume, 0600 mcp file, ask mode, token usage)', async (t) => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'r5-claude-codex-')))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const fakeHome = join(tmp, 'home')
    const workBrainDir = join(fakeHome, '.mec', 'brains', 'work-brain')
    mkdirSync(workBrainDir, { recursive: true })

    // --- Claude R5 contracts ---
    const claudeScript = join(tmp, 'mock-claude-r5.mjs')
    const captureDir = join(tmp, 'session-tmp')
    const claudeCapture = join(captureDir, 'claude-r5-capture.json')
    writeFileSync(
      claudeScript,
      `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';
if (process.argv.includes('--version')) {
  process.stdout.write('2.1.0-mock\\n');
  process.exit(0);
}
if (process.argv.includes('--fork-session')) {
  const valid = process.argv.includes('claude_nat_r5') && !process.argv.includes('--resume');
  process.stdout.write(JSON.stringify({ type: 'system', session_id: valid ? 'claude_fork_observed' : '' }) + '\\n');
  process.exit(0);
}
const mcpIdx = process.argv.indexOf('--mcp-config');
const mcpFile = mcpIdx >= 0 ? process.argv[mcpIdx + 1] : null;
const mcpMode = mcpFile && fs.existsSync(mcpFile) ? (fs.statSync(mcpFile).mode & 0o777) : null;
const mcpBody = mcpFile && fs.existsSync(mcpFile) ? fs.readFileSync(mcpFile, 'utf8') : null;
fs.writeFileSync(${JSON.stringify(claudeCapture)}, JSON.stringify({
  argv: process.argv.slice(2),
  mcpFile,
  mcpMode,
  mcpBody,
}), 'utf8');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
send({ type: 'system', subtype: 'init', session_id: 'claude_nat_r5' });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'think-' } } });
  send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'ing' } } });
  send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hel' } } });
  send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } } });
  send({ type: 'assistant', session_id: 'claude_nat_r5', message: { content: [{ type: 'thinking', thinking: 'think-ing' }, { type: 'text', text: 'hello' }] } });
  send({ type: 'result', subtype: 'success', session_id: 'claude_nat_r5', is_error: false, result: 'ok', usage: { input_tokens: 100, cache_read_input_tokens: 25, output_tokens: 75 } });
});
`,
      'utf8',
    )
    spawnSync('chmod', ['+x', claudeScript])

    let claudeProbeCalls = 0
    const countingClaudeRunner: SandboxCommandRunner = async (cmd, args, opts) => {
      if (cmd.endsWith('/sandbox-exec')) return defaultSandboxCommandRunner(cmd, args, opts)
      claudeProbeCalls += 1
      assert.ok(cmd.includes(claudeScript))
      assert.ok(args.includes('--settings'))
      return { exitCode: 0, stdout: '2.1.0-mock\n', stderr: '' }
    }

    const claude = new ClaudeRuntimeAdapter({
      defaultCommand: claudeScript,
      binaryResolver: (bin) => (bin === 'claude' || bin === claudeScript ? claudeScript : '/usr/bin/sandbox-exec'),
      probeRunner: countingClaudeRunner,
      wrapWithSeatbelt: !NESTED_SEATBELT,
    })

    // Canary deduplication: probe() then start() only calls probeRunner once!
    const probeRes = await claude.probe({ cwd: tmp, homeDir: fakeHome, workBrainDir, sandboxTier: 'seatbelt_ro' })
    assert.equal(probeRes.available, true)
    assert.equal(claudeProbeCalls, 1)

    const claudeHandle = await claude.start({
      sessionId: 'sess_r5_claude',
      sessionTmpDir: captureDir,
      runId: 'run_r5_claude',
      cwd: tmp,
      homeDir: fakeHome,
      workBrainDir,
      command: claudeScript,
      prompt: 'test',
      sandboxTier: 'seatbelt_ro',
      // Caller already passed --include-partial-messages AND inline --mcp-config containing bearer token
      commandArgs: [
        '--include-partial-messages',
        '--mcp-config',
        JSON.stringify({ mcpServers: { s: { headers: { Authorization: 'Bearer super-secret-mcp-token' } } } }),
      ],
    })
    t.after(() => claude.dispose(claudeHandle))
    assert.equal(claudeProbeCalls, 1, 'start() must reuse verified canary probe cache')

    const claudeEvents = await collectEvents(claude.events(claudeHandle), (e) => e.type === 'completed')
    assert.ok(claudeEvents.some((e) => e.type === 'started' && e.nativeSessionId === 'claude_nat_r5'))
    assert.equal(claudeHandle.nativeSessionId, 'claude_nat_r5')
    assert.equal(claudeHandle.usedTokens, 200)
    const outputText = claudeEvents
      .filter((e): e is Extract<RuntimeEvent, { type: 'delta' }> => e.type === 'delta' && e.channel === 'output')
      .map((e) => e.text)
      .join('')
    const reasoningText = claudeEvents
      .filter((e): e is Extract<RuntimeEvent, { type: 'delta' }> => e.type === 'delta' && e.channel === 'reasoning')
      .map((e) => e.text)
      .join('')
    assert.equal(outputText, 'hello', 'Must deduplicate assistant envelope text already streamed via stream_event')
    assert.equal(reasoningText, 'think-ing', 'Must deduplicate assistant envelope thinking already streamed via stream_event')

    const capturedClaude = JSON.parse(readFileSync(claudeCapture, 'utf8')) as {
      argv: string[]
      mcpFile: string | null
      mcpMode: number | null
      mcpBody: string | null
    }
    const partialCount = capturedClaude.argv.filter((a) => a === '--include-partial-messages').length
    assert.equal(partialCount, 1, 'Expected --include-partial-messages deduplicated')
    assert.equal(capturedClaude.argv.join(' ').includes('super-secret-mcp-token'), false, 'Bearer token must NEVER appear in argv')
    assert.equal(capturedClaude.mcpMode, 0o600, 'Materialized MCP config must be chmod 0600')
    assert.match(capturedClaude.mcpBody ?? '', /super-secret-mcp-token/)

    const settingsIdx = capturedClaude.argv.indexOf('--settings')
    const settingsObj = JSON.parse(capturedClaude.argv[settingsIdx + 1]!) as {
      sandbox: { autoAllowBashIfSandboxed: boolean }
      permissions: { deny: string[] }
    }
    assert.equal(settingsObj.sandbox.autoAllowBashIfSandboxed, false)
    assert.ok(settingsObj.permissions.deny.includes('Bash'))
    assert.ok(settingsObj.permissions.deny.includes('Glob'))
    assert.ok(settingsObj.permissions.deny.includes('Grep'))
    assert.ok(settingsObj.permissions.deny.includes('WebFetch'))

    // Claude fork() uses --fork-session (NEVER --resume)
    const forkedClaude: RuntimeForkResult = await claude.fork(claudeHandle, {
      prompt: 'forked prompt',
    })
    assert.equal(forkedClaude.forkMode, 'native')
    assert.equal(forkedClaude.nativeSessionId, 'claude_fork_observed')
    await claude.dispose(claudeHandle)

    // --- Codex R5 contracts ---
    const codexScript = join(tmp, 'mock-codex-r5.mjs')
    const codexCapture = join(tmp, 'codex-r5-capture.json')
    writeFileSync(
      codexScript,
      `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';
if (process.argv[2] === 'sandbox') {
  const target = process.argv[process.argv.length - 1] || '';
  if (target.includes('.ssh') || target.includes('private-brain')) {
    process.stderr.write('Operation not permitted\\n');
    process.exit(1);
  }
  process.stdout.write(fs.readFileSync(target, 'utf8'));
  process.exit(0);
}
const methods = [];
const approvalPolicies = [];
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let turnCount = 0;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  methods.push(msg.method);
  if (msg.params && msg.params.approvalPolicy) approvalPolicies.push(msg.params.approvalPolicy);
  fs.writeFileSync(${JSON.stringify(codexCapture)}, JSON.stringify({ methods, approvalPolicies }), 'utf8');
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-r5/1.0' } });
  } else if (msg.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { threadId: 'thr_r5_1' } });
  } else if (msg.method === 'thread/fork') {
    if (process.env.CODEX_FORCE_FORK_UNSUPPORTED === '1') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    } else {
      send({ jsonrpc: '2.0', id: msg.id, result: { threadId: 'thr_r5_forked' } });
    }
  } else if (msg.method === 'turn/start') {
    turnCount += 1;
    send({ jsonrpc: '2.0', id: msg.id, result: { turnId: 'turn_' + turnCount } });
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'turn-' + turnCount } });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 'turn_' + turnCount, usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } } });
  }
});
`,
      'utf8',
    )
    spawnSync('chmod', ['+x', codexScript])

    const codex = new CodexRuntimeAdapter({
      defaultCommand: codexScript,
      binaryResolver: (bin) => (bin === 'codex' || bin === codexScript ? codexScript : '/usr/bin/sandbox-exec'),
      wrapWithSeatbelt: !NESTED_SEATBELT,
    })
    const codexHandle = await codex.start({
      sessionId: 'sess_r5_codex',
      runId: 'run_r5_codex',
      cwd: tmp,
      homeDir: fakeHome,
      workBrainDir,
      command: codexScript,
      prompt: 'turn one',
      sandboxTier: 'seatbelt_rw',
      workspacePermission: 'ask',
      skipCanary: true,
    })
    try {
      const turn1Events = await collectEvents(codex.events(codexHandle), (e) => e.type === 'completed')
      const comp1 = turn1Events.find((e) => e.type === 'completed')
      assert.equal(comp1?.text, 'turn-1')
      assert.equal(comp1?.usedTokens, 30)

      // Start a second turn and verify finalText resets cleanly and tokens accumulate
      await codex.steer(codexHandle, { message: 'turn two' })
      const turn2Events = await collectEvents(
        codex.events(codexHandle),
        (_e, all) => all.filter((x) => x.type === 'completed').length >= 2,
      )
      const completedAll = turn2Events.filter((e) => e.type === 'completed')
      const comp2 = completedAll[completedAll.length - 1]
      assert.equal(comp2?.text, 'turn-2')
      assert.equal(comp2?.usedTokens, 60)

      const capturedCodex = JSON.parse(readFileSync(codexCapture, 'utf8')) as {
        methods: string[]
        approvalPolicies: string[]
      }
      assert.ok(capturedCodex.approvalPolicies.includes('on-request'), 'workspacePermission=ask must map to on-request')

      // Fork tries thread/fork cleanly
      const nativeFork = await codex.fork(codexHandle, { prompt: 'branch 1' })
      assert.equal(nativeFork.forkMode, 'native')
      assert.equal(nativeFork.nativeSessionId, 'thr_r5_forked')
    } finally {
      await codex.dispose(codexHandle)
    }

    // When thread/fork is unsupported, honestly degrade to summary_snapshot (NEVER thread/resume)
    const codexUnsupportedHandle = await codex.start({
      sessionId: 'sess_r5_codex_unsup',
      runId: 'run_r5_codex_unsup',
      cwd: tmp,
      homeDir: fakeHome,
      workBrainDir,
      command: codexScript,
      prompt: 'turn one',
      sandboxTier: 'seatbelt_rw',
      envAllowlist: { CODEX_FORCE_FORK_UNSUPPORTED: '1' },
      skipCanary: true,
    })
    try {
      await collectEvents(codex.events(codexUnsupportedHandle), (e) => e.type === 'completed')
      const fallbackFork = await codex.fork(codexUnsupportedHandle, { prompt: 'branch fallback' })
      assert.equal(fallbackFork.forkMode, 'summary_snapshot')
      assert.match(fallbackFork.nativeSessionId, /^codex_snap_/)
      const postFallback = JSON.parse(readFileSync(codexCapture, 'utf8')) as { methods: string[] }
      assert.equal(postFallback.methods.includes('thread/resume'), false)
    } finally {
      await codex.dispose(codexUnsupportedHandle)
    }
  })

  it('enforces R5 ACP decoupled prompt timeout, systemPrompt, multi-turn completedEmitted reset, and switchModel', async (t) => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'r5-acp-')))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const scriptPath = join(tmp, 'mock-acp-r5.mjs')
    const capturePath = join(tmp, 'acp-capture.json')

    writeFileSync(
      scriptPath,
      `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';
const captured = { argv: process.argv.slice(2), newParams: null, prompts: [], switchedModels: [] };
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let turn = 0;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === 'session/new') {
    captured.newParams = msg.params;
    fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(captured), 'utf8');
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_r5_1' } });
  } else if (msg.method === 'session/set_model') {
    captured.switchedModels.push(msg.params.modelId);
    fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(captured), 'utf8');
    send({ jsonrpc: '2.0', id: msg.id, result: { modelId: msg.params.modelId } });
  } else if (msg.method === 'session/prompt') {
    turn += 1;
    captured.prompts.push(msg.params);
    fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(captured), 'utf8');
    const currentTurn = turn;
    // Delay turn 1 beyond rpcTimeoutMs (8000ms) to verify session/prompt timeout is decoupled!
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp_r5_1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'acp-turn-' + currentTurn },
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', text: 'acp-turn-' + currentTurn } });
    }, currentTurn === 1 ? 8200 : 30);
  } else if (msg.method) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
  }
});
`,
      'utf8',
    )
    chmodSync(scriptPath, 0o755)

    const acp = new AcpRuntimeAdapter({
      defaultCommand: scriptPath,
      rpcTimeoutMs: 8_000,
      wrapWithSeatbelt: false,
      binaryResolver: (bin) => (bin === 'sandbox-exec' || bin === '/usr/bin/sandbox-exec' ? '/usr/bin/sandbox-exec' : null),
    })

    const handle = await acp.start({
      sessionId: 'sess_acp_r5',
      runId: 'run_acp_r5',
      cwd: tmp,
      command: scriptPath,
      args: ['--agent-flag', 'val1'],
      systemPrompt: 'Strictly obey policy',
      prompt: 'slow prompt',
      timeoutMs: 25_000,
      sandboxTier: 'seatbelt_ro',
      skipCanary: true,
    })

    try {
      const turn1Events = await collectEvents(acp.events(handle), (e) => e.type === 'completed', 20_000)
      assert.ok(turn1Events.some((e) => e.type === 'completed' && e.text === 'acp-turn-1'))

      const sw = await acp.switchModel(handle, 'claude-sonnet-4-6')
      assert.equal(sw.status, 'applied')
      assert.equal(sw.appliedModel, 'claude-sonnet-4-6')
      assert.equal(handle.desiredModel, 'claude-sonnet-4-6')
      assert.equal(handle.appliedModel, 'claude-sonnet-4-6')
      assert.equal(handle.appliedEvidence, 'acp_session_set_model')

      await acp.steer(handle, { message: 'second turn' })
      const turn2Events = await collectEvents(
        acp.events(handle),
        (_e, all) => all.filter((x) => x.type === 'completed').length >= 2,
        15_000,
      )
      assert.ok(turn2Events.some((e) => e.type === 'completed' && e.text === 'acp-turn-2'))

      const captured = JSON.parse(readFileSync(capturePath, 'utf8')) as {
        argv: string[]
        newParams: Record<string, unknown>
        switchedModels: string[]
      }
      assert.deepEqual(captured.argv, ['--agent-flag', 'val1'])
      assert.equal(captured.newParams.systemPrompt, 'Strictly obey policy')
      assert.deepEqual(captured.switchedModels, ['claude-sonnet-4-6'])
    } finally {
      await acp.dispose(handle)
    }
  })

  it('enforces R5 PTY adapter via injected node-pty transport AND real native macOS PTY (isatty, resize, clean EOF)', async (t) => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'r5-pty-')))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const homeDir = join(tmp, 'home')
    mkdirSync(homeDir, { recursive: true })
    const mockSrt = join(tmp, 'mock-srt.mjs')
    writeFileSync(
      mockSrt,
      `#!${process.execPath}
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
const dashIdx = args.indexOf('--');
const cmdArgs = dashIdx >= 0 ? args.slice(dashIdx + 1) : args;
const child = spawn(cmdArgs[0], cmdArgs.slice(1), { stdio: 'inherit' });
child.on('close', (code) => process.exit(code ?? 0));
`,
      'utf8',
    )
    chmodSync(mockSrt, 0o755)

    // 1. Mock node-pty transport contract
    const ptyWrites: string[] = []
    const ptyResizes: Array<[number, number]> = []
    let ptyKilled = false
    let dataCb: ((d: string) => void) | undefined
    let exitCb: ((ev: { exitCode: number; signal?: number }) => void) | undefined

    const mockPty = new PtyRuntimeAdapter({
      binaryResolver: (bin) => (bin === 'srt' ? mockSrt : null),
      nodePtyLoader: async () => ({
        spawn: (_file, _args, opts) => {
          assert.equal(opts.cols, 80)
          assert.equal(opts.rows, 24)
          const proc: NodePtyProcess = {
            pid: 90909,
            onData(fn) { dataCb = fn },
            onExit(fn) { exitCb = fn },
            write(d) {
              ptyWrites.push(d)
              dataCb?.(`PTY:${d}`)
            },
            resize(c, r) { ptyResizes.push([c, r]) },
            kill() {
              ptyKilled = true
              exitCb?.({ exitCode: 0 })
            },
          }
          return proc
        },
      }),
    })

    // Non-srt tier is rejected fail-closed
    await assert.rejects(
      () =>
        mockPty.start({
          sessionId: 'sess_pty_bad_tier',
          runId: 'run_bad_tier',
          cwd: tmp,
          homeDir,
          command: '/bin/sh',
          prompt: 'hi',
          sandboxTier: 'seatbelt_ro',
          skipCanary: true,
        }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
    )

    const mockHandle = await mockPty.start({
      sessionId: 'sess_node_pty',
      runId: 'run_node_pty',
      cwd: tmp,
      homeDir,
      command: '/bin/sh',
      prompt: 'hi node-pty',
      sandboxTier: 'srt',
      skipCanary: true,
    })
    assert.equal(mockHandle.appliedEvidence, 'node_pty_srt')
    await mockPty.resize(mockHandle, 132, 42)
    await mockPty.sendEof(mockHandle)
    assert.deepEqual(ptyResizes, [[132, 42]])
    assert.equal(ptyWrites.includes('\x04'), true)
    await mockPty.dispose(mockHandle)
    assert.equal(ptyKilled, true)

    // 2. Real native macOS PTY fallback (without node-pty): isatty()===true, resize, clean EOF
    if (process.platform === 'darwin') {
      const nativePty = new PtyRuntimeAdapter({
        binaryResolver: (bin, env) => (bin === 'srt' ? mockSrt : defaultBinaryResolver(bin, env)),
        nodePtyLoader: async () => null,
      })
      const nativeHandle = await nativePty.start({
        sessionId: 'sess_native_pty',
        runId: 'run_native_pty',
        cwd: tmp,
        homeDir,
        command: process.execPath,
        commandArgs: [
          '-e',
          `
          const readline = require('node:readline');
          console.log('IS_TTY=' + Boolean(process.stdout.isTTY));
          process.stdout.on('resize', () => {
            console.log('RESIZED=' + process.stdout.columns + 'x' + process.stdout.rows);
          });
          const rl = readline.createInterface({ input: process.stdin });
          rl.on('line', (line) => console.log('LINE=' + line));
          rl.on('close', () => { console.log('CLEAN_EOF'); process.exit(0); });
          `,
        ],
        prompt: '',
        sandboxTier: 'srt',
        skipCanary: true,
      })
      try {
        const bootEvents = await collectEvents(
          nativePty.events(nativeHandle),
          (e) => e.type === 'delta' && e.text.includes('IS_TTY=true'),
          15_000,
        )
        assert.ok(
          bootEvents.some((e) => e.type === 'delta' && e.text.includes('IS_TTY=true')),
          `Expected IS_TTY=true, got: ${JSON.stringify(bootEvents)}`,
        )

        await nativePty.resize(nativeHandle, 120, 40)
        await nativePty.steer(nativeHandle, { message: 'ping' })
        // Give child a moment to read line, then send clean EOF (\x04)
        await new Promise((r) => setTimeout(r, 80))
        await nativePty.sendEof(nativeHandle)

        const exitEvents = await collectEvents(
          nativePty.events(nativeHandle),
          (e) => e.type === 'exited',
          15_000,
        )
        const combined = exitEvents
          .filter((e): e is Extract<RuntimeEvent, { type: 'delta' }> => e.type === 'delta')
          .map((e) => e.text)
          .join('')
        assert.match(combined, /LINE=ping/)
        assert.match(combined, /CLEAN_EOF/)
        assert.ok(exitEvents.some((e) => e.type === 'exited' && e.exitCode === 0))
      } finally {
        await nativePty.dispose(nativeHandle)
      }
    }
  })

  it('enforces chmod 0700 on ephemeral CA dir and 0600 on public cert without touching private key on disk', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'r9-ca-perms-')))
    const caDir = join(tmp, 'ca-perms')
    const broker = new EgressBroker({
      socketPath: join(tmp, 'egress.sock'),
      allowedDomains: [],
      checkDnsPrivateIp: false,
    })
    try {
      const certPath = broker.writeCaCertFile(caDir)
      assert.equal(lstatSync(certPath).isFile(), true)
      assert.equal(statSync(caDir).mode & 0o777, 0o700)
      assert.equal(statSync(certPath).mode & 0o777, 0o600)
      assert.equal(existsSync(join(caDir, 'ephemeral-ca.key')), false)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('enforces M2 Seatbelt exact loopbackProxyPort pinning, Linux bwrap --unshare-net + socat bridge, and fail-closed runSandboxedCommand', async (t) => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'm2-sandbox-cmd-')))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const fakeHome = join(tmp, 'home')
    const caDir = join(fakeHome, '.mec', 'certs')
    mkdirSync(caDir, { recursive: true })
    const caCertPath = join(caDir, 'aiu-egress-ca.pem')
    writeFileSync(caCertPath, '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n', { mode: 0o600 })

    // 1. Seatbelt profile pins ONLY exact loopbackProxyPort (never localhost:*) and allows literal caCertPath even under ~/.mec
    const profile = buildSeatbeltProfile({
      cwd: tmp,
      homeDir: fakeHome,
      caCertPath,
      loopbackProxyPort: 41234,
      readOnly: true,
    })
    assert.ok(profile.includes('(deny network*)'))
    assert.ok(profile.includes('(allow network-outbound (remote ip "localhost:41234"))'))
    assert.equal(profile.includes('localhost:*'), false)
    assert.ok(profile.includes(`(allow file-read* (literal "${caCertPath}"))`))
    if (process.platform === 'darwin') {
      const syntax = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/usr/bin/true'], { encoding: 'utf8' })
      assert.notEqual(syntax.status, 65, `Invalid SBPL syntax: ${syntax.stderr}`)
    }

    // 2. Linux bwrap spec includes --unshare-net, UDS bind, socat bridge, caCertPath ro-bind, and loopback proxy env
    const udsSock = join(tmp, 'egress.sock')
    writeFileSync(udsSock, '', 'utf8')
    const bwrapSpec = buildLinuxBwrapSandboxSpec({
      cwd: tmp,
      command: '/usr/bin/node',
      args: ['-v'],
      homeDir: fakeHome,
      udsProxySocketPath: udsSock,
      caCertPath,
      egressSessionToken: 'aiust_v1.test.tok',
      socatBridgePort: 18123,
      binaryResolver: (bin) => (bin === 'bwrap' ? '/usr/bin/bwrap' : bin === 'socat' ? '/usr/bin/socat' : null),
    })
    assert.equal(bwrapSpec.unshareNet, true)
    assert.ok(bwrapSpec.args.includes('--unshare-net'))
    assert.ok(bwrapSpec.args.includes(udsSock))
    assert.ok(bwrapSpec.args.includes(caCertPath))
    assert.match(bwrapSpec.args.join(' '), /TCP-LISTEN:18123,bind=127\.0\.0\.1,fork,reuseaddr UNIX-CONNECT:/)
    assert.equal(bwrapSpec.env.HTTP_PROXY, 'http://mec:aiust_v1.test.tok@127.0.0.1:18123')
    assert.equal(bwrapSpec.env.HTTPS_PROXY, 'http://mec:aiust_v1.test.tok@127.0.0.1:18123')
    assert.equal(bwrapSpec.env.http_proxy, bwrapSpec.env.HTTP_PROXY)
    assert.equal(bwrapSpec.env.https_proxy, bwrapSpec.env.HTTPS_PROXY)
    assert.equal(bwrapSpec.env.SSL_CERT_FILE, caCertPath)
    assert.equal(bwrapSpec.env.NODE_EXTRA_CA_CERTS, caCertPath)
    assert.equal(bwrapSpec.env.GIT_SSL_CAINFO, caCertPath)
    assert.equal(bwrapSpec.env.MEC_EGRESS_PROXY_PORT, '18123')

    // 3. runSandboxedCommand fails closed (ZERO env_only fallback) when sandbox binary missing or unsupported platform
    await assert.rejects(
      () =>
        runSandboxedCommand({
          cwd: tmp,
          command: '/bin/echo',
          args: ['hi'],
          platform: 'darwin',
          binaryResolver: () => null,
        }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'sandbox_unavailable',
    )
    await assert.rejects(
      () =>
        runSandboxedCommand({
          cwd: tmp,
          command: '/bin/echo',
          args: ['hi'],
          platform: 'linux',
          binaryResolver: () => null,
        }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'missing_dependency',
    )

    // 4. runSandboxedCommand wraps in sandbox-exec (darwin) and bwrap (linux) via commandRunner seam
    const macCalls: Array<{ cmd: string; args: readonly string[]; env: Record<string, string> }> = []
    const macRes = await runSandboxedCommand({
      cwd: tmp,
      command: '/bin/echo',
      args: ['ok'],
      platform: 'darwin',
      loopbackProxyPort: 41234,
      caCertPath,
      egressSessionToken: 'aiust_v1.test.tok',
      binaryResolver: (bin) => (bin.endsWith('sandbox-exec') ? '/usr/bin/sandbox-exec' : null),
      commandRunner: async (cmd, args, opts) => {
        macCalls.push({ cmd, args, env: opts.env })
        return { exitCode: 0, stdout: 'ok\n', stderr: '' }
      },
    })
    assert.equal(macRes.ok, true)
    assert.equal(macRes.sandbox, 'seatbelt')
    assert.equal(macCalls.length, 1)
    assert.equal(macCalls[0]!.cmd, '/usr/bin/sandbox-exec')
    assert.equal(macCalls[0]!.args[0], '-f')
    assert.equal(macCalls[0]!.env.HTTP_PROXY, 'http://mec:aiust_v1.test.tok@127.0.0.1:41234')
    assert.equal(macCalls[0]!.env.GIT_SSL_CAINFO, caCertPath)
    assert.equal(macCalls[0]!.env.MEC_EGRESS_PROXY_PORT, '41234')

    const linuxRes = await runSandboxedCommand({
      cwd: tmp,
      command: '/bin/echo',
      args: ['ok'],
      platform: 'linux',
      udsProxySocketPath: udsSock,
      caCertPath,
      binaryResolver: (bin) => (bin === 'bwrap' ? '/usr/bin/bwrap' : bin === 'socat' ? '/usr/bin/socat' : null),
      commandRunner: async (cmd, args) => {
        assert.equal(cmd, '/usr/bin/bwrap')
        assert.ok(args.includes('--unshare-net'))
        return { exitCode: 0, stdout: 'ok\n', stderr: '' }
      },
    })
    assert.equal(linuxRes.ok, true)
    assert.equal(linuxRes.sandbox, 'bwrap')
  })

  it('routes real curl and Node HTTPS through EgressBroker loopback TLS MITM proxy with ephemeral CA & JIT Vault secret injection', async (t) => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'm2-loopback-e2e-')))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const caDir = join(tmp, 'ca')
    const vault = new HeadlessFileVault({
      filePath: join(tmp, 'vault.enc.json'),
      masterKey: 'm2-loopback-master-key',
    })
    const realSecret = 'sk-m2-live-vault-secret-55555'
    await vault.setSecret('openai.apiKey', realSecret)

    const tokenSecret = 'm2-session-hmac-secret'
    const token = signSessionToken(
      {
        sessionId: 'sess_m2_lb',
        runId: 'run_m2_lb',
        owner: 'owner',
        maxSensitivity: 'normal',
        allowedTools: [],
        ttlSeconds: 600,
      },
      tokenSecret,
    )

    const broker = new EgressBroker({
      socketPath: join(tmp, 'egress.sock'),
      caCertDir: caDir,
      allowedDomains: ['api.openai.com'],
      isolatedDomainExclusions: ['*.feishu.cn'],
      tlsMitm: true,
      requireSniMatch: true,
      checkDnsPrivateIp: false,
      vault,
      sessionTokenSecret: tokenSecret,
      requireSessionToken: true,
      credentialRules: [
        {
          id: 'openai_m2',
          hostPattern: 'api.openai.com',
          vaultKey: 'openai.apiKey',
          placeholderValue: 'mec-placeholder-m2',
          sourceHeader: 'authorization',
          targetHeader: 'authorization',
          headerPrefix: 'Bearer ',
        },
      ],
      upstreamHandler: async (req) => {
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json', 'x-secret-echo': req.headers.authorization ? String(req.headers.authorization) : '' },
          body: JSON.stringify({
            ok: true,
            sawRealSecret: req.headers.authorization === `Bearer ${realSecret}`,
            leakedAuth: req.headers.authorization,
          }),
        }
      },
    })

    try {
      const certPath = broker.writeCaCertFile(caDir)
      assert.equal(statSync(certPath).mode & 0o777, 0o600)

      let loopback: { host: string; port: number; url: string } | null = null
      try {
        loopback = await broker.listenLoopback()
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code !== 'EPERM' && code !== 'EACCES') throw err
        t.diagnostic('Loopback bind denied by outer test sandbox (EPERM); skipping real TCP curl check')
      }

      if (loopback) {
        const proxyEnv = broker.getLoopbackProxyEnv(token)
        assert.equal(proxyEnv.MEC_EGRESS_PROXY_PORT, String(loopback.port))
        assert.equal(proxyEnv.GIT_SSL_CAINFO, certPath)
        assert.equal(proxyEnv.SSL_CERT_FILE, certPath)
        assert.equal(proxyEnv.NODE_EXTRA_CA_CERTS, certPath)
        assert.equal(proxyEnv.http_proxy, proxyEnv.HTTP_PROXY)
        assert.equal(proxyEnv.https_proxy, proxyEnv.HTTPS_PROXY)
        assert.equal(proxyEnv.OPENAI_API_KEY, undefined)

        const canConnectLoopback = await new Promise<boolean>((resolveConn) => {
          const sock = net.connect({ host: loopback.host, port: loopback.port })
          sock.once('connect', () => {
            sock.destroy()
            resolveConn(true)
          })
          sock.once('error', () => {
            sock.destroy()
            resolveConn(false)
          })
        })

        if (canConnectLoopback) {
          // 1. Real curl over loopback HTTP CONNECT + TLS MITM + ephemeral CA
          const curlBin = defaultBinaryResolver('curl')
          if (curlBin) {
            const runClient = promisify(execFile)
            const curlRes = await runClient(
              curlBin,
              [
                '-sS',
                '--fail-with-body',
                '-H',
                'Authorization: Bearer mec-placeholder-m2',
                'https://api.openai.com/v1/models',
              ],
              {
                env: {
                  PATH: process.env.PATH ?? '/usr/bin:/bin',
                  ...proxyEnv,
                },
                encoding: 'utf8',
                timeout: 8_000,
              },
            )
            const parsed = JSON.parse(curlRes.stdout) as { ok: boolean; sawRealSecret: boolean; leakedAuth: string }
            assert.equal(parsed.ok, true)
            assert.equal(parsed.sawRealSecret, true)
            assert.equal(curlRes.stdout.includes(realSecret), false)
            assert.match(parsed.leakedAuth, /\[REDACTED\]/)

            // Blocked domain returns 403 via loopback proxy
            await assert.rejects(promisify(execFile)(
              curlBin,
              ['-sS', '-o', '/dev/null', '-w', '%{http_code}', 'https://open.feishu.cn/api'],
              {
                env: {
                  PATH: process.env.PATH ?? '/usr/bin:/bin',
                  ...proxyEnv,
                },
                encoding: 'utf8',
                timeout: 8_000,
              },
            ), (err: NodeJS.ErrnoException) => Number(err.code) === 56)
          }

          // 2. Real Node child process using NODE_EXTRA_CA_CERTS + HTTPS_PROXY CONNECT over loopback TCP
          const nodeChild = await promisify(execFile)(
            process.execPath,
            [
              '-e',
              `
              const http = require('node:http');
              const tls = require('node:tls');
              const proxyUrl = new URL(process.env.HTTPS_PROXY);
              const auth = 'Basic ' + Buffer.from(decodeURIComponent(proxyUrl.username) + ':' + decodeURIComponent(proxyUrl.password)).toString('base64');
              const c = http.request({
                host: proxyUrl.hostname,
                port: Number(proxyUrl.port),
                method: 'CONNECT',
                path: 'api.openai.com:443',
                headers: { Host: 'api.openai.com:443', 'Proxy-Authorization': auth },
              });
              c.on('connect', (res, sock) => {
                if (res.statusCode !== 200) process.exit(2);
                const t = tls.connect({ socket: sock, servername: 'api.openai.com', rejectUnauthorized: true }, () => {
                  t.write('GET /v1/models HTTP/1.1\\r\\nHost: api.openai.com\\r\\nAuthorization: Bearer mec-placeholder-m2\\r\\nConnection: close\\r\\n\\r\\n');
                });
                let out = '';
                t.on('data', (d) => { out += d.toString('utf8'); });
                t.on('end', () => { process.stdout.write(out); process.exit(0); });
                t.on('error', (e) => { console.error(e); process.exit(3); });
              });
              c.on('error', (e) => { console.error(e); process.exit(4); });
              c.end();
              `,
            ],
            {
              env: {
                PATH: process.env.PATH ?? '/usr/bin:/bin',
                ...proxyEnv,
              },
              encoding: 'utf8',
              timeout: 8_000,
            },
          )
          assert.match(nodeChild.stdout, /"sawRealSecret":true/)
          assert.equal(nodeChild.stdout.includes(realSecret), false)
        } else {
          t.diagnostic('Loopback TCP connect denied by outer Seatbelt (EPERM); verifying TLS MITM via proxyEnv + in-process duplexPair')
          const proxyUrl = new URL(proxyEnv.HTTPS_PROXY!)
          const basicAuth = 'Basic ' + Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')
          const caPemFromEnv = readFileSync(proxyEnv.SSL_CERT_FILE!, 'utf8')
          const mitmRes = await inProcessConnectMitmHttpsRequest({
            broker,
            connectAuthority: 'api.openai.com:443',
            caCertPem: caPemFromEnv,
            proxyHeaders: { 'Proxy-Authorization': basicAuth },
            method: 'GET',
            path: '/v1/models',
            headers: { Authorization: 'Bearer mec-placeholder-m2' },
          })
          assert.equal(mitmRes.connectStatusCode, 200)
          assert.equal(mitmRes.statusCode, 200)
          const parsed = JSON.parse(mitmRes.body ?? '{}') as { ok: boolean; sawRealSecret: boolean; leakedAuth: string }
          assert.equal(parsed.ok, true)
          assert.equal(parsed.sawRealSecret, true)
          assert.equal((mitmRes.body ?? '').includes(realSecret), false)
          assert.match(parsed.leakedAuth, /\[REDACTED\]/)
        }
      }
    } finally {
      await broker.close()
    }
  })
})
