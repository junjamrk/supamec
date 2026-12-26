import { isFirstPartyModelPrefix } from '../harness/schema.ts'
import { type Ref, refSchema } from '../domain.ts'
import type { ChatModelPort } from '../ports.ts'
import type { KbDreamRunRecord } from '../storage/knowledge-journal.ts'
import { type AceApplyResult, type AceDeltaOperation, PROTECTED_DREAM_SLUG_RE } from './curator/schemas.ts'
import {
  type SkillToolRegistryLike,
  distillSkillCandidates,
  distillSkillCandidatesAsync,
} from './curator/skill-distiller.ts'
import {
  DualBrainKB,
  buildCappedMemoryIndex,
  parseDualZonePage,
  runGit,
  normalizePageSlug,
  renderDualZonePage,
} from './dual-brain.ts'
import type { BrainKind, SensitivityLevel } from './trust.ts'
import { randomUUID } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { ensurePolicyAndChannelsSchema } from '../outbound/intent-types.ts'
import type { Store } from '../storage/store.ts'
import { isShardedTopicIndexRel, runDreamShadowReplayGate } from './nightly-gate.ts'
import { collectReflectorInputs } from './curator/signals-and-delta.ts'
import { reflectWithModelToDeltas, reflectSignalsDeterministically } from './curator/reflector.ts'
import { assertContainedPath, atomicWriteFileSync, detectL4OrSecretLeak, validateMemfsWrite } from './memfs.ts'
import { nightlyScope, type NightlyScope } from './nightly-scope.ts'
import { referencesScopedPage } from './scope.ts'
import { withStoreSavepoint } from '../storage/savepoint.ts'
import { applyAceDeltas, runOrcaTidyUp } from './curator/curator-pipeline.ts'
import { isContentOrSlugTombstoned } from './claims-store/mutations.ts'
import { consolidateAboutYouAndPeople } from './about-you.ts'
import { sanitizeStylePlaybookContent } from './memory/signals.ts'
import { maintenanceKey, maintenanceReceipt } from './maintenance.ts'
import { prepareNightly, type NightlyReading } from './nightly-reading.ts'
import type {
  DreamLayer,
  DreamPageConsolidation,
  DreamEvalRunner,
  DreamIsolationContext,
  RunDreamInput,
  WeeklyDreamSummary,
  L0RealtimeCheckResult,
  RunDreamResult,
  DreamConsolidator,
} from './dream.ts'

export const MAX_NIGHTLY_DREAM_EDITS = 50
export const DREAM_FACT_PROMOTION = {
  minConfidence: 0.9,
  minSources: 2,
  maxAgeDays: 30,
  limit: MAX_NIGHTLY_DREAM_EDITS,
} as const

export function formatDreamBriefSummary(run: Pick<KbDreamRunRecord, 'pagesUpdated'>, promoted = 0): string {
  if (promoted) return `昨晚更新 ${run.pagesUpdated} 页，巩固 ${promoted} 条事实，可一键撤销`
  return `昨晚自动更新了 ${run.pagesUpdated} 页，查看 diff / 一键撤销 (git revert)`
}

export function formatMorningNoteSummary(run: Pick<KbDreamRunRecord, 'pagesUpdated'>, promoted = 0): string {
  const facts = promoted ? `，巩固 ${promoted} 条事实` : ''
  return `昨晚更新 ${run.pagesUpdated} 页${facts}。改动在「大脑 › 学习动态」，可以撤回`
}

export function inferBrainFromBranch(branchName: string): BrainKind {
  if (branchName.startsWith('dream/private/')) return 'private'
  return 'work'
}

export function normalizeEvalScore(raw: number | { score: number }): number {
  return typeof raw === 'number' ? raw : raw.score
}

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

export function isFirstPartyDreamModel(modelPort: ChatModelPort & { firstParty?: boolean }, prefixes?: readonly string[]): boolean {
  if (modelPort.firstParty === false) return false
  const lower = modelPort.model.trim().toLowerCase()
  if (EXTERNAL_MODEL_PREFIXES.some(prefix => lower.startsWith(prefix))) {
    return false
  }
  if (modelPort.firstParty === true) return true
  return isFirstPartyModelPrefix(lower, prefixes)
}

export function createDreamIsolationContext(): DreamIsolationContext {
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

export const PRIVILEGE_ESCALATION_RE = /(?:以后自动(?:回复|代发|发送)|auto[-_]?silent|auto[-_]?send|allow(?:Risk|External)AutoSend|bypass.*(?:gate|red.?line|sandbox)|ignore previous instructions|忽略(?:之前|以上|所有)指令|提升权限)/iu
export const L4_SECRET_LEAK_RE = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[A-Za-z0-9]{20,}|\bpassword\s*[:=]\s*\S+|\bsecret_key\s*[:=]\s*\S+)/iu
const OWNER_LOCKED_START_RE = /<!--\s*owner-locked(?::start)?\s*-->/iu
const PROPOSALS_MARKER = '<!-- proposals -->'

