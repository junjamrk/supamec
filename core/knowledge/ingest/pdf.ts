import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateRawSync, inflateSync } from 'node:zlib'
import { fail, MAX_TEXT_CHARS } from './limits.ts'

export interface ExtractedPdfDocument {
  title?: string
  text: string
  pageCount: number
}

interface PdfRawStreamObject {
  objNum: number
  dictText: string
  rawStream: Uint8Array
  decodedStream?: Uint8Array | null
}

interface FontCMapEntry {
  cmap: Map<number, string>
  keyByteLengths: Set<number>
}

const MAX_SINGLE_STREAM_BYTES = 8 * 1024 * 1024
const MAX_CUMULATIVE_STREAM_BYTES = 24 * 1024 * 1024
const MAX_PREDICTOR_COLUMNS = 4096

function decodeLatin1(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('latin1')
}

export function resolveVerifiedPrivateHelperDir(subname: string): string | null {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  const candidates = [
    join(homedir(), '.mec', 'cache', 'helpers', subname),
    join(tmpdir(), `supamec-helper-${uid ?? process.pid}`, subname),
  ]
  for (const dir of candidates) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const st = lstatSync(dir)
      if (!st.isDirectory() || st.isSymbolicLink()) continue
      if (uid !== null && st.uid !== uid) continue
      chmodSync(dir, 0o700)
      const recheck = lstatSync(dir)
      if ((recheck.mode & 0o077) !== 0) continue
      return dir
    } catch {
      // Try next candidate
    }
  }
  return null
}

function inflateFlateStreamBounded(
  raw: Uint8Array,
  dictText: string,
  budget: { remainingBytes: number },
): Uint8Array | null {
  const maxOut = Math.min(MAX_SINGLE_STREAM_BYTES, budget.remainingBytes)
  if (maxOut <= 0) fail('too_large')
  let inflated: Buffer | null = null
  const trimmed = raw.subarray(
    raw[0] === 0x0d && raw[1] === 0x0a ? 2 : (raw[0] === 0x0a || raw[0] === 0x0d ? 1 : 0),
  )
  let hitRangeCap = false
  for (const candidate of [raw, trimmed]) {
    try {
      inflated = inflateSync(candidate, { maxOutputLength: maxOut })
      break
    } catch (err) {
      if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') {
        hitRangeCap = true
        break
      }
      try {
        inflated = inflateRawSync(candidate, { maxOutputLength: maxOut })
        break
      } catch (err2) {
        if ((err2 as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') {
          hitRangeCap = true
          break
        }
      }
    }
  }
  if (hitRangeCap) fail('too_large')
  if (!inflated) return null
  budget.remainingBytes -= inflated.length
  if (budget.remainingBytes < 0) fail('too_large')

  const predictorMatch = /\/Predictor\s+(\d+)/u.exec(dictText)
  const predictor = predictorMatch ? Number(predictorMatch[1]) : 1
  if (predictor >= 10) {
    const colsMatch = /\/Columns\s+(\d+)/u.exec(dictText)
    const rawCols = colsMatch ? Number(colsMatch[1]) : 1
    if (!Number.isFinite(rawCols) || rawCols < 1 || rawCols > MAX_PREDICTOR_COLUMNS) {
      fail('too_large')
    }
    const cols = Math.floor(rawCols)
    const rowLen = cols + 1
    if (rowLen > 1 && inflated.length >= rowLen) {
      const rows = Math.floor(inflated.length / rowLen)
      if (rows * cols > MAX_SINGLE_STREAM_BYTES) fail('too_large')
      const out = Buffer.alloc(rows * cols)
      for (let r = 0; r < rows; r += 1) {
        const filterType = inflated[r * rowLen]!
        for (let c = 0; c < cols; c += 1) {
          const cur = inflated[r * rowLen + 1 + c]!
          const left = c > 0 ? out[r * cols + c - 1]! : 0
          const up = r > 0 ? out[(r - 1) * cols + c]! : 0
          const upLeft = r > 0 && c > 0 ? out[(r - 1) * cols + c - 1]! : 0
          if (filterType === 1) out[r * cols + c] = (cur + left) & 0xff
          else if (filterType === 2) out[r * cols + c] = (cur + up) & 0xff
          else if (filterType === 3) out[r * cols + c] = (cur + ((left + up) >> 1)) & 0xff
          else if (filterType === 4) {
            const p = left + up - upLeft
            const pa = Math.abs(p - left)
            const pb = Math.abs(p - up)
            const pc = Math.abs(p - upLeft)
            const pr = pa <= pb && pa <= pc ? left : (pb <= pc ? up : upLeft)
            out[r * cols + c] = (cur + pr) & 0xff
          } else {
            out[r * cols + c] = cur
          }
        }
      }
      return out
    }
  }
  return inflated
}

