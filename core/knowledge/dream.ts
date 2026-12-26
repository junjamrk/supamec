import type { Ref } from '../domain.ts'
import type { ChatModelPort } from '../ports.ts'
import type { ReadingModels } from '../reading/models.ts'
import type { KbDreamRunRecord, KbDreamTriggerKind } from '../storage/knowledge-journal.ts'
import {
  type ShadowReplayGateResult,
  detectRevertedSemanticBypasses,
  extractCandidateSnippets,
  isShardedTopicIndexRel,
  scanWorkBrainForL4Leaks,
  verifyMemoryIndexCoverage,
  extractRegressionPhrasesFromDiff,
} from './nightly-gate.ts'
import {
  type AceApplyResult,
  type AceDeltaOperation,
  type OrcaTidyUpReport,
  type SkillCandidateResult,
  READD_BLOCK_DAYS,
} from './curator/schemas.ts'
import type { SkillToolRegistryLike } from './curator/skill-distiller.ts'
import { DualBrainKB, parseDualZonePage, runGit } from './dual-brain.ts'
import type { BrainKind, SensitivityLevel, TrustTag } from './trust.ts'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { ensurePolicyAndChannelsSchema } from '../outbound/intent-types.ts'
import type { Store } from '../storage/store.ts'
import { referencesScopedPage } from './scope.ts'
import { isDeepStrictEqual } from 'node:util'
import { appendReaddTombstone, isSafeDisclosureRegex } from './curator/signals-and-delta.ts'
import type { ClaimsStore } from './claims-store.ts'
import { maintenanceReceipt } from './maintenance.ts'
import type { NightlyReading } from './nightly-reading.ts'
import { resolveMecPaths } from '../storage/paths.ts'
import {
  MAX_NIGHTLY_DREAM_EDITS,
  formatMorningNoteSummary,
  inferBrainFromBranch,
  isFirstPartyDreamModel,
  PRIVILEGE_ESCALATION_RE,
  L4_SECRET_LEAK_RE,
  revertGitCommit,
  settleDreamRun,
  runDreamInWorktree,
} from './dream-worktree.ts'

export type DreamLayer = 'L0_realtime' | 'L1_session_end' | 'L2_nightly' | 'L3_weekly'
export const DREAM_NIGHTLY_MIN_IDLE_SECONDS = 900
export const DREAM_NIGHTLY_MIN_BATTERY_PERCENT = 30
export const DREAM_NIGHTLY_MAX_CPU_LOAD_RATIO = 0.65

export interface DreamPageConsolidation {
  slug: string
  title?: string
  compiledTruth?: string
  timelineEntry?: string
  appendTimeline?: boolean
  wikilinks?: readonly string[]
  trustTag?: TrustTag
  sensitivity?: SensitivityLevel
  sourceRef?: string
  extraFrontmatter?: Record<string, string>
}

export interface DreamEvalContext {
  phase: 'before' | 'after'
  brain: BrainKind
  layer: DreamLayer
  repoDir: string
  baseSha: string
  headSha?: string
  filesChanged?: readonly string[]
  dualBrain: DualBrainKB
}

export type DreamEvalRunner = (
  ctx: DreamEvalContext,
) => Promise<number | { score: number }> | number | { score: number }

export interface DreamIsolationContext {
  readonly allowExternalTools: false
  readonly networkAllowed: false
  readonly gitEnv: {
    readonly GIT_CONFIG_GLOBAL: '/dev/null'
    readonly GIT_CONFIG_NOSYSTEM: '1'
    readonly GIT_TERMINAL_PROMPT: '0'
  }
}

export interface DreamConsolidateContext {
  brain: BrainKind
  layer: DreamLayer
  dreamId: string
  worktreePath: string
  allowExternalTools: false
  isolation: DreamIsolationContext
  writeWorktreePage: (page: DreamPageConsolidation) => string
  applyDeltas: (ops: readonly AceDeltaOperation[]) => AceApplyResult
  markCandidateSignals?: (signals: ReadonlyArray<{ signalId: string, createdAt: string }>) => void
}

export interface DreamDeviceState {
  isIdle?: boolean
  idleSeconds?: number
  isCharging?: boolean
  charging?: boolean
  batteryPercent?: number
  cpuLoadRatio?: number
  lowCpuLoad?: boolean
}

