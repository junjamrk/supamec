import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, resolve } from 'node:path'
import { z } from 'zod'
import type {
  AppPermissionManifest,
  AppPublishAuditReport,
  AppTabManifest,
  DirectoryAppManifest,
} from '../contracts/plan-to-nine.ts'
import type { McpShapeTool } from '../chief/tools.ts'
import { lintValidatedAppDirectory, summarizeManifestPermissions, type AppPublishLintDetails } from './app-publish-linter.ts'
import { APP_SDK_DEVELOPER_GUIDE, appIdFor } from './app-scaffold.ts'
import type { AppHostStorage, AppPermissionRequestRecord, InstalledDirectoryAppRecord } from './app-storage.ts'
import { bundleDirectoryAppTab } from './app-ui-bundler.ts'
import {
  DEFAULT_DENY_PERMISSIONS,
  diffPermissions,
  validateAppDirectory,
  type PermissionGrowthDiff,
  type ValidatedAppDirectory,
} from './directory-app-manifest.ts'

export type AppCodingAgentRunner = (input: {
  readonly mode: 'create' | 'modify'
  readonly appId: string
  readonly worktreeDir: string
  readonly prompt: string
  readonly sdkGuide: string
}) => Promise<void>

export interface AppBuilderDeps {
  readonly owner: string
  readonly installedRootDir: string
  readonly pendingRootDir: string
  readonly storage: AppHostStorage
  readonly nowMs: () => number
  readonly codingAgentRunner?: AppCodingAgentRunner
  readonly withActivationLock?: <T>(appId: string, fn: () => Promise<T>) => Promise<T>
  readonly onInstalledOrModified: (input: {
    readonly appId: string
    readonly directoryPath: string
    readonly manifest: DirectoryAppManifest
    readonly approvedPermissions?: AppPermissionManifest
    readonly expectedSnapshotSha256?: string
    readonly deferRollbackWatch?: boolean
  }) => Promise<{
    readonly activeSnapshotSha256: string
    readonly permissionApprovalRequired: boolean
    readonly hotReloadApplied: boolean
    readonly audit: AppPublishAuditReport
  }>
  /** Records an app that is on disk but may not run until the owner approves its digest. */
  readonly holdForApproval: (directoryPath: string) => Promise<unknown>
  readonly onRestoreAfterDiskRollback?: (appId: string) => void
  readonly onApprovalRequired?: (appId: string, snapshotSha256: string, diff: PermissionGrowthDiff) => void
  readonly verifyIntegrity?: (install: InstalledDirectoryAppRecord) => void
  readonly getLatestData?: (appId: string) => unknown
  readonly getProcessState?: (appId: string) => string
}

export interface CreateAppRequest {
  readonly id?: string
  readonly name: string
  readonly description?: string
  readonly prompt: string
  readonly tabs?: readonly { readonly id: string; readonly title: string; readonly icon?: string }[]
  readonly includeWorker?: boolean
}

export interface CreateAppInput extends CreateAppRequest {
  readonly files?: Readonly<Record<string, string>>
}

export interface ModifyAppInput {
  readonly appId: string
  readonly prompt: string
  /** Map relative path -> file content, or `null` to remove a file cleanly. */
  readonly files?: Readonly<Record<string, string | null>>
}

export interface ModifyAppResult {
  readonly appId: string
  readonly revision: number
  readonly hotReloadApplied: boolean
  readonly permissionApprovalRequired: boolean
  readonly permissionDiff: PermissionGrowthDiff
  readonly preview: AppInlinePreviewPayload
}

/** What the owner is asked to approve. It names one exact snapshot. */
export interface AppApproval {
  readonly kind: 'install' | 'update'
  readonly snapshotSha256: string
  readonly grantId: string | null
  readonly permissions: AppPermissionManifest
  readonly permissionsSummary: readonly string[]
  readonly actions: DirectoryAppManifest['actions']
}

