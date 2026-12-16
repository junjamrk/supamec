import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { LoopCandidate, LoopMutationSummary, SituationLoopCandidate } from '../../perception/graph/loop-candidates.ts'
import { encodeUnifiedOpenLoopDedupeKey, mapOpenLoopRowToSituationLoop, priorityToUrgency, toOpenLoopSqlState } from '../../perception/storage/unified-core-codecs.ts'
import type { ChatPerceptionEvent, LoopState, SituationLoopRecord } from '../../perception/types.ts'
import type { LoopRecords } from './records.ts'

export class SituationLoops {
  private readonly db: DatabaseSync
  private readonly records: LoopRecords

  constructor(db: DatabaseSync, records: LoopRecords) { this.db = db; this.records = records }

  getById(id: string): SituationLoopRecord | null {
    const row = this.records.loopRow(id)
    return row ? mapOpenLoopRowToSituationLoop(row) : null
  }

  reassignSituation(oldSituationId: string, newSituationId: string): void {
    this.db.prepare(`UPDATE open_loops
      SET entity_key=CASE WHEN entity_key=? THEN ? ELSE entity_key END,
          metadata_json=json_set(metadata_json,'$.situationId',?)
      WHERE json_extract(metadata_json,'$.situationId')=?`).run(oldSituationId, newSituationId, newSituationId, oldSituationId)
  }

  upsertLoop(input: SituationLoopCandidate): SituationLoopRecord {
    return this.records.withTx(() => {
      const key = encodeUnifiedOpenLoopDedupeKey(input.owner, input.dedupeKey)
      const row = this.db.prepare(`SELECT * FROM open_loops WHERE owner=? AND dedupe_key IN (?,?,?)
        ORDER BY updated_at DESC LIMIT 1`).get(input.owner, key, 'sitloop:' + input.dedupeKey, input.dedupeKey)
        ?? this.db.prepare(`SELECT * FROM open_loops WHERE owner=? AND EXISTS (
          SELECT 1 FROM json_each(metadata_json,'$.legacySituationLoops') e WHERE json_extract(e.value,'$.dedupe_key')=?
        ) ORDER BY updated_at DESC LIMIT 1`).get(input.owner, input.dedupeKey)
      const previous = row && mapOpenLoopRowToSituationLoop(row)
      if (previous && (previous.updatedAt > input.timestampMs ||
          (previous.sourceRef === input.sourceRef && previous.state !== input.state))) return previous
      const loopId = previous?.loopId ?? 'loop_' + createHash('sha256').update(input.owner + '|' + input.dedupeKey).digest('hex').slice(0, 18)
      const { sqlState, unifiedState } = toOpenLoopSqlState(input.state)
      const priority = input.priority ?? 'P2'
      this.records.upsertRecord({
        loopId, owner: input.owner, stream: input.streamId, dedupeKey: row ? String(row.dedupe_key) : key,
        state: sqlState, unifiedState, kind: input.direction === 'waiting_on' ? 'waiting_for' : 'commitment',
        direction: input.direction, title: input.title.slice(0, 160), summary: input.sourceQuote.slice(0, 280),
        sourceQuote: input.sourceQuote.slice(0, 280), sourceRef: input.sourceRef,
        counterparty: input.counterpartyId, dueAt: input.dueAt, entityKey: input.entityKey ?? input.situationId ?? input.streamId,
        urgency: priorityToUrgency(priority), originSource: input.originSource ?? 'perception_bridge', originId: loopId,
        openedAt: input.timestampMs, nowMs: input.timestampMs,
        metadata: { ...(input.situationId ? { situationId: input.situationId } : {}), audienceScope: input.audienceScope,
          accountId: input.accountId, grantVersion: input.grantVersion, sensitivity: input.sensitivity ?? 'unknown',
          priority, category: input.category ?? 'general', rawDedupeKey: input.dedupeKey, situationLoopState: input.state },
      })
      return this.getById(loopId)!
    })
  }

