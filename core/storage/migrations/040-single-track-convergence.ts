import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'
import { ensureQuickMutesSchema } from './knowledge-v3.ts'
import { ensureOpenLoopsSchema, ensurePolicyAndChannelsSchema } from './outbound-and-proactivity.ts'

export const OPEN_LOOPS_TYPED_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  { name: 'origin_source', ddl: "origin_source TEXT NOT NULL DEFAULT 'open_loops'" },
  { name: 'origin_id', ddl: 'origin_id TEXT' },
  { name: 'unified_state', ddl: 'unified_state TEXT' },
  { name: 'kind', ddl: "kind TEXT NOT NULL DEFAULT 'obligation'" },
  { name: 'due_at', ddl: 'due_at INTEGER' },
  { name: 'sla_due_at', ddl: 'sla_due_at INTEGER' },
  { name: 'source_ref', ddl: 'source_ref TEXT' },
  { name: 'counterparty', ddl: 'counterparty TEXT' },
  { name: 'snooze_until', ddl: 'snooze_until INTEGER' },
  { name: 'resolution', ddl: 'resolution TEXT' },
  { name: 'pre_draft_json', ddl: 'pre_draft_json TEXT' },
  { name: 'entity_key', ddl: 'entity_key TEXT' },
  { name: 'project', ddl: 'project TEXT' },
  { name: 'confidence', ddl: 'confidence TEXT' },
  { name: 'urgency', ddl: 'urgency TEXT' },
  { name: 'tier', ddl: 'tier TEXT' },
  { name: 'conversation_key', ddl: 'conversation_key TEXT' },
  { name: 'assignee', ddl: 'assignee TEXT' },
  { name: 'summary', ddl: 'summary TEXT' },
  { name: 'metadata_json', ddl: "metadata_json TEXT NOT NULL DEFAULT '{}'" },
]

export function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = ?")
    .get(tableName) as { ok?: number } | undefined
  return row?.ok === 1
}

