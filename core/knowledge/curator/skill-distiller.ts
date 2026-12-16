import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { parse as parseYaml } from 'yaml'
import type { ChatModelPort } from '../../ports.ts'
import { ensurePolicyAndChannelsSchema } from '../../outbound/intents.ts'
import { matchesAllowedToolPattern } from '../../skills/loader.ts'
import {
  runSkillPromotionGate,
  type SkillEpisodeRunner,
  type SkillSandboxCheck,
  type SkillPromotionGateResult,
  type SkillReplayEpisode,
} from '../../learning/skill-gate.ts'
import type { SkillCandidateReplayEpisode } from '../../tools/eval/eval-harness-v3.ts'
import { isVerifiedTrajectory } from '../signals.ts'
import { ClaimsStore } from '../claims-store.ts'
import { detectL4OrSecretLeak } from '../memfs.ts'
import type { BrainKind } from '../trust.ts'
import { SKILL_CANDIDATE_MIN_RUNS, type SkillCandidateResult } from './schemas.ts'
import { slugifySkillName, isNonSemanticPatternId, normalizeTrajectoryPatternSlug, normalizePatternSlugWithModel } from './pattern-slug.ts'
import { refineDistilledCandidatesWithHarness2 } from './harness2-distiller.ts'

// ---- `SKILL.md` Candidate Distillation ----

export interface SkillEvolutionGatePort {
  isSkillTombstoned(owner: string, slug: string, nowMs?: number): { tombstoned: boolean; tombstonedUntil?: number; ruleId?: string }
  registerSkillCandidate(opts: {
    owner: string; slug: string; scopeKey?: string; title: string; description: string
    candidatePath: string; targetPath: string; skillMarkdown: string; runCount: number
    episodes?: readonly SkillReplayEpisode[]; runEpisode?: SkillEpisodeRunner; nowMs?: number
  }): Promise<unknown>
}

function isSkillTombstonedInStore(
  db: DatabaseSync | undefined, owner: string, slug: string, nowMs: number, port?: SkillEvolutionGatePort,
): boolean {
  if (port?.isSkillTombstoned(owner, slug, nowMs).tombstoned) return true
  if (!db) return false
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='evolution_rules'").get()) return false
    const rows = db.prepare(
      "SELECT scope_key, payload_json FROM evolution_rules WHERE owner = ? AND source_kind = 'skill_candidate' AND status = 'tombstoned' AND tombstoned_until IS NOT NULL AND tombstoned_until > ?",
    ).all(owner, Math.trunc(nowMs)) as Array<{ scope_key: string; payload_json: string }>
    return rows.some((r) => {
      if (r.scope_key === `skill:${slug}`) return true
      try { return (JSON.parse(r.payload_json) as { skillSlug?: string }).skillSlug === slug } catch { return false }
    })
  } catch { return false }
}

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
  owner: string
  brain?: BrainKind
  skillsDir?: string
  stateDir?: string
  minSatisfiedRuns?: number
  db?: DatabaseSync
  nowMs?: number
  evolutionService?: SkillEvolutionGatePort
}

