import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mock } from 'node:test'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^(?:@slack\/|@larksuiteoapi\/|@wecom\/|telegram(?:\/|$)|@mtcute\/)/u.test(specifier)) {
      throw new Error('Third-party IM imports are disabled in this fixture.')
    }
    return nextResolve(specifier, context)
  },
})
const ambient = mock.fn(() => { throw new Error('Network disabled.') })
globalThis.fetch = ambient

const { createLocalSources } = await import('../../packs/local-im/index.ts')
const { InMemoryTestVault } = await import('../../core/security/vault.ts')
const { VirtualClock } = await import('../../core/clock.ts')
const { parseRef, formatRef, changeSchema } = await import('../../core/domain.ts')
const { Store } = await import('../../core/storage/store.ts')
const { SourceRunner } = await import('../../core/connectors/source-runner.ts')
const { eraseSourceEvents } = await import('../../core/storage/source-erasure.ts')
const { streamSeeds, sessionMessages } = await import('../../core/sessions/streams.ts')
const { workPack } = await import('../../packs/work/index.ts')

const from = '2026-12-17T12:00:00.000Z', to = '2026-12-17T13:00:00.000Z'
const token = 'fixture_only_no_credentials_12345'
const input = { step: 'gateway', port: '45123', token }
const user = { step: 'desktop', accountId: 'self' }
const vault = new InMemoryTestVault()
const ctx = { owner: 'workspace', clock: new VirtualClock(to), vault, live: true, writeEnabled: true }
const directory = {
  contacts: [
    { id: 'self', name: 'Owner', kind: 'human' }, { id: 'peer', name: 'Ada', kind: 'human' },
    { id: 'other', name: 'Lin', kind: 'human' }, { id: 'bot', name: 'Bot', kind: 'bot' },
  ],
  rooms: [
    { kind: 'dm', roomId: 'dm1', peerId: 'peer' },
    { kind: 'group', roomId: 'room@chatroom', title: 'Project', memberIds: ['peer', 'other'] },
    { kind: 'dm', roomId: 'dm2', peerId: 'bot' },
  ],
}
const first = { id: '18446744073709551615', room: 'dm1', kind: 'dm', sender: 'peer', text: 'Hello', timestamp: Date.parse(from) + 1000, position: 1 }
const second = { ...first, id: 'second', sender: 'self', replyTo: first.id, text: 'OK', position: 2, timestamp: first.timestamp + 1 }
const group = {
  ...first, room: 'room@chatroom', kind: 'group', sender: 'other', text: '', id: 'third',
  media: [{ type: 'image', id: 'media1', alt: 'Photo' }, { type: 'file', id: 'media2', name: 'chart.pdf' }],
}
const rows = [first, second, group, { ...first, room: 'dm2', sender: 'bot' }]
const scope = source => ({
  tenant: source.startsWith('wechat.') ? 'personal' : 'corp1', accountId: 'self', grantId: source + '-grant',
})
function createGateway() {
  const calls = [], receipts = new Map()
  return { calls, receipts, respond, override: undefined }
}
function respond(request) {
  const { calls, receipts, override } = this
  const { source, op, roomId } = request
  calls.push(request)
  const records = rows.filter(row => row.room === roomId)
  const account = scope(source)
  if (request.scope) assert.deepEqual(request.scope, account)
  let result
  switch (op) {
    case 'session': result = account; break
    case 'qr.start': result = { challenge: 'qr1' }; break
    case 'qr.check':
      assert.equal(request.challenge, 'qr1')
      result = { state: 'ready', scope: account }
      break
    case 'directory': result = directory; break
    case 'history': {
      const available = records.filter(row => row.position > request.after &&
        row.timestamp >= Date.parse(request.from) && row.timestamp <= Date.parse(request.to))
      result = { roomId, rows: available.slice(0, 1), more: available.length > 1, gaps: [] }
      break
    }
    case 'head': result = { roomId, position: records.length || null }; break
    case 'window':
      result = { roomId, rows: records.filter(row => row.position >= request.first && row.position <= request.last) }
      break
    case 'events':
      if (request.after !== undefined) {
        assert.equal(request.after, 1)
        result = { sequence: 1, rows: [] }
      } else {
        assert.equal(request.since, to)
        result = { sequence: 1, rows: [group] }
      }
      break
    case 'resolve': result = request.target; break
    case 'write': {
      const d = request.delivery
      const messageId = 'sent-' + receipts.size
      receipts.set(source + '/' + d.idempotencyKey, { ...d, sender: 'self', messageId, version: 'v1' })
      result = { accepted: true, messageId }
      break
    }
    case 'receipt': result = receipts.get(source + '/' + request.idempotencyKey) ?? null; break
    default: throw new Error('Unexpected operation.')
  }
  const response = structuredClone({ source, op, result, ...(request.scope ? { scope: account } : {}) })
  return override ? override(response) : response
}

