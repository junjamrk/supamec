import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, resolve } from 'node:path'
import { z } from 'zod'
import type {
  AppActionManifest,
  AppPermissionManifest,
  AppPublishAuditReport,
  AppTabManifest,
  DirectoryAppManifest,
} from '../contracts/plan-to-nine.ts'
import type { McpShapeTool } from '../chief/tools.ts'
import {
  DEFAULT_DENY_PERMISSIONS,
  DIRECTORY_APP_MANIFEST_FILE,
  DIRECTORY_APP_PROTOCOL,
  diffPermissions,
  normalizePermissions,
  validateAppDirectory,
  type PermissionGrowthDiff,
} from './directory-app-manifest.ts'
import { lintValidatedAppDirectory } from './app-publish-linter.ts'
import { bundleDirectoryAppTab } from './app-ui-bundler.ts'
import type { AppHostStorage, InstalledDirectoryAppRecord } from './app-storage.ts'

export const APP_SDK_DEVELOPER_GUIDE = `# SupaMec Directory App v2 SDK Guide (Zero npm install)

Directory layout (< 1 MiB total, NO node_modules, NO build step):
- app.json        — manifest ("protocol": "supamec.app.v2", "zeroNpmInstall": true)
- ui/index.html   — full-bleed right-pane UI (NO chat box inside the app)
- ui/*.mjs, *.css — pure browser ES modules; import { createAppSdk } from 'supamec/sdk'
- worker/index.mjs (optional) — runs inside isolated Seatbelt child process; exports start(sdk), onAction(actionId, args, sdk), stop(sdk)

Page-Side SDK (import { createAppSdk } from 'supamec/sdk'):
- await sdk.ready()
- sdk.data.subscribe(topic, (frame) => ...) / await sdk.data.latest(topic)
- sdk.storage.{get, set, list, delete}
- sdk.actions.invoke(actionId, args, { structuredAmount? })
- sdk.agent.{ask, decide}
- sdk.permissions.{get, request}
- sdk.sources.read(sourceId)
- sdk.ui.{selectTab, requestEdit}

Worker-Side SDK (start(sdk) / onAction(actionId, args, sdk)):
- sdk.data.publish(topic, payload) / sdk.data.subscribe(topic, cb)
- sdk.emitChange({ eventName, summary, status?, ref?, stateDelta? })  // writes to Chief Unified Inbox
- sdk.storage.{get, set, list, delete}
- sdk.sources.read(sourceId)
- sdk.actions.invoke(actionId, args)
- sdk.agent.{ask, decide}
- sdk.notify(title, body)
- sdk.fetch(url, init) // only approved permissions.egressDomains

Security Rules:
- Default-deny permissions: declare egressDomains, sourceIdsReadOnly, agent, notifications explicitly in app.json.
- Money actions ALWAYS ask the human and obey maxAmountPerAction / maxDailyAmount; trading defaults to paper_simulation.
- Never hardcode API keys or secrets; never import child_process / node:vm / eval.
`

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
  readonly storage: AppHostStorage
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
  readonly onRestoreAfterDiskRollback?: (appId: string) => void
  readonly onStagePendingPermissionGrowth?: (input: {
    readonly appId: string
    readonly stagedDir: string
    readonly manifest: DirectoryAppManifest
    readonly diff: PermissionGrowthDiff
  }) => Promise<void>
  readonly verifyIntegrity?: (install: InstalledDirectoryAppRecord) => void
  readonly getLatestData?: (appId: string) => unknown
  readonly getProcessState?: (appId: string) => string
}

export interface CreateAppInput {
  readonly id?: string
  readonly name: string
  readonly description?: string
  readonly prompt: string
  readonly tabs?: readonly { readonly id: string; readonly title: string; readonly icon?: string }[]
  readonly permissions?: Partial<AppPermissionManifest>
  readonly actions?: readonly AppActionManifest[]
  readonly files?: Readonly<Record<string, string>>
  readonly includeWorker?: boolean
}