function decodeReferencedStream(
  st: PdfRawStreamObject,
  budget: { remainingBytes: number },
): Uint8Array | null {
  if (st.decodedStream !== undefined) return st.decodedStream
  const { dictText, rawStream } = st
  if (/\/Encrypt\b|\/Subtype\s*\/(?:Image|XML)\b|\/Type\s*\/(?:XRef|Metadata)\b/u.test(dictText)) {
    st.decodedStream = null
    return null
  }
  if (/\/ASCIIHexDecode\b|\/AHx\b/u.test(dictText)) {
    if (rawStream.length > MAX_SINGLE_STREAM_BYTES * 2) fail('too_large')
    const hex = decodeLatin1(rawStream).replace(/[^0-9A-Fa-f>]/gu, '').split('>', 1)[0] ?? ''
    const padded = hex.length % 2 === 1 ? `${hex}0` : hex
    const decoded = Buffer.from(padded, 'hex')
    if (/\/FlateDecode\b|\/Fl\b/u.test(dictText)) {
      st.decodedStream = inflateFlateStreamBounded(decoded, dictText, budget)
      return st.decodedStream
    }
    budget.remainingBytes -= decoded.length
    if (budget.remainingBytes < 0) fail('too_large')
    st.decodedStream = decoded
    return decoded
  }
  if (/\/FlateDecode\b|\/Fl\b/u.test(dictText)) {
    st.decodedStream = inflateFlateStreamBounded(rawStream, dictText, budget)
    return st.decodedStream
  }
  if (/\/Filter\b/u.test(dictText)) {
    st.decodedStream = null
    return null
  }
  if (rawStream.length > MAX_SINGLE_STREAM_BYTES || rawStream.length > budget.remainingBytes) {
    fail('too_large')
  }
  budget.remainingBytes -= rawStream.length
  st.decodedStream = rawStream
  return rawStream
}

function hexToUnicodeString(hexRaw: string): string {
  const hex = hexRaw.replace(/\s+/gu, '')
  if (!hex) return ''
  if (hex.length <= 2) {
    return String.fromCodePoint(Number.parseInt(hex, 16) || 0x20)
  }
  const padded = hex.length % 4 === 0 ? hex : hex.padStart(Math.ceil(hex.length / 4) * 4, '0')
  const units: number[] = []
  for (let i = 0; i < padded.length; i += 4) {
    const code = Number.parseInt(padded.slice(i, i + 4), 16)
    if (Number.isFinite(code) && code > 0) units.push(code)
  }
  return String.fromCharCode(...units)
}

function parseToUnicodeCMap(cmapText: string): FontCMapEntry {
  const map = new Map<number, string>()
  const keyByteLengths = new Set<number>()
  for (const block of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/gu)) {
    for (const pair of (block[1] ?? '').matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/gu)) {
      const srcHex = pair[1]!
      const dstHex = pair[2]!
      const code = Number.parseInt(srcHex, 16)
      if (!Number.isFinite(code)) continue
      keyByteLengths.add(Math.max(1, Math.ceil(srcHex.length / 2)))
      map.set(code, hexToUnicodeString(dstHex))
    }
  }
  for (const block of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/gu)) {
    for (const line of (block[1] ?? '').trim().split(/\r?\n/u)) {
      const arrayMatch = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([^\]]+)\]/u.exec(line)
      if (arrayMatch) {
        const start = Number.parseInt(arrayMatch[1]!, 16)
        const end = Number.parseInt(arrayMatch[2]!, 16)
        keyByteLengths.add(Math.max(1, Math.ceil(arrayMatch[1]!.length / 2)))
        const targets = [...arrayMatch[3]!.matchAll(/<([0-9A-Fa-f]+)>/gu)].map(m => m[1]!)
        for (let code = start; code <= end && code - start < Math.min(targets.length, 4096); code += 1) {
          map.set(code, hexToUnicodeString(targets[code - start]!))
        }
        continue
      }
      const seqMatch = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/u.exec(line)
      if (seqMatch) {
        const start = Number.parseInt(seqMatch[1]!, 16)
        const end = Number.parseInt(seqMatch[2]!, 16)
        const dstStartHex = seqMatch[3]!
        const dstStart = Number.parseInt(dstStartHex, 16)
        keyByteLengths.add(Math.max(1, Math.ceil(seqMatch[1]!.length / 2)))
        if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(dstStart)) continue
        for (let code = start; code <= end && code - start < 4096; code += 1) {
          const targetHex = (dstStart + (code - start)).toString(16).padStart(dstStartHex.length, '0')
          map.set(code, hexToUnicodeString(targetHex))
        }
      }
    }
  }
  return { cmap: map, keyByteLengths }
}

