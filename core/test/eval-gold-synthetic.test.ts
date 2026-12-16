import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import {
  buildChiefInstructions,
  ChiefAgent,
  DEFAULT_CHIEF_MEMORY_TOKEN_BUDGET,
  estimateMemoryTokens,
  scoreMemoryRelevance,
} from '../chief/agent.ts'
import { VirtualClock } from '../clock.ts'
import { UNVERIFIED_BADGE } from '../contract/validate.ts'
import { CardRouter } from '../derive/card-router.ts'
import {
  accepted,
  directed,
  intakeEligibility,
  loadIntakeMemoryContext,
  requestOf,
  type ChatLine,
  type ChatScope,
} from '../derive/chat-intake.ts'
import { ChatWorker, createDeterministicTriageModel } from '../derive/chat-worker.ts'
import { formatRef, type Change, type Ref } from '../domain.ts'
import type { ChatModelPort, ChatTurnRequest } from '../model/local-gateway.ts'
import { ModelFailure } from '../model/structured.ts'
import type { UserSessionConnector } from '../ports.ts'
import { Store } from '../storage/store.ts'
import {
  buildSyntheticGoldBundle,
  createSyntheticGoldModel,
  runSyntheticGoldEval,
  SYNTHETIC_REFS,
} from '../tools/eval/eval-synthetic-gold.ts'
import {
  disambiguateStreamCollisions,
  runFunnelEval,
  scopeMessageRefForStream,
} from '../tools/eval/funnel-eval.ts'

const owner = 'owner'
const tenant = 'synth'
const me = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: 'owner_01' })
const peerA = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: 'peer_a' })
const peerB = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: 'peer_b' })
const group1 = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: 'oc_group_synth_1' })
const dm1 = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: 'oc_dm_synth_1' })
const msg = (id: string) => formatRef({ platform: 'feishu', tenant, kind: 'message', nativeId: id })

