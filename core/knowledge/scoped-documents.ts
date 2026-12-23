import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { parseDualZonePage, renderDualZonePage, TIMELINE_MARKER, type ParsedDualZonePage } from './dual-brain-pages.ts'
import { assertContainedPath, detectL4OrSecretLeak, MemfsPreCommitError, validateMemfsWrite, workBrainSecretPattern } from './memfs-guards.ts'
import type { KBIndexDocument, PageSearch } from './page-search.ts'
import { isSafeDocumentPath } from './document-source.ts'
import { containsSecret, DocumentConversionError } from './ingest/document.ts'
import { textForWorkBrainCheck } from './ingest/source-policy.ts'
import { scopeKey, scopePrefix, type DocumentScope } from './scope.ts'

export interface DocumentPart {
  text: string
  startLine: number
  endLine: number
}

export interface IndexedFile {
  path: string
  title: string
  chunks: readonly DocumentPart[]
}

export interface DocumentRef {
  id: string
  title: string
  path: string
  revision: string
  parts: number
  updatedAt: number
}

export interface DocumentExcerpt extends DocumentPart, DocumentRef {
  part: number
}

function plainLine(s: string) {
  return s.replace(/[\x00-\x1F\x7F\u2028\u2029]/gu, ' ').trim().replace(/^["']|["']$/gu, '')
}

export function documentRow(row: Record<string, unknown>): DocumentExcerpt {
  const fm = JSON.parse(String(row.frontmatter_json)) as Record<string, string>
  return {
    id: String(fm.document), revision: String(fm.revision),
    title: String(row.title), path: String(row.source_ref), updatedAt: Number(row.updated_at),
    part: Number(fm.part), parts: Number(fm.parts), startLine: Number(fm.start_line), endLine: Number(fm.end_line),
    text: String(row.compiled_truth ?? ''),
  }
}

function partName(i: number) {
  if (!Number.isSafeInteger(i) || i < 1 || i > 999999) throw new Error('Invalid part')
  return String(i).padStart(6, '0')
}

export function documentSlug(owner: string, scope: DocumentScope, id: string, part: number) {
  if (!/^[a-f0-9]{32}$/u.test(id)) throw new Error('Invalid document')
  return scopePrefix(owner, scope) + id + '/' + partName(part)
}

export function listDocuments(db: DatabaseSync, owner: string, scope: DocumentScope): DocumentRef[] {
  const rows = db.prepare(`SELECT title,source_ref,updated_at,frontmatter_json FROM kb_docs
    WHERE slug GLOB ? AND sensitivity = 'normal' ORDER BY updated_at DESC, slug`)
    .all(scopePrefix(owner, scope) + '*/000001')
  return rows.map(row => {
    const { id, revision, title, path, parts, updatedAt } = documentRow(row)
    return { id, revision, title, path, parts, updatedAt }
  })
}

export function readExcerpt(db: DatabaseSync, owner: string, scope: DocumentScope, id: string, part: number,
  revision: string, use: 'owner' | 'reading' = 'owner') {
  const slug = documentSlug(owner, scope, id, part)
  const row = db.prepare("SELECT * FROM kb_docs WHERE slug = ? AND sensitivity = 'normal'").get(slug)
  if (!row || (use === 'reading' && row.trust_tag !== 'third_party_untrusted')) return null
  const excerpt = documentRow(row)
  return excerpt.id === id && excerpt.revision === revision && excerpt.part === part ? excerpt : null
}

interface ScopedPart extends DocumentExcerpt {
  slug: string
  scope: DocumentScope['kind']
  target: string
}

function renderPart(part: ScopedPart) {
  const { slug, scope, target } = part
  return renderDualZonePage({
    title: part.title, slug, brain: 'work', sourceRef: part.path, trustTag: 'third_party_untrusted', sensitivity: 'normal',
    compiledTruth: part.text.replaceAll(TIMELINE_MARKER, '<!-- timeline (source) -->'),
    timeline: '', updatedAtIso: new Date(part.updatedAt).toISOString(),
    extraFrontmatter: {
      scope, topic: target, project: target,
      document: part.id, revision: part.revision, parts: String(part.parts), part: String(part.part),
      start_line: String(part.startLine), end_line: String(part.endLine),
    },
  })
}

function verifiedPart(rel: string, raw: string, page?: ParsedDualZonePage): ScopedPart | undefined {
  const match = /^scoped\/[a-f0-9]{32}-([as])-([a-f0-9]{32})-([a-f0-9]{32})\/(\d{6})\.md$/u.exec(rel)
  if (!page || !match || page.slug + '.md' !== rel) return
  const { frontmatter: fm, sourceRef: path, title, updatedAt, compiledTruth: text } = page
  const { topic: target, revision } = fm
  if (!target?.trim() || !path.trim() || !revision || !/^[a-f0-9]{32}$/u.test(revision)) return
  const id = scopeKey(path)
  if (scopeKey(target) !== match[2] || id !== match[3]) return
  const part = Number(match[4])
  const parts = Number(fm.parts)
  if (!Number.isSafeInteger(parts) || part < 1 || part > parts || parts > 999999) return
  const startLine = Number(fm.start_line)
  const endLine = Number(fm.end_line)
  if (!Number.isSafeInteger(startLine) || startLine < 1 || !Number.isSafeInteger(endLine)) return
  if (endLine - startLine + 1 !== text.split('\n').length) return
  const excerpt: ScopedPart = {
    slug: page.slug, scope: match[1] === 's' ? 'session' : 'assistant', target,
    id, title, path, revision, parts, part, startLine, endLine, updatedAt, text,
  }
  // Parsing supplies defaults and drops markup. Require the writer to reproduce every byte.
  return renderPart(excerpt) === raw ? excerpt : undefined
}

function sourceForCheck(raw: string, part?: ScopedPart): { text: string } | { error: 'secret' | 'unsafe_path' } {
  if (containsSecret(raw)) return { error: 'secret' }
  if (!part) return { text: raw }
  const { scope, target, title, path, text } = part
  if (!isSafeDocumentPath(path)) return { error: 'unsafe_path' }
  // Exclude the host's SHA-256 session digest from entropy checks only after checking explicit signatures.
  const digest = scope === 'session' && /^[a-z0-9][a-z0-9._-]*:[a-z]+:([\w-]{43})$/u.exec(target)?.[1]
  const generated = digest && Buffer.from(digest, 'base64url').toString('base64url') === digest && !workBrainSecretPattern(target)
  return { text: [generated ? '' : target, title, path, textForWorkBrainCheck(path, text)].join('\n') }
}

export function detectScopedPageLeak(rel: string, raw: string, page?: ParsedDualZonePage) {
  const source = sourceForCheck(raw, verifiedPart(rel, raw, page))
  if ('error' in source) {
    return { leaked: true, reason: source.error === 'secret' ? 'Document credential' : 'Unsafe document path' }
  }
  return detectL4OrSecretLeak(source.text)
}

function pagesOf(repoDir: string, owner: string, scope: DocumentScope, doc: IndexedFile, ref: DocumentRef) {
  const target = scope.kind === 'session' ? scope.sessionId : scope.specId
  return doc.chunks.map((chunk, idx): KBIndexDocument => {
    const slug = documentSlug(owner, scope, ref.id, idx + 1)
    const part = { ...chunk, ...ref, part: idx + 1, slug, scope: scope.kind, target }
    const body = renderPart(part)
    const source = sourceForCheck(body, part)
    if ('error' in source) throw new DocumentConversionError(source.error)
    const violations = validateMemfsWrite({ brain: 'work', repoDir, relPath: slug + '.md', nextContent: source.text, writer: 'owner' })
    if (violations.length) throw new MemfsPreCommitError(violations)
    const parsed = parseDualZonePage(body, { brain: 'work', slug })
    return { ...parsed, body, wikilinks: [], typedWikilinks: [] }
  })
}

function requireDirectory(dir: string) {
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 })
  if (!lstatSync(dir).isDirectory()) throw new Error('Expected local directory')
}

