import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { SourceDelivery } from '../connectors/source-delivery.ts'
import type { Change, Ref } from '../domain.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { createLarkAgentSource } from '../../packs/office-sources/lark-agent.ts'
import { SlackUserConnector } from '../../packs/slack/connector.ts'
import { slackReadScopes, slackWriteScope } from '../../packs/slack/manifest.ts'

/** 本机内存里的保管库，隔离检查不写任何真实凭据。 */
function vault() {
  const data = new Map<string, string>()
  return {
    getSecret: (key: string) => data.get(key) ?? null,
    setSecret: (key: string, value: string) => { data.set(key, value) },
    deleteSecret: (key: string) => { data.delete(key) },
    hasSecret: (key: string) => data.has(key),
  }
}

/** 一个按位置回答历史的 LarkAgentX 客户端，记录每次历史请求的起点。 */
function larkClient(now: () => number) {
  const rows: Record<string, unknown>[] = []
  const calls: (number | 'tail')[] = []
  const client = {
    async me() { return { account: 'default', region: 'feishu', hasLogin: true, userId: '11' } },
    async chats() { return [{ chatId: '42', type: 1, name: 'Lin' }] },
    async history(_room: string, { start, count }: { start?: number; count: number }) {
      calls.push(start ?? 'tail')
      return start === undefined ? rows.slice(-count) : rows.slice(start - 1, start - 1 + count)
    },
    async messages(_room: string, { limit }: { limit: number }) { return rows.slice(-limit) },
    async *listen() {},
    close() {},
    async send() { return { messageId: '0' } },
  }
  const post = () => {
    const position = rows.length + 1
    rows.push({ chat_id: '42', msg_id: String(1000 + position), sender_id: '12', sender_name: 'Lin',
      msg_type_name: 'TEXT', content: 'm' + position, position, create_time: Math.floor(now() / 1000) })
    return rows.at(-1)!
  }
  return { client, rows, calls, post }
}

describe('来源自己回答队尾', () => {
  it('繁忙会话里仍答得出队尾，而且不动增量续读的位置', async () => {
    let now = Date.parse('2026-12-10T04:10:00.000Z')
    const clock = { now: () => new Date(now) }
    const source = larkClient(() => now)
    const adapter = createLarkAgentSource(() => source.client as never)
    const keys = vault()
    await adapter.setup!.submit({ account: 'default' }, { vault: keys } as never)
    const connector = await adapter.connect({ live: false, writeEnabled: true, owner: 'o', clock, vault: keys } as never)
    const [room] = (await connector.streams()).items
    assert.ok(room)
    const { owner: member, grantVersion: version } = await connector.me()
    const iso = (ms: number) => new Date(ms).toISOString()

    for (let i = 0; i < 20; i += 1) { now += 1000; source.post() }
    let page: string | undefined
    do { page = (await connector.backfill(room, iso(now - 86_400_000), iso(now), page)).next } while (page)

    const link = { adapter, connector, member, version, installation: 'i1', writable: true }
    const route = await new SourceDelivery(link as never, clock as never, new OutboundChannelRouter()).route(room)
    const head = async () => {
      const last = source.rows.at(-1)!
      const row = { id: 'ref:feishu/local/message/' + last.msg_id as Ref, stream: room,
        kind: 'message.created', occurredAt: iso(Number(last.create_time) * 1000) } as Change
      return route.confirmHead(row)
    }
    assert.equal(await head(), true, '刚同步完就该答得出队尾')

    // 同一会话里又来了 130 条实时消息，按位置翻页会一直看到下一页。
    for (let i = 0; i < 130; i += 1) { now += 1000; source.post() }
    assert.equal(await head(), true, '繁忙会话同样要答得出队尾')
    assert.equal(await head(), true, '再问一次仍然成立')

    // 问过队尾之后，普通的补读仍从保存的位置继续，不从头重读整个会话。
    now += 60_000
    source.calls.length = 0
    do { page = (await connector.backfill(room, iso(now - 120_000), iso(now), page)).next } while (page)
    assert.ok(source.calls.length > 0, '补读应当读过历史')
    assert.ok(source.calls.every(start => start === 'tail' || start > 1),
      '问过队尾之后，补读仍应从保存的位置继续，不回到位置 1：' + JSON.stringify(source.calls))
  })
})

describe('最新的一条在线程里', () => {
  it('Slack 的线程回复也能确认是队尾，更新的室内消息仍拦住', async () => {
    const now = Date.parse('2026-12-10T04:10:00.000Z')
    const ts = (ms: number) => (ms / 1000).toFixed(6)
    const root = { type: 'message', channel: 'DPEER1', user: 'UPEER', ts: ts(now - 3_600_000), text: 'root', team: 'T1' }
    const reply = { ...root, ts: ts(now - 5_000), text: '封面是什么颜色？', thread_ts: root.ts }
    const later = { ...root, ts: ts(now - 1_000), text: '另说一句。' }
    let roomRows: Record<string, unknown>[] = [root]
    const api = {
      async call(method: string, args: Record<string, string> = {}) {
        const inWindow = (m: { ts: string }) => Number(m.ts) >= Number(args.oldest) && Number(m.ts) <= Number(args.latest)
        if (method === 'auth.test') {
          return { ok: true, team_id: 'T1', user_id: 'UME', response_metadata: { scopes: [...slackReadScopes, slackWriteScope] } }
        }
        if (method === 'conversations.info') return { ok: true, channel: { id: 'DPEER1', is_im: true, user: 'UPEER' } }
        if (method === 'users.info') return { ok: true, user: { id: args.user, team_id: 'T1', profile: { display_name: 'Lin' } } }
        // 房间历史不列线程里的回复，只报根消息及其最后一条回复的时刻。
        if (method === 'conversations.history') {
          return { ok: true, has_more: false, messages: roomRows.filter(inWindow as never)
            .map(m => (m === root ? { ...root, thread_ts: root.ts, reply_count: 1, latest_reply: reply.ts } : m)) }
        }
        if (method === 'conversations.replies') return { ok: true, has_more: false, messages: [root, reply].filter(m => m === root || inWindow(m)) }
        throw new Error('unexpected ' + method)
      },
      async *events() {},
    }
    const connector = new SlackUserConnector({
      installation: { teamId: 'T1', userId: 'UME', scopes: [...slackReadScopes, slackWriteScope], userToken: 'xoxp-x', appToken: 'xapp-x' },
      config: { excludeConversations: [] }, api, owner: 'o', writeEnabled: true, now: () => now, current: () => true,
    } as never)
    const stream = 'ref:slack/T1/conversation/DPEER1' as Ref
    const { owner: member, grantVersion: version } = await connector.me()
    const window = (ms: number) => new Date(ms).toISOString()
    const seen = (await connector.backfill(stream, window(now - 7_200_000), window(now))).items
    const threaded = seen.find(row => row.thread)
    assert.ok(threaded, '线程回复应当读得到')

    const adapter = { id: 'slack.user', platform: 'slack', connectorId: 'slack', name: 'Slack', identity: 'owner',
      capabilities: { history: true, realtime: true, send: true, media: false }, risk: { level: 'low', note: 'test' } }
    const link = { adapter, connector, member, version, installation: 'i1', writable: true }
    const clock = { now: () => new Date(now) }
    const route = await new SourceDelivery(link as never, clock as never, new OutboundChannelRouter()).route(stream)
    assert.equal(await route.confirmHead(threaded), true, '线程里的最新一条就是队尾')

    roomRows = [root, later]
    assert.equal(await route.confirmHead(threaded), false, '房间里又有更新的一条就不算队尾')
  })
})
