import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { DiffNote, DiffNoteStatus, HarnessSession } from './schema.ts'
import type { HarnessStore } from './store.ts'

export class StaleDiffError extends Error {}

export interface DiffFileStat {
  path: string
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked'
  additions: number
  deletions: number
  oldPath?: string
}

export interface SessionDiffResult {
  sessionId: string
  runId: string
  worktreePath: string
  branch: string
  baseSha: string
  headSha: string
  diffIdentity: string
  files: DiffFileStat[]
  unifiedDiff: string
}

export interface AddDiffNoteInput {
  noteId?: string
  sessionId: string
  filePath: string
  startLine: number
  endLine: number
  body: string
  diffIdentity?: string
  worktreeId?: string
  nowMs?: number
}

export interface SendDiffNotesResult {
  sentCount: number
  noteIds: string[]
  prompt: string
}

export interface PushSnapshotVerification {
  ok: boolean
  worktreePath: string
  expectedHeadSha: string
  currentHeadSha: string
  expectedBranch: string | null
  currentBranch: string
  isDirty: boolean
  dirtyFiles: string[]
  reason?: 'head_sha_drifted' | 'branch_drifted' | 'dirty_worktree' | 'git_error'
  detail?: string
}

export type SteerSessionFn = (sessionId: string, prompt: string) => Promise<unknown> | unknown

function isolatedGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  }
}

function runIsolatedGit(
  cwd: string,
  args: readonly string[],
  opts: { allowExit1?: boolean } = {},
): string {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      env: isolatedGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch (err) {
    if (opts.allowExit1 && err && typeof err === 'object' && 'status' in err && (err as { status?: number }).status === 1) {
      const stdout = (err as { stdout?: unknown }).stdout
      return typeof stdout === 'string' ? stdout : Buffer.isBuffer(stdout) ? stdout.toString('utf8') : ''
    }
    throw err
  }
}