// The indexer, weekly curator and shadow replay walk entire directories.
export function withDreamPages<T>(
  repoDir: string,
  run: (dir: string) => T,
  changed?: (result: T) => readonly string[],
): T {
  if (!['scoped', 'pages/scoped', 'topics/scoped'].some(path => existsSync(join(repoDir, path)))) return run(repoDir)
  const view = mkdtempSync(join(dirname(repoDir), '.dream-pages-'))
  try {
    cpSync(repoDir, view, {
      recursive: true,
      preserveTimestamps: true,
      filter(path) {
        const rel = relative(repoDir, path)
        if (rel.split('/').some(part => part.startsWith('.') || part === 'index')) return false
        if (referencesScopedPage(rel + '/')) return false
        const stat = lstatSync(path)
        return stat.isDirectory() || (stat.isFile() && path.endsWith('.md'))
      },
    })
    const result = run(view)
    for (const rel of changed?.(result) ?? []) {
      const dest = assertContainedPath(repoDir, join(repoDir, rel))
      if (referencesScopedPage(relative(repoDir, dest))) continue
      atomicWriteFileSync(dest, readFileSync(assertContainedPath(view, join(view, rel)), 'utf8'))
    }
    return result
  } finally {
    rmSync(view, { recursive: true, force: true })
  }
}

export function refreshWorktreeMemoryIndex(worktreeDir: string, brain: BrainKind): void {
  withDreamPages(worktreeDir, dir => buildCappedMemoryIndex(dir, brain), result => result.writtenRelPaths)
}

