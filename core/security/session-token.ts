import { normalizeMecHeaders } from '../bootstrap/legacy-compat.ts'
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  ensureRevokedTokensSchema as ensureRevokedTokensSchemaMigration,
  REVOKED_TOKENS_TABLE_SQL,
} from '../storage/migrations/index.ts'

export const SESSION_TOKEN_PREFIX = 'aiust_v1'
export const DEFAULT_SESSION_TOKEN_TTL_SECONDS = 900

export type TokenSensitivity = 'normal' | 'l4' | 'unknown'

const SENSITIVITY_RANK: Record<TokenSensitivity, number> = {
  normal: 0,
  unknown: 1,
  l4: 2,
}

const sessionTokenClaimsSchema = z.object({
  sessionId: z.string().trim().min(1).max(256),
  runId: z.string().trim().min(1).max(256),
  owner: z.string().trim().min(1).max(256),
  maxSensitivity: z.enum(['normal', 'l4', 'unknown']),
  allowedTools: z.array(z.string().trim().min(1).max(256)).max(512),
  exp: z.number().finite().positive(),
  iat: z.number().finite().nonnegative().optional(),
  jti: z.string().trim().min(1).max(256).optional(),
  scope: z.array(z.string().trim().min(1).max(256)).max(256).optional(),
  allowedDomains: z.array(z.string().trim().min(1).max(256)).max(256).optional(),
  egressAllowedSecrets: z.array(z.string().trim().min(1).max(256)).max(256).optional(),
  /** Held by an installed app's process: `allowedDomains` is the owner's approval for that app, for reading only. */
  appEgress: z.object({ appId: z.string().trim().min(1).max(128) }).strict().optional(),
}).strict()

export type SessionTokenClaims = z.infer<typeof sessionTokenClaimsSchema>

export interface SignSessionTokenInput {
  sessionId: string
  runId: string
  owner: string
  maxSensitivity: TokenSensitivity
  allowedTools: readonly string[]
  exp?: number
  ttlSeconds?: number
  nowSeconds?: number
  jti?: string
  scope?: readonly string[]
  allowedDomains?: readonly string[]
  egressAllowedSecrets?: readonly string[]
  appEgress?: { readonly appId: string }
}

export type SessionTokenFailureReason =
  | 'missing_token'
  | 'missing_secret'
  | 'malformed'
  | 'invalid_signature'
  | 'invalid_claims'
  | 'expired'
  | 'revoked'
  | 'session_mismatch'
  | 'run_mismatch'
  | 'tool_not_allowed'
  | 'scope_not_allowed'
  | 'sensitivity_exceeded'

export interface VerifySessionTokenOptions {
  nowSeconds?: number
  requiredSessionId?: string
  requiredRunId?: string
  requiredTool?: string
  requiredScope?: string
  maxAllowedSensitivity?: TokenSensitivity
  requireJti?: boolean
  db?: DatabaseSync
  isRevoked?: (claims: SessionTokenClaims) => boolean
}

export { REVOKED_TOKENS_TABLE_SQL }

export function ensureRevokedTokensSchema(db: DatabaseSync): void {
  ensureRevokedTokensSchemaMigration(db)
}

function hasRevokedTokensTable(db: DatabaseSync): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'revoked_tokens'").get(),
  )
}

export function revokeToken(
  db: DatabaseSync,
  input: {
    jti: string
    sessionId?: string | null
    runId?: string | null
    revokedAt?: number
    expiresAt?: number
  },
): void {
  const jti = input.jti.trim()
  if (!jti) throw new Error('jti must be non-empty')
  ensureRevokedTokensSchema(db)
  const nowSec = Math.floor(Date.now() / 1000)
  const revokedAt = input.revokedAt ?? nowSec
  const expiresAt = input.expiresAt ?? (revokedAt + DEFAULT_SESSION_TOKEN_TTL_SECONDS)
  db.prepare(`
    INSERT INTO revoked_tokens (jti, session_id, run_id, revoked_at, expires_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(jti) DO UPDATE SET
      revoked_at = excluded.revoked_at,
      expires_at = MAX(revoked_tokens.expires_at, excluded.expires_at)
  `).run(jti, input.sessionId ?? null, input.runId ?? null, revokedAt, expiresAt)
}

