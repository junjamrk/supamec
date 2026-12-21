import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { registerChannelDb } from '../outbound/intent-store-channels.ts'
import type { Ref } from '../domain.ts'
import { ConnectorSetupError } from './manifest.ts'

export class SourceStore {
  private readonly db: DatabaseSync
  private readonly owner: string

  constructor(db: DatabaseSync, owner: string) {
    this.db = db
    this.owner = owner
  }

  hasInstallations() {
    return Boolean(this.db.prepare('SELECT 1 FROM source_installations WHERE owner=? LIMIT 1').get(this.owner))
  }

  get(id: string) {
    const row = this.db.prepare('SELECT installation, member, phase FROM source_installations WHERE owner=? AND source_id=?')
      .get(this.owner, id)
    return row && { installation: String(row.installation), member: String(row.member), retiring: row.phase === 'retiring' }
  }

  install(id: string, member: Ref, now: number) {
    const prior = this.get(id)
    if (prior) {
      if (prior.member !== member || prior.retiring) throw new ConnectorSetupError(409, 'Disconnect the previous account first')
      return prior.installation
    }
    const installation = randomUUID()
    this.db.prepare(`INSERT INTO source_installations(owner, source_id, installation, member, phase, installed_at)
      VALUES(?, ?, ?, ?, 'active', ?)`).run(this.owner, id, installation, member, now)
    return installation
  }

  retire(id: string) {
    this.db.prepare("UPDATE source_installations SET phase='retiring' WHERE owner=? AND source_id=?").run(this.owner, id)
  }

  register(id: string, name: string) {
    registerChannelDb(this.db, { channelId: 'source.' + id, packId: 'source.' + id, kind: 'im', displayName: name })
  }

  remove(id: string) {
    this.db.prepare("DELETE FROM source_installations WHERE owner=? AND source_id=? AND phase='retiring'").run(this.owner, id)
    this.db.prepare(`DELETE FROM channels WHERE channel_id=? AND pack_id=?
      AND NOT EXISTS (SELECT 1 FROM source_installations WHERE source_id=?)`).run('source.' + id, 'source.' + id, id)
  }
}
