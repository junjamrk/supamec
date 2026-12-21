import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { PerceptionEngine } from '../../perception/engine.ts'
import { migrate } from '../../storage/migrate.ts'
import { MIGRATIONS } from '../../storage/migrations/index.ts'

test('PerceptionEngine ingests inside an active host transaction and leaves the connection open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perception-injected-tx-'))
  try {
    const dbPath = join(dir, 'shared.sqlite')
    const sharedDb = new DatabaseSync(dbPath)
    migrate(sharedDb, MIGRATIONS)
    sharedDb.exec('BEGIN IMMEDIATE')
    const engine = new PerceptionEngine({ db: sharedDb, defaultOwner: 'u_owner' })
    engine.registerActor({ personId: 'u_owner', canonicalName: 'Owner', isOwner: true })
    engine.registerActor({ personId: 'u_peer', canonicalName: 'Peer' })

    const t0 = Date.parse('2026-12-09T01:00:00Z')
    await engine.ingest(
      {
        kind: 'chat',
        eventId: 'tx_msg_1',
        cardMeta: { actionableForOwner: true, terminalState: 'open', entityKey: 'release:1' },
        owner: 'u_owner',
        streamId: 'dm_peer',
        audienceScope: 'dm:u_owner:u_peer',
        senderId: 'u_peer',
        isSelf: false,
        text: '请确认一下发布超时配置，我这边等你的结果',
        timestampMs: t0,
      },
      { immediateFlush: true },
    )

    const ctx = engine.pullContext({ owner: 'u_owner', focusQuery: '发布超时', caller: 'owner' })
    assert.ok(ctx.openLoops.length >= 1, 'Expected open loop created inside shared transaction')

    // Closing engine MUST NOT close the injected sharedDb
    engine.close()
    assert.equal(sharedDb.isTransaction, true)
    sharedDb.exec('COMMIT;')

    // Injected DB remains open and readable after engine.close()
    const loopCount = (sharedDb.prepare('SELECT count(*) AS c FROM open_loops').get() as { c: number }).c
    assert.equal(loopCount, 1)

    // Engine itself is marked closed and refuses further ingest
    await assert.rejects(
      () =>
        engine.ingest({
          kind: 'chat',
          eventId: 'tx_msg_2',
          owner: 'u_owner',
          streamId: 'dm_peer',
          audienceScope: 'dm:u_owner:u_peer',
          senderId: 'u_peer',
          isSelf: false,
          text: 'ping',
          timestampMs: t0 + 1000,
        }),
      /PerceptionEngine is closed/u,
    )

    sharedDb.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Standalone PerceptionEngine({ dbPath }) retains ownsDb = true and closes owned handle on close()', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perception-owned-db-'))
  try {
    const dbPath = join(dir, 'standalone.sqlite')
    const engine = new PerceptionEngine({ dbPath, defaultOwner: 'u_owner' })
    const mode = String((engine.db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string })?.journal_mode ?? '')
    assert.equal(mode.toLowerCase(), 'wal')
    engine.close()
    assert.throws(() => engine.db.prepare('SELECT 1').get())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('owners sharing the same connector room and event ids flush separate episodes', async t => {
  const engine = new PerceptionEngine()
  t.after(() => engine.close())
  const event = { kind: 'chat', eventId: 'msg-1', streamId: 'room', audienceScope: 'dm:room',
    senderId: 'peer', isSelf: false, timestampMs: 1000 } as const
  await engine.ingest({ ...event, owner: 'alice', text: '请核对本周的发布时间' })
  await engine.ingest({ ...event, owner: 'bob', text: '请核对本周的发布时间与预算' })
  const first = await engine.flushWarmMicroBatch('alice')
  assert.ok(first.assimilatedSituations.length > 0)
  assert.ok(first.assimilatedSituations.every(s => s.owner === 'alice'))
  assert.equal(engine.disentangler.hasPending('bob'), true)
  const second = await engine.flushWarmMicroBatch('bob')
  assert.ok(second.assimilatedSituations.length > 0)
  assert.ok(second.assimilatedSituations.every(s => s.owner === 'bob'))
})
