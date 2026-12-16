import type { ClaimsStore } from '../claims-store.ts'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { parseDualZonePage, renderDualZonePage } from '../dual-brain.ts'
import { validateMemfsWrite } from '../memfs.ts'
import type { BrainKind } from '../trust.ts'
import {
  ORCA_MAX_TRUTH_LOSS_RATIO,
  PROTECTED_INVARIANT_LINE_RE,
  READD_BLOCK_DAYS,
  type OrcaLineOperation,
  type OrcaTidyUpReport,
  type ParsedExpeLBullet,
  type ReaddTombstone,
} from './schemas.ts'
import {
  appendReaddTombstone,
  computeLexicalJaccard,
  formatLineAnchor,
  getLockedLineSet,
  isOwnerLockedContent,
  parseExpeLBullet,
  recordSqliteTombstone,
} from './signals-and-delta.ts'

// ---- Orca Weekly Tidy-Up Consolidation (`merge | retire | demote`) ----

function collectContentPages(repoDir: string): Array<{ slug: string, relPath: string, fullPath: string }> {
  const out: Array<{ slug: string, relPath: string, fullPath: string }> = []
  if (!existsSync(repoDir)) return out
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'index') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const rel = relative(repoDir, full).replace(/\\/g, '/')
        if (rel === 'MEMORY.md' || rel === 'SOUL.md' || rel === 'ARCHIVE.md' || rel.startsWith('system/')) continue
        out.push({ slug: rel.replace(/\.md$/iu, ''), relPath: rel, fullPath: full })
      }
    }
  }
  walk(repoDir)
  out.sort((a, b) => a.relPath.localeCompare(b.relPath))
  return out
}

/**
 * Orca Tidy-up weekly consolidation (`merge | retire | demote`):
 * - Uses `L<line>#<hash4>` stable line anchors.
 * - Protects `owner-locked` spans, `owner_verified` pages, and `always`/`never` invariant lines.
 * - Enforces `<= 25%` truth loss cap across the consolidation pass.
 * - Writes 14-day `readd_blocked_until` tombstones for retired bullets.
 */
