import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Change } from '../domain.ts'

const execFileAsync = promisify(execFile)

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
  owner: string
  idempotencyKey: string
  channel: string
  target: string
  state: string
  receipt?: string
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
}

export type HookFailMode = 'closed' | 'open'

export type HookCliRunner = (
  command: string,
  args: readonly string[],
  inputJson: string,
  opts: { cwd?: string; env: Record<string, string>; timeoutMs: number },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>

export type HookRegistration<E extends HookEventName = HookEventName> =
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
    }

export interface HookExecutionFailure {
  hookId: string
  event: HookEventName
  error: string
}

const DEFAULT_HOOK_TIMEOUT_MS = 5_000

const FAIL_CLOSED_BY_DEFAULT = new Set<HookEventName>([
  'beforeToolCall',
  'beforeMemoryWrite',
  'beforeDraftCreate',
  'beforeOutboundSubmit',
])

const SANDBOXED_HOOK_ENV_ALLOWLIST = new Set<string>([
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
])

function buildSandboxedHookEnv(allowlist?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of SANDBOXED_HOOK_ENV_ALLOWLIST) {
    const val = process.env[key]
    if (typeof val === 'string' && val.length > 0) {
      out[key] = val
    }
  }
  out.GIT_CONFIG_GLOBAL = '/dev/null'
  out.GIT_CONFIG_NOSYSTEM = '1'
  out.GIT_TERMINAL_PROMPT = '0'
  if (allowlist) {
    for (const [k, v] of Object.entries(allowlist)) {
      if (!/token|secret|key|password|auth/iu.test(k)) {
        out[k] = v
      }
    }
  }
  return out
}

const defaultCliRunner: HookCliRunner = async (command, args, inputJson, opts) => {
  try {
    const { stdout, stderr } = await execFileAsync(command, [...args], {
      cwd: opts.cwd,
      env: { ...opts.env, SUPAMEC_HOOK_PAYLOAD: inputJson },
      timeout: opts.timeoutMs,
      maxBuffer: 256 * 1024,
    })
    return { exitCode: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string }
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? e.message ?? ''),
    }
  }
}

