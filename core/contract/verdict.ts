import { z } from 'zod'
import { obligationStates, refSchema } from '../domain.ts'

export const CONCLUSION_MAX_CHARS = 40
export const WHY_MAX_CHARS = 60

export const verdictActionKinds = ['open_link', 'draft_reply', 'mark_done'] as const

export const DEFAULT_SAFE_ACTION_PROTOCOLS = ['https:', 'http:'] as const

const registeredActionProtocols = new Set<string>(DEFAULT_SAFE_ACTION_PROTOCOLS)

export function normalizeActionProtocol(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return ''
  return trimmed.endsWith(':') ? trimmed : `${trimmed}:`
}

export function registerAllowedActionProtocols(protocols: readonly string[]): void {
  for (const raw of protocols) {
    const norm = normalizeActionProtocol(raw)
    if (norm) registeredActionProtocols.add(norm)
  }
}

export function unregisterAllowedActionProtocols(protocols: readonly string[]): void {
  for (const raw of protocols) {
    const norm = normalizeActionProtocol(raw)
    if (norm && !(DEFAULT_SAFE_ACTION_PROTOCOLS as readonly string[]).includes(norm)) {
      registeredActionProtocols.delete(norm)
    }
  }
}

export function resetAllowedActionProtocols(): void {
  registeredActionProtocols.clear()
  for (const proto of DEFAULT_SAFE_ACTION_PROTOCOLS) {
    registeredActionProtocols.add(proto)
  }
}

export function getAllowedActionProtocols(): string[] {
  return [...registeredActionProtocols]
}

export function codePointLength(value: string): number {
  return [...value].length
}

export function isSafeActionUrl(target: string, allowedProtocols?: readonly string[]): boolean {
  if (!target || /[\s\u0000-\u001f\u007f]/u.test(target)) return false
  let parsed: URL
  try {
    parsed = new URL(target)
  } catch {
    return false
  }
  const allowed = allowedProtocols
    ? new Set(allowedProtocols.map(normalizeActionProtocol).filter(Boolean))
    : registeredActionProtocols
  if (!allowed.has(parsed.protocol)) return false
  if (parsed.username !== '' || parsed.password !== '') return false
  const afterScheme = target.slice(parsed.protocol.length)
  if (afterScheme.startsWith('//')) {
    const authority = afterScheme.slice(2).split(/[/?#\\]/u, 1)[0] ?? ''
    if (authority.length === 0 || authority.includes('@')) return false
  }
  return true
}

export const verdictShapeSchema = z.object({
  conclusion: z.string().regex(/\S/u, 'Conclusion must not be blank'),
  state: z.enum(obligationStates).optional(),
  evidence: z.object({
    events: z.array(refSchema),
    entities: z.array(z.string().regex(/\S/u, 'Entity key must not be blank')),
    knowledgeRevisions: z.array(z.string().regex(/\S/u, 'Knowledge revision must not be blank')).optional(),
    decisionRefs: z.array(z.string().regex(/\S/u, 'Decision ref must not be blank')).optional(),
  }).strict(),
  action: z.object({
    kind: z.enum(verdictActionKinds),
    target: z.string().regex(/\S/u, 'Action target must not be blank').optional(),
  }).strict().optional(),
  why: z.string().regex(/\S/u, 'Why must not be blank').optional(),
}).strict()

type VerdictShape = z.infer<typeof verdictShapeSchema>

export function normalizeVerdict(data: VerdictShape): VerdictShape {
  const result: VerdictShape = {
    conclusion: data.conclusion.trim(),
    evidence: data.evidence,
  }
  if (data.state !== undefined) result.state = data.state
  if (data.action !== undefined) result.action = data.action
  if (data.why !== undefined) result.why = data.why.trim()
  return result
}

export const verdictSchema = verdictShapeSchema.superRefine((data, ctx) => {
  if (/[\r\n]/u.test(data.conclusion)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['conclusion'],
      message: 'Conclusion must be a single line',
    })
  }
  if (codePointLength(data.conclusion.trim()) > CONCLUSION_MAX_CHARS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['conclusion'],
      message: `Conclusion must be at most ${CONCLUSION_MAX_CHARS} characters`,
    })
  }
  if (data.why !== undefined && codePointLength(data.why.trim()) > WHY_MAX_CHARS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['why'],
      message: `Why must be at most ${WHY_MAX_CHARS} characters`,
    })
  }
  if (data.action?.kind === 'open_link' && data.action.target !== undefined && !isSafeActionUrl(data.action.target)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['action', 'target'],
      message: 'open_link target must use an allowed protocol (default https or http) without whitespace or credentials',
    })
  }
}).transform(normalizeVerdict)

export type Verdict = z.infer<typeof verdictSchema>

export const rejectionCodes = [
  'invalid_schema',
  'too_long',
  'ungrounded_state',
  'stale_entity',
  'banned_phrase',
  'markup_residue',
  'out_of_scope_ref',
] as const

export type RejectionCode = typeof rejectionCodes[number]

export type VerdictViolation = {
  code: RejectionCode
  field: string
  detail: string
}

export type VerdictValidationResult =
  | { ok: true, verdict: Verdict }
  | { ok: false, violations: VerdictViolation[] }
