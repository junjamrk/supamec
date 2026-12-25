import { createFeishuPack } from '../../packs/feishu/index.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { InMemoryTestVault } from '../security/vault.ts'
import {
  defaultBannedPhrases,
  findBannedPhrases,
  findManagedBusinessTerminalStateAssertions,
  findMarkupResidue,
  hasEntityStateAssertion,
  stripMarkupResidue,
} from '../contract/banned.ts'
import {
  CONCLUSION_MAX_CHARS,
  createVerdictSchema,
  DEFAULT_SAFE_ACTION_PROTOCOLS,
  WHY_MAX_CHARS,
  verdictSchema,
} from '../contract/verdict.ts'
import {
  degradeChatTitle,
  degradeChiefAnswer,
  validateConversationalResponse,
  validateVerdict,
} from '../contract/validate.ts'
import type { EntityFreshnessEntry, VerdictContext } from '../contract/validate.ts'
import type { Freshness, Ref } from '../domain.ts'
import { readingSource } from './reading-source-fixture.ts'
import { createEngine } from '../main.ts'
import type { ChatModelPort } from '../ports.ts'
import type { ModelPort, ModelRequest } from '../ports.ts'
import { loopbackClient } from './loopback.ts'

const NOW = new Date('2026-12-04T12:00:00.000Z')
const EVENT_A: Ref = 'ref:lark/t1/message/m1'
const EVENT_B: Ref = 'ref:lark/t1/message/m2'
const ENTITY_FRESH = 'ref:codebase/t1/entity/mr-1'

const STANDARD_FRESHNESS: Freshness = {
  maxAgeSec: 60,
  swrSec: 120,
  sieSec: 300,
}

function isoOffsetSec(offsetSec: number): string {
  return new Date(NOW.getTime() + offsetSec * 1000).toISOString()
}

function makeContext(overrides: Partial<VerdictContext> = {}): VerdictContext {
  return {
    now: NOW,
    allowedEvents: new Set([EVENT_A]),
    entities: new Map<string, EntityFreshnessEntry>([
      [ENTITY_FRESH, { lastConfirmedAt: isoOffsetSec(-30), freshness: STANDARD_FRESHNESS }],
    ]),
    allowedKnowledgeRevisions: new Set(['kr-1']),
    allowedDecisionRefs: new Set(['dec-1']),
    ...overrides,
  }
}

describe('banned phrases and markup detection', () => {
  it('includes all 14 RFC 12.2 phrases verbatim and matches ASCII case-insensitively', () => {
    assert.equal(defaultBannedPhrases.length, 14)
    assert.deepEqual(findBannedPhrases('作为 ai 回复'), ['作为 AI'])
    assert.deepEqual(findBannedPhrases('Please note FYI', ['  ', '', 'fyi', 'FYI']), ['fyi'])
  })

  it('distinguishes whole-word English state assertions from substrings', () => {
    assert.equal(hasEntityStateAssertion('MR already merged'), true)
    assert.equal(hasEntityStateAssertion('PR已Approved'), true)
    assert.equal(hasEntityStateAssertion('Build FAILED on main'), true)
    assert.equal(hasEntityStateAssertion('unmerged branch'), false)
    assert.equal(hasEntityStateAssertion('spending review'), false)
    assert.equal(hasEntityStateAssertion('disclosed report'), false)
    assert.equal(hasEntityStateAssertion('unresolved question'), false)
  })

  it('strips card JSON, fences, and UI tokens safely', () => {
    const samples = [
      '审批请求 {"tag":"div","text":"含}括号"} 请看',
      '前缀 {"tag":"div" 截断内容',
      '通知\n```json\n{"a": 1}\n```\n详情',
      '  [卡片] 点击右侧高亮原消息 讨论接口  ',
      '抬头 "tag": "lark_md" 正文',
      '{[卡片]"nested": true} 保留文本',
    ]
    for (const sample of samples) {
      const cleaned = stripMarkupResidue(sample)
      assert.deepEqual(findMarkupResidue(cleaned), [], `residual markup in: ${cleaned}`)
    }
    assert.equal(stripMarkupResidue('审批请求 {"tag":"div","text":"含}括号"} 请看'), '审批请求 请看')
    assert.equal(stripMarkupResidue('前缀 {"tag":"div" 截断内容'), '前缀')
    assert.equal(stripMarkupResidue('通知\n```json\n{"a": 1}\n```\n详情'), '通知 详情')
    assert.equal(stripMarkupResidue('  [卡片] 点击右侧高亮原消息 讨论接口  '), '讨论接口')
    assert.equal(stripMarkupResidue('{[卡片]"nested": true} 保留文本'), '保留文本')
  })
})

