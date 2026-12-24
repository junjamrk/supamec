import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SourceDeclaration } from '../contracts/plan-to-nine.ts'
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

  ensureBuiltinDeclaration(
    declaration: SourceDeclaration,
    opts: { readonly trusted?: boolean; readonly localOnly?: boolean; readonly enabled?: boolean; readonly nowMs: number
      /** Ticked in the connect form just now. Leaving it blank on a reconnect keeps the switch as it was. */
      readonly choseLocalOnly?: boolean },
  ) {
    const hasTable = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='declared_sources'").get(),
    )
    if (!hasTable) return
    const trusted = opts.trusted ?? declaration.trusted
    const localOnly = opts.localOnly ?? declaration.localOnly
    const enabled = opts.enabled !== false
    this.db.prepare(`
      INSERT OR IGNORE INTO declared_sources (
        owner, source_id, origin, transport, declaration_json, mcp_mapping_json,
        config_json, trusted, local_only, enabled, history_consent_status,
        history_budget_json, sample_verification_json, schedule_updated_at_ms, created_at_ms, updated_at_ms
      ) VALUES (?, ?, 'builtin', 'builtin_connector', ?, NULL, '{}', ?, ?, ?, 'pending', ?, NULL, ?, ?, ?)
    `).run(
      this.owner,
      declaration.id,
      JSON.stringify({ ...declaration, origin: 'builtin', trusted, localOnly }),
      trusted ? 1 : 0,
      localOnly ? 1 : 0,
      enabled ? 1 : 0,
      declaration.initialHistoryBudget ? JSON.stringify(declaration.initialHistoryBudget) : null,
      opts.nowMs,
      opts.nowMs,
      opts.nowMs,
    )
    if (opts.choseLocalOnly) {
      this.db.prepare("UPDATE declared_sources SET local_only = 1, updated_at_ms = ? WHERE owner = ? AND source_id = ? AND origin = 'builtin'")
        .run(opts.nowMs, this.owner, declaration.id)
    }
    if (enabled) {
      this.db.prepare(`
        UPDATE declared_sources
        SET enabled = 1, updated_at_ms = ?
        WHERE owner = ? AND source_id = ? AND origin = 'builtin'
      `).run(opts.nowMs, this.owner, declaration.id)
    }
  }

  disableBuiltinDeclaration(id: string) {
    if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='declared_sources'").get()) {
      this.db.prepare("UPDATE declared_sources SET enabled = 0 WHERE owner = ? AND source_id = ? AND origin = 'builtin'").run(this.owner, id)
    }
  }

  remove(id: string) {
    this.db.prepare("DELETE FROM source_installations WHERE owner=? AND source_id=? AND phase='retiring'").run(this.owner, id)
    this.db.prepare(`DELETE FROM channels WHERE channel_id=? AND pack_id=?
      AND NOT EXISTS (SELECT 1 FROM source_installations WHERE source_id=?)`).run('source.' + id, 'source.' + id, id)
    if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='declared_sources'").get()) {
      this.db.prepare("UPDATE declared_sources SET enabled = 0 WHERE owner = ? AND source_id = ? AND origin = 'builtin'").run(this.owner, id)
    }
    if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='source_items'").get()) {
      this.db.prepare('DELETE FROM source_items WHERE owner = ? AND source_id = ?').run(this.owner, id)
    }
  }
}
