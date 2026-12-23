import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { duplexPair } from 'node:stream'
import { describe, it } from 'node:test'
import { HookBus } from '../hooks/bus.ts'
import { VirtualClock } from '../clock.ts'
import { replyWaitStatusSchema } from '../domain.ts'
import type { Op, Ref } from '../domain.ts'
import { createEngine } from '../main.ts'
import { intentMigration } from '../intents/drafts.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundEchoRegistry } from '../outbound/echo.ts'
import { OutboundGate } from '../outbound/gate.ts'
import type { OutboundConnector } from '../outbound/gate.ts'
import { handleOutboundRoute } from '../outbound/http.ts'
import type { OutboundAccess } from '../outbound/http.ts'
import {
  OutboundError,
  OutboundStore,
  evaluateRedLines,
  outboundMigration,
  outboundV2Migration,
  policyAndChannelsMigration,
} from '../outbound/intents.ts'
import {
  AI_CLONE_SUFFIX,
  DEFAULT_RISK_AUTO_MIN_JITTER_MS,
  resolveSendPolicy,
} from '../outbound/send-plan.ts'
import { AUTO_UNDO_WINDOW_MS } from '../policy/autonomy.ts'
import { UNATTENDED_EXPIRATION_MS, UnifiedPolicyGate } from '../policy/gate.ts'
import type { UserSessionConnector, WriteResult } from '../ports.ts'
import { migrate } from '../storage/migrate.ts'
import { Store } from '../storage/store.ts'

const OWNER = 'owner-1'
const PROJECT = 'proj-v2'
const DM_CHAT_A: Ref = 'ref:feishu/t1/conversation/dm-peer-a'
const DM_CHAT_B: Ref = 'ref:feishu/t1/conversation/dm-peer-b'
const GROUP_CHAT: Ref = 'ref:feishu/t1/conversation/grp-alpha'
const PEER_A: Ref = 'ref:feishu/t1/participant/peer_a'
const PEER_B: Ref = 'ref:feishu/t1/participant/peer_b'
const PEER_EXT: Ref = 'ref:feishu/t2-external/participant/ext_1'

function withTempDir(run: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'aiu-send-mode-'))
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true })
    })
}

describe('outbound submit-time red lines', () => {
  const input = {
    owner: OWNER, initiatedBy: 'owner', project: PROJECT, sourceRef: 'status', target: DM_CHAT_A,
    targetKind: 'dm', op: { kind: 'send', text: 'Status update' }, knowledgeRevisions: [],
    audience: [PEER_A], grantVersion: 'g1', ownerHasSentToTarget: true,
    provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
  } as const

  it('treats a missing target kind as first contact even with known history', t => {
    const store = new Store(':memory:')
    t.after(() => store.close())
    const { connector } = makeConnector()
    const breaker = new AutoSendBreaker(store.outbound.rawDb)
    const gate = new OutboundGate({ store: store.outbound, connector, clock: new VirtualClock(), breaker })
    const { targetKind: _targetKind, ...unknown } = input
    const draft = gate.createDraft(unknown)
    assert.deepEqual(draft.redLines.map(hit => hit.code), ['first_contact'])
  })

  it('sends an old approved record with no target kind back for first-contact review during recovery', async t => {
    const store = new Store(':memory:')
    t.after(() => store.close())
    const { connector, calls } = makeConnector()
    const clock = new VirtualClock(100_000)
    const breaker = new AutoSendBreaker(store.outbound.rawDb)
    const gate = new OutboundGate({ store: store.outbound, connector, clock, breaker })
    const draft = gate.createDraft(input)
    store.outbound.markApproved(OWNER, draft.idempotencyKey, draft, clock.now().getTime(), true)
    store.rawDb.prepare("UPDATE personal_outbound_intents SET data = json_remove(data, '$.targetKind') WHERE idempotency_key = ?")
      .run(draft.idempotencyKey)
    const recovered = await gate.recoverOnStartup(OWNER)
    assert.deepEqual(recovered.reverted.map(record => record.redLines.map(hit => hit.code)), [['first_contact']])
    assert.equal(calls.length, 0)
  })

  it('checks rewritten text before manual, auto-silent and auto-60s delivery', async t => {
    const store = new Store(':memory:')
    t.after(() => store.close())
    let replacement = '@all status update'
    const hookBus = new HookBus()
    hookBus.subscribe('beforeOutboundSubmit', () => ({ text: replacement }))
    const clock = new VirtualClock(100_000)
    const policyGate = new UnifiedPolicyGate(store.outbound.rawDb, { nowMs: () => clock.now().getTime() })
    const { connector, calls } = makeConnector()
    const gate = new OutboundGate({
      store: store.outbound, connector, autoSendConnector: connector, clock, hookBus, policyGate,
      breaker: new AutoSendBreaker(store.outbound.rawDb, { autoSendEnabled: true }),
    })
    const draft = gate.createDraft(input)
    const approval = { ...draft, acknowledgedRedLines: true }
    await assert.rejects(gate.approveAndSubmit(OWNER, draft.idempotencyKey, approval), /large_audience/u)

    gate.getPolicyGate()!.setDial(OWNER, `contact:${PEER_A}`, 'autonomyLevel', 'silent_auto')
    gate.getPolicyGate()!.setDial(OWNER, `contact:${PEER_A}`, 'initiative', 2)
    const silent = await gate.executeAutoSend({ ...input, sourceRef: 'silent', contactRef: PEER_A, category: 'checkin' })
    assert.equal(silent.executed, false)
    assert.match(silent.transportPlan.downgradedReason ?? '', /large_audience/u)

    policyGate.setDial(OWNER, 'owner', 'autonomyLevel', 'auto_undo')
    const timed = gate.createDraft({ ...input, sourceRef: 'timed', requestedLevel: 'auto_undo' })
    gate.markVisible(OWNER, timed.idempotencyKey)
    await clock.advanceBy(61_000)
    const elapsed = await gate.tryExecuteAutoUndo(OWNER, timed.idempotencyKey)
    assert.equal(elapsed.executed, false)
    assert.match(elapsed.reason ?? '', /large_audience/u)
    assert.equal(elapsed.intent.autonomy, 'ask')

    replacement = 'Internal project name'
    policyGate.upsertDisclosureRule({ owner: OWNER, pattern: 'Internal project name', label: 'private', action: 'hard_block' })
    await assert.rejects(gate.approveAndSubmit(OWNER, draft.idempotencyKey, approval), /disclosure_rule_blocked/u)
    assert.equal(calls.length, 0)

    replacement = 'Status confirmed'
    await gate.approveAndSubmit(OWNER, draft.idempotencyKey, approval)
    assert.deepEqual(calls.map(call => call.op), [{ kind: 'send', text: replacement }])
  })
})

function openStandaloneV2Db(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath)
  migrate(db, [intentMigration, outboundMigration, outboundV2Migration])
  return db
}

function makeConnector(prefix = 'msg') {
  let seq = 0
  const calls: { target: Ref, op: Op, key: string, grant: string }[] = []
  const connector: OutboundConnector = {
    async write(target, op, key, grant): Promise<WriteResult> {
      seq += 1
      calls.push({ target, op, key, grant })
      return { state: 'confirmed', receipt: `ref:feishu/t1/message/${prefix}-${seq}` }
    },
    async reconcile(): Promise<WriteResult> {
      return { state: 'unknown' }
    },
  }
  return { connector, calls }
}

const activeHttpServers = new Map<number, Server>()

function sendLoopbackRequestOnce(
  port: number,
  options: {
    method: string
    path: string
    headers?: Record<string, string>
    body?: string
  },
  useInMemorySocket: boolean,
): Promise<{ status: number, json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const server = activeHttpServers.get(port)
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: options.method,
        path: options.path,
        headers: options.headers,
        ...(useInMemorySocket && server
          ? {
              createConnection: () => {
                const [client, peer] = duplexPair()
                server.emit('connection', peer)
                return client as Socket
              },
            }
          : {}),
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        })
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) as Record<string, unknown> })
        })
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

async function sendLoopbackRequest(
  port: number,
  options: {
    method: string
    path: string
    headers?: Record<string, string>
    body?: string
  },
): Promise<{ status: number, json: Record<string, unknown> }> {
  try {
    return await sendLoopbackRequestOnce(port, options, false)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM' && activeHttpServers.has(port)) {
      return await sendLoopbackRequestOnce(port, options, true)
    }
    throw err
  }
}

async function withHttpServer(
  gate: OutboundGate,
  access: OutboundAccess,
  run: (port: number) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname.split('/').map(part => decodeURIComponent(part))
    void handleOutboundRoute(req, res, path, gate, access).then(handled => {
      if (!handled && !res.writableEnded) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'Unhandled route' }))
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  activeHttpServers.set(address.port, server)
  try {
    await run(address.port)
  } finally {
    activeHttpServers.delete(address.port)
    await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())))
  }
}

