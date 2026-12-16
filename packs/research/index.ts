import { createHash } from 'node:crypto'
import { lookup as dnsLookupCallback } from 'node:dns'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import http from 'node:http'
import net, { isIP } from 'node:net'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import tls from 'node:tls'
import { fileURLToPath } from 'node:url'
import { inflateSync } from 'node:zlib'
import { z } from 'zod'
import type { McpShapeTool } from '../../core/chief/tools.ts'
import { formatRef } from '../../core/domain.ts'
import type { DualBrainKB, WrittenPageResult } from '../../core/knowledge/dual-brain.ts'
import type { TrustTag } from '../../core/knowledge/trust.ts'
import type { WriteResult } from '../../core/ports.ts'
import type { Store } from '../../core/storage/store.ts'
import type { ChannelWriter, ScenarioPack } from '../types.ts'

const DEFAULT_FETCH_TIMEOUT_MS = 15_000
const DEFAULT_FETCH_MAX_BYTES = 2 * 1024 * 1024
const HARD_FETCH_MAX_BYTES = 5 * 1024 * 1024

export interface FetchedResearchDocument {
  title?: string
  content: string
  contentType?: string
  url?: string
  bytes?: number
}

export type ResearchDocumentFetcher = (
  sourceRef: string,
) => Promise<FetchedResearchDocument> | FetchedResearchDocument

export interface ResearchEgressProxyConfig {
  socketPath?: string
  proxyUrl?: string
  sessionToken?: string
  fetch?: typeof fetch
}

export interface WatchedResearchSource {
  id: string
  sourceRef: string
  slug: string
  title?: string
  tags: string[]
  trustTag: TrustTag
  lastContentSha256: string | null
  lastCheckedAt: number | null
  lastChangedAt: number | null
}

export interface ResearchDigestCitation {
  index: number
  brain: 'work'
  slug: string
  title: string
  sourceRef: string
  trustTag: TrustTag
  excerpt: string
  score: number
  sectionTitle?: string
  startLine?: number
  endLine?: number
  wikilinks: string[]
}

export interface ResearchDigestResult {
  topic: string
  query: string
  generatedAt: string
  citationCount: number
  citations: ResearchDigestCitation[]
  summary: string
  markdown: string
  persistedPage?: WrittenPageResult
}

export interface ResearchPackServiceOptions {
  dualBrain?: DualBrainKB
  store?: Store
  db?: DatabaseSync
  allowedRoots?: readonly string[]
  fetcher?: ResearchDocumentFetcher
  fetchImpl?: typeof fetch
  egressBroker?: ResearchEgressProxyConfig
  dnsResolver?: (hostname: string) => Promise<string[]>
  allowLoopbackForTest?: boolean
  nowMs?: () => number
}

const WATCHED_SOURCES_DDL = `
  CREATE TABLE IF NOT EXISTS watched_research_sources (
    id TEXT PRIMARY KEY,
    source_ref TEXT NOT NULL,
    slug TEXT NOT NULL,
    title TEXT,
    tags_json TEXT NOT NULL DEFAULT '[]',
    last_hash TEXT,
    last_checked_at INTEGER,
    created_at INTEGER NOT NULL
  ) STRICT;
`

function isPrivateIpAddress(rawIp: string): boolean {
  const clean = rawIp.replace(/^\[|\]$/g, '').split('%')[0]?.toLowerCase() ?? ''
  if (!clean) return true
  if (clean === '::1' || clean === '::' || clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80')) {
    return true
  }
  const mappedV4 = clean.startsWith('::ffff:') ? clean.slice(7) : clean
  const parts = mappedV4.split('.')
  if (parts.length === 4 && parts.every(p => /^\d{1,3}$/.test(p))) {
    const nums = parts.map(Number)
    const [b0, b1] = nums
    if (b0 === undefined || b1 === undefined) return true
    if (b0 === 0 || b0 === 10 || b0 === 127) return true
    if (b0 === 100 && b1 >= 64 && b1 <= 127) return true
    if (b0 === 169 && b1 === 254) return true
    if (b0 === 172 && b1 >= 16 && b1 <= 31) return true
    if (b0 === 192 && b1 === 168) return true
    if (b0 >= 224) return true
  }
  return false
}

async function defaultDnsLookup(hostname: string): Promise<string[]> {
  return new Promise((resolvePromise, reject) => {
    dnsLookupCallback(hostname, { all: true }, (err, records) => {
      if (err) return reject(err)
      resolvePromise(records.map(r => r.address))
    })
  })
}

export async function assertSafeResearchUrl(
  rawUrl: string,
  opts: {
    dnsResolver?: (hostname: string) => Promise<string[]>
    allowLoopback?: boolean
    checkDns?: boolean
  } = {},
): Promise<URL> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid research URL: '${rawUrl}'`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported research URL protocol: '${parsed.protocol}'`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('Research URL must not contain embedded credentials')
  }
  const host = parsed.hostname.toLowerCase()
  if (!host) {
    throw new Error('Research URL missing hostname')
  }
  if (!opts.allowLoopback) {
    if (
      host === 'localhost'
      || host === 'localhost.localdomain'
      || host.endsWith('.local')
      || host.endsWith('.internal')
    ) {
      throw new Error(`Blocked private/local research host: '${host}'`)
    }
    if (isIP(host) !== 0 && isPrivateIpAddress(host)) {
      throw new Error(`Blocked private IP research host: '${host}'`)
    }
    if (opts.checkDns !== false && isIP(host) === 0) {
      const resolver = opts.dnsResolver ?? defaultDnsLookup
      try {
        const ips = await resolver(host)
        if (ips.length === 0 || ips.some(ip => isPrivateIpAddress(ip))) {
          throw new Error(`DNS resolved to private IP for '${host}'`)
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('DNS resolved to private IP')) {
          throw err
        }
        throw new Error(`DNS lookup failed for research host '${host}'`)
      }
    }
  }
  return parsed
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/giu, ' ')
    .replace(/&amp;/giu, '&')
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/&#(\d+);/gu, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/giu, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
}

