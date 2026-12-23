import type { DatabaseSync } from 'node:sqlite'
import { documentTerms } from '../document-answer.ts'
import { buildPageIndexTree, type PageIndexNode } from './page-index.ts'
import { scopePrefix, type DocumentScope } from '../scope.ts'
import { documentRow, readExcerpt, type DocumentExcerpt } from '../scoped-documents.ts'

// Scoped pages never enter the shared PageIndex. Keep a private outline for this request only.
function sections(parts: DocumentExcerpt[], terms: ReadonlySet<string>) {
  const first = parts[0]!
  const lines: string[] = []
  const numbers: number[] = []
  for (const { part, text } of parts) {
    for (const line of text.split('\n')) {
      lines.push(line.startsWith('#') || line.trimStart().startsWith('```') ? line : '')
      numbers.push(part)
    }
  }
  const tree = buildPageIndexTree({ slug: first.id, filePath: first.path, markdown: lines.join('\n') })
  const hits: { score: number; start: number; end: number; file: DocumentExcerpt }[] = []
  function visit(node: PageIndexNode, parent: string) {
    const path = parent + ' ' + node.title
    if ([...documentTerms(node.title)].some(word => terms.has(word))) {
      const score = [...documentTerms(path)].filter(word => terms.has(word)).length
      hits.push({ score, file: first,
        start: numbers[node.anchor.start_line - 1]!, end: numbers[node.anchor.end_line - 1]! })
    }
    for (const child of node.children) visit(child, path)
  }
  for (const node of tree.nodes) visit(node, '')
  return hits
}

function locate(db: DatabaseSync, owner: string, scope: DocumentScope, query: string, limit: number) {
  const terms = documentTerms(query)
  if (!terms.size) return []
  const rows = db.prepare(`SELECT frontmatter_json, source_ref, title, updated_at,
      CASE WHEN instr(compiled_truth, '#') OR instr(compiled_truth, ?) THEN compiled_truth END AS compiled_truth
    FROM kb_docs WHERE slug GLOB ? AND sensitivity = 'normal' AND trust_tag = 'third_party_untrusted'
      AND CAST(json_extract(frontmatter_json, '$.parts') AS INTEGER) > 1 ORDER BY slug`)
    .all('```', scopePrefix(owner, scope) + '*')
  const files = Map.groupBy(rows.map(documentRow), part => part.id)
  const hits = [...files.values()].flatMap(parts => sections(parts, terms))
    .sort((a, b) => b.score - a.score)
  const chosen = new Map<string, DocumentExcerpt>()
  for (let offset = 0; offset < limit; offset++) {
    for (const { file, start, end } of hits) {
      const part = start + offset
      const key = file.id + '/' + part
      if (part > end || chosen.has(key)) continue
      const excerpt = readExcerpt(db, owner, scope, file.id, part, file.revision, 'reading')
      if (excerpt) chosen.set(key, excerpt)
      if (chosen.size === limit) return [...chosen.values()]
    }
  }
  return [...chosen.values()]
}

export function questionPassages(db: DatabaseSync, owner: string, scope: DocumentScope, query: string,
  search: () => DocumentExcerpt[], limit: number) {
  const fromTree = locate(db, owner, scope, query, limit)
  const fromSearch = search()
  const result = new Map<string, DocumentExcerpt>()
  for (let i = 0; i < limit; i++) {
    for (const part of [fromTree[i], fromSearch[i]]) {
      if (part) result.set(part.id + '/' + part.part, part)
      if (result.size >= limit) return [...result.values()]
    }
  }
  return [...result.values()]
}
