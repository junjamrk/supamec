import type { PostTurnEvolutionPayload } from '../chief/stage-types.ts'
import type { ActionIntent, Change } from '../domain.ts'
import type { OutcomeEvidence } from '../ports.ts'
import type { SandboxBinaryResolver, SandboxCommandRunner } from '../runtime/sandbox.ts'
import type { EgressBroker } from '../security/egress-broker.ts'

export const HOOK_EVENT_NAMES = [
  'onEventIngested',
  'onSessionStart',
  'onSessionEnd',
  'onTurnStart',
  'onTurnEnd',
  'beforeToolCall',
  'afterToolCall',
  'beforeMemoryWrite',
  'onMemoryRead',
  'beforeDraftCreate',
  'beforeOutboundSubmit',
  'afterOutboundSend',
  'onSubagentSpawn',
  'onSubagentStop',
] as const

export type HookEventName = (typeof HOOK_EVENT_NAMES)[number]
export const INTERNAL_HOOK_EVENT_NAMES = ['outbound.owner_replied', 'capture_window.request', 'chief.post_turn_evolution'] as const
export type InternalHookEventName = (typeof INTERNAL_HOOK_EVENT_NAMES)[number]
export type AnyHookEventName = HookEventName | InternalHookEventName

export interface OutboundOwnerRepliedPayload { owner: string; stream: string; conversationId?: string | null; channel?: string; replyText?: string; repliedAt?: number }
export interface CaptureWindowRequestPayload { requestId: string; owner?: string; appName?: string; windowTitle?: string; reason?: string; requestedAt: number }

export interface EventIngestedHookPayload {
  source: string
  stream: string
  change: Change
  receivedAt: number
}

export interface SessionLifecycleHookPayload {
  runId: string
  sessionId: string
  kind?: string
  runtimeId: string
  role: string
  state: string
  owner?: string
  summary?: string | null
  exitCode?: number | null
}

export interface TurnLifecycleHookPayload {
  runId: string
  sessionId: string
  turn: number
  owner?: string
  model?: string
  summary?: string
}

export interface BeforeToolCallPayload {
  toolName: string
  args: Record<string, unknown>
  owner?: string
  sessionId?: string
  runId?: string
  toolKind?: string
  cwd?: string
  targetUrl?: string
  source?: string
  role?: string
  agentSpecId?: string
}

export interface BeforeToolCallDecision {
  decision?: 'allow' | 'deny' | 'ask'
  block?: boolean
  reason?: string
  args?: Record<string, unknown>
}

export interface AfterToolCallPayload {
  toolName: string
  args: Record<string, unknown>
  result?: unknown
  error?: string
  durationMs?: number
  owner?: string
  sessionId?: string
  runId?: string
}

export interface BeforeMemoryWritePayload {
  owner: string
  brain: 'work' | 'private' | string
  slug?: string
  key?: string
  content?: string
  sensitivity?: string
  trustTag?: string
  origin?: string
}

export interface BeforeMemoryWriteDecision {
  block?: boolean
  reason?: string
  content?: string
}

export interface MemoryReadPayload {
  owner: string
  query: string
  caller?: string
  maxSensitivity?: string
  brainsQueried?: readonly string[]
  hitCount?: number
}

export interface BeforeDraftCreatePayload {
  owner: string
  target: string
  targetKind?: string
  text: string
  sourceRef?: string
  actionKind?: string
}

export interface BeforeDraftCreateDecision {
  block?: boolean
  reason?: string
  text?: string
  metadata?: Record<string, unknown>
}

export interface BeforeOutboundSubmitPayload {
  owner: string
  target: string
  targetKind: string
  text: string
  sourceRef: string
  actionKind?: string
  intent?: unknown
}

export interface BeforeOutboundSubmitDecision {
  block?: boolean
  reason?: string
  text?: string
  metadata?: Record<string, unknown>
}

