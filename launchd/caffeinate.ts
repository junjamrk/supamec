import { spawn, type ChildProcess } from 'node:child_process'

export interface CaffeinateStatus {
  readonly active: boolean
  readonly pid: number | null
  readonly mode: 'idle' | 'system_ac'
  readonly startedAtMs: number | null
  readonly supported: boolean
}

export interface CaffeinateServiceOptions {
  readonly binaryPath?: string
  readonly watchPid?: number
  readonly preventSystemSleepOnAc?: boolean
  readonly nowMs?: () => number
  readonly spawnFn?: (command: string, args: readonly string[]) => Pick<ChildProcess, 'pid' | 'kill' | 'once' | 'unref'>
}

/**
 * Optional macOS `caffeinate` idle-sleep assertion service (B7 always-on helper).
 * Spawns `/usr/bin/caffeinate -i -w <pid>` so assertions automatically release if the host process exits.
 */
export class CaffeinateService {
  private readonly binaryPath: string
  private readonly watchPid: number
  private readonly preventSystemSleepOnAc: boolean
  private readonly nowMs: () => number
  private readonly spawnFn: NonNullable<CaffeinateServiceOptions['spawnFn']>
  private child: Pick<ChildProcess, 'pid' | 'kill' | 'once' | 'unref'> | null = null
  private startedAtMs: number | null = null

  constructor(options: CaffeinateServiceOptions = {}) {
    this.binaryPath = options.binaryPath ?? '/usr/bin/caffeinate'
    this.watchPid = options.watchPid ?? process.pid
    this.preventSystemSleepOnAc = Boolean(options.preventSystemSleepOnAc)
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.spawnFn = options.spawnFn ?? ((cmd, args) =>
      spawn(cmd, [...args], { stdio: 'ignore', shell: false }))
  }

  get supported(): boolean {
    return process.platform === 'darwin'
  }

  isRunning(): boolean {
    return this.child !== null
  }

  start(): CaffeinateStatus {
    if (this.child) return this.status()
    if (!this.supported && this.binaryPath === '/usr/bin/caffeinate') {
      return this.status()
    }
    const flags = this.preventSystemSleepOnAc ? ['-i', '-s', '-w', String(this.watchPid)] : ['-i', '-w', String(this.watchPid)]
    const proc = this.spawnFn(this.binaryPath, flags)
    proc.unref?.()
    this.child = proc
    this.startedAtMs = this.nowMs()
    proc.once('exit', () => {
      if (this.child === proc) {
        this.child = null
        this.startedAtMs = null
      }
    })
    proc.once('error', () => {
      if (this.child === proc) {
        this.child = null
        this.startedAtMs = null
      }
    })
    return this.status()
  }

  stop(): CaffeinateStatus {
    const proc = this.child
    this.child = null
    this.startedAtMs = null
    if (proc) {
      try { proc.kill('SIGTERM') } catch { /* already exited */ }
    }
    return this.status()
  }

  status(): CaffeinateStatus {
    return {
      active: this.child !== null,
      pid: this.child?.pid ?? null,
      mode: this.preventSystemSleepOnAc ? 'system_ac' : 'idle',
      startedAtMs: this.startedAtMs,
      supported: this.supported,
    }
  }
}
