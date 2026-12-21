import { lstatSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BILINGUAL_PROJECTION_DIM, buildBilingual256Projection, readDbMutationStamp } from './sketch-and-cache.ts'

const MIN_PROJECTION_COSINE = 0.28

interface LocalVectorPort {
  index: DatabaseSync
  embed(text: string): Float32Array
}

/** Only the host can authorize a native library. Never enable loading on a knowledge or owner database. */
export function openScopedVectors(path: string | undefined) {
  if (!path || !isAbsolute(path)) return
  let index: DatabaseSync | undefined
  try {
    if (!lstatSync(path).isFile()) return
    index = new DatabaseSync(':memory:', { allowExtension: true })
    index.loadExtension(path, 'sqlite3_vec_init')
    index.enableLoadExtension(false)
    return createScopedVectors({ index, embed: buildBilingual256Projection })
  } catch {
    index?.close()
    return
  }
}

export type ScopedVectors = ReturnType<typeof createScopedVectors>

export function createScopedVectors({ index, embed }: LocalVectorPort) {
  index.exec('CREATE TABLE vectors(doc_id TEXT PRIMARY KEY, content_hash TEXT NOT NULL, embedding BLOB)')
  const cached = index.prepare('SELECT doc_id, content_hash FROM vectors WHERE doc_id GLOB ?')
  const save = index.prepare('INSERT OR REPLACE INTO vectors VALUES (?, ?, ?)')
  const remove = index.prepare('DELETE FROM vectors WHERE doc_id = ?')
  const synced = new Map<string, string>()

  function projection(text: string) {
    const v = embed(text)
    if (!(v instanceof Float32Array) || v.length !== BILINGUAL_PROJECTION_DIM || !v.every(Number.isFinite)) {
      throw new RangeError('Invalid local embedding')
    }
    if (!v.some(Boolean)) return null
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
  }

  function sync(source: DatabaseSync, prefix: string, stamp: string) {
    if (stamp !== 'err' && synced.get(prefix) === stamp) return
    const visible = source.prepare(`SELECT doc_id, content_hash FROM kb_docs
      WHERE slug GLOB ? AND doc_id = 'work:' || slug AND sensitivity = 'normal' AND trust_tag = 'third_party_untrusted'`)
    const read = source.prepare('SELECT compiled_truth FROM kb_docs WHERE doc_id = ? AND content_hash = ?')
    const previous = new Map(cached.all('work:' + prefix + '*').map(row => [String(row.doc_id), row.content_hash]))
    for (const { doc_id, content_hash } of visible.iterate(prefix + '*')) {
      if (typeof doc_id !== 'string' || typeof content_hash !== 'string') continue
      if (previous.get(doc_id) !== content_hash) {
        const row = read.get(doc_id, content_hash)
        if (!row) continue
        save.run(doc_id, content_hash, projection(String(row.compiled_truth)))
      }
      previous.delete(doc_id)
    }
    for (const id of previous.keys()) remove.run(id)
    synced.set(prefix, stamp)
  }

  return {
    search(source: DatabaseSync, prefixes: readonly string[], query: string, limit: number) {
      try {
        const vector = projection(query)
        if (!vector || !prefixes.length) return []
        const where = prefixes.map(() => 'doc_id GLOB ?').join(' OR ')
        const nearest = index.prepare(`SELECT doc_id, content_hash, vec_distance_cosine(embedding, ?) AS distance
          FROM vectors WHERE embedding IS NOT NULL AND (${where}) ORDER BY distance, doc_id LIMIT ?`)
        const stamp = readDbMutationStamp(source)
        for (const prefix of prefixes) sync(source, prefix, stamp)
        const rows = nearest.all(vector, ...prefixes.map(prefix => 'work:' + prefix + '*'), limit)
        return rows.flatMap(row => {
          if (typeof row.distance !== 'number' || !Number.isFinite(row.distance) || 1 - row.distance < MIN_PROJECTION_COSINE) return []
          return [{ docId: String(row.doc_id), hash: String(row.content_hash) }]
        })
      } catch {
        return []
      }
    },
    close() { index.close() },
  }
}
