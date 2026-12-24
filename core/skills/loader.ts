import { readdirSync, realpathSync, watch, type FSWatcher } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { SandboxBinaryResolver } from '../runtime/sandbox.ts'
import { resolveMecPaths } from '../storage/paths.ts'
import type { SkillLoaderPort } from '../tools/registry.ts'
import { digest, entryAt, readSkillFile, skillDirectory, skillFiles } from './files.ts'
import { inheritedSkills, skillText, type InheritedSkill } from './inherited.ts'
import {
  defaultSkillRoots,
  isInsideDirectory,
  isToolAllowedByActiveSkills,
  listRelativeFiles,
  matchesAllowedToolPattern,
  parseSkillMarkdown,
  readSkillSummary,
  skillRoots,
} from './parse.ts'
import { publishedSummary } from './publication-state.ts'
import { SkillConflictError, type SkillPublication, SkillPublisher } from './publication.ts'
import { executeSandboxedSkillScript } from './script-runner.ts'
import { createSkillTools, registerSkillTools } from './tools.ts'
import type {
  SkillActivation,
  SkillEntry,
  SkillLoaderOptions,
  PackSkill,
  SkillRoot,
  SkillSource,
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
  PackSkill,
  SkillRoot,
  SkillSource,
  SkillScriptCommandRunner,
  SkillScriptEntry,
  SkillSummary,
}

