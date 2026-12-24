import type { DatabaseSync } from 'node:sqlite'
import type { MatterRecord } from '../contracts/plan-to-nine.ts'
import { ClueIndex } from '../perception/clues/clue-index.ts'
import { hasTable, parseJsonArray, uniqueStrings } from './matters-types.ts'

export interface FrameHost {
  readonly db: DatabaseSync
  withTx<T>(work: () => T): T
  getMatter(owner: string, matterId: string): MatterRecord | null
}

/**
 * C7: Unified transactional drag-card-into-clue path (works with both `matter_id` and `legacy_id`).
 */
export function assignMatterClueFrame(
  host: FrameHost,
  input: {
    readonly owner: string
    readonly matterId: string
    readonly clueFrameId: string
    readonly actor: 'owner' | 'agent'
    readonly nowMs: number
  },
): MatterRecord {
  return host.withTx(() => {
    const existing = host.getMatter(input.owner, input.matterId)
    if (!existing) throw new Error(`Unknown matter: ${input.matterId}`)
    const canonicalFrame = new ClueIndex(host.db).find(input.owner, input.clueFrameId)
    const isExcludedInTable = hasTable(host.db, 'clue_frame_exclusions') && Boolean(
      host.db.prepare(
        'SELECT 1 FROM clue_frame_exclusions WHERE owner = ? AND item_id IN (?, ?) AND frame_id = ? LIMIT 1',
      ).get(input.owner, existing.matterId, input.matterId, canonicalFrame),
    )

    if (
      input.actor === 'agent'
      && (existing.excludedClueFrameIds.includes(canonicalFrame) || isExcludedInTable)
    ) {
      return existing
    }

    const nextExcluded = existing.excludedClueFrameIds.filter(id => id !== canonicalFrame && id !== input.clueFrameId)
    host.db.prepare(`
      UPDATE matters
      SET clue_frame_id = ?, excluded_clue_frame_ids_json = ?, updated_at_ms = ?
      WHERE owner = ? AND matter_id = ?
    `).run(canonicalFrame, JSON.stringify(nextExcluded), input.nowMs, input.owner, existing.matterId)

    if (input.actor === 'owner') {
      host.db.prepare(
        'DELETE FROM clue_frame_exclusions WHERE owner = ? AND item_id IN (?, ?) AND frame_id IN (?, ?)',
      ).run(input.owner, existing.matterId, input.matterId, canonicalFrame, input.clueFrameId)
      if (hasTable(host.db, 'task_detachments')) {
        host.db.prepare('DELETE FROM task_detachments WHERE owner = ? AND item IN (?, ?)')
          .run(input.owner, existing.matterId, input.matterId)
      }
      for (const key of uniqueStrings([existing.matterId, input.matterId])) {
        host.db.prepare(`
          INSERT INTO task_frame_assignments (owner, item_id, frame_id, assigned_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(owner, item_id) DO UPDATE SET frame_id = excluded.frame_id, assigned_at = excluded.assigned_at
        `).run(input.owner, key, canonicalFrame, input.nowMs)
      }
    }
    return host.getMatter(input.owner, existing.matterId)!
  })
}

/**
 * C7: Frame-scoped drag-out records "not in THIS clue" across BOTH `matters.excluded_clue_frame_ids_json`
 * and `clue_frame_exclusions` atomically (resolving canonical matter & clue IDs).
 */
export function detachMatterFromClueFrame(
  host: FrameHost,
  input: {
    readonly owner: string
    readonly matterId: string
    readonly clueFrameId: string
    readonly nowMs: number
  },
): MatterRecord {
  return host.withTx(() => {
    const existing = host.getMatter(input.owner, input.matterId)
    if (!existing) throw new Error(`Unknown matter: ${input.matterId}`)
    const canonicalFrame = new ClueIndex(host.db).find(input.owner, input.clueFrameId)
    const nextExcluded = uniqueStrings([...existing.excludedClueFrameIds, canonicalFrame])
    const nextFrame = existing.clueFrameId === canonicalFrame || existing.clueFrameId === input.clueFrameId
      ? null
      : existing.clueFrameId

    host.db.prepare(`
      UPDATE matters
      SET clue_frame_id = ?, excluded_clue_frame_ids_json = ?, updated_at_ms = ?
      WHERE owner = ? AND matter_id = ?
    `).run(nextFrame, JSON.stringify(nextExcluded), input.nowMs, input.owner, existing.matterId)

    for (const key of uniqueStrings([existing.matterId, input.matterId])) {
      host.db.prepare(`
        INSERT OR IGNORE INTO clue_frame_exclusions (owner, item_id, frame_id, reason, created_at_ms)
        VALUES (?, ?, ?, 'owner_detached', ?)
      `).run(input.owner, key, canonicalFrame, input.nowMs)
      host.db.prepare('DELETE FROM task_frame_assignments WHERE owner = ? AND item_id = ? AND frame_id IN (?, ?)')
        .run(input.owner, key, canonicalFrame, input.clueFrameId)
    }
    return host.getMatter(input.owner, existing.matterId)!
  })
}

