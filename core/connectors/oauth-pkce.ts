import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { SourceOAuth2PkceMetadata } from './declarative-source-schema.ts'
import type { SecretVault } from '../security/vault.ts'
import { assertSafeRemoteUrl, assertScopedSourceVaultKey } from './network-safety.ts'

export interface PkceChallenge {
  readonly codeVerifier: string
  readonly codeChallenge: string
  readonly codeChallengeMethod: 'S256'
  readonly state: string
}

export interface OAuth2TokenResponse {
  readonly accessToken: string
  readonly tokenType: string
  readonly refreshToken?: string
  readonly expiresIn?: number
  readonly scope?: string
  readonly obtainedAtMs: number
}

export interface LoopbackOAuthFlowOptions {
  readonly sourceId: string
  readonly metadata: SourceOAuth2PkceMetadata
  readonly clientId?: string
  readonly vault?: SecretVault
  readonly vaultKey?: string
  readonly timeoutMs?: number
  readonly callbackPath?: string
  readonly fetchFn?: typeof fetch
  readonly nowMs?: () => number
  readonly signal?: AbortSignal
  /** Explicitly permit http://127.0.0.1 auth/token endpoints ONLY in local loopback test harnesses (#1). */
  readonly allowLoopback?: boolean
  /** Invoked after tokens are persisted to Vault and BEFORE browser callback renders HTTP 200. */
  readonly onTokensPersisted?: (tokens: OAuth2TokenResponse) => Promise<{ readonly state?: 'connected' | 'input_required' } | void> | { readonly state?: 'connected' | 'input_required' } | void
}

