import { statSync } from 'node:fs'
import { brainStoragePath } from '../knowledge/scope.ts'
import { canonicalizePath } from '../runtime/sandbox/env.ts'
import { immutableSet } from '../sdk/collections.ts'
import { resolve as resolvePath, relative as relativePath, isAbsolute as isAbsolutePath, sep as pathSep } from 'node:path'
import { normalizeInitiative, type InitiativeLevel } from '../domain.ts'
import { autonomyLevels, type AutonomyLevel } from './autonomy.ts'
import type { EvaluateToolCallInput as PortEvaluateToolCallInput, ToolGateVerdict as PortToolGateVerdict } from '../ports.ts'
import { OutboundError, type RedLineHit } from '../outbound/intent-types.ts'

export type ScopeKey = string
export type { InitiativeLevel }
export type ToolRuleScopeLevel = 'deny' | 'site' | 'tool' | 'connector' | 'category'
export type ToolRuleEffect = 'deny' | 'require_approval' | 'always_allow'
export type DisclosureRuleAction = 'hard_block' | 'redact'
export type LearningProposalKind = 'initiative_demotion' | 'dream_owner_locked'
export type LearningProposalStatus = 'open' | 'accepted' | 'dismissed'

export type LearningSignalKind =
  | 'draft_approved_unmodified'
  | 'draft_edited'
  | 'draft_rejected_explicit'
  | 'draft_expired_unattended'
  | 'funnel_feedback'
  | 'claim_corrected'
  | 'dream_reverted'
  | 'harness_trajectory'
  | 'verdict_violation'
  | 'disclosure_corrected'
  | 'code_review_feedback'
  | 'tool_policy_rejected'
  | 'verbal_correction'

export interface Chosen<T> { value: T; source: ScopeKey | 'factory'; revision: number; updatedAt?: number }
export interface PolicyDialRecord { owner: string; scopeKey: ScopeKey; field: string; value: unknown; revision: number; updatedAt: number }
/**
 * Two dials resolve along the scope chain: `autonomyLevel` (the action axis — a per-contact, category
 * or channel override of the owner's autonomy matrix) and `initiative` (the notification axis).
 */
export interface ResolvedDials { autonomyLevel: Chosen<AutonomyLevel>; initiative: Chosen<InitiativeLevel>; extra: Record<string, Chosen<unknown>> }
export interface ToolRuleRecord { ruleId: string; owner: string; scopeLevel: ToolRuleScopeLevel; targetPattern: string; effect: ToolRuleEffect; priority: number; createdAt: number; updatedAt: number }

export interface EvaluateToolCallInput extends PortEvaluateToolCallInput {
  owner: string; tool: string; args?: Record<string, unknown>; toolKind?: string; cwd?: string
  targetUrl?: string; allowedRoots?: readonly string[]; trustedSites?: readonly string[]; autoReview?: boolean
  connector?: string; category?: string; site?: string; scopeChain?: readonly ScopeKey[]; taintTags?: readonly string[]
}

export interface ToolGateVerdict extends PortToolGateVerdict {
  decision: ToolRuleEffect; reason: string; matchedRules: ToolRuleRecord[]; winningScopeLevel?: ToolRuleScopeLevel
  redLines: RedLineHit[]; taintNarrowed: boolean; effectiveLevel: AutonomyLevel; dials: ResolvedDials
}

export interface DisclosureRuleRecord { ruleId: string; owner: string; scopeKey: ScopeKey; pattern: string; label: string; action: DisclosureRuleAction; createdAt: string }
export interface DisclosureCheckHit { ruleId: string; label: string; action: DisclosureRuleAction; pattern: string; matches: string[] }
export interface DisclosureCheckResult { blocked: boolean; redacted: boolean; redactedText: string; hits: DisclosureCheckHit[] }
export interface LearningProposalRecord {
  proposalId: string; owner: string; kind: LearningProposalKind; scopeKey: ScopeKey
  payload: Record<string, unknown>; status: LearningProposalStatus; createdAt: number; resolvedAt: number | null
}

export const DEMOTION_CONSECUTIVE_REJECTIONS = 3
export const UNATTENDED_EXPIRATION_MS = 30 * 60 * 1000

export const FACTORY_DEFAULTS = {
  autonomyLevel: 'ask' as AutonomyLevel,
  initiative: 3 as InitiativeLevel,
} as const

export const UNTRUSTED_TAINT_TAGS = immutableSet(['external_untrusted', 'agent_dreamed', 'third_party_untrusted'])


