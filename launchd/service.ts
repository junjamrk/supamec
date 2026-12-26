import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const DEFAULT_LAUNCHD_LABEL = 'com.supamec.engine'

export interface LaunchdCommandResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export type LaunchdCommandRunner = (command: string, args: readonly string[]) => Promise<LaunchdCommandResult>

export interface LaunchdRenderOptions {
  readonly label?: string
  readonly repoRoot: string
  readonly stateDir: string
  readonly nodeBin?: string
  readonly entryScript?: string
  readonly pathEnv?: string
  /** Wrap execution with `/usr/bin/caffeinate -i` so macOS idle sleep never interrupts active work. */
  readonly keepAwake?: boolean
  /** Installed from a Core locked to observing: the service must stay locked too. */
  readonly observeOnly?: boolean
  readonly extraEnv?: Readonly<Record<string, string>>
}

export interface LaunchdInstallOptions extends LaunchdRenderOptions {
  readonly plistPath?: string
  readonly uid?: number
  readonly runner?: LaunchdCommandRunner
}

export interface LaunchdStatusResult {
  readonly label: string
  readonly plistPath: string
  readonly installed: boolean
  readonly loaded: boolean
  readonly keepAwake: boolean
  readonly detail?: string
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

async function defaultRunner(command: string, args: readonly string[]): Promise<LaunchdCommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync(command, [...args], { encoding: 'utf8', timeout: 15_000 })
    return { exitCode: 0, stdout, stderr }
  } catch (error) {
    const rec = error as { code?: number; stdout?: string; stderr?: string; message?: string }
    return {
      exitCode: typeof rec.code === 'number' ? rec.code : 1,
      stdout: rec.stdout ?? '',
      stderr: rec.stderr ?? rec.message ?? 'launchctl failed',
    }
  }
}

export function defaultLaunchAgentPath(label = DEFAULT_LAUNCHD_LABEL, home = homedir()): string {
  return join(home, 'Library', 'LaunchAgents', `${label}.plist`)
}

export function renderLaunchdPlist(options: LaunchdRenderOptions): string {
  const label = options.label?.trim() || DEFAULT_LAUNCHD_LABEL
  const repoRoot = resolve(options.repoRoot)
  const stateDir = resolve(options.stateDir)
  const nodeBin = resolve(options.nodeBin ?? process.execPath)
  const entryScript = resolve(options.entryScript ?? join(repoRoot, 'core', 'main.ts'))
  const pathEnv = options.pathEnv ?? [dirname(nodeBin), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':')

  const modeFlag = options.observeOnly ? '--observe-only' : '--observe-default'
  const programArgs = options.keepAwake
    ? ['/usr/bin/caffeinate', '-i', nodeBin, entryScript, modeFlag]
    : [nodeBin, entryScript, modeFlag]

  const envEntries: Record<string, string> = {
    MEC_STATE_DIR: stateDir,
    PATH: pathEnv,
    ...(options.extraEnv ?? {}),
  }

  const argsXml = programArgs.map(arg => `    <string>${escapeXml(arg)}</string>`).join('\n')
  const envXml = Object.entries(envEntries)
    .map(([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`)
    .join('\n')

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    argsXml,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(repoRoot)}</string>`,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>ProcessType</key>',
    '  <string>Background</string>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(join(stateDir, 'logs', 'engine.stdout.log'))}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(join(stateDir, 'logs', 'engine.stderr.log'))}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    envXml,
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

/**
 * Programmatically install & bootstrap the macOS LaunchAgent (`~/Library/LaunchAgents/com.supamec.engine.plist`).
 */
export async function installLaunchAgent(options: LaunchdInstallOptions): Promise<LaunchdStatusResult> {
  const label = options.label?.trim() || DEFAULT_LAUNCHD_LABEL
  const plistPath = resolve(options.plistPath ?? defaultLaunchAgentPath(label))
  const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 501)
  const runner = options.runner ?? defaultRunner
  const content = renderLaunchdPlist({ ...options, label })

  mkdirSync(dirname(plistPath), { recursive: true })
  mkdirSync(join(resolve(options.stateDir), 'logs'), { recursive: true })
  writeFileSync(plistPath, content, { encoding: 'utf8', mode: 0o644 })

  const domain = `gui/${uid}`
  // Bootout any prior registration cleanly before bootstrap.
  await runner('launchctl', ['bootout', `${domain}/${label}`]).catch(() => undefined)
  const boot = await runner('launchctl', ['bootstrap', domain, plistPath])
  const loaded = boot.exitCode === 0
  return {
    label,
    plistPath,
    installed: true,
    loaded,
    keepAwake: Boolean(options.keepAwake),
    ...(boot.stderr.trim() ? { detail: boot.stderr.trim() } : {}),
  }
}

export async function uninstallLaunchAgent(options: {
  readonly label?: string
  readonly plistPath?: string
  readonly uid?: number
  readonly runner?: LaunchdCommandRunner
} = {}): Promise<LaunchdStatusResult> {
  const label = options.label?.trim() || DEFAULT_LAUNCHD_LABEL
  const plistPath = resolve(options.plistPath ?? defaultLaunchAgentPath(label))
  const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 501)
  const runner = options.runner ?? defaultRunner
  const domain = `gui/${uid}`

  const out = await runner('launchctl', ['bootout', `${domain}/${label}`])
  if (existsSync(plistPath)) {
    rmSync(plistPath, { force: true })
  }
  // Verify actual launchd loaded state truthfully instead of blindly claiming loaded: false.
  const probe = await runner('launchctl', ['print', `${domain}/${label}`])
  const stillLoaded = probe.exitCode === 0
  const detailParts = [
    out.exitCode !== 0 && out.stderr.trim() ? `bootout(${out.exitCode}): ${out.stderr.trim()}` : '',
    stillLoaded ? 'service still loaded in launchd after bootout' : '',
  ].filter(Boolean)
  return {
    label,
    plistPath,
    installed: existsSync(plistPath),
    loaded: stillLoaded,
    keepAwake: false,
    ...(detailParts.length ? { detail: detailParts.join('; ') } : {}),
  }
}

export async function getLaunchAgentStatus(options: {
  readonly label?: string
  readonly plistPath?: string
  readonly uid?: number
  readonly runner?: LaunchdCommandRunner
} = {}): Promise<LaunchdStatusResult> {
  const label = options.label?.trim() || DEFAULT_LAUNCHD_LABEL
  const plistPath = resolve(options.plistPath ?? defaultLaunchAgentPath(label))
  const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 501)
  const runner = options.runner ?? defaultRunner
  const installed = existsSync(plistPath)
  const keepAwake = installed
    ? readFileSync(plistPath, 'utf8').includes('/usr/bin/caffeinate')
    : false
  const probe = await runner('launchctl', ['print', `gui/${uid}/${label}`])
  return {
    label,
    plistPath,
    installed,
    loaded: probe.exitCode === 0,
    keepAwake,
    ...(probe.exitCode !== 0 && probe.stderr.trim() ? { detail: probe.stderr.trim() } : {}),
  }
}
