import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { SkillLoader } from '../../skills/loader.ts'
import { isSafeDisclosureRegex } from '../ace-curator.ts'
import type { ClaimsStore } from '../claims-store.ts'
import { SKILL_DISTILL_TOOL_ALLOWLIST, validateDistilledSkillTools } from '../curator/skill-distiller.ts'
import { learnStyleFromCorrection } from '../curator/style-learner.ts'
import { parseDualZonePage, renderDualZonePage } from '../dual-brain.ts'
import type { MemFS } from '../memfs.ts'
import type { BrainKind } from '../trust.ts'
import type {
  EvolutionEventKind,
  EvolutionRuleApiView,
  EvolutionRuleEventRecord,
  EvolutionRuleRecord,
  EvolutionRuleStatus,
  EvolutionSourceKind,
} from './types.ts'

export function normalizeRuleTextForSignature(ruleText: string): string {
  return ruleText
    .trim()
    .replace(/^\[[^\]]+\]\s*/u, '')
    .replace(/^\(\d{4}-\d{2}-\d{2}\)\s*/u, '')
    .replace(/\s+/gu, ' ')
    .toLowerCase()
}

export function computeRuleSignatureKey(sourceKind: EvolutionSourceKind, ruleText: string): string {
  const norm = `${sourceKind}:${normalizeRuleTextForSignature(ruleText)}`
  return `sig_${createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 16)}`
}

export function normalizeImplicitScopeKey(rawScopeKey?: string | null): string {
  const clean = (rawScopeKey ?? '').trim()
  if (!clean || clean.toLowerCase() === 'global' || clean === '*') {
    return 'owner'
  }
  return clean
}

export function toEvolutionRuleApiView(rec: EvolutionRuleRecord): EvolutionRuleApiView {
  const p = rec.payload ?? {}
  const title = typeof p.title === 'string' && p.title.trim()
    ? p.title.trim()
    : (typeof p.skillSlug === 'string' && p.skillSlug.trim()
      ? `/${p.skillSlug.trim()}`
      : rec.ruleText.slice(0, 72))
  const summary = typeof p.summary === 'string' && p.summary.trim()
    ? p.summary.trim()
    : rec.ruleText
  const positiveRate = rec.adoptionCount > 0
    ? Number((rec.positiveCount / rec.adoptionCount).toFixed(4))
    : (rec.status === 'tombstoned' ? 0 : 1)
  return {
    id: rec.ruleId,
    ruleId: rec.ruleId,
    title,
    summary,
    ruleText: rec.ruleText,
    status: rec.status,
    scopeKey: rec.scopeKey,
    sourceKind: rec.sourceKind,
    occurrenceCount: rec.occurrenceCount,
    adoptionCount: rec.adoptionCount,
    positiveCount: rec.positiveCount,
    positiveRate,
    consecutiveFailures: rec.consecutiveFailures,
    distinctScopes: [...rec.distinctScopes],
    tombstonedUntil: rec.tombstonedUntil != null ? new Date(rec.tombstonedUntil).toISOString() : null,
    tombstonedUntilMs: rec.tombstonedUntil,
    regressionCheckedAt: rec.regressionCheckedAt,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    ...(typeof p.skillSlug === 'string' && p.skillSlug.trim() ? { skillSlug: p.skillSlug.trim() } : {}),
    ...(typeof p.skillMarkdown === 'string' && p.skillMarkdown.trim() ? { skillMarkdown: p.skillMarkdown } : {}),
    ...(p.explicit === true ? { explicit: true } : {}),
    ...(p.decisionPolicy === true ? { decisionPolicy: true } : {}),
  }
}

export function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

export function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.map(x => String(x)).filter(Boolean) : []
  } catch {
    return []
  }
}

