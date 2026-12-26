import { spawn, type ChildProcess } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { AppDataSseFrame, AppProcessState } from '../proactivity/scheduler/decision-log.ts'
import type { AppPermissionManifest } from './directory-app-manifest.ts'
import type { InstalledDirectoryAppRecord } from './app-storage.ts'
import { AppDataTopics } from './app-data-topics.ts'
import { APP_LIMITS, AppAllowance } from './app-process-limits.ts'
import { dispatchWorkerRpcCall } from './app-process-rpc.ts'
import {
  buildAppWorkerSpawnSpec,
  buildPolledSourceEmissions,
  inspectDiskSnapshotIntegrity,
  type AppInboxEmission,
  type AppProcessHostDeps,
  type AppProcessNotification,
  type AppProcessSnapshot,
} from './app-process-spawn.ts'

export type { AppInboxEmission, AppProcessHostDeps, AppProcessNotification, AppProcessSnapshot }

const MAX_IPC_LINE_BYTES = 128 * 1024
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000
/** How long a worker woken only for a due source stays up afterwards. */
const AFTER_POLL_IDLE_MS = 5_000
const DEFAULT_RPC_TIMEOUT_MS = 15_000
/** Longer than the proxy waits for a server, so a slow answer is seen before the action is given up. */
const ACTION_TIMEOUT_MS = 45_000
const DEFAULT_CRASH_WINDOW_MS = 5 * 60_000
const DEFAULT_CRASH_BREAKER_THRESHOLD = 3
const DEFAULT_RESTART_BASE_DELAY_MS = 1_000

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

interface ManagedProcess {
  readonly appId: string
  state: AppProcessState
  generation: number
  desiredConfigRevision: number
  appliedConfigRevision: number
  pendingForceRestart: boolean
  child: ChildProcess | null
  pid: number | null
  /** The version of the app the worker was started from. */
  snapshotSha256: string | null
  cleanupDirs: string[]
  pendingRpcs: Map<string, PendingRpc>
  pendingPollRpcKeys: Map<string, string>
  workerTopicUnsubs: Map<string, () => void>
  nextRpcSeq: number
  idleTimer: NodeJS.Timeout | null
  restartTimer: NodeJS.Timeout | null
  crashTimestamps: number[]
  intentionalStop: boolean
  lastError: string | null
  lastActivityMs: number
  bootPromise: Promise<{ state: AppProcessState; pid: number | null }> | null
  lifecycleQueue: Promise<unknown>
  stderrTail: string[]
  readonly allowance: AppAllowance
  heartbeat: NodeJS.Timeout | null
  /** Actions the worker has not answered yet. While there is one, only a stop somebody asked for ends the worker. */
  readonly actions: Set<Promise<unknown>>
  stopsWanted: number
  onStopWanted: (() => void) | null
}

type RunnableSnapshot = Extract<ReturnType<typeof inspectDiskSnapshotIntegrity>, { ok: true }>

export class AppProcessHost {
  private readonly deps: AppProcessHostDeps
  private readonly procs = new Map<string, ManagedProcess>()
  private readonly topics: AppDataTopics
  private readonly stateListeners = new Set<(snapshot: AppProcessSnapshot) => void>()
  /** Independent host-level source polling timers that survive worker idle stops and wake workers on demand (H2, Q114). */
  private readonly sourcePollTimers = new Map<string, NodeJS.Timeout[]>()
  /** Tracks active source polls keyed by `appId\0sourceId` until worker confirms completion or exits (M8). */
  private readonly activeSourcePolls = new Map<string, { child: ChildProcess | null; gen: number }>()
  private closed = false

  constructor(deps: AppProcessHostDeps) {
    this.deps = deps
    this.topics = new AppDataTopics(() => this.now(), (context, err) => this.reportError(context, err))
  }

  private now(): number {
    return this.deps.nowMs ? this.deps.nowMs() : Date.now()
  }

  private reportError(context: string, err: unknown): void {
    this.deps.onError?.(context, err)
  }

  private nameOf(appId: string): string {
    return this.deps.storage.getInstall(this.deps.owner, appId)?.manifest.name ?? appId
  }

