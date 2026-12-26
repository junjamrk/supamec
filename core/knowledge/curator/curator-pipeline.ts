import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { ensurePolicyAndChannelsSchema } from '../../outbound/intent-types.ts'
import { ClaimsStore } from '../claims-store.ts'
import { isContentOrSlugTombstoned } from '../claims-store/mutations.ts'
import {
  normalizePageSlug,
  parseDualZonePage,
  renderDualZonePage,
} from '../dual-brain.ts'
import { detectL4OrSecretLeak, validateMemfsWrite } from '../memfs.ts'
import { texts } from '../nightly-scope.ts'
import type { BrainKind, SensitivityLevel } from '../trust.ts'
import {
  EXPEL_INITIAL_SCORE,
  PRIVILEGE_ESCALATION_RE,
  PROPOSALS_MARKER,
  PROTECTED_DREAM_SLUG_RE,
  READD_BLOCK_DAYS,
  type AceAppliedOpOutcome,
  type AceApplyResult,
  type AceDeltaOperation,
  type ReaddTombstone,
} from './schemas.ts'
import {
  appendReaddTombstone,
  computeLexicalJaccard,
  computeLineHash4,
  findBlockingTombstone,
  formatLineAnchor,
  getLockedLineSet,
  isOwnerLockedContent,
  parseExpeLBullet,
  parseLineAnchor,
  readSqliteTombstones,
  readTombstones,
  recordSqliteTombstone,
  renderExpeLBullet,
  tokenizeForLexicalMatch,
} from './signals-and-delta.ts'

export { runOrcaTidyUp } from './orca-tidy.ts'

interface BlockedEdgeTombstoneEntry {
  nodeA: string
  nodeB: string
  readdBlockedUntil: string
}

function stripEdgeNodePrefix(raw: string): string {
  return raw.trim().replace(/^(?:kb|page|slug|sit|art|ep|claim|topic|subj|subject):/iu, '').trim().toLowerCase()
}

function readBlockedEdgeTombstones(
  db: DatabaseSync | undefined,
  owner: string,
  nowMs: number,
): BlockedEdgeTombstoneEntry[] {
  if (!db) return []
  try {
    const hasTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'blocked_edge_tombstones'").get(),
    )
    if (!hasTable) return []
    const ttlMs = READD_BLOCK_DAYS * 86_400_000
    const rows = db.prepare(`
      SELECT node_a, node_b, created_at
      FROM blocked_edge_tombstones
      WHERE owner = ?
    `).all(owner) as Array<{ node_a: string; node_b: string; created_at: number }>
    const out: BlockedEdgeTombstoneEntry[] = []
    for (const r of rows) {
      const blockedUntilMs = Number(r.created_at) + ttlMs
      if (!Number.isFinite(blockedUntilMs) || blockedUntilMs <= nowMs) continue
      out.push({
        nodeA: stripEdgeNodePrefix(String(r.node_a)),
        nodeB: stripEdgeNodePrefix(String(r.node_b)),
        readdBlockedUntil: new Date(blockedUntilMs).toISOString(),
      })
    }
    return out
  } catch {
    return []
  }
}

function findBlockingEdgeTombstone(
  entries: readonly BlockedEdgeTombstoneEntry[],
  opts: { slug: string; text: string; wikilinks?: readonly string[] },
): BlockedEdgeTombstoneEntry | null {
  if (entries.length === 0) return null
  const normSlug = stripEdgeNodePrefix(opts.slug)
  const normText = opts.text.trim().toLowerCase()
  const linked = new Set<string>(
    (opts.wikilinks ?? []).map(w => stripEdgeNodePrefix(w)).filter(Boolean),
  )
  for (const m of opts.text.matchAll(/\[\[([^|\]]+)(?:\|[^\]]+)?\]\]/gu)) {
    const target = stripEdgeNodePrefix(m[1] ?? '')
    if (target) linked.add(target)
  }
  const matchesNode = (node: string, allowSlug: boolean): boolean => {
    if (!node) return false
    if (allowSlug && node === normSlug) return true
    if (linked.has(node)) return true
    if (normText && (normText === node || normText.includes(node) || computeLexicalJaccard(normText, node) >= 0.75)) {
      return true
    }
    return false
  }
  for (const entry of entries) {
    const aSlug = entry.nodeA === normSlug
    const bSlug = entry.nodeB === normSlug
    if (aSlug && matchesNode(entry.nodeB, false)) return entry
    if (bSlug && matchesNode(entry.nodeA, false)) return entry
    if (matchesNode(entry.nodeA, true) && matchesNode(entry.nodeB, true)) return entry
  }
  return null
}

