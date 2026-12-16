import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { McpShapeTool } from '../../core/chief/tools.ts'
import type { PolicyGatePort } from '../../core/ports.ts'
import {
  buildSeatbeltProfile,
  defaultBinaryResolver,
  sanitizeChildEnv,
} from '../../core/runtime/sandbox.ts'
import { ToolPolicyBlockedError } from '../../core/tools/registry.ts'
import { runIsolatedGit } from './worktree-manager.ts'

const MAX_READ_BYTES = 1024 * 1024
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.supamec-worktrees', 'dist', 'build', '.next'])

function containsPrivateBrainSegment(value: string): boolean {
  return /(?:^|[/\\])private-brain(?:[/\\]|$)/iu.test(value)
}

function isPathInsideOrEqual(candidateReal: string, rootReal: string): boolean {
  const rel = relative(rootReal, candidateReal)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export function assertAllowedWorkspaceRoot(
  workspaceRoot: string,
  allowedWorkspaceRoots: readonly string[],
): string {
  if (!workspaceRoot || workspaceRoot.includes('\0')) {
    throw new Error(`Invalid workspaceRoot: '${workspaceRoot}'`)
  }
  const normalizedRaw = workspaceRoot.replace(/\\/g, '/')
  if (normalizedRaw.split('/').some(seg => seg === '..')) {
    throw new Error(`Ancestor traversal rejected in workspaceRoot: '${workspaceRoot}'`)
  }
  if (containsPrivateBrainSegment(normalizedRaw)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
  }
  if (!allowedWorkspaceRoots || allowedWorkspaceRoots.length === 0) {
    throw new Error('allowedWorkspaceRoots must contain at least one directory')
  }
  const resolvedCandidate = resolve(workspaceRoot)
  if (!existsSync(resolvedCandidate)) {
    throw new Error(`workspaceRoot does not exist: '${workspaceRoot}'`)
  }
  const candidateReal = realpathSync(resolvedCandidate)
  if (containsPrivateBrainSegment(candidateReal)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${candidateReal}'`)
  }
  for (const allowed of allowedWorkspaceRoots) {
    if (!allowed || allowed.includes('\0')) continue
    const resolvedAllowed = resolve(allowed)
    if (!existsSync(resolvedAllowed)) continue
    const allowedReal = realpathSync(resolvedAllowed)
    if (containsPrivateBrainSegment(allowedReal)) continue
    if (isPathInsideOrEqual(candidateReal, allowedReal)) {
      return candidateReal
    }
  }
  throw new Error(`workspaceRoot '${workspaceRoot}' is outside allowedWorkspaceRoots`)
}

export function resolveSafeRepoPath(workspaceRoot: string, candidatePath: string): string {
  if (!candidatePath || candidatePath.includes('\0')) {
    throw new Error(`Invalid repository path: '${candidatePath}'`)
  }
  const rootReal = realpathSync(resolve(workspaceRoot))
  if (containsPrivateBrainSegment(rootReal)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
  }
  if (isAbsolute(candidatePath)) {
    if (containsPrivateBrainSegment(candidatePath)) {
      throw new Error(`Access to private-brain is strictly forbidden: '${candidatePath}'`)
    }
    const absReal = realpathSync(candidatePath)
    if (containsPrivateBrainSegment(absReal)) {
      throw new Error(`Access to private-brain is strictly forbidden: '${candidatePath}'`)
    }
    if (isPathInsideOrEqual(absReal, rootReal)) {
      return absReal
    }
    throw new Error(`Path escapes workspaceRoot: '${candidatePath}'`)
  }
  const normalized = candidatePath.replace(/\\/g, '/')
  if (normalized.split('/').some(seg => seg === '..')) {
    throw new Error(`Path traversal rejected: '${candidatePath}'`)
  }
  if (containsPrivateBrainSegment(normalized)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${candidatePath}'`)
  }
  const joined = resolve(rootReal, normalized)
  if (!existsSync(joined)) {
    throw new Error(`Path does not exist in workspace: '${candidatePath}'`)
  }
  const targetReal = realpathSync(joined)
  if (containsPrivateBrainSegment(targetReal)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${candidatePath}'`)
  }
  if (!isPathInsideOrEqual(targetReal, rootReal)) {
    throw new Error(`Symlink escapes workspaceRoot: '${candidatePath}'`)
  }
  return targetReal
}

function resolveSafeWritableRepoPath(
  workspaceRoot: string,
  candidatePath: string,
  opts: { allowCreate?: boolean } = {},
): string {
  if (!candidatePath || candidatePath.includes('\0') || isAbsolute(candidatePath)) {
    throw new Error(`Invalid writable repository path: '${candidatePath}'`)
  }
  const normalized = candidatePath.replace(/\\/g, '/')
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0 || segments.some(seg => seg === '..' || seg === '.git')) {
    throw new Error(`Path traversal or protected .git target rejected: '${candidatePath}'`)
  }
  if (containsPrivateBrainSegment(normalized)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${candidatePath}'`)
  }
  const rootReal = realpathSync(resolve(workspaceRoot))
  if (containsPrivateBrainSegment(rootReal)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
  }
  const target = resolve(rootReal, normalized)
  if (existsSync(target)) {
    const targetReal = realpathSync(target)
    if (containsPrivateBrainSegment(targetReal) || !isPathInsideOrEqual(targetReal, rootReal)) {
      throw new Error(`Symlink escapes workspaceRoot: '${candidatePath}'`)
    }
    return targetReal
  }
  if (!opts.allowCreate) {
    throw new Error(`Path does not exist in workspace: '${candidatePath}'`)
  }
  // Walk existing ancestor to guard against symlinked parent directories escaping rootReal.
  let probe = dirname(target)
  while (!existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  const ancestorReal = realpathSync(probe)
  if (!isPathInsideOrEqual(ancestorReal, rootReal)) {
    throw new Error(`Parent symlink escapes workspaceRoot: '${candidatePath}'`)
  }
  return target
}

function validateGitRef(ref: string, label = 'ref'): string {
  const trimmed = ref.trim()
  if (!trimmed || trimmed.startsWith('-') || /[\s\0\r\n]/u.test(trimmed)) {
    throw new Error(`Invalid git ${label}: '${ref}'`)
  }
  return trimmed
}

export interface RepoSearchMatch {
  path: string
  line: number
  text: string
}

export interface RepoSearchResult {
  engine: 'rg' | 'js'
  query: string
  count: number
  matches: RepoSearchMatch[]
}

function collectFilesRecursive(rootReal: string, startDir: string): string[] {
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(entry.name)) continue
      const full = join(dir, entry.name)
      let real: string
      try {
        real = realpathSync(full)
      } catch {
        continue
      }
      const rel = relative(rootReal, real)
      if (rel.startsWith('..') || isAbsolute(rel)) continue
      if (entry.isDirectory()) {
        walk(real)
      } else if (entry.isFile()) {
        files.push(real)
      }
    }
  }
  walk(startDir)
  return files.sort()
}

