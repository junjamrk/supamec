import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { z } from 'zod'
import type {
  InboxPort,
  TypedDecisionSpec,
} from '../../contracts/plan-to-nine.ts'
import { CodingAgentUnavailable, type AppCodingAgentRunner } from '../../extensions/app-builds.ts'
import { createHostReadSourceBridge, createHostScopedAgentRunner } from '../../extensions/app-host-adapters.ts'
import { appAction } from '../../extensions/app-market.ts'
import { AppSourceDenied, readApprovedSource } from '../../extensions/app-source-read.ts'
import { eventProtocol, eventReceipt } from '../../extensions/app-events.ts'
import { AppAgentQuotaError } from '../../extensions/app-agent-bridge.ts'
import {
  getOrCreateDirectoryAppRuntime,
  type DirectoryAppRuntime,
} from '../../extensions/directory-app-runtime.ts'
import { ExtensionRegistry, type UnifiedExtensionKind } from '../../extensions/extension-registry.ts'
import { getBrowserGuestSdkEsm, resolveSafeAppAsset } from '../../extensions/app-ui-bundler.ts'
import { isLoopbackAddress } from '../../mcp/server/http-handler.ts'
import { OutboundError } from '../../outbound/intents.ts'
import { isValidCsrfOrigin, isValidLocalHostHeader } from '../../security/http-csrf.ts'
import { PublisherChangedError } from '../../extensions/app-publishers.ts'
import { assertPublicHttps } from '../../security/public-https.ts'
import { ObservationConflict } from '../../storage/observations.ts'
import { resolveStateDir } from '../../storage/paths.ts'
import { reply, sseFrame } from '../contract.ts'
import { ApiError, readJson, readJsonOptional, respond, type ApiRouteContext, type SuperAgentApiDeps } from '../context.ts'
import {
  applyAppAction, getAppActivity, listApps, lookupAppEventReceipt, publishAppEvent, reviewApp, setAppProducer,
} from './apps.contract.ts'

export function buildHostScopedAgentRunner(deps: SuperAgentApiDeps) {
  const router = deps.modelRouter
  const modelPort = deps.triageModel ?? (router
    ? {
        get model() { return router.model },
        generate: <T>(request: import('../../ports.ts').ModelRequest<T>) => router.generateStructured(request),
      }
    : undefined)
  return createHostScopedAgentRunner({
    modelPort,
    usageLedger: deps.store.context.services.usage,
  })
}

export function buildHostReadSourceBridge(deps: SuperAgentApiDeps) {
  return createHostReadSourceBridge({ db: deps.store.rawDb })
}

export function resolveDirectoryAppRuntime(deps: SuperAgentApiDeps, owner: string): DirectoryAppRuntime {
  const attached = deps.appMarket?.owner === owner ? deps.appMarket.getDirectoryRuntime() : undefined
  if (attached) return attached
  const stateDir = deps.paths?.stateDir ?? resolveStateDir()
  const extDeps = deps as unknown as {
    inboxPort?: InboxPort
    codingAgentRunner?: AppCodingAgentRunner
    appCodingAgentRunner?: AppCodingAgentRunner
  }
  const extServices = deps.store.context.services as unknown as {
    inboxPort?: InboxPort
    unifiedInbox?: InboxPort
    inboxSourceRuntime?: { readonly inbox?: InboxPort }
    codingAgentRunner?: AppCodingAgentRunner
    appCodingAgentRunner?: AppCodingAgentRunner
  }
  const rt = getOrCreateDirectoryAppRuntime({
    storeKey: deps.store,
    owner,
    stateDir,
    db: deps.store.rawDb,
    outboundGate: deps.outboundGate,
    toolPlane: deps.toolRegistry as unknown as import('../../tools/registry.ts').UnifiedToolPlane | undefined,
    inboxPort: extDeps.inboxPort ?? extServices.inboxPort ?? extServices.unifiedInbox ?? extServices.inboxSourceRuntime?.inbox,
    perceptionBridge: deps.perceptionBridge,
    usageLedger: deps.store.context.services.usage,
    egressBroker: deps.egressBroker as import('../../security/egress-broker.ts').EgressBroker | undefined,
    agentRunner: buildHostScopedAgentRunner(deps),
    codingAgentRunner: extDeps.appCodingAgentRunner ?? extDeps.codingAgentRunner ?? extServices.appCodingAgentRunner ?? extServices.codingAgentRunner,
    readSource: buildHostReadSourceBridge(deps),
    nowMs: () => deps.clock.now().getTime(),
    timeZone: deps.timeZone,
  })
  if (deps.appMarket?.owner === owner) {
    deps.appMarket.attachDirectoryRuntime(rt)
  }
  return rt
}

