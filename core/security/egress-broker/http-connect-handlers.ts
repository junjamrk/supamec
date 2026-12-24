import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import type { Duplex, Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import tls from 'node:tls'
import type { SessionTokenClaims } from '../session-token.ts'
import { appReadViolation } from './app-egress.ts'
import {
  headerAsString,
  isBinaryOrCompressedResponse,
  normalizeTargetHost,
  parseAuthorityHostPort,
  sanitizeUpstreamHeaders,
  scrubHeaderRecord,
  scrubSecrets,
} from './network-policy.ts'
import {
  authenticateBrokerRequest,
  evaluateBrokerDomainPolicy,
  resolveBrokerCredentialInjection,
} from './policy-and-credentials.ts'
import type { BrokerHandlerContext } from './types.ts'
import { readIncomingBody } from './upstream-transport.ts'

export function parseBrokerHttpTarget(
  req: IncomingMessage,
  forced?: { scheme: 'http' | 'https'; host: string; port: number },
): { url: URL; host: string; port: number } | null {
  const rawUrl = req.url ?? '/'
  const hostHeader = headerAsString(req.headers.host)
  if (forced) {
    if (hostHeader) {
      const parsedHeader = parseAuthorityHostPort(hostHeader, forced.port)
      if (!parsedHeader || parsedHeader.host !== forced.host) {
        return null
      }
    }
    try {
      if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
        const parsed = new URL(rawUrl)
        if (parsed.username || parsed.password) return null
        const normHost = normalizeTargetHost(parsed.hostname)
        if (!normHost || normHost !== forced.host) return null
        const port = parsed.port ? Number(parsed.port) : forced.port
        if (!Number.isInteger(port) || port < 1 || port > 65535) return null
        return { url: parsed, host: forced.host, port }
      }
      const pathPart = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`
      const portSuffix =
        (forced.scheme === 'https' && forced.port === 443) || (forced.scheme === 'http' && forced.port === 80)
          ? ''
          : `:${forced.port}`
      const url = new URL(pathPart, `${forced.scheme}://${forced.host}${portSuffix}`)
      if (url.username || url.password) return null
      return { url, host: forced.host, port: forced.port }
    } catch {
      return null
    }
  }

  if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
    try {
      const parsed = new URL(rawUrl)
      if (parsed.username || parsed.password) return null
      const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80)
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null
      const normHost = normalizeTargetHost(parsed.hostname)
      if (!normHost) return null
      if (hostHeader) {
        const parsedHeader = parseAuthorityHostPort(hostHeader, port)
        // Node's `http.request({ socketPath })` defaults `Host` to `localhost`; allow that default
        // for absolute-form proxy URLs while rejecting conflicting non-localhost Host headers.
        const isNodeSocketDefaultHost = parsedHeader?.host === 'localhost'
        if (!parsedHeader || (!isNodeSocketDefaultHost && parsedHeader.host !== normHost)) {
          return null
        }
      }
      return { url: parsed, host: normHost, port }
    } catch {
      return null
    }
  }

  if (rawUrl.startsWith('/') && hostHeader) {
    const parsedHeader = parseAuthorityHostPort(hostHeader, 80)
    if (!parsedHeader) return null
    try {
      const url = new URL(rawUrl, `http://${hostHeader}`)
      if (url.username || url.password) return null
      return { url, host: parsedHeader.host, port: parsedHeader.port }
    } catch {
      return null
    }
  }

  return null
}

export function sendBrokerJsonError(res: ServerResponse, statusCode: number, reason: string): void {
  if (res.headersSent || res.destroyed) return
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify({ error: reason }))
}

