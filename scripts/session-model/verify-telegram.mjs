import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

function guardImports() {
  const imports = { blockedImports: 0, runtimeProbes: 0 }
  const missingModule = new URL('./absent-mtcute.mjs', import.meta.url).href
  registerHooks({
    load(url, context, next) {
      if (url === missingModule) {
        imports.blockedImports++
        throw new Error('Unexpected runtime load')
      }
      return next(url, context)
    },
    resolve(specifier, context, next) {
      if (specifier === '@mtcute/node') {
        imports.runtimeProbes++
        return { shortCircuit: true, url: missingModule }
      }
      if (/^(?:telegram|@mtcute|@slack|@larksuiteoapi)(?:\/|$)/u.test(specifier)) {
        imports.blockedImports++
        throw new Error('Third-party messaging imports disabled')
      }
      return next(specifier, context)
    },
  })
  return imports
}
const imports = guardImports()
const { normalizeTelegramMessage, telegramDeletion } = await import('../../packs/telegram/normalize.ts')

const account = { selfId: '1001' }
const peer = '-1001234567890'
const stream = 'ref:telegram/1001/conversation/-1001234567890'
const post = 'ref:telegram/1001/message/-1001234567890%2F7'
const message = {
  id: 7, peer, sender: '2002', date: 1700000000, out: false, text: 'Hi 🌎',
  entities: [{ kind: 'mention', offset: 3, length: 2, userId: '1001' }],
  replyTo: { msgId: 4, topId: 2, forumTopic: true },
  media: { kind: 'document', id: '99', name: 'sample.txt', mimeType: 'text/plain' },
}
const [created, edited] = normalizeTelegramMessage({ ...message, editDate: message.date + 5 }, account)
assert.equal(created.id, post)
assert.equal(created.stream, stream)
assert.equal(created.author, 'ref:telegram/1001/participant/2002')
assert.equal(created.thread, 'ref:telegram/1001/message/-1001234567890%2F2')
assert.equal(created.replyTo, 'ref:telegram/1001/message/-1001234567890%2F4')
assert.deepEqual(created.content.blocks[0].spans[1], {
  type: 'mention', ref: 'ref:telegram/1001/participant/1001', label: '🌎',
})
assert.equal(created.content.blocks[1].ref, 'ref:telegram/1001/entity/document%2F99')
assert.equal(edited.target, post)
assert(edited.id.startsWith(post + '%401700000005.'), edited.id)
// Edits are stamped to the second: the same edit read twice keeps its id, two edits in one second stay apart,
// and an edit within the second it was sent is still an edit.
const editAt = (editDate, text) => normalizeTelegramMessage({ ...message, text, editDate }, account)[1]
assert.equal(editAt(message.date + 5, message.text).id, edited.id)
assert.notEqual(editAt(message.date + 5, 'Hi 🌎 again').id, edited.id)
assert.equal(editAt(message.date, 'Hi 🌎 fixed')?.kind, 'message.edited')
assert.equal(telegramDeletion(account, peer, 7, '2002', created.occurredAt).target, post)
const [forward] = normalizeTelegramMessage({ ...message, forwarded: true }, account)
assert.deepEqual(forward.content.blocks[0], { type: 'quote', ref: post, text: message.text })
const [excerpt] = normalizeTelegramMessage({ ...message, replyTo: { msgId: 4, quoteText: 'Quoted request' } }, account)
assert.equal(excerpt.replyTo, created.replyTo)
assert.equal(excerpt.content.blocks[0].type, 'quote')
assert.equal(excerpt.content.blocks[0].text, 'Quoted request')
assert.equal(excerpt.content.blocks[1].type, 'text')
console.log('Telegram archive references, threads, forwards, quotes and revisions OK')

const { createTelegramSource } = await import('../../packs/telegram/index.ts')
const { TelegramApiError } = await import('../../packs/telegram/api.ts')
const { createTelegramSetup } = await import('../../packs/telegram/setup.ts')

