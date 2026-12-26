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

type OutputFragment = { channel: string; text: string }

/** One physical attempt. Preserve original frame boundaries and order while a decoded
 * suffix could be a credential prefix. Independent channels cannot interrupt a match. */
export class ProviderOutput {
  readonly #secret: string
  constructor(secret: string) { this.#secret = secret }

  check(value: unknown) { checkProviderOutput(this.#secret, value) }

  private extend(tails: Map<string, string>, { channel, text }: OutputFragment) {
    const candidate = (tails.get(channel) ?? '') + text
    this.check(candidate)
    const normalized = unescapeText(candidate)
    // A JSON escape can be split across ACP updates, too.
    const incomplete = /\\(?:u[\da-f]{0,3})?$/iu.exec(normalized)?.[0] ?? ''
    const complete = normalized.slice(0, normalized.length - incomplete.length)
    let start = Math.max(0, complete.length - this.#secret.length + 1)
    while (start < complete.length && !this.#secret.startsWith(complete.slice(start))) start++
    const suffix = complete.slice(start) + incomplete
    if (suffix) tails.set(channel, suffix)
    else tails.delete(channel)
  }

  frames<T>() {
    const tails = new Map<string, string>()
    const held: T[] = []
    return {
      push: (frame: T, fragment?: OutputFragment): T[] => {
        this.check(frame)
        if (fragment) {
          this.extend(tails, fragment)
          // Some consumers flatten reasoning and text; check that ordering as well.
          this.extend(tails, { channel: 'joined', text: fragment.text })
        }
        if (tails.size) {
          if (held.length >= 8192) throw new ModelFailure('invalid_output')
          held.push(frame)
          return []
        }
        return held.length ? [...held.splice(0), frame] : [frame]
      },
      end: () => held.splice(0),
    }
  }
}