export interface AppInlinePreviewPayload {
  readonly appId: string
  readonly name: string
  readonly version: string
  readonly description: string
  readonly tabs: readonly AppTabManifest[]
  readonly activeTabId: string
  readonly previewResource: string
  readonly previewUrl: string
  readonly eventsUrl: string
  readonly previewHtml: string
  readonly csp: string
  readonly snapshotSha256: string
  readonly revision: number
  readonly processState: string
  readonly latestData: unknown
  readonly permissions: AppPermissionManifest
  readonly audit: AppPublishAuditReport
  readonly hotReloadActive: boolean
  /** Set while this snapshot waits for the owner. Its pages have no network and no worker runs. */
  readonly approval: AppApproval | null
}

/** The owner has to agree before an app may reach the network, a source, the agent, or anything outside itself. */
export function needsOwnerApproval(manifest: DirectoryAppManifest): boolean {
  return diffPermissions(DEFAULT_DENY_PERMISSIONS, manifest.permissions).grew
    || manifest.sources.length > 0
    || manifest.actions.some(action => action.kind !== 'read' && action.kind !== 'local_state')
}

/** The version a change was made from, so a change made from an outdated one is refused. */
interface ChangeBase {
  readonly dir: string
  readonly name: string
  readonly provenance: Provenance
  readonly installed: string
  readonly snapshotSha256: string
}

const awaitsApproval = (install: InstalledDirectoryAppRecord) => install.disabledReason === 'awaiting_owner_approval'

function applySafeRelativeFiles(rootDir: string, files: Readonly<Record<string, string | null>>): void {
  const absRoot = resolve(rootDir)
  for (const [rawRel, content] of Object.entries(files)) {
    const clean = posix.normalize(rawRel.replace(/\\/g, '/').replace(/^\/+/, ''))
    if (!clean || clean.startsWith('..') || clean.includes('/..') || clean.startsWith('.') || clean.includes('node_modules')) {
      throw new Error(`Unsafe file path in app generator: '${rawRel}'`)
    }
    const target = resolve(absRoot, clean)
    if (!target.startsWith(absRoot + '/')) {
      throw new Error(`Path escape rejected: '${rawRel}'`)
    }
    if (content === null) {
      rmSync(target, { force: true })
    } else {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content, 'utf8')
    }
  }
}

/** Clean atomic directory swap preserving the previous directory on error and leaving zero stale deleted files. */
function atomicReplaceDirectory(sourceDir: string, destDir: string): void {
  const absDest = resolve(destDir)
  mkdirSync(dirname(absDest), { recursive: true, mode: 0o700 })
  const stageCopy = `${absDest}.stage-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  const backupDir = `${absDest}.bak-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  cpSync(resolve(sourceDir), stageCopy, { recursive: true })
  const hadExisting = existsSync(absDest)
  try {
    if (hadExisting) renameSync(absDest, backupDir)
    renameSync(stageCopy, absDest)
    if (hadExisting) rmSync(backupDir, { recursive: true, force: true })
  } catch (err) {
    rmSync(stageCopy, { recursive: true, force: true })
    if (hadExisting && existsSync(backupDir) && !existsSync(absDest)) {
      renameSync(backupDir, absDest)
    }
    throw err
  }
}

/**
 * Transactional directory replacement: keeps the previous directory backed up UNTIL
 * `activate(destDir)` completes successfully, restoring the previous directory on any failure
 * BEFORE running `opts.onRollback` (so watchers/tools always reattach against restored files!).
 */
export async function withTransactionalDirectoryReplace<T>(
  sourceDir: string,
  destDir: string,
  activate: (installedDir: string) => Promise<T>,
  opts?: { readonly onRollback?: () => void | Promise<void> },
): Promise<T> {
  const absDest = resolve(destDir)
  mkdirSync(dirname(absDest), { recursive: true, mode: 0o700 })
  const stageCopy = `${absDest}.stage-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  const backupDir = `${absDest}.bak-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  cpSync(resolve(sourceDir), stageCopy, { recursive: true })
  const hadExisting = existsSync(absDest)
  let swapped = false
  try {
    if (hadExisting) renameSync(absDest, backupDir)
    renameSync(stageCopy, absDest)
    swapped = true
    const result = await activate(absDest)
    if (hadExisting) rmSync(backupDir, { recursive: true, force: true })
    return result
  } catch (err) {
    rmSync(stageCopy, { recursive: true, force: true })
    if (swapped) {
      rmSync(absDest, { recursive: true, force: true })
    }
    if (hadExisting && existsSync(backupDir) && !existsSync(absDest)) {
      renameSync(backupDir, absDest)
    }
    if (opts?.onRollback) {
      await opts.onRollback()
    }
    throw err
  }
}