function createAccount() {
  const values = new Map()
  const vault = {
    getSecret: key => values.get(key) ?? null,
    hasSecret: key => values.has(key),
    setSecret: (key, value) => values.set(key, value),
    deleteSecret: key => values.delete(key),
  }
  return { values, vault, closed: 0, loggedOut: 0, now: message.date * 1000 }
}
const fixture = createAccount()
const { values, vault } = fixture
const self = { id: '1001', label: 'Fixture owner' }
const credentials = { step: 'credentials', apiId: 9876, apiHash: 'a'.repeat(32), phone: '+15550001234' }
const loginCode = { step: 'code', code: '12345' }
const password = { step: 'password', password: 'fake-2fa-secret' }
const hidden = [credentials.phone, credentials.apiHash, loginCode.code, password.password, 'fake-session-data', 'fake-login-hash']
const safe = value => hidden.every(secret => !String(value).includes(secret))
const login = () => ({
  async sendCode(phone) {
    assert.equal(phone, credentials.phone)
    return { phoneCodeHash: 'fake-login-hash' }
  },
  async signIn(phone, hash, code) {
    assert.equal(phone, credentials.phone)
    assert.equal(hash, 'fake-login-hash')
    if (code !== loginCode.code) throw new TelegramApiError('PHONE_CODE_INVALID')
    throw { text: 'SESSION_PASSWORD_NEEDED' }
  },
  async checkPassword(input) {
    if (input !== password.password) throw new TelegramApiError('PASSWORD_HASH_INVALID')
  },
  async me() { return self },
  async session() { return 'fake-session-data' },
  async close() { fixture.closed++ },
  async logOut() { fixture.loggedOut++ },
})
const dm = 'ref:telegram/1001/conversation/2002'
const excluded = 'ref:telegram/1001/conversation/3003'
const broadcast = 'ref:telegram/1001/conversation/-1001234567891'
const bot = 'ref:telegram/1001/conversation/4004'
const sent = []
const api = {
  identity: self, lookup: [message], historyItems: [message], failure: undefined, duringSend: undefined,
  async me() { return api.identity },
  async dialogs() {
    return [
      { id: peer, kind: 'group', title: 'Forum', forum: true },
      { id: '2002', kind: 'user', title: 'Person' },
      { id: '3003', kind: 'user', title: 'Excluded' },
      { id: '-1001234567891', kind: 'channel', title: 'Broadcast' },
      { id: '4004', kind: 'user', title: 'Bot', bot: true },
    ]
  },
  async history(id, page) {
    assert.equal(id, peer)
    return api.historyItems.slice(0, page.limit)
  },
  async messages(id, ids) {
    assert.equal(id, peer)
    assert.deepEqual(ids, [7])
    return api.lookup
  },
  async *updates() {
    yield { kind: 'new', message: { ...message, peer: '3003' } }
    const memberPost = { ...message, sender: '5555', senderName: 'Group member' }
    yield { kind: 'new', message: memberPost }
    yield { kind: 'edited', message: { ...memberPost, editDate: message.date + 5 } }
    yield { kind: 'deleted', ids: [7], peer }
  },
  async send(id, text, key) {
    sent.push({ id, text, key })
    if (api.failure) throw api.failure
    api.duringSend?.()
    return { ...message, peer: id, text, out: true, sender: self.id, media: undefined, replyTo: undefined }
  },
  async close() { fixture.closed++ },
}
const context = {
  vault, owner: 'host-owner', writeEnabled: true, live: false, clock: { now: () => new Date(fixture.now) },
  config: { excludePeers: ['3003'], includeBroadcastChannels: true },
}
const source = createTelegramSource({ api: () => api, login })
assert.equal(source.id, 'telegram.user')
assert.equal(source.connectorId, 'telegram')
assert.equal(source.identity, 'owner')
assert.equal(source.setup.connectorId, 'telegram')
assert.equal(source.setup.account(vault), null)
vault.setSecret('telegram/session', JSON.stringify({
  userId: self.id, label: self.label, apiId: credentials.apiId, apiHash: credentials.apiHash, session: 'incompatible',
}))
assert.throws(() => source.connect(context), error => error.status === 409 && safe(error.message))
assert.equal(source.setup.account(vault), null)
assert.equal(values.size, 0)
assert.equal(imports.runtimeProbes, 0)
const noRuntime = createTelegramSource()
assert.equal(noRuntime.missingDependency, '@mtcute/node')
assert.equal(imports.runtimeProbes, 1)
assert.throws(() => noRuntime.connect(context))
const submit = async request => {
  const result = await source.setup.submit(request, { vault })
  assert(safe(JSON.stringify(result)))
  return result
}
assert.equal((await submit({})).step, 'credentials')
assert.equal((await submit(credentials)).step, 'code')
assert.equal((await submit({ step: 'cancel' })).step, 'credentials')
assert.equal(fixture.closed, 1)
await assert.rejects(submit(loginCode), { status: 409 })
assert.equal((await submit(credentials)).step, 'code')
await assert.rejects(submit({ ...loginCode, code: '00000' }), { status: 401 })
assert.equal((await submit(loginCode)).step, 'password')
await assert.rejects(submit({ ...password, password: 'wrong' }), { status: 401 })
assert.equal(values.size, 0)
assert.deepEqual(await submit(password), { state: 'connected', account: self })
assert.deepEqual(source.setup.account(vault), self)
assert.equal(fixture.closed, 2)
const timed = createTelegramSetup(login, () => fixture.now)
await timed.submit(credentials, { vault })
fixture.now += 600_001
await assert.rejects(timed.submit(loginCode, { vault }), { status: 409 })
const leaking = createTelegramSetup(() => ({ ...login(), async sendCode() { throw new Error(hidden.join(' ')) } }))
await assert.rejects(leaking.submit(credentials, { vault }), error => error.status === 502 && safe(error.message))
assert(safe(new TelegramApiError(hidden.join(' ')).message))
console.log('Telegram fake login, cancellation, retries and redaction OK')