export function htmlToMarkdown(html: string): { title?: string; markdown: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(html)
  const title = titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim()) : undefined

  let md = html
    .replace(/<!--[\s\S]*?-->/gu, '')
    .replace(/<(script|style|noscript|svg)[^>]*>[\s\S]*?<\/\1>/giu, '')
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/giu, (_, lvl, inner) => `\n\n${'#'.repeat(Number(lvl))} ${inner.replace(/<[^>]+>/g, '').trim()}\n\n`)
    .replace(/<pre[^>]*>([\s\S]*?)<\/pre>/giu, (_, inner) => `\n\n\`\`\`\n${inner.replace(/<[^>]+>/g, '').trim()}\n\`\`\`\n\n`)
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/giu, (_, inner) => `\`${inner.replace(/<[^>]+>/g, '').trim()}\``)
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu, (_, href, label) => {
      const cleanLabel = label.replace(/<[^>]+>/g, '').trim() || href
      return `[${cleanLabel}](${href})`
    })
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/giu, (_, inner) => `\n- ${inner.replace(/<[^>]+>/g, '').trim()}`)
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/(p|div|section|article|blockquote|tr)>/giu, '\n\n')
    .replace(/<[^>]+>/gu, '')

  md = decodeHtmlEntities(md)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return { ...(title ? { title } : {}), markdown: md }
}

function stripCdataAndTags(raw: string): string {
  return decodeHtmlEntities(
    raw
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gu, '$1')
      .replace(/<[^>]+>/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )
}

function extractXmlTag(block: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'iu').exec(block)
  return m?.[1] ? stripCdataAndTags(m[1]) : undefined
}

export function rssToMarkdown(xml: string): { title?: string; markdown: string } {
  const isAtom = /<feed\b/iu.test(xml) && /<entry\b/iu.test(xml)
  const feedTitle = extractXmlTag(xml, 'title')
  const items: Array<{ title: string; link?: string; date?: string; summary?: string }> = []

  if (isAtom) {
    const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/giu
    for (const match of xml.matchAll(entryRe)) {
      const block = match[1] ?? ''
      const title = extractXmlTag(block, 'title') ?? 'Untitled Entry'
      const linkMatch = /<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/iu.exec(block)
      const date = extractXmlTag(block, 'updated') ?? extractXmlTag(block, 'published')
      const summary = extractXmlTag(block, 'summary') ?? extractXmlTag(block, 'content')
      items.push({ title, link: linkMatch?.[1], date, summary })
    }
  } else {
    const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/giu
    for (const match of xml.matchAll(itemRe)) {
      const block = match[1] ?? ''
      const title = extractXmlTag(block, 'title') ?? 'Untitled Item'
      const link = extractXmlTag(block, 'link')
      const date = extractXmlTag(block, 'pubDate')
      const summary = extractXmlTag(block, 'description') ?? extractXmlTag(block, 'content:encoded')
      items.push({ title, link, date, summary })
    }
  }

  const lines: string[] = []
  if (feedTitle) lines.push(`# ${feedTitle}`, '')
  for (const item of items) {
    const head = item.link ? `## [${item.title}](${item.link})` : `## ${item.title}`
    lines.push(head)
    if (item.date) lines.push(`_Published: ${item.date}_`)
    if (item.summary) lines.push('', item.summary)
    lines.push('')
  }
  return {
    ...(feedTitle ? { title: feedTitle } : {}),
    markdown: lines.join('\n').trim() || stripCdataAndTags(xml),
  }
}

function unescapePdfString(raw: string): string {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\')
}

function extractPdfOperatorsText(content: string): string[] {
  const chunks: string[] = []
  for (const bt of content.matchAll(/BT\b([\s\S]*?)ET\b/gu)) {
    const body = bt[1] ?? ''
    for (const m of body.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/gu)) {
      chunks.push(unescapePdfString(m[1] ?? ''))
    }
    for (const arrMatch of body.matchAll(/\[([\s\S]*?)\]\s*TJ/gu)) {
      const inner = arrMatch[1] ?? ''
      const parts: string[] = []
      for (const strMatch of inner.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/gu)) {
        parts.push(unescapePdfString(strMatch[1] ?? ''))
      }
      if (parts.length > 0) chunks.push(parts.join(''))
    }
  }
  return chunks
}

