import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { Runner } from '../adapters/commands.ts'
import { changeSchema, formatRef, plainText, type Change, type Ref } from '../domain.ts'
import type { Gap } from '../ports.ts'
import { createFeishuCliTransport, FeishuCliSource, type FeishuCliTransport } from '../connectors/feishu-cli/connector.ts'
import { computeAtMeCoverageDiff, messageFingerprint, reconcileCrossSpace, type StreamAliasMap } from '../connectors/feishu-cli/dedupe.ts'
import { normalizeOfficialMessage, officialMessageSchema, type OfficialMessage } from '../connectors/feishu-cli/normalize.ts'
import { runReadConnectorContract } from './connector-contract.ts'

const tenant = 'tenant-cn'
const ownerOpenId = 'ou_owner_01'
const appId = 'cli_a1b2c3d4'
const roomOcA = 'oc_room_alpha'
const roomOcB = 'oc_room_beta'
const roomOcC = 'oc_room_gamma'
const roomNumericA = '71000000001'

function ref(kind: 'conversation' | 'message' | 'participant' | 'entity', nativeId: string): Ref {
  return formatRef({ platform: 'feishu', tenant, kind, nativeId })
}

function officialRow(overrides: Partial<OfficialMessage> & Pick<OfficialMessage, 'message_id' | 'create_time'>): OfficialMessage {
  return {
    msg_type: 'text',
    sender: { id: 'ou_other_02', sender_type: 'user' },
    body: { content: JSON.stringify({ text: 'hello' }) },
    ...overrides,
  }
}

const contractFrom = '2026-12-03T01:00:00.000Z'
const contractTo = '2026-12-03T02:00:00.000Z'
const contractGap: Gap = {
  from: '2026-12-03T01:20:00.000Z',
  to: '2026-12-03T01:30:00.000Z',
  reason: 'rate_limit_partial_page',
}

runReadConnectorContract('FeishuCliSource', () => {
  const tBefore = String(Date.parse('2026-12-03T00:59:59.999Z'))
  const t1 = String(Date.parse('2026-12-03T01:10:00.250Z'))
  const t2 = String(Date.parse('2026-12-03T01:40:00.500Z'))
  const tAfter = String(Date.parse('2026-12-03T02:00:00.001Z'))

  const transport: FeishuCliTransport = {
    async status() {
      return { appId, openId: ownerOpenId, grantedAt: '2026-12-03T00:00:00.000Z', available: true }
    },
    async listChats(page) {
      if (!page) {
        return {
          items: [
            { chatId: roomOcA, kind: 'group', title: 'Alpha Group' },
            { chatId: roomOcB, kind: 'dm', title: 'Beta DM' },
          ],
          next: 'chats-page-2',
        }
      }
      if (page === 'chats-page-2') {
        return {
          items: [{ chatId: roomOcC, kind: 'topic', title: 'Gamma Topic' }],
        }
      }
      throw new Error(`Unexpected chat page: ${page}`)
    },
    async exactHistory(chatId, _fromMs, _toMs, page) {
      assert.equal(chatId, roomOcA)
      if (!page) {
        return {
          items: [
            officialRow({ message_id: 'om_after', create_time: tAfter }),
            officialRow({ message_id: 'om_msg_2', create_time: t2 }),
          ],
          next: 'hist-page-2',
          gaps: [contractGap],
        }
      }
      if (page === 'hist-page-2') {
        return {
          items: [
            officialRow({ message_id: 'om_msg_1', create_time: t1 }),
            officialRow({ message_id: 'om_before', create_time: tBefore }),
          ],
        }
      }
      throw new Error(`Unexpected history page: ${page}`)
    },
  }

  return {
    connector: new FeishuCliSource({ tenant, profile: 'default', appId, openId: ownerOpenId }, transport),
    async advanceBy() {},
    tickToFirst: 0,
    tickToRest: 0,
    pageStream: ref('conversation', roomOcA),
    gap: contractGap,
    window: {
      from: contractFrom,
      to: contractTo,
      ids: [ref('message', 'om_msg_2'), ref('message', 'om_msg_1')],
    },
  }
})