export function isTokenRevoked(
  db: DatabaseSync,
  jti: string,
): boolean {
  if (!jti || !hasRevokedTokensTable(db)) return false
  return Boolean(db.prepare('SELECT 1 FROM revoked_tokens WHERE jti = ? LIMIT 1').get(jti))
}

export function pruneExpiredRevokedTokens(
  db: DatabaseSync,
  nowSeconds = Math.floor(Date.now() / 1000),
): number {
  if (!hasRevokedTokensTable(db)) return 0
  const res = db.prepare('DELETE FROM revoked_tokens WHERE expires_at <= ?').run(nowSeconds)
  return Number(res.changes)
}

export type VerifySessionTokenResult =
  | { ok: true; claims: SessionTokenClaims }
  | { ok: false; reason: SessionTokenFailureReason; error: string }

export interface ProvenanceFromToken {
  verified: true
  origin: 'agent_inferred'
  sourceLabel: 'session_token'
  untrusted: true
  sessionId: string
  runId: string
  owner: string
  maxSensitivity: TokenSensitivity
  allowedTools: string[]
  jti?: string
  scope?: string[]
  allowedDomains?: string[]
  egressAllowedSecrets?: string[]
  exp: number
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/

function computeHmacSignature(signingInput: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(signingInput, 'utf8').digest()
}

export function signSessionToken(
  input: SignSessionTokenInput,
  secret: string,
): string {
  if (typeof secret !== 'string' || secret.length < 8) {
    throw new Error('Session token signing secret must be at least 8 characters')
  }
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (!Number.isFinite(nowSeconds) || nowSeconds < 0) {
    throw new Error('Invalid nowSeconds for session token')
  }
  const ttlSeconds = input.ttlSeconds ?? DEFAULT_SESSION_TOKEN_TTL_SECONDS
  if (input.exp === undefined && (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0)) {
    throw new Error('Session token ttlSeconds must be positive')
  }
  const exp = input.exp ?? (nowSeconds + ttlSeconds)
  const rawClaims: SessionTokenClaims = {
    sessionId: input.sessionId,
    runId: input.runId,
    owner: input.owner,
    maxSensitivity: input.maxSensitivity,
    allowedTools: [...new Set(input.allowedTools)],
    exp,
    iat: nowSeconds,
    jti: input.jti ?? randomUUID(),
    ...(input.scope !== undefined ? { scope: [...new Set(input.scope)] } : {}),
    ...(input.allowedDomains !== undefined ? { allowedDomains: [...new Set(input.allowedDomains)] } : {}),
    ...(input.egressAllowedSecrets !== undefined
      ? { egressAllowedSecrets: [...new Set(input.egressAllowedSecrets)] }
      : {}),
    ...(input.appEgress ? { appEgress: { appId: input.appEgress.appId } } : {}),
  }
  const claims = sessionTokenClaimsSchema.parse(rawClaims)
  const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
  const signingInput = `${SESSION_TOKEN_PREFIX}.${payloadB64}`
  const sigB64 = computeHmacSignature(signingInput, secret).toString('base64url')
  return `${signingInput}.${sigB64}`
}

export type SessionTokenSecretInput = string | readonly string[] | undefined | null

function normalizeSecrets(secretOrSecrets: SessionTokenSecretInput): string[] {
  if (typeof secretOrSecrets === 'string') {
    return secretOrSecrets.length > 0 ? [secretOrSecrets] : []
  }
  if (Array.isArray(secretOrSecrets)) {
    return secretOrSecrets.filter((s): s is string => typeof s === 'string' && s.length > 0)
  }
  return []
}

export function verifySessionToken(
  token: string | undefined | null,
  secret: SessionTokenSecretInput,
  opts: VerifySessionTokenOptions = {},
): VerifySessionTokenResult {
  if (typeof token !== 'string' || token.trim().length === 0) {
    return { ok: false, reason: 'missing_token', error: 'Missing session token' }
  }
  const secrets = normalizeSecrets(secret)
  if (secrets.length === 0) {
    return { ok: false, reason: 'missing_secret', error: 'Missing session token verification secret' }
  }

  const trimmed = token.trim()
  const parts = trimmed.split('.')
  if (parts.length !== 3) {
    return { ok: false, reason: 'malformed', error: 'Malformed session token structure' }
  }

  const [prefix, payloadB64, sigB64] = parts
  if (
    prefix !== SESSION_TOKEN_PREFIX
    || !payloadB64
    || !sigB64
    || !BASE64URL_RE.test(payloadB64)
    || !BASE64URL_RE.test(sigB64)
  ) {
    return { ok: false, reason: 'malformed', error: 'Malformed session token encoding' }
  }

  const providedSig = Buffer.from(sigB64, 'base64url')
  if (providedSig.length !== 32 || providedSig.toString('base64url') !== sigB64) {
    return { ok: false, reason: 'malformed', error: 'Malformed session token signature encoding' }
  }

  const signingInput = `${prefix}.${payloadB64}`
  let signatureMatched = false
  for (const candidateSecret of secrets) {
    const expectedSig = computeHmacSignature(signingInput, candidateSecret)
    if (timingSafeEqual(providedSig, expectedSig)) {
      signatureMatched = true
      break
    }
  }
  if (!signatureMatched) {
    return { ok: false, reason: 'invalid_signature', error: 'Invalid session token signature' }
  }

  let payloadJson: unknown
  try {
    const payloadBuf = Buffer.from(payloadB64, 'base64url')
    if (payloadBuf.toString('base64url') !== payloadB64) {
      return { ok: false, reason: 'malformed', error: 'Non-canonical base64url payload' }
    }
    payloadJson = JSON.parse(payloadBuf.toString('utf8'))
  } catch {
    return { ok: false, reason: 'malformed', error: 'Invalid session token JSON payload' }
  }

  const parsed = sessionTokenClaimsSchema.safeParse(payloadJson)
  if (!parsed.success) {
    return { ok: false, reason: 'invalid_claims', error: 'Invalid session token claims' }
  }
  const claims = parsed.data

  const nowSeconds = opts.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (!Number.isFinite(nowSeconds) || nowSeconds >= claims.exp) {
    return { ok: false, reason: 'expired', error: 'Session token expired' }
  }

  if (opts.requireJti && !claims.jti) {
    return { ok: false, reason: 'invalid_claims', error: 'Session token missing jti claim' }
  }

  if (opts.isRevoked?.(claims) || (opts.db && claims.jti && isTokenRevoked(opts.db, claims.jti))) {
    return { ok: false, reason: 'revoked', error: 'Session token has been revoked' }
  }

  if (opts.requiredSessionId !== undefined && claims.sessionId !== opts.requiredSessionId) {
    return { ok: false, reason: 'session_mismatch', error: 'Session token sessionId mismatch' }
  }

  if (opts.requiredRunId !== undefined && claims.runId !== opts.requiredRunId) {
    return { ok: false, reason: 'run_mismatch', error: 'Session token runId mismatch' }
  }

  if (opts.requiredTool !== undefined && !claims.allowedTools.includes(opts.requiredTool)) {
    return {
      ok: false,
      reason: 'tool_not_allowed',
      error: `Session token does not permit tool ${opts.requiredTool}`,
    }
  }

  if (opts.requiredScope !== undefined && !(claims.scope ?? []).includes(opts.requiredScope)) {
    return {
      ok: false,
      reason: 'scope_not_allowed',
      error: `Session token does not permit scope ${opts.requiredScope}`,
    }
  }

  if (
    opts.maxAllowedSensitivity !== undefined
    && SENSITIVITY_RANK[claims.maxSensitivity] > SENSITIVITY_RANK[opts.maxAllowedSensitivity]
  ) {
    return {
      ok: false,
      reason: 'sensitivity_exceeded',
      error: `Session token sensitivity ${claims.maxSensitivity} exceeds allowed ${opts.maxAllowedSensitivity}`,
    }
  }

  return { ok: true, claims }
}

export function assertValidSessionToken(
  token: string | undefined | null,
  secret: SessionTokenSecretInput,
  opts: VerifySessionTokenOptions = {},
): SessionTokenClaims {
  const result = verifySessionToken(token, secret, opts)
  if (!result.ok) {
    throw new Error(result.error)
  }
  return result.claims
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (Array.isArray(value) && value.length > 0) {
    const trimmed = value[0]?.trim()
    return trimmed && trimmed.length > 0 ? trimmed : undefined
  }
  return undefined
}

export function extractSessionTokenFromHeaders(headers: IncomingHttpHeaders): string | undefined {
  normalizeMecHeaders(headers)
  const direct = firstHeaderValue(headers['x-mec-session-token'])
  if (direct) return direct

  const proxyAuth = firstHeaderValue(headers['proxy-authorization'])
  if (proxyAuth && /^bearer\s+/i.test(proxyAuth)) {
    const candidate = proxyAuth.replace(/^bearer\s+/i, '').trim()
    if (candidate.startsWith(`${SESSION_TOKEN_PREFIX}.`)) {
      return candidate
    }
  }

  const xMecToken = firstHeaderValue(headers['x-mec-token'])
  if (xMecToken && xMecToken.startsWith(`${SESSION_TOKEN_PREFIX}.`)) {
    return xMecToken
  }

  const auth = firstHeaderValue(headers.authorization)
  if (auth && /^bearer\s+/i.test(auth)) {
    const candidate = auth.replace(/^bearer\s+/i, '').trim()
    if (candidate.startsWith(`${SESSION_TOKEN_PREFIX}.`)) {
      return candidate
    }
  }

  return undefined
}

/**
 * Derives caller provenance strictly from a verified HMAC session token.
 * Deliberately ignores spoofable headers like `x-mec-source`.
 */
export function provenanceFromToken(
  tokenOrHeaders: string | IncomingHttpHeaders | undefined | null,
  secret: SessionTokenSecretInput,
  opts: VerifySessionTokenOptions = {},
): { ok: true; provenance: ProvenanceFromToken } | { ok: false; reason: SessionTokenFailureReason; error: string } {
  const token = typeof tokenOrHeaders === 'string' || tokenOrHeaders == null
    ? tokenOrHeaders
    : extractSessionTokenFromHeaders(tokenOrHeaders)

  const verified = verifySessionToken(token, secret, opts)
  if (!verified.ok) {
    return verified
  }
  const { claims } = verified
  return {
    ok: true,
    provenance: {
      verified: true,
      origin: 'agent_inferred',
      sourceLabel: 'session_token',
      untrusted: true,
      sessionId: claims.sessionId,
      runId: claims.runId,
      owner: claims.owner,
      maxSensitivity: claims.maxSensitivity,
      allowedTools: claims.allowedTools,
      ...(claims.jti !== undefined ? { jti: claims.jti } : {}),
      ...(claims.scope !== undefined ? { scope: claims.scope } : {}),
      ...(claims.allowedDomains !== undefined ? { allowedDomains: claims.allowedDomains } : {}),
      ...(claims.egressAllowedSecrets !== undefined
        ? { egressAllowedSecrets: claims.egressAllowedSecrets }
        : {}),
      exp: claims.exp,
    },
  }
}
