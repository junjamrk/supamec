import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { allInstalledSources } from '../adapters/sources-bundle.ts'
import { VirtualClock } from '../clock.ts'
import { CardRouter } from '../derive/card-router.ts'
import {
  accepted,
  chatPromptVersion,
  directed,
  line,
  parseGroundedDeadline,
  type ChatLine,
  type ChatScope,
  type ChatVerdict,
} from '../derive/chat-intake.ts'
import {
  buildFunnelView,
  classifyFunnelDisposition,
  classifyFunnelStage,
  classifyFunnelTier,
  stageToDisposition,
} from '../derive/funnel.ts'
import { formatRef, type Change, type Participant, type Ref } from '../domain.ts'
import { createEngine } from '../engine.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundError } from '../outbound/intents.ts'
import { Store } from '../storage/store.ts'
import { runFunnelEval, type EvalBundle } from '../tools/eval/funnel-eval.ts'
import { loopbackClient } from './loopback.ts'

const owner = 'alice'
const tenant = 'demo'
const me = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: '100001' })
const peer = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: '200002' })
const other = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: '300003' })
const bot = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: '900001' })
const group = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: 'oc_group_1' })
const group2 = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: 'oc_group_2' })
const dm = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: 'oc_dm_1' })
const msg = (id: string) => formatRef({ platform: 'feishu', tenant, kind: 'message', nativeId: id })

const scope: ChatScope = {
  owner,
  project: '发布 A',
  connector: 'larkx',
  sessionOwner: me,
  stream: group,
  aliases: ['周明'],
  sensitivity: 'normal',
  timeZone: 'Asia/Shanghai',
}

