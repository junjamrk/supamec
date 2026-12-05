import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { formatRef } from '../domain.ts'
import {
  AI_AVATAR_MARKER,
  countConsecutiveBotTurns,
  evaluateAntiPingPong,
  hasAiAvatarMarker,
  hashEchoContent,
  hashReplyPrefix4Lines,
  stripAiAvatarMarker,
} from '../proactivity/anti-pingpong.ts'

const owner = 'owner'
const dm = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'conversation', nativeId: 'dm_1' })
const msg = (id: string) => formatRef({ platform: 'feishu', tenant: 'demo', kind: 'message', nativeId: id })

function createEchoDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE outbound_echo_registry (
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
  `)
  return db
}

describe('1-hop anti-ping-pong guard', () => {
  it('blocks messages containing 〔AI分身〕 marker regardless of echo table presence', () => {
    const db = new DatabaseSync(':memory:')
    try {
      const text = `收到，我下午三点前处理。 ${AI_AVATAR_MARKER}`
      assert.equal(hasAiAvatarMarker(text), true)
      assert.equal(stripAiAvatarMarker(text), '收到，我下午三点前处理。')

      const res = evaluateAntiPingPong({
        owner,
        stream: dm,
        messageId: msg('m_1'),
        authorKind: 'human',
        isSelf: false,
        text,
        nowMs: 10_000,
      }, db)

      assert.equal(res.allowIntake, false)
      assert.equal(res.allowAutoReply, false)
      assert.equal(res.blocked, true)
      assert.equal(res.markerDetected, true)
      assert.equal(res.reason, 'ai_avatar_marker')
    } finally {
      db.close()
    }
  })

  it('blocks outbound echoes matched by message_id, content_hash, or 4-line reply_prefix_hash within TTL', () => {
    const db = createEchoDb()
    try {
      const sentText = '第一行结论：发布正常\n第二行：监控无异常\n第三行：已通知值班\n第四行：无需回滚\n第五行：补充细节'
      const nowMs = 50_000
      db.prepare(`
        INSERT INTO outbound_echo_registry(owner, message_id, stream, content_hash, reply_prefix_hash, source_intent_id, send_channel, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        owner,
        msg('echo_1'),
        dm,
        hashEchoContent(sentText),
        hashReplyPrefix4Lines(sentText),
        'intent_1',
        'lark_cli_auto',
        nowMs + 60_000,
        nowMs,
      )

      // 1. Exact messageId echo
      const byId = evaluateAntiPingPong({
        owner,
        stream: dm,
        messageId: msg('echo_1'),
        authorKind: 'human',
        isSelf: true,
        text: '不同文案但同 ID',
        nowMs: nowMs + 1_000,
      }, db)
      assert.equal(byId.allowIntake, false)
      assert.equal(byId.allowAutoReply, false)
      assert.equal(byId.echoMatch, true)
      assert.equal(byId.reason, 'outbound_echo')

      // 2. 4-line reply prefix echo under a new messageId
      const prefixOnly = '第一行结论：发布正常\n第二行：监控无异常\n第三行：已通知值班\n第四行：无需回滚'
      const byPrefix = evaluateAntiPingPong({
        owner,
        stream: dm,
        messageId: msg('echo_2'),
        authorKind: 'human',
        isSelf: true,
        text: prefixOnly,
        nowMs: nowMs + 2_000,
      }, db)
      assert.equal(byPrefix.allowIntake, false)
      assert.equal(byPrefix.allowAutoReply, false)
      assert.equal(byPrefix.echoMatch, true)
      assert.equal(byPrefix.reason, 'outbound_echo')

      // 3. Expired registry entry no longer blocks
      const expired = evaluateAntiPingPong({
        owner,
        stream: dm,
        messageId: msg('echo_1'),
        authorKind: 'human',
        isSelf: false,
        text: '人类新消息',
        nowMs: nowMs + 120_000,
      }, db)
      assert.equal(expired.allowIntake, true)
      assert.equal(expired.allowAutoReply, true)
      assert.equal(expired.reason, 'ok')
    } finally {
      db.close()
    }
  })

  it('blocks bot/agent replies targeting an AI echo and enforces consecutive bot-turn loop guard', () => {
    const db = createEchoDb()
    try {
      const nowMs = 100_000
      db.prepare(`
        INSERT INTO outbound_echo_registry(owner, message_id, stream, content_hash, reply_prefix_hash, source_intent_id, send_channel, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        owner,
        msg('ai_msg_1'),
        dm,
        hashEchoContent(`已同步 ${AI_AVATAR_MARKER}`),
        hashReplyPrefix4Lines(`已同步 ${AI_AVATAR_MARKER}`),
        'intent_2',
        'lark_cli_auto',
        nowMs + 60_000,
        nowMs,
      )

      // Bot reply targeting our AI echo -> blocked immediately
      const botReply = evaluateAntiPingPong({
        owner,
        stream: dm,
        messageId: msg('bot_msg_1'),
        replyTo: msg('ai_msg_1'),
        authorKind: 'bot',
        isSelf: false,
        text: '自动确认已收到',
        nowMs: nowMs + 1_000,
      }, db)
      assert.equal(botReply.allowIntake, false)
      assert.equal(botReply.allowAutoReply, false)
      assert.equal(botReply.reason, 'bot_reply_to_ai_echo')

      // Human reply (non-marker) to AI echo IS allowed for intake (1-hop human response)
      const humanReply = evaluateAntiPingPong({
        owner,
        stream: dm,
        messageId: msg('human_msg_1'),
        replyTo: msg('ai_msg_1'),
        authorKind: 'human',
        isSelf: false,
        text: '好的，我明天上午发你',
        recentTurns: [{ messageId: msg('ai_msg_1'), authorKind: 'human', isSelf: true, text: `已同步 ${AI_AVATAR_MARKER}` }],
        nowMs: nowMs + 2_000,
      }, db)
      assert.equal(humanReply.allowIntake, true)
      assert.equal(humanReply.allowAutoReply, true)
      assert.equal(humanReply.consecutiveBotTurns, 0)

      // Consecutive bot-turn loop guard blocks >= 2 consecutive bot/AI turns
      const turns = [
        { authorKind: 'human' as const, text: '请问发布好了吗' },
        { authorKind: 'human' as const, isSelf: true, text: `处理中 ${AI_AVATAR_MARKER}` },
      ]
      assert.equal(countConsecutiveBotTurns(turns), 1)

      const secondBotTurn = evaluateAntiPingPong({
        owner,
        stream: dm,
        messageId: msg('bot_msg_2'),
        authorKind: 'bot',
        isSelf: false,
        text: '对方机器人自动回复',
        recentTurns: turns,
        nowMs: nowMs + 3_000,
      }, db)
      assert.equal(secondBotTurn.allowIntake, false)
      assert.equal(secondBotTurn.allowAutoReply, false)
      assert.equal(secondBotTurn.consecutiveBotTurns, 2)
      assert.equal(secondBotTurn.reason, 'consecutive_bot_turns')
    } finally {
      db.close()
    }
  })
})
