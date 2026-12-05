import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  deskResponse,
  harnessRunsResponse,
  harnessStopRunResponse,
  memoryDreamDiffResponse,
  memoryDreamRevertResponse,
  memoryPauseResponse,
} from '../api-schemas.ts'
import { contractDigest, grantDigest, type EvidenceContract } from '../capability-evidence.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef, type Op, type Ref } from '../domain.ts'
import { createEngine } from '../engine.ts'
import { SqliteVecStore } from '../knowledge/sqlite-vec-store.ts'
import { createCoreMcpServer } from '../mcp/server.ts'
import type { OutboundConnector } from '../outbound/gate.ts'
import { AI_CLONE_SUFFIX } from '../outbound/send-mode.ts'
import { evaluateAntiPingPong } from '../proactivity/anti-pingpong.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import { responsibilityId } from '../storage/responsibilities.ts'
import { Store } from '../storage/store.ts'
import { loopbackClient } from './loopback.ts'

const OWNER = 'owner'
const TENANT = 'synth'
const PROJECT = 'proj_v2'

const ME = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'participant', nativeId: 'owner_01' })
const PEER_A = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'participant', nativeId: 'peer_a' })
const PEER_B = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'participant', nativeId: 'peer_b' })
const PEER_EXT = formatRef({ platform: 'feishu', tenant: 'ext_partner', kind: 'participant', nativeId: 'ext_01' })

const DM_A = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'conversation', nativeId: 'oc_dm_a' })
const DM_B = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'conversation', nativeId: 'oc_dm_b' })
const ROOM_L4 = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'conversation', nativeId: 'oc_room_l4' })
const GRP_A = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'conversation', nativeId: 'oc_grp_a' })

const msgRef = (id: string): Ref => formatRef({ platform: 'feishu', tenant: TENANT, kind: 'message', nativeId: id })
const entRef = (id: string): Ref => formatRef({ platform: 'bytedance', tenant: 'bpm', kind: 'entity', nativeId: id })

function makeMockConnector(prefix: string) {
  let seq = 0
  const calls: Array<{ target: Ref, op: Op, key: string, grant: string }> = []
  const connector: OutboundConnector = {
    async write(target, op, key, grant) {
      seq += 1
      calls.push({ target, op, key, grant })
      return { state: 'confirmed', receipt: msgRef(`${prefix}_${seq}`) }
    },
    async reconcile() {
      return { state: 'unknown' }
    },
  }
  return { connector, calls }
}