export function extractPdfText(buf: Buffer): string {
  const latin = buf.toString('latin1')
  const texts: string[] = []

  // Try direct uncompressed BT/ET operators
  texts.push(...extractPdfOperatorsText(latin))

  // Also inspect stream ... endstream blocks (decompressing FlateDecode when present)
  const streamRe = /stream\r?\n([\s\S]*?)\r?\n?endstream/gu
  for (const m of latin.matchAll(streamRe)) {
    const idx = m.index ?? 0
    const dictWindow = latin.slice(Math.max(0, idx - 300), idx)
    const rawStream = Buffer.from(m[1] ?? '', 'latin1')
    let decodedText: string | null = null
    if (/\/FlateDecode\b/u.test(dictWindow)) {
      try {
        decodedText = inflateSync(rawStream).toString('utf8')
      } catch {
        try {
          decodedText = inflateSync(rawStream).toString('latin1')
        } catch {
          decodedText = null
        }
      }
    } else {
      decodedText = rawStream.toString('utf8')
    }
    if (decodedText) {
      texts.push(...extractPdfOperatorsText(decodedText))
    }
  }

  return texts.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

async function readBoundedBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Buffer> {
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

async function fetchViaEgressProxy(
  targetUrl: URL,
  proxy: ResearchEgressProxyConfig,
  opts: { timeoutMs: number; maxBytes: number },
): Promise<{ status: number; contentType: string; body: Buffer }> {
  const proxyUrl = proxy.proxyUrl ? new URL(proxy.proxyUrl) : null
  const socketPath = proxy.socketPath
  const proxyHeaders: Record<string, string> = {}
  if (proxy.sessionToken) {
    proxyHeaders['Proxy-Authorization'] = `Bearer ${proxy.sessionToken}`
    proxyHeaders['X-SupaMec-Session-Token'] = proxy.sessionToken
  }

  if (targetUrl.protocol === 'http:') {
    return new Promise((resolvePromise, reject) => {
      const reqOpts: http.RequestOptions = {
        ...(socketPath
          ? { socketPath }
          : { host: proxyUrl!.hostname, port: Number(proxyUrl!.port || 80) }),
        method: 'GET',
        path: targetUrl.toString(),
        headers: {
          Host: targetUrl.host,
          Accept: 'text/markdown, text/html, application/rss+xml, application/atom+xml, application/xml, application/pdf, text/plain;q=0.9',
          ...proxyHeaders,
        },
        timeout: opts.timeoutMs,
      }
      const req = http.request(
        reqOpts,
        res => {
          const chunks: Buffer[] = []
          let total = 0
          res.on('data', (chunk: Buffer) => {
            total += chunk.length
            if (total > opts.maxBytes) {
              req.destroy(new Error(`Research fetch exceeded max response size (${opts.maxBytes} bytes)`))
              return
            }
            chunks.push(chunk)
          })
          res.on('end', () => {
            resolvePromise({
              status: res.statusCode ?? 200,
              contentType: String(res.headers['content-type'] ?? 'text/plain'),
              body: Buffer.concat(chunks),
            })
          })
          res.on('error', reject)
        },
      )
      req.on('timeout', () => req.destroy(new Error(`Research fetch timed out after ${opts.timeoutMs}ms`)))
      req.on('error', reject)
      req.end()
    })
  }

  // HTTPS via CONNECT tunnel through EgressBroker Unix socket or TCP loopback proxy
  const targetPort = Number(targetUrl.port || 443)
  return new Promise((resolvePromise, reject) => {
    const sock = socketPath
      ? net.connect({ path: socketPath })
      : net.connect({ host: proxyUrl!.hostname, port: Number(proxyUrl!.port || 8080) })
    const timer = setTimeout(() => {
      sock.destroy(new Error(`Research fetch timed out after ${opts.timeoutMs}ms`))
    }, opts.timeoutMs)
    timer.unref?.()

    sock.once('error', err => {
      clearTimeout(timer)
      reject(err)
    })

    sock.once('connect', () => {
      const authLines = Object.entries(proxyHeaders).map(([k, v]) => `${k}: ${v}\r\n`).join('')
      sock.write(`CONNECT ${targetUrl.hostname}:${targetPort} HTTP/1.1\r\nHost: ${targetUrl.hostname}:${targetPort}\r\n${authLines}\r\n`)

      let headerBuf = ''
      const onData = (chunk: Buffer) => {
        headerBuf += chunk.toString('latin1')
        const idx = headerBuf.indexOf('\r\n\r\n')
        if (idx === -1) return
        sock.off('data', onData)
        const statusLine = headerBuf.slice(0, headerBuf.indexOf('\r\n'))
        if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
          clearTimeout(timer)
          sock.destroy()
          reject(new Error(`EgressBroker CONNECT rejected: ${statusLine}`))
          return
        }
        const tlsSocket = tls.connect({ socket: sock, servername: targetUrl.hostname })
        const reqPath = `${targetUrl.pathname || '/'}${targetUrl.search || ''}`
        tlsSocket.once('secureConnect', () => {
          tlsSocket.write(
            `GET ${reqPath} HTTP/1.1\r\nHost: ${targetUrl.host}\r\nConnection: close\r\nAccept: text/markdown, text/html, application/rss+xml, application/pdf, text/plain\r\n\r\n`,
          )
        })
        const rawChunks: Buffer[] = []
        let total = 0
        tlsSocket.on('data', (c: Buffer) => {
          total += c.length
          if (total > opts.maxBytes + 16_384) {
            tlsSocket.destroy(new Error(`Research fetch exceeded max response size (${opts.maxBytes} bytes)`))
            return
          }
          rawChunks.push(c)
        })
        tlsSocket.on('end', () => {
          clearTimeout(timer)
          const rawAll = Buffer.concat(rawChunks)
          const splitIdx = rawAll.indexOf('\r\n\r\n')
          if (splitIdx === -1) {
            resolvePromise({ status: 200, contentType: 'text/plain', body: rawAll.subarray(0, opts.maxBytes) })
            return
          }
          const headStr = rawAll.subarray(0, splitIdx).toString('latin1')
          const bodyBuf = rawAll.subarray(splitIdx + 4)
          if (bodyBuf.length > opts.maxBytes) {
            reject(new Error(`Research fetch exceeded max response size (${opts.maxBytes} bytes)`))
            return
          }
          const statusMatch = /^HTTP\/1\.[01]\s+(\d+)/i.exec(headStr)
          const ctMatch = /^content-type:\s*(.+)$/imu.exec(headStr)
          resolvePromise({
            status: statusMatch ? Number(statusMatch[1]) : 200,
            contentType: ctMatch?.[1]?.trim() ?? 'text/plain',
            body: bodyBuf,
          })
        })
        tlsSocket.on('error', err => {
          clearTimeout(timer)
          reject(err)
        })
      }
      sock.on('data', onData)
    })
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
    checkDns: !opts.fetchImpl && !opts.egressBroker?.fetch && !opts.egressBroker?.socketPath && !opts.egressBroker?.proxyUrl,
  })

  let status = 200
  let contentType = 'text/plain'
  let bodyBuf: Buffer

  if (opts.egressBroker?.socketPath || opts.egressBroker?.proxyUrl) {
    const res = await fetchViaEgressProxy(parsed, opts.egressBroker, { timeoutMs, maxBytes })
    status = res.status
    contentType = res.contentType
    bodyBuf = res.body
  } else {
    const fetcher = opts.egressBroker?.fetch ?? opts.fetchImpl ?? fetch
    const resp = await fetcher(parsed.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Accept: 'text/markdown, text/html, application/rss+xml, application/atom+xml, application/xml, application/pdf, text/plain;q=0.9',
      },
    })
    status = resp.status
    contentType = resp.headers.get('content-type') ?? 'text/plain'
    const cl = Number(resp.headers.get('content-length') ?? '0')
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new Error(`Research response Content-Length (${cl}) exceeds maxBytes (${maxBytes})`)
    }
    bodyBuf = await readBoundedBytes(resp.body, maxBytes)
  }

  if (status < 200 || status >= 400) {
    throw new Error(`Research fetch failed with HTTP status ${status} for ${parsed.toString()}`)
  }

  const lowerCt = contentType.toLowerCase()
  const isPdf = lowerCt.includes('application/pdf')
    || parsed.pathname.toLowerCase().endsWith('.pdf')
    || bodyBuf.subarray(0, 5).toString('latin1') === '%PDF-'

  if (isPdf) {
    const extracted = extractPdfText(bodyBuf)
    return {
      title: basename(parsed.pathname) || 'PDF Document',
      content: extracted || '[PDF document contained no extractable text streams]',
      contentType: 'application/pdf',
      url: parsed.toString(),
      bytes: bodyBuf.length,
    }
  }

  const text = bodyBuf.toString('utf8')
  if (
    lowerCt.includes('rss+xml')
    || lowerCt.includes('atom+xml')
    || ((lowerCt.includes('xml') || text.trimStart().startsWith('<?xml')) && (/<rss\b/iu.test(text) || /<feed\b/iu.test(text)))
  ) {
    const parsedFeed = rssToMarkdown(text)
    return {
      ...(parsedFeed.title ? { title: parsedFeed.title } : {}),
      content: parsedFeed.markdown,
      contentType: 'application/rss+xml',
      url: parsed.toString(),
      bytes: bodyBuf.length,
    }
  }

  if (lowerCt.includes('text/html') || lowerCt.includes('application/xhtml+xml') || /<!doctype\s+html|<html\b/iu.test(text)) {
    const converted = htmlToMarkdown(text)
    return {
      ...(converted.title ? { title: converted.title } : {}),
      content: converted.markdown,
      contentType: 'text/markdown',
      url: parsed.toString(),
      bytes: bodyBuf.length,
    }
  }

  const headingMatch = /^#\s+(.+)$/mu.exec(text)
  return {
    ...(headingMatch?.[1] ? { title: headingMatch[1].trim() } : {}),
    content: text,
    contentType,
    url: parsed.toString(),
    bytes: bodyBuf.length,
  }
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, '-')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '') || 'research-note'
}

