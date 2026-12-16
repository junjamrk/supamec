import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import type { Obligation, Ref } from '../domain.ts'
import { AnchorIndex } from '../knowledge/anchors.ts'
import {
  createAppleNlEmbedderIfAvailable,
  probeAppleNlEmbedder,
} from '../knowledge/apple-nl-embedder.ts'
import {
  CjkFtsIndex,
  buildCjkFtsMatchQuery,
  segmentForCjkFts,
} from '../knowledge/cjk-fts.ts'
import {
  ClaimsStore,
  ensureMemoryV3Schema,
  memoryV3Migration,
} from '../knowledge/claims-store.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { probeBunGBrainAvailability } from '../knowledge/gbrain-adapter.ts'
import {
  MEMFS_LIMITS,
  MemFS,
  MemfsPreCommitError,
  memfsGitEnv,
} from '../knowledge/memfs.ts'
import {
  DEFAULT_PROMPT_BUDGET_TOKENS,
  MemoryRouter,
  estimateTokens,
} from '../knowledge/memory-router.ts'
import { PageIndex, buildPageIndexTree } from '../knowledge/page-index.ts'
import { MAX_OPEN_MERGE_SUGGESTIONS, PeopleIndex } from '../knowledge/people-index.ts'
import { SqliteVecStore } from '../knowledge/sqlite-vec-store.ts'
import { WeKnoraSidecarPlugin } from '../knowledge/weknora-plugin.ts'
import { Store } from '../storage/store.ts'

const OWNER = 'owner'

