import assert from 'node:assert/strict'
import { it } from 'node:test'
import { feishuRef, normalizeFeishuLive, normalizeFeishuRow } from '../../packs/feishu/connectors/feishu/normalize.ts'

const ctx = { tenant: 'synthetic', ownerId: 'person-demo' }
const marker = 'INTERNAL_CALLBACK_SYNTHETIC_ONLY'
const id = '7450000000000000123', chat = '7450000000000000456'
const start = 1893456000
const row = { chat_id: chat, msg_id: id, sender_id: ctx.ownerId, sender_name: '演示人',
  create_time: start + 1, position: 2, msg_type_name: 'CARD', content: '[卡片] 演示单',
  content_data: { header: { title: { tag: 'plain_text', content: '演示单' } }, elements: [
    { tag: 'div', fields: [{ text: { tag: 'lark_md', content: '状态：已完成' } }] },
    { tag: 'button', text: { tag: 'plain_text', content: '内部按钮' }, behaviors: [
      { type: 'callback', value: { content: marker } },
    ] },
  ] }, recorder_metadata: marker }
const event = { chatId: chat, messageId: id, position: 2 }
async function* events() { yield event }
async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = []
  for await (const item of stream) items.push(item)
  return items
}

it('requires a matching hydrated source timestamp and merges history cards with mirror metadata', async () => {
  const reader = { async history() { return [{ ...row, chat_id: 'wrong' }] }, async messages() { return [] as unknown[] } }
  await assert.rejects(collect(normalizeFeishuLive(events(), reader, ctx)), /gap/)
  const redacted = { ...row, create_time: undefined, content_data: undefined }
  await assert.rejects(collect(normalizeFeishuLive(events(), { async history() { return [redacted] }, async messages() { return [] } }, ctx)), /create_time/)
  const result = await collect(normalizeFeishuLive(events(), {
    async history() { return [{ ...redacted, content: '[卡片] ' + JSON.stringify(row.content_data) }] },
    async messages() { return [{ ...row, content_data: undefined, content: 'short local preview' }] },
  }, ctx))
  assert.deepEqual(result[0]?.content, normalizeFeishuRow(row, ctx).content)
})

it('normalizes §7.6 message variants, preserves literal mentions, and handles unavailable attachment keys', () => {
  const blocks = (kind: string, data: unknown, content = '') => normalizeFeishuRow({ ...row, msg_type_name: kind, content_data: data, content }, ctx).content!.blocks
  const mention = { type: 'mention', ref: feishuRef(ctx, 'participant', 'p'), label: '@人' }
  assert.deepEqual(blocks('TEXT', { text: '[OK] @_p', mentions: [{ id: { open_id: 'p' }, key: '@_p', name: '@人' }] }), [
    { type: 'text', spans: [{ type: 'text', text: '[OK] ' }, mention] },
  ])
  assert.deepEqual(blocks('TEXT', {}, '文档 https://example.invalid'), [{ type: 'text', spans: [
    { type: 'text', text: '文档 ' }, { type: 'link', url: 'https://example.invalid', label: 'https://example.invalid' },
  ] }])
  const reply = normalizeFeishuRow({ ...row, root_id: 'thread', parent_id: 'parent' }, ctx)
  assert.equal(reply.thread, feishuRef(ctx, 'message', 'thread'))
  assert.deepEqual(reply.content?.blocks[0], { type: 'quote', ref: feishuRef(ctx, 'message', 'parent'), text: '' })
  assert.throws(() => normalizeFeishuRow({ ...row, msg_type_name: 'REACTION' }, ctx), /verified transport shape/)
  const post = { zh_cn: { content: [[{ tag: 'text', text: 'a' }, { tag: 'a', href: 'https://example.invalid', text: 'b' },
    { tag: 'at', user_id: 'p', user_name: '@人' }, { tag: 'a', href: 'javascript:marker', text: 'c' }]] } }
  assert.deepEqual(blocks('POST', post), [{ type: 'text', spans: [{ type: 'text', text: 'a' },
    { type: 'link', label: 'b', url: 'https://example.invalid' }, mention, { type: 'text', text: 'c' }] }])
  assert.deepEqual(blocks('FILE', { file_key: 'k', file_name: '演示表' }), [{ type: 'file', ref: feishuRef(ctx, 'entity', 'k'), name: '演示表' }])
  assert.deepEqual(blocks('IMAGE', {}), [{ type: 'image', ref: feishuRef(ctx, 'message', id) }])
  assert.deepEqual(blocks('TEXT', { text: '[表情]' }), [{ type: 'text', spans: [{ type: 'text', text: '[表情]' }] }])
  assert.deepEqual(blocks('STICKER', {}), [{ type: 'image', ref: feishuRef(ctx, 'message', id), alt: '[表情]' }])
  assert.deepEqual(blocks('MERGE_FORWARD', { messages: [{ msg_id: 'ch', content: '引述' }] }), [{ type: 'quote', ref: feishuRef(ctx, 'message', 'ch'), text: '引述' }])
  assert.deepEqual(blocks('MERGE_FORWARD', { count: 3 }), [{ type: 'system', text: '[合并转发 3 条]' }])
  assert.deepEqual(blocks('SHARE_CALENDAR_EVENT', { title: '会议', start_time: '10:00', location: '演示室' }), [
    { type: 'card', title: '会议', body: [], links: [], fields: [{ label: '时间', value: '10:00' }, { label: '地点', value: '演示室' }] },
  ])
  const recalled = normalizeFeishuRow({ ...row, msg_type_name: 'SYSTEM', content: '消息已撤回' }, ctx)
  assert.deepEqual([recalled.author, recalled.kind, recalled.id], [feishuRef(ctx, 'participant', 'system'), 'message.recalled', feishuRef(ctx, 'message', id + '#recalled')])
  assert.equal(normalizeFeishuRow({ ...row, msg_type_name: 'TEXT', content: '消息已撤回' }, ctx).kind, 'message.created')
  assert.doesNotMatch(JSON.stringify(blocks('FUTURE', {}, JSON.stringify(row.content_data))), new RegExp(marker))
})

it('uses only the authoritative payload of an online private push even when the local mirror has the same ID', async () => {
  const server = {...row,content_data:undefined}
  let mirrors = 0
  const reader = {
    async history(): Promise<unknown[]> { return [server] },
    async messages() { mirrors++; return [row] },
  }
  const [current] = await collect(normalizeFeishuLive(events(), reader, ctx, true))
  assert.deepEqual(current, normalizeFeishuRow(server,ctx))
  assert.equal(mirrors,0)
  reader.history = async()=>[{...server,create_time:undefined}]
  await assert.rejects(collect(normalizeFeishuLive(events(),reader,ctx,true)),/create_time/)
  reader.history = async()=>[server,{...server,content:'conflicting server row'}]
  await assert.rejects(collect(normalizeFeishuLive(events(),reader,ctx,true)),/could not be verified/)
  assert.equal(mirrors,0)
})
