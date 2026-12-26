import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { InboxSourceRuntime } from '../connectors/inbox-runtime.ts'
import { McpSourceService } from '../connectors/mcp-source.ts'
import { VirtualClock } from '../clock.ts'
import type { SourceDeclaration } from '../contracts/plan-to-nine.ts'
import { InMemoryTestVault } from '../security/vault.ts'
import { Store } from '../storage/store.ts'
import { createDingTalkSource } from '../../packs/office-sources/dingtalk.ts'
import { createLarkCliSource } from '../../packs/office-sources/lark-cli.ts'
import type { TelegramApi } from '../../packs/telegram/api.ts'
import { TelegramUserConnector } from '../../packs/telegram/connector.ts'
import { readingSource } from './reading-source-fixture.ts'
import { sourceEngine } from './source-engine-fixture.ts'

const owner = 'owner'
const now = Date.parse('2026-12-24T09:00:00.000Z')

const declaration = (id: string, extra: Partial<SourceDeclaration> = {}): SourceDeclaration => ({
  id, platform: 'orders', name: 'Orders', version: '1.0.0', origin: 'generic', transport: 'http_poll',
  configFields: [{ key: 'url', label: 'URL', kind: 'url', required: true, secret: false }],
  itemSchema: { idField: 'id', statusField: 'status', refField: 'ref' },
  risk: { level: 'low', readOnly: true, allowedDomains: ['api.example.com'], identityMode: 'api_key', note: 'Orders' },
  trusted: false, localOnly: false,
  sessionProjection: { unit: 'per-connection', surface: 'builtin:feed', supportsOutboundReply: false, supportedActions: [] },
  ...extra,
})

it('a source at an address on this Mac or the home network is refused, whatever its declaration allows', async t => {
  const engine = await sourceEngine(t, readingSource('早', 'dm').adapter)
  const add = async (id: string, host: string, allowed = host) => (await engine.call('POST', '/api/sources/declarative', {
    declaration: declaration(id, { risk: { ...declaration(id).risk, allowedDomains: [allowed] } }), config: { url: `https://${host}/orders.json` },
  })).status
  assert.equal(await add('public', 'api.example.com'), 200)
  for (const [i, host] of ['127.0.0.1', '2130706433', '192.168.1.1', '169.254.169.254', 'localhost', '[::1]', '[::ffff:127.0.0.1]', '[2002:7f00:1::]'].entries()) {
    assert.equal(await add('private' + i, host, host.replace(/[[\]]/gu, '')), 400, host)
  }
  assert.equal(await add('elsewhere', 'example.org', 'api.example.com'), 400, 'a host outside the declaration')
})

it('a set-up that fails leaves none of the keys the owner typed behind', async t => {
  const store = new Store(':memory:')
  const kept = new Map<string, string>()
  let full = false
  const vault = Object.assign(new InMemoryTestVault(), {
    getSecret: (key: string) => kept.get(key) ?? null, hasSecret: (key: string) => kept.has(key), deleteSecret: (key: string) => kept.delete(key),
    setSecret: (key: string, value: string) => { if (full && kept.size) throw new Error('keychain refused'); kept.set(key, value) },
  })
  const runtime = new InboxSourceRuntime({ db: store.rawDb, owner, vault, loopLedger: store.openLoops, nowMs: () => now })
  const { registry, inbox, bridge } = runtime
  t.after(async () => { await runtime.stop(); store.close() })

  const secrets = { configFields: ['user', 'password'].map(key => ({ key, label: key, kind: 'secret' as const, required: true, secret: true })) }
  full = true
  assert.throws(() => registry.register({ owner, vault, declaration: declaration('two-keys', secrets), config: { user: 'u', password: 'p' } }), /keychain refused/u)
  assert.deepEqual([...kept], [])
  full = false
  registry.register({ owner, vault, declaration: declaration('two-keys', secrets), config: { user: 'u', password: 'p' } })
  assert.equal(kept.size, 2)
  kept.clear()

  // The tool the owner named does not exist on the server, so the trial fails after the key was stored for it.
  const mcp = new McpSourceService({ registry, inbox, bridge, vault, nowMs: () => now,
    clientFactory: async () => ({ listTools: async () => [], callTool: async () => ({ content: [] }), close: async () => {} }) })
  await assert.rejects(mcp.registerSource({
    owner, declaration: declaration('mcp.orders', { origin: 'mcp', transport: 'mcp_readonly_tool', configFields: secrets.configFields.slice(1) }),
    mapping: { sourceId: 'mcp.orders', serverId: 'orders', endpoint: { kind: 'stdio', command: 'orders', args: [] }, toolName: 'list_orders',
      readOnlyToolVerified: false, staticArguments: {}, itemsArrayPath: 'orders',
      itemMapping: { id: { path: 'id' }, ref: { path: 'ref' }, status: { path: 'status', statusMap: {}, defaultStatus: 'new' } } },
    secrets: { 'source/mcp.orders/password': 'p' },
  }), /dry-run/u)
  assert.deepEqual([...kept], [])
})