it('loads owner memory aliases, entity aliases, work-brain KB, and active rules during chat-intake & ChatWorker triage', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'a4-intake-mem-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const brainDir = join(dir, 'work-brain')
  mkdirSync(join(brainDir, 'people'), { recursive: true })
  writeFileSync(join(brainDir, 'MEMORY.md'), '# Work Memory\n- 发布窗口约定：每周四 18:00 截止\n', 'utf8')
  writeFileSync(join(brainDir, 'people', 'peer_a.md'), '# peer_a\nopen_id: ou_synth_peer_a\naliases: collab_a, 协同方A\n', 'utf8')

  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const nowIso = '2026-12-04T02:00:00.000Z'

  store.directory(group1, { ref: group1, kind: 'group', title: '合成研发群' }, nowIso)
  store.participant({ ref: peerA, displayName: 'peer_a', kind: 'human' }, nowIso)
  store.superAgent.writeMemory({
    owner,
    section: 'user',
    project: 'global',
    key: 'owner_aliases',
    value: '["synth_nick","组长代号"]',
    origin: 'owner_local',
    at: 1000,
  })
  store.superAgent.writeMemory({
    owner,
    section: 'fact',
    project: 'proj-alpha',
    key: 'alias:peer_a',
    value: `${peerA}, peer_a, collab_a`,
    origin: 'owner_local',
    at: 1100,
  })
  store.superAgent.writeMemory({
    owner,
    section: 'fact',
    project: 'proj-alpha',
    key: 'release_rule',
    value: '每周四封版需要确认压测报告',
    origin: 'owner_local',
    at: 1200,
  })

  const scope: ChatScope = {
    owner,
    project: 'proj-alpha',
    connector: 'larkx',
    sessionOwner: me,
    stream: group1,
    aliases: [],
    sensitivity: 'normal',
    workBrainDir: brainDir,
  }
  const lineByAlias: ChatLine = {
    id: msg('m_alias_1'),
    author: peerA,
    own: false,
    at: nowIso,
    text: '请 组长代号 今天下班前核对一下压测报告',
    mentions: [],
  }

  // Without memory context, scope.aliases is empty so group message would look unaddressed.
  assert.equal(intakeEligibility(lineByAlias, scope, 'group', new Map()), 'unaddressed')

  // With loadIntakeMemoryContext, owner alias + entity alias + active memory/KB are resolved!
  const memCtx = loadIntakeMemoryContext(store, scope, [lineByAlias])
  assert.ok(memCtx.ownerAliases.includes('组长代号'))
  assert.ok(memCtx.entityAliases.some(e => e.ref === peerA && e.name === 'peer_a'))
  assert.ok(memCtx.entityAliases.some(e => e.ref === 'ou_synth_peer_a' && e.aliases.includes('collab_a')))
  assert.ok(memCtx.memories.some(m => m.key === 'release_rule'))
  assert.equal(directed(lineByAlias, scope, 'group', new Map(), memCtx), true)

  const req = requestOf(scope, 'group', [lineByAlias], [], [], new Map(), memCtx)
  const reqPayload = JSON.parse(req.context) as { memoryContext?: { ownerAliases?: string[], memories?: unknown[] } }
  assert.ok(reqPayload.memoryContext?.ownerAliases?.includes('组长代号'))
  assert.ok((reqPayload.memoryContext?.memories?.length ?? 0) >= 1)

  // accepted() resolves counterparty using entity alias ("collab_a" -> peerA Ref)
  const resolvedSignals = accepted(scope, 'v1', 'synth-model', 'group', [lineByAlias], [], [], [
    {
      kind: 'request',
      anchor: lineByAlias.id,
      refersTo: null,
      summary: '核对压测报告',
      quote: '核对一下压测报告',
      counterparty: 'collab_a',
      dueAt: null,
    },
  ], undefined, memCtx)
  assert.equal(resolvedSignals.length, 1)
  assert.equal(resolvedSignals[0]!.peer, peerA)

  // ChatWorker uses triageModel and falls back deterministically when offline (transport failure),
  // AND degrades ungrounded state assertions / markup via validateVerdict + degradeChatTitle.
  const clock = new VirtualClock(nowIso)
  const ev1: Change = {
    id: msg('cw_1'),
    kind: 'message.created',
    stream: group1,
    author: peerA,
    authorKind: 'human',
    isSelf: false,
    occurredAt: '2026-12-04T01:50:00.000Z',
    cursor: JSON.stringify(['oc_group_synth_1', '1', msg('cw_1')]),
    content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '请 组长代号 帮我核对发布配置，MR 已合入待确认' }] }] },
  }
  store.ingest('larkx', ev1, group1, false, nowIso, me)

  const connector: UserSessionConnector = {
    archiveAccess: 'private',
    me: async () => ({ owner: me, grantVersion: 'g1' }),
    resolve: async alias => alias,
    streams: async () => ({ items: [group1], gaps: [] }),
    probe: async () => ({ live: 'none', history: 'range', actions: {} }),
    status: async () => ({ link: 'online' }),
    async *watch() {},
    backfill: async () => ({ items: [], gaps: [] }),
    write: async () => ({ state: 'unsupported' }),
    reconcile: async () => ({ state: 'unknown' }),
    revoke: async () => {},
    conversation: async () => ({ ref: group1, kind: 'group', title: '合成研发群' }),
    confirmMessages: async (_o, rows) => new Set(rows.map(r => r.id)),
  }

  let triageCalls = 0
  const offlineTriageModel = {
    model: 'triage-gateway',
    async generate(): Promise<never> {
      triageCalls += 1
      throw new ModelFailure('transport')
    },
  }
  const worker = new ChatWorker(
    store,
    clock,
    {
      scopes: [{ ...scope, reminders: true }],
      triageModel: offlineTriageModel,
      deterministicFallback: true,
    },
    { larkx: connector },
    () => true,
  )
  worker.registered('larkx', me, group1, 'g1')
  worker.start()
  t.after(() => worker.stop())
  await clock.advanceBy(120_000)

  assert.equal(triageCalls, 1)
  const observed = store.superAgent.listObserve(owner)
  assert.ok(observed.some(o => o.anchor === ev1.id && o.model === 'deterministic-offline-triage-v1'))
  // Ungrounded state phrase ("已合入") in deterministic/model summary is degraded cleanly to L3!
  const cands = store.superAgent.listCandidates(owner)
  assert.ok(cands.some(c => c.anchor === ev1.id && c.tier === 'L3' && !c.title.includes('[卡片]')))

  // Deterministic triage model standalone check
  const det = createDeterministicTriageModel()
  const detOut = await det.generate(requestOf(scope, 'dm', [lineByAlias], [], []))
  assert.equal(detOut.items.length, 1)
  assert.equal(detOut.items[0]!.confidence, 'low')
})

