import { immutableSet } from '../sdk/collections.ts'
import { runSandboxedCommand } from '../runtime/sandbox.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import { assertSafeHttpUrl, assertSafeHttpUrlSync, isPrivateOrBlockedHookIp } from './ssrf.ts'
import {
  HOOK_EVENT_NAMES,
  INTERNAL_HOOK_EVENT_NAMES,
  type AnyHookEventName,
  type AnyHookRegistration,
  type BeforeDraftCreatePayload,
  type BeforeMemoryWritePayload,
  type BeforeOutboundSubmitPayload,
  type BeforeToolCallPayload,
  type HookCliRunner,
  type HookExecutionFailure,
  type HookFailMode,
  type HookPayloadMap,
  type HookRegistration,
  type HookResultMap,
} from './types.ts'

export {
  HOOK_EVENT_NAMES,
  INTERNAL_HOOK_EVENT_NAMES,
  type AfterOutboundSendPayload,
  type AfterToolCallPayload,
  type AnyHookEventName,
  type AnyHookRegistration,
  type BeforeDraftCreateDecision,
  type BeforeDraftCreatePayload,
  type BeforeMemoryWriteDecision,
  type BeforeMemoryWritePayload,
  type BeforeOutboundSubmitDecision,
  type BeforeOutboundSubmitPayload,
  type BeforeToolCallDecision,
  type BeforeToolCallPayload,
  type CaptureWindowRequestPayload,
  type EventIngestedHookPayload,
  type HookCliRunner,
  type HookEventName,
  type HookExecutionFailure,
  type HookFailMode,
  type HookPayloadMap,
  type HookRegistration,
  type HookResultMap,
  type InternalHookEventName,
  type MemoryReadPayload,
  type OutboundOwnerRepliedPayload,
  type SessionLifecycleHookPayload,
  type SubagentLifecyclePayload,
  type TurnLifecycleHookPayload,
} from './types.ts'
export { assertSafeHttpUrl, assertSafeHttpUrlSync, isPrivateOrBlockedHookIp }

const DEFAULT_HOOK_TIMEOUT_MS = 5_000

const FAIL_CLOSED_BY_DEFAULT = immutableSet<AnyHookEventName>([
  'beforeToolCall',
  'beforeMemoryWrite',
  'beforeDraftCreate',
  'beforeOutboundSubmit',
])

