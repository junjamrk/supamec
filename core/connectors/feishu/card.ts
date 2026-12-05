import { formatRef } from '../../domain.ts'
import type { Block } from '../../domain.ts'

type Card = Extract<Block, { type: 'card' }>
type Span = Extract<Block, { type: 'text' }>['spans'][number]
type Context = { platform: string, tenant: string }
type Obj = Record<string, unknown>

// Both Card V2 and the protobuf projection occur in history. The latter places
// properties under "property" and exposes older clients' content in "fallback".
function object(value: unknown): Obj | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Obj
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export function safeFeishuUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  const text = value.trim()
  if (!/^(https?|lark):\/\//i.test(text) || /[\s\\\u0000-\u001f\u007f]/u.test(text)) return
  try {
    const url = new URL(text)
    if (url.hostname && !url.username && !url.password) return text
  } catch { /* A malformed destination has no active link. */ }
}

function bestUrl(value: unknown): string | undefined {
  const urls = object(value)
  if (!urls) return safeFeishuUrl(value)
  for (const field of ['pcURL', 'pc_url', 'default_url', 'url', 'href', 'web_url', 'iosURL', 'ios_url', 'androidURL', 'android_url']) {
    const valid = safeFeishuUrl(urls[field])
    if (valid) return valid
  }
}

