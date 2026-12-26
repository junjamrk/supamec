import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, resolve } from 'node:path'
import { z } from 'zod'
import type { AppPermissionManifest, AppTabManifest, DirectoryAppManifest } from './directory-app-manifest.ts'
import type { AppPublishAuditReport } from '../proactivity/scheduler/decision-log.ts'
import type { McpShapeTool } from '../chief/tools.ts'
import { AppBuilds, type AppBuild, type AppCodingAgentRunner } from './app-builds.ts'
import { lintValidatedAppDirectory, summarizeManifestPermissions, type AppPublishLintDetails } from './app-publish-linter.ts'
import { APP_SDK_DEVELOPER_GUIDE, appIdFor, buildStarterAppFiles } from './app-scaffold.ts'
import { diffGrant, growthReason } from './app-grants.ts'
import type { AppHostStorage, AppPermissionRequestRecord, InstalledDirectoryAppRecord } from './app-storage.ts'
import { bundleDirectoryAppTab } from './app-ui-bundler.ts'
import {
  DEFAULT_DENY_PERMISSIONS,
  diffPermissions,
  validateAppDirectory,
  type PermissionGrowthDiff,
  type ValidatedAppDirectory,
} from './directory-app-manifest.ts'

export interface AppBuilderDeps {
  readonly owner: string
  readonly installedRootDir: string
  readonly buildsRootDir: string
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
  /** Called when a background build ends. `preview` is absent when it failed. */
  readonly onBuildFinished?: (build: AppBuild, preview?: AppPreviewRef) => void
  readonly verifyIntegrity?: (install: InstalledDirectoryAppRecord) => void
  readonly getLatestData?: (appId: string) => unknown
  readonly getProcessState?: (appId: string) => string
  readonly onError?: (context: string, error: unknown) => void
}

export interface CreateAppRequest {
  readonly id?: string
  readonly name: string
  readonly description?: string
  readonly prompt: string
  readonly tabs?: readonly { readonly id: string; readonly title: string; readonly icon?: string }[]
  readonly includeWorker?: boolean
}

/** `files` is the complete app. Without files a coding agent has to write it, through `startCreate`. */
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

/** Points at a preview. `previewUrl` answers with the page and with what is still waiting for the owner. */
export type AppPreviewRef = Pick<
  AppInlinePreviewPayload,
  'appId' | 'name' | 'description' | 'tabs' | 'snapshotSha256' | 'previewUrl'
> & { readonly buildId?: string; readonly grantId?: string }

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

/** Parses every module without running it. Resolves to the first error, or to nothing. */
function moduleSyntaxError(source: Buffer): Promise<string | undefined> {
  return new Promise(done => {
    const child = execFile(process.execPath, ['--input-type=module', '--check', '-'], { timeout: 10_000, env: {} }, (error, _out, stderr) => {
      done(error ? stderr.split('\n    at ')[0]!.replace(/\s+/gu, ' ').trim().slice(0, 400) || error.message : undefined)
    })
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(source)
  })
}

async function syntaxProblems(validated: ValidatedAppDirectory): Promise<string[]> {
  const found: string[] = []
  for (const file of validated.files) {
    if (!/\.m?js$/u.test(file.relativePath)) continue
    const error = await moduleSyntaxError(file.bytes)
    if (error) found.push(`${file.relativePath}: ${error}`)
  }
  return found
}

function previewRef({ appId, name, description, tabs, snapshotSha256, previewUrl }: AppInlinePreviewPayload, grantId?: string): AppPreviewRef {
  return { appId, name, description, tabs, snapshotSha256, previewUrl, ...(grantId && { grantId }) }
}

export class AppBuilderService {
  readonly builds: AppBuilds
  private readonly deps: AppBuilderDeps

