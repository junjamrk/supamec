import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'

import { intentMigration } from '../storage/migrations/index.ts'

export { intentMigration }

export interface Content { target: string, body: string, knowledgeRefs: string[] }
export interface ManualDraft extends Content { owner: string, project: string, id: string }
export interface Draft extends ManualDraft {
  revision: number
  state: 'draft' | 'approved' | 'confirmed'
  staleRefs: string[]
  approvedAt: number | null
  recordedAt: number
}
export interface ConfirmedInput { owner: string, project: string, id: string, receipt: string, draftId?: string, draftRevision?: number }
export interface ConfirmedReceipt extends ConfirmedInput { recordedAt: number }

export class DraftConflict extends Error {}

function time(value: number) {
  if (!Number.isSafeInteger(value)) throw Error('Expected a valid host receipt time')
  return value
}
function key(value: string) {
  if (!value.trim()) throw Error('Expected a non-empty identifier or text')
  return value
}
function normalize(content: Content): Content {
  return { target: key(content.target), body: key(content.body), knowledgeRefs: [...new Set(content.knowledgeRefs.map(key))].sort() }
}

/** Owner-scoped, local review state. Confirmation records are ingested from verified history. */
export class DraftRepository {
  private db: DatabaseSync
  constructor(db: DatabaseSync) { this.db = db }

