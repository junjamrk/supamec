import { existsSync, mkdirSync, watch, type FSWatcher } from 'node:fs'
import { resolve } from 'node:path'
import type { PermissionGrowthDiff } from './directory-app-manifest.ts'
import { diffGrant, requestSnapshotApproval } from './app-grants.ts'
import { validateAppDirectory } from './directory-app-manifest.ts'
import type { AppHostStorage } from './app-storage.ts'

export type AppHotReloadEvent =
  | {
      readonly type: 'hot_reload'
      readonly appId: string
      readonly revision: number
      readonly snapshotSha256: string
      readonly changedFiles: readonly string[]
      readonly workerRestarted: boolean
      readonly reloadedAtMs: number
    }
  | {
      readonly type: 'permission_approval_required'
      readonly appId: string
      readonly snapshotSha256: string
      readonly diff: PermissionGrowthDiff
      readonly changedFiles: readonly string[]
      readonly detectedAtMs: number
    }
  | {
      readonly type: 'integrity_mismatch'
      readonly appId: string
      readonly expectedSha256: string
      readonly actualSha256: string
      readonly detectedAtMs: number
    }
  | {
      readonly type: 'reload_error'
      readonly appId: string
      readonly error: string
      readonly detectedAtMs: number
    }

export interface AppHotReloaderDeps {
  readonly owner: string
  readonly storage: AppHostStorage
  readonly debounceMs?: number
  readonly nowMs?: () => number
  readonly onWorkerChanged?: (appId: string) => Promise<void>
  readonly onManifestUpdated?: (appId: string) => void
  readonly onIntegrityMismatch?: (appId: string, expectedSha256: string, actualSha256: string) => Promise<void> | void
  readonly onEvent?: (event: AppHotReloadEvent) => void
  readonly onError?: (context: string, error: unknown) => void
}

/**
 * Debounced per-app directory file watcher (H4, Q111).
 * Adapted from `SpecWatchManager` for reliable macOS FSEvents & Linux watching:
 * - Owner-authored apps hot-reload in <2s automatically whenever permissions do not grow.
 * - Permission growth pauses activation and emits `permission_approval_required`.
 * - Store-installed (`signed_package`) apps stay pinned to their approved SHA-256 snapshot.
 */
export class AppHotReloader {
  private readonly deps: AppHotReloaderDeps
  private readonly watchers = new Map<string, FSWatcher[]>()
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>()
  private readonly pendingFiles = new Map<string, Set<string>>()
  private readonly listeners = new Set<(event: AppHotReloadEvent) => void>()

  constructor(deps: AppHotReloaderDeps) {
    this.deps = deps
  }

  private now(): number {
    return this.deps.nowMs ? this.deps.nowMs() : Date.now()
  }

  onEvent(listener: (event: AppHotReloadEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emit(event: AppHotReloadEvent): void {
    this.deps.onEvent?.(event)
    for (const listener of [...this.listeners]) {
      try { listener(event) } catch (err) { this.deps.onError?.(`hotReloadListener:${event.appId}`, err) }
    }
  }

  watchApp(appId: string, directoryPath: string): void {
    this.unwatchApp(appId)
    const dir = resolve(directoryPath)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })

    const onFsEvent = (_eventType: string, filename: string | Buffer | null) => {
      const name = filename ? String(filename).replace(/\\/g, '/') : '*'
      if (name.startsWith('.') || name.includes('/.')) return
      let set = this.pendingFiles.get(appId)
      if (!set) {
        set = new Set()
        this.pendingFiles.set(appId, set)
      }
      set.add(name)
      const prev = this.debounceTimers.get(appId)
      if (prev) clearTimeout(prev)
      const timer = setTimeout(() => {
        this.debounceTimers.delete(appId)
        const changed = [...(this.pendingFiles.get(appId) ?? [])]
        this.pendingFiles.delete(appId)
        void this.reconcile(appId, changed).then((event) => {
          // Not taken yet, so these files still count when the folder is valid again.
          if (event?.type === 'reload_error' && this.watchers.has(appId)) {
            this.pendingFiles.set(appId, new Set([...changed, ...(this.pendingFiles.get(appId) ?? [])]))
          }
        })
      }, this.deps.debounceMs ?? 120)
      timer.unref?.()
      this.debounceTimers.set(appId, timer)
    }

    const attached: FSWatcher[] = []
    try {
      const rec = watch(dir, { persistent: false, recursive: true }, onFsEvent)
      rec.on('error', (err) => { this.deps.onError?.(`fsWatchRecursive:${appId}`, err) })
      attached.push(rec)
    } catch (recErr) {
      this.deps.onError?.(`fsWatchRecursiveUnsupported:${appId}`, recErr)
      const direct = watch(dir, { persistent: false }, onFsEvent)
      direct.on('error', (err) => { this.deps.onError?.(`fsWatchDirect:${appId}`, err) })
      attached.push(direct)
      for (const sub of ['ui', 'worker']) {
        const subDir = resolve(dir, sub)
        if (existsSync(subDir)) {
          try {
            const sw = watch(subDir, { persistent: false }, (_ev, fn) => onFsEvent(_ev, fn ? `${sub}/${String(fn)}` : sub))
            sw.on('error', (err) => { this.deps.onError?.(`fsWatchSub:${appId}:${sub}`, err) })
            attached.push(sw)
          } catch (subErr) { this.deps.onError?.(`fsWatchSubAttach:${appId}:${sub}`, subErr) }
        }
      }
    }
    this.watchers.set(appId, attached)
  }

