import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { budget, connect, meteredDemo } from './check-limits.mjs'
import { inject } from './inject.mjs'
import { direct, oversized } from './traffic.mjs'

await withDemo(meteredDemo, async ctx => {
  await connect(ctx)
  const { set, view, usage, counts, waiting, get } = budget(ctx)
  const judge = () => usage().filter(row => row.stage === 'judge')
  await set({ dailyTokens: 10000 })
  await inject(ctx.command, [{ room:'group', text:oversized }])
  await until(() => waiting('judge') === 1, 'large message waiting')
  assert.equal(usage().length, 0)
  assert((await get()).waiting.some(row => row.stage === 'judge' && row.count === 1 && row.reason === 'limit'))
  console.log('Oversize', Buffer.byteLength(oversized), 'bytes, after admission', JSON.stringify(await view()))
  await inject(ctx.command, [{ room:'dm', text:direct }])
  await until(() => counts().judged === 1 || waiting('judge') === 2, 'short message')
  assert.equal(counts().judged, 1, 'An oversized item must not consume an unrelated room’s budget')
  await until(() => counts().digest === 1 && counts().deep === 1, 'complete short request')
  assert.equal(judge().length, 1)
  assert.equal(waiting('judge'), 1)
  assert.equal((await ctx.api('ledger')).pending_me.filter(item => item.conclusion.includes('链接')).length, 1)
  assert((await view()).used < 10000)
  console.log('PASS short DM completed independently', JSON.stringify(await view()))
  await ctx.command('restart')
  await pause(700)
  assert.equal(judge().length, 1)
  assert.equal(waiting('judge'), 1)
  await set({ dailyTokens: 100000 })
  await until(() => counts().judged === 2 && counts().digest === 2, 'oversize recovery', 18000)
  assert.equal(judge().length, 2)
  assert.equal(waiting('judge'), 0)
  assert(usage().every(row => row.outcome === 'ok' && row.charged <= row.reserved))
  console.log('PASS visible deferred item resumed once after increasing the cap', JSON.stringify(usage().map(({stage, reserved, charged}) => ({stage,reserved,charged}))))
})
