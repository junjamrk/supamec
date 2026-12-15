import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { StringDecoder } from 'node:string_decoder'
import type { EgressBroker } from '../../security/egress-broker.ts'
import type { AsyncEventQueue, RuntimeEvent, RuntimeSessionHandle } from '../adapter.ts'
import type { SandboxBinaryResolver, SandboxCommandRunner } from '../sandbox.ts'

export type CodexSpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

export interface CodexRuntimeAdapterOptions {
  id?: string
  defaultCommand?: string
  rpcTimeoutMs?: number
  spawnFn?: CodexSpawnFn
  binaryResolver?: SandboxBinaryResolver
  probeRunner?: SandboxCommandRunner
  wrapWithSeatbelt?: boolean
  platform?: NodeJS.Platform
  mcpServerUrl?: string
  mcpPort?: number
  egressBroker?: EgressBroker
  providerHost?: string
  apiKeyVaultKey?: string
}

export interface PendingRpc {
  method: string
  resolve: (result: Record<string, unknown>) => void
  reject: (err: Error) => void
  onSuccess?: (result: Record<string, unknown>) => void
  timer: NodeJS.Timeout
}

export interface CodexTokenUsage {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  totalTokens: number
}

export interface CodexSessionState {
  handle: RuntimeSessionHandle
  child: ChildProcess
  queue: AsyncEventQueue<RuntimeEvent>
  pendingRpcs: Map<number, PendingRpc>
  nextRpcId: number
  stdoutBuf: string
  stdoutDecoder: StringDecoder
  cwd: string
  sandboxMode: 'read-only' | 'workspace-write'
  rpcSandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access'
  approvalPolicy: 'never' | 'on-request' | 'on-failure' | 'untrusted'
  model: string | undefined
  serverTurnId: string | undefined
  itemToolNames: Map<string, string>
  finalText: string
  lastTurnUsage: CodexTokenUsage | null
  usedTokens: number
  tempDir?: string
  timeoutTimer?: NodeJS.Timeout
  aborted: boolean
  disposed: boolean
  exitedEmitted: boolean
}
