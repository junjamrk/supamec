import type { DatabaseSync } from 'node:sqlite'
import { parse as parseYaml } from 'yaml'
import type { ChatModelPort } from '../../ports.ts'
import { matchesAllowedToolPattern } from '../../skills/loader.ts'
import { isVerifiedTrajectory } from '../signals.ts'
import type { ClaimsStore, LearningSignalRecord } from '../claims-store.ts'
import { detectL4OrSecretLeak } from '../memfs.ts'
import type { BrainKind } from '../trust.ts'
import { SKILL_CANDIDATE_MIN_RUNS, type SkillCandidateResult } from './schemas.ts'
import { slugifySkillName, isNonSemanticPatternId, normalizeTrajectoryPatternSlug, normalizePatternSlugWithModel } from './pattern-slug.ts'
import { refineDistilledCandidatesWithHarness2 } from './harness2-distiller.ts'

// ---- `SKILL.md` Candidate Distillation ----

export interface SkillEvolutionGatePort {
  isSkillTombstoned(owner: string, slug: string, nowMs?: number): { tombstoned: boolean; tombstonedUntil?: number; ruleId?: string }
}

function isSkillTombstonedInStore(
  db: DatabaseSync, owner: string, slug: string, nowMs: number, port?: SkillEvolutionGatePort,
): boolean {
  if (port) return port.isSkillTombstoned(owner, slug, nowMs).tombstoned
  return !!db.prepare(`SELECT 1 FROM evolution_rules
    WHERE owner=? AND status='tombstoned' AND tombstoned_until>?
      AND (source_kind='skill_candidate' OR json_type(payload_json,'$.replayGeneration')='text')
      AND (scope_key=? OR json_extract(payload_json,'$.skillSlug')=?) LIMIT 1`)
    .get(owner, Math.trunc(nowMs), 'skill:' + slug, slug)
}

export type SkillDraft = SkillCandidateResult & { skillMarkdown: string }

interface TrajectoryEntry {
  signalId: string
  brain: BrainKind
  patternSlug: string
  title: string
  description: string
  steps: string[]
  toolsUsed: string[]
  guardrails: string[]
  createdAt: string
}

function formatFailedCallsGuardrails(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push(`Avoid pitfall: ${item.trim()}`)
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>
      const tool = typeof obj.tool === 'string' ? obj.tool.trim() : ''
      const err = typeof obj.error === 'string' ? obj.error.trim() : ''
      const fix = typeof obj.fix === 'string' ? obj.fix.trim() : ''
      if (err || fix) {
        out.push(`Pitfall${tool ? ` (${tool})` : ''}: ${err || 'error'}${fix ? ` -> Fix: ${fix}` : ''}`)
      }
    }
  }
  return out
}

export interface DistillSkillCandidatesOptions {
  claims: ClaimsStore
  trajectories?: readonly LearningSignalRecord[]
  owner: string
  brain?: BrainKind
  skillsDir?: string
  minSatisfiedRuns?: number
  db?: DatabaseSync
  nowMs?: number
  evolutionService?: SkillEvolutionGatePort
}

