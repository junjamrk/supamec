import { prepareWorkspaceRoot } from './worktree-migration.ts'
import { existsSync, mkdirSync, readFileSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { AgentSpecSyncReport, AgentSpecSyncService } from '../harness/spec-sync.ts'
import type { SkillLoader, SkillSummary } from '../skills/loader.ts'

export interface WorkspaceChangeEvent {
  readonly previousRoot: string | null
  readonly activeWorkspaceRoot: string | null
  readonly reason: string
  readonly changedAt: number
}

export type WorkspaceChangeListener = (event: WorkspaceChangeEvent) => Promise<void> | void

export interface WorkspaceSnapshot {
  readonly activeWorkspaceRoot: string | null
  readonly agentsDir: string | null
  readonly skillsDir: string | null
  readonly updatedAt: number | null
  readonly watchersActive: number
}

export interface WorkspaceSwitchResult extends WorkspaceSnapshot {
  readonly ok: true
  readonly previousRoot: string | null
  readonly agentSpecReport: AgentSpecSyncReport | null
  readonly skillsCount: number
  readonly hooksNotified: number
}

export interface WorkspaceWorktreeTarget {
  setActiveWorkspaceRoot(root: string | null): unknown
}

export interface WorkspaceContextManagerOptions {
  readonly initialWorkspaceRoot?: string | null
  readonly stateFilePath?: string
  readonly specSync?: AgentSpecSyncService
  readonly skillLoader?: SkillLoader
  readonly worktreeManager?: WorkspaceWorktreeTarget
  readonly onWorkspaceChange?: WorkspaceChangeListener
  readonly onError?: (error: unknown) => void
  readonly debounceMs?: number
  readonly nowMs?: () => number
}

export class WorkspaceContextManager {
  private activeRoot: string | null = null
  private updatedAt: number | null = null
  private readonly stateFilePath?: string
  private specSync?: AgentSpecSyncService
  private skillLoader?: SkillLoader
  private worktreeManager?: WorkspaceWorktreeTarget
  private readonly listeners = new Set<WorkspaceChangeListener>()
  private readonly onError?: (error: unknown) => void
  private readonly debounceMs: number
  private readonly nowMs: () => number
  private watchers: FSWatcher[] = []
  private debounceTimers = new Map<string, NodeJS.Timeout>()
  private closed = false

  constructor(options: WorkspaceContextManagerOptions = {}) {
    this.stateFilePath = options.stateFilePath ? resolve(options.stateFilePath) : undefined
    this.specSync = options.specSync
    this.skillLoader = options.skillLoader
    this.worktreeManager = options.worktreeManager
    if (options.onWorkspaceChange) this.listeners.add(options.onWorkspaceChange)
    this.onError = options.onError
    this.debounceMs = Math.max(15, Math.floor(options.debounceMs ?? 60))
    this.nowMs = options.nowMs ?? (() => Date.now())

    const persistedRoot = this.loadPersistedRoot()
    const initialRoot = options.initialWorkspaceRoot ?? persistedRoot
    const seedRoot = initialRoot ? prepareWorkspaceRoot(initialRoot) : null
    if (seedRoot && existsSync(seedRoot)) {
      this.activeRoot = seedRoot
      this.updatedAt = this.nowMs()
      this.worktreeManager?.setActiveWorkspaceRoot(this.activeRoot)
      this.refreshWatchers()
    }
  }

  bindRuntime(deps: {
    specSync?: AgentSpecSyncService
    skillLoader?: SkillLoader
    worktreeManager?: WorkspaceWorktreeTarget
  }): void {
    if (deps.specSync) this.specSync = deps.specSync
    if (deps.skillLoader) this.skillLoader = deps.skillLoader
    if (deps.worktreeManager) this.worktreeManager = deps.worktreeManager
    if (this.activeRoot) {
      this.worktreeManager?.setActiveWorkspaceRoot(this.activeRoot)
    }
  }

  onWorkspaceChange(listener: WorkspaceChangeListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getActiveWorkspace(): WorkspaceSnapshot {
    return {
      activeWorkspaceRoot: this.activeRoot,
      agentsDir: this.activeRoot ? join(this.activeRoot, '.mec', 'agents') : null,
      skillsDir: this.activeRoot ? join(this.activeRoot, '.mec', 'skills') : null,
      updatedAt: this.updatedAt,
      watchersActive: this.watchers.length,
    }
  }

  getActiveWorkspaceRoot(): string | null {
    return this.activeRoot
  }

  async setActiveWorkspace(
    workspaceRoot: string | null,
    opts: { reason?: string } = {},
  ): Promise<WorkspaceSwitchResult> {
    const previousRoot = this.activeRoot
    let nextRoot: string | null = null
    if (workspaceRoot !== null && workspaceRoot.trim().length > 0) {
      const candidate = prepareWorkspaceRoot(workspaceRoot.trim())
      if (!existsSync(candidate)) {
        throw new Error(`Workspace path does not exist: ${candidate}`)
      }
      const st = statSync(candidate)
      if (!st.isDirectory()) {
        throw new Error(`Workspace path is not a directory: ${candidate}`)
      }
      nextRoot = candidate
    }

    this.worktreeManager?.setActiveWorkspaceRoot(nextRoot)
    this.activeRoot = nextRoot
    this.updatedAt = this.nowMs()
    this.persistRoot(nextRoot)

    const agentSpecReport = this.specSync ? this.specSync.setWorkspaceDir(nextRoot) : null
    const skills: SkillSummary[] = this.skillLoader ? this.skillLoader.setWorkspaceDir(nextRoot) : []

    this.refreshWatchers()

    const event: WorkspaceChangeEvent = {
      previousRoot,
      activeWorkspaceRoot: nextRoot,
      reason: opts.reason?.trim() || 'api_put_active_workspace',
      changedAt: this.updatedAt,
    }
    let hooksNotified = 0
    const results = await Promise.allSettled(
      [...this.listeners].map(async (listener) => {
        await listener(event)
      }),
    )
    for (const r of results) {
      if (r.status === 'fulfilled') hooksNotified += 1
      else this.onError?.(r.reason)
    }

    return {
      ok: true,
      previousRoot,
      ...this.getActiveWorkspace(),
      agentSpecReport,
      skillsCount: skills.length,
      hooksNotified,
    }
  }

  reloadActiveContext(): { agentSpecReport: AgentSpecSyncReport | null; skillsCount: number } {
    const agentSpecReport = this.specSync ? this.specSync.syncAll() : null
    const skillsCount = this.skillLoader ? this.skillLoader.reload().length : 0
    return { agentSpecReport, skillsCount }
  }

  private refreshWatchers(): void {
    this.stopWatchers()
    if (this.closed || !this.activeRoot) return

    const root = this.activeRoot
    const mecDir = join(root, '.mec')
    const agentsDir = join(mecDir, 'agents')
    const skillsDir = join(mecDir, 'skills')
    const agentsSkillsDir = join(root, '.agents', 'skills')

    const attach = (dir: string, recursive: boolean, onChange: (filename: string) => void): void => {
      if (!existsSync(dir)) return
      try {
        const w = watch(dir, { persistent: false, recursive }, (_ev, file) => {
          onChange(typeof file === 'string' ? file : '')
        })
        w.on('error', (err) => this.onError?.(err))
        this.watchers.push(w)
      } catch {
        try {
          const w = watch(dir, { persistent: false }, (_ev, file) => {
            onChange(typeof file === 'string' ? file : '')
          })
          w.on('error', (err) => this.onError?.(err))
          this.watchers.push(w)
        } catch (err) {
          this.onError?.(err)
        }
      }
    }

    attach(root, false, (file) => {
      if (!file || file === '.mec' || file === '.agents') {
        this.scheduleDebounced('root', () => {
          this.refreshWatchers()
          this.reloadActiveContext()
        })
      }
    })
    attach(mecDir, false, (file) => {
      if (!file || file === 'agents' || file === 'skills') {
        this.scheduleDebounced('mec_dir', () => {
          this.refreshWatchers()
          this.reloadActiveContext()
        })
      }
    })
    // A file created while the native directory subscription starts may never
    // emit a change. Reconcile once after attachment, then debounce each path
    // separately so a burst of new definitions cannot overwrite the previous one.
    if (this.specSync && existsSync(agentsDir)) {
      this.scheduleDebounced('agents:initial', () => {
        if (this.activeRoot === root) this.specSync?.reconcileWorkspaceFiles()
      })
    }
    attach(agentsDir, false, (file) => {
      this.scheduleDebounced('agents:file:' + file, () => {
        if (this.activeRoot !== root) return
        if (file && file.endsWith('.md')) {
          this.specSync?.syncFileToDb(join(agentsDir, file))
        } else {
          this.specSync?.syncAll()
        }
      })
    })
    attach(skillsDir, true, () => {
      this.scheduleDebounced('skills', () => {
        this.skillLoader?.reload()
      })
    })
    attach(agentsSkillsDir, true, () => {
      this.scheduleDebounced('agents_skills', () => {
        this.skillLoader?.reload()
      })
    })
  }

  private scheduleDebounced(key: string, fn: () => void): void {
    if (this.closed) return
    const existing = this.debounceTimers.get(key)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.debounceTimers.delete(key)
      if (this.closed) return
      try {
        fn()
      } catch (err) {
        this.onError?.(err)
      }
    }, this.debounceMs)
    timer.unref?.()
    this.debounceTimers.set(key, timer)
  }

  private loadPersistedRoot(): string | null {
    if (!this.stateFilePath || !existsSync(this.stateFilePath)) return null
    try {
      const parsed = JSON.parse(readFileSync(this.stateFilePath, 'utf8')) as { activeWorkspaceRoot?: unknown }
      return typeof parsed.activeWorkspaceRoot === 'string' && parsed.activeWorkspaceRoot.trim()
        ? parsed.activeWorkspaceRoot.trim()
        : null
    } catch {
      return null
    }
  }

  private persistRoot(root: string | null): void {
    if (!this.stateFilePath) return
    try {
      mkdirSync(dirname(this.stateFilePath), { recursive: true, mode: 0o700 })
      writeFileSync(
        this.stateFilePath,
        JSON.stringify({ activeWorkspaceRoot: root, updatedAt: this.updatedAt }, null, 2),
        'utf8',
      )
    } catch (err) {
      this.onError?.(err)
    }
  }

  private stopWatchers(): void {
    for (const t of this.debounceTimers.values()) clearTimeout(t)
    this.debounceTimers.clear()
    for (const w of this.watchers) {
      try {
        w.close()
      } catch {
        // ignore close errors
      }
    }
    this.watchers = []
  }

  close(): void {
    this.closed = true
    this.stopWatchers()
  }
}
