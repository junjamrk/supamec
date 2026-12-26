// Adapted from T3 Code 9d2b91c7, packages/provider-acp/src/server/clientPolicy.ts.
// Copyright (c) 2026 T3 Tools Inc. Licensed under MIT.
// Changes: pin one workspace, reject symlinks below it, and require the host bridge
// for every edit except the matching, single-use write of an approved ACP tool call.
import type { ToolCallUpdate } from '@agentclientprotocol/sdk'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { brainStoragePath } from '../../knowledge/scope.ts'
import type { RuntimePermissionRequest } from '../adapter.ts'

const SENSITIVE_ACP_PATH_PATTERN = /(?:^|[/\\])(?:private-brain|\.ssh|vault\.enc\.json|vault\.master\.key|super-agent\.sqlite(?:-(?:wal|shm))?)(?:[/\\]|$)/iu

export function isProtectedAcpPath(target: string): boolean {
  return brainStoragePath.test(target) || SENSITIVE_ACP_PATH_PATTERN.test(target)
}
export interface AcpWorkspace {
  readonly cwd: string
  readonly root: string
}

export function acpWorkspace(cwd: string): AcpWorkspace {
  return { cwd: resolve(cwd), root: realpathSync.native(cwd) }
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** Only the configured cwd and its physical spelling are trusted aliases (e.g. /tmp on macOS). */
export function resolveInsideRoot(workspace: AcpWorkspace | string, path: string): string {
  if (!isAbsolute(path)) throw new Error('ACP file paths must be absolute')
  if (path.includes('\0') || path.split(sep).includes('..')) {
    throw new Error('Invalid ACP workspace path')
  }
  const { cwd, root } = typeof workspace === 'string' ? acpWorkspace(workspace) : workspace
  const base = inside(cwd, path) ? cwd : root
  if (!inside(base, path) || realpathSync.native(cwd) !== root) {
    throw new Error('Path is outside the session workspace')
  }

  const suffix = relative(base, path).split(sep).filter(Boolean)
  let existing = root
  for (const part of suffix) {
    const candidate = join(existing, part)
    const entry = lstatSync(candidate, { throwIfNoEntry: false })
    if (!entry) break
    if (entry.isSymbolicLink()) throw new Error('Paths through symlinks are outside the session workspace')
    existing = candidate
  }
  if (realpathSync.native(existing) !== existing) throw new Error('ACP workspace path changed')
  const target = join(root, ...suffix)
  if (isProtectedAcpPath(target)) throw new Error('Protected sensitive path')
  return target
}

const MAX_CHANGED_PATHS = 256
const PATH_KEYS = ['path', 'filePath', 'file_path', 'targetPath', 'target_path']
const MOVE_KEYS = [
  'oldPath', 'old_path', 'newPath', 'new_path', 'source', 'dest', 'destination', 'from', 'to',
  'sourcePath', 'source_path', 'destinationPath', 'destination_path',
]

export function isAcpMutationKind(kind: string): boolean {
  return kind === 'edit' || kind === 'delete' || kind === 'move'
}

export interface AcpToolScope {
  readonly kind: ToolCallUpdate['kind']
  readonly paths: ReadonlySet<string> | 'unknown'
}

/** ACP permission requests can be partial updates. Retain paths, never file contents. */
export function acpToolScope(tool: ToolCallUpdate, previous?: AcpToolScope): AcpToolScope {
  const kind = tool.kind ?? previous?.kind
  if (previous?.paths === 'unknown' || (previous?.kind && kind !== previous.kind)) {
    return { kind, paths: 'unknown' }
  }
  const paths = new Set(previous?.paths)
  function add(value: unknown): boolean {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) return false
    if (!isAbsolute(value) && (value.startsWith('~') || /^[a-z][a-z0-9+.-]*:/i.test(value) || value.includes('\\'))) return false
    paths.add(value)
    return paths.size <= MAX_CHANGED_PATHS
  }
  for (const location of tool.locations ?? []) {
    if (!add(location.path)) return { kind, paths: 'unknown' }
  }
  for (const entry of tool.content ?? []) {
    if (entry.type === 'diff' && !add(entry.path)) return { kind, paths: 'unknown' }
  }
  const input = tool.rawInput
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const [key, value] of Object.entries(input)) {
      if (PATH_KEYS.includes(key) || ((!kind || isAcpMutationKind(kind)) && MOVE_KEYS.includes(key))) {
        if (!add(value)) return { kind, paths: 'unknown' }
      }
      if (key === 'paths' && (!Array.isArray(value) || !value.every(add))) return { kind, paths: 'unknown' }
    }
  }
  if (previous && previous.kind === kind && previous.paths.size === paths.size) return previous
  return { kind, paths }
}

type AcpPermissionDisposition =
  | { disposition: 'deny' }
  | { disposition: 'allow' }
  | { disposition: 'ask'; request: RuntimePermissionRequest; paths: Map<string, string> }

export function acpPermissionDisposition(input: {
  workspace: AcpWorkspace
  sessionId: string
  tool: ToolCallUpdate
  source: 'permission' | 'write'
  readOnly: boolean
  /** Core's own sandbox keeps the whole process from writing outside what the session allows. */
  confined?: boolean
  writeGrants: Map<string, string>
  scope: AcpToolScope
}): AcpPermissionDisposition {
  const { workspace, sessionId, tool, source, readOnly, confined, writeGrants, scope } = input
  const kind = scope.kind ?? 'other'
  const mutation = isAcpMutationKind(kind)
  // A command that cannot write needs no question.
  if (readOnly && confined && source === 'permission' && kind === 'execute') return { disposition: 'allow' }
  if (readOnly && (mutation || kind === 'execute' || kind === 'switch_mode')) return { disposition: 'deny' }
  if (scope.paths === 'unknown' || (mutation && !scope.paths.size)) return { disposition: 'deny' }

  const paths = new Map<string, string>()
  try {
    for (const raw of scope.paths) {
      const path = isAbsolute(raw) ? raw : `${workspace.cwd}${sep}${raw}`
      const target = resolveInsideRoot(workspace, path)
      if (mutation && target === workspace.root) return { disposition: 'deny' }
      paths.set(path, target)
    }
  } catch {
    return { disposition: 'deny' }
  }
  if (source === 'write') {
    const [target] = paths.values()
    if (paths.size !== 1 || !target) return { disposition: 'deny' }
    if (writeGrants.delete(target)) return { disposition: 'allow' }
  } else if (mutation) {
    for (const target of paths.values()) writeGrants.delete(target)
  }

  const locations = [...paths.keys()].map(path => {
    const line = tool.locations?.find(location => location.path === path)?.line
    return typeof line === 'number' ? { path, line } : { path }
  })
  return {
    disposition: 'ask',
    paths,
    request: {
      nativeSessionId: sessionId,
      toolCallId: tool.toolCallId,
      title: tool.title || tool.name || tool.toolCallId,
      kind,
      ...(tool.name ? { name: tool.name } : {}),
      rawInput: tool.rawInput,
      locations,
    },
  }
}
