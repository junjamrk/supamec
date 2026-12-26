import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { ensureEchoRegistryFlexSchema } from '../storage/migrations/index.ts'
import type { SendChannel } from '../domain.ts'

export const DEFAULT_ECHO_TTL_MS = 24 * 60 * 60 * 1000

export interface EchoRecord {
  owner: string
  messageId: string
  stream: string
  contentHash: string
  replyPrefixHash: string
  sourceIntentId: string | null
  sendChannel: SendChannel
  expiresAt: number
  createdAt: number
}

export interface RecordEchoInput {
  owner: string
  messageId: string
  stream: string
  text: string
  sourceIntentId?: string | null
  sendChannel: SendChannel
  createdAt: number
  ttlMs?: number
}

function requireText(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`Expected a non-empty ${label}`)
  }
  return value
}

function validTime(value: number, label = 'timestamp'): number {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`Expected a valid host ${label} in milliseconds`)
  }
  return value
}

export function normalizeEchoContent(text: string): string {
  return text.replace(/\r\n?/gu, '\n').trim()
}

export function extractReplyPrefix4Lines(text: string): string {
  const lines = normalizeEchoContent(text)
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
  return lines.slice(0, 4).join('\n')
}

export function hashEchoContent(text: string): string {
  return createHash('sha256').update(normalizeEchoContent(text), 'utf8').digest('hex')
}

export function hashReplyPrefix4Lines(text: string): string {
  return createHash('sha256').update(extractReplyPrefix4Lines(text), 'utf8').digest('hex')
}

function rowToRecord(row: Record<string, unknown>): EchoRecord {
  return {
    owner: String(row.owner),
    messageId: String(row.message_id),
    stream: String(row.stream),
    contentHash: String(row.content_hash),
    replyPrefixHash: String(row.reply_prefix_hash),
    sourceIntentId: row.source_intent_id == null ? null : String(row.source_intent_id),
    sendChannel: String(row.send_channel) as SendChannel,
    expiresAt: Number(row.expires_at),
    createdAt: Number(row.created_at),
  }
}

export class OutboundEchoRegistry {
  private readonly db: DatabaseSync
  private readonly defaultTtlMs: number

  constructor(db: DatabaseSync, defaultTtlMs = DEFAULT_ECHO_TTL_MS) {
    if (!Number.isSafeInteger(defaultTtlMs) || defaultTtlMs < 1) {
      throw new RangeError('defaultTtlMs must be a positive safe integer')
    }
    this.db = db
    this.defaultTtlMs = defaultTtlMs
    this.ensureFlexibleChannelColumn()
  }

  private ensureFlexibleChannelColumn(): void {
    ensureEchoRegistryFlexSchema(this.db)
  }

  record(input: RecordEchoInput): EchoRecord {
    const owner = requireText(input.owner, 'owner')
    const messageId = requireText(input.messageId, 'messageId')
    const stream = requireText(input.stream, 'stream')
    const createdAt = validTime(input.createdAt, 'createdAt')
    const ttl = input.ttlMs ?? this.defaultTtlMs
    if (!Number.isSafeInteger(ttl) || ttl < 1) {
      throw new RangeError('ttlMs must be a positive safe integer')
    }
    const expiresAt = createdAt + ttl
    const contentHash = hashEchoContent(input.text)
    const replyPrefixHash = hashReplyPrefix4Lines(input.text)
    const sourceIntentId = input.sourceIntentId ?? null

    this.db
      .prepare(`
        INSERT INTO outbound_echo_registry (
          owner, message_id, stream, content_hash, reply_prefix_hash,
          source_intent_id, send_channel, expires_at, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(message_id) DO UPDATE SET
          owner = excluded.owner,
          stream = excluded.stream,
          content_hash = excluded.content_hash,
          reply_prefix_hash = excluded.reply_prefix_hash,
          source_intent_id = excluded.source_intent_id,
          send_channel = excluded.send_channel,
          expires_at = excluded.expires_at,
          created_at = excluded.created_at
      `)
      .run(
        owner,
        messageId,
        stream,
        contentHash,
        replyPrefixHash,
        sourceIntentId,
        input.sendChannel,
        expiresAt,
        createdAt,
      )

    return {
      owner,
      messageId,
      stream,
      contentHash,
      replyPrefixHash,
      sourceIntentId,
      sendChannel: input.sendChannel,
      expiresAt,
      createdAt,
    }
  }

  listActive(owner: string, stream: string, nowMs: number): EchoRecord[] {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedStream = requireText(stream, 'stream')
    const now = validTime(nowMs, 'nowMs')
    const rows = this.db
      .prepare(`
        SELECT owner, message_id, stream, content_hash, reply_prefix_hash,
               source_intent_id, send_channel, expires_at, created_at
        FROM outbound_echo_registry
        WHERE owner = ? AND stream = ? AND expires_at > ?
        ORDER BY created_at DESC, message_id ASC
      `)
      .all(normalizedOwner, normalizedStream, now)
    return rows.map(rowToRecord)
  }

  pruneExpired(nowMs: number): number {
    const now = validTime(nowMs, 'nowMs')
    const result = this.db
      .prepare('DELETE FROM outbound_echo_registry WHERE expires_at <= ?')
      .run(now)
    return Number(result.changes)
  }
}
