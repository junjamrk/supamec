import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { chmod, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { z } from 'zod'
import {
  fetchWithInstallProxy,
  owned,
  privateDir,
  quoted,
  resolveInstallProxyEnv,
  resolveNpmRegistry,
  type InstallProgramOptions,
} from './install.ts'
import type { ProgramEntry } from './catalog.ts'

export const ACP_REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json'

const run = promisify(execFile)

const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u
const BLOCKED_REGISTRY_ENV_KEYS: readonly string[] = Object.freeze([
  'CODEX_PATH', 'CLAUDE_CODE_EXECUTABLE', 'PI_ACP_PI_COMMAND',
  'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'SHELL', 'USER', 'LOGNAME',
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR',
  'NO_PROXY', 'NODE_USE_ENV_PROXY', 'ENV', 'BASH_ENV', 'ZDOTDIR',
  'PYTHONPATH', 'PYTHONHOME', 'RUBYOPT', 'PERL5OPT', 'IFS',
])
const BLOCKED_REGISTRY_ENV_PREFIXES: readonly string[] = Object.freeze([
  'SUPAMEC_', 'MEC_', 'DYLD_', 'LD_', 'XDG_', 'GIT_', 'NPM_CONFIG_', 'ANTHROPIC_', 'OPENAI_',
])

/**
 * Strips dangerous loader, sandbox-bypass, path, proxy, and SupaMec-internal env keys
 * from third-party ACP Registry manifests (both at install time and at load time).
 */
export function sanitizeRegistryEnv(
  raw: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!raw) return undefined
  const clean: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!SAFE_ENV_KEY_RE.test(key)) continue
    if (typeof value !== 'string' || value.length > 2048 || /[\0\r\n]/u.test(value)) continue
    const upper = key.toUpperCase()
    if (BLOCKED_REGISTRY_ENV_KEYS.includes(upper)) continue
    if (BLOCKED_REGISTRY_ENV_PREFIXES.some(prefix => upper.startsWith(prefix))) continue
    if (upper.endsWith('_PROXY')) continue
    clean[key] = value
  }
  return Object.keys(clean).length > 0 ? clean : undefined
}

const safeId = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u)

function normalizeSafeRelPath(raw: string): string | null {
  const cleaned = raw.replace(/^\.\//u, '')
  if (!cleaned || cleaned.length > 240 || !/^[A-Za-z0-9._/-]+$/u.test(cleaned)) return null
  if (cleaned.startsWith('/') || cleaned.endsWith('/')) return null
  const segments = cleaned.split('/')
  if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) return null
  return cleaned
}

const safeRelativePath = z.string().min(1).max(240).transform((p, ctx) => {
  const normalized = normalizeSafeRelPath(p)
  if (!normalized) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Expected safe relative executable path matching ^[A-Za-z0-9._/-]+$' })
    return z.NEVER
  }
  return normalized
})

const safeArchiveUrl = z.string().url().refine(raw => {
  const u = URL.parse(raw)
  if (!u || u.username || u.password) return false
  return u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))
}, 'Expected HTTPS or loopback archive URL')

const binaryTargetSchema = z.object({
  archive: safeArchiveUrl,
  cmd: safeRelativePath,
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/iu).optional(),
  sha512: z.string().regex(/^[a-f0-9]{128}$/iu).optional(),
}).refine(
  target => Boolean(target.sha256 || target.sha512),
  'Binary distribution requires a sha256 or sha512 integrity digest',
)

const npxDistributionSchema = z.object({
  package: z.string().min(1).max(214).regex(/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+(?:@[^\s]+)?$/iu),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  bin: z.string().min(1).max(120).optional(),
})

const uvxDistributionSchema = z.object({
  package: z.string().min(1).max(214),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
})

export const acpRegistryAgentSchema = z.object({
  id: safeId,
  name: z.string().trim().min(1).max(120),
  version: z.string().trim().min(1).max(64),
  description: z.string().trim().max(500).default(''),
  repository: z.string().url().optional(),
  homepage: z.string().url().optional(),
  distribution: z.object({
    npx: npxDistributionSchema.optional(),
    uvx: uvxDistributionSchema.optional(),
    binary: z.record(z.string(), binaryTargetSchema).optional(),
  }).refine(d => Boolean(d.npx || d.uvx || (d.binary && Object.keys(d.binary).length > 0)), 'At least one distribution channel required'),
})

export const acpRegistryCatalogSchema = z.object({
  version: z.string().optional(),
  agents: z.array(acpRegistryAgentSchema),
})

export type AcpRegistryAgent = z.infer<typeof acpRegistryAgentSchema>
export type AcpRegistryCatalog = z.infer<typeof acpRegistryCatalogSchema>

