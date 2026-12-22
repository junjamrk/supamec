import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

function blockTransport() {
  let desktopLoaded = false
  const blocked = []
  // Loading transport code is forbidden. Resolving it is not: the Telegram source probes whether its runtime is
  // installed with import.meta.resolve, which never loads the module.
  const transport = /\/node_modules\/(?:@slack\/|@mtcute\/|@larksuiteoapi\/|telegram\/)/
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context)
      if (result.url.endsWith('/packs/local-im/desktop.ts')) desktopLoaded = true
      return result
    },
    load(url, context, nextLoad) {
      if (transport.test(url)) {
        blocked.push(url)
        throw new Error('IM transport forbidden in this fixture')
      }
      return nextLoad(url, context)
    },
  })
  globalThis.fetch = async () => {
    blocked.push('fetch')
    throw new Error('Only the injected reader is available')
  }
  return { blocked, desktopLoaded: () => desktopLoaded }
}
const { blocked, desktopLoaded } = blockTransport()
const { createSourceAdapters } = await import('../../packs/sources.ts')

const fields = {
  accountId: 'fixture.owner', roomId: 'fixture.room', replyTo: 'fixture.reply', editor: 'fixture.editor',
  send: 'fixture.send', messageId: 'fixture.latest.id', messageText: 'fixture.latest.text',
}
const mappings = {
  'wechat.desktop': { appId: 'invalid.fixture.personal', fields },
  'wecom.desktop': { appId: 'invalid.fixture.company', fields: { ...fields, tenant: 'fixture.company' } },
}

function fixture(platform = 'wechat') {
  const desktopId = platform + '.desktop'
  const readerId = platform + '.reader'
  const { appId, fields } = mappings[desktopId]
  const scope = { tenant: platform === 'wechat' ? 'personal' : 'company', accountId: 'self', grantId: 'grant' }
  const room = { kind: 'dm', roomId: 'room-1', peerId: 'peer' }
  const directory = {
    contacts: [scope.accountId, room.peerId].map(id => ({ id, kind: 'human', name: 'Same label' })),
    rooms: [room, { kind: 'group', roomId: 'room-2', memberIds: [room.peerId], title: 'Same label' }],
  }
  const endpoint = { port: '15200', token: 'fixture-token-for-local-reader' }
  const rows = [{ room: room.roomId, kind: room.kind, position: 1, id: 'm1', timestamp: 1, sender: room.peerId, text: 'first' }]
  const secrets = new Map()
  const vault = {
    getSecret: key => secrets.get(key) ?? null,
    hasSecret: key => secrets.has(key),
    setSecret: (key, value) => secrets.set(key, value),
    deleteSecret: key => secrets.delete(key),
  }
  const context = { owner: 'fixture', vault, live: true, writeEnabled: true, clock: { now: () => new Date(1) } }
  const journal = new Map()
  const actions = []
  const reads = []
  const state = { allowed: true, draft: '', replyTo: '', roomId: room.roomId, accountId: scope.accountId, tenant: scope.tenant }
  const host = {
    vault, mappings: structuredClone(mappings), allowed: id => id === appId && state.allowed,
    journal: {
      get: key => journal.get(key) ?? null,
      putIfAbsent(key, value) {
        if (journal.has(key)) return false
        journal.set(key, value)
        return true
      },
    },
    provider: {
      async close() { assert.fail('The host owns the provider') },
      async execute(id, action, signal) {
        actions.push(action)
        assert.equal(id, appId)
        signal.throwIfAborted()
        if (action.kind === 'type') state.draft = action.text
        else if (action.kind === 'click' && action.index === 5) {
          const position = rows.length + 1
          rows.push({
            room: room.roomId, kind: room.kind, position, id: 'm' + position, timestamp: position,
            sender: scope.accountId, text: state.draft, ...(state.replyTo && { replyTo: state.replyTo }),
          })
          state.draft = state.replyTo = ''
        } else assert.ok(action.kind === 'observe' || (action.kind === 'click' && action.index === 4))
        const last = rows.at(-1)
        const values = { ...state, editor: state.draft, messageId: last.id, messageText: last.text }
        const elements = ['accountId', 'tenant', 'roomId', 'replyTo', 'editor', 'send', 'messageId', 'messageText']
          .map((key, index) => ({
            index, identifier: fields[key], label: 'Same label', value: values[key],
            role: key === 'editor' ? 'AXTextArea' : key === 'send' ? 'AXButton' : 'AXStaticText',
          })).filter(element => element.identifier)
        state.onAction?.(action, elements)
        return { appId: id, windowId: 'window', title: 'Same label', elements }
      },
    },
  }
  async function fetchReader(url, init) {
    const command = JSON.parse(init.body)
    const { op, source } = command
    reads.push(op)
    assert.equal(source, readerId)
    assert.equal(url, 'http://127.0.0.1:' + endpoint.port + '/supamec/local-im/v1')
    assert.equal(init.headers.Authorization, 'Bearer ' + endpoint.token)
    init.signal.throwIfAborted()
    const envelope = { source, op }
    if (op === 'session') return Response.json({ ...envelope, result: scope })
    assert.deepEqual(command.scope, scope)
    let result
    if (op === 'directory') result = directory
    else {
      assert.equal(command.roomId, room.roomId)
      assert.ok(op === 'head' || op === 'window')
      result = op === 'head' ? { roomId: room.roomId, position: rows.length }
        : { roomId: room.roomId, rows: rows.slice(command.first - 1, command.last) }
    }
    const response = { ...envelope, scope, result }
    return Response.json(state.onResponse?.(response) ?? response)
  }
  function adapters(override, desktopHost = host) {
    const previous = globalThis.fetch
    globalThis.fetch = fetchReader
    try {
      const sources = createSourceAdapters(override, desktopHost)
      return { reader: sources.find(s => s.id === readerId), desktop: sources.find(s => s.id === desktopId) }
    } finally { globalThis.fetch = previous }
  }
  return {
    host, actions, reads, state, scope, directory, rows, journal, context, endpoint, adapters, fetchReader,
    bind: { accountId: scope.accountId }, mapping: host.mappings[desktopId],
  }
}