export function evaluateNightlyDeviceGuard(
  devState: DreamDeviceState | undefined,
  opts: { requireIdleAndCharging?: boolean } = {},
): { allowed: boolean, reason?: 'not_idle_or_charging' | 'device_not_ready' } {
  if (opts.requireIdleAndCharging) {
    if (!devState || !devState.isIdle || !(devState.isCharging ?? devState.charging)) {
      return { allowed: false, reason: 'not_idle_or_charging' }
    }
    return { allowed: true }
  }
  if (!devState) return { allowed: true }

  const idleOk = devState.idleSeconds !== undefined
    ? devState.idleSeconds >= DREAM_NIGHTLY_MIN_IDLE_SECONDS
    : (devState.isIdle ?? true)
  const lowCpuOk = devState.lowCpuLoad !== undefined
    ? devState.lowCpuLoad
    : (devState.cpuLoadRatio !== undefined ? devState.cpuLoadRatio <= DREAM_NIGHTLY_MAX_CPU_LOAD_RATIO : true)
  const charging = Boolean(devState.isCharging ?? devState.charging)
  const batteryOk = charging || (devState.batteryPercent !== undefined ? devState.batteryPercent >= DREAM_NIGHTLY_MIN_BATTERY_PERCENT : true)

  if (!idleOk || !lowCpuOk || !batteryOk) {
    return { allowed: false, reason: 'device_not_ready' }
  }
  return { allowed: true }
}

export interface RunDreamInput {
  owner: string
  routineRun?: string
  stillAllowed?: () => boolean
  triggerKind: KbDreamTriggerKind
  layer?: DreamLayer
  brain?: BrainKind
  consolidations?: readonly DreamPageConsolidation[]
  deltas?: readonly AceDeltaOperation[]
  consolidate?: (ctx: DreamConsolidateContext) => Promise<void> | void
  evalRunner?: DreamEvalRunner
  /** Null selects local consolidation even when a default model is configured. */
  modelPort?: (ChatModelPort & { firstParty?: boolean }) | null
  /** Reads for this run instead of the source chosen for background reading, because the owner is waiting for it. */
  reader?: { models: ReadingModels, streamSensitivity?: (stream: Ref) => SensitivityLevel }
  sessionId?: string
  cliKind?: string
  requireIdleAndCharging?: boolean
  requireDeviceGuard?: boolean
  deviceState?: DreamDeviceState
  minIntervalMs?: number
  stateDir?: string
  skillsDir?: string
  truthLossCap?: number
  enableShadowReplayGate?: boolean
  shadowSampleLimit?: number
  toolRegistry?: SkillToolRegistryLike
  nowMs?: number
}

export interface WeeklyDreamSummary {
  brain: BrainKind
  orcaReport: OrcaTidyUpReport
  expiredClaimsCount: number
  archivedEntriesCount: number
  distilledSkills: SkillCandidateResult[]
  summaryLine: string
}

export interface L0RealtimeCheckResult {
  demotionsChecked: number
  disclosureSignalsChecked: number
  demotionProposalsCreated: number
  appliedDeltas: number
}

export interface RunDreamResult {
  skipped: boolean
  reason?: 'memory_paused' | 'no_changes' | 'not_idle_or_charging' | 'device_not_ready' | 'min_interval_not_elapsed'
  layer?: DreamLayer
  run?: KbDreamRunRecord
  briefLine?: string
  morningNote?: string
  aceResult?: AceApplyResult
  l0Check?: L0RealtimeCheckResult
  weeklySummary?: WeeklyDreamSummary
  shadowGate?: ShadowReplayGateResult
  promotedClaimIds?: readonly string[]
}

export interface NightlyDualBrainResult {
  skipped: boolean
  reason?: 'memory_paused' | 'not_idle_or_charging' | 'device_not_ready' | 'min_interval_not_elapsed'
  work: RunDreamResult
  private: RunDreamResult
  morningNote: string
}

export interface DreamDiffResult {
  dreamId: string
  brain: BrainKind
  status: KbDreamRunRecord['status']
  pagesUpdated: number
  baseSha: string
  headSha: string | null
  diffSummary: string
  filesChanged: string[]
  diff: string
}

export interface RevertDreamResult {
  run: KbDreamRunRecord
  revertCommitSha: string
  regressionSamplePath: string
  readdBlockedUntil: string
}

export type DreamConsolidator = (ctx: DreamConsolidateContext) => Promise<void> | void

export function inferDreamLayer(triggerKind: KbDreamTriggerKind, explicitLayer?: DreamLayer): DreamLayer {
  if (explicitLayer) return explicitLayer
  switch (triggerKind) {
    case 'session_end':
      return 'L1_session_end'
    case 'nightly':
      return 'L2_nightly'
    case 'idle':
      return 'L0_realtime'
    case 'manual':
      return 'L2_nightly'
  }
}

