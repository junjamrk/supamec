import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertReadOnly } from '../../packs/feishu/adapters/commands.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import type { Change, Op, Ref } from '../domain.ts'
import { probeSchema, writeResultSchema } from '../ports.ts'
import type { Link } from '../ports.ts'
import {
  buildFallbackSendCommand,
  executeFallbackWrite,
  feishuChatDeeplink,
} from '../../packs/feishu/connectors/feishu/fallback.ts'
import type { FallbackMessage, FallbackSendInput, FeishuFallbackClient } from '../../packs/feishu/connectors/feishu/fallback.ts'
import {
  createEchoHub,
  deriveFeishuIdempotencyKey,
  FeishuPermissionError,
  FeishuWriter,
  isPermissionError,
} from '../../packs/feishu/connectors/feishu/write.ts'
import type { FeishuBridge, FeishuWriteTransport, ReadbackMessage } from '../../packs/feishu/connectors/feishu/write.ts'

const tenant = 'acme'
const ownerId = '1001'
const otherId = '2002'
const chatId = '70001'
const openChatId = 'oc_abc123_XYZ'
const streamRef = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: chatId })
const ownerRef = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: ownerId })
const otherRef = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: otherId })
const msgRef = (id: string): Ref => formatRef({ platform: 'feishu', tenant, kind: 'message', nativeId: id })
const isoNow = '2026-12-04T00:00:00.000Z'
const uuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const bridgePath = fileURLToPath(new URL('../../packs/feishu/connectors/feishu/bridge.py', import.meta.url))

