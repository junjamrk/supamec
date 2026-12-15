import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export const SCIP_ROLE_DEFINITION = 1
export const SCIP_ROLE_IMPORT = 2
export const SCIP_ROLE_WRITE_ACCESS = 4
export const SCIP_ROLE_READ_ACCESS = 8

export interface ScipRelationship {
  symbol: string
  isReference?: boolean
  isImplementation?: boolean
  isTypeDefinition?: boolean
  isDefinition?: boolean
}

export interface ScipOccurrence {
  range: number[]
  symbol: string
  symbolRoles: number
}

export interface ScipSymbolInfo {
  symbol: string
  documentation?: string[]
  displayName?: string
  enclosingSymbol?: string
  relationships?: ScipRelationship[]
}

export interface ScipDocument {
  relativePath: string
  language: string
  occurrences: ScipOccurrence[]
  symbols: ScipSymbolInfo[]
}

export interface ScipIndex {
  metadata?: {
    projectRoot?: string
    toolInfo?: { name?: string; version?: string }
  }
  documents: ScipDocument[]
  externalSymbols?: ScipSymbolInfo[]
}

class ProtoReader {
  private pos = 0
  private readonly buf: Uint8Array
  constructor(buf: Uint8Array) {
    this.buf = buf
  }
  eof(): boolean {
    return this.pos >= this.buf.length
  }
  readVarint(): number {
    let result = 0
    let shift = 0
    while (this.pos < this.buf.length) {
      const byte = this.buf[this.pos++]!
      result += (byte & 0x7f) * (2 ** shift)
      if ((byte & 0x80) === 0) return result
      shift += 7
      if (shift > 53) throw new Error('SCIP protobuf varint overflow')
    }
    throw new Error('Unexpected EOF reading SCIP varint')
  }
  readBytes(): Uint8Array {
    const len = this.readVarint()
    if (this.pos + len > this.buf.length) {
      throw new Error('Unexpected EOF reading SCIP length-delimited field')
    }
    const slice = this.buf.subarray(this.pos, this.pos + len)
    this.pos += len
    return slice
  }
  readString(): string {
    return Buffer.from(this.readBytes()).toString('utf8')
  }
  skip(wireType: number): void {
    if (wireType === 0) this.readVarint()
    else if (wireType === 1) this.pos += 8
    else if (wireType === 2) this.readBytes()
    else if (wireType === 5) this.pos += 4
    else throw new Error(`Unsupported protobuf wireType ${wireType} in SCIP index`)
  }
}

function decodePackedVarints(bytes: Uint8Array): number[] {
  const r = new ProtoReader(bytes)
  const out: number[] = []
  while (!r.eof()) out.push(r.readVarint())
  return out
}

function decodeToolInfo(bytes: Uint8Array): { name?: string; version?: string } {
  const r = new ProtoReader(bytes)
  const info: { name?: string; version?: string } = {}
  while (!r.eof()) {
    const tag = r.readVarint()
    const field = tag >>> 3
    const wire = tag & 0x7
    if (field === 1 && wire === 2) info.name = r.readString()
    else if (field === 2 && wire === 2) info.version = r.readString()
    else r.skip(wire)
  }
  return info
}

function decodeMetadata(bytes: Uint8Array): NonNullable<ScipIndex['metadata']> {
  const r = new ProtoReader(bytes)
  const meta: NonNullable<ScipIndex['metadata']> = {}
  while (!r.eof()) {
    const tag = r.readVarint()
    const field = tag >>> 3
    const wire = tag & 0x7
    if (field === 2 && wire === 2) meta.toolInfo = decodeToolInfo(r.readBytes())
    else if (field === 3 && wire === 2) meta.projectRoot = r.readString()
    else r.skip(wire)
  }
  return meta
}

function decodeRelationship(bytes: Uint8Array): ScipRelationship {
  const r = new ProtoReader(bytes)
  const rel: ScipRelationship = { symbol: '' }
  while (!r.eof()) {
    const tag = r.readVarint()
    const field = tag >>> 3
    const wire = tag & 0x7
    if (field === 1 && wire === 2) rel.symbol = r.readString()
    else if (field === 2 && wire === 0) rel.isReference = r.readVarint() !== 0
    else if (field === 3 && wire === 0) rel.isImplementation = r.readVarint() !== 0
    else if (field === 4 && wire === 0) rel.isTypeDefinition = r.readVarint() !== 0
    else if (field === 5 && wire === 0) rel.isDefinition = r.readVarint() !== 0
    else r.skip(wire)
  }
  return rel
}

