import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, next) {
    if (/^(?:telegram|@slack|@larksuiteoapi|@mtcute|larkx|dingtalk)(?:\/|$)/u.test(specifier)) {
      throw new Error('IM libraries are forbidden in office fixtures')
    }
    return next(specifier, context)
  },
})

const { formatRef, plainText } = await import('../../core/sdk/index.ts')
const { createLazyLarkxReadConnector } = await import('../../packs/feishu/connectors/feishu/live.ts')

const from = '2026-09-25T00:00:00.000Z'
const to = '2026-09-26T00:00:00.000Z'
const instant = Date.parse(from) + 30_000
const ref = (kind, nativeId, platform = 'feishu', tenant = 'local') => formatRef({ platform, tenant, kind, nativeId })
const message = {
  chat_id: '42', msg_id: '101', sender_id: '12', sender_name: 'Lin', msg_type_name: 'TEXT',
  content: 'hello', position: 1, create_time: instant / 1000,
}
function agentFixture() {
  const state = {
    userId: '11', rows: [message], sent: [], closed: 0,
    async me() { return { account: 'default', region: 'feishu', hasLogin: true, userId: state.userId } },
    async chats() { return [{ chatId: '42', type: 1, name: 'Lin' }, { chatId: '43', type: 2, name: 'Team' }] },
    async history(id, { start, count }) {
      const rows = state.rows.filter(row => row.chat_id === id)
      return start ? rows.slice(start - 1, start - 1 + count) : rows.slice(-count)
    },
    async messages(id, { limit }) { return state.history(id, { count: limit }) },
    async *listen() { yield { chatId: '42', messageId: '101', position: 1 } },
    close() { state.closed++ },
  }
  return state
}

const expectedMessages = ids => new Set(ids)
async function checkAgentReads(source) {
  const { owner, grantVersion } = await source.me()
  assert.equal(owner, ref('participant', '11'))
  const { items } = await source.streams()
  assert.deepEqual(items, [ref('conversation', '42'), ref('conversation', '43')])
  const [room, group] = items
  assert.equal((await source.conversation(room)).kind, 'dm')
  assert.equal((await source.conversation(group)).kind, 'group')
  const page = await source.backfill(room, from, to)
  assert.deepEqual(page.gaps, [])
  assert.equal(page.items.length, 1)
  const [row] = page.items
  assert.equal(row.id, ref('message', '101'))
  assert.equal(plainText(row.content), 'hello')
  assert.equal((await source.participant(row.author)).displayName, 'Lin')
  assert.equal(await source.historyHead(room, owner, grantVersion), 1)
  assert.equal(await source.historyHead(room, owner, 'wrong'), null)
  assert.equal(await source.verifyHistoryWindow(room, owner, grantVersion, 1, 1, current => current.id === row.id), true)
  assert.deepEqual(await source.confirmMessages(owner, [row]), expectedMessages([row.id]))
  assert.equal((await source.confirmMessages(row.author, [row])).size, 0)
  const live = await Array.fromAsync(source.watch())
  assert.deepEqual(live.map(item => item.id), [row.id])
}

const baseline = createLazyLarkxReadConnector({
  tenant: 'local', account: 'default', python: 'unused', home: 'unused',
  client: agentFixture(), lease: () => () => {},
})
await checkAgentReads(baseline)
await baseline.revoke()
console.log('Office fixtures passed the existing LarkAgentX history, scope and event contract.')

