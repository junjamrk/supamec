import type { DatabaseSync } from 'node:sqlite'
import { validateConversationalResponse } from '../contract/conversational.ts'
import type { ChatModelPort } from '../ports.ts'
import type { GroundingReceipt } from '../tools/registry.ts'
import type { ClaimsStore, LearningSignalRecord } from './claims-store.ts'
import { validateProposedRuleQuality } from './curator/contrastive-compiler.ts'
import { normalizeTrajectoryPatternSlug } from './curator/pattern-slug.ts'
import { PRIVILEGE_ESCALATION_RE, SKILL_CANDIDATE_MIN_RUNS } from './curator/schemas.ts'
import {
  SKILL_DISTILL_TOOL_ALLOWLIST,
  validateDistilledSkillTools,
  type SkillDraft,
  type SkillEvolutionGatePort,
  type SkillToolRegistryLike,
} from './curator/skill-distiller.ts'
import { detectL4OrSecretLeak } from './memfs.ts'
import { isVerifiedTrajectory } from './signals.ts'
import type { BrainKind } from './trust.ts'

export interface SkillCandidateReplayEpisode {
  episodeId: string
  passed: boolean
  verdictViolations?: number
  latencyMs: number
  goal?: string
  steps?: readonly string[]
  toolsUsed?: readonly string[]
  citations?: readonly string[]
  failedCallsAndFixes?: ReadonlyArray<{ tool?: string; error?: string; fix?: string }>
  scopeKey?: string | null
  patternSlug?: string
}

export function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed)
  const candidate = fenced?.[1]?.trim() || trimmed
  const first = candidate.indexOf('{')
  const last = candidate.lastIndexOf('}')
  if (first < 0 || last <= first) return null
  try {
    return JSON.parse(candidate.slice(first, last + 1))
  } catch {
    return null
  }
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

export interface RefineDistilledCandidatesWithHarness2Options {
  claims: ClaimsStore
  trajectories?: readonly LearningSignalRecord[]
  owner: string
  brain?: BrainKind
  minRuns?: number
  db?: DatabaseSync
  nowMs?: number
  modelPort?: ChatModelPort
  toolRegistry?: SkillToolRegistryLike
  evolutionService?: SkillEvolutionGatePort
  resolvedSlugBySignalId?: ReadonlyMap<string, string>
  existingCandidates: readonly SkillDraft[]
  episodesOverride?: readonly SkillCandidateReplayEpisode[]
  probeCount?: number
  agentSpecTarget?: { role: string; systemPrompt: string }
}

export interface RefineDistilledCandidatesWithHarness2Output {
  candidates: SkillDraft[]
  composeReports: Map<string, Harness2ComposeResult>
}

/**
 * Seeds recovery candidate `SKILL.md` drafts for daytime struggling (`failed` or high-latency `>= 2500ms`)
 * trajectory clusters that did not reach `minSatisfiedRuns` via verified runs only, then runs Google
 * `Harness²` `Propose – Probe – Compose` behavioral contrast across all candidate skills.
 */
