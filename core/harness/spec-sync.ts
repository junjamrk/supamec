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
  normalizeAgentSpecFrontmatter,
  toAgentSpecFrontmatter,
  type AgentEffort,
  type AgentSpecEgress,
  type AgentSpecSeed,
  type WorkspaceMode as WorkspaceModeV4,
} from './agent-spec.ts'
import {
  extractCanonicalRuntimeId,
  sandboxTierSchema,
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
  workspaceMode: WorkspaceMode | WorkspaceModeV4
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
  effort: AgentEffort
  egress: AgentSpecEgress | null
  deletedAt: number | null
  updatedAt: number
  contentSha256: string
}

export interface AgentSpecSyncItemResult {
  specId: string
  action: 'unchanged' | 'file_to_db' | 'db_to_file' | 'deleted_db' | 'deleted_file' | 'preset_seeded' | 'skipped'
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
  workspaceDir?: string
  packPresets?: readonly AgentSpecSeed[]
  defaultOwner?: string
  debounceMs?: number
  /** Legacy option retained for signature compatibility; polling timer is no longer used (pure fs.watch + debounce). */
  pollIntervalMs?: number
  nowMs?: () => number
  onConflict?: (info: { specId: string; conflictPath: string; winner: 'file' | 'db' }) => void
  onError?: (error: unknown) => void
}

const CONFLICT_FILE_RE = /\.conflict-\d+\.md$/iu
const SAFE_SPEC_ID_RE = /^[a-zA-Z0-9._-]+$/u

export function defaultAgentsDir(): string {
  return join(homedir(), '.supamec', 'agents')
}