describe('validateVerdict', () => {
  it('accepts a valid verdict and trims conclusion and why', () => {
    const raw = {
      conclusion: '  MR 已合入主干  ',
      state: 'done',
      evidence: {
        events: [EVENT_A],
        entities: [ENTITY_FRESH],
        knowledgeRevisions: ['kr-1'],
        decisionRefs: ['dec-1'],
      },
      action: {
        kind: 'open_link',
        target: 'https://example.com/mr/1?owner=a@b.com',
      },
      why: '  CI 已通过且主干已合入  ',
    }
    const result = validateVerdict(raw, makeContext())
    if (!result.ok) assert.fail(`expected valid verdict, got: ${JSON.stringify(result.violations)}`)
    assert.equal(result.verdict.conclusion, 'MR 已合入主干')
    assert.equal(result.verdict.why, 'CI 已通过且主干已合入')
    assert.deepEqual(verdictSchema.parse(raw), result.verdict)
  })

  it('accepts safe http URLs by default, allows pack-registered protocols, and rejects unsafe targets', (t) => {

    for (const target of ['http://localhost:3000/items', 'https://example.com/mr/1']) {
      const res = validateVerdict({
        conclusion: '查看链接',
        evidence: { events: [EVENT_A], entities: [] },
        action: { kind: 'open_link', target },
      }, makeContext())
      assert.equal(res.ok, true, `expected safe target: ${target}`)
    }

    // Without pack registration, lark: is NOT hardcoded in core
    const larkDefaultRejected = validateVerdict({
      conclusion: '查看链接',
      evidence: { events: [EVENT_A], entities: [] },
      action: { kind: 'open_link', target: 'lark://applink.feishu.cn/client/chat/open?id=1' },
    }, makeContext())
    assert.equal(larkDefaultRejected.ok, false)

    // With per-context allowedActionProtocols or pack registration, lark: is permitted
    const larkPerCtx = validateVerdict({
      conclusion: '查看链接',
      evidence: { events: [EVENT_A], entities: [] },
      action: { kind: 'open_link', target: 'lark://applink.feishu.cn/client/chat/open?id=1' },
    }, makeContext({ allowedActionProtocols: ['https:', 'http:', 'lark:'] }))
    assert.equal(larkPerCtx.ok, true)

    const pack = createFeishuPack()
    const protocols = [...DEFAULT_SAFE_ACTION_PROTOCOLS, ...(pack.policyDefaults?.allowedActionProtocols ?? [])]
    for (const target of ['lark://applink.feishu.cn/client/chat/open?id=1', 'lark:open']) {
      const res = validateVerdict({
        conclusion: '查看链接',
        evidence: { events: [EVENT_A], entities: [] },
        action: { kind: 'open_link', target },
      }, makeContext({ allowedActionProtocols: protocols }))
      assert.equal(res.ok, true, `expected pack-registered safe target: ${target}`)
    }

    const unsafeTargets = [
      'javascript:alert(1)',
      'data:text/html,hi',
      'file:///etc/passwd',
      'https://user:pass@example.com/mr/1',
      'https://user@example.com/mr/1',
      'https://@example.com/mr/1',
      'https://example.com/a b',
      ' https://example.com/mr/1',
      'lark://',
    ]
    for (const target of unsafeTargets) {
      const res = validateVerdict({
        conclusion: '查看链接',
        evidence: { events: [EVENT_A], entities: [] },
        action: { kind: 'open_link', target },
      }, makeContext({ allowedActionProtocols: protocols }))
      if (res.ok) assert.fail(`expected unsafe target to fail: ${target}`)
      assert.equal(res.violations.some(v => v.code === 'invalid_schema' && v.field === 'action.target'), true)
      assert.equal(createVerdictSchema(protocols).safeParse({
        conclusion: '查看链接',
        evidence: { events: [EVENT_A], entities: [] },
        action: { kind: 'open_link', target },
      }).success, false)
    }
  })

  it('reports invalid_schema for malformed shapes, unknown fields, and invalid refs', () => {
    const cases: unknown[] = [
      null,
      { conclusion: '   ', evidence: { events: [], entities: [] } },
      { conclusion: '有效标题', evidence: { events: ['not-a-ref'], entities: [] } },
      { conclusion: '有效标题', evidence: { events: [], entities: ['  '] } },
      { conclusion: '有效标题', evidence: { events: [], entities: [] }, extraField: true },
      { conclusion: '有效标题', state: 'unknown_state', evidence: { events: [], entities: [] } },
      { conclusion: '有效标题', why: '  ', evidence: { events: [], entities: [] } },
    ]
    for (const bad of cases) {
      const res = validateVerdict(bad, makeContext())
      if (res.ok) assert.fail(`expected invalid_schema for: ${JSON.stringify(bad)}`)
      assert.equal(res.violations.every(v => v.code === 'invalid_schema'), true)
    }
  })

  it('counts Unicode code points for conclusion and why limits and rejects newlines in conclusion', () => {
    const exactZh = '字'.repeat(CONCLUSION_MAX_CHARS)
    const exactEmoji = '🚀'.repeat(CONCLUSION_MAX_CHARS)
    const exactWhy = '🎯'.repeat(WHY_MAX_CHARS)

    assert.equal(exactEmoji.length, CONCLUSION_MAX_CHARS * 2)
    assert.equal(validateVerdict({
      conclusion: exactZh,
      why: exactWhy,
      evidence: { events: [], entities: [] },
    }, makeContext()).ok, true)
    assert.equal(validateVerdict({
      conclusion: exactEmoji,
      evidence: { events: [], entities: [] },
    }, makeContext()).ok, true)

    const overConclusion = validateVerdict({
      conclusion: '🚀'.repeat(CONCLUSION_MAX_CHARS + 1),
      why: '字'.repeat(WHY_MAX_CHARS + 1),
      evidence: { events: [], entities: [] },
    }, makeContext())
    if (overConclusion.ok) assert.fail('expected too_long violations')
    assert.deepEqual(
      overConclusion.violations.map(v => `${v.code}:${v.field}`),
      ['too_long:conclusion', 'too_long:why'],
    )

    for (const multiline of ['第一行\n第二行', '第一行\r\n第二行', '尾部换行\n']) {
      const res = validateVerdict({
        conclusion: multiline,
        evidence: { events: [], entities: [] },
      }, makeContext())
      if (res.ok) assert.fail(`expected too_long for multiline conclusion: ${JSON.stringify(multiline)}`)
      assert.equal(res.violations.some(v => v.code === 'too_long' && v.field === 'conclusion'), true)
      assert.equal(verdictSchema.safeParse({
        conclusion: multiline,
        evidence: { events: [], entities: [] },
      }).success, false)
    }
  })

  it('reports ungrounded_state when state assertion lacks evidence.entities', () => {
    const res = validateVerdict({
      conclusion: '审批单已通过',
      why: '构建失败且 pending',
      evidence: { events: [EVENT_A], entities: [] },
    }, makeContext())
    if (res.ok) assert.fail('expected ungrounded_state violations')
    assert.deepEqual(
      res.violations.map(v => `${v.code}:${v.field}`),
      ['ungrounded_state:conclusion', 'ungrounded_state:why'],
    )

    const grounded = validateVerdict({
      conclusion: '审批单已通过',
      evidence: { events: [EVENT_A], entities: [ENTITY_FRESH] },
    }, makeContext())
    assert.equal(grounded.ok, true)
  })

  it('enforces entity freshness for FRESH, SWR, SIE with error, EXPIRED, and future timestamps', () => {
    const timeoutErr = { kind: 'timeout' as const, message: 'timed out' }
    const fresh: EntityFreshnessEntry = { lastConfirmedAt: isoOffsetSec(-59), freshness: STANDARD_FRESHNESS }
    const swr: EntityFreshnessEntry = { lastConfirmedAt: isoOffsetSec(-120), freshness: STANDARD_FRESHNESS }
    const expiredInSieWithErr: EntityFreshnessEntry = {
      lastConfirmedAt: isoOffsetSec(-250),
      freshness: STANDARD_FRESHNESS,
      error: timeoutErr,
    }
    const expiredInSieNoErr: EntityFreshnessEntry = {
      lastConfirmedAt: isoOffsetSec(-250),
      freshness: STANDARD_FRESHNESS,
    }
    const expiredPastSieWithErr: EntityFreshnessEntry = {
      lastConfirmedAt: isoOffsetSec(-360),
      freshness: STANDARD_FRESHNESS,
      error: timeoutErr,
    }
    const futureConfirmed: EntityFreshnessEntry = {
      lastConfirmedAt: isoOffsetSec(1),
      freshness: STANDARD_FRESHNESS,
    }
    const futureRecorded: EntityFreshnessEntry = {
      lastConfirmedAt: isoOffsetSec(-10),
      recordedAt: isoOffsetSec(5),
      freshness: STANDARD_FRESHNESS,
    }

    const ctx = makeContext({
      entities: new Map([
        ['fresh', fresh],
        ['swr', swr],
        ['sie-ok', expiredInSieWithErr],
        ['stale-no-err', expiredInSieNoErr],
        ['stale-past-sie', expiredPastSieWithErr],
        ['future-confirmed', futureConfirmed],
        ['future-recorded', futureRecorded],
      ]),
    })

    for (const key of ['fresh', 'swr', 'sie-ok']) {
      assert.equal(validateVerdict({
        conclusion: 'MR 已合入',
        evidence: { events: [], entities: [key] },
      }, ctx).ok, true, `expected usable: ${key}`)
    }

    for (const key of ['stale-no-err', 'stale-past-sie']) {
      const res = validateVerdict({
        conclusion: 'MR 已合入',
        evidence: { events: [], entities: [key] },
      }, ctx)
      if (res.ok) assert.fail(`expected stale_entity for: ${key}`)
      assert.deepEqual(res.violations.map(v => v.code), ['stale_entity'])
    }

    for (const key of ['future-confirmed', 'future-recorded']) {
      const res = validateVerdict({
        conclusion: 'MR 已合入',
        evidence: { events: [], entities: [key] },
      }, ctx)
      if (res.ok) assert.fail(`expected out_of_scope_ref for: ${key}`)
      assert.deepEqual(res.violations.map(v => v.code), ['out_of_scope_ref'])
    }
  })

  it('rejects out_of_scope_ref for missing events, entities, knowledgeRevisions, and decisionRefs', () => {
    const ctxWithoutOptionalSets = makeContext({
      allowedKnowledgeRevisions: undefined,
      allowedDecisionRefs: undefined,
    })
    const res = validateVerdict({
      conclusion: '请查看事项',
      evidence: {
        events: [EVENT_B],
        entities: ['ref:codebase/t1/entity/missing'],
        knowledgeRevisions: ['kr-1'],
        decisionRefs: ['dec-1'],
      },
    }, ctxWithoutOptionalSets)
    if (res.ok) assert.fail('expected out_of_scope_ref violations')
    assert.deepEqual(res.violations.map(v => `${v.code}:${v.field}`), [
      'out_of_scope_ref:evidence.events[0]',
      'out_of_scope_ref:evidence.entities[0]',
      'out_of_scope_ref:evidence.knowledgeRevisions[0]',
      'out_of_scope_ref:evidence.decisionRefs[0]',
    ])
  })

  it('rejects every default banned phrase and extra banned phrases', () => {
    for (const phrase of defaultBannedPhrases) {
      const res = validateVerdict({
        conclusion: `说明${phrase}`,
        evidence: { events: [], entities: [] },
      }, makeContext())
      if (res.ok) assert.fail(`expected rejection for: ${phrase}`)
      assert.equal(res.violations.some(v => v.code === 'banned_phrase'), true)
    }

    const extraRes = validateVerdict({
      conclusion: '正常标题',
      why: '顺便说明 custom_ban 情况',
      evidence: { events: [], entities: [] },
    }, makeContext({ extraBannedPhrases: ['CUSTOM_BAN', '   '] }))
    if (extraRes.ok) assert.fail('expected banned_phrase for extra phrase')
    assert.deepEqual(extraRes.violations.map(v => `${v.code}:${v.field}`), ['banned_phrase:why'])
  })

  it('rejects markup residue and collects all violations in one pass', () => {
    const res = validateVerdict({
      conclusion: '已合入 点击右侧高亮原消息 {"tag":"div"}',
      why: '```json\n{"ok":true}\n``` 仅供参考',
      action: { kind: 'open_link', target: 'javascript:void(0)' },
      evidence: { events: [EVENT_B], entities: [] },
    }, makeContext())
    if (res.ok) assert.fail('expected multiple violations')
    const codes = new Set(res.violations.map(v => v.code))
    assert.equal(codes.has('invalid_schema'), true)
    assert.equal(codes.has('ungrounded_state'), true)
    assert.equal(codes.has('out_of_scope_ref'), true)
    assert.equal(codes.has('banned_phrase'), true)
    assert.equal(codes.has('markup_residue'), true)

    const inlineCode = validateVerdict({
      conclusion: '检查 `main` 分支配置',
      evidence: { events: [], entities: [] },
    }, makeContext())
    assert.equal(inlineCode.ok, true)
  })
})

