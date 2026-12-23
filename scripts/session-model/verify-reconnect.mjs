import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { Socket } from 'node:net'

process.env.MEC_NETWORK_DISABLED = '1'
Socket.prototype.connect = () => assert.fail('Network disabled')
registerHooks({
  resolve(specifier, context, next) {
    assert.doesNotMatch(specifier, /^(?:@slack\/|@larksuiteoapi\/|telegram(?:\/|$)|@mtcute\/)/u)
    const resolved = next(specifier, context)
    assert.doesNotMatch(resolved.url, /\/(?:packs|third_party|test)\//u)
    return resolved
  },
})

const { VirtualClock } = await import('../../core/clock.ts')
const { createEventQueue } = await import('../../core/connectors/event-queue.ts')
const { WatchCursorExpired } = await import('../../core/ports.ts')
const { ConnectorSetupError } = await import('../../core/connectors/manifest.ts')
const { SourceService } = await import('../../core/connectors/source-service.ts')
const { SourceStore } = await import('../../core/connectors/source-store.ts')
const { OutboundChannelRouter } = await import('../../core/outbound/router.ts')
const { Store } = await import('../../core/storage/store.ts')
const { createSourcesAndWorkspaceWatcher } = await import('../../core/bootstrap/connectors.ts')
const { eraseSourceEvents } = await import('../../core/storage/source-erasure.ts')
const { SensorBus } = await import('../../core/connectors/sensor-bus.ts')

const id = 'fixture.reader', name = 'fixture', channel = 'source.' + id
const owner = 'owner', member = 'ref:fixture/demo/participant/owner'
const room = 'ref:fixture/demo/conversation/team'
const account = { id: owner, label: 'Owner' }
const clock = new VirtualClock('2026-01-01T00:00:00Z')
const store = new Store(':memory:')
const installations = new SourceStore(store.rawDb, owner)
const router = new OutboundChannelRouter()
const events = [], arrivals = [], polls = [], writes = []
const rows = []

async function verifyReconnect() {
  let offline = false, link = 'online', version = 'v1', saved = account, checks = 0, opens = 0
  let blockHistory, active, connectError, identityError, received
  function message(key) {
    const row = {
      id: 'ref:fixture/demo/message/' + key, kind: 'message.created', stream: room,
      author: 'ref:fixture/demo/participant/other', authorKind: 'human', isSelf: false,
      occurredAt: clock.now().toISOString(), content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: key }] }] },
    }
    rows.push(row)
    return row.id
  }
  const adapter = {
    id, connectorId: name, platform: name, name: 'Fixture', identity: 'owner',
    capabilities: { history: true, realtime: false, send: true, media: false },
    risk: { level: 'low', note: 'Offline only' },
    setup: {
      account: () => saved,
      submit: async () => ({ state: 'connected', account }),
      async disconnect() {},
    },
    connect() {
      opens++
      if (connectError) throw connectError
      return {
        archiveAccess: 'private', deliveryMode: 'poll', pollIntervalMs: 30_000, ownerDeliveryEnabled: true,
        async me() {
          if (identityError) throw identityError
          return { owner: member, grantVersion: version }
        },
        async status() { checks++; return { link } },
        async streams() {
          polls.push(clock.now().getTime())
          if (offline) throw Error('First poll offline')
          return { items: [room], gaps: [] }
        },
        resolve: async ref => ref,
        probe: async () => ({ live: 'poll', history: 'range', actions: { send: 'user' } }),
        async backfill(_stream, from, to) {
          await blockHistory?.()
          return { items: rows.filter(row => row.occurredAt >= from && row.occurredAt <= to), gaps: [] }
        },
        async write(...args) { writes.push(args); return { state: 'confirmed' } },
        async revoke() {},
      }
    },
  }
  function start(adapters = [adapter]) {
    const runtimeConnectors = {}
    const sensorBus = new SensorBus({ clock })
    const { createRunner } = createSourcesAndWorkspaceWatcher({
      options: { clock }, ownerForKnowledge: owner, runtimeConnectors, store, sensorBus,
      publish(event) {
        events.push(event)
        if (event.type === 'change.ingested') received?.resolve(event.data.id)
      },
      processInboundChange: async (_source, _member, row, _at, _version, live) => arrivals.push([row.id, live]),
    })
    return new SourceService({
      adapters, live: false, writeEnabled: true, owner, store: installations, clock, router, vault: {},
      mount(source, connector, owner, grantVersion, changed) {
        assert.equal(runtimeConnectors[source], undefined)
        const { runner, resumeProjections } = createRunner(source, connector, { owner, grantVersion })
        active = runner
        runner.onConnectionChange = changed
        runtimeConnectors[source] = connector
        return {
          start: () => runner.start(), ready: () => runner.connectionStatus().ready,
          link: () => runner.connectionStatus().link, resumeProjections,
          async stop() { await runner.stop(); delete runtimeConnectors[source] },
        }
      },
      erase(source, member) { eraseSourceEvents(store.rawDb, source, { owner, member }); rows.length = 0 },
    })
  }

  const intent = { target: room, op: { kind: 'send', text: 'fixture' }, idempotencyKey: 'fixed' }
  let service = start()
  const listing = () => service.list().find(source => source.id === id)
  async function restart(adapters) {
    await service.close()
    service = start(adapters)
    await service.restore()
  }
  async function unavailable() {
    assert.notEqual(listing().phase, 'connected')
    assert.equal(listing().writeEnabled, false)
    assert.equal(service.canDeliver([name], member), false)
    assert.equal(router.hasWriter(channel), false)
    assert.equal(active.available(room, member, version, clock.now().toISOString()), false)
    await assert.rejects(service.route([name], member, room), { status: 403 })
  }
  async function noRetry() {
    const before = [opens, checks, polls.length]
    await clock.advanceBy(900_000)
    assert.deepEqual([opens, checks, polls.length], before)
  }
  await using cleanup = new AsyncDisposableStack()
  cleanup.defer(async () => {
    await service.close()
    store.close()
  })

  await service.install(id, {})
  assert.equal(listing().writeEnabled, true)
  const original = installations.get(id)
  const route = await service.route([name], member, room)
  const writer = router.getWriter(channel)
  offline = true
  await restart()
  await unavailable()
  assert.equal(events.at(-1).data.link, 'degraded')
  assert.equal(service.isRecovering(channel), true)
  assert.equal((await writer.write(intent, route.grantVersion)).state, 'denied')
  assert.equal(writes.length, 0)
  const history = message('history')
  offline = false
  await clock.advanceBy(59_999)
  assert.equal(polls.length, 2)
  await clock.advanceBy(1)
  console.log('first poll recovery:', listing().phase, 'polls:', polls.length)
  assert.equal(listing().phase, 'connected')
  assert.equal(polls.length, 3)
  assert.equal(service.isRecovering(channel), false)
  assert.deepEqual(installations.get(id), original)
  assert.equal(active.feedStatus().ready, true)
  assert.equal(active.available(room, member, version, clock.now().toISOString()), true)
  assert.equal(events.at(-1).data.link, 'online')
  assert.deepEqual(await service.route([name], member, room), route)
  assert.equal((await router.getWriter(channel).write(intent, route.grantVersion)).state, 'confirmed')
  assert.equal(writes.length, 1)
  await clock.advanceBy(3_000)
  const live = message('live')
  await clock.advanceBy(60_000)
  assert.deepEqual(arrivals, [[history, false], [live, true]])
  assert.deepEqual(events.filter(e => e.type === 'change.ingested').map(e => e.data.id), [history, live])
  console.log('status and arrival: degraded -> online, history and live once')

  offline = true
  await restart()
  await service.restore()
  for (const delay of [60_000, 120_000, 240_000, 300_000, 300_000]) {
    const count = polls.length
    await clock.advanceBy(delay - 1)
    assert.equal(polls.length, count)
    await clock.advanceBy(1)
    assert.equal(polls.length, count + 1)
    await unavailable()
  }
  assert.equal(writes.length, 1)
  await service.close()
  await noRetry()
  service = start()
  link = 'offline'
  offline = false
  await service.restore()
  assert.equal(listing().reason, 'transport')
  assert.equal(service.isRecovering(channel), true)
  await unavailable()
  link = 'revoked'
  await clock.advanceBy(60_000)
  assert.equal(listing().reason, 'authorization')
  assert.equal(service.isRecovering(channel), false)
  link = 'online'
  await noRetry()
  await restart()
  assert.equal(listing().writeEnabled, true)
  const recovered = router.getWriter(channel)
  link = 'revoked'
  await clock.advanceBy(30_000)
  await unavailable()
  assert.equal((await recovered.write(intent, route.grantVersion)).state, 'denied')
  link = 'online'
  await active.refresh()
  await noRetry()
  await unavailable()
  console.log('backoff: 60,120,240,300,300s; close and revoke stopped polling')

  let reads = 0
  blockHistory = () => { version = 'changed'; reads++ }
  await restart()
  console.log('grant changed in backfill:', listing().reason, 'reads:', reads)
  assert.equal(listing().reason, 'authorization')
  assert.equal(reads, 1)
  await noRetry()
  blockHistory = undefined
  version = 'v1'

  blockHistory = () => { saved = null }
  await restart()
  assert.equal(listing().reason, 'authorization', 'authorization removed before history was ready')
  await unavailable()
  await noRetry()
  saved = account
  reads = 0
  blockHistory = () => { if (++reads === 1) throw new WatchCursorExpired('Expired page') }
  await restart()
  assert.equal(listing().phase, 'connected')
  assert.equal(reads, 2)
  blockHistory = undefined

  identityError = new TypeError('fetch failed', { cause: Object.assign(Error(), { code: 'ENETUNREACH' }) })
  await restart()
  identityError = undefined
  await clock.advanceBy(60_000)
  assert.equal(listing().phase, 'connected', 'offline identity request on restore')
  connectError = new ConnectorSetupError(503, 'Unavailable')
  await restart()
  connectError = undefined
  await clock.advanceBy(120_000)
  assert.equal(listing().phase, 'connected', 'adapter offline before mount')
  identityError = new ConnectorSetupError(401, 'Revoked')
  await restart()
  identityError = undefined
  assert.equal(listing().reason, 'authorization')
  await noRetry()
  const savedOpens = opens
  await restart([{ ...adapter, missingDependency: 'test-library', setup: { ...adapter.setup, account: () => assert.fail('Unavailable runtime must not read credentials') } }])
  await noRetry()
  assert.equal(opens, savedOpens)
  assert.equal(listing().reason, 'transport')
  console.log('pre-mount: recovered offline identity and connection, stopped on 401 and missing runtime')

  offline = true
  await restart()
  saved = null
  await clock.advanceBy(60_000)
  assert.equal(listing().reason, 'authorization')
  await noRetry()
  saved = account
  await restart()
  version = 'v2'
  offline = false
  await clock.advanceBy(60_000)
  assert.equal(listing().reason, 'account')
  await noRetry()
  version = 'v1'
  offline = true
  await restart()
  const openedBeforeCancel = opens
  const due = clock.advanceBy(60_000)
  await Promise.all([service.disconnect(id), due])
  assert.equal(opens, openedBeforeCancel, 'a due retry must yield to disconnect')
  assert.equal(installations.get(id), undefined)
  assert.equal(listing().phase, 'available')
  assert.equal(service.isRecovering(channel), false)
  await noRetry()
  console.log('account removed, grant changed, disconnected: no retry')

  await assert.rejects(service.install(id, {}), { status: 502 })
  await noRetry()
  offline = false
  const before = opens
  await restart()
  assert.equal(opens, before, 'failed first install must not auto-connect after restart')
  saved = { ...account, id: 'other' }
  await assert.rejects(service.install(id, {}), { status: 409 })
  saved = account
  assert.equal(installations.get(id), undefined)
  console.log('bad first install: no retry after restart')

  const reader = { ...adapter, capabilities: { ...adapter.capabilities, send: false } }
  const sender = {
    ...adapter, id: 'fixture.desktop', connectorId: 'desktop', deliversFor: [name],
    capabilities: { ...adapter.capabilities, history: false },
  }
  const pair = [reader, sender]
  await restart(pair)
  const pending = message('pending')
  await service.install(id, {})
  await service.install(sender.id, {})
  const paired = await service.route([name], member, room)
  assert.equal(paired.sendChannel, 'source.fixture.desktop')
  await service.close()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  blockHistory = async () => { entered.resolve(); await release.promise; throw Error('History unavailable') }
  service = start(pair)
  const opening = service.restore()
  await entered.promise
  await clock.advanceBy(3_000)
  const readable = arrivals.some(([key]) => key === pending)
  const writable = service.canDeliver([name], member)
  release.resolve()
  await opening
  blockHistory = undefined
  console.log('during catch-up:', { readable, writable })
  assert.deepEqual({ readable, writable }, { readable: false, writable: false })
  await unavailable()
  assert.equal(router.hasWriter(paired.sendChannel), false)
  assert.equal(service.isRecovering(paired.sendChannel), true)
  await clock.advanceBy(63_000)
  assert.equal(service.isRecovering(paired.sendChannel), false)
  assert.equal(service.canDeliver([name], member), true)
  assert.deepEqual(arrivals.filter(([key]) => key === pending), [[pending, false]])
  const pairedWriter = router.getWriter(paired.sendChannel)
  link = 'offline'
  await clock.advanceBy(30_000)
  await unavailable()
  assert.equal((await pairedWriter.write(intent, paired.grantVersion)).state, 'denied')
  assert.equal(writes.length, 1)
  link = 'online'
  await clock.advanceBy(60_000)
  assert.equal(service.canDeliver([name], member), true)
  await service.disconnect(id)
  assert.equal(service.canDeliver([name], member), false)
  assert.equal(router.hasWriter(paired.sendChannel), false)
  console.log('paired delivery: disabled until ready, retired on loss and disconnect')
  await service.disconnect(sender.id)

  let queue
  const push = {
    ...adapter, capabilities: { ...adapter.capabilities, realtime: true },
    connect: () => ({
      ...adapter.connect(), deliveryMode: 'push', watchResume: 'history',
      watch(_cursor, signal) { queue = createEventQueue(signal); return queue },
    }),
  }
  await restart([push])
  const waiting = Promise.withResolvers(), done = Promise.withResolvers()
  blockHistory = () => { waiting.resolve(); return done.promise }
  const installing = service.install(id, {})
  await waiting.promise
  received = Promise.withResolvers()
  const incoming = message('during-push-start')
  queue.push(rows.pop())
  assert.equal(await received.promise, incoming)
  await clock.advanceBy(3_000)
  assert.equal(arrivals.some(([key]) => key === incoming), false)
  await unavailable()
  done.resolve()
  await installing
  blockHistory = undefined
  await clock.advanceBy(3_000)
  assert.deepEqual(arrivals.filter(([key]) => key === incoming), [[incoming, true]])
  link = 'degraded'
  await active.refresh()
  await unavailable()
  assert.equal(listing().phase, 'connecting')
  link = 'online'
  await active.refresh()
  assert.equal(listing().writeEnabled, true)
  link = 'revoked'
  await active.refresh()
  await unavailable()
  await noRetry()
  console.log('push arrival during startup: released once after ready; degraded -> online -> revoked')
}

await verifyReconnect()
