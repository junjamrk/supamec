import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, resolve } from 'node:path'
import { z } from 'zod'
import type { AppCodingAgentRunner } from '../extensions/app-builder.ts'
import { buildStarterAppFiles } from '../extensions/app-scaffold.ts'
import { lintValidatedAppDirectory } from '../extensions/app-publish-linter.ts'
import { AppHostStorage } from '../extensions/app-storage.ts'
import {
  DIRECTORY_APP_MANIFEST_FILE,
  validateAppDirectory,
} from '../extensions/directory-app-manifest.ts'
import type { DirectoryAppRuntime } from '../extensions/directory-app-runtime.ts'
import type { DirectoryAppLoaderPort } from '../extensions/scenario-loader-ports.ts'
import type { ModelPort } from '../ports.ts'
import type { Store } from '../storage/store.ts'

const generatedAppFileEntrySchema = z.object({
  path: z.string(),
  content: z.string(),
}).strict()

const generatedAppFilesSchema = z.object({
  files: z.array(generatedAppFileEntrySchema),
}).strict()

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function humanizeAppTitle(appId: string, prompt: string): string {
  const firstLine = prompt.split(/\r?\n/u)[0]?.trim() ?? ''
  if (firstLine.length > 0 && firstLine.length <= 40) return firstLine
  return appId
    .split(/[-_]+/u)
    .filter(Boolean)
    .map(part => part.slice(0, 1).toUpperCase() + part.slice(1))
    .join(' ') || 'Custom App'
}

function writeSafeRelativeFiles(
  rootDir: string,
  files: Readonly<Record<string, string>> | ReadonlyArray<{ readonly path: string; readonly content: string }>,
): void {
  const absRoot = resolve(rootDir)
  const entries: ReadonlyArray<readonly [string, string]> = Array.isArray(files)
    ? files.map(entry => [entry.path, entry.content] as const)
    : Object.entries(files as Readonly<Record<string, string>>)
  for (const [rawRel, content] of entries) {
    const rel = posix.normalize(rawRel.replaceAll('\\', '/')).replace(/^\/+/u, '')
    if (!rel || rel === '.' || rel.startsWith('.') || rel.startsWith('../') || rel.includes('/../') || rel.includes('node_modules')) {
      throw new Error(`Unsafe generated app file path: '${rawRel}'`)
    }
    const target = resolve(absRoot, rel)
    if (!target.startsWith(`${absRoot}/`)) {
      throw new Error(`Generated app file escaped worktree: '${rawRel}'`)
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    writeFileSync(target, content, 'utf8')
  }
}

function readExistingTextFiles(rootDir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const abs = join(dir, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        walk(abs, rel)
      } else if (entry.isFile() && statSync(abs).size <= 64 * 1024) {
        out[rel] = readFileSync(abs, 'utf8')
      }
    }
  }
  if (existsSync(rootDir)) walk(rootDir, '')
  return out
}

function applyDeterministicModification(worktreeDir: string, prompt: string): void {
  const manifestPath = join(worktreeDir, DIRECTORY_APP_MANIFEST_FILE)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
  const cleanPrompt = prompt.trim().slice(0, 240)
  const prevDesc = typeof manifest.description === 'string' ? manifest.description.trim() : ''
  const nextDesc = `${prevDesc ? `${prevDesc} · ` : ''}${cleanPrompt}`.slice(0, 512)
  manifest.description = nextDesc.length !== prevDesc.length ? nextDesc : `${cleanPrompt} (rev ${Date.now() % 10_000})`.slice(0, 512)
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')

  const indexPath = join(worktreeDir, 'ui', 'index.html')
  if (existsSync(indexPath)) {
    const html = readFileSync(indexPath, 'utf8')
    const noteBlock = `\n  <section class="card" data-app-revision-note="true"><p class="muted">${escapeHtml(cleanPrompt)}</p></section>\n`
    const updatedHtml = html.includes('</body>')
      ? html.replace('</body>', `${noteBlock}</body>`)
      : `${html}${noteBlock}`
    writeFileSync(indexPath, updatedHtml, 'utf8')
  }
}

