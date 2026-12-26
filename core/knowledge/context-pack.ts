import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  isAudienceVisible, renderPlaybookBullet, SHARED_AUDIENCE, type LearningArtifactRecord,
} from '../learning/artifacts.ts'
import type { LearningLedger } from '../learning/store.ts'
import { runIsolatedGit } from '../workspace/isolated-git.ts'
import { assertContainedPath, detectL4OrSecretLeak } from './memfs.ts'

const BLOCK_START = '<!-- supamec:learned:start -->'
const BLOCK_END = '<!-- supamec:learned:end -->'
const DEFAULT_TOKEN_BUDGET = 4_000
const DEFAULT_SKILLS_DIR = join('.claude', 'skills')

export interface ContextPackTask {
  /** Task kind, used to pick the playbook topic when none is given. */
  kind: string
  /** Audience the task's output is visible to. Private artifacts never enter a wider pack. */
  audience: string
  topic?: string
  goal?: string
}

export interface ContextPackResult {
  agentsPath: string | null
  skillPaths: string[]
  includedArtifactIds: string[]
  skippedArtifactIds: string[]
  estimatedTokens: number
}

/** Deliberately pessimistic: CJK costs about one token per character. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3)
}

function relevance(artifact: LearningArtifactRecord, task: ContextPackTask): number {
  if (task.topic && artifact.topic === task.topic) return 3
  if (artifact.topic === task.kind) return 2
  if (artifact.topic === SHARED_AUDIENCE || artifact.topic === 'global') return 1
  return 0
}

function bulletScore(artifact: LearningArtifactRecord): number {
  return artifact.body.kind === 'playbook_bullet' ? artifact.body.helpful - artifact.body.harmful : 0
}

function selectArtifacts(all: readonly LearningArtifactRecord[], task: ContextPackTask): LearningArtifactRecord[] {
  return all
    .filter(artifact => artifact.status === 'active')
    .filter(artifact => isAudienceVisible(artifact.audience, task.audience))
    // A bullet that cost more than it helped stays out of the pack.
    .filter(artifact => artifact.body.kind !== 'playbook_bullet' || bulletScore(artifact) >= 0)
    .filter((artifact) => {
      if (task.audience === artifact.audience && artifact.audience !== SHARED_AUDIENCE) return true
      const body = JSON.stringify(artifact.body)
      return !detectL4OrSecretLeak(body).leaked
    })
    .map(artifact => ({ artifact, rank: relevance(artifact, task) }))
    .filter(entry => entry.rank > 0)
    .sort((a, b) => b.rank - a.rank || bulletScore(b.artifact) - bulletScore(a.artifact)
      || a.artifact.artifactId.localeCompare(b.artifact.artifactId))
    .map(entry => entry.artifact)
}

function writeManagedBlock(agentsPath: string, block: string): void {
  let existing = ''
  try { existing = readFileSync(agentsPath, 'utf8') } catch { existing = '' }
  const startIdx = existing.indexOf(BLOCK_START)
  const endIdx = existing.indexOf(BLOCK_END)
  const managed = `${BLOCK_START}\n${block.trim()}\n${BLOCK_END}`
  const next = startIdx >= 0 && endIdx > startIdx
    ? `${existing.slice(0, startIdx)}${managed}${existing.slice(endIdx + BLOCK_END.length)}`
    : `${existing.trim() ? `${existing.trim()}\n\n` : ''}${managed}\n`
  mkdirSync(dirname(agentsPath), { recursive: true })
  writeFileSync(agentsPath, next, 'utf8')
}

/**
 * Takes the pack back out of the worktree once the agent is done with it, so what the owner reviews and merges
 * is the agent's change alone. Files the repository already tracked are left as the agent left them.
 */
export function removeContextPack(worktreePath: string, ledger: LearningLedger, owner: string): void {
  const untracked = new Set(runIsolatedGit(worktreePath, ['ls-files', '--others', '--', 'AGENTS.md', DEFAULT_SKILLS_DIR]).split('\n'))
  const agentsPath = join(worktreePath, 'AGENTS.md')
  if (existsSync(agentsPath)) {
    const text = readFileSync(agentsPath, 'utf8')
    const start = text.indexOf(BLOCK_START)
    const end = text.indexOf(BLOCK_END)
    if (start >= 0 && end > start) {
      const rest = `${text.slice(0, start).trimEnd()}\n${text.slice(end + BLOCK_END.length).trimStart()}`
      if (!rest.trim() && untracked.has('AGENTS.md')) rmSync(agentsPath)
      else writeFileSync(agentsPath, rest, 'utf8')
    }
  }
  for (const { body } of ledger.listArtifacts(owner, { status: 'active', limit: 500 })) {
    if (body.kind !== 'skill') continue
    const relative = `${DEFAULT_SKILLS_DIR}/${body.slug}/SKILL.md`
    if (untracked.has(relative) && readFileSync(join(worktreePath, relative), 'utf8') === body.markdown) {
      rmSync(join(worktreePath, DEFAULT_SKILLS_DIR, body.slug), { recursive: true })
    }
  }
}