const createAppBodySchema = z.object({
  id: z.string().trim().min(1).max(40).optional(),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(512).optional(),
  prompt: z.string().trim().min(1).max(4000),
  tabs: z.array(z.object({ id: z.string().min(1), title: z.string().min(1), icon: z.string().optional() })).max(12).optional(),
  files: z.record(z.string()).optional(),
  includeWorker: z.boolean().optional(),
}).strict()

// Security (B4): Permission growth MUST be approved via /permissions/decide bound to grantId (never inline on modify).
const modifyAppBodySchema = z.object({
  prompt: z.string().trim().min(1).max(4000),
  files: z.record(z.string().nullable()).optional(),
}).strict()

const storageBodySchema = z.object({
  op: z.enum(['get', 'set', 'delete', 'list']),
  key: z.string().min(1).max(256).optional(),
  prefix: z.string().max(256).optional(),
  value: z.unknown().optional(),
}).strict()

// Server derives `caller` ('app_ui') and `sessionLevel` — never trusted from HTTP request body!
const invokeActionBodySchema = z.object({
  actionId: z.string().trim().min(1).max(80),
  args: z.record(z.unknown()).default({}),
  structuredAmount: z.object({
    currency: z.string().min(3).max(6),
    amount: z.number().finite().nonnegative(),
  }).strict().optional(),
}).strict()

const actionDecisionBodySchema = z.object({
  decision: z.enum(['approve', 'reject', 'happened', 'did_not_happen']),
  acknowledgedRedLines: z.boolean().optional(),
}).strict()

const agentInvokeBodySchema = z.object({
  mode: z.enum(['ask', 'decide']).default('ask'),
  prompt: z.string().trim().min(1).max(16_000).optional(),
  rubricSpec: z.record(z.unknown()).optional(),
}).strict()

const sourceReadQuerySchema = z.object({
  sourceId: z.string().trim().min(1).max(120),
  limit: z.coerce.number().int().positive().optional(),
}).strict()

const permissionRequestBodySchema = z.object({
  requested: z.record(z.unknown()),
  reason: z.string().trim().min(1).max(512),
}).strict()

// Domains where the app reaches an account that moves money, as marked by the owner.
const moneyDomainsSchema = z.array(z.string().trim().toLowerCase().min(1).max(253)).max(32)
const moneyDomainsBodySchema = z.object({ domains: moneyDomainsSchema }).strict()

const permissionDecideBodySchema = z.object({
  grantId: z.string().min(1).max(128).optional(),
  approve: z.boolean(),
  permissions: z.record(z.unknown()).optional(),
}).strict()