const storageFault = { getSecret() { throw new Error(hidden.join(' ')) } }
assert.throws(() => source.setup.account(storageFault), error => error.status === 503 && safe(error.message))
const fault = createTelegramSource({ api: () => { throw new Error(hidden.join(' ')) }, login })
assert.throws(() => fault.connect(context), error => error.code === 'REQUEST_FAILED' && safe(error.message))
const connector = await source.connect(context)
assert(!('manualDelivery' in connector) && !('send' in source) && !('send' in connector) && !('deliver' in connector))
assert(safe(JSON.stringify(connector)))
const { owner, grantVersion: grant } = await connector.me()
assert.equal(owner, 'ref:telegram/1001/participant/1001')
assert(grant && safe(grant))
assert.deepEqual((await connector.streams()).items, [stream, dm, broadcast, bot])
assert.deepEqual((await connector.conversation(dm)).members, [owner, created.author])
assert.equal((await connector.participant(created.author)).displayName, 'Person')
assert.equal((await connector.conversation(stream)).kind, 'group')
assert.equal(await connector.conversation(excluded), null)
assert.equal((await connector.probe(excluded)).history, 'none')
assert.equal((await connector.probe(stream)).actions.send, 'user')
assert.equal((await connector.probe(broadcast)).actions.send, undefined)
const from = '2023-11-14T00:00:00Z', to = '2023-11-15T00:00:00Z'
const archive = await connector.backfill(stream, from, to)
assert.equal(archive.items[0].id, post)
assert.deepEqual(JSON.parse(archive.items[0].cursor), [peer, 7, post])
assert.equal(await connector.historyHead(stream, owner, grant), 7)
assert.equal(await connector.historyHead(stream, owner, 'old'), null)
assert.equal(await connector.verifyHistoryWindow(stream, owner, grant, 7, 7, row => row.id === post), true)
assert.equal(await connector.verifyHistoryWindow(stream, owner, grant, 7, 7, () => false), false)
async function verifyConfirmations() {
  assert.deepEqual(await connector.confirmMessages(owner, archive.items), new Set([post]))
  assert.deepEqual(await connector.confirmMessages(created.author, archive.items), new Set())
  api.lookup = [{ ...message, text: 'changed' }]
  assert.deepEqual(await connector.confirmMessages(owner, archive.items), new Set())
}

await verifyConfirmations()

api.historyItems = [{ ...message, peer: '2002' }]
await assert.rejects(connector.backfill(stream, from, to))
await assert.rejects(connector.backfill(excluded, from, to))
const events = await Array.fromAsync(connector.watch())
assert.deepEqual(events.map(row => row.kind), ['message.created', 'message.edited', 'message.recalled'])
assert(events.every(row => row.stream === stream))
assert.equal(events[2].target, post)
assert.equal(events[2].author, events[0].author)
assert.equal((await connector.participant(events[0].author)).displayName, 'Group member')
console.log('Telegram account, grant, scoped history, updates and read-back OK')