type Provenance = DirectoryAppManifest['provenance']

function lintIssues(audit: AppPublishLintDetails): string[] {
  return [...audit.embeddedSecretFindings, ...audit.undeclaredEgressFindings, ...audit.undeclaredPermissionFindings]
}

/** Everything the host would refuse in this folder, in words the coding agent can act on. */
function inspectProject(projectDir: string, appId: string, provenance: Provenance): { validated?: ValidatedAppDirectory; problems: string[] } {
  let validated: ValidatedAppDirectory
  try {
    validated = validateAppDirectory(projectDir)
  } catch (error) {
    if (error instanceof z.ZodError) {
      return { problems: error.issues.map(issue => `app.json ${issue.path.join('.') || '(root)'}: ${issue.message}`) }
    }
    return { problems: [error instanceof Error ? error.message : String(error)] }
  }
  const { manifest } = validated
  return {
    validated,
    problems: [
      ...(manifest.id === appId ? [] : [`app.json id must stay '${appId}', found '${manifest.id}'`]),
      ...(manifest.provenance === provenance && !manifest.packageSignature
        ? [] : [`app.json provenance must be "${provenance}" and packageSignature must be absent`]),
      ...lintIssues(lintValidatedAppDirectory(validated)),
    ],
  }
}

function requireSound(projectDir: string, appId: string, provenance: Provenance): ValidatedAppDirectory {
  const { validated, problems } = inspectProject(projectDir, appId, provenance)
  if (!validated || problems.length > 0) throw new Error(`The app cannot be installed: ${problems.join('; ')}`)
  return validated
}

export class AppBuilderService {
  private readonly deps: AppBuilderDeps

  constructor(deps: AppBuilderDeps) {
    this.deps = deps
  }

  /** Installs an app, or holds it for the owner when it asks for something. */
  async createApp(input: CreateAppInput): Promise<AppInlinePreviewPayload> {
    const { files } = input
    const appId = appIdFor(input)
    return this.inStagingDir(async staging => {
      if (files) applySafeRelativeFiles(staging, files)
      await this.runAgent({ mode: 'create', appId, worktreeDir: staging, prompt: input.prompt, sdkGuide: APP_SDK_DEVELOPER_GUIDE }, files)
      await this.install(appId, staging)
      return this.previewApp(appId)
    })
  }

  /** Changes an installed app: live at once, or staged when it asks for more than was approved. */
  async modifyApp(input: ModifyAppInput): Promise<ModifyAppResult> {
    const { appId, files } = input
    const base = this.modifiable(appId)
    return this.inStagingDir(async staging => {
      cpSync(base.dir, staging, { recursive: true })
      if (files) applySafeRelativeFiles(staging, files)
      await this.runAgent({ mode: 'modify', appId, worktreeDir: staging, prompt: input.prompt, sdkGuide: APP_SDK_DEVELOPER_GUIDE }, files)
      return this.applyChange(appId, staging, base)
    })
  }

