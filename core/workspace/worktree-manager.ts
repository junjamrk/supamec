import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { runIsolatedGit } from './isolated-git.ts'
import { migrateWorktreesRoot, migratedWorktreePath, prepareWorkspaceRoot } from './worktree-migration.ts'

export { isolatedGitEnv, runIsolatedGit } from './isolated-git.ts'

export interface WorktreeFileStat {
  path: string
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked'
  additions: number
  deletions: number
  oldPath?: string
}

export interface PrepareWorktreeInput {
  repoDir?: string
  runId: string
  sessionId: string
  worktreePath?: string
  worktreesRoot?: string
  branchName?: string
  baseRef?: string
}

export interface PreparedWorktree {
  worktreePath: string
  repoDir: string
  branchName: string
  baseSha: string
  usedGitWorktree: true
}

export interface WorktreeDiffResult {
  worktreePath: string
  branch: string
  baseSha: string
  headSha: string
  diffIdentity: string
  files: WorktreeFileStat[]
  unifiedDiff: string
}

export interface CommitWorktreeInput {
  worktreePath: string
  message: string
  paths?: readonly string[]
  authorName?: string
  authorEmail?: string
  allowEmpty?: boolean
}

export interface CommitWorktreeResult {
  commitSha: string
  branch: string
  message: string
  changedFiles: string[]
}

export interface GcOrphanWorktreesInput {
  repoDir?: string
  worktreesRoot?: string
  activeWorktreePaths?: readonly string[]
  branchPrefix?: string
  deleteOrphanBranches?: boolean
}

export interface GcOrphanWorktreesResult {
  removedWorktrees: string[]
  removedBranches: string[]
  pruned: boolean
}

function tryGitTrimmed(cwd: string, args: readonly string[]): string | null {
  try {
    return runIsolatedGit(cwd, args).trim()
  } catch {
    return null
  }
}

function sanitizeBranchSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._/-]/g, '-').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '') || 'work'
}

function assertSafePathComponent(value: string, label: string): string {
  const trimmed = value.trim()
  if (
    !trimmed
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed.includes('\0')
    || trimmed.startsWith('-')
    || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(trimmed)
  ) {
    throw new Error(`Invalid ${label} path component: '${value}'`)
  }
  return trimmed
}

