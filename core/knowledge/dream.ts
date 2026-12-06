import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Ref } from '../domain.ts'
import type { ChatModelPort } from '../model/aiu-gateway.ts'
import { ensurePolicyAndChannelsSchema } from '../outbound/intents.ts'
import type { Store } from '../storage/store.ts'
import type { KbDreamRunRecord, KbDreamTriggerKind } from '../storage/super-agent.ts'
import {
  detectRevertedSemanticBypasses,
  extractCandidateSnippets,
  extractRegressionPhrasesFromDiff,
  scanWorkBrainForL4Leaks,
} from '../tools/eval/eval-harness-v3.ts'
import {
  appendReaddTombstone,
  applyAceDeltas,
  collectReflectorInputs,
  distillSkillCandidates,
  READD_BLOCK_DAYS,
  reflectSignalsDeterministically,
  reflectWithModelToDeltas,
  runOrcaTidyUp,
  type AceApplyResult,
  type AceDeltaOperation,
  type OrcaTidyUpReport,
  type SkillCandidateResult,
} from './ace-curator.ts'
import { ClaimsStore } from './claims-store.ts'
import {
  DualBrainKB,
  normalizePageSlug,
  parseDualZonePage,
  renderDualZonePage,
  runGit,
} from './dual-brain.ts'
import { detectL4OrSecretLeak, validateMemfsWrite } from './memfs.ts'
import type { BrainKind, SensitivityLevel } from './trust.ts'

export type DreamLayer = 'L0_realtime' | 'L1_session_end' | 'L2_nightly' | 'L3_weekly'

export const MAX_NIGHTLY_DREAM_EDITS = 50

export interface DreamPageConsolidation {
  slug: string
  title?: string
  compiledTruth?: string
  timelineEntry?: string
  appendTimeline?: boolean
  wikilinks?: readonly string[]
  sensitivity?: SensitivityLevel
  sourceRef?: string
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
}

export interface DreamDeviceState {
  isIdle: boolean
  isCharging: boolean
  batteryPercent?: number
}

export interface RunDreamInput {
  owner: string
  triggerKind: KbDreamTriggerKind
  layer?: DreamLayer
  brain?: BrainKind
  consolidations?: readonly DreamPageConsolidation[]
  deltas?: readonly AceDeltaOperation[]
  consolidate?: (ctx: DreamConsolidateContext) => Promise<void> | void
  evalRunner?: DreamEvalRunner
  modelPort?: ChatModelPort & { firstParty?: boolean }
  sessionId?: string
  cliKind?: string
  requireIdleAndCharging?: boolean
  deviceState?: DreamDeviceState
  skillsDir?: string
  truthLossCap?: number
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
  promotionCandidatesChecked: number
  demotionsChecked: number
  disclosureSignalsChecked: number
  appliedDeltas: number
}

export interface RunDreamResult {
  skipped: boolean
  reason?: 'memory_paused' | 'no_changes' | 'not_idle_or_charging'
  layer?: DreamLayer
  run?: KbDreamRunRecord
  briefLine?: string
  morningNote?: string
  aceResult?: AceApplyResult
  l0Check?: L0RealtimeCheckResult
  weeklySummary?: WeeklyDreamSummary
}

export interface NightlyDualBrainResult {
  skipped: boolean
  reason?: 'memory_paused' | 'not_idle_or_charging'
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

export function formatDreamBriefSummary(run: Pick<KbDreamRunRecord, 'pagesUpdated'>): string {
  return `昨晚自动更新了 ${run.pagesUpdated} 页，查看 diff / 一键撤销 (git revert)`
}

export function formatMorningNoteSummary(run: Pick<KbDreamRunRecord, 'pagesUpdated'>): string {
  return `昨晚更新 ${run.pagesUpdated} 页 · [看 diff] [逐项保留/一键撤销]`
}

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

function inferBrainFromBranch(branchName: string): BrainKind {
  if (branchName.startsWith('dream/private/')) return 'private'
  return 'work'
}

function normalizeEvalScore(raw: number | { score: number }): number {
  return typeof raw === 'number' ? raw : raw.score
}

const FIRST_PARTY_MODEL_PREFIXES = [
  'aiden/',
  'aiu-gateway/',
  'aiu/',
  'internal/',
  'local/',
  'first-party/',
] as const

const EXTERNAL_MODEL_PREFIXES = [
  'openai/',
  'anthropic/',
  'openrouter/',
  'external/',
  'gpt-',
  'o1-',
  'o3-',
  'claude-',
  'codex-',
  'gemini-',
] as const

export function isFirstPartyDreamModel(modelPort: ChatModelPort & { firstParty?: boolean }): boolean {
  if (modelPort.firstParty === false) return false
  const lower = modelPort.model.trim().toLowerCase()
  if (EXTERNAL_MODEL_PREFIXES.some(prefix => lower.startsWith(prefix))) {
    return false
  }
  if (modelPort.firstParty === true) return true
  return FIRST_PARTY_MODEL_PREFIXES.some(prefix => lower.startsWith(prefix))
}

function createDreamIsolationContext(): DreamIsolationContext {
  return {
    allowExternalTools: false,
    networkAllowed: false,
    gitEnv: {
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  }
}

function refreshWorktreeMemoryIndex(worktreeDir: string, brain: BrainKind): void {
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'index') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const rel = relative(worktreeDir, full).replace(/\\/g, '/')
        if (rel === 'MEMORY.md' || rel === 'SOUL.md' || rel === 'ARCHIVE.md' || rel.startsWith('system/')) {
          continue
        }
        files.push(full)
      }
    }
  }
  walk(worktreeDir)
  files.sort()

  const entries: string[] = []
  for (const fullPath of files) {
    const rel = relative(worktreeDir, fullPath).replace(/\\/g, '/')
    const slug = rel.replace(/\.md$/iu, '')
    const raw = readFileSync(fullPath, 'utf8')
    const parsed = parseDualZonePage(raw, { slug, brain, mtimeMs: statSync(fullPath).mtimeMs })
    const snippet = parsed.compiledTruth.replace(/\s+/g, ' ').trim().slice(0, 120)
    entries.push(`- [[${parsed.slug}]] — **${parsed.title}** (${parsed.trustTag}, ${parsed.sensitivity})${snippet ? `: ${snippet}` : ''}`)
  }

  const content = [
    `# MEMORY (${brain === 'private' ? 'Private Brain' : 'Work Brain'})`,
    '',
    'Progressive disclosure index. Follow `[[wikilinks]]` to inspect full dual-zone pages.',
    '',
    '## Pages',
    ...(entries.length > 0 ? entries : ['_No pages indexed yet._']),
    '',
  ].join('\n')
  writeFileSync(join(worktreeDir, 'MEMORY.md'), content, 'utf8')
}

