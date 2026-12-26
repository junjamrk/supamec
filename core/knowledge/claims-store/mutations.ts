import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ClaimStatus, KbClaimRecord } from '../claims-schema.ts'
import { containsSecret } from '../ingest/document.ts'
import { detectL4OrSecretLeak } from '../memfs-guards.ts'
import { normalizeTrustTag, type BrainKind, type TrustTag } from '../trust.ts'
import {
  canonicalClaimTombstoneToken,
  escapeSqlLike,
  getClaimDb,
  isMemoryPausedInDb,
  listSlotClaimsDb,
} from './reconcile.ts'

/** What a forget records for a message that a forgotten claim cites. Upkeep does not read that message again. */
export const forgottenSourceToken = (eventId: string) => `source:${eventId}`

export function citedMessages(db: DatabaseSync, claimIds: readonly string[]): string[] {
  return db.prepare(`SELECT id FROM events WHERE id IN (
    SELECT source_ref FROM kb_claims WHERE claim_id IN (SELECT value FROM json_each(:ids))
    UNION SELECT source_ref FROM kb_claim_sources WHERE claim_id IN (SELECT value FROM json_each(:ids)))`)
    .all({ ids: JSON.stringify(claimIds) }).map(row => String(row.id))
}

export function isContentOrSlugTombstoned(
  db: DatabaseSync,
  owner: string,
  brain: BrainKind,
  target: { slug?: string; documentId?: string; text?: string; nowIso?: string },
): boolean {
  try {
    const hasTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'memory_forget_tombstones'").get(),
    )
    if (!hasTable) return false
    const nowIso = target.nowIso ?? new Date().toISOString()
    const rows = db.prepare(`
      SELECT normalized_token, brains_json
      FROM memory_forget_tombstones
      WHERE owner = ? AND readd_blocked_until > ?
    `).all(owner, nowIso) as Array<{ normalized_token?: string; brains_json?: string }>
    if (rows.length === 0) return false
    const slugKey = target.slug?.trim().toLowerCase()
    const docKey = target.documentId?.trim().toLowerCase()
    const hay = `${target.slug ?? ''}\n${target.text ?? ''}`.toLowerCase()
    for (const r of rows) {
      const tok = String(r.normalized_token ?? '').trim().toLowerCase()
      if (!tok) continue
      let brains: string[] = ['work', 'private']
      try {
        const parsed = JSON.parse(String(r.brains_json ?? '["work","private"]')) as unknown
        if (Array.isArray(parsed)) brains = parsed.map(String)
      } catch { /* default both */ }
      if (!brains.includes(brain)) continue
      if (tok.startsWith('slug:')) {
        if (slugKey && slugKey === tok.slice('slug:'.length)) return true
        continue
      }
      if (tok.startsWith('source:')) continue
      if (tok.startsWith('doc:')) {
        if (docKey && docKey === tok.slice('doc:'.length)) return true
        continue
      }
      if (tok.startsWith('claim:')) {
        const valPart = tok.split('\0')[3] ?? ''
        if (valPart.length >= 3 && hay.includes(valPart)) return true
        continue
      }
      if (hay.includes(tok)) return true
    }
    return false
  } catch {
    return false
  }
}

