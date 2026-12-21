import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { addReader, install } from './check-wait.mjs'
import { budget, meteredDemo } from './check-limits.mjs'
import { inject } from './inject.mjs'
import { day, signature, moved } from './traffic.mjs'

export async function qualify(ctx) {
  await addReader(ctx)
  const shadow = await addReader({ ...ctx, provider: 'https://metered.invalid/v1' }, 'fixture-b', 'shadow')
  const request = {use:'shadow',offset:0}
  for (let i = 0; i < 16; i++) {
    const result = await ctx.api('models/reading/measure','POST',request)
    assert(!result.unavailable)
    request.run = result.run
    request.offset = result.completed
  }
  await ctx.command('calibrate')
  const quality = await ctx.api('models/reading/quality')
  const active = quality.promotions.filter(row => row.status === 'promoted')
  assert.deepEqual(active.map(row => row.kind), ['needs_owner'])
  assert.equal(quality.pairs, 800)
  console.log('PASS only needs_owner promoted from 400 measured and 800 paired bilingual examples')
  return shadow
}

export const mixedDemo = [...meteredDemo, '--mixed-reading']
if (import.meta.main) await withDemo([...mixedDemo, ...process.argv.slice(2)], async ctx => {
  const { command, api, rows } = ctx
  const { counts, waiting, set } = budget(ctx)
  await qualify(ctx)
  await install(ctx)
  await set({ dailyTokens:0 })
  const incoming = [signature, ...day[0].rows.slice(0, 3).map(row => row.text)].map(text => ({room:'group',text}))
  const judgeCalls = () => rows("SELECT model,role,outcome FROM model_usage WHERE source='slack' AND stage='judge' ORDER BY seq")
  const show = () => console.log('Traffic', JSON.stringify({ ...counts(), waiting: waiting('judge'), calls:judgeCalls() }))
  await inject(command, incoming)
  await until(() => waiting('judge') === incoming.length, 'second reader waiting').catch(error => { show(); throw error })
  assert.equal(counts().judged,0)
  assert.equal(judgeCalls().length,1)
  assert.equal(rows('SELECT * FROM reading_findings').length,0)
  show()
  const checkpoints = () => rows('SELECT judge_checkpoint FROM reading_items WHERE judge_checkpoint IS NOT NULL')
  assert.equal(checkpoints().length, 4)
  assert(!JSON.stringify(checkpoints()).includes(signature))
  const session = rows('SELECT session FROM reading_items LIMIT 1')[0].session
  await api('models/reading/depth','PATCH',{session,level:'judge'})
  await command('restart')
  await pause(950)
  show()
  await set({ dailyTokens: 500000 })
  await until(() => counts().judged === incoming.length,'both judgments accepted')
  const read = async (model = '') => {
    const receipt = await api('models/reading/receipts?stage=judge' + (model && '&model=' + model))
    const source = receipt.items.find(i => i.source === 'slack')
    return { calls: source?.calls, messages: source?.messages, tasks: source?.tasks }
  }
  const inspect = async () => [await read(), await read('fixture-a'), await read('fixture-b')]
  const result = await inspect()
  show()
  console.log('Total, primary, promoted',JSON.stringify(result))
  assert.deepEqual(result, [
    {calls:2,messages:4,tasks:1}, {calls:1,messages:4,tasks:0}, {calls:1,messages:4,tasks:1},
  ])
  assert(judgeCalls().every(row => row.role === 'active' && row.outcome === 'ok'))
  assert.equal(rows('SELECT * FROM reading_findings WHERE kind=\'task\'').length,1)
  assert((await api('ledger')).pending_me.some(item=>item.conclusion.includes('签字')))
  console.log('PASS neither paying twice nor treating a blocked partial batch as a negative; both readers credited only for their active work')
  await command('restart')
  await pause(800)
  assert.deepEqual(await inspect(), result)
  await inject(command, [{room:'group',text:moved}], 5000)
  await until(() => counts().judged === 5, 'next arrival')
  assert.equal(judgeCalls().length, 4)
  assert.equal(checkpoints().length, 0)
  assert.equal((await read('fixture-a')).messages, 5)
  assert.equal((await read('fixture-b')).messages, 5)
  assert.equal((await read()).messages, 5)
  console.log('PASS restart preserves attribution and subsequent work is independent')
  await api('models/reading/depth','PATCH',{session,level:null})
  await until(() => counts().digest === 5 && counts().deep === 1, 'more detail', 10000)
  assert.equal((await read('fixture-a')).tasks, 0)
  assert.equal((await read('fixture-b')).tasks, 1)
  assert.equal((await api('models/reading/receipts?stage=deep')).totals.tasks,0)
  assert.equal((await api('models/reading/receipts')).totals.tasks,1)
  const [facts] = rows(`SELECT m.model,s.data->>'$.signal.model' recorded,i.adoption->>'$.judge' adopter
     FROM reading_findings f JOIN reading_items i USING(scope,version,event)
     JOIN model_usage m ON m.id=f.call JOIN chat_signals s ON s.scope=i.scope AND s.version=i.version AND s.anchor=i.event
     WHERE f.kind='task'`)
  assert.equal(facts.model,'fixture-b')
  assert.equal(facts.recorded,facts.adopter)
  console.log('PASS title and deadline enrichment preserved the discovering judge in the source row, task and receipts')
})
