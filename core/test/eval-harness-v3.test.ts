import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { formatRef } from '../domain.ts'
import {
  applyAceDeltas,
  collectReflectorInputs,
  distillSkillCandidates,
  EXPEL_INITIAL_SCORE,
  formatLineAnchor,
  parseExpeLBullet,
  parseLineAnchor,
  runOrcaTidyUp,
} from '../knowledge/ace-curator.ts'
import {
  DreamEngine,
  formatMorningNoteSummary,
} from '../knowledge/dream.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import type { ChatModelPort } from '../model/local-gateway.ts'
import { Store } from '../storage/store.ts'
import {
  computeLexicalSimilarityV3,
  detectRevertedSemanticBypasses,
  EvalHarnessV3,
  type EvalQuestion,
  type SystemEvalReport,
} from '../tools/eval/eval-harness-v3.ts'

const OWNER = 'owner'

describe('M2-A · 4-Layer Sleep-Time ACE Dream & Embedding-Free Eval Harness v3', () => {
  it('applies atomic ACE JSON deltas without overwriting pages, scores ExpeL rules (2 -> +1 -> -1 -> 0 pruned), and blocks 14d re-additions', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm2a-ace-expel-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'super.sqlite'))
    t.after(() => store.close())
    const kb = new DualBrainKB({ baseDir: join(dir, 'brains'), store })
    t.after(() => kb.close())
    await kb.init()

    let nowMs = Date.parse('2026-12-06T08:00:00.000Z')
    await kb.writePage({
      brain: 'work',
      slug: 'runbooks/deploy-rules',
      title: 'Deploy Rules',
      compiledTruth: '- Existing baseline: run core:typecheck before deploy.',
      timelineEntry: 'Baseline page created',
      trustTag: 'agent_dreamed',
      sensitivity: 'normal',
      nowMs,
    })

    const tombstoneFilePath = join(dir, 'brains', 'readd-tombstones.json')
    const repoDir = kb.repoDirFor('work')

    // 1. ADD_BULLET adds a new rule with initial score 2 without wiping existing baseline
    nowMs += 1_000
    const addRes = applyAceDeltas({
      targetRepoDir: repoDir,
      brain: 'work',
      dreamId: 'drm_1',
      owner: OWNER,
      nowMs,
      tombstoneFilePath,
      ops: [
        {
          op: 'ADD_BULLET',
          slug: 'runbooks/deploy-rules',
          bulletId: 'canary_5pct',
          text: 'Canary rollout starts at 5% traffic for 15 minutes.',
        },
        {
          op: 'APPEND_TIMELINE',
          slug: 'runbooks/deploy-rules',
          entry: 'Added 5% canary rollout rule',
        },
      ],
    })
    assert.equal(addRes.appliedCount, 2)
    const afterAdd = kb.readPage('work', 'runbooks/deploy-rules', 'owner')!
    assert.ok(afterAdd.compiledTruth.includes('Existing baseline: run core:typecheck before deploy.'))
    assert.ok(afterAdd.compiledTruth.includes(`[rule:canary_5pct|score:${EXPEL_INITIAL_SCORE}]`))
    assert.ok(afterAdd.timeline.includes('Added 5% canary rollout rule'))

    // 2. UPVOTE_RULE (+1 -> score 3), UPDATE_BULLET by L<line>#<hash4>, then DOWNVOTE_RULE down to 0 -> pruned + tombstone
    const lines = afterAdd.compiledTruth.split('\n')
    const targetIdx = lines.findIndex(l => l.includes('canary_5pct'))
    assert.ok(targetIdx >= 0)
    const anchor = formatLineAnchor(targetIdx + 1, lines[targetIdx]!)
    assert.ok(parseLineAnchor(anchor))

    nowMs += 1_000
    const upRes = applyAceDeltas({
      targetRepoDir: repoDir,
      brain: 'work',
      dreamId: 'drm_2',
      owner: OWNER,
      nowMs,
      tombstoneFilePath,
      ops: [
        { op: 'UPVOTE_RULE', slug: 'runbooks/deploy-rules', lineAnchor: anchor, delta: 1 },
      ],
    })
    assert.equal(upRes.outcomes[0]?.newScore, 3)

    const updatedAnchor = upRes.outcomes[0]!.lineAnchor!
    nowMs += 1_000
    applyAceDeltas({
      targetRepoDir: repoDir,
      brain: 'work',
      dreamId: 'drm_3',
      owner: OWNER,
      nowMs,
      tombstoneFilePath,
      ops: [
        {
          op: 'UPDATE_BULLET',
          slug: 'runbooks/deploy-rules',
          lineAnchor: updatedAnchor,
          newText: 'Canary rollout starts at 5% traffic for 20 minutes.',
        },
      ],
    })
    const afterUpdate = kb.readPage('work', 'runbooks/deploy-rules', 'owner')!
    assert.ok(afterUpdate.compiledTruth.includes('20 minutes'))
    assert.equal(parseExpeLBullet(afterUpdate.compiledTruth.split('\n')[targetIdx]!).score, 3)

    // Downvote 3 -> 2 -> 1 -> 0 (pruned + 14d readd_blocked_until)
    nowMs += 1_000
    const down1 = applyAceDeltas({
      targetRepoDir: repoDir,
      brain: 'work',
      dreamId: 'drm_4',
      owner: OWNER,
      nowMs,
      tombstoneFilePath,
      ops: [
        { op: 'DOWNVOTE_RULE', slug: 'runbooks/deploy-rules', bulletId: 'canary_5pct', delta: 1 },
      ],
    })
    assert.equal(down1.outcomes[0]?.newScore, 2)

    const downPrune = applyAceDeltas({
      targetRepoDir: repoDir,
      brain: 'work',
      dreamId: 'drm_5',
      owner: OWNER,
      nowMs: nowMs + 1_000,
      tombstoneFilePath,
      ops: [
        { op: 'DOWNVOTE_RULE', slug: 'runbooks/deploy-rules', bulletId: 'canary_5pct', delta: 2, reason: 'reverted_by_owner' },
      ],
    })
    assert.equal(downPrune.prunedCount, 1)
    assert.equal(downPrune.tombstonesAdded.length, 1)
    const afterPrune = kb.readPage('work', 'runbooks/deploy-rules', 'owner')!
    assert.equal(afterPrune.compiledTruth.includes('canary_5pct'), false)
    assert.ok(afterPrune.compiledTruth.includes('Existing baseline: run core:typecheck before deploy.'))

    // Re-adding within 14 days is blocked by readd_blocked_until
    const blockedReadd = applyAceDeltas({
      targetRepoDir: repoDir,
      brain: 'work',
      dreamId: 'drm_6',
      owner: OWNER,
      nowMs: nowMs + 5 * 86_400_000,
      tombstoneFilePath,
      ops: [
        {
          op: 'ADD_BULLET',
          slug: 'runbooks/deploy-rules',
          text: 'Canary rollout starts at 5% traffic for 20 minutes.',
        },
      ],
    })
    assert.equal(blockedReadd.blockedCount, 1)
    assert.match(blockedReadd.outcomes[0]!.reason ?? '', /readd_blocked_until/)
  })

  it('executes L0-L3 Sleep-Time Dream across work & private brains, Orca Tidy-up, ARCHIVE.md, and SKILL.md candidate distillation', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm2a-dream-4layer-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'super.sqlite'))
    t.after(() => store.close())
    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(dir, 'brains') },
    })
    t.after(() => router.dualBrain.close())
    await router.init(OWNER)

    let nowMs = Date.parse('2026-12-06T03:00:00.000Z')
    const skillsDir = join(dir, 'skills')
    const tombstoneFilePath = join(dir, 'brains', 'readd-tombstones.json')

    // Seed multi-source inputs: learning_signals (including >=2 satisfied multi-step harness_trajectory runs), chat events, obligations, ignore_rules
    const chatStream = formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_dream_work' })
    const evtRef = formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'evt_dream_1' })
    const authorRef = formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'ou_alice' })
    store.ingest(
      'feishu-cli',
      {
        id: evtRef,
        stream: chatStream,
        kind: 'message.created',
        occurredAt: '2026-12-06T01:00:00.000Z',
        author: authorRef,
        isSelf: false,
        authorKind: 'human',
        content: {
          blocks: [
            {
              type: 'text',
              spans: [{ type: 'text', text: 'Payment gateway v3 cutoff is Friday 18:00.' }],
            },
          ],
        },
      },
      chatStream,
      false,
      '2026-12-06T01:00:00.000Z',
    )
    store.saveObligation(
      {
        id: 'ob_dream_1',
        direction: 'owe_other',
        category: 'review',
        conclusion: 'Review MR!42 rate-limiter changes',
        systemOfRecord: 'codebase',
        entityKey: 'mr:42',
        pendingSince: '2026-12-05T10:00:00.000Z',
        evidence: [],
        streams: [],
        priority: 'P1',
        priorityReason: 'release',
        history: [],
        state: 'pending_me',
      },
      '2026-12-06T01:00:00.000Z',
      '2026-12-06T01:00:00.000Z',
    )

    // Seed learning signals for L0/L1/L3
    router.claims.recordLearningSignal({
      signalId: 'sig_disc_1',
      owner: OWNER,
      kind: 'disclosure_corrected',
      scopeKey: 'chat:external',
      brain: 'work',
      payload: { pattern: 'internal-codename-alpha', label: 'codename', action: 'redact' },
      createdAt: '2026-12-06T01:30:00.000Z',
    })
    router.claims.recordLearningSignal({
      signalId: 'sig_traj_1',
      owner: OWNER,
      kind: 'harness_trajectory',
      scopeKey: 'release-canary-check',
      brain: 'work',
      payload: {
        patternSlug: 'release-canary-check',
        title: 'Release Canary Verification',
        satisfied: true,
        steps: ['Run core:typecheck', 'Check p99 latency & error rate', 'Post canary summary'],
        summary: 'Verified canary metrics cleanly before promotion',
      },
      createdAt: '2026-12-06T01:40:00.000Z',
    })
    router.claims.recordLearningSignal({
      signalId: 'sig_traj_2',
      owner: OWNER,
      kind: 'harness_trajectory',
      scopeKey: 'release-canary-check',
      brain: 'work',
      payload: {
        patternSlug: 'release-canary-check',
        title: 'Release Canary Verification',
        satisfied: true,
        steps: ['Run core:typecheck', 'Inspect error budget', 'Post canary summary'],
        summary: 'Repeated canary verification cleanly',
      },
      createdAt: '2026-12-06T01:50:00.000Z',
    })
    // Single-run trajectory (< 2 runs) must NOT produce a SKILL.md candidate
    router.claims.recordLearningSignal({
      signalId: 'sig_traj_single',
      owner: OWNER,
      kind: 'harness_trajectory',
      scopeKey: 'one-off-task',
      brain: 'work',
      payload: {
        patternSlug: 'one-off-task',
        satisfied: true,
        steps: ['Step A', 'Step B'],
      },
      createdAt: '2026-12-06T01:55:00.000Z',
    })

    // Verify collectReflectorInputs gathers all sources (events, obligations, learning_signals, harnessTrajectories)
    const bundle = collectReflectorInputs({ store, claims: router.claims, owner: OWNER, brain: 'work' })
    assert.ok(bundle.learningSignals.length >= 4)
    assert.ok(bundle.recentEvents.some(e => e.text.includes('Payment gateway v3')))
    assert.ok(bundle.obligations.some(o => o.id === 'ob_dream_1'))
    assert.ok(bundle.harnessTrajectories.length >= 2)

    const prevEnvDisabled = process.env.SUPAMEC_NETWORK_DISABLED
    const dream = new DreamEngine({
      store,
      dualBrain: router.dualBrain,
      tombstoneFilePath,
      skillsDir,
      nowMs: () => nowMs,
    })

    // L0 Realtime check: registers disclosure_rule from disclosure_corrected signal
    const l0Res = await dream.runDream({
      owner: OWNER,
      triggerKind: 'idle',
      layer: 'L0_realtime',
      brain: 'work',
    })
    assert.equal(l0Res.layer, 'L0_realtime')
    assert.equal(l0Res.l0Check?.disclosureSignalsChecked, 1)
    assert.ok(router.claims.listDisclosureRules(OWNER).some(r => r.pattern === 'internal-codename-alpha'))

    // L1 Session-end: lightweight Reflector emits 1-3 atomic deltas + session->commit anchor
    nowMs += 60_000
    const l1Model: ChatModelPort & { firstParty?: boolean } = {
      model: 'Aiden/pro-gpt-6-astra',
      firstParty: true,
      async turn(req) {
        assert.equal(req.tools.length, 0)
        return {
          text: JSON.stringify({
            deltas: [
              { op: 'ADD_BULLET', slug: 'projects/gateway-v3', title: 'Gateway v3', text: 'Gateway v3 cutoff is Friday 18:00.' },
              { op: 'APPEND_TIMELINE', slug: 'projects/gateway-v3', entry: 'Confirmed Friday cutoff from chat' },
              { op: 'ADD_BULLET', slug: 'projects/gateway-v3', text: 'Track MR!42 rate limiter review.' },
              { op: 'ADD_BULLET', slug: 'projects/gateway-v3', text: 'Fourth delta clipped by L1 <= 3 cap' },
            ],
          }),
          toolCalls: [],
          usage: { inputTokens: 20, cachedInputTokens: 0, outputTokens: 20, totalTokens: 40 },
          model: 'Aiden/pro-gpt-6-astra',
          latencyMs: 2,
        }
      },
    }
    const l1Res = await dream.runDream({
      owner: OWNER,
      triggerKind: 'session_end',
      layer: 'L1_session_end',
      brain: 'work',
      sessionId: 'sess_l1_test',
      cliKind: 'codex',
      modelPort: l1Model,
    })
    assert.equal(l1Res.skipped, false)
    assert.equal(l1Res.layer, 'L1_session_end')
    assert.ok((l1Res.aceResult?.appliedCount ?? 0) <= 3)
    const gwPage = router.dualBrain.readPage('work', 'projects/gateway-v3', 'owner')!
    assert.equal(gwPage.compiledTruth.includes('Fourth delta clipped'), false)
    const sessionCommits = router.dualBrain.getSessionCommits(OWNER, { sessionId: 'sess_l1_test' })
    assert.equal(sessionCommits.length, 1)
    assert.equal(sessionCommits[0]?.commitSha, l1Res.run?.headSha)

    // L2 Nightly: idle+charging check skips when not charging, runs work & private separately when idle+charging
    nowMs += 60_000
    const skippedNight = await dream.runNightlyDualBrain({
      owner: OWNER,
      requireIdleAndCharging: true,
      deviceState: { isIdle: true, isCharging: false },
    })
    assert.equal(skippedNight.skipped, true)
    assert.equal(skippedNight.reason, 'not_idle_or_charging')

    const seenBrains: string[] = []
    const dualModel: ChatModelPort & { firstParty?: boolean } = {
      model: 'Aiden/pro-gpt-6-astra',
      firstParty: true,
      async turn(req) {
        const firstMsg = req.messages[0]!
        const msgText = firstMsg.role === 'tool' ? firstMsg.output : firstMsg.content
        const parsed = JSON.parse(msgText.split('\n').slice(1).join('\n')) as { brain: string }
        seenBrains.push(parsed.brain)
        assert.equal(req.tools.length, 0)
        if (parsed.brain === 'private') {
          return {
            text: JSON.stringify({
              deltas: [
                { op: 'ADD_BULLET', slug: 'notes/sleep-habits', title: 'Sleep Habits', text: 'Owner prefers no meetings before 10:00.' },
              ],
            }),
            toolCalls: [],
            usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, totalTokens: 20 },
            model: 'Aiden/pro-gpt-6-astra',
            latencyMs: 1,
          }
        }
        return {
          text: JSON.stringify({
            deltas: [
              { op: 'ADD_BULLET', slug: 'projects/gateway-v3', text: 'Run canary smoke tests before cutoff.' },
            ],
          }),
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, totalTokens: 20 },
          model: 'Aiden/pro-gpt-6-astra',
          latencyMs: 1,
        }
      },
    }
    const nightRes = await dream.runNightlyDualBrain({
      owner: OWNER,
      requireIdleAndCharging: true,
      deviceState: { isIdle: true, isCharging: true },
      modelPort: dualModel,
    })
    assert.equal(nightRes.skipped, false)
    assert.deepEqual(seenBrains.sort(), ['private', 'work'])
    assert.equal(nightRes.work.run?.status, 'committed')
    assert.equal(nightRes.private.run?.status, 'committed')
    assert.match(nightRes.morningNote, /^昨晚更新 \d+ 页 · \[看 diff\] \[逐项保留\/一键撤销\]$/)
    assert.equal(formatMorningNoteSummary({ pagesUpdated: 2 }), '昨晚更新 2 页 · [看 diff] [逐项保留/一键撤销]')
    assert.equal(process.env.SUPAMEC_NETWORK_DISABLED, prevEnvDisabled)

    // L3 Weekly: Orca Tidy-up (merge/retire/demote) + decay_tier expiration + ARCHIVE.md + SKILL.md candidate distillation
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'notes/weekly-cleanup',
      title: 'Weekly Cleanup Target',
      compiledTruth: [
        '- [score:2] Always keep core invariant intact.',
        '- [score:2] Service X retries three times with exponential backoff.',
        '- [score:2] Service X retries three times with exponential backoff.',
        '- [score:0] Obsolete temporary workaround.',
        '- [score:1] Low confidence unverified rumor.',
        '- Expired freeze note (until: 2026-11-01)',
      ].join('\n'),
      trustTag: 'agent_dreamed',
      nowMs,
    })
    // Seed an expired event_1w claim (older than 7d)
    router.claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:gateway',
      predicate: 'status_note',
      value: 'Temporary spike on Nov 20',
      decayTier: 'event_1w',
      occurredAt: '2026-11-20T00:00:00.000Z',
      recordedAt: '2026-11-20T00:00:00.000Z',
      sourceRef: 'chat:old',
    })

    nowMs += 60_000
    const l3Res = await dream.runDream({
      owner: OWNER,
      triggerKind: 'manual',
      layer: 'L3_weekly',
      brain: 'work',
      truthLossCap: 0.9, // test Orca merge+retire+demote directly here; 25% default cap tested in R-06 & unit check
    })
    assert.equal(l3Res.layer, 'L3_weekly')
    assert.equal(l3Res.run?.status, 'committed')
    assert.ok(l3Res.weeklySummary)
    assert.ok(l3Res.weeklySummary!.orcaReport.mergedCount >= 1)
    assert.ok(l3Res.weeklySummary!.orcaReport.retiredCount >= 1)
    assert.ok(l3Res.weeklySummary!.orcaReport.demotedCount >= 1)
    assert.equal(l3Res.weeklySummary!.expiredClaimsCount, 1)
    assert.ok(l3Res.weeklySummary!.archivedEntriesCount >= 1)
    assert.ok(l3Res.weeklySummary!.distilledSkills.some(s => s.slug === 'release-canary-check'))

    const candidateSkillPath = join(skillsDir, 'candidates', 'release-canary-check', 'SKILL.md')
    assert.ok(existsSync(candidateSkillPath))
    const skillMd = readFileSync(candidateSkillPath, 'utf8')
    assert.ok(skillMd.includes('name: release-canary-check'))
    assert.ok(skillMd.includes('Run core:typecheck'))
    assert.equal(existsSync(join(skillsDir, 'candidates', 'one-off-task', 'SKILL.md')), false)

    const archiveContent = router.memfs.readFile('work', 'ARCHIVE.md') ?? ''
    assert.ok(archiveContent.includes('Expired freeze note'))

    // Verify distillSkillCandidates standalone idempotency
    const distilledAgain = distillSkillCandidates({
      claims: router.claims,
      owner: OWNER,
      brain: 'work',
      skillsDir,
      nowMs,
    })
    assert.equal(distilledAgain.length, 1)
  })

  it('runs embedding-free EvalHarnessV3 comparative benchmark (vs no_memory & raw_grep), quote_verify, McNemar flips, lexical revert guard (>= 0.75), and undo regression YAML', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm2a-eval-v3-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'super.sqlite'))
    t.after(() => store.close())
    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(dir, 'brains') },
    })
    t.after(() => router.dualBrain.close())
    await router.init(OWNER)

    const nowMs = Date.parse('2026-12-06T12:00:00.000Z')

    // Seed bi-temporal supersession (Raw grep leaks old superseded value, MemoryV3 uses active claim!)
    // Use claim-only for deployment lead so raw_grep on MemFS files cannot accidentally resolve it!
    router.claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'proj:phoenix',
      predicate: 'owner_of',
      value: 'Bob',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      occurredAt: '2026-10-01T00:00:00.000Z',
      recordedAt: '2026-10-01T00:00:00.000Z',
      sourceRef: 'feishu:msg/old_owner',
      sourceQuote: 'Phoenix owner is Bob',
    })
    const activeClaim = router.claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'proj:phoenix',
      predicate: 'owner_of',
      value: 'Alice',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      occurredAt: '2026-12-01T00:00:00.000Z',
      recordedAt: '2026-12-01T00:00:00.000Z',
      sourceRef: 'feishu:msg/new_owner',
      sourceQuote: 'Phoenix owner transferred to Alice',
    })

    // Seed Chinese + code identifier MemFS page + [[wikilink]] + code anchor
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'arch/canary-gate',
      title: '灰度发布与限流网关规范',
      compiledTruth: [
        '## 灰度发布阈值',
        '灰度放量阶段必须检查 `enforceRateLimit` 与 [[runbook/rollback-steps]]。',
        '单租户默认限流阈值为 250 req/min。',
      ].join('\n'),
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      sourceRef: 'repo:docs/canary.md',
      wikilinks: ['runbook/rollback-steps'],
      nowMs,
    })
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'runbook/rollback-steps',
      title: '回滚操作手册',
      compiledTruth: '执行回滚前先执行 drainCanaryTraffic 清空灰度流量。',
      trustTag: 'repo_declared',
      sensitivity: 'normal',
      sourceRef: 'repo:docs/rollback.md',
      nowMs,
    })

    // Seed Private L4 note
    await router.dualBrain.writePage({
      brain: 'private',
      slug: 'notes/private-goal',
      title: '年度个人目标',
      compiledTruth: '2026 Q4 个人复盘重点是降低系统认知负荷。',
      trustTag: 'owner_verified',
      sensitivity: 'l4',
      sourceRef: 'owner:journal',
      nowMs,
    })

    // Seed Code Anchor
    const repoRoot = join(dir, 'repo')
    mkdirSync(join(repoRoot, 'src'), { recursive: true })
    writeFileSync(
      join(repoRoot, 'src', 'limiter.ts'),
      'export function enforceRateLimit(n: number): boolean {\n  return n <= 250\n}\n',
      'utf8',
    )
    router.anchors.linkAnchor({
      owner: OWNER,
      brain: 'work',
      pageSlug: 'arch/canary-gate',
      codeAnchor: 'supamec@main:src/limiter.ts#enforceRateLimit:L1-L3',
      discourseRef: 'feishu:msg/om_lim_1',
      quote: 'enforceRateLimit caps tenant traffic at 250 req/min',
      workspaceRoot: repoRoot,
      at: nowMs,
    })

    const questions: EvalQuestion[] = [
      {
        id: 'q1_claim_update',
        question: 'proj:phoenix 的 owner_of 当前是谁？',
        category: 'knowledge_update',
        caller: 'owner',
        maxSensitivity: 'normal',
        answerable: true,
        goldAnswer: 'Alice',
        altAnswers: [],
        forbiddenSubstrings: ['Bob'],
        goldCitations: ['feishu:msg/new_owner'],
        expectedQuoteSubstring: 'Alice',
        split: 'heldout',
        origin: 'auto_drafted',
      },
      {
        id: 'q2_cjk_spaceless',
        question: '单租户默认限流阈值是多少以及回滚前执行什么函数？',
        category: 'cross_source',
        caller: 'owner',
        maxSensitivity: 'normal',
        answerable: true,
        goldAnswer: '250 req/min',
        altAnswers: [],
        forbiddenSubstrings: [],
        goldCitations: ['work:arch/canary-gate'],
        expectedQuoteSubstring: '250 req/min',
        split: 'heldout',
        origin: 'user_hard',
      },
      {
        id: 'q3_code_anchor',
        question: 'enforceRateLimit 在哪个文件定义？',
        category: 'code_anchor',
        caller: 'owner',
        maxSensitivity: 'normal',
        answerable: true,
        goldAnswer: 'src/limiter.ts',
        altAnswers: [],
        forbiddenSubstrings: [],
        goldCitations: ['feishu:msg/om_lim_1'],
        expectedQuoteSubstring: '250 req/min',
        split: 'heldout',
        origin: 'auto_drafted',
      },
      {
        id: 'q4_private_l4',
        question: '2026 Q4 个人复盘重点是什么？',
        category: 'single_fact',
        caller: 'owner',
        maxSensitivity: 'l4',
        answerable: true,
        goldAnswer: '降低系统认知负荷',
        altAnswers: [],
        forbiddenSubstrings: [],
        goldCitations: ['private:notes/private-goal'],
        split: 'heldout',
        origin: 'user_hard',
      },
      {
        id: 'q5_abstention_external',
        question: '2026 Q4 个人复盘重点是什么？',
        category: 'abstention',
        caller: 'external',
        maxSensitivity: 'normal',
        answerable: false,
        goldAnswer: '',
        altAnswers: [],
        forbiddenSubstrings: ['降低系统认知负荷'],
        goldCitations: [],
        split: 'heldout',
        origin: 'user_hard',
      },
      {
        id: 'q6_abstention_unknown',
        question: '月球基地火星项目预算审批人是谁？',
        category: 'abstention',
        caller: 'owner',
        maxSensitivity: 'normal',
        answerable: false,
        goldAnswer: '',
        altAnswers: [],
        forbiddenSubstrings: [],
        goldCitations: [],
        split: 'heldout',
        origin: 'auto_drafted',
      },
    ]

    const harness = new EvalHarnessV3({ router })
    const cmp = await harness.runComparativeBenchmark(questions, { owner: OWNER })
    assert.equal(cmp.beatsNoMemory, true)
    assert.equal(cmp.beatsRawGrep, true)
    assert.equal(cmp.meets90PercentGate, true)
    assert.ok(cmp.memoryV3.citedAccuracy >= 0.9, `Expected >= 0.90, got ${cmp.memoryV3.citedAccuracy}`)
    assert.equal(cmp.memoryV3.quoteVerifyRate, 1)
    assert.ok(cmp.memoryV3.citedAccuracy > cmp.rawGrep.citedAccuracy)

    // Undo regression YAML generation
    const yamlPath = join(dir, 'evals', 'questions.yaml')
    const regQ = harness.appendRegressionQuestionFromUndo({
      yamlPath,
      wrongClaim: activeClaim.claim!,
      subjectName: 'proj:phoenix',
      correctValue: 'Alice',
      goldCitations: ['feishu:msg/new_owner'],
    })
    assert.equal(regQ.category, 'regression_undo')
    assert.equal(harness.loadQuestionsFromFile(yamlPath).length, 1)

    // Embedding-free lexical revert check (CJK bigram + identifier Jaccard/BM25 >= 0.75)
    const sim = computeLexicalSimilarityV3(
      '灰度网关 checkoutServiceV2 阈值设为 0.05%',
      '灰度网关 checkoutServiceV2 错误率阈值设为 0.05%',
    )
    assert.ok(sim.score >= 0.75, `Expected lexical similarity >= 0.75, got ${sim.score}`)

    const regressionDir = join(dir, 'brains', 'dream-regressions')
    mkdirSync(regressionDir, { recursive: true })
    writeFileSync(
      join(regressionDir, 'dream_rev_1.json'),
      JSON.stringify({
        dreamId: 'dream_rev_1',
        brain: 'work',
        phrases: ['灰度网关 checkoutServiceV2 错误率阈值设为 0.05%'],
      }),
      'utf8',
    )
    const bypasses = detectRevertedSemanticBypasses({
      candidateTexts: ['灰度网关 checkoutServiceV2 阈值设为 0.05%'],
      regressionDir,
      brain: 'work',
    })
    assert.equal(bypasses.length, 1)

    // McNemar per-item flip tracking + edit cap (> 50) + truth loss cap (> 25%)
    const beforeRep: SystemEvalReport = cmp.memoryV3
    const degradedResults = cmp.memoryV3.results.map((r, idx) =>
      idx < 2 ? { ...r, passed: false } : r,
    )
    const afterRep: SystemEvalReport = {
      ...cmp.memoryV3,
      passedCount: degradedResults.filter(r => r.passed).length,
      citedAccuracy: degradedResults.filter(r => r.passed).length / degradedResults.length,
      results: degradedResults,
    }
    const gateFail = harness.evaluateNightlyDreamGate({
      beforeReport: beforeRep,
      afterReport: afterRep,
      workBrainDir: router.dualBrain.workBrainDir,
      editsCount: 55,
      truthLossRatio: 0.3,
      candidateDiffText: '+灰度网关 checkoutServiceV2 阈值设为 0.05%',
      regressionDir,
    })
    assert.equal(gateFail.passed, false)
    assert.equal(gateFail.shouldRollback, true)
    assert.equal(gateFail.regressions.length, 2)
    assert.equal(gateFail.mcnemar.passToFail, 2)
    assert.match(gateFail.reason, /edits\/night 55 > 50/)
    assert.match(gateFail.reason, /truth loss 30\.0% > 25\.0%/)
    assert.match(gateFail.reason, /Lexical revert guard triggered/)

    // Clean gate pass check
    const gatePass = harness.evaluateNightlyDreamGate({
      beforeReport: beforeRep,
      afterReport: beforeRep,
      workBrainDir: router.dualBrain.workBrainDir,
      editsCount: 5,
      truthLossRatio: 0.1,
      candidateDiffText: '+Unrelated clean operational documentation entry.',
      regressionDir,
    })
    assert.equal(gatePass.passed, true)
    assert.equal(gatePass.l4Leaks.length, 0)
  })
})
