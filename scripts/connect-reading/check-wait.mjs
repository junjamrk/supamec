import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { until, withDemo } from '../session-model/demo-driver.mjs'
import { inject } from './inject.mjs'
import { signature, startAt } from './traffic.mjs'

export const demoReading = ['--verify-sources','--reading-lab','--with-provider','--live-reading','--at=' + startAt]
export async function addReader({ api, provider }, model='fixture-a', purpose='reading', decision) {
  const path = 'models/connections'
  const { id } = await api(path, 'POST', {
    name: 'Local reading', baseUrl: provider, wireApi: 'chat', models: [model], decision,
  })
  const selected = { id, model, kind: 'provider' }
  await api(path + '/uses', 'PUT', { purpose, selected })
  return selected
}
export async function install({ api }) {
  await api('sources/slack.user/install', 'POST', {})
  await until(async () => (await api('sources')).items.some(s => s.id === 'slack.user' && s.phase === 'connected'), 'installed connector')
  await pause(600)
}
if (import.meta.main) await withDemo(demoReading, async ctx => {
  const { rows, api, command } = ctx
  const work = () => rows('SELECT judge_wait,judged_at,judgment,lane,rules FROM reading_items')
  const pending = () => rows('SELECT done,retry_at FROM chat_work WHERE done=0')
  const count = () => rows("SELECT id FROM model_usage WHERE stage='judge'").length
  const print = () => console.log(JSON.stringify({ work:work(), pending:pending(), calls:count() }))
  const expect = (f, name) => until(f, name, 10000).catch(e => {print();throw e})
  await install(ctx)
  await inject(command, [{ room:'group',text:signature }])
  await expect(() => work()[0]?.judge_wait==='no_reading_source', 'rules without source')
  assert.equal(pending().length,1)
  assert.equal(count(),0)
  await command('restart')
  await expect(() => work()[0]?.judge_wait==='no_reading_source', 'persisted')
  assert.equal(count(),0)
  console.log('PASS source installed without a reading model: one pending, zero calls before and after restart')
  await addReader(ctx, 'incomplete')
  await expect(() => work()[0]?.judge_wait==='invalid_response', 'partial response')
  await pause(800)
  assert.equal(count(),1)
  assert.equal(work()[0].judgment,null)
  assert.equal(pending()[0].retry_at,0)
  assert.equal(rows('SELECT * FROM dead_letter_batches').length,0)
  assert.equal(rows('SELECT * FROM chat_signals').length,0)
  console.log('PASS malformed batch: no action or negative decision, one attempt, no automatic retry')
  const selected=await addReader(ctx)
  await expect(() => work()[0]?.judgment, 'restored')
  assert.equal(JSON.parse(work()[0].judgment).needs_owner,true)
  assert.equal(work()[0].lane,'live')
  assert.equal(count(),2)
  assert.equal(pending().length,0)
  await api('models/connections/uses','PUT',{ purpose:'reading',selected })
  await command('restart')
  await pause(600)
  assert.equal(count(),2)
  const tasks=(await api('ledger')).pending_me.filter(row=>row.systemOfRecord==='chat')
  assert.equal(tasks.length,1)
  console.log('PASS corrected source: one subsequent decision, one actionable unsigned request and no repeat after reassignment and restart')
})
