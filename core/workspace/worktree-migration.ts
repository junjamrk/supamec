import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { runIsolatedGit } from './isolated-git.ts'

const legacyDir = '.aiu-worktrees'
const currentDir = '.mec-worktrees'
export const managedWorktreeDirs = [currentDir, legacyDir] as const

// The marker moves atomically with the directory. An interrupted repair can
// therefore resume on startup, even after the old directory has disappeared.
const pending = '.mec-worktree-repair-pending'
const complete = '.mec-worktree-migration-complete'

function stat(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })
}

function hasMigrationMarker(root: string): boolean {
  return Boolean(stat(join(root, complete))?.isDirectory() || stat(join(root, pending))?.isDirectory())
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

// Git can spell the same path through a symlinked parent (e.g. /tmp on
// macOS). Resolve the existing prefix even after the checkout was moved.
function physicalPath(path: string): string {
  if (existsSync(path)) return realpathSync(path)
  return join(physicalPath(dirname(path)), basename(path))
}

// False means this checkout's main repository is offline. Keep its files and
// retry the backlink on a later startup while other repositories keep working.
function repairCheckout(dir: string, priorDir: string): boolean {
  const pointer = readFileSync(join(dir, '.git'), 'utf8').trimEnd()
  if (!pointer.startsWith('gitdir: ')) return true
  const adminDir = resolve(dir, pointer.slice('gitdir: '.length))
  if (!existsSync(adminDir)) return false
  const backlink = join(adminDir, 'gitdir')
  if (!stat(backlink)) return true // A standalone checkout with a separate git directory.
  const registered = physicalPath(resolve(adminDir, readFileSync(backlink, 'utf8').trimEnd()))
  if (registered !== physicalPath(join(priorDir, '.git'))) return true // Already repaired, or belongs to another checkout.
  const commonFile = join(adminDir, 'commondir')
  if (stat(commonFile) && !existsSync(resolve(adminDir, readFileSync(commonFile, 'utf8').trimEnd()))) return false
  runIsolatedGit(dir, ['worktree', 'repair', dir])
  return true
}

function repairGitLinks(dir: string, priorDir: string, depth: number): boolean {
  const gitFile = stat(join(dir, '.git'))
  if (gitFile) return !gitFile.isFile() || repairCheckout(dir, priorDir)
  // Both preparers place checkouts at <root>/<run>/<session>. Stop at
  // checkout boundaries, including standalone repositories and symlinks.
  if (depth === 2) return true
  let finished = true
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === pending) continue
    try {
      if (!repairGitLinks(join(dir, entry.name), join(priorDir, entry.name), depth + 1)) finished = false
    } catch (error) {
      if (!isMissing(error)) throw error // A checkout can be removed while enumerating the shared root.
    }
  }
  return finished
}

export function migrateWorktreesRoot(repoDir: string): string {
  return migrateSiblingRoot(dirname(resolve(repoDir)))
}

function migrateSiblingRoot(parent: string): string {
  const legacy = join(parent, legacyDir)
  const current = join(parent, currentDir)
  const previous = stat(legacy)
  if (previous) {
    if (!previous.isDirectory()) throw new Error(`Legacy worktrees root is not a directory: ${legacy}`)
    if (stat(current) && stat(legacy)) {
      throw new Error(`Both worktrees roots exist. Resolve the directory collision before continuing: ${legacy}, ${current}`)
    }
    try {
      mkdirSync(join(legacy, pending), { recursive: false, mode: 0o700 })
    } catch (error) {
      if (!isMissing(error) && !stat(join(legacy, pending))?.isDirectory()) throw error
    }
    try {
      renameSync(legacy, current)
    } catch (error) {
      if (!isMissing(error) || !stat(current)?.isDirectory()) throw error
    }
  }
  const target = stat(current)
  if (target && !target.isDirectory()) throw new Error(`Worktrees root is not a directory: ${current}`)
  if (stat(join(current, pending))?.isDirectory() && repairGitLinks(current, legacy, 0)) {
    try {
      renameSync(join(current, pending), join(current, complete))
    } catch (error) {
      if (!isMissing(error) || !stat(join(current, complete))?.isDirectory()) throw error
    }
  }
  return current
}

// An explicit config path may still name a checkout under the retired root.
export function prepareConfiguredWorktreePath(path: string): string {
  if (!path.includes(legacyDir)) return path
  const parts = resolve(path).split(sep)
  const index = parts.indexOf(legacyDir)
  if (index === -1) return path
  const root = migrateSiblingRoot(parts.slice(0, index).join(sep) || sep)
  if (!hasMigrationMarker(root)) {
    throw new Error(`Cannot verify migration of configured worktree path '${path}' to '${root}'. Check the original directory or configure the intended current path explicitly.`)
  }
  return join(root, ...parts.slice(index + 1))
}

export function prepareWorkspaceRoot(path: string): string {
  const selected = resolve(prepareConfiguredWorktreePath(path))
  if (existsSync(selected)) migrateWorktreesRoot(selected)
  return selected
}

// Resolve historic paths when loading a persisted session, workspace, or
// approved Git action. Only a root migrated by us may substitute for it.
export function migratedWorktreePath(path: string): string {
  if (!isAbsolute(path) || !path.includes(legacyDir)) return path
  const parts = resolve(path).split(sep)
  const index = parts.indexOf(legacyDir)
  if (index === -1) return path
  const parent = parts.slice(0, index).join(sep) || sep
  const target = join(parent, currentDir)
  if (stat(join(parent, legacyDir)) || !stat(target)?.isDirectory()) return path
  if (!hasMigrationMarker(target)) return path
  return join(target, ...parts.slice(index + 1))
}

/**
 * In `node --test` (`NODE_TEST_CONTEXT`), tests that omit an explicit `workspaceDir`/`cwd`
 * default `repoCwd` to `process.cwd()` (the host repository). Redirecting those implicit
 * fallbacks to an ephemeral per-process temp git sandbox in `os.tmpdir()` (cleaned on exit)
 * prevents `npm run core:test` from creating sibling `../.mec-worktrees/*` checkouts or
 * `harness/*` branches on the host repo while preserving real Git worktree confinement.
 */
export function resolveDefaultWorktreeTarget(repoCwd: string): { baseCwd: string; worktreesRoot: string } {
  const resolved = resolve(repoCwd)
  if (process.env.NODE_TEST_CONTEXT !== undefined && resolved === resolve(process.cwd())) {
    const sandboxDir = join(tmpdir(), `mec-test-worktrees-${process.pid}`)
    const repoDir = join(sandboxDir, 'repo')
    const worktreesRoot = join(sandboxDir, currentDir)
    if (!existsSync(join(repoDir, '.git'))) {
      mkdirSync(repoDir, { recursive: true, mode: 0o700 })
      mkdirSync(worktreesRoot, { recursive: true, mode: 0o700 })
      writeFileSync(join(repoDir, 'README.md'), '# Ephemeral Test Workspace\n', 'utf8')
      runIsolatedGit(repoDir, ['init'])
      runIsolatedGit(repoDir, ['add', 'README.md'])
      runIsolatedGit(repoDir, ['-c', 'user.name=Test', '-c', 'user.email=test@supamec.local', 'commit', '-m', 'init'])
      process.once('exit', () => {
        try { rmSync(sandboxDir, { recursive: true, force: true }) } catch { /* ignore */ }
      })
    }
    return { baseCwd: repoDir, worktreesRoot }
  }
  return { baseCwd: resolved, worktreesRoot: migrateWorktreesRoot(resolved) }
}