/**
 * C4 + C7: Merges `fromFrameId` into `intoFrameId`, carrying matters AND negative `"unrelated"`
 * exclusions cleanly in one transaction.
 */
export function mergeMatterClueFrames(
  host: FrameHost,
  input: {
    readonly owner: string
    readonly fromFrameId: string
    readonly intoFrameId: string
    readonly actor: 'owner' | 'agent'
    readonly nowMs: number
  },
): { readonly movedMatterIds: readonly string[]; readonly preservedExclusions: number } {
  if (input.fromFrameId === input.intoFrameId) {
    return { movedMatterIds: [], preservedExclusions: 0 }
  }
  return host.withTx(() => {
    const movedRows = host.db.prepare(
      'SELECT matter_id, excluded_clue_frame_ids_json FROM matters WHERE owner = ? AND clue_frame_id = ?',
    ).all(input.owner, input.fromFrameId) as Array<{ matter_id: string; excluded_clue_frame_ids_json: string }>

    const movedMatterIds: string[] = []
    for (const row of movedRows) {
      const excluded = parseJsonArray<string>(row.excluded_clue_frame_ids_json)
      if (excluded.includes(input.intoFrameId)) {
        host.db.prepare('UPDATE matters SET clue_frame_id = NULL, updated_at_ms = ? WHERE owner = ? AND matter_id = ?')
          .run(input.nowMs, input.owner, String(row.matter_id))
        continue
      }
      host.db.prepare('UPDATE matters SET clue_frame_id = ?, updated_at_ms = ? WHERE owner = ? AND matter_id = ?')
        .run(input.intoFrameId, input.nowMs, input.owner, String(row.matter_id))
      movedMatterIds.push(String(row.matter_id))
    }

    const excludedRows = host.db.prepare(`
      SELECT matter_id, excluded_clue_frame_ids_json FROM matters
      WHERE owner = ? AND EXISTS(SELECT 1 FROM json_each(excluded_clue_frame_ids_json) WHERE value = ?)
    `).all(input.owner, input.fromFrameId) as Array<{ matter_id: string; excluded_clue_frame_ids_json: string }>

    let preservedExclusions = 0
    for (const row of excludedRows) {
      const prev = parseJsonArray<string>(row.excluded_clue_frame_ids_json)
      const next = uniqueStrings(prev.map(id => (id === input.fromFrameId ? input.intoFrameId : id)))
      host.db.prepare('UPDATE matters SET excluded_clue_frame_ids_json = ?, updated_at_ms = ? WHERE owner = ? AND matter_id = ?')
        .run(JSON.stringify(next), input.nowMs, input.owner, String(row.matter_id))
      preservedExclusions += 1
    }

    const tableExcl = host.db.prepare(
      'SELECT item_id, reason, created_at_ms FROM clue_frame_exclusions WHERE owner = ? AND frame_id = ?',
    ).all(input.owner, input.fromFrameId) as Array<{ item_id: string; reason: string; created_at_ms: number }>
    for (const row of tableExcl) {
      host.db.prepare(`
        INSERT OR IGNORE INTO clue_frame_exclusions (owner, item_id, frame_id, reason, created_at_ms)
        VALUES (?, ?, ?, ?, ?)
      `).run(input.owner, String(row.item_id), input.intoFrameId, String(row.reason), Number(row.created_at_ms))
      preservedExclusions += 1
    }
    host.db.prepare('DELETE FROM clue_frame_exclusions WHERE owner = ? AND frame_id = ?')
      .run(input.owner, input.fromFrameId)

    host.db.prepare('UPDATE task_frame_assignments SET frame_id = ?, assigned_at = ? WHERE owner = ? AND frame_id = ?')
      .run(input.intoFrameId, input.nowMs, input.owner, input.fromFrameId)

    return { movedMatterIds, preservedExclusions }
  })
}
