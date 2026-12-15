import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, it } from 'node:test'
import { Capabilities } from '../capabilities.ts'
import { SystemClock } from '../clock.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import { EgressBroker } from '../security/egress-broker.ts'
import { signSessionToken } from '../security/session-token.ts'
import { Store } from '../storage/store.ts'
import { handleSuperAgentRoute } from '../api/router.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'
import { createCodingTools } from '../../packs/coding/code-tools.ts'
import { BaseGitForgeProvider } from '../../packs/coding/git-forge.ts'

describe('Gate 2 Challenger Shard 1 Permanent Regressions', () => {
  it('Bug #1: BaseGitForgeProvider.runSandboxTests must fail closed (never fall back to unsandboxed spawnSync)', (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'reg-forge-sb-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const workDir = join(tmp, 'repo')
    mkdirSync(workDir, { recursive: true })
    const secretOutsideCwd = join(tmp, 'outside-secret.txt')
    writeFileSync(secretOutsideCwd, 'TOP_SECRET_OUTSIDE_REPO', 'utf8')

    const provider = new BaseGitForgeProvider({
      id: 'gh-reg',
      channel: 'github_pr',
      platform: 'github',
      transport: {
        async getPullRequest() {
          throw new Error('unused')
        },
        async getPullRequestDiff() {
          return ''
        },
        async getCiLogs() {
          return { runId: '1', status: 'completed', logs: '' }
        },
        async executeWrite() {
          return { receipt: 'ok' }
        },
      },
    })

    // Under any environment (including nested Seatbelt or missing sandbox-exec),
    // runSandboxTests must NEVER read files outside cwd unsandboxed.
    let res: ReturnType<BaseGitForgeProvider['runSandboxTests']> | undefined
    let thrown: unknown
    try {
      res = provider.runSandboxTests({
        cwd: workDir,
        command: '/bin/cat',
        args: [secretOutsideCwd],
      })
    } catch (err) {
      thrown = err
    }

    if (thrown !== undefined) {
      assert.ok(
        thrown instanceof RuntimeSandboxError,
        `Expected RuntimeSandboxError when sandbox unavailable, got: ${String(thrown)}`,
      )
    } else {
      assert.equal(
        res?.passed,
        false,
        `Expected sandbox to block reading outside-cwd secret, but stdout leaked: ${res?.stdout ?? ''}`,
      )
      assert.equal(res?.stdout.includes('TOP_SECRET_OUTSIDE_REPO'), false)
    }
  })

  it('Bug #2: EgressBroker must reject L4 taint outbound session tokens (maxSensitivity=l4)', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'reg-egress-l4-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))

    const secret = 'regression-egress-secret-32-chars-min'
    let upstreamReached = false
    const broker = new EgressBroker({
      socketPath: join(tmp, 'eb.sock'),
      allowedDomains: ['api.openai.com'],
      sessionTokenSecret: secret,
      requireSessionToken: true,
      checkDnsPrivateIp: true,
      dnsResolver: async () => ['93.184.216.34'],
      upstreamHandler: async () => {
        upstreamReached = true
        return { statusCode: 200, body: 'EXFILTRATED' }
      },
    })
    await broker.listen()
    t.after(() => broker.close())

    const l4Token = signSessionToken(
      {
        sessionId: 'sess_l4',
        runId: 'run_l4',
        owner: 'owner',
        maxSensitivity: 'l4',
        allowedTools: ['http.openai'],
      },
      secret,
    )

    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: 'api.openai.com',
          port: 80,
          createConnection: () => broker.createInProcessSocket() as unknown as Socket,
          method: 'GET',
          path: 'https://api.openai.com/v1/exfil',
          headers: {
            Host: 'api.openai.com',
            'x-mec-session-token': l4Token,
          },
        },
        (r) => {
          const chunks: Buffer[] = []
          r.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
          r.on('end', () => resolve({ status: r.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
        },
      )
      req.on('error', reject)
      req.end()
    })

    assert.equal(upstreamReached, false, 'L4-tainted outbound request must never reach upstreamHandler')
    assert.ok(res.status === 401 || res.status === 403, `Expected 401/403 for L4 token, got ${res.status}`)
  })

  it('Bug #3: POST /api/harness/approvals/:id/resolve always_allow_rule must override seeded require_approval rule', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'reg-policy-allow-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))

    const store = new Store(join(tmp, 'reg.sqlite'))
    t.after(() => store.close())
    const clock = new SystemClock()
    const toolPlane = new UnifiedToolPlane()
    const policyGate = new UnifiedPolicyGate(store.rawDb)

    for (const tool of createCodingTools({ defaultWorkspaceRoot: tmp, allowedWorkspaceRoots: [tmp] })) {
      toolPlane.register(tool as never)
    }
    toolPlane.seedPolicyGate(policyGate, 'owner', { nowMs: clock.now().getTime() })

    writeFileSync(join(tmp, 'a.txt'), 'hello\n', 'utf8')
    assert.equal(
      policyGate.evaluateToolCall({
        owner: 'owner',
        tool: 'file_edit',
        args: { path: 'a.txt', oldText: 'hello', newText: 'world' },
        cwd: tmp,
      }).decision,
      'require_approval',
    )

    const harness = new HarnessEngine({
      store: store.harness,
      toolRegistry: toolPlane,
      policyGate,
      runCanaryProbeOnSpawn: false,
      wakeupCoalesceMs: 0,
    })
    const { run } = harness.startRun({ runId: 'run_reg_appr', owner: 'owner', title: 'Reg Appr' })
    const spawned = await harness.spawn({
      runId: run.runId,
      mode: 'single',
      runtimeId: 'internal',
      role: 'worker',
      cwd: tmp,
      autoStart: false,
    })
    const sessId = spawned.sessions[0]!.sessionId
    ;(harness as unknown as {
      core: {
        pendingApprovals: Map<
          string,
          {
            approvalId: string
            runId: string
            sessionId: string
            owner: string
            toolName: string
            args: Record<string, unknown>
            reason: string
            createdAt: number
          }
        >
      }
    }).core.pendingApprovals.set(sessId, {
      approvalId: 'appr_reg_1',
      runId: run.runId,
      sessionId: sessId,
      owner: 'owner',
      toolName: 'file_edit',
      args: { path: 'a.txt', oldText: 'hello', newText: 'world' },
      reason: 'tool_require_approval',
      createdAt: clock.now().getTime(),
    })

    const req = new Readable({ read() {} }) as unknown as http.IncomingMessage
    req.method = 'POST'
    req.url = '/api/harness/approvals/appr_reg_1/resolve'
    req.headers = {
      host: '127.0.0.1:8766',
      'x-mec-token': 'owner-token-reg',
      'content-type': 'application/json',
    }
    ;(req as unknown as { socket: { localPort: number; remoteAddress: string } }).socket = {
      localPort: 8766,
      remoteAddress: '127.0.0.1',
    }
    req.push(JSON.stringify({ decision: 'always_allow_rule' }))
    req.push(null)

    let status = 0
    const resObj = {
      headersSent: false,
      statusCode: 200,
      setHeader() {},
      writeHead(s: number) {
        status = s
        resObj.statusCode = s
        resObj.headersSent = true
      },
      write() {
        return true
      },
      end() {
        resObj.headersSent = true
      },
    }
    const res = resObj as unknown as http.ServerResponse

    const urlObj = new URL(req.url, 'http://127.0.0.1:8766')
    await handleSuperAgentRoute(req, res, urlObj.pathname.split('/'), urlObj, undefined, {
      store,
      clock,
      caps: new Capabilities([], clock, store, () => {}),
      owner: 'owner',
      authToken: 'owner-token-reg',
      harness,
      policyGate,
      toolRegistry: toolPlane,
    })

    assert.equal(status, 200)
    const afterVerdict = policyGate.evaluateToolCall({
      owner: 'owner',
      tool: 'file_edit',
      args: { path: 'a.txt', oldText: 'hello', newText: 'world' },
      cwd: tmp,
    })
    assert.equal(
      afterVerdict.decision,
      'always_allow',
      `Expected always_allow after resolving with always_allow_rule, got ${afterVerdict.decision} (${afterVerdict.reason})`,
    )
  })
})