const lifecycleBodySchema = z.object({
  action: z.enum(['wake', 'stop', 'restart', 'enable', 'disable', 'uninstall', 'reset_breaker']),
  keepData: z.boolean().optional(),
  moneyDomains: moneyDomainsSchema.optional(),
  approvedDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict()

// Security: NEVER accept arbitrary filesystem paths over HTTP. Accept optional inline PEM or use server-managed key.
const exportBundleBodySchema = z.object({
  privateKeyPem: z.string().trim().startsWith('-----BEGIN PRIVATE KEY-----').max(4096).optional(),
}).strict()

const registrySourceBodySchema = z.object({
  registryId: z.string().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(120),
  url: z.string().trim().url().max(1024),
  publicKeyPem: z.string().trim().startsWith('-----BEGIN PUBLIC KEY-----').max(4096),
}).strict()

const registryInspectBodySchema = z.object({
  sourceUrl: z.string().trim().url().max(2048).optional(),
  bundleBase64: z.string().min(1).optional(),
  trustedPublicKeyPem: z.string().trim().startsWith('-----BEGIN PUBLIC KEY-----').max(4096).optional(),
}).strict()

const registryInstallBodySchema = z.object({
  registryId: z.string().trim().min(1).max(64).optional(),
  entryId: z.string().trim().min(1).max(64).optional(),
  sourceUrl: z.string().trim().url().max(2048).optional(),
  bundleBase64: z.string().min(1).optional(),
  approvedDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  trustedPublicKeyPem: z.string().trim().startsWith('-----BEGIN PUBLIC KEY-----').max(4096).optional(),
  // Answers a `publisher_changed` refusal, naming the key the owner was shown.
  acceptedPublisher: z.object({ publisherKeyId: z.string().regex(/^[a-f0-9]{64}$/u), keepData: z.boolean() }).strict().optional(),
  moneyDomains: moneyDomainsSchema.optional(),
}).strict()

function openAppEventsSse(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: DirectoryAppRuntime,
  appId: string,
  topic: string | null,
): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  })
  const install = runtime.getApp(appId)
  const procStatus = runtime.processHost.getStatus(appId)
  res.write(sseFrame({
    type: 'ready',
    data: {
      appId,
      revision: install?.revision ?? 0,
      snapshotSha256: install?.snapshotSha256 ?? null,
      processState: procStatus.state,
    },
  }))

  let seq = 1
  const unsub = runtime.subscribeAllEvents(appId, topic, (ev) => {
    if (res.writableEnded) return
    if (ev.type === 'data') res.write(sseFrame({ type: 'data', data: ev.frame }, seq++))
    else if (ev.type === 'process_state') res.write(sseFrame({ type: 'process_state', data: ev.snapshot }, seq++))
    else res.write(sseFrame({ type: ev.type, data: ev.event }, seq++))
  })

  if (install?.enabled && install.manifest.workerEntryPath) {
    void runtime.wakeAppProcess(appId, 'open_ui').catch((err) => {
      if (!res.writableEnded) {
        res.write(sseFrame({ type: 'reload_error', data: { appId, error: err instanceof Error ? err.message : String(err) } }, seq++))
      }
    })
  }

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': keepalive\n\n')
  }, 20_000)
  heartbeat.unref?.()

  const cleanup = () => {
    clearInterval(heartbeat)
    unsub()
  }
  req.once('close', cleanup)
  res.once('close', cleanup)
}

function builderError(err: unknown): ApiError {
  return new ApiError(err instanceof CodingAgentUnavailable ? 503 : 400, err instanceof Error ? err.message : String(err))
}

function handleAppBuilds({ req, res, path }: ApiRouteContext, runtime: DirectoryAppRuntime): boolean {
  const { builds } = runtime.builder
  if (req.method !== 'GET' || path.length > 5) throw new ApiError(404, 'Unknown app build route')
  if (path.length === 4) { respond(res, 200, { items: builds.list() }); return true }
  const build = builds.get(path[4]!)
  if (!build) throw new ApiError(404, 'App build not found')
  respond(res, 200, build)
  return true
}