export function inspectForgetTargetClaimsInDb(
  db: DatabaseSync,
  owner: string,
  targetQueryOrId: string,
  opts: { brains?: readonly BrainKind[]; claimId?: string } = {},
): Array<{ claimId: string; brain: BrainKind; subjectId: string; factToken: string }> {
  const clean = targetQueryOrId.trim()
  const lower = clean.toLowerCase()
  if (!clean && !opts.claimId) return []
  const allowedBrains = opts.brains && opts.brains.length > 0 ? opts.brains : (['work', 'private'] as const)
  const brainPh = allowedBrains.map(() => '?').join(', ')
  const pat = `%${escapeSqlLike(lower)}%`
  const rows = opts.claimId
    ? (db.prepare(
        `SELECT claim_id, brain, subject_id, predicate, qualifier, value_json
         FROM kb_claims WHERE owner = ? AND claim_id = ? AND brain IN (${brainPh})`,
      ).all(owner, opts.claimId, ...allowedBrains) as Array<Record<string, unknown>>)
    : (db.prepare(`
        SELECT claim_id, brain, subject_id, predicate, qualifier, value_json
        FROM kb_claims
        WHERE owner = ?
          AND brain IN (${brainPh})
          AND (
            claim_id = ?
            OR lower(subject_id) LIKE ? ESCAPE '\\'
            OR lower(qualifier) LIKE ? ESCAPE '\\'
            OR lower(CASE WHEN json_valid(value_json) AND json_type(value_json) = 'text' THEN json_extract(value_json, '$') ELSE value_json END) LIKE ? ESCAPE '\\'
          )
      `).all(owner, ...allowedBrains, clean, pat, pat, pat) as Array<Record<string, unknown>>)
  return rows.map((r) => {
    let parsedVal: unknown = String(r.value_json ?? '')
    try { parsedVal = JSON.parse(String(r.value_json ?? '""')) } catch { /* raw string */ }
    const valueText = typeof parsedVal === 'string' ? parsedVal.trim() : JSON.stringify(parsedVal)
    return {
      claimId: String(r.claim_id),
      brain: String(r.brain) as BrainKind,
      subjectId: String(r.subject_id),
      valueText,
      factToken: canonicalClaimTombstoneToken(
        String(r.subject_id),
        String(r.predicate),
        String(r.qualifier ?? ''),
        parsedVal,
      ),
    }
  })
}

export function cascadingForgetClaimsInDb(params: {
  db: DatabaseSync
  nowMs: () => number
  withSavepoint: <T>(work: () => T) => T
  recordBlockedEdgeTombstone: (owner: string, nodeA: string, nodeB: string, opts: { reason?: string; nowMs?: number }) => boolean
  notifyChanged: (brain?: BrainKind) => void
  owner: string
  targetQueryOrId: string
  opts?: { brains?: readonly BrainKind[]; claimId?: string; nowMs?: number }
}): { purgedClaimIds: string[]; touchedBrains: BrainKind[]; touchedSubjects: string[]; forgottenFactTokens: string[] } {
  const { db, nowMs, withSavepoint, recordBlockedEdgeTombstone, notifyChanged, owner, targetQueryOrId, opts = {} } = params
  const matched = inspectForgetTargetClaimsInDb(db, owner, targetQueryOrId, opts)
  if (matched.length === 0) {
    return { purgedClaimIds: [], touchedBrains: [], touchedSubjects: [], forgottenFactTokens: [] }
  }
  const lower = targetQueryOrId.trim().toLowerCase()
  const now = opts.nowMs ?? nowMs()
  return withSavepoint(() => {
    const purgedClaimIds: string[] = []
    const brainsSet = new Set<BrainKind>()
    const subjectsSet = new Set<string>()
    const factTokens = new Set<string>()
    for (const m of matched) {
      purgedClaimIds.push(m.claimId)
      brainsSet.add(m.brain)
      subjectsSet.add(m.subjectId)
      factTokens.add(m.factToken)
      if (lower && !opts.claimId) {
        recordBlockedEdgeTombstone(owner, m.subjectId, lower, { reason: 'owner_cascading_forget', nowMs: now })
      }
    }
    const ph = purgedClaimIds.map(() => '?').join(', ')
    db.prepare(`UPDATE kb_claims SET supersedes_id = NULL WHERE owner = ? AND supersedes_id IN (${ph})`).run(owner, ...purgedClaimIds)
    db.prepare(`DELETE FROM kb_claim_sources WHERE claim_id IN (${ph})`).run(...purgedClaimIds)
    db.prepare(`DELETE FROM kb_claims WHERE owner = ? AND claim_id IN (${ph})`).run(owner, ...purgedClaimIds)
    for (const b of brainsSet) notifyChanged(b)
    return {
      purgedClaimIds,
      touchedBrains: [...brainsSet],
      touchedSubjects: [...subjectsSet],
      forgottenFactTokens: [...factTokens],
    }
  })
}

