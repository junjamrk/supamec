import { execFile } from 'node:child_process'
import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs'
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import { programLaunch } from './launch.ts'
import { managedCommand } from './install.ts'
import { isProgramCommand } from '../acp-launch.ts'
import type { LoginStatusCheck } from './catalog.ts'

type Login = 'ready' | 'signed_out' | 'unknown'
type LoginCheck = LoginStatusCheck
type Env = Readonly<Record<string, string>>

export interface SearchPath {
  agentEnv: Readonly<{ PATH: string }>
  managed(name: string): string | undefined
  find(names: readonly string[], overrideKey: string): string | undefined
  available(command: string): boolean
  version(command: string, args: readonly string[], env?: Env): Promise<string | undefined>
  login(command: string, check: LoginCheck, env?: Env): Promise<Login>
}

interface Result {
  code: number
  stdout: string
  stderr: string
}

// Never return an Error from execFile: it carries the full command and the child's output.
function run(command: string, args: readonly string[], env: NodeJS.ProcessEnv, timeout = 5_000): Promise<Result | undefined> {
  return new Promise(done => {
    try {
      const launch = programLaunch(command, args, env.HOME)
      const child = execFile(launch.command, launch.args, {
        env, cwd: env.HOME, timeout, killSignal: 'SIGKILL', maxBuffer: 32 * 1024, encoding: 'utf8',
      }, (error, stdout, stderr) => {
        if (error && (error.killed || typeof error.code !== 'number')) return done(undefined)
        done({ code: Number(error?.code ?? 0), stdout, stderr })
      })
      child.stdin?.end()
    } catch {
      done(undefined)
    }
  })
}

function directories(path: string | undefined): string[] {
  return (path ?? '').split(delimiter).filter(dir => isAbsolute(dir) && !/[\0\r\n]/u.test(dir))
}

async function shellDirectories(env: NodeJS.ProcessEnv): Promise<string[]> {
  const shell = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh')
  if (!isAbsolute(shell) || !/^(?:bash|zsh|sh|fish|ksh)$/u.test(basename(shell))) return []
  const result = await run(shell, ['-ilc', 'printf "__MEC_PATH__%s__END__" "$PATH"'], env, 10_000)
  if (result?.code !== 0) return []
  return directories(/__MEC_PATH__([^\r\n]*?)__END__/u.exec(result.stdout)?.[1])
}

// Lookup order adapted from Orca c74814d9, src/shared/shell/command-resolution/system-cli-install-dirs.ts.
// MIT, Copyright (c) 2026 Lovecast Inc. See third_party/orca/LICENSE. Do not add these to process.env.PATH.
function installDirectories(home: string): string[] {
  const mac = process.platform === 'darwin'
  const linux = process.platform === 'linux'
  return [
    join(home, '.volta/bin'), join(home, '.asdf/shims'), join(home, '.local/share/mise/shims'), join(home, '.local/bin'),
    join(home, mac ? 'Library/pnpm' : '.local/share/pnpm'), join(home, '.yarn/bin'), join(home, '.bun/bin'),
    ...(mac ? ['/opt/homebrew/bin'] : []), '/usr/local/bin', ...(linux ? ['/snap/bin', '/home/linuxbrew/.linuxbrew/bin'] : []),
    '/nix/var/nix/profiles/default/bin', join(home, '.nix-profile/bin'), join(home, '.opencode/bin'),
    join(home, '.vite-plus/bin'), join(home, '.grok/bin'), join(home, '.minimax-code/bin'), ...(mac ? ['/opt/local/bin'] : []),
  ]
}

function temporary(path: string | undefined): string | undefined {
  if (!path || !isAbsolute(path)) return undefined
  const normalized = resolve(path)
  if (!/^\/(?:private\/)?(?:tmp|var\/(?:tmp|folders))\/.+/u.test(normalized)) return undefined
  try {
    const canonical = realpathSync(normalized)
    // macOS aliases /tmp and /var to /private. No other redirection is safe for fixtures.
    if (canonical === normalized || canonical === '/private' + normalized) return canonical
  } catch {
    // Missing fixture directories should behave exactly like an empty PATH.
  }
  return undefined
}