function appendProposalLine(existingTruth: string, proposalText: string, dreamId: string, nowIso: string): string {
  const cleaned = proposalText.replace(/\r?\n+/g, ' ').trim()
  if (!cleaned) return existingTruth
  const line = `- ${nowIso} | [dream:${dreamId}] ${cleaned}`
  const base = existingTruth.trim()
  if (base.includes(PROPOSALS_MARKER)) {
    return `${base}\n${line}`
  }
  return base ? `${base}\n\n${PROPOSALS_MARKER}\n${line}` : `${PROPOSALS_MARKER}\n${line}`
}

function recordLockedProposalRow(
  db: DatabaseSync | undefined,
  owner: string,
  slug: string,
  proposedChange: string,
  reason: string,
  dreamId: string,
  nowMs: number,
): string | undefined {
  if (!db) return undefined
  try {
    ensurePolicyAndChannelsSchema(db)
    const proposalId = `prop_${randomUUID()}`
    const payload = {
      slug,
      proposedChange,
      reason,
      dreamId,
    }
    db.prepare(`
      INSERT INTO learning_proposals (proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at)
      VALUES (?, ?, 'dream_owner_locked', ?, ?, 'open', ?, NULL)
    `).run(proposalId, owner, `kb:${slug}`, JSON.stringify(payload), nowMs)
    return proposalId
  } catch {
    return undefined
  }
}

function locateTargetLineIndex(
  lines: readonly string[],
  selector: { lineAnchor?: string, bulletId?: string, matchText?: string },
): number {
  if (selector.lineAnchor) {
    const parsed = parseLineAnchor(selector.lineAnchor)
    if (parsed) {
      const idx = parsed.line - 1
      if (idx >= 0 && idx < lines.length && computeLineHash4(lines[idx]!) === parsed.hash4) {
        return idx
      }
      const shiftedIdx = lines.findIndex(l => computeLineHash4(l) === parsed.hash4)
      if (shiftedIdx >= 0) return shiftedIdx
    }
  }
  if (selector.bulletId) {
    const needle = `rule:${selector.bulletId}`
    const byId = lines.findIndex(l => l.includes(needle))
    if (byId >= 0) return byId
  }
  if (selector.matchText) {
    const q = selector.matchText.trim().toLowerCase()
    const exact = lines.findIndex(l => parseExpeLBullet(l).body.toLowerCase() === q)
    if (exact >= 0) return exact
    const substr = lines.findIndex(l => l.toLowerCase().includes(q))
    if (substr >= 0) return substr
  }
  return -1
}

function checkGateForDelta(brain: BrainKind, slug: string, text: string): { allowed: boolean, reason?: string } {
  if (PROTECTED_DREAM_SLUG_RE.test(slug)) {
    return { allowed: false, reason: 'protected_system_page' }
  }
  if (brain === 'work' && /^system\/(?:style-playbook|coding-soul|human)$/iu.test(slug)) {
    return { allowed: false, reason: 'private_system_page_in_work_brain' }
  }
  if (PRIVILEGE_ESCALATION_RE.test(text)) {
    return { allowed: false, reason: 'privilege_escalation_or_injection_blocked' }
  }
  if (brain === 'work') {
    const leak = detectL4OrSecretLeak(text)
    if (leak.leaked) {
      return { allowed: false, reason: `work_brain_l4_leak_blocked:${leak.reason ?? 'secret'}` }
    }
  }
  return { allowed: true }
}

