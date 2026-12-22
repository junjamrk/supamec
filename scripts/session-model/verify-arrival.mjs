// Run with Node 24+. Boot Core with a private database and dispatch requests without opening sockets.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { Server, Socket } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { setImmediate as tick } from 'node:timers/promises'

process.umask(0o077)
const cwd = process.cwd()
const root = realpathSync(mkdtempSync(join(tmpdir(), 'session-arrival-')))
const home = join(root, 'home')
const state = join(root, 'state')
const brains = ['work-brain', 'private-brain'].map(name => join(state, 'brains', name))
mkdirSync(home)
for (const dir of brains) {
  mkdirSync(join(dir, '.git'), { recursive: true })
  writeFileSync(join(dir, '.gitignore'), 'index/\n')
}
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, { HOME: home, TMPDIR: root, MEC_STATE_DIR: state, PATH: '', MEC_NETWORK_DISABLED: '1' })
process.chdir(home)
assert.equal(homedir(), home)

function blocked() { throw Error('External operations disabled') }
globalThis.fetch = Socket.prototype.connect = Server.prototype.listen = blocked
for (const key of ['exec', 'execSync', 'execFile', 'spawn', 'spawnSync', 'fork']) childProcess[key] = blocked
childProcess.execFileSync = (file, [prefix, dir, command, flag, value]) => {
  if (file !== 'git' || prefix !== '-C' || !brains.includes(dir)) blocked()
  if (command === 'config' && flag === '--get-regexp' && value === '^user[.](name|email)$') {
    return 'user.name Fixture\nuser.email fixture@example.invalid\n'
  }
  if (command === 'rev-parse' && flag === '--verify' && value === 'HEAD') return ''
  blocked()
}
function captureServer() {
  let dispatch
  http.createServer = handler => Object.assign(new EventEmitter(), {
    listen(port, host) {
      assert.equal(port, 0)
      assert.equal(host, '127.0.0.1')
      dispatch = handler
      this.emit('listening')
    },
    address: () => ({ port: 0 }),
  })
  return (req, res) => dispatch(req, res)
}
const dispatch = captureServer()
syncBuiltinESMExports()
registerHooks({
  resolve(specifier, context, next) {
    if (/^(?:@slack\/|@larksuiteoapi\/|telegram(?:\/|$)|@mtcute\/)/u.test(specifier)) blocked()
    return next(specifier, context)
  },
})

const { createEngine } = await import('../../core/bootstrap/runtime.ts')
const { VirtualClock } = await import('../../core/clock.ts')
const { createEventQueue } = await import('../../core/connectors/event-queue.ts')
const { formatRef } = await import('../../core/domain.ts')
const { InMemoryTestVault } = await import('../../core/security/vault.ts')
const { workPack } = await import('../../packs/work/index.ts')

const token = 'arrival-fixture'
const owner = 'fixture-owner'
const dbPath = join(state, 'core.sqlite')
const clock = new VirtualClock('2026-12-17T12:00:00Z')
const ref = (kind, nativeId) => formatRef({ platform: 'slack', tenant: 'TARRIVAL', kind, nativeId })
const member = ref('participant', 'UOWNER')
const dm = ref('conversation', 'DLIVE')
const archive = ref('conversation', 'DHISTORY')
const peer = stream => ref('participant', stream === dm ? 'UALICE' : 'UBOB')
const account = { id: 'UOWNER', label: 'Owner' }
const judgments = []
const writes = []
const errors = []

async function api(path, method = 'GET') {
  const req = Object.assign(Readable.from([]), {
    url: '/api/' + path, method, socket: {}, headers: { host: 'localhost', 'x-mec-token': token },
  })
  const body = await new Promise(resolve => dispatch(req, Object.assign(new EventEmitter(), {
    writeHead(status) { this.statusCode = status },
    end(text) { this.emit('finish'); resolve({ status: this.statusCode, text }) },
  })))
  assert.equal(body.status, 200, path + ' ' + body.text)
  return JSON.parse(body.text)
}

function message(id, stream = dm) {
  return {
    id: ref('message', id), stream, kind: 'message.created', conversationKind: 'dm',
    isSelf: false, author: peer(stream), authorKind: 'human', occurredAt: clock.now().toISOString(),
    content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: 'Can you check the release notes?' }] }] },
  }
}

