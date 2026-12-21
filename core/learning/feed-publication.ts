import { readdirSync } from 'node:fs'
import { dirname, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { EvolutionService } from '../knowledge/evolution/service.ts'
import { entryAt, readSkillFile } from '../skills/files.ts'
import type { LearningArtifactRecord } from './artifacts.ts'
import { learningFeedItem, type LearningFeedItem } from './feed-model.ts'
import type { GenerationRecord } from './generations.ts'
import type { LearningLedger } from './store.ts'

export function artifactTitle({ body }: LearningArtifactRecord): string {
  switch (body.kind) {
    case 'skill': return body.slug
    case 'rule': return body.ruleText
    case 'tool_binding': return body.toolName
    case 'playbook_bullet':
    case 'preference': return body.text
  }
}

function unchangedSkill(skill: LearningArtifactRecord, generationId: string): boolean {
  const { body, gate } = skill
  if (body.kind !== 'skill' || gate?.revision !== generationId || typeof gate.path !== 'string' ||
      !gate.path.endsWith(['', '.agents', 'skills', body.slug, 'SKILL.md'].join(sep))) return false
  try {
    const entry = entryAt(gate.path)
    if (!entry?.isFile() || entry.size !== Buffer.byteLength(body.markdown)) return false
    const file = readSkillFile(gate.path)
    return !!file && (file.stat.mode & 0o777) === 0o600 && file.data.equals(Buffer.from(body.markdown))
      && readdirSync(dirname(gate.path)).length === 1
  } catch {
    return false
  }
}

function hasLaterChange(db: DatabaseSync, generation: GenerationRecord): boolean {
  return !!db.prepare(`
    SELECT 1 FROM learning_generations g, json_each(g.added_json) a
      WHERE g.owner=:owner AND g.seq>:seq AND a.value IN (SELECT value FROM json_each(:ids))
    UNION ALL
    SELECT 1 FROM learning_generations g, json_each(g.removed_json) r
      WHERE g.owner=:owner AND g.seq>:seq AND r.value IN (SELECT value FROM json_each(:ids))
    LIMIT 1
  `).get({ owner: generation.owner, seq: generation.seq, ids: JSON.stringify([...generation.added, ...generation.removed]) })
}

export function describePublication(
  db: DatabaseSync, ledger: LearningLedger, evolution: EvolutionService, generation: GenerationRecord, canRollback: boolean,
) {
  const { owner, generationId, added, removed, action, revertedBySeq } = generation
  const records = [...added, ...removed].map(id => ledger.getArtifact(owner, id))
  const artifacts: NonNullable<LearningFeedItem['artifacts']> = []
  let current = true
  let skill: LearningArtifactRecord | undefined
  let ruleId: string | undefined
  for (const record of records) {
    if (!record) { current = false; continue }
    const { artifactId, kind, status, body } = record
    const adding = added.includes(artifactId)
    artifacts.push({ artifactId, kind, status, title: artifactTitle(record), change: adding ? 'added' : 'removed' })
    if (status !== (adding ? 'active' : 'retired')) current = false
    if (body.kind === 'skill') skill = record
    if (body.kind === 'rule' && body.ruleId) ruleId = body.ruleId
  }

  const rule = ruleId ? evolution.store.getRule(owner, ruleId) : null
  const skillSlug = skill?.body.kind === 'skill' ? skill.body.slug : undefined
  const replay = learningFeedItem.shape.replay.safeParse(skill?.gate?.replay)
  const published = skill?.gate?.revision != null
  const undone = action === 'rollback' || revertedBySeq !== null
  const eligible = canRollback && current && !hasLaterChange(db, generation)
    && (!ruleId || (published && rule?.status === 'active' && rule.payload.replayGeneration === generationId
      && rule.payload.skillSlug === skillSlug))
    && (!published || (!!skill && !!evolution.replay && added.includes(skill.artifactId) && unchangedSkill(skill, generationId)))
  return {
    // A successful use increments counters. Only a change to the publication or
    // its authority should invalidate the undo action already shown to the owner.
    version: [generation, records, rule && {
      ruleId: rule.ruleId, scopeKey: rule.scopeKey, status: rule.status, sourceKind: rule.sourceKind,
      ruleText: rule.ruleText, payload: rule.payload, createdAt: rule.createdAt,
      tombstonedUntil: rule.tombstonedUntil, regressionCheckedAt: rule.regressionCheckedAt,
    }],
    eligible,
    view: {
      kind: action === 'rollback' ? 'generation' : skillSlug ? 'skill' : ruleId ? 'rule' : 'generation',
      title: skillSlug ?? artifacts[0]?.title ?? generationId,
      summary: [rule?.ruleText, generation.reason].filter(Boolean).join('\n'),
      status: undone ? 'rolled_back' : current ? rule?.status ?? 'active' : 'superseded',
      state: undone ? 'undone' : current ? 'applied' : 'inactive',
      artifacts, generationId, skillSlug, ruleId,
      ...(replay.success && replay.data && { replay: replay.data }),
      scopeKey: rule?.scopeKey ?? records[0]?.audience,
    } satisfies Partial<LearningFeedItem>,
  }
}
