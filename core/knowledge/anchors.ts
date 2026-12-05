import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import type { Store } from '../storage/store.ts'
import type { KbAnchorRecord, KbAnchorStatus } from '../storage/super-agent.ts'
import type { BrainKind } from './trust.ts'

export interface ParsedCodeAnchor {
  repo: string
  sha: string
  filePath: string
  symbol: string
  startLine?: number
  endLine?: number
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
  at?: number
}

export interface VerifyAnchorResult {
  anchor: KbAnchorRecord
  status: KbAnchorStatus
  reason: string
  previousRange?: { startLine: number, endLine: number }
  healedRange?: { startLine: number, endLine: number }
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

export class AnchorIndex {
  private readonly store: Store
  private readonly nowMs: () => number

  constructor(options: {
    store: Store
    nowMs?: () => number
  }) {
    this.store = options.store
    this.nowMs = options.nowMs ?? (() => Date.now())
  }

  /**
   * Links a code anchor (`repo@sha:path#symbol`) and a discourse anchor (`feishu:msg/...`, meeting, MR, oncall).
   * If `workspaceRoot` and line bounds are provided (or encoded in `codeAnchor`), computes and persists the line hash.
   */
  linkAnchor(input: LinkAnchorInput): KbAnchorRecord {
    const parsed = parseCodeAnchor(input.codeAnchor)
    const startLine = input.startLine ?? parsed.startLine
    const endLine = input.endLine ?? parsed.endLine
    const at = input.at ?? this.nowMs()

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
      lineHash = encodeLineRangeHash(startLine, endLine, computeLineHash(slice))
    } else if (lineHash && startLine !== undefined && endLine !== undefined && !/^L\d+-\d+:/iu.test(lineHash)) {
      lineHash = encodeLineRangeHash(startLine, endLine, lineHash)
    }

    return this.store.superAgent.upsertKbAnchor({
      owner: input.owner,
      brain: input.brain ?? 'work',
      pageSlug: input.pageSlug,
      codeAnchor: input.codeAnchor.trim(),
      lineHash,
      discourseRef: input.discourseRef.trim(),
      status: 'verified',
      lastCheckedAt: at,
    })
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

  /**
   * Surpass 1: JIT line-hash verification and self-healing against live workspace files.
   * - `verified`: hash matches at target line range
   * - `healed`: lines shifted, matching hash located elsewhere in file; anchor auto-heals range
   * - `drifted`: symbol still present in file, but target lines changed
   * - `stale`: file or symbol missing
   */
  verifyAndHeal(
    owner: string,
    anchorId: string,
    opts: { workspaceRoot: string, nowMs?: number },
  ): VerifyAnchorResult {
    const anchor = this.store.superAgent.getKbAnchor(owner, anchorId)
    if (!anchor) {
      throw new Error(`KB anchor not found: ${anchorId}`)
    }
    const at = opts.nowMs ?? this.nowMs()
    if (!anchor.codeAnchor) {
      const updated = this.store.superAgent.updateKbAnchorStatus(owner, anchorId, {
        status: 'stale',
        lastCheckedAt: at,
      })!
      return { anchor: updated, status: 'stale', reason: 'missing_code_anchor' }
    }

    const parsed = parseCodeAnchor(anchor.codeAnchor)
    const fullPath = safeWorkspaceFile(opts.workspaceRoot, parsed.filePath)
    if (!fullPath || !existsSync(fullPath)) {
      const updated = this.store.superAgent.updateKbAnchorStatus(owner, anchorId, {
        status: 'stale',
        lastCheckedAt: at,
      })!
      return { anchor: updated, status: 'stale', reason: 'file_missing' }
    }

    const lines = readFileSync(fullPath, 'utf8').split(/\r?\n/u)
    const decoded = decodeLineRangeHash(anchor.lineHash)
    const startLine = parsed.startLine ?? decoded.startLine
    const endLine = parsed.endLine ?? decoded.endLine
    const expectedHash = decoded.hashHex

    if (expectedHash && startLine !== undefined && endLine !== undefined) {
      const windowLen = endLine - startLine + 1
      const currentSlice = lines.slice(startLine - 1, endLine)
      if (currentSlice.length === windowLen && computeLineHash(currentSlice) === expectedHash) {
        const updated = this.store.superAgent.updateKbAnchorStatus(owner, anchorId, {
          status: 'verified',
          lastCheckedAt: at,
        })!
        return {
          anchor: updated,
          status: 'verified',
          reason: 'line_hash_matched',
          previousRange: { startLine, endLine },
        }
      }

      // JIT shift search across live file lines
      for (let idx = 0; idx + windowLen <= lines.length; idx += 1) {
        const candidateSlice = lines.slice(idx, idx + windowLen)
        if (computeLineHash(candidateSlice) === expectedHash) {
          const newStart = idx + 1
          const newEnd = idx + windowLen
          const nextLineHash = encodeLineRangeHash(newStart, newEnd, expectedHash)
          const hadLineSuffix = /:L\d+-L?\d+$/u.test(anchor.codeAnchor)
          const nextCodeAnchor = hadLineSuffix
            ? formatCodeAnchor({ ...parsed, startLine: newStart, endLine: newEnd }, true)
            : anchor.codeAnchor
          const updated = this.store.superAgent.updateKbAnchorStatus(owner, anchorId, {
            status: 'healed',
            codeAnchor: nextCodeAnchor,
            lineHash: nextLineHash,
            lastCheckedAt: at,
          })!
          return {
            anchor: updated,
            status: 'healed',
            reason: `shifted_L${startLine}-${endLine}_to_L${newStart}-${newEnd}`,
            previousRange: { startLine, endLine },
            healedRange: { startLine: newStart, endLine: newEnd },
          }
        }
      }
    }

    // Hash did not match anywhere; distinguish drifted (symbol still present) vs stale (gone).
    if (fileContainsSymbol(lines, parsed.symbol)) {
      const updated = this.store.superAgent.updateKbAnchorStatus(owner, anchorId, {
        status: 'drifted',
        lastCheckedAt: at,
      })!
      return {
        anchor: updated,
        status: 'drifted',
        reason: 'symbol_present_lines_changed',
        ...(startLine !== undefined && endLine !== undefined ? { previousRange: { startLine, endLine } } : {}),
      }
    }

    const updated = this.store.superAgent.updateKbAnchorStatus(owner, anchorId, {
      status: 'stale',
      lastCheckedAt: at,
    })!
    return {
      anchor: updated,
      status: 'stale',
      reason: 'symbol_missing',
      ...(startLine !== undefined && endLine !== undefined ? { previousRange: { startLine, endLine } } : {}),
    }
  }
}
