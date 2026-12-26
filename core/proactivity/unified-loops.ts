import type { DatabaseSync } from 'node:sqlite'
import type { MatterEvidence } from '../contracts/plan-to-nine.ts'
import type { PackKVStore } from '../pack-ports.ts'
import { ClaimsStore } from '../knowledge/claims-store.ts'
import {
  STALE_SOURCE_REFUSAL_MS,
  stableCardIdForStream,
  LoopRecords,
  type EntityLinkRecord,
  type OpenLoopRecord,
  type UnifiedLoopRecord,
} from './loop-ledger/records.ts'

import { alternateInternalRef } from '../legacy-ref-migration.ts'
import type { CandidateSourceKind, FunnelCandidate, FunnelTier } from '../storage/funnel.ts'
import type { DeferredAgencyCardStatus } from './loop-ledger/deferred-cards.ts'
import { SituationLoops } from './loop-ledger/situations.ts'
import { ResponsibilityLoops } from './loop-ledger/responsibilities.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { NOT_RESPONSIBILITY_SQL } from '../storage/migrations/064-responsibility-loops.ts'
import type { ActiveLoopCard,
  SourceFreshnessReport, SourceFreshnessStatus, ThreadMessageInput, ThreadTransitionResult } from './loop-ledger/thread-classification.ts'
export * from './loop-ledger/records.ts'
export * from './loop-ledger/thread-classification.ts'

export class UnifiedLoopLedger extends LoopRecords {
  readonly situations: SituationLoops
  /** Obligations established by reading a system of record; written only by `Responsibilities`. */
  readonly responsibilities: ResponsibilityLoops
  private readonly claims?: ClaimsStore

  constructor(db: DatabaseSync, opts: { nowMs?: () => number; claims?: ClaimsStore; packKv?: PackKVStore } = {}) {
    super(db, opts)
    this.claims = opts.claims ?? (ClaimsStore.openExisting(db, this.nowMs) ?? undefined)
    this.situations = new SituationLoops(db, this)
    this.responsibilities = new ResponsibilityLoops(db, this.nowMs)
  }

  private findActiveUnifiedMatterIds(owner: string, matchIds: readonly string[]): string[] {
    if (!matchIds.length || !this.hasTable('matters')) return []
    const clean = [...new Set(matchIds.filter(Boolean))]
    if (!clean.length) return []
    const ph = clean.map(() => '?').join(',')
    const rows = this.db.prepare(`
      SELECT DISTINCT matter_id FROM matters
      WHERE owner = ? AND status NOT IN ('resolved', 'cancelled', 'ignored')
        AND (
          matter_id IN (${ph})
          OR legacy_id IN (${ph})
          OR EXISTS(SELECT 1 FROM json_each(entity_refs_json) WHERE value IN (${ph}))
        )
    `).all(owner, ...clean, ...clean, ...clean) as Array<{ matter_id: string }>
    return rows.map(r => String(r.matter_id))
  }

  private cascadeResolveUnifiedMatters(
    owner: string,
    matchIds: readonly string[],
    at: number,
    opts: { readonly status?: 'resolved' | 'ignored'; readonly reason?: 'completed' | 'owner_dismissed' } = {},
  ): number {
    const activeIds = this.findActiveUnifiedMatterIds(owner, matchIds)
    if (activeIds.length !== 1) return 0
    const ledger = new UnifiedMatterLedger(this.db, { nowMs: () => at })
    ledger.resolveMatter({
      owner,
      matterId: activeIds[0]!,
      status: opts.status ?? 'resolved',
      reason: opts.reason ?? 'completed',
      nowMs: at,
    })
    return 1
  }