export function repoSearch(
  workspaceRoot: string,
  opts: { query: string; path?: string; maxMatches?: number; caseSensitive?: boolean; regex?: boolean },
): RepoSearchResult {
  const rootReal = realpathSync(resolve(workspaceRoot))
  if (containsPrivateBrainSegment(rootReal)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
  }
  const searchBase = opts.path ? resolveSafeRepoPath(rootReal, opts.path) : rootReal
  const maxMatches = Math.max(1, Math.min(200, Math.floor(opts.maxMatches ?? 50)))

  const rgPath = defaultBinaryResolver('rg')
  if (rgPath) {
    try {
      const args = [
        '--line-number',
        '--no-heading',
        '--color',
        'never',
        '--max-count',
        String(maxMatches),
        ...(opts.caseSensitive ? [] : ['-i']),
        ...(opts.regex ? [] : ['-F']),
        '--',
        opts.query,
        searchBase,
      ]
      const stdout = execFileSync(rgPath, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 4 * 1024 * 1024,
      })
      const matches: RepoSearchMatch[] = []
      for (const line of stdout.split(/\r?\n/u)) {
        if (!line) continue
        const m = /^(.+?):(\d+):(.*)$/u.exec(line)
        if (!m) continue
        matches.push({
          path: relative(rootReal, m[1]!).replace(/\\/g, '/'),
          line: Number(m[2]),
          text: m[3]!,
        })
        if (matches.length >= maxMatches) break
      }
      return { engine: 'rg', query: opts.query, count: matches.length, matches }
    } catch (err) {
      if (err && typeof err === 'object' && 'status' in err && (err as { status?: number }).status === 1) {
        return { engine: 'rg', query: opts.query, count: 0, matches: [] }
      }
      // Fall back to safe JS search if rg fails in constrained environment
    }
  }

  const st = statSync(searchBase)
  const files = st.isFile() ? [searchBase] : collectFilesRecursive(rootReal, searchBase)
  const matches: RepoSearchMatch[] = []
  const re = opts.regex
    ? new RegExp(opts.query, opts.caseSensitive ? 'u' : 'iu')
    : null
  const needle = opts.caseSensitive ? opts.query : opts.query.toLowerCase()

  for (const file of files) {
    if (matches.length >= maxMatches) break
    let fileStat
    try {
      fileStat = statSync(file)
    } catch {
      continue
    }
    if (fileStat.size > MAX_READ_BYTES) continue
    let raw: string
    try {
      raw = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    if (raw.includes('\0')) continue
    const relPath = relative(rootReal, file).replace(/\\/g, '/')
    const lines = raw.split(/\r?\n/u)
    for (let i = 0; i < lines.length; i += 1) {
      const text = lines[i]!
      const hit = re
        ? re.test(text)
        : (opts.caseSensitive ? text.includes(needle) : text.toLowerCase().includes(needle))
      if (hit) {
        matches.push({ path: relPath, line: i + 1, text })
        if (matches.length >= maxMatches) break
      }
    }
  }

  return { engine: 'js', query: opts.query, count: matches.length, matches }
}

