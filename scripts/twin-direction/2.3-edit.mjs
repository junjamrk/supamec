import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { demo } from './fixture.mjs'
import { until } from '../session-model/demo-driver.mjs'
for(const holdJudge of [false,true]) {
  await demo(async({api,incoming,history,configure,work,stateDir,command,receipts})=>{
    configure({labels:{commitment:true}})
    await incoming('我会发你一份设计稿。')
    await until(()=>work()[0]?.deep_at,'等待承诺')
    const first=(await api('ledger')).waiting_other.find(i=>i.systemOfRecord==='chat')
    const target='obligations/'+first.id
    configure({labels:{same_matter:'A',progress:'done'},holdJudge})
    await incoming('发你了')
    await until(()=>history().some(p=>p.items?.some(i=>JSON.parse(i.evidence).text==='发你了')),'读取办结证据')
    if(!holdJudge) await until(async()=> (await api(target)).state==='done','等办结')
    configure({labels:{same_matter:'A',progress:'unrelated'}})
    try {
      await command('traffic '+Buffer.from(JSON.stringify({rows:[],edit:'还没有发你。',advance:6*3600000})).toString('base64url'))
      await until(()=>work()[1]?.rules==='withdrawn' && work().length===3,'旧证据过期')
    }finally{writeFileSync(join(stateDir,'release'),'')}
    await until(()=>work()[2]?.deep_at,'读新版本')
    for(const restart of [false,true]) {
      if(restart) await command('restart')
      const row=await api(target)
      assert.equal(row.state,'waiting_other')
      assert.equal(row.progress,undefined)
      assert.equal(row.resolution,undefined)
      assert.equal(row.evidence.length,1)
    }
    assert.equal((await receipts()).length,0)
    console.log(holdJudge?'判断途中改口':'已办结后改口','旧判断失效，重启后仍是等对方')
  },['--standard-briefing','--replay-edits'])
}
