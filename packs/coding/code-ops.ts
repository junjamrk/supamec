import { immutableSet } from '../../core/sdk/collections.ts'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { defaultBinaryResolver, ToolPolicyBlockedError } from '../../core/sdk/index.ts'
import {
  findUniqueTrimmedLineSpan,
  stripOuterMarkdownCodeFence,
  stripResidualColumnZeroLineNumbers,
  stripSequentialLineNumberPrefixes,
  validateJavaScriptSyntaxBeforeWrite,
} from './code-patch.ts'
import {
  containsPrivateBrainSegment,
  IGNORED_DIRS,
  MAX_READ_BYTES,
  resolveSafeRepoPath,
  resolveSafeWritableRepoPath,
  validateGitRef,
} from './code-paths.ts'
import { classifySealedRelativePath } from './sealed-test-guard.ts'
import { runIsolatedGit } from '../../core/sdk/worktrees.ts'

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
  workspaceFiles?: string[]
}

function collectFilesRecursive(rootReal: string, startDir: string): string[] {
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(entry.name.toLowerCase())) continue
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
  const listFallbackWorkspaceFiles = () =>
    collectFilesRecursive(rootReal, rootReal)
      .slice(0, 60)
      .map((f) => relative(rootReal, f).replace(/\\/g, '/'))

  const rgPath = defaultBinaryResolver('rg')
  if (rgPath) {
    try {
      const args = [
        '--with-filename',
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
      return matches.length > 0
        ? { engine: 'rg', query: opts.query, count: matches.length, matches }
        : { engine: 'rg', query: opts.query, count: 0, matches: [], workspaceFiles: listFallbackWorkspaceFiles() }
    } catch (err) {
      if (err && typeof err === 'object' && 'status' in err && (err as { status?: number }).status === 1) {
        return { engine: 'rg', query: opts.query, count: 0, matches: [], workspaceFiles: listFallbackWorkspaceFiles() }
      }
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

  return matches.length > 0
    ? { engine: 'js', query: opts.query, count: matches.length, matches }
    : { engine: 'js', query: opts.query, count: 0, matches: [], workspaceFiles: listFallbackWorkspaceFiles() }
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
  let fullPath: string
  try {
    fullPath = resolveSafeRepoPath(rootReal, opts.path)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('Path does not exist in workspace')) {
      const existing = collectFilesRecursive(rootReal, rootReal)
        .slice(0, 60)
        .map((f) => relative(rootReal, f).replace(/\\/g, '/'))
      throw new Error(`${msg}. Existing workspace files: ${existing.join(', ')}`)
    }
    throw err
  }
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

const CODE_EXTENSIONS = immutableSet(['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '.py', '.go', '.rs'])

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
  let effectiveOld = opts.oldText
  let strippedOldFence = false
  let strippedOldLineNums = false
  let normalizedOldCandidate = opts.oldText
  let parts = raw.split(effectiveOld)
  let occurrences = parts.length - 1
  if (occurrences === 0 && !raw.includes('```')) {
    const unFenced = stripOuterMarkdownCodeFence(normalizedOldCandidate)
    if (unFenced.stripped) {
      strippedOldFence = true
      normalizedOldCandidate = unFenced.text
      parts = raw.split(normalizedOldCandidate)
      occurrences = parts.length - 1
      if (occurrences > 0) {
        effectiveOld = normalizedOldCandidate
      }
    }
  }
  if (occurrences === 0) {
    const deNumbered = stripSequentialLineNumberPrefixes(normalizedOldCandidate)
    if (deNumbered.stripped) {
      strippedOldLineNums = true
      normalizedOldCandidate = deNumbered.text
      parts = raw.split(deNumbered.text)
      occurrences = parts.length - 1
      if (occurrences > 0) {
        effectiveOld = deNumbered.text
      }
    }
  }
  if (occurrences === 0) {
    const fallbackSpan = findUniqueTrimmedLineSpan(raw, normalizedOldCandidate)
    if (fallbackSpan !== null) {
      effectiveOld = fallbackSpan
      parts = raw.split(effectiveOld)
      occurrences = parts.length - 1
    }
  }
  if (occurrences === 0) {
    const snippet = raw.length <= 8_000 ? `\nCurrent ${opts.path} contents (copy oldText verbatim from existing lines before your edit; put newly added lines ONLY in newText):\n${raw.slice(0, 4_000)}` : ''
    throw new Error(`oldText not found in ${opts.path}${snippet}`)
  }
  if (occurrences > 1 && !opts.replaceAll) {
    throw new Error(`oldText matched ${occurrences} times in ${opts.path}; pass replaceAll=true or provide more context`)
  }
  let candidateNew = !opts.newText.includes('\n') && opts.newText.includes('\\n') && effectiveOld.includes('\n')
    ? opts.newText.replace(/\\n/g, '\n')
    : opts.newText
  if ((strippedOldFence || !raw.includes('```')) && candidateNew.trim().startsWith('```')) {
    const unFencedNew = stripOuterMarkdownCodeFence(candidateNew)
    if (unFencedNew.stripped) {
      candidateNew = unFencedNew.text
    }
  }
  if (strippedOldLineNums || candidateNew.includes('\n')) {
    const deNumberedNew = stripSequentialLineNumberPrefixes(candidateNew)
    if (deNumberedNew.stripped) {
      candidateNew = deNumberedNew.text
    } else if (strippedOldLineNums && !/^\s*\d+:(?:\s|$)/mu.test(effectiveOld)) {
      candidateNew = stripResidualColumnZeroLineNumbers(candidateNew)
    }
  }
  const effectiveNew = candidateNew
  const next = opts.replaceAll ? parts.join(effectiveNew) : raw.replace(effectiveOld, effectiveNew)
  if (next === raw) {
    throw new Error(
      `file_edit rejected no-op edit in ${opts.path}: newText is identical to oldText (zero bytes changed; put the updated code in newText)`,
    )
  }
  const syntaxErr = validateJavaScriptSyntaxBeforeWrite(opts.path, next, raw)
  if (syntaxErr) {
    const snippet = raw.length <= 8_000 ? `\nCurrent ${opts.path} contents (unchanged on disk):\n${raw.slice(0, 4_000)}` : ''
    throw new Error(`file_edit rejected JavaScript SyntaxError in ${opts.path}: ${syntaxErr}${snippet}`)
  }
  const replacements = opts.replaceAll ? occurrences : 1
  writeFileSync(target, next, 'utf8')
  return {
    ok: true,
    path: relative(rootReal, target).replace(/\\/g, '/'),
    replacements,
    bytesWritten: Buffer.byteLength(next, 'utf8'),
  }
}

export interface GitCommitWorktreeResult {
  branch: string
  headSha: string
  committedFiles: string[]
}

export interface GitSyncBranchResult {
  baseSha: string
  headSha: string
  rebased: true
}

function tryIsolatedGitTrimmed(cwd: string, args: readonly string[]): string | null {
  try {
    return runIsolatedGit(cwd, args).trim()
  } catch {
    return null
  }
}

function validateSafeBranchName(raw: string, label = 'branch'): string {
  const trimmed = raw.trim()
  if (
    !trimmed
    || trimmed === 'HEAD'
    || trimmed.startsWith('-')
    || trimmed.startsWith('/')
    || trimmed.endsWith('/')
    || trimmed.startsWith('.')
    || trimmed.endsWith('.')
    || trimmed.endsWith('.lock')
    || trimmed.includes('..')
    || trimmed.includes('//')
    || trimmed.includes('@{')
    || /[\s\0\r\n\\~^:?*[\]]/u.test(trimmed)
    || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u.test(trimmed)
  ) {
    throw new Error(`Invalid git ${label}: '${raw}'`)
  }
  return trimmed
}

function validateSafeRemoteName(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('-') || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(trimmed)) {
    throw new Error(`Invalid git remote name: '${raw}'`)
  }
  return trimmed
}

function resolveConfinedWorktreeRoot(workspaceRoot: string, requireLinkedWorktree?: boolean): string {
  const resolved = resolve(workspaceRoot)
  if (containsPrivateBrainSegment(resolved) || !existsSync(resolved)) {
    throw new Error(`Invalid or forbidden worktree root: '${workspaceRoot}'`)
  }
  const rootReal = realpathSync(resolved)
  if (containsPrivateBrainSegment(rootReal)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
  }
  const dotGit = join(rootReal, '.git')
  if (requireLinkedWorktree) {
    if (!existsSync(dotGit) || !statSync(dotGit).isFile()) {
      throw new Error(`Refusing to mutate main repository root; an isolated git worktree is required: '${workspaceRoot}'`)
    }
    return rootReal
  }
  if (!existsSync(dotGit) && tryIsolatedGitTrimmed(rootReal, ['rev-parse', '--is-inside-work-tree']) !== 'true') {
    throw new Error(`Target directory is not a git worktree: '${workspaceRoot}'`)
  }
  return rootReal
}

export function gitCommitWorktree(
  workspaceRoot: string,
  opts: {
    branch?: string
    files?: readonly string[]
    message: string
    requireLinkedWorktree?: boolean
    allowSealedTestMutation?: boolean
  },
): GitCommitWorktreeResult {
  const rootReal = resolveConfinedWorktreeRoot(workspaceRoot, opts.requireLinkedWorktree)
  const message = opts.message?.trim() ?? ''
  if (!message || message.includes('\0')) {
    throw new Error('git_commit_worktree requires a non-empty commit message')
  }
  const cleanBranch = opts.branch !== undefined && opts.branch.trim()
    ? validateSafeBranchName(opts.branch, 'branch')
    : undefined

  const allowSealed = opts.allowSealedTestMutation === true
  const hasHead = tryIsolatedGitTrimmed(rootReal, ['rev-parse', '--verify', 'HEAD']) !== null

  if (opts.files && opts.files.length > 0) {
    if (hasHead) tryIsolatedGitTrimmed(rootReal, ['reset', 'HEAD'])
    const safeRelPaths: string[] = []
    for (const rawFile of opts.files) {
      const target = resolveSafeWritableRepoPath(rootReal, rawFile, { allowCreate: true })
      const rel = relative(rootReal, target).replace(/\\/g, '/')
      if (!allowSealed && classifySealedRelativePath(rel) !== null) {
        const dirtySealed = runIsolatedGit(rootReal, ['status', '--porcelain', '--', rel]).trim()
        if (dirtySealed.length > 0) {
          throw new ToolPolicyBlockedError(
            'policy_denied',
            'git_commit_worktree',
            `SEALED_TEST_GUARD: Staging or committing sealed test/config file '${rel}' is forbidden without explicit owner authorization.`,
          )
        }
        continue
      }
      safeRelPaths.push(rel)
    }
    if (safeRelPaths.length > 0) {
      runIsolatedGit(rootReal, ['add', '-A', '--', ...safeRelPaths])
    }
  } else {
    const preStaged = runIsolatedGit(rootReal, ['diff', '--cached', '--name-only', '--'])
      .split(/\r?\n/u)
      .map(s => s.trim())
      .filter(Boolean)
    if (!allowSealed && hasHead) {
      const sealedStaged = preStaged.filter(p => classifySealedRelativePath(p) !== null)
      if (sealedStaged.length > 0) {
        runIsolatedGit(rootReal, ['reset', 'HEAD', '--', ...sealedStaged])
      }
    }
    const trackedModified = (hasHead
      ? runIsolatedGit(rootReal, ['diff', '--name-only', 'HEAD', '--'])
      : ''
    )
      .split(/\r?\n/u)
      .map(s => s.trim())
      .filter(p => Boolean(p) && (allowSealed || classifySealedRelativePath(p) === null))
    if (trackedModified.length > 0) {
      runIsolatedGit(rootReal, ['add', '-u', '--', ...trackedModified])
    }
  }

  const committedFiles = runIsolatedGit(rootReal, ['diff', '--cached', '--name-only', '--'])
    .split(/\r?\n/u)
    .map(s => s.trim())
    .filter(Boolean)
  if (!allowSealed) {
    const leakedSealed = committedFiles.find(p => classifySealedRelativePath(p) !== null)
    if (leakedSealed) {
      if (hasHead) tryIsolatedGitTrimmed(rootReal, ['reset', 'HEAD', '--', leakedSealed])
      throw new ToolPolicyBlockedError(
        'policy_denied',
        'git_commit_worktree',
        `SEALED_TEST_GUARD: Staging or committing sealed test/config file '${leakedSealed}' is forbidden.`,
      )
    }
  }
  if (committedFiles.length === 0) {
    const actualDirty = (hasHead ? runIsolatedGit(rootReal, ['diff', '--name-only', 'HEAD', '--']) : '')
      .split(/\r?\n/u)
      .map(s => s.trim())
      .filter(p => Boolean(p) && (allowSealed || classifySealedRelativePath(p) === null))
    const hint = actualDirty.length > 0
      ? `none of the requested files had changes; actual modified non-test files are ${JSON.stringify(actualDirty)} — omit files or pass files=${JSON.stringify(actualDirty)}`
      : 'working tree has zero modified non-test files; apply edits with file_edit first'
    throw new Error(`git_commit_worktree aborted: no staged non-sealed changes in '${rootReal}' (${hint})`)
  }
  if (cleanBranch) {
    runIsolatedGit(rootReal, ['checkout', '-B', cleanBranch])
  }

  runIsolatedGit(rootReal, [
    '-c',
    'user.name=SupaMec Coding Worker',
    '-c',
    'user.email=worker@supamec.local',
    'commit',
    '-m',
    message,
  ])
  const headSha = runIsolatedGit(rootReal, ['rev-parse', 'HEAD']).trim()
  const branch = runIsolatedGit(rootReal, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()
  return { branch, headSha, committedFiles }
}

export function gitSyncBranch(
  workspaceRoot: string,
  opts: {
    remote?: string
    baseBranch: string
    requireLinkedWorktree?: boolean
  },
): GitSyncBranchResult {
  const rootReal = resolveConfinedWorktreeRoot(workspaceRoot, opts.requireLinkedWorktree)
  const remote = validateSafeRemoteName(opts.remote ?? 'origin')
  const baseBranch = validateSafeBranchName(opts.baseBranch, 'baseBranch')
  runIsolatedGit(rootReal, ['remote', 'get-url', remote])
  runIsolatedGit(rootReal, ['fetch', remote, baseBranch])

  const trackingRef = `${remote}/${baseBranch}`
  const trackedSha = tryIsolatedGitTrimmed(rootReal, ['rev-parse', '--verify', `${trackingRef}^{commit}`])
  const baseSha = trackedSha ?? runIsolatedGit(rootReal, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']).trim()
  const rebaseTarget = trackedSha ? trackingRef : 'FETCH_HEAD'

  try {
    runIsolatedGit(rootReal, [
      '-c',
      'user.name=SupaMec Coding Worker',
      '-c',
      'user.email=worker@supamec.local',
      'rebase',
      rebaseTarget,
    ])
  } catch (err) {
    tryIsolatedGitTrimmed(rootReal, ['rebase', '--abort'])
    throw err
  }

  const headSha = runIsolatedGit(rootReal, ['rev-parse', 'HEAD']).trim()
  return { baseSha, headSha, rebased: true }
}