export function ensureOpenLoopsUnifiedColumns(db: DatabaseSync): void {
  ensureOpenLoopsSchema(db)
  const existingCols = new Set(
    db.prepare('PRAGMA table_info(open_loops)').all().map(row => String(row.name)),
  )
  for (const col of OPEN_LOOPS_TYPED_COLUMNS) {
    if (!existingCols.has(col.name)) {
      db.exec(`ALTER TABLE open_loops ADD COLUMN ${col.ddl};`)
    }
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_open_loops_sla ON open_loops(owner, state, sla_due_at);
    CREATE INDEX IF NOT EXISTS idx_open_loops_entity ON open_loops(owner, entity_key);
    CREATE INDEX IF NOT EXISTS idx_open_loops_stream ON open_loops(owner, stream, state);
    UPDATE open_loops
    SET unified_state = state
    WHERE unified_state IS NULL;
  `)
}

function sqlTimestampMsExpr(expr: string): string {
  return `CASE
    WHEN (${expr}) IS NULL THEN NULL
    WHEN typeof(${expr}) = 'integer' THEN (${expr})
    WHEN typeof(${expr}) = 'real' THEN CAST((${expr}) AS INTEGER)
    WHEN typeof(${expr}) = 'text' AND (${expr}) NOT GLOB '*[^0-9]*' AND length(${expr}) > 0 THEN CAST((${expr}) AS INTEGER)
    WHEN typeof(${expr}) = 'text' AND unixepoch(${expr}, 'subsec') IS NOT NULL THEN CAST(ROUND(unixepoch(${expr}, 'subsec') * 1000) AS INTEGER)
    ELSE NULL
  END`
}

function backfillObligations(db: DatabaseSync): void {
  if (!tableExists(db, 'obligations')) return
  const dueAtExpr = sqlTimestampMsExpr("json_extract(data, '$.dueAt')")
  const slaDueAtExpr = sqlTimestampMsExpr("json_extract(data, '$.slaDueAt')")
  const snoozeUntilExpr = sqlTimestampMsExpr("json_extract(data, '$.snoozeUntil')")
  const sourceUpdatedExpr = sqlTimestampMsExpr('source_updated_at')
  const recordedAtExpr = sqlTimestampMsExpr('recorded_at')
  db.exec(`
    INSERT OR IGNORE INTO open_loops (
      loop_id, owner, stream, dedupe_key, state, unified_state, kind, direction, title,
      source_ref, counterparty, due_at, sla_due_at, snooze_until, entity_key, project,
      source_quote, opened_at, updated_at, closed_at, origin_source, origin_id, summary, metadata_json
    )
    SELECT
      'v2_ob:' || id,
      COALESCE(NULLIF(json_extract(data, '$.owner'), ''), 'default'),
      COALESCE(json_extract(data, '$.stream'), entity_key),
      'v2_ob:' || id,
      CASE
        WHEN state IN ('done', 'closed', 'completed', 'resolved', 'fulfilled') THEN 'done'
        WHEN state = 'snoozed' THEN 'snoozed'
        WHEN state IN ('ignored', 'dismissed', 'cancelled', 'muted') THEN 'ignored'
        WHEN state IN ('waiting', 'waiting_other', 'owed_to_me')
          OR json_extract(data, '$.direction') IN ('owed_to_me', 'waiting_on') THEN 'waiting_other'
        ELSE 'pending_me'
      END,
      CASE
        WHEN state IN ('done', 'closed', 'completed', 'resolved', 'fulfilled') THEN 'done'
        WHEN state = 'snoozed' THEN 'snoozed'
        WHEN state IN ('ignored', 'dismissed', 'cancelled', 'muted') THEN 'ignored'
        WHEN state IN ('waiting', 'waiting_other', 'owed_to_me')
          OR json_extract(data, '$.direction') IN ('owed_to_me', 'waiting_on') THEN 'waiting_other'
        ELSE 'pending_me'
      END,
      'obligation',
      CASE
        WHEN json_extract(data, '$.direction') IN ('i_owe', 'owed_to_me', 'waiting_on')
          THEN json_extract(data, '$.direction')
        WHEN state IN ('waiting', 'waiting_other', 'owed_to_me') THEN 'waiting_on'
        ELSE 'i_owe'
      END,
      COALESCE(
        json_extract(data, '$.conclusion'),
        json_extract(data, '$.title'),
        json_extract(data, '$.summary'),
        entity_key,
        id
      ),
      entity_key,
      COALESCE(json_extract(data, '$.counterparty'), json_extract(data, '$.peer'), json_extract(data, '$.sender')),
      ${dueAtExpr},
      COALESCE(${slaDueAtExpr}, ${dueAtExpr}),
      ${snoozeUntilExpr},
      entity_key,
      json_extract(data, '$.project'),
      json_extract(data, '$.quote'),
      COALESCE(${sourceUpdatedExpr}, ${recordedAtExpr}, 0),
      COALESCE(${sourceUpdatedExpr}, ${recordedAtExpr}, 0),
      CASE WHEN state IN ('done', 'closed', 'completed', 'resolved', 'fulfilled', 'cancelled', 'dismissed', 'ignored')
        THEN COALESCE(${sourceUpdatedExpr}, 0)
        ELSE NULL END,
      'obligations',
      id,
      COALESCE(json_extract(data, '$.conclusion'), json_extract(data, '$.summary')),
      json_object(
        'sourceUpdatedAt', source_updated_at,
        'recordedAt', recorded_at,
        'obligation', json(CASE WHEN json_valid(data) THEN data ELSE '{}' END)
      )
    FROM obligations;
  `)
}

function backfillPersonalObligations(db: DatabaseSync): void {
  if (!tableExists(db, 'personal_obligations')) return
  const dueAtExpr = sqlTimestampMsExpr("json_extract(data, '$.dueAt')")
  const slaDueAtExpr = sqlTimestampMsExpr("json_extract(data, '$.slaDueAt')")
  const changedExpr = sqlTimestampMsExpr('changed')
  db.exec(`
    INSERT OR IGNORE INTO open_loops (
      loop_id, owner, stream, dedupe_key, state, unified_state, kind, direction, title,
      source_ref, counterparty, due_at, sla_due_at, entity_key, project,
      opened_at, updated_at, closed_at, origin_source, origin_id, summary, metadata_json
    )
    SELECT
      'pob:' || id,
      owner,
      json_extract(data, '$.stream'),
      'legacy:personal_obligations:' || owner || ':' || id,
      CASE
        WHEN phase IN ('done', 'resolved', 'fulfilled', 'closed') THEN 'done'
        WHEN phase = 'snoozed' THEN 'snoozed'
        WHEN phase IN ('ignored', 'dismissed', 'cancelled') THEN 'ignored'
        WHEN phase IN ('waiting', 'waiting_other')
          OR json_extract(data, '$.direction') IN ('owed_to_me', 'waiting_on') THEN 'waiting_other'
        ELSE 'pending_me'
      END,
      CASE
        WHEN phase IN ('done', 'resolved', 'fulfilled', 'closed') THEN 'done'
        WHEN phase = 'snoozed' THEN 'snoozed'
        WHEN phase IN ('ignored', 'dismissed', 'cancelled') THEN 'ignored'
        WHEN phase IN ('waiting', 'waiting_other')
          OR json_extract(data, '$.direction') IN ('owed_to_me', 'waiting_on') THEN 'waiting_other'
        ELSE 'pending_me'
      END,
      COALESCE(NULLIF(type, ''), 'obligation'),
      CASE
        WHEN json_extract(data, '$.direction') IN ('i_owe', 'owed_to_me', 'waiting_on')
          THEN json_extract(data, '$.direction')
        WHEN phase IN ('waiting', 'waiting_other') THEN 'waiting_on'
        ELSE 'i_owe'
      END,
      COALESCE(json_extract(data, '$.title'), json_extract(data, '$.summary'), entity, id),
      json_extract(data, '$.sourceRef'),
      json_extract(data, '$.counterparty'),
      ${dueAtExpr},
      COALESCE(${slaDueAtExpr}, ${dueAtExpr}),
      entity,
      project,
      COALESCE(${changedExpr}, 0),
      COALESCE(${changedExpr}, 0),
      CASE WHEN phase IN ('done', 'resolved', 'fulfilled', 'closed', 'cancelled', 'dismissed', 'ignored')
        THEN COALESCE(${changedExpr}, 0)
        ELSE NULL END,
      'personal_obligations',
      id,
      json_extract(data, '$.summary'),
      CASE WHEN json_valid(data) THEN data ELSE '{}' END
    FROM personal_obligations;
  `)
}

function backfillWatches(db: DatabaseSync): void {
  if (!tableExists(db, 'watches')) return
  const dueAtExpr = sqlTimestampMsExpr("json_extract(data, '$.dueAt')")
  const slaDueAtExpr = sqlTimestampMsExpr("json_extract(data, '$.slaDueAt')")
  const snoozeUntilExpr = sqlTimestampMsExpr("json_extract(data, '$.snoozeUntil')")
  const createdAtExpr = sqlTimestampMsExpr("json_extract(data, '$.createdAt')")
  db.exec(`
    INSERT OR IGNORE INTO open_loops (
      loop_id, owner, stream, dedupe_key, state, unified_state, kind, direction, title,
      source_ref, counterparty, due_at, sla_due_at, snooze_until, entity_key, project,
      opened_at, updated_at, closed_at, origin_source, origin_id, summary, metadata_json
    )
    SELECT
      'watch:' || id,
      owner,
      COALESCE(json_extract(data, '$.stream'), json_extract(data, '$.subject')),
      'legacy:watches:' || owner || ':' || id,
      CASE
        WHEN json_extract(data, '$.state') IN ('done', 'closed', 'resolved') THEN 'done'
        WHEN json_extract(data, '$.state') = 'snoozed' THEN 'snoozed'
        WHEN json_extract(data, '$.state') IN ('ignored', 'dismissed', 'cancelled') THEN 'ignored'
        WHEN json_extract(data, '$.direction') = 'i_owe' THEN 'pending_me'
        ELSE 'waiting_other'
      END,
      CASE
        WHEN json_extract(data, '$.state') IN ('done', 'closed', 'resolved') THEN 'done'
        WHEN json_extract(data, '$.state') = 'snoozed' THEN 'snoozed'
        WHEN json_extract(data, '$.state') IN ('ignored', 'dismissed', 'cancelled') THEN 'ignored'
        WHEN json_extract(data, '$.direction') = 'i_owe' THEN 'pending_me'
        ELSE 'waiting_other'
      END,
      'watch',
      CASE
        WHEN json_extract(data, '$.direction') IN ('i_owe', 'owed_to_me', 'waiting_on')
          THEN json_extract(data, '$.direction')
        ELSE 'waiting_on'
      END,
      COALESCE(
        json_extract(data, '$.title'),
        json_extract(data, '$.summary'),
        json_extract(data, '$.subject'),
        'watch:' || id
      ),
      COALESCE(json_extract(data, '$.ref'), json_extract(data, '$.anchor')),
      COALESCE(json_extract(data, '$.counterparty'), json_extract(data, '$.peer')),
      ${dueAtExpr},
      COALESCE(${slaDueAtExpr}, ${dueAtExpr}),
      ${snoozeUntilExpr},
      COALESCE(json_extract(data, '$.entityKey'), json_extract(data, '$.subject')),
      project,
      COALESCE(${createdAtExpr}, changed_at, 0),
      COALESCE(changed_at, 0),
      CASE WHEN json_extract(data, '$.state') IN ('done', 'closed', 'resolved', 'cancelled', 'dismissed', 'ignored')
        THEN COALESCE(changed_at, 0) ELSE NULL END,
      'watches',
      id,
      json_extract(data, '$.summary'),
      CASE WHEN json_valid(data) THEN data ELSE '{}' END
    FROM watches;
  `)
}

function backfillFunnelCandidates(db: DatabaseSync): void {
  if (!tableExists(db, 'funnel_candidates')) return
  const dueAtExpr = sqlTimestampMsExpr('due_at')
  const occurredAtExpr = sqlTimestampMsExpr('occurred_at')
  db.exec(`
    INSERT OR IGNORE INTO open_loops (
      loop_id, owner, stream, dedupe_key, state, unified_state, kind, direction, title,
      source_ref, counterparty, due_at, sla_due_at, entity_key, project,
      confidence, urgency, tier, source_quote, opened_at, updated_at,
      origin_source, origin_id, summary, metadata_json
    )
    SELECT
      'fc:' || id,
      owner,
      stream,
      'legacy:funnel_candidates:' || owner || ':' || id,
      'pending_me',
      'pending_me',
      CASE WHEN source_kind = 'ambient_judge' THEN 'ambient_triage' ELSE 'candidate' END,
      'i_owe',
      title,
      anchor,
      sender,
      ${dueAtExpr},
      ${dueAtExpr},
      entity_key,
      project,
      confidence,
      urgency,
      tier,
      quote,
      COALESCE(${occurredAtExpr}, updated_at),
      updated_at,
      'funnel_candidates',
      id,
      reason,
      json_object(
        'sourceKind', source_kind,
        'template', template,
        'reason', reason,
        'evidence', json(CASE WHEN json_valid(evidence_json) THEN evidence_json ELSE '[]' END),
        'legacyState', state,
        'occurredAt', occurred_at,
        'rawDueAt', due_at
      )
    FROM funnel_candidates
    WHERE state IN ('open', 'promoted');
  `)
}

function backfillDeferredAgencyCards(db: DatabaseSync): void {
  if (!tableExists(db, 'deferred_agency_cards')) return
  db.exec(`
    INSERT OR IGNORE INTO open_loops (
      loop_id, owner, stream, dedupe_key, state, unified_state, kind, direction, title,
      source_ref, sla_due_at, pre_draft_json, conversation_key, opened_at, updated_at,
      origin_source, origin_id, summary, metadata_json
    )
    SELECT
      'da:' || card_id,
      owner,
      stream,
      'legacy:deferred_agency:' || owner || ':' || conversation_key,
      'pending_me',
      'pending_me',
      'deferred_card',
      'i_owe',
      title,
      anchor_id,
      expires_at,
      CASE
        WHEN draft_text IS NOT NULL OR research_summary IS NOT NULL THEN
          json_object(
            'draftText', draft_text,
            'researchSummary', research_summary,
            'initiativeLevel', initiative_level,
            'preResearchDispatched', pre_research_dispatched
          )
        ELSE NULL
      END,
      conversation_key,
      created_at,
      updated_at,
      'deferred_agency_cards',
      card_id,
      research_summary,
      json_object(
        'conversationId', conversation_id,
        'initiativeLevel', initiative_level,
        'preResearchDispatched', pre_research_dispatched,
        'evidence', json(CASE WHEN json_valid(evidence_json) THEN evidence_json ELSE '[]' END),
        'extra', json(CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END)
      )
    FROM deferred_agency_cards
    WHERE status = 'open';
  `)
}

function backfillOutboundSendModes(db: DatabaseSync): void {
  if (!tableExists(db, 'outbound_send_modes')) return
  db.exec(`
    INSERT OR IGNORE INTO policy_dials (owner, scope_key, field, value_json, revision, updated_at)
    SELECT
      owner,
      'send_mode:' || contact_ref || ':' || category,
      'send_mode_policy',
      json_object(
        'contactRef', contact_ref,
        'category', category,
        'initiative', initiative,
        'sendMode', send_mode,
        'unmodified14dCount', unmodified_14d_count
      ),
      1,
      updated_at
    FROM outbound_send_modes;

    INSERT OR IGNORE INTO policy_dials (owner, scope_key, field, value_json, revision, updated_at)
    SELECT
      owner,
      'contact:' || contact_ref,
      'sendMode',
      json_quote(send_mode),
      1,
      updated_at
    FROM outbound_send_modes
    WHERE category = 'general';

    INSERT OR IGNORE INTO policy_dials (owner, scope_key, field, value_json, revision, updated_at)
    SELECT
      owner,
      'contact:' || contact_ref,
      'initiative',
      CASE initiative WHEN 'strict' THEN '0' WHEN 'proactive' THEN '2' ELSE '1' END,
      1,
      updated_at
    FROM outbound_send_modes
    WHERE category = 'general';
  `)
}

function backfillIgnoreRules(db: DatabaseSync): void {
  if (!tableExists(db, 'ignore_rules')) return
  db.exec(`
    INSERT OR IGNORE INTO policy_dials (owner, scope_key, field, value_json, revision, updated_at)
    SELECT
      owner,
      'ignore_rule:' || id,
      'rule',
      json_object(
        'id', id,
        'project', project,
        'version', version,
        'status', status,
        'predicate', predicate,
        'description', description,
        'origin', origin,
        'activatedAt', activated_at,
        'updatedAt', updated_at
      ),
      version,
      updated_at
    FROM ignore_rules;
  `)

  if (tableExists(db, 'quick_mutes')) {
    db.exec(`
      INSERT OR IGNORE INTO quick_mutes (id, owner, kind, target, label, active, created_at, undone_at)
      SELECT
        'mig_ir_' || owner || '_' || id,
        owner,
        'stream',
        predicate,
        description,
        1,
        activated_at,
        NULL
      FROM ignore_rules
      WHERE status = 'active';
    `)
  }
}

export function runSingleTrackConvergenceBackfill(db: DatabaseSync): void {
  ensureOpenLoopsUnifiedColumns(db)
  ensurePolicyAndChannelsSchema(db)
  if (!tableExists(db, 'quick_mutes')) {
    ensureQuickMutesSchema(db)
  }
  backfillObligations(db)
  backfillPersonalObligations(db)
  backfillWatches(db)
  backfillFunnelCandidates(db)
  backfillDeferredAgencyCards(db)
  backfillOutboundSendModes(db)
  backfillIgnoreRules(db)
}

export const singleTrackConvergenceMigration: Migration = {
  id: '040-single-track-convergence',
  dependsOn: ['039-schema-unification'],
  disableForeignKeys: true,
  sql: '',
  run(db) {
    runSingleTrackConvergenceBackfill(db)
  },
}