  private write<T>(work: () => T): T {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT manual_draft_write' : 'BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec(nested ? 'RELEASE manual_draft_write' : 'COMMIT')
      return result
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO manual_draft_write; RELEASE manual_draft_write' : 'ROLLBACK')
      throw error
    }
  }

  private current(owner: string, id: string): Draft {
    const row = this.db.prepare('SELECT data FROM manual_drafts WHERE owner=? AND id=?').get(owner, id)
    if (!row) throw new DraftConflict('Draft not found for this owner')
    return JSON.parse(String(row.data)) as Draft
  }
  private version(owner: string, id: string, revision: number, at: number): Draft {
    const draft = this.current(owner, id)
    if (draft.revision !== revision || at < draft.recordedAt) throw new DraftConflict('Draft revision or receipt time has changed')
    return draft
  }

  private save(draft: Draft): Draft {
    const data = JSON.stringify(draft)
    this.db.prepare('UPDATE manual_drafts SET data=? WHERE owner=? AND id=?').run(data, draft.owner, draft.id)
    this.db.prepare('INSERT INTO manual_draft_history(owner,id,recorded_at,needs_review,data) VALUES (?,?,?,?,?)')
      .run(draft.owner, draft.id, draft.recordedAt, Number(draft.state === 'draft' && draft.staleRefs.length > 0), data)
    return draft
  }
  private dependencies(draft: ManualDraft, at: number): string[] {
    const { owner, project, id } = draft
    this.db.prepare('DELETE FROM manual_draft_refs WHERE owner=? AND draft_id=?').run(owner, id)
    const link = this.db.prepare('INSERT INTO manual_draft_refs(owner,project,ref,draft_id) VALUES (?,?,?,?)')
    const retired = this.db.prepare('SELECT recorded_at FROM retired_draft_knowledge WHERE owner=? AND project=? AND ref=?')
    const stale: string[] = []
    for (const ref of draft.knowledgeRefs) {
      link.run(owner, project, ref, id)
      const replacement = retired.get(owner, project, ref)
      if (replacement) {
        if (at < Number(replacement.recorded_at)) throw new DraftConflict('Cannot insert before a recorded knowledge correction')
        stale.push(ref)
      }
    }
    return stale
  }

  recordManual(input: ManualDraft, at: number): Draft {
    const original = { owner: key(input.owner), project: key(input.project), id: key(input.id), ...normalize(input) }
    time(at)
    return this.write(() => {
      const row = this.db.prepare('SELECT original,data FROM manual_drafts WHERE owner=? AND id=?').get(original.owner, original.id)
      if (row) {
        if (!isDeepStrictEqual(JSON.parse(String(row.original)), original)) throw new DraftConflict('Manual draft id already used')
        return JSON.parse(String(row.data)) as Draft
      }
      this.db.prepare('INSERT INTO manual_drafts(owner,id,project,original,data) VALUES (?,?,?,?,?)')
        .run(original.owner, original.id, original.project, JSON.stringify(original), '{}')
      return this.save({ ...original, revision: 1, state: 'draft', staleRefs: this.dependencies(original, at), approvedAt: null, recordedAt: at })
    })
  }

  approve(owner: string, id: string, expectedRevision: number, at: number): Draft {
    return this.write(() => {
      const d = this.version(owner, id, expectedRevision, time(at))
      if (d.state === 'approved') return d
      if (d.state !== 'draft' || d.staleRefs.length) throw new DraftConflict('Review the updated draft before approval')
      return this.save({ ...d, state: 'approved', approvedAt: at, recordedAt: at })
    })
  }

  revise(owner: string, id: string, expectedRevision: number, content: Content, at: number): Draft {
    return this.write(() => {
      const old = this.version(owner, id, expectedRevision, time(at))
      if (old.state === 'confirmed') throw new DraftConflict('Confirmed draft is immutable')
      const updated = { ...old, ...normalize(content) }
      return this.save({ ...updated, revision: old.revision + 1, state: 'draft', approvedAt: null,
        staleRefs: this.dependencies(updated, at), recordedAt: at })
    })
  }

  // Use within the transaction that records a K1 correction and invalidates affected W1 generations.
  invalidateKnowledge(owner: string, project: string, revisionRef: string, at: number): string[] {
    return this.write(() => {
      const retired = this.db.prepare('INSERT INTO retired_draft_knowledge VALUES (?,?,?,?) ON CONFLICT DO NOTHING')
        .run(key(owner), key(project), key(revisionRef), time(at))
      if (!retired.changes) return []
      const ids = this.db.prepare('SELECT draft_id FROM manual_draft_refs WHERE owner=? AND project=? AND ref=? ORDER BY draft_id').all(owner, project, revisionRef)
      const changed: string[] = []
      for (const row of ids) {
        const d = this.current(owner, String(row.draft_id))
        if (d.state === 'confirmed') continue
        if (at < d.recordedAt) throw new DraftConflict('Correction predates current draft state')
        this.save({ ...d, revision: d.revision + 1, state: 'draft', approvedAt: null,
          staleRefs: [...d.staleRefs, revisionRef].sort(), recordedAt: at })
        changed.push(d.id)
      }
      return changed
    })
  }

  recordConfirmed(input: ConfirmedInput, at: number): ConfirmedReceipt {
    const { owner, project, id, receipt, draftId, draftRevision } = input
    for (const field of [owner, project, id, receipt]) key(field)
    if ((draftId === undefined) !== (draftRevision === undefined) ||
        (draftRevision !== undefined && (!Number.isSafeInteger(draftRevision) || draftRevision < 1))) throw Error('Expected a pinned draft revision')
    const record: ConfirmedReceipt = { owner, project, id, receipt, ...(draftId === undefined ? {} : { draftId: key(draftId), draftRevision }), recordedAt: time(at) }
    return this.write(() => {
      const prior = this.db.prepare('SELECT data FROM confirmed_intent_receipts WHERE owner=? AND id=?').get(owner, id)
      if (prior) {
        const saved = JSON.parse(String(prior.data)) as ConfirmedReceipt
        if (!isDeepStrictEqual(saved, { ...record, recordedAt: saved.recordedAt })) throw new DraftConflict('Confirmed receipt collision')
        return saved
      }
      if (draftId !== undefined) {
        const d = this.current(owner, draftId)
        if (d.project !== project || d.revision < draftRevision!) throw new DraftConflict('Receipt references another project or unknown draft revision')
        const known = this.getAt(owner, draftId, at)
        if (!known || known.revision < draftRevision!) throw new DraftConflict('Receipt predates its draft revision')
        // A later source receipt about an older revision never changes the current editable draft.
        if (d.revision === draftRevision && d.state !== 'confirmed') {
          if (at < d.recordedAt) throw new DraftConflict('Confirmation predates current draft state')
          this.save({ ...d, state: 'confirmed', recordedAt: at })
        }
      }
      this.db.prepare('INSERT INTO confirmed_intent_receipts(owner,project,id,receipt,recorded_at,data) VALUES (?,?,?,?,?,?)')
        .run(owner, project, id, receipt, at, JSON.stringify(record))
      return record
    })
  }

  getAt(owner: string, id: string, asOf: number): Draft | null {
    const row = this.db.prepare('SELECT data FROM manual_draft_history WHERE owner=? AND id=? AND recorded_at<=? ORDER BY recorded_at DESC,seq DESC LIMIT 1')
      .get(owner, id, time(asOf))
    return row ? JSON.parse(String(row.data)) as Draft : null
  }
  staleAt(owner: string, asOf: number): string[] {
    return this.db.prepare(`SELECT id FROM (SELECT id,needs_review,
      row_number() OVER (PARTITION BY id ORDER BY recorded_at DESC,seq DESC) AS pos
      FROM manual_draft_history WHERE owner=? AND recorded_at<=?) WHERE pos=1 AND needs_review=1 ORDER BY id`)
      .all(owner, time(asOf)).map(row => String(row.id))
  }
  confirmedAt(owner: string, asOf: number): string[] {
    return this.db.prepare('SELECT id FROM confirmed_intent_receipts WHERE owner=? AND recorded_at<=? ORDER BY id')
      .all(owner, time(asOf)).map(row => String(row.id))
  }
}
