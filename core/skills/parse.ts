import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { resolveMecPaths } from '../storage/paths.ts'
import type { SkillSummary } from './types.ts'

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
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

export function listRelativeFiles(baseDir: string, subdir: string): string[] {
  const root = join(baseDir, subdir)
  if (!existsSync(root)) return []
  const rootReal = realpathSync(root)
  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      let real: string
      try {
        real = realpathSync(full)
      } catch {
        continue
      }
      if (!isInsideDirectory(real, rootReal)) continue
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        out.push(relative(baseDir, full).replace(/\\/g, '/'))
      }
    }
  }
  walk(root)
  return out.sort()
}

export function defaultSkillRoots(opts: {
  workspaceDir?: string
  userSkillsDir?: string
  builtinPlaybooksDir?: string
} = {}): Array<{ dir: string; layer: 'workspace' | 'user' | 'builtin' }> {
  const roots: Array<{ dir: string; layer: 'workspace' | 'user' | 'builtin' }> = []
  if (opts.workspaceDir) {
    roots.push({ dir: resolve(opts.workspaceDir, '.agents', 'skills'), layer: 'workspace' })
    roots.push({ dir: resolve(opts.workspaceDir, '.mec', 'skills'), layer: 'workspace' })
  }
  roots.push({
    dir: resolve(opts.userSkillsDir ?? resolveMecPaths().skillsDir),
    layer: 'user',
  })
  roots.push({
    dir: resolve(opts.builtinPlaybooksDir ?? join(SKILLS_MODULE_DIR, '..', 'harness', 'playbooks')),
    layer: 'builtin',
  })
  return roots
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