async function runWithTimeout<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Hook '${label}' timed out after ${timeoutMs}ms`)), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export interface LegacyPluginRegistryLike {
  runBeforeToolCall(ctx: {
    toolName: string
    args: Record<string, unknown>
    owner?: string
    sessionId?: string
    runId?: string
  }): Promise<{ blocked: boolean; reason?: string; blockedBy?: string; args: Record<string, unknown> }>
  runAfterToolCall(ctx: {
    toolName: string
    args: Record<string, unknown>
    result?: unknown
    error?: string
    durationMs?: number
    owner?: string
    sessionId?: string
    runId?: string
  }): Promise<Array<{ pluginId: string; hook: string; error: string }>>
  runOnEventIngested(ctx: EventIngestedHookPayload): Promise<Array<{ pluginId: string; hook: string; error: string }>>
  runOnSessionCompleted(ctx: {
    runId: string
    sessionId: string
    runtimeId: string
    role: string
    state: string
    summary?: string | null
    exitCode?: number | null
  }): Promise<Array<{ pluginId: string; hook: string; error: string }>>
  runBeforeDraftSubmit(ctx: {
    owner: string
    target: string
    targetKind: string
    text: string
    sourceRef: string
    actionKind?: string
    intent?: unknown
  }): Promise<{ blocked: boolean; reason?: string; blockedBy?: string; text: string; metadata: Record<string, unknown> }>
}

/**
 * 14-event unified HookBus supporting in-process, sandboxed CLI, and HTTP hook executors,
 * per-hook timeout & fail-closed/fail-open semantics, and a bridge to legacy 5-hook PluginRegistry plugins.
 */
export class HookBus {
  private readonly hooksByEvent = new Map<HookEventName, Array<HookRegistration>>()
  private legacyRegistry: LegacyPluginRegistryLike | null = null

  register<E extends HookEventName>(hook: HookRegistration<E>): () => void {
    if (!hook.id.trim()) {
      throw new Error('Hook id must be non-empty')
    }
    const list = this.hooksByEvent.get(hook.event) ?? []
    if (list.some(h => h.id === hook.id)) {
      throw new Error(`Duplicate hook id '${hook.id}' on event '${hook.event}'`)
    }
    list.push(hook as HookRegistration)
    list.sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100) || a.id.localeCompare(b.id))
    this.hooksByEvent.set(hook.event, list)
    return () => this.unregister(hook.event, hook.id)
  }

  unregister(event: HookEventName, hookId: string): boolean {
    const list = this.hooksByEvent.get(event)
    if (!list) return false
    const idx = list.findIndex(h => h.id === hookId)
    if (idx === -1) return false
    list.splice(idx, 1)
    return true
  }

  list(event?: HookEventName): HookRegistration[] {
    if (event) {
      return [...(this.hooksByEvent.get(event) ?? [])]
    }
    const all: HookRegistration[] = []
    for (const ev of HOOK_EVENT_NAMES) {
      all.push(...(this.hooksByEvent.get(ev) ?? []))
    }
    return all
  }

  attachLegacyPluginRegistry(registry: LegacyPluginRegistryLike | null): void {
    this.legacyRegistry = registry
  }

  private async invokeSingle<E extends HookEventName>(
    hook: HookRegistration<E>,
    payload: HookPayloadMap[E],
  ): Promise<HookResultMap[E]> {
    const timeoutMs = Math.max(50, Math.min(30_000, hook.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS))
    if (hook.kind === 'in_process') {
      return await runWithTimeout(Promise.resolve(hook.handler(payload)), timeoutMs, hook.id)
    }
    if (hook.kind === 'cli') {
      const runner = hook.runner ?? defaultCliRunner
      const res = await runner(hook.command, hook.args ?? [], JSON.stringify({ event: hook.event, payload }), {
        cwd: hook.cwd,
        env: buildSandboxedHookEnv(hook.envAllowlist),
        timeoutMs,
      })
      if (res.exitCode !== 0) {
        throw new Error(`CLI hook '${hook.id}' exited with ${res.exitCode}: ${res.stderr.trim() || 'failed'}`)
      }
      const trimmed = res.stdout.trim()
      if (!trimmed) return undefined as HookResultMap[E]
      return JSON.parse(trimmed) as HookResultMap[E]
    }
    const fetchImpl = hook.transport ?? fetch
    const res = await fetchImpl(hook.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(hook.headers ?? {}),
      },
      body: JSON.stringify({ event: hook.event, payload }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) {
      throw new Error(`HTTP hook '${hook.id}' returned status ${res.status}`)
    }
    const text = await res.text()
    if (!text.trim()) return undefined as HookResultMap[E]
    return JSON.parse(text) as HookResultMap[E]
  }

  private resolveFailMode(hook: HookRegistration): HookFailMode {
    return hook.failMode ?? (FAIL_CLOSED_BY_DEFAULT.has(hook.event) ? 'closed' : 'open')
  }

  async emitBeforeToolCall(payload: BeforeToolCallPayload): Promise<{
    blocked: boolean
    decision: 'allow' | 'deny' | 'ask'
    reason?: string
    blockedBy?: string
    args: Record<string, unknown>
  }> {
    let currentArgs = { ...payload.args }
    if (this.legacyRegistry) {
      const legacy = await this.legacyRegistry.runBeforeToolCall({
        toolName: payload.toolName,
        args: currentArgs,
        owner: payload.owner,
        sessionId: payload.sessionId,
        runId: payload.runId,
      })
      if (legacy.blocked) {
        return {
          blocked: true,
          decision: 'deny',
          reason: legacy.reason,
          blockedBy: legacy.blockedBy,
          args: legacy.args,
        }
      }
      currentArgs = { ...legacy.args }
    }

    for (const hook of this.hooksByEvent.get('beforeToolCall') ?? []) {
      try {
        const res = await this.invokeSingle(hook as HookRegistration<'beforeToolCall'>, {
          ...payload,
          args: currentArgs,
        })
        if (!res) continue
        if (res.args) {
          currentArgs = { ...res.args }
        }
        if (res.block || res.decision === 'deny' || res.decision === 'ask') {
          const decision = res.decision === 'ask' ? 'ask' : 'deny'
          return {
            blocked: true,
            decision,
            reason: res.reason ?? `Blocked by hook '${hook.id}' (${decision})`,
            blockedBy: hook.id,
            args: currentArgs,
          }
        }
      } catch (err) {
        if (this.resolveFailMode(hook) === 'closed') {
          return {
            blocked: true,
            decision: 'deny',
            reason: err instanceof Error ? err.message : String(err),
            blockedBy: hook.id,
            args: currentArgs,
          }
        }
      }
    }
    return { blocked: false, decision: 'allow', args: currentArgs }
  }

  async emitBeforeMemoryWrite(payload: BeforeMemoryWritePayload): Promise<{
    blocked: boolean
    reason?: string
    blockedBy?: string
    content?: string
  }> {
    let content = payload.content
    for (const hook of this.hooksByEvent.get('beforeMemoryWrite') ?? []) {
      try {
        const res = await this.invokeSingle(hook as HookRegistration<'beforeMemoryWrite'>, {
          ...payload,
          ...(content !== undefined ? { content } : {}),
        })
        if (!res) continue
        if (typeof res.content === 'string') {
          content = res.content
        }
        if (res.block) {
          return {
            blocked: true,
            reason: res.reason ?? `Blocked by hook '${hook.id}'`,
            blockedBy: hook.id,
            content,
          }
        }
      } catch (err) {
        if (this.resolveFailMode(hook) === 'closed') {
          return {
            blocked: true,
            reason: err instanceof Error ? err.message : String(err),
            blockedBy: hook.id,
            content,
          }
        }
      }
    }
    return { blocked: false, ...(content !== undefined ? { content } : {}) }
  }

  async emitBeforeDraftCreate(payload: BeforeDraftCreatePayload): Promise<{
    blocked: boolean
    reason?: string
    blockedBy?: string
    text: string
    metadata: Record<string, unknown>
  }> {
    let text = payload.text
    const metadata: Record<string, unknown> = {}
    for (const hook of this.hooksByEvent.get('beforeDraftCreate') ?? []) {
      try {
        const res = await this.invokeSingle(hook as HookRegistration<'beforeDraftCreate'>, {
          ...payload,
          text,
        })
        if (!res) continue
        if (typeof res.text === 'string') text = res.text
        if (res.metadata) Object.assign(metadata, res.metadata)
        if (res.block) {
          return {
            blocked: true,
            reason: res.reason ?? `Blocked by hook '${hook.id}'`,
            blockedBy: hook.id,
            text,
            metadata,
          }
        }
      } catch (err) {
        if (this.resolveFailMode(hook) === 'closed') {
          return {
            blocked: true,
            reason: err instanceof Error ? err.message : String(err),
            blockedBy: hook.id,
            text,
            metadata,
          }
        }
      }
    }
    return { blocked: false, text, metadata }
  }

  async emitBeforeOutboundSubmit(payload: BeforeOutboundSubmitPayload): Promise<{
    blocked: boolean
    reason?: string
    blockedBy?: string
    text: string
    metadata: Record<string, unknown>
  }> {
    let text = payload.text
    const metadata: Record<string, unknown> = {}
    if (this.legacyRegistry) {
      const legacy = await this.legacyRegistry.runBeforeDraftSubmit({ ...payload, text })
      Object.assign(metadata, legacy.metadata)
      if (legacy.blocked) {
        return {
          blocked: true,
          reason: legacy.reason,
          blockedBy: legacy.blockedBy,
          text: legacy.text,
          metadata,
        }
      }
      text = legacy.text
    }

    for (const hook of this.hooksByEvent.get('beforeOutboundSubmit') ?? []) {
      try {
        const res = await this.invokeSingle(hook as HookRegistration<'beforeOutboundSubmit'>, {
          ...payload,
          text,
        })
        if (!res) continue
        if (typeof res.text === 'string') text = res.text
        if (res.metadata) Object.assign(metadata, res.metadata)
        if (res.block) {
          return {
            blocked: true,
            reason: res.reason ?? `Blocked by hook '${hook.id}'`,
            blockedBy: hook.id,
            text,
            metadata,
          }
        }
      } catch (err) {
        if (this.resolveFailMode(hook) === 'closed') {
          return {
            blocked: true,
            reason: err instanceof Error ? err.message : String(err),
            blockedBy: hook.id,
            text,
            metadata,
          }
        }
      }
    }
    return { blocked: false, text, metadata }
  }

  async emit<E extends Exclude<HookEventName, 'beforeToolCall' | 'beforeMemoryWrite' | 'beforeDraftCreate' | 'beforeOutboundSubmit'>>(
    event: E,
    payload: HookPayloadMap[E],
  ): Promise<HookExecutionFailure[]> {
    const errors: HookExecutionFailure[] = []

    if (this.legacyRegistry) {
      if (event === 'onEventIngested') {
        const errs = await this.legacyRegistry.runOnEventIngested(payload as EventIngestedHookPayload)
        for (const e of errs) errors.push({ hookId: e.pluginId, event, error: e.error })
      } else if (event === 'afterToolCall') {
        const errs = await this.legacyRegistry.runAfterToolCall(payload as AfterToolCallPayload)
        for (const e of errs) errors.push({ hookId: e.pluginId, event, error: e.error })
      } else if (event === 'onSubagentStop' || event === 'onSessionEnd') {
        const p = payload as SubagentLifecyclePayload | SessionLifecycleHookPayload
        const errs = await this.legacyRegistry.runOnSessionCompleted({
          runId: p.runId,
          sessionId: p.sessionId,
          runtimeId: p.runtimeId,
          role: p.role,
          state: p.state,
          summary: p.summary,
          exitCode: p.exitCode,
        })
        for (const e of errs) errors.push({ hookId: e.pluginId, event, error: e.error })
      }
    }

    for (const hook of this.hooksByEvent.get(event) ?? []) {
      try {
        await this.invokeSingle(hook as HookRegistration<E>, payload)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (this.resolveFailMode(hook) === 'closed') {
          throw err
        }
        errors.push({ hookId: hook.id, event, error: message })
      }
    }
    return errors
  }
}

export function bridgePluginRegistryToHookBus(
  registry: LegacyPluginRegistryLike,
  bus: HookBus,
): HookBus {
  bus.attachLegacyPluginRegistry(registry)
  return bus
}
