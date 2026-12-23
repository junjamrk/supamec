import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { UsageLedger } from '../../core/model/usage.ts'
import { migrate } from '../../core/storage/migrate.ts'
import { MIGRATIONS } from '../../core/storage/migrations/index.ts'
import { collect, distribution } from './G2.mjs'

async function check() {
  const state = mkdtempSync(join(tmpdir(), 'g2-upgrade-'))
  const db = new DatabaseSync(join(state, 'super-agent.sqlite'))
  const input = { provider: 'test', model: 'test', sourceKind: 'local', context: { origin: 'owner', purpose: 'chief' } }
  const day = '2026-12-21'
  const now = () => Date.parse(day + 'T00:15:00Z')
  const ledger = owner => new UsageLedger({ db, owner, now, timeZone: 'UTC' })
  try {
    migrate(db, MIGRATIONS.filter(m => Number(m.id.slice(0, 3)) < 87))
    db.prepare(`INSERT INTO model_usage(id,owner,at,day,origin,purpose,sourceKind,provider,model,outcome)
      VALUES ('old','one',?,?,'owner','chief','local','test','test','ok')`).run(now(), day)
    migrate(db, MIGRATIONS)
    migrate(db, MIGRATIONS)
    const owner = ledger('one')
    const get = id => db.prepare('SELECT elapsedMs, outcome FROM model_usage WHERE id=?').get(id)
    assert.equal(get('old').elapsedMs, null)
    const stuck = owner.begin(input)
    const other = ledger('two').begin(input)
    owner.recover()
    assert.equal(get(stuck.id).elapsedMs, null)
    assert.equal(get(stuck.id).outcome, 'interrupted')
    assert.equal(get(other.id).outcome, 'pending')
    const call = owner.begin(input)
    await delay(30)
    call.settle('failed', { kind: 'unreported' })
    const elapsed = get(call.id).elapsedMs
    assert(elapsed >= 20)
    await delay(15)
    call.settle('ok', { kind: 'measured', input: 100, cached: 80, output: 7 })
    assert.equal(get(call.id).elapsedMs, elapsed)
    assert.equal(get(call.id).outcome, 'failed')
    const selection = { state, day, zone: 'UTC', sample: true }
    assert.throws(() => collect(selection), /多个本人/)
    assert.throws(() => collect({ ...selection, owner: 'one', zone: 'America/New_York' }), /时区/)
    const result = collect({ ...selection, owner: 'one' })
    assert.equal(result.missing.length, 4)
    assert.deepEqual(distribution([null, 8, 3, 7, 6]), { n: 4, missing: 1, p50: 6, p95: 8, max: 8 })
    console.log('通过。旧库迁移、重启、失败耗时、重复结算、分位、时区、本人隔离和缺项。等待 30 毫秒，实测', elapsed)
  } finally { db.close() }
}
await check()