describe('fallback helpers', () => {
  it('degradeChatTitle slices first 30 Unicode code points after stripping markup', () => {
    const longEmoji = `[卡片] {"tag":"div"} ${'🚀'.repeat(35)}`
    const res = degradeChatTitle(longEmoji, EVENT_A)
    assert.equal(res.badge, '未查证')
    assert.equal([...res.verdict.conclusion].length, 30)
    assert.equal(res.verdict.conclusion, '🚀'.repeat(30))
    assert.deepEqual(res.verdict.evidence, { events: [EVENT_A], entities: [] })
    assert.equal(verdictSchema.safeParse(res.verdict).success, true)

    const empty = degradeChatTitle('  [卡片] {"tag":"div"} 点击右侧  ', EVENT_A)
    assert.equal(empty.verdict.conclusion, '未查证消息')
    assert.equal(empty.badge, '未查证')
  })

  it('degradeChiefAnswer lists obligations without asserting state or banned phrases', () => {
    const empty = degradeChiefAnswer([])
    assert.equal(empty.badge, '未查证')
    assert.equal(empty.verdict.conclusion, '暂无相关义务')
    assert.deepEqual(empty.items, [])
    assert.equal(verdictSchema.safeParse(empty.verdict).success, true)
    assert.equal(validateVerdict(empty.verdict, makeContext()).ok, true)

    const populated = degradeChiefAnswer([
      { conclusion: '[卡片] 发布单确认', entityKey: ENTITY_FRESH, eventRef: EVENT_A },
      { conclusion: '重复引用检查', entityKey: ENTITY_FRESH, eventRef: EVENT_A },
      { conclusion: '空白实体忽略', entityKey: '   ' },
    ])
    assert.equal(populated.badge, '未查证')
    assert.equal([...populated.verdict.conclusion].length <= CONCLUSION_MAX_CHARS, true)
    assert.equal(hasEntityStateAssertion(populated.verdict.conclusion), false)
    assert.deepEqual(findBannedPhrases(populated.verdict.conclusion), [])
    assert.deepEqual(findMarkupResidue(populated.verdict.conclusion), [])
    assert.deepEqual(populated.verdict.evidence, { events: [EVENT_A], entities: [ENTITY_FRESH] })
    assert.equal(populated.items[0]?.conclusion, '发布单确认')
    assert.equal(populated.items.length, 3)
    assert.equal(validateVerdict(populated.verdict, makeContext()).ok, true)
  })

  it('wires validateVerdict / degradeChatTitle / degradeChiefAnswer into createEngine live ChatWorker and ChiefAgent emission', async t => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'engine-verdict-wire-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const clock = new VirtualClock('2026-12-05T04:00:00.000Z')
    const owner = 'owner_test'
    const token = 'verdict-wire-token-123'
    const { adapter, msgRef } = readingSource('请帮我看下发布单', 'dm')

    let triageCalls = 0
    let deepCalls = 0
    let chiefTurn = 0
    const badChatModel: ModelPort = {
      model: 'mock-triage',
      async generate<T>(req: ModelRequest<T>): Promise<T> {
        if (req.usageContext?.stage === 'deep') {
          deepCalls++
          return req.output.parse({
            summary: '发布单已通过，仅供参考', quote: '请帮我看下发布单',
            dueAt: '2026-12-05T09:00:00.000Z', replyText: null,
          })
        }
        triageCalls++
        assert.deepEqual(JSON.parse(req.context).items.map((item: { id: string }) => item.id), [msgRef])
        return req.output.parse({ items: [{ id: msgRef, answers: {
          needs_owner: true, worth_knowing: false, commitment: false, urgency: 'normal',
          same_matter: 'none', answered: false, should_speak: false,
        } }] })
      },
    }
    const badChiefModel: ChatModelPort = {
      model: 'mock-chief',
      async turn() {
        chiefTurn += 1
        return {
          // Ungrounded state assertion with zero entity citations -> must degrade via degradeChiefAnswer!
          text: chiefTurn === 1 ? '发布单已通过，仅供参考' : '已核对消息',
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, totalTokens: 20 },
          model: 'mock-chief',
          latencyMs: 1,
        }
      },
    }

    const engine = createEngine({
      connectors: {},
      security: { vault: new InMemoryTestVault() },
      sourceCatalog: {
        live: false, writeEnabled: false,
        adapters: [adapter],
      },
      capabilities: [],
      clock,
      dbPath: join(dir, 'state.sqlite'),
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
        proactivity: { initialSyncMode: 'backfill' },
        chatIntake: { model: badChatModel },
        chief: { model: badChiefModel, defaultProject: 'P' },
      },
    })

    const url = await engine.start()
    t.after(() => engine.stop())

    // Trigger ChiefAgent ungrounded answer and verify deterministic degradation.
    const askRes = await request(`${url}/api/chief/ask`, {
      method: 'POST',
      headers: { 'X-Mec-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '发布单怎么样了？' }),
    })
    assert.equal(askRes.status, 200)
    const askBody = await askRes.json() as { answer: string }
    assert.match(askBody.answer, /未查证/)
    assert.equal(askBody.answer.includes('仅供参考'), false)

    assert.equal(triageCalls, 0)
    const installed = await request(`${url}/api/sources/feishu.test/install`, {
      method: 'POST', headers: { 'X-Mec-Token': token, 'Content-Type': 'application/json' }, body: '{}',
    })
    assert.equal(installed.status, 200, await installed.text())
    // The request predates the connection, so it is read only once the owner agrees to recent history.
    assert.equal((await request(`${url}/api/sources/feishu.test/history-consent`, {
      method: 'POST', headers: { 'X-Mec-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approved' }),
    })).status, 200)
    // Triage starts only after the source owns the archive.
    await clock.advanceBy(125_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    const ledgerRes = await request(`${url}/api/ledger`, { headers: { 'X-Mec-Token': token } })
    assert.equal(ledgerRes.status, 200)
    const ledgerBody = await ledgerRes.json() as { pending_me: Array<{ conclusion: string }> }
    assert.equal(triageCalls, 1)
    assert.equal(deepCalls, 1)
    assert.deepEqual(ledgerBody.pending_me.map(item => item.conclusion), ['请帮我看下发布单'])
    const db = new DatabaseSync(join(dir, 'state.sqlite'), { readOnly: true })
    try {
      const observed = db.prepare('SELECT summary, quote, due_at, would_notify FROM observe_decisions WHERE owner=? AND anchor=?')
        .all(owner, msgRef)
      assert.deepEqual(observed.map(row => ({ ...row })), [{
        summary: '请帮我看下发布单', quote: '请帮我看下发布单', due_at: null, would_notify: 0,
      }])
    } finally {
      db.close()
    }
  })
})

