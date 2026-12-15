import type { DatabaseSync } from 'node:sqlite'
import type { Obligation } from '../domain.ts'
import { briefingMigration, BriefingStore, changeGroup, scheduleBriefings } from './briefing-store.ts'
import {
  buildUnifiedBriefing,
  buildUnifiedBriefingAsync,
  ensureUnifiedBriefingsSchema,
} from './unified-briefing-builder.ts'
import {
  detectBriefingScenarioTrigger,
  formatBriefingSseFrame,
  type BriefingScenarioTrigger,
  type BriefingTriggerKind,
  type BuildUnifiedBriefingInput,
  type UnifiedBriefing,
  type UnifiedBriefingDataGaps,
  type UnifiedBriefingDreamRun,
  type UnifiedBriefingHarnessRun,
  type UnifiedBriefingItem,
  type UnifiedBriefingLearningProposal,
  type UnifiedBriefingMorningNote,
  type UnifiedBriefingPlanes,
  type UnifiedBriefingSseEvent,
} from './unified-briefing-types.ts'

export {
  briefingMigration,
  BriefingStore,
  buildUnifiedBriefing,
  buildUnifiedBriefingAsync,
  changeGroup,
  detectBriefingScenarioTrigger,
  ensureUnifiedBriefingsSchema,
  formatBriefingSseFrame,
  scheduleBriefings,
}
export type {
  BriefingScenarioTrigger,
  BriefingTriggerKind,
  BuildUnifiedBriefingInput,
  UnifiedBriefing,
  UnifiedBriefingDataGaps,
  UnifiedBriefingDreamRun,
  UnifiedBriefingHarnessRun,
  UnifiedBriefingItem,
  UnifiedBriefingLearningProposal,
  UnifiedBriefingMorningNote,
  UnifiedBriefingPlanes,
  UnifiedBriefingSseEvent,
}

export class UnifiedBriefingService {
  private readonly listeners = new Set<(ev: UnifiedBriefingSseEvent) => void>()
  private readonly history: UnifiedBriefing[] = []
  private readonly lastHashByOwner = new Map<string, string>()
  private readonly sequenceByOwner = new Map<string, number>()
  private readonly onNotify?: (briefing: UnifiedBriefing) => void
  private readonly db?: DatabaseSync
  private readonly summarize?: (briefing: UnifiedBriefing) => Promise<string | null | undefined> | string | null | undefined

  constructor(opts: {
    db?: DatabaseSync
    onNotify?: (briefing: UnifiedBriefing) => void
    summarize?: (briefing: UnifiedBriefing) => Promise<string | null | undefined> | string | null | undefined
  } = {}) {
    this.db = opts.db
    this.onNotify = opts.onNotify
    this.summarize = opts.summarize
    if (this.db) {
      ensureUnifiedBriefingsSchema(this.db)
      this.hydrateFromDb()
    }
  }

  private hydrateFromDb(): void {
    if (!this.db) return
    const rows = this.db.prepare(`
      SELECT owner, sequence, content_hash, payload_json
      FROM unified_briefings
      ORDER BY generated_at_ms DESC, sequence DESC
      LIMIT 100
    `).all()
    for (const row of rows) {
      try {
        const parsed = JSON.parse(String(row.payload_json)) as UnifiedBriefing
        this.history.push(parsed)
        const owner = String(row.owner)
        if (!this.lastHashByOwner.has(owner)) {
          this.lastHashByOwner.set(owner, String(row.content_hash))
        }
        const seq = Number(row.sequence)
        if (seq > (this.sequenceByOwner.get(owner) ?? 0)) {
          this.sequenceByOwner.set(owner, seq)
        }
      } catch {
        // Ignore corrupt historical row
      }
    }
  }

