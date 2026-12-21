// Adapted from gbrain adab2626, src/core/chunkers/{recursive,token-estimate}.ts and cjk.ts.
// Copyright (c) 2026 Garry Tan (MIT). Use non-overlapping line spans, grapheme
// boundaries and the UTF-8 byte upper bound for byte-level tokenizers.
import { fail } from './limits.ts'

export interface DocumentChunk {
  text: string
  startLine: number
  endLine: number
}

const MAX_CHARS = 1600
const MAX_TOKEN_BYTES = 2000
const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' })

export function shortTitle(title: string): string {
  if (title.length <= 200) return title
  const end = segmenter.segment(title).containing(200)?.index ?? 200
  return title.slice(0, end).trimEnd()
}

const section = /^(?:#{1,6}[ \t]|(?:export\s+)?(?:async\s+)?(?:class|function|def|fn|func|interface)\s)/u

function forcedCut(window: string): number {
  let paragraph = 0, line = 0, sentence = 0, clause = 0, space = 0
  for (let c = window.length; c > window.length / 2; c--) {
    const before = window.charAt(c - 1)
    const atSpace = /\s/u.test(window.charAt(c))
    if (before === '\n') {
      if (section.test(window.slice(c, c + 48))) return c
      if (window[c - 2] === '\n') paragraph ||= c
      line ||= c
    }
    if ('。！？'.includes(before) || (atSpace && '.!?'.includes(before))) sentence ||= c
    if ('；：，、'.includes(before) || (atSpace && ';:,'.includes(before))) clause ||= c
    if (atSpace) space ||= c
  }
  return paragraph || line || sentence || clause || space || window.length
}

function newlines(text: string): number {
  let count = 0
  for (const c of text) if (c === '\n') count++
  return count
}

export function chunkText(text: string): DocumentChunk[] {
  const chunks: DocumentChunk[] = []
  const encoder = new TextEncoder()
  const budget = new Uint8Array(MAX_TOKEN_BYTES)
  const graphemes = segmenter.segment(text)
  let line = 1
  let start = 0
  while (start < text.length) {
    const { read } = encoder.encodeInto(text.slice(start, start + MAX_CHARS), budget)
    let end = start + read
    if (end < text.length) {
      const cut = start + forcedCut(text.slice(start, end))
      end = graphemes.containing(cut)?.index ?? cut
      if (end <= start) fail('too_large')
    }
    const raw = text.slice(start, end)
    const body = raw.trimEnd()
    if (body) {
      const first = body.lastIndexOf('\n', body.search(/\S/u)) + 1
      chunks.push({
        text: body.slice(first),
        startLine: line + newlines(body.slice(0, first)),
        endLine: line + newlines(body),
      })
    }
    line += newlines(raw)
    start = end
  }
  return chunks
}
