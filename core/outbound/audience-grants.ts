import type { DatabaseSync } from 'node:sqlite'
import type { ProvenanceItem } from './intent-types.ts'

/**
 * Exact-state audience grants. A draft may carry evidence from another conversation only when every
 * recipient is already a member of that conversation, as last reported by its source connector.
 * Unknown membership is not a grant. Links between clues live in the owner's private index; this is
 * the single point where they are checked against who would read the result.
 */
export function undisclosableSources(
  db: DatabaseSync | undefined,
  target: string,
  audience: readonly string[],
  provenance: readonly ProvenanceItem[],
): string[] {
  const hidden: string[] = []
  const targetStream = db ? canonicalStream(db, target) : target
  for (const item of provenance) {
    if (item.kind !== 'conversation') continue
    if (item.sensitivity === 'l4') { hidden.push(item.ref); continue }
    const source = db ? canonicalStream(db, item.ref) : item.ref
    if (source === targetStream) continue
    const members = db ? conversationMembers(db, source) : null
    if (!members || audience.length === 0 || audience.some(member => !members.has(member))) hidden.push(item.ref)
  }
  return hidden
}

function canonicalStream(db: DatabaseSync, ref: string): string {
  const row = db.prepare('SELECT canonical FROM stream_alias WHERE alias=?').get(ref) as { canonical?: string } | undefined
  return row?.canonical ?? ref
}

function conversationMembers(db: DatabaseSync, stream: string): ReadonlySet<string> | null {
  const row = db.prepare('SELECT data FROM conversations WHERE ref=?').get(stream) as { data?: string } | undefined
  if (!row?.data) return null
  try {
    const members = (JSON.parse(row.data) as { members?: unknown }).members
    return Array.isArray(members) && members.length > 0 ? new Set(members.filter((m): m is string => typeof m === 'string')) : null
  } catch {
    return null
  }
}