  private getOrCreate(appId: string): ManagedProcess {
    let proc = this.procs.get(appId)
    if (!proc) {
      proc = {
        appId, state: 'idle_stopped', generation: 0, desiredConfigRevision: 0, appliedConfigRevision: 0,
        pendingForceRestart: false, child: null, pid: null, snapshotSha256: null, cleanupDirs: [],
        pendingRpcs: new Map(), pendingPollRpcKeys: new Map(), workerTopicUnsubs: new Map(), nextRpcSeq: 1,
        idleTimer: null, restartTimer: null, crashTimestamps: [],
        intentionalStop: false, lastError: null, lastActivityMs: this.now(),
        bootPromise: null, lifecycleQueue: Promise.resolve(), stderrTail: [],
        allowance: new AppAllowance(), heartbeat: null, actions: new Set(), stopsWanted: 0, onStopWanted: null,
      }
      this.procs.set(appId, proc)
    }
    return proc
  }

  private enqueueLifecycle<T>(proc: ManagedProcess, fn: () => Promise<T>): Promise<T> {
    const next = proc.lifecycleQueue.then(fn, fn)
    proc.lifecycleQueue = next.catch(() => {})
    return next
  }

  private externalSubscriberCount(appId: string): number {
    return this.topics.externalSubscribers(appId)
  }

  onStateChange(listener: (snapshot: AppProcessSnapshot) => void): () => void {
    this.stateListeners.add(listener)
    return () => { this.stateListeners.delete(listener) }
  }

  private emitState(proc: ManagedProcess): void {
    const snap = this.getStatus(proc.appId)
    for (const listener of [...this.stateListeners]) {
      try { listener(snap) } catch (err) { this.reportError(`stateListener:${proc.appId}`, err) }
    }
  }

  getStatus(appId: string): AppProcessSnapshot {
    const proc = this.procs.get(appId)
    const install = this.deps.storage.getInstall(this.deps.owner, appId)
    const subs = this.externalSubscriberCount(appId)
    if (!proc) {
      const disabledCrash = install?.disabledReason === 'repeated_crash'
      return {
        appId,
        state: disabledCrash ? 'disabled_repeated_crash' : 'idle_stopped',
        pid: null,
        crashCount: install?.crashCount ?? 0,
        lastError: disabledCrash ? 'Disabled after repeated crashes' : null,
        subscriberCount: subs,
        lastActivityMs: install?.updatedAt ?? 0,
      }
    }
    return {
      appId,
      state: proc.state,
      pid: proc.pid,
      crashCount: proc.crashTimestamps.length || install?.crashCount || 0,
      lastError: proc.lastError,
      subscriberCount: subs,
      lastActivityMs: proc.lastActivityMs,
    }
  }

  getLatestData(appId: string, topic?: string): unknown {
    return this.topics.read(appId, topic)
  }

  publishDataFrame(appId: string, topic: string, payload: unknown): AppDataSseFrame {
    return this.topics.publish(appId, topic, payload)
  }

  subscribeData(
    appId: string,
    topic: string | null,
    onFrame: (frame: AppDataSseFrame) => void,
    source: 'external' | 'worker' = 'external',
  ): () => void {
    const unsubscribe = this.topics.subscribe(appId, topic, onFrame, source)
    const idleChanged = () => {
      const proc = this.procs.get(appId)
      if (source === 'external' && proc) this.resetIdleTimer(proc)
    }
    idleChanged()
    return () => { unsubscribe(); idleChanged() }
  }

  /** Drops the live data of an uninstalled app. */
  forgetApp(appId: string): void {
    this.topics.forget(appId)
  }

  /**
   * Schedules declared app source polls independently of worker lifetime (H2, Q114).
   * When a poll is due, an idle worker is automatically woken (`source_poll_due`), polled,
   * and returned items are published to SSE data frames + Unified Inbox!
   */
  syncSourcePollSchedules(appId: string): void {
    this.clearSourcePollSchedules(appId)
    if (this.closed) return
    const install = this.deps.storage.getInstall(this.deps.owner, appId)
    if (!install || !install.enabled || !install.manifest.workerEntryPath) return

    const timers: NodeJS.Timeout[] = []
    for (const src of install.manifest.sources) {
      const intervalMs = src.declaration.pollIntervalMs
      if (!intervalMs || intervalMs < 200) continue
      const timer = setInterval(() => {
        if (this.closed) return
        void this.runScheduledSourcePoll(appId, src.id).catch((err) => {
          this.reportError(`sourcePoll:${appId}:${src.id}`, err)
        })
      }, intervalMs)
      timer.unref?.()
      timers.push(timer)
    }
    if (timers.length > 0) this.sourcePollTimers.set(appId, timers)
  }

  clearSourcePollSchedules(appId: string): void {
    const existing = this.sourcePollTimers.get(appId)
    if (!existing) return
    for (const t of existing) clearInterval(t)
    this.sourcePollTimers.delete(appId)
  }