export function runOrcaTidyUp(opts: {
  targetRepoDir: string
  brain: BrainKind
  dreamId: string
  nowMs: number
  tombstoneFilePath?: string
  db?: DatabaseSync
  /** The Store's shared claims instance (tombstones are written through it). */
  claims?: ClaimsStore
  owner?: string
  truthLossCap?: number
  mergeSimilarityThreshold?: number
}): OrcaTidyUpReport {
  const nowIso = new Date(opts.nowMs).toISOString()
  const truthLossCap = opts.truthLossCap ?? ORCA_MAX_TRUTH_LOSS_RATIO
  const mergeThreshold = opts.mergeSimilarityThreshold ?? 0.78
  const pages = collectContentPages(opts.targetRepoDir)

  interface CandidateBullet {
    slug: string
    relPath: string
    fullPath: string
    lineIdx: number
    lineAnchor: string
    rawLine: string
    parsed: ParsedExpeLBullet
    protected: boolean
    action: 'keep' | 'merge' | 'retire' | 'demote'
    mergedIntoAnchor?: string
    reason: string
  }

  let totalTruthLinesBefore = 0
  let protectedCount = 0
  const pageStateMap = new Map<string, {
    raw: string
    parsedPage: ReturnType<typeof parseDualZonePage>
    truthLines: string[]
    lockedLines: Set<number>
    bullets: CandidateBullet[]
    isOwnerVerifiedPage: boolean
  }>()

  for (const p of pages) {
    const raw = readFileSync(p.fullPath, 'utf8')
    const parsedPage = parseDualZonePage(raw, { slug: p.slug, brain: opts.brain, mtimeMs: opts.nowMs })
    const truthLines = parsedPage.compiledTruth && parsedPage.compiledTruth !== '_No compiled truth yet._'
      ? parsedPage.compiledTruth.split(/\r?\n/u)
      : []
    const lockedLines = getLockedLineSet(truthLines)
    const isOwnerVerifiedPage = isOwnerLockedContent(raw, parsedPage.frontmatter)
    const bullets: CandidateBullet[] = []

    for (let idx = 0; idx < truthLines.length; idx += 1) {
      const line = truthLines[idx]!
      const parsedBullet = parseExpeLBullet(line)
      if (!parsedBullet.isBullet || !parsedBullet.body) continue
      totalTruthLinesBefore += 1
      const lineAnchor = formatLineAnchor(idx + 1, line)
      const isProtected = isOwnerVerifiedPage
        || lockedLines.has(idx)
        || PROTECTED_INVARIANT_LINE_RE.test(parsedBullet.body)

      if (isProtected) protectedCount += 1
      bullets.push({
        slug: p.slug,
        relPath: p.relPath,
        fullPath: p.fullPath,
        lineIdx: idx,
        lineAnchor,
        rawLine: line,
        parsed: parsedBullet,
        protected: isProtected,
        action: 'keep',
        reason: isProtected ? 'protected_invariant_or_owner_locked' : 'active',
      })
    }

    pageStateMap.set(p.slug, {
      raw,
      parsedPage,
      truthLines,
      lockedLines,
      bullets,
      isOwnerVerifiedPage,
    })
  }

  // Plan merge | retire | demote per page
  const mutableCandidates: CandidateBullet[] = []
  for (const state of pageStateMap.values()) {
    // 1. Identify retirements (score <= 0 or expired inline until)
    for (const b of state.bullets) {
      if (b.protected) continue
      const inlineUntil = /(?:until\s*[:=]\s*|<!--\s*until:\s*)(\d{4}-\d{2}-\d{2}(?:T[0-9:.+-]+Z?)?)/iu.exec(b.rawLine)
      const isExpired = inlineUntil?.[1] ? Date.parse(inlineUntil[1]) < opts.nowMs : false
      if (b.parsed.score <= 0 || isExpired) {
        b.action = 'retire'
        b.reason = b.parsed.score <= 0 ? 'expel_score_zero_or_less' : `expired_until:${inlineUntil?.[1]}`
        mutableCandidates.push(b)
      }
    }

    // 2. Identify near-duplicate merges (keep highest-scored / earliest protected or stronger bullet)
    const activeBullets = state.bullets.filter(b => b.action === 'keep')
    for (let i = 0; i < activeBullets.length; i += 1) {
      const a = activeBullets[i]!
      if (a.action !== 'keep') continue
      for (let j = i + 1; j < activeBullets.length; j += 1) {
        const b = activeBullets[j]!
        if (b.action !== 'keep') continue
        const sim = computeLexicalJaccard(a.parsed.body, b.parsed.body)
        if (sim >= mergeThreshold) {
          if (!b.protected && (a.protected || a.parsed.score >= b.parsed.score)) {
            b.action = 'merge'
            b.mergedIntoAnchor = a.lineAnchor
            b.reason = `merged_into_${a.lineAnchor}_sim_${sim.toFixed(2)}`
            mutableCandidates.push(b)
          } else if (!a.protected) {
            a.action = 'merge'
            a.mergedIntoAnchor = b.lineAnchor
            a.reason = `merged_into_${b.lineAnchor}_sim_${sim.toFixed(2)}`
            mutableCandidates.push(a)
            break
          }
        }
      }
    }

    // 3. Identify demotions (score === 1 low-confidence bullets moved to timeline)
    for (const b of state.bullets) {
      if (b.protected || b.action !== 'keep') continue
      if (b.parsed.hasExplicitScore && b.parsed.score === 1) {
        b.action = 'demote'
        b.reason = 'low_expel_score_demoted_to_timeline'
        mutableCandidates.push(b)
      }
    }
  }

  // Enforce <= 25% truth loss cap across all removable/demotable lines
  const maxLossLines = totalTruthLinesBefore > 0
    ? Math.floor(totalTruthLinesBefore * truthLossCap)
    : 0
  if (mutableCandidates.length > maxLossLines) {
    // Prioritize retire -> merge -> demote up to the 25% cap; revert excess back to 'keep'
    const priority: Record<CandidateBullet['action'], number> = {
      retire: 0,
      merge: 1,
      demote: 2,
      keep: 3,
    }
    mutableCandidates.sort((a, b) => priority[a.action] - priority[b.action])
    for (let k = maxLossLines; k < mutableCandidates.length; k += 1) {
      const excess = mutableCandidates[k]!
      excess.action = 'keep'
      excess.mergedIntoAnchor = undefined
      excess.reason = 'preserved_by_25pct_truth_loss_cap'
    }
  }

  const changedFiles: string[] = []
  const tombstonesWritten: ReaddTombstone[] = []
  const operations: OrcaLineOperation[] = []
  let mergedCount = 0
  let retiredCount = 0
  let demotedCount = 0
  let removedLinesTotal = 0

  for (const [slug, state] of pageStateMap.entries()) {
    const removeLineIndices = new Set<number>()
    const demotedEntries: string[] = []

    for (const b of state.bullets) {
      operations.push({
        action: b.action,
        slug: b.slug,
        lineAnchor: b.lineAnchor,
        lineNumber: b.lineIdx + 1,
        text: b.parsed.body,
        ...(b.mergedIntoAnchor ? { mergedIntoAnchor: b.mergedIntoAnchor } : {}),
        reason: b.reason,
      })

      if (b.action === 'keep') continue
      removeLineIndices.add(b.lineIdx)
      removedLinesTotal += 1

      if (b.action === 'merge') {
        mergedCount += 1
        demotedEntries.push(`- ${nowIso} | [orca:merge:${b.lineAnchor}->${b.mergedIntoAnchor}] ${b.parsed.body}`)
      } else if (b.action === 'demote') {
        demotedCount += 1
        demotedEntries.push(`- ${nowIso} | [orca:demote:${b.lineAnchor}] ${b.parsed.body}`)
      } else if (b.action === 'retire') {
        retiredCount += 1
        demotedEntries.push(`- ${nowIso} | [orca:retire:${b.lineAnchor}] ${b.parsed.body}`)
        if (opts.tombstoneFilePath) {
          const tomb = appendReaddTombstone(opts.tombstoneFilePath, {
            brain: opts.brain,
            slug,
            text: b.parsed.body,
            reason: b.reason,
            nowMs: opts.nowMs,
            blockedDays: READD_BLOCK_DAYS,
          })
          tombstonesWritten.push(tomb)
        }
        const sqlTomb = recordSqliteTombstone(opts.db, {
          owner: opts.owner ?? 'owner',
          brain: opts.brain,
          slug,
          text: b.parsed.body,
          reason: b.reason,
          nowMs: opts.nowMs,
          blockedDays: READD_BLOCK_DAYS,
        }, opts.claims)
        if (sqlTomb && !opts.tombstoneFilePath) {
          tombstonesWritten.push(sqlTomb)
        }
      }
    }

    if (removeLineIndices.size === 0) continue

    const nextTruthLines = state.truthLines.filter((_, idx) => !removeLineIndices.has(idx))
    const nextTruth = nextTruthLines.join('\n').trim()
    const nextTimeline = [state.parsedPage.timeline.trim(), ...demotedEntries]
      .filter(Boolean)
      .join('\n')

    const rendered = renderDualZonePage({
      slug,
      title: state.parsedPage.title,
      brain: opts.brain,
      trustTag: 'agent_dreamed',
      sensitivity: state.parsedPage.sensitivity,
      sourceRef: state.parsedPage.sourceRef,
      updatedAtIso: nowIso,
      compiledTruth: nextTruth,
      timeline: nextTimeline,
      wikilinks: state.parsedPage.wikilinks,
      extraFrontmatter: state.parsedPage.frontmatter,
    })

    const violations = validateMemfsWrite({
      brain: opts.brain,
      repoDir: opts.targetRepoDir,
      relPath: `${slug}.md`,
      nextContent: rendered,
      previousContent: state.raw,
      writer: 'dream',
    })
    if (violations.length === 0) {
      writeFileSync(join(opts.targetRepoDir, `${slug}.md`), rendered, 'utf8')
      changedFiles.push(`${slug}.md`)
    }
  }

  const totalTruthLinesAfter = Math.max(0, totalTruthLinesBefore - removedLinesTotal)
  const truthLossRatio = totalTruthLinesBefore > 0
    ? Number((removedLinesTotal / totalTruthLinesBefore).toFixed(4))
    : 0

  return {
    brain: opts.brain,
    totalTruthLinesBefore,
    totalTruthLinesAfter,
    truthLossRatio,
    truthLossCap,
    mergedCount,
    retiredCount,
    demotedCount,
    protectedCount,
    changedFiles,
    tombstonesWritten,
    operations,
  }
}
