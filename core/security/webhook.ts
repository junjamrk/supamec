import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

export interface SignWebhookPayloadInput {
  secret: string
  body: string | Buffer
  timestampSec?: number
}

export interface SignedWebhookHeaders {
  signature: string
  timestampSec: number
  bodySha256: string
  headers: {
    'X-MEC-Timestamp': string
    'X-MEC-Signature': string
    'X-MEC-Body-SHA256': string
  }
}

export function sha256Hex(rawBody: string | Buffer): string {
  return createHash('sha256').update(rawBody).digest('hex')
}

export function signWebhookPayload(input: SignWebhookPayloadInput): SignedWebhookHeaders {
  if (!input.secret) {
    throw new Error('Webhook signing secret must be non-empty')
  }
  const timestampSec = input.timestampSec ?? Math.floor(Date.now() / 1000)
  const rawStr = typeof input.body === 'string' ? input.body : input.body.toString('utf8')
  const signedPayload = `${timestampSec}.${rawStr}`
  const hmacHex = createHmac('sha256', input.secret).update(signedPayload, 'utf8').digest('hex')
  const signature = `t=${timestampSec},v1=${hmacHex}`
  const bodySha256 = sha256Hex(input.body)
  return {
    signature,
    timestampSec,
    bodySha256,
    headers: {
      'X-MEC-Timestamp': String(timestampSec),
      'X-MEC-Signature': signature,
      'X-MEC-Body-SHA256': bodySha256,
    },
  }
}

export class WebhookDeduplicator {
  private readonly entries = new Map<string, number>()
  private readonly ttlMs: number
  private readonly maxEntries: number

  constructor(opts: { ttlMs?: number; maxEntries?: number } = {}) {
    this.ttlMs = Math.max(1_000, Math.floor(opts.ttlMs ?? 15 * 60_000))
    this.maxEntries = Math.max(16, Math.floor(opts.maxEntries ?? 4_096))
  }

  private prune(nowMs: number): void {
    for (const [key, expiresAt] of this.entries) {
      if (expiresAt <= nowMs) {
        this.entries.delete(key)
      }
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  checkAndRecord(dedupeKey: string, nowMs: number = Date.now()): boolean {
    this.prune(nowMs)
    const existing = this.entries.get(dedupeKey)
    if (existing !== undefined && existing > nowMs) {
      return false
    }
    this.entries.set(dedupeKey, nowMs + this.ttlMs)
    return true
  }

  has(dedupeKey: string, nowMs: number = Date.now()): boolean {
    const existing = this.entries.get(dedupeKey)
    return existing !== undefined && existing > nowMs
  }

  get size(): number {
    return this.entries.size
  }
}

export interface VerifyWebhookRequestInput {
  secret: string
  rawBody: string | Buffer
  signatureHeader?: string | null
  timestampHeader?: string | null
  eventId?: string | null
  nowMs?: number
  maxSkewMs?: number
  deduplicator?: WebhookDeduplicator
}

export interface VerifyWebhookRequestResult {
  ok: boolean
  bodyHash?: string
  timestampSec?: number
  duplicate?: boolean
  reason?:
    | 'missing_secret'
    | 'missing_signature'
    | 'invalid_signature'
    | 'invalid_timestamp'
    | 'timestamp_skew'
    | 'duplicate_replay'
}

function parseSignatureHeader(
  sigHeader: string,
  tsHeader?: string | null,
): { timestampSec: number; v1Hex: string } | null {
  const trimmed = sigHeader.trim()
  if (!trimmed) return null
  if (trimmed.includes('v1=')) {
    let tPart: number | null = null
    let v1Hex: string | null = null
    for (const segment of trimmed.split(',')) {
      const [k, v] = segment.trim().split('=')
      if (k === 't' && v && /^\d+$/u.test(v)) tPart = Number(v)
      if (k === 'v1' && v && /^[a-f0-9]{64}$/iu.test(v)) v1Hex = v.toLowerCase()
    }
    if (tPart === null && tsHeader && /^\d+$/u.test(tsHeader.trim())) {
      tPart = Number(tsHeader.trim())
    }
    if (tPart === null || v1Hex === null) return null
    return { timestampSec: tPart, v1Hex }
  }
  const cleanHex = trimmed.replace(/^sha256=/iu, '').toLowerCase()
  if (!/^[a-f0-9]{64}$/iu.test(cleanHex)) return null
  if (!tsHeader || !/^\d+$/u.test(tsHeader.trim())) return null
  return { timestampSec: Number(tsHeader.trim()), v1Hex: cleanHex }
}

export function verifyWebhookRequest(input: VerifyWebhookRequestInput): VerifyWebhookRequestResult {
  if (!input.secret) {
    return { ok: false, reason: 'missing_secret' }
  }
  if (!input.signatureHeader) {
    return { ok: false, reason: 'missing_signature' }
  }

  const parsed = parseSignatureHeader(input.signatureHeader, input.timestampHeader)
  if (!parsed || !Number.isSafeInteger(parsed.timestampSec) || parsed.timestampSec <= 0) {
    return { ok: false, reason: 'invalid_timestamp' }
  }

  const nowMs = input.nowMs ?? Date.now()
  const maxSkewMs = input.maxSkewMs ?? 300_000
  const skewMs = Math.abs(nowMs - parsed.timestampSec * 1000)
  if (skewMs > maxSkewMs) {
    return {
      ok: false,
      timestampSec: parsed.timestampSec,
      reason: 'timestamp_skew',
    }
  }

  const rawStr = typeof input.rawBody === 'string' ? input.rawBody : input.rawBody.toString('utf8')
  const expectedHex = createHmac('sha256', input.secret)
    .update(`${parsed.timestampSec}.${rawStr}`, 'utf8')
    .digest('hex')

  const actualBuf = Buffer.from(parsed.v1Hex, 'hex')
  const expectedBuf = Buffer.from(expectedHex, 'hex')
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return {
      ok: false,
      timestampSec: parsed.timestampSec,
      reason: 'invalid_signature',
    }
  }

  const bodyHash = sha256Hex(input.rawBody)
  if (input.deduplicator) {
    const dedupeKey = input.eventId ? `${input.eventId}:${bodyHash}` : bodyHash
    const accepted = input.deduplicator.checkAndRecord(dedupeKey, nowMs)
    if (!accepted) {
      return {
        ok: false,
        bodyHash,
        timestampSec: parsed.timestampSec,
        duplicate: true,
        reason: 'duplicate_replay',
      }
    }
  }

  return {
    ok: true,
    bodyHash,
    timestampSec: parsed.timestampSec,
    duplicate: false,
  }
}
