import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { ClaimsStore } from '../../core/knowledge/claims-store.ts'
import { until } from '../session-model/demo-driver.mjs'
import { startAt } from '../connect-reading/traffic.mjs'
import { demo, owner } from './fixture.mjs'

await demo(async ({ api, path, incoming, db, work, history, deliveries, receipts, rows }) => {
  const claims = new ClaimsStore(db, () => startAt)
  const remember = (subjectId,value,extra={}) => {
    const r = claims.reconcileClaim({owner,brain:'work',subjectId,predicate:'invariant',qualifier:value,
      value,trustTag:'owner_verified',sensitivity:'normal',sourceRef:'owner:local',...extra})
    assert(r.claim)
  }
  const name = '代号青舟' + randomUUID().slice(0,6)
  remember('global',name)
  remember('global','禁止私密',{brain:'private',sensitivity:'l4'})
  remember('global','禁止过期',{tValidTo:new Date(startAt+1).toISOString()})
  remember('global','禁止跨本人',{owner:'someone-else'})
  remember('global','禁止限定',{sourceRef:'work/scoped/x/page.md'})
  remember('ref:slack/TDEMO/participant/USUQING2','禁止同名')
  const first = '请保留上次的远航发布单'
  await incoming(first)
  await until(()=>work()[0]?.judged_at,'第一张卡片')
  const sender = rows("SELECT data->>'author' AS sender FROM events WHERE id=?",work()[0].event)[0].sender
  remember(sender,'习惯称呼小苏')
  await api(await path(),'PATCH',{level:'ask'})
  await incoming('远航这次用哪个代号？')
  await until(()=>work()[1]?.deep_at && work()[1].draft,'草稿')
  const draft = (await deliveries()).find(v=>v.state==='draft')
  const call = history().findLast(r=>r.evidence?.text?.includes('哪个代号'))
  console.log('子进程收到',JSON.stringify(call.evidence),'回读草稿',draft?.text)
  assert.equal(draft?.text,name)
  const {recent,person,aboutYou,cards} = call.evidence.twin
  assert(recent.some(m=>m.text===first))
  assert.equal(person.displayName,'苏晴')
  assert.match(JSON.stringify(person),/习惯称呼小苏/)
  assert.match(JSON.stringify(aboutYou),new RegExp(name))
  assert(cards.some(c=>c.title.includes('远航发布单')))
  assert(cards.some(c=>c.title.includes('代号')))
  assert.doesNotMatch(JSON.stringify(call),/禁止/)
  assert.deepEqual(await receipts(),[])
  console.log('通过。本人记忆中独有的随机代号进入草稿，人物、近文和线索齐全，无私密、过期、同名或其他本人的记录。')
})
