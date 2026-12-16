import type { DatabaseSync } from 'node:sqlite'
import { RemoteDevices, type PairedDevice, type RemoteDevice } from './devices.ts'
import { RemoteGateway, type RemoteDispatch } from './gateway.ts'
import { mobileSite, type StaticSite } from './static-site.ts'
import { serveUrl, Tailscale, type TailscaleStatus } from './tailscale.ts'

/**
 * Remote access for the web and mobile clients. Off by default. When on, a second loopback listener
 * (see gateway.ts) is published on the owner's tailnet with `tailscale serve`; the owner listener on
 * 127.0.0.1 is untouched. The owner's on/off choice persists; the config value is only the default.
 */

export interface RemoteAccessConfig {
  enabled: boolean
  /** Loopback port of the remote listener, also used as the tailnet HTTPS port. */
  port: number
  /** Browser origins allowed to call the remote listener (web client). Empty means none. */
  allowedOrigins: readonly string[]
}

export const DEFAULT_REMOTE_ACCESS: RemoteAccessConfig = Object.freeze({ enabled: false, port: 8767, allowedOrigins: Object.freeze([]) })

export interface RemoteAccessStatus {
  enabled: boolean
  source: 'owner' | 'config'
  port: number
  listening: boolean
  serving: boolean
  url: string | null
  allowedOrigins: string[]
  tailscale: TailscaleStatus
  error: string | null
  devices: RemoteDevice[]
}

export interface RemotePairing extends PairedDevice {
  url: string | null
}

export class RemoteAccessUnavailable extends Error {}

export class RemoteAccessService {
  readonly devices: RemoteDevices
  private readonly config: RemoteAccessConfig
  private readonly tailscale: Tailscale
  private readonly gateway: RemoteGateway | null
  private readonly nowMs: () => number
  private serving: { url: string } | null = null
  private lastError: string | null = null
  private queue: Promise<unknown> = Promise.resolve()

  constructor(opts: {
    db: DatabaseSync
    owner: string
    config?: Partial<RemoteAccessConfig>
    /** The owner API token requests are forwarded with. Without one, remote access stays off. */
    ownerToken?: string
    dispatch: RemoteDispatch
    nowMs?: () => number
    tailscale?: Tailscale
    /** The mobile companion served without a token. Defaults to `clients/supamec-web` when it is installed. */
    site?: StaticSite | null
  }) {
    this.config = { ...DEFAULT_REMOTE_ACCESS, ...opts.config }
    this.nowMs = opts.nowMs ?? Date.now
    this.devices = new RemoteDevices(opts.db, opts.owner)
    this.tailscale = opts.tailscale ?? new Tailscale()
    this.gateway = opts.ownerToken
      ? new RemoteGateway({
        port: this.config.port,
        allowedOrigins: this.config.allowedOrigins,
        authenticate: (token, now, login) => this.devices.authenticate(token, now, login),
        ownerToken: opts.ownerToken,
        dispatch: opts.dispatch,
        nowMs: this.nowMs,
        site: opts.site === undefined ? mobileSite() : opts.site,
        selfOrigin: () => (this.serving ? new URL(this.serving.url).origin : null),
      })
      : null
  }

  get enabled(): boolean {
    return this.devices.enabledChoice() ?? this.config.enabled
  }

  /** Called once the owner listener is up. Failures are reported in status, never thrown. */
  start(): Promise<void> {
    return this.serial(async () => { if (this.enabled) await this.bringUp() })
  }

  setEnabled(enabled: boolean): Promise<RemoteAccessStatus> {
    return this.serial(async () => {
      this.devices.setEnabledChoice(enabled, this.nowMs())
      if (enabled) await this.bringUp()
      else await this.bringDown(true)
      return this.snapshot()
    })
  }

  status(): Promise<RemoteAccessStatus> {
    return this.serial(() => this.snapshot())
  }

  async pair(name: string): Promise<RemotePairing> {
    const paired = this.devices.pair(name, this.nowMs())
    return { ...paired, url: this.serving?.url ?? null }
  }

  revoke(deviceId: string): RemoteDevice | null {
    return this.devices.revoke(deviceId, this.nowMs())
  }

  /** Shutdown: stop listening and take the tailnet mapping down. The owner's choice is kept. */
  close(): Promise<void> {
    return this.serial(() => this.bringDown(Boolean(this.serving)))
  }

  private async bringUp(): Promise<void> {
    this.lastError = null
    if (!this.gateway) {
      this.lastError = 'Core has no owner token, so remote access cannot be turned on'
      return
    }
    let localPort: number
    try {
      localPort = await this.gateway.listen()
    } catch (error) {
      this.lastError = `Cannot listen on 127.0.0.1:${this.config.port}: ${(error as Error).message}`
      return
    }
    if (this.serving) return
    const ts = await this.tailscale.status().catch(error => ({ error: (error as Error).message } as Partial<TailscaleStatus>))
    if (!ts.installed) { this.lastError = ts.error ?? 'Tailscale is not installed'; return }
    if (!ts.running || !ts.dnsName) { this.lastError = ts.error ?? 'Tailscale is not signed in'; return }
    if (!ts.httpsEnabled) { this.lastError = 'HTTPS certificates are not enabled for this tailnet (Tailscale admin console → DNS → HTTPS)'; return }
    try {
      await this.tailscale.serve(this.config.port, localPort)
      this.serving = { url: serveUrl(ts.dnsName, this.config.port) }
    } catch (error) {
      this.lastError = `tailscale serve failed: ${(error as Error).message}`
    }
  }

  private async bringDown(unserve: boolean): Promise<void> {
    if (unserve) await this.tailscale.unserve(this.config.port).catch(() => undefined)
    this.serving = null
    await this.gateway?.close()
    this.lastError = null
  }

  private async snapshot(): Promise<RemoteAccessStatus> {
    const choice = this.devices.enabledChoice()
    const tailscale = await this.tailscale.status().catch(error => ({
      installed: false, running: false, dnsName: null, httpsEnabled: false, error: (error as Error).message,
    }))
    return {
      enabled: choice ?? this.config.enabled,
      source: choice === null ? 'config' : 'owner',
      port: this.config.port,
      listening: this.gateway?.listening ?? false,
      serving: Boolean(this.serving),
      url: this.serving?.url ?? null,
      allowedOrigins: [...this.config.allowedOrigins],
      tailscale,
      error: this.lastError,
      devices: this.devices.list(),
    }
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work)
    this.queue = next.catch(() => undefined)
    return next
  }
}
