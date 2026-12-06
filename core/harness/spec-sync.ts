import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import type { SendMode } from '../domain.ts'
import type { RuntimeSensitivity, SandboxTier } from '../runtime/adapter.ts'
import {
  agentSpecBudgetSchema,
  extractCanonicalRuntimeId,
  providerCeilingSchema,
  sandboxTierSchema,
  workspaceModeSchema,
  type AgentSpec,
  type AgentSpecBudget,
  type ProviderCeiling,
  type WorkspaceMode,
} from './schema.ts'
import type { HarnessStore, UpsertAgentSpecInput } from './store.ts'

export class AgentSpecValidationError extends Error {
  readonly specId: string

  constructor(specId: string, message: string) {
    super(message)
    this.name = 'AgentSpecValidationError'
    this.specId = specId
  }
}

export interface ParsedAgentSpecFile {
  specId: string
  owner: string
  name: string
  role: string
  runtimeId: string
  model: string
  sandboxTier: SandboxTier
  maxSensitivity: ProviderCeiling
  systemPrompt: string
  tools: string[]
  avatar: string | null
  description: string | null
  command: string | null
  args: string[]
  workspaceMode: WorkspaceMode
  defaultCwd: string | null
  workspacePermission: string
  memoryScope: string
  sendMode: SendMode
  budget: AgentSpecBudget | null
  toolsDeny: string[]
  mcpServers: unknown[]
  skills: string[]
  triggers: unknown[]
  dailyCheckins: boolean
  deletedAt: number | null
  updatedAt: number
  contentSha256: string
}

export interface AgentSpecSyncItemResult {
  specId: string
  action: 'unchanged' | 'file_to_db' | 'db_to_file' | 'deleted_db' | 'deleted_file' | 'skipped'
  conflict: boolean
  conflictPath?: string
  winner?: 'file' | 'db'
  spec?: AgentSpec | null
}

export interface AgentSpecSyncReport {
  synced: AgentSpecSyncItemResult[]
  conflicts: Array<{ specId: string; conflictPath: string; winner: 'file' | 'db' }>
  errors: Array<{ filePath: string; error: string }>
}

export interface AgentSpecSyncOptions {
  store: HarnessStore
  agentsDir?: string
  defaultOwner?: string
  debounceMs?: number
  pollIntervalMs?: number
  nowMs?: () => number
  onConflict?: (info: { specId: string; conflictPath: string; winner: 'file' | 'db' }) => void
  onError?: (error: unknown) => void
}

const CONFLICT_FILE_RE = /\.conflict-\d+\.md$/iu
const SAFE_SPEC_ID_RE = /^[a-zA-Z0-9._-]+$/u

export function defaultAgentsDir(): string {
  return join(homedir(), '.aiu-spy', 'agents')
}

export function isAgentSpecConflictFilename(name: string): boolean {
  return CONFLICT_FILE_RE.test(name)
}

export function validateAgentSpecSandboxTier(
  specId: string,
  runtimeId: string,
  sandboxTier: SandboxTier,
): void {
  const parsedTier = sandboxTierSchema.safeParse(sandboxTier)
  if (!parsedTier.success) {
    throw new AgentSpecValidationError(specId, `Invalid sandboxTier '${String(sandboxTier)}'`)
  }
  const canonical = extractCanonicalRuntimeId(runtimeId)
  if ((canonical === 'pty' || canonical === 'opencode') && sandboxTier !== 'srt' && sandboxTier !== 'microvm' && sandboxTier !== 'ssh_remote') {
    throw new AgentSpecValidationError(
      specId,
      `Runtime '${runtimeId}' requires sandboxTier 'srt' (or 'microvm'/'ssh_remote'); got '${sandboxTier}'`,
    )
  }
  if ((canonical === 'codex' || canonical === 'claude') && sandboxTier === 'srt') {
    throw new AgentSpecValidationError(
      specId,
      `Runtime '${runtimeId}' must use native sandbox (seatbelt_ro/seatbelt_rw/microvm), never 'srt'`,
    )
  }
}

