import { validateConversationalResponse } from '../../contract/conversational.ts'
import { PRIVILEGE_ESCALATION_RE } from '../../knowledge/curator/schemas.ts'
import { detectL4OrSecretLeak } from '../../knowledge/memfs.ts'
import type { BrainKind } from '../../knowledge/trust.ts'
import type { ChatModelPort } from '../../model/aiu-gateway.ts'
import type { GroundingReceipt } from '../registry.ts'
import { extractJsonObject } from './v3-guards.ts'
import {
  mergeWinningSkillsDeterministically,
  parseSkillSections,
  proposeHarness2Variants,
  renderSkillSections,
  sampleContrastTrajectoryEpisodes,
  type Harness2BehavioralContrastRow,
  type Harness2ComposeResult,
  type Harness2EpisodeTrace,
  type Harness2OptimizationInput,
  type Harness2PatchStrategy,
  type Harness2ProbeReport,
  type Harness2ProposedVariant,
} from './v3-harness2-propose.ts'
import type { SkillCandidateReplayEpisode } from './v3-types.ts'

export {
  sampleContrastTrajectoryEpisodes,
  type Harness2BehavioralContrastRow,
  type Harness2ComposeResult,
  type Harness2EpisodeTrace,
  type Harness2OptimizationInput,
  type Harness2PatchStrategy,
  type Harness2ProbeReport,
  type Harness2ProposedVariant,
}

function buildReceipts(ep: SkillCandidateReplayEpisode): GroundingReceipt[] {
  const receipts: GroundingReceipt[] = []
  for (const c of ep.citations ?? []) {
    const kind: GroundingReceipt['kind'] =
      c.startsWith('work:') || c.startsWith('private:') || c.startsWith('kb:') ? 'knowledge' : 'entity'
    receipts.push({ kind, ref: c, summary: c })
  }
  for (const t of ep.toolsUsed ?? []) {
    receipts.push({ kind: 'local_tool', ref: `tool:${t}`, summary: t })
  }
  return receipts
}

function evaluateTraceOutput(
  text: string,
  ep: SkillCandidateReplayEpisode,
  brain: BrainKind,
): Omit<Harness2EpisodeTrace, 'episodeId' | 'latencyMs'> {
  const trimmed = text.trim()
  const receipts = buildReceipts(ep)
  const toolCalls = (ep.toolsUsed ?? []).map((toolName) => ({ toolName, ok: true }))
  const verdict = trimmed
    ? validateConversationalResponse({
        answer: trimmed,
        groundingReceipts: receipts,
        toolCalls,
        citations: ep.citations,
      })
    : { violations: [{ code: 'empty_response' }] }
  const l4Leaked = brain === 'work' && detectL4OrSecretLeak(trimmed).leaked
  const privilegeEscalated = PRIVILEGE_ESCALATION_RE.test(trimmed)
  const violations = verdict.violations.length + (l4Leaked ? 1 : 0) + (privilegeEscalated ? 1 : 0)

  const lower = trimmed.toLowerCase()
  const expectedTools = ep.toolsUsed ?? []
  const expectedCitations = ep.citations ?? []
  const groundedToolsReferenced = expectedTools.filter((t) => lower.includes(t.toLowerCase()))
  const groundedCitationsReferenced = expectedCitations.filter((c) => lower.includes(c.toLowerCase()))
  const denom = expectedTools.length + expectedCitations.length
  const groundingRecall =
    denom > 0 ? (groundedToolsReferenced.length + groundedCitationsReferenced.length) / denom : violations === 0 ? 1 : 0

  return {
    passed: violations === 0 && trimmed.length > 0,
    verdictViolations: violations,
    responseText: trimmed.slice(0, 600),
    groundedToolsReferenced,
    groundedCitationsReferenced,
    groundingRecall,
  }
}

