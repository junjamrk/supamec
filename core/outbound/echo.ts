import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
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

export interface CheckSelfEchoInput {
  owner: string
  stream: string
  messageId?: string
  text?: string
  replyPrefixText?: string
  nowMs: number
}

export type SelfEchoMatch =
  | { matched: false }
  | {
    matched: true
    reason: 'message_id' | 'content_hash' | 'reply_prefix_hash'
    record: EchoRecord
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
    const row = this.db
      .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='outbound_echo_registry'")
      .get() as { sql?: string } | undefined
    if (!row?.sql || !/CHECK\s*\(\s*send_channel\s+IN\s*\(/iu.test(row.sql)) return
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT echo_registry_flex' : 'BEGIN IMMEDIATE')
    try {
      this.db.exec(`
        CREATE TABLE outbound_echo_registry_flex (
          owner TEXT NOT NULL,
          message_id TEXT PRIMARY KEY,
          stream TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          reply_prefix_hash TEXT NOT NULL,
          source_intent_id TEXT,
          send_channel TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
        INSERT INTO outbound_echo_registry_flex (
          owner, message_id, stream, content_hash, reply_prefix_hash,
          source_intent_id, send_channel, expires_at, created_at
        )
        SELECT
          owner, message_id, stream, content_hash, reply_prefix_hash,
          source_intent_id, send_channel, expires_at, created_at
        FROM outbound_echo_registry;
        DROP TABLE outbound_echo_registry;
        ALTER TABLE outbound_echo_registry_flex RENAME TO outbound_echo_registry;
        CREATE INDEX outbound_echo_registry_lookup ON outbound_echo_registry(owner, stream, expires_at);
      `)
      this.db.exec(nested ? 'RELEASE echo_registry_flex' : 'COMMIT')
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO echo_registry_flex; RELEASE echo_registry_flex' : 'ROLLBACK')
      throw error
    }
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

  isSelfEcho(input: CheckSelfEchoInput): SelfEchoMatch {
    const owner = requireText(input.owner, 'owner')
    const stream = requireText(input.stream, 'stream')
    const nowMs = validTime(input.nowMs, 'nowMs')

    if (input.messageId !== undefined && input.messageId.trim().length > 0) {
      const byId = this.db
        .prepare(`
          SELECT owner, message_id, stream, content_hash, reply_prefix_hash,
                 source_intent_id, send_channel, expires_at, created_at
          FROM outbound_echo_registry
          WHERE owner = ? AND message_id = ? AND expires_at > ?
        `)
        .get(owner, input.messageId, nowMs)
      if (byId) {
        return { matched: true, reason: 'message_id', record: rowToRecord(byId) }
      }
    }

    if (input.text !== undefined && input.text.trim().length > 0) {
      const contentHash = hashEchoContent(input.text)
      const byContent = this.db
        .prepare(`
          SELECT owner, message_id, stream, content_hash, reply_prefix_hash,
                 source_intent_id, send_channel, expires_at, created_at
          FROM outbound_echo_registry
          WHERE owner = ? AND stream = ? AND content_hash = ? AND expires_at > ?
          ORDER BY created_at DESC
          LIMIT 1
        `)
        .get(owner, stream, contentHash, nowMs)
      if (byContent) {
        return { matched: true, reason: 'content_hash', record: rowToRecord(byContent) }
      }

      const prefixHash = hashReplyPrefix4Lines(input.text)
      const byPrefix = this.db
        .prepare(`
          SELECT owner, message_id, stream, content_hash, reply_prefix_hash,
                 source_intent_id, send_channel, expires_at, created_at
          FROM outbound_echo_registry
          WHERE owner = ? AND stream = ? AND reply_prefix_hash = ? AND expires_at > ?
          ORDER BY created_at DESC
          LIMIT 1
        `)
        .get(owner, stream, prefixHash, nowMs)
      if (byPrefix) {
        return { matched: true, reason: 'reply_prefix_hash', record: rowToRecord(byPrefix) }
      }
    }

    if (input.replyPrefixText !== undefined && input.replyPrefixText.trim().length > 0) {
      const prefixHash = hashReplyPrefix4Lines(input.replyPrefixText)
      const byExplicitPrefix = this.db
        .prepare(`
          SELECT owner, message_id, stream, content_hash, reply_prefix_hash,
                 source_intent_id, send_channel, expires_at, created_at
          FROM outbound_echo_registry
          WHERE owner = ? AND stream = ? AND reply_prefix_hash = ? AND expires_at > ?
          ORDER BY created_at DESC
          LIMIT 1
        `)
        .get(owner, stream, prefixHash, nowMs)
      if (byExplicitPrefix) {
        return { matched: true, reason: 'reply_prefix_hash', record: rowToRecord(byExplicitPrefix) }
      }
    }

    return { matched: false }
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
