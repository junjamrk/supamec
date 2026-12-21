import { z } from 'zod'

/**
 * Graded autonomy: one level scale for every action the agent can take, set per action × audience by
 * the owner. A session can override its cell. Safety checks can only lower the selected level.
 *
 *   observe      notice only, no draft
 *   draft        prepare it, the owner sends it
 *   ask          prepare it, send after the owner approves
 *   auto_undo    send after a visible undo window
 *   silent_auto  send immediately, report afterwards
 */
export const autonomyLevels = ['observe', 'draft', 'ask', 'auto_undo', 'silent_auto'] as const
export type AutonomyLevel = typeof autonomyLevels[number]
export const autonomyActions = ['local_work', 'draft', 'reply_1to1', 'group_post', 'pr_comment_push', 'calendar_change', 'computer_use'] as const
const scenarioAction = z.string().refine((id): id is `scenario.${string}.${string}` =>
  /^scenario\.[a-z][a-z0-9._-]{0,79}\.[a-z][a-z0-9._-]{0,79}$/u.test(id), 'Invalid scenario action')
export const autonomyActionSchema = z.union([z.enum(autonomyActions), scenarioAction])
export type AutonomyAction = z.infer<typeof autonomyActionSchema>
export const autonomyAudiences = ['self', 'known_1to1', 'group', 'external'] as const
export type AutonomyAudience = typeof autonomyAudiences[number]

export const autonomyLevelSchema = z.enum(autonomyLevels)
export const autonomyMatrixSchema = z.record(autonomyActionSchema, z.record(z.enum(autonomyAudiences), autonomyLevelSchema))
export type AutonomyMatrix = z.infer<typeof autonomyMatrixSchema>

const RANK: Readonly<Record<AutonomyLevel, number>> = Object.freeze({ observe: 0, draft: 1, ask: 2, auto_undo: 3, silent_auto: 4 })

/** The stricter of two levels: a ceiling applied to a request. */
export function stricterLevel(a: AutonomyLevel, b: AutonomyLevel): AutonomyLevel {
  return RANK[a] <= RANK[b] ? a : b
}
const lower = stricterLevel

/** Levels at which the agent sends without a per-item approval. */
export function isAutoLevel(level: AutonomyLevel): level is 'auto_undo' | 'silent_auto' {
  return level === 'auto_undo' || level === 'silent_auto'
}

/** How long an `auto_undo` send stays visible and cancellable before it goes out. */
export const AUTO_UNDO_WINDOW_MS = 60_000

/**
 * Pre-unification encoding of the same scale ("send modes"), mapped by behaviour: `strict` let the
 * agent initiate nothing (owner drafts only), which is `observe`. Only read paths use it — agent
 * spec files written before the rename, and the harness `send_mode` columns whose CHECK constraint
 * still lists these tokens.
 */
const LEGACY_TOKENS = Object.freeze({ strict: 'observe', default: 'ask', auto: 'auto_undo', 'auto-60s': 'auto_undo', 'auto-silent': 'silent_auto' } as const)
type LegacyToken = 'strict' | 'default' | 'auto-60s' | 'auto-silent'

/** Accepts a level, or a pre-unification send-mode token; null for anything else. */
export function parseAutonomyLevel(raw: unknown): AutonomyLevel | null {
  if (typeof raw !== 'string') return null
  if ((autonomyLevels as readonly string[]).includes(raw)) return raw as AutonomyLevel
  return Object.hasOwn(LEGACY_TOKENS, raw) ? LEGACY_TOKENS[raw as keyof typeof LEGACY_TOKENS] : null
}

/**
 * Levels an agent session can hold. For an agent's own outbound work `draft` and `ask` behave the
 * same (it prepares, the owner decides), so sessions use `ask` for both.
 */
export const agentSessionLevels = ['observe', 'ask', 'auto_undo', 'silent_auto'] as const
export type AgentSessionLevel = typeof agentSessionLevels[number]
export const agentSessionLevelSchema = z.enum(agentSessionLevels)

/** Reads a session level from a spec file, API input or harness column (level or legacy token). */
export function parseAgentSessionLevel(raw: unknown): AgentSessionLevel | null {
  const level = parseAutonomyLevel(raw)
  return level === null ? null : level === 'draft' ? 'ask' : level
}