const gateway = createGateway()
const { calls } = gateway
const writes = () => calls.filter(c => c.op === 'write')
const options = {
  async fetch(url, init) {
    assert.equal(url, 'http://127.0.0.1:45123/supamec/local-im/v1')
    assert.equal(init.method, 'POST')
    assert.equal(init.credentials, 'omit')
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers.Authorization, 'Bearer ' + token)
    assert(!init.body.includes(token))
    assert(!init.signal.aborted)
    const request = JSON.parse(init.body)
    assert(!request.source.endsWith('.desktop'))
    return Response.json(gateway.respond(request))
  },
  async computerUse(request, signal) {
    assert(!signal.aborted)
    assert(request.source.endsWith('.desktop'))
    assert(!JSON.stringify(request).includes(token))
    return gateway.respond(request)
  },
}
const sources = createLocalSources(options)
assert.deepEqual(sources.map(s => s.id), ['wechat.reader', 'wechat.pad', 'wechat.desktop', 'wecom.reader', 'wecom.desktop'])
const source = id => sources.find(s => s.id === id)
for (const s of sources) {
  assert.equal(s.identity, 'owner')
  assert.equal(s.connectorId, s.id.replace('.', '-'))
  assert.equal(s.setup.connectorId, s.connectorId)
  assert.equal(s.setup.account(vault), null)
  assert.equal(s.write, undefined)
}
const wechat = source('wechat.reader'), pad = source('wechat.pad')
const safe = err => !String(err).includes(token) && !String(err).includes('http://')
const submit = (s, data) => s.setup.submit(data, { vault })
const form = await submit(wechat, {})
assert.deepEqual(form.fields.map(f => [f.name, f.secret]), [['port', false], ['token', true]])
for (const data of [
  { ...input, url: 'http://user:password@127.0.0.1:4500/' }, { ...input, token: token + '\n' },
  ...['0', '80', '01024', '65536', 'http://127.0.0.1', '1234/path', '8000@localhost'].map(port => ({ ...input, port })),
]) await assert.rejects(submit(wechat, data), safe)
await assert.rejects(submit(pad, input), safe)
await assert.rejects(submit(source('wechat.desktop'), user), safe)
assert.equal(calls.length, 0)
for (const fetch of [
  undefined, async () => { throw new Error('http://user:' + token + '@localhost') },
  async () => new Response(null, { status: 307, headers: { location: 'https://example.invalid/' } }),
  async () => Response.json({ source: wechat.id, op: 'session', result: { ...scope(wechat.id), accountId: token } }),
  async () => Response.json({ source: wechat.id, op: 'session', result: scope(wechat.id), extra: token }),
  async () => Response.json({ source: wechat.id, op: 'session', result: scope(wechat.id) }, { headers: { 'content-length': '999999999' } }),
]) {
  const [invalid] = createLocalSources({ fetch })
  await assert.rejects(submit(invalid, input), safe)
  assert.equal(invalid.setup.account(vault), null)
}

async function install(s, data) {
  const answer = await submit(s, data)
  assert.deepEqual(answer, { state: 'connected', account: { id: scope(s.id).tenant + '/self', label: 'self' } })
  assert.deepEqual(s.setup.account(vault), answer.account)
  const connector = await s.connect(ctx)
  assert.equal(connector.archiveAccess, 'private')
  assert.equal(connector.manualDelivery, undefined)
  return connector
}