/** Keep the files and SQLite group in step. A restart rebuilds the derived index from the visible directory. */
function replaceDirectory(index: PageSearch, group: string, docs: readonly KBIndexDocument[]) {
  const root = join(index.repoDir, 'scoped')
  requireDirectory(root)
  const dir = join(index.repoDir, group)
  assertContainedPath(root, dir)
  const prev = join(root, '.previous-' + group.slice('scoped/'.length))
  if (existsSync(prev)) throw new Error('Unfinished document replacement')
  const staging = mkdtempSync(join(root, '.import-'))
  const replacing = existsSync(dir)
  let swapped = false
  try {
    for (const doc of docs) {
      const file = doc.slug.slice(group.length + 1) + '.md'
      writeFileSync(join(staging, file), doc.body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    }
    if (replacing) {
      if (!lstatSync(dir).isDirectory() || readdirSync(dir).some(file => !/^\d{6}\.md$/u.test(file))) {
        throw new Error('Unmanaged files in document folder')
      }
      renameSync(dir, prev)
    }
    try {
      renameSync(staging, dir)
      swapped = true
      index.replaceScopedGroup(group, docs)
    } catch (error) {
      if (swapped) renameSync(dir, staging)
      if (replacing) renameSync(prev, dir)
      throw error
    }
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true })
  }
  if (replacing) rmSync(prev, { recursive: true })
}