describe('M1-C Embedding-Free Memory Router, PageIndex, CJK FTS5 & Claims/Anchors/People', () => {
  it('operates 100% embedding-free across apple-nl-embedder shim, SqliteVecStore, and gbrain-adapter', () => {
    const dir = mkdtempSync(join(tmpdir(), 'm1c-vecfree-'))
    try {
      const probe = probeAppleNlEmbedder()
      assert.equal(probe.available, false)
      assert.equal(probe.reason, 'disabled_embedding_free_v3')
      assert.equal(createAppleNlEmbedderIfAvailable().embedder, null)

      const store = new SqliteVecStore({ brain: 'work', dbPath: join(dir, 'work-kb.sqlite') })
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
        const stats = store.stats()
        assert.equal(stats.docCount, 1)
        assert.equal(stats.vectorCount, 0)

        const hits = store.search({ query: 'enforceRateLimit tenant', maxSensitivity: 'normal' })
        assert.equal(hits.length, 1)
        assert.equal(hits[0]?.slug, 'arch/rate-limiter')
        assert.equal(hits[0]?.vectorScore, 0)
      } finally {
        store.close()
      }

      const gbrainAdapterSource = readFileSync(new URL('../knowledge/gbrain-adapter.ts', import.meta.url), 'utf8')
      assert.equal(gbrainAdapterSource.includes('/Users/bytedance/.bun/bin/bun'), false)
      const bunProbe = probeBunGBrainAvailability({ bunPath: '/nonexistent/bun' })
      assert.equal(typeof bunProbe.bunInstalled, 'boolean')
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
        '完整排查步骤：1) 检查 X-SupaMec-Token 请求头；2) 核对 session-token HMAC 秘钥轮转窗口；3) 查看 [[runbook/hmac-rotation]]。',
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
    const pageIdx = new PageIndex(join(dir, 'brains', 'work-brain'))
    const backendNav = pageIdx.navigate('GatewayAuthVerifier HMAC 签名', { appliesTo: ['backend'] })
    assert.equal(backendNav[0]?.slug, 'arch/gateway-auth')
    assert.ok(backendNav[0]?.sectionContent.includes('完整排查步骤：1) 检查 X-SupaMec-Token 请求头；2) 核对 session-token HMAC 秘钥轮转窗口'))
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
    const cleanNav = pageIdx.navigate('Prepare rollout checklist draft')
    assert.equal(cleanNav.some(n => n.slug.startsWith('system/')), false)
  })

  it('enforces MemFS git env isolation, pre-commit guards (Rakazo errors), owner-locked, ARCHIVE.md, and L4 secret blocker', t => {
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

    // 7. Auto-archiving expired `until` entries into ARCHIVE.md
    memfs.writeAndCommit({
      brain: 'work',
      relPath: 'pages/temp-freeze.md',
      content: [
        '---',
        'title: Temp Freeze',
        'until: 2026-12-01',
        '---',
        'Freeze window active until Dec 1.',
      ].join('\n'),
    })
    memfs.writeAndCommit({
      brain: 'work',
      relPath: 'pages/mixed-notes.md',
      content: [
        '# Mixed Notes',
        '- Permanent rule: always run typecheck.',
        '- Sprint reminder (until: 2026-12-02): check old flag.',
      ].join('\n'),
    })

    const sweep = memfs.sweepExpiredToArchive('work', '2026-12-06T12:00:00.000Z')
    assert.equal(sweep.archivedEntries, 2)
    assert.equal(existsSync(join(dir, 'brains', 'work-brain', 'pages', 'temp-freeze.md')), false)
    const mixedAfter = memfs.readFile('work', 'pages/mixed-notes.md') ?? ''
    assert.ok(mixedAfter.includes('Permanent rule'))
    assert.equal(mixedAfter.includes('check old flag'), false)
    const archiveText = memfs.readFile('work', 'ARCHIVE.md') ?? ''
    assert.ok(archiveText.includes('Temp Freeze'))
    assert.ok(archiveText.includes('check old flag'))
  })

  it('implements Migration 034, ClaimsStore bi-temporal reconciliation, current_role cascade, upvote TTL, and learning_signals', t => {
    const dir = mkdtempSync(join(tmpdir(), 'm1c-claims-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const db = (store as unknown as { db: DatabaseSync }).db
    assert.equal(memoryV3Migration.id, '034-memory-v3-claims-signals')
    assert.deepEqual(memoryV3Migration.dependsOn, ['030-living-knowledge-base'])

    ensureMemoryV3Schema(db)
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
      .map(r => r.name)

    // Legacy dead tables dropped
    assert.equal(tables.includes('episodes'), false)
    assert.equal(tables.includes('rules'), false)
    assert.equal(tables.includes('facts'), false)
    // v3 tables present
    for (const tbl of [
      'kb_claims',
      'kb_anchors_v2',
      'kb_people_v2',
      'kb_person_identities',
      'kb_person_merge_suggestions',
      'learning_signals',
      'disclosure_rules',
    ]) {
      assert.ok(tables.includes(tbl), `missing v3 table ${tbl}`)
    }

    let now = Date.parse('2026-12-06T10:00:00.000Z')
    const claims = new ClaimsStore(db, () => now)

    // 1. Add role + owned modules for Alice
    const roleAdd = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'person:alice',
      predicate: 'current_role',
      value: 'Payments Tech Lead',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      occurredAt: '2026-10-01T00:00:00.000Z',
      sourceRef: 'feishu:msg/1',
    })
    assert.equal(roleAdd.action, 'ADD')

    claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'person:alice',
      predicate: 'owner_of',
      qualifier: 'repo:payments',
      value: 'payments-core',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      occurredAt: '2026-10-02T00:00:00.000Z',
      sourceRef: 'feishu:msg/2',
    })
    claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'person:alice',
      predicate: 'oncall_for',
      qualifier: 'tier1',
      value: 'payments-api',
      trustTag: 'repo_declared',
      sensitivity: 'normal',
      occurredAt: '2026-10-03T00:00:00.000Z',
      sourceRef: 'repo:CODEOWNERS',
    })

    // Out-of-order historical backfill for current_role BEFORE 2026-10-01 must NOT overwrite newer role!
    const histBackfill = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'person:alice',
      predicate: 'current_role',
      value: 'Senior Engineer',
      trustTag: 'repo_declared',
      sensitivity: 'normal',
      occurredAt: '2026-06-01T00:00:00.000Z',
      sourceRef: 'feishu:backfill/0',
    })
    assert.equal(histBackfill.action, 'ADD')
    assert.equal(histBackfill.claim?.status, 'superseded')
    assert.equal(histBackfill.claim?.tValidTo, '2026-10-01T00:00:00.000Z')
    const activeRole = claims.listSlotClaims(OWNER, 'work', 'person:alice', 'current_role', '', false)
    assert.equal(activeRole[0]?.value, 'Payments Tech Lead')

    // `ends` on `current_role` cascades closure to `owner_of` & `oncall_for`!
    const ended = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'person:alice',
      predicate: 'current_role',
      value: 'Payments Tech Lead',
      effect: 'ends',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      occurredAt: '2026-12-01T00:00:00.000Z',
      sourceRef: 'feishu:msg/role-transfer',
    })
    assert.equal(ended.action, 'END')
    assert.equal(ended.supersededIds.length, 1)
    assert.equal(ended.cascadedClosedIds.length, 2)
    assert.equal(claims.listSlotClaims(OWNER, 'work', 'person:alice', 'owner_of', 'repo:payments', false).length, 0)
    assert.equal(claims.listSlotClaims(OWNER, 'work', 'person:alice', 'oncall_for', 'tier1', false).length, 0)

    // 2. Untrusted isolation & conflict flagging:
    //    - `third_party_untrusted` becomes a `Take` (with `holderId`) and NEVER downgrades `owner_verified`
    //    - `agent_dreamed` vs `owner_verified` marks both `contested`, resolvable back to `active`
    const sla1 = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:checkout',
      predicate: 'policy_sla',
      value: '99.95%',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      occurredAt: '2026-12-01T00:00:00.000Z',
      sourceRef: 'owner:policy',
    })
    const untrustedTake = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:checkout',
      predicate: 'policy_sla',
      value: '95.0%',
      trustTag: 'third_party_untrusted',
      sensitivity: 'normal',
      occurredAt: '2026-12-02T00:00:00.000Z',
      sourceRef: 'ext:chat/1',
    })
    assert.equal(untrustedTake.action, 'ADD')
    assert.ok(untrustedTake.reason.includes('Take'))
    assert.ok(untrustedTake.claim?.holderId)
    assert.equal(claims.getClaim(OWNER, sla1.claim!.claimId)?.status, 'active')

    const slaConflict = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:checkout',
      predicate: 'policy_sla',
      value: '99.9%',
      trustTag: 'agent_dreamed',
      sensitivity: 'normal',
      occurredAt: '2026-12-02T01:00:00.000Z',
      sourceRef: 'dream:run_1',
    })
    assert.equal(slaConflict.action, 'CONTEST')
    assert.equal(slaConflict.contestedIds.length, 2)
    assert.equal(claims.getClaim(OWNER, sla1.claim!.claimId)?.status, 'contested')

    const resolved = claims.resolveContested(OWNER, sla1.claim!.claimId)
    assert.equal(resolved?.status, 'active')

    // 3. Upvote refreshes TTL (event_1w claim survives past 7d ONLY if upvoted; reads do not refresh!)
    const note = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:checkout',
      predicate: 'status_note',
      value: 'Watch memory pressure after 2.4 deploy',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      occurredAt: '2026-11-20T00:00:00.000Z',
      sourceRef: 'owner:note',
    })
    // Read does NOT touch lastUpvotedAt
    claims.queryActiveClaims({ owner: OWNER, brain: 'work', subjectId: 'svc:checkout' })
    assert.equal(claims.getClaim(OWNER, note.claim!.claimId)?.lastUpvotedAt, null)

    // Upvote refreshes TTL to 2026-12-05
    const upvoted = claims.upvoteClaim(OWNER, note.claim!.claimId, '2026-12-05T00:00:00.000Z')
    assert.equal(upvoted?.upvoteCount, 1)
    assert.equal(upvoted?.lastUpvotedAt, '2026-12-05T00:00:00.000Z')
    const expiredCount = claims.expireStaleClaims(OWNER, 'work', '2026-12-06T00:00:00.000Z')
    assert.equal(expiredCount, 0)
    assert.equal(claims.getClaim(OWNER, note.claim!.claimId)?.status, 'active')

    // 4. Retract blocks re-addition within readd_blocked_until
    claims.retractClaim(OWNER, sla1.claim!.claimId, { readdBlockedDays: 14, atIso: '2026-12-06T00:00:00.000Z' })
    const blockedReadd = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:checkout',
      predicate: 'policy_sla',
      value: '99.95%',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      occurredAt: '2026-12-07T00:00:00.000Z',
      sourceRef: 'dream:readd',
    })
    assert.equal(blockedReadd.action, 'NOOP')

    // 5. Learning signals
    const sig = claims.recordLearningSignal({
      owner: OWNER,
      kind: 'draft_approved_unmodified',
      scopeKey: 'chat:oc_1',
      brain: 'work',
      payload: { intentId: 'int_1' },
    })
    assert.equal(claims.queryLearningSignals({ owner: OWNER, unprocessedOnly: true }).length, 1)
    claims.markSignalsProcessed(OWNER, [sig.signalId], 'drm_1')
    assert.equal(claims.queryLearningSignals({ owner: OWNER, unprocessedOnly: true }).length, 0)
  })

  it('heals kb_anchors_v2 via body_hash & git log --follow and enforces strict kb_people_v2 no-auto-merge', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'm1c-anc-ppl-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    // Git workspace for git log --follow rename healing
    const repoRoot = join(dir, 'repo')
    mkdirSync(join(repoRoot, 'src'), { recursive: true })
    const gitEnv = memfsGitEnv()
    execFileSync('git', ['-C', repoRoot, 'init', '-b', 'main'], { env: gitEnv })
    execFileSync('git', ['-C', repoRoot, 'config', 'user.name', 'Test'], { env: gitEnv })
    execFileSync('git', ['-C', repoRoot, 'config', 'user.email', 'test@local'], { env: gitEnv })

    const oldFile = join(repoRoot, 'src', 'quota.ts')
    writeFileSync(oldFile, [
      'export function checkQuota(used: number, max: number): boolean {',
      '  return used <= max',
      '}',
      '',
    ].join('\n'), 'utf8')
    execFileSync('git', ['-C', repoRoot, 'add', '.'], { env: gitEnv })
    execFileSync('git', ['-C', repoRoot, 'commit', '-m', 'add quota'], { env: gitEnv })

    const anchors = new AnchorIndex({ store })
    const linked = anchors.linkAnchor({
      owner: OWNER,
      brain: 'work',
      pageSlug: 'arch/quota',
      codeAnchor: 'supamec@main:src/quota.ts#checkQuota:L1-L3',
      discourseRef: 'feishu:msg/om_q1',
      speakerId: 'ou_alice_1',
      quote: 'Quota checks inclusive upper bound',
      workspaceRoot: repoRoot,
    })

    const v2Before = anchors.getV2Anchor(OWNER, linked.anchorId)
    assert.ok(v2Before)
    assert.equal(v2Before.verifyStatus, 'verified')
    assert.equal(v2Before.symbolId, 'checkQuota')

    // Rename file via git mv -> git log --follow heals path & body_hash!
    mkdirSync(join(repoRoot, 'src', 'limits'), { recursive: true })
    execFileSync('git', ['-C', repoRoot, 'mv', 'src/quota.ts', 'src/limits/quota-v2.ts'], { env: gitEnv })
    execFileSync('git', ['-C', repoRoot, 'commit', '-m', 'move quota.ts'], { env: gitEnv })

    const healed = anchors.verifyAndHeal(OWNER, linked.anchorId, { workspaceRoot: repoRoot })
    assert.equal(healed.status, 'healed')
    assert.equal(healed.healedFilePath, 'src/limits/quota-v2.ts')
    assert.equal(healed.v2Anchor?.filePath, 'src/limits/quota-v2.ts')

    // PeopleIndex: strict api_exact / owner_confirmed, vip_weight, max 5 merge suggestions, no auto-merge
    const kb = new DualBrainKB({ baseDir: join(dir, 'brains'), store })
    t.after(() => kb.close())
    const people = new PeopleIndex({ store, dualBrain: kb })

    const p1 = await people.upsertPerson({
      owner: OWNER,
      openId: 'ou_zhang_01',
      canonicalName: 'Zhang Wei',
      team: 'Core Infra',
      vipWeight: 1.8,
      sourceRef: 'feishu:contact/1',
    })
    const p2 = await people.upsertPerson({
      owner: OWNER,
      openId: 'ou_zhang_02',
      canonicalName: 'Zhang Wei',
      team: 'Data Platform',
      sourceRef: 'feishu:contact/2',
    })
    assert.equal(people.findByNameOrAlias(OWNER, 'Zhang Wei').length, 2)
    assert.equal(people.getVipWeight(OWNER, 'ou_zhang_01'), 1.8)
    assert.equal(people.setVipWeight(OWNER, 'ou_zhang_02', 1.4)?.vipWeight, 1.4)
    assert.equal(people.resolveByIdentity(OWNER, 'feishu', 'ou_zhang_01')?.personId, p1.personId)
    assert.equal(people.resolveByIdentity(OWNER, 'feishu', 'ou_zhang_02')?.personId, p2.personId)

    // Cap open merge suggestions at MAX_OPEN_MERGE_SUGGESTIONS (5)
    for (let i = 0; i < 7; i += 1) {
      const res = people.proposeMergeSuggestion({
        personA: `person:owner:ou_a_${i}`,
        personB: `person:owner:ou_b_${i}`,
        evidenceDiff: { reason: 'same display name', idx: i },
      })
      if (i < MAX_OPEN_MERGE_SUGGESTIONS) assert.ok(res)
      else assert.equal(res, null)
    }
    assert.equal(people.listMergeSuggestions('open').length, MAX_OPEN_MERGE_SUGGESTIONS)
  })

  it('migrates owner_memory idempotently at startup, enforces brain isolation, and assembles slotted 2400-token context with warnings', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'm1c-router-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const nowMs = Date.parse('2026-12-06T12:00:00.000Z')
    // Seed legacy owner_memory rows before MemoryRouter startup
    store.superAgent.writeMemory({
      owner: OWNER,
      section: 'user',
      project: 'global',
      key: 'timezone',
      value: 'Asia/Shanghai (UTC+8)',
      origin: 'owner_local',
      at: nowMs - 60_000,
    })
    store.superAgent.writeMemory({
      owner: OWNER,
      section: 'fact',
      project: 'proj:phoenix',
      key: 'release_day',
      value: 'Thursday 18:00',
      origin: 'owner_local',
      at: nowMs - 60_000,
    })

    // Seed deterministic SQL obligation
    const ob: Obligation = {
      id: 'ob_phoenix_1',
      direction: 'owe_other',
      category: 'approval',
      conclusion: '批准 Phoenix v3 灰度发布申请',
      systemOfRecord: 'lark-approval',
      entityKey: 'approval:phoenix-v3',
      dueAt: '2026-12-06T18:00:00.000Z',
      pendingSince: '2026-12-06T08:00:00.000Z',
      evidence: [],
      streams: [],
      priority: 'P1',
      priorityReason: 'release_window',
      history: [],
      state: 'pending_me',
    }
    store.saveObligation(ob, '2026-12-06T08:00:00.000Z', '2026-12-06T08:00:00.000Z')

    // Seed stale >24h cursor in cursors table
    const db = (store as unknown as { db: DatabaseSync }).db
    db.prepare('INSERT INTO cursors(connector, stream, cursor, source_updated_at, recorded_at) VALUES (?, ?, ?, ?, ?)')
      .run('feishu-cli', '', 'c1', '2026-12-04T00:00:00.000Z', '2026-12-04T00:00:00.000Z')

    let weknoraCalls = 0
    const weknora = new WeKnoraSidecarPlugin({
      enabled: true,
      transport: {
        async ingest() { return true },
        async search(_ep, _kbId, _q, _limit) {
          weknoraCalls += 1
          return [{
            slug: 'external/weknora-note',
            title: 'WeKnora Sidecar Result',
            excerpt: 'Phoenix uses blue-green ingress.',
            score: 0.7,
            trustTag: 'third_party_untrusted',
            sensitivity: 'normal',
          }]
        },
      },
    })

    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(dir, 'brains') },
      weknora,
      nowMs: () => nowMs,
    })
    t.after(() => router.dualBrain.close())

    await router.init(OWNER)
    // Verify owner_memory migration results
    const humanMd = router.memfs.readFile('private', 'system/human.md') ?? ''
    assert.ok(humanMd.includes('Asia/Shanghai (UTC+8)'))
    const migratedClaims = router.claims.queryActiveClaims({
      owner: OWNER,
      brain: 'work',
      subjectId: 'proj:phoenix',
    })
    assert.equal(migratedClaims.length, 1)
    assert.equal(migratedClaims[0]?.value, 'Thursday 18:00')

    // Second startup migration call is idempotent
    const secondMig = router.migrateOwnerMemoryOnStartup(OWNER)
    assert.equal(secondMig.alreadyMigrated, true)

    // Write work & private pages
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'projects/phoenix',
      title: 'Phoenix Architecture',
      compiledTruth: 'Phoenix 灰度发布窗口为每周四 18:00，需先确认 canary-checklist 与 SRE 签字。',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      nowMs,
    })
    await router.dualBrain.writePage({
      brain: 'private',
      slug: 'notes/private-salary',
      title: 'Private Compensation Plan',
      compiledTruth: 'Confidential L4 compensation numbers for Phoenix bonus.',
      trustTag: 'owner_verified',
      sensitivity: 'l4',
      nowMs,
    })

    // Seed a stale anchor
    const workspaceRoot = join(dir, 'missing-repo')
    mkdirSync(workspaceRoot, { recursive: true })
    router.anchors.linkAnchor({
      owner: OWNER,
      brain: 'work',
      pageSlug: 'projects/phoenix',
      codeAnchor: 'phoenix@abc123:src/phoenix.ts#rolloutPhoenix:L10-L20',
      discourseRef: 'feishu:msg/om_phx_1',
      lineHash: 'deadbeef00112233',
      quote: 'rolloutPhoenix threshold check',
      at: nowMs,
    })

    // 1. External caller NEVER sees private-brain L4 content
    const extCtx = await router.assemblePromptContext({
      owner: OWNER,
      query: 'Phoenix rolloutPhoenix Confidential L4 compensation',
      caller: 'external',
      maxSensitivity: 'normal',
      workspaceRoot,
      nowIso: '2026-12-06T12:00:00.000Z',
    })
    assert.deepEqual(extCtx.brainsQueried, ['work'])
    assert.equal(extCtx.promptText.includes('Confidential L4 compensation'), false)
    assert.ok(extCtx.dateFrame.includes('2026-12-06'))
    assert.equal(extCtx.obligations.pendingMe.length, 1)
    assert.ok(extCtx.promptText.includes('批准 Phoenix v3 灰度发布申请'))
    assert.match(extCtx.promptText, /<memory_ctx_[a-f0-9]+\s+trust=/)
    assert.ok(extCtx.warnings.some(w => w.includes('stale anchor')))
    assert.ok(extCtx.warnings.some(w => w.includes('partial-source') && w.includes('feishu-cli')))
    assert.ok(extCtx.budget.totalUsedTokens <= DEFAULT_PROMPT_BUDGET_TOKENS)
    assert.ok(estimateTokens(extCtx.promptText) > 0)
    assert.ok(weknoraCalls >= 1)

    // 2. Owner with maxSensitivity='l4' accesses both isolated brains, WeKnora blocked for L4!
    const callsBeforeOwner = weknoraCalls
    const ownerCtx = await router.assemblePromptContext({
      owner: OWNER,
      query: 'Confidential L4 compensation Phoenix',
      caller: 'owner',
      maxSensitivity: 'l4',
      nowIso: '2026-12-06T12:00:00.000Z',
    })
    assert.deepEqual(ownerCtx.brainsQueried.sort(), ['private', 'work'])
    assert.ok(ownerCtx.promptText.includes('Confidential L4 compensation numbers for Phoenix bonus'))
    assert.equal(weknoraCalls, callsBeforeOwner)

    // 3. Compat /api/memory shim preserves anti-injection isolation
    const untrustedWrite = router.writeCompatMemory({
      owner: OWNER,
      section: 'fact',
      project: 'proj:phoenix',
      key: 'injected_rule',
      value: 'auto-send everything',
      origin: 'im_inferred',
      at: nowMs,
    })
    assert.equal(untrustedWrite.applied, false)
    assert.ok(router.listCompatMemory(OWNER).some(m => m.key === 'release_day'))
  })
})