const office = await import('../../packs/office-sources/index.ts')
const secret = 'fixture-do-not-disclose'
const context = () => {
  const data = new Map()
  return {
    live: false, writeEnabled: true, owner: 'fixture-owner', clock: { now: () => new Date(to) },
    vault: {
      getSecret: key => data.get(key) ?? null,
      setSecret(key, value) { assert.ok(!value.includes(secret)); data.set(key, value) },
      deleteSecret: key => data.delete(key),
      hasSecret: key => data.has(key),
    },
  }
}
async function setupSource(adapter, ctx, field, value, id) {
  assert.equal(adapter.setup.connectorId, adapter.connectorId)
  assert.equal(adapter.identity, 'owner')
  assert.equal(adapter.setup.account(ctx.vault), null)
  const form = await adapter.setup.submit({}, ctx)
  assert.equal(form.state, 'input_required')
  assert.deepEqual(form.fields.map(input => [input.name, input.secret]), [[field, false]])
  await assert.rejects(async () => adapter.connect(ctx))
  await assert.rejects(adapter.setup.submit({ [field]: value, token: secret }, ctx), error => error.status === 400 && !String(error).includes(secret))
  const result = await adapter.setup.submit({ [field]: value }, ctx)
  assert.equal(result.state, 'connected')
  assert.equal(result.account.id, id)
  assert.deepEqual(adapter.setup.account(ctx.vault), result.account)
  const connector = await adapter.connect(ctx)
  assert.equal(connector.send, undefined)
  assert.equal(connector.archiveAccess, 'private')
  return connector
}

async function verifyWrite(connector, room, sent, key) {
  const { grantVersion } = await connector.me()
  const op = { kind: 'send', text: 'test text' }
  assert.equal((await connector.probe(room)).actions.send, 'user')
  for (const [target, body, token, grant, state] of [
    [room, op, key, 'old', 'denied'], [room, op, '', grantVersion, 'denied'],
    [ref('conversation', '999', 'feishu', 'other'), op, key, grantVersion, 'denied'],
    [room, { kind: 'markRead' }, key, grantVersion, 'unsupported'],
  ]) assert.equal((await connector.write(target, body, token, grant)).state, state)
  assert.equal(sent.length, 0)
  const send = () => connector.write(room, op, key, grantVersion)
  const [one, two] = await Promise.all([send(), send()])
  assert.equal(one.state, 'confirmed')
  assert.equal(one.evidence.kind, 'read_back')
  assert.deepEqual(two, one)
  assert.deepEqual(await connector.reconcile(key), one)
  assert.equal((await connector.write(room, { ...op, text: 'different' }, key, grantVersion)).state, 'denied')
  assert.equal(sent.length, 1)
  return one.receipt
}

const agent = agentFixture()
agent.send = async (id, { markdown }) => {
  agent.sent.push({ id, markdown })
  agent.rows.push({ ...message, msg_id: '102', position: 2, content: markdown, sender_id: agent.userId })
  return { messageId: '102' }
}
const larkx = office.createLarkAgentSource(() => agent)
assert.equal(larkx.id, 'feishu.larkagentx')
assert.equal(larkx.connectorId, 'feishu-read')
assert.equal(larkx.risk.level, 'high')
const agentCtx = context()
const feed = await setupSource(larkx, agentCtx, 'account', 'default', '11')
await checkAgentReads(feed)
const room = ref('conversation', '42')
assert.equal(await verifyWrite(feed, room, agent.sent, 'first'), ref('message', '102'))
const before = await feed.me()
agent.userId = '99'
assert.equal((await feed.write(room, { kind: 'send', text: 'changed' }, 'second', before.grantVersion)).state, 'denied')
assert.equal((await feed.reconcile('first')).state, 'unknown')
assert.equal(agent.sent.length, 1)
await feed.revoke()
assert.equal((await feed.status()).link, 'revoked')
await larkx.setup.disconnect(agentCtx)
assert.equal(larkx.setup.account(agentCtx.vault), null)
console.log('LarkAgentX owner checks, scoped history, idempotency and read-back passed.')

