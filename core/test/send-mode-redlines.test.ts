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
  AUTO_SILENT_PROMOTION_THRESHOLD,
  AUTO_SILENT_WINDOW_MS,
  DEFAULT_RISK_AUTO_MIN_JITTER_MS,
  SendModeStore,
  assertSendModeAllowed,
  resolveSendPolicy,
} from '../outbound/send-mode.ts'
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
      breaker: new AutoSendBreaker(store.outbound.rawDb, { autoSendEnabled: true }), sendModes: store.sendModes,
    })
    const draft = gate.createDraft(input)
    const approval = { ...draft, acknowledgedRedLines: true }
    await assert.rejects(gate.approveAndSubmit(OWNER, draft.idempotencyKey, approval), /large_audience/u)

    for (let i = 0; i < 10; i++) gate.recordPromotionEvent(OWNER, { contactRef: PEER_A, category: 'checkin', modified: false })
    gate.setSendModePolicy(OWNER, { contactRef: PEER_A, category: 'checkin', initiative: 'proactive', sendMode: 'auto-silent' })
    const silent = await gate.executeAutoSend({ ...input, sourceRef: 'silent', contactRef: PEER_A, category: 'checkin' })
    assert.equal(silent.executed, false)
    assert.match(silent.transportPlan.downgradedReason ?? '', /large_audience/u)

    policyGate.setDial(OWNER, 'owner', 'allowAuto60s', true)
    const timed = gate.createDraft({ ...input, sourceRef: 'timed', requestedSendMode: 'auto-60s' })
    gate.markVisible(OWNER, timed.idempotencyKey)
    await clock.advanceBy(61_000)
    const elapsed = await gate.tryExecuteAuto60s(OWNER, timed.idempotencyKey)
    assert.equal(elapsed.executed, false)
    assert.match(elapsed.reason ?? '', /large_audience/u)
    assert.equal(elapsed.intent.sendMode, 'default')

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
  it('enforces Initiative x SendMode, auto-60s global ban, >=10/14d promotion, and child-session auto-* blocking', async () => {
    await withTempDir(dir => {
      const db = openStandaloneV2Db(join(dir, 'standalone.sqlite'))
      try {
        const sendModes = new SendModeStore(db)
        const now = 1_750_000_000_000

        // Global default is 'proactive' / 'default'.
        const initial = sendModes.getPolicy(OWNER, PEER_A, 'checkin', now)
        assert.equal(initial.initiative, 'proactive')
        assert.equal(initial.sendMode, 'default')
        assert.equal(initial.autoSilentEligible, false)

        // auto-60s is globally disallowed.
        assert.throws(
          () => assertSendModeAllowed('auto-60s'),
          err => err instanceof OutboundError && err.status === 400 && err.code === 'invalid_state',
        )
        assert.throws(
          () => sendModes.setPolicy({ owner: OWNER, contactRef: PEER_A, category: 'checkin', sendMode: 'auto-60s', at: now }),
          err => err instanceof OutboundError && err.status === 400 && err.code === 'invalid_state',
        )

        // Cannot enable auto-silent with < 10 unmodified drafts in 14d (stale >14d and modified drafts do not count).
        sendModes.recordPromotionEvent({
          owner: OWNER,
          contactRef: PEER_A,
          category: 'checkin',
          modified: false,
          at: now - AUTO_SILENT_WINDOW_MS - 1_000,
        })
        for (let i = 0; i < 2; i += 1) {
          sendModes.recordPromotionEvent({
            owner: OWNER,
            contactRef: PEER_A,
            category: 'checkin',
            modified: true,
            at: now - 10_000 + i,
          })
        }
        for (let i = 0; i < AUTO_SILENT_PROMOTION_THRESHOLD - 1; i += 1) {
          sendModes.recordPromotionEvent({
            owner: OWNER,
            contactRef: PEER_A,
            category: 'checkin',
            modified: false,
            at: now - 5_000 + i,
          })
        }
        assert.equal(sendModes.countUnmodified14d(OWNER, PEER_A, 'checkin', now), 9)
        assert.throws(
          () => sendModes.setPolicy({ owner: OWNER, contactRef: PEER_A, category: 'checkin', initiative: 'proactive', sendMode: 'auto-silent', at: now }),
          err => err instanceof OutboundError && err.status === 409 && err.code === 'conflict',
        )

        // 10th unmodified draft in trailing 14d unlocks auto-silent ONLY for (PEER_A, checkin).
        const tenth = sendModes.recordPromotionEvent({
          owner: OWNER,
          contactRef: PEER_A,
          category: 'checkin',
          modified: false,
          at: now,
        })
        assert.equal(tenth.unmodified14dCount, 10)
        assert.equal(tenth.autoSilentEligible, true)

        const promoted = sendModes.setPolicy({
          owner: OWNER,
          contactRef: PEER_A,
          category: 'checkin',
          initiative: 'proactive',
          sendMode: 'auto-silent',
          at: now,
        })
        assert.equal(promoted.sendMode, 'auto-silent')
        assert.equal(promoted.autoSilentEligible, true)

        // Unrelated category/contact remains ineligible and at 'default'.
        assert.equal(sendModes.getPolicy(OWNER, PEER_A, 'approval', now).autoSilentEligible, false)
        assert.equal(sendModes.getPolicy(OWNER, PEER_B, 'checkin', now).sendMode, 'default')

        // strict initiative cannot combine with auto-silent.
        assert.throws(
          () => sendModes.setPolicy({ owner: OWNER, contactRef: PEER_A, category: 'checkin', initiative: 'strict', sendMode: 'auto-silent', at: now }),
          err => err instanceof OutboundError && err.status === 409,
        )

        // Child session MUST NEVER inherit auto-*, capped at 'default'.
        const childPlan = resolveSendPolicy({
          policy: promoted,
          isChildSession: true,
          idempotencyKey: 'k-child',
          chatId: DM_CHAT_A,
          text: 'ping',
        })
        assert.equal(childPlan.effectiveSendMode, 'default')
        assert.equal(childPlan.requiresHumanApproval, true)
        assert.equal(childPlan.downgradedReason, 'child_session_auto_blocked')

        // Untrusted memory trust tag downgrades auto-silent to default.
        const untrustedPlan = resolveSendPolicy({
          policy: promoted,
          memoryTrustTags: ['owner_verified', 'agent_dreamed'],
          idempotencyKey: 'k-untrusted',
          chatId: DM_CHAT_A,
          text: 'ping',
        })
        assert.equal(untrustedPlan.effectiveSendMode, 'default')
        assert.equal(untrustedPlan.requiresHumanApproval, true)
        assert.equal(untrustedPlan.downgradedReason, 'unverified_memory_trust')
      } finally {
        db.close()
      }
    })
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
          sendModes: store.sendModes,
          echoRegistry: store.echoRegistry,
          sleep: async ms => {
            sleepCalls.push(ms)
            timeline.push(`sleep:${ms}`)
          },
        })

        // Promote (PEER_A, checkin) to auto-silent.
        for (let i = 0; i < 10; i += 1) {
          gate.recordPromotionEvent(OWNER, {
            contactRef: PEER_A,
            category: 'checkin',
            modified: false,
          })
        }
        gate.setSendModePolicy(OWNER, {
          contactRef: PEER_A,
          category: 'checkin',
          initiative: 'proactive',
          sendMode: 'auto-silent',
        })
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
        assert.equal(childBlocked.transportPlan.effectiveSendMode, 'default')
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
        assert.equal(redLineBlocked.transportPlan.effectiveSendMode, 'default')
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

        // Promote (PEER_B, checkin) and auto-send on DM_CHAT_B cleanly.
        for (let i = 0; i < 10; i += 1) {
          gate.recordPromotionEvent(OWNER, { contactRef: PEER_B, category: 'checkin', modified: false })
        }
        gate.setSendModePolicy(OWNER, {
          contactRef: PEER_B,
          category: 'checkin',
          initiative: 'proactive',
          sendMode: 'auto-silent',
        })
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

  it('tracks 4-line reply_prefix_hash and TTL in outbound_echo_registry and exposes send-mode/settings HTTP routes', async () => {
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
          sendModes: store.sendModes,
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

        // Loopback HTTP checks for /api/send-modes, /api/outbound/settings, /api/outbound/breaker, /api/drafts.
        const access: OutboundAccess = { owner: OWNER, token: 'tok-v2' }
        await withHttpServer(gate, access, async port => {
          const headers = {
            host: `127.0.0.1:${port}`,
            'x-mec-token': access.token,
            'content-type': 'application/json',
          }

          const badMode = await sendLoopbackRequest(port, {
            method: 'POST',
            path: '/api/send-modes',
            headers,
            body: JSON.stringify({ contactRef: PEER_A, category: 'checkin', sendMode: 'auto-60s' }),
          })
          assert.equal(badMode.status, 400)

          const unpromoted = await sendLoopbackRequest(port, {
            method: 'POST',
            path: '/api/send-modes',
            headers,
            body: JSON.stringify({ contactRef: PEER_A, category: 'checkin', sendMode: 'auto-silent' }),
          })
          assert.equal(unpromoted.status, 409)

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
          assert.equal(draftRes.json.sendMode, 'default')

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

        for (let i = 0; i < 10; i += 1) {
          gate.recordPromotionEvent(OWNER, { contactRef: PEER_A, category: 'checkin', modified: false })
        }
        gate.setSendModePolicy(OWNER, {
          contactRef: PEER_A,
          category: 'checkin',
          initiative: 'proactive',
          sendMode: 'auto-silent',
        })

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
        for (let i = 0; i < 10; i += 1) {
          gate.recordPromotionEvent(OWNER, { contactRef: PEER_B, category: 'checkin', modified: false })
        }
        gate.setSendModePolicy(OWNER, {
          contactRef: PEER_B,
          category: 'checkin',
          initiative: 'proactive',
          sendMode: 'auto-silent',
        })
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
        for (let i = 0; i < 10; i += 1) {
          obsGate.recordPromotionEvent(OWNER, { contactRef: PEER_A, category: 'checkin', modified: false })
        }
        obsGate.setSendModePolicy(OWNER, {
          contactRef: PEER_A,
          category: 'checkin',
          initiative: 'proactive',
          sendMode: 'auto-silent',
        })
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
        policy: { initiative: 'proactive', sendMode: 'auto-silent', autoSilentEligible: true },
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
          sendModes: store.sendModes,
          echoRegistry: store.echoRegistry,
          sleep: async ms => { sleepCalls.push(ms) },
        })

        for (let i = 0; i < 10; i += 1) {
          gate.recordPromotionEvent(OWNER, { contactRef: PEER_A, category: 'checkin', modified: false })
        }
        gate.setSendModePolicy(OWNER, {
          contactRef: PEER_A,
          category: 'checkin',
          initiative: 'proactive',
          sendMode: 'auto-silent',
        })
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

  it('M1-B: UnifiedPolicyGate sparse inheritance, Tool Gate precedence, 30m expiration, promotion proposals, 3-rejection demotion, and auto-60s visible_at + HTTP endpoints', async () => {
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
        assert.equal(cold.sendMode.value, 'default')
        assert.equal(cold.sendMode.source, 'factory')
        assert.equal(cold.initiative.value, 3)
        assert.equal(cold.initiative.source, 'factory')
        assert.equal(cold.allowAuto60s.value, false)
        assert.equal(cold.allowAuto60s.source, 'factory')

        policyGate.setDial(OWNER, 'owner', 'initiative', 2)
        policyGate.setDial(OWNER, 'contact:peer1', 'sendMode', 'strict')
        const sparse = policyGate.resolveDials(OWNER, ['session:s1', 'contact:peer1', 'channel:larkx_manual'])
        assert.equal(sparse.sendMode.value, 'strict')
        assert.equal(sparse.sendMode.source, 'contact:peer1')
        assert.equal(sparse.initiative.value, 2)
        assert.equal(sparse.initiative.source, 'owner')
        assert.equal(sparse.allowAuto60s.value, false)
        assert.equal(sparse.allowAuto60s.source, 'factory')

        assert.equal(policyGate.resetDial(OWNER, 'contact:peer1', 'sendMode'), true)
        assert.equal(policyGate.resolveDials(OWNER, ['contact:peer1']).sendMode.source, 'factory')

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

        // taint narrowing forces auto-silent -> default and requires approval
        policyGate.setDial(OWNER, 'owner', 'sendMode', 'auto-silent')
        const tainted = policyGate.evaluateToolCall({
          owner: OWNER,
          tool: 'safe_read',
          taintTags: ['external_untrusted'],
        })
        assert.equal(tainted.decision, 'require_approval')
        assert.equal(tainted.taintNarrowed, true)
        assert.equal(tainted.effectiveSendMode, 'default')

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

        // reset owner sendMode back to default
        policyGate.resetDial(OWNER, 'owner', 'sendMode')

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

        // 5) Promotion proposal (>=10 unmodified in 14d, >=9/10 last adopted, 0 redlines -> propose-only)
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
        // Propose-only: sendMode stays 'default' until human confirms!
        assert.equal(policyGate.resolveDials(OWNER, ['scope:promo']).sendMode.value, 'default')
        const openProposals = policyGate.listLearningProposals(OWNER, {
          status: 'open',
          kind: 'send_mode_promotion',
          scopeKey: 'scope:promo',
        })
        assert.equal(openProposals.length, 1)
        policyGate.confirmLearningProposal(OWNER, openProposals[0]!.proposalId)
        assert.equal(policyGate.resolveDials(OWNER, ['scope:promo']).sendMode.value, 'auto-silent')

        // 6) auto-60s via HTTP /api/policy/dials + POST /api/outbound/:id/visible + fallback to default if missed
        const access: OutboundAccess = { owner: OWNER, token: 'tok-v3-http' }
        await withHttpServer(gate, access, async port => {
          const headers = {
            host: `127.0.0.1:${port}`,
            'x-mec-token': access.token,
            'content-type': 'application/json',
          }

          // Enable allowAuto60s + auto-60s at owner scope via PUT /api/policy/dials
          const setAllow = await sendLoopbackRequest(port, {
            method: 'PUT',
            path: '/api/policy/dials',
            headers,
            body: JSON.stringify({ scopeKey: 'owner', field: 'allowAuto60s', value: true }),
          })
          assert.equal(setAllow.status, 200)

          const getDials = await sendLoopbackRequest(port, {
            method: 'GET',
            path: '/api/policy/dials?scopeChain=owner',
            headers: { host: `127.0.0.1:${port}`, 'x-mec-token': access.token },
          })
          assert.equal(getDials.status, 200)
          assert.equal(((getDials.json.resolved as Record<string, { value: unknown }>).allowAuto60s)?.value, true)

          // Draft with auto-60s + no red lines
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
            requestedSendMode: 'auto-60s',
          })
          assert.equal(draft60.sendMode, 'auto-60s')
          assert.equal(draft60.visibleAt ?? null, null)

          // Before visible_at is reported, tryExecuteAuto60s does not send
          const beforeVis = await gate.tryExecuteAuto60s(OWNER, draft60.idempotencyKey)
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
          const midWindow = await gate.tryExecuteAuto60s(OWNER, draft60.idempotencyKey)
          assert.equal(midWindow.executed, false)
          assert.equal(midWindow.reason, 'undo_window_active')

          // After 60s from visible_at: auto-sends tagged with 〔AI分身 · h1〕
          await clock.advanceBy(31_000)
          const sent60 = await gate.tryExecuteAuto60s(OWNER, draft60.idempotencyKey)
          assert.equal(sent60.executed, true)
          assert.equal(sent60.intent.state, 'confirmed')
          assert.equal(autoCalls.length, 1)
          const sent60Text = autoCalls[0]!.op.kind === 'send' ? autoCalls[0]!.op.text : ''
          assert.ok(sent60Text.endsWith('〔AI分身 · h1〕'))

          // Missed visibility (sleep/lock): falls back to 'default' (manual)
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
            requestedSendMode: 'auto-60s',
          })
          await clock.advanceBy(65_000)
          const missedRes = await gate.tryExecuteAuto60s(OWNER, missedDraft.idempotencyKey)
          assert.equal(missedRes.executed, false)
          assert.equal(missedRes.reason, 'visibility_window_missed_fallback_default')
          assert.equal(missedRes.intent.sendMode, 'default')
          assert.equal(autoCalls.length, 1)

          // Reset dial via DELETE /api/policy/dials
          const delDial = await sendLoopbackRequest(port, {
            method: 'DELETE',
            path: '/api/policy/dials?scopeKey=owner&field=allowAuto60s',
            headers: { host: `127.0.0.1:${port}`, 'x-mec-token': access.token },
          })
          assert.equal(delDial.status, 200)
          assert.equal(delDial.json.deleted, true)
          assert.equal(policyGate.resolveDials(OWNER, ['owner']).allowAuto60s.value, false)
          assert.ok(manualCalls.length >= 10)
        })

        // 7) policy_dials promotions & 3-rejection demotions take precedence even when outbound_send_modes has a prior row!
        policyGate.resetDial(OWNER, 'owner', 'initiative')
        policyGate.setDial(OWNER, 'owner', 'initiative', 1, clock.now().getTime())
        const sendModes = new SendModeStore(db)
        const shadowPeer = 'ref:feishu/t1/participant/shadow_peer' as Ref
        const shadowChat = 'ref:feishu/t1/conversation/shadow_chat' as Ref
        await clock.advanceBy(1_000)
        sendModes.setPolicy({
          owner: OWNER,
          contactRef: shadowPeer,
          category: 'checkin',
          initiative: 'normal',
          sendMode: 'default',
          at: clock.now().getTime(),
        })
        assert.equal(sendModes.getPolicy(OWNER, shadowPeer, 'checkin', clock.now().getTime()).updatedAt > 0, true)

        const shadowGate = new OutboundGate({
          store,
          connector: manualConn,
          autoSendConnector: autoConn,
          clock,
          breaker,
          sendModes,
          policyGate,
        })

        // Promote via UnifiedPolicyGate (10 unmodified approvals) and confirm proposal
        for (let i = 1; i <= 10; i += 1) {
          await clock.advanceBy(1_000)
          const d = shadowGate.createDraft({
            owner: OWNER,
            initiatedBy: 'owner',
            project: PROJECT,
            sourceRef: `shadow-promo/${i}`,
            target: shadowChat,
            targetKind: 'dm',
            op: { kind: 'send', text: `Shadow promo #${i}` },
            knowledgeRevisions: ['k@1'],
            audience: [shadowPeer],
            grantVersion: 'g1',
            provenance: [{ kind: 'conversation', ref: shadowChat, sensitivity: 'normal' }],
            ownerHasSentToTarget: true,
            contactRef: shadowPeer,
            category: 'checkin',
            contextScopeKey: `contact:${shadowPeer}`,
          })
          await shadowGate.approveAndSubmit(OWNER, d.idempotencyKey, {
            draftRevision: 1,
            knowledgeRevisions: ['k@1'],
            audience: [shadowPeer],
            grantVersion: 'g1',
          })
        }
        const shadowProp = policyGate.listLearningProposals(OWNER, {
          status: 'open',
          kind: 'send_mode_promotion',
          scopeKey: `contact:${shadowPeer}`,
        })[0]
        assert.ok(shadowProp)
        await clock.advanceBy(1_000)
        policyGate.confirmLearningProposal(OWNER, shadowProp.proposalId, clock.now().getTime())

        const promotedPlan = shadowGate.evaluateDraftPlan({
          owner: OWNER,
          initiatedBy: 'agent',
          project: PROJECT,
          sourceRef: 'shadow-promo/check',
          target: shadowChat,
          targetKind: 'dm',
          op: { kind: 'send', text: 'Should use auto-silent from policy_dials' },
          knowledgeRevisions: ['k@1'],
          audience: [shadowPeer],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: shadowChat, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          contactRef: shadowPeer,
          category: 'checkin',
        })
        assert.equal(promotedPlan.effectiveSendMode, 'auto-silent')
        assert.equal(promotedPlan.requiresHumanApproval, false)

        // Now 3 explicit rejections demote initiative to 0 ('strict') and override send_modes immediately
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
          op: { kind: 'send', text: 'Should be downgraded to strict by demotion' },
          knowledgeRevisions: ['k@1'],
          audience: [shadowPeer],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: shadowChat, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          contactRef: shadowPeer,
          category: 'checkin',
        })
        assert.equal(policyGate.resolveDials(OWNER, [`contact:${shadowPeer}`]).initiative.value, 0)
        assert.equal(demotedPlan.effectiveSendMode, 'strict')
        assert.equal(demotedPlan.requiresHumanApproval, true)
      } finally {
        db.close()
      }
    })
  })
})