async function pipeStreamingResponse(
  stream: Readable,
  res: ServerResponse,
  statusCode: number,
  outHeaders: Record<string, string | string[]>,
  secretsToRedact: readonly string[],
  skipBodyRedaction: boolean,
  maxResponseBytes: number,
): Promise<void> {
  const activeSecrets = skipBodyRedaction
    ? []
    : secretsToRedact.filter((s) => s.length > 0)
  const maxSecretLen = activeSecrets.reduce((max, s) => Math.max(max, s.length), 0)
  const keepTailLen = maxSecretLen > 1 ? maxSecretLen - 1 : 0

  if (activeSecrets.length > 0) {
    // Remove Content-Length and let Node emit Transfer-Encoding: chunked cleanly
    for (const k of Object.keys(outHeaders)) {
      if (k.toLowerCase() === 'content-length') {
        delete outHeaders[k]
      }
    }
  }

  let headersSent = false
  let totalBytes = 0
  const decoder = activeSecrets.length > 0 ? new StringDecoder('utf8') : null
  let carry = ''

  await new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false
    const finishResolve = () => {
      if (settled) return
      settled = true
      resolvePromise()
    }
    const finishReject = (err: Error) => {
      if (settled) return
      settled = true
      rejectPromise(err)
    }

    const failTooLarge = () => {
      stream.destroy()
      if (!headersSent && !res.headersSent) {
        sendBrokerJsonError(res, 502, 'response_too_large')
        finishResolve()
        return
      }
      if (!res.destroyed) {
        res.destroy(new Error('Response exceeds maxResponseBytes'))
      }
      finishReject(new Error('Response exceeds maxResponseBytes'))
    }

    stream.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      totalBytes += buf.length
      if (totalBytes > maxResponseBytes) {
        failTooLarge()
        return
      }
      if (!headersSent) {
        headersSent = true
        res.writeHead(statusCode, outHeaders)
      }
      if (!decoder || activeSecrets.length === 0) {
        res.write(buf)
        return
      }
      const combined = carry + decoder.write(buf)
      const scrubbed = scrubSecrets(combined, activeSecrets)
      if (keepTailLen > 0 && scrubbed.length > keepTailLen) {
        const emitLen = scrubbed.length - keepTailLen
        res.write(scrubbed.slice(0, emitLen), 'utf8')
        carry = scrubbed.slice(emitLen)
      } else if (keepTailLen === 0) {
        if (scrubbed.length > 0) res.write(scrubbed, 'utf8')
        carry = ''
      } else {
        carry = scrubbed
      }
    })

    stream.on('end', () => {
      if (!headersSent) {
        headersSent = true
        res.writeHead(statusCode, outHeaders)
      }
      if (decoder && activeSecrets.length > 0) {
        const tail = scrubSecrets(carry + decoder.end(), activeSecrets)
        if (tail.length > 0) {
          res.write(tail, 'utf8')
        }
      }
      res.end()
      finishResolve()
    })

    stream.on('error', (err) => {
      if (!headersSent && !res.headersSent) {
        finishReject(err)
      } else {
        if (!res.destroyed) res.destroy(err)
        finishResolve()
      }
    })

    stream.on('close', () => {
      if (!settled) {
        if (!res.destroyed && !res.writableEnded) {
          res.destroy()
        }
        finishResolve()
      }
    })
  })
}

