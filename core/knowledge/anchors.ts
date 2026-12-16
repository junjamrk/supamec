import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import type { Store } from '../storage/store.ts'
import type { KbAnchorRecord, KbAnchorStatus } from '../storage/super-agent.ts'
import { ensureMemoryV3Schema } from './claims-store.ts'
import type { BrainKind } from './trust.ts'

const execFileAsync = promisify(execFile)

export interface ParsedCodeAnchor {
  repo: string
  sha: string
  filePath: string
  symbol: string
  startLine?: number
  endLine?: number
}

export type AnchorDecisionState =
  | 'proposed'
  | 'agreed'
  | 'implementing'
  | 'implemented'
  | 'superseded'
  | 'reverted'

export interface KbAnchorV2Record {
  anchorId: string
  owner: string
  brain: BrainKind
  repo: string
  commitSha: string
  filePath: string
  symbolId: string | null
  lineStart: number
  lineEnd: number
  bodyHash: string
  discourseRef: string
  speakerId: string | null
  discourseTs: string
  quote: string
  decisionState: AnchorDecisionState
  verifyStatus: KbAnchorStatus
  lastVerifiedAt: string
}

export interface LinkAnchorInput {
  owner: string
  brain?: BrainKind
  pageSlug: string
  codeAnchor: string
  discourseRef: string
  workspaceRoot?: string
  startLine?: number
  endLine?: number
  lineHash?: string
  symbolId?: string | null
  speakerId?: string | null
  discourseTs?: string
  quote?: string
  decisionState?: AnchorDecisionState
  at?: number
}

export interface VerifyAnchorResult {
  anchor: KbAnchorRecord
  v2Anchor?: KbAnchorV2Record
  status: KbAnchorStatus
  reason: string
  previousRange?: { startLine: number, endLine: number }
  healedRange?: { startLine: number, endLine: number }
  healedFilePath?: string
}

export function computeLineHash(lines: readonly string[] | string): string {
  const normalized = Array.isArray(lines)
    ? lines.map(l => l.replace(/\r$/u, '')).join('\n')
    : String(lines).replace(/\r\n/gu, '\n')
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

export function encodeLineRangeHash(startLine: number, endLine: number, hashHex: string): string {
  return `L${startLine}-${endLine}:${hashHex}`
}

export function decodeLineRangeHash(raw: string | null | undefined): {
  startLine?: number
  endLine?: number
  hashHex: string | null
} {
  if (!raw) return { hashHex: null }
  const m = /^L(\d+)-(\d+):([a-f0-9]{16,64})$/iu.exec(raw.trim())
  if (m) {
    return {
      startLine: Number(m[1]),
      endLine: Number(m[2]),
      hashHex: m[3]!.toLowerCase(),
    }
  }
  return { hashHex: raw.trim().toLowerCase() }
}

/**
 * Parses `repo@sha:path#symbol` (with optional `:Lstart-Lend` suffix).
 */
export function parseCodeAnchor(raw: string): ParsedCodeAnchor {
  const trimmed = raw.trim()
  const match = /^([^@\s]+)@([^:\s]+):([^#\s]+)#([^\s:]+)(?::L(\d+)-L?(\d+))?$/u.exec(trimmed)
  if (!match) {
    throw new Error(`Invalid code anchor format (expected repo@sha:path#symbol): '${raw}'`)
  }
  const startLine = match[5] ? Number(match[5]) : undefined
  const endLine = match[6] ? Number(match[6]) : undefined
  if (startLine !== undefined && endLine !== undefined && (startLine < 1 || endLine < startLine)) {
    throw new Error(`Invalid line range in code anchor: '${raw}'`)
  }
  return {
    repo: match[1]!,
    sha: match[2]!,
    filePath: match[3]!,
    symbol: match[4]!,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  }
}

export function formatCodeAnchor(parsed: ParsedCodeAnchor, includeLines = false): string {
  const base = `${parsed.repo}@${parsed.sha}:${parsed.filePath}#${parsed.symbol}`
  if (includeLines && parsed.startLine !== undefined && parsed.endLine !== undefined) {
    return `${base}:L${parsed.startLine}-L${parsed.endLine}`
  }
  return base
}

function safeWorkspaceFile(workspaceRoot: string, filePath: string): string | null {
  const root = resolve(workspaceRoot)
  const target = resolve(root, filePath)
  const rel = relative(root, target)
  if (!rel || rel.startsWith('..') || rel.includes('/../')) {
    return null
  }
  return target
}

function fileContainsSymbol(lines: readonly string[], symbol: string): boolean {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const symRe = new RegExp(`\\b${escaped}\\b`, 'u')
  return lines.some(line => symRe.test(line))
}

function findSymbolLineWindow(lines: readonly string[], symbol: string, expectedLen: number): { startLine: number, endLine: number } | null {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const declRe = new RegExp(`\\b(?:function|class|interface|type|const|let|var|def|func|struct)\\s+${escaped}\\b|\\b${escaped}\\s*[(<:=]`, 'u')
  for (let i = 0; i < lines.length; i += 1) {
    if (declRe.test(lines[i]!)) {
      const startLine = i + 1
      const endLine = Math.min(lines.length, startLine + Math.max(0, expectedLen - 1))
      return { startLine, endLine }
    }
  }
  return null
}

function anchorGitEnv(): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('GIT_')) continue
    clean[k] = v
  }
  return {
    ...clean,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    NO_PROXY: '*',
  }
}