  listLoops(owner: string, opts: { situationId?: string; situationIds?: readonly string[]; states?: readonly LoopState[] } = {}): SituationLoopRecord[] {
    const rows = this.db.prepare(`SELECT * FROM open_loops WHERE owner=? AND origin_source <> 'responsibility'
      AND (? IS NULL OR json_extract(metadata_json,'$.situationId')=?) ORDER BY updated_at DESC`)
      .all(owner, opts.situationId ?? null, opts.situationId ?? null)
    return rows.map(mapOpenLoopRowToSituationLoop).filter(loop =>
      (!opts.situationIds?.length || (loop.situationId !== null && opts.situationIds.includes(loop.situationId)))
      && (!opts.states?.length || opts.states.includes(loop.state)))
  }

  attachVoiceEvidence(event: ChatPerceptionEvent, situationId: string): SituationLoopRecord[] {
    const meetingId = event.streamId.slice('meeting:'.length)
    const rows = this.db.prepare(`SELECT loop_id, source_quote FROM open_loops
      WHERE owner=? AND source_ref=? AND json_extract(metadata_json,'$.meetingId')=?`)
      .all(event.owner, 'voice:' + meetingId, meetingId)
    const text = event.text.trim().toLowerCase()
    const attached: SituationLoopRecord[] = []
    for (const row of rows) {
      const quote = String(row.source_quote ?? '').trim().toLowerCase()
      if (!quote || !text.includes(quote)) continue
      const id = String(row.loop_id)
      this.db.prepare(`UPDATE open_loops SET metadata_json=json_set(metadata_json,
        '$.situationId', ?, '$.audienceScope', ?, '$.situationStreamId', ?) WHERE loop_id=? AND owner=?`)
        .run(situationId, event.audienceScope, event.streamId, id, event.owner)
      attached.push(this.getById(id)!)
    }
    return attached
  }

  idsForStream(owner: string, stream: string): string[] {
    return this.db.prepare(`SELECT DISTINCT json_extract(metadata_json,'$.situationId') AS id FROM open_loops
      WHERE owner=? AND stream=? AND json_extract(metadata_json,'$.situationId') IS NOT NULL`).all(owner, stream).map(row => String(row.id))
  }

  apply(candidates: readonly LoopCandidate[]): LoopMutationSummary {
    const result: LoopMutationSummary = { upsertedLoops: [], resolvedLoops: [], flippedToWaitingLoops: [], peerClaimedLoops: [] }
    if (!candidates.length) return result
    return this.records.withTx(() => {
      for (const candidate of candidates) {
        if ('input' in candidate) {
          const loop = this.upsertLoop(candidate.input)
          if (loop.state === candidate.input.state) result[candidate.effect].push(loop)
          continue
        }
        const { loop, at, claimedBy, resolution, state } = candidate
        const current = this.records.getUnifiedLoop(loop.loopId)
        if (!current || current.owner !== loop.owner || at < current.updatedAt || current.closedAt !== null) continue
        if (current.kind === 'obligation' || current.originSource === 'obligations') continue
        const { unifiedState } = toOpenLoopSqlState(state)
        const transition = this.records.transitionState(loop.owner, loop.loopId, unifiedState, { resolution, nowMs: at })
        if (!transition.ok) continue
        this.db.prepare(`UPDATE open_loops SET
          assignee=COALESCE(?,assignee),
          direction=CASE WHEN ?='waiting_other' THEN 'waiting_on' ELSE direction END,
          kind=CASE WHEN ?='waiting_other' THEN 'waiting_for' ELSE kind END,
          metadata_json=json_patch(metadata_json,?) WHERE owner=? AND loop_id=?`).run(
          claimedBy ?? null, state, state, JSON.stringify({ situationLoopState: state, ...(claimedBy ? { claimedByPeerId: claimedBy } : {}) }),
          loop.owner, loop.loopId,
        )
        result[candidate.effect].push(this.getById(loop.loopId)!)
      }
      return result
    })
  }
}