export async function handleBrokerHttpRequest(
  ctx: BrokerHandlerContext,
  req: IncomingMessage,
  res: ServerResponse,
  tunnelCtx?: {
    forcedScheme: 'http' | 'https'
    forcedHost: string
    forcedPort: number
    fallbackClaims?: SessionTokenClaims
    preResolvedPinnedIps?: readonly string[]
  },
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase()
  const target = parseBrokerHttpTarget(
    req,
    tunnelCtx
      ? { scheme: tunnelCtx.forcedScheme, host: tunnelCtx.forcedHost, port: tunnelCtx.forcedPort }
      : undefined,
  )
  const targetHost = target?.host ?? (tunnelCtx?.forcedHost ?? headerAsString(req.headers.host) ?? 'unknown')
  const targetPort = target?.port ?? (tunnelCtx?.forcedPort ?? 80)
  const targetPath = target ? `${target.url.pathname}${target.url.search}` : req.url

  const auth = authenticateBrokerRequest(ctx, req.headers, tunnelCtx?.fallbackClaims)
  if (!auth.ok) {
    ctx.recordAudit({
      timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
      method,
      targetHost,
      targetPort,
      path: targetPath,
      decision: 'deny',
      statusCode: auth.statusCode,
      reason: auth.reason,
      credentialInjected: false,
    })
    sendBrokerJsonError(res, auth.statusCode, auth.reason)
    return
  }

  const claims = auth.claims
  if (claims?.maxSensitivity === 'l4') {
    ctx.recordAudit({
      timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
      method,
      targetHost,
      targetPort,
      path: targetPath,
      decision: 'deny',
      statusCode: 403,
      reason: 'l4_taint_egress_blocked',
      sessionId: claims.sessionId,
      runId: claims.runId,
      owner: claims.owner,
      credentialInjected: false,
    })
    sendBrokerJsonError(res, 403, 'l4_taint_egress_blocked')
    return
  }
  if (!target) {
    const reason = tunnelCtx ? 'host_sni_mismatch' : 'invalid_target_url'
    const statusCode = tunnelCtx ? 403 : 400
    ctx.recordAudit({
      timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
      method,
      targetHost,
      targetPort,
      path: targetPath,
      decision: 'deny',
      statusCode,
      reason,
      sessionId: claims?.sessionId,
      runId: claims?.runId,
      owner: claims?.owner,
      credentialInjected: false,
    })
    sendBrokerJsonError(res, statusCode, reason)
    return
  }

  const violation = appReadViolation(claims, method, req.headers)
  if (violation) {
    ctx.recordAudit({
      timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
      method,
      targetHost: target.host,
      targetPort: target.port,
      path: targetPath,
      decision: 'deny',
      statusCode: 403,
      reason: violation,
      sessionId: claims?.sessionId,
      runId: claims?.runId,
      owner: claims?.owner,
      credentialInjected: false,
    })
    sendBrokerJsonError(res, 403, violation)
    return
  }

  const policy = await evaluateBrokerDomainPolicy(ctx, target.host, claims)
  if (!policy.allowed || !policy.normalizedHost) {
    ctx.recordAudit({
      timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
      method,
      targetHost: target.host,
      targetPort: target.port,
      path: targetPath,
      decision: 'deny',
      statusCode: 403,
      reason: policy.reason,
      sessionId: claims?.sessionId,
      runId: claims?.runId,
      owner: claims?.owner,
      credentialInjected: false,
    })
    sendBrokerJsonError(res, 403, policy.reason)
    return
  }

  const pinnedIps = policy.pinnedIps ?? tunnelCtx?.preResolvedPinnedIps

  const cred = await resolveBrokerCredentialInjection(ctx, policy.normalizedHost, req.headers, claims)
  if (!cred.ok) {
    ctx.recordAudit({
      timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
      method,
      targetHost: policy.normalizedHost,
      targetPort: target.port,
      path: targetPath,
      decision: 'deny',
      statusCode: cred.statusCode,
      reason: cred.reason,
      sessionId: claims?.sessionId,
      runId: claims?.runId,
      owner: claims?.owner,
      credentialInjected: false,
    })
    sendBrokerJsonError(res, cred.statusCode, cred.reason)
    return
  }

  let body: Buffer
  try {
    body = await readIncomingBody(req, ctx.maxBodyBytes)
  } catch {
    ctx.recordAudit({
      timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
      method,
      targetHost: policy.normalizedHost,
      targetPort: target.port,
      path: targetPath,
      decision: 'deny',
      statusCode: 413,
      reason: 'request_body_too_large',
      sessionId: claims?.sessionId,
      runId: claims?.runId,
      owner: claims?.owner,
      credentialInjected: false,
    })
    sendBrokerJsonError(res, 413, 'request_body_too_large')
    return
  }

  const upstreamHeaders = sanitizeUpstreamHeaders(req.headers, cred.extraStripHeaders)
  upstreamHeaders.host = target.url.host
  for (const [k, v] of Object.entries(cred.injectedHeaders)) {
    upstreamHeaders[k] = v
  }

  try {
    const upstreamRes = await ctx.upstreamHandler({
      method,
      url: target.url.toString(),
      targetHost: policy.normalizedHost,
      targetPort: target.port,
      headers: upstreamHeaders,
      body,
      claims,
      ...(pinnedIps ? { pinnedIps, pinnedIp: pinnedIps[0] } : {}),
    })

    const outHeaders: Record<string, string | string[]> = {}
    if (upstreamRes.headers) {
      for (const [k, v] of Object.entries(upstreamRes.headers)) {
        if (k.toLowerCase() === 'transfer-encoding') continue
        outHeaders[k] = v
      }
    }
    const scrubbedHeaders = scrubHeaderRecord(outHeaders, cred.injectedSecrets)
    const skipBodyRedaction = isBinaryOrCompressedResponse(scrubbedHeaders)

    if (upstreamRes.stream) {
      ctx.recordAudit({
        timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
        method,
        targetHost: policy.normalizedHost,
        targetPort: target.port,
        path: targetPath,
        decision: 'allow',
        statusCode: upstreamRes.statusCode,
        reason: 'allowed',
        sessionId: claims?.sessionId,
        runId: claims?.runId,
        owner: claims?.owner,
        credentialInjected: cred.credentialInjected,
        ...(cred.credentialRuleId !== undefined ? { credentialRuleId: cred.credentialRuleId } : {}),
        ...(pinnedIps?.[0] ? { pinnedIp: pinnedIps[0] } : {}),
      })
      await pipeStreamingResponse(
        upstreamRes.stream,
        res,
        upstreamRes.statusCode,
        scrubbedHeaders,
        cred.injectedSecrets,
        skipBodyRedaction,
        ctx.maxResponseBytes,
      )
      return
    }

    const rawBody = Buffer.isBuffer(upstreamRes.body)
      ? upstreamRes.body
      : Buffer.from(upstreamRes.body, 'utf8')
    if (rawBody.length > ctx.maxResponseBytes) {
      ctx.recordAudit({
        timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
        method,
        targetHost: policy.normalizedHost,
        targetPort: target.port,
        path: targetPath,
        decision: 'deny',
        statusCode: 502,
        reason: 'response_too_large',
        sessionId: claims?.sessionId,
        runId: claims?.runId,
        owner: claims?.owner,
        credentialInjected: cred.credentialInjected,
        ...(cred.credentialRuleId !== undefined ? { credentialRuleId: cred.credentialRuleId } : {}),
      })
      sendBrokerJsonError(res, 502, 'response_too_large')
      return
    }

    const shouldRedactBody = cred.injectedSecrets.length > 0 && !skipBodyRedaction
    const safeBody = shouldRedactBody
      ? Buffer.from(scrubSecrets(rawBody.toString('utf8'), cred.injectedSecrets), 'utf8')
      : rawBody

    if (shouldRedactBody) {
      // Strip Content-Length so Node emits Transfer-Encoding: chunked without mismatched length
      for (const k of Object.keys(scrubbedHeaders)) {
        if (k.toLowerCase() === 'content-length') {
          delete scrubbedHeaders[k]
        }
      }
    }

    ctx.recordAudit({
      timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
      method,
      targetHost: policy.normalizedHost,
      targetPort: target.port,
      path: targetPath,
      decision: 'allow',
      statusCode: upstreamRes.statusCode,
      reason: 'allowed',
      sessionId: claims?.sessionId,
      runId: claims?.runId,
      owner: claims?.owner,
      credentialInjected: cred.credentialInjected,
      ...(cred.credentialRuleId !== undefined ? { credentialRuleId: cred.credentialRuleId } : {}),
      ...(pinnedIps?.[0] ? { pinnedIp: pinnedIps[0] } : {}),
    })

    res.writeHead(upstreamRes.statusCode, scrubbedHeaders)
    if (shouldRedactBody) {
      res.write(safeBody)
      res.end()
    } else {
      res.end(safeBody)
    }
  } catch (err) {
    const msg = scrubSecrets(
      err instanceof Error ? err.message : 'upstream_error',
      cred.injectedSecrets,
    )
    ctx.recordAudit({
      timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
      method,
      targetHost: policy.normalizedHost,
      targetPort: target.port,
      path: targetPath,
      decision: 'deny',
      statusCode: 502,
      reason: 'upstream_error',
      sessionId: claims?.sessionId,
      runId: claims?.runId,
      owner: claims?.owner,
      credentialInjected: cred.credentialInjected,
      ...(cred.credentialRuleId !== undefined ? { credentialRuleId: cred.credentialRuleId } : {}),
    })
    sendBrokerJsonError(res, 502, `upstream_error: ${msg}`)
  }
}