export function normalizeDialLevel(raw: unknown): AutonomyLevel {
  if (typeof raw === 'string' && (autonomyLevels as readonly string[]).includes(raw)) return raw as AutonomyLevel
  throw new OutboundError(400, 'invalid_state', `Unsupported autonomyLevel dial value: ${String(raw)}`)
}

export function normalizeDialInitiative(raw: unknown): InitiativeLevel {
  if (raw === 0 || raw === 1 || raw === 2 || raw === 3 || raw === 4 || raw === 'strict' || raw === 'normal' || raw === 'proactive') {
    return normalizeInitiative(raw)
  }
  throw new OutboundError(400, 'invalid_state', `Unsupported initiative dial value: ${String(raw)}`)
}

export function requireNonEmptyPolicyStr(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new OutboundError(400, 'invalid_state', `Expected a non-empty ${label}`)
  return value.trim()
}

export function matchesPattern(pattern: string, target: string | undefined): boolean {
  if (!target) return false
  if (pattern === '*' || pattern === target) return true
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '.*').replace(/\?/gu, '.')
  return new RegExp(`^${escaped}$`, 'u').test(target)
}

/** The rule for one tool on one site. No tool name contains a space, so it can never be read as a rule for a tool. */
export const toolOnSite = (tool: string, site: string): string => `${tool} on ${site}`

/** Every site a call names. An address that cannot be read counts as a site of its own, which no rule allows. */
export function sitesOf(input: Pick<EvaluateToolCallInput, 'targetUrl' | 'args'>): string[] {
  const urls = [input.targetUrl, ...URL_ARG_KEYS.map(key => input.args?.[key])]
    .filter((url): url is string => typeof url === 'string' && url.trim() !== '')
  return [...new Set(urls.map(url => URL.parse(url.trim())?.hostname.toLowerCase() ?? ''))]
}

export function isSafeDisclosurePattern(pattern: string): boolean {
  if (!pattern || pattern.length > 500) return false
  return !/\([^)]*[+*][^)]*\)[+*{]/u.test(pattern)
}

export function compileDisclosureRegex(pattern: string): RegExp {
  if (!isSafeDisclosurePattern(pattern)) {
    return new RegExp(pattern.slice(0, 200).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'giu')
  }
  const literalMatch = /^\/(.+)\/([a-z]*)$/u.exec(pattern)
  if (literalMatch) {
    const body = literalMatch[1] ?? ''
    const rawFlags = literalMatch[2] ?? ''
    const flags = rawFlags.includes('g') ? rawFlags : `${rawFlags}g`
    try { return new RegExp(body, flags) } catch { return new RegExp(body.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'giu') }
  }
  return new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'giu')
}

const SENSITIVE_PATH_PATTERNS = [
  brainStoragePath,
  /(?:^|[/\\])\.(?:ssh|aws|gnupg|kube|docker|npmrc|netrc|git-credentials)(?:[/\\]|$)/iu,
  /(?:^|[/\\])\.env(?:\.[^/\\]+)?$/iu,
  /(?:^|[/\\])keychains?(?:[/\\]|$)/iu,
  /^\/etc\/(?:passwd|shadow|sudoers)$/iu,
]
const BLOCKED_SHELL_PATTERNS = [
  /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:\/|~|\$HOME|\*)\s*(?:$|;|&|\|)/iu,
  /\bmkfs(?:\.[a-z0-9]+)?\b/iu,
  /\bdd\s+if=.*\bof=\/dev\//iu,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/u,
  /\b(?:curl|wget)\b[^|;\n]*\|\s*(?:sh|bash|zsh)\b/iu,
  /\bsecurity\s+find-generic-password\b/iu,
  /\bcat\s+[^|;\n]*(?:\.ssh\/|\.aws\/|(?:private|work)-brain\/)/iu,
]
const RISKY_SHELL_PATTERNS = [/\bsudo\b/iu, /\bgit\s+push\b/iu, /\bnpm\s+publish\b/iu, /\brm\s+-[a-z]*r[a-z]*f\b/iu, /\b(?:chmod|chown)\b/iu, /\bkill\s+-9\b|\bpkill\b/iu]
const SHELL_TOOL_NAMES = immutableSet(['bash', 'sh', 'zsh', 'exec', 'shell', 'run_command', 'run_in_sandbox', 'run_shell'])
const PATH_ARG_KEYS = ['path', 'filePath', 'file_path', 'targetPath', 'target_path', 'workspaceRoot', 'workspace_root', 'cwd', 'dir', 'source', 'dest'] as const
const URL_ARG_KEYS = ['targetUrl', 'target_url', 'url', 'endpoint', 'href'] as const

