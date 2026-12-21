import assert from 'node:assert/strict'
import { until } from '../session-model/demo-driver.mjs'
import { ask, budget, warm } from './check-limits.mjs'
import { addReader, install } from './check-wait.mjs'
import { inject } from './inject.mjs'
import { direct, signature, moved } from './traffic.mjs'

export async function meteredAccount(ctx) {
  const {api} = ctx
  await install(ctx)
  const p = await api('models/connections', 'POST', {
    name:'Team API', baseUrl:'https://metered.invalid/v1', wireApi:'chat', models:['fixture-a'],
    costPerMillionInputTokens:1, costPerMillionOutputTokens:2,
  })
  await api('models/connections/uses', 'PUT', {
    purpose:'reading', selected:{id:p.id,model:'fixture-a',kind:'provider'},
  })
  await addReader(ctx,'fixture-b','thinking')
  await warm(ctx)
  await ask(api)
  const program = (await api('runtimes/programs')).programs.find(p => p.id==='codex')
  const {run} = await api('harness/runs','POST',{title:'Usage'})
  await api('harness/runs/'+run.runId+'/agents','POST',{specId:program.specId,prompt:'Confirm the request',autoStart:true})
  await until(async () => (await api('models/reading/receipts')).totals.owner.unreported > 0,'fixed ACP receipt')
}

export async function checkLimits(ctx, exchange) {
  const {api, rows, command} = ctx
  const {get, view, counts, waiting, usage} = budget(ctx)
  const cut = counts().n
  const mode = async name => {
    const state = await view()
    console.log('Measured policy', name, state.used, state.ceiling)
    assert.equal(state.mode, name)
  }
  await exchange('lowered', async () => {
    await mode('no_deep')
    await inject(command,[{room:'dm',text:direct}])
    await until(() => waiting('deep') && counts().digest === cut+1,'deep waits')
  })
  await exchange('decelerated', () => mode('slow'))
  await exchange('reserved', async () => {
    await mode('judge')
    await inject(command,[{room:'group',text:signature}])
    await until(() => counts().judged === cut+2 && waiting('digest'),'reserved judge')
  })
  const remaining = usage().length
  await exchange('exhausted', async () => {
    await mode('rules')
    await inject(command,[{room:'dm',text:direct}])
    await until(() => waiting('judge'),'judge waits')
  })
  await exchange('suspended', async () => {
    await mode('paused')
    await inject(command,[{room:'group',text:moved}])
    await until(() => waiting('judge','paused'),'paused')
    await ask(api)
    assert.equal(usage().length,remaining)
  })
  await exchange('caught-up', async () => {
    await mode('full')
    await until(() => counts().judged === cut+4 && counts().digest === cut+4 && counts().deep === 3,'recovered')
    await until(() => !rows('SELECT 1 FROM reading_items WHERE projected_at IS NULL AND rules IS NULL').length,'graph')
    assert.equal((await get()).waiting.length, 0)
    assert.equal(usage().filter(row => row.stage==='deep').length,3)
    assert.equal(rows('SELECT count(DISTINCT judge_call) AS n FROM reading_items')[0].n,
      usage().filter(row => row.stage==='judge').length)
  })
  const before = rows('SELECT id FROM model_usage ORDER BY seq')
  console.log('Failed calls by purpose', rows("SELECT purpose,COUNT(*) AS n FROM model_usage WHERE outcome!='ok' GROUP BY purpose"))
  await exchange('read-receipts', async () => {
    const report = await api('models/reading/receipts')
    assert(report.totals.owner.unreported)
    assert(report.items.find(row => row.source==='slack').costUsd > 0)
    for (const key of ['input','output','cached','calls']) {
      const [direct] = rows('SELECT COUNT(*) calls,SUM(input) input,SUM(output) output,SUM(cached) cached FROM model_usage')
      assert.equal(report.totals[key], direct[key])
    }
    assert.deepEqual(before, rows('SELECT id FROM model_usage ORDER BY seq'))
    console.log('PASS Core and SQLite', JSON.stringify(report.totals))
  })
}