export interface ActiveLoopbackOAuthFlow {
  readonly authorizationUrl: string
  readonly redirectUri: string
  readonly state: string
  readonly port: number
  readonly waitForTokens: () => Promise<OAuth2TokenResponse>
  readonly close: () => Promise<void>
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

/** Generate RFC 7636 PKCE verifier, S256 challenge, and CSRF state. */
export function generatePkceChallenge(): PkceChallenge {
  const codeVerifier = base64Url(randomBytes(32))
  const codeChallenge = base64Url(createHash('sha256').update(codeVerifier).digest())
  const state = base64Url(randomBytes(32))
  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256', state }
}

/**
 * RFC 8252 native desktop OAuth2 PKCE loopback helper.
 * Always binds an ephemeral port (`0`) on explicit IP literal `127.0.0.1` (never `localhost`),
 * validates CSRF `state`, completes the token exchange + Vault save + installation hook BEFORE
 * returning a success page to the browser (rendering an explicit error page if exchange fails).
 */
export async function startLoopbackOAuthFlow(options: LoopbackOAuthFlowOptions): Promise<ActiveLoopbackOAuthFlow> {
  const { metadata } = options
  const clientId = options.clientId?.trim() || metadata.clientId?.trim()
  if (!clientId) {
    throw new Error('OAuth2 PKCE flow requires clientId')
  }
  const authEndpoint = assertSafeRemoteUrl(metadata.authorizationEndpoint, { allowLoopback: options.allowLoopback === true })
  const tokenEndpoint = assertSafeRemoteUrl(metadata.tokenEndpoint, { allowLoopback: options.allowLoopback === true })
  const scopedVaultKey = options.vaultKey
    ? assertScopedSourceVaultKey(options.sourceId, options.vaultKey)
    : `oauth/${options.sourceId}`

  const pkce = generatePkceChallenge()
  const callbackPath = options.callbackPath?.startsWith('/') ? options.callbackPath : '/callback'
  const timeoutMs = Math.max(1_000, Math.min(10 * 60_000, Math.floor(options.timeoutMs ?? 5 * 60_000)))
  const fetchFn = options.fetchFn ?? fetch
  const nowMs = options.nowMs ?? (() => Date.now())

  let resolveTokens!: (tokens: OAuth2TokenResponse) => void
  let rejectTokens!: (err: Error) => void
  let settled = false
  const tokensPromise = new Promise<OAuth2TokenResponse>((resolve, reject) => {
    resolveTokens = (tokens) => { if (!settled) { settled = true; resolve(tokens) } }
    rejectTokens = (err) => { if (!settled) { settled = true; reject(err) } }
  })

  let closed = false
  let server!: Server
  const closeServer = async () => {
    if (closed) return
    closed = true
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
  }

  let redirectUri = ''

  async function exchangeCodeForTokens(
    code: string,
  ): Promise<{ readonly tokens: OAuth2TokenResponse; readonly installState: 'connected' | 'input_required' }> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId!,
      code,
      redirect_uri: redirectUri,
      code_verifier: pkce.codeVerifier,
    })
    const response = await fetchFn(tokenEndpoint.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
      redirect: 'error',
      signal: options.signal,
    })
    if (!response.ok) {
      throw new Error(`OAuth2 token exchange failed with HTTP ${response.status}`)
    }
    const raw = await response.json() as Record<string, unknown>
    if (raw.ok === false && typeof raw.error === 'string') {
      throw new Error(`OAuth2 token exchange rejected: ${raw.error}`)
    }
    const authedUser = raw.authed_user && typeof raw.authed_user === 'object'
      ? raw.authed_user as Record<string, unknown>
      : undefined
    // F8 (#19): Prefer user OAuth token (`authed_user.access_token`, e.g. Slack xoxp-) over top-level bot token!
    const accessToken = typeof authedUser?.access_token === 'string' && authedUser.access_token
      ? authedUser.access_token
      : (typeof raw.access_token === 'string' ? raw.access_token : '')
    if (!accessToken) {
      throw new Error('OAuth2 token response missing access_token')
    }
    const tokens: OAuth2TokenResponse = {
      accessToken,
      tokenType: typeof authedUser?.token_type === 'string'
        ? authedUser.token_type
        : (typeof raw.token_type === 'string' ? raw.token_type : 'Bearer'),
      ...(typeof raw.refresh_token === 'string' ? { refreshToken: raw.refresh_token } : {}),
      ...(typeof raw.expires_in === 'number' && Number.isFinite(raw.expires_in) ? { expiresIn: raw.expires_in } : {}),
      ...(typeof authedUser?.scope === 'string' ? { scope: authedUser.scope } : (typeof raw.scope === 'string' ? { scope: raw.scope } : {})),
      obtainedAtMs: nowMs(),
    }
    if (options.vault) {
      options.vault.setSecret(scopedVaultKey, JSON.stringify(tokens))
    }
    const persistOutcome = await options.onTokensPersisted?.(tokens)
    return { tokens, installState: persistOutcome?.state ?? 'connected' }
  }

  let handledCallback = false
  server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname !== callbackPath) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('Not found')
          return
        }
        if (handledCallback) {
          res.writeHead(409, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('Callback already processed')
          return
        }
        const errParam = url.searchParams.get('error')
        const state = url.searchParams.get('state')
        const code = url.searchParams.get('code')
        if (errParam) {
          handledCallback = true
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end('<h2>Authorization declined. You may close this tab.</h2>')
          rejectTokens(new Error(`OAuth2 error: ${errParam}`))
          return
        }
        if (!state || state !== pkce.state) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end('<h2>State verification failed. Please retry from SupaMec.</h2>')
          rejectTokens(new Error('OAuth2 state mismatch'))
          return
        }
        if (!code) {
          handledCallback = true
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end('<h2>Missing authorization code.</h2>')
          rejectTokens(new Error('OAuth2 missing authorization code'))
          return
        }
        handledCallback = true
        try {
          const { tokens, installState } = await exchangeCodeForTokens(code)
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(
            installState === 'input_required'
              ? '<h2>Authorization saved. Return to SupaMec to finish setup.</h2>'
              : '<h2>Connected to SupaMec. You can close this window.</h2>',
          )
          resolveTokens(tokens)
        } catch (exchangeError) {
          const err = exchangeError instanceof Error ? exchangeError : new Error(String(exchangeError))
          res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end('<h2>Connection failed during token exchange. Please retry from SupaMec.</h2>')
          rejectTokens(err)
        }
      } catch (error) {
        res.writeHead(500)
        res.end()
        rejectTokens(error instanceof Error ? error : new Error(String(error)))
      }
    })()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })

  const addr = server.address() as AddressInfo
  redirectUri = `http://127.0.0.1:${addr.port}${callbackPath}`

  const authUrl = new URL(authEndpoint.toString())
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('client_id', clientId)
  authUrl.searchParams.set('redirect_uri', redirectUri)
  authUrl.searchParams.set('scope', metadata.scopes.join(' '))
  authUrl.searchParams.set('state', pkce.state)
  authUrl.searchParams.set('code_challenge', pkce.codeChallenge)
  authUrl.searchParams.set('code_challenge_method', pkce.codeChallengeMethod)
  for (const [k, v] of Object.entries(metadata.extraAuthParams ?? {})) {
    authUrl.searchParams.set(k, v)
  }

  const timer = setTimeout(() => {
    rejectTokens(new Error('OAuth2 authorization timed out'))
    void closeServer()
  }, timeoutMs)
  timer.unref?.()

  const onAbort = () => {
    rejectTokens(new Error('OAuth2 authorization aborted'))
    void closeServer()
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  const waitForTokens = async (): Promise<OAuth2TokenResponse> => {
    try {
      return await tokensPromise
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      await closeServer()
    }
  }

  return {
    authorizationUrl: authUrl.toString(),
    redirectUri,
    state: pkce.state,
    port: addr.port,
    waitForTokens,
    close: async () => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      rejectTokens(new Error('OAuth2 flow cancelled'))
      await closeServer()
    },
  }
}