const triageModel = {
  model: 'fixture-inbox',
  async generate(request) {
    if (!request.promptVersion.startsWith('session-card-v1')) throw Error('Only session drafts are enabled')
    const { messages: [{ eventId }] } = JSON.parse(request.context)
    judgments.push(eventId)
    return request.output.parse({ items: [], ambient: {
      engage: true, attention: 'needs', reason: 'Direct request', triggerEventId: eventId,
      sorEvidenceRefs: [eventId], replyText: 'Which version should I check?',
    } })
  },
}

const slack = attempt => ({
  id: 'slack.user', connectorId: 'slack', name: 'Fixture Slack', platform: 'slack', identity: 'owner',
  capabilities: { history: true, realtime: true, send: true, media: false },
  risk: { level: 'low', note: 'In process' },
  setup: {
    connectorId: 'slack', account: () => account,
    async submit() { return { state: 'connected', account } },
    async disconnect() {},
  },
  connect() {
    const { label, grantVersion, incoming, release, arrived, paused, fail, replay, changedGrant } = attempt
    let identity = { owner: member, grantVersion }
    return {
      archiveAccess: 'private', deliveryMode: 'push', watchResume: 'history', ownerDeliveryEnabled: true,
      async status() {
        if (changedGrant) identity = changedGrant
        return { link: 'online' }
      },
      async me() { return identity },
      async resolve(stream) { return stream },
      async conversation(stream) { return { ref: stream, kind: 'dm', title: 'DM', members: [member, peer(stream)] } },
      async streams() { return { items: [dm, archive], gaps: [] } },
      async probe() { return { live: 'push', history: 'range', actions: { send: 'user' } } },
      async *watch(_, signal) {
        const events = createEventQueue(signal)
        attempt.push = row => new Promise(resolve => events.push({ row, resolve }))
        if (incoming) { yield incoming; yield incoming }
        arrived.resolve()
        for await (const event of events) {
          yield event.row
          event.resolve()
        }
      },
      async backfill(stream, _from, _to, page) {
        if (stream === dm && !page) {
          const older = { ...message('older-' + label), occurredAt: new Date(clock.now().getTime() - 5000).toISOString() }
          return { items: [older], gaps: [], next: 'second' }
        }
        paused.resolve()
        await release.promise
        if (fail) throw Error('Interrupted backfill')
        const items = stream === archive ? [message('history-' + label, archive)] : [replay ?? incoming]
        return { items, gaps: [] }
      },
      async write(...args) { writes.push(args); return { state: 'denied' } },
      async reconcile() { return { state: 'unknown' } },
      async revoke() {},
    }
  },
})

function boot(attempt, inboundDebounceMs) {
  return createEngine({
    dbPath, clock, apiPort: 0, connectors: {}, capabilities: [], packs: [workPack], pluginsDir: '',
    sourceCatalog: { live: false, writeEnabled: true, adapters: [slack(attempt)] },
    security: { vault: new InMemoryTestVault() }, knowledge: { versionPages: false, dreamIntervalMs: 0 },
    runtime: { watchAgentSpecs: false, runCanaryProbeOnSpawn: false }, skills: { watch: false },
    personalAccess: { owner, token, canView: () => false },
    personalWorker: {
      owner, triageModel, onError: error => errors.push(error),
      chief: { model: { model: 'fixture-chief', turn: blocked } },
      policy: { knowledgeEnabled: false, canRead: () => false, readSource: blocked, settings: blocked },
      outbound: { connector: { write: blocked, reconcile: blocked } },
      proactivity: { inboundDebounceMs, initialSyncMode: 'backfill' },
    },
  })
}

const sourceState = async () => (await api('sources')).items[0]
const sessions = async () => (await api('sessions?scenario=work')).sessions
const expected = []

