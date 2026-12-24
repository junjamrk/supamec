import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { immutableSet } from '../sdk/collections.ts'
import type { SessionAutonomyCalibration } from '../contracts/plan-to-nine.ts'
import { autonomyLevels, type AutonomyLevel } from './autonomy.ts'
import { ensureUnifiedMattersReviewerSchema } from '../storage/migrations/099-unified-matters-reviewer.ts'

export const DEFAULT_SHADOW_SAMPLE_RATE = 0.25
export const DEFAULT_DAILY_SHADOW_BUDGET = 40
export const DEFAULT_SHADOW_MATCH_THRESHOLD = 0.72
export const DEFAULT_PROMOTE_MIN_SAMPLES = 5
export const DEFAULT_PROMOTE_MIN_MATCH_RATE = 0.8
export const DEFAULT_HEAVY_REWRITE_RATIO = 0.45

export interface ShadowDraftRecord {
  readonly shadowId: string
  readonly owner: string
  readonly sessionId: string
  readonly inboundEventId: string
  readonly sessionLevel: AutonomyLevel
  readonly draftText: string
  readonly ownerReplyEventId: string | null
  readonly ownerReplyText: string | null
  readonly similarityScore: number | null
  readonly matched: boolean | null
  readonly createdAtMs: number
  readonly comparedAtMs: number | null
}

export interface ShadowCalibrationOptions {
  readonly sampleRate?: number
  readonly dailyBudget?: number
  readonly matchThreshold?: number
  readonly promoteMinSamples?: number
  readonly promoteMinMatchRate?: number
  readonly heavyRewriteRatio?: number
}

const SHADOW_ELIGIBLE_LEVELS: ReadonlySet<AutonomyLevel> = immutableSet<AutonomyLevel>(['observe', 'draft', 'ask'])

export function nextLevelUp(level: AutonomyLevel): AutonomyLevel | null {
  const idx = autonomyLevels.indexOf(level)
  if (idx < 0 || idx >= autonomyLevels.length - 1) return null
  return autonomyLevels[idx + 1] ?? null
}

export function nextLevelDown(level: AutonomyLevel): AutonomyLevel | null {
  const idx = autonomyLevels.indexOf(level)
  if (idx <= 0) return null
  return autonomyLevels[idx - 1] ?? null
}

function tokenizeNormalized(text: string): string[] {
  const clean = text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ' ').trim()
  if (!clean) return []
  const tokens: string[] = []
  for (const part of clean.split(/\s+/u)) {
    if (!part) continue
    if (/[\u3400-\u9fff]/u.test(part)) {
      const chars = [...part]
      if (chars.length === 1) tokens.push(chars[0]!)
      else {
        for (let i = 0; i < chars.length - 1; i += 1) {
          tokens.push(`${chars[i]!}${chars[i + 1]!}`)
        }
      }
    } else {
      tokens.push(part)
    }
  }
  return tokens
}

/**
 * Computes normalized text similarity in `[0, 1]` for comparing shadow drafts vs owner sends
 * and detecting heavy rewrites (character-bigram + word Dice coefficient).
 */
export function computeTextSimilarity(a: string, b: string): number {
  const cleanA = a.normalize('NFKC').trim().toLowerCase()
  const cleanB = b.normalize('NFKC').trim().toLowerCase()
  if (!cleanA && !cleanB) return 1
  if (!cleanA || !cleanB) return 0
  if (cleanA === cleanB) return 1
  const tokA = tokenizeNormalized(cleanA)
  const tokB = tokenizeNormalized(cleanB)
  if (!tokA.length || !tokB.length) return 0
  const counts = new Map<string, number>()
  for (const t of tokA) counts.set(t, (counts.get(t) ?? 0) + 1)
  let overlap = 0
  for (const t of tokB) {
    const n = counts.get(t) ?? 0
    if (n > 0) {
      overlap += 1
      counts.set(t, n - 1)
    }
  }
  return Number(((2 * overlap) / (tokA.length + tokB.length)).toFixed(4))
}

export function computeEditDistanceRatio(original: string, edited: string): number {
  return Number((1 - computeTextSimilarity(original, edited)).toFixed(4))
}

