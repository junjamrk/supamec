import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { StringDecoder } from 'node:string_decoder'
import type { AsyncEventQueue, RuntimeEvent, RuntimeSessionHandle } from '../adapter.ts'
import type { SandboxBinaryResolver, SandboxCommandRunner } from '../sandbox/env.ts'

export type PtySpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface NodePtyProcess {
  readonly pid: number
  onData(listener: (data: string) => void): unknown
  onExit(listener: (ev: { exitCode: number; signal?: number }) => void): unknown
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
}

export interface NodePtyModule {
  spawn(
    file: string,
    args: string[] | string,
    options: {
      name?: string
      cols?: number
      rows?: number
      cwd?: string
      env?: Record<string, string | undefined>
    },
  ): NodePtyProcess
}

export type NodePtyLoader = () => Promise<NodePtyModule | null>

export interface PtyRuntimeAdapterOptions {
  id?: string
  defaultCommand?: string
  defaultArgs?: readonly string[]
  defaultCols?: number
  defaultRows?: number
  nodePtyLoader?: NodePtyLoader
  spawnFn?: PtySpawnFn
  binaryResolver?: SandboxBinaryResolver
  probeRunner?: SandboxCommandRunner
  platform?: NodeJS.Platform
}

export interface PtySessionState {
  transport: 'node_pty' | 'native_pty' | 'pipe'
  handle: RuntimeSessionHandle
  child?: ChildProcess
  ptyProcess?: NodePtyProcess
  winsizePath?: string
  queue: AsyncEventQueue<RuntimeEvent>
  stdoutDecoder: StringDecoder
  stderrDecoder: StringDecoder
  outputBuf: string
  tempDir: string
  timeoutTimer?: NodeJS.Timeout
  aborted: boolean
  disposed: boolean
  exitedEmitted: boolean
}

export async function defaultNodePtyLoader(): Promise<NodePtyModule | null> {
  try {
    const pkgName = 'node-pty'
    const mod = await import(/* @vite-ignore */ pkgName) as unknown as NodePtyModule
    return mod && typeof mod.spawn === 'function' ? mod : null
  } catch {
    return null
  }
}