export interface ModifyAppInput {
  readonly appId: string
  readonly prompt: string
  /** Map relative path -> file content, or `null` to remove a file cleanly. */
  readonly files?: Readonly<Record<string, string | null>>
  readonly approvePermissionGrowth?: boolean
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
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function slugifyAppId(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36)
  if (!slug || !/^[a-z]/.test(slug)) return `app-${slug || 'custom'}`
  return slug
}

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
export function atomicReplaceDirectory(sourceDir: string, destDir: string): void {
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

/** Pure helper generating a valid, HTML-escaped zero-npm starter file set for explicit template/test authoring. */
export function buildStarterAppFiles(input: CreateAppInput): Record<string, string> {
  const appId = input.id ? slugifyAppId(input.id) : slugifyAppId(input.name)
  const tabs: AppTabManifest[] = (input.tabs && input.tabs.length > 0
    ? input.tabs
    : [{ id: 'overview', title: input.name }]
  ).map((t, idx) => ({
    id: t.id,
    title: t.title,
    entryPath: idx === 0 ? 'ui/index.html' : `ui/${t.id}.html`,
    ...(t.icon ? { icon: t.icon } : {}),
    ...(idx === 0 ? { default: true } : {}),
  }))

  const permissions = normalizePermissions(input.permissions ?? DEFAULT_DENY_PERMISSIONS)
  const actions: AppActionManifest[] = input.actions && input.actions.length > 0
    ? [...input.actions]
    : [{
        id: 'save_note',
        title: 'Save Note',
        description: 'Save a structured entry into this app storage.',
        kind: 'local_state',
        defaultAutonomy: 'auto_undo',
        monetary: { risk: 'normal', involvesMoney: false, tradingMode: 'none' },
        inputJsonSchema: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' } }, required: ['title'] },
        exposeToChief: true,
      }]

  const includeWorker = input.includeWorker !== false
  const manifest: DirectoryAppManifest = {
    protocol: DIRECTORY_APP_PROTOCOL,
    id: appId,
    name: input.name,
    version: '1.0.0',
    author: 'Owner',
    description: (input.description ?? input.prompt).slice(0, 512),
    provenance: 'owner_authored',
    zeroNpmInstall: true,
    tabs,
    ...(includeWorker ? { workerEntryPath: 'worker/index.mjs' } : {}),
    sources: [],
    actions,
    permissions,
  }

  const safeName = escapeHtml(input.name)
  const safeDesc = escapeHtml((input.description ?? input.prompt).slice(0, 512))
  const files: Record<string, string> = {
    [DIRECTORY_APP_MANIFEST_FILE]: JSON.stringify(manifest, null, 2),
    'ui/styles.css': `
:root { color-scheme: light; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
body { margin: 0; padding: 24px; background: #FFF8F0; color: #18181B; }
header { display: flex; justify-content: space-between; align-items: center; border-bottom: 1.5px solid #18181B; padding-bottom: 12px; margin-bottom: 16px; }
h1 { margin: 0; font-size: 20px; letter-spacing: -0.02em; }
.card { background: #FFFFFF; border: 1.5px solid #18181B; border-radius: 10px; padding: 16px; margin-bottom: 14px; }
.muted { color: #52525B; font-size: 13px; }
pre { background: #F4EFE6; padding: 10px; border-radius: 6px; overflow: auto; font-size: 12px; }
`.trim(),
    'ui/app.mjs': `
import { createAppSdk } from 'supamec/sdk';

const sdk = createAppSdk({ appName: ${JSON.stringify(input.name)}, appVersion: '1.0.0' });
const liveEl = document.getElementById('live-feed');
const statusEl = document.getElementById('status');

sdk.ready().then(async (ctx) => {
  if (statusEl) statusEl.textContent = 'Connected · ' + (ctx.appId || ${JSON.stringify(appId)});
  const latest = await sdk.data.latest('updates');
  if (latest && liveEl) liveEl.textContent = JSON.stringify(latest, null, 2);
});

sdk.data.subscribe('updates', (frame) => {
  if (liveEl) liveEl.textContent = JSON.stringify(frame.payload, null, 2);
});
`.trim(),
  }

  for (const tab of tabs) {
    const safeTabTitle = escapeHtml(tab.title)
    files[tab.entryPath] = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeName} — ${safeTabTitle}</title>
  <link rel="stylesheet" href="./styles.css">
</head>
<body>
  <header>
    <h1>${safeName} · ${safeTabTitle}</h1>
    <span id="status" class="muted">Connecting...</span>
  </header>
  <section class="card">
    <p class="muted">${safeDesc}</p>
    <pre id="live-feed">Waiting for live data...</pre>
  </section>
  <script type="module" src="./app.mjs"></script>
</body>
</html>`
  }

  if (includeWorker) {
    files['worker/index.mjs'] = `
export async function start(sdk) {
  const existing = (await sdk.storage.get('items')) || [];
  sdk.data.publish('updates', {
    appId: sdk.appId,
    count: existing.length,
    items: existing,
    updatedAt: Date.now(),
  });
}

export async function onAction(actionId, args, sdk) {
  const items = (await sdk.storage.get('items')) || [];
  const entry = { id: String(Date.now()), actionId, ...args, createdAt: Date.now() };
  items.unshift(entry);
  await sdk.storage.set('items', items.slice(0, 100));
  sdk.data.publish('updates', { appId: sdk.appId, count: items.length, items: items.slice(0, 20), updatedAt: Date.now() });
  sdk.emitChange({
    eventName: 'action_' + actionId,
    summary: 'Executed ' + actionId + ': ' + JSON.stringify(args).slice(0, 140),
    status: 'progressed',
    stateDelta: entry,
  });
  return { ok: true, entry };
}
`.trim()
  }

  return files
}

export class AppBuilderService {
  private readonly deps: AppBuilderDeps

  constructor(deps: AppBuilderDeps) {
    this.deps = deps
  }

  async createApp(input: CreateAppInput): Promise<AppInlinePreviewPayload> {
    const hasExplicitFiles = Boolean(input.files && Object.keys(input.files).length > 0)
    if (!this.deps.codingAgentRunner && !hasExplicitFiles) {
      throw new Error('Coding agent runner is not configured on this host; supply explicit files or wire codingAgentRunner')
    }

    const appId = input.id ? slugifyAppId(input.id) : slugifyAppId(input.name)
    const runLocked = <T>(fn: () => Promise<T>) =>
      this.deps.withActivationLock ? this.deps.withActivationLock(appId, fn) : fn()

    return runLocked(async () => {
      const existing = this.deps.storage.getInstall(this.deps.owner, appId)
      if (existing?.provenance === 'signed_package') {
        throw new Error(`Refusing to overwrite store-installed signed package '${appId}' via create_app`)
      }

      const stagingDir = mkdtempSync(join(tmpdir(), `supamec-app-build-${appId}-`))
      try {
        if (hasExplicitFiles) {
          applySafeRelativeFiles(stagingDir, input.files!)
        }
        if (this.deps.codingAgentRunner) {
          await this.deps.codingAgentRunner({
            mode: 'create',
            appId,
            worktreeDir: stagingDir,
            prompt: input.prompt,
            sdkGuide: APP_SDK_DEVELOPER_GUIDE,
          })
        }

        const validated = validateAppDirectory(stagingDir)
        if (validated.manifest.id !== appId) {
          throw new Error(`Generated app manifest id '${validated.manifest.id}' does not match '${appId}'`)
        }
        const audit = lintValidatedAppDirectory(validated)
        if (!audit.passed) {
          const issues = [
            ...audit.embeddedSecretFindings,
            ...audit.undeclaredEgressFindings,
            ...audit.undeclaredPermissionFindings,
          ]
          throw new Error(`Generated app failed security lint: ${issues.join('; ')}`)
        }

        // Security (H5/H7): NEVER silently auto-approve permission growth when overwriting an existing app via create_app!
        if (existing) {
          const growth = diffPermissions(existing.approvedPermissions, validated.manifest.permissions)
          if (growth.grew) {
            throw new Error(
              `Refusing to auto-approve expanded permissions when overwriting existing app '${appId}' via create_app; use modify_app and owner approval`,
            )
          }
        }

        const destDir = resolve(this.deps.installedRootDir, appId)
        await withTransactionalDirectoryReplace(
          stagingDir,
          destDir,
          async (installedDir) => {
            await this.deps.onInstalledOrModified({
              appId,
              directoryPath: installedDir,
              manifest: { ...validated.manifest, provenance: 'owner_authored' },
              approvedPermissions: existing ? existing.approvedPermissions : validated.manifest.permissions,
              expectedSnapshotSha256: validated.snapshotSha256,
              deferRollbackWatch: true,
            })
          },
          { onRollback: () => { this.deps.onRestoreAfterDiskRollback?.(appId) } },
        )

        return this.previewApp(appId)
      } finally {
        rmSync(stagingDir, { recursive: true, force: true })
      }
    })
  }

  async modifyApp(input: ModifyAppInput): Promise<{
    readonly appId: string
    readonly revision: number
    readonly hotReloadApplied: boolean
    readonly permissionApprovalRequired: boolean
    readonly permissionDiff: PermissionGrowthDiff
    readonly preview: AppInlinePreviewPayload
  }> {
    const hasExplicitFiles = Boolean(input.files && Object.keys(input.files).length > 0)
    if (!this.deps.codingAgentRunner && !hasExplicitFiles) {
      throw new Error('Coding agent runner is not configured on this host; supply explicit files or wire codingAgentRunner')
    }

    const runLocked = <T>(fn: () => Promise<T>) =>
      this.deps.withActivationLock ? this.deps.withActivationLock(input.appId, fn) : fn()

    return runLocked(async () => {
      const existing = this.deps.storage.getInstall(this.deps.owner, input.appId)
      if (!existing) throw new Error(`Installed directory app not found: '${input.appId}'`)
      if (existing.provenance === 'signed_package') {
        throw new Error(`Store-installed signed package '${input.appId}' is immutable; update via signed package instead`)
      }

      const stagingDir = mkdtempSync(join(tmpdir(), `supamec-app-modify-${input.appId}-`))
      try {
        cpSync(existing.directoryPath, stagingDir, { recursive: true })
        if (hasExplicitFiles) {
          applySafeRelativeFiles(stagingDir, input.files!)
        }
        if (this.deps.codingAgentRunner) {
          await this.deps.codingAgentRunner({
            mode: 'modify',
            appId: input.appId,
            worktreeDir: stagingDir,
            prompt: input.prompt,
            sdkGuide: APP_SDK_DEVELOPER_GUIDE,
          })
        }

        const validated = validateAppDirectory(stagingDir)
        if (validated.manifest.id !== input.appId) {
          throw new Error(`Modified manifest id '${validated.manifest.id}' must stay '${input.appId}'`)
        }
        if (validated.snapshotSha256 === existing.snapshotSha256) {
          throw new Error(`No changes detected when modifying app '${input.appId}'`)
        }
        const audit = lintValidatedAppDirectory(validated)
        if (!audit.passed) {
          const issues = [
            ...audit.embeddedSecretFindings,
            ...audit.undeclaredEgressFindings,
            ...audit.undeclaredPermissionFindings,
          ]
          throw new Error(`Modified app failed security lint: ${issues.join('; ')}`)
        }

        const permissionDiff = diffPermissions(existing.approvedPermissions, validated.manifest.permissions)
        // NEVER overwrite live `destDir` on disk while unapproved permission growth is pending!
        if (permissionDiff.grew && !input.approvePermissionGrowth) {
          await this.deps.onStagePendingPermissionGrowth?.({
            appId: input.appId,
            stagedDir: stagingDir,
            manifest: validated.manifest,
            diff: permissionDiff,
          })
          return {
            appId: input.appId,
            revision: existing.revision,
            hotReloadApplied: false,
            permissionApprovalRequired: true,
            permissionDiff,
            preview: this.previewApp(input.appId),
          }
        }

        const reloadRes = await withTransactionalDirectoryReplace(
          stagingDir,
          existing.directoryPath,
          async (installedDir) =>
            this.deps.onInstalledOrModified({
              appId: input.appId,
              directoryPath: installedDir,
              manifest: validated.manifest,
              ...(input.approvePermissionGrowth ? { approvedPermissions: validated.manifest.permissions } : {}),
              expectedSnapshotSha256: validated.snapshotSha256,
              deferRollbackWatch: true,
            }),
          { onRollback: () => { this.deps.onRestoreAfterDiskRollback?.(input.appId) } },
        )

        const refreshed = this.deps.storage.getInstall(this.deps.owner, input.appId)!
        return {
          appId: input.appId,
          revision: refreshed.revision,
          hotReloadApplied: reloadRes.hotReloadApplied,
          permissionApprovalRequired: reloadRes.permissionApprovalRequired,
          permissionDiff,
          preview: this.previewApp(input.appId),
        }
      } finally {
        rmSync(stagingDir, { recursive: true, force: true })
      }
    })
  }

  previewApp(appId: string, tabId?: string): AppInlinePreviewPayload {
    const install = this.deps.storage.getInstall(this.deps.owner, appId)
    if (!install) throw new Error(`Directory app not found: '${appId}'`)
    this.deps.verifyIntegrity?.(install)
    const validated = validateAppDirectory(install.directoryPath)
    const audit = lintValidatedAppDirectory(validated)
    const bundled = bundleDirectoryAppTab(install.directoryPath, install.manifest, install.approvedPermissions, tabId)
    return {
      appId: install.appId,
      name: install.manifest.name,
      version: install.version,
      description: install.manifest.description,
      tabs: install.manifest.tabs,
      activeTabId: bundled.tabId,
      previewResource: bundled.resource,
      previewUrl: `/api/apps/v2/${encodeURIComponent(install.appId)}/surface?tab=${encodeURIComponent(bundled.tabId)}`,
      eventsUrl: `/api/apps/v2/${encodeURIComponent(install.appId)}/events`,
      previewHtml: bundled.html,
      csp: bundled.csp,
      snapshotSha256: install.snapshotSha256,
      revision: install.revision,
      processState: this.deps.getProcessState?.(install.appId) ?? 'idle_stopped',
      latestData: this.deps.getLatestData?.(install.appId) ?? {},
      permissions: install.approvedPermissions,
      audit,
      hotReloadActive: install.provenance === 'owner_authored',
    }
  }

  createChiefTools(): readonly McpShapeTool[] {
    const createTool: McpShapeTool<{
      id?: string; name: string; description?: string; prompt: string
      tabs?: Array<{ id: string; title: string; icon?: string }>
      files?: Record<string, string>; includeWorker?: boolean
    }> = {
      name: 'create_app',
      description: 'Create a zero-npm-install SupaMec directory app (`supamec.app.v2`), validate & security-lint it, install it for hot-reload, and return an inline live preview.',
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
      // Security (B4): Chief tool NEVER accepts approvePermissionGrowth; owner approves separately via grantId.
      execute: (input) => this.modifyApp({ ...input, approvePermissionGrowth: false }),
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