async function verifyReader(s) {
  const connector = await install(s, input)
  const { owner, grantVersion } = await connector.me()
  await assert.rejects(s.connect({ ...ctx, live: false }), safe)
  const tenant = scope(s.id).tenant
  assert.equal(owner, 'ref:' + s.platform + '/' + tenant + '/participant/self')
  assert(!grantVersion.includes(token))
  const [dm, channel] = (await connector.streams()).items
  assert.equal(parseRef(dm).nativeId, '["self","dm1"]')
  assert.equal((await connector.conversation(channel)).title, 'Project')
  const { members } = await connector.conversation(dm)
  assert.equal((await connector.participant(members[1])).displayName, 'Ada')
  const page = await connector.backfill(dm, from, to)
  const [one] = page.items
  const [two] = (await connector.backfill(dm, from, to, page.next)).items
  const [three] = (await connector.backfill(channel, from, to)).items
  for (const row of [one, two, three]) changeSchema.parse(row)
  assert.equal(parseRef(one.id).nativeId, '["self","dm1","18446744073709551615"]')
  assert.equal(two.replyTo, one.id)
  assert(one.author === members[1] && two.isSelf && two.author === owner && !one.isSelf)
  assert.deepEqual(three.content.blocks.map(b => b.type), ['image', 'file'])
  assert.equal(parseRef(three.content.blocks[1].ref).nativeId, '["self","room@chatroom","third","media2"]')
  async function groupMention(row) {
    gateway.override = response => response.op === 'history' ? {
      ...response, result: { ...response.result, rows: [{ ...group, text: '@self check', ...row }] },
    } : response
    try {
      const [incoming] = (await connector.backfill(channel, from, to)).items
      return changeSchema.parse(incoming).content.blocks[0].spans.filter(s => s.type === 'mention').map(s => s.ref)
    } finally { gateway.override = undefined }
  }
  assert.deepEqual(await groupMention({}), [])
  assert.deepEqual(await groupMention({ mentionIds: ['self', 'self'] }), [owner])
  assert.deepEqual(await groupMention({ mentionIds: ['peer'] }), [members[1]])
  await assert.rejects(groupMention({ mentionIds: ['outsider'] }), safe)
  console.log('PASS membership-checked mention IDs, no display name inference', s.connectorId)
  assert.deepEqual((await connector.backfill(dm, to, to)).items, [])
  await assert.rejects(connector.backfill(channel, from, to, page.next), safe)
  await assert.rejects(connector.backfill(dm, to, from), safe)
  assert.equal(await connector.historyHead(dm, owner, grantVersion), 2)
  assert.equal(await connector.historyHead(dm, one.author, grantVersion), null)
  assert.equal(await connector.historyHead(dm, owner, 'wrong'), null)
  const window = () => connector.verifyHistoryWindow(dm, owner, grantVersion, 1, 2, r => [one.id, two.id].includes(r.id))
  assert(await window())
  assert.equal(await connector.verifyHistoryWindow(dm, owner, grantVersion, 1, 2, () => false), false)
  assert.deepEqual(await connector.confirmMessages(owner, [one, two, three]), new Set([one.id, two.id, three.id]))
  assert.equal((await connector.confirmMessages(owner, [{ ...one, content: two.content }])).size, 0)
  assert.equal((await connector.confirmMessages(one.author, [one])).size, 0)
  gateway.override = response => response.op === 'window' ? { ...response, result: { roomId: 'dm1', rows: [first, first] } } : response
  assert.equal(await window(), false)
  gateway.override = response => response.op === 'history' ? { ...response, scope: { ...response.scope, grantId: 'changed' } } : response
  await assert.rejects(connector.backfill(dm, from, to), safe)
  for (const bad of [
    group, { ...first, sender: 'other' }, { ...first, text: token }, { ...first, raw: token },
    { ...first, media: [{ type: 'image', id: 'http://user:password@host' }] },
  ]) {
    gateway.override = response => response.op === 'history' ? { ...response, result: { ...response.result, rows: [bad] } } : response
    await assert.rejects(connector.backfill(dm, from, to), safe)
  }
  gateway.override = undefined
  assert.equal((await connector.write(dm, { kind: 'send', text: 'Hello' }, 'key', grantVersion)).state, 'unsupported')
  gateway.override = response => response.op === 'history'
    ? { ...response, result: { roomId: 'dm1', rows: [], more: false, gaps: [{ from, to, reason: 'expired' }] } } : response
  assert.deepEqual((await connector.backfill(dm, from, to)).gaps, [{ from, to, reason: 'expired' }])
  gateway.override = undefined
  const store = new Store(':memory:')
  store.protectArchive()
  store.context.packRegistry.register(workPack)
  const runner = new SourceRunner({
    name: s.connectorId, connector, clock: ctx.clock, owner: ctx.owner, store, mailbox: store.mailbox,
    accountId: owner, publish() {},
  })
  try {
    await runner.start()
    await runner.refresh()
    assert.equal(runner.status().link, 'online', runner.status().error)
    const seeds = streamSeeds(store, ctx.owner)
    assert.deepEqual(seeds.map(seed => seed.kind + '/' + seed.title).sort(), ['group/Project', 'person/Ada'])
    assert.deepEqual(streamSeeds(store, 'different-owner'), [])
    const person = seeds.find(seed => seed.kind === 'person')
    assert.equal(person.source.id, s.connectorId)
    assert.deepEqual(sessionMessages(store, person).map(m => m.text), ['Hello', 'OK'])
  } finally {
    await runner.stop()
    store.close()
  }
  return { connector, owner, dm, channel, one, three }
}