  /** `grantId` shows a staged update instead of the version that is installed. */
  previewApp(appId: string, tabId?: string, grantId?: string): AppInlinePreviewPayload {
    const install = this.requireInstall(appId)
    if (grantId) {
      const grant = this.deps.storage.getPermissionRequest(this.deps.owner, grantId, appId)
      if (grant?.status !== 'pending' || !grant.stagedDir) throw new Error(`Staged update not found: '${grantId}'`)
      const staged = validateAppDirectory(grant.stagedDir)
      if (staged.snapshotSha256 !== grant.stagedSnapshotSha256) throw new Error(`Staged update '${grantId}' changed after it was staged`)
      return this.unapprovedPreview(install, staged, { kind: 'update', grantId }, tabId)
    }
    if (awaitsApproval(install)) {
      const validated = validateAppDirectory(install.directoryPath)
      const grant = this.pendingGrants(appId).find(item => item.stagedSnapshotSha256 === validated.snapshotSha256)
      return this.unapprovedPreview(install, validated, { kind: 'install', grantId: grant?.grantId ?? null }, tabId)
    }
    this.deps.verifyIntegrity?.(install)
    const { manifest, approvedPermissions } = install
    const bundled = bundleDirectoryAppTab(install.directoryPath, manifest, approvedPermissions, tabId)
    return {
      ...this.previewOf(install, validateAppDirectory(install.directoryPath), bundled),
      previewUrl: `/api/apps/v2/${encodeURIComponent(appId)}/surface?tab=${encodeURIComponent(bundled.tabId)}`,
      permissions: approvedPermissions,
      hotReloadActive: install.provenance === 'owner_authored',
      approval: null,
    }
  }

  private unapprovedPreview(
    install: InstalledDirectoryAppRecord,
    validated: ValidatedAppDirectory,
    pending: Pick<AppApproval, 'kind' | 'grantId'>,
    tabId?: string,
  ): AppInlinePreviewPayload {
    const { manifest, snapshotSha256, directoryPath } = validated
    const bundled = bundleDirectoryAppTab(directoryPath, manifest, DEFAULT_DENY_PERMISSIONS, tabId)
    const query = new URLSearchParams({ tab: bundled.tabId, ...(pending.kind === 'update' && pending.grantId && { grant: pending.grantId }) })
    return {
      ...this.previewOf(install, validated, bundled),
      previewUrl: `/api/apps/v2/${encodeURIComponent(install.appId)}/preview?${query}`,
      permissions: DEFAULT_DENY_PERMISSIONS,
      latestData: {},
      hotReloadActive: false,
      approval: {
        ...pending, snapshotSha256,
        permissions: manifest.permissions, permissionsSummary: summarizeManifestPermissions(manifest), actions: manifest.actions,
      },
    }
  }

  private previewOf(
    install: InstalledDirectoryAppRecord,
    validated: ValidatedAppDirectory,
    bundled: ReturnType<typeof bundleDirectoryAppTab>,
  ) {
    const { appId } = install
    const { manifest } = validated
    return {
      appId, name: manifest.name, version: manifest.version, description: manifest.description, tabs: manifest.tabs,
      activeTabId: bundled.tabId, previewResource: bundled.resource, previewHtml: bundled.html, csp: bundled.csp,
      eventsUrl: `/api/apps/v2/${encodeURIComponent(appId)}/events`,
      snapshotSha256: validated.snapshotSha256, revision: install.revision,
      processState: this.deps.getProcessState?.(appId) ?? 'idle_stopped',
      latestData: this.deps.getLatestData?.(appId) ?? {},
      audit: lintValidatedAppDirectory(validated),
    }
  }

  private async runAgent(job: Parameters<AppCodingAgentRunner>[0], files?: object): Promise<void> {
    if (this.deps.codingAgentRunner) await this.deps.codingAgentRunner(job)
    else if (!files) throw new Error('Coding agent runner is not configured on this host; supply explicit files or wire codingAgentRunner')
  }

