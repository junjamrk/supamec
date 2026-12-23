import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { until } from '../session-model/demo-driver.mjs'
import { ClaimsStore } from '../../core/knowledge/claims-store.ts'
import { startAt } from '../connect-reading/traffic.mjs'
import { demo, owner } from './fixture.mjs'

await demo(async ({db,history,work,deliveries,receipts,incoming,configure,stateDir}) => {
  const claims = new ClaimsStore(db, () => startAt)
  const fact = value=>claims.reconcileClaim({owner,brain:'work',subjectId:'global',predicate:'invariant',qualifier:'代号',
    value,trustTag:'owner_verified',sensitivity:'normal',sourceRef:'owner:local',effect:'changes'})
  fact('海棠')
  configure({hold:true})
  await incoming('这次的代号？')
  await until(()=>history().some(q=>q.evidence?.text),'子进程读到材料')
  assert.match(JSON.stringify(history()),/海棠/)
  fact('丁香')
  writeFileSync(join(stateDir,'release'),'')
  await until(()=>work()[0]?.deep_wait === 'permission','材料过期停止')
  assert.deepEqual(await deliveries(),[])
  assert.deepEqual(await receipts(),[])
  console.log('通过。在途改正事实后，旧答案既未形成草稿也未发出。')
})