/**
 * Writes the learned context an external agent should start from into its worktree: playbook
 * bullets and preferences as a managed block in `AGENTS.md`, promoted skills as `SKILL.md`
 * files. Bounded by a token budget, and never carrying another audience's private material.
 */
export function compileContextPack(input: {
  task: ContextPackTask
  worktreePath: string
  ledger?: LearningLedger
  owner?: string
  tokenBudget?: number
  skillsDir?: string
}): ContextPackResult {
  const result: ContextPackResult = {
    agentsPath: null, skillPaths: [], includedArtifactIds: [], skippedArtifactIds: [], estimatedTokens: 0,
  }
  if (!input.ledger || !input.owner) return result
  const budget = Math.max(200, Math.min(32_000, Math.trunc(input.tokenBudget ?? DEFAULT_TOKEN_BUDGET)))
  const selected = selectArtifacts(input.ledger.listArtifacts(input.owner, { status: 'active', limit: 500 }), input.task)

  const bullets: string[] = []
  const preferences: string[] = []
  const rules: string[] = []
  const bindings: string[] = []
  const skills: LearningArtifactRecord[] = []
  let spent = 0
  const fits = (text: string) => {
    const cost = estimateTokens(text)
    if (spent + cost > budget) return false
    spent += cost
    return true
  }

  for (const artifact of selected) {
    const body = artifact.body
    if (body.kind === 'playbook_bullet') {
      const line = renderPlaybookBullet(body)
      if (fits(line)) { bullets.push(line); result.includedArtifactIds.push(artifact.artifactId) }
      else result.skippedArtifactIds.push(artifact.artifactId)
    } else if (body.kind === 'preference') {
      const line = `- ${body.text}`
      if (fits(line)) { preferences.push(line); result.includedArtifactIds.push(artifact.artifactId) }
      else result.skippedArtifactIds.push(artifact.artifactId)
    } else if (body.kind === 'rule') {
      const line = `- ${body.ruleText}`
      if (fits(line)) { rules.push(line); result.includedArtifactIds.push(artifact.artifactId) }
      else result.skippedArtifactIds.push(artifact.artifactId)
    } else if (body.kind === 'tool_binding') {
      const line = `- Use \`${body.toolName}\` instead of improvising: ${body.procedure}`
      if (fits(line)) { bindings.push(line); result.includedArtifactIds.push(artifact.artifactId) }
      else result.skippedArtifactIds.push(artifact.artifactId)
    } else {
      skills.push(artifact)
    }
  }

  const skillsRoot = join(input.worktreePath, input.skillsDir ?? DEFAULT_SKILLS_DIR)
  const skillNames: string[] = []
  for (const artifact of skills) {
    if (artifact.body.kind !== 'skill') continue
    if (!fits(artifact.body.markdown)) { result.skippedArtifactIds.push(artifact.artifactId); continue }
    mkdirSync(skillsRoot, { recursive: true })
    const skillPath = assertContainedPath(skillsRoot, join(skillsRoot, artifact.body.slug, 'SKILL.md'))
    mkdirSync(dirname(skillPath), { recursive: true })
    writeFileSync(skillPath, artifact.body.markdown, 'utf8')
    result.skillPaths.push(skillPath)
    skillNames.push(artifact.body.slug)
    result.includedArtifactIds.push(artifact.artifactId)
  }

  const blockSections = [
    bullets.length > 0 ? ['## Learned playbook', ...bullets].join('\n') : '',
    rules.length > 0 ? ['## Learned rules', ...rules].join('\n') : '',
    preferences.length > 0 ? ['## Owner preferences', ...preferences].join('\n') : '',
    bindings.length > 0 ? ['## Deterministic tools', ...bindings].join('\n') : '',
    skillNames.length > 0 ? ['## Available skills', ...skillNames.map(name => `- \`/${name}\``)].join('\n') : '',
  ].filter(Boolean)

  result.estimatedTokens = spent
  if (blockSections.length === 0) return result
  const agentsPath = assertContainedPath(input.worktreePath, join(input.worktreePath, 'AGENTS.md'))
  writeManagedBlock(agentsPath, [
    'Everything below was learned from verified outcomes and may be stale; the repository wins on conflict.',
    '',
    ...blockSections,
  ].join('\n'))
  result.agentsPath = agentsPath
  return result
}