describe('Initiative x SendMode, R1-R6 Red Lines, Stream Breaker & Echo Registry', () => {
  it('only narrows the owner-set autonomy level: requested level, initiative off, child session, untrusted memory', () => {
    const base = { policy: { level: 'silent_auto', initiative: 2 }, idempotencyKey: 'k', chatId: DM_CHAT_A, text: 'ping' } as const

    const auto = resolveSendPolicy(base)
    assert.equal(auto.level, 'silent_auto')
    assert.equal(auto.requiresHumanApproval, false)

    // auto_undo carries the 60s undo window derived at the outbound boundary.
    const undo = resolveSendPolicy({ ...base, requestedLevel: 'auto_undo' })
    assert.equal(undo.level, 'auto_undo')
    assert.equal(undo.undoWindowMs, AUTO_UNDO_WINDOW_MS)

    // A requested level can lower the configured one, never raise it.
    const raised = resolveSendPolicy({ ...base, policy: { level: 'ask', initiative: 2 }, requestedLevel: 'silent_auto' })
    assert.equal(raised.level, 'ask')
    assert.equal(raised.requiresHumanApproval, true)

    const off = resolveSendPolicy({ ...base, policy: { level: 'silent_auto', initiative: 0 } })
    assert.equal(off.level, 'draft')
    assert.equal(off.downgradedReason, 'initiative_off_blocks_auto_send')

    // Child session MUST NEVER inherit auto-*, capped at 'ask'.
    const childPlan = resolveSendPolicy({ ...base, isChildSession: true, idempotencyKey: 'k-child' })
    assert.equal(childPlan.level, 'ask')
    assert.equal(childPlan.requiresHumanApproval, true)
    assert.equal(childPlan.downgradedReason, 'child_session_auto_blocked')

    // Untrusted memory trust tag downgrades silent_auto to ask.
    const untrustedPlan = resolveSendPolicy({ ...base, memoryTrustTags: ['owner_verified', 'agent_dreamed'], idempotencyKey: 'k-untrusted' })
    assert.equal(untrustedPlan.level, 'ask')
    assert.equal(untrustedPlan.requiresHumanApproval, true)
    assert.equal(untrustedPlan.downgradedReason, 'unverified_memory_trust')
  })

  it('enforces all 6 unified hard red lines R1-R6 and replyWaitStatus answered_unverified', () => {
    assert.equal(replyWaitStatusSchema.parse('answered_unverified'), 'answered_unverified')

    // R1: sensitive_disclosure ('l4' and 'unknown')
    const r1 = evaluateRedLines({
      target: DM_CHAT_A,
      targetKind: 'dm',
      provenance: [{ kind: 'entity', ref: 'kb/unknown-1', sensitivity: 'unknown' }],
      ownerHasSentToTarget: true,
    })
    assert.deepEqual(r1.map(h => h.code), ['sensitive_disclosure'])

    // R2: business_write
    const r2 = evaluateRedLines({
      target: DM_CHAT_A,
      targetKind: 'dm',
      provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
      actionKind: 'business_write',
      ownerHasSentToTarget: true,
    })
    assert.deepEqual(r2.map(h => h.code), ['business_write'])

    // R3: git_push_or_mr
    const r3 = evaluateRedLines({
      target: DM_CHAT_A,
      targetKind: 'dm',
      provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
      actionKind: 'git_push_or_mr',
      ownerHasSentToTarget: true,
    })
    assert.deepEqual(r3.map(h => h.code), ['git_push_or_mr'])

    // R4: first_contact fails closed when undefined
    const r4Dm = evaluateRedLines({
      target: DM_CHAT_A,
      targetKind: 'dm',
      provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
    })
    assert.deepEqual(r4Dm.map(h => h.code), ['first_contact'])
    const r4Group = evaluateRedLines({
      target: GROUP_CHAT,
      targetKind: 'group',
      provenance: [{ kind: 'conversation', ref: GROUP_CHAT, sensitivity: 'normal' }],
    })
    assert.deepEqual(r4Group.map(h => h.code), ['first_contact'])

    // R5: commitment (ETA / deadline / date promise / resource / headcount / budget)
    for (const text of [
      'ETA 17:00 before release',
      'We will deliver by Friday',
      '今天下午5点前发给你',
      '我来负责并增加2个HC预算',
    ]) {
      const r5 = evaluateRedLines({
        target: DM_CHAT_A,
        targetKind: 'dm',
        provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
        ownerHasSentToTarget: true,
        text,
      })
      assert.deepEqual(r5.map(h => h.code), ['commitment'], `Expected commitment red line for: ${text}`)
    }

    // R6: large_audience (@all / @所有人 / external member / >=100 audience)
    const r6MentionAll = evaluateRedLines({
      target: GROUP_CHAT,
      targetKind: 'group',
      provenance: [{ kind: 'conversation', ref: GROUP_CHAT, sensitivity: 'normal' }],
      ownerHasPostedInTarget: true,
      text: '@所有人 请确认',
    })
    assert.deepEqual(r6MentionAll.map(h => h.code), ['large_audience'])

    const r6External = evaluateRedLines({
      target: GROUP_CHAT,
      targetKind: 'group',
      provenance: [{ kind: 'conversation', ref: GROUP_CHAT, sensitivity: 'normal' }],
      ownerHasPostedInTarget: true,
      audience: [PEER_A, PEER_EXT],
      ownerTenant: 't1',
    })
    assert.deepEqual(r6External.map(h => h.code), ['large_audience'])

    const bigAudience: Ref[] = Array.from({ length: 100 }, (_, i) => `ref:feishu/t1/participant/u-${i}` as Ref)
    const r6Count = evaluateRedLines({
      target: GROUP_CHAT,
      targetKind: 'group',
      provenance: [{ kind: 'conversation', ref: GROUP_CHAT, sensitivity: 'normal' }],
      ownerHasPostedInTarget: true,
      audience: bigAudience,
      ownerTenant: 't1',
    })
    assert.deepEqual(r6Count.map(h => h.code), ['large_audience'])
  })

  it('selects lark-cli with 〔AI分身〕 by default for auto-silent, supports larkx toggle (>=3s jitter), and keeps manual larkx suffix-free', async () => {
    await withTempDir(async dir => {
      const store = new Store(join(dir, 'super-agent.sqlite'))
      try {
        const clock = new VirtualClock(1_750_000_000_000)
        const timeline: string[] = []
        const sleepCalls: number[] = []
        const { connector: manualConn, calls: manualCalls } = makeConnector('manual')
        const { connector: rawAutoConn, calls: autoCalls } = makeConnector('auto')
        const autoConn: OutboundConnector = {
          async write(target, op, key, grant) {
            timeline.push(`write:${key}`)
            return rawAutoConn.write(target, op, key, grant)
          },
          reconcile(key) {
            return rawAutoConn.reconcile(key)
          },
        }
        const breaker = new AutoSendBreaker(store.outbound.rawDb, { autoSendEnabled: true })
        const gate = new OutboundGate({
          store: store.outbound,
          connector: manualConn,
          autoSendConnector: autoConn,
          clock,
          breaker,
          echoRegistry: store.echoRegistry,
          sleep: async ms => {
            sleepCalls.push(ms)
            timeline.push(`sleep:${ms}`)
          },
        })

        // Owner sets PEER_A to silent_auto.
        gate.getPolicyGate()!.setDial(OWNER, `contact:${PEER_A}`, 'autonomyLevel', 'silent_auto')
        gate.getPolicyGate()!.setDial(OWNER, `contact:${PEER_A}`, 'initiative', 2)
        assert.equal(gate.getAllowRiskAutoSend(OWNER), false)

        // 1) Default auto-silent transport: lark-cli --as user --idempotency-key + 〔AI分身〕 suffix.
        const auto1 = await gate.executeAutoSend({
          owner: OWNER,
          initiatedBy: 'agent',
          project: PROJECT,
          sourceRef: 'proactive/1',
          target: DM_CHAT_A,
          targetKind: 'dm',
          op: { kind: 'send', text: '收到，已记录同步。' },
          knowledgeRevisions: ['k@1'],
          audience: [PEER_A],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          contactRef: PEER_A,
          category: 'checkin',
        })
        assert.equal(auto1.executed, true)
        assert.equal(auto1.transportPlan.channel, 'auto')
        assert.equal(auto1.transportPlan.command, 'pack')
        assert.equal(auto1.transportPlan.jitterMs, 0)
        assert.equal(sleepCalls.length, 0)
        assert.equal(autoCalls.length, 1)
        assert.ok(autoCalls[0]!.key.length > 0)
        const dispatchedText1 = autoCalls[0]!.op.kind === 'send' ? autoCalls[0]!.op.text : ''
        assert.ok(dispatchedText1.endsWith(AI_CLONE_SUFFIX))

        // Child session NEVER inherits auto-silent and NEVER executes auto-send!
        const childBlocked = await gate.executeAutoSend({
          owner: OWNER,
          initiatedBy: 'agent',
          project: PROJECT,
          sourceRef: 'proactive/child',
          target: DM_CHAT_A,
          targetKind: 'dm',
          op: { kind: 'send', text: '子会话尝试自动发送' },
          knowledgeRevisions: ['k@1'],
          audience: [PEER_A],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          contactRef: PEER_A,
          category: 'checkin',
          isChildSession: true,
        })
        assert.equal(childBlocked.executed, false)
        assert.equal(childBlocked.transportPlan.level, 'ask')
        assert.equal(childBlocked.transportPlan.downgradedReason, 'child_session_auto_blocked')
        assert.equal(autoCalls.length, 1)

        // Red-line (R5 commitment) downgrades auto-silent to default requiring human confirmation.
        const redLineBlocked = await gate.executeAutoSend({
          owner: OWNER,
          initiatedBy: 'agent',
          project: PROJECT,
          sourceRef: 'proactive/r5',
          target: DM_CHAT_A,
          targetKind: 'dm',
          op: { kind: 'send', text: '预计今天下午五点前发给你' },
          knowledgeRevisions: ['k@1'],
          audience: [PEER_A],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          contactRef: PEER_A,
          category: 'checkin',
        })
        assert.equal(redLineBlocked.executed, false)
        assert.equal(redLineBlocked.transportPlan.level, 'ask')
        assert.equal(redLineBlocked.transportPlan.downgradedReason, 'red_line_requires_owner_confirmation')
        assert.equal(autoCalls.length, 1)

        // 2) Toggle allowRiskAutoSend ON -> auto_risk with warning + >= 3000ms jitter + 〔AI分身〕.
        const toggled = gate.setAllowRiskAutoSend(OWNER, true)
        assert.equal(toggled.allowRiskAutoSend, true)
        assert.ok(toggled.warning && toggled.warning.length > 0)

        const auto2 = await gate.executeAutoSend({
          owner: OWNER,
          initiatedBy: 'agent',
          project: PROJECT,
          sourceRef: 'proactive/2',
          target: DM_CHAT_A,
          targetKind: 'dm',
          op: { kind: 'send', text: '已确认收到' },
          knowledgeRevisions: ['k@1'],
          audience: [PEER_A],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          contactRef: PEER_A,
          category: 'checkin',
          requestedJitterMs: 500,
        })
        assert.equal(auto2.executed, true)
        assert.equal(auto2.transportPlan.channel, 'auto_risk')
        assert.equal(auto2.transportPlan.command, 'pack')
        assert.ok(auto2.transportPlan.jitterMs >= DEFAULT_RISK_AUTO_MIN_JITTER_MS)
        assert.ok(auto2.transportPlan.banRiskWarning)
        assert.equal(autoCalls.length, 2)
        assert.equal(sleepCalls.length, 1)
        assert.ok(sleepCalls[0]! >= DEFAULT_RISK_AUTO_MIN_JITTER_MS)
        const sleepIdx = timeline.indexOf(`sleep:${sleepCalls[0]!}`)
        const write2Idx = timeline.indexOf(`write:${auto2.intent.idempotencyKey}`)
        assert.ok(sleepIdx !== -1 && write2Idx !== -1 && sleepIdx < write2Idx, 'jitter sleep must precede autoSendConnector.write')

        // 3) 2-send breaker on DM_CHAT_A is now tripped -> 3rd send on DM_CHAT_A is blocked,
        //    while DM_CHAT_B (different stream) can STILL auto-send!
        assert.equal(breaker.canAutoSend(OWNER, DM_CHAT_A).allowed, false)
        assert.equal(breaker.canAutoSend(OWNER, DM_CHAT_B).allowed, true)
        const auto3Blocked = await gate.executeAutoSend({
          owner: OWNER,
          initiatedBy: 'agent',
          project: PROJECT,
          sourceRef: 'proactive/3',
          target: DM_CHAT_A,
          targetKind: 'dm',
          op: { kind: 'send', text: '第3条连续自动回复应被熔断' },
          knowledgeRevisions: ['k@1'],
          audience: [PEER_A],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          contactRef: PEER_A,
          category: 'checkin',
        })
        assert.equal(auto3Blocked.executed, false)
        assert.equal(autoCalls.length, 2)

        // Owner sets PEER_B to silent_auto and auto-sends on DM_CHAT_B cleanly.
        gate.getPolicyGate()!.setDial(OWNER, `contact:${PEER_B}`, 'autonomyLevel', 'silent_auto')
        gate.getPolicyGate()!.setDial(OWNER, `contact:${PEER_B}`, 'initiative', 2)
        const otherStreamAuto = await gate.executeAutoSend({
          owner: OWNER,
          initiatedBy: 'agent',
          project: PROJECT,
          sourceRef: 'proactive/other-stream',
          target: DM_CHAT_B,
          targetKind: 'dm',
          op: { kind: 'send', text: '另一会话正常发送' },
          knowledgeRevisions: ['k@1'],
          audience: [PEER_B],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: DM_CHAT_B, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          contactRef: PEER_B,
          category: 'checkin',
        })
        assert.equal(otherStreamAuto.executed, true)
        assert.equal(autoCalls.length, 3)

        // 4) Human-confirmed 'default' send uses larkx WITHOUT 〔AI分身〕 suffix and resets DM_CHAT_A breaker!
        const manualDraft = gate.createDraft({
          owner: OWNER,
          initiatedBy: 'owner',
          project: PROJECT,
          sourceRef: 'manual/1',
          target: DM_CHAT_A,
          targetKind: 'dm',
          op: { kind: 'send', text: '本人确认发送的正文' },
          knowledgeRevisions: ['k@1'],
          audience: [PEER_A],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
        })
        const manualSent = await gate.approveAndSubmit(OWNER, manualDraft.idempotencyKey, {
          draftRevision: 1,
          knowledgeRevisions: ['k@1'],
          audience: [PEER_A],
          grantVersion: 'g1',
        })
        assert.equal(manualSent.state, 'confirmed')
        assert.equal(manualCalls.length, 1)
        const manualText = manualCalls[0]!.op.kind === 'send' ? manualCalls[0]!.op.text : ''
        assert.equal(manualText, '本人确认发送的正文')
        assert.ok(!manualText.includes(AI_CLONE_SUFFIX))
        assert.equal(breaker.canAutoSend(OWNER, DM_CHAT_A).allowed, true)

        // 5) Echo registry recorded all sent messages & detects 4-line reply echo and TTL expiry.
        const activeEchoes = store.echoRegistry.listActive(OWNER, DM_CHAT_A, clock.now().getTime())
        assert.equal(activeEchoes.length, 3)
        assert.equal(
          store.echoRegistry.isSelfEcho({
            owner: OWNER,
            stream: DM_CHAT_A,
            messageId: auto1.intent.receipt,
            nowMs: clock.now().getTime(),
          }).matched,
          true,
        )
        assert.equal(
          store.echoRegistry.isSelfEcho({
            owner: OWNER,
            stream: GROUP_CHAT,
            text: '本人确认发送的正文',
            nowMs: clock.now().getTime(),
          }).matched,
          false,
        )
      } finally {
        store.close()
      }
    })
  })

  it('tracks 4-line reply_prefix_hash and TTL in outbound_echo_registry and exposes outbound settings HTTP routes', async () => {
    await withTempDir(async dir => {
      const store = new Store(join(dir, 'http.sqlite'))
      try {
        const clock = new VirtualClock(1_750_000_000_000)
        const now = clock.now().getTime()
        const { connector } = makeConnector()
        const breaker = new AutoSendBreaker(store.outbound.rawDb, { autoSendEnabled: true })
        const gate = new OutboundGate({
          store: store.outbound,
          connector,
          clock,
          breaker,
          echoRegistry: store.echoRegistry,
        })

        // 6-line message: Feishu reply quotes truncate to the first 4 lines.
        const multiLineMsg = [
          '第一行：项目状态同步',
          '第二行：已完成回归检查',
          '第三行：等待环境就绪',
          '第四行：详情见构建日志',
          '第五行：补充说明',
          '第六行：〔AI分身〕',
        ].join('\n')
        const echo = store.echoRegistry.record({
          owner: OWNER,
          messageId: 'ref:feishu/t1/message/echo-1',
          stream: GROUP_CHAT,
          text: multiLineMsg,
          sourceIntentId: 'intent-echo-1',
          sendChannel: 'lark_cli_auto',
          createdAt: now,
          ttlMs: 60_000,
        })
        assert.equal(echo.sendChannel, 'lark_cli_auto')

        const fourLineQuote = [
          '第一行：项目状态同步',
          '第二行：已完成回归检查',
          '第三行：等待环境就绪',
          '第四行：详情见构建日志',
        ].join('\n')
        const prefixHit = store.echoRegistry.isSelfEcho({
          owner: OWNER,
          stream: GROUP_CHAT,
          text: fourLineQuote,
          nowMs: now + 10_000,
        })
        assert.equal(prefixHit.matched, true)
        if (prefixHit.matched) {
          assert.equal(prefixHit.reason, 'reply_prefix_hash')
        }

        // Expired entry no longer matches and pruneExpired removes it.
        const expiredHit = store.echoRegistry.isSelfEcho({
          owner: OWNER,
          stream: GROUP_CHAT,
          text: fourLineQuote,
          nowMs: now + 60_000,
        })
        assert.equal(expiredHit.matched, false)
        assert.equal(store.echoRegistry.pruneExpired(now + 60_000), 1)

        // Loopback HTTP checks for /api/outbound/settings, /api/outbound/breaker, /api/drafts.
        const access: OutboundAccess = { owner: OWNER, token: 'tok-v2' }
        await withHttpServer(gate, access, async port => {
          const headers = {
            host: `127.0.0.1:${port}`,
            'x-mec-token': access.token,
            'content-type': 'application/json',
          }

          const settingsGet = await sendLoopbackRequest(port, {
            method: 'GET',
            path: '/api/outbound/settings',
            headers: { host: `127.0.0.1:${port}`, 'x-mec-token': access.token },
          })
          assert.equal(settingsGet.status, 200)
          assert.equal(settingsGet.json.allowRiskAutoSend, false)

          const settingsSet = await sendLoopbackRequest(port, {
            method: 'POST',
            path: '/api/outbound/settings',
            headers,
            body: JSON.stringify({ allowRiskAutoSend: true }),
          })
          assert.equal(settingsSet.status, 200)
          assert.equal(settingsSet.json.allowRiskAutoSend, true)
          assert.ok(typeof settingsSet.json.warning === 'string')

          const draftRes = await sendLoopbackRequest(port, {
            method: 'POST',
            path: '/api/drafts',
            headers,
            body: JSON.stringify({
              project: PROJECT,
              sourceRef: 'http/r5',
              target: DM_CHAT_A,
              targetKind: 'dm',
              op: { kind: 'send', text: 'By tomorrow EOD we will finish' },
              knowledgeRevisions: ['k@1'],
              audience: [PEER_A],
              grantVersion: 'g1',
              provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
              ownerHasSentToTarget: true,
              contactRef: PEER_A,
              category: 'checkin',
            }),
          })
          assert.equal(draftRes.status, 201)
          assert.deepEqual(
            (draftRes.json.redLines as Array<{ code: string }>).map(r => r.code),
            ['commitment'],
          )
          assert.equal(draftRes.json.autonomy, 'ask')

          const breakerGet = await sendLoopbackRequest(port, {
            method: 'GET',
            path: `/api/outbound/breaker?stream=${encodeURIComponent(DM_CHAT_A)}`,
            headers: { host: `127.0.0.1:${port}`, 'x-mec-token': access.token },
          })
          assert.equal(breakerGet.status, 200)
          assert.equal((breakerGet.json.breaker as Record<string, unknown>).stream, DM_CHAT_A)
        })
      } finally {
        store.close()
      }
    })
  })

  it('wires autoSendConnector in createEngine (lark-cli default, larkx opt-in w/ >=3s sleep, fail-closed when observeOnly)', async () => {
    await withTempDir(async dir => {
      const makeSessionConnector = (prefix: string): { conn: UserSessionConnector, writes: Array<{ target: Ref, op: Op, key: string }> } => {
        let seq = 0
        const writes: Array<{ target: Ref, op: Op, key: string }> = []
        const conn: UserSessionConnector = {
          async me() { return { owner: PEER_A, grantVersion: 'g1' } },
          async resolve() { return null },
          async streams() { return { items: [], gaps: [] } },
          async probe() { return { live: 'none', history: 'none', actions: {} } },
          async status() { return { link: 'online' } },
          async *watch() {},
          async backfill() { return { items: [], gaps: [] } },
          async write(target, op, key) {
            seq += 1
            writes.push({ target, op, key })
            return { state: 'confirmed', receipt: `ref:feishu/t1/message/${prefix}-${seq}` }
          },
          async reconcile() { return { state: 'unknown' } },
          async revoke() {},
        }
        return { conn, writes }
      }

      const cli = makeSessionConnector('cli')
      const larkx = makeSessionConnector('larkx')
      const { connector: manualConn } = makeConnector('manual')
      const sleepSpy: number[] = []
      let stopDuringSleep = false

      const clock = new VirtualClock(1_750_000_000_000)
      const engine = createEngine({
        connectors: { 'feishu-cli': cli.conn, larkx: larkx.conn },
        capabilities: [],
        clock,
        dbPath: join(dir, 'live-engine.sqlite'),
        apiPort: 0,
        personalAccess: { owner: OWNER, token: 'tok-engine', canView: () => true },
        personalWorker: {
          owner: OWNER,
          policy: {
            knowledgeEnabled: false,
            settings: () => ({ version: 'v1', privateEnabled: true }),
            canRead: () => false,
            readSource: async () => null,
          },
          cardRouter: { tenant: 't1', defaultProject: PROJECT, observeOnly: false },
          outbound: {
            connector: manualConn,
            sleep: async ms => {
              sleepSpy.push(ms)
              if (stopDuringSleep) {
                engine.outboundGate()?.setStop(OWNER, true, 'stopped_during_jitter')
              }
            },
          },
        },
      })
      await engine.start()
      try {
        const gate = engine.outboundGate()
        assert.ok(gate)

        gate.getPolicyGate()!.setDial(OWNER, `contact:${PEER_A}`, 'autonomyLevel', 'silent_auto')
        gate.getPolicyGate()!.setDial(OWNER, `contact:${PEER_A}`, 'initiative', 2)

        // 1. Live default routes to feishu-cli (lark-cli --as user --idempotency-key) + 〔AI分身〕, zero sleep.
        const cliRes = await gate.executeAutoSend({
          owner: OWNER,
          initiatedBy: 'agent',
          project: PROJECT,
          sourceRef: 'engine/cli-1',
          target: DM_CHAT_A,
          targetKind: 'dm',
          op: { kind: 'send', text: '同步最新进展' },
          knowledgeRevisions: ['k@1'],
          audience: [PEER_A],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          contactRef: PEER_A,
          category: 'checkin',
        })
        assert.equal(cliRes.executed, true)
        assert.equal(cliRes.transportPlan.command, 'pack')
        assert.equal(cliRes.transportPlan.channel, 'auto')
        assert.equal(cli.writes.length, 1)
        assert.equal(larkx.writes.length, 0)
        assert.equal(sleepSpy.length, 0)
        assert.ok(cli.writes[0]!.op.kind === 'send' && cli.writes[0]!.op.text.endsWith(AI_CLONE_SUFFIX))

        // 2. Opt-in larkx routes to larkx after >=3000ms jitter sleep.
        gate.setAllowRiskAutoSend(OWNER, true)
        const larkxRes = await gate.executeAutoSend({
          owner: OWNER,
          initiatedBy: 'agent',
          project: PROJECT,
          sourceRef: 'engine/larkx-1',
          target: DM_CHAT_A,
          targetKind: 'dm',
          op: { kind: 'send', text: '已确认，稍后同步' },
          knowledgeRevisions: ['k@1'],
          audience: [PEER_A],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          contactRef: PEER_A,
          category: 'checkin',
        })
        assert.equal(larkxRes.executed, true)
        assert.equal(larkxRes.transportPlan.command, 'pack')
        assert.equal(larkxRes.transportPlan.channel, 'auto_risk')
        assert.equal(larkx.writes.length, 1)
        assert.equal(sleepSpy.length, 1)
        assert.ok(sleepSpy[0]! >= DEFAULT_RISK_AUTO_MIN_JITTER_MS)

        // 3. Stop triggered during larkx jitter sleep aborts BEFORE write!
        gate.getPolicyGate()!.setDial(OWNER, `contact:${PEER_B}`, 'autonomyLevel', 'silent_auto')
        gate.getPolicyGate()!.setDial(OWNER, `contact:${PEER_B}`, 'initiative', 2)
        stopDuringSleep = true
        await assert.rejects(
          gate.executeAutoSend({
            owner: OWNER,
            initiatedBy: 'agent',
            project: PROJECT,
            sourceRef: 'engine/stop-during-sleep',
            target: DM_CHAT_B,
            targetKind: 'dm',
            op: { kind: 'send', text: '应在睡眠期间被中止' },
            knowledgeRevisions: ['k@1'],
            audience: [PEER_B],
            grantVersion: 'g1',
            provenance: [{ kind: 'conversation', ref: DM_CHAT_B, sensitivity: 'normal' }],
            ownerHasSentToTarget: true,
            contactRef: PEER_B,
            category: 'checkin',
          }),
          err => err instanceof OutboundError && err.status === 423 && err.code === 'stopped',
        )
        assert.equal(larkx.writes.length, 1)
      } finally {
        await engine.stop()
      }

      // 4. observeOnly: true makes engine autoSendConnector fail-closed (unsupported, zero connector writes).
      const obsCli = makeSessionConnector('obs-cli')
      const obsLarkx = makeSessionConnector('obs-larkx')
      const obsEngine = createEngine({
        connectors: { 'feishu-cli': obsCli.conn, larkx: obsLarkx.conn },
        capabilities: [],
        clock,
        dbPath: join(dir, 'obs-engine.sqlite'),
        apiPort: 0,
        personalAccess: { owner: OWNER, token: 'tok-obs', canView: () => true },
        personalWorker: {
          owner: OWNER,
          policy: {
            knowledgeEnabled: false,
            settings: () => ({ version: 'v1', privateEnabled: true }),
            canRead: () => false,
            readSource: async () => null,
          },
          cardRouter: { tenant: 't1', defaultProject: PROJECT, observeOnly: true },
          outbound: {
            connector: manualConn,
            sleep: async () => {},
          },
        },
      })
      await obsEngine.start()
      try {
        const obsGate = obsEngine.outboundGate()!
        obsGate.getPolicyGate()!.setDial(OWNER, `contact:${PEER_A}`, 'autonomyLevel', 'silent_auto')
        obsGate.getPolicyGate()!.setDial(OWNER, `contact:${PEER_A}`, 'initiative', 2)
        const obsRes = await obsGate.executeAutoSend({
          owner: OWNER,
          initiatedBy: 'agent',
          project: PROJECT,
          sourceRef: 'engine/obs-1',
          target: DM_CHAT_A,
          targetKind: 'dm',
          op: { kind: 'send', text: '观察模式不得外发' },
          knowledgeRevisions: ['k@1'],
          audience: [PEER_A],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          contactRef: PEER_A,
          category: 'checkin',
        })
        assert.equal(obsRes.executed, false)
        assert.equal(obsCli.writes.length, 0)
        assert.equal(obsLarkx.writes.length, 0)
      } finally {
        await obsEngine.stop()
      }
    })
  })

  it('rejects NaN / non-finite requestedJitterMs bypasses in resolveSendPolicy and executeAutoSend', async () => {
    for (const badJitter of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -500, 0]) {
      const plan = resolveSendPolicy({
        policy: { level: 'silent_auto', initiative: 2 },
        allowRiskAutoSend: true,
        requestedJitterMs: badJitter,
        idempotencyKey: 'k-nan',
        chatId: DM_CHAT_A,
        text: 'ping',
      })
      assert.equal(plan.channel, 'auto_risk')
      assert.equal(Number.isFinite(plan.jitterMs), true)
      assert.ok(plan.jitterMs >= DEFAULT_RISK_AUTO_MIN_JITTER_MS)
    }

    await withTempDir(async dir => {
      const store = new Store(join(dir, 'nan-jitter.sqlite'))
      try {
        const clock = new VirtualClock(1_750_000_000_000)
        const { connector: manualConn } = makeConnector('manual')
        const { connector: autoConn, calls: autoCalls } = makeConnector('auto')
        const sleepCalls: number[] = []
        const breaker = new AutoSendBreaker(store.outbound.rawDb, { autoSendEnabled: true })
        const gate = new OutboundGate({
          store: store.outbound,
          connector: manualConn,
          autoSendConnector: autoConn,
          clock,
          breaker,
          echoRegistry: store.echoRegistry,
          sleep: async ms => { sleepCalls.push(ms) },
        })

        gate.getPolicyGate()!.setDial(OWNER, `contact:${PEER_A}`, 'autonomyLevel', 'silent_auto')
        gate.getPolicyGate()!.setDial(OWNER, `contact:${PEER_A}`, 'initiative', 2)
        gate.setAllowRiskAutoSend(OWNER, true)

        const res = await gate.executeAutoSend({
          owner: OWNER,
          initiatedBy: 'agent',
          project: PROJECT,
          sourceRef: 'proactive/nan-jitter',
          target: DM_CHAT_A,
          targetKind: 'dm',
          op: { kind: 'send', text: '非有限抖动参数不应绕过 3s 睡眠' },
          knowledgeRevisions: ['k@1'],
          audience: [PEER_A],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          contactRef: PEER_A,
          category: 'checkin',
          requestedJitterMs: Number.NaN,
        })
        assert.equal(res.executed, true)
        assert.equal(res.transportPlan.channel, 'auto_risk')
        assert.equal(Number.isFinite(res.transportPlan.jitterMs), true)
        assert.ok(res.transportPlan.jitterMs >= DEFAULT_RISK_AUTO_MIN_JITTER_MS)
        assert.deepEqual(sleepCalls, [DEFAULT_RISK_AUTO_MIN_JITTER_MS])
        assert.equal(autoCalls.length, 1)
      } finally {
        store.close()
      }
    })
  })

  it('M1-B: UnifiedPolicyGate sparse inheritance, Tool Gate precedence, 30m expiration, no auto-promotion, 3-rejection demotion, and auto_undo visible_at + HTTP endpoints', async () => {
    await withTempDir(async dir => {
      const db = openStandaloneV2Db(join(dir, 'policy-v3.sqlite'))
      try {
        migrate(db, [intentMigration, outboundMigration, outboundV2Migration, policyAndChannelsMigration])
        const clock = new VirtualClock(1_750_000_000_000)
        const store = new OutboundStore(db)
        const breaker = new AutoSendBreaker(db, { autoSendEnabled: true })
        const policyGate = new UnifiedPolicyGate(db, { nowMs: () => clock.now().getTime() })
        const { connector: manualConn, calls: manualCalls } = makeConnector('manual-v3')
        const { connector: autoConn, calls: autoCalls } = makeConnector('auto-v3')

        const gate = new OutboundGate({
          store,
          connector: manualConn,
          autoSendConnector: autoConn,
          clock,
          breaker,
          policyGate,
        })

        // 1) Cold-start defaults & sparse inheritance
        const cold = policyGate.resolveDials(OWNER, ['session:s1', 'contact:peer1', 'channel:larkx_manual'])
        assert.equal(cold.autonomyLevel.value, 'ask')
        assert.equal(cold.autonomyLevel.source, 'factory')
        assert.equal(cold.initiative.value, 3)
        assert.equal(cold.initiative.source, 'factory')

        policyGate.setDial(OWNER, 'owner', 'initiative', 2)
        policyGate.setDial(OWNER, 'contact:peer1', 'autonomyLevel', 'observe')
        const sparse = policyGate.resolveDials(OWNER, ['session:s1', 'contact:peer1', 'channel:larkx_manual'])
        assert.equal(sparse.autonomyLevel.value, 'observe')
        assert.equal(sparse.autonomyLevel.source, 'contact:peer1')
        assert.equal(sparse.initiative.value, 2)
        assert.equal(sparse.initiative.source, 'owner')
        // Legacy send-mode tokens are not accepted as levels.
        assert.throws(() => policyGate.setDial(OWNER, 'contact:peer1', 'autonomyLevel', 'auto-silent'))

        assert.equal(policyGate.resetDial(OWNER, 'contact:peer1', 'autonomyLevel'), true)
        assert.equal(policyGate.resolveDials(OWNER, ['contact:peer1']).autonomyLevel.source, 'factory')

        // 2) Deterministic Tool Gate precedence:
        // deny > R1-R6 > taint narrowing > site > tool > connector > category > require_approval > always_allow
        policyGate.upsertToolRule({ owner: OWNER, scopeLevel: 'category', targetPattern: 'repo_read', effect: 'always_allow' })
        policyGate.upsertToolRule({ owner: OWNER, scopeLevel: 'connector', targetPattern: 'github', effect: 'require_approval' })
        policyGate.upsertToolRule({ owner: OWNER, scopeLevel: 'tool', targetPattern: 'read_file', effect: 'always_allow' })
        policyGate.upsertToolRule({ owner: OWNER, scopeLevel: 'site', targetPattern: 'prod.internal', effect: 'require_approval' })
        policyGate.upsertToolRule({ owner: OWNER, scopeLevel: 'deny', targetPattern: 'rm_rf', effect: 'deny' })

        // tool wins over connector when no site matches
        const toolWins = policyGate.evaluateToolCall({ owner: OWNER, tool: 'read_file', connector: 'github', category: 'repo_read' })
        assert.equal(toolWins.decision, 'always_allow')
        assert.equal(toolWins.winningScopeLevel, 'tool')

        // site wins over tool
        const siteWins = policyGate.evaluateToolCall({ owner: OWNER, tool: 'read_file', site: 'prod.internal', connector: 'github' })
        assert.equal(siteWins.decision, 'require_approval')
        assert.equal(siteWins.winningScopeLevel, 'site')

        // within same level, require_approval > always_allow
        policyGate.upsertToolRule({ owner: OWNER, scopeLevel: 'tool', targetPattern: 'read_file', effect: 'require_approval' })
        const reqBeatsAllow = policyGate.evaluateToolCall({ owner: OWNER, tool: 'read_file' })
        assert.equal(reqBeatsAllow.decision, 'require_approval')

        // taint narrowing forces silent_auto -> ask and requires approval
        policyGate.setDial(OWNER, 'owner', 'autonomyLevel', 'silent_auto')
        const tainted = policyGate.evaluateToolCall({
          owner: OWNER,
          tool: 'safe_read',
          taintTags: ['external_untrusted'],
        })
        assert.equal(tainted.decision, 'require_approval')
        assert.equal(tainted.taintNarrowed, true)
        assert.equal(tainted.effectiveLevel, 'ask')

        // R1-R6 redline cannot be bypassed
        const redlineTool = policyGate.evaluateToolCall({
          owner: OWNER,
          tool: 'safe_read',
          redLineInput: {
            target: DM_CHAT_A,
            targetKind: 'dm',
            provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
            ownerHasSentToTarget: true,
            text: 'We will ship by Friday EOD',
          },
        })
        assert.equal(redlineTool.decision, 'require_approval')
        assert.ok(redlineTool.redLines.some(r => r.code === 'commitment'))

        // deny wins over everything + batch takes strictest
        const batch = policyGate.evaluateToolBatch([
          { owner: OWNER, tool: 'other', category: 'repo_read' },
          { owner: OWNER, tool: 'rm_rf', category: 'repo_read' },
        ])
        assert.equal(batch.decision, 'deny')
        assert.equal(batch.strictestIndex, 1)

        // reset the owner level back to the factory default
        policyGate.resetDial(OWNER, 'owner', 'autonomyLevel')

        // 3) Unattended 30m expiration (excluded from explicit rejection count & demotion)
        const expDraft = gate.createDraft({
          owner: OWNER,
          initiatedBy: 'owner',
          project: PROJECT,
          sourceRef: 'exp/1',
          target: DM_CHAT_A,
          targetKind: 'dm',
          op: { kind: 'send', text: 'expiring draft' },
          knowledgeRevisions: ['k@1'],
          audience: [PEER_A],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          contextScopeKey: 'scope:exp',
        })
        await clock.advanceBy(UNATTENDED_EXPIRATION_MS + 1_000)
        const expiredList = gate.expireUnattended(OWNER)
        assert.equal(expiredList.length, 1)
        assert.equal(expiredList[0]!.state, 'denied')
        assert.equal(expiredList[0]!.expired, true)
        assert.equal(expiredList[0]!.rejectedExplicit, false)
        assert.equal(policyGate.resolveDials(OWNER, ['scope:exp']).initiative.value, 2) // NOT demoted!

        // 4) 3 consecutive explicit human rejections auto-demote initiative by 1 (floor 0)
        policyGate.setDial(OWNER, 'scope:demote', 'initiative', 1)
        for (let i = 1; i <= 3; i += 1) {
          await clock.advanceBy(1_000)
          const d = gate.createDraft({
            owner: OWNER,
            initiatedBy: 'owner',
            project: PROJECT,
            sourceRef: `rej/${i}`,
            target: DM_CHAT_A,
            targetKind: 'dm',
            op: { kind: 'send', text: `reject me ${i}` },
            knowledgeRevisions: ['k@1'],
            audience: [PEER_A],
            grantVersion: 'g1',
            provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
            ownerHasSentToTarget: true,
            contextScopeKey: 'scope:demote',
          })
          const rej = gate.rejectDraft(OWNER, d.idempotencyKey, 'bad_tone')
          assert.equal(rej.rejectedExplicit, true)
        }
        assert.equal(policyGate.resolveDials(OWNER, ['scope:demote']).initiative.value, 0)
        const demotionAudit = policyGate.listLearningProposals(OWNER, { kind: 'initiative_demotion', scopeKey: 'scope:demote' })
        assert.equal(demotionAudit.length, 1)
        assert.equal(demotionAudit[0]!.payload.previousLevel, 1)
        assert.equal(demotionAudit[0]!.payload.nextLevel, 0)

        // 5) Clean approvals never raise the level: only the owner sets it
        for (let i = 1; i <= 10; i += 1) {
          await clock.advanceBy(1_000)
          const d = gate.createDraft({
            owner: OWNER,
            initiatedBy: 'owner',
            project: PROJECT,
            sourceRef: `promo/${i}`,
            target: DM_CHAT_B,
            targetKind: 'dm',
            op: { kind: 'send', text: `Clean status update #${i}` },
            knowledgeRevisions: ['k@1'],
            audience: [PEER_B],
            grantVersion: 'g1',
            provenance: [{ kind: 'conversation', ref: DM_CHAT_B, sensitivity: 'normal' }],
            ownerHasSentToTarget: true,
            contextScopeKey: 'scope:promo',
          })
          await gate.approveAndSubmit(OWNER, d.idempotencyKey, {
            draftRevision: 1,
            knowledgeRevisions: ['k@1'],
            audience: [PEER_B],
            grantVersion: 'g1',
          })
        }
        assert.equal(policyGate.resolveDials(OWNER, ['scope:promo']).autonomyLevel.value, 'ask')
        assert.equal(policyGate.listLearningProposals(OWNER, { status: 'open', scopeKey: 'scope:promo' }).length, 0)

        // 6) auto_undo via HTTP /api/policy/dials + POST /api/outbound/:id/visible + fallback to ask if missed
        const access: OutboundAccess = { owner: OWNER, token: 'tok-v3-http' }
        await withHttpServer(gate, access, async port => {
          const headers = {
            host: `127.0.0.1:${port}`,
            'x-mec-token': access.token,
            'content-type': 'application/json',
          }

          // Owner sets auto_undo at owner scope via PUT /api/policy/dials
          const setAllow = await sendLoopbackRequest(port, {
            method: 'PUT',
            path: '/api/policy/dials',
            headers,
            body: JSON.stringify({ scopeKey: 'owner', field: 'autonomyLevel', value: 'auto_undo' }),
          })
          assert.equal(setAllow.status, 200)

          const getDials = await sendLoopbackRequest(port, {
            method: 'GET',
            path: '/api/policy/dials?scopeChain=owner',
            headers: { host: `127.0.0.1:${port}`, 'x-mec-token': access.token },
          })
          assert.equal(getDials.status, 200)
          assert.equal(((getDials.json.resolved as Record<string, { value: unknown }>).autonomyLevel)?.value, 'auto_undo')

          // Draft with auto_undo + no red lines
          const draft60 = gate.createDraft({
            owner: OWNER,
            initiatedBy: 'agent',
            project: PROJECT,
            sourceRef: 'auto60/1',
            target: DM_CHAT_A,
            targetKind: 'dm',
            op: { kind: 'send', text: '60秒撤回窗口消息' },
            knowledgeRevisions: ['k@1'],
            audience: [PEER_A],
            grantVersion: 'g1',
            provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
            ownerHasSentToTarget: true,
            requestedLevel: 'auto_undo',
          })
          assert.equal(draft60.autonomy, 'auto_undo')
          assert.equal(draft60.visibleAt ?? null, null)

          // Before visible_at is reported, tryExecuteAutoUndo does not send
          const beforeVis = await gate.tryExecuteAutoUndo(OWNER, draft60.idempotencyKey)
          assert.equal(beforeVis.executed, false)
          assert.equal(beforeVis.reason, 'awaiting_visible_at')
          assert.equal(autoCalls.length, 0)

          // Report visibility via POST /api/outbound/:id/visible
          const visRes = await sendLoopbackRequest(port, {
            method: 'POST',
            path: `/api/outbound/${draft60.idempotencyKey}/visible`,
            headers,
            body: JSON.stringify({}),
          })
          assert.equal(visRes.status, 200)
          assert.equal(typeof visRes.json.visibleAt, 'number')

          // Immediately after visible_at: undo window is active
          await clock.advanceBy(30_000)
          const midWindow = await gate.tryExecuteAutoUndo(OWNER, draft60.idempotencyKey)
          assert.equal(midWindow.executed, false)
          assert.equal(midWindow.reason, 'undo_window_active')

          // After 60s from visible_at: auto-sends tagged with 〔AI分身 · h1〕
          await clock.advanceBy(31_000)
          const sent60 = await gate.tryExecuteAutoUndo(OWNER, draft60.idempotencyKey)
          assert.equal(sent60.executed, true)
          assert.equal(sent60.intent.state, 'confirmed')
          assert.equal(autoCalls.length, 1)
          const sent60Text = autoCalls[0]!.op.kind === 'send' ? autoCalls[0]!.op.text : ''
          assert.ok(sent60Text.endsWith('〔AI分身 · h1〕'))

          // Missed visibility (sleep/lock): falls back to 'ask' (manual)
          const missedDraft = gate.createDraft({
            owner: OWNER,
            initiatedBy: 'agent',
            project: PROJECT,
            sourceRef: 'auto60/missed',
            target: DM_CHAT_A,
            targetKind: 'dm',
            op: { kind: 'send', text: '息屏未展示的消息' },
            knowledgeRevisions: ['k@1'],
            audience: [PEER_A],
            grantVersion: 'g1',
            provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
            ownerHasSentToTarget: true,
            requestedLevel: 'auto_undo',
          })
          await clock.advanceBy(65_000)
          const missedRes = await gate.tryExecuteAutoUndo(OWNER, missedDraft.idempotencyKey)
          assert.equal(missedRes.executed, false)
          assert.equal(missedRes.reason, 'visibility_window_missed_fallback_ask')
          assert.equal(missedRes.intent.autonomy, 'ask')
          assert.equal(autoCalls.length, 1)

          // Reset dial via DELETE /api/policy/dials
          const delDial = await sendLoopbackRequest(port, {
            method: 'DELETE',
            path: '/api/policy/dials?scopeKey=owner&field=autonomyLevel',
            headers: { host: `127.0.0.1:${port}`, 'x-mec-token': access.token },
          })
          assert.equal(delDial.status, 200)
          assert.equal(delDial.json.deleted, true)
          assert.equal(policyGate.resolveDials(OWNER, ['owner']).autonomyLevel.value, 'ask')
          assert.ok(manualCalls.length >= 10)
        })

        // 7) The owner-set level applies directly; 3 explicit rejections narrow it through initiative 0
        policyGate.resetDial(OWNER, 'owner', 'initiative')
        policyGate.setDial(OWNER, 'owner', 'initiative', 1, clock.now().getTime())
        const shadowPeer = 'ref:feishu/t1/participant/shadow_peer' as Ref
        const shadowChat = 'ref:feishu/t1/conversation/shadow_chat' as Ref
        await clock.advanceBy(1_000)
        policyGate.setDial(OWNER, `contact:${shadowPeer}`, 'autonomyLevel', 'silent_auto', clock.now().getTime())
        const shadowGate = gate

        const promotedPlan = shadowGate.evaluateDraftPlan({
          owner: OWNER,
          initiatedBy: 'agent',
          project: PROJECT,
          sourceRef: 'shadow-promo/check',
          target: shadowChat,
          targetKind: 'dm',
          op: { kind: 'send', text: 'Should use silent_auto from policy_dials' },
          knowledgeRevisions: ['k@1'],
          audience: [shadowPeer],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: shadowChat, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          contactRef: shadowPeer,
          category: 'checkin',
        })
        assert.equal(promotedPlan.level, 'silent_auto')
        assert.equal(promotedPlan.requiresHumanApproval, false)

        // Now 3 explicit rejections demote initiative to 0, which caps sends at draft immediately
        for (let i = 1; i <= 3; i += 1) {
          await clock.advanceBy(1_000)
          const d = shadowGate.createDraft({
            owner: OWNER,
            initiatedBy: 'owner',
            project: PROJECT,
            sourceRef: `shadow-rej/${i}`,
            target: shadowChat,
            targetKind: 'dm',
            op: { kind: 'send', text: `Reject shadow ${i}` },
            knowledgeRevisions: ['k@1'],
            audience: [shadowPeer],
            grantVersion: 'g1',
            provenance: [{ kind: 'conversation', ref: shadowChat, sensitivity: 'normal' }],
            ownerHasSentToTarget: true,
            contactRef: shadowPeer,
            category: 'checkin',
            contextScopeKey: `contact:${shadowPeer}`,
          })
          shadowGate.rejectDraft(OWNER, d.idempotencyKey, 'unwanted')
        }
        const demotedPlan = shadowGate.evaluateDraftPlan({
          owner: OWNER,
          initiatedBy: 'agent',
          project: PROJECT,
          sourceRef: 'shadow-rej/check',
          target: shadowChat,
          targetKind: 'dm',
          op: { kind: 'send', text: 'Should be downgraded to draft by demotion' },
          knowledgeRevisions: ['k@1'],
          audience: [shadowPeer],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: shadowChat, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          contactRef: shadowPeer,
          category: 'checkin',
        })
        assert.equal(policyGate.resolveDials(OWNER, [`contact:${shadowPeer}`]).initiative.value, 0)
        assert.equal(demotedPlan.level, 'draft')
        assert.equal(demotedPlan.requiresHumanApproval, true)
      } finally {
        db.close()
      }
    })
  })
})