describe('Card verdicts and conversational answers have separate rules', () => {
  it('keeps card verdicts strict while permitting code, JSON, tables, and engineering terms in conversational answers', () => {
    // A card verdict rejects code fences, JSON, and >40 char conclusions
    const compactBad = validateVerdict({
      conclusion: '```ts\nconst ok = true\n```',
      evidence: { events: [], entities: [] },
    }, makeContext())
    assert.equal(compactBad.ok, false)

    // A conversational answer permits rich Markdown code blocks, JSON snippets, tables, and local engineering terms
    const richTechnicalAnswer = [
      '## 根因定位与修复说明',
      '',
      '问题定位到异步状态处理：`Promise pending` 未等待即返回，导致部分 `test failed`。',
      '目前本地分支 `bug 已修复`，并已 `merged branch locally` 到集成分支，测试全部通过。',
      '',
      '```ts',
      'export async function checkStatus() {',
      '  // even {"status": "merged"} or 消息已发出 inside code block is ignored',
      '  return { status: "approved", ok: true }',
      '}',
      '```',
      '',
      '| 检查项 | 结果 | 备注 |',
      '| --- | --- | --- |',
      '| unit tests | passed | `test failed` 已清零 |',
      '| payload | `{"state":"pending"}` | 仅本地分析 |',
    ].join('\n')

    assert.deepEqual(findManagedBusinessTerminalStateAssertions(richTechnicalAnswer), [])
    const convRes = validateConversationalResponse({
      answer: richTechnicalAnswer,
      groundingReceipts: [],
    })
    assert.equal(convRes.ok, true)
    assert.equal(convRes.degraded, false)
    assert.equal(convRes.answer, richTechnicalAnswer)
    assert.deepEqual(convRes.violations, [])
  })

  it('enforces GroundingReceipt matching only for external managed business-system terminal states and side-effects', () => {
    const terminalClaims = [
      { text: '已为你确认，消息已发出给张三。', category: 'outbound_sent' },
      { text: '审批单 #123 已通过，可以继续发布。', category: 'approval_ticket' },
      { text: 'MR !81 已合入远端主干分支。', category: 'forge_remote' },
      { text: '该故障工单已流转到 SRE 值班组。', category: 'approval_ticket' },
    ] as const

    for (const sample of terminalClaims) {
      const detected = findManagedBusinessTerminalStateAssertions(sample.text)
      assert.ok(detected.some(c => c.category === sample.category), `Expected ${sample.category} in ${sample.text}`)

      // 1. Zero receipts -> must fail closed with ungrounded_state
      const ungrounded = validateConversationalResponse({
        answer: sample.text,
        groundingReceipts: [],
      })
      assert.equal(ungrounded.ok, false)
      assert.equal(ungrounded.degraded, true)
      assert.equal(ungrounded.badge, '未查证')
      assert.equal(ungrounded.violations.some(v => v.code === 'ungrounded_state'), true)

      // 2. Unrelated local_tool receipt (file_read) -> still fails closed!
      const wrongReceipt = validateConversationalResponse({
        answer: sample.text,
        groundingReceipts: [{ kind: 'local_tool', ref: 'file:README.md', summary: 'L1-20' }],
      })
      assert.equal(wrongReceipt.ok, false)
      assert.equal(wrongReceipt.violations.some(v => v.code === 'ungrounded_state'), true)
    }

    // Draft-only receipt must NOT ground "消息已发出"
    const draftOnlySent = validateConversationalResponse({
      answer: '消息已发出给张三。',
      groundingReceipts: [{ kind: 'decision', ref: 'draft:k1', summary: 'draft_created' }],
    })
    assert.equal(draftOnlySent.ok, false)

    // Matching receipts from UnifiedToolPlane tools MUST pass cleanly
    const groundedApproval = validateConversationalResponse({
      answer: '审批单 #123 已通过，详情如下：\n```json\n{"ticket":"123","status":"approved"}\n```',
      groundingReceipts: [
        { kind: 'entity', ref: 'ref:bytedance/suite/entity/bpmGet:123', summary: 'bytedance_read:bpmGet:123' },
      ],
    })
    assert.equal(groundedApproval.ok, true)
    assert.equal(groundedApproval.receiptsMatched.length, 1)

    const groundedMr = validateConversationalResponse({
      answer: 'MR !81 已合入远端。',
      groundingReceipts: [
        { kind: 'entity', ref: 'ref:github/repo/entity/org/repo#pr:81', summary: 'github_pr:org/repo#81:merged' },
      ],
    })
    assert.equal(groundedMr.ok, true)

    const groundedGitStatus = validateConversationalResponse({
      answer: 'MR !81 已合入远端，本地分支已同步。',
      groundingReceipts: [
        { kind: 'local_tool', ref: 'git_status:main', summary: 'clean=true;entries=0' },
      ],
    })
    assert.equal(groundedGitStatus.ok, true)

    const groundedSent = validateConversationalResponse({
      answer: '消息已发出。',
      groundingReceipts: [
        { kind: 'decision', ref: 'outbound:confirmed:k1', summary: 'confirmed feishu message' },
      ],
    })
    assert.equal(groundedSent.ok, true)

    // Gate 1 regressions: release/item terminal assertions & banned prose must degrade without matching entity/decision receipt
    for (const ungroundedRelease of [
      'project-zephyr 发布单已合入，可以立即上线。',
      '该事项已合入且已完成。',
      '发布单已通过，仅供参考',
    ]) {
      const degradedRelease = validateConversationalResponse({
        answer: ungroundedRelease,
        groundingReceipts: [
          { kind: 'event', ref: 'ref:feishu/t1/msg/m1', summary: 'chat message mentioning release' },
        ],
      })
      assert.equal(degradedRelease.ok, false, `Expected ungrounded degradation for: ${ungroundedRelease}`)
      assert.equal(degradedRelease.degraded, true)
      assert.equal(degradedRelease.badge, '未查证')
      assert.equal(degradedRelease.answer.includes('已合入'), false)
      assert.equal(degradedRelease.answer.includes('仅供参考'), false)
    }
  })
})