export interface FileReadResult {
  path: string
  startLine: number
  endLine: number
  totalLines: number
  content: string
  lines: Array<{ line: number; text: string }>
}

export function fileRead(
  workspaceRoot: string,
  opts: { path: string; startLine?: number; endLine?: number; maxLines?: number },
): FileReadResult {
  const rootReal = realpathSync(resolve(workspaceRoot))
  const fullPath = resolveSafeRepoPath(rootReal, opts.path)
  const st = statSync(fullPath)
  if (!st.isFile()) {
    throw new Error(`Target is not a file: ${opts.path}`)
  }
  if (st.size > MAX_READ_BYTES) {
    throw new Error(`File exceeds max read limit (${MAX_READ_BYTES} bytes): ${opts.path}`)
  }
  const raw = readFileSync(fullPath, 'utf8')
  if (raw.includes('\0')) {
    throw new Error(`Binary file cannot be read as UTF-8 text: ${opts.path}`)
  }
  const allLines = raw.split(/\r?\n/u)
  const totalLines = allLines.length
  const startLine = Math.max(1, Math.min(totalLines || 1, Math.floor(opts.startLine ?? 1)))
  const maxLines = Math.max(1, Math.min(400, Math.floor(opts.maxLines ?? 200)))
  const requestedEnd = opts.endLine ? Math.floor(opts.endLine) : startLine + maxLines - 1
  const endLine = Math.max(startLine, Math.min(totalLines || 1, requestedEnd, startLine + maxLines - 1))

  const sliced = allLines.slice(startLine - 1, endLine).map((text, idx) => ({
    line: startLine + idx,
    text,
  }))
  return {
    path: relative(rootReal, fullPath).replace(/\\/g, '/'),
    startLine,
    endLine,
    totalLines,
    content: sliced.map(l => `${l.line}: ${l.text}`).join('\n'),
    lines: sliced,
  }
}

export function gitStatus(workspaceRoot: string): {
  branch: string
  clean: boolean
  entries: Array<{ code: string; path: string }>
} {
  const root = resolve(workspaceRoot)
  if (containsPrivateBrainSegment(root) || (existsSync(root) && containsPrivateBrainSegment(realpathSync(root)))) {
    throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
  }
  const raw = runIsolatedGit(root, ['status', '--porcelain=v1', '-b'])
  const lines = raw.split(/\r?\n/u).filter(Boolean)
  let branch = ''
  const entries: Array<{ code: string; path: string }> = []
  for (const line of lines) {
    if (line.startsWith('## ')) {
      branch = line.slice(3).split('...')[0]?.trim() ?? ''
      continue
    }
    const code = line.slice(0, 2)
    const filePath = line.slice(3).trim()
    if (filePath) entries.push({ code, path: filePath })
  }
  return { branch, clean: entries.length === 0, entries }
}

export function gitDiff(
  workspaceRoot: string,
  opts: { staged?: boolean; baseRef?: string; path?: string } = {},
): { diff: string } {
  const root = resolve(workspaceRoot)
  if (containsPrivateBrainSegment(root) || (existsSync(root) && containsPrivateBrainSegment(realpathSync(root)))) {
    throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
  }
  const args = ['diff', '--no-ext-diff']
  if (opts.staged) args.push('--cached')
  if (opts.baseRef) args.push(validateGitRef(opts.baseRef, 'baseRef'))
  args.push('--')
  if (opts.path) {
    const safe = resolveSafeRepoPath(root, opts.path)
    args.push(relative(realpathSync(root), safe))
  }
  return { diff: runIsolatedGit(root, args) }
}

export interface GitLogEntry {
  sha: string
  author: string
  date: string
  subject: string
}

export function gitLog(
  workspaceRoot: string,
  opts: { limit?: number; ref?: string; path?: string } = {},
): { commits: GitLogEntry[] } {
  const root = resolve(workspaceRoot)
  if (containsPrivateBrainSegment(root) || (existsSync(root) && containsPrivateBrainSegment(realpathSync(root)))) {
    throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
  }
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 20)))
  const args = ['log', '-n', String(limit), '--format=%H%x09%an%x09%aI%x09%s']
  if (opts.ref) args.push(validateGitRef(opts.ref, 'ref'))
  args.push('--')
  if (opts.path) {
    const safe = resolveSafeRepoPath(root, opts.path)
    args.push(relative(realpathSync(root), safe))
  }
  const raw = runIsolatedGit(root, args).trim()
  const commits: GitLogEntry[] = []
  for (const line of raw.split(/\r?\n/u)) {
    if (!line.trim()) continue
    const [sha, author, date, ...subjectParts] = line.split('\t')
    if (sha) {
      commits.push({
        sha,
        author: author ?? '',
        date: date ?? '',
        subject: subjectParts.join('\t'),
      })
    }
  }
  return { commits }
}