  private async inStagingDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
    const staging = mkdtempSync(join(tmpdir(), 'supamec-app-'))
    try { return await work(staging) } finally { rmSync(staging, { recursive: true, force: true }) }
  }

  private locked<T>(appId: string, fn: () => Promise<T>): Promise<T> {
    return this.deps.withActivationLock ? this.deps.withActivationLock(appId, fn) : fn()
  }

  private requireInstall(appId: string): InstalledDirectoryAppRecord {
    const install = this.deps.storage.getInstall(this.deps.owner, appId)
    if (!install) throw new Error(`Directory app not found: '${appId}'`)
    return install
  }

  private pendingGrants(appId: string): AppPermissionRequestRecord[] {
    return this.deps.storage.listPermissionRequests(this.deps.owner, appId, 'pending')
  }

  private assertIdFree(appId: string): InstalledDirectoryAppRecord | null {
    const existing = this.deps.storage.getInstall(this.deps.owner, appId)
    if (existing && !awaitsApproval(existing)) {
      throw new Error(`An app with the id '${appId}' is already installed. Change it with modify_app, or give the new app another id.`)
    }
    return existing
  }

  /** The version a change starts from: a staged update the owner has not decided on, else the installed one. */
  private modifiable(appId: string): ChangeBase {
    const install = this.requireInstall(appId)
    if (install.provenance === 'signed_package') {
      throw new Error(`Store-installed signed package '${appId}' is immutable; update via signed package instead`)
    }
    const staged = this.pendingGrants(appId).find(grant => grant.stagedDir && existsSync(grant.stagedDir))
    const dir = staged?.stagedDir ?? install.directoryPath
    return {
      dir, name: install.manifest.name, provenance: install.provenance,
      installed: install.snapshotSha256, snapshotSha256: validateAppDirectory(dir).snapshotSha256,
    }
  }

  /** Puts a new app in place. It runs right away only when there is nothing for the owner to approve. */
  private install(appId: string, projectDir: string): Promise<{ readonly state: 'awaiting_approval' | 'installed' }> {
    return this.locked(appId, async () => {
      const { manifest, snapshotSha256 } = requireSound(projectDir, appId, 'owner_authored')
      const replaced = this.assertIdFree(appId)
      const held = needsOwnerApproval(manifest)
      await withTransactionalDirectoryReplace(
        projectDir,
        resolve(this.deps.installedRootDir, appId),
        async (directoryPath) => {
          if (replaced) this.deps.storage.deleteInstall(this.deps.owner, appId)
          if (held) await this.deps.holdForApproval(directoryPath)
          else {
            await this.deps.onInstalledOrModified({
              appId, directoryPath, manifest, approvedPermissions: manifest.permissions,
              expectedSnapshotSha256: snapshotSha256, deferRollbackWatch: true,
            })
          }
        },
        {
          onRollback: () => {
            if (replaced) this.deps.storage.restoreInstallSnapshot(replaced)
            this.deps.onRestoreAfterDiskRollback?.(appId)
          },
        },
      )
      this.withdrawGrants(appId, held ? snapshotSha256 : null)
      return { state: held ? 'awaiting_approval' : 'installed' }
    })
  }

  private applyChange(appId: string, projectDir: string, base: ChangeBase): Promise<ModifyAppResult> {
    return this.locked(appId, async () => {
      const { manifest, snapshotSha256 } = requireSound(projectDir, appId, base.provenance)
      const existing = this.requireInstall(appId)
      if (existing.snapshotSha256 !== base.installed) throw new Error(`'${appId}' was changed by something else in the meantime`)
      if (snapshotSha256 === base.snapshotSha256) throw new Error(`No changes detected when modifying app '${appId}'`)
      const permissionDiff = diffPermissions(existing.approvedPermissions, manifest.permissions)
      const result = (permissionApprovalRequired: boolean, hotReloadApplied: boolean, grantId?: string): ModifyAppResult => ({
        appId, revision: this.requireInstall(appId).revision, hotReloadApplied, permissionApprovalRequired,
        permissionDiff, preview: this.previewApp(appId, undefined, grantId),
      })

      if (awaitsApproval(existing)) {
        await withTransactionalDirectoryReplace(projectDir, existing.directoryPath, async (directoryPath) => {
          this.deps.storage.deleteInstall(this.deps.owner, appId)
          await this.deps.holdForApproval(directoryPath)
        }, {
          onRollback: () => {
            this.deps.storage.restoreInstallSnapshot(existing)
            this.deps.onRestoreAfterDiskRollback?.(appId)
          },
        })
        this.withdrawGrants(appId, snapshotSha256)
        return result(true, false)
      }

      // The live folder stays untouched while the owner has not agreed to the added permissions.
      if (permissionDiff.grew) {
        const grantId = randomUUID()
        const stagedDir = join(this.deps.pendingRootDir, appId, grantId)
        atomicReplaceDirectory(projectDir, stagedDir)
        this.deps.storage.createPermissionRequest({
          grantId, owner: this.deps.owner, appId, requested: manifest.permissions,
          reason: 'Modified app requested additional capabilities; staged pending owner approval',
          stagedSnapshotSha256: snapshotSha256, stagedDir, nowMs: this.deps.nowMs(),
        })
        this.withdrawGrants(appId, snapshotSha256)
        this.deps.onApprovalRequired?.(appId, snapshotSha256, permissionDiff)
        return result(true, false, grantId)
      }

      const reloaded = await withTransactionalDirectoryReplace(
        projectDir,
        existing.directoryPath,
        directoryPath => this.deps.onInstalledOrModified({
          appId, directoryPath, manifest, expectedSnapshotSha256: snapshotSha256, deferRollbackWatch: true,
        }),
        { onRollback: () => { this.deps.onRestoreAfterDiskRollback?.(appId) } },
      )
      this.withdrawGrants(appId, null)
      return result(reloaded.permissionApprovalRequired, reloaded.hotReloadApplied)
    })
  }

  /** A newer version replaces staged ones, so the owner is never asked about a snapshot that is out of date. */
  private withdrawGrants(appId: string, current: string | null): void {
    for (const grant of this.pendingGrants(appId)) {
      if (!grant.stagedSnapshotSha256 || grant.stagedSnapshotSha256 === current) continue
      this.deps.storage.decidePermissionRequest(this.deps.owner, grant.grantId, 'denied', this.deps.nowMs(), appId)
      if (grant.stagedDir) rmSync(grant.stagedDir, { recursive: true, force: true })
    }
  }

  createChiefTools(): readonly McpShapeTool[] {
    const createTool: McpShapeTool<{
      id?: string; name: string; description?: string; prompt: string
      tabs?: Array<{ id: string; title: string; icon?: string }>
      files?: Record<string, string>; includeWorker?: boolean
    }> = {
      name: 'create_app',
      description: 'Create a zero-npm-install SupaMec directory app (`supamec.app.v2`), validate & security-lint it, install it, or hold it for the owner to approve when it asks for permissions, and return an inline preview.',
      readOnly: false,
      inputSchema: z.object({
        id: z.string().min(1).max(40).optional(),
        name: z.string().trim().min(1).max(120),
        description: z.string().trim().max(512).optional(),
        prompt: z.string().trim().min(1).max(4000),
        tabs: z.array(z.object({ id: z.string().min(1), title: z.string().min(1), icon: z.string().optional() })).max(12).optional(),
        files: z.record(z.string()).optional(),
        includeWorker: z.boolean().optional(),
      }).strict(),
      execute: (input) => this.createApp(input),
    }

    const modifyTool: McpShapeTool<{
      appId: string; prompt: string; files?: Record<string, string | null>
    }> = {
      name: 'modify_app',
      description: 'Modify an installed owner-authored SupaMec directory app, run security lint, stage safely pending owner permission approval if capabilities grow, and hot-reload in <2s when permissions do not grow.',
      readOnly: false,
      inputSchema: z.object({
        appId: z.string().trim().min(1).max(40),
        prompt: z.string().trim().min(1).max(4000),
        files: z.record(z.string().nullable()).optional(),
      }).strict(),
      // Security (B4): Chief tool NEVER approves permission growth; owner approves separately via grantId.
      execute: (input) => this.modifyApp(input),
    }

    const previewTool: McpShapeTool<{ appId: string; tabId?: string }> = {
      name: 'preview_app',
      description: 'Return an inline live preview payload, tabs, permissions, and security audit report for an installed SupaMec directory app.',
      readOnly: true,
      inputSchema: z.object({
        appId: z.string().trim().min(1).max(40),
        tabId: z.string().trim().min(1).max(64).optional(),
      }).strict(),
      execute: (input) => this.previewApp(input.appId, input.tabId),
    }

    return [createTool, modifyTool, previewTool]
  }
}