export function updateClaimInDb(params: {
  db: DatabaseSync
  nowMs: () => number
  withSavepoint: <T>(work: () => T) => T
  retractClaim: (owner: string, claimId: string) => KbClaimRecord | null
  notifyChanged: (brain?: BrainKind) => void
  owner: string
  claimId: string
  patch: {
    value?: unknown
    qualifier?: string
    status?: ClaimStatus
    confidence?: number
    trustTag?: TrustTag
  }
}): KbClaimRecord | null {
  const { db, nowMs, withSavepoint, retractClaim, notifyChanged, owner, claimId, patch } = params
  if (isMemoryPausedInDb(db, owner)) throw new Error('Memory is paused by owner')
  const hasField = patch.value !== undefined
    || patch.qualifier !== undefined
    || patch.status !== undefined
    || patch.confidence !== undefined
    || patch.trustTag !== undefined
  if (!hasField) throw new Error('Claim patch must specify at least one field')

  const existing = getClaimDb(db, owner, claimId)
  if (!existing) return null

  if (patch.status === 'retracted') {
    return retractClaim(owner, claimId)
  }

  if (existing.status === 'superseded' || existing.status === 'retracted' || existing.status === 'expired') {
    throw new Error(`Cannot edit non-active claim '${claimId}' in status '${existing.status}'`)
  }

  const rawLegacyRow = db.prepare('SELECT legacy_claim_json FROM kb_claims WHERE owner = ? AND claim_id = ?').get(owner, claimId) as { legacy_claim_json?: string | null } | undefined
  const preservedLegacyJson = rawLegacyRow?.legacy_claim_json ?? null

  const candidateVal = patch.value !== undefined ? patch.value : existing.value
  const nextQualifier = patch.qualifier !== undefined ? patch.qualifier.trim() : existing.qualifier
  const checkText = `${nextQualifier}\n${typeof candidateVal === 'string' ? candidateVal : JSON.stringify(candidateVal)}`
  if (existing.brain === 'work' && (containsSecret(checkText) || detectL4OrSecretLeak(checkText).leaked)) {
    throw new Error('Loophole 6 blocked: work-brain claim cannot contain secrets or L4 data')
  }

  const nextConfidence = patch.confidence !== undefined
    ? Math.max(0, Math.min(1, patch.confidence))
    : existing.confidence
  const nextTrust = patch.trustTag ? normalizeTrustTag(patch.trustTag) : existing.trustTag
  const nextSqlTrust = nextTrust === 'agent_consolidated' ? 'agent_dreamed' : nextTrust
  const nextScope = nextTrust === 'agent_consolidated' ? 'agent_consolidated' : null
  const hasScopeCol = Boolean(
    db.prepare("SELECT 1 FROM pragma_table_info('kb_claims') WHERE name = 'consolidation_scope'").get(),
  )

  const nextValueJson = patch.value !== undefined ? JSON.stringify(patch.value) : existing.valueJson
  const valueOrQualChanged = nextValueJson !== existing.valueJson || nextQualifier !== existing.qualifier
  const atMs = Math.max(nowMs(), Date.parse(existing.tValidFrom) + 1)
  const atIso = new Date(atMs).toISOString()

  if (patch.status === 'expired' || patch.status === 'superseded') {
    db.prepare(`
      UPDATE kb_claims
      SET status = ?, confidence = ?, trust_tag = ?,
          t_valid_to = MAX(t_valid_from, MIN(COALESCE(t_valid_to, :at), :at)),
          t_expired_at = COALESCE(t_expired_at, :at)
      WHERE owner = ? AND claim_id = ?
    `).run({ at: atIso }, patch.status, nextConfidence, nextSqlTrust, owner, claimId)
    if (hasScopeCol) {
      db.prepare('UPDATE kb_claims SET consolidation_scope = ? WHERE owner = ? AND claim_id = ?')
        .run(nextScope, owner, claimId)
    }
    notifyChanged(existing.brain)
    return getClaimDb(db, owner, claimId)
  }

  if (valueOrQualChanged) {
    const createdId = withSavepoint(() => {
      db.prepare(`
        UPDATE kb_claims
        SET status = 'superseded',
            t_valid_to = MAX(t_valid_from, MIN(COALESCE(t_valid_to, :at), :at)),
            t_expired_at = COALESCE(t_expired_at, :at)
        WHERE owner = ? AND claim_id = ?
      `).run({ at: atIso }, owner, claimId)

      const newId = `clm_${randomUUID().replace(/-/g, '').slice(0, 16)}`
      const newStatus: ClaimStatus = patch.status ?? 'active'
      if (hasScopeCol) {
        db.prepare(`
          INSERT INTO kb_claims(
            claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
            cardinality, decay_tier, trust_tag, sensitivity, status, supersedes_id,
            t_valid_from, t_valid_to, t_recorded_at, t_expired_at,
            source_ref, source_quote, confidence, upvote_count, reinforcement_count,
            holder_id, last_upvoted_at, readd_blocked_until, legacy_claim_json, consolidation_scope
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, 0, 0, ?, NULL, NULL, ?, ?)
        `).run(
          newId, owner, existing.brain, existing.subjectId, existing.predicate, nextQualifier, nextValueJson,
          existing.cardinality, existing.decayTier, nextSqlTrust, existing.sensitivity, newStatus, existing.claimId,
          atIso, atIso, 'owner:claim_edit', existing.sourceQuote, nextConfidence, existing.holderId, preservedLegacyJson, nextScope,
        )
      } else {
        db.prepare(`
          INSERT INTO kb_claims(
            claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
            cardinality, decay_tier, trust_tag, sensitivity, status, supersedes_id,
            t_valid_from, t_valid_to, t_recorded_at, t_expired_at,
            source_ref, source_quote, confidence, upvote_count, reinforcement_count,
            holder_id, last_upvoted_at, readd_blocked_until, legacy_claim_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, 0, 0, ?, NULL, NULL, ?)
        `).run(
          newId, owner, existing.brain, existing.subjectId, existing.predicate, nextQualifier, nextValueJson,
          existing.cardinality, existing.decayTier, nextSqlTrust, existing.sensitivity, newStatus, existing.claimId,
          atIso, atIso, 'owner:claim_edit', existing.sourceQuote, nextConfidence, existing.holderId, preservedLegacyJson,
        )
      }
      db.prepare(`
        INSERT INTO kb_claim_sources(id, claim_id, source_ref, quote, trust_tag, observed_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        `csrc_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        newId, 'owner:claim_edit', existing.sourceQuote, nextSqlTrust, atIso,
      )
      return newId
    })
    notifyChanged(existing.brain)
    return getClaimDb(db, owner, createdId)
  }

  if (patch.status === 'active' && existing.status === 'contested') {
    withSavepoint(() => {
      const peers = listSlotClaimsDb(db, owner, existing.brain, existing.subjectId, existing.predicate, existing.qualifier, false)
      for (const peer of peers) {
        if (peer.claimId === existing.claimId) continue
        db.prepare(`
          UPDATE kb_claims
          SET status = 'superseded', t_valid_to = MAX(t_valid_from, MIN(COALESCE(t_valid_to, :at), :at)), t_expired_at = :at
          WHERE claim_id = ?
        `).run({ at: atIso }, peer.claimId)
      }
    })
  }
  const nextStatus = patch.status ?? existing.status
  if (hasScopeCol) {
    db.prepare(`
      UPDATE kb_claims
      SET status = ?, confidence = ?, trust_tag = ?, consolidation_scope = ?
      WHERE owner = ? AND claim_id = ?
    `).run(nextStatus, nextConfidence, nextSqlTrust, nextScope, owner, claimId)
  } else {
    db.prepare(`
      UPDATE kb_claims
      SET status = ?, confidence = ?, trust_tag = ?
      WHERE owner = ? AND claim_id = ?
    `).run(nextStatus, nextConfidence, nextSqlTrust, owner, claimId)
  }
  notifyChanged(existing.brain)
  return getClaimDb(db, owner, claimId)
}
