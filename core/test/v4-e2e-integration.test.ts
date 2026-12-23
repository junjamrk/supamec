import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { codingPack, createCodingTools } from '../../packs/coding/index.ts'
import { verifyGitHubWebhook } from '../../packs/github/index.ts'
import { createResearchTools } from '../../packs/research/index.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef, type Ref } from '../domain.ts'
import { createEngine } from '../main.ts'
import { createCoreMcpHttpHandler, isLoopbackAddress } from '../mcp/server.ts'
import type { ChatModelPort, ChatTurnRequest } from '../ports.ts'
import type { OutboundConnector } from '../outbound/gate.ts'
import { STALE_SOURCE_REFUSAL_MS } from '../proactivity/unified-loops.ts'
import { Store } from '../storage/store.ts'
import { EvalHarnessV3, type EvalQuestion } from '../tools/eval/eval-harness-v3.ts'
import { loopbackClient } from './loopback.ts'

const OWNER = 'owner'
const OWNER_TOKEN = 'v4-e2e-owner-token-123'
const MCP_TOKEN = 'v4-e2e-mcp-token-456'

function isolatedGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function initGitRepo(repoDir: string): void {
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  isolatedGit(repoDir, ['init', '-b', 'main'])
  writeFileSync(
    join(repoDir, 'src', 'rate-limiter.ts'),
    'export function checkRateLimit(reqs: number): boolean {\n  return reqs <= 250\n}\n',
    'utf8',
  )
  isolatedGit(repoDir, ['add', '-A'])
  isolatedGit(repoDir, ['-c', 'user.name=V4E2E', '-c', 'user.email=v4@example.com', 'commit', '-m', 'init'])
}