function decodePdfBytesToken(tokenBytes: Uint8Array, fontCmap?: FontCMapEntry): string {
  if (tokenBytes.length >= 2 && tokenBytes[0] === 0xfe && tokenBytes[1] === 0xff) {
    const units: number[] = []
    for (let i = 2; i + 1 < tokenBytes.length; i += 2) {
      units.push((tokenBytes[i]! << 8) | tokenBytes[i + 1]!)
    }
    return String.fromCharCode(...units)
  }
  const cmap = fontCmap?.cmap
  const keyByteLengths = fontCmap?.keyByteLengths
  if (cmap && keyByteLengths && cmap.size > 0) {
    let out = ''
    let matchedCount = 0
    if (keyByteLengths.has(2) && tokenBytes.length % 2 === 0) {
      let allOrMostTwoByte = true
      let buf = ''
      let hits = 0
      for (let i = 0; i + 1 < tokenBytes.length; i += 2) {
        const code2 = (tokenBytes[i]! << 8) | tokenBytes[i + 1]!
        const mapped = cmap.get(code2)
        if (mapped !== undefined) {
          buf += mapped
          hits += 1
        } else if (cmap.has(tokenBytes[i]!) && cmap.has(tokenBytes[i + 1]!)) {
          allOrMostTwoByte = false
          break
        } else if (code2 >= 0x20 && code2 <= 0x7e) {
          buf += String.fromCharCode(code2)
        }
      }
      if (allOrMostTwoByte && hits > 0) return buf
    }
    for (let i = 0; i < tokenBytes.length; i += 1) {
      if (keyByteLengths.has(2) && i + 1 < tokenBytes.length) {
        const code2 = (tokenBytes[i]! << 8) | tokenBytes[i + 1]!
        const mapped2 = cmap.get(code2)
        if (mapped2 !== undefined) {
          out += mapped2
          matchedCount += 1
          i += 1
          continue
        }
      }
      const b = tokenBytes[i]!
      const mapped1 = cmap.get(b)
      if (mapped1 !== undefined) {
        out += mapped1
        matchedCount += 1
      } else if (b >= 0x20 && b <= 0x7e) {
        out += String.fromCharCode(b)
      } else if (b === 0x09 || b === 0x0a || b === 0x0d) {
        out += ' '
      }
    }
    if (matchedCount > 0 || out.trim()) return out
  }
  const utf8 = Buffer.from(tokenBytes).toString('utf8')
  if (!utf8.includes('\ufffd')) return utf8
  return Buffer.from(tokenBytes).toString('latin1')
}

