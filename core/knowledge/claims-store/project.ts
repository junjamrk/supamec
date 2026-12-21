import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { revisionRef } from '../correction.ts'
import { detectClaimConflict, selectClaims } from '../select.ts'
import { claimAt, KB_CLAIM_WITH_PROVENANCE_SELECT } from './reconcile.ts'
import type { Claim, Query } from '../select.ts'
import type { DocumentAuthority, DocumentPosition } from '../project-document.ts'
import type { DocumentExcerpt } from '../markdown-agreement.ts'

const key = z.string().trim().min(1)
const time = z.number().int().safe()
const inputSchema = z.object({
  id: key, revision: z.number().int().positive().safe(), supersedes: z.number().int().positive().safe().nullable(),
  owner: key, project: key, subject: key, readers: z.array(key), validFrom: time, validTo: time.nullable(),
  status: z.enum(['accepted', 'candidate', 'withdrawn']), value: z.string(),
  authority: z.enum(['project_decider', 'owner', 'inferred', 'assistant_delegated']),
  source: z.object({ kind: z.enum(['document', 'message', 'observation']), ref: key, version: key, anchor: key }).strict(),
}).strict()
const revisionSchema = inputSchema.extend({ recordedAt: time }).strip()

/** Project revisions retain reader ACLs and source editions on the canonical claim. */
export class ProjectClaims {
  private readonly db: DatabaseSync
  private readonly documentGrant
  permitsDocument?: (claim: Claim) => boolean

