import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { parse as parseYaml } from 'yaml'
import type { OutcomeEvidence } from '../../evidence/outcome.ts'
import type { SkillReplayEpisode } from '../../learning/skill-gate.ts'
import type { ChatModelPort } from '../../ports.ts'
import { isExternalCliRuntime } from '../../harness/runtime-ids.ts'
import { matchesAllowedToolPattern } from '../../skills/loader.ts'
import type { SkillCandidateReplayEpisode } from '../../tools/eval/eval-harness-v3.ts'
import { isVerifiedTrajectory } from '../signals.ts'
import type { ClaimsStore, LearningSignalRecord } from '../claims-store.ts'
import { detectL4OrSecretLeak } from '../memfs.ts'
import type { BrainKind } from '../trust.ts'
import { PRIVILEGE_ESCALATION_RE, SKILL_CANDIDATE_MIN_RUNS, type SkillCandidateResult } from './schemas.ts'
import { slugifySkillName, isNonSemanticPatternId, normalizeTrajectoryPatternSlug, nameWorkflowWithModel } from './pattern-slug.ts'
import { refineDistilledCandidatesWithHarness2 } from './harness2-distiller.ts'

// ---- `SKILL.md` Candidate Distillation (Strictly Candidate-Producing; Promotion via ReplayCoordinator) ----