describe('personal-agent-v2 E2E Acceptance (C4)', () => {
  it('delivers integrated Phase A + B + C acceptance over loopback :0 createEngine daemon', async t => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'aiu-e2e-v2-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const clock = new VirtualClock('2026-12-05T08:00:00.000Z')
    const nowIso = clock.now().toISOString()
    const nowMs = clock.now().getTime()
    const token = 'e2e-v2-acceptance-token'
    const dbPath = join(dir, 'super-agent.sqlite')
    const brainsDir = join(dir, 'brains')
    const regressionDir = join(dir, 'regressions')

    const manualMock = makeMockConnector('manual')
    const larkCliMock = makeMockConnector('cli_auto')
    const larkxMock = makeMockConnector('larkx_auto')

    const bpmContract: EvidenceContract = {
      entityType: 'bpm.ticket',
      version: '1',
      title: { zh: '工单状态', en: 'Ticket' },
      fields: [{ key: 'status', kind: 'text', label: { zh: '状态', en: 'Status' } }],
    }

    const engine = createEngine({
      connectors: {},
      capabilities: [],
      clock,
      dbPath,
      apiPort: 0,
      knowledge: {
        baseDir: brainsDir,
        regressionDir,
      },
      personalAccess: {
        owner: OWNER,
        token,
        canView: () => true,
      },
      personalWorker: {
        owner: OWNER,
        policy: {
          knowledgeEnabled: true,
          settings: () => ({ version: 'v2', privateEnabled: true }),
          canRead: () => true,
          readSource: async () => null,
        },
        capabilities: [{
          descriptor: {
            name: 'bpm',
            entityTypes: ['bpm.ticket'],
            queries: [],
            evidence: [bpmContract],
          },
          async authorizeEvidence() { return { principal: OWNER, generation: 'g1' } },
          responsibility() { return null },
          async discover() { return [] },
          async get() { throw new Error('unused') },
        }],
        outbound: {
          connector: manualMock.connector,
          larkCliConnector: larkCliMock.connector,
          larkxConnector: larkxMock.connector,
          observeOnly: false,
          grantVersion: 'g1',
          sleep: async () => {},
        },
        chief: {
          model: {
            model: 'Aiden/aiu-gpt-6-astra',
            async turn() {
              return {
                text: 'ok',
                model: 'Aiden/aiu-gpt-6-astra',
                latencyMs: 1,
                usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 },
                toolCalls: [],
              }
            },
          },
          defaultProject: PROJECT,
          streamSensitivity: ref => (ref === ROOM_L4 || ref === entRef('bpm_l4') ? 'l4' : 'normal'),
        },
      },
    })

    const url = await engine.start()
    t.after(() => engine.stop())
    assert.ok(url.startsWith('http://127.0.0.1:'))

    const authHeaders = {
      'X-AIU-Token': token,
      'Content-Type': 'application/json',
    }
    const readHeaders = { 'X-AIU-Token': token }

    // Seed synthetic store fixtures: pending_me, answered_unverified waiting_other, suppressed items,
    // pendingLearning (must NOT pop up in /api/desk), L4 vs normal streams, and auto-silent eligibility.
    const seedStore = new Store(dbPath)
    let waitObId = ''
    try {
      seedStore.directory(DM_A, { ref: DM_A, kind: 'dm', title: 'DM Peer A' }, nowIso)
      seedStore.directory(DM_B, { ref: DM_B, kind: 'dm', title: 'DM Peer B' }, nowIso)
      seedStore.directory(ROOM_L4, { ref: ROOM_L4, kind: 'group', title: 'L4 Confidential Room' }, nowIso)
      seedStore.directory(GRP_A, { ref: GRP_A, kind: 'group', title: 'Project Group A' }, nowIso)

      seedStore.ingest('larkx', {
        id: msgRef('m_norm_1'),
        kind: 'message.created',
        stream: DM_A,
        author: PEER_A,
        authorKind: 'human',
        isSelf: false,
        occurredAt: '2026-12-05T07:10:00.000Z',
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '普通变更单请核对发布窗口' }] }] },
      }, DM_A, false, nowIso, ME)
      seedStore.ingest('larkx', {
        id: msgRef('m_l4_1'),
        kind: 'message.created',
        stream: ROOM_L4,
        author: PEER_A,
        authorKind: 'human',
        isSelf: false,
        occurredAt: '2026-12-05T07:12:00.000Z',
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '高敏秘钥轮换发布窗口核对' }] }] },
      }, ROOM_L4, false, nowIso, ME)

      seedStore.superAgent.bumpContextRev(OWNER, DM_A, msgRef('m_norm_1'), nowMs)
      seedStore.superAgent.bumpContextRev(OWNER, DM_B, msgRef('m_dm_b_1'), nowMs)

      // Seed pending_me candidate
      seedStore.superAgent.upsertCandidate({
        owner: OWNER,
        project: PROJECT,
        tier: 'L1',
        sourceKind: 'recognized_card',
        stream: DM_A,
        anchor: msgRef('m_norm_1'),
        entityKey: entRef('bpm_norm'),
        sender: PEER_A,
        template: 'bpm.ticket',
        title: '核对普通变更发布窗口',
        quote: '请核对发布窗口',
        reason: '紧急待处理',
        confidence: 'high',
        urgency: 'immediate',
        dueAt: '2026-12-05T10:00:00.000Z',
        evidence: [{ kind: 'event', ref: msgRef('m_norm_1') }],
        occurredAt: '2026-12-05T07:10:00.000Z',
        updatedAt: nowMs,
      })

      // Seed suppressed items (L0 + dismissed) -> counted in suppressed_count
      seedStore.superAgent.recordObserve({
        owner: OWNER, project: PROJECT, stream: GRP_A, anchor: msgRef('m_noise_1'),
        kind: 'muted', tier: 'L0', confidence: 'high', urgency: 'fyi', wouldNotify: false,
        sensitivity: 'normal', sensitivityBlocked: false, passthrough: false,
        summary: '', quote: '', reason: 'muted', dueAt: null, entityKey: null,
        model: '', promptVersion: 'owner-chat-v2', occurredAt: nowIso, recordedAt: nowMs,
      })
      seedStore.superAgent.upsertCandidate({
        owner: OWNER, project: PROJECT, tier: 'L3', sourceKind: 'unknown_card', stream: GRP_A,
        anchor: msgRef('m_noise_2'), entityKey: null, sender: PEER_B, template: 'noise_tpl',
        title: '噪音卡片', quote: '', reason: '已忽略', confidence: 'low', urgency: 'fyi',
        dueAt: null, evidence: [], occurredAt: nowIso, updatedAt: nowMs, state: 'dismissed',
      })

      // Seed pendingLearning -> MUST NOT appear as a popup item in /api/desk brief!
      seedStore.superAgent.proposeLearning({
        owner: OWNER,
        section: 'fact',
        project: PROJECT,
        key: 'no_popup_learning',
        proposedValue: 'No per-item popups in v2',
        reason: 'Agent inferred',
        sourceRef: 'agent:e2e',
        origin: 'agent_inferred',
        at: nowMs,
      })

      // Seed waiting_other obligation + answered_unverified image reply wait outcome
      const waitReceipt = {
        contract: contractDigest('bpm', bpmContract),
        grant: grantDigest({ principal: OWNER, generation: 'g1' })!,
        fields: [{ key: 'status', kind: 'text' as const, label: { zh: '状态', en: 'Status' }, value: 'waiting' }],
      }
      const waitRead = seedStore.recordPrivateRead(
        { owner: OWNER, project: PROJECT },
        {
          status: 'ok',
          entityKey: entRef('bpm_wait_img'),
          entityType: 'bpm.ticket',
          observedAt: '2026-12-05T06:00:00.000Z',
          fields: { status: 'waiting' },
          freshness: { maxAgeSec: 3600, swrSec: 600, sieSec: 86400 },
          source: { capability: 'bpm', command: 'get', args: [entRef('bpm_wait_img')] },
        },
        nowIso,
        waitReceipt,
      )
      const waitTicket = seedStore.responsibilities.ticket({ owner: OWNER, project: PROJECT }, 'bpm', entRef('bpm_wait_img'))
      seedStore.responsibilities.record(
        { owner: OWNER, project: PROJECT },
        waitRead,
        waitReceipt,
        {
          phase: 'waiting_other',
          revision: 1,
          policy: 'p1',
          conclusion: '等 peer_a 确认灰度截图',
          category: 'waiting',
        },
        waitTicket,
      )
      waitObId = responsibilityId({ owner: OWNER, project: PROJECT }, 'bpm', entRef('bpm_wait_img'), waitReceipt, 'p1')
      seedStore.replies.recordOutcome(
        OWNER,
        waitObId,
        'req_img_unverified_1',
        'answered_unverified',
        msgRef('m_img_reply_1'),
        '对方发送了纯图片/截图回复，需你确认',
        nowMs,
      )

      // Seed entity records for MCP sensitivity check
      seedStore.record({
        status: 'ok',
        entityKey: entRef('bpm_norm'),
        entityType: 'bpm.ticket',
        observedAt: '2026-12-05T07:00:00.000Z',
        fields: { status: 'open' },
        freshness: { maxAgeSec: 3600, swrSec: 600, sieSec: 86400 },
        source: { capability: 'bpm', command: 'get', args: ['bpm_norm'] },
      }, '2026-12-05T07:00:00.000Z')
      seedStore.record({
        status: 'ok',
        entityKey: entRef('bpm_l4'),
        entityType: 'bpm.ticket',
        observedAt: '2026-12-05T07:00:00.000Z',
        fields: { status: 'secret_l4' },
        freshness: { maxAgeSec: 3600, swrSec: 600, sieSec: 86400 },
        source: { capability: 'bpm', command: 'get', args: ['bpm_l4'] },
      }, '2026-12-05T07:00:00.000Z')

      // Unlock auto-silent eligibility (>=10 unmodified drafts in 14d) for DM_A and DM_B
      for (const stream of [DM_A, DM_B]) {
        for (let i = 0; i < 10; i += 1) {
          seedStore.sendModes.recordPromotionEvent({
            owner: OWNER,
            contactRef: stream,
            category: 'general',
            modified: false,
            at: nowMs - (i + 1) * 60_000,
          })
        }
        seedStore.sendModes.setPolicy({
          owner: OWNER,
          contactRef: stream,
          category: 'general',
          initiative: 'proactive',
          sendMode: 'auto-silent',
          at: nowMs,
        })
      }
    } finally {
      seedStore.close()
    }

    // =========================================================================
    // 1. /api/memory/* (status, pause, worktree dream, diff) + /api/desk shape
    // =========================================================================
    const memStatus0 = await request(`${url}/api/memory/status`, { headers: readHeaders })
    assert.equal(memStatus0.status, 200)
    const status0 = await memStatus0.json() as { paused: boolean, morning_brief: unknown }
    assert.equal(status0.paused, false)
    assert.equal(status0.morning_brief, null)

    const pauseRes = await request(`${url}/api/memory/pause`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ paused: true, reason: 'deep_work' }),
    })
    assert.equal(pauseRes.status, 200)
    assert.equal(memoryPauseResponse.parse(await pauseRes.json()).paused, true)

    const skippedDream = await request(`${url}/api/memory/dream`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        trigger_kind: 'manual',
        pages: [{ slug: 'pages/paused-check', compiledTruth: 'Should be skipped' }],
      }),
    })
    assert.equal(skippedDream.status, 200)
    assert.equal((await skippedDream.json() as { skipped: boolean, reason: string }).reason, 'memory_paused')

    await request(`${url}/api/memory/pause`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ paused: false, reason: 'resume_dream' }),
    })

    const dreamRes = await request(`${url}/api/memory/dream`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        trigger_kind: 'nightly',
        brain: 'work',
        pages: [
          {
            slug: 'pages/rollout-playbook',
            title: 'Rollout Playbook',
            compiledTruth: 'Verify staging metrics before canary.',
            timelineEntry: 'Nightly consolidation from postmortem',
          },
          {
            slug: 'pages/oncall-checklist',
            title: 'Oncall Checklist',
            compiledTruth: 'Check error budget dashboard first.',
            timelineEntry: 'Nightly consolidation',
          },
        ],
      }),
    })
    assert.equal(dreamRes.status, 200)
    const dreamJson = await dreamRes.json() as {
      skipped: boolean
      brief_line: string
      dream_run: { dreamId: string, status: string, pagesUpdated: number }
    }
    assert.equal(dreamJson.skipped, false)
    assert.equal(dreamJson.dream_run.status, 'committed')
    assert.equal(dreamJson.dream_run.pagesUpdated, 2)
    assert.equal(dreamJson.brief_line, '昨晚自动更新了 2 页，查看 diff / 一键撤销 (git revert)')
    const dreamId = dreamJson.dream_run.dreamId

    const diffRes = await request(`${url}/api/memory/dream/${encodeURIComponent(dreamId)}/diff`, { headers: readHeaders })
    assert.equal(diffRes.status, 200)
    const diffJson = memoryDreamDiffResponse.parse(await diffRes.json())
    assert.ok(diffJson.files_changed.includes('pages/rollout-playbook.md'))
    assert.match(diffJson.diff, /Verify staging metrics before canary/)

    // GET /api/desk strictly { pending_me, waiting_other, brief, suppressed_count }
    const deskRes = await request(`${url}/api/desk`, { headers: readHeaders })
    assert.equal(deskRes.status, 200)
    const deskRaw = await deskRes.text()
    const desk = deskResponse.parse(JSON.parse(deskRaw))
    assert.deepEqual(Object.keys(desk).sort(), ['brief', 'pending_me', 'suppressed_count', 'waiting_other'])
    assert.equal(/\b[LT][0-3]\b/.test(deskRaw), false, `Forbidden L0-L3/T0-T3 token leaked in /api/desk: ${deskRaw}`)
    assert.equal(desk.brief.some(item => item.kind === 'learning'), false, 'pendingLearnings popup must not appear in /api/desk')

    const dreamBriefItem = desk.brief.find(item => item.kind === 'dream' && item.id === dreamId)
    assert.ok(dreamBriefItem)
    assert.equal(dreamBriefItem.title, '昨晚自动更新了 2 页，查看 diff / 一键撤销 (git revert)')

    assert.equal(desk.pending_me.length, 1)
    assert.equal(desk.pending_me[0]?.stream, DM_A)

    const imgWaitCard = desk.waiting_other.find(c => c.id === waitObId)
    assert.ok(imgWaitCard)
    assert.equal(imgWaitCard.state, 'answered_unverified')
    assert.equal(imgWaitCard.replyStatus, 'answered_unverified')
    assert.equal(imgWaitCard.unverifiedReplyRef, msgRef('m_img_reply_1'))
    assert.equal(desk.suppressed_count, 2)

    // Revert dream -> git revert + regression eval sample generated
    const revertRes = await request(`${url}/api/memory/dream/${encodeURIComponent(dreamId)}/revert`, {
      method: 'POST',
      headers: readHeaders,
    })
    assert.equal(revertRes.status, 200)
    const revertJson = memoryDreamRevertResponse.parse(await revertRes.json())
    assert.equal(revertJson.dream_id, dreamId)
    assert.equal(revertJson.status, 'manual_reverted')
    assert.equal(existsSync(revertJson.regression_sample_path), true)
    const regSample = JSON.parse(readFileSync(revertJson.regression_sample_path, 'utf8')) as {
      dreamId: string
      expectedBehavior: string
    }
    assert.equal(regSample.dreamId, dreamId)
    assert.equal(regSample.expectedBehavior, 'must_not_reintroduce_reverted_consolidation')

    // Loophole 6: DualBrainKB physical isolation (private-brain vs work-brain)
    const dualBrain = engine.dualBrain()!
    assert.ok(dualBrain)
    assert.notEqual(dualBrain.privateAdapter.dbPath, dualBrain.workAdapter.dbPath)
    assert.throws(
      () => new SqliteVecStore({ brain: 'work', dbPath: dualBrain.privateAdapter.dbPath }),
      /Brain isolation violation/i,
    )
    await dualBrain.writePage({
      brain: 'private',
      slug: 'notes/l4-private',
      title: 'Private L4 Note',
      compiledTruth: 'Confidential private calibration note.',
      sensitivity: 'l4',
      trustTag: 'owner_verified',
    })
    const extKbSearch = await dualBrain.search({
      query: 'Confidential private calibration',
      caller: 'external',
      maxSensitivity: 'normal',
    })
    assert.deepEqual(extKbSearch.brainsQueried, ['work'])
    assert.equal(extKbSearch.hits.some(h => h.brain === 'private'), false)

    // =========================================================================
    // 2. Outbound Drafts, Fail-Closed R1-R6, Loophole 5, 2-Send Breaker & Anti-Ping-Pong
    // =========================================================================
    // 2a. Fail-closed R1-R6 via POST /api/drafts + POST /api/intents/:key/approve
    const redLineDraftRes = await request(`${url}/api/drafts`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        project: PROJECT,
        sourceRef: msgRef('m_src_rl'),
        target: GRP_A,
        targetKind: 'group',
        op: { kind: 'send', text: '我承诺明天 18:00 前上线发布 @all' },
        knowledgeRevisions: ['kr_1'],
        audience: [PEER_A, PEER_EXT],
        externalMembers: [PEER_EXT],
        ownerTenant: TENANT,
        actionKind: 'business_write',
        grantVersion: 'g1',
        // Omit provenance & ownerHasSentToTarget -> fail-closed R1 (unknown) + R4 (first_contact)
      }),
    })
    assert.equal(redLineDraftRes.status, 201)
    const redLineDraft = await redLineDraftRes.json() as {
      intent: { idempotencyKey: string, draftRevision: number }
      redLines: Array<{ code: string }>
      sendMode: string
    }
    const redLineCodes = new Set(redLineDraft.redLines.map(r => r.code))
    assert.equal(redLineDraft.sendMode, 'default')
    assert.ok(redLineCodes.has('sensitive_disclosure'), 'R1 missing provenance must fail closed')
    assert.ok(redLineCodes.has('business_write'), 'R2 business_write must trigger')
    assert.ok(redLineCodes.has('first_contact'), 'R4 missing ownerHasSentToTarget must fail closed')
    assert.ok(redLineCodes.has('commitment'), 'R5 ETA/date commitment must trigger')
    assert.ok(redLineCodes.has('large_audience'), 'R6 @all / external must trigger')

    // Verify R3 (git_push_or_mr) red line via POST /api/drafts
    const r3DraftRes = await request(`${url}/api/drafts`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        project: PROJECT,
        sourceRef: msgRef('m_src_r3'),
        target: DM_A,
        targetKind: 'dm',
        op: { kind: 'send', text: '发起 git push 与 MR 合并请求。' },
        knowledgeRevisions: ['kr_1'],
        audience: [PEER_A],
        provenance: [{ kind: 'conversation', ref: DM_A, sensitivity: 'normal' }],
        ownerHasSentToTarget: true,
        actionKind: 'git_push_or_mr',
        grantVersion: 'g1',
      }),
    })
    assert.equal(r3DraftRes.status, 201)
    const r3Draft = await r3DraftRes.json() as { redLines: Array<{ code: string }> }
    assert.ok(r3Draft.redLines.some(r => r.code === 'git_push_or_mr'), 'R3 git_push_or_mr must trigger')

    // Approve without acknowledging red lines -> blocked (409)
    const unackApprove = await request(`${url}/api/intents/${encodeURIComponent(redLineDraft.intent.idempotencyKey)}/approve`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        draftRevision: redLineDraft.intent.draftRevision,
        knowledgeRevisions: ['kr_1'],
        audience: [PEER_A, PEER_EXT],
        grantVersion: 'g1',
        acknowledgedRedLines: false,
      }),
    })
    assert.equal(unackApprove.status, 409)

    // 2b. Loophole 5: agent_dreamed trust tag downgrades auto-silent -> default via POST /api/drafts
    const l5DraftRes = await request(`${url}/api/drafts`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        project: PROJECT,
        sourceRef: msgRef('m_norm_1'),
        target: DM_A,
        targetKind: 'dm',
        op: { kind: 'send', text: '同步一下发布窗口状态。' },
        knowledgeRevisions: ['kr_1'],
        audience: [PEER_A],
        provenance: [{ kind: 'conversation', ref: DM_A, sensitivity: 'normal' }],
        ownerHasSentToTarget: true,
        contactRef: DM_A,
        category: 'general',
        requestedSendMode: 'auto-silent',
        memoryTrustTags: ['agent_dreamed'],
        grantVersion: 'g1',
      }),
    })
    assert.equal(l5DraftRes.status, 201)
    const l5Draft = await l5DraftRes.json() as {
      sendMode: string
      transportPlan: { effectiveSendMode: string, requiresHumanApproval: boolean, downgradedReason?: string }
    }
    assert.equal(l5Draft.sendMode, 'default')
    assert.equal(l5Draft.transportPlan.effectiveSendMode, 'default')
    assert.equal(l5Draft.transportPlan.requiresHumanApproval, true)
    assert.equal(l5Draft.transportPlan.downgradedReason, 'unverified_memory_trust')

    // Approve & submit manual confirmed send (uses manualMock, no AI suffix)
    const l5Intent = (await (await request(`${url}/api/intents/${encodeURIComponent((await (await request(`${url}/api/drafts`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        project: PROJECT,
        sourceRef: msgRef('m_manual_1'),
        target: DM_A,
        targetKind: 'dm',
        op: { kind: 'send', text: '人工确认后发送这条消息。' },
        knowledgeRevisions: ['kr_1'],
        audience: [PEER_A],
        provenance: [{ kind: 'conversation', ref: DM_A, sensitivity: 'normal' }],
        ownerHasSentToTarget: true,
        grantVersion: 'g1',
      }),
    })).json() as { intent: { idempotencyKey: string } }).intent.idempotencyKey)}/approve`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        draftRevision: 1,
        knowledgeRevisions: ['kr_1'],
        audience: [PEER_A],
        grantVersion: 'g1',
        acknowledgedRedLines: true,
      }),
    })).json()) as { state: string }
    assert.equal(l5Intent.state, 'confirmed')
    assert.equal(manualMock.calls.length, 1)

    // 2c. (owner, stream) 2-send breaker + 1-hop anti-ping-pong (〔AI分身〕) via OutboundGate
    const gate = engine.outboundGate()!
    assert.ok(gate)

    // Two auto-silent sends on DM_A succeed via lark-cli default connector and append 〔AI分身〕
    for (let i = 1; i <= 2; i += 1) {
      const autoRes = await gate.executeAutoSend({
        owner: OWNER,
        initiatedBy: 'agent',
        project: PROJECT,
        sourceRef: msgRef(`m_auto_a_${i}`),
        target: DM_A,
        targetKind: 'dm',
        op: { kind: 'send', text: `自动跟进状态 #${i}` },
        knowledgeRevisions: ['kr_1'],
        audience: [PEER_A],
        provenance: [{ kind: 'conversation', ref: DM_A, sensitivity: 'normal' }],
        ownerHasSentToTarget: true,
        contactRef: DM_A,
        category: 'general',
        grantVersion: 'g1',
      })
      assert.equal(autoRes.executed, true)
      assert.equal(autoRes.intent.state, 'confirmed')
      assert.equal(autoRes.transportPlan.channel, 'lark_cli_auto')
      assert.equal(autoRes.transportPlan.appendAiCloneSuffix, true)
    }
    assert.equal(larkCliMock.calls.length, 2)
    assert.equal(larkxMock.calls.length, 0)
    assert.ok(
      larkCliMock.calls.every(c => (c.op.kind === 'send' || c.op.kind === 'reply') && c.op.text.endsWith(AI_CLONE_SUFFIX)),
      'Every auto-silent send via lark-cli must carry 〔AI分身〕 suffix',
    )

    // 3rd auto-send on DM_A is tripped by (owner, DM_A) 2-send breaker -> downgraded to default
    const trippedA = await gate.executeAutoSend({
      owner: OWNER,
      initiatedBy: 'agent',
      project: PROJECT,
      sourceRef: msgRef('m_auto_a_3'),
      target: DM_A,
      targetKind: 'dm',
      op: { kind: 'send', text: '第三条自动消息应被熔断' },
      knowledgeRevisions: ['kr_1'],
      audience: [PEER_A],
      provenance: [{ kind: 'conversation', ref: DM_A, sensitivity: 'normal' }],
      ownerHasSentToTarget: true,
      contactRef: DM_A,
      category: 'general',
      grantVersion: 'g1',
    })
    assert.equal(trippedA.executed, false)
    assert.equal(trippedA.transportPlan.effectiveSendMode, 'default')
    assert.equal(trippedA.transportPlan.requiresHumanApproval, true)

    // Independent stream DM_B is NOT affected by DM_A's breaker!
    const okB = await gate.executeAutoSend({
      owner: OWNER,
      initiatedBy: 'agent',
      project: PROJECT,
      sourceRef: msgRef('m_auto_b_1'),
      target: DM_B,
      targetKind: 'dm',
      op: { kind: 'send', text: 'DM_B 独立流可自动发送' },
      knowledgeRevisions: ['kr_1'],
      audience: [PEER_B],
      provenance: [{ kind: 'conversation', ref: DM_B, sensitivity: 'normal' }],
      ownerHasSentToTarget: true,
      contactRef: DM_B,
      category: 'general',
      grantVersion: 'g1',
    })
    assert.equal(okB.executed, true)

    // 1-hop anti-ping-pong: incoming message bearing 〔AI分身〕 is blocked from auto-reply & intake
    const antiRes = evaluateAntiPingPong({
      owner: OWNER,
      stream: DM_B,
      messageId: msgRef('m_peer_ai_1'),
      authorKind: 'human',
      text: `收到，我会跟进 ${AI_CLONE_SUFFIX}`,
      nowMs,
    })
    assert.equal(antiRes.allowIntake, false)
    assert.equal(antiRes.allowAutoReply, false)
    assert.equal(antiRes.reason, 'ai_avatar_marker')

    const antiAutoSend = await gate.executeAutoSend({
      owner: OWNER,
      initiatedBy: 'agent',
      project: PROJECT,
      sourceRef: msgRef('m_peer_ai_2'),
      target: DM_B,
      targetKind: 'dm',
      op: { kind: 'send', text: '回复对方 AI 分身' },
      knowledgeRevisions: ['kr_1'],
      audience: [PEER_B],
      provenance: [{ kind: 'conversation', ref: DM_B, sensitivity: 'normal' }],
      ownerHasSentToTarget: true,
      contactRef: DM_B,
      category: 'general',
      grantVersion: 'g1',
      inboundText: `对方自动回复 ${AI_CLONE_SUFFIX}`,
    })
    assert.equal(antiAutoSend.executed, false)
    assert.equal(antiAutoSend.transportPlan.effectiveSendMode, 'default')
    assert.equal(antiAutoSend.transportPlan.downgradedReason, 'anti_pingpong_ai_avatar_marker')

    // =========================================================================
    // 3. /api/harness/* (runs, specs, + Add Agent, steer, model Loophole 1, stop)
    // =========================================================================
    const specRes = await request(`${url}/api/harness/specs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        spec_id: 'spec_e2e_worker',
        name: 'E2E Reviewer',
        role: 'reviewer',
        runtime_id: 'internal',
        model: 'aiden/aiu-gpt-6',
        sandbox_tier: 'seatbelt_ro',
        max_sensitivity: 'normal',
        system_prompt: 'Inspect diff and post findings.',
        tools: ['read_board', 'post_board'],
      }),
    })
    assert.equal(specRes.status, 200)

    const runRes = await request(`${url}/api/harness/runs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        title: 'E2E Verification Run',
        goal: 'Validate dynamic harness lifecycle',
        originStream: DM_A,
        originRef: msgRef('m_norm_1'),
      }),
    })
    assert.equal(runRes.status, 200)
    const runJson = await runRes.json() as { run: { runId: string, state: string, outboxFrozen: boolean } }
    const runId = runJson.run.runId
    assert.equal(runJson.run.state, 'running')
    assert.equal(runJson.run.outboxFrozen, false)

    const addAgentRes = await request(`${url}/api/harness/runs/${encodeURIComponent(runId)}/agents`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        spec_id: 'spec_e2e_worker',
        source: 'owner_ui',
        workspace_mode: 'inherit',
      }),
    })
    assert.equal(addAgentRes.status, 200)
    const addAgentJson = await addAgentRes.json() as { session: { sessionId: string, state: string } }
    const sessionId = addAgentJson.session.sessionId
    assert.equal(addAgentJson.session.state, 'running')

    const runsListRes = await request(`${url}/api/harness/runs`, { headers: readHeaders })
    assert.equal(runsListRes.status, 200)
    const runsList = harnessRunsResponse.parse(await runsListRes.json())
    assert.equal(runsList.runs.length, 1)
    assert.equal(runsList.sessions.length, 1)
    assert.equal(runsList.specs.length, 1)

    const steerRes = await request(`${url}/api/harness/sessions/${encodeURIComponent(sessionId)}/steer`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ message: 'Check L4 taint boundary', action: 'steer' }),
    })
    assert.equal(steerRes.status, 200)

    // Switch normal session to external model -> 200 OK
    const switchOkRes = await request(`${url}/api/harness/sessions/${encodeURIComponent(sessionId)}/model`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ model: 'openai/gpt-5' }),
    })
    assert.equal(switchOkRes.status, 200)

    // Loophole 1: L4-tainted session switching to external model -> 403 taint_violation
    const l4Spawn = await engine.harness()!.spawn({
      runId,
      mode: 'single',
      source: 'owner_ui',
      runtimeId: 'internal',
      model: 'aiden/aiu-gpt-6',
      maxSensitivity: 'l4',
      taintTags: ['l4'],
    })
    const l4SessionId = l4Spawn.sessions[0]!.sessionId
    const switchL4Res = await request(`${url}/api/harness/sessions/${encodeURIComponent(l4SessionId)}/model`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ model: 'openai/gpt-5' }),
    })
    assert.equal(switchL4Res.status, 403)
    const switchL4Err = await switchL4Res.json() as { code: string, loophole: string }
    assert.equal(switchL4Err.code, 'taint_violation')
    assert.equal(switchL4Err.loophole, 'L1')

    // Stop run -> outbox_frozen: true & stopped
    const stopRes = await request(`${url}/api/harness/runs/${encodeURIComponent(runId)}/stop`, {
      method: 'POST',
      headers: readHeaders,
    })
    assert.equal(stopRes.status, 200)
    const stopJson = harnessStopRunResponse.parse(await stopRes.json())
    assert.equal(stopJson.outbox_frozen, true)
    assert.equal((stopJson.run as { state: string }).state, 'stopped')

    // =========================================================================
    // 4. RuntimeRegistry (codex, claude, acp, pty, microvm graceful degradation)
    // =========================================================================
    const registry = engine.runtimeRegistry()!
    assert.ok(registry)
    for (const id of ['codex', 'claude', 'acp', 'pty', 'microvm']) {
      assert.equal(registry.has(id), true, `RuntimeRegistry missing ${id}`)
    }

    // Never allow nested srt on codex or claude
    await assert.rejects(
      () => registry.require('codex').probe({ cwd: dir, sandboxTier: 'srt' }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'nested_sandbox_forbidden',
    )
    await assert.rejects(
      () => registry.require('claude').probe({ cwd: dir, sandboxTier: 'srt' }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'nested_sandbox_forbidden',
    )

    // Pty & microvm degrade fail-closed when srt / container CLI are absent on PATH
    const emptyPathEnv = { PATH: '' }
    const ptyProbe = await registry.require('pty').probe({ cwd: dir, env: emptyPathEnv })
    assert.equal(ptyProbe.available, false)
    assert.ok(ptyProbe.missingDependencies?.includes('srt'))

    const microvmProbe = await registry.require('microvm').probe({ cwd: dir, env: emptyPathEnv })
    assert.equal(microvmProbe.available, false)
    assert.ok(microvmProbe.missingDependencies?.includes('container'))

    // =========================================================================
    // 5. Local MCP Server (maxSensitivity='normal' blocks 'l4', 'agent_inferred' provenance)
    // =========================================================================
    const mcpSeed = new Store(dbPath)
    t.after(() => mcpSeed.close())
    const mcpServer = createCoreMcpServer({
      owner: OWNER,
      store: mcpSeed,
      clock,
      outboundGate: gate,
      defaultProject: PROJECT,
      streamSensitivity: ref => (ref === ROOM_L4 || ref === entRef('bpm_l4') ? 'l4' : 'normal'),
      // Omit maxSensitivity & origin to verify safe defaults ('normal' & 'agent_inferred')
    })
    assert.equal(mcpServer.context.maxSensitivity, 'normal')
    assert.equal(mcpServer.context.origin, 'agent_inferred')

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const mcpClient = new Client({ name: 'e2e-mcp-client', version: '1.0.0' })
    await mcpServer.connect(serverTransport)
    await mcpClient.connect(clientTransport)
    t.after(async () => {
      await mcpClient.close()
      await mcpServer.close()
    })

    const mcpTools = await mcpClient.listTools()
    assert.equal(mcpTools.tools.length, 6)

    // Blocks L4 stream search & entity status
    const mcpSearchL4 = await mcpClient.callTool({ name: 'search_events', arguments: { query: '发布', stream: ROOM_L4 } })
    const mcpSearchL4Json = JSON.parse((mcpSearchL4.content as Array<{ text: string }>)[0]!.text) as { blocked?: boolean }
    assert.equal(mcpSearchL4Json.blocked, true)

    const mcpEntL4 = await mcpClient.callTool({ name: 'get_entity_status', arguments: { entityKey: entRef('bpm_l4') } })
    const mcpEntL4Json = JSON.parse((mcpEntL4.content as Array<{ text: string }>)[0]!.text) as { blocked?: boolean }
    assert.equal(mcpEntL4Json.blocked, true)

    // manage_memory stamps origin='agent_inferred' into review_learnings
    const mcpMem = await mcpClient.callTool({
      name: 'manage_memory',
      arguments: {
        action: 'write',
        section: 'fact',
        project: PROJECT,
        key: 'e2e_mcp_fact',
        value: 'Recorded via MCP tool',
      },
    })
    const mcpMemJson = JSON.parse((mcpMem.content as Array<{ text: string }>)[0]!.text) as {
      ok: boolean
      mode: string
      proposal?: { origin: string }
    }
    assert.equal(mcpMemJson.ok, true)
    assert.equal(mcpMemJson.mode, 'queued_for_review')
    assert.equal(mcpMemJson.proposal?.origin, 'agent_inferred')

    // create_draft via MCP creates draft pending approval (never auto-sends)
    const mcpDraft = await mcpClient.callTool({
      name: 'create_draft',
      arguments: {
        target: DM_B,
        targetKind: 'dm',
        text: '来自 MCP 的草稿消息',
        sourceRef: msgRef('m_norm_1'),
        audience: [PEER_B],
        ownerHasSentToTarget: true,
      },
    })
    const mcpDraftJson = JSON.parse((mcpDraft.content as Array<{ text: string }>)[0]!.text) as {
      ok: boolean
      state: string
      requiresApproval: boolean
      sent: boolean
      origin: string
      sendMode: string
    }
    assert.equal(mcpDraftJson.ok, true)
    assert.equal(mcpDraftJson.state, 'draft')
    assert.equal(mcpDraftJson.requiresApproval, true)
    assert.equal(mcpDraftJson.sent, false)
    assert.equal(mcpDraftJson.origin, 'agent_inferred')
    assert.equal(mcpDraftJson.sendMode, 'default')
  })
})
