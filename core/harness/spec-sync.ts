import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { normalizeAgentMemoryScope, type AgentSpecSeed } from './agent-spec.ts'
import { isChiefSpec } from './chief-spec.ts'
import type { AgentSpec } from './schema.ts'
import type { HarnessStore, UpsertAgentSpecInput } from './store.ts'
import {
  computeAgentSpecContentSha256,
  defaultAgentsDir,
  defaultSandboxTierForRuntime,
  isAgentSpecConflictFilename,
  parseSpecMarkdown,
  SAFE_SPEC_ID_RE,
  serializeSpecMarkdown,
  validateAgentSpecSandboxTier,
  workspaceAgentsDirFor,
} from './spec-sync/parser.ts'
import {
  removeSpecTriggersWithScheduler,
  syncSpecTriggersWithScheduler,
} from './spec-sync/triggers.ts'
import {
  AgentSpecValidationError,
  type AgentSpecRoutineSchedulerLike,
  type AgentSpecSyncItemResult,
  type AgentSpecSyncOptions,
  type AgentSpecSyncReport,
  type ParsedAgentSpecFile,
} from './spec-sync/types.ts'
import { SpecWatchManager } from './spec-sync/watcher.ts'

export {
  AgentSpecValidationError,
  computeAgentSpecContentSha256,
  defaultAgentsDir,
  defaultSandboxTierForRuntime,
  isAgentSpecConflictFilename,
  parseSpecMarkdown,
  serializeSpecMarkdown,
  validateAgentSpecSandboxTier,
  workspaceAgentsDirFor,
  type AgentSpecRoutineSchedulerLike,
  type AgentSpecSyncItemResult,
  type AgentSpecSyncOptions,
  type AgentSpecSyncReport,
  type ParsedAgentSpecFile,
}

export class AgentSpecSyncService {
  readonly agentsDir: string
  workspaceAgentsDir: string | null
  private readonly store: HarnessStore
  private readonly defaultOwner: string
  private readonly packPresets: readonly AgentSpecSeed[]
  private readonly nowMs: () => number
  private readonly onConflict?: (info: { specId: string; conflictPath: string; winner: 'file' | 'db' }) => void
  private readonly onError?: (error: unknown) => void
  private routineScheduler?: AgentSpecRoutineSchedulerLike
  private readonly onSyncTriggers?: (spec: AgentSpec | null, specId: string) => void
  private readonly clearNotes?: (owner: string, specId: string) => void

  private readonly watchManager: SpecWatchManager
  private readonly suppressedWriteHashes = new Map<string, string>()

  constructor(opts: AgentSpecSyncOptions) {
    this.store = opts.store
    this.agentsDir = resolve(opts.agentsDir ?? defaultAgentsDir())
    this.workspaceAgentsDir = opts.workspaceDir ? workspaceAgentsDirFor(opts.workspaceDir) : null
    this.packPresets = opts.packPresets ?? []
    this.defaultOwner = opts.defaultOwner ?? 'owner'
    this.nowMs = opts.nowMs ?? (() => Date.now())
    this.routineScheduler = opts.routineScheduler
    this.onSyncTriggers = opts.onSyncTriggers
    this.onConflict = opts.onConflict
    this.onError = opts.onError
    this.clearNotes = opts.clearNotes
    this.watchManager = new SpecWatchManager({
      debounceMs: Math.max(10, opts.debounceMs ?? 300),
      onSyncFile: (fullPath) => {
        this.syncFileToDb(fullPath)
      },
      onError: opts.onError,
    })
  }

  setRoutineScheduler(scheduler: AgentSpecRoutineSchedulerLike): void {
    this.routineScheduler = scheduler
    for (const spec of this.store.listAgentSpecs(undefined, { includeDeleted: false })) {
      this.syncSpecTriggers(spec)
    }
  }

  /** Emits compact `<available_subagents>` XML catalog of enabled AgentSpecs. */
  formatAvailableSubagentsPrompt(owner?: string): string {
    const specs = this.store
      .listAgentSpecs(owner, { includeDeleted: false, includeDisabled: false })
      .filter((s) => s.enabled !== false && s.deletedAt == null && !isChiefSpec(s))
      .sort((a, b) => a.specId.localeCompare(b.specId))
    if (specs.length === 0) return ''
    const lines = specs.map((s) => {
      const ws = s.workspaceMode ?? 'inherit'
      const desc = (s.description ?? '').trim() || `${s.name} (role: ${s.role})`
      return `- ${s.specId} [${s.runtimeId}/${ws}]: ${desc}`
    })
    return `<available_subagents>\n${lines.join('\n')}\n</available_subagents>`
  }

  syncSpecTriggers(spec: AgentSpec): void {
    syncSpecTriggersWithScheduler(spec, {
      scheduler: this.routineScheduler,
      nowMs: this.nowMs,
      onSyncTriggers: this.onSyncTriggers,
      onError: this.onError,
    })
  }

