import { immutableSet } from '../sdk/collections.ts'
import { canonicalMecEnv, matchesOwnerCredential } from '../bootstrap/legacy-compat.ts'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

export const CODEX_DISABLE_SHADOW_MEMORY_FLAGS: readonly string[] = [
  '-c',
  'features.memories=false',
  '-c',
  'memories.generate_memories=false',
  '-c',
  'memories.use_memories=false',
]

export const CODEX_THREAD_MEMORY_MODE = 'disabled' as const

export const CLAUDE_DISABLE_AUTO_MEMORY_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
}

export interface ShadowMemoryPurgeReport {
  codexHomeDir: string
  dryRun: boolean
  mode: 'delete' | 'quarantine'
  quarantineDir?: string
  matchedPaths: string[]
  removedPaths: string[]
  quarantinedPaths: string[]
  errors: string[]
}

export interface MaterializedCodexHomeResult {
  codexHomeDir: string
  sourceCodexHomeDir: string
  linkedFiles: string[]
  configPath: string | null
  configIsSymlink: boolean
  configMode: number | null
  purgeReport: ShadowMemoryPurgeReport
}

export interface SanitizedRuntimeSpawnSpec {
  args: string[]
  env: Record<string, string>
}

const SHADOW_MEMORY_ENTRY_PATTERNS: readonly RegExp[] = [
  /^memories(?:_v\d+)?(?:_\d+)?\.sqlite(?:-shm|-wal|-journal)?$/i,
  /^memories_v\d+$/i,
  /^memories.*\.sqlite(?:-shm|-wal|-journal)?$/i,
]

export function isShadowMemoryEntryName(name: string): boolean {
  return SHADOW_MEMORY_ENTRY_PATTERNS.some((re) => re.test(name))
}

