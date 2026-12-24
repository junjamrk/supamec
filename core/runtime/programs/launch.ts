import { spawn } from 'node:child_process'
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import type { AgentSpawnOptions, SpawnProcessFn } from '../acp-adapter/types.ts'

function resolved(path: string) {
  try { return realpathSync(path) } catch { return path }
}

interface ProtectedTarget {
  path: string
  folder: boolean
}

function uniqueHomes(homes: string | readonly (string | undefined)[]): string[] {
  const raw = typeof homes === 'string' ? [homes] : homes
  const seen = new Set<string>()
  for (const h of raw) {
    const trimmed = h?.trim()
    if (!trimmed) continue
    seen.add(trimmed)
    seen.add(resolved(trimmed))
  }
  return [...seen]
}

// 即使只查询登录状态，程序也可能在个人目录里建立备份。
// dotfiles 工具常把这些路径链接到别处，只禁字面路径会落空，所以连目标一起禁，
// 两个目录里一层内的链接也要跟到目标。
function settingsPaths(roots: readonly string[]): ProtectedTarget[] {
  const targets = new Map<string, boolean>()
  const add = (path: string, folder: boolean) => { targets.set(path, (targets.get(path) ?? false) || folder) }
  for (const root of roots) {
    for (const name of ['.claude', '.codex']) {
      const path = join(root, name)
      const real = resolved(path)
      add(path, true)
      add(real, true)
      try {
        for (const child of readdirSync(real, { withFileTypes: true })) {
          if (!child.isSymbolicLink()) continue
          const target = resolved(join(real, child.name))
          if (!target.startsWith(real + sep)) add(target, statSync(target, { throwIfNoEntry: false })?.isDirectory() ?? false)
        }
      } catch { /* 目录可能还不存在 */ }
    }
    const json = join(root, '.claude.json')
    add(json, false)
    add(resolved(json), false)
  }
  return [...targets].map(([path, folder]) => ({ path, folder }))
}

/**
 * Sensitive owner storage paths that external ACP processes must NEVER read or write:
 * `~/.mec/brains/private-brain`, `~/.mec/super-agent.sqlite*`, `~/.mec/vault.enc.json`,
 * `~/.mec/vault.master.key`, and `~/.ssh` (plus custom `stateDir` equivalents if provided).
 */
function readIsolatedPaths(homeRoots: readonly string[], extraStateDirs: readonly string[] = []): ProtectedTarget[] {
  const targets = new Map<string, boolean>()
  const add = (path: string, folder: boolean) => {
    targets.set(path, (targets.get(path) ?? false) || folder)
    const real = resolved(path)
    if (real !== path) targets.set(real, (targets.get(real) ?? false) || folder)
  }

  const stateRoots = new Set<string>()
  for (const homeRoot of homeRoots) {
    stateRoots.add(join(homeRoot, '.mec'))
    add(join(homeRoot, '.ssh'), true)
  }
  for (const dir of extraStateDirs) {
    if (dir.trim()) {
      stateRoots.add(dir.trim())
      stateRoots.add(resolved(dir.trim()))
    }
  }

  for (const stateDir of stateRoots) {
    add(join(stateDir, 'brains', 'private-brain'), true)
    add(join(stateDir, 'super-agent.sqlite'), false)
    add(join(stateDir, 'super-agent.sqlite-wal'), false)
    add(join(stateDir, 'super-agent.sqlite-shm'), false)
    add(join(stateDir, 'vault.enc.json'), false)
    add(join(stateDir, 'vault.master.key'), false)
    // With the owner's API token an agent could answer its own approvals.
    add(join(stateDir, 'api-token'), false)
  }

  return [...targets].map(([path, folder]) => ({ path, folder }))
}

function stateFolders(homeRoots: readonly string[], extraStateDirs: readonly string[]): string[] {
  const roots = [...homeRoots.map(home => join(home, '.mec')), ...extraStateDirs.map(dir => dir.trim()).filter(Boolean)]
  return [...new Set(roots.flatMap(dir => [dir, resolved(dir)]))]
}

/**
 * Core's state folder, except the folders the launch may write to and the programs installed there.
 * Metadata stays readable because resolving the working folder walks through its parents.
 */
function hiddenStateRule(stateRoots: readonly string[], writable: readonly string[], params: string[]): string {
  const subpaths = (prefix: string, paths: readonly string[]) => paths.map((path, index) => {
    params.push('-D', `${prefix}${index}=${path}`)
    return `(subpath (param "${prefix}${index}"))`
  }).join(' ')
  const programs = subpaths('P', stateRoots.map(root => join(root, 'programs')))
  const state = subpaths('S', stateRoots)
  return `(deny file-read-data (require-all (require-any ${state}) (require-not (require-any ${writable.join(' ')} ${programs}))))`
}

export interface AcpSeatbeltSpec {
  params: readonly string[]
  profile: string
}

/**
 * Builds the macOS Seatbelt profile for external ACP launches:
 * - Protects `~/.claude`, `~/.codex`, and `~/.claude.json` byte-for-byte against writes
 *   across BOTH real user `HOME`/`os.homedir()` and any isolated child `env.HOME`;
 * - Blocks reads and writes to `~/.mec/brains/private-brain`, `~/.mec/super-agent.sqlite*`,
 *   `~/.mec/vault.enc.json`, `~/.mec/vault.master.key`, and `~/.ssh`.
 *
 * `writableRoots` confines the launch: it writes nowhere else, and cannot ask another program to write for it.
 * `hideState` also hides Core's state folder outside those roots, for a launch that works on a single app project.
 */