  markCandidateDoneByStream(
    owner: string,
    stream: string,
    sourceKindOrTemplate: {
      sourceKind?: CandidateSourceKind
      templatePrefix?: string
      templatePrefixes?: readonly string[]
      entityKey?: string
      matterId?: string
    },
    at: number,
  ): number {
    // Blocker #4 & #8 fix: Resolve at most ONE canonical target inside ONE transaction across ALL prefixes!
    if (sourceKindOrTemplate.matterId) {
      return this.withTx(() => this.cascadeResolveUnifiedMatters(owner, [sourceKindOrTemplate.matterId!], at))
    }
    if (sourceKindOrTemplate.entityKey) {
      return this.markCandidateDoneByEntity(owner, sourceKindOrTemplate.entityKey, at)
    }
    const prefixes = [
      ...(sourceKindOrTemplate.templatePrefix ? [sourceKindOrTemplate.templatePrefix] : []),
      ...(sourceKindOrTemplate.templatePrefixes ?? []),
    ].filter(Boolean)
    if (!sourceKindOrTemplate.sourceKind && prefixes.length === 0) return 0

    return this.withTx(() => {
      const prefixClause = prefixes.length > 0
        ? `AND (${prefixes.map(() => "json_extract(metadata_json, '$.template') LIKE ?").join(' OR ')})`
        : ''
      const affected = this.db.prepare(`
        SELECT loop_id, origin_id, entity_key FROM open_loops
        WHERE owner = ? AND stream = ? AND kind IN ('candidate', 'ambient_triage') AND state IN ('pending_me', 'waiting_other', 'snoozed')
          AND (? IS NULL OR json_extract(metadata_json, '$.sourceKind') = ?)
          ${prefixClause}
      `).all(
        owner,
        stream,
        sourceKindOrTemplate.sourceKind ?? null,
        sourceKindOrTemplate.sourceKind ?? null,
        ...prefixes.map(p => `${p}%`),
      ) as Array<{ loop_id: string; origin_id?: string | null; entity_key?: string | null }>

      if (affected.length !== 1) return 0
      const only = affected[0]!
      const selectors = [String(only.loop_id), ...(only.origin_id ? [String(only.origin_id)] : []), ...(only.entity_key ? [String(only.entity_key)] : [])]
      const matchingMatters = this.findActiveUnifiedMatterIds(owner, selectors)
      if (matchingMatters.length > 1) return 0

      const res = this.db.prepare(`
        UPDATE open_loops
        SET state = 'done', unified_state = 'done', closed_at = ?, updated_at = ?, metadata_json = json_set(metadata_json, '$.candidateState', 'done')
        WHERE owner = ? AND loop_id = ? AND state IN ('pending_me', 'waiting_other', 'snoozed')
      `).run(at, at, owner, String(only.loop_id))
      if (matchingMatters.length === 1) {
        new UnifiedMatterLedger(this.db, { nowMs: () => at }).resolveMatter({
          owner, matterId: matchingMatters[0]!, reason: 'completed', nowMs: at,
        })
      }
      return Number(res.changes ?? 0)
    })
  }

