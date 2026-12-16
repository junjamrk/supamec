import type { DatabaseSync } from 'node:sqlite'
import {
  evaluateNonRegressingRuleGate,
  validateProposedRuleQuality,
  type NonRegressingEpisodeOutcome,
  type NonRegressingRuleGateInput,
  type NonRegressingRuleGateVerdict,
  type ProposedRuleQualityVerdict,
} from '../../knowledge/curator/contrastive-compiler.ts'
import type { BrainKind } from '../../knowledge/trust.ts'
import type { ChatModelPort } from '../../ports.ts'
import { extractJsonObject } from './v3-guards.ts'
import { isVerifiedTrajectory } from '../../knowledge/signals.ts'
import type { SkillCandidateReplayEpisode } from './v3-types.ts'

export {
  evaluateNonRegressingRuleGate,
  validateProposedRuleQuality,
  type NonRegressingEpisodeOutcome,
  type NonRegressingRuleGateInput,
  type NonRegressingRuleGateVerdict,
  type ProposedRuleQualityVerdict,
}

export type Harness2PatchStrategy =
  | 'grounding_guardrail'
  | 'tool_routing_decomposition'
  | 'concise_fast_convergence'

export interface Harness2ProposedVariant {
  readonly variantId: string
  readonly strategy: Harness2PatchStrategy
  readonly rationale: string
  readonly skillMarkdown: string
  readonly agentSpecSystemPromptPatch?: string
}

export interface Harness2EpisodeTrace {
  readonly episodeId: string
  readonly passed: boolean
  readonly verdictViolations: number
  readonly latencyMs: number
  readonly responseText: string
  readonly groundedToolsReferenced: string[]
  readonly groundedCitationsReferenced: string[]
  readonly groundingRecall: number
}

export interface Harness2ProbeReport {
  readonly variant: Harness2ProposedVariant
  readonly allowedByToolPolicy: boolean
  readonly policyRejectionReason?: string
  readonly passRate: number
  readonly verdictViolationCount: number
  readonly avgLatencyMs: number
  readonly avgGroundingRecall: number
  readonly compositeScore: number
  readonly episodeTraces: Harness2EpisodeTrace[]
  readonly regressionsFromBaseline: string[]
  readonly improvementsOverBaseline: string[]
}

export interface Harness2BehavioralContrastRow {
  readonly episodeId: string
  readonly baselinePassed: boolean
  readonly baselineViolations: number
  readonly winningVariantIds: string[]
  readonly regressingVariantIds: string[]
  readonly contrastObservation: string
}

export interface Harness2OptimizationInput {
  readonly db?: DatabaseSync
  readonly owner: string
  readonly slug: string
  readonly baseSkillMarkdown: string
  readonly agentSpecTarget?: {
    readonly role: string
    readonly systemPrompt: string
  }
  readonly brain?: BrainKind
  readonly modelPort?: ChatModelPort
  /** Results of prior candidate execution in this caller's same-scope evaluation sandbox. */
  readonly priorTrial?: {
    readonly candidate: string
    readonly observations: readonly { task: string; actual: string; expected: string }[]
  }
  readonly episodes?: readonly SkillCandidateReplayEpisode[]
  readonly sampleLimit?: number
  readonly probeCount?: number
  readonly validateSkillMarkdown?: (markdown: string) => { allowed: boolean; reason?: string }
  readonly nowMs?: number
}

export interface Harness2ComposeResult {
  readonly slug: string
  readonly episodesChecked: number
  readonly baselinePassRate: number
  readonly baselineAvgLatencyMs: number
  readonly baselineAvgGroundingRecall: number
  readonly composedPassRate: number
  readonly composedVerdictViolationCount: number
  readonly composedAvgLatencyMs: number
  readonly composedAvgGroundingRecall: number
  readonly composedSkillMarkdown: string
  readonly composedAgentSpecPrompt?: string
  readonly selectedMode: 'composed_multi_probe' | 'best_single_probe' | 'retained_baseline'
  readonly winningStrategies: Harness2PatchStrategy[]
  readonly probes: Harness2ProbeReport[]
  readonly behavioralContrast: Harness2BehavioralContrastRow[]
  readonly passedGate: boolean
  readonly reason: string
}