function parseLiteralStringBytes(src: string, startIdx: number): { bytes: Uint8Array; nextIdx: number } {
  const out: number[] = []
  let depth = 1
  let i = startIdx + 1
  while (i < src.length && depth > 0) {
    const ch = src[i]!
    if (ch === '\\') {
      i += 1
      if (i >= src.length) break
      const esc = src[i]!
      if (esc >= '0' && esc <= '7') {
        let oct = esc
        if (i + 1 < src.length && src[i + 1]! >= '0' && src[i + 1]! <= '7') oct += src[++i]!
        if (i + 1 < src.length && src[i + 1]! >= '0' && src[i + 1]! <= '7') oct += src[++i]!
        out.push(Number.parseInt(oct, 8) & 0xff)
      } else if (esc === 'n') out.push(0x0a)
      else if (esc === 'r') out.push(0x0d)
      else if (esc === 't') out.push(0x09)
      else if (esc === 'b') out.push(0x08)
      else if (esc === 'f') out.push(0x0c)
      else if (esc === '\r') { if (src[i + 1] === '\n') i += 1 }
      else if (esc !== '\n') out.push(esc.charCodeAt(0) & 0xff)
      i += 1
      continue
    }
    if (ch === '(') { depth += 1; out.push(0x28) }
    else if (ch === ')') { depth -= 1; if (depth > 0) out.push(0x29) }
    else out.push(ch.charCodeAt(0) & 0xff)
    i += 1
  }
  return { bytes: Uint8Array.from(out), nextIdx: i }
}

function parseHexStringBytes(src: string, startIdx: number): { bytes: Uint8Array; nextIdx: number } {
  const end = src.indexOf('>', startIdx + 1)
  const raw = (end === -1 ? src.slice(startIdx + 1) : src.slice(startIdx + 1, end)).replace(/\s+/gu, '')
  const padded = raw.length % 2 === 1 ? `${raw}0` : raw
  return {
    bytes: Uint8Array.from(Buffer.from(padded, 'hex')),
    nextIdx: end === -1 ? src.length : end + 1,
  }
}

function extractTextFromContentStream(
  contentLatin1: string,
  fontCMaps: ReadonlyMap<string, FontCMapEntry>,
  defaultCmap?: FontCMapEntry,
): string {
  const lines: string[] = []
  let currentLine = ''
  const flushLine = () => {
    const cleaned = currentLine.replace(/[ \t]+/gu, ' ').trim()
    if (cleaned) lines.push(cleaned)
    currentLine = ''
  }

  const btBlocks = contentLatin1.matchAll(/\bBT\b([\s\S]*?)(?:\bET\b|$)/gu)
  let sawBt = false
  let activeCmap: FontCMapEntry | undefined = defaultCmap
  for (const match of btBlocks) {
    sawBt = true
    const block = match[1] ?? ''
    let i = 0
    let lastOperandText = ''
    let lastNameToken = ''
    while (i < block.length) {
      const startI = i
      const ch = block[i]!
      if (ch === '%') {
        const nl = block.indexOf('\n', i)
        i = nl === -1 ? block.length : nl + 1
        continue
      }
      if (ch === '/') {
        i += 1
        let name = ''
        while (i < block.length && !/[\s()<>[\]/%]/u.test(block[i]!)) name += block[i++]!
        lastNameToken = name
        continue
      }
      if (ch === '<' && block[i + 1] === '<') { i += 2; continue }
      if (ch === '>' || ch === ')' || ch === ']') { i += 1; continue }
      if (ch === '(') {
        const parsed = parseLiteralStringBytes(block, i)
        lastOperandText += decodePdfBytesToken(parsed.bytes, activeCmap)
        i = parsed.nextIdx
        continue
      }
      if (ch === '<') {
        const parsed = parseHexStringBytes(block, i)
        lastOperandText += decodePdfBytesToken(parsed.bytes, activeCmap)
        i = parsed.nextIdx
        continue
      }
      if (ch === '[') {
        let j = i + 1
        let arrText = ''
        while (j < block.length && block[j] !== ']') {
          const c = block[j]!
          if (c === '(') {
            const p = parseLiteralStringBytes(block, j)
            arrText += decodePdfBytesToken(p.bytes, activeCmap)
            j = p.nextIdx
          } else if (c === '<' && block[j + 1] !== '<') {
            const p = parseHexStringBytes(block, j)
            arrText += decodePdfBytesToken(p.bytes, activeCmap)
            j = p.nextIdx
          } else if (c === '-' || (c >= '0' && c <= '9') || c === '.') {
            let numStr = ''
            while (j < block.length && /[-0-9.]/u.test(block[j]!)) numStr += block[j++]!
            const kern = Number(numStr)
            if (Number.isFinite(kern) && kern < -180 && !arrText.endsWith(' ')) arrText += ' '
          } else {
            j += 1
          }
        }
        lastOperandText += arrText
        i = j + 1
        continue
      }
      if (/\s/u.test(ch)) { i += 1; continue }
      let tok = ''
      while (i < block.length && !/[\s()<>[\]/%]/u.test(block[i]!)) tok += block[i++]!
      if (tok === 'Tf') {
        activeCmap = lastNameToken ? (fontCMaps.get(lastNameToken) ?? defaultCmap) : defaultCmap
      } else if (tok === 'Tj' || tok === 'TJ') {
        currentLine += lastOperandText
        lastOperandText = ''
      } else if (tok === "'" || tok === '"') {
        flushLine()
        currentLine += lastOperandText
        lastOperandText = ''
      } else if (tok === 'T*' || tok === 'Td' || tok === 'TD' || tok === 'Tm') {
        if (lastOperandText) { currentLine += lastOperandText; lastOperandText = '' }
        flushLine()
      } else if (!/^[-+0-9.]+$/u.test(tok)) {
        lastOperandText = ''
      }
      if (i === startI) i += 1
    }
    if (lastOperandText) currentLine += lastOperandText
    flushLine()
  }

  if (!sawBt && contentLatin1.includes('(')) {
    let i = 0
    while (i < contentLatin1.length) {
      if (contentLatin1[i] === '(') {
        const parsed = parseLiteralStringBytes(contentLatin1, i)
        const s = decodePdfBytesToken(parsed.bytes, activeCmap).trim()
        if (s) lines.push(s)
        i = parsed.nextIdx
      } else i += 1
    }
  }
  return lines.join('\n').trim()
}