  /** The one way an assistant is deleted: its notes, its row, its triggers. Notes go first, so a crash in between
   * leaves a live assistant without notes, never a later assistant of the same id with them. */
  private retire(specId: string, owner: string, opts: { soft: boolean; nowMs: number }): boolean {
    this.clearNotes?.(owner, specId)
    const deleted = this.store.deleteAgentSpec(specId, opts)
    if (deleted) this.removeSpecTriggers(specId, owner)
    return deleted
  }

  private removeSpecTriggers(specId: string, owner = this.defaultOwner): void {
    removeSpecTriggersWithScheduler(specId, owner, {
      scheduler: this.routineScheduler,
      onSyncTriggers: this.onSyncTriggers,
      onError: this.onError,
    })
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
    if (isChiefSpec(parsed)) {
      throw new AgentSpecValidationError(parsed.specId, 'Import Chief through owner settings')
    }
    if (this.store.isProgramAssistant(parsed.owner, parsed.specId)) {
      throw new AgentSpecValidationError(parsed.specId, 'Edit program assistants through owner settings')
    }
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
      autonomy: parsed.autonomy,
      budget: parsed.budget,
      toolsDeny: parsed.toolsDeny,
      mcpServers: parsed.mcpServers,
      skills: parsed.skills,
      triggers: parsed.triggers,
      dailyCheckins: parsed.dailyCheckins,
      effort: parsed.effort,
      enabled: parsed.enabled,
      egress: parsed.egress,
      contentSha256: parsed.contentSha256,
      sourcePath: filePath,
      deletedAt: opts?.deletedAt !== undefined ? opts.deletedAt : parsed.deletedAt,
      nowMs: parsed.updatedAt,
    }
    const saved = this.store.upsertAgentSpec(input)
    this.syncSpecTriggers(saved)
    return saved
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
    const saved = this.store.upsertAgentSpec({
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
      memoryScope: normalizeAgentMemoryScope(spec.memoryScope),
      autonomy: spec.autonomy ?? 'ask',
      budget: spec.budget ?? null,
      toolsDeny: spec.toolsDeny ?? [],
      mcpServers: spec.mcpServers ?? [],
      skills: spec.skills ?? [],
      triggers: spec.triggers ?? [],
      dailyCheckins: spec.dailyCheckins ?? false,
      effort: spec.effort ?? 'medium',
      enabled: spec.enabled ?? true,
      egress: spec.egress ?? null,
      contentSha256,
      sourcePath: filePath,
      deletedAt: spec.deletedAt ?? null,
      nowMs: spec.updatedAt,
    })
    this.syncSpecTriggers(saved)
    return saved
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
      if (existing && existing.deletedAt == null && !this.databaseOnly(existing)) {
        this.retire(fallbackSpecId, existing.owner, { soft: true, nowMs: this.nowMs() })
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
    // Watched Markdown is outside the owner's authenticated edit and elevation checks.
    if (isChiefSpec(parsed) || (existing && this.databaseOnly(existing))) {
      return { specId: parsed.specId, action: 'skipped', conflict: false, spec: existing }
    }
    if (!existing) {
      const saved = this.upsertParsedFileToDb(parsed, absPath)
      return {
        specId: parsed.specId,
        action: parsed.deletedAt != null ? 'deleted_db' : 'file_to_db',
        conflict: false,
        spec: saved,
      }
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
        this.retire(parsed.specId, existing.owner, { soft: true, nowMs: parsed.deletedAt })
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
          avatar: existing.avatar ?? null,
          description: existing.description ?? null,
          command: existing.command ?? null,
          args: existing.args ?? [],
          workspaceMode: existing.workspaceMode ?? 'inherit',
          defaultCwd: existing.defaultCwd ?? null,
          workspacePermission: existing.workspacePermission ?? 'ask',
          memoryScope: normalizeAgentMemoryScope(existing.memoryScope),
          autonomy: existing.autonomy ?? 'ask',
          budget: existing.budget ?? null,
          toolsDeny: existing.toolsDeny ?? [],
          mcpServers: existing.mcpServers ?? [],
          skills: existing.skills ?? [],
          triggers: existing.triggers ?? [],
          dailyCheckins: existing.dailyCheckins ?? false,
          effort: existing.effort ?? 'medium',
          enabled: existing.enabled ?? true,
          egress: existing.egress ?? null,
          contentSha256: parsed.contentSha256,
          sourcePath: absPath,
          deletedAt: existing.deletedAt ?? null,
          nowMs: existing.updatedAt,
        })
        this.syncSpecTriggers(updated)
        return { specId: parsed.specId, action: 'unchanged', conflict: false, spec: updated }
      }
      this.syncSpecTriggers(existing)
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

  private databaseOnly(spec: AgentSpec): boolean {
    return isChiefSpec(spec) || this.store.isProgramAssistant(spec.owner, spec.specId)
  }

  syncDbToFile(specId: string): AgentSpecSyncItemResult {
    const spec = this.store.getAgentSpec(specId, { includeDeleted: true })
    if (spec && this.databaseOnly(spec)) {
      this.syncSpecTriggers(spec)
      return { specId, action: 'unchanged', conflict: false, spec }
    }
    const filePath = spec?.sourcePath && spec.sourcePath.endsWith('.md') ? spec.sourcePath : this.specFilePath(specId)
    if (!spec) {
      this.removeSpecTriggers(specId)
      if (existsSync(filePath)) {
        unlinkSync(filePath)
        return { specId, action: 'deleted_file', conflict: false, spec: null }
      }
      return { specId, action: 'unchanged', conflict: false, spec: null }
    }
    if (spec.deletedAt != null) {
      this.removeSpecTriggers(specId, spec.owner)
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
    if (existing && isChiefSpec(existing)) return false
    if (existing && this.store.isProgramAssistant(existing.owner, specId)) {
      return this.retire(specId, existing.owner, { soft: opts.soft ?? true, nowMs: now })
    }
    for (const candidate of [
      existing?.sourcePath ?? null,
      this.specFilePath(specId, 'global'),
      this.workspaceAgentsDir ? this.specFilePath(specId, 'workspace') : null,
    ]) {
      if (candidate && existsSync(candidate)) {
        unlinkSync(candidate)
      }
    }
    return this.retire(specId, existing?.owner ?? this.defaultOwner, { soft: opts.soft ?? true, nowMs: now })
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
      if (!entry.isFile() || !this.watchManager.isWatchableSpecName(entry.name)) continue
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

  publishPackPreset(preset: AgentSpecSeed): AgentSpec {
    if (isChiefSpec({ specId: preset.specId.trim(), owner: preset.owner ?? this.defaultOwner })) {
      throw new AgentSpecValidationError(preset.specId, 'Chief cannot be replaced by a pack preset')
    }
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
      memoryScope: normalizeAgentMemoryScope(preset.memoryScope),
      autonomy: preset.autonomy ?? 'ask',
      budget: preset.budget ?? null,
      toolsDeny: preset.toolsDeny ?? [],
      mcpServers: preset.mcpServers ?? [],
      skills: preset.skills ?? [],
      triggers: preset.triggers ?? [],
      dailyCheckins: preset.dailyCheckins ?? false,
      effort: preset.effort ?? 'medium',
      enabled: preset.enabled ?? true,
      egress: preset.egress ?? null,
      sourcePath: null,
      nowMs: now,
    })
    this.syncSpecTriggers(saved)
    return saved
  }

  /** 3-layer .md discovery & bi-directional sync (workspace -> user -> presets). */
  // The subscription warm-up must not export DB-only agents into the filesystem.
  reconcileWorkspaceFiles(): void {
    if (!this.workspaceAgentsDir) return
    const errors:AgentSpecSyncReport['errors'] = []
    this.syncDirectoryLayer(this.workspaceAgentsDir,new Set(),[],[],errors)
    for (const failure of errors) this.onError?.(new Error(failure.error))
  }

  syncAll(): AgentSpecSyncReport {
    this.ensureDir(this.agentsDir)
    const synced: AgentSpecSyncItemResult[] = []
    const conflicts: Array<{ specId: string; conflictPath: string; winner: 'file' | 'db' }> = []
    const errors: Array<{ filePath: string; error: string }> = []
    const seenSpecIds = new Set<string>()
    const seededPresetIds = new Set<string>()

    if (this.workspaceAgentsDir) {
      this.syncDirectoryLayer(this.workspaceAgentsDir, seenSpecIds, synced, conflicts, errors)
    }

    this.syncDirectoryLayer(this.agentsDir, seenSpecIds, synced, conflicts, errors)

    for (const preset of this.packPresets) {
      if (seenSpecIds.has(preset.specId)) continue
      const existing = this.store.getAgentSpec(preset.specId, { includeDeleted: true })
      if (existing) {
        if (existing.deletedAt == null && existing.owner === (preset.owner ?? this.defaultOwner)) {
          this.syncSpecTriggers(existing)
        }
        seenSpecIds.add(preset.specId)
        continue
      }
      try {
        const saved = this.publishPackPreset(preset)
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
        if (spec.sourcePath && !this.databaseOnly(spec) && !existsSync(expectedPath)) {
          this.retire(spec.specId, spec.owner, { soft: true, nowMs: this.nowMs() })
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

  setWorkspaceDir(workspaceDir: string | null): AgentSpecSyncReport {
    const wasWatching = this.watchManager.isWatching
    if (wasWatching) this.close()
    this.workspaceAgentsDir = workspaceDir ? workspaceAgentsDirFor(workspaceDir) : null
    const report = this.syncAll()
    if (wasWatching) this.startWatch()
    return report
  }

  /** Starts pure `fs.watch` + debounce synchronization (including deferred creation of workspace `.mec/agents`). */
  startWatch(): void {
    if (this.watchManager.isWatching) return
    this.watchManager.attachDirWatch(this.agentsDir)
    if (this.workspaceAgentsDir) {
      this.watchManager.attachDirWatchWhenCreated(this.workspaceAgentsDir)
    }
  }

  close(): void {
    this.watchManager.close()
  }
}
