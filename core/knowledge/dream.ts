import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import type { Store } from '../storage/store.ts'
import type { KbDreamRunRecord, KbDreamTriggerKind } from '../storage/super-agent.ts'
import {
  DualBrainKB,
  normalizePageSlug,
  parseDualZonePage,
  renderDualZonePage,
  runGit,
} from './dual-brain.ts'
import type { BrainKind, SensitivityLevel } from './trust.ts'

export interface DreamPageConsolidation {
  slug: string
  title?: string
  compiledTruth?: string
  timelineEntry?: string
  appendTimeline?: boolean
  wikilinks?: readonly string[]
  sensitivity?: SensitivityLevel
  sourceRef?: string
}

export interface DreamEvalContext {
  phase: 'before' | 'after'
  brain: BrainKind
  repoDir: string
  baseSha: string
  headSha?: string
  dualBrain: DualBrainKB
}

export type DreamEvalRunner = (
  ctx: DreamEvalContext,
) => Promise<number | { score: number }> | number | { score: number }

export interface DreamConsolidateContext {
  brain: BrainKind
  worktreePath: string
  env: { readonly AIU_NETWORK_DISABLED: '1', readonly NO_PROXY: '*' }
  writeWorktreePage: (page: DreamPageConsolidation) => string
}

export interface RunDreamInput {
  owner: string
  triggerKind: KbDreamTriggerKind
  brain?: BrainKind
  consolidations?: readonly DreamPageConsolidation[]
  consolidate?: (ctx: DreamConsolidateContext) => Promise<void> | void
  evalRunner?: DreamEvalRunner
  nowMs?: number
}

export interface RunDreamResult {
  skipped: boolean
  reason?: 'memory_paused' | 'no_changes'
  run?: KbDreamRunRecord
  briefLine?: string
}

export interface DreamDiffResult {
  dreamId: string
  brain: BrainKind
  status: KbDreamRunRecord['status']
  pagesUpdated: number
  baseSha: string
  headSha: string | null
  diffSummary: string
  filesChanged: string[]
  diff: string
}

export interface RevertDreamResult {
  run: KbDreamRunRecord
  revertCommitSha: string
  regressionSamplePath: string
}

export function formatDreamBriefSummary(run: Pick<KbDreamRunRecord, 'pagesUpdated'>): string {
  return `昨晚自动更新了 ${run.pagesUpdated} 页，查看 diff / 一键撤销 (git revert)`
}

function inferBrainFromBranch(branchName: string): BrainKind {
  if (branchName.startsWith('dream/private/')) return 'private'
  return 'work'
}

function normalizeEvalScore(raw: number | { score: number }): number {
  return typeof raw === 'number' ? raw : raw.score
}

function refreshWorktreeMemoryIndex(worktreeDir: string, brain: BrainKind): void {
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const rel = relative(worktreeDir, full).replace(/\\/g, '/')
        if (rel === 'MEMORY.md' || rel === 'SOUL.md') continue
        files.push(full)
      }
    }
  }
  walk(worktreeDir)
  files.sort()

  const entries: string[] = []
  for (const fullPath of files) {
    const rel = relative(worktreeDir, fullPath).replace(/\\/g, '/')
    const slug = rel.replace(/\.md$/iu, '')
    const raw = readFileSync(fullPath, 'utf8')
    const parsed = parseDualZonePage(raw, { slug, brain, mtimeMs: statSync(fullPath).mtimeMs })
    const snippet = parsed.compiledTruth.replace(/\s+/g, ' ').trim().slice(0, 120)
    entries.push(`- [[${parsed.slug}]] — **${parsed.title}** (${parsed.trustTag}, ${parsed.sensitivity})${snippet ? `: ${snippet}` : ''}`)
  }

  const content = [
    `# MEMORY (${brain === 'private' ? 'Private Brain' : 'Work Brain'})`,
    '',
    'Progressive disclosure index. Follow `[[wikilinks]]` to inspect full dual-zone pages.',
    '',
    '## Pages',
    ...(entries.length > 0 ? entries : ['_No pages indexed yet._']),
    '',
  ].join('\n')
  writeFileSync(join(worktreeDir, 'MEMORY.md'), content, 'utf8')
}

