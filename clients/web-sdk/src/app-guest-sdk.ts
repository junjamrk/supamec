/**
 * SupaMec Browser Guest SDK (`supamec/sdk`).
 * Runs inside an opaque sandboxed iframe (`sandbox="allow-scripts"`) or macOS WKWebView
 * with zero npm dependencies. Speaks MCP Apps `ui/initialize` + SupaMec AppBridge JSON-RPC 2.0
 * over `window.parent.postMessage`.
 */

export interface AppHostDimensions {
  readonly width: number
  readonly height: number
}

export interface AppGuestPermissionManifest {
  readonly egressDomains: readonly string[]
  readonly sourceIdsReadOnly: readonly string[]
  readonly accountBindings: readonly string[]
  readonly scopedFilesystemPaths: readonly string[]
  readonly agent: {
    readonly enabled: boolean
    readonly maxTokensPerHour?: number
    readonly maxCostUsdPerDay?: number
  }
  readonly notifications: boolean
}

export interface AppGuestActionSpec {
  readonly id: string
  readonly title?: string
  readonly description?: string
  readonly kind: string
  readonly defaultAutonomy?: string
  readonly monetary?: {
    readonly involvesMoney: boolean
    readonly tradingMode: 'none' | 'paper_simulation' | 'live_ask_every_time'
    readonly currency?: string
    readonly maxAmountPerAction?: number
    readonly maxDailyAmount?: number
  }
}

export interface AppGuestTabSpec {
  readonly id: string
  readonly title: string
  readonly entryPath: string
  readonly icon?: string
  readonly default?: boolean
}

export interface AppHostContext {
  readonly displayMode: string
  readonly locale: string
  readonly theme: 'light' | 'dark'
  readonly containerDimensions?: AppHostDimensions
  readonly appId?: string
  readonly sessionId?: string
  readonly tabId?: string
  readonly revision?: number
  readonly tabs?: readonly AppGuestTabSpec[]
  readonly actions?: readonly AppGuestActionSpec[]
  readonly permissions?: AppGuestPermissionManifest
}

export interface AppDataFrame<T = unknown> {
  readonly appId: string
  readonly topic: string
  readonly channel?: string
  readonly seq: number
  readonly payload: T
  readonly pushedAtMs: number
}

export interface AppStorageListItem<T = unknown> {
  readonly key: string
  readonly value: T
  readonly byteSize?: number
  readonly updatedAt: number
}

export interface AppActionInvokeResult {
  readonly actionLogId?: string
  readonly id?: string
  readonly outcome: 'executed' | 'scheduled_auto_undo' | 'pending_owner_approval' | 'denied'
  readonly simulatedPaperExecution: boolean
  readonly outboundIntentId?: string
  readonly data?: unknown
  readonly reason?: string
  readonly redLines?: readonly string[]
}

export interface AppAgentAskResult {
  readonly text: string
  readonly consumedTokens: number
}

export interface AppTypedDecisionCitation {
  readonly itemId: string
  readonly quote: string
}

export type AppTypedDecisionAnswer =
  | { readonly kind: 'boolean'; readonly value: boolean; readonly probabilityYes: number | null; readonly citations: readonly AppTypedDecisionCitation[] }
  | { readonly kind: 'choice'; readonly choice: string; readonly probabilities: Readonly<Record<string, number>> | null; readonly citations: readonly AppTypedDecisionCitation[] }
  | { readonly kind: 'proposed_datetime'; readonly proposedIso: string | null; readonly hostValidatedMs: number | null; readonly citations: readonly AppTypedDecisionCitation[] }

export interface AppTypedDecisionResult {
  readonly specId: string
  readonly rubricVersion: string
  readonly answersByItem: Readonly<Record<string, Readonly<Record<string, AppTypedDecisionAnswer>>>>
  readonly modelId: string
  readonly latencyMs: number
}

