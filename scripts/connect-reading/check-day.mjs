import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { day, startAt, summarize } from './traffic.mjs'

import { inject } from './inject.mjs'
export { inject }

async function baseline() {
  const args = ['--verify-sources', '--chat-triage', '--cards', '--reading-lab', '--recorded-model', '--at=' + startAt]
  await withDemo(args, async ({ api, command, rows, stateDir }) => {
    await api('sources/slack.user/install', 'POST', {})
    await pause(750)
    let count = 0
    for (const wave of day) {
      await inject(command, [], wave.hours * 3600000)
      await inject(command, wave.rows)
      count += wave.rows.length
      if (wave.rows.length) await until(() => {
        const [work] = rows('SELECT count(*) n, sum(done) d FROM chat_work')
        return work.n >= count && work.d === work.n
      }, 'processed wave ' + count, 20000)
      await pause(500)
    }
    await inject(command)
    const attempts = JSON.parse(readFileSync(join(stateDir, 'attempts.json')))
    const tasks = (await api('ledger')).pending_me.filter(item => item.systemOfRecord === 'chat').map(item => item.conclusion)
    const links = rows('SELECT anchor FROM clue_anchors WHERE stream_id LIKE ? GROUP BY anchor HAVING COUNT(DISTINCT node)>1', '%slack%')
    const worth = rows("SELECT data FROM chat_signals WHERE json_extract(data,'$.signal.kind') IN ('life','none')")
    const [work] = rows('SELECT count(*) n, sum(done) d FROM chat_work')
    assert.equal(work.n, count)
    assert.equal(work.d, count)
    assert(attempts.length)
    console.log(JSON.stringify({ day: createHash('sha256').update(JSON.stringify(day)).digest('hex'),
      received: count, flow: summarize(attempts), tasks, noteworthy: worth.length, links, attempts }, null, 2))
  })
}
if (import.meta.main && process.argv.includes('--baseline')) await baseline()

export async function replay(ctx) {
  const { install, addReader } = await import('./check-wait.mjs')
  const { api, command, rows } = ctx
  await install(ctx)
  await addReader(ctx)
  const work = () => rows(`SELECT count(*) n,count(judged_at) judged,count(deep_at) deep,count(digest_at) digested,
    count(projected_at) projected,sum(direct) direct FROM reading_items WHERE rules IS NULL`)[0]
  const expect = (f, name, ms=15000) => until(f, name, ms).catch(e => {
    console.error(work())
    for(const table of ['pending_inbound_projections','event_mailbox','situation_episodes','situations'])console.error(table,rows('SELECT count(*) n FROM '+table))
    console.error(rows('SELECT status,route_decision,count(*) n FROM event_mailbox GROUP BY 1,2'))
    console.error(rows('SELECT judge_wait,deep_wait,digest_wait,graph_wait,lane,rules,count(*) n FROM reading_items GROUP BY 1,2,3,4,5,6'))
    console.error(rows('SELECT stage,purpose,outcome,count(*) n FROM model_usage GROUP BY 1,2,3'))
    throw e
  })
  const listTasks = async () => (await api('ledger')).pending_me.filter(item => item.systemOfRecord === 'chat')
  let received=0, firstMs
  for (const wave of day) {
    await inject(command, [], wave.hours*3600000)
    if (!wave.rows.length) continue
    const start = Date.now()
    await inject(command, wave.rows)
    received += wave.rows.length
    if (received === 25) {
      await expect(async () => (await listTasks()).some(t=>t.conclusion.includes('签')), 'signature', 6000)
      firstMs = Date.now()-start
      assert.equal(work().digested,0)
    }
    await expect(() => work().judged===received, 'judge '+received)
    await expect(() => work().digested===received && work().projected===received, 'window '+received)
  }
  const findings = rows('SELECT kind,summary,quote FROM reading_findings ORDER BY recorded,kind')
  const links = findings.filter(f=>f.kind==='link').map(f=>f.quote)
  const attempts=rows(`SELECT stage,input,output,measurement,outcome,
    (SELECT count(*) FROM reading_items WHERE judge_call=c.id OR deep_call=c.id OR digest_call=c.id) items
    FROM model_usage c WHERE origin='reading' ORDER BY seq`)
  const tasks=(await listTasks()).map(t=>t.conclusion)
  const clues = []
  for (const item of (await api('clues')).clues) {
    const {clue} = await api('clues/'+encodeURIComponent(item.id))
    const evidence = clue.evidence.map(r=>r.digest)
    if (JSON.stringify(evidence).includes('发布') || JSON.stringify(evidence).includes('回滚')) clues.push({title:item.title,evidence})
  }
  const result={day:createHash('sha256').update(JSON.stringify(day)).digest('hex'),
    received,firstMs,work:work(),flow:summarize(attempts),tasks,noteworthy:findings.filter(f=>f.kind==='change').length,
    links,clues,findings,attempts}
  console.log(JSON.stringify(result,null,2))
  assert.deepEqual(received,102)
  assert.equal(result.flow.judge.items,102)
  assert.equal(result.flow.digest.items,102)
  assert.equal(result.flow.deep.calls,3)
  assert.equal(work().direct,2)
  assert.equal(tasks.length,3)
  assert(tasks.some(t=>t.includes('签')))
  assert.equal(result.noteworthy,2)
  assert.equal(links.length,2)
  const release=clues.find(c=>JSON.stringify(c).includes('改到周五'))
  assert(release && release.evidence.length===3 && JSON.stringify(release).includes('ORB-427') && !JSON.stringify(release).includes('回滚'))
  assert(!JSON.stringify([...findings,...clues]).match(/午休|coffee/))
  assert(attempts.every(a=>a.measurement==='measured' && a.outcome==='ok'))
  const before = rows('SELECT id FROM model_usage')
  const dm=(await api('sessions')).sessions.find(row=>row.source?.id==='slack' && row.kind==='person')
  await api('sessions/'+encodeURIComponent(dm.id),'PATCH',{muted:true})
  await inject(command,[{room:'dm',text:day[1].rows.at(-1).text}])
  await expect(()=>rows("SELECT event FROM reading_items WHERE rules='muted'").length===1,'muted')
  await pause(2000)
  assert.equal(rows('SELECT id FROM model_usage').length,before.length)
  await command('restart')
  await pause(900)
  assert.equal(rows('SELECT id FROM model_usage').length,before.length)
  assert.equal((await listTasks()).length,3)
  console.error('PASS 100 group messages and two direct requests, no chat noise, one decision per message, mute and restart without a call')
  return result
}

if(import.meta.main && process.argv.includes('--final')){
  const {demoReading}=await import('./check-wait.mjs')
  await withDemo(demoReading,replay)
}