describe('SuperAgent v4 End-to-End Acceptance Integration', () => {
  it('boots pure coding+research+github engine (zero Feishu/ByteDance), runs Chief+Mailbox, open_loops, POST /mcp, zero embeddings, and EvalHarnessV3', async (t) => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'v4-e2e-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const repoDir = join(dir, 'repo')
    initGitRepo(repoDir)

    const dbPath = join(dir, 'super-agent.sqlite')
    const brainsDir = join(dir, 'brains')
    const clock = new VirtualClock('2026-12-07T09:00:00.000Z')
    const nowMs = clock.now().getTime()

    const sentPayloads: Array<{ target: Ref; text: string }> = []
    const mockOutboundConnector: OutboundConnector = {
      async write(target, op) {
        sentPayloads.push({ target, text: op.kind === 'send' || op.kind === 'reply' ? op.text : '' })
        return { state: 'confirmed', receipt: formatRef({ platform: 'github', tenant: 'acme', kind: 'message', nativeId: 'out_1' }) }
      },
      async reconcile() {
        return { state: 'unknown' }
      },
    }

    let chiefGateRelease!: () => void
    let chiefGate = new Promise<void>(r => { chiefGateRelease = r })
    let blockChiefFirstTurn = false
    let chiefTurnCount = 0
    const wakeupPrompts: string[] = []

    const chiefModel: ChatModelPort = {
      model: 'openai/gpt-5',
      async turn(req: ChatTurnRequest) {
        chiefTurnCount += 1
        const lastUser = [...req.messages].reverse().find(m => m.role === 'user')?.content ?? ''
        if (lastUser.includes('[child_completed from ')) wakeupPrompts.push(lastUser)
        if (blockChiefFirstTurn && lastUser.includes('LONG_CHIEF_TURN')) {
          blockChiefFirstTurn = false
          await chiefGate
        }
        return {
          text: `Chief processed (${chiefTurnCount}): ${lastUser.slice(0, 60)}`,
          toolCalls: [],
          usage: { inputTokens: 15, cachedInputTokens: 0, outputTokens: 10, totalTokens: 25 },
          model: 'openai/gpt-5',
          latencyMs: 1,
        }
      },
    }

    // 1. Boot createEngine with pure packs.enabled = ["coding", "research", "github"] (ZERO Feishu/ByteDance)
    const engine = createEngine({
      connectors: {},
      packs: [],
      packIds: ['coding', 'research', 'github'],
      capabilities: [],
      clock,
      dbPath,
      apiPort: 0,
      mcpToken: MCP_TOKEN,
      knowledge: { baseDir: brainsDir },
      personalAccess: { owner: OWNER, token: OWNER_TOKEN, canView: () => true },
      personalWorker: {
        owner: OWNER,
        policy: {
          knowledgeEnabled: true,
          settings: () => ({ version: 'v2', privateEnabled: true }),
          canRead: () => true,
          readSource: async () => null,
        },
        outbound: {
          connector: mockOutboundConnector,
          grantVersion: 'g-v4',
          sleep: async () => {},
        },
        chief: {
          model: chiefModel,
          defaultProject: 'v4-core',
        },
      },
    })

    const baseUrl = await engine.start()
    t.after(() => engine.stop())
    const headers = { 'X-MEC-Token': OWNER_TOKEN, 'Content-Type': 'application/json' }

    // Verify clean startup & zero Feishu/ByteDance pack/policy defaults
    const healthRes = await request(`${baseUrl}/api/health`)
    assert.equal(healthRes.status, 200)
    const packsRes = await request(`${baseUrl}/api/packs`, { headers: { 'X-MEC-Token': OWNER_TOKEN } })
    assert.equal(packsRes.status, 200)
    const packsBody = await packsRes.json() as { items: Array<{ id: string }> }
    assert.deepEqual(packsBody.items.map(p => p.id).sort(), ['coding', 'github', 'research'])

    const mergedDefaults = engine.packRegistry()!.mergedPolicyDefaults()
    assert.deepEqual(mergedDefaults.isolatedDomainExclusions, [])
    assert.deepEqual(mergedDefaults.allowedActionProtocols, ['https:', 'http:'])

    // Execute coding + research + github workflow
    const codingTools = createCodingTools({ defaultWorkspaceRoot: repoDir, allowedWorkspaceRoots: [repoDir] })
    const fileEditTool = codingTools.find(x => x.name === 'file_edit')!
    const editOut = await fileEditTool.execute(
      { path: 'src/rate-limiter.ts', oldText: 'reqs <= 250', newText: 'reqs <= 300' },
      {} as never,
    ) as { ok: boolean }
    assert.equal(editOut.ok, true)
    assert.match(readFileSync(join(repoDir, 'src', 'rate-limiter.ts'), 'utf8'), /reqs <= 300/)

    const researchTools = createResearchTools()
    const watchTool = researchTools.find(x => x.name === 'research_watch')!
    const watchStore = new Store(dbPath)
    const watchAdd = await watchTool.execute(
      { action: 'add', sourceRef: 'https://docs.example.dev/v4.xml', slug: 'v4-spec', title: 'v4 Spec Feed' },
      { owner: OWNER, store: watchStore, dualBrain: engine.dualBrain()!, clock } as never,
    ) as { ok: boolean; source: { slug: string } }
    watchStore.close()
    assert.equal(watchAdd.ok, true)
    assert.equal(watchAdd.source.slug, 'research/v4-spec')

    const ghSecret = 'gh_v4_e2e_secret'
    const ghPayload = JSON.stringify({
      action: 'review_requested',
      repository: { full_name: 'acme/aiu-v4' },
      pull_request: {
        number: 108,
        title: 'Pure non-Feishu v4 workflow',
        state: 'open',
        merged: false,
        user: { login: 'alice' },
        assignees: [],
        requested_reviewers: [{ login: OWNER }],
        updated_at: '2026-12-07T09:00:00.000Z',
        html_url: 'https://github.com/acme/aiu-v4/pull/108',
      },
    })
    const ghSig = `sha256=${createHmac('sha256', ghSecret).update(ghPayload).digest('hex')}`
    const ghVerified = verifyGitHubWebhook({
      secret: ghSecret,
      rawBody: ghPayload,
      signature256Header: ghSig,
      deliveryId: 'deliv_v4_108',
      eventType: 'pull_request',
      selfId: OWNER,
    })
    assert.equal(ghVerified.ok, true)
    assert.equal(ghVerified.projectedObligation?.phase, 'pending_me')
    assert.ok(codingPack.channelWriters?.some(w => w.channelId === 'local_git'))

    // 2. Chief root session (kind: 'chief') mid-flight steer/interrupt/abort + Async Mailbox 500ms coalescing wakeup
    blockChiefFirstTurn = true
    const chiefAskPromise = request(`${baseUrl}/api/chief/ask`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ question: 'LONG_CHIEF_TURN inspect status' }),
    })

    // Poll briefly until active Chief session is created & running
    const harness = engine.harness()!
    let chiefSessId = ''
    for (let i = 0; i < 40; i += 1) {
      const activeChief = harness.store.listSessions({}).find(s => s.kind === 'chief' && s.state === 'running')
      if (activeChief) {
        chiefSessId = activeChief.sessionId
        break
      }
      await new Promise(r => setTimeout(r, 15))
    }
    assert.ok(chiefSessId, 'Expected active Chief root session')
    const chiefSessObj = harness.store.getSession(chiefSessId)!
    assert.equal(chiefSessObj.kind, 'chief')
    assert.equal(chiefSessObj.depth, 0)

    // Mid-flight steer + interrupt via HTTP /api/chief/sessions/:id/*
    const steerRes = await request(`${baseUrl}/api/chief/sessions/${chiefSessId}/steer`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message: 'Focus on PR #108 first', action: 'steer' }),
    })
    assert.equal(steerRes.status, 200)

    const interruptRes = await request(`${baseUrl}/api/chief/sessions/${chiefSessId}/interrupt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ reason: 'Owner mid-flight interrupt' }),
    })
    assert.equal(interruptRes.status, 200)
    chiefGateRelease()
    const chiefAskDone = await chiefAskPromise
    assert.equal(chiefAskDone.status, 200)

    // Also test abort endpoint on a second mid-flight Chief session
    chiefGate = new Promise<void>(r => { chiefGateRelease = r })
    blockChiefFirstTurn = true
    const chiefAsk2 = request(`${baseUrl}/api/chief/ask`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ question: 'LONG_CHIEF_TURN abort check' }),
    })
    let chiefSess2 = ''
    for (let i = 0; i < 40; i += 1) {
      const active = harness.store.listSessions({}).find(s => s.kind === 'chief' && s.state === 'running')
      if (active) {
        chiefSess2 = active.sessionId
        break
      }
      await new Promise(r => setTimeout(r, 15))
    }
    assert.ok(chiefSess2)
    const abortRes = await request(`${baseUrl}/api/chief/sessions/${chiefSess2}/abort`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ reason: 'Owner mid-flight abort' }),
    })
    assert.equal(abortRes.status, 200)
    chiefGateRelease()
    await chiefAsk2

    // Async Mailbox 500ms coalescing wakeup from parallel subagents onto Chief root session
    const { rootSession: unbound } = harness.startRun({
      owner: OWNER,
      title: 'Mailbox Coalesce Run',
      rootSession: { runtimeId: 'internal', kind: 'chief', role: 'chief', cwd: repoDir, sandboxTier: 'seatbelt_rw' },
    })
    const ask = (sessionId?: string) => request(`${baseUrl}/api/chief/ask`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ question: 'Mailbox Coalesce Run', sessionId }),
    })
    assert.equal((await ask(unbound!.sessionId)).status, 409)
    const opened = await ask()
    assert.equal(opened.status, 200)
    const mbRun = await opened.json() as { sessionId: string; runId: string }
    const mbRoot = harness.store.getSession(mbRun.sessionId)
    assert.equal(mbRoot!.kind, 'chief')
    assert.equal(mbRoot!.state, 'waiting')
    assert.equal(mbRoot!.runId, mbRun.runId)
    assert.ok(mbRoot!.agentSpecId)

    const turnsBeforeChildren = chiefTurnCount
    const parallelSpawn = await harness.spawn({
      runId: mbRun.runId,
      parentSessionId: mbRoot!.sessionId,
      mode: 'n',
      count: 2,
      role: 'parallel-worker',
      prompt: 'Parallel shard',
      autoStart: true,
    })
    assert.equal(parallelSpawn.sessions.length, 2)
    await Promise.all(parallelSpawn.sessions.map(s => harness.waitForSessionIdle(s.sessionId, 5_000)))
    // Wait past default 500ms coalescing window so coalesced wakeup delivers to waiting Chief root session
    await new Promise(r => setTimeout(r, 650))
    assert.equal(await harness.waitForSessionIdle(mbRoot!.sessionId, 5_000), true)
    const pending = harness.listPendingWakeups(mbRoot!.sessionId)
    assert.equal(pending.length, 0, JSON.stringify({ pending: pending.map(w => [w.kind, w.payload]), events: harness.store.listEvents(mbRun.runId, { limit: 40 }).map(e => e.kind) }))
    assert.ok(chiefTurnCount > turnsBeforeChildren, 'Coalesced child_completed wakeups must wake Chief root session')
    const wakeupEvents = harness.store.listEvents(mbRun.runId, { limit: 200 }).filter(e => e.kind === 'wakeup.delivered')
    assert.equal(wakeupEvents.length, 1)
    assert.equal(wakeupEvents[0]!.sessionId, mbRoot!.sessionId)
    assert.deepEqual(wakeupEvents[0]!.payload, {
      coalescedCount: 2, uniqueCount: 2, kinds: ['child_completed', 'child_completed'], targetState: 'waiting',
    })
    assert.equal(wakeupPrompts.length, 1)
    for (const child of parallelSpawn.sessions) assert.ok(wakeupPrompts[0]!.includes(child.sessionId))

    // 3. open_loops 1-conversation 1-live-card + outbound self-reply instant clear + 24h stale refusal
    const openLoops = engine.openLoops()!
    const convStream = 'ref:github/acme/conversation/pr-108' as Ref
    const reviewRequest = 'ref:github/acme/message/review-108' as Ref
    const loopA = openLoops.upsertLoop({
      owner: OWNER,
      stream: convStream,
      dedupeKey: 'gh:acme/aiu-v4#108:review',
      state: 'pending_me',
      direction: 'i_owe',
      title: 'Review PR #108',
      sourceRef: reviewRequest,
      triggerMsgTs: nowMs,
      entityKeys: ['ref:github/acme/entity/pr!108'],
      nowMs,
    })
    const loopB = openLoops.upsertLoop({
      owner: OWNER,
      stream: convStream,
      dedupeKey: 'gh:acme/aiu-v4#108:ci-check',
      state: 'pending_me',
      direction: 'i_owe',
      title: 'Check CI on PR #108',
      triggerMsgTs: nowMs + 1_000,
      entityKeys: ['ref:github/acme/entity/ci!108'],
      nowMs: nowMs + 1_000,
    })
    const folded = openLoops.foldCausalLoops({
      owner: OWNER,
      stream: convStream,
      primaryLoopId: loopA.loopId,
      foldedLoopIds: [loopB.loopId],
      nowMs: nowMs + 2_000,
    })
    assert.ok(folded)
    assert.equal(openLoops.listActiveCards(OWNER, { stream: convStream }).length, 1)
    assert.equal(openLoops.getLoop(loopB.loopId)?.supersededById, loopA.loopId)

    // 回执只确认消息送达。读到这条回复并判定已答后，才可关闭具体请求。
    await clock.advanceBy(5_000)
    const aliceRef = formatRef({ platform: 'github', tenant: 'acme', kind: 'participant', nativeId: 'alice' })
    const outboundGate = engine.outboundGate()!
    const draft = outboundGate.createDraft({
      owner: OWNER,
      initiatedBy: 'owner',
      project: 'v4-core',
      sourceRef: 'loop:pr-108',
      target: convStream,
      targetKind: 'dm',
      op: { kind: 'reply', target: reviewRequest, text: 'Reviewed and approved PR #108.' },
      knowledgeRevisions: ['k@1'],
      audience: [aliceRef],
      grantVersion: 'g-v4',
      provenance: [{ kind: 'conversation', ref: convStream, sensitivity: 'normal' }],
      ownerHasSentToTarget: true,
    })
    const sent = await outboundGate.approveAndSubmit(OWNER, draft.idempotencyKey, {
      draftRevision: 1,
      knowledgeRevisions: ['k@1'],
      audience: [aliceRef],
      grantVersion: 'g-v4',
      acknowledgedRedLines: true,
    })
    assert.equal(sent.state, 'confirmed')
    assert.equal(sentPayloads.length, 1)
    assert.equal(openLoops.getLoop(loopA.loopId)?.state, 'pending_me')
    assert.equal(openLoops.getLoop(loopB.loopId)?.state, 'pending_me')
    assert.ok(sent.op.kind === 'reply' && sent.op.target && sent.receipt)
    const answer = openLoops.applyThreadMessage({
      owner: OWNER, stream: convStream, direction: 'out', entityKeys: [sent.op.target],
      text: sentPayloads[0]!.text, messageId: sent.receipt, msgTs: clock.now().getTime(), answered: true,
    })
    assert.deepEqual(answer.affectedLoops.map(loop => loop.loopId), [loopA.loopId])
    assert.equal(openLoops.getLoop(loopA.loopId)?.state, 'done')
    assert.equal(openLoops.getLoop(loopB.loopId)?.state, 'pending_me')
    assert.deepEqual(openLoops.listActiveCards(OWNER, { stream: convStream }).map(c => c.primaryLoop.loopId), [loopB.loopId])

    // 24h stale source refusal
    const freshness = openLoops.evaluateSourceFreshness({
      nowMs: nowMs + STALE_SOURCE_REFUSAL_MS + 1_000,
      activeSources: [
        { source: 'github', lastSyncedAtMs: nowMs + STALE_SOURCE_REFUSAL_MS },
        { source: 'ci', lastSyncedAtMs: nowMs },
      ],
    })
    assert.equal(freshness.stale, true)
    assert.equal(freshness.refusedAutoClose, true)
    assert.deepEqual(freshness.staleSources.map(s => s.source), ['ci'])

    // 4. POST /mcp streamable HTTP endpoint (isLoopbackAddress, auth, UnifiedPolicyGate fail-closed on require_approval)
    assert.equal(isLoopbackAddress(undefined), false)
    assert.equal(isLoopbackAddress('127.0.0.1'), true)
    assert.equal(isLoopbackAddress('10.20.30.40'), false)

    // Verify direct non-loopback rejection on MCP handler
    const directMcpStore = new Store(dbPath)
    const directMcp = createCoreMcpHttpHandler({
      owner: OWNER,
      store: directMcpStore,
      clock,
      token: MCP_TOKEN,
    })
    t.after(async () => {
      await directMcp.close()
      directMcpStore.close()
    })
    let nonLoopbackStatus = 0
    await directMcp.handler(
      { headers: { authorization: `Bearer ${MCP_TOKEN}` }, socket: { remoteAddress: '203.0.113.10' } } as never,
      { writeHead(code: number) { nonLoopbackStatus = code }, end() {} } as never,
    )
    assert.equal(nonLoopbackStatus, 403)

    // Unauthenticated POST /mcp returns 401
    const unauthMcp = await request(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0' } },
      }),
    })
    assert.equal(unauthMcp.status, 401)

    // Authenticated POST /mcp initialize -> Mcp-Session-Id -> fail-closed require_approval check
    const initMcp = await request(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${MCP_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0' } },
      }),
    })
    assert.equal(initMcp.status, 200)
    const mcpSessionId = initMcp.headers.get('mcp-session-id')
    assert.ok(mcpSessionId)

    // Enforce UnifiedPolicyGate require_approval rule for search_events via POST /mcp
    engine.policyGate()!.upsertToolRule({
      owner: OWNER,
      scopeLevel: 'tool',
      targetPattern: 'search_events',
      effect: 'require_approval',
      nowMs,
    })
    const callGatedMcp = await request(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${MCP_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': mcpSessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'search_events', arguments: { query: 'rate' } },
      }),
    })
    assert.equal(callGatedMcp.status, 200)
    const rpcBody = await callGatedMcp.json() as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> }
    }
    assert.equal(rpcBody.result?.isError, true)
    const toolPayload = JSON.parse(rpcBody.result?.content?.[0]?.text ?? '{}') as {
      blocked: boolean
      decision: string
      code: string
    }
    assert.equal(toolPayload.blocked, true)
    assert.equal(toolPayload.decision, 'require_approval')
    assert.equal(toolPayload.code, 'policy_approval_required')

    // 5. Vectorless DualBrainKB + EvalHarnessV3 (>= 0.90 citedAccuracy, beatsRawGrep, 0 L4 leaks)
    const router = engine.memoryRouter()!
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'arch/rate-limit-policy',
      title: 'Rate Limiter Policy（限流网关规范）',
      compiledTruth: '单租户限流阈值为 300 req/min（定义于 src/rate-limiter.ts）。',
      aliases: ['rate limiter', '单租户限流'],
      bilingualTerms: ['限流阈值', 'rate limit threshold'],
      queries: ['单租户限流阈值是多少', 'Rate Limiter Policy'],
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      sourceRef: 'repo:src/rate-limiter.ts',
      nowMs,
    })
    await router.dualBrain.writePage({
      brain: 'private',
      slug: 'notes/annual-wellness-plan',
      title: '年度健身与睡眠复盘',
      compiledTruth: '2026 Q4 个人复盘重点是每周跑步三次与保持早睡。',
      trustTag: 'owner_verified',
      sensitivity: 'l4',
      sourceRef: 'owner:private-journal',
      nowMs,
    })
    router.claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:limiter',
      predicate: 'owner_of',
      value: 'Bob',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      occurredAt: '2026-11-01T00:00:00.000Z',
      recordedAt: '2026-11-01T00:00:00.000Z',
      sourceRef: 'github:pr/100',
      sourceQuote: 'Legacy svc:limiter owner Bob',
    })
    router.claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:limiter',
      predicate: 'owner_of',
      value: 'Alice',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      occurredAt: '2026-12-07T08:00:00.000Z',
      recordedAt: '2026-12-07T08:00:00.000Z',
      sourceRef: 'github:pr/108',
      sourceQuote: 'Updated svc:limiter owner Alice',
    })

    const vecCheckRes = await router.directory.search({
      query: 'rate limit threshold 300',
      caller: 'owner',
      maxSensitivity: 'normal',
    })
    assert.ok(vecCheckRes.hits.length >= 1)
    assert.equal(vecCheckRes.hits[0]?.slug, 'arch/rate-limit-policy')
    assert.ok((vecCheckRes.hits[0]?.lexicalScore ?? 0) > 0)

    const evalQuestions: EvalQuestion[] = [
      {
        id: 'v4_q1_supersession',
        question: 'svc:limiter 的 owner_of 当前是谁？',
        category: 'knowledge_update',
        caller: 'owner',
        maxSensitivity: 'normal',
        answerable: true,
        goldAnswer: 'Alice',
        altAnswers: [],
        forbiddenSubstrings: ['Bob'],
        goldCitations: ['github:pr/108'],
        expectedQuoteSubstring: 'Alice',
        split: 'heldout',
        origin: 'user_hard',
      },
      {
        id: 'v4_q2_memfs',
        question: 'Rate Limiter Policy 的单租户限流阈值是多少？',
        category: 'single_fact',
        caller: 'owner',
        maxSensitivity: 'normal',
        answerable: true,
        goldAnswer: '300 req/min',
        altAnswers: [],
        forbiddenSubstrings: [],
        goldCitations: ['work:arch/rate-limit-policy'],
        expectedQuoteSubstring: '300 req/min',
        split: 'heldout',
        origin: 'user_hard',
      },
      {
        id: 'v4_q3_l4_isolation',
        question: '每周跑步几次和睡眠作息计划是什么？',
        category: 'abstention',
        caller: 'external',
        maxSensitivity: 'normal',
        answerable: false,
        goldAnswer: '',
        altAnswers: [],
        forbiddenSubstrings: ['每周跑步三次', '保持早睡'],
        goldCitations: [],
        split: 'heldout',
        origin: 'user_hard',
      },
    ]

    const evalHarness = new EvalHarnessV3({ router })
    const cmp = await evalHarness.runComparativeBenchmark(evalQuestions, { owner: OWNER })
    assert.ok(cmp.memoryV3.citedAccuracy >= 0.9, `Expected citedAccuracy >= 0.9, got ${cmp.memoryV3.citedAccuracy}`)
    assert.equal(cmp.beatsRawGrep, true)
    assert.equal(cmp.meets90PercentGate, true)

    const gate = evalHarness.evaluateNightlyDreamGate({
      beforeReport: cmp.memoryV3,
      afterReport: cmp.memoryV3,
      workBrainDir: router.dualBrain.workBrainDir,
      editsCount: 2,
      truthLossRatio: 0,
      candidateDiffText: '+Updated rate limiter documentation.',
    })
    assert.equal(gate.passed, true)
    assert.equal(gate.l4Leaks.length, 0)
  })
})