function buildDistilledSkillCandidates(
  opts: DistillSkillCandidatesOptions & { resolvedSlugBySignalId?: ReadonlyMap<string, string> },
): SkillCandidateResult[] {
  const skillsRoot = opts.skillsDir
    ?? (opts.stateDir ? join(opts.stateDir, 'skills') : join(homedir(), '.mec', 'skills'))
  const candidatesRoot = join(skillsRoot, 'candidates')
  const minRuns = Math.max(2, opts.minSatisfiedRuns ?? SKILL_CANDIDATE_MIN_RUNS)
  const signals = opts.claims.queryLearningSignals({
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

  const results: SkillCandidateResult[] = []
  const nowIso = new Date(opts.nowMs ?? Date.now()).toISOString()

  for (const [slug, runs] of grouped.entries()) {
    if (runs.length < minRuns) continue
    if (isSkillTombstonedInStore(opts.db, opts.owner, slug, opts.nowMs ?? Date.now(), opts.evolutionService)) continue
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
    const skillDir = join(candidatesRoot, slug)
    const skillPath = join(skillDir, 'SKILL.md')
    mkdirSync(skillDir, { recursive: true })

    const content = [
      '---',
      `name: ${slug}`,
      `description: ${primary.description.replace(/\r?\n/g, ' ')}`,
      ...(mergedTools.length > 0 ? [`allowed-tools: ${mergedTools.join(' ')}`] : []),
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

    writeFileSync(skillPath, content, 'utf8')
    if (opts.db) {
      try {
        ensurePolicyAndChannelsSchema(opts.db)
        const scopeKey = `skill:${slug}`
        const existingProp = opts.db.prepare(`
          SELECT 1 FROM learning_proposals
          WHERE owner = ? AND kind = 'skill_promote' AND scope_key = ? AND status IN ('open', 'accepted', 'dismissed')
        `).get(opts.owner, scopeKey)
        if (!existingProp) {
          opts.db.prepare(`
            INSERT INTO learning_proposals(proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at)
            VALUES (?, ?, 'skill_promote', ?, ?, 'open', ?, NULL)
          `).run(
            `prop_${randomUUID()}`,
            opts.owner,
            scopeKey,
            JSON.stringify({
              slug,
              title: primary.title,
              candidatePath: skillPath,
              targetPath: join(skillsRoot, slug, 'SKILL.md'),
              runCount: runs.length,
              brain,
            }),
            opts.nowMs ?? Date.now(),
          )
        }
      } catch {
        // learning_proposals optional
      }
    }
    results.push({
      slug,
      filePath: skillPath,
      runCount: runs.length,
      brain,
      title: primary.title,
    })
  }

  results.sort((a, b) => a.slug.localeCompare(b.slug))
  return results
}

/**
 * Distills draft `SKILL.md` candidates into `<skillsDir>/candidates/<slug>/SKILL.md`
 * (default `<stateDir>/skills/candidates/<slug>/SKILL.md` or `~/.mec/skills/candidates/<slug>/SKILL.md`)
 * whenever `learning_signals` (`harness_trajectory`) shows `>= 2` verifier-confirmed multi-step runs
 * clustered by semantic `patternSlug` (never by random UUID `runId`).
 */
export function distillSkillCandidates(opts: DistillSkillCandidatesOptions): SkillCandidateResult[] {
  return buildDistilledSkillCandidates(opts)
}

export interface SkillToolRegistryLike {
  list(): ReadonlyArray<{ name: string; readOnly: boolean; category?: string }>
}

export async function distillSkillCandidatesAsync(opts: DistillSkillCandidatesOptions & {
  triageModel?: ChatModelPort
  toolRegistry?: SkillToolRegistryLike
  autoPromoteReadOnly?: boolean
  probationOnly?: boolean
  enableHarness2Compose?: boolean
  harness2ProbeCount?: number
  agentSpecTarget?: { role: string; systemPrompt: string }
  scopeKey?: string
  /** Recorded tasks the candidate is replayed against, and the host runner that replays them. */
  episodes?: readonly SkillReplayEpisode[]
  runEpisode?: SkillEpisodeRunner
}): Promise<SkillCandidateResult[]> {
  let candidates: SkillCandidateResult[]
  let resolvedSlugBySignalId: Map<string, string> | undefined
  if (!opts.triageModel) {
    candidates = buildDistilledSkillCandidates(opts)
  } else {
    const signals = opts.claims.queryLearningSignals({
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
      owner: opts.owner,
      brain: opts.brain,
      skillsDir: opts.skillsDir,
      stateDir: opts.stateDir,
      minRuns: opts.minSatisfiedRuns,
      db: opts.db,
      nowMs: opts.nowMs,
      modelPort: opts.triageModel,
      toolRegistry: opts.toolRegistry,
      evolutionService: opts.evolutionService,
      resolvedSlugBySignalId,
      existingCandidates: candidates,
      ...(opts.episodes ? { episodesOverride: opts.episodes as readonly SkillCandidateReplayEpisode[] } : {}),
      probeCount: opts.harness2ProbeCount,
      agentSpecTarget: opts.agentSpecTarget,
    })
    candidates = refined.candidates
  }

  if (opts.evolutionService || opts.probationOnly) {
    const skillsRoot = opts.skillsDir ?? (opts.stateDir ? join(opts.stateDir, 'skills') : join(homedir(), '.mec', 'skills'))
    for (const cand of candidates) {
      if (!existsSync(cand.filePath)) continue
      const raw = readFileSync(cand.filePath, 'utf8')
      if (!validateDistilledSkillTools(raw, SKILL_DISTILL_TOOL_ALLOWLIST, opts.toolRegistry).allowed) continue
      if (opts.evolutionService) {
        await opts.evolutionService.registerSkillCandidate({
          owner: opts.owner, slug: cand.slug, scopeKey: opts.scopeKey ?? `skill:${cand.slug}`,
          title: cand.title, description: `Distilled workflow /${cand.slug} (${cand.runCount} runs)`,
          candidatePath: cand.filePath, targetPath: join(skillsRoot, cand.slug, 'SKILL.md'),
          skillMarkdown: raw, runCount: cand.runCount,
          ...(opts.episodes ? { episodes: opts.episodes } : {}),
          ...(opts.runEpisode ? { runEpisode: opts.runEpisode } : {}),
          nowMs: opts.nowMs,
        })
      }
    }
    return candidates
  }

  if (opts.autoPromoteReadOnly !== false) {
    const skillsRoot = opts.skillsDir
      ?? (opts.stateDir ? join(opts.stateDir, 'skills') : join(homedir(), '.mec', 'skills'))
    for (const cand of candidates) {
      if (!existsSync(cand.filePath)) continue
      const raw = readFileSync(cand.filePath, 'utf8')
      if (!isReadOnlyDistilledSkill(raw, opts.toolRegistry)) {
        // Contains write/draft/orchestration tools -> remains 'open' in learning_proposals for 1-click owner approval
        continue
      }
      await promoteSkillCandidateWithGate({
        db: opts.db,
        owner: opts.owner,
        slug: cand.slug,
        brain: cand.brain,
        candidatePath: cand.filePath,
        targetPath: join(skillsRoot, cand.slug, 'SKILL.md'),
        toolRegistry: opts.toolRegistry,
        ...(opts.episodes ? { episodes: opts.episodes } : {}),
        ...(opts.runEpisode ? { runEpisode: opts.runEpisode } : {}),
        nowMs: opts.nowMs,
      })
    }
  }

  return candidates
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

export function isReadOnlyDistilledSkill(
  rawSkillContent: string,
  toolRegistry?: SkillToolRegistryLike,
): boolean {
  const check = validateDistilledSkillTools(rawSkillContent, SKILL_DISTILL_TOOL_ALLOWLIST, toolRegistry)
  if (!check.allowed || check.declaredTools.length === 0) return false
  const registryMap = new Map<string, boolean>()
  if (toolRegistry) {
    for (const t of toolRegistry.list()) registryMap.set(t.name, t.readOnly)
  }
  return check.declaredTools.every((tool) => {
    const parenIdx = tool.indexOf('(')
    const base = parenIdx >= 0 ? tool.slice(0, parenIdx).trim() : tool
    const fromReg = registryMap.get(base)
    if (fromReg !== undefined) return fromReg === true
    return SKILL_DISTILL_READONLY_TOOL_PATTERNS.some((pat) => matchesAllowedToolPattern(base, pat))
  })
}

export interface PromoteSkillCandidateGateResult {
  promoted: boolean
  status: 'promoted' | 'rejected_tool_allowlist' | 'rejected_by_eval_gate' | 'rejected_tombstoned'
  disallowedTools?: string[]
  replayGate?: SkillPromotionGateResult
  targetPath?: string
  reason: string
}

function recordSkillGateDecision(params: {
  db?: DatabaseSync
  owner: string
  slug: string
  sqliteStatus: 'accepted' | 'dismissed'
  gateStatus: PromoteSkillCandidateGateResult['status']
  candidatePath: string
  targetPath: string
  reason: string
  disallowedTools?: string[]
  replayGate?: SkillPromotionGateResult
  nowMs: number
}): void {
  if (!params.db) return
  try {
    ensurePolicyAndChannelsSchema(params.db)
    const scopeKey = `skill:${params.slug}`
    const payload = JSON.stringify({
      slug: params.slug,
      candidatePath: params.candidatePath,
      targetPath: params.targetPath,
      gateStatus: params.gateStatus,
      reason: params.reason,
      ...(params.disallowedTools ? { disallowedTools: params.disallowedTools } : {}),
      ...(params.replayGate ? { replayGate: params.replayGate } : {}),
    })
    const existing = params.db.prepare(`
      SELECT proposal_id FROM learning_proposals
      WHERE owner = ? AND kind = 'skill_promote' AND scope_key = ?
      ORDER BY created_at DESC LIMIT 1
    `).get(params.owner, scopeKey) as { proposal_id?: string } | undefined
    if (existing?.proposal_id) {
      params.db.prepare(`
        UPDATE learning_proposals
        SET status = ?, payload_json = ?, resolved_at = ?
        WHERE proposal_id = ?
      `).run(params.sqliteStatus, payload, params.nowMs, existing.proposal_id)
    } else {
      params.db.prepare(`
        INSERT INTO learning_proposals(proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at)
        VALUES (?, ?, 'skill_promote', ?, ?, ?, ?, ?)
      `).run(`prop_${randomUUID()}`, params.owner, scopeKey, payload, params.sqliteStatus, params.nowMs, params.nowMs)
    }
  } catch { /* learning_proposals optional */ }
}

export async function promoteSkillCandidateWithGate(opts: {
  db?: DatabaseSync
  owner: string
  slug: string
  brain?: BrainKind
  candidatePath: string
  targetPath: string
  /** Recorded tasks to replay the candidate against. */
  episodes?: readonly SkillReplayEpisode[]
  /** Replays one recorded task with and without the candidate and returns host evidence. */
  runEpisode?: SkillEpisodeRunner
  sandboxProbe?: () => Promise<SkillSandboxCheck> | SkillSandboxCheck
  /**
   * `automatic` is the learner's own path and must clear the replay gate. `owner_confirmed`
   * is an explicit owner action, which still passes the tool allowlist and sandbox probe but
   * does not pretend to carry replay evidence.
   */
  trigger?: 'automatic' | 'owner_confirmed'
  allowlist?: readonly string[]
  toolRegistry?: SkillToolRegistryLike
  evolutionService?: SkillEvolutionGatePort
  nowMs?: number
}): Promise<PromoteSkillCandidateGateResult> {
  const nowMs = opts.nowMs ?? Date.now()
  if (!existsSync(opts.candidatePath)) {
    throw new Error(`Candidate skill file not found: ${opts.candidatePath}`)
  }
  if (isSkillTombstonedInStore(opts.db, opts.owner, opts.slug, nowMs, opts.evolutionService)) {
    return { promoted: false, status: 'rejected_tombstoned', reason: `Skill '${opts.slug}' is tombstoned (14d cooldown)` }
  }
  const content = readFileSync(opts.candidatePath, 'utf8')
  const toolCheck = validateDistilledSkillTools(content, opts.allowlist, opts.toolRegistry)
  if (!toolCheck.allowed) {
    const reason = toolCheck.reason ?? 'Tool allowlist rejected'
    recordSkillGateDecision({
      db: opts.db, owner: opts.owner, slug: opts.slug, sqliteStatus: 'dismissed',
      gateStatus: 'rejected_tool_allowlist', candidatePath: opts.candidatePath, targetPath: opts.targetPath,
      reason, disallowedTools: toolCheck.disallowedTools, nowMs,
    })
    return { promoted: false, status: 'rejected_tool_allowlist', disallowedTools: toolCheck.disallowedTools, reason }
  }

  const ownerConfirmed = opts.trigger === 'owner_confirmed'
  const replayGate = ownerConfirmed && !opts.runEpisode
    ? undefined
    : await runSkillPromotionGate({
      slug: opts.slug,
      episodes: opts.episodes ?? [],
      ...(opts.runEpisode ? { runEpisode: opts.runEpisode } : {}),
      ...(opts.sandboxProbe ? { sandboxProbe: opts.sandboxProbe } : {}),
    })
  if (replayGate && !replayGate.passed) {
    recordSkillGateDecision({
      db: opts.db, owner: opts.owner, slug: opts.slug, sqliteStatus: 'dismissed',
      gateStatus: 'rejected_by_eval_gate', candidatePath: opts.candidatePath, targetPath: opts.targetPath,
      reason: replayGate.reason, replayGate, nowMs,
    })
    return { promoted: false, status: 'rejected_by_eval_gate', replayGate, reason: replayGate.reason }
  }
  if (!replayGate && ownerConfirmed && opts.sandboxProbe) {
    const sandbox = await opts.sandboxProbe()
    if (!sandbox.passed) {
      recordSkillGateDecision({
        db: opts.db, owner: opts.owner, slug: opts.slug, sqliteStatus: 'dismissed',
        gateStatus: 'rejected_by_eval_gate', candidatePath: opts.candidatePath, targetPath: opts.targetPath,
        reason: sandbox.reason, nowMs,
      })
      return { promoted: false, status: 'rejected_by_eval_gate', reason: sandbox.reason }
    }
  }
  const reason = replayGate?.reason ?? `owner confirmed /${opts.slug} without replay evidence`

  mkdirSync(dirname(opts.targetPath), { recursive: true })
  const activeContent = content.replace(/^status:\s*candidate$/mu, 'status: active')
  writeFileSync(opts.targetPath, activeContent, 'utf8')
  recordSkillGateDecision({
    db: opts.db, owner: opts.owner, slug: opts.slug, sqliteStatus: 'accepted',
    gateStatus: 'promoted', candidatePath: opts.candidatePath, targetPath: opts.targetPath,
    reason, ...(replayGate ? { replayGate } : {}), nowMs,
  })
  return { promoted: true, status: 'promoted', ...(replayGate ? { replayGate } : {}), targetPath: opts.targetPath, reason }
}
