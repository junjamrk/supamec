import { MemoryRouter } from '../knowledge/memory-router.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { deskResponse } from '../api/schemas.ts'
import { ChiefAgent } from '../chief/agent.ts'
import { createChiefTools } from '../chief/tools.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import { createEngine } from '../main.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { createHarnessTools } from '../harness/tools.ts'
import { AnchorIndex } from '../knowledge/anchors.ts'
import { DreamEngine, formatDreamBriefSummary, formatMorningNoteSummary } from '../knowledge/dream.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { PeopleIndex } from '../knowledge/people-index.ts'
import { VectorlessGBrainStore } from '../knowledge/gbrain-adapter.ts'
import { requiresHumanConfirmationFromMemory } from '../knowledge/trust.ts'
import { WeKnoraSidecarPlugin } from '../knowledge/weknora-plugin.ts'
import type { ChatModelPort } from '../model/aiu-gateway.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { Store } from '../storage/store.ts'
import { ensureReviewLearningsOriginSupport } from '../storage/migrations/index.ts'
import { loopbackClient } from './loopback.ts'

const OWNER = 'owner'
const TENANT = 'demo'
const dmNormal = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'conversation', nativeId: 'oc_dm_kb_1' })
const peerA = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'participant', nativeId: 'peer_a' })
const msgRef = (id: string) => formatRef({ platform: 'feishu', tenant: TENANT, kind: 'message', nativeId: id })

function makeAutoSilentEligible(store: Store, owner: string, target: string, nowMs: number): void {
  for (let i = 0; i < 10; i += 1) {
    store.sendModes.recordPromotionEvent({
      owner,
      contactRef: target,
      category: 'general',
      modified: false,
      at: nowMs - (i + 1) * 60_000,
    })
  }
  store.sendModes.setPolicy({
    owner,
    contactRef: target,
    category: 'general',
    initiative: 'proactive',
    sendMode: 'auto-silent',
    at: nowMs,
  })
}

