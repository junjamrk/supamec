// Run with Node 24 in an isolated home. Only injected Slack transports are used.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { Socket } from 'node:net'

const attempted = []
registerHooks({
  resolve(specifier, context, next) {
    if (/^(?:@slack\/|@larksuiteoapi\/|telegram(?:\/|$)|@mtcute\/)/u.test(specifier)) {
      attempted.push(specifier)
      throw new Error('IM SDK loading disabled')
    }
    return next(specifier, context)
  },
})
Socket.prototype.connect = () => { throw new Error('Network disabled') }

const { normalizeSlackEvent, normalizeSlackMessage } = await import('../../packs/slack/normalize.ts')
const { plainText } = await import('../../core/domain.ts')
const team = { teamId: 'TCHECK', selfId: 'UOWNER' }
const message = { ts: '1797000000.000123', user: 'UPEER', text: 'Review &amp; reply <@UOWNER>' }
const [original] = normalizeSlackMessage(message, 'DPEER', team)
assert.equal(original.id, 'ref:slack/TCHECK/message/DPEER%2F1797000000.000123')
assert.equal(original.author, 'ref:slack/TCHECK/participant/UPEER')
assert.equal(original.isSelf, false)
assert.equal(plainText(original.content), 'Review & reply @UOWNER')
const [reply] = normalizeSlackEvent({ ...message, channel: 'DPEER', thread_ts: message.ts,
  ts: '1797000001.000123', user: team.selfId }, team)
assert.equal(reply.replyTo, original.id)
assert.equal(reply.isSelf, true)
assert.deepEqual(normalizeSlackEvent({ ...message, channel: 'DPEER', subtype: 'channel_join' }, team), [])
const [edit] = normalizeSlackEvent({ channel: 'DPEER', subtype: 'message_changed',
  message: { ...message, edited: { ts: '1797000001.000123' } } }, team)
assert.equal(edit.kind, 'message.edited')
assert.equal(edit.target, original.id)
const [removed] = normalizeSlackEvent({ channel: 'DPEER', subtype: 'message_deleted',
  deleted_ts: message.ts, previous_message: message }, team)
assert.equal(removed.kind, 'message.recalled')
assert.equal(removed.target, original.id)
assert.deepEqual(attempted, [])
console.log('Slack message identity, text, replies, edits and withdrawals passed')

const { createSlackSource } = await import('../../packs/slack/index.ts')
const { slackReadScopes, slackWriteScope, slackVaultKey } = await import('../../packs/slack/manifest.ts')
const { VirtualClock } = await import('../../core/clock.ts')
const { InMemoryTestVault } = await import('../../core/security/vault.ts')
const clock = new VirtualClock('2026-12-17T12:00:00Z')
const owner = 'session-demo-owner'
const dm = 'ref:slack/TCHECK/conversation/DPEER'
const group = 'ref:slack/TCHECK/conversation/CREVIEW'
const excluded = 'ref:slack/TCHECK/conversation/CHIDDEN'
const tokens = { userToken: 'xoxp-fake-check', appToken: 'xapp-fake-check' }
const origin = createSlackSource()
assert.equal(origin.id, 'slack.user')
assert.equal(origin.connectorId, 'slack')
assert.equal(origin.identity, 'owner')
const step = await origin.setup.submit({}, { vault: new InMemoryTestVault() })
assert.equal(step.step, 'tokens')
assert.ok(JSON.parse(step.artifact.content).oauth_config.scopes.user.includes('chat:write'))
assert.deepEqual(JSON.parse(new URL(step.artifact.url).searchParams.get('manifest_json')), JSON.parse(step.artifact.content))
const channels = [
  { id: 'DPEER', is_im: true, user: 'UPEER' },
  { id: 'CREVIEW', name: 'review', is_member: true },
  { id: 'CHIDDEN', name: 'hidden', is_member: true },
  { id: 'CLEFT', name: 'left', is_member: false },
  { id: 'CARCHIVE', name: 'archive', is_member: true, is_archived: true },
]