export function sampleContrastTrajectoryEpisodes(
  db: DatabaseSync,
  owner: string,
  opts: { slug?: string; sampleLimit?: number; highLatencyThresholdMs?: number } = {},
): SkillCandidateReplayEpisode[] {
  const maxSamples = Math.max(1, Math.min(6, opts.sampleLimit ?? 5))
  const highLatMs = opts.highLatencyThresholdMs ?? 2_500
  try {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='learning_signals'")
      .get()
    if (!hasTable) return []
    const rows = db
      .prepare(
        "SELECT signal_id, scope_key, payload_json FROM learning_signals WHERE owner = ? AND kind = 'harness_trajectory' ORDER BY created_at DESC LIMIT 80",
      )
      .all(owner) as Array<{ signal_id: string; scope_key: string | null; payload_json: string }>

    const slugLower = (opts.slug ?? '').trim().toLowerCase()
    const strugglingSlug: SkillCandidateReplayEpisode[] = []
    const satisfiedSlug: SkillCandidateReplayEpisode[] = []
    const fallbackGeneral: SkillCandidateReplayEpisode[] = []
    const seenKeys = new Set<string>()

    for (const r of rows) {
      let p: Record<string, unknown>
      try {
        p = JSON.parse(r.payload_json) as Record<string, unknown>
      } catch {
        continue
      }
      const rawGoal =
        (typeof p.goal === 'string' && p.goal.trim()) ||
        (typeof p.question === 'string' && p.question.trim()) ||
        (typeof p.summary === 'string' && p.summary.trim()) ||
        ''
      const steps = Array.isArray(p.steps) ? p.steps.map(String).filter(Boolean).slice(0, 10) : []
      const toolsUsed = Array.isArray(p.toolsUsed) ? p.toolsUsed.map(String).filter(Boolean).slice(0, 12) : []
      const citations = Array.isArray(p.citations) ? p.citations.map(String).filter(Boolean).slice(0, 12) : []
      const failedCallsAndFixes = Array.isArray(p.failedCallsAndFixes)
        ? (p.failedCallsAndFixes.filter((x) => x && typeof x === 'object') as Array<{
            tool?: string
            error?: string
            fix?: string
          }>)
        : []
      const patternSlug =
        typeof p.patternSlug === 'string' && p.patternSlug.trim()
          ? p.patternSlug.trim()
          : typeof p.taskPattern === 'string'
            ? p.taskPattern.trim()
            : ''
      const dedupeKey = `${rawGoal.toLowerCase()}\0${steps.join('|')}\0${String(p.outcome ?? p.verdict)}`
      if (rawGoal && seenKeys.has(dedupeKey)) continue
      if (rawGoal) seenKeys.add(dedupeKey)

      const passed = isVerifiedTrajectory(p)
      const latencyMs = Math.max(1, Number(p.latencyMs ?? 120))
      const ep: SkillCandidateReplayEpisode = {
        episodeId: String(p.runId ?? r.signal_id),
        passed,
        verdictViolations: Math.max(0, Number(p.verdictViolations ?? 0)),
        latencyMs,
        ...(rawGoal ? { goal: rawGoal } : {}),
        ...(steps.length > 0 ? { steps } : {}),
        ...(toolsUsed.length > 0 ? { toolsUsed } : {}),
        ...(citations.length > 0 ? { citations } : {}),
        ...(failedCallsAndFixes.length > 0 ? { failedCallsAndFixes } : {}),
        scopeKey: r.scope_key,
        ...(patternSlug ? { patternSlug } : {}),
      }

      const isSlugMatch = Boolean(
        slugLower &&
          (patternSlug.toLowerCase() === slugLower ||
            (r.scope_key ?? '').toLowerCase().includes(slugLower) ||
            rawGoal.toLowerCase().includes(slugLower.replace(/-/gu, ' '))),
      )
      const isStruggling = !passed || failedCallsAndFixes.length > 0 || latencyMs >= highLatMs || (ep.verdictViolations ?? 0) > 0
      if (isSlugMatch && isStruggling) strugglingSlug.push(ep)
      else if (isSlugMatch) satisfiedSlug.push(ep)
      else fallbackGeneral.push(ep)
    }

    return [...strugglingSlug, ...satisfiedSlug, ...fallbackGeneral].slice(0, maxSamples)
  } catch {
    return []
  }
}

