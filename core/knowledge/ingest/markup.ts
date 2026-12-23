// HTML text and entity handling adapted from gbrain adab2626, src/core/converters/html.ts.
// Copyright (c) 2026 Garry Tan (MIT). Scan once, omit active elements and
// attributes, and accept only intrinsic character references in Office XML.
import { immutableMap, immutableSet } from '../../sdk/collections.ts'
import { fail, TextOutput } from './limits.ts'

const entities = immutableMap<string, string>([
  ['lt', '<'], ['gt', '>'], ['amp', '&'], ['quot', '"'], ['apos', "'"], ['nbsp', ' '],
  ['mdash', '—'], ['ndash', '–'], ['hellip', '…'], ['copy', '©'],
])

function decodeEntities(text: string): string {
  return text.replace(/&(#x[\da-f]{1,8}|#\d{1,8}|[a-z]{2,8});/giu, (raw, name: string) => {
    if (!name.startsWith('#')) return entities.get(name.toLowerCase()) ?? raw
    const code = Number(name.slice(1).replace(/^x/iu, '0x'))
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ||
        (code < 32 && ![9, 10, 13].includes(code)) || (code >= 127 && code <= 159)) fail('malformed')
    return code === 13 ? '\n' : String.fromCodePoint(code)
  })
}

type Token =
  | { kind: 'open', name: string, attributes: string }
  | { kind: 'close', name: string }
  | { kind: 'text', value: string }

const omitted = immutableSet(['script', 'style', 'noscript', 'iframe', 'object', 'template', 'svg', 'canvas', 'applet'])

function tagEnd(source: string, start: number): number {
  let quote = ''
  for (let i = start; i < source.length; i++) {
    if (i - start > 65_536) fail('too_large')
    const ch = source.charAt(i)
    if (quote) {
      if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '>') return i
    else if (ch === '<') fail('malformed')
  }
  fail('malformed')
}

// An XML part must have exactly one expected root. No DTD, entity expansion,
// relationship resolution or DOM construction takes place.
export function* markup(source: string, xmlRoot?: string): Generator<Token> {
  const stack: string[] = []
  const tag = /<(\/?)([A-Za-z_][\w:.-]*)/y
  let rootSeen = false
  let tags = 0
  let i = 0
  while (i < source.length) {
    if (source[i] !== '<') {
      const next = source.indexOf('<', i)
      const end = next === -1 ? source.length : next
      const value = decodeEntities(source.slice(i, end))
      if (xmlRoot && !stack.length && value.trim()) fail('malformed')
      yield { kind: 'text', value }
      i = end
      continue
    }
    if (++tags > 400_000) fail('too_large')
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4)
      if (end < 0) fail('malformed')
      i = end + 3
      continue
    }
    if (source.startsWith('<?xml ', i) || (!xmlRoot && source.startsWith('<!', i))) {
      i = tagEnd(source, i + 2) + 1
      continue
    }
    tag.lastIndex = i
    const match = tag.exec(source)
    const qualified = match?.[2]
    if (!qualified) {
      if (xmlRoot) fail('malformed')
      yield { kind: 'text', value: '<' }
      i++
      continue
    }
    const name = xmlRoot ? qualified.slice(qualified.lastIndexOf(':') + 1) : qualified.toLowerCase()
    const end = tagEnd(source, tag.lastIndex)
    const attributes = source.slice(tag.lastIndex, end)
    i = end + 1
    if (match?.[1]) {
      if (xmlRoot && (attributes.trim() || stack.pop() !== qualified)) fail('malformed')
      yield { kind: 'close', name }
      continue
    }
    if (xmlRoot) {
      if (!stack.length && (rootSeen || name !== xmlRoot)) fail('malformed')
      rootSeen = true
      if (stack.length >= 64) fail('too_large')
      if (!attributes.endsWith('/')) stack.push(qualified)
    } else if (omitted.has(name)) {
      const closing = new RegExp('</' + name + '\\s*>', 'ig')
      closing.lastIndex = i
      if (!closing.exec(source)) break
      i = closing.lastIndex
      continue
    }
    yield { kind: 'open', name, attributes }
    if (attributes.endsWith('/')) yield { kind: 'close', name }
  }
  if (xmlRoot && (!rootSeen || stack.length)) fail('malformed')
}

const blocks = immutableSet(['p', 'div', 'br', 'li', 'tr', 'section', 'article', 'blockquote', 'pre', 'hr', 'header', 'footer'])

export function htmlText(source: string): { title: string, text: string } {
  const output = new TextOutput()
  const title = new TextOutput()
  let inTitle = false
  let inHead = false
  let pre = false
  for (const token of markup(source)) {
    if (token.kind === 'text') {
      if (inTitle) title.append(token.value)
      else if (!inHead) output.append(pre ? token.value : token.value.replace(/\s+/gu, ' '))
      continue
    }
    const { name } = token
    const open = token.kind === 'open'
    if (name === 'head') inHead = open
    if (name === 'body') inHead = false
    if (name === 'title') inTitle = open
    if (inHead || inTitle) continue
    if (name === 'pre') pre = open
    if (blocks.has(name) || /^h[1-6]$/u.test(name)) output.append('\n')
    if (open && /^h[1-6]$/u.test(name)) output.append('#'.repeat(Number(name[1])) + ' ')
    if (open && name === 'li') output.append('- ')
    if (!open && (name === 'td' || name === 'th')) output.append('\t')
  }
  return {
    title: title.text.replace(/\s+/gu, ' ').trim(),
    text: output.text.replace(/\n(?:[ \t]*\n)+/gu, '\n\n').trim(),
  }
}
