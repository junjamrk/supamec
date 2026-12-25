import type { StyleLearningHistory } from './curator/style-learner.ts'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  assertContainedPath, publicBrainPath, readBrainFile,
  brainGitDirectory,
  AsyncMutex,
  atomicWriteFileSync,
  computeRelativeDepth,
  defaultSystemBlockContent,
  detectL4OrSecretLeak,
  extractOwnerLockedBlocks,
  formatRakazoTeachingError,
  MEMFS_LIMITS,
  memfsGitEnv,
  MemfsPreCommitError,
  PRIVATE_SYSTEM_FILES,
  READONLY_SYSTEM_FILES,
  renderGitPreCommitHook,
  runMemfsGit,
  shannonEntropy,
  validateMemfsWrite,
  BrainGitLocks,
  WORK_SYSTEM_FILES,
  type MemfsValidateInput,
  type MemfsValidationViolation,
  type MemfsWriterKind,
} from './memfs-guards.ts'
import type { BrainKind } from './trust.ts'

export {
  assertContainedPath,
  AsyncMutex,
  atomicWriteFileSync,
  computeRelativeDepth,
  detectL4OrSecretLeak,
  extractOwnerLockedBlocks,
  formatRakazoTeachingError,
  MEMFS_LIMITS,
  memfsGitEnv,
  MemfsPreCommitError,
  PRIVATE_SYSTEM_FILES,
  READONLY_SYSTEM_FILES,
  runMemfsGit,
  shannonEntropy,
  validateMemfsWrite,
  BrainGitLocks,
  WORK_SYSTEM_FILES,
  type MemfsValidateInput,
  type MemfsValidationViolation,
  type MemfsWriterKind,
}

interface MemfsCommitInput {
  brain: BrainKind
  relPath: string
  content: string
  writer?: MemfsWriterKind
  commitMessage?: string
}

/**
 * Physical Git-backed Dual MemFS manager (`private-brain/` L4 & `work-brain/` <= L2).
 */
export class MemFS {
  readonly styleLearningHistory: StyleLearningHistory
  readonly baseDir: string
  readonly privateBrainDir: string
  readonly workBrainDir: string
  private readonly initializedBrains = new Set<BrainKind>()

  readonly gitLocks: BrainGitLocks
  private readonly versionPages: boolean

  constructor(baseDir?: string, gitLocks = new BrainGitLocks(), history: StyleLearningHistory = new Map(), versionPages = true) {
    this.versionPages = versionPages
    this.styleLearningHistory = history
    this.gitLocks = gitLocks
    this.baseDir = resolve(baseDir ?? join(homedir(), '.mec', 'brains'))
    this.privateBrainDir = join(this.baseDir, 'private-brain')
    this.workBrainDir = join(this.baseDir, 'work-brain')
  }

  repoDirFor(brain: BrainKind): string {
    return brain === 'private' ? this.privateBrainDir : this.workBrainDir
  }

  ensureInitialized(brain: BrainKind): void {
    const repoDir = this.repoDirFor(brain)
    if (
      this.initializedBrains.has(brain)
      && existsSync(join(repoDir, '.git'))
      && existsSync(join(repoDir, 'MEMORY.md'))
    ) {
      return
    }
    this.gitLocks.runSync(repoDir, () => this.initialize(brain, repoDir))
  }