export interface RepoMapEntry {
  path: string
  symbols: string[]
  imports: string[]
}

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '.py', '.go', '.rs'])

export function repoMap(
  workspaceRoot: string,
  opts: { maxFiles?: number } = {},
): { files: RepoMapEntry[] } {
  const rootReal = realpathSync(resolve(workspaceRoot))
  if (containsPrivateBrainSegment(rootReal)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
  }
  const maxFiles = Math.max(1, Math.min(500, Math.floor(opts.maxFiles ?? 200)))
  const allFiles = collectFilesRecursive(rootReal, rootReal)
  const out: RepoMapEntry[] = []

  for (const full of allFiles) {
    if (out.length >= maxFiles) break
    const ext = full.slice(full.lastIndexOf('.')).toLowerCase()
    if (!CODE_EXTENSIONS.has(ext)) continue
    let raw: string
    try {
      const st = statSync(full)
      if (st.size > MAX_READ_BYTES) continue
      raw = readFileSync(full, 'utf8')
    } catch {
      continue
    }

    const symbols = new Set<string>()
    const imports = new Set<string>()
    for (const line of raw.split(/\r?\n/u)) {
      const imp = /^\s*import\s+.*?from\s+['"]([^'"]+)['"]/u.exec(line)
      if (imp?.[1]) imports.add(imp[1])

      const tsSym = /^\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const)\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(line)
      if (tsSym?.[1]) symbols.add(tsSym[1])

      const pySym = /^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(line)
      if (pySym?.[1]) symbols.add(pySym[1])

      const goRustSym = /^\s*(?:pub\s+)?(?:fn|func|struct|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(line)
      if (goRustSym?.[1]) symbols.add(goRustSym[1])
    }

    out.push({
      path: relative(rootReal, full).replace(/\\/g, '/'),
      symbols: [...symbols].slice(0, 40),
      imports: [...imports].slice(0, 30),
    })
  }

  return { files: out }
}

export interface FileEditResult {
  ok: true
  path: string
  replacements: number
  bytesWritten: number
}

export function fileEdit(
  workspaceRoot: string,
  opts: { path: string; oldText: string; newText: string; replaceAll?: boolean },
): FileEditResult {
  const rootReal = realpathSync(resolve(workspaceRoot))
  const target = resolveSafeWritableRepoPath(rootReal, opts.path, { allowCreate: false })
  const st = statSync(target)
  if (!st.isFile()) {
    throw new Error(`Target is not a file: ${opts.path}`)
  }
  if (st.size > MAX_READ_BYTES) {
    throw new Error(`File exceeds max edit limit (${MAX_READ_BYTES} bytes): ${opts.path}`)
  }
  const raw = readFileSync(target, 'utf8')
  if (raw.includes('\0')) {
    throw new Error(`Binary file cannot be edited as UTF-8 text: ${opts.path}`)
  }
  if (!opts.oldText) {
    throw new Error('file_edit requires non-empty oldText')
  }
  const parts = raw.split(opts.oldText)
  const occurrences = parts.length - 1
  if (occurrences === 0) {
    throw new Error(`oldText not found in ${opts.path}`)
  }
  if (occurrences > 1 && !opts.replaceAll) {
    throw new Error(`oldText matched ${occurrences} times in ${opts.path}; pass replaceAll=true or provide more context`)
  }
  const next = opts.replaceAll ? parts.join(opts.newText) : raw.replace(opts.oldText, opts.newText)
  const replacements = opts.replaceAll ? occurrences : 1
  writeFileSync(target, next, 'utf8')
  return {
    ok: true,
    path: relative(rootReal, target).replace(/\\/g, '/'),
    replacements,
    bytesWritten: Buffer.byteLength(next, 'utf8'),
  }
}

interface ParsedPatchHunk {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  lines: string[]
}

interface ParsedFilePatch {
  oldPath: string | null
  newPath: string | null
  hunks: ParsedPatchHunk[]
}

function stripDiffPrefix(raw: string): string {
  const trimmed = raw.trim().split('\t')[0]?.trim() ?? ''
  if (trimmed === '/dev/null') return '/dev/null'
  if (trimmed.startsWith('a/') || trimmed.startsWith('b/')) return trimmed.slice(2)
  return trimmed
}