async function install({ write = true, enabled = true, override, events } = {}) {
  const auth = { team_id: team.teamId, team: 'Check', user_id: team.selfId, user: 'Owner',
    response_metadata: { scopes: [...slackReadScopes, ...(write ? [slackWriteScope] : [])] } }
  const calls = []
  const api = {
    async call(method, args = {}, token) {
      calls.push({ method, args, token })
      const custom = await override?.(method, args, auth)
      if (custom !== undefined) return custom
      switch (method) {
        case 'auth.test': return auth
        case 'auth.revoke':
        case 'apps.connections.open': return { ok: true }
        case 'users.conversations': return { channels }
        case 'conversations.info': return { channel: channels.find(row => row.id === args.channel) }
        case 'users.info': return { user: { id: args.user, profile: { display_name: args.user === 'UPEER' ? 'Peer' : 'Owner' } } }
        case 'conversations.history': return { messages: [message] }
        default: throw new Error('Unexpected Slack method')
      }
    },
    events: events ?? (async function* () {}),
  }
  const source = createSlackSource(() => api)
  const vault = new InMemoryTestVault()
  const context = { owner, vault, clock, live: false, writeEnabled: enabled, config: { excludeConversations: ['CHIDDEN'] } }
  const result = await source.setup.submit(tokens, context)
  assert.deepEqual(result, { state: 'connected', account: { id: 'TCHECK/UOWNER', label: 'Owner @ Check' } })
  assert.deepEqual(source.setup.account(vault), result.account)
  const connector = await source.connect(context)
  return { auth, calls, connector, source, context }
}

{
  const { source, context, auth, calls, connector } = await install()
  const before = calls.length
  const restore = await source.setup.submit({}, context)
  assert.equal(restore.step, 'restore')
  assert.equal(restore.hint, 'Owner @ Check')
  assert.deepEqual(restore.fields, [])
  assert.equal(calls.length, before)
  const result = await source.setup.submit({ step: 'restore' }, context)
  assert.equal(result.account.id, 'TCHECK/UOWNER')
  assert.deepEqual(calls.slice(before).map(c => c.method), ['auth.test', 'apps.connections.open'])
  auth.user_id = 'UOTHER'
  await assert.rejects(source.setup.submit({ step: 'restore' }, context), { status: 409 })
  assert.deepEqual(source.setup.account(context.vault), result.account)
  auth.user_id = 'UOWNER'
  auth.response_metadata.scopes = []
  assert.equal((await source.setup.submit({ step: 'restore' }, context)).step, 'tokens')
  assert(!/xoxp-fake|xapp-fake/.test(JSON.stringify([restore, result])))
  await connector.close()
  console.log('PASS explicit saved Slack grant, identity drift, revoked permissions, no tokens returned')
}

const acked = []
const reader = await install({ write: false, events: async function* () {
  for (const [teamId, channel, user] of [['TFOREIGN', 'DPEER', 'UPEER'], ['TCHECK', 'CHIDDEN', 'UPEER'],
    ['TCHECK', 'DPEER', 'UOTHER'], ['TCHECK', 'DPEER', 'UPEER']]) {
    yield { teamId, event: { ...message, user, channel }, async ack() { acked.push(channel) } }
  }
} })
await assert.rejects(async () => origin.connect(reader.context))
const dormant = await origin.connect({ ...reader.context, live: true })
await dormant.revoke()
const readOnly = reader.connector
assert.equal('manualDelivery' in readOnly, false)
assert.deepEqual((await readOnly.streams()).items, [dm, group])
assert.deepEqual((await readOnly.probe(dm)).actions, {})
assert.equal((await readOnly.probe(excluded)).history, 'none')
assert.equal(await readOnly.conversation(excluded), null)
assert.deepEqual(await readOnly.conversation(dm), { ref: dm, title: 'Peer', kind: 'dm',
  members: ['ref:slack/TCHECK/participant/UOWNER', original.author] })
assert.equal((await readOnly.conversation(group)).title, '#review')
const from = '2026-12-01T00:00:00.000Z', to = clock.now().toISOString()
await assert.rejects(readOnly.backfill(excluded, from, to))
const [row] = (await readOnly.backfill(dm, from, to)).items
assert.equal(row.id, original.id)
assert.equal(row.conversationKind, 'dm')
assert.deepEqual(await Array.fromAsync(readOnly.watch()), [row])
assert.equal(acked.length, 4)
assert.ok(!reader.calls.some(call => call.args.channel === 'CHIDDEN'))
assert.ok(!JSON.stringify(readOnly).includes(tokens.userToken))
assert.deepEqual(attempted, [])
console.log('Slack lazy loading, setup, read-only access, scoped history and live events passed')

