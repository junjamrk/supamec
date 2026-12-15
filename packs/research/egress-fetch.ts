import { readFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { basename } from 'node:path'
import type { Duplex } from 'node:stream'
import tls from 'node:tls'
import {
  assertSafeResearchUrl,
  extractPdfText,
  htmlToMarkdown,
  rssToMarkdown,
  type FetchedResearchDocument,
  type ResearchEgressProxyConfig,
} from './transforms.ts'

export const DEFAULT_FETCH_TIMEOUT_MS = 15_000
export const DEFAULT_FETCH_MAX_BYTES = 2 * 1024 * 1024
export const HARD_FETCH_MAX_BYTES = 5 * 1024 * 1024

async function readBoundedBytes(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Buffer> {
  if (!body) return Buffer.alloc(0)
  const reader = body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error(`Research fetch exceeded max response size (${maxBytes} bytes)`)
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks)
}

export function decodeHttpChunkedBody(raw: Buffer, maxBytes: number): Buffer {
  const chunks: Buffer[] = []
  let offset = 0
  let total = 0
  while (offset < raw.length) {
    const lineEnd = raw.indexOf('\r\n', offset)
    if (lineEnd === -1) throw new Error('Malformed chunked HTTP response: missing chunk size CRLF')
    const sizeLine = raw.subarray(offset, lineEnd).toString('latin1').split(';')[0]?.trim() ?? ''
    if (!/^[0-9a-f]+$/iu.test(sizeLine)) throw new Error(`Malformed chunked HTTP response: invalid chunk size '${sizeLine}'`)
    const chunkSize = Number.parseInt(sizeLine, 16)
    offset = lineEnd + 2
    if (chunkSize === 0) return Buffer.concat(chunks)
    if (total + chunkSize > maxBytes) throw new Error(`Research fetch exceeded max response size (${maxBytes} bytes)`)
    if (offset + chunkSize + 2 > raw.length) throw new Error('Malformed chunked HTTP response: truncated chunk payload')
    chunks.push(raw.subarray(offset, offset + chunkSize))
    total += chunkSize
    offset += chunkSize
    if (raw[offset] !== 0x0d || raw[offset + 1] !== 0x0a) throw new Error('Malformed chunked HTTP response: missing trailing CRLF after chunk')
    offset += 2
  }
  throw new Error('Malformed chunked HTTP response: missing terminating zero chunk')
}

async function canConnectSocket(target: { host: string; port: number } | { path: string }): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = 'path' in target ? net.connect({ path: target.path }) : net.connect({ host: target.host, port: target.port })
    const timer = setTimeout(() => { probe.destroy(); resolve(false) }, 500)
    timer.unref?.()
    probe.once('connect', () => { clearTimeout(timer); probe.destroy(); resolve(true) })
    probe.once('error', (err: NodeJS.ErrnoException) => { clearTimeout(timer); probe.destroy(); resolve(err.code !== 'EPERM') })
  })
}

function parseRawHttpResponse(rawAll: Buffer, maxBytes: number): { status: number; contentType: string; body: Buffer } {
  const splitIdx = rawAll.indexOf('\r\n\r\n')
  if (splitIdx === -1) return { status: 200, contentType: 'text/plain', body: rawAll.subarray(0, maxBytes) }
  const headStr = rawAll.subarray(0, splitIdx).toString('latin1')
  const rawBody = rawAll.subarray(splitIdx + 4)
  const isChunked = /(?:^|\r\n)transfer-encoding:\s*[^\r\n]*\bchunked\b/imu.test(headStr)
  const bodyBuf = isChunked ? decodeHttpChunkedBody(rawBody, maxBytes) : rawBody
  if (bodyBuf.length > maxBytes) throw new Error(`Research fetch exceeded max response size (${maxBytes} bytes)`)
  const statusMatch = /^HTTP\/1\.[01]\s+(\d+)/i.exec(headStr)
  const ctMatch = /^content-type:\s*(.+)$/imu.exec(headStr)
  return {
    status: statusMatch ? Number(statusMatch[1]) : 200,
    contentType: ctMatch?.[1]?.trim() ?? 'text/plain',
    body: bodyBuf,
  }
}