/** Progressive-disclosure Agent Skills loader (`SKILL.md`). */
export class SkillLoader implements SkillLoaderPort {
  private roots: SkillRoot[]
  readonly publisher: SkillPublisher
  private readonly stateDir: string
  private options: SkillLoaderOptions
  private watching = false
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
    this.options = { ...options }
    this.stateDir = resolveMecPaths({ homeDir: options.home, stateDir: options.stateDir }).stateDir
    // 自动发布只写共享技能。接入程序或密钥不能顺手修改任何 CLI 目录。
    this.publisher = new SkillPublisher({ home: options.home, stateDir: this.stateDir, sharedOnly: true })
    this.roots = skillRoots(options)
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
    return this.configure({ ...this.options, workspaceDir: workspaceDir ?? undefined })
  }

  /** Replace the set of trusted, locally installed pack skills. */
  setPackSkills(packSkills: readonly PackSkill[]): SkillSummary[] {
    return this.configure({ ...this.options, packSkills: [...packSkills] })
  }

  private configure(options: SkillLoaderOptions) {
    this.roots = skillRoots(options)
    this.options = options
    const next = this.reload()
    if (this.watching) this.startWatching()
    return next
  }

  private packRevision(skill: SkillRoot | SkillSummary) {
    if (skill.source !== 'pack') return
    const path = 'path' in skill ? skill.path : skill.dir
    return this.options.packSkills?.find(item => item.sourceId === skill.sourceId && item.path === path)?.revision
  }

  private discover(roots: readonly SkillRoot[]) {
    const priority: Record<SkillSource, number> = {
      shared: 0, cli: 0, learned: 1, pack: 2, builtin: 3, workspace: 4,
    }
    const discovered = new Map<string, SkillSummary>()
    for (const root of roots) {
      try {
        for (const path of skillFiles(root.dir)) {
          try {
            const summary = readSkillSummary(path, root, this.packRevision(root))
            if (!summary) continue
            const skill = publishedSummary(summary, this.stateDir)
            const previous = discovered.get(skill.name)
            if (!previous || priority[skill.source] < priority[previous.source]) {
              discovered.set(skill.name, skill)
            }
          } catch (err) {
            this.onError?.(err)
          }
        }
      } catch (err) {
        this.onError?.(err)
      }
    }
    return discovered
  }

  reload(): SkillSummary[] {
    this.index = this.discover(this.roots)
    return this.listSkills()
  }

  publishBuiltins(publisher: SkillPublisher): SkillPublication[] {
    const builtins = this.discover(this.roots.filter(root => root.layer === 'builtin'))
    const published: SkillPublication[] = []
    for (const skill of builtins.values()) {
      const active = this.index.get(skill.name)
      if (active?.source === 'cli' || active?.source === 'shared') continue
      try {
        published.push(publisher.publishBuiltin(skill))
      } catch (error) {
        if (!(error instanceof SkillConflictError)) throw error
        this.onError?.(error)
      }
    }
    this.configure(this.options)
    return published
  }

  /** L1 Discovery output: lightweight metadata list sorted by name. */
  listSkills(): SkillSummary[] {
    return [...this.index.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Skills the owner's agents have of their own. They are not offered to any assistant here: each agent loads its own. */
  inheritedSkills(): InheritedSkill[] {
    const active = new Set([...this.index.values()].map(skill => skill.path))
    return inheritedSkills(this.options.home).filter(skill => !active.has(skill.path))
  }

  /** The text of a skill this loader lists, by its path. */
  textAt(path: string): string | null {
    const listed = [...this.index.values(), ...this.inheritedSkills()].some(skill => skill.path === path)
    return listed ? skillText(path) : null
  }

  namesForWorkspace(names: readonly string[], cwd: string): string[] {
    const workspace = this.options.workspaceDir
    let inside = false
    if (workspace && isAbsolute(cwd)) {
      try {
        const root = realpathSync(workspace)
        const current = realpathSync(cwd)
        inside = root === current || isInsideDirectory(current, root)
      } catch {
        // A missing checkout cannot offer workspace skills.
      }
    }
    return names.filter(name => {
      const skill = this.index.get(name)
      return skill && (skill.source !== 'workspace' || inside)
    })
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
    if (!summary) return null
    const file = readSkillFile(summary.path)
    const revision = this.packRevision(summary)
    if (!file || (revision && digest(file.data) !== revision)) return null
    const parsed = parseSkillMarkdown(file.data.toString('utf8'))
    const references = revision ? [] : listRelativeFiles(summary.dir, 'references')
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
    const file = readSkillFile(safePath.fullPath)
    if (!file) {
      throw new Error(`Skill reference is not a file: ${relPath}`)
    }
    return {
      path: safePath.fullPath,
      relPath: safePath.relPath,
      content: file.data.toString('utf8'),
    }
  }

  /** L3 Execution: lists script files under `<skillDir>/scripts/`. */
  listSkillScripts(name: string): SkillScriptEntry[] {
    const summary = this.index.get(name.trim())
    if (!summary || this.packRevision(summary)) return []
    const relScripts = listRelativeFiles(summary.dir, 'scripts')
    return relScripts.map(relPath => {
      const fullPath = join(summary.dir, relPath)
      const executable = ((entryAt(fullPath)?.mode ?? 0) & 0o111) !== 0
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
    if (this.packRevision(summary)) throw new Error('Pack skill grant only covers SKILL.md')
    if (!relPath || relPath.includes('\0') || isAbsolute(relPath)) {
      throw new Error(`Unsafe skill relative path: '${relPath}'`)
    }
    const normalizedRel = relPath.replace(/\\/g, '/')
    if (/^[A-Za-z]:/u.test(normalizedRel) || normalizedRel.split('/').some(seg => seg === '..' || seg === '.' || !seg)) {
      throw new Error(`Path traversal rejected in skill reference: '${relPath}'`)
    }

    const fullPath = resolve(summary.dir, normalizedRel)
    if (!isInsideDirectory(fullPath, summary.dir) || !skillDirectory(dirname(fullPath))) {
      throw new Error(`Unsafe skill path: ${relPath}`)
    }
    const entry = entryAt(fullPath)
    if (!entry?.isFile() || entry.nlink !== 1) throw new Error(`Unsafe or missing skill resource: ${relPath}`)
    return { fullPath, relPath: normalizedRel }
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
    this.watching = true
    const watchedPaths = new Set<string>()
    const watchTree = (dirPath: string) => {
      let realDir: string
      try {
        if (!skillDirectory(dirPath)) return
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
      if (this.packRevision(root)) continue
      watchTree(basename(root.dir) === 'SKILL.md' ? dirname(root.dir) : root.dir)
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
    this.watching = false
    this.stopWatching()
  }
}
