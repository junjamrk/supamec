import { execFile } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'

/**
 * Tailscale integration for remote access: `tailscale serve` publishes the local remote-access
 * listener as HTTPS on the owner's tailnet only. Funnel (public internet) is never used. Commands
 * run without a shell, with fixed arguments and a timeout.
 */

export interface CommandResult {
  code: number
  stdout: string
  stderr: string
}

export type CommandRunner = (file: string, args: readonly string[], timeoutMs: number) => Promise<CommandResult>

export interface TailscaleStatus {
  installed: boolean
  /** Signed in and connected to a tailnet. */
  running: boolean
  /** Machine name on the tailnet, e.g. `mac.tail1234.ts.net`. */
  dnsName: string | null
  /** The tailnet has HTTPS certificates enabled, which `tailscale serve` needs. */
  httpsEnabled: boolean
  error: string | null
}

const STATUS_TIMEOUT_MS = 5_000
const SERVE_TIMEOUT_MS = 20_000
const MAC_APP_CLI = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
const FALLBACK_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']

export const runCommand: CommandRunner = (file, args, timeoutMs) => new Promise(resolve => {
  execFile(file, [...args], { timeout: timeoutMs, maxBuffer: 1 << 20, windowsHide: true }, (error, stdout, stderr) => {
    const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0
    resolve({ code, stdout: String(stdout), stderr: String(stderr || (error && code !== 0 ? error.message : '')) })
  })
})

function executable(path: string): boolean {
  try { accessSync(path, constants.X_OK); return true } catch { return false }
}

/** The `tailscale` CLI: on PATH, Homebrew, or the macOS app bundle. */
export function locateTailscale(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = executable): string | null {
  const dirs = [...(env.PATH ?? '').split(delimiter).filter(Boolean), ...FALLBACK_DIRS]
  for (const dir of dirs) {
    const candidate = join(dir, 'tailscale')
    if (exists(candidate)) return candidate
  }
  return exists(MAC_APP_CLI) ? MAC_APP_CLI : null
}

function firstLine(text: string): string {
  return text.trim().split('\n').find(line => line.trim())?.trim().slice(0, 300) ?? ''
}

export function serveUrl(dnsName: string, httpsPort: number): string {
  return httpsPort === 443 ? `https://${dnsName}` : `https://${dnsName}:${httpsPort}`
}

export class Tailscale {
  private readonly run: CommandRunner
  private readonly locate: () => string | null

  constructor(opts: { run?: CommandRunner, locate?: () => string | null } = {}) {
    this.run = opts.run ?? runCommand
    this.locate = opts.locate ?? (() => locateTailscale())
  }

  async status(): Promise<TailscaleStatus> {
    const bin = this.locate()
    if (!bin) return { installed: false, running: false, dnsName: null, httpsEnabled: false, error: null }
    const result = await this.run(bin, ['status', '--json'], STATUS_TIMEOUT_MS)
    let parsed: { BackendState?: unknown, Self?: { DNSName?: unknown }, CertDomains?: unknown } = {}
    try { parsed = JSON.parse(result.stdout) as typeof parsed } catch { /* not running prints text */ }
    const running = parsed.BackendState === 'Running'
    const dns = typeof parsed.Self?.DNSName === 'string' ? parsed.Self.DNSName.replace(/\.$/u, '') : ''
    return {
      installed: true,
      running,
      dnsName: running && dns ? dns : null,
      httpsEnabled: Array.isArray(parsed.CertDomains) && parsed.CertDomains.length > 0,
      error: running ? null : firstLine(result.stderr) || (typeof parsed.BackendState === 'string' ? `Tailscale is ${parsed.BackendState}` : 'Tailscale is not running'),
    }
  }

  /** Serves `http://127.0.0.1:<localPort>` as HTTPS on the tailnet at `httpsPort`. Tailnet only, never Funnel. */
  async serve(httpsPort: number, localPort: number): Promise<void> {
    const bin = this.require()
    const result = await this.run(bin, ['serve', '--bg', `--https=${httpsPort}`, `http://127.0.0.1:${localPort}`], SERVE_TIMEOUT_MS)
    if (result.code !== 0) throw new Error(firstLine(result.stderr) || firstLine(result.stdout) || `tailscale serve exited with ${result.code}`)
  }

  async unserve(httpsPort: number): Promise<void> {
    const bin = this.locate()
    if (!bin) return
    await this.run(bin, ['serve', `--https=${httpsPort}`, 'off'], SERVE_TIMEOUT_MS)
  }

  private require(): string {
    const bin = this.locate()
    if (!bin) throw new Error('Tailscale is not installed')
    return bin
  }
}
