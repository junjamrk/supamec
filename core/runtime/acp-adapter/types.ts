import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { StringDecoder } from 'node:string_decoder'
import type { AsyncEventQueue, RuntimeEvent, RuntimeSessionHandle } from '../adapter.ts'
import type { SandboxBinaryResolver, SandboxCommandRunner } from '../sandbox.ts'

export type SpawnProcessFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface AcpRuntimeAdapterOptions {
  id?: string
  defaultCommand?: string
  defaultArgs?: readonly string[]
  rpcTimeoutMs?: number
  spawnFn?: SpawnProcessFn
  binaryResolver?: SandboxBinaryResolver
  probeRunner?: SandboxCommandRunner
  wrapWithSeatbelt?: boolean
  platform?: NodeJS.Platform
}

export interface PendingRpc {
  method: string
  resolve: (result: Record<string, unknown>) => void
  reject: (err: Error) => void
  onSuccess?: (result: Record<string, unknown>) => void
  timer: NodeJS.Timeout | null
}

export interface AcpSessionState {
  handle: RuntimeSessionHandle
  child: ChildProcess
  queue: AsyncEventQueue<RuntimeEvent>
  pendingRpcs: Map<number, PendingRpc>
  nextRpcId: number
  stdoutBuf: string
  stdoutDecoder: StringDecoder
  tempDir?: string
  timeoutTimer?: NodeJS.Timeout
  promptTimeoutMs?: number
  systemPrompt?: string
  usedTokens: number
  turnInFlight: boolean
  pendingModelSwitch: string | null
  appliedModel: string | undefined
  aborted: boolean
  disposed: boolean
  completedEmitted: boolean
  exitedEmitted: boolean
}