export function recoverDocuments(repoDir: string) {
  const root = join(repoDir, 'scoped')
  if (!existsSync(root)) return
  requireDirectory(root)
  for (const name of readdirSync(root)) {
    const match = /^\.previous-([0-9a-f]{32}-[as]-[0-9a-f]{32}-[0-9a-f]{32})$/u.exec(name)
    if (!match?.[1]) continue
    const dir = join(root, match[1])
    const prev = join(root, name)
    if (!lstatSync(prev).isDirectory()) throw new Error('Invalid document backup')
    if (!existsSync(dir)) renameSync(prev, dir)
    else rmSync(prev, { recursive: true })
  }
}

/** Files first, then the index: a restart rebuilds the index from what is on disk. */
export function removeDocument(index: PageSearch, owner: string, scope: DocumentScope, id: string) {
  const group = documentSlug(owner, scope, id, 1).slice(0, -'/000001'.length)
  const dir = join(index.repoDir, group)
  assertContainedPath(join(index.repoDir, 'scoped'), dir)
  const existed = existsSync(dir)
  if (existed) {
    if (!lstatSync(dir).isDirectory() || readdirSync(dir).some(file => !/^\d{6}\.md$/u.test(file))) {
      throw new Error('Unmanaged files in document folder')
    }
    rmSync(dir, { recursive: true })
  }
  index.replaceScopedGroup(group, [])
  return existed
}

export function indexDocument(index: PageSearch, owner: string, scope: DocumentScope, doc: IndexedFile, now = Date.now()) {
  if (index.brain !== 'work' || !doc.chunks.length) throw new Error('Invalid document')
  const path = plainLine(doc.path.normalize('NFC'))
  const title = plainLine(doc.title).slice(0, 256) || path
  const id = scopeKey(path)
  const revision = scopeKey(JSON.stringify([title, doc.chunks]))
  const existing = readExcerpt(index.getDatabase(), owner, scope, id, 1, revision)
  const ref: DocumentRef = { id, revision, title, path, parts: doc.chunks.length, updatedAt: existing?.updatedAt ?? now }
  if (!existing) replaceDirectory(index, scopePrefix(owner, scope) + id, pagesOf(index.repoDir, owner, scope, doc, ref))
  return ref
}