describe('normalizeOfficialMessage', () => {
  const ctx = { tenant, ownerOpenId, stream: ref('conversation', roomOcA) }
  const createdMs = String(Date.parse('2026-12-03T08:15:30.456Z'))

  it('normalizes text with mentions using longest-key match and skips mentions without open_id', () => {
    const change = normalizeOfficialMessage({
      message_id: 'om_text_1',
      msg_type: 'text',
      create_time: createdMs,
      sender: { id: ownerOpenId, sender_type: 'user' },
      body: { content: JSON.stringify({ text: '@_user_10 和 @_user_1 请协助 @_user_2' }) },
      parent_id: 'om_parent_1',
      root_id: 'om_root_1',
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_alice' }, name: 'Alice' },
        { key: '@_user_10', id: { open_id: 'ou_bob' }, name: '@Bob' },
        { key: '@_user_2', id: { user_id: 'u_no_open' }, name: 'NoOpen' },
      ],
    }, ctx)

    assert.ok(changeSchema.safeParse(change).success)
    assert.equal(change.kind, 'message.created')
    assert.equal(change.isSelf, true)
    assert.equal(change.authorKind, 'human')
    assert.equal(change.occurredAt, '2026-12-03T08:15:30.456Z')
    assert.equal(change.replyTo, ref('message', 'om_parent_1'))
    assert.equal(change.thread, ref('message', 'om_root_1'))
    assert.deepEqual(change.content, {
      blocks: [{
        type: 'text',
        spans: [
          { type: 'mention', ref: ref('participant', 'ou_bob'), label: '@Bob' },
          { type: 'text', text: ' 和 ' },
          { type: 'mention', ref: ref('participant', 'ou_alice'), label: '@Alice' },
          { type: 'text', text: ' 请协助 @_user_2' },
        ],
      }],
    })
    assert.equal(plainText(change.content!), '@Bob 和 @Alice 请协助 @_user_2')
  })

  it('falls back to plain text on malformed text JSON without throwing', () => {
    const change = normalizeOfficialMessage(officialRow({
      message_id: 'om_bad_json',
      create_time: createdMs,
      body: { content: 'plain text {not json' },
    }), ctx)

    assert.equal(plainText(change.content!), 'plain text {not json')
  })

  it('reuses normalizeFeishuCard for interactive messages and leaks zero raw JSON', () => {
    const secretCallbackToken = 'SECRET_CALLBACK_TOKEN_99182'
    const cardPayload = JSON.stringify({
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '审批提醒' } },
      body: {
        elements: [
          { tag: 'markdown', content: '申请人：张三\n请查看 [审批单](https://example.com/approval/42)' },
          {
            tag: 'button',
            action_type: 'callback',
            text: { tag: 'plain_text', content: '同意' },
            behaviors: [{ type: 'callback', value: { secret: secretCallbackToken } }],
          },
        ],
      },
    })

    const change = normalizeOfficialMessage({
      message_id: 'om_card_1',
      msg_type: 'interactive',
      create_time: createdMs,
      sender: { id: 'cli_bot_01', sender_type: 'app' },
      body: { content: cardPayload },
    }, ctx)

    assert.ok(changeSchema.safeParse(change).success)
    assert.equal(change.authorKind, 'bot')
    assert.equal(change.isSelf, false)
    const block = change.content?.blocks[0]
    if (block?.type !== 'card') assert.fail('Expected interactive message to normalize to a card block')
    assert.equal(block.title, '审批提醒')
    assert.deepEqual(block.fields, [{ label: '申请人', value: '张三' }])
    assert.deepEqual(block.links, [{ label: '审批单', url: 'https://example.com/approval/42' }])
    const serialized = JSON.stringify(change)
    assert.equal(serialized.includes(secretCallbackToken), false)
    assert.equal(serialized.includes('"schema":"2.0"'), false)
  })

  it('normalizes post messages with safe links, mentions, and inline images', () => {
    const change = normalizeOfficialMessage({
      message_id: 'om_post_1',
      msg_type: 'post',
      create_time: createdMs,
      sender: { id: 'ou_writer', sender_type: 'user' },
      body: {
        content: JSON.stringify({
          zh_cn: {
            title: '发布通知',
            content: [[
              { tag: 'text', text: '详情见 ' },
              { tag: 'a', text: '文档', href: 'https://example.com/doc' },
              { tag: 'a', text: '危险链接', href: 'javascript:alert(1)' },
              { tag: 'at', user_id: 'ou_reviewer', user_name: 'Reviewer' },
              { tag: 'img', image_key: 'img_v3_001' },
              { tag: 'text', text: '完毕' },
            ]],
          },
        }),
      },
    }, ctx)

    assert.ok(changeSchema.safeParse(change).success)
    assert.deepEqual(change.content, {
      blocks: [
        { type: 'text', spans: [{ type: 'text', text: '发布通知' }] },
        {
          type: 'text',
          spans: [
            { type: 'text', text: '详情见 ' },
            { type: 'link', label: '文档', url: 'https://example.com/doc' },
            { type: 'text', text: '危险链接' },
            { type: 'mention', ref: ref('participant', 'ou_reviewer'), label: '@Reviewer' },
          ],
        },
        { type: 'image', ref: ref('entity', 'img_v3_001') },
        { type: 'text', spans: [{ type: 'text', text: '完毕' }] },
      ],
    })
  })

  it('normalizes image, file, and system messages', () => {
    const image = normalizeOfficialMessage(officialRow({
      message_id: 'om_img_1',
      msg_type: 'image',
      create_time: createdMs,
      body: { content: JSON.stringify({ image_key: 'img_key_abc' }) },
    }), ctx)
    assert.deepEqual(image.content, {
      blocks: [{ type: 'image', ref: ref('entity', 'img_key_abc') }],
    })

    const file = normalizeOfficialMessage(officialRow({
      message_id: 'om_file_1',
      msg_type: 'file',
      create_time: createdMs,
      body: { content: JSON.stringify({ file_key: 'file_key_xyz', file_name: 'report.pdf' }) },
    }), ctx)
    assert.deepEqual(file.content, {
      blocks: [{ type: 'file', ref: ref('entity', 'file_key_xyz'), name: 'report.pdf' }],
    })

    const sys = normalizeOfficialMessage(officialRow({
      message_id: 'om_sys_1',
      msg_type: 'system',
      create_time: createdMs,
      sender: { id: 'system_0', sender_type: 'unknown' },
      body: { content: JSON.stringify({ template: '{from_user} 邀请了 {to_chatters}', from_user: ['张三'], to_chatters: ['李四'] }) },
    }), ctx)
    assert.equal(sys.authorKind, 'human')
    assert.deepEqual(sys.content, {
      blocks: [{ type: 'system', text: '张三 邀请了 李四' }],
    })
  })

  it('maps deleted to message.recalled with no content and updated to message.edited', () => {
    const recalled = normalizeOfficialMessage(officialRow({
      message_id: 'om_del_1',
      create_time: createdMs,
      deleted: true,
      updated: true,
      body: { content: JSON.stringify({ text: 'secret withdrawn text' }) },
    }), ctx)
    assert.equal(recalled.kind, 'message.recalled')
    assert.equal('content' in recalled, false)
    assert.equal(JSON.stringify(recalled).includes('secret withdrawn text'), false)

    const edited = normalizeOfficialMessage(officialRow({
      message_id: 'om_edit_1',
      create_time: createdMs,
      updated: true,
      body: { content: JSON.stringify({ text: 'edited text' }) },
    }), ctx)
    assert.equal(edited.kind, 'message.edited')
    assert.equal(plainText(edited.content!), 'edited text')
  })

  it('emits a system placeholder for unknown msg_type without leaking raw JSON', () => {
    const change = normalizeOfficialMessage(officialRow({
      message_id: 'om_unk_1',
      msg_type: 'hongbao',
      create_time: createdMs,
      body: { content: JSON.stringify({ secret_amount: 888 }) },
    }), ctx)
    assert.deepEqual(change.content, {
      blocks: [{ type: 'system', text: '[不支持的消息类型: hongbao]' }],
    })
    assert.equal(JSON.stringify(change).includes('secret_amount'), false)
  })

  it('rejects malformed official rows at schema boundary', () => {
    assert.equal(officialMessageSchema.safeParse({
      message_id: '12345',
      msg_type: 'text',
      create_time: createdMs,
      sender: { id: 'ou_1', sender_type: 'user' },
      body: { content: '{}' },
    }).success, false)

    assert.equal(officialMessageSchema.safeParse({
      message_id: 'om_short_ts',
      msg_type: 'text',
      create_time: '1764749730',
      sender: { id: 'ou_1', sender_type: 'user' },
      body: { content: '{}' },
    }).success, false)
  })
})