function resolveAllowedLocalFile(sourceRef: string, allowedRoots: readonly string[]): string | null {
  let targetPath = sourceRef
  if (sourceRef.startsWith('file://')) {
    try {
      targetPath = fileURLToPath(sourceRef)
    } catch {
      return null
    }
  }
  if (!targetPath || targetPath.includes('\0') || allowedRoots.length === 0) return null
  if (!isAbsolute(targetPath) && !targetPath.startsWith('./')) {
    // Try relative to first allowed root
    for (const root of allowedRoots) {
      const rootReal = realpathSync(resolve(root))
      const candidate = resolve(rootReal, targetPath)
      if (!existsSync(candidate)) continue
      const real = realpathSync(candidate)
      const rel = relative(rootReal, real)
      if (rel !== '' && !rel.startsWith('..') && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
        return real
      }
    }
    return null
  }

  if (!existsSync(targetPath)) return null
  const realTarget = realpathSync(resolve(targetPath))
  for (const root of allowedRoots) {
    const rootReal = realpathSync(resolve(root))
    const rel = relative(rootReal, realTarget)
    if (rel === '' || (!rel.startsWith('..') && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
      return realTarget
    }
  }
  return null
}

function defaultResearchFetcher(opts: {
  allowedRoots: readonly string[]
  fetchImpl?: typeof fetch
  egressBroker?: ResearchEgressProxyConfig
  dnsResolver?: (hostname: string) => Promise<string[]>
  allowLoopbackForTest?: boolean
}): ResearchDocumentFetcher {
  return async (sourceRef: string): Promise<FetchedResearchDocument> => {
    if (/^https?:\/\//iu.test(sourceRef)) {
      return fetchWebDocument({
        url: sourceRef,
        fetchImpl: opts.fetchImpl,
        egressBroker: opts.egressBroker,
        dnsResolver: opts.dnsResolver,
        allowLoopbackForTest: opts.allowLoopbackForTest,
      })
    }
    const localPath = resolveAllowedLocalFile(sourceRef, opts.allowedRoots)
    if (!localPath) {
      throw new Error(
        `Offline research fetcher cannot resolve source '${sourceRef}' (provide an injectable fetcher, HTTP(S) URL, or an allowed local path)`,
      )
    }
    const st = statSync(localPath)
    if (!st.isFile()) {
      throw new Error(`Research source is not a file: ${localPath}`)
    }
    if (localPath.toLowerCase().endsWith('.pdf')) {
      const content = extractPdfText(readFileSync(localPath))
      return {
        title: basename(localPath),
        content: content || '[PDF document contained no extractable text streams]',
        contentType: 'application/pdf',
      }
    }
    const content = readFileSync(localPath, 'utf8')
    const headingMatch = /^#\s+(.+)$/mu.exec(content)
    return {
      title: headingMatch?.[1]?.trim(),
      content,
      contentType: 'text/markdown',
    }
  }
}

export class ResearchPackService {
  private readonly dualBrain?: DualBrainKB
  private readonly db?: DatabaseSync
  private readonly fetcher: ResearchDocumentFetcher
  private readonly nowMs: () => number
  private readonly watched = new Map<string, WatchedResearchSource>()

  constructor(options: ResearchPackServiceOptions) {
    this.dualBrain = options.dualBrain
    this.db = options.db ?? options.store?.rawDb
    if (this.db) {
      this.db.exec(WATCHED_SOURCES_DDL)
    }
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.fetcher = options.fetcher ?? defaultResearchFetcher({
      allowedRoots: options.allowedRoots ?? [],
      fetchImpl: options.fetchImpl,
      egressBroker: options.egressBroker,
      dnsResolver: options.dnsResolver,
      allowLoopbackForTest: options.allowLoopbackForTest,
    })
  }

  private requireDualBrain(): DualBrainKB {
    if (!this.dualBrain) {
      throw new Error('DualBrainKB is required on context for research ingest/digest/poll')
    }
    return this.dualBrain
  }

  async ingestDocument(input: {
    slug: string
    title?: string
    sourceRef: string
    content?: string
    trustTag?: TrustTag
    tags?: readonly string[]
    wikilinks?: readonly string[]
    nowMs?: number
  }): Promise<{ page: WrittenPageResult; contentSha256: string }> {
    const dualBrain = this.requireDualBrain()
    let rawContent = input.content
    let fetchedTitle: string | undefined
    if (rawContent === undefined) {
      const fetched = await this.fetcher(input.sourceRef)
      rawContent = fetched.content
      fetchedTitle = fetched.title
    }

    const cleanSlug = normalizeSlug(input.slug.startsWith('research/') ? input.slug : `research/${input.slug}`)
    const title = (input.title ?? fetchedTitle ?? cleanSlug.split('/').at(-1) ?? cleanSlug).trim()
    const isRemote = /^https?:\/\//iu.test(input.sourceRef)
    const storedSourceRef = (input.sourceRef.startsWith('/') || input.sourceRef.startsWith('file://'))
      ? `local:${basename(input.sourceRef)}`
      : input.sourceRef
    const trustTag: TrustTag = input.trustTag ?? (isRemote ? 'third_party_untrusted' : 'repo_declared')
    const contentSha256 = sha256Hex(rawContent)

    const page = await dualBrain.writePage({
      brain: 'work',
      slug: cleanSlug,
      title,
      compiledTruth: rawContent.trim(),
      timelineEntry: `Ingested from ${storedSourceRef} (sha256:${contentSha256.slice(0, 12)})`,
      appendTimeline: true,
      wikilinks: input.wikilinks,
      trustTag,
      sensitivity: 'normal',
      sourceRef: storedSourceRef,
      caller: 'owner',
      nowMs: input.nowMs ?? this.nowMs(),
      ...(input.tags && input.tags.length > 0 ? { extraFrontmatter: { tags: input.tags.join(', ') } } : {}),
    })

    return { page, contentSha256 }
  }

  watchSource(input: {
    id?: string
    sourceRef: string
    slug: string
    title?: string
    tags?: readonly string[]
    trustTag?: TrustTag
  }): WatchedResearchSource {
    const id = input.id?.trim() || `watch_${sha256Hex(`${input.sourceRef}\0${input.slug}`).slice(0, 12)}`
    const cleanSlug = normalizeSlug(input.slug.startsWith('research/') ? input.slug : `research/${input.slug}`)
    const isRemote = /^https?:\/\//iu.test(input.sourceRef)
    const trustTag = input.trustTag ?? (isRemote ? 'third_party_untrusted' : 'repo_declared')
    const tags = [...(input.tags ?? [])]

    if (this.db) {
      const now = this.nowMs()
      this.db.prepare(`
        INSERT INTO watched_research_sources (id, source_ref, slug, title, tags_json, last_hash, last_checked_at, created_at)
        VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)
        ON CONFLICT(id) DO UPDATE SET
          source_ref = excluded.source_ref,
          slug = excluded.slug,
          title = excluded.title,
          tags_json = excluded.tags_json
      `).run(id, input.sourceRef, cleanSlug, input.title ?? null, JSON.stringify(tags), now)
    }

    const existing = this.watched.get(id)
    const entry: WatchedResearchSource = {
      id,
      sourceRef: input.sourceRef,
      slug: cleanSlug,
      ...(input.title ? { title: input.title } : {}),
      tags,
      trustTag,
      lastContentSha256: existing?.lastContentSha256 ?? null,
      lastCheckedAt: existing?.lastCheckedAt ?? null,
      lastChangedAt: existing?.lastChangedAt ?? null,
    }
    this.watched.set(id, entry)
    return { ...entry, tags: [...entry.tags] }
  }

  unwatchSource(id: string): boolean {
    let deleted = this.watched.delete(id)
    if (this.db) {
      const res = this.db.prepare('DELETE FROM watched_research_sources WHERE id = ?').run(id)
      deleted = deleted || Number(res.changes) > 0
    }
    return deleted
  }

  listWatchedSources(): WatchedResearchSource[] {
    if (this.db) {
      const rows = this.db.prepare(`
        SELECT id, source_ref, slug, title, tags_json, last_hash, last_checked_at
        FROM watched_research_sources
        ORDER BY created_at ASC, id ASC
      `).all() as Array<Record<string, unknown>>
      return rows.map(row => {
        const id = String(row.id)
        const mem = this.watched.get(id)
        const sourceRef = String(row.source_ref)
        const isRemote = /^https?:\/\//iu.test(sourceRef)
        let tags: string[] = []
        try {
          const parsed = JSON.parse(String(row.tags_json ?? '[]'))
          if (Array.isArray(parsed)) tags = parsed.filter((x): x is string => typeof x === 'string')
        } catch {
          tags = []
        }
        return {
          id,
          sourceRef,
          slug: String(row.slug),
          ...(row.title != null ? { title: String(row.title) } : {}),
          tags,
          trustTag: mem?.trustTag ?? (isRemote ? 'third_party_untrusted' : 'repo_declared'),
          lastContentSha256: row.last_hash != null ? String(row.last_hash) : (mem?.lastContentSha256 ?? null),
          lastCheckedAt: row.last_checked_at != null ? Number(row.last_checked_at) : (mem?.lastCheckedAt ?? null),
          lastChangedAt: mem?.lastChangedAt ?? null,
        }
      })
    }
    return [...this.watched.values()].map(w => ({ ...w, tags: [...w.tags] }))
  }

  async pollWatchedSources(nowMsInput?: number): Promise<{
    checked: number
    updated: Array<{ id: string; slug: string; contentSha256: string }>
    unchanged: string[]
  }> {
    const now = nowMsInput ?? this.nowMs()
    const updated: Array<{ id: string; slug: string; contentSha256: string }> = []
    const unchanged: string[] = []
    const sources = this.listWatchedSources()

    for (const source of sources) {
      const fetched = await this.fetcher(source.sourceRef)
      const sha = sha256Hex(fetched.content)
      const mem = this.watched.get(source.id) ?? { ...source }
      mem.lastCheckedAt = now
      if (source.lastContentSha256 === sha) {
        if (this.db) {
          this.db.prepare('UPDATE watched_research_sources SET last_checked_at = ? WHERE id = ?').run(now, source.id)
        }
        this.watched.set(source.id, mem)
        unchanged.push(source.id)
        continue
      }
      await this.ingestDocument({
        slug: source.slug,
        title: source.title ?? fetched.title,
        sourceRef: source.sourceRef,
        content: fetched.content,
        trustTag: source.trustTag,
        tags: source.tags,
        nowMs: now,
      })
      mem.lastContentSha256 = sha
      mem.lastChangedAt = now
      this.watched.set(source.id, mem)
      if (this.db) {
        this.db.prepare('UPDATE watched_research_sources SET last_hash = ?, last_checked_at = ? WHERE id = ?')
          .run(sha, now, source.id)
      }
      updated.push({ id: source.id, slug: source.slug, contentSha256: sha })
    }

    return {
      checked: sources.length,
      updated,
      unchanged,
    }
  }

  async generateDigest(input: {
    topic: string
    query?: string
    limit?: number
    writePage?: boolean
    slug?: string
    nowMs?: number
  }): Promise<ResearchDigestResult> {
    const dualBrain = this.requireDualBrain()
    const query = (input.query ?? input.topic).trim()
    const limit = Math.max(1, Math.min(20, Math.floor(input.limit ?? 6)))
    const now = input.nowMs ?? this.nowMs()
    const generatedAt = new Date(now).toISOString()

    // Strict Loophole 6: research digests query ONLY work-brain with maxSensitivity='normal'
    const searchRes = await dualBrain.search({
      query,
      limit,
      caller: 'external',
      maxSensitivity: 'normal',
      brains: ['work'],
      includeGraphExpansion: true,
    })

    const navHits = dualBrain.workPageIndex.navigate(query, { limit })
    const navBySlug = new Map(navHits.map(n => [n.slug, n]))

    const citations: ResearchDigestCitation[] = searchRes.hits.map((hit, idx) => {
      const nav = navBySlug.get(hit.slug)
      return {
        index: idx + 1,
        brain: 'work',
        slug: hit.slug,
        title: hit.title,
        sourceRef: hit.sourceRef,
        trustTag: hit.trustTag,
        excerpt: hit.excerpt || hit.compiledTruth.slice(0, 240),
        score: hit.score,
        ...(nav ? {
          sectionTitle: nav.sectionTitle,
          startLine: nav.startLine,
          endLine: nav.endLine,
        } : {}),
        wikilinks: hit.wikilinks,
      }
    })

    const summary = citations.length === 0
      ? `No matching work-brain research documents found for "${input.topic}".`
      : citations
          .map(c => `[${c.index}] ${c.title} (${c.slug}): ${c.excerpt.replace(/\s+/g, ' ').trim()}`)
          .join('\n')

    const citationLines = citations.map(c => {
      const loc = c.startLine !== undefined && c.endLine !== undefined
        ? ` (L${c.startLine}-L${c.endLine})`
        : ''
      return `- [${c.index}] [[${c.slug}]] — **${c.title}**${loc} | source: \`${c.sourceRef}\` | trust: \`${c.trustTag}\``
    })

    const markdown = [
      `# Research Digest: ${input.topic}`,
      '',
      `Generated at: ${generatedAt}`,
      `Query: \`${query}\``,
      '',
      '## Key Findings',
      ...(citations.length > 0
        ? citations.map(c => `- **[${c.index}] ${c.title}**: ${c.excerpt.replace(/\s+/g, ' ').trim()} [[${c.slug}]]`)
        : ['_No matching findings in work-brain._']),
      '',
      '## Citations',
      ...(citationLines.length > 0 ? citationLines : ['_None_']),
      '',
    ].join('\n')

    let persistedPage: WrittenPageResult | undefined
    if (input.writePage) {
      const digestSlug = normalizeSlug(
        input.slug
          ? (input.slug.startsWith('digests/') ? input.slug : `digests/${input.slug}`)
          : `digests/${input.topic}`,
      )
      persistedPage = await dualBrain.writePage({
        brain: 'work',
        slug: digestSlug,
        title: `Research Digest: ${input.topic}`,
        compiledTruth: markdown,
        timelineEntry: `Generated digest with ${citations.length} citation(s)`,
        appendTimeline: true,
        wikilinks: citations.map(c => c.slug),
        trustTag: 'agent_dreamed',
        sensitivity: 'normal',
        sourceRef: `research_digest:${digestSlug}`,
        caller: 'owner',
        nowMs: now,
      })
    }

    return {
      topic: input.topic,
      query,
      generatedAt,
      citationCount: citations.length,
      citations,
      summary,
      markdown,
      ...(persistedPage ? { persistedPage } : {}),
    }
  }
}

export async function runWatchDiffRoutine(
  service: ResearchPackService,
  opts: { nowMs?: number } = {},
): Promise<{
  changed: boolean
  baselineHash: string
  checked: number
  updatedCount: number
  updated: Array<{ id: string; slug: string; contentSha256: string }>
}> {
  const report = await service.pollWatchedSources(opts.nowMs)
  const sources = service.listWatchedSources()
  const baselineHash = sha256Hex(
    sources.map(s => `${s.id}:${s.lastContentSha256 ?? 'null'}`).sort().join('\n'),
  )
  return {
    changed: report.updated.length > 0,
    baselineHash,
    checked: report.checked,
    updatedCount: report.updated.length,
    updated: report.updated,
  }
}

export function createResearchDigestChannelWriter(dualBrain?: DualBrainKB): ChannelWriter {
  return {
    channelId: 'research_digest',
    displayName: 'Research Digest',
    async write(intent): Promise<WriteResult> {
      const payload = intent.payload ?? {}
      const slug = normalizeSlug(String(payload.slug ?? `digests/${intent.target}`))
      const title = String(payload.title ?? `Research Digest: ${intent.target}`)
      const content = String(payload.markdown ?? payload.text ?? '')
      if (!content.trim()) {
        return { state: 'denied' }
      }
      if (dualBrain) {
        await dualBrain.writePage({
          brain: 'work',
          slug,
          title,
          compiledTruth: content.trim(),
          timelineEntry: `Published research_digest (${intent.kind})`,
          appendTimeline: true,
          trustTag: 'agent_dreamed',
          sensitivity: 'normal',
          sourceRef: `research_digest:${slug}`,
          caller: 'owner',
        })
      }
      return {
        state: 'confirmed',
        receipt: formatRef({ platform: 'research', tenant: 'digest', kind: 'entity', nativeId: slug }),
      }
    },
    async reconcile() {
      return { state: 'unknown' }
    },
  }
}

export function createResearchTools(service?: ResearchPackService): readonly McpShapeTool[] {
  const lazyByHost = new WeakMap<object, ResearchPackService>()
  let fallbackLazy: ResearchPackService | undefined

  const getOrCreateService = (ctx: unknown): ResearchPackService => {
    if (service) return service
    const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as {
      store?: Store
      dualBrain?: DualBrainKB
      clock?: { now(): Date }
      egressBroker?: ResearchEgressProxyConfig
      fetchImpl?: typeof fetch
      allowedRoots?: readonly string[]
    }
    const keyObj = (rec.store as object | undefined) ?? (rec.dualBrain as object | undefined)
    if (keyObj) {
      const cached = lazyByHost.get(keyObj)
      if (cached) return cached
      const created = new ResearchPackService({
        dualBrain: rec.dualBrain,
        store: rec.store,
        db: rec.store?.rawDb,
        allowedRoots: rec.allowedRoots,
        egressBroker: rec.egressBroker,
        fetchImpl: rec.fetchImpl,
        nowMs: () => rec.clock?.now().getTime() ?? Date.now(),
      })
      lazyByHost.set(keyObj, created)
      return created
    }
    if (!fallbackLazy) {
      fallbackLazy = new ResearchPackService({
        nowMs: () => rec.clock?.now().getTime() ?? Date.now(),
      })
    }
    return fallbackLazy
  }

  const webFetch: McpShapeTool<{
    url: string
    timeoutMs?: number
    maxBytes?: number
    saveSlug?: string
    tags?: string[]
  }> = {
    name: 'web_fetch',
    description: 'SSRF-guarded, EgressBroker-aware web/RSS/HTML/PDF fetch with HTML->Markdown & PDF text extraction.',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      url: z.string().url().max(2048),
      timeoutMs: z.number().int().min(500).max(60_000).optional(),
      maxBytes: z.number().int().min(1024).max(HARD_FETCH_MAX_BYTES).optional(),
      saveSlug: z.string().trim().min(1).max(160).optional(),
      tags: z.array(z.string().trim().min(1)).max(20).optional(),
    }).strict(),
    async execute(input, ctx) {
      const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as {
        egressBroker?: ResearchEgressProxyConfig
        fetchImpl?: typeof fetch
        allowLoopbackForTest?: boolean
        clock?: { now(): Date }
        onCitation?: (ref: string) => void
      }
      const doc = await fetchWebDocument({
        url: input.url,
        timeoutMs: input.timeoutMs,
        maxBytes: input.maxBytes,
        egressBroker: rec.egressBroker,
        fetchImpl: rec.fetchImpl,
        allowLoopbackForTest: rec.allowLoopbackForTest,
      })
      if (input.saveSlug) {
        const active = getOrCreateService(ctx)
        const ingested = await active.ingestDocument({
          slug: input.saveSlug,
          title: doc.title,
          sourceRef: input.url,
          content: doc.content,
          tags: input.tags,
          nowMs: rec.clock?.now().getTime() ?? Date.now(),
        })
        rec.onCitation?.(`${ingested.page.brain}:${ingested.page.slug}`)
        return { ok: true, ...doc, page: ingested.page }
      }
      return { ok: true, ...doc }
    },
  }

  const researchIngest: McpShapeTool<{
    slug: string
    title?: string
    sourceRef: string
    content?: string
    tags?: string[]
    wikilinks?: string[]
  }> = {
    name: 'research_ingest',
    description: 'Ingest a local or fetched document into work-brain DualBrainKB + PageIndex (offline-safe, never writes private-brain).',
    readOnly: false,
    inputSchema: z.object({
      slug: z.string().trim().min(1).max(160),
      title: z.string().trim().min(1).max(200).optional(),
      sourceRef: z.string().trim().min(1).max(500),
      content: z.string().max(100_000).optional(),
      tags: z.array(z.string().trim().min(1)).max(20).optional(),
      wikilinks: z.array(z.string().trim().min(1)).max(24).optional(),
    }).strict(),
    async execute(input, ctx) {
      const active = getOrCreateService(ctx)
      const nowMs = ctx?.clock?.now().getTime() ?? Date.now()
      const res = await active.ingestDocument({
        ...input,
        nowMs,
      })
      ctx?.onCitation?.(`${res.page.brain}:${res.page.slug}`)
      return { ok: true, ...res }
    },
  }

  const researchWatch: McpShapeTool<{
    action: 'add' | 'list' | 'poll' | 'remove'
    id?: string
    sourceRef?: string
    slug?: string
    title?: string
    tags?: string[]
  }> = {
    name: 'research_watch',
    description: 'Track watchable research sources in SQLite watched_research_sources and poll for updates into DualBrainKB.',
    readOnly: false,
    inputSchema: z.object({
      action: z.enum(['add', 'list', 'poll', 'remove']),
      id: z.string().trim().min(1).optional(),
      sourceRef: z.string().trim().min(1).optional(),
      slug: z.string().trim().min(1).optional(),
      title: z.string().trim().min(1).optional(),
      tags: z.array(z.string().trim().min(1)).optional(),
    }).strict(),
    async execute(input, ctx) {
      const active = getOrCreateService(ctx)
      if (input.action === 'list') {
        const sources = active.listWatchedSources()
        return { ok: true, count: sources.length, sources }
      }
      if (input.action === 'remove') {
        if (!input.id) return { ok: false, error: 'id is required for remove' }
        return { ok: active.unwatchSource(input.id), id: input.id }
      }
      if (input.action === 'poll') {
        const report = await active.pollWatchedSources(ctx?.clock?.now().getTime() ?? Date.now())
        return { ok: true, ...report }
      }
      if (!input.sourceRef || !input.slug) {
        return { ok: false, error: 'sourceRef and slug are required for add' }
      }
      const source = active.watchSource({
        id: input.id,
        sourceRef: input.sourceRef,
        slug: input.slug,
        title: input.title,
        tags: input.tags,
      })
      return { ok: true, source }
    },
  }

  const researchDigest: McpShapeTool<{
    topic: string
    query?: string
    limit?: number
    writePage?: boolean
    slug?: string
  }> = {
    name: 'research_digest',
    description: 'Generate a citations-backed research digest from DualBrainKB work-brain & PageIndex.',
    readOnly: false,
    inputSchema: z.object({
      topic: z.string().trim().min(1).max(200),
      query: z.string().trim().min(1).max(300).optional(),
      limit: z.number().int().min(1).max(20).optional(),
      writePage: z.boolean().optional(),
      slug: z.string().trim().min(1).max(160).optional(),
    }).strict(),
    async execute(input, ctx) {
      const active = getOrCreateService(ctx)
      const digest = await active.generateDigest({
        ...input,
        nowMs: ctx?.clock?.now().getTime() ?? Date.now(),
      })
      for (const c of digest.citations) {
        ctx?.onCitation?.(`work:${c.slug}`)
      }
      return { ok: true, ...digest }
    },
  }

  return [
    webFetch as McpShapeTool,
    researchIngest as McpShapeTool,
    researchWatch as McpShapeTool,
    researchDigest as McpShapeTool,
  ]
}