function parseRenameMapFromLog(renameOut: string): Map<string, string> {
  const renameLines = renameOut.split(/\r?\n/u).map(l => l.trim()).filter(Boolean)
  const forwardMap = new Map<string, string>()
  for (const line of renameLines.reverse()) {
    const parts = line.split(/\t+/u)
    if (parts.length >= 3 && parts[0]!.startsWith('R')) {
      const fromPath = parts[1]!.trim()
      const toPath = parts[2]!.trim()
      forwardMap.set(fromPath, toPath)
    }
  }
  return forwardMap
}

function resolveFromRenameMap(forwardMap: ReadonlyMap<string, string>, workspaceRoot: string, oldRelPath: string): string | null {
  let cur = oldRelPath
  const visited = new Set<string>([cur])
  while (forwardMap.has(cur)) {
    const next = forwardMap.get(cur)!
    if (visited.has(next)) break
    visited.add(next)
    cur = next
  }
  if (cur !== oldRelPath) {
    const resolved = safeWorkspaceFile(workspaceRoot, cur)
    if (resolved && existsSync(resolved)) {
      return cur
    }
  }
  return null
}

/**
 * Attempts to resolve a moved/renamed file path via `git log -M --diff-filter=R` & `--follow` with strict Git env isolation.
 */
function findRenamedPathViaGit(workspaceRoot: string, oldRelPath: string): string | null {
  if (!existsSync(resolve(workspaceRoot, '.git'))) return null
  const gitEnv = anchorGitEnv()
  try {
    // Walk rename history from newest commit to oldest to follow oldRelPath -> current path
    const renameOut = execFileSync(
      'git',
      ['-C', workspaceRoot, 'log', '-M', '--diff-filter=R', '--name-status', '--pretty=format:', '-n', '100'],
      { encoding: 'utf8', env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const forwardMap = parseRenameMapFromLog(renameOut)
    const mapped = resolveFromRenameMap(forwardMap, workspaceRoot, oldRelPath)
    if (mapped) return mapped

    const out = execFileSync(
      'git',
      ['-C', workspaceRoot, 'log', '--follow', '--name-only', '--pretty=format:', '-n', '5', '--', oldRelPath],
      { encoding: 'utf8', env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const candidates = out
      .split(/\r?\n/u)
      .map(s => s.trim())
      .filter(Boolean)
    for (const candidate of candidates) {
      const resolved = safeWorkspaceFile(workspaceRoot, candidate)
      if (resolved && existsSync(resolved)) {
        return candidate
      }
    }
  } catch {
    // Fallback cleanly if repo has no commit history for that file
  }
  return null
}

async function findRenamedPathViaGitAsync(workspaceRoot: string, oldRelPath: string): Promise<string | null> {
  if (!existsSync(resolve(workspaceRoot, '.git'))) return null
  const gitEnv = anchorGitEnv()
  try {
    const { stdout: renameOut } = await execFileAsync(
      'git',
      ['-C', workspaceRoot, 'log', '-M', '--diff-filter=R', '--name-status', '--pretty=format:', '-n', '100'],
      { encoding: 'utf8', env: gitEnv, timeout: 5_000 },
    )
    const mapped = resolveFromRenameMap(parseRenameMapFromLog(renameOut), workspaceRoot, oldRelPath)
    if (mapped) return mapped

    const { stdout: followOut } = await execFileAsync(
      'git',
      ['-C', workspaceRoot, 'log', '--follow', '--name-only', '--pretty=format:', '-n', '5', '--', oldRelPath],
      { encoding: 'utf8', env: gitEnv, timeout: 5_000 },
    )
    for (const candidate of followOut.split(/\r?\n/u).map(s => s.trim()).filter(Boolean)) {
      const resolved = safeWorkspaceFile(workspaceRoot, candidate)
      if (resolved && existsSync(resolved)) return candidate
    }
  } catch {
    // Fallback cleanly
  }
  return null
}

function extractDbFromStore(store: Store): DatabaseSync | null {
  const maybe = (store as unknown as { db?: DatabaseSync }).db
  return maybe ?? null
}

export class AnchorIndex {
  private readonly store: Store
  private readonly db: DatabaseSync | null
  private readonly nowMs: () => number

  constructor(options: {
    store: Store
    db?: DatabaseSync
    nowMs?: () => number
  }) {
    this.store = options.store
    this.db = options.db ?? extractDbFromStore(options.store)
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
    opts: { brain?: BrainKind, repo?: string, filePath?: string, discourseRef?: string, verifyStatus?: KbAnchorStatus } = {},
  ): KbAnchorV2Record[] {
    if (!this.db) return []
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

  /**
   * Links a code anchor (`repo@sha:path#symbol`) and a discourse anchor (`feishu:msg/...`, meeting, MR, oncall).
   * Persists to both `kb_anchors_v2` (primary v3 table) and `kb_anchors` (legacy compat).
   */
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

    const legacy = this.store.superAgent.upsertKbAnchor({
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
    return this.store.superAgent.listKbAnchors(owner, { codeAnchor: codeAnchor.trim() })
  }

  findByDiscourseRef(owner: string, discourseRef: string): KbAnchorRecord[] {
    return this.store.superAgent.listKbAnchors(owner, { discourseRef: discourseRef.trim() })
  }

  listByPage(owner: string, brain: BrainKind, pageSlug: string): KbAnchorRecord[] {
    return this.store.superAgent.listKbAnchors(owner, { brain, pageSlug })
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

  /**
   * Fast query-path check (<1ms) reading cached SQLite `kb_anchors_v2` without spawning `git log -M`.
   * Checks `existsSync` + line hash when `workspaceRoot` is supplied; defers git rename healing to background L1/watcher.
   */
  verifyFastCached(
    owner: string,
    anchorId: string,
    opts: { workspaceRoot?: string, nowMs?: number } = {},
  ): VerifyAnchorResult | null {
    if (!opts.workspaceRoot) {
      const v2 = this.getV2Anchor(owner, anchorId)
      const legacy = this.store.superAgent.getKbAnchor(owner, anchorId)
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

  /**
   * Background / L1 / watcher asynchronous rename healing via `git log -M --diff-filter=R`.
   */
  async healStaleAnchorsAsync(
    owner: string,
    opts: { workspaceRoot: string, brain?: BrainKind, nowMs?: number },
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

  /**
   * JIT `body_hash` verification and self-healing against live workspace files (`kb_anchors_v2` + `kb_anchors`):
   * - `verified`: hash matches at target line range
   * - `healed`: lines shifted or file renamed (`git log --follow`), matching hash or symbol_id located; anchor auto-heals
   * - `drifted`: symbol still present in file, but target lines changed
   * - `stale`: file or symbol missing
   */
  verifyAndHeal(
    owner: string,
    anchorId: string,
    opts: { workspaceRoot: string, nowMs?: number, allowGitRenameHeal?: boolean },
  ): VerifyAnchorResult {
    const anchor = this.store.superAgent.getKbAnchor(owner, anchorId)
    if (!anchor) {
      throw new Error(`KB anchor not found: ${anchorId}`)
    }
    const at = opts.nowMs ?? this.nowMs()
    const atIso = new Date(at).toISOString()

    if (!anchor.codeAnchor) {
      const updated = this.store.superAgent.updateKbAnchorStatus(owner, anchorId, {
        status: 'stale',
        lastCheckedAt: at,
      })!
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
      const updated = this.store.superAgent.updateKbAnchorStatus(owner, anchorId, {
        status: 'stale',
        lastCheckedAt: at,
      })!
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
        const updated = this.store.superAgent.updateKbAnchorStatus(owner, anchorId, {
          status: 'verified',
          lastCheckedAt: at,
        })!
        const v2 = this.syncV2Status(owner, anchorId, { verifyStatus: 'verified', lastVerifiedAt: atIso })
        return {
          anchor: updated,
          v2Anchor: v2,
          status: 'verified',
          reason: 'line_hash_matched',
          previousRange: { startLine, endLine },
        }
      }

      // JIT shift search across live file lines (works even after git log --follow rename!)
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
          const updated = this.store.superAgent.updateKbAnchorStatus(owner, anchorId, {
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

    // If renamed via git log --follow and symbol is still present at a shifted declaration, heal path or mark drifted
    if (renamedFromMissing && fileContainsSymbol(lines, parsed.symbol)) {
      const symWin = findSymbolLineWindow(lines, parsed.symbol, Math.max(1, (endLine ?? 1) - (startLine ?? 1) + 1))
      const newStart = symWin?.startLine ?? startLine ?? 1
      const newEnd = symWin?.endLine ?? endLine ?? newStart
      const nextHash = computeLineHash(lines.slice(newStart - 1, newEnd))
      const nextCodeAnchor = formatCodeAnchor({ ...parsed, filePath: activeFilePath, startLine: newStart, endLine: newEnd }, true)
      const updated = this.store.superAgent.updateKbAnchorStatus(owner, anchorId, {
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

    // Hash did not match anywhere; distinguish drifted (symbol still present) vs stale (gone).
    if (fileContainsSymbol(lines, parsed.symbol)) {
      const updated = this.store.superAgent.updateKbAnchorStatus(owner, anchorId, {
        status: 'drifted',
        lastCheckedAt: at,
      })!
      const v2 = this.syncV2Status(owner, anchorId, { verifyStatus: 'drifted', lastVerifiedAt: atIso })
      return {
        anchor: updated,
        v2Anchor: v2,
        status: 'drifted',
        reason: 'symbol_present_lines_changed',
        ...(startLine !== undefined && endLine !== undefined ? { previousRange: { startLine, endLine } } : {}),
      }
    }

    const updated = this.store.superAgent.updateKbAnchorStatus(owner, anchorId, {
      status: 'stale',
      lastCheckedAt: at,
    })!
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
