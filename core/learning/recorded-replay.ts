import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { OutcomeEvidence } from '../evidence/outcome.ts'
import {
  decisionInputSchema, executeDecision, proposeDecisionRules, type DecisionInput, type DecisionScope,
} from '../knowledge/evolution/decision-loop.ts'
import { verifiedOutcomeSchema } from '../knowledge/evolution/types.ts'
import { matchesAllowedToolPattern } from '../skills/loader.ts'
import { parseSkillMarkdown } from '../skills/parse.ts'
import type { LearningArtifactBody } from './artifacts.ts'
import type { CounterfactualRunner, ReplayArm, ReplayCase } from './replay.ts'
import type { SkillEpisodeRunner, SkillReplayEpisode } from './skill-gate.ts'

const id = verifiedOutcomeSchema.shape.taskId
const readBack = z.object({
  executorId: id, verifierId: z.literal('host-readback'),
  evidence: verifiedOutcomeSchema.shape.evidence.pick({
    kind: true, taskId: true, reference: true, version: true, expectedDecision: true,
  }).strip(),
})
const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
type Rule = Extract<LearningArtifactBody, { kind: 'rule' }>
type Skill = Extract<LearningArtifactBody, { kind: 'skill' }>

export function decisionSkill(scopeKey: string, ruleText: string): Skill {
  const context = scopeKey.toLowerCase().replace(/[a-f0-9]{16,}/gu, '').replace(/[^a-z0-9]+/gu, '-')
    .slice(0, 36).replace(/^-|-$/gu, '')
  const slug = ['route', context, digest(scopeKey).slice(0, 12)].filter(Boolean).join('-')
  const markdown = [
    '---',
    'name: ' + slug,
    'description: ' + JSON.stringify('Choose a route for structured tasks in ' + scopeKey + '.'),
    '---',
    '',
    '# Choose a route',
    '',
    'Only apply this rule in scope ' + JSON.stringify(scopeKey) + '.',
    'Match the named input field exactly. Choose only an allowed route.',
    'If the condition does not match or the route is unavailable, use the task fallback.',
    '',
    ruleText,
    '',
  ].join('\n')
  return { kind: 'skill', slug, markdown }
}

function readSkillRule(skill: Skill, scopeKey: string): string | null {
  const ruleText = skill.markdown.split('\n').at(-2)
  if (!ruleText) return null
  const expected = decisionSkill(scopeKey, ruleText)
  return expected.slug === skill.slug && expected.markdown === skill.markdown ? ruleText : null
}

export class RecordedDecision {
  readonly scopeKey: string
  readonly subject: string
  readonly taskId: string
  readonly input: DecisionInput
  readonly expected: string
  readonly receipt: Extract<OutcomeEvidence, { kind: 'read_back' }>

  private constructor(
    key: DecisionScope & { subject: string }, input: DecisionInput,
    evidence: z.infer<typeof readBack>['evidence'], at: number,
  ) {
    this.scopeKey = key.scopeKey
    this.subject = key.subject
    this.taskId = 'decision:' + digest(key.scopeKey, evidence.taskId, JSON.stringify(input),
      evidence.reference, evidence.version, evidence.expectedDecision)
    this.input = Object.freeze({ ...input, features: Object.freeze(input.features), allowed: Object.freeze(input.allowed) })
    this.expected = evidence.expectedDecision
    this.receipt = Object.freeze({
      kind: 'read_back', subject: this.taskId, observedAt: at,
      reference: evidence.reference, version: evidence.version,
      source: 'host-readback:' + digest(evidence.reference, evidence.version),
    })
    Object.freeze(this)
  }

  static load(db: DatabaseSync, key: DecisionScope): RecordedDecision[] {
    const rows = db.prepare(`SELECT d.task_id, d.input_json, d.outcome_json, d.settled_at, a.subject
      FROM decision_tasks d LEFT JOIN app_observations a ON a.event_id=d.task_id
      LEFT JOIN app_source_checkpoint c ON (c.owner,c.source,c.installation,c.grant_version)
        = (a.owner,a.source,a.installation,a.grant_version)
      WHERE d.owner=? AND d.scope_key=? AND d.settled_at IS NOT NULL AND d.outcome_json IS NOT NULL
        AND (a.event_id IS NULL OR (c.owner=d.owner
          AND json_extract(a.progress,'$.replayed') IS NOT 1 AND json_extract(a.progress,'$.forgotten') IS NOT 1
          AND json_extract(a.progress,'$.feedback.reference')=json_extract(d.outcome_json,'$.evidence.reference')
          AND json_extract(a.progress,'$.feedback.version')=json_extract(d.outcome_json,'$.evidence.version')
          AND json_extract(a.progress,'$.feedback.expectedDecision')=json_extract(d.outcome_json,'$.evidence.expectedDecision')))
      ORDER BY d.settled_at, d.rowid`).iterate(key.owner, key.scopeKey)
    const tasks: RecordedDecision[] = []
    for (const row of rows) {
      const target = readBack.safeParse(JSON.parse(String(row.outcome_json)))
      const input = decisionInputSchema.safeParse(JSON.parse(String(row.input_json)))
      if (!target.success || !input.success || typeof row.settled_at !== 'number' || row.settled_at < 0) continue
      const { executorId, verifierId, evidence } = target.data
      if (executorId === verifierId || evidence.taskId !== row.task_id ||
          !input.data.allowed.includes(input.data.fallback) || !input.data.allowed.includes(evidence.expectedDecision)) continue
      const subject = typeof row.subject === 'string' ? row.subject : evidence.taskId
      tasks.push(new RecordedDecision({ ...key, subject }, input.data, evidence, row.settled_at))
    }
    return tasks
  }