function buildDistilledSkillCandidates(
  opts: DistillSkillCandidatesOptions & { resolvedSlugBySignalId?: ReadonlyMap<string, string> },
): SkillDraft[] {
  const minRuns = Math.max(2, opts.minSatisfiedRuns ?? SKILL_CANDIDATE_MIN_RUNS)
  const signals = opts.trajectories ?? opts.claims.queryLearningSignals({
    owner: opts.owner,
    ...(opts.brain ? { brain: opts.brain } : {}),
    kind: 'harness_trajectory',
    limit: 500,
  })

  const grouped = new Map<string, TrajectoryEntry[]>()
  for (const sig of signals) {
    const p = (sig.payload && typeof sig.payload === 'object' ? sig.payload : {}) as Record<string, unknown>
    if (!isVerifiedTrajectory(p)) continue

    const rawSteps = Array.isArray(p.steps)
      ? p.steps.map(s => (typeof s === 'string' ? s.trim() : JSON.stringify(s))).filter(Boolean)
      : Array.isArray(p.toolsUsed)
        ? p.toolsUsed.map(s => String(s).trim()).filter(Boolean)
        : []
    const stepCount = typeof p.stepCount === 'number' ? p.stepCount : rawSteps.length
    if (rawSteps.length < 2 && stepCount < 2) continue

    const slug = opts.resolvedSlugBySignalId?.get(sig.signalId)
      ?? normalizeTrajectoryPatternSlug({
        patternSlug: p.patternSlug,
        taskPattern: p.taskPattern,
        taskCategory: p.taskCategory,
        goal: p.goal,
        summary: p.summary,
        scopeKey: sig.scopeKey,
        steps: rawSteps,
        toolsUsed: Array.isArray(p.toolsUsed) ? p.toolsUsed.map(String) : undefined,
      })
    if (!slug) continue

    const combinedText = `${slug}\n${String(p.description ?? p.goal ?? '')}\n${rawSteps.join('\n')}`
    if (sig.brain === 'work' && detectL4OrSecretLeak(combinedText).leaked) {
      continue
    }

    const explicitGuardrails = Array.isArray(p.guardrails) ? p.guardrails.map(g => String(g).trim()).filter(Boolean) : []
    const failedGuardrails = formatFailedCallsGuardrails(p.failedCallsAndFixes)
    const titleRaw = String(p.title ?? p.taskPattern ?? (typeof p.patternSlug === 'string' && !isNonSemanticPatternId(p.patternSlug) ? p.patternSlug : '') ?? p.goal ?? slug).trim()

    const toolsUsed = Array.isArray(p.toolsUsed) ? p.toolsUsed.map(t => String(t).trim()).filter(Boolean) : []
    const entry: TrajectoryEntry = {
      signalId: sig.signalId,
      brain: sig.brain,
      patternSlug: slug,
      title: titleRaw || slug,
      description: String(p.description ?? p.goal ?? `Repeatable multi-step workflow for ${slug}`).trim(),
      steps: rawSteps.length >= 2 ? rawSteps : [`Execute ${stepCount} verified steps for ${slug}`],
      toolsUsed,
      guardrails: [...new Set([...explicitGuardrails, ...failedGuardrails])],
      createdAt: sig.createdAt,
    }
    const list = grouped.get(slug) ?? []
    list.push(entry)
    grouped.set(slug, list)
  }

  const results: SkillDraft[] = []
  const nowIso = new Date(opts.nowMs ?? Date.now()).toISOString()

  for (const [slug, runs] of grouped.entries()) {
    if (runs.length < minRuns) continue
    const primary = runs[0]!
    const hasPrivate = runs.some(r => r.brain === 'private')
    const brain: BrainKind = hasPrivate ? 'private' : 'work'

    const mergedSteps: string[] = []
    const seenSteps = new Set<string>()
    for (const r of runs) {
      for (const s of r.steps) {
        if (!seenSteps.has(s)) {
          seenSteps.add(s)
          mergedSteps.push(s)
        }
      }
    }
    const guardrails = [...new Set(runs.flatMap(r => r.guardrails))]
    const mergedTools = [...new Set(runs.flatMap(r => r.toolsUsed))]
    const content = [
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
      `- Distilled from ${runs.length} verifier-confirmed multi-step \`harness_trajectory\` runs (\`${slug}\`).`,
      '',
      '## Verified Steps',
      ...mergedSteps.map((s, idx) => `${idx + 1}. ${s}`),
      '',
      '## Guardrails & Invariants',
      ...(guardrails.length > 0
        ? guardrails.map(g => `- ${g}`)
        : ['- Verify preconditions and respect sandbox/R3 outbound gates before executing side effects.']),
      '',
      '## Provenance',
      ...runs.slice(0, 10).map(r => `- \`${r.signalId}\` (${r.createdAt})`),
      '',
    ].join('\n')

    results.push({
      slug,
      state: 'proposed',
      skillMarkdown: content,
      runCount: runs.length,
      brain,
      title: primary.title,
    })
  }

  results.sort((a, b) => a.slug.localeCompare(b.slug))
  return results
}