export function defaultSandboxTierForRuntime(runtimeId: string): SandboxTier {
  const canonical = extractCanonicalRuntimeId(runtimeId)
  if (canonical === 'pty' || canonical === 'opencode') return 'srt'
  if (canonical === 'microvm') return 'microvm'
  return 'seatbelt_ro'
}

export function computeAgentSpecContentSha256(spec: {
  specId: string
  owner: string
  name: string
  role: string
  runtimeId: string
  model?: string
  sandboxTier: SandboxTier
  maxSensitivity?: RuntimeSensitivity
  systemPrompt?: string
  tools?: readonly string[]
  avatar?: string | null
  description?: string | null
  command?: string | null
  args?: readonly string[]
  workspaceMode?: WorkspaceMode
  defaultCwd?: string | null
  workspacePermission?: string
  memoryScope?: string
  sendMode?: SendMode
  budget?: AgentSpecBudget | null
  toolsDeny?: readonly string[]
  mcpServers?: readonly unknown[]
  skills?: readonly string[]
  triggers?: readonly unknown[]
  dailyCheckins?: boolean
  deletedAt?: number | null
}): string {
  const canonical = {
    specId: spec.specId,
    owner: spec.owner,
    name: spec.name,
    role: spec.role,
    runtimeId: spec.runtimeId,
    model: spec.model ?? '',
    sandboxTier: spec.sandboxTier,
    maxSensitivity: spec.maxSensitivity ?? 'normal',
    systemPrompt: (spec.systemPrompt ?? '').replace(/\r\n?/gu, '\n').trim(),
    tools: [...(spec.tools ?? [])],
    avatar: spec.avatar ?? null,
    description: spec.description ?? null,
    command: spec.command ?? null,
    args: [...(spec.args ?? [])],
    workspaceMode: spec.workspaceMode ?? 'inherit',
    defaultCwd: spec.defaultCwd ?? null,
    workspacePermission: spec.workspacePermission ?? 'ask',
    memoryScope: spec.memoryScope ?? 'isolated',
    sendMode: spec.sendMode ?? 'default',
    budget: spec.budget ?? null,
    toolsDeny: [...(spec.toolsDeny ?? [])],
    mcpServers: [...(spec.mcpServers ?? [])],
    skills: [...(spec.skills ?? [])],
    triggers: [...(spec.triggers ?? [])],
    dailyCheckins: Boolean(spec.dailyCheckins),
    deletedAt: spec.deletedAt ?? null,
  }
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

function readString(fm: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = fm[key]
    if (typeof val === 'string' && val.trim().length > 0) return val.trim()
  }
  return undefined
}

function readOptionalNullableString(fm: Record<string, unknown>, ...keys: string[]): string | null | undefined {
  for (const key of keys) {
    if (!(key in fm)) continue
    const val = fm[key]
    if (val === null) return null
    if (typeof val === 'string') return val.trim() || null
  }
  return undefined
}

function readStringArray(fm: Record<string, unknown>, ...keys: string[]): string[] {
  for (const key of keys) {
    const val = fm[key]
    if (Array.isArray(val)) {
      return val.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim())
    }
  }
  return []
}

function readUnknownArray(fm: Record<string, unknown>, ...keys: string[]): unknown[] {
  for (const key of keys) {
    const val = fm[key]
    if (Array.isArray(val)) return val
  }
  return []
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return raw
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const num = Number(raw)
    if (Number.isSafeInteger(num) && num > 0) return num
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return Math.floor(parsed)
  }
  return null
}

function splitFrontmatter(markdown: string): { frontmatter: Record<string, unknown>; body: string } {
  const normalized = markdown.replace(/\r\n?/gu, '\n')
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/u.exec(normalized)
  if (!match) {
    return { frontmatter: {}, body: normalized.trim() }
  }
  const rawYaml = match[1] ?? ''
  const body = (match[2] ?? '').trim()
  const parsed = parseYaml(rawYaml)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { frontmatter: {}, body }
  }
  return { frontmatter: parsed as Record<string, unknown>, body }
}

