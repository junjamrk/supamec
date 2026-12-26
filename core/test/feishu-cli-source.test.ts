import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { it } from 'node:test'
import type { Runner } from '../../packs/feishu/adapters/commands.ts'
import { createFeishuCliTransport, FeishuCliSource, type FeishuCliTransport } from '../../packs/feishu/connectors/feishu-cli/connector.ts'
import { normalizeOfficialMessage, officialEdit, type OfficialMessage } from '../../packs/feishu/connectors/feishu-cli/normalize.ts'
import { FeishuNdjsonEventStreamSource } from '../../packs/feishu/connectors/feishu-cli/stream-source.ts'
import { PositionHistory } from '../../packs/feishu/connectors/feishu/history.ts'
import { changeSchema, formatRef, plainText, type Change, type Ref } from '../domain.ts'
import { until } from './default-install.ts'

const tenant = 'tenant-cn'
const ownerOpenId = 'ou_owner_01'
const appId = 'cli_a1b2c3d4'
const roomOcA = 'oc_room_alpha'
const roomOcB = 'oc_room_beta'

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

const ctx = { tenant, ownerOpenId, stream: ref('conversation', roomOcA) }
const createdMs = String(Date.parse('2026-12-03T08:15:30.456Z'))

it('a text message keeps who was mentioned, also when one key is the start of another', () => {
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

it('a card is readable and does not carry its hidden callback data', () => {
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

it('a rich text post keeps its links, mentions and images, without unsafe links', () => {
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

it('a recalled message loses its text, and an edited one shows the new text as an edit', () => {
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

  const row = officialRow({
    message_id: 'om_edit_1',
    create_time: createdMs,
    updated: true,
    body: { content: JSON.stringify({ text: 'edited text' }) },
  })
  const created = normalizeOfficialMessage(row, ctx)
  assert.equal(created.kind, 'message.created')
  assert.equal(plainText(created.content!), 'edited text')
  const edited = officialEdit(row, created)!
  assert.equal(edited.kind, 'message.edited')
  assert.equal(edited.target, created.id)
  assert.notEqual(edited.id, created.id)
  assert.equal(plainText(edited.content!), 'edited text')
})

it('a message type nobody knows yet is named, not shown as raw data', () => {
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

const from = '2026-12-03T01:00:00.000Z'
const to = '2026-12-03T02:00:00.000Z'
const row = (id: string, at: string) => officialRow({ message_id: id, create_time: String(Date.parse(at)) })
function source(transport: Partial<FeishuCliTransport> & Pick<FeishuCliTransport, 'exactHistory'>) {
  return new FeishuCliSource({ tenant, profile: 'default', appId, openId: ownerOpenId }, {
    async status() { return { appId, openId: ownerOpenId, grantedAt: '2026-12-03T00:00:00.000Z', available: true } },
    async listChats() { return { items: [{ chatId: roomOcA, kind: 'group', title: 'Alpha' }] } },
    ...transport,
  })
}

it('history is read page by page, only inside the asked time, and a hole in it is reported', async () => {
  const gap = { from: '2026-12-03T01:20:00.000Z', to: '2026-12-03T01:30:00.000Z', reason: 'rate_limit_partial_page' }
  const connector = source({ async exactHistory(_chat, _from, _to, page) {
    return page
      ? { items: [row('om_1', '2026-12-03T01:10:00.250Z'), row('om_before', '2026-12-03T00:59:59.999Z')] }
      : { items: [row('om_after', '2026-12-03T02:00:00.001Z'), row('om_2', '2026-12-03T01:40:00.500Z')], next: 'page-2', gaps: [gap] }
  } })
  await connector.streams()
  const first = await connector.backfill(ref('conversation', roomOcA), from, to)
  const second = await connector.backfill(ref('conversation', roomOcA), from, to, first.next)
  assert.deepEqual([...first.items, ...second.items].map(item => item.id), [ref('message', 'om_2'), ref('message', 'om_1')])
  assert.deepEqual(first.gaps, [gap])
  assert.equal(second.next, undefined)
})

it('history that could not be read is reported as missing, and nothing is read after the owner withdraws', async () => {
  let fails = true
  const connector = source({ async exactHistory() {
    if (fails) throw new Error('upstream 503')
    return { items: [row('om_1', '2026-12-03T01:30:00.000Z')] }
  } })
  const room = ref('conversation', roomOcA)
  await connector.streams()
  const failed = await connector.backfill(room, from, to)
  assert.deepEqual(failed.items, [])
  assert.deepEqual(failed.gaps.map(gap => [gap.from, gap.to]), [[from, to]])
  assert.deepEqual(await connector.status(), { link: 'degraded' })
  fails = false
  assert.equal((await connector.backfill(room, from, to)).items.length, 1)
  assert.deepEqual(await connector.status(), { link: 'online' })
  await connector.revoke()
  await assert.rejects(connector.me())
  await assert.rejects(connector.backfill(room, from, to))
})

it('through lark-cli, disbanded chats are left out and history stops at the asked time', async () => {
  const fromMs = Date.parse('2026-12-03T01:00:00.000Z')
  const toMs = Date.parse('2026-12-03T02:00:00.000Z')

  const runner: Runner = async (_command, args) => {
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

  const secretStderrRunner: Runner = async () => ({ exitCode: 1, stdout: '', stderr: 'TOP_SECRET_TOKEN_LEAK' })
  const failing = createFeishuCliTransport('work', secretStderrRunner)
  await assert.rejects(
    () => failing.status(),
    (err: unknown) => err instanceof Error && !err.message.includes('TOP_SECRET_TOKEN_LEAK'),
  )
})

it('reading a room again asks only for what is new, and misses nothing', async () => {
  const baseSec = 2_000_000_000
  const room = '222222'
  const rows = Array.from({ length: 25 }, (_, i) => ({
    msg_id: String(600001 + i),
    chat_id: room,
    from_id: '333333',
    position: i + 1,
    msg_type_name: 'TEXT',
    content: `row-${i + 1}`,
    scope: '',
    anchor: '',
    create_time: baseSec + i + 1,
  }))
  const requestedStarts: number[] = []
  const history = new PositionHistory({
    async history(_chat, range) {
      if (range.start === undefined) return rows.slice(-range.count)
      requestedStarts.push(range.start)
      return rows.filter(r => r.position >= range.start! && r.position < range.start! + range.count)
    },
    async messages() {
      return rows.slice(0, 10).map(r => ({ ...r, position: 0 }))
    },
  }, { tenant, ownerId: '111111' }, 10, 5)

  const t0 = new Date((baseSec + 1) * 1000).toISOString()
  const t1 = new Date((baseSec + 25) * 1000).toISOString()
  let pageToken: string | undefined
  const firstItems: Change[] = []
  do {
    const page = await history.read(room, t0, t1, 'grant-1', pageToken)
    assert.deepEqual(page.gaps, [])
    firstItems.push(...page.items)
    pageToken = page.next
  } while (pageToken)
  assert.equal(firstItems.length, 25)
  assert.deepEqual(requestedStarts, [1, 11, 21])

  // Append 2 new messages and perform incremental forward backfill
  rows.push(
    { msg_id: '600026', chat_id: room, from_id: '333333', position: 26, msg_type_name: 'TEXT', content: 'row-26', scope: '', anchor: '', create_time: baseSec + 26 },
    { msg_id: '600027', chat_id: room, from_id: '333333', position: 27, msg_type_name: 'TEXT', content: 'row-27', scope: '', anchor: '', create_time: baseSec + 27 },
  )
  requestedStarts.length = 0
  const t2 = new Date((baseSec + 27) * 1000).toISOString()
  const incPage = await history.read(room, new Date((baseSec + 20) * 1000).toISOString(), t2, 'grant-1')
  assert.deepEqual(incPage.gaps, [])
  assert.deepEqual(requestedStarts, [20])
  assert.equal(incPage.next, undefined)
  assert.ok(incPage.items.some(i => i.id === ref('message', '600026')))
  assert.ok(incPage.items.some(i => i.id === ref('message', '600027')))
})

it('a live message cut in the middle of a character, or without a last line break, arrives whole', async t => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), killed: false, kill: () => true })
  const received: string[] = []
  const live = new FeishuNdjsonEventStreamSource({
    tenant, fallbackTransitionMs: 5, spawnFn: () => child, onEvents: rows => { received.push(...rows.map(item => plainText(item.content!))) },
    backfillHandler: async () => ({ events: [], nextCursor: null }),
  })
  t.after(() => live.stop())
  live.start()
  const line = (id: string, text: string) => Buffer.from(JSON.stringify({
    id: ref('message', id), stream: ref('conversation', roomOcA), author: ref('participant', 'ou_1'), isSelf: false, authorKind: 'human',
    occurredAt: from, kind: 'message.created', content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] },
  }))
  const bytes = line('om_1', '测试中文分片')
  const middle = bytes.indexOf(Buffer.from('测试')) + 1
  child.stdout.write(bytes.subarray(0, middle))
  await new Promise(resolve => setImmediate(resolve))
  child.stdout.write(Buffer.concat([bytes.subarray(middle), Buffer.from('\n')]))
  child.stdout.write(line('om_2', 'last line'))
  await until(() => received.length === 1, 'the whole message')
  child.stdout.end()
  child.emit('exit', 0, null)
  await until(() => received.length === 2, 'the last line')
  assert.deepEqual(received, ['测试中文分片', 'last line'])
})