it('ChiefAgent ranks all memory beyond item #20 within <=2000 tokens, enforces sensitivity, and degrades ungrounded answers', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'a4-chief-mem-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const clock = new VirtualClock('2026-12-04T06:00:00.000Z')

  // Seed 55 memory records: items 1..49 are unrelated, item #25 and #50 match query "project-zephyr 灰度观测窗口",
  // and item #55 is L4 sensitive!
  for (let i = 1; i <= 54; i += 1) {
    const key = i === 25
      ? 'zephyr_canary_checklist'
      : i === 50
        ? 'project_zephyr_observation_window'
        : `filler_item_${String(i).padStart(2, '0')}`
    const value = i === 25
      ? 'project-zephyr 灰度观测 checklist 需核对错误率'
      : i === 50
        ? 'project-zephyr 灰度观测窗口固定为 48 小时，不可提前结束'
        : `无关背景记忆条目 ${i} 用于验证排名与 token 预算裁剪逻辑是否正常工作`
    store.superAgent.writeMemory({
      owner,
      section: i % 2 === 0 ? 'fact' : 'memory',
      project: i === 50 || i === 25 ? 'project-zephyr' : 'other-proj',
      key,
      value,
      origin: 'owner_local',
      at: 1_000 + i,
    })
  }
  store.superAgent.writeMemory({
    owner,
    section: 'fact',
    project: 'private',
    key: 'l4_secret_token_policy',
    value: 'project-zephyr 高敏凭证绝不能传给普通外部会话',
    sourceRef: 'private-brain/secret',
    origin: 'owner_local',
    at: 2_000,
  })

  const allMemory = store.superAgent.listMemory(owner)
  assert.equal(allMemory.length, 55)

  // 1. Ranked retrieval retrieves item #50 and #25 even though they are past index 20!
  const rankedNormal = scoreMemoryRelevance(allMemory, 'project-zephyr 灰度观测窗口是多久？', {
    defaultProject: 'project-zephyr',
    maxSensitivity: 'normal',
    maxTokens: DEFAULT_CHIEF_MEMORY_TOKEN_BUDGET,
  })
  assert.ok(rankedNormal.totalTokens <= 2000)
  assert.equal(rankedNormal.droppedBySensitivity, 1)
  assert.ok(rankedNormal.selected.slice(0, 3).some(s => s.record.key === 'project_zephyr_observation_window'))
  assert.ok(rankedNormal.selected.slice(0, 5).some(s => s.record.key === 'zephyr_canary_checklist'))
  assert.equal(rankedNormal.selected.some(s => s.record.key === 'l4_secret_token_policy'), false)

  // 2. buildChiefInstructions respects token budget instead of blind slice(0, 20)
  const manyLines = Array.from({ length: 40 }, (_, idx) => `[fact/p] k${idx}: 短记忆_${idx}`)
  const instr = buildChiefInstructions(manyLines)
  assert.ok(instr.includes('k35: 短记忆_35'))
  const hugeLines = Array.from({ length: 60 }, (_, idx) => `[fact/p] k${idx}: ${'长记忆内容'.repeat(30)}_${idx}`)
  const cappedInstr = buildChiefInstructions(hugeLines)
  const memorySection = cappedInstr.split('已确认的本人长期记忆（只作偏好与背景参考）：\n')[1] ?? ''
  assert.ok(estimateMemoryTokens(memorySection) <= 2000)

  // 3. ChiefAgent.ask() injects item #50 into instructions AND degrades ungrounded state assertions!
  store.directory(dm1, { ref: dm1, kind: 'dm', title: 'peer_a' }, clock.now().toISOString())
  store.ingest('larkx', {
    id: msg('chief_ev_1'),
    kind: 'message.created',
    stream: dm1,
    author: peerA,
    authorKind: 'human',
    isSelf: false,
    occurredAt: '2026-12-04T03:00:00.000Z',
    content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '请确认 project-zephyr 发布单状态' }] }] },
  }, dm1, false, clock.now().toISOString(), me)

  const capturedInstructions: string[] = []
  let turnIndex = 0
  const ungroundedModel: ChatModelPort = {
    model: 'synth-chief-v1',
    async turn(req: ChatTurnRequest) {
      capturedInstructions.push(req.instructions)
      turnIndex += 1
      if (turnIndex === 1) {
        return {
          text: '',
          model: 'synth-chief-v1',
          latencyMs: 3,
          usage: { inputTokens: 80, cachedInputTokens: 0, outputTokens: 20, totalTokens: 100 },
          toolCalls: [{ callId: 'c1', name: 'search_events', argumentsJson: JSON.stringify({ query: 'project-zephyr' }) }],
        }
      }
      // Hallucinates terminal entity state ("已合入") without calling get_entity_status!
      return {
        text: 'project-zephyr 发布单已合入，可以立即上线。',
        model: 'synth-chief-v1',
        latencyMs: 4,
        usage: { inputTokens: 100, cachedInputTokens: 50, outputTokens: 25, totalTokens: 125 },
        toolCalls: [],
      }
    },
  }

  const chief = new ChiefAgent(ungroundedModel, undefined, () => clock.now().getTime())
  const res = await chief.ask(
    { question: 'project-zephyr 灰度观测窗口和发布单状态是什么？' },
    { owner, store, clock, origin: 'owner_local', defaultProject: 'project-zephyr', maxSensitivity: 'normal' },
  )
  assert.ok(capturedInstructions[0]!.includes('project_zephyr_observation_window'))
  assert.equal(capturedInstructions[0]!.includes('l4_secret_token_policy'), false)
  assert.equal(res.validation?.outcome, 'degraded')
  assert.equal(res.validation?.badge, UNVERIFIED_BADGE)
  assert.ok(res.answer.includes(UNVERIFIED_BADGE))
  assert.equal(res.answer.includes('已合入'), false)

  // 4. When fresh entity evidence IS grounded via get_entity_status, grounded state answer is ACCEPTED!
  const groundedEntity = formatRef({ platform: 'bytedance', tenant: 'mr', kind: 'entity', nativeId: 'synth/repo#42' })
  store.record({
    status: 'ok',
    entityKey: groundedEntity,
    entityType: 'codebase.mr',
    observedAt: '2026-12-04T05:55:00.000Z',
    fields: { status: '已合入', lifecycle: 'terminal' },
    freshness: { maxAgeSec: 3600, swrSec: 600, sieSec: 86400 },
    source: { capability: 'codebase-mr', command: 'get', args: ['42'] },
  }, '2026-12-04T05:55:00.000Z')

  let groundedStep = 0
  const groundedModel: ChatModelPort = {
    model: 'synth-chief-v1',
    async turn() {
      groundedStep += 1
      if (groundedStep === 1) {
        return {
          text: '',
          model: 'synth-chief-v1',
          latencyMs: 3,
          usage: { inputTokens: 50, cachedInputTokens: 0, outputTokens: 15, totalTokens: 65 },
          toolCalls: [{ callId: 'c2', name: 'get_entity_status', argumentsJson: JSON.stringify({ entityKey: groundedEntity }) }],
        }
      }
      return {
        text: 'MR #42 已合入。',
        model: 'synth-chief-v1',
        latencyMs: 3,
        usage: { inputTokens: 60, cachedInputTokens: 30, outputTokens: 15, totalTokens: 75 },
        toolCalls: [],
      }
    },
  }
  const groundedRes = await new ChiefAgent(groundedModel, undefined, () => clock.now().getTime()).ask(
    { question: 'MR #42 状态？' },
    { owner, store, clock, origin: 'owner_local' },
  )
  assert.equal(groundedRes.validation?.outcome, 'accepted')
  assert.equal(groundedRes.answer, 'MR #42 已合入。')
})

