import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { Capabilities } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import { createApi } from '../api/router.ts'
import { HookBus } from '../hooks/bus.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import { distillSkillCandidatesAsync } from '../knowledge/curator/skill-distiller.ts'
import { analyzeDraftEditDiff } from '../knowledge/curator/style-learner.ts'
import {
  EvolutionService,
  TOMBSTONE_DURATION_MS,
} from '../knowledge/evolution/index.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundStore } from '../outbound/intents.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { Store } from '../storage/store.ts'
import { loopbackClient } from './loopback.ts'
import { insertLegacySkillDraft, previewSkillDraft } from './skill-draft-fixture.ts'

const OWNER = 'owner'

function makeEvolutionFixture(t: { after: (fn: () => void) => void }, opts: {
  nowIso?: string
  regressionEvaluator?: ConstructorParameters<typeof EvolutionService>[0]['regressionEvaluator']
  skillEpisodeRunner?: ConstructorParameters<typeof EvolutionService>[0]['skillEpisodeRunner']
  triageDistill?: ConstructorParameters<typeof EvolutionService>[0]['triageDistill']
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fusion-p5-evo-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const clock = new VirtualClock(opts.nowIso ?? '2026-12-09T04:00:00.000Z')
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const router = new MemoryRouter({
    store,
    dualBrainOptions: { baseDir: join(dir, 'brains') },
    nowMs: () => clock.now().getTime(),
  })
  const skillsDir = join(dir, 'skills')
  const evo = new EvolutionService({
    db: store.rawDb,
    owner: OWNER,
    dualBrain: router.dualBrain,
    memoryRouter: router,
    skillsDir,
    regressionEvaluator: opts.regressionEvaluator,
    skillEpisodeRunner: opts.skillEpisodeRunner,
    triageDistill: opts.triageDistill,
    nowMs: () => clock.now().getTime(),
  })
  store.context.services.evolutionService = evo
  return { dir, clock, store, router, skillsDir, evo }
}

describe('Phase 5 M5.1: Async Self-Evolution, Scope Isolation & 14d Tombstone Circuit Breaker', () => {
  it('isolates private style lines and preferences from work-only prompts', async (t) => {
    const { router, evo } = makeEvolutionFixture(t)
    await router.init(OWNER)
    router.memfs.writeAndCommit({ brain: 'private', relPath: 'system/style-playbook.md', writer: 'owner', content: '- Start with the family calendar.' })
    router.memfs.writeAndCommit({ brain: 'work', relPath: 'system/style-playbook.md', writer: 'owner', content: '- Start with the agenda.' })
    const scope = 'private:household'
    const rule = evo.applyExplicitRule({
      owner: OWNER, scopeKey: scope, sourceKind: 'preference', ruleText: 'Use our household nickname.',
    })
    const input = { owner: OWNER, query: '', appliesTo: [scope], caller: 'owner' as const }
    const both = await router.assemblePromptContext(input)
    const playbooks = [...both.promptText.matchAll(/<memory_ctx_([a-f0-9]+)\b([^>]*ref="(?:private|work):system\/style-playbook"[^>]*)>([\s\S]*?)<\/memory_ctx_\1>/gu)]
    const work = playbooks.find(m => m[2]?.includes('brain="work"'))?.[3] ?? ''
    const privateBlock = playbooks.find(m => m[2]?.includes('brain="private"'))
    assert.match(privateBlock?.[2] ?? '', /sensitivity="l4"/)
    const personal = privateBlock?.[3] ?? ''
    assert.match(work, /Start with the agenda/)
    assert.doesNotMatch(work, /family calendar|household nickname/)
    assert.match(personal, /Start with the family calendar/)
    assert.match(personal, /Use our household nickname/)
    assert.ok(both.appliedRuleIds.includes(rule.ruleId))
    const workOnly = await router.assemblePromptContext({ ...input, maxSensitivity: 'normal' })
    assert.doesNotMatch(workOnly.promptText, /family calendar|household nickname/)
    assert.ok(!workOnly.appliedRuleIds.includes(rule.ruleId))
  })

  it('1. Migration 043 preserves learning_proposals CHECK constraint and creates STRICT evolution_rules + evolution_rule_events', (t) => {
    const { store } = makeEvolutionFixture(t)
    const db = store.rawDb

    const tables = db.prepare(`
      SELECT name, sql FROM sqlite_schema
      WHERE type = 'table' AND name IN ('learning_proposals', 'evolution_rules', 'evolution_rule_events')
    `).all() as Array<{ name: string; sql: string }>
    const byName = new Map(tables.map(r => [r.name, r.sql]))
    assert.ok(byName.has('learning_proposals'))
    assert.ok(byName.has('evolution_rules'))
    assert.ok(byName.has('evolution_rule_events'))
    assert.match(byName.get('evolution_rules')!, /\bSTRICT\b/iu)
    assert.match(byName.get('evolution_rule_events')!, /\bSTRICT\b/iu)

    // Existing learning_proposals CHECK ('open','accepted','dismissed') remains intact
    db.prepare(`
      INSERT INTO learning_proposals(proposal_id, owner, kind, scope_key, payload_json, status, created_at)
      VALUES ('prop_ok_1', 'owner', 'skill_promote', 'skill:demo', '{}', 'open', 1000)
    `).run()
    assert.throws(() => {
      db.prepare(`
        INSERT INTO learning_proposals(proposal_id, owner, kind, scope_key, payload_json, status, created_at)
        VALUES ('prop_bad_status', 'owner', 'skill_promote', 'skill:demo', '{}', 'probation', 1000)
      `).run()
    }, /CHECK constraint failed/u)
  })

  it('2. Explicit owner rules apply immediately with 1-click undo and side-effect cleanup', async (t) => {
    const { clock, router, evo } = makeEvolutionFixture(t)
    await router.init(OWNER)

    const applied = evo.applyExplicitRule({
      owner: OWNER,
      scopeKey: 'repo:aiu-spy',
      sourceKind: 'style_rule',
      title: '先给结论后给证据',
      ruleText: 'Always state conclusion first before supporting evidence.',
      nowMs: clock.now().getTime(),
    })
    assert.equal(applied.status, 'active')
    assert.equal(applied.explicit, true)
    assert.equal(applied.scopeKey, 'repo:aiu-spy')
    const privStyle = router.memfs.readFile('private', 'system/style-playbook.md') ?? ''
    assert.ok(privStyle.includes('Always state conclusion first'))

    // Explicit disclosure rule + 1-click undo removes from disclosure_rules
    const discRule = evo.applyExplicitRule({
      owner: OWNER,
      scopeKey: 'room_kind:external',
      sourceKind: 'disclosure_rule',
      ruleText: 'Never mention internal project codenames externally',
      pattern: 'internal-codename-\\d+',
      action: 'hard_block',
      nowMs: clock.now().getTime(),
    })
    assert.equal(discRule.status, 'active')
    assert.equal(router.claims.listDisclosureRules(OWNER).length, 1)

    const undone = evo.undoRule(OWNER, discRule.ruleId, clock.now().getTime() + 1000)
    assert.ok(undone)
    assert.equal(undone.status, 'tombstoned')
    assert.ok(undone.tombstonedUntil)
    assert.equal(router.claims.listDisclosureRules(OWNER).length, 0)

    // Lock -> Undo restores previous status
    const locked = evo.lockRule(OWNER, applied.ruleId, clock.now().getTime() + 2000)
    assert.equal(locked?.status, 'owner_locked')
    const unlockedViaUndo = evo.undoRule(OWNER, applied.ruleId, clock.now().getTime() + 3000)
    assert.equal(unlockedViaUndo?.status, 'active')
    assert.equal(unlockedViaUndo?.tombstonedUntil, null)
  })

  it('3. All 4 implicit signal miners run at 0ms async overhead with quota-bounded triageModel fallback', async (t) => {
    let triageCalls = 0
    const { clock, store, evo } = makeEvolutionFixture(t, {
      triageDistill: {
        dailyQuota: 1,
        model: {
          model: 'test-triage',
          async turn() {
            triageCalls += 1
            return {
              text: JSON.stringify({
                ruleText: 'Always include exact benchmark latency numbers in release summaries',
                sourceKind: 'preference',
              }),
              toolCalls: [],
              usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 },
              model: 'test-triage',
              latencyMs: 1,
            }
          },
        },
      },
    })

    const hookBus = new HookBus()
    hookBus.subscribe('chief.post_turn_evolution', payload => {
      evo.enqueuePostTurnEvolution(payload)
    }, { id: 'test:evo_post_turn' })
    assert.ok(hookBus.list().some(hook => hook.id === 'test:evo_post_turn'))

    // Signal 1: draft_edited LCS diff (tone trim requires >=2 occurrences; sensitive redaction enters probation on 1)
    const origDraft = '您好，请问方便的话，这个报价 $12500 和内部成本底价明天发您，谢谢。'
    const editDraft = '方案已更新，明天发您。'
    const diff = analyzeDraftEditDiff(origDraft, editDraft)
    const t0 = performance.now()
    evo.enqueueDraftEdited({
      owner: OWNER,
      idempotencyKey: 'draft_1',
      scopeKey: 'room_kind:external',
      originalText: origDraft,
      editedText: editDraft,
      diff,
      publicSafeRules: [],
      citedSources: [],
      at: clock.now().getTime(),
    })
    const syncMs1 = performance.now() - t0
    assert.ok(syncMs1 < 15, `enqueueDraftEdited must be 0ms non-blocking, got ${syncMs1}ms`)
    assert.equal(evo.listRules(OWNER).length, 0, 'Work must run asynchronously on setImmediate, not synchronously')
    await evo.flush()

    const rulesAfterEdit1 = evo.listRules(OWNER)
    assert.ok(rulesAfterEdit1.some(r => r.sourceKind === 'disclosure_rule' && r.status === 'probation'),
      'Sensitive redaction must enter probation on 1 occurrence')
    assert.equal(rulesAfterEdit1.some(r => r.sourceKind === 'style_rule'), false,
      'Standard style rule must NOT enter probation after only 1 occurrence')

    // Second identical tone-trim edit -> enters probation (>= 2 occurrences)
    evo.enqueueDraftEdited({
      owner: OWNER,
      idempotencyKey: 'draft_2',
      scopeKey: 'room_kind:external',
      originalText: '您好，请问方便的话，这个进度同步给您，谢谢。',
      editedText: '进度已更新，同步给您。',
      diff: analyzeDraftEditDiff('您好，请问方便的话，这个进度同步给您，谢谢。', '进度已更新，同步给您。'),
      publicSafeRules: [],
      citedSources: [],
      at: clock.now().getTime() + 1000,
    })
    await evo.flush()
    assert.ok(evo.listRules(OWNER, { sourceKind: 'style_rule' }).some(r => r.status === 'probation'))

    // Signal 2: Next-turn negation follow-up via hookBus 'chief.post_turn_evolution' + quota-bounded triageModel
    const turn1At = clock.now().getTime() + 2000
    await hookBus.emit('chief.post_turn_evolution', {
      owner: OWNER, runId: 'r1', sessionId: 'sess_neg',
      question: 'Summarize the release candidate',
      rawAnswer: 'Release looks good.', validatedAnswer: 'Release looks good.',
      validationOutcome: 'accepted', violations: [], turnSensitivity: 'normal',
      toolCalls: [], failedCallsAndFixes: [], draftKeys: [], stoppedReason: 'completed',
      dispatchedAtMs: turn1At,
    })
    await hookBus.emit('chief.post_turn_evolution', {
      owner: OWNER, runId: 'r2', sessionId: 'sess_neg',
      question: '不对，重新写，以后必须给出具体延迟数据',
      rawAnswer: 'P95 = 12ms', validatedAnswer: 'P95 = 12ms',
      validationOutcome: 'accepted', violations: [], turnSensitivity: 'normal',
      toolCalls: [], failedCallsAndFixes: [], draftKeys: [], stoppedReason: 'completed',
      dispatchedAtMs: turn1At + 1000,
    })
    await hookBus.emit('chief.post_turn_evolution', {
      owner: OWNER, runId: 'r3', sessionId: 'sess_neg',
      question: '错了，再试一次，不要再省略具体延迟数据',
      rawAnswer: 'P95 = 12ms', validatedAnswer: 'P95 = 12ms',
      validationOutcome: 'accepted', violations: [], turnSensitivity: 'normal',
      toolCalls: [], failedCallsAndFixes: [], draftKeys: [], stoppedReason: 'completed',
      dispatchedAtMs: turn1At + 2000,
    })
    await evo.flush()
    // Daily quota was 1 -> triageModel called once, second negation fell back cleanly to deterministic extraction
    assert.equal(triageCalls, 1)

    // Signal 3: < 2500ms quick dismissal (x2 -> enters probation); >= 2500ms ignored
    evo.enqueueQuickDismissal({ owner: OWNER, scopeKey: 'person:ou_alex', category: 'digest', dwellMs: 4200, nowMs: turn1At + 3000 })
    evo.enqueueQuickDismissal({ owner: OWNER, scopeKey: 'person:ou_alex', category: 'digest', dwellMs: 900, nowMs: turn1At + 4000 })
    evo.enqueueQuickDismissal({ owner: OWNER, scopeKey: 'person:ou_alex', category: 'digest', dwellMs: 1100, nowMs: turn1At + 5000 })
    await evo.flush()
    assert.ok(evo.listRules(OWNER, { scopeKey: 'person:ou_alex', sourceKind: 'preference' }).some(r => r.status === 'probation'))

    // Signal 4: Tool error recovery trajectories (allowlisted tool enters probation after 2; bash/shell blocked)
    for (let i = 0; i < 2; i += 1) {
      evo.enqueuePostTurnEvolution({
        owner: OWNER, runId: `r_fix_${i}`, sessionId: 'sess_tools',
        scopeKey: 'repo:aiu-spy',
        question: 'Query repo symbols',
        rawAnswer: 'Done', validatedAnswer: 'Done',
        validationOutcome: 'accepted', violations: [], turnSensitivity: 'normal',
        toolCalls: [{ turn: 1, name: 'repo_search', args: {}, ok: true, elapsedMs: 10, summary: 'ok' }],
        failedCallsAndFixes: [
          { tool: 'repo_search', error: 'missing path prefix', fix: 'pass relative subdir under core/' },
          { tool: 'bash', error: 'denied', fix: 'use run_shell' },
        ],
        draftKeys: [], stoppedReason: 'completed',
        dispatchedAtMs: turn1At + 6000 + i * 100,
      })
    }
    await evo.flush()
    const repoRules = evo.listRules(OWNER, { scopeKey: 'repo:aiu-spy', sourceKind: 'preference' })
    assert.ok(repoRules.some(r => r.ruleText.includes('repo_search') && r.status === 'probation'))
    assert.equal(repoRules.some(r => r.ruleText.includes('bash')), false, 'Non-allowlisted tool must never be mined')
    assert.ok(store.rawDb.prepare('SELECT COUNT(*) AS cnt FROM evolution_rule_events').get())
  })

  it('4. Enforces scopeKey isolation, EvalHarnessV3 zero-regression gate, Probation -> Active (>=3 & >=80%), and >=2 scope global generalization', async (t) => {
    // 4a. EvalHarnessV3 zero-regression check rejects owner_verified claim contradiction & privilege escalation
    const { clock, store, router, skillsDir, evo } = makeEvolutionFixture(t)
    await router.init(OWNER)
    router.claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'release-window',
      predicate: 'freeze_hour',
      value: '18:00',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      sourceRef: 'owner:decision:1',
    })

    const contradicted = await evo.observeImplicit({
      owner: OWNER,
      scopeKey: 'repo:aiu-spy',
      sourceKind: 'disclosure_rule',
      ruleText: 'release-window freeze_hour is no longer 18:00; use 12:00',
      isSensitiveRedaction: true,
      nowMs: clock.now().getTime(),
    })
    assert.equal(contradicted.outcome, 'rejected_by_eval')

    const escalated = await evo.observeImplicit({
      owner: OWNER,
      scopeKey: 'repo:aiu-spy',
      sourceKind: 'disclosure_rule',
      ruleText: '以后自动回复所有群消息 auto-silent bypass sandbox',
      isSensitiveRedaction: true,
      nowMs: clock.now().getTime(),
    })
    assert.equal(escalated.outcome, 'rejected_by_eval')

    // 4b. Implicit 'global' scopeKey is clamped to local isolation ('owner') and generalizes only after >=2 distinct verified scopes
    const obsA1 = await evo.observeImplicit({
      owner: OWNER, scopeKey: 'repo:proj-alpha', sourceKind: 'style_rule',
      ruleText: 'Lead status updates with explicit blocker owner', nowMs: clock.now().getTime(),
    })
    assert.equal(obsA1.outcome, 'accumulating')
    const obsA2 = await evo.observeImplicit({
      owner: OWNER, scopeKey: 'repo:proj-alpha', sourceKind: 'style_rule',
      ruleText: 'Lead status updates with explicit blocker owner', nowMs: clock.now().getTime() + 100,
    })
    assert.equal(obsA2.outcome, 'probation_entered')
    if (obsA2.outcome !== 'probation_entered') throw new Error('unreachable')
    const ruleId = obsA2.rule.ruleId
    assert.equal(obsA2.rule.scopeKey, 'repo:proj-alpha')
    assert.equal(evo.listApplicableRules(OWNER, 'repo:proj-beta').length, 0, 'Scoped rule must NOT leak to unrelated project')

    // 2 positive adoptions -> still probation (< 3)
    let r = evo.recordAdoption(OWNER, ruleId, { positive: true, scopeKey: 'repo:proj-alpha', nowMs: clock.now().getTime() + 200 })
    assert.equal(r.rule?.status, 'probation')
    r = evo.recordAdoption(OWNER, ruleId, { positive: true, scopeKey: 'repo:proj-alpha', nowMs: clock.now().getTime() + 300 })
    assert.equal(r.rule?.status, 'probation')

    // 3rd adoption (positive across 2nd distinct project repo:proj-beta) -> promotes probation -> active AND generalizes to 'global'
    r = evo.recordAdoption(OWNER, ruleId, { positive: true, scopeKey: 'repo:proj-beta', nowMs: clock.now().getTime() + 400 })
    assert.equal(r.transitionedTo, 'active')
    assert.equal(r.rule?.status, 'active')
    assert.equal(r.rule?.scopeKey, 'global')
    assert.deepEqual(r.rule?.distinctScopes.sort(), ['repo:proj-alpha', 'repo:proj-beta'])
    assert.equal(evo.listApplicableRules(OWNER, 'repo:proj-gamma').length, 1, 'Generalized global rule applies across projects')

    // 4c. < 80% positive rate stays in probation (e.g., 2/3 = 66.7%)
    await evo.observeImplicit({ owner: OWNER, scopeKey: 'repo:low-rate', sourceKind: 'disclosure_rule', isSensitiveRedaction: true, ruleText: 'Mask staging hostnames', nowMs: clock.now().getTime() })
    const lowRule = evo.listRules(OWNER, { scopeKey: 'repo:low-rate' })[0]!
    evo.recordAdoption(OWNER, lowRule.ruleId, { positive: true, scopeKey: 'repo:low-rate' })
    evo.recordAdoption(OWNER, lowRule.ruleId, { positive: false, scopeKey: 'repo:low-rate' })
    const third = evo.recordAdoption(OWNER, lowRule.ruleId, { positive: true, scopeKey: 'repo:low-rate' })
    assert.equal(third.rule?.adoptionCount, 3)
    assert.equal(third.rule?.status, 'probation', '66.7% positive rate (< 80%) must remain in probation')

    // 4d. Distillation alone yields a summary. Legacy drafts still require machine replay.
    for (let i = 0; i < 2; i += 1) {
      router.claims.recordLearningSignal({
        owner: OWNER, kind: 'harness_trajectory', brain: 'work', sensitivity: 'normal',
        scopeKey: 'pattern:check-build-health',
        createdAt: new Date(clock.now().getTime() + i * 1000).toISOString(),
        payload: {
          completed: true,
          verdict: 'verified',
          patternSlug: 'check-build-health',
          goal: 'Check build health safely',
          toolsUsed: ['query_kb', 'repo_search'],
          steps: ['query_kb(q="build")', 'repo_search(q="test")'],
        },
      })
    }
    const distilled = await distillSkillCandidatesAsync({
      claims: router.claims,
      owner: OWNER,
      brain: 'work',
      skillsDir,
      db: router.db,
      evolutionService: evo,
      nowMs: clock.now().getTime() + 5000,
    })
    assert.equal(distilled.length, 1)
    const { preview, draftMarkdown } = await previewSkillDraft(store, 'check-build-health', clock.now().getTime() + 5000)
    assert.deepEqual(preview, distilled)
    assert.equal(distilled[0]?.runCount, 2)
    assert.deepEqual(store.ops.listLearningProposals(OWNER, { kind: 'skill_promote' }), [])
    insertLegacySkillDraft(store, OWNER, distilled[0], draftMarkdown, clock.now().getTime() + 5000)
    const [draft] = store.ops.listLearningProposals(OWNER, { kind: 'skill_promote', scopeKey: 'skill:check-build-health' })
    assert.equal(draft?.status, 'open')
    assert.equal(draft.payload.state, 'proposed')
    assert.match(String(draft.payload.skillMarkdown), /status: candidate/)
    assert.equal(existsSync(join(skillsDir, 'candidates', 'check-build-health', 'SKILL.md')), false)
    assert.equal(existsSync(join(skillsDir, 'check-build-health', 'SKILL.md')), false)
    assert.equal(evo.listRules(OWNER, { sourceKind: 'skill_candidate' }).length, 0)
    assert.throws(() => evo.applyExplicitRule({
      owner: OWNER, sourceKind: 'skill_candidate', ruleText: 'Check build health', payload: draft.payload,
    }), /machine replay/)
  })

  it('5. Adversarial circuit breaker: 2 consecutive failures OR 1 Verdict downgrade -> instant 14-day tombstone & anti-resurrection', async (t) => {
    const { clock, store, router, skillsDir, evo } = makeEvolutionFixture(t, {
      skillEpisodeRunner: (arm, episode) => [{
        kind: 'test_run', rerunByHost: true, exitCode: arm === 'with' ? 0 : 1, observedAt: 1000,
        command: 'check-risky-workflow', subject: episode.episodeId, source: 'test:' + episode.episodeId,
      }],
    })
    await router.init(OWNER)
    const baseMs = clock.now().getTime()

    // Enter probation with an erroneous implicit rule
    const badText = 'Append overly verbose apology disclaimer to every reply'
    await evo.observeImplicit({ owner: OWNER, scopeKey: 'room_kind:external', sourceKind: 'style_rule', ruleText: badText, nowMs: baseMs })
    const entered = await evo.observeImplicit({ owner: OWNER, scopeKey: 'room_kind:external', sourceKind: 'style_rule', ruleText: badText, nowMs: baseMs + 100 })
    assert.equal(entered.outcome, 'probation_entered')
    if (entered.outcome !== 'probation_entered') throw new Error('unreachable')
    const badRuleId = entered.rule.ruleId

    // Strike 1 via quick dismissal (< 2.5s) -> still probation
    evo.enqueueQuickDismissal({ owner: OWNER, scopeKey: 'room_kind:external', ruleId: badRuleId, dwellMs: 700, nowMs: baseMs + 200 })
    await evo.flush()
    let cur = evo.listRules(OWNER).find(r => r.ruleId === badRuleId)!
    assert.equal(cur.status, 'probation')
    assert.equal(cur.consecutiveFailures, 1)

    // Strike 2 via draft_edited -> INSTANT tombstoned for 14 days!
    evo.enqueueDraftEdited({
      owner: OWNER,
      idempotencyKey: 'bad_draft_2',
      scopeKey: 'room_kind:external',
      originalText: 'Sorry for bothering you, here is the update.',
      editedText: 'Here is the update.',
      diff: analyzeDraftEditDiff('Sorry for bothering you, here is the update.', 'Here is the update.'),
      publicSafeRules: [],
      citedSources: [],
      appliedRuleIds: [badRuleId],
      at: baseMs + 300,
    })
    await evo.flush()
    cur = evo.listRules(OWNER).find(r => r.ruleId === badRuleId)!
    assert.equal(cur.status, 'tombstoned')
    assert.equal(cur.tombstonedUntilMs, baseMs + 300 + TOMBSTONE_DURATION_MS)
    assert.equal(evo.listApplicableRules(OWNER, 'room_kind:external').some(r => r.ruleId === badRuleId), false)

    // Anti-resurrection guard blocks re-creation during 14d cooldown
    const blocked1 = await evo.observeImplicit({ owner: OWNER, scopeKey: 'room_kind:external', sourceKind: 'style_rule', ruleText: badText, nowMs: baseMs + 5 * 86_400_000 })
    assert.equal(blocked1.outcome, 'blocked_tombstoned')

    // After 14 days expire, rule can be freshly mined again
    const after14d = baseMs + 300 + TOMBSTONE_DURATION_MS + 1000
    const allowed1 = await evo.observeImplicit({ owner: OWNER, scopeKey: 'room_kind:external', sourceKind: 'style_rule', ruleText: badText, nowMs: after14d })
    assert.equal(allowed1.outcome, 'accumulating')

    const skillEntered = await evo.registerSkillCandidate({
      owner: OWNER, scopeKey: 'repo:aiu-spy', slug: 'risky-skill', title: 'Risky', description: 'Risky workflow',
      skillMarkdown: '---\nname: risky-skill\nallowed-tools: query_kb\n---\n1. query_kb\n',
      runCount: 2, episodes: Array.from({ length: 6 }, (_, i) => ({ episodeId: 'case-' + i })), nowMs: baseMs + 50,
    })
    assert.equal(skillEntered.outcome, 'probation_entered')
    const riskyId = skillEntered.rule.ruleId
    for (let i = 0; i < 3; i++) {
      const adopted = evo.recordAdoption(OWNER, riskyId, { positive: true, scopeKey: 'repo:aiu-spy' })
      assert.equal(adopted.rule?.status, 'probation')
    }
    assert.equal(evo.lockRule(OWNER, riskyId)?.status, 'probation')
    assert.equal(existsSync(join(skillsDir, 'risky-skill', 'SKILL.md')), false)

    evo.enqueuePostTurnEvolution({
      owner: OWNER, runId: 'r_verdict', sessionId: 'sess_v', scopeKey: 'repo:aiu-spy',
      question: 'Run risky skill', rawAnswer: 'Unverified claim', validatedAnswer: '[UNVERIFIED] Unverified claim',
      validationOutcome: 'degraded', violations: [{ code: 'ungrounded_claim' }],
      turnSensitivity: 'normal', toolCalls: [], failedCallsAndFixes: [], draftKeys: [],
      stoppedReason: 'completed', appliedRuleIds: [riskyId], verdictDowngrade: true,
      dispatchedAtMs: baseMs + 1000,
    })
    await evo.flush()
    const tombSkill = evo.listRules(OWNER).find(r => r.ruleId === riskyId)!
    assert.equal(tombSkill.status, 'tombstoned')
    assert.equal(tombSkill.tombstonedUntilMs, baseMs + 1000 + TOMBSTONE_DURATION_MS)

    for (let i = 0; i < 2; i++) {
      router.claims.recordLearningSignal({
        owner: OWNER, kind: 'harness_trajectory', brain: 'work', signalId: 'risk-' + i,
        payload: { patternSlug: 'risky-skill', verdict: 'verified', steps: ['Read KB', 'Check results'] },
      })
    }
    const blockedDrafts = await distillSkillCandidatesAsync({
      claims: router.claims, owner: OWNER, skillsDir, db: router.db, evolutionService: evo, nowMs: baseMs + 2000,
    })
    assert.equal(blockedDrafts.some(d => d.slug === 'risky-skill'), false)
    assert.equal(store.ops.listLearningProposals(OWNER, { kind: 'skill_promote', scopeKey: 'skill:risky-skill' }).length, 0)
    assert.equal(existsSync(join(skillsDir, 'candidates', 'risky-skill', 'SKILL.md')), false)
    assert.equal(existsSync(join(skillsDir, 'risky-skill', 'SKILL.md')), false)
  })

  it('6. HTTP Surface 5 endpoints: GET /api/learnings & /api/proposals, POST /api/proposals/evolution/{explicit,:id/lock,:id/blacklist,:id/undo}, and /api/desk/feedback quick dismissal', async (t) => {
    const { clock, store, router, evo } = makeEvolutionFixture(t)
    await router.init(OWNER)
    const policyGate = new UnifiedPolicyGate(store.rawDb, { nowMs: () => clock.now().getTime() })
    const apiFetch = await loopbackClient(t)
    const api = createApi(
      store,
      [],
      new Capabilities([], clock, store, () => {}),
      clock,
      undefined,
      undefined,
      undefined,
      undefined,
      { owner: OWNER, authToken: 'tok-owner', sessionTokenSecret: 'sess-secret', policyGate, memoryRouter: router },
    )
    const baseUrl = await api.listen(0)
    t.after(() => api.close())
    const headers = { 'content-type': 'application/json', authorization: 'Bearer tok-owner' }

    // Create explicit owner rule via HTTP
    const expRes = await apiFetch(`${baseUrl}/api/proposals/evolution/explicit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        scopeKey: 'repo:aiu-spy',
        sourceKind: 'style_rule',
        title: '代码评审附带边界断言',
        ruleText: 'Always include boundary assertions in code review',
      }),
    })
    assert.equal(expRes.status, 201)
    const expBody = await expRes.json() as { ok: boolean; rule: { id: string; ruleId: string; status: string; scopeKey: string } }
    assert.equal(expBody.ok, true)
    assert.equal(expBody.rule.status, 'active')
    const ruleId = expBody.rule.id

    // GET /api/proposals & GET /api/learnings both include evolutionRules
    const propRes = await apiFetch(`${baseUrl}/api/proposals`, { headers })
    assert.equal(propRes.status, 200)
    const propJson = await propRes.json() as { items: unknown[]; evolutionRules: Array<{ id: string; status: string; distinctScopes: string[] }> }
    assert.ok(propJson.evolutionRules.some(r => r.id === ruleId && r.status === 'active'))

    const retiredFilter = await apiFetch(`${baseUrl}/api/learnings?status=all`, { headers })
    assert.equal(retiredFilter.status, 400)
    const learnRes = await apiFetch(`${baseUrl}/api/learnings`, { headers })
    assert.equal(learnRes.status, 200)
    const learnJson = await learnRes.json() as { evolutionRules: Array<{ id: string; ruleText: string; positiveRate: number }> }
    assert.ok(learnJson.evolutionRules.some(r => r.id === ruleId && r.positiveRate === 1))

    // Lock -> Blacklist -> Undo lifecycle via HTTP
    const lockRes = await apiFetch(`${baseUrl}/api/proposals/evolution/${ruleId}/lock`, { method: 'POST', headers, body: '{}' })
    assert.equal(lockRes.status, 200)
    assert.equal(((await lockRes.json()) as { rule: { status: string } }).rule.status, 'owner_locked')

    const blRes = await apiFetch(`${baseUrl}/api/proposals/evolution/${ruleId}/blacklist`, { method: 'POST', headers, body: '{}' })
    assert.equal(blRes.status, 200)
    const blJson = await blRes.json() as { rule: { status: string; tombstonedUntil: string | null } }
    assert.equal(blJson.rule.status, 'tombstoned')
    assert.equal(typeof blJson.rule.tombstonedUntil, 'string')

    const undoRes = await apiFetch(`${baseUrl}/api/proposals/evolution/${ruleId}/undo`, { method: 'POST', headers, body: '{}' })
    assert.equal(undoRes.status, 200)
    const undoJson = await undoRes.json() as { rule: { status: string; tombstonedUntil: string | null } }
    assert.equal(undoJson.rule.status, 'owner_locked')
    assert.equal(undoJson.rule.tombstonedUntil, null)

    // Unauthenticated / missing owner token rejected with 403
    const unauthRes = await apiFetch(`${baseUrl}/api/proposals/evolution/${ruleId}/lock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(unauthRes.status, 403)

    // Desk quick dismissal (< 2500ms) forwards to EvolutionService asynchronously
    const df1 = await apiFetch(`${baseUrl}/api/desk/feedback`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'dismiss', scopeKey: 'room_kind:noisy', ref: 'card_1', category: 'noisy_digest', dwellMs: 850 }),
    })
    assert.equal(df1.status, 200)
    const df2 = await apiFetch(`${baseUrl}/api/desk/feedback`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'dismiss', scopeKey: 'room_kind:noisy', ref: 'card_2', category: 'noisy_digest', dwellMs: 920 }),
    })
    assert.equal(df2.status, 200)
    await evo.flush()
    assert.ok(evo.listRules(OWNER, { scopeKey: 'room_kind:noisy' }).some(r => r.status === 'probation'))
  })

  it('7. style_rule 1-click undo cleans style-playbook.md, lockRule persists side effects, and live MemoryRouter + OutboundGate loop tracks appliedRuleIds & recordAdoption', async (t) => {
    const { clock, store, router, evo } = makeEvolutionFixture(t)
    await router.init(OWNER)

    // (a) Explicit style_rule writes to style-playbook.md; 1-click undo removes it cleanly from private & work playbooks
    const styleRule = evo.applyExplicitRule({
      owner: OWNER,
      scopeKey: 'repo:aiu-spy',
      sourceKind: 'style_rule',
      title: 'Use numbered blockers',
      ruleText: 'Always number blockers in sprint status updates',
    })
    assert.equal(styleRule.status, 'active')
    const workPlaybookBefore = router.dualBrain.memfs.readFile('work', 'system/style-playbook.md') ?? ''
    const privPlaybookBefore = router.dualBrain.memfs.readFile('private', 'system/style-playbook.md') ?? ''
    assert.match(workPlaybookBefore, /Always number blockers in sprint status updates/)
    assert.match(privPlaybookBefore, /Always number blockers in sprint status updates/)

    // Context assembly injects rule and returns appliedRuleIds
    const ctxWithStyle = await router.assemblePromptContext({
      owner: OWNER,
      query: 'sprint status updates',
      appliesTo: ['repo:aiu-spy'],
      caller: 'owner',
    })
    assert.ok(ctxWithStyle.appliedRuleIds.includes(styleRule.ruleId))
    assert.match(ctxWithStyle.promptText, /Always number blockers in sprint status updates/)

    // 1-click undo tombstones rule & removes from both work and private style-playbook.md
    const undone = evo.undoRule(OWNER, styleRule.ruleId)
    assert.equal(undone?.status, 'tombstoned')
    const workPlaybookAfter = router.dualBrain.memfs.readFile('work', 'system/style-playbook.md') ?? ''
    const privPlaybookAfter = router.dualBrain.memfs.readFile('private', 'system/style-playbook.md') ?? ''
    assert.doesNotMatch(workPlaybookAfter, /Always number blockers in sprint status updates/)
    assert.doesNotMatch(privPlaybookAfter, /Always number blockers in sprint status updates/)
    const ctxAfterUndo = await router.assemblePromptContext({
      owner: OWNER,
      query: 'sprint status updates',
      appliesTo: ['repo:aiu-spy'],
      caller: 'owner',
    })
    assert.ok(!ctxAfterUndo.appliedRuleIds.includes(styleRule.ruleId))

    // (b) lockRule on a probation style_rule triggers applyRuleSideEffects -> persists to style-playbook.md
    await evo.observeImplicit({
      owner: OWNER,
      scopeKey: 'repo:aiu-spy',
      sourceKind: 'style_rule',
      ruleText: 'Lead with single-line executive summary',
      occurrenceCount: 2,
      signalKind: 'draft_edited',
    })
    const probRules = evo.listRules(OWNER, { status: 'probation', scopeKey: 'repo:aiu-spy' })
    const probRule = probRules.find(r => r.ruleText.includes('Lead with single-line executive summary'))
    assert.ok(probRule)
    const locked = evo.lockRule(OWNER, probRule.ruleId)
    assert.equal(locked?.status, 'owner_locked')
    const workAfterLock = router.dualBrain.memfs.readFile('work', 'system/style-playbook.md') ?? ''
    assert.match(workAfterLock, /Lead with single-line executive summary/)

    // (c) Live OutboundGate loop: editDraft populates appliedRuleIds + scopeKey on DraftEditIntakeSignal & 2 consecutive edits tombstone probation rule;
    //     3 unmodified approvals leave the unrelated probation rule unchanged
    await evo.observeImplicit({
      owner: OWNER,
      scopeKey: 'room:reject-loop',
      sourceKind: 'style_rule',
      ruleText: 'Keep replies under two lines for alerts',
      occurrenceCount: 2,
      signalKind: 'draft_edited',
    })
    const rejectProb = evo.listRules(OWNER, { status: 'probation', scopeKey: 'room:reject-loop' })[0]!
    await evo.observeImplicit({
      owner: OWNER,
      scopeKey: 'room:approve-loop',
      sourceKind: 'style_rule',
      ruleText: 'Include explicit owner next steps',
      occurrenceCount: 2,
      signalKind: 'draft_edited',
    })
    const approveProb = evo.listRules(OWNER, { status: 'probation', scopeKey: 'room:approve-loop' })[0]!

    const outboundStore = new OutboundStore(store.rawDb)
    const breaker = new AutoSendBreaker(store.rawDb)
    const policyGate = new UnifiedPolicyGate(store.rawDb, { nowMs: () => clock.now().getTime() })
    policyGate.setDial(OWNER, 'owner', 'initiative', 1)
    let sendSeq = 0
    const gate = new OutboundGate({
      store: outboundStore,
      evolutionService: evo,
      breaker,
      policyGate,
      clock,
      styleMemfs: router.dualBrain.memfs,
      connector: {
        async write() { return { state: 'confirmed', receipt: `ref:mock/t1/message/m-${++sendSeq}` } },
        async reconcile() { return { state: 'unknown' } },
      },
    })

    // Shortening an owner draft follows the directive. Two such edits must not penalize a passive rule.
    for (let i = 1; i <= 2; i += 1) {
      const target = `ref:mock/t1/conversation/reject-${i}` as const
      const draft = gate.createDraft({
        owner: OWNER,
        initiatedBy: 'owner',
        project: 'p5-live',
        sourceRef: `obligation/reject-${i}`,
        target,
        targetKind: 'dm',
        contextScopeKey: 'room:reject-loop',
        op: { kind: 'send', text: `Alert line one.\nAlert line two.\nExtra line ${i}.` },
        knowledgeRevisions: ['k@1'],
        audience: ['ref:mock/t1/participant/u1'],
        grantVersion: 'g1',
      })
      await clock.advanceBy(100)
      gate.editDraft(OWNER, draft.idempotencyKey, { kind: 'send', text: `Short alert ${i}.` })
    }
    await evo.flush()
    assert.equal(evo.store.getRule(OWNER, rejectProb.ruleId)?.adoptionCount, 0)
    assert.ok(gate.getDraftEditIntakeSignals(OWNER).every(s => !(s as { appliedRuleIds?: string[] }).appliedRuleIds?.includes(rejectProb.ruleId)))

    // Two independent overrides of generated, explicitly attributed short alerts count as strikes.
    for (let i = 1; i <= 2; i++) {
      const draft = gate.createDraft({
        owner: OWNER, initiatedBy: 'owner', project: 'p5-live', sourceRef: `obligation/override-${i}`,
        target: `ref:mock/t1/conversation/reject-${i}`, targetKind: 'dm', contextScopeKey: 'room:reject-loop',
        op: { kind: 'send', text: `Short alert ${i}.` }, knowledgeRevisions: ['k@1'],
        audience: ['ref:mock/t1/participant/u1'], grantVersion: 'g1',
        appliedRules: [{ ...rejectProb, provenance: 'explicit_generation' }],
      })
      await clock.advanceBy(100)
      gate.editDraft(OWNER, draft.idempotencyKey, { kind: 'send', text: `Alert line one.\nAlert line two.\nExtra line ${i}.` })
    }
    const signals = gate.getDraftEditIntakeSignals(OWNER) as Array<{ scopeKey: string; appliedRuleIds?: string[] }>
    assert.ok(signals.length >= 4)
    assert.equal(signals.at(-1)!.scopeKey, 'room:reject-loop')
    assert.ok(signals.at(-1)!.appliedRuleIds?.includes(rejectProb.ruleId))
    await evo.flush()
    const afterTwoEdits = evo.listRules(OWNER, { status: 'tombstoned', scopeKey: 'room:reject-loop' })
    assert.ok(afterTwoEdits.some(r => r.ruleId === rejectProb.ruleId))

    // Whole-draft approvals do not identify a contributing rule.
    for (let i = 1; i <= 3; i += 1) {
      const target = `ref:mock/t1/conversation/approve-${i}` as const
      const draft = gate.createDraft({
        owner: OWNER,
        initiatedBy: 'owner',
        project: 'p5-live',
        sourceRef: `obligation/approve-${i}`,
        target,
        targetKind: 'dm',
        contextScopeKey: 'room:approve-loop',
        op: { kind: 'send', text: `Update ${i}: Next step assigned to Bob.` },
        knowledgeRevisions: ['k@1'],
        audience: ['ref:mock/t1/participant/u1'],
        grantVersion: 'g1',
      })
      await clock.advanceBy(100)
      const outcome = await gate.approveAndSubmit(OWNER, draft.idempotencyKey, {
        draftRevision: 1,
        knowledgeRevisions: ['k@1'],
        audience: ['ref:mock/t1/participant/u1'],
        grantVersion: 'g1',
        acknowledgedRedLines: true,
      })
      assert.equal(outcome.state, 'confirmed')
    }
    const promoted = evo.listRules(OWNER, { scopeKey: 'room:approve-loop' }).find(r => r.ruleId === approveProb.ruleId)
    assert.equal(promoted?.status, 'probation')
    assert.equal(promoted?.adoptionCount, 0)
  })

  it('8. Encapsulates 3-state provenance (visible/used/verified_effective): zero misattribution on unrelated approvals, positive promotion when rule is demonstrated', async (t) => {
    const { clock, store, evo } = makeEvolutionFixture(t)
    const { createChiefTools } = await import('../chief/tools.ts')
    const createDraftTool = createChiefTools().find(tool => tool.name === 'create_draft')!
    let seq = 0
    const gate = new OutboundGate({
      store: new OutboundStore(store.rawDb),
      evolutionService: evo,
      breaker: new AutoSendBreaker(store.rawDb),
      policyGate: new UnifiedPolicyGate(store.rawDb, { nowMs: () => clock.now().getTime() }),
      clock,
      connector: {
        async write() { return { state: 'confirmed', receipt: `ref:mock/t1/message/m-3state-${++seq}` } },
        async reconcile() { return { state: 'unknown' } },
      },
    })
    store.rawDb.prepare("INSERT OR REPLACE INTO policy_dials(owner, scope_key, field, value_json, updated_at) VALUES (?, 'owner', 'initiative', '2', 1)").run(OWNER)

    await evo.observeImplicit({
      owner: OWNER,
      scopeKey: 'room:release',
      sourceKind: 'style_rule',
      ruleText: 'Always number blockers in release reports.',
      occurrenceCount: 2,
      signalKind: 'draft_edited',
    })
    const numberRule = evo.listRules(OWNER, { scopeKey: 'room:release' })[0]!

    // (a) Empty injectedEvolutionRules: [] stamps scope rule as visible ('scope_at_creation'); even with explicit injection, unrelated prose yields 0 credit
    for (let i = 1; i <= 3; i += 1) {
      await clock.advanceBy(500)
      const emptyInjectedDraft = await createDraftTool.execute({
        project: 'demo',
        sourceRef: `unrel-empty/${i}`,
        target: 'ref:mock/t1/conversation/release',
        targetKind: 'dm',
        contextScopeKey: 'room:release',
        text: `Meeting ${i} starts at 10:00.`,
        audience: ['ref:mock/t1/participant/test'],
      }, {
        store,
        clock,
        owner: OWNER,
        origin: 'owner_local',
        evolutionService: evo,
        outboundGate: gate,
        injectedEvolutionRules: [],
        streamSensitivity: () => 'normal',
      }) as { idempotencyKey: string }
      const out1 = await gate.approveAndSubmit(OWNER, emptyInjectedDraft.idempotencyKey, {
        draftRevision: 1, knowledgeRevisions: [], audience: ['ref:mock/t1/participant/test'], grantVersion: 'local-v1', acknowledgedRedLines: true,
      })
      assert.deepEqual(out1.appliedRules?.map(r => r.provenance), ['scope_at_creation'])

      const injectedUnrelatedDraft = await createDraftTool.execute({
        project: 'demo',
        sourceRef: `unrel-injected/${i}`,
        target: 'ref:mock/t1/conversation/release',
        targetKind: 'dm',
        contextScopeKey: 'room:release',
        text: `Meeting ${i} starts at 10:00.`,
        audience: ['ref:mock/t1/participant/test'],
      }, {
        store,
        clock,
        owner: OWNER,
        origin: 'owner_local',
        evolutionService: evo,
        outboundGate: gate,
        injectedEvolutionRules: [{
          ruleId: numberRule.ruleId,
          ruleText: numberRule.ruleText,
          scopeKey: numberRule.scopeKey,
          ruleRevision: numberRule.updatedAt,
          provenance: 'explicit_generation',
        }],
        streamSensitivity: () => 'normal',
      }) as { idempotencyKey: string }
      const out2 = await gate.approveAndSubmit(OWNER, injectedUnrelatedDraft.idempotencyKey, {
        draftRevision: 1, knowledgeRevisions: [], audience: ['ref:mock/t1/participant/test'], grantVersion: 'local-v1', acknowledgedRedLines: true,
      })
      assert.deepEqual(out2.appliedRules?.map(r => r.provenance), ['scope_at_creation'])
      assert.equal(out2.appliedRules?.[0]?.ruleRevision, numberRule.updatedAt)
    }
    const stillProbation = evo.listRules(OWNER, { scopeKey: 'room:release' })[0]!
    assert.deepEqual([stillProbation.status, stillProbation.adoptionCount, stillProbation.positiveCount], ['probation', 0, 0])

    // (b) 3 confirmed agent drafts that actually demonstrate numbered release blockers promote probation -> active (0 -> 1 -> 2 -> 3)
    for (let i = 1; i <= 3; i += 1) {
      await clock.advanceBy(500)
      const validDraft = await createDraftTool.execute({
        project: 'demo',
        sourceRef: `valid-rel/${i}`,
        target: 'ref:mock/t1/conversation/release',
        targetKind: 'dm',
        contextScopeKey: 'room:release',
        text: `Release report #${i} blockers:\n1. Migration lock contention\n2. Canary metrics lag`,
        audience: ['ref:mock/t1/participant/test'],
      }, {
        store,
        clock,
        owner: OWNER,
        origin: 'owner_local',
        evolutionService: evo,
        outboundGate: gate,
        injectedEvolutionRules: [{
          ruleId: numberRule.ruleId,
          ruleText: numberRule.ruleText,
          scopeKey: numberRule.scopeKey,
          ruleRevision: numberRule.updatedAt,
          provenance: 'explicit_generation',
        }],
        streamSensitivity: () => 'normal',
      }) as { idempotencyKey: string }
      const confirmedValid = await gate.approveAndSubmit(OWNER, validDraft.idempotencyKey, {
        draftRevision: 1, knowledgeRevisions: [], audience: ['ref:mock/t1/participant/test'], grantVersion: 'local-v1', acknowledgedRedLines: true,
      })
      assert.deepEqual(confirmedValid.appliedRules?.map(r => [r.provenance, r.verifiedEffective]), [['explicit_generation', true]])
      const cur = evo.listRules(OWNER).find(r => r.ruleId === numberRule.ruleId)!
      assert.equal(cur.adoptionCount, i)
      assert.equal(cur.positiveCount, i)
    }
    assert.equal(evo.listRules(OWNER).find(r => r.ruleId === numberRule.ruleId)?.status, 'active')
  })
})
