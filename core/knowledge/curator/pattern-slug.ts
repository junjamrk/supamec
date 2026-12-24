import { segmentForCjkFts } from '../cjk-fts.ts'
import type { ChatModelPort } from '../../ports.ts'
import { immutableSet } from '../../sdk/collections.ts'

/** Stable, human-readable slugs for recurring task patterns, shared by trajectories, the reflector and skill distillation. */
export function slugifySkillName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/gu, '-')
    .replace(/-{2,}/gu, '-')
    .replace(/^-+|-+$/gu, '')
  return cleaned || 'distilled-workflow'
}

const NON_SEMANTIC_ID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?:run|sess|session|trj|traj|sig|hrun|id)[_:-][A-Za-z0-9_-]{4,})$/iu

const TRAJECTORY_STOP_WORDS = immutableSet([
  'the', 'a', 'an', 'and', 'or', 'for', 'to', 'in', 'on', 'at', 'of', 'with', 'from', 'by', 'this', 'that',
  'please', 'help', 'me', 'run', 'task', 'goal', 'workflow', 'check', 'using', 'into', 'via',
])

export function isNonSemanticPatternId(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return true
  if (NON_SEMANTIC_ID_RE.test(trimmed)) return true
  // Bare hex strings >= 16 chars
  if (/^[0-9a-f]{16,}$/iu.test(trimmed)) return true
  return false
}

/**
 * Deterministic semantic task-pattern slugifier.
 * NEVER clusters on random UUIDs or `runId`/`sessionId` identifiers.
 */
export function normalizeTrajectoryPatternSlug(input: {
  patternSlug?: unknown
  taskPattern?: unknown
  taskCategory?: unknown
  goal?: unknown
  summary?: unknown
  scopeKey?: unknown
  steps?: readonly string[]
  toolsUsed?: readonly string[]
}): string {
  const explicitPattern = typeof input.patternSlug === 'string'
    ? input.patternSlug.trim()
    : (typeof input.taskPattern === 'string' ? input.taskPattern.trim() : '')
  if (explicitPattern && !isNonSemanticPatternId(explicitPattern)) {
    return slugifySkillName(explicitPattern)
  }

  const scope = typeof input.scopeKey === 'string' ? input.scopeKey.trim() : ''
  if (scope && !isNonSemanticPatternId(scope) && !/^(?:run|session|sess):/iu.test(scope)) {
    return slugifySkillName(scope)
  }

  const category = typeof input.taskCategory === 'string' && !isNonSemanticPatternId(input.taskCategory)
    ? slugifySkillName(input.taskCategory)
    : ''
  const rawGoal = [
    typeof input.goal === 'string' ? input.goal : '',
    typeof input.summary === 'string' ? input.summary : '',
  ].find(s => s.trim().length > 0) ?? ''

  const cleanedGoal = rawGoal
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, ' ')
    .replace(/\b(?:run|sess|session|pr|mr|issue|ticket)[_:#-]?\d+[A-Za-z0-9_-]*/giu, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}(?:T[0-9:.+-]+Z?)?\b/gu, ' ')
    .replace(/["'`][^"'`]{1,40}["'`]/gu, ' ')
    .trim()

  const goalTokens = segmentForCjkFts(cleanedGoal, { forQuery: true })
    .split(/\s+/u)
    .map(t => t.trim().toLowerCase())
    .filter(t => t.length >= 2 && !TRAJECTORY_STOP_WORDS.has(t) && !/^\d+$/u.test(t))
    .slice(0, 4)

  if (category && goalTokens.length > 0) {
    const merged = [category, ...goalTokens.filter(t => t !== category)].slice(0, 5).join('-')
    return slugifySkillName(merged)
  }
  if (goalTokens.length > 0) {
    return slugifySkillName(goalTokens.join('-'))
  }
  if (category) {
    return category
  }
  const toolSig = (input.toolsUsed ?? [])
    .map(t => t.trim().toLowerCase())
    .filter(t => t && !isNonSemanticPatternId(t))
    .slice(0, 3)
  if (toolSig.length > 0) {
    return slugifySkillName(`workflow-${toolSig.join('-')}`)
  }
  return 'distilled-workflow'
}

/** The model's name for this kind of work, or null when it gave none. */
export async function nameWorkflowWithModel(
  modelPort: ChatModelPort,
  input: {
    goal?: string
    taskCategory?: string
    steps?: readonly string[]
    summary?: string
    /** Names already in use, so the same kind of work keeps one name. */
    known?: readonly string[]
  },
): Promise<string | null> {
  try {
    const resp = await modelPort.turn({
      usageContext: { origin: 'reading', stage: 'digest', purpose: 'pattern_name' },
      instructions: 'Return ONLY a short 2-4 word kebab-case task pattern slug (e.g., "deploy-canary-check", "fix-auth-tests") describing this reusable workflow. Return one of the known slugs when it names the same kind of work. No JSON, no explanation.',
      messages: [{
        role: 'user',
        content: JSON.stringify({
          taskCategory: input.taskCategory ?? '',
          goal: (input.goal ?? '').slice(0, 240),
          steps: (input.steps ?? []).slice(0, 6),
          summary: (input.summary ?? '').slice(0, 240),
          ...(input.known?.length ? { known: input.known.slice(0, 60) } : {}),
        }),
      }],
      tools: [],
      sensitivity: 'normal',
      timeoutMs: 10_000,
    })
    const candidate = resp.text.trim().split(/\s+/u)[0] ?? ''
    if (candidate && /^[a-z0-9\u4e00-\u9fff][a-z0-9\u4e00-\u9fff_-]{2,48}$/iu.test(candidate) && !isNonSemanticPatternId(candidate)) {
      return slugifySkillName(candidate)
    }
  } catch {
    // Asked again the next night.
  }
  return null
}
