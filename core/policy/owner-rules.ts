import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { OwnerPlaintextRule } from '../contracts/plan-to-nine.ts'
import { ensureUnifiedMattersReviewerSchema } from '../storage/migrations/099-unified-matters-reviewer.ts'

export interface AddOwnerRuleInput {
  readonly ruleId?: string
  readonly owner: string
  readonly text: string
  readonly scope: OwnerPlaintextRule['scope']
  readonly targetId?: string
  readonly nowMs?: number
}

/**
 * D5: Readable 1-sentence owner rules persisted cleanly and passed verbatim into
 * typed rubric judgments and the Independent Out-of-Band Action Reviewer (`D4`).
 */
export class OwnerRulesStore {
  private readonly db: DatabaseSync
  private readonly nowMs: () => number

  constructor(db: DatabaseSync, opts: { nowMs?: () => number } = {}) {
    this.db = db
    this.nowMs = opts.nowMs ?? (() => Date.now())
    ensureUnifiedMattersReviewerSchema(this.db)
  }

  addRule(input: AddOwnerRuleInput): OwnerPlaintextRule {
    const cleanText = input.text.trim().replace(/\s+/gu, ' ')
    if (!cleanText || cleanText.length > 400) {
      throw new Error('Owner rule text must be between 1 and 400 characters')
    }
    if (input.scope !== 'global' && !input.targetId?.trim()) {
      throw new Error(`Scope '${input.scope}' requires a targetId`)
    }
    const ruleId = input.ruleId?.trim() || `orule_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const now = input.nowMs ?? this.nowMs()
    const targetId = input.scope === 'global' ? null : input.targetId!.trim()

    // Security blocker #1: Reject cross-owner rule_id collisions before mutation!
    const foreign = this.db.prepare(
      'SELECT owner FROM owner_plaintext_rules WHERE rule_id = ? AND owner <> ? LIMIT 1',
    ).get(ruleId, input.owner) as { owner?: string } | undefined
    if (foreign) {
      throw new Error(`Cross-owner rule_id collision: ${ruleId}`)
    }

    this.db.prepare(`
      INSERT INTO owner_plaintext_rules (rule_id, owner, text, scope, target_id, active, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(owner, rule_id) DO UPDATE SET
        text = excluded.text,
        scope = excluded.scope,
        target_id = excluded.target_id,
        active = 1,
        updated_at_ms = excluded.updated_at_ms
    `).run(ruleId, input.owner, cleanText, input.scope, targetId, now, now)

    return {
      ruleId,
      text: cleanText,
      scope: input.scope,
      ...(targetId ? { targetId } : {}),
    }
  }

  removeRule(owner: string, ruleId: string, nowMs = this.nowMs()): boolean {
    const res = this.db.prepare(
      'UPDATE owner_plaintext_rules SET active = 0, updated_at_ms = ? WHERE owner = ? AND rule_id = ? AND active = 1',
    ).run(nowMs, owner, ruleId)
    return Number(res.changes ?? 0) > 0
  }

  listRules(
    owner: string,
    filter: { readonly sessionId?: string; readonly sourceId?: string; readonly includeInactive?: boolean } = {},
  ): readonly OwnerPlaintextRule[] {
    const clauses = ['owner = ?']
    const params: SQLInputValue[] = [owner]
    if (!filter.includeInactive) clauses.push('active = 1')

    if (filter.sessionId || filter.sourceId) {
      const scopeBranches = ["scope = 'global'"]
      if (filter.sessionId) {
        scopeBranches.push("(scope = 'session' AND target_id = ?)")
        params.push(filter.sessionId)
      }
      if (filter.sourceId) {
        scopeBranches.push("(scope = 'source' AND target_id = ?)")
        params.push(filter.sourceId)
      }
      clauses.push(`(${scopeBranches.join(' OR ')})`)
    }

    const rows = this.db.prepare(`
      SELECT rule_id, text, scope, target_id
      FROM owner_plaintext_rules
      WHERE ${clauses.join(' AND ')}
      ORDER BY CASE scope WHEN 'session' THEN 0 WHEN 'source' THEN 1 ELSE 2 END, created_at_ms ASC
    `).all(...params) as Array<Record<string, unknown>>

    return rows.map(r => ({
      ruleId: String(r.rule_id),
      text: String(r.text),
      scope: String(r.scope) as OwnerPlaintextRule['scope'],
      ...(r.target_id != null ? { targetId: String(r.target_id) } : {}),
    }))
  }
}

export function formatOwnerRulesForPrompt(rules: readonly OwnerPlaintextRule[] | undefined): string {
  if (!rules?.length) return ''
  return rules
    .map(r => `[${r.ruleId}] (${r.scope}${r.targetId ? `:${r.targetId}` : ''}) ${r.text}`)
    .join('\n')
}