export function buildAcpSeatbeltProfile(
  homes: string | readonly (string | undefined)[],
  extraStateDirs: readonly string[] = [],
  writableRoots?: readonly string[],
  hideState = false,
): AcpSeatbeltSpec {
  const allHomes = uniqueHomes(homes)
  const writeProtected = settingsPaths(allHomes)
  const readProtected = readIsolatedPaths(allHomes, extraStateDirs)

  const params: string[] = []
  const writeRules: string[] = []
  const readRules: string[] = []

  for (const [index, entry] of writeProtected.entries()) {
    const key = `W${index}`
    params.push('-D', `${key}=${entry.path}`)
    writeRules.push(`(${entry.folder ? 'subpath' : 'literal'} (param "${key}"))`)
  }
  for (const [index, entry] of readProtected.entries()) {
    const key = `R${index}`
    params.push('-D', `${key}=${entry.path}`)
    const matcher = `(${entry.folder ? 'subpath' : 'literal'} (param "${key}"))`
    readRules.push(matcher)
    writeRules.push(matcher)
  }

  const roots = [...new Set((writableRoots ?? []).map(resolved))].map((path, index) => {
    params.push('-D', `A${index}=${path}`)
    return `(subpath (param "A${index}"))`
  })

  // The last matching rule wins, so the protected paths below stay closed inside a writable root.
  const profileLines = [
    '(version 1)',
    '(allow default)',
    ...(writableRoots ? [
      '(deny file-write*)',
      `(allow file-write* ${roots.join(' ')} (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty")`
        + ' (literal "/dev/dtracehelper") (literal "/dev/ptmx") (regex #"^/dev/(ttys|fd/)"))',
      '(deny appleevent-send)',
      '(deny lsopen)',
      '(deny job-creation)',
    ] : []),
    ...(hideState ? [hiddenStateRule(stateFolders(allHomes, extraStateDirs), roots, params)] : []),
    ...(writeRules.length > 0 ? [`(deny file-write* ${writeRules.join(' ')})`] : []),
    ...(readRules.length > 0 ? [`(deny file-read* ${readRules.join(' ')})`] : []),
    '(deny file-read* (regex #"(/|^)\\.ssh(/|$)"))',
    '(deny file-write* (regex #"(/|^)\\.ssh(/|$)"))',
    '(deny file-read* (regex #"(/|^)private-brain(/|$)"))',
    '(deny file-read* (regex #"(/|^)(vault\\.enc\\.json|vault\\.master\\.key|super-agent\\.sqlite.*)$"))',
    '(deny file-write* (regex #"(/|^)private-brain(/|$)"))',
    '(deny file-write* (regex #"(/|^)(vault\\.enc\\.json|vault\\.master\\.key|super-agent\\.sqlite.*)$"))',
  ]
  return { params, profile: profileLines.join('\n') }
}

export function programLaunch(
  command: string,
  args: readonly string[],
  home = process.env.HOME,
  extraStateDirs: readonly string[] = process.env.MEC_STATE_DIR ? [process.env.MEC_STATE_DIR] : [],
  writableRoots?: readonly string[],
  hideState = false,
) {
  if (process.platform !== 'darwin') return { command, args }
  const protectedHomes = uniqueHomes([process.env.HOME, homedir(), home])
  if (protectedHomes.length === 0) return { command, args }
  const { params, profile } = buildAcpSeatbeltProfile(protectedHomes, extraStateDirs, writableRoots, hideState)
  return {
    command: '/usr/bin/sandbox-exec',
    args: [...params, '-p', profile, command, ...args],
  }
}

// 外部 ACP 子进程统一经 macOS Seatbelt 保护真实 HOME 与隔离 HOME 下的敏感凭据与私钥。
// 不再依据子进程环境变量（如 CODEX_PATH）决定豁免，防止第三方或注册表 env 绕过沙盒（Blocker #1）。
export const spawnWithProtectedSettings: SpawnProcessFn = (command, args, options) => spawnProtected(command, args, options)

/** For agents without a sandbox of their own that Core can rely on: they write only inside `writableRoots`. */
export function spawnConfinedTo(writableRoots: readonly string[]): SpawnProcessFn {
  return (command, args, options) => spawnProtected(command, args, options, writableRoots)
}

function spawnProtected(
  command: string, args: readonly string[], options: AgentSpawnOptions, writableRoots?: readonly string[],
) {
  const extraStateDirs = [
    ...(options.env?.MEC_STATE_DIR ? [options.env.MEC_STATE_DIR] : []),
    ...(process.env.MEC_STATE_DIR ? [process.env.MEC_STATE_DIR] : []),
  ]
  const { confineTo } = options
  const roots = confineTo || writableRoots ? [...(writableRoots ?? []), ...(confineTo ?? [])] : undefined
  const launch = programLaunch(command, args, options.env?.HOME, extraStateDirs, roots, Boolean(confineTo))
  return spawn(launch.command, launch.args, options)
}

// 仅限内置 Codex 订阅适配器（programs.ts 中 id === 'codex' 的官方条目）专用：
// Codex 订阅版自带内层沙盒，macOS 拒绝嵌套（Q88 复用本人登录目录）。
// API-key 注入模式（SUPAMEC_KEY_INJECTED_AGENT=1）及所有其他/注册表适配器必须走 spawnWithProtectedSettings。
export const spawnCodexSubscription: SpawnProcessFn = (command, args, options) => {
  if (options.env?.SUPAMEC_KEY_INJECTED_AGENT === '1') {
    return spawnWithProtectedSettings(command, args, options)
  }
  return spawn(command, args, options)
}