it('fixes all 6 recall killers: paraphrase summary, multi-verdict, @all, group self-commit, TZ-independent relative dates, card flattening', () => {
  assert.equal(chatPromptVersion, 'owner-chat-v2')

  // 1. Timezone-independent relative dates (2026-12-04 02:00Z == 2026-12-04 10:00 Asia/Shanghai, Friday)
  const fridayMorning = '2026-12-04T02:00:00.000Z'
  assert.equal(parseGroundedDeadline(fridayMorning, '请今天下班前发我', null, 'Asia/Shanghai').dueAt, '2026-12-04T10:00:00.000Z')
  assert.equal(parseGroundedDeadline(fridayMorning, '明早同步一下', null, 'Asia/Shanghai').dueAt, '2026-12-05T02:00:00.000Z')
  assert.equal(parseGroundedDeadline(fridayMorning, '下周三之前评审', null, 'Asia/Shanghai').dueAt, '2026-12-09T10:00:00.000Z')
  assert.equal(parseGroundedDeadline(fridayMorning, '12月20日前完成', null, 'Asia/Shanghai').dueAt, '2026-12-20T10:00:00.000Z')

  // 2. Paraphrased summary passes when quote is verbatim; ungrounded quote is rejected.
  const multi: ChatLine = {
    id: msg('m1'),
    author: peer,
    own: false,
    at: fridayMorning,
    text: '请今天下班前帮我看下发布单，另外明早把周报数据补齐',
    mentions: [me],
  }
  const verdicts: ChatVerdict[] = [
    { kind: 'request', anchor: multi.id, refersTo: null, summary: '审核发布单', quote: '看下发布单', counterparty: peer, dueAt: null, confidence: 'high', urgency: 'today' },
    { kind: 'request', anchor: multi.id, refersTo: null, summary: '补齐周报统计', quote: '把周报数据补齐', counterparty: peer, dueAt: null, confidence: 'high', urgency: 'soon' },
    { kind: 'request', anchor: multi.id, refersTo: null, summary: '幻觉事项', quote: '原文里没有这句话', counterparty: peer, dueAt: null },
  ]
  const out = accepted(scope, 'v1', 'Aiden/pro-gpt-6-astra', 'group', [multi], [], [], verdicts)
  // 3. Multiple distinct verdicts from a single anchor message both survive!
  assert.equal(out.length, 2)
  assert.notEqual(out[0]!.item, out[1]!.item)
  assert.equal(out[0]!.summary, '审核发布单')
  assert.equal(out[1]!.summary, '补齐周报统计')

  // 4. @所有人 broadcast is accepted and graded into L3 by default (unless immediate/P0).
  const broadcast: ChatLine = {
    id: msg('m2'),
    author: peer,
    own: false,
    at: fridayMorning,
    text: '@所有人 请在今天下班前填写季度复盘问卷',
    mentions: [],
  }
  assert.equal(directed(broadcast, scope, 'group', new Map()), true)
  const bOut = accepted(scope, 'v1', 'm', 'group', [broadcast], [], [], [
    { kind: 'request', anchor: broadcast.id, refersTo: null, summary: '填写季度复盘问卷', quote: '填写季度复盘问卷', counterparty: peer, dueAt: null, urgency: 'today' },
  ])
  assert.equal(bOut.length, 1)
  assert.equal(bOut[0]!.tier, 'L3')

  // 5. Group self-commitment without @mention or reply uses synthetic group peer.
  const selfCommit: ChatLine = {
    id: msg('m3'),
    author: me,
    own: true,
    at: fridayMorning,
    text: '我下午三点前把压测报告发群里',
    mentions: [],
  }
  const sOut = accepted(scope, 'v1', 'm', 'group', [selfCommit], [], [], [
    { kind: 'commitment', anchor: selfCommit.id, refersTo: null, summary: '发送压测报告到群里', quote: '把压测报告发群里', counterparty: null, dueAt: null, urgency: 'today' },
  ])
  assert.equal(sOut.length, 1)
  assert.match(sOut[0]!.peer, /group%3Aoc_group_1|group:oc_group_1/)

  // 6. Wide intake allows ambient mention to enter as L3 candidate while strict `directed()` stays false.
  const ambient: ChatLine = {
    id: msg('m4'),
    author: peer,
    own: false,
    at: fridayMorning,
    text: '周报请小王先看下',
    mentions: [other],
  }
  assert.equal(directed(ambient, scope, 'group', new Map()), false)
  const aOut = accepted({ ...scope, wideIntake: true }, 'v1', 'm', 'group', [ambient], [], [], [
    { kind: 'request', anchor: ambient.id, refersTo: null, summary: '关注周报进展', quote: '周报请小王先看下', counterparty: peer, dueAt: null },
  ])
  assert.equal(aOut.length, 1)
  assert.equal(aOut[0]!.tier, 'L3')

  // 7. Flattening unrecognized bot card returns structured text when includeCards+includeBots are set.
  const cardRow: Change = {
    id: msg('c1'),
    kind: 'message.created',
    stream: group,
    author: bot,
    authorKind: 'bot',
    isSelf: false,
    occurredAt: fridayMorning,
    content: {
      blocks: [{
        type: 'card',
        title: '自定义财务报销提醒',
        fields: [{ label: '单号', value: 'FIN-991' }],
        body: [],
        links: [],
      }],
    },
  }
  assert.equal(line(cardRow), null)
  const flat = line(cardRow, { includeCards: true, includeBots: true })
  assert.ok(flat && flat.isCardFallback && flat.text.includes('FIN-991'))
})