function isolatedDirectories(dirs: readonly string[]): string[] {
  const home = temporary(process.env.HOME)
  const state = temporary(process.env.MEC_STATE_DIR)
  if (!home || !state) return []
  const roots = [home, state]
  const shared = dirname(home)
  if (shared === dirname(state) && temporary(shared)) roots.push(join(shared, 'bin'))
  const tmp = temporary(process.env.TMPDIR)
  if (tmp && tmp.startsWith(shared + sep) && shared === dirname(state) && temporary(shared)) roots.push(tmp)
  return dirs.flatMap(dir => {
    const canonical = temporary(dir)
    if (!canonical || !roots.some(root => canonical === root || canonical.startsWith(root + sep))) return []
    return [canonical]
  })
}

function executable(path: string, isolated: boolean): boolean {
  if (!isAbsolute(path) || !isProgramCommand(path)) return false
  try {
    if (isolated && temporary(dirname(path)) !== dirname(path)) return false
    const file = isolated ? lstatSync(path) : statSync(path)
    if (!file.isFile() || (isolated && file.nlink !== 1)) return false
    accessSync(path, constants.X_OK)
    return isProgramCommand(realpathSync(path))
  } catch {
    return false
  }
}

const loginStatus = z.object({ loggedIn: z.boolean() })
const ANSI_ESCAPE_RE = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/gu
const USAGE_OR_CLI_ERROR_RE = /(?:^|\n)\s*(?:usage:|commands:|options:|unknown\s+(?:command|flag|option)|invalid\s+(?:flag|option)|error:\s+unknown)/iu
const POSITIVE_AGY_AUTH_RE = /(?:\b(?:signed\s+in|logged\s+in|authenticated|active\s+(?:account|session)|status\s*:\s*(?:active|logged\s*in|signed\s*in|authenticated)|account\s*:|email\s*:|user\s*:)\b|[^\s@]+@[^\s@]+\.[^\s@]+)/iu
const POSITIVE_OPENCODE_CRED_RE = /(?:\b(?:oauth|api(?:[-_\s]*key)?|token|bearer|keychain|authenticated|connected|active|configured)\b|^[a-z0-9._-]+\s+(?:oauth|api|key|token|env|configured|active)\b)/iu