  replayCase(): ReplayCase {
    return { taskId: this.taskId, taskKind: 'decision', audience: this.scopeKey, input: { ...this.input } }
  }

  episode(): SkillReplayEpisode {
    return { episodeId: this.taskId, scopeKey: this.scopeKey, decision: this }
  }

  check(actual: string): OutcomeEvidence {
    return {
      kind: 'test_run', subject: this.taskId, source: this.receipt.source,
      observedAt: this.receipt.observedAt, command: 'decision.equals(' + actual + ', ' + this.expected + ')',
      rerunByHost: true, exitCode: actual === this.expected ? 0 : 1,
    }
  }
}

// A revision has its own receipt, but only the first observation of a subject is a new sample.
export function proposeRecordedRule(tasks: readonly RecordedDecision[]) {
  const bySubject = new Map<string, RecordedDecision>()
  for (const task of tasks) {
    if (!bySubject.has(task.subject)) bySubject.set(task.subject, task)
  }
  const samples = [...bySubject.values()]
  const first = new Map<string, RecordedDecision>()
  for (const [index, task] of samples.entries()) {
    if (task.expected === task.input.fallback) continue
    for (const feature of Object.keys(task.input.features).sort()) {
      if (/^(?:(?:expected|actual)?decision|expected|passed|verdict|outcome)$/iu.test(feature)) continue
      const key = JSON.stringify([feature, task.input.features[feature], task.expected])
      const prior = first.get(key)
      if (!prior) {
        first.set(key, task)
        continue
      }
      const training = [prior, task]
      const [candidate] = proposeDecisionRules(training.map(t => ({ ...t.input, expected: t.expected })), feature)
      if (!candidate) continue
      const heldOut = samples.slice(index + 1)
      const scored = new Set(heldOut)
      // Earlier observations and later revisions can veto a regression, never contribute wins.
      if (tasks.some(t => !scored.has(t) && t.expected === t.input.fallback &&
          executeDecision(candidate.ruleText, t.input).decision !== t.expected)) return null
      return { ruleText: candidate.ruleText, training, heldOut }
    }
  }
  return null
}

function runDecision(arm: ReplayArm, task: RecordedDecision, ruleText: string | null): OutcomeEvidence[] {
  if (!ruleText || !/^when [\w-]+=[\w-]+, decision is [\w-]+$/u.test(ruleText)) return []
  const installed = arm === 'with' ? ruleText : null
  const { decision } = executeDecision(installed, task.input)
  return [task.check(decision)]
}

export function recordedCounterfactualRunner(rule: Rule, tasks: readonly RecordedDecision[]): CounterfactualRunner {
  const records = new Map(tasks.map(task => [task.taskId, task]))
  return (arm, replay) => {
    const task = records.get(replay.taskId)
    if (!task || task.scopeKey !== rule.scopeKey || !isDeepStrictEqual(replay, task.replayCase())) return []
    return runDecision(arm, task, rule.ruleText)
  }
}

export const runRecordedSkillEpisode: SkillEpisodeRunner = (arm, episode, skill) => {
  const task = episode.decision
  if (task instanceof RecordedDecision) {
    if (episode.episodeId !== task.taskId || episode.scopeKey !== task.scopeKey || !skill) return []
    return runDecision(arm, task, readSkillRule(skill, task.scopeKey))
  }
  const receipt = episode.trajectoryReceipt
  if (!receipt || !skill) return []
  const isHostMachineReceipt =
    (receipt.kind === 'test_run' && receipt.rerunByHost === true)
    || (receipt.kind === 'read_back' && Boolean(receipt.reference?.trim()) && Boolean(receipt.version?.trim()))
  if (!isHostMachineReceipt) return []
  let parsed
  try {
    parsed = parseSkillMarkdown(skill.markdown)
  } catch {
    return []
  }
  if (episode.patternSlug && parsed.frontmatter.name !== episode.patternSlug) return []
  if (arm === 'without') {
    return [{
      kind: 'test_run',
      subject: episode.episodeId,
      source: receipt.source,
      observedAt: receipt.observedAt,
      command: `trajectory.without_skill(${skill.slug})`,
      rerunByHost: true,
      exitCode: 1,
    }]
  }
  const rawAllowed = parsed.frontmatter['allowed-tools'] ?? parsed.frontmatter.allowedTools
  const allowedList = typeof rawAllowed === 'string'
    ? rawAllowed.split(/\s+/u).filter(Boolean)
    : Array.isArray(rawAllowed)
      ? rawAllowed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : []
  const toolsCovered = allowedList.length === 0
    || (episode.toolsUsed ?? []).every(t => allowedList.some(pat => matchesAllowedToolPattern(t, pat)))
  const normalizeStepStem = (s: string) => s.toLowerCase().replace(/\s*\([^)]*\)/gu, '').replace(/\s+/gu, ' ').trim()
  const lowerBody = normalizeStepStem(skill.markdown)
  const stepsCovered = (episode.steps ?? []).every(s => {
    const stem = normalizeStepStem(s)
    return stem.length > 0 && lowerBody.includes(stem)
  })
  const receiptPassed = receipt.kind === 'read_back' || receipt.exitCode === 0
  return [{
    kind: 'test_run',
    subject: episode.episodeId,
    source: receipt.source,
    observedAt: receipt.observedAt,
    command: `trajectory.with_skill(${skill.slug})`,
    rerunByHost: true,
    exitCode: toolsCovered && stepsCovered && receiptPassed ? 0 : 1,
  }]
}