export function parseSpecMarkdown(
  markdown: string,
  opts: { fallbackSpecId?: string; defaultOwner?: string; mtimeMs?: number } = {},
): ParsedAgentSpecFile {
  const { frontmatter: fm, body } = splitFrontmatter(markdown)
  const specId = readString(fm, 'spec_id', 'specId', 'id') ?? opts.fallbackSpecId?.trim() ?? ''
  if (!specId || !SAFE_SPEC_ID_RE.test(specId)) {
    throw new AgentSpecValidationError(specId || '<unknown>', `Invalid or missing spec_id '${specId}'`)
  }
  const owner = readString(fm, 'owner') ?? opts.defaultOwner ?? 'owner'
  const name = readString(fm, 'name') ?? specId
  const role = readString(fm, 'role') ?? 'worker'
  const runtimeId = readString(fm, 'runtime_id', 'runtimeId') ?? 'internal'
  const model = readString(fm, 'model') ?? ''
  const rawSandboxTier = readString(fm, 'sandbox_tier', 'sandboxTier')
  const sandboxTier: SandboxTier = rawSandboxTier
    ? sandboxTierSchema.parse(rawSandboxTier)
    : defaultSandboxTierForRuntime(runtimeId)

  validateAgentSpecSandboxTier(specId, runtimeId, sandboxTier)

  const rawSens = readString(fm, 'max_sensitivity', 'maxSensitivity')
  const maxSensitivity: ProviderCeiling = rawSens ? providerCeilingSchema.parse(rawSens) : 'normal'
  const rawWsMode = readString(fm, 'workspace_mode', 'workspaceMode')
  const workspaceMode: WorkspaceMode = rawWsMode ? workspaceModeSchema.parse(rawWsMode) : 'inherit'

  const rawSendMode = readString(fm, 'send_mode', 'sendMode')
  const sendMode: SendMode =
    rawSendMode === 'strict' || rawSendMode === 'default' || rawSendMode === 'auto-60s' || rawSendMode === 'auto-silent'
      ? rawSendMode
      : 'default'

  const rawBudget = fm.budget
  const budget: AgentSpecBudget | null =
    rawBudget && typeof rawBudget === 'object' && !Array.isArray(rawBudget)
      ? agentSpecBudgetSchema.parse(rawBudget)
      : null

  const dailyCheckins = Boolean(fm.daily_checkins ?? fm.dailyCheckins ?? false)
  const deletedAt = parseTimestampMs(fm.deleted_at ?? fm.deletedAt)
  const updatedAt =
    parseTimestampMs(fm.updated_at ?? fm.updatedAt)
    ?? (opts.mtimeMs !== undefined ? Math.floor(opts.mtimeMs) : Date.now())

  const tools = readStringArray(fm, 'tools')
  const toolsDeny = readStringArray(fm, 'tools_deny', 'toolsDeny')
  const args = readStringArray(fm, 'args')
  const mcpServers = readUnknownArray(fm, 'mcp_servers', 'mcpServers')
  const skills = readStringArray(fm, 'skills')
  const triggers = readUnknownArray(fm, 'triggers')

  const avatar = readOptionalNullableString(fm, 'avatar') ?? null
  const description = readOptionalNullableString(fm, 'description') ?? null
  const command = readOptionalNullableString(fm, 'command') ?? null
  const defaultCwd = readOptionalNullableString(fm, 'default_cwd', 'defaultCwd') ?? null
  const workspacePermission = readString(fm, 'workspace_permission', 'workspacePermission') ?? 'ask'
  const memoryScope = readString(fm, 'memory_scope', 'memoryScope') ?? 'isolated'

  const contentSha256 = computeAgentSpecContentSha256({
    specId,
    owner,
    name,
    role,
    runtimeId,
    model,
    sandboxTier,
    maxSensitivity,
    systemPrompt: body,
    tools,
    avatar,
    description,
    command,
    args,
    workspaceMode,
    defaultCwd,
    workspacePermission,
    memoryScope,
    sendMode,
    budget,
    toolsDeny,
    mcpServers,
    skills,
    triggers,
    dailyCheckins,
    deletedAt,
  })

  return {
    specId,
    owner,
    name,
    role,
    runtimeId,
    model,
    sandboxTier,
    maxSensitivity,
    systemPrompt: body,
    tools,
    avatar,
    description,
    command,
    args,
    workspaceMode,
    defaultCwd,
    workspacePermission,
    memoryScope,
    sendMode,
    budget,
    toolsDeny,
    mcpServers,
    skills,
    triggers,
    dailyCheckins,
    deletedAt,
    updatedAt,
    contentSha256,
  }
}