function updateTomlSection(
  toml: string,
  sectionName: string,
  assignments: ReadonlyArray<readonly [key: string, value: string]>,
): string {
  const lines = toml.length > 0 ? toml.replace(/\r\n/g, '\n').split('\n') : []
  const headerRe = new RegExp(`^\\s*\\[${sectionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]\\s*(?:#.*)?$`)
  const anySectionRe = /^\s*\[[^\]]+\]\s*(?:#.*)?$/

  let sectionStart = -1
  let sectionEnd = lines.length

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (sectionStart === -1) {
      if (headerRe.test(line)) {
        sectionStart = i
      }
    } else if (anySectionRe.test(line)) {
      sectionEnd = i
      break
    }
  }

  if (sectionStart === -1) {
    const trimmed = toml.trimEnd()
    const block = [`[${sectionName}]`, ...assignments.map(([k, v]) => `${k} = ${v}`)].join('\n')
    return trimmed.length > 0 ? `${trimmed}\n\n${block}\n` : `${block}\n`
  }

  const bodyLines = lines.slice(sectionStart + 1, sectionEnd)
  const seenKeys = new Set<string>()
  const updatedBody: string[] = []

  for (const line of bodyLines) {
    let replaced = false
    for (const [key, value] of assignments) {
      const keyRe = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`)
      if (keyRe.test(line)) {
        if (!seenKeys.has(key)) {
          updatedBody.push(`${key} = ${value}`)
          seenKeys.add(key)
        }
        replaced = true
        break
      }
    }
    if (!replaced) {
      updatedBody.push(line)
    }
  }

  for (const [key, value] of assignments) {
    if (!seenKeys.has(key)) {
      // Insert before trailing blank lines inside the section
      let insertAt = updatedBody.length
      while (insertAt > 0 && updatedBody[insertAt - 1]!.trim() === '') {
        insertAt--
      }
      updatedBody.splice(insertAt, 0, `${key} = ${value}`)
    }
  }

  const nextLines = [
    ...lines.slice(0, sectionStart + 1),
    ...updatedBody,
    ...lines.slice(sectionEnd),
  ]
  return `${nextLines.join('\n').replace(/\n+$/, '')}\n`
}

export function buildIsolatedCodexConfigToml(existingToml?: string): string {
  const base =
    existingToml && existingToml.trim().length > 0
      ? existingToml
      : '# Managed by SupaMec (isolated CODEX_HOME; ~/.codex/config.toml is never symlinked or modified)\n'

  const withFeatures = updateTomlSection(base, 'features', [['memories', 'false']])
  return updateTomlSection(withFeatures, 'memories', [
    ['generate_memories', 'false'],
    ['use_memories', 'false'],
  ])
}

export function ensureIsolatedCodexConfig(
  codexHomeDir: string,
  opts: { sourceCodexHomeDir?: string } = {},
): { configPath: string | null; configIsSymlink: boolean; configMode: number | null } {
  const resolvedHome = resolve(codexHomeDir)
  const resolvedSource = resolve(opts.sourceCodexHomeDir ?? join(homedir(), '.codex'))
  if (resolvedHome === resolvedSource) {
    return { configPath: null, configIsSymlink: false, configMode: null }
  }

  mkdirSync(resolvedHome, { recursive: true, mode: 0o700 })
  const configPath = join(resolvedHome, 'config.toml')

  let existingContent: string | undefined
  try {
    const st = lstatSync(configPath)
    if (st.isSymbolicLink()) {
      // Never inherit ~/.codex/config.toml via symlink (it enables shadow memories).
      unlinkSync(configPath)
    } else if (st.isFile()) {
      existingContent = readFileSync(configPath, 'utf8')
    }
  } catch {
    // config.toml does not exist yet
  }

  const content = buildIsolatedCodexConfigToml(existingContent)
  writeFileSync(configPath, content, { encoding: 'utf8', mode: 0o600 })
  chmodSync(configPath, 0o600)

  const stAfter = lstatSync(configPath)
  return {
    configPath,
    configIsSymlink: stAfter.isSymbolicLink(),
    configMode: stAfter.mode & 0o777,
  }
}

export function purgeShadowMemoryFiles(
  codexHomeDir: string,
  opts: {
    mode?: 'delete' | 'quarantine'
    quarantineDir?: string
    dryRun?: boolean
  } = {},
): ShadowMemoryPurgeReport {
  const resolvedHome = resolve(codexHomeDir)
  const mode = opts.mode ?? 'delete'
  const dryRun = opts.dryRun === true
  const quarantineDir =
    mode === 'quarantine'
      ? resolve(opts.quarantineDir ?? join(resolvedHome, '..', 'quarantine', 'codex-shadow-memory'))
      : undefined

  const matchedPaths: string[] = []
  const removedPaths: string[] = []
  const quarantinedPaths: string[] = []
  const errors: string[] = []

  if (!existsSync(resolvedHome)) {
    return {
      codexHomeDir: resolvedHome,
      dryRun,
      mode,
      ...(quarantineDir ? { quarantineDir } : {}),
      matchedPaths,
      removedPaths,
      quarantinedPaths,
      errors,
    }
  }

  let entries: string[]
  try {
    entries = readdirSync(resolvedHome)
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err))
    return {
      codexHomeDir: resolvedHome,
      dryRun,
      mode,
      ...(quarantineDir ? { quarantineDir } : {}),
      matchedPaths,
      removedPaths,
      quarantinedPaths,
      errors,
    }
  }

  for (const name of entries.sort()) {
    if (!isShadowMemoryEntryName(name)) continue
    const full = join(resolvedHome, name)
    matchedPaths.push(full)
    if (dryRun) continue

    try {
      if (mode === 'quarantine' && quarantineDir) {
        mkdirSync(quarantineDir, { recursive: true, mode: 0o700 })
        const dst = join(quarantineDir, `${Date.now()}-${basename(full)}`)
        try {
          renameSync(full, dst)
        } catch {
          cpSync(full, dst, { recursive: true })
          rmSync(full, { recursive: true, force: true })
        }
        quarantinedPaths.push(dst)
      } else {
        rmSync(full, { recursive: true, force: true })
        removedPaths.push(full)
      }
    } catch (err) {
      errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return {
    codexHomeDir: resolvedHome,
    dryRun,
    mode,
    ...(quarantineDir ? { quarantineDir } : {}),
    matchedPaths,
    removedPaths,
    quarantinedPaths,
    errors,
  }
}

export function materializeIsolatedCodexHome(opts: {
  stateDir?: string
  isolatedHomeDir?: string
  sourceCodexHomeDir?: string
  purgeShadowMemory?: boolean
  purgeMode?: 'delete' | 'quarantine'
  quarantineDir?: string
} = {}): MaterializedCodexHomeResult {
  const sourceCodexHomeDir = resolve(opts.sourceCodexHomeDir ?? join(homedir(), '.codex'))
  const codexHomeDir = resolve(
    opts.isolatedHomeDir ?? join(opts.stateDir ?? join(homedir(), '.mec'), 'codex-home'),
  )
  mkdirSync(codexHomeDir, { recursive: true, mode: 0o700 })
  mkdirSync(join(codexHomeDir, 'sessions'), { recursive: true, mode: 0o700 })

  const linkedFiles: string[] = []
  if (codexHomeDir !== sourceCodexHomeDir) {
    // Secretless architecture: never symlink host ~/.codex/auth.json into isolated CODEX_HOME;
    // unlink any legacy auth.json symlink so credentials flow strictly via EgressBroker proxy auth.
    const authDst = join(codexHomeDir, 'auth.json')
    try {
      const st = lstatSync(authDst)
      if (st.isSymbolicLink()) {
        unlinkSync(authDst)
      }
    } catch {
      // authDst does not exist
    }
  }

  const configResult = ensureIsolatedCodexConfig(codexHomeDir, { sourceCodexHomeDir })
  const purgeReport =
    opts.purgeShadowMemory === false
      ? {
          codexHomeDir,
          dryRun: true,
          mode: opts.purgeMode ?? 'delete',
          matchedPaths: [],
          removedPaths: [],
          quarantinedPaths: [],
          errors: [],
        }
      : purgeShadowMemoryFiles(codexHomeDir, {
          mode: opts.purgeMode ?? 'delete',
          ...(opts.quarantineDir ? { quarantineDir: opts.quarantineDir } : {}),
        })

  return {
    codexHomeDir,
    sourceCodexHomeDir,
    linkedFiles,
    configPath: configResult.configPath,
    configIsSymlink: configResult.configIsSymlink,
    configMode: configResult.configMode,
    purgeReport,
  }
}

export const SHADOW_MEMORY_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
]

const SHADOW_MEMORY_ALLOWED_KEYS = immutableSet<string>(SHADOW_MEMORY_ENV_ALLOWLIST)

const SHADOW_MEMORY_STRIPPED_KEY_PATTERNS: readonly RegExp[] = [
  /^MEC_CORE_TOKEN$/i,
  /^AIU_GATEWAY_/i,
  /^OPENAI_API_KEY$/i,
  /^ANTHROPIC_API_KEY$/i,
  /^SSH_AUTH_SOCK$/i,
  /^X_MEC_TOKEN$/i,
  /^MEC_API_TOKEN$/i,
  /^MEC_VAULT_/i,
  /^MEC_SECRET_/i,
  /^MEC_GATEWAY_/i,
  /^VAULT_/i,
  /^SUPERAGENT_VAULT_/i,
  /^KEYCHAIN_/i,
  /^TENANT_ACCESS_TOKEN$/i,
  /^USER_ACCESS_TOKEN$/i,
  /^APP_SECRET$/i,
  /^MEC_PRIVATE_BRAIN/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^AWS_/i,
  /^[A-Z0-9_]+_(?:SECRET|TOKEN|API_KEY|COOKIE|PASSWORD|CREDENTIAL)$/i,
]

const EXPLICIT_SCOPED_SESSION_TOKEN_KEYS = immutableSet<string>([
  'MEC_SESSION_TOKEN',
  'MEC_MCP_SESSION_TOKEN',
])

export function buildSanitizedEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  overrides: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> {
  const out: Record<string, string> = {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v !== 'string') continue
    if (!SHADOW_MEMORY_ALLOWED_KEYS.has(k)) continue
    if (SHADOW_MEMORY_STRIPPED_KEY_PATTERNS.some((re) => re.test(k))) continue
    if (/(?:^|[/\\])private-brain(?:[/\\]|$)/i.test(v)) continue
    out[k] = v
  }
  for (const [k, v] of Object.entries(canonicalMecEnv(overrides))) {
    if (v === undefined) {
      delete out[k]
    } else {
      const isScopedSessionToken =
        EXPLICIT_SCOPED_SESSION_TOKEN_KEYS.has(k.toUpperCase())
        && v.trim().length > 0
        && !matchesOwnerCredential(baseEnv, v.trim())
      if (!isScopedSessionToken && SHADOW_MEMORY_STRIPPED_KEY_PATTERNS.some((re) => re.test(k))) {
        continue
      }
      if (/(?:^|[/\\])private-brain(?:[/\\]|$)/i.test(v)) {
        continue
      }
      out[k] = v
    }
  }
  return out
}

export function buildSanitizedCodexSpawnSpec(opts: {
  codexHomeDir: string
  extraArgs?: readonly string[]
  extraEnv?: Readonly<Record<string, string | undefined>>
  baseEnv?: NodeJS.ProcessEnv
}): SanitizedRuntimeSpawnSpec {
  const args = [...CODEX_DISABLE_SHADOW_MEMORY_FLAGS, ...(opts.extraArgs ?? [])]
  const env = buildSanitizedEnv(opts.baseEnv, {
    ...opts.extraEnv,
    CODEX_HOME: resolve(opts.codexHomeDir),
  })
  return { args, env }
}

export function buildSanitizedClaudeSpawnSpec(opts: {
  extraArgs?: readonly string[]
  extraEnv?: Readonly<Record<string, string | undefined>>
  baseEnv?: NodeJS.ProcessEnv
} = {}): SanitizedRuntimeSpawnSpec {
  const extraArgs = [...(opts.extraArgs ?? [])]
  const hasAutoMemorySetting = extraArgs.some((arg) => arg.includes('autoMemoryEnabled'))
  const args = hasAutoMemorySetting
    ? extraArgs
    : ['--settings', '{"autoMemoryEnabled":false}', ...extraArgs]
  const env = buildSanitizedEnv(opts.baseEnv, {
    ...opts.extraEnv,
    ...CLAUDE_DISABLE_AUTO_MEMORY_ENV,
  })
  return { args, env }
}