  /**
   * Source erasure (Blocker #8 / M5): Erase ONLY loops & matters directly tied to the erased `sourceRefs`
   * (NEVER expanding via shared `entity_key` of surviving unrelated loops!).
   */
  eraseBySourceRefs(owner: string, sourceRefs: readonly string[]): number {
    if (!sourceRefs.length) return 0
    return this.withTx(() => {
      const ph = sourceRefs.map(() => '?').join(',')
      const victimLoops = this.db.prepare(
        `SELECT loop_id, origin_id, source_ref FROM open_loops WHERE owner = ? AND source_ref IN (${ph})`,
      ).all(owner, ...sourceRefs) as Array<{ loop_id: string; origin_id?: string | null; source_ref?: string | null }>
      let erased = 0
      const remove = this.db.prepare('DELETE FROM open_loops WHERE owner=? AND source_ref=?')
      for (const ref of sourceRefs) erased += Number(remove.run(owner, ref).changes ?? 0)

      if (this.hasTable('matters')) {
        // Only include `origin_id` if no surviving `open_loops` row for this owner still references it!
        const hasSurvivingOrigin = this.db.prepare(
          'SELECT 1 FROM open_loops WHERE owner = ? AND origin_id = ? LIMIT 1',
        )
        const directLoopIds = [...new Set(victimLoops.flatMap(v => {
          const ids = [String(v.loop_id)]
          if (v.origin_id && !hasSurvivingOrigin.get(owner, String(v.origin_id))) {
            ids.push(String(v.origin_id))
          }
          return ids
        }))]
        const srcRefSet = [...new Set(sourceRefs)]
        const sph = srcRefSet.map(() => '?').join(',')
        const idClause = directLoopIds.length > 0
          ? `matter_id IN (${directLoopIds.map(() => '?').join(',')}) OR legacy_id IN (${directLoopIds.map(() => '?').join(',')}) OR `
          : ''
        const victimMatters = this.db.prepare(`
          SELECT matter_id FROM matters
          WHERE owner = ? AND (
            ${idClause}
            EXISTS(SELECT 1 FROM json_each(evidence_json) WHERE json_extract(value, '$.ref') IN (${sph}))
          )
        `).all(owner, ...directLoopIds, ...directLoopIds, ...srcRefSet) as Array<{ matter_id: string }>
        this.eraseMatters(owner, victimMatters.map(row => String(row.matter_id)))
        this.eraseNotices(owner, directLoopIds)
      }
      return erased
    })
  }

  /**
   * Source erasure for items a source reports itself (a mail, a pull request). A matter only that source vouched for
   * goes. One that another source also vouches for stays, told in the words of what is left.
   */
  eraseBySource(owner: string, sourceId: string): number {
    if (!this.hasTable('matters')) return 0
    return this.withTx(() => {
      const rows = this.db.prepare(`SELECT matter_id, source_ids_json, evidence_json FROM matters
        WHERE owner = ? AND EXISTS(SELECT 1 FROM json_each(evidence_json) WHERE value->>'sourceId' = ?)`).all(owner, sourceId)
      // A message another account also received is still stored, and still counts.
      const stored = this.db.prepare('SELECT 1 FROM events WHERE id = ?')
      const alone: string[] = []
      for (const row of rows) {
        const matterId = String(row.matter_id)
        const evidence = JSON.parse(String(row.evidence_json)) as MatterEvidence[]
        const left = evidence.filter(item => item.sourceId !== sourceId || stored.get(item.ref))
        if (left.length === evidence.length) continue
        const words = left.findLast(item => item.excerpt)?.excerpt
        if (!words) { alone.push(matterId); continue }
        // An item overwrites the title and summary of the matter it joins.
        this.db.prepare('UPDATE matters SET title = ?, summary = ?, evidence_json = ?, source_ids_json = ? WHERE owner = ? AND matter_id = ?')
          .run(words.slice(0, 80), words, JSON.stringify(left),
            JSON.stringify((JSON.parse(String(row.source_ids_json)) as string[]).filter(id => id !== sourceId)), owner, matterId)
        this.db.prepare('UPDATE matter_fts SET title = ?, summary = ? WHERE owner = ? AND matter_id = ?').run(words.slice(0, 80), words, owner, matterId)
        this.eraseNotices(owner, [matterId])
      }
      this.eraseMatters(owner, alone)
      return rows.length
    })
  }

  /** A matter with its timers, and everything that would still ring for it or tell its title. */
  private eraseMatters(owner: string, matterIds: readonly string[]): void {
    const ids = JSON.stringify(matterIds)
    for (const table of ['matter_fts', 'matters', 'timers', 'inbox_entries']) {
      if (this.hasTable(table)) {
        this.db.prepare(`DELETE FROM ${table} WHERE owner = ? AND matter_id IN (SELECT value FROM json_each(?))`).run(owner, ids)
      }
    }
    this.eraseNotices(owner, matterIds)
  }