  private persistBriefing(briefing: UnifiedBriefing): void {
    if (!this.db) return
    const generatedAtMs = Date.parse(briefing.generatedAt) || Date.now()
    this.db.prepare(`
      INSERT OR REPLACE INTO unified_briefings(
        briefing_id, owner, trigger_kind, slot, sequence, content_hash, payload_json, generated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      briefing.briefingId,
      briefing.owner,
      briefing.trigger,
      briefing.slot,
      briefing.sequence,
      briefing.contentHash,
      JSON.stringify(briefing),
      generatedAtMs,
    )
  }

  subscribe(listener: (ev: UnifiedBriefingSseEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private commitCandidate(
    owner: string,
    nextSeq: number,
    candidate: UnifiedBriefing,
    opts: { forceEmit?: boolean } = {},
  ): { briefing: UnifiedBriefing; emitted: boolean } {
    const prevHash = this.lastHashByOwner.get(owner)

    if (!opts.forceEmit && prevHash === candidate.contentHash && this.history.length > 0) {
      const latest = this.history.find((b) => b.owner === owner) ?? candidate
      return { briefing: latest, emitted: false }
    }

    this.sequenceByOwner.set(owner, nextSeq)
    this.lastHashByOwner.set(owner, candidate.contentHash)
    this.history.unshift(candidate)
    if (this.history.length > 100) {
      this.history.length = 100
    }
    this.persistBriefing(candidate)

    const sseEvent: UnifiedBriefingSseEvent = {
      event: 'briefing.updated',
      id: candidate.briefingId,
      retry: 3_000,
      data: candidate,
    }
    for (const listener of this.listeners) {
      listener(sseEvent)
    }
    this.onNotify?.(candidate)

    return { briefing: candidate, emitted: true }
  }

  emit<T extends Obligation & { project?: string }>(
    input: BuildUnifiedBriefingInput<T>,
    opts: { forceEmit?: boolean } = {},
  ): { briefing: UnifiedBriefing; emitted: boolean } {
    const prevSeq = this.sequenceByOwner.get(input.owner) ?? 0
    const nextSeq = prevSeq + 1
    const candidate = buildUnifiedBriefing({ ...input, sequence: nextSeq })
    return this.commitCandidate(input.owner, nextSeq, candidate, opts)
  }

  async emitAsync<T extends Obligation & { project?: string }>(
    input: BuildUnifiedBriefingInput<T> & {
      summarize?: (briefing: UnifiedBriefing) => Promise<string | null | undefined> | string | null | undefined
    },
    opts: { forceEmit?: boolean } = {},
  ): Promise<{ briefing: UnifiedBriefing; emitted: boolean }> {
    const prevSeq = this.sequenceByOwner.get(input.owner) ?? 0
    const nextSeq = prevSeq + 1
    const summarize = input.summarize ?? this.summarize
    const candidate = await buildUnifiedBriefingAsync({
      ...input,
      sequence: nextSeq,
      ...(summarize ? { summarize } : {}),
    })
    return this.commitCandidate(input.owner, nextSeq, candidate, opts)
  }

  recent(owner?: string, limit = 20): UnifiedBriefing[] {
    const max = Math.max(1, limit)
    if (this.db) {
      const rows = owner
        ? this.db.prepare(`
            SELECT payload_json FROM unified_briefings
            WHERE owner = ?
            ORDER BY generated_at_ms DESC, sequence DESC
            LIMIT ?
          `).all(owner, max)
        : this.db.prepare(`
            SELECT payload_json FROM unified_briefings
            ORDER BY generated_at_ms DESC, sequence DESC
            LIMIT ?
          `).all(max)
      const persisted = rows
        .map((r) => {
          try {
            return JSON.parse(String(r.payload_json)) as UnifiedBriefing
          } catch {
            return null
          }
        })
        .filter((b): b is UnifiedBriefing => b !== null)
      if (persisted.length > 0) return persisted
    }
    const filtered = owner ? this.history.filter((b) => b.owner === owner) : this.history
    return filtered.slice(0, max)
  }
}