function sendHttpOverDuplex(
  duplex: Duplex,
  targetUrl: URL,
  proxyHeaders: Record<string, string>,
  opts: { timeoutMs: number; maxBytes: number },
): Promise<{ status: number; contentType: string; body: Buffer }> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => duplex.destroy(new Error(`Research fetch timed out after ${opts.timeoutMs}ms`)), opts.timeoutMs)
    timer.unref?.()
    const rawChunks: Buffer[] = []
    let total = 0
    duplex.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > opts.maxBytes + 65_536) {
        duplex.destroy(new Error(`Research fetch exceeded max response size (${opts.maxBytes} bytes)`))
        return
      }
      rawChunks.push(chunk)
    })
    duplex.once('end', () => {
      clearTimeout(timer)
      try {
        resolvePromise(parseRawHttpResponse(Buffer.concat(rawChunks), opts.maxBytes))
      } catch (err) {
        reject(err)
      }
    })
    duplex.once('error', (err) => { clearTimeout(timer); reject(err) })
    const headerLines = [
      `GET ${targetUrl.toString()} HTTP/1.1`,
      `Host: ${targetUrl.host}`,
      'Connection: close',
      'Accept: text/markdown, text/html, application/rss+xml, application/atom+xml, application/xml, application/pdf, text/plain;q=0.9',
      ...Object.entries(proxyHeaders).map(([k, v]) => `${k}: ${v}`),
      '',
      '',
    ].join('\r\n')
    queueMicrotask(() => duplex.write(headerLines))
  })
}