  constructor(deps: AppBuilderDeps) {
    this.deps = deps
    this.builds = new AppBuilds({
      rootDir: deps.buildsRootDir, runner: deps.codingAgentRunner, nowMs: deps.nowMs, onError: deps.onError,
      onFinished: build => deps.onBuildFinished?.(build, build.state === 'failed'
        ? undefined
        : { ...previewRef(this.previewApp(build.appId, undefined, build.grantId), build.grantId), buildId: build.buildId }),
    })
  }

  close(): Promise<void> { return this.builds.close() }

  /** Installs or stages an app whose files are supplied complete. */
  async createApp(input: CreateAppInput): Promise<AppInlinePreviewPayload> {
    const { files } = input
    if (!files || Object.keys(files).length === 0) throw new Error('createApp needs the app files. Use startCreate to have an agent write them')
    const appId = appIdFor(input)
    return this.inStagingDir(async staging => {
      applySafeRelativeFiles(staging, files)
      await this.install(appId, staging)
      return this.previewApp(appId)
    })
  }

  /** Has a coding agent write the app. Returns at once; the build runs for minutes. */
  async startCreate(input: CreateAppRequest): Promise<AppBuild> {
    const appId = appIdFor(input)
    this.assertIdFree(appId)
    let scaffold = ''
    return this.builds.start({
      appId, name: input.name, mode: 'create', prompt: input.prompt,
      instructions: APP_SDK_DEVELOPER_GUIDE,
      brief: [
        `Build the app "${input.name}" in the current folder. Its id is "${appId}" and must not change.`,
        ...(input.description ? [`Description: ${input.description}`] : []),
        ...(input.tabs?.length ? [`Tabs: ${input.tabs.map(tab => tab.title).join(', ')}`] : []),
        'The folder holds a small working app. Turn it into what the owner asked for, and remove its placeholder text, note action and sample feed.',
        '', 'The owner asked for:', input.prompt,
      ].join('\n'),
      prepare: dir => {
        applySafeRelativeFiles(dir, buildStarterAppFiles({ ...input, id: appId }))
        scaffold = requireSound(dir, appId, 'owner_authored').snapshotSha256
      },
      check: (dir, said) => this.check(dir, appId, { provenance: 'owner_authored', snapshotSha256: scaffold }, said),
      finish: dir => this.install(appId, dir),
    })
  }

  /** Applies supplied files to an installed app: live at once, or staged when it asks for more than was approved. */
  async modifyApp(input: ModifyAppInput): Promise<ModifyAppResult> {
    const { appId, files } = input
    if (!files || Object.keys(files).length === 0) throw new Error('modifyApp needs changed files. Use startModify to have an agent write them')
    const base = this.modifiable(appId)
    return this.inStagingDir(async staging => {
      cpSync(base.dir, staging, { recursive: true })
      applySafeRelativeFiles(staging, files)
      return this.applyChange(appId, staging, base)
    })
  }