function parseUnifiedDiff(patchText: string): ParsedFilePatch[] {
  const lines = patchText.replace(/\r\n/g, '\n').split('\n')
  const files: ParsedFilePatch[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.startsWith('--- ')) {
      i += 1
      continue
    }
    const oldRaw = stripDiffPrefix(line.slice(4))
    const nextLine = lines[i + 1] ?? ''
    if (!nextLine.startsWith('+++ ')) {
      throw new Error(`Malformed unified diff: missing +++ header after --- ${oldRaw}`)
    }
    const newRaw = stripDiffPrefix(nextLine.slice(4))
    const oldPath = oldRaw === '/dev/null' ? null : oldRaw
    const newPath = newRaw === '/dev/null' ? null : newRaw
    i += 2
    const hunks: ParsedPatchHunk[] = []
    while (i < lines.length) {
      const cur = lines[i]!
      if (cur.startsWith('--- ') || cur.startsWith('diff --git ')) break
      if (cur.startsWith('@@ ')) {
        const m = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/u.exec(cur)
        if (!m) throw new Error(`Malformed hunk header: ${cur}`)
        const oldStart = Number(m[1])
        const oldCount = m[2] !== undefined ? Number(m[2]) : 1
        const newStart = Number(m[3])
        const newCount = m[4] !== undefined ? Number(m[4]) : 1
        i += 1
        const hunkLines: string[] = []
        let oldSeen = 0
        let newSeen = 0
        while (i < lines.length) {
          const hl = lines[i]!
          if (hl.startsWith('@@ ') || hl.startsWith('--- ') || hl.startsWith('diff --git ')) break
          if (hl.startsWith('\\ No newline at end of file')) {
            i += 1
            continue
          }
          if (oldSeen >= oldCount && newSeen >= newCount && hl === '') {
            i += 1
            break
          }
          const prefix = hl[0]
          if (prefix !== ' ' && prefix !== '+' && prefix !== '-') {
            throw new Error(`Malformed diff line in hunk: '${hl}'`)
          }
          if (prefix === ' ' || prefix === '-') oldSeen += 1
          if (prefix === ' ' || prefix === '+') newSeen += 1
          hunkLines.push(hl)
          i += 1
        }
        hunks.push({ oldStart, oldCount, newStart, newCount, lines: hunkLines })
        continue
      }
      i += 1
    }
    files.push({ oldPath, newPath, hunks })
  }
  if (files.length === 0) {
    throw new Error('No file patches found in unified diff')
  }
  return files
}

function applyHunksToText(original: string | null, hunks: readonly ParsedPatchHunk[], fileLabel: string): string {
  const hadTrailingNewline = original ? original.endsWith('\n') : true
  const sourceLines = original === null || original === ''
    ? []
    : (hadTrailingNewline ? original.slice(0, -1).split('\n') : original.split('\n'))
  const out: string[] = []
  let srcIdx = 0

  for (const hunk of hunks) {
    const targetStartIdx = hunk.oldStart === 0 ? 0 : Math.max(0, hunk.oldStart - 1)
    if (targetStartIdx < srcIdx || targetStartIdx > sourceLines.length) {
      throw new Error(`Patch hunk out of range for ${fileLabel} at line ${hunk.oldStart}`)
    }
    while (srcIdx < targetStartIdx) {
      out.push(sourceLines[srcIdx]!)
      srcIdx += 1
    }
    for (const hl of hunk.lines) {
      const kind = hl[0]
      const text = hl.slice(1)
      if (kind === ' ') {
        if (sourceLines[srcIdx] !== text) {
          throw new Error(`Patch context mismatch in ${fileLabel} near line ${srcIdx + 1}`)
        }
        out.push(text)
        srcIdx += 1
      } else if (kind === '-') {
        if (sourceLines[srcIdx] !== text) {
          throw new Error(`Patch removal mismatch in ${fileLabel} near line ${srcIdx + 1}`)
        }
        srcIdx += 1
      } else if (kind === '+') {
        out.push(text)
      }
    }
  }
  while (srcIdx < sourceLines.length) {
    out.push(sourceLines[srcIdx]!)
    srcIdx += 1
  }
  if (out.length === 0) return ''
  return `${out.join('\n')}${hadTrailingNewline ? '\n' : ''}`
}

export interface ApplyPatchResult {
  ok: true
  appliedFiles: string[]
  created: string[]
  modified: string[]
  deleted: string[]
}