const SANDBOXED_HOOK_ENV_ALLOWLIST = immutableSet<string>([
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
  const hasBroker = Boolean(opts.allowedDomains?.length && opts.egressBroker)
  let token = hasBroker ? opts.egressSessionToken : undefined
  if (hasBroker && !token && opts.egressBroker) {
    try {
      token = opts.egressBroker.mintSessionToken({ toolName: 'hook-cli', allowedDomains: opts.allowedDomains, ttlMs: opts.timeoutMs + 10_000 })
    } catch { /* broker without sessionTokenSecret */ }
  }
  const res = await runSandboxedCommand({
    cwd: opts.cwd ?? process.cwd(),
    command,
    args,
    readOnly: opts.readOnly ?? true,
    allowNetwork: false,
    ...(hasBroker && opts.egressBroker ? {
      loopbackProxyPort: opts.egressBroker.loopbackPort ?? undefined,
      udsProxySocketPath: opts.egressBroker.socketPath,
      caCertPath: opts.egressBroker.caCertPath ?? undefined,
      egressSessionToken: token,
    } : {}),
    envAllowlist: { ...opts.env, ...(token ? { MEC_SESSION_TOKEN: token } : {}), MEC_HOOK_PAYLOAD: inputJson },
    runtimeId: 'hook-cli',
    timeoutMs: opts.timeoutMs,
    binaryResolver: opts.binaryResolver,
    commandRunner: opts.commandRunner,
  })
  return { exitCode: res.exitCode ?? 1, stdout: res.stdout, stderr: res.stderr }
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

/**
 * 14-event unified HookBus supporting in-process, sandboxed CLI, and HTTP hook executors,
 * per-hook timeout & fail-closed/fail-open semantics.
 */
export class HookBus {
  private readonly hooksByEvent = new Map<AnyHookEventName, Array<HookRegistration>>()
  private subSeq = 0

  subscribe<E extends AnyHookEventName>(
    event: E,
    handler: (payload: HookPayloadMap[E]) => Promise<HookResultMap[E]> | HookResultMap[E],
    opts?: { id?: string; priority?: number; failMode?: HookFailMode },
  ): () => void {
    const id = opts?.id ?? `sub:${String(event)}:${++this.subSeq}`
    return this.register({ id, event, kind: 'in_process', handler, priority: opts?.priority, failMode: opts?.failMode })
  }

  register<E extends AnyHookEventName>(hook: HookRegistration<E>): () => void
  register(hook: AnyHookRegistration): () => void
  register(hook: AnyHookRegistration): () => void {
    if (!hook.id.trim()) {
      throw new Error('Hook id must be non-empty')
    }
    if (hook.kind === 'http') {
      assertSafeHttpUrlSync(hook.url, { allowLoopback: hook.allowLoopback })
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

  registerChecked<E extends AnyHookEventName>(hook: HookRegistration<E>): Promise<() => void>
  registerChecked(hook: AnyHookRegistration): Promise<() => void>
  async registerChecked(hook: AnyHookRegistration): Promise<() => void> {
    if (hook.kind === 'http') {
      await assertSafeHttpUrl(hook.url, { allowLoopback: hook.allowLoopback, dnsResolver: hook.dnsResolver })
    }
    return this.register(hook)
  }

  unregister(event: AnyHookEventName, hookId: string): boolean {
    const list = this.hooksByEvent.get(event)
    if (!list) return false
    const idx = list.findIndex(h => h.id === hookId)
    if (idx === -1) return false
    list.splice(idx, 1)
    return true
  }

  list(event?: AnyHookEventName): HookRegistration[] {
    if (event) return [...(this.hooksByEvent.get(event) ?? [])]
    const all: HookRegistration[] = []
    for (const ev of HOOK_EVENT_NAMES) all.push(...(this.hooksByEvent.get(ev) ?? []))
    for (const ev of INTERNAL_HOOK_EVENT_NAMES) all.push(...(this.hooksByEvent.get(ev) ?? []))
    return all
  }

  private async invokeSingle<E extends AnyHookEventName>(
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
        readOnly: hook.readOnly,
        allowedDomains: hook.allowedDomains,
        egressBroker: hook.egressBroker,
        egressSessionToken: hook.egressSessionToken,
        binaryResolver: hook.binaryResolver,
        commandRunner: hook.commandRunner,
      })
      if (res.exitCode !== 0) {
        throw new Error(`CLI hook '${hook.id}' exited with ${res.exitCode}: ${res.stderr.trim() || 'failed'}`)
      }
      const trimmed = res.stdout.trim()
      if (!trimmed) return undefined as HookResultMap[E]
      return JSON.parse(trimmed) as HookResultMap[E]
    }
    await assertSafeHttpUrl(hook.url, {
      allowLoopback: hook.allowLoopback,
      dnsResolver: hook.dnsResolver,
    })
    const fetchImpl = hook.transport ?? fetch
    const res = await fetchImpl(hook.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(hook.headers ?? {}),
      },
      body: JSON.stringify({ event: hook.event, payload }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.redirected || (res.status >= 300 && res.status < 400)) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId: 'hook-http',
        detail: `HTTP hook '${hook.id}' attempted forbidden redirect (status ${res.status})`,
      })
    }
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
          return { blocked: true, reason: res.reason ?? `Blocked by hook '${hook.id}'`, blockedBy: hook.id, text, metadata }
        }
      } catch (err) {
        if (this.resolveFailMode(hook) === 'closed') {
          return { blocked: true, reason: err instanceof Error ? err.message : String(err), blockedBy: hook.id, text, metadata }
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
          return { blocked: true, reason: res.reason ?? `Blocked by hook '${hook.id}'`, blockedBy: hook.id, text, metadata }
        }
      } catch (err) {
        if (this.resolveFailMode(hook) === 'closed') {
          return { blocked: true, reason: err instanceof Error ? err.message : String(err), blockedBy: hook.id, text, metadata }
        }
      }
    }
    return { blocked: false, text, metadata }
  }

  async emit<E extends Exclude<AnyHookEventName, 'beforeToolCall' | 'beforeMemoryWrite' | 'beforeDraftCreate' | 'beforeOutboundSubmit'>>(
    event: E,
    payload: HookPayloadMap[E],
  ): Promise<HookExecutionFailure[]> {
    const errors: HookExecutionFailure[] = []

    for (const hook of this.hooksByEvent.get(event) ?? []) {
      try {
        await this.invokeSingle(hook as HookRegistration<E>, payload)
      } catch (err) {
        if (this.resolveFailMode(hook) === 'closed') throw err
        errors.push({ hookId: hook.id, event, error: err instanceof Error ? err.message : String(err) })
      }
    }
    return errors
  }
}
