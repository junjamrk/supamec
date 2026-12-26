import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { refSchema, type Ref } from '../domain.ts'
import type { ChatModelPort } from '../ports.ts'
import { ensurePolicyAndChannelsSchema } from '../outbound/intents.ts'
import type { Store } from '../storage/store.ts'
import {
  detectRevertedSemanticBypasses,
  extractCandidateSnippets,
  isShardedTopicIndexRel,
  scanWorkBrainForL4Leaks,
  verifyMemoryIndexCoverage,
} from './nightly-gate.ts'
import { collectReflectorInputs } from './curator/signals-and-delta.ts'
import { PROTECTED_DREAM_SLUG_RE } from './curator/schemas.ts'
import { reflectWithModelToDeltas } from './curator/reflector.ts'
import {
  isFirstPartyDreamModel,
  MAX_NIGHTLY_DREAM_EDITS,
  type DreamConsolidator,
  type DreamEvalRunner,
  type DreamPageConsolidation,
} from './dream-types.ts'
import {
  buildCappedMemoryIndex,
  DualBrainKB,
  parseDualZonePage,
  runGit,
} from './dual-brain.ts'
import { assertContainedPath, atomicWriteFileSync, detectL4OrSecretLeak } from './memfs.ts'
import { nightlyScope, type NightlyScope } from './nightly-scope.ts'
import { referencesScopedPage } from './scope.ts'
import type { BrainKind, SensitivityLevel } from './trust.ts'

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