/** The stricter of two session levels. */
export function stricterSessionLevel(a: AgentSessionLevel, b: AgentSessionLevel): AgentSessionLevel {
  return stricterLevel(a, b) as AgentSessionLevel
}

/** Storage token for the harness `send_mode` columns (CHECK-constrained to the legacy set). */
export function legacySendModeToken(level: AgentSessionLevel): LegacyToken {
  switch (level) {
    case 'observe': return 'strict'
    case 'ask': return 'default'
    case 'auto_undo': return 'auto-60s'
    case 'silent_auto': return 'auto-silent'
  }
}

/** Local work runs on its own; anything that leaves the machine asks first. */
export function factoryAutonomy(action: AutonomyAction, audience: AutonomyAudience): AutonomyLevel {
  if (action === 'local_work') return 'silent_auto'
  if (action === 'draft') return audience === 'self' ? 'silent_auto' : 'draft'
  return 'ask'
}

export interface AutonomyCaps {
  sessionLevel?: AutonomyLevel | null
  defaultLevel?: AutonomyLevel
  firstContact?: boolean
  largeAudience?: boolean
  /** Model compatibility tier of the model that would act. */
  modelTier?: 'certified' | 'degraded' | 'unsupported'
  redLines?: readonly string[]
  untrustedInput?: boolean
}

export interface ResolvedAutonomy {
  level: AutonomyLevel
  configured: AutonomyLevel
  source: 'session' | 'owner' | 'factory'
  cappedBy: string[]
}

export function resolveAutonomy(matrix: AutonomyMatrix | undefined, action: AutonomyAction, audience: AutonomyAudience, caps: AutonomyCaps = {}): ResolvedAutonomy {
  const owned = matrix?.[action]?.[audience]
  const configured = caps.sessionLevel ?? owned ?? caps.defaultLevel ?? factoryAutonomy(action, audience)
  const source = caps.sessionLevel != null ? 'session' : owned !== undefined ? 'owner' : 'factory'
  let level = configured
  const cappedBy: string[] = []
  const cap = (ceiling: AutonomyLevel, reason: string) => {
    if (RANK[level] > RANK[ceiling]) { level = lower(level, ceiling); cappedBy.push(reason) }
  }
  if (caps.modelTier === 'unsupported') cap('draft', 'model_unsupported')
  if (caps.modelTier === 'degraded') cap('ask', 'model_degraded')
  if (caps.redLines?.length) cap('ask', `red_line:${[...caps.redLines].sort().join(',')}`)
  if (caps.untrustedInput) cap('ask', 'untrusted_input')
  if (caps.firstContact) cap('ask', 'first_contact')
  if (caps.largeAudience) cap('ask', 'large_audience')
  return { level, configured, source, cappedBy }
}

export function outboundAutonomyAction(op: { kind: string }, targetKind: string, actionKind?: string): AutonomyAction {
  if (op.kind === 'action') return actionKind === 'git_push_or_mr' ? 'pr_comment_push' : 'calendar_change'
  return targetKind === 'dm' ? 'reply_1to1' : 'group_post'
}

export function outboundAutonomyAudience(input: { targetKind: string, externalMembers?: readonly string[], ownerHasSentToTarget?: boolean }): AutonomyAudience {
  if ((input.externalMembers?.length ?? 0) > 0) return 'external'
  if (input.targetKind === 'dm') return input.ownerHasSentToTarget === false ? 'external' : 'known_1to1'
  if (input.targetKind === 'agent') return 'self'
  return 'group'
}

/**
 * Passive suggestion, never a prompt: a cell may go one level up when the owner approved its last
 * `minStreak` actions unchanged and none was undone. Shown in settings only.
 */
export function suggestRaise(history: ReadonlyArray<{ approvedUnchanged: boolean, undone: boolean }>, current: AutonomyLevel, minStreak = 20): AutonomyLevel | null {
  if (current === 'silent_auto' || current === 'observe' || history.length < minStreak) return null
  const recent = history.slice(-minStreak)
  if (!recent.every(h => h.approvedUnchanged && !h.undone)) return null
  return autonomyLevels[RANK[current] + 1] ?? null
}