export interface AppAgentDecideResult {
  readonly decision: AppTypedDecisionResult
  readonly consumedTokens: number
}

export interface AppPermissionRequestResult {
  readonly granted: boolean
  readonly effectivePermissions: AppGuestPermissionManifest
}

export interface AppGuestSdk {
  ready(): Promise<AppHostContext>
  onContextChange(cb: (ctx: AppHostContext) => void): () => void
  onHotReload(cb: (info: { revision: number; changedFiles?: readonly string[] }) => void): () => void
  readonly data: {
    subscribe<T = unknown>(topic: string, cb: (frame: AppDataFrame<T>) => void): () => void
    latest<T = unknown>(topic?: string): Promise<T | null>
  }
  readonly storage: {
    get<T = unknown>(key: string): Promise<T | null>
    set(key: string, value: unknown): Promise<{ key: string; updatedAt: number }>
    delete(key: string): Promise<boolean>
    list<T = unknown>(prefix?: string): Promise<readonly AppStorageListItem<T>[]>
  }
  readonly actions: {
    invoke(
      actionId: string,
      payload?: Readonly<Record<string, unknown>>,
      opts?: { structuredAmount?: { readonly currency: string; readonly amount: number } },
    ): Promise<AppActionInvokeResult>
    history(): Promise<readonly unknown[]>
  }
  readonly agent: {
    ask(prompt: string): Promise<AppAgentAskResult>
    decide(rubricSpec: Readonly<Record<string, unknown>>): Promise<AppAgentDecideResult>
  }
  readonly permissions: {
    get(): Promise<AppGuestPermissionManifest>
    request(
      requested: Partial<AppGuestPermissionManifest>,
      reason: string,
    ): Promise<AppPermissionRequestResult>
  }
  readonly sources: {
    read(sourceId: string, opts?: { limit?: number }): Promise<{ readonly items: readonly unknown[] }>
  }
  readonly ui: {
    selectTab(tabId: string): void
    requestEdit(note?: string): void
  }
  dispose(): void
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

interface RpcMessage {
  jsonrpc: '2.0'
  id?: string | number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code?: number; message?: string }
}

const PROTOCOL_VERSION = '2026-01-26'

/** These wait for the owner's decision or a model. Timing out would tell the page an order failed that may still go through. */
const UNTIMED = ['app/actions.invoke', 'app/permissions.request', 'app/agent.ask', 'app/agent.decide']