// Trajectory prose can inform the dream summary. Only recorded decisions have a machine replay.
function summarizeDrafts(opts: DistillSkillCandidatesOptions, drafts: readonly SkillDraft[]): SkillCandidateResult[] {
  const { db, owner } = opts
  if (!db) return []
  const now = opts.nowMs ?? Date.now()
  const results: SkillCandidateResult[] = []
  for (const draft of drafts) {
    const { skillMarkdown, ...summary } = draft
    if (skillMarkdown.length > 48_000 || draft.brain === 'work' && detectL4OrSecretLeak(skillMarkdown).leaked ||
        isSkillTombstonedInStore(db, owner, draft.slug, now, opts.evolutionService)) continue
    results.push(summary)
  }
  return results
}

export function distillSkillCandidates(opts: DistillSkillCandidatesOptions): SkillCandidateResult[] {
  return summarizeDrafts(opts, buildDistilledSkillCandidates(opts))
}

export interface SkillToolRegistryLike {
  list(): ReadonlyArray<{ name: string; readOnly: boolean; category?: string }>
}

export async function distillSkillCandidatesAsync(opts: DistillSkillCandidatesOptions & {
  triageModel?: ChatModelPort
  toolRegistry?: SkillToolRegistryLike
  enableHarness2Compose?: boolean
  harness2ProbeCount?: number
  agentSpecTarget?: { role: string; systemPrompt: string }
}): Promise<SkillCandidateResult[]> {
  let candidates: SkillDraft[]
  let resolvedSlugBySignalId: Map<string, string> | undefined
  if (!opts.triageModel) {
    candidates = buildDistilledSkillCandidates(opts)
  } else {
    const signals = opts.trajectories ?? opts.claims.queryLearningSignals({
      owner: opts.owner,
      ...(opts.brain ? { brain: opts.brain } : {}),
      kind: 'harness_trajectory',
      limit: 500,
    })
    resolvedSlugBySignalId = new Map<string, string>()
    for (const sig of signals) {
      const p = (sig.payload && typeof sig.payload === 'object' ? sig.payload : {}) as Record<string, unknown>
      const rawExplicit = typeof p.patternSlug === 'string' ? p.patternSlug.trim() : ''
      if (rawExplicit && !isNonSemanticPatternId(rawExplicit)) {
        resolvedSlugBySignalId.set(sig.signalId, slugifySkillName(rawExplicit))
        continue
      }
      const steps = Array.isArray(p.steps) ? p.steps.map(String) : []
      const normalized = await normalizePatternSlugWithModel(opts.triageModel, {
        goal: typeof p.goal === 'string' ? p.goal : undefined,
        taskCategory: typeof p.taskCategory === 'string' ? p.taskCategory : undefined,
        steps,
        summary: typeof p.summary === 'string' ? p.summary : undefined,
      })
      resolvedSlugBySignalId.set(sig.signalId, normalized)
    }
    candidates = buildDistilledSkillCandidates({
      ...opts,
      resolvedSlugBySignalId,
    })
  }

  if (opts.enableHarness2Compose) {
    const refined = await refineDistilledCandidatesWithHarness2({
      claims: opts.claims,
      trajectories: opts.trajectories,
      owner: opts.owner,
      brain: opts.brain,
      minRuns: opts.minSatisfiedRuns,
      db: opts.db,
      nowMs: opts.nowMs,
      modelPort: opts.triageModel,
      toolRegistry: opts.toolRegistry,
      evolutionService: opts.evolutionService,
      resolvedSlugBySignalId,
      existingCandidates: candidates,
      probeCount: opts.harness2ProbeCount,
      agentSpecTarget: opts.agentSpecTarget,
    })
    candidates = refined.candidates
  }

  return summarizeDrafts(opts, candidates)
}

export const SKILL_DISTILL_READONLY_TOOL_PATTERNS: readonly string[] = [
  'kb_*',
  'query_kb',
  'query_knowledge_base',
  'search_*',
  'read_*',
  'get_*',
  'list_*',
  'memory_search',
  'repo_search',
  'repo_map',
  'file_read',
  'git_status',
  'git_diff',
  'git_log',
  'code_*',
  'lcm_*',
  'wait',
  'voice_extract_open_loops',
]

