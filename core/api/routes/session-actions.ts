import { reply, sseFrame } from '../contract.ts'
import { ApiError, readJson, respond, type ApiRouteContext } from '../context.ts'
import { OutboundError } from '../../outbound/intents.ts'
import { decideAction, requestAction, scenarioHistory } from '../../extensions/scenario-actions.ts'
import { sessionDirectory } from '../../sessions/providers.ts'
import { resolveDirectoryAppRuntime } from './apps.ts'
import { decideSessionAction, getSessionActions, getSessionSurface, proposeSessionAction } from './session-actions.contract.ts'

export async function handleSessionActions(ctx: ApiRouteContext, id: string): Promise<boolean> {
  const { deps, owner, req, res, path, url } = ctx
  if (!ctx.auth.isOwnerToken) throw new ApiError(403, 'Owner required')
  const post = req.method === 'POST'
  const data = post ? await readJson(req) : undefined
  const entry = (await sessionDirectory(deps, owner)).get(id)

  // First check whether this session corresponds to an installed `supamec.app.v2` directory app.
  const directoryRuntime = resolveDirectoryAppRuntime(deps, owner)
  const candidateAppId = entry?.seed.kind === 'app'
    ? entry.seed.packId
    : (id.includes(':app:') ? id.split(':')[0] : undefined)
  const v2Install = candidateAppId ? directoryRuntime.getApp(candidateAppId) : null

  if (v2Install) {
    if (path[4] === 'surface' && path.length === 5 && req.method === 'GET') {
      const tabId = url.searchParams.get('tab') ?? undefined
      const rendered = directoryRuntime.renderTabSurface(v2Install.appId, tabId)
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
        eventsUrl: `/api/apps/v2/${encodeURIComponent(v2Install.appId)}/events`,
        sdkUrl: '/api/apps/sdk.mjs',
      })
      return true
    }
    if (path[4] === 'surface' && path[5] === 'events' && req.method === 'GET') {
      const topic = url.searchParams.get('topic') ?? url.searchParams.get('channel')
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      })
      let seq = 1
      const unsub = directoryRuntime.subscribeAllEvents(v2Install.appId, topic, (ev) => {
        if (res.writableEnded) return
        if (ev.type === 'data') res.write(sseFrame({ type: 'data', data: ev.frame }, seq++))
        else if (ev.type === 'process_state') res.write(sseFrame({ type: 'process_state', data: ev.snapshot }, seq++))
        else res.write(sseFrame({ type: ev.type, data: ev.event }, seq++))
      })
      if (v2Install.enabled && v2Install.manifest.workerEntryPath) {
        void directoryRuntime.wakeAppProcess(v2Install.appId, 'open_ui').catch((err) => {
          if (!res.writableEnded) {
            res.write(sseFrame({ type: 'reload_error', data: { appId: v2Install.appId, error: err instanceof Error ? err.message : String(err) } }, seq++))
          }
        })
      }
      req.once('close', unsub)
      res.once('close', unsub)
      return true
    }
    if (path[4] === 'actions') {
      if (path.length === 5 && req.method === 'GET') {
        respond(res, 200, { items: directoryRuntime.listActionHistory(v2Install.appId) })
        return true
      }
      if (path.length === 5 && post) {
        const raw = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>
        const actionId = String(raw.actionId ?? raw.action ?? '')
        const args = (raw.args ?? raw.input ?? {}) as Record<string, unknown>
        if (!actionId) throw new ApiError(400, 'Missing actionId')
        const result = await directoryRuntime.invokeGatedAction({
          owner,
          appId: v2Install.appId,
          actionId,
          caller: 'app_ui',
          args,
          sessionLevel: entry?.record.level,
          structuredAmount: raw.structuredAmount as { currency: string; amount: number } | undefined,
        })
        respond(res, 200, result)
        return true
      }
      if (path.length === 7 && path[5] && path[6] === 'decision' && post) {
        const parsed = decideSessionAction.spec.body.safeParse(data)
        if (!parsed.success) throw new ApiError(400, 'Invalid action decision')
        try {
          const result = await directoryRuntime.decideAction({
            owner,
            appId: v2Install.appId,
            actionLogId: path[5],
            decision: parsed.data.decision,
            acknowledgedRedLines: parsed.data.acknowledgedRedLines,
          })
          respond(res, 200, result)
        } catch (err) {
          if (err instanceof OutboundError) throw new ApiError(err.status, err.message)
          throw err
        }
        return true
      }
    }
  }

  // Legacy v1 sandboxed-ui / simulation scenario path (100% preserved)
  if (deps.appMarket?.owner !== owner) throw new ApiError(403, 'Owner required')
  if (!entry || entry.seed.kind !== 'app') throw new ApiError(404, 'Application unavailable')
  const { seed, record } = entry
  const grant = deps.appMarket.activeGrants().find(item => item.installation === seed.key[0] && item.manifest.id === seed.packId)
  if (!grant) throw new ApiError(404, 'Application not installed')
  const { manifest, digest } = grant
  if (path[4] === 'surface' && path.length === 5 && req.method === 'GET') {
    if (manifest.trust !== 'sandboxed-ui' || manifest.ui.resource !== record.surface) throw new ApiError(404, 'No UI resource')
    reply(res, getSessionSurface, { ...manifest.ui, digest, actions: manifest.actions })
    return true
  }
  const gate = deps.outboundGate
  if (path[4] !== 'actions') throw new ApiError(404, 'Unknown resource')
  if (!gate) throw new ApiError(503, 'Outbound gate unavailable')
  try {
    if (path.length === 5 && req.method === 'GET') {
      reply(res, getSessionActions, { items: scenarioHistory(gate, record, grant) })
    } else if (path.length === 5 && post) {
      const parsed = proposeSessionAction.spec.body.safeParse(data)
      if (!parsed.success) throw new ApiError(400, 'Invalid action')
      reply(res, proposeSessionAction, requestAction(gate, record, grant, parsed.data))
    } else if (path.length === 7 && path[5] && path[6] === 'decision' && post) {
      const parsed = decideSessionAction.spec.body.safeParse(data)
      if (!parsed.success) throw new ApiError(400, 'Invalid action decision')
      const { decision, acknowledgedRedLines } = parsed.data
      reply(res, decideSessionAction, await decideAction(gate, record, grant, path[5], decision, acknowledgedRedLines))
    } else throw new ApiError(404, 'Unknown action route')
  } catch (error) {
    if (error instanceof OutboundError) throw new ApiError(error.status, error.message)
    throw error
  }
  return true
}
