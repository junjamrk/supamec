import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export const AI_AVATAR_MARKER = '〔AI分身〕'
export const AI_AVATAR_MARKER_REGEX = /〔AI分身(?:\s*·\s*h\d+)?〕/gu
const AI_AVATAR_MARKER_TEST_REGEX = /〔AI分身(?:\s*·\s*h\d+)?〕/u
export const DEFAULT_MAX_CONSECUTIVE_BOT_TURNS = 2

export interface ConversationTurnSample {
  messageId?: string
  authorKind?: 'human' | 'bot' | 'agent'
  isSelf?: boolean
  text?: string
  isEcho?: boolean
}

export interface AntiPingPongInput {
  owner: string
  stream: string
  messageId?: string
  replyTo?: string
  authorKind?: 'human' | 'bot' | 'agent'
  isSelf?: boolean
  text: string
  nowMs: number
  recentTurns?: readonly ConversationTurnSample[]
  consecutiveBotTurns?: number
  maxConsecutiveBotTurns?: number
}

export type AntiPingPongReason =
  | 'ok'
  | 'ai_avatar_marker'
  | 'outbound_echo'
  | 'bot_reply_to_ai_echo'
  | 'consecutive_bot_turns'

export interface AntiPingPongDecision {
  allowIntake: boolean
  allowAutoReply: boolean
  blocked: boolean
  reason: AntiPingPongReason
  echoMatch: boolean
  markerDetected: boolean
  consecutiveBotTurns: number
  detail: string
}

export function normalizeEchoText(text: string): string {
  return text.replace(AI_AVATAR_MARKER_REGEX, '').replace(/\s+/g, ' ').trim()
}

export function normalizeEchoMultiline(text: string): string {
  return text.replace(/\r\n?/gu, '\n').trim()
}

export function extractReplyPrefix4Lines(text: string): string {
  return normalizeEchoMultiline(text)
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .slice(0, 4)
    .join('\n')
}

export function hasAiAvatarMarker(text: string): boolean {
  return AI_AVATAR_MARKER_TEST_REGEX.test(text)
}

export function stripAiAvatarMarker(text: string): string {
  return normalizeEchoText(text)
}

export function hashEchoContent(text: string): string {
  return createHash('sha256').update(normalizeEchoMultiline(text), 'utf8').digest('hex')
}

