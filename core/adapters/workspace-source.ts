import { migratedWorktreePath } from '../workspace/worktree-migration.ts'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LEGACY_AGENT_DIR_NAME, LEGACY_STATE_DIR_NAME } from '../storage/legacy-state-migration.ts'
import type { Capability, Clock } from '../ports.ts'
import type { Measure, SourceSnapshot, Watch } from '../watch/decide.ts'

const MAX_SOURCE_FILE_BYTES = 1024 * 1024
const DEFAULT_SOURCE_TTL_MS = 300_000
const TERMINAL_STATUS_RE = /^(?:closed|done|resolved|approved|rejected|withdrawn|cancelled|canceled|已关闭|已完成|已解决|已通过|已拒绝|已撤回)$/iu

function expandPath(raw: string): string {
  return raw.startsWith('~/') ? resolve(homedir(), raw.slice(2)) : resolve(raw)
}

function sensitiveBlockedRoots(): string[] {
  const home = homedir()
  return [
    resolve(home, '.ssh'),
    resolve(home, '.aws'),
    resolve(home, '.config', 'gh'),
    resolve(home, '.mec', 'brains', 'private-brain'),
    resolve(home, LEGACY_STATE_DIR_NAME),
    resolve(home, LEGACY_AGENT_DIR_NAME),
    resolve(home, '.codex', 'aiu-app-home'),
    resolve(home, '.local', 'share', 'aiu', 'data', 'gateway'),
  ]
}