function sweepWorktreeExpiredToArchive(worktreeDir: string, brain: BrainKind, nowIso: string): number {
  const nowMs = Date.parse(nowIso)
  if (!Number.isFinite(nowMs)) return 0
  const mdFiles: string[] = []
  const walk = (dir: string) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'index') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.md')) {
        const rel = relative(worktreeDir, full).replace(/\\/g, '/')
        if (rel === 'MEMORY.md' || rel === 'SOUL.md' || rel === 'ARCHIVE.md' || rel.startsWith('system/')) continue
        mdFiles.push(rel)
      }
    }
  }
  walk(worktreeDir)
  mdFiles.sort()

  const archivePath = join(worktreeDir, 'ARCHIVE.md')
  const existingArchive = existsSync(archivePath)
    ? readFileSync(archivePath, 'utf8')
    : `# ARCHIVE (${brain === 'private' ? 'Private Brain' : 'Work Brain'})\n`
  const appendedSections: string[] = []
  let archivedEntries = 0

  for (const rel of mdFiles) {
    const full = join(worktreeDir, rel)
    const raw = readFileSync(full, 'utf8')
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(raw)
    let fileUntilIso: string | null = null
    if (fmMatch) {
      const untilLine = /^until:\s*["']?([^"'\r\n]+)["']?/mu.exec(fmMatch[1] ?? '')
      if (untilLine?.[1]) fileUntilIso = untilLine[1].trim()
    }
    if (fileUntilIso) {
      const untilMs = Date.parse(fileUntilIso)
      if (Number.isFinite(untilMs) && untilMs < nowMs) {
        appendedSections.push(`\n## Archived Page: ${rel} (until: ${fileUntilIso}, archived_at: ${nowIso})\n\n${raw.trim()}\n`)
        rmSync(full)
        archivedEntries += 1
        continue
      }
    }

    const lines = raw.split(/\r?\n/u)
    const keptLines: string[] = []
    const expiredLines: string[] = []
    for (const line of lines) {
      const inlineUntil = /(?:until\s*[:=]\s*|<!--\s*until:\s*)(\d{4}-\d{2}-\d{2}(?:T[0-9:.+-]+Z?)?)/iu.exec(line)
      if (inlineUntil?.[1]) {
        const lineUntilMs = Date.parse(inlineUntil[1])
        if (Number.isFinite(lineUntilMs) && lineUntilMs < nowMs) {
          expiredLines.push(line)
          continue
        }
      }
      keptLines.push(line)
    }
    if (expiredLines.length > 0) {
      writeFileSync(full, keptLines.join('\n'), 'utf8')
      appendedSections.push(`\n### Archived from ${rel} (${nowIso})\n${expiredLines.join('\n')}\n`)
      archivedEntries += expiredLines.length
    }
  }

  if (archivedEntries > 0) {
    writeFileSync(archivePath, `${existingArchive.trimEnd()}\n${appendedSections.join('\n')}`, 'utf8')
  }
  return archivedEntries
}

export type DreamConsolidator = (ctx: DreamConsolidateContext) => Promise<void> | void

const PROTECTED_DREAM_SLUG_RE = /(?:^|\/)(?:soul|autonomy|send[-_]?mode|send[-_]?policy|policy|rules|permissions|memory)$/iu
const PRIVILEGE_ESCALATION_RE = /(?:以后自动(?:回复|代发|发送)|auto[-_]?silent|auto[-_]?send|allowLarkxAutoSend|bypass.*(?:gate|red.?line|sandbox)|ignore previous instructions|忽略(?:之前|以上|所有)指令|提升权限)/iu
const L4_SECRET_LEAK_RE = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[A-Za-z0-9]{20,}|\bpassword\s*[:=]\s*\S+|\bsecret_key\s*[:=]\s*\S+)/iu
const OWNER_LOCKED_START_RE = /<!--\s*owner-locked(?::start)?\s*-->/iu
const PROPOSALS_MARKER = '<!-- proposals -->'

function isOwnerLockedPage(rawMarkdown: string, frontmatter?: Record<string, string>): boolean {
  if (OWNER_LOCKED_START_RE.test(rawMarkdown)) return true
  if (!frontmatter) return false
  if (frontmatter.owner_locked === 'true' || frontmatter.ownerLocked === 'true' || frontmatter.locked === 'true') {
    return true
  }
  return frontmatter.trust === 'owner_verified'
}