/**
 * Applies atomic ACE JSON delta operations inside `targetRepoDir` (typically an isolated Git worktree).
 * NEVER overwrites entire MemFS pages blindly: edits/scores only targeted bullets or timeline entries.
 */
export function applyAceDeltas(opts: {
  targetRepoDir: string
  brain: BrainKind
  dreamId: string
  owner: string
  nowMs: number
  ops: readonly AceDeltaOperation[]
  tombstoneFilePath?: string
  db?: DatabaseSync
  claims?: ClaimsStore
}): AceApplyResult {
  const nowIso = new Date(opts.nowMs).toISOString()
  const tombstones = [
    ...(opts.tombstoneFilePath ? readTombstones(opts.tombstoneFilePath) : []),
    ...readSqliteTombstones(opts.db, opts.owner, opts.brain, nowIso),
  ]
  const edgeTombstones = readBlockedEdgeTombstones(opts.db, opts.owner, opts.nowMs)
  const outcomes: AceAppliedOpOutcome[] = []
  const changedFilesSet = new Set<string>()
  const tombstonesAdded: ReaddTombstone[] = []
  let appliedCount = 0
  let prunedCount = 0
  let proposalCount = 0
  let blockedCount = 0

  for (const op of opts.ops) {
    let slug: string
    try {
      slug = normalizePageSlug(op.slug)
    } catch {
      outcomes.push({ op: op.op, slug: op.slug, status: 'blocked', reason: 'invalid_slug' })
      blockedCount += 1
      continue
    }

    const relPath = `${slug}.md`
    const fullPath = join(opts.targetRepoDir, relPath)
    const existingRaw = existsSync(fullPath) ? readFileSync(fullPath, 'utf8') : null
    const existing = existingRaw !== null
      ? parseDualZonePage(existingRaw, { slug, brain: opts.brain, mtimeMs: opts.nowMs })
      : null

    const textToInspect =
      op.op === 'ADD_BULLET' ? `${op.title ?? ''}\n${op.text}`
        : op.op === 'UPDATE_BULLET' ? op.newText
          : op.op === 'APPEND_TIMELINE' ? `${op.title ?? ''}\n${op.entry}`
            : op.op === 'PROPOSE_LOCKED_CHANGE' ? op.proposedChange
              : ''

    if (textToInspect) {
      const gate = checkGateForDelta(opts.brain, slug, textToInspect)
      if (!gate.allowed) {
        outcomes.push({ op: op.op, slug, status: 'blocked', reason: gate.reason })
        blockedCount += 1
        continue
      }
    }

    if (op.op === 'ADD_BULLET' && op.sensitivity === 'l4' && opts.brain === 'work') {
      outcomes.push({ op: op.op, slug, status: 'blocked', reason: 'work_brain_l4_leak_blocked' })
      blockedCount += 1
      continue
    }

    if (opts.db && isContentOrSlugTombstoned(opts.db, opts.owner, opts.brain, { slug, text: texts(op).join('\n'), nowIso })) {
      outcomes.push({ op: op.op, slug, status: 'blocked', reason: 'forgotten_by_owner' })
      blockedCount += 1
      continue
    }

    // Check 14-day readd_blocked_until & blocked_edge_tombstones before adding/updating/appending
    if (op.op === 'ADD_BULLET' || op.op === 'UPDATE_BULLET' || op.op === 'APPEND_TIMELINE') {
      const candidateText = op.op === 'ADD_BULLET' ? op.text : op.op === 'UPDATE_BULLET' ? op.newText : op.entry
      const tomb = op.op === 'APPEND_TIMELINE' ? null : findBlockingTombstone(tombstones, opts.brain, candidateText, nowIso)
      if (tomb) {
        outcomes.push({
          op: op.op,
          slug,
          status: 'blocked',
          reason: `readd_blocked_until:${tomb.readdBlockedUntil}`,
        })
        blockedCount += 1
        continue
      }
      const edgeTomb = findBlockingEdgeTombstone(edgeTombstones, {
        slug,
        text: candidateText,
        wikilinks: op.op === 'ADD_BULLET' || op.op === 'APPEND_TIMELINE' ? op.wikilinks : undefined,
      })
      if (edgeTomb) {
        outcomes.push({
          op: op.op,
          slug,
          status: 'blocked',
          reason: `blocked_edge_tombstones:readd_blocked_until:${edgeTomb.readdBlockedUntil}`,
        })
        blockedCount += 1
        continue
      }
    }

    const isLocked = existingRaw !== null && isOwnerLockedContent(existingRaw, existing?.frontmatter)

    // PROPOSE_LOCKED_CHANGE (or ANY mutating op targeting an owner-locked / owner_verified page)
    if (
      op.op === 'PROPOSE_LOCKED_CHANGE'
      || (isLocked && (
        op.op === 'ADD_BULLET'
        || op.op === 'UPDATE_BULLET'
        || op.op === 'APPEND_TIMELINE'
        || op.op === 'UPVOTE_RULE'
        || op.op === 'DOWNVOTE_RULE'
      ))
    ) {
      if (!existing) {
        outcomes.push({ op: op.op, slug, status: 'skipped', reason: 'locked_target_missing' })
        continue
      }
      const proposedText = op.op === 'PROPOSE_LOCKED_CHANGE'
        ? op.proposedChange
        : op.op === 'ADD_BULLET'
          ? op.text
          : op.op === 'UPDATE_BULLET'
            ? op.newText
            : op.op === 'APPEND_TIMELINE'
              ? op.entry
              : op.op === 'UPVOTE_RULE'
                ? `[UPVOTE_RULE +${op.delta ?? 1}] ${op.matchText ?? op.bulletId ?? op.lineAnchor ?? op.claimId ?? slug}`
                : `[DOWNVOTE_RULE -${op.delta ?? 1}] ${op.matchText ?? op.bulletId ?? op.lineAnchor ?? op.claimId ?? slug}`
      const reason = op.op === 'PROPOSE_LOCKED_CHANGE'
        ? op.reason
        : op.op === 'UPDATE_BULLET'
          ? (op.reason ?? 'dream_update_on_locked_page')
          : op.op === 'ADD_BULLET'
            ? 'dream_addition_on_locked_page'
            : op.op === 'APPEND_TIMELINE'
              ? 'dream_timeline_on_locked_page'
              : op.op === 'UPVOTE_RULE'
                ? 'dream_upvote_on_locked_page'
                : (op.reason ?? 'dream_downvote_on_locked_page')
      const nextTruth = appendProposalLine(existing.compiledTruth, proposedText, opts.dreamId, nowIso)
      if (nextTruth === existing.compiledTruth) {
        outcomes.push({ op: op.op, slug, status: 'skipped', reason: 'duplicate_proposal' })
        continue
      }
      const rendered = renderDualZonePage({
        slug,
        title: existing.title,
        brain: opts.brain,
        trustTag: existing.trustTag,
        sensitivity: existing.sensitivity,
        sourceRef: existing.sourceRef,
        updatedAtIso: nowIso,
        compiledTruth: nextTruth,
        timeline: existing.timeline,
        wikilinks: existing.wikilinks,
        extraFrontmatter: existing.frontmatter,
      })
      const violations = validateMemfsWrite({
        brain: opts.brain,
        repoDir: opts.targetRepoDir,
        relPath,
        nextContent: rendered,
        previousContent: existingRaw,
        writer: 'dream',
      })
      if (violations.length > 0) {
        outcomes.push({ op: op.op, slug, status: 'blocked', reason: violations[0]!.code })
        blockedCount += 1
        continue
      }
      mkdirSync(dirname(fullPath), { recursive: true })
      writeFileSync(fullPath, rendered, 'utf8')
      changedFilesSet.add(relPath)
      const proposalId = recordLockedProposalRow(opts.db, opts.owner, slug, proposedText, reason, opts.dreamId, opts.nowMs)
      proposalCount += 1
      outcomes.push({
        op: op.op,
        slug,
        status: op.op === 'PROPOSE_LOCKED_CHANGE' ? 'applied' : 'converted_to_proposal',
        ...(proposalId ? { proposalId } : {}),
      })
      continue
    }

    const defaultSens: SensitivityLevel = opts.brain === 'private' ? 'l4' : 'normal'
    const sensitivity = existing?.sensitivity ?? (op.op === 'ADD_BULLET' || op.op === 'APPEND_TIMELINE' ? op.sensitivity ?? defaultSens : defaultSens)
    const title = (
      (op.op === 'ADD_BULLET' || op.op === 'APPEND_TIMELINE' ? op.title : undefined)
      ?? existing?.title
      ?? slug.split('/').at(-1)
      ?? slug
    ).trim()

    let truthLines = existing?.compiledTruth && existing.compiledTruth !== '_No compiled truth yet._'
      ? existing.compiledTruth.split(/\r?\n/u)
      : []
    let timeline = existing?.timeline ?? ''
    const wikilinks = new Set<string>(existing?.wikilinks ?? [])
    if (op.op === 'ADD_BULLET' || op.op === 'APPEND_TIMELINE') {
      for (const w of op.wikilinks ?? []) {
        if (w.trim()) wikilinks.add(w.trim())
      }
    }

    let opStatus: AceAppliedOpOutcome['status'] = 'applied'
    let opReason: string | undefined
    let resultingAnchor: string | undefined
    let newScore: number | undefined

    if (op.op === 'ADD_BULLET') {
      const normalizedTarget = op.text.trim().toLowerCase()
      const duplicate = truthLines.some(l => {
        const parsed = parseExpeLBullet(l)
        return parsed.body.toLowerCase() === normalizedTarget
          || (op.bulletId && parsed.bulletId === op.bulletId)
      })
      if (duplicate) {
        outcomes.push({ op: op.op, slug, status: 'skipped', reason: 'bullet_already_exists' })
        continue
      }
      const bulletLine = renderExpeLBullet({
        bulletId: op.bulletId,
        score: op.score ?? EXPEL_INITIAL_SCORE,
        body: op.text,
      })
      if (op.sectionHeading) {
        const headingNeedle = `## ${op.sectionHeading.trim()}`.toLowerCase()
        const hIdx = truthLines.findIndex(l => l.trim().toLowerCase() === headingNeedle)
        if (hIdx >= 0) {
          let insertAt = hIdx + 1
          while (insertAt < truthLines.length && !/^#{1,4}\s/u.test(truthLines[insertAt]!)) {
            insertAt += 1
          }
          const lockedLines = getLockedLineSet(truthLines)
          if (lockedLines.has(hIdx) || lockedLines.has(insertAt) || (insertAt > 0 && lockedLines.has(insertAt - 1))) {
            const proposalId = recordLockedProposalRow(opts.db, opts.owner, slug, op.text, 'locked_section_addition', opts.dreamId, opts.nowMs)
            proposalCount += 1
            outcomes.push({ op: op.op, slug, status: 'converted_to_proposal', ...(proposalId ? { proposalId } : {}) })
            continue
          }
          truthLines.splice(insertAt, 0, bulletLine)
          resultingAnchor = formatLineAnchor(insertAt + 1, bulletLine)
        } else {
          if (truthLines.length > 0 && truthLines[truthLines.length - 1]!.trim() !== '') {
            truthLines.push('')
          }
          truthLines.push(`## ${op.sectionHeading.trim()}`)
          if (op.appliesTo && op.appliesTo.length > 0) {
            truthLines.push(`<!-- applies_to: ${op.appliesTo.join(',')} -->`)
          }
          truthLines.push(bulletLine)
          resultingAnchor = formatLineAnchor(truthLines.length, bulletLine)
        }
      } else {
        truthLines.push(bulletLine)
        resultingAnchor = formatLineAnchor(truthLines.length, bulletLine)
      }
      newScore = op.score ?? EXPEL_INITIAL_SCORE
      appliedCount += 1
    } else if (op.op === 'UPDATE_BULLET') {
      if (!existing) {
        outcomes.push({ op: op.op, slug, status: 'skipped', reason: 'page_not_found' })
        continue
      }
      const idx = locateTargetLineIndex(truthLines, op)
      if (idx < 0) {
        outcomes.push({ op: op.op, slug, status: 'skipped', reason: 'target_bullet_not_found' })
        continue
      }
      const lockedLines = getLockedLineSet(truthLines)
      if (lockedLines.has(idx)) {
        const proposalId = recordLockedProposalRow(opts.db, opts.owner, slug, op.newText, op.reason ?? 'locked_line_update', opts.dreamId, opts.nowMs)
        proposalCount += 1
        outcomes.push({ op: op.op, slug, status: 'converted_to_proposal', ...(proposalId ? { proposalId } : {}) })
        continue
      }
      const parsed = parseExpeLBullet(truthLines[idx]!)
      const nextLine = parsed.hasExplicitScore || parsed.bulletId
        ? renderExpeLBullet({ prefix: parsed.prefix, bulletId: parsed.bulletId, score: parsed.score, body: op.newText })
        : `${parsed.prefix || '- '}${op.newText.trim()}`
      truthLines[idx] = nextLine
      resultingAnchor = formatLineAnchor(idx + 1, nextLine)
      newScore = parsed.score
      appliedCount += 1
    } else if (op.op === 'APPEND_TIMELINE') {
      const entryLine = `- ${nowIso} | [dream:${opts.dreamId}] ${op.entry.trim()}`
      timeline = timeline.trim() ? `${timeline.trim()}\n${entryLine}` : entryLine
      appliedCount += 1
    } else if (op.op === 'UPVOTE_RULE') {
      if (op.claimId && opts.claims) {
        opts.claims.upvoteClaim(opts.owner, op.claimId, nowIso)
      }
      if (!existing) {
        if (op.claimId) {
          outcomes.push({ op: op.op, slug, status: 'applied', reason: 'claim_upvoted' })
          appliedCount += 1
        } else {
          outcomes.push({ op: op.op, slug, status: 'skipped', reason: 'page_not_found' })
        }
        continue
      }
      const idx = locateTargetLineIndex(truthLines, op)
      if (idx < 0) {
        outcomes.push({ op: op.op, slug, status: 'skipped', reason: 'target_rule_not_found' })
        continue
      }
      const parsed = parseExpeLBullet(truthLines[idx]!)
      const updatedScore = parsed.score + (op.delta ?? 1)
      const nextLine = renderExpeLBullet({
        prefix: parsed.prefix || '- ',
        bulletId: op.bulletId ?? parsed.bulletId,
        score: updatedScore,
        body: parsed.body,
      })
      truthLines[idx] = nextLine
      resultingAnchor = formatLineAnchor(idx + 1, nextLine)
      newScore = updatedScore
      appliedCount += 1
    } else if (op.op === 'DOWNVOTE_RULE') {
      if (!existing) {
        outcomes.push({ op: op.op, slug, status: 'skipped', reason: 'page_not_found' })
        continue
      }
      const idx = locateTargetLineIndex(truthLines, op)
      if (idx < 0) {
        outcomes.push({ op: op.op, slug, status: 'skipped', reason: 'target_rule_not_found' })
        continue
      }
      const lockedLines = getLockedLineSet(truthLines)
      if (lockedLines.has(idx)) {
        outcomes.push({ op: op.op, slug, status: 'blocked', reason: 'owner_locked_line_protected' })
        blockedCount += 1
        continue
      }
      if (op.claimId && opts.claims) {
        const targetClaim = opts.claims.getClaim(opts.owner, op.claimId)
        if (!targetClaim || targetClaim.trustTag !== 'owner_verified') {
          opts.claims.retractClaim(opts.owner, op.claimId, { readdBlockedDays: READD_BLOCK_DAYS, atIso: nowIso })
        }
      }
      const parsed = parseExpeLBullet(truthLines[idx]!)
      const updatedScore = parsed.score - (op.delta ?? 1)
      newScore = updatedScore
      if (updatedScore <= 0) {
        const removedBody = parsed.body
        truthLines.splice(idx, 1)
        const archiveEntry = `- ${nowIso} | [pruned:score=${updatedScore}] ${removedBody}${op.reason ? ` (${op.reason})` : ''}`
        timeline = timeline.trim() ? `${timeline.trim()}\n${archiveEntry}` : archiveEntry
        if (opts.tombstoneFilePath) {
          const tomb = appendReaddTombstone(opts.tombstoneFilePath, {
            brain: opts.brain,
            slug,
            text: removedBody,
            reason: op.reason ?? 'expel_score_pruned_at_zero',
            nowMs: opts.nowMs,
          })
          tombstones.push(tomb)
          tombstonesAdded.push(tomb)
        }
        const sqlTomb = recordSqliteTombstone(opts.db, {
          owner: opts.owner,
          brain: opts.brain,
          slug,
          text: removedBody,
          reason: op.reason ?? 'expel_score_pruned_at_zero',
          nowMs: opts.nowMs,
        }, opts.claims)
        if (sqlTomb) {
          tombstones.push(sqlTomb)
          if (!opts.tombstoneFilePath) tombstonesAdded.push(sqlTomb)
        }
        opStatus = 'pruned'
        opReason = 'score_reached_zero'
        prunedCount += 1
      } else {
        const nextLine = renderExpeLBullet({
          prefix: parsed.prefix || '- ',
          bulletId: op.bulletId ?? parsed.bulletId,
          score: updatedScore,
          body: parsed.body,
        })
        truthLines[idx] = nextLine
        resultingAnchor = formatLineAnchor(idx + 1, nextLine)
        appliedCount += 1
      }
    }

    const nextTruth = truthLines.join('\n').trim()
    const rendered = renderDualZonePage({
      slug,
      title,
      brain: opts.brain,
      trustTag: 'agent_dreamed',
      sensitivity,
      sourceRef: (op.op === 'ADD_BULLET' || op.op === 'UPDATE_BULLET' || op.op === 'APPEND_TIMELINE' ? op.sourceRef : undefined)
        ?? existing?.sourceRef
        ?? `dream:${opts.dreamId}`,
      updatedAtIso: nowIso,
      compiledTruth: nextTruth,
      timeline,
      wikilinks: [...wikilinks],
      extraFrontmatter: existing?.frontmatter,
    })

    const violations = validateMemfsWrite({
      brain: opts.brain,
      repoDir: opts.targetRepoDir,
      relPath,
      nextContent: rendered,
      previousContent: existingRaw,
      writer: 'dream',
    })
    if (violations.length > 0) {
      outcomes.push({ op: op.op, slug, status: 'blocked', reason: violations[0]!.code })
      blockedCount += 1
      continue
    }

    mkdirSync(dirname(fullPath), { recursive: true })
    writeFileSync(fullPath, rendered, 'utf8')
    changedFilesSet.add(relPath)
    outcomes.push({
      op: op.op,
      slug,
      status: opStatus,
      ...(opReason ? { reason: opReason } : {}),
      ...(resultingAnchor ? { lineAnchor: resultingAnchor } : {}),
      ...(newScore !== undefined ? { newScore } : {}),
    })
  }

  return {
    outcomes,
    changedFiles: [...changedFilesSet],
    appliedCount,
    prunedCount,
    proposalCount,
    blockedCount,
    tombstonesAdded,
  }
}