export interface AfterOutboundSendPayload {
  chatReply?: boolean
  owner: string
  idempotencyKey: string
  channel: string
  target: string
  state: string
  receipt?: string
  evidence?: OutcomeEvidence
  actionIntent?: ActionIntent
}

export interface SubagentLifecyclePayload {
  runId: string
  parentSessionId?: string | null
  sessionId: string
  runtimeId: string
  role: string
  state: string
  summary?: string | null
  exitCode?: number | null
}

export interface HookPayloadMap {
  onEventIngested: EventIngestedHookPayload
  onSessionStart: SessionLifecycleHookPayload
  onSessionEnd: SessionLifecycleHookPayload
  onTurnStart: TurnLifecycleHookPayload
  onTurnEnd: TurnLifecycleHookPayload
  beforeToolCall: BeforeToolCallPayload
  afterToolCall: AfterToolCallPayload
  beforeMemoryWrite: BeforeMemoryWritePayload
  onMemoryRead: MemoryReadPayload
  beforeDraftCreate: BeforeDraftCreatePayload
  beforeOutboundSubmit: BeforeOutboundSubmitPayload
  afterOutboundSend: AfterOutboundSendPayload
  onSubagentSpawn: SubagentLifecyclePayload
  onSubagentStop: SubagentLifecyclePayload
  'outbound.owner_replied': OutboundOwnerRepliedPayload
  'capture_window.request': CaptureWindowRequestPayload
  'chief.post_turn_evolution': PostTurnEvolutionPayload
}

export interface HookResultMap {
  onEventIngested: void
  onSessionStart: void
  onSessionEnd: void
  onTurnStart: void
  onTurnEnd: void
  beforeToolCall: BeforeToolCallDecision | void
  afterToolCall: void
  beforeMemoryWrite: BeforeMemoryWriteDecision | void
  onMemoryRead: void
  beforeDraftCreate: BeforeDraftCreateDecision | void
  beforeOutboundSubmit: BeforeOutboundSubmitDecision | void
  afterOutboundSend: void
  onSubagentSpawn: void
  onSubagentStop: void
  'outbound.owner_replied': void
  'capture_window.request': void
  'chief.post_turn_evolution': void
}

export type HookFailMode = 'closed' | 'open'

export type HookCliRunner = (
  command: string,
  args: readonly string[],
  inputJson: string,
  opts: {
    cwd?: string
    env: Record<string, string>
    timeoutMs: number
    readOnly?: boolean
    allowedDomains?: readonly string[]
    egressBroker?: EgressBroker
    egressSessionToken?: string
    binaryResolver?: SandboxBinaryResolver
    commandRunner?: SandboxCommandRunner
  },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>

export type HookRegistration<E extends AnyHookEventName = AnyHookEventName> =
  | {
      id: string
      event: E
      priority?: number
      timeoutMs?: number
      failMode?: HookFailMode
      kind: 'in_process'
      handler: (payload: HookPayloadMap[E]) => Promise<HookResultMap[E]> | HookResultMap[E]
    }
  | {
      id: string
      event: E
      priority?: number
      timeoutMs?: number
      failMode?: HookFailMode
      kind: 'cli'
      command: string
      args?: readonly string[]
      cwd?: string
      envAllowlist?: Record<string, string>
      readOnly?: boolean
      allowedDomains?: readonly string[]
      egressBroker?: EgressBroker
      egressSessionToken?: string
      binaryResolver?: SandboxBinaryResolver
      commandRunner?: SandboxCommandRunner
      runner?: HookCliRunner
    }
  | {
      id: string
      event: E
      priority?: number
      timeoutMs?: number
      failMode?: HookFailMode
      kind: 'http'
      url: string
      headers?: Record<string, string>
      transport?: typeof fetch
      allowLoopback?: boolean
      dnsResolver?: (hostname: string) => Promise<string[]>
    }

export type AnyHookRegistration = {
  [K in AnyHookEventName]: HookRegistration<K>
}[AnyHookEventName]

export interface HookExecutionFailure {
  hookId: string
  event: AnyHookEventName
  error: string
}