  private initialize(brain: BrainKind, repoDir: string): void {
    mkdirSync(repoDir, { recursive: true, mode: brain === 'private' ? 0o700 : 0o755 })
    const gitDir = brainGitDirectory(repoDir)
    const newRepository = !existsSync(join(repoDir, '.git'))
    if (newRepository) {
      try {
        runMemfsGit(repoDir, ['init', '-b', 'main'])
      } catch {
        runMemfsGit(repoDir, ['init'])
        runMemfsGit(repoDir, ['checkout', '-B', 'main'])
      }
    }
    let identity = ''
    try { identity = runMemfsGit(repoDir, ['config', '--get-regexp', '^user[.](name|email)$']) } catch { /* no Git identity configured */ }
    if (!/^user\.name\s+\S/m.test(identity)) runMemfsGit(repoDir, ['config', 'user.name', 'SupaMec Local Agent'])
    if (!/^user\.email\s+\S/m.test(identity)) runMemfsGit(repoDir, ['config', 'user.email', 'agent@local.mec'])

    const hooksDir = join(gitDir, 'hooks')
    mkdirSync(hooksDir, { recursive: true })
    const hookPath = join(hooksDir, 'pre-commit')
    if (!existsSync(hookPath)) {
      writeFileSync(hookPath, renderGitPreCommitHook(brain), { encoding: 'utf8', mode: 0o755 })
    }

    const createdFiles: string[] = []
    if (newRepository && !existsSync(join(repoDir, '.gitignore'))) {
      writeFileSync(join(repoDir, '.gitignore'), 'index/\n', 'utf8')
      createdFiles.push('.gitignore')
    }
    const systemDir = join(repoDir, 'system')
    mkdirSync(systemDir, { recursive: true })

    const sysFiles = brain === 'private' ? [...PRIVATE_SYSTEM_FILES, 'system/style-playbook.md'] : WORK_SYSTEM_FILES
    for (const rel of sysFiles) {
      const full = join(repoDir, rel)
      if (!existsSync(full)) {
        writeFileSync(full, defaultSystemBlockContent(brain, rel), 'utf8')
        createdFiles.push(rel)
      }
    }

    const soulPath = join(repoDir, 'SOUL.md')
    if (!existsSync(soulPath)) {
      const legacySoul = brain === 'private'
        ? '# SOUL (Private Brain)\n\n- Scope: L3/L4 personal preferences, private notes, high-sensitivity memory.\n'
        : '# SOUL (Work Brain)\n\n- Scope: <= L2 work projects, technical decisions, people directory (open_id), code anchors.\n'
      writeFileSync(soulPath, legacySoul, 'utf8')
      createdFiles.push('SOUL.md')
    }

    const memoryPath = join(repoDir, 'MEMORY.md')
    if (!existsSync(memoryPath)) {
      writeFileSync(
        memoryPath,
        `# MEMORY (${brain === 'private' ? 'Private Brain' : 'Work Brain'})\n\nProgressive disclosure index. Follow \`[[wikilinks]]\` to inspect full dual-zone pages.\n\n## Pages\n_No pages indexed yet._\n`,
        'utf8',
      )
      createdFiles.push('MEMORY.md')
    }

    const archivePath = join(repoDir, 'ARCHIVE.md')
    if (!existsSync(archivePath)) {
      writeFileSync(
        archivePath,
        `# ARCHIVE (${brain === 'private' ? 'Private Brain' : 'Work Brain'})\n\nExpired entries archived automatically after their \`until\` date passes.\n`,
        'utf8',
      )
      createdFiles.push('ARCHIVE.md')
    }

    mkdirSync(join(repoDir, 'pages'), { recursive: true })
    if (brain === 'work') {
      mkdirSync(join(repoDir, 'people'), { recursive: true })
    }

    let hasHead = false
    if (!newRepository) {
      try { hasHead = Boolean(runMemfsGit(repoDir, ['rev-parse', '--verify', 'HEAD'])) } catch { /* empty repository */ }
    }
    if (this.versionPages && !hasHead && createdFiles.length > 0) {
      runMemfsGit(repoDir, ['add', ...createdFiles])
      runMemfsGit(repoDir, ['commit', '-m', `chore(memfs): initialize ${brain}-brain`])
    }
    this.initializedBrains.add(brain)
  }

  writeAndCommit(input: MemfsCommitInput): { filePath: string; commitSha: string } {
    return this.gitLocks.runSync(this.repoDirFor(input.brain), () => this.commitFile(input))
  }

