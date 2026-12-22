import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { setImmediate } from 'node:timers/promises'
import { until, withDemo } from './demo-driver.mjs'

registerHooks({
  resolve(specifier, context, next) {
    assert.doesNotMatch(specifier, /^(?:@slack\/|@larksuiteoapi\/|telegram(?:\/|$)|@mtcute\/)/u)
    return next(specifier, context)
  },
})
const { VirtualClock } = await import('../../core/clock.ts')
const { createEventQueue } = await import('../../core/connectors/event-queue.ts')
const { SourceRunner } = await import('../../core/connectors/source-runner.ts')
const { SourceService } = await import('../../core/connectors/source-service.ts')
const { SourceStore } = await import('../../core/connectors/source-store.ts')
const { OutboundChannelRouter } = await import('../../core/outbound/router.ts')
const { Store } = await import('../../core/storage/store.ts')

const clock = new VirtualClock('2026-01-01')
const db = new Store(':memory:')
const store = new SourceStore(db.rawDb, 'owner')
const router = new OutboundChannelRouter()
const id = 'fixture.user'
const channel = 'source.' + id
const readers = ['fixture']
const member = 'ref:fixture/local/participant/me'
const target = 'ref:fixture/local/conversation/room'
const account = { id: 'me', label: 'Fixture' }
const writes = []

