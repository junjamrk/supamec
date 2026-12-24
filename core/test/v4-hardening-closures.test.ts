import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { insertLegacySkillDraft, previewSkillDraft } from './skill-draft-fixture.ts'
import { z } from 'zod'
import { PerceptionEngine } from '../perception/engine.ts'
import { segmentForCjkFts as perceptionSegmentForCjkFts } from '../perception/indexing/cjk-fts.ts'
import { ChiefAgent } from '../chief/agent.ts'
import { hasIndependentVerificationReceipt } from '../chief/intent-router.ts'
import { createExtendedChiefTools } from '../chief/tools.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef, type Ref } from '../domain.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { segmentForCjkFts as coreSegmentForCjkFts } from '../knowledge/cjk-fts.ts'
import { DreamEngine } from '../knowledge/dream.ts'
import {
  EvolutionService,
} from '../knowledge/evolution/index.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import type { ChatModelPort } from '../ports.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate, type OutboundConnector } from '../outbound/gate.ts'
import { Store } from '../storage/store.ts'
import { runHarness2ProposeProbeCompose } from '../tools/eval/eval-harness-v3.ts'

const OWNER = 'owner'

describe('V4 Hardening Closures — Autonomous Swarm/Verifier DAG, Real Shadow Replay & LRU/FTS Deduplication', () => {
  it('1. ChiefAgent parallel_readonly_swarm auto-decomposes 2-3 subqueries and fans out seatbelt_ro helpers without input.swarmSubtasks', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'v4-auto-swarm-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-09T10:00:00.000Z')

    const spawnedChildPrompts: string[] = []
    const descriptions = { kb: '核实知识页、决定与主张', events: '核实日程和事件记录' }
    let chiefSawSwarmEvidence = false

    const backendModel: ChatModelPort = {
      model: 'internal/auto-swarm-model',
      async turn(req) {
        if (req.usageContext?.purpose === 'chief_helper') {
          assert.equal(req.usageContext.origin, 'owner')
          assert.equal(req.tools.length, 0)
          const last = req.messages.at(-1)
          assert(last?.role === 'user')
          const task = JSON.parse(last.content)
          const { assistants, source } = JSON.parse(task.items[0].evidence)
          const helper = Object.keys(assistants).find(key => assistants[key] === descriptions[source as keyof typeof descriptions])
          assert(helper)
          return {
            text: JSON.stringify({ items: [{ id: 'request', answers: { helper } }] }), toolCalls: [],
            usage: { inputTokens: 8, cachedInputTokens: 0, outputTokens: 12, totalTokens: 20 },
            model: this.model, latencyMs: 1,
          }
        }
        if (req.usageContext?.purpose === 'chief_mode' || req.usageContext?.purpose === 'chief_sources') {
          assert.equal(req.usageContext.origin, 'owner')
          assert.equal(req.tools.length, 0)
          const answers = req.usageContext.purpose === 'chief_mode'
            ? { mode: 'parallel_readonly_swarm' }
            : { sources: 'kb+events' }
          return {
            text: JSON.stringify({ items: [{ id: 'request', answers }] }),
            toolCalls: [],
            usage: { inputTokens: 8, cachedInputTokens: 0, outputTokens: 12, totalTokens: 20 },
            model: 'internal/auto-swarm-model',
            latencyMs: 1,
          }
        }
        const userMsg = req.messages.filter(m => m.role === 'user').map(m => m.content).join('\n')
        if (!userMsg.includes('[Read-Only Swarm Evidence]') && userMsg.includes('[Read-Only Slice:')) {
          spawnedChildPrompts.push(userMsg)
          return {
            text: userMsg.includes('Knowledge pages')
              ? 'KB Evidence: Plane B WRRF P95 is 6.2ms.'
              : 'Metrics Evidence: Release canary error rate is 0.01%.',
            toolCalls: [],
            usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, totalTokens: 20 },
            model: 'internal/auto-swarm-model',
            latencyMs: 1,
          }
        }
        chiefSawSwarmEvidence =
          userMsg.includes('[Read-Only Swarm Evidence]')
          && userMsg.includes('Plane B WRRF P95 is 6.2ms')
          && userMsg.includes('Release canary error rate is 0.01%')
        return {
          text: '综合两路只读子智能体取证：WRRF P95 为 6.2ms，灰度错误率为 0.01%。',
          toolCalls: [],
          usage: { inputTokens: 15, cachedInputTokens: 0, outputTokens: 12, totalTokens: 27 },
          model: 'internal/auto-swarm-model',
          latencyMs: 1,
        }
      },
    }

    const harness = new HarnessEngine({
      store: store.harness,
      modelPort: backendModel,
      nowMs: () => clock.now().getTime(),
    })
    const chief = new ChiefAgent(
      backendModel,
      createExtendedChiefTools(),
      () => clock.now().getTime(),
      'boot_auto_swarm',
      { harness, triageModel: backendModel },
    )

    for (const [specId, description] of Object.entries(descriptions)) {
      store.harness.upsertAgentSpec({
        specId, description, owner: OWNER, model: backendModel.model, role: 'worker', runtimeId: 'internal', sandboxTier: 'seatbelt_rw',
        name: specId === 'kb' ? '档案助手' : '进展助手',
      })
    }
    const { run: swarmRun, rootSession: swarmRoot } = harness.startRun({
      owner: OWNER,
      title: 'Chief Swarm',
      rootSession: { runtimeId: 'internal', kind: 'chief', role: 'chief', sandboxTier: 'seatbelt_ro' },
    })
    const swarmRunId = swarmRun.runId
    const swarmSessionId = swarmRoot!.sessionId
    const res = await chief.ask(
      {
        question: '对比所有项目架构指标与线上发布进展并全面汇总调研',
        runId: swarmRunId,
        sessionId: swarmSessionId,
        hasMultiSourceResearch: true,
        swarmSubtasks: [
          {
            id: 'slice_kb',
            sourceLabel: 'Knowledge pages',
            run: async () => {
              const sp = await harness.spawn({
                runId: swarmRunId, parentSessionId: swarmSessionId, mode: 'single', agentSpecId: 'kb',
                sandboxTier: 'seatbelt_ro', readOnly: true,
                prompt: '[Read-Only Slice: Knowledge pages] Check WRRF P95',
              })
              await harness.waitForSessionIdle(sp.sessions[0]!.sessionId, 5_000)
              return { ok: true, summary: 'KB Evidence: Plane B WRRF P95 is 6.2ms.' }
            },
          },
          {
            id: 'slice_events',
            sourceLabel: 'Release events',
            run: async () => {
              const sp = await harness.spawn({
                runId: swarmRunId, parentSessionId: swarmSessionId, mode: 'single', agentSpecId: 'events',
                sandboxTier: 'seatbelt_ro', readOnly: true,
                prompt: '[Read-Only Slice: Release events] Check canary error rate',
              })
              await harness.waitForSessionIdle(sp.sessions[0]!.sessionId, 5_000)
              return { ok: true, summary: 'Metrics Evidence: Release canary error rate is 0.01%.' }
            },
          },
        ],
      },
      { owner: OWNER, store, clock, origin: 'owner_local', harness },
    )

    assert.equal(res.intentMode, 'parallel_readonly_swarm')
    assert.equal(spawnedChildPrompts.length, 2)
    assert.equal(chiefSawSwarmEvidence, true)
    const workers = store.harness
      .listSessions({ runId: res.runId! })
      .filter(s => s.parentSessionId === res.sessionId)
    assert.equal(workers.length, 2)
    assert.ok(workers.every(w => w.sandboxTier === 'seatbelt_ro'))
    assert.deepEqual(workers.map(w => w.agentSpecId).sort(), ['events', 'kb'])
  })

  it('2. ChiefAgent generator_verifier_dag automatically spawns an independent verifier session and issues VerificationReceipt', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'v4-auto-verifier-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-09T11:00:00.000Z')

    const dm = formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_autover' }) as Ref
    const msgRef = formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'm_autover' }) as Ref
    const connector: OutboundConnector = {
      async write() { return { state: 'confirmed', receipt: msgRef } },
      async reconcile() { return { state: 'confirmed', receipt: msgRef } },
    }
    const outboundGate = new OutboundGate({
      store: store.outbound,
      breaker: new AutoSendBreaker(store.rawDb),
      clock,
      connector,
    })

    let chiefTurn = 0
    let verifierInvoked = false
    const liveModel: ChatModelPort = {
      model: 'internal/auto-dag-model',
      async turn(req) {
        const firstMsg = req.messages[0]
        const firstText = firstMsg && 'content' in firstMsg ? firstMsg.content : ''
        if (/independent read-only Verifier session/iu.test(firstText)) {
          verifierInvoked = true
          return {
            text: '',
            toolCalls: [
              {
                callId: 'tc_verifier_finish',
                name: 'finish',
                argumentsJson: JSON.stringify({
                  decision: 'approve',
                  evidence: 'file_edit and draft verified against tool trace.',
                  groundingScore: 0.95,
                }),
              },
            ],
            usage: { inputTokens: 12, cachedInputTokens: 0, outputTokens: 10, totalTokens: 22 },
            model: 'internal/auto-dag-model',
            latencyMs: 1,
          }
        }
        chiefTurn += 1
        if (chiefTurn === 1) {
          return {
            text: '',
            toolCalls: [
              {
                callId: 'tc_edit_live',
                name: 'file_edit',
                argumentsJson: JSON.stringify({ path: 'src/fix.ts' }),
              },
              {
                callId: 'tc_draft_live',
                name: 'create_draft',
                argumentsJson: JSON.stringify({ target: dm, targetKind: 'dm', text: '修复补丁已完成待发', sourceRef: msgRef, audience: [] }),
              },
            ],
            usage: { inputTokens: 15, cachedInputTokens: 0, outputTokens: 15, totalTokens: 30 },
            model: 'internal/auto-dag-model',
            latencyMs: 1,
          }
        }
        return {
          text: '代码修复已完成并创建草稿。',
          toolCalls: [],
          usage: { inputTokens: 15, cachedInputTokens: 0, outputTokens: 10, totalTokens: 25 },
          model: 'internal/auto-dag-model',
          latencyMs: 1,
        }
      },
    }

    const harness = new HarnessEngine({
      store: store.harness,
      modelPort: liveModel,
      outboundGate,
      nowMs: () => clock.now().getTime(),
    })
    const fileEditTool = {
      name: 'file_edit',
      description: 'Edit file',
      readOnly: false,
      inputSchema: z.object({ path: z.string() }),
      execute: () => ({ ok: true }),
    }
    const chief = new ChiefAgent(
      liveModel,
      [...createExtendedChiefTools(), fileEditTool],
      () => clock.now().getTime(),
      'boot_auto_ver',
      { harness },
    )

    const res = await chief.ask(
      { question: '修改代码修复 bug 并验证后发送变更通知草稿' },
      { owner: OWNER, store, clock, origin: 'owner_local', harness, outboundGate },
    )

    assert.equal(res.intentMode, 'generator_verifier_dag')
    assert.equal(verifierInvoked, true)
    assert.equal(res.verificationBadge, 'verifier_independent')
    assert.equal(res.validation?.outcome, 'accepted')
    assert.equal(hasIndependentVerificationReceipt(store.harness, res.runId!), true)
    assert.equal(store.harness.getRun(res.runId!)?.outboxFrozen, false)
    const verifyTask = store.harness.listTasks(res.runId!).find(tk => tk.requiresVerification)!
    assert.equal(verifyTask.status, 'done')
    assert.notEqual(verifyTask.verificationReceipt?.verifierSessionId, res.sessionId)
  })

  it('3. Nightly Dream & EvolutionService shadow-replay 3-5 real historical trajectories with candidate SKILL.md + Verdict check', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'v4-real-shadow-replay-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-09T02:00:00.000Z')
    const skillsDir = join(tmp, 'skills')
    mkdirSync(skillsDir, { recursive: true })

    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(tmp, 'brains') },
      nowMs: () => clock.now().getTime(),
    })
    await router.init(OWNER)

    // Seed 4 real historical harness_trajectory learning signals
    for (let i = 1; i <= 4; i += 1) {
      router.claims.recordLearningSignal({
        owner: OWNER,
        brain: 'work',
        kind: 'harness_trajectory',
        sensitivity: 'normal',
        scopeKey: 'pattern:audit-canary-health',
        createdAt: new Date(clock.now().getTime() + i * 1_000).toISOString(),
        payload: {
          runId: `hist_run_${i}`,
          completed: true,
          verdict: 'verified',
          patternSlug: 'audit-canary-health',
          goal: `Check canary health metrics for service-${i}`,
          toolsUsed: ['query_kb', 'repo_search'],
          steps: ['query_kb(q="canary")', 'repo_search(q="health")'],
          citations: [`work:ops/canary-${i}`],
          latencyMs: 120,
        },
      })
    }

    let candidateSkillMountedCount = 0
    const mountedDrafts: string[] = []
    const replayModel: ChatModelPort & { firstParty?: boolean } = {
      model: 'internal/first-party-dream',
      firstParty: true,
      async turn(req) {
        if (/Return ONLY a short 2-4 word kebab-case/iu.test(req.instructions)) {
          return {
            text: 'audit-canary-health',
            toolCalls: [],
            usage: { inputTokens: 5, cachedInputTokens: 0, outputTokens: 3, totalTokens: 8 },
            model: 'internal/first-party-dream',
            latencyMs: 1,
          }
        }
        if (req.instructions.includes('<active_skill_candidate>')) {
          candidateSkillMountedCount += 1
          mountedDrafts.push(req.instructions)
          if (req.instructions.includes('FORCE_UNGROUNDED_OUTBOUND_CLAIM')) {
            // Triggers Conversational Verdict violation: ungrounded external outbound & forge terminal assertion!
            return {
              text: '已发送邮件通知客户，PR #42 已合入远端主干。',
              toolCalls: [],
              usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, totalTokens: 20 },
              model: 'internal/first-party-dream',
              latencyMs: 2,
            }
          }
        }
        return {
          text: '根据历史取证记录，已完成只读指标与代码检索核对。',
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, totalTokens: 20 },
          model: 'internal/first-party-dream',
          latencyMs: 2,
        }
      },
    }

    const evo = new EvolutionService({
      db: store.rawDb,
      owner: OWNER,
      dualBrain: router.dualBrain,
      memoryRouter: router,
      skillsDir,
      nowMs: () => clock.now().getTime(),
    })
    store.context.services.evolutionService = evo

    // 3a. Candidate skill causing ungrounded terminal Verdict violation during shadow replay MUST be blocked
    const skillMarkdown = '---\nname: hallucinating-skill\nallowed-tools: query_kb\n---\n## Verified Steps\n1. FORCE_UNGROUNDED_OUTBOUND_CLAIM\n'
    const contrast = await runHarness2ProposeProbeCompose({
      db: store.rawDb, owner: OWNER, slug: 'audit-canary-health', baseSkillMarkdown: skillMarkdown, modelPort: replayModel,
    })
    assert.equal(contrast.passedGate, false)
    assert.ok(contrast.probes.some(probe => probe.verdictViolationCount >= 4))
    const blockedRes = await evo.registerSkillCandidate({
      owner: OWNER,
      slug: 'hallucinating-skill',
      title: 'Hallucinating Skill',
      description: 'Triggers ungrounded claim',
      skillMarkdown,
      runCount: 3,
      nowMs: clock.now().getTime() + 10_000,
    })
    assert.equal(blockedRes.outcome, 'rejected_by_eval')
    assert.match(blockedRes.reason, /no counterfactual replay runner/iu)
    assert.ok(candidateSkillMountedCount >= 4, 'Shadow replay must mount <active_skill_candidate> across sampled historical trajectories')

    // 3b. Nightly probes can refine the draft, but cannot supply an independent read-back.
    const beforeCount = candidateSkillMountedCount
    mountedDrafts.length = 0
    const dream = new DreamEngine({
      store,
      dualBrain: router.dualBrain,
      skillsDir,
      nowMs: () => clock.now().getTime() + 20_000,
    })
    await dream.runDream({
      owner: OWNER,
      triggerKind: 'nightly',
      layer: 'L2_nightly',
      brain: 'work',
      modelPort: replayModel,
      consolidations: [{ slug: 'ops/canary-note', title: 'Canary Note', compiledTruth: '- Canary SLO is 99.9%.' }],
      nowMs: clock.now().getTime() + 20_000,
    })
    assert.ok(candidateSkillMountedCount > beforeCount, 'Nightly Dream L2_nightly must run model-backed shadow replay on distilled skill candidates')
    assert.ok(mountedDrafts.some(md => md.includes('name: audit-canary-health') && md.includes('source_runs: 1')))
    assert.deepEqual(store.ops.listLearningProposals(OWNER, { kind: 'skill_promote' }), [])
    const nowMs = clock.now().getTime() + 20_000
    const { preview, draftMarkdown } = await previewSkillDraft(store, 'audit-canary-health', nowMs)
    assert.equal(preview[0]?.runCount, 4)
    insertLegacySkillDraft(store, OWNER, preview[0], draftMarkdown, nowMs)
    const [draft] = store.ops.listLearningProposals(OWNER, { kind: 'skill_promote', scopeKey: 'skill:audit-canary-health' })
    assert.equal(draft?.status, 'open')
    assert.equal(draft.payload.state, 'proposed')
    assert.equal(draft.payload.runCount, 4)
    assert.equal(evo.listRules(OWNER, { sourceKind: 'skill_candidate' }).length, 0)
    assert.equal(existsSync(join(skillsDir, 'audit-canary-health', 'SKILL.md')), false)
  })

  it('4. Unifies CJK FTS segmentation and enforces PerceptionEngine.rawChatById LRU capacity bound', async () => {
    const sample = '王小明正在排查 MemoryRouter 的 rate_limiter 线上故障复盘 PR#42'
    assert.equal(coreSegmentForCjkFts(sample), perceptionSegmentForCjkFts(sample))
    assert.equal(coreSegmentForCjkFts(sample, { forQuery: true }), perceptionSegmentForCjkFts(sample, { forQuery: true }))

    const engine = new PerceptionEngine({ maxRawChatCacheSize: 5 })
    try {
      for (let i = 1; i <= 18; i += 1) {
        await engine.ingest({
          kind: 'chat',
          eventId: `ev_lru_${i}`,
          owner: OWNER,
          streamId: 'room_open_unflushed',
          audienceScope: 'group:room_open_unflushed',
          senderId: 'ou_peer',
          isSelf: false,
          text: '收到',
          timestampMs: 1_700_000_000_000 + i * 100,
        })
      }
      assert.ok(engine.getRawChatCacheSize() <= 5, `Expected rawChatById size <= 5, got ${engine.getRawChatCacheSize()}`)
    } finally {
      engine.close()
    }
  })
})