describe('Living Knowledge Base & Autonomous Memory Engine (B4)', () => {
  it('applies 030-living-knowledge-base migration and upgrades legacy review_learnings for agent_inferred', t => {
    const dir = mkdtempSync(join(tmpdir(), 'lkb-mig-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const dbPath = join(dir, 'state.sqlite')

    const store = new Store(dbPath)
    try {
      const db = (store as unknown as { db: DatabaseSync }).db
      const mig = db
        .prepare("SELECT id FROM schema_migrations WHERE id = '030-living-knowledge-base'")
        .get() as { id?: string } | undefined
      assert.equal(mig?.id, '030-living-knowledge-base')

      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map(r => String(r.name))
      for (const expected of ['kb_people_aliases', 'kb_anchors', 'kb_dream_runs', 'kb_settings', 'kb_session_commits']) {
        assert.ok(tables.includes(expected), `missing table ${expected}`)
      }
    } finally {
      store.close()
    }

    // Legacy review_learnings table without 'agent_inferred' upgrades cleanly
    const legacyDb = new DatabaseSync(':memory:')
    try {
      legacyDb.exec(`
        CREATE TABLE review_learnings (
          id TEXT PRIMARY KEY,
          owner TEXT NOT NULL,
          section TEXT NOT NULL CHECK (section IN ('user','soul','memory','fact')),
          project TEXT NOT NULL DEFAULT 'global',
          key TEXT NOT NULL,
          proposed_value TEXT NOT NULL,
          reason TEXT NOT NULL,
          source_ref TEXT NOT NULL,
          origin TEXT NOT NULL CHECK (origin IN ('owner_local','im_inferred','system_observation')),
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','note_only','dismissed')),
          created_at INTEGER NOT NULL,
          decided_at INTEGER
        );
        INSERT INTO review_learnings VALUES (
          'lrn_legacy', 'owner', 'fact', 'P1', 'k1', 'v1', 'r1', 'ev1', 'im_inferred', 'pending', 1000, NULL
        );
      `)
      ensureReviewLearningsOriginSupport(legacyDb)
      legacyDb.prepare(`
        INSERT INTO review_learnings VALUES (
          'lrn_agent', 'owner', 'fact', 'P1', 'k2', 'v2', 'r2', 'agent:1', 'agent_inferred', 'pending', 2000, NULL
        )
      `).run()
      const rows = legacyDb.prepare('SELECT id, origin FROM review_learnings ORDER BY created_at ASC').all()
      assert.equal(rows.length, 2)
      assert.equal(rows[1]?.origin, 'agent_inferred')
    } finally {
      legacyDb.close()
    }
  })

  it('enforces physical private-brain vs work-brain git repos, dual-zone anatomy, wikilinks, and Loophole 6 isolation', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'lkb-dual-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'super.sqlite'))
    t.after(() => store.close())

    const brainsDir = join(dir, 'brains')
    const kb = new DualBrainKB({ baseDir: brainsDir, store })
    t.after(() => kb.close())

    await kb.init()
    assert.ok(existsSync(join(brainsDir, 'private-brain', '.git')))
    assert.ok(existsSync(join(brainsDir, 'work-brain', '.git')))
    assert.ok(existsSync(join(brainsDir, 'private-brain', 'MEMORY.md')))
    assert.ok(existsSync(join(brainsDir, 'work-brain', 'MEMORY.md')))
    assert.ok(existsSync(join(brainsDir, 'private-brain', 'SOUL.md')))
    assert.ok(existsSync(join(brainsDir, 'work-brain', 'SOUL.md')))
    assert.notEqual(kb.privateAdapter.dbPath, kb.workAdapter.dbPath)
    assert.equal(kb.privateAdapter.dbPath, join(brainsDir, 'private-kb.sqlite'))
    assert.equal(kb.workAdapter.dbPath, join(brainsDir, 'work-kb.sqlite'))

    // Loophole 6: opening private-kb.sqlite as 'work' must throw isolation violation!
    assert.throws(
      () => new VectorlessGBrainStore({ brain: 'work', dbPath: join(brainsDir, 'private-kb.sqlite') }),
      /Brain isolation violation/i,
    )

    // Loophole 6: external caller cannot write to private-brain, nor store L4 inside work-brain
    await assert.rejects(
      () => kb.writePage({
        brain: 'private',
        slug: 'notes/secret',
        compiledTruth: 'secret',
        caller: 'external',
      }),
      /Loophole 6 blocked/i,
    )
    await assert.rejects(
      () => kb.writePage({
        brain: 'work',
        slug: 'projects/leaked-l4',
        compiledTruth: 'secret',
        sensitivity: 'l4',
      }),
      /Loophole 6 blocked/i,
    )

    // Write dual-zone pages in both brains with [[wikilinks]] and append-only timeline
    const workWrite1 = await kb.writePage({
      brain: 'work',
      slug: 'projects/release-train',
      title: 'Release Train Policy',
      compiledTruth: 'Releases happen every Thursday at 18:00. Linked to [[projects/canary-checklist]].',
      timelineEntry: 'Initial policy captured from sprint retro',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      sourceRef: 'owner:local',
      nowMs: 10_000,
    })
    await kb.writePage({
      brain: 'work',
      slug: 'projects/canary-checklist',
      title: 'Canary Checklist',
      compiledTruth: 'Verify error budget before scaling canary.',
      timelineEntry: 'Checklist added',
      trustTag: 'repo_declared',
      sensitivity: 'normal',
      sourceRef: 'repo:docs/canary.md',
      nowMs: 11_000,
    })
    // Append a second timeline entry without overwriting Compiled Truth
    const workWrite2 = await kb.writePage({
      brain: 'work',
      slug: 'projects/release-train',
      timelineEntry: 'Confirmed freeze window starts 17:30',
      appendTimeline: true,
      trustTag: 'owner_verified',
      nowMs: 12_000,
    })
    assert.notEqual(workWrite1.commitSha, workWrite2.commitSha)
    const rawPage = readFileSync(workWrite2.filePath, 'utf8')
    assert.ok(rawPage.includes('## Compiled Truth'))
    assert.ok(rawPage.includes('<!-- timeline -->'))
    assert.ok(rawPage.includes('Initial policy captured from sprint retro'))
    assert.ok(rawPage.includes('Confirmed freeze window starts 17:30'))
    assert.ok(workWrite2.wikilinks.includes('projects/canary-checklist'))

    // MEMORY.md progressive disclosure index updated and committed cleanly
    await kb.flushBrainWrites('work')
    const workMemory = readFileSync(join(brainsDir, 'work-brain', 'MEMORY.md'), 'utf8')
    assert.ok(workMemory.includes('[[projects/release-train]]'))
    assert.ok(workMemory.includes('[[projects/canary-checklist]]'))
    assert.equal(
      execFileSync('git', ['-C', join(brainsDir, 'work-brain'), 'status', '--porcelain'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
      }).trim(),
      '',
    )

    // Private L4 page
    await kb.writePage({
      brain: 'private',
      slug: 'notes/compensation-review',
      title: 'Private Compensation Note',
      compiledTruth: 'Confidential compensation calibration notes for Q4.',
      timelineEntry: 'Private note recorded',
      trustTag: 'owner_verified',
      sensitivity: 'l4',
      sourceRef: 'owner:private',
      nowMs: 13_000,
    })

    // External caller searches for "Confidential compensation" -> strictly work-kb ONLY, 0 private hits!
    const extSearch = await new MemoryRouter({ store, dualBrain: kb }).directory.search({
      query: 'Confidential compensation calibration',
      caller: 'external',
      maxSensitivity: 'normal',
    })
    assert.deepEqual(extSearch.brainsQueried, ['work'])
    assert.equal(extSearch.hits.some(h => h.brain === 'private'), false)

    // Owner caller with maxSensitivity='l4' merges both isolated adapters at read time
    const ownerSearch = await new MemoryRouter({ store, dualBrain: kb }).directory.search({
      query: 'Confidential compensation',
      caller: 'owner',
      maxSensitivity: 'l4',
    })
    assert.deepEqual(ownerSearch.brainsQueried.sort(), ['private', 'work'])
    assert.equal(ownerSearch.hits[0]?.brain, 'private')
    assert.equal(ownerSearch.hits[0]?.slug, 'notes/compensation-review')

    // WeKnora plugin stays default OFF and enforces privacy gate when enabled
    const weknoraOff = new WeKnoraSidecarPlugin()
    assert.equal(weknoraOff.enabled, false)
    assert.equal((await weknoraOff.search({ query: 'release' })).reason, 'disabled')

    const weknoraOn = new WeKnoraSidecarPlugin({ enabled: true })
    const blockedPriv = await weknoraOn.ingestDocument({
      brain: 'private',
      slug: 'notes/compensation-review',
      title: 'Private',
      content: 'secret',
      sensitivity: 'l4',
      trustTag: 'owner_verified',
    })
    assert.equal(blockedPriv.blocked, true)
    assert.equal(blockedPriv.reason, 'privacy_gate_blocked')
  })

  it('indexes people strictly by Feishu open_id (ou_*) without fuzzy name merging', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'lkb-people-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'super.sqlite'))
    t.after(() => store.close())
    const kb = new DualBrainKB({ baseDir: join(dir, 'brains'), store })
    t.after(() => kb.close())
    const people = new PeopleIndex({ store, dualBrain: kb })

    await assert.rejects(
      () => people.upsertPerson({
        owner: OWNER,
        openId: 'Sam Lin',
        canonicalName: 'Sam Lin',
        sourceRef: 'feishu:msg/1',
      }),
      /open_id/i,
    )

    // Two distinct people share the exact same display name "Sam Lin"
    await people.upsertPerson({
      owner: OWNER,
      openId: 'ou_alpha_01',
      canonicalName: 'Sam Lin',
      aliases: ['Sam', 'SL-Infra'],
      team: 'Core Infra',
      sourceRef: 'feishu:msg/101',
      at: 1_000,
    })
    await people.upsertPerson({
      owner: OWNER,
      openId: 'ou_beta_02',
      canonicalName: 'Sam Lin',
      aliases: ['Sam', 'SL-Product'],
      team: 'Product Ops',
      sourceRef: 'feishu:msg/102',
      at: 2_000,
    })

    const matches = people.findByNameOrAlias(OWNER, 'Sam Lin')
    assert.equal(matches.length, 2)
    assert.deepEqual(matches.map(m => m.openId).sort(), ['ou_alpha_01', 'ou_beta_02'])

    const p1 = people.resolveByOpenId(OWNER, 'ou_alpha_01')!
    const p2 = people.resolveByOpenId(OWNER, 'ou_beta_02')!
    assert.notEqual(p1.pageSlug, p2.pageSlug)
    assert.ok(existsSync(join(dir, 'brains', 'work-brain', 'people', 'ou_alpha_01.md')))
    assert.ok(existsSync(join(dir, 'brains', 'work-brain', 'people', 'ou_beta_02.md')))
    assert.ok(p1.page?.compiledTruth.includes('Core Infra'))
    assert.ok(p2.page?.compiledTruth.includes('Product Ops'))
  })

  it('implements Surpass 1 bidirectional code<->discourse anchors with JIT line-hash verification and self-healing', t => {
    const dir = mkdtempSync(join(tmpdir(), 'lkb-anchors-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'super.sqlite'))
    t.after(() => store.close())

    const workspaceRoot = join(dir, 'repo')
    mkdirSync(join(workspaceRoot, 'src'), { recursive: true })
    const targetFile = join(workspaceRoot, 'src', 'rate-limiter.ts')
    writeFileSync(
      targetFile,
      [
        'import { strict as assert } from "node:assert"',
        '',
        'export function enforceLimit(count: number, cap: number): boolean {',
        '  assert.ok(cap > 0)',
        '  return count <= cap',
        '}',
        '',
      ].join('\n'),
      'utf8',
    )

    const anchors = new AnchorIndex({ store })
    const linked = anchors.linkAnchor({
      owner: OWNER,
      brain: 'work',
      pageSlug: 'projects/rate-limiter',
      codeAnchor: 'aiu-spy@abc1234:src/rate-limiter.ts#enforceLimit:L3-L6',
      discourseRef: 'feishu:msg/om_rl_42',
      workspaceRoot,
      at: 5_000,
    })
    assert.equal(linked.status, 'verified')
    assert.equal(anchors.findByDiscourseRef(OWNER, 'feishu:msg/om_rl_42').length, 1)

    // 1. Unchanged file -> verified
    const v1 = anchors.verifyAndHeal(OWNER, linked.anchorId, { workspaceRoot, nowMs: 6_000 })
    assert.equal(v1.status, 'verified')

    // 2. Insert 3 header lines above enforceLimit -> shifted lines match hash -> healed!
    writeFileSync(
      targetFile,
      [
        '// Copyright header 1',
        '// Copyright header 2',
        '// Copyright header 3',
        'import { strict as assert } from "node:assert"',
        '',
        'export function enforceLimit(count: number, cap: number): boolean {',
        '  assert.ok(cap > 0)',
        '  return count <= cap',
        '}',
        '',
      ].join('\n'),
      'utf8',
    )
    const v2 = anchors.verifyAndHeal(OWNER, linked.anchorId, { workspaceRoot, nowMs: 7_000 })
    assert.equal(v2.status, 'healed')
    assert.deepEqual(v2.previousRange, { startLine: 3, endLine: 6 })
    assert.deepEqual(v2.healedRange, { startLine: 6, endLine: 9 })
    assert.equal(v2.anchor.codeAnchor, 'aiu-spy@abc1234:src/rate-limiter.ts#enforceLimit:L6-L9')

    // Subsequent verification on healed anchor -> verified
    const v3 = anchors.verifyAndHeal(OWNER, linked.anchorId, { workspaceRoot, nowMs: 8_000 })
    assert.equal(v3.status, 'verified')

    // 3. Modify function body while keeping symbol -> drifted
    writeFileSync(
      targetFile,
      [
        '// Copyright header 1',
        'export function enforceLimit(count: number, cap: number): boolean {',
        '  return count < cap',
        '}',
      ].join('\n'),
      'utf8',
    )
    const v4 = anchors.verifyAndHeal(OWNER, linked.anchorId, { workspaceRoot, nowMs: 9_000 })
    assert.equal(v4.status, 'drifted')

    // 4. Remove symbol -> stale
    writeFileSync(targetFile, 'export const OTHER = 1\n', 'utf8')
    const v5 = anchors.verifyAndHeal(OWNER, linked.anchorId, { workspaceRoot, nowMs: 10_000 })
    assert.equal(v5.status, 'stale')
  })

  it('runs network-disabled worktree dream, respects pause toggle, auto-reverts on eval regression (Surpass 2), and generates regression sample on manual revert', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'lkb-dream-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'super.sqlite'))
    t.after(() => store.close())

    let now = 100_000
    const kb = new DualBrainKB({ baseDir: join(dir, 'brains'), store, nowMs: () => now })
    t.after(() => kb.close())
    await kb.init()

    await kb.writePage({
      brain: 'work',
      slug: 'projects/deploy',
      title: 'Deploy Runbook',
      compiledTruth: 'Original truth: run smoke tests before deploy.',
      trustTag: 'repo_declared',
      nowMs: now,
    })

    const dream = new DreamEngine({ store, dualBrain: kb, nowMs: () => now })

    // 1. Pause toggle skips dreaming
    store.knowledgeJournal.setMemoryPaused(OWNER, true, now, 'owner paused')
    const pausedRes = await dream.runDream({
      owner: OWNER,
      triggerKind: 'manual',
      consolidations: [{ slug: 'projects/deploy', compiledTruth: 'Should not commit' }],
    })
    assert.equal(pausedRes.skipped, true)
    assert.equal(pausedRes.reason, 'memory_paused')

    store.knowledgeJournal.setMemoryPaused(OWNER, false, ++now, 'resumed')

    // 2. Surpass 2: eval-gated dream auto-reverts when evalScoreAfter < evalScoreBefore
    const regressed = await dream.runDream({
      owner: OWNER,
      triggerKind: 'idle',
      consolidations: [
        {
          slug: 'projects/deploy',
          compiledTruth: 'Bad dream edit that degrades accuracy.',
          timelineEntry: 'Bad consolidation',
        },
      ],
      evalRunner: ({ phase }) => (phase === 'before' ? 0.92 : 0.71),
    })
    assert.equal(regressed.skipped, false)
    assert.equal(regressed.run?.status, 'auto_reverted')
    assert.equal(regressed.run?.evalScoreBefore, 0.92)
    assert.equal(regressed.run?.evalScoreAfter, 0.71)
    assert.equal(
      kb.readPage('work', 'projects/deploy', 'owner')?.compiledTruth,
      'Original truth: run smoke tests before deploy.',
    )

    // 3. Passing dream commits cleanly with allowExternalTools=false and isolated git env (zero global process.env mutation)
    now += 10_000
    const prevGlobalDisabled = process.env.MEC_NETWORK_DISABLED
    const prevGlobalNoProxy = process.env.NO_PROXY
    let observedIsolation: {
      allowExternalTools?: boolean
      networkAllowed?: boolean
      gitConfigGlobal?: string
      gitConfigNosystem?: string
      procDisabled?: string | undefined
      procNoProxy?: string | undefined
    } = {}
    let observedWorktreePath = ''
    const committed = await dream.runDream({
      owner: OWNER,
      triggerKind: 'nightly',
      consolidate: ({ worktreePath, allowExternalTools, isolation, writeWorktreePage }) => {
        observedWorktreePath = worktreePath
        observedIsolation = {
          allowExternalTools,
          networkAllowed: isolation.networkAllowed,
          gitConfigGlobal: isolation.gitEnv.GIT_CONFIG_GLOBAL,
          gitConfigNosystem: isolation.gitEnv.GIT_CONFIG_NOSYSTEM,
          procDisabled: process.env.MEC_NETWORK_DISABLED,
          procNoProxy: process.env.NO_PROXY,
        }
        writeWorktreePage({
          slug: 'projects/deploy',
          compiledTruth: 'Original truth: run smoke tests before deploy. Also verify canary latency.',
          timelineEntry: 'Nightly dream consolidated canary latency check',
        })
        writeWorktreePage({
          slug: 'projects/incident-notes',
          title: 'Incident Notes',
          compiledTruth: 'Always capture p99 metrics.',
          timelineEntry: 'Created from nightly dream',
        })
      },
      evalRunner: ({ phase }) => (phase === 'before' ? 0.90 : 0.95),
    })
    assert.equal(committed.skipped, false)
    assert.equal(committed.run?.status, 'committed')
    assert.equal(committed.run?.pagesUpdated, 2)
    assert.equal(committed.briefLine, '昨晚自动更新了 2 页，查看 diff / 一键撤销 (git revert)')
    assert.equal(committed.morningNote, '昨晚更新 2 页 · [看 diff] [逐项保留/一键撤销]')
    assert.equal(formatDreamBriefSummary(committed.run!), committed.briefLine)
    assert.equal(formatMorningNoteSummary(committed.run!), committed.morningNote)
    assert.equal(observedIsolation.allowExternalTools, false)
    assert.equal(observedIsolation.networkAllowed, false)
    assert.equal(observedIsolation.gitConfigGlobal, '/dev/null')
    assert.equal(observedIsolation.gitConfigNosystem, '1')
    assert.equal(observedIsolation.procDisabled, prevGlobalDisabled)
    assert.equal(observedIsolation.procNoProxy, prevGlobalNoProxy)
    // Worktree cleaned up after commit
    assert.equal(existsSync(observedWorktreePath), false)

    // Diff is inspectable
    const diff = dream.getDreamDiff(OWNER, committed.run!.dreamId)
    assert.equal(diff.pagesUpdated, 2)
    assert.ok(diff.diff.includes('canary latency'))

    // Indexed page carries trustTag === 'agent_dreamed'
    const dreamHits = await new MemoryRouter({ store, dualBrain: kb }).directory.search({ query: 'canary latency', caller: 'external' })
    assert.equal(dreamHits.hits[0]?.trustTag, 'agent_dreamed')

    // 4. Owner 1-click revert -> git revert + manual_reverted + regression eval sample written!
    now += 5_000
    const reverted = await dream.revertDreamRun(OWNER, committed.run!.dreamId, { reason: 'Do not alter deploy runbook' })
    assert.equal(reverted.run.status, 'manual_reverted')
    assert.ok(reverted.regressionSamplePath && existsSync(reverted.regressionSamplePath))
    assert.equal(reverted.run.regressionSamplePath, reverted.regressionSamplePath)
    const sampleJson = JSON.parse(readFileSync(reverted.regressionSamplePath, 'utf8')) as {
      dreamId: string
      revertedCommitSha: string
      expectedBehavior: string
    }
    assert.equal(sampleJson.dreamId, committed.run!.dreamId)
    assert.equal(sampleJson.revertedCommitSha, committed.run!.headSha)
    assert.equal(sampleJson.expectedBehavior, 'must_not_reintroduce_reverted_consolidation')
    assert.equal(
      kb.readPage('work', 'projects/deploy', 'owner')?.compiledTruth,
      'Original truth: run smoke tests before deploy.',
    )

    // 5. P0-3: Dream NEVER overwrites owner_verified compiled truth; diverts to learning_proposals(kind='dream_owner_locked')
    await kb.writePage({
      brain: 'work',
      slug: 'projects/owner-locked-deploy',
      title: 'Owner Locked Runbook',
      compiledTruth: 'Owner truth: strict manual freeze during release.',
      trustTag: 'owner_verified',
      nowMs: now,
    })
    now += 5_000
    await dream.runDream({
      owner: OWNER,
      triggerKind: 'idle',
      consolidations: [{
        slug: 'projects/owner-locked-deploy',
        compiledTruth: 'Dream wants to override freeze.',
        timelineEntry: 'Proposed override',
      }],
    })
    const lockedAfter = kb.readPage('work', 'projects/owner-locked-deploy', 'owner')
    assert.equal(lockedAfter?.trustTag, 'owner_verified')
    assert.equal(lockedAfter?.compiledTruth.split('<!-- proposals -->')[0]?.trim(), 'Owner truth: strict manual freeze during release.')
    const dbLock = (store as unknown as { db: DatabaseSync }).db
    const lockedProposal = dbLock
      .prepare("SELECT kind, scope_key, payload_json FROM learning_proposals WHERE owner = ? AND kind = 'dream_owner_locked' AND scope_key = ?")
      .get(OWNER, 'kb:projects/owner-locked-deploy') as { kind?: string, scope_key?: string, payload_json?: string } | undefined
    assert.equal(lockedProposal?.kind, 'dream_owner_locked')
    assert.ok(lockedProposal?.payload_json?.includes('projects/owner-locked-deploy'))
  })

  it('implements Surpass 3 session-to-commit pointers & brief(task), Loophole 5 downgrade across create_draft/Chief/Harness, and /api/desk dream brief without pendingLearnings popups', async t => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'lkb-l5-desk-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const clock = new VirtualClock('2026-12-06T08:00:00.000Z')
    const nowMs = clock.now().getTime()

    const store = new Store(join(dir, 'super.sqlite'))
    t.after(() => store.close())
    const kb = new DualBrainKB({ baseDir: join(dir, 'brains'), store, nowMs: () => nowMs })
    t.after(() => kb.close())
    await kb.init()

    // Seed an agent_dreamed page in work-brain and a private page in private-brain
    const dreamPage = await kb.writePage({
      brain: 'work',
      slug: 'projects/beta-eta',
      title: 'Beta Release ETA',
      compiledTruth: 'Beta rollout target is Friday 15:00 pending SRE signoff.',
      timelineEntry: 'Dreamed from sprint chat',
      trustTag: 'agent_dreamed',
      sensitivity: 'normal',
      sourceRef: 'dream:night_1',
      nowMs,
    })
    await kb.writePage({
      brain: 'private',
      slug: 'notes/private-eta',
      title: 'Private Note',
      compiledTruth: 'Private L4 context.',
      trustTag: 'owner_verified',
      sensitivity: 'l4',
      nowMs,
    })

    // Surpass 3: record cross-CLI session-to-commit pointers (one work, one private)
    kb.recordSessionCommit({
      owner: OWNER,
      sessionId: 'sess_codex_1',
      cliKind: 'codex',
      brain: 'work',
      commitSha: dreamPage.commitSha,
      summary: 'Updated Beta Release ETA',
      at: nowMs,
    })
    kb.recordSessionCommit({
      owner: OWNER,
      sessionId: 'sess_owner_priv',
      cliKind: 'internal',
      brain: 'private',
      summary: 'Private note',
      at: nowMs,
    })

    // brief(task) for external caller excludes private brain & private session commits
    const extBrief = await new MemoryRouter({ store, dualBrain: kb }).directory.brief('Beta rollout ETA', {
      owner: OWNER,
      caller: 'external',
      maxSensitivity: 'normal',
    })
    assert.deepEqual(extBrief.brainsQueried, ['work'])
    assert.ok(extBrief.citations.some(c => c.slug === 'projects/beta-eta' && c.trustTag === 'agent_dreamed'))
    assert.ok(extBrief.memoryTrustTags.includes('agent_dreamed'))
    assert.equal(extBrief.sessionCommits.some(c => c.brain === 'private'), false)
    assert.equal(extBrief.sessionCommits[0]?.cliKind, 'codex')

    // Make dmNormal auto-silent eligible and register outbound channel used by create_draft
    makeAutoSilentEligible(store, OWNER, dmNormal, nowMs)
    store.outbound.registerChannel({
      channelId: 'manual',
      packId: 'manual',
      kind: 'manual',
      displayName: 'Manual',
    })

    let sendCalls = 0
    const gate = new OutboundGate({
      store: store.outbound,
      breaker: store.breaker,
      clock,
      contextRevProvider: (o, k) => store.funnel.getContextRev(o, k),
      connector: {
        async write() { sendCalls += 1; return { state: 'confirmed', receipt: msgRef('sent_x') } },
        async reconcile() { return { state: 'unknown' } },
      },
    })

    // 1. Direct chief create_draft tool citing agent_dreamed -> Loophole 5 downgrades auto-silent -> default!
    const chiefTools = createChiefTools()
    const createDraftTool = chiefTools.find(x => x.name === 'create_draft')!
    const directDraft = createDraftTool.execute(
      {
        target: dmNormal,
        targetKind: 'dm',
        text: 'Beta 预计周五发布。',
        sourceRef: 'kb:work:projects/beta-eta',
        audience: [peerA],
        ownerHasSentToTarget: true,
        memoryTrustTags: ['agent_dreamed'],
      },
      {
        owner: OWNER,
        store,
        clock,
        origin: 'owner_local',
        outboundGate: gate,
        dualBrain: kb, memoryRouter: new MemoryRouter({store, dualBrain: kb}),
        streamSensitivity: () => 'normal',
      },
    ) as { sendMode: string, memoryTrustTags?: string[], requiresApproval: boolean }
    assert.equal(directDraft.sendMode, 'default')
    assert.equal(directDraft.requiresApproval, true)
    assert.deepEqual(directDraft.memoryTrustTags, ['agent_dreamed'])
    assert.equal(requiresHumanConfirmationFromMemory(['agent_dreamed']), true)

    // 2. ChiefAgent end-to-end: retrieves DualBrain citation (agent_dreamed) + calls list_obligations & create_draft
    let turnCount = 0
    const chiefModel: ChatModelPort = {
      model: 'Aiden/aiu-gpt-6-astra',
      async turn() {
        turnCount += 1
        if (turnCount === 1) {
          return {
            text: '',
            model: 'Aiden/aiu-gpt-6-astra',
            latencyMs: 2,
            usage: { inputTokens: 50, cachedInputTokens: 0, outputTokens: 20, totalTokens: 70 },
            toolCalls: [
              { callId: 'tc_ob', name: 'list_obligations', argumentsJson: '{}' },
              {
                callId: 'tc_draft',
                name: 'create_draft',
                argumentsJson: JSON.stringify({
                  target: dmNormal,
                  targetKind: 'dm',
                  text: '同步下 Beta 发布窗口，请确认。',
                  sourceRef: 'chief:kb',
                  audience: [peerA],
                  ownerHasSentToTarget: true,
                }),
              },
            ],
          }
        }
        return {
          text: '草稿已生成，等待你确认后才会发送。',
          model: 'Aiden/aiu-gpt-6-astra',
          latencyMs: 2,
          usage: { inputTokens: 50, cachedInputTokens: 0, outputTokens: 15, totalTokens: 65 },
          toolCalls: [],
        }
      },
    }

    const chief = new ChiefAgent(chiefModel, chiefTools, () => clock.now().getTime())
    const chiefRes = await chief.ask(
      { question: 'Beta rollout ETA 是什么时候，起草回复给对方' },
      {
        owner: OWNER,
        store,
        clock,
        origin: 'owner_local',
        outboundGate: gate,
        dualBrain: kb, memoryRouter: new MemoryRouter({store, dualBrain: kb}),
        streamSensitivity: () => 'normal',
      },
    )
    assert.equal(chiefRes.draftKeys.length, 1)
    const chiefIntent = gate.getIntent(OWNER, chiefRes.draftKeys[0]!)!
    assert.equal(chiefIntent.sendMode, 'default')
    assert.ok(chiefIntent.memoryTrustTags?.includes('agent_dreamed'))
    assert.equal(sendCalls, 0)

    // 3. HarnessToolset Loophole 5: query_kb -> create_draft propagates agent_dreamed and downgrades auto-silent -> default
    const harnessEngine = new HarnessEngine({ store: store.harness, bootEpoch: 'b_l5' })
    const toolset = createHarnessTools(harnessEngine, {
      dualBrain: kb, memoryRouter: new MemoryRouter({store, dualBrain: kb}),
      outboundGate: gate,
      funnelStore: store.funnel,
      streamSensitivity: () => 'normal',
    })
    const { run, rootSession } = harnessEngine.startRun({
      owner: OWNER,
      title: 'KB Draft Check',
      rootSession: {
        runtimeId: 'internal',
        model: 'Aiden/aiu-gpt-6-astra',
        cwd: dir,
        sandboxTier: 'seatbelt_ro',
        maxSensitivity: 'normal',
        sendMode: 'auto-silent',
      },
    })
    const hCtx = { runId: run.runId, owner: OWNER, sessionId: rootSession!.sessionId }
    await toolset.invoke('query_kb', { query: 'Beta rollout ETA' }, hCtx)
    const hDraft = await toolset.invoke('create_draft', {
      target: dmNormal,
      targetKind: 'dm',
      text: '确认 Beta 进度。',
      sourceRef: 'harness:kb',
      audience: [peerA],
      ownerHasSentToTarget: true,
      requestedSendMode: 'auto-silent',
    }, hCtx) as { sendMode: string, requiresApproval: boolean, memoryTrustTags: string[], intent: { memoryTrustTags?: string[] } }
    assert.equal(hDraft.sendMode, 'default')
    assert.equal(hDraft.requiresApproval, true)
    assert.ok(hDraft.memoryTrustTags.includes('agent_dreamed'))
    assert.ok(hDraft.intent.memoryTrustTags?.includes('agent_dreamed'))

    // 4. /api/desk morning brief emits dream item and NEVER pushes per-item pendingLearnings popups!
    const engineDbPath = join(dir, 'desk-engine.sqlite')
    const token = 'desk-dream-token'
    const engine = createEngine({
      connectors: {},
      capabilities: [],
      clock,
      dbPath: engineDbPath,
      apiPort: 0,
      personalAccess: { owner: OWNER, token, canView: () => true },
      personalWorker: {
        owner: OWNER,
        policy: {
          knowledgeEnabled: false,
          settings: () => ({ version: 'v1', privateEnabled: true }),
          canRead: () => false,
          readSource: async () => null,
        },
      },
    })
    const url = await engine.start()
    t.after(() => engine.stop())

    const seedStore = new Store(engineDbPath)
    try {
      // Seed pending learning -> MUST NOT appear in /api/desk brief!
      seedStore.ownerMemory.proposeLearning({
        owner: OWNER,
        section: 'fact',
        project: 'P1',
        key: 'popup_should_not_exist',
        proposedValue: 'No popups',
        reason: 'Agent inferred',
        sourceRef: 'agent:1',
        origin: 'agent_inferred',
        at: nowMs,
      })

      // Seed a committed dream run via DreamEngine
      const deskKb = new DualBrainKB({ baseDir: join(dir, 'desk-brains'), store: seedStore, nowMs: () => nowMs })
      try {
        const deskDream = new DreamEngine({ store: seedStore, dualBrain: deskKb, nowMs: () => nowMs })
        await deskDream.runDream({
          owner: OWNER,
          triggerKind: 'nightly',
          consolidations: [
            { slug: 'pages/a', title: 'Page A', compiledTruth: 'Truth A' },
            { slug: 'pages/b', title: 'Page B', compiledTruth: 'Truth B' },
            { slug: 'pages/c', title: 'Page C', compiledTruth: 'Truth C' },
          ],
        })
      } finally {
        deskKb.close()
      }
    } finally {
      seedStore.close()
    }

    const res = await request(`${url}/api/desk`, { headers: { 'X-MEC-Token': token } })
    assert.equal(res.status, 200)
    const desk = deskResponse.parse(await res.json())
    assert.equal(desk.brief.some(item => item.kind === 'learning'), false)
    const dreamItem = desk.brief.find(item => item.kind === 'dream')
    assert.ok(dreamItem)
    assert.equal(dreamItem.title, '昨晚自动更新了 3 页，查看 diff / 一键撤销 (git revert)')
  })
})