const { EventEmitter } = await import('node:events')
const { PassThrough } = await import('node:stream')
function streamFixture(records, key) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stderr: new PassThrough(), stdout: new PassThrough(),
    kill(signal) { assert.equal(signal, 'SIGTERM'); this.killed = true; return true },
  })
  queueMicrotask(() => {
    child.stderr.write('[event] rea')
    child.stderr.write('dy event_key=' + key + ' bus_pid=7 subscribe_id=1\n')
    child.stdout.write('ignore this\n')
    for (const event of records) {
      const line = Buffer.from(JSON.stringify(event) + '\n')
      child.stdout.write(line.subarray(0, 7))
      child.stdout.write(line.subarray(7))
    }
  })
  return child
}

async function firstEvent(connector) {
  const iterator = connector.watch()[Symbol.asyncIterator]()
  const next = await iterator.next()
  assert.equal(next.done, false)
  await iterator.return()
  return next.value
}

function result(data) { return { stdout: JSON.stringify(data), stderr: secret, exitCode: 0 } }
const envelope = data => result({ ok: true, identity: 'user', data })
const flag = (args, name) => {
  const index = args.indexOf(name)
  assert.notEqual(index, -1, 'missing ' + name)
  return args[index + 1]
}
function larkFixture() {
  const item = {
    chat_id: 'oc_team', message_id: 'om_first', msg_type: 'text', create_time: String(instant),
    sender: { id: 'ou_peer', sender_type: 'user' }, body: { content: JSON.stringify({ text: 'Hi' }) },
  }
  const cli = {
    verified: true, sent: [], history: [item], user: 'ou_me', inspectors: [], grantedAt: from,
    async run(tool, args) {
      assert.equal(tool, 'lark-cli')
      assert.equal(args[0], '--profile=default')
      if (args.includes('status')) {
        cli.inspectors.push(args)
        return result({
          identity: 'user', verified: cli.verified, appId: 'cli_fixture', token: secret,
          identities: { user: { available: true, openId: cli.user, grantedAt: cli.grantedAt, scope: 'im:message' } },
        })
      }
      assert.equal(flag(args, '--as'), 'user')
      if (args.includes('+chat-list')) {
        return envelope({ chats: [
          { chat_id: 'oc_team', chat_mode: 'group', name: 'Team' },
          { chat_id: 'oc_dm', chat_mode: 'p2p', name: 'Lin', p2p_target_type: 'user', p2p_target_id: 'ou_peer' },
          { chat_id: 'oc_app', chat_mode: 'p2p', p2p_target_type: 'bot' },
        ], has_more: false })
      }
      if (args.includes('GET')) {
        assert.equal(JSON.parse(flag(args, '--params')).container_id, 'oc_team')
        if (cli.error) throw new Error(secret)
        return envelope({ items: cli.history, has_more: false })
      }
      assert.ok(args.includes('+messages-send'))
      assert.equal(flag(args, '--chat-id'), 'oc_team')
      assert.match(flag(args, '--idempotency-key'), /^[a-f0-9-]{36}$/u)
      cli.sent.push(args)
      if (cli.sent.length === 1) {
        cli.history.push({ ...item, sender: { id: cli.user, sender_type: 'user' }, message_id: 'om_sent',
          body: { content: JSON.stringify({ text: flag(args, '--text') }) } })
      }
      return envelope({ message_id: cli.sent.length === 1 ? 'om_sent' : 'om_missing' })
    },
    subscribe(tool, args) {
      assert.equal(tool, 'lark-cli')
      assert.equal(args[0], '--profile=default')
      assert.equal(flag(args, '--as'), 'user')
      assert.ok(args.includes('im.message.receive_v1'))
      cli.child = streamFixture([{ token: secret }, {
        chat_id: 'oc_team', chat_type: 'group', message_id: 'om_live', sender_id: 'ou_peer', message_type: 'text',
        create_time: String(instant), content: 'Live Hi', token: secret,
      }], 'im.message.receive_v1')
      return cli.child
    },
  }
  return cli
}