async function withNetworkDisabledEnv<T>(work: () => Promise<T> | T): Promise<T> {
  const prevDisabled = process.env.AIU_NETWORK_DISABLED
  const prevNoProxy = process.env.NO_PROXY
  process.env.AIU_NETWORK_DISABLED = '1'
  process.env.NO_PROXY = '*'
  try {
    return await work()
  } finally {
    if (prevDisabled === undefined) delete process.env.AIU_NETWORK_DISABLED
    else process.env.AIU_NETWORK_DISABLED = prevDisabled
    if (prevNoProxy === undefined) delete process.env.NO_PROXY
    else process.env.NO_PROXY = prevNoProxy
  }
}

export class DreamEngine {
  private readonly store: Store
  private readonly dualBrain: DualBrainKB
  private readonly nowMs: () => number
  private readonly regressionDir: string

  constructor(options: {
    store: Store
    dualBrain: DualBrainKB
    nowMs?: () => number
    regressionDir?: string
  }) {
    this.store = options.store
    this.dualBrain = options.dualBrain
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.regressionDir = options.regressionDir ?? join(this.dualBrain.baseDir, 'dream-regressions')
  }

  async runDream(input: RunDreamInput): Promise<RunDreamResult> {
    const pause = this.store.superAgent.isMemoryPaused(input.owner)
    if (pause.paused) {
      return { skipped: true, reason: 'memory_paused' }
    }

    await this.dualBrain.init()
    const brain: BrainKind = input.brain ?? 'work'
    const repoDir = this.dualBrain.repoDirFor(brain)
    const now = input.nowMs ?? this.nowMs()
    const nowIso = new Date(now).toISOString()

    const dreamId = `dream_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const branchName = `dream/${brain}/${dreamId}`
    const baseSha = this.dualBrain.getHeadSha(brain)
    const mainBranch = this.dualBrain.getCurrentBranch(brain)
    const worktreesRoot = join(this.dualBrain.baseDir, 'dream-worktrees')
    mkdirSync(worktreesRoot, { recursive: true })
    const worktreePath = join(worktreesRoot, dreamId)

    const evalScoreBefore = input.evalRunner
      ? normalizeEvalScore(await input.evalRunner({
          phase: 'before',
          brain,
          repoDir,
          baseSha,
          dualBrain: this.dualBrain,
        }))
      : null

    let inserted = this.store.superAgent.insertDreamRun({
      dreamId,
      owner: input.owner,
      triggerKind: input.triggerKind,
      branchName,
      baseSha,
      worktreePath,
      status: 'running',
      evalScoreBefore,
      createdAt: now,
    })

    const cleanupWorktree = () => {
      try {
        if (existsSync(worktreePath)) {
          runGit(repoDir, ['worktree', 'remove', '--force', worktreePath])
        }
      } catch {
        rmSync(worktreePath, { recursive: true, force: true })
        try {
          runGit(repoDir, ['worktree', 'prune'])
        } catch {
          // ignore
        }
      }
      try {
        runGit(repoDir, ['branch', '-D', branchName])
      } catch {
        // ignore
      }
    }

    try {
      runGit(repoDir, ['worktree', 'add', '-b', branchName, worktreePath, baseSha])

      const writeWorktreePage = (page: DreamPageConsolidation): string => {
        const slug = normalizePageSlug(page.slug)
        const defaultSens: SensitivityLevel = brain === 'private' ? 'l4' : 'normal'
        const sensitivity = page.sensitivity ?? defaultSens
        if (brain === 'work' && sensitivity === 'l4') {
          throw new Error('Loophole 6 blocked: dream cannot write L4 page into work-brain/')
        }
        const relPath = `${slug}.md`
        const targetFile = join(worktreePath, relPath)
        mkdirSync(dirname(targetFile), { recursive: true })

        const existing = existsSync(targetFile)
          ? parseDualZonePage(readFileSync(targetFile, 'utf8'), { slug, brain, mtimeMs: now })
          : null

        const title = (page.title ?? existing?.title ?? slug.split('/').at(-1) ?? slug).trim()
        const compiledTruth = page.compiledTruth !== undefined
          ? page.compiledTruth.trim()
          : (existing?.compiledTruth ?? '')

        let timeline = existing?.timeline ?? ''
        if (page.timelineEntry && page.timelineEntry.trim()) {
          const entryLine = `- ${nowIso} | [dream:${dreamId}] ${page.timelineEntry.trim()}`
          timeline = page.appendTimeline !== false && timeline.trim()
            ? `${timeline.trim()}\n${entryLine}`
            : entryLine
        }

        const wikilinks = [
          ...new Set([
            ...(existing?.wikilinks ?? []),
            ...(page.wikilinks ?? []),
          ].map(w => w.trim()).filter(Boolean)),
        ]

        const rendered = renderDualZonePage({
          slug,
          title,
          brain,
          trustTag: 'agent_dreamed',
          sensitivity,
          sourceRef: page.sourceRef ?? existing?.sourceRef ?? `dream:${dreamId}`,
          updatedAtIso: nowIso,
          compiledTruth,
          timeline,
          wikilinks,
          extraFrontmatter: existing?.frontmatter,
        })
        writeFileSync(targetFile, rendered, 'utf8')
        return targetFile
      }

      await withNetworkDisabledEnv(async () => {
        for (const page of input.consolidations ?? []) {
          writeWorktreePage(page)
        }
        if (input.consolidate) {
          await input.consolidate({
            brain,
            worktreePath,
            env: { AIU_NETWORK_DISABLED: '1', NO_PROXY: '*' },
            writeWorktreePage,
          })
        }
      })

      refreshWorktreeMemoryIndex(worktreePath, brain)
      runGit(worktreePath, ['add', '-A'])
      const statusOut = runGit(worktreePath, ['status', '--porcelain'])
      if (!statusOut) {
        inserted = this.store.superAgent.updateDreamRun(input.owner, dreamId, {
          headSha: baseSha,
          status: 'committed',
          pagesUpdated: 0,
          diffSummary: 'No changes',
          filesChanged: [],
        })!
        cleanupWorktree()
        return { skipped: true, reason: 'no_changes', run: inserted }
      }

      runGit(worktreePath, ['commit', '-m', `dream(${brain}): ${input.triggerKind} consolidation (${dreamId})`])
      const dreamSha = runGit(worktreePath, ['rev-parse', 'HEAD'])

      // Clean up worktree before merging branch into mainBranch in repoDir
      runGit(repoDir, ['worktree', 'remove', '--force', worktreePath])
      const checkedOutBranch = this.dualBrain.getCurrentBranch(brain)
      if (checkedOutBranch !== mainBranch) {
        runGit(repoDir, ['checkout', mainBranch])
      }
      runGit(repoDir, ['merge', '--no-edit', branchName])
      const headSha = runGit(repoDir, ['rev-parse', 'HEAD']) || dreamSha
      try {
        runGit(repoDir, ['branch', '-D', branchName])
      } catch {
        // ignore
      }

      const rawFiles = runGit(repoDir, ['diff', '--name-only', baseSha, headSha])
        .split(/\r?\n/u)
        .map(s => s.trim())
        .filter(Boolean)
      const pagesUpdated = rawFiles.filter(f => f !== 'MEMORY.md' && f !== 'SOUL.md' && f.endsWith('.md')).length
      const diffSummary = runGit(repoDir, ['diff', '--stat', baseSha, headSha])

      await this.dualBrain.reindexBrain(brain)

      let evalScoreAfter: number | null = null
      let finalStatus: KbDreamRunRecord['status'] = 'committed'
      let revertedAt: number | null = null

      if (input.evalRunner) {
        evalScoreAfter = normalizeEvalScore(await input.evalRunner({
          phase: 'after',
          brain,
          repoDir,
          baseSha,
          headSha,
          dualBrain: this.dualBrain,
        }))
        if (evalScoreBefore !== null && evalScoreAfter < evalScoreBefore) {
          runGit(repoDir, ['revert', '--no-edit', headSha])
          await this.dualBrain.reindexBrain(brain)
          finalStatus = 'auto_reverted'
          revertedAt = this.nowMs()
        }
      }

      inserted = this.store.superAgent.updateDreamRun(input.owner, dreamId, {
        headSha,
        status: finalStatus,
        pagesUpdated,
        diffSummary,
        filesChanged: rawFiles,
        evalScoreBefore,
        evalScoreAfter,
        revertedAt,
      })!

      return {
        skipped: false,
        run: inserted,
        briefLine: formatDreamBriefSummary(inserted),
      }
    } catch (error) {
      cleanupWorktree()
      this.store.superAgent.updateDreamRun(input.owner, dreamId, {
        status: 'failed',
        diffSummary: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

  getDreamDiff(owner: string, dreamId: string): DreamDiffResult {
    const run = this.store.superAgent.getDreamRun(owner, dreamId)
    if (!run) {
      throw new Error(`Dream run not found: ${dreamId}`)
    }
    const brain = inferBrainFromBranch(run.branchName)
    const repoDir = this.dualBrain.repoDirFor(brain)
    const diff = run.headSha && run.headSha !== run.baseSha
      ? runGit(repoDir, ['diff', run.baseSha, run.headSha])
      : ''
    return {
      dreamId: run.dreamId,
      brain,
      status: run.status,
      pagesUpdated: run.pagesUpdated,
      baseSha: run.baseSha,
      headSha: run.headSha,
      diffSummary: run.diffSummary,
      filesChanged: run.filesChanged,
      diff,
    }
  }

  /**
   * Owner 1-click revert: runs `git revert --no-edit <headSha>`, marks `manual_reverted`,
   * re-syncs the isolated brain index, and generates a regression eval sample file.
   */
  async revertDreamRun(
    owner: string,
    dreamId: string,
    opts: { reason?: string, nowMs?: number } = {},
  ): Promise<RevertDreamResult> {
    const run = this.store.superAgent.getDreamRun(owner, dreamId)
    if (!run) {
      throw new Error(`Dream run not found: ${dreamId}`)
    }
    if (!run.headSha || run.headSha === run.baseSha) {
      throw new Error(`Dream run '${dreamId}' has no commit to revert`)
    }

    const brain = inferBrainFromBranch(run.branchName)
    const repoDir = this.dualBrain.repoDirFor(brain)
    const now = opts.nowMs ?? this.nowMs()

    let revertCommitSha = run.headSha
    let diffText = ''
    try {
      diffText = runGit(repoDir, ['diff', run.baseSha, run.headSha])
    } catch {
      diffText = run.diffSummary
    }

    if (run.status !== 'manual_reverted' && run.status !== 'auto_reverted') {
      runGit(repoDir, ['revert', '--no-edit', run.headSha])
      revertCommitSha = runGit(repoDir, ['rev-parse', 'HEAD'])
      await this.dualBrain.reindexBrain(brain)
    }

    mkdirSync(this.regressionDir, { recursive: true })
    const samplePath = join(this.regressionDir, `${run.dreamId}.json`)
    const samplePayload = {
      sampleId: `reg_${run.dreamId}`,
      dreamId: run.dreamId,
      owner: run.owner,
      brain,
      triggerKind: run.triggerKind,
      baseSha: run.baseSha,
      revertedCommitSha: run.headSha,
      revertCommitSha,
      filesChanged: run.filesChanged,
      diffSummary: run.diffSummary,
      diff: diffText,
      reason: opts.reason?.trim() || 'owner_one_click_revert',
      evalScoreBefore: run.evalScoreBefore,
      evalScoreAfter: run.evalScoreAfter,
      revertedAt: new Date(now).toISOString(),
      expectedBehavior: 'must_not_reintroduce_reverted_consolidation',
    }
    writeFileSync(samplePath, `${JSON.stringify(samplePayload, null, 2)}\n`, 'utf8')

    const updated = this.store.superAgent.updateDreamRun(owner, dreamId, {
      status: 'manual_reverted',
      regressionSamplePath: samplePath,
      revertedAt: now,
    })!

    return {
      run: updated,
      revertCommitSha,
      regressionSamplePath: samplePath,
    }
  }
}