describe('FeishuCliSource degraded behavior and lifecycle', () => {
  it('enforces read-only capabilities, alias resolution, degraded backfill gaps, and revocation', async () => {
    let failHistory = false
    let available = true
    const seenChatIds: string[] = []

    const transport: FeishuCliTransport = {
      async status() {
        return { appId, openId: ownerOpenId, grantedAt: '2026-12-03T00:00:00.000Z', available }
      },
      async listChats() {
        return {
          items: [
            { chatId: roomOcA, kind: 'group', title: 'Mapped Room' },
            { chatId: roomOcB, kind: 'dm', title: 'Unmapped DM' },
          ],
        }
      },
      async exactHistory(chatId) {
        seenChatIds.push(chatId)
        if (failHistory) throw new Error('upstream 503')
        return {
          items: [
            officialRow({
              message_id: 'om_in_range',
              create_time: String(Date.parse('2026-12-03T01:30:00.000Z')),
              body: { content: JSON.stringify({ text: 'recovered' }) },
            }),
          ],
        }
      },
    }

    const source = new FeishuCliSource({
      tenant,
      profile: 'work',
      appId,
      openId: ownerOpenId,
      confirmedAliases: new Map([[roomOcA, roomNumericA]]),
    }, transport)

    assert.equal(source.archiveAccess, 'private')
    assert.deepEqual(await source.probe(ref('conversation', roomOcA)), { live: 'none', history: 'range', actions: {} })
    assert.deepEqual(await source.status(), { link: 'online' })

    const watched: Change[] = []
    for await (const item of source.watch()) watched.push(item)
    assert.deepEqual(watched, [])

    assert.deepEqual(await source.write(ref('conversation', roomOcA), { kind: 'send', text: 'hi' }, 'k1', 'g1'), { state: 'unsupported' })
    assert.deepEqual(await source.reconcile('k1'), { state: 'unknown' })

    await source.streams()
    assert.equal(await source.resolve(ref('conversation', roomOcA)), ref('conversation', roomNumericA))
    assert.equal(await source.resolve(ref('conversation', roomNumericA)), ref('conversation', roomNumericA))
    assert.equal(await source.resolve(ref('conversation', roomOcB)), ref('conversation', roomOcB))
    assert.equal(await source.resolve(ref('conversation', roomOcC)), null)
    assert.deepEqual(await source.conversation(ref('conversation', roomNumericA)), {
      ref: ref('conversation', roomNumericA),
      kind: 'group',
      title: 'Mapped Room',
    })

    const viaCanonical = await source.backfill(ref('conversation', roomNumericA), contractFrom, contractTo)
    assert.deepEqual(seenChatIds, [roomOcA])
    assert.equal(viaCanonical.items.length, 1)
    assert.equal(viaCanonical.items[0]?.stream, ref('conversation', roomNumericA))

    failHistory = true
    const degraded = await source.backfill(ref('conversation', roomOcA), contractFrom, contractTo)
    assert.deepEqual(degraded.items, [])
    assert.equal(degraded.gaps.length, 1)
    assert.equal(degraded.gaps[0]?.from, contractFrom)
    assert.equal(degraded.gaps[0]?.to, contractTo)
    assert.match(degraded.gaps[0]!.reason, /upstream 503/)
    assert.deepEqual(await source.status(), { link: 'degraded' })

    failHistory = false
    await source.backfill(ref('conversation', roomOcA), contractFrom, contractTo)
    assert.deepEqual(await source.status(), { link: 'online' })

    available = false
    await assert.rejects(() => source.me())
    assert.deepEqual(await source.status(), { link: 'offline' })
    available = true

    await source.revoke()
    assert.deepEqual(await source.status(), { link: 'revoked' })
    assert.equal(await source.conversation(ref('conversation', roomOcA)), null)
    await assert.rejects(() => source.me())
    failHistory = true
    await assert.rejects(() => source.backfill(ref('conversation', roomOcA), contractFrom, contractTo))
  })

  it('builds allowlisted commands in createFeishuCliTransport and stops paging past fromMs', async () => {
    const calls: Array<{ command: string, args: readonly string[] }> = []
    const fromMs = Date.parse('2026-12-03T01:00:00.000Z')
    const toMs = Date.parse('2026-12-03T02:00:00.000Z')

    const runner: Runner = async (command, args) => {
      calls.push({ command, args })
      if (args.includes('auth')) {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            appId,
            identities: { user: { available: true, openId: ownerOpenId, grantedAt: '2026-12-03T00:00:00.000Z', scope: 'im:message:readonly' } },
          }),
        }
      }
      if (args.includes('+chat-list')) {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            identity: 'user',
            data: {
              has_more: false,
              chats: [
                { chat_id: roomOcA, name: 'Room A', chat_mode: 'group', chat_status: 'normal' },
                { chat_id: roomOcB, name: 'Disbanded', chat_mode: 'group', chat_status: 'disbanded' },
              ],
            },
          }),
        }
      }
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          identity: 'user',
          data: {
            code: 0,
            data: {
              has_more: true,
              page_token: 'next-older-page',
              items: [
                officialRow({ message_id: 'om_hit', chat_id: roomOcA, create_time: String(fromMs + 5_000) }),
                officialRow({ message_id: 'om_too_old', chat_id: roomOcA, create_time: String(fromMs - 1) }),
              ],
            },
          },
        }),
      }
    }

    const transport = createFeishuCliTransport('work', runner)
    const st = await transport.status()
    assert.equal(st.available, true)
    assert.equal(st.openId, ownerOpenId)

    const rooms = await transport.listChats()
    assert.deepEqual(rooms, { items: [{ chatId: roomOcA, kind: 'group', title: 'Room A' }] })

    const page = await transport.exactHistory(roomOcA, fromMs, toMs)
    assert.deepEqual(page.items.map(item => item.message_id), ['om_hit'])
    assert.equal(page.next, undefined)
    assert.equal(calls.length, 3)
    assert.equal(calls[2]?.command, 'lark-cli')
    assert.ok(calls[2]?.args.includes('/open-apis/im/v1/messages'))

    const secretStderrRunner: Runner = async () => ({ exitCode: 1, stdout: '', stderr: 'TOP_SECRET_TOKEN_LEAK' })
    const failing = createFeishuCliTransport('work', secretStderrRunner)
    await assert.rejects(
      () => failing.status(),
      (err: unknown) => err instanceof Error && !err.message.includes('TOP_SECRET_TOKEN_LEAK'),
    )
  })
})