export interface SkillEvolutionGatePort {
  isSkillTombstoned(owner: string, slug: string, nowMs?: number): { tombstoned: boolean; tombstonedUntil?: number; ruleId?: string }
  reloadSkills?: () => void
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

export interface DistilledTrajectoryEpisodeMeta {
  readonly episode: SkillReplayEpisode
  readonly runKey: string
  readonly signalId: string
  readonly machineEvidence?: OutcomeEvidence
}

export type SkillDraft = SkillCandidateResult & {
  skillMarkdown: string
  contentSha256?: string
  sourceRunKeys?: string[]
  trainingRunKeys?: string[]
  trainEpisodes?: readonly SkillCandidateReplayEpisode[]
  episodes?: DistilledTrajectoryEpisodeMeta[]
  /** Every run behind the draft, oldest first. The publication gate counts these. */
  runs?: CheckedRun[]
  /** When the host's check last failed on this kind of work. */
  lastFailedAt?: string
}

export interface CheckedRun extends DistilledTrajectoryEpisodeMeta {
  readonly at: string
  /** The draft was written from this run. */
  readonly training: boolean
}

interface TrajectoryEntry {
  signalId: string
  runKey: string
  scopeKey: string | null
  brain: BrainKind
  patternSlug: string
  title: string
  description: string
  steps: string[]
  toolsUsed: string[]
  result: string
  citations: string[]
  failedCallsAndFixes: Array<{ tool?: string; error?: string; fix?: string }>
  latencyMs: number
  guardrails: string[]
  machineEvidence?: OutcomeEvidence
  createdAt: string
}

const SAFE_SKILL_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/u

export function isSafeContainedSkillSlug(slug: string): boolean {
  return SAFE_SKILL_SLUG_RE.test(slug) && !slug.includes('..') && !slug.includes('/') && !slug.includes('\\')
}

function buildMachineEvidenceFromTrajectory(
  signalId: string,
  runKey: string,
  createdAtIso: string,
  payload: Record<string, unknown>,
): OutcomeEvidence | undefined {
  const observedAt = Math.max(0, Date.parse(createdAtIso) || Date.now())
  const receipt = payload.verifierReceipt && typeof payload.verifierReceipt === 'object'
    ? (payload.verifierReceipt as Record<string, unknown>)
    : null
  if (!receipt || receipt.passed === false) return undefined
  const cmd = typeof receipt.command === 'string' && receipt.command.trim() ? receipt.command.trim() : null
  if (cmd && (receipt.passed === true || receipt.exitCode === 0)) {
    return {
      kind: 'test_run',
      subject: `traj:${runKey}`,
      observedAt,
      source: `trajectory:${runKey}:${signalId}`,
      command: cmd,
      exitCode: 0,
      rerunByHost: true,
    }
  }
  const ref = (typeof receipt.reference === 'string' && receipt.reference.trim())
    || (typeof receipt.verifierSessionId === 'string' && receipt.verifierSessionId.trim())
    || ''
  const ver = (typeof receipt.version === 'string' && receipt.version.trim())
    || (typeof receipt.artifactSha256 === 'string' && receipt.artifactSha256.trim())
    || (typeof receipt.diffIdentity === 'string' && receipt.diffIdentity.trim())
    || ''
  if (receipt.passed === true && ref && ver) {
    return {
      kind: 'read_back',
      subject: `traj:${runKey}`,
      observedAt,
      source: `trajectory:${runKey}:${signalId}`,
      reference: ref,
      version: ver,
    }
  }
  return undefined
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
  includeMarkdown?: boolean
  /** Leave out runs whose kind of work nobody has named yet. Grouping them by their first words is only a guess. */
  namedOnly?: boolean
}

function deriveDistinctRunKey(sig: LearningSignalRecord, payload: Record<string, unknown>): string {
  const runId = typeof payload.runId === 'string' ? payload.runId.trim() : ''
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
  if (runId || sessionId) {
    return `${runId || 'run'}:${sessionId || 'sess'}`
  }
  return `sig:${sig.signalId}`
}

export function buildDistilledSkillCandidates(
  opts: DistillSkillCandidatesOptions & { resolvedSlugBySignalId?: ReadonlyMap<string, string> },
): SkillDraft[] {
  const minRuns = Math.max(2, opts.minSatisfiedRuns ?? SKILL_CANDIDATE_MIN_RUNS)
  const signals = opts.trajectories ?? opts.claims.queryLearningSignals({
    owner: opts.owner,
    ...(opts.brain ? { brain: opts.brain } : {}),
    kind: 'harness_trajectory',
    limit: 500,
  })

  const grouped = new Map<string, Map<string, TrajectoryEntry>>()
  const lastFailedAt = new Map<string, string>()
  const names = opts.resolvedSlugBySignalId ?? loadWorkflowNames(opts.db, opts.owner)
  for (const sig of signals) {
    const p = (sig.payload && typeof sig.payload === 'object' ? sig.payload : {}) as Record<string, unknown>
    const failed = p.verdict === 'failed'
    if (!isVerifiedTrajectory(p) && !failed) continue

    const rawSteps = Array.isArray(p.steps)
      ? p.steps.map(s => (typeof s === 'string' ? s.trim() : JSON.stringify(s))).filter(Boolean)
      : Array.isArray(p.toolsUsed)
        ? p.toolsUsed.map(s => String(s).trim()).filter(Boolean)
        : []
    const stepCount = typeof p.stepCount === 'number' ? p.stepCount : rawSteps.length
    if (rawSteps.length < 2 && stepCount < 2) continue

    if (opts.namedOnly && p.patternSource === 'goal_words' && !names.has(sig.signalId)) continue
    const slug = names.get(sig.signalId)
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
    if (!slug || !isSafeContainedSkillSlug(slug)) continue
    if (failed) {
      if (sig.createdAt > (lastFailedAt.get(slug) ?? '')) lastFailedAt.set(slug, sig.createdAt)
      continue
    }

    const result = typeof p.summary === 'string' ? p.summary.replace(/\s+/gu, ' ').trim().slice(0, 300) : ''
    const combinedText = `${slug}\n${String(p.description ?? p.goal ?? '')}\n${rawSteps.join('\n')}\n${result}`
    if (sig.brain === 'work' && detectL4OrSecretLeak(combinedText).leaked) {
      continue
    }

    const runKey = deriveDistinctRunKey(sig, p)
    let byRunKey = grouped.get(slug)
    if (!byRunKey) {
      byRunKey = new Map<string, TrajectoryEntry>()
      grouped.set(slug, byRunKey)
    }
    // Deduplicate by distinct (runId, sessionId) so repeated signals on one session never inflate runCount
    if (byRunKey.has(runKey)) continue

    const explicitGuardrails = Array.isArray(p.guardrails) ? p.guardrails.map(g => String(g).trim()).filter(Boolean) : []
    const failedGuardrails = formatFailedCallsGuardrails(p.failedCallsAndFixes)
    const titleRaw = String(p.title ?? p.taskPattern ?? (typeof p.patternSlug === 'string' && !isNonSemanticPatternId(p.patternSlug) ? p.patternSlug : '') ?? p.goal ?? slug).trim()
    // `allowed-tools` limits what an agent may call while it follows the skill. An external agent's own tools
    // (its editor, its shell) are not Core's to list, so its runs set no limit.
    const external = typeof p.runtimeId === 'string' && isExternalCliRuntime(p.runtimeId)
    const toolsUsed = Array.isArray(p.toolsUsed) && !external ? p.toolsUsed.map(t => String(t).trim()).filter(Boolean) : []
    const steps = rawSteps.length >= 2 ? rawSteps : [`Execute ${stepCount} verified steps for ${slug}`]
    const description = String(p.description ?? p.goal ?? `Repeatable multi-step workflow for ${slug}`).trim()

    const citations = Array.isArray(p.citations) ? p.citations.map(c => String(c).trim()).filter(Boolean).slice(0, 12) : []
    const failedCallsAndFixes = Array.isArray(p.failedCallsAndFixes)
      ? (p.failedCallsAndFixes.filter(x => x && typeof x === 'object') as Array<{ tool?: string; error?: string; fix?: string }>)
      : []
    const latencyMs = Math.max(0, Number(p.latencyMs ?? 0) || 0)

    byRunKey.set(runKey, {
      signalId: sig.signalId,
      runKey,
      scopeKey: sig.scopeKey,
      brain: sig.brain,
      patternSlug: slug,
      title: titleRaw || slug,
      description,
      steps,
      toolsUsed,
      result,
      citations,
      failedCallsAndFixes,
      latencyMs,
      guardrails: [...new Set([...explicitGuardrails, ...failedGuardrails])],
      machineEvidence: buildMachineEvidenceFromTrajectory(sig.signalId, runKey, sig.createdAt, p),
      createdAt: sig.createdAt,
    })
  }

  const results: SkillDraft[] = []
  const nowIso = new Date(opts.nowMs ?? Date.now()).toISOString()

  for (const [slug, byRunKey] of grouped.entries()) {
    const rawRuns = [...byRunKey.values()]
    if (rawRuns.length < minRuns) continue
    const runs = [...rawRuns].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.signalId.localeCompare(b.signalId))
    // Strict chronological train vs held-out split (`G8`): candidate SKILL.md is synthesized ONLY from trainRuns,
    // while heldOutRuns are strictly reserved for counterfactual replay verification (zero train/eval overlap).
    const trainCount = runs.length >= 8
      ? runs.length - 6
      : runs.length === 7
        ? 1
        : Math.max(1, Math.floor(runs.length / 3))
    const trainRuns = runs.slice(0, trainCount)
    const heldOutRuns = runs.slice(trainCount)
    if (heldOutRuns.length === 0) continue

    const primary = trainRuns[0]!
    const hasPrivate = runs.some(r => r.brain === 'private')
    const brain: BrainKind = hasPrivate ? 'private' : 'work'

    const mergedSteps: string[] = []
    const seenSteps = new Set<string>()
    for (const r of trainRuns) {
      for (const s of r.steps) {
        if (!seenSteps.has(s)) {
          seenSteps.add(s)
          mergedSteps.push(s)
        }
      }
    }
    const guardrails = [...new Set(trainRuns.flatMap(r => r.guardrails))]
    const mergedTools = [...new Set(trainRuns.flatMap(r => r.toolsUsed))]
    const sourceRunKeys = runs.map(r => r.runKey).sort()
    const trainingRunKeys = trainRuns.map(r => r.runKey)
    const content = [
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
      `- Distilled from ${trainRuns.length} training \`harness_trajectory\` run(s) (\`${slug}\`); verified on ${heldOutRuns.length} held-out episode(s).`,
      '',
      '## Verified Steps',
      ...mergedSteps.map((s, idx) => `${idx + 1}. ${s}`),
      '',
      '## What Worked',
      ...trainRuns.slice(0, 3).flatMap(r => [
        `- Task: ${r.description.replace(/\s+/gu, ' ').slice(0, 300)}`,
        ...(r.result ? [`  Result: ${r.result}`] : []),
        ...(r.machineEvidence?.kind === 'test_run' ? [`  Checked with: \`${r.machineEvidence.command}\``] : []),
      ]),
      '',
      '## Guardrails & Invariants',
      ...(guardrails.length > 0
        ? guardrails.map(g => `- ${g}`)
        : ['- Verify preconditions and respect sandbox/R3 outbound gates before executing side effects.']),
      '',
      '## Provenance',
      ...trainRuns.slice(0, 10).map(r => `- \`${r.signalId}\` (${r.createdAt})`),
      '',
    ].join('\n')

    const contentSha256 = createHash('sha256').update(content, 'utf8').digest('hex')
    const trainEpisodes: SkillCandidateReplayEpisode[] = trainRuns
      .filter(r => r.brain === brain)
      .map(r => ({
        episodeId: r.signalId,
        goal: r.description,
        steps: r.steps,
        toolsUsed: r.toolsUsed,
        citations: r.citations,
        failedCallsAndFixes: r.failedCallsAndFixes,
        passed: true,
        latencyMs: r.latencyMs,
        scopeKey: r.scopeKey ?? undefined,
        patternSlug: slug,
      }))
    const checkedRuns: CheckedRun[] = runs.map(r => ({
      at: r.createdAt,
      training: trainRuns.includes(r),
      runKey: r.runKey,
      signalId: r.signalId,
      ...(r.machineEvidence ? { machineEvidence: r.machineEvidence } : {}),
      episode: {
        episodeId: `traj:${createHash('sha256').update(`${slug}\0${r.runKey}`).digest('hex').slice(0, 20)}`,
        goal: r.description,
        steps: r.steps,
        toolsUsed: r.toolsUsed,
        scopeKey: r.scopeKey,
        patternSlug: slug,
      },
    }))
    const episodes = checkedRuns.filter(run => !run.training)

    results.push({
      slug,
      state: 'proposed',
      skillMarkdown: content,
      contentSha256,
      sourceRunKeys,
      trainingRunKeys,
      trainEpisodes,
      episodes,
      runs: checkedRuns,
      ...(lastFailedAt.has(slug) ? { lastFailedAt: lastFailedAt.get(slug)! } : {}),
      runCount: runs.length,
      brain,
      title: primary.title,
    })
  }