export function applyPatch(
  workspaceRoot: string,
  opts: { patch: string },
): ApplyPatchResult {
  const rootReal = realpathSync(resolve(workspaceRoot))
  if (containsPrivateBrainSegment(rootReal)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
  }
  const parsed = parseUnifiedDiff(opts.patch)
  const planned: Array<{
    action: 'create' | 'modify' | 'delete'
    relPath: string
    fullPath: string
    nextContent?: string
  }> = []

  for (const filePatch of parsed) {
    if (filePatch.oldPath === null && filePatch.newPath !== null) {
      const fullPath = resolveSafeWritableRepoPath(rootReal, filePatch.newPath, { allowCreate: true })
      if (existsSync(fullPath)) {
        throw new Error(`Cannot create file that already exists: ${filePatch.newPath}`)
      }
      const nextContent = applyHunksToText(null, filePatch.hunks, filePatch.newPath)
      planned.push({
        action: 'create',
        relPath: relative(rootReal, fullPath).replace(/\\/g, '/'),
        fullPath,
        nextContent,
      })
    } else if (filePatch.oldPath !== null && filePatch.newPath === null) {
      const fullPath = resolveSafeWritableRepoPath(rootReal, filePatch.oldPath, { allowCreate: false })
      const current = readFileSync(fullPath, 'utf8')
      applyHunksToText(current, filePatch.hunks, filePatch.oldPath)
      planned.push({
        action: 'delete',
        relPath: relative(rootReal, fullPath).replace(/\\/g, '/'),
        fullPath,
      })
    } else if (filePatch.oldPath !== null && filePatch.newPath !== null) {
      const rel = filePatch.newPath
      const fullPath = resolveSafeWritableRepoPath(rootReal, rel, { allowCreate: false })
      const current = readFileSync(fullPath, 'utf8')
      if (current.includes('\0')) {
        throw new Error(`Binary file cannot be patched: ${rel}`)
      }
      const nextContent = applyHunksToText(current, filePatch.hunks, rel)
      planned.push({
        action: 'modify',
        relPath: relative(rootReal, fullPath).replace(/\\/g, '/'),
        fullPath,
        nextContent,
      })
    } else {
      throw new Error('Invalid patch entry with both /dev/null paths')
    }
  }

  const created: string[] = []
  const modified: string[] = []
  const deleted: string[] = []
  for (const item of planned) {
    if (item.action === 'create') {
      mkdirSync(dirname(item.fullPath), { recursive: true })
      writeFileSync(item.fullPath, item.nextContent ?? '', 'utf8')
      created.push(item.relPath)
    } else if (item.action === 'modify') {
      writeFileSync(item.fullPath, item.nextContent ?? '', 'utf8')
      modified.push(item.relPath)
    } else {
      unlinkSync(item.fullPath)
      deleted.push(item.relPath)
    }
  }

  return {
    ok: true,
    appliedFiles: planned.map(p => p.relPath),
    created,
    modified,
    deleted,
  }
}

export interface RunInSandboxResult {
  ok: boolean
  exitCode: number
  passed: boolean
  stdout: string
  stderr: string
  sandbox: 'seatbelt' | 'env_only'
}

let cachedCodingSeatbeltUsable: boolean | null = null

