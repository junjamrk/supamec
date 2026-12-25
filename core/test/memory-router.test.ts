import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import {
  CjkFtsIndex,
  buildCjkFtsMatchQuery,
  segmentForCjkFts,
} from '../knowledge/cjk-fts.ts'
import {
  ClaimsStore,
} from '../knowledge/claims-store.ts'
import { PageSearch, PageSearchStore } from '../knowledge/page-search.ts'
import {
  MEMFS_LIMITS,
  MemFS,
  MemfsPreCommitError,
  memfsGitEnv,
} from '../knowledge/memfs.ts'
import {
  MemoryRouter,
} from '../knowledge/memory-router.ts'
import { buildPageIndexTree } from '../knowledge/memory/page-index.ts'
import { LcmContextManager } from '../harness/lcm.ts'
import { ensureHarnessV3Schema } from '../harness/schema.ts'
import { HarnessStore } from '../harness/store.ts'
import type { ChatModelPort } from '../ports.ts'
import { ensureClaimsSchema } from '../storage/migrations/index.ts'
import { Store } from '../storage/store.ts'

const OWNER = 'owner'

describe('M4 Vectorless Semantic Memory Router, Open Claims, Markdown Sync & LCM', () => {
  it('replaces vector storage with PageSearchStore FTS5 + bilingual frontmatter recall and zero kb_vectors table', () => {
    const dir = mkdtempSync(join(tmpdir(), 'm4-vectorless-'))
    try {
      const store = new PageSearchStore({ brain: 'work', dbPath: join(dir, 'work-kb.sqlite') })
      try {
        store.upsert({
          slug: 'arch/rate-limiter',
          title: 'Rate Limiter Architecture',
          compiledTruth: 'Token bucket enforceRateLimit enforces 120 req/min per tenant.',
          timeline: '',
          body: 'Token bucket enforceRateLimit enforces 120 req/min per tenant.',
          trustTag: 'owner_verified',
          sensitivity: 'normal',
          sourceRef: 'repo:rate-limiter.ts',
          wikilinks: [],
          updatedAt: 1_000,
        })
        store.upsert({
          slug: 'runbook/postmortem',
          title: 'Incident Postmortem Guide',
          compiledTruth: 'Standard incident postmortem template with root cause analysis and action items.',
          timeline: '',
          body: 'Standard incident postmortem template with root cause analysis and action items.',
          trustTag: 'owner_verified',
          sensitivity: 'normal',
          sourceRef: 'repo:postmortem.md',
          wikilinks: [],
          frontmatter: {
            aliases: ['线上故障复盘'],
            bilingual_terms: ['线上故障复盘', 'incident postmortem'],
          },
          updatedAt: 2_000,
        })
        const stats = store.stats()
        assert.equal(stats.docCount, 2)
        assert.equal(store.getDatabase().prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='kb_vectors'").get(), undefined)

        const hits = store.search({ query: 'enforceRateLimit tenant', maxSensitivity: 'normal' })
        assert.ok(hits.length >= 1)
        assert.equal(hits[0]?.slug, 'arch/rate-limiter')
        assert.ok(hits[0]!.lexicalScore > 0)

        const crossLingualHits = store.search({ query: '线上故障复盘', maxSensitivity: 'normal' })
        assert.equal(crossLingualHits[0]?.slug, 'runbook/postmortem')
      } finally {
        store.close()
      }

      const pageSearchSource = readFileSync(new URL('../knowledge/page-search.ts', import.meta.url), 'utf8')
      assert.doesNotMatch(pageSearchSource, /node:child_process/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('implements CJK bigrams + code identifier splitting + content_sha256 incremental FTS5 indexing', () => {
    const segQuery = segmentForCjkFts('李四说的灰度压测阈值和 enforceRateLimit_v2 是多少？', { forQuery: true })
    assert.ok(segQuery.includes('李四'))
    assert.ok(segQuery.includes('灰度'))
    assert.ok(segQuery.includes('压测'))
    assert.ok(segQuery.includes('enforceratelimit'))
    assert.ok(segQuery.includes('rate'))
    assert.ok(segQuery.includes('limit'))
    assert.equal(segQuery.includes('多少'), false)

    const matchExpr = buildCjkFtsMatchQuery('payment-gateway-v2 降级预案')
    assert.ok(matchExpr.includes('"payment"'))
    assert.ok(matchExpr.includes('"gateway"'))
    assert.ok(matchExpr.includes('"降级"'))

    const db = new DatabaseSync(':memory:')
    try {
      const fts = new CjkFtsIndex(db)
      const firstSync = fts.syncDocuments([
        {
          docId: 'work:runbook/canary',
          slug: 'runbook/canary',
          title: '灰度发布与压测预案',
          compiledTruth: 'payment_gateway_v2 在灰度期间需监控 enforceRateLimit 指标。',
          body: '详细步骤：先检查 QPS 压测阈值，再放量。',
          updatedAt: 100,
        },
        {
          docId: 'work:runbook/deploy',
          slug: 'runbook/deploy',
          title: 'Deploy Checklist',
          compiledTruth: 'Run smoke-test-runner before rollout.',
          body: 'Run smoke-test-runner before rollout.',
          updatedAt: 100,
        },
      ])
      assert.deepEqual(firstSync, { updated: 2, skipped: 0, removed: 0 })

      // Boot/resync with unchanged content -> skipped without rebuilding!
      const secondSync = fts.syncDocuments([
        {
          docId: 'work:runbook/canary',
          slug: 'runbook/canary',
          title: '灰度发布与压测预案',
          compiledTruth: 'payment_gateway_v2 在灰度期间需监控 enforceRateLimit 指标。',
          body: '详细步骤：先检查 QPS 压测阈值，再放量。',
          updatedAt: 100,
        },
        {
          docId: 'work:runbook/deploy',
          slug: 'runbook/deploy',
          title: 'Deploy Checklist',
          compiledTruth: 'Run smoke-test-runner before rollout.',
          body: 'Run smoke-test-runner before rollout.',
          updatedAt: 100,
        },
      ])
      assert.deepEqual(secondSync, { updated: 0, skipped: 2, removed: 0 })

      const zhHits = fts.search('压测阈值在哪里看')
      assert.equal(zhHits[0]?.docId, 'work:runbook/canary')

      const codeHits = fts.search('enforceRateLimit gateway')
      assert.equal(codeHits[0]?.docId, 'work:runbook/canary')
    } finally {
      db.close()
    }
  })

  it('navigates PageIndex trees with applies_to scoping and retrieves full sections + 1-hop wikilinks', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'm1c-pageindex-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(dir, 'brains') },
    })
    t.after(() => router.dualBrain.close())
    await router.init(OWNER)

    // Write detailed multi-section markdown page with applies_to metadata and [[wikilink]]
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'arch/gateway-auth',
      title: 'Gateway Auth & Canary Guide',
      compiledTruth: [
        '## 鉴权与白名单机制',
        '<!-- applies_to: backend,gateway -->',
        '所有外部流量必须经过 GatewayAuthVerifier 校验 HMAC 签名，内部健康检查路径 `/api/health` 豁免。',
        '完整排查步骤：1) 检查 X-MEC-Token 请求头；2) 核对 session-token HMAC 秘钥轮转窗口；3) 查看 [[runbook/hmac-rotation]]。',
        '',
        '## 前端路由配置',
        '<!-- applies_to: frontend -->',
        'React SPA 使用 hash 路由并注入 CSP nonce。',
      ].join('\n'),
      wikilinks: ['runbook/hmac-rotation'],
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      nowMs: Date.parse('2026-12-05T10:00:00.000Z'),
    })

    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'runbook/hmac-rotation',
      title: 'HMAC Key Rotation Runbook',
      compiledTruth: '轮转周期为 30 天，旧秘钥保留 24 小时双写过渡期。',
      trustTag: 'repo_declared',
      sensitivity: 'normal',
      nowMs: Date.parse('2026-12-05T10:05:00.000Z'),
    })

    // Verify .tree.json was written cleanly under index/ and git status stays clean
    await router.dualBrain.flushBrainWrites('work')
    const treeFile = join(dir, 'brains', 'work-brain', 'index', 'arch', 'gateway-auth.tree.json')
    assert.ok(existsSync(treeFile))
    const tree = buildPageIndexTree({
      slug: 'arch/gateway-auth',
      filePath: 'arch/gateway-auth.md',
      markdown: readFileSync(join(dir, 'brains', 'work-brain', 'arch', 'gateway-auth.md'), 'utf8'),
    })
    assert.ok(tree.nodes.length >= 1)
    assert.equal(
      execFileSync('git', ['-C', join(dir, 'brains', 'work-brain'), 'status', '--porcelain'], {
        encoding: 'utf8',
        env: memfsGitEnv(),
      }).trim(),
      '',
    )

    // applies_to filtering + full section retrieval (never compressed!)
    const scope = { caller: 'owner', maxSensitivity: 'normal' } as const
    const backendNav = router.directory.navigate('work', 'GatewayAuthVerifier HMAC 签名', scope, { appliesTo: ['backend'] }).map(entry => entry.hit)
    assert.equal(backendNav[0]?.slug, 'arch/gateway-auth')
    assert.ok(backendNav[0]?.sectionContent.includes('完整排查步骤：1) 检查 X-MEC-Token 请求头；2) 核对 session-token HMAC 秘钥轮转窗口'))
    assert.equal(backendNav.some(n => n.sectionTitle.includes('前端路由配置')), false)

    // MemoryRouter 4-stage retrieval returns full section AND 1-hop wikilink neighbor
    const ret = await router.retrieve({
      owner: OWNER,
      query: 'GatewayAuthVerifier HMAC 签名排查',
      caller: 'owner',
      maxSensitivity: 'normal',
      appliesTo: ['backend'],
    })
    assert.equal(ret.sections[0]?.slug, 'arch/gateway-auth')
    assert.ok(ret.sections[0]?.sectionContent.includes('3) 查看 [[runbook/hmac-rotation]]'))
    assert.ok(ret.sections.some(s => s.slug === 'runbook/hmac-rotation' && s.stages.includes('wikilink_1hop')))

    // Regression: short stopwords ("is"/"are") must NOT substring-match inside "checklist"/"prepare"
    const cleanNav = router.directory.navigate('work', 'Prepare rollout checklist draft', scope).map(entry => entry.hit)
    assert.equal(cleanNav.some(n => n.slug.startsWith('system/')), false)
  })

  it('enforces MemFS git env isolation, pre-commit guards (Rakazo errors), owner-locked, and L4 secret blocker', t => {
    const dir = mkdtempSync(join(tmpdir(), 'm1c-memfs-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const prevGlobal = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = '/nonexistent/blocked/.gitconfig'
    t.after(() => {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal
    })

    const memfs = new MemFS(join(dir, 'brains'))
    memfs.ensureInitialized('private')
    memfs.ensureInitialized('work')

    // System blocks exist
    assert.ok(existsSync(join(dir, 'brains', 'private-brain', 'system', 'soul.md')))
    assert.ok(existsSync(join(dir, 'brains', 'private-brain', 'system', 'human.md')))
    assert.ok(existsSync(join(dir, 'brains', 'private-brain', 'system', 'style-playbook.md')))
    assert.ok(existsSync(join(dir, 'brains', 'work-brain', 'system', 'work-rules.md')))
    assert.ok(existsSync(join(dir, 'brains', 'work-brain', 'system', 'active-context.md')))
    assert.ok(existsSync(join(dir, 'brains', 'work-brain', '.git', 'hooks', 'pre-commit')))

    // 1. maxDepth > 2 blocked with Rakazo-style teaching error
    assert.throws(
      () => memfs.writeAndCommit({
        brain: 'work',
        relPath: 'a/b/c/too-deep.md',
        content: '# Too deep',
      }),
      (err: unknown) => err instanceof MemfsPreCommitError
        && err.violations.some(v => v.code === 'max_depth')
        && /How to fix:/i.test(err.message),
    )

    // 2. maxFileChars > 20_000 blocked
    assert.throws(
      () => memfs.writeAndCommit({
        brain: 'work',
        relPath: 'pages/giant.md',
        content: 'x'.repeat(MEMFS_LIMITS.maxFileChars + 1),
      }),
      (err: unknown) => err instanceof MemfsPreCommitError && err.violations.some(v => v.code === 'max_file_chars'),
    )

    // 3. MEMORY.md > 120 lines (e.g. 205 lines) blocked
    assert.throws(
      () => memfs.writeAndCommit({
        brain: 'work',
        relPath: 'MEMORY.md',
        content: Array.from({ length: 205 }, (_, i) => `- [[pages/p${i}]]`).join('\n'),
      }),
      (err: unknown) => err instanceof MemfsPreCommitError && err.violations.some(v => v.code === 'memory_index_too_large'),
    )

    // 4. maxCoreMemoryChars > 16_000 blocked
    assert.throws(
      () => memfs.writeAndCommit({
        brain: 'work',
        relPath: 'system/active-context.md',
        content: 'c'.repeat(MEMFS_LIMITS.maxCoreMemoryChars + 1),
      }),
      (err: unknown) => err instanceof MemfsPreCommitError && err.violations.some(v => v.code === 'max_core_memory_chars'),
    )

    // 5. Read-only system files & owner-locked spans protected against non-owner writers
    assert.throws(
      () => memfs.writeAndCommit({
        brain: 'work',
        relPath: 'system/work-rules.md',
        content: '# Hacked rules',
        writer: 'agent',
      }),
      (err: unknown) => err instanceof MemfsPreCommitError && err.violations.some(v => v.code === 'readonly_system_file'),
    )

    memfs.writeAndCommit({
      brain: 'work',
      relPath: 'pages/locked.md',
      content: '<!-- owner-locked:start -->\nNever delete this SLO.\n<!-- owner-locked:end -->\n',
      writer: 'owner',
    })
    assert.throws(
      () => memfs.writeAndCommit({
        brain: 'work',
        relPath: 'pages/locked.md',
        content: '<!-- owner-locked:start -->\nChanged by dream!\n<!-- owner-locked:end -->\n',
        writer: 'dream',
      }),
      (err: unknown) => err instanceof MemfsPreCommitError && err.violations.some(v => v.code === 'owner_locked_modified'),
    )

    // 6. L4 / Secret scanner blocks API keys, private keys, and high-entropy secrets in work-brain
    assert.throws(
      () => memfs.writeAndCommit({
        brain: 'work',
        relPath: 'pages/leak1.md',
        content: 'Use token sk-proj-abcdefghijklmnopqrstuvwxyz123456 for prod',
      }),
      (err: unknown) => err instanceof MemfsPreCommitError && err.violations.some(v => v.code === 'work_brain_l4_leak'),
    )
    assert.throws(
      () => memfs.writeAndCommit({
        brain: 'work',
        relPath: 'pages/leak2.md',
        content: 'Raw secret: Q9mZ7xLpW4kR8vT2nB6jH3yF5cD1sA9eG0uM',
      }),
      (err: unknown) => err instanceof MemfsPreCommitError && err.violations.some(v => v.code === 'work_brain_l4_leak'),
    )

  })

  it('fuses 4-way RRF + offline bilingual expansion (线上故障复盘 -> incident postmortem), open custom predicates + schema upgrade, Markdown<->Claims sync, and structured LCM summarizer', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'm4-full-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    // 1. Upgrade legacy closed 19-predicate CHECK constraint via ensureClaimsSchema()
    const legacyDb = new DatabaseSync(join(dir, 'legacy-claims.sqlite'))
    t.after(() => legacyDb.close())
    legacyDb.exec(`
      CREATE TABLE kb_claims (
        claim_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        brain TEXT NOT NULL CHECK (brain IN ('private','work')),
        subject_id TEXT NOT NULL,
        predicate TEXT NOT NULL CHECK (predicate IN (
          'owner_of','primary_dri','reviewer_for','oncall_for','member_of','reports_to',
          'current_role','depends_on','deployed_at','policy_sla','deadline','commitment',
          'preference','comm_style','decision','invariant','risk','alias_of','status_note'
        )),
        qualifier TEXT NOT NULL DEFAULT '',
        value_json TEXT NOT NULL CHECK (json_valid(value_json)),
        cardinality TEXT NOT NULL CHECK (cardinality IN ('single','multi')),
        decay_tier TEXT NOT NULL CHECK (decay_tier IN ('event_1w','commitment_3m','durable_1y','evergreen')),
        trust_tag TEXT NOT NULL CHECK (trust_tag IN ('owner_verified','repo_declared','agent_dreamed','third_party_untrusted')),
        sensitivity TEXT NOT NULL CHECK (sensitivity IN ('normal','l4','unknown')),
        status TEXT NOT NULL CHECK (status IN ('active','contested','superseded','retracted','expired')),
        supersedes_id TEXT REFERENCES kb_claims(claim_id),
        t_valid_from TEXT NOT NULL,
        t_valid_to TEXT,
        t_recorded_at TEXT NOT NULL,
        t_expired_at TEXT,
        source_ref TEXT NOT NULL,
        source_quote TEXT,
        confidence REAL NOT NULL DEFAULT 0.8,
        upvote_count INTEGER NOT NULL DEFAULT 0,
        last_upvoted_at TEXT,
        readd_blocked_until TEXT
      ) STRICT;
    `)
    ensureClaimsSchema(legacyDb)
    const legacyClaims = new ClaimsStore(legacyDb)

    // Invalid custom: predicate rejected
    assert.throws(() => legacyClaims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:pay',
      predicate: 'custom:Bad-Domain.Slot',
      value: 'x',
      sourceRef: 'test',
    }), /Invalid custom claim predicate/)

    // Valid custom:<domain>.<slot> single-cardinality SUPERSEDE & multi-cardinality ADD
    const c1 = legacyClaims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:pay',
      predicate: 'custom:infra.region',
      cardinality: 'single',
      decayTier: 'durable_1y',
      value: 'us-east-1',
      occurredAt: '2026-12-01T00:00:00.000Z',
      sourceRef: 'doc:v1',
    })
    assert.equal(c1.action, 'ADD')
    const c2 = legacyClaims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:pay',
      predicate: 'custom:infra.region',
      cardinality: 'single',
      decayTier: 'durable_1y',
      value: 'ap-southeast-1',
      occurredAt: '2026-12-02T00:00:00.000Z',
      sourceRef: 'doc:v2',
    })
    assert.equal(c2.action, 'SUPERSEDE')
    assert.equal(c2.supersededIds[0], c1.claim?.claimId)

    const m1 = legacyClaims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:pay',
      predicate: 'custom:ops.tag',
      cardinality: 'multi',
      decayTier: 'evergreen',
      value: 'tier0',
      sourceRef: 'doc:v1',
    })
    const m2 = legacyClaims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:pay',
      predicate: 'custom:ops.tag',
      cardinality: 'multi',
      decayTier: 'evergreen',
      value: 'pci_dss',
      sourceRef: 'doc:v2',
    })
    assert.equal(m1.action, 'ADD')
    assert.equal(m2.action, 'ADD')

    // 2. DualBrainKB Markdown <-> Claims sync + MemoryRouter offline 4-way RRF
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(dir, 'brains') },
    })
    t.after(() => router.dualBrain.close())
    await router.init(OWNER)

    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'runbooks/incident-postmortem',
      title: 'Incident Postmortem Template',
      compiledTruth: [
        'Every SEV1 incident postmortem must document timeline, root cause, and mitigation owners.',
        '- **primary_dri**: Alice',
        '- **custom:ops.sla_target**: 15m',
      ].join('\n'),
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      extraFrontmatter: { 'custom:ops.category': 'reliability' },
      nowMs: Date.parse('2026-12-06T12:00:00.000Z'),
    })

    // Verify Markdown -> kb_claims sync created structured claims
    const syncedDri = router.claims.queryClaims({
      owner: OWNER,
      brain: 'work',
      subjectId: 'runbooks/incident-postmortem',
      predicate: 'primary_dri',
    })
    assert.equal(syncedDri[0]?.value, 'Alice')
    const syncedCustom = router.claims.queryClaims({
      owner: OWNER,
      brain: 'work',
      subjectId: 'runbooks/incident-postmortem',
      predicate: 'custom:ops.sla_target',
    })
    assert.equal(syncedCustom[0]?.value, '15m')

    // Update Markdown bullet -> single-cardinality claim supersedes cleanly
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'runbooks/incident-postmortem',
      title: 'Incident Postmortem Template',
      compiledTruth: [
        'Every SEV1 incident postmortem must document timeline, root cause, and mitigation owners.',
        '- **primary_dri**: Bob',
        '- **custom:ops.sla_target**: 10m',
      ].join('\n'),
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      nowMs: Date.parse('2026-12-06T13:00:00.000Z'),
    })
    const activeDri = router.claims.queryClaims({ owner: OWNER, subjectId: 'runbooks/incident-postmortem', predicate: 'primary_dri' })
    assert.equal(activeDri.length, 1)
    assert.equal(activeDri[0]?.value, 'Bob')

    // Offline query without triageModel: "线上故障复盘" recalls "incident postmortem" via local bilingual expansion + FTS5
    const offlineRecall = await router.retrieve({
      owner: OWNER,
      query: '线上故障复盘',
      caller: 'owner',
      maxSensitivity: 'normal',
      mode: 'deep',
    })
    assert.equal(offlineRecall.sections[0]?.slug, 'runbooks/incident-postmortem')
    assert.ok(offlineRecall.sections[0]!.stages.includes('query_expansion'))

    // 3. Structured LCM Summarizer (modelPort + deterministic fallback preserving line 9+ decisions, paths, clm_* refs)
    const db = (store as unknown as { db: DatabaseSync }).db
    ensureHarnessV3Schema(db)
    const hStore = new HarnessStore(db)
    const run = hStore.createRun({ owner: OWNER, title: 'LCM M4 Probe' })
    const sess = hStore.createSession({
      runId: run.runId,
      runtimeId: 'internal',
      role: 'worker',
      cwd: dir,
      sandboxTier: 'seatbelt_rw',
      bootEpoch: 'b1',
    })
    for (let i = 1; i <= 10; i += 1) {
      hStore.appendTranscriptMessage(sess.sessionId, {
        role: 'user',
        content: i === 9
          ? 'Decision confirmed: update core/knowledge/memory-router.ts and cite clm_late99887766'
          : `Step ${i} user note`,
      }, 1000 + i)
      hStore.appendTranscriptMessage(sess.sessionId, {
        role: 'assistant',
        content: i === 9
          ? 'Agreed, applied fix in core/knowledge/claims-store.ts for claim_late11223344.'
          : `Step ${i} ack`,
      }, 1000 + i)
    }

    const lcmFallback = new LcmContextManager({
      store: hStore,
      sessionId: sess.sessionId,
      keepRecentMessages: 2,
    })
    const nodeDet = await lcmFallback.compactOldestSpan()
    assert.ok(nodeDet)
    assert.ok(nodeDet.summaryText.includes('core/knowledge/memory-router.ts'), 'Must preserve late file path beyond line 8')
    assert.ok(nodeDet.summaryText.includes('clm_late99887766'), 'Must preserve clm_* ref beyond line 8')
    assert.ok(nodeDet.summaryText.includes('claim_late11223344'), 'Must preserve claim_* ref beyond line 8')

    // Model-backed LCM summarizer appends any missed refs
    const sess2 = hStore.createSession({
      runId: run.runId,
      runtimeId: 'internal',
      role: 'worker',
      cwd: dir,
      sandboxTier: 'seatbelt_rw',
      bootEpoch: 'b1',
    })
    for (let i = 1; i <= 6; i += 1) {
      hStore.appendTranscriptMessage(sess2.sessionId, {
        role: 'user',
        content: i === 2 ? 'Check core/harness/lcm.ts for clm_model12345' : `Turn ${i}`,
      }, 2000 + i)
    }
    const fakeSummarizerModel: ChatModelPort = {
      model: 'aiden/triage-lite',
      async turn() {
        return {
          text: 'Key decision: verified LCM compaction behavior.',
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, totalTokens: 20 },
          model: 'aiden/triage-lite',
          latencyMs: 1,
        }
      },
    }
    const lcmModel = new LcmContextManager({
      store: hStore,
      sessionId: sess2.sessionId,
      keepRecentMessages: 2,
      modelPort: fakeSummarizerModel,
    })
    const nodeMod = await lcmModel.compactOldestSpan()
    assert.ok(nodeMod)
    assert.ok(nodeMod.summaryText.includes('Key decision: verified LCM compaction behavior.'))
    assert.ok(nodeMod.summaryText.includes('core/harness/lcm.ts'))
    assert.ok(nodeMod.summaryText.includes('clm_model12345'))

    // 4. PageSearch indexes and queries vector-free + AssemblePromptContextInput.limit
    const customAdapter = new PageSearch({
      brain: 'work',
      dbPath: join(dir, 'adapter-vec.sqlite'),
      repoDir: join(dir, 'brains', 'work-brain'),
    })
    try {
      await customAdapter.upsertDocument({
        slug: 'ops/deploy-guide',
        title: 'Deploy Guide',
        compiledTruth: 'Zero-downtime rolling deploy guide.',
        timeline: '',
        body: 'Zero-downtime rolling deploy guide.',
        trustTag: 'owner_verified',
        sensitivity: 'normal',
        sourceRef: 'repo:deploy.md',
        wikilinks: [],
        updatedAt: 5_000,
      })
      const st = await customAdapter.stats()
      assert.equal(st.docCount, 1)
      assert.equal(st.backend, 'sqlite_fts')
      const qHits = await customAdapter.query({ query: 'rolling deploy', maxSensitivity: 'normal' })
      assert.equal(qHits[0]?.slug, 'ops/deploy-guide')
      assert.ok(qHits[0]!.lexicalScore > 0)
    } finally {
      customAdapter.close()
    }

    const limitedCtx = await router.assemblePromptContext({
      owner: OWNER,
      query: 'incident postmortem',
      caller: 'owner',
      maxSensitivity: 'normal',
      limit: 1,
    })
    assert.ok(limitedCtx.retrieval.sections.length <= 1)
  })
})