  /** Queued reminders and the record of shown ones carry titles. */
  private eraseNotices(owner: string, ids: readonly string[]): void {
    if (!ids.length) return
    const wanted = JSON.stringify(ids)
    const erase = (table: string, where: string) => {
      if (this.hasTable(table)) this.db.prepare(`DELETE FROM ${table} WHERE owner = ?1 AND ${where}`).run(owner, wanted)
    }
    erase('outbox_schedule_queue', `coalesce(payload_json->>'$.alert.id', payload_json->>'$.alert.escalation.itemId') IN (SELECT value FROM json_each(?2))`)
    erase('attention_ledger', `coalesce(payload_json->>'$.ref', payload_json->>'$.itemId') IN (SELECT value FROM json_each(?2))`)
  }

  markCandidateDoneByEntity(owner: string, entityKey: string, at: number): number {
    const alt = alternateInternalRef(entityKey)
    return this.withTx(() => {
      const openRows = this.db.prepare(`
        SELECT loop_id, origin_id FROM open_loops
        WHERE owner = ? AND entity_key IN (?, ?) AND kind IN ('candidate', 'ambient_triage') AND state IN ('pending_me', 'waiting_other', 'snoozed')
      `).all(owner, entityKey, alt) as Array<{ loop_id: string; origin_id?: string | null }>
      const activeMatterIds = this.findActiveUnifiedMatterIds(owner, [
        entityKey, alt, ...openRows.flatMap(r => [r.loop_id, r.origin_id].filter((x): x is string => Boolean(x))),
      ])
      // Blocker #4 fix: Require at most 1 matching open_loop AND at most 1 matching unified matter (and total >= 1)!
      if (openRows.length > 1 || activeMatterIds.length > 1) return 0
      if (openRows.length === 0 && activeMatterIds.length === 0) return 0

      let changed = 0
      if (openRows.length === 1) {
        const res = this.db.prepare(`
          UPDATE open_loops SET state = 'done', unified_state = 'done', closed_at = ?, updated_at = ?, metadata_json = json_set(metadata_json, '$.candidateState', 'done')
          WHERE owner = ? AND loop_id = ? AND state IN ('pending_me', 'waiting_other', 'snoozed')
        `).run(at, at, owner, String(openRows[0]!.loop_id))
        changed = Number(res.changes ?? 0)
      }
      if (activeMatterIds.length === 1) {
        new UnifiedMatterLedger(this.db, { nowMs: () => at }).resolveMatter({
          owner, matterId: activeMatterIds[0]!, reason: 'completed', nowMs: at,
        })
        if (changed === 0) changed = 1
      }
      return changed
    })
  }

  markDeferredCandidatesDone(owner: string, streamOrConvKey: string, nowMs = Date.now()): number {
    return this.withTx(() => {
      const victims = this.db.prepare(`
        SELECT loop_id, origin_id FROM open_loops
        WHERE owner = ?
          AND (stream = ? OR entity_key = ? OR conversation_key = ?)
          AND (kind = 'deferred_card' OR json_extract(metadata_json, '$.template') = 'deferred_agency')
          AND state IN ('pending_me', 'waiting_other', 'snoozed')
      `).all(owner, streamOrConvKey, `conv:${streamOrConvKey}`, streamOrConvKey) as Array<{ loop_id: string; origin_id?: string | null }>
      const res = this.db.prepare(`
        UPDATE open_loops
        SET state = 'done',
            unified_state = 'done',
            closed_at = ?,
            updated_at = ?,
            metadata_json = json_set(metadata_json, '$.candidateState', 'done')
        WHERE owner = ?
          AND (stream = ? OR entity_key = ? OR conversation_key = ?)
          AND (kind = 'deferred_card' OR json_extract(metadata_json, '$.template') = 'deferred_agency')
          AND state IN ('pending_me', 'waiting_other', 'snoozed')
      `).run(nowMs, nowMs, owner, streamOrConvKey, `conv:${streamOrConvKey}`, streamOrConvKey)
      if (victims.length && this.hasTable('matters')) {
        const ledger = new UnifiedMatterLedger(this.db, { nowMs: () => nowMs })
        for (const v of victims) {
          const m = ledger.getMatter(owner, String(v.origin_id ?? v.loop_id)) ?? ledger.getMatter(owner, String(v.loop_id))
          if (m && m.status !== 'resolved' && m.status !== 'cancelled' && m.status !== 'ignored') {
            ledger.resolveMatter({ owner, matterId: m.matterId, reason: 'completed', nowMs })
          }
        }
      }
      return Number(res.changes ?? 0)
    })
  }