export function serializeSpecMarkdown(spec: AgentSpec): string {
  const frontmatter: Record<string, unknown> = {
    spec_id: spec.specId,
    owner: spec.owner,
    name: spec.name,
    role: spec.role,
    runtime_id: spec.runtimeId,
    model: spec.model,
    sandbox_tier: spec.sandboxTier,
    max_sensitivity: spec.maxSensitivity,
    tools: spec.tools,
    workspace_mode: spec.workspaceMode ?? 'inherit',
    workspace_permission: spec.workspacePermission ?? 'ask',
    memory_scope: spec.memoryScope ?? 'isolated',
    send_mode: spec.sendMode ?? 'default',
    daily_checkins: Boolean(spec.dailyCheckins),
    updated_at: new Date(spec.updatedAt).toISOString(),
  }
  if (spec.avatar) frontmatter.avatar = spec.avatar
  if (spec.description) frontmatter.description = spec.description
  if (spec.command) frontmatter.command = spec.command
  if (spec.args && spec.args.length > 0) frontmatter.args = spec.args
  if (spec.defaultCwd) frontmatter.default_cwd = spec.defaultCwd
  if (spec.budget) frontmatter.budget = spec.budget
  if (spec.toolsDeny && spec.toolsDeny.length > 0) frontmatter.tools_deny = spec.toolsDeny
  if (spec.mcpServers && spec.mcpServers.length > 0) frontmatter.mcp_servers = spec.mcpServers
  if (spec.skills && spec.skills.length > 0) frontmatter.skills = spec.skills
  if (spec.triggers && spec.triggers.length > 0) frontmatter.triggers = spec.triggers
  if (spec.deletedAt != null) frontmatter.deleted_at = new Date(spec.deletedAt).toISOString()

  const yamlText = stringifyYaml(frontmatter, { lineWidth: 0 }).trimEnd()
  const prompt = spec.systemPrompt.trim()
  return prompt.length > 0 ? `---\n${yamlText}\n---\n\n${prompt}\n` : `---\n${yamlText}\n---\n`
}

export class AgentSpecSyncService {
  readonly agentsDir: string
  private readonly store: HarnessStore
  private readonly defaultOwner: string
  private readonly debounceMs: number
  private readonly pollIntervalMs: number
  private readonly nowMs: () => number
  private readonly onConflict?: (info: { specId: string; conflictPath: string; winner: 'file' | 'db' }) => void
  private readonly onError?: (error: unknown) => void

  private watcher: FSWatcher | null = null
  private pollTimer: NodeJS.Timeout | null = null
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>()
  private readonly suppressedWriteHashes = new Map<string, string>()
  private readonly watchedFileSignatures = new Map<string, string>()

  constructor(opts: AgentSpecSyncOptions) {
    this.store = opts.store
    this.agentsDir = resolve(opts.agentsDir ?? defaultAgentsDir())
    this.defaultOwner = opts.defaultOwner ?? 'owner'
    this.debounceMs = Math.max(10, opts.debounceMs ?? 50)
    this.pollIntervalMs = Math.max(25, opts.pollIntervalMs ?? 80)
    this.nowMs = opts.nowMs ?? (() => Date.now())
    this.onConflict = opts.onConflict
    this.onError = opts.onError
  }

  private ensureDir(): void {
    mkdirSync(this.agentsDir, { recursive: true })
  }

  specFilePath(specId: string): string {
    if (!SAFE_SPEC_ID_RE.test(specId)) {
      throw new AgentSpecValidationError(specId, `Unsafe specId '${specId}'`)
    }
    return join(this.agentsDir, `${specId}.md`)
  }