export function workspaceAgentsDirFor(workspaceDir: string): string {
  return join(resolve(workspaceDir), '.supamec', 'agents')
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
  workspaceMode?: WorkspaceMode | WorkspaceModeV4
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
  effort?: AgentEffort
  egress?: AgentSpecEgress | null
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
    effort: spec.effort ?? 'medium',
    egress: spec.egress ?? { allowedDomains: [], secrets: [] },
    deletedAt: spec.deletedAt ?? null,
  }
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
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
  const rawSpecId =
    (typeof fm.spec_id === 'string' ? fm.spec_id.trim() : '') ||
    (typeof fm.specId === 'string' ? fm.specId.trim() : '') ||
    (typeof fm.id === 'string' ? fm.id.trim() : '') ||
    opts.fallbackSpecId?.trim() ||
    ''
  if (!rawSpecId || !SAFE_SPEC_ID_RE.test(rawSpecId)) {
    throw new AgentSpecValidationError(rawSpecId || '<unknown>', `Invalid or missing spec_id '${rawSpecId}'`)
  }

  const runtimeId =
    (typeof fm.runtime_id === 'string' && fm.runtime_id.trim()) ||
    (typeof fm.runtimeId === 'string' && fm.runtimeId.trim()) ||
    'internal'

  const hasExplicitTier =
    (typeof fm.sandbox_tier === 'string' && fm.sandbox_tier.trim().length > 0) ||
    (typeof fm.sandboxTier === 'string' && fm.sandboxTier.trim().length > 0)

  const augmentedFm: Record<string, unknown> = {
    ...fm,
    spec_id: rawSpecId,
    ...(typeof fm.name !== 'string' || !fm.name.trim() ? { name: rawSpecId } : {}),
    ...(!hasExplicitTier ? { sandbox_tier: defaultSandboxTierForRuntime(runtimeId) } : {}),
  }

  const nowFallback = opts.mtimeMs !== undefined ? Math.floor(opts.mtimeMs) : Date.now()
  let normalizedSpec
  try {
    normalizedSpec = normalizeAgentSpecFrontmatter(augmentedFm, body, {
      fallbackSpecId: rawSpecId,
      defaultOwner: opts.defaultOwner ?? 'owner',
      nowMs: nowFallback,
    })
  } catch (err) {
    throw new AgentSpecValidationError(
      rawSpecId,
      err instanceof Error ? err.message : String(err),
    )
  }

  validateAgentSpecSandboxTier(normalizedSpec.specId, normalizedSpec.runtimeId, normalizedSpec.sandboxTier)

  const egress: AgentSpecEgress | null =
    normalizedSpec.egress !== undefined
      ? (normalizedSpec.egress ?? null)
      : { allowedDomains: [], secrets: [] }

  const contentSha256 = computeAgentSpecContentSha256({
    specId: normalizedSpec.specId,
    owner: normalizedSpec.owner,
    name: normalizedSpec.name,
    role: normalizedSpec.role,
    runtimeId: normalizedSpec.runtimeId,
    model: normalizedSpec.model,
    sandboxTier: normalizedSpec.sandboxTier,
    maxSensitivity: normalizedSpec.maxSensitivity,
    systemPrompt: normalizedSpec.systemPrompt,
    tools: normalizedSpec.tools,
    avatar: normalizedSpec.avatar ?? null,
    description: normalizedSpec.description ?? null,
    command: normalizedSpec.command ?? null,
    args: normalizedSpec.args ?? [],
    workspaceMode: normalizedSpec.workspaceMode ?? 'inherit',
    defaultCwd: normalizedSpec.defaultCwd ?? null,
    workspacePermission: normalizedSpec.workspacePermission ?? 'ask',
    memoryScope: normalizedSpec.memoryScope ?? 'isolated',
    sendMode: normalizedSpec.sendMode ?? 'default',
    budget: normalizedSpec.budget ?? null,
    toolsDeny: normalizedSpec.toolsDeny ?? [],
    mcpServers: normalizedSpec.mcpServers ?? [],
    skills: normalizedSpec.skills ?? [],
    triggers: normalizedSpec.triggers ?? [],
    dailyCheckins: Boolean(normalizedSpec.dailyCheckins),
    effort: normalizedSpec.effort ?? 'medium',
    egress,
    deletedAt: normalizedSpec.deletedAt ?? null,
  })

  return {
    specId: normalizedSpec.specId,
    owner: normalizedSpec.owner,
    name: normalizedSpec.name,
    role: normalizedSpec.role,
    runtimeId: normalizedSpec.runtimeId,
    model: normalizedSpec.model,
    sandboxTier: normalizedSpec.sandboxTier,
    maxSensitivity: normalizedSpec.maxSensitivity,
    systemPrompt: normalizedSpec.systemPrompt,
    tools: [...normalizedSpec.tools],
    avatar: normalizedSpec.avatar ?? null,
    description: normalizedSpec.description ?? null,
    command: normalizedSpec.command ?? null,
    args: [...(normalizedSpec.args ?? [])],
    workspaceMode: (normalizedSpec.workspaceMode ?? 'inherit') as WorkspaceMode | WorkspaceModeV4,
    defaultCwd: normalizedSpec.defaultCwd ?? null,
    workspacePermission: normalizedSpec.workspacePermission ?? 'ask',
    memoryScope: normalizedSpec.memoryScope ?? 'isolated',
    sendMode: (normalizedSpec.sendMode ?? 'default') as SendMode,
    budget: normalizedSpec.budget ?? null,
    toolsDeny: [...(normalizedSpec.toolsDeny ?? [])],
    mcpServers: [...(normalizedSpec.mcpServers ?? [])],
    skills: [...(normalizedSpec.skills ?? [])],
    triggers: [...(normalizedSpec.triggers ?? [])],
    dailyCheckins: Boolean(normalizedSpec.dailyCheckins),
    effort: normalizedSpec.effort ?? 'medium',
    egress,
    deletedAt: normalizedSpec.deletedAt ?? null,
    updatedAt: normalizedSpec.updatedAt,
    contentSha256,
  }
}

