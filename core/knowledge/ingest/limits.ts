// Plain-text guards adapted from gbrain adab2626, src/core/converters/plain-text.ts.
// Copyright (c) 2026 Garry Tan (MIT). Added BOM-aware decoding and content-free errors.
import { immutableSet } from '../../sdk/collections.ts'
export type DocumentConversionErrorCode =
  | 'unsafe_path' | 'secret' | 'binary' | 'unsupported' | 'empty' | 'malformed' | 'too_large'
  /** The text is there but only Apple's reader can decode it, and that needs the developer tools. */
  | 'needs_developer_tools'

export class DocumentConversionError extends Error {
  readonly code: DocumentConversionErrorCode

  constructor(code: DocumentConversionErrorCode) {
    super(code)
    this.name = 'DocumentConversionError'
    this.code = code
  }
}

export function fail(code: DocumentConversionErrorCode): never {
  throw new DocumentConversionError(code)
}

export const MAX_INPUT_BYTES = 8 * 1024 * 1024
export const MAX_TEXT_CHARS = 2_000_000

const cjkCharsets = immutableSet(['gb2312', 'gbk', 'gb18030', 'big5', 'shift_jis', 'shift-jis', 'euc-jp', 'euc-kr'])

export function decodeText(bytes: Uint8Array, charset = ''): string {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be'
    : cjkCharsets.has(charset) ? charset : 'utf-8'
  let text: string
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes)
  } catch {
    fail('binary')
  }
  if (/[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f]/u.test(text)) fail('binary')
  return text.replace(/\r\n?/g, '\n')
}

export class TextOutput {
  text = ''

  append(piece: string): void {
    if (this.text.length + piece.length > MAX_TEXT_CHARS) fail('too_large')
    this.text += piece
  }
}