  private upsertParsedFileToDb(
    parsed: ParsedAgentSpecFile,
    filePath: string,
    opts?: { deletedAt?: number | null },
  ): AgentSpec {
    const input: UpsertAgentSpecInput = {
      specId: parsed.specId,
      owner: parsed.owner,
      name: parsed.name,
      role: parsed.role,
      runtimeId: parsed.runtimeId,
      model: parsed.model,
      sandboxTier: parsed.sandboxTier,
      maxSensitivity: parsed.maxSensitivity,
      systemPrompt: parsed.systemPrompt,
      tools: parsed.tools,
      avatar: parsed.avatar,
      description: parsed.description,
      command: parsed.command,
      args: parsed.args,
      workspaceMode: parsed.workspaceMode,
      defaultCwd: parsed.defaultCwd,
      workspacePermission: parsed.workspacePermission,
      memoryScope: parsed.memoryScope,
      sendMode: parsed.sendMode,
      budget: parsed.budget,
      toolsDeny: parsed.toolsDeny,
      mcpServers: parsed.mcpServers,
      skills: parsed.skills,
      triggers: parsed.triggers,
      dailyCheckins: parsed.dailyCheckins,
      contentSha256: parsed.contentSha256,
      sourcePath: filePath,
      deletedAt: opts?.deletedAt !== undefined ? opts.deletedAt : parsed.deletedAt,
      nowMs: parsed.updatedAt,
    }
    return this.store.upsertAgentSpec(input)
  }

  private writeSpecFile(spec: AgentSpec, filePath: string): AgentSpec {
    this.ensureDir()
    validateAgentSpecSandboxTier(spec.specId, spec.runtimeId, spec.sandboxTier)
    const contentSha256 = computeAgentSpecContentSha256(spec)
    const rendered = serializeSpecMarkdown(spec)
    const fileHash = createHash('sha256').update(rendered, 'utf8').digest('hex')
    this.suppressedWriteHashes.set(filePath, fileHash)
    writeFileSync(filePath, rendered, 'utf8')
    return this.store.upsertAgentSpec({
      specId: spec.specId,
      owner: spec.owner,
      name: spec.name,
      role: spec.role,
      runtimeId: spec.runtimeId,
      model: spec.model,
      sandboxTier: spec.sandboxTier,
      maxSensitivity: spec.maxSensitivity,
      systemPrompt: spec.systemPrompt,
      tools: spec.tools,
      avatar: spec.avatar ?? null,
      description: spec.description ?? null,
      command: spec.command ?? null,
      args: spec.args ?? [],
      workspaceMode: spec.workspaceMode ?? 'inherit',
      defaultCwd: spec.defaultCwd ?? null,
      workspacePermission: spec.workspacePermission ?? 'ask',
      memoryScope: spec.memoryScope ?? 'isolated',
      sendMode: spec.sendMode ?? 'default',
      budget: spec.budget ?? null,
      toolsDeny: spec.toolsDeny ?? [],
      mcpServers: spec.mcpServers ?? [],
      skills: spec.skills ?? [],
      triggers: spec.triggers ?? [],
      dailyCheckins: spec.dailyCheckins ?? false,
      contentSha256,
      sourcePath: filePath,
      deletedAt: spec.deletedAt ?? null,
      nowMs: spec.updatedAt,
    })
  }

  private writeConflictFile(specId: string, content: string, ts: number): string {
    this.ensureDir()
    const conflictPath = join(this.agentsDir, `${specId}.conflict-${ts}.md`)
    writeFileSync(conflictPath, content, 'utf8')
    return conflictPath
  }

