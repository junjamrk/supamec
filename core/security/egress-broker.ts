import { normalizeMecHeaders } from '../bootstrap/legacy-compat.ts'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import http, { type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { duplexPair, type Duplex, type Readable } from 'node:stream'
import { signSessionToken, verifySessionToken, type SessionTokenClaims } from './session-token.ts'
import { forwardApprovedAppWrite, type ApprovedAppWrite, type ApprovedAppWriteResult } from './egress-broker/app-egress.ts'
import { EphemeralCaAuthority } from './egress-broker/ephemeral-ca.ts'
import { handleBrokerConnectRequest, handleBrokerHttpRequest, sendBrokerJsonError } from './egress-broker/http-connect-handlers.ts'
import {
  extractSessionTokenFlexible, headerAsString, isBinaryOrCompressedResponse, isPrivateOrLoopbackHost,
  matchesAllowlistPattern, matchesDomainPattern, normalizeTargetHost, parseAuthorityHostPort,
  sanitizeUpstreamHeaders, scrubHeaderRecord, scrubSecrets,
} from './egress-broker/network-policy.ts'
import { authenticateBrokerRequest, evaluateBrokerDomainPolicy, resolveBrokerCredentialInjection } from './egress-broker/policy-and-credentials.ts'
import type {
  BrokerHandlerContext, ConnectTunnelHandler, CredentialProvider, CredentialRule,
  DnsResolver, EgressAuditEntry, EgressBrokerOptions, UpstreamHandler,
} from './egress-broker/types.ts'
import { defaultConnectHandler, defaultDnsResolver, defaultUpstreamRequest } from './egress-broker/upstream-transport.ts'

export { isPrivateOrLoopbackHost, matchesAllowlistPattern, matchesDomainPattern, normalizeTargetHost }
export type {
  ConnectTunnelHandler, CredentialLookupContext, CredentialProvider, CredentialRule, DnsResolver,
  EgressAuditEntry, EgressBrokerOptions, UpstreamForwardRequest, UpstreamForwardResponse, UpstreamHandler,
} from './egress-broker/types.ts'

export interface IssuedSessionTokenMeta {
  readonly token: string
  readonly sessionId?: string
  readonly runId?: string
  readonly explicitSessionId?: string
  readonly explicitRunId?: string
  readonly jti?: string
  readonly exp?: number
}

export interface RevokedTokenStorePort {
  revokeToken?(input: { jti: string; sessionId?: string | null; runId?: string | null; revokedAt?: number; expiresAt?: number }): void
  isTokenRevoked?(jti: string): boolean
}

interface ActiveTokenRequestBinding {
  token?: string
  sessionId?: string
  runId?: string
  jti?: string
  abortOnRevoke: (reason: string) => void
}

type TlsMetaEntry = { host: string; port: number; claims?: SessionTokenClaims; pinnedIps?: readonly string[]; token?: string }

const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_MAX_AUDIT_ENTRIES = 1_000

function awaitServerListen(server: Server, listenFn: () => void): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const onError = (err: Error) => { server.off('listening', onListening); rejectPromise(err) }
    const onListening = () => { server.off('error', onError); resolvePromise() }
    server.once('error', onError)
    server.once('listening', onListening)
    listenFn()
  })
}

export class EgressBroker {
  readonly socketPath: string
  private readonly allowedDomains: readonly string[]
  private readonly packAuthorizedDomains: readonly string[]
  private readonly isolatedDomainExclusions: readonly string[]
  private readonly deniedDomains: readonly string[]
  private readonly allowedConnectPorts: ReadonlySet<number>
  private readonly listenHost: string
  private readonly requestedListenPort: number | undefined
  private readonly tlsMitmMode: boolean | 'credentials_only'
  private readonly requireSniMatch: boolean
  private readonly caCertDir: string | undefined
  private readonly ephemeralCa: EphemeralCaAuthority
  private readonly credentialProvider: CredentialProvider | null
  private readonly credentialRules: CredentialRule[]
  private readonly sessionTokenSecret: string | undefined
  private readonly requireSessionToken: boolean
  private readonly nowSeconds: () => number
  private readonly upstreamHandler: UpstreamHandler
  private readonly connectHandler: ConnectTunnelHandler
  private readonly dnsResolver: DnsResolver
  private readonly checkDnsPrivateIp: boolean
  private readonly requestTimeoutMs: number
  private readonly maxBodyBytes: number
  private readonly maxResponseBytes: number
  private readonly maxAuditEntries: number
  private readonly auditLog: EgressAuditEntry[] = []
  private readonly openSockets = new Set<Duplex>()
  private readonly openUpstreamSockets = new Set<Duplex>()
  private readonly tlsSocketMeta = new WeakMap<object, TlsMetaEntry>()
  private readonly issuedTokens = new Map<string, IssuedSessionTokenMeta>()
  private readonly tokensBySession = new Map<string, Set<string>>()
  private readonly tokensByRun = new Map<string, Set<string>>()
  private readonly activeMintedTokens = new Set<string>()
  private readonly revokedTokens = new Map<string, string>()
  private readonly revokedJtis = new Map<string, string>()
  private readonly revokedSessions = new Map<string, string>()
  private readonly revokedRuns = new Map<string, string>()
  private readonly activeBindings = new Set<ActiveTokenRequestBinding>()
  private readonly revokedTokenStore?: RevokedTokenStorePort
  private server: Server | null = null
  private loopbackServer: Server | null = null
  private mitmHttpServer: Server | null = null
  private loopbackBoundPort: number | null = null
  private writtenCaCertPath: string | null = null