async function verifyStatus() {
  let link = 'online', version = 'original', closed = 0
  let runner, queue, pendingProbe, pendingSend
  const adapter = {
    id, connectorId: 'fixture', platform: 'fixture', name: 'Fixture', identity: 'owner',
    risk: { level: 'low', note: 'In memory' },
    capabilities: { history: true, realtime: true, send: true, media: false },
    setup: {
      account: () => account,
      async submit(input) {
        if (input.renew) return { state: 'input_required', step: 'renew', fields: [] }
        return { state: 'connected', account }
      },
      async disconnect() { assert.fail('Retry must preserve credentials') },
    },
    connect() {
      return {
        ownerDeliveryEnabled: true,
        async me() { return { owner: member, grantVersion: version } },
        async status() { return { link } },
        watch(_, signal) {
          queue = createEventQueue(signal)
          return queue
        },
        async streams() { return { items: [target], gaps: [] } },
        async resolve(ref) { return ref },
        async backfill() { return { items: [], gaps: [] } },
        async probe() {
          if (pendingProbe) {
            pendingProbe.started++
            await pendingProbe.promise
          }
          return { live: 'push', history: 'range', actions: { send: 'user' } }
        },
        async write(_, op, key) {
          writes.push(key)
          await pendingSend?.promise
          return { state: 'confirmed', receipt: 'ref:fixture/local/message/test' }
        },
        async close() { closed++ },
        async revoke() { assert.fail('Retry must preserve the account') },
      }
    },
  }
  const host = {
    adapters: [adapter], owner: 'owner', live: false, writeEnabled: true, clock, store, router,
    busy: () => !!runner,
    erase() { assert.fail('Retry must preserve the archive') },
    mount(name, connector, owner, grantVersion, onConnectionChange) {
      assert(!runner)
      runner = new SourceRunner({ name, connector, expectedGrant: { owner, grantVersion }, clock, store: db, publish() {} })
      runner.onConnectionChange = onConnectionChange
      return {
        start: () => runner.start(),
        ready: () => runner.feedStatus().ready,
        link: () => runner.feedStatus().link,
        async stop() { await runner.stop(); runner = undefined },
      }
    },
  }
  let service = new SourceService(host)
  const route = () => service.route(readers, member, target)
  const intent = key => ({ target, op: { kind: 'send', text: 'offline fixture' }, idempotencyKey: key })
  const matches = grant => service.matchesDelivery(readers, member, target, channel, grant)
  const snapshot = () => {
    const [{ phase, reason, writeEnabled }] = service.list()
    return { phase, reason, writeEnabled, canDeliver: service.canDeliver(readers, member), recovering: service.isRecovering(channel) }
  }
  const connected = { phase: 'connected', reason: undefined, writeEnabled: true, canDeliver: true, recovering: false }
  const recovering = { phase: 'connecting', reason: undefined, writeEnabled: false, canDeliver: false, recovering: true }
  const unauthorized = { phase: 'failed', reason: 'authorization', writeEnabled: false, canDeliver: false, recovering: false }
  await using cleanup = new AsyncDisposableStack()
  cleanup.defer(async () => {
    pendingProbe?.resolve()
    pendingSend?.resolve()
    await service.close()
    db.close()
  })

  await service.install(id, {})
  const original = store.get(id)
  const { grantVersion } = await route()
  const writer = router.getWriter(channel)
  assert(matches(grantVersion))
  assert.deepEqual(snapshot(), connected)
  link = 'revoked'
  await clock.advanceBy(5000)
  assert.equal(runner.feedStatus().link, 'revoked')
  const revoked = { ...snapshot(), matches: matches(grantVersion),
    route: await route().then(() => 200, error => error.status),
    write: (await writer.write(intent('revoked'), grantVersion)).state }
  console.log('revoked', JSON.stringify(revoked))
  assert.deepEqual(revoked, { ...unauthorized, matches: false, route: 403, write: 'denied' })
  assert(!router.hasWriter(channel))
  assert.equal((await service.install(id, { renew: true })).result.state, 'input_required')
  assert.equal(closed, 1)
  assert.equal(service.list()[0].phase, 'setup')
  link = 'online'
  version = 'renewed'
  await service.install(id, {})
  assert.deepEqual(store.get(id), original)
  assert.deepEqual(snapshot(), connected)
  assert(!matches(grantVersion))
  const renewed = (await route()).grantVersion
  assert.notEqual(renewed, grantVersion)
  queue.fail(Error('Transient interruption'))
  await until(() => !runner.feedStatus().ready, 'watch interruption')
  assert.deepEqual(snapshot(), recovering)
  assert(!router.hasWriter(channel))
  assert(!matches(renewed))
  await assert.rejects(route(), { status: 403 })
  await assert.rejects(service.install(id, {}), { status: 409 })
  await clock.advanceBy(5000)
  assert.deepEqual(snapshot(), connected)
  pendingProbe = { ...Promise.withResolvers(), started: 0 }
  const pendingRoute = route().then(() => 200, error => error.status)
  const pendingWrite = router.getWriter(channel).write(intent('interrupted'), renewed)
  await until(() => pendingProbe.started === 2, 'route and write probes')
  link = 'offline'
  await clock.advanceBy(5000)
  pendingProbe.resolve()
  pendingProbe = undefined
  const interrupted = { route: await pendingRoute, write: (await pendingWrite).state }
  console.log('interrupted', JSON.stringify(interrupted))
  assert.deepEqual(interrupted, { route: 403, write: 'denied' })
  assert.deepEqual(snapshot(), { phase: 'failed', reason: 'transport', writeEnabled: false, canDeliver: false, recovering: false })
  assert(!matches(renewed))
  await assert.rejects(route(), { status: 403 })
  link = 'online'
  await clock.advanceBy(5000)
  assert.deepEqual(snapshot(), connected)
  assert(matches(renewed))
  pendingSend = Promise.withResolvers()
  const sending = router.getWriter(channel).write(intent('recovered'), renewed)
  await until(() => writes.length, 'delivery dispatched')
  assert.deepEqual(writes, ['recovered'])
  link = 'degraded'
  await clock.advanceBy(5000)
  assert.deepEqual(snapshot(), recovering)
  link = 'online'
  await clock.advanceBy(5000)
  assert.deepEqual(snapshot(), connected)
  const closing = service.close()
  await setImmediate()
  assert.equal(closed, 1, 'The client must stay open until its dispatched write finishes')
  pendingSend.resolve()
  assert.equal((await sending).state, 'confirmed')
  await closing
  assert.equal(closed, 2)
  service = new SourceService(host)
  assert(service.isRecovering(channel))
  pendingProbe = { ...Promise.withResolvers(), started: 0 }
  const startup = service.restore()
  await until(() => pendingProbe.started, 'startup backfill')
  assert.deepEqual(snapshot(), recovering)
  assert(!router.hasWriter(channel))
  pendingProbe.resolve()
  pendingProbe = undefined
  await startup
  assert.deepEqual(snapshot(), connected)
  assert(matches(renewed))
  console.log('PASS reauthorization, retry, offline recovery, delivery drain and restart')
  version = 'rotated'
  await clock.advanceBy(5000)
  console.log('rotated', JSON.stringify(snapshot()))
  assert.deepEqual(snapshot(), unauthorized)
  assert(!matches(renewed))
  await service.install(id, {})
  assert.deepEqual(snapshot(), connected)
  assert(!matches(renewed))
  await service.close()
  link = 'revoked'
  service = new SourceService(host)
  await service.restore()
  assert.deepEqual(snapshot(), unauthorized)
  assert(!router.hasWriter(channel))
  console.log('PASS changed grant and revoked startup')
}

await verifyStatus()

await withDemo(['--verify-sources'], async ({ api, command }) => {
  const slack = async () => (await api('sources')).items.find(item => item.id === 'slack.user')
  assert.equal((await slack()).phase, 'available')
  const result = await api('sources/slack.user/install', 'POST', {})
  assert.equal(result.source.writeEnabled, true)
  await command('restart')
  await until(async () => (await slack()).phase === 'connected', 'restored Slack fixture')
  assert.equal((await slack()).writeEnabled, true)
  assert.equal((await api('setup')).connectors.connected, 1)
  const sessions = (await api('sessions')).sessions.filter(row => row.source?.id === 'slack')
  assert.deepEqual(sessions.filter(row => row.canDeliver).map(row => row.kind).sort(), ['group', 'person'])
  console.log('PASS demo sources, setup and sessions after restart')
})
