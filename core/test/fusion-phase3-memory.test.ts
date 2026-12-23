import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { classifyChiefIntent } from '../chief/intent-router.ts'
import { MemoryRouter } from '../knowledge/memory/router.ts'
import {
  buildBilingual256Projection,
  buildBilingualSparseSketch,
  cosineDense256,
  createMacOsNlEmbeddingReranker,
} from '../knowledge/memory/sketch-and-cache.ts'
import type { NLEmbeddingReranker } from '../knowledge/memory/types.ts'
import { Store } from '../storage/store.ts'

const OWNER = 'owner'

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]!
}

describe('Phase 3 M3.2: CSR-PPR Direct Integration, 3-Tier Claims & fast_path P95 <= 15ms', () => {
  it('1. integrates CsrPprGraph over MemFS kb_links, people, and situation_edges (excluding candidate_weak & tombstones) with dirty invalidation and < 2ms convergence', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'p3-csrppr-'))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const nowMs = Date.parse('2026-12-08T12:00:00.000Z')
    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(dir, 'brains') },
      nowMs: () => nowMs,
    })
    t.after(() => router.dualBrain.close())
    // after 钩子按注册顺序执行。先关库，再删目录，否则负载高时删除会 ENOTEMPTY。
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    await router.init(OWNER)

    // Write linked MemFS pages
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'projects/apollo',
      title: 'Apollo Gateway Service',
      compiledTruth: 'Apollo Gateway routes canary traffic. See [[runbooks/apollo-canary|depends_on]] and [[archived/tombstoned|related]].',
      wikilinks: ['runbooks/apollo-canary', 'archived/tombstoned'],
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      nowMs,
    })
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'runbooks/apollo-canary',
      title: 'Canary Rollout Checklist',
      compiledTruth: 'Verify error budget < 0.1% before scaling to 50%. Links [[arch/traffic-gate|related]].',
      wikilinks: ['arch/traffic-gate'],
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      nowMs,
    })
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'arch/traffic-gate',
      title: 'Traffic Gate Architecture',
      compiledTruth: 'Global ingress traffic gate enforces per-region circuit limits.',
      trustTag: 'repo_declared',
      sensitivity: 'normal',
      nowMs,
    })
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'runbooks/deep-trace',
      title: 'Deep Trace Diagnostics',
      compiledTruth: 'Inspect distributed span logs during rollout.',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      nowMs,
    })
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'noise/weak-candidate',
      title: 'Weak Noise Note',
      compiledTruth: 'Unverified speculative tangent.',
      trustTag: 'third_party_untrusted',
      sensitivity: 'normal',
      nowMs,
    })
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'archived/tombstoned',
      title: 'Archived Old Page',
      compiledTruth: 'Obsolete guide unlinked by owner.',
      trustTag: 'repo_declared',
      sensitivity: 'normal',
      nowMs,
    })

    // Person entity indexed in kb_people_v2
    await router.people.upsertPerson({
      owner: OWNER,
      openId: 'ou_linus_1',
      canonicalName: 'Linus Chen',
      aliases: ['Linus'],
      role: 'Staff SRE',
      sourceRef: 'im:roster/1',
      wikilinks: ['projects/apollo'],
      at: nowMs,
    })

    // SituationGraph edges (hard_structural + candidate_weak + low confidence) + tombstone
    const db = (store as unknown as { db: DatabaseSync }).db
    db.prepare(`
      INSERT INTO situation_edges(
        edge_id, owner, src_node, dst_node, relation_kind, trust_tier, confidence,
        rationale, source_episode_id, source_audience_scope, sensitivity, t_valid_from, t_valid_to, t_created_at, t_expired_at
      ) VALUES
        ('e_p_sit', ?, 'person:ou_linus_1', 'sit:sit_apollo', 'BOTTLENECK_OWNER', 'owner_pinned', 0.95, 'owner', NULL, 'group:g1', 'normal', ?, NULL, ?, NULL),
        ('e_sit_proj', ?, 'sit:sit_apollo', 'page:projects/apollo', 'BELONGS_TO', 'hard_structural', 0.96, 'belongs', NULL, 'group:g1', 'normal', ?, NULL, ?, NULL),
        ('e_sit_trace', ?, 'sit:sit_apollo', 'page:runbooks/deep-trace', 'REFERENCES', 'hard_structural', 0.92, 'trace', NULL, 'group:g1', 'normal', ?, NULL, ?, NULL),
        ('e_weak', ?, 'sit:sit_apollo', 'page:noise/weak-candidate', 'RELATED_CANDIDATE', 'candidate_weak', 0.88, 'weak', NULL, 'group:g1', 'normal', ?, NULL, ?, NULL),
        ('e_lowconf', ?, 'sit:sit_apollo', 'page:noise/weak-candidate', 'REFERENCES', 'soft_inferred', 0.50, 'low', NULL, 'group:g1', 'normal', ?, NULL, ?, NULL)
    `).run(
      OWNER, nowMs, nowMs,
      OWNER, nowMs, nowMs,
      OWNER, nowMs, nowMs,
      OWNER, nowMs, nowMs,
      OWNER, nowMs, nowMs,
    )
    db.prepare(`
      INSERT INTO blocked_edge_tombstones(owner, node_a, node_b, reason, created_at)
      VALUES (?, 'archived/tombstoned', 'projects/apollo', 'owner_unlinked', ?)
    `).run(OWNER, nowMs)

    const res1 = await router.retrieve({
      owner: OWNER,
      query: 'Linus Chen Apollo Gateway Service',
      caller: 'owner',
      brains: ['work'],
      mode: 'fast',
      disableQueryExpansion: true,
      limit: 10,
    })

    const slugs1 = res1.sections.map(s => s.slug)
    assert.ok(slugs1.includes('projects/apollo'))
    assert.ok(slugs1.includes('runbooks/apollo-canary'), `Expected 1-hop wikilink neighbor, got: ${slugs1.join(', ')}`)
    assert.ok(slugs1.includes('runbooks/deep-trace'), `Expected SituationGraph PPR neighbor, got: ${slugs1.join(', ')}`)
    assert.equal(slugs1.includes('noise/weak-candidate'), false, 'candidate_weak & <0.70 edges must NEVER enter CsrPprGraph')
    assert.equal(slugs1.includes('archived/tombstoned'), false, 'blocked_edge_tombstones must exclude unlinked page')

    const canaryHit = res1.sections.find(s => s.slug === 'runbooks/apollo-canary')!
    assert.ok(canaryHit.stages.includes('wikilink_ppr'))
    assert.ok(canaryHit.stages.includes('wikilink_1hop'))
    assert.ok((res1.pprTimingMs ?? 0) < 2.0, `Expected CsrPprGraph < 2ms, got ${res1.pprTimingMs}ms`)

    // Cached graph is NOT rebuilt on repeated query
    const statsBefore = router.getCsrPprStats('work')[0]!
    assert.equal(statsBefore.rebuilds, 1)
    await router.retrieve({
      owner: OWNER,
      query: 'Apollo Gateway Service',
      caller: 'owner',
      brains: ['work'],
      mode: 'fast',
      disableQueryExpansion: true,
    })
    const statsCached = router.getCsrPprStats('work')[0]!
    assert.equal(statsCached.rebuilds, 1, 'Cached CsrPprGraph must not rebuild when graph is clean')
    assert.equal(statsCached.queries, 2)

    // Page write + claim mutation dirty-mark and rebuild CSR graph automatically
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'projects/apollo',
      title: 'Apollo Gateway Service',
      compiledTruth: 'Apollo Gateway routes canary traffic. See [[runbooks/apollo-canary|depends_on]] and [[runbooks/apollo-rollback|supersedes]].',
      wikilinks: ['runbooks/apollo-canary', 'runbooks/apollo-rollback'],
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      nowMs: nowMs + 1_000,
    })
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'runbooks/apollo-rollback',
      title: 'Apollo Rollback Procedure',
      compiledTruth: 'Instant one-click rollback via control plane.',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      nowMs: nowMs + 1_000,
    })
    router.claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'sit:sit_apollo',
      predicate: 'status_note',
      value: 'canary healthy',
      sourceRef: 'work:runbooks/apollo-rollback',
    })

    const resAfterMut = await router.retrieve({
      owner: OWNER,
      query: 'Apollo Gateway Service',
      caller: 'owner',
      brains: ['work'],
      mode: 'fast',
      disableQueryExpansion: true,
      limit: 10,
    })
    const statsAfterMut = router.getCsrPprStats('work')[0]!
    assert.equal(statsAfterMut.rebuilds, 2, 'Page/wikilink/claim mutation must dirty-mark and rebuild CsrPprGraph')
    assert.ok(resAfterMut.sections.some(s => s.slug === 'runbooks/apollo-rollback'))
  })

  it('2. supports 256-dim bilingual projection fallback and optional NLEmbedding reranker (no-op on Linux/unavailable & fast_path)', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'p3-nl-fallback-'))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    // 256-dim bilingual projection works standalone with zero vector DB
    const projEn = buildBilingual256Projection('rate limit token bucket throttling')
    const projZh = buildBilingual256Projection('限流 令牌桶 流控阈值')
    const projUnrelated = buildBilingual256Projection('今天天气晴朗适合散步')
    assert.equal(projEn.length, 256)
    assert.equal(projZh.length, 256)
    assert.ok(cosineDense256(projEn, projZh) > 0.2, `256-dim bilingual projection must align bilingual concepts, got ${cosineDense256(projEn, projZh)}`)
    assert.ok(cosineDense256(projEn, projZh) > cosineDense256(projEn, projUnrelated) + 0.15)
    assert.ok(buildBilingualSparseSketch('rate limit').size > 0)

    // Disabled macOS NLEmbedding hook gracefully reports unavailable
    const disabledHook = createMacOsNlEmbeddingReranker({ enabled: false })
    assert.equal(disabledHook.isAvailable(), false)

    // Injectable NLEmbedding reranker runs in deep mode, skips fast_path, and falls back gracefully on error
    let expandCalls = 0
    let rerankCalls = 0
    const mockNlReranker: NLEmbeddingReranker = {
      name: 'mock_nl_embedding',
      isAvailable: () => true,
      expandSynonyms() {
        expandCalls += 1
        return ['token bucket', 'quota']
      },
      rerank(_q, candidates) {
        rerankCalls += 1
        const map = new Map<string, number>()
        for (const c of candidates) {
          if (c.slug === 'arch/rate-limit') map.set(`${c.brain}:${c.slug}`, 0.95)
        }
        return map
      },
    }

    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(dir, 'brains') },
      nlEmbeddingReranker: mockNlReranker,
    })
    t.after(() => router.dualBrain.close())
    // after 钩子按注册顺序执行。先关库，再删目录，否则负载高时删除会 ENOTEMPTY。
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    await router.init(OWNER)

    // Verify kb_vectors never exists
    const tables = (store as unknown as { db: DatabaseSync }).db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map(r => String((r as { name: string }).name))
    assert.equal(tables.includes('kb_vectors'), false)

    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'arch/rate-limit',
      title: 'Rate Limit Token Bucket',
      compiledTruth: 'Enforces 120 req/min quota per tenant using token bucket.',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
    })
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'arch/cache-layer',
      title: 'Edge Cache Quota Layer',
      compiledTruth: 'Caches static metadata and quota metadata responses for 60s.',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
    })

    // fast_path skips NLEmbedding hook completely
    const fastRes = await router.retrieve({
      owner: OWNER,
      query: '限流配额',
      caller: 'owner',
      brains: ['work'],
      mode: 'fast',
      disableQueryExpansion: true,
    })
    assert.equal(expandCalls, 0)
    assert.equal(rerankCalls, 0)
    assert.equal(fastRes.sections[0]?.slug, 'arch/rate-limit')

    // deep mode invokes NLEmbedding reranker hook
    const deepRes = await router.retrieve({
      owner: OWNER,
      query: '限流配额',
      caller: 'owner',
      brains: ['work'],
      mode: 'deep',
    })
    assert.ok(expandCalls >= 1)
    assert.ok(rerankCalls >= 1)
    assert.equal(deepRes.sections[0]?.slug, 'arch/rate-limit')
    assert.ok(deepRes.sections[0]?.stages.includes('nl_rerank'))

    // Throwing NLEmbedding hook degrades cleanly to 256-dim bilingual projection fallback
    const failingRouter = new MemoryRouter({
      store,
      dualBrain: router.dualBrain,
      nlEmbeddingReranker: {
        isAvailable: () => true,
        expandSynonyms() { throw new Error('NLEmbedding unavailable on Linux') },
        rerank() { throw new Error('NLEmbedding unavailable on Linux') },
      },
    })
    const fallbackRes = await failingRouter.retrieve({
      owner: OWNER,
      query: 'rate limit quota',
      caller: 'owner',
      brains: ['work'],
      mode: 'deep',
    })
    assert.equal(fallbackRes.sections[0]?.slug, 'arch/rate-limit')
  })

  it('3. enforces 3-tier claim formatting: active-only primary truth + 1-line [历史演进] footnote and [CONFLICTING_CLAIMS] side-by-side', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'p3-claims-fmt-'))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(dir, 'brains') },
      nowMs: () => Date.parse('2026-12-09T00:00:00.000Z'),
    })
    t.after(() => router.dualBrain.close())
    // after 钩子按注册顺序执行。先关库，再删目录，否则负载高时删除会 ENOTEMPTY。
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    await router.init(OWNER)

    // Tier 1: Supersede single-cardinality claim
    const cOld = router.claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'proj:apollo',
      predicate: 'policy_sla',
      qualifier: 'release_window',
      value: '周四 18:00',
      effect: 'changes',
      trustTag: 'owner_verified',
      occurredAt: '2026-12-01T10:00:00.000Z',
      recordedAt: '2026-12-01T10:00:00.000Z',
      sourceRef: 'meeting:weekly-1',
    })
    assert.equal(cOld.action, 'ADD')

    const cNew = router.claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'proj:apollo',
      predicate: 'policy_sla',
      qualifier: 'release_window',
      value: '周五 15:00',
      effect: 'changes',
      trustTag: 'owner_verified',
      occurredAt: '2026-12-08T10:00:00.000Z',
      recordedAt: '2026-12-08T10:00:00.000Z',
      sourceRef: 'meeting:weekly-2',
    })
    assert.equal(cNew.action, 'SUPERSEDE')

    // Tier 2: Contested unordered peer conflict (owner_verified vs repo_declared in single slot)
    router.claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'proj:apollo',
      predicate: 'deadline',
      qualifier: 'freeze_cutoff',
      value: '2026-12-15',
      effect: 'changes',
      trustTag: 'owner_verified',
      occurredAt: '2026-12-08T09:00:00.000Z',
      recordedAt: '2026-12-08T09:00:00.000Z',
      sourceRef: 'owner:dm-decision',
    })
    const contestedRes = router.claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'proj:apollo',
      predicate: 'deadline',
      qualifier: 'freeze_cutoff',
      value: '2026-12-18',
      effect: 'changes',
      trustTag: 'repo_declared',
      occurredAt: '2026-12-08T09:05:00.000Z',
      recordedAt: '2026-12-08T09:05:00.000Z',
      sourceRef: 'repo:release-plan.md',
    })
    assert.equal(contestedRes.action, 'CONTEST')

    const assembled = await router.assemblePromptContext({
      owner: OWNER,
      query: 'proj:apollo release_window freeze_cutoff',
      caller: 'owner',
      brains: ['work'],
      mode: 'fast',
      disableQueryExpansion: true,
      nowIso: '2026-12-09T00:00:00.000Z',
    })

    // Primary <claims_and_obligations> must contain ONLY latest active truth + 1-line provenance footnote
    const claimsBlockMatch = /<claims_and_obligations>([\s\S]*?)<\/claims_and_obligations>/u.exec(assembled.promptText)
    assert.ok(claimsBlockMatch, 'Expected <claims_and_obligations> block')
    const primaryClaimsText = claimsBlockMatch[1]!
    assert.ok(primaryClaimsText.includes('[active] (proj:apollo) policy_sla:release_window = 周五 15:00'))
    assert.ok(primaryClaimsText.includes('[历史演进: 原值 周四 18:00 已于 2026-12-08T10:00:00.000Z 更新为 周五 15:00]'))
    assert.equal(primaryClaimsText.includes('[superseded]'), false, 'superseded claims must not appear in primary context')
    assert.equal(primaryClaimsText.includes('[contested]'), false, 'contested claims belong in <conflicting_claims> side-by-side')

    // <conflicting_claims> must contain [CONFLICTING_CLAIMS] side-by-side with both source attributions
    const conflictBlockMatch = /<conflicting_claims>([\s\S]*?)<\/conflicting_claims>/u.exec(assembled.promptText)
    assert.ok(conflictBlockMatch, 'Expected <conflicting_claims> block')
    const conflictText = conflictBlockMatch[1]!
    assert.ok(conflictText.includes('[CONFLICTING_CLAIMS]'))
    assert.ok(conflictText.includes('value=2026-12-15') && conflictText.includes('sourceRef=owner:dm-decision'))
    assert.ok(conflictText.includes('value=2026-12-18') && conflictText.includes('sourceRef=repo:release-plan.md'))
  })

  it('4. fast_path benchmark: N=20 warmup + N=100 queries achieves P95 <= 15ms, llmCallCount === 0, and PPR < 2ms', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'p3-fastpath-bench-'))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    let llmCallCount = 0
    let nlHookCalls = 0
    const countingModel = {
      model: 'mock-triage',
      firstParty: true,
      async turn() {
        llmCallCount += 1
        return {
          text: JSON.stringify({ terms: ['unexpected'] }),
          toolCalls: [],
          usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 },
          model: 'mock-triage',
          latencyMs: 1,
        }
      },
    }

    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(dir, 'brains') },
      triageModel: countingModel,
      nlEmbeddingReranker: {
        isAvailable: () => true,
        expandSynonyms() { nlHookCalls += 1; return ['x'] },
        rerank() { nlHookCalls += 1; return {} },
      },
    })
    t.after(() => router.dualBrain.close())
    // after 钩子按注册顺序执行。先关库，再删目录，否则负载高时删除会 ENOTEMPTY。
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    await router.init(OWNER)

    // Seed realistic 24-page dual-brain KB + people + claims + situation_edges
    const topics = [
      ['projects/apollo', 'Apollo Canary Gateway', 'Apollo canary rollout happens every Thursday 18:00 with error budget < 0.1%.', ['runbooks/canary-ops']],
      ['runbooks/canary-ops', 'Canary Ops Checklist', 'Verify SLO dashboard, error rate, and p99 latency before scaling.', ['arch/rate-limiter']],
      ['arch/rate-limiter', 'Token Bucket Rate Limiter', 'Enforces 120 req/min quota per tenant across edge nodes.', ['runbooks/postmortem']],
      ['runbooks/postmortem', 'Incident Postmortem Template', 'Document root cause analysis, timeline, and remediation owners.', []],
      ['arch/auth-hmac', 'Gateway HMAC Auth', 'Verify X-MEC-Token signature and 30-day secret rotation window.', ['runbooks/hmac-rotation']],
      ['runbooks/hmac-rotation', 'HMAC Key Rotation', 'Maintain 24h dual-write grace period during key rotation.', []],
      ['projects/billing', 'Billing Ledger Pipeline', 'Idempotent invoice settlement with 1800ms RPC timeout.', ['runbooks/billing-retry']],
      ['runbooks/billing-retry', 'Billing Retry Playbook', 'Exponential backoff max 2 retries on transient 503.', []],
    ] as const

    for (let i = 0; i < 3; i += 1) {
      for (const [slugBase, titleBase, truth, links] of topics) {
        const slug = i === 0 ? slugBase : `${slugBase}-${i}`
        await router.dualBrain.writePage({
          brain: 'work',
          slug,
          title: `${titleBase} ${i === 0 ? '' : i}`.trim(),
          compiledTruth: truth,
          wikilinks: [...links],
          trustTag: 'owner_verified',
          sensitivity: 'normal',
        })
      }
    }
    await router.dualBrain.writePage({
      brain: 'private',
      slug: 'notes/focus-prefs',
      title: 'Owner Focus Preferences',
      compiledTruth: 'Prefer concise bullet points without boilerplate.',
      trustTag: 'owner_verified',
      sensitivity: 'l4',
    })

    for (let i = 0; i < 4; i += 1) {
      await router.people.upsertPerson({
        owner: OWNER,
        openId: `ou_bench_${i}`,
        canonicalName: `Engineer ${i}`,
        aliases: [`Eng${i}`],
        sourceRef: `im:roster/${i}`,
        wikilinks: ['projects/apollo'],
      })
    }
    for (let i = 0; i < 12; i += 1) {
      router.claims.reconcileClaim({
        owner: OWNER,
        brain: 'work',
        subjectId: `svc:service_${i}`,
        predicate: 'policy_sla',
        qualifier: 'latency_p99',
        value: `${10 + i}ms`,
        sourceRef: 'work:arch/rate-limiter',
      })
    }
    await router.dualBrain.flushBrainWrites()

    const queries = [
      'Apollo canary rollout status',
      'rate limiter quota per tenant',
      'HMAC signature rotation window',
      'Billing RPC timeout retry',
      '查一下 Apollo 灰度发布状态',
      '限流器 令牌桶 配额是多少',
      'Engineer 0 projects/apollo',
      'incident postmortem root cause',
      'edge nodes circuit limits',
      'secret rotation grace period',
    ]

    // N = 20 warmup
    for (let i = 0; i < 20; i += 1) {
      const q = queries[i % queries.length]!
      classifyChiefIntent({ question: q })
      await router.retrieve({
        owner: OWNER,
        query: q,
        caller: 'owner',
        brains: ['work'],
        mode: 'fast',
        disableQueryExpansion: true,
        limit: 8,
      })
    }

    // N = 100 timed benchmark queries
    const latenciesMs: number[] = []
    const pprTimesMs: number[] = []
    for (let i = 0; i < 100; i += 1) {
      const q = queries[i % queries.length]!
      const t0 = performance.now()
      const intent = classifyChiefIntent({ question: q })
      assert.equal(intent.mode, 'fast_path')
      const res = await router.retrieve({
        owner: OWNER,
        query: q,
        caller: 'owner',
        brains: ['work'],
        mode: 'fast',
        disableQueryExpansion: true,
        limit: 8,
      })
      const elapsed = performance.now() - t0
      latenciesMs.push(elapsed)
      pprTimesMs.push(res.pprTimingMs ?? 0)
      assert.ok(res.sections.length > 0)
    }

    const sortedLat = [...latenciesMs].sort((a, b) => a - b)
    const sortedPpr = [...pprTimesMs].sort((a, b) => a - b)
    const p50 = percentile(sortedLat, 50)
    const p95 = percentile(sortedLat, 95)
    const p99 = percentile(sortedLat, 99)
    const pprP95 = percentile(sortedPpr, 95)

    assert.equal(llmCallCount, 0, 'fast_path must make 0 LLM calls')
    assert.equal(nlHookCalls, 0, 'fast_path must make 0 NLEmbedding subprocess calls')
    t.diagnostic(`fast_path benchmark (N=100): p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms p99=${p99.toFixed(2)}ms max=${sortedLat[sortedLat.length - 1]!.toFixed(2)}ms | CsrPprGraph p95=${pprP95.toFixed(3)}ms`)
    assert.ok(p95 <= 15, `fast_path P95 ${p95.toFixed(2)}ms exceeded 15ms budget (p50=${p50.toFixed(2)}ms, p99=${p99.toFixed(2)}ms)`)
    assert.ok(pprP95 < 2, `CsrPprGraph P95 ${pprP95.toFixed(3)}ms exceeded 2ms budget`)
  })
})