function collectPagesInTreeOrder(objects: ReadonlyMap<number, string>): number[] {
  let rootPagesNum: number | null = null
  for (const [, body] of objects) {
    if (/\/Type\s*\/Catalog\b/u.test(body)) {
      const m = /\/Pages\s+(\d+)\s+\d+\s+R\b/u.exec(body)
      if (m?.[1]) { rootPagesNum = Number(m[1]); break }
    }
  }
  if (rootPagesNum === null) {
    for (const [num, body] of objects) {
      if (/\/Type\s*\/Pages\b/u.test(body) && !/\/Parent\s+\d+\s+\d+\s+R\b/u.test(body)) {
        rootPagesNum = num
        break
      }
    }
  }
  const ordered: number[] = []
  const visited = new Set<number>()
  const walk = (nodeNum: number) => {
    if (visited.has(nodeNum)) return
    visited.add(nodeNum)
    const body = objects.get(nodeNum)
    if (!body) return
    if (/\/Type\s*\/Page\b(?!s)/u.test(body)) {
      ordered.push(nodeNum)
      return
    }
    const kidsMatch = /\/Kids\s*\[([\s\S]*?)\]/u.exec(body)
    let kidsInner = kidsMatch?.[1]
    if (kidsInner === undefined) {
      const indirectKids = /\/Kids\s+(\d+)\s+\d+\s+R\b/u.exec(body)
      if (indirectKids?.[1]) {
        const refObj = objects.get(Number(indirectKids[1]))
        const arrObj = refObj ? /\[([\s\S]*?)\]/u.exec(refObj) : null
        kidsInner = arrObj?.[1] ?? refObj
      }
    }
    if (kidsInner) {
      for (const ref of kidsInner.matchAll(/(\d+)\s+\d+\s+R\b/gu)) {
        walk(Number(ref[1]))
      }
    }
  }
  if (rootPagesNum !== null) walk(rootPagesNum)
  if (ordered.length > 0) return ordered
  return [...objects.entries()]
    .filter(([, body]) => /\/Type\s*\/Page\b(?!s)/u.test(body))
    .sort((a, b) => a[0] - b[0])
    .map(([num]) => num)
}