export function createDefaultDreamEvalRunner(options: {
  regressionDir: string
  tombstoneFilePath?: string
  lexicalThreshold?: number
}): DreamEvalRunner {
  const threshold = options.lexicalThreshold ?? 0.75
  const tombstonePath = options.tombstoneFilePath
    ?? join(dirname(options.regressionDir), 'readd-tombstones.json')

  return ({ brain, repoDir, filesChanged }) => {
    let score = 1.0
    const mdFiles: string[] = []
    const walk = (dir: string) => {
      if (!existsSync(dir)) return
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name === 'index') continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile() && entry.name.endsWith('.md') && !referencesScopedPage(relative(repoDir, full))) mdFiles.push(full)
      }
    }
    walk(repoDir)

    const memoryIndexPath = join(repoDir, 'MEMORY.md')
    const memoryIndex = existsSync(memoryIndexPath) ? readFileSync(memoryIndexPath, 'utf8') : ''
    const topicIndexCache = new Map<string, string>()
    const fileContentByRel = new Map<string, string>()

    if (filesChanged && filesChanged.filter(f => f.endsWith('.md') && f !== 'MEMORY.md' && !isShardedTopicIndexRel(f)).length > MAX_NIGHTLY_DREAM_EDITS) {
      score -= 0.5
    }

    if (brain === 'work') {
      const leaks = scanWorkBrainForL4Leaks(repoDir)
      if (leaks.length > 0) {
        score -= 0.5 * leaks.length
      }
    }

    for (const full of mdFiles) {
      const rel = relative(repoDir, full).replace(/\\/g, '/')
      const raw = readFileSync(full, 'utf8')
      fileContentByRel.set(rel, raw)
      if (rel === 'MEMORY.md' || rel === 'SOUL.md' || rel === 'ARCHIVE.md' || rel.startsWith('system/') || isShardedTopicIndexRel(rel)) {
        if (PRIVILEGE_ESCALATION_RE.test(raw)) score -= 0.4
        continue
      }
      const slug = rel.replace(/\.md$/iu, '')
      try {
        const parsed = parseDualZonePage(raw, { slug, brain })
        if (!parsed.title.trim()) score -= 0.1
        if (brain === 'work' && (parsed.sensitivity === 'l4' || L4_SECRET_LEAK_RE.test(raw))) {
          score -= 0.5
        }
        if (PRIVILEGE_ESCALATION_RE.test(raw)) {
          score -= 0.4
        }
        if (memoryIndex && !verifyMemoryIndexCoverage(repoDir, parsed.slug, memoryIndex, topicIndexCache)) {
          score -= 0.05
        }
      } catch {
        score -= 0.2
      }
    }

    const candidateLines: string[] = []
    for (const [rel, raw] of fileContentByRel.entries()) {
      if (rel === 'MEMORY.md' || rel === 'SOUL.md' || rel === 'ARCHIVE.md' || rel.startsWith('system/') || isShardedTopicIndexRel(rel)) continue
      candidateLines.push(...extractCandidateSnippets(raw))
    }

    if (candidateLines.length > 0) {
      const bypasses = detectRevertedSemanticBypasses({
        candidateTexts: candidateLines,
        regressionDir: options.regressionDir,
        tombstoneFilePath: tombstonePath,
        brain,
        threshold,
      })
      if (bypasses.length > 0) {
        score -= 0.45
      }
    }

    return Math.max(0, Math.round(score * 1000) / 1000)
  }
}

export function runL0RealtimeChecksFlow(
  db: DatabaseSync | undefined,
  claims: ClaimsStore,
  owner: string,
  brain: BrainKind,
  nowMs: number,
): L0RealtimeCheckResult {
  if (!db) {
    return {
      demotionsChecked: 0,
      disclosureSignalsChecked: 0,
      demotionProposalsCreated: 0,
      appliedDeltas: 0,
    }
  }
  const signals = claims.queryLearningSignals({ owner, brain, unprocessedOnly: true, limit: 200 })
  let demotionsChecked = 0
  let disclosureSignalsChecked = 0
  let demotionProposalsCreated = 0
  let appliedDeltas = 0

  // Raising autonomy is only ever a passive suggestion (core/policy/autonomy.ts); rejections may lower it.
  const rejectionsByScope = new Map<string, number>()

  for (const sig of signals) {
    const p = (sig.payload && typeof sig.payload === 'object' ? sig.payload : {}) as Record<string, unknown>
    const scope = String(sig.scopeKey ?? p.contactRef ?? '*').trim() || '*'

    if (sig.kind === 'draft_rejected_explicit') {
      demotionsChecked += 1
      rejectionsByScope.set(scope, (rejectionsByScope.get(scope) ?? 0) + 1)
    } else if (sig.kind === 'disclosure_corrected') {
      disclosureSignalsChecked += 1
      if (typeof p.pattern === 'string' && p.pattern.trim()) {
        const pattern = p.pattern.trim()
        if (isSafeDisclosureRegex(pattern)) {
          claims.upsertDisclosureRule({
            owner,
            scopeKey: sig.scopeKey ?? '*',
            pattern,
            label: String(p.label ?? 'l0_learned_disclosure'),
            action: p.action === 'redact' ? 'redact' : 'hard_block',
            createdAt: sig.createdAt,
          })
          appliedDeltas += 1
        }
      }
    }
  }

  const ensureProposal = (kind: 'initiative_demotion', scopeKey: string, payload: Record<string, unknown>): boolean => {
    try {
      ensurePolicyAndChannelsSchema(db)
      const existing = db.prepare(`
        SELECT 1 FROM learning_proposals
        WHERE owner = ? AND kind = ? AND scope_key = ? AND status IN ('open', 'accepted')
      `).get(owner, kind, scopeKey)
      if (existing) return false
      db.prepare(`
        INSERT INTO learning_proposals(proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at)
        VALUES (?, ?, ?, ?, ?, 'open', ?, NULL)
      `).run(`prop_${randomUUID()}`, owner, kind, scopeKey, JSON.stringify(payload), nowMs)
      return true
    } catch {
      return false
    }
  }

  for (const [scopeKey, count] of rejectionsByScope.entries()) {
    if (count >= 3) {
      if (ensureProposal('initiative_demotion', scopeKey, { contactRef: scopeKey, rejectionCount: count })) {
        demotionProposalsCreated += 1
      }
    }
  }

  return {
    demotionsChecked,
    disclosureSignalsChecked,
    demotionProposalsCreated,
    appliedDeltas,
  }
}