function isInsideRoot(target: string, root: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * Resolves `candidatePath` via `realpathSync` and verifies it remains strictly within
 * one of `allowedRoots` (and outside sensitive home credential directories).
 */
export function isPathWithinRoots(candidatePath: string, allowedRoots: readonly string[]): string | null {
  if (!candidatePath || candidatePath.includes('\0') || allowedRoots.length === 0) return null
  const normalizedRoots: string[] = []
  for (const r of allowedRoots) {
    if (!r || r.includes('\0')) continue
    try {
      normalizedRoots.push(realpathSync(expandPath(r)))
    } catch {
      normalizedRoots.push(expandPath(r))
    }
  }
  if (normalizedRoots.length === 0) return null

  let resolvedTarget: string | null = null
  const rawExpanded = candidatePath.startsWith('~/') ? expandPath(candidatePath) : candidatePath
  if (isAbsolute(rawExpanded)) {
    try {
      resolvedTarget = realpathSync(migratedWorktreePath(rawExpanded))
    } catch {
      return null
    }
  } else {
    for (const root of normalizedRoots) {
      const joined = resolve(root, rawExpanded)
      try {
        const real = realpathSync(joined)
        if (isInsideRoot(real, root)) {
          resolvedTarget = real
          break
        }
      } catch { /* try next root */ }
    }
  }

  if (!resolvedTarget) return null
  if (!normalizedRoots.some(root => isInsideRoot(resolvedTarget, root))) return null
  for (const blocked of sensitiveBlockedRoots()) {
    let realBlocked = blocked
    try { realBlocked = realpathSync(blocked) } catch { /* keep resolved */ }
    if (isInsideRoot(resolvedTarget, realBlocked)) return null
  }
  return resolvedTarget
}

export function readWorkspaceSourceFile(
  filePath: string,
  allowedRoots: readonly string[],
): { content: string; mtimeMs: number; realPath: string } | null {
  const realPath = isPathWithinRoots(filePath, allowedRoots)
  if (!realPath) return null
  try {
    const st = statSync(realPath)
    if (!st.isFile() || st.size < 0 || st.size > MAX_SOURCE_FILE_BYTES) return null
    const content = readFileSync(realPath, 'utf8')
    if (content.includes('\0')) return null
    return { content, mtimeMs: Math.floor(st.mtimeMs), realPath }
  } catch {
    return null
  }
}

function extractFileCandidate(ref: string): string | null {
  if (!ref || ref.includes('\0')) return null
  if (ref.startsWith('file://')) {
    try { return fileURLToPath(ref) } catch { return null }
  }
  if (ref.startsWith('workspace:')) return ref.slice('workspace:'.length).replace(/^\/+/, '')
  if (ref.startsWith('doc:')) return ref.slice('doc:'.length).replace(/^\/+/, '')
  if (ref.startsWith('/') || ref.startsWith('./') || ref.startsWith('~/')) return ref
  return null
}

function parseWorkspaceMeasures(content: string): { closed: boolean; measures: Record<string, Measure> } {
  const measures: Record<string, Measure> = {}
  let closed = false
  for (const rawLine of content.split(/\r?\n/u).slice(0, 120)) {
    const line = rawLine.trim()
    if (!line || line === '---' || line.startsWith('#')) continue
    const match = /^(?:[-*+]\s+)?([A-Za-z0-9_.-]{1,40})\s*[:：]\s*(.+?)\s*$/u.exec(line)
    if (!match?.[1] || !match[2]) continue
    const key = match[1]
    const val = match[2]
    if (/^(?:status|state|状态)$/iu.test(key)) {
      measures.status = val
      if (TERMINAL_STATUS_RE.test(val)) closed = true
    } else if (/^(?:closed|done|已关闭|已完成)$/iu.test(key)) {
      const bool = /^(?:true|yes|1|是|已关闭|已完成)$/iu.test(val)
      measures.closed = bool
      if (bool) closed = true
    } else if (val === 'true' || val === 'false') {
      measures[key] = val === 'true'
    } else if (/^-?\d+(?:\.\d+)?$/u.test(val) && Number.isFinite(Number(val))) {
      measures[key] = Number(val)
    } else {
      measures[key] = val.slice(0, 200)
    }
  }
  return { closed, measures }
}

export interface WorkspaceSourceReaderOptions {
  owner: string
  allowedRoots?: readonly string[]
  capabilities?: readonly Capability[]
  clock: Clock
  ttlMs?: number
}

/**
 * Safe `PersonalPolicy.readSource` implementation backed by:
 * 1. Matching installed `Capability` lookup routes, and
 * 2. Safe path-confined workspace/document reading within `allowedRoots`.
 */
export function createWorkspaceSourceReader(
  options: WorkspaceSourceReaderOptions,
): (watch: Watch, at: number) => Promise<SourceSnapshot | null> {
  const allowedRoots = options.allowedRoots ?? []
  const capabilities = options.capabilities ?? []
  const ttlMs = Math.max(1_000, Math.floor(options.ttlMs ?? DEFAULT_SOURCE_TTL_MS))

  return async (watch: Watch, at: number): Promise<SourceSnapshot | null> => {
    if (watch.owner !== options.owner) return null

    // 1. Check matching capability lookup route for `watch.entity`.
    for (const cap of capabilities) {
      const routes = cap.descriptor.lookupRoutes ?? []
      const matched = routes.some(r =>
        watch.entity.startsWith(`ref:${encodeURIComponent(r.platform)}/${encodeURIComponent(r.tenant)}/entity/`))
      if (!matched) continue
      try {
        const obs = await cap.get(watch.entity)
        if (obs.status !== 'ok') continue
        const observedAt = Number.isFinite(Date.parse(obs.observedAt)) ? Date.parse(obs.observedAt) : at
        const checkNow = Math.max(at, options.clock.now().getTime())
        const measures: Record<string, Measure> = {}
        for (const [k, v] of Object.entries(obs.fields)) {
          if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') measures[k] = v
        }
        const statusText = typeof obs.fields.status === 'string' ? obs.fields.status.trim() : ''
        const closed = obs.fields.closed === true
          || obs.fields.lifecycle === 'terminal'
          || (statusText.length > 0 && TERMINAL_STATUS_RE.test(statusText))
        return {
          owner: watch.owner,
          project: watch.project,
          entity: watch.entity,
          ref: `${obs.source.capability}/${obs.entityKey}`,
          observedAt: Math.min(observedAt, checkNow),
          recordedAt: checkNow,
          checkedAt: checkNow,
          freshUntil: checkNow + Math.max(1_000, obs.freshness.maxAgeSec * 1000),
          closed,
          measures,
        }
      } catch {
        // Capability lookup unavailable; fail closed or fall through to workspace file check.
      }
    }

    // 2. Check safe workspace/document path references within `allowedRoots`.
    if (allowedRoots.length === 0) return null
    const candidatePath = extractFileCandidate(watch.goalRef) ?? extractFileCandidate(watch.entity)
    if (!candidatePath) return null
    const file = readWorkspaceSourceFile(candidatePath, allowedRoots)
    if (!file) return null
    const checkNow = Math.max(at, options.clock.now().getTime())
    const observedAt = Math.min(file.mtimeMs, checkNow)
    const { closed, measures } = parseWorkspaceMeasures(file.content)
    return {
      owner: watch.owner,
      project: watch.project,
      entity: watch.entity,
      ref: `file://${file.realPath}`,
      observedAt,
      recordedAt: checkNow,
      checkedAt: checkNow,
      freshUntil: checkNow + ttlMs,
      closed,
      measures,
    }
  }
}