  private commitFile(input: MemfsCommitInput): { filePath: string; commitSha: string } {
    this.ensureInitialized(input.brain)
    const repoDir = this.repoDirFor(input.brain)
    const relPath = input.relPath.replace(/\\/g, '/').replace(/^\/+/u, '')
    if (!relPath || relPath.includes('..') || relPath.startsWith('.')) {
      throw new Error(`Invalid MemFS relative path: '${input.relPath}'`)
    }
    const filePath = publicBrainPath(repoDir, join(repoDir, relPath))
    const previousContent = existsSync(filePath) ? readFileSync(filePath, 'utf8') : null

    const violations = validateMemfsWrite({
      brain: input.brain,
      repoDir,
      relPath,
      nextContent: input.content,
      previousContent,
      writer: input.writer ?? 'owner',
    })
    if (violations.length > 0) {
      throw new MemfsPreCommitError(violations)
    }

    atomicWriteFileSync(filePath, input.content)
    if (!this.versionPages) return { filePath, commitSha: '' }
    runMemfsGit(repoDir, ['add', relPath])
    const status = runMemfsGit(repoDir, ['status', '--porcelain'])
    if (status.length > 0) {
      runMemfsGit(repoDir, ['commit', '-m', input.commitMessage?.trim() || `memfs(${input.brain}): update ${relPath}`])
    }
    const commitSha = runMemfsGit(repoDir, ['rev-parse', 'HEAD'])
    return { filePath, commitSha }
  }

  readFile(brain: BrainKind, relPath: string): string | null {
    const repoDir = this.repoDirFor(brain)
    const cleanRel = relPath.replace(/\\/g, '/').replace(/^\/+/u, '')
    if (!cleanRel || cleanRel.includes('..') || /^(?:\.\/)*(?:\.git|index)(?:\/|$)/iu.test(cleanRel)) return null
    const path = join(repoDir, cleanRel)
    const content = readBrainFile(repoDir, path)
    if (content === null && existsSync(path)) assertContainedPath(repoDir, path)
    return content
  }

  readCoreMemory(brain: BrainKind, opts: { maxChars?: number; excludeFiles?: readonly string[]; includeStylePlaybook?: boolean } = {}): {
    content: string
    totalChars: number
    truncated: boolean
    files: string[]
  } {
    this.ensureInitialized(brain)
    const repoDir = this.repoDirFor(brain)
    const maxChars = Math.max(200, Math.min(MEMFS_LIMITS.maxCoreMemoryChars, opts.maxChars ?? MEMFS_LIMITS.defaultInjectedCoreChars))
    const excluded = new Set(opts.excludeFiles ?? [])
    if (!opts.includeStylePlaybook) excluded.add('system/style-playbook.md')
    const systemDir = join(repoDir, 'system')
    const priorityOrder = brain === 'private' ? [...PRIVATE_SYSTEM_FILES] : [...WORK_SYSTEM_FILES]
    const extraFiles: string[] = []
    if (existsSync(systemDir)) {
      for (const entry of readdirSync(systemDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue
        const rel = `system/${entry.name}`
        if (!priorityOrder.includes(rel as never)) extraFiles.push(rel)
      }
    }
    extraFiles.sort()

    const ordered = [...priorityOrder, ...extraFiles].filter(rel => !excluded.has(rel))
    const chunks: string[] = []
    const files: string[] = []
    let totalChars = 0
    for (const rel of ordered) {
      const text = this.readFile(brain, rel)?.trim()
      if (!text) continue
      files.push(rel)
      const block = `### ${rel}\n${text}`
      totalChars += block.length
      chunks.push(block)
    }
    const joined = chunks.join('\n\n')
    if (joined.length <= maxChars) {
      return { content: joined, totalChars, truncated: false, files }
    }
    return {
      content: `${joined.slice(0, Math.max(0, maxChars - 16))}\n...[truncated]`,
      totalChars,
      truncated: true,
      files,
    }
  }
}