export function createResearchPack(service?: ResearchPackService): ScenarioPack {
  return {
    id: 'research',
    displayName: 'Research & Living Wiki Pack',
    version: '4.0.0',
    description: 'EgressBroker-proxied web/RSS/PDF ingestion into work-brain DualBrainKB/PageIndex, SQLite-backed watchable source polling, and citations-backed research digests.',
    channels: [
      {
        channelId: 'research_digest',
        kind: 'digest',
        displayName: 'Research Digest',
        requiresRedlineCheck: false,
      },
    ],
    channelWriters: [createResearchDigestChannelWriter()],
    categories: [
      { id: 'research', label: 'Research & Wiki', description: 'Ingested sources, watch monitors, and citations-backed digests' },
    ],
    commands: [
      { id: 'web_fetch', description: 'Fetch URL/HTML/RSS/PDF safely through SSRF/EgressBroker guard', readOnly: true },
      { id: 'research_ingest', description: 'Ingest document into work-brain wiki', readOnly: false },
      { id: 'research_watch', description: 'Manage and poll watched research sources', readOnly: false },
      { id: 'research_digest', description: 'Generate citations-backed research digest', readOnly: false },
    ],
    recognizers: [],
    capabilities: [],
    connectors: [],
    tools: createResearchTools(service),
    agentPresets: [
      {
        specId: 'research-analyst',
        name: 'Research & Wiki Analyst',
        role: 'researcher',
        runtimeId: 'internal',
        model: '',
        sandboxTier: 'seatbelt_ro',
        maxSensitivity: 'normal',
        workspaceMode: 'inherit',
        workspacePermission: 'read_only',
        memoryScope: 'work',
        sendMode: 'strict',
        effort: 'medium',
        systemPrompt: 'Fetch and ingest third-party research sources into work-brain only with citations and third_party_untrusted tagging.',
        tools: ['web_fetch', 'research_ingest', 'research_watch', 'research_digest'],
      },
    ],
    routines: [
      {
        routineId: 'research.watch_diff',
        kind: 'watch_diff',
        title: 'Poll watched research sources for content updates',
        scheduleExpr: '*/30 * * * *',
        match: { source: 'research_watch' },
        agentSpecId: 'research-analyst',
        enabled: true,
      },
    ],
    uiPanels: [
      { id: 'research.sources', title: 'Watched Research Sources', route: '/research/sources', order: 30 },
    ],
    uiLabels: {
      'pack.research.name': 'Research & Wiki',
      'channel.research_digest': 'Research Digest',
      'category.research': '研究与知识库',
    },
  }
}

export const researchPack: ScenarioPack = createResearchPack()