  constructor(opts: EgressBrokerOptions & { revokedTokenStore?: RevokedTokenStorePort }) {
    this.revokedTokenStore = opts.revokedTokenStore
    this.socketPath = resolve(opts.socketPath)
    this.allowedDomains = [...opts.allowedDomains]
    this.packAuthorizedDomains = [...(opts.packAuthorizedDomains ?? [])]
    this.isolatedDomainExclusions = [...(opts.isolatedDomainExclusions ?? [])]
    this.deniedDomains = [...(opts.deniedDomains ?? [])]
    this.allowedConnectPorts = new Set<number>([443, ...(opts.allowedConnectPorts ?? [])])
    this.listenHost = opts.listenHost ?? '127.0.0.1'
    this.requestedListenPort = opts.listenPort
    this.tlsMitmMode = opts.tlsMitm ?? (opts.connectHandler ? false : true)
    this.requireSniMatch = opts.requireSniMatch ?? true
    this.caCertDir = opts.caCertDir ? resolve(opts.caCertDir) : undefined
    this.ephemeralCa = new EphemeralCaAuthority()
    this.credentialRules = [...(opts.credentialRules ?? [])]
    this.sessionTokenSecret = opts.sessionTokenSecret
    this.requireSessionToken = opts.requireSessionToken ?? (opts.sessionTokenSecret !== undefined || this.credentialRules.length > 0)
    this.nowSeconds = opts.nowSeconds ?? (() => Math.floor(Date.now() / 1000))
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
    this.maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
    this.maxAuditEntries = opts.maxAuditEntries ?? DEFAULT_MAX_AUDIT_ENTRIES
    this.checkDnsPrivateIp = opts.checkDnsPrivateIp ?? (opts.upstreamHandler === undefined || opts.dnsResolver !== undefined)
    this.dnsResolver = opts.dnsResolver ?? defaultDnsResolver
    this.upstreamHandler = opts.upstreamHandler ?? ((req) => defaultUpstreamRequest(req, this.requestTimeoutMs))
    this.connectHandler = opts.connectHandler ?? ((host, port, pinnedIps) => defaultConnectHandler(host, port, this.requestTimeoutMs, pinnedIps))
    if (opts.credentialProvider) {
      this.credentialProvider = opts.credentialProvider
    } else if (opts.vault) {
      const vault = opts.vault
      this.credentialProvider = { getSecret: (vaultKey: string) => vault.getSecret(vaultKey) }
    } else {
      this.credentialProvider = null
    }
  }

  getCaCertPem(): string { return this.ephemeralCa.caCertPem }
  get caCertPath(): string | null { return this.writtenCaCertPath }
  get loopbackPort(): number | null { return this.loopbackBoundPort }
  get proxyUrl(): string | null {
    return this.loopbackBoundPort !== null ? `http://${this.listenHost}:${this.loopbackBoundPort}` : null
  }

  writeCaCertFile(dirPath: string, fileName = 'aiu-egress-ca.pem'): string {
    const absDir = resolve(dirPath)
    mkdirSync(absDir, { recursive: true, mode: 0o700 })
    try { chmodSync(absDir, 0o700) } catch { /* best-effort */ }
    const certPath = join(absDir, fileName)
    writeFileSync(certPath, this.ephemeralCa.caCertPem, { encoding: 'utf8', mode: 0o600 })
    chmodSync(certPath, 0o600)
    this.writtenCaCertPath = certPath
    return certPath
  }