async function verify(label, { install, grantVersion = 'v1', fail, replay, stale, immediate, changedGrant } = {}) {
  await clock.advanceBy(100)
  const incoming = replay ? undefined : message(label)
  const release = Promise.withResolvers()
  const arrived = Promise.withResolvers()
  const paused = Promise.withResolvers()
  const attempt = { label, grantVersion, incoming, release, arrived, paused, fail, replay, changedGrant }
  const engine = boot(attempt, immediate ? 0 : 2500)
  const drafts = () => engine.outboundGate().listIntents(owner).map(intent => JSON.parse(intent.sourceRef)[2]).sort()
  const checkEffects = () => {
    assert.deepEqual(drafts(), expected.toSorted())
    assert.deepEqual(judgments, expected)
    assert.deepEqual(writes, [])
    assert.deepEqual(errors, [])
  }
  let db
  try {
    await engine.start()
    db = new DatabaseSync(dbPath, { readOnly: true })
    const pending = () => db.prepare(`SELECT event FROM pending_inbound_projections
      WHERE live=1 AND source='slack' AND member=? AND grant_version=?`).all(member, grantVersion).map(row => row.event)
    if (changedGrant) {
      release.resolve()
      await tick()
      await engine.sensorBus().drain()
      const result = await sourceState()
      checkEffects()
      assert.equal(result.phase, 'failed', label + ' must not activate a different grant')
      assert.equal(result.writeEnabled, false)
      assert.equal(attempt.push, undefined)
      assert(!db.prepare('SELECT 1 FROM message_receipts WHERE event=?').get(incoming.id))
      console.log(label + ' refused before subscription')
      return
    }
    const installation = install ? api('sources/slack.user/install', 'POST') : undefined
    const deadline = Promise.withResolvers()
    const startup = [Promise.all([arrived.promise, paused.promise]), deadline.promise]
    if (installation) startup.push(installation.then(() => assert.fail('Expected a blocked backfill')))
    const timeout = setTimeout(() => deadline.reject(Error('Expected a live watch and paused history')), 5000)
    try { await Promise.race(startup) } finally { clearTimeout(timeout) }
    const connecting = await sourceState()
    assert.equal(connecting.phase, 'connecting')
    assert.equal(connecting.writeEnabled, false)
    const session = (await sessions()).find(row => row.streams.includes(dm))
    assert.equal(session.canDeliver, false)
    await engine.sensorBus().drain()
    checkEffects()
    const held = pending()
    console.log(label + ' connecting, live pending after drain:', held.length)
    release.resolve()
    await installation
    await tick()
    const final = await sourceState()
    assert.equal(final.phase, fail ? 'failed' : 'connected')
    assert.equal(final.writeEnabled, !fail)
    await engine.sensorBus().drain()
    if (fail) {
      checkEffects()
      assert.deepEqual(pending(), [incoming.id])
      console.log(label + ' failed, live receipt retained')
      return incoming
    }
    const detail = await api('sessions/' + session.id)
    assert.equal(detail.session.canDeliver, true)
    const latest = incoming ?? replay
    assert.equal(detail.messages.at(-1).id, latest.id)
    console.log(label + ' connected, drafts:', drafts().length - expected.length)
    if (!stale) {
      assert.equal(detail.delivery?.messageId, latest.id, 'Missing live draft after backfill')
      assert.equal(detail.delivery.state, 'draft')
      assert.deepEqual(held, [latest.id])
      expected.push(latest.id)
    } else {
      assert.deepEqual(held, [])
      assert.equal(detail.delivery, undefined)
      const fresh = message('after-rotation')
      await attempt.push(fresh)
      await attempt.push(fresh)
      await engine.sensorBus().drain()
      const current = await api('sessions/' + session.id)
      assert.equal(current.delivery?.messageId, fresh.id)
      expected.push(fresh.id)
    }
    const history = (await sessions()).find(row => row.streams.includes(archive))
    const historical = await api('sessions/' + history.id)
    assert.equal(historical.messages.at(-1).id, ref('message', 'history-' + label))
    assert.equal(historical.delivery, undefined)
    assert.deepEqual(pending(), [])
    checkEffects()
  } finally {
    release.resolve()
    db?.close()
    await engine.stop()
  }
}

try {
  await verify('install', { install: true })
  await verify('restart', { immediate: true })
  const retry = await verify('interruption', { fail: true })
  await verify('same-grant', { replay: retry })
  const stale = await verify('interruption-before-rotation', { fail: true })
  await verify('new-grant', { grantVersion: 'v2', replay: stale, stale: true })
  await verify('foreign-account', { changedGrant: { owner: ref('participant', 'UOTHER'), grantVersion: 'v1' } })
  await verify('foreign-version', { changedGrant: { owner: member, grantVersion: 'other' } })
  console.log('PASS arrival, restart, duplicate watch, history, recovery, grant rotation, post-ready watch, zero writes')
} finally {
  process.chdir(cwd)
  rmSync(root, { recursive: true, force: true })
}