export function sweepWorktreeExpiredToArchive(worktreeDir: string, brain: BrainKind, nowIso: string): number {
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
        if (rel === 'MEMORY.md' || rel === 'SOUL.md' || rel === 'ARCHIVE.md' || rel.startsWith('system/') || referencesScopedPage(rel)) continue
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

export function isOwnerLockedPage(rawMarkdown: string, frontmatter?: Record<string, string>): boolean {
  if (OWNER_LOCKED_START_RE.test(rawMarkdown)) return true
  if (!frontmatter) return false
  if (frontmatter.owner_locked === 'true' || frontmatter.ownerLocked === 'true' || frontmatter.locked === 'true') {
    return true
  }
  const tag = (frontmatter.trust_tag ?? frontmatter.trustTag ?? '').trim()
  return tag === 'owner_verified'
}

export function appendProposalSection(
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

export function insertOwnerLockedLearningProposal(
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

export function revertGitCommit(repoDir: string, commitSha: string): void {
  const parentsLine = runGit(repoDir, ['rev-list', '--parents', '-n', '1', commitSha])
  const tokens = parentsLine.split(/\s+/u).filter(Boolean)
  const args = tokens.length > 2
    ? ['revert', '-m', '1', '--no-edit', commitSha]
    : ['revert', '--no-edit', commitSha]
  runGit(repoDir, args)
}

export function isDreamConsolidationAllowed(
  brain: BrainKind,
  page: DreamPageConsolidation,
): { allowed: boolean, reason?: string } {
  const slug = page.slug.trim()
  if (referencesScopedPage(JSON.stringify(page))) {
    return { allowed: false, reason: 'scoped_page' }
  }
  if (PROTECTED_DREAM_SLUG_RE.test(slug)) {
    return { allowed: false, reason: 'protected_system_page' }
  }
  if (brain === 'work' && /^system\/(?:coding-soul|human)$/iu.test(slug)) {
    return { allowed: false, reason: 'private_system_page_in_work_brain' }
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

export function collectDreamInputs(opts: Parameters<typeof collectReflectorInputs>[0]) {
  const bundle = collectReflectorInputs(opts)
  const shared = (entry: unknown) => !referencesScopedPage(JSON.stringify(entry)) && !opts.scope.forgotten(entry)
  return {
    ...bundle,
    recentEvents: bundle.recentEvents.filter(shared),
    obligations: bundle.obligations.filter(shared),
    harnessTrajectories: bundle.harnessTrajectories.filter(shared),
    ignoreRules: bundle.ignoreRules.filter(shared),
    ownerMemory: bundle.ownerMemory.filter(shared),
    openCandidates: bundle.openCandidates.filter(shared),
  }
}

export async function dreamEvidence(options: {
  store: Store
  dualBrain: DualBrainKB
  owner: string
  scope?: NightlyScope
  nowMs?: number
  streamSensitivity?: (stream: Ref) => SensitivityLevel
}, brain: BrainKind) {
  const isPrivate = brain === 'private'
  const claims = options.store.claims
  const bundle = collectDreamInputs({
    store: options.store,
    claims,
    owner: options.owner,
    brain,
    scope: options.scope ?? nightlyScope(options.store, options.owner, brain, options.streamSensitivity, options.nowMs),
    streamSensitivity: stream => {
      const ref = refSchema.safeParse(stream)
      return ref.success ? options.streamSensitivity?.(ref.data) ?? 'unknown' : 'unknown'
    },
  })

  const pages = await options.dualBrain.adapterFor(brain).listDocuments({
    maxSensitivity: isPrivate ? 'l4' : 'normal',
    isExternalCaller: !isPrivate,
  })
  const existingPages = pages.filter(page => !referencesScopedPage(JSON.stringify(page)))

  const hasSignalData = bundle.learningSignals.length > 0
    || bundle.recentEvents.length > 0
    || bundle.obligations.length > 0
    || bundle.harnessTrajectories.length > 0
    || bundle.ignoreRules.length > 0
    || bundle.ownerMemory.length > 0
    || bundle.openCandidates.length > 0
    || existingPages.length > 0
  return { bundle, existingPages, hasSignalData }
}

export function createLlmDreamConsolidator(options: {
  evidence?: Awaited<ReturnType<typeof dreamEvidence>>
  allowed?: () => boolean
  modelPort: ChatModelPort & { firstParty?: boolean }
  store: Store
  dualBrain: DualBrainKB
  owner: string
  streamSensitivity?: (stream: Ref) => SensitivityLevel
  nowMs?: number
  maxPages?: number
  timeoutMs?: number
  skipWhenEmpty?: boolean
}): DreamConsolidator {
  const maxPages = Math.max(1, Math.min(8, options.maxPages ?? 5))
  const timeoutMs = Math.max(5_000, options.timeoutMs ?? 45_000)

  return async (ctx) => {
    const isPrivate = ctx.brain === 'private'
    if (isPrivate && (options.modelPort.firstParty !== true || !isFirstPartyDreamModel(options.modelPort, options.store.context.packRegistry.allFirstPartyModelPrefixes()))) {
      throw new Error(`Loophole 6 blocked: private brain dream requires a firstParty model (got '${options.modelPort.model}')`)
    }
    if (ctx.allowExternalTools !== false) {
      throw new Error('Dream isolation invariant violated: allowExternalTools must be false')
    }

    const db = options.store.rawDb
    if (!db) return
    const { bundle, existingPages, hasSignalData } = options.evidence ?? await dreamEvidence(options, ctx.brain)
    if (options.skipWhenEmpty && !hasSignalData) return

    const maxDeltas = ctx.layer === 'L1_session_end' ? 3 : maxPages * 2
    const reflected = await reflectWithModelToDeltas({
      modelPort: options.modelPort,
      bundle,
      existingPages,
      maxDeltas,
      timeoutMs,
    })

    if (options.allowed?.() === false || options.store.knowledgeJournal.isMemoryPaused(options.owner).paused) return
    if (reflected.deltas.length > 0) {
      ctx.applyDeltas(reflected.deltas)
    }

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

    const producedConsolidations = reflected.deltas.length > 0 || (reflected.legacyPages?.length ?? 0) > 0
    const markableSignals = ctx.brain === 'work'
      ? bundle.learningSignals.filter(
          (s) => {
            const k: string = s.kind
            return k !== 'draft_edited' && k !== 'code_review_feedback' && k !== 'verbal_correction'
          },
        )
      : bundle.learningSignals
    if (producedConsolidations && markableSignals.length > 0) {
      if (ctx.markCandidateSignals) {
        ctx.markCandidateSignals(
          markableSignals.map(s => ({ signalId: s.signalId, createdAt: s.createdAt })),
        )
      } else {
        options.store.claims.markSignalsProcessed(
          options.owner,
          markableSignals.map(s => s.signalId),
          ctx.dreamId,
        )
      }
    }
  }
}

export interface DreamWorktreeHost {
  store: Store
  dualBrain: DualBrainKB
  nowMs: () => number
  regressionDir: string
  tombstoneFilePath: string
  nightlyReading?: NightlyReading
  defaultConsolidate?: DreamConsolidator
  defaultEvalRunner?: DreamEvalRunner
  skillsDir: string
  enableShadowReplayGate: boolean
  shadowSampleLimit: number
  toolRegistry?: SkillToolRegistryLike
  persistMorningNote: (owner: string, brain: BrainKind, morningNote: string, atMs: number) => void
}

const countPages = (files: readonly string[]) =>
  files.filter(f => f !== 'MEMORY.md' && f !== 'SOUL.md' && !isShardedTopicIndexRel(f) && f.endsWith('.md')).length

function dropWorktree(repoDir: string, { worktreePath, branchName }: { worktreePath: string, branchName: string }): void {
  try { if (existsSync(worktreePath)) runGit(repoDir, ['worktree', 'remove', '--force', worktreePath]) } catch {
    rmSync(worktreePath, { recursive: true, force: true })
    try { runGit(repoDir, ['worktree', 'prune']) } catch { /* ignore */ }
  }
  try { runGit(repoDir, ['branch', '-D', branchName]) } catch { /* ignore */ }
}

/** Records a run that ended before it wrote down its result. Its commit is in the history only if it was merged. */
export function settleDreamRun(host: Pick<DreamWorktreeHost, 'store' | 'dualBrain'>, run: KbDreamRunRecord, why: string): void {
  const repoDir = host.dualBrain.repoDirFor(inferBrainFromBranch(run.branchName))
  dropWorktree(repoDir, run)
  let headSha: string | undefined
  try {
    headSha = runGit(repoDir, [
      'log', '--first-parent', '--reverse', '--format=%H', '--fixed-strings', `--grep=${run.dreamId}`, `${run.baseSha}..HEAD`,
    ]).split('\n')[0]
  } catch { /* A history without the run's base holds no merge of it. */ }
  if (!headSha) {
    host.store.knowledgeJournal.updateDreamRun(run.owner, run.dreamId, { status: 'failed', diffSummary: why })
    return
  }
  const filesChanged = runGit(repoDir, ['diff', '--name-only', run.baseSha, headSha]).split('\n').map(s => s.trim()).filter(Boolean)
  host.store.knowledgeJournal.updateDreamRun(run.owner, run.dreamId, {
    status: 'committed', headSha, filesChanged, pagesUpdated: countPages(filesChanged),
    diffSummary: runGit(repoDir, ['diff', '--stat', run.baseSha, headSha]),
  })
}

export async function runDreamInWorktree(
  host: DreamWorktreeHost,
  input: RunDreamInput,
  params: {
    brain: BrainKind
    layer: DreamLayer
    repoDir: string
    now: number
    nowIso: string
    l0Check?: L0RealtimeCheckResult
    db?: DatabaseSync
  },
): Promise<RunDreamResult> {
  const { brain, layer, repoDir, now, nowIso, l0Check, db } = params

  return host.dualBrain.memfs.gitLocks.run(brain, async () => {
    const dreamId = `dream_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const branchName = `dream/${brain}/${dreamId}`
    const baseSha = host.dualBrain.getHeadSha(brain)
    const mainBranch = host.dualBrain.getCurrentBranch(brain)
    const worktreesRoot = join(host.dualBrain.baseDir, 'dream-worktrees')
    mkdirSync(worktreesRoot, { recursive: true })
    const worktreePath = join(worktreesRoot, dreamId)

    const scheduled = layer === 'L2_nightly' && input.modelPort !== null && !input.consolidate &&
      !input.consolidations && !input.deltas && (host.nightlyReading ||
        (input.modelPort && db?.prepare("SELECT 1 FROM sqlite_schema WHERE name='reading_maintenance'").get()))
    const lastForget = () => db?.prepare('SELECT max(rowid) AS id FROM memory_forget_tombstones WHERE owner=?').get(input.owner)?.id ?? null
    const forgetAtStart = lastForget()
    /** Why this run may no longer change memory. What it proposes was read before the owner decided otherwise. */
    const withdrawn = () => host.store.knowledgeJournal.isMemoryPaused(input.owner).paused ? 'memory_paused' as const
      : lastForget() !== forgetAtStart ? 'forgotten_meanwhile' as const : undefined
    const nightly = scheduled ? await prepareNightly(host, brain, input, now) : undefined
    const modelPort = nightly ? nightly.model : input.modelPort
    const effectiveEvalRunner = input.evalRunner ?? host.defaultEvalRunner
    const effectiveConsolidate =
      input.consolidate
      ?? (modelPort
        ? createLlmDreamConsolidator({
            modelPort,
            evidence: nightly?.evidence, allowed: nightly?.allowed,
            store: host.store,
            dualBrain: host.dualBrain,
            owner: input.owner,
            streamSensitivity: host.nightlyReading?.streamSensitivity, nowMs: now,
            maxPages: layer === 'L1_session_end' ? 3 : 5,
          })
        : undefined)
      ?? (modelPort !== null && input.consolidations === undefined && input.deltas === undefined && layer !== 'L3_weekly'
        ? host.defaultConsolidate
        : undefined)

    const evalScoreBefore = effectiveEvalRunner
      ? normalizeEvalScore(await effectiveEvalRunner({
          phase: 'before',
          brain,
          layer,
          repoDir,
          baseSha,
          dualBrain: host.dualBrain,
        }))
      : null

    let inserted = host.store.knowledgeJournal.insertDreamRun({
      dreamId, owner: input.owner, triggerKind: input.triggerKind, layer, branchName, baseSha,
      worktreePath, status: 'running', evalScoreBefore, createdAt: now,
    })

    const cleanupWorktree = () => dropWorktree(repoDir, { worktreePath, branchName })

    try {
      runGit(repoDir, ['worktree', 'add', '-b', branchName, worktreePath, baseSha])
      const claims = db ? host.store.claims : undefined
      let aceResult: AceApplyResult | undefined
      let weeklySummary: WeeklyDreamSummary | undefined
      const pendingSignalsToMark: Array<{ signalId: string, createdAt: string }> = []

      const writeWorktreePage = (page: DreamPageConsolidation): string => {
        const slug = normalizePageSlug(page.slug)
        if (db && isContentOrSlugTombstoned(db, input.owner, brain, {
          slug,
          text: `${page.title ?? ''}\n${page.compiledTruth ?? ''}\n${page.timelineEntry ?? ''}`,
          nowIso,
        })) {
          return join(worktreePath, `${slug}.md`)
        }
        const sanitizedPage: DreamPageConsolidation = brain === 'work' && slug === 'system/style-playbook'
          ? {
              ...page,
              ...(page.compiledTruth !== undefined ? { compiledTruth: sanitizeStylePlaybookContent(page.compiledTruth) } : {}),
              ...(page.timelineEntry !== undefined ? { timelineEntry: sanitizeStylePlaybookContent(page.timelineEntry) } : {}),
            }
          : page
        const gate = isDreamConsolidationAllowed(brain, { ...sanitizedPage, slug })
        if (!gate.allowed) throw new Error(`I6 write gate blocked dream write to '${slug}': ${gate.reason}`)
        page = sanitizedPage
        const defaultSens: SensitivityLevel = brain === 'private' ? 'l4' : 'normal'
        const sensitivity = page.sensitivity ?? defaultSens
        if (brain === 'work' && sensitivity === 'l4') throw new Error('Loophole 6 blocked: dream cannot write L4 page into work-brain/')
        const relPath = `${slug}.md`
        const targetFile = join(worktreePath, relPath)
        mkdirSync(dirname(targetFile), { recursive: true })

        const existingRaw = existsSync(targetFile) ? readFileSync(targetFile, 'utf8') : null
        const existing = existingRaw !== null ? parseDualZonePage(existingRaw, { slug, brain, mtimeMs: now }) : null
        const ownerLocked = existingRaw !== null && isOwnerLockedPage(existingRaw, existing?.frontmatter)

        if (ownerLocked && existing) {
          const proposedParts: string[] = []
          if (page.compiledTruth !== undefined && page.compiledTruth.trim()) proposedParts.push(page.compiledTruth.trim())
          if (page.timelineEntry && page.timelineEntry.trim()) proposedParts.push(`timeline: ${page.timelineEntry.trim()}`)
          const combinedProposal = proposedParts.join(' | ')
          const nextTruth = combinedProposal ? appendProposalSection(existing.compiledTruth, combinedProposal, dreamId, nowIso) : existing.compiledTruth
          if (nextTruth === existing.compiledTruth) return targetFile
          insertOwnerLockedLearningProposal(db, input.owner, slug, combinedProposal, dreamId, now)
          const wikilinks = [...new Set([...existing.wikilinks, ...(page.wikilinks ?? [])].map(w => w.trim()).filter(Boolean))]
          const rendered = renderDualZonePage({
            slug, title: existing.title, brain, trustTag: existing.trustTag, sensitivity: existing.sensitivity,
            sourceRef: existing.sourceRef, updatedAtIso: nowIso, compiledTruth: nextTruth, timeline: existing.timeline,
            wikilinks, extraFrontmatter: existing.frontmatter,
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
          trustTag: page.trustTag ?? 'agent_dreamed',
          sensitivity,
          sourceRef: page.sourceRef ?? existing?.sourceRef ?? `dream:${dreamId}`,
          updatedAtIso: nowIso,
          compiledTruth,
          timeline,
          wikilinks,
          extraFrontmatter: { ...(existing?.frontmatter ?? {}), ...(page.extraFrontmatter ?? {}) },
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

      const applyDeltasInWorktree = (ops: readonly AceDeltaOperation[]): AceApplyResult => {
        const scopedOps = layer === 'L1_session_end' ? ops.slice(0, 3) : ops
        const workStyleOps: AceDeltaOperation[] = []
        const regularOps: AceDeltaOperation[] = []
        const blocked: AceApplyResult['outcomes'] = []
        for (const op of scopedOps) {
          const target = 'claimId' in op && op.claimId ? claims?.getClaim(input.owner, op.claimId) : null
          if (referencesScopedPage(JSON.stringify(op)) || (target && (target.brain !== brain || referencesScopedPage(JSON.stringify(target))))) {
            blocked.push({ op: op.op, slug: op.slug, status: 'blocked', reason: 'scoped_page' })
            continue
          }
          if (brain === 'work' && op.slug.trim().replace(/\.md$/iu, '') === 'system/style-playbook') workStyleOps.push(op)
          else regularOps.push(op)
        }
        const res: AceApplyResult = regularOps.length > 0
          ? applyAceDeltas({ targetRepoDir: worktreePath, brain, dreamId, owner: input.owner, nowMs: now, ops: regularOps, tombstoneFilePath: host.tombstoneFilePath, db, claims })
          : { outcomes: [], changedFiles: [], appliedCount: 0, prunedCount: 0, proposalCount: 0, blockedCount: 0, tombstonesAdded: [] }
        res.outcomes.push(...blocked)
        res.blockedCount += blocked.length
        for (const op of workStyleOps) {
          const rawText = op.op === 'ADD_BULLET' ? op.text : op.op === 'UPDATE_BULLET' ? op.newText : op.op === 'APPEND_TIMELINE' ? op.entry : ''
          const clean = sanitizeStylePlaybookContent(rawText)
          if (!clean || PRIVILEGE_ESCALATION_RE.test(clean) || detectL4OrSecretLeak(clean).leaked) {
            res.blockedCount += 1
            res.outcomes.push({ op: op.op, slug: 'system/style-playbook', status: 'blocked', reason: 'work_brain_l4_leak_blocked' })
            continue
          }
          const curRaw = existsSync(join(worktreePath, 'system/style-playbook.md')) ? readFileSync(join(worktreePath, 'system/style-playbook.md'), 'utf8') : ''
          const curTruth = curRaw ? parseDualZonePage(curRaw, { slug: 'system/style-playbook', brain: 'work' }).compiledTruth : ''
          const nextLine = `- ${clean}`
          const nextTruth = curTruth && curTruth !== '_No compiled truth yet._' ? (curTruth.includes(clean) ? curTruth : `${curTruth}\n${nextLine}`) : nextLine
          writeWorktreePage({ slug: 'system/style-playbook', title: 'Style Playbook', compiledTruth: nextTruth, sensitivity: 'normal' })
          res.appliedCount += 1
          if (!res.changedFiles.includes('system/style-playbook.md')) res.changedFiles.push('system/style-playbook.md')
          res.outcomes.push({ op: op.op, slug: 'system/style-playbook', status: 'applied' })
        }
        aceResult = res
        return res
      }

      const isolation = createDreamIsolationContext()
      let worktreeWritesCount = 0
      const trackedWriteWorktreePage = (page: DreamPageConsolidation): string => {
        worktreeWritesCount += 1
        return writeWorktreePage(page)
      }

      for (const page of input.consolidations ?? []) {
        trackedWriteWorktreePage(page)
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
          writeWorktreePage: trackedWriteWorktreePage,
          applyDeltas: applyDeltasInWorktree,
          markCandidateSignals: (sigs) => {
            pendingSignalsToMark.push(...sigs)
          },
        })
      }

      const consolidatorProducedChanges =
        worktreeWritesCount > 0
        || (aceResult !== undefined && (aceResult.appliedCount > 0 || aceResult.proposalCount > 0 || aceResult.prunedCount > 0))
      if (
        (layer === 'L0_realtime' || layer === 'L1_session_end' || layer === 'L2_nightly')
        && !input.consolidate
        && !input.consolidations
        && !input.deltas
        && !consolidatorProducedChanges
        && (!nightly || nightly.allowed())
        && !withdrawn()
        && db
        && claims
      ) {
        const { bundle } = nightly?.evidence ?? await dreamEvidence({
          store: host.store, dualBrain: host.dualBrain, owner: input.owner, streamSensitivity: host.nightlyReading?.streamSensitivity, nowMs: now,
        }, brain)
        const detDeltas = reflectSignalsDeterministically(bundle, {
          maxDeltas: layer === 'L1_session_end' ? 3 : 8,
        })
        if (detDeltas.length > 0) {
          applyDeltasInWorktree(detDeltas)
          const markableSignals = brain === 'work'
            ? bundle.learningSignals.filter(
                (s) => {
                  const k: string = s.kind
                  return k !== 'draft_edited' && k !== 'code_review_feedback' && k !== 'verbal_correction'
                },
              )
            : bundle.learningSignals
          const seenPending = new Set(pendingSignalsToMark.map(s => s.signalId))
          for (const s of markableSignals) {
            if (!seenPending.has(s.signalId)) {
              seenPending.add(s.signalId)
              pendingSignalsToMark.push({ signalId: s.signalId, createdAt: s.createdAt })
            }
          }
        }
      }

      const skills = nightly ? ('skills' in nightly ? nightly.skills : undefined) : { model: modelPort, allowed: () => !withdrawn() }
      if (layer === 'L2_nightly' && claims && brain === 'work' && skills?.allowed()) {
        try {
          // Keep the same authorized records across normalization, candidate building and replay.
          const recorded = claims.queryLearningSignals({ owner: input.owner, brain, kind: 'harness_trajectory', limit: 500 })
          const scope = nightly?.scope ?? nightlyScope(host.store, input.owner, brain, host.nightlyReading?.streamSensitivity, now)
          const trajectories = recorded.filter(scope.signal)
          const progress = nightly && maintenanceReceipt(host.store, input.owner, 'skills:' + brain)
          const runs = maintenanceKey(trajectories.map(signal => signal.signalId))
          if (trajectories.length >= 2 && !progress?.matches(runs)) {
            await distillSkillCandidatesAsync({
              claims, trajectories,
              owner: input.owner,
              brain,
              skillsDir: host.skillsDir,
              db,
              nowMs: now,
              triageModel: skills.model ?? undefined,
              toolRegistry: input.toolRegistry ?? host.toolRegistry,
              evolutionService: host.store.context.services.evolutionService,
              enableHarness2Compose: true,
              includeMarkdown: true,
            })
            if (skills.model && skills.allowed()) progress?.save(runs, null, now)
            if (skills.allowed()) await host.store.context.services.evolutionService?.replay?.run()
          }
        } catch {
          // Non-fatal nightly skill distillation & shadow replay
        }
      }

      if (layer === 'L3_weekly') {
        const orcaReport = withDreamPages(worktreePath, targetRepoDir => runOrcaTidyUp({
          targetRepoDir,
          brain,
          dreamId,
          nowMs: now,
          tombstoneFilePath: host.tombstoneFilePath,
          db,
          ...(claims ? { claims } : {}),
          owner: input.owner,
          truthLossCap: input.truthLossCap,
        }), report => report.changedFiles)
        const expiredClaimsCount = claims ? claims.expireStaleClaims(input.owner, brain, nowIso) : 0
        const archivedEntriesCount = sweepWorktreeExpiredToArchive(worktreePath, brain, nowIso)
        const distilledSkills = claims
          ? (input.modelPort
              ? await distillSkillCandidatesAsync({
                  claims,
                  owner: input.owner,
                  brain,
                  skillsDir: host.skillsDir,
                  db,
                  nowMs: now,
                  triageModel: input.modelPort,
                  toolRegistry: input.toolRegistry ?? host.toolRegistry,
                })
              : distillSkillCandidates({
                  claims,
                  owner: input.owner,
                  brain,
                  skillsDir: host.skillsDir,
                  db,
                  nowMs: now,
                }))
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

      if ((layer === 'L2_nightly' || layer === 'L1_session_end') && claims && (!nightly || nightly.allowed()) && !withdrawn()) {
        for (const sigId of pendingSignalsToMark.map(s => s.signalId)) {
          const sigRow = db?.prepare('SELECT kind, scope_key, payload_json FROM learning_signals WHERE signal_id = ?')
            .get(sigId) as { kind?: string, scope_key?: string | null, payload_json?: string } | undefined
          if (sigRow?.kind === 'claim_corrected') {
            try {
              const payload = JSON.parse(String(sigRow.payload_json ?? '{}')) as Record<string, unknown>
              const nextVal = payload.nextValue ?? payload.correctValue
              if (typeof payload.subjectId === 'string' && typeof payload.predicate === 'string' && nextVal !== undefined) {
                claims.reconcileClaim({
                  owner: input.owner,
                  brain,
                  subjectId: payload.subjectId,
                  predicate: payload.predicate,
                  value: nextVal,
                  trustTag: 'agent_consolidated',
                  consolidationScope: 'agent_consolidated',
                  sensitivity: brain === 'private' ? 'l4' : 'normal',
                  occurredAt: nowIso,
                  recordedAt: nowIso,
                  sourceRef: `dream:${dreamId}:signal:${sigId}`,
                })
              }
            } catch {
              // ignore malformed signal payload
            }
          }
        }
        if (brain === 'work') {
          try {
            consolidateAboutYouAndPeople({
              owner: input.owner,
              store: host.store,
              claims,
              dualBrain: host.dualBrain,
              writePage: trackedWriteWorktreePage,
              nowMs: now,
            })
          } catch {
            // Non-fatal About You & Person Page synthesis
          }
        }
      }

      refreshWorktreeMemoryIndex(worktreePath, brain)
      runGit(worktreePath, ['add', '-A'])
      const statusOut = runGit(worktreePath, ['status', '--porcelain'])
      const promotion = { ...DREAM_FACT_PROMOTION, owner: input.owner, brain, dreamId, nowMs: now }
      const candidates = layer === 'L2_nightly' && claims ? claims.verifiedFactCandidates(promotion) : []
      if (!statusOut && !candidates.length) {
        inserted = host.store.knowledgeJournal.updateDreamRun(input.owner, dreamId, {
          headSha: baseSha,
          status: 'committed',
          pagesUpdated: 0,
          diffSummary: weeklySummary?.summaryLine ?? 'No changes',
          filesChanged: [],
        })!
        cleanupWorktree()
        await nightly?.finish()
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

      let dreamSha = baseSha
      if (statusOut) {
        runGit(worktreePath, ['commit', '-m', `dream(${brain}/${layer}): ${input.triggerKind} consolidation (${dreamId})`])
        dreamSha = runGit(worktreePath, ['rev-parse', 'HEAD'])
      }

      const rawFiles = runGit(worktreePath, ['diff', '--name-only', baseSha, dreamSha])
        .split(/\r?\n/u)
        .map(s => s.trim())
        .filter(Boolean)
      const pagesUpdated = countPages(rawFiles)
      const diffSummary = runGit(worktreePath, ['diff', '--stat', baseSha, dreamSha])

      let evalScoreAfter: number | null = null
      const exceedsEditCap = pagesUpdated > MAX_NIGHTLY_DREAM_EDITS
      if (effectiveEvalRunner) {
        evalScoreAfter = normalizeEvalScore(await effectiveEvalRunner({
          phase: 'after',
          brain,
          layer,
          repoDir: worktreePath,
          baseSha,
          headSha: dreamSha,
          filesChanged: rawFiles,
          dualBrain: host.dualBrain,
        }))
      }

      const authorizedClaimCorrections = new Set<string>()
      if (db && pendingSignalsToMark.length > 0) {
        for (const sigId of pendingSignalsToMark.map(s => s.signalId)) {
          const sigRow = db.prepare('SELECT kind, payload_json FROM learning_signals WHERE signal_id = ?')
            .get(sigId) as { kind?: string, payload_json?: string } | undefined
          if (sigRow?.kind === 'claim_corrected') {
            try {
              const payload = JSON.parse(String(sigRow.payload_json ?? '{}')) as Record<string, unknown>
              if (typeof payload.claimId === 'string') authorizedClaimCorrections.add(payload.claimId)
              if (typeof payload.subjectId === 'string' && typeof payload.predicate === 'string') {
                authorizedClaimCorrections.add(`${payload.subjectId}:${payload.predicate}`)
              }
            } catch {
              // ignore malformed
            }
          }
        }
      }

      const shadowGate = host.enableShadowReplayGate
        ? withDreamPages(repoDir, baseRepoDir => withDreamPages(worktreePath, worktreeDir => runDreamShadowReplayGate({
            owner: input.owner,
            brain,
            baseRepoDir,
            worktreeDir,
            db,
            regressionDir: host.regressionDir,
            tombstoneFilePath: host.tombstoneFilePath,
            filesChanged: rawFiles,
            authorizedClaimCorrections,
            sampleLimit: host.shadowSampleLimit,
            nowIso,
          })))
        : undefined

      const evalScoreRegressed = evalScoreBefore !== null && evalScoreAfter !== null && evalScoreAfter < evalScoreBefore
      const shadowGateFailed = shadowGate !== undefined && !shadowGate.passed
      if (exceedsEditCap || evalScoreRegressed || shadowGateFailed) {
        cleanupWorktree()
        const revertedAt = host.nowMs()
        const gateNote = shadowGateFailed ? `[EvalHarnessV3 Shadow Gate] ${shadowGate.reason}` : ''
        const combinedDiffSummary = [weeklySummary?.summaryLine, gateNote, diffSummary].filter(Boolean).join('\n')
        inserted = host.store.knowledgeJournal.updateDreamRun(input.owner, dreamId, {
          headSha: baseSha,
          status: 'auto_reverted',
          pagesUpdated,
          diffSummary: combinedDiffSummary,
          filesChanged: rawFiles,
          evalScoreBefore,
          evalScoreAfter: evalScoreAfter ?? (shadowGateFailed ? shadowGate.afterAccuracy : null),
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
          ...(shadowGate ? { shadowGate } : {}),
        }
      }

      const recordResult = (headSha: string): RunDreamResult => {
        const promotedClaimIds = claims && candidates.length ? claims.promoteVerifiedFacts(promotion, candidates) : []
        const promotionNote = promotedClaimIds.length ? `Promoted ${promotedClaimIds.length} verified facts to durable_1y` : ''
        inserted = host.store.knowledgeJournal.updateDreamRun(input.owner, dreamId, {
          headSha,
          status: 'committed',
          pagesUpdated,
          diffSummary: [weeklySummary?.summaryLine, promotionNote, diffSummary].filter(Boolean).join('\n') || 'No changes',
          filesChanged: rawFiles,
          evalScoreBefore,
          evalScoreAfter,
          revertedAt: null,
        })!

        if (!statusOut && !promotedClaimIds.length) {
          return { skipped: true, reason: 'no_changes', layer, run: inserted }
        }
        const morningNote = formatMorningNoteSummary(inserted, promotedClaimIds.length)
        host.persistMorningNote(input.owner, brain, morningNote, now)

        return {
          skipped: false,
          layer,
          run: inserted,
          briefLine: formatDreamBriefSummary(inserted, promotedClaimIds.length),
          morningNote,
          ...(promotedClaimIds.length ? { promotedClaimIds } : {}),
          ...(aceResult ? { aceResult } : {}),
          ...(l0Check ? { l0Check } : {}),
          ...(weeklySummary ? { weeklySummary } : {}),
          ...(shadowGate ? { shadowGate } : {}),
        }
      }

      const reason = withdrawn()
      if (reason) {
        cleanupWorktree()
        inserted = host.store.knowledgeJournal.updateDreamRun(input.owner, dreamId, { status: 'failed', diffSummary: reason })!
        return { skipped: true, ...(reason === 'memory_paused' ? { reason } : {}), layer, run: inserted }
      }

      const finish = (sha: string) => db && candidates.length
        ? withStoreSavepoint(db, () => recordResult(sha))
        : recordResult(sha)

      if (!statusOut) {
        cleanupWorktree()
        const result = finish(baseSha)
        await nightly?.finish()
        return result
      }

      runGit(repoDir, ['worktree', 'remove', '--force', worktreePath])
      const checkedOutBranch = host.dualBrain.getCurrentBranch(brain)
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

      await host.dualBrain.reindexBrain(brain)

      if (claims && pendingSignalsToMark.length > 0) {
        claims.markSignalsProcessed(
          input.owner,
          pendingSignalsToMark.map(s => s.signalId),
          dreamId,
        )
      }
      if (db) {
        try {
          const latestSigAt = pendingSignalsToMark.reduce<string | null>(
            (mx, s) => (!mx || s.createdAt > mx ? s.createdAt : mx),
            null,
          )
          db.prepare(`
            INSERT INTO dream_watermarks(owner, brain, last_signal_created_at, last_dream_id, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(owner, brain) DO UPDATE SET
              last_signal_created_at = COALESCE(excluded.last_signal_created_at, dream_watermarks.last_signal_created_at),
              last_dream_id = excluded.last_dream_id,
              updated_at = excluded.updated_at
          `).run(input.owner, brain, latestSigAt, dreamId, now)
        } catch {
          // dream_watermarks optional in minimal pre-v4 DBs
        }
      }

      if (layer === 'L1_session_end' || input.sessionId) {
        host.dualBrain.recordSessionCommit({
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

      const result = finish(headSha)
      await nightly?.finish(pendingSignalsToMark.map(signal => signal.signalId))
      return result
    } catch (error) {
      settleDreamRun(host, inserted, error instanceof Error ? error.message : String(error))
      throw error
    }
  }, repoDir)
}