const op = { kind: 'send', text: 'Fixture text' }
const deliver = (key, target = stream, action = op, version = grant) => connector.write(target, action, key, version)
const other = await source.connect({ ...context, owner: 'second-owner' })
const otherGrant = (await other.me()).grantVersion
assert.notEqual(otherGrant, grant)
assert.equal((await deliver('cross-owner', stream, op, otherGrant)).state, 'denied')
await other.revoke()
const readonly = await source.connect({ ...context, writeEnabled: false, config: {} })
assert(!(await readonly.streams()).items.includes(broadcast))
assert.equal((await readonly.write(stream, op, 'blocked', grant)).state, 'denied')
assert.throws(() => source.connect({ ...context, owner: '  ' }))
for (const target of [excluded, broadcast, bot, dm.replace('2002', '9009'), stream.replace('1001/', '8/'),
  stream.replace('telegram', 'other'), stream.replace('/-', '/%2D'), post]) {
  assert.equal((await deliver('blocked', target)).state, 'denied')
}
assert.equal((await deliver('blocked', stream, op, 'wrong')).state, 'denied')
assert.equal((await deliver('  ')).state, 'denied')
assert.equal((await deliver('blocked', stream, { ...op, text: ' ' })).state, 'denied')
assert.equal((await deliver('blocked', stream, { ...op, target: post })).state, 'denied')
assert.equal((await deliver('blocked', stream, { ...op, mentions: [owner] })).state, 'unsupported')
api.identity = { ...self, id: '9999' }
assert.equal((await deliver('wrong-account')).state, 'denied')
api.identity = self
assert.equal(sent.length, 0)
const outgoing = { ...message, sender: self.id, out: true, text: op.text, media: undefined, replyTo: undefined }
api.lookup = [outgoing]
const confirmed = { state: 'confirmed', receipt: post, evidence: { kind: 'read_back', reference: post, version: '7' } }
const concurrent = await Promise.all([deliver('same'), deliver('same'), deliver('different')])
assert.deepEqual(concurrent, [confirmed, confirmed, { state: 'denied' }])
assert.equal(sent.length, 1)
assert.equal(sent[0].id, peer)
assert.equal(sent[0].text, op.text)
assert(sent[0].key)
assert.equal((await deliver('same', dm)).state, 'denied')
assert.equal((await deliver('same', stream, { ...op, text: 'different' })).state, 'denied')
assert.equal((await deliver('fast')).state, 'denied')
assert.deepEqual(await connector.reconcile('same'), confirmed)
assert.equal((await connector.reconcile('missing')).state, 'unknown')
assert.equal(sent.length, 1)

fixture.now += 5_000
api.lookup = []
assert.equal((await deliver('pending')).state, 'unknown')
for (const wrong of [{ peer: '2002' }, { out: false }, { sender: '2002' }, { text: 'changed' }, { media: message.media }, { replyTo: message.replyTo }, { editDate: message.date + 1 }, { id: 8 }]) {
  api.lookup = [{ ...outgoing, ...wrong }]
  assert.equal((await connector.reconcile('pending')).state, 'unknown')
}
api.lookup = [outgoing]
assert.deepEqual(await connector.reconcile('pending'), confirmed)
assert.equal(sent.length, 2)
api.identity = { ...self, id: '9999' }
assert.equal((await connector.reconcile('pending')).state, 'unknown')
assert.equal(await connector.historyHead(stream, owner, grant), null)
assert.equal((await connector.confirmMessages(owner, archive.items)).size, 0)
api.identity = self
fixture.now += 5_000
api.failure = new TelegramApiError('FLOOD_WAIT', 10)
assert.equal((await deliver('timeout')).state, 'unknown')
api.failure = undefined
fixture.now += 5_000
assert.equal((await deliver('blocked-by-flood')).state, 'denied')
fixture.now += 5_000
assert.equal((await deliver('timeout')).state, 'unknown')
assert.equal(sent.length, 3)
const vaultKey = 'telegram/session'
const current = JSON.parse(vault.getSecret(vaultKey))
api.duringSend = () => vault.setSecret(vaultKey, JSON.stringify({ ...current, session: 'replacement' }))
assert.equal((await deliver('rotated')).state, 'unknown')
assert.equal((await connector.reconcile('same')).state, 'unknown')
assert.equal((await deliver('stale')).state, 'denied')
assert.equal((await connector.status()).link, 'revoked')
assert.equal(sent.length, 4)
await connector.revoke()
await readonly.revoke()
assert.equal((await deliver('revoked')).state, 'denied')
await source.setup.disconnect({ vault })
assert.equal(fixture.loggedOut, 1)
assert.equal(source.setup.account(vault), null)
assert.equal(values.size, 0)
assert.equal(imports.blockedImports, 0)
assert.equal(imports.runtimeProbes, 1)
console.log('Telegram owner-only writes, rate limits, idempotency, reconciliation and revocation OK')