  constructor(db: DatabaseSync) {
    this.db = db
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_documents'").get()) {
      this.documentGrant = db.prepare('SELECT owner, readable FROM project_documents WHERE claim_id=? OR candidate_id=?')
    }
  }

  parseRevision(json: unknown): Claim | null {
    if (typeof json !== 'string') return null
    const data: unknown = JSON.parse(json)
    return data && typeof data === 'object' && 'revision' in data ? revisionSchema.parse(data) : null
  }

  private readable(owner: string, claim: Claim): boolean {
    if (claim.owner !== owner || !claim.readers.includes(owner)) return false
    const grant = this.documentGrant?.get(claim.id, claim.id)
    if (!grant) return true
    return grant.owner === owner && grant.readable !== 0 && (this.permitsDocument?.(claim) ?? grant.readable === 1)
  }

  readableHead(owner: string, claim: Claim): Claim | null {
    if (!this.readable(owner, claim)) return null
    const head = this.revision(owner, claim.id, Number.MAX_SAFE_INTEGER)
    return head && (head.revision === claim.revision || this.readable(owner, head)) ? head : null
  }

  ownerUndo(input: { owner: string; claim: Claim; previous: Claim | null; at: number }): Omit<Claim, 'recordedAt'> | null {
    const { owner, claim, previous, at } = input
    const head = this.readableHead(owner, claim)
    if (!head || head.revision !== claim.revision || head.status !== 'accepted' || head.recordedAt > at ||
        head.validFrom > at || (head.validTo !== null && head.validTo <= at)) return null
    const restore = previous?.status === 'accepted' && this.readable(owner, previous) && previous.validFrom <= at &&
      (previous.validTo === null || previous.validTo > at) ? previous : null
    return {
      owner, id: head.id, project: head.project, subject: head.subject, authority: 'owner',
      revision: head.revision + 1, supersedes: head.revision, validFrom: at, validTo: restore?.validTo ?? null,
      readers: restore ? head.readers.filter(reader => restore.readers.includes(reader)) : head.readers,
      status: restore ? 'accepted' : 'withdrawn', value: restore?.value ?? '',
      source: { kind: 'observation', ref: 'host:owner-undo', version: String(at), anchor: revisionRef(head) },
    }
  }

  has(id: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM kb_claims WHERE json_extract(legacy_claim_json, '$.id')=? LIMIT 1").get(id))
  }

  document(id:string) {
    const r=this.db.prepare('SELECT * FROM project_documents WHERE claim_id=? OR candidate_id=?').get(id,id)
    return r?{claimId:String(r.claim_id),scope:String(r.scope),owner:String(r.owner),
      position:{version:String(r.source_version),authority:r.authority as DocumentAuthority}}:null
  }
  acceptDocumentPosition(id:string,candidate:string,owner:string,scope:string,position:DocumentPosition) {
    this.db.prepare(`INSERT INTO project_documents(claim_id,candidate_id,owner,scope,source_version,authority) VALUES(?,?,?,?,?,?)
      ON CONFLICT(claim_id) DO UPDATE
      SET source_version=excluded.source_version,authority=excluded.authority`)
      .run(id,candidate,owner,scope,position.version,position.authority)
  }
  documentIds(owner:string) {
    return this.db.prepare('SELECT claim_id FROM project_documents WHERE owner=?').all(owner).map(row=>String(row.claim_id))
  }
  updateDocumentAccess(id:string,readable:boolean):number|null {
    const current=this.db.prepare('SELECT readable,grant_generation FROM project_documents WHERE claim_id=?').get(id)
    if (!current || current.readable===Number(readable)) return null
    const generation=Number(current.grant_generation)+1
    this.db.prepare('UPDATE project_documents SET readable=?,grant_generation=? WHERE claim_id=?').run(Number(readable),generation,id)
    return current.readable===null?null:generation
  }
  recordDocumentEdition(id:string,position:DocumentPosition,at:number,outcome:'accepted'|'candidate'|'absent'|'ambiguous',claim?:Claim,excerpt?:DocumentExcerpt) {
    this.db.prepare(`INSERT INTO document_editions(binding,source_version,authority,recorded_at,outcome,claim_id,revision,excerpt)
      VALUES(?,?,?,?,?,?,?,?)`).run(id,position.version,position.authority,at,outcome,claim?.id ?? null,claim?.revision ?? null,
        excerpt?JSON.stringify(excerpt):null)
  }
  documentEdition(id:string,rev:number) {
    const row=this.db.prepare('SELECT outcome,excerpt FROM document_editions WHERE claim_id=? AND revision=?').get(id,rev)
    return row?{documentState:String(row.outcome),excerpt:row.excerpt?JSON.parse(String(row.excerpt)) as DocumentExcerpt:undefined}:undefined
  }

  append(input: Omit<Claim, 'recordedAt'>, receivedAt: number): { claim: Claim, added: boolean } {
    const data = inputSchema.parse(input)
    const recordedAt = time.parse(receivedAt)
    if (data.validTo !== null && data.validTo <= data.validFrom) throw new Error('Empty knowledge validity interval')
    if (data.status !== 'withdrawn' && !data.value.trim()) throw new Error('Missing claim value')
    if (data.status !== 'candidate' && (data.authority === 'inferred' || data.authority === 'assistant_delegated')) {
      throw new Error('Inferences and assistant-authored claims require independent confirmation')
    }
    data.readers = [...new Set(data.readers)].sort()
    // A savepoint also works inside the caller's transaction that schedules reevaluation.
    this.db.exec('SAVEPOINT append_knowledge')
    try {
      const saved = this.persist({ ...data, recordedAt })
      this.db.exec('RELEASE append_knowledge')
      return saved
    } catch (error) {
      this.db.exec('ROLLBACK TO append_knowledge; RELEASE append_knowledge')
      throw error
    }
  }

  private persist(claim: Claim) {
    const recordedAt = claim.recordedAt
    const claimId = `${claim.id}@r${claim.revision}`
    const exactRow = this.db.prepare(`SELECT legacy_claim_json FROM kb_claims WHERE owner=?
      AND json_extract(legacy_claim_json,'$.id')=? AND json_extract(legacy_claim_json,'$.revision')=?`)
      .get(claim.owner, claim.id, claim.revision) as { legacy_claim_json?: string | null } | undefined
    if (exactRow?.legacy_claim_json) {
      const original = JSON.parse(String(exactRow.legacy_claim_json)) as Claim
      if (!isDeepStrictEqual(original, { ...claim, recordedAt: original.recordedAt })) {
        throw new Error('Knowledge revision collision')
      }
      return { added: false, claim: original }
    }
    const kbPrev = this.db.prepare(`
      SELECT claim_id, legacy_claim_json
      FROM kb_claims
      WHERE legacy_claim_json IS NOT NULL AND json_extract(legacy_claim_json, '$.id') = ?
      ORDER BY CAST(json_extract(legacy_claim_json, '$.revision') AS INTEGER) DESC, rowid DESC
      LIMIT 1
    `).get(claim.id) as { claim_id?: string; legacy_claim_json?: string } | undefined
    const head = kbPrev?.legacy_claim_json ? JSON.parse(String(kbPrev.legacy_claim_json)) as Claim : undefined

    if (head) {
      if (head.owner !== claim.owner || head.project !== claim.project || head.subject !== claim.subject) {
        throw new Error('To move a claim, withdraw the source claim and create a new scoped claim')
      }
      if (claim.supersedes !== head.revision || claim.revision <= head.revision || claim.recordedAt < head.recordedAt) {
        throw new Error('Knowledge revision must extend the current head')
      }
    } else if (claim.supersedes !== null) {
      throw new Error('Missing knowledge predecessor')
    }

    const qualifier = claim.subject
    const subjectId = `${claim.project}:${claim.subject}`
    const sourceRef = claim.source.ref
    const isPrivate = claim.readers.every(reader => reader === claim.owner)
    const brain: 'private' | 'work' = isPrivate ? 'private' : 'work'
    const sensitivity = isPrivate ? 'l4' : 'normal'
    const trustTag = claim.authority === 'owner' || claim.authority === 'project_decider'
      ? 'owner_verified'
      : 'repo_declared'
    const kbStatus = claim.status === 'candidate'
      ? 'contested'
      : claim.status === 'withdrawn'
        ? 'retracted'
        : 'active'
    const tsIso = new Date(recordedAt).toISOString()
    const validFromIso = new Date(claim.validFrom).toISOString()
    const supersedesId = kbPrev?.claim_id ?? null

    if (kbPrev?.claim_id && claim.status !== 'candidate' && claim.validFrom <= recordedAt) {
      this.db.prepare(`
        UPDATE kb_claims
        SET status = CASE WHEN status = 'active' THEN 'superseded' ELSE status END,
            t_valid_to = MAX(t_valid_from, MIN(COALESCE(t_valid_to, :at), :at)),
            t_expired_at = COALESCE(t_expired_at, ?)
        WHERE claim_id = ?
      `).run({ at: validFromIso }, tsIso, kbPrev.claim_id)
    }

    this.db.prepare(`
      INSERT INTO kb_claims (
        claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
        cardinality, decay_tier, trust_tag, sensitivity, status, supersedes_id,
        t_valid_from, t_valid_to, t_recorded_at, t_expired_at, source_ref, source_quote, confidence, legacy_claim_json
      ) VALUES (?, ?, ?, ?, 'status_note', ?, ?, 'multi', 'durable_1y', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0.9, ?)
    `).run(
      claimId,
      claim.owner,
      brain,
      subjectId,
      qualifier,
      JSON.stringify(claim.value),
      trustTag,
      sensitivity,
      kbStatus,
      supersedesId,
      validFromIso,
      claim.validTo !== null ? new Date(claim.validTo).toISOString() : null,
      tsIso,
      kbStatus === 'retracted' ? tsIso : null,
      sourceRef,
      claim.value,
      JSON.stringify(claim),
    )

    const srcId = `kbs_${createHash('sha256').update(`${claimId}|${claim.source.ref}|${claim.source.version}|${claim.source.anchor}`).digest('hex').slice(0, 24)}`
    this.db.prepare(`
      INSERT OR IGNORE INTO kb_claim_sources (id, claim_id, source_ref, quote, trust_tag, observed_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(srcId, claimId, `${claim.source.ref}@${claim.source.version}#${claim.source.anchor}`, claim.value, trustTag, tsIso)
    return { added: true, claim }
  }

  revision(owner: string, id: string, asOf: number, revision?: number): Claim | null {
    const row = this.db.prepare(`
      SELECT legacy_claim_json
      FROM kb_claims
      WHERE legacy_claim_json IS NOT NULL
        AND owner = ?
        AND json_extract(legacy_claim_json, '$.id') = ?
        AND CAST(json_extract(legacy_claim_json, '$.recordedAt') AS INTEGER) <= ?
        AND (? IS NULL OR CAST(json_extract(legacy_claim_json, '$.revision') AS INTEGER) = ?)
      ORDER BY CAST(json_extract(legacy_claim_json, '$.revision') AS INTEGER) DESC, rowid DESC
      LIMIT 1
    `).get(owner, id, asOf, revision ?? null, revision ?? null) as { legacy_claim_json?: string } | undefined
    if (row?.legacy_claim_json) {
      return JSON.parse(String(row.legacy_claim_json)) as Claim
    }
    return null
  }

  private projectRevisions(query: Query): Claim[] {
    return this.db.prepare(`
      SELECT legacy_claim_json FROM kb_claims
      WHERE owner=? AND json_extract(legacy_claim_json, '$.project')=? AND json_extract(legacy_claim_json, '$.subject')=?
        AND json_extract(legacy_claim_json, '$.recordedAt')<=?
      ORDER BY json_extract(legacy_claim_json, '$.id'), json_extract(legacy_claim_json, '$.revision')
    `).all(query.owner, query.project, query.subject, time.parse(query.asOf)).map(row => JSON.parse(String(row.legacy_claim_json)) as Claim)
  }

  private queryKbClaims(
    query: { owner: string, reader: string, project: string, subject: string, validAt: number, asOf: number },
    canRead: (claim: Claim) => boolean = () => true,
  ): Claim[] {
    const subjectKey = `${query.project}:${query.subject}`
    const asOfIso = new Date(query.asOf).toISOString()
    const validIso = new Date(query.validAt).toISOString()
    const rows = this.db.prepare(`
      ${KB_CLAIM_WITH_PROVENANCE_SELECT}
      WHERE json_type(c.legacy_claim_json, '$.revision') IS NULL
        AND json_type(c.legacy_claim_json, '$.projectRevisionAlias') IS NULL
        AND c.owner = ?
        AND (c.subject_id = ? OR (c.subject_id = ? AND c.qualifier = ?))
        AND c.t_recorded_at <= :asOf AND c.t_valid_from <= ?
      ORDER BY c.t_recorded_at ASC, c.rowid ASC
    `).all({ asOf: asOfIso }, query.owner, subjectKey, query.subject, query.subject, validIso)

    const visible: Claim[] = []
    for (const row of rows) {
      const current = claimAt(row, asOfIso, validIso)
      if (!current || current.status !== 'active') continue
      const claim: Claim = {
        id: current.claimId,
        revision: 1,
        supersedes: null,
        owner: String(row.owner),
        project: query.project,
        subject: query.subject,
        readers: [current.owner],
        validFrom: Date.parse(current.tValidFrom),
        validTo: current.tValidTo === null ? null : Date.parse(current.tValidTo),
        recordedAt: Date.parse(current.tRecordedAt),
        status: 'accepted',
        source: {
          kind: 'observation',
          ref: current.sourceRef,
          version: current.tRecordedAt,
          anchor: current.claimId,
        },
        authority: current.trustTag === 'owner_verified' ? 'owner' : 'inferred',
        value: typeof current.value === 'string' ? current.value : current.valueJson,
      }
      if (claim.readers.includes(query.reader) && canRead(claim)) {
        visible.push(claim)
      }
    }
    return visible
  }

  detectConflict(
    query: { owner: string, reader: string, project: string, subject: string, validAt: number, asOf: number },
    canRead: (claim: Claim) => boolean = () => true,
  ): readonly Claim[] | null {
    const combined = this.projectRevisions(query)
    if (combined.length > 0) {
      return detectClaimConflict(combined, query, canRead)
    }
    const kb = this.queryKbClaims(query, canRead)
    if (kb.length > 0) {
      return new Set(kb.map(c => c.value)).size > 1 ? kb : null
    }
    return null
  }

  select(query: Query, canRead: (claim: Claim) => boolean = () => true): readonly Claim[] {
    const revisions = this.projectRevisions(query)
    if (revisions.length) return selectClaims(revisions, query, canRead)
    const claims = this.queryKbClaims(query, canRead)
    return new Set(claims.map(c => c.value)).size > 1 ? [] : claims
  }
}