  results.sort((a, b) => a.slug.localeCompare(b.slug))
  return results
}

export function vetSkillDrafts(opts: DistillSkillCandidatesOptions, drafts: readonly SkillDraft[]): SkillDraft[] {
  const { db, owner } = opts
  const now = opts.nowMs ?? Date.now()
  const results: SkillDraft[] = []
  for (const draft of drafts) {
    const { skillMarkdown } = draft
    if (
      !isSafeContainedSkillSlug(draft.slug)
      || skillMarkdown.length > 48_000
      || PRIVILEGE_ESCALATION_RE.test(skillMarkdown)
      || !validateDistilledSkillTools(skillMarkdown).allowed
      || (draft.brain === 'work' && detectL4OrSecretLeak(skillMarkdown).leaked)
      || (db && isSkillTombstonedInStore(db, owner, draft.slug, now, opts.evolutionService))
    ) {
      continue
    }
    results.push({ ...draft })
  }
  return results
}

const DISTILLER_KV_PACK = 'skill-distiller'
const WORKFLOW_NAMES_KEY = 'workflow-names'

/** What the model called each recorded run's kind of work. Kept, so a run is named once and drafts group the same way later. */
function loadWorkflowNames(db: DatabaseSync | undefined, owner: string): Map<string, string> {
  const table = db && resolveDistillerKvTable(db)
  if (!table) return new Map()
  const row = db.prepare(`SELECT value_json FROM ${table} WHERE owner = ? AND pack_id = ? AND scope_key = ?`)
    .get(owner, DISTILLER_KV_PACK, WORKFLOW_NAMES_KEY)
  return new Map(row ? Object.entries(JSON.parse(String(row.value_json)) as Record<string, string>) : [])
}