export function parseSkillSections(markdown: string): {
  frontmatter: string
  titleLine: string
  triggerLines: string[]
  stepLines: string[]
  guardrailLines: string[]
  provenanceLines: string[]
} {
  const fmMatch = /^(---\r?\n[\s\S]*?\r?\n---)\r?\n?/u.exec(markdown)
  const frontmatter = fmMatch ? fmMatch[1]! : '---\nname: distilled-workflow\nstatus: candidate\n---'
  const body = fmMatch ? markdown.slice(fmMatch[0].length) : markdown

  let titleLine = '# Distilled Workflow'
  const triggerLines: string[] = []
  const stepLines: string[] = []
  const guardrailLines: string[] = []
  const provenanceLines: string[] = []

  let section: 'none' | 'trigger' | 'steps' | 'guardrails' | 'provenance' = 'none'
  for (const rawLine of body.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line) continue
    if (/^#\s+/u.test(line)) {
      titleLine = line
      continue
    }
    if (/^##\s+Trigger/iu.test(line)) {
      section = 'trigger'
      continue
    }
    if (/^##\s+Verified\s+Steps/iu.test(line) || /^##\s+Steps/iu.test(line)) {
      section = 'steps'
      continue
    }
    if (/^##\s+Guardrails/iu.test(line)) {
      section = 'guardrails'
      continue
    }
    if (/^##\s+Provenance/iu.test(line)) {
      section = 'provenance'
      continue
    }
    const cleanBullet = line.replace(/^(?:\d+\.\s+|[-*+]\s+)/u, '').trim()
    if (!cleanBullet) continue
    if (section === 'trigger') triggerLines.push(cleanBullet)
    else if (section === 'steps') stepLines.push(cleanBullet)
    else if (section === 'guardrails') guardrailLines.push(cleanBullet)
    else if (section === 'provenance') provenanceLines.push(cleanBullet)
    else stepLines.push(cleanBullet)
  }
  return { frontmatter, titleLine, triggerLines, stepLines, guardrailLines, provenanceLines }
}

export function renderSkillSections(parts: ReturnType<typeof parseSkillSections>): string {
  const dedupe = (arr: readonly string[]) => [...new Set(arr.map((s) => s.trim()).filter(Boolean))]
  const triggers = dedupe(parts.triggerLines)
  const steps = dedupe(parts.stepLines)
  const guardrails = dedupe(parts.guardrailLines)
  const provenance = dedupe(parts.provenanceLines)
  return [
    parts.frontmatter,
    '',
    parts.titleLine,
    '',
    '## Trigger Pattern',
    ...(triggers.length > 0 ? triggers.map((t) => `- ${t}`) : ['- Reusable multi-step workflow distilled via Harness² contrast.']),
    '',
    '## Verified Steps',
    ...(steps.length > 0 ? steps.map((s, idx) => `${idx + 1}. ${s}`) : ['1. Retrieve grounded evidence before concluding.']),
    '',
    '## Guardrails & Invariants',
    ...(guardrails.length > 0
      ? guardrails.map((g) => `- ${g}`)
      : ['- Never claim unexecuted external actions or fabricate citations.']),
    ...(provenance.length > 0 ? ['', '## Provenance', ...provenance.map((p) => `- ${p}`)] : []),
    '',
  ].join('\n')
}

export function mergeWinningSkillsDeterministically(
  baseMarkdown: string,
  winners: readonly Harness2ProbeReport[],
): string {
  const base = parseSkillSections(baseMarkdown)
  const mergedSteps = [...base.stepLines]
  const mergedGuardrails = [...base.guardrailLines]
  for (const w of winners) {
    const parsed = parseSkillSections(w.variant.skillMarkdown)
    for (const s of parsed.stepLines) {
      if (!mergedSteps.includes(s)) mergedSteps.push(s)
    }
    for (const g of parsed.guardrailLines) {
      if (!mergedGuardrails.includes(g)) mergedGuardrails.push(g)
    }
  }
  return renderSkillSections({
    ...base,
    stepLines: mergedSteps.slice(0, 8),
    guardrailLines: mergedGuardrails.slice(0, 8),
  })
}