async function verifyDelivery(s, connector, archive) {
  const { owner, grantVersion } = await connector.me()
  const { dm, channel, one, three } = archive
  assert.equal(owner, archive.owner)
  const message = { kind: 'send', text: 'fixture message' }
  const reply = { kind: 'reply', text: 'fixture reply', target: one.id }
  const initial = writes().length
  const send = (key, op = message, ref = dm) => connector.write(ref, op, key, grantVersion)
  assert.equal((await connector.probe(dm)).actions.send, 'user')
  assert.equal((await connector.write(dm, message, 'bad', 'wrong')).state, 'denied')
  const disabled = await s.connect({ ...ctx, writeEnabled: false })
  assert.equal((await disabled.write(dm, message, 'bad', (await disabled.me()).grantVersion)).state, 'denied')
  assert.equal((await send('')).state, 'denied')
  assert.equal((await send('bad', message, formatRef({ ...parseRef(dm), nativeId: '["other","dm1"]' }))).state, 'denied')
  assert.equal((await send('bad', message, formatRef({ ...parseRef(dm), platform: 'unknown' }))).state, 'denied')
  assert.equal((await send('bad', { ...reply, target: three.id })).state, 'denied')
  assert.equal((await send('bad', { ...message, mentions: [one.author] })).state, 'unsupported')
  assert.equal((await send('bad', { ...message, target: three.id })).state, 'unsupported')
  gateway.override = response => response.op === 'resolve' ? { ...response, result: { ...response.result, peerId: 'other' } } : response
  assert.equal((await send('bad')).state, 'denied')
  gateway.override = response => {
    if (response.op === 'directory') response.result.rooms[0].peerId = 'other'
    return response
  }
  assert.equal((await send('remapped')).state, 'denied')
  assert.equal((await send('remapped-again')).state, 'denied')
  gateway.override = response => response.op === 'resolve' ? { ...response, scope: { ...response.scope, grantId: 'other' } } : response
  assert.equal((await send('other-grant')).state, 'denied')
  gateway.override = undefined
  assert.equal(writes().length, initial)
  const [sent, parallel] = await Promise.all([send('k1', reply), send('k1', reply)])
  assert(['confirmed', 'unknown'].includes(parallel.state))
  assert.equal(sent.state, 'confirmed')
  assert.equal(sent.evidence.kind, 'read_back')
  assert.equal(sent.evidence.reference, sent.receipt)
  assert.deepEqual(writes().at(-1).delivery.target, { kind: 'dm', roomId: 'dm1', peerId: 'peer' })
  assert.equal(writes().at(-1).delivery.replyTo, first.id)
  assert.equal(writes().at(-1).delivery.grantVersion, grantVersion)
  assert.equal(writes().at(-1).delivery.idempotencyKey, 'k1')
  assert.deepEqual(await send('k1', reply), sent)
  assert.equal((await send('k1', message, channel)).state, 'denied')
  assert.equal(writes().length, initial + 1)
  const renewed = await s.connect(ctx)
  assert.deepEqual(await renewed.reconcile('k1'), sent)
  assert.equal((await renewed.reconcile('none')).state, 'unknown')
  const other = await send('k2', message, channel)
  assert.equal(other.state, 'confirmed')
  assert.deepEqual(writes().at(-1).delivery.target, { kind: 'group', roomId: 'room@chatroom' })
  for (const change of [
    { sender: 'other' }, { text: 'edited' }, { target: { kind: 'group', roomId: 'room@chatroom' } },
    { grantVersion: 'different' }, { binding: '0'.repeat(64) }, { idempotencyKey: 'k2' }, { replyTo: 'another' },
  ]) {
    gateway.override = response => response.op === 'receipt' ? { ...response, result: { ...response.result, ...change } } : response
    assert.equal((await renewed.reconcile('k1')).state, 'unknown')
  }
  gateway.override = response => response.op === 'receipt' ? { ...response, result: null } : response
  assert.equal((await send('k3')).state, 'unknown')
  assert.equal((await send('k3')).state, 'unknown')
  assert.equal(writes().length, initial + 3)
  gateway.override = undefined
  assert.equal((await renewed.reconcile('k3')).state, 'confirmed')
  gateway.override = response => {
    if (response.op === 'write') throw new Error(token)
    return response
  }
  assert.deepEqual(await send('k4'), { state: 'unknown' })
  gateway.override = undefined
  assert.equal((await connector.reconcile('k4')).state, 'confirmed')
  const old = await s.connect(ctx)
  gateway.override = response => response.op === 'session' && response.source === s.id
    ? { ...response, result: { ...response.result, accountId: 'other' } } : response
  assert.equal((await old.write(dm, message, 'k5', grantVersion)).state, 'denied')
  gateway.override = undefined
  assert.equal((await old.status()).link, 'revoked')
  await connector.revoke()
  assert.equal((await send('k6')).state, 'denied')
  assert.equal(writes().length, initial + 4)
}