const cli = larkFixture()
const lark = office.createLarkCliSource(() => cli)
assert.equal(lark.id, 'feishu.cli')
assert.equal(lark.connectorId, 'feishu-cli')
assert.equal(lark.risk.level, 'low')
const larkCtx = context()
cli.verified = false
await assert.rejects(lark.setup.submit({ profile: 'default' }, larkCtx), e => e.status === 401 && !String(e).includes(secret))
cli.verified = true
const official = await setupSource(lark, larkCtx, 'profile', 'default', 'ou_me')
assert.ok(cli.inspectors.every(args => args.includes('--verify')))
const team = ref('conversation', 'oc_team')
const dm = ref('conversation', 'oc_dm')
assert.deepEqual((await official.streams()).items, [team, dm])
assert.equal((await official.participant(ref('participant', 'ou_peer'))).displayName, 'Lin')
assert.equal((await official.conversation(dm)).kind, 'dm')
const me = await official.me()
const history = await official.backfill(team, from, to)
assert.deepEqual(history.items.map(row => row.id), [ref('message', 'om_first')])
assert.deepEqual(await official.confirmMessages(me.owner, history.items), expectedMessages([ref('message', 'om_first')]))
const live = await firstEvent(official)
assert.equal(plainText(live.content), 'Live Hi')
assert.equal(live.author, ref('participant', 'ou_peer'))
assert.ok(!JSON.stringify(live).includes(secret))
assert.ok(cli.child.killed && cli.child.stdin.writableEnded)
assert.equal(await verifyWrite(official, team, cli.sent, 'lark-key'), ref('message', 'om_sent'))
assert.equal((await official.write(team, { kind: 'send', text: 'missing' }, 'new', me.grantVersion)).state, 'unknown')
assert.equal((await official.reconcile('new')).state, 'unknown')
assert.equal(cli.sent.length, 2)
cli.grantedAt = to
assert.equal((await official.write(team, { kind: 'send', text: 'again' }, 'stale', me.grantVersion)).state, 'denied')
cli.error = true
const failed = await official.backfill(team, from, to)
assert.equal(failed.gaps.length, 1)
assert.ok(!JSON.stringify(failed).includes(secret))
await official.revoke()
console.log('Lark CLI verification, DM attribution, stream, granted scope and read-back passed.')