  getLoopbackProxyEnv(
    sessionTokenOrOpts?: string | { sessionToken?: string; caCertDir?: string; caCertPath?: string },
  ): Record<string, string> {
    const opts = typeof sessionTokenOrOpts === 'string' ? { sessionToken: sessionTokenOrOpts } : (sessionTokenOrOpts ?? {})
    const env: Record<string, string> = {}
    const certPath = opts.caCertPath
      ? resolve(opts.caCertPath)
      : opts.caCertDir
        ? this.writeCaCertFile(opts.caCertDir)
        : this.writtenCaCertPath ?? (this.caCertDir ? this.writeCaCertFile(this.caCertDir) : null)
    if (certPath) {
      env.SSL_CERT_FILE = certPath
      env.NODE_EXTRA_CA_CERTS = certPath
      env.GIT_SSL_CAINFO = certPath
      env.CURL_CA_BUNDLE = certPath
      env.REQUESTS_CA_BUNDLE = certPath
      env.CARGO_HTTP_CAINFO = certPath
      env.DENO_CERT = certPath
    }
    if (this.loopbackBoundPort !== null) {
      const authPart = opts.sessionToken ? `mec:${encodeURIComponent(opts.sessionToken)}@` : ''
      const url = `http://${authPart}${this.listenHost}:${this.loopbackBoundPort}`
      env.HTTP_PROXY = url
      env.HTTPS_PROXY = url
      env.http_proxy = url
      env.https_proxy = url
      env.MEC_EGRESS_PROXY_PORT = String(this.loopbackBoundPort)
      env.MEC_EGRESS_PROXY_URL = `http://${this.listenHost}:${this.loopbackBoundPort}`
    }
    env.MEC_EGRESS_PROXY_SOCKET = this.socketPath
    return env
  }

  getProxyEnv(opts: { sessionToken?: string; caCertDir?: string; caCertPath?: string } = {}): Record<string, string> {
    return this.getLoopbackProxyEnv(opts)
  }

  getAuditLog(): readonly EgressAuditEntry[] { return [...this.auditLog] }
  clearAuditLog(): void { this.auditLog.length = 0 }
  getCredentialRules(): readonly CredentialRule[] { return [...this.credentialRules] }

  registerCredentialRule(rule: CredentialRule): void {
    if (rule.id) {
      const idx = this.credentialRules.findIndex(r => r.id === rule.id)
      if (idx !== -1) { this.credentialRules[idx] = rule; return }
    }
    this.credentialRules.push(rule)
  }

  mintSessionToken(opts: {
    sessionId?: string
    runId?: string
    owner?: string
    toolName?: string
    allowedTools?: readonly string[]
    allowedDomains?: readonly string[]
    egressAllowedSecrets?: readonly string[]
    maxSensitivity?: 'normal' | 'unknown'
    appEgress?: { readonly appId: string }
    ttlMs?: number
  }): string {
    if (!this.sessionTokenSecret) {
      throw new Error('EgressBroker sessionTokenSecret is required to mint session tokens')
    }
    const allowedTools = opts.allowedTools ?? (opts.toolName ? [opts.toolName] : ['egress'])
    const sessionId = opts.sessionId ?? `sess_${randomUUID()}`
    const runId = opts.runId ?? 'run_egress'
    const jti = randomUUID()
    const nowSeconds = this.nowSeconds()
    const ttlSeconds = Math.max(1, Math.floor((opts.ttlMs ?? 120_000) / 1000))
    const token = signSessionToken(
      {
        sessionId, runId, owner: opts.owner ?? 'owner', maxSensitivity: opts.maxSensitivity ?? 'normal',
        allowedTools, ...(opts.allowedDomains ? { allowedDomains: opts.allowedDomains } : {}),
        ...(opts.egressAllowedSecrets ? { egressAllowedSecrets: opts.egressAllowedSecrets } : {}),
        ...(opts.appEgress ? { appEgress: opts.appEgress } : {}),
        jti, nowSeconds, ttlSeconds,
      },
      this.sessionTokenSecret,
    )
    this.trackIssuedToken({
      token, sessionId, runId, explicitSessionId: opts.sessionId, explicitRunId: opts.runId,
      jti, exp: nowSeconds + ttlSeconds,
    }, true)
    return token
  }

  private trackIssuedToken(meta: IssuedSessionTokenMeta, mintedByBroker: boolean): void {
    if (!this.issuedTokens.has(meta.token)) this.issuedTokens.set(meta.token, meta)
    if (meta.sessionId) {
      let set = this.tokensBySession.get(meta.sessionId)
      if (!set) { set = new Set(); this.tokensBySession.set(meta.sessionId, set) }
      set.add(meta.token)
    }
    if (meta.runId) {
      let set = this.tokensByRun.get(meta.runId)
      if (!set) { set = new Set(); this.tokensByRun.set(meta.runId, set) }
      set.add(meta.token)
    }
    if (mintedByBroker && !this.revokedTokens.has(meta.token)) {
      this.activeMintedTokens.add(meta.token)
    }
  }

