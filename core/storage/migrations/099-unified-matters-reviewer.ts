import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'
import { extractSpecificTokens } from '../../perception/indexing/cjk-fts.ts'

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name=?").get(name))
}

function hasColumn(db: DatabaseSync, table: string, col: string): boolean {
  if (!hasTable(db, table)) return false
  return Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(col))
}

/**
 * Idempotent schema installer for Migration 099:
 * - Authoritative Unified Matter Ledger (`matters`, `matter_fts`, `matter_timers`, `matter_relations`)
 * - Frame exclusions, frame overrides, and schedule acknowledgments (`clue_frame_exclusions`, `task_frame_assignments`, `task_schedule_acks`)
 * - Independent Out-of-Band Action Reviewer audit log (`outbound_review_audits`)
 * - Readable 1-sentence owner rules (`owner_plaintext_rules`)
 * - Persisted runtime outbound mode & breaker config (`outbound_runtime_config`)
 * - Sampled shadow drafting & autonomy calibration (`shadow_drafts`, `session_autonomy_calibrations`)
 */
export function ensureUnifiedMattersReviewerSchema(
  db: DatabaseSync,
  opts: { readonly skipAutoBackfill?: boolean } = {},
): void {
  const isNewMattersTable = !hasTable(db, 'matters')
  db.exec(`
    CREATE TABLE IF NOT EXISTS matters (
      matter_id TEXT NOT NULL,
      owner TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK(status IN ('pending_owner','waiting_other','in_progress','snoozed','resolved','cancelled','ignored')),
      urgency TEXT NOT NULL DEFAULT 'normal' CHECK(urgency IN ('low','normal','high')),
      category TEXT NOT NULL DEFAULT 'work' CHECK(category IN ('work','life')),
      primary_session_id TEXT,
      session_ids_json TEXT NOT NULL DEFAULT '[]',
      source_ids_json TEXT NOT NULL DEFAULT '[]',
      counterpart_refs_json TEXT NOT NULL DEFAULT '[]',
      entity_refs_json TEXT NOT NULL DEFAULT '[]',
      facets_json TEXT NOT NULL DEFAULT '[]',
      clue_frame_id TEXT,
      excluded_clue_frame_ids_json TEXT NOT NULL DEFAULT '[]',
      linked_harness_task_id TEXT,
      due_at_ms INTEGER,
      snoozed_until_ms INTEGER,
      reschedule_json TEXT,
      evidence_json TEXT NOT NULL DEFAULT '[]',
      touched_by_untrusted_source INTEGER NOT NULL DEFAULT 0,
      legacy_origin TEXT,
      legacy_id TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      resolved_at_ms INTEGER,
      resolution_reason TEXT,
      resume_status TEXT,
      PRIMARY KEY(owner, matter_id)
    ) STRICT;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_matters_owner_matter_id
      ON matters(owner, matter_id);
    CREATE INDEX IF NOT EXISTS idx_matters_owner_status
      ON matters(owner, status, updated_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_matters_owner_clue
      ON matters(owner, clue_frame_id);
    CREATE INDEX IF NOT EXISTS idx_matters_owner_session
      ON matters(owner, primary_session_id);
    CREATE INDEX IF NOT EXISTS idx_matters_owner_legacy
      ON matters(owner, legacy_origin, legacy_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS matter_fts USING fts5(
      matter_id UNINDEXED,
      owner UNINDEXED,
      title,
      summary,
      facets,
      entity_refs,
      tokenize='unicode61'
    );

    CREATE TABLE IF NOT EXISTS matter_timers (
      timer_id TEXT NOT NULL,
      owner TEXT NOT NULL,
      matter_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('follow_up','periodic','reminder','proactive_opening','subscription_renewal')),
      due_at_ms INTEGER NOT NULL,
      repeat_interval_ms INTEGER,
      note TEXT,
      status TEXT NOT NULL CHECK(status IN ('scheduled','fired','cancelled_with_matter')),
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY(owner, timer_id),
      FOREIGN KEY(owner, matter_id) REFERENCES matters(owner, matter_id) ON DELETE CASCADE
    ) STRICT;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_matter_timers_owner_timer_id
      ON matter_timers(owner, timer_id);

    CREATE INDEX IF NOT EXISTS idx_matter_timers_matter
      ON matter_timers(owner, matter_id, status);
    CREATE INDEX IF NOT EXISTS idx_matter_timers_due
      ON matter_timers(owner, status, due_at_ms);

    CREATE TABLE IF NOT EXISTS matter_relations (
      owner TEXT NOT NULL,
      from_matter_id TEXT NOT NULL,
      to_matter_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('wait','order','conflict')),
      origin TEXT NOT NULL CHECK(origin IN ('agent','owner','reply','removed')),
      reason_quote TEXT,
      event_ref TEXT,
      enforced_on_outbound INTEGER NOT NULL DEFAULT 1,
      baseline_due_at_ms INTEGER,
      had_baseline_date INTEGER NOT NULL DEFAULT 0,
      schedule_acked_at_ms INTEGER,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY(owner, from_matter_id, to_matter_id, kind),
      CHECK(from_matter_id <> to_matter_id),
      CHECK(kind <> 'conflict' OR from_matter_id < to_matter_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_matter_relations_to
      ON matter_relations(owner, to_matter_id, kind);

    CREATE TABLE IF NOT EXISTS clue_frame_exclusions (
      owner TEXT NOT NULL,
      item_id TEXT NOT NULL,
      frame_id TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT 'owner_detached',
      created_at_ms INTEGER NOT NULL,
      PRIMARY KEY(owner, item_id, frame_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_clue_frame_exclusions_frame
      ON clue_frame_exclusions(owner, frame_id);

    CREATE TABLE IF NOT EXISTS task_frame_assignments (
      owner TEXT NOT NULL,
      item_id TEXT NOT NULL,
      frame_id TEXT NOT NULL,
      assigned_at INTEGER NOT NULL,
      PRIMARY KEY(owner, item_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_task_frame_assignments_frame
      ON task_frame_assignments(owner, frame_id);

    CREATE TABLE IF NOT EXISTS task_schedule_acks (
      owner TEXT NOT NULL,
      predecessor TEXT NOT NULL,
      successor TEXT NOT NULL,
      acked_due_at TEXT NOT NULL,
      acked_at INTEGER NOT NULL,
      PRIMARY KEY(owner, predecessor, successor)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS outbound_review_audits (
      review_id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      intent_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      matter_id TEXT,
      drafter_context_id TEXT NOT NULL,
      approved INTEGER NOT NULL,
      requested_level TEXT NOT NULL,
      effective_level TEXT NOT NULL,
      redlines_json TEXT NOT NULL DEFAULT '[]',
      cited_rule_ids_json TEXT NOT NULL DEFAULT '[]',
      cited_fact_ids_json TEXT NOT NULL DEFAULT '[]',
      citations_json TEXT NOT NULL DEFAULT '[]',
      explanation TEXT NOT NULL DEFAULT '',
      reviewer_model_id TEXT NOT NULL,
      isolated_clean_context INTEGER NOT NULL DEFAULT 1,
      reviewed_at_ms INTEGER NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_outbound_review_audits_intent
      ON outbound_review_audits(owner, intent_key, reviewed_at_ms DESC);

    CREATE TABLE IF NOT EXISTS owner_plaintext_rules (
      rule_id TEXT NOT NULL,
      owner TEXT NOT NULL,
      text TEXT NOT NULL,
      scope TEXT NOT NULL CHECK(scope IN ('global','session','source')),
      target_id TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY(owner, rule_id)
    ) STRICT;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_owner_plaintext_rules_owner_id
      ON owner_plaintext_rules(owner, rule_id);
    CREATE INDEX IF NOT EXISTS idx_owner_plaintext_rules_owner
      ON owner_plaintext_rules(owner, active, scope);

    CREATE TABLE IF NOT EXISTS outbound_runtime_config (
      owner TEXT PRIMARY KEY,
      live_writes INTEGER NOT NULL DEFAULT 1,
      allow_risk_auto_send INTEGER NOT NULL DEFAULT 0,
      max_consecutive_auto_sends INTEGER NOT NULL DEFAULT 2,
      max_consecutive_failures INTEGER NOT NULL DEFAULT 3,
      breaker_cooldown_ms INTEGER NOT NULL DEFAULT 1800000,
      updated_at_ms INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS shadow_drafts (
      shadow_id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      session_id TEXT NOT NULL,
      inbound_event_id TEXT NOT NULL,
      session_level TEXT NOT NULL,
      draft_text TEXT NOT NULL,
      owner_reply_event_id TEXT,
      owner_reply_text TEXT,
      similarity_score REAL,
      matched INTEGER,
      created_at_ms INTEGER NOT NULL,
      compared_at_ms INTEGER,
      UNIQUE(owner, session_id, inbound_event_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_shadow_drafts_session
      ON shadow_drafts(owner, session_id, created_at_ms DESC);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_shadow_drafts_owner_reply
      ON shadow_drafts(owner, session_id, owner_reply_event_id)
      WHERE owner_reply_event_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS session_autonomy_calibrations (
      calibration_id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      session_id TEXT NOT NULL,
      current_level TEXT NOT NULL,
      recommended_level TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('suggest_one_click_upgrade','applied_automatic_downgrade')),
      trigger TEXT NOT NULL CHECK(trigger IN ('sustained_shadow_match','owner_undo','heavy_owner_edit')),
      compared_sample_count INTEGER NOT NULL DEFAULT 0,
      shadow_match_rate REAL,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','accepted','dismissed','applied')),
      evaluated_at_ms INTEGER NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_session_autonomy_calibrations_session
      ON session_autonomy_calibrations(owner, session_id, evaluated_at_ms DESC);
  `)
  if (!hasColumn(db, 'matters', 'resume_status')) db.exec('ALTER TABLE matters ADD COLUMN resume_status TEXT')
  // Major #9: Run idempotent legacy backfill automatically when `matters` initializes freshly.
  if (isNewMattersTable && !opts.skipAutoBackfill) {
    backfillLegacyLedgersToMatters(db)
  }
}

