import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import { z } from 'zod'
import { VirtualClock } from '../clock.ts'
import type { Ref } from '../domain.ts'
import { HookBus } from '../hooks/bus.ts'
import { buildMcpStdioSpawnSpec, McpClientHub } from '../mcp/client-hub.ts'
import { createCoreMcpHttpHandler } from '../mcp/server.ts'
import { AutoSendBreaker, DEFAULT_BREAKER_COOLDOWN_MS } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundStore } from '../outbound/intents.ts'
import { SendModeStore } from '../outbound/send-mode.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { simulateOutboundPolicy, simulateToolPolicy } from '../policy/simulator.ts'
import { ClaudeRuntimeAdapter } from '../runtime/claude-adapter.ts'
import { CodexRuntimeAdapter } from '../runtime/codex-adapter.ts'
import type { SandboxCommandRunner } from '../runtime/sandbox.ts'
import { EgressBroker, type UpstreamForwardRequest } from '../security/egress-broker.ts'
import { createScopedPackEgressBroker, runScopedPackCommand } from '../security/scoped-pack-runner.ts'
import { revokeToken, signSessionToken } from '../security/session-token.ts'
import { InMemoryTestVault } from '../security/vault.ts'
import { Store } from '../storage/store.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'
import { createFeishuPack, FEISHU_PACK_AUTHORIZED_DOMAINS } from '../../packs/feishu/index.ts'
import { createDefaultGitHubCliTransport, createGitHubPack, GITHUB_PACK_AUTHORIZED_DOMAINS } from '../../packs/github/index.ts'

const OWNER = 'owner'
const CHAT_REF = 'ref:feishu/t1/conversation/oc_m2' as Ref
const PARTICIPANT_REF = 'ref:feishu/t1/participant/ou_m2' as Ref