function flushMicrotasks(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

function makeChange(
  overrides: { id: Ref, kind: Change['kind'], stream?: Ref, author?: Ref, isSelf?: boolean, target?: Ref },
): Change {
  return {
    id: overrides.id,
    kind: overrides.kind,
    stream: overrides.stream ?? streamRef,
    author: overrides.author ?? ownerRef,
    occurredAt: isoNow,
    isSelf: overrides.isSelf ?? true,
    authorKind: 'human',
    ...(overrides.target !== undefined ? { target: overrides.target } : {}),
  }
}

interface HarnessOptions {
  link?: Link
  openChatAlias?: string | null
  openMessageAlias?: string | null
  withBridge?: boolean
  withFallback?: boolean
  echoTimeoutMs?: number
  onSend?: (chatId: string, body: { markdown: string }, options: { mentions?: string[], idempotencyKey: string }) => Promise<{ messageId: string }>
  onReply?: (chatId: string, messageId: string, body: { markdown: string }, options: { inThread?: boolean, mentions?: string[], idempotencyKey: string }) => Promise<{ messageId: string }>
  onRecall?: (chatId: string, messageId: string, options: { idempotencyKey: string }) => Promise<{ messageId?: string, recalled?: boolean }>
  onAddReaction?: (chatId: string, messageId: string, emoji: string) => Promise<{ ok: boolean, permissionDenied?: boolean }>
  onMarkRead?: (chatId: string, messageId: string) => Promise<{ ok: boolean, permissionDenied?: boolean }>
  onFallbackSend?: (input: FallbackSendInput) => Promise<{ messageId?: string }>
}

function setup(options: HarnessOptions = {}) {
  const clock = new VirtualClock(isoNow)
  const echoHub = createEchoHub()
  let link: Link = options.link ?? 'online'
  let revoked = false
  let grant = 'grant-v1'
  const readbackRows: ReadbackMessage[] = []
  const fallbackRows: FallbackMessage[] = []
  const sendCalls: { chatId: string, body: { markdown: string }, options: { mentions?: string[], idempotencyKey: string } }[] = []
  const replyCalls: { chatId: string, messageId: string, body: { markdown: string }, options: { inThread?: boolean, mentions?: string[], idempotencyKey: string } }[] = []
  const recallCalls: { chatId: string, messageId: string, options: { idempotencyKey: string } }[] = []
  const messagesCalls: { chatId: string, limit: number }[] = []
  const reactionCalls: { chatId: string, messageId: string, emoji: string }[] = []
  const markReadCalls: { chatId: string, messageId: string }[] = []
  const fallbackSendCalls: FallbackSendInput[] = []
  const fallbackReadCalls: { openChatId: string, limit: number }[] = []

  const transport: FeishuWriteTransport = {
    async send(chat, body, opts) {
      sendCalls.push({ chatId: chat, body, options: opts })
      if (options.onSend) return await options.onSend(chat, body, opts)
      return { messageId: `m_send_${sendCalls.length}` }
    },
    async reply(chat, messageId, body, opts) {
      replyCalls.push({ chatId: chat, messageId, body, options: opts })
      if (options.onReply) return await options.onReply(chat, messageId, body, opts)
      return { messageId: `m_reply_${replyCalls.length}` }
    },
    async recall(chat, messageId, opts) {
      recallCalls.push({ chatId: chat, messageId, options: opts })
      if (options.onRecall) return await options.onRecall(chat, messageId, opts)
      return { messageId, recalled: true }
    },
    async messages(chat, opts) {
      messagesCalls.push({ chatId: chat, limit: opts.limit })
      return readbackRows.slice(0, opts.limit)
    },
  }

  const bridge: FeishuBridge | undefined = options.withBridge === false
    ? undefined
    : {
        async addReaction(chat, messageId, emoji) {
          reactionCalls.push({ chatId: chat, messageId, emoji })
          if (options.onAddReaction) return await options.onAddReaction(chat, messageId, emoji)
          return { ok: true }
        },
        async markRead(chat, messageId) {
          markReadCalls.push({ chatId: chat, messageId })
          if (options.onMarkRead) return await options.onMarkRead(chat, messageId)
          return { ok: true }
        },
      }

  const fallback: FeishuFallbackClient | undefined = options.withFallback === false
    ? undefined
    : {
        async send(input) {
          fallbackSendCalls.push(input)
          if (options.onFallbackSend) return await options.onFallbackSend(input)
          return { messageId: `om_fb_${fallbackSendCalls.length}` }
        },
        async recentMessages(openId, limit) {
          fallbackReadCalls.push({ openChatId: openId, limit })
          return fallbackRows.slice(0, limit)
        },
      }

  const writer = new FeishuWriter({
    tenant,
    ownerId,
    grantVersion: () => grant,
    link: () => (revoked ? 'revoked' : link),
    isRevoked: () => revoked,
    resolveOpenChatId: id => (id === chatId ? (options.openChatAlias ?? null) : null),
    resolveOpenMessageId: () => options.openMessageAlias ?? null,
    transport,
    ...(bridge ? { bridge } : {}),
    ...(fallback ? { fallback } : {}),
    echoHub,
    clock,
    ...(options.echoTimeoutMs !== undefined ? { echoTimeoutMs: options.echoTimeoutMs } : {}),
  })

  return {
    clock,
    echoHub,
    writer,
    readbackRows,
    fallbackRows,
    sendCalls,
    replyCalls,
    recallCalls,
    messagesCalls,
    reactionCalls,
    markReadCalls,
    fallbackSendCalls,
    fallbackReadCalls,
    setLink(next: Link) { link = next },
    setGrant(next: string) { grant = next },
    revoke() { revoked = true },
  }
}

function runBridge(stdinLine: string): Promise<{ code: number | null, stdout: string, stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile('python3', [bridgePath], { timeout: 5000 }, (error, stdout, stderr) => {
      if (error) {
        if (typeof error.code !== 'number') {
          reject(error)
          return
        }
        resolve({ code: error.code, stdout, stderr })
        return
      }
      resolve({ code: 0, stdout, stderr })
    })
    child.stdin?.end(stdinLine)
  })
}