  async runScheduledSourcePoll(appId: string, sourceId: string): Promise<{ items: unknown[] }> {
    const pollKey = `${appId}\0${sourceId}`
    if (this.activeSourcePolls.has(pollKey)) return { items: [] }
    this.activeSourcePolls.set(pollKey, { child: null, gen: -1 })
    let releaseOnFinally = true
    try {
      const install = this.deps.storage.getInstall(this.deps.owner, appId)
      if (!install || !install.enabled || !install.manifest.workerEntryPath) return { items: [] }
      const asleep = this.procs.get(appId)?.state !== 'running'
      const wake = await this.wakeAppProcess(appId, 'source_poll_due')
      if (wake.state !== 'running') return { items: [] }
      const proc = this.procs.get(appId)!
      const pollChild = proc.child
      const pollGen = proc.generation
      this.activeSourcePolls.set(pollKey, { child: pollChild, gen: pollGen })
      proc.lastActivityMs = this.now()
      this.resetIdleTimer(proc)
      let res: { items?: unknown[] }
      try {
        res = await this.sendRpcToWorker<{ items?: unknown[] }>(proc, 'worker/poll', { sourceId }, { pollKey })
      } catch (err) {
        // M8: If worker/poll timed out while child is still alive, keep exclusion lock until worker responds or exits!
        if (proc.child === pollChild && proc.generation === pollGen && err instanceof Error && err.message.includes('timed out')) {
          releaseOnFinally = false
        }
        throw err
      }
      const items = Array.isArray(res?.items) ? res.items : []
      // Woken for this alone, it goes back to sleep once its changes are through. Opening the app keeps it awake.
      if (asleep && proc.child === pollChild) this.resetIdleTimer(proc, AFTER_POLL_IDLE_MS)
      if (items.length > 0) {
        const ts = this.now()
        const srcSpec = install.manifest.sources.find((s) => s.id === sourceId)
        this.publishDataFrame(appId, `source:${sourceId}`, { sourceId, items, polledAtMs: ts })
        for (const emission of buildPolledSourceEmissions({
          owner: this.deps.owner, appId, sourceId, items,
          itemSchema: srcSpec?.declaration.itemSchema, timestampMs: ts,
        })) {
          if (!proc.allowance.sourceItems.take()) break
          this.deps.onInboxEmit?.(emission)
        }
      }
      return { items }
    } finally {
      if (releaseOnFinally) this.activeSourcePolls.delete(pollKey)
    }
  }

  private readRunnableSnapshot(install: InstalledDirectoryAppRecord): RunnableSnapshot {
    const check = inspectDiskSnapshotIntegrity(install)
    if (check.ok) return check
    if (check.kind === 'signed_mismatch') {
      this.clearSourcePollSchedules(install.appId)
      this.deps.storage.setInstallEnabled(this.deps.owner, install.appId, false, 'integrity_mismatch', this.now())
      this.deps.onIntegrityMismatch?.(install.appId, install.snapshotSha256, check.actualSha)
    }
    throw new Error(check.message)
  }

  wakeAppProcess(
    appId: string,
    trigger: 'open_ui' | 'source_poll_due' | 'inbox_event' | 'chief_tool_call',
  ): Promise<{ readonly state: AppProcessState; readonly pid: number | null }> {
    const proc = this.getOrCreate(appId)
    return this.enqueueLifecycle(proc, () => this.wakeAppProcessUnlocked(proc, trigger))
  }