export function serializeSpecMarkdown(spec: AgentSpec): string {
  const frontmatter = toAgentSpecFrontmatter({
    ...spec,
    workspaceMode: (spec.workspaceMode ?? 'inherit') as WorkspaceModeV4,
    effort: spec.effort ?? 'medium',
    egress: spec.egress ?? undefined,
  })
  const yamlText = stringifyYaml(frontmatter, { lineWidth: 0 }).trimEnd()
  const prompt = spec.systemPrompt.trim()
  return prompt.length > 0 ? `---\n${yamlText}\n---\n\n${prompt}\n` : `---\n${yamlText}\n---\n`
}

export class AgentSpecSyncService {
  readonly agentsDir: string
  readonly workspaceAgentsDir: string | null
  private readonly store: HarnessStore
  private readonly defaultOwner: string
  private readonly debounceMs: number
  private readonly packPresets: readonly AgentSpecSeed[]
  private readonly nowMs: () => number
  private readonly onConflict?: (info: { specId: string; conflictPath: string; winner: 'file' | 'db' }) => void
  private readonly onError?: (error: unknown) => void

  private watchers: FSWatcher[] = []
  private readonly fileWatchers = new Map<string, FSWatcher>()
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>()
  private readonly suppressedWriteHashes = new Map<string, string>()

  constructor(opts: AgentSpecSyncOptions) {
    this.store = opts.store
    this.agentsDir = resolve(opts.agentsDir ?? defaultAgentsDir())
    this.workspaceAgentsDir = opts.workspaceDir ? workspaceAgentsDirFor(opts.workspaceDir) : null
    this.packPresets = opts.packPresets ?? []
    this.defaultOwner = opts.defaultOwner ?? 'owner'
    this.debounceMs = Math.max(10, opts.debounceMs ?? 300)
    this.nowMs = opts.nowMs ?? (() => Date.now())
    this.onConflict = opts.onConflict
    this.onError = opts.onError
  }

  private ensureDir(dir = this.agentsDir): void {
    mkdirSync(dir, { recursive: true })
  }

  specFilePath(specId: string, layer: 'global' | 'workspace' = 'global'): string {
    if (!SAFE_SPEC_ID_RE.test(specId)) {
      throw new AgentSpecValidationError(specId, `Unsafe specId '${specId}'`)
    }
    if (layer === 'workspace' && this.workspaceAgentsDir) {
      return join(this.workspaceAgentsDir, `${specId}.md`)
    }
    return join(this.agentsDir, `${specId}.md`)
  }

  exportSpecMarkdown(specId: string): string | null {
    const spec = this.store.getAgentSpec(specId, { includeDeleted: false })
    return spec ? serializeSpecMarkdown(spec) : null
  }

  importSpecMarkdown(
    markdown: string,
    opts: { fallbackSpecId?: string; writeToFile?: boolean; targetLayer?: 'global' | 'workspace' } = {},
  ): AgentSpecSyncItemResult {
    const parsed = parseSpecMarkdown(markdown, {
      fallbackSpecId: opts.fallbackSpecId,
      defaultOwner: this.defaultOwner,
      mtimeMs: this.nowMs(),
    })
    const layer = opts.targetLayer ?? 'global'
    const filePath = this.specFilePath(parsed.specId, layer)
    const saved = this.upsertParsedFileToDb(parsed, opts.writeToFile ? filePath : null)
    if (opts.writeToFile) {
      this.writeSpecFile(saved, filePath)
    }
    return {
      specId: saved.specId,
      action: 'file_to_db',
      conflict: false,
      spec: saved,
    }
  }

