import { canonicalMecEnv } from '../../core/sdk/index.ts'
import { createHash } from 'node:crypto'
import { lookup as dnsLookupCallback } from 'node:dns'
import { existsSync } from 'node:fs'
import { isIP } from 'node:net'
import type { Duplex } from 'node:stream'
import { inflateSync } from 'node:zlib'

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
  caCertPem?: string
  caCertPath?: string
  connect?: () => Duplex
  fetch?: typeof fetch
}

export interface EgressBrokerLike {
  getProxyEnv?(opts?: { sessionToken?: string; caCertDir?: string; caCertPath?: string }): Record<string, string>
  getCaCertPem?(): string
  createInProcessSocket?(): Duplex
}

export function normalizeResearchEgressBroker(
  raw: unknown,
  sessionToken?: string,
): ResearchEgressProxyConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as ResearchEgressProxyConfig & EgressBrokerLike
  if (typeof obj.getProxyEnv === 'function') {
    const env = canonicalMecEnv(obj.getProxyEnv({ sessionToken }))
    const proxyUrl = env.MEC_EGRESS_PROXY_URL
    const socketPath = !proxyUrl && env.MEC_EGRESS_PROXY_SOCKET && existsSync(env.MEC_EGRESS_PROXY_SOCKET)
      ? env.MEC_EGRESS_PROXY_SOCKET
      : undefined
    const caCertPem = typeof obj.getCaCertPem === 'function' ? obj.getCaCertPem() : undefined
    const connect = typeof obj.createInProcessSocket === 'function' ? () => obj.createInProcessSocket!() : undefined
    return {
      ...(proxyUrl ? { proxyUrl } : {}),
      ...(socketPath ? { socketPath } : {}),
      ...(connect ? { connect } : {}),
      ...(sessionToken ? { sessionToken } : {}),
      ...(caCertPem ? { caCertPem } : {}),
      ...(env.SSL_CERT_FILE ? { caCertPath: env.SSL_CERT_FILE } : {}),
    }
  }
  if (obj.socketPath || obj.proxyUrl || obj.connect || obj.fetch) {
    return sessionToken && !obj.sessionToken ? { ...obj, sessionToken } : obj
  }
  return undefined
}

export function isPrivateIpAddress(rawIp: string): boolean {
  const clean = rawIp.replace(/^\[|\]$/g, '').split('%')[0]?.toLowerCase() ?? ''
  if (!clean) return true
  if (clean === '::1' || clean === '::' || clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80')) return true
  const mappedV4 = clean.startsWith('::ffff:') ? clean.slice(7) : clean
  const parts = mappedV4.split('.')
  if (parts.length === 4 && parts.every(p => /^\d{1,3}$/.test(p))) {
    const [b0, b1] = parts.map(Number)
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
  opts: { dnsResolver?: (hostname: string) => Promise<string[]>; allowLoopback?: boolean; checkDns?: boolean } = {},
): Promise<URL> {
  let parsed: URL
  try { parsed = new URL(rawUrl) } catch { throw new Error(`Invalid research URL: '${rawUrl}'`) }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`Unsupported research URL protocol: '${parsed.protocol}'`)
  if (parsed.username || parsed.password) throw new Error('Research URL must not contain embedded credentials')
  const host = parsed.hostname.toLowerCase()
  if (!host) throw new Error('Research URL missing hostname')
  if (!opts.allowLoopback) {
    if (host === 'localhost' || host === 'localhost.localdomain' || host.endsWith('.local') || host.endsWith('.internal')) {
      throw new Error(`Blocked private/local research host: '${host}'`)
    }
    if (isIP(host) !== 0 && isPrivateIpAddress(host)) throw new Error(`Blocked private IP research host: '${host}'`)
    if (opts.checkDns !== false && isIP(host) === 0) {
      const resolver = opts.dnsResolver ?? defaultDnsLookup
      try {
        const ips = await resolver(host)
        if (ips.length === 0 || ips.some(ip => isPrivateIpAddress(ip))) throw new Error(`DNS resolved to private IP for '${host}'`)
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('DNS resolved to private IP')) throw err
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
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu, (_, href, label) => `[${label.replace(/<[^>]+>/g, '').trim() || href}](${href})`)
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/giu, (_, inner) => `\n- ${inner.replace(/<[^>]+>/g, '').trim()}`)
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/(p|div|section|article|blockquote|tr)>/giu, '\n\n')
    .replace(/<[^>]+>/gu, '')
  md = decodeHtmlEntities(md).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  return { ...(title ? { title } : {}), markdown: md }
}

function stripCdataAndTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gu, '$1').replace(/<[^>]+>/gu, ' ').replace(/\s+/g, ' ').trim())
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
    for (const match of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/giu)) {
      const block = match[1] ?? ''
      items.push({
        title: extractXmlTag(block, 'title') ?? 'Untitled Entry',
        link: /<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/iu.exec(block)?.[1],
        date: extractXmlTag(block, 'updated') ?? extractXmlTag(block, 'published'),
        summary: extractXmlTag(block, 'summary') ?? extractXmlTag(block, 'content'),
      })
    }
  } else {
    for (const match of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/giu)) {
      const block = match[1] ?? ''
      items.push({
        title: extractXmlTag(block, 'title') ?? 'Untitled Item',
        link: extractXmlTag(block, 'link'),
        date: extractXmlTag(block, 'pubDate'),
        summary: extractXmlTag(block, 'description') ?? extractXmlTag(block, 'content:encoded'),
      })
    }
  }
  const lines: string[] = []
  if (feedTitle) lines.push(`# ${feedTitle}`, '')
  for (const item of items) {
    lines.push(item.link ? `## [${item.title}](${item.link})` : `## ${item.title}`)
    if (item.date) lines.push(`_Published: ${item.date}_`)
    if (item.summary) lines.push('', item.summary)
    lines.push('')
  }
  return { ...(feedTitle ? { title: feedTitle } : {}), markdown: lines.join('\n').trim() || stripCdataAndTags(xml) }
}

function unescapePdfString(raw: string): string {
  return raw.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\\(/g, '(').replace(/\\\)/g, ')').replace(/\\\\/g, '\\')
}

function extractPdfOperatorsText(content: string): string[] {
  const chunks: string[] = []
  for (const bt of content.matchAll(/BT\b([\s\S]*?)ET\b/gu)) {
    const body = bt[1] ?? ''
    for (const m of body.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/gu)) chunks.push(unescapePdfString(m[1] ?? ''))
    for (const arrMatch of body.matchAll(/\[([\s\S]*?)\]\s*TJ/gu)) {
      const parts: string[] = []
      for (const strMatch of (arrMatch[1] ?? '').matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/gu)) parts.push(unescapePdfString(strMatch[1] ?? ''))
      if (parts.length > 0) chunks.push(parts.join(''))
    }
  }
  return chunks
}

export function extractPdfText(buf: Buffer): string {
  const latin = buf.toString('latin1')
  const texts: string[] = [...extractPdfOperatorsText(latin)]
  for (const m of latin.matchAll(/stream\r?\n([\s\S]*?)\r?\n?endstream/gu)) {
    const idx = m.index ?? 0
    const dictWindow = latin.slice(Math.max(0, idx - 300), idx)
    const rawStream = Buffer.from(m[1] ?? '', 'latin1')
    let decodedText: string | null = null
    if (/\/FlateDecode\b/u.test(dictWindow)) {
      try { decodedText = inflateSync(rawStream).toString('utf8') } catch { try { decodedText = inflateSync(rawStream).toString('latin1') } catch {} }
    } else {
      decodedText = rawStream.toString('utf8')
    }
    if (decodedText) texts.push(...extractPdfOperatorsText(decodedText))
  }
  return texts.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

export function normalizeSlug(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9/_-]+/g, '-').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '') || 'research-note'
}