function parseLogin(result: Result | undefined, format: LoginCheck['parse']): Login {
  if (!result || (result.code !== 0 && result.code !== 1)) return 'unknown'
  const stdout = result.stdout.replace(ANSI_ESCAPE_RE, '')
  const stderr = result.stderr.replace(ANSI_ESCAPE_RE, '')
  const combined = `${stdout}\n${stderr}`
  if (format === 'pi-models') {
    if (/^No models available\b/imu.test(combined)) return 'signed_out'
    return result.code === 0 && /^provider\s+model\s+context[^\n]*\n\S+\s+\S+\s+/imu.test(stdout) ? 'ready' : 'unknown'
  }
  if (format === 'exit-code') {
    if (result.code === 0) return 'ready'
    return /\bnot logged in\b/iu.test(combined) ? 'signed_out' : 'unknown'
  }
  const SIGNED_OUT_STATUS_RE = /^(?:signed[_ -]?out|logged[_ -]?out|unauthenticated|not[_ -]?(?:authenticated|logged[_ -]?in|signed[_ -]?in|configured|set)|inactive|none|missing|expired)$/iu
  const READY_STATUS_RE = /^(?:ready|active|authenticated|logged[_ -]?in|signed[_ -]?in|connected)$/iu
  const NO_ACCOUNT_VALUE_RE = /\b(?:active\s+account|account|user|email|session)\s*[:=]\s*(?:none|null|n\/a|empty|unset|not\s+(?:set|configured))\b/iu
  const NO_USER_LOGGED_IN_RE = /\bno\s+(?:user|account|profile|session)(?:\s+(?:is|currently)){0,2}\s+(?:logged\s+in|signed\s+in|authenticated)\b/iu
  if (format === 'agy-status') {
    if (USAGE_OR_CLI_ERROR_RE.test(combined)) return 'unknown'
    if (
      NO_USER_LOGGED_IN_RE.test(combined)
      || NO_ACCOUNT_VALUE_RE.test(combined)
      || /\b(?:not(?:\s+[a-z]+){0,2}\s+(?:logged\s+in|signed\s+in|authenticated)|signed\s+out|logged\s+out|unauthenticated|no(?:\s+[a-z]+){0,2}\s+(?:active\s+)?(?:session|account|credential)s?|login\s+required|(?:authenticated|logged\s+in|signed\s+in|status)\s*[:=]\s*(?:false|no|0|none|signed[_ -]?out|logged[_ -]?out|unauthenticated))\b/iu.test(combined)
    ) {
      return 'signed_out'
    }
    if (result.code === 1) return 'unknown'
    try {
      const json: unknown = JSON.parse(stdout)
      const parsed = loginStatus.safeParse(json)
      if (parsed.success) return parsed.data.loggedIn ? 'ready' : 'signed_out'
      const alt = z.object({ authenticated: z.boolean() }).safeParse(json)
      if (alt.success) return alt.data.authenticated ? 'ready' : 'signed_out'
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        const statusVal = (json as Record<string, unknown>).status
        if (typeof statusVal === 'string') {
          if (SIGNED_OUT_STATUS_RE.test(statusVal.trim())) return 'signed_out'
          if (READY_STATUS_RE.test(statusVal.trim())) return 'ready'
        }
      }
      return 'unknown'
    } catch { /* plain text output */ }
    return POSITIVE_AGY_AUTH_RE.test(stdout.trim()) ? 'ready' : 'unknown'
  }
  if (format === 'opencode-auth') {
    if (USAGE_OR_CLI_ERROR_RE.test(combined)) return 'unknown'
    if (
      NO_USER_LOGGED_IN_RE.test(combined)
      || NO_ACCOUNT_VALUE_RE.test(combined)
      || /\b(?:no(?:\s+[a-z]+){0,2}\s+(?:active\s+)?(?:credentials?|accounts?|sessions?|providers?)|0\s+credentials|not(?:\s+[a-z]+){0,2}\s+(?:logged\s+in|signed\s+in|authenticated)|signed\s+out|logged\s+out|unauthenticated|no\s+api\s+keys?\b|api\s*[-_\s]*keys?\s*(?:[:=]\s*)?(?:not\s+(?:set|configured)|missing|unset|empty|none|null|false)|none\s+configured|(?:authenticated|logged\s+in|signed\s+in|status)\s*[:=]\s*(?:false|no|0|none|signed[_ -]?out|logged[_ -]?out|unauthenticated))\b/iu.test(combined)
    ) {
      return 'signed_out'
    }
    if (result.code === 1) return 'unknown'
    const trimmed = stdout.trim()
    if (!trimmed) return 'unknown'
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        const json: unknown = JSON.parse(trimmed)
        const isSignedOutEntry = (entry: unknown): boolean => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
          const rec = entry as Record<string, unknown>
          if (rec.authenticated === false || rec.loggedIn === false || rec.configured === false) return true
          if (typeof rec.status === 'string' && SIGNED_OUT_STATUS_RE.test(rec.status.trim())) return true
          return false
        }
        const isActiveEntry = (entry: unknown, allowStringLeaf: boolean): boolean => {
          if (allowStringLeaf && typeof entry === 'string') return entry.trim().length > 0 && !SIGNED_OUT_STATUS_RE.test(entry.trim())
          if (Array.isArray(entry)) return entry.some(item => isActiveEntry(item, true))
          if (entry && typeof entry === 'object') {
            if (isSignedOutEntry(entry)) return false
            return Object.keys(entry as Record<string, unknown>).length > 0
          }
          return false
        }
        const hasCredentialEntries = (val: unknown, allowStringLeaf: boolean): boolean => {
          if (Array.isArray(val)) return val.some(item => isActiveEntry(item, true))
          if (val && typeof val === 'object') {
            return Object.values(val as Record<string, unknown>).some(entry => isActiveEntry(entry, allowStringLeaf))
          }
          return false
        }
        if (Array.isArray(json)) return hasCredentialEntries(json, true) ? 'ready' : 'signed_out'
        if (json && typeof json === 'object') {
          const obj = json as Record<string, unknown>
          if ('error' in obj && obj.error) return 'unknown'
          if (obj.authenticated === false || obj.loggedIn === false) return 'signed_out'
          if (typeof obj.status === 'string') {
            if (SIGNED_OUT_STATUS_RE.test(obj.status.trim())) return 'signed_out'
            if (READY_STATUS_RE.test(obj.status.trim())) return 'ready'
          }
          if (obj.authenticated === true || obj.loggedIn === true) return 'ready'
          if (typeof obj.count === 'number') return obj.count > 0 ? 'ready' : 'signed_out'
          if ('credentials' in obj) return hasCredentialEntries(obj.credentials, true) ? 'ready' : 'signed_out'
          if ('providers' in obj) return hasCredentialEntries(obj.providers, true) ? 'ready' : 'signed_out'
          return hasCredentialEntries(obj, false) ? 'ready' : 'signed_out'
        }
        return 'unknown'
      } catch {
        return 'unknown'
      }
    }
    const meaningfulLines = trimmed
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(line => line.length > 0 && !/^(?:[│┌┐└┘─┬┴┼●◆◇\s-]+|credentials|providers|auth\.json|~\/.+|env)$/iu.test(line))
    if (meaningfulLines.length === 0) return 'unknown'
    return meaningfulLines.some(line => POSITIVE_OPENCODE_CRED_RE.test(line)) ? 'ready' : 'unknown'
  }
  try {
    const status = loginStatus.parse(JSON.parse(stdout))
    if (!status.loggedIn) return 'signed_out'
    return result.code === 0 ? 'ready' : 'unknown'
  } catch {
    return 'unknown'
  }
}

