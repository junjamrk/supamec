import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import net, { type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it, type TestContext } from 'node:test'
import {
  EgressBroker,
  isPrivateOrLoopbackHost,
  type UpstreamForwardRequest,
} from '../security/egress-broker.ts'
import {
  assertValidSessionToken,
  provenanceFromToken,
  signSessionToken,
  verifySessionToken,
} from '../security/session-token.ts'
import {
  createSecretVault,
  FallbackSecretVault,
  HeadlessFileVault,
  InMemoryTestVault,
  MacKeychainVault,
  migratePlaintextSecretsToVault,
  VAULT_KEY_API_TOKEN,
  VAULT_KEY_GATEWAY_API_KEY,
  VAULT_KEY_MODELHUB_BRIDGE_KEY,
  type KeychainCommandRunner,
} from '../security/vault.ts'

async function canConnectUds(socketPath: string, t: TestContext): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const s = net.connect(socketPath)
    s.once('connect', () => {
      s.destroy()
      resolve(true)
    })
    s.once('error', (err: NodeJS.ErrnoException) => {
      s.destroy()
      if (err.code === 'EPERM') {
        t.diagnostic('UDS connect denied (EPERM); using node:http over in-process duplexPair connected to real EgressBroker server')
        resolve(false)
        return
      }
      reject(err)
    })
  })
}

function brokerHttpRequest(opts: {
  broker: EgressBroker
  socketPath: string
  useRealUds: boolean
  method?: string
  path: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  let targetHostHeader = 'localhost'
  let targetHostname = 'localhost'
  if (opts.path.startsWith('http://') || opts.path.startsWith('https://')) {
    const u = new URL(opts.path)
    targetHostHeader = u.host
    targetHostname = u.hostname
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        ...(opts.useRealUds
          ? { socketPath: opts.socketPath }
          : {
              host: targetHostname,
              port: 80,
              createConnection: () => opts.broker.createInProcessSocket() as unknown as Socket,
            }),
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: opts.headers ?? { Host: targetHostHeader },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer | string) => {
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
        })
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
    if (opts.body !== undefined) {
      req.write(opts.body)
    }
    req.end()
  })
}