export function hashReplyPrefix(text: string, prefixChars = 64): string {
  const normalized = normalizeEchoText(text).slice(0, prefixChars)
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

export function hashReplyPrefix4Lines(text: string): string {
  return createHash('sha256').update(extractReplyPrefix4Lines(text), 'utf8').digest('hex')
}

function hasEchoRegistryTable(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'outbound_echo_registry'")
    .get()
  return Boolean(row)
}

export function isOutboundEchoInRegistry(
  db: DatabaseSync | undefined,
  params: {
    owner: string
    stream: string
    messageId?: string
    text?: string
    nowMs: number
  },
): boolean {
  if (!db || !hasEchoRegistryTable(db)) return false
  if (params.messageId) {
    const byId = db.prepare(`
      SELECT 1 FROM outbound_echo_registry
      WHERE owner = ? AND message_id = ? AND expires_at > ?
      LIMIT 1
    `).get(params.owner, params.messageId, params.nowMs)
    if (byId) return true
  }
  if (params.text !== undefined && params.text.trim().length > 0) {
    const rawContentHash = hashEchoContent(params.text)
    const strippedContentHash = createHash('sha256').update(normalizeEchoText(params.text), 'utf8').digest('hex')
    const fourLineHash = hashReplyPrefix4Lines(params.text)
    const strippedFourLineHash = hashReplyPrefix4Lines(params.text.replace(AI_AVATAR_MARKER_REGEX, ''))
    const charPrefixHash = hashReplyPrefix(params.text)
    const byHash = db.prepare(`
      SELECT 1 FROM outbound_echo_registry
      WHERE owner = ? AND stream = ? AND expires_at > ?
        AND (
          content_hash IN (?, ?)
          OR reply_prefix_hash IN (?, ?, ?)
        )
      LIMIT 1
    `).get(
      params.owner,
      params.stream,
      params.nowMs,
      rawContentHash,
      strippedContentHash,
      fourLineHash,
      strippedFourLineHash,
      charPrefixHash,
    )
    if (byHash) return true
  }
  return false
}

function isBotOrAiTurn(turn: ConversationTurnSample, db?: DatabaseSync, owner?: string, stream?: string, nowMs?: number): boolean {
  if (turn.isEcho) return true
  if (turn.authorKind === 'bot' || turn.authorKind === 'agent') return true
  if (turn.text && hasAiAvatarMarker(turn.text)) return true
  if (db && owner && stream && nowMs !== undefined) {
    if (isOutboundEchoInRegistry(db, { owner, stream, messageId: turn.messageId, text: turn.text, nowMs })) {
      return true
    }
  }
  return false
}

/**
 * Counts trailing consecutive bot / AI-avatar turns since the last non-echo human turn.
 * Expects `recentTurns` ordered chronologically (oldest -> newest).
 */
export function countConsecutiveBotTurns(
  recentTurns: readonly ConversationTurnSample[],
  opts?: { db?: DatabaseSync, owner?: string, stream?: string, nowMs?: number },
): number {
  let count = 0
  for (let i = recentTurns.length - 1; i >= 0; i -= 1) {
    const turn = recentTurns[i]
    if (!turn) continue
    if (isBotOrAiTurn(turn, opts?.db, opts?.owner, opts?.stream, opts?.nowMs)) {
      count += 1
    } else {
      break
    }
  }
  return count
}

/**
 * 1-hop anti-ping-pong guard:
 * 1. Blocks any message bearing the `〔AI分身〕` suffix marker (self echo or peer's AI avatar).
 * 2. Blocks any message matching `outbound_echo_registry` (`message_id`, `content_hash`, or `reply_prefix_hash`).
 * 3. Blocks bot/agent replies targeting an outbound AI echo (`replyTo` in `outbound_echo_registry`).
 * 4. Enforces the consecutive bot-turn loop guard (`consecutiveBotTurns >= maxConsecutiveBotTurns`, default 2)
 *    to prevent multi-hop bot-to-bot or self-loop auto-replies.
 */
export function evaluateAntiPingPong(
  input: AntiPingPongInput,
  db?: DatabaseSync,
): AntiPingPongDecision {
  const maxTurns = Math.max(1, Math.floor(input.maxConsecutiveBotTurns ?? DEFAULT_MAX_CONSECUTIVE_BOT_TURNS))
  const markerDetected = hasAiAvatarMarker(input.text)
  const echoMatch = isOutboundEchoInRegistry(db, {
    owner: input.owner,
    stream: input.stream,
    messageId: input.messageId,
    text: input.text,
    nowMs: input.nowMs,
  })
  const replyTargetsEcho = Boolean(
    input.replyTo
    && isOutboundEchoInRegistry(db, {
      owner: input.owner,
      stream: input.stream,
      messageId: input.replyTo,
      nowMs: input.nowMs,
    }),
  )

  const priorBotTurns = input.consecutiveBotTurns !== undefined
    ? Math.max(0, Math.floor(input.consecutiveBotTurns))
    : countConsecutiveBotTurns(input.recentTurns ?? [], {
        db,
        owner: input.owner,
        stream: input.stream,
        nowMs: input.nowMs,
      })

  const currentIsBot =
    markerDetected
    || echoMatch
    || input.authorKind === 'bot'
    || input.authorKind === 'agent'

  const consecutiveBotTurns = currentIsBot ? priorBotTurns + 1 : 0

  if (echoMatch) {
    return {
      allowIntake: false,
      allowAutoReply: false,
      blocked: true,
      reason: 'outbound_echo',
      echoMatch: true,
      markerDetected,
      consecutiveBotTurns,
      detail: 'Matched outbound_echo_registry entry; blocked re-intake and auto-reply',
    }
  }

  if (markerDetected) {
    return {
      allowIntake: false,
      allowAutoReply: false,
      blocked: true,
      reason: 'ai_avatar_marker',
      echoMatch: false,
      markerDetected: true,
      consecutiveBotTurns,
      detail: `Detected ${AI_AVATAR_MARKER} marker; blocked 1-hop AI ping-pong loop`,
    }
  }

  if (replyTargetsEcho && (input.authorKind === 'bot' || input.authorKind === 'agent')) {
    return {
      allowIntake: false,
      allowAutoReply: false,
      blocked: true,
      reason: 'bot_reply_to_ai_echo',
      echoMatch: false,
      markerDetected: false,
      consecutiveBotTurns,
      detail: 'Bot/agent reply targets our outbound echo; blocked 1-hop bot loop',
    }
  }

  if (currentIsBot && consecutiveBotTurns >= maxTurns) {
    return {
      allowIntake: false,
      allowAutoReply: false,
      blocked: true,
      reason: 'consecutive_bot_turns',
      echoMatch: false,
      markerDetected: false,
      consecutiveBotTurns,
      detail: `Consecutive bot/AI turns (${consecutiveBotTurns}) reached loop guard (${maxTurns})`,
    }
  }

  if (!currentIsBot && priorBotTurns >= maxTurns) {
    return {
      allowIntake: true,
      allowAutoReply: false,
      blocked: true,
      reason: 'consecutive_bot_turns',
      echoMatch: false,
      markerDetected: false,
      consecutiveBotTurns: priorBotTurns,
      detail: `Prior consecutive bot turns (${priorBotTurns}) reached loop guard (${maxTurns}); intake allowed, auto-reply blocked`,
    }
  }

  return {
    allowIntake: true,
    allowAutoReply: true,
    blocked: false,
    reason: 'ok',
    echoMatch: false,
    markerDetected: false,
    consecutiveBotTurns,
    detail: 'No ping-pong or echo loop detected',
  }
}