export async function fetchViaEgressProxy(
  targetUrl: URL,
  proxy: ResearchEgressProxyConfig,
  opts: { timeoutMs: number; maxBytes: number },
): Promise<{ status: number; contentType: string; body: Buffer }> {
  let proxyUrl = proxy.proxyUrl ? new URL(proxy.proxyUrl) : null
  let socketPath = proxy.socketPath
  if (proxy.connect) {
    if (proxyUrl && !(await canConnectSocket({ host: proxyUrl.hostname, port: Number(proxyUrl.port || 8080) }))) proxyUrl = null
    if (!proxyUrl && socketPath && !(await canConnectSocket({ path: socketPath }))) socketPath = undefined
  }
  const proxyHeaders: Record<string, string> = {}
  if (proxy.sessionToken) {
    proxyHeaders['Proxy-Authorization'] = `Bearer ${proxy.sessionToken}`
    proxyHeaders['X-MEC-Session-Token'] = proxy.sessionToken
  }

  if (targetUrl.protocol === 'http:') {
    if (!proxyUrl && !socketPath && proxy.connect) {
      return sendHttpOverDuplex(proxy.connect(), targetUrl, proxyHeaders, opts)
    }
    return new Promise((resolvePromise, reject) => {
      const sendReq = () => {
        const reqOpts: http.RequestOptions = {
          ...(proxyUrl ? { host: proxyUrl.hostname, port: Number(proxyUrl.port || 80) } : { socketPath }),
          method: 'GET',
          path: targetUrl.toString(),
          headers: {
            Host: targetUrl.host,
            Accept: 'text/markdown, text/html, application/rss+xml, application/atom+xml, application/xml, application/pdf, text/plain;q=0.9',
            ...proxyHeaders,
          },
          timeout: opts.timeoutMs,
        }
        const req = http.request(reqOpts, (res) => {
          const chunks: Buffer[] = []
          let total = 0
          res.on('data', (chunk: Buffer) => {
            total += chunk.length
            if (total > opts.maxBytes) { req.destroy(new Error(`Research fetch exceeded max response size (${opts.maxBytes} bytes)`)); return }
            chunks.push(chunk)
          })
          res.on('end', () => resolvePromise({ status: res.statusCode ?? 200, contentType: String(res.headers['content-type'] ?? 'text/plain'), body: Buffer.concat(chunks) }))
          res.on('error', reject)
        })
        req.on('timeout', () => req.destroy(new Error(`Research fetch timed out after ${opts.timeoutMs}ms`)))
        req.on('error', (err: NodeJS.ErrnoException) => {
          if (err.code === 'EPERM' && proxy.connect) {
            void sendHttpOverDuplex(proxy.connect(), targetUrl, proxyHeaders, opts).then(resolvePromise, reject)
            return
          }
          reject(err)
        })
        req.end()
      }
      sendReq()
    })
  }

  const targetPort = Number(targetUrl.port || 443)
  return new Promise((resolvePromise, reject) => {
    const startConnect = (forceInProcess: boolean) => {
      const useInProcess = forceInProcess || (!proxyUrl && !socketPath && Boolean(proxy.connect))
      const sock: Duplex = useInProcess && proxy.connect
        ? proxy.connect()
        : proxyUrl
          ? net.connect({ host: proxyUrl.hostname, port: Number(proxyUrl.port || 8080) })
          : net.connect({ path: socketPath! })
      const timer = setTimeout(() => sock.destroy(new Error(`Research fetch timed out after ${opts.timeoutMs}ms`)), opts.timeoutMs)
      timer.unref?.()
      let connected = false
      sock.once('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(timer)
        if (!connected && !forceInProcess && err.code === 'EPERM' && proxy.connect) { startConnect(true); return }
        reject(err)
      })
      const onConnect = () => {
        connected = true
        const authLines = Object.entries(proxyHeaders).map(([k, v]) => `${k}: ${v}\r\n`).join('')
        let headerBuf = ''
        const onData = (chunk: Buffer) => {
          headerBuf += chunk.toString('latin1')
          if (headerBuf.indexOf('\r\n\r\n') === -1) return
          sock.off('data', onData)
          const statusLine = headerBuf.slice(0, headerBuf.indexOf('\r\n'))
          if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
            clearTimeout(timer); sock.destroy(); reject(new Error(`EgressBroker CONNECT rejected: ${statusLine}`)); return
          }
          const ca = proxy.caCertPem ?? (proxy.caCertPath ? readFileSync(proxy.caCertPath, 'utf8') : undefined)
          const tlsSocket = tls.connect({ socket: sock, servername: targetUrl.hostname, ...(ca ? { ca } : {}) })
          const reqPath = `${targetUrl.pathname || '/'}${targetUrl.search || ''}`
          tlsSocket.once('secureConnect', () => {
            tlsSocket.write(`GET ${reqPath} HTTP/1.1\r\nHost: ${targetUrl.host}\r\nConnection: close\r\nAccept: text/markdown, text/html, application/rss+xml, application/pdf, text/plain\r\n\r\n`)
          })
          const rawChunks: Buffer[] = []
          let total = 0
          tlsSocket.on('data', (c: Buffer) => {
            total += c.length
            if (total > opts.maxBytes + 65_536) { tlsSocket.destroy(new Error(`Research fetch exceeded max response size (${opts.maxBytes} bytes)`)); return }
            rawChunks.push(c)
          })
          tlsSocket.on('end', () => {
            clearTimeout(timer)
            try { resolvePromise(parseRawHttpResponse(Buffer.concat(rawChunks), opts.maxBytes)) } catch (err) { reject(err) }
          })
          tlsSocket.on('error', (err) => { clearTimeout(timer); reject(err) })
        }
        sock.on('data', onData)
        sock.write(`CONNECT ${targetUrl.hostname}:${targetPort} HTTP/1.1\r\nHost: ${targetUrl.hostname}:${targetPort}\r\n${authLines}\r\n`)
      }
      if (useInProcess) queueMicrotask(onConnect)
      else sock.once('connect', onConnect)
    }
    startConnect(false)
  })
}

