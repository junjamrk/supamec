import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { stableId } from '../storage/record-keys.ts'
import { feedKey, type FeedKey } from './feed-model.ts'

export class LearningFeedError extends Error {
  readonly code: 'invalid_token' | 'not_found' | 'conflict'

  constructor(code: LearningFeedError['code']) {
    super(code)
    this.code = code
  }
}

const token = feedKey.extend({ revision: z.string().regex(/^rev_[a-f0-9]{24}$/u) }).strict()

export function activityId(key: FeedKey, owner: string, snapshot: unknown): string {
  const revision = stableId('rev', [owner, snapshot])
  return Buffer.from(JSON.stringify({ ...key, revision })).toString('base64url')
}

function decodeActivityId(id: string): FeedKey {
  try {
    const bytes = Buffer.from(id, 'base64url')
    if (bytes.toString('base64url') !== id) throw new Error()
    const { source, sourceId, at } = token.parse(JSON.parse(bytes.toString('utf8')))
    return { source, sourceId, at }
  } catch {
    throw new LearningFeedError('invalid_token')
  }
}

// The individual list ports cap their results and use different sort orders.
// Page the owner-scoped keys first and load details only for the visible rows.
const index = `
  WITH activity(source, sourceId, at) AS (
    SELECT 'proposal', proposal_id, COALESCE(resolved_at, created_at)
      FROM learning_proposals WHERE owner=:owner
    UNION ALL
    SELECT 'preference', v.preference_id, COALESCE(r.retracted_at, v.last_seen_at)
      FROM preference_view v LEFT JOIN preference_retractions r USING(owner, preference_id)
      WHERE v.owner=:owner
    UNION ALL
    SELECT 'dream', dream_id, COALESCE(reverted_at, created_at)
      FROM kb_dream_runs WHERE owner=:owner
    UNION ALL
    SELECT 'task', task_id, COALESCE(judged_at, recorded_at)
      FROM learning_tasks WHERE owner=:owner
    UNION ALL
    SELECT 'artifact', artifact_id, updated_at
      FROM learning_artifacts WHERE owner=:owner AND status IN ('candidate','rejected')
    UNION ALL
    SELECT 'rule', rule_id, updated_at
      FROM evolution_rules r WHERE owner=:owner AND NOT EXISTS (
        SELECT 1 FROM learning_generations g JOIN json_each(g.added_json) added
          JOIN learning_artifacts a ON a.owner=g.owner AND a.artifact_id=added.value
        WHERE g.owner=r.owner AND a.kind='rule' AND json_extract(a.body_json,'$.ruleId')=r.rule_id
          AND g.generation_id=json_extract(r.payload_json,'$.replayGeneration')
      )
    UNION ALL
    SELECT 'generation', generation_id, created_at
      FROM learning_generations WHERE owner=:owner
  )
  SELECT source, sourceId, at FROM activity`

export function activityKeys(db: DatabaseSync, owner: string, limit: number, cursor?: string): FeedKey[] {
  const after = cursor ? decodeActivityId(cursor) : null
  const rows = db.prepare(index + `
    WHERE :at IS NULL OR at < :at OR (at=:at AND (source, sourceId) > (:source, :sourceId))
    ORDER BY at DESC, source, sourceId LIMIT :limit`).all({
    owner, limit, at: after?.at ?? null, source: after?.source ?? null, sourceId: after?.sourceId ?? null,
  })
  return feedKey.array().parse(rows)
}

export function currentKey(db: DatabaseSync, owner: string, id: string): FeedKey {
  const { source, sourceId } = decodeActivityId(id)
  const row = db.prepare(index + ' WHERE source=:source AND sourceId=:sourceId').get({ owner, source, sourceId })
  if (!row) throw new LearningFeedError('not_found')
  return feedKey.parse(row)
}