function saveWorkflowNames(db: DatabaseSync | undefined, owner: string, names: ReadonlyMap<string, string>, nowMs: number): void {
  const table = db && resolveDistillerKvTable(db)
  if (!table) return
  db.prepare(`INSERT INTO ${table}(owner, pack_id, scope_key, value_json, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(owner, pack_id, scope_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
    .run(owner, DISTILLER_KV_PACK, WORKFLOW_NAMES_KEY, JSON.stringify(Object.fromEntries(names)), nowMs)
}

function resolveDistillerKvTable(db: DatabaseSync): 'pack_kv_state' | 'pack_kv' | null {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pack_kv_state'").get()) return 'pack_kv_state'
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pack_kv'").get()) return 'pack_kv'
  return null
}

export function saveRefinedSkillDraftsToDb(
  db: DatabaseSync | undefined,
  owner: string,
  drafts: readonly SkillDraft[],
  nowMs: number,
): void {
  if (!db || drafts.length === 0) return
  try {
    const table = resolveDistillerKvTable(db)
    if (!table) return
    const stmt = db.prepare(`
      INSERT INTO ${table}(owner, pack_id, scope_key, value_json, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner, pack_id, scope_key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_at = excluded.updated_at
    `)
    for (const d of drafts) {
      if (d.brain !== 'work' || !d.skillMarkdown) continue
      const sha = createHash('sha256').update(d.skillMarkdown, 'utf8').digest('hex')
      stmt.run(
        owner,
        DISTILLER_KV_PACK,
        `refined:${d.slug}`,
        JSON.stringify({
          slug: d.slug,
          skillMarkdown: d.skillMarkdown,
          contentSha256: sha,
          sourceRunKeys: d.sourceRunKeys ?? [],
          trainingRunKeys: d.trainingRunKeys ?? [],
          updatedAt: nowMs,
        }),
        nowMs,
      )
    }
  } catch {
    // pack_kv_state optional in standalone tests
  }
}

export function loadRefinedSkillMarkdownFromDb(
  db: DatabaseSync | undefined,
  owner: string,
  slug: string,
  sourceRunKeys: readonly string[],
): string | null {
  if (!db) return null
  try {
    const table = resolveDistillerKvTable(db)
    if (!table) return null
    const row = db.prepare(`SELECT value_json FROM ${table} WHERE owner = ? AND pack_id = ? AND scope_key = ?`)
      .get(owner, DISTILLER_KV_PACK, `refined:${slug}`) as { value_json?: string } | undefined
    if (!row?.value_json) return null
    const parsed = JSON.parse(row.value_json) as {
      slug?: string
      skillMarkdown?: string
      sourceRunKeys?: string[]
    }
    if (parsed.slug !== slug || typeof parsed.skillMarkdown !== 'string' || !parsed.skillMarkdown.trim()) return null
    const storedKeys = Array.isArray(parsed.sourceRunKeys) ? [...parsed.sourceRunKeys].sort() : []
    const currentKeys = [...sourceRunKeys].sort()
    if (storedKeys.length > 0 && currentKeys.every(k => storedKeys.includes(k))) {
      return parsed.skillMarkdown
    }
    return null
  } catch {
    return null
  }
}

function summarizeDrafts(opts: DistillSkillCandidatesOptions, drafts: readonly SkillDraft[]): SkillCandidateResult[] {
  const vetted = vetSkillDrafts(opts, drafts)
  const keepMd = opts.includeMarkdown === true
  return vetted.map((draft) => {
    const { skillMarkdown, contentSha256: _sha, sourceRunKeys: _rk, trainingRunKeys: _trk, trainEpisodes: _tep, episodes: _ep, runs: _runs, lastFailedAt: _failed, ...summary } = draft
    return keepMd ? { ...summary, skillMarkdown } : summary
  })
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
    const saved = loadWorkflowNames(opts.db, opts.owner)
    resolvedSlugBySignalId = new Map<string, string>()
    for (const sig of [...signals].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const p = (sig.payload && typeof sig.payload === 'object' ? sig.payload : {}) as Record<string, unknown>
      const rawExplicit = typeof p.patternSlug === 'string' && p.patternSource !== 'goal_words' ? p.patternSlug.trim() : ''
      if (rawExplicit && !isNonSemanticPatternId(rawExplicit)) {
        resolvedSlugBySignalId.set(sig.signalId, slugifySkillName(rawExplicit))
        continue
      }
      const input = {
        goal: typeof p.goal === 'string' ? p.goal : undefined,
        taskCategory: typeof p.taskCategory === 'string' ? p.taskCategory : undefined,
        steps: Array.isArray(p.steps) ? p.steps.map(String) : [],
        summary: typeof p.summary === 'string' ? p.summary : undefined,
      }
      const name = saved.get(sig.signalId)
        ?? await nameWorkflowWithModel(opts.triageModel, { ...input, known: [...new Set(resolvedSlugBySignalId.values())] })
      if (name) saved.set(sig.signalId, name)
      resolvedSlugBySignalId.set(sig.signalId, name ?? normalizeTrajectoryPatternSlug(input))
    }
    const current = new Set(signals.map(sig => sig.signalId))
    for (const id of saved.keys()) if (!current.has(id)) saved.delete(id)
    saveWorkflowNames(opts.db, opts.owner, saved, opts.nowMs ?? Date.now())
    candidates = buildDistilledSkillCandidates({
      ...opts,
      resolvedSlugBySignalId,
    })
  }

  const baseMetaBySlug = new Map(candidates.map(c => [c.slug, { sourceRunKeys: c.sourceRunKeys, episodes: c.episodes }] as const))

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
    candidates = refined.candidates.map((c) => {
      const meta = baseMetaBySlug.get(c.slug)
      return {
        ...c,
        contentSha256: createHash('sha256').update(c.skillMarkdown, 'utf8').digest('hex'),
        ...(meta?.sourceRunKeys ? { sourceRunKeys: meta.sourceRunKeys } : {}),
        ...(meta?.episodes ? { episodes: meta.episodes } : {}),
      }
    })
  }

  const vetted = vetSkillDrafts(opts, candidates)
  saveRefinedSkillDraftsToDb(opts.db, opts.owner, vetted, opts.nowMs ?? Date.now())
  return summarizeDrafts(opts, vetted)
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