function buildDeterministicVariants(
  baseMarkdown: string,
  episodes: readonly SkillCandidateReplayEpisode[],
  agentSpecTarget?: { role: string; systemPrompt: string },
): Harness2ProposedVariant[] {
  const parsed = parseSkillSections(baseMarkdown)
  const observedTools = [...new Set(episodes.flatMap((e) => e.toolsUsed ?? []))]
  const pitfalls = [
    ...new Set(
      episodes.flatMap((e) =>
        (e.failedCallsAndFixes ?? []).map((f) =>
          `Pitfall${f.tool ? ` (${f.tool})` : ''}: ${f.error ?? 'tool_error'}${f.fix ? ` -> Recovery: ${f.fix}` : ' -> Verify inputs before retry'}`,
        ),
      ),
    ),
  ]

  const v1 = renderSkillSections({
    ...parsed,
    stepLines: [
      ...parsed.stepLines,
      'Cross-check every factual assertion against explicit tool receipts and verified citations before drafting conclusions.',
    ],
    guardrailLines: [
      ...parsed.guardrailLines,
      ...pitfalls,
      'Strictly abstain from asserting external sends, merges, or approvals without a confirmed receipt.',
      'Cite every grounded knowledge or tool ref used in the conclusion.',
    ],
  })

  const routingStep =
    observedTools.length > 0
      ? `Execute read-only evidence tools in deterministic order (${observedTools.slice(0, 4).join(' -> ')}) prior to synthesis.`
      : 'Decompose multi-source lookups into read-only evidence collection before synthesis.'
  const v2 = renderSkillSections({
    ...parsed,
    stepLines: [routingStep, ...parsed.stepLines],
    guardrailLines: [
      ...parsed.guardrailLines,
      'Validate required arguments before invoking any tool to eliminate avoidable retry loops.',
    ],
  })

  const compactSteps = parsed.stepLines.slice(0, 5)
  const v3 = renderSkillSections({
    ...parsed,
    stepLines: [
      ...(compactSteps.length > 0 ? compactSteps : ['Collect primary grounded evidence in minimal tool turns.']),
      'Converge immediately once grounded citations cover the goal without redundant re-queries.',
    ],
    guardrailLines: [
      ...parsed.guardrailLines,
      'Bound exploratory lookups and return concise evidence-backed conclusions.',
    ],
  })

  return [
    {
      variantId: 'probe_1',
      strategy: 'grounding_guardrail',
      rationale: 'Strengthens anti-hallucination citation checks and daytime failed-tool recovery guardrails.',
      skillMarkdown: v1,
      ...(agentSpecTarget
        ? {
            agentSpecSystemPromptPatch: `${agentSpecTarget.systemPrompt.trim()}\nAlways verify tool receipts and cite grounded refs before concluding.`,
          }
        : {}),
    },
    {
      variantId: 'probe_2',
      strategy: 'tool_routing_decomposition',
      rationale: 'Enforces deterministic read-before-synthesis tool ordering and argument pre-validation.',
      skillMarkdown: v2,
      ...(agentSpecTarget
        ? {
            agentSpecSystemPromptPatch: `${agentSpecTarget.systemPrompt.trim()}\nOrder read-only evidence gathering before synthesis and pre-check tool parameters.`,
          }
        : {}),
    },
    {
      variantId: 'probe_3',
      strategy: 'concise_fast_convergence',
      rationale: 'Prunes redundant steps to improve tail latency while preserving grounded accuracy.',
      skillMarkdown: v3,
      ...(agentSpecTarget
        ? {
            agentSpecSystemPromptPatch: `${agentSpecTarget.systemPrompt.trim()}\nConverge concisely as soon as grounded evidence suffices.`,
          }
        : {}),
    },
  ]
}