function tryGitTrimmed(cwd: string, args: readonly string[]): string | null {
  try {
    return runIsolatedGit(cwd, args).trim()
  } catch {
    return null
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function mapGitStatusCode(code: string): DiffFileStat['status'] {
  const lead = code.charAt(0).toUpperCase()
  if (lead === 'A') return 'added'
  if (lead === 'D') return 'deleted'
  if (lead === 'R') return 'renamed'
  return 'modified'
}

export function formatDiffNotesPrompt(notes: readonly DiffNote[]): string {
  if (notes.length === 0) return ''
  const lines: string[] = [
    'Please address the following diff review notes (each references exact file:start-end lines):',
    '',
  ]
  for (let i = 0; i < notes.length; i += 1) {
    const note = notes[i]!
    const range = note.startLine === note.endLine
      ? `${note.filePath}:${note.startLine}`
      : `${note.filePath}:${note.startLine}-${note.endLine}`
    lines.push(`${i + 1}. ${range} [diff:${note.diffIdentity.slice(0, 12)}]`)
    for (const bodyLine of note.body.replace(/\r\n?/gu, '\n').split('\n')) {
      lines.push(`   ${bodyLine}`)
    }
  }
  return lines.join('\n')
}

export interface WorktreeSummary {
  branch?: string
  diffStat: { additions: number; deletions: number }
}

export class DiffService {
  private readonly store: HarnessStore
  private readonly nowMs: () => number
  private readonly summaries = new Map<string, { key: string; value?: WorktreeSummary; pending: boolean }>()

  constructor(opts: { store: HarnessStore; nowMs?: () => number }) {
    this.store = opts.store
    this.nowMs = opts.nowMs ?? (() => Date.now())
  }

  /** Branch and line counts of a session's working tree, as getSessionDiff computes them for the diff tab. It
   * never runs git in the caller: it returns the last result and refreshes it after the session row changes, so
   * a polled list stays cheap. Absent until the first refresh, or when the path is gone or not a repository. */
  summary(session: Pick<HarnessSession, 'sessionId' | 'worktreePath' | 'cwd' | 'updatedAt'>): WorktreeSummary | undefined {
    const key = JSON.stringify([session.worktreePath ?? session.cwd, session.updatedAt])
    const known = this.summaries.get(session.sessionId)
    if (known?.key !== key && !known?.pending) {
      const next = { key, value: known?.value, pending: true }
      this.summaries.set(session.sessionId, next)
      setImmediate(() => {
        try {
          const diff = this.getSessionDiff(session.sessionId)
          next.value = {
            ...(diff.branch && diff.branch !== 'HEAD' && { branch: diff.branch }),
            diffStat: diff.files.reduce((sum, file) => ({
              additions: sum.additions + file.additions, deletions: sum.deletions + file.deletions,
            }), { additions: 0, deletions: 0 }),
          }
        } catch {
          next.value = undefined
        } finally {
          next.pending = false
        }
      })
    }
    return known?.value
  }

  getSessionDiff(
    sessionId: string,
    opts: { baseRef?: string; baseSha?: string } = {},
  ): SessionDiffResult {
    const session = this.store.getSession(sessionId)
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`)
    }
    const worktreePath = resolve(session.worktreePath ?? session.cwd)
    if (!existsSync(worktreePath)) {
      throw new Error(`Worktree path does not exist for session '${sessionId}': ${worktreePath}`)
    }

    const headSha = runIsolatedGit(worktreePath, ['rev-parse', 'HEAD']).trim()
    const branch = runIsolatedGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()

    let baseSha = opts.baseSha?.trim() || ''
    if (!baseSha && opts.baseRef) {
      baseSha =
        tryGitTrimmed(worktreePath, ['merge-base', opts.baseRef, 'HEAD'])
        ?? runIsolatedGit(worktreePath, ['rev-parse', opts.baseRef]).trim()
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
    if (!baseSha) {
      baseSha = headSha
    }

    const diffParts: string[] = []
    const trackedDiff = runIsolatedGit(worktreePath, ['diff', '--no-ext-diff', baseSha])
    if (trackedDiff.length > 0) {
      diffParts.push(trackedDiff.trimEnd())
    }

    const filesMap = new Map<string, DiffFileStat>()
    const statuses = runIsolatedGit(worktreePath, ['diff', '--name-status', '-z', baseSha]).split('\0')
    for (let i = 0; i < statuses.length && statuses[i];) {
      const status = mapGitStatusCode(statuses[i++]!)
      const first = statuses[i++]!
      const path = status === 'renamed' ? statuses[i++]! : first
      filesMap.set(path, { path, status, ...(status === 'renamed' ? { oldPath:first } : {}), additions:0, deletions:0 })
    }

    const stats = runIsolatedGit(worktreePath, ['diff', '--numstat', '-z', baseSha]).split('\0')
    for (let i = 0; i < stats.length && stats[i];) {
      const fields = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(stats[i++]!)
      if (!fields) continue
      let path = fields[3]!
      if (!path) { i++; path = stats[i++]! } // rename records carry old and new names separately
      const file = filesMap.get(path)
      if (file) { file.additions = Number(fields[1]) || 0; file.deletions = Number(fields[2]) || 0 }
    }

    const untracked = runIsolatedGit(worktreePath, ['ls-files', '--others', '--exclude-standard', '-z'])
    for (const relPath of untracked.split('\0')) {
      if (!relPath) continue
      const fullPath = resolve(worktreePath, relPath)
      if (!existsSync(fullPath) || !statSync(fullPath).isFile()) continue
      const untrackedDiff = runIsolatedGit(
        worktreePath,
        ['diff', '--no-index', '--no-ext-diff', '--', '/dev/null', relPath],
        { allowExit1: true },
      )
      if (untrackedDiff.length > 0) {
        diffParts.push(untrackedDiff.trimEnd())
      }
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
    const diffIdentity = sha256Hex(`${baseSha}\n${headSha}\n${branch}\n${unifiedDiff}`)

    return {
      sessionId: session.sessionId,
      runId: session.runId,
      worktreePath,
      branch,
      baseSha,
      headSha,
      diffIdentity,
      files,
      unifiedDiff,
    }
  }

  addDiffNote(input: AddDiffNoteInput): DiffNote {
    const session = this.store.getSession(input.sessionId)
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`)
    }
    const filePath = input.filePath
    if (!filePath.trim()) {
      throw new RangeError('filePath must be non-empty')
    }
    const body = input.body.trim()
    if (!body) {
      throw new RangeError('body must be non-empty')
    }
    if (!Number.isSafeInteger(input.startLine) || input.startLine < 1) {
      throw new RangeError('startLine must be a positive safe integer (>= 1)')
    }
    if (!Number.isSafeInteger(input.endLine) || input.endLine < input.startLine) {
      throw new RangeError('endLine must be a safe integer >= startLine')
    }

    const current = this.getSessionDiff(session.sessionId)
    const diffIdentity = input.diffIdentity?.trim() || current.diffIdentity
    if (current.diffIdentity !== diffIdentity || !current.files.some(f => f.path === filePath)) {
      throw new StaleDiffError('Refresh the diff before adding this note')
    }
    const worktreeId = input.worktreeId?.trim() || session.worktreePath || session.cwd

    return this.store.createDiffNote({
      noteId: input.noteId,
      runId: session.runId,
      sessionId: session.sessionId,
      worktreeId,
      filePath,
      startLine: input.startLine,
      endLine: input.endLine,
      body,
      diffIdentity,
      nowMs: input.nowMs ?? this.nowMs(),
    })
  }

  listDiffNotes(sessionId: string, opts?: { status?: DiffNoteStatus }): DiffNote[] {
    return this.store.listDiffNotes(sessionId, opts)
  }

  resolveDiffNote(noteId: string): DiffNote | null {
    return this.store.resolveDiffNote(noteId)
  }

  async sendDiffNotesToAgent(
    sessionId: string,
    steerFn: SteerSessionFn,
    opts: { noteIds?: readonly string[]; nowMs?: number } = {},
  ): Promise<SendDiffNotesResult> {
    const allPending = this.store.listDiffNotes(sessionId, { status: 'pending' })
    const filterSet = opts.noteIds ? new Set(opts.noteIds) : null
    const snapshotNotes = filterSet ? allPending.filter(n => filterSet.has(n.noteId)) : allPending
    if (snapshotNotes.length === 0) {
      return { sentCount: 0, noteIds: [], prompt: '' }
    }

    const current = this.getSessionDiff(sessionId)
    if (snapshotNotes.some(note => note.diffIdentity !== current.diffIdentity)) {
      throw new StaleDiffError('Review the changed diff and re-anchor the earlier notes')
    }
    const snapshotIds = snapshotNotes.map(n => n.noteId)
    const prompt = formatDiffNotesPrompt(snapshotNotes)

    await steerFn(sessionId, prompt)

    const sentAt = opts.nowMs ?? this.nowMs()
    const sentCount = this.store.markDiffNotesSent(snapshotIds, sentAt)
    return {
      sentCount,
      noteIds: snapshotIds,
      prompt,
    }
  }

  verifyPushSnapshot(
    worktreePath: string,
    expectedHeadSha: string,
    expectedBranch?: string,
    opts: { requireClean?: boolean } = {},
  ): PushSnapshotVerification {
    const absPath = resolve(worktreePath)
    let currentHeadSha = ''
    let currentBranch = ''
    let dirtyFiles: string[] = []

    try {
      currentHeadSha = runIsolatedGit(absPath, ['rev-parse', 'HEAD']).trim()
      currentBranch = runIsolatedGit(absPath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()
      const porcelain = runIsolatedGit(absPath, ['status', '--porcelain=v1'])
      dirtyFiles = porcelain
        .split(/\r?\n/u)
        .map(l => l.trimEnd())
        .filter(Boolean)
    } catch (err) {
      return {
        ok: false,
        worktreePath: absPath,
        expectedHeadSha,
        currentHeadSha,
        expectedBranch: expectedBranch ?? null,
        currentBranch,
        isDirty: false,
        dirtyFiles: [],
        reason: 'git_error',
        detail: err instanceof Error ? err.message : String(err),
      }
    }

    const isDirty = dirtyFiles.length > 0
    if (currentHeadSha !== expectedHeadSha) {
      return {
        ok: false,
        worktreePath: absPath,
        expectedHeadSha,
        currentHeadSha,
        expectedBranch: expectedBranch ?? null,
        currentBranch,
        isDirty,
        dirtyFiles,
        reason: 'head_sha_drifted',
        detail: `HEAD drifted: expected ${expectedHeadSha}, got ${currentHeadSha}`,
      }
    }
    if (expectedBranch !== undefined && currentBranch !== expectedBranch) {
      return {
        ok: false,
        worktreePath: absPath,
        expectedHeadSha,
        currentHeadSha,
        expectedBranch,
        currentBranch,
        isDirty,
        dirtyFiles,
        reason: 'branch_drifted',
        detail: `Branch drifted: expected '${expectedBranch}', got '${currentBranch}'`,
      }
    }
    if (opts.requireClean && isDirty) {
      return {
        ok: false,
        worktreePath: absPath,
        expectedHeadSha,
        currentHeadSha,
        expectedBranch: expectedBranch ?? null,
        currentBranch,
        isDirty,
        dirtyFiles,
        reason: 'dirty_worktree',
        detail: `Worktree has ${dirtyFiles.length} uncommitted changes`,
      }
    }

    return {
      ok: true,
      worktreePath: absPath,
      expectedHeadSha,
      currentHeadSha,
      expectedBranch: expectedBranch ?? null,
      currentBranch,
      isDirty,
      dirtyFiles,
    }
  }
}