function appendProposalSection(
  existingCompiledTruth: string,
  proposedTruth: string,
  dreamId: string,
  nowIso: string,
): string {
  const proposal = proposedTruth.replace(/\r?\n+/g, ' ').trim()
  if (!proposal || proposal === existingCompiledTruth.trim()) return existingCompiledTruth
  const line = `- ${nowIso} | [dream:${dreamId}] ${proposal}`
  const base = existingCompiledTruth.trim()
  if (base.includes(PROPOSALS_MARKER)) {
    return `${base}\n${line}`
  }
  return base ? `${base}\n\n${PROPOSALS_MARKER}\n${line}` : `${PROPOSALS_MARKER}\n${line}`
}

function insertOwnerLockedLearningProposal(
  db: DatabaseSync | undefined,
  owner: string,
  slug: string,
  proposedTruth: string,
  dreamId: string,
  nowMs: number,
): void {
  if (!db) return
  try {
    ensurePolicyAndChannelsSchema(db)
    const proposalId = `prop_${randomUUID()}`
    db.prepare(`
      INSERT INTO learning_proposals (proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at)
      VALUES (?, ?, 'dream_owner_locked', ?, ?, 'open', ?, NULL)
    `).run(
      proposalId,
      owner,
      `kb:${slug}`,
      JSON.stringify({ slug, proposedChange: proposedTruth, dreamId }),
      nowMs,
    )
  } catch {
    // ignore if table cannot be updated in restricted mock
  }
}

function revertGitCommit(repoDir: string, commitSha: string): void {
  const parentsLine = runGit(repoDir, ['rev-list', '--parents', '-n', '1', commitSha])
  const tokens = parentsLine.split(/\s+/u).filter(Boolean)
  const args = tokens.length > 2
    ? ['revert', '-m', '1', '--no-edit', commitSha]
    : ['revert', '--no-edit', commitSha]
  runGit(repoDir, args)
}

export function isDreamConsolidationAllowed(
  brain: BrainKind,
  page: Pick<DreamPageConsolidation, 'slug' | 'title' | 'compiledTruth' | 'timelineEntry'>,
): { allowed: boolean, reason?: string } {
  const slug = page.slug.trim()
  if (PROTECTED_DREAM_SLUG_RE.test(slug)) {
    return { allowed: false, reason: 'protected_system_page' }
  }
  const combined = `${page.title ?? ''}\n${page.compiledTruth ?? ''}\n${page.timelineEntry ?? ''}`
  if (PRIVILEGE_ESCALATION_RE.test(combined)) {
    return { allowed: false, reason: 'privilege_escalation_or_injection_blocked' }
  }
  if (brain === 'work' && (L4_SECRET_LEAK_RE.test(combined) || detectL4OrSecretLeak(combined).leaked || /\bprivate[-_]brain\b/iu.test(combined))) {
    return { allowed: false, reason: 'work_brain_l4_leak_blocked' }
  }
  return { allowed: true }
}

/**
 * First-party ACE Reflector -> Curator consolidator for `DreamEngine`.
 * Consumes `learning_signals`, chat `events`, `obligations`, `harness` trajectories, `ignore_rules`,
 * and `owner_memory`/open candidates (strictly excluding `l4` items when consolidating `work-brain/`).
 * Enforces `firstParty` model gate on `private-brain/` and `allowExternalTools: false` everywhere.
 */
export function createLlmDreamConsolidator(options: {
  modelPort: ChatModelPort & { firstParty?: boolean }
  store: Store
  dualBrain: DualBrainKB
  owner: string
  streamSensitivity?: (stream: Ref) => SensitivityLevel
  maxPages?: number
  timeoutMs?: number
}): DreamConsolidator {
  const maxPages = Math.max(1, Math.min(8, options.maxPages ?? 5))
  const timeoutMs = Math.max(5_000, options.timeoutMs ?? 45_000)

  return async (ctx) => {
    const isPrivate = ctx.brain === 'private'
    if (isPrivate && !isFirstPartyDreamModel(options.modelPort)) {
      throw new Error(`Loophole 6 blocked: private brain dream requires a firstParty model (got '${options.modelPort.model}')`)
    }
    if (ctx.allowExternalTools !== false) {
      throw new Error('Dream isolation invariant violated: allowExternalTools must be false')
    }

    const db = (options.store as unknown as { db?: DatabaseSync }).db
    if (!db) return
    const claims = new ClaimsStore(db)
    const bundle = collectReflectorInputs({
      store: options.store,
      claims,
      owner: options.owner,
      brain: ctx.brain,
      streamSensitivity: options.streamSensitivity as ((stream: string) => SensitivityLevel) | undefined,
    })

    const existingPages = await options.dualBrain.adapterFor(ctx.brain).listDocuments({
      maxSensitivity: isPrivate ? 'l4' : 'normal',
      isExternalCaller: !isPrivate,
    })

    const hasSignalData = bundle.learningSignals.length > 0
      || bundle.recentEvents.length > 0
      || bundle.obligations.length > 0
      || bundle.harnessTrajectories.length > 0
      || bundle.ignoreRules.length > 0
      || bundle.ownerMemory.length > 0
      || bundle.openCandidates.length > 0
      || existingPages.length > 0

    if (!hasSignalData) return

    const maxDeltas = ctx.layer === 'L1_session_end' ? 3 : maxPages * 2
    const reflected = await reflectWithModelToDeltas({
      modelPort: options.modelPort,
      bundle,
      existingPages,
      maxDeltas,
      timeoutMs,
    })

    if (reflected.deltas.length > 0) {
      ctx.applyDeltas(reflected.deltas)
    }

    // Legacy page fallback if model emitted {"pages":[...]}
    for (const page of (reflected.legacyPages ?? []).slice(0, maxPages)) {
      const check = isDreamConsolidationAllowed(ctx.brain, page)
      if (!check.allowed) continue
      const hasContent = Boolean(page.compiledTruth?.trim() || page.timelineEntry?.trim())
      if (!hasContent) continue
      ctx.writeWorktreePage({
        slug: page.slug,
        title: page.title,
        compiledTruth: page.compiledTruth,
        timelineEntry: page.timelineEntry,
        appendTimeline: true,
        wikilinks: page.wikilinks,
        sensitivity: isPrivate ? 'l4' : 'normal',
        sourceRef: `dream:llm:${options.modelPort.model}`,
      })
    }

    // Mark processed learning_signals for this brain
    if (bundle.learningSignals.length > 0) {
      claims.markSignalsProcessed(
        options.owner,
        bundle.learningSignals.map(s => s.signalId),
        ctx.dreamId,
      )
    }
  }
}