  setCandidateFeedback(owner: string, id: string, nextState: 'promoted' | 'dismissed' | 'muted', nextTier: Exclude<FunnelTier, 'L0'>, at: number): void {
    const sqlState = nextState === 'promoted' ? 'pending_me' : 'ignored'
    this.withTx(() => {
      const row = this.db.prepare('SELECT loop_id, origin_id, entity_key FROM open_loops WHERE owner = ? AND loop_id = ?')
        .get(owner, id) as { loop_id: string; origin_id?: string | null; entity_key?: string | null } | undefined
      this.db.prepare(`
        UPDATE open_loops SET state = ?, unified_state = ?, tier = ?, closed_at = ?, updated_at = ?, metadata_json = json_set(metadata_json, '$.candidateState', ?)
        WHERE owner = ? AND loop_id = ?
      `).run(sqlState, nextState === 'promoted' ? 'detected' : 'ignored', nextTier, sqlState === 'ignored' ? at : null, at, nextState, owner, id)
      // Major #13 (M5): Dismissing/muting a legacy candidate also ignores its authoritative unified matter & cancels timers.
      if (sqlState === 'ignored') {
        this.cascadeResolveUnifiedMatters(
          owner,
          [id, ...(row?.origin_id ? [String(row.origin_id)] : [])],
          at,
          { status: 'ignored', reason: 'owner_dismissed' },
        )
      }
    })
  }

  candidateRecord(owner: string, id: string): UnifiedLoopRecord | null {
    const raw = this.db.prepare(`SELECT * FROM open_loops WHERE owner=? AND
      (loop_id IN (?,?) OR dedupe_key=?) AND (kind IN ('candidate','ambient_triage') OR origin_source='funnel_candidates')
      ORDER BY (loop_id=?) DESC LIMIT 1`).get(owner, id, 'fc:' + id, 'cand:' + id, id)
    return raw ? this.mapUnifiedLoop(raw) : null
  }

  deferredCardRecord(cardId: string): UnifiedLoopRecord | null {
    const row = this.getUnifiedLoop(cardId) ?? this.getUnifiedLoop('da:' + cardId)
    return row && (row.kind === 'deferred_card' || row.originSource === 'deferred_agency_cards') ? row : null
  }

  candidateRecords(owner: string, opts: { state?: FunnelCandidate['state']; tier?: Exclude<FunnelTier, 'L0'> }): UnifiedLoopRecord[] {
    const sqlStateFilter = opts.state === 'done'
      ? "AND state = 'done'"
      : opts.state === 'dismissed' || opts.state === 'muted'
        ? "AND state = 'ignored'"
        : opts.state === 'open' || opts.state === 'promoted'
          ? "AND state NOT IN ('done', 'ignored')"
          : ''
    return this.db.prepare(`
      SELECT * FROM open_loops
      WHERE owner = ?
        AND (kind IN ('candidate', 'ambient_triage') OR origin_source = 'funnel_candidates')
        AND (? IS NULL OR tier = ?)
        ${sqlStateFilter}
    `).all(owner, opts.tier ?? null, opts.tier ?? null).map(row => this.mapUnifiedLoop(row))
  }

