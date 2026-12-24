import type { DatabaseSync } from 'node:sqlite'
import { artifactEpisodeId, chatEpisodeId } from '../episode-ids.ts'
import { ClueIndex } from './clue-index.ts'

/**
 * Which clue a matter is in has one answer, `matters.clue_frame_id`. The canvas, the reply gate, the
 * chief's tools and the briefing all read that column. This class is what writes it when the evidence
 * moves: a message or artifact is placed in a situation, or taken out of one. Merges carry the column
 * in `ClueIndex.union`. What the owner dragged in or out wins over any evidence.
 */
export class ClueFrames {
  private readonly db: DatabaseSync
  private readonly index: ClueIndex

  constructor(db: DatabaseSync, index = new ClueIndex(db)) {
    this.db = db
    this.index = index
  }

  /** The matters rooted at this message follow it into the clue it was placed in. */
  placeEvent(owner: string, event: string): void {
    this.refresh(owner, this.db.prepare('SELECT DISTINCT item FROM chat_signals WHERE root=anchor AND anchor=?')
      .all(event).map(row => String(row.item)))
  }

  placeArtifact(owner: string, key: string): void {
    this.refresh(owner, this.db.prepare(`SELECT matter_id FROM matters WHERE owner=?
      AND EXISTS(SELECT 1 FROM json_each(entity_refs_json) WHERE value=?)`).all(owner, key).map(row => String(row.matter_id)))
  }

  refresh(owner: string, matters: readonly string[]): void {
    const read = this.db.prepare('SELECT clue_frame_id,entity_refs_json FROM matters WHERE owner=? AND matter_id=?')
    for (const id of matters) {
      const row = read.get(owner, id)
      if (!row) continue
      const current = row.clue_frame_id == null ? null : String(row.clue_frame_id)
      const next = this.frameOf(owner, id, current, String(row.entity_refs_json))
      if (next !== current) this.db.prepare('UPDATE matters SET clue_frame_id=? WHERE owner=? AND matter_id=?').run(next, owner, id)
    }
  }

  private frameOf(owner: string, id: string, current: string | null, entityRefs: string): string | null {
    const excluded = new Set(this.db.prepare('SELECT frame_id FROM clue_frame_exclusions WHERE owner=? AND item_id=?')
      .all(owner, id).map(row => this.index.find(owner, String(row.frame_id))))
    const allowed = (frame: unknown) => {
      if (typeof frame !== 'string') return null
      const canonical = this.index.find(owner, frame)
      return excluded.has(canonical) ? null : canonical
    }
    const assigned = allowed(this.db.prepare('SELECT frame_id FROM task_frame_assignments WHERE owner=? AND item_id=?').get(owner, id)?.frame_id)
    if (assigned) return assigned
    if (this.db.prepare('SELECT 1 FROM task_detachments WHERE owner=? AND item=?').get(owner, id)) return null
    // No evidence of its own: it stays where the agent put it.
    return allowed(this.situationOf(owner, id, entityRefs) ?? current)
  }

  private situationOf(owner: string, id: string, entityRefs: string) {
    const root = this.db.prepare(`SELECT r.member,r.stream,r.event FROM chat_signals c JOIN reading_items r
      ON r.scope=c.scope AND r.version=c.version AND r.event=c.root
      WHERE r.owner=? AND c.item=? AND c.root=c.anchor AND r.rules IS NULL`).get(owner, id)
    if (!root) return this.db.prepare(`SELECT situation_id FROM artifacts_index WHERE owner=? AND situation_id IS NOT NULL
      AND artifact_key IN (SELECT value FROM json_each(?)) LIMIT 1`).get(owner, entityRefs)?.situation_id
    const stream = String(root.stream), eventId = String(root.event)
    return this.db.prepare(`SELECT situation_id FROM situation_episodes WHERE owner=? AND episode_id IN (?,?)
      AND json_extract(event_refs_json,'$[0]')=? AND (source_kind='artifact_event' OR stream_id=?)`)
      .get(owner, chatEpisodeId(owner, { accountId: String(root.member), stream, eventId }),
        artifactEpisodeId(owner, eventId), eventId, stream)?.situation_id
  }
}