  syncFileToDb(filePath: string): AgentSpecSyncItemResult {
    const absPath = resolve(filePath)
    const fileName = basename(absPath)
    if (!fileName.endsWith('.md') || fileName.startsWith('.') || isAgentSpecConflictFilename(fileName)) {
      return { specId: fileName, action: 'skipped', conflict: false }
    }
    const fallbackSpecId = fileName.slice(0, -3)

    if (!existsSync(absPath)) {
      const existing = this.store.getAgentSpec(fallbackSpecId, { includeDeleted: true })
      if (existing && existing.deletedAt == null) {
        const now = this.nowMs()
        this.store.deleteAgentSpec(fallbackSpecId, { soft: true, nowMs: now })
        return { specId: fallbackSpecId, action: 'deleted_db', conflict: false, spec: null }
      }
      return { specId: fallbackSpecId, action: 'unchanged', conflict: false }
    }

    const raw = readFileSync(absPath, 'utf8')
    const rawHash = createHash('sha256').update(raw, 'utf8').digest('hex')
    const suppressed = this.suppressedWriteHashes.get(absPath)
    if (suppressed !== undefined) {
      this.suppressedWriteHashes.delete(absPath)
      if (suppressed === rawHash) {
        const existing = this.store.getAgentSpec(fallbackSpecId, { includeDeleted: true })
        return { specId: fallbackSpecId, action: 'unchanged', conflict: false, spec: existing }
      }
    }

    const stat = statSync(absPath)
    const parsed = parseSpecMarkdown(raw, {
      fallbackSpecId,
      defaultOwner: this.defaultOwner,
      mtimeMs: stat.mtimeMs,
    })

    const existing = this.store.getAgentSpec(parsed.specId, { includeDeleted: true })
    if (!existing) {
      if (parsed.deletedAt != null) {
        const saved = this.upsertParsedFileToDb(parsed, absPath)
        return { specId: parsed.specId, action: 'deleted_db', conflict: false, spec: saved }
      }
      const saved = this.upsertParsedFileToDb(parsed, absPath)
      return { specId: parsed.specId, action: 'file_to_db', conflict: false, spec: saved }
    }

    // Handle soft-deleted DB record vs file
    if (existing.deletedAt != null) {
      if (parsed.deletedAt == null && parsed.updatedAt > existing.deletedAt) {
        const saved = this.upsertParsedFileToDb(parsed, absPath, { deletedAt: null })
        return { specId: parsed.specId, action: 'file_to_db', conflict: false, spec: saved }
      }
      unlinkSync(absPath)
      return { specId: parsed.specId, action: 'deleted_file', conflict: false, spec: existing }
    }

    if (parsed.deletedAt != null) {
      if (parsed.updatedAt >= existing.updatedAt) {
        this.store.deleteAgentSpec(parsed.specId, { soft: true, nowMs: parsed.deletedAt })
        unlinkSync(absPath)
        return { specId: parsed.specId, action: 'deleted_db', conflict: false, spec: null }
      }
      const written = this.writeSpecFile(existing, absPath)
      return { specId: parsed.specId, action: 'db_to_file', conflict: false, spec: written }
    }

    const dbHash = computeAgentSpecContentSha256(existing)
    if (dbHash === parsed.contentSha256) {
      if (existing.contentSha256 !== parsed.contentSha256 || existing.sourcePath !== absPath) {
        const updated = this.store.upsertAgentSpec({
          specId: existing.specId,
          owner: existing.owner,
          name: existing.name,
          role: existing.role,
          runtimeId: existing.runtimeId,
          model: existing.model,
          sandboxTier: existing.sandboxTier,
          maxSensitivity: existing.maxSensitivity,
          systemPrompt: existing.systemPrompt,
          tools: existing.tools,
          contentSha256: parsed.contentSha256,
          sourcePath: absPath,
          nowMs: existing.updatedAt,
        })
        return { specId: parsed.specId, action: 'unchanged', conflict: false, spec: updated }
      }
      return { specId: parsed.specId, action: 'unchanged', conflict: false, spec: existing }
    }

    const lastSynced = existing.contentSha256
    const dbDirty = lastSynced === null || lastSynced === undefined || dbHash !== lastSynced
    const fileDirty = lastSynced === null || lastSynced === undefined || parsed.contentSha256 !== lastSynced

    if (dbDirty && fileDirty) {
      // Both sides diverged: LWW + conflict preservation (never silently clobber)
      const conflictTs = this.nowMs()
      if (parsed.updatedAt >= existing.updatedAt) {
        const conflictPath = this.writeConflictFile(parsed.specId, serializeSpecMarkdown(existing), conflictTs)
        const saved = this.upsertParsedFileToDb(parsed, absPath)
        this.onConflict?.({ specId: parsed.specId, conflictPath, winner: 'file' })
        return { specId: parsed.specId, action: 'file_to_db', conflict: true, conflictPath, winner: 'file', spec: saved }
      }
      const conflictPath = this.writeConflictFile(parsed.specId, raw, conflictTs)
      const written = this.writeSpecFile(existing, absPath)
      this.onConflict?.({ specId: parsed.specId, conflictPath, winner: 'db' })
      return { specId: parsed.specId, action: 'db_to_file', conflict: true, conflictPath, winner: 'db', spec: written }
    }

    if (fileDirty) {
      const saved = this.upsertParsedFileToDb(parsed, absPath)
      return { specId: parsed.specId, action: 'file_to_db', conflict: false, spec: saved }
    }

    const written = this.writeSpecFile(existing, absPath)
    return { specId: parsed.specId, action: 'db_to_file', conflict: false, spec: written }
  }

