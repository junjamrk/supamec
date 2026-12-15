import { immutableSet } from '../../core/sdk/collections.ts'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

import { managedWorktreeDirs } from '../../core/sdk/index.ts'

export const MAX_READ_BYTES = 1024 * 1024
export const IGNORED_DIRS = immutableSet(['.git', 'node_modules', ...managedWorktreeDirs, 'dist', 'build', '.next'])

export function isProtectedRepoSegment(seg: string): boolean {
  const lower = seg.toLowerCase()
  return lower === '.git' || managedWorktreeDirs.some(dir => dir === lower)
}

export function assertNoProtectedRelativeSegment(rootReal: string, targetReal: string, rawPath: string): void {
  const rel = relative(rootReal, targetReal).replace(/\\/g, '/')
  if (!rel) return
  if (rel.split('/').filter(Boolean).some(isProtectedRepoSegment)) {
    throw new Error(`Protected .git or managed worktree target rejected: '${rawPath}'`)
  }
}

export function containsPrivateBrainSegment(value: string): boolean {
  return /(?:^|[/\\])private-brain(?:[/\\]|$)/iu.test(value)
}

export function isPathInsideOrEqual(candidateReal: string, rootReal: string): boolean {
  const rel = relative(rootReal, candidateReal)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export function assertAllowedWorkspaceRoot(
  workspaceRoot: string,
  allowedWorkspaceRoots: readonly string[],
): string {
  if (!workspaceRoot || workspaceRoot.includes('\0')) {
    throw new Error(`Invalid workspaceRoot: '${workspaceRoot}'`)
  }
  const normalizedRaw = workspaceRoot.replace(/\\/g, '/')
  if (normalizedRaw.split('/').some(seg => seg === '..')) {
    throw new Error(`Ancestor traversal rejected in workspaceRoot: '${workspaceRoot}'`)
  }
  if (containsPrivateBrainSegment(normalizedRaw)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
  }
  if (!allowedWorkspaceRoots || allowedWorkspaceRoots.length === 0) {
    throw new Error('allowedWorkspaceRoots must contain at least one directory')
  }
  const resolvedCandidate = resolve(workspaceRoot)
  if (!existsSync(resolvedCandidate)) {
    throw new Error(`workspaceRoot does not exist: '${workspaceRoot}'`)
  }
  const candidateReal = realpathSync(resolvedCandidate)
  if (containsPrivateBrainSegment(candidateReal)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${candidateReal}'`)
  }
  for (const allowed of allowedWorkspaceRoots) {
    if (!allowed || allowed.includes('\0')) continue
    const resolvedAllowed = resolve(allowed)
    if (!existsSync(resolvedAllowed)) continue
    const allowedReal = realpathSync(resolvedAllowed)
    if (containsPrivateBrainSegment(allowedReal)) continue
    if (isPathInsideOrEqual(candidateReal, allowedReal)) {
      return candidateReal
    }
  }
  throw new Error(`workspaceRoot '${workspaceRoot}' is outside allowedWorkspaceRoots`)
}

export function resolveSafeRepoPath(workspaceRoot: string, candidatePath: string): string {
  if (!candidatePath || candidatePath.includes('\0')) {
    throw new Error(`Invalid repository path: '${candidatePath}'`)
  }
  const rootReal = realpathSync(resolve(workspaceRoot))
  if (containsPrivateBrainSegment(rootReal)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
  }
  if (isAbsolute(candidatePath)) {
    if (containsPrivateBrainSegment(candidatePath)) {
      throw new Error(`Access to private-brain is strictly forbidden: '${candidatePath}'`)
    }
    const resolvedAbs = resolve(candidatePath)
    if (!existsSync(resolvedAbs)) {
      if (!isPathInsideOrEqual(resolvedAbs, rootReal)) {
        throw new Error(`Path escapes workspaceRoot: '${candidatePath}'`)
      }
      throw new Error(`Path does not exist in workspace: '${candidatePath}'`)
    }
    const absReal = realpathSync(resolvedAbs)
    if (containsPrivateBrainSegment(absReal)) {
      throw new Error(`Access to private-brain is strictly forbidden: '${candidatePath}'`)
    }
    if (isPathInsideOrEqual(absReal, rootReal)) {
      assertNoProtectedRelativeSegment(rootReal, absReal, candidatePath)
      return absReal
    }
    throw new Error(`Path escapes workspaceRoot: '${candidatePath}'`)
  }
  const normalized = candidatePath.replace(/\\/g, '/')
  const segments = normalized.split('/').filter(Boolean)
  if (segments.some(seg => seg === '..')) {
    throw new Error(`Path traversal rejected: '${candidatePath}'`)
  }
  if (segments.some(isProtectedRepoSegment)) {
    throw new Error(`Protected .git or managed worktree target rejected: '${candidatePath}'`)
  }
  if (containsPrivateBrainSegment(normalized)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${candidatePath}'`)
  }
  const joined = resolve(rootReal, normalized)
  if (!existsSync(joined)) {
    throw new Error(`Path does not exist in workspace: '${candidatePath}'`)
  }
  const targetReal = realpathSync(joined)
  if (containsPrivateBrainSegment(targetReal)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${candidatePath}'`)
  }
  if (!isPathInsideOrEqual(targetReal, rootReal)) {
    throw new Error(`Symlink escapes workspaceRoot: '${candidatePath}'`)
  }
  assertNoProtectedRelativeSegment(rootReal, targetReal, candidatePath)
  return targetReal
}

export function resolveSafeWritableRepoPath(
  workspaceRoot: string,
  candidatePath: string,
  opts: { allowCreate?: boolean } = {},
): string {
  if (!candidatePath || candidatePath.includes('\0') || isAbsolute(candidatePath)) {
    throw new Error(`Invalid writable repository path: '${candidatePath}'`)
  }
  const normalized = candidatePath.replace(/\\/g, '/')
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0 || segments.some(seg => seg === '..' || seg === '.' || isProtectedRepoSegment(seg))) {
    throw new Error(`Path traversal or protected .git target rejected: '${candidatePath}'`)
  }
  if (containsPrivateBrainSegment(normalized)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${candidatePath}'`)
  }
  const rootReal = realpathSync(resolve(workspaceRoot))
  if (containsPrivateBrainSegment(rootReal)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
  }
  const target = resolve(rootReal, normalized)
  if (existsSync(target)) {
    const targetReal = realpathSync(target)
    if (containsPrivateBrainSegment(targetReal) || !isPathInsideOrEqual(targetReal, rootReal)) {
      throw new Error(`Symlink escapes workspaceRoot: '${candidatePath}'`)
    }
    assertNoProtectedRelativeSegment(rootReal, targetReal, candidatePath)
    return targetReal
  }
  if (!opts.allowCreate) {
    throw new Error(`Path does not exist in workspace: '${candidatePath}'`)
  }
  let probe = dirname(target)
  while (!existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  const ancestorReal = realpathSync(probe)
  if (!isPathInsideOrEqual(ancestorReal, rootReal)) {
    throw new Error(`Parent symlink escapes workspaceRoot: '${candidatePath}'`)
  }
  assertNoProtectedRelativeSegment(rootReal, ancestorReal, candidatePath)
  return target
}

export function validateGitRef(ref: string, label = 'ref'): string {
  const trimmed = ref.trim()
  if (!trimmed || trimmed.startsWith('-') || /[\s\0\r\n]/u.test(trimmed)) {
    throw new Error(`Invalid git ${label}: '${ref}'`)
  }
  return trimmed
}