  revokeSessionTokens(filter: {
    sessionId?: string
    runId?: string
    token?: string
    reason?: string
  }): { revokedCount: number; tokens: string[] } {
    const tokFilter = filter.token?.trim()
    const sessFilter = filter.sessionId?.trim()
    const runFilter = filter.runId?.trim()
    if (!tokFilter && !sessFilter && !runFilter) return { revokedCount: 0, tokens: [] }
    const reason = filter.reason?.trim() || 'revoked'
    const matched = new Set<string>()
    if (tokFilter) {
      matched.add(tokFilter)
    } else if (sessFilter) {
      for (const tok of this.tokensBySession.get(sessFilter) ?? []) {
        const meta = this.issuedTokens.get(tok)
        if (!runFilter || !meta?.explicitRunId || meta.runId === runFilter) matched.add(tok)
      }
      if (!this.revokedSessions.has(sessFilter)) this.revokedSessions.set(sessFilter, reason)
    } else if (runFilter) {
      for (const tok of this.tokensByRun.get(runFilter) ?? []) matched.add(tok)
      if (!this.revokedRuns.has(runFilter)) this.revokedRuns.set(runFilter, reason)
    }

    const newlyRevoked: string[] = []
    for (const tok of matched) {
      this.activeMintedTokens.delete(tok)
      if (!this.revokedTokens.has(tok)) {
        this.revokedTokens.set(tok, reason)
        newlyRevoked.push(tok)
        let meta = this.issuedTokens.get(tok)
        if (!meta && this.sessionTokenSecret) {
          const v = verifySessionToken(tok, this.sessionTokenSecret, { nowSeconds: this.nowSeconds(), maxAllowedSensitivity: 'unknown' })
          if (v.ok) {
            meta = { token: tok, sessionId: v.claims.sessionId, runId: v.claims.runId, jti: v.claims.jti, exp: v.claims.exp }
            this.trackIssuedToken(meta, false)
          }
        }
        if (meta?.jti) {
          if (!this.revokedJtis.has(meta.jti)) this.revokedJtis.set(meta.jti, reason)
          this.revokedTokenStore?.revokeToken?.({
            jti: meta.jti, sessionId: meta.sessionId ?? sessFilter ?? null, runId: meta.runId ?? runFilter ?? null,
            revokedAt: this.nowSeconds(), ...(meta.exp !== undefined ? { expiresAt: meta.exp } : {}),
          })
        }
      }
    }

    for (const b of [...this.activeBindings]) {
      const hitByToken = Boolean(b.token && this.revokedTokens.has(b.token))
      const hitByJti = Boolean(b.jti && this.revokedJtis.has(b.jti))
      const unminted = !(b.token && this.activeMintedTokens.has(b.token))
      const hitBySession = unminted && !tokFilter && Boolean(sessFilter && b.sessionId === sessFilter)
      const hitByRun = unminted && !tokFilter && !sessFilter && Boolean(runFilter && b.runId === runFilter)
      if (hitByToken || hitByJti || hitBySession || hitByRun) {
        this.activeBindings.delete(b)
        const effectiveReason = (b.token ? this.revokedTokens.get(b.token) : undefined) ?? reason
        b.abortOnRevoke(effectiveReason)
      }
    }
    return { revokedCount: newlyRevoked.length, tokens: newlyRevoked }
  }

  private inspectTokenAndRevocation(
    headers: IncomingHttpHeaders,
    fallbackClaims?: SessionTokenClaims,
    fallbackToken?: string,
  ): { token?: string; claims?: SessionTokenClaims; revokedReason: string | null } {
    normalizeMecHeaders(headers)
    const rawToken = extractSessionTokenFlexible(headers) ?? fallbackToken
    let claims = fallbackClaims
    const known = rawToken ? this.issuedTokens.get(rawToken) : undefined
    if (rawToken && this.sessionTokenSecret) {
      const v = verifySessionToken(rawToken, this.sessionTokenSecret, { nowSeconds: this.nowSeconds(), maxAllowedSensitivity: 'unknown' })
      if (v.ok) {
        claims = v.claims
        if (!known) {
          this.trackIssuedToken({
            token: rawToken, sessionId: v.claims.sessionId, runId: v.claims.runId,
            explicitSessionId: v.claims.sessionId, explicitRunId: v.claims.runId, jti: v.claims.jti, exp: v.claims.exp,
          }, false)
        }
      }
    }
    if (rawToken && this.revokedTokens.has(rawToken)) {
      return { token: rawToken, claims, revokedReason: this.revokedTokens.get(rawToken)! }
    }
    const jti = claims?.jti ?? known?.jti
    if (jti && this.revokedJtis.has(jti)) return { token: rawToken, claims, revokedReason: this.revokedJtis.get(jti)! }
    if (jti && this.revokedTokenStore?.isTokenRevoked?.(jti)) return { token: rawToken, claims, revokedReason: 'revoked' }
    if (!(rawToken && this.activeMintedTokens.has(rawToken))) {
      const sid = claims?.sessionId ?? known?.sessionId
      const rid = claims?.runId ?? known?.runId
      if (sid && this.revokedSessions.has(sid)) return { token: rawToken, claims, revokedReason: this.revokedSessions.get(sid)! }
      if (rid && this.revokedRuns.has(rid)) return { token: rawToken, claims, revokedReason: this.revokedRuns.get(rid)! }
    }
    return { token: rawToken, claims, revokedReason: null }
  }

