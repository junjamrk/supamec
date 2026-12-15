import { existsSync, readdirSync, readFileSync, realpathSync, statSync, watch, type FSWatcher } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { SandboxBinaryResolver } from '../runtime/sandbox.ts'
import type { SkillLoaderPort } from '../tools/registry.ts'
import {
  defaultSkillRoots,
  isInsideDirectory,
  isToolAllowedByActiveSkills,
  listRelativeFiles,
  matchesAllowedToolPattern,
  parseAllowedToolsFrontmatter,
  parseMetadataFrontmatter,
  parseSkillMarkdown,
} from './parse.ts'
import { executeSandboxedSkillScript } from './script-runner.ts'
import { createSkillTools, registerSkillTools } from './tools.ts'
import type {
  SkillActivation,
  SkillEntry,
  SkillLoaderOptions,
  SkillScriptCommandRunner,
  SkillScriptEntry,
  SkillSummary,
} from './types.ts'

export {
  createSkillTools,
  defaultSkillRoots,
  isToolAllowedByActiveSkills,
  matchesAllowedToolPattern,
  registerSkillTools,
}
export type {
  SkillActivation,
  SkillEntry,
  SkillLoaderOptions,
  SkillScriptCommandRunner,
  SkillScriptEntry,
  SkillSummary,
}

/** Progressive-disclosure Agent Skills loader (`SKILL.md`). */
export class SkillLoader implements SkillLoaderPort {
  private roots: Array<{ dir: string; layer: 'workspace' | 'user' | 'builtin' }>
  private readonly hasExplicitRoots: boolean
  private readonly userSkillsDir?: string
  private readonly builtinPlaybooksDir?: string
  private readonly debounceMs: number
  private readonly onChange?: (skills: readonly SkillSummary[]) => void
  private readonly onError?: (err: unknown) => void
  private readonly commandRunner?: SkillScriptCommandRunner
  private readonly binaryResolver?: SandboxBinaryResolver
  private index = new Map<string, SkillSummary>()
  private watchers: FSWatcher[] = []
  private debounceTimer: NodeJS.Timeout | null = null
  private closed = false

  constructor(options: SkillLoaderOptions = {}) {
    this.hasExplicitRoots = Boolean(options.roots)
    this.userSkillsDir = options.userSkillsDir
    this.builtinPlaybooksDir = options.builtinPlaybooksDir
    this.roots = options.roots ? [...options.roots] : defaultSkillRoots({
      workspaceDir: options.workspaceDir,
      userSkillsDir: options.userSkillsDir,
      builtinPlaybooksDir: options.builtinPlaybooksDir,
    })
    this.debounceMs = Math.max(10, Math.floor(options.debounceMs ?? 80))
    this.onChange = options.onChange
    this.onError = options.onError
    this.commandRunner = options.commandRunner
    this.binaryResolver = options.binaryResolver
    this.reload()
    if (options.watch) {
      this.startWatching()
    }
  }

  setWorkspaceDir(workspaceDir?: string | null): SkillSummary[] {
    if (!this.hasExplicitRoots) {
      this.roots = defaultSkillRoots({
        ...(workspaceDir ? { workspaceDir } : {}),
        userSkillsDir: this.userSkillsDir,
        builtinPlaybooksDir: this.builtinPlaybooksDir,
      })
    }
    const next = this.reload()
    if (this.watchers.length > 0 && !this.closed) {
      this.stopWatching()
      this.startWatching()
    }
    return next
  }

  /** L1 Discovery: re-scans configured roots and parses YAML frontmatter. */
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
          const allowedTools = parseAllowedToolsFrontmatter(frontmatter)
          const version = typeof frontmatter.version === 'string' ? frontmatter.version.trim() : undefined
          const license = typeof frontmatter.license === 'string' ? frontmatter.license.trim() : undefined
          const compatibility = typeof frontmatter.compatibility === 'string' ? frontmatter.compatibility.trim() : undefined
          const metadata = parseMetadataFrontmatter(frontmatter.metadata)

          discovered.set(name, {
            name,
            description,
            layer: root.layer,
            path: skillFile,
            dir: dirname(skillFile),
            tags,
            ...(version ? { version } : {}),
            ...(license ? { license } : {}),
            ...(compatibility ? { compatibility } : {}),
            ...(metadata ? { metadata } : {}),
            ...(allowedTools !== undefined ? { allowedTools } : {}),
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

  /** L3 Execution: safely resolves and reads a reference/asset file inside skill dir. */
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

  /** L3 Execution: lists script files under `<skillDir>/scripts/`. */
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

  isToolAllowed(
    toolName: string,
    activeSkillNames: readonly string[],
    baseAllowedTools?: readonly string[],
  ): boolean {
    const active = activeSkillNames
      .map(name => this.index.get(name.trim()))
      .filter((s): s is SkillSummary => Boolean(s))
    return isToolAllowedByActiveSkills(toolName, active, baseAllowedTools)
  }

  runSkillScript(
    name: string,
    relPath: string,
    opts: {
      args?: readonly string[]
      timeoutMs?: number
      commandRunner?: SkillScriptCommandRunner
      binaryResolver?: SandboxBinaryResolver
    } = {},
  ): {
    ok: boolean
    exitCode: number
    stdout: string
    stderr: string
    relPath: string
    sandbox: 'seatbelt' | 'bwrap'
  } {
    const summary = this.index.get(name.trim())
    if (!summary) {
      throw new Error(`Unknown skill: ${name}`)
    }
    const safe = this.resolveSafeSkillPath(name, relPath)
    if (!safe.relPath.startsWith('scripts/')) {
      throw new Error(`Skill script must reside under scripts/: '${relPath}'`)
    }
    return executeSandboxedSkillScript({
      summary,
      safe,
      args: opts.args,
      timeoutMs: opts.timeoutMs,
      commandRunner: opts.commandRunner ?? this.commandRunner,
      binaryResolver: opts.binaryResolver ?? this.binaryResolver,
    })
  }

  startWatching(): void {
    if (this.closed) return
    this.stopWatching()
    const watchedPaths = new Set<string>()
    const watchTree = (dirPath: string) => {
      if (!existsSync(dirPath)) return
      let realDir: string
      try {
        realDir = realpathSync(dirPath)
      } catch {
        return
      }
      if (watchedPaths.has(realDir)) return
      watchedPaths.add(realDir)
      try {
        const w = watch(realDir, { persistent: false, recursive: true }, () => {
          this.scheduleReload()
        })
        w.on('error', err => this.onError?.(err))
        this.watchers.push(w)
      } catch {
        try {
          const w = watch(realDir, { persistent: false }, () => {
            this.scheduleReload()
          })
          w.on('error', err => this.onError?.(err))
          this.watchers.push(w)
        } catch (err) {
          this.onError?.(err)
        }
        try {
          for (const entry of readdirSync(realDir, { withFileTypes: true })) {
            if (entry.isDirectory() && !entry.name.startsWith('.')) {
              watchTree(join(realDir, entry.name))
            }
          }
        } catch (err) {
          this.onError?.(err)
        }
      }
    }

    for (const root of this.roots) {
      if (!existsSync(root.dir)) continue
      watchTree(root.dir)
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
