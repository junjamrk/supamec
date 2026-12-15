import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { Claim } from '../../knowledge/select.ts'

/** Fold every project edition and its citations into the canonical store inside migration 050's transaction. */
export function migrateProjectClaims(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='knowledge_claims'").get()) return
  const rows = db.prepare('SELECT * FROM knowledge_claims ORDER BY id,revision').all()
  const existing = db.prepare(`SELECT claim_id, legacy_claim_json FROM kb_claims WHERE owner=?
    AND json_extract(legacy_claim_json,'$.id')=? AND json_extract(legacy_claim_json,'$.revision')=?`)
  const lookupId = db.prepare('SELECT 1 FROM kb_claims WHERE claim_id=?')
  const insert = db.prepare(`INSERT INTO kb_claims (claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
    cardinality,decay_tier,trust_tag,sensitivity,status,supersedes_id,t_valid_from,t_valid_to,t_recorded_at,t_expired_at,
    source_ref,source_quote,confidence,legacy_claim_json)
    VALUES(?,?,?,?,'status_note',?,?,'multi','durable_1y',?,?,?,?,?,?,?,?,?,?,?,?)`)
  // Early routers separately projected the latest revision without its reader list.
  const sealProjection = db.prepare(`UPDATE kb_claims SET brain='private',sensitivity='l4',
    status=CASE WHEN status IN ('active','contested') THEN 'superseded' ELSE status END,
    t_expired_at=COALESCE(t_expired_at,?),legacy_claim_json=json_object('projectRevisionAlias',?)
    WHERE owner=? AND subject_id=? AND predicate='decision' AND qualifier=? AND value_json=?
    AND source_ref=? AND source_quote IS NULL AND t_recorded_at=? AND t_valid_from=? AND legacy_claim_json IS NULL`)
  const sources = db.prepare('SELECT ref,source_version,anchor FROM claim_sources WHERE claim_id=? AND revision=?')
  const saveSource = db.prepare(`INSERT OR IGNORE INTO kb_claim_sources(id,claim_id,source_ref,quote,trust_tag,observed_at)
    VALUES(?,?,?,?,?,?)`)
  const close = db.prepare(`UPDATE kb_claims SET status='superseded',t_expired_at=COALESCE(t_expired_at,?)
    WHERE owner=? AND claim_id=? AND status='active'`)
  for (const row of rows) {
    const owner = String(row.owner), id = String(row.id), revision = Number(row.revision)
    const recorded = new Date(Number(row.recorded_at)).toISOString()
    let data: Partial<Claim> | null = null
    try { data = JSON.parse(String(row.data)) as Partial<Claim> } catch { /* Keep malformed historical data sealed. */ }
    const valid = Boolean(data && data.owner === owner && data.id === id && data.project === row.project &&
      data.subject === row.subject && data.revision === revision && data.recordedAt === Number(row.recorded_at) &&
      Number.isSafeInteger(data.validFrom) && (data.validTo === null || Number.isSafeInteger(data.validTo)) &&
      Array.isArray(data.readers) && data.readers.every(reader => typeof reader === 'string') &&
      ['accepted','candidate','withdrawn'].includes(String(data.status)) &&
      ['owner','project_decider','inferred','assistant_delegated'].includes(String(data.authority)) &&
      typeof data.value === 'string' && data.source?.ref && data.source.version && data.source.anchor)
    const claim = valid ? data as Claim : null
    const found = existing.get(owner, id, revision)
    if (found && !isDeepStrictEqual(JSON.parse(String(found.legacy_claim_json)), data)) {
      throw new Error(`Project claim revision collision during migration: ${id}@r${revision}`)
    }
    let claimId = found ? String(found.claim_id) : `${id}@r${revision}`
    if (!found && lookupId.get(claimId)) {
      claimId = 'project_' + createHash('sha256').update(JSON.stringify([owner,id,revision])).digest('hex')
    }
    const previous = claim?.supersedes != null ? existing.get(owner, id, claim.supersedes) : undefined
    const trust = !claim ? 'third_party_untrusted' : ['owner','project_decider'].includes(claim.authority) ? 'owner_verified' : 'repo_declared'
    if (!found) {
      const privateScope = !claim || claim.readers.every(reader => reader === owner)
      const status = !claim ? 'expired' : claim.status === 'withdrawn' ? 'retracted' : claim.status === 'candidate' ? 'contested' : 'active'
      const metadata = claim ? String(row.data) : JSON.stringify({ sealedProjectRevision: {
        id, revision, owner, project: row.project, subject: row.subject, recordedAt: row.recorded_at, data: row.data,
      } })
      insert.run(claimId, owner, privateScope ? 'private' : 'work', `${row.project}:${row.subject}`, String(row.subject),
        JSON.stringify(claim?.value ?? ''), trust, privateScope ? 'l4' : 'normal', status, previous?.claim_id ?? null,
        claim ? new Date(claim.validFrom).toISOString() : recorded, claim?.validTo != null ? new Date(claim.validTo).toISOString() : null,
        recorded, status === 'expired' || status === 'retracted' ? recorded : null,
        claim?.source.ref ?? 'migration:sealed-project-revision', claim?.value ?? '', claim ? 0.9 : 0, metadata)
    }
    if (previous && claim && claim.status !== 'candidate' && claim.validFrom <= claim.recordedAt) {
      close.run(recorded, owner, previous.claim_id!)
    }
    if (claim?.status === 'accepted') {
      sealProjection.run(recorded, claimId, owner, claim.project, claim.subject, JSON.stringify(claim.value),
        claim.source.ref, recorded, new Date(claim.validFrom).toISOString())
    }
    const evidence = sources.all(id, revision)
    if (claim) evidence.push({ ref: claim.source.ref, source_version: claim.source.version, anchor: claim.source.anchor })
    for (const source of evidence) {
      const key = `${claimId}|${source.ref}|${source.source_version}|${source.anchor}`
      const sourceId = 'kbs_' + createHash('sha256').update(key).digest('hex').slice(0, 24)
      saveSource.run(sourceId, claimId, `${source.ref}@${source.source_version}#${source.anchor}`, claim?.value ?? '', trust, recorded)
    }
  }
  db.exec('DROP TABLE claim_sources; DROP TABLE knowledge_claims')
}
