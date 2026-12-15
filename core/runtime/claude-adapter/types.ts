import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { StringDecoder } from 'node:string_decoder'
import type { EgressBroker } from '../../security/egress-broker.ts'
import type { AsyncEventQueue, RuntimeEvent, RuntimeSessionHandle, RuntimeStartInput } from '../adapter.ts'
import type { SandboxBinaryResolver, SandboxCommandRunner } from '../sandbox.ts'

export type ClaudeSpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

export interface ClaudeRuntimeAdapterOptions {
  id?: string
  defaultCommand?: string
  spawnFn?: ClaudeSpawnFn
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

export interface ClaudeSessionState {
  handle: RuntimeSessionHandle
  child: ChildProcess
  queue: AsyncEventQueue<RuntimeEvent>
  stdoutBuf: string
  stdoutDecoder: StringDecoder
  toolNamesById: Map<string, string>
  streamedOutputText: string
  streamedReasoningText: string
  startInput: RuntimeStartInput
  usedTokens: number
  tempDir?: string
  timeoutTimer?: NodeJS.Timeout
  startedEmitted: boolean
  initSessionEmitted: boolean
  completedEmitted: boolean
  aborted: boolean
  disposed: boolean
  exitedEmitted: boolean
}