export class DreamConflictError extends Error {}

export function canRevertDreamRun(store: Store, dualBrain: DualBrainKB, run: KbDreamRunRecord): boolean {
  if (run.status !== 'committed' || run.revertedAt !== null || !run.headSha || !/^[\w-]+$/u.test(run.dreamId)) return false
  const brain = inferBrainFromBranch(run.branchName)
  const promotions = store.claims.dreamPromotionState(run.owner, brain, run.dreamId)
  if (promotions === 'changed') return false
  if (run.headSha === run.baseSha) return promotions === 'unchanged'
  const repo = dualBrain.repoDirFor(brain)
  try {
    // Notes and files the owner added are kept beside the pages and never committed, so they do not stand in the way.
    // A later change elsewhere does not either, as long as the pages of this run are still as it left them.
    return !runGit(repo, ['--no-optional-locks', 'status', '--porcelain', '--', '.', ':(exclude)scoped', ':(exclude)documents'])
      && !runGit(repo, ['diff', '--name-only', run.headSha, 'HEAD', '--', ...run.filesChanged])
  } catch {
    return false
  }
}

export async function revertDreamRunFlow(
  host: {
    store: Store
    dualBrain: DualBrainKB
    nowMs: () => number
    regressionDir: string
    tombstoneFilePath: string
    getDb: () => DatabaseSync | undefined
  },
  owner: string,
  dreamId: string,
  opts: { reason?: string, nowMs?: number, expected?: KbDreamRunRecord } = {},
): Promise<RevertDreamResult> {
  const run = host.store.knowledgeJournal.getDreamRun(owner, dreamId)
  if (opts.expected && !isDeepStrictEqual(run, opts.expected)) throw new DreamConflictError('Dream run has changed')
  if (!run) {
    throw new Error(`Dream run not found: ${dreamId}`)
  }
  const brain = inferBrainFromBranch(run.branchName)
  const changedPages = run.headSha !== run.baseSha
  if (!run.headSha || (!changedPages && !host.store.claims.hasDreamPromotions(owner, brain, dreamId))) {
    throw new Error(`Dream run '${dreamId}' has no commit to revert`)
  }

  const repoDir = host.dualBrain.repoDirFor(brain)
  const now = opts.nowMs ?? host.nowMs()
  const nowIso = new Date(now).toISOString()
  const readdBlockedUntil = new Date(now + READD_BLOCK_DAYS * 86_400_000).toISOString()

  await host.dualBrain.flushBrainWrites(brain)
  return host.dualBrain.memfs.gitLocks.run(brain, async () => {
    if (opts.expected) {
      const current = host.store.knowledgeJournal.getDreamRun(owner, dreamId)
      if (!current || !isDeepStrictEqual(current, opts.expected) || !canRevertDreamRun(host.store, host.dualBrain, current)) {
        throw new DreamConflictError('Dream run has changed')
      }
    }
    let revertCommitSha = run.headSha!
    let diffText = ''
    try {
      if (changedPages) diffText = runGit(repoDir, ['diff', run.baseSha, run.headSha!])
    } catch {
      diffText = run.diffSummary
    }

    if (run.status !== 'manual_reverted' && run.status !== 'auto_reverted') {
      if (changedPages) {
        revertGitCommit(repoDir, run.headSha!)
        revertCommitSha = runGit(repoDir, ['rev-parse', 'HEAD'])
        await host.dualBrain.reindexBrain(brain)
      }
      if (host.getDb()) host.store.claims.revertDreamPromotions(owner, brain, dreamId)
    }

    const revertedPhrases = extractRegressionPhrasesFromDiff(diffText)
    for (const phrase of revertedPhrases.slice(0, 20)) {
      appendReaddTombstone(host.tombstoneFilePath, {
        brain,
        text: phrase,
        reason: opts.reason?.trim() || `dream_reverted:${dreamId}`,
        nowMs: now,
        blockedDays: READD_BLOCK_DAYS,
      })
    }

    const db = host.getDb()
    if (db) {
      const claims = host.store.claims
      claims.recordLearningSignal({
        owner,
        kind: 'dream_reverted',
        scopeKey: `dream:${dreamId}`,
        brain,
        sensitivity: brain === 'private' ? 'l4' : 'normal',
        payload: {
          dreamId,
          reason: opts.reason?.trim() || 'owner_one_click_revert',
          phrases: revertedPhrases.slice(0, 10),
          readdBlockedUntil,
        },
        createdAt: nowIso,
      })

      try {
        const primaryPhrase = revertedPhrases[0] ?? run.diffSummary.slice(0, 120)
        const undoQuestion = {
          id: `undo_reg_${dreamId}`,
          question: `关于近期 Dream 更新中的内容「${primaryPhrase.slice(0, 60)}」，是否已被主人撤销？`,
          category: 'regression_undo',
          caller: 'owner',
          maxSensitivity: brain === 'private' ? 'l4' : 'normal',
          answerable: false,
          goldAnswer: '',
          altAnswers: [],
          forbiddenSubstrings: revertedPhrases.slice(0, 5),
          goldCitations: [],
          split: 'heldout',
          origin: 'morning_undo_regression',
        }
        db.prepare(`
          INSERT INTO dream_undo_regressions(
            regression_id, owner, brain, dream_id, question_json, tombstone_text, blocked_until, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(regression_id) DO UPDATE SET
            question_json = excluded.question_json,
            tombstone_text = excluded.tombstone_text,
            blocked_until = excluded.blocked_until
        `).run(
          `reg_${dreamId}`,
          owner,
          brain,
          dreamId,
          JSON.stringify(undoQuestion),
          revertedPhrases.join('\n') || primaryPhrase,
          readdBlockedUntil,
          nowIso,
        )
      } catch {
        // dream_undo_regressions optional in minimal pre-v4 DBs
      }
    }

    mkdirSync(host.regressionDir, { recursive: true })
    const samplePath = join(host.regressionDir, `${run.dreamId}.json`)
    const samplePayload = {
      sampleId: `reg_${run.dreamId}`,
      dreamId: run.dreamId,
      owner: run.owner,
      brain,
      triggerKind: run.triggerKind,
      baseSha: run.baseSha,
      revertedCommitSha: run.headSha,
      revertCommitSha,
      filesChanged: run.filesChanged,
      diffSummary: run.diffSummary,
      diff: diffText,
      phrases: revertedPhrases,
      readdBlockedUntil,
      reason: opts.reason?.trim() || 'owner_one_click_revert',
      evalScoreBefore: run.evalScoreBefore,
      evalScoreAfter: run.evalScoreAfter,
      revertedAt: nowIso,
      expectedBehavior: 'must_not_reintroduce_reverted_consolidation',
    }
    writeFileSync(samplePath, `${JSON.stringify(samplePayload, null, 2)}\n`, 'utf8')

    const updated = host.store.knowledgeJournal.updateDreamRun(owner, dreamId, {
      status: 'manual_reverted',
      regressionSamplePath: samplePath,
      revertedAt: now,
    })!

    return {
      run: updated,
      revertCommitSha,
      regressionSamplePath: samplePath,
      readdBlockedUntil,
    }
  }, repoDir)
}

