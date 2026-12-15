import {
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  watch,
  type FSWatcher,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { isAgentSpecConflictFilename } from './parser.ts'

export class SpecWatchManager {
  private readonly debounceMs: number
  private readonly onSyncFile: (fullPath: string) => void
  private readonly onError?: (error: unknown) => void

  private watchers: FSWatcher[] = []
  private sentinelWatchers: FSWatcher[] = []
  private readonly attachedDirs = new Set<string>()
  private readonly fileWatchers = new Map<string, FSWatcher>()
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>()

  constructor(opts: {
    debounceMs: number
    onSyncFile: (fullPath: string) => void
    onError?: (error: unknown) => void
  }) {
    this.debounceMs = opts.debounceMs
    this.onSyncFile = opts.onSyncFile
    this.onError = opts.onError
  }

  get isWatching(): boolean {
    return this.watchers.length > 0 || this.sentinelWatchers.length > 0
  }

  isWatchableSpecName(name: string): boolean {
    return name.endsWith('.md') && !name.startsWith('.') && !isAgentSpecConflictFilename(name)
  }

  private scheduleWatchSync(key: string, work: () => void): void {
    const existingTimer = this.debounceTimers.get(key)
    if (existingTimer) clearTimeout(existingTimer)
    const timer = setTimeout(() => {
      this.debounceTimers.delete(key)
      work()
    }, this.debounceMs)
    timer.unref?.()
    this.debounceTimers.set(key, timer)
  }

  private attachFileWatch(fullPath: string): void {
    if (this.fileWatchers.has(fullPath) || !existsSync(fullPath)) return
    try {
      const w = watch(fullPath, () => {
        this.scheduleWatchSync(fullPath, () => {
          try {
            this.onSyncFile(fullPath)
            if (!existsSync(fullPath)) {
              w.close()
              this.fileWatchers.delete(fullPath)
            }
          } catch (err) {
            this.onError?.(err)
          }
        })
      })
      w.on('error', (err) => {
        this.onError?.(err)
        try {
          w.close()
        } catch {
          // ignore close error
        }
        this.fileWatchers.delete(fullPath)
      })
      this.fileWatchers.set(fullPath, w)
    } catch {
      // Ignore transient unlink races during file watcher attachment
    }
  }

  attachDirWatch(dir: string): void {
    const resolvedDir = resolve(dir)
    if (this.attachedDirs.has(resolvedDir)) return
    mkdirSync(resolvedDir, { recursive: true })
    this.attachedDirs.add(resolvedDir)
    const startupSnapshot = new Map<string, { mtimeMs: number; size: number }>()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && this.isWatchableSpecName(entry.name)) {
        const full = join(dir, entry.name)
        try {
          const st = statSync(full)
          startupSnapshot.set(full, { mtimeMs: st.mtimeMs, size: st.size })
        } catch {
          // ignore transient stat race
        }
        this.attachFileWatch(full)
      }
    }
    const onFsEvent = (_eventType: string, filename: string | Buffer | null) => {
      if (!filename) {
        this.scheduleWatchSync(`__dir_scan__:${dir}`, () => {
          try {
            if (!existsSync(dir)) return
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
              if (entry.isFile() && this.isWatchableSpecName(entry.name)) {
                const full = join(dir, entry.name)
                this.attachFileWatch(full)
                this.onSyncFile(full)
              }
            }
          } catch (err) {
            this.onError?.(err)
          }
        })
        return
      }
      const name = basename(String(filename))
      if (!this.isWatchableSpecName(name)) {
        return
      }
      const fullPath = join(dir, name)
      this.attachFileWatch(fullPath)
      this.scheduleWatchSync(fullPath, () => {
        try {
          this.onSyncFile(fullPath)
          if (existsSync(fullPath)) {
            this.attachFileWatch(fullPath)
          }
        } catch (err) {
          this.onError?.(err)
        }
      })
    }
    const directWatcher = watch(dir, { persistent: false }, onFsEvent)
    directWatcher.on('error', (err) => {
      this.onError?.(err)
    })
    this.watchers.push(directWatcher)
    try {
      const recWatcher = watch(dir, { persistent: false, recursive: true }, onFsEvent)
      recWatcher.on('error', (err) => {
        this.onError?.(err)
      })
      this.watchers.push(recWatcher)
    } catch {
      // recursive fs.watch unsupported; direct directory watcher is already active
    }

    // One-shot post-startup reconciliation after FSEvents/kqueue init on macOS.
    this.scheduleWatchSync(`__watch_warmup__:${dir}`, () => {
      try {
        if (!existsSync(dir)) return
        const currentFiles = new Set<string>()
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile() || !this.isWatchableSpecName(entry.name)) continue
          const full = join(dir, entry.name)
          currentFiles.add(full)
          this.attachFileWatch(full)
          try {
            const st = statSync(full)
            const prev = startupSnapshot.get(full)
            if (!prev || prev.mtimeMs !== st.mtimeMs || prev.size !== st.size) {
              this.onSyncFile(full)
            }
          } catch {
            // ignore transient file race
          }
        }
        for (const prevPath of startupSnapshot.keys()) {
          if (!currentFiles.has(prevPath)) {
            this.onSyncFile(prevPath)
          }
        }
      } catch (err) {
        this.onError?.(err)
      }
    })
  }

  /**
   * Watches a workspace agents directory if present, or attaches a non-polluting ancestor
   * creation sentinel so runtime creation of `<workspace>/.mec/agents/*.md` auto-promotes
   * to a full directory watcher and syncs immediately.
   */
  attachDirWatchWhenCreated(targetDir: string): void {
    const resolvedTarget = resolve(targetDir)
    if (this.attachedDirs.has(resolvedTarget)) return
    if (existsSync(resolvedTarget)) {
      this.attachDirWatch(resolvedTarget)
      return
    }
    let ancestor = dirname(resolvedTarget)
    while (ancestor && ancestor !== dirname(ancestor) && !existsSync(ancestor)) {
      ancestor = dirname(ancestor)
    }
    if (!existsSync(ancestor)) return

    let activeSentinel: FSWatcher | null = null
    const closeActiveSentinel = () => {
      if (!activeSentinel) return
      try {
        activeSentinel.close()
      } catch {
        // ignore close error
      }
      this.sentinelWatchers = this.sentinelWatchers.filter((w) => w !== activeSentinel)
      activeSentinel = null
    }

    const bindNearestAncestor = (watchRoot: string) => {
      closeActiveSentinel()
      const promoteIfCreated = () => {
        this.scheduleWatchSync(`__sentinel__:${resolvedTarget}`, () => {
          try {
            if (this.attachedDirs.has(resolvedTarget)) {
              closeActiveSentinel()
              return
            }
            if (existsSync(resolvedTarget)) {
              closeActiveSentinel()
              this.attachDirWatch(resolvedTarget)
              for (const entry of readdirSync(resolvedTarget, { withFileTypes: true })) {
                if (entry.isFile() && this.isWatchableSpecName(entry.name)) {
                  this.onSyncFile(join(resolvedTarget, entry.name))
                }
              }
              return
            }
            // Step down to a closer newly-created intermediate directory (e.g. `<workspace>/.mec`)
            let nextAncestor = dirname(resolvedTarget)
            while (nextAncestor && nextAncestor !== dirname(nextAncestor) && !existsSync(nextAncestor)) {
              nextAncestor = dirname(nextAncestor)
            }
            if (existsSync(nextAncestor) && nextAncestor !== watchRoot) {
              bindNearestAncestor(nextAncestor)
            }
          } catch (err) {
            this.onError?.(err)
          }
        })
      }

      try {
        let w: FSWatcher
        try {
          w = watch(watchRoot, { persistent: false, recursive: true }, promoteIfCreated)
        } catch {
          w = watch(watchRoot, { persistent: false }, promoteIfCreated)
        }
        w.on('error', (err) => this.onError?.(err))
        activeSentinel = w
        this.sentinelWatchers.push(w)
      } catch (err) {
        this.onError?.(err)
      }
      // Post-init reconciliation so directories created during macOS FSEvents stream warmup are never missed
      promoteIfCreated()
      const lateWarmup = setTimeout(promoteIfCreated, Math.max(120, this.debounceMs * 3))
      lateWarmup.unref?.()
      this.debounceTimers.set(`__sentinel_warmup__:${resolvedTarget}`, lateWarmup)
    }

    bindNearestAncestor(ancestor)
  }

  close(): void {
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer)
    }
    this.debounceTimers.clear()
    for (const w of this.fileWatchers.values()) {
      w.close()
    }
    this.fileWatchers.clear()
    for (const w of this.sentinelWatchers) {
      w.close()
    }
    this.sentinelWatchers = []
    for (const w of this.watchers) {
      w.close()
    }
    this.watchers = []
    this.attachedDirs.clear()
  }
}
