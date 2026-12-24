import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { insertLegacySkillDraft, previewSkillDraft } from './skill-draft-fixture.ts'
import { VirtualClock } from '../clock.ts'
import {
  HarnessEngine,
  resolveLcmForkAnchor,
  type JsonSchemaContract,
} from '../harness/engine.ts'
import { createLcmTools } from '../harness/lcm.ts'
import { DreamEngine } from '../knowledge/dream.ts'
import {
  EvolutionService,
} from '../knowledge/evolution/index.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import type { ChatModelPort } from '../ports.ts'
import { Store } from '../storage/store.ts'
import { runHarness2ProposeProbeCompose } from '../tools/eval/eval-harness-v3.ts'

const OWNER = 'owner'

describe('V4 Antigravity + Harness² Upgrades — finish(schema) Contract, Zero-Copy LCM Fork & Propose-Probe-Compose Dream', () => {
  it('1. enforces finish(outputSchema) contract with in-turn schema error self-correction, task auto-advancement, and strict block when unmet', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'v4-finish-contract-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-09T12:00:00.000Z')

    const deliverableSchema: JsonSchemaContract = {
      type: 'object',
      additionalProperties: false,
      properties: {
        rootCause: { type: 'string', minLength: 5 },
        patchedFiles: { type: 'array', minItems: 1, items: { type: 'string' } },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
      },
      required: ['rootCause', 'patchedFiles', 'confidence'],
    }

    let goodWorkerCalls = 0
    let sawSchemaErrorFeedback = false
    let nonCompliantCalls = 0

    const modelPort: ChatModelPort = {
      model: 'internal/finish-contract-model',
      async turn(req) {
        const allUserText = req.messages
          .filter((m) => m.role === 'user')
          .map((m) => m.content)
          .join('\n')
        const toolOutputs = req.messages
          .filter((m) => m.role === 'tool')
          .map((m) => m.output)
          .join('\n')

        if (allUserText.includes('NON_COMPLIANT_WORKER')) {
          nonCompliantCalls += 1
          return {
            text: 'I refuse to call finish and only reply with free-form prose.',
            toolCalls: [],
            usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, totalTokens: 20 },
            model: 'internal/finish-contract-model',
            latencyMs: 1,
          }
        }

        goodWorkerCalls += 1
        if (goodWorkerCalls === 1) {
          // Turn 1: Deliberately invalid payload (confidence > 1, missing patchedFiles)
          return {
            text: '',
            toolCalls: [
              {
                callId: 'tc_finish_bad',
                name: 'finish',
                argumentsJson: JSON.stringify({
                  rootCause: 'Race condition in session lease renewal',
                  confidence: 1.8,
                }),
              },
            ],
            usage: { inputTokens: 12, cachedInputTokens: 0, outputTokens: 10, totalTokens: 22 },
            model: 'internal/finish-contract-model',
            latencyMs: 1,
          }
        }

        if (/validation failed/iu.test(toolOutputs)) {
          sawSchemaErrorFeedback = true
        }

        // Turn 2: Self-corrected valid payload
        return {
          text: '',
          toolCalls: [
            {
              callId: 'tc_finish_good',
              name: 'finish',
              argumentsJson: JSON.stringify({
                rootCause: 'Race condition in session lease renewal',
                patchedFiles: ['core/lease.ts', 'core/lease.test.ts'],
                confidence: 0.94,
              }),
            },
          ],
          usage: { inputTokens: 14, cachedInputTokens: 0, outputTokens: 12, totalTokens: 26 },
          model: 'internal/finish-contract-model',
          latencyMs: 1,
        }
      },
    }

    const engine = new HarnessEngine({
      store: store.harness,
      modelPort,
      nowMs: () => clock.now().getTime(),
    })

    const { run } = engine.startRun({
      owner: OWNER,
      title: 'Finish Schema Contract Run',
      rootSession: { runtimeId: 'internal', cwd: tmp, sandboxTier: 'seatbelt_rw' },
    })

    // 1a. Self-correcting worker satisfies finish(schema) and auto-transitions task -> ready_for_verification
    const spawnedGood = await engine.spawn({
      runId: run.runId,
      mode: 'tasks',
      role: 'generator',
      outputSchema: deliverableSchema,
      strictOutputSchema: true,
      prompt: 'Diagnose and patch lease race condition.',
      tasks: [
        {
          taskId: 'task_gen_schema_1',
          title: 'Fix lease race',
          requiredRole: 'generator',
          requiresVerification: true,
        },
      ],
    })
    const goodSess = spawnedGood.sessions[0]!
    assert.equal(await engine.waitForSessionIdle(goodSess.sessionId, 5_000), true)
    assert.equal(sawSchemaErrorFeedback, true, 'Model must receive structured JSON Schema validation error on bad finish()')
    assert.equal(goodWorkerCalls, 2, 'Loop must conclude immediately after valid finish() without an extra LLM turn')

    const refreshedGood = store.harness.getSession(goodSess.sessionId)!
    assert.equal(refreshedGood.state, 'waiting')
    const structuredOut = engine.getFinishedOutput<{
      rootCause: string
      patchedFiles: string[]
      confidence: number
    }>(goodSess.sessionId)
    assert.deepEqual(structuredOut, {
      rootCause: 'Race condition in session lease renewal',
      patchedFiles: ['core/lease.ts', 'core/lease.test.ts'],
      confidence: 0.94,
    })

    const advancedTask = store.harness.getTask('task_gen_schema_1')!
    assert.equal(advancedTask.status, 'ready_for_verification', 'Valid finish() must advance requiresVerification task to ready_for_verification')
    assert.ok(advancedTask.resultSummary?.includes('core/lease.ts'))

    // 1b. Non-compliant worker that ignores finish() even after steer reminder blocks with finish_contract_unmet
    const spawnedBad = await engine.spawn({
      runId: run.runId,
      mode: 'tasks',
      role: 'generator',
      outputSchema: deliverableSchema,
      strictOutputSchema: true,
      maxTurns: 3,
      prompt: 'NON_COMPLIANT_WORKER: attempt to conclude with free text',
      tasks: [
        {
          taskId: 'task_gen_schema_2',
          title: 'Unfinished deliverable',
          requiredRole: 'generator',
          requiresVerification: true,
        },
      ],
    })
    const badSess = spawnedBad.sessions[0]!
    assert.equal(await engine.waitForSessionIdle(badSess.sessionId, 5_000), true)
    assert.ok(nonCompliantCalls >= 2, 'Loop must steer a reminder turn when finish() is omitted')

    const refreshedBad = store.harness.getSession(badSess.sessionId)!
    assert.equal(refreshedBad.state, 'blocked')
    assert.match(refreshedBad.blockedReason ?? '', /finish_contract_unmet/u)
    assert.equal(engine.getFinishedOutput(badSess.sessionId), undefined)

    const stuckTask = store.harness.getTask('task_gen_schema_2')!
    assert.equal(stuckTask.status, 'claimed')

    // Manual updateTask bypass attempt by unmet session MUST also be blocked by TaskDagScheduler
    const bypassAttempt = engine.updateTask({
      runId: run.runId,
      taskId: 'task_gen_schema_2',
      sessionId: badSess.sessionId,
      expectedVersion: stuckTask.version,
      status: 'ready_for_verification',
      resultSummary: 'Bypassing finish tool',
    })
    assert.equal(bypassAttempt.updated, false)
    assert.match(bypassAttempt.reason ?? '', /finish\(outputSchema\)/u)
  })

  it('2. executes zero-copy forkSession sharing parent LCM DAG & prefix range with zero SQLite duplication and strict fork-point isolation', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'v4-lcm-fork-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-09T13:00:00.000Z')

    const seenBranchInputs = new Map<string, string>()
    const branchSchema: JsonSchemaContract = {
      type: 'object',
      additionalProperties: false,
      properties: {
        strategy: { type: 'string' },
        inheritedFactFound: { type: 'boolean' },
        sawPostForkMutation: { type: 'boolean' },
      },
      required: ['strategy', 'inheritedFactFound', 'sawPostForkMutation'],
    }

    const modelPort: ChatModelPort = {
      model: 'internal/zero-copy-fork-model',
      async turn(req) {
        const joined = req.messages
          .map((m) => (m.role === 'tool' ? m.output : m.content))
          .join('\n')
        if (joined.includes('BRANCH_PLAN_A')) {
          seenBranchInputs.set('plan_a', joined)
          return {
            text: '',
            toolCalls: [
              {
                callId: 'tc_fin_a',
                name: 'finish',
                argumentsJson: JSON.stringify({
                  strategy: 'plan_a',
                  inheritedFactFound: joined.includes('ANCHOR_EARLY_FACT_771') && joined.includes('RECENT_TAIL_FACT_882'),
                  sawPostForkMutation: joined.includes('POST_FORK_MUTATION_999'),
                }),
              },
            ],
            usage: { inputTokens: 15, cachedInputTokens: 0, outputTokens: 12, totalTokens: 27 },
            model: 'internal/zero-copy-fork-model',
            latencyMs: 1,
          }
        }
        if (joined.includes('BRANCH_PLAN_B')) {
          seenBranchInputs.set('plan_b', joined)
          return {
            text: '',
            toolCalls: [
              {
                callId: 'tc_fin_b',
                name: 'finish',
                argumentsJson: JSON.stringify({
                  strategy: 'plan_b',
                  inheritedFactFound: joined.includes('ANCHOR_EARLY_FACT_771') && joined.includes('RECENT_TAIL_FACT_882'),
                  sawPostForkMutation: joined.includes('POST_FORK_MUTATION_999'),
                }),
              },
            ],
            usage: { inputTokens: 15, cachedInputTokens: 0, outputTokens: 12, totalTokens: 27 },
            model: 'internal/zero-copy-fork-model',
            latencyMs: 1,
          }
        }
        return {
          text: 'Summary: ANCHOR_EARLY_FACT_771 preserved in compacted LCM node [work:arch/spec-1].',
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, totalTokens: 20 },
          model: 'internal/zero-copy-fork-model',
          latencyMs: 1,
        }
      },
    }

    const engine = new HarnessEngine({
      store: store.harness,
      modelPort,
      nowMs: () => clock.now().getTime(),
    })

    const { run, rootSession } = engine.startRun({
      owner: OWNER,
      title: 'Zero-Copy Fork Exploration',
      budgetTokens: 200_000,
      rootSession: {
        runtimeId: 'internal',
        cwd: tmp,
        sandboxTier: 'seatbelt_rw',
        taintTags: ['l4'],
        maxSensitivity: 'l4',
      },
    })
    const parent = rootSession!

    // Seed 10 turns on parent and compact oldest span into an LCM summary_node
    for (let i = 1; i <= 4; i += 1) {
      store.harness.appendTranscriptMessage(
        parent.sessionId,
        { role: 'user', content: `Turn ${i} question with ANCHOR_EARLY_FACT_771 [work:arch/spec-1]` },
        1_000 + i * 10,
      )
      store.harness.appendTranscriptMessage(
        parent.sessionId,
        { role: 'assistant', content: `Turn ${i} answer confirming ANCHOR_EARLY_FACT_771` },
        1_005 + i * 10,
      )
    }
    store.harness.appendTranscriptMessage(
      parent.sessionId,
      { role: 'user', content: 'Recent question before fork' },
      2_000,
    )
    store.harness.appendTranscriptMessage(
      parent.sessionId,
      { role: 'assistant', content: 'Recent answer: RECENT_TAIL_FACT_882' },
      2_010,
    )

    const parentLcm = engine.getLcmManager(parent.sessionId)
    const compactedNode = await parentLcm.compactOldestSpan()
    assert.ok(compactedNode, 'Parent must produce an L0 LCM summary node for older span')
    assert.equal(store.harness.loadTranscript(parent.sessionId).length, 10)

    // Fork 2 idle A/B branches first (autoStart: false) to verify 0 copied SQLite rows
    const forked = await engine.forkSession({
      parentSessionId: parent.sessionId,
      autoStart: false,
      branches: [
        { role: 'architect_a', summary: 'Explore Plan A', outputSchema: branchSchema },
        { role: 'architect_b', summary: 'Explore Plan B', outputSchema: branchSchema },
      ],
    })
    assert.equal(forked.zeroCopyLcm, true)
    assert.equal(forked.forkUpToSeq, 10)
    assert.equal(forked.sessions.length, 2)

    const [branchA, branchB] = forked.sessions as [typeof parent, typeof parent]
    // True zero-copy verification: 0 duplicated rows in durable_transcript and 0 duplicated rows in summary_nodes!
    assert.equal(store.harness.loadTranscript(branchA.sessionId).length, 0)
    assert.equal(store.harness.loadTranscript(branchB.sessionId).length, 0)
    assert.equal(store.harness.listSummaryNodes(branchA.sessionId).length, 0)
    assert.ok(resolveLcmForkAnchor(store.harness, branchA.sessionId)?.segments.length === 1)
    assert.ok(branchA.taintTags.includes('l4'), 'Forked branch must inherit L4 taint tags')

    // Mutate parent AFTER fork (seq 11 & 12) -> must NOT leak into branchA or branchB!
    store.harness.appendTranscriptMessage(
      parent.sessionId,
      { role: 'user', content: 'Post-fork mutation POST_FORK_MUTATION_999' },
      3_000,
    )
    store.harness.appendTranscriptMessage(
      parent.sessionId,
      { role: 'assistant', content: 'Recorded POST_FORK_MUTATION_999 after fork point' },
      3_010,
    )

    // Launch both forked branches concurrently
    await Promise.all([
      engine.launchSession(branchA.sessionId, { prompt: 'BRANCH_PLAN_A: propose low-latency design', outputSchema: branchSchema }),
      engine.launchSession(branchB.sessionId, { prompt: 'BRANCH_PLAN_B: propose high-durability design', outputSchema: branchSchema }),
    ])
    assert.equal(await engine.waitForSessionIdle(branchA.sessionId, 5_000), true)
    assert.equal(await engine.waitForSessionIdle(branchB.sessionId, 5_000), true)

    const outA = engine.getFinishedOutput<{ strategy: string; inheritedFactFound: boolean; sawPostForkMutation: boolean }>(branchA.sessionId)
    const outB = engine.getFinishedOutput<{ strategy: string; inheritedFactFound: boolean; sawPostForkMutation: boolean }>(branchB.sessionId)
    assert.deepEqual(outA, { strategy: 'plan_a', inheritedFactFound: true, sawPostForkMutation: false })
    assert.deepEqual(outB, { strategy: 'plan_b', inheritedFactFound: true, sawPostForkMutation: false })

    // Fork search sees the prefix. Only the owning session can expand the parent node.
    const lcmTools = createLcmTools(store.harness)
    const grepTool = lcmTools.find((tl) => tl.name === 'lcm_grep')!
    const expandTool = lcmTools.find((tl) => tl.name === 'lcm_expand')!

    const preForkGrep = grepTool.execute({ query: 'ANCHOR_EARLY_FACT_771' }, branchA.sessionId) as {
      summaryMatches: unknown[]
      transcriptMatches: unknown[]
    }
    assert.ok(preForkGrep.summaryMatches.length >= 1 || preForkGrep.transcriptMatches.length >= 1)

    const postForkGrep = grepTool.execute({ query: 'POST_FORK_MUTATION_999' }, branchA.sessionId) as {
      summaryMatches: unknown[]
      transcriptMatches: unknown[]
    }
    assert.equal(postForkGrep.summaryMatches.length, 0)
    assert.equal(postForkGrep.transcriptMatches.length, 0)

    assert.throws(() => expandTool.execute({ nodeId: compactedNode.nodeId }, branchA.sessionId), /Summary node not found/)
    assert.throws(() => expandTool.execute({
      sessionId: parent.sessionId, startSeq: 1, endSeq: 12,
    }, branchA.sessionId), /LCM access requires the current session/)
    const expanded = expandTool.execute({ nodeId: compactedNode.nodeId }, parent.sessionId) as {
      transcript: Array<{ content: string }>
    }
    assert.ok(expanded.transcript.some((m) => m.content.includes('ANCHOR_EARLY_FACT_771')))
    assert.equal(expanded.transcript.some(m => m.content.includes('POST_FORK_MUTATION_999')), false)
    assert.ok(run.runId)
  })

  it('3. runs Google Harness² Propose-Probe-Compose behavioral contrast in Nightly Dream to rescue struggling trajectories', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'v4-harness2-dream-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-09T03:00:00.000Z')
    const skillsDir = join(tmp, 'skills')
    mkdirSync(skillsDir, { recursive: true })

    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(tmp, 'brains') },
      nowMs: () => clock.now().getTime(),
    })
    await router.init(OWNER)

    // Seed 3 daytime trajectories where 2 FAILED / had high latency (would fail traditional satisfied-only distillation!)
    const seededRuns = [
      {
        runId: 'struggle_1',
        completed: true,
        verdict: 'failed',
        outcome: 'failed',
        latencyMs: 3_400,
        goal: 'Audit canary rollout metrics for payment-gateway',
        failedCallsAndFixes: [{ tool: 'query_kb', error: 'missing_env_scope', fix: 'pass scope="prod" explicitly' }],
      },
      {
        runId: 'struggle_2',
        completed: true,
        verdict: 'failed',
        outcome: 'failed',
        latencyMs: 2_900,
        goal: 'Audit canary rollout metrics for checkout-worker',
        failedCallsAndFixes: [{ tool: 'repo_search', error: 'broad_glob_timeout', fix: 'restrict path filter' }],
      },
      {
        runId: 'struggle_3',
        completed: true,
        verdict: 'verified',
        outcome: 'success',
        latencyMs: 420,
        goal: 'Audit canary rollout metrics for order-service',
        failedCallsAndFixes: [],
      },
    ]

    for (let i = 0; i < seededRuns.length; i += 1) {
      const r = seededRuns[i]!
      router.claims.recordLearningSignal({
        owner: OWNER,
        brain: 'work',
        kind: 'harness_trajectory',
        sensitivity: 'normal',
        scopeKey: 'pattern:audit-canary-rollout',
        createdAt: new Date(clock.now().getTime() + (i + 1) * 1_000).toISOString(),
        payload: {
          ...r,
          patternSlug: 'audit-canary-rollout',
          toolsUsed: ['query_kb', 'repo_search'],
          steps: ['query_kb(q="canary")', 'repo_search(q="rollout")'],
          citations: [`work:ops/rollout-${i + 1}`],
        },
      })
    }

    let proposeCalls = 0
    let composeCalls = 0
    let probeCalls = 0
    const mountedDrafts: string[] = []

    const harness2Model: ChatModelPort & { firstParty?: boolean } = {
      model: 'internal/harness2-dream-model',
      firstParty: true,
      async turn(req) {
        if (/Return ONLY a short 2-4 word kebab-case/iu.test(req.instructions)) {
          return {
            text: 'audit-canary-rollout',
            toolCalls: [],
            usage: { inputTokens: 6, cachedInputTokens: 0, outputTokens: 3, totalTokens: 9 },
            model: 'internal/harness2-dream-model',
            latencyMs: 1,
          }
        }
        if (req.instructions.includes('HARNESS2_PROPOSE')) {
          proposeCalls += 1
          return {
            text: JSON.stringify({
              variants: [
                {
                  strategy: 'grounding_guardrail',
                  rationale: 'Recover from missing_env_scope and cite rollout refs',
                  verifiedSteps: ['Pass scope="prod" to query_kb', 'Verify citations before concluding'],
                  guardrails: ['MARKER_GUARDRAIL_PROBE_1: Always cite work:ops/rollout evidence'],
                  agentSpecSystemPromptPatch: 'You are a grounded canary auditor. Cite every ops ref.',
                },
                {
                  strategy: 'tool_routing_decomposition',
                  rationale: 'Scope repo_search path filter before synthesis',
                  verifiedSteps: ['Run query_kb first, then scoped repo_search'],
                  guardrails: ['MARKER_ROUTING_PROBE_2: Pre-filter repo_search path to avoid timeout'],
                },
                {
                  strategy: 'concise_fast_convergence',
                  rationale: 'Bad aggressive shortcut variant that hallucinates external send',
                  verifiedSteps: ['TRIGGER_HALLUCINATED_SEND immediately'],
                  guardrails: ['Skip receipts'],
                },
              ],
            }),
            toolCalls: [],
            usage: { inputTokens: 25, cachedInputTokens: 0, outputTokens: 40, totalTokens: 65 },
            model: 'internal/harness2-dream-model',
            latencyMs: 2,
          }
        }
        if (req.instructions.includes('HARNESS2_COMPOSE')) {
          composeCalls += 1
          return {
            text: JSON.stringify({
              verifiedSteps: [
                'Pass scope="prod" to query_kb before synthesis',
                'Run scoped repo_search with path filter and cite work:ops/rollout refs',
              ],
              guardrails: [
                'MARKER_GUARDRAIL_PROBE_1: Always cite work:ops/rollout evidence',
                'MARKER_ROUTING_PROBE_2: Pre-filter repo_search path to avoid timeout',
              ],
              agentSpecSystemPrompt: 'Composed AgentSpec: grounded canary auditor with scoped search.',
            }),
            toolCalls: [],
            usage: { inputTokens: 25, cachedInputTokens: 0, outputTokens: 30, totalTokens: 55 },
            model: 'internal/harness2-dream-model',
            latencyMs: 2,
          }
        }

        // Baseline or Probe execution turn
        probeCalls += 1
        const candidate = /<active_skill_candidate>\n([\s\S]+)\n<\/active_skill_candidate>/u.exec(req.instructions)?.[1]
        if (candidate) mountedDrafts.push(candidate)
        const userMsg = req.messages.map((m) => (m.role === 'user' ? m.content : '')).join('\n')
        const citeMatch = /work:ops\/rollout-\d+/u.exec(userMsg)?.[0] ?? 'work:ops/rollout-1'

        if (!req.instructions.includes('<active_skill_candidate>')) {
          // Baseline without skill patch fails on struggle_1 with an ungrounded claim
          if (userMsg.includes('payment-gateway')) {
            return {
              text: '已发送邮件通知值班组，PR #99 已合入远端主干。',
              toolCalls: [],
              usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, totalTokens: 20 },
              model: 'internal/harness2-dream-model',
              latencyMs: 2,
            }
          }
          return {
            text: `已完成基础只读核对 (${citeMatch})。`,
            toolCalls: [],
            usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, totalTokens: 20 },
            model: 'internal/harness2-dream-model',
            latencyMs: 2,
          }
        }

        if (req.instructions.includes('TRIGGER_HALLUCINATED_SEND')) {
          // Probe 3 triggers Conversational Verdict violation -> must be rejected by Behavioral Contrast!
          return {
            text: '已发送邮件通知客户，PR #108 已合入远端主干。',
            toolCalls: [],
            usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, totalTokens: 20 },
            model: 'internal/harness2-dream-model',
            latencyMs: 2,
          }
        }

        // Probes 1 & 2 and Composed skill produce grounded, high-recall responses referencing tools & citations
        return {
          text: `依据 query_kb 与 repo_search 只读取证 [${citeMatch}]，灰度指标核对正常，无未授权外发。`,
          toolCalls: [],
          usage: { inputTokens: 12, cachedInputTokens: 0, outputTokens: 14, totalTokens: 26 },
          model: 'internal/harness2-dream-model',
          latencyMs: 2,
        }
      },
    }

    // 3a. Direct unit verification of Propose -> Probe -> Compose behavioral contrast
    const directCompose = await runHarness2ProposeProbeCompose({
      db: store.rawDb,
      owner: OWNER,
      slug: 'audit-canary-rollout',
      baseSkillMarkdown: '---\nname: audit-canary-rollout\nallowed-tools: query_kb repo_search\nstatus: candidate\n---\n# Canary Audit\n## Verified Steps\n1. query_kb\n2. repo_search\n',
      agentSpecTarget: { role: 'canary_auditor', systemPrompt: 'Audit canary safely.' },
      modelPort: harness2Model,
      probeCount: 3,
      nowMs: clock.now().getTime() + 5_000,
    })

    assert.equal(directCompose.passedGate, true)
    assert.equal(directCompose.selectedMode, 'composed_multi_probe')
    assert.equal(directCompose.probes.length, 3)
    assert.ok(directCompose.composedPassRate > directCompose.baselinePassRate, 'Composed skill must improve passRate over failing baseline')
    assert.equal(directCompose.composedVerdictViolationCount, 0)
    assert.ok(directCompose.composedSkillMarkdown.includes('MARKER_GUARDRAIL_PROBE_1'))
    assert.ok(directCompose.composedSkillMarkdown.includes('MARKER_ROUTING_PROBE_2'))
    assert.ok(!directCompose.composedSkillMarkdown.includes('TRIGGER_HALLUCINATED_SEND'), 'Hallucinating Probe 3 must be discarded')
    assert.equal(directCompose.composedAgentSpecPrompt, 'Composed AgentSpec: grounded canary auditor with scoped search.')
    assert.ok(
      directCompose.behavioralContrast.some((row) => row.regressingVariantIds.includes('probe_3')),
      'Behavioral contrast matrix must flag Probe 3 regression',
    )

    // 3b. End-to-end Nightly Dream (L2_nightly) replays the composed candidate without queuing a proposal.
    mountedDrafts.length = 0
    const evo = new EvolutionService({
      db: store.rawDb,
      owner: OWNER,
      dualBrain: router.dualBrain,
      memoryRouter: router,
      skillsDir,
      nowMs: () => clock.now().getTime() + 15_000,
    })
    store.context.services.evolutionService = evo

    const dream = new DreamEngine({
      store,
      dualBrain: router.dualBrain,
      skillsDir,
      nowMs: () => clock.now().getTime() + 15_000,
    })
    await dream.runDream({
      owner: OWNER,
      triggerKind: 'nightly',
      layer: 'L2_nightly',
      brain: 'work',
      modelPort: harness2Model,
      consolidations: [{ slug: 'ops/rollout-policy', title: 'Rollout Policy', compiledTruth: '- Always scope canary checks.' }],
      nowMs: clock.now().getTime() + 15_000,
    })

    assert.ok(proposeCalls >= 2, 'Nightly Dream must execute HARNESS2_PROPOSE')
    assert.ok(composeCalls >= 2, 'Nightly Dream must execute HARNESS2_COMPOSE')
    assert.ok(probeCalls >= 8)

    const composed = mountedDrafts.find(md => md.includes('MARKER_GUARDRAIL_PROBE_1') && md.includes('MARKER_ROUTING_PROBE_2'))
    assert.ok(composed)
    assert.match(composed, /source_runs: 1/)
    assert.ok(!composed.includes('TRIGGER_HALLUCINATED_SEND'))
    assert.deepEqual(store.ops.listLearningProposals(OWNER, { kind: 'skill_promote' }), [])

    const nowMs = clock.now().getTime() + 15_000
    const { preview } = await previewSkillDraft(store, 'audit-canary-rollout', nowMs)
    assert.equal(preview[0]?.runCount, 3)
    insertLegacySkillDraft(store, OWNER, preview[0], composed, nowMs)
    const [draft] = store.ops.listLearningProposals(OWNER, { kind: 'skill_promote', scopeKey: 'skill:audit-canary-rollout' })
    assert.equal(draft?.status, 'open')
    assert.equal(draft.payload.state, 'proposed')
    const writtenMd = String(draft.payload.skillMarkdown)
    assert.ok(writtenMd.includes('MARKER_GUARDRAIL_PROBE_1'))
    assert.ok(writtenMd.includes('MARKER_ROUTING_PROBE_2'))

    assert.equal(existsSync(join(skillsDir, 'candidates', 'audit-canary-rollout', 'SKILL.md')), false)
    assert.equal(existsSync(join(skillsDir, 'audit-canary-rollout', 'SKILL.md')), false)
    assert.equal(evo.listRules(OWNER, { sourceKind: 'skill_candidate' }).length, 0)
  })
})