function decodeSymbolInfo(bytes: Uint8Array): ScipSymbolInfo {
  const r = new ProtoReader(bytes)
  const sym: ScipSymbolInfo = { symbol: '', documentation: [], relationships: [] }
  while (!r.eof()) {
    const tag = r.readVarint()
    const field = tag >>> 3
    const wire = tag & 0x7
    if (field === 1 && wire === 2) sym.symbol = r.readString()
    else if (field === 3 && wire === 2) sym.documentation!.push(r.readString())
    else if (field === 4 && wire === 2) sym.relationships!.push(decodeRelationship(r.readBytes()))
    else if (field === 6 && wire === 2) sym.displayName = r.readString()
    else if (field === 8 && wire === 2) sym.enclosingSymbol = r.readString()
    else r.skip(wire)
  }
  return sym
}

function decodeOccurrence(bytes: Uint8Array): ScipOccurrence {
  const r = new ProtoReader(bytes)
  const occ: ScipOccurrence = { range: [], symbol: '', symbolRoles: 0 }
  while (!r.eof()) {
    const tag = r.readVarint()
    const field = tag >>> 3
    const wire = tag & 0x7
    if (field === 1 && wire === 2) occ.range.push(...decodePackedVarints(r.readBytes()))
    else if (field === 1 && wire === 0) occ.range.push(r.readVarint())
    else if (field === 2 && wire === 2) occ.symbol = r.readString()
    else if (field === 3 && wire === 0) occ.symbolRoles = r.readVarint()
    else r.skip(wire)
  }
  return occ
}

function decodeDocument(bytes: Uint8Array): ScipDocument {
  const r = new ProtoReader(bytes)
  const doc: ScipDocument = { relativePath: '', language: '', occurrences: [], symbols: [] }
  while (!r.eof()) {
    const tag = r.readVarint()
    const field = tag >>> 3
    const wire = tag & 0x7
    if (field === 1 && wire === 2) doc.relativePath = r.readString()
    else if (field === 2 && wire === 2) doc.occurrences.push(decodeOccurrence(r.readBytes()))
    else if (field === 3 && wire === 2) doc.symbols.push(decodeSymbolInfo(r.readBytes()))
    else if (field === 4 && wire === 2) doc.language = r.readString()
    else r.skip(wire)
  }
  return doc
}

export function decodeScipProtobuf(bytes: Uint8Array): ScipIndex {
  const r = new ProtoReader(bytes)
  const idx: ScipIndex = { documents: [], externalSymbols: [] }
  while (!r.eof()) {
    const tag = r.readVarint()
    const field = tag >>> 3
    const wire = tag & 0x7
    if (field === 1 && wire === 2) idx.metadata = decodeMetadata(r.readBytes())
    else if (field === 2 && wire === 2) idx.documents.push(decodeDocument(r.readBytes()))
    else if (field === 3 && wire === 2) idx.externalSymbols!.push(decodeSymbolInfo(r.readBytes()))
    else r.skip(wire)
  }
  return idx
}

function writeVarint(out: number[], value: number): void {
  let v = value >>> 0
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v)
}

function writeLenField(out: number[], fieldNum: number, payload: Uint8Array): void {
  writeVarint(out, (fieldNum << 3) | 2)
  writeVarint(out, payload.length)
  for (const b of payload) out.push(b)
}

function writeStringField(out: number[], fieldNum: number, str: string): void {
  writeLenField(out, fieldNum, Buffer.from(str, 'utf8'))
}