interface InstalledRegistryRecord {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly homepage: string
  readonly command: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string>>
}

const installedRecordSchema = z.object({
  id: safeId,
  name: z.string().min(1),
  version: z.string().min(1),
  homepage: z.string().url(),
  command: z.string().min(1),
  args: z.array(z.string()),
  env: z.record(z.string(), z.string()).optional(),
})

function platformBinaryKey(): string {
  const os = process.platform === 'darwin' ? 'darwin' : process.platform === 'linux' ? 'linux' : 'windows'
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
  return `${os}-${arch}`
}

export async function fetchAcpRegistryCatalog(opts: {
  readonly registryUrl?: string
  readonly proxyUrl?: string
  readonly env?: NodeJS.ProcessEnv
  readonly fetchFn?: typeof fetch
  readonly signal?: AbortSignal
} = {}): Promise<AcpRegistryCatalog> {
  const url = safeArchiveUrl.parse(opts.registryUrl ?? ACP_REGISTRY_URL)
  const timeout = AbortSignal.timeout(20_000)
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout
  const response = await fetchWithInstallProxy(
    url,
    { proxyUrl: opts.proxyUrl, env: opts.env, fetchFn: opts.fetchFn },
    { redirect: 'error', headers: { accept: 'application/json' }, signal },
  )
  if (!response.ok) throw new Error(`ACP registry fetch failed (${response.status})`)
  const raw: unknown = await response.json()
  const envelope = z.object({
    version: z.string().optional(),
    agents: z.array(z.unknown()),
  }).parse(raw)
  // Parse each catalog entry resiliently so one unsupported or future entry never breaks catalog discovery.
  const agents: AcpRegistryAgent[] = []
  for (const item of envelope.agents) {
    const parsed = acpRegistryAgentSchema.safeParse(item)
    if (parsed.success) agents.push(parsed.data)
  }
  return { ...(envelope.version ? { version: envelope.version } : {}), agents }
}

function splitNpmSpec(spec: string): { pkgName: string; version: string } {
  const at = spec.startsWith('@') ? spec.indexOf('@', 1) : spec.indexOf('@')
  if (at <= 0) return { pkgName: spec, version: 'latest' }
  return { pkgName: spec.slice(0, at), version: spec.slice(at + 1) || 'latest' }
}

function isContainedIn(realRoot: string, candidatePath: string): boolean {
  const realCandidate = realpathSync(candidatePath)
  return realCandidate === realRoot || realCandidate.startsWith(realRoot + sep)
}

function verifyExtractedTreeContained(extractDir: string): void {
  const realRoot = realpathSync(extractDir)
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      const stat = lstatSync(full)
      if (stat.isSymbolicLink()) {
        // Reject symlinks escaping the extraction root (zip-slip / tar-slip).
        if (!existsSync(full) || !isContainedIn(realRoot, full)) {
          throw new Error(`Archive contains symlink escaping extraction root: ${entry.name}`)
        }
        continue
      }
      if (!isContainedIn(realRoot, full)) {
        throw new Error(`Archive entry escapes extraction root: ${entry.name}`)
      }
      if (stat.isDirectory()) walk(full)
    }
  }
  walk(realRoot)
}

async function verifyArchiveEntriesSafe(archivePath: string, isZip: boolean): Promise<void> {
  const { stdout } = isZip
    ? await run('/usr/bin/unzip', ['-Z1', archivePath], { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 })
    : await run('/usr/bin/tar', ['-tzf', archivePath], { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 })
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const entry = rawLine.trim()
    if (!entry) continue
    if (entry.startsWith('/') || /[\0\r\n]/u.test(entry) || entry.split('/').some(seg => seg === '..')) {
      throw new Error(`Unsafe archive entry path rejected: ${entry.slice(0, 80)}`)
    }
  }
}

function resolveInstalledBinTarget(nodeModulesDir: string, pkgName: string, preferredBin?: string): { targetAbs: string; relFromPkg: string } {
  const pkgRoot = realpathSync(join(nodeModulesDir, pkgName))
  const pkgJsonPath = join(pkgRoot, 'package.json')
  if (!existsSync(pkgJsonPath)) throw new Error(`Installed package metadata missing: ${pkgName}`)
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { bin?: string | Record<string, string>; main?: string }
  let rel: string | undefined
  if (typeof pkgJson.bin === 'string') {
    rel = pkgJson.bin
  } else if (pkgJson.bin && typeof pkgJson.bin === 'object') {
    rel = (preferredBin && pkgJson.bin[preferredBin]) || Object.values(pkgJson.bin)[0]
  } else if (typeof pkgJson.main === 'string') {
    rel = pkgJson.main
  }
  const normalizedRel = rel ? normalizeSafeRelPath(rel) : null
  if (!normalizedRel) throw new Error(`Unsafe bin entry for package ${pkgName}`)
  const target = resolve(join(pkgRoot, normalizedRel))
  if (!existsSync(target) || !isContainedIn(pkgRoot, target)) {
    throw new Error(`Bin entry escapes package root: ${pkgName}`)
  }
  const realTarget = realpathSync(target)
  if (!lstatSync(realTarget).isFile()) throw new Error(`Bin entry is not a regular file: ${pkgName}`)
  return { targetAbs: realTarget, relFromPkg: normalizedRel }
}

