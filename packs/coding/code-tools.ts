import { execFileSync } from 'node:child_process'
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { McpShapeTool } from '../../core/chief/tools.ts'
import { defaultBinaryResolver } from '../../core/runtime/sandbox.ts'
import { runIsolatedGit } from './worktree-manager.ts'

const MAX_READ_BYTES = 1024 * 1024
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.aiu-worktrees', 'dist', 'build', '.next'])

export function resolveSafeRepoPath(workspaceRoot: string, candidatePath: string): string {
  if (!candidatePath || candidatePath.includes('\0')) {
    throw new Error(`Invalid repository path: '${candidatePath}'`)
  }
  const rootReal = realpathSync(resolve(workspaceRoot))
  if (isAbsolute(candidatePath)) {
    const absReal = realpathSync(candidatePath)
    const rel = relative(rootReal, absReal)
    if (rel === '' || (!rel.startsWith('..') && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
      return absReal
    }
    throw new Error(`Path escapes workspaceRoot: '${candidatePath}'`)
  }
  const normalized = candidatePath.replace(/\\/g, '/')
  if (normalized.split('/').some(seg => seg === '..')) {
    throw new Error(`Path traversal rejected: '${candidatePath}'`)
  }
  const joined = resolve(rootReal, normalized)
  if (!existsSync(joined)) {
    throw new Error(`Path does not exist in workspace: '${candidatePath}'`)
  }
  const targetReal = realpathSync(joined)
  const rel = relative(rootReal, targetReal)
  if (rel !== '' && (rel.startsWith('..') || rel.startsWith(`..${sep}`) || isAbsolute(rel))) {
    throw new Error(`Symlink escapes workspaceRoot: '${candidatePath}'`)
  }
  return targetReal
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
  const args = ['diff', '--no-ext-diff']
  if (opts.staged) args.push('--cached')
  if (opts.baseRef) args.push(opts.baseRef)
  if (opts.path) {
    const safe = resolveSafeRepoPath(root, opts.path)
    args.push('--', relative(realpathSync(root), safe))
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
  opts: { limit?: number; path?: string } = {},
): { commits: GitLogEntry[] } {
  const root = resolve(workspaceRoot)
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 20)))
  const args = ['log', `-n`, String(limit), '--format=%H%x09%an%x09%aI%x09%s']
  if (opts.path) {
    const safe = resolveSafeRepoPath(root, opts.path)
    args.push('--', relative(realpathSync(root), safe))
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

export function createCodingTools(defaultWorkspaceRoot?: string): readonly McpShapeTool[] {
  const rootOf = (inputRoot?: string) => inputRoot ?? defaultWorkspaceRoot ?? process.cwd()

  const repoSearchTool: McpShapeTool<{
    workspaceRoot?: string
    query: string
    path?: string
    maxMatches?: number
    caseSensitive?: boolean
    regex?: boolean
  }> = {
    name: 'repo_search',
    description: 'Read-only repository text/regex search (ripgrep or safe JS fallback) confined to workspaceRoot.',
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
    execute(input) {
      return repoSearch(rootOf(input.workspaceRoot), input)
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
    description: 'Read-only line-sliced file reader confined to workspaceRoot.',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
      path: z.string().trim().min(1),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
      maxLines: z.number().int().min(1).max(400).optional(),
    }).strict(),
    execute(input) {
      return fileRead(rootOf(input.workspaceRoot), input)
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
    execute(input) {
      return gitStatus(rootOf(input.workspaceRoot))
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
    execute(input) {
      return gitDiff(rootOf(input.workspaceRoot), input)
    },
  }

  const gitLogTool: McpShapeTool<{
    workspaceRoot?: string
    limit?: number
    path?: string
  }> = {
    name: 'git_log',
    description: 'Read-only isolated git log for workspaceRoot.',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      path: z.string().trim().min(1).optional(),
    }).strict(),
    execute(input) {
      return gitLog(rootOf(input.workspaceRoot), input)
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
    execute(input) {
      return repoMap(rootOf(input.workspaceRoot), input)
    },
  }

  return [
    repoSearchTool as McpShapeTool,
    fileReadTool as McpShapeTool,
    gitStatusTool as McpShapeTool,
    gitDiffTool as McpShapeTool,
    gitLogTool as McpShapeTool,
    repoMapTool as McpShapeTool,
  ]
}