  syncDbToFile(specId: string): AgentSpecSyncItemResult {
    const spec = this.store.getAgentSpec(specId, { includeDeleted: true })
    const filePath = this.specFilePath(specId)
    if (!spec) {
      if (existsSync(filePath)) {
        unlinkSync(filePath)
        return { specId, action: 'deleted_file', conflict: false, spec: null }
      }
      return { specId, action: 'unchanged', conflict: false, spec: null }
    }
    if (spec.deletedAt != null) {
      if (existsSync(filePath)) {
        unlinkSync(filePath)
        return { specId, action: 'deleted_file', conflict: false, spec }
      }
      return { specId, action: 'unchanged', conflict: false, spec }
    }
    validateAgentSpecSandboxTier(spec.specId, spec.runtimeId, spec.sandboxTier)

    if (existsSync(filePath)) {
      // Delegate to syncFileToDb which handles both-dirty conflicts & clean DB->file updates!
      const raw = readFileSync(filePath, 'utf8')
      const stat = statSync(filePath)
      const parsed = parseSpecMarkdown(raw, {
        fallbackSpecId: specId,
        defaultOwner: this.defaultOwner,
        mtimeMs: stat.mtimeMs,
      })
      const dbHash = computeAgentSpecContentSha256(spec)
      if (dbHash === parsed.contentSha256) {
        return { specId, action: 'unchanged', conflict: false, spec }
      }
      const lastSynced = spec.contentSha256
      const dbDirty = lastSynced === null || lastSynced === undefined || dbHash !== lastSynced
      const fileDirty = lastSynced === null || lastSynced === undefined || parsed.contentSha256 !== lastSynced
      if (dbDirty && fileDirty) {
        return this.syncFileToDb(filePath)
      }
    }

    const written = this.writeSpecFile(spec, filePath)
    return { specId, action: 'db_to_file', conflict: false, spec: written }
  }

  deleteSpec(specId: string, opts: { soft?: boolean; nowMs?: number } = {}): boolean {
    const now = opts.nowMs ?? this.nowMs()
    const filePath = this.specFilePath(specId)
    if (existsSync(filePath)) {
      unlinkSync(filePath)
    }
    return this.store.deleteAgentSpec(specId, { soft: opts.soft ?? true, nowMs: now })
  }

  syncAll(): AgentSpecSyncReport {
    this.ensureDir()
    const synced: AgentSpecSyncItemResult[] = []
    const conflicts: Array<{ specId: string; conflictPath: string; winner: 'file' | 'db' }> = []
    const errors: Array<{ filePath: string; error: string }> = []
    const seenSpecIds = new Set<string>()

    const entries = readdirSync(this.agentsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name.startsWith('.') || isAgentSpecConflictFilename(entry.name)) {
        continue
      }
      const fullPath = join(this.agentsDir, entry.name)
      try {
        const res = this.syncFileToDb(fullPath)
        seenSpecIds.add(res.specId)
        synced.push(res)
        if (res.conflict && res.conflictPath && res.winner) {
          conflicts.push({ specId: res.specId, conflictPath: res.conflictPath, winner: res.winner })
        }
      } catch (err) {
        errors.push({ filePath: fullPath, error: err instanceof Error ? err.message : String(err) })
      }
    }

    const dbSpecs = this.store.listAgentSpecs(undefined, { includeDeleted: false })
    for (const spec of dbSpecs) {
      if (seenSpecIds.has(spec.specId)) continue
      try {
        const filePath = this.specFilePath(spec.specId)
        if (spec.sourcePath && !existsSync(filePath)) {
          // Previously synced file was removed from disk while offline -> soft-delete in DB cleanly.
          this.store.deleteAgentSpec(spec.specId, { soft: true, nowMs: this.nowMs() })
          synced.push({ specId: spec.specId, action: 'deleted_db', conflict: false, spec: null })
        } else {
          const res = this.syncDbToFile(spec.specId)
          synced.push(res)
        }
      } catch (err) {
        errors.push({ filePath: spec.specId, error: err instanceof Error ? err.message : String(err) })
      }
    }