export async function handleBrokerConnectRequest(
  ctx: BrokerHandlerContext,
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
): Promise<void> {
  const rejectConnect = (statusCode: number, reason: string) => {
    if (!clientSocket.destroyed) {
      const body = JSON.stringify({ error: reason })
      const statusText = statusCode === 401 ? 'Unauthorized' : statusCode === 403 ? 'Forbidden' : 'Bad Gateway'
      clientSocket.write(
        `HTTP/1.1 ${statusCode} ${statusText}\r\n`
        + 'Content-Type: application/json; charset=utf-8\r\n'
        + 'Connection: close\r\n'
        + `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      )
      clientSocket.destroy()
    }
  }

  const authority = req.url ?? ''
  const parsed = parseAuthorityHostPort(authority, 443)
  const targetHost = parsed?.host ?? authority
  const targetPort = parsed?.port ?? 443

  const auth = authenticateBrokerRequest(ctx, req.headers)
  if (!auth.ok) {
    ctx.recordAudit({
      timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
      method: 'CONNECT',
      targetHost,
      targetPort,
      decision: 'deny',
      statusCode: auth.statusCode,
      reason: auth.reason,
      credentialInjected: false,
    })
    rejectConnect(auth.statusCode, auth.reason)
    return
  }

  const claims = auth.claims
  if (claims?.maxSensitivity === 'l4') {
    ctx.recordAudit({
      timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
      method: 'CONNECT',
      targetHost,
      targetPort,
      decision: 'deny',
      statusCode: 403,
      reason: 'l4_taint_egress_blocked',
      sessionId: claims.sessionId,
      runId: claims.runId,
      owner: claims.owner,
      credentialInjected: false,
    })
    rejectConnect(403, 'l4_taint_egress_blocked')
    return
  }
  if (!parsed) {
    ctx.recordAudit({
      timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
      method: 'CONNECT',
      targetHost,
      targetPort,
      decision: 'deny',
      statusCode: 400,
      reason: 'invalid_connect_authority',
      sessionId: claims?.sessionId,
      runId: claims?.runId,
      owner: claims?.owner,
      credentialInjected: false,
    })
    rejectConnect(400, 'invalid_connect_authority')
    return
  }

  if (!ctx.allowedConnectPorts.has(parsed.port)) {
    ctx.recordAudit({
      timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
      method: 'CONNECT',
      targetHost: parsed.host,
      targetPort: parsed.port,
      decision: 'deny',
      statusCode: 403,
      reason: 'connect_port_not_allowed',
      sessionId: claims?.sessionId,
      runId: claims?.runId,
      owner: claims?.owner,
      credentialInjected: false,
    })
    rejectConnect(403, 'connect_port_not_allowed')
    return
  }

  const policy = await evaluateBrokerDomainPolicy(ctx, parsed.host, claims)
  if (!policy.allowed || !policy.normalizedHost) {
    ctx.recordAudit({
      timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
      method: 'CONNECT',
      targetHost: parsed.host,
      targetPort: parsed.port,
      decision: 'deny',
      statusCode: 403,
      reason: policy.reason,
      sessionId: claims?.sessionId,
      runId: claims?.runId,
      owner: claims?.owner,
      credentialInjected: false,
    })
    rejectConnect(403, policy.reason)
    return
  }

  // An app's tunnel is always opened up, because a blind one would hide the method.
  if (claims?.appEgress || ctx.shouldUseTlsMitm(policy.normalizedHost)) {
    const normalizedHost = policy.normalizedHost
    ctx.recordAudit({
      timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
      method: 'CONNECT',
      targetHost: normalizedHost,
      targetPort: parsed.port,
      decision: 'allow',
      statusCode: 200,
      reason: 'allowed_tls_mitm',
      sessionId: claims?.sessionId,
      runId: claims?.runId,
      owner: claims?.owner,
      credentialInjected: false,
      ...(policy.pinnedIps?.[0] ? { pinnedIp: policy.pinnedIps[0] } : {}),
    })

    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length > 0 && typeof clientSocket.unshift === 'function') {
      clientSocket.unshift(head)
    }

    const defaultLeaf = ctx.ephemeralCa.getLeafMaterial(normalizedHost)
    const tlsSocket = new tls.TLSSocket(clientSocket, {
      isServer: true,
      key: defaultLeaf.keyPem,
      cert: defaultLeaf.certPem,
      SNICallback: (servername, cb) => {
        const normSni = servername ? normalizeTargetHost(servername) : null
        if (ctx.requireSniMatch && (!normSni || normSni !== normalizedHost)) {
          ctx.recordAudit({
            timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
            method: 'CONNECT',
            targetHost: normalizedHost,
            targetPort: parsed.port,
            decision: 'deny',
            statusCode: 403,
            reason: 'sni_host_mismatch',
            sessionId: claims?.sessionId,
            runId: claims?.runId,
            owner: claims?.owner,
            credentialInjected: false,
          })
          cb(new Error(`SNI '${servername ?? ''}' does not match CONNECT host '${normalizedHost}'`), undefined)
          return
        }
        const leaf = ctx.ephemeralCa.getLeafMaterial(normalizedHost)
        cb(null, tls.createSecureContext({ key: leaf.keyPem, cert: leaf.certPem }))
      },
    })

    ctx.openSockets.add(tlsSocket)
    ctx.tlsSocketMeta.set(tlsSocket, {
      host: normalizedHost,
      port: parsed.port,
      claims,
      pinnedIps: policy.pinnedIps,
    })

    tlsSocket.on('error', () => {
      ctx.openSockets.delete(tlsSocket)
      if (!tlsSocket.destroyed) tlsSocket.destroy()
      if (!clientSocket.destroyed) clientSocket.destroy()
    })
    tlsSocket.on('close', () => {
      ctx.openSockets.delete(tlsSocket)
      if (!clientSocket.destroyed) clientSocket.destroy()
    })

    const mitmServer = ctx.ensureMitmHttpServer()
    mitmServer.emit('connection', tlsSocket as unknown as Socket)
    return
  }

  try {
    const upstreamSocket = await ctx.connectHandler(
      policy.normalizedHost,
      parsed.port,
      policy.pinnedIps,
    )
    ctx.openUpstreamSockets.add(upstreamSocket)
    ctx.recordAudit({
      timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
      method: 'CONNECT',
      targetHost: policy.normalizedHost,
      targetPort: parsed.port,
      decision: 'allow',
      statusCode: 200,
      reason: 'allowed',
      sessionId: claims?.sessionId,
      runId: claims?.runId,
      owner: claims?.owner,
      credentialInjected: false,
      ...(policy.pinnedIps?.[0] ? { pinnedIp: policy.pinnedIps[0] } : {}),
    })
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length > 0) {
      upstreamSocket.write(head)
    }
    upstreamSocket.pipe(clientSocket)
    clientSocket.pipe(upstreamSocket)
    const cleanup = () => {
      ctx.openUpstreamSockets.delete(upstreamSocket)
      if (!upstreamSocket.destroyed) upstreamSocket.destroy()
      if (!clientSocket.destroyed) clientSocket.destroy()
    }
    upstreamSocket.on('error', cleanup)
    clientSocket.on('error', cleanup)
    upstreamSocket.on('close', cleanup)
    clientSocket.on('close', cleanup)
  } catch {
    ctx.recordAudit({
      timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(),
      method: 'CONNECT',
      targetHost: policy.normalizedHost,
      targetPort: parsed.port,
      decision: 'deny',
      statusCode: 502,
      reason: 'connect_upstream_failed',
      sessionId: claims?.sessionId,
      runId: claims?.runId,
      owner: claims?.owner,
      credentialInjected: false,
    })
    rejectConnect(502, 'connect_upstream_failed')
  }
}