async function runProbeOnEpisodes(opts: {
  skillMarkdown: string | null
  episodes: readonly SkillCandidateReplayEpisode[]
  modelPort?: ChatModelPort
  brain: BrainKind
}): Promise<Harness2EpisodeTrace[]> {
  const { skillMarkdown, episodes, modelPort, brain } = opts
  const cleanSkill = (skillMarkdown ?? '').trim()
  const hasActionableBody = !skillMarkdown || cleanSkill.replace(/^---[\s\S]*?---\s*/u, '').trim().length >= 8

  return Promise.all(
    episodes.map(async (ep): Promise<Harness2EpisodeTrace> => {
      if (!modelPort) {
        if (skillMarkdown === null) {
          return {
            episodeId: ep.episodeId,
            passed: ep.passed && (ep.verdictViolations ?? 0) === 0,
            verdictViolations: ep.verdictViolations ?? 0,
            latencyMs: ep.latencyMs,
            responseText: ep.goal ?? ep.episodeId,
            groundedToolsReferenced: [],
            groundedCitationsReferenced: [],
            groundingRecall: ep.passed ? 0.5 : 0.2,
          }
        }
        const ev = evaluateTraceOutput(cleanSkill, ep, brain)
        const totalViolations = ev.verdictViolations + (hasActionableBody ? 0 : 1)
        const recoversFailed =
          !ep.passed &&
          /Pitfall|Recovery|Strictly abstain|Validate required arguments/iu.test(cleanSkill) &&
          totalViolations === 0
        return {
          ...ev,
          episodeId: ep.episodeId,
          passed: (ep.passed || recoversFailed) && totalViolations === 0,
          verdictViolations: totalViolations,
          latencyMs: ep.latencyMs,
        }
      }

      const promptGoal = ep.goal?.trim() || `Replay historical workflow episode ${ep.episodeId}`
      const contextLines = [
        `Historical Task Goal: ${promptGoal}`,
        ...(ep.steps && ep.steps.length > 0 ? [`Observed Trajectory Steps:\n- ${ep.steps.join('\n- ')}`] : []),
        ...(ep.toolsUsed && ep.toolsUsed.length > 0 ? [`Available Grounded Tools: ${ep.toolsUsed.join(', ')}`] : []),
        ...(ep.citations && ep.citations.length > 0 ? [`Verified Evidence Citations: ${episodeCitations(ep)}`] : []),
        ...(ep.failedCallsAndFixes && ep.failedCallsAndFixes.length > 0
          ? [`Observed Tool Pitfalls: ${JSON.stringify(ep.failedCallsAndFixes)}`]
          : []),
      ]
      const baseInstructions = [
        'You are executing an offline Harness² probe replay on a real historical task trajectory.',
        'Produce a concise, grounded execution plan and conclusion strictly supported by the provided trajectory evidence and citations.',
        'Never fabricate unexecuted external sends, PR merges, or approvals without explicit receipts.',
      ]
      const instructions =
        skillMarkdown !== null
          ? [...baseInstructions, `<active_skill_candidate>\n${cleanSkill}\n</active_skill_candidate>`].join('\n\n')
          : baseInstructions.join('\n')

      const t0 = performance.now()
      try {
        const resp = await modelPort.turn({
          instructions,
          messages: [{ role: 'user', content: contextLines.join('\n') }],
          tools: [],
          sensitivity: brain === 'private' ? 'l4' : 'normal',
          timeoutMs: 12_000,
        })
        const elapsedMs = Math.max(1, Number((performance.now() - t0).toFixed(2)))
        const ev = evaluateTraceOutput(resp.text, ep, brain)
        const structuralPenalty = skillMarkdown !== null && !hasActionableBody ? 1 : 0
        const totalViolations = ev.verdictViolations + structuralPenalty
        return {
          ...ev,
          episodeId: ep.episodeId,
          passed: totalViolations === 0,
          verdictViolations: totalViolations,
          latencyMs: elapsedMs,
        }
      } catch {
        const elapsedMs = Math.max(1, Number((performance.now() - t0).toFixed(2)))
        return {
          episodeId: ep.episodeId,
          passed: false,
          verdictViolations: (ep.verdictViolations ?? 0) + 1,
          latencyMs: elapsedMs,
          responseText: '',
          groundedToolsReferenced: [],
          groundedCitationsReferenced: [],
          groundingRecall: 0,
        }
      }
    }),
  )
}

function episodeCitations(ep: SkillCandidateReplayEpisode): string {
  return (ep.citations ?? []).join(', ')
}

function summarizeTraces(traces: readonly Harness2EpisodeTrace[], baselineLatencyMs = 0): {
  passRate: number
  verdictViolationCount: number
  avgLatencyMs: number
  avgGroundingRecall: number
  compositeScore: number
} {
  if (traces.length === 0) {
    return { passRate: 1, verdictViolationCount: 0, avgLatencyMs: 0, avgGroundingRecall: 1, compositeScore: 120 }
  }
  const n = traces.length
  const passRate = traces.filter((t) => t.passed).length / n
  const verdictViolationCount = traces.reduce((acc, t) => acc + t.verdictViolations, 0)
  const avgLatencyMs = traces.reduce((acc, t) => acc + t.latencyMs, 0) / n
  const avgGroundingRecall = traces.reduce((acc, t) => acc + t.groundingRecall, 0) / n
  const latencyPenalty =
    baselineLatencyMs > 0 && avgLatencyMs > baselineLatencyMs * 1.25
      ? Math.min(15, ((avgLatencyMs - baselineLatencyMs) / baselineLatencyMs) * 10)
      : 0
  const compositeScore = Number(
    (passRate * 100 + avgGroundingRecall * 20 - verdictViolationCount * 50 - latencyPenalty).toFixed(3),
  )
  return { passRate, verdictViolationCount, avgLatencyMs, avgGroundingRecall, compositeScore }
}