describe('reconcileCrossSpace and computeAtMeCoverageDiff', () => {
  const canonicalRef = ref('conversation', roomNumericA)
  const confirmedOcRef = ref('conversation', roomOcA)
  const unconfirmedOcRef = ref('conversation', roomOcB)
  const aliases: StreamAliasMap = new Map([[confirmedOcRef, canonicalRef]])

  function makeChange(id: string, stream: Ref, occurredAt: string, text: string | null, kind: Change['kind'] = 'message.created'): Change {
    return {
      id: ref('message', id),
      kind,
      stream,
      author: ref('participant', id.startsWith('om_') ? 'ou_sender' : '9001'),
      occurredAt,
      isSelf: false,
      authorKind: 'human',
      ...(text === null ? {} : { content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] } }),
    }
  }

  it('merges strict 1-to-1 matches on confirmed alias with traceable evidence', () => {
    const nativeMsg = makeChange('700001', canonicalRef, '2026-12-03T05:00:10.000Z', '下午两点开会')
    const officialMsg = makeChange('om_001', confirmedOcRef, '2026-12-03T05:00:10.987Z', '  下午两点开会 ')
    const result = reconcileCrossSpace([nativeMsg], [officialMsg], aliases)

    assert.equal(result.matches.length, 1)
    assert.deepEqual(result.matches[0], {
      canonicalStream: canonicalRef,
      nativeId: nativeMsg.id,
      officialId: officialMsg.id,
      second: Math.floor(Date.parse('2026-12-03T05:00:10.000Z') / 1000),
      textDigest: messageFingerprint(nativeMsg)!.textDigest,
      basis: 'confirmed-stream-second-digest-1to1',
    })
    assert.deepEqual(result.uniqueOfficial, [])
    assert.deepEqual(result.ambiguousOfficial, [])
    assert.deepEqual(result.unmappedOfficial, [])
  })

  it('preserves duplicate same-second texts as ambiguousOfficial without dropping any message', () => {
    const n1 = makeChange('700010', canonicalRef, '2026-12-03T05:01:00.000Z', '收到')
    const n2 = makeChange('700011', canonicalRef, '2026-12-03T05:01:00.000Z', '收到')
    const o1 = makeChange('om_010', confirmedOcRef, '2026-12-03T05:01:00.120Z', '收到')
    const o2 = makeChange('om_011', confirmedOcRef, '2026-12-03T05:01:00.890Z', '收到')

    const twoByTwo = reconcileCrossSpace([n1, n2], [o1, o2], aliases)
    assert.deepEqual(twoByTwo.matches, [])
    assert.deepEqual(twoByTwo.ambiguousOfficial.map(c => c.id), [o1.id, o2.id])

    const oneByTwo = reconcileCrossSpace([n1], [o1, o2], aliases)
    assert.deepEqual(oneByTwo.matches, [])
    assert.deepEqual(oneByTwo.ambiguousOfficial.map(c => c.id), [o1.id, o2.id])

    const twoByOne = reconcileCrossSpace([n1, n2], [o1], aliases)
    assert.deepEqual(twoByOne.matches, [])
    assert.deepEqual(twoByOne.ambiguousOfficial.map(c => c.id), [o1.id])
  })

  it('excludes duplicate ID collisions, separates unmapped streams, and keeps distinct or non-fingerprinted rows unique', () => {
    const dupNativeA = makeChange('700020', canonicalRef, '2026-12-03T05:02:00.000Z', '碰撞文本')
    const dupNativeB = makeChange('700020', canonicalRef, '2026-12-03T05:02:00.000Z', '碰撞文本')
    const officialHitDup = makeChange('om_020', confirmedOcRef, '2026-12-03T05:02:00.500Z', '碰撞文本')

    const nativeOtherSec = makeChange('700030', canonicalRef, '2026-12-03T05:03:00.000Z', '同文案不同秒')
    const officialDiffSec = makeChange('om_030', confirmedOcRef, '2026-12-03T05:03:01.000Z', '同文案不同秒')
    const officialDiffText = makeChange('om_031', confirmedOcRef, '2026-12-03T05:03:00.400Z', '不同文案')
    const officialRecalled = makeChange('om_032', confirmedOcRef, '2026-12-03T05:03:00.400Z', null, 'message.recalled')
    const officialUnmapped = makeChange('om_040', unconfirmedOcRef, '2026-12-03T05:03:00.000Z', '同文案不同秒')

    assert.equal(messageFingerprint(officialRecalled), null)
    assert.equal(messageFingerprint(makeChange('om_empty', confirmedOcRef, '2026-12-03T05:03:00.000Z', '   ')), null)

    const result = reconcileCrossSpace(
      [dupNativeA, dupNativeB, nativeOtherSec],
      [officialHitDup, officialDiffSec, officialDiffText, officialRecalled, officialUnmapped],
      aliases,
    )

    assert.deepEqual(result.matches, [])
    assert.deepEqual(result.ambiguousOfficial.map(c => c.id), [officialHitDup.id])
    assert.deepEqual(result.uniqueOfficial.map(c => c.id), [officialDiffSec.id, officialDiffText.id, officialRecalled.id])
    assert.deepEqual(result.unmappedOfficial.map(c => c.id), [officialUnmapped.id])
  })

  it('computes @me coverage diffs accurately and rejects invalid inputs', () => {
    const window = { from: '2026-12-02T00:00:00.000Z', to: '2026-12-03T00:00:00.000Z' }
    assert.deepEqual(computeAtMeCoverageDiff(7, 10, window), {
      window,
      nativeCount: 7,
      officialCount: 10,
      delta: 3,
      hasGap: true,
    })
    assert.deepEqual(computeAtMeCoverageDiff(10, 10, window), {
      window,
      nativeCount: 10,
      officialCount: 10,
      delta: 0,
      hasGap: false,
    })
    assert.deepEqual(computeAtMeCoverageDiff(12, 10, window), {
      window,
      nativeCount: 12,
      officialCount: 10,
      delta: -2,
      hasGap: false,
    })
    assert.throws(() => computeAtMeCoverageDiff(-1, 2, window), RangeError)
    assert.throws(() => computeAtMeCoverageDiff(1, 2, { from: window.to, to: window.from }), RangeError)
  })
})
