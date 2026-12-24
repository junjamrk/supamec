import { normalizeMecHeaders } from '../bootstrap/legacy-compat.ts'
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { ChatWorker } from '../derive/chat-worker.ts'
import { PersonalLedger } from '../personal/ledger.ts'
import type { PersonalAgent } from '../personal/agent.ts'
import { handlePersonalResource, type PersonalAccess } from './routes/personal.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { apiEventSchema, ledgerResponse } from './schemas.ts'
import type { ApiEvent } from './schemas.ts'
import { apiErrorSchema, sseFrame } from './contract.ts'
import { getEntity, getHealth, getStatus, listConversationMessages, listConversations, listEntityObservations } from './router.contract.ts'
import { instantSchema, streamSchema } from '../domain.ts'
import { EntityLookupFailed } from '../capabilities.ts'
import type { Capabilities } from '../capabilities.ts'
import type { SourceRunner } from '../connectors/source-runner.ts'
import type { Store } from '../storage/store.ts'
import type { MecPaths } from '../storage/paths.ts'
import type { Clock } from '../clock.ts'
import {
  createCoreExtendedMcpTools,
  createCoreMcpHttpHandler,
  isLoopbackAddress,
  type CoreMcpHttpHandler,
} from '../mcp/server.ts'
import { MessageContextAPI } from './message-context.ts'
import type { CardSource } from '../watch/card-source.ts'
import { SessionEvents } from './session-events.ts'
import { InboxEvents } from '../notifications/events.ts'
import { isValidCsrfOrigin, isValidLocalHostHeader } from '../security/http-csrf.ts'
import { verifySessionToken, type SessionTokenClaims } from '../security/session-token.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'
import { sessionReadCeiling } from '../reading/read-ceiling.ts'
import { tighterSensitivity } from '../mcp/server/extended-tools.ts'
import { handleSuperAgentRoute, type SuperAgentApiDeps } from './agent-routes.ts'

export { handleSuperAgentRoute, type SuperAgentApiDeps }

function extractHttpToken(req: IncomingMessage): string | undefined {
  const direct = req.headers['x-mec-token']
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  if (Array.isArray(direct) && direct[0]?.trim()) return direct[0].trim()
  const auth = req.headers.authorization
  const authStr = typeof auth === 'string' ? auth.trim() : undefined
  if (authStr && /^bearer\s+/i.test(authStr)) {
    return authStr.replace(/^bearer\s+/i, '').trim()
  }
  return undefined
}

function timingSafeTokenEqual(received: string | undefined, expected: string | undefined): boolean {
  if (!received || !expected) return false
  const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest()
  return timingSafeEqual(digest(received), digest(expected))
}

class BadRequest extends Error {}
function decode(part: string) {
  try { return decodeURIComponent(part) } catch { throw new BadRequest('Invalid path encoding') }
}
function json<T>(res: ServerResponse, shape: z.ZodType<T>, data: unknown, code = 200) {
  const body = JSON.stringify(shape.parse(data))
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(body)
}
function frame(event: ApiEvent) {
  return sseFrame(apiEventSchema.parse(event))
}