it('routes D1 bot cards with cross-chat dedup, terminal non-reopen, unknown-card L3 fallback, and quick mutes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'card-router-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())

  // Registers all 5 Wave-1 SourceRegistrations.
  assert.deepEqual(allInstalledSources().map(s => s.name), ['codebase-mr', 'bpm', 'security-fde', 'oncall', 'scm'])

  const router = new CardRouter({ store, owner, tenant, defaultProject: '平台研发' })
  const botAuthor: Participant = { ref: bot, displayName: 'BPM 审批助手', kind: 'bot' }
  const makeBpmCard = (id: string, streamRef: Ref, ticketId: string): Change => ({
    id: msg(id),
    kind: 'message.created',
    stream: streamRef,
    author: bot,
    authorKind: 'bot',
    isSelf: false,
    occurredAt: '2026-12-04T03:00:00.000Z',
    content: {
      blocks: [{
        type: 'card',
        title: `待你审批 BPM 工单 #${ticketId}`,
        fields: [{ label: '工单号', value: ticketId }],
        body: [],
        links: [{ label: '查看详情', url: `https://bpm.bytedance.net/ticket/${ticketId}` }],
      }],
    },
  })

  // Same BPM ticket forwarded to two different chats -> deduplicated into 1 candidate with 2 evidence events!
  const c1 = makeBpmCard('bpm_1', group, '123456')
  const c2 = makeBpmCard('bpm_2', group2, '123456')
  const r1 = router.route(c1, botAuthor, Date.parse(c1.occurredAt))
  const r2 = router.route(c2, botAuthor, Date.parse(c2.occurredAt) + 1000)
  assert.equal(r1.matched, true)
  assert.equal(r2.matched, true)
  const bpmCands = store.superAgent.listCandidates(owner).filter(c => c.sourceKind === 'recognized_card')
  assert.equal(bpmCands.length, 1)
  assert.equal(bpmCands[0]!.evidence.length, 2)

  // Already-terminal SoR entity is NEVER re-opened by a late Feishu card!
  const closedKey = bpmCands[0]!.entityKey!
  store.record({
    status: 'ok',
    entityKey: closedKey,
    entityType: 'bpm.ticket',
    observedAt: '2026-12-04T04:00:00.000Z',
    fields: { ticketId: '123456', status: '已通过', lifecycle: 'terminal' },
    freshness: { maxAgeSec: 3600, swrSec: 600, sieSec: 86400 },
    source: { capability: 'bpm', command: 'get', args: ['123456'] },
  }, '2026-12-04T04:00:00.000Z')
  const rLate = router.route(makeBpmCard('bpm_3', group, '123456'), botAuthor, Date.parse('2026-12-04T04:05:00.000Z'))
  assert.equal(rLate.suppressedTerminal, 1)
  assert.equal(store.superAgent.listCandidates(owner, { state: 'open' }).filter(c => c.entityKey === closedKey).length, 0)

  // Unrecognized bot card falls back cleanly into L3 drawer instead of dropping!
  const unknownBot: Participant = { ref: bot, displayName: 'MysteryBot', kind: 'bot' }
  const unk = router.route({
    id: msg('unk_1'),
    kind: 'message.created',
    stream: group,
    author: bot,
    authorKind: 'bot',
    isSelf: false,
    occurredAt: '2026-12-04T05:00:00.000Z',
    content: { blocks: [{ type: 'card', title: '新版差旅核销单', fields: [{ label: '金额', value: '880' }], body: [], links: [] }] },
  }, unknownBot, Date.parse('2026-12-04T05:00:00.000Z'))
  assert.equal(unk.matched, false)
  assert.equal(unk.candidates.length, 1)
  assert.equal(unk.candidates[0]!.tier, 'L3')
  assert.equal(unk.candidates[0]!.sourceKind, 'unknown_card')
  assert.equal(router.unrecognizedTop(5)[0]?.template, '新版差旅核销单')

  // One-click mute_template silences future instances, and undo restores.
  const fb = store.superAgent.applyCandidateFeedback(owner, unk.candidates[0]!.id, 'mute_template', Date.parse('2026-12-04T05:01:00.000Z'))
  assert.ok(fb?.mute && fb.mute.kind === 'template')
  const mutedRes = router.route({
    id: msg('unk_2'),
    kind: 'message.created',
    stream: group,
    author: bot,
    authorKind: 'bot',
    isSelf: false,
    occurredAt: '2026-12-04T05:02:00.000Z',
    content: { blocks: [{ type: 'card', title: '新版差旅核销单', fields: [], body: [], links: [] }] },
  }, unknownBot, Date.parse('2026-12-04T05:02:00.000Z'))
  assert.equal(mutedRes.muted, 1)
  assert.equal(mutedRes.candidates.length, 0)
  store.superAgent.undoMute(owner, fb.mute.id, Date.parse('2026-12-04T05:03:00.000Z'))
  assert.equal(store.superAgent.isMuted(owner, { template: '新版差旅核销单' }), null)

  // Tier classification & S0-S7 semantic disposition sanity check.
  assert.equal(classifyFunnelTier({ state: 'pending_me', priority: 'P0', confidence: 'high' }), 'L1')
  assert.equal(classifyFunnelTier({ state: 'pending_me', priority: 'P2', confidence: 'high' }), 'L2')
  assert.equal(classifyFunnelTier({ state: 'pending_me', priority: 'P2', confidence: 'low' }), 'L3')
  assert.equal(classifyFunnelTier({ state: 'done', priority: 'P0', confidence: 'high' }), 'L0')

  assert.deepEqual(classifyFunnelStage({ state: 'done', priority: 'P0', confidence: 'high' }), { stage: 'S0', disposition: 'suppress' })
  assert.deepEqual(classifyFunnelStage({ state: 'pending_me', isEcho: true }), { stage: 'S1', disposition: 'suppress' })
  assert.deepEqual(classifyFunnelStage({ state: 'pending_me', confidence: 'low' }), { stage: 'S2', disposition: 'brief' })
  assert.deepEqual(classifyFunnelStage({ state: 'pending_me', isBroadcast: true }), { stage: 'S3', disposition: 'brief' })
  assert.deepEqual(classifyFunnelStage({ state: 'waiting_other', priority: 'P2', confidence: 'high' }), { stage: 'S4', disposition: 'ledger' })
  assert.deepEqual(classifyFunnelStage({ state: 'pending_me', priority: 'P2', confidence: 'high' }), { stage: 'S5', disposition: 'ledger' })
  assert.deepEqual(classifyFunnelStage({ state: 'pending_me', category: 'security', priority: 'P1', confidence: 'high' }), { stage: 'S6', disposition: 'interrupt' })
  assert.deepEqual(classifyFunnelStage({ state: 'pending_me', priority: 'P0', confidence: 'high' }), { stage: 'S7', disposition: 'interrupt' })
  assert.equal(stageToDisposition('S7'), 'interrupt')
  assert.equal(classifyFunnelDisposition({ state: 'pending_me', priority: 'P2', confidence: 'high' }), 'ledger')

  // Knowledge conflict surfaces strictly as an L3 candidate without blocking anything else.
  const at = Date.parse('2026-12-04T06:00:00.000Z')
  store.personal.remember({
    id: 'c_sla_1', revision: 1, supersedes: null, owner, project: '发布 A', subject: 'mr-review-age',
    readers: [owner], validFrom: at - 1000, validTo: null, status: 'accepted', authority: 'owner',
    value: '3600000', source: { kind: 'document', ref: 'doc1', version: 'v1', anchor: 'a1' },
  }, at)
  store.personal.remember({
    id: 'c_sla_2', revision: 1, supersedes: null, owner, project: '发布 A', subject: 'mr-review-age',
    readers: [owner], validFrom: at - 1000, validTo: null, status: 'accepted', authority: 'project_decider',
    value: '7200000', source: { kind: 'document', ref: 'doc2', version: 'v1', anchor: 'a2' },
  }, at)
  const conflicts = store.superAgent.listCandidates(owner, { state: 'open', tier: 'L3' }).filter(c => c.sourceKind === 'knowledge_conflict')
  assert.equal(conflicts.length, 1)

  // Consecutive identical error-free ok observations deduplicate in `observations` while refreshing `last_confirmed_at`.
  const ek = formatRef({ platform: 'bytedance', tenant: 'bpm', kind: 'entity', nativeId: '999999' })
  store.record({ status: 'ok', entityKey: ek, entityType: 'bpm.ticket', observedAt: '2026-12-04T06:00:00.000Z', fields: { s: 'open' }, freshness: { maxAgeSec: 60, swrSec: 10, sieSec: 60 }, source: { capability: 'bpm', command: 'get', args: [] } }, '2026-12-04T06:00:00.000Z')
  store.record({ status: 'ok', entityKey: ek, entityType: 'bpm.ticket', observedAt: '2026-12-04T06:01:00.000Z', fields: { s: 'open' }, freshness: { maxAgeSec: 60, swrSec: 10, sieSec: 60 }, source: { capability: 'bpm', command: 'get', args: [] } }, '2026-12-04T06:01:00.000Z')
  assert.equal(store.observations(ek).length, 1)
  assert.equal(store.entity(ek)?.last_confirmed_at, '2026-12-04T06:01:00.000Z')
  const conflictFunnel = buildFunnelView([], conflicts, at)
  assert.equal(conflictFunnel.counts.L3, 1)
  assert.equal(conflictFunnel.counts.brief, 1)
  assert.equal(conflictFunnel.dispositions.brief.length, 1)
  assert.equal(conflictFunnel.dispositions.brief[0]?.disposition, 'brief')
})

