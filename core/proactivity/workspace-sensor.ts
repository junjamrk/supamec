import { randomUUID } from 'node:crypto'
import type { NormalizedApiPresenceSnapshot } from '../api/schemas.ts'
import type { HookBus } from '../hooks/bus.ts'

export interface ActiveWorkspaceSnapshot {
  owner: string
  frontApp: string
  allowedForWorkspaceContext: boolean
  activeRepoPath: string | null
  gitBranch: string | null
  sanitizedWindowTitle: string | null
  updatedAt: number
}

export interface WindowCaptureResponsePayload {
  requestId: string
  ok: boolean
  appName?: string
  windowTitle?: string
  repoPath?: string
  gitBranch?: string
  ocrTextSnippet?: string
  imageBase64?: string
  error?: string
}

export type WindowCaptureErrorCode = 'client_offline' | 'permission_denied' | 'timeout' | 'capture_failed'

export interface WindowCaptureResult {
  ok: boolean
  requestId: string
  appName?: string
  windowTitle?: string
  repoPath?: string
  gitBranch?: string
  ocrTextSnippet?: string
  imageBase64?: string
  errorCode?: WindowCaptureErrorCode
  error?: string
}

export interface WorkspaceSensorTransport {
  sensitiveApps?: () => readonly string[]
  hookBus?: HookBus
  publishSse?: (event: string, data: unknown) => void
  hasConnectedClient?: (owner: string) => boolean
  defaultTimeoutMs?: number
}

const ALLOWED_WORKSPACE_APP_RE =
  /\b(?:code|visual studio code|cursor|windsurf|zed|antigravity|intellij|idea|webstorm|pycharm|goland|rustrover|clion|xcode|neovim|nvim|terminal|iterm2?|warp|alacritty|kitty|wezterm|ghostty)\b/i

const DENIED_PRIVACY_APP_RE =
  /\b(?:1password|bitwarden|keepass|lastpass|dashlane|keychain|safari|google chrome|chrome|firefox|arc|brave|microsoft edge|opera|mail|messages|wechat|slack|telegram|whatsapp|signal|discord)\b/i

const SECRET_REDACTION_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]'],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}\b/g, '[REDACTED_TOKEN]'],
  [/\bAKIA[0-9A-Z]{12,}\b/g, '[REDACTED_AWS_KEY]'],
  [/((?:password|passwd|secret|token|api_?key|cookie)\s*[=:]\s*)([^\s,;]+)/gi, '$1[REDACTED]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]'],
]

export function isAllowlistedWorkspaceApp(appName: string, sensitiveApps: readonly string[] = []): boolean {
  const trimmed = appName.trim()
  if (!trimmed || DENIED_PRIVACY_APP_RE.test(trimmed)) return false
  const lower = trimmed.toLowerCase()
  for (const extra of sensitiveApps) {
    if (lower.includes(extra.toLowerCase())) return false
  }
  return ALLOWED_WORKSPACE_APP_RE.test(trimmed)
}

export function sanitizeSecretText(raw: string, maxLen = 4000): string {
  let out = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ').trim()
  for (const [re, replacement] of SECRET_REDACTION_PATTERNS) {
    out = out.replace(re, replacement)
  }
  return out.length > maxLen ? `${out.slice(0, maxLen - 1)}…` : out
}

export function sanitizeWindowTitle(appName: string, rawTitle?: string | null, sensitiveApps?: readonly string[]): string | null {
  if (!rawTitle || !isAllowlistedWorkspaceApp(appName, sensitiveApps)) return null
  const cleaned = sanitizeSecretText(rawTitle.replace(/\s+/g, ' '), 120)
  return cleaned || null
}

function sanitizeRepoPath(appName: string, rawPath?: string | null, sensitiveApps?: readonly string[]): string | null {
  if (!rawPath || !isAllowlistedWorkspaceApp(appName, sensitiveApps)) return null
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.length > 500) return null
  if (/(?:\.ssh|\.gnupg|\.aws|id_rsa|id_ed25519|keychain|\.env)/i.test(trimmed)) return null
  return trimmed
}

function sanitizeBranchName(appName: string, rawBranch?: string | null, sensitiveApps?: readonly string[]): string | null {
  if (!rawBranch || !isAllowlistedWorkspaceApp(appName, sensitiveApps)) return null
  const cleaned = rawBranch.replace(/[\r\n\t]/g, '').trim()
  return cleaned ? cleaned.slice(0, 120) : null
}

interface PendingCapture {
  owner: string
  timer: ReturnType<typeof setTimeout>
  resolve: (result: WindowCaptureResult) => void
}