function dingFixture() {
  const base = {
    messageId: 'm0', conversationId: 'cidGroup==', createTime: instant, senderId: 'peer', senderName: 'Lin',
    messageType: 'text', text: 'group body', senderType: 'user',
  }
  const own = { ...base, senderId: 'openOwner', messageId: 'm1', text: 'test text' }
  const cli = {
    userId: '001', sent: [], children: [], tasks: [], rows: [base], ready: true,
    async run(tool, args) {
      assert.equal(tool, 'dws')
      assert.equal(flag(args, '--profile'), 'corp:001')
      assert.equal(flag(args, '--format'), 'json')
      if (args.includes('get-self')) return result({ result: [
        { orgEmployeeModel: { corpId: 'corp', userId: cli.userId, orgUserName: 'Me', openDingTalkId: 'openOwner', token: secret } },
      ] })
      if (args.includes('+conversation-list')) {
        if (args.includes('--cursor')) {
          assert.equal(flag(args, '--cursor'), '2')
          return result({ conversations: [
            { openConversationId: 'cidDM', conversationType: 1, title: 'Lin', peerUserId: '002' },
            { openConversationId: 'cidBot', type: 'single', peer: { type: 'bot', userId: 'bot' } },
          ], hasMore: false })
        }
        return result({ conversations: [{ conversationId: 'cidGroup==', conversationType: 2, title: 'Team' }], hasMore: true, nextCursor: 2 })
      }
      if (args.includes('+chat-messages')) {
        if (cli.error) throw new Error(secret)
        if (args.includes('--user')) {
          assert.equal(flag(args, '--user'), '002')
          return result({ messages: [{ ...own, messageId: 'm2', conversationId: 'cidDM', text: 'direct' }], complete: true })
        }
        assert.equal(flag(args, '--group'), 'cidGroup==')
        if (cli.loop) {
          const nextPageToken = !args.includes('--page-token') || flag(args, '--page-token') === 'p2' ? 'p1' : 'p2'
          return result({ messages: [], hasMore: true, nextPageToken })
        }
        if (args.includes('--page-token')) {
          assert.equal(flag(args, '--page-token'), 'p1')
          return result({ messages: [{ ...base, messageId: 'old', createTime: instant - 60_000 }], hasMore: false })
        }
        return result({ data: { messages: cli.rows, hasMore: true, nextPageToken: 'p1' } })
      }
      if (args.includes('+messages-query-send-status')) {
        cli.tasks.push(flag(args, '--open-task-id'))
        return result({ result: { openTaskId: 'task-1', ...(cli.ready ? { openMessageId: 'm1' } : {}) } })
      }
      assert.ok(args.includes('+messages-send'))
      assert.equal(flag(args, '--as'), 'user')
      assert.equal(flag(args, '--msg-type'), 'text')
      assert.ok(args.includes('--yes'))
      cli.sent.push(args)
      if (args.includes('--user')) {
        assert.equal(flag(args, '--user'), '002')
        return result({ ok: true, identity: 'user', result: { openMessageId: 'm2' } })
      }
      assert.equal(flag(args, '--chat-id'), 'cidGroup==')
      if (cli.conflict) return result({ ok: true, identity: 'user', sendReceipt: { conversationId: 'cidDM', openMessageId: 'm1' } })
      if (cli.sent.length === 1) cli.rows.push(own)
      return result({ ok: true, identity: 'user', sendReceipt: { openTaskId: 'task-1' } })
    },
    subscribe(tool, args) {
      assert.equal(tool, 'dws')
      assert.equal(flag(args, '--profile'), 'corp:001')
      assert.equal(flag(args, '-f'), 'ndjson')
      const kind = args.includes('--kind') ? flag(args, '--kind') : 'card'
      const records = kind === 'card' ? [{
        event_type: 'user_card_action_triggered', eventId: 'e2', timestamp: instant,
        payload: { body: { openConversationId: 'cidGroup==', operatorDTO: { userId: '002' },
          openMessageId: 'm0', actionData: { context: { token: secret } } } },
      }] : kind === 'at-me' || kind === 'all-group' ? [
        { event_type: 'user_im_message_receive_group', data: JSON.stringify({ ...base, messageId: 'mLive', text: 'hello 👋', token: secret }) },
        ...(kind === 'all-group' ? [
          { event_type: 'user_im_message_receive_group', data: { ...base, messageId: 'mOther', text: '@me', subscription: 'at-me' } },
        ] : []),
      ] : []
      const child = streamFixture(records, kind)
      cli.children.push(child)
      return child
    },
  }
  return cli
}