{
  const f = fixture()
  const { reader, desktop } = f.adapters()
  assert.deepEqual(f.reads, [])
  assert.deepEqual(f.actions, [])
  assert.equal((await desktop.setup.submit({}, f.context)).state, 'input_required')
  await assert.rejects(desktop.setup.submit(f.bind, f.context), { status: 409 })
  await reader.setup.submit(f.endpoint, f.context)
  await assert.rejects(desktop.setup.submit({ ...f.bind, action: { kind: 'click', index: 1 } }, f.context), { status: 400 })
  await assert.rejects(f.adapters(undefined, null).desktop.setup.submit(f.bind, f.context), { status: 503 })
  f.host.allowed = () => false
  const injected = f.adapters(async ({ source, op }) => ({ source, op, result: f.scope }))
  assert.equal((await injected.desktop.setup.submit(f.bind, f.context)).state, 'connected')
  assert.equal((await injected.desktop.connect(f.context)).ownerDeliveryEnabled, true)
  assert.deepEqual(f.actions, [])
  assert.equal(desktopLoaded(), false)
}
assert.deepEqual(blocked, [])
console.log('Desktop catalog, setup boundaries and injected callback verified offline.')

async function connect(f) {
  const { reader, desktop } = f.adapters()
  await reader.setup.submit(f.endpoint, f.context)
  const archive = await reader.connect(f.context)
  const { items: [ref, other] } = await archive.streams()
  const result = await desktop.setup.submit(f.bind, f.context)
  assert.equal(result.state, 'connected')
  const sender = await desktop.connect(f.context)
  const { owner, grantVersion } = await sender.me()
  assert.equal(owner, (await archive.me()).owner)
  assert.equal(result.account.id, f.scope.tenant + '/' + f.scope.accountId)
  assert.deepEqual((await sender.streams()).items, [])
  return { ref, other, sender, grantVersion, reader, desktop }
}

