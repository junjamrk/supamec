import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'

function hasTable(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = ?")
    .get(tableName) as { ok?: number } | undefined
  return row?.ok === 1
}

function epochMsToIsoSql(col: string): string {
  return `CASE WHEN ${col} IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ${col} / 1000.0, 'unixepoch') END`
}

/**
 * Schema V6 Single-Source Physical Table Convergence:
 * Backfills any rows from legacy `situation_loops` / `situation_claims` into canonical
 * `open_loops` / `kb_claims`, then drops the duplicate physical projection tables so
 * `PerceptionEngine` (`unifiedCore = true`) and `Core` share a single source of truth.
 */
export function ensureV6SingleSourceConvergence(db: DatabaseSync): void {
  if (hasTable(db, 'situation_loops') && hasTable(db, 'open_loops')) {
    db.exec(`
      UPDATE open_loops
      SET metadata_json = json_set(
        COALESCE(metadata_json, '{}'),
        '$.situationId', COALESCE(json_extract(metadata_json, '$.situationId'), (
          SELECT sl.situation_id FROM situation_loops sl
          WHERE sl.owner = open_loops.owner
            AND (open_loops.origin_id = sl.loop_id OR open_loops.dedupe_key IN ('sitloop:' || sl.dedupe_key, 'sitloop:' || sl.owner || ':' || sl.dedupe_key, sl.dedupe_key))
          LIMIT 1
        )),
        '$.audienceScope', COALESCE(json_extract(metadata_json, '$.audienceScope'), (
          SELECT sl.audience_scope FROM situation_loops sl
          WHERE sl.owner = open_loops.owner
            AND (open_loops.origin_id = sl.loop_id OR open_loops.dedupe_key IN ('sitloop:' || sl.dedupe_key, 'sitloop:' || sl.owner || ':' || sl.dedupe_key, sl.dedupe_key))
          LIMIT 1
        )),
        '$.priority', COALESCE(json_extract(metadata_json, '$.priority'), (
          SELECT sl.priority FROM situation_loops sl
          WHERE sl.owner = open_loops.owner
            AND (open_loops.origin_id = sl.loop_id OR open_loops.dedupe_key IN ('sitloop:' || sl.dedupe_key, 'sitloop:' || sl.owner || ':' || sl.dedupe_key, sl.dedupe_key))
          LIMIT 1
        )),
        '$.category', COALESCE(json_extract(metadata_json, '$.category'), (
          SELECT sl.category FROM situation_loops sl
          WHERE sl.owner = open_loops.owner
            AND (open_loops.origin_id = sl.loop_id OR open_loops.dedupe_key IN ('sitloop:' || sl.dedupe_key, 'sitloop:' || sl.owner || ':' || sl.dedupe_key, sl.dedupe_key))
          LIMIT 1
        )),
        '$.rawDedupeKey', COALESCE(json_extract(metadata_json, '$.rawDedupeKey'), (
          SELECT sl.dedupe_key FROM situation_loops sl
          WHERE sl.owner = open_loops.owner
            AND (open_loops.origin_id = sl.loop_id OR open_loops.dedupe_key IN ('sitloop:' || sl.dedupe_key, 'sitloop:' || sl.owner || ':' || sl.dedupe_key, sl.dedupe_key))
          LIMIT 1
        )),
        '$.situationLoopState', COALESCE(json_extract(metadata_json, '$.situationLoopState'), (
          SELECT sl.state FROM situation_loops sl
          WHERE sl.owner = open_loops.owner
            AND (open_loops.origin_id = sl.loop_id OR open_loops.dedupe_key IN ('sitloop:' || sl.dedupe_key, 'sitloop:' || sl.owner || ':' || sl.dedupe_key, sl.dedupe_key))
          LIMIT 1
        ))
      )
      WHERE EXISTS (
        SELECT 1 FROM situation_loops sl
        WHERE sl.owner = open_loops.owner
          AND (open_loops.origin_id = sl.loop_id OR open_loops.dedupe_key IN ('sitloop:' || sl.dedupe_key, 'sitloop:' || sl.owner || ':' || sl.dedupe_key, sl.dedupe_key))
      );

      INSERT OR IGNORE INTO open_loops (
        loop_id, owner, stream, dedupe_key, state, unified_state, kind, direction,
        title, summary, source_quote, source_ref, counterparty, assignee, resolution,
        due_at, entity_key, urgency, origin_source, origin_id, metadata_json,
        opened_at, updated_at, closed_at
      )
      SELECT
        sl.loop_id,
        sl.owner,
        sl.stream_id,
        'sitloop:' || sl.owner || ':' || sl.dedupe_key,
        CASE
          WHEN sl.state IN ('done', 'peer_claimed') THEN 'done'
          WHEN sl.state = 'waiting_other' THEN 'waiting_other'
          WHEN sl.state = 'snoozed' THEN 'snoozed'
          WHEN sl.state = 'ignored' THEN 'ignored'
          ELSE 'pending_me'
        END,
        CASE
          WHEN sl.state = 'peer_claimed' THEN 'done'
          ELSE sl.state
        END,
        CASE WHEN sl.direction = 'waiting_on' THEN 'waiting_for' ELSE 'commitment' END,
        sl.direction,
        sl.title,
        sl.source_quote,
        sl.source_quote,
        sl.source_ref,
        sl.counterparty_id,
        sl.claimed_by_peer_id,
        sl.resolution,
        sl.due_at,
        COALESCE(sl.situation_id, sl.stream_id),
        CASE
          WHEN sl.priority = 'P0' THEN 'immediate'
          WHEN sl.priority = 'P1' THEN 'today'
          WHEN sl.priority = 'P3' THEN 'low'
          ELSE 'soon'
        END,
        'perception_bridge',
        sl.loop_id,
        json_object(
          'situationId', sl.situation_id,
          'audienceScope', sl.audience_scope,
          'priority', sl.priority,
          'category', sl.category,
          'rawDedupeKey', sl.dedupe_key,
          'situationLoopState', sl.state,
          'claimedByPeerId', sl.claimed_by_peer_id
        ),
        sl.opened_at,
        sl.updated_at,
        sl.closed_at
      FROM situation_loops sl
      WHERE NOT EXISTS (
        SELECT 1 FROM open_loops ol
        WHERE ol.owner = sl.owner
          AND (ol.origin_id = sl.loop_id OR ol.dedupe_key IN ('sitloop:' || sl.dedupe_key, 'sitloop:' || sl.owner || ':' || sl.dedupe_key, sl.dedupe_key))
      );

    `)
    const findLoop = db.prepare(`SELECT loop_id FROM open_loops WHERE owner=?
      AND (origin_id=? OR dedupe_key IN (?,?,?)) ORDER BY (origin_id=?) DESC LIMIT 1`)
    const retainLoop = db.prepare(`UPDATE open_loops SET metadata_json=json_insert(
      json_insert(metadata_json,'$.legacySituationLoops',json('[]')),'$.legacySituationLoops[#]',json(?))
      WHERE loop_id=? AND NOT EXISTS (
        SELECT 1 FROM json_each(metadata_json,'$.legacySituationLoops') j WHERE j.value=json(?)
      )`)
    for (const row of db.prepare('SELECT * FROM situation_loops ORDER BY opened_at,loop_id').iterate()) {
      const match = findLoop.get(row.owner!, row.loop_id!, 'sitloop:' + row.dedupe_key,
        'sitloop:' + row.owner + ':' + row.dedupe_key, row.dedupe_key!, row.loop_id!)
      if (!match) throw new Error('Conflicting situation loop during convergence')
      const original = JSON.stringify(row)
      retainLoop.run(original, match.loop_id!, original)
    }
    db.exec('DROP TABLE situation_loops')
  }

  if (hasTable(db, 'situation_claims') && hasTable(db, 'kb_claims')) {
    db.exec(`
      UPDATE kb_claims
      SET legacy_claim_json = json_set(
        COALESCE(legacy_claim_json, '{}'),
        '$.situationId', COALESCE(json_extract(legacy_claim_json, '$.situationId'), (
          SELECT sc.situation_id FROM situation_claims sc
          WHERE sc.owner = kb_claims.owner
            AND (CASE WHEN sc.sensitivity='l4' THEN 'private' ELSE sc.brain END) = kb_claims.brain
            AND sc.subject_id = kb_claims.subject_id
            AND sc.predicate = kb_claims.predicate
            AND (CASE WHEN sc.topic_key = 'default' THEN '' ELSE sc.topic_key END = kb_claims.qualifier OR sc.topic_key = kb_claims.qualifier)
            AND sc.situation_id IS NOT NULL
          ORDER BY sc.t_recorded_at DESC LIMIT 1
        )),
        '$.audienceScope', COALESCE(json_extract(legacy_claim_json, '$.audienceScope'), (
          SELECT sc.audience_scope FROM situation_claims sc
          WHERE sc.owner = kb_claims.owner
            AND (CASE WHEN sc.sensitivity='l4' THEN 'private' ELSE sc.brain END) = kb_claims.brain
            AND sc.subject_id = kb_claims.subject_id
            AND sc.predicate = kb_claims.predicate
            AND (CASE WHEN sc.topic_key = 'default' THEN '' ELSE sc.topic_key END = kb_claims.qualifier OR sc.topic_key = kb_claims.qualifier)
          ORDER BY sc.t_recorded_at DESC LIMIT 1
        ))
      )
      WHERE EXISTS (
        SELECT 1 FROM situation_claims sc
        WHERE sc.owner = kb_claims.owner
          AND (CASE WHEN sc.sensitivity='l4' THEN 'private' ELSE sc.brain END) = kb_claims.brain
          AND sc.subject_id = kb_claims.subject_id
          AND sc.predicate = kb_claims.predicate
          AND (CASE WHEN sc.topic_key = 'default' THEN '' ELSE sc.topic_key END = kb_claims.qualifier OR sc.topic_key = kb_claims.qualifier)
      );

      INSERT OR IGNORE INTO kb_claims (
        claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
        cardinality, decay_tier, trust_tag, sensitivity, status, supersedes_id,
        t_valid_from, t_valid_to, t_recorded_at, t_expired_at,
        source_ref, source_quote, confidence, upvote_count, reinforcement_count,
        holder_id, last_upvoted_at, readd_blocked_until, legacy_claim_json
      )
      SELECT
        sc.claim_id,
        sc.owner,
        (CASE WHEN sc.sensitivity='l4' THEN 'private' ELSE sc.brain END),
        sc.subject_id,
        sc.predicate,
        CASE WHEN sc.topic_key = 'default' THEN '' ELSE sc.topic_key END,
        json_quote(sc.value_text),
        sc.cardinality,
        CASE
          WHEN sc.predicate IN ('commitment', 'deadline') THEN 'commitment_3m'
          WHEN sc.predicate = 'deployed_at' THEN 'event_1w'
          WHEN sc.predicate = 'invariant' THEN 'evergreen'
          ELSE 'durable_1y'
        END,
        CASE
          WHEN sc.trust_tag = 'owner_verified' THEN 'owner_verified'
          WHEN sc.trust_tag IN ('sor_authoritative', 'repo_declared') THEN 'repo_declared'
          WHEN sc.trust_tag = 'third_party_untrusted' THEN 'third_party_untrusted'
          ELSE 'agent_dreamed'
        END,
        sc.sensitivity,
        sc.status,
        CASE
          WHEN sc.supersedes_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM situation_claims p WHERE p.claim_id = sc.supersedes_id
            UNION
            SELECT 1 FROM kb_claims k WHERE k.claim_id = sc.supersedes_id
          ) THEN sc.supersedes_id
          ELSE NULL
        END,
        ${epochMsToIsoSql('sc.t_valid_from')},
        ${epochMsToIsoSql('sc.t_valid_to')},
        ${epochMsToIsoSql('sc.t_recorded_at')},
        ${epochMsToIsoSql('sc.t_expired_at')},
        sc.source_ref,
        sc.source_quote,
        sc.confidence,
        0,
        sc.reinforcement_count,
        sc.holder_id,
        NULL,
        ${epochMsToIsoSql('sc.readd_blocked_until')},
        json_object(
          'situationId', sc.situation_id,
          'audienceScope', sc.audience_scope,
          'perceptionTrustTag', sc.trust_tag
        )
      FROM situation_claims sc
      WHERE NOT EXISTS (
        SELECT 1 FROM kb_claims kc
        WHERE kc.owner = sc.owner
          AND kc.brain = (CASE WHEN sc.sensitivity='l4' THEN 'private' ELSE sc.brain END)
          AND kc.subject_id = sc.subject_id
          AND kc.predicate = sc.predicate
          AND (kc.qualifier = CASE WHEN sc.topic_key = 'default' THEN '' ELSE sc.topic_key END OR kc.qualifier = sc.topic_key)
          AND kc.value_json = json_quote(sc.value_text)
          AND kc.status = sc.status
      );

    `)
    const findClaim = db.prepare(`SELECT claim_id FROM kb_claims WHERE owner=? AND brain=? AND subject_id=?
      AND predicate=? AND qualifier IN (?,?) AND value_json=json_quote(?) AND status=? ORDER BY (claim_id=?) DESC LIMIT 1`)
    const retainClaim = db.prepare(`UPDATE kb_claims SET legacy_claim_json=json_insert(COALESCE(legacy_claim_json,'{}'),
      '$.situationRevisions',json('[]')) WHERE claim_id=?`)
    const append = db.prepare(`UPDATE kb_claims SET legacy_claim_json=json_insert(legacy_claim_json,
      '$.situationRevisions[#]',json(?)) WHERE claim_id=?`)
    for (const row of db.prepare('SELECT * FROM situation_claims ORDER BY t_recorded_at,claim_id').iterate()) {
      const match = findClaim.get(row.owner!, row.sensitivity === 'l4' ? 'private' : row.brain!,
        row.subject_id!, row.predicate!, row.topic_key === 'default' ? '' : row.topic_key!,
        row.topic_key!, row.value_text!, row.status!, row.claim_id!)
      if (!match) throw new Error('Conflicting situation claim during convergence')
      retainClaim.run(match.claim_id!)
      append.run(JSON.stringify(row), match.claim_id!)
    }
    db.exec('DROP TABLE situation_claims')
  }
}

export const v6SingleSourceConvergenceMigration: Migration = {
  id: '045-v6-single-source-convergence',
  dependsOn: ['042-perception-fusion', '044-attribution-and-evolution-v5'],
  sql: '',
  run(db) {
    ensureV6SingleSourceConvergence(db)
  },
}