export function createHostCodingAgentRunner(params: {
  readonly store: Store
  readonly owner: string
  readonly resolveModelPort: () => ModelPort | undefined
}): AppCodingAgentRunner {
  const { store, owner, resolveModelPort } = params
  return async ({ mode, appId, worktreeDir, prompt, sdkGuide }) => {
    const storage = new AppHostStorage(store.rawDb)
    const existing = storage.getInstall(owner, appId)

    if (mode === 'create') {
      // Preserve explicit caller-supplied `files` untouched.
      if (existsSync(join(worktreeDir, DIRECTORY_APP_MANIFEST_FILE))) return

      const modelPort = resolveModelPort()
      if (modelPort) {
        const trialDir = mkdtempSync(join(tmpdir(), `supamec-app-gen-${appId}-`))
        try {
          const generated = await modelPort.generate({
            purpose: 'chief',
            promptVersion: 'plan9-h5-app-builder-create-v1',
            sensitivity: 'normal',
            schemaName: 'DirectoryAppCreateFiles',
            output: generatedAppFilesSchema,
            instructions: [
              'Generate a complete zero-npm-install supamec.app.v2 directory application matching the SDK guide.',
              `The manifest app.json MUST set "protocol": "supamec.app.v2", "id": "${appId}", and "zeroNpmInstall": true.`,
              'Return relative files as an array of { "path", "content" } objects in "files".',
              'Include app.json, ui/index.html, ui/styles.css, ui/app.mjs (importing { createAppSdk } from "supamec/sdk"), and optional worker/index.mjs.',
              'Never include secrets, node_modules, eval, child_process, or undeclared network egress.',
            ].join(' '),
            context: JSON.stringify({ appId, prompt, sdkGuide }),
          })
          if (generated.files.length === 0) {
            throw new Error(`Model generated empty file list for '${appId}'`)
          }
          writeSafeRelativeFiles(trialDir, generated.files)
          const validated = validateAppDirectory(trialDir)
          if (validated.manifest.id !== appId) {
            throw new Error(`Generated app manifest id '${validated.manifest.id}' does not match '${appId}'`)
          }
          const lint = lintValidatedAppDirectory(validated)
          if (!lint.passed) {
            const issues = [
              ...lint.embeddedSecretFindings,
              ...lint.undeclaredEgressFindings,
              ...lint.undeclaredPermissionFindings,
            ]
            throw new Error(`Generated app failed security lint: ${issues.join('; ')}`)
          }
          cpSync(trialDir, worktreeDir, { recursive: true })
          return
        } finally {
          rmSync(trialDir, { recursive: true, force: true })
        }
      }

      if (existing) {
        throw new Error(
          `Refusing to overwrite existing installed app '${appId}' with starter template when no model is configured`,
        )
      }

      const starterFiles = buildStarterAppFiles({
        id: appId,
        name: humanizeAppTitle(appId, prompt),
        description: prompt,
        prompt,
        includeWorker: true,
      })
      writeSafeRelativeFiles(worktreeDir, starterFiles)
      return
    }

    // mode === 'modify': preserve explicit caller-supplied `files` if they already modified `worktreeDir`.
    try {
      const preValidated = validateAppDirectory(worktreeDir)
      if (existing && preValidated.snapshotSha256 !== existing.snapshotSha256) {
        return
      }
    } catch {
      // Explicit partial edit may rely on runner completion; proceed.
    }

    const modelPort = resolveModelPort()
    if (modelPort) {
      if (!existing) {
        throw new Error(`Cannot modify non-installed app '${appId}'`)
      }
      const trialDir = mkdtempSync(join(tmpdir(), `supamec-app-mod-${appId}-`))
      try {
        cpSync(worktreeDir, trialDir, { recursive: true })
        const existingFiles = readExistingTextFiles(trialDir)
        const generated = await modelPort.generate({
          purpose: 'chief',
          promptVersion: 'plan9-h5-app-builder-modify-v1',
          sensitivity: 'normal',
          schemaName: 'DirectoryAppModifyFiles',
          output: generatedAppFilesSchema,
          instructions: [
            'Update the existing supamec.app.v2 directory application files to fulfill the user modification prompt.',
            `Return changed/added relative files as an array of { "path", "content" } objects in "files". Keep app.json "id" strictly "${appId}" and keep permissions minimal.`,
            'Never introduce secrets, eval, child_process, or undeclared network egress.',
          ].join(' '),
          context: JSON.stringify({ appId, prompt, sdkGuide, existingFiles }),
        })
        if (generated.files.length === 0) {
          throw new Error(`Model returned no modified files for '${appId}'`)
        }
        writeSafeRelativeFiles(trialDir, generated.files)
        const validated = validateAppDirectory(trialDir)
        if (validated.manifest.id !== appId) {
          throw new Error(`Modified app manifest id '${validated.manifest.id}' does not match '${appId}'`)
        }
        const lint = lintValidatedAppDirectory(validated)
        if (!lint.passed) {
          const issues = [
            ...lint.embeddedSecretFindings,
            ...lint.undeclaredEgressFindings,
            ...lint.undeclaredPermissionFindings,
          ]
          throw new Error(`Modified app failed security lint: ${issues.join('; ')}`)
        }
        if (validated.snapshotSha256 === existing.snapshotSha256) {
          throw new Error(`Model output produced no changes to '${appId}'`)
        }
        cpSync(trialDir, worktreeDir, { recursive: true })
        return
      } finally {
        rmSync(trialDir, { recursive: true, force: true })
      }
    }

    applyDeterministicModification(worktreeDir, prompt)
  }
}

export function createLazyDirectoryAppLoaderPort(
  owner: string,
  getRuntime: () => DirectoryAppRuntime | undefined,
): DirectoryAppLoaderPort {
  const requireRuntime = (): DirectoryAppRuntime => {
    const rt = getRuntime()
    if (!rt) throw new Error('DirectoryAppRuntime is not initialized on this host')
    return rt
  }
  return {
    owner,
    verifyDirectoryApp: (sourceDir) => {
      const rt = getRuntime()
      if (rt) return rt.verifyDirectoryApp(sourceDir)
      const validated = validateAppDirectory(sourceDir)
      return {
        id: validated.manifest.id,
        name: validated.manifest.name,
        version: validated.manifest.version,
        snapshotSha256: validated.snapshotSha256,
        permissions: [],
      }
    },
    mountFromLoader: (input) => requireRuntime().mountFromLoader(input),
    unmountFromLoader: async (appId, disableInRuntime) => {
      const rt = getRuntime()
      if (rt) await rt.unmountFromLoader(appId, disableInRuntime)
    },
    getLoaderStatus: (appId) => getRuntime()?.getLoaderStatus(appId) ?? null,
    disableApp: (appId, reason) => requireRuntime().disableApp(appId, reason),
  }
}