  private async wakeAppProcessUnlocked(
    proc: ManagedProcess,
    trigger: 'open_ui' | 'source_poll_due' | 'inbox_event' | 'chief_tool_call',
    /** The one version that may answer. Without it, any version the owner's grant covers. */
    approvedSnapshot?: string,
  ): Promise<{ readonly state: AppProcessState; readonly pid: number | null }> {
    const appId = proc.appId
    if (this.closed) throw new Error('AppProcessHost is closed')
    const install = this.deps.storage.getInstall(this.deps.owner, appId)
    if (!install) throw new Error(`Directory app '${appId}' is not installed`)
    if (!install.enabled) {
      if (install.disabledReason === 'repeated_crash') {
        proc.state = 'disabled_repeated_crash'
        return { state: 'disabled_repeated_crash', pid: null }
      }
      throw new Error(`Directory app '${appId}' is disabled${install.disabledReason ? ` (${install.disabledReason})` : ''}`)
    }
    const disk = this.readRunnableSnapshot(install)
    if (!install.manifest.workerEntryPath) {
      proc.state = 'idle_stopped'
      return { state: 'idle_stopped', pid: null }
    }
    if (proc.state === 'disabled_repeated_crash') return { state: 'disabled_repeated_crash', pid: null }
    const running = proc.state === 'running' && proc.child !== null && !proc.child.killed
    if (running && (approvedSnapshot === undefined || proc.snapshotSha256 === approvedSnapshot)) {
      proc.lastActivityMs = this.now()
      this.resetIdleTimer(proc)
      return { state: 'running', pid: proc.pid }
    }
    if (approvedSnapshot !== undefined && disk.snapshotSha256 !== approvedSnapshot) {
      throw new Error('The files of this app changed after the action was approved, so nothing was run. Ask for it again')
    }
    if (running) {
      await this.actionsEnded(proc)
      await this.stopIdleAppProcessUnlocked(proc)
      return this.wakeAppProcessUnlocked(proc, trigger, approvedSnapshot)
    }
    if (proc.bootPromise) return proc.bootPromise
    proc.bootPromise = this.spawnWorker(proc, install, disk).finally(() => { proc.bootPromise = null })
    return proc.bootPromise
  }

