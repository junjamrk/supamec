import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { findManagedBusinessTerminalStateAssertions } from '../contract/banned.ts'
import { validateConversationalResponse, validateVerdict } from '../contract/validate.ts'
import { createEngine } from '../main.ts'
import type { ChatModelPort, ModelPort, ModelRequest } from '../ports.ts'
import { InMemoryTestVault } from '../security/vault.ts'
import { loopbackClient } from './loopback.ts'
import { readingSource } from './reading-source-fixture.ts'

// These cases pin a rule made of fixed phrases (core/contract/banned.ts). They go or change together with that rule.

it('an answer or a title that states a business result without evidence is not shown as fact', async t => {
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

it('an answer about code keeps its code blocks, tables and engineering words', () => {
  // A card verdict rejects code fences, JSON, and >40 char conclusions
  const compactBad = validateVerdict({
    conclusion: '```ts\nconst ok = true\n```',
    evidence: { events: [], entities: [] },
  }, { now: new Date('2026-12-04T12:00:00.000Z'), allowedEvents: new Set(), entities: new Map(), allowedKnowledgeRevisions: new Set(), allowedDecisionRefs: new Set() })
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

it('an answer that says something was sent, approved or merged needs a receipt for exactly that', () => {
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