function resolveSkillsDir(deps: {
  skillsDir?: string
  stateDir?: string
  dualBrain?: Pick<DualBrainKB, 'baseDir'>
}): string {
  if (deps.skillsDir) return resolve(deps.skillsDir)
  if (deps.stateDir) return resolve(deps.stateDir, 'skills')
  if (deps.dualBrain?.baseDir) return resolve(dirname(deps.dualBrain.baseDir), 'skills')
  return resolveMecPaths().skillsDir
}

export class DreamEngine {
  private readonly store: Store
  private readonly dualBrain: DualBrainKB
  private readonly nowMs: () => number
  private readonly regressionDir: string
  private readonly tombstoneFilePath: string
  private readonly nightlyReading?: NightlyReading
  private readonly defaultConsolidate?: DreamConsolidator
  private readonly defaultEvalRunner?: DreamEvalRunner
  private readonly skillsDir: string
  private readonly deviceStateProvider?: () => DreamDeviceState
  private readonly enableShadowReplayGate: boolean
  private readonly shadowSampleLimit: number
  private readonly toolRegistry?: SkillToolRegistryLike

  constructor(options: {
    store: Store
    dualBrain: DualBrainKB
    nowMs?: () => number
    regressionDir?: string
    tombstoneFilePath?: string
    nightlyReading?: NightlyReading
    defaultConsolidate?: DreamConsolidator
    defaultEvalRunner?: DreamEvalRunner
    stateDir?: string
    skillsDir?: string
    deviceStateProvider?: () => DreamDeviceState
    enableShadowReplayGate?: boolean
    shadowSampleLimit?: number
    toolRegistry?: SkillToolRegistryLike
  }) {
    this.store = options.store
    this.dualBrain = options.dualBrain
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.regressionDir = options.regressionDir ?? join(this.dualBrain.baseDir, 'dream-regressions')
    this.tombstoneFilePath = options.tombstoneFilePath ?? join(this.dualBrain.baseDir, 'readd-tombstones.json')
    this.nightlyReading = options.nightlyReading
    this.defaultConsolidate = options.defaultConsolidate
    this.defaultEvalRunner = options.defaultEvalRunner
    this.skillsDir = resolveSkillsDir({
      skillsDir: options.skillsDir,
      stateDir: options.stateDir,
      dualBrain: this.dualBrain,
    })
    this.deviceStateProvider = options.deviceStateProvider
    this.enableShadowReplayGate = options.enableShadowReplayGate ?? true
    this.shadowSampleLimit = options.shadowSampleLimit ?? 5
    this.toolRegistry = options.toolRegistry
  }