describe('deriveFeishuIdempotencyKey', () => {
  it('is deterministic, matches the SHA-256 RFC 4122 formula, and stays within 50 chars', () => {
    const fullKey = 'a'.repeat(64)
    const first = deriveFeishuIdempotencyKey(fullKey)
    const second = deriveFeishuIdempotencyKey(fullKey, 0)
    assert.equal(first, second)
    assert.equal(first.length, 36)
    assert.ok(first.length <= 50)
    assert.match(first, uuidV4Pattern)

    const hex = createHash('sha256').update(`${fullKey}:0`).digest('hex')
    const expected = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
    assert.equal(first, expected)
  })

  it('produces distinct UUIDs for different opIndex values and rejects invalid inputs', () => {
    const k0 = deriveFeishuIdempotencyKey('batch-1', 0)
    const k1 = deriveFeishuIdempotencyKey('batch-1', 1)
    const k2 = deriveFeishuIdempotencyKey('batch-1', 2)
    assert.equal(new Set([k0, k1, k2]).size, 3)

    assert.throws(() => deriveFeishuIdempotencyKey(''), TypeError)
    assert.throws(() => deriveFeishuIdempotencyKey('batch-1', -1), RangeError)
    assert.throws(() => deriveFeishuIdempotencyKey('batch-1', 1.5), RangeError)
    assert.throws(() => deriveFeishuIdempotencyKey('batch-1', Number.NaN), RangeError)
  })
})

