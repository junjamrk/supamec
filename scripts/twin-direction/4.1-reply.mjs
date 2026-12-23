import assert from 'node:assert/strict'
import { inject } from '../connect-reading/inject.mjs'
import { until } from '../session-model/demo-driver.mjs'
import { demo } from './fixture.mjs'

await demo(async({api,command,incoming,configure,work,db})=>{
  configure({labels:{needs_owner:true,relation:'none',same_matter:'none'}})
  await incoming('请先核实原图。')
  await until(()=>work()[0]?.deep_at,'原图')
  const thread=work()[0].event.match(/(\d{10}\.\d{6})/u)[1]
  await inject(command,[{room:'dm',text:'请检查尺寸。',thread}],2000)
  await until(()=>work()[1]?.deep_at,'回复里的尺寸任务')
  const tasks=work().map(row=>db.prepare('SELECT item FROM chat_signals WHERE anchor=?').get(row.event).item)
  assert.notEqual(tasks[0],tasks[1])
  const state=await api('canvas')
  console.log('直接回复产生顺序',state.lines)
  assert.deepEqual(state.lines.filter(l=>l.from===tasks[0]),[
    {from:tasks[0],to:tasks[1],kind:'order',origin:'reply',event:work()[1].event},
  ])
  await api('canvas/actions','POST',{action:'unlink',kind:'conflict',from:tasks[0],to:tasks[1],baseVersion:state.version,requestId:crypto.randomUUID()})
  const ref=work()[1].event
  await api('sources/slack.user/disconnect','POST',{})
  const count=(sql,...args)=>db.prepare(sql).get(...args).n
  await until(()=>!count('SELECT count(*) AS n FROM events WHERE id=?',ref),'来源事件已清除')
  console.log('清除后留下的线',db.prepare('SELECT kind,origin,event FROM task_lines').all())
  assert.equal(count('SELECT COUNT(*) AS n FROM task_lines WHERE event=?',ref),0)
  assert.equal(count("SELECT COUNT(*) AS n FROM task_lines WHERE origin='removed'"),1)
},['--standard-briefing'])
