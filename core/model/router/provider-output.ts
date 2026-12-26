import { ModelFailure } from '../structured.ts'

// A structured answer and a tool argument can contain a second JSON string.
// Check each interpretation without editing the value delivered to the decoder.
const escape = /\\(?:u[\da-f]{4}|["\\/])/giu
function unescapeText(value: string) {
  return value.replace(escape, match => match.length === 2 ? match.slice(1) : String.fromCharCode(parseInt(match.slice(2), 16)))
}

export function checkProviderOutput(secret: string, value: unknown) {
  const pending = [value]
  const seen = new Set<object>()
  while (pending.length) {
    const current = pending.pop()
    if (typeof current === 'string') {
      let text = current
      for (let depth = 0; ; depth++) {
        if (text.includes(secret)) throw new ModelFailure('invalid_output')
        if (!text.includes('\\')) break
        const next = unescapeText(text)
        if (text === next) break
        if (depth >= 8) throw new ModelFailure('invalid_output')
        text = next
      }
    } else if (ArrayBuffer.isView(current)) {
      const bytes = Buffer.from(current.buffer, current.byteOffset, current.byteLength)
      if (bytes.includes(secret)) throw new ModelFailure('invalid_output')
    } else if (current && typeof current === 'object' && !seen.has(current)) {
      seen.add(current)
      for (const [key, child] of Object.entries(current)) pending.push(key, child)
    }
  }
}
