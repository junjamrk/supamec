import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { feishuCardHandlers } from '../../packs/feishu/recognizers/card-handlers.ts'
import { VirtualClock } from '../clock.ts'
import { createRecognizerRegistry } from '../derive/recognizers/index.ts'
import { feishuRecognizers } from '../../packs/feishu/recognizers/index.ts'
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
import { createEngine } from '../main.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundError } from '../outbound/intents.ts'
import { questions } from '../reading/rubric.ts'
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
  assert.equal(chatPromptVersion, 'conversation-1')
  assert.deepEqual(Object.keys(questions).sort(), [
    'answered', 'commitment', 'needs_owner', 'same_matter', 'should_speak', 'urgency', 'worth_knowing',
  ])

  // 1. Host validation of model-proposed ISO deadlines (D2: zero relative-date regex guessing)
  const fridayMorning = '2026-12-04T02:00:00.000Z'
  assert.equal(parseGroundedDeadline(fridayMorning, '请今天下班前发我', null, 'Asia/Shanghai').dueAt, null)
  assert.equal(parseGroundedDeadline(fridayMorning, '请今天下班前发我', '2026-12-04T18:00:00+08:00', 'Asia/Shanghai').dueAt, '2026-12-04T10:00:00.000Z')
  assert.equal(parseGroundedDeadline(fridayMorning, '明早同步一下', '2026-12-05T10:00:00+08:00', 'Asia/Shanghai').dueAt, '2026-12-05T02:00:00.000Z')
  assert.equal(parseGroundedDeadline(fridayMorning, '下周三之前评审', '2026-12-09T18:00:00+08:00', 'Asia/Shanghai').dueAt, '2026-12-09T10:00:00.000Z')
  assert.equal(parseGroundedDeadline(fridayMorning, '12月20日前完成', '2026-12-20T18:00:00+08:00', 'Asia/Shanghai').dueAt, '2026-12-20T10:00:00.000Z')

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
  const out = accepted(scope, 'v1', 'Aiden/aiu-gpt-6-astra', 'group', [multi], [], [], verdicts)
  // 3. Multiple distinct verdicts from a single anchor message both survive!
  assert.equal(out.length, 2)
  assert.ok(out.every(signal => signal.promptVersion === chatPromptVersion))
  assert.ok(!out.some(signal => signal.quote === '原文里没有这句话'))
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

  // 6. Ambient group messages can be observed at L3 without being directed to the owner.
  const ambient: ChatLine = {
    id: msg('m4'),
    author: peer,
    own: false,
    at: fridayMorning,
    text: '周报请小王先看下',
    mentions: [other],
  }
  assert.equal(directed(ambient, scope, 'group', new Map()), false)
  const aOut = accepted(scope, 'v1', 'm', 'group', [ambient], [], [], [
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

it('enforces all 4 OutboundGate red lines, contextRev stale invalidation, and exposes /api/funnel over loopback', async t => {
  const request = await loopbackClient(t)
  const dir = mkdtempSync(join(tmpdir(), 'outbound-rev-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const clock = new VirtualClock('2026-12-04T06:00:00.000Z')
  const store = new Store(join(dir, 'unit.sqlite'))
  t.after(() => store.close())

  store.funnel.bumpContextRev(owner, dm, msg('1'), clock.now().getTime())
  const writes: string[] = []
  const gate = new OutboundGate({
    store: store.outbound,
    breaker: store.breaker,
    clock,
    contextRevProvider: (o, k) => store.funnel.getContextRev(o, k),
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
  store.funnel.bumpContextRev(owner, dm, msg('2'), clock.now().getTime() + 1000)
  await assert.rejects(
    gate.approveAndSubmit(owner, bizDraft.idempotencyKey, {
      draftRevision: 1, knowledgeRevisions: [], audience: [peer], grantVersion: 'g1', acknowledgedRedLines: true,
    }),
    err => err instanceof OutboundError && err.status === 409 && err.code === 'stale_approval',
  )
  assert.equal(writes.length, 0)

  // Poison batch dead-letter after 3 attempts.
  const b1 = store.funnel.recordBatchFailure('s1', 'v1', [msg('x')], 'bad json', 100, 3)
  const b2 = store.funnel.recordBatchFailure('s1', 'v1', [msg('x')], 'bad json', 200, 3)
  const b3 = store.funnel.recordBatchFailure('s1', 'v1', [msg('x')], 'bad json', 300, 3)
  assert.deepEqual([b1.dead, b2.dead, b3.dead], [false, false, true])
  assert.equal(store.funnel.listDeadLetters('s1').length, 1)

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

  const funnelRes = await request(`${url}/api/funnel`, { headers: { 'X-MEC-Token': token } })
  assert.equal(funnelRes.status, 200)
  const funnelBody = await funnelRes.json() as { pureRead: boolean, counts: { total_open: number } }
  assert.equal(funnelBody.pureRead, true)
  assert.equal(funnelBody.counts.total_open, 0)

  const draftRes = await request(`${url}/api/drafts`, {
    method: 'POST',
    headers: { 'X-MEC-Token': token, 'Content-Type': 'application/json' },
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