describe('FeishuWriter online writes', () => {
  it('deduplicates concurrent and repeated writes with the same idempotency key', async () => {
    const h = setup()
    const op: Op = { kind: 'send', text: 'hello once', mentions: [otherRef] }
    const p1 = h.writer.write(streamRef, op, 'idem-dup', 'grant-v1')
    const p2 = h.writer.write(streamRef, op, 'idem-dup', 'grant-v1')
    await flushMicrotasks()
    assert.equal(h.sendCalls.length, 1)
    assert.deepEqual(h.sendCalls[0]?.options, {
      mentions: [otherId],
      idempotencyKey: deriveFeishuIdempotencyKey('idem-dup', 0),
    })

    h.echoHub.push(makeChange({ id: msgRef('m_send_1'), kind: 'message.created' }))
    const [r1, r2] = await Promise.all([p1, p2])
    assert.deepEqual(r1, { state: 'confirmed', receipt: msgRef('m_send_1') })
    assert.deepEqual(r2, r1)
    assert.ok(writeResultSchema.safeParse(r1).success)

    const r3 = await h.writer.write(streamRef, op, 'idem-dup', 'grant-v1')
    assert.deepEqual(r3, r1)
    assert.equal(h.sendCalls.length, 1)
  })

  it('confirms when echo arrives before transport.send promise settles', async () => {
    let pushEcho: (() => void) | undefined
    const h = setup({
      async onSend() {
        pushEcho?.()
        return { messageId: 'm_fast' }
      },
    })
    pushEcho = () => {
      h.echoHub.push(makeChange({ id: msgRef('m_fast'), kind: 'message.created' }))
    }
    const result = await h.writer.write(streamRef, { kind: 'send', text: 'fast' }, 'idem-fast', 'grant-v1')
    assert.deepEqual(result, { state: 'confirmed', receipt: msgRef('m_fast') })
    assert.equal(h.messagesCalls.length, 0)
  })

  it('confirms reply via matching owner echo and forwards inThread and mentions', async () => {
    const h = setup()
    const targetMsg = msgRef('m_parent')
    const pending = h.writer.write(
      streamRef,
      { kind: 'reply', text: 'reply text', target: targetMsg, inThread: true, mentions: [otherRef] },
      'idem-reply',
      'grant-v1',
    )
    await flushMicrotasks()
    assert.equal(h.replyCalls.length, 1)
    assert.equal(h.replyCalls[0]?.messageId, 'm_parent')
    assert.deepEqual(h.replyCalls[0]?.options, {
      inThread: true,
      mentions: [otherId],
      idempotencyKey: deriveFeishuIdempotencyKey('idem-reply', 0),
    })

    // Non-self echo with the same id must not confirm.
    h.echoHub.push(makeChange({ id: msgRef('m_reply_1'), kind: 'message.created', isSelf: false, author: otherRef }))
    await h.clock.advanceBy(5000)
    h.echoHub.push(makeChange({ id: msgRef('m_reply_1'), kind: 'message.created', isSelf: true, author: ownerRef }))
    const result = await pending
    assert.deepEqual(result, { state: 'confirmed', receipt: msgRef('m_reply_1') })
  })

  it('returns unsupported with deeplink when reply omits target message ref', async () => {
    const h = setup()
    const result = await h.writer.write(streamRef, { kind: 'reply', text: 'orphan' }, 'idem-no-target', 'grant-v1')
    assert.deepEqual(result, { state: 'unsupported', deeplink: feishuChatDeeplink(chatId) })
    assert.equal(h.replyCalls.length, 0)
  })

  it('confirms via reconcile after echo timeout when exact receipt appears in readback', async () => {
    const h = setup()
    h.readbackRows.push({ messageId: 'm_send_1', chatId, authorId: ownerId, text: 'delayed echo' })
    const pending = h.writer.write(streamRef, { kind: 'send', text: 'delayed echo' }, 'idem-timeout-ok', 'grant-v1')
    await flushMicrotasks()
    await h.clock.advanceBy(10_000)
    const result = await pending
    assert.deepEqual(result, { state: 'confirmed', receipt: msgRef('m_send_1') })
    assert.equal(h.sendCalls.length, 1)
    assert.equal(h.messagesCalls.length, 1)
    assert.equal(h.messagesCalls[0]?.limit, 20)
  })

  it('returns unknown without resending when echo times out and receipt is missing or duplicated by text', async () => {
    const h = setup()
    h.readbackRows.push(
      { messageId: 'm_other_1', chatId, authorId: ownerId, text: 'same text' },
      { messageId: 'm_other_2', chatId, authorId: ownerId, text: 'same text' },
    )
    const pending = h.writer.write(streamRef, { kind: 'send', text: 'same text' }, 'idem-ambig', 'grant-v1')
    await flushMicrotasks()
    await h.clock.advanceBy(10_000)
    assert.deepEqual(await pending, { state: 'unknown' })
    assert.equal(h.sendCalls.length, 1)

    // Repeating write on an unknown key must never resend.
    assert.deepEqual(await h.writer.write(streamRef, { kind: 'send', text: 'same text' }, 'idem-ambig', 'grant-v1'), { state: 'unknown' })
    assert.equal(h.sendCalls.length, 1)

    // Later reconcile confirms once exact receiptId appears.
    h.readbackRows.push({ messageId: 'm_send_1', chatId, authorId: ownerId, text: 'same text' })
    assert.deepEqual(await h.writer.reconcile('idem-ambig'), { state: 'confirmed', receipt: msgRef('m_send_1') })
    assert.equal(h.sendCalls.length, 1)
  })

  it('reconciles without resending when transport throws a transient error', async () => {
    const h = setup({
      async onSend() {
        throw new Error('ECONNRESET')
      },
    })
    h.readbackRows.push({ messageId: 'm_guess', chatId, authorId: ownerId, text: 'maybe sent' })
    const result = await h.writer.write(streamRef, { kind: 'send', text: 'maybe sent' }, 'idem-err', 'grant-v1')
    assert.deepEqual(result, { state: 'unknown' })
    assert.equal(h.sendCalls.length, 1)
    assert.equal(h.messagesCalls.length, 1)

    assert.deepEqual(await h.writer.write(streamRef, { kind: 'send', text: 'maybe sent' }, 'idem-err', 'grant-v1'), { state: 'unknown' })
    assert.equal(h.sendCalls.length, 1)
  })

  it('returns denied on explicit permission errors and classifies errors strictly', async () => {
    assert.equal(isPermissionError(new FeishuPermissionError()), true)
    assert.equal(isPermissionError({ code: 'permission_denied' }), true)
    assert.equal(isPermissionError({ code: 'rate_limited' }), false)
    assert.equal(isPermissionError(new Error('permission denied text only')), false)

    const h1 = setup({
      async onSend() {
        throw new FeishuPermissionError('missing scope')
      },
    })
    assert.deepEqual(await h1.writer.write(streamRef, { kind: 'send', text: 'no' }, 'idem-perm-1', 'grant-v1'), { state: 'denied' })

    const h2 = setup({
      async onSend() {
        throw { code: 'permission_denied' }
      },
    })
    assert.deepEqual(await h2.writer.write(streamRef, { kind: 'send', text: 'no' }, 'idem-perm-2', 'grant-v1'), { state: 'denied' })
  })

  it('denies writes after revoke and on stale grant while reconcile keeps prior confirmed results', async () => {
    const h = setup()
    const pending = h.writer.write(streamRef, { kind: 'send', text: 'before revoke' }, 'key-1', 'grant-v1')
    await flushMicrotasks()
    h.echoHub.push(makeChange({ id: msgRef('m_send_1'), kind: 'message.created' }))
    const confirmed = await pending
    assert.deepEqual(confirmed, { state: 'confirmed', receipt: msgRef('m_send_1') })

    assert.deepEqual(await h.writer.write(streamRef, { kind: 'send', text: 'wrong grant' }, 'key-stale', 'grant-old'), { state: 'denied' })
    assert.equal(h.sendCalls.length, 1)

    h.revoke()
    for (const key of ['key-1', 'key-2']) {
      assert.deepEqual(await h.writer.write(streamRef, { kind: 'send', text: 'after revoke' }, key, 'grant-v1'), { state: 'denied' })
    }
    assert.deepEqual(await h.writer.reconcile('key-1'), confirmed)
    assert.deepEqual(await h.writer.reconcile('never-seen'), { state: 'unknown' })
  })

  it('confirms recall via watch echo and via reconcile readback', async () => {
    const h = setup()
    const targetA = msgRef('m_rec_a')
    const pEcho = h.writer.write(streamRef, { kind: 'recall', target: targetA }, 'idem-rec-echo', 'grant-v1')
    await flushMicrotasks()
    h.echoHub.push(makeChange({ id: msgRef('m_rec_a#recalled'), kind: 'message.recalled', target: targetA }))
    assert.deepEqual(await pEcho, { state: 'confirmed', receipt: targetA })

    const targetB = msgRef('m_rec_b')
    h.readbackRows.push({ messageId: 'm_rec_b', chatId, authorId: ownerId, recalled: false })
    const pTimeout = h.writer.write(streamRef, { kind: 'recall', target: targetB }, 'idem-rec-readback', 'grant-v1')
    await flushMicrotasks()
    await h.clock.advanceBy(10_000)
    assert.deepEqual(await pTimeout, { state: 'unknown' })

    h.readbackRows[0] = { messageId: 'm_rec_b', chatId, authorId: ownerId, recalled: true }
    assert.deepEqual(await h.writer.reconcile('idem-rec-readback'), { state: 'confirmed', receipt: targetB })
    assert.equal(h.recallCalls.length, 2)

    const targetC = msgRef('m_rec_c')
    const hErr = setup({
      async onRecall() {
        throw new Error('ECONNRESET')
      },
    })
    hErr.readbackRows.push({ messageId: 'm_rec_c', chatId, authorId: ownerId, recalled: true })
    assert.deepEqual(
      await hErr.writer.write(streamRef, { kind: 'recall', target: targetC }, 'idem-rec-err', 'grant-v1'),
      { state: 'confirmed', receipt: targetC },
    )
    assert.equal(hErr.recallCalls.length, 1)
  })

  it('confirms react via bridge plus owner readback and returns unknown when readback misses', async () => {
    const h = setup()
    const target = msgRef('m_react')
    h.readbackRows.push({
      messageId: 'm_react',
      chatId,
      authorId: otherId,
      reactions: [{ emoji: 'THUMBSUP', authorId: otherId }],
    })
    assert.deepEqual(
      await h.writer.write(streamRef, { kind: 'react', emoji: 'THUMBSUP', target }, 'idem-react-miss', 'grant-v1'),
      { state: 'unknown' },
    )
    assert.equal(h.reactionCalls.length, 1)

    h.readbackRows[0] = {
      messageId: 'm_react',
      chatId,
      authorId: otherId,
      reactions: [
        { emoji: 'THUMBSUP', authorId: otherId },
        { emoji: 'THUMBSUP', authorId: ownerId },
      ],
    }
    assert.deepEqual(await h.writer.reconcile('idem-react-miss'), { state: 'confirmed', receipt: target })

    const hDenied = setup({
      async onAddReaction() {
        return { ok: false, permissionDenied: true }
      },
    })
    assert.deepEqual(
      await hDenied.writer.write(streamRef, { kind: 'react', emoji: 'OK', target }, 'idem-react-denied', 'grant-v1'),
      { state: 'denied' },
    )

    const hNotOk = setup({
      async onAddReaction() {
        return { ok: false }
      },
    })
    hNotOk.readbackRows.push({
      messageId: 'm_react',
      chatId,
      authorId: otherId,
      reactions: [{ emoji: 'OK', authorId: ownerId }],
    })
    assert.deepEqual(
      await hNotOk.writer.write(streamRef, { kind: 'react', emoji: 'OK', target }, 'idem-react-fail', 'grant-v1'),
      { state: 'unknown' },
    )
  })

  it('handles markRead via bridge for ok, permissionDenied, and failure', async () => {
    const target = msgRef('m_read')
    const hOk = setup()
    assert.deepEqual(
      await hOk.writer.write(streamRef, { kind: 'markRead', target }, 'idem-read-ok', 'grant-v1'),
      { state: 'confirmed', receipt: target },
    )
    assert.equal(hOk.markReadCalls.length, 1)

    const hDenied = setup({
      async onMarkRead() {
        return { ok: false, permissionDenied: true }
      },
    })
    assert.deepEqual(
      await hDenied.writer.write(streamRef, { kind: 'markRead', target }, 'idem-read-denied', 'grant-v1'),
      { state: 'denied' },
    )

    const hFail = setup({
      async onMarkRead() {
        return { ok: false }
      },
    })
    assert.deepEqual(
      await hFail.writer.write(streamRef, { kind: 'markRead', target }, 'idem-read-fail', 'grant-v1'),
      { state: 'unknown' },
    )
  })

  it('returns unsupported with deeplink for edit and reports accurate probes', async () => {
    const h = setup({ openChatAlias: openChatId })
    assert.deepEqual(
      await h.writer.write(streamRef, { kind: 'edit', text: 'updated', target: msgRef('m_1') }, 'idem-edit', 'grant-v1'),
      { state: 'unsupported', deeplink: feishuChatDeeplink(openChatId) },
    )

    const onlineProbe = await h.writer.probe(streamRef)
    assert.ok(probeSchema.safeParse(onlineProbe).success)
    assert.deepEqual(onlineProbe.actions, {
      send: 'user',
      reply: 'user',
      edit: 'deeplink',
      recall: 'user',
      react: 'user',
      markRead: 'user',
    })

    h.setLink('offline')
    const offlineProbe = await h.writer.probe(streamRef)
    assert.equal(offlineProbe.actions.send, 'user')
    assert.equal(offlineProbe.actions.recall, 'deeplink')

    h.revoke()
    assert.deepEqual(await h.writer.probe(streamRef), { live: 'none', history: 'none', actions: {} })

    const noBridge = setup({ withBridge: false })
    const noBridgeProbe = await noBridge.writer.probe(streamRef)
    assert.equal(noBridgeProbe.actions.react, 'deeplink')
    assert.equal(noBridgeProbe.actions.markRead, 'deeplink')
  })
})