const send = { kind: 'send', text: 'Ready & reviewed' }
const grantFor = async connector => (await connector.me()).grantVersion
const denied = async result => assert.equal((await result).state, 'denied')
assert.equal(readOnly.ownerDeliveryEnabled, false)
await denied(readOnly.write(dm, send, 'read-only', await grantFor(readOnly)))
const disabled = await install({ enabled: false })
assert.deepEqual((await disabled.connector.probe(dm)).actions, {})
await denied(disabled.connector.write(dm, send, 'disabled', await grantFor(disabled.connector)))

async function verifyDeliveryGuards() {
  let peer = { id: 'UPEER' }, membership = channels[1]
  const changing = await install({ override(method, args) {
    if (method === 'users.info') return { user: peer }
    if (method === 'conversations.info' && args.channel === 'CREVIEW') return { channel: membership }
  } })
  const changingGrant = await grantFor(changing.connector)
  await changing.connector.streams()
  assert.equal((await changing.connector.probe(dm)).actions.send, 'user')
  assert.equal((await changing.connector.probe(group)).actions.send, 'user')
  // An owner may review an external destination. An automatic reply to the same IDs may not
  // rely on an earlier internal roster if the source now reports a different workspace.
  peer = { id: 'UPEER', team_id: 'TOTHER' }
  await denied(changing.connector.write(dm, send, 'external-auto', changingGrant, [original.author]))
  membership = { ...channels[1], is_shared: true, is_ext_shared: true }
  await denied(changing.connector.write(group, send, 'shared-auto', changingGrant, [reply.author, original.author]))
  for (const flags of [{ is_read_only: true }, { is_member: false }, { is_archived: true }, { team_id: 'TOTHER' }]) {
    membership = { ...channels[1], ...flags }
    assert.deepEqual((await changing.connector.probe(group)).actions, {})
    await denied(changing.connector.write(group, send, 'flags-' + Object.keys(flags)[0], changingGrant))
  }
  for (const flags of [{ is_bot: true }, { deleted: true }, { id: 'UOTHER' }]) {
    peer = { id: 'UPEER', ...flags }
    assert.deepEqual((await changing.connector.probe(dm)).actions, {})
    await denied(changing.connector.write(dm, send, 'peer-' + Object.keys(flags)[0], changingGrant))
  }
  assert.ok(!changing.calls.some(call => call.method === 'chat.postMessage'))
  let disconnect
  const interrupted = await install({ async override(method) {
    if (method === 'conversations.info') await disconnect()
  } })
  disconnect = () => interrupted.source.setup.disconnect(interrupted.context)
  const before = await grantFor(interrupted.connector)
  await denied(interrupted.connector.write(dm, send, 'disconnect', before))
  assert.equal((await interrupted.connector.status()).link, 'revoked')
  await assert.rejects(interrupted.connector.me())
  await assert.rejects(interrupted.connector.backfill(dm, from, to))
  assert.equal((await interrupted.connector.probe(dm)).history, 'none')
  assert.ok(!interrupted.calls.some(call => ['chat.postMessage', 'conversations.history'].includes(call.method)))
  const stale = new InMemoryTestVault()
  stale.setSecret(slackVaultKey, JSON.stringify({ token: tokens.userToken }))
  await assert.rejects(async () => changing.source.connect({ ...changing.context, vault: stale }),
    error => error.status === 401 && /Reconnect Slack/u.test(error.message) && !error.message.includes(tokens.userToken))
  assert.equal(stale.hasSecret(slackVaultKey), false)
  for (const failed of [
    () => { throw new Error(tokens.userToken) },
    () => ({ async call() { return { ok: false, error: tokens.userToken } } }),
    () => ({ async call() { return { team_id: 'TCHECK', user_id: 'UOWNER', team: tokens.appToken,
      response_metadata: { scopes: [...slackReadScopes] } } } }),
  ]) {
    const bad = createSlackSource(failed)
    const vault = new InMemoryTestVault()
    await assert.rejects(bad.setup.submit(tokens, { vault }), error =>
      error.status >= 400 && ![tokens.userToken, tokens.appToken].some(secret => String(error).includes(secret)))
    assert.equal(bad.setup.account(vault), null)
  }

  const outgoing = []
  let behavior, history
  const writer = await install({ override(method, args, auth) {
    if (method === 'chat.postMessage') {
      outgoing.push(args)
      const ts = (clock.now().getTime() / 1000).toFixed(6)
      history = { ts, user: auth.user_id, channel: args.channel, client_msg_id: args.client_msg_id, text: 'Ready &amp; reviewed' }
      if (behavior === 'timeout') throw new Error(tokens.userToken)
      if (behavior === 'rate') return { ok: false, error: 'ratelimited' }
      return { ok: true, channel: args.channel, ts }
    }
    if (method === 'conversations.history' && history) {
      if (behavior === 'delay') return { messages: [] }
      return { messages: [history] }
    }
  } })
  const { connector } = writer
  assert.equal(connector.ownerDeliveryEnabled, true)
  const grant = await grantFor(connector)
  assert.deepEqual((await connector.probe(dm)).actions, { send: 'user', reply: 'user' })
  assert.deepEqual(await connector.confirmMessages((await connector.me()).owner, [row]), new Set([row.id]))
  assert.equal((await connector.confirmMessages(original.author, [row])).size, 0)
  for (const target of [excluded, original.author, original.id, dm.replace('TCHECK', 'TOTHER'),
    dm.replace('slack', 'other'), dm.replace('DPEER', '%44PEER'), dm.replace('DPEER', 'UPEER'),
    ...['CLEFT', 'CARCHIVE', 'CUNKNOWN'].map(id => dm.replace('DPEER', id))]) {
    await denied(connector.write(target, send, 'invalid-' + target, grant))
  }
  await denied(connector.write(dm, send, 'bad-grant', 'local-v1'))
  await denied(connector.write(dm, send, '', grant))
  for (const invalid of [{ text: ' ' }, { text: 'x'.repeat(4001) }, { mentions: [original.author] },
    { text: '<!channel>' }, { text: '<@UOTHER>' }, { target: original.id }]) {
    await denied(connector.write(dm, { ...send, ...invalid }, 'invalid', grant))
  }
  assert.equal((await connector.write(dm, { kind: 'react', emoji: 'wave' }, 'x', grant)).state, 'unsupported')
  assert.equal(outgoing.length, 0)
  const [first, duplicate] = await Promise.all([connector.write(dm, send, 'dup', grant), connector.write(dm, send, 'dup', grant)])
  assert.deepEqual(first, duplicate)
  assert.equal(first.state, 'confirmed')
  assert.deepEqual(first.evidence, { kind: 'read_back', reference: first.receipt, version: history.ts })
  assert.equal(outgoing.length, 1)
  assert.equal(outgoing[0].channel, 'DPEER')
  assert.equal(outgoing[0].text, send.text)
  assert.equal(outgoing[0].mrkdwn, false)
  assert.match(outgoing[0].client_msg_id, /^[0-9a-f-]{36}$/u)
  assert.ok(writer.calls.every(call => call.token === (call.method === 'apps.connections.open' ? 'app' : 'user')))
  await denied(connector.write(group, send, 'dup', grant))
  await denied(connector.write(dm, { ...send, text: 'Changed' }, 'dup', grant))
  await denied(connector.write(dm, send, 'too-fast', grant))
  assert.equal(outgoing.length, 1)

  behavior = 'delay'
  const delayed = await connector.write(group, send, 'later', grant)
  assert.equal(delayed.state, 'unknown')
  assert.equal(delayed.evidence.kind, 'provider_accepted')
  behavior = undefined
  const correct = history
  for (const wrong of [{ user: 'UPEER' }, { text: 'Wrong' }, { channel: 'DPEER' }, { team: 'TWRONG' },
    { edited: {} }, { bot_id: 'BBOT' }, { ts: message.ts }, { client_msg_id: 'other' }]) {
    history = { ...correct, ...wrong }
    assert.equal((await connector.reconcile('later')).state, 'unknown')
  }
  history = correct
  assert.equal((await connector.reconcile('later')).state, 'confirmed')
  assert.equal((await connector.reconcile('missing')).state, 'unknown')
  assert.equal(outgoing.length, 2)
  await clock.advanceBy(1000)
  behavior = 'timeout'
  assert.deepEqual(await connector.write(dm, send, 'timeout', grant), { state: 'unknown' })
  assert.equal((await connector.write(dm, send, 'timeout', grant)).state, 'unknown')
  const timedOut = history
  history = { ...timedOut, ts: message.ts }
  assert.equal((await connector.reconcile('timeout')).state, 'unknown')
  history = timedOut
  assert.equal((await connector.reconcile('timeout')).state, 'confirmed')
  assert.equal(outgoing.length, 3)
  behavior = 'rate'
  await denied(connector.write(group, send, 'rate', grant))
  await denied(connector.reconcile('rate'))
  assert.equal(outgoing.length, 4)
  writer.auth.user_id = 'UOTHER'
  await clock.advanceBy(1000)
  await denied(connector.write(dm, send, 'identity', grant))
  writer.auth.user_id = team.selfId
  writer.auth.response_metadata.scopes = [...slackReadScopes]
  await denied(connector.write(dm, send, 'scopes', grant))
  assert.equal(outgoing.length, 4)
  await writer.source.setup.disconnect(writer.context)
  assert.equal(writer.source.setup.account(writer.context.vault), null)
  await denied(connector.write(dm, send, 'gone', grant))
  await connector.revoke()
  assert.equal((await connector.status()).link, 'revoked')
  assert.equal((await connector.reconcile('dup')).state, 'unknown')
  assert.deepEqual(attempted, [])
  console.log('Slack grant, access, attribution, rate, duplicate prevention and independent read-back passed')
}

