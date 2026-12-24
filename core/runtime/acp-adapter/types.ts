import type { ClientConnection } from '@agentclientprotocol/sdk'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { ModelPricing } from '../../model/router/types.ts'
import type { UsageLedger } from '../../model/usage.ts'
import type { AsyncEventQueue, RuntimeEvent, RuntimePermissionBridge, RuntimeSessionHandle } from '../adapter.ts'
import type { SandboxBinaryResolver } from '../sandbox.ts'
import type { AcpToolScope, AcpWorkspace } from './client-policy.ts'
import type { SelectControl } from './protocol.ts'

export interface AcpUsageAttribution {
  readonly provider: string
  readonly sourceKind: 'metered' | 'local' | 'subscription'
  readonly program?: string
  readonly pricing?: ModelPricing
  readonly resolvePricing?: (model: string) => ModelPricing | undefined
}

/** `confineTo` lists the only folders the process may write to. */
export type AgentSpawnOptions = SpawnOptions & { confineTo?: readonly string[] }

export type SpawnProcessFn = (
  command: string,
  args: readonly string[],
  options: AgentSpawnOptions,
) => ChildProcess

/** One ACP agent registered by the owner. */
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
  /** 代理不保存会话时，仅在当前进程中使用协议会话号。 */
  ephemeral?: boolean
  getUsage?: () => UsageLedger | undefined
  /** Optional usage attribution for API-key-injected ACP adapters (metered/local provider + pricing). */
  usageAttribution?: AcpUsageAttribution
  /** Internal flag set ONLY by KeyInjectedAgentAdapter after verifying a strict loopback endpoint. */
  allowLocalOnlyL4?: boolean
  /** Set when `spawnFn` confines the process to what the session's permission allows. */
  confined?: boolean
  /** Refuses to run or switch to a model the owner's sign-in does not cover here. */
  refuseModel?: (model?: string) => boolean
  /** What the agent writes before a model's name. Core uses the bare name everywhere else. */
  modelPrefix?: string
  rpcTimeoutMs?: number
  /** How long a cancelled turn may take to report `cancelled` before the process is torn down. */
  cancelGraceMs?: number
  spawnFn?: SpawnProcessFn
  binaryResolver?: SandboxBinaryResolver
}

/** The reason of a turn the agent itself gave up, as some do after a refused tool. */
export const AGENT_CANCELLED_TURN = 'agent cancelled the turn'

export type TurnEnd = 'steer' | 'abort' | 'timeout'

export interface AcpTurn {
  /** Aborting it answers every pending permission prompt of this turn with `cancelled`. */
  readonly controller: AbortController
  /** Permission prompts of this turn still being answered. */
  readonly permissions: Set<Promise<unknown>>
  readonly toolScopes: Map<string, AcpToolScope>
  /** Calls to Core's own tools and the names of the others; later updates of a call may omit its name. */
  readonly tools: Map<string, { name: string; core: boolean }>
  readonly writeGrants: Map<string, string>
  /** Snapshot of model & pricing captured when the turn starts so mid-turn switchModel never mixes tariffs. */
  readonly activeModel: string
  readonly pricing?: ModelPricing
  done: Promise<void>
  text: string
  endedBy?: TurnEnd
  endReason?: string
}

export interface AcpSessionState {
  handle: RuntimeSessionHandle
  usagePurpose: 'chief' | 'assistant'
  child: ChildProcess
  connection: ClientConnection
  queue: AsyncEventQueue<RuntimeEvent>
  workspace: AcpWorkspace
  nativeSessionId: string
  /** True while `session/load` replays history the host has already seen. */
  replaying: boolean
  model: SelectControl | null
  turn: AcpTurn | null
  turnTimeoutMs?: number
  permissionBridge?: RuntimePermissionBridge
  readOnly: boolean
  coreMounted: boolean
  timeoutTimer?: NodeJS.Timeout
  closing: boolean
  disposed: boolean
  exited: boolean
  warmIdle?: boolean
}
