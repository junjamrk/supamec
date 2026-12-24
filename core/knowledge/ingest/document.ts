import { immutableSet } from '../../sdk/collections.ts'
import { chunkText, shortTitle, type DocumentChunk } from './chunks.ts'
import { htmlText } from './markup.ts'
import { officeText } from './office.ts'
import { extractPdfDocument, isPdfDocument } from './pdf.ts'
import { decodeText, fail, MAX_INPUT_BYTES, MAX_TEXT_CHARS, TextOutput } from './limits.ts'

export { DocumentConversionError, type DocumentConversionErrorCode } from './limits.ts'

export interface DocumentInput {
  path: string
  bytes: Uint8Array
  mediaType?: string
}

export interface ConvertedDocument {
  title: string
  text: string
  chunks: DocumentChunk[]
}

const ignored = immutableSet(['node_modules', '__pycache__', 'dist', 'target', 'coverage', 'vendor'])
const credentials = /^(?:id_(?:rsa|dsa|ecdsa|ed25519)|authorized_keys|known_hosts|netrc|kubeconfig|client[_-]?secret|api[_-]?keys?|credentials?|secrets?|passwords?|tokens?|service[-_]?account|private[-_]?key)(?:[._-]|$)/iu
const keys = /\.(?:env|key|pem|p12|pfx|ppk|kdbx?|jks|keychain|keystore|gpg|asc|crt|der)(?:\.|$)/iu
const binaryFile = /\.(?:svg|bin|exe|dylib|dll|so|class|o|wasm|pyc|jar|apk|dmg|gz|xz|bz2|zst|tgz|tar|zip|rar|7z|doc|ppt|xls|docm|pptm|xlsm|rtf|sqlite3?|db|png|jpe?g|gif|webp|avif|heic|ico|bmp|tiff?|mp[34]|mov|wav|webm|woff2?|ttf|otf)$/iu

// Keep the high-confidence signatures from memfs-guards. Entropy alone also
// matches hashes, package integrity fields and public repository fixtures.
const signatures = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u,
  /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{24,}|github_pat_\w{24,}|glpat-[\w-]{20,}|xox[baprs]-[\w-]{16,}|AIza[\w-]{35}|(?:AKIA|ASIA)[0-9A-Z]{16})/u,
  /\b(?:Bearer\s+(?!(?:(?:\.{2,}|\*{3,}|x{4,}|<[A-Za-z0-9_.:/\s-]+>|\{\{[A-Za-z0-9_.:/\s-]+\}\}|\$\{[A-Za-z0-9_.:-]+\}|\$[A-Z][A-Z0-9_]{2,}|(?:your|example|sample|dummy|placeholder|redacted|token)(?:[_-](?:api[_-]?key|token|secret|key|value|here))?)(?:["'\s,;)\]]|$)))[\w.+/=-]{20,}|eyJ[\w-]{12,256}\.[\w-]{8,4096}\.[\w-]{8,})/iu,
  /:\/\/[^\s/:@]+:(?!(?:password|passwd|secret|token|<[^>]+>|\$\{[^}]+\}|\.+|\*+)@)[^\s/@]{4,}@/iu,
]

const assignments = /\b(?:[\w-]{1,40}[_-])?(?:password|passwd|secret|secret[_-]?(?:access[_-]?)?key|api[_-]?(?:key|secret)|private[_-]?key|(?:access|auth|private|refresh|core)[_-]?token|token)["']?[ \t]*([:=])[ \t]*(?:"([^"\n]{6,})"|'([^'\n]{6,})'|([^\s"'(),;}\[\]]{6,}))/giu
const typeName = /^(?:string|number|boolean|unknown|undefined|null|Promise<\w+>)$/u
const envReference = /^(?:(?:process|import\.meta)\.env\.[A-Za-z_]\w*|os\.environ(?:\.get\([^)]*\)|\[[^\]]+\])|\$\{[A-Za-z_][\w.:-]*\}|\$[A-Z][A-Z0-9_]{2,}|(?:os\.)?getenv\([^)]*\)|env\([^)]*\))$/u
const docPlaceholderValue = /^(?:\.{2,}|\*{3,}|x{4,}|<[A-Za-z0-9_.:/\s-]+>|\{\{[A-Za-z0-9_.:/\s-]+\}\}|\[(?:REDACTED|EXAMPLE|PLACEHOLDER|YOUR_[A-Z0-9_]+)\]|(?:your|example|sample|dummy|placeholder|redacted|changeme|replace[_-]?me|insert[_-]?here|todo)(?:[_-](?:api[_-]?key|token|secret|password|key|value|here))?|none|null|undefined|empty|default|bearer|header|secret[_-]?here|token[_-]?here|api[_-]?key[_-]?here)$/iu

function isLikelyDocumentationPlaceholder(_keyMatch: string, value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return true
  if (docPlaceholderValue.test(trimmed)) return true
  if (/^(?:0+|1+|123456(?:789)?|abcdef)$/iu.test(trimmed)) return true
  if (envReference.test(trimmed)) return true
  return false
}