function makeMockChild(replyJsonRpc = false) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    kill: () => boolean
  }
  child.pid = 42424
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = () => true
  if (replyJsonRpc) {
    let buf = ''
    child.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        const req = JSON.parse(line) as { id?: number | string }
        if (req.id !== undefined) {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { thread: { id: 'thr_m2' }, turn: { id: 'trn_m2' } } })}\n`)
        }
      }
    })
  }
  return child
}

async function brokerRequest(
  broker: EgressBroker,
  method: string,
  url: string,
  headers: Record<string, string> = {},
): Promise<{ statusCode: number; body: string }> {
  const parsed = new URL(url)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 80,
        path: url,
        method,
        headers: { host: parsed.host, ...headers },
        createConnection: () => broker.createInProcessSocket(),
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
        res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('error', reject)
    req.end()
  })
}

describe('M2: Egress, Scoped Pack Runner, Loopback MCP, Breaker & Policy Simulator', () => {
  it('/mcp enforces Authorization: Bearer MEC_SESSION_TOKEN (401 on missing/invalid/expired/revoked) and filters tools/list + tools/call by maxSensitivity & allowedTools', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm2-mcp-http-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    let nowMs = Date.parse('2026-12-08T10:00:00.000Z')
    const secret = 'm2-session-secret-0123456789abcdef'
    const plane = new UnifiedToolPlane()
    plane.register({
      name: 'public_search',
      description: 'Normal tool',
      inputSchema: z.object({ q: z.string() }),
      readOnly: true,
      sensitivityCeiling: 'normal',
      execute: async (input) => ({ found: input.q }),
    })
    plane.register({
      name: 'private_vault_read',
      description: 'L4 sensitive tool',
      inputSchema: z.object({ key: z.string() }),
      readOnly: true,
      sensitivityCeiling: 'l4',
      execute: async () => ({ secret: 'should-not-leak' }),
    })
    plane.register({
      name: 'other_normal_tool',
      description: 'Another normal tool outside allowedTools',
      inputSchema: z.object({}),
      readOnly: true,
      sensitivityCeiling: 'normal',
      execute: async () => ({ ok: true }),
    })

    const handler = createCoreMcpHttpHandler({
      owner: OWNER,
      store,
      toolPlane: plane,
      sessionTokenSecret: secret,
      db: store.rawDb,
      expectedOwner: OWNER,
      sessionIdGenerator: undefined,
      nowMs: () => nowMs,
    })
    t.after(async () => { await handler.close() })

    const mcpPost = async (method: string, params: Record<string, unknown>, authHeader?: string) => {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      }
      if (authHeader) headers.authorization = authHeader
      return handler.handleWebRequest(new Request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }))
    }

    // Missing / invalid / expired / revoked tokens => 401
    assert.equal((await mcpPost('tools/list', {})).status, 401)
    assert.equal((await mcpPost('tools/list', {}, 'Bearer invalid-token')).status, 401)

    const expiredToken = signSessionToken({
      sessionId: 's-exp',
      runId: 'r-1',
      owner: OWNER,
      maxSensitivity: 'normal',
      allowedTools: ['public_search'],
      nowSeconds: Math.floor(nowMs / 1000) - 120,
      ttlSeconds: 60,
    }, secret)
    assert.equal((await mcpPost('tools/list', {}, `Bearer ${expiredToken}`)).status, 401)

    const revokedToken = signSessionToken({
      sessionId: 's-rev',
      runId: 'r-1',
      owner: OWNER,
      jti: 'jti-revoked-m2',
      maxSensitivity: 'normal',
      allowedTools: ['public_search'],
      nowSeconds: Math.floor(nowMs / 1000),
      ttlSeconds: 300,
    }, secret)
    revokeToken(store.rawDb, { jti: 'jti-revoked-m2', revokedAt: Math.floor(nowMs / 1000) })
    assert.equal((await mcpPost('tools/list', {}, `Bearer ${revokedToken}`)).status, 401)

    // Valid scoped token: maxSensitivity=normal, allowedTools=['public_search', 'private_vault_read']
    const validToken = signSessionToken({
      sessionId: 's-ok',
      runId: 'r-1',
      owner: OWNER,
      maxSensitivity: 'normal',
      allowedTools: ['public_search', 'private_vault_read'],
      nowSeconds: Math.floor(nowMs / 1000),
      ttlSeconds: 300,
    }, secret)

    const listRes = await mcpPost('tools/list', {}, `Bearer ${validToken}`)
    assert.equal(listRes.status, 200)
    const listBody = await listRes.json() as { result: { tools: Array<{ name: string }> } }
    assert.deepEqual(listBody.result.tools.map(x => x.name), ['public_search'])

    // tools/call rejects l4 tool and disallowed tool even when named explicitly
    const callL4 = await mcpPost('tools/call', { name: 'private_vault_read', arguments: { key: 'x' } }, `Bearer ${validToken}`)
    const callL4Json = await callL4.json() as { error?: { message: string } }
    assert.ok(callL4Json.error)

    const callOther = await mcpPost('tools/call', { name: 'other_normal_tool', arguments: {} }, `Bearer ${validToken}`)
    const callOtherJson = await callOther.json() as { error?: { message: string } }
    assert.ok(callOtherJson.error)

    const callOk = await mcpPost('tools/call', { name: 'public_search', arguments: { q: 'hello' } }, `Bearer ${validToken}`)
    assert.equal(callOk.status, 200)
    const callOkJson = await callOk.json() as { result: { content: Array<{ text: string }> } }
    assert.equal(JSON.parse(callOkJson.result.content[0]!.text).found, 'hello')
  })

  it('GitHub CLI transport, HookBus, McpClientHub, Claude/Codex adapters inject placeholders and swap real Vault secrets at EgressBroker', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm2-placeholder-swap-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const vault = new InMemoryTestVault()
    vault.setSecret('github/token', 'real-gh-pat-secret')
    vault.setSecret('ANTHROPIC_API_KEY', 'real-anthropic-secret')
    vault.setSecret('OPENAI_API_KEY', 'real-openai-secret')
    vault.setSecret('mcp/stdio/key', 'real-mcp-secret')

    const seenHeaders: Array<{ host: string; auth?: string; xApiKey?: string }> = []
    const broker = new EgressBroker({
      socketPath: join(dir, 'broker.sock'),
      allowedDomains: ['api.github.com', 'uploads.github.com', 'api.anthropic.com', 'api.openai.com'],
      vault,
      sessionTokenSecret: 'broker-secret-0123456789abcdef01234',
      checkDnsPrivateIp: false,
      upstreamHandler: async (req) => {
        seenHeaders.push({
          host: req.targetHost,
          auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
          xApiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
        })
        return { statusCode: 200, body: '{}' }
      },
    })
    t.after(async () => { await broker.close() })
    await broker.listen()

    // 1. GitHub CLI transport
    const ghCaptured: Array<{ env: NodeJS.ProcessEnv | undefined }> = []
    const ghTransport = createDefaultGitHubCliTransport({
      cwd: dir,
      homeDir: dir,
      egressBroker: broker,
      binaryResolver: (bin) => (bin.includes('sandbox-exec') ? '/usr/bin/sandbox-exec' : null),
      commandRunner: async (_cmd, _args, opts) => {
        ghCaptured.push({ env: opts.env })
        return { exitCode: 0, stdout: '[]', stderr: '', timedOut: false }
      },
    })
    await ghTransport.listPullRequests('o/r')
    assert.equal(ghCaptured[0]!.env?.GH_TOKEN, 'mec-placeholder-github-cli')
    assert.ok(ghCaptured[0]!.env?.MEC_EGRESS_TOKEN)

    // Verify broker swaps GitHub placeholder -> real Vault secret on api.github.com
    const ghToken = broker.mintSessionToken({ toolName: 'gh', allowedDomains: ['api.github.com'], egressAllowedSecrets: ['github/token'] })
    const ghSwapRes = await brokerRequest(broker, 'GET', 'http://api.github.com/repos/o/r/pulls', {
      'x-mec-session-token': ghToken,
      authorization: 'Bearer mec-placeholder-github-cli',
    })
    assert.equal(ghSwapRes.statusCode, 200, ghSwapRes.body)
    assert.equal(seenHeaders.at(-1)?.auth, 'Bearer real-gh-pat-secret')

    // 2. HookBus runs CLI hook inside sandbox (readOnly + allowNetwork:false)
    const hookCmds: Array<{ cmd: string; args: readonly string[]; sbpl: string }> = []
    const hooks = new HookBus()
    hooks.register({
      id: 'h1',
      event: 'beforeOutboundSubmit',
      kind: 'cli',
      command: 'echo',
      cwd: dir,
      timeoutMs: 2000,
      binaryResolver: (bin) => (bin.includes('sandbox-exec') ? '/usr/bin/sandbox-exec' : null),
      commandRunner: async (cmd, args) => {
        const sbpl = args[0] === '-f' && args[1] ? readFileSync(args[1], 'utf8') : (args[1] ?? '')
        hookCmds.push({ cmd, args, sbpl })
        return { exitCode: 0, stdout: JSON.stringify({ allow: true }), stderr: '', timedOut: false }
      },
    })
    const hookOut = await hooks.emitBeforeOutboundSubmit({ owner: OWNER, target: CHAT_REF, targetKind: 'dm', text: 'hi', sourceRef: 'src_1' })
    assert.equal(hookOut.blocked, false)
    assert.equal(hookCmds[0]!.cmd, '/usr/bin/sandbox-exec')
    assert.ok(hookCmds[0]!.sbpl.includes('(deny default)'))
    assert.equal(hookCmds[0]!.sbpl.includes('(allow network*)'), false)

    // 3. ClaudeRuntimeAdapter + CodexRuntimeAdapter configure Loopback HTTP MCP & placeholder API keys
    const claudeSpawns: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = []
    const claude = new ClaudeRuntimeAdapter({
      defaultCommand: '/bin/echo',
      wrapWithSeatbelt: false,
      platform: 'darwin',
      binaryResolver: () => '/bin/echo',
      mcpServerUrl: 'http://127.0.0.1:43210/mcp',
      egressBroker: broker,
      spawnFn: (_cmd, args, opts) => {
        claudeSpawns.push({ args, env: opts.env })
        return makeMockChild() as never
      },
    })
    const cHandle = await claude.start({
      sessionId: 'c-m2',
      runId: 'r-m2',
      prompt: 'hi',
      cwd: dir,
      homeDir: dir,
      sandboxTier: 'seatbelt_ro',
      skipCanary: true,
      egressSessionToken: 'aiu_st_v1.fake.sig',
      baseEnv: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'plaintext-host-key-must-never-leak' },
    })
    assert.equal(claudeSpawns[0]!.env?.ANTHROPIC_API_KEY, 'mec-placeholder-anthropic-c-m2')
    assert.ok(claudeSpawns[0]!.env?.MEC_MCP_CONFIG_FILE)
    assert.equal(claudeSpawns[0]!.args.join(' ').includes('aiu_st_v1.fake.sig'), false)
    const mcpCfgJson = JSON.parse(readFileSync(claudeSpawns[0]!.env!.MEC_MCP_CONFIG_FILE!, 'utf8')) as {
      mcpServers: { 'mec-core': { url: string; headers: { Authorization: string } } }
    }
    await claude.dispose(cHandle)
    assert.equal(mcpCfgJson.mcpServers['mec-core'].url, 'http://127.0.0.1:43210/mcp')
    assert.equal(mcpCfgJson.mcpServers['mec-core'].headers.Authorization, 'Bearer aiu_st_v1.fake.sig')

    const cBrokerTok = broker.mintSessionToken({ toolName: 'claude', allowedDomains: ['api.anthropic.com'], egressAllowedSecrets: ['ANTHROPIC_API_KEY'] })
    await brokerRequest(broker, 'POST', 'http://api.anthropic.com/v1/messages', {
      'x-mec-session-token': cBrokerTok,
      'x-api-key': 'mec-placeholder-anthropic-c-m2',
    })
    assert.equal(seenHeaders.at(-1)?.xApiKey, 'real-anthropic-secret')

    const codexSpawns: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = []
    const codex = new CodexRuntimeAdapter({
      defaultCommand: '/bin/echo',
      wrapWithSeatbelt: false,
      platform: 'darwin',
      binaryResolver: () => '/bin/echo',
      mcpServerUrl: 'http://127.0.0.1:43210/mcp',
      egressBroker: broker,
      spawnFn: (_cmd, args, opts) => {
        codexSpawns.push({ args, env: opts.env })
        return makeMockChild(true) as never
      },
    })
    const xHandle = await codex.start({
      sessionId: 'x-m2',
      runId: 'r-m2',
      prompt: 'hi',
      cwd: dir,
      homeDir: dir,
      sandboxTier: 'seatbelt_ro',
      skipCanary: true,
      egressSessionToken: 'aiu_st_v1.codex.sig',
      baseEnv: { PATH: '/usr/bin', OPENAI_API_KEY: 'plaintext-openai-must-never-leak' },
    })
    await codex.dispose(xHandle)
    assert.equal(codexSpawns[0]!.env?.OPENAI_API_KEY, 'mec-placeholder-openai-x-m2')
    assert.equal(codexSpawns[0]!.env?.MEC_MCP_SESSION_TOKEN, 'aiu_st_v1.codex.sig')
    assert.ok(codexSpawns[0]!.args.includes('mcp_servers.mec-core.url="http://127.0.0.1:43210/mcp"'))
    assert.ok(codexSpawns[0]!.args.includes('mcp_servers.mec-core.bearer_token_env_var="MEC_MCP_SESSION_TOKEN"'))

    const xBrokerTok = broker.mintSessionToken({ toolName: 'codex', allowedDomains: ['api.openai.com'], egressAllowedSecrets: ['OPENAI_API_KEY'] })
    await brokerRequest(broker, 'POST', 'http://api.openai.com/v1/responses', {
      'x-mec-session-token': xBrokerTok,
      authorization: 'Bearer mec-placeholder-openai-x-m2',
    })
    assert.equal(seenHeaders.at(-1)?.auth, 'Bearer real-openai-secret')

    // 4. McpClientHub stdio spawn spec injects placeholder and registers CredentialRule
    const spawnSpec = buildMcpStdioSpawnSpec({
      id: 'srv',
      transport: 'stdio',
      command: 'npx',
      args: ['srv'],
      env: {},
      envSecretRefs: { MCP_KEY: 'mcp/stdio/key' },
      allowedDomains: ['mcp.example.com'],
      sandbox: 'seatbelt',
      enabled: true,
      allowNetwork: false,
      readOnly: true,
      replay: 'safe',
      requiresApproval: false,
      sensitivityCeiling: 'normal',
      toolOverrides: {},
    }, { baseEnv: { PATH: '/usr/bin' }, vault, egressBroker: broker, platform: 'darwin', binaryResolver: () => '/usr/bin/sandbox-exec' })
    assert.equal(spawnSpec.env.MCP_KEY, 'mec-placeholder-mcp-srv-MCP_KEY')
    assert.equal(broker.getCredentialRules().some(r => r.placeholderValue === 'mec-placeholder-mcp-srv-MCP_KEY' && r.vaultKey === 'mcp/stdio/key'), true)
  })

  it('executeAutoSend blocks on hard_block disclosure rules before connector write, AutoSendBreaker sets locked_until cooldown and auto-resets, and PolicySimulator runs dry-run parity', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm2-outbound-policy-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    let nowMs = Date.parse('2026-12-08T12:00:00.000Z')
    const clock = new VirtualClock(nowMs)
    const outboundStore = new OutboundStore(store.rawDb)
    const breaker = new AutoSendBreaker(store.rawDb, { autoSendEnabled: true, maxConsecutiveFailures: 2, nowMs: () => nowMs })
    const sendModes = new SendModeStore(store.rawDb)
    const policyGate = new UnifiedPolicyGate(store.rawDb, { nowMs: () => nowMs })

    // Cooldown verification: lockedUntil = t0 + DEFAULT_BREAKER_COOLDOWN_MS, auto-resets after expiry
    const t0 = nowMs
    breaker.recordFailure(OWNER, t0, CHAT_REF)
    const tripped = breaker.recordFailure(OWNER, t0 + 100, CHAT_REF)
    assert.equal(tripped.lockedUntil, t0 + 100 + DEFAULT_BREAKER_COOLDOWN_MS)
    assert.equal(breaker.canAutoSend(OWNER, CHAT_REF, t0 + 1000).allowed, false)
    nowMs = t0 + 100 + DEFAULT_BREAKER_COOLDOWN_MS
    await clock.advanceBy(100 + DEFAULT_BREAKER_COOLDOWN_MS)
    assert.equal(breaker.canAutoSend(OWNER, CHAT_REF, nowMs).allowed, true)
    assert.equal(breaker.getStreamDetails(OWNER, CHAT_REF, nowMs).lockedUntil, null)

    // Promote send mode to auto-silent for CHAT_REF and add hard_block disclosure rule
    policyGate.setDial(OWNER, 'owner', 'initiative', 3, nowMs)
    for (let i = 0; i < 10; i++) {
      sendModes.recordPromotionEvent({ owner: OWNER, contactRef: CHAT_REF, category: 'general', at: nowMs - 100 + i, modified: false })
    }
    policyGate.upsertDisclosureRule({
      owner: OWNER,
      scopeKey: 'owner',
      pattern: 'CONFIDENTIAL_TOKEN',
      label: 'secret_token',
      action: 'hard_block',
    })

    let writeCount = 0
    const gate = new OutboundGate({
      store: outboundStore,
      connector: {
        write: async () => { writeCount += 1; return { state: 'confirmed', receipt: 'ref:feishu/t1/message/m_1' as Ref } },
        reconcile: async () => ({ state: 'unknown' }),
      },
      clock,
      breaker,
      sendModes,
      policyGate,
      sleep: async () => {},
    })
    gate.setSendModePolicy(OWNER, { contactRef: CHAT_REF, category: 'general', initiative: 'proactive', sendMode: 'auto-silent' })

    const resBlocked = await gate.executeAutoSend({
      owner: OWNER,
      initiatedBy: 'owner',
      project: 'm2',
      knowledgeRevisions: [],
      grantVersion: 'v1',
      sourceRef: 'src_1',
      target: CHAT_REF,
      targetKind: 'dm',
      op: { kind: 'send', text: 'Leaking CONFIDENTIAL_TOKEN now' },
      provenance: [{ kind: 'conversation', ref: CHAT_REF, sensitivity: 'normal' }],
      audience: [PARTICIPANT_REF],
      ownerHasSentToTarget: true,
      ownerHasPostedInTarget: true,
      requestedSendMode: 'auto-silent',
      inboundMessageId: 'msg_in_1',
      inboundAuthorKind: 'human',
      inboundIsSelf: false,
      inboundText: 'status?',
    })
    assert.equal(resBlocked.executed, false)
    assert.equal(writeCount, 0)
    assert.equal(resBlocked.intent.state, 'denied', JSON.stringify(resBlocked.transportPlan))
    assert.ok(resBlocked.transportPlan.downgradedReason?.includes('disclosure_rule_blocked'))

    // PolicySimulator dry-run parity: zero DB intent inserts, real sensitivity ('l4' blocks auto-send), tool read_only parity
    const beforeIntents = outboundStore.listIntents(OWNER).length
    const simL4 = simulateOutboundPolicy({
      policyGate,
      db: store.rawDb,
      outboundGate: gate,
      streamSensitivity: () => 'l4',
      defaultOwner: OWNER,
      nowMs: () => nowMs,
    }, {
      mode: 'outbound',
      scopeKey: CHAT_REF,
      stream: CHAT_REF,
      text: 'Normal reply',
      sendModeOverride: 'auto-silent',
    })
    assert.equal(simL4.allowedWithoutApproval, false)
    assert.equal(simL4.effectiveSendMode, 'default')
    assert.ok(simL4.redlineHits.includes('sensitive_disclosure'), JSON.stringify(simL4))
    assert.equal(outboundStore.listIntents(OWNER).length, beforeIntents)

    // PolicySimulator reads sensitivity from kb_claims (without knowledge_claims) and honors initiativeOverride without mutating DB
    const kbStream = 'ref:feishu/t1/conversation/oc_kb_sim' as Ref
    store.rawDb.prepare(`
      INSERT INTO kb_claims (
        claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
        cardinality, decay_tier, trust_tag, sensitivity, status,
        t_valid_from, t_recorded_at, source_ref
      ) VALUES (?, ?, 'work', 'subj_1', 'topic', '', '"secret"', 'single', 'durable_1y', 'owner_verified', 'l4', 'active', ?, ?, ?)
    `).run('clm_l4_sim', OWNER, new Date(nowMs).toISOString(), new Date(nowMs).toISOString(), kbStream)
    const simFromKb = simulateOutboundPolicy({
      policyGate,
      db: store.rawDb,
      defaultOwner: OWNER,
      nowMs: () => nowMs,
    }, {
      mode: 'outbound',
      scopeKey: kbStream,
      stream: kbStream,
      text: 'Normal reply',
      sendModeOverride: 'auto-silent',
    })
    assert.ok(simFromKb.redlineHits.includes('sensitive_disclosure'))
    assert.equal(simFromKb.allowedWithoutApproval, false)

    // initiativeOverride=0 downgrades promoted auto-silent; initiativeOverride=2 overrides strict DB dial
    const simStrictOverride = simulateOutboundPolicy({
      policyGate,
      db: store.rawDb,
      outboundGate: gate,
      streamSensitivity: () => 'normal',
      defaultOwner: OWNER,
      nowMs: () => nowMs,
    }, {
      mode: 'outbound',
      scopeKey: CHAT_REF,
      stream: CHAT_REF,
      text: 'Normal reply',
      initiativeOverride: 0,
      sendModeOverride: 'auto-silent',
    })
    assert.equal(simStrictOverride.initiativeLevel, 0)
    assert.equal(simStrictOverride.allowedWithoutApproval, false)
    assert.equal(policyGate.resolveDials(OWNER, ['owner']).initiative.value, 3)

    policyGate.setDial(OWNER, `contact:${CHAT_REF}`, 'initiative', 0, nowMs)
    policyGate.setDial(OWNER, `contact:${CHAT_REF}`, 'ownerHasSentToTarget', true, nowMs)
    const simProactiveOverride = simulateOutboundPolicy({
      policyGate,
      db: store.rawDb,
      outboundGate: gate,
      streamSensitivity: () => 'normal',
      defaultOwner: OWNER,
      nowMs: () => nowMs,
    }, {
      mode: 'outbound',
      scopeKey: `contact:${CHAT_REF}`,
      stream: CHAT_REF,
      targetKind: 'dm',
      text: 'Normal reply',
      initiativeOverride: 2,
      sendModeOverride: 'auto-silent',
    })
    assert.equal(simProactiveOverride.initiativeLevel, 2)
    assert.equal(simProactiveOverride.effectiveSendMode, 'auto-silent')
    assert.equal(policyGate.resolveDials(OWNER, [`contact:${CHAT_REF}`]).initiative.value, 0)

    const plane = new UnifiedToolPlane()
    plane.register({
      name: 'readonly_probe',
      description: 'RO tool',
      inputSchema: z.object({}),
      readOnly: true,
      execute: async () => ({ ok: true }),
    })
    const simTool = simulateToolPolicy({
      policyGate,
      db: store.rawDb,
      toolPlane: plane,
      defaultOwner: OWNER,
    }, { mode: 'tool', toolName: 'readonly_probe' })
    assert.equal(simTool.decision, 'allow')
    assert.ok(simTool.reason.includes('auto_review_read_only') || simTool.reason.includes('descriptor_default_always_allow'))
  })
})
