import { specRevisionSql } from '../../storage/migrations/049-delegation-lifecycle.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { AgentSpec } from '../schema.ts'

export interface SpecRevision {
  revision: number
  spec: AgentSpec
}

export function specDefinition(spec: AgentSpec): string {
  const { createdAt, updatedAt, sourcePath, contentSha256, ...definition } = spec
  return JSON.stringify(definition)
}

export class SpecRevisions {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(specRevisionSql)
  }

  latest(owner: string, specId: string): SpecRevision | null {
    const row = this.db.prepare('SELECT revision,snapshot FROM agent_spec_revisions WHERE owner=? AND spec_id=? ORDER BY revision DESC LIMIT 1').get(owner,specId)
    return row ? { revision: Number(row.revision), spec: JSON.parse(String(row.snapshot)) } : null
  }

  record(spec: AgentSpec): number {
    const last = this.latest(spec.owner, spec.specId)
    if (last && specDefinition(last.spec) === specDefinition(spec)) return last.revision
    const revision = (last?.revision ?? 0) + 1
    this.db.prepare('INSERT INTO agent_spec_revisions VALUES(?,?,?,?)').run(spec.owner,spec.specId,revision,JSON.stringify(spec))
    return revision
  }

  pin(sessionId: string, spec: AgentSpec, recovered = false): void {
    const revision = this.record(spec)
    this.db.prepare('INSERT INTO session_spec_pins VALUES(?,?,?,?)').run(sessionId, spec.owner, spec.specId, revision)
    if (recovered) this.db.prepare('INSERT INTO recovered_session_spec_pins VALUES(?)').run(sessionId)
  }

  pinned(sessionId: string): (SpecRevision & { origin: 'recovered' | 'dispatch' }) | null {
    const row = this.db.prepare(`SELECT r.revision,r.snapshot,m.session_id AS recovered FROM session_spec_pins p
      JOIN agent_spec_revisions r USING(owner,spec_id,revision) LEFT JOIN recovered_session_spec_pins m ON m.session_id=p.session_id WHERE p.session_id=?`).get(sessionId)
    return row ? { origin: row.recovered ? 'recovered' : 'dispatch', revision: Number(row.revision), spec: JSON.parse(String(row.snapshot)) } : null
  }

  // Re-granting a name must not revive a session that lost access in between.
  skillsChangedSince({ spec, revision }: SpecRevision): boolean {
    return !!this.db.prepare(`SELECT 1 FROM agent_spec_revisions
      WHERE owner=? AND spec_id=? AND revision>? AND json_extract(snapshot, '$.skills') IS NOT ? LIMIT 1`)
      .get(spec.owner, spec.specId, revision, JSON.stringify(spec.skills) ?? null)
  }

  list(owner: string, specId: string): SpecRevision[] {
    return this.db.prepare('SELECT revision,snapshot FROM agent_spec_revisions WHERE owner=? AND spec_id=? ORDER BY revision DESC')
      .all(owner,specId).map(r => ({ revision: Number(r.revision), spec: JSON.parse(String(r.snapshot)) }))
  }
}