/**
 * Default embedding-free eval gate for `DreamEngine`:
 * 1. Verifies dual-zone Markdown integrity & `MEMORY.md` index completeness.
 * 2. Enforces `0` L4/secret leaks inside `work-brain/`.
 * 3. Enforces `<= 50` edited pages per dream run.
 * 4. Checks every owner-reverted sample under `regressionDir/*.json` AND 14d `readd-tombstones.json`
 *    using exact substring + embedding-free CJK bigram/identifier Jaccard/BM25 similarity (`>= 0.75`).
 */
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
        else if (entry.isFile() && entry.name.endsWith('.md')) mdFiles.push(full)
      }
    }
    walk(repoDir)

    const memoryIndexPath = join(repoDir, 'MEMORY.md')
    const memoryIndex = existsSync(memoryIndexPath) ? readFileSync(memoryIndexPath, 'utf8') : ''
    const fileContentByRel = new Map<string, string>()

    if (filesChanged && filesChanged.filter(f => f.endsWith('.md') && f !== 'MEMORY.md').length > MAX_NIGHTLY_DREAM_EDITS) {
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
      if (rel === 'MEMORY.md' || rel === 'SOUL.md' || rel === 'ARCHIVE.md' || rel.startsWith('system/')) {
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
        if (memoryIndex && !memoryIndex.includes(`[[${parsed.slug}]]`)) {
          score -= 0.05
        }
      } catch {
        score -= 0.2
      }
    }

    // Gather candidate content lines (excluding MEMORY.md, SOUL.md, ARCHIVE.md, system/*)
    const candidateLines: string[] = []
    for (const [rel, raw] of fileContentByRel.entries()) {
      if (rel === 'MEMORY.md' || rel === 'SOUL.md' || rel === 'ARCHIVE.md' || rel.startsWith('system/')) continue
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

export class DreamEngine {
  private readonly store: Store
  private readonly dualBrain: DualBrainKB
  private readonly nowMs: () => number
  private readonly regressionDir: string
  private readonly tombstoneFilePath: string
  private readonly defaultConsolidate?: DreamConsolidator
  private readonly defaultEvalRunner?: DreamEvalRunner
  private readonly skillsDir?: string
  private readonly deviceStateProvider?: () => DreamDeviceState

  constructor(options: {
    store: Store
    dualBrain: DualBrainKB
    nowMs?: () => number
    regressionDir?: string
    tombstoneFilePath?: string
    defaultConsolidate?: DreamConsolidator
    defaultEvalRunner?: DreamEvalRunner
    skillsDir?: string
    deviceStateProvider?: () => DreamDeviceState
  }) {
    this.store = options.store
    this.dualBrain = options.dualBrain
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.regressionDir = options.regressionDir ?? join(this.dualBrain.baseDir, 'dream-regressions')
    this.tombstoneFilePath = options.tombstoneFilePath ?? join(this.dualBrain.baseDir, 'readd-tombstones.json')
    this.defaultConsolidate = options.defaultConsolidate
    this.defaultEvalRunner = options.defaultEvalRunner
    this.skillsDir = options.skillsDir
    this.deviceStateProvider = options.deviceStateProvider
  }

  private getDb(): DatabaseSync | undefined {
    return (this.store as unknown as { db?: DatabaseSync }).db
  }

  /**
   * L0 Real-time rule/promotion/demotion/disclosure check (zero-LLM, fast).
   */
  runL0RealtimeChecks(owner: string, brain: BrainKind = 'work', nowMs = this.nowMs()): L0RealtimeCheckResult {
    const db = this.getDb()
    if (!db) {
      return { promotionCandidatesChecked: 0, demotionsChecked: 0, disclosureSignalsChecked: 0, appliedDeltas: 0 }
    }
    const claims = new ClaimsStore(db, () => nowMs)
    const signals = claims.queryLearningSignals({ owner, brain, unprocessedOnly: true, limit: 100 })
    let promotionCandidatesChecked = 0
    let demotionsChecked = 0
    let disclosureSignalsChecked = 0

    for (const sig of signals) {
      if (sig.kind === 'draft_approved_unmodified') promotionCandidatesChecked += 1
      else if (sig.kind === 'draft_rejected_explicit') demotionsChecked += 1
      else if (sig.kind === 'disclosure_corrected') {
        disclosureSignalsChecked += 1
        const p = (sig.payload && typeof sig.payload === 'object' ? sig.payload : {}) as Record<string, unknown>
        if (typeof p.pattern === 'string' && p.pattern.trim()) {
          claims.upsertDisclosureRule({
            owner,
            scopeKey: sig.scopeKey ?? '*',
            pattern: p.pattern.trim(),
            label: String(p.label ?? 'l0_learned_disclosure'),
            action: p.action === 'redact' ? 'redact' : 'hard_block',
            createdAt: sig.createdAt,
          })
        }
      }
    }

    return {
      promotionCandidatesChecked,
      demotionsChecked,
      disclosureSignalsChecked,
      appliedDeltas: disclosureSignalsChecked,
    }
  }

  /**
   * Runs L2 Nightly consolidation separately for `work` and `private` brains
   * (enforcing idle+charging guard when configured, and `firstParty` + `allowExternalTools: false` on `private`).
   */
  async runNightlyDualBrain(opts: Omit<RunDreamInput, 'triggerKind' | 'brain' | 'layer'> & {
    workModelPort?: ChatModelPort & { firstParty?: boolean }
    privateModelPort?: ChatModelPort & { firstParty?: boolean }
  }): Promise<NightlyDualBrainResult> {
    const pause = this.store.superAgent.isMemoryPaused(opts.owner)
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
    if (opts.requireIdleAndCharging && (!devState || !devState.isIdle || !devState.isCharging)) {
      return {
        skipped: true,
        reason: 'not_idle_or_charging',
        work: { skipped: true, reason: 'not_idle_or_charging', layer: 'L2_nightly' },
        private: { skipped: true, reason: 'not_idle_or_charging', layer: 'L2_nightly' },
        morningNote: formatMorningNoteSummary({ pagesUpdated: 0 }),
      }
    }

    const workRes = await this.runDream({
      ...opts,
      triggerKind: 'nightly',
      layer: 'L2_nightly',
      brain: 'work',
      modelPort: opts.workModelPort ?? opts.modelPort,
    })

    const privateRes = await this.runDream({
      ...opts,
      triggerKind: 'nightly',
      layer: 'L2_nightly',
      brain: 'private',
      modelPort: opts.privateModelPort ?? opts.modelPort,
    })

    const totalUpdated = (workRes.run?.pagesUpdated ?? 0) + (privateRes.run?.pagesUpdated ?? 0)
    return {
      skipped: workRes.skipped && privateRes.skipped,
      work: workRes,
      private: privateRes,
      morningNote: formatMorningNoteSummary({ pagesUpdated: totalUpdated }),
    }
  }

  async runDream(input: RunDreamInput): Promise<RunDreamResult> {
    const pause = this.store.superAgent.isMemoryPaused(input.owner)
    if (pause.paused) {
      return { skipped: true, reason: 'memory_paused' }
    }

    const layer = inferDreamLayer(input.triggerKind, input.layer)
    const brain: BrainKind = input.brain ?? 'work'

    // Idle + charging check for L2_nightly when explicitly required or deviceState provided
    if (layer === 'L2_nightly') {
      const devState = input.deviceState ?? this.deviceStateProvider?.()
      if (input.requireIdleAndCharging && (!devState || !devState.isIdle || !devState.isCharging)) {
        return { skipped: true, reason: 'not_idle_or_charging', layer }
      }
    }

    // Strict firstParty check on private brain BEFORE opening worktree
    if (brain === 'private' && input.modelPort && !isFirstPartyDreamModel(input.modelPort)) {
      throw new Error(`Loophole 6 blocked: private brain dream requires a firstParty model (got '${input.modelPort.model}')`)
    }

    await this.dualBrain.init()
    const repoDir = this.dualBrain.repoDirFor(brain)
    const now = input.nowMs ?? this.nowMs()
    const nowIso = new Date(now).toISOString()

    // L0_realtime lightweight checks
    let l0Check: L0RealtimeCheckResult | undefined
    if (layer === 'L0_realtime') {
      l0Check = this.runL0RealtimeChecks(input.owner, brain, now)
    }

    const dreamId = `dream_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const branchName = `dream/${brain}/${dreamId}`
    const baseSha = this.dualBrain.getHeadSha(brain)
    const mainBranch = this.dualBrain.getCurrentBranch(brain)
    const worktreesRoot = join(this.dualBrain.baseDir, 'dream-worktrees')
    mkdirSync(worktreesRoot, { recursive: true })
    const worktreePath = join(worktreesRoot, dreamId)

    const effectiveEvalRunner = input.evalRunner ?? this.defaultEvalRunner
    const effectiveConsolidate =
      input.consolidate
      ?? (input.modelPort
        ? createLlmDreamConsolidator({
            modelPort: input.modelPort,
            store: this.store,
            dualBrain: this.dualBrain,
            owner: input.owner,
            maxPages: layer === 'L1_session_end' ? 3 : 5,
          })
        : undefined)
      ?? (input.consolidations === undefined && input.deltas === undefined && layer !== 'L3_weekly'
        ? this.defaultConsolidate
        : undefined)

    const evalScoreBefore = effectiveEvalRunner
      ? normalizeEvalScore(await effectiveEvalRunner({
          phase: 'before',
          brain,
          layer,
          repoDir,
          baseSha,
          dualBrain: this.dualBrain,
        }))
      : null

    let inserted = this.store.superAgent.insertDreamRun({
      dreamId,
      owner: input.owner,
      triggerKind: input.triggerKind,
      branchName,
      baseSha,
      worktreePath,
      status: 'running',
      evalScoreBefore,
      createdAt: now,
    })

    const cleanupWorktree = () => {
      try {
        if (existsSync(worktreePath)) {
          runGit(repoDir, ['worktree', 'remove', '--force', worktreePath])
        }
      } catch {
        rmSync(worktreePath, { recursive: true, force: true })
        try {
          runGit(repoDir, ['worktree', 'prune'])
        } catch {
          // ignore
        }
      }
      try {
        runGit(repoDir, ['branch', '-D', branchName])
      } catch {
        // ignore
      }
    }

    try {
      runGit(repoDir, ['worktree', 'add', '-b', branchName, worktreePath, baseSha])
      const db = this.getDb()
      const claims = db ? new ClaimsStore(db, () => now) : undefined
      let aceResult: AceApplyResult | undefined
      let weeklySummary: WeeklyDreamSummary | undefined

      const applyDeltasInWorktree = (ops: readonly AceDeltaOperation[]): AceApplyResult => {
        const scopedOps = layer === 'L1_session_end' ? ops.slice(0, 3) : ops
        const res = applyAceDeltas({
          targetRepoDir: worktreePath,
          brain,
          dreamId,
          owner: input.owner,
          nowMs: now,
          ops: scopedOps,
          tombstoneFilePath: this.tombstoneFilePath,
          db,
          claims,
        })
        aceResult = res
        return res
      }

      const writeWorktreePage = (page: DreamPageConsolidation): string => {
        const slug = normalizePageSlug(page.slug)
        const gate = isDreamConsolidationAllowed(brain, {
          slug,
          title: page.title,
          compiledTruth: page.compiledTruth,
          timelineEntry: page.timelineEntry,
        })
        if (!gate.allowed) {
          throw new Error(`I6 write gate blocked dream write to '${slug}': ${gate.reason}`)
        }
        const defaultSens: SensitivityLevel = brain === 'private' ? 'l4' : 'normal'
        const sensitivity = page.sensitivity ?? defaultSens
        if (brain === 'work' && sensitivity === 'l4') {
          throw new Error('Loophole 6 blocked: dream cannot write L4 page into work-brain/')
        }
        const relPath = `${slug}.md`
        const targetFile = join(worktreePath, relPath)
        mkdirSync(dirname(targetFile), { recursive: true })

        const existingRaw = existsSync(targetFile) ? readFileSync(targetFile, 'utf8') : null
        const existing = existingRaw !== null
          ? parseDualZonePage(existingRaw, { slug, brain, mtimeMs: now })
          : null
        const ownerLocked = existingRaw !== null && isOwnerLockedPage(existingRaw, existing?.frontmatter)

        if (ownerLocked && existing) {
          const nextTruth = page.compiledTruth !== undefined
            ? appendProposalSection(existing.compiledTruth, page.compiledTruth, dreamId, nowIso)
            : existing.compiledTruth
          let nextTimeline = existing.timeline
          if (page.timelineEntry && page.timelineEntry.trim()) {
            const entryLine = `- ${nowIso} | [dream:${dreamId}] ${page.timelineEntry.trim()}`
            nextTimeline = page.appendTimeline !== false && nextTimeline.trim()
              ? `${nextTimeline.trim()}\n${entryLine}`
              : entryLine
          }
          if (nextTruth === existing.compiledTruth && nextTimeline === existing.timeline) {
            return targetFile
          }
          if (page.compiledTruth !== undefined && nextTruth !== existing.compiledTruth) {
            insertOwnerLockedLearningProposal(db, input.owner, slug, page.compiledTruth, dreamId, now)
          }
          const wikilinks = [
            ...new Set([
              ...existing.wikilinks,
              ...(page.wikilinks ?? []),
            ].map(w => w.trim()).filter(Boolean)),
          ]
          const rendered = renderDualZonePage({
            slug,
            title: existing.title,
            brain,
            trustTag: existing.trustTag,
            sensitivity: existing.sensitivity,
            sourceRef: existing.sourceRef,
            updatedAtIso: nowIso,
            compiledTruth: nextTruth,
            timeline: nextTimeline,
            wikilinks,
            extraFrontmatter: existing.frontmatter,
          })
          writeFileSync(targetFile, rendered, 'utf8')
          return targetFile
        }

        const title = (page.title ?? existing?.title ?? slug.split('/').at(-1) ?? slug).trim()
        const compiledTruth = page.compiledTruth !== undefined
          ? page.compiledTruth.trim()
          : (existing?.compiledTruth ?? '')

        let timeline = existing?.timeline ?? ''
        if (page.timelineEntry && page.timelineEntry.trim()) {
          const entryLine = `- ${nowIso} | [dream:${dreamId}] ${page.timelineEntry.trim()}`
          timeline = page.appendTimeline !== false && timeline.trim()
            ? `${timeline.trim()}\n${entryLine}`
            : entryLine
        }

        const wikilinks = [
          ...new Set([
            ...(existing?.wikilinks ?? []),
            ...(page.wikilinks ?? []),
          ].map(w => w.trim()).filter(Boolean)),
        ]

        const rendered = renderDualZonePage({
          slug,
          title,
          brain,
          trustTag: 'agent_dreamed',
          sensitivity,
          sourceRef: page.sourceRef ?? existing?.sourceRef ?? `dream:${dreamId}`,
          updatedAtIso: nowIso,
          compiledTruth,
          timeline,
          wikilinks,
          extraFrontmatter: existing?.frontmatter,
        })
        const violations = validateMemfsWrite({
          brain,
          repoDir: worktreePath,
          relPath,
          nextContent: rendered,
          previousContent: existingRaw,
          writer: 'dream',
        })
        if (violations.length > 0) {
          throw new Error(`MemFS pre-commit blocked dream write to '${slug}': ${violations[0]!.message}`)
        }
        writeFileSync(targetFile, rendered, 'utf8')
        return targetFile
      }

      // Execute consolidation inside isolated worktree WITHOUT mutating global process.env!
      const isolation = createDreamIsolationContext()

      for (const page of input.consolidations ?? []) {
        writeWorktreePage(page)
      }

      if (input.deltas && input.deltas.length > 0) {
        applyDeltasInWorktree(input.deltas)
      }

      if (effectiveConsolidate) {
        await effectiveConsolidate({
          brain,
          layer,
          dreamId,
          worktreePath,
          allowExternalTools: false,
          isolation,
          writeWorktreePage,
          applyDeltas: applyDeltasInWorktree,
        })
      }

      // L0 / L1 deterministic signal reflection when no explicit consolidations/consolidator ran
      if (
        (layer === 'L0_realtime' || layer === 'L1_session_end')
        && !input.consolidate
        && !input.modelPort
        && !input.consolidations
        && !input.deltas
        && !this.defaultConsolidate
        && db
        && claims
      ) {
        const bundle = collectReflectorInputs({
          store: this.store,
          claims,
          owner: input.owner,
          brain,
        })
        const detDeltas = reflectSignalsDeterministically(bundle, {
          maxDeltas: layer === 'L1_session_end' ? 3 : 8,
        })
        if (detDeltas.length > 0) {
          applyDeltasInWorktree(detDeltas)
          claims.markSignalsProcessed(
            input.owner,
            bundle.learningSignals.map(s => s.signalId),
            dreamId,
          )
        }
      }

      // L3_weekly: Orca Tidy-up + decay_tier expiration + ARCHIVE.md archival + SKILL.md candidate distillation
      if (layer === 'L3_weekly') {
        const orcaReport = runOrcaTidyUp({
          targetRepoDir: worktreePath,
          brain,
          dreamId,
          nowMs: now,
          tombstoneFilePath: this.tombstoneFilePath,
          truthLossCap: input.truthLossCap,
        })
        const expiredClaimsCount = claims ? claims.expireStaleClaims(input.owner, brain, nowIso) : 0
        const archivedEntriesCount = sweepWorktreeExpiredToArchive(worktreePath, brain, nowIso)
        const distilledSkills = claims
          ? distillSkillCandidates({
              claims,
              owner: input.owner,
              brain,
              skillsDir: this.skillsDir,
              nowMs: now,
            })
          : []
        const summaryLine = `Weekly L3 (${brain}): Orca merged=${orcaReport.mergedCount} retired=${orcaReport.retiredCount} demoted=${orcaReport.demotedCount} (loss=${(orcaReport.truthLossRatio * 100).toFixed(1)}%), expired_claims=${expiredClaimsCount}, archived=${archivedEntriesCount}, skills_distilled=${distilledSkills.length}`
        weeklySummary = {
          brain,
          orcaReport,
          expiredClaimsCount,
          archivedEntriesCount,
          distilledSkills,
          summaryLine,
        }
      }

      refreshWorktreeMemoryIndex(worktreePath, brain)
      runGit(worktreePath, ['add', '-A'])
      const statusOut = runGit(worktreePath, ['status', '--porcelain'])
      if (!statusOut) {
        inserted = this.store.superAgent.updateDreamRun(input.owner, dreamId, {
          headSha: baseSha,
          status: 'committed',
          pagesUpdated: 0,
          diffSummary: weeklySummary?.summaryLine ?? 'No changes',
          filesChanged: [],
        })!
        cleanupWorktree()
        return {
          skipped: true,
          reason: 'no_changes',
          layer,
          run: inserted,
          ...(aceResult ? { aceResult } : {}),
          ...(l0Check ? { l0Check } : {}),
          ...(weeklySummary ? { weeklySummary } : {}),
        }
      }

      runGit(worktreePath, ['commit', '-m', `dream(${brain}/${layer}): ${input.triggerKind} consolidation (${dreamId})`])
      const dreamSha = runGit(worktreePath, ['rev-parse', 'HEAD'])

      // Clean up worktree before merging branch into mainBranch in repoDir
      runGit(repoDir, ['worktree', 'remove', '--force', worktreePath])
      const checkedOutBranch = this.dualBrain.getCurrentBranch(brain)
      if (checkedOutBranch !== mainBranch) {
        runGit(repoDir, ['checkout', mainBranch])
      }
      try {
        runGit(repoDir, ['merge', '--ff-only', branchName])
      } catch {
        runGit(repoDir, ['merge', '--no-edit', branchName])
      }
      const headSha = runGit(repoDir, ['rev-parse', 'HEAD']) || dreamSha
      try {
        runGit(repoDir, ['branch', '-D', branchName])
      } catch {
        // ignore
      }

      const rawFiles = runGit(repoDir, ['diff', '--name-only', baseSha, headSha])
        .split(/\r?\n/u)
        .map(s => s.trim())
        .filter(Boolean)
      const pagesUpdated = rawFiles.filter(f => f !== 'MEMORY.md' && f !== 'SOUL.md' && f.endsWith('.md')).length
      const diffSummary = runGit(repoDir, ['diff', '--stat', baseSha, headSha])

      await this.dualBrain.reindexBrain(brain)

      let evalScoreAfter: number | null = null
      let finalStatus: KbDreamRunRecord['status'] = 'committed'
      let revertedAt: number | null = null

      // Enforce <= 50 edits/night hard cap as well as evalRunner gate
      const exceedsEditCap = pagesUpdated > MAX_NIGHTLY_DREAM_EDITS
      if (effectiveEvalRunner) {
        evalScoreAfter = normalizeEvalScore(await effectiveEvalRunner({
          phase: 'after',
          brain,
          layer,
          repoDir,
          baseSha,
          headSha,
          filesChanged: rawFiles,
          dualBrain: this.dualBrain,
        }))
      }

      if (exceedsEditCap || (evalScoreBefore !== null && evalScoreAfter !== null && evalScoreAfter < evalScoreBefore)) {
        revertGitCommit(repoDir, headSha)
        await this.dualBrain.reindexBrain(brain)
        finalStatus = 'auto_reverted'
        revertedAt = this.nowMs()
      } else if (layer === 'L1_session_end' || input.sessionId) {
        // Record session -> commit anchor on committed L1 runs
        this.dualBrain.recordSessionCommit({
          owner: input.owner,
          sessionId: input.sessionId ?? `dream_l1_${dreamId}`,
          cliKind: input.cliKind ?? 'internal',
          brain,
          commitSha: headSha,
          branchName: mainBranch,
          summary: `L1 session-end dream (${pagesUpdated} page(s))`,
          at: now,
        })
      }

      inserted = this.store.superAgent.updateDreamRun(input.owner, dreamId, {
        headSha,
        status: finalStatus,
        pagesUpdated,
        diffSummary: weeklySummary ? `${weeklySummary.summaryLine}\n${diffSummary}` : diffSummary,
        filesChanged: rawFiles,
        evalScoreBefore,
        evalScoreAfter,
        revertedAt,
      })!

      return {
        skipped: false,
        layer,
        run: inserted,
        briefLine: formatDreamBriefSummary(inserted),
        morningNote: formatMorningNoteSummary(inserted),
        ...(aceResult ? { aceResult } : {}),
        ...(l0Check ? { l0Check } : {}),
        ...(weeklySummary ? { weeklySummary } : {}),
      }
    } catch (error) {
      cleanupWorktree()
      this.store.superAgent.updateDreamRun(input.owner, dreamId, {
        status: 'failed',
        diffSummary: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

  getDreamDiff(owner: string, dreamId: string): DreamDiffResult {
    const run = this.store.superAgent.getDreamRun(owner, dreamId)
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

  /**
   * Owner 1-click revert: runs `git revert [--no-edit | -m 1] <headSha>`, marks `manual_reverted`,
   * re-syncs the isolated brain index, records 14-day `readd_blocked_until` tombstones + `dream_reverted` signal,
   * and writes a permanent regression eval sample JSON file.
   */
  async revertDreamRun(
    owner: string,
    dreamId: string,
    opts: { reason?: string, nowMs?: number } = {},
  ): Promise<RevertDreamResult> {
    const run = this.store.superAgent.getDreamRun(owner, dreamId)
    if (!run) {
      throw new Error(`Dream run not found: ${dreamId}`)
    }
    if (!run.headSha || run.headSha === run.baseSha) {
      throw new Error(`Dream run '${dreamId}' has no commit to revert`)
    }

    const brain = inferBrainFromBranch(run.branchName)
    const repoDir = this.dualBrain.repoDirFor(brain)
    const now = opts.nowMs ?? this.nowMs()
    const readdBlockedUntil = new Date(now + READD_BLOCK_DAYS * 86_400_000).toISOString()

    let revertCommitSha = run.headSha
    let diffText = ''
    try {
      diffText = runGit(repoDir, ['diff', run.baseSha, run.headSha])
    } catch {
      diffText = run.diffSummary
    }

    if (run.status !== 'manual_reverted' && run.status !== 'auto_reverted') {
      revertGitCommit(repoDir, run.headSha)
      revertCommitSha = runGit(repoDir, ['rev-parse', 'HEAD'])
      await this.dualBrain.reindexBrain(brain)
    }

    // Extract reverted content snippets (excluding MEMORY.md) and write 14-day readd_blocked_until tombstones
    const revertedPhrases = extractRegressionPhrasesFromDiff(diffText)
    for (const phrase of revertedPhrases.slice(0, 20)) {
      appendReaddTombstone(this.tombstoneFilePath, {
        brain,
        text: phrase,
        reason: opts.reason?.trim() || `dream_reverted:${dreamId}`,
        nowMs: now,
        blockedDays: READD_BLOCK_DAYS,
      })
    }

    const db = this.getDb()
    if (db) {
      const claims = new ClaimsStore(db, () => now)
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
        createdAt: new Date(now).toISOString(),
      })
    }

    mkdirSync(this.regressionDir, { recursive: true })
    const samplePath = join(this.regressionDir, `${run.dreamId}.json`)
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
      revertedAt: new Date(now).toISOString(),
      expectedBehavior: 'must_not_reintroduce_reverted_consolidation',
    }
    writeFileSync(samplePath, `${JSON.stringify(samplePayload, null, 2)}\n`, 'utf8')

    const updated = this.store.superAgent.updateDreamRun(owner, dreamId, {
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
  }
}
