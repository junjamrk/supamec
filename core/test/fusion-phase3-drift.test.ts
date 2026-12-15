import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { PerceptionEngine } from '../perception/engine.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef, type Ref } from '../domain.ts'
import {
  isPublicSafeStyleRule,
  learnStyleFromCorrection,
} from '../knowledge/curator/style-learner.ts'
import { ClaimsStore } from '../knowledge/claims-store.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { AhoCorasickMatcher, scanOutboundDrift } from '../outbound/drift-guard.ts'
import { OutboundGate, type DraftEditIntakeSignal, type OutboundConnector } from '../outbound/gate.ts'
import { handleOutboundRoute, type OutboundAccess } from '../outbound/http.ts'
import { OutboundError, ensurePolicyAndChannelsSchema, policyAndChannelsMigration } from '../outbound/intents.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { AI_AVATAR_MARKER } from '../proactivity/anti-pingpong.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { migrate } from '../storage/migrate.ts'
import { Store } from '../storage/store.ts'
import { loopbackClient } from './loopback.ts'

const OWNER = 'owner'
const PROJECT = 'proj-drift'
const DM_CHAT = formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_dm_1' }) as Ref
const GROUP_CHAT = formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_grp_1' }) as Ref
const USER_1 = formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'ou_1' }) as Ref
const MSG_RECEIPT = formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'om_rcpt_1' }) as Ref

function setupStore(t: { after: (fn: () => void) => void }, prefix = 'phase3-drift-'): { dir: string; store: Store; db: DatabaseSync } {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  return { dir, store, db: store.rawDb }
}

function makeConnector(): { connector: OutboundConnector; writes: Array<{ target: Ref; text: string }> } {
  const writes: Array<{ target: Ref; text: string }> = []
  const connector: OutboundConnector = {
    async write(target, op) {
      writes.push({ target, text: op.kind === 'send' || op.kind === 'reply' || op.kind === 'edit' ? op.text : '' })
      return { state: 'confirmed', receipt: MSG_RECEIPT }
    },
    async reconcile() {
      return { state: 'confirmed', receipt: MSG_RECEIPT }
    },
  }
  return { connector, writes }
}

function seedSituation(
  db: DatabaseSync,
  opts: { situationId: string; owner: string; title: string; firstSeenAt: number; lastActivityAt: number },
): void {
  db.prepare(`
    INSERT INTO situations (
      situation_id, owner, brain, title, lifecycle, synthesized_context, context_revision,
      max_sensitivity, first_seen_at, last_activity_at
    ) VALUES (?, ?, 'work', ?, 'active', '', 1, 'normal', ?, ?)
  `).run(opts.situationId, opts.owner, opts.title, opts.firstSeenAt, opts.lastActivityAt)
}

