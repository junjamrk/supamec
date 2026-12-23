import { AsyncLocalStorage } from 'node:async_hooks'
import { normalizeMecHeaders, readMecFetchHeader } from '../../bootstrap/legacy-compat.ts'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { SESSION_TOKEN_PREFIX, verifySessionToken, type SessionTokenSecretInput } from '../../security/session-token.ts'
import {
  createCoreMcpServer,
  type CoreMcpServerHandle,
  type CoreMcpServerOptions,
} from './core-server.ts'
import { intersectAllowedTools, tighterSensitivity } from './extended-tools.ts'

export interface CoreMcpHttpHandlerOptions extends CoreMcpServerOptions {
  token?: string
  sessionTokenSecret?: SessionTokenSecretInput
  db?: DatabaseSync
  expectedOwner?: string
  allowNonLoopback?: boolean
  enableJsonResponse?: boolean
  sessionIdGenerator?: (() => string) | undefined
  sessionTtlMs?: number
  maxSessions?: number
  nowMs?: () => number
}

export interface CoreMcpHttpHandler {
  readonly token: string
  handler(req: IncomingMessage, res: ServerResponse, parsedBody?: unknown): Promise<void>
  handleWebRequest(req: Request): Promise<Response>
  activeSessionCount(): number
  pruneExpiredSessions(): Promise<number>
  close(): Promise<void>
}

