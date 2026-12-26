import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runSandboxedCommand } from '../runtime/sandbox/srt-and-bwrap.ts'
import { runIsolatedGit } from '../workspace/worktree-manager.ts'

export interface HostTestCommand {
  command: string
  args: readonly string[]
}

export type HostTestResult =
  | { kind: 'ran', command: string, exitCode: number, sha?: string }
  /** The command says nothing about the change, for example because its dependencies are not installed. */
  | { kind: 'unusable', command: string, reason: string, sha?: string }

const HOST_TEST_TIMEOUT_MS = 600_000
/** Apple's `make`, `python3` and `git` in /usr/bin are shims that load the real tools from here. */
const DEVELOPER_TOOLS = ['/Library/Developer/CommandLineTools', '/Applications/Xcode.app/Contents/Developer']
/** What `npm init` writes when a project has no tests. */
const NPM_PLACEHOLDER = 'no test specified'

export function worktreeHead(worktreePath: string): string | undefined {
  try {
    return runIsolatedGit(worktreePath, ['rev-parse', 'HEAD']).trim() || undefined
  } catch {
    return undefined
  }
}

export function isWorktreeDirty(worktreePath: string): boolean {
  return runIsolatedGit(worktreePath, ['status', '--porcelain']).trim().length > 0
}

/** The commit a session's branch was created from, read from the branch's own reflog. */
export function branchStartSha(worktreePath: string): string | undefined {
  try {
    const branch = runIsolatedGit(worktreePath, ['symbolic-ref', '--short', 'HEAD']).trim()
    return runIsolatedGit(worktreePath, ['log', '-g', '--format=%H', branch, '--']).trim().split('\n').at(-1) || undefined
  } catch {
    return undefined
  }
}

function fileAt(worktreePath: string, revision: string, path: string): string | null {
  try {
    return runIsolatedGit(worktreePath, ['show', `${revision}:${path}`])
  } catch {
    return null
  }
}

function packageTestScript(worktreePath: string, revision: string): string | null {
  try {
    const script = (JSON.parse(fileAt(worktreePath, revision, 'package.json') ?? '{}') as { scripts?: { test?: unknown } }).scripts?.test
    return typeof script === 'string' && script.trim() && !script.includes(NPM_PLACEHOLDER) ? script.trim() : null
  } catch {
    return null
  }
}

/** The command itself must be the one the repository had before the turn: a rewritten one is not the host's test. */
function unchangedDefinition(worktreePath: string, baseSha: string, read: (revision: string) => string | null): boolean {
  const before = read(baseSha)
  return before !== null && read('HEAD') === before
}

/**
 * The repository's own test command, read from its files at the revision the work started from.
 * Null means the repository has none, which is normal for documents and small scripts.
 */
export function repositoryTestCommand(worktreePath: string, baseSha: string): HostTestCommand | null {
  if (packageTestScript(worktreePath, baseSha)) {
    if (!unchangedDefinition(worktreePath, baseSha, revision => packageTestScript(worktreePath, revision))) return null
    const siblingNpm = join(dirname(process.execPath), 'npm')
    return { command: existsSync(siblingNpm) ? siblingNpm : 'npm', args: ['test'] }
  }
  if (/^test\s*:/mu.test(fileAt(worktreePath, baseSha, 'Makefile') ?? '')) {
    return unchangedDefinition(worktreePath, baseSha, revision => fileAt(worktreePath, revision, 'Makefile'))
      ? { command: 'make', args: ['test'] } : null
  }
  const files = runIsolatedGit(worktreePath, ['ls-tree', '-r', '--name-only', baseSha]).split('\n')
  if (files.includes('Cargo.toml')) return { command: 'cargo', args: ['test', '--offline'] }
  if (files.includes('go.mod')) return { command: 'go', args: ['test', './...'] }
  if (files.some(path => /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/u.test(path))) {
    return { command: 'python3', args: ['-B', '-m', 'pytest', '-q', '-p', 'no:cacheprovider'] }
  }
  return null
}

async function runCheck(cwd: string, test: HostTestCommand, writableRoots: readonly string[]): Promise<number | null> {
  const result = await runSandboxedCommand({
    cwd, command: test.command, args: test.args, timeoutMs: HOST_TEST_TIMEOUT_MS,
    writableRoots, extraAllowRead: DEVELOPER_TOOLS.filter(path => existsSync(path)), allowNetwork: false, runtimeId: 'host-test-rerun',
  })
  return result.exitCode
}

/** Checks out the revision the work started from beside the worktree, sharing its installed dependencies. */
async function withStartingRevision<T>(worktreePath: string, baseSha: string, run: (path: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'supamec-check-'))
  const path = join(root, 'tree')
  try {
    runIsolatedGit(worktreePath, ['worktree', 'add', '--detach', path, baseSha])
    const ignored = runIsolatedGit(worktreePath, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'])
    for (const entry of ignored.split('\n').map(line => line.replace(/\/$/u, '')).filter(Boolean)) {
      const target = join(path, entry)
      if (!existsSync(target) && existsSync(dirname(target))) symlinkSync(join(worktreePath, entry), target)
    }
    return await run(path)
  } finally {
    try { runIsolatedGit(worktreePath, ['worktree', 'remove', '--force', path]) } catch { /* removed with its folder below */ }
    rmSync(root, { recursive: true, force: true })
  }
}

/**
 * Runs the test command in the worktree, sandboxed and offline; `sha` only when the tree is clean.
 * A red result counts against the work only if the same command passes on the starting revision.
 * Otherwise the command cannot run here (missing tools or packages) or was already red.
 */
export async function runHostTests(worktreePath: string, test: HostTestCommand, baseSha?: string): Promise<HostTestResult> {
  const command = [test.command, ...test.args].join(' ')
  const exitCode = await runCheck(worktreePath, test, [worktreePath])
  const sha = isWorktreeDirty(worktreePath) ? undefined : worktreeHead(worktreePath)
  const at = sha ? { sha } : {}
  if (exitCode === 0) return { kind: 'ran', command, exitCode, ...at }
  if (exitCode === null) return { kind: 'unusable', command, reason: 'the command did not finish', ...at }
  if (baseSha) {
    const before = await withStartingRevision(worktreePath, baseSha, path => runCheck(path, test, [path, worktreePath]))
    if (before !== 0) return { kind: 'unusable', command, reason: 'the command also fails without this change', ...at }
  }
  return { kind: 'ran', command, exitCode, ...at }
}
