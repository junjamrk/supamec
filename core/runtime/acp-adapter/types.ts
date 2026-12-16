import type { ClientConnection } from '@agentclientprotocol/sdk'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { AsyncEventQueue, RuntimeEvent, RuntimeSessionHandle } from '../adapter.ts'
import type { SandboxBinaryResolver } from '../sandbox.ts'
import type { SelectControl } from './protocol.ts'

export type SpawnProcessFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

/** One ACP agent the owner registered (for example `codex-acp` or `claude-agent-acp`). */
export interface AcpAgentConfig {
  /** Registry id; user agents register as `acp:<name>`. */
  id: string
  command: string
  args?: readonly string[]
  /** Environment the owner configured for this agent, such as its own credentials. */
  env?: Readonly<Record<string, string>>
  /** Session mode to run in; it must be one in which the agent still asks before acting. */
  mode?: string
}

export interface AcpRuntimeAdapterOptions extends Partial<AcpAgentConfig> {
  rpcTimeoutMs?: number
  /** How long a cancelled turn may take to report `cancelled` before the process is torn down. */
  cancelGraceMs?: number
  spawnFn?: SpawnProcessFn
  binaryResolver?: SandboxBinaryResolver
}

export type TurnEnd = 'steer' | 'abort' | 'timeout'

export interface AcpTurn {
  /** Aborting it answers every pending permission prompt of this turn with `cancelled`. */
  readonly controller: AbortController
  /** Permission prompts of this turn still being answered. */
  readonly permissions: Set<Promise<unknown>>
  done: Promise<void>
  text: string
  endedBy?: TurnEnd
  endReason?: string
}

export interface AcpSessionState {
  handle: RuntimeSessionHandle
  child: ChildProcess
  connection: ClientConnection
  queue: AsyncEventQueue<RuntimeEvent>
  /** Root every agent file request is confined to. */
  root: string
  nativeSessionId: string
  /** True while `session/load` replays history the host has already seen. */
  replaying: boolean
  model: SelectControl | null
  turn: AcpTurn | null
  turnTimeoutMs?: number
  timeoutTimer?: NodeJS.Timeout
  closing: boolean
  disposed: boolean
  exited: boolean
}
