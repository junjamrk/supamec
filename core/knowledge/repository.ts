import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { detectClaimConflict, selectClaims } from './select.ts'
import type { Claim, Query } from './select.ts'
import type { DocumentAuthority, DocumentPosition } from './project-document.ts'
import type { DocumentExcerpt } from './markdown-agreement.ts'

export const knowledgeMigration = {
  id: '008-knowledge', dependsOn: ['001-core'], sql: `
    CREATE TABLE knowledge_claims (
      id TEXT NOT NULL, revision INTEGER NOT NULL, owner TEXT NOT NULL, project TEXT NOT NULL,
      subject TEXT NOT NULL, recorded_at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (id, revision)
    );
    CREATE INDEX knowledge_scope ON knowledge_claims(owner, project, subject, recorded_at);
    CREATE TABLE claim_sources (
      claim_id TEXT NOT NULL, revision INTEGER NOT NULL, ref TEXT NOT NULL, source_version TEXT NOT NULL,
      anchor TEXT NOT NULL, PRIMARY KEY (claim_id, revision, ref, source_version, anchor),
      FOREIGN KEY (claim_id, revision) REFERENCES knowledge_claims(id, revision)
    );`,
}

const key = z.string().trim().min(1)
const time = z.number().int().safe()
const inputSchema = z.object({
  id: key, revision: z.number().int().positive().safe(), supersedes: z.number().int().positive().safe().nullable(),
  owner: key, project: key, subject: key, readers: z.array(key), validFrom: time, validTo: time.nullable(),
  status: z.enum(['accepted', 'candidate', 'withdrawn']), value: z.string(),
  authority: z.enum(['project_decider', 'owner', 'inferred', 'assistant_delegated']),
  source: z.object({ kind: z.enum(['document', 'message', 'observation']), ref: key, version: key, anchor: key }).strict(),
}).strict()

/** Called by verified source adapters and the owner's correction flow. The host supplies the receipt clock. */
export class KnowledgeRepository {
  private db: DatabaseSync
  constructor(db: DatabaseSync) { this.db = db }

  has(id:string) {
    return !!this.db.prepare('SELECT 1 FROM knowledge_claims WHERE id=? LIMIT 1').get(id)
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
    const exact = this.db.prepare('SELECT data FROM knowledge_claims WHERE id=? AND revision=?').get(claim.id, claim.revision)
    if (exact) {
      const original = JSON.parse(String(exact.data)) as Claim
      if (!isDeepStrictEqual(original, { ...claim, recordedAt: original.recordedAt })) throw new Error('Knowledge revision collision')
      return { added: false, claim: original }
    }
    const previous = this.db.prepare('SELECT data FROM knowledge_claims WHERE id=? ORDER BY revision DESC LIMIT 1').get(claim.id)
    const head = previous ? JSON.parse(String(previous.data)) as Claim : undefined
    if (head) {
      if (head.owner !== claim.owner || head.project !== claim.project || head.subject !== claim.subject) {
        throw new Error('To move a claim, withdraw the source claim and create a new scoped claim')
      }
      if (claim.supersedes !== head.revision || claim.revision <= head.revision || claim.recordedAt < head.recordedAt) {
        throw new Error('Knowledge revision must extend the current head')
      }
    } else if (claim.supersedes !== null) throw new Error('Missing knowledge predecessor')
    this.db.prepare('INSERT INTO knowledge_claims (id,revision,owner,project,subject,recorded_at,data) VALUES (?,?,?,?,?,?,?)')
      .run(claim.id, claim.revision, claim.owner, claim.project, claim.subject, claim.recordedAt, JSON.stringify(claim))
    this.db.prepare('INSERT INTO claim_sources (claim_id,revision,ref,source_version,anchor) VALUES (?,?,?,?,?)')
      .run(claim.id, claim.revision, claim.source.ref, claim.source.version, claim.source.anchor)
    return { added: true, claim }
  }

  revision(owner: string, id: string, asOf: number, revision?: number): Claim | null {
    const row = this.db.prepare(`SELECT data FROM knowledge_claims WHERE owner=? AND id=? AND recorded_at<=?
      AND (? IS NULL OR revision=?) ORDER BY revision DESC LIMIT 1`).get(owner, id, asOf, revision ?? null, revision ?? null)
    return row ? JSON.parse(String(row.data)) as Claim : null
  }

  select(query: Query, canRead?: (claim: Claim) => boolean): readonly Claim[] {
    const rows = this.db.prepare(`SELECT data FROM knowledge_claims WHERE owner=? AND project=? AND subject=? AND recorded_at<=?
      ORDER BY id,revision`).all(query.owner, query.project, query.subject, time.parse(query.asOf))
    return selectClaims(rows.map(row => JSON.parse(String(row.data)) as Claim), query, canRead)
  }

  detectConflict(query: Query, canRead?: (claim: Claim) => boolean): readonly Claim[] | null {
    const rows = this.db.prepare(`SELECT data FROM knowledge_claims WHERE owner=? AND project=? AND subject=? AND recorded_at<=?
      ORDER BY id,revision`).all(query.owner, query.project, query.subject, time.parse(query.asOf))
    return detectClaimConflict(rows.map(row => JSON.parse(String(row.data)) as Claim), query, canRead)
  }
}