  unwatchApp(appId: string): void {
    const timer = this.debounceTimers.get(appId)
    if (timer) {
      clearTimeout(timer)
      this.debounceTimers.delete(appId)
    }
    this.pendingFiles.delete(appId)
    const list = this.watchers.get(appId)
    if (list) {
      for (const w of list) {
        try { w.close() } catch (err) { this.deps.onError?.(`unwatch:${appId}`, err) }
      }
      this.watchers.delete(appId)
    }
  }

  /** Evaluates the current disk state of an app directory and applies Q111 hot-reload rules. */
  async reconcile(appId: string, changedFiles: readonly string[] = []): Promise<AppHotReloadEvent | null> {
    const install = this.deps.storage.getInstall(this.deps.owner, appId)
    if (!install) return null
    const nowMs = this.now()

    try {
      const validated = validateAppDirectory(install.directoryPath)
      if (validated.manifest.id !== appId) {
        if (install.provenance === 'signed_package') {
          const reason = `manifest_id_changed:${validated.manifest.id}`
          await this.deps.onIntegrityMismatch?.(appId, install.snapshotSha256, reason)
          const ev: AppHotReloadEvent = {
            type: 'integrity_mismatch',
            appId,
            expectedSha256: install.snapshotSha256,
            actualSha256: reason,
            detectedAtMs: nowMs,
          }
          this.emit(ev)
          return ev
        }
        const ev: AppHotReloadEvent = {
          type: 'reload_error',
          appId,
          error: `Manifest id '${validated.manifest.id}' does not match installed app '${appId}'`,
          detectedAtMs: nowMs,
        }
        this.emit(ev)
        return ev
      }

      if (validated.snapshotSha256 === install.snapshotSha256) {
        return null
      }

      // Signed packages stay pinned to their approved digest snapshot (Q111); suspend immediately on tamper!
      if (install.provenance === 'signed_package') {
        await this.deps.onIntegrityMismatch?.(appId, install.snapshotSha256, validated.snapshotSha256)
        const ev: AppHotReloadEvent = {
          type: 'integrity_mismatch',
          appId,
          expectedSha256: install.snapshotSha256,
          actualSha256: validated.snapshotSha256,
          detectedAtMs: nowMs,
        }
        this.emit(ev)
        return ev
      }

      // Owner-authored / sample apps hot-reload freely ONLY when permissions do not grow!
      const diff = diffGrant(install, validated.manifest)
      if (diff.grew) {
        requestSnapshotApproval(this.deps.storage, {
          owner: this.deps.owner, appId, manifest: validated.manifest, snapshotSha256: validated.snapshotSha256, diff, nowMs,
        })
        const ev: AppHotReloadEvent = {
          type: 'permission_approval_required',
          appId,
          snapshotSha256: validated.snapshotSha256,
          diff,
          changedFiles,
          detectedAtMs: nowMs,
        }
        this.emit(ev)
        return ev
      }

      const updated = this.deps.storage.upsertInstall({
        owner: this.deps.owner,
        appId,
        provenance: install.provenance,
        directoryPath: install.directoryPath,
        snapshotSha256: validated.snapshotSha256,
        approvedPermissions: install.approvedPermissions,
        manifest: validated.manifest,
        enabled: install.enabled,
        publisherKeyId: install.publisherKeyId,
        nowMs,
      })

      const workerTouched =
        changedFiles.length === 0
        || changedFiles.some((f) => f === '*' || f === 'app.json' || f.startsWith('worker/'))
      let workerRestarted = false
      if (workerTouched && updated.manifest.workerEntryPath && this.deps.onWorkerChanged) {
        await this.deps.onWorkerChanged(appId)
        workerRestarted = true
      }

      this.deps.onManifestUpdated?.(appId)

      const ev: AppHotReloadEvent = {
        type: 'hot_reload',
        appId,
        revision: updated.revision,
        snapshotSha256: updated.snapshotSha256,
        changedFiles,
        workerRestarted,
        reloadedAtMs: nowMs,
      }
      this.emit(ev)
      return ev
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      // B5: Any validation failure on a signed_package (deleted/corrupted manifest or file) MUST suspend immediately!
      if (install.provenance === 'signed_package') {
        const marker = `validation_failed:${errMsg.slice(0, 120)}`
        await this.deps.onIntegrityMismatch?.(appId, install.snapshotSha256, marker)
        const ev: AppHotReloadEvent = {
          type: 'integrity_mismatch',
          appId,
          expectedSha256: install.snapshotSha256,
          actualSha256: marker,
          detectedAtMs: nowMs,
        }
        this.emit(ev)
        return ev
      }
      const ev: AppHotReloadEvent = {
        type: 'reload_error',
        appId,
        error: errMsg,
        detectedAtMs: nowMs,
      }
      this.emit(ev)
      return ev
    }
  }

  close(): void {
    for (const appId of [...this.watchers.keys()]) {
      this.unwatchApp(appId)
    }
    this.listeners.clear()
  }
}