const ding = dingFixture()
const dws = office.createDingTalkSource(() => ding)
const dingCtx = context()
assert.equal(dws.id, 'dingtalk.dws')
assert.equal(dws.connectorId, 'dingtalk-dws')
assert.equal(dws.risk.level, 'low')
await assert.rejects(dws.setup.submit({ profile: 'corp' }, dingCtx), err => err.status === 400)
const dt = await setupSource(dws, dingCtx, 'profile', 'corp:001', '001')
const dtRef = (kind, id) => ref(kind, id, 'dingtalk', 'corp')
const self = await dt.me()
assert.equal(self.owner, dtRef('participant', '001'))
const group = dtRef('conversation', 'cidGroup==')
const direct = dtRef('conversation', 'cidDM')
const initialEvent = await firstEvent(dt)
assert.equal(initialEvent.stream, group)
assert.equal((await dt.conversation(initialEvent.stream)).title, 'Team')
assert.ok(ding.children.every(child => child.killed))
ding.children.length = 0
const start = await dt.streams()
assert.deepEqual(start.items, [group])
assert.deepEqual((await dt.streams(start.next)).items, [direct])
assert.equal((await dt.conversation(direct)).kind, 'dm')
assert.equal((await dt.participant(dtRef('participant', '002'))).displayName, 'Lin')
const dtHistory = await dt.backfill(group, from, to)
assert.equal(plainText(dtHistory.items[0].content), 'group body')
assert.equal((await dt.backfill(group, from, to, dtHistory.next)).items.length, 0)
await assert.rejects(dt.backfill(direct, from, to, dtHistory.next))
assert.deepEqual(await dt.confirmMessages(self.owner, dtHistory.items), expectedMessages([dtRef('message', 'm0')]))
ding.loop = true
const first = await dt.backfill(group, from, to)
const second = await dt.backfill(group, from, to, first.next)
const stalled = await dt.backfill(group, from, to, second.next)
assert.equal(stalled.next, undefined)
assert.equal(stalled.gaps.length, 1)
ding.loop = false
const iterator = dt.watch()
const events = [(await iterator.next()).value, (await iterator.next()).value, (await iterator.next()).value]
await iterator.return()
assert.equal(ding.children.length, 4)
assert.ok(ding.children.every(child => child.stdin.writableEnded && child.killed))
const directMention = events.find(row => row.id === dtRef('message', 'mLive'))
const unrelated = events.find(row => row.id === dtRef('message', 'mOther'))
assert.equal(plainText(directMention.content), 'hello 👋')
const mentioned = change => change.content.blocks.flatMap(b => b.spans.filter(s => s.type === 'mention').map(s => s.ref))
assert.deepEqual(mentioned(directMention), [self.owner])
assert.deepEqual(mentioned(unrelated), [])
ding.rows.push({ ...ding.rows[0], messageId: 'mLive', text: 'hello 👋' })
assert.deepEqual(await dt.confirmMessages(self.owner, [directMention]), expectedMessages([directMention.id]))
ding.rows.at(-1).text = 'changed'
assert.equal((await dt.confirmMessages(self.owner, [directMention])).size, 0)
ding.rows.pop()
console.log('PASS targeted and group subscriptions, single event, verified mention, no text or payload inference.')
const action = events.find(row => row.kind === 'reaction.added')
assert.equal(action.target, dtRef('message', 'm0'))
assert.equal(dt.projectPerception, undefined)
assert.equal(ding.sent.length, 0)
assert.ok(!JSON.stringify(events).includes(secret))

assert.equal(await verifyWrite(dt, group, ding.sent, 'ding-key'), dtRef('message', 'm1'))
assert.deepEqual(ding.tasks, ['task-1'])
assert.equal(flag(ding.sent[0], '--idempotency-key'), 'ding-key')
assert.equal((await dt.write(direct, { kind: 'send', text: 'direct' }, 'direct-key', self.grantVersion)).state, 'confirmed')
const sendGroup = (text, key) => dt.write(group, { kind: 'send', text }, key, self.grantVersion)
ding.ready = false
assert.equal((await sendGroup('delayed', 'later')).state, 'unknown')
ding.ready = true
ding.rows = [{ ...ding.rows[1], text: 'delayed', conversationId: 'cidDM' }]
assert.equal((await dt.reconcile('later')).state, 'unknown')
ding.rows[0].conversationId = 'cidGroup=='
ding.rows[0].senderId = 'other'
assert.equal((await dt.reconcile('later')).state, 'unknown')
ding.rows[0].senderId = 'openOwner'
ding.rows[0].text = 'wrong'
assert.equal((await dt.reconcile('later')).state, 'unknown')
ding.rows[0].text = 'delayed'
assert.equal((await dt.reconcile('later')).state, 'confirmed')
assert.equal(ding.sent.length, 3)
ding.conflict = true
assert.equal((await sendGroup('delayed', 'conflicting')).state, 'unknown')
ding.error = true
const dtFailed = await dt.backfill(group, from, to)
assert.equal(dtFailed.gaps.length, 1)
assert.ok(!JSON.stringify(dtFailed).includes(secret))
ding.userId = 'other'
assert.equal((await sendGroup('no', 'stale')).state, 'denied')
assert.equal(ding.sent.length, 4)
ding.userId = '001'
const priorSubscriptions = ding.children.length
const paused = dt.watch()
await paused.next()
assert.equal(ding.children.length - priorSubscriptions, 4)
assert.ok(ding.children.slice(priorSubscriptions).every(child => !child.killed))
await dt.revoke()
assert.ok(ding.children.slice(priorSubscriptions).every(child => child.stdin.writableEnded && child.killed))
await paused.return()
assert.equal((await dt.status()).link, 'revoked')
assert.equal((await dt.reconcile('ding-key')).state, 'unknown')
await dws.setup.disconnect(dingCtx)
assert.equal(dws.setup.account(dingCtx.vault), null)
console.log('DingTalk profile, pagination, NDJSON, callbacks, owner checks and delayed read-back passed.')