  private recordAudit(entry: EgressAuditEntry): void {
    this.auditLog.push(entry)
    if (this.auditLog.length > this.maxAuditEntries) {
      this.auditLog.splice(0, this.auditLog.length - this.maxAuditEntries)
    }
  }

  private recordDenyAudit(method: string, targetHost: string, targetPort: number, statusCode: number, reason: string, claims?: SessionTokenClaims, path?: string): void {
    this.recordAudit({
      timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
      method, targetHost, targetPort, ...(path !== undefined ? { path } : {}), decision: 'deny',
      statusCode, reason, sessionId: claims?.sessionId, runId: claims?.runId, owner: claims?.owner,
      credentialInjected: false,
    })
  }

  private buildHandlerContext(): BrokerHandlerContext {
    return {
      allowedDomains: this.allowedDomains,
      packAuthorizedDomains: this.packAuthorizedDomains,
      isolatedDomainExclusions: this.isolatedDomainExclusions,
      deniedDomains: this.deniedDomains,
      checkDnsPrivateIp: this.checkDnsPrivateIp,
      dnsResolver: this.dnsResolver,
      sessionTokenSecret: this.sessionTokenSecret,
      requireSessionToken: this.requireSessionToken,
      nowSeconds: this.nowSeconds,
      credentialRules: this.credentialRules,
      credentialProvider: this.credentialProvider,
      allowedConnectPorts: this.allowedConnectPorts,
      requireSniMatch: this.requireSniMatch,
      ephemeralCa: this.ephemeralCa,
      upstreamHandler: this.upstreamHandler,
      connectHandler: this.connectHandler,
      maxBodyBytes: this.maxBodyBytes,
      maxResponseBytes: this.maxResponseBytes,
      openSockets: this.openSockets,
      openUpstreamSockets: this.openUpstreamSockets,
      tlsSocketMeta: this.tlsSocketMeta,
      recordAudit: (entry) => this.recordAudit(entry),
      shouldUseTlsMitm: (host) => this.shouldUseTlsMitm(host),
      ensureMitmHttpServer: () => this.ensureMitmHttpServer(),
    }
  }

  async evaluateDomainPolicy(
    host: string,
    claims?: SessionTokenClaims,
  ): Promise<{ allowed: boolean; reason: string; normalizedHost: string | null; pinnedIps?: string[] }> {
    return evaluateBrokerDomainPolicy({
      allowedDomains: this.allowedDomains, packAuthorizedDomains: this.packAuthorizedDomains,
      isolatedDomainExclusions: this.isolatedDomainExclusions, deniedDomains: this.deniedDomains,
      checkDnsPrivateIp: this.checkDnsPrivateIp, dnsResolver: this.dnsResolver,
    }, host, claims)
  }

  async prepareHookRequest(opts: {
    url: string
    method?: string
    headers: Record<string, string | string[]>
    sessionToken?: string
  }): Promise<
    | { ok: true; host: string; headers: Record<string, string | string[]>; injectedSecrets: string[]; pinnedIps?: string[] }
    | { ok: false; statusCode: number; reason: string }
  > {
    const method = (opts.method ?? 'GET').toUpperCase()
    let parsed: URL
    try { parsed = new URL(opts.url) } catch { return { ok: false, statusCode: 400, reason: 'invalid_target_url' } }
    const targetPort = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80)
    const targetPath = `${parsed.pathname}${parsed.search}`

    const incomingHeaders: IncomingHttpHeaders = {}
    for (const [k, v] of Object.entries(opts.headers)) incomingHeaders[k.toLowerCase()] = v
    normalizeMecHeaders(incomingHeaders)
    if (opts.sessionToken && !incomingHeaders['x-mec-session-token'] && !incomingHeaders['proxy-authorization']) {
      incomingHeaders['x-mec-session-token'] = opts.sessionToken
    }

    const revCheck = this.inspectTokenAndRevocation(incomingHeaders)
    if (revCheck.revokedReason !== null) {
      this.recordDenyAudit(method, parsed.hostname, targetPort, 403, 'session_token_revoked', revCheck.claims, targetPath)
      return { ok: false, statusCode: 403, reason: 'session_token_revoked' }
    }

    const auth = authenticateBrokerRequest(
      { requireSessionToken: this.requireSessionToken, sessionTokenSecret: this.sessionTokenSecret, nowSeconds: this.nowSeconds },
      incomingHeaders,
    )
    if (!auth.ok) {
      this.recordDenyAudit(method, parsed.hostname, targetPort, auth.statusCode, auth.reason, undefined, targetPath)
      return { ok: false, statusCode: auth.statusCode, reason: auth.reason }
    }
    if (auth.claims?.maxSensitivity === 'l4') {
      this.recordDenyAudit(method, parsed.hostname, targetPort, 403, 'l4_taint_egress_blocked', auth.claims, targetPath)
      return { ok: false, statusCode: 403, reason: 'l4_taint_egress_blocked' }
    }

