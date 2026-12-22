import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UsageLedger } from '../../core/model/usage.ts'
import { migrate } from '../../core/storage/migrate.ts'
import { MIGRATIONS } from '../../core/storage/migrations/index.ts'
import { collect } from './G2.mjs'

function main() {
  const state = mkdtempSync(join(tmpdir(), 'cache-'))
  const db = new DatabaseSync(join(state, 'super-agent.sqlite'))
  const at = Date.parse('2026-12-21T02:10:00Z')
  const day = '2026-12-21'
  const owner = 'lab'
  const get = () => {
    const { root } = collect({ day, state, zone: 'UTC', sample: true, owner })
    return JSON.parse(readFileSync(join(root, '调用.json'), 'utf8')).items.map(i => i.cacheHitRatio)
  }
  try {
    migrate(db, MIGRATIONS.filter(m => Number(m.id.slice(0,3)) <= 87))
    for (const [id, cached] of [['miss',0],['read',10]]) {
      db.prepare("INSERT INTO model_usage(id,owner,at,day,origin,purpose,sourceKind,provider,model,outcome,measurement,input,cached) VALUES (?,?,?,?,'owner','chief','metered','test','test','ok','measured',50,?)")
        .run(id, owner, at, day, cached)
    }
    assert.deepEqual(get(), [null, 0.2])
    migrate(db, MIGRATIONS)
    migrate(db, MIGRATIONS)
    const ledger = new UsageLedger({ db, owner, now: () => at, timeZone: 'UTC' })
    assert.equal(ledger.receipt('miss').cacheHitRatio, null)
    assert.equal(ledger.receipt('read').cacheHitRatio, 0.2)
    const input = { provider: 'test', model: 'test', sourceKind: 'local', context: { origin: 'owner', purpose: 'chief' } }
    for (const n of [0, 5]) {
      const ticket = ledger.begin(input)
      ticket.settle('ok', { kind: 'measured', input: n, output: 1, cached: 0, cacheReported: true })
      assert.equal(ledger.receipt(ticket.id).cacheHitRatio, n === 0 ? null : 0)
    }
    assert.deepEqual(get(), [null, 0.2, null, 0])
    console.log('通过。087 基线零与正值、重复迁移、零分母、明确的零命中均保留。', get())
  } finally { db.close() }
}
main()