export const SKILL_DISTILL_TOOL_ALLOWLIST: readonly string[] = [
  ...SKILL_DISTILL_READONLY_TOOL_PATTERNS,
  'harness_*',
  'task_*',
  'draft_*',
  'memory_*',
  'create_draft',
  'manage_memory',
  'write_knowledge_page',
  'file_edit',
  'apply_patch',
  'define_agent',
  'handoff_to_agent',
  'voice_ingest_transcript',
]

const FORBIDDEN_SKILL_PATTERNS_RE = /(?:^|\s)(?:rm\s+-rf|sudo\s+|curl\s+.*\|\s*(?:sh|bash)|eval\s*\()/iu

export interface DistilledSkillToolValidation {
  allowed: boolean
  declaredTools: string[]
  disallowedTools: string[]
  reason?: string
}

export function validateDistilledSkillTools(
  rawSkillContent: string,
  allowlist: readonly string[] = SKILL_DISTILL_TOOL_ALLOWLIST,
  toolRegistry?: SkillToolRegistryLike,
): DistilledSkillToolValidation {
  const dynamicSafeNames = new Set<string>()
  if (toolRegistry) {
    for (const t of toolRegistry.list()) {
      if (!/\b(?:sh|bash|zsh|shell|exec|eval|sudo|run_command|run_shell|spawn_shell)\b/iu.test(t.name)) {
        if (t.readOnly || t.category !== 'external_write') {
          dynamicSafeNames.add(t.name)
        }
      }
    }
  }
  const declaredTools: string[] = []
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(rawSkillContent)
  if (fmMatch) {
    try {
      const fm = parseYaml(fmMatch[1]!) as Record<string, unknown> | null
      const rawTools = fm?.['allowed-tools'] ?? fm?.allowedTools ?? fm?.tools
      if (typeof rawTools === 'string') {
        for (const item of rawTools.split(/[\s,]+/u).map(s => s.trim()).filter(Boolean)) {
          declaredTools.push(item)
        }
      } else if (Array.isArray(rawTools)) {
        for (const item of rawTools) {
          if (typeof item === 'string' && item.trim()) declaredTools.push(item.trim())
        }
      }
    } catch {
      return { allowed: false, declaredTools: [], disallowedTools: ['<invalid_yaml>'], reason: 'Invalid YAML frontmatter' }
    }
  }

  const disallowedTools: string[] = []
  const UNSAFE_INNER_ARG_RE = /\b(?:sh|bash|zsh|dash|fish|ksh|csh|tcsh|cmd|powershell|pwsh|shell|exec|eval|sudo|curl|wget|rm|chmod|chown|python|node|perl|ruby|run_command|run_shell|spawn_shell|child_process)\b|\*/iu
  for (const tool of declaredTools) {
    if (tool === '*' || tool.includes('(*)')) {
      disallowedTools.push(tool)
      continue
    }
    const parenIdx = tool.indexOf('(')
    const base = parenIdx >= 0 ? tool.slice(0, parenIdx).trim() : tool
    const ok = dynamicSafeNames.has(base) || allowlist.some(pattern => matchesAllowedToolPattern(base, pattern))
    if (!ok) {
      disallowedTools.push(tool)
      continue
    }
    if (parenIdx >= 0) {
      const closeIdx = tool.lastIndexOf(')')
      const inner = (closeIdx > parenIdx ? tool.slice(parenIdx + 1, closeIdx) : tool.slice(parenIdx + 1)).trim()
      if (!inner || UNSAFE_INNER_ARG_RE.test(inner)) {
        disallowedTools.push(tool)
        continue
      }
      if (/^[a-z_][a-z0-9_-]*$/iu.test(inner) && !allowlist.some(pattern => matchesAllowedToolPattern(inner, pattern))) {
        disallowedTools.push(tool)
      }
    }
  }
  if (FORBIDDEN_SKILL_PATTERNS_RE.test(rawSkillContent)) {
    disallowedTools.push('<unsafe_shell_directive>')
  }

  const uniqueDisallowed = [...new Set(disallowedTools)]
  return {
    allowed: uniqueDisallowed.length === 0,
    declaredTools: [...new Set(declaredTools)],
    disallowedTools: uniqueDisallowed,
    ...(uniqueDisallowed.length > 0 ? { reason: `Disallowed tools or unsafe directives: ${uniqueDisallowed.join(', ')}` } : {}),
  }
}