assert.deepEqual(Object.keys(office).sort(), ['createDingTalkSource', 'createLarkAgentSource', 'createLarkCliSource'])
for (const create of Object.values(office)) {
  const adapter = create()
  const ctx = context()
  assert.equal((await adapter.setup.submit({}, ctx)).state, 'input_required')
  await assert.rejects(async () => adapter.connect(ctx), /disabled/u)
}

async function verifyAccountReplacement() {
  const prior = agentFixture()
  const switched = agentFixture()
  switched.userId = '77'
  switched.send = async () => { switched.sent.push('unexpected') }
  let current = prior
  const swapped = office.createLarkAgentSource(() => current)
  const accountContext = context()
  const fixed = await setupSource(swapped, accountContext, 'account', 'default', '11')
  const original = await fixed.me()
  await fixed.streams()
  current = switched
  const write = target => target.write(room, { kind: 'send', text: 'blocked' }, 'test', original.grantVersion)
  assert.equal((await write(fixed)).state, 'denied')
  assert.equal(switched.sent.length, 0)
  assert.equal(switched.closed, 1)
  current = prior
  await swapped.setup.submit({ account: 'default' }, accountContext)
  assert.equal((await fixed.status()).link, 'revoked')
  assert.equal(await fixed.historyHead(room, original.owner, original.grantVersion), null)
  assert.equal((await fixed.probe(room)).history, 'none')
  await assert.rejects(fixed.me())
  await assert.rejects(fixed.backfill(room, from, to))
  assert.equal((await write(fixed)).state, 'denied')
  await fixed.revoke()

  const readOnly = await swapped.connect({ ...accountContext, writeEnabled: false })
  await readOnly.streams()
  assert.deepEqual((await readOnly.probe(room)).actions, {})
  assert.equal((await write(readOnly)).state, 'denied')
  assert.equal(prior.sent.length, 0)
  await readOnly.revoke()
  console.log('Offline construction, disabled writes, replaced bindings and fresh bridge identity passed.')

  const blocked = dingFixture()
  let launches = 0
  blocked.subscribe = () => {
    launches++
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stderr: new PassThrough(), stdout: new PassThrough(),
      kill() { return true },
    })
    queueMicrotask(() => {
      child.stderr.write(JSON.stringify({ retryable: false, message: secret }) + '\n')
      child.emit('close', 4)
    })
    return child
  }
  const held = await setupSource(office.createDingTalkSource(() => blocked), context(), 'profile', 'corp:001', '001')
  await assert.rejects(held.watch().next(), err => !String(err).includes(secret))
  assert.equal((await held.status()).link, 'offline')
  await assert.rejects(held.watch().next())
  assert.equal(launches, 4)
  await held.revoke()
  console.log('DingTalk rejected startup did not restart subscriptions or expose diagnostics.')
}

await verifyAccountReplacement()
