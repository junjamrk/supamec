import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { resolveMecPaths } from '../storage/paths.ts'
import { checkLocalPath, digest, entryAt, readSkillFile, skillDirectory } from './files.ts'
import { globalSkillRoots, workspaceSkillRoots } from './providers.ts'
import type { SkillLoaderOptions, SkillRoot, SkillSummary } from './types.ts'

const SKILLS_MODULE_DIR = import.meta.dirname ?? dirname(fileURLToPath(import.meta.url))

export interface ParsedSkillFile {
  frontmatter: Record<string, unknown>
  body: string
  rawContent: string
}

export function parseSkillMarkdown(rawContent: string): ParsedSkillFile {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(rawContent)
  if (!match) {
    return { frontmatter: {}, body: rawContent.trim(), rawContent }
  }
  let frontmatter: Record<string, unknown> = {}
  try {
    const parsed = parseYaml(match[1] ?? '')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      frontmatter = parsed as Record<string, unknown>
    }
  } catch {
    frontmatter = {}
  }
  return {
    frontmatter,
    body: (match[2] ?? '').trim(),
    rawContent,
  }
}

export function isInsideDirectory(candidateRealPath: string, rootRealPath: string): boolean {
  const rel = relative(rootRealPath, candidateRealPath)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

export function listRelativeFiles(baseDir: string, subdir: string): string[] {
  if (basename(subdir) !== subdir || subdir === '.' || subdir === '..') return []
  const root = join(baseDir, subdir)
  if (!skillDirectory(baseDir) || !entryAt(root)?.isDirectory()) return []
  const out: string[] = []
  const walk = (dir: string) => {
    if (!skillDirectory(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && entryAt(full)?.nlink === 1) {
        out.push(relative(baseDir, full).replace(/\\/g, '/'))
      }
    }
  }
  walk(root)
  return out.sort()
}

export function defaultSkillRoots(opts: SkillLoaderOptions = {}): SkillRoot[] {
  const home = resolve(opts.home ?? homedir())
  const roots: SkillRoot[] = []
  if (opts.workspaceDir) {
    for (const dir of workspaceSkillRoots(resolve(opts.workspaceDir))) {
      roots.push({ dir, layer: 'workspace', source: 'workspace' })
    }
  }
  if (opts.home !== undefined || (opts.userSkillsDir === undefined && opts.stateDir === undefined)) {
    for (const { id, dir } of globalSkillRoots(home)) {
      roots.push(id === 'shared'
        ? { dir, layer: 'user', source: 'shared' }
        : { dir, layer: 'user', source: 'cli', sourceId: id })
    }
  }
  roots.push({
    dir: resolve(opts.userSkillsDir ?? resolveMecPaths({ homeDir: home, stateDir: opts.stateDir }).skillsDir),
    layer: 'user', source: 'shared', sourceId: 'mec',
  })
  roots.push({
    dir: resolve(opts.builtinPlaybooksDir ?? join(SKILLS_MODULE_DIR, '..', 'harness', 'playbooks')),
    layer: 'builtin', source: 'builtin',
  })
  return roots
}

export function skillRoots(options: SkillLoaderOptions): SkillRoot[] {
  const roots = [...(options.roots ?? defaultSkillRoots(options)), ...(options.additionalRoots ?? [])]
  const workspace = options.workspaceDir && resolve(options.workspaceDir)
  const selected = roots.filter(root => root.layer !== 'workspace'
    || (workspace ? isInsideDirectory(resolve(root.dir), workspace) : !('workspaceDir' in options)))
  const packs = [...(options.packSkills ?? [])].sort((a, b) =>
    a.sourceId.localeCompare(b.sourceId, 'en') || a.path.localeCompare(b.path, 'en'))
  for (const { path, sourceId } of packs) {
    checkLocalPath(path)
    selected.push({ dir: path, source: 'pack', sourceId, layer: 'user' })
  }
  return selected.map(root => ({ ...root, dir: resolve(root.dir) }))
}

export function readSkillSummary(path: string, root: SkillRoot, expectedRevision?: string): SkillSummary | null {
  const file = readSkillFile(path)
  if (!file) return null
  const revision = digest(file.data)
  if (expectedRevision && revision !== expectedRevision) return null
  const { frontmatter } = parseSkillMarkdown(file.data.toString('utf8'))
  const field = (key: string) => {
    const value = frontmatter[key]
    return typeof value === 'string' ? value.trim() : ''
  }
  const name = field('name') || basename(dirname(path))
  if (name.length > 160) return null
  if (!name || /[\p{Cc}\\/]/u.test(name) || name === '.' || name === '..') return null
  const allowedTools = parseAllowedToolsFrontmatter(frontmatter)
  const metadata = parseMetadataFrontmatter(frontmatter.metadata)
  return {
    name, description: field('description').replace(/\s+/gu, ' '), layer: root.layer,
    source: root.source ?? (root.layer === 'user' ? 'shared' : root.layer),
    ...(root.sourceId ? { sourceId: root.sourceId } : {}),
    revision, path, dir: dirname(path),
    tags: Array.isArray(frontmatter.tags)
      ? frontmatter.tags.filter((t): t is string => typeof t === 'string') : [],
    ...(field('version') ? { version: field('version') } : {}),
    ...(field('license') ? { license: field('license') } : {}),
    ...(field('compatibility') ? { compatibility: field('compatibility') } : {}),
    ...(metadata ? { metadata } : {}),
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    updatedAt: Math.floor(file.stat.mtimeMs),
  }
}

function splitAllowedToolsString(raw: string): string[] {
  const out: string[] = []
  let current = ''
  let parenDepth = 0
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!
    if (ch === '(') {
      parenDepth += 1
      current += ch
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1)
      current += ch
    } else if (parenDepth === 0 && /\s/u.test(ch)) {
      if (current.trim()) out.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  if (current.trim()) out.push(current.trim())
  return out
}

export function parseAllowedToolsFrontmatter(frontmatter: Record<string, unknown>): string[] | undefined {
  const raw = frontmatter['allowed-tools'] ?? frontmatter.allowedTools
  if (Array.isArray(raw)) {
    const items = raw.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map(t => t.trim())
    return items.length > 0 ? items : []
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return []
    return splitAllowedToolsString(trimmed)
  }
  return undefined
}

export function parseMetadataFrontmatter(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === null || v === undefined) continue
    out[k] = typeof v === 'string' ? v : JSON.stringify(v)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function matchesAllowedToolPattern(toolName: string, pattern: string): boolean {
  const p = pattern.trim()
  if (!p) return false
  if (p === '*' || p === toolName) return true
  if (p.endsWith('*')) {
    return toolName.startsWith(p.slice(0, -1))
  }
  const parenIdx = p.indexOf('(')
  if (parenIdx > 0 && p.endsWith(')')) {
    const baseTool = p.slice(0, parenIdx).trim()
    if (baseTool === toolName) return true
    if ((baseTool === 'Bash' || baseTool === 'Shell') && (toolName === 'run_in_sandbox' || toolName === 'run_skill_script')) {
      return true
    }
  }
  return false
}

export function isToolAllowedByActiveSkills(
  toolName: string,
  activeSkills: readonly Pick<SkillSummary, 'allowedTools'>[],
  baseAllowedTools?: readonly string[],
): boolean {
  if (baseAllowedTools && !baseAllowedTools.includes('*') && !baseAllowedTools.includes(toolName)) {
    return false
  }
  const scoped = activeSkills.filter(s => s.allowedTools !== undefined)
  if (scoped.length === 0) return true
  return scoped.some(skill => (skill.allowedTools ?? []).some(pat => matchesAllowedToolPattern(toolName, pat)))
}