export function mapRuleRow(row: Record<string, unknown>): EvolutionRuleRecord {
  return {
    ruleId: String(row.rule_id),
    owner: String(row.owner),
    scopeKey: String(row.scope_key),
    sourceKind: String(row.source_kind) as EvolutionSourceKind,
    status: String(row.status) as EvolutionRuleStatus,
    ruleText: String(row.rule_text),
    payload: parseJsonObject(row.payload_json),
    occurrenceCount: Number(row.occurrence_count ?? 1),
    adoptionCount: Number(row.adoption_count ?? 0),
    positiveCount: Number(row.positive_count ?? 0),
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    distinctScopes: parseStringArray(row.distinct_scopes_json),
    tombstonedUntil: row.tombstoned_until == null ? null : Number(row.tombstoned_until),
    regressionCheckedAt: row.regression_checked_at == null ? null : Number(row.regression_checked_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

export function mapEventRow(r: Record<string, unknown>): EvolutionRuleEventRecord {
  return {
    eventId: String(r.event_id),
    ruleId: String(r.rule_id),
    owner: String(r.owner),
    eventKind: String(r.event_kind) as EvolutionEventKind,
    scopeKey: String(r.scope_key),
    fromStatus: r.from_status == null ? null : String(r.from_status),
    toStatus: r.to_status == null ? null : String(r.to_status),
    detail: parseJsonObject(r.detail_json),
    createdAt: Number(r.created_at),
  }
}

export function collectVerifiedScopesAcrossSiblings(
  db: DatabaseSync,
  existing: EvolutionRuleRecord,
  opScope: string,
): { distinctScopes: string[]; verifiedScopes: string[] } {
  const distinctScopes = existing.distinctScopes.includes(opScope) || opScope === 'global'
    ? [...existing.distinctScopes]
    : [...existing.distinctScopes, opScope]
  const verifiedSet = new Set<string>(
    Array.isArray(existing.payload.verifiedScopes) ? existing.payload.verifiedScopes.map(String) : [],
  )
  if (opScope !== 'global' && opScope !== 'owner') verifiedSet.add(opScope)
  else if (opScope === 'owner' && verifiedSet.size === 0) verifiedSet.add('owner')

  const sigKey = typeof existing.payload.signatureKey === 'string'
    ? existing.payload.signatureKey
    : computeRuleSignatureKey(existing.sourceKind, existing.ruleText)
  const siblingRows = db.prepare(`
    SELECT * FROM evolution_rules WHERE owner = ? AND source_kind = ? AND status != 'tombstoned'
  `).all(existing.owner, existing.sourceKind) as Array<Record<string, unknown>>
  for (const sr of siblingRows) {
    const sRec = mapRuleRow(sr)
    const sSig = typeof sRec.payload.signatureKey === 'string'
      ? sRec.payload.signatureKey
      : computeRuleSignatureKey(sRec.sourceKind, sRec.ruleText)
    if (sSig === sigKey && Array.isArray(sRec.payload.verifiedScopes)) {
      for (const vs of sRec.payload.verifiedScopes) {
        if (typeof vs === 'string' && vs && vs !== 'global') verifiedSet.add(vs)
      }
      for (const ds of sRec.distinctScopes) {
        if (ds && ds !== 'global' && !distinctScopes.includes(ds)) distinctScopes.push(ds)
      }
    }
  }
  return { distinctScopes, verifiedScopes: [...verifiedSet] }
}

export function removeStyleRuleFromMemfs(memfs: MemFS, ruleId: string, ruleText: string, nowMs: number): void {
  const targetNorm = normalizeRuleTextForSignature(ruleText)
  if (!targetNorm) return
  for (const brain of ['private', 'work'] as const satisfies readonly BrainKind[]) {
    try {
      const existing = memfs.readFile(brain, 'system/style-playbook.md')
      if (!existing || !existing.trim()) continue
      const parsed = parseDualZonePage(existing, { slug: 'system/style-playbook', brain, mtimeMs: nowMs })
      const lines = parsed.compiledTruth ? parsed.compiledTruth.split(/\r?\n/u) : []
      let removed = false
      const kept = lines.filter((line) => {
        const trimmed = line.trim()
        if (!trimmed.startsWith('- ')) return true
        const withoutDate = trimmed.replace(/^-\s+(?:\(\d{4}-\d{2}-\d{2}\)\s*)?/u, '')
        const withoutTags = withoutDate.replace(/^(?:\[[^\]]+\]\s*)+/u, '')
        if (normalizeRuleTextForSignature(withoutDate) === targetNorm || normalizeRuleTextForSignature(withoutTags) === targetNorm) {
          removed = true
          return false
        }
        return true
      })
      if (!removed) continue
      const updatedDoc = renderDualZonePage({
        slug: 'system/style-playbook',
        title: parsed.title || 'Style Playbook',
        brain,
        trustTag: parsed.trustTag ?? 'agent_dreamed',
        sensitivity: parsed.sensitivity ?? 'normal',
        sourceRef: parsed.sourceRef ?? 'style:undo',
        updatedAtIso: new Date(nowMs).toISOString(),
        compiledTruth: kept.join('\n').trim() || '_No compiled truth yet._',
        timeline: parsed.timeline ?? '',
        wikilinks: parsed.wikilinks ?? [],
        extraFrontmatter: parsed.frontmatter,
      })
      memfs.writeAndCommit({
        brain,
        relPath: 'system/style-playbook.md',
        content: updatedDoc,
        writer: 'owner',
        commitMessage: `style(undo): remove ${ruleId} from ${brain} style-playbook`,
      })
    } catch { /* non-fatal */ }
  }
}

export interface EvolutionSideEffectDeps {
  db: DatabaseSync
  memfs?: MemFS
  claimsStore?: ClaimsStore
  skillLoader?: Pick<SkillLoader, 'reload'>
  skillsDir?: string
  nowMs?: () => number
}

export function applyEvolutionRuleSideEffects(
  deps: EvolutionSideEffectDeps,
  rule: EvolutionRuleRecord,
  nowMs: number,
): void {
  const p = rule.payload
  if (rule.sourceKind === 'style_rule' && deps.memfs) {
    try {
      learnStyleFromCorrection({
        owner: rule.owner,
        kind: 'verbal_correction',
        scopeKey: rule.scopeKey,
        correctionText: rule.ruleText,
        memfs: deps.memfs,
        nowMs,
      })
    } catch { /* non-fatal */ }
  }
  if (rule.sourceKind === 'disclosure_rule') {
    const pattern = typeof p.pattern === 'string' && p.pattern.trim() ? p.pattern.trim() : undefined
    if (pattern && isSafeDisclosureRegex(pattern) && deps.claimsStore) {
      try {
        deps.claimsStore.upsertDisclosureRule({
          owner: rule.owner,
          scopeKey: rule.scopeKey,
          pattern,
          label: typeof p.title === 'string' ? p.title : 'evolution_disclosure',
          action: p.action === 'redact' ? 'redact' : 'hard_block',
          createdAt: new Date(nowMs).toISOString(),
        })
      } catch { /* non-fatal */ }
    }
  }
  if (rule.sourceKind === 'skill_candidate') {
    const slug = typeof p.skillSlug === 'string' ? p.skillSlug.trim() : ''
    const candPath = typeof p.candidatePath === 'string' ? p.candidatePath.trim() : ''
    const targetPath = typeof p.targetPath === 'string'
      ? p.targetPath.trim()
      : (deps.skillsDir && slug ? join(deps.skillsDir, slug, 'SKILL.md') : '')
    if (slug && targetPath && (rule.status === 'active' || rule.status === 'owner_locked')) {
      const raw = typeof p.skillMarkdown === 'string' && p.skillMarkdown.trim()
        ? p.skillMarkdown
        : (candPath && existsSync(candPath) ? readFileSync(candPath, 'utf8') : '')
      if (raw && validateDistilledSkillTools(raw, SKILL_DISTILL_TOOL_ALLOWLIST).allowed) {
        try {
          mkdirSync(dirname(targetPath), { recursive: true })
          writeFileSync(targetPath, raw.replace(/^status:\s*candidate$/mu, 'status: active'), 'utf8')
          void Promise.resolve(deps.skillLoader?.reload()).catch(() => {})
        } catch { /* non-fatal */ }
      }
    }
  }
}

export function revertEvolutionRuleSideEffects(
  deps: EvolutionSideEffectDeps,
  rule: EvolutionRuleRecord,
  nowMs = deps.nowMs?.() ?? Date.now(),
): void {
  const p = rule.payload
  if (rule.sourceKind === 'style_rule' && deps.memfs) {
    removeStyleRuleFromMemfs(deps.memfs, rule.ruleId, rule.ruleText, nowMs)
  }
  if (rule.sourceKind === 'skill_candidate') {
    const slug = typeof p.skillSlug === 'string' ? p.skillSlug.trim() : ''
    const targetPath = typeof p.targetPath === 'string'
      ? p.targetPath.trim()
      : (deps.skillsDir && slug ? join(deps.skillsDir, slug, 'SKILL.md') : '')
    if (targetPath && existsSync(targetPath)) {
      try {
        rmSync(targetPath, { force: true })
        void Promise.resolve(deps.skillLoader?.reload()).catch(() => {})
      } catch { /* non-fatal */ }
    }
  }
  if (rule.sourceKind === 'disclosure_rule' && typeof p.pattern === 'string' && p.pattern.trim()) {
    try {
      if (deps.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='disclosure_rules'").get()) {
        deps.db.prepare('DELETE FROM disclosure_rules WHERE owner = ? AND scope_key = ? AND pattern = ?')
          .run(rule.owner, rule.scopeKey, p.pattern.trim())
      }
    } catch { /* non-fatal */ }
  }
}
