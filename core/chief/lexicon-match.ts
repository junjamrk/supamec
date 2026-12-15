/**
 * Pure zero-regex offline lexicon helpers for Tier C cognitive modules (`core/chief/`).
 * Keeps offline/no-model unit-test fallbacks deterministic in O(n) without brittle regex proliferation.
 */

function isAsciiWordChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  )
}

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0x3400 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af)
  )
}

export function estimateSemanticQueryUnits(raw: string): number {
  let units = 0
  for (const ch of raw.trim()) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp <= 32 || cp === 0x3000) continue
    units += isCjkCodePoint(cp) ? 2.5 : 1
  }
  return units
}

export function containsAsciiWord(haystackLower: string, wordLower: string): boolean {
  if (!wordLower) return false
  let idx = haystackLower.indexOf(wordLower)
  while (idx !== -1) {
    const beforeOk = idx === 0 || !isAsciiWordChar(haystackLower.charCodeAt(idx - 1))
    const afterIdx = idx + wordLower.length
    const afterOk = afterIdx >= haystackLower.length || !isAsciiWordChar(haystackLower.charCodeAt(afterIdx))
    if (beforeOk && afterOk) return true
    idx = haystackLower.indexOf(wordLower, idx + 1)
  }
  return false
}

export function containsAnyAsciiWord(haystackLower: string, words: readonly string[]): boolean {
  for (const w of words) {
    if (containsAsciiWord(haystackLower, w)) return true
  }
  return false
}

export function containsAnyPhrase(haystackLower: string, phrases: readonly string[]): boolean {
  for (const p of phrases) {
    if (p && haystackLower.includes(p)) return true
  }
  return false
}

export function startsWithAnyPhrase(haystackLower: string, prefixes: readonly string[]): boolean {
  for (const p of prefixes) {
    if (p && haystackLower.startsWith(p)) return true
  }
  return false
}

export function findFirstMatchedPhrase(raw: string, phrases: readonly string[]): string | null {
  const lower = raw.toLowerCase()
  for (const p of phrases) {
    const needle = p.toLowerCase()
    const idx = lower.indexOf(needle)
    if (idx !== -1) {
      return raw.slice(idx, idx + p.length)
    }
  }
  return null
}
