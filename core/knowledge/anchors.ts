import { existsSync, readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import type { Store } from '../storage/store.ts'
import type { KbAnchorRecord, KbAnchorStatus } from '../storage/knowledge-journal.ts'
import {
  computeLineHash,
  decodeLineRangeHash,
  encodeLineRangeHash,
  fileContainsSymbol,
  findContextSimilarWindow,
  findRenamedPathViaGit,
  findRenamedPathViaGitAsync,
  findSymbolLineWindow,
  formatCodeAnchor,
  parseCodeAnchor,
  safeWorkspaceFile,
  type AnchorDecisionState,
  type KbAnchorV2Record,
  type LinkAnchorInput,
  type ParsedCodeAnchor,
  type VerifyAnchorResult,
} from './anchors-git-and-parse.ts'
import { ensureMemoryV3Schema } from './claims-store.ts'
import type { BrainKind } from './trust.ts'

export {
  computeLineHash,
  decodeLineRangeHash,
  encodeLineRangeHash,
  formatCodeAnchor,
  parseCodeAnchor,
  type AnchorDecisionState,
  type KbAnchorV2Record,
  type LinkAnchorInput,
  type ParsedCodeAnchor,
  type VerifyAnchorResult,
}

export class AnchorIndex {
  private readonly store: Store
  private readonly db: DatabaseSync | null
  private readonly nowMs: () => number
  private hasAnyV2Stmt?: ReturnType<DatabaseSync['prepare']>

  constructor(options: {
    store: Store
    db?: DatabaseSync
    nowMs?: () => number
  }) {
    this.store = options.store
    this.db = options.db ?? options.store.rawDb ?? null
    this.nowMs = options.nowMs ?? (() => Date.now())
    if (this.db) {
      ensureMemoryV3Schema(this.db)
    }
  }

  private mapV2(r: Record<string, unknown>): KbAnchorV2Record {
    return {
      anchorId: String(r.anchor_id),
      owner: String(r.owner),
      brain: String(r.brain) as BrainKind,
      repo: String(r.repo),
      commitSha: String(r.commit_sha),
      filePath: String(r.file_path),
      symbolId: r.symbol_id == null ? null : String(r.symbol_id),
      lineStart: Number(r.line_start),
      lineEnd: Number(r.line_end),
      bodyHash: String(r.body_hash),
      discourseRef: String(r.discourse_ref),
      speakerId: r.speaker_id == null ? null : String(r.speaker_id),
      discourseTs: String(r.discourse_ts),
      quote: String(r.quote),
      decisionState: String(r.decision_state) as AnchorDecisionState,
      verifyStatus: String(r.verify_status) as KbAnchorStatus,
      lastVerifiedAt: String(r.last_verified_at),
    }
  }

  private upsertV2(record: KbAnchorV2Record): void {
    if (!this.db) return
    ensureMemoryV3Schema(this.db)
    this.db.prepare(`
      INSERT INTO kb_anchors_v2(
        anchor_id, owner, brain, repo, commit_sha, file_path, symbol_id,
        line_start, line_end, body_hash, discourse_ref, speaker_id, discourse_ts,
        quote, decision_state, verify_status, last_verified_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(anchor_id) DO UPDATE SET
        commit_sha = excluded.commit_sha,
        file_path = excluded.file_path,
        symbol_id = excluded.symbol_id,
        line_start = excluded.line_start,
        line_end = excluded.line_end,
        body_hash = excluded.body_hash,
        discourse_ref = excluded.discourse_ref,
        speaker_id = excluded.speaker_id,
        discourse_ts = excluded.discourse_ts,
        quote = excluded.quote,
        decision_state = excluded.decision_state,
        verify_status = excluded.verify_status,
        last_verified_at = excluded.last_verified_at
    `).run(
      record.anchorId,
      record.owner,
      record.brain,
      record.repo,
      record.commitSha,
      record.filePath,
      record.symbolId,
      record.lineStart,
      record.lineEnd,
      record.bodyHash,
      record.discourseRef,
      record.speakerId,
      record.discourseTs,
      record.quote,
      record.decisionState,
      record.verifyStatus,
      record.lastVerifiedAt,
    )
  }

  getV2Anchor(owner: string, anchorId: string): KbAnchorV2Record | null {
    if (!this.db) return null
    const row = this.db.prepare('SELECT * FROM kb_anchors_v2 WHERE owner = ? AND anchor_id = ?').get(owner, anchorId)
    return row ? this.mapV2(row) : null
  }

  listV2Anchors(
    owner: string,
    opts: { brain?: BrainKind; repo?: string; filePath?: string; discourseRef?: string; verifyStatus?: KbAnchorStatus } = {},
  ): KbAnchorV2Record[] {
    if (!this.db) return []
    this.hasAnyV2Stmt ??= this.db.prepare('SELECT 1 FROM kb_anchors_v2 WHERE owner = ? LIMIT 1')
    if (!this.hasAnyV2Stmt.get(owner)) return []
    const rows = this.db.prepare(`
      SELECT * FROM kb_anchors_v2
      WHERE owner = ?
        AND (? IS NULL OR brain = ?)
        AND (? IS NULL OR repo = ?)
        AND (? IS NULL OR file_path = ?)
        AND (? IS NULL OR discourse_ref = ?)
        AND (? IS NULL OR verify_status = ?)
      ORDER BY last_verified_at DESC, anchor_id ASC
    `).all(
      owner,
      opts.brain ?? null,
      opts.brain ?? null,
      opts.repo ?? null,
      opts.repo ?? null,
      opts.filePath ?? null,
      opts.filePath ?? null,
      opts.discourseRef ?? null,
      opts.discourseRef ?? null,
      opts.verifyStatus ?? null,
      opts.verifyStatus ?? null,
    )
    return rows.map(r => this.mapV2(r))
  }

  linkAnchor(input: LinkAnchorInput): KbAnchorRecord {
    const parsed = parseCodeAnchor(input.codeAnchor)
    const startLine = input.startLine ?? parsed.startLine
    const endLine = input.endLine ?? parsed.endLine
    const at = input.at ?? this.nowMs()
    const atIso = new Date(at).toISOString()

    let rawHashHex = decodeLineRangeHash(input.lineHash).hashHex ?? ''
    let lineHash = input.lineHash ?? null
    if (!lineHash && input.workspaceRoot && startLine !== undefined && endLine !== undefined) {
      const fullPath = safeWorkspaceFile(input.workspaceRoot, parsed.filePath)
      if (!fullPath || !existsSync(fullPath)) {
        throw new Error(`Cannot compute line hash: file not found '${parsed.filePath}'`)
      }
      const lines = readFileSync(fullPath, 'utf8').split(/\r?\n/u)
      const slice = lines.slice(startLine - 1, endLine)
      if (slice.length !== endLine - startLine + 1) {
        throw new Error(`Line range L${startLine}-L${endLine} out of bounds for '${parsed.filePath}'`)
      }
      rawHashHex = computeLineHash(slice)
      lineHash = encodeLineRangeHash(startLine, endLine, rawHashHex)
    } else if (lineHash && startLine !== undefined && endLine !== undefined && !/^L\d+-\d+:/iu.test(lineHash)) {
      rawHashHex = lineHash.trim().toLowerCase()
      lineHash = encodeLineRangeHash(startLine, endLine, rawHashHex)
    }

    const legacy = this.store.knowledgeJournal.upsertKbAnchor({
      owner: input.owner,
      brain: input.brain ?? 'work',
      pageSlug: input.pageSlug,
      codeAnchor: input.codeAnchor.trim(),
      lineHash,
      discourseRef: input.discourseRef.trim(),
      status: 'verified',
      lastCheckedAt: at,
    })

    this.upsertV2({
      anchorId: legacy.anchorId,
      owner: input.owner,
      brain: input.brain ?? 'work',
      repo: parsed.repo,
      commitSha: parsed.sha,
      filePath: parsed.filePath,
      symbolId: input.symbolId ?? parsed.symbol,
      lineStart: startLine ?? 1,
      lineEnd: endLine ?? (startLine ?? 1),
      bodyHash: rawHashHex,
      discourseRef: input.discourseRef.trim(),
      speakerId: input.speakerId ?? null,
      discourseTs: input.discourseTs ?? atIso,
      quote: input.quote ?? input.codeAnchor.trim(),
      decisionState: input.decisionState ?? 'agreed',
      verifyStatus: 'verified',
      lastVerifiedAt: atIso,
    })

    return legacy
  }

  findByCodeAnchor(owner: string, codeAnchor: string): KbAnchorRecord[] {
    return this.store.knowledgeJournal.listKbAnchors(owner, { codeAnchor: codeAnchor.trim() })
  }

  findByDiscourseRef(owner: string, discourseRef: string): KbAnchorRecord[] {
    return this.store.knowledgeJournal.listKbAnchors(owner, { discourseRef: discourseRef.trim() })
  }

  listByPage(owner: string, brain: BrainKind, pageSlug: string): KbAnchorRecord[] {
    return this.store.knowledgeJournal.listKbAnchors(owner, { brain, pageSlug })
  }

  private syncV2Status(
    owner: string,
    anchorId: string,
    patch: {
      verifyStatus: KbAnchorStatus
      filePath?: string
      lineStart?: number
      lineEnd?: number
      bodyHash?: string
      lastVerifiedAt: string
    },
  ): KbAnchorV2Record | undefined {
    const existing = this.getV2Anchor(owner, anchorId)
    if (!existing) return undefined
    const next: KbAnchorV2Record = {
      ...existing,
      verifyStatus: patch.verifyStatus,
      filePath: patch.filePath ?? existing.filePath,
      lineStart: patch.lineStart ?? existing.lineStart,
      lineEnd: patch.lineEnd ?? existing.lineEnd,
      bodyHash: patch.bodyHash ?? existing.bodyHash,
      lastVerifiedAt: patch.lastVerifiedAt,
    }
    this.upsertV2(next)
    return next
  }

  verifyFastCached(
    owner: string,
    anchorId: string,
    opts: { workspaceRoot?: string; nowMs?: number } = {},
  ): VerifyAnchorResult | null {
    if (!opts.workspaceRoot) {
      const v2 = this.getV2Anchor(owner, anchorId)
      const legacy = this.store.knowledgeJournal.getKbAnchor(owner, anchorId)
      if (!legacy) return null
      return {
        anchor: legacy,
        ...(v2 ? { v2Anchor: v2 } : {}),
        status: v2?.verifyStatus ?? legacy.status,
        reason: 'cached_sqlite_v2',
      }
    }
    return this.verifyAndHeal(owner, anchorId, {
      workspaceRoot: opts.workspaceRoot,
      nowMs: opts.nowMs,
      allowGitRenameHeal: false,
    })
  }

  async healStaleAnchorsAsync(
    owner: string,
    opts: { workspaceRoot: string; brain?: BrainKind; nowMs?: number },
  ): Promise<VerifyAnchorResult[]> {
    const candidates = this.listV2Anchors(owner, opts.brain ? { brain: opts.brain } : {})
    const results: VerifyAnchorResult[] = []
    for (const v2 of candidates) {
      const fullPath = safeWorkspaceFile(opts.workspaceRoot, v2.filePath)
      if (!fullPath || !existsSync(fullPath)) {
        await findRenamedPathViaGitAsync(opts.workspaceRoot, v2.filePath)
      }
      results.push(this.verifyAndHeal(owner, v2.anchorId, {
        workspaceRoot: opts.workspaceRoot,
        nowMs: opts.nowMs,
        allowGitRenameHeal: true,
      }))
    }
    return results
  }

  verifyAndHeal(
    owner: string,
    anchorId: string,
    opts: { workspaceRoot: string; nowMs?: number; allowGitRenameHeal?: boolean },
  ): VerifyAnchorResult {
    const anchor = this.store.knowledgeJournal.getKbAnchor(owner, anchorId)
    if (!anchor) {
      throw new Error(`KB anchor not found: ${anchorId}`)
    }
    const at = opts.nowMs ?? this.nowMs()
    const atIso = new Date(at).toISOString()

    if (!anchor.codeAnchor) {
      const updated = this.store.knowledgeJournal.updateKbAnchorStatus(owner, anchorId, { status: 'stale', lastCheckedAt: at })!
      const v2 = this.syncV2Status(owner, anchorId, { verifyStatus: 'stale', lastVerifiedAt: atIso })
      return { anchor: updated, v2Anchor: v2, status: 'stale', reason: 'missing_code_anchor' }
    }

    const parsed = parseCodeAnchor(anchor.codeAnchor)
    let activeFilePath = parsed.filePath
    let fullPath = safeWorkspaceFile(opts.workspaceRoot, activeFilePath)
    let renamedFromMissing = false

    if ((!fullPath || !existsSync(fullPath)) && opts.allowGitRenameHeal !== false) {
      const followed = findRenamedPathViaGit(opts.workspaceRoot, parsed.filePath)
      if (followed) {
        activeFilePath = followed
        fullPath = safeWorkspaceFile(opts.workspaceRoot, followed)
        renamedFromMissing = true
      }
    }

    if (!fullPath || !existsSync(fullPath)) {
      const updated = this.store.knowledgeJournal.updateKbAnchorStatus(owner, anchorId, { status: 'stale', lastCheckedAt: at })!
      const v2 = this.syncV2Status(owner, anchorId, { verifyStatus: 'stale', lastVerifiedAt: atIso })
      return { anchor: updated, v2Anchor: v2, status: 'stale', reason: 'file_missing' }
    }

    const lines = readFileSync(fullPath, 'utf8').split(/\r?\n/u)
    const decoded = decodeLineRangeHash(anchor.lineHash)
    const v2Existing = this.getV2Anchor(owner, anchorId)
    const startLine = parsed.startLine ?? decoded.startLine ?? v2Existing?.lineStart
    const endLine = parsed.endLine ?? decoded.endLine ?? v2Existing?.lineEnd
    const expectedHash = decoded.hashHex ?? (v2Existing?.bodyHash || null)

    if (expectedHash && startLine !== undefined && endLine !== undefined) {
      const windowLen = endLine - startLine + 1
      const currentSlice = lines.slice(startLine - 1, endLine)
      if (!renamedFromMissing && currentSlice.length === windowLen && computeLineHash(currentSlice) === expectedHash) {
        const updated = this.store.knowledgeJournal.updateKbAnchorStatus(owner, anchorId, { status: 'verified', lastCheckedAt: at })!
        const v2 = this.syncV2Status(owner, anchorId, { verifyStatus: 'verified', lastVerifiedAt: atIso })
        return {
          anchor: updated,
          v2Anchor: v2,
          status: 'verified',
          reason: 'line_hash_matched',
          previousRange: { startLine, endLine },
        }
      }

      for (let idx = 0; idx + windowLen <= lines.length; idx += 1) {
        const candidateSlice = lines.slice(idx, idx + windowLen)
        if (computeLineHash(candidateSlice) === expectedHash) {
          const newStart = idx + 1
          const newEnd = idx + windowLen
          const nextLineHash = encodeLineRangeHash(newStart, newEnd, expectedHash)
          const hadLineSuffix = /:L\d+-L?\d+$/u.test(anchor.codeAnchor)
          const nextCodeAnchor = hadLineSuffix || renamedFromMissing
            ? formatCodeAnchor({ ...parsed, filePath: activeFilePath, startLine: newStart, endLine: newEnd }, hadLineSuffix)
            : anchor.codeAnchor
          const updated = this.store.knowledgeJournal.updateKbAnchorStatus(owner, anchorId, {
            status: 'healed',
            codeAnchor: nextCodeAnchor,
            lineHash: nextLineHash,
            lastCheckedAt: at,
          })!
          const v2 = this.syncV2Status(owner, anchorId, {
            verifyStatus: 'healed',
            filePath: activeFilePath,
            lineStart: newStart,
            lineEnd: newEnd,
            bodyHash: expectedHash,
            lastVerifiedAt: atIso,
          })
          return {
            anchor: updated,
            v2Anchor: v2,
            status: 'healed',
            reason: renamedFromMissing
              ? `renamed_to_${activeFilePath}_L${newStart}-${newEnd}`
              : `shifted_L${startLine}-${endLine}_to_L${newStart}-${newEnd}`,
            previousRange: { startLine, endLine },
            healedRange: { startLine: newStart, endLine: newEnd },
            ...(renamedFromMissing ? { healedFilePath: activeFilePath } : {}),
          }
        }
      }
    }

    if (renamedFromMissing && fileContainsSymbol(lines, parsed.symbol)) {
      const symWin = findSymbolLineWindow(lines, parsed.symbol, Math.max(1, (endLine ?? 1) - (startLine ?? 1) + 1))
      const newStart = symWin?.startLine ?? startLine ?? 1
      const newEnd = symWin?.endLine ?? endLine ?? newStart
      const nextHash = computeLineHash(lines.slice(newStart - 1, newEnd))
      const nextCodeAnchor = formatCodeAnchor({ ...parsed, filePath: activeFilePath, startLine: newStart, endLine: newEnd }, true)
      const updated = this.store.knowledgeJournal.updateKbAnchorStatus(owner, anchorId, {
        status: 'healed',
        codeAnchor: nextCodeAnchor,
        lineHash: encodeLineRangeHash(newStart, newEnd, nextHash),
        lastCheckedAt: at,
      })!
      const v2 = this.syncV2Status(owner, anchorId, {
        verifyStatus: 'healed',
        filePath: activeFilePath,
        lineStart: newStart,
        lineEnd: newEnd,
        bodyHash: nextHash,
        lastVerifiedAt: atIso,
      })
      return {
        anchor: updated,
        v2Anchor: v2,
        status: 'healed',
        reason: `renamed_and_symbol_relocated:${activeFilePath}`,
        ...(startLine !== undefined && endLine !== undefined ? { previousRange: { startLine, endLine } } : {}),
        healedRange: { startLine: newStart, endLine: newEnd },
        healedFilePath: activeFilePath,
      }
    }

    if (v2Existing?.quote && v2Existing.quote !== anchor.codeAnchor && startLine !== undefined && endLine !== undefined) {
      const ctxWin = findContextSimilarWindow(lines, v2Existing.quote, parsed.symbol, endLine - startLine + 1, startLine)
      if (ctxWin) {
        const nextHash = computeLineHash(lines.slice(ctxWin.startLine - 1, ctxWin.endLine))
        const nextLineHash = encodeLineRangeHash(ctxWin.startLine, ctxWin.endLine, nextHash)
        const hadLineSuffix = /:L\d+-L?\d+$/u.test(anchor.codeAnchor)
        const nextCodeAnchor = hadLineSuffix || renamedFromMissing
          ? formatCodeAnchor({ ...parsed, filePath: activeFilePath, startLine: ctxWin.startLine, endLine: ctxWin.endLine }, hadLineSuffix)
          : anchor.codeAnchor
        const updated = this.store.knowledgeJournal.updateKbAnchorStatus(owner, anchorId, {
          status: 'healed',
          codeAnchor: nextCodeAnchor,
          lineHash: nextLineHash,
          lastCheckedAt: at,
        })!
        const v2 = this.syncV2Status(owner, anchorId, {
          verifyStatus: 'healed',
          filePath: activeFilePath,
          lineStart: ctxWin.startLine,
          lineEnd: ctxWin.endLine,
          bodyHash: nextHash,
          lastVerifiedAt: atIso,
        })
        return {
          anchor: updated,
          v2Anchor: v2,
          status: 'healed',
          reason: `context_similarity_relocated_L${startLine}-${endLine}_to_L${ctxWin.startLine}-${ctxWin.endLine}`,
          previousRange: { startLine, endLine },
          healedRange: { startLine: ctxWin.startLine, endLine: ctxWin.endLine },
          ...(renamedFromMissing ? { healedFilePath: activeFilePath } : {}),
        }
      }
    }

    if (fileContainsSymbol(lines, parsed.symbol)) {
      const updated = this.store.knowledgeJournal.updateKbAnchorStatus(owner, anchorId, { status: 'drifted', lastCheckedAt: at })!
      const v2 = this.syncV2Status(owner, anchorId, { verifyStatus: 'drifted', lastVerifiedAt: atIso })
      return {
        anchor: updated,
        v2Anchor: v2,
        status: 'drifted',
        reason: 'symbol_present_lines_changed',
        ...(startLine !== undefined && endLine !== undefined ? { previousRange: { startLine, endLine } } : {}),
      }
    }

    const updated = this.store.knowledgeJournal.updateKbAnchorStatus(owner, anchorId, { status: 'stale', lastCheckedAt: at })!
    const v2 = this.syncV2Status(owner, anchorId, { verifyStatus: 'stale', lastVerifiedAt: atIso })
    return {
      anchor: updated,
      v2Anchor: v2,
      status: 'stale',
      reason: 'symbol_missing',
      ...(startLine !== undefined && endLine !== undefined ? { previousRange: { startLine, endLine } } : {}),
    }
  }
}
