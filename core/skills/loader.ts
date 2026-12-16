import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { z } from 'zod'
import {
  buildSeatbeltProfile,
  defaultBinaryResolver,
  sanitizeChildEnv,
} from '../runtime/sandbox.ts'
import {
  ToolPolicyBlockedError,
  type RegisteredTool,
  type SkillEntryLike,
  type SkillLoaderPort,
  type ToolExecutionContext,
  type ToolRegistry,
} from '../tools/registry.ts'

const SKILLS_MODULE_DIR = import.meta.dirname ?? dirname(fileURLToPath(import.meta.url))

let cachedSkillSeatbeltUsable: boolean | null = null

function isSkillSeatbeltUsable(sandboxExecPath: string | null): sandboxExecPath is string {
  if (!sandboxExecPath) return false
  if (cachedSkillSeatbeltUsable !== null) return cachedSkillSeatbeltUsable
  const probe = spawnSync(sandboxExecPath, ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (probe.status === 71 && /sandbox_apply:\s*Operation not permitted/i.test(probe.stderr ?? '')) {
    cachedSkillSeatbeltUsable = false
    return false
  }
  cachedSkillSeatbeltUsable = probe.status === 0
  return cachedSkillSeatbeltUsable
}

export interface SkillSummary extends SkillEntryLike {
  readonly name: string
  readonly description: string
  readonly layer: 'workspace' | 'user' | 'builtin'
  readonly path: string
  readonly dir: string
  readonly tags: readonly string[]
  readonly version?: string
  readonly license?: string
  readonly compatibility?: string
  readonly metadata?: Readonly<Record<string, string>>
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
    dir: resolve(opts.userSkillsDir ?? join(homedir(), '.supamec', 'skills')),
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

function parseAllowedToolsFrontmatter(frontmatter: Record<string, unknown>): string[] | undefined {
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

function parseMetadataFrontmatter(raw: unknown): Record<string, string> | undefined {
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
    opts: { args?: readonly string[]; timeoutMs?: number } = {},
  ): {
    ok: boolean
    exitCode: number
    stdout: string
    stderr: string
    relPath: string
    sandbox: 'seatbelt' | 'env_only'
  } {
    const summary = this.index.get(name.trim())
    if (!summary) {
      throw new Error(`Unknown skill: ${name}`)
    }
    const safe = this.resolveSafeSkillPath(name, relPath)
    if (!safe.relPath.startsWith('scripts/')) {
      throw new Error(`Skill script must reside under scripts/: '${relPath}'`)
    }
    const st = statSync(safe.fullPath)
    if (!st.isFile()) {
      throw new Error(`Skill script is not a file: ${relPath}`)
    }
    const skillDirReal = realpathSync(summary.dir)
    const timeoutMs = Math.max(500, Math.min(60_000, Math.floor(opts.timeoutMs ?? 15_000)))
    const sandboxTmp = mkdtempSync(join(tmpdir(), 'smc-skill-sb-'))
    try {
      const env = {
        ...sanitizeChildEnv({
          baseEnv: process.env,
          sessionTmpDir: sandboxTmp,
          runtimeId: `skill:${summary.name}`,
          tier: 'seatbelt_ro',
        }),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
      }
      const isExecutable = (st.mode & 0o111) !== 0
      const baseCmd = isExecutable ? safe.fullPath : '/bin/sh'
      const baseArgs = isExecutable ? [...(opts.args ?? [])] : [safe.fullPath, ...(opts.args ?? [])]

      const sandboxExec = defaultBinaryResolver('/usr/bin/sandbox-exec')
      let execCmd = baseCmd
      let execArgs = baseArgs
      let sandboxMode: 'seatbelt' | 'env_only' = 'env_only'

      if (isSkillSeatbeltUsable(sandboxExec)) {
        const execRealDir = (() => {
          try {
            return dirname(realpathSync(process.execPath))
          } catch {
            return dirname(process.execPath)
          }
        })()
        const profile = buildSeatbeltProfile({
          extraAllowRead: [skillDirReal, dirname(process.execPath), execRealDir],
          readOnly: true,
          writableRoots: [],
          sessionTmpDir: sandboxTmp,
          allowNetwork: false,
        })
        const profilePath = join(sandboxTmp, 'skill.sb')
        writeFileSync(profilePath, profile, 'utf8')
        execCmd = sandboxExec
        execArgs = ['-f', profilePath, baseCmd, ...baseArgs]
        sandboxMode = 'seatbelt'
      }

      const res = spawnSync(execCmd, execArgs, {
        cwd: skillDirReal,
        env,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const exitCode = res.status ?? (res.error ? 1 : 0)
      return {
        ok: exitCode === 0 && !res.error,
        exitCode,
        stdout: res.stdout ?? '',
        stderr: res.error ? `${res.stderr ?? ''}\n${res.error.message}`.trim() : (res.stderr ?? ''),
        relPath: safe.relPath,
        sandbox: sandboxMode,
      }
    } finally {
      rmSync(sandboxTmp, { recursive: true, force: true })
    }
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
        // Fallback when platform does not support recursive watch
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

function resolveLoaderFromContext(
  explicitLoader: SkillLoader | undefined,
  ctx: ToolExecutionContext,
): SkillLoaderPort {
  if (explicitLoader) return explicitLoader
  if (ctx.skillLoader) return ctx.skillLoader
  throw new Error('SkillLoader is not configured on this host')
}

export function createSkillTools(loader?: SkillLoader): RegisteredTool[] {
  const readSkillTool: RegisteredTool<{ name?: string; action?: 'read' | 'list' }, unknown> = {
    name: 'read_skill',
    description: 'List installed SKILL.md playbooks or activate a skill by name (L1/L2 progressive disclosure).',
    readOnly: true,
    replay: 'safe',
    toolKind: 'read',
    source: 'skill',
    inputSchema: z.object({
      name: z.string().trim().min(1).max(160).optional(),
      action: z.enum(['read', 'list']).optional(),
    }).strict(),
    async execute(input, ctx) {
      const activeLoader = resolveLoaderFromContext(loader, ctx)
      if (input.action === 'list' || !input.name) {
        const skills = await (activeLoader.listSkills?.() ?? [])
        return { ok: true, count: skills.length, skills }
      }
      const loaded = await (activeLoader.readSkill?.(input.name) ?? activeLoader.getSkill?.(input.name) ?? null)
      if (!loaded) {
        return { ok: false, error: `Skill not found: ${input.name}` }
      }
      if (typeof loaded === 'string') {
        return { ok: true, skill: { name: input.name, content: loaded } }
      }
      return { ok: true, skill: loaded }
    },
  }

  const readSkillReferenceTool: RegisteredTool<{ name: string; relPath: string }, unknown> = {
    name: 'read_skill_reference',
    description: 'Read a reference/template file inside an activated skill directory (L3 disclosure with traversal guard).',
    readOnly: true,
    replay: 'safe',
    toolKind: 'read',
    source: 'skill',
    inputSchema: z.object({
      name: z.string().trim().min(1).max(160),
      relPath: z.string().trim().min(1).max(400),
    }).strict(),
    execute(input, ctx) {
      const activeLoader = resolveLoaderFromContext(loader, ctx) as SkillLoader
      if (typeof activeLoader.readSkillReference !== 'function') {
        throw new Error('SkillLoader.readSkillReference is not available on this host')
      }
      return { ok: true, ...activeLoader.readSkillReference(input.name, input.relPath) }
    },
  }

  const runSkillScriptTool: RegisteredTool<{
    name: string
    relPath: string
    args?: string[]
    timeoutMs?: number
  }, unknown> = {
    name: 'run_skill_script',
    description: 'Execute a script under <skillDir>/scripts/ inside a read-only no-network Seatbelt sandbox and return stdout/stderr.',
    readOnly: false,
    replay: 'unsafe',
    toolKind: 'exec',
    source: 'skill',
    inputSchema: z.object({
      name: z.string().trim().min(1).max(160),
      relPath: z.string().trim().min(1).max(400),
      args: z.array(z.string()).max(32).optional(),
      timeoutMs: z.number().int().min(500).max(60_000).optional(),
    }).strict(),
    execute(input, ctx) {
      if (ctx.policyGate) {
        const verdict = ctx.policyGate.evaluateToolCall({
          owner: ctx.owner,
          tool: 'run_skill_script',
          args: input as unknown as Record<string, unknown>,
          toolKind: 'exec',
          taintTags: ctx.taintTags,
        })
        if (verdict.decision !== 'always_allow') {
          const code = verdict.decision === 'require_approval' ? 'policy_approval_required' : 'policy_denied'
          throw new ToolPolicyBlockedError(code, 'run_skill_script', verdict.reason)
        }
      }
      const activeLoader = resolveLoaderFromContext(loader, ctx) as SkillLoader
      if (typeof activeLoader.runSkillScript !== 'function') {
        throw new Error('SkillLoader.runSkillScript is not available on this host')
      }
      return activeLoader.runSkillScript(input.name, input.relPath, {
        args: input.args,
        timeoutMs: input.timeoutMs,
      })
    },
  }

  return [
    readSkillTool as RegisteredTool,
    readSkillReferenceTool as RegisteredTool,
    runSkillScriptTool as RegisteredTool,
  ]
}

export function registerSkillTools(
  registry: ToolRegistry,
  loader?: SkillLoader,
  opts: { replace?: boolean } = {},
): RegisteredTool[] {
  const tools = createSkillTools(loader)
  registry.registerMany(tools, opts)
  return tools
}