export class ActiveWorkspaceSensor {
  private readonly latestByOwner = new Map<string, ActiveWorkspaceSnapshot>()
  private readonly pendingCaptures = new Map<string, PendingCapture>()
  private transport: WorkspaceSensorTransport

  constructor(transport: WorkspaceSensorTransport = {}) {
    this.transport = { ...transport }
  }

  configureTransport(transport: WorkspaceSensorTransport): void {
    this.transport = { ...this.transport, ...transport }
  }

  ingestPresence(owner: string, snap: NormalizedApiPresenceSnapshot): ActiveWorkspaceSnapshot {
    const sensitiveApps = this.transport.sensitiveApps?.()
    const allowed = isAllowlistedWorkspaceApp(snap.frontApp, sensitiveApps)
    const next: ActiveWorkspaceSnapshot = {
      owner,
      frontApp: snap.frontApp,
      allowedForWorkspaceContext: allowed,
      activeRepoPath: sanitizeRepoPath(snap.frontApp, snap.activeRepoPath, sensitiveApps),
      gitBranch: sanitizeBranchName(snap.frontApp, snap.gitBranch, sensitiveApps),
      sanitizedWindowTitle: sanitizeWindowTitle(snap.frontApp, snap.sanitizedWindowTitle, sensitiveApps),
      updatedAt: snap.updatedAt,
    }
    this.latestByOwner.set(owner, next)
    return next
  }

  getLatest(owner: string): ActiveWorkspaceSnapshot | null {
    return this.latestByOwner.get(owner) ?? null
  }

  async requestWindowCapture(
    owner: string,
    opts: { reason?: string; appName?: string; windowTitle?: string; timeoutMs?: number } = {},
  ): Promise<WindowCaptureResult> {
    const requestId = `wc_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const clientOnline = this.transport.hasConnectedClient
      ? this.transport.hasConnectedClient(owner)
      : Boolean(this.transport.publishSse)

    if (!clientOnline) {
      return {
        ok: false,
        requestId,
        errorCode: 'client_offline',
        error: 'Desktop client is offline or SSE stream is not connected',
      }
    }

    const payload = {
      requestId,
      owner,
      appName: opts.appName,
      windowTitle: opts.windowTitle,
      reason: opts.reason,
      requestedAt: Date.now(),
    }

    if (this.transport.hookBus) {
      await this.transport.hookBus.emit('capture_window.request', payload).catch(() => {})
    }
    this.transport.publishSse?.('capture_window.request', payload)

    const timeoutMs = Math.max(50, Math.min(60_000, opts.timeoutMs ?? this.transport.defaultTimeoutMs ?? 15_000))
    return await new Promise<WindowCaptureResult>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pendingCaptures.delete(requestId)) return
        resolve({
          ok: false,
          requestId,
          errorCode: 'timeout',
          error: `Window capture timed out after ${timeoutMs}ms`,
        })
      }, timeoutMs)
      timer.unref?.()
      this.pendingCaptures.set(requestId, { owner, timer, resolve })
    })
  }

  resolveWindowCapture(owner: string, payload: WindowCaptureResponsePayload): boolean {
    const pending = this.pendingCaptures.get(payload.requestId)
    if (!pending || pending.owner !== owner) return false
    this.pendingCaptures.delete(payload.requestId)
    clearTimeout(pending.timer)

    if (!payload.ok) {
      const errMsg = payload.error ?? 'Window capture failed'
      const denied = /permission|denied|screencapture|unauthorized|accessibility/i.test(errMsg)
      pending.resolve({
        ok: false,
        requestId: payload.requestId,
        errorCode: denied ? 'permission_denied' : 'capture_failed',
        error: errMsg,
      })
      return true
    }

    const appName = payload.appName?.trim() || 'unknown'
    const sensitiveApps = this.transport.sensitiveApps?.()
    pending.resolve({
      ok: true,
      requestId: payload.requestId,
      appName,
      windowTitle: sanitizeWindowTitle(appName, payload.windowTitle, sensitiveApps) ?? undefined,
      repoPath: sanitizeRepoPath(appName, payload.repoPath, sensitiveApps) ?? undefined,
      gitBranch: sanitizeBranchName(appName, payload.gitBranch, sensitiveApps) ?? undefined,
      ocrTextSnippet: payload.ocrTextSnippet ? sanitizeSecretText(payload.ocrTextSnippet, 4000) : undefined,
      imageBase64: payload.imageBase64,
    })
    return true
  }

  dispose(): void {
    for (const [id, pending] of this.pendingCaptures.entries()) {
      clearTimeout(pending.timer)
      this.pendingCaptures.delete(id)
      pending.resolve({
        ok: false,
        requestId: id,
        errorCode: 'client_offline',
        error: 'Workspace sensor disposed',
      })
    }
  }
}
