import type { AppDataSseFrame } from '../proactivity/scheduler/decision-log.ts'
import type { AppPermissionManifest } from './directory-app-manifest.ts'
import type { SourceItemLifecycleStatus } from '../connectors/declarative-source-schema.ts'
import type { TypedDecisionSpec } from '../reading/decision.ts'
import { APP_LIMITS, type AppAllowance } from './app-process-limits.ts'
import { assertSourceApproved, readApprovedSource } from './app-source-read.ts'
import type { AppProcessHostDeps } from './app-process-spawn.ts'

export interface WorkerRpcDispatchContext {
  readonly appId: string
  readonly deps: AppProcessHostDeps
  readonly now: () => number
  readonly workerTopicUnsubs: Map<string, () => void>
  readonly subscribeWorkerTopic: (topic: string | null, onFrame: (frame: AppDataSseFrame) => void) => () => void
  readonly publishDataFrame: (appId: string, topic: string, payload: unknown) => AppDataSseFrame
  readonly allowance: AppAllowance
  readonly safeWrite: (payload: Record<string, unknown>) => void
}

/**
 * Handles an incoming worker-to-Core JSON-RPC 2.0 call with strict capability enforcement
 * and generation-bound response writing (`safeWrite`).
 */
export async function dispatchWorkerRpcCall(
  ctx: WorkerRpcDispatchContext,
  msg: Record<string, unknown>,
): Promise<void> {
  const id = msg.id
  const method = String(msg.method)
  const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>

  const replyOk = (result: unknown) => {
    if (id !== undefined) ctx.safeWrite({ id, result })
  }
  const replyErr = (code: number, message: string) => {
    if (id !== undefined) ctx.safeWrite({ id, error: { code, message } })
  }

  const install = ctx.deps.storage.getInstall(ctx.deps.owner, ctx.appId)
  if (!install || !install.enabled) return replyErr(-32003, 'App grant inactive')

  if (ctx.allowance.callsInFlight >= APP_LIMITS.callsInFlight) return replyErr(-32005, 'Too many calls at once')
  ctx.allowance.callsInFlight += 1
  try {
    if (method === 'data.subscribe') {
      const topic = String(params.topic ?? params.channel ?? '*')
      if (!ctx.workerTopicUnsubs.has(topic)) {
        if (ctx.workerTopicUnsubs.size >= APP_LIMITS.topics) return replyErr(-32005, 'Too many subscriptions')
        const unsub = ctx.subscribeWorkerTopic(topic === '*' ? null : topic, (frame) => {
          ctx.safeWrite({ method: 'data.frame', params: frame })
        })
        ctx.workerTopicUnsubs.set(topic, unsub)
      }
      return replyOk({ subscribed: true, topic })
    }
    if (method === 'data.unsubscribe') {
      const topic = String(params.topic ?? params.channel ?? '*')
      ctx.workerTopicUnsubs.get(topic)?.()
      ctx.workerTopicUnsubs.delete(topic)
      return replyOk({ unsubscribed: true, topic })
    }
    if (method === 'data.push') {
      const topic = String(params.topic ?? params.channel ?? 'default')
      ctx.publishDataFrame(ctx.appId, topic, params.payload)
      const emit = params.emitToCoreInbox as {
        eventName?: unknown; summary?: unknown; status?: SourceItemLifecycleStatus
        ref?: string; externalId?: string; revision?: string; stateDelta?: Record<string, unknown>
      } | undefined
      if (emit && typeof emit.summary === 'string' && emit.summary.trim()) {
        if (!ctx.allowance.inboxEvents.take()) return replyErr(-32005, 'Too many reported changes; this one was not passed on')
        ctx.deps.onInboxEmit?.({
          owner: ctx.deps.owner, appId: ctx.appId,
          eventName: String(emit.eventName ?? 'state_change'),
          summary: emit.summary.trim().slice(0, 2000),
          ...(emit.status ? { status: emit.status } : {}),
          ...(emit.ref ? { ref: emit.ref } : {}),
          ...(emit.externalId ? { externalId: emit.externalId } : {}),
          ...(emit.revision ? { revision: emit.revision } : {}),
          ...(emit.stateDelta ? { stateDelta: emit.stateDelta } : {}),
          timestampMs: ctx.now(),
        })
      }
      return replyOk({ ok: true })
    }
    if (method === 'storage.op') {
      const op = String(params.op)
      if (op === 'get') return replyOk(ctx.deps.storage.kvGet(ctx.deps.owner, ctx.appId, String(params.key ?? '')))
      if (op === 'set') return replyOk(ctx.deps.storage.kvSet(ctx.deps.owner, ctx.appId, String(params.key ?? ''), params.value, ctx.now()))
      if (op === 'delete') return replyOk(ctx.deps.storage.kvDelete(ctx.deps.owner, ctx.appId, String(params.key ?? '')))
      if (op === 'list') return replyOk(ctx.deps.storage.kvList(ctx.deps.owner, ctx.appId, typeof params.prefix === 'string' ? params.prefix : undefined))
      return replyErr(-32602, `Unknown storage op: ${op}`)
    }
    if (method === 'sources.read') {
      const sourceId = String(params.sourceId ?? '')
      assertSourceApproved(install, sourceId)
      if (!ctx.deps.onReadSource) {
        return replyErr(-32004, 'Read-only source bridge is unavailable on this host')
      }
      return replyOk(await readApprovedSource(install, ctx.deps.onReadSource, {
        sourceId, limit: typeof params.limit === 'number' ? params.limit : undefined,
      }))
    }
    if (method === 'actions.invoke') {
      if (!ctx.deps.onInvokeAction) return replyErr(-32004, 'Action gate unavailable')
      return replyOk(await ctx.deps.onInvokeAction({
        owner: ctx.deps.owner, appId: ctx.appId, actionId: String(params.actionId ?? ''), caller: 'app_worker',
        args: (params.args && typeof params.args === 'object' ? params.args : {}) as Record<string, unknown>,
        structuredAmount: params.structuredAmount as { currency: string; amount: number } | undefined,
      }))
    }
    if (method === 'net.write') {
      if (!ctx.deps.onOutboundWrite) return replyErr(-32004, 'Network access is unavailable on this host')
      return replyOk(await ctx.deps.onOutboundWrite(ctx.appId, {
        grant: params.grant, url: params.url, method: params.method, headers: params.headers, bodyBase64: params.bodyBase64,
      }))
    }
    if (method === 'agent.invoke') {
      if (!install.approvedPermissions.agent.enabled) return replyErr(-32001, 'Permission denied: agent capability is not granted for this app')
      if (!ctx.deps.onInvokeAgent) return replyErr(-32004, 'Scoped agent runner unavailable')
      const rubric = (params.rubric ?? params.rubricSpec) as TypedDecisionSpec | undefined
      const mode: 'ask' | 'decide' = params.mode === 'decide' || Boolean(rubric) ? 'decide' : 'ask'
      return replyOk(await ctx.deps.onInvokeAgent({
        owner: ctx.deps.owner, appId: ctx.appId, mode,
        prompt: typeof params.prompt === 'string' ? params.prompt : undefined,
        rubricSpec: rubric,
      }))
    }
    if (method === 'permissions.request') {
      if (!ctx.deps.onRequestPermissions) return replyOk({ granted: false, effectivePermissions: install.approvedPermissions })
      return replyOk(await ctx.deps.onRequestPermissions({
        owner: ctx.deps.owner, appId: ctx.appId,
        requested: (params.requested ?? {}) as Partial<AppPermissionManifest>,
        reason: String(params.reason ?? 'Runtime capability request'),
      }))
    }
    if (method === 'notifications.send') {
      if (!install.approvedPermissions.notifications) return replyErr(-32001, 'Permission denied: notifications not granted for this app')
      if (!ctx.allowance.notices.take()) return replyErr(-32005, 'Too many notifications; this one was not shown')
      ctx.deps.onNotification?.({
        owner: ctx.deps.owner, appId: ctx.appId, kind: 'app_notify',
        title: String(params.title ?? install.manifest.name).slice(0, 120),
        body: String(params.body ?? '').slice(0, 512), timestampMs: ctx.now(),
      })
      return replyOk({ sent: true })
    }
    return replyErr(-32601, `Unknown Core RPC method: ${method}`)
  } catch (err) {
    return replyErr(-32000, err instanceof Error ? err.message : String(err))
  } finally {
    ctx.allowance.callsInFlight -= 1
  }
}
