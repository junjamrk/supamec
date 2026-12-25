import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { duplexPair } from 'node:stream'
import { describe, it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { actionIntentSchema, domainActionIntentSchema, opSchema } from '../domain.ts'
import type { DomainActionIntentInput, Op, Ref } from '../domain.ts'
import type { WriteResult } from '../ports.ts'
import { DiffService } from '../harness/diff-service.ts'
import { ensureDynamicHarnessSchema } from '../storage/migrations/harness.ts'
import { AgentSpecSyncService, AgentSpecValidationError } from '../harness/spec-sync.ts'
import { HarnessStore } from '../harness/store.ts'
import { DraftRepository, intentMigration } from '../intents/drafts.ts'
import { migrate } from '../storage/migrate.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import {
  AutoSendBreaker,
  applyAutoSend,
  applyHumanIntervention,
  evaluateAutoSend,
  initialBreakerState,
} from '../outbound/breaker.ts'
import { OutboundEchoRegistry } from '../outbound/echo.ts'
import { OutboundGate, P1_GATE, P1_INITIATIVE, RECOVERY_APPROVAL_TTL_MS } from '../outbound/gate.ts'
import type { OutboundConnector } from '../outbound/gate.ts'
import { handleOutboundRoute } from '../outbound/http.ts'
import type { OutboundAccess } from '../outbound/http.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import {
  OutboundError,
  OutboundStore,
  computeIntentIdempotencyKey,
  ensurePolicyAndChannelsSchema,
  evaluateGroupAudience,
  evaluateRedLines,
  outboundKey,
  outboundMigration,
  outboundV2Migration,
  policyAndChannelsMigration,
} from '../outbound/intents.ts'

const OWNER = 'owner-alice'
const OTHER_OWNER = 'owner-bob'
const PROJECT = 'proj-alpha'
const DM_CHAT: Ref = 'ref:feishu/t1/conversation/dm-1'
const GROUP_CHAT: Ref = 'ref:feishu/t1/conversation/grp-1'
const SECRET_CHAT: Ref = 'ref:feishu/t1/conversation/secret-l4'
const RECEIPT_1: Ref = 'ref:feishu/t1/message/msg-101'
const RECEIPT_2: Ref = 'ref:feishu/t1/message/msg-102'
const USER_1: Ref = 'ref:feishu/t1/participant/u1'
const USER_2: Ref = 'ref:feishu/t1/participant/u2'
const USER_3: Ref = 'ref:feishu/t1/participant/u3'
const USER_EXT: Ref = 'ref:feishu/t2-external/participant/u9'

function withTempDbPath(run: (dbPath: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'aiu-outbound-'))
  const dbPath = join(dir, 'outbound.sqlite')
  return Promise.resolve()
    .then(() => run(dbPath))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true })
    })
}

function openMigratedDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath)
  migrate(db, [intentMigration, outboundMigration, outboundV2Migration])
  return db
}

function makeConnector(handlers?: {
  write?: (target: Ref, op: Op, key: string, grant: string) => Promise<WriteResult>
  reconcile?: (key: string) => Promise<WriteResult>
}) {
  const writeCalls: { target: Ref, op: Op, key: string, grant: string }[] = []
  const reconcileCalls: string[] = []
  const connector: OutboundConnector = {
    async write(target, op, key, grant) {
      writeCalls.push({ target, op, key, grant })
      if (handlers?.write) return handlers.write(target, op, key, grant)
      return { state: 'confirmed', receipt: RECEIPT_1 }
    },
    async reconcile(key) {
      reconcileCalls.push(key)
      if (handlers?.reconcile) return handlers.reconcile(key)
      return { state: 'unknown' }
    },
  }
  return { connector, writeCalls, reconcileCalls }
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
): Promise<{ status: number, cacheControl: string | undefined, json: Record<string, unknown> }> {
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
          resolve({
            status: res.statusCode ?? 0,
            cacheControl: typeof res.headers['cache-control'] === 'string' ? res.headers['cache-control'] : undefined,
            json: JSON.parse(text) as Record<string, unknown>,
          })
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
): Promise<{ status: number, cacheControl: string | undefined, json: Record<string, unknown> }> {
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
  access: OutboundAccess | undefined,
  run: (port: number) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname.split('/').map(part => decodeURIComponent(part))
    void handleOutboundRoute(req, res, path, gate, access).then(
      handled => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ error: 'Unhandled route' }))
        }
      },
      error => {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'Internal error' }))
        }
      },
    )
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

