/**
 * Hard anchors: identifiers that name one concrete thing wherever they appear. Two pieces of evidence
 * sharing a (non-hub) anchor are about the same clue, no model needed.
 *
 *   gh:<owner>/<repo>#<n>   issue or PR (from URLs and `owner/repo#n`)
 *   sha:<7 hex>             commit (prefix so short and full SHAs meet)
 *   ticket:<KEY-123>        tracker key
 *   msgid:<id@host>         email Message-ID
 *   url:<normalized>        any other link
 *   thread:<ref>            native thread root supplied by the source
 */
import { immutableSet } from '../../sdk/collections.ts'
export type Anchor = `${'gh' | 'sha' | 'ticket' | 'msgid' | 'url' | 'thread'}:${string}`

const URL_RE = /\bhttps?:\/\/[^\s<>"'`)\]}，。、；：！？）】》]+/giu
const GH_SHORT_RE = /(?<![\w./-])([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})#(\d{1,7})\b/gu
const SHA_RE = /(?<![\w/#-])([0-9a-f]{7,40})(?![\w-])/gu
const TICKET_RE = /(?<![\w-])([A-Z][A-Z0-9]{1,9})-(\d{1,7})(?![\w-])/gu
const MSGID_RE = /<([^\s<>@]{6,200}@[A-Za-z0-9.-]{3,200})>/gu
const TRACKING_PARAMS = /^(?:utm_[a-z]+|fbclid|gclid|spm|from|share_token|ref_src|si)$/iu
/** Tracker-shaped tokens that are really standards, encodings or units. */
const NOT_TICKETS: ReadonlySet<string> = immutableSet(['UTF', 'ISO', 'RFC', 'SHA', 'MD', 'HTTP', 'TLS', 'SSL', 'CVE', 'GMT', 'UTC', 'COVID', 'ES', 'EC', 'AES', 'RSA', 'IPV', 'X'])

function hasDigitAndLetter(hex: string) {
  return /[0-9]/u.test(hex) && /[a-f]/u.test(hex)
}

/** Canonical form of a link, or a structured anchor when the link names an issue, PR or commit. */
export function normalizeUrl(raw: string): Anchor | null {
  let url: URL
  try { url = new URL(raw.replace(/[.,;:!?]+$/u, '')) } catch { return null }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  const host = url.hostname.toLowerCase().replace(/^www\./u, '')
  const parts = url.pathname.split('/').filter(Boolean)
  if (host === 'github.com' && parts.length >= 4) {
    const [owner, repo, kind, id] = parts
    if ((kind === 'pull' || kind === 'issues') && /^\d+$/u.test(id!)) return `gh:${owner!.toLowerCase()}/${repo!.toLowerCase()}#${id}`
    if (kind === 'commit' && /^[0-9a-f]{7,40}$/iu.test(id!)) return `sha:${id!.slice(0, 7).toLowerCase()}`
  }
  for (const key of [...url.searchParams.keys()]) if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key)
  url.searchParams.sort()
  const path = url.pathname.replace(/\/+$/u, '')
  return `url:${host}${path}${url.searchParams.size ? `?${url.searchParams}` : ''}`
}

export interface AnchorSpan { anchor: Anchor, index: number }

export function extractAnchorSpans(text: string): AnchorSpan[] {
  const spans: AnchorSpan[] = []
  const withoutUrls = text.replace(URL_RE, (match, index: number) => {
    const anchor = normalizeUrl(match)
    if (anchor) spans.push({ anchor, index })
    return ' '.repeat(match.length)
  })
  for (const m of withoutUrls.matchAll(GH_SHORT_RE)) spans.push({ anchor: `gh:${m[1]!.toLowerCase()}/${m[2]!.toLowerCase()}#${m[3]}`, index: m.index })
  for (const m of withoutUrls.matchAll(SHA_RE)) if (hasDigitAndLetter(m[1]!)) spans.push({ anchor: `sha:${m[1]!.slice(0, 7)}`, index: m.index })
  for (const m of withoutUrls.matchAll(TICKET_RE)) if (!NOT_TICKETS.has(m[1]!)) spans.push({ anchor: `ticket:${m[1]}-${m[2]}`, index: m.index })
  for (const m of text.matchAll(MSGID_RE)) spans.push({ anchor: `msgid:${m[1]!.toLowerCase()}`, index: m.index })
  return spans.sort((a, b) => a.index - b.index)
}

export function extractAnchors(text: string): Anchor[] {
  return [...new Set(extractAnchorSpans(text).map(s => s.anchor))]
}

/** Explicit references declared by a source (URLs, `owner/repo#n`, SHAs, refs). */
export function anchorsFromRefs(refs: readonly string[]): Anchor[] {
  const out = new Set<Anchor>()
  for (const ref of refs) {
    const value = ref.trim()
    if (!value) continue
    if (value.startsWith('ref:')) { out.add(`thread:${value}`); continue }
    if (/^[0-9a-f]{7,40}$/iu.test(value)) { out.add(`sha:${value.slice(0, 7).toLowerCase()}`); continue }
    for (const anchor of extractAnchors(value)) out.add(anchor)
  }
  return [...out]
}

/**
 * Anchors that name a place rather than a thing (an org page, a docs home, a dashboard root).
 * Data-driven hubs are detected by the index; this catches the obvious shapes up front.
 */
export function isStaticHub(anchor: Anchor): boolean {
  if (!anchor.startsWith('url:')) return false
  const [hostAndPath, query] = anchor.slice(4).split('?')
  const path = hostAndPath!.split('/').filter(Boolean).slice(1)
  if (path.length === 0) return !query
  return path.length === 1 && !query && path[0]!.length < 24 && !/\d/u.test(path[0]!)
}