  updateDeferredCardStatus(owner: string, keyOrStream: string, status: DeferredAgencyCardStatus, nowMs = Date.now()): number {
    const sqlState = status === 'open' ? 'pending_me' : status === 'approved' ? 'done' : 'ignored'
    return this.withTx(() => {
      const victims = sqlState === 'pending_me'
        ? []
        : (this.db.prepare(`
            SELECT loop_id, origin_id FROM open_loops
            WHERE owner = ? AND kind = 'deferred_card' AND state = 'pending_me'
              AND (conversation_key = ? OR json_extract(metadata_json, '$.conversationId') = ? OR stream = ? OR loop_id = ? OR origin_id = ?)
          `).all(owner, keyOrStream, keyOrStream, keyOrStream, keyOrStream, keyOrStream) as Array<{ loop_id: string; origin_id?: string | null }>)
      const res = this.db.prepare(`
        UPDATE open_loops SET state = ?, unified_state = ?, closed_at = ?, updated_at = ?, metadata_json = json_set(metadata_json, '$.deferredStatus', ?)
        WHERE owner = ? AND kind = 'deferred_card' AND state = 'pending_me'
          AND (conversation_key = ? OR json_extract(metadata_json, '$.conversationId') = ? OR stream = ? OR loop_id = ? OR origin_id = ?)
      `).run(sqlState, sqlState, sqlState === 'pending_me' ? null : nowMs, nowMs, status, owner, keyOrStream, keyOrStream, keyOrStream, keyOrStream, keyOrStream)
      if (victims.length && this.hasTable('matters')) {
        const ledger = new UnifiedMatterLedger(this.db, { nowMs: () => nowMs })
        for (const v of victims) {
          const m = ledger.getMatter(owner, String(v.origin_id ?? v.loop_id)) ?? ledger.getMatter(owner, String(v.loop_id))
          if (m && m.status !== 'resolved' && m.status !== 'cancelled' && m.status !== 'ignored') {
            ledger.resolveMatter({
              owner, matterId: m.matterId,
              status: sqlState === 'done' ? 'resolved' : 'ignored',
              reason: sqlState === 'done' ? 'completed' : 'owner_dismissed',
              nowMs,
            })
          }
        }
      }
      return Number(res.changes ?? 0)
    })
  }

  expireStaleDeferredCards(nowMs = Date.now()): number {
    return this.withTx(() => {
      const victims = this.db.prepare(`
        SELECT owner, loop_id, origin_id FROM open_loops
        WHERE kind = 'deferred_card' AND state = 'pending_me' AND sla_due_at IS NOT NULL AND sla_due_at <= ?
      `).all(nowMs) as Array<{ owner: string; loop_id: string; origin_id?: string | null }>
      const res = this.db.prepare(`
        UPDATE open_loops SET state = 'ignored', unified_state = 'ignored', closed_at = ?, updated_at = ?, metadata_json = json_set(metadata_json, '$.deferredStatus', 'expired')
        WHERE kind = 'deferred_card' AND state = 'pending_me' AND sla_due_at IS NOT NULL AND sla_due_at <= ?
      `).run(nowMs, nowMs, nowMs)
      if (victims.length && this.hasTable('matters')) {
        const ledger = new UnifiedMatterLedger(this.db, { nowMs: () => nowMs })
        for (const v of victims) {
          const vOwner = String(v.owner)
          const m = ledger.getMatter(vOwner, String(v.origin_id ?? v.loop_id)) ?? ledger.getMatter(vOwner, String(v.loop_id))
          if (m && m.status !== 'resolved' && m.status !== 'cancelled' && m.status !== 'ignored') {
            ledger.resolveMatter({ owner: vOwner, matterId: m.matterId, status: 'ignored', reason: 'owner_dismissed', nowMs })
          }
        }
      }
      return Number(res.changes ?? 0)
    })
  }

  activeDeferredCard(owner: string, keyOrStream: string): UnifiedLoopRecord | null {
    const row = this.db.prepare(`
      SELECT * FROM open_loops WHERE owner = ? AND kind = 'deferred_card' AND state = 'pending_me'
        AND (conversation_key = ? OR json_extract(metadata_json, '$.conversationId') = ? OR stream = ?)
      ORDER BY updated_at DESC LIMIT 1
    `).get(owner, keyOrStream, keyOrStream, keyOrStream)
    return row ? this.mapUnifiedLoop(row) : null
  }