describe('PR E1 outbound gate', () => {
  it('enforces P1 manual-only draft policy and deterministic idempotency keys', async () => {
    assert.equal(P1_INITIATIVE, 0)
    assert.equal(P1_GATE, 'default')

    await withTempDbPath(dbPath => {
      const db = openMigratedDb(dbPath)
      try {
        const store = new OutboundStore(db)
        const breaker = new AutoSendBreaker(db)
        const clock = new VirtualClock(1_700_000_000_000)
        const { connector } = makeConnector()
        const policyGate = new UnifiedPolicyGate(db, { nowMs: () => clock.now().getTime() })
        policyGate.setDial(OWNER, 'owner', 'initiative', 1)
        const gate = new OutboundGate({ store, connector, clock, breaker, policyGate })

        for (const initiator of ['agent', 'background', 'rule'] as const) {
          assert.throws(
            () =>
              gate.createDraft({
                owner: OWNER,
                initiatedBy: initiator,
                project: PROJECT,
                sourceRef: 'obligation/1',
                target: DM_CHAT,
                targetKind: 'dm',
                op: { kind: 'send', text: 'auto ping' },
                knowledgeRevisions: ['claim/1@1'],
                audience: [USER_1],
                grantVersion: 'g1',
              }),
            err => err instanceof OutboundError && err.status === 403 && err.code === 'p1_manual_only',
          )
        }

        const keyA = computeIntentIdempotencyKey({
          owner: OWNER,
          sourceRef: 'obligation/1',
          target: DM_CHAT,
          op: { kind: 'send', text: 'hello', mentions: [USER_1] },
          draftRevision: 1,
        })
        const keyB = computeIntentIdempotencyKey({
          owner: OWNER,
          sourceRef: 'obligation/1',
          target: DM_CHAT,
          op: { mentions: [USER_1], text: 'hello', kind: 'send' },
          draftRevision: 1,
          resendIndex: 0,
        })
        const keyRev2 = computeIntentIdempotencyKey({
          owner: OWNER,
          sourceRef: 'obligation/1',
          target: DM_CHAT,
          op: { kind: 'send', text: 'hello', mentions: [USER_1] },
          draftRevision: 2,
        })
        assert.equal(keyA, keyB)
        assert.equal(keyA.length, 64)
        assert.notEqual(keyA, keyRev2)

        const derived = outboundKey(keyA, 0)
        assert.match(derived, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/u)
        assert.equal(derived, outboundKey(keyA, 0))
        assert.notEqual(derived, outboundKey(keyA, 1))

        // Idempotent replay with reordered metadata succeeds; mutated payload collides with 409.
        const first = gate.createDraft({
          owner: OWNER,
          initiatedBy: 'owner',
          project: PROJECT,
          sourceRef: 'obligation/1',
          target: DM_CHAT,
          targetKind: 'dm',
          op: { kind: 'send', text: 'hello' },
          knowledgeRevisions: ['k@2', 'k@1'],
          audience: [USER_2, USER_1],
          grantVersion: 'g1',
        })
        const replay = gate.createDraft({
          owner: OWNER,
          initiatedBy: 'owner',
          project: PROJECT,
          sourceRef: 'obligation/1',
          target: DM_CHAT,
          targetKind: 'dm',
          op: { kind: 'send', text: 'hello' },
          knowledgeRevisions: ['k@1', 'k@2'],
          audience: [USER_1, USER_2],
          grantVersion: 'g1',
        })
        assert.equal(replay.idempotencyKey, first.idempotencyKey)

        assert.throws(
          () =>
            gate.createDraft({
              owner: OWNER,
              initiatedBy: 'owner',
              project: PROJECT,
              sourceRef: 'obligation/1',
              target: DM_CHAT,
              targetKind: 'dm',
              op: { kind: 'send', text: 'hello' },
              knowledgeRevisions: ['k@1', 'k@3'],
              audience: [USER_1, USER_2],
              grantVersion: 'g1',
            }),
          err => err instanceof OutboundError && err.status === 409 && err.code === 'conflict',
        )
      } finally {
        db.close()
      }
    })
  })

  it('evaluates all four red lines including structural opSchema exclusions', () => {
    const l4CrossChat = evaluateRedLines({
      target: GROUP_CHAT,
      targetKind: 'group',
      provenance: [{ kind: 'conversation', ref: SECRET_CHAT, sensitivity: 'l4' }],
      ownerHasPostedInTarget: true,
    })
    assert.deepEqual(l4CrossChat.map(h => h.code), ['sensitive_disclosure'])
    assert.deepEqual(l4CrossChat[0]?.refs, [SECRET_CHAT])

    const unknownEntity = evaluateRedLines({
      target: GROUP_CHAT,
      targetKind: 'group',
      provenance: [{ kind: 'entity', ref: 'ref:argus/t1/entity/risk-42', sensitivity: 'unknown' }],
      ownerHasPostedInTarget: true,
    })
    assert.deepEqual(unknownEntity.map(h => h.code), ['sensitive_disclosure'])
    assert.deepEqual(unknownEntity[0]?.refs, ['ref:argus/t1/entity/risk-42'])

    const sameChatL4 = evaluateRedLines({
      target: SECRET_CHAT,
      targetKind: 'group',
      provenance: [{ kind: 'conversation', ref: SECRET_CHAT, sensitivity: 'l4' }],
      ownerHasPostedInTarget: true,
    })
    assert.deepEqual(sameChatL4, [])

    const firstDm = evaluateRedLines({
      target: DM_CHAT,
      targetKind: 'dm',
      provenance: [{ kind: 'conversation', ref: DM_CHAT, sensitivity: 'normal' }],
      ownerHasSentToTarget: false,
    })
    assert.deepEqual(firstDm.map(h => h.code), ['first_contact'])

    const firstGroup = evaluateRedLines({
      target: GROUP_CHAT,
      targetKind: 'group',
      provenance: [],
      ownerHasPostedInTarget: false,
    })
    assert.deepEqual(firstGroup.map(h => h.code), ['first_contact'])

    const repeatContacts = [
      ...evaluateRedLines({
        target: DM_CHAT,
        targetKind: 'dm',
        provenance: [],
        ownerHasSentToTarget: true,
      }),
      ...evaluateRedLines({
        target: GROUP_CHAT,
        targetKind: 'group',
        provenance: [],
        ownerHasPostedInTarget: true,
      }),
    ]
    assert.deepEqual(repeatContacts, [])

    assert.equal(opSchema.safeParse({ kind: 'business_write', entity: 'approval/1' }).success, false)
    assert.equal(opSchema.safeParse({ kind: 'approve_ticket', id: '123' }).success, false)
    assert.equal(opSchema.safeParse({ kind: 'git_push', branch: 'main' }).success, false)
    assert.equal(opSchema.safeParse({ kind: 'create_mr', title: 'fix' }).success, false)
  })

  it('computes group audience outside-member and external-tenant warnings', () => {
    const warnings = evaluateGroupAudience({
      targetKind: 'group',
      targetMembers: [USER_1, USER_2, USER_3, USER_EXT],
      sourceMembers: [USER_1, USER_3],
      ownerTenant: 't1',
    })
    assert.deepEqual(warnings, [
      { code: 'outside_members', count: 2, message: '有 2 人不在原会话里' },
      { code: 'external_members', count: 1, message: '含外部成员' },
    ])

    const dmWithMembers = evaluateGroupAudience({
      targetKind: 'dm',
      targetMembers: [USER_1, USER_EXT],
      sourceMembers: [USER_1],
      ownerTenant: 't1',
    })
    assert.deepEqual(dmWithMembers, [
      { code: 'outside_members', count: 1, message: '有 1 人不在原会话里' },
      { code: 'external_members', count: 1, message: '含外部成员' },
    ])

    const dmEmpty = evaluateGroupAudience({
      targetKind: 'dm',
      targetMembers: [],
      sourceMembers: [USER_1],
      ownerTenant: 't1',
    })
    assert.deepEqual(dmEmpty, [])
  })

  it('invalidates approval when draftRevision, knowledgeRevisions, audience, or grantVersion changes and enforces red-line ack', async () => {
    await withTempDbPath(async dbPath => {
      const db = openMigratedDb(dbPath)
      try {
        const store = new OutboundStore(db)
        const drafts = new DraftRepository(db)
        const breaker = new AutoSendBreaker(db)
        const clock = new VirtualClock(1_700_000_000_000)
        const { connector, writeCalls } = makeConnector()
        const gate = new OutboundGate({ store, drafts, connector, clock, breaker })

        const intent = gate.createDraft({
          owner: OWNER,
          initiatedBy: 'owner',
          project: PROJECT,
          sourceRef: 'chief/session-1',
          draftId: 'draft-1',
          target: GROUP_CHAT,
          targetKind: 'group',
          op: { kind: 'send', text: 'status update' },
          knowledgeRevisions: ['claim/a@1', 'claim/b@2'],
          audience: [USER_1, USER_2],
          grantVersion: 'grant-v1',
          provenance: [{ kind: 'entity', ref: 'ref:argus/t1/entity/risk-1', sensitivity: 'unknown' }],
          ownerHasPostedInTarget: true,
        })
        assert.equal(intent.redLines.length, 1)

        const baseApproval = {
          draftRevision: 1,
          knowledgeRevisions: ['claim/b@2', 'claim/a@1'],
          audience: [USER_2, USER_1],
          grantVersion: 'grant-v1',
          acknowledgedRedLines: true,
        }

        const staleCases = [
          { ...baseApproval, draftRevision: 2 },
          { ...baseApproval, knowledgeRevisions: ['claim/a@1', 'claim/b@3'] },
          { ...baseApproval, audience: [USER_1, USER_2, USER_3] },
          { ...baseApproval, grantVersion: 'grant-v2' },
        ]
        for (const stale of staleCases) {
          await assert.rejects(
            () => gate.approveAndSubmit(OWNER, intent.idempotencyKey, stale),
            err => err instanceof OutboundError && err.status === 409 && err.code === 'stale_approval',
          )
        }

        // Unacknowledged red line returns 409 conflict.
        await assert.rejects(
          () => gate.approveAndSubmit(OWNER, intent.idempotencyKey, { ...baseApproval, acknowledgedRedLines: false }),
          err => err instanceof OutboundError && err.status === 409 && err.code === 'conflict',
        )
        assert.equal(writeCalls.length, 0)

        // Pre-approved row reverts to draft when store.markApproved detects a stale binding.
        store.markApproved(OWNER, intent.idempotencyKey, baseApproval, clock.now().getTime(), true)
        assert.equal(store.getIntent(OWNER, intent.idempotencyKey)?.state, 'approved')
        assert.throws(
          () =>
            store.markApproved(
              OWNER,
              intent.idempotencyKey,
              { ...baseApproval, grantVersion: 'grant-old' },
              clock.now().getTime() + 10,
              true,
            ),
          err => err instanceof OutboundError && err.status === 409 && err.code === 'stale_approval',
        )
        assert.equal(store.getIntent(OWNER, intent.idempotencyKey)?.state, 'draft')
        assert.equal(store.getIntent(OWNER, intent.idempotencyKey)?.revertedReason, 'stale_approval')

        // Knowledge correction via DraftRepository invalidates approval even with matching payload.
        await clock.advanceBy(1_000)
        drafts.invalidateKnowledge(OWNER, PROJECT, 'claim/a@1', clock.now().getTime())
        await assert.rejects(
          () => gate.approveAndSubmit(OWNER, intent.idempotencyKey, baseApproval),
          err => err instanceof OutboundError && err.status === 409 && err.code === 'stale_approval',
        )
        assert.equal(writeCalls.length, 0)
      } finally {
        db.close()
      }
    })
  })

  it('commits state=submitted to SQLite WAL before calling connector.write and deduplicates retries', async () => {
    await withTempDbPath(async dbPath => {
      const db = openMigratedDb(dbPath)
      const readerDb = new DatabaseSync(dbPath)
      try {
        const store = new OutboundStore(db)
        const drafts = new DraftRepository(db)
        const breaker = new AutoSendBreaker(db)
        const clock = new VirtualClock(1_700_000_000_000)

        let stateObservedDuringWrite: string | null = null
        let keyObservedDuringWrite: string | null = null
        const { connector, writeCalls } = makeConnector({
          async write(_target, _op, key) {
            keyObservedDuringWrite = key
            const row = readerDb
              .prepare('SELECT state FROM personal_outbound_intents WHERE owner = ? AND idempotency_key = ?')
              .get(OWNER, key)
            stateObservedDuringWrite = row ? String(row.state) : null
            return { state: 'confirmed', receipt: RECEIPT_1 }
          },
        })
        const gate = new OutboundGate({ store, drafts, connector, clock, breaker })

        const intent = gate.createDraft({
          owner: OWNER,
          initiatedBy: 'owner',
          project: PROJECT,
          sourceRef: 'obligation/wal',
          draftId: 'draft-wal',
          target: DM_CHAT,
          targetKind: 'dm',
          op: { kind: 'send', text: 'commit before send' },
          knowledgeRevisions: ['claim/wal@1'],
          audience: [USER_1],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: DM_CHAT, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
        })

        const approval = {
          draftRevision: 1,
          knowledgeRevisions: ['claim/wal@1'],
          audience: [USER_1],
          grantVersion: 'g1',
        }
        const confirmed = await gate.approveAndSubmit(OWNER, intent.idempotencyKey, approval)
        assert.equal(keyObservedDuringWrite, intent.idempotencyKey)
        assert.equal(stateObservedDuringWrite, 'submitted')
        assert.equal(confirmed.state, 'confirmed')
        assert.equal(confirmed.receipt, RECEIPT_1)
        assert.deepEqual(drafts.confirmedAt(OWNER, clock.now().getTime()), [intent.idempotencyKey])

        // Re-approving a confirmed intent returns the same record with zero additional writes.
        const replay = await gate.approveAndSubmit(OWNER, intent.idempotencyKey, approval)
        assert.equal(replay.state, 'confirmed')
        assert.equal(replay.receipt, RECEIPT_1)
        assert.equal(writeCalls.length, 1)
      } finally {
        readerDb.close()
        db.close()
      }
    })
  })

  it('persists Stop freeze across SQLite close and reopen and blocks approve with 423 and 0 connector calls', async () => {
    await withTempDbPath(async dbPath => {
      const clock = new VirtualClock(1_700_000_000_000)
      const access: OutboundAccess = { owner: OWNER, token: 'secret-token-123' }
      let intentKey = ''

      const db1 = openMigratedDb(dbPath)
      try {
        const { connector, writeCalls } = makeConnector()
        const gate1 = new OutboundGate({
          store: new OutboundStore(db1),
          connector,
          clock,
          breaker: new AutoSendBreaker(db1),
        })
        await withHttpServer(gate1, access, async port => {
          const headers = {
            host: `127.0.0.1:${port}`,
            'x-mec-token': access.token,
            'content-type': 'application/json',
          }
          const created = await sendLoopbackRequest(port, {
            method: 'POST',
            path: '/api/drafts',
            headers,
            body: JSON.stringify({
              project: PROJECT,
              sourceRef: 'obligation/stop',
              target: DM_CHAT,
              targetKind: 'dm',
              op: { kind: 'send', text: 'hold this' },
              knowledgeRevisions: ['k@1'],
              audience: [USER_1],
              grantVersion: 'g1',
              ownerHasSentToTarget: true,
            }),
          })
          assert.equal(created.status, 201)
          assert.equal(created.cacheControl, 'no-store')
          intentKey = String((created.json.intent as Record<string, unknown>).idempotencyKey)

          const stopRes = await sendLoopbackRequest(port, {
            method: 'POST',
            path: '/api/stop',
            headers,
            body: JSON.stringify({ on: true, reason: 'manual pause' }),
          })
          assert.equal(stopRes.status, 200)
          assert.equal(stopRes.json.stopped, true)
          assert.equal(stopRes.json.on, true)

          const blocked = await sendLoopbackRequest(port, {
            method: 'POST',
            path: `/api/intents/${intentKey}/approve`,
            headers,
            body: JSON.stringify({
              draftRevision: 1,
              knowledgeRevisions: ['k@1'],
              audience: [USER_1],
              grantVersion: 'g1',
            }),
          })
          assert.equal(blocked.status, 423)
          assert.equal(blocked.json.code, 'stopped')
          assert.equal(writeCalls.length, 0)
        })
      } finally {
        db1.close()
      }

      // Reopen database from disk: Stop MUST remain frozen.
      const db2 = openMigratedDb(dbPath)
      try {
        const { connector, writeCalls } = makeConnector()
        const gate2 = new OutboundGate({
          store: new OutboundStore(db2),
          connector,
          clock,
          breaker: new AutoSendBreaker(db2),
        })
        assert.equal(gate2.getStop(OWNER).stopped, true)
        assert.equal(gate2.getStop(OWNER).reason, 'manual pause')
        assert.equal(gate2.getStop(OTHER_OWNER).stopped, false)

        await assert.rejects(
          () =>
            gate2.approveAndSubmit(OWNER, intentKey, {
              draftRevision: 1,
              knowledgeRevisions: ['k@1'],
              audience: [USER_1],
              grantVersion: 'g1',
            }),
          err => err instanceof OutboundError && err.status === 423 && err.code === 'stopped',
        )
        assert.equal(writeCalls.length, 0)
      } finally {
        db2.close()
      }
    })
  })

  it('transitions timeout to unknown with 0 resends and resolves via mark_sent, abandon, and resend', async () => {
    await withTempDbPath(async dbPath => {
      const db = openMigratedDb(dbPath)
      try {
        const clock = new VirtualClock(1_700_000_000_000)
        const { connector, writeCalls, reconcileCalls } = makeConnector({
          async write() {
            throw new Error('network timeout')
          },
          async reconcile() {
            return { state: 'unknown' }
          },
        })
        const policyGate = new UnifiedPolicyGate(db, { nowMs: () => clock.now().getTime() })
        policyGate.setDial(OWNER, 'owner', 'initiative', 1)
        const gate = new OutboundGate({
          store: new OutboundStore(db),
          connector,
          clock,
          breaker: new AutoSendBreaker(db),
          policyGate,
        })

        const makeUnknown = async (sourceRef: string) => {
          const draft = gate.createDraft({
            owner: OWNER,
            initiatedBy: 'owner',
            project: PROJECT,
            sourceRef,
            target: DM_CHAT,
            targetKind: 'dm',
            op: { kind: 'send', text: `msg for ${sourceRef}` },
            knowledgeRevisions: ['k@1'],
            audience: [USER_1],
            grantVersion: 'g1',
            provenance: [{ kind: 'conversation', ref: DM_CHAT, sensitivity: 'normal' }],
            ownerHasSentToTarget: true,
          })
          const result = await gate.approveAndSubmit(OWNER, draft.idempotencyKey, {
            draftRevision: 1,
            knowledgeRevisions: ['k@1'],
            audience: [USER_1],
            grantVersion: 'g1',
          })
          assert.equal(result.state, 'unknown')
          return result
        }

        const u1 = await makeUnknown('ob/mark-sent')
        assert.equal(writeCalls.length, 1)
        assert.equal(reconcileCalls.length, 1)
        // Retrying approve on unknown never calls connector.write again.
        const retryU1 = await gate.approveAndSubmit(OWNER, u1.idempotencyKey, {
          draftRevision: 1,
          knowledgeRevisions: ['k@1'],
          audience: [USER_1],
          grantVersion: 'g1',
        })
        assert.equal(retryU1.state, 'unknown')
        assert.equal(writeCalls.length, 1)

        const marked = gate.resolveUnknown(OWNER, u1.idempotencyKey, 'mark_sent', 'verified in Feishu app')
        assert.equal(marked.action, 'mark_sent')
        assert.equal(marked.intent.state, 'confirmed')
        assert.equal(marked.intent.manualResolution, true)
        assert.equal(marked.intent.resolutionNote, 'verified in Feishu app')

        const u2 = await makeUnknown('ob/abandon')
        const abandoned = gate.resolveUnknown(OWNER, u2.idempotencyKey, 'abandon', 'no longer needed')
        assert.equal(abandoned.action, 'abandon')
        assert.equal(abandoned.intent.state, 'denied')
        assert.equal(abandoned.intent.manualResolution, true)

        const u3 = await makeUnknown('ob/resend')
        const resent = gate.resolveUnknown(OWNER, u3.idempotencyKey, 'resend', 'try again')
        assert.equal(resent.action, 'resend')
        assert.equal(resent.intent.state, 'draft')
        assert.equal(resent.intent.resendIndex, 1)
        assert.notEqual(resent.intent.idempotencyKey, u3.idempotencyKey)
        assert.equal(resent.previous.state, 'denied')
        assert.equal(resent.previous.resubmittedAs, resent.intent.idempotencyKey)
        assert.equal(writeCalls.length, 3)

        // Prior unknown cannot be resolved a second time.
        assert.throws(
          () => gate.resolveUnknown(OWNER, u3.idempotencyKey, 'abandon'),
          err => err instanceof OutboundError && err.status === 409 && err.code === 'invalid_state',
        )
      } finally {
        db.close()
      }
    })
  })

  it('recovers submitted and approved intents safely across SQLite reopen', async () => {
    await withTempDbPath(async dbPath => {
      const start = 1_700_000_000_000
      let subConfirmedKey = ''
      let subUnknownKey = ''
      let appFreshKey = ''
      let appExpiredKey = ''
      let appChangedKey = ''
      let appPausedKey = ''

      const db1 = openMigratedDb(dbPath)
      try {
        const store = new OutboundStore(db1)
        const clock = new VirtualClock(start)
        const { connector } = makeConnector()
        const gate = new OutboundGate({ store, connector, clock, breaker: new AutoSendBreaker(db1) })

        const seed = (owner: string, sourceRef: string, knowledge: string[]) =>
          gate.createDraft({
            owner,
            initiatedBy: 'owner',
            project: PROJECT,
            sourceRef,
            target: DM_CHAT,
            targetKind: 'dm',
            op: { kind: 'send', text: sourceRef },
            knowledgeRevisions: knowledge,
            audience: [USER_1],
            grantVersion: 'g1',
            provenance: [{ kind: 'conversation', ref: DM_CHAT, sensitivity: 'normal' }],
            ownerHasSentToTarget: true,
          })

        const sub1 = seed(OWNER, 'sub-confirmed', ['k@1'])
        subConfirmedKey = sub1.idempotencyKey
        store.markApproved(OWNER, subConfirmedKey, { draftRevision: 1, knowledgeRevisions: ['k@1'], audience: [USER_1], grantVersion: 'g1' }, start)
        store.markSubmitted(OWNER, subConfirmedKey, start + 1)

        const sub2 = seed(OWNER, 'sub-unknown', ['k@1'])
        subUnknownKey = sub2.idempotencyKey
        store.markApproved(OWNER, subUnknownKey, { draftRevision: 1, knowledgeRevisions: ['k@1'], audience: [USER_1], grantVersion: 'g1' }, start)
        store.markSubmitted(OWNER, subUnknownKey, start + 2)

        const expired = seed(OWNER, 'app-expired', ['k@1'])
        appExpiredKey = expired.idempotencyKey
        store.markApproved(OWNER, appExpiredKey, { draftRevision: 1, knowledgeRevisions: ['k@1'], audience: [USER_1], grantVersion: 'g1' }, start)

        const freshAt = start + 60_000
        const fresh = seed(OWNER, 'app-fresh', ['k@1'])
        appFreshKey = fresh.idempotencyKey
        store.markApproved(OWNER, appFreshKey, { draftRevision: 1, knowledgeRevisions: ['k@1'], audience: [USER_1], grantVersion: 'g1' }, freshAt)

        const changed = seed(OWNER, 'app-changed', ['k@1'])
        appChangedKey = changed.idempotencyKey
        store.markApproved(OWNER, appChangedKey, { draftRevision: 1, knowledgeRevisions: ['k@1'], audience: [USER_1], grantVersion: 'g1' }, freshAt)

        const paused = seed(OTHER_OWNER, 'app-paused', ['k@1'])
        appPausedKey = paused.idempotencyKey
        store.markApproved(OTHER_OWNER, appPausedKey, { draftRevision: 1, knowledgeRevisions: ['k@1'], audience: [USER_1], grantVersion: 'g1' }, freshAt)
        store.setStopped(OTHER_OWNER, true, freshAt + 5, 'freeze before restart')
      } finally {
        db1.close()
      }

      // Restart at start + 300_001ms: appExpiredKey is 300_001ms old (> 5m); fresh/changed/paused are 240_001ms old (<= 5m).
      const db2 = openMigratedDb(dbPath)
      try {
        const restartTime = start + RECOVERY_APPROVAL_TTL_MS + 1
        const clock = new VirtualClock(restartTime)
        const { connector, writeCalls, reconcileCalls } = makeConnector({
          async write(_target, _op, key) {
            assert.equal(key, appFreshKey)
            return { state: 'confirmed', receipt: RECEIPT_2 }
          },
          async reconcile(key) {
            if (key === subConfirmedKey) return { state: 'confirmed', receipt: RECEIPT_1 }
            return { state: 'unknown' }
          },
        })
        const store = new OutboundStore(db2)
        const gate = new OutboundGate({ store, connector, clock, breaker: new AutoSendBreaker(db2) })

        const report = await gate.recoverOnStartup(OWNER, {
          currentSnapshot(intent) {
            if (intent.idempotencyKey === appChangedKey) {
              return { draftRevision: 1, knowledgeRevisions: ['k@2'], audience: [USER_1], grantVersion: 'g1' }
            }
            return {
              draftRevision: intent.draftRevision,
              knowledgeRevisions: intent.knowledgeRevisions,
              audience: intent.audience,
              grantVersion: intent.grantVersion,
            }
          },
        })

        // Submitted rows only called reconcile, never write.
        assert.deepEqual(reconcileCalls.sort(), [subConfirmedKey, subUnknownKey].sort())
        assert.deepEqual(writeCalls.map(c => c.key), [appFreshKey])
        assert.equal(report.reconciled.length, 2)
        assert.equal(store.getIntent(OWNER, subConfirmedKey)?.state, 'confirmed')
        assert.equal(store.getIntent(OWNER, subConfirmedKey)?.receipt, RECEIPT_1)
        assert.equal(store.getIntent(OWNER, subUnknownKey)?.state, 'unknown')

        assert.equal(report.submitted.length, 1)
        assert.equal(store.getIntent(OWNER, appFreshKey)?.state, 'confirmed')
        assert.equal(store.getIntent(OWNER, appFreshKey)?.receipt, RECEIPT_2)

        assert.equal(report.reverted.length, 2)
        assert.equal(store.getIntent(OWNER, appExpiredKey)?.state, 'draft')
        assert.equal(store.getIntent(OWNER, appExpiredKey)?.revertedReason, 'approval_expired')
        assert.equal(store.getIntent(OWNER, appChangedKey)?.state, 'draft')
        assert.equal(store.getIntent(OWNER, appChangedKey)?.revertedReason, 'dependency_changed')

        // Stopped owner's approved intent stays paused without write.
        const otherReport = await gate.recoverOnStartup(OTHER_OWNER)
        assert.equal(otherReport.paused.length, 1)
        assert.equal(store.getIntent(OTHER_OWNER, appPausedKey)?.state, 'approved')
        assert.equal(writeCalls.length, 1)
      } finally {
        db2.close()
      }
    })
  })

  it('trips dormant AutoSendBreaker after 2 consecutive auto-sends, resets on human intervention, and stays blocked in P1', async () => {
    // Pure transitions
    const s0 = initialBreakerState(100)
    assert.deepEqual(evaluateAutoSend(s0), { allowed: false, reason: 'p1_manual_only', state: s0 })
    assert.deepEqual(evaluateAutoSend(s0, { autoSendEnabled: true }), { allowed: true, remaining: 2 })
    const s1 = applyAutoSend(s0, 200)
    assert.equal(s1.consecutiveAuto, 1)
    assert.equal(s1.trippedAt, null)
    const s2 = applyAutoSend(s1, 300)
    assert.equal(s2.consecutiveAuto, 2)
    assert.equal(s2.trippedAt, 300)
    assert.deepEqual(evaluateAutoSend(s2, { autoSendEnabled: true }), {
      allowed: false,
      reason: 'breaker_tripped',
      state: s2,
    })
    const sReset = applyHumanIntervention(s2, 400)
    assert.equal(sReset.consecutiveAuto, 0)
    assert.equal(sReset.trippedAt, null)

    // SQLite-backed persistence across close/reopen
    await withTempDbPath(dbPath => {
      const db1 = openMigratedDb(dbPath)
      try {
        const p1Breaker = new AutoSendBreaker(db1)
        assert.equal(p1Breaker.canAutoSend(OWNER).allowed, false)
        const initial = p1Breaker.canAutoSend(OWNER)
        assert.equal(initial.allowed ? null : initial.reason, 'p1_manual_only')

        p1Breaker.recordAutoSend(OWNER, 1_000)
        const afterOne = p1Breaker.canAutoSend(OWNER)
        assert.equal(afterOne.allowed, false)
        assert.equal(afterOne.allowed ? null : afterOne.reason, 'p1_manual_only')

        p1Breaker.recordAutoSend(OWNER, 2_000)
        const afterTwo = p1Breaker.canAutoSend(OWNER)
        assert.equal(afterTwo.allowed, false)
        assert.equal(afterTwo.allowed ? null : afterTwo.reason, 'breaker_tripped')
        assert.equal(p1Breaker.getState(OTHER_OWNER).consecutiveAuto, 0)
      } finally {
        db1.close()
      }

      const db2 = openMigratedDb(dbPath)
      try {
        const p1Breaker = new AutoSendBreaker(db2)
        const futureBreaker = new AutoSendBreaker(db2, { autoSendEnabled: true })
        assert.equal(futureBreaker.canAutoSend(OWNER).allowed, false)

        p1Breaker.recordHumanIntervention(OWNER, 3_000)
        assert.equal(p1Breaker.getState(OWNER).consecutiveAuto, 0)
        assert.equal(p1Breaker.getState(OWNER).trippedAt, null)

        const p1Decision = p1Breaker.canAutoSend(OWNER)
        assert.equal(p1Decision.allowed, false)
        assert.equal(p1Decision.allowed ? null : p1Decision.reason, 'p1_manual_only')
        assert.deepEqual(futureBreaker.canAutoSend(OWNER), { allowed: true, remaining: 2 })
      } finally {
        db2.close()
      }
    })
  })

  it('counts confirmedToday in half-open window and serves loopback HTTP routes with auth, CSRF, and size guards', async () => {
    await withTempDbPath(async dbPath => {
      const db = openMigratedDb(dbPath)
      try {
        const dayStart = Date.parse('2026-12-04T00:00:00.000Z')
        const dayEnd = Date.parse('2026-12-05T00:00:00.000Z')
        const clock = new VirtualClock(dayStart - 1_000)
        let shouldReturnUnknown = false
        const { connector } = makeConnector({
          async write() {
            if (shouldReturnUnknown) return { state: 'unknown' }
            return { state: 'confirmed', receipt: RECEIPT_1 }
          },
        })
        const policyGate = new UnifiedPolicyGate(db, { nowMs: () => clock.now().getTime() })
        policyGate.setDial(OWNER, 'owner', 'initiative', 1)
        const gate = new OutboundGate({
          store: new OutboundStore(db),
          connector,
          clock,
          breaker: new AutoSendBreaker(db),
          policyGate,
        })

        // Yesterday's send is outside [dayStart, dayEnd).
        const yesterdayDraft = gate.createDraft({
          owner: OWNER,
          initiatedBy: 'owner',
          project: PROJECT,
          sourceRef: 'ob/yesterday',
          target: DM_CHAT,
          targetKind: 'dm',
          op: { kind: 'send', text: 'yesterday' },
          knowledgeRevisions: ['k@1'],
          audience: [USER_1],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: DM_CHAT, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
        })
        await gate.approveAndSubmit(OWNER, yesterdayDraft.idempotencyKey, {
          draftRevision: 1,
          knowledgeRevisions: ['k@1'],
          audience: [USER_1],
          grantVersion: 'g1',
        })
        assert.equal(gate.confirmedToday(OWNER, dayStart, dayEnd), 0)

        await clock.advanceBy(2_000) // dayStart + 1_000
        const access: OutboundAccess = { owner: OWNER, token: 'tok-xyz' }
        await withHttpServer(gate, access, async port => {
          const validHeaders = {
            host: `127.0.0.1:${port}`,
            'x-mec-token': access.token,
            'content-type': 'application/json',
          }

          // Auth, host, origin, and body size checks.
          const badToken = await sendLoopbackRequest(port, {
            method: 'GET',
            path: '/api/stop',
            headers: { host: `127.0.0.1:${port}`, 'x-mec-token': 'wrong' },
          })
          assert.equal(badToken.status, 403)

          const badHost = await sendLoopbackRequest(port, {
            method: 'GET',
            path: '/api/stop',
            headers: { host: `evil.example:${port}`, 'x-mec-token': access.token },
          })
          assert.equal(badHost.status, 403)

          const badOrigin = await sendLoopbackRequest(port, {
            method: 'POST',
            path: '/api/stop',
            headers: { ...validHeaders, origin: 'http://evil.example' },
            body: JSON.stringify({ on: true }),
          })
          assert.equal(badOrigin.status, 403)

          const oversized = await sendLoopbackRequest(port, {
            method: 'POST',
            path: '/api/stop',
            headers: validHeaders,
            body: JSON.stringify({ on: false, reason: 'x'.repeat(70 * 1024) }),
          })
          assert.equal(oversized.status, 413)

          const invalidOp = await sendLoopbackRequest(port, {
            method: 'POST',
            path: '/api/drafts',
            headers: validHeaders,
            body: JSON.stringify({
              project: PROJECT,
              sourceRef: 'ob/bad-op',
              target: DM_CHAT,
              targetKind: 'dm',
              op: { kind: 'git_push', branch: 'main' },
              knowledgeRevisions: ['k@1'],
              audience: [USER_1],
              grantVersion: 'g1',
            }),
          })
          assert.equal(invalidOp.status, 400)

          const nonOwnerDraft = await sendLoopbackRequest(port, {
            method: 'POST',
            path: '/api/drafts',
            headers: validHeaders,
            body: JSON.stringify({
              initiatedBy: 'agent',
              project: PROJECT,
              sourceRef: 'ob/agent',
              target: DM_CHAT,
              targetKind: 'dm',
              op: { kind: 'send', text: 'nope' },
              knowledgeRevisions: ['k@1'],
              audience: [USER_1],
              grantVersion: 'g1',
            }),
          })
          assert.equal(nonOwnerDraft.status, 403)
          assert.equal(nonOwnerDraft.json.code, 'p1_manual_only')

          // Create, fetch, and approve a group draft today.
          const created = await sendLoopbackRequest(port, {
            method: 'POST',
            path: '/api/drafts',
            headers: validHeaders,
            body: JSON.stringify({
              project: PROJECT,
              sourceRef: 'ob/today-1',
              target: GROUP_CHAT,
              targetKind: 'group',
              op: { kind: 'send', text: 'hello group' },
              knowledgeRevisions: ['k@1'],
              audience: [USER_1, USER_2, USER_EXT],
              sourceMembers: [USER_1],
              ownerTenant: 't1',
              grantVersion: 'g1',
              provenance: [{ kind: 'conversation', ref: GROUP_CHAT, sensitivity: 'normal' }],
              ownerHasPostedInTarget: false,
            }),
          })
          assert.equal(created.status, 201)
          assert.equal(created.cacheControl, 'no-store')
          assert.deepEqual(
            (created.json.redLines as Array<{ code: string }>).map(r => r.code),
            ['first_contact', 'large_audience'],
          )
          assert.equal((created.json.audienceWarnings as unknown[]).length, 2)
          const key1 = String((created.json.intent as Record<string, unknown>).idempotencyKey)

          const fetched = await sendLoopbackRequest(port, {
            method: 'GET',
            path: `/api/intents/${key1}`,
            headers: { host: `127.0.0.1:${port}`, 'x-mec-token': access.token },
          })
          assert.equal(fetched.status, 200)
          assert.equal(fetched.json.state, 'draft')
          assert.equal(fetched.json.draftRevision, 1)

          const unacked = await sendLoopbackRequest(port, {
            method: 'POST',
            path: `/api/intents/${key1}/approve`,
            headers: validHeaders,
            body: JSON.stringify({
              draftRevision: 1,
              knowledgeRevisions: ['k@1'],
              audience: [USER_1, USER_2, USER_EXT],
              grantVersion: 'g1',
            }),
          })
          assert.equal(unacked.status, 409)

          const approved = await sendLoopbackRequest(port, {
            method: 'POST',
            path: `/api/intents/${key1}/approve`,
            headers: validHeaders,
            body: JSON.stringify({
              draftRevision: 1,
              knowledgeRevisions: ['k@1'],
              audience: [USER_1, USER_2, USER_EXT],
              grantVersion: 'g1',
              acknowledgedRedLines: true,
            }),
          })
          assert.equal(approved.status, 200)
          assert.equal(approved.json.state, 'confirmed')
          assert.equal(approved.json.receipt, RECEIPT_1)

          // Create and resolve an unknown intent via HTTP.
          shouldReturnUnknown = true
          const created2 = await sendLoopbackRequest(port, {
            method: 'POST',
            path: '/api/drafts',
            headers: validHeaders,
            body: JSON.stringify({
              project: PROJECT,
              sourceRef: 'ob/today-2',
              target: DM_CHAT,
              targetKind: 'dm',
              op: { kind: 'send', text: 'maybe sent' },
              knowledgeRevisions: ['k@1'],
              audience: [USER_1],
              grantVersion: 'g1',
              provenance: [{ kind: 'conversation', ref: DM_CHAT, sensitivity: 'normal' }],
              ownerHasSentToTarget: true,
            }),
          })
          assert.equal(created2.status, 201)
          const key2 = String((created2.json.intent as Record<string, unknown>).idempotencyKey)

          const approved2 = await sendLoopbackRequest(port, {
            method: 'POST',
            path: `/api/intents/${key2}/approve`,
            headers: validHeaders,
            body: JSON.stringify({
              draftRevision: 1,
              knowledgeRevisions: ['k@1'],
              audience: [USER_1],
              grantVersion: 'g1',
            }),
          })
          assert.equal(approved2.status, 200)
          assert.equal(approved2.json.state, 'unknown')

          const resolved = await sendLoopbackRequest(port, {
            method: 'POST',
            path: `/api/intents/${key2}/resolve`,
            headers: validHeaders,
            body: JSON.stringify({ action: 'mark_sent', note: 'confirmed manually' }),
          })
          assert.equal(resolved.status, 200)
          assert.equal((resolved.json.intent as Record<string, unknown>).state, 'confirmed')

          const stopGet = await sendLoopbackRequest(port, {
            method: 'GET',
            path: '/api/stop',
            headers: { host: `127.0.0.1:${port}`, 'x-mec-token': access.token },
          })
          assert.equal(stopGet.status, 200)
          assert.equal(stopGet.json.stopped, false)

          const wrongMethod = await sendLoopbackRequest(port, {
            method: 'DELETE',
            path: '/api/stop',
            headers: { host: `127.0.0.1:${port}`, 'x-mec-token': access.token },
          })
          assert.equal(wrongMethod.status, 405)
        })

        // Cross-owner isolation: OTHER_OWNER cannot read OWNER's intent.
        const otherAccess: OutboundAccess = { owner: OTHER_OWNER, token: 'tok-bob' }
        await withHttpServer(gate, otherAccess, async port => {
          const otherGet = await sendLoopbackRequest(port, {
            method: 'GET',
            path: `/api/intents/${yesterdayDraft.idempotencyKey}`,
            headers: { host: `127.0.0.1:${port}`, 'x-mec-token': otherAccess.token },
          })
          assert.equal(otherGet.status, 404)
        })

        assert.equal(gate.confirmedToday(OWNER, dayStart, dayEnd), 2)
        assert.equal(gate.confirmedToday(OTHER_OWNER, dayStart, dayEnd), 0)
      } finally {
        db.close()
      }
    })
  })

  it('fails closed on missing provenance or unverified contact history and isolates stream breakers across 027 migration', async () => {
    await withTempDbPath(async dbPath => {
      // Seed legacy 025 database with a tripped owner-level breaker, then migrate 027-outbound-v2.
      const legacyDb = new DatabaseSync(dbPath)
      try {
        migrate(legacyDb, [intentMigration, outboundMigration])
        assert.equal(new OutboundStore(legacyDb).hasV2Schema(), false)
        legacyDb
          .prepare('INSERT INTO outbound_breaker(owner, consecutive_auto, tripped_at, updated_at) VALUES (?, ?, ?, ?)')
          .run(OWNER, 2, 1_000, 1_000)
      } finally {
        legacyDb.close()
      }

      const db = openMigratedDb(dbPath)
      try {
        const store = new OutboundStore(db)
        const breaker = new AutoSendBreaker(db, { autoSendEnabled: true })
        const clock = new VirtualClock(2_000)
        const { connector } = makeConnector()
        const policyGate = new UnifiedPolicyGate(db, { nowMs: () => clock.now().getTime() })
        policyGate.setDial(OWNER, 'owner', 'initiative', 1)
        const gate = new OutboundGate({ store, connector, clock, breaker, policyGate })

        // Missing provenance + missing ownerHasSentToTarget fail closed!
        const missingEverything = gate.createDraft({
          owner: OWNER,
          initiatedBy: 'owner',
          project: PROJECT,
          sourceRef: 'ob/missing-prov',
          target: DM_CHAT,
          targetKind: 'dm',
          op: { kind: 'send', text: 'hello' },
          knowledgeRevisions: ['k@1'],
          audience: [USER_1],
          grantVersion: 'g1',
        })
        assert.deepEqual(missingEverything.provenance, [
          { kind: 'entity', ref: 'ob/missing-prov', sensitivity: 'unknown' },
        ])
        assert.deepEqual(
          missingEverything.redLines.map(r => r.code),
          ['first_contact', 'sensitive_disclosure'],
        )
        await assert.rejects(
          () => gate.approveAndSubmit(OWNER, missingEverything.idempotencyKey, {
            draftRevision: 1,
            knowledgeRevisions: ['k@1'],
            audience: [USER_1],
            grantVersion: 'g1',
          }),
          err => err instanceof OutboundError && err.status === 409 && err.code === 'conflict',
        )

        // Legacy tripped row was migrated onto _legacy_global and does NOT lock DM_CHAT or GROUP_CHAT.
        assert.equal(breaker.canAutoSend(OWNER, '_legacy_global').allowed, false)
        assert.equal(breaker.canAutoSend(OWNER, DM_CHAT).allowed, true)
        assert.equal(breaker.canAutoSend(OWNER, GROUP_CHAT).allowed, true)

        // Tripping DM_CHAT after 2 sends does NOT lock GROUP_CHAT.
        breaker.recordAutoSend(OWNER, 2_100, DM_CHAT)
        breaker.recordAutoSend(OWNER, 2_200, DM_CHAT)
        assert.equal(breaker.canAutoSend(OWNER, DM_CHAT).allowed, false)
        assert.equal(breaker.canAutoSend(OWNER, GROUP_CHAT).allowed, true)
      } finally {
        db.close()
      }
    })
  })

  it('M1-B: runs migration 035-policy-and-channels, supports ActionIntent/channels, runId freeze, claim/page staleness, disclosure rules & learning signals', async () => {
    await withTempDbPath(async dbPath => {
      // Start with 025 + 027 and seed legacy echo + draft rows, then migrate 035.
      const db = openMigratedDb(dbPath)
      try {
        const store0 = new OutboundStore(db)
        assert.equal(store0.hasV2Schema(), true)
        assert.equal(store0.hasV3Schema(), false)

        const legacyEcho = new OutboundEchoRegistry(db)
        legacyEcho.record({
          owner: OWNER,
          messageId: 'ref:feishu/t1/message/pre-035',
          stream: DM_CHAT,
          text: 'legacy message',
          sendChannel: 'larkx_manual',
          createdAt: 1_000,
        })

        // Apply 035 migration and verify idempotency of ensurePolicyAndChannelsSchema
        migrate(db, [intentMigration, outboundMigration, outboundV2Migration, policyAndChannelsMigration])
        ensurePolicyAndChannelsSchema(db)

        const store = new OutboundStore(db)
        assert.equal(store.hasV2Schema(), true)
        assert.equal(store.hasV3Schema(), true)
        const channels = store.listChannels().map(c => c.channelId)
        for (const expected of ['lark_cli_auto', 'larkx_manual', 'larkx_auto_risk', 'github_pr', 'codebase_mr', 'research_digest']) {
          assert.ok(channels.includes(expected), `Missing seeded channel ${expected}`)
        }

        // Echo registry no longer rejects non-Feishu channels via SQL CHECK constraint
        db.prepare(`
          INSERT INTO outbound_echo_registry(
            owner, message_id, stream, content_hash, reply_prefix_hash, source_intent_id, send_channel, expires_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(OWNER, 'gh-pr-1', 'ref:github/org/conversation/repo#1', 'h1', 'p1', null, 'github_pr', 9_999_999, 2_000)
        assert.equal(legacyEcho.listActive(OWNER, DM_CHAT, 2_000).length, 1)

        const clock = new VirtualClock(1_750_000_000_000)
        let currentClaimRev = '1'
        let currentPageSha = 'sha-page-1'
        let dreamReverted = false
        const { connector, writeCalls } = makeConnector()
        const policyGate = new UnifiedPolicyGate(db, { nowMs: () => clock.now().getTime() })
        const gate = new OutboundGate({
          store,
          connector,
          clock,
          breaker: new AutoSendBreaker(db),
          policyGate,
          knowledgeRevisionProvider: () => ({
            claimRevisions: { 'claim/1': currentClaimRev },
            kbPageShas: { 'work:arch': currentPageSha },
            dreamReverted,
          }),
        })

        // 1) ActionIntent + github_pr channel preserves actual channel (no larkx_manual mislabeling)
        const prDraft = gate.createDraft({
          owner: OWNER,
          initiatedBy: 'owner',
          project: PROJECT,
          sourceRef: 'harness:run-1:sess-1',
          runId: 'run-1',
          target: 'ref:github/org/conversation/repo-1' as Ref,
          targetKind: 'agent',
          op: { kind: 'send', text: 'Open PR for feature X' },
          knowledgeRevisions: ['work:arch@sha-page-1'],
          audience: [USER_1],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: 'ref:github/org/conversation/repo-1', sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          sendChannel: 'github_pr',
          actionIntent: {
            channel: 'github_pr',
            kind: 'open_pr',
            target: 'org/repo#123',
            payload: { title: 'Feature X' },
            redLines: [],
          },
          claimRevisions: { 'claim/1': '1' },
          kbPageShas: { 'work:arch': 'sha-page-1' },
        })
        assert.equal(prDraft.sendChannel, 'github_pr')
        assert.equal(prDraft.runId, 'run-1')
        assert.equal(prDraft.originalBody, 'Open PR for feature X')

        // 2) Scoped runId freeze cancels run-1 without touching run-2
        const run2Draft = gate.createDraft({
          owner: OWNER,
          initiatedBy: 'owner',
          project: PROJECT,
          sourceRef: 'harness:run-2:sess-2',
          runId: 'run-2',
          target: DM_CHAT,
          targetKind: 'dm',
          op: { kind: 'send', text: 'Run 2 message with SECRET_TOKEN_XYZ' },
          knowledgeRevisions: ['k@1'],
          audience: [USER_1],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: DM_CHAT, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          sendChannel: 'manual',
          claimRevisions: { 'claim/1': '1' },
          kbPageShas: { 'work:arch': 'sha-page-1' },
        })
        assert.equal(gate.freezeRun(OWNER, 'run-1', 'run_1_stopped'), 1)
        assert.equal(gate.getIntent(OWNER, prDraft.idempotencyKey)?.state, 'denied')
        assert.equal(gate.getIntent(OWNER, run2Draft.idempotencyKey)?.state, 'draft')

        // 3) Disclosure rules: hard_block prevents submit; redact replaces sensitive token
        policyGate.upsertDisclosureRule({
          ruleId: 'dr-block',
          owner: OWNER,
          scopeKey: 'owner',
          pattern: 'SECRET_TOKEN_XYZ',
          label: 'secret_token',
          action: 'hard_block',
        })
        await assert.rejects(
          () => gate.approveAndSubmit(OWNER, run2Draft.idempotencyKey, {
            draftRevision: 1,
            knowledgeRevisions: ['k@1'],
            audience: [USER_1],
            grantVersion: 'g1',
          }),
          err => err instanceof OutboundError && err.status === 403 && err.code === 'conflict',
        )
        assert.equal(writeCalls.length, 0)

        // Edit draft to remove hard-blocked token and hit a redact rule instead
        policyGate.deleteDisclosureRule(OWNER, 'dr-block')
        policyGate.upsertDisclosureRule({
          ruleId: 'dr-redact',
          owner: OWNER,
          scopeKey: 'owner',
          pattern: 'INTERNAL_CODENAME',
          label: 'codename',
          action: 'redact',
        })
        gate.editDraft(OWNER, run2Draft.idempotencyKey, { kind: 'send', text: 'Run 2 message for INTERNAL_CODENAME' })
        const approvedRun2 = await gate.approveAndSubmit(OWNER, run2Draft.idempotencyKey, {
          draftRevision: 1,
          knowledgeRevisions: ['k@1'],
          audience: [USER_1],
          grantVersion: 'g1',
        })
        assert.equal(approvedRun2.state, 'confirmed')
        assert.equal(approvedRun2.sendChannel, 'manual')
        assert.equal(writeCalls.length, 1)
        assert.equal(writeCalls[0]!.op.kind === 'send' ? writeCalls[0]!.op.text : '', 'Run 2 message for [REDACTED:codename]')

        // Verify draft_edited signal was emitted
        const editSignals = policyGate.listLearningSignals(OWNER, { kind: 'draft_edited' })
        assert.equal(editSignals.length, 1)
        assert.equal(editSignals[0]!.payload.originalBody, 'Run 2 message with SECRET_TOKEN_XYZ')
        assert.equal(editSignals[0]!.payload.originalText, 'Run 2 message with SECRET_TOKEN_XYZ')
        assert.equal(editSignals[0]!.payload.editedBody, 'Run 2 message for INTERNAL_CODENAME')
        assert.equal(editSignals[0]!.payload.editedText, 'Run 2 message for INTERNAL_CODENAME')

        // 4) claimRevisions / kbPageShas / dreamReverted staleness invalidates draft before submit
        const boundDraft = gate.createDraft({
          owner: OWNER,
          initiatedBy: 'owner',
          project: PROJECT,
          sourceRef: 'kb:claim/1',
          target: DM_CHAT,
          targetKind: 'dm',
          op: { kind: 'send', text: 'Synced answer' },
          knowledgeRevisions: ['claim/1@1'],
          audience: [USER_1],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: DM_CHAT, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          claimRevisions: { 'claim/1': '1' },
          kbPageShas: { 'work:arch': 'sha-page-1' },
        })
        currentClaimRev = '2'
        await assert.rejects(
          () => gate.approveAndSubmit(OWNER, boundDraft.idempotencyKey, {
            draftRevision: 1,
            knowledgeRevisions: ['claim/1@1'],
            audience: [USER_1],
            grantVersion: 'g1',
          }),
          err => err instanceof OutboundError && err.status === 409 && err.code === 'stale_approval',
        )
        currentClaimRev = '1'
        dreamReverted = true
        await assert.rejects(
          () => gate.approveAndSubmit(OWNER, boundDraft.idempotencyKey, {
            draftRevision: 1,
            knowledgeRevisions: ['claim/1@1'],
            audience: [USER_1],
            grantVersion: 'g1',
          }),
          err => err instanceof OutboundError && err.status === 409 && err.code === 'stale_approval',
        )
      } finally {
        db.close()
      }
    })
  })

  it('M1-B: AgentSpecSyncService syncs YAML+Markdown <-> agent_specs with sandbox validation, LWW conflict preservation, fs.watch, and clean deletion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aiu-spec-sync-'))
    const agentsDir = join(dir, 'agents')
    const db = new DatabaseSync(join(dir, 'harness.sqlite'))
    ensureDynamicHarnessSchema(db)
    const store = new HarnessStore(db)
    let now = 1_750_000_000_000
    const sync = new AgentSpecSyncService({
      store,
      agentsDir,
      defaultOwner: OWNER,
      debounceMs: 20,
      nowMs: () => now,
    })
    try {

      // 1) File -> DB sync via YAML frontmatter + Markdown prompt
      mkdirSync(agentsDir, { recursive: true })
      writeFileSync(
        join(agentsDir, 'spec-coder.md'),
        [
          '---',
          'spec_id: spec-coder',
          `owner: ${OWNER}`,
          'name: Coder Agent',
          'role: coder',
          'runtime_id: opencode',
          'sandbox_tier: srt',
          'max_sensitivity: normal',
          'tools:',
          '  - repo_search',
          '  - file_read',
          'updated_at: 2025-06-15T10:00:00.000Z',
          '---',
          '',
          'You are an isolated coder.',
          '',
        ].join('\n'),
        'utf8',
      )

      const bootReport = sync.syncAll()
      assert.equal(bootReport.errors.length, 0)
      assert.equal(bootReport.conflicts.length, 0)
      const coder = store.getAgentSpec('spec-coder')
      assert.ok(coder)
      assert.equal(coder.runtimeId, 'opencode')
      assert.equal(coder.sandboxTier, 'srt')
      assert.equal(coder.systemPrompt, 'You are an isolated coder.')
      assert.deepEqual(coder.tools, ['repo_search', 'file_read'])

      // 2) Invalid sandbox tier for pty/opencode fails closed
      writeFileSync(
        join(agentsDir, 'spec-bad.md'),
        [
          '---',
          'spec_id: spec-bad',
          'runtime_id: pty',
          'sandbox_tier: seatbelt_ro',
          '---',
          'Invalid',
        ].join('\n'),
        'utf8',
      )
      assert.throws(() => sync.syncFileToDb(join(agentsDir, 'spec-bad.md')), AgentSpecValidationError)
      rmSync(join(agentsDir, 'spec-bad.md'))

      // 3) DB -> File sync (UI/Chief define_agent)
      now += 10_000
      store.upsertAgentSpec({
        specId: 'spec-researcher',
        owner: OWNER,
        name: 'Researcher',
        role: 'research',
        runtimeId: 'internal',
        sandboxTier: 'seatbelt_ro',
        systemPrompt: 'Summarize wiki sources.',
        tools: ['query_kb'],
        nowMs: now,
      })
      const dbToFile = sync.syncDbToFile('spec-researcher')
      assert.equal(dbToFile.action, 'db_to_file')
      assert.equal(existsSync(join(agentsDir, 'spec-researcher.md')), true)

      // 4) Concurrent conflict preservation (both DB and file modified since last synced sha256)
      now += 10_000
      store.upsertAgentSpec({
        specId: 'spec-researcher',
        owner: OWNER,
        name: 'Researcher DB Edit',
        role: 'research',
        runtimeId: 'internal',
        sandboxTier: 'seatbelt_ro',
        systemPrompt: 'DB edit prompt.',
        tools: ['query_kb'],
        nowMs: now - 5_000, // older than file edit below
      })
      const fileUpdatedIso = new Date(now).toISOString()
      writeFileSync(
        join(agentsDir, 'spec-researcher.md'),
        [
          '---',
          'spec_id: spec-researcher',
          `owner: ${OWNER}`,
          'name: Researcher File Edit',
          'role: research',
          'runtime_id: internal',
          'sandbox_tier: seatbelt_ro',
          `updated_at: ${fileUpdatedIso}`,
          '---',
          '',
          'File edit prompt.',
        ].join('\n'),
        'utf8',
      )
      const conflictRes = sync.syncFileToDb(join(agentsDir, 'spec-researcher.md'))
      assert.equal(conflictRes.conflict, true)
      assert.equal(conflictRes.winner, 'file')
      assert.ok(conflictRes.conflictPath && existsSync(conflictRes.conflictPath))
      assert.ok(readFileSync(conflictRes.conflictPath!, 'utf8').includes('DB edit prompt.'))
      assert.equal(store.getAgentSpec('spec-researcher')?.systemPrompt, 'File edit prompt.')

      // 5) fs.watch updates DB on file edit and clean delete propagates
      sync.startWatch()
      now += 5_000
      writeFileSync(
        join(agentsDir, 'spec-coder.md'),
        [
          '---',
          'spec_id: spec-coder',
          `owner: ${OWNER}`,
          'name: Coder Watch Updated',
          'role: coder',
          'runtime_id: opencode',
          'sandbox_tier: srt',
          `updated_at: ${new Date(now).toISOString()}`,
          '---',
          '',
          'Updated via fs.watch.',
        ].join('\n'),
        'utf8',
      )
      for (let i = 0; i < 200; i += 1) {
        if (store.getAgentSpec('spec-coder')?.systemPrompt === 'Updated via fs.watch.') break
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.equal(store.getAgentSpec('spec-coder')?.systemPrompt, 'Updated via fs.watch.')

      sync.deleteSpec('spec-coder', { soft: true, nowMs: now + 1_000 })
      assert.equal(existsSync(join(agentsDir, 'spec-coder.md')), false)
      assert.equal(store.getAgentSpec('spec-coder'), null)
      assert.ok(store.getAgentSpec('spec-coder', { includeDeleted: true })?.deletedAt)
    } finally {
      sync.close()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('M1-B: DiffService inspects isolated git worktree diffs, sends line-range notes without clobbering concurrent pending notes, and verifies push snapshots', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aiu-diff-svc-'))
    const repoDir = join(dir, 'repo')
    const db = new DatabaseSync(join(dir, 'harness.sqlite'))
    const git = (args: string[]) =>
      execFileSync('git', ['-C', repoDir, ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        },
      }).trim()

    try {
      mkdirSync(repoDir, { recursive: true })
      git(['init', '-b', 'main'])
      writeFileSync(join(repoDir, 'app.ts'), 'export const a = 1\nexport const b = 2\n', 'utf8')
      git(['add', 'app.ts'])
      git(['commit', '-m', 'init'])
      const mainSha = git(['rev-parse', 'HEAD'])

      git(['checkout', '-b', 'feat/work'])
      writeFileSync(join(repoDir, 'app.ts'), 'export const a = 10\nexport const b = 2\nexport const c = 3\n', 'utf8')
      git(['add', 'app.ts'])
      git(['commit', '-m', 'feat change'])
      const featSha = git(['rev-parse', 'HEAD'])
      // Also add uncommitted edit + untracked file
      writeFileSync(join(repoDir, 'app.ts'), 'export const a = 10\nexport const b = 20\nexport const c = 3\n', 'utf8')
      writeFileSync(join(repoDir, 'new-file.ts'), 'export const x = true\n', 'utf8')

      ensureDynamicHarnessSchema(db)
      const store = new HarnessStore(db)
      store.createRun({ runId: 'run-diff', owner: OWNER, title: 'Diff Test' })
      store.createSession({
        sessionId: 'sess-diff',
        runId: 'run-diff',
        runtimeId: 'internal',
        role: 'coder',
        cwd: repoDir,
        worktreePath: repoDir,
        sandboxTier: 'seatbelt_rw',
        bootEpoch: 'boot-1',
      })

      const diffSvc = new DiffService({ store, nowMs: () => 1_750_000_000_000 })
      const diff = diffSvc.getSessionDiff('sess-diff')
      assert.equal(diff.baseSha, mainSha)
      assert.equal(diff.headSha, featSha)
      assert.equal(diff.branch, 'feat/work')
      assert.ok(diff.unifiedDiff.includes('export const b = 20'))
      assert.ok(diff.unifiedDiff.includes('new-file.ts'))
      assert.deepEqual(diff.files.map(f => f.path), ['app.ts', 'new-file.ts'])

      const note1 = diffSvc.addDiffNote({
        sessionId: 'sess-diff',
        filePath: 'app.ts',
        startLine: 2,
        endLine: 3,
        body: 'Rename b to beta',
        diffIdentity: diff.diffIdentity,
      })
      assert.equal(note1.status, 'pending')

      let steeredPrompt = ''
      let concurrentNoteId = ''
      const sendRes = await diffSvc.sendDiffNotesToAgent('sess-diff', async (_sid, prompt) => {
        steeredPrompt = prompt
        // Simulate concurrent user note added while steer is in flight
        const concurrent = diffSvc.addDiffNote({
          sessionId: 'sess-diff',
          filePath: 'new-file.ts',
          startLine: 1,
          endLine: 1,
          body: 'Add JSDoc comment',
          diffIdentity: diff.diffIdentity,
        })
        concurrentNoteId = concurrent.noteId
      })
      assert.equal(sendRes.sentCount, 1)
      assert.deepEqual(sendRes.noteIds, [note1.noteId])
      assert.ok(steeredPrompt.includes('app.ts:2-3'))
      assert.ok(steeredPrompt.includes('Rename b to beta'))
      assert.equal(store.getDiffNote(note1.noteId)?.status, 'sent')
      assert.equal(store.getDiffNote(concurrentNoteId)?.status, 'pending')

      writeFileSync(join(repoDir, '周报.txt'), 'review me\n')
      assert.ok(diffSvc.getSessionDiff('sess-diff').files.some(f => f.path === '周报.txt'))
      assert.throws(() => diffSvc.addDiffNote({sessionId:'sess-diff', filePath:'app.ts', startLine:2,endLine:2,
        body:'previous revision',diffIdentity:diff.diffIdentity}), /Refresh the diff/)
      await assert.rejects(diffSvc.sendDiffNotesToAgent('sess-diff', () => assert.fail('old note was delivered')), /re-anchor/)
      assert.equal(store.getDiffNote(concurrentNoteId)?.status,'pending')

      // Push snapshot verification: matches expected HEAD + branch, fails on drift
      const okSnap = diffSvc.verifyPushSnapshot(repoDir, featSha, 'feat/work')
      assert.equal(okSnap.ok, true)
      const driftedSha = diffSvc.verifyPushSnapshot(repoDir, mainSha, 'feat/work')
      assert.equal(driftedSha.ok, false)
      assert.equal(driftedSha.reason, 'head_sha_drifted')
      const driftedBranch = diffSvc.verifyPushSnapshot(repoDir, featSha, 'main')
      assert.equal(driftedBranch.ok, false)
      assert.equal(driftedBranch.reason, 'branch_drifted')
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('M3: supports DomainActionIntent across 6 kinds, ChannelWriter previewDiff/redlineCheck/reconcile, isolated business writes, and 6-kind learning_proposals schema', async () => {
    await withTempDbPath(async dbPath => {
      const db = openMigratedDb(dbPath)
      try {
        migrate(db, [policyAndChannelsMigration])
        ensurePolicyAndChannelsSchema(db)
        const store = new OutboundStore(db)
        const breaker = new AutoSendBreaker(db)
        const clock = new VirtualClock(1_760_000_000_000)
        const policyGate = new UnifiedPolicyGate(db, { nowMs: () => clock.now().getTime() })
        const router = new OutboundChannelRouter()
        const { connector } = makeConnector()

        // 1. Canonical 6-kind learning_proposals CHECK constraint in intents.ts DDL
        for (const kind of ['initiative_demotion', 'dream_owner_locked', 'person_merge', 'skill_promote', 'disclosure_rule']) {
          db.prepare(
            'INSERT INTO learning_proposals (proposal_id, owner, kind, scope_key, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          ).run(`prop_${kind}`, OWNER, kind, 'scope', '{}', 1_000)
        }

        // 2. Register ticket_ops ChannelWriter with previewDiff, redlineCheck, write, reconcile
        store.registerChannel({
          channelId: 'ticket_ops',
          packId: 'bytedance',
          kind: 'business',
          displayName: 'Ticket Ops',
          requiresRedlineCheck: true,
        })
        let failNextWrite = false
        let reconciledCount = 0
        router.registerWriter({
          channelId: 'ticket_ops',
          previewDiff(intent) {
            return {
              summary: `Transition ${intent.target} via ${intent.kind}`,
              diff: JSON.stringify(intent.domainIntent ?? intent.payload),
              target: intent.target,
            }
          },
          redlineCheck(intent) {
            const transition = String(intent.domainIntent?.kind === 'ticket.transition'
              ? intent.domainIntent.transition
              : intent.payload?.transition ?? '')
            if (transition === 'force_close_blocked') {
              return { blocked: true, redLines: ['business_write'], reason: 'Blocked force close transition' }
            }
            return { blocked: false, redLines: ['business_write'] }
          },
          async write(intent, grant) {
            if (!grant) return { state: 'denied' }
            if (failNextWrite) throw new Error('transient timeout')
            return { state: 'confirmed', receipt: `ref:bytedance/suite/entity/${intent.target}` }
          },
          async reconcile() {
            reconciledCount += 1
            return { state: 'confirmed', receipt: 'ref:bytedance/suite/entity/reconciled' }
          },
        })

        const gate = new OutboundGate({
          store,
          connector,
          clock,
          breaker,
          policyGate,
          channelRouter: router,
        })

        // 3. Validate all 6 DomainActionIntent kinds
        const domainSamples: DomainActionIntentInput[] = [
          { kind: 'im.message', channel: 'manual', target: DM_CHAT, text: 'hello' },
          { kind: 'calendar.event', channel: 'manual', target: 'cal-1', operation: 'create', title: 'Design Review' },
          { kind: 'doc.patch', channel: 'manual', target: 'doc-1', operation: 'patch', markdown: '## Update' },
          { kind: 'forge.pr', channel: 'github_pr', target: 'org/repo', operation: 'open_pr', repo: 'org/repo', title: 'Fix' },
          { kind: 'ticket.transition', channel: 'ticket_ops', target: 'T-100', system: 'bpm', ticketId: 'T-100', transition: 'approve' },
          { kind: 'mail.send', channel: 'manual', target: 'a@b.com', to: ['a@b.com'], subject: 'Status', body: 'Ready' },
        ]
        for (const d of domainSamples) {
          const parsedDomain = domainActionIntentSchema.parse(d)
          const parsedAction = actionIntentSchema.parse(d)
          assert.equal(parsedAction.domainIntent?.kind, parsedDomain.kind)
        }

        // 4. A typed transition cannot be edited into a message or teach writing style.
        const ticketDraft = await gate.createDraftAsync({
          owner: OWNER,
          initiatedBy: 'owner',
          project: PROJECT,
          sourceRef: 'bpm:T-100',
          target: 'ref:bytedance/suite/entity/T-100',
          domainIntent: {
            kind: 'ticket.transition',
            channel: 'ticket_ops',
            target: 'T-100',
            system: 'bpm',
            ticketId: 'T-100',
            transition: 'approve',
            comment: 'Looks good',
          },
          knowledgeRevisions: ['k@1'],
          audience: [USER_1],
          grantVersion: 'g1',
          provenance: [{ kind: 'entity', ref: 'bpm:T-100', sensitivity: 'normal' }],
        })
        assert.equal(ticketDraft.actionKind, 'business_write')
        assert.equal(ticketDraft.domainIntent?.kind, 'ticket.transition')
        assert.ok(ticketDraft.redLines.some(r => r.code === 'business_write'))

        const previewed = await gate.previewIntent(OWNER, ticketDraft.idempotencyKey)
        assert.equal(previewed.preview?.summary, 'Transition T-100 via ticket.transition')

        assert.equal(ticketDraft.op.kind, 'action')
        assert.equal(ticketDraft.targetKind, 'entity')
        assert.throws(() => gate.editDraft(OWNER, ticketDraft.idempotencyKey, { kind: 'send', text: 'approve' }), OutboundError)
        const approved = await gate.approveAndSubmit(OWNER, ticketDraft.idempotencyKey, {
          draftRevision: 1,
          knowledgeRevisions: ['k@1'],
          audience: [USER_1],
          grantVersion: 'g1',
          acknowledgedRedLines: true,
        })
        assert.equal(approved.state, 'confirmed')
        assert.equal(approved.receipt, 'ref:bytedance/suite/entity/T-100')

        assert.deepEqual(gate.getDraftEditIntakeSignals(OWNER), [])
        assert.deepEqual(policyGate.listLearningSignals(OWNER), [])

        // 5. ChannelWriter.redlineCheck blocks forbidden transitions even if acknowledged
        const blockedDraft = gate.createDraft({
          owner: OWNER,
          initiatedBy: 'owner',
          project: PROJECT,
          sourceRef: 'bpm:T-999',
          target: 'ref:bytedance/suite/conversation/bpm' as Ref,
          targetKind: 'agent',
          domainIntent: {
            kind: 'ticket.transition',
            channel: 'ticket_ops',
            target: 'T-999',
            system: 'bpm',
            ticketId: 'T-999',
            transition: 'force_close_blocked',
          },
          knowledgeRevisions: ['k@1'],
          audience: [USER_1],
          grantVersion: 'g1',
        })
        await assert.rejects(
          () => gate.approveAndSubmit(OWNER, blockedDraft.idempotencyKey, {
            draftRevision: 1,
            knowledgeRevisions: ['k@1'],
            audience: [USER_1],
            grantVersion: 'g1',
            acknowledgedRedLines: true,
          }),
          err => err instanceof OutboundError && err.status === 409 && err.code === 'conflict',
        )

        // 6. ChannelWriter.reconcile executes on write failure
        failNextWrite = true
        const reconcileDraft = gate.createDraft({
          owner: OWNER,
          initiatedBy: 'owner',
          project: PROJECT,
          sourceRef: 'bpm:T-200',
          target: 'ref:bytedance/suite/conversation/bpm' as Ref,
          targetKind: 'agent',
          domainIntent: {
            kind: 'ticket.transition',
            channel: 'ticket_ops',
            target: 'T-200',
            system: 'bpm',
            ticketId: 'T-200',
            transition: 'approve',
          },
          knowledgeRevisions: ['k@1'],
          audience: [USER_1],
          grantVersion: 'g1',
        })
        const reconciledOut = await gate.approveAndSubmit(OWNER, reconcileDraft.idempotencyKey, {
          draftRevision: 1,
          knowledgeRevisions: ['k@1'],
          audience: [USER_1],
          grantVersion: 'g1',
          acknowledgedRedLines: true,
        })
        assert.equal(reconciledOut.state, 'confirmed')
        assert.equal(reconciledCount, 1)
      } finally {
        db.close()
      }
    })
  })
})
