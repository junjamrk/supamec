import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  watch,
  type FSWatcher,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { SkillEntryLike, SkillLoaderPort } from '../chief/tools.ts'

export interface SkillSummary extends SkillEntryLike {
  readonly name: string
  readonly description: string
  readonly layer: 'workspace' | 'user' | 'builtin'
  readonly path: string
  readonly dir: string
  readonly tags: readonly string[]
  readonly version?: string
  readonly allowedTools?: readonly string[]
  readonly updatedAt: number
}

export interface SkillScriptEntry {
  readonly name: string
  readonly relPath: string
  readonly fullPath: string
  readonly executable: boolean
}

export interface SkillActivation extends SkillSummary {
  readonly content: string
  readonly body: string
  readonly frontmatter: Record<string, unknown>
  readonly references: readonly string[]
  readonly scripts: readonly SkillScriptEntry[]
}

export interface SkillLoaderOptions {
  workspaceDir?: string
  userSkillsDir?: string
  builtinPlaybooksDir?: string
  roots?: ReadonlyArray<{ dir: string; layer: 'workspace' | 'user' | 'builtin' }>
  watch?: boolean
  debounceMs?: number
  onChange?: (skills: readonly SkillSummary[]) => void
  onError?: (err: unknown) => void
}

interface ParsedSkillFile {
  frontmatter: Record<string, unknown>
  body: string
  rawContent: string
}