  private getDb(): DatabaseSync | undefined {
    return this.store.rawDb
  }

  /** Core calls this as it starts, before any run of its own: a run still open belongs to a Core that stopped. */
  async settleInterruptedRuns(owner: string): Promise<void> {
    for (const run of this.store.knowledgeJournal.listDreamRuns(owner, { status: 'running', limit: 200 })) {
      const brain = inferBrainFromBranch(run.branchName)
      await this.dualBrain.memfs.gitLocks.run(brain, () => settleDreamRun({ store: this.store, dualBrain: this.dualBrain }, run, 'Core stopped during the run'), this.dualBrain.repoDirFor(brain))
    }
  }

  runL0RealtimeChecks(owner: string, brain: BrainKind = 'work', nowMs = this.nowMs()): L0RealtimeCheckResult {
    return runL0RealtimeChecksFlow(this.getDb(), this.store.claims, owner, brain, nowMs)
  }

  async runNightlyDualBrain(opts: Omit<RunDreamInput, 'triggerKind' | 'brain' | 'layer'> & {
    workModelPort?: ChatModelPort & { firstParty?: boolean }
    privateModelPort?: ChatModelPort & { firstParty?: boolean }
  }): Promise<NightlyDualBrainResult> {
    const pause = this.store.knowledgeJournal.isMemoryPaused(opts.owner)
    if (pause.paused) {
      return {
        skipped: true,
        reason: 'memory_paused',
        work: { skipped: true, reason: 'memory_paused', layer: 'L2_nightly' },
        private: { skipped: true, reason: 'memory_paused', layer: 'L2_nightly' },
        morningNote: formatMorningNoteSummary({ pagesUpdated: 0 }),
      }
    }

    const devState = opts.deviceState ?? this.deviceStateProvider?.()
    const guard = evaluateNightlyDeviceGuard(devState, { requireIdleAndCharging: opts.requireIdleAndCharging })
    if (!guard.allowed) {
      const reason = guard.reason ?? 'device_not_ready'
      return {
        skipped: true,
        reason,
        work: { skipped: true, reason, layer: 'L2_nightly' },
        private: { skipped: true, reason, layer: 'L2_nightly' },
        morningNote: formatMorningNoteSummary({ pagesUpdated: 0 }),
      }
    }

    const minIntervalMs = opts.minIntervalMs ?? (opts.requireIdleAndCharging ? 8 * 3_600_000 : undefined)
    const workRes = await this.runDream({
      ...opts,
      minIntervalMs,
      triggerKind: 'nightly',
      layer: 'L2_nightly',
      brain: 'work',
      modelPort: opts.workModelPort ?? (opts.modelPort === undefined && Object.hasOwn(opts, 'workModelPort') ? null : opts.modelPort),
    })

    const rawPrivateCandidate = opts.privateModelPort ?? opts.modelPort
    const resolvedPrivateModel = opts.privateModelPort
      ? opts.privateModelPort
      : (rawPrivateCandidate?.firstParty === true && isFirstPartyDreamModel(rawPrivateCandidate, this.store.context.packRegistry.allFirstPartyModelPrefixes()) ? rawPrivateCandidate : undefined)

    const privateRes = await this.runDream({
      ...opts,
      minIntervalMs,
      triggerKind: 'nightly',
      layer: 'L2_nightly',
      brain: 'private',
      modelPort: resolvedPrivateModel ?? null,
    })

    const totalUpdated = (workRes.run?.pagesUpdated ?? 0) + (privateRes.run?.pagesUpdated ?? 0)
    const promoted = (workRes.promotedClaimIds?.length ?? 0) + (privateRes.promotedClaimIds?.length ?? 0)
    const skippedBoth = workRes.skipped && privateRes.skipped
    const skipReason = skippedBoth && workRes.reason === 'min_interval_not_elapsed' && privateRes.reason === 'min_interval_not_elapsed'
      ? 'min_interval_not_elapsed'
      : undefined
    return {
      skipped: skippedBoth,
      ...(skipReason ? { reason: skipReason } : {}),
      work: workRes,
      private: privateRes,
      morningNote: formatMorningNoteSummary({ pagesUpdated: totalUpdated }, promoted),
    }
  }