export function containsSecret(text: string): boolean {
  if (signatures.some(pattern => pattern.test(text))) return true
  for (const match of text.matchAll(assignments)) {
    const full = match[0] ?? ''
    const separator = match[1] ?? ''
    const quotedDouble = match[2]
    const quotedSingle = match[3]
    const bare = match[4]
    if (bare && (envReference.test(bare) || (separator === ':' && typeName.test(bare)))) continue
    const val = quotedDouble ?? quotedSingle ?? bare ?? ''
    if (isLikelyDocumentationPlaceholder(full, val)) continue
    return true
  }
  return false
}

function unsafePath(path: string): boolean {
  if (typeof path !== 'string' || !path || path.length > 4096 || !path.isWellFormed()) return true
  const normalized = path.normalize('NFKC').replaceAll('\\', '/').replace(/^\.\//u, '')
  if (/[\p{Cc}\p{Bidi_Control}\u200b\ufeff:?#]|%(?:00|25|2e|2f|5c)/u.test(normalized) || containsSecret(normalized)) return true
  return normalized.toLowerCase().split('/').some(part => !part || part.startsWith('.') || part.trim() !== part ||
    part.endsWith('.') || ignored.has(part) || credentials.test(part) || keys.test(part))
}

export function skipPath(path: string): boolean {
  return unsafePath(path) || binaryFile.test(path)
}

// Adapted from gbrain adab2626, src/core/converters/csv.ts.
// Copyright (c) 2026 Garry Tan (MIT). Emit bounded tab-separated text directly
// so quoted newlines keep their physical line numbers without a synthetic header.
function delimited(text: string, delimiter: string): string {
  const output = new TextOutput()
  let quoted = false
  let start = 0
  let columns = 1
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch !== '"') continue
      output.append(text.slice(start, i))
      if (text[i + 1] === '"') {
        output.append('"')
        i++
      } else {
        quoted = false
      }
      start = i + 1
    } else if (ch === '"' && start === i) {
      quoted = true
      start++
    } else if (ch === delimiter || ch === '\n') {
      output.append(text.slice(start, i))
      output.append(ch === delimiter ? '\t' : '\n')
      columns = ch === delimiter ? columns + 1 : 1
      if (columns > 16_384) fail('too_large')
      start = i + 1
    }
  }
  if (quoted) fail('malformed')
  output.append(text.slice(start))
  return output.text
}

function decode(path: string, bytes: Uint8Array, mime: string, mediaType: string): { text: string, title?: string } {
  if (isPdfDocument(path, mime, bytes)) return extractPdfDocument(bytes)
  const office = officeText(path, mime, bytes)
  if (office !== undefined) return { text: office }
  const charset = /;\s*charset\s*=\s*["']?([\w-]+)/iu.exec(mediaType)?.[1]?.toLowerCase()
  const source = decodeText(bytes, charset)
  if (/^(?:GIF8[79]a|RIFF|PK[\x03\x05\x07]|Rar!|SQLite format 3|OggS)/u.test(source)) fail('binary')
  if (source.length > MAX_TEXT_CHARS) fail('too_large')
  if (/\.html?$/iu.test(path) || mime === 'text/html' || mime === 'application/xhtml+xml' ||
      /^\s*(?:<!doctype\s+html\b|<html\b)/iu.test(source)) return htmlText(source)
  const tsv = /\.tsv$/iu.test(path) || mime === 'text/tab-separated-values'
  if (tsv || /\.csv$/iu.test(path) || mime === 'text/csv') return { text: delimited(source, tsv ? '\t' : ',') }
  return { text: source }
}

export function convertDocument(input: DocumentInput): ConvertedDocument {
  if (!input) fail('malformed')
  const { path, bytes, mediaType = '' } = input
  if (unsafePath(path)) fail('unsafe_path')
  if (!(bytes instanceof Uint8Array) || typeof mediaType !== 'string') fail('malformed')
  if (!bytes.byteLength) fail('empty')
  if (bytes.byteLength > MAX_INPUT_BYTES || mediaType.length > 512) fail('too_large')
  const mime = mediaType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (binaryFile.test(path) || /^(?:image|audio|video|font|multipart)\/|^application\/(?:zip|gzip|msword|x-7z-compressed)$/u.test(mime)) {
    fail('unsupported')
  }
  const { text, title: metadata } = decode(path, bytes, mime, mediaType)
  if (!text.trim()) fail('empty')
  if (containsSecret(text) || (metadata && containsSecret(metadata))) fail('secret')
  const name = path.replaceAll('\\', '/').split('/').at(-1) ?? path
  const heading = /^ {0,3}#{1,6}[ \t]+([^\n]+)/mu.exec(text)?.[1]?.trim()
  const title = shortTitle(metadata || (/\.(?:pptx|xlsx)$/iu.test(name) ? name : heading) || name) || shortTitle(name)
  if (!title) fail('too_large')
  return { title, text, chunks: chunkText(text) }
}
