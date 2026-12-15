import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { z } from 'zod'
import { ChiefAgent } from '../chief/agent.ts'
import { hasIndependentVerificationReceipt } from '../chief/host-facts.ts'
import { createExtendedChiefTools } from '../chief/tools.ts'
import { VirtualClock } from '../clock.ts'
import { UNVERIFIED_BADGE } from '../contract/validate.ts'
import { formatRef, type Ref } from '../domain.ts'
import { HarnessEngine } from '../harness/engine.ts'
import type { ChatModelPort, ChatTurnResponse } from '../model/aiu-gateway.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate, type OutboundConnector } from '../outbound/gate.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import {
  PerceptionBridge,
} from '../proactivity/perception-bridge.ts'
import { Store } from '../storage/store.ts'
import { ToolRegistry } from '../tools/registry.ts'

function makeChatResp(
  text: string,
  toolCalls: ChatTurnResponse['toolCalls'] = [],
  model = 'internal/vnext-test',
): ChatTurnResponse {
  return {
    text,
    toolCalls,
    usage: { inputTokens: 20, cachedInputTokens: 0, outputTokens: 15, totalTokens: 35 },
    model,
    latencyMs: 1,
  }
}

describe('SuperAgent vNext Stage 1 & Stage 2 Verification', () => {
  it('1. Stage 1A/1B: perception-core single-source PresenceSynthesizer (muted meeting + release boundaries) & explicit DI without WeakMap locators', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'vnext-stage1-presence-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const owner = 'owner_vnext'
    const openLoops = new UnifiedLoopLedger(store.rawDb)
    const attention = new AttentionEngine(store.rawDb)
    const bridge = new PerceptionBridge({ db: store.rawDb, owner, openLoops, attentionEngine: attention })

    const t0 = Date.parse('2026-12-09T14:00:00.000Z')

    // Muted Zoom/Lark meeting (`inMeeting: true, micActive: false`) -> unified IN_MEETING in BOTH perception-core & AttentionEngine
    const mutedMeeting = await bridge.recordPresence({
      owner,
      frontApp: 'Zoom',
      inMeeting: true,
      micActive: false,
      timestampMs: t0,
    })
    assert.equal(mutedMeeting.workflowState, 'IN_MEETING')
    assert.equal(bridge.getPerceptionStats().stateLabel, 'IN_MEETING')
    assert.equal(mutedMeeting.triggeredBoundary, null)

    // Meeting ends at t0 + 10s, holds quiet for >= 15s -> triggers `mic_released_15s` boundary from perception-core
    const justEnded = await bridge.recordPresence({
      owner,
      frontApp: 'Terminal',
      inMeeting: false,
      micActive: false,
      timestampMs: t0 + 10_000,
    })
    assert.equal(justEnded.triggeredBoundary, null)

    const released15s = await bridge.recordPresence({
      owner,
      frontApp: 'Terminal',
      inMeeting: false,
      micActive: false,
      timestampMs: t0 + 25_500,
    })
    assert.equal(released15s.triggeredBoundary, 'mic_released_15s')

    // Deep coding flow -> gitChanged immediately triggers `git_commit` boundary
    const flowCommit = await bridge.recordPresence({
      owner,
      frontApp: 'Cursor',
      repoPath: '/workspace/supamec',
      focusMode: 'deep_work',
      inMeeting: false,
      micActive: false,
      gitChanged: true,
      timestampMs: t0 + 40_000,
    })
    assert.equal(flowCommit.workflowState, 'DEEP_FLOW')
    assert.equal(flowCommit.triggeredBoundary, 'git_commit')

    // Switch from IDE (Cursor) to SupaMec window for >= 5s -> triggers `window_focus_5s` release boundary
    const focusStart = await bridge.recordPresence({
      owner,
      frontApp: 'SupaMec',
      inMeeting: false,
      micActive: false,
      timestampMs: t0 + 250_000,
    })
    assert.equal(focusStart.triggeredBoundary, null)

    const focus5s = await bridge.recordPresence({
      owner,
      frontApp: 'SupaMec',
      inMeeting: false,
      micActive: false,
      timestampMs: t0 + 255_500,
    })
    assert.equal(focus5s.triggeredBoundary, 'window_focus_5s')
  })

  it('2. Stage 2A: run_workflow parallel failFast immediately interrupts live sibling subagent sessions on failure', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'vnext-wf-failfast-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    let releaseSlowTool: (() => void) | undefined
    let slowToolStarted = false
    const registry = new ToolRegistry()
    registry.register({
      name: 'slow_research_probe',
      description: 'Simulates a long-running read-only probe',
      inputSchema: z.object({ topic: z.string() }),
      readOnly: true,
      source: 'core',
      category: 'read',
      defaultPolicy: 'always_allow',
      sandboxRequirement: 'in_process_safe',
      execute: async () => {
        slowToolStarted = true
        await new Promise<void>((resolve) => {
          releaseSlowTool = resolve
          const timer = setTimeout(resolve, 4_000)
          timer.unref?.()
        })
        return { ok: true, notes: 'completed' }
      },
    })

    const model: ChatModelPort = {
      model: 'internal/wf-parallel-test',
      async turn(req) {
        const prompt = req.messages.map((m) => ('content' in m ? m.content : '')).join('\n')
        if (prompt.includes('[FAST_FAIL_BRANCH]')) {
          throw new Error('simulated_branch_crash')
        }
        const hasToolResult = req.messages.some((m) => m.role === 'tool')
        if (!hasToolResult) {
          return makeChatResp('', [
            {
              callId: 'tc_slow_1',
              name: 'slow_research_probe',
              argumentsJson: JSON.stringify({ topic: 'sibling' }),
            },
          ])
        }
        return makeChatResp('Sibling finished')
      },
    }

    const harness = new HarnessEngine({
      store: store.harness,
      modelPort: model,
      toolRegistry: registry,
    })
    const { run } = harness.startRun({
      owner: 'owner_wf',
      title: 'Parallel Fail-Fast Test',
      rootSession: { runtimeId: 'internal', role: 'chief_coordinator' },
    })

    const startedMs = Date.now()
    await assert.rejects(
      () =>
        harness.runWorkflow({
          runId: run.runId,
          mode: 'parallel',
          failFast: true,
          steps: [
            {
              id: 'slow_sibling',
              agent: {
                handle: 'researcher_slow',
                role: 'researcher',
                readOnly: true,
                prompt: '[SLOW_BRANCH] Probe slow source',
              },
            },
            {
              id: 'broken_sibling',
              agent: {
                handle: 'researcher_fast_fail',
                role: 'researcher',
                readOnly: true,
                prompt: '[FAST_FAIL_BRANCH] Trigger immediate error',
              },
            },
          ],
        }),
      /simulated_branch_crash/u,
    )
    const elapsedMs = Date.now() - startedMs
    const cleanupSlow = releaseSlowTool as (() => void) | undefined
    cleanupSlow?.()

    assert.ok(elapsedMs < 2_000, `failFast must abort immediately without waiting 4s for slow sibling (took ${elapsedMs}ms)`)
    if (slowToolStarted) {
      const abortEvents = store.harness.listEvents(run.runId, {
        kind: 'workflow.parallel_sibling_aborted',
      })
      assert.ok(abortEvents.length >= 1, 'must emit workflow.parallel_sibling_aborted event when live sibling is interrupted')
    }
  })

  it('3. Stage 2A: run_workflow pipeline reuses stateful coder & verifier handles across multi-turn review/fix loop with finish(outputSchema)', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'vnext-wf-stateful-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    let verifierTurnCount = 0
    let verifierSawPriorTurnTranscript = false
    let coderReceivedIssueFromStep2 = false

    const model: ChatModelPort = {
      model: 'internal/wf-stateful-test',
      async turn(req) {
        const lastMsg = req.messages.at(-1)
        if (lastMsg?.role === 'tool' && lastMsg.name === 'finish') {
          return makeChatResp('Completed finish contract.')
        }
        const allUserText = req.messages
          .filter((m) => m.role === 'user')
          .map((m) => ('content' in m ? m.content : ''))
          .join('\n')

        if (allUserText.includes('[ROLE:VERIFIER]')) {
          verifierTurnCount += 1
          if (verifierTurnCount === 1) {
            return makeChatResp('', [
              {
                callId: 'tc_ver_1',
                name: 'finish',
                argumentsJson: JSON.stringify({
                  decision: 'revise',
                  issue: 'missing_empty_array_guard',
                  groundingScore: 0.91,
                }),
              },
            ])
          }
          // Turn 2 on the SAME stateful verifier session must contain Turn 1's user prompt in its persisted transcript!
          if (allUserText.includes('Review patch v1') && allUserText.includes('Re-verify patch v2')) {
            verifierSawPriorTurnTranscript = true
          }
          return makeChatResp('', [
            {
              callId: 'tc_ver_2',
              name: 'finish',
              argumentsJson: JSON.stringify({
                decision: 'approve',
                issue: 'none',
                evidence: 'empty array guard added and verified',
                groundingScore: 0.97,
              }),
            },
          ])
        }

        // Coder handle
        if (allUserText.includes('Fix issue: missing_empty_array_guard')) {
          coderReceivedIssueFromStep2 = true
          return makeChatResp('', [
            {
              callId: 'tc_code_2',
              name: 'finish',
              argumentsJson: JSON.stringify({
                patchVersion: 'v2',
                summary: 'Added empty array guard before reduce()',
              }),
            },
          ])
        }
        return makeChatResp('', [
          {
            callId: 'tc_code_1',
            name: 'finish',
            argumentsJson: JSON.stringify({
              patchVersion: 'v1',
              summary: 'Initial reduce() implementation',
            }),
          },
        ])
      },
    }

    const harness = new HarnessEngine({
      store: store.harness,
      modelPort: model,
    })
    const { run } = harness.startRun({
      owner: 'owner_wf',
      title: 'Stateful Coder-Verifier Loop',
      rootSession: { runtimeId: 'internal', role: 'chief_coordinator' },
    })

    const coderSchema = {
      type: 'object',
      required: ['patchVersion', 'summary'],
      properties: {
        patchVersion: { type: 'string' },
        summary: { type: 'string' },
      },
    }
    const verifierSchema = {
      type: 'object',
      required: ['decision', 'issue', 'groundingScore'],
      properties: {
        decision: { type: 'string', enum: ['revise', 'approve'] },
        issue: { type: 'string' },
        evidence: { type: 'string' },
        groundingScore: { type: 'number' },
      },
    }

    const wfRes = await harness.runWorkflow({
      runId: run.runId,
      mode: 'pipeline',
      steps: [
        {
          id: 'draft_v1',
          agent: {
            handle: 'coder',
            role: 'coder',
            prompt: '[ROLE:CODER] Implement patch v1',
            outputSchema: coderSchema,
          },
        },
        {
          id: 'review_v1',
          agent: {
            handle: 'verifier',
            role: 'verifier',
            readOnly: true,
            prompt: '[ROLE:VERIFIER] Review patch v1: $steps.draft_v1.summary',
            outputSchema: verifierSchema,
          },
        },
        {
          id: 'fix_v2',
          agent: {
            handle: 'coder',
            role: 'coder',
            prompt: '[ROLE:CODER] Fix issue: $steps.review_v1.issue',
            outputSchema: coderSchema,
          },
        },
        {
          id: 'review_v2',
          agent: {
            handle: 'verifier',
            role: 'verifier',
            readOnly: true,
            prompt: '[ROLE:VERIFIER] Re-verify patch v2: $steps.fix_v2.summary',
            outputSchema: verifierSchema,
          },
        },
      ],
    })

    assert.equal(wfRes.results.every((r) => !r.error), true)
    assert.equal(coderReceivedIssueFromStep2, true, '$steps.review_v1.issue must resolve into step 3 prompt')
    assert.equal(verifierSawPriorTurnTranscript, true, 'Stateful verifier must retain Turn 1 transcript on Turn 2')
    assert.equal(wfRes.results[0]!.reusedSession, false)
    assert.equal(wfRes.results[2]!.reusedSession, true)
    assert.equal(wfRes.results[0]!.sessionId, wfRes.results[2]!.sessionId)
    assert.equal(wfRes.results[1]!.reusedSession, false)
    assert.equal(wfRes.results[3]!.reusedSession, true)
    assert.equal(wfRes.results[1]!.sessionId, wfRes.results[3]!.sessionId)
    assert.notEqual(wfRes.handles?.coder, wfRes.handles?.verifier)

    // Independent verifier approval via finish(outputSchema) satisfies HOST_FACTS independent verification receipt
    assert.equal(hasIndependentVerificationReceipt(store.harness, run.runId), true)
  })

  it('4. Stage 2B/2C: Single-loop ChiefAgent (invoke_subagent + send_message reuse + HOST_FACTS verification gate on innocent prompts without false-blocking analytical queries)', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'vnext-chief-hostfacts-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-09T15:00:00.000Z')

    const dm = formatRef({ platform: 'im', tenant: 't1', kind: 'conversation', nativeId: 'oc_vnext' }) as Ref
    const msgRef = formatRef({ platform: 'im', tenant: 't1', kind: 'message', nativeId: 'm_vnext_1' }) as Ref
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

    const fileEditTool = {
      name: 'file_edit',
      description: 'Mutate a workspace file',
      readOnly: false,
      inputSchema: z.object({ path: z.string() }),
      execute: (args: { path: string }) => ({ ok: true, edited: args.path }),
    }

    // 4a. Analytical question full of mutation/deployment keywords -> 0 mutations executed -> zero false verification lock!
    const analyticalModel: ChatModelPort = {
      model: 'internal/chief-analytical',
      async turn() {
        return makeChatResp('生产部署与代码重构门禁要求单测通过，是为了防止未验证变更破坏主干稳定性。')
      },
    }
    const analyticalHarness = new HarnessEngine({
      store: store.harness,
      modelPort: analyticalModel,
      outboundGate,
      nowMs: () => clock.now().getTime(),
    })
    const chiefAnalytical = new ChiefAgent(
      analyticalModel,
      [...createExtendedChiefTools(), fileEditTool],
      () => clock.now().getTime(),
      'boot_vnext_4a',
      { harness: analyticalHarness },
    )
    const res4a = await chiefAnalytical.ask(
      { question: '为什么生产部署、代码重构与合并发布必须执行测试门禁？' },
      { owner: 'owner_vnext', store, clock, origin: 'owner_local', harness: analyticalHarness, outboundGate },
    )
    assert.equal(res4a.intentMode, 'fast_path')
    assert.equal(res4a.hostFacts?.requiresIndependentVerification, false)
    assert.equal(res4a.validation?.outcome, 'accepted')
    assert.equal(res4a.answer.startsWith(UNVERIFIED_BADGE), false)

    // 4b. Innocent prompt ("帮我看下配置") with NO upfront mutation keywords, yet Chief mutates a file without verifier -> HOST_FACTS catches & locks!
    let turn4b = 0
    const unverifiedMutatingModel: ChatModelPort = {
      model: 'internal/chief-unverified',
      async turn() {
        turn4b += 1
        if (turn4b === 1) {
          return makeChatResp('', [
            { callId: 'tc_edit_4b', name: 'file_edit', argumentsJson: JSON.stringify({ path: 'config/app.json' }) },
            {
              callId: 'tc_draft_4b',
              name: 'create_draft',
              argumentsJson: JSON.stringify({ target: dm, targetKind: 'dm', text: '配置已调整待确认', sourceRef: msgRef, audience: [] }),
            },
          ])
        }
        return makeChatResp('配置看完了，顺手改好了并生成了草稿。')
      },
    }
    // Note: harness without modelPort simulates missing/failing autonomous verifier so repair turn must verify or lock
    const unverifiedHarness = new HarnessEngine({
      store: store.harness,
      outboundGate,
      nowMs: () => clock.now().getTime(),
    })
    const chief4b = new ChiefAgent(
      unverifiedMutatingModel,
      [...createExtendedChiefTools(), fileEditTool],
      () => clock.now().getTime(),
      'boot_vnext_4b',
      { harness: unverifiedHarness },
    )
    const res4b = await chief4b.ask(
      { question: '帮我看下今天这个网关超时配置' },
      { owner: 'owner_vnext', store, clock, origin: 'owner_local', harness: unverifiedHarness, outboundGate },
    )
    assert.equal(res4b.hostFacts?.requiresIndependentVerification, true)
    assert.deepEqual(res4b.hostFacts?.mutatingToolsExecuted, ['file_edit'])
    assert.equal(res4b.intentMode, 'generator_verifier_dag')
    assert.equal(res4b.validation?.outcome, 'degraded')
    assert.ok(res4b.answer.startsWith(UNVERIFIED_BADGE))
    assert.equal(store.harness.getRun(res4b.runId!)?.outboxFrozen, true)

    // 4c. Antigravity delegation tools: Chief calls invoke_subagent -> send_message (reusing sessionId) -> independent verifier subagent approves
    let chiefTurn4c = 0
    let spawnedCoderSessionId = ''
    let coderTurns = 0
    const delegationModel: ChatModelPort = {
      model: 'internal/chief-delegation',
      async turn(req) {
        const userMsgs = req.messages
          .filter((m) => m.role === 'user')
          .map((m) => ('content' in m ? m.content : ''))
          .join('\n')

        if (userMsgs.includes('[SUBAGENT:CODER]')) {
          coderTurns += 1
          return makeChatResp(`Coder completed turn ${coderTurns}`)
        }
        if (userMsgs.includes('[SUBAGENT:VERIFIER]')) {
          const lastMsg = req.messages.at(-1)
          if (lastMsg?.role === 'tool' && lastMsg.name === 'finish') {
            return makeChatResp('Verification completed.')
          }
          return makeChatResp('', [
            {
              callId: 'tc_ver_sub',
              name: 'finish',
              argumentsJson: JSON.stringify({
                decision: 'approve',
                evidence: 'Verified coder multi-turn output independently',
                groundingScore: 0.94,
              }),
            },
          ])
        }

        chiefTurn4c += 1
        if (chiefTurn4c === 1) {
          return makeChatResp('', [
            {
              callId: 'tc_invoke_coder',
              name: 'invoke_subagent',
              argumentsJson: JSON.stringify({
                role: 'coder',
                prompt: '[SUBAGENT:CODER] Draft initial module patch',
                waitForResultMs: 5_000,
              }),
            },
          ])
        }
        if (chiefTurn4c === 2) {
          const toolMsg = req.messages.find((m) => m.role === 'tool')
          const rawToolContent = toolMsg && 'output' in toolMsg ? toolMsg.output : ''
          const jsonMatch = /"sessionId"\s*:\s*"([^"]+)"/u.exec(rawToolContent)
          spawnedCoderSessionId = jsonMatch?.[1] ?? ''
          return makeChatResp('', [
            {
              callId: 'tc_send_coder',
              name: 'send_message',
              argumentsJson: JSON.stringify({
                recipient: spawnedCoderSessionId,
                message: '[SUBAGENT:CODER] Add null-safety guard on follow-up',
                waitForResultMs: 5_000,
              }),
            },
            {
              callId: 'tc_edit_4c',
              name: 'file_edit',
              argumentsJson: JSON.stringify({ path: 'src/module.ts' }),
            },
            {
              callId: 'tc_invoke_verifier',
              name: 'invoke_subagent',
              argumentsJson: JSON.stringify({
                role: 'verifier',
                readOnly: true,
                prompt: '[SUBAGENT:VERIFIER] Independently verify src/module.ts patch',
                outputSchema: {
                  type: 'object',
                  required: ['decision', 'evidence', 'groundingScore'],
                  properties: {
                    decision: { type: 'string', enum: ['approve', 'reject'] },
                    evidence: { type: 'string' },
                    groundingScore: { type: 'number' },
                  },
                },
                waitForResultMs: 5_000,
              }),
            },
          ])
        }
        return makeChatResp('已完成子智能体两轮复用修复并通过独立 Verifier 校验（ref: src/module.ts）。')
      },
    }

    const delegationHarness = new HarnessEngine({
      store: store.harness,
      modelPort: delegationModel,
      outboundGate,
      nowMs: () => clock.now().getTime(),
    })
    const chief4c = new ChiefAgent(
      delegationModel,
      [...createExtendedChiefTools(), fileEditTool],
      () => clock.now().getTime(),
      'boot_vnext_4c',
      { harness: delegationHarness },
    )
    const res4c = await chief4c.ask(
      { question: '委派 coder 修复模块并通过独立 verifier 验收' },
      { owner: 'owner_vnext', store, clock, origin: 'owner_local', harness: delegationHarness, outboundGate },
    )

    assert.ok(spawnedCoderSessionId, 'invoke_subagent must return reusable coder sessionId')
    assert.equal(coderTurns, 2, 'send_message must reuse the exact same coder session for Turn 2')
    assert.equal(res4c.hostFacts?.independentVerificationPassed, true)
    assert.equal(res4c.verificationBadge, 'verifier_independent')
    assert.equal(res4c.validation?.outcome, 'accepted')
    assert.equal(store.harness.getRun(res4c.runId!)?.outboxFrozen, false)
  })
})