async function handleDirectoryAppsV2(ctx: ApiRouteContext, runtime: DirectoryAppRuntime): Promise<boolean> {
  const { req, res, path, url, owner } = ctx

  if (req.method === 'GET' && path.length === 4) {
    respond(res, 200, {
      items: runtime.listApps(),
      installedRootDir: runtime.installedRootDir,
      chiefTools: runtime.exportChiefActionTools(owner),
      notifications: runtime.listNotifications(20),
    })
    return true
  }

  if (req.method === 'POST' && path.length === 5 && path[4] === 'create') {
    const body = createAppBodySchema.safeParse(await readJson(req, 1024 * 1024))
    if (!body.success) throw new ApiError(400, body.error.issues[0]?.message ?? 'Invalid create_app payload')
    try {
      const { files, ...request } = body.data
      if (files) respond(res, 201, await runtime.createApp(body.data))
      else respond(res, 202, await runtime.builder.startCreate(request))
    } catch (err) {
      throw builderError(err)
    }
    return true
  }

  const appId = path[4]
  const sub = path[5]
  if (!appId) { respond(res, 404, { error: 'Missing application id' }); return true }

  if (req.method === 'GET' && path.length === 5) {
    const install = runtime.getApp(appId)
    if (!install) throw new ApiError(404, `Application '${appId}' not found`)
    respond(res, 200, {
      app: runtime.listApps().find((a) => a.id === appId),
      manifest: install.manifest,
      approvedPermissions: install.approvedPermissions,
      pendingPermissions: runtime.storage.listPermissionRequests(owner, appId, 'pending'),
      recentInboxEvents: runtime.listInboxEmissions(appId, 20),
      latestData: runtime.processHost.getLatestData(appId),
    })
    return true
  }

  if (req.method === 'POST' && path.length === 6 && sub === 'modify') {
    const body = modifyAppBodySchema.safeParse(await readJson(req, 1024 * 1024))
    if (!body.success) throw new ApiError(400, body.error.issues[0]?.message ?? 'Invalid modify_app payload')
    try {
      const { files, prompt } = body.data
      if (files) respond(res, 200, await runtime.modifyApp({ appId, prompt, files }))
      else respond(res, 202, await runtime.builder.startModify({ appId, prompt }))
    } catch (err) {
      throw builderError(err)
    }
    return true
  }

  if (req.method === 'GET' && path.length === 6 && sub === 'preview') {
    try {
      respond(res, 200, runtime.previewApp(appId, url.searchParams.get('tab') ?? undefined, url.searchParams.get('grant') ?? undefined))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new ApiError(msg.includes('not found') ? 404 : 409, msg)
    }
    return true
  }

  if (req.method === 'GET' && path.length === 6 && sub === 'surface') {
    let rendered
    try {
      rendered = runtime.renderTabSurface(appId, url.searchParams.get('tab') ?? undefined)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new ApiError(msg.includes('not installed') ? 404 : 409, msg)
    }
    respond(res, 200, {
      protocol: rendered.manifest.protocol,
      appId: rendered.appId,
      tabId: rendered.tabId,
      resource: rendered.resource,
      html: rendered.html,
      csp: rendered.csp,
      digest: rendered.snapshotSha256,
      revision: rendered.revision,
      tabs: rendered.manifest.tabs,
      actions: rendered.manifest.actions,
      permissions: rendered.approvedPermissions,
      processState: rendered.processState,
      eventsUrl: `/api/apps/v2/${encodeURIComponent(appId)}/events`,
      sdkUrl: '/api/apps/sdk.mjs',
    })
    return true
  }

  if (req.method === 'GET' && path.length >= 7 && sub === 'files') {
    let install
    try {
      install = runtime.assertAppIntegrity(appId)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new ApiError(msg.includes('not installed') ? 404 : 409, msg)
    }
    let relAsset: string
    try {
      relAsset = path.slice(6).map(decodeURIComponent).join('/')
    } catch {
      throw new ApiError(400, 'Malformed asset URL encoding')
    }
    const resolved = resolveSafeAppAsset(install.directoryPath, relAsset)
    if (!resolved) throw new ApiError(404, 'Asset not found')
    res.writeHead(200, { 'Content-Type': resolved.contentType, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
    res.end(readFileSync(resolved.path))
    return true
  }

  if (req.method === 'GET' && path.length === 6 && sub === 'events') {
    const install = runtime.getApp(appId)
    if (!install) throw new ApiError(404, `Application '${appId}' not found`)
    openAppEventsSse(req, res, runtime, appId, url.searchParams.get('topic') ?? url.searchParams.get('channel'))
    return true
  }

  if (req.method === 'GET' && path.length === 6 && sub === 'data') {
    const topic = url.searchParams.get('topic') ?? url.searchParams.get('channel') ?? undefined
    respond(res, 200, { appId, topic: topic ?? '*', data: runtime.processHost.getLatestData(appId, topic) })
    return true
  }

  if (req.method === 'GET' && path.length === 7 && sub === 'sources' && path[6] === 'read') {
    const query = sourceReadQuerySchema.safeParse(Object.fromEntries(url.searchParams))
    if (!query.success) throw new ApiError(400, query.error.issues[0]?.message ?? 'Invalid source read')
    const install = runtime.getApp(appId)
    if (!install) throw new ApiError(404, `Application '${appId}' not found`)
    try {
      respond(res, 200, await readApprovedSource(install, buildHostReadSourceBridge(ctx.deps), query.data))
    } catch (err) {
      if (err instanceof AppSourceDenied) throw new ApiError(403, err.message)
      throw new ApiError(503, err instanceof Error ? err.message : String(err))
    }
    return true
  }

  if (path.length === 6 && sub === 'storage') {
    if (req.method === 'GET') {
      const key = url.searchParams.get('key')
      if (key) respond(res, 200, { key, value: runtime.storage.kvGet(owner, appId, key) })
      else respond(res, 200, { items: runtime.storage.kvList(owner, appId, url.searchParams.get('prefix') ?? undefined) })
      return true
    }
    if (req.method === 'POST') {
      const body = storageBodySchema.safeParse(await readJson(req, 128 * 1024))
      if (!body.success) throw new ApiError(400, 'Invalid storage operation')
      const result = await runtime.storageOp({ owner, appId, ...body.data })
      respond(res, 200, body.data.op === 'get' ? { key: body.data.key, value: result }
        : body.data.op === 'delete' ? { key: body.data.key, deleted: result }
          : body.data.op === 'list' ? { items: result } : result)
      return true
    }
  }

  if (req.method === 'GET' && path.length === 6 && sub === 'actions') {
    respond(res, 200, { items: runtime.listActionHistory(appId) })
    return true
  }

  if (req.method === 'POST' && path.length === 7 && sub === 'actions' && path[6] === 'invoke') {
    const body = invokeActionBodySchema.safeParse(await readJson(req))
    if (!body.success) throw new ApiError(400, 'Invalid action invoke payload')
    // Caller is ALWAYS server-derived ('app_ui'); the runtime applies the level the owner set for the app.
    const result = await runtime.invokeGatedAction({
      owner, appId, actionId: body.data.actionId, caller: 'app_ui', args: body.data.args,
      structuredAmount: body.data.structuredAmount,
    })
    respond(res, 200, result)
    return true
  }

  if (req.method === 'POST' && path.length === 8 && sub === 'actions' && path[6] && path[7] === 'cancel') {
    try {
      respond(res, 200, await runtime.cancelScheduledUndo(owner, appId, path[6]))
    } catch (err) {
      if (err instanceof OutboundError) throw new ApiError(err.status, err.message)
      throw err
    }
    return true
  }

  if (req.method === 'POST' && path.length === 8 && sub === 'actions' && path[6] && path[7] === 'decision') {
    const body = actionDecisionBodySchema.safeParse(await readJson(req))
    if (!body.success) throw new ApiError(400, 'Invalid action decision')
    try {
      respond(res, 200, await runtime.decideAction({
        owner, appId, actionLogId: path[6], decision: body.data.decision,
        acknowledgedRedLines: body.data.acknowledgedRedLines,
      }))
    } catch (err) {
      if (err instanceof OutboundError) throw new ApiError(err.status, err.message)
      throw err
    }
    return true
  }

  if (req.method === 'POST' && path.length === 6 && sub === 'agent') {
    const body = agentInvokeBodySchema.safeParse(await readJson(req))
    if (!body.success) throw new ApiError(400, 'Invalid agent request')
    try {
      respond(res, 200, await runtime.invokeScopedAgent({
        owner, appId, mode: body.data.mode, prompt: body.data.prompt,
        rubricSpec: body.data.rubricSpec as TypedDecisionSpec | undefined,
      }))
    } catch (err) {
      if (err instanceof AppAgentQuotaError) {
        respond(res, err.status, { error: err.message, code: err.code })
        return true
      }
      throw err
    }
    return true
  }

  if (sub === 'permissions') {
    if (req.method === 'GET' && path.length === 6) {
      const install = runtime.getApp(appId)
      if (!install) throw new ApiError(404, `Application '${appId}' not found`)
      respond(res, 200, { approved: install.approvedPermissions, requests: runtime.storage.listPermissionRequests(owner, appId) })
      return true
    }
    if (req.method === 'POST' && path.length === 7 && path[6] === 'request') {
      const body = permissionRequestBodySchema.safeParse(await readJson(req))
      if (!body.success) throw new ApiError(400, 'Invalid permission request')
      respond(res, 200, await runtime.requestPermissions({
        owner, appId,
        requested: body.data.requested as Partial<import('../../contracts/plan-to-nine.ts').AppPermissionManifest>,
        reason: body.data.reason,
      }))
      return true
    }
    if (req.method === 'POST' && path.length === 7 && path[6] === 'money-domains') {
      const body = moneyDomainsBodySchema.safeParse(await readJson(req))
      if (!body.success) throw new ApiError(400, 'Invalid list of domains')
      try {
        respond(res, 200, { ok: true, install: runtime.setMoneyDomains(appId, body.data.domains) })
      } catch (err) {
        throw new ApiError(409, err instanceof Error ? err.message : String(err))
      }
      return true
    }
    if (req.method === 'POST' && path.length === 7 && path[6] === 'decide') {
      const body = permissionDecideBodySchema.safeParse(await readJson(req))
      if (!body.success) throw new ApiError(400, 'Invalid permission decision')
      respond(res, 200, await runtime.decidePermissionRequest({
        owner, appId, grantId: body.data.grantId, approve: body.data.approve,
        permissions: body.data.permissions as Partial<import('../../contracts/plan-to-nine.ts').AppPermissionManifest> | undefined,
      }))
      return true
    }
  }

  if (req.method === 'POST' && path.length === 6 && sub === 'lifecycle') {
    const body = lifecycleBodySchema.safeParse(await readJson(req))
    if (!body.success) throw new ApiError(400, 'Invalid lifecycle request')
    const act = body.data.action
    try {
      if (act === 'wake') respond(res, 200, await runtime.wakeAppProcess(appId, 'open_ui'))
      else if (act === 'stop') { await runtime.stopIdleAppProcess(appId); respond(res, 200, { ok: true, state: 'idle_stopped' }) }
      else if (act === 'restart') respond(res, 200, await runtime.processHost.restartAppProcess(appId))
      else if (act === 'enable') {
        const app = await runtime.enableApp(appId, body.data.approvedDigest ? { approvedDigest: body.data.approvedDigest } : undefined)
        respond(res, 200, { ok: true, app: body.data.moneyDomains ? runtime.setMoneyDomains(appId, body.data.moneyDomains) : app })
      }
      else if (act === 'disable') respond(res, 200, { ok: true, app: await runtime.disableApp(appId) })
      else if (act === 'reset_breaker') respond(res, 200, runtime.resetCircuitBreaker(appId))
      else if (act === 'uninstall') respond(res, 200, { ok: await runtime.uninstallApp(appId, body.data.keepData === true) })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new ApiError(msg.includes('not found') || msg.includes('not installed') ? 404 : 409, msg)
    }
    return true
  }

  if (req.method === 'GET' && path.length === 6 && sub === 'lint') {
    respond(res, 200, runtime.lintApp(appId))
    return true
  }

  if (req.method === 'POST' && path.length === 6 && sub === 'export') {
    const body = exportBundleBodySchema.safeParse(await readJsonOptional(req))
    if (!body.success) throw new ApiError(400, 'Invalid export request: arbitrary filesystem paths are forbidden over HTTP')
    const install = runtime.getApp(appId)
    if (!install) throw new ApiError(404, `Application '${appId}' not found`)
    const signingKeyPem = body.data.privateKeyPem ?? runtime.ensureOwnerSigningKey().privateKeyPem
    const safeOutPath = join(runtime.exportsRootDir, `${install.appId}-${install.version}.supamecpkg`)
    respond(res, 200, runtime.exportSignedApp(appId, signingKeyPem, safeOutPath))
    return true
  }

  respond(res, 404, { error: 'Unknown directory app route' })
  return true
}

async function handleRegistryRoutes(ctx: ApiRouteContext, runtime: DirectoryAppRuntime): Promise<boolean> {
  const { req, res, path, url } = ctx

  if (req.method === 'GET' && path.length === 4) {
    const kindRaw = url.searchParams.get('kind')
    const kind = kindRaw === 'app' || kindRaw === 'mcp_source' || kindRaw === 'skill' ? kindRaw : undefined
    respond(res, 200, {
      items: runtime.registry.browse({
        query: url.searchParams.get('q') ?? undefined,
        kind,
        category: url.searchParams.get('category') ?? undefined,
        tag: url.searchParams.get('tag') ?? undefined,
        registryId: url.searchParams.get('registryId') ?? undefined,
      }),
      sources: runtime.registry.listRegistrySources(),
    })
    return true
  }

  if (path[4] === 'sources') {
    if (req.method === 'GET' && path.length === 5) {
      respond(res, 200, runtime.registry.listRegistrySources())
      return true
    }
    if (req.method === 'POST' && path.length === 5) {
      const body = registrySourceBodySchema.safeParse(await readJson(req))
      if (!body.success) throw new ApiError(400, 'Invalid registry source payload (requires public https:// URL and Ed25519 public key PEM)')
      try { assertPublicHttps(new URL(body.data.url)) } catch (err) { throw new ApiError(400, err instanceof Error ? err.message : 'Expected public HTTPS URL') }
      respond(res, 201, { source: runtime.registry.addRegistrySource(body.data) })
      return true
    }
    if (req.method === 'POST' && path.length === 7 && path[5] && path[6] === 'refresh') {
      const verified = await runtime.registry.refreshRegistrySource(path[5], { allowLocalFile: false })
      respond(res, 200, { ok: true, registryId: verified.registryId, entryCount: verified.entries.length })
      return true
    }
    if (req.method === 'DELETE' && path.length === 6 && path[5]) {
      respond(res, 200, { deleted: runtime.registry.removeRegistrySource(path[5]) })
      return true
    }
  }

  if (req.method === 'POST' && path.length === 5 && path[4] === 'inspect') {
    const body = registryInspectBodySchema.safeParse(await readJson(req, 2 * 1024 * 1024))
    if (!body.success || (!body.data.sourceUrl && !body.data.bundleBase64)) {
      throw new ApiError(400, 'Provide public https:// sourceUrl or bundleBase64 (local file paths are forbidden over HTTP)')
    }
    if (body.data.sourceUrl) {
      try { assertPublicHttps(new URL(body.data.sourceUrl)) } catch (err) { throw new ApiError(400, err instanceof Error ? err.message : 'Expected public HTTPS URL') }
    }
    const input = body.data.bundleBase64 ? Buffer.from(body.data.bundleBase64, 'base64') : body.data.sourceUrl!
    respond(res, 200, await runtime.inspectPackage(input, body.data.trustedPublicKeyPem, { allowLocalFile: false }))
    return true
  }

  if (req.method === 'POST' && path.length === 5 && path[4] === 'install') {
    const body = registryInstallBodySchema.safeParse(await readJson(req, 2 * 1024 * 1024))
    if (!body.success) throw new ApiError(400, 'Invalid registry install payload')
    const { registryId, entryId, sourceUrl, bundleBase64, trustedPublicKeyPem, approvedDigest, acceptedPublisher, moneyDomains } = body.data
    const approval = { approvedDigest, trustedPublicKeyPemOrPath: trustedPublicKeyPem, acceptedPublisher, moneyDomains }
    if (!entryId && sourceUrl) {
      try { assertPublicHttps(new URL(sourceUrl)) } catch (err) { throw new ApiError(400, err instanceof Error ? err.message : 'Expected public HTTPS URL') }
    }
    const source = bundleBase64 ? Buffer.from(bundleBase64, 'base64') : sourceUrl
    try {
      if (entryId) {
        respond(res, 201, { ok: true, install: await runtime.installFromRegistry({ registryId, entryId, ...approval }) })
        return true
      }
      if (source) {
        const { install } = await runtime.installFromBundle({ source, ...approval, allowLocalFile: false })
        respond(res, 201, { ok: true, install })
        return true
      }
    } catch (err) {
      if (err instanceof PublisherChangedError) {
        const { message, code, knownKeyId, publisherKeyId } = err
        respond(res, 409, { error: message, code, knownKeyId, publisherKeyId })
        return true
      }
      throw new ApiError(409, err instanceof Error ? err.message : String(err))
    }
    throw new ApiError(400, 'Specify entryId, public https:// sourceUrl, or bundleBase64')
  }

  respond(res, 404, { error: 'Unknown registry operation' })
  return true
}

export async function handleApps(ctx: ApiRouteContext) {
  const { req, res, path, deps, auth, owner, url } = ctx
  if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required' }); return true }

  if (req.method === 'GET' && path.length === 4 && path[3] === 'sdk.mjs') {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(getBrowserGuestSdkEsm())
    return true
  }

  if (path[3] === 'extensions') {
    const runtime = resolveDirectoryAppRuntime(deps, owner)
    const extRegistry = new ExtensionRegistry({ directoryApps: runtime, appMarket: deps.appMarket, packRegistry: deps.packRegistry })
    if (req.method === 'GET' && path.length === 4) {
      const kindParam = url.searchParams.get('kind') as UnifiedExtensionKind | null
      respond(res, 200, { items: extRegistry.listAll(kindParam ? { kind: kindParam } : undefined) })
      return true
    }
    if (req.method === 'POST' && path.length === 6 && path[4] && path[5]) {
      const body = (await readJsonOptional(req)) as { enabled?: boolean; digest?: string }
      await extRegistry.setEnabled(path[4] as UnifiedExtensionKind, path[5], body.enabled !== false, body.digest)
      respond(res, 200, { ok: true, items: extRegistry.listAll() })
      return true
    }
    respond(res, 404, { error: 'Unknown extension operation' })
    return true
  }

  if (path[3] === 'v2') return handleDirectoryAppsV2(ctx, resolveDirectoryAppRuntime(deps, owner))
  if (path[3] === 'builds') return handleAppBuilds(ctx, resolveDirectoryAppRuntime(deps, owner))
  if (path[3] === 'registry') return handleRegistryRoutes(ctx, resolveDirectoryAppRuntime(deps, owner))

  // Existing v1 AppMarket endpoints (100% preserved)
  const market = deps.appMarket
  if (!market || market.owner !== owner) {
    respond(res, 503, { error: 'Application catalog unavailable' })
  } else if (req.method === 'GET' && path.length === 3) {
    reply(res, listApps, { items: market.list(), catalogDir: market.catalogDir })
  } else if (req.method === 'GET' && path.length === 5 && path[3] && path[4] === 'activity') {
    try { reply(res, getAppActivity, market.activity(path[3])) }
    catch { respond(res, 404, { error: 'Application is inactive' }) }
  } else if (req.method === 'POST' && path.length === 5 && path[3] && path[4] === 'producer') {
    const approval = setAppProducer.spec.body.safeParse(await readJson(req))
    if (!approval.success) { respond(res, 400, { error: 'Invalid producer approval' }); return true }
    try { reply(res, setAppProducer, await market.producer(path[3], approval.data.digest, approval.data.revoke === true)) }
    catch { respond(res, 409, { error: 'Unable to change producer grant' }) }
  } else if (req.method === 'POST' && path.length === 5 && path[3] && path[4] === 'review') {
    const review = reviewApp.spec.body.safeParse(await readJson(req))
    if (!review.success) { respond(res, 400, { error: 'Invalid application review' }); return true }
    try { reply(res, reviewApp, await market.review(path[3], review.data)) }
    catch (err) { respond(res, 409, { error: err instanceof Error ? err.message : 'Invalid review' }) }
  } else if (req.method === 'POST' && path.length === 5) {
    const action = appAction.safeParse(path[4])
    const receipt = applyAppAction.spec.body.safeParse(await readJson(req))
    if (!action.success || !receipt.success || !path[3]) {
      respond(res, 400, { error: 'Invalid application approval' })
      return true
    }
    try {
      await market.apply(path[3], action.data, receipt.data.digest)
      reply(res, applyAppAction, { items: market.list(), catalogDir: market.catalogDir })
    } catch (error) {
      respond(res, 409, { error: error instanceof Error ? error.message : 'Application change failed' })
    }
  } else {
    respond(res, 404, { error: 'Unknown application operation' })
  }
  return true
}

export async function handleAppEvents(req: IncomingMessage, res: ServerResponse, path: readonly string[],
    owner: string | undefined, deps: SuperAgentApiDeps) {
  const fail = (status: number, error: string) => { respond(res, status, { error }); return true }
  if (!isValidLocalHostHeader(req) || !isValidCsrfOrigin(req) || !isLoopbackAddress(req.socket.remoteAddress)) {
    return fail(403, 'Local request required')
  }
  const market = deps.appMarket, id = path[3], action = path[4]
  if (req.method !== 'POST' || path.length !== 5 || !id || (action !== 'publish' && action !== 'receipt')) {
    return fail(404, 'Unknown operation')
  }
  const token = req.headers['x-mec-producer']
  try {
    if (!market || market.owner !== owner || !market.authorizeProducer(id, token)) return fail(403, 'Producer grant required')
    const body = await readJson(req)
    const access = market.authorizeProducer(id, token)
    if (!access) return fail(403, 'Producer grant required')
    const { queue, version, digest } = access
    let result
    if (action === 'publish') {
      const { signal } = publishAppEvent.spec.body.parse(body)
      const now = deps.clock.now().getTime()
      if (Date.parse(signal.observedAt) > now) return fail(400, 'Future observation')
      signal.fields = Object.fromEntries(Object.keys(signal.fields).sort().map((k) => [k, signal.fields[k]!]))
      if (Buffer.byteLength(JSON.stringify(signal)) > 16_384) return fail(413, 'Observation too large')
      result = queue.log.publish(signal, now)
      if (result.status === 'pending') queue.wake()
    } else {
      const { subject, revision } = lookupAppEventReceipt.spec.body.parse(body)
      result = queue.log.eventReceipt(subject, revision)
    }
    if (!result) return fail(404, 'Unknown observation')
    const route = action === 'publish' ? publishAppEvent : lookupAppEventReceipt
    reply(res, route, eventReceipt.parse({ protocol: eventProtocol, persisted: true, version, digest, ...result }))
  } catch (error) {
    if (error instanceof ApiError) return fail(error.status, error.message)
    if (error instanceof z.ZodError || error instanceof RangeError) return fail(400, 'Invalid event request')
    if (error instanceof ObservationConflict) return fail(409, 'Revision conflict')
    return fail(503, 'Observation unavailable')
  }
  return true
}