  deferredCardRecords(owner?: string): UnifiedLoopRecord[] {
    return this.db.prepare("SELECT * FROM open_loops WHERE kind = 'deferred_card' AND (? IS NULL OR owner = ?) ORDER BY updated_at DESC")
      .all(owner ?? null, owner ?? null).map(r => this.mapUnifiedLoop(r))
  }

  static obligationsForMessage(db: DatabaseSync, event: string, stream: string): string[] {
    const hasOpenLoops = Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='open_loops'").get(),
    )
    if (!hasOpenLoops) return []
    const hasEntityLinks = Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='entity_links'").get(),
    )
    const entityLinkMatchSql = hasEntityLinks
      ? 'OR EXISTS(SELECT 1 FROM entity_links WHERE loop_id = open_loops.loop_id AND entity_key = ?)'
      : ''
    const params: string[] = hasEntityLinks
      ? [event, event, event, stream, stream]
      : [event, event, stream, stream]
    return db.prepare(`
      SELECT COALESCE(origin_id, loop_id) AS id
      FROM open_loops
      WHERE (origin_source = 'obligations' OR kind = 'obligation')
        AND (
          EXISTS(
            SELECT 1
            FROM json_each(CASE WHEN json_type(metadata_json, '$.obligation.evidence') = 'array' THEN json_extract(metadata_json, '$.obligation.evidence') ELSE '[]' END)
            WHERE json_extract(value, '$.ref') = ? AND json_extract(value, '$.kind') = 'event'
          )
          OR source_ref = ?
          ${entityLinkMatchSql}
        )
        AND (
          stream = ?
          OR EXISTS(
            SELECT 1
            FROM json_each(CASE WHEN json_type(metadata_json, '$.obligation.streams') = 'array' THEN json_extract(metadata_json, '$.obligation.streams') ELSE '[]' END)
            WHERE value = ?
          )
        )
      ORDER BY id
    `).all(...params).map(row => String(row.id))
  }

  obligationRecords(): UnifiedLoopRecord[] {
    return this.db.prepare(`
      SELECT * FROM open_loops
      WHERE (origin_source = 'obligations' OR kind = 'obligation')
        AND state IN ('done', 'pending_me', 'waiting_other')
      ORDER BY COALESCE(origin_id, loop_id) ASC
    `).all().map(r => this.mapUnifiedLoop(r))
  }

  applyThreadMessage(input: ThreadMessageInput): ThreadTransitionResult {
    const classification = input.answered === undefined ? 'waiting' : input.answered ? 'answered' : 'not_answered'
    const now = input.msgTs
    const result: ThreadTransitionResult = { classification, affectedLoops: [], waitTimersReset: false }
    const key = input.dedupeKey?.trim()
    const entities = input.entityKeys?.map(k => k.trim()).filter(k => k && k !== input.stream)
    if (classification !== 'answered' || (!key && !entities?.length)) return result

    return this.withTx(() => {
      // A stream locates the conversation, never the individual obligation.
      const targets = this.listUnifiedLoops(input.owner, { stream: input.stream, states: ['pending_me', 'waiting_other'], includeSuperseded: true })
        .filter(loop => {
          if (loop.kind === 'obligation' || loop.originSource === 'obligations') return false
          if (loop.metadata.accountId !== input.accountId) return false
          if (key && key !== loop.dedupeKey) return false
          if (!entities?.length) return true
          const refs = [loop.sourceRef, loop.entityKey, ...this.directEntityKeys(loop.loopId)]
          return entities.every(id => refs.includes(id))
        })
      const loop = targets[0]
      if (!loop || targets.length !== 1 || now <= (loop.triggerMsgTs ?? loop.openedAt) || now < loop.updatedAt) return result
      if (input.direction === 'out' && loop.state === 'pending_me') {
        this.transitionState(input.owner, loop.loopId, 'done', { resolution: 'self_reply', nowMs: now })
        if (input.messageId) this.linkEntity(loop.loopId, input.messageId, 'cleared_by_self_reply', now)
      } else if (input.direction === 'in' && loop.state === 'waiting_other') {
        this.setPendingDirectionMe(input.owner, loop.loopId, now)
        if (input.messageId) this.linkEntity(loop.loopId, input.messageId, 'inbound_followup', now)
      } else return result
      result.affectedLoops.push(this.getLoop(loop.loopId)!)
      return result
    })
  }

  listActiveCards(owner: string, opts: { stream?: string } = {}): ActiveLoopCard[] {
    const rows = this.db.prepare(`SELECT * FROM open_loops WHERE owner = ? AND state IN ('pending_me', 'waiting_other', 'snoozed') AND (? IS NULL OR stream = ?)
      AND ${NOT_RESPONSIBILITY_SQL} ORDER BY updated_at DESC, opened_at ASC`)
      .all(owner, opts.stream ?? null, opts.stream ?? null).map((r) => this.mapLoop(r))
    const byCardKey = new Map<string, OpenLoopRecord[]>()
    for (const r of rows) {
      const k = r.stableCardId ?? (r.stream ? stableCardIdForStream(owner, r.stream) : r.loopId)
      const list = byCardKey.get(k); if (list) list.push(r); else byCardKey.set(k, [r])
    }
    const cards: ActiveLoopCard[] = []
    for (const [stableCardId, loops] of byCardKey.entries()) {
      const primary = loops.find((l) => l.supersededById === null && l.state === 'pending_me') ?? loops.find((l) => l.supersededById === null) ?? loops[0]!
      const linkMap = new Map<string, EntityLinkRecord>()
      for (const l of loops) for (const edge of this.listEntityLinks(l.loopId)) if (!linkMap.has(edge.entityKey)) linkMap.set(edge.entityKey, edge)
      cards.push({
        stableCardId, owner, stream: primary.stream, primaryLoop: primary, foldedLoops: loops.filter((l) => l.loopId !== primary.loopId),
        evidenceLinks: [...linkMap.values()], state: primary.state, direction: primary.direction, title: primary.title,
        triggerMsgTs: primary.triggerMsgTs, waitStartedAt: primary.openedAt, updatedAt: Math.max(...loops.map((l) => l.updatedAt)),
      })
    }
    return cards
  }

  evaluateSourceFreshness(input: { activeSources?: ReadonlyArray<{ source: string; lastSyncedAtMs: number | null }>; nowMs?: number; thresholdMs?: number } = {}): SourceFreshnessReport {
    const now = input.nowMs ?? this.nowMs()
    const thresholdMs = input.thresholdMs ?? STALE_SOURCE_REFUSAL_MS
    const checkedSources: SourceFreshnessStatus[] = []
    if (input.activeSources && input.activeSources.length > 0) {
      for (const s of input.activeSources) {
        const ageMs = s.lastSyncedAtMs == null ? null : Math.max(0, now - s.lastSyncedAtMs)
        checkedSources.push({ source: s.source, lastSyncedAtMs: s.lastSyncedAtMs, ageMs, stale: s.lastSyncedAtMs == null || ageMs === null || ageMs > thresholdMs })
      }
    } else if (this.hasTable('cursors')) {
      for (const r of this.db.prepare('SELECT connector, MAX(source_updated_at) AS latest FROM cursors GROUP BY connector').all() as Array<{ connector?: string; latest?: string }>) {
        const ms = r.latest ? Date.parse(String(r.latest)) : Number.NaN
        const lastSyncedAtMs = Number.isFinite(ms) ? ms : null
        const ageMs = lastSyncedAtMs == null ? null : Math.max(0, now - lastSyncedAtMs)
        checkedSources.push({ source: String(r.connector ?? 'unknown'), lastSyncedAtMs, ageMs, stale: lastSyncedAtMs == null || ageMs === null || ageMs > thresholdMs })
      }
    }
    const stale = checkedSources.some((s) => s.stale)
    return { partial: stale, stale, refusedAutoClose: stale, thresholdMs, staleSources: checkedSources.filter((s) => s.stale), checkedSources }
  }
}