/**
 * E4: Budget-guarded sampled shadow drafting & session autonomy calibration.
 * - Samples turns in `observe` / `draft` / `ask` sessions under a daily budget guard.
 * - Compares shadow drafts against the owner's real reply to measure match rate.
 * - Surfaces a 1-click "Promote +1 level" suggestion on sustained agreement.
 * - Immediately and automatically demotes the session by 1 level on any `auto_undo`
 *   cancellation or heavy rewrite.
 */
export class ShadowAutonomyCalibrator {
  private readonly db: DatabaseSync
  private readonly opts: Required<ShadowCalibrationOptions>

  constructor(db: DatabaseSync, opts: ShadowCalibrationOptions = {}) {
    this.db = db
    this.opts = {
      sampleRate: opts.sampleRate ?? DEFAULT_SHADOW_SAMPLE_RATE,
      dailyBudget: opts.dailyBudget ?? DEFAULT_DAILY_SHADOW_BUDGET,
      matchThreshold: opts.matchThreshold ?? DEFAULT_SHADOW_MATCH_THRESHOLD,
      promoteMinSamples: opts.promoteMinSamples ?? DEFAULT_PROMOTE_MIN_SAMPLES,
      promoteMinMatchRate: opts.promoteMinMatchRate ?? DEFAULT_PROMOTE_MIN_MATCH_RATE,
      heavyRewriteRatio: opts.heavyRewriteRatio ?? DEFAULT_HEAVY_REWRITE_RATIO,
    }
    ensureUnifiedMattersReviewerSchema(this.db)
  }

  private mapShadow(row: Record<string, unknown>): ShadowDraftRecord {
    return {
      shadowId: String(row.shadow_id),
      owner: String(row.owner),
      sessionId: String(row.session_id),
      inboundEventId: String(row.inbound_event_id),
      sessionLevel: String(row.session_level) as AutonomyLevel,
      draftText: String(row.draft_text),
      ownerReplyEventId: row.owner_reply_event_id == null ? null : String(row.owner_reply_event_id),
      ownerReplyText: row.owner_reply_text == null ? null : String(row.owner_reply_text),
      similarityScore: row.similarity_score == null ? null : Number(row.similarity_score),
      matched: row.matched == null ? null : Number(row.matched) === 1,
      createdAtMs: Number(row.created_at_ms),
      comparedAtMs: row.compared_at_ms == null ? null : Number(row.compared_at_ms),
    }
  }

  private mapCalibration(row: Record<string, unknown>): SessionAutonomyCalibration & { readonly calibrationId?: string } {
    return {
      ...(row.calibration_id ? { calibrationId: String(row.calibration_id) } : {}),
      sessionId: String(row.session_id),
      currentLevel: String(row.current_level) as AutonomyLevel,
      recommendedLevel: String(row.recommended_level) as AutonomyLevel,
      kind: String(row.kind) as SessionAutonomyCalibration['kind'],
      trigger: String(row.trigger) as SessionAutonomyCalibration['trigger'],
      comparedSampleCount: Number(row.compared_sample_count),
      ...(row.shadow_match_rate != null ? { shadowMatchRate: Number(row.shadow_match_rate) } : {}),
      evaluatedAtMs: Number(row.evaluated_at_ms),
    }
  }

  dailyCount(owner: string, nowMs: number): number {
    const startOfDay = nowMs - (nowMs % 86_400_000)
    const row = this.db.prepare(
      'SELECT COUNT(*) AS n FROM shadow_drafts WHERE owner = ? AND created_at_ms >= ?',
    ).get(owner, startOfDay) as { n?: number } | undefined
    return Number(row?.n ?? 0)
  }

  shouldSample(input: {
    owner: string
    sessionId: string
    inboundEventId: string
    level: AutonomyLevel | null
    nowMs: number
  }): boolean {
    if (!input.level || !SHADOW_ELIGIBLE_LEVELS.has(input.level)) return false
    if (this.opts.sampleRate <= 0 || this.opts.dailyBudget <= 0) return false
    if (this.dailyCount(input.owner, input.nowMs) >= this.opts.dailyBudget) return false
    if (this.opts.sampleRate >= 1) return true
    const hash = createHash('sha256')
      .update(`${input.owner}|${input.sessionId}|${input.inboundEventId}`)
      .digest()
    const unit = hash.readUInt32BE(0) / 0x1_0000_0000
    return unit < this.opts.sampleRate
  }