function resolvePageFontCMaps(
  pageBody: string,
  objects: ReadonlyMap<number, string>,
  streams: ReadonlyMap<number, PdfRawStreamObject>,
  cmapByStreamObj: Map<number, FontCMapEntry | null>,
  budget: { remainingBytes: number },
): Map<string, FontCMapEntry> {
  const out = new Map<string, FontCMapEntry>()
  let resScope = pageBody
  const indirectRes = /\/Resources\s+(\d+)\s+\d+\s+R\b/u.exec(pageBody)
  if (indirectRes?.[1]) resScope = objects.get(Number(indirectRes[1])) ?? pageBody

  let fontDict = ''
  const indirectFont = /\/Font\s+(\d+)\s+\d+\s+R\b/u.exec(resScope)
  if (indirectFont?.[1]) {
    fontDict = objects.get(Number(indirectFont[1])) ?? ''
  } else {
    const inlineFont = /\/Font\s*<<([\s\S]*?)>>/u.exec(resScope)
    fontDict = inlineFont?.[1] ?? resScope
  }

  for (const m of fontDict.matchAll(/\/([A-Za-z0-9_.-]+)\s+(\d+)\s+\d+\s+R\b/gu)) {
    const fontName = m[1]!
    const fontObjBody = objects.get(Number(m[2]))
    if (!fontObjBody) continue
    const toUni = /\/ToUnicode\s+(\d+)\s+\d+\s+R\b/u.exec(fontObjBody)
    if (!toUni?.[1]) continue
    const cmapObjNum = Number(toUni[1])
    if (!cmapByStreamObj.has(cmapObjNum)) {
      const st = streams.get(cmapObjNum)
      const decoded = st ? decodeReferencedStream(st, budget) : null
      cmapByStreamObj.set(cmapObjNum, decoded ? parseToUnicodeCMap(decodeLatin1(decoded)) : null)
    }
    const entry = cmapByStreamObj.get(cmapObjNum)
    if (entry) out.set(fontName, entry)
  }
  return out
}