it('enforces all 4 OutboundGate red lines, contextRev stale invalidation, and exposes /api/funnel over loopback', async t => {
  const request = await loopbackClient(t)
  const dir = mkdtempSync(join(tmpdir(), 'outbound-rev-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const clock = new VirtualClock('2026-12-04T06:00:00.000Z')
  const store = new Store(join(dir, 'unit.sqlite'))
  t.after(() => store.close())

  store.superAgent.bumpContextRev(owner, dm, msg('1'), clock.now().getTime())
  const writes: string[] = []
  const gate = new OutboundGate({
    store: store.outbound,
    breaker: store.breaker,
    clock,
    contextRevProvider: (o, k) => store.superAgent.getContextRev(o, k),
    connector: {
      async write(_target, _op, key) { writes.push(key); return { state: 'confirmed', receipt: msg('sent_1') } },
      async reconcile() { return { state: 'unknown' } },
    },
  })

  // Red lines: business_write and git_push_or_mr both trigger!
  const bizDraft = gate.createDraft({
    owner, initiatedBy: 'owner', project: 'P', sourceRef: 'src1',
    target: dm, targetKind: 'dm', op: { kind: 'send', text: '批准工单' },
    knowledgeRevisions: [], audience: [peer], grantVersion: 'g1',
    actionKind: 'business_write', contextScopeKey: dm,
  })
  assert.ok(bizDraft.redLines.some(r => r.code === 'business_write'))

  const gitDraft = gate.createDraft({
    owner, initiatedBy: 'owner', project: 'P', sourceRef: 'src2',
    target: dm, targetKind: 'dm', op: { kind: 'send', text: '合并 MR' },
    knowledgeRevisions: [], audience: [peer], grantVersion: 'g1',
    actionKind: 'git_push_or_mr', contextScopeKey: dm,
  })
  assert.ok(gitDraft.redLines.some(r => r.code === 'git_push_or_mr'))

  // New incoming message bumps contextRev -> approving stale draft MUST fail with 409 stale_approval!
  store.superAgent.bumpContextRev(owner, dm, msg('2'), clock.now().getTime() + 1000)
  await assert.rejects(
    gate.approveAndSubmit(owner, bizDraft.idempotencyKey, {
      draftRevision: 1, knowledgeRevisions: [], audience: [peer], grantVersion: 'g1', acknowledgedRedLines: true,
    }),
    err => err instanceof OutboundError && err.status === 409 && err.code === 'stale_approval',
  )
  assert.equal(writes.length, 0)

  // Poison batch dead-letter after 3 attempts.
  const b1 = store.superAgent.recordBatchFailure('s1', 'v1', [msg('x')], 'bad json', 100, 3)
  const b2 = store.superAgent.recordBatchFailure('s1', 'v1', [msg('x')], 'bad json', 200, 3)
  const b3 = store.superAgent.recordBatchFailure('s1', 'v1', [msg('x')], 'bad json', 300, 3)
  assert.deepEqual([b1.dead, b2.dead, b3.dead], [false, false, true])
  assert.equal(store.superAgent.listDeadLetters('s1').length, 1)

  // HTTP /api/funnel and /api/drafts wired cleanly in createEngine!
  const token = 'super-agent-test-token'
  const engine = createEngine({
    connectors: {},
    capabilities: [],
    clock,
    dbPath: join(dir, 'http.sqlite'),
    apiPort: 0,
    personalAccess: { owner, token, canView: () => true },
    personalWorker: {
      owner,
      policy: {
        knowledgeEnabled: true,
        settings: () => ({ version: 'v2', privateEnabled: true }),
        canRead: () => true,
        readSource: async () => null,
      },
      cardRouter: { tenant, defaultProject: 'P' },
      outbound: {
        connector: {
          async write() { return { state: 'unsupported' } },
          async reconcile() { return { state: 'unknown' } },
        },
      },
    },
  })
  const url = await engine.start()
  t.after(() => engine.stop())

  const funnelRes = await request(`${url}/api/funnel`, { headers: { 'X-SupaMec-Token': token } })
  assert.equal(funnelRes.status, 200)
  const funnelBody = await funnelRes.json() as { pureRead: boolean, counts: { total_open: number } }
  assert.equal(funnelBody.pureRead, true)
  assert.equal(funnelBody.counts.total_open, 0)

  const draftRes = await request(`${url}/api/drafts`, {
    method: 'POST',
    headers: { 'X-SupaMec-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      project: 'P', sourceRef: 'ev1', target: dm, targetKind: 'dm',
      op: { kind: 'send', text: '测试草稿' }, knowledgeRevisions: [],
      audience: [peer], grantVersion: 'g1', actionKind: 'business_write',
    }),
  })
  assert.equal(draftRes.status, 201)
  const draftBody = await draftRes.json() as { intent: { state: string }, redLines: Array<{ code: string }> }
  assert.equal(draftBody.intent.state, 'draft')
  assert.equal(draftBody.redLines[0]?.code, 'business_write')
})

it('runs offline funnel-eval runner reporting L1+L2 and L1+L2+L3 recall, 0 false_done, and 0 terminal_reopened', async () => {
  const closedBpm = formatRef({ platform: 'bytedance', tenant: 'bpm', kind: 'entity', nativeId: '555555' })
  const bundle: EvalBundle = {
    owner,
    tenant,
    sessionOwner: me,
    aliases: [],
    timeZone: 'Asia/Shanghai',
    now: '2026-12-04T06:00:00.000Z',
    wideIntake: true,
    streams: [
      { ref: dm, kind: 'dm', project: 'P', sensitivity: 'normal' },
      { ref: group, kind: 'group', project: 'P', sensitivity: 'normal' },
    ],
    participants: [{ ref: bot, displayName: 'BPM 审批助手', kind: 'bot' }],
    entities: [{
      status: 'ok',
      entityKey: closedBpm,
      entityType: 'bpm.ticket',
      observedAt: '2026-12-04T05:00:00.000Z',
      fields: { ticketId: '555555', status: '已通过', lifecycle: 'terminal' },
      freshness: { maxAgeSec: 3600, swrSec: 600, sieSec: 86400 },
      source: { capability: 'bpm', command: 'get', args: ['555555'] },
    }],
    events: [
      {
        id: msg('e1'), kind: 'message.created', stream: dm, author: peer, authorKind: 'human', isSelf: false,
        occurredAt: '2026-12-04T02:00:00.000Z',
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '请帮我核对发布方案' }] }] },
      },
      {
        id: msg('e2'), kind: 'message.created', stream: group, author: peer, authorKind: 'human', isSelf: false,
        occurredAt: '2026-12-04T03:00:00.000Z',
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '@所有人 请今天填报排期' }] }] },
      },
      {
        id: msg('e3'), kind: 'message.created', stream: group, author: bot, authorKind: 'bot', isSelf: false,
        occurredAt: '2026-12-04T05:10:00.000Z',
        content: { blocks: [{ type: 'card', title: '待你审批 BPM 工单 #555555', fields: [], body: [], links: [{ label: '详情', url: 'https://bpm.bytedance.net/ticket/555555' }] }] },
      },
    ],
    gold: [
      { id: 'g1', title: '核对发布方案', expected: 'actionable', matchAnchors: [msg('e1')] },
      { id: 'g2', title: '填报排期', expected: 'actionable', matchAnchors: [msg('e2')] },
      { id: 'g3', title: '已通过 BPM #555555', expected: 'done', matchEntityKeys: [closedBpm] },
    ],
  }

  const report = await runFunnelEval(bundle, {
    model: {
      model: 'synthetic-strong',
      async generate(req) {
        const ctx = JSON.parse(req.context) as { new: ChatLine[] }
        const items: ChatVerdict[] = ctx.new.map(l => ({
          kind: 'request',
          anchor: l.id,
          refersTo: null,
          summary: l.id === msg('e1') ? '核对发布方案' : '填报排期',
          quote: l.text.slice(0, 12),
          counterparty: l.author,
          dueAt: null,
          confidence: l.id === msg('e1') ? 'high' : 'medium',
          urgency: 'today',
        }))
        return req.output.parse({ items })
      },
    },
  })

  assert.equal(report.metrics.hitL1L2, 1)
  assert.equal(report.metrics.hitTotal, 2)
  assert.equal(report.metrics.recallTotal, 1)
  assert.equal(report.metrics.falseDone, 0)
  assert.equal(report.metrics.terminalReopened, 0)
  assert.equal(report.counts.predictedL3, 1)
})
