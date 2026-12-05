import {
  RuntimeSandboxError,
  type RuntimeSandboxErrorCode,
  type RuntimeSandboxErrorOptions,
} from './sandbox-error.ts'

export type SandboxTier = 'seatbelt_ro' | 'seatbelt_rw' | 'srt' | 'microvm' | 'ssh_remote'

export type RuntimeSensitivity = 'normal' | 'l4' | 'unknown'

export interface RuntimeProbeInput {
  cwd?: string
  sandboxTier?: SandboxTier
  workBrainDir?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  skipCanary?: boolean
}

export interface RuntimeProbeResult {
  available: boolean
  version?: string
  missingDependencies?: string[]
  canaryPassed: boolean
  canaryDetail?: string
  supportedTiers: SandboxTier[]
}

export interface RuntimeStartInput {
  sessionId: string
  runId: string
  cwd: string
  worktreePath?: string
  workBrainDir?: string
  model?: string
  prompt: string
  systemPrompt?: string
  sandboxTier: SandboxTier
  maxSensitivity?: RuntimeSensitivity
  nativeSessionId?: string
  envAllowlist?: Record<string, string>
  codexHomeDir?: string
  extraReadAllowlist?: string[]
  extraArgs?: string[]
  command?: string
  commandArgs?: string[]
  homeDir?: string
  baseEnv?: NodeJS.ProcessEnv
  timeoutMs?: number
  skipCanary?: boolean
}

export interface RuntimeSessionHandle {
  sessionId: string
  runId: string
  runtimeId: string
  pid?: number
  pgid?: number
  nativeSessionId?: string
  sandboxTier: SandboxTier
  worktreePath?: string
}

export interface RuntimeSteerInput {
  message: string
  action?: 'steer' | 'conclude_now' | 'rethink'
}

export type RuntimeEvent =
  | {
      type: 'started'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      pid?: number
      pgid?: number
      nativeSessionId?: string
    }
  | {
      type: 'delta'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      text: string
      channel?: 'output' | 'reasoning'
    }
  | {
      type: 'tool_call'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      toolName: string
      callId?: string
      input?: unknown
    }
  | {
      type: 'tool_result'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      toolName: string
      callId?: string
      output?: unknown
      isError?: boolean
    }
  | {
      type: 'steered'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      message: string
    }
  | {
      type: 'completed'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      text?: string
      nativeSessionId?: string
    }
  | {
      type: 'aborted'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      reason: string
    }
  | {
      type: 'error'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      code?: string
      message: string
      fatal?: boolean
    }
  | {
      type: 'exited'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      exitCode: number | null
      signal?: string | null
    }

export interface RuntimeAdapter {
  readonly id: string
  probe(input?: RuntimeProbeInput): Promise<RuntimeProbeResult>
  start(input: RuntimeStartInput): Promise<RuntimeSessionHandle>
  steer(handle: RuntimeSessionHandle, input: RuntimeSteerInput): Promise<void>
  events(handle: RuntimeSessionHandle): AsyncIterable<RuntimeEvent>
  abort(handle: RuntimeSessionHandle, reason?: string): Promise<void>
  dispose(handle: RuntimeSessionHandle): Promise<void>
}

export { RuntimeSandboxError }
export type { RuntimeSandboxErrorCode, RuntimeSandboxErrorOptions }

export class RuntimeRegistry {
  private readonly adapters = new Map<string, RuntimeAdapter>()

  register(adapter: RuntimeAdapter): void {
    const id = adapter.id.trim()
    if (!id) {
      throw new Error('RuntimeAdapter id must be non-empty')
    }
    this.adapters.set(id, adapter)
  }

  unregister(id: string): boolean {
    return this.adapters.delete(id)
  }

  get(id: string): RuntimeAdapter | undefined {
    return this.adapters.get(id)
  }

  require(id: string): RuntimeAdapter {
    const found = this.adapters.get(id)
    if (!found) {
      throw new Error(`RuntimeAdapter not registered: ${id}`)
    }
    return found
  }

  has(id: string): boolean {
    return this.adapters.has(id)
  }

  list(): RuntimeAdapter[] {
    return [...this.adapters.values()]
  }

  async probeAll(input?: RuntimeProbeInput): Promise<Record<string, RuntimeProbeResult>> {
    const out: Record<string, RuntimeProbeResult> = {}
    await Promise.all(
      [...this.adapters.entries()].map(async ([id, adapter]) => {
        out[id] = await adapter.probe(input)
      }),
    )
    return out
  }
}

export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly history: T[] = []
  private readonly maxHistory: number
  private droppedCount = 0
  private readonly waiters: Array<{
    resolve: (result: IteratorResult<T>) => void
    reject: (err: unknown) => void
  }> = []
  private closed = false
  private failure: unknown = undefined

  constructor(maxHistory = 10_000) {
    this.maxHistory = Math.max(1, maxHistory)
  }

  push(item: T): void {
    if (this.closed) return
    if (this.history.length >= this.maxHistory) {
      this.history.shift()
      this.droppedCount++
    }
    this.history.push(item)
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!
      waiter.resolve({ value: item, done: false })
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!
      waiter.resolve({ value: undefined as unknown as T, done: true })
    }
  }

  fail(err: unknown): void {
    if (this.closed) return
    this.closed = true
    this.failure = err
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!
      waiter.reject(err)
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    let cursor = 0
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (cursor < this.droppedCount) {
          cursor = this.droppedCount
        }
        const localIdx = cursor - this.droppedCount
        if (localIdx < this.history.length) {
          const value = this.history[localIdx]!
          cursor++
          return Promise.resolve({ value, done: false })
        }
        if (this.failure !== undefined) {
          return Promise.reject(this.failure)
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true })
        }
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this.waiters.push({
            resolve: (res) => {
              if (!res.done) {
                cursor = this.droppedCount + this.history.length
              }
              resolve(res)
            },
            reject,
          })
        })
      },
    }
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

export async function terminateProcessGroup(
  pid?: number,
  pgid?: number,
  opts: { graceMs?: number } = {},
): Promise<void> {
  const targetGroup = pgid && pgid > 0 ? pgid : pid && pid > 0 ? pid : undefined
  if (!targetGroup) return

  const sendSignal = (sig: NodeJS.Signals): boolean => {
    try {
      process.kill(-targetGroup, sig)
      return true
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ESRCH') {
        if (pid && pid > 0) {
          try {
            process.kill(pid, sig)
            return true
          } catch {
            return false
          }
        }
        return false
      }
      if (pid && pid > 0) {
        try {
          process.kill(pid, sig)
          return true
        } catch {
          return false
        }
      }
      return false
    }
  }

  if (!sendSignal('SIGTERM')) {
    return
  }

  const graceMs = opts.graceMs ?? 300
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    if (!isProcessAlive(targetGroup) && (!pid || !isProcessAlive(pid))) {
      return
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 25)
      t.unref?.()
    })
  }

  sendSignal('SIGKILL')
}