interface SearchOptions {
  stateDir?: string
  isolated: boolean
  bundled: boolean
  overrides?: Record<string, string>
}

export async function searchPath(options: SearchOptions): Promise<SearchPath> {
  const isolated = options.isolated || process.env.MEC_NETWORK_DISABLED === '1'
  const { HOME, TMPDIR, LANG, LC_ALL, PATH } = process.env
  const env: NodeJS.ProcessEnv = { HOME, TMPDIR, LANG, LC_ALL, PATH, NO_COLOR: '1', NO_BROWSER: 'true' }
  const inherited = directories(PATH)
  const login = isolated || options.bundled ? [] : await shellDirectories(env)
  const childPath = isolated ? isolatedDirectories(inherited) : [...new Set([...inherited, ...login])]
  const lookup = [...new Set([...childPath, ...(isolated || !HOME ? [] : installDirectories(HOME))])]
  env.PATH = childPath.join(delimiter)
  const state = isolated ? temporary(options.stateDir) : options.stateDir
  const managed = (name: string) => {
    if (!state || (isolated && state !== temporary(process.env.MEC_STATE_DIR))) return
    const command = managedCommand(state, name)
    return command && executable(command, isolated) ? command : undefined
  }
  const registryManaged = (id: string) => {
    if (!state || (isolated && state !== temporary(process.env.MEC_STATE_DIR))) return undefined
    const candidate = options.overrides?.[id]
    if (!candidate) return undefined
    const registryRoot = join(realpathSync(state), 'programs', 'registry') + sep
    if (!candidate.startsWith(registryRoot)) return undefined
    return executable(candidate, isolated) ? candidate : undefined
  }
  return {
    agentEnv: { PATH: env.PATH }, managed,
    available(command) {
      if (state && command.startsWith(join(realpathSync(state), 'programs', 'registry') + sep)) {
        return executable(command, isolated)
      }
      if (state && command.startsWith(join(realpathSync(state), 'programs') + sep)) return managed(basename(command)) === command
      return (!isolated || lookup.includes(dirname(command))) && executable(command, isolated)
    },
    find(names, overrideKey) {
      for (const dir of lookup) {
        for (const name of names) {
          const command = join(dir, name)
          if (executable(command, isolated)) return command
        }
      }
      const fromRegistry = registryManaged(overrideKey)
      if (fromRegistry) return fromRegistry
      const custom = options.overrides?.[overrideKey]
      if (!isolated && custom && executable(custom, false)) return custom
      return managed(names[0] ?? '')
    },
    async version(command, args, extra) {
      const result = await run(command, args, { ...env, ...extra })
      if (result?.code !== 0) return undefined
      return /(?:^|\s)v?(\d{1,8}\.\d{1,8}\.\d{1,8})(?=\s|$|[-+])/u.exec(result.stdout + '\n' + result.stderr)?.[1]
    },
    async login(command, check, extra) {
      return parseLogin(await run(command, check.args, { ...env, ...extra }), check.parse)
    },
  }
}
