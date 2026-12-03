import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { selectClaims } from './select.ts'
import type { Claim, Query } from './select.ts'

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
}