export async function refineDistilledCandidatesWithHarness2(
  opts: RefineDistilledCandidatesWithHarness2Options,
): Promise<RefineDistilledCandidatesWithHarness2Output> {
  const minRuns = Math.max(2, opts.minRuns ?? SKILL_CANDIDATE_MIN_RUNS)
  const now = opts.nowMs ?? Date.now()
  const nowIso = new Date(now).toISOString()

  const candidateBySlug = new Map<string, SkillDraft>(
    opts.existingCandidates.map((c) => [c.slug, c]),
  )

  const signals = opts.trajectories ?? opts.claims.queryLearningSignals({
    owner: opts.owner,
    ...(opts.brain ? { brain: opts.brain } : {}),
    kind: 'harness_trajectory',
    limit: 500,
  })

  interface StrugglingRun {
    signalId: string
    brain: BrainKind
    title: string
    description: string
    steps: string[]
    toolsUsed: string[]
    citations: string[]
    failedCallsAndFixes: Array<{ tool?: string; error?: string; fix?: string }>
    latencyMs: number
    guardrails: string[]
    isStruggling: boolean
    createdAt: string
  }

  const grouped = new Map<string, StrugglingRun[]>()
  for (const sig of signals) {
    if (opts.brain && sig.brain !== opts.brain) continue
    const p = (sig.payload && typeof sig.payload === 'object' ? sig.payload : {}) as Record<string, unknown>
    const rawSteps = Array.isArray(p.steps)
      ? p.steps.map((s) => (typeof s === 'string' ? s.trim() : JSON.stringify(s))).filter(Boolean)
      : Array.isArray(p.toolsUsed)
        ? p.toolsUsed.map((s) => String(s).trim()).filter(Boolean)
        : []
    const stepCount = typeof p.stepCount === 'number' ? p.stepCount : rawSteps.length
    if (rawSteps.length < 2 && stepCount < 2) continue

    const slug =
      opts.resolvedSlugBySignalId?.get(sig.signalId) ??
      normalizeTrajectoryPatternSlug({
        patternSlug: p.patternSlug,
        taskPattern: p.taskPattern,
        taskCategory: p.taskCategory,
        goal: p.goal,
        summary: p.summary,
        scopeKey: sig.scopeKey,
        steps: rawSteps,
        toolsUsed: Array.isArray(p.toolsUsed) ? p.toolsUsed.map(String) : undefined,
      })
    if (!slug || candidateBySlug.has(slug)) continue

    const combinedText = `${slug}\n${String(p.description ?? p.goal ?? '')}\n${rawSteps.join('\n')}`
    if (sig.brain === 'work' && detectL4OrSecretLeak(combinedText).leaked) continue

    const verified = isVerifiedTrajectory(p)
    const latencyMs = Number(p.latencyMs ?? 0)
    const rawFixes = Array.isArray(p.failedCallsAndFixes) ? p.failedCallsAndFixes : []
    const fixGuardrails: string[] = []
    for (const item of rawFixes) {
      if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>
        const tool = typeof obj.tool === 'string' ? obj.tool.trim() : ''
        const err = typeof obj.error === 'string' ? obj.error.trim() : ''
        const fix = typeof obj.fix === 'string' ? obj.fix.trim() : ''
        if (err || fix) {
          fixGuardrails.push(`Pitfall${tool ? ` (${tool})` : ''}: ${err || 'error'}${fix ? ` -> Fix: ${fix}` : ''}`)
        }
      }
    }
    const toolsUsed = Array.isArray(p.toolsUsed) ? p.toolsUsed.map((t) => String(t).trim()).filter(Boolean) : []
    const citations = Array.isArray(p.citations) ? p.citations.map((c) => String(c).trim()).filter(Boolean).slice(0, 12) : []
    const failedCallsAndFixes = rawFixes.filter((x) => x && typeof x === 'object') as Array<{ tool?: string; error?: string; fix?: string }>
    const list = grouped.get(slug) ?? []
    list.push({
      signalId: sig.signalId,
      brain: sig.brain,
      title: String(p.title ?? p.goal ?? slug).trim() || slug,
      description: String(p.description ?? p.goal ?? `Recovery workflow for ${slug}`).trim(),
      steps: rawSteps.length >= 2 ? rawSteps : [`Execute ${stepCount} verified steps for ${slug}`],
      toolsUsed,
      citations,
      failedCallsAndFixes,
      latencyMs: Math.max(0, latencyMs || 0),
      guardrails: fixGuardrails,
      isStruggling: !verified || rawFixes.length > 0 || latencyMs >= 2_500,
      createdAt: sig.createdAt,
    })
    grouped.set(slug, list)
  }

  for (const [slug, rawRuns] of grouped.entries()) {
    if (rawRuns.length < minRuns || !rawRuns.some((r) => r.isStruggling)) continue
    if (opts.evolutionService?.isSkillTombstoned(opts.owner, slug, now).tombstoned) continue

    const runs = [...rawRuns].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.signalId.localeCompare(b.signalId))
    const brain: BrainKind = runs.some((r) => r.brain === 'private') ? 'private' : 'work'
    if (opts.brain && brain !== opts.brain) continue
    const sameBrainRuns = runs.filter(r => r.brain === brain)
    const trainCount = sameBrainRuns.length >= 8
      ? sameBrainRuns.length - 6
      : sameBrainRuns.length === 7
        ? 1
        : Math.max(1, Math.floor(sameBrainRuns.length / 2))
    const trainRuns = sameBrainRuns.slice(0, trainCount)
    if (trainRuns.length === 0) continue

    const primary = trainRuns[0]!
    const mergedSteps = [...new Set(trainRuns.flatMap((r) => r.steps))]
    const mergedTools = [...new Set(trainRuns.flatMap((r) => r.toolsUsed))]
    const guardrails = [...new Set(trainRuns.flatMap((r) => r.guardrails))]
    const draftMd = [
      '---',
      `name: ${slug}`,
      `description: ${JSON.stringify(primary.description)}`,
      ...(mergedTools.length > 0 ? [`allowed-tools: ${JSON.stringify(mergedTools.join(' '))}`] : []),
      'status: candidate',
      `brain: ${brain}`,
      `source_runs: ${trainRuns.length}`,
      `generated_at: ${nowIso}`,
      '---',
      '',
      `# ${primary.title}`,
      '',
      '## Trigger Pattern',
      `- Distilled from ${trainRuns.length} daytime training trajectory run(s) (including struggling/high-latency episodes) for \`${slug}\`.`,
      '',
      '## Verified Steps',
      ...mergedSteps.map((s, idx) => `${idx + 1}. ${s}`),
      '',
      '## Guardrails & Invariants',
      ...(guardrails.length > 0
        ? guardrails.map((g) => `- ${g}`)
        : ['- Verify preconditions and citations before concluding.']),
      '',
      '## Provenance',
      ...trainRuns.slice(0, 10).map((r) => `- \`${r.signalId}\` (${r.createdAt})`),
      '',
    ].join('\n')

    if (!validateDistilledSkillTools(draftMd, SKILL_DISTILL_TOOL_ALLOWLIST, opts.toolRegistry).allowed) {
      continue
    }
    const trainEpisodes: SkillCandidateReplayEpisode[] = trainRuns.map(r => ({
      episodeId: r.signalId,
      goal: r.description,
      steps: r.steps,
      toolsUsed: r.toolsUsed,
      citations: r.citations,
      failedCallsAndFixes: r.failedCallsAndFixes,
      passed: !r.isStruggling,
      latencyMs: r.latencyMs,
      patternSlug: slug,
    }))
    candidateBySlug.set(slug, {
      slug,
      state: 'proposed',
      skillMarkdown: draftMd,
      trainEpisodes,
      runCount: sameBrainRuns.length,
      brain,
      title: primary.title,
    })
  }

  const composeReports = new Map<string, Harness2ComposeResult>()
  const allCandidates = [...candidateBySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug))

  for (const cand of allCandidates) {
    const rawEpisodes = opts.episodesOverride ?? cand.trainEpisodes ?? []
    const safeEpisodes = cand.brain === 'private'
      ? rawEpisodes
      : rawEpisodes.filter(ep => !detectL4OrSecretLeak(JSON.stringify(ep)).leaked)
    if (safeEpisodes.length === 0) continue

    const composeRes = await runHarness2ProposeProbeCompose({
      db: undefined,
      owner: opts.owner,
      slug: cand.slug,
      baseSkillMarkdown: cand.skillMarkdown,
      ...(opts.agentSpecTarget ? { agentSpecTarget: opts.agentSpecTarget } : {}),
      brain: cand.brain,
      modelPort: opts.modelPort,
      episodes: safeEpisodes,
      probeCount: opts.probeCount ?? 3,
      validateSkillMarkdown: (md) => {
        const check = validateDistilledSkillTools(md, SKILL_DISTILL_TOOL_ALLOWLIST, opts.toolRegistry)
        return { allowed: check.allowed, reason: check.reason }
      },
      nowMs: now,
    })
    composeReports.set(cand.slug, composeRes)
    if (composeRes.passedGate && composeRes.composedSkillMarkdown.trim()) {
      cand.skillMarkdown = composeRes.composedSkillMarkdown
    }
  }

  return {
    candidates: allCandidates,
    composeReports,
  }
}