  private upsertParsedFileToDb(
    parsed: ParsedAgentSpecFile,
    filePath: string | null,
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
      effort: parsed.effort,
      egress: parsed.egress,
      contentSha256: parsed.contentSha256,
      sourcePath: filePath,
      deletedAt: opts?.deletedAt !== undefined ? opts.deletedAt : parsed.deletedAt,
      nowMs: parsed.updatedAt,
    }
    return this.store.upsertAgentSpec(input)
  }

  private writeSpecFile(spec: AgentSpec, filePath: string): AgentSpec {
    const dir = resolve(filePath, '..')
    this.ensureDir(dir)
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
      effort: spec.effort ?? 'medium',
      egress: spec.egress ?? null,
      contentSha256,
      sourcePath: filePath,
      deletedAt: spec.deletedAt ?? null,
      nowMs: spec.updatedAt,
    })
  }

  private writeConflictFile(specId: string, content: string, ts: number, dir = this.agentsDir): string {
    this.ensureDir(dir)
    const conflictPath = join(dir, `${specId}.conflict-${ts}.md`)
    writeFileSync(conflictPath, content, 'utf8')
    return conflictPath
  }

  private hasWorkspaceShadow(specId: string): boolean {
    if (!this.workspaceAgentsDir) return false
    return existsSync(join(this.workspaceAgentsDir, `${specId}.md`))
  }

  syncFileToDb(filePath: string): AgentSpecSyncItemResult {
    const absPath = resolve(filePath)
    const fileName = basename(absPath)
    if (!fileName.endsWith('.md') || fileName.startsWith('.') || isAgentSpecConflictFilename(fileName)) {
      return { specId: fileName, action: 'skipped', conflict: false }
    }
    const fallbackSpecId = fileName.slice(0, -3)
    const inGlobalLayer = absPath.startsWith(`${this.agentsDir}/`) || absPath === join(this.agentsDir, fileName)

    if (!existsSync(absPath)) {
      if (inGlobalLayer && this.hasWorkspaceShadow(fallbackSpecId)) {
        return { specId: fallbackSpecId, action: 'skipped', conflict: false }
      }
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

    if (inGlobalLayer && this.hasWorkspaceShadow(parsed.specId)) {
      const existing = this.store.getAgentSpec(parsed.specId, { includeDeleted: false })
      return { specId: parsed.specId, action: 'skipped', conflict: false, spec: existing }
    }

    const existing = this.store.getAgentSpec(parsed.specId, { includeDeleted: true })
    if (!existing) {
      if (parsed.deletedAt != null) {
        const saved = this.upsertParsedFileToDb(parsed, absPath)
        return { specId: parsed.specId, action: 'deleted_db', conflict: false, spec: saved }
      }
      const saved = this.upsertParsedFileToDb(parsed, absPath)
      return { specId: parsed.specId, action: 'file_to_db', conflict: false, spec: saved }
    }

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
          effort: existing.effort,
          egress: existing.egress,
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
    const parentDir = resolve(absPath, '..')

    if (dbDirty && fileDirty) {
      const conflictTs = this.nowMs()
      if (parsed.updatedAt >= existing.updatedAt) {
        const conflictPath = this.writeConflictFile(parsed.specId, serializeSpecMarkdown(existing), conflictTs, parentDir)
        const saved = this.upsertParsedFileToDb(parsed, absPath)
        this.onConflict?.({ specId: parsed.specId, conflictPath, winner: 'file' })
        return { specId: parsed.specId, action: 'file_to_db', conflict: true, conflictPath, winner: 'file', spec: saved }
      }
      const conflictPath = this.writeConflictFile(parsed.specId, raw, conflictTs, parentDir)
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
    const filePath = spec?.sourcePath && spec.sourcePath.endsWith('.md') ? spec.sourcePath : this.specFilePath(specId)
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
    const existing = this.store.getAgentSpec(specId, { includeDeleted: true })
    for (const candidate of [
      existing?.sourcePath ?? null,
      this.specFilePath(specId, 'global'),
      this.workspaceAgentsDir ? this.specFilePath(specId, 'workspace') : null,
    ]) {
      if (candidate && existsSync(candidate)) {
        unlinkSync(candidate)
      }
    }
    return this.store.deleteAgentSpec(specId, { soft: opts.soft ?? true, nowMs: now })
  }

  private syncDirectoryLayer(
    dir: string,
    seenSpecIds: Set<string>,
    synced: AgentSpecSyncItemResult[],
    conflicts: Array<{ specId: string; conflictPath: string; winner: 'file' | 'db' }>,
    errors: Array<{ filePath: string; error: string }>,
  ): void {
    if (!existsSync(dir)) return
    const entries = readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile() || !this.isWatchableSpecName(entry.name)) continue
      const fullPath = join(dir, entry.name)
      const stemId = entry.name.slice(0, -3)
      if (seenSpecIds.has(stemId)) {
        continue
      }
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
  }

  /**
   * 3-layer `.md` discovery & bi-directional sync:
   * Layer 1 (highest priority): `<workspace>/.supamec/agents/*.md`
   * Layer 2 (user global): `this.agentsDir` (`~/.supamec/agents/*.md`)
   * Layer 3 (lowest priority): enabled pack `agentPresets`
   */
  syncAll(): AgentSpecSyncReport {
    this.ensureDir(this.agentsDir)
    const synced: AgentSpecSyncItemResult[] = []
    const conflicts: Array<{ specId: string; conflictPath: string; winner: 'file' | 'db' }> = []
    const errors: Array<{ filePath: string; error: string }> = []
    const seenSpecIds = new Set<string>()
    const seededPresetIds = new Set<string>()

    // Layer 1: project workspace overrides
    if (this.workspaceAgentsDir) {
      this.syncDirectoryLayer(this.workspaceAgentsDir, seenSpecIds, synced, conflicts, errors)
    }

    // Layer 2: user global ~/.supamec/agents
    this.syncDirectoryLayer(this.agentsDir, seenSpecIds, synced, conflicts, errors)

    // Layer 3: packPresets fallback (seeded if not shadowed by files or already in DB)
    for (const preset of this.packPresets) {
      if (seenSpecIds.has(preset.specId)) continue
      const existing = this.store.getAgentSpec(preset.specId, { includeDeleted: true })
      if (existing) {
        seenSpecIds.add(preset.specId)
        continue
      }
      try {
        validateAgentSpecSandboxTier(preset.specId, preset.runtimeId, preset.sandboxTier)
        const now = preset.updatedAt ?? this.nowMs()
        const saved = this.store.upsertAgentSpec({
          specId: preset.specId,
          owner: preset.owner ?? this.defaultOwner,
          name: preset.name,
          role: preset.role,
          runtimeId: preset.runtimeId,
          model: preset.model,
          sandboxTier: preset.sandboxTier,
          maxSensitivity: preset.maxSensitivity,
          systemPrompt: preset.systemPrompt,
          tools: preset.tools,
          avatar: preset.avatar ?? null,
          description: preset.description ?? null,
          command: preset.command ?? null,
          args: preset.args ?? [],
          workspaceMode: preset.workspaceMode ?? 'inherit',
          defaultCwd: preset.defaultCwd ?? null,
          workspacePermission: preset.workspacePermission ?? 'ask',
          memoryScope: preset.memoryScope ?? 'isolated',
          sendMode: preset.sendMode ?? 'default',
          budget: preset.budget ?? null,
          toolsDeny: preset.toolsDeny ?? [],
          mcpServers: preset.mcpServers ?? [],
          skills: preset.skills ?? [],
          triggers: preset.triggers ?? [],
          dailyCheckins: preset.dailyCheckins ?? false,
          effort: preset.effort ?? 'medium',
          egress: preset.egress ?? null,
          sourcePath: null,
          nowMs: now,
        })
        seenSpecIds.add(saved.specId)
        seededPresetIds.add(saved.specId)
        synced.push({ specId: saved.specId, action: 'preset_seeded', conflict: false, spec: saved })
      } catch (err) {
        errors.push({ filePath: `preset:${preset.specId}`, error: err instanceof Error ? err.message : String(err) })
      }
    }

    const dbSpecs = this.store.listAgentSpecs(undefined, { includeDeleted: false })
    for (const spec of dbSpecs) {
      if (seenSpecIds.has(spec.specId)) continue
      try {
        const expectedPath = spec.sourcePath ?? this.specFilePath(spec.specId)
        if (spec.sourcePath && !existsSync(expectedPath)) {
          this.store.deleteAgentSpec(spec.specId, { soft: true, nowMs: this.nowMs() })
          synced.push({ specId: spec.specId, action: 'deleted_db', conflict: false, spec: null })
        } else if (!seededPresetIds.has(spec.specId)) {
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
    const out: string[] = []
    for (const dir of [this.workspaceAgentsDir, this.agentsDir]) {
      if (!dir || !existsSync(dir)) continue
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isFile() && isAgentSpecConflictFilename(e.name)) {
          out.push(join(dir, e.name))
        }
      }
    }
    return out.sort()
  }

  private isWatchableSpecName(name: string): boolean {
    return name.endsWith('.md') && !name.startsWith('.') && !isAgentSpecConflictFilename(name)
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

  private attachFileWatch(fullPath: string): void {
    if (this.fileWatchers.has(fullPath) || !existsSync(fullPath)) return
    try {
      const w = watch(fullPath, () => {
        this.scheduleWatchSync(fullPath, () => {
          try {
            this.syncFileToDb(fullPath)
            if (!existsSync(fullPath)) {
              w.close()
              this.fileWatchers.delete(fullPath)
            }
          } catch (err) {
            this.onError?.(err)
          }
        })
      })
      this.fileWatchers.set(fullPath, w)
    } catch {
      // Ignore transient unlink races during file watcher attachment
    }
  }

  private attachDirWatch(dir: string): void {
    this.ensureDir(dir)
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && this.isWatchableSpecName(entry.name)) {
        this.attachFileWatch(join(dir, entry.name))
      }
    }
    const onFsEvent = (_eventType: string, filename: string | Buffer | null) => {
      if (!filename) {
        this.scheduleWatchSync(`__dir_scan__:${dir}`, () => {
          try {
            if (!existsSync(dir)) return
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
              if (entry.isFile() && this.isWatchableSpecName(entry.name)) {
                const full = join(dir, entry.name)
                this.attachFileWatch(full)
                this.syncFileToDb(full)
              }
            }
          } catch (err) {
            this.onError?.(err)
          }
        })
        return
      }
      const name = basename(String(filename))
      if (!this.isWatchableSpecName(name)) {
        return
      }
      const fullPath = join(dir, name)
      this.attachFileWatch(fullPath)
      this.scheduleWatchSync(fullPath, () => {
        try {
          this.syncFileToDb(fullPath)
          if (existsSync(fullPath)) {
            this.attachFileWatch(fullPath)
          }
        } catch (err) {
          this.onError?.(err)
        }
      })
    }
    let watcher: FSWatcher
    try {
      watcher = watch(dir, { recursive: true }, onFsEvent)
    } catch {
      watcher = watch(dir, onFsEvent)
    }
    this.watchers.push(watcher)
  }

  /**
   * Starts pure `fs.watch` + debounce synchronization (no 80ms polling intervals).
   */
  startWatch(): void {
    if (this.watchers.length > 0) return
    this.attachDirWatch(this.agentsDir)
    if (this.workspaceAgentsDir && existsSync(this.workspaceAgentsDir)) {
      this.attachDirWatch(this.workspaceAgentsDir)
    }
  }

  close(): void {
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer)
    }
    this.debounceTimers.clear()
    for (const w of this.fileWatchers.values()) {
      w.close()
    }
    this.fileWatchers.clear()
    for (const w of this.watchers) {
      w.close()
    }
    this.watchers = []
  }
}