/**
 * Installs an agent from the official ACP Registry (`npx` or `binary` distribution) into
 * `<stateDir>/programs/registry/<id>` with `--ignore-scripts`, mirror/proxy support,
 * mandatory archive integrity verification, symlink/path-traversal containment, and a
 * strictly single-quoted owner-only launcher script (A8).
 */
export async function installAcpRegistryAgent(
  stateDir: string,
  agent: AcpRegistryAgent,
  options: InstallProgramOptions & { readonly fetchFn?: typeof fetch } = {},
): Promise<InstalledRegistryRecord> {
  const validated = acpRegistryAgentSchema.parse(agent)
  const state = realpathSync(stateDir)
  const programsRoot = await privateDir(join(state, 'programs'))
  const registryRoot = await privateDir(join(programsRoot, 'registry'))
  const dest = join(registryRoot, validated.id)
  const tmp = await mkdtemp(join(registryRoot, `.install-${validated.id}-`))

  try {
    const binDir = await privateDir(join(tmp, 'bin'))
    const launcherPath = join(binDir, validated.id)
    let launchArgs: readonly string[] = []
    let launchEnv: Record<string, string> | undefined
    const platformKey = platformBinaryKey()
    const binarySpec = validated.distribution.binary?.[platformKey]

    if (binarySpec) {
      const archivePath = join(tmp, 'archive.bin')
      const res = await fetchWithInstallProxy(binarySpec.archive, options, {
        redirect: 'error',
        signal: AbortSignal.timeout(300_000),
      })
      if (!res.ok || !res.body) throw new Error(`Failed to download ACP binary archive (${res.status})`)
      const reader = res.body.getReader()
      async function* bounded() {
        let total = 0
        try {
          for (;;) {
            const next = await reader.read()
            if (next.done) return
            total += next.value.byteLength
            if (total > 256 * 1024 * 1024) throw new Error('ACP binary archive exceeds 256 MiB limit')
            yield next.value
          }
        } finally {
          await reader.cancel()
        }
      }
      await pipeline(bounded(), createWriteStream(archivePath, { flags: 'wx', mode: 0o600 }))
      const algo = binarySpec.sha512 ? 'sha512' : 'sha256'
      const expected = (binarySpec.sha512 ?? binarySpec.sha256)!.toLowerCase()
      const hash = createHash(algo)
      for await (const chunk of createReadStream(archivePath)) hash.update(chunk)
      if (hash.digest('hex').toLowerCase() !== expected) throw new Error('ACP binary archive checksum mismatch')

      const isZip = /\.zip$/iu.test(binarySpec.archive)
      await verifyArchiveEntriesSafe(archivePath, isZip)
      const extractDir = await privateDir(join(tmp, 'dist'))
      if (isZip) {
        await run('/usr/bin/unzip', ['-q', archivePath, '-d', extractDir], { cwd: extractDir, timeout: 60_000 })
      } else {
        await run('/usr/bin/tar', ['-xzf', archivePath, '-C', extractDir], { cwd: extractDir, timeout: 60_000 })
      }
      await rm(archivePath, { force: true })
      verifyExtractedTreeContained(extractDir)

      const resolvedBin = resolve(join(extractDir, binarySpec.cmd))
      const realExtractDir = realpathSync(extractDir)
      if (!existsSync(resolvedBin) || !isContainedIn(realExtractDir, resolvedBin)) {
        throw new Error(`Extracted ACP binary escapes root or is missing: ${binarySpec.cmd}`)
      }
      const realBin = realpathSync(resolvedBin)
      if (!lstatSync(realBin).isFile()) throw new Error(`Extracted ACP binary is not a file: ${binarySpec.cmd}`)
      await chmod(realBin, 0o700)
      const relFromBin = `../dist/${binarySpec.cmd}`
      const script = `#!/bin/sh\nexec "\${0%/*}/"${quoted(relFromBin)} "$@"\n`
      await writeFile(launcherPath, script, { mode: 0o700, flag: 'wx' })
      launchArgs = binarySpec.args
      launchEnv = sanitizeRegistryEnv(binarySpec.env)
    } else if (validated.distribution.npx) {
      const npx = validated.distribution.npx
      const { pkgName, version } = splitNpmSpec(npx.package)
      await writeFile(
        join(tmp, 'package.json'),
        JSON.stringify({ name: `supamec-acp-${validated.id}`, private: true, dependencies: { [pkgName]: version } }),
        { mode: 0o600 },
      )
      const node = process.execPath
      const npm = join(dirname(node), '../lib/node_modules/npm/bin/npm-cli.js')
      const installHome = await privateDir(join(tmp, '.install'))
      const registry = resolveNpmRegistry(options)
      const proxyEnv = resolveInstallProxyEnv(options)
      await run(
        node,
        [
          npm, 'install', '--ignore-scripts', '--no-bin-links', '--omit=dev', '--no-audit', '--no-fund',
          '--no-update-notifier', '--fetch-retries=1', '--loglevel=error', '--logs-max=0', '--registry', registry,
        ],
        {
          cwd: tmp,
          timeout: 300_000,
          killSignal: 'SIGKILL',
          maxBuffer: 262_144,
          env: {
            ...proxyEnv,
            HOME: installHome,
            TMPDIR: installHome,
            PATH: `${dirname(node)}:/usr/bin:/bin`,
            npm_config_userconfig: '/dev/null',
            npm_config_globalconfig: join(installHome, 'global.npmrc'),
            npm_config_registry: registry,
          },
        },
      )
      await rm(installHome, { recursive: true, force: true })
      const { targetAbs, relFromPkg } = resolveInstalledBinTarget(join(tmp, 'node_modules'), pkgName, npx.bin)
      const relFromBin = `../node_modules/${pkgName}/${relFromPkg}`
      const isJs = /\.(?:c|m)?js$/iu.test(relFromPkg)
      if (!isJs) await chmod(targetAbs, 0o700)
      const prefix = isJs ? `${quoted(process.execPath)} ` : ''
      const script = `#!/bin/sh\nexec ${prefix}"\${0%/*}/"${quoted(relFromBin)} "$@"\n`
      await writeFile(launcherPath, script, { mode: 0o700, flag: 'wx' })
      launchArgs = npx.args
      launchEnv = sanitizeRegistryEnv(npx.env)
    } else {
      throw new Error(`Unsupported ACP registry distribution for '${validated.id}' on ${platformKey}`)
    }

    const record: InstalledRegistryRecord = {
      id: validated.id,
      name: validated.name,
      version: validated.version,
      homepage: validated.homepage ?? validated.repository ?? ACP_REGISTRY_URL,
      command: join(dest, 'bin', validated.id),
      args: launchArgs,
      ...(launchEnv ? { env: launchEnv } : {}),
    }
    await writeFile(join(tmp, 'manifest.json'), JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
    if (existsSync(dest)) await rm(dest, { recursive: true, force: true })
    await rename(tmp, dest)
    return record
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

export function listInstalledRegistryEntries(stateDir: string | undefined): {
  entries: ProgramEntry[]
  commands: Record<string, string>
} {
  if (!stateDir) return { entries: [], commands: {} }
  const entries: ProgramEntry[] = []
  const commands: Record<string, string> = {}
  try {
    const registryRoot = join(realpathSync(stateDir), 'programs', 'registry')
    if (!existsSync(registryRoot) || !owned(registryRoot, 'dir')) return { entries, commands }
    for (const child of readdirSync(registryRoot, { withFileTypes: true })) {
      if (!child.isDirectory() || child.name.startsWith('.')) continue
      const root = join(registryRoot, child.name)
      const manifestPath = join(root, 'manifest.json')
      if (!owned(root, 'dir') || !existsSync(manifestPath) || !owned(manifestPath, 'file')) continue
      const parsed = installedRecordSchema.safeParse(JSON.parse(readFileSync(manifestPath, 'utf8')))
      if (!parsed.success) continue
      const rec = parsed.data
      const binPath = join(root, 'bin', rec.id)
      if (!existsSync(binPath) || !owned(binPath, 'file')) continue
      commands[rec.id] = binPath
      const sanitizedEnv = sanitizeRegistryEnv(rec.env)
      entries.push({
        id: rec.id,
        label: rec.name,
        detect: [rec.id],
        homepage: rec.homepage,
        versionArgs: ['--version'],
        acp: { kind: 'native', args: rec.args, ...(sanitizedEnv ? { env: sanitizedEnv } : {}) },
      })
    }
  } catch (err) {
    process.stderr.write(`[supamec] Failed to inspect ACP registry directory: ${err instanceof Error ? err.message : String(err)}\n`)
  }
  return { entries, commands }
}