/** Encodes a `ScipIndex` into valid binary SCIP protobuf bytes (useful for offline `.scip` fixtures). */
export function encodeScipProtobuf(index: ScipIndex): Buffer {
  const root: number[] = []
  if (index.metadata) {
    const metaBytes: number[] = []
    if (index.metadata.toolInfo) {
      const ti: number[] = []
      if (index.metadata.toolInfo.name) writeStringField(ti, 1, index.metadata.toolInfo.name)
      if (index.metadata.toolInfo.version) writeStringField(ti, 2, index.metadata.toolInfo.version)
      writeLenField(metaBytes, 2, Uint8Array.from(ti))
    }
    if (index.metadata.projectRoot) writeStringField(metaBytes, 3, index.metadata.projectRoot)
    writeLenField(root, 1, Uint8Array.from(metaBytes))
  }
  for (const doc of index.documents) {
    const docBytes: number[] = []
    writeStringField(docBytes, 1, doc.relativePath)
    for (const occ of doc.occurrences) {
      const occBytes: number[] = []
      const packedRange: number[] = []
      for (const n of occ.range) writeVarint(packedRange, n)
      writeLenField(occBytes, 1, Uint8Array.from(packedRange))
      writeStringField(occBytes, 2, occ.symbol)
      if (occ.symbolRoles) {
        writeVarint(occBytes, (3 << 3) | 0)
        writeVarint(occBytes, occ.symbolRoles)
      }
      writeLenField(docBytes, 2, Uint8Array.from(occBytes))
    }
    for (const sym of doc.symbols) {
      const symBytes: number[] = []
      writeStringField(symBytes, 1, sym.symbol)
      for (const d of sym.documentation ?? []) writeStringField(symBytes, 3, d)
      for (const rel of sym.relationships ?? []) {
        const relBytes: number[] = []
        writeStringField(relBytes, 1, rel.symbol)
        if (rel.isReference) { writeVarint(relBytes, (2 << 3) | 0); writeVarint(relBytes, 1) }
        if (rel.isImplementation) { writeVarint(relBytes, (3 << 3) | 0); writeVarint(relBytes, 1) }
        if (rel.isTypeDefinition) { writeVarint(relBytes, (4 << 3) | 0); writeVarint(relBytes, 1) }
        if (rel.isDefinition) { writeVarint(relBytes, (5 << 3) | 0); writeVarint(relBytes, 1) }
        writeLenField(symBytes, 4, Uint8Array.from(relBytes))
      }
      if (sym.displayName) writeStringField(symBytes, 6, sym.displayName)
      if (sym.enclosingSymbol) writeStringField(symBytes, 8, sym.enclosingSymbol)
      writeLenField(docBytes, 3, Uint8Array.from(symBytes))
    }
    if (doc.language) writeStringField(docBytes, 4, doc.language)
    writeLenField(root, 2, Uint8Array.from(docBytes))
  }
  return Buffer.from(root)
}

function normalizeScipJson(raw: unknown): ScipIndex {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const metaRaw = (obj.metadata && typeof obj.metadata === 'object' ? obj.metadata : undefined) as Record<string, unknown> | undefined
  const docsRaw = Array.isArray(obj.documents) ? obj.documents : []
  const documents: ScipDocument[] = docsRaw.map((d) => {
    const rec = (d && typeof d === 'object' ? d : {}) as Record<string, unknown>
    const occsRaw = Array.isArray(rec.occurrences) ? rec.occurrences : []
    const symsRaw = Array.isArray(rec.symbols) ? rec.symbols : []
    return {
      relativePath: String(rec.relativePath ?? rec.relative_path ?? ''),
      language: String(rec.language ?? ''),
      occurrences: occsRaw.map((o) => {
        const or = (o && typeof o === 'object' ? o : {}) as Record<string, unknown>
        return {
          range: Array.isArray(or.range) ? or.range.map(Number) : [],
          symbol: String(or.symbol ?? ''),
          symbolRoles: Number(or.symbolRoles ?? or.symbol_roles ?? 0),
        }
      }),
      symbols: symsRaw.map((s) => {
        const sr = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>
        const relsRaw = Array.isArray(sr.relationships) ? sr.relationships : []
        return {
          symbol: String(sr.symbol ?? ''),
          documentation: Array.isArray(sr.documentation) ? sr.documentation.map(String) : [],
          displayName: typeof sr.displayName === 'string' ? sr.displayName : (typeof sr.display_name === 'string' ? sr.display_name : undefined),
          enclosingSymbol: typeof sr.enclosingSymbol === 'string' ? sr.enclosingSymbol : (typeof sr.enclosing_symbol === 'string' ? sr.enclosing_symbol : undefined),
          relationships: relsRaw.map((r) => {
            const rr = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>
            return {
              symbol: String(rr.symbol ?? ''),
              isReference: Boolean(rr.isReference ?? rr.is_reference),
              isImplementation: Boolean(rr.isImplementation ?? rr.is_implementation),
              isTypeDefinition: Boolean(rr.isTypeDefinition ?? rr.is_type_definition),
              isDefinition: Boolean(rr.isDefinition ?? rr.is_definition),
            }
          }),
        }
      }),
    }
  })
  return {
    ...(metaRaw ? {
      metadata: {
        projectRoot: typeof metaRaw.projectRoot === 'string' ? metaRaw.projectRoot : (typeof metaRaw.project_root === 'string' ? metaRaw.project_root : undefined),
      },
    } : {}),
    documents,
  }
}

export function parseScipIndex(input: Buffer | Uint8Array | string | ScipIndex): ScipIndex {
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (trimmed.startsWith('{')) return normalizeScipJson(JSON.parse(trimmed))
    return parseScipIndex(readFileSync(resolve(input)))
  }
  if (input instanceof Uint8Array) {
    const textHead = Buffer.from(input.subarray(0, Math.min(32, input.length))).toString('utf8').trimStart()
    if (textHead.startsWith('{')) {
      return normalizeScipJson(JSON.parse(Buffer.from(input).toString('utf8')))
    }
    return decodeScipProtobuf(input)
  }
  return input
}