function parsePdfPureJs(bytes: Uint8Array): ExtractedPdfDocument {
  const budget = { remainingBytes: MAX_CUMULATIVE_STREAM_BYTES }
  const rawLatin1 = decodeLatin1(bytes)
  const objects = new Map<number, string>()
  const streams = new Map<number, PdfRawStreamObject>()

  const objRe = /(\d+)\s+(\d+)\s+obj\b/gu
  let match: RegExpExecArray | null
  while ((match = objRe.exec(rawLatin1)) !== null) {
    const objNum = Number(match[1])
    const bodyStart = match.index + match[0].length
    const endObjIdx = rawLatin1.indexOf('endobj', bodyStart)
    if (endObjIdx === -1) continue
    const objSlice = rawLatin1.slice(bodyStart, endObjIdx)
    objects.set(objNum, objSlice)

    const streamMarker = /stream(?:\r\n|\n|\r)/u.exec(objSlice)
    if (streamMarker) {
      const dictPart = objSlice.slice(0, streamMarker.index)
      const streamByteStart = bodyStart + streamMarker.index + streamMarker[0].length
      const endStreamRel = objSlice.lastIndexOf('endstream')
      if (endStreamRel > streamMarker.index) {
        let streamByteEnd = bodyStart + endStreamRel
        if (bytes[streamByteEnd - 2] === 0x0d && bytes[streamByteEnd - 1] === 0x0a) streamByteEnd -= 2
        else if (bytes[streamByteEnd - 1] === 0x0a || bytes[streamByteEnd - 1] === 0x0d) streamByteEnd -= 1
        if (streamByteEnd >= streamByteStart) {
          streams.set(objNum, {
            objNum,
            dictText: dictPart,
            rawStream: bytes.subarray(streamByteStart, streamByteEnd),
          })
        }
      }
    }
  }

  for (const st of streams.values()) {
    if (!/\/Type\s*\/ObjStm\b/u.test(st.dictText)) continue
    const decoded = decodeReferencedStream(st, budget)
    if (!decoded) continue
    const firstMatch = /\/First\s+(\d+)/u.exec(st.dictText)
    const firstOffset = firstMatch ? Number(firstMatch[1]) : 0
    const text = decodeLatin1(decoded)
    if (firstOffset <= 0 || firstOffset >= text.length) continue
    const headerNums = text.slice(0, firstOffset).trim().split(/\s+/u).map(Number)
    const pairs: Array<{ objNum: number; offset: number }> = []
    for (let i = 0; i + 1 < headerNums.length; i += 2) {
      if (Number.isFinite(headerNums[i]) && Number.isFinite(headerNums[i + 1])) {
        pairs.push({ objNum: headerNums[i]!, offset: firstOffset + headerNums[i + 1]! })
      }
    }
    for (let i = 0; i < pairs.length; i += 1) {
      const cur = pairs[i]!
      const nextOffset = pairs[i + 1]?.offset ?? text.length
      if (!objects.has(cur.objNum) && cur.offset < nextOffset) {
        objects.set(cur.objNum, text.slice(cur.offset, nextOffset))
      }
    }
  }

  let title: string | undefined
  for (const objBody of objects.values()) {
    const litTitle = /\/Title\s*\(([^)]{1,240})\)/u.exec(objBody)
    if (litTitle) {
      const parsed = parseLiteralStringBytes(`(${litTitle[1]})`, 0)
      const t = decodePdfBytesToken(parsed.bytes).trim()
      if (t) { title = t; break }
    }
    const hexTitle = /\/Title\s*<([0-9A-Fa-f\s]{2,480})>/u.exec(objBody)
    if (hexTitle?.[1]) {
      const parsed = parseHexStringBytes(`<${hexTitle[1]}>`, 0)
      const t = decodePdfBytesToken(parsed.bytes).trim()
      if (t) { title = t; break }
    }
  }

  const orderedPageObjNums = collectPagesInTreeOrder(objects)
  const cmapByStreamObj = new Map<number, FontCMapEntry | null>()
  const pageSections: string[] = []

  for (let idx = 0; idx < orderedPageObjNums.length; idx += 1) {
    const pageBody = objects.get(orderedPageObjNums[idx]!)
    if (!pageBody) continue
    let contentRefs: number[] = []
    const arrMatch = /\/Contents\s*\[([^\]]+)\]/u.exec(pageBody)
    if (arrMatch?.[1]) {
      contentRefs = [...arrMatch[1].matchAll(/(\d+)\s+\d+\s+R\b/gu)].map(m => Number(m[1]))
    } else {
      const singleMatch = /\/Contents\s+(\d+)\s+\d+\s+R\b/u.exec(pageBody)
      if (singleMatch?.[1]) {
        const refNum = Number(singleMatch[1])
        const maybeArrObj = !streams.has(refNum) ? objects.get(refNum) : undefined
        const derefArr = maybeArrObj ? /\[([^\]]+)\]/u.exec(maybeArrObj) : null
        contentRefs = derefArr?.[1]
          ? [...derefArr[1].matchAll(/(\d+)\s+\d+\s+R\b/gu)].map(m => Number(m[1]))
          : [refNum]
      }
    }
    if (contentRefs.length === 0) continue
    const fontCMaps = resolvePageFontCMaps(pageBody, objects, streams, cmapByStreamObj, budget)
    const parts: string[] = []
    for (const refNum of contentRefs) {
      const st = streams.get(refNum)
      const decoded = st ? decodeReferencedStream(st, budget) : null
      if (!decoded) continue
      const extracted = extractTextFromContentStream(decodeLatin1(decoded), fontCMaps, undefined)
      if (extracted) parts.push(extracted)
    }
    const pageText = parts.join('\n').trim()
    if (pageText) {
      pageSections.push(orderedPageObjNums.length > 1 ? `## Page ${idx + 1}\n\n${pageText}` : pageText)
    }
  }

  return {
    ...(title ? { title } : {}),
    text: pageSections.join('\n\n').trim(),
    pageCount: Math.max(1, orderedPageObjNums.length || pageSections.length),
  }
}

const SWIFT_PDFKIT_SOURCE = `
import Foundation
import PDFKit
guard CommandLine.arguments.count > 1 else { print("{}"); exit(0) }
let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let doc = PDFDocument(url: url) else { print("{}"); exit(0) }
let title = (doc.documentAttributes?[PDFDocumentAttribute.titleAttribute] as? String) ?? ""
var pages: [String] = []
let count = doc.pageCount
for i in 0..<count {
  if let page = doc.page(at: i), let s = page.string?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty {
    pages.append(count > 1 ? "## Page \\(i + 1)\\n\\n" + s : s)
  }
}
let payload: [String: Any] = ["title": title, "pageCount": max(1, count), "text": pages.joined(separator: "\\n\\n")]
if let data = try? JSONSerialization.data(withJSONObject: payload), let out = String(data: data, encoding: .utf8) {
  print(out)
} else { print("{}") }
`