function isCodingSeatbeltUsable(sandboxExecPath: string | null): sandboxExecPath is string {
  if (!sandboxExecPath) return false
  if (cachedCodingSeatbeltUsable !== null) return cachedCodingSeatbeltUsable
  const probe = spawnSync(sandboxExecPath, ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (probe.status === 71 && /sandbox_apply:\s*Operation not permitted/i.test(probe.stderr ?? '')) {
    cachedCodingSeatbeltUsable = false
    return false
  }
  cachedCodingSeatbeltUsable = probe.status === 0
  return cachedCodingSeatbeltUsable
}

export function runInSandbox(
  workspaceRoot: string,
  opts: {
    command: string
    args?: readonly string[]
    timeoutMs?: number
    readOnly?: boolean
    allowNetwork?: boolean
  },
): RunInSandboxResult {
  if (!opts.command || opts.command.includes('\0')) {
    throw new Error('Invalid command for run_in_sandbox')
  }
  const rootReal = realpathSync(resolve(workspaceRoot))
  if (containsPrivateBrainSegment(rootReal)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
  }
  const timeoutMs = Math.max(500, Math.min(120_000, Math.floor(opts.timeoutMs ?? 30_000)))
  const readOnly = opts.readOnly === true
  const allowNetwork = opts.allowNetwork === true
  const sandboxTmp = mkdtempSync(join(tmpdir(), 'smc-coding-sb-'))
  try {
    const env = {
      ...sanitizeChildEnv({
        baseEnv: process.env,
        sessionTmpDir: sandboxTmp,
        runtimeId: 'coding-sandbox',
        tier: readOnly ? 'seatbelt_ro' : 'seatbelt_rw',
      }),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    }

    const sandboxExec = defaultBinaryResolver('/usr/bin/sandbox-exec')
    let execCmd = opts.command
    let execArgs = opts.args ? [...opts.args] : []
    let sandboxMode: 'seatbelt' | 'env_only' = 'env_only'

    if (isCodingSeatbeltUsable(sandboxExec)) {
      const execRealDir = (() => {
        try {
          return dirname(realpathSync(process.execPath))
        } catch {
          return dirname(process.execPath)
        }
      })()
      const profile = buildSeatbeltProfile({
        extraAllowRead: [rootReal, dirname(process.execPath), execRealDir],
        readOnly,
        writableRoots: readOnly ? [] : [rootReal],
        sessionTmpDir: sandboxTmp,
        allowNetwork,
      })
      const profilePath = join(sandboxTmp, 'coding.sb')
      writeFileSync(profilePath, profile, 'utf8')
      execCmd = sandboxExec
      execArgs = ['-f', profilePath, opts.command, ...execArgs]
      sandboxMode = 'seatbelt'
    }

    const res = spawnSync(execCmd, execArgs, {
      cwd: rootReal,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const exitCode = res.status ?? (res.error ? 1 : 0)
    const stderrText = res.error ? `${res.stderr ?? ''}\n${res.error.message}`.trim() : (res.stderr ?? '')
    return {
      ok: exitCode === 0 && !res.error,
      exitCode,
      passed: exitCode === 0 && !res.error,
      stdout: res.stdout ?? '',
      stderr: stderrText,
      sandbox: sandboxMode,
    }
  } finally {
    rmSync(sandboxTmp, { recursive: true, force: true })
  }
}

export interface CreateCodingToolsOptions {
  defaultWorkspaceRoot?: string
  allowedWorkspaceRoots?: readonly string[]
  requireWorktree?: boolean
}

function enforceCodingPolicyGate(
  toolName: string,
  toolKind: 'read' | 'write' | 'exec',
  workspaceRoot: string,
  args: Record<string, unknown>,
  ctx: unknown,
): void {
  if (!ctx || typeof ctx !== 'object') return
  const rec = ctx as {
    owner?: string
    policyGate?: PolicyGatePort
    taintTags?: readonly string[]
    site?: string
    scopeChain?: readonly string[]
  }
  if (!rec.policyGate) return
  const verdict = rec.policyGate.evaluateToolCall({
    owner: rec.owner ?? 'owner',
    tool: toolName,
    args,
    toolKind,
    cwd: workspaceRoot,
    site: rec.site,
    scopeChain: rec.scopeChain,
    taintTags: rec.taintTags,
  })
  if (verdict.decision !== 'always_allow') {
    const code = verdict.decision === 'require_approval' ? 'policy_approval_required' : 'policy_denied'
    throw new ToolPolicyBlockedError(code, toolName, verdict.reason)
  }
}

function assertWorktreeIfRequired(workspaceRoot: string, requireWorktree?: boolean): void {
  if (!requireWorktree) return
  if (!existsSync(join(workspaceRoot, '.git'))) {
    throw new Error(`Coding write/exec requires an initialized git worktree at '${workspaceRoot}'`)
  }
}

export function createCodingTools(
  optsOrDefaultRoot?: string | CreateCodingToolsOptions,
): readonly McpShapeTool[] {
  const opts: CreateCodingToolsOptions = typeof optsOrDefaultRoot === 'string'
    ? { defaultWorkspaceRoot: optsOrDefaultRoot, allowedWorkspaceRoots: [optsOrDefaultRoot] }
    : (optsOrDefaultRoot ?? {})
  const defaultWorkspaceRoot = opts.defaultWorkspaceRoot
  const allowedWorkspaceRoots = opts.allowedWorkspaceRoots && opts.allowedWorkspaceRoots.length > 0
    ? opts.allowedWorkspaceRoots
    : [defaultWorkspaceRoot ?? process.cwd()]

  const rootOf = (inputRoot?: string) => {
    const candidate = inputRoot ?? defaultWorkspaceRoot ?? allowedWorkspaceRoots[0] ?? process.cwd()
    return assertAllowedWorkspaceRoot(candidate, allowedWorkspaceRoots)
  }

  const repoSearchTool: McpShapeTool<{
    workspaceRoot?: string
    query: string
    path?: string
    maxMatches?: number
    caseSensitive?: boolean
    regex?: boolean
  }> = {
    name: 'repo_search',
    description: 'Read-only repository text/regex search (ripgrep or safe JS fallback) confined to allowedWorkspaceRoots.',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
      query: z.string().min(1).max(300),
      path: z.string().trim().min(1).optional(),
      maxMatches: z.number().int().min(1).max(200).optional(),
      caseSensitive: z.boolean().optional(),
      regex: z.boolean().optional(),
    }).strict(),
    execute(input, ctx) {
      const root = rootOf(input.workspaceRoot)
      enforceCodingPolicyGate('repo_search', 'read', root, input as unknown as Record<string, unknown>, ctx)
      return repoSearch(root, input)
    },
  }

  const fileReadTool: McpShapeTool<{
    workspaceRoot?: string
    path: string
    startLine?: number
    endLine?: number
    maxLines?: number
  }> = {
    name: 'file_read',
    description: 'Read-only line-sliced file reader confined to allowedWorkspaceRoots.',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
      path: z.string().trim().min(1),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
      maxLines: z.number().int().min(1).max(400).optional(),
    }).strict(),
    execute(input, ctx) {
      const root = rootOf(input.workspaceRoot)
      enforceCodingPolicyGate('file_read', 'read', root, input as unknown as Record<string, unknown>, ctx)
      return fileRead(root, input)
    },
  }

  const gitStatusTool: McpShapeTool<{ workspaceRoot?: string }> = {
    name: 'git_status',
    description: 'Read-only isolated git status for workspaceRoot.',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
    }).strict(),
    execute(input, ctx) {
      const root = rootOf(input.workspaceRoot)
      enforceCodingPolicyGate('git_status', 'read', root, input as unknown as Record<string, unknown>, ctx)
      return gitStatus(root)
    },
  }

  const gitDiffTool: McpShapeTool<{
    workspaceRoot?: string
    staged?: boolean
    baseRef?: string
    path?: string
  }> = {
    name: 'git_diff',
    description: 'Read-only isolated git diff for workspaceRoot.',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
      staged: z.boolean().optional(),
      baseRef: z.string().trim().min(1).optional(),
      path: z.string().trim().min(1).optional(),
    }).strict(),
    execute(input, ctx) {
      const root = rootOf(input.workspaceRoot)
      enforceCodingPolicyGate('git_diff', 'read', root, input as unknown as Record<string, unknown>, ctx)
      return gitDiff(root, input)
    },
  }

  const gitLogTool: McpShapeTool<{
    workspaceRoot?: string
    limit?: number
    ref?: string
    path?: string
  }> = {
    name: 'git_log',
    description: 'Read-only isolated git log for workspaceRoot.',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      ref: z.string().trim().min(1).optional(),
      path: z.string().trim().min(1).optional(),
    }).strict(),
    execute(input, ctx) {
      const root = rootOf(input.workspaceRoot)
      enforceCodingPolicyGate('git_log', 'read', root, input as unknown as Record<string, unknown>, ctx)
      return gitLog(root, input)
    },
  }

  const repoMapTool: McpShapeTool<{
    workspaceRoot?: string
    maxFiles?: number
  }> = {
    name: 'repo_map',
    description: 'Read-only repository symbol & import map for workspaceRoot.',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
      maxFiles: z.number().int().min(1).max(500).optional(),
    }).strict(),
    execute(input, ctx) {
      const root = rootOf(input.workspaceRoot)
      enforceCodingPolicyGate('repo_map', 'read', root, input as unknown as Record<string, unknown>, ctx)
      return repoMap(root, input)
    },
  }

  const fileEditTool: McpShapeTool<{
    workspaceRoot?: string
    path: string
    oldText: string
    newText: string
    replaceAll?: boolean
  }> = {
    name: 'file_edit',
    description: 'Edit an existing text file inside allowedWorkspaceRoots (routed through PolicyGate).',
    readOnly: false,
    replay: 'unsafe',
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
      path: z.string().trim().min(1),
      oldText: z.string().min(1),
      newText: z.string(),
      replaceAll: z.boolean().optional(),
    }).strict(),
    execute(input, ctx) {
      const root = rootOf(input.workspaceRoot)
      assertWorktreeIfRequired(root, opts.requireWorktree)
      enforceCodingPolicyGate('file_edit', 'write', root, input as unknown as Record<string, unknown>, ctx)
      return fileEdit(root, input)
    },
  }

  const applyPatchTool: McpShapeTool<{
    workspaceRoot?: string
    patch: string
  }> = {
    name: 'apply_patch',
    description: 'Apply a unified diff patch atomically inside allowedWorkspaceRoots (routed through PolicyGate).',
    readOnly: false,
    replay: 'unsafe',
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
      patch: z.string().min(1).max(512_000),
    }).strict(),
    execute(input, ctx) {
      const root = rootOf(input.workspaceRoot)
      assertWorktreeIfRequired(root, opts.requireWorktree)
      enforceCodingPolicyGate('apply_patch', 'write', root, input as unknown as Record<string, unknown>, ctx)
      return applyPatch(root, input)
    },
  }

  const runInSandboxTool: McpShapeTool<{
    workspaceRoot?: string
    command: string
    args?: string[]
    timeoutMs?: number
    readOnly?: boolean
    allowNetwork?: boolean
  }> = {
    name: 'run_in_sandbox',
    description: 'Run a build/test command inside a Seatbelt/sanitized sandbox confined to allowedWorkspaceRoots (routed through PolicyGate).',
    readOnly: false,
    replay: 'unsafe',
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
      command: z.string().trim().min(1).max(300),
      args: z.array(z.string()).max(64).optional(),
      timeoutMs: z.number().int().min(500).max(120_000).optional(),
      readOnly: z.boolean().optional(),
      allowNetwork: z.boolean().optional(),
    }).strict(),
    execute(input, ctx) {
      const root = rootOf(input.workspaceRoot)
      assertWorktreeIfRequired(root, opts.requireWorktree)
      enforceCodingPolicyGate('run_in_sandbox', 'exec', root, input as unknown as Record<string, unknown>, ctx)
      return runInSandbox(root, input)
    },
  }

  return [
    repoSearchTool as McpShapeTool,
    fileReadTool as McpShapeTool,
    gitStatusTool as McpShapeTool,
    gitDiffTool as McpShapeTool,
    gitLogTool as McpShapeTool,
    repoMapTool as McpShapeTool,
    fileEditTool as McpShapeTool,
    applyPatchTool as McpShapeTool,
    runInSandboxTool as McpShapeTool,
  ]
}