function parseSkillMarkdown(rawContent: string): ParsedSkillFile {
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

function isInsideDirectory(candidateRealPath: string, rootRealPath: string): boolean {
  const rel = relative(rootRealPath, candidateRealPath)
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function listRelativeFiles(baseDir: string, subdir: string): string[] {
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
  }
  roots.push({
    dir: resolve(opts.userSkillsDir ?? join(homedir(), '.aiu-spy', 'skills')),
    layer: 'user',
  })
  roots.push({
    dir: resolve(opts.builtinPlaybooksDir ?? join(process.cwd(), 'core', 'harness', 'playbooks')),
    layer: 'builtin',
  })
  return roots
}

/**
 * Progressive-disclosure Agent Skills loader (`SKILL.md`):
 * - L1 Discovery: frontmatter (`name`, `description`) indexed into lightweight prompt index.
 * - L2 Activation: `readSkill(name)` loads full `SKILL.md` body on demand.
 * - L3 Execution: `readSkillReference` & `listSkillScripts` resolve inside skill dir with strict traversal guard.
 */
export class SkillLoader implements SkillLoaderPort {
  private readonly roots: ReadonlyArray<{ dir: string; layer: 'workspace' | 'user' | 'builtin' }>
  private readonly debounceMs: number
  private readonly onChange?: (skills: readonly SkillSummary[]) => void
  private readonly onError?: (err: unknown) => void
  private index = new Map<string, SkillSummary>()
  private watchers: FSWatcher[] = []
  private debounceTimer: NodeJS.Timeout | null = null
  private closed = false

  constructor(options: SkillLoaderOptions = {}) {
    this.roots = options.roots ?? defaultSkillRoots({
      workspaceDir: options.workspaceDir,
      userSkillsDir: options.userSkillsDir,
      builtinPlaybooksDir: options.builtinPlaybooksDir,
    })
    this.debounceMs = Math.max(10, Math.floor(options.debounceMs ?? 80))
    this.onChange = options.onChange
    this.onError = options.onError
    this.reload()
    if (options.watch) {
      this.startWatching()
    }
  }

  /**
   * L1 Discovery: re-scans configured roots and parses only YAML frontmatter metadata.
   */
  reload(): SkillSummary[] {
    const discovered = new Map<string, SkillSummary>()

    for (const root of this.roots) {
      if (!existsSync(root.dir)) continue
      const candidates: string[] = []
      const directSkill = join(root.dir, 'SKILL.md')
      if (existsSync(directSkill)) {
        candidates.push(directSkill)
      }
      try {
        for (const entry of readdirSync(root.dir, { withFileTypes: true })) {
          if (entry.name.startsWith('.')) continue
          if (entry.isDirectory() || entry.isSymbolicLink()) {
            const subSkill = join(root.dir, entry.name, 'SKILL.md')
            if (existsSync(subSkill)) {
              candidates.push(subSkill)
            }
          }
        }
      } catch (err) {
        this.onError?.(err)
      }

      for (const skillFile of candidates) {
        try {
          const st = statSync(skillFile)
          if (!st.isFile()) continue
          const raw = readFileSync(skillFile, 'utf8')
          const { frontmatter } = parseSkillMarkdown(raw)
          const rawName = typeof frontmatter.name === 'string' ? frontmatter.name.trim() : ''
          const name = rawName || basename(dirname(skillFile))
          if (!name || discovered.has(name)) continue
          const description = typeof frontmatter.description === 'string'
            ? frontmatter.description.trim()
            : ''
          const tags = Array.isArray(frontmatter.tags)
            ? frontmatter.tags.filter((t): t is string => typeof t === 'string')
            : []
          const allowedTools = Array.isArray(frontmatter.allowedTools)
            ? frontmatter.allowedTools.filter((t): t is string => typeof t === 'string')
            : Array.isArray(frontmatter['allowed-tools'])
              ? (frontmatter['allowed-tools'] as unknown[]).filter((t): t is string => typeof t === 'string')
              : undefined
          const version = typeof frontmatter.version === 'string' ? frontmatter.version.trim() : undefined

          discovered.set(name, {
            name,
            description,
            layer: root.layer,
            path: skillFile,
            dir: dirname(skillFile),
            tags,
            ...(version ? { version } : {}),
            ...(allowedTools ? { allowedTools } : {}),
            updatedAt: Math.floor(st.mtimeMs),
          })
        } catch (err) {
          this.onError?.(err)
        }
      }
    }

    this.index = discovered
    return this.listSkills()
  }

  /** L1 Discovery output: lightweight metadata list sorted by name. */
  listSkills(): SkillSummary[] {
    return [...this.index.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  /** L1 Discovery prompt formatting: injects only `name` + `description` into system prompt. */
  formatSkillIndexPrompt(filterNames?: readonly string[]): string {
    const allow = filterNames ? new Set(filterNames) : null
    const entries = this.listSkills().filter(s => !allow || allow.has(s.name))
    if (entries.length === 0) return ''
    const lines = [
      'Available Skills (use `read_skill` to activate full instructions on demand):',
      ...entries.map(s => `- ${s.name}: ${s.description || '(no description)'}`),
    ]
    return lines.join('\n')
  }

  /**
   * L2 Activation: loads the full `SKILL.md` body and enumerates available L3 references & scripts.
   */
  readSkill(name: string): SkillActivation | null {
    const summary = this.index.get(name.trim())
    if (!summary || !existsSync(summary.path)) return null
    const raw = readFileSync(summary.path, 'utf8')
    const parsed = parseSkillMarkdown(raw)
    const references = listRelativeFiles(summary.dir, 'references')
    const scripts = this.listSkillScripts(summary.name)
    return {
      ...summary,
      content: parsed.rawContent,
      body: parsed.body,
      frontmatter: parsed.frontmatter,
      references,
      scripts,
    }
  }

  getSkill(name: string): SkillActivation | null {
    return this.readSkill(name)
  }

  /**
   * L3 Execution: safely resolves and reads a reference/template/asset file within the skill directory.
   * Rejects path traversal (`..`), absolute paths, NUL bytes, and symlinks escaping `skill.dir`.
   */
  readSkillReference(name: string, relPath: string): { path: string; relPath: string; content: string } {
    const safePath = this.resolveSafeSkillPath(name, relPath)
    const st = statSync(safePath.fullPath)
    if (!st.isFile()) {
      throw new Error(`Skill reference is not a file: ${relPath}`)
    }
    return {
      path: safePath.fullPath,
      relPath: safePath.relPath,
      content: readFileSync(safePath.fullPath, 'utf8'),
    }
  }

  /**
   * L3 Execution: lists script files under `<skillDir>/scripts/` inside the skill directory.
   */
  listSkillScripts(name: string): SkillScriptEntry[] {
    const summary = this.index.get(name.trim())
    if (!summary) return []
    const relScripts = listRelativeFiles(summary.dir, 'scripts')
    return relScripts.map(relPath => {
      const fullPath = join(summary.dir, relPath)
      let executable = false
      try {
        const st = statSync(fullPath)
        executable = (st.mode & 0o111) !== 0
      } catch {
        executable = false
      }
      return {
        name: basename(relPath),
        relPath,
        fullPath,
        executable,
      }
    })
  }

  resolveSafeSkillPath(name: string, relPath: string): { fullPath: string; relPath: string } {
    const summary = this.index.get(name.trim())
    if (!summary) {
      throw new Error(`Unknown skill: ${name}`)
    }
    if (!relPath || relPath.includes('\0') || isAbsolute(relPath)) {
      throw new Error(`Unsafe skill relative path: '${relPath}'`)
    }
    const normalizedRel = relPath.replace(/\\/g, '/')
    if (normalizedRel.split('/').some(seg => seg === '..' || seg === '')) {
      throw new Error(`Path traversal rejected in skill reference: '${relPath}'`)
    }

    const baseReal = realpathSync(summary.dir)
    const candidate = resolve(baseReal, normalizedRel)
    if (!existsSync(candidate)) {
      throw new Error(`Skill resource not found: ${relPath}`)
    }
    const targetReal = realpathSync(candidate)
    if (!isInsideDirectory(targetReal, baseReal)) {
      throw new Error(`Symlink/path escape rejected for skill '${name}': '${relPath}'`)
    }
    return {
      fullPath: targetReal,
      relPath: relative(baseReal, targetReal).replace(/\\/g, '/'),
    }
  }

  startWatching(): void {
    if (this.closed) return
    this.stopWatching()
    const watchDir = (dirPath: string) => {
      try {
        const w = watch(dirPath, { persistent: false }, () => {
          this.scheduleReload()
        })
        w.on('error', err => this.onError?.(err))
        this.watchers.push(w)
      } catch (err) {
        this.onError?.(err)
      }
    }

    for (const root of this.roots) {
      if (!existsSync(root.dir)) continue
      watchDir(root.dir)
      try {
        for (const entry of readdirSync(root.dir, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            watchDir(join(root.dir, entry.name))
          }
        }
      } catch (err) {
        this.onError?.(err)
      }
    }
  }

  private scheduleReload(): void {
    if (this.closed) return
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      if (this.closed) return
      const next = this.reload()
      this.onChange?.(next)
    }, this.debounceMs)
    this.debounceTimer.unref?.()
  }

  private stopWatching(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    for (const w of this.watchers) {
      try {
        w.close()
      } catch {
        // ignore
      }
    }
    this.watchers = []
  }

  close(): void {
    this.closed = true
    this.stopWatching()
  }
}
