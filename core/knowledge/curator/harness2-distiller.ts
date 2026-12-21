import type { DatabaseSync } from 'node:sqlite'
import type { ChatModelPort } from '../../ports.ts'
import {
  runHarness2ProposeProbeCompose,
  type Harness2ComposeResult,
  type SkillCandidateReplayEpisode,
} from '../../tools/eval/eval-harness-v3.ts'
import type { ClaimsStore, LearningSignalRecord } from '../claims-store.ts'
import { detectL4OrSecretLeak } from '../memfs.ts'
import type { BrainKind } from '../trust.ts'
import { SKILL_CANDIDATE_MIN_RUNS } from './schemas.ts'
import { isVerifiedTrajectory } from '../signals.ts'
import {
  SKILL_DISTILL_TOOL_ALLOWLIST,
  validateDistilledSkillTools,
  type SkillDraft,
  type SkillEvolutionGatePort,
  type SkillToolRegistryLike,
} from './skill-distiller.ts'
import { normalizeTrajectoryPatternSlug } from './pattern-slug.ts'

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
    guardrails: string[]
    isStruggling: boolean
    createdAt: string
  }

  const grouped = new Map<string, StrugglingRun[]>()
  for (const sig of signals) {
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
    const list = grouped.get(slug) ?? []
    list.push({
      signalId: sig.signalId,
      brain: sig.brain,
      title: String(p.title ?? p.goal ?? slug).trim() || slug,
      description: String(p.description ?? p.goal ?? `Recovery workflow for ${slug}`).trim(),
      steps: rawSteps.length >= 2 ? rawSteps : [`Execute ${stepCount} verified steps for ${slug}`],
      toolsUsed,
      guardrails: fixGuardrails,
      isStruggling: !verified || rawFixes.length > 0 || latencyMs >= 2_500,
      createdAt: sig.createdAt,
    })
    grouped.set(slug, list)
  }

  for (const [slug, runs] of grouped.entries()) {
    if (runs.length < minRuns || !runs.some((r) => r.isStruggling)) continue
    if (opts.evolutionService?.isSkillTombstoned(opts.owner, slug, now).tombstoned) continue

    const primary = runs[0]!
    const brain: BrainKind = runs.some((r) => r.brain === 'private') ? 'private' : 'work'
    const mergedSteps = [...new Set(runs.flatMap((r) => r.steps))]
    const mergedTools = [...new Set(runs.flatMap((r) => r.toolsUsed))]
    const guardrails = [...new Set(runs.flatMap((r) => r.guardrails))]
    const draftMd = [
      '---',
      `name: ${slug}`,
      `description: ${JSON.stringify(primary.description)}`,
      ...(mergedTools.length > 0 ? [`allowed-tools: ${JSON.stringify(mergedTools.join(' '))}`] : []),
      'status: candidate',
      `brain: ${brain}`,
      `source_runs: ${runs.length}`,
      `generated_at: ${nowIso}`,
      '---',
      '',
      `# ${primary.title}`,
      '',
      '## Trigger Pattern',
      `- Distilled from ${runs.length} daytime trajectory runs (including struggling/high-latency episodes) for \`${slug}\`.`,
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
      ...runs.slice(0, 10).map((r) => `- \`${r.signalId}\` (${r.createdAt})`),
      '',
    ].join('\n')

    if (!validateDistilledSkillTools(draftMd, SKILL_DISTILL_TOOL_ALLOWLIST, opts.toolRegistry).allowed) {
      continue
    }
    candidateBySlug.set(slug, {
      slug,
      state: 'proposed',
      skillMarkdown: draftMd,
      runCount: runs.length,
      brain,
      title: primary.title,
    })
  }

  const composeReports = new Map<string, Harness2ComposeResult>()
  const allCandidates = [...candidateBySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug))

  for (const cand of allCandidates) {
    const composeRes = await runHarness2ProposeProbeCompose({
      db: opts.db,
      owner: opts.owner,
      slug: cand.slug,
      baseSkillMarkdown: cand.skillMarkdown,
      ...(opts.agentSpecTarget ? { agentSpecTarget: opts.agentSpecTarget } : {}),
      brain: cand.brain,
      modelPort: opts.modelPort,
      ...(opts.episodesOverride ? { episodes: opts.episodesOverride } : {}),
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