export async function fetchWebDocument(opts: {
  url: string
  timeoutMs?: number
  maxBytes?: number
  fetchImpl?: typeof fetch
  egressBroker?: ResearchEgressProxyConfig
  dnsResolver?: (hostname: string) => Promise<string[]>
  allowLoopbackForTest?: boolean
}): Promise<FetchedResearchDocument> {
  const timeoutMs = Math.max(500, Math.min(60_000, Math.floor(opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS)))
  const maxBytes = Math.max(1024, Math.min(HARD_FETCH_MAX_BYTES, Math.floor(opts.maxBytes ?? DEFAULT_FETCH_MAX_BYTES)))
  const parsed = await assertSafeResearchUrl(opts.url, {
    dnsResolver: opts.dnsResolver,
    allowLoopback: opts.allowLoopbackForTest,
    checkDns: !opts.fetchImpl && !opts.egressBroker?.fetch && !opts.egressBroker?.socketPath && !opts.egressBroker?.proxyUrl && !opts.egressBroker?.connect,
  })

  let status = 200
  let contentType = 'text/plain'
  let bodyBuf: Buffer
  if (opts.egressBroker?.socketPath || opts.egressBroker?.proxyUrl || opts.egressBroker?.connect) {
    const res = await fetchViaEgressProxy(parsed, opts.egressBroker, { timeoutMs, maxBytes })
    status = res.status; contentType = res.contentType; bodyBuf = res.body
  } else {
    const fetcher = opts.egressBroker?.fetch ?? opts.fetchImpl ?? fetch
    const resp = await fetcher(parsed.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'text/markdown, text/html, application/rss+xml, application/atom+xml, application/xml, application/pdf, text/plain;q=0.9' },
    })
    status = resp.status
    contentType = resp.headers.get('content-type') ?? 'text/plain'
    const cl = Number(resp.headers.get('content-length') ?? '0')
    if (Number.isFinite(cl) && cl > maxBytes) throw new Error(`Research response Content-Length (${cl}) exceeds maxBytes (${maxBytes})`)
    bodyBuf = await readBoundedBytes(resp.body, maxBytes)
  }

  if (status < 200 || status >= 400) throw new Error(`Research fetch failed with HTTP status ${status} for ${parsed.toString()}`)
  const lowerCt = contentType.toLowerCase()
  const isPdf = lowerCt.includes('application/pdf') || parsed.pathname.toLowerCase().endsWith('.pdf') || bodyBuf.subarray(0, 5).toString('latin1') === '%PDF-'
  if (isPdf) {
    return { title: basename(parsed.pathname) || 'PDF Document', content: extractPdfText(bodyBuf) || '[PDF document contained no extractable text streams]', contentType: 'application/pdf', url: parsed.toString(), bytes: bodyBuf.length }
  }
  const text = bodyBuf.toString('utf8')
  if (lowerCt.includes('rss+xml') || lowerCt.includes('atom+xml') || ((lowerCt.includes('xml') || text.trimStart().startsWith('<?xml')) && (/<rss\b/iu.test(text) || /<feed\b/iu.test(text)))) {
    const parsedFeed = rssToMarkdown(text)
    return { ...(parsedFeed.title ? { title: parsedFeed.title } : {}), content: parsedFeed.markdown, contentType: 'application/rss+xml', url: parsed.toString(), bytes: bodyBuf.length }
  }
  if (lowerCt.includes('text/html') || lowerCt.includes('application/xhtml+xml') || /<!doctype\s+html|<html\b/iu.test(text)) {
    const converted = htmlToMarkdown(text)
    return { ...(converted.title ? { title: converted.title } : {}), content: converted.markdown, contentType: 'text/markdown', url: parsed.toString(), bytes: bodyBuf.length }
  }
  const headingMatch = /^#\s+(.+)$/mu.exec(text)
  return { ...(headingMatch?.[1] ? { title: headingMatch[1].trim() } : {}), content: text, contentType, url: parsed.toString(), bytes: bodyBuf.length }
}
