import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { until } from '../session-model/demo-driver.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { demo, known, decide } from './fixture.mjs'

export const schedule = '周会改到明天下午三点。'
export const request = '请帮忙看看发布清单，方便回复吗？'
const asked = '方便说下发布清单的进展吗？'
const checkTime = '想确认一下，周会的新时间是明天下午三点吗？'

export async function sendOwner(ctx,url,text) {
  const {api} = ctx
  const {replyRevision} = await api(url)
  const own = await api(url+'/deliveries','POST',{text,requestId:crypto.randomUUID(),replyRevision})
  await decide(ctx,own,'approve',true)
  await until(async()=> (await api(url)).messages.at(-1)?.text===text,'本人写回')
  return (await api(url)).messages.at(-1)
}

export async function prepare(ctx,level,kind,options={}) {
  const {api,work,incoming,configure,command,path}=ctx
  await incoming('我是苏晴')
  await until(()=>work()[0]?.deep_at,'首次来信')
  const url=options.first?await path():await known(ctx)
  if (level) await api(url,'PATCH',{level})
  await inject(command,[],6*3600000)
  const isTime=kind==='time'
  const reply=options.reply??(isTime?checkTime:asked)
  configure({reply,replyRisk:options.replyRisk,labels:{needs_owner:false,should_speak:false,worth_knowing:isTime}})
  const input=options.input??(isTime?schedule:request)
  let id
  if(isTime){
    await incoming(input)
    id=await until(async()=>{ const last=(await api(url)).messages.at(-1);return last?.text===input && last.id },'改期来信')
  } else {
    id=(await sendOwner(ctx,url,input)).id
  }
  await until(()=>work().find(entry=>entry.event===id && (isTime?entry.judged_at:entry.rules==='echo')),'来信入库或本人发言回执')
  if(!isTime) {
    await delay(400)
    assert.equal((await ctx.receipts()).length,2)
    await inject(command,[],49*3600000)
  }
  return {url,id,reply,count:isTime?Number(!options.first):2}
}

export async function verify(level,kind,mode='send',opts={}) {
  await demo(async ctx=>{
    const {api,incoming,history,receipts,deliveries,rows,command}=ctx
    const {url,id,reply,count}=await prepare(ctx,level,kind,opts)
    const read=async()=> (await deliveries()).find(d=>d.messageId===id)
    console.log(level,kind,mode,id, '原有回执', count)
    if(mode==='inspect') {
      console.log('实际判断',rows('select event,direct,judgment,lane,deep_at from reading_items'))
      console.log('实际信号',rows('select data from chat_signals'))
      console.log('循环',rows('select loop_id,state,source_ref,title,stream from open_loops where stream is not null'))
    }
    if(mode==='quiet'){
      await delay(17500)
      assert.equal((await receipts()).length,count)
      assert(!await read())
      console.log('未明确授权，不主动开口')
      return
    }
    const draft=await until(async()=>{const d=await read(); return d && d.state!=='submitted' && d},'主动开口',22000)
    console.log(draft.level,draft.state,draft.redLines,draft.text)
    assert(draft.text.includes(reply))
    const material=history().find(h=>h.evidence?.twin && h.evidence.text===(opts.input??(kind==='time'?schedule:request)))
    assert(material?.evidence.twin.aboutYou && material.evidence.twin.person && material.evidence.twin.recent.length)
    console.log('主动拟稿所见',material.evidence.twin.person.displayName,material.evidence.twin.cards)
    if(opts.red){
      assert.equal(draft.level,'ask')
      assert(draft.redLines.includes(opts.red))
      assert.equal((await receipts()).length,count)
      return
    }
    assert.equal(draft.level,level)
    if(level==='auto_undo'){
      assert.equal(draft.state,'draft')
      assert.equal((await receipts()).length,count)
      if(mode==='cancel'){
        await incoming('收到，稍等。')
        await until(async()=> (await read())?.state==='denied','新来信撤回待发提醒')
      }
      await inject(command,[],61000)
      await decide(ctx,draft,'visible')
    }
    if(mode!=='cancel'){
      await until(async()=> (await read())?.state==='confirmed','已核实')
      assert.equal((await receipts()).length,count+1)
      assert((await receipts()).at(-1).text.includes(reply))
      console.log('主动消息回执', (await receipts()).at(-1))
      if(level==='silent_auto'){
        const results = (await api('routines/results')).items
        const notes = results.flatMap(row=>row.briefing && row.routineId==='reading' ? [row] : row.readingLines??[])
        console.log('简报和待发版面',notes.map(item=>[item.id,item.sessionId,item.text]))
        assert(notes.some(row=>row.sessionId===decodeURIComponent(url.split('/')[1]) && row.text.startsWith('分身已跟进') && row.text.includes(reply)))
        assert(notes.some(row=>row.text.includes(reply)),'主动发出的内容也进入简报')
      }
    }
    await command('restart')
    await delay(16500)
    assert.equal((await receipts()).length,count+Number(mode!=='cancel'))
    console.log('重启后无重复，取消仍有效')
  })
}
if(import.meta.main) await verify(...process.argv.slice(2))
