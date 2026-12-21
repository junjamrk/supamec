import { assertPublicHttps, publicDownload } from '../security/public-https.ts'
import { detectL4OrSecretLeak } from './memfs-guards.ts'
import { convertDocument, DocumentConversionError, skipPath } from './ingest/document.ts'
import { textForWorkBrainCheck } from './ingest/source-policy.ts'
import { MAX_INPUT_BYTES } from './ingest/limits.ts'
import type { IndexedFile } from './scoped-documents.ts'
import { scopeKey } from './scope.ts'

export type DocumentSource =
  | { kind: 'file'; path: string; mediaType?: string; data: string }
  | { kind: 'url'; url: string }
  | { kind: 'note'; text: string }

// Check before splitting as well: a credential can straddle two chunks.
function checkedDocument(input: Parameters<typeof convertDocument>[0]) {
  const document = convertDocument(input)
  if (detectL4OrSecretLeak(textForWorkBrainCheck(input.path, document.text)).leaked) {
    throw new DocumentConversionError('secret')
  }
  return document
}

function urlDocumentName(url: URL) {
  assertPublicHttps(url)
  const path = decodeURIComponent(url.pathname)
  if (url.search || detectL4OrSecretLeak(path).leaked || /[\x00-\x1F]/u.test(path)) {
    throw new DocumentConversionError('unsafe_path')
  }
  return path.split('/').at(-1) || 'index.html'
}

export function isSafeDocumentPath(path: string) {
  try {
    return !skipPath(path.startsWith('https://') ? urlDocumentName(new URL(path)) : path)
  } catch {
    return false
  }
}

/** A note's path is its identity: writing the same path again replaces the note. */
export function noteDocument(text: string, path = 'notes/' + scopeKey(text) + '.md'): IndexedFile {
  const decoded = checkedDocument({ path, bytes: Buffer.from(text) })
  const title = text.split(/\r?\n/u)[0]?.replace(/^#+\s*/u, '').trim().slice(0, 100)
  return { path, title: title || decoded.title, chunks: decoded.chunks }
}

export async function decodeSource(source: DocumentSource, download = publicDownload): Promise<IndexedFile> {
  if (source.kind === 'note') return noteDocument(source.text)
  if (source.kind === 'file') {
    const bytes = Buffer.from(source.data, 'base64')
    if (bytes.toString('base64') !== source.data) throw new DocumentConversionError('malformed')
    const { title, chunks } = checkedDocument({ path: source.path, bytes, mediaType: source.mediaType })
    return { title, path: source.path.replaceAll('\\', '/'), chunks }
  }
  const url = new URL(source.url)
  const name = urlDocumentName(url)
  const { bytes, mediaType } = await download(url, MAX_INPUT_BYTES)
  const { title, chunks } = checkedDocument({ path: name, bytes, mediaType })
  return { title, path: url.href, chunks }
}