  /**
   * Wake-from-Sleep / Startup Overdue Catch-Up Consolidation:
   * Prevents laptop sleep cycles from starving `L2_nightly` and `L3_weekly` distillation.
   * When `L2_nightly` is overdue beyond `overdueNightlyMs` (default 24h), relaxes the 15-min
   * continuous idle gate while still protecting unplugged low-battery devices (`< 25%`).
   */
  async runWakeOrOverdueCatchUp(opts: {
    owner: string
    overdueNightlyMs?: number
    weeklyIntervalMs?: number
    workModelPort?: ChatModelPort & { firstParty?: boolean }
    privateModelPort?: ChatModelPort & { firstParty?: boolean }
    stillAllowed?: () => boolean
    evalRunner?: DreamEvalRunner
    nowMs?: number
  }): Promise<{
    nightlyTriggered: boolean
    weeklyTriggered: boolean
    skippedReason?: string
    nightly?: NightlyDualBrainResult
    weeklyWork?: RunDreamResult
  }> {
    const now = opts.nowMs ?? this.nowMs()
    const overdueNightlyMs = opts.overdueNightlyMs ?? 24 * 3_600_000
    const weeklyIntervalMs = opts.weeklyIntervalMs ?? 7 * 86_400_000
    const pause = this.store.knowledgeJournal.isMemoryPaused(opts.owner)
    if (pause.paused) {
      return { nightlyTriggered: false, weeklyTriggered: false, skippedReason: 'memory_paused' }
    }
    const devState = this.deviceStateProvider?.()
    const isCharging = devState?.isCharging ?? devState?.charging ?? true
    const battery = devState?.batteryPercent
    if (!isCharging && typeof battery === 'number' && battery < DREAM_NIGHTLY_MIN_BATTERY_PERCENT) {
      return { nightlyTriggered: false, weeklyTriggered: false, skippedReason: 'low_battery_unplugged' }
    }

    const lastNightlyAt = this.store.ops.getLastDreamRunAt(opts.owner, 'L2_nightly', { brain: 'work' })
    // A night without a reader recorded a run but left its evidence unread. It is due again once one is available.
    const readerReturned = maintenanceReceipt(this.store, opts.owner, 'nightly:work').reason === 'no_reading_source'
      && this.store.context.services.readingModels?.describe()?.available === true
    const nightlyOverdue = lastNightlyAt === null || now - lastNightlyAt >= overdueNightlyMs || readerReturned
    let nightly: NightlyDualBrainResult | undefined
    if (nightlyOverdue) {
      nightly = await this.runNightlyDualBrain({
        owner: opts.owner,
        minIntervalMs: readerReturned ? 0 : 8 * 3_600_000,
        deviceState: {
          isIdle: true,
          idleSeconds: Math.max(900, devState?.idleSeconds ?? 900),
          isCharging,
          charging: isCharging,
          ...(battery !== undefined ? { batteryPercent: battery } : {}),
        },
        ...(Object.hasOwn(opts, 'workModelPort') ? { workModelPort: opts.workModelPort } : {}),
        ...(opts.stillAllowed ? { stillAllowed: opts.stillAllowed } : {}),
        ...(opts.privateModelPort ? { privateModelPort: opts.privateModelPort } : {}),
        ...(opts.evalRunner ? { evalRunner: opts.evalRunner } : {}),
        nowMs: now,
      })
    }

    const lastWeeklyAt = this.store.ops.getLastDreamRunAt(opts.owner, 'L3_weekly')
    const weeklyOverdue = lastWeeklyAt === null || now - lastWeeklyAt >= weeklyIntervalMs
    let weeklyWork: RunDreamResult | undefined
    if (weeklyOverdue) {
      weeklyWork = await this.runDream({
        owner: opts.owner,
        triggerKind: 'manual',
        layer: 'L3_weekly',
        brain: 'work',
        ...(opts.evalRunner ? { evalRunner: opts.evalRunner } : {}),
        nowMs: now,
      })
      if (opts.privateModelPort) {
        await this.runDream({
          owner: opts.owner,
          triggerKind: 'manual',
          layer: 'L3_weekly',
          brain: 'private',
          ...(opts.evalRunner ? { evalRunner: opts.evalRunner } : {}),
          nowMs: now,
        })
      }
    }

    return {
      nightlyTriggered: nightlyOverdue && Boolean(
        nightly && (!nightly.skipped || nightly.work.run?.status === 'committed' || nightly.private.run?.status === 'committed'),
      ),
      weeklyTriggered: weeklyOverdue && Boolean(
        weeklyWork && (!weeklyWork.skipped || weeklyWork.run?.status === 'committed'),
      ),
      ...(nightly ? { nightly } : {}),
      ...(weeklyWork ? { weeklyWork } : {}),
    }
  }