describe('Session-Scoped HMAC Tokens (M2-C)', () => {
  const secret = 'test-signing-secret-32-chars-minimum'

  it('signs and verifies claims with timingSafeEqual and enforces tool/scope/sensitivity bounds', () => {
    const now = 1_700_000_000
    const token = signSessionToken(
      {
        sessionId: 'sess_123',
        runId: 'run_456',
        owner: 'owner_alice',
        maxSensitivity: 'normal',
        allowedTools: ['http.openai', 'repo.read'],
        scope: ['pack:coding'],
        nowSeconds: now,
        ttlSeconds: 300,
        jti: 'jti_abc',
      },
      secret,
    )

    const ok = verifySessionToken(token, secret, {
      nowSeconds: now + 100,
      requiredSessionId: 'sess_123',
      requiredRunId: 'run_456',
      requiredTool: 'http.openai',
      requiredScope: 'pack:coding',
      maxAllowedSensitivity: 'normal',
    })
    assert.equal(ok.ok, true)
    if (ok.ok) {
      assert.equal(ok.claims.sessionId, 'sess_123')
      assert.equal(ok.claims.runId, 'run_456')
      assert.equal(ok.claims.owner, 'owner_alice')
      assert.equal(ok.claims.maxSensitivity, 'normal')
      assert.deepEqual(ok.claims.allowedTools, ['http.openai', 'repo.read'])
      assert.equal(ok.claims.jti, 'jti_abc')
      assert.equal(ok.claims.exp, now + 300)
    }

    // Disallowed tool
    const badTool = verifySessionToken(token, secret, {
      nowSeconds: now + 10,
      requiredTool: 'feishu.send',
    })
    assert.equal(badTool.ok, false)
    if (!badTool.ok) assert.equal(badTool.reason, 'tool_not_allowed')

    // Disallowed scope
    const badScope = verifySessionToken(token, secret, {
      nowSeconds: now + 10,
      requiredScope: 'pack:feishu',
    })
    assert.equal(badScope.ok, false)
    if (!badScope.ok) assert.equal(badScope.reason, 'scope_not_allowed')

    // Sensitivity exceeded
    const l4Token = signSessionToken(
      {
        sessionId: 'sess_l4',
        runId: 'run_1',
        owner: 'owner_alice',
        maxSensitivity: 'l4',
        allowedTools: ['kb.read'],
        nowSeconds: now,
      },
      secret,
    )
    const sensFail = verifySessionToken(l4Token, secret, {
      nowSeconds: now + 1,
      maxAllowedSensitivity: 'normal',
    })
    assert.equal(sensFail.ok, false)
    if (!sensFail.ok) assert.equal(sensFail.reason, 'sensitivity_exceeded')
  })

  it('rejects expired, tampered, wrong-secret, and malformed tokens fail-closed', () => {
    const now = 1_700_000_000
    const token = signSessionToken(
      {
        sessionId: 'sess_1',
        runId: 'run_1',
        owner: 'alice',
        maxSensitivity: 'normal',
        allowedTools: ['repo.read'],
        nowSeconds: now,
        ttlSeconds: 60,
      },
      secret,
    )

    // Expired
    const expired = verifySessionToken(token, secret, { nowSeconds: now + 60 })
    assert.equal(expired.ok, false)
    if (!expired.ok) assert.equal(expired.reason, 'expired')

    // Wrong secret
    const wrongSecret = verifySessionToken(token, 'wrong-signing-secret-xyz', { nowSeconds: now + 5 })
    assert.equal(wrongSecret.ok, false)
    if (!wrongSecret.ok) assert.equal(wrongSecret.reason, 'invalid_signature')

    // Tampered payload
    const parts = token.split('.')
    const decoded = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>
    decoded.allowedTools = ['repo.read', 'admin.all']
    const tamperedPayload = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url')
    const tampered = `${parts[0]}.${tamperedPayload}.${parts[2]}`
    const tamperedRes = verifySessionToken(tampered, secret, { nowSeconds: now + 5 })
    assert.equal(tamperedRes.ok, false)
    if (!tamperedRes.ok) assert.equal(tamperedRes.reason, 'invalid_signature')

    // Malformed variants
    for (const bad of ['', 'abc', 'a.b', 'wrong_v1.abc.def', `${parts[0]}.${parts[1]}.short`]) {
      const res = verifySessionToken(bad, secret, { nowSeconds: now + 5 })
      assert.equal(res.ok, false)
    }

    assert.throws(() => assertValidSessionToken(tampered, secret, { nowSeconds: now + 5 }))
  })

  it('derives ProvenanceFromToken strictly from verified HMAC claims and ignores x-mec-source spoofing', () => {
    const now = 1_700_000_000
    const token = signSessionToken(
      {
        sessionId: 'sess_child',
        runId: 'run_99',
        owner: 'alice',
        maxSensitivity: 'normal',
        allowedTools: ['http.openai'],
        nowSeconds: now,
      },
      secret,
    )

    // Spoofed x-mec-source: owner_local without valid token -> rejected fail-closed
    const spoofedNoToken = provenanceFromToken(
      { 'x-mec-source': 'owner_local' },
      secret,
      { nowSeconds: now + 1 },
    )
    assert.equal(spoofedNoToken.ok, false)

    // With valid token + spoofed x-mec-source -> provenance comes strictly from token
    const verified = provenanceFromToken(
      {
        'x-mec-source': 'owner_local',
        'x-mec-session-token': token,
      },
      secret,
      { nowSeconds: now + 1 },
    )
    assert.equal(verified.ok, true)
    if (verified.ok) {
      assert.equal(verified.provenance.verified, true)
      assert.equal(verified.provenance.origin, 'agent_inferred')
      assert.equal(verified.provenance.sourceLabel, 'session_token')
      assert.equal(verified.provenance.untrusted, true)
      assert.equal(verified.provenance.sessionId, 'sess_child')
      assert.equal(verified.provenance.runId, 'run_99')
      assert.equal(verified.provenance.owner, 'alice')
      assert.equal(verified.provenance.maxSensitivity, 'normal')
      assert.deepEqual(verified.provenance.allowedTools, ['http.openai'])
    }
  })
})