function mapLegacyOpenLoopStatus(state: string): string {
  switch (state) {
    case 'pending_me': return 'pending_owner'
    case 'waiting_other': return 'waiting_other'
    case 'snoozed': return 'snoozed'
    case 'done':
    case 'answered_unverified':
    case 'peer_claimed': return 'resolved'
    case 'ignored': return 'ignored'
    default: return 'pending_owner'
  }
}

function mapLegacyUrgency(urgency: string | null | undefined): 'low' | 'normal' | 'high' {
  if (urgency === 'immediate' || urgency === 'high') return 'high'
  if (urgency === 'fyi' || urgency === 'low') return 'low'
  return 'normal'
}

/**
 * One-time idempotent backfill of legacy `open_loops`, `responsibility_loops`, and `chat_signals`
 * into the authoritative `matters` table, plus retirement of dead `situation_edges` BLOCKS/FOLLOWS
 * and `pending_intent_anchors`.
 */
export function backfillLegacyLedgersToMatters(db: DatabaseSync, nowMs = Date.now()): void {
  ensureUnifiedMattersReviewerSchema(db, { skipAutoBackfill: true })

  const insertMatter = db.prepare(`
    INSERT OR IGNORE INTO matters (
      matter_id, owner, title, summary, status, urgency, category,
      primary_session_id, session_ids_json, source_ids_json, counterpart_refs_json,
      entity_refs_json, facets_json, clue_frame_id, excluded_clue_frame_ids_json,
      due_at_ms, snoozed_until_ms, evidence_json, touched_by_untrusted_source,
      legacy_origin, legacy_id, created_at_ms, updated_at_ms, resolved_at_ms, resolution_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
  `)
  const insertFts = hasTable(db, 'matter_fts')
    ? db.prepare('INSERT INTO matter_fts (matter_id, owner, title, summary, facets) VALUES (?, ?, ?, ?, ?)')
    : null
  const deleteFts = hasTable(db, 'matter_fts')
    ? db.prepare('DELETE FROM matter_fts WHERE owner = ? AND matter_id = ?')
    : null

  const buildFacets = (title: string, summary: string, entityRefs: readonly string[]) => {
    const tokens = new Set<string>([
      ...extractSpecificTokens(`${title} ${summary}`),
      ...entityRefs.map(r => r.trim().toLowerCase()).filter(Boolean),
    ])
    return [...tokens].slice(0, 64)
  }

  // Blocker #2: Only write `matter_fts` AFTER `INSERT OR IGNORE` confirms insertion (`changes > 0`)!
  const writeFtsRow = (matterId: string, owner: string, title: string, summary: string, facets: readonly string[]) => {
    if (!insertFts || !deleteFts) return
    deleteFts.run(owner, matterId)
    insertFts.run(
      matterId,
      owner,
      `${title} ${extractSpecificTokens(title).join(' ')}`.trim(),
      `${summary} ${extractSpecificTokens(summary).join(' ')}`.trim(),
      facets.join(' '),
    )
  }

  if (hasTable(db, 'open_loops')) {
    const hasOrigin = hasColumn(db, 'open_loops', 'origin_source')
    const hasOriginId = hasColumn(db, 'open_loops', 'origin_id')
    const hasDue = hasColumn(db, 'open_loops', 'due_at')
    const hasSla = hasColumn(db, 'open_loops', 'sla_due_at')
    const hasSnoozeUntil = hasColumn(db, 'open_loops', 'snooze_until')
    const hasSnoozedUntil = !hasSnoozeUntil && hasColumn(db, 'open_loops', 'snoozed_until')
    const hasSit = hasColumn(db, 'open_loops', 'situation_id')
    const hasEntity = hasColumn(db, 'open_loops', 'entity_key')
    const hasSummary = hasColumn(db, 'open_loops', 'summary')
    const hasUrgency = hasColumn(db, 'open_loops', 'urgency')
    const hasConv = hasColumn(db, 'open_loops', 'conversation_key')
    const hasCounterparty = hasColumn(db, 'open_loops', 'counterparty')
    const hasCounterpartyId = hasColumn(db, 'open_loops', 'counterparty_id')

    const rows = db.prepare(`
      SELECT loop_id, owner, title, state, stream, opened_at, updated_at, closed_at, source_ref
        ${hasSummary ? ', summary' : ''}
        ${hasUrgency ? ', urgency' : ''}
        ${hasDue ? ', due_at' : ''}
        ${hasSla ? ', sla_due_at' : ''}
        ${hasSnoozeUntil ? ', snooze_until AS snoozed_until' : hasSnoozedUntil ? ', snoozed_until' : ''}
        ${hasSit ? ', situation_id' : ''}
        ${hasEntity ? ', entity_key' : ''}
        ${hasConv ? ', conversation_key' : ''}
        ${hasCounterparty ? ', counterparty' : ''}
        ${hasCounterpartyId ? ', counterparty_id' : ''}
        ${hasOrigin ? ', origin_source' : ''}
        ${hasOriginId ? ', origin_id' : ''}
      FROM open_loops
      WHERE 1=1
        ${hasOrigin ? "AND COALESCE(origin_source, '') NOT IN ('responsibility','funnel_candidates')" : ''}
        ${hasColumn(db, 'open_loops', 'kind') ? "AND kind <> 'candidate'" : ''}
        ${hasColumn(db, 'open_loops', 'superseded_by_id') ? 'AND superseded_by_id IS NULL' : ''}
    `).all() as Array<Record<string, unknown>>

    for (const row of rows) {
      const loopId = String(row.loop_id)
      const originId = typeof row.origin_id === 'string' && row.origin_id ? row.origin_id : loopId
      const owner = String(row.owner)
      const status = mapLegacyOpenLoopStatus(String(row.state ?? 'pending_me'))
      const createdAt = Number(row.opened_at ?? nowMs)
      const updatedAt = Number(row.updated_at ?? createdAt)
      const resolvedAt = status === 'resolved' || status === 'ignored'
        ? Number(row.closed_at ?? updatedAt)
        : null
      const dueAt = row.due_at != null ? Number(row.due_at) : row.sla_due_at != null ? Number(row.sla_due_at) : null
      const snoozedUntil = row.snoozed_until != null ? Number(row.snoozed_until) : null
      const streamRef = typeof row.stream === 'string' && row.stream ? row.stream : null
      const convKey = typeof row.conversation_key === 'string' && row.conversation_key ? row.conversation_key : null
      const sessionId = convKey ?? streamRef
      const sessionIds = [...new Set([convKey, streamRef].filter((v): v is string => Boolean(v)))]
      const entityRefs = [
        typeof row.entity_key === 'string' ? row.entity_key : null,
        typeof row.source_ref === 'string' ? row.source_ref : null,
        originId !== loopId ? originId : null,
      ].filter((v): v is string => Boolean(v))
      const cp = typeof row.counterparty === 'string' && row.counterparty
        ? row.counterparty
        : typeof row.counterparty_id === 'string' && row.counterparty_id
          ? row.counterparty_id
          : null
      const counterparts = cp ? [cp] : []
      const sources = typeof row.origin_source === 'string' && row.origin_source ? [row.origin_source] : ['open_loops']

      const titleText = String(row.title ?? '').slice(0, 240) || 'Untitled matter'
      const summaryText = String(row.summary ?? '')
      const dedupRefs = [...new Set(entityRefs)]
      const facets = buildFacets(titleText, summaryText, dedupRefs)
      const insRes = insertMatter.run(
        loopId,
        owner,
        titleText,
        summaryText,
        status,
        mapLegacyUrgency(typeof row.urgency === 'string' ? row.urgency : undefined),
        'work',
        sessionId,
        JSON.stringify(sessionIds),
        JSON.stringify(sources),
        JSON.stringify(counterparts),
        JSON.stringify(dedupRefs),
        JSON.stringify(facets),
        typeof row.situation_id === 'string' ? row.situation_id : null,
        dueAt,
        snoozedUntil,
        JSON.stringify(typeof row.source_ref === 'string' && row.source_ref
          ? [{ sourceId: sources[0], ref: row.source_ref, observedAtMs: createdAt }]
          : []),
        'open_loops',
        originId,
        createdAt,
        updatedAt,
        resolvedAt,
        status === 'resolved' ? 'completed' : status === 'ignored' ? 'owner_dismissed' : null,
      )
      if (Number(insRes.changes ?? 0) > 0) writeFtsRow(loopId, owner, titleText, summaryText, facets)
    }
  }

  if (hasTable(db, 'responsibility_loops')) {
    const hasActions = hasTable(db, 'obligation_actions') && hasColumn(db, 'obligation_actions', 'obligation') && hasColumn(db, 'obligation_actions', 'payload')
    const readActions = hasActions
      ? db.prepare('SELECT payload FROM obligation_actions WHERE owner = ? AND obligation = ? ORDER BY seq DESC LIMIT 1')
      : null
    const hasChangedCol = hasColumn(db, 'responsibility_loops', 'changed')
    const hasRecordedCol = !hasChangedCol && hasColumn(db, 'responsibility_loops', 'recorded_at')
    const timeColExpr = hasChangedCol ? ', changed AS recorded_at' : hasRecordedCol ? ', recorded_at' : ''
    const rows = db.prepare(`
      SELECT id, owner, capability, entity, phase, data${timeColExpr}
      FROM responsibility_loops
      WHERE phase <> 'released'
    `).all() as Array<Record<string, unknown>>

    for (const row of rows) {
      let title = String(row.entity ?? row.id)
      let category: 'work' | 'life' = 'work'
      let dueAtMs: number | null = null
      const counterparts: string[] = []
      try {
        const parsed = JSON.parse(String(row.data ?? '{}')) as {
          conclusion?: string
          category?: string
          dueAt?: string
          counterparty?: { ref?: string }
        }
        if (parsed.conclusion) title = parsed.conclusion
        if (parsed.category === 'life') category = 'life'
        if (parsed.dueAt && Number.isFinite(Date.parse(parsed.dueAt))) dueAtMs = Date.parse(parsed.dueAt)
        if (parsed.counterparty?.ref) counterparts.push(parsed.counterparty.ref)
      } catch {
        // ignore malformed legacy payload
      }
      const id = String(row.id)
      const owner = String(row.owner)
      const phase = String(row.phase ?? 'pending_me')
      let status = phase === 'done' ? 'resolved' : phase === 'waiting_other' ? 'waiting_other' : 'pending_owner'
      let snoozedUntilMs: number | null = null
      // Major #12 (M4): Replay latest `obligation_actions` payload with expiry/supersession semantics
      // (never treating expired snoozes or unsnooze actions as permanent `ignored`!).
      const latestAct = readActions?.get(owner, id) as { payload?: string } | undefined
      if (latestAct?.payload && status !== 'resolved') {
        try {
          const act = JSON.parse(String(latestAct.payload)) as { action?: string; until?: { time?: string } }
          if (act.action === 'ignore') {
            status = 'ignored'
          } else if (act.action === 'snooze' && act.until?.time) {
            const untilMs = Date.parse(act.until.time)
            if (Number.isFinite(untilMs) && untilMs > nowMs) {
              snoozedUntilMs = untilMs
              status = 'snoozed'
            }
          }
        } catch {
          // ignore malformed legacy action payload
        }
      }
      const recordedMs = Number.isFinite(Date.parse(String(row.recorded_at ?? '')))
        ? Date.parse(String(row.recorded_at))
        : nowMs
      const titleText = title.slice(0, 240)
      const entityRef = String(row.entity ?? id)
      const facets = buildFacets(titleText, '', [entityRef])
      const insResp = insertMatter.run(
        id,
        owner,
        titleText,
        '',
        status,
        'normal',
        category,
        null,
        '[]',
        JSON.stringify([String(row.capability ?? 'responsibility')]),
        JSON.stringify(counterparts),
        JSON.stringify([entityRef]),
        JSON.stringify(facets),
        null,
        dueAtMs,
        snoozedUntilMs,
        JSON.stringify([{ sourceId: String(row.capability ?? 'responsibility'), ref: entityRef, observedAtMs: recordedMs }]),
        'responsibility_loops',
        id,
        recordedMs,
        recordedMs,
        status === 'resolved' || status === 'ignored' ? recordedMs : null,
        status === 'resolved' ? 'source_resolved' : status === 'ignored' ? 'owner_dismissed' : null,
      )
      if (Number(insResp.changes ?? 0) > 0) writeFtsRow(id, owner, titleText, '', facets)
    }
  }

  // Major #6 fix: also backfill legacy `chat_signals` into `matters` with facets & FTS5 indexing.
  if (hasTable(db, 'chat_signals')) {
    const hasReadingItems = hasTable(db, 'reading_items')
    // A judgement the owner took back is still in the table; it must not close the matter again.
    const standing = hasColumn(db, 'obligation_actions', 'chat_scope')
      ? `WHERE NOT EXISTS (SELECT 1 FROM obligation_actions a WHERE a.obligation = c.item AND a.chat_scope = c.scope
          AND a.chat_version = c.version AND a.chat_root = c.root AND a.payload->>'action' = 'undo_progress'
          AND a.payload->>'event' = c.anchor AND json_extract(c.data, '$.signal.progress') IS NOT NULL)`
      : ''
    const signalRows = (hasReadingItems
      ? db.prepare(`
          SELECT c.item, c.scope, c.version, c.anchor, c.root, c.data, r.owner, r.session, r.source
          FROM chat_signals c
          LEFT JOIN reading_items r ON r.scope = c.scope AND r.version = c.version AND r.event = c.root
          ${standing}
          ORDER BY c.rowid ASC
        `).all()
      : db.prepare(`SELECT c.item, c.scope, c.version, c.anchor, c.root, c.data FROM chat_signals c ${standing} ORDER BY c.rowid ASC`).all()
    ) as Array<Record<string, unknown>>

    const grouped = new Map<string, {
      itemId: string
      owner: string
      title: string
      summary: string
      status: string
      urgency: 'low' | 'normal' | 'high'
      category: 'work' | 'life'
      sessionId: string | null
      sourceId: string
      counterparts: Set<string>
      entityRefs: Set<string>
      dueAtMs: number | null
      createdAtMs: number
      updatedAtMs: number
      resolvedAtMs: number | null
      evidence: Array<{ sourceId: string; sessionId?: string; ref: string; excerpt?: string; observedAtMs: number }>
    }>()

    for (const row of signalRows) {
      let parsed: { signal?: Record<string, unknown> }
      try {
        parsed = JSON.parse(String(row.data ?? '{}')) as { signal?: Record<string, unknown> }
      } catch {
        continue
      }
      const sig = parsed.signal
      if (!sig) continue
      const itemId = String(row.item)
      const owner = typeof row.owner === 'string' && row.owner ? row.owner : 'owner'
      const sourceId = typeof row.source === 'string' && row.source ? row.source : 'chat'
      const sessionId = typeof row.session === 'string' && row.session ? row.session : null
      const kind = String(sig.kind ?? 'request')
      const atMs = typeof sig.at === 'string' && Number.isFinite(Date.parse(sig.at)) ? Date.parse(sig.at) : nowMs
      const dueAtMs = typeof sig.dueAt === 'string' && Number.isFinite(Date.parse(sig.dueAt)) ? Date.parse(sig.dueAt) : null
      const summary = typeof sig.summary === 'string' ? sig.summary : ''
      const quote = typeof sig.quote === 'string' ? sig.quote : ''
      const peer = typeof sig.peer === 'string' && sig.peer ? sig.peer : null
      const anchor = String(row.anchor)
      const hasEvents = hasTable(db, 'events')
      const evIsSelf = hasEvents
        ? (db.prepare("SELECT json_extract(data, '$.isSelf') AS is_self FROM events WHERE id = ? LIMIT 1").get(anchor) as { is_self?: number } | undefined)?.is_self
        : undefined
      // Major #12 (M4): Incoming peer commitments (`kind === 'commitment'` where source message is not owner's)
      // backfill as `waiting_other`, NOT `pending_owner`!
      const isWaitingStatus = kind === 'waiting' || (kind === 'commitment' && evIsSelf === 0)

      // Blocker #2: Group strictly by `(owner, itemId)` so Owner B's signals NEVER merge into Owner A's matter!
      const groupKey = `${owner}\0${itemId}`
      const acc = grouped.get(groupKey) ?? {
        itemId,
        owner,
        title: (summary || quote || itemId).slice(0, 240),
        summary: quote.slice(0, 240),
        status: isWaitingStatus ? 'waiting_other' : 'pending_owner',
        urgency: mapLegacyUrgency(typeof sig.urgency === 'string' ? sig.urgency : undefined),
        category: kind === 'life' ? 'life' as const : 'work' as const,
        sessionId,
        sourceId,
        counterparts: new Set<string>(),
        entityRefs: new Set<string>([`chat:${itemId}`, anchor]),
        dueAtMs,
        createdAtMs: atMs,
        updatedAtMs: atMs,
        resolvedAtMs: null,
        evidence: [],
      }

      if (peer) acc.counterparts.add(peer)
      acc.entityRefs.add(anchor)
      acc.updatedAtMs = Math.max(acc.updatedAtMs, atMs)
      if (dueAtMs !== null) acc.dueAtMs = dueAtMs
      if (summary && acc.title === itemId) acc.title = summary.slice(0, 240)
      if (kind === 'resolution') {
        acc.status = 'resolved'
        acc.resolvedAtMs = atMs
      } else if (kind === 'waiting' && acc.status !== 'resolved') {
        acc.status = 'waiting_other'
      }
      acc.evidence.push({
        sourceId,
        ...(sessionId ? { sessionId } : {}),
        ref: anchor,
        ...(quote ? { excerpt: quote.slice(0, 240) } : {}),
        observedAtMs: atMs,
      })
      grouped.set(groupKey, acc)
    }

    for (const acc of grouped.values()) {
      const { itemId } = acc
      const entityRefs = [...acc.entityRefs]
      const facets = buildFacets(acc.title, acc.summary, entityRefs)
      const insChat = insertMatter.run(
        itemId,
        acc.owner,
        acc.title,
        acc.summary,
        acc.status,
        acc.urgency,
        acc.category,
        acc.sessionId,
        JSON.stringify(acc.sessionId ? [acc.sessionId] : []),
        JSON.stringify([acc.sourceId]),
        JSON.stringify([...acc.counterparts]),
        JSON.stringify(entityRefs),
        JSON.stringify(facets),
        null,
        acc.dueAtMs,
        null,
        JSON.stringify(acc.evidence.slice(-20)),
        'chat_signals',
        itemId,
        acc.createdAtMs,
        acc.updatedAtMs,
        acc.resolvedAtMs,
        acc.status === 'resolved' ? 'completed' : null,
      )
      if (Number(insChat.changes ?? 0) > 0) writeFtsRow(itemId, acc.owner, acc.title, acc.summary, facets)
    }
  }

  // Major #9: Backfill existing `task_lines` into `matter_relations` idempotently.
  if (hasTable(db, 'task_lines')) {
    const lineRows = db.prepare(
      "SELECT owner, predecessor, successor, kind, origin, scheduled_at, changed_at FROM task_lines WHERE origin <> 'removed'",
    ).all() as Array<{
      owner: string; predecessor: string; successor: string; kind: string; origin: string
      scheduled_at: string | null; changed_at: number
    }>
    const insertRel = db.prepare(`
      INSERT OR IGNORE INTO matter_relations (
        owner, from_matter_id, to_matter_id, kind, origin, enforced_on_outbound,
        baseline_due_at_ms, had_baseline_date, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
    `)
    for (const r of lineRows) {
      const schedMs = r.scheduled_at && Number.isFinite(Date.parse(r.scheduled_at)) ? Date.parse(r.scheduled_at) : null
      insertRel.run(
        String(r.owner), String(r.predecessor), String(r.successor), String(r.kind), String(r.origin),
        schedMs, schedMs !== null ? 1 : 0, Number(r.changed_at ?? nowMs),
      )
    }
  }

  // Retire dead clue-level BLOCKS/FOLLOWS edges and legacy pending_intent_anchors.
  if (hasTable(db, 'situation_edges')) {
    db.prepare(`
      UPDATE situation_edges
      SET t_expired_at = COALESCE(t_expired_at, ?),
          t_valid_to = COALESCE(t_valid_to, ?)
      WHERE relation_kind IN ('BLOCKS', 'FOLLOWS') AND t_expired_at IS NULL
    `).run(nowMs, nowMs)
  }
  if (hasTable(db, 'pending_intent_anchors')) {
    db.prepare('DELETE FROM pending_intent_anchors').run()
  }
}

export const unifiedMattersReviewerMigration: Migration = {
  id: '099-unified-matters-reviewer',
  dependsOn: ['097-reading-digest-tries'],
  sql: '',
  run(db) {
    ensureUnifiedMattersReviewerSchema(db)
    backfillLegacyLedgersToMatters(db)
  },
}
