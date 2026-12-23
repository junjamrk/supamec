import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { TestContext } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { buildFeishuReplayBundle } from '../../packs/feishu/connectors/feishu/bundle.ts'
import { feishuRef, normalizeFeishuLive, normalizeFeishuRow } from '../../packs/feishu/connectors/feishu/normalize.ts'
import { ReplayConnector } from '../connectors/replay.ts'
import { publicChangeSchema } from '../domain.ts'
import { createEngine } from '../main.ts'
import { loopbackClient } from './loopback.ts'

const ctx = { tenant: 'synthetic', ownerId: 'person-demo' }
const marker = 'INTERNAL_CALLBACK_SYNTHETIC_ONLY'
const id = '7450000000000000123', chat = '7450000000000000456'
const stream = feishuRef(ctx, 'conversation', chat)
const at = (sec: number) => new Date(sec * 1000).toISOString()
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
async function fixture(t: TestContext, messages = [row]) {
  const dir = await mkdtemp(join(tmpdir(), 'feishu-synthetic-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const mirrorDir = join(dir, 'mirror'), outputDir = join(dir, 'replay')
  await mkdir(mirrorDir)
  // Match recorder/raw.ts output: SQLite INTEGER is unquoted and bytes have $blob wrappers.
  const line = (value: unknown) => JSON.stringify(value).replaceAll('"' + id + '"', id).replaceAll('"' + chat + '"', chat)
  await writeFile(join(mirrorDir, 'messages.jsonl'), messages.map(line).join('\n') + '\n')
  await writeFile(join(mirrorDir, 'chats.jsonl'), line({ chat_id: chat, chat_name: '合成会话', chat_type: 2, unused: { $blob: 'QQ==' } }) + '\n')
  return { outputDir, mirrorDir, dir, context: ctx }
}

it('hydrates only matching watch events and agrees with recorder conversion and ReplayConnector backfill/watch', async t => {
  const f = await fixture(t)
  assert.deepEqual(await buildFeishuReplayBundle(f), { changes: 1, conversations: 1, participants: 1 })
  const calls: string[] = []
  const live = await collect(normalizeFeishuLive(events(), {
    async history(c, options) {
      calls.push('history'); assert.equal(c, chat); assert.deepEqual(options, { start: 2, count: 1 })
      return [{ ...row, chat_id: 'another-chat' }, { ...row, msg_id: 'another-message' }]
    },
    async messages(c, options) { calls.push('messages'); assert.equal(c, chat); assert.equal(options.limit, 100); return [row] },
  }, ctx))
  assert.deepEqual(calls, ['history', 'messages'])
  const replay = new ReplayConnector(f.outputDir, new VirtualClock(at(start + 1)))
  const backfill = (await replay.backfill(stream, at(start), at(start + 1))).items
  assert.equal(backfill.length, 1)
  const watch = replay.watch()
  try { assert.deepEqual((await watch.next()).value, backfill[0]) } finally { await watch.return!() }
  const change = publicChangeSchema.parse(live[0])
  assert.deepEqual(publicChangeSchema.parse(backfill[0]), change)
  assert.equal(change.id, feishuRef(ctx, 'message', id))
  assert.equal(change.isSelf, true)
  assert.deepEqual(change.content?.blocks[0], { type: 'card', title: '演示单', fields: [{ label: '状态', value: '已完成' }], body: [], links: [] })
  assert.equal((await replay.me()).owner, feishuRef(ctx, 'participant', ctx.ownerId))
  assert.equal((await replay.conversation(stream))?.kind, 'group')
  assert.deepEqual((await replay.probe(stream)).actions, {})
  assert.match(String(backfill[0]?.raw), new RegExp('"msg_id":' + id))
  assert.match(String(backfill[0]?.raw), new RegExp(marker))
  assert.doesNotMatch(JSON.stringify(change), new RegExp(marker))
  await assert.rejects(buildFeishuReplayBundle(f), /already exists/)
})

it('serves normalized structure in HTTP history and SSE without callback metadata or archived payload', { timeout: 8000 }, async t => {
  const f = await fixture(t)
  await buildFeishuReplayBundle(f)
  const request = await loopbackClient(t)
  const clock = new VirtualClock(at(start))
  const replay = new ReplayConnector(f.outputDir, clock)
  const engine = createEngine({ connectors: { replay }, capabilities: [], clock, dbPath: join(f.dir, 'state.sqlite'), apiPort: 0 })
  const url = await engine.start()
  const abort = new AbortController()
  try {
    const response = await request(url + '/api/events', { signal: abort.signal })
    assert.equal(response.headers.get('content-type'), 'text/event-stream')
    const reader = response.body!.getReader()
    await clock.advanceBy(1000)
    let sse = ''
    const decoder = new TextDecoder()
    while (!/event: change\.ingested\ndata: [^\n]+\n\n/u.test(sse)) {
      const chunk = await reader.read()
      assert.equal(chunk.done, false)
      sse += decoder.decode(chunk.value, { stream: true })
    }
    const result = await request(url + '/api/conversations/' + encodeURIComponent(stream) + '/messages')
    assert.equal(result.status, 200)
    const http = await result.text()
    for (const payload of [http, sse]) {
      assert.match(payload, /演示单/u)
      assert.match(payload, /已完成/u)
      assert.doesNotMatch(payload, new RegExp(marker + '|recorder_metadata|content_data|behaviors|"raw"|内部按钮'))
    }
    assert.equal(JSON.parse(http).items[0].id, feishuRef(ctx, 'message', id))
  } finally { abort.abort(); await engine.stop() }
})

it('ingests a hydrated SDK event through the engine watch port with empty backfill', async t => {
  const f = await fixture(t, [])
  await buildFeishuReplayBundle(f)
  const clock = new VirtualClock(at(start + 1))
  let historyCalls = 0
  class SyntheticSource extends ReplayConnector {
    override watch() {
      return normalizeFeishuLive(events(), {
        async history() { historyCalls++; return [row] },
        async messages() { assert.fail('Complete source history must not be fetched twice') },
      }, ctx)
    }
  }
  const source = new SyntheticSource(f.outputDir, clock)
  assert.deepEqual((await source.backfill(stream, at(start), at(start + 1))).items, [])
  const request = await loopbackClient(t)
  const engine = createEngine({ connectors: { syntheticLive: source }, capabilities: [], clock, dbPath: join(f.dir, 'live.sqlite'), apiPort: 0 })
  const url = await engine.start()
  try {
    await clock.advanceBy(0)
    const res = await request(url + '/api/conversations/' + encodeURIComponent(stream) + '/messages')
    assert.equal(res.status, 200)
    const serialized = await res.text()
    assert.deepEqual(JSON.parse(serialized).items.map((item: unknown) => publicChangeSchema.parse(item)),
      [{ ...publicChangeSchema.parse(normalizeFeishuRow(row, ctx)), conversationKind: 'group' }])
    assert.doesNotMatch(serialized, new RegExp(marker + '|recorder_metadata|content_data|behaviors|"raw"'))
    assert.equal(historyCalls, 1)
  } finally { await engine.stop() }
})

it('runs the bundle CLI against explicit recorder paths and produces a private read-only replay', async t => {
  const f = await fixture(t)
  const cli = fileURLToPath(new URL('../../packs/feishu/connectors/feishu/bundle.ts', import.meta.url))
  const result = spawnSync(process.execPath, [cli, f.mirrorDir, f.outputDir, ctx.tenant, ctx.ownerId], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), { changes: 1, conversations: 1, participants: 1 })
  const replay = new ReplayConnector(f.outputDir, new VirtualClock(at(start)))
  assert.deepEqual(await replay.write(stream, { kind: 'send', text: 'synthetic' }, 'k', (await replay.me()).grantVersion), { state: 'unsupported' })
})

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

it('orders equal-second rows by position and rejects a conflicting identity before publishing', async t => {
  const earlier = { ...row, msg_id: 'early', position: 1 }
  const f = await fixture(t, [row, earlier, earlier])
  const result = await buildFeishuReplayBundle(f)
  assert.equal(result.changes, 2)
  const rows = (await readFile(join(f.outputDir, 'changes.jsonl'), 'utf8')).trim().split('\n').map(s => JSON.parse(s))
  assert.deepEqual(rows.map(r => r.id), [feishuRef(ctx, 'message', 'early'), feishuRef(ctx, 'message', id)])
  const conflicting = await fixture(t, [row, { ...row, content: 'Other' }])
  await assert.rejects(buildFeishuReplayBundle(conflicting), /Conflicting message identity/)
  await assert.rejects(readFile(join(conflicting.outputDir, 'changes.jsonl')), { code: 'ENOENT' })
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