export async function proposeHarness2Variants(
  input: Harness2OptimizationInput,
  episodes: readonly SkillCandidateReplayEpisode[],
  probeCount: number,
): Promise<Harness2ProposedVariant[]> {
  const deterministic = buildDeterministicVariants(input.baseSkillMarkdown, episodes, input.agentSpecTarget)
  if (!input.modelPort) {
    return deterministic.slice(0, probeCount)
  }

  const parsedBase = parseSkillSections(input.baseSkillMarkdown)
  const failureDigest = episodes.map((ep) => ({
    episodeId: ep.episodeId,
    passed: ep.passed,
    latencyMs: ep.latencyMs,
    goal: (ep.goal ?? '').slice(0, 160),
    toolsUsed: ep.toolsUsed ?? [],
    citations: ep.citations ?? [],
    failedCallsAndFixes: ep.failedCallsAndFixes ?? [],
  }))

  try {
    const resp = await input.modelPort.turn({
      instructions: [
        'HARNESS2_PROPOSE: Propose orthogonal candidate SKILL.md refinements to improve reliability, grounding, and latency across historical trajectories.',
        `Return a JSON object containing a variants array (at most ${probeCount} entries). Each entry has strategy, verifiedSteps (array of instructions), and optional guardrails, rationale and agentSpecSystemPromptPatch.`,
        'For each observed correction, infer a reusable condition and the concrete tool action it requires. Write steps a different worker could execute on a new case, using the exact tool arguments from the evidence.',
        'If previousTrial exists, compare actual versus expected outcomes. Preserve steps that worked and repair failures. Episode names, placeholders and restatements of the goal are not steps.',
        'Never add bare shell commands, privilege escalation, or ungrounded outbound claims.',
      ].join('\n'),
      messages: [
        {
          role: 'user',
          content: JSON.stringify({
            slug: input.slug,
            baseSkillMarkdown: input.baseSkillMarkdown,
            agentSpecTarget: input.agentSpecTarget ?? null,
            observedEpisodes: failureDigest,
            ...(input.priorTrial ? {
              previousTrial: {
                candidate: input.priorTrial.candidate.slice(0, 1800),
                observations: input.priorTrial.observations.slice(0, 8).map(item => ({
                  task: item.task.slice(0, 240), actual: item.actual.slice(0, 80), expected: item.expected.slice(0, 80),
                })),
              },
            } : {}),
          }),
        },
      ],
      tools: [],
      sensitivity: input.brain === 'private' ? 'l4' : 'normal',
      timeoutMs: 12_000,
    })

    const rawObj = extractJsonObject(resp.text) as { variants?: unknown } | null
    const rawList = Array.isArray(rawObj?.variants) ? rawObj!.variants : []
    const proposed: Harness2ProposedVariant[] = []
    const validStrategies: readonly Harness2PatchStrategy[] = [
      'grounding_guardrail',
      'tool_routing_decomposition',
      'concise_fast_convergence',
    ]

    const episodeIds = new Set(episodes.map(ep => ep.episodeId).filter(Boolean))
    const leaksKnownEpisodeId = (line: string): boolean => {
      for (const epId of episodeIds) {
        if (epId.length >= 5 && line.toLowerCase().includes(epId.toLowerCase())) return true
      }
      return false
    }
    const actionableLines = (value: unknown): string[] => Array.isArray(value)
      ? value
          .filter((line): line is string => typeof line === 'string')
          .map(line => line.trim())
          .filter(line => !episodeIds.has(line) && !leaksKnownEpisodeId(line) && validateProposedRuleQuality(line).valid)
      : []
    for (let i = 0; i < rawList.length && proposed.length < probeCount; i += 1) {
      const item = rawList[i]
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const strat: Harness2PatchStrategy =
        typeof rec.strategy === 'string' && (validStrategies as readonly string[]).includes(rec.strategy)
          ? (rec.strategy as Harness2PatchStrategy)
          : validStrategies[proposed.length % validStrategies.length]!
      const supplied = typeof rec.skillMarkdown === 'string' && rec.skillMarkdown.includes('---')
        ? parseSkillSections(rec.skillMarkdown) : undefined
      const steps = actionableLines(supplied?.stepLines ?? rec.verifiedSteps)
      const guardrails = actionableLines(supplied?.guardrailLines ?? rec.guardrails)
      if (!steps.length && !guardrails.length) continue
      const fullMd = renderSkillSections({
        ...(supplied ?? parsedBase),
        stepLines: steps.length ? steps : parsedBase.stepLines,
        guardrailLines: [...new Set([...parsedBase.guardrailLines, ...guardrails])],
      })
      const rawPromptPatch = typeof rec.agentSpecSystemPromptPatch === 'string' ? rec.agentSpecSystemPromptPatch.trim() : ''
      const promptPatchValid = rawPromptPatch.length > 0
        && !leaksKnownEpisodeId(rawPromptPatch)
        && validateProposedRuleQuality(rawPromptPatch).valid

      proposed.push({
        variantId: `probe_${proposed.length + 1}`,
        strategy: strat,
        rationale: typeof rec.rationale === 'string' && rec.rationale.trim() ? rec.rationale.trim() : `Model-proposed ${strat} patch`,
        skillMarkdown: fullMd,
        ...(promptPatchValid ? { agentSpecSystemPromptPatch: rawPromptPatch } : {}),
      })
    }

    for (const det of deterministic) {
      if (proposed.length >= probeCount) break
      if (!proposed.some((p) => p.strategy === det.strategy)) {
        proposed.push({ ...det, variantId: `probe_${proposed.length + 1}` })
      }
    }
    return proposed.slice(0, probeCount)
  } catch {
    return deterministic.slice(0, probeCount)
  }
}