function isInsideDir(target: string, root: string): boolean {
  const rel = relativePath(root, target)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(`..${pathSep}`) && !isAbsolutePath(rel))
}

export function inspectToolArgs(input: EvaluateToolCallInput, protectedPaths: readonly string[] = []): {
  blockReason?: string; askReason?: string; untrustedReason?: string; derivedSite?: string
} {
  const args = input.args ?? {}
  const paths: string[] = []
  if (typeof input.cwd === 'string' && input.cwd.trim()) paths.push(input.cwd.trim())
  for (const k of PATH_ARG_KEYS) {
    const v = args[k]
    if (typeof v === 'string' && v.trim()) paths.push(v.trim())
  }
  for (const path of paths) {
    const target = canonicalizePath(resolvePath(input.cwd || '.', path))
    if (SENSITIVE_PATH_PATTERNS.some(re => re.test(path) || re.test(target))
      || protectedPaths.some(root => isInsideDir(target, root) || (input.tool === 'repo_search' && isInsideDir(root, target)))) {
      return { blockReason: 'sensitive_path_blocked' }
    }
    if (input.toolKind === 'read' || input.toolKind === 'read_only') {
      const file = statSync(target, { throwIfNoEntry: false })
      if (file?.isFile() && file.nlink !== 1) return { blockReason: 'sensitive_path_blocked' }
    }
  }

  const roots = [...(input.allowedRoots ?? []), ...(input.cwd ? [input.cwd] : [])].map(r => resolvePath(r))
  let untrustedPath = false
  if (roots.length > 0) {
    for (const k of PATH_ARG_KEYS) {
      if (k === 'cwd') continue
      const raw = args[k]
      if (typeof raw !== 'string' || !raw.trim()) continue
      const candidate = raw.trim()
      const base = input.cwd ? resolvePath(input.cwd) : roots[0]!
      const resolved = isAbsolutePath(candidate) ? resolvePath(candidate) : resolvePath(base, candidate)
      if (SENSITIVE_PATH_PATTERNS.some(re => re.test(resolved))) return { blockReason: 'sensitive_path_blocked' }
      if (!roots.some(r => isInsideDir(resolved, r))) {
        if (candidate.includes('..') || !isAbsolutePath(candidate)) return { blockReason: 'path_outside_workspace_denied' }
        untrustedPath = true
      }
    }
  }

  let askReason: string | undefined
  const toolLower = input.tool.trim().toLowerCase()
  if (input.toolKind === 'shell' || SHELL_TOOL_NAMES.has(toolLower)) {
    const cmdParts: string[] = []
    for (const k of ['command', 'cmd', 'script'] as const) if (typeof args[k] === 'string') cmdParts.push(args[k] as string)
    if (Array.isArray(args.argv)) cmdParts.push(args.argv.map(x => String(x)).join(' '))
    const cmd = cmdParts.join(' ').trim()
    if (cmd) {
      if (SENSITIVE_PATH_PATTERNS.some(re => re.test(cmd)) || BLOCKED_SHELL_PATTERNS.some(re => re.test(cmd))) return { blockReason: 'dangerous_shell_command_blocked' }
      if (RISKY_SHELL_PATTERNS.some(re => re.test(cmd))) askReason = 'shell_mutation_requires_approval'
    }
  }

  let rawUrl = typeof input.targetUrl === 'string' && input.targetUrl.trim() ? input.targetUrl.trim() : undefined
  if (!rawUrl) for (const k of URL_ARG_KEYS) { const v = args[k]; if (typeof v === 'string' && v.trim()) { rawUrl = v.trim(); break } }

  let derivedSite = input.site
  let hasExplicitUrl = false
  if (rawUrl) {
    hasExplicitUrl = true
    try {
      const parsed = new URL(rawUrl)
      const proto = parsed.protocol.toLowerCase()
      const host = parsed.hostname.toLowerCase()
      if (proto === 'file:' || proto === 'javascript:' || proto === 'data:' || host === '169.254.169.254' || host === 'metadata.google.internal') {
        return { blockReason: 'blocked_target_url' }
      }
      derivedSite = derivedSite ?? host
    } catch { return { blockReason: 'blocked_target_url' } }
  }

  const untrustedReason = hasExplicitUrl ? 'untrusted_site_requires_approval' : untrustedPath ? 'untrusted_path_requires_approval' : undefined
  return { ...(askReason ? { askReason } : {}), ...(untrustedReason ? { untrustedReason } : {}), ...(derivedSite ? { derivedSite } : {}) }
}