export function prepareWorktree(input: PrepareWorktreeInput): PreparedWorktree {
  const safeRunId = assertSafePathComponent(input.runId, 'runId')
  const safeSessionId = assertSafePathComponent(input.sessionId, 'sessionId')
  const rawRepoDir = input.repoDir
  if (!rawRepoDir) {
    throw new Error('prepareWorktree failed-closed: repoDir is required when no activeWorkspaceRoot is set')
  }
  const repoDir = resolve(rawRepoDir)
  if (!existsSync(repoDir)) {
    throw new Error(`prepareWorktree failed-closed: repoDir does not exist: ${repoDir}`)
  }

  const inside = tryGitTrimmed(repoDir, ['rev-parse', '--is-inside-work-tree'])
  if (inside !== 'true') {
    throw new Error(`prepareWorktree failed-closed: '${repoDir}' is not a git worktree`)
  }

  const baseRef = input.baseRef?.trim() || 'HEAD'
  if (baseRef.startsWith('-') || /[\s\0]/u.test(baseRef)) {
    throw new Error(`prepareWorktree failed-closed: invalid baseRef '${baseRef}'`)
  }
  let baseSha: string
  try {
    baseSha = runIsolatedGit(repoDir, ['rev-parse', '--verify', `${baseRef}^{commit}`]).trim()
  } catch (err) {
    throw new Error(
      `prepareWorktree failed-closed: baseRef '${baseRef}' cannot be resolved in '${repoDir}': ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  const worktreesRoot = resolve(input.worktreesRoot ? migratedWorktreePath(input.worktreesRoot) : migrateWorktreesRoot(repoDir))
  let worktreePath: string
  if (input.worktreePath) {
    if (input.worktreePath.includes('\0') || input.worktreePath.replace(/\\/g, '/').split('/').includes('..')) {
      throw new Error(`prepareWorktree failed-closed: unsafe worktreePath '${input.worktreePath}'`)
    }
    worktreePath = resolve(migratedWorktreePath(input.worktreePath))
  } else {
    worktreePath = resolve(worktreesRoot, safeRunId, safeSessionId)
    const rel = relative(worktreesRoot, worktreePath)
    if (!rel || rel.startsWith('..') || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error('prepareWorktree failed-closed: resolved worktreePath escapes worktreesRoot')
    }
  }
  if (existsSync(worktreePath)) {
    throw new Error(`prepareWorktree failed-closed: target worktreePath already exists: ${worktreePath}`)
  }

  mkdirSync(dirname(worktreePath), { recursive: true })
  const branchName = input.branchName?.trim()
    ? sanitizeBranchSegment(input.branchName)
    : `coding/${sanitizeBranchSegment(safeRunId)}/${sanitizeBranchSegment(safeSessionId)}`

  try {
    runIsolatedGit(repoDir, ['worktree', 'add', '-b', branchName, worktreePath, baseSha])
  } catch (err) {
    if (existsSync(worktreePath)) {
      rmSync(worktreePath, { recursive: true, force: true })
    }
    throw new Error(
      `prepareWorktree failed-closed: git worktree add failed for '${worktreePath}' (branch '${branchName}'): ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  if (!existsSync(join(worktreePath, '.git'))) {
    rmSync(worktreePath, { recursive: true, force: true })
    throw new Error(`prepareWorktree failed-closed: git worktree did not initialize .git at ${worktreePath}`)
  }

  return {
    worktreePath,
    repoDir,
    branchName,
    baseSha,
    usedGitWorktree: true,
  }
}

function mapGitStatusCode(code: string): WorktreeFileStat['status'] {
  const lead = code.charAt(0).toUpperCase()
  if (lead === 'A') return 'added'
  if (lead === 'D') return 'deleted'
  if (lead === 'R') return 'renamed'
  return 'modified'
}

export function diffWorktree(
  worktreePathInput: string,
  opts: { baseRef?: string; baseSha?: string } = {},
): WorktreeDiffResult {
  const worktreePath = resolve(migratedWorktreePath(worktreePathInput))
  if (!existsSync(worktreePath)) {
    throw new Error(`Worktree path does not exist: ${worktreePath}`)
  }

  const headSha = runIsolatedGit(worktreePath, ['rev-parse', 'HEAD']).trim()
  const branch = runIsolatedGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()

  let baseSha = opts.baseSha?.trim() || ''
  if (baseSha && (baseSha.startsWith('-') || /[\s\0\r\n]/u.test(baseSha))) {
    throw new Error(`diffWorktree failed-closed: invalid baseSha '${opts.baseSha}'`)
  }
  if (!baseSha && opts.baseRef) {
    const cleanRef = opts.baseRef.trim()
    if (!cleanRef || cleanRef.startsWith('-') || /[\s\0\r\n]/u.test(cleanRef)) {
      throw new Error(`diffWorktree failed-closed: invalid baseRef '${opts.baseRef}'`)
    }
    baseSha =
      tryGitTrimmed(worktreePath, ['merge-base', cleanRef, 'HEAD'])
      ?? runIsolatedGit(worktreePath, ['rev-parse', '--verify', `${cleanRef}^{commit}`]).trim()
  }
  if (!baseSha) {
    for (const candidate of ['main', 'master']) {
      const candidateSha = tryGitTrimmed(worktreePath, ['rev-parse', '--verify', candidate])
      if (!candidateSha) continue
      const mergeBase = tryGitTrimmed(worktreePath, ['merge-base', candidateSha, 'HEAD'])
      if (mergeBase && mergeBase !== headSha) {
        baseSha = mergeBase
        break
      }
    }
  }
  if (!baseSha) baseSha = headSha

  const diffParts: string[] = []
  const trackedDiff = runIsolatedGit(worktreePath, ['diff', '--no-ext-diff', baseSha, '--'])
  if (trackedDiff.length > 0) diffParts.push(trackedDiff.trimEnd())

  const filesMap = new Map<string, WorktreeFileStat>()
  const nameStatusRaw = runIsolatedGit(worktreePath, ['diff', '--name-status', baseSha, '--'])
  for (const line of nameStatusRaw.split(/\r?\n/u)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    const status = mapGitStatusCode(parts[0] ?? 'M')
    if (status === 'renamed' && parts.length >= 3) {
      filesMap.set(parts[2]!, { path: parts[2]!, oldPath: parts[1]!, status, additions: 0, deletions: 0 })
    } else if (parts[1]) {
      filesMap.set(parts[1], { path: parts[1], status, additions: 0, deletions: 0 })
    }
  }

  const numstatRaw = runIsolatedGit(worktreePath, ['diff', '--numstat', baseSha, '--'])
  for (const line of numstatRaw.split(/\r?\n/u)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const adds = parts[0] === '-' ? 0 : Number(parts[0]) || 0
    const dels = parts[1] === '-' ? 0 : Number(parts[1]) || 0
    const pathPart = parts[2]!
    const existing = filesMap.get(pathPart)
    if (existing) {
      existing.additions = adds
      existing.deletions = dels
    } else {
      filesMap.set(pathPart, { path: pathPart, status: 'modified', additions: adds, deletions: dels })
    }
  }

  const porcelain = runIsolatedGit(worktreePath, ['status', '--porcelain=v1', '-uall'])
  for (const line of porcelain.split(/\r?\n/u)) {
    if (!line.startsWith('?? ')) continue
    const relPath = line.slice(3).trim()
    if (!relPath) continue
    const fullPath = resolve(worktreePath, relPath)
    if (!existsSync(fullPath) || !statSync(fullPath).isFile()) continue
    const untrackedDiff = runIsolatedGit(
      worktreePath,
      ['diff', '--no-index', '--no-ext-diff', '--', '/dev/null', relPath],
      { allowExit1: true },
    )
    if (untrackedDiff.length > 0) diffParts.push(untrackedDiff.trimEnd())
    let addedLines = 0
    for (const dl of untrackedDiff.split(/\r?\n/u)) {
      if (dl.startsWith('+') && !dl.startsWith('+++')) addedLines += 1
    }
    filesMap.set(relPath, {
      path: relPath,
      status: 'untracked',
      additions: addedLines,
      deletions: 0,
    })
  }

  const unifiedDiff = diffParts.join('\n')
  const files = [...filesMap.values()].sort((a, b) => a.path.localeCompare(b.path))
  const diffIdentity = createHash('sha256')
    .update(`${baseSha}\n${headSha}\n${branch}\n${unifiedDiff}`, 'utf8')
    .digest('hex')

  return {
    worktreePath,
    branch,
    baseSha,
    headSha,
    diffIdentity,
    files,
    unifiedDiff,
  }
}

export function commitWorktree(input: CommitWorktreeInput): CommitWorktreeResult {
  const worktreePath = resolve(migratedWorktreePath(input.worktreePath))
  const message = input.message.trim()
  if (!message) {
    throw new Error('commitWorktree requires a non-empty commit message')
  }
  if (!existsSync(worktreePath)) {
    throw new Error(`Worktree path does not exist: ${worktreePath}`)
  }

  if (input.paths && input.paths.length > 0) {
    runIsolatedGit(worktreePath, ['add', '--', ...input.paths])
  } else {
    runIsolatedGit(worktreePath, ['add', '-A'])
  }

  const stagedRaw = runIsolatedGit(worktreePath, ['diff', '--cached', '--name-only']).trim()
  const changedFiles = stagedRaw ? stagedRaw.split(/\r?\n/u).filter(Boolean) : []
  if (changedFiles.length === 0 && !input.allowEmpty) {
    throw new Error(`commitWorktree aborted: no staged changes in ${worktreePath}`)
  }

  const authorName = input.authorName?.trim() || 'mec-coding'
  const authorEmail = input.authorEmail?.trim() || 'coding@mec.local'

  const commitArgs = [
    '-c',
    `user.name=${authorName}`,
    '-c',
    `user.email=${authorEmail}`,
    'commit',
    '-m',
    message,
    ...(input.allowEmpty ? ['--allow-empty'] : []),
  ]
  runIsolatedGit(worktreePath, commitArgs)

  const commitSha = runIsolatedGit(worktreePath, ['rev-parse', 'HEAD']).trim()
  const branch = runIsolatedGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()
  return {
    commitSha,
    branch,
    message,
    changedFiles,
  }
}

interface ParsedWorktreeListEntry {
  path: string
  branch?: string
}

function listGitWorktrees(repoDir: string): ParsedWorktreeListEntry[] {
  const raw = runIsolatedGit(repoDir, ['worktree', 'list', '--porcelain'])
  const entries: ParsedWorktreeListEntry[] = []
  let current: ParsedWorktreeListEntry | null = null
  for (const line of raw.split(/\r?\n/u)) {
    if (!line.trim()) {
      if (current) entries.push(current)
      current = null
      continue
    }
    if (line.startsWith('worktree ')) {
      current = { path: resolve(line.slice('worktree '.length).trim()) }
    } else if (current && line.startsWith('branch refs/heads/')) {
      current.branch = line.slice('branch refs/heads/'.length).trim()
    }
  }
  if (current) entries.push(current)
  return entries
}

function canonicalPath(inputPath: string): string {
  const abs = resolve(migratedWorktreePath(inputPath))
  if (existsSync(abs)) {
    try {
      return realpathSync(abs)
    } catch {
      return abs
    }
  }
  const parent = dirname(abs)
  if (parent !== abs && existsSync(parent)) {
    try {
      return join(realpathSync(parent), abs.slice(parent.length + 1))
    } catch {
      return abs
    }
  }
  return abs
}

export function gcOrphanWorktrees(input: GcOrphanWorktreesInput): GcOrphanWorktreesResult {
  const rawRepoDir = input.repoDir
  if (!rawRepoDir) {
    throw new Error('gcOrphanWorktrees failed-closed: repoDir is required when no activeWorkspaceRoot is set')
  }
  const repoDir = canonicalPath(rawRepoDir)
  const mainRoot = canonicalPath(runIsolatedGit(repoDir, ['rev-parse', '--show-toplevel']).trim())
  const activeSet = new Set<string>([
    mainRoot,
    repoDir,
    ...(input.activeWorktreePaths ?? []).map(p => canonicalPath(p)),
  ])
  const worktreesRoot = input.worktreesRoot ? canonicalPath(input.worktreesRoot) : null
  const removedWorktrees: string[] = []
  const removedBranches: string[] = []
  const checkedOutBranches = new Set<string>()

  const registered = listGitWorktrees(repoDir)
  for (const entry of registered) {
    const entryPath = canonicalPath(entry.path)
    const isUnderRoot = worktreesRoot ? entryPath.startsWith(`${worktreesRoot}/`) : true
    const isProtectedMain = entryPath === mainRoot || entryPath === repoDir
    if (isProtectedMain || activeSet.has(entryPath) || !isUnderRoot) {
      if (entry.branch) checkedOutBranches.add(entry.branch)
      continue
    }
    try {
      runIsolatedGit(repoDir, ['worktree', 'remove', '--force', entryPath])
    } catch {
      if (existsSync(entryPath)) {
        rmSync(entryPath, { recursive: true, force: true })
      }
    }
    removedWorktrees.push(entryPath)
  }

  if (worktreesRoot && existsSync(worktreesRoot)) {
    const walkDirs = (dir: string, depth: number) => {
      if (depth > 2) return
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const full = canonicalPath(join(dir, entry.name))
        if (activeSet.has(full)) continue
        if ([...activeSet].some(a => a.startsWith(`${full}/`))) {
          walkDirs(full, depth + 1)
          continue
        }
        if (depth >= 1 || existsSync(join(full, '.git'))) {
          rmSync(full, { recursive: true, force: true })
          if (!removedWorktrees.includes(full)) removedWorktrees.push(full)
        }
      }
    }
    walkDirs(worktreesRoot, 0)
  }

  runIsolatedGit(repoDir, ['worktree', 'prune'])

  if (input.deleteOrphanBranches !== false) {
    const prefix = input.branchPrefix ?? 'coding/'
    const currentRegistered = listGitWorktrees(repoDir)
    for (const entry of currentRegistered) {
      if (entry.branch) checkedOutBranches.add(entry.branch)
    }
    const rawBranches = runIsolatedGit(repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
    for (const branch of rawBranches.split(/\r?\n/u).map(b => b.trim()).filter(Boolean)) {
      if (!branch.startsWith(prefix)) continue
      if (checkedOutBranches.has(branch)) continue
      try {
        runIsolatedGit(repoDir, ['branch', '-D', branch])
        removedBranches.push(branch)
      } catch {
        // ignore protected/current branch
      }
    }
  }

  return {
    removedWorktrees,
    removedBranches,
    pruned: true,
  }
}

export class WorktreeManager {
  private instanceWorkspaceRoot: string | null

  constructor(opts: { activeWorkspaceRoot?: string | null } = {}) {
    this.instanceWorkspaceRoot = opts.activeWorkspaceRoot?.trim()
      ? resolve(opts.activeWorkspaceRoot.trim())
      : null
  }

  setActiveWorkspaceRoot(root: string | null): string | null {
    const resolved = root?.trim() ? prepareWorkspaceRoot(root.trim()) : null
    this.instanceWorkspaceRoot = resolved
    return resolved
  }

  getActiveWorkspaceRoot(): string | null {
    return this.instanceWorkspaceRoot
  }

  prepare(input: PrepareWorktreeInput): PreparedWorktree {
    const repoDir = input.repoDir ?? this.getActiveWorkspaceRoot()
    if (!repoDir) {
      throw new Error('WorktreeManager.prepare failed-closed: activeWorkspaceRoot or repoDir is required')
    }
    return prepareWorktree({ ...input, repoDir })
  }

  diff(worktreePathInput: string, opts: { baseRef?: string; baseSha?: string } = {}): WorktreeDiffResult {
    return diffWorktree(worktreePathInput, opts)
  }

  commit(input: CommitWorktreeInput): CommitWorktreeResult {
    return commitWorktree(input)
  }

  gcOrphans(input: GcOrphanWorktreesInput = {}): GcOrphanWorktreesResult {
    const repoDir = input.repoDir ?? this.getActiveWorkspaceRoot()
    if (!repoDir) {
      throw new Error('WorktreeManager.gcOrphans failed-closed: activeWorkspaceRoot or repoDir is required')
    }
    return gcOrphanWorktrees({ ...input, repoDir })
  }
}
