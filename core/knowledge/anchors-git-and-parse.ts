import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { KbAnchorRecord, KbAnchorStatus } from '../storage/knowledge-journal.ts'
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
  previousRange?: { startLine: number; endLine: number }
  healedRange?: { startLine: number; endLine: number }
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

export function safeWorkspaceFile(workspaceRoot: string, filePath: string): string | null {
  const root = resolve(workspaceRoot)
  const target = resolve(root, filePath)
  const rel = relative(root, target)
  if (!rel || rel.startsWith('..') || rel.includes('/../')) {
    return null
  }
  return target
}

export function fileContainsSymbol(lines: readonly string[], symbol: string): boolean {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const symRe = new RegExp(`\\b${escaped}\\b`, 'u')
  return lines.some(line => symRe.test(line))
}

export function findSymbolLineWindow(
  lines: readonly string[],
  symbol: string,
  expectedLen: number,
): { startLine: number; endLine: number } | null {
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

function contextTokens(text: string): Set<string> {
  return new Set(
    text.toLowerCase().split(/[^a-z0-9_\u4e00-\u9fff]+/u).filter(t => t.length >= 2),
  )
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const tok of a) if (b.has(tok)) inter += 1
  return inter / (a.size + b.size - inter)
}

export function findContextSimilarWindow(
  lines: readonly string[],
  quote: string,
  symbol: string,
  windowLen: number,
  origStart?: number,
): { startLine: number; endLine: number; score: number } | null {
  const quoteTokens = contextTokens(quote)
  if (quoteTokens.size < 2) return null
  const len = Math.max(1, Math.min(lines.length, windowLen))
  let best: { startLine: number; endLine: number; score: number } | null = null
  for (let idx = 0; idx + len <= lines.length; idx += 1) {
    const slice = lines.slice(idx, idx + len)
    const sliceText = slice.join('\n')
    const sim = jaccardSimilarity(quoteTokens, contextTokens(sliceText))
    const hasSym = !symbol || fileContainsSymbol(slice, symbol)
    if (sim >= 0.72 && hasSym && (origStart === undefined || idx + 1 !== origStart)) {
      if (!best || sim > best.score) best = { startLine: idx + 1, endLine: idx + len, score: sim }
    }
  }
  return best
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
      forwardMap.set(parts[1]!.trim(), parts[2]!.trim())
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
    if (resolved && existsSync(resolved)) return cur
  }
  return null
}

export function findRenamedPathViaGit(workspaceRoot: string, oldRelPath: string): string | null {
  if (!existsSync(resolve(workspaceRoot, '.git'))) return null
  const gitEnv = anchorGitEnv()
  try {
    const renameOut = execFileSync(
      'git',
      ['-C', workspaceRoot, 'log', '-M', '--diff-filter=R', '--name-status', '--pretty=format:', '-n', '100'],
      { encoding: 'utf8', env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const mapped = resolveFromRenameMap(parseRenameMapFromLog(renameOut), workspaceRoot, oldRelPath)
    if (mapped) return mapped

    const out = execFileSync(
      'git',
      ['-C', workspaceRoot, 'log', '--follow', '--name-only', '--pretty=format:', '-n', '5', '--', oldRelPath],
      { encoding: 'utf8', env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    for (const candidate of out.split(/\r?\n/u).map(s => s.trim()).filter(Boolean)) {
      const resolved = safeWorkspaceFile(workspaceRoot, candidate)
      if (resolved && existsSync(resolved)) return candidate
    }
  } catch {
    // Fallback cleanly if repo has no commit history for that file
  }
  return null
}

export async function findRenamedPathViaGitAsync(workspaceRoot: string, oldRelPath: string): Promise<string | null> {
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