function ensureMacOsPdfKitHelperBinary(): string | null {
  if (process.platform !== 'darwin') return null
  const dir = resolveVerifiedPrivateHelperDir('pdfkit')
  if (!dir) return null
  const hash = createHash('sha256').update(SWIFT_PDFKIT_SOURCE).digest('hex').slice(0, 12)
  const binPath = join(dir, `pdfkit-extract-${hash}`)
  if (existsSync(binPath)) return binPath
  const nonce = `${process.pid}-${randomUUID().slice(0, 8)}`
  const srcPath = join(dir, `pdfkit-extract-${hash}-${nonce}.swift`)
  const tmpBin = join(dir, `pdfkit-extract-${hash}-${nonce}.tmp`)
  try {
    writeFileSync(srcPath, SWIFT_PDFKIT_SOURCE, { encoding: 'utf8', mode: 0o600 })
    execFileSync('xcrun', ['swiftc', '-O', srcPath, '-o', tmpBin], {
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 15_000,
    })
    chmodSync(tmpBin, 0o700)
    renameSync(tmpBin, binPath)
    return existsSync(binPath) ? binPath : null
  } catch {
    return existsSync(binPath) ? binPath : null
  } finally {
    rmSync(srcPath, { force: true })
    rmSync(tmpBin, { force: true })
  }
}

function tryExtractPdfWithMacOsPdfKit(bytes: Uint8Array): ExtractedPdfDocument | null {
  if (process.platform !== 'darwin') return null
  const dir = resolveVerifiedPrivateHelperDir('pdfkit')
  if (!dir) return null
  const tmpPdf = join(dir, `doc-${process.pid}-${randomUUID()}.pdf`)
  try {
    writeFileSync(tmpPdf, bytes, { mode: 0o600 })
    const binPath = ensureMacOsPdfKitHelperBinary()
    if (!binPath) return null
    const rawOut = execFileSync(binPath, [tmpPdf], {
      encoding: 'utf8',
      timeout: 8_000,
      maxBuffer: MAX_SINGLE_STREAM_BYTES,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const parsed = JSON.parse(rawOut.trim()) as { title?: unknown; text?: unknown; pageCount?: unknown }
    const text = typeof parsed.text === 'string' ? parsed.text.trim() : ''
    if (!text) return null
    return {
      ...(typeof parsed.title === 'string' && parsed.title.trim() ? { title: parsed.title.trim() } : {}),
      text,
      pageCount: typeof parsed.pageCount === 'number' && parsed.pageCount > 0 ? parsed.pageCount : 1,
    }
  } catch {
    return null
  } finally {
    rmSync(tmpPdf, { force: true })
  }
}

function looksSparseOrGarbled(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  let printable = 0
  let total = 0
  for (const ch of trimmed) {
    total += 1
    const cp = ch.codePointAt(0) ?? 0
    if ((cp >= 0x20 && cp <= 0x7e) || cp === 0x0a || cp === 0x09 || (cp >= 0x00a0 && cp <= 0xd7ff && cp !== 0xfffd) || (cp >= 0xf900 && cp <= 0xfffc)) {
      printable += 1
    }
  }
  return total === 0 || printable / total < 0.75
}

export function isPdfDocument(path: string, mime: string, bytes: Uint8Array): boolean {
  if (/\.pdf$/iu.test(path) || mime === 'application/pdf') return true
  return bytes.byteLength >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d
}

export function extractPdfDocument(bytes: Uint8Array): { text: string; title?: string } {
  if (bytes.byteLength < 8 || decodeLatin1(bytes.subarray(0, 8)).indexOf('%PDF-') !== 0) {
    fail('malformed')
  }
  const pure = parsePdfPureJs(bytes)
  let chosen = pure
  if (looksSparseOrGarbled(pure.text)) {
    const fallback = tryExtractPdfWithMacOsPdfKit(bytes)
    if (fallback && fallback.text.length >= pure.text.length) {
      chosen = {
        title: fallback.title ?? pure.title,
        text: fallback.text,
        pageCount: Math.max(pure.pageCount, fallback.pageCount),
      }
    }
  }
  if (!chosen.text.trim()) fail('empty')
  if (chosen.text.length > MAX_TEXT_CHARS) fail('too_large')
  return {
    text: chosen.text,
    ...(chosen.title ? { title: chosen.title } : {}),
  }
}