function markdownSpans(value: string): Span[] {
  const spans: Span[] = []
  const link = /\[([^\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g
  let cursor = 0
  for (const match of value.matchAll(link)) {
    if (match.index > cursor) spans.push({ type: 'text', text: value.slice(cursor, match.index) })
    const label = match[1]!
    const url = safeFeishuUrl(match[2])
    spans.push(url ? { type: 'link', label, url } : { type: 'text', text: label })
    cursor = match.index + match[0].length
  }
  if (cursor < value.length) spans.push({ type: 'text', text: value.slice(cursor) })
  return spans
}

function visibleText(spans: Span[]): string {
  return spans.map(span => span.type === 'text' ? span.text : span.label).join('')
}

function shouldPreferFallback(node: Obj, p: Obj): boolean {
  const fb = object(node.fallback)
  if (!fb) return false
  // Old-client upgrade placeholders ("Upgrade to the latest app version...") must not hide real Card V2 content.
  if (fb.tag === 'fallback_text') {
    const hasOwn = list(p.elements).length > 0
      || list(p.columns).length > 0
      || p.text != null
      || p.content != null
      || p.multi_url != null
      || list(p.behaviors).length > 0
      || list(p.actions).length > 0
    if (hasOwn) return false
  }
  return true
}

function inline(value: unknown, context: Context, depth = 0): Span[] {
  if (depth > 64) return []
  if (typeof value === 'string') return markdownSpans(value)
  const node = object(value)
  if (!node) return []
  const p = object(node.property) ?? node
  const next = (child: unknown) => inline(child, context, depth + 1)
  if (shouldPreferFallback(node, p)) return next(node.fallback)
  if (node.tag === 'br') return [{ type: 'text', text: '\n' }]
  if (node.tag === 'a' || node.tag === 'link') {
    const label = visibleText(next(p.content ?? p.text)) || '查看链接'
    const url = bestUrl(p.url) ?? bestUrl(p.href)
    return [url ? { type: 'link', url, label } : { type: 'text', text: label }]
  }
  if (node.tag === 'at') {
    const id = p.user_id ?? p.userId ?? p.open_id ?? p.id
    const label = String(p.user_name ?? p.userName ?? p.content ?? '同事').replace(/^@?/, '@')
    if (typeof id !== 'string' || !id.trim()) return [{ type: 'text', text: label }]
    return [{ type: 'mention', ref: formatRef({ ...context, kind: 'participant', nativeId: id }), label }]
  }
  if (Array.isArray(p.elements)) return p.elements.flatMap(next)
  return next(p.content ?? p.text ?? object(p.i18n_content)?.zh_cn ?? object(p.i18n_content)?.en_us)
}

function readCard(value: unknown): Obj | undefined {
  const parse = (input: unknown) => {
    if (typeof input !== 'string') return object(input)
    try { return object(JSON.parse(input)) } catch { return undefined }
  }
  const visual = (node: Obj | undefined) =>
    node && (object(node.header) || object(node.newBody) || object(node.body) || Array.isArray(node.elements)) ? node : undefined
  const root = parse(value)
  // The SDK stores the visual card in one jsonCard envelope. Sibling action metadata is opaque.
  return visual(root) ?? visual(parse(root?.jsonCard))
}

// Recover display strings from truncated transport JSON. Skip action metadata,
// including complete subtrees, even when the text is itself malformed.
function recoverContent(input: string): string[] {
  const text: string[] = []
  const hidden: boolean[] = []
  const tokens = /"(?:\\.|[^"\\])*"|[{}\[\]:,]/g
  let key: string | undefined
  let afterColon = false
  for (const { 0: token } of input.matchAll(tokens)) {
    if (token === ':') { afterColon = true; continue }
    if (token === '{' || token === '[') {
      hidden.push(hidden.at(-1) === true || (afterColon && ['action', 'actions', 'behaviors', 'callback', 'callback_data', 'params', 'value', 'payload', 'rawJson'].includes(key ?? '')))
    } else if (token === '}' || token === ']') hidden.pop()
    else if (token !== ',') {
      let decoded: string
      try { decoded = JSON.parse(token) } catch { break }
      if (!afterColon) { key = decoded; continue }
      if (!hidden.at(-1) && key === 'content') text.push(decoded)
    }
    key = undefined
    afterColon = false
  }
  return text
}

const leadingDecoration = /^[\s\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D•●◆]+/u
function trimDecoration(text: string): string {
  return text.replace(leadingDecoration, '').trimEnd()
}

/** Normalizes a known CARD row. Classification, callbacks and raw payload storage belong to the caller. */
export function normalizeFeishuCard(
  row: { content?: string, content_data?: unknown }, context: Context,
): Card {
  const content = (row.content ?? '').trim().replace(/^\[卡片\]\s*/, '')
  const start = content.search(/\{|\[\s*(?=["{\[])/u)
  const prefix = start < 0 ? content : content.slice(0, start)
  const raw = start < 0 ? '' : content.slice(start)
  const root = readCard(row.content_data) ?? readCard(raw)
  const header = object(root?.header)
  const headerProps = object(header?.property) ?? header
  const title = trimDecoration(visibleText(inline(headerProps?.title, context))) ||
    trimDecoration(prefix) || trimDecoration(visibleText(inline(object(root?.config)?.summary, context))) || '飞书卡片'
  const card: Card = { type: 'card', title, body: [], fields: [], links: [] }
  const seen = new Set<string>()
  const linked = new Set<string>()

  function addLink(label: string, url: string) {
    const key = JSON.stringify([label, url])
    if (linked.has(key)) return
    linked.add(key)
    card.links.push({ label, url })
  }

  function addLine(spans: Span[]) {
    if (spans[0]?.type === 'text') {
      const head = spans[0].text.replace(leadingDecoration, '')
      spans[0] = { type: 'text', text: head }
    }
    const text = visibleText(spans).trim()
    if (!text || text === title) return
    // Keep rich values in the body so mention identities and inline links survive.
    const field = /^([^：:\n]{1,32})[：:]\s*(\S.*)$/u.exec(text.replace(/\*\*([^*]+)\*\*/g, '$1'))
    if (field && !/^(https?|lark)$/i.test(field[1]!.trim()) && spans.every(s => s.type === 'text')) {
      const item = { label: field[1]!.trim(), value: field[2]!.trim() }
      const key = JSON.stringify(item)
      if (!seen.has(key)) { seen.add(key); card.fields.push(item) }
      return
    }
    const key = JSON.stringify(spans)
    if (seen.has(key)) return
    seen.add(key)
    for (const span of spans) if (span.type === 'link') addLink(span.label, span.url)
    card.body.push({ type: 'text', spans: spans.filter(s => s.type !== 'text' || s.text !== '') })
  }

  function paragraph(value: unknown) {
    let line: Span[] = []
    for (const span of inline(value, context)) {
      if (span.type !== 'text') { line.push(span); continue }
      const parts = span.text.split(/\r?\n/)
      for (const [index, text] of parts.entries()) {
        if (index) { addLine(line); line = [] }
        if (text) line.push({ type: 'text', text })
      }
    }
    addLine(line)
  }

  function visit(value: unknown, depth = 0) {
    const node = object(value)
    if (!node || depth > 64) return
    const p = object(node.property) ?? node
    const descend = (child: unknown) => visit(child, depth + 1)
    if (shouldPreferFallback(node, p)) { descend(node.fallback); return }
    switch (node.tag) {
      case 'div':
        paragraph(p.text)
        for (const field of list(p.fields)) {
          const item = object(field)
          paragraph((object(item?.property) ?? item)?.text)
        }
        descend(p.extra)
        break
      case 'button': {
        if (p.actionType === 'callback' || p.action_type === 'callback') break
        const label = visibleText(inline(p.text, context)).trim() || '查看详情'
        const destinations = [p.multi_url, p.url]
        for (const item of [...list(p.actions), ...list(p.behaviors)]) {
          const action = object(item)
          if (action?.type === 'open_url') destinations.push(action.action, action.open_url, action)
        }
        for (const dest of destinations) {
          const url = bestUrl(dest)
          if (url) { addLink(label, url); break }
        }
        break
      }
      case 'action':
        for (const item of list(p.actions)) if (object(item)?.tag === 'button') descend(item)
        break
      case 'markdown': case 'markdown_v1': case 'plain_text': case 'lark_md': case 'at': case 'a': case 'link':
        paragraph(node)
        break
      case 'img': case 'image': {
        const id = p.img_key ?? p.image_key ?? p.imgKey
        if (typeof id === 'string' && /^img_[\w-]+$/.test(id)) {
          const ref = formatRef({ ...context, kind: 'entity', nativeId: id })
          if (!seen.has(ref)) {
            seen.add(ref)
            card.body.push({ type: 'image', ref, alt: visibleText(inline(p.alt, context)) || title })
          }
        }
        break
      }
      default:
        // Collect explicit open_url destinations on interactive containers / link wrappers without touching callbacks.
        if (node.tag === 'interactive_container') {
          for (const item of [...list(p.behaviors), ...list(p.actions)]) {
            const action = object(item)
            if (action?.type === 'open_url') {
              const url = bestUrl(action.action) ?? bestUrl(action.open_url) ?? bestUrl(action)
              if (url) addLink(title, url)
            }
          }
          const directUrl = bestUrl(p.multi_url) ?? bestUrl(p.url)
          if (directUrl) addLink(title, directUrl)
        }
        // Traverse visual children only. Callback parameters are opaque.
        for (const child of [...list(p.columns), ...list(p.elements)]) descend(child)
    }
  }

  paragraph(headerProps?.subtitle)
  if (root) {
    const newBodyObj = object(root.newBody)
    const newBodyElements = list(object(newBodyObj?.property)?.elements ?? newBodyObj?.elements)
    const bodyElements = list(object(root.body)?.elements ?? root.elements)
    const elements = newBodyElements.length > 0 ? newBodyElements : bodyElements
    for (const element of elements) visit(element)
  } else {
    const candidate = typeof row.content_data === 'string' ? row.content_data : ''
    const archival = candidate || raw
    try { JSON.parse(archival) } catch {
      // A well-formed but unknown shape may contain arbitrary private metadata.
      for (const line of recoverContent(archival)) paragraph(line)
    }
  }
  return card
}