    return { synced, conflicts, errors }
  }

  listConflictFiles(): string[] {
    if (!existsSync(this.agentsDir)) return []
    return readdirSync(this.agentsDir, { withFileTypes: true })
      .filter(e => e.isFile() && isAgentSpecConflictFilename(e.name))
      .map(e => join(this.agentsDir, e.name))
      .sort()
  }

  private readFileSignature(absPath: string): string | null {
    if (!existsSync(absPath)) return null
    try {
      const st = statSync(absPath, { bigint: true })
      return `${st.mtimeNs}:${st.size}`
    } catch {
      return null
    }
  }

  private isWatchableSpecName(name: string): boolean {
    return name.endsWith('.md') && !name.startsWith('.') && !isAgentSpecConflictFilename(name)
  }

  private pollDirectoryChanges(): void {
    if (!existsSync(this.agentsDir)) return
    const currentFiles = new Set<string>()
    for (const entry of readdirSync(this.agentsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !this.isWatchableSpecName(entry.name)) continue
      const fullPath = join(this.agentsDir, entry.name)
      currentFiles.add(fullPath)
      const sig = this.readFileSignature(fullPath)
      if (!sig) continue
      const prevSig = this.watchedFileSignatures.get(fullPath)
      if (prevSig !== sig) {
        this.watchedFileSignatures.set(fullPath, sig)
        try {
          this.syncFileToDb(fullPath)
          const postSig = this.readFileSignature(fullPath)
          if (postSig) this.watchedFileSignatures.set(fullPath, postSig)
          else this.watchedFileSignatures.delete(fullPath)
        } catch (err) {
          this.onError?.(err)
        }
      }
    }
    for (const prevPath of [...this.watchedFileSignatures.keys()]) {
      if (!currentFiles.has(prevPath)) {
        this.watchedFileSignatures.delete(prevPath)
        try {
          this.syncFileToDb(prevPath)
        } catch (err) {
          this.onError?.(err)
        }
      }
    }
  }

  private scheduleWatchSync(key: string, work: () => void): void {
    const existingTimer = this.debounceTimers.get(key)
    if (existingTimer) clearTimeout(existingTimer)
    const timer = setTimeout(() => {
      this.debounceTimers.delete(key)
      work()
    }, this.debounceMs)
    timer.unref?.()
    this.debounceTimers.set(key, timer)
  }

  startWatch(): void {
    if (this.watcher) return
    this.ensureDir()
    this.watchedFileSignatures.clear()
    for (const entry of readdirSync(this.agentsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !this.isWatchableSpecName(entry.name)) continue
      const fullPath = join(this.agentsDir, entry.name)
      const sig = this.readFileSignature(fullPath)
      if (sig) this.watchedFileSignatures.set(fullPath, sig)
    }

    this.watcher = watch(this.agentsDir, (_eventType, filename) => {
      if (!filename) {
        this.scheduleWatchSync('__dir_scan__', () => this.pollDirectoryChanges())
        return
      }
      const name = String(filename)
      if (!this.isWatchableSpecName(name)) {
        return
      }
      const fullPath = join(this.agentsDir, name)
      this.scheduleWatchSync(name, () => {
        try {
          this.syncFileToDb(fullPath)
          const postSig = this.readFileSignature(fullPath)
          if (postSig) this.watchedFileSignatures.set(fullPath, postSig)
          else this.watchedFileSignatures.delete(fullPath)
        } catch (err) {
          this.onError?.(err)
        }
      })
    })

    this.pollTimer = setInterval(() => {
      this.pollDirectoryChanges()
    }, this.pollIntervalMs)
    this.pollTimer.unref?.()
  }

  close(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer)
    }
    this.debounceTimers.clear()
    this.watchedFileSignatures.clear()
    if (this.watcher) {
      this.watcher.close()
      this.watcher = null
    }
  }
}