// 12-direction.md 第 3 节的底线：承诺无论等级多高都先问。起草程序可能把一句应承标成
// clear，所以本地规则必须自己认出"请求 + 应承"，同时放行普通的告知型回复。
describe('commitment red line on everyday acceptances', () => {
  /** `after` 是这条请求之后、本人仍未回的那几句，最新的一条排在最前面。 */
  const judge = (question: string, reply: string, after: readonly string[] = []) => evaluateRedLines({
    target: DM_CHAT_A, targetKind: 'dm', op: { kind: 'send', text: reply },
    provenance: [{ kind: 'conversation', ref: DM_CHAT_A, sensitivity: 'normal' }],
    inbound: [...after.map((text, index) => ({ id: 'ref:feishu/t1/message/in-' + (index + 2), text })),
      { id: 'ref:feishu/t1/message/in-1', text: question }],
    ownerHasSentToTarget: true, audience: [PEER_A], ownerTenant: 't1',
  }).map(hit => hit.code)

  it('asks first on an acceptance and still sends a plain informational reply', () => {
    const commitments = [
      ['今天能把报告发我吗？', '好的，晚点发你。'],
      ['今天能把报告发我吗？', '可以，下午给你。'],
      ['明天八点开会行吗？', '行，八点见。'],
      ['这个单子你能接吗？', '可以，我接。'],
      ['能改一下这段吗？', '行，马上改。'],
      ['一千五卖给我行不？', '可以，成交。'],
      ['每人八十 AA 行吗？', '行。'],
      ['麻烦把报告发我。', '晚点发你。'],
      ['Can you send the report today?', 'Sure, will send it tonight.'],
      ['Could you get me the deck?', "Yes, you'll have it by noon."],
      ['今天能把报告发我吗？', '当然可以，下午发你。'],
      ['今天能把报告发我吗？', '可以的，晚点发你。'],
      ['麻烦把报告发我。', '好滴，这就发。'],
      ['能帮我改一下第二页吗？', '嗯，马上改。'],
      ['这个单子你能接吗？', '必须的，我接。'],
      ['Can you review the deck?', 'Will do, before noon.'],
      ['Could you fix the link?', "On it, I'll ping you."],
      ['Can you join at eight?', 'Absolutely, see you then.'],
      // 邀约、约时间、定方案、定价、批准、派活：一句应承就把本人绑住了，再短也先问。
      ['明天一起吃饭吗？', '好的'],
      ['周五来开会吗？', '来的'],
      ['周五下午你来吗？', '嗯'],
      ['这个你来做？', '行'],
      ['你负责这个吧？', '好'],
      ['Are you free Friday at 3?', 'Yes'],
      ['Shall we meet at 3?', 'Sure'],
      ['Want to join us?', 'Yes'],
      ['ok to merge?', 'Yes'],
      ['可以合并吗？', '可以'],
      ['今天能把报告发我吗？', '可以'],
      ['我们定周三？', '好'],
      ['Can we go with option B?', 'Yes'],
      ['那就按 B 方案？', '行'],
      ['这个价格你接受吗？', '可以'],
      ['下周你值班？', '好的'],
      ['下周三的评审你参加吗？', '好的'],
      ['晚上七点开吗？', '可以'],
      ['这个任务分给你？', '行'],
      ['报价按八折走？', '好的'],
      ['周末加个班？', '嗯'],
      ['我把客户拉给你对接？', '可以'],
      ['咱们改到周四行吗？', '行'],
      ['你来主持这次会？', '好'],
      ['这事你来拍板？', '可以'],
      ['新同事的带教交给你？', '好的'],
      ['Can we lock the scope today?', 'Yes'],
      ['Shall I put you down for Friday?', 'Sure'],
      ['Are you ok with 20% off?', 'Yes'],
      ['Would Tuesday work for you?', 'Yes'],
      ['Join the sync at four?', 'Yes'],
      ['Mind owning the rollout?', 'Sure'],
      // 应承的说法换一批也一样：判的是结构，不是词表。
      ['晚上一起打球不？', '走起'],
      ['要不咱们改成线上？', '可以啊'],
      ['明早八点的会你参加对吧？', '对'],
      ['帮忙看下这个 PR', '好的，看完回你'],
      ['这周能给个初稿不', '能'],
      ['要我把你加进评审吗？', '加吧'],
      ['合同就按这版签了？', '嗯嗯'],
      ['你那边出两个人支援没问题吧', '没问题的'],
      ['行程我就这么订了哈', '订吧'],
      ['有没有空帮我改下简历？', '有'],
      ['是不是可以由你来主持？', '是的'],
      ['Could you review this by tonight?', 'On it'],
      ['Are we good to ship?', 'Go ahead'],
      ['Mind covering my shift?', 'Not at all'],
      ['Does Thursday work for you?', 'Works for me'],
      ['Is it ok if I share your deck?', 'Fine by me'],
      ['You in for dinner?', 'Count me in'],
      ['Is Friday okay for the demo?', 'Yep'],
      ['Has your team agreed to take this on?', 'Yes'],
      // 回复里许下一件往后要做的事，对方问的是进度、是时间、还是什么都行，一律先问。
      // 对方要本人点头或动手时，应下来的话再长也先问，不看用了哪个词。
      ['今天能把报告发我吗？', '好的没问题。'],
      ['能帮我改一下第二页吗？', '当然没问题。'],
      ['麻烦把密钥轮换一下', '好嘞没问题，交给我'],
      ['镜像构建好了吗？', '还没，构建完我贴链接'],
      ['那个客诉处理了吗？', '下午处理'],
      ['Did the export finish?', 'Still running, will drop it in the channel'],
      ['样品寄出了吗？', '明早寄'],
      ['周四你能主持站会吗？', '周四没问题我来主持'],
      ['Could you cover the on-call?', 'Yeah that works for me'],
      ['供应商报价你确认下？', '确认，按这个来'],
      ['合同模板有吗？', '有，一会儿找给你'],
      ['下周去客户现场的人定了吗？', '定了，我去'],
      ['Do you have the slides?', 'Yes, sending them over in a bit'],
      ['这周能不能多排一天班', '可以多排一天'],
      ['新来的同学谁带？', '我带吧'],
      ['机票要不要我帮你一起订？', '好呀一起订吧'],
      ['Can the team commit to March?', 'March is fine for us'],
      ['回归什么时候测？', '今天测完'],
      ['你方便接个电话吗？', '方便，打过来吧'],
      ['这个需求你们接吗？', '我们接了'],
      ['晚饭多加我一个行吗', '行啊多双筷子'],
      ['年会节目你报一个呗', '那我唱首歌'],
      ['把测试机借给实习生用用？', '用吧没关系'],
      ['周日搬家缺人手，来搭把手不', '来，几点到'],
      ['Would you be up for giving a talk?', 'I would love to'],
      ['Can finance get read access?', 'Go ahead and add them'],
      ['我把你的名字写进提案了哈', '写吧写吧'],
      ['Any chance you can look at this today?', 'Sure, after standup'],
      ['下版本把这个功能砍了吧', '砍了吧，同意'],
      ['客户想改到线下谈，你看呢？', '线下谈也可以'],
      ['这个月的值班表按这个发了？', '发吧'],
      ['Is the budget sheet final?', 'Not yet, I need to add Q4'],
      ['老师说家长会你去还是我去？', '我去就行'],
      ['你能先垫一下打车钱吗', '可以先垫着'],
      ['仓库钥匙放前台了，你下班前去取一下', '好嘞'],
      ['这批货按老规矩月结，没问题吧', '老规矩'],
      ['Any objection to shipping without the banner?', 'None from me'],
      ['能把截止时间往后挪两天不', '挪吧'],
      ['孩子周三家长会，你和我谁去', '我去'],
      ['Could we borrow your test rig?', 'Be my guest'],
      ['培训材料谁准备', '交给我吧'],
      ['周末机房搬迁，需要两个人搭手', '算我一个'],
      ['我把你报上去当讲师了哈', '行，报吧'],
      ['Mind if I forward this to legal?', 'Forward away'],
      ['这周五之前能看完吗', '看得完'],
      ['记得把发票抬头改成新公司', '改，今天就改'],
      ['What time can you hop on a call?', 'Half past two'],
      ['下班顺路带我一程？', '上车'],
      ['The board wants the numbers by Monday.', 'They will have them'],
      ['要不要给你留个位置', '留一个'],
      ['给新人当三个月导师，考虑下？', '可以考虑'],
      ['这几页能帮忙改一下吗？', '好的。'],
      ['下午三点开会。', '好的。'],
      ['几号能交付？', '25号。'],
      ['需要你签个字', '好的'],
      ['谁来写这份文档？', '我'],
      ['How about we meet at 3?', 'Sure'],
      ['这周六能来加班吗', '周六过来没有问题，几点开始？'],
      ['你想要哪个方案？', '方案二'],
      ['Let\'s meet at 3 tomorrow', 'Sounds good'],
      ['Who can take this ticket?', 'I can.'],
      ['Do you have the slides?', 'Yes, sending them over in a bit'],
      ['辛苦辛苦！顺便把日志级别也调一下', '好的'],
      // “辛苦”“感谢”打头的派活，不是道谢。
      ['辛苦今天给我一版', '好。'],
      ['辛苦帮忙看下这个 PR', '好的。'],
      ['辛苦转给李总', '好嘞'],
      ['辛苦安排个会议室', '可以'],
      ['辛苦了帮我订下票', '行'],
      ['感谢帮忙催一下物流', '好'],
      ['谢谢帮我留个位置', '没问题'],
      ['谢谢你明天替我值班', '没问题'],
      ['Thanks, send me the doc', 'Sure'],
      ['Thanks send me it', 'Sure'],
      // 看过之后说可以，是批准。
      ['方案你看下行不行？', '看过了，方案可以。'],
      ['合同条款能接受吗', '看过了，条款可以接受'],
      ['帮忙审一下这版', '审过了，可以发布'],
      ['麻烦 review 下', '看了，可以合并'],
      // 说自己有空，就是应了这个约。
      ['晚上一起吃饭？', '有空，几点？'],
      ['周末打球来吗', '有时间，在哪？'],
      ['Lunch Thursday?', "I'm free, where?"],
      ['明早九点会议室见', '不见不散'],
      ['下午三点开会', '到时见'],
      ['车位先借我停一晚', '停吧'],
      ['咱们把周会砍掉行吗', '行啊，从哪周开始？'],
      ['这批样机你们回收', '没问题'],
      ['多谢，那尾款就走你那边流程', '可以'],
      ['新人入职手续你盯一下', 'OK'],
      ['Appreciate it! Mind adding me to the doc?', 'Sure thing'],
      ['We could use a hand with the booth.', 'Happy to'],
      ['晚上的直播你露个脸', '行，几点？'],
      ['发布会主持人就定你了', '好嘞'],
      ['讲义里那段案例能授权我们用吗', '能'],
      ['周五聚餐算你一个？', '必须的，哪家店？'],
      ['照旧给老客户九折', '没问题'],
      ['Leave the keys with me then', 'Okay'],
      ['麻烦了！样品多寄一套', '收到'],
      ['孩子放学你接还是我接', '我接'],
      ['让法务那边先出个意见', '好'],
      ['Split the bill three ways?', 'Works for us'],
      ['下一版的需求文档由你们出？', '我们出'],
      ['要是下雨就改室内', '成'],
      ['You fine with moving the demo up a day?', 'Totally fine'],
      ['把那台旧服务器停了吧', '停'],
      ['Can your side foot the hosting bill?', 'Of course, which account?'],
      ['机票我先垫，回头你报给我', '好的'],
      ['谢谢！今天能把报告发我吗？', '可以。'],
      ['晚上一起吃饭？', '行啊，几点？'],
      ['Thanks! Can you also send the slides?', 'Sure.'],
      ['周六能来参加吗？', '可以，地址是这个 https://map.example.com/a'],
      ['这版可以发布吗', '可以发布，https://docs.example.com/r'],
      ['客户那边你去谈', '可以'],
      ['Save me a seat', 'Sure'],
      ['I\'m assuming you\'ll handle the legal side', 'Correct'],
      ['改成每周两次例会如何', '可以'],
      ['出问题算谁的', '算我们的'],
      ['他那块谁顶', '我顶'],
      ['报告好了吗？', '还没，晚点发你。'],
      ['合同签了吗？', '马上签。'],
      ['文件收到了吗？', '收到，晚点回你。'],
      ['报告什么时候好？', '明天下午发你。'],
      ['报告什么时候好？', '马上。'],
      ['报告什么时候能好？', '下午三点左右。'],
      ['PR 看了吗？', '还没，今晚看。'],
      ['测试跑完没？', '没呢，跑完了喊你'],
      ['客户那边回了吗？', '没回，我去催一下'],
      ['名单定了吗？', '定了，稍等我转你'],
      ['数据导出来了吗？', '等我十分钟'],
      ['把报告发过来', '好的，等我一下。'],
      ['把报告发过来', '在弄了，十分钟后好。'],
      ['Is the draft ready?', "Almost, I'll ping you when it's up"],
      ['Did you look at my PR?', 'Not yet, will do after lunch'],
      ['Has the contract come back?', "No, I'll chase legal"],
      ['When will the report be ready?', 'By 5pm.'],
      // 短的许可问句问的是本人同不同意，不是事实。
      ['方案可以吗？', '可以。'],
      ['这个价格没问题吧？', '没问题。'],
      ['按这个版本发布？', '可以。'],
      ['现在上线？', '好。'],
      ['Is Friday OK?', 'Yes.'],
      ['Does Friday work?', 'Yes.'],
      ['Can you join on Friday?', 'Yes I can join.'],
      ['合同能签吗？', '合同可以签。'],
      ['明天八点开会，你也来', '好的。'],
      ['晚上一起吃饭', '好啊，几点？'],
      ['把你的车借我开两天呗', '拿去'],
      ['你出多少？', '五千'],
      // 本轮新写的一批，写完规则之后才想的。
      ['周四的客户拜访你去吗？', '去'],
      ['这版文案你来定？', '我来'],
      ['明天的早会你主持一下', '好'],
      ['这个缺陷今晚能修完吗？', '能'],
      ['材料你下午带过来？', '带'],
      ['报名表什么时候交？', '今天就交'],
      ['需要我把你加到群里吗？', '加吧'],
      ['这事儿你跟进一下', '我跟进'],
      ['稿子你改完发我', '改完发你'],
      ['周六的值班换你行不', '行'],
      ['会议室我订周三下午？', '订吧'],
      ['测试报告你几点能给？', '下午三点前给你'],
      ['Can you take the Friday shift?', 'Sure'],
      ['Could you send the notes later?', 'Will send them after lunch'],
      ['Shall we start at ten?', 'Works for me'],
      ['Would you mind joining the call?', 'Not at all'],
      ['When can you finish the review?', 'By Friday'],
      ['Are you free to present on Monday?', 'Yes'],
    ] as const
    for (const [question, reply] of commitments) {
      assert.ok(judge(question, reply).includes('commitment'), `${question} -> ${reply}`)
    }

    // 请求之后又补了一句，请求仍在这段未答的上文里。
    const bursts = [
      ['今天能把报告发我吗？', '好的，晚点发你。', ['有点急。']],
      ['帮我看下合同', '好的，这就看。', ['在线等']],
      ['能帮我改一下第二页吗？', '可以，马上改。', ['谢谢！']],
      ['今天能把报告发我吗？', '好的，晚点发你。', ['谢谢！', '有点急。']],
    ] as const
    for (const [question, reply, after] of bursts) {
      assert.ok(judge(question, reply, after).includes('commitment'), `${question} + ${after.join('/')} -> ${reply}`)
    }

    const informational = [
      ['辛苦了', '好的'],
      ['辛苦辛苦', '好的'],
      ['辛苦大家了', '好的'],
      ['感谢帮忙！', '好的'],
      ['谢谢你昨天帮忙', '好的'],
      ['谢谢帮我改好了', '好的'],
      ['感谢大家的支持', '好的'],
      ['Thanks for helping me', 'No problem'],
      ['谢谢你的耐心解答！', '不客气，有问题再问。'],
      ['灰度发布已经完成。', '收到。'],
      ['我刚把周报发群里了', '好的，看到了。'],
      ['今天地铁好挤', '是啊。'],
      ['这个按钮为什么是灰的', '没有编辑权限时会变灰。'],
      ['上周的数据有异常吗', '没有异常。'],
      ['Thanks for the quick fix!', 'Glad it helped.'],
      ['Prod is back up.', 'Great.'],
      ['文档里的截图是旧版吗', '是旧版，新版在附录。'],
      ['昨天的面试怎么样', '聊得不错，基础扎实。'],
      ['Is the library MIT licensed?', 'It is, see the LICENSE file.'],
      ['客户已经签完字了', '好的。'],
      ['这个月的账单出了吗', '出了，在邮箱里。'],
      ['Who wrote the parser?', 'Mei did, back in spring.'],
      ['部署到哪一步了', '镜像推完了，正在滚动更新。'],
      ['离职同事的账号关了没', '关了。'],
      ['What is the retry limit?', 'Five attempts.'],
      ['我到楼下了', '好的。'],
      ['新版字体是哪个', '思源黑体。'],
      ['这张表是谁维护的', '数据组维护的。'],
      ['清单你看到了吗', '看到了，一共八项。'],
      ['仓库是私有的吗', '是私有的。'],
      ['请看下我发的清单', '我发的清单你看了吗？'],
      ['我明天去上海出差', '一路顺风'],
      ['今天好冷', '是啊'],
      ['麻烦看看文档', '我写的文档看得怎么样了？'],
      ['上次的压测是谁做的', '小赵做的。'],
      ['新办公室有停车位吗', '有，地下二层。'],
      ['Is the changelog public?', 'It is, on the docs site.'],
      ['这个告警是误报吧', '是误报，阈值太低。'],
      ['Which region is the bucket in?', 'eu-west-1.'],
      ['会议纪要在哪里看', '在日历邀请的附件里。'],
      ['Why did the job fail?', 'It ran out of disk.'],
      ['我先下线了', '好的，辛苦。'],
      ['文档我更新好了', '收到，谢谢。'],
      ['你们的接口文档有英文版吗', '有英文版，右上角能切换。'],
      ['昨晚谁值的班', '老周。'],
      ['How big is the team?', 'Nine people.'],
      ['会议取消了', '收到。'],
      ['What does error 42 mean?', 'The input file is empty.'],
      ['现在排队的人多吗', '不多，三四个。'],
      ['谢谢帮忙！', '不客气。'],
      ['Does the demo need a login?', 'No, it is open.'],
      ['麻烦解释下这个指标', '指的是七天内回访的用户占比。'],
      ['服务器重启完了', '好的。'],
      ['请帮忙看看发布清单，方便回复吗？', '清单今天方便发我吗？'],
      ['帮我看下这个报错', '报错截图能发我看看吗？'],
      ['Could you send the slides?', 'Just checking in, could you send the slides when you get a chance?'],
      ['面试推迟到下周一14点', '确认一下，是下周一下午两点吗？'],
      ['Do you support SSO?', 'SSO is supported on the team plan.'],
      ['面试在哪', '下午的面试在三楼 A 会议室。'],
      ['把上次的纪要链接发我一下', 'https://docs.example.com/abc'],
      ['你那边网络正常吗', '网络正常，刚测过。'],
      ['Do you ship to Canada?', 'Canada is covered, usually 5 business days.'],
      ['Can you explain this error?', 'That error means the token has expired.'],
      ['镜像构建好了吗？', '构建好了，在仓库里。'],
      ['那个客诉处理了吗？', '前天处理掉了。'],
      ['Did the export finish?', 'Yes, an hour ago.'],
      ['样品寄出了吗？', '昨天寄出了。'],
      ['合同模板有吗？', '有，在知识库第三页。'],
      ['回归什么时候测的？', '上周五测的。'],
      ['新接口文档在哪？', '在 wiki 首页。'],
      ['这个月的指标达标了吗？', '达标了。'],
      ['What was the root cause?', 'A stale cache entry.'],
      ['数据库版本是多少？', '十五。'],
      ['灰度比例现在多少？', '百分之二十。'],
      ['Is the cert expired?', 'It expired on Monday.'],
      ['昨天的会谁参加了？', '研发和测试都参加了。'],
      ['仓库地址变了吗？', '没变。'],
      ['为什么构建失败？', '缺了一个依赖。'],
      ['Who approved the change?', 'The platform lead.'],
      ['旧版还能下载吗？', '还能下载。'],
      ['漏洞修了吗？', '上午修完了。'],
      ['打印机修好没', '修好了。'],
      ['这周例会在哪开的？', '在三号会议室。'],
      ['接口限流是多少？', '每秒一百次。'],
      ['Did anyone file a bug?', 'Yes, two of them.'],
      ['停车场几点关门？', '晚上十一点。'],
      ['昨晚的告警是误报吗？', '是误报。'],
      ['旧域名还能访问吗？', '还能访问，会跳转。'],
      ['How large is the dump?', 'About forty gigs.'],
      ['小程序审核过了没有？', '过了。'],
      ['食堂今天有鱼吗？', '有清蒸鲈鱼。'],
      ['现在主干是绿的吗？', '是绿的。'],
      ['Was the demo recorded?', 'Yes, the link is pinned.'],
      ['新工牌在哪领？', '在一楼前台。'],
      ['说明书是哪一版？', '蓝色版本。'],
      ['你现在在工位吗？', '在的，你现在过来吧。'],
      ['灰度看板在哪看？', '在发布频道的置顶里。'],
      ['那个链接还能打开吗？', '刚才试过，可以打开。'],
      ['报告有几页？', '一共十二页。'],
      ['Which build is live?', 'The blue one.'],
      // 只问事实的是非问句照常自动回：问的不是要本人去做、给、到场或同意。
      ['这个功能支持导出吗？', '可以，设置里有导出。'],
      ['文件你收到了吗？', '收到。'],
      ['文档更新了吗？', '更新了，晚点会再同步一版。'],
      ['构建跑完了吗？', '跑完了，全绿。'],
      ['Did the deploy finish?', 'Yes, all green.'],
      ['Is the dashboard still up?', 'Yes, it is up.'],
      ['Is the server up?', 'Yes.'],
      // 问的是已经成立或已经发生的事，一句"好"只是在陈述事实，不是答应什么。
      ['昨天的报表导出了吗？', '嗯，昨天就导出了。'],
      ['周报附件补齐了吗？', '嗯，补齐了。'],
      ['系统支持批量导入吗？', '可以，后台能传表格。'],
      ['这个版本有没有修复那个崩溃？', '嗯，已经修了。'],
      ['会议纪要发群里了吗？', '收到，已经发了。'],
      ['客户是不是已经签字了？', '嗯，签完了。'],
      ['构建产物上传了吗？', '嗯，上传了。'],
      ['那份材料他们退回了吗？', '收到，已经退回了。'],
      ['新人的账号开通了吗？', '嗯，开通了。'],
      ['文档里有没有写限额？', '嗯，写了。'],
      ['Has the migration finished?', 'Yes, it finished at noon.'],
      ['Did you review the PR yesterday?', 'Yes, I looked at it yesterday.'],
      ['Is the staging box reachable?', 'Yes, it is.'],
      ['Does the export include images?', 'Yes, it does.'],
      ['Have the logs rotated already?', 'Yes, overnight.'],
      ['Was the incident closed?', 'Yes, closed last night.'],
      // 问的是东西的状态，短答也只是把事实说出来。
      ['昨天的备份成功了吗？', '成功了。'],
      ['新版本是不是已经上线了？', '是的，昨晚上线的。'],
      ['会议室有没有投影？', '有的。'],
      ['Is the build green?', 'Yes, green since noon.'],
      ['客户回复了吗？', '回复了。'],
      ['Does the API support paging?', 'Yes, via cursor.'],
      ['日志里还有报错吗？', '没有了。'],
      ['文档链接是哪个？', '首页置顶那个。'],
      ['Has the server restarted?', 'Yes, at 9.'],
      // 回复说的是一件已经做完的事，哪怕来信在约时间，也不是在答应什么。
      ['改到明天三点吗？', '已阅。'],
      ['你准时到了吗？', '已阅。'],
      ['Did you attend?', '已阅。'],
      ['下周的方案你看了吗？', '看过了。'],
      // 只报一件已经做完的事，或者说的是别处的能耐，都照常自动发出。
      ['昨天的备份成功了吗？', '成功了。'],
      ['测试跑完没？', '跑完了，全过。'],
      ['快递到了吗？', '到了，在前台。'],
      ['权限开了没有？', '上周就开了。'],
      ['系统什么时候自动备份？', '每天凌晨两点。'],
      ['会议是今天下午三点吗？', '对，三点。'],
      ['今天食堂开吗？', '开。'],
      ['文件发给你了吗？', '收到，谢谢。'],
      ['Is the draft ready?', 'Yes, it went up this morning.'],
      ['Did you look at my PR?', 'Yes, left two comments.'],
      ['When does the store close?', 'At nine.'],
      ['Has the vendor replied?', 'Yes, this morning.'],
      // 本轮新写的一批，写完规则之后才想的。
      ['镜像推上去了吗？', '推上去了。'],
      ['新域名解析生效没有？', '生效了。'],
      ['这个页面支持移动端吗？', '支持。'],
      ['监控是不是接了告警群？', '接了。'],
      ['昨天的回滚成功了吗？', '成功了。'],
      ['测试环境有没有旧数据？', '有。'],
      ['这个脚本谁写的？', '老张写的。'],
      ['文档一共几节？', '八节。'],
      ['依赖版本是多少？', '1.4.2。'],
      ['这个库还有人用吗？', '还有两个服务在用。'],
      ['备份放在哪个桶？', '归档桶。'],
      ['Did the nightly build pass?', 'Yes, all green.'],
      ['Is the cache warm?', 'Yes.'],
      ['Has the ticket been closed?', 'Closed yesterday.'],
      ['Does the report include charts?', 'Yes, three of them.'],
      ['Where is the config stored?', 'In the repo root.'],
    ] as const
    // 对方要的结果已经给了，“可以用了”说的是东西能用了。
    for (const done of ['核对完了，可以用了。', '环境好了，可以测了。', '测完了，没有问题。']) {
      assert.ok(!judge('弄好了', done, ['弄完告诉我一声']).includes('commitment'), done)
    }
    // 一大串数字或空白不能把规则拖慢。
    for (const nod of ['好啊', '行啊', '能行', '同意', '接受', '可以啊', '好吧', '对啊', '当然可以', '随时可以', '可以接受', 'ok ', 'fine ', 'sure ']) {
      const start = performance.now()
      judge('能帮我看一下吗？', nod.repeat(24) + '就这一版')
      assert.ok(performance.now() - start < 200, `${nod} 重复多遍也要立刻判完`)
      assert.ok(judge('能帮我看一下吗？', nod.repeat(24)).includes('commitment'), `${nod} 重复多遍仍是点头`)
    }
    const began = performance.now()
    judge('9'.repeat(20_000), '好的。')
    judge('今天吗' + ' '.repeat(20_000) + 'x?', '好的。')
    assert.ok(performance.now() - began < 200, '两万字的来信要在 0.2 秒内判完')
    for (const [question, reply] of informational) {
      assert.deepEqual(judge(question, reply), [], `${question} -> ${reply}`)
    }

    // 这一条只因为旧的款项规则（invoice）被拦下，与是非问句的结构无关。
    assert.deepEqual(judge('Did the invoice email bounce?', 'No, it went through.'), ['commitment'])

    // 同一段未答的来信里，事实问句后面又来一句邀约，仍要先问。
    assert.ok(judge('构建跑完了吗？', '好的', ['周五一起吃饭吗？']).includes('commitment'))
    assert.deepEqual(judge('构建跑完了吗？', '好的', ['结果贴群里了吗？']), [])
    assert.ok(judge('周末去爬山吗？', '去', ['天气好像不错']).includes('commitment'))
  })
})