describe('Phase 3 M3.3: Outbound Drift Guard, previewDiff & Style/Attribution Intake', () => {
  it('1. AhoCorasickMatcher & scanOutboundDrift scan superseded situation_claims and kb_claims accurately', (t) => {
    const { store, db } = setupStore(t)
    const engine = new PerceptionEngine({ db, defaultOwner: OWNER })
    t.after(() => engine.close())
    const claims = new ClaimsStore(db, () => 1_760_000_000_000)

    // Pure Aho-Corasick multi-pattern test with overlapping CJK + ASCII patterns
    const ac = new AhoCorasickMatcher<string>()
    ac.addPattern('14:00 发布', 'p1')
    ac.addPattern('发布', 'p2')
    ac.addPattern('v1 数据表', 'p3')
    ac.addPattern('Friday 2pm', 'p4')
    const hits = ac.search('请按 V1 数据表 在 friday 2pm 或 14:00 发布。')
    assert.deepEqual(
      hits.map(h => h.payload).sort(),
      ['p1', 'p2', 'p3', 'p4'],
    )

    // Seed situation_claims: A -> B -> C multi-hop under sit_alpha, plus another situation sit_beta
    const t1 = 1_760_000_000_000
    const t2 = 1_760_000_100_000
    const t3 = 1_760_000_200_000
    seedSituation(db, {
      situationId: 'sit_alpha',
      owner: OWNER,
      title: 'Release A',
      firstSeenAt: t1,
      lastActivityAt: t3,
    })
    seedSituation(db, {
      situationId: 'sit_beta',
      owner: OWNER,
      title: 'Release B',
      firstSeenAt: t1,
      lastActivityAt: t3,
    })

    engine.graph.claims.reconcile({
      owner: OWNER,
      situationId: 'sit_alpha',
      subjectId: 'release_a',
      predicate: 'decision',
      topicKey: 'release_a.window',
      value: 'v1 数据表 (14:00 发布)',
      trustTag: 'owner_verified',
      audienceScope: `group:${GROUP_CHAT}`,
      occurredAtMs: t1,
      recordedAtMs: t1,
      sourceRef: 'feishu:oc_1/om_1',
    })
    engine.graph.claims.reconcile({
      owner: OWNER,
      situationId: 'sit_alpha',
      subjectId: 'release_a',
      predicate: 'decision',
      topicKey: 'release_a.window',
      value: 'v1.5 数据表 (15:00 发布)',
      trustTag: 'owner_verified',
      audienceScope: `group:${GROUP_CHAT}`,
      occurredAtMs: t2,
      recordedAtMs: t2,
      sourceRef: 'feishu:oc_1/om_2',
    })
    engine.graph.claims.reconcile({
      owner: OWNER,
      situationId: 'sit_alpha',
      subjectId: 'release_a',
      predicate: 'decision',
      topicKey: 'release_a.window',
      value: 'v2 数据表 (16:30 灰度发布)',
      trustTag: 'owner_verified',
      audienceScope: `group:${GROUP_CHAT}`,
      occurredAtMs: t3,
      recordedAtMs: t3,
      sourceRef: 'feishu:oc_1/om_3',
    })

    // sit_beta has a different newValue for a similar old phrase to test situationId priority
    engine.graph.claims.reconcile({
      owner: OWNER,
      situationId: 'sit_beta',
      subjectId: 'release_b',
      predicate: 'decision',
      topicKey: 'release_b.window',
      value: 'v1 数据表 (14:00 发布)',
      trustTag: 'owner_verified',
      audienceScope: `group:${GROUP_CHAT}`,
      occurredAtMs: t1,
      recordedAtMs: t1,
      sourceRef: 'feishu:oc_2/om_1',
    })
    engine.graph.claims.reconcile({
      owner: OWNER,
      situationId: 'sit_beta',
      subjectId: 'release_b',
      predicate: 'decision',
      topicKey: 'release_b.window',
      value: 'beta-v3 (18:00 发布)',
      trustTag: 'owner_verified',
      audienceScope: `group:${GROUP_CHAT}`,
      occurredAtMs: t3,
      recordedAtMs: t3,
      sourceRef: 'feishu:oc_2/om_2',
    })

    // Multi-hop A -> B -> C resolves to C under sit_alpha
    const warnAlpha = scanOutboundDrift({
      db,
      owner: OWNER,
      text: '大家按 v1 数据表 (14:00 发布) 准备上线。',
      situationId: 'sit_alpha',
      nowMs: t3 + 1000,
    })
    assert.ok(warnAlpha)
    assert.equal(warnAlpha.oldValue, 'v1 数据表 (14:00 发布)')
    assert.equal(warnAlpha.newValue, 'v2 数据表 (16:30 灰度发布)')
    assert.equal(warnAlpha.newSourceRef, 'feishu:oc_1/om_3')
    assert.equal(warnAlpha.topicKey, 'release_a.window')
    assert.equal(warnAlpha.decidedAt, new Date(t3).toISOString())

    // Same draft text under sit_beta selects sit_beta's active replacement
    const warnBeta = scanOutboundDrift({
      db,
      owner: OWNER,
      text: '大家按 v1 数据表 (14:00 发布) 准备上线。',
      situationId: 'sit_beta',
      nowMs: t3 + 1000,
    })
    assert.ok(warnBeta)
    assert.equal(warnBeta.newValue, 'beta-v3 (18:00 发布)')
    assert.equal(warnBeta.topicKey, 'release_b.window')

    // Draft already using the new value does NOT trigger driftWarning
    const cleanWarn = scanOutboundDrift({
      db,
      owner: OWNER,
      text: '大家按 v2 数据表 (16:30 灰度发布) 执行。',
      situationId: 'sit_alpha',
      nowMs: t3 + 1000,
    })
    assert.equal(cleanWarn, undefined)

    // Substring false-positive guard: oldValue='v1' -> newValue='v10' should not trigger on text containing 'v10'
    claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'api-schema',
      predicate: 'decision',
      qualifier: 'schema.version',
      value: 'v1',
      trustTag: 'owner_verified',
      sourceRef: 'doc:schema@1',
      occurredAt: '2026-12-01T00:00:00.000Z',
      recordedAt: '2026-12-01T00:00:00.000Z',
    })
    claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'api-schema',
      predicate: 'decision',
      qualifier: 'schema.version',
      value: 'v10',
      trustTag: 'owner_verified',
      sourceRef: 'doc:schema@10',
      occurredAt: '2026-12-02T00:00:00.000Z',
      recordedAt: '2026-12-02T00:00:00.000Z',
    })
    assert.equal(
      scanOutboundDrift({ db, owner: OWNER, text: 'Please migrate clients to v10 today.' }),
      undefined,
    )
    const kbWarn = scanOutboundDrift({ db, owner: OWNER, text: 'Please keep clients on v1 for now.' })
    assert.ok(kbWarn)
    assert.equal(kbWarn.oldValue, 'v1')
    assert.equal(kbWarn.newValue, 'v10')
    assert.equal(kbWarn.topicKey, 'schema.version')
    assert.equal(kbWarn.newSourceRef, 'doc:schema@10')
    assert.equal(kbWarn.decidedAt, '2026-12-02T00:00:00.000Z')
    void store
  })

  it('2. OutboundGate.createDraft, previewDiff, and HTTP /api/drafts + /api/intents/:key/preview emit driftWarning without mutating draft text', async (t) => {
    const { store, db } = setupStore(t)
    migrate(db, [policyAndChannelsMigration])
    ensurePolicyAndChannelsSchema(db)
    const engine = new PerceptionEngine({ db, defaultOwner: OWNER })
    t.after(() => engine.close())

    const t1 = 1_760_100_000_000
    const t2 = 1_760_100_060_000
    seedSituation(db, {
      situationId: 'sit_canary',
      owner: OWNER,
      title: 'Canary Window',
      firstSeenAt: t1,
      lastActivityAt: t2,
    })
    engine.graph.claims.reconcile({
      owner: OWNER,
      situationId: 'sit_canary',
      subjectId: 'canary',
      predicate: 'decision',
      topicKey: 'canary.window',
      value: '周四 14:00 全量发布',
      trustTag: 'owner_verified',
      audienceScope: `group:${GROUP_CHAT}`,
      occurredAtMs: t1,
      recordedAtMs: t1,
      sourceRef: 'msg:old_1',
    })
    engine.graph.claims.reconcile({
      owner: OWNER,
      situationId: 'sit_canary',
      subjectId: 'canary',
      predicate: 'decision',
      topicKey: 'canary.window',
      value: '周五 18:00 灰度发版',
      trustTag: 'owner_verified',
      audienceScope: `group:${GROUP_CHAT}`,
      occurredAtMs: t2,
      recordedAtMs: t2,
      sourceRef: 'msg:new_2',
    })

    const clock = new VirtualClock(t2 + 5_000)
    const { connector, writes } = makeConnector()
    const breaker = new AutoSendBreaker(db, { autoSendEnabled: true })
    const policyGate = new UnifiedPolicyGate(db, { nowMs: () => clock.now().getTime() })
    const router = new OutboundChannelRouter()
    store.outbound.registerChannel({
      channelId: 'im_preview_ch',
      packId: 'test',
      kind: 'im',
      displayName: 'IM Preview',
      requiresRedlineCheck: true,
    })
    router.registerWriter({
      channelId: 'im_preview_ch',
      previewDiff(intent) {
        const text = intent.op?.kind === 'send' ? intent.op.text : ''
        return {
          summary: `Send to ${intent.target}`,
          diff: text,
          target: intent.target,
        }
      },
      async write(intent, grant) {
        if (!grant) return { state: 'denied' }
        return { state: 'confirmed', receipt: MSG_RECEIPT }
      },
    })

    const gate = new OutboundGate({
      store: store.outbound,
      connector,
      clock,
      breaker,
      policyGate,
      channelRouter: router,
      echoRegistry: store.echoRegistry,
    })

    const originalDraftText = '各位好，本周计划周四 14:00 全量发布，请知悉。'
    const draft = gate.createDraft({
      owner: OWNER,
      initiatedBy: 'owner',
      project: PROJECT,
      sourceRef: 'src:sit_canary',
      situationId: 'sit_canary',
      contextScopeKey: 'sit_canary',
      target: GROUP_CHAT,
      targetKind: 'group',
      sendChannel: 'im_preview_ch',
      op: { kind: 'send', text: originalDraftText },
      knowledgeRevisions: ['k@1'],
      audience: [USER_1],
      grantVersion: 'g1',
      provenance: [{ kind: 'conversation', ref: DM_CHAT, sensitivity: 'l4' }],
      ownerHasPostedInTarget: true,
    })

    // Emits driftWarning AND strictly preserves original draft text (no silent mutation!)
    assert.ok(draft.driftWarning)
    assert.equal(draft.driftWarning.oldValue, '周四 14:00 全量发布')
    assert.equal(draft.driftWarning.newValue, '周五 18:00 灰度发版')
    assert.equal(draft.driftWarning.newSourceRef, 'msg:new_2')
    assert.equal(draft.driftWarning.topicKey, 'canary.window')
    assert.equal(draft.op.kind === 'send' ? draft.op.text : '', originalDraftText)
    assert.equal(draft.originalBody, originalDraftText)
    assert.equal(store.outbound.getIntent(OWNER, draft.idempotencyKey)?.op.kind === 'send'
      ? (store.outbound.getIntent(OWNER, draft.idempotencyKey)!.op as { text: string }).text
      : '', originalDraftText)

    // ChannelWriter.previewDiff + OutboundGate.previewIntent preserve text & emit driftWarning
    const previewed = await gate.previewIntent(OWNER, draft.idempotencyKey)
    assert.equal(previewed.preview?.diff, originalDraftText)
    assert.equal(previewed.preview?.driftWarning?.newValue, '周五 18:00 灰度发版')
    assert.equal(previewed.driftWarning?.oldValue, '周四 14:00 全量发布')

    // Direct OutboundChannelRouter.previewDiff with { db } also attaches driftWarning
    const directPreview = await router.previewDiff(draft, { db, situationId: 'sit_canary' })
    assert.equal(directPreview?.diff, originalDraftText)
    assert.equal(directPreview?.driftWarning?.newValue, '周五 18:00 灰度发版')

    // L4 redline confirmation is still strictly enforced
    assert.ok(draft.redLines.some(r => r.code === 'sensitive_disclosure'))
    await assert.rejects(
      () => gate.approveAndSubmit(OWNER, draft.idempotencyKey, {
        draftRevision: 1,
        knowledgeRevisions: ['k@1'],
        audience: [USER_1],
        grantVersion: 'g1',
      }),
      err => err instanceof OutboundError && err.status === 409 && err.code === 'conflict',
    )
    assert.equal(writes.length, 0)

    // HTTP POST /api/drafts and POST /api/intents/:key/preview
    const apiFetch = await loopbackClient(t)
    const access: OutboundAccess = { owner: OWNER, token: 'tok-drift-1' }
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname.split('/')
      void handleOutboundRoute(req, res, path, gate, access).then(handled => {
        if (!handled) {
          res.writeHead(404)
          res.end('Not found')
        }
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    const port = (server.address() as { port: number }).port
    const headers = {
      host: `127.0.0.1:${port}`,
      'x-mec-token': access.token,
      'content-type': 'application/json',
    }

    const httpDraftRes = await apiFetch(`http://127.0.0.1:${port}/api/drafts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        project: PROJECT,
        sourceRef: 'src:http_canary',
        situationId: 'sit_canary',
        contextScopeKey: 'sit_canary',
        target: GROUP_CHAT,
        targetKind: 'group',
        sendChannel: 'im_preview_ch',
        op: { kind: 'send', text: originalDraftText },
        knowledgeRevisions: ['k@1'],
        audience: [USER_1],
        grantVersion: 'g1',
        ownerHasPostedInTarget: true,
      }),
    })
    assert.equal(httpDraftRes.status, 201)
    const httpDraftJson = await httpDraftRes.json() as {
      intent: { idempotencyKey: string; op: { text: string } }
      driftWarning?: { oldValue: string; newValue: string; topicKey: string }
    }
    assert.equal(httpDraftJson.intent.op.text, originalDraftText)
    assert.equal(httpDraftJson.driftWarning?.oldValue, '周四 14:00 全量发布')
    assert.equal(httpDraftJson.driftWarning?.newValue, '周五 18:00 灰度发版')

    const httpPreviewRes = await apiFetch(
      `http://127.0.0.1:${port}/api/intents/${httpDraftJson.intent.idempotencyKey}/preview`,
      { method: 'POST', headers, body: JSON.stringify({}) },
    )
    assert.equal(httpPreviewRes.status, 200)
    const httpPreviewJson = await httpPreviewRes.json() as {
      preview: { diff: string; driftWarning?: { newValue: string } } | null
      driftWarning?: { newValue: string }
    }
    assert.equal(httpPreviewJson.preview?.diff, originalDraftText)
    assert.equal(httpPreviewJson.driftWarning?.newValue, '周五 18:00 灰度发版')
    assert.equal(httpPreviewJson.preview?.driftWarning?.newValue, '周五 18:00 灰度发版')

    // Previewing updated text clears driftWarning without mutating stored intent
    const httpCleanPreviewRes = await apiFetch(
      `http://127.0.0.1:${port}/api/intents/${httpDraftJson.intent.idempotencyKey}/preview`,
      { method: 'POST', headers, body: JSON.stringify({ text: '各位好，本周已改为周五 18:00 灰度发版。' }) },
    )
    assert.equal(httpCleanPreviewRes.status, 200)
    const httpCleanPreviewJson = await httpCleanPreviewRes.json() as {
      intent: { op: { text: string } }
      driftWarning?: unknown
    }
    assert.equal(httpCleanPreviewJson.driftWarning, undefined)
    assert.equal(httpCleanPreviewJson.intent.op.text, originalDraftText)

    // 1-hop anti-ping-pong + autoSent: false invariant preserved
    for (let i = 0; i < 10; i += 1) {
      gate.recordPromotionEvent(OWNER, { contactRef: USER_1, category: 'checkin', modified: false })
    }
    gate.setSendModePolicy(OWNER, {
      contactRef: USER_1,
      category: 'checkin',
      initiative: 'proactive',
      sendMode: 'auto-silent',
    })
    const markerDowngraded = await gate.executeAutoSend({
      owner: OWNER,
      initiatedBy: 'agent',
      project: PROJECT,
      sourceRef: 'inbound:pingpong',
      target: DM_CHAT,
      targetKind: 'dm',
      op: { kind: 'send', text: '收到' },
      inboundText: `好的 ${AI_AVATAR_MARKER}`,
      knowledgeRevisions: ['k@1'],
      audience: [USER_1],
      grantVersion: 'g1',
      provenance: [{ kind: 'conversation', ref: DM_CHAT, sensitivity: 'normal' }],
      ownerHasSentToTarget: true,
      contactRef: USER_1,
      category: 'checkin',
    })
    assert.equal(markerDowngraded.executed, false)
    assert.equal(markerDowngraded.transportPlan.downgradedReason, 'anti_pingpong_ai_avatar_marker')

    // Echo registry 1-hop TTL guard (message_id + content_hash + 4-line prefix hash)
    store.echoRegistry.record({
      owner: OWNER,
      messageId: 'om_echo_ttl_1',
      stream: DM_CHAT,
      text: `已同步 ${AI_AVATAR_MARKER}`,
      sourceIntentId: 'intent_echo_1',
      sendChannel: 'auto',
      createdAt: clock.now().getTime(),
    })
    const echoDowngraded = await gate.executeAutoSend({
      owner: OWNER,
      initiatedBy: 'agent',
      project: PROJECT,
      sourceRef: 'inbound:echo_hash',
      target: DM_CHAT,
      targetKind: 'dm',
      op: { kind: 'send', text: '再确认一次' },
      inboundMessageId: 'om_echo_ttl_1',
      knowledgeRevisions: ['k@1'],
      audience: [USER_1],
      grantVersion: 'g1',
      provenance: [{ kind: 'conversation', ref: DM_CHAT, sensitivity: 'normal' }],
      ownerHasSentToTarget: true,
      contactRef: USER_1,
      category: 'checkin',
    })
    assert.equal(echoDowngraded.executed, false)
    assert.equal(echoDowngraded.transportPlan.downgradedReason, 'anti_pingpong_outbound_echo')
  })

  it('3. OutboundGate.editDraft dispatches StyleLearner + isPublicSafeStyleRule L4 isolation + MemoryAttributionLedger intake', async (t) => {
    const { dir, store, db } = setupStore(t)
    migrate(db, [policyAndChannelsMigration])
    ensurePolicyAndChannelsSchema(db)
    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(dir, 'kb') },
      nowMs: () => 1_760_200_000_000,
    })
    await router.init(OWNER)

    const clock = new VirtualClock(1_760_200_000_000)
    const { connector } = makeConnector()
    const breaker = new AutoSendBreaker(db)
    const policyGate = new UnifiedPolicyGate(db, { nowMs: () => clock.now().getTime() })
    const intakeEvents: DraftEditIntakeSignal[] = []

    const gate = new OutboundGate({
      store: store.outbound,
      connector,
      clock,
      breaker,
      policyGate,
      styleMemfs: router.memfs,
      attributionLedger: router.attribution,
      onDraftEditIntake: (sig) => { intakeEvents.push(sig) },
    })

    // Seed baseline attribution outcomes so multiplier shifts observably
    router.attribution.recordOutcome({
      owner: OWNER,
      brain: 'work',
      sourceKind: 'claim',
      sourceId: 'clm_release_eta',
      outcome: 'used_approved',
    })
    const beforeStats = router.attribution.getReliability(OWNER, 'claim', 'clm_release_eta')
    assert.equal(beforeStats.sampleCount, 1)

    // 3a. Draft with L4 private marker + verbose greeting -> edit removes L4 marker & greeting
    const draft = gate.createDraft({
      owner: OWNER,
      initiatedBy: 'owner',
      project: PROJECT,
      sourceRef: 'src:edit_intake',
      contextScopeKey: 'scope:release',
      target: DM_CHAT,
      targetKind: 'dm',
      op: {
        kind: 'send',
        text: '您好，请问如果方便的话：\n<private>内部底价 $50000 绝密</private>\n请看下周五发版接口。\n非常感谢！',
      },
      knowledgeRevisions: ['clm_release_eta@1', 'work:runbooks/release@sha1'],
      claimRevisions: { clm_release_eta: '1' },
      kbPageShas: { 'work:runbooks/release': 'sha1' },
      audience: [USER_1],
      grantVersion: 'g1',
      ownerHasSentToTarget: true,
    })

    gate.editDraft(OWNER, draft.idempotencyKey, {
      kind: 'send',
      text: '请看下周五发版接口。',
    })

    // Intake signal logged with full diff & public-safe rules (no L4 leak)
    assert.equal(intakeEvents.length, 1)
    assert.equal(gate.getDraftEditIntakeSignals(OWNER).length, 1)
    const intake = intakeEvents[0]!
    assert.ok(intake.diff.toneTrims.length >= 1)
    assert.ok(intake.diff.sensitiveRedactions.length >= 1)
    assert.ok(intake.publicSafeRules.length >= 1)
    assert.equal(intake.publicSafeRules.some(r => /private|L4|50000|内部|底价/iu.test(r)), false)

    // work-brain style-playbook receives ONLY public-safe tone rules, never L4/private markers
    const workStyle = router.memfs.readFile('work', 'system/style-playbook.md') ?? ''
    assert.ok(workStyle.includes('draft_edited:scope:release'))
    assert.equal(workStyle.includes('50000'), false)
    assert.equal(workStyle.includes('内部底价'), false)
    assert.equal(workStyle.includes('<private>'), false)

    // MemoryAttributionLedger recorded 'edited' for both cited claim and cited KB page
    const afterClaim = router.attribution.getReliability(OWNER, 'claim', 'clm_release_eta')
    const afterPage = router.attribution.getReliability(OWNER, 'page', 'work:runbooks/release')
    assert.equal(afterClaim.sampleCount, 2)
    assert.ok(afterClaim.mean < beforeStats.mean)
    assert.equal(afterPage.sampleCount, 1)

    // Direct isPublicSafeStyleRule isolation check
    assert.equal(isPublicSafeStyleRule('[draft_edited] Omit formal greeting/salutation line when messaging directly'), true)
    assert.equal(isPublicSafeStyleRule('[draft_edited] <private>secret</private> keep short'), false)
    assert.equal(isPublicSafeStyleRule('[verbal_correction] [L4] never expose salary $120000'), false)
    const blockedSecret = learnStyleFromCorrection({
      owner: OWNER,
      kind: 'draft_edited',
      originalText: 'Draft text',
      editedText: 'Use sk-live-secret-token-1234567890abcdef',
      memfs: router.memfs,
    })
    assert.equal(blockedSecret.updated, false)
    assert.ok(blockedSecret.redactedCount >= 1)

    // Approve still emits exactly 1 draft_edited signal in learning_signals (no duplicate)
    await gate.approveAndSubmit(OWNER, draft.idempotencyKey, {
      draftRevision: 1,
      knowledgeRevisions: ['clm_release_eta@1', 'work:runbooks/release@sha1'],
      audience: [USER_1],
      grantVersion: 'g1',
      acknowledgedRedLines: true,
    })
    const editSignals = policyGate.listLearningSignals(OWNER, { kind: 'draft_edited' })
    assert.equal(editSignals.length, 1)
  })
})