    const policy = await this.evaluateDomainPolicy(parsed.hostname, auth.claims)
    if (!policy.allowed || !policy.normalizedHost) {
      this.recordDenyAudit(method, parsed.hostname, targetPort, 403, policy.reason, auth.claims, targetPath)
      return { ok: false, statusCode: 403, reason: policy.reason }
    }

    const cred = await resolveBrokerCredentialInjection(
      { credentialRules: this.credentialRules, credentialProvider: this.credentialProvider },
      policy.normalizedHost, incomingHeaders, auth.claims,
    )
    if (!cred.ok) {
      this.recordDenyAudit(method, policy.normalizedHost, targetPort, cred.statusCode, cred.reason, auth.claims, targetPath)
      return { ok: false, statusCode: cred.statusCode, reason: cred.reason }
    }

    const outboundHeaders = sanitizeUpstreamHeaders(incomingHeaders, cred.extraStripHeaders)
    outboundHeaders.host = parsed.host
    for (const [k, v] of Object.entries(cred.injectedHeaders)) outboundHeaders[k] = v

    this.recordAudit({
      timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
      method, targetHost: policy.normalizedHost, targetPort, path: targetPath, decision: 'allow',
      statusCode: 200, reason: 'allowed_hook',
      sessionId: auth.claims?.sessionId, runId: auth.claims?.runId, owner: auth.claims?.owner,
      credentialInjected: cred.credentialInjected,
      ...(cred.credentialRuleId !== undefined ? { credentialRuleId: cred.credentialRuleId } : {}),
      ...(policy.pinnedIps?.[0] ? { pinnedIp: policy.pinnedIps[0] } : {}),
    })
    return {
      ok: true, host: policy.normalizedHost, headers: outboundHeaders, injectedSecrets: cred.injectedSecrets,
      ...(policy.pinnedIps ? { pinnedIps: policy.pinnedIps } : {}),
    }
  }

  redactHookResponse(opts: {
    headers: Record<string, string | string[]>
    body: Buffer | string
    secretsToRedact: readonly string[]
  }): { headers: Record<string, string | string[]>; body: Buffer | string } {
    const outHeaders: Record<string, string | string[]> = {}
    for (const [k, v] of Object.entries(opts.headers)) {
      if (k.toLowerCase() === 'transfer-encoding') continue
      outHeaders[k] = v
    }
    const scrubbedHeaders = scrubHeaderRecord(outHeaders, opts.secretsToRedact)
    if (opts.secretsToRedact.length === 0 || isBinaryOrCompressedResponse(scrubbedHeaders)) {
      return { headers: scrubbedHeaders, body: opts.body }
    }
    const text = Buffer.isBuffer(opts.body) ? opts.body.toString('utf8') : opts.body
    const redactedText = scrubSecrets(text, opts.secretsToRedact)
    const safeBody = Buffer.isBuffer(opts.body) ? Buffer.from(redactedText, 'utf8') : redactedText
    for (const k of Object.keys(scrubbedHeaders)) {
      if (k.toLowerCase() === 'content-length') scrubbedHeaders[k] = String(Buffer.byteLength(redactedText, 'utf8'))
    }
    return { headers: scrubbedHeaders, body: safeBody }
  }

  private sendRevokedHttp403(res: ServerResponse, reason: string): void {
    if (res.headersSent || res.destroyed) return
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ error: 'session_token_revoked', reason }))
  }

  private async dispatchHttpWithRevocationGuard(
    baseCtx: BrokerHandlerContext,
    req: IncomingMessage,
    res: ServerResponse,
    meta?: TlsMetaEntry,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase()
    const targetHost = meta?.host ?? headerAsString(req.headers.host) ?? 'unknown'
    const targetPort = meta?.port ?? 80
    const check = this.inspectTokenAndRevocation(req.headers, meta?.claims, meta?.token)
    if (check.revokedReason !== null) {
      this.recordDenyAudit(method, targetHost, targetPort, 403, 'session_token_revoked', check.claims, req.url)
      this.sendRevokedHttp403(res, check.revokedReason)
      return
    }
    const tunnelOpts = meta ? {
      forcedScheme: 'https' as const, forcedHost: meta.host, forcedPort: meta.port,
      fallbackClaims: meta.claims, preResolvedPinnedIps: meta.pinnedIps,
    } : undefined
    if (!check.token && !check.claims?.sessionId && !check.claims?.runId) {
      await handleBrokerHttpRequest(baseCtx, req, res, tunnelOpts)
      return
    }

    let revokedMidFlight = false
    let activeStream: Readable | null = null
    let rejectRevoke: ((err: Error) => void) | null = null
    const revokeSignal = new Promise<never>((_resolve, reject) => { rejectRevoke = reject })
    void revokeSignal.catch(() => {})

    const binding: ActiveTokenRequestBinding = {
      token: check.token, sessionId: check.claims?.sessionId, runId: check.claims?.runId, jti: check.claims?.jti,
      abortOnRevoke: (reason) => {
        revokedMidFlight = true
        if (activeStream) {
          const sock = (activeStream as Readable & { socket?: Duplex }).socket
          activeStream.destroy()
          if (sock && !sock.destroyed) sock.destroy()
        }
        if (!res.headersSent && !res.destroyed) {
          this.recordDenyAudit(method, targetHost, targetPort, 403, 'session_token_revoked', check.claims, req.url)
          this.sendRevokedHttp403(res, reason)
        } else if (!res.destroyed) {
          res.destroy()
        }
        rejectRevoke?.(new Error('__revoked_mid_flight__'))
      },
    }
    this.activeBindings.add(binding)
    const scopedCtx: BrokerHandlerContext = {
      ...baseCtx,
      recordAudit: (entry) => {
        if (revokedMidFlight && (entry.statusCode === 502 || entry.decision === 'allow')) return
        this.recordAudit(entry)
      },
      upstreamHandler: async (uReq) => {
        const uRes = await Promise.race([this.upstreamHandler(uReq), revokeSignal])
        if (revokedMidFlight) { uRes.stream?.destroy(); throw new Error('__revoked_mid_flight__') }
        if (uRes.stream) activeStream = uRes.stream
        return uRes
      },
    }
    try {
      await handleBrokerHttpRequest(scopedCtx, req, res, tunnelOpts)
    } finally {
      this.activeBindings.delete(binding)
    }
  }

  /** Performs one state-changing request for an app. The caller has already passed the action gate. */
  sendApprovedAppWrite(input: ApprovedAppWrite): Promise<ApprovedAppWriteResult> {
    return forwardApprovedAppWrite(this.buildHandlerContext(), input)
  }

  private ensureMitmHttpServer(): Server {
    if (this.mitmHttpServer) return this.mitmHttpServer
    const handlerCtx = this.buildHandlerContext()
    const mitmServer = http.createServer((req, res) => {
      const meta = this.tlsSocketMeta.get(req.socket)
      void this.dispatchHttpWithRevocationGuard(handlerCtx, req, res, meta).catch(() => {
        sendBrokerJsonError(res, 500, 'broker_internal_error')
      })
    })
    this.mitmHttpServer = mitmServer
    return mitmServer
  }

  private shouldUseTlsMitm(host: string): boolean {
    if (this.tlsMitmMode === true) return true
    if (this.tlsMitmMode === false) return false
    return this.credentialRules.some((r) => matchesAllowlistPattern(host, r.hostPattern))
  }

  private createBrokerHttpServer(): Server {
    const handlerCtx = this.buildHandlerContext()
    const server = http.createServer((req, res) => {
      void this.dispatchHttpWithRevocationGuard(handlerCtx, req, res).catch(() => {
        sendBrokerJsonError(res, 500, 'broker_internal_error')
      })
    })
    server.on('connection', (socket) => {
      this.openSockets.add(socket)
      socket.on('close', () => this.openSockets.delete(socket))
    })
    server.on('connect', (req, socket, head) => {
      const parsed = parseAuthorityHostPort(req.url ?? '', 443)
      const targetHost = parsed?.host ?? (req.url ?? '')
      const targetPort = parsed?.port ?? 443
      const check = this.inspectTokenAndRevocation(req.headers)
      const writeConnect403 = (reason: string) => {
        if (socket.destroyed) return
        const body = JSON.stringify({ error: 'session_token_revoked', reason })
        socket.write(`HTTP/1.1 403 Forbidden\r\nContent-Type: application/json; charset=utf-8\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
        socket.destroy()
      }
      if (check.revokedReason !== null) {
        this.recordDenyAudit('CONNECT', targetHost, targetPort, 403, 'session_token_revoked', check.claims)
        writeConnect403(check.revokedReason)
        return
      }
      let tunnelEstablished = false
      let trackedUpstream: Duplex | null = null
      let revokedConnect = false
      const binding: ActiveTokenRequestBinding | null = (check.token || check.claims?.sessionId || check.claims?.runId) ? {
        token: check.token, sessionId: check.claims?.sessionId, runId: check.claims?.runId, jti: check.claims?.jti,
        abortOnRevoke: (reason) => {
          revokedConnect = true
          if (trackedUpstream && !trackedUpstream.destroyed) trackedUpstream.destroy()
          if (!tunnelEstablished) {
            this.recordDenyAudit('CONNECT', targetHost, targetPort, 403, 'session_token_revoked', check.claims)
            writeConnect403(reason)
          } else if (trackedUpstream && !socket.destroyed) {
            socket.destroy()
          }
        },
      } : null
      if (binding) {
        this.activeBindings.add(binding)
        socket.once('close', () => this.activeBindings.delete(binding))
      }
      const tlsMetaView = {
        get: (k: object) => this.tlsSocketMeta.get(k),
        set: (k: object, v: TlsMetaEntry) => this.tlsSocketMeta.set(k, { ...v, ...(check.token ? { token: check.token } : {}) }),
        has: (k: object) => this.tlsSocketMeta.has(k),
        delete: (k: object) => this.tlsSocketMeta.delete(k),
      } as WeakMap<object, TlsMetaEntry>
      const connectCtx: BrokerHandlerContext = {
        ...handlerCtx,
        tlsSocketMeta: tlsMetaView,
        recordAudit: (entry) => {
          if (revokedConnect && entry.statusCode === 502) return
          if (entry.decision === 'allow') tunnelEstablished = true
          this.recordAudit(entry)
        },
        connectHandler: async (h, p, ips) => {
          const up = await this.connectHandler(h, p, ips)
          if (revokedConnect) { up.destroy(); throw new Error('__revoked_mid_flight__') }
          trackedUpstream = up
          return up
        },
      }
      void handleBrokerConnectRequest(connectCtx, req, socket, head).catch(() => {
        if (!socket.destroyed) socket.destroy()
      })
    })
    return server
  }

  async listen(): Promise<string> {
    if (this.caCertDir) this.writeCaCertFile(this.caCertDir)
    if (this.requestedListenPort !== undefined && !this.loopbackServer) {
      await this.listenLoopback(this.requestedListenPort, this.listenHost)
    }
    if (this.server) return this.socketPath
    const dir = dirname(this.socketPath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try { chmodSync(dir, 0o700) } catch { /* best-effort */ }
    if (existsSync(this.socketPath)) {
      const st = lstatSync(this.socketPath)
      if (!st.isSocket()) throw new Error(`Refusing to overwrite non-socket path at ${this.socketPath}`)
      unlinkSync(this.socketPath)
    }
    const server = this.createBrokerHttpServer()
    await awaitServerListen(server, () => server.listen(this.socketPath))
    chmodSync(this.socketPath, 0o600)
    this.server = server
    return this.socketPath
  }

  async listenLoopback(port = 0, host = this.listenHost): Promise<{ host: string; port: number; url: string }> {
    if (this.caCertDir && !this.writtenCaCertPath) this.writeCaCertFile(this.caCertDir)
    if (this.loopbackServer && this.loopbackBoundPort !== null) {
      return { host, port: this.loopbackBoundPort, url: `http://${host}:${this.loopbackBoundPort}` }
    }
    const server = this.createBrokerHttpServer()
    await awaitServerListen(server, () => server.listen(port, host))
    const addr = server.address()
    const boundPort = typeof addr === 'object' && addr ? addr.port : port
    this.loopbackServer = server
    this.loopbackBoundPort = boundPort
    return { host, port: boundPort, url: `http://${host}:${boundPort}` }
  }

  createInProcessSocket(): Duplex {
    const targetServer = this.server ?? this.loopbackServer
    if (!targetServer) throw new Error('EgressBroker is not listening')
    const [client, serverSide] = duplexPair()
    serverSide.on('close', () => { if (!client.destroyed) client.destroy() })
    serverSide.on('error', (err) => { if (!client.destroyed) client.destroy(err) })
    client.on('close', () => { if (!serverSide.destroyed) serverSide.destroy() })
    targetServer.emit('connection', serverSide as unknown as Socket)
    return client
  }

  async close(): Promise<void> {
    const server = this.server
    const loopbackServer = this.loopbackServer
    const mitmHttpServer = this.mitmHttpServer
    this.server = null
    this.loopbackServer = null
    this.mitmHttpServer = null
    this.loopbackBoundPort = null

    for (const sock of this.openUpstreamSockets) { try { sock.destroy() } catch { /* ignore */ } }
    this.openUpstreamSockets.clear()
    for (const sock of this.openSockets) { try { sock.destroy() } catch { /* ignore */ } }
    this.openSockets.clear()
    this.activeBindings.clear()

    const closeServer = async (srv: Server | null) => {
      if (!srv) return
      srv.closeAllConnections?.()
      await new Promise<void>((resolvePromise) => srv.close(() => resolvePromise()))
    }
    await Promise.all([closeServer(server), closeServer(loopbackServer), closeServer(mitmHttpServer)])
    if (existsSync(this.socketPath)) {
      try {
        if (lstatSync(this.socketPath).isSocket()) unlinkSync(this.socketPath)
      } catch { /* ignore */ }
    }
  }
}

export {
  buildScopedPackChildEnv, createScopedPackEgressBroker, runScopedPackCommand,
  type ScopedPackCommandResult, type ScopedPackRunnerOptions,
} from './scoped-pack-runner.ts'