it('splits G001-G005 batch digest cards with distinct per-row quotes & anchors and isolates shared DM localMsgIds (G062/G063)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'a4-synth-gold-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())

  // 1. Direct CardRouter check: 5-item batch card produces 5 distinct quotes & anchors (never 1 shared quote).
  const bundle = buildSyntheticGoldBundle()
  const router = new CardRouter({ store, owner, tenant, observeOnly: true })
  const batchEvent = bundle.events[0]!
  const outcome = router.route(batchEvent, bundle.participants.find(p => p.ref === batchEvent.author), Date.parse(batchEvent.occurredAt), 'synth-proj')
  assert.equal(outcome.candidates.length, 5)
  const uniqueQuotes = new Set(outcome.candidates.map(c => c.quote))
  const uniqueAnchors = new Set(outcome.candidates.map(c => c.anchor))
  assert.equal(uniqueQuotes.size, 5)
  assert.equal(uniqueAnchors.size, 5)

  // 2. Shared DM localMsgIds disambiguation keys on (stream, messageRef) so G062 & G063 never collide.
  const dmEvA = bundle.events.find(e => e.stream === SYNTHETIC_REFS.dmA)!
  const dmEvB = bundle.events.find(e => e.stream === SYNTHETIC_REFS.dmB)!
  assert.equal(dmEvA.id, dmEvB.id)
  const disambig = disambiguateStreamCollisions([dmEvA, dmEvB])
  assert.equal(disambig.collidedCount, 1)
  assert.notEqual(disambig.events[0]!.id, disambig.events[1]!.id)
  assert.equal(disambig.events[0]!.id, scopeMessageRefForStream(SYNTHETIC_REFS.dmA, dmEvA.id))
  assert.equal(disambig.events[1]!.id, scopeMessageRefForStream(SYNTHETIC_REFS.dmB, dmEvB.id))

  // 3. Full synthetic gold suite (batch split G001-G005 + DM G062/G063 + dynamic SoR resolution + 0 noise)
  const suite = await runSyntheticGoldEval()
  assert.equal(suite.passed, true, JSON.stringify(suite, null, 2))
  assert.deepEqual(suite.checks, {
    batchSplitAllFiveHit: true,
    dmLocalMsgIdsIsolated: true,
    dynamicSorResolved: true,
    zeroNoiseInL1L2: true,
  })
  assert.equal(suite.report.metrics.hitL1L2, 7)
  assert.equal(suite.report.metrics.recallL1L2, 1)
  assert.equal(suite.report.metrics.falseDone, 0)
  assert.equal(suite.report.metrics.terminalReopened, 0)

  // 4. Chronological SoR timeline replay (without sorProvider): terminal observation at T1 > T0 closes card!
  const chronologicalBundle = buildSyntheticGoldBundle({ includeTerminalSorInTimeline: true })
  const chronoReport = await runFunnelEval(chronologicalBundle, { model: createSyntheticGoldModel() })
  assert.equal(chronoReport.metrics.hitL1L2, 7)
  assert.equal(chronoReport.metrics.terminalReopened, 0)
  assert.equal(chronoReport.metrics.falseDone, 0)
  assert.ok((chronoReport.diagnostics?.reconciledTerminalEntities ?? 0) >= 1)
})
