import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { DiffNote, DiffNoteStatus } from './schema.ts'
import type { HarnessStore } from './store.ts'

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

export class DiffService {
  private readonly store: HarnessStore
  private readonly nowMs: () => number

  constructor(opts: { store: HarnessStore; nowMs?: () => number }) {
    this.store = opts.store
    this.nowMs = opts.nowMs ?? (() => Date.now())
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
    const nameStatusRaw = runIsolatedGit(worktreePath, ['diff', '--name-status', baseSha])
    for (const line of nameStatusRaw.split(/\r?\n/u)) {
      if (!line.trim()) continue
      const parts = line.split('\t')
      const code = parts[0] ?? 'M'
      const status = mapGitStatusCode(code)
      if (status === 'renamed' && parts.length >= 3) {
        const oldPath = parts[1]!
        const newPath = parts[2]!
        filesMap.set(newPath, { path: newPath, oldPath, status, additions: 0, deletions: 0 })
      } else if (parts[1]) {
        const filePath = parts[1]
        filesMap.set(filePath, { path: filePath, status, additions: 0, deletions: 0 })
      }
    }

    const numstatRaw = runIsolatedGit(worktreePath, ['diff', '--numstat', baseSha])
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

    // Include untracked files in diff and file stats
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
    const filePath = input.filePath.trim()
    if (!filePath) {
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

    const diffIdentity = input.diffIdentity?.trim() || this.getSessionDiff(session.sessionId).diffIdentity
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