export function createApi(store: Store, sources: SourceRunner[], caps: Capabilities, clock: Clock, personal?: PersonalAccess, cards?: CardSource,chats?:ChatWorker,
  verifyBriefing?:(id:number)=>ReturnType<PersonalAgent["checkDigest"]>,
  superAgent?: Omit<SuperAgentApiDeps, 'store' | 'clock' | 'caps' | 'ledger'> & { readonly paths?: MecPaths }) {
  const ledger=personal && new PersonalLedger(store,caps,cards?.replies,chats)
  const messages = personal && new MessageContextAPI(store,personal,cards,chats)
  const superDeps: SuperAgentApiDeps = { store, clock, caps, ledger, ...superAgent }
  const checkBriefing=async(id:number)=>{
    try {
      if(!await messages?.decisionView(id))return
      return await verifyBriefing?.(id)
    } catch { return undefined }
  }
  const readBriefings=async()=>personal && ledger && verifyBriefing ? store.briefings.recent(personal.owner,ledger,clock,checkBriefing) : []
  const clients = new Set<ServerResponse>()
  const eventOwner = personal?.owner ?? superDeps.owner
  const sessionEvents = new SessionEvents(superDeps, eventOwner)
  const inboxEvents = new InboxEvents(owner => {
    if (owner === eventOwner) sessionEvents.invalidate()
  })
  const active = new Set<Promise<void>>()
  const mcpToken = superDeps.mcpToken?.trim() || superDeps.authToken?.trim() || personal?.token?.trim() || randomBytes(24).toString('hex')
  let mcpHandler: CoreMcpHttpHandler | null = null
  const sessionMcpHandlers = new Map<string, CoreMcpHttpHandler>()
  const activeToolPlane = superDeps.toolRegistry instanceof UnifiedToolPlane ? superDeps.toolRegistry : undefined

  const getMcpHandler = (): CoreMcpHttpHandler => {
    if (!mcpHandler) {
      mcpHandler = createCoreMcpHttpHandler({
        owner: superDeps.owner ?? personal?.owner ?? 'owner',
        store,
        clock,
        ledger,
        caps,
        outboundGate: superDeps.outboundGate,
        defaultProject: superDeps.defaultProject,
        grantVersion: superDeps.grantVersion,
        dualBrain: superDeps.memoryRouter?.dualBrain ?? superDeps.dualBrain,
        memoryRouter: superDeps.memoryRouter,
        harness: superDeps.harness,
        skillLoader: superDeps.skillLoader,
        policyGate: superDeps.policyGate,
        ...(activeToolPlane ? { toolPlane: activeToolPlane } : {}),
        extendedTools: Boolean(superDeps.harness),
        token: mcpToken,
        allowNonLoopback: true,
        nowMs: () => clock.now().getTime(),
      })
    }
    return mcpHandler
  }
  const getSessionMcpHandler = (
    claims: SessionTokenClaims,
    sessionBearerToken: string,
  ): CoreMcpHttpHandler => {
    const allowedSet = new Set(claims.allowedTools)
    // When the owner turns the agent on or off mid-turn, the next call gets a handler with the new ceiling.
    const maxSensitivity = tighterSensitivity(claims.maxSensitivity, sessionReadCeiling(store, claims.sessionId))
    const cacheKey = createHash('sha256').update(sessionBearerToken).digest('hex') + maxSensitivity
    const existing = sessionMcpHandlers.get(cacheKey)
    if (existing) return existing
    if (sessionMcpHandlers.size >= 64) {
      const oldestKey = sessionMcpHandlers.keys().next().value
      if (oldestKey !== undefined) {
        const oldest = sessionMcpHandlers.get(oldestKey)
        sessionMcpHandlers.delete(oldestKey)
        if (oldest) void oldest.close().catch(() => {})
      }
    }
    const allExtTools = activeToolPlane ? [] : createCoreExtendedMcpTools()
    const scopedTools = activeToolPlane
      ? undefined
      : (allowedSet.has('*') ? allExtTools : allExtTools.filter(t => allowedSet.has(t.name)))
    const scopedHandler = createCoreMcpHttpHandler({
      owner: claims.owner,
      binding: { sessionId: claims.sessionId, runId: claims.runId },
      // A program can reconnect during one execution. Its next execution gets a new token.
      citedEventRefs: new Set(),
      store,
      clock,
      ledger,
      caps,
      outboundGate: superDeps.outboundGate,
      defaultProject: superDeps.defaultProject,
      grantVersion: superDeps.grantVersion,
      dualBrain: superDeps.memoryRouter?.dualBrain ?? superDeps.dualBrain,
      memoryRouter: superDeps.memoryRouter,
      harness: superDeps.harness,
      skillLoader: superDeps.skillLoader,
      policyGate: superDeps.policyGate,
      ...(activeToolPlane ? { toolPlane: activeToolPlane } : {}),
      allowedTools: claims.allowedTools,
      origin: 'agent_inferred',
      maxSensitivity,
      streamSensitivity: superDeps.streamSensitivity,
      taintTags: claims.maxSensitivity === 'l4' ? ['l4'] : [],
      ...(scopedTools ? { tools: scopedTools } : {}),
      token: sessionBearerToken,
      sessionTokenSecret: superDeps.sessionTokenSecret,
      db: store.rawDb,
      expectedOwner: claims.owner,
      allowNonLoopback: true,
      nowMs: () => clock.now().getTime(),
    })
    sessionMcpHandlers.set(cacheKey, scopedHandler)
    return scopedHandler
  }
  async function route(req: IncomingMessage, res: ServerResponse) {
    normalizeMecHeaders(req.headers)
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname.split('/').map(decode)
    if (path[1] === 'mcp' && path.length === 2) {
      if (!isValidLocalHostHeader(req) || !isValidCsrfOrigin(req)) {
        return json(res, apiErrorSchema, { error: 'Forbidden' }, 403)
      }
      const remoteAddr = req.socket?.remoteAddress
      if (remoteAddr !== undefined && !isLoopbackAddress(remoteAddr)) {
        return json(res, apiErrorSchema, { error: 'Loopback address required' }, 403)
      }
      if (req.method !== 'POST' && req.method !== 'GET' && req.method !== 'DELETE') {
        return json(res, apiErrorSchema, { error: 'Method not allowed' }, 405)
      }
      const expectedOwnerToken = superDeps.authToken ?? personal?.token
      const headerMcpTok = typeof req.headers['x-mec-mcp-token'] === 'string'
        ? req.headers['x-mec-mcp-token'].trim()
        : Array.isArray(req.headers['x-mec-mcp-token'])
          ? req.headers['x-mec-mcp-token'][0]?.trim()
          : undefined
      const presentedToken = extractHttpToken(req) ?? headerMcpTok
      const ownerMatched = timingSafeTokenEqual(presentedToken, expectedOwnerToken)
      const mcpMatched = timingSafeTokenEqual(presentedToken, mcpToken)
      const sessionResult = (!ownerMatched && !mcpMatched && superDeps.sessionTokenSecret && presentedToken)
        ? verifySessionToken(presentedToken, superDeps.sessionTokenSecret, {
            db: store.rawDb,
            nowSeconds: Math.floor(clock.now().getTime() / 1000),
          })
        : { ok: false as const }
      const expectedOwner = personal?.owner ?? superDeps.owner
      const sessionOwnerOk = sessionResult.ok && (!expectedOwner || sessionResult.claims.owner === expectedOwner)
      if (!ownerMatched && !mcpMatched && !sessionOwnerOk) {
        return json(res, apiErrorSchema, { error: 'Unauthorized MCP request' }, 401)
      }
      if (ownerMatched || mcpMatched) {
        if (ownerMatched && !mcpMatched) {
          req.headers['x-mec-mcp-token'] = mcpToken
        }
        await getMcpHandler().handler(req, res)
        return
      }
      if (sessionResult.ok && presentedToken) {
        if (!req.headers.authorization && !req.headers['x-mec-mcp-token']) {
          req.headers['x-mec-mcp-token'] = presentedToken
        }
        await getSessionMcpHandler(sessionResult.claims, presentedToken).handler(req, res)
        return
      }
      return json(res, apiErrorSchema, { error: 'Unauthorized MCP request' }, 401)
    }
    if (path[1] !== 'api') return json(res, apiErrorSchema, { error: 'Not found' }, 404)
    const expectedOwnerToken = superDeps.authToken ?? personal?.token
    const requestToken = extractHttpToken(req)
    const ownerTokenMatched = timingSafeTokenEqual(requestToken, expectedOwnerToken)
    if (ownerTokenMatched && expectedOwnerToken && req.headers['x-mec-token'] === undefined) {
      req.headers['x-mec-token'] = expectedOwnerToken
    }
    const isHealth = req.method === 'GET' && url.pathname === '/api/health'
    const isWebhook = req.method === 'POST' && path[2] === 'webhooks' && path.length === 4
    const authRequired = Boolean(personal || superDeps.authToken || superDeps.sessionTokenSecret)
    if (await handlePersonalResource(req, res, path, url, store.personal, personal, clock,messages,inboxEvents,ledger,readBriefings,superDeps.outboundGate,superDeps.memoryRouter)) return
    if (await handleSuperAgentRoute(req, res, path, url, personal, superDeps)) return
    const privateArchive = store.privateArchive()
    const eventsOnly = ownerTokenMatched && path.length === 3 && path[2] === 'events' && req.method === 'GET'
    if (privateArchive && !isHealth && !isWebhook && !eventsOnly) {
      return json(res, apiErrorSchema, { error: 'Not found' }, 404)
    }
    if (authRequired && !isHealth && !isWebhook) {
      const expectedOwner = personal?.owner ?? superDeps.owner
      const sessionClaims = !ownerTokenMatched && superDeps.sessionTokenSecret && requestToken
        ? verifySessionToken(requestToken, superDeps.sessionTokenSecret, { db: store.rawDb })
        : null
      const sessionOk = Boolean(
        sessionClaims?.ok
        && (!expectedOwner || sessionClaims.claims.owner === expectedOwner),
      )
      if (!isValidLocalHostHeader(req) || (!ownerTokenMatched && !sessionOk)) {
        return json(res, apiErrorSchema, { error: 'Forbidden' }, 403)
      }
      if (!isValidCsrfOrigin(req)) {
        return json(res, apiErrorSchema, { error: 'Forbidden' }, 403)
      }
    }
    if (req.method !== 'GET') return json(res, apiErrorSchema, { error: 'Method not allowed' }, 405)
    if (path.length === 3) {
      switch (path[2]) {
        case 'health': return json(res, getHealth.spec.response, { ok: true })
        case 'conversations': return json(res, listConversations.spec.response, store.conversations())
        case 'ledger': {
          const today = clock.now()
          today.setHours(0, 0, 0, 0)
          return json(res, ledgerResponse, store.ledger(today.toISOString()))
        }
        case 'status':
          await Promise.all(sources.map(source => source.refresh()))
          return json(res, getStatus.spec.response, {
            connectors: sources.map(source => source.status()),
            capabilities: caps.status(),
            ...(superAgent?.paths ? { paths: superAgent.paths } : {}),
          })
        case 'events':
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
          res.write(': connected\n\n')
          if (ownerTokenMatched) sessionEvents.subscribe(res)
          if (privateArchive) return
          for (const source of sources) res.write(frame({ type: 'connector.status', data: source.status() }))
          clients.add(res)
          res.on('close', () => clients.delete(res))
          return
      }
    }
    const key = path[3]
    if (key && path[2] === 'entities') {
      if (path.length === 5 && path[4] === 'observations') return json(res, listEntityObservations.spec.response, { items: caps.sharedObservations(key) })
      if (path.length === 4) {
        try {
          const result = await caps.entity(key)
          if (result) return json(res, getEntity.spec.response, result)
          return json(res, apiErrorSchema, { error: 'not_found' }, 404)
        } catch (error) {
          if (!(error instanceof EntityLookupFailed)) throw error
          const code = { auth_missing_scope: 403, not_found: 404, timeout: 504, unavailable: 503 }[error.reason.kind]
          return json(res, apiErrorSchema, { error: error.reason.kind }, code)
        }
      }
    }
    if (key && path.length === 5 && path[2] === 'conversations' && path[4] === 'messages') {
      const parsed = streamSchema.safeParse(key)
      if (!parsed.success) throw new BadRequest('Invalid conversation ref')
      const canonical = store.canonical(parsed.data)
      if (!canonical) return json(res, apiErrorSchema, { error: 'Unknown conversation' }, 404)
      const limit = Number(url.searchParams.get('limit') ?? 50)
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new BadRequest('limit must be between 1 and 200')
      const token = url.searchParams.get('before')
      let before
      if (token !== null) {
        const date = instantSchema.safeParse(token)
        const time = date.success ? date.data : store.messageTime(token, canonical)
        if (!time) throw new BadRequest('Invalid message cursor or timestamp')
        before = { time, id: date.success ? '' : token }
      }
      return json(res, listConversationMessages.spec.response, store.messages(canonical, limit, before))
    }
    json(res, apiErrorSchema, { error: 'Not found' }, 404)
  }
  /** Handles one request. The owner listener and the remote-access listener (core/remote) both use it. */
  const dispatch = (req: IncomingMessage, res: ServerResponse) => {
    if (req.method && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      res.once('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) sessionEvents.invalidate()
      })
    }
    const work = route(req, res).catch(error => {
      // The reply says nothing about the cause, so the log must.
      if (!(error instanceof BadRequest)) {
        process.stderr.write(`[supamec][api] ${req.method} ${req.url?.split('?')[0]} failed: ${error instanceof Error ? error.message : String(error)}\n`)
      }
      json(res, apiErrorSchema, { error: error instanceof BadRequest ? error.message : 'Internal server error' },
        error instanceof BadRequest ? 400 : 500)
    }).finally(() => active.delete(work))
    active.add(work)
  }
  const server = createServer(dispatch)
  return {
    ledger,checkBriefing,inboxEvents,mcpToken,dispatch,
    async listen(port: number) {
      await new Promise<void>((resolve, reject) => {
        const failed = (e: Error) => { server.off('listening', ready); reject(e) }
        const ready = () => { server.off('error', failed); resolve() }
        server.once('error', failed).once('listening', ready).listen(port, '127.0.0.1')
      })
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Missing local HTTP address')
      // Remote access comes up after the owner listener and never blocks it (Tailscale can be slow or absent).
      void superDeps.remoteAccess?.start()
      return `http://127.0.0.1:${address.port}`
    },
    sessionAlert: sessionEvents.alert.bind(sessionEvents),
    alertsListening: () => sessionEvents.listening,
    publish(event: ApiEvent) {
      if (event.type === 'session.alert') return
      sessionEvents.invalidate()
      if (!clients.size) return
      if (store.privateArchive()) {
        for (const res of clients) res.end()
        clients.clear()
        return
      }
      if (event.type==='change.ingested' && event.data.kind==='message.created' && !store.archive.event(event.data.id)) return
      const message = frame(event)
      for (const res of clients) {
        if (!res.write(message)) res.destroy()
      }
    },
    publishCustom(type: string, data: unknown) {
      if (type === 'session.alert') return
      sessionEvents.invalidate()
      if (!clients.size) return
      const message = sseFrame({ type, data })
      for (const res of clients) {
        if (!res.write(message)) res.destroy()
      }
    },
    async close() {
      await superDeps.remoteAccess?.close().catch(() => undefined)
      inboxEvents.close()
      await sessionEvents.close()
      if (mcpHandler) await mcpHandler.close().catch(() => {})
      if (sessionMcpHandlers.size > 0) {
        await Promise.all([...sessionMcpHandlers.values()].map(h => h.close().catch(() => {})))
        sessionMcpHandlers.clear()
      }
      for (const res of clients) res.end()
      clients.clear()
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close(e => e ? reject(e) : resolve())
          server.closeAllConnections()
        })
      }
      await Promise.allSettled(active)
    },
  }
}