  private async spawnWorker(
    proc: ManagedProcess,
    install: InstalledDirectoryAppRecord,
    snapshot: RunnableSnapshot,
  ): Promise<{ readonly state: AppProcessState; readonly pid: number | null }> {
    if (proc.restartTimer) { clearTimeout(proc.restartTimer); proc.restartTimer = null }
    const gen = ++proc.generation
    const targetConfigRev = proc.desiredConfigRevision
    proc.intentionalStop = false
    proc.state = 'spawning'
    proc.stderrTail = []
    this.emitState(proc)

    const spec = buildAppWorkerSpawnSpec(install, snapshot.files, {
      sandboxMode: this.deps.sandboxMode,
      binaryResolver: this.deps.binaryResolver,
      egressBroker: this.deps.egressBroker,
    })
    proc.cleanupDirs.push(...spec.cleanupDirs)
    const workerToken = spec.egressSessionToken

    const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ['pipe', 'pipe', 'pipe'] })
    proc.child = child
    proc.pid = child.pid ?? null
    proc.snapshotSha256 = snapshot.snapshotSha256
    proc.lastActivityMs = this.now()

    let stdoutBuf = ''
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdoutBuf += chunk
      if (Buffer.byteLength(stdoutBuf, 'utf8') > MAX_IPC_LINE_BYTES * 4) {
        proc.lastError = 'Worker stdout exceeded bounded IPC frame buffer'
        child.kill('SIGKILL')
        return
      }
      let idx: number
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim()
        stdoutBuf = stdoutBuf.slice(idx + 1)
        if (!line || Buffer.byteLength(line, 'utf8') > MAX_IPC_LINE_BYTES) continue
        // Before parsing: what an app sends too much of must not cost Core the work of reading it.
        const verdict = proc.allowance.admitMessage()
        if (verdict === 'stop') {
          proc.stderrTail.push('It flooded Core with messages and was stopped')
          child.kill('SIGKILL')
          return
        }
        if (verdict === 'drop') continue
        let msg: Record<string, unknown>
        try { msg = JSON.parse(line) as Record<string, unknown> } catch (err) { this.reportError(`ipcParse:${proc.appId}`, err); continue }
        if (!msg || msg.jsonrpc !== '2.0') continue
        if (typeof msg.method === 'string') {
          void this.handleWorkerRpc(proc, child, gen, msg)
        } else if (msg.id !== undefined) {
          const msgId = String(msg.id)
          const latePollKey = proc.pendingPollRpcKeys.get(msgId)
          if (latePollKey) {
            proc.pendingPollRpcKeys.delete(msgId)
            const active = this.activeSourcePolls.get(latePollKey)
            if (active && active.child === child && active.gen === gen) {
              this.activeSourcePolls.delete(latePollKey)
            }
          }
          const waiter = proc.pendingRpcs.get(msgId)
          if (waiter) {
            proc.pendingRpcs.delete(msgId)
            clearTimeout(waiter.timer)
            if (msg.error && typeof msg.error === 'object') {
              waiter.reject(new Error(String((msg.error as { message?: unknown }).message ?? 'Worker RPC failed')))
            } else {
              waiter.resolve(msg.result)
            }
          }
        }
      }
    })

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split('\n').filter(Boolean)) {
        proc.stderrTail.push(line.slice(0, 512))
        if (proc.stderrTail.length > 20) proc.stderrTail.shift()
      }
    })
    child.stdin?.on('error', (err) => { this.reportError(`stdinError:${proc.appId}`, err) })
    child.once('error', (err) => { proc.lastError = err.message; this.reportError(`childError:${proc.appId}`, err) })
    child.once('exit', (code, signal) => {
      if (workerToken) this.deps.egressBroker?.revokeSessionTokens({ token: workerToken, reason: 'app_process_ended' })
      this.handleProcessExit(proc, child, gen, code, signal)
    })

    try {
      const entryPath = join(spec.cwd, install.manifest.workerEntryPath!)
      await this.sendRpcToWorker(proc, 'lifecycle/init', {
        appId: install.appId, version: install.version, entryPath, permissions: install.approvedPermissions,
      })
      if (this.closed || proc.intentionalStop || proc.generation !== gen || proc.child !== child) {
        try { child.kill('SIGKILL') } catch { /* already exited */ }
        return { state: proc.state, pid: proc.pid }
      }
      proc.state = 'running'
      proc.appliedConfigRevision = Math.max(proc.appliedConfigRevision, targetConfigRev)
      proc.lastError = null
      proc.lastActivityMs = this.now()
      this.resetIdleTimer(proc)
      this.startHeartbeat(proc, child)
      this.emitState(proc)
      return { state: 'running', pid: proc.pid }
    } catch (err) {
      proc.lastError = err instanceof Error ? err.message : String(err)
      try { child.kill('SIGKILL') } catch { /* process already gone */ }
      throw err
    }
  }

  private handleProcessExit(proc: ManagedProcess, exitedChild: ChildProcess, gen: number, code: number | null, signal: NodeJS.Signals | null): void {
    // Release any source poll locks owned by this exited child/generation.
    for (const [pollKey, ownerInfo] of this.activeSourcePolls.entries()) {
      if (ownerInfo.child === exitedChild && ownerInfo.gen === gen) this.activeSourcePolls.delete(pollKey)
    }
    if (proc.child !== exitedChild) return
    proc.child = null
    proc.pid = null
    proc.pendingPollRpcKeys.clear()
    this.clearProcessTimers(proc)
    this.clearWorkerSubscriptions(proc)
    this.cleanupDirsFor(proc)

    for (const [id, waiter] of proc.pendingRpcs.entries()) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error(`App worker '${proc.appId}' exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`))
      proc.pendingRpcs.delete(id)
    }

    if (this.closed || proc.intentionalStop) {
      proc.state = 'idle_stopped'
      this.emitState(proc)
      return
    }

    const now = this.now()
    const windowMs = this.deps.crashWindowMs ?? DEFAULT_CRASH_WINDOW_MS
    const threshold = this.deps.crashBreakerThreshold ?? DEFAULT_CRASH_BREAKER_THRESHOLD
    proc.crashTimestamps = proc.crashTimestamps.filter((ts) => now - ts <= windowMs)
    proc.crashTimestamps.push(now)
    const crashCount = proc.crashTimestamps.length
    const reasonTail = proc.stderrTail.at(-1)
    proc.lastError = reasonTail
      ? `Worker crashed (code=${code ?? 'null'}, signal=${signal ?? 'null'}): ${reasonTail}`
      : `Worker crashed unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`

    if (crashCount >= threshold) {
      proc.state = 'disabled_repeated_crash'
      this.clearSourcePollSchedules(proc.appId)
      this.deps.storage.recordInstallCrash(this.deps.owner, proc.appId, crashCount, 'repeated_crash', now)
      this.emitState(proc)
      this.deps.onNotification?.({
        owner: this.deps.owner, appId: proc.appId, kind: 'circuit_breaker_tripped',
        title: `${this.nameOf(proc.appId)} stopped working and was switched off`,
        body: `It failed ${crashCount} times in a row. ${proc.lastError}`,
        timestampMs: now,
      })
      return
    }

    proc.state = 'crash_backoff'
    this.deps.storage.recordInstallCrash(this.deps.owner, proc.appId, crashCount, null, now)
    this.emitState(proc)
    const delayMs = (this.deps.restartBaseDelayMs ?? DEFAULT_RESTART_BASE_DELAY_MS) * crashCount
    this.deps.onNotification?.({
      owner: this.deps.owner, appId: proc.appId, kind: 'crash_restart',
      title: `${this.nameOf(proc.appId)} stopped and is restarting`,
      body: `Failure ${crashCount} of ${threshold}. ${proc.lastError}`,
      timestampMs: now,
    })

    proc.restartTimer = setTimeout(() => {
      proc.restartTimer = null
      if (this.closed || proc.intentionalStop || proc.state === 'disabled_repeated_crash') return
      void this.wakeAppProcess(proc.appId, 'inbox_event').catch((err) => {
        this.reportError(`crashRestart:${proc.appId}`, err)
      })
    }, delayMs)
    proc.restartTimer.unref?.()
  }

  private async handleWorkerRpc(proc: ManagedProcess, originChild: ChildProcess, originGen: number, msg: Record<string, unknown>): Promise<void> {
    await dispatchWorkerRpcCall({
      appId: proc.appId,
      deps: this.deps,
      now: () => this.now(),
      workerTopicUnsubs: proc.workerTopicUnsubs,
      subscribeWorkerTopic: (topic, onFrame) => this.subscribeData(proc.appId, topic, onFrame, 'worker'),
      publishDataFrame: (id, topic, payload) => this.publishDataFrame(id, topic, payload),
      allowance: proc.allowance,
      safeWrite: (payload) => {
        if (proc.child === originChild && proc.generation === originGen && originChild.stdin?.writable && !originChild.killed) {
          originChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n', (err) => {
            if (err) this.reportError(`stdinWrite:${proc.appId}`, err)
          })
        }
      },
    }, msg)
  }

  private sendRpcToWorker<T = unknown>(
    proc: ManagedProcess,
    method: string,
    params: Record<string, unknown>,
    opts?: { readonly pollKey?: string; readonly timeoutMs?: number },
  ): Promise<T> {
    if (!proc.child || !proc.child.stdin?.writable) {
      return Promise.reject(new Error(`Worker process for '${proc.appId}' is not running`))
    }
    const id = `c_${proc.nextRpcSeq++}`
    const line = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    if (Buffer.byteLength(line, 'utf8') > MAX_IPC_LINE_BYTES) {
      return Promise.reject(new Error('RPC payload exceeds maximum IPC frame size'))
    }
    if (opts?.pollKey) proc.pendingPollRpcKeys.set(id, opts.pollKey)
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const timeoutMs = this.deps.rpcTimeoutMs ?? opts?.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
      const timer = setTimeout(() => {
        proc.pendingRpcs.delete(id)
        rejectPromise(new Error(`Worker '${proc.appId}' RPC '${method}' timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
      proc.pendingRpcs.set(id, { resolve: (v) => resolvePromise(v as T), reject: rejectPromise, timer })
      proc.child!.stdin!.write(line + '\n', (writeErr) => {
        if (writeErr) {
          const w = proc.pendingRpcs.get(id)
          if (w) {
            proc.pendingRpcs.delete(id)
            proc.pendingPollRpcKeys.delete(id)
            clearTimeout(w.timer)
            rejectPromise(writeErr)
          }
        }
      })
    })
  }

  /** Runs an action in the version of the app it was approved for, and in no other. */
  async invokeWorkerAction(
    appId: string, approvedSnapshot: string, actionId: string, args: Readonly<Record<string, unknown>>,
    meta: Readonly<Record<string, unknown>> = {}, writeGrant?: string,
  ): Promise<{ handled: boolean; data?: unknown; reason?: string }> {
    const install = this.deps.storage.getInstall(this.deps.owner, appId)
    if (!install?.manifest.workerEntryPath) return { handled: false }
    const proc = this.getOrCreate(appId)
    try {
      const { state } = await this.enqueueLifecycle(proc, () => this.wakeAppProcessUnlocked(proc, 'chief_tool_call', approvedSnapshot))
      if (state !== 'running') return { handled: false, reason: `Worker '${appId}' unavailable (state=${state})` }
    } catch (err) {
      return { handled: false, reason: err instanceof Error ? err.message : String(err) }
    }
    proc.lastActivityMs = this.now()
    const answer = this.sendRpcToWorker<{ handled: boolean; data?: unknown }>(
      proc, 'worker/action', { actionId, args, meta, ...(writeGrant ? { writeGrant } : {}) }, { timeoutMs: ACTION_TIMEOUT_MS },
    )
    proc.actions.add(answer)
    this.resetIdleTimer(proc)
    try {
      return await answer
    } finally {
      proc.actions.delete(answer)
      this.resetIdleTimer(proc)
    }
  }

  /** Waits in the lifecycle queue, so no further action starts meanwhile. Every action ends within its timeout. */
  private async actionsEnded(proc: ManagedProcess): Promise<void> {
    if (proc.actions.size === 0 || proc.stopsWanted > 0) return
    await Promise.race([Promise.allSettled(proc.actions), new Promise<void>((done) => { proc.onStopWanted = done })])
    proc.onStopWanted = null
  }

  async notifyPermissionsUpdated(appId: string, permissions: AppPermissionManifest, forceRestart = false): Promise<void> {
    const proc = this.procs.get(appId)
    if (!proc) return
    proc.desiredConfigRevision++
    if (forceRestart) proc.pendingForceRestart = true
    await this.enqueueLifecycle(proc, async () => {
      await this.actionsEnded(proc)
      while (proc.appliedConfigRevision < proc.desiredConfigRevision) {
        const targetRev = proc.desiredConfigRevision
        const mustRestart = proc.pendingForceRestart
        proc.pendingForceRestart = false
        if (proc.state !== 'running' && proc.state !== 'spawning') {
          proc.appliedConfigRevision = targetRev
          return
        }
        if (mustRestart) {
          await this.stopIdleAppProcessUnlocked(proc)
          await this.wakeAppProcessUnlocked(proc, 'open_ui')
        } else {
          const latestPerms = this.deps.storage.getInstall(this.deps.owner, appId)?.approvedPermissions ?? permissions
          try {
            await this.sendRpcToWorker(proc, 'lifecycle/permissions_updated', { permissions: latestPerms })
            proc.appliedConfigRevision = targetRev
          } catch {
            await this.stopIdleAppProcessUnlocked(proc)
            await this.wakeAppProcessUnlocked(proc, 'open_ui')
          }
        }
      }
    })
  }

  restartAppProcess(appId: string): Promise<{ readonly state: AppProcessState; readonly pid: number | null }> {
    const proc = this.getOrCreate(appId)
    proc.desiredConfigRevision++
    return this.enqueueLifecycle(proc, async () => {
      await this.actionsEnded(proc)
      await this.stopIdleAppProcessUnlocked(proc)
      return this.wakeAppProcessUnlocked(proc, 'open_ui')
    })
  }

  resetCircuitBreaker(appId: string): void {
    const install = this.deps.storage.getInstall(this.deps.owner, appId)
    if (!install) throw new Error(`App '${appId}' not found`)
    const proc = this.procs.get(appId)
    const isTripped = (!install.enabled && install.disabledReason === 'repeated_crash') || proc?.state === 'disabled_repeated_crash'
    // B5 / #18: Only reset when circuit breaker actually tripped (never on enabled apps or integrity_mismatch/owner_disabled)!
    if (!isTripped) {
      throw new Error(
        install.enabled
          ? `Cannot reset circuit breaker: app '${appId}' is already enabled and not circuit-broken`
          : `Cannot reset circuit breaker: app '${appId}' is disabled for '${install.disabledReason ?? 'owner_disabled'}'`,
      )
    }
    this.readRunnableSnapshot(install)
    const activeProc = this.getOrCreate(appId)
    activeProc.crashTimestamps = []
    activeProc.lastError = null
    if (activeProc.state === 'disabled_repeated_crash' || activeProc.state === 'crash_backoff') activeProc.state = 'idle_stopped'
    this.deps.storage.setInstallEnabled(this.deps.owner, appId, true, null, this.now())
    this.syncSourcePollSchedules(appId)
    this.emitState(activeProc)
  }

  stopIdleAppProcess(appId: string): Promise<void> {
    const proc = this.procs.get(appId)
    if (!proc) return Promise.resolve()
    return this.enqueueLifecycle(proc, async () => {
      await this.actionsEnded(proc)
      await this.stopIdleAppProcessUnlocked(proc)
    })
  }

  shutdownAppProcess(appId: string): Promise<void> {
    const proc = this.procs.get(appId)
    if (!proc) return Promise.resolve()
    proc.stopsWanted += 1
    proc.onStopWanted?.()
    return this.enqueueLifecycle(proc, () => this.stopIdleAppProcessUnlocked(proc)).finally(() => { proc.stopsWanted -= 1 })
  }

  private async stopIdleAppProcessUnlocked(proc: ManagedProcess): Promise<void> {
    const appId = proc.appId
    const stoppingChild = proc.child
    const stoppingGen = proc.generation
    proc.generation++
    proc.intentionalStop = true
    this.clearProcessTimers(proc)
    this.clearWorkerSubscriptions(proc)
    const child = stoppingChild
    if (!child) {
      if (proc.bootPromise) await proc.bootPromise.catch((err) => { this.reportError(`stopBootAwait:${appId}`, err) })
      proc.state = 'idle_stopped'
      this.cleanupDirsFor(proc)
      this.emitState(proc)
      return
    }
    try {
      await Promise.race([this.sendRpcToWorker(proc, 'lifecycle/shutdown', {}), new Promise((r) => setTimeout(r, 800))])
    } catch (err) {
      this.reportError(`shutdownRpc:${appId}`, err)
    }
    if (proc.child === child && !child.killed) {
      try { child.kill('SIGTERM') } catch (err) { this.reportError(`sigterm:${appId}`, err) }
      await new Promise<void>((resolveStop) => {
        let done = false
        const finish = () => { if (!done) { done = true; clearTimeout(killTimer); resolveStop() } }
        const killTimer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch (err) { this.reportError(`sigkill:${appId}`, err) }
          finish()
        }, 600)
        killTimer.unref?.()
        child.once('exit', finish)
      })
    }
    if (proc.bootPromise) await proc.bootPromise.catch((err) => { this.reportError(`stopBootAwait:${appId}`, err) })
    proc.child = null
    proc.pid = null
    proc.pendingPollRpcKeys.clear()
    // #19: Clear ONLY poll locks owned by the stopping (child, generation), never newer poll generations!
    for (const [pollKey, ownerInfo] of [...this.activeSourcePolls.entries()]) {
      if (ownerInfo.child === stoppingChild && ownerInfo.gen === stoppingGen) {
        this.activeSourcePolls.delete(pollKey)
      }
    }
    proc.state = 'idle_stopped'
    this.cleanupDirsFor(proc)
    this.emitState(proc)
  }

  async close(): Promise<void> {
    this.closed = true
    for (const id of [...this.sourcePollTimers.keys()]) this.clearSourcePollSchedules(id)
    await Promise.all([...this.procs.keys()].map((id) => this.shutdownAppProcess(id)))
    this.procs.clear()
    this.topics.clear()
  }

  private resetIdleTimer(proc: ManagedProcess, idleMs = this.deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS): void {
    if (proc.idleTimer) { clearTimeout(proc.idleTimer); proc.idleTimer = null }
    if (idleMs <= 0 || proc.actions.size > 0 || this.externalSubscriberCount(proc.appId) > 0) return
    proc.idleTimer = setTimeout(() => {
      proc.idleTimer = null
      if (this.externalSubscriberCount(proc.appId) === 0 && proc.state === 'running') {
        void this.stopIdleAppProcess(proc.appId)
      }
    }, idleMs)
    proc.idleTimer.unref?.()
  }

  /** Stops a worker that no longer answers. An open page keeps its worker alive, so nothing else would. */
  private startHeartbeat(proc: ManagedProcess, child: ChildProcess): void {
    let missed = 0, asking = false
    proc.heartbeat = setInterval(() => {
      if (asking || proc.child !== child) return
      asking = true
      this.sendRpcToWorker(proc, 'lifecycle/ping', {}, { timeoutMs: APP_LIMITS.heartbeatTimeoutMs })
        .then(() => { missed = 0 }, () => {
          missed += 1
          if (missed < APP_LIMITS.heartbeatMisses || proc.child !== child) return
          proc.stderrTail.push('It stopped answering and was stopped')
          child.kill('SIGKILL')
        })
        .finally(() => { asking = false })
    }, this.deps.heartbeatMs ?? APP_LIMITS.heartbeatMs)
    proc.heartbeat.unref?.()
  }

  private clearProcessTimers(proc: ManagedProcess): void {
    if (proc.heartbeat) { clearInterval(proc.heartbeat); proc.heartbeat = null }
    if (proc.idleTimer) { clearTimeout(proc.idleTimer); proc.idleTimer = null }
    if (proc.restartTimer) { clearTimeout(proc.restartTimer); proc.restartTimer = null }
  }

  private clearWorkerSubscriptions(proc: ManagedProcess): void {
    for (const unsub of proc.workerTopicUnsubs.values()) {
      try { unsub() } catch (err) { this.reportError(`clearWorkerSub:${proc.appId}`, err) }
    }
    proc.workerTopicUnsubs.clear()
  }

  private cleanupDirsFor(proc: ManagedProcess): void {
    for (const dir of proc.cleanupDirs.splice(0)) {
      try { rmSync(dir, { recursive: true, force: true }) } catch (err) { this.reportError(`cleanupDir:${proc.appId}`, err) }
    }
  }
}