export function createAppSdk(options: {
  readonly appName?: string
  readonly appVersion?: string
  readonly rpcTimeoutMs?: number
  readonly targetWindow?: Window
} = {}): AppGuestSdk {
  const hostWin = options.targetWindow ?? globalThis.parent
  const timeoutMs = options.rpcTimeoutMs ?? 20_000
  let seq = 1
  const pending = new Map<number, PendingCall>()
  const topicListeners = new Map<string, Set<(frame: AppDataFrame<unknown>) => void>>()
  const contextListeners = new Set<(ctx: AppHostContext) => void>()
  const reloadListeners = new Set<(info: { revision: number; changedFiles?: readonly string[] }) => void>()

  let currentContext: AppHostContext = {
    displayMode: 'full',
    locale: 'zh-CN',
    theme: 'light',
  }
  let initSucceeded = false
  let toolInputReceived = false
  let settled = false
  let readyTimer: ReturnType<typeof setTimeout> | null = null
  let readyResolve!: (ctx: AppHostContext) => void
  let readyReject!: (err: Error) => void
  const readyPromise = new Promise<AppHostContext>((res, rej) => {
    readyResolve = res
    readyReject = rej
  })
  const resolveReady = (ctx: AppHostContext) => {
    if (settled) return
    settled = true
    if (readyTimer) {
      clearTimeout(readyTimer)
      readyTimer = null
    }
    readyResolve(ctx)
  }
  const rejectReady = (err: Error) => {
    if (settled) return
    settled = true
    if (readyTimer) {
      clearTimeout(readyTimer)
      readyTimer = null
    }
    readyReject(err)
  }

  function post(payload: Omit<RpcMessage, 'jsonrpc'>): void {
    hostWin?.postMessage({ jsonrpc: '2.0', ...payload }, '*')
  }

  function request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = seq++
    return new Promise<T>((resolve, reject) => {
      const timer = UNTIMED.includes(method) ? undefined : setTimeout(() => {
        pending.delete(id)
        reject(new Error(`AppBridge RPC timed out: ${method}`))
      }, timeoutMs)
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v as T)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
        timer,
      })
      post({ id, method, params })
    })
  }

  function handleMessage(event: MessageEvent): void {
    if (event.source !== hostWin) return
    const msg = event.data as RpcMessage | null
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return

    if (typeof msg.method === 'string') {
      const params = (msg.params ?? {}) as Record<string, unknown>
      if (msg.method === 'ui/notifications/host-context-changed') {
        currentContext = { ...currentContext, ...(params as Partial<AppHostContext>) }
        for (const cb of [...contextListeners]) cb(currentContext)
        return
      }
      if (msg.method === 'ui/notifications/tool-input') {
        const args = (params.arguments ?? {}) as Partial<AppHostContext>
        currentContext = { ...currentContext, ...args }
        toolInputReceived = true
        // Require `ui/initialize` to succeed before resolving `ready()` so early tool-input cannot mask init errors!
        if (initSucceeded && !settled) {
          resolveReady(currentContext)
        }
        for (const cb of [...contextListeners]) cb(currentContext)
        return
      }
      if (msg.method === 'app/notifications/data') {
        const frame = params as unknown as AppDataFrame<unknown>
        const topicKey = frame.topic ?? frame.channel ?? ''
        const exact = topicListeners.get(topicKey)
        const wild = topicListeners.get('*')
        if (exact) for (const cb of [...exact]) cb(frame)
        if (wild) for (const cb of [...wild]) cb(frame)
        return
      }
      if (msg.method === 'app/notifications/hot-reload') {
        const info = {
          revision: Number(params.revision ?? 0),
          changedFiles: Array.isArray(params.changedFiles) ? (params.changedFiles as string[]) : undefined,
        }
        currentContext = { ...currentContext, revision: info.revision }
        for (const cb of [...reloadListeners]) cb(info)
        return
      }
      return
    }

    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      const waiter = pending.get(msg.id)!
      pending.delete(msg.id)
      if (msg.error) {
        waiter.reject(new Error(msg.error.message ?? `RPC error ${msg.error.code ?? -32000}`))
      } else {
        waiter.resolve(msg.result)
      }
    }
  }

  globalThis.addEventListener?.('message', handleMessage)

  // Initiate MCP Apps + SupaMec AppBridge handshake immediately.
  void request<{ hostContext?: Partial<AppHostContext> }>('ui/initialize', {
    protocolVersion: PROTOCOL_VERSION,
    appInfo: {
      name: options.appName ?? 'SupaMec Directory App',
      version: options.appVersion ?? '1.0.0',
    },
    appCapabilities: {
      supamecSdk: 'v2',
    },
  })
    .then((res) => {
      if (res?.hostContext) {
        currentContext = { ...currentContext, ...res.hostContext }
      }
      initSucceeded = true
      post({ method: 'ui/notifications/initialized', params: {} })
      if (!settled) {
        if (toolInputReceived) {
          resolveReady(currentContext)
        } else {
          readyTimer = setTimeout(() => {
            readyTimer = null
            if (!settled) resolveReady(currentContext)
          }, 40)
        }
      }
    })
    .catch((err) => {
      rejectReady(err instanceof Error ? err : new Error(String(err)))
    })

  return {
    ready() {
      return readyPromise
    },
    onContextChange(cb) {
      contextListeners.add(cb)
      return () => { contextListeners.delete(cb) }
    },
    onHotReload(cb) {
      reloadListeners.add(cb)
      return () => { reloadListeners.delete(cb) }
    },
    data: {
      subscribe<T = unknown>(topic: string, cb: (frame: AppDataFrame<T>) => void): () => void {
        let set = topicListeners.get(topic)
        const firstForTopic = !set || set.size === 0
        if (!set) {
          set = new Set()
          topicListeners.set(topic, set)
        }
        const wrapped = cb as (frame: AppDataFrame<unknown>) => void
        set.add(wrapped)
        if (firstForTopic) {
          void request('app/data.subscribe', { channel: topic }).catch(() => { /* ignore */ })
        }
        return () => {
          set?.delete(wrapped)
          if (set && set.size === 0) {
            topicListeners.delete(topic)
            void request('app/data.unsubscribe', { channel: topic }).catch(() => { /* ignore */ })
          }
        }
      },
      async latest<T = unknown>(topic?: string): Promise<T | null> {
        const res = await request<{ data?: T | null }>('app/data.latest', topic ? { channel: topic } : {})
        return (res?.data ?? null) as T | null
      },
    },
    storage: {
      async get<T = unknown>(key: string): Promise<T | null> {
        const res = await request<{ value?: T | null }>('app/storage.get', { key })
        return (res?.value ?? null) as T | null
      },
      set(key: string, value: unknown) {
        return request<{ key: string; updatedAt: number }>('app/storage.set', { key, value })
      },
      async delete(key: string): Promise<boolean> {
        const res = await request<{ deleted?: boolean }>('app/storage.delete', { key })
        return Boolean(res?.deleted)
      },
      async list<T = unknown>(prefix?: string): Promise<readonly AppStorageListItem<T>[]> {
        const res = await request<{ items?: readonly AppStorageListItem<T>[] }>(
          'app/storage.list',
          prefix ? { prefix } : {},
        )
        return res?.items ?? []
      },
    },
    actions: {
      invoke(actionId, payload = {}, opts = {}) {
        return request<AppActionInvokeResult>('app/actions.invoke', {
          actionId,
          args: payload,
          ...(opts.structuredAmount ? { structuredAmount: opts.structuredAmount } : {}),
        })
      },
      async history(): Promise<readonly unknown[]> {
        const res = await request<{ items?: readonly unknown[] }>('app/actions.history', {})
        return res?.items ?? []
      },
    },
    agent: {
      ask(prompt: string) {
        return request<AppAgentAskResult>('app/agent.ask', { prompt })
      },
      decide(rubricSpec: Readonly<Record<string, unknown>>) {
        return request<AppAgentDecideResult>('app/agent.decide', { mode: 'decide', rubricSpec })
      },
    },
    permissions: {
      get() {
        return request<AppGuestPermissionManifest>('app/permissions.get', {})
      },
      request(requested, reason) {
        return request<AppPermissionRequestResult>('app/permissions.request', { requested, reason })
      },
    },
    sources: {
      read(sourceId, opts = {}) {
        return request<{ readonly items: readonly unknown[] }>('app/sources.read', { sourceId, ...opts })
      },
    },
    ui: {
      selectTab(tabId: string) {
        post({ method: 'app/ui.select-tab', params: { tabId } })
      },
      requestEdit(note?: string) {
        post({ method: 'app/ui.request-edit', params: { ...(note ? { note } : {}) } })
      },
    },
    dispose() {
      globalThis.removeEventListener?.('message', handleMessage)
      rejectReady(new Error('AppGuestSdk disposed before initialization'))
      for (const [, waiter] of pending.entries()) {
        clearTimeout(waiter.timer)
        waiter.reject(new Error('AppGuestSdk disposed'))
      }
      pending.clear()
      topicListeners.clear()
      contextListeners.clear()
      reloadListeners.clear()
    },
  }
}