async function verifyPlatform(platform) {
  const reader = source(platform + '.reader')
  const archive = await verifyReader(reader)
  const desktop = source(platform + '.desktop')
  assert.deepEqual(desktop.deliversFor, [reader.connectorId])
  await assert.rejects(submit(desktop, { ...user, accountId: 'other' }), safe)
  gateway.override = response => response.source === desktop.id
    ? { ...response, result: { ...response.result, tenant: 'other' } } : response
  await assert.rejects(submit(desktop, user), safe)
  gateway.override = undefined
  const computer = await install(desktop, user)
  const later = formatRef({ ...parseRef(archive.dm), nativeId: '["self","later"]' })
  gateway.override = response => {
    if (response.op === 'directory') response.result.rooms.push({ roomId: 'later', kind: 'dm', peerId: 'other' })
    return response
  }
  assert.equal((await computer.probe(later)).actions.send, 'user')
  gateway.override = response => {
    if (response.op === 'directory') response.result.rooms = []
    return response
  }
  await computer.probe(formatRef({ ...parseRef(archive.dm), nativeId: '["self","new"]' }))
  gateway.override = response => {
    if (response.op === 'directory') response.result.rooms[0].peerId = 'other'
    return response
  }
  await assert.rejects(computer.probe(archive.dm), safe)
  gateway.override = undefined
  assert.equal((await computer.probe(archive.dm)).actions.send, 'user')
  assert.deepEqual((await computer.streams()).items, [])
  await assert.rejects(computer.backfill(archive.dm, from, to), safe)
  await verifyDelivery(desktop, computer, archive)
  const stale = await desktop.connect(ctx)
  const auth = await stale.me()
  if (platform === 'wechat') {
    assert.equal(pad.risk.level, 'high')
    const qr = await submit(pad, { ...input, riskAccepted: 'ACCEPT' })
    assert.equal(qr.step, 'qr')
    assert(!JSON.stringify(qr).includes(token) && !JSON.stringify(qr).includes('qr1'))
    const check = { step: 'qr' }
    gateway.override = response => response.op === 'qr.check' ? { ...response, result: { state: 'pending' } } : response
    assert.equal((await submit(pad, check)).step, 'qr')
    gateway.override = undefined
    const client = await install(pad, check)
    await assert.rejects(submit(pad, check), safe)
    assert.deepEqual((await client.streams()).items, (await archive.connector.streams()).items)
    const abort = new AbortController()
    const live = client.watch(undefined, abort.signal)
    assert.deepEqual((await live.next()).value, archive.three)
    abort.abort()
    assert((await live.next()).done)
    const db = new Store(':memory:')
    db.protectArchive()
    db.context.packRegistry.register(workPack)
    const feeds = [reader, pad]
    const runners = []
    try {
      for (const feed of feeds) {
        const connector = await feed.connect(ctx)
        const runner = new SourceRunner({
          name: feed.connectorId, connector, clock: ctx.clock, owner: ctx.owner, store: db, mailbox: db.mailbox,
          accountId: archive.owner, publish() {},
        })
        runners.push(runner)
        await runner.start()
        assert.equal(runner.status().link, 'online', runner.status().error)
      }
      const combined = streamSeeds(db, ctx.owner, [], new Map([[pad.connectorId, pad.archiveAs]]))
      assert.deepEqual(combined.map(s => s.kind).sort(), ['group', 'person'])
      const contact = combined.find(s => s.kind === 'person')
      assert.equal(contact.readers.length, 2, JSON.stringify({
        rooms: combined.map(row => [row.source.id, row.readers]), accounts: db.rawDb.prepare(
          'SELECT connector,session_owner,count(*) AS n FROM account_labels GROUP BY 1,2').all(),
        receipts: db.rawDb.prepare('SELECT connector,session_owner,count(*) AS n FROM message_receipts GROUP BY 1,2').all(),
      }))
      assert.equal(contact.streams.length, 1)
      assert.deepEqual(sessionMessages(db, contact).map(m => m.text), ['Hello', 'OK'])
      const erase = src => eraseSourceEvents(db.rawDb, src.connectorId, { owner: ctx.owner, member: archive.owner })
      assert.equal(erase(reader).events, 0)
      const single = streamSeeds(db, ctx.owner, [], new Map([[pad.connectorId, pad.archiveAs]]))
      assert.deepEqual(single.find(s => s.kind === 'person').key, contact.key)
      assert.deepEqual(sessionMessages(db, single.find(s => s.kind === 'person')).map(m => m.text), ['Hello', 'OK'])
      assert(erase(pad).events > 0)
      assert.deepEqual(streamSeeds(db, ctx.owner), [])
      assert.equal(db.rawDb.prepare('SELECT count(*) AS n FROM event_mailbox').get().n, 0)
      console.log('PASS disconnect either archive preserves the other, last removal clears the mailbox')
      console.log('PASS same-account Reader + Pad project one DM, one group, one copy of each message')
    } finally {
      await Promise.all(runners.map(runner => runner.stop()))
      db.close()
    }
    await verifyDelivery(pad, client, archive)
    await pad.setup.disconnect({ vault })
    assert.equal(pad.setup.account(vault), null)
  }
  await install(reader, input)
  assert.equal(desktop.setup.account(vault), null)
  assert.equal((await stale.write(archive.dm, { kind: 'send', text: 'Hello' }, 'stale', auth.grantVersion)).state, 'denied')
  await desktop.setup.disconnect({ vault })
  await reader.setup.disconnect({ vault })
  assert.equal((await archive.connector.status()).link, 'revoked')
}
for (const platform of ['wechat', 'wecom']) await verifyPlatform(platform)
assert.equal(ambient.mock.callCount(), 0)
assert.deepEqual(vault.listKeys(), [])
console.log('PASS local IM: five sources, private person/group sessions on both readers, QR, live events, delivery binding and read-back. No network.')