const reply = (body: object) => ({ exitCode: 0, stdout: JSON.stringify(body), stderr: '' })
const host = () => ({ owner, clock: new VirtualClock(now), vault: new InMemoryTestVault(), writeEnabled: false, live: true })

/** Who the source says is in its only group. `undefined` makes an automatic reply there ask first. */
async function roster(connector: { streams(): Promise<{ items: string[] }>; probe(stream: any, options: { audience: true }): Promise<{ groupMembers?: readonly string[] }> }) {
  return (await connector.probe((await connector.streams()).items[0], { audience: true })).groupMembers
}

async function lark(members: object) {
  const ctx = host()
  const source = createLarkCliSource(() => ({
    async run(_cmd, args) {
      if (args.includes('status')) return reply({ verified: true, identity: 'user', appId: 'cli_1', identities: { user: { available: true, openId: 'ou_owner', grantedAt: '2026-12-01T00:00:00Z' } } })
      if (args.includes('+chat-list')) return reply({ ok: true, identity: 'user', data: { has_more: false, chats: [{ chat_id: 'oc_1', name: 'Team', chat_mode: 'group' }] } })
      if (args.some(arg => arg.endsWith('/members'))) return reply(members)
      return reply({ ok: true, identity: 'user', data: { message_id: 'om_1', has_more: false, items: [] } })
    },
    subscribe() { throw new Error('unused') },
  }))
  await source.setup.submit({ profile: 'default' }, ctx)
  return roster(await source.connect(ctx))
}

async function dingtalk(...pages: object[][]) {
  const ctx = host()
  const source = createDingTalkSource(() => ({
    async run(_cmd, args) {
      if (args.includes('get-self')) return reply({ ok: true, data: { result: [{ orgEmployeeModel: { userId: 'u1', corpId: 'corp1', orgUserName: 'Owner', openDingTalkId: 'od_1' } }] } })
      if (args.includes('+conversation-list')) return reply({ ok: true, data: { hasMore: false, conversations: [{ openConversationId: 'cid', conversationType: 'group', title: 'Room' }] } })
      if (args.includes('+group-members')) {
        const page = args.includes('2') ? 1 : 0
        return reply({ ok: true, data: { hasMore: page + 1 < pages.length, ...(page + 1 < pages.length && { nextCursor: 2 }), members: pages[page] } })
      }
      return reply({ ok: true, data: { hasMore: false, messages: [] } })
    },
    subscribe() { throw new Error('unused') },
  }))
  await source.setup.submit({ profile: 'corp1:u1' }, ctx)
  return roster(await source.connect(ctx))
}

function telegram(complete: boolean) {
  const api: TelegramApi = {
    me: async () => ({ id: '100', label: '@owner' }), dialogs: async () => [{ id: '-200', kind: 'group', title: 'Room' }],
    members: async () => ({ members: [{ id: '100', kind: 'user', title: 'Owner' }, { id: '101', kind: 'user', title: 'Bob' }], complete }),
    history: async () => [], messages: async () => [], send: async () => undefined, async *updates() {}, close: async () => {},
  }
  return roster(new TelegramUserConnector({
    installation: { format: 'mtcute', apiId: 1, apiHash: 'a'.repeat(32), session: 'sess', userId: '100', label: '@owner' },
    config: { excludePeers: [], includeBroadcastChannels: false }, api, owner, writeEnabled: true, isCurrent: () => true, now: () => now,
  }))
}

it('a member list the source could not finish counts as unknown, not as everyone', async () => {
  const bob = { member_id: 'ou_bob' }
  assert.equal((await lark({ code: 0, data: { has_more: false, items: [{ member_id: 'ou_owner' }, bob] } }))?.length, 2)
  assert.equal(await lark({ ok: true, code: 1, data: { has_more: false, items: [bob] } }), undefined)
  assert.equal((await dingtalk([{ userId: 'u1' }], [{ userId: 'u2' }]))?.length, 2)
  assert.equal(await dingtalk([{ userId: 'u1' }, { userId: 'u2' }], [{ userId: { bad: true } }]), undefined)
  assert.equal((await telegram(true))?.length, 2)
  assert.equal(await telegram(false), undefined)
})