function safeTokenMatch(actual: string | null | undefined, expected: string): boolean {
  if (!actual) return false
  const a = Buffer.from(actual, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function extractBearerOrHeaderToken(
  authHeader: string | string[] | undefined,
  mcpTokenHeader: string | string[] | undefined,
): string | null {
  const rawAuth = Array.isArray(authHeader) ? authHeader[0] : authHeader
  if (typeof rawAuth === 'string') {
    const m = /^Bearer\s+(.+)$/iu.exec(rawAuth.trim())
    if (m?.[1]) return m[1].trim()
  }
  const rawMcp = Array.isArray(mcpTokenHeader) ? mcpTokenHeader[0] : mcpTokenHeader
  if (typeof rawMcp === 'string' && rawMcp.trim()) {
    return rawMcp.trim()
  }
  return null
}

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false
  return (
    remoteAddress === '127.0.0.1'
    || remoteAddress === '::1'
    || remoteAddress === '::ffff:127.0.0.1'
  )
}

/**
 * Creates a Streamable HTTP loopback handler factory for Core MCP Server (`createCoreMcpServer`),
 * supporting both Node.js `http.Server` (`handler(req, res)`) and Web Standard `Request`/`Response` (`handleWebRequest(req)`).
 */
export function createCoreMcpHttpHandler(options: CoreMcpHttpHandlerOptions): CoreMcpHttpHandler {
  const token = options.token?.trim() || randomBytes(24).toString('hex')
  const allowNonLoopback = options.allowNonLoopback === true
  const enableJsonResponse = options.enableJsonResponse ?? true
  const hasExplicitGen = Object.hasOwn(options, 'sessionIdGenerator')
  const sessionIdGenerator = hasExplicitGen ? options.sessionIdGenerator : (() => randomUUID())
  const sessionTtlMs = Math.max(1_000, Math.floor(options.sessionTtlMs ?? 30 * 60_000))
  const maxSessions = Math.max(1, Math.floor(options.maxSessions ?? 64))
  const nowMs = options.nowMs ?? (() => options.clock?.now().getTime() ?? Date.now())

  interface NodeSession {
    transport: StreamableHTTPServerTransport
    mcp: CoreMcpServerHandle
    principal: string
    lastSeenAt: number
  }
  interface WebSession {
    transport: WebStandardStreamableHTTPServerTransport
    mcp: CoreMcpServerHandle
    principal: string
    lastSeenAt: number
  }

  // The SDK handles notifications/cancelled. Raw HTTP clients can just close one POST
  // while keeping other requests on the same MCP session alive.
  const connection = new AsyncLocalStorage<AbortSignal>()
  const createServer = (opts: CoreMcpServerOptions) =>
    createCoreMcpServer({ ...opts, connectionSignal: () => connection.getStore() })
  const handleNode = (transport: StreamableHTTPServerTransport, req: IncomingMessage, res: ServerResponse, parsedBody?: unknown) => {
    const controller = new AbortController()
    const closed = new Promise<void>(resolve => res.once('close', () => {
      if (!res.writableEnded) controller.abort()
      resolve()
    }))
    if (res.destroyed) return Promise.resolve()
    // A cancelled SDK call emits no JSON response, so its handler alone may never settle.
    return Promise.race([closed, connection.run(controller.signal, () => transport.handleRequest(req, res, parsedBody))])
  }
  const handleWeb = (transport: WebStandardStreamableHTTPServerTransport, req: Request) =>
    connection.run(req.signal, () => transport.handleRequest(req))

  const nodeSessions = new Map<string, NodeSession>()
  const webSessions = new Map<string, WebSession>()
  let closed = false

  const cleanupNodeSession = async (sessionId: string) => {
    const entry = nodeSessions.get(sessionId)
    if (!entry) return
    nodeSessions.delete(sessionId)
    try {
      await entry.mcp.close()
    } catch {
      // ignore
    }
  }

  const cleanupWebSession = async (sessionId: string) => {
    const entry = webSessions.get(sessionId)
    if (!entry) return
    webSessions.delete(sessionId)
    try {
      await entry.mcp.close()
    } catch {
      // ignore
    }
  }

  const pruneExpiredSessions = async (): Promise<number> => {
    const cutoff = nowMs() - sessionTtlMs
    const expiredNode = [...nodeSessions.entries()]
      .filter(([, s]) => s.lastSeenAt <= cutoff)
      .map(([id]) => id)
    const expiredWeb = [...webSessions.entries()]
      .filter(([, s]) => s.lastSeenAt <= cutoff)
      .map(([id]) => id)
    await Promise.all([
      ...expiredNode.map(id => cleanupNodeSession(id)),
      ...expiredWeb.map(id => cleanupWebSession(id)),
    ])
    return expiredNode.length + expiredWeb.length
  }

  const authorizeRequest = (presented: string | null): { ok: true; serverOptions: CoreMcpServerOptions; principal: string } | { ok: false; error: string } => {
    if (!presented) return { ok: false, error: 'Unauthorized MCP session token' }
    const principal = createHash('sha256').update(presented).digest('hex')
    if (options.sessionTokenSecret && presented.startsWith(SESSION_TOKEN_PREFIX)) {
      const verified = verifySessionToken(presented, options.sessionTokenSecret, {
        ...(options.db ? { db: options.db } : {}),
        nowSeconds: Math.floor(nowMs() / 1000),
      })
      if (!verified.ok) return { ok: false, error: verified.error }
      if (options.expectedOwner && verified.claims.owner !== options.expectedOwner) {
        return { ok: false, error: 'MCP session token owner mismatch' }
      }
      const allowedTools = intersectAllowedTools(options.allowedTools, verified.claims.allowedTools)
      return {
        ok: true,
        principal,
        serverOptions: {
          ...options,
          authorizationCurrent: () => authorizeRequest(presented).ok,
          binding: { sessionId: verified.claims.sessionId, runId: verified.claims.runId },
          origin: 'agent_inferred',
          owner: verified.claims.owner,
          maxSensitivity: tighterSensitivity(options.maxSensitivity, verified.claims.maxSensitivity),
          ...(allowedTools !== undefined ? { allowedTools } : {}),
        },
      }
    }
    return safeTokenMatch(presented, token) ? { ok: true, principal, serverOptions: options } : { ok: false, error: 'Unauthorized MCP session token' }
  }

  return {
    token,
    activeSessionCount: () => nodeSessions.size + webSessions.size,
    pruneExpiredSessions,
    async handler(req, res, parsedBody) {
      if (closed) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'MCP HTTP server closed' })); return }
      if (!allowNonLoopback && !isLoopbackAddress(req.socket?.remoteAddress)) {
        res.writeHead(403, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Loopback address required' })); return
      }
      normalizeMecHeaders(req.headers)
      const auth = authorizeRequest(extractBearerOrHeaderToken(req.headers.authorization, req.headers['x-mec-mcp-token']))
      if (!auth.ok) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: auth.error })); return }
      await pruneExpiredSessions()
      const rawSessionId = req.headers['mcp-session-id']
      const sessionId = Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId
      if (sessionId && nodeSessions.has(sessionId)) {
        const existing = nodeSessions.get(sessionId)!
        if (existing.principal !== auth.principal) { res.writeHead(403); res.end(); return }
        existing.lastSeenAt = nowMs()
        await handleNode(existing.transport, req, res, parsedBody)
        return
      }
      if (!sessionIdGenerator) {
        const mcp = createServer(auth.serverOptions)
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse })
        await mcp.connect(transport)
        try { await handleNode(transport, req, res, parsedBody) } finally { await mcp.close() }
        return
      }
      if (nodeSessions.size + webSessions.size >= maxSessions) {
        res.writeHead(429, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Maximum MCP HTTP sessions reached' })); return
      }
      const mcp = createServer(auth.serverOptions)
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator,
        enableJsonResponse,
        onsessioninitialized: (sid) => { nodeSessions.set(sid, { transport, mcp, principal: auth.principal, lastSeenAt: nowMs() }) },
        onsessionclosed: (sid) => { void cleanupNodeSession(sid) },
      })
      transport.onclose = () => { if (transport.sessionId) void cleanupNodeSession(transport.sessionId) }
      await mcp.connect(transport)
      await handleNode(transport, req, res, parsedBody)
    },

    async handleWebRequest(req: Request): Promise<Response> {
      if (closed) return new Response(JSON.stringify({ error: 'MCP HTTP server closed' }), { status: 503, headers: { 'Content-Type': 'application/json' } })
      const auth = authorizeRequest(extractBearerOrHeaderToken(req.headers.get('authorization') ?? undefined, readMecFetchHeader(req.headers, 'x-mec-mcp-token')))
      if (!auth.ok) return new Response(JSON.stringify({ error: auth.error }), { status: 401, headers: { 'Content-Type': 'application/json' } })
      await pruneExpiredSessions()
      const sessionId = req.headers.get('mcp-session-id') ?? undefined
      if (sessionId && webSessions.has(sessionId)) {
        const existing = webSessions.get(sessionId)!
        if (existing.principal !== auth.principal) return new Response(null, { status: 403 })
        existing.lastSeenAt = nowMs()
        return handleWeb(existing.transport, req)
      }
      if (!sessionIdGenerator) {
        const mcp = createServer(auth.serverOptions)
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse })
        await mcp.connect(transport)
        try { return await handleWeb(transport, req) } finally { await mcp.close() }
      }
      if (nodeSessions.size + webSessions.size >= maxSessions) {
        return new Response(JSON.stringify({ error: 'Maximum MCP HTTP sessions reached' }), { status: 429, headers: { 'Content-Type': 'application/json' } })
      }
      const mcp = createServer(auth.serverOptions)
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator,
        enableJsonResponse,
        onsessioninitialized: (sid) => { webSessions.set(sid, { transport, mcp, principal: auth.principal, lastSeenAt: nowMs() }) },
        onsessionclosed: (sid) => { void cleanupWebSession(sid) },
      })
      transport.onclose = () => { if (transport.sessionId) void cleanupWebSession(transport.sessionId) }
      await mcp.connect(transport)
      return handleWeb(transport, req)
    },

    async close() {
      if (closed) return
      closed = true
      await Promise.all([...[...nodeSessions.keys()].map(cleanupNodeSession), ...[...webSessions.keys()].map(cleanupWebSession)])
    },
  }
}