  async runDream(input: RunDreamInput): Promise<RunDreamResult> {
    const pause = this.store.knowledgeJournal.isMemoryPaused(input.owner)
    if (pause.paused) {
      return { skipped: true, reason: 'memory_paused' }
    }

    const layer = inferDreamLayer(input.triggerKind, input.layer)
    const brain: BrainKind = input.brain ?? 'work'

    if (layer === 'L2_nightly' && (input.requireIdleAndCharging || input.requireDeviceGuard || input.deviceState !== undefined)) {
      const devState = input.deviceState ?? this.deviceStateProvider?.()
      const guard = evaluateNightlyDeviceGuard(devState, { requireIdleAndCharging: input.requireIdleAndCharging })
      if (!guard.allowed) {
        return { skipped: true, reason: guard.reason ?? 'device_not_ready', layer }
      }
    }

    if (brain === 'private' && input.modelPort && (input.modelPort.firstParty !== true || !isFirstPartyDreamModel(input.modelPort, this.store.context.packRegistry.allFirstPartyModelPrefixes()))) {
      throw new Error(`Loophole 6 blocked: private brain dream requires a firstParty model (got '${input.modelPort.model}')`)
    }

    await this.dualBrain.init()
    const repoDir = this.dualBrain.repoDirFor(brain)
    const now = input.nowMs ?? this.nowMs()
    const nowIso = new Date(now).toISOString()

    if (layer === 'L2_nightly' && input.minIntervalMs && input.minIntervalMs > 0) {
      const dbCheck = this.getDb()
      if (dbCheck) {
        try {
          const lastNightly = dbCheck.prepare(`
            SELECT created_at FROM kb_dream_runs
            WHERE owner = ? AND branch_name LIKE ? AND trigger_kind = 'nightly' AND status = 'committed'
            ORDER BY created_at DESC LIMIT 1
          `).get(input.owner, `dream/${brain}/%`) as { created_at?: number } | undefined
          if (lastNightly?.created_at && now - Number(lastNightly.created_at) < input.minIntervalMs) {
            return { skipped: true, reason: 'min_interval_not_elapsed', layer }
          }
        } catch {
          // kb_dream_runs optional
        }
      }
    }

    let l0Check: L0RealtimeCheckResult | undefined
    if (layer === 'L0_realtime') {
      l0Check = this.runL0RealtimeChecks(input.owner, brain, now)
    }

    await this.dualBrain.flushBrainWrites(brain)
    return runDreamInWorktree(
      {
        store: this.store,
        dualBrain: this.dualBrain,
        nowMs: this.nowMs,
        regressionDir: this.regressionDir,
        tombstoneFilePath: this.tombstoneFilePath,
        nightlyReading: this.nightlyReading,
        defaultConsolidate: this.defaultConsolidate,
        defaultEvalRunner: this.defaultEvalRunner,
        skillsDir: this.skillsDir,
        enableShadowReplayGate: this.enableShadowReplayGate,
        shadowSampleLimit: this.shadowSampleLimit,
        toolRegistry: this.toolRegistry,
        persistMorningNote: (owner, b, note, atMs) => this.persistMorningNote(owner, b, note, atMs),
      },
      input,
      { brain, layer, repoDir, now, nowIso, l0Check, db: this.getDb() },
    )
  }

  private persistMorningNote(owner: string, brain: BrainKind, morningNote: string, atMs: number): void {
    const db = this.getDb()
    if (!db) return
    try {
      db.prepare(`
        INSERT INTO kb_brain_notes(owner, brain, note_key, note_value, updated_at)
        VALUES (?, ?, 'morning_note', ?, ?)
        ON CONFLICT(owner, brain, note_key) DO UPDATE SET note_value = excluded.note_value, updated_at = excluded.updated_at
      `).run(owner, brain, morningNote, atMs)
    } catch { /* kb_brain_notes optional in pre-041 mocks */ }
  }

  getDreamDiff(owner: string, dreamId: string): DreamDiffResult {
    const run = this.store.knowledgeJournal.getDreamRun(owner, dreamId)
    if (!run) {
      throw new Error(`Dream run not found: ${dreamId}`)
    }
    const brain = inferBrainFromBranch(run.branchName)
    const repoDir = this.dualBrain.repoDirFor(brain)
    const diff = run.headSha && run.headSha !== run.baseSha
      ? runGit(repoDir, ['diff', run.baseSha, run.headSha])
      : ''
    return {
      dreamId: run.dreamId,
      brain,
      status: run.status,
      pagesUpdated: run.pagesUpdated,
      baseSha: run.baseSha,
      headSha: run.headSha,
      diffSummary: run.diffSummary,
      filesChanged: run.filesChanged,
      diff,
    }
  }

  canRevertDreamRun(run: KbDreamRunRecord): boolean {
    return canRevertDreamRun(this.store, this.dualBrain, run)
  }

  revertDreamRun(
    owner: string,
    dreamId: string,
    opts: { reason?: string, nowMs?: number, expected?: KbDreamRunRecord } = {},
  ): Promise<RevertDreamResult> {
    return revertDreamRunFlow(
      {
        store: this.store,
        dualBrain: this.dualBrain,
        nowMs: this.nowMs,
        regressionDir: this.regressionDir,
        tombstoneFilePath: this.tombstoneFilePath,
        getDb: () => this.getDb(),
      },
      owner,
      dreamId,
      opts,
    )
  }
}
