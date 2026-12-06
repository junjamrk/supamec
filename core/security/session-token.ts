import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { z } from 'zod'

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
}

export type SessionTokenFailureReason =
  | 'missing_token'
  | 'missing_secret'
  | 'malformed'
  | 'invalid_signature'
  | 'invalid_claims'
  | 'expired'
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
  }
  const claims = sessionTokenClaimsSchema.parse(rawClaims)
  const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
  const signingInput = `${SESSION_TOKEN_PREFIX}.${payloadB64}`
  const sigB64 = computeHmacSignature(signingInput, secret).toString('base64url')
  return `${signingInput}.${sigB64}`
}

export function verifySessionToken(
  token: string | undefined | null,
  secret: string | undefined | null,
  opts: VerifySessionTokenOptions = {},
): VerifySessionTokenResult {
  if (typeof token !== 'string' || token.trim().length === 0) {
    return { ok: false, reason: 'missing_token', error: 'Missing session token' }
  }
  if (typeof secret !== 'string' || secret.length === 0) {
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

  const expectedSig = computeHmacSignature(`${prefix}.${payloadB64}`, secret)
  if (!timingSafeEqual(providedSig, expectedSig)) {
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
  secret: string | undefined | null,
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
  const direct = firstHeaderValue(headers['x-aiu-session-token'])
  if (direct) return direct

  const proxyAuth = firstHeaderValue(headers['proxy-authorization'])
  if (proxyAuth && /^bearer\s+/i.test(proxyAuth)) {
    const candidate = proxyAuth.replace(/^bearer\s+/i, '').trim()
    if (candidate.startsWith(`${SESSION_TOKEN_PREFIX}.`)) {
      return candidate
    }
  }

  const xAiuToken = firstHeaderValue(headers['x-aiu-token'])
  if (xAiuToken && xAiuToken.startsWith(`${SESSION_TOKEN_PREFIX}.`)) {
    return xAiuToken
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
 * Deliberately ignores spoofable headers like `x-aiu-source`.
 */
export function provenanceFromToken(
  tokenOrHeaders: string | IncomingHttpHeaders | undefined | null,
  secret: string | undefined | null,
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
      exp: claims.exp,
    },
  }
}