  /** Has a coding agent change an installed app. The running version stays as it is until the change is accepted. */
  async startModify(input: { readonly appId: string; readonly prompt: string }): Promise<AppBuild> {
    const { appId, prompt } = input
    const base = this.modifiable(appId)
    return this.builds.start({
      appId, name: base.name, mode: 'modify', prompt,
      instructions: APP_SDK_DEVELOPER_GUIDE,
      brief: [
        `Change the app "${base.name}" in the current folder. Its id is "${appId}" and must not change.`,
        'Read the existing files first. Keep what the owner did not ask to change, and raise "version" in app.json.',
        '', 'The owner asked for:', prompt,
      ].join('\n'),
      prepare: dir => cpSync(base.dir, dir, { recursive: true }),
      check: (dir, said) => this.check(dir, appId, base, said),
      finish: async dir => {
        const { permissionApprovalRequired, preview } = await this.applyChange(appId, dir, base)
        const grantId = preview.approval?.kind === 'update' ? preview.approval.grantId : null
        return { state: permissionApprovalRequired ? 'awaiting_approval' : 'installed', ...(grantId && { grantId }) }
      },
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
      throw new Error(`"${install.manifest.name}" was made by somebody else and installed as they released it, so it cannot be changed here. `
        + 'Its publisher can release a new version, which the owner then installs. '
        + 'Or build the owner an app of their own that does the same with their changes; that one can be changed at any time.')
    }
    const staged = this.pendingGrants(appId).find(grant => grant.stagedDir && existsSync(grant.stagedDir))
    const dir = staged?.stagedDir ?? install.directoryPath
    return {
      dir, name: install.manifest.name, provenance: install.provenance,
      installed: install.snapshotSha256, snapshotSha256: validateAppDirectory(dir).snapshotSha256,
    }
  }

  private async check(dir: string, appId: string, before: Pick<ChangeBase, 'provenance' | 'snapshotSha256'>, said: string): Promise<string[]> {
    const { validated, problems } = inspectProject(dir, appId, before.provenance)
    if (validated?.snapshotSha256 === before.snapshotSha256) {
      throw new Error(`The agent finished without changing anything${said ? `. It said: ${said.slice(0, 300)}` : ''}`)
    }
    return validated ? [...problems, ...await syntaxProblems(validated)] : problems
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
      const permissionDiff = diffGrant(existing, manifest)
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
          reason: growthReason(permissionDiff),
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
    const started = (build: AppBuild) => ({
      ok: true, buildId: build.buildId, appId: build.appId, state: build.state, agent: build.agent,
      note: 'The coding agent works for a few minutes. The result and its preview are posted into this conversation when it ends. Do not wait or poll. Only the owner can approve the app, on that card. An app that asks for no permissions needs no approval and is ready at once, so do not promise an approval step.',
    })
    const createTool: McpShapeTool<CreateAppRequest> = {
      name: 'create_app',
      description: 'Have the owner\'s coding agent build a SupaMec app from a description. Returns a build id at once. The finished app is posted into the conversation with a preview and the permissions it asks for, and the owner approves it there if it asks for any.',
      readOnly: false,
      inputSchema: z.object({
        id: z.string().min(1).max(40).optional().describe('Short lowercase id with hyphens, such as stock-watch'),
        name: z.string().trim().min(1).max(120),
        description: z.string().trim().max(512).optional(),
        prompt: z.string().trim().min(1).max(4000).describe('Everything the owner asked for, including data sources and what each tab shows'),
        tabs: z.array(z.object({ id: z.string().min(1), title: z.string().min(1), icon: z.string().optional() })).max(12).optional(),
      }).strict(),
      execute: async input => started(await this.startCreate(input)),
    }

    const modifyTool: McpShapeTool<{ appId: string; prompt: string }> = {
      name: 'modify_app',
      description: 'Have the owner\'s coding agent change an installed app the owner made. Returns a build id at once. A change that asks for no new permissions goes live when it is ready; otherwise the owner approves it in the conversation.',
      readOnly: false,
      inputSchema: z.object({
        appId: z.string().trim().min(1).max(40),
        prompt: z.string().trim().min(1).max(4000),
      }).strict(),
      execute: async input => started(await this.startModify(input)),
    }

    const previewTool: McpShapeTool<{ appId: string }> = {
      name: 'preview_app',
      description: 'Show an app: its tabs, what it waits for the owner to approve, and how its latest build went.',
      readOnly: true,
      inputSchema: z.object({ appId: z.string().trim().min(1).max(40) }).strict(),
      execute: ({ appId }) => {
        const build = this.builds.latestFor(appId)
        if (!this.deps.storage.getInstall(this.deps.owner, appId) && build) return { appId, name: build.name, build }
        const staged = this.pendingGrants(appId).find(grant => grant.stagedDir && existsSync(grant.stagedDir))
        const preview = this.previewApp(appId, undefined, staged?.grantId)
        return { ...previewRef(preview, staged?.grantId), approval: preview.approval, ...(build && { build }) }
      },
    }

    return [createTool, modifyTool, previewTool]
  }
}
