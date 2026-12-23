import { execFile } from 'node:child_process'
import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs'
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import { programLaunch } from './launch.ts'
import { managedCommand } from './install.ts'
import { isProgramCommand } from '../acp-launch.ts'
import type { ProgramEntry } from './catalog.ts'

type Login = 'ready' | 'signed_out' | 'unknown'
type LoginCheck = Extract<ProgramEntry, { loginStatus: unknown }>['loginStatus']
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

function parseLogin(result: Result | undefined, format: LoginCheck['parse']): Login {
  if (!result || (result.code !== 0 && result.code !== 1)) return 'unknown'
  if (format === 'pi-models') {
    if (/^No models available\b/imu.test(result.stdout + '\n' + result.stderr)) return 'signed_out'
    return result.code === 0 && /^provider\s+model\s+context[^\n]*\n\S+\s+\S+\s+/imu.test(result.stdout) ? 'ready' : 'unknown'
  }
  if (format === 'exit-code') {
    if (result.code === 0) return 'ready'
    return /\bnot logged in\b/iu.test(result.stderr + '\n' + result.stdout) ? 'signed_out' : 'unknown'
  }
  try {
    const status = loginStatus.parse(JSON.parse(result.stdout))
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
  return {
    agentEnv: { PATH: env.PATH }, managed,
    available(command) {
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