  recordShadowDraft(input: {
    owner: string
    sessionId: string
    inboundEventId: string
    sessionLevel: AutonomyLevel
    draftText: string
    nowMs: number
  }): ShadowDraftRecord | null {
    const cleanDraft = input.draftText.trim()
    if (!cleanDraft || !SHADOW_ELIGIBLE_LEVELS.has(input.sessionLevel)) return null
    if (this.dailyCount(input.owner, input.nowMs) >= this.opts.dailyBudget) return null
    const shadowId = `shd_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    this.db.prepare(`
      INSERT OR IGNORE INTO shadow_drafts (
        shadow_id, owner, session_id, inbound_event_id, session_level, draft_text, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(shadowId, input.owner, input.sessionId, input.inboundEventId, input.sessionLevel, cleanDraft, input.nowMs)

    const row = this.db.prepare(
      'SELECT * FROM shadow_drafts WHERE owner = ? AND session_id = ? AND inbound_event_id = ?',
    ).get(input.owner, input.sessionId, input.inboundEventId) as Record<string, unknown> | undefined
    return row ? this.mapShadow(row) : null
  }

  compareOwnerReply(input: {
    owner: string
    sessionId: string
    inboundEventId?: string
    ownerReplyEventId: string
    ownerReplyText: string
    currentLevel: AutonomyLevel | null
    nowMs: number
    rubricMatcher?: (draft: string, reply: string) => { similarityScore: number; matched: boolean }
  }): {
    readonly shadow: ShadowDraftRecord | null
    readonly calibration: SessionAutonomyCalibration | null
  } {
    const cleanReply = input.ownerReplyText.trim()
    if (!cleanReply) return { shadow: null, calibration: null }

    // Major #14 fix: Enforce unique `owner_reply_event_id` consumption per `(owner, session_id)`
    // so replaying a single owner reply multiple times NEVER double-counts or triggers false upgrades!
    const alreadyConsumed = this.db.prepare(`
      SELECT 1 FROM shadow_drafts
      WHERE owner = ? AND session_id = ? AND owner_reply_event_id = ?
      LIMIT 1
    `).get(input.owner, input.sessionId, input.ownerReplyEventId)
    if (alreadyConsumed) return { shadow: null, calibration: null }

    const row = (input.inboundEventId
      ? this.db.prepare(`
          SELECT * FROM shadow_drafts
          WHERE owner = ? AND session_id = ? AND inbound_event_id = ? AND compared_at_ms IS NULL
          LIMIT 1
        `).get(input.owner, input.sessionId, input.inboundEventId)
      : this.db.prepare(`
          SELECT * FROM shadow_drafts
          WHERE owner = ? AND session_id = ? AND compared_at_ms IS NULL AND created_at_ms <= ?
          ORDER BY created_at_ms DESC LIMIT 1
        `).get(input.owner, input.sessionId, input.nowMs)) as Record<string, unknown> | undefined

    if (!row) return { shadow: null, calibration: null }
    const draftText = String(row.draft_text)
    const comparison = input.rubricMatcher
      ? input.rubricMatcher(draftText, cleanReply)
      : (() => {
          const similarityScore = computeTextSimilarity(draftText, cleanReply)
          return { similarityScore, matched: similarityScore >= this.opts.matchThreshold }
        })()

    this.db.prepare(`
      UPDATE shadow_drafts
      SET owner_reply_event_id = ?, owner_reply_text = ?, similarity_score = ?, matched = ?, compared_at_ms = ?
      WHERE shadow_id = ?
    `).run(
      input.ownerReplyEventId,
      cleanReply,
      comparison.similarityScore,
      comparison.matched ? 1 : 0,
      input.nowMs,
      String(row.shadow_id),
    )

    const updated = this.mapShadow(
      this.db.prepare('SELECT * FROM shadow_drafts WHERE shadow_id = ?').get(String(row.shadow_id)) as Record<string, unknown>,
    )
    const effectiveLevel = input.currentLevel ?? updated.sessionLevel
    const calibration = this.evaluatePromotionSuggestion(input.owner, input.sessionId, effectiveLevel, input.nowMs)
    return { shadow: updated, calibration }
  }

  evaluatePromotionSuggestion(
    owner: string,
    sessionId: string,
    currentLevel: AutonomyLevel,
    nowMs: number,
  ): SessionAutonomyCalibration | null {
    const recommendedLevel = nextLevelUp(currentLevel)
    if (!recommendedLevel) return null

    // Only consider samples collected after the most recent automatic demotion.
    const lastDemotion = this.db.prepare(`
      SELECT MAX(evaluated_at_ms) AS at FROM session_autonomy_calibrations
      WHERE owner = ? AND session_id = ? AND kind = 'applied_automatic_downgrade'
    `).get(owner, sessionId) as { at?: number | null } | undefined
    const sinceMs = Number(lastDemotion?.at ?? 0)

    const samples = this.db.prepare(`
      SELECT matched FROM shadow_drafts
      WHERE owner = ? AND session_id = ? AND session_level = ?
        AND compared_at_ms IS NOT NULL AND compared_at_ms > ?
      ORDER BY compared_at_ms DESC
      LIMIT ?
    `).all(owner, sessionId, currentLevel, sinceMs, this.opts.promoteMinSamples * 2) as Array<{ matched: number }>

    if (samples.length < this.opts.promoteMinSamples) return null
    const window = samples.slice(0, this.opts.promoteMinSamples)
    const matchedCount = window.filter(s => Number(s.matched) === 1).length
    const rate = Number((matchedCount / window.length).toFixed(4))
    if (rate < this.opts.promoteMinMatchRate) return null

    // Avoid duplicating an already-open promotion suggestion for the same transition.
    const existing = this.db.prepare(`
      SELECT * FROM session_autonomy_calibrations
      WHERE owner = ? AND session_id = ? AND kind = 'suggest_one_click_upgrade'
        AND current_level = ? AND recommended_level = ? AND status = 'open'
      ORDER BY evaluated_at_ms DESC LIMIT 1
    `).get(owner, sessionId, currentLevel, recommendedLevel) as Record<string, unknown> | undefined
    if (existing) return this.mapCalibration(existing)

    const calibrationId = `cal_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    this.db.prepare(`
      INSERT INTO session_autonomy_calibrations (
        calibration_id, owner, session_id, current_level, recommended_level,
        kind, trigger, compared_sample_count, shadow_match_rate, status, evaluated_at_ms
      ) VALUES (?, ?, ?, ?, ?, 'suggest_one_click_upgrade', 'sustained_shadow_match', ?, ?, 'open', ?)
    `).run(calibrationId, owner, sessionId, currentLevel, recommendedLevel, window.length, rate, nowMs)

    return {
      sessionId,
      currentLevel,
      recommendedLevel,
      kind: 'suggest_one_click_upgrade',
      trigger: 'sustained_shadow_match',
      comparedSampleCount: window.length,
      shadowMatchRate: rate,
      evaluatedAtMs: nowMs,
    }
  }

  /**
   * Immediately steps down a session's autonomy level by 1 on `auto_undo` cancellation
   * or heavy rewrite (`editDistanceRatio >= heavyRewriteRatio`).
   */
  applyAutomaticDemotion(input: {
    owner: string
    sessionId: string
    trigger: 'owner_undo' | 'heavy_owner_edit'
    currentLevel?: AutonomyLevel | null
    editDistanceRatio?: number
    nowMs: number
  }): SessionAutonomyCalibration | null {
    if (
      input.trigger === 'heavy_owner_edit'
      && input.editDistanceRatio !== undefined
      && input.editDistanceRatio < this.opts.heavyRewriteRatio
    ) {
      return null
    }

    const hasSessionState = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_state'").get(),
    )
    let current = input.currentLevel ?? null
    if (!current && hasSessionState) {
      const row = this.db.prepare(
        'SELECT level FROM session_state WHERE owner = ? AND session_id = ?',
      ).get(input.owner, input.sessionId) as { level?: string | null } | undefined
      if (row?.level && (autonomyLevels as readonly string[]).includes(row.level)) {
        current = row.level as AutonomyLevel
      }
    }
    if (!current) return null

    const downgraded = nextLevelDown(current)
    if (!downgraded) return null

    if (hasSessionState) {
      this.db.prepare(`
        INSERT INTO session_state (owner, session_id, level, muted, pinned, updated_at, autonomy_at)
        VALUES (?, ?, ?, 0, 0, ?, ?)
        ON CONFLICT(owner, session_id) DO UPDATE SET
          level = excluded.level,
          updated_at = MAX(session_state.updated_at, excluded.updated_at),
          autonomy_at = MAX(COALESCE(session_state.autonomy_at, session_state.updated_at), excluded.autonomy_at)
      `).run(input.owner, input.sessionId, downgraded, input.nowMs, input.nowMs)
    }

    // Dismiss any stale open upgrade suggestions for this session.
    this.db.prepare(`
      UPDATE session_autonomy_calibrations
      SET status = 'dismissed'
      WHERE owner = ? AND session_id = ? AND kind = 'suggest_one_click_upgrade' AND status = 'open'
    `).run(input.owner, input.sessionId)

    const calibrationId = `cal_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    this.db.prepare(`
      INSERT INTO session_autonomy_calibrations (
        calibration_id, owner, session_id, current_level, recommended_level,
        kind, trigger, compared_sample_count, shadow_match_rate, status, evaluated_at_ms
      ) VALUES (?, ?, ?, ?, ?, 'applied_automatic_downgrade', ?, 1, NULL, 'applied', ?)
    `).run(calibrationId, input.owner, input.sessionId, current, downgraded, input.trigger, input.nowMs)

    return {
      sessionId: input.sessionId,
      currentLevel: current,
      recommendedLevel: downgraded,
      kind: 'applied_automatic_downgrade',
      trigger: input.trigger,
      comparedSampleCount: 1,
      evaluatedAtMs: input.nowMs,
    }
  }

  listOpenSuggestions(owner: string, sessionId?: string): readonly (SessionAutonomyCalibration & { readonly calibrationId?: string })[] {
    const rows = sessionId
      ? this.db.prepare(`
          SELECT * FROM session_autonomy_calibrations
          WHERE owner = ? AND session_id = ? AND kind = 'suggest_one_click_upgrade' AND status = 'open'
          ORDER BY evaluated_at_ms DESC
        `).all(owner, sessionId)
      : this.db.prepare(`
          SELECT * FROM session_autonomy_calibrations
          WHERE owner = ? AND kind = 'suggest_one_click_upgrade' AND status = 'open'
          ORDER BY evaluated_at_ms DESC
        `).all(owner)
    return (rows as Array<Record<string, unknown>>).map(r => this.mapCalibration(r))
  }

  listRecentCalibrations(owner: string, sessionId?: string, limit = 20): readonly SessionAutonomyCalibration[] {
    const rows = sessionId
      ? this.db.prepare(`
          SELECT * FROM session_autonomy_calibrations
          WHERE owner = ? AND session_id = ?
          ORDER BY evaluated_at_ms DESC LIMIT ?
        `).all(owner, sessionId, limit)
      : this.db.prepare(`
          SELECT * FROM session_autonomy_calibrations
          WHERE owner = ?
          ORDER BY evaluated_at_ms DESC LIMIT ?
        `).all(owner, limit)
    return (rows as Array<Record<string, unknown>>).map(r => this.mapCalibration(r))
  }

  /** Dismisses open upgrade suggestions whenever the owner manually changes a session's level (Major #18). */
  invalidateOpenSuggestions(owner: string, sessionId: string): number {
    const res = this.db.prepare(`
      UPDATE session_autonomy_calibrations
      SET status = 'dismissed'
      WHERE owner = ? AND session_id = ? AND kind = 'suggest_one_click_upgrade' AND status = 'open'
    `).run(owner, sessionId)
    return Number(res.changes ?? 0)
  }

  /**
   * Blocker #8 fix: Requires an explicit non-empty `calibrationId` AND an existing live
   * `session_state` row; performs a conditional transactional `UPDATE` checking live `level`,
   * `autonomy_at <= evaluatedAtMs`, and strict `+1` step (`nextLevelUp`), verifying `changes === 1`
   * (never recreating deleted sessions at elevated autonomy!).
   */
  acceptUpgradeSuggestion(
    owner: string,
    sessionId: string,
    nowMs: number,
    opts: { readonly calibrationId: string; readonly expectedCurrentLevel?: AutonomyLevel | null },
  ): (SessionAutonomyCalibration & { readonly calibrationId?: string }) | null {
    const cleanCalibrationId = typeof opts?.calibrationId === 'string' ? opts.calibrationId.trim() : ''
    if (!cleanCalibrationId) return null

    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT accept_calibration_tx' : 'BEGIN IMMEDIATE')
    try {
      const row = this.db.prepare(`
        SELECT * FROM session_autonomy_calibrations
        WHERE owner = ? AND session_id = ? AND calibration_id = ?
          AND kind = 'suggest_one_click_upgrade' AND status = 'open'
        LIMIT 1
      `).get(owner, sessionId, cleanCalibrationId) as Record<string, unknown> | undefined
      if (!row) {
        this.db.exec(nested ? 'RELEASE accept_calibration_tx' : 'COMMIT')
        return null
      }
      const cal = this.mapCalibration(row)
      const hasSessionState = Boolean(
        this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_state'").get(),
      )
      if (!hasSessionState) {
        this.db.prepare("UPDATE session_autonomy_calibrations SET status = 'dismissed' WHERE calibration_id = ?")
          .run(String(row.calibration_id))
        this.db.exec(nested ? 'RELEASE accept_calibration_tx' : 'COMMIT')
        return null
      }
      const stateRow = this.db.prepare(
        'SELECT level, autonomy_at FROM session_state WHERE owner = ? AND session_id = ?',
      ).get(owner, sessionId) as { level?: string | null; autonomy_at?: number | null } | undefined

      const isValidStep = nextLevelUp(cal.currentLevel) === cal.recommendedLevel
      const matchesExpected = opts.expectedCurrentLevel == null || opts.expectedCurrentLevel === cal.currentLevel
      if (!stateRow || !stateRow.level || stateRow.level !== cal.currentLevel || !isValidStep || !matchesExpected) {
        this.db.prepare("UPDATE session_autonomy_calibrations SET status = 'dismissed' WHERE calibration_id = ?")
          .run(String(row.calibration_id))
        this.db.exec(nested ? 'RELEASE accept_calibration_tx' : 'COMMIT')
        return null
      }

      const updateRes = this.db.prepare(`
        UPDATE session_state
        SET level = ?,
            updated_at = MAX(updated_at, ?),
            autonomy_at = MAX(COALESCE(autonomy_at, updated_at), ?)
        WHERE owner = ? AND session_id = ?
          AND level = ?
          AND COALESCE(autonomy_at, 0) <= ?
      `).run(cal.recommendedLevel, nowMs, nowMs, owner, sessionId, cal.currentLevel, cal.evaluatedAtMs)

      if (Number(updateRes.changes ?? 0) !== 1) {
        this.db.prepare("UPDATE session_autonomy_calibrations SET status = 'dismissed' WHERE calibration_id = ?")
          .run(String(row.calibration_id))
        this.db.exec(nested ? 'RELEASE accept_calibration_tx' : 'COMMIT')
        return null
      }
      this.db.prepare("UPDATE session_autonomy_calibrations SET status = 'accepted' WHERE calibration_id = ?")
        .run(String(row.calibration_id))
      this.db.exec(nested ? 'RELEASE accept_calibration_tx' : 'COMMIT')
      return cal
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO accept_calibration_tx; RELEASE accept_calibration_tx' : 'ROLLBACK')
      throw error
    }
  }
}