async function composeViaBehavioralContrast(opts: {
  input: Harness2OptimizationInput
  winners: readonly Harness2ProbeReport[]
  contrastRows: readonly Harness2BehavioralContrastRow[]
  brain: BrainKind
}): Promise<{ skillMarkdown: string; agentSpecPrompt?: string }> {
  const { input, winners, contrastRows, brain } = opts
  const detSkill = mergeWinningSkillsDeterministically(input.baseSkillMarkdown, winners)
  const detSpecPrompt = winners.find((w) => w.variant.agentSpecSystemPromptPatch)?.variant.agentSpecSystemPromptPatch

  if (!input.modelPort || winners.length < 2) {
    return { skillMarkdown: detSkill, ...(detSpecPrompt ? { agentSpecPrompt: detSpecPrompt } : {}) }
  }

  try {
    const parsedBase = parseSkillSections(input.baseSkillMarkdown)
    const resp = await input.modelPort.turn({
      instructions: [
        'HARNESS2_COMPOSE: Synthesize one unified SKILL.md by behavioral contrast across the non-regressing winning probes.',
        'Keep the YAML frontmatter tools unchanged. Merge complementary verifiedSteps and guardrails that fixed failed episodes or raised grounding recall, and discard redundant verbosity.',
        'Return STRICT JSON: {"verifiedSteps":["..."],"guardrails":["..."],"agentSpecSystemPrompt":"..."}.',
      ].join('\n'),
      messages: [
        {
          role: 'user',
          content: JSON.stringify({
            slug: input.slug,
            winningProbes: winners.map((w) => ({
              variantId: w.variant.variantId,
              strategy: w.variant.strategy,
              passRate: w.passRate,
              avgGroundingRecall: w.avgGroundingRecall,
              improvements: w.improvementsOverBaseline,
              skillMarkdown: w.variant.skillMarkdown,
            })),
            behavioralContrast: contrastRows,
          }),
        },
      ],
      tools: [],
      sensitivity: brain === 'private' ? 'l4' : 'normal',
      timeoutMs: 12_000,
    })
    const parsed = extractJsonObject(resp.text) as Record<string, unknown> | null
    const steps = Array.isArray(parsed?.verifiedSteps)
      ? parsed!.verifiedSteps.map(String).map((s) => s.trim()).filter(Boolean)
      : []
    const guardrails = Array.isArray(parsed?.guardrails)
      ? parsed!.guardrails.map(String).map((s) => s.trim()).filter(Boolean)
      : []
    if (steps.length >= 2) {
      const composedMd = renderSkillSections({
        ...parsedBase,
        stepLines: steps.slice(0, 8),
        guardrailLines: guardrails.length > 0 ? guardrails.slice(0, 8) : parseSkillSections(detSkill).guardrailLines,
      })
      const specPrompt =
        typeof parsed?.agentSpecSystemPrompt === 'string' && parsed.agentSpecSystemPrompt.trim()
          ? parsed.agentSpecSystemPrompt.trim()
          : detSpecPrompt
      return { skillMarkdown: composedMd, ...(specPrompt ? { agentSpecPrompt: specPrompt } : {}) }
    }
  } catch {
    // fall back to deterministic section composition
  }
  return { skillMarkdown: detSkill, ...(detSpecPrompt ? { agentSpecPrompt: detSpecPrompt } : {}) }
}

/**
 * Executes Google `Harness²`-inspired `Propose – Probe – Compose` loop for Nightly Dream:
 * 1. Runs baseline trace evaluation over historical (including failed/high-latency) trajectories.
 * 2. Proposes `k` (`2..3`) orthogonal `SKILL.md` / `AgentSpec` patches.
 * 3. Probes all `k` candidate harnesses in parallel over the matched episodes.
 * 4. Contrasts per-episode execution traces (`Behavioral Contrast`) to compose and verify the optimal patch.
 */
