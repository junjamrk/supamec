// DOCX styles and run rendering adapted from gbrain adab2626, src/core/converters/docx.ts.
// Copyright (c) 2026 Garry Tan (MIT). Stream visible runs without resolving
// links. Reuse the bounded XML reader for slides and spreadsheet cells.
import { fail, TextOutput } from './limits.ts'
import { markup } from './markup.ts'
import { officeParts } from './office-zip.ts'

const formats = [
  { kind: 'docx', mime: 'wordprocessingml.document', parts: /^word\/document\.xml$/u },
  { kind: 'pptx', mime: 'presentationml.presentation', parts: /^ppt\/slides\/slide[1-9]\d{0,5}\.xml$/u },
  { kind: 'xlsx', mime: 'spreadsheetml.sheet', parts: /^xl\/(?:sharedStrings|worksheets\/sheet[1-9]\d{0,5})\.xml$/u },
] as const

function paragraphs(xml: string, root: 'document' | 'sld'): string {
  const out = new TextOutput()
  let inText = false
  let skipped = 0
  for (const token of markup(xml, root)) {
    if (token.kind === 'text') {
      if (inText && !skipped) out.append(token.value)
      continue
    }
    const open = token.kind === 'open'
    const name = token.name
    if (['del', 'moveFrom', 'object', 'instrText', 'script', 'extLst'].includes(name)) {
      skipped += open ? 1 : -1
    }
    if (skipped) continue
    if (name === 't') inText = open
    if (open && name === 'pStyle') {
      const style = /(?:^|\s)(?:w:)?val=["']([^"']+)["']/u.exec(token.attributes)?.[1] ?? ''
      const heading = /^heading\s*([1-6])$/iu.exec(style)
      const level = /^title$/iu.test(style) ? 1 : /^subtitle$/iu.test(style) ? 2 : Number(heading?.[1])
      if (level) out.append('#'.repeat(level) + ' ')
    }
    if (open && name === 'tab') out.append('\t')
    if ((open && (name === 'br' || name === 'cr')) || (!open && name === 'p')) out.append('\n')
  }
  return out.text.trim()
}

function sharedStrings(xml: string): string[] {
  const result: string[] = []
  let item = ''
  let inText = false
  for (const token of markup(xml, 'sst')) {
    if (token.kind === 'text') {
      if (inText) item += token.value
    } else if (token.name === 't') {
      inText = token.kind === 'open'
    } else if (token.name === 'si' && token.kind === 'close') {
      result.push(item)
      item = ''
    }
  }
  return result
}

function columnNumber(attributes: string, previous: number): number {
  const letters = /(?:^|\s)r=["']([A-Z]+)\d+["']/u.exec(attributes)?.[1]
  if (!letters) return previous + 1
  if (letters.length > 3) fail('too_large')
  let index = 0
  for (const c of letters) index = index * 26 + c.charCodeAt(0) - 64
  if (index <= previous) fail('malformed')
  return index
}

function sheet(xml: string, shared: string[]): string {
  const out = new TextOutput()
  let type = ''
  let value = ''
  let reading = false
  let column = 0
  for (const token of markup(xml, 'worksheet')) {
    if (token.kind === 'text') {
      if (reading) value += token.value
      continue
    }
    const open = token.kind === 'open'
    const name = token.name
    if (name === 'v' || name === 't') reading = open
    if (name === 'c' && open) {
      const next = columnNumber(token.attributes, column)
      if (next > 16_384) fail('too_large')
      out.append('\t'.repeat(next - (column || 1)))
      column = next
      type = /(?:^|\s)t=["'](\w+)["']/u.exec(token.attributes)?.[1] ?? ''
      value = ''
    } else if (name === 'c') {
      if (type === 's' && value) {
        const entry = /^\d+$/u.test(value) ? shared[Number(value)] : undefined
        if (entry === undefined) fail('malformed')
        out.append(entry)
      } else {
        out.append(value)
      }
    } else if (name === 'row' && !open) {
      out.append('\n')
      column = 0
    }
  }
  return out.text.trimEnd()
}

export function officeText(path: string, mime: string, bytes: Uint8Array): string | undefined {
  const format = formats.find(f => path.toLowerCase().endsWith('.' + f.kind) ||
    mime === 'application/vnd.openxmlformats-officedocument.' + f.mime)
  if (!format) return undefined
  const parts = officeParts(bytes, format.parts)
  const strings = parts.get('xl/sharedStrings.xml')
  const shared = strings === undefined ? [] : sharedStrings(strings)
  parts.delete('xl/sharedStrings.xml')
  if (!parts.size) fail('malformed')
  const out = new TextOutput()
  const number = (key: string) => Number(/(\d+)\.xml$/u.exec(key)?.[1])
  for (const [key, xml] of [...parts].sort(([a], [b]) => number(a) - number(b))) {
    const text = format.kind === 'xlsx' ? sheet(xml, shared) : paragraphs(xml, format.kind === 'docx' ? 'document' : 'sld')
    if (!text) continue
    if (out.text) out.append('\n\n')
    if (format.kind === 'pptx') out.append('## Slide ' + number(key) + '\n')
    if (format.kind === 'xlsx') out.append('## Sheet ' + number(key) + '\n')
    out.append(text)
  }
  return out.text
}
