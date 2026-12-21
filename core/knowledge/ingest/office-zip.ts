import { crc32, inflateRawSync } from 'node:zlib'
import { decodeText, fail } from './limits.ts'

const MAX_PART_BYTES = 8 * 1024 * 1024
const MAX_INFLATED_BYTES = 16 * 1024 * 1024

function directoryEnd(zip: Buffer): number {
  const first = Math.max(0, zip.length - 22 - 0xffff)
  for (let i = zip.length - 22; i >= first; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50 && i + 22 + zip.readUInt16LE(i + 20) === zip.length) return i
  }
  fail('malformed')
}

function inflate(data: Buffer, size: number): Buffer {
  try {
    // Enforce the bound inside zlib even when the archive lies about the size.
    return inflateRawSync(data, { maxOutputLength: Math.max(1, size) })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_BUFFER_TOO_LARGE') fail('too_large')
    fail('malformed')
  }
}

// Only named XML parts are read. External targets, embedded files and nested
// archives never become inputs to the decompressor.
export function officeParts(bytes: Uint8Array, wanted: RegExp): Map<string, string> {
  const zip = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const end = directoryEnd(zip)
  const count = zip.readUInt16LE(end + 10)
  const directory = zip.readUInt32LE(end + 16)
  if (count > 1024) fail('too_large')
  if (zip.readUInt32LE(end + 4) || zip.readUInt16LE(end + 8) !== count ||
      directory + zip.readUInt32LE(end + 12) !== end) fail('malformed')

  const parts = new Map<string, string>()
  const names = new Set<string>()
  let remaining = MAX_INFLATED_BYTES
  let compressed = 0
  let cursor = directory
  for (let i = 0; i < count; i++) {
    const pos = cursor
    if (pos + 46 > end || zip.readUInt32LE(pos) !== 0x02014b50) fail('malformed')
    const flags = zip.readUInt16LE(pos + 8)
    const method = zip.readUInt16LE(pos + 10)
    const checksum = zip.readUInt32LE(pos + 16)
    const packed = zip.readUInt32LE(pos + 20)
    const size = zip.readUInt32LE(pos + 24)
    const nameSize = zip.readUInt16LE(pos + 28)
    const local = zip.readUInt32LE(pos + 42)
    cursor += 46 + nameSize + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32)
    if (cursor > end || !nameSize || nameSize > 1024 || zip.readUInt16LE(pos + 34)) fail('malformed')
    if ((flags & 0x41) || (method !== 0 && method !== 8)) fail('unsupported')
    const rawName = zip.subarray(pos + 46, pos + 46 + nameSize)
    const name = rawName.toString('utf8')
    if (/^\/|[\\:\p{Cc}\ufffd]|(?:^|\/)\.{1,2}(?:\/|$)/u.test(name) || names.has(name)) fail('malformed')
    names.add(name)
    if (/\/(?:vbaProject\.bin|activeX\/)/iu.test(name)) fail('unsupported')
    if (!wanted.test(name)) continue

    remaining -= size
    compressed += packed
    if (size > MAX_PART_BYTES || remaining < 0 || compressed > directory) fail('too_large')
    if (local + 30 > directory || zip.readUInt32LE(local) !== 0x04034b50 ||
        zip.readUInt16LE(local + 6) !== flags || zip.readUInt16LE(local + 8) !== method ||
        zip.readUInt16LE(local + 26) !== nameSize ||
        !zip.subarray(local + 30, local + 30 + nameSize).equals(rawName)) fail('malformed')
    if (!(flags & 8) && (zip.readUInt32LE(local + 14) !== checksum ||
        zip.readUInt32LE(local + 18) !== packed || zip.readUInt32LE(local + 22) !== size)) fail('malformed')
    const start = local + 30 + nameSize + zip.readUInt16LE(local + 28)
    if (start + packed > directory) fail('malformed')
    const data = zip.subarray(start, start + packed)
    const xml = method === 8 ? inflate(data, size) : data
    if (xml.length !== size || crc32(xml) !== checksum) fail('malformed')
    parts.set(name, decodeText(xml))
  }
  if (cursor !== end) fail('malformed')
  return parts
}