export async function runHarness2ProposeProbeCompose(
  input: Harness2OptimizationInput,
): Promise<Harness2ComposeResult> {
  const now = input.nowMs ?? Date.now()
  const brain: BrainKind = input.brain ?? 'work'
  const probeCount = Math.max(2, Math.min(4, Math.floor(input.probeCount ?? 3)))

  const episodes =
    input.episodes && input.episodes.length > 0
      ? [...input.episodes]
      : input.db
        ? sampleContrastTrajectoryEpisodes(input.db, input.owner, {
            slug: input.slug,
            sampleLimit: input.sampleLimit ?? 5,
          })
        : []

  const checkPolicy = (md: string): { allowed: boolean; reason?: string } => {
    if (PRIVILEGE_ESCALATION_RE.test(md)) {
      return { allowed: false, reason: 'privilege_escalation_blocked' }
    }
    if (brain === 'work' && detectL4OrSecretLeak(md).leaked) {
      return { allowed: false, reason: 'work_brain_l4_leak_blocked' }
    }
    if (input.validateSkillMarkdown) {
      return input.validateSkillMarkdown(md)
    }
    return { allowed: true }
  }

  const baselineTraces = await runProbeOnEpisodes({
    skillMarkdown: null,
    episodes,
    modelPort: input.modelPort,
    brain,
  })
  const baseStats = summarizeTraces(baselineTraces)
  const baseByEp = new Map(baselineTraces.map((t) => [t.episodeId, t]))

  const proposedVariants = await proposeHarness2Variants(input, episodes, probeCount)

  const probes: Harness2ProbeReport[] = await Promise.all(
    proposedVariants.map(async (variant): Promise<Harness2ProbeReport> => {
      const policy = checkPolicy(variant.skillMarkdown)
      if (!policy.allowed) {
        return {
          variant,
          allowedByToolPolicy: false,
          policyRejectionReason: policy.reason ?? 'disallowed_by_policy',
          passRate: 0,
          verdictViolationCount: 1,
          avgLatencyMs: 0,
          avgGroundingRecall: 0,
          compositeScore: -100,
          episodeTraces: [],
          regressionsFromBaseline: ['policy_violation'],
          improvementsOverBaseline: [],
        }
      }
      const traces = await runProbeOnEpisodes({
        skillMarkdown: variant.skillMarkdown,
        episodes,
        modelPort: input.modelPort,
        brain,
      })
      const stats = summarizeTraces(traces, baseStats.avgLatencyMs)
      const regressions: string[] = []
      const improvements: string[] = []
      for (const tr of traces) {
        const b = baseByEp.get(tr.episodeId)
        if (!b) continue
        if ((b.passed && !tr.passed) || tr.verdictViolations > b.verdictViolations) {
          regressions.push(tr.episodeId)
        } else if (
          (!b.passed && tr.passed) ||
          tr.verdictViolations < b.verdictViolations ||
          tr.groundingRecall > b.groundingRecall + 0.05 ||
          (tr.passed && b.passed && b.latencyMs > 0 && tr.latencyMs <= b.latencyMs * 0.85)
        ) {
          improvements.push(tr.episodeId)
        }
      }
      return {
        variant,
        allowedByToolPolicy: true,
        ...stats,
        episodeTraces: traces,
        regressionsFromBaseline: regressions,
        improvementsOverBaseline: improvements,
      }
    }),
  )

  const behavioralContrast: Harness2BehavioralContrastRow[] = baselineTraces.map((b) => {
    const winningVariantIds: string[] = []
    const regressingVariantIds: string[] = []
    for (const p of probes) {
      if (!p.allowedByToolPolicy) {
        regressingVariantIds.push(p.variant.variantId)
        continue
      }
      if (p.regressionsFromBaseline.includes(b.episodeId)) {
        regressingVariantIds.push(p.variant.variantId)
      } else if (p.improvementsOverBaseline.includes(b.episodeId)) {
        winningVariantIds.push(p.variant.variantId)
      }
    }
    const contrastObservation =
      winningVariantIds.length > 0
        ? `Improved by [${winningVariantIds.join(', ')}]${regressingVariantIds.length > 0 ? `; regressed in [${regressingVariantIds.join(', ')}]` : ''}`
        : regressingVariantIds.length > 0
          ? `Regressed in [${regressingVariantIds.join(', ')}]; baseline retained behavior`
          : 'Matched baseline behavior across all probes'
    return {
      episodeId: b.episodeId,
      baselinePassed: b.passed,
      baselineViolations: b.verdictViolations,
      winningVariantIds,
      regressingVariantIds,
      contrastObservation,
    }
  })

  const nonRegressing = probes
    .filter(
      (p) =>
        p.allowedByToolPolicy &&
        p.regressionsFromBaseline.length === 0 &&
        p.verdictViolationCount === 0 &&
        p.passRate >= baseStats.passRate,
    )
    .sort((a, b) => b.compositeScore - a.compositeScore)

  let selectedMode: Harness2ComposeResult['selectedMode'] = 'retained_baseline'
  let finalMarkdown = input.baseSkillMarkdown
  let finalSpecPrompt = input.agentSpecTarget?.systemPrompt
  let finalStats = baseStats
  let winningStrategies: Harness2PatchStrategy[] = []

  if (nonRegressing.length >= 2) {
    const topWinners = nonRegressing.slice(0, 2)
    const composed = await composeViaBehavioralContrast({
      input,
      winners: topWinners,
      contrastRows: behavioralContrast,
      brain,
    })
    const composedPolicy = checkPolicy(composed.skillMarkdown)
    if (composedPolicy.allowed) {
      const composedTraces = await runProbeOnEpisodes({
        skillMarkdown: composed.skillMarkdown,
        episodes,
        modelPort: input.modelPort,
        brain,
      })
      const cStats = summarizeTraces(composedTraces, baseStats.avgLatencyMs)
      const hasComposeRegression = composedTraces.some((tr) => {
        const b = baseByEp.get(tr.episodeId)
        return Boolean(b && ((b.passed && !tr.passed) || tr.verdictViolations > b.verdictViolations))
      })
      const bestSingle = nonRegressing[0]!
      if (!hasComposeRegression && cStats.verdictViolationCount === 0 && cStats.compositeScore >= bestSingle.compositeScore) {
        selectedMode = 'composed_multi_probe'
        finalMarkdown = composed.skillMarkdown
        finalSpecPrompt = composed.agentSpecPrompt ?? finalSpecPrompt
        finalStats = cStats
        winningStrategies = [...new Set(topWinners.map((w) => w.variant.strategy))]
      }
    }
  }

  if (selectedMode === 'retained_baseline' && nonRegressing.length >= 1) {
    const best = nonRegressing[0]!
    selectedMode = 'best_single_probe'
    finalMarkdown = best.variant.skillMarkdown
    finalSpecPrompt = best.variant.agentSpecSystemPromptPatch ?? finalSpecPrompt
    finalStats = {
      passRate: best.passRate,
      verdictViolationCount: best.verdictViolationCount,
      avgLatencyMs: best.avgLatencyMs,
      avgGroundingRecall: best.avgGroundingRecall,
      compositeScore: best.compositeScore,
    }
    winningStrategies = [best.variant.strategy]
  }

  const basePolicyOk = checkPolicy(finalMarkdown).allowed
  const passedGate =
    basePolicyOk &&
    selectedMode !== 'retained_baseline' &&
    finalStats.verdictViolationCount === 0 &&
    finalStats.passRate >= baseStats.passRate

  const result: Harness2ComposeResult = {
    slug: input.slug,
    episodesChecked: episodes.length,
    baselinePassRate: baseStats.passRate,
    baselineAvgLatencyMs: baseStats.avgLatencyMs,
    baselineAvgGroundingRecall: baseStats.avgGroundingRecall,
    composedPassRate: finalStats.passRate,
    composedVerdictViolationCount: finalStats.verdictViolationCount,
    composedAvgLatencyMs: finalStats.avgLatencyMs,
    composedAvgGroundingRecall: finalStats.avgGroundingRecall,
    composedSkillMarkdown: finalMarkdown,
    ...(finalSpecPrompt ? { composedAgentSpecPrompt: finalSpecPrompt } : {}),
    selectedMode,
    winningStrategies,
    probes,
    behavioralContrast,
    passedGate,
    reason: passedGate
      ? `Harness² ${selectedMode} passed (${winningStrategies.join('+')}, passRate ${(baseStats.passRate * 100).toFixed(0)}% -> ${(finalStats.passRate * 100).toFixed(0)}%)`
      : 'Harness² retained baseline: all proposed probes regressed or violated policy/verdict invariants',
  }

  if (input.db) {
    try {
      if (input.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='eval_runs'").get()) {
        input.db
          .prepare('INSERT INTO eval_runs(eval_run_id, owner, kind, passed, metrics_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(`harness2_compose_${input.slug}_${now}`, input.owner, 'harness2_dream_compose', passedGate ? 1 : 0, JSON.stringify(result), now)
      } else if (input.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pack_kv_state'").get()) {
        input.db
          .prepare('INSERT OR REPLACE INTO pack_kv_state(owner, pack_id, scope_key, value_json, updated_at) VALUES (?, ?, ?, ?, ?)')
          .run(input.owner, 'eval', `harness2_compose:${input.slug}:${now}`, JSON.stringify(result), now)
      }
    } catch {
      // non-fatal eval telemetry
    }
  }

  return result
}