for (const platform of ['wechat', 'wecom']) {
  const f = fixture(platform)
  const { ref, other, sender, grantVersion } = await connect(f)
  assert.deepEqual((await sender.probe(ref)).actions, { send: 'user', reply: 'user' })
  assert.deepEqual((await sender.probe(other)).actions, {})
  const op = { kind: 'send', text: 'offline fixture' }
  assert.equal((await sender.write(other, op, 'key', grantVersion)).state, 'denied')
  assert.equal((await sender.write(ref, op, 'key', 'stale')).state, 'denied')
  assert.equal((await sender.write(ref, { ...op, index: 1 }, 'key', grantVersion)).state, 'unsupported')
  assert.ok(f.actions.every(action => action.kind === 'observe'))
  const sent = await sender.write(ref, op, 'key', grantVersion)
  assert.equal(sent.state, 'confirmed')
  assert.deepEqual(sent.evidence, { kind: 'read_back', reference: sent.receipt, version: '2' })
  assert.ok(f.reads.includes('window'))
  assert.equal(f.journal.size, 2)
  await sender.revoke()
  const restored = await f.adapters().desktop.connect(f.context)
  assert.deepEqual(await restored.reconcile('key'), sent)
  assert.deepEqual(await restored.write(ref, op, 'key', grantVersion), sent)
  assert.deepEqual(f.actions.filter(action => action.kind !== 'observe'), [
    { kind: 'click', index: 4 }, { kind: 'type', text: op.text }, { kind: 'click', index: 5 },
  ])
  f.state.replyTo = 'm2'
  const reply = { kind: 'reply', text: 'fixture reply', target: sent.receipt }
  assert.equal((await restored.write(ref, reply, 'reply-key', grantVersion)).state, 'confirmed')
  assert.equal(f.rows.at(-1).replyTo, 'm2')
  assert.equal(f.rows.length, 3)
  f.rows.at(-1).sender = 'peer'
  assert.equal((await restored.reconcile('reply-key')).state, 'unknown')
  assert.ok(!JSON.stringify([f.actions, ...f.journal]).includes(f.endpoint.token))
}
assert.deepEqual(blocked, [])
console.log('Desktop host verified for both fixture accounts, reader receipts, restart and idempotency.')

assert.equal(desktopLoaded(), true)

{
  const f = fixture()
  const { desktop } = await connect(f)
  const foreign = fixture().context
  for (const key of ['wechat-reader/installation', 'wechat-desktop/installation']) {
    foreign.vault.setSecret(key, f.context.vault.getSecret(key))
  }
  f.reads.length = f.actions.length = 0
  assert.equal(desktop.setup.account(foreign.vault), null)
  await assert.rejects(desktop.setup.submit(f.bind, foreign), { status: 403 })
  await assert.rejects(desktop.connect(foreign), { status: 403 })
  await assert.rejects(desktop.setup.disconnect(foreign), { status: 403 })
  assert.deepEqual(f.reads, [])
  assert.deepEqual(f.actions, [])
}

for (const invalidate of [
  f => { delete f.host.mappings['wecom.desktop'] },
  f => { f.mapping.appId = 'invalid/path'; f.host.allowed = () => true },
  f => { delete f.mapping.fields.tenant },
  f => { f.mapping.fields.roomId = f.mapping.fields.accountId },
  f => { f.mapping.fields.send = ' ' },
  f => { f.mapping.fields.editor = 4 },
  f => { f.mapping.fields.press = 'return' },
  f => { f.mapping.action = { kind: 'click', index: 5 } },
  f => { f.mapping.endpoint = f.endpoint },
  f => { f.host.vault = fixture('wecom').host.vault },
  f => { f.state.allowed = false },
]) {
  const f = fixture('wecom')
  invalidate(f)
  const { reader, desktop } = f.adapters()
  await reader.setup.submit(f.endpoint, f.context)
  await assert.rejects(desktop.setup.submit(f.bind, f.context))
  assert.deepEqual(f.actions, [])
  assert.equal(desktop.setup.account(f.context.vault), null)
}

const ambiguous = [
  f => { f.state.accountId = 'different' },
  f => { f.state.tenant = 'other-company' },
  f => { f.state.roomId = 'unknown-room' },
  f => { f.directory.rooms.push(f.directory.rooms[0]) },
  f => { f.directory.contacts[0].kind = 'bot' },
  f => { f.directory.contacts.push(f.directory.contacts[0]) },
  f => { f.state.onAction = (_, elements) => elements.splice(2, 1) },
  f => { f.state.onAction = (_, elements) => elements.push({ ...elements[2], index: 40 }) },
  f => { f.state.onAction = (_, elements) => elements.push({ ...elements[0], index: 41 }) },
  f => { f.state.onAction = (_, elements) => { elements[2].role = 'AXUnknown' } },
  f => { f.state.onAction = (_, elements) => { for (const e of elements) delete e.identifier } },
]
for (const invalidate of ambiguous) {
  const f = fixture('wecom')
  const { reader, desktop } = f.adapters()
  await reader.setup.submit(f.endpoint, f.context)
  invalidate(f)
  await assert.rejects(desktop.setup.submit(f.bind, f.context), { status: 503 })
  assert.equal(desktop.setup.account(f.context.vault), null)
  assert.ok(f.actions.every(action => action.kind === 'observe'))

  const bound = fixture('wecom')
  const connection = await connect(bound)
  invalidate(bound)
  await assert.rejects(connection.desktop.connect(bound.context))
  assert.equal((await connection.sender.write(connection.ref, { kind: 'send', text: 'blocked' },
    'blocked', connection.grantVersion)).state, 'denied')
  assert.ok(bound.actions.every(action => action.kind === 'observe'))
}
console.log('Rejected invalid host mappings, ambiguous identity and room at setup and connection.')