describe('Feishu offline degraded fallback and argv guard', () => {
  it('uses fallback when offline with oc_ alias and marks result degraded', async () => {
    const h = setup({ link: 'offline', openChatAlias: openChatId })
    h.fallbackRows.push({ messageId: 'om_fb_1', isSelf: true, text: 'offline hi', chatId: openChatId })

    const sent = await h.writer.write(streamRef, { kind: 'send', text: 'offline hi' }, 'idem-fb-send', 'grant-v1')
    assert.deepEqual(sent, { state: 'confirmed', receipt: msgRef('om_fb_1'), degraded: true })
    assert.ok(writeResultSchema.safeParse(sent).success)
    assert.equal(h.sendCalls.length, 0)
    assert.equal(h.fallbackSendCalls.length, 1)
    assert.equal(h.fallbackSendCalls[0]?.idempotencyKey, deriveFeishuIdempotencyKey('idem-fb-send', 0))

    // Reply with om_ target uses fallback; numeric target without om_ alias returns unsupported.
    h.fallbackRows.push({ messageId: 'om_fb_2', isSelf: true, text: 'offline reply' })
    const replied = await h.writer.write(
      streamRef,
      { kind: 'reply', text: 'offline reply', target: msgRef('om_parent_9') },
      'idem-fb-reply',
      'grant-v1',
    )
    assert.deepEqual(replied, { state: 'confirmed', receipt: msgRef('om_fb_2'), degraded: true })
    assert.equal(h.fallbackSendCalls[1]?.replyMessageId, 'om_parent_9')

    const numericReply = await h.writer.write(
      streamRef,
      { kind: 'reply', text: 'no om id', target: msgRef('500001') },
      'idem-fb-reply-num',
      'grant-v1',
    )
    assert.deepEqual(numericReply, { state: 'unsupported', deeplink: feishuChatDeeplink(openChatId) })

    const recalled = await h.writer.write(
      streamRef,
      { kind: 'recall', target: msgRef('om_parent_9') },
      'idem-fb-recall',
      'grant-v1',
    )
    assert.deepEqual(recalled, { state: 'unsupported', deeplink: feishuChatDeeplink(openChatId) })
  })

  it('keeps fallback unknown on missing or ambiguous duplicate text without resending and reconciles later', async () => {
    const h = setup({ link: 'offline', openChatAlias: openChatId })
    h.fallbackRows.push(
      { messageId: 'om_dup_a', isSelf: true, text: 'dup' },
      { messageId: 'om_dup_b', isSelf: true, text: 'dup' },
    )
    const first = await h.writer.write(streamRef, { kind: 'send', text: 'dup' }, 'idem-fb-unk', 'grant-v1')
    assert.deepEqual(first, { state: 'unknown', degraded: true })
    assert.equal(h.fallbackSendCalls.length, 1)

    const retry = await h.writer.write(streamRef, { kind: 'send', text: 'dup' }, 'idem-fb-unk', 'grant-v1')
    assert.deepEqual(retry, { state: 'unknown', degraded: true })
    assert.equal(h.fallbackSendCalls.length, 1)

    h.fallbackRows.push({ messageId: 'om_fb_1', isSelf: true, text: 'dup' })
    assert.deepEqual(await h.writer.reconcile('idem-fb-unk'), {
      state: 'confirmed',
      receipt: msgRef('om_fb_1'),
      degraded: true,
    })

    const missingId = await executeFallbackWrite(
      {
        async send() { return {} },
        async recentMessages() { return [{ messageId: 'om_any', isSelf: true, text: 'hi' }] },
      },
      { tenant, openChatId, text: 'hi', idempotencyKey: deriveFeishuIdempotencyKey('k-missing', 0) },
    )
    assert.deepEqual(missingId, { state: 'unknown', degraded: true })

    const denied = await executeFallbackWrite(
      {
        async send() { throw { code: 'permission_denied' } },
        async recentMessages() { return [] },
      },
      { tenant, openChatId, text: 'hi', idempotencyKey: deriveFeishuIdempotencyKey('k', 0) },
    )
    assert.deepEqual(denied, { state: 'denied', degraded: true })
  })

  it('returns unsupported with numeric deeplink when offline without oc_ alias', async () => {
    const h = setup({ link: 'offline', openChatAlias: null })
    const result = await h.writer.write(streamRef, { kind: 'send', text: 'no alias' }, 'idem-no-alias', 'grant-v1')
    assert.deepEqual(result, {
      state: 'unsupported',
      deeplink: `https://applink.feishu.cn/client/chat/open?chatId=${chatId}`,
    })
    assert.equal(h.fallbackSendCalls.length, 0)
  })

  it('validates fallback command operands, deeplinks, and stays outside assertReadOnly', () => {
    const uuid = deriveFeishuIdempotencyKey('cmd-check', 0)
    const cmd = buildFallbackSendCommand({ openChatId, text: 'hello', idempotencyKey: uuid })
    assert.deepEqual(cmd, {
      command: 'lark-cli',
      args: ['im', '+messages-send', '--chat-id', openChatId, '--text', 'hello', '--idempotency-key', uuid, '--as', 'user', '--format', 'json'],
    })
    assert.throws(() => assertReadOnly(cmd.command, cmd.args))

    const replyCmd = buildFallbackSendCommand({
      openChatId,
      profile: 'work',
      replyMessageId: 'om_123-abc',
      inThread: true,
      text: 'line 1\nline 2',
      idempotencyKey: uuid,
    })
    assert.deepEqual(replyCmd, {
      command: 'lark-cli',
      args: [
        '--profile=work',
        'im',
        '+messages-reply',
        '--message-id',
        'om_123-abc',
        '--text',
        'line 1\nline 2',
        '--reply-in-thread',
        '--idempotency-key',
        uuid,
        '--as',
        'user',
        '--format',
        'json',
      ],
    })
    assert.throws(() => assertReadOnly(replyCmd.command, replyCmd.args))

    assert.throws(() => buildFallbackSendCommand({ openChatId: '70001', text: 'hi', idempotencyKey: uuid }), TypeError)
    assert.throws(() => buildFallbackSendCommand({ openChatId, text: '', idempotencyKey: uuid }), TypeError)
    assert.throws(() => buildFallbackSendCommand({ openChatId, text: 'a\0b', idempotencyKey: uuid }), TypeError)
    assert.throws(() => buildFallbackSendCommand({ openChatId, text: 'hi', idempotencyKey: '-bad' }), TypeError)
    assert.throws(() => buildFallbackSendCommand({ openChatId, text: 'hi', idempotencyKey: 'x'.repeat(51) }), TypeError)
    assert.throws(() => buildFallbackSendCommand({ openChatId, text: 'hi', idempotencyKey: 'has space' }), TypeError)
    assert.throws(() => buildFallbackSendCommand({ openChatId, text: 'hi', idempotencyKey: uuid, replyMessageId: '12345' }), TypeError)
    assert.throws(() => buildFallbackSendCommand({ openChatId, text: 'hi', idempotencyKey: uuid, profile: ' bad ' }), TypeError)

    assert.equal(feishuChatDeeplink(openChatId), `https://applink.feishu.cn/client/chat/open?openChatId=${openChatId}`)
    assert.equal(feishuChatDeeplink('70001'), 'https://applink.feishu.cn/client/chat/open?chatId=70001')
    assert.throws(() => feishuChatDeeplink('bad/id'), TypeError)
  })
})

describe('bridge.py validation', () => {
  it('rejects disallowed commands, missing fields, and invalid JSON without tracebacks', async () => {
    const badCmd = await runBridge(JSON.stringify({ cmd: 'send', chatId: '1', messageId: '2' }) + '\n')
    assert.equal(badCmd.code, 1)
    assert.equal(badCmd.stderr, '')
    assert.equal((JSON.parse(badCmd.stdout) as { error?: string }).error, 'invalid_command')

    const missingEmoji = await runBridge(JSON.stringify({ cmd: 'add_reaction', chatId: '1', messageId: '2' }) + '\n')
    assert.equal(missingEmoji.code, 1)
    assert.equal(missingEmoji.stderr, '')
    assert.equal((JSON.parse(missingEmoji.stdout) as { error?: string }).error, 'invalid_args')

    const badJson = await runBridge('{not json\n')
    assert.equal(badJson.code, 1)
    assert.equal(badJson.stderr, '')
    assert.equal((JSON.parse(badJson.stdout) as { error?: string }).error, 'invalid_json')
  })
})