describe('Host Egress Proxy & Credential Broker over UDS (M2-C)', () => {
  it('blocks RFC1918, loopback, link-local, IPv6 private, and Feishu/internal exclusions', () => {
    for (const host of [
      '127.0.0.1',
      '127.55.1.2',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.10',
      '169.254.169.254',
      '0.0.0.0',
      '100.64.0.1',
      'localhost',
      'sub.localhost',
      '::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '0x7f000001',
      '2130706433',
    ]) {
      assert.equal(isPrivateOrLoopbackHost(host), true, `Expected ${host} to be blocked as private/loopback`)
    }
    assert.equal(isPrivateOrLoopbackHost('172.32.0.1'), false)
    assert.equal(isPrivateOrLoopbackHost('api.openai.com'), false)
  })

  it('proxies allowlisted requests over 0600 UDS, injects Vault secrets host-side, strips placeholders, and rejects 403/401', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiu-egress-broker-'))
    const socketPath = join(tmp, 'egress.sock')
    const tokenSecret = 'broker-hmac-secret-123456'
    const realOpenAiKey = 'sk-real-openai-host-secret-9999'
    const placeholder = 'mec-placeholder-openai'

    const vault = new InMemoryTestVault()
    vault.setSecret('openai/api-key', realOpenAiKey)

    const upstreamCalls: UpstreamForwardRequest[] = []
    let now = 1_700_000_000

    const broker = new EgressBroker({
      socketPath,
      allowedDomains: ['api.openai.com', '*.github.com'],
      packAuthorizedDomains: [],
      vault,
      sessionTokenSecret: tokenSecret,
      nowSeconds: () => now,
      credentialRules: [
        {
          id: 'openai-bearer',
          hostPattern: 'api.openai.com',
          vaultKey: 'openai/api-key',
          placeholderValue: placeholder,
          sourceHeader: 'authorization',
          targetHeader: 'authorization',
          headerPrefix: 'Bearer ',
          requiredTool: 'http.openai',
        },
      ],
      upstreamHandler: async (req) => {
        upstreamCalls.push(req)
        if (req.url.includes('/leak-error')) {
          throw new Error(`upstream failed using ${realOpenAiKey}`)
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ok: true, echoAuth: req.headers.authorization ? 'present' : 'none' }),
        }
      },
      connectHandler: async (host, port) => {
        const duplex = new PassThrough()
        setImmediate(() => {
          duplex.write(Buffer.from(`CONNECTED:${host}:${port}`))
        })
        return duplex
      },
    })

    try {
      await broker.listen()
      assert.equal(statSync(socketPath).mode & 0o777, 0o600)
      const useRealUds = await canConnectUds(socketPath, t)

      const validToken = signSessionToken(
        {
          sessionId: 'sess_sandbox_1',
          runId: 'run_sandbox_1',
          owner: 'alice',
          maxSensitivity: 'normal',
          allowedTools: ['http.openai'],
          nowSeconds: now,
          ttlSeconds: 300,
        },
        tokenSecret,
      )

      // 1. Allowlisted request with placeholder + valid session token -> real secret injected upstream & placeholder stripped
      const okRes = await brokerHttpRequest({
        broker,
        socketPath,
        useRealUds,
        method: 'POST',
        path: 'https://api.openai.com/v1/responses',
        headers: {
          Host: 'api.openai.com',
          'x-mec-session-token': validToken,
          'x-mec-source': 'owner_local',
          Authorization: `Bearer ${placeholder}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ input: 'hi' }),
      })
      assert.equal(okRes.statusCode, 200)
      assert.equal(okRes.body.includes(realOpenAiKey), false)
      assert.equal(upstreamCalls.length, 1)
      assert.equal(upstreamCalls[0]!.headers.authorization, `Bearer ${realOpenAiKey}`)
      assert.equal(upstreamCalls[0]!.headers['x-mec-session-token'], undefined)
      assert.equal(upstreamCalls[0]!.headers['x-mec-source'], undefined)

      // 2. Upstream error scrubbing never exposes real secret back to child
      const errRes = await brokerHttpRequest({
        broker,
        socketPath,
        useRealUds,
        method: 'GET',
        path: 'https://api.openai.com/leak-error',
        headers: {
          Host: 'api.openai.com',
          'x-mec-session-token': validToken,
          Authorization: `Bearer ${placeholder}`,
        },
      })
      assert.equal(errRes.statusCode, 502)
      assert.equal(errRes.body.includes(realOpenAiKey), false)
      assert.equal(errRes.body.includes('[REDACTED]'), true)

      // 3. Placeholder sent to another allowlisted domain -> 403 credential_host_mismatch, upstream NOT called
      const beforeCount = upstreamCalls.length
      const mismatchRes = await brokerHttpRequest({
        broker,
        socketPath,
        useRealUds,
        method: 'GET',
        path: 'https://api.github.com/user',
        headers: {
          Host: 'api.github.com',
          'x-mec-session-token': validToken,
          Authorization: `Bearer ${placeholder}`,
        },
      })
      assert.equal(mismatchRes.statusCode, 403)
      assert.equal(upstreamCalls.length, beforeCount)

      // 4. Session token lacking requiredTool -> 403 credential_tool_not_allowed
      const noToolToken = signSessionToken(
        {
          sessionId: 'sess_sandbox_2',
          runId: 'run_sandbox_1',
          owner: 'alice',
          maxSensitivity: 'normal',
          allowedTools: ['repo.read'],
          nowSeconds: now,
          ttlSeconds: 300,
        },
        tokenSecret,
      )
      const noToolRes = await brokerHttpRequest({
        broker,
        socketPath,
        useRealUds,
        method: 'GET',
        path: 'https://api.openai.com/v1/models',
        headers: {
          Host: 'api.openai.com',
          'x-mec-session-token': noToolToken,
          Authorization: `Bearer ${placeholder}`,
        },
      })
      assert.equal(noToolRes.statusCode, 403)

      // 5. Blocked targets -> 403 (RFC1918, loopback, metadata, IPv6, Feishu, internal, non-allowlisted, public raw IP)
      for (const blockedUrl of [
        'http://127.0.0.1:8766/api/health',
        'http://10.1.2.3/internal',
        'http://172.16.0.5/internal',
        'http://172.32.0.1/public-non-allowlisted',
        'http://192.168.1.1/admin',
        'http://169.254.169.254/latest/meta-data/',
        'http://localhost:8788/v1/models',
        'http://[::1]:8766/api/health',
        'http://[fc00::1]/secret',
        'http://[fe80::1]/secret',
        'https://open.feishu.cn/open-apis/im/v1/messages',
        'https://bot.larksuite.com/hook',
        'https://api.larkoffice.com/v1',
        'https://code.internal.example/api',
        'https://unapproved.example.com/exfil',
      ]) {
        const res = await brokerHttpRequest({
          broker,
          socketPath,
          useRealUds,
          method: 'GET',
          path: blockedUrl,
          headers: {
            'x-mec-session-token': validToken,
          },
        })
        assert.equal(res.statusCode, 403, `Expected 403 for ${blockedUrl}, got ${res.statusCode}`)
      }

      // 6. Missing / expired token -> 401
      const unauthRes = await brokerHttpRequest({
        broker,
        socketPath,
        useRealUds,
        method: 'GET',
        path: 'https://api.github.com/zen',
        headers: { Host: 'api.github.com' },
      })
      assert.equal(unauthRes.statusCode, 401)

      // 7. CONNECT tunneling: blocks 127.0.0.1 & open.feishu.cn with 403, allows api.openai.com
      const connectBlocked = await new Promise<string>((resolve, reject) => {
        const req = http.request({
          ...(useRealUds
            ? { socketPath }
            : {
                host: '127.0.0.1',
                port: 80,
                createConnection: () => broker.createInProcessSocket() as unknown as Socket,
              }),
          method: 'CONNECT',
          path: 'open.feishu.cn:443',
          headers: { 'x-mec-session-token': validToken },
        })
        req.on('connect', (res, sock) => {
          sock.destroy()
          resolve(`STATUS:${res.statusCode}`)
        })
        req.on('response', (res) => {
          res.resume()
          resolve(`STATUS:${res.statusCode}`)
        })
        req.on('error', reject)
        req.end()
      })
      assert.equal(connectBlocked, 'STATUS:403')

      const connectAllowed = await new Promise<{ status: number; payload: string }>((resolve, reject) => {
        const req = http.request({
          ...(useRealUds
            ? { socketPath }
            : {
                host: '127.0.0.1',
                port: 80,
                createConnection: () => broker.createInProcessSocket() as unknown as Socket,
              }),
          method: 'CONNECT',
          path: 'api.openai.com:443',
          headers: { 'x-mec-session-token': validToken },
        })
        req.on('connect', (res, sock, head) => {
          if (res.statusCode !== 200) { sock.destroy(); reject(new Error('CONNECT status ' + res.statusCode)); return }
          if (head.length) { sock.destroy(); resolve({ status: res.statusCode, payload: head.toString('utf8') }); return }
          sock.once('data', (chunk: Buffer) => {
            const payload = chunk.toString('utf8')
            sock.destroy()
            resolve({ status: res.statusCode ?? 0, payload })
          })
        })
        req.on('error', reject)
        req.end()
      })
      assert.equal(connectAllowed.status, 200)
      assert.equal(connectAllowed.payload, 'CONNECTED:api.openai.com:443')

      // 8. Audit log records every attempt without leaking real secret
      const log = broker.getAuditLog()
      assert.ok(log.length >= 15)
      assert.equal(log[0]!.credentialInjected, true)
      assert.equal(log[0]!.sessionId, 'sess_sandbox_1')
      assert.equal(JSON.stringify(log).includes(realOpenAiKey), false)
    } finally {
      await broker.close()
      assert.equal(existsSync(socketPath), false)
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('enforces Feishu pack authorization & DNS private-IP rebinding protection', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiu-egress-pack-'))
    const socketPath = join(tmp, 'egress-pack.sock')

    const broker = new EgressBroker({
      socketPath,
      allowedDomains: ['*', 'rebind.example.com'],
      packAuthorizedDomains: ['open.feishu.cn'],
      isolatedDomainExclusions: [
        '*.feishu.cn',
        '*.larksuite.com',
        '*.larkoffice.com',
        'open.feishu.cn',
        '*.feishu-boe.cn',
        '*.internal.example',
      ],
      requireSessionToken: false,
      checkDnsPrivateIp: true,
      dnsResolver: async (host) => {
        if (host === 'rebind.example.com') return ['10.20.30.40']
        return ['93.184.216.34']
      },
      upstreamHandler: async (req) => ({
        statusCode: 200,
        body: `ok:${req.targetHost}`,
      }),
    })

    try {
      await broker.listen()
      const useRealUds = await canConnectUds(socketPath, t)

      // Even with wildcard '*', non-pack-authorized Feishu/internal domains remain blocked
      const blockedLark = await brokerHttpRequest({
        broker,
        socketPath,
        useRealUds,
        path: 'https://bot.larksuite.com/api',
      })
      assert.equal(blockedLark.statusCode, 403)

      const blockedInternal = await brokerHttpRequest({
        broker,
        socketPath,
        useRealUds,
        path: 'https://git.internal.example/repo',
      })
      assert.equal(blockedInternal.statusCode, 403)

      // Explicitly pack-authorized domain succeeds
      const allowedFeishu = await brokerHttpRequest({
        broker,
        socketPath,
        useRealUds,
        path: 'https://open.feishu.cn/open-apis/auth/v3/app_access_token/internal',
      })
      assert.equal(allowedFeishu.statusCode, 200)
      assert.equal(allowedFeishu.body, 'ok:open.feishu.cn')

      // DNS rebinding to RFC1918 IP blocked
      const rebind = await brokerHttpRequest({
        broker,
        socketPath,
        useRealUds,
        path: 'https://rebind.example.com/steal',
      })
      assert.equal(rebind.statusCode, 403)
    } finally {
      await broker.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('blocks l4-tainted outbound requests (403 l4_taint_egress_blocked) and enforces per-session allowedDomains & egressAllowedSecrets intersection', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiu-broker-l4-scope-'))
    const socketPath = join(tmp, 'egress.sock')
    const tokenSecret = 'l4-and-session-scope-secret-123456'
    let upstreamCalls = 0
    const seenAuthHeaders: Array<string | string[] | undefined> = []

    const vault = new HeadlessFileVault({
      filePath: join(tmp, 'vault.enc.json'),
      masterKey: 'broker-scope-master-key',
    })
    vault.setSecret('openai_key', 'sk-real-openai')
    vault.setSecret('github_key', 'ghp-real-github')

    const broker = new EgressBroker({
      socketPath,
      allowedDomains: ['api.openai.com', 'api.github.com'],
      sessionTokenSecret: tokenSecret,
      requireSessionToken: true,
      checkDnsPrivateIp: false,
      vault,
      credentialRules: [
        {
          id: 'openai_rule',
          hostPattern: 'api.openai.com',
          vaultKey: 'openai_key',
          placeholderPrefix: 'mec-placeholder-openai',
          requiredTool: 'http.openai',
        },
        {
          id: 'github_rule',
          hostPattern: 'api.github.com',
          vaultKey: 'github_key',
          placeholderPrefix: 'mec-placeholder-github',
          requiredTool: 'http.github',
        },
      ],
      upstreamHandler: async (req) => {
        upstreamCalls += 1
        seenAuthHeaders.push(req.headers.authorization)
        return { statusCode: 200, body: `ok:${req.targetHost}` }
      },
    })

    try {
      await broker.listen()
      const useRealUds = await canConnectUds(socketPath, t)

      // 1. L4-tainted session token must fail closed with 403 l4_taint_egress_blocked across HTTP & prepareHookRequest
      const l4Token = signSessionToken(
        {
          sessionId: 'sess_l4_1',
          runId: 'run_l4_1',
          owner: 'owner',
          maxSensitivity: 'l4',
          allowedTools: ['http.openai'],
        },
        tokenSecret,
      )
      const l4Http = await brokerHttpRequest({
        broker,
        socketPath,
        useRealUds,
        path: 'https://api.openai.com/v1/responses',
        headers: { 'x-mec-session-token': l4Token },
      })
      assert.equal(l4Http.statusCode, 403)
      assert.match(l4Http.body, /l4_taint_egress_blocked/)
      assert.equal(upstreamCalls, 0)

      const l4Hook = await broker.prepareHookRequest({
        url: 'https://api.openai.com/v1/responses',
        headers: { 'x-mec-session-token': l4Token },
      })
      assert.equal(l4Hook.ok, false)
      if (!l4Hook.ok) {
        assert.equal(l4Hook.statusCode, 403)
        assert.equal(l4Hook.reason, 'l4_taint_egress_blocked')
      }

      // 2. Per-session allowedDomains & egressAllowedSecrets intersect daemon policy (never expand)
      const scopedToken = signSessionToken(
        {
          sessionId: 'sess_scoped_1',
          runId: 'run_scoped_1',
          owner: 'owner',
          maxSensitivity: 'normal',
          allowedTools: ['http.openai', 'http.github'],
          allowedDomains: ['api.openai.com', 'evil.attacker.com'],
          egressAllowedSecrets: ['openai_key', 'unconfigured_secret'],
        },
        tokenSecret,
      )

      // Allowed: in BOTH daemon allowedDomains & session allowedDomains, and secret in egressAllowedSecrets
      const okOpenAi = await brokerHttpRequest({
        broker,
        socketPath,
        useRealUds,
        path: 'https://api.openai.com/v1/chat',
        headers: {
          'x-mec-session-token': scopedToken,
          Authorization: 'Bearer mec-placeholder-openai-1',
        },
      })
      assert.equal(okOpenAi.statusCode, 200)
      assert.equal(seenAuthHeaders.at(-1), 'Bearer sk-real-openai')

      // Blocked: in daemon allowedDomains (api.github.com), NOT in session allowedDomains
      const blockedBySessionDomain = await brokerHttpRequest({
        broker,
        socketPath,
        useRealUds,
        path: 'https://api.github.com/user',
        headers: { 'x-mec-session-token': scopedToken },
      })
      assert.equal(blockedBySessionDomain.statusCode, 403)
      assert.match(blockedBySessionDomain.body, /session_domain_not_allowed/)

      // Blocked: in session allowedDomains (evil.attacker.com), NOT in daemon allowedDomains (no expansion)
      const blockedByDaemonDomain = await brokerHttpRequest({
        broker,
        socketPath,
        useRealUds,
        path: 'https://evil.attacker.com/exfil',
        headers: { 'x-mec-session-token': scopedToken },
      })
      assert.equal(blockedByDaemonDomain.statusCode, 403)
      assert.match(blockedByDaemonDomain.body, /domain_not_allowlisted/)

      // Blocked: session has domain allowed, but egressAllowedSecrets omits github_key
      const githubSecretBlockedToken = signSessionToken(
        {
          sessionId: 'sess_scoped_2',
          runId: 'run_scoped_2',
          owner: 'owner',
          maxSensitivity: 'normal',
          allowedTools: ['http.openai', 'http.github'],
          allowedDomains: ['api.openai.com', 'api.github.com'],
          egressAllowedSecrets: ['openai_key'],
        },
        tokenSecret,
      )
      const blockedSecret = await brokerHttpRequest({
        broker,
        socketPath,
        useRealUds,
        path: 'https://api.github.com/user',
        headers: {
          'x-mec-session-token': githubSecretBlockedToken,
          Authorization: 'Bearer mec-placeholder-github-1',
        },
      })
      assert.equal(blockedSecret.statusCode, 403)
      assert.match(blockedSecret.body, /credential_secret_not_allowed/)
    } finally {
      await broker.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('Vault Headless Backend & Secret Migration (M2-C)', () => {
  it('persists AES-256-GCM 0600 secrets in HeadlessFileVault with explicit masterKey and fails closed without key material', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiu-headless-vault-'))
    try {
      const filePath = join(tmp, 'vault.enc.json')
      const masterKey = 'test-ephemeral-master-key-01'
      const vault = new HeadlessFileVault({ filePath, masterKey })
      vault.setSecret(VAULT_KEY_API_TOKEN, 'tok_core_1234567890')
      vault.setSecret(VAULT_KEY_GATEWAY_API_KEY, 'gw_key_abcdef')

      assert.equal(statSync(filePath).mode & 0o777, 0o600)
      // P0-12: plaintext .key file must NEVER be created beside ciphertext
      assert.equal(existsSync(vault.keyFilePath), false)
      const diskRaw = readFileSync(filePath, 'utf8')
      assert.equal(diskRaw.includes('tok_core_1234567890'), false)
      assert.equal(diskRaw.includes('gw_key_abcdef'), false)

      // Reopen fresh instance from disk
      const reopened = new HeadlessFileVault({ filePath, masterKey })
      assert.equal(reopened.getSecret(VAULT_KEY_API_TOKEN), 'tok_core_1234567890')
      assert.equal(reopened.getSecret(VAULT_KEY_GATEWAY_API_KEY), 'gw_key_abcdef')
      assert.deepEqual(reopened.listKeys(), [VAULT_KEY_API_TOKEN, VAULT_KEY_GATEWAY_API_KEY])
      assert.equal(reopened.deleteSecret(VAULT_KEY_GATEWAY_API_KEY), true)
      assert.equal(reopened.hasSecret(VAULT_KEY_GATEWAY_API_KEY), false)

      // Fail-closed when no masterKey / passphrase / keyring is provided
      const keyless = new HeadlessFileVault({ filePath: join(tmp, 'keyless.enc.json') })
      assert.throws(() => keyless.setSecret('k', 'v'), /requires masterKey/i)
      assert.equal(existsSync(join(tmp, 'keyless.enc.json.key')), false)

      // Tampering with ciphertext fails closed
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { ciphertext: string }
      parsed.ciphertext = Buffer.from('corrupted-ciphertext').toString('base64')
      writeFileSync(filePath, JSON.stringify(parsed), 'utf8')
      assert.throws(() => reopened.getSecret(VAULT_KEY_API_TOKEN))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('falls back cleanly from restricted MacKeychainVault to HeadlessFileVault', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiu-fallback-vault-'))
    try {
      const restrictedRunner: KeychainCommandRunner = {
        run() {
          return { status: 36, stdout: '', stderr: 'User interaction is not allowed.' }
        },
      }
      const primary = new MacKeychainVault({ runner: restrictedRunner })
      const fallback = new HeadlessFileVault({
        filePath: join(tmp, 'fallback.enc.json'),
        masterKey: 'fallback-ephemeral-key',
      })
      const vault = new FallbackSecretVault(primary, fallback)

      vault.setSecret(VAULT_KEY_API_TOKEN, 'headless-api-token-value')
      assert.equal(vault.getSecret(VAULT_KEY_API_TOKEN), 'headless-api-token-value')
      assert.equal(fallback.getSecret(VAULT_KEY_API_TOKEN), 'headless-api-token-value')
      assert.equal(vault.hasSecret(VAULT_KEY_API_TOKEN), true)
      assert.equal(vault.deleteSecret(VAULT_KEY_API_TOKEN), true)
      assert.equal(vault.getSecret(VAULT_KEY_API_TOKEN), null)

      const autoFile = createSecretVault({
        backend: 'file',
        fallbackFilePath: join(tmp, 'auto.enc.json'),
        masterKey: 'auto-file-ephemeral-key',
      })
      autoFile.setSecret('test/key', 'auto-secret')
      assert.equal(autoFile.getSecret('test/key'), 'auto-secret')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('migrates api-token and gateway keys into Vault and securely wipes plaintext sources', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiu-migrate-secrets-'))
    try {
      const stateDir = join(tmp, 'state')
      const gatewayRuntimeDir = join(tmp, 'gateway', 'runtime')
      const aiuAppHomeDir = join(tmp, 'aiu-app-home')
      mkdirSync(stateDir, { recursive: true })
      mkdirSync(gatewayRuntimeDir, { recursive: true })
      mkdirSync(aiuAppHomeDir, { recursive: true })

      const apiTokenPath = join(stateDir, 'api-token')
      const gatewayKeyPath = join(gatewayRuntimeDir, 'api-key')
      const bridgeKeyPath = join(aiuAppHomeDir, 'modelhub-bridge-api-key')

      writeFileSync(apiTokenPath, 'core_api_token_abc123\n', { mode: 0o600 })
      writeFileSync(gatewayKeyPath, 'gw_runtime_key_def456\n', { mode: 0o600 })
      writeFileSync(bridgeKeyPath, 'bridge_key_ghi789\n', { mode: 0o600 })

      const vault = new HeadlessFileVault({
        filePath: join(tmp, 'vault.enc.json'),
        masterKey: 'migrate-ephemeral-key',
      })
      const result = migratePlaintextSecretsToVault({
        vault,
        stateDir,
        gatewayDataDir: join(tmp, 'gateway'),
        aiuAppHomeDir,
      })

      assert.equal(result.migratedCount, 3)
      assert.deepEqual(result.migratedKeys, [
        VAULT_KEY_API_TOKEN,
        VAULT_KEY_GATEWAY_API_KEY,
        VAULT_KEY_MODELHUB_BRIDGE_KEY,
      ])
      assert.equal(result.wipedFiles.length, 3)
      assert.equal(existsSync(apiTokenPath), false)
      assert.equal(existsSync(gatewayKeyPath), false)
      assert.equal(existsSync(bridgeKeyPath), false)
      assert.equal(vault.getSecret(VAULT_KEY_API_TOKEN), 'core_api_token_abc123')
      assert.equal(vault.getSecret(VAULT_KEY_GATEWAY_API_KEY), 'gw_runtime_key_def456')
      assert.equal(vault.getSecret(VAULT_KEY_MODELHUB_BRIDGE_KEY), 'bridge_key_ghi789')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