for (const [reason, revoke] of Object.entries({
  policy: f => { f.state.allowed = false },
  grant: f => { f.scope.grantId = 'rotated' },
  reader: f => { f.context.vault.deleteSecret('wechat-reader/installation') },
  desktop: f => { f.context.vault.deleteSecret('wechat-desktop/installation') },
  writeEnabled: f => { f.context.writeEnabled = false },
  owner: f => { f.context.owner = 'other' },
  mapping: f => { f.mapping.fields.send = 'fixture.other' },
})) {
  const f = fixture()
  const { sender, ref, grantVersion } = await connect(f)
  f.state.onAction = action => { if (action.kind === 'type') revoke(f) }
  const result = await sender.write(ref, { kind: 'send', text: 'do not deliver' }, 'revoked', grantVersion)
  assert.equal(result.state, 'unknown', reason)
  assert.equal(f.rows.length, 1)
  assert.deepEqual(f.actions.filter(a => a.kind !== 'observe').map(a => a.kind), ['click', 'type'])
}

{
  const f = fixture()
  const { desktop, sender, reader, ref, grantVersion } = await connect(f)
  await reader.setup.submit(f.endpoint, f.context)
  assert.equal(desktop.setup.account(f.context.vault), null)
  await assert.rejects(desktop.connect(f.context))
  assert.equal((await sender.write(ref, { kind: 'send', text: 'stale' }, 'old', grantVersion)).state, 'denied')
  assert.ok(f.actions.every(a => a.kind === 'observe'))
}
assert.deepEqual(blocked, [])
console.log('Revocation during input prevents the send click. Reinstalling the reader invalidates old grants.')

{
  const f = fixture()
  const { sender, ref, grantVersion } = await connect(f)
  f.state.onResponse = response => {
    if (response.op === 'window' && f.rows.length === 2) return { ...response, result: { roomId: 'room-1', rows: [] } }
  }
  const op = { kind: 'send', text: 'waiting for the independent reader' }
  assert.equal((await sender.write(ref, op, 'delayed', grantVersion)).state, 'unknown')
  assert.equal((await sender.reconcile('delayed')).state, 'unknown')
  delete f.state.onResponse
  assert.equal((await sender.reconcile('delayed')).state, 'confirmed')
  assert.equal(f.rows.length, 2)
}

async function verifySharedProvider() {
  const { createLocalSources } = await import('../../packs/local-im/index.ts')
  const platforms = { wechat: fixture(), wecom: fixture('wecom') }
  const byApp = new Map(Object.values(platforms).map(f => [f.mapping.appId, f.host.provider]))
  let active = false
  const adapters = createLocalSources({
    fetch: (url, init) => platforms[JSON.parse(init.body).source.split('.')[0]].fetchReader(url, init),
    desktopHost: {
      ...platforms.wechat.host,
      allowed: id => byApp.has(id),
      provider: {
        async close() { assert.fail('Unexpected close') },
        async execute(id, action, signal) {
          assert.equal(active, false, 'overlapping provider calls')
          active = true
          try {
            await new Promise(resolve => setImmediate(resolve))
            return await byApp.get(id).execute(id, action, signal)
          } finally { active = false }
        },
      },
    },
  })
  const { context, endpoint, bind } = platforms.wechat
  await Promise.all(Object.keys(platforms).map(async platform => {
    const reader = adapters.find(s => s.id === platform + '.reader')
    const desktop = adapters.find(s => s.id === platform + '.desktop')
    await reader.setup.submit(endpoint, context)
    assert.equal((await desktop.setup.submit(bind, context)).state, 'connected')
    const sender = await desktop.connect(context)
    assert.equal((await sender.status()).link, 'online')
  }))
}
await verifySharedProvider()
assert.deepEqual(blocked, [])
console.log('Missing read-back stays unconfirmed. Both sources can share one provider during concurrent connection.')
