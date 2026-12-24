import { createHash } from 'node:crypto'

export type DocumentScope =
  | { kind: 'brain' }
  | { kind: 'session'; sessionId: string }
  | { kind: 'assistant'; specId: string }

export type BrainScope = { kind: 'owner' } | DocumentScope

/** Constructed by the host from a resolved session and its active spec, never a model argument. */
export interface BrainFocus {
  sessionId?: string
  specId?: string
  includeBrain?: boolean
}

export function scopeKey(value: string) {
  if (!value.trim()) throw new Error('Empty memory identity')
  return createHash('sha256').update(value).digest('hex').slice(0, 32)
}

export function scopePrefix(owner: string, scope: DocumentScope) {
  if (scope.kind === 'brain') {
    return `documents/${scopeKey(owner)}-b-`
  }
  const suffix = scope.kind === 'session' ? 's-' + scopeKey(scope.sessionId) : 'a-' + scopeKey(scope.specId)
  return `scoped/${scopeKey(owner)}-${suffix}-`
}

export function focusPrefixes(owner: string, focus: BrainFocus) {
  const prefixes: string[] = []
  if (focus.sessionId) prefixes.push(scopePrefix(owner, { kind: 'session', sessionId: focus.sessionId }))
  if (focus.specId) prefixes.push(scopePrefix(owner, { kind: 'assistant', specId: focus.specId }))
  if (focus.includeBrain) prefixes.push(scopePrefix(owner, { kind: 'brain' }))
  return prefixes
}

export function isScopedPage(slug: string) {
  return /^(?:[\\/]|\.[\\/])*scoped(?:[\\/]|$)/iu.test(slug.trim())
}

export function isDocumentPage(slug: string) {
  return /^(?:[\\/]|\.[\\/])*documents(?:[\\/]|$)/iu.test(slug.trim())
}

export function isOwnerDocumentPage(slug: string, owner: string): boolean {
  const clean = slug.trim().replace(/^(?:[\\/]|\.[\\/])+/u, '')
  return clean.startsWith(scopePrefix(owner, { kind: 'brain' }))
}

export function isForeignOwnerProtectedSlug(slug: string, owner: string): boolean {
  const clean = slug.trim().replace(/^(?:[\\/]|\.[\\/])+/u, '')
  if (clean.startsWith('documents/')) {
    return !clean.startsWith(scopePrefix(owner, { kind: 'brain' }))
  }
  if (clean.startsWith('scoped/')) {
    return !clean.startsWith(`scoped/${scopeKey(owner)}-`)
  }
  return false
}

export const brainStoragePath = /(?:^|[/\\])(?:private|work)-(?:brain(?:[/\\]|$)|kb\.sqlite(?:-\w+)?$)/iu