await verifyDeliveryGuards()

const { createFixtureSlackSource, deliveries, injectSlackMessage } = (await import('./slack-fixture.mjs')).createSlackFixture()
const fixture = createFixtureSlackSource()
const state = { owner, clock, live: false, writeEnabled: true, vault: new InMemoryTestVault() }
const connected = await fixture.setup.submit({}, state)
assert.deepEqual(connected, { state: 'connected', account: { id: 'TDEMO/UDEMO', label: 'Demo @ Northstar' } })
const client = await fixture.connect(state)
const member = await client.me()
assert.equal(member.owner, 'ref:slack/TDEMO/participant/UDEMO')
const controller = new AbortController()
const timer = setTimeout(() => controller.abort(), 5000)
const stream = client.watch(undefined, controller.signal)[Symbol.asyncIterator]()
try {
  const target = 'ref:slack/TDEMO/conversation/DSUQING'
  const room = 'ref:slack/TDEMO/conversation/CLAUNCH'
  assert.deepEqual((await client.streams()).items, [target, room])
  const direct = await client.conversation(target)
  assert.equal(direct.title, '苏晴')
  assert.deepEqual(direct.members, [member.owner, 'ref:slack/TDEMO/participant/USUQING'])
  assert.equal((await client.conversation(room)).title, '#launch-review')
  const history = await client.backfill(target, from, clock.now().toISOString())
  assert.deepEqual(history.items.map(row => row.isSelf), [false, true])
  const [groupRow] = (await client.backfill(room, from, clock.now().toISOString())).items
  assert.equal((await client.participant(groupRow.author)).displayName, '邵凯')
  const { value: request } = await stream.next()
  assert.equal(request.stream, target)
  assert.equal(request.author, direct.members[1])
  assert.match(plainText(request.content), /请帮我核对发布清单/u)
  assert.ok((await client.confirmMessages(member.owner, [request])).has(request.id))
  injectSlackMessage('group')
  const { value: followup } = await stream.next()
  assert.equal(followup.stream, room)
  assert.match(plainText(followup.content), /请帮忙核对灰度看板/u)
  const op = { kind: 'send', text: '用清单上的 v2。' }
  const delivered = await client.write(target, op, 'from-host', member.grantVersion)
  assert.equal(delivered.state, 'confirmed')
  assert.deepEqual(await client.reconcile('from-host'), delivered)
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].text, op.text)
  assert.equal(deliveries[0].channel, 'DSUQING')
  const { value: echo } = await stream.next()
  assert.equal(echo.id, delivered.receipt)
  assert.equal(echo.isSelf, true)
  assert.equal(echo.author, member.owner)
  assert.equal(plainText(echo.content), op.text)
  assert.deepEqual(await client.conversation(target), direct)
  injectSlackMessage('dm', '收到，谢谢！')
  const { value: next } = await stream.next()
  assert.equal(next.author, direct.members[1])
  assert.equal(plainText(next.content), '收到，谢谢！')
} finally {
  clearTimeout(timer)
  controller.abort()
  await stream.return()
  await client.revoke()
  await fixture.setup.disconnect(state)
}
assert.deepEqual(attempted, [])
console.log('Slack fixture click install, DM and group history, live requests and self echo passed')
