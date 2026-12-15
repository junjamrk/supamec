import type { DatabaseSync } from 'node:sqlite'
import type { AgentEffort, AgentSpecEgress } from '../harness/agent-spec.ts'
import type { ProposalRecord } from '../knowledge/signals.ts'

export interface PresenceCurrentUpsertInput {
  owner: string
  frontApp: string
  focus: string
  inMeeting: boolean
  micActive: boolean
  charging: boolean | null
  locked: boolean
  idleSeconds: number
  canNotify: boolean
  source: string
  updatedAt: number
}

export interface DevicePresenceSummaryRow {
  idleSeconds: number
  isCharging: boolean
  updatedAt: number
}

export interface AmbientPolicyRow {
  stream: string
  groupPolicy: string
  botPolicy: string
  updatedAt: number
}

export interface AgentSpecOwnershipRow {
  specId: string
  owner: string
  deletedAt: number | null
}

/**
 * Typed repository encapsulating cross-cutting operational SQLite queries so
 * `core/api/**`, `core/bootstrap/**`, and `core/chief/**` never execute raw SQL.
 */
export class OpsQueriesRepository {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  private hasTable(tableName: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = ?")
      .get(tableName) as { ok?: number } | undefined
    return row?.ok === 1
  }

  private tableColumns(tableName: string): Set<string> {
    if (!this.hasTable(tableName)) return new Set()
    const rows = this.db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string }>
    return new Set(rows.map(r => String(r.name ?? '')).filter(Boolean))
  }

  upsertPresenceCurrent(snap: PresenceCurrentUpsertInput): void {
    if (!this.hasTable('presence_current')) return
    this.db.prepare(`
      INSERT INTO presence_current (
        owner, front_app, focus, in_meeting, mic_active, charging,
        locked, idle_seconds, can_notify, source, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET
        front_app = excluded.front_app,
        focus = excluded.focus,
        in_meeting = excluded.in_meeting,
        mic_active = excluded.mic_active,
        charging = excluded.charging,
        locked = excluded.locked,
        idle_seconds = excluded.idle_seconds,
        can_notify = excluded.can_notify,
        source = excluded.source,
        updated_at = excluded.updated_at
    `).run(
      snap.owner,
      snap.frontApp,
      snap.focus,
      snap.inMeeting ? 1 : 0,
      snap.micActive ? 1 : 0,
      snap.charging === null ? null : (snap.charging ? 1 : 0),
      snap.locked ? 1 : 0,
      snap.idleSeconds,
      snap.canNotify ? 1 : 0,
      snap.source,
      snap.updatedAt,
    )
  }

  readDevicePresence(owner: string): DevicePresenceSummaryRow | null {
    if (!this.hasTable('presence_current')) return null
    const row = this.db
      .prepare('SELECT idle_seconds, charging, updated_at FROM presence_current WHERE owner = ?')
      .get(owner) as { idle_seconds?: number; charging?: number | null; updated_at?: number } | undefined
    if (!row) return null
    return {
      idleSeconds: Number(row.idle_seconds ?? 0),
      isCharging: row.charging === 1,
      updatedAt: Number(row.updated_at ?? 0),
    }
  }

  getLastDreamRunAt(owner: string, layer: string, opts: { brain?: 'work' | 'private' } = {}): number | null {
    if (!this.hasTable('kb_dream_runs')) return null
    const cols = this.tableColumns('kb_dream_runs')
    const brainPattern = opts.brain ? `dream/${opts.brain}/%` : null
    if (cols.has('layer')) {
      const row = this.db.prepare(`
        SELECT created_at FROM kb_dream_runs
        WHERE owner = ?
          AND (
            layer = ?
            OR (layer IS NULL AND diff_summary LIKE ?)
          )
          AND (? IS NULL OR branch_name LIKE ?)
          AND status NOT IN ('failed', 'auto_reverted', 'manual_reverted')
        ORDER BY created_at DESC
        LIMIT 1
      `).get(owner, layer, `%${layer}%`, brainPattern, brainPattern) as { created_at?: number } | undefined
      return row?.created_at != null ? Number(row.created_at) : null
    }
    const row = this.db.prepare(`
      SELECT created_at FROM kb_dream_runs
      WHERE owner = ?
        AND diff_summary LIKE ?
        AND (? IS NULL OR branch_name LIKE ?)
      ORDER BY created_at DESC
      LIMIT 1
    `).get(owner, `%${layer}%`, brainPattern, brainPattern) as { created_at?: number } | undefined
    return row?.created_at != null ? Number(row.created_at) : null
  }

  getLearningProposal(proposalId: string): ProposalRecord | null {
    if (!this.hasTable('learning_proposals')) return null
    const row = this.db
      .prepare('SELECT * FROM learning_proposals WHERE proposal_id = ?')
      .get(proposalId) as Record<string, unknown> | undefined
    return row ? this.mapProposalRow(row) : null
  }

  listLearningProposals(
    owner: string,
    opts: { status?: string; kind?: string; scopeKey?: string } = {},
  ): ProposalRecord[] {
    if (!this.hasTable('learning_proposals')) return []
    const rows = this.db.prepare(`
      SELECT * FROM learning_proposals
      WHERE owner = ?
        AND (? IS NULL OR status = ?)
        AND (? IS NULL OR kind = ?)
        AND (? IS NULL OR scope_key = ?)
      ORDER BY created_at DESC, proposal_id ASC
    `).all(
      owner,
      opts.status ?? null,
      opts.status ?? null,
      opts.kind ?? null,
      opts.kind ?? null,
      opts.scopeKey ?? null,
      opts.scopeKey ?? null,
    ) as Array<Record<string, unknown>>
    return rows.map(r => this.mapProposalRow(r))
  }

  insertLearningProposal(input: {
    proposalId: string
    owner: string
    kind: ProposalRecord['kind']
    scopeKey: string
    payload: Record<string, unknown>
    createdAt: number
  }): ProposalRecord | null {
    if (!this.hasTable('learning_proposals')) return null
    this.db.prepare(`
      INSERT INTO learning_proposals (proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at)
      VALUES (?, ?, ?, ?, ?, 'open', ?, NULL)
    `).run(
      input.proposalId,
      input.owner,
      input.kind,
      input.scopeKey,
      JSON.stringify(input.payload),
      input.createdAt,
    )
    return this.getLearningProposal(input.proposalId)
  }

  listAmbientPolicies(owner: string, stream?: string): AmbientPolicyRow[] {
    if (!this.hasTable('ambient_policies')) return []
    const rows = this.db.prepare(`
      SELECT stream, group_policy, bot_policy, updated_at
      FROM ambient_policies
      WHERE owner = ? AND (? IS NULL OR stream = ?)
      ORDER BY stream ASC
    `).all(owner, stream ?? null, stream ?? null) as Array<Record<string, unknown>>
    return rows.map(r => ({
      stream: String(r.stream),
      groupPolicy: String(r.group_policy),
      botPolicy: String(r.bot_policy),
      updatedAt: Number(r.updated_at),
    }))
  }

  getAgentSpecOwnership(specId: string): AgentSpecOwnershipRow | null {
    if (!this.hasTable('agent_specs')) return null
    const row = this.db
      .prepare('SELECT spec_id, owner, deleted_at FROM agent_specs WHERE spec_id = ?')
      .get(specId) as { spec_id: string; owner: string; deleted_at: number | null } | undefined
    if (!row) return null
    return {
      specId: row.spec_id,
      owner: row.owner,
      deletedAt: row.deleted_at ?? null,
    }
  }

  readAgentSpecV4Fields(specId: string): { effort?: AgentEffort; egress?: AgentSpecEgress } {
    try {
      const cols = this.tableColumns('agent_specs')
      if (!cols.has('effort') && !cols.has('egress_json')) return {}
      const row = this.db
        .prepare('SELECT effort, egress_json FROM agent_specs WHERE spec_id = ?')
        .get(specId) as { effort?: string; egress_json?: string } | undefined
      if (!row) return {}
      let egress: AgentSpecEgress | undefined
      if (typeof row.egress_json === 'string' && row.egress_json.trim() && row.egress_json.trim() !== '{}') {
        try {
          const parsed = JSON.parse(row.egress_json) as { allowedDomains?: string[]; secrets?: string[] }
          egress = {
            allowedDomains: Array.isArray(parsed.allowedDomains) ? parsed.allowedDomains : [],
            secrets: Array.isArray(parsed.secrets) ? parsed.secrets : [],
          }
        } catch {
          egress = undefined
        }
      }
      const effort = (row.effort === 'low' || row.effort === 'medium' || row.effort === 'high' || row.effort === 'max')
        ? row.effort
        : undefined
      return { ...(effort ? { effort } : {}), ...(egress ? { egress } : {}) }
    } catch {
      return {}
    }
  }

  writeAgentSpecV4Fields(
    specId: string,
    effort: AgentEffort | undefined,
    egress: AgentSpecEgress | null | undefined,
  ): void {
    if (effort === undefined && egress === undefined) return
    try {
      const cols = this.tableColumns('agent_specs')
      if (effort !== undefined && cols.has('effort')) {
        this.db.prepare('UPDATE agent_specs SET effort = ? WHERE spec_id = ?').run(effort, specId)
      }
      if (egress !== undefined && cols.has('egress_json')) {
        const json = egress === null ? '{}' : JSON.stringify(egress)
        this.db.prepare('UPDATE agent_specs SET egress_json = ? WHERE spec_id = ?').run(json, specId)
      }
    } catch {
      // ignore if pre-v4 schema
    }
  }

  private mapProposalRow(r: Record<string, unknown>): ProposalRecord {
    return {
      proposalId: String(r.proposal_id),
      owner: String(r.owner),
      kind: String(r.kind) as ProposalRecord['kind'],
      scopeKey: String(r.scope_key),
      payload: JSON.parse(String(r.payload_json ?? '{}')) as Record<string, unknown>,
      status: String(r.status) as ProposalRecord['status'],
      createdAt: Number(r.created_at),
      resolvedAt: r.resolved_at == null ? null : Number(r.resolved_at),
    }
  }
}
