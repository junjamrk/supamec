import assert from 'node:assert/strict'
import { chatEpisodeId } from '../../core/perception/episode-ids.ts'
import { until } from '../session-model/demo-driver.mjs'
import { ClueIndex } from '../../core/perception/clues/clue-index.ts'
import { TaskLines } from '../../core/storage/task-lines.ts'
import { demo, owner, placed } from './fixture.mjs'

await demo(async ({incoming,configure,db,work,history,api,path,receipts,command})=>{
  configure({labels:{needs_owner:true},reply:'收到'})
  await incoming('<@UDEMO> 请核对群里的原始清单','group')
  await until(()=>work()[0]?.deep_at,'群内任务')
  await incoming('请复核同一份清单')
  await until(()=>work()[1]?.deep_at,'私聊任务')
  const now = Date.now()
  db.prepare("INSERT INTO situations(situation_id,owner,title,first_seen_at,last_activity_at) VALUES('box',?,'清单',?,?)").run(owner,now,now)
  for (const {event,member,stream} of db.prepare('SELECT event,member,stream FROM reading_items').all()) {
    const id = chatEpisodeId(owner,{accountId:member,stream,eventId:event})
    db.prepare(`INSERT INTO situation_episodes(episode_id,owner,situation_id,source_kind,stream_id,audience_scope,start_ts,end_ts,event_refs_json,clean_digest,disentangle_mode,created_at)
      VALUES(?,?,'box','im_subthread',?,'direct',?,?,?,'禁止复制整段摘要','hard_anchor',?) ON CONFLICT(episode_id) DO UPDATE SET situation_id='box'`)
      .run(id,owner,stream,now,now,JSON.stringify([event]),now)
  }
  await placed(db)
  const ask = async (n,text)=>{
    await incoming(text,'dm',6*3600000)
    await until(()=>work()[n]?.deep_at,'相关卡片')
    const data = history().findLast(c=>c.evidence?.text===text).evidence.twin
    console.log('本轮卡片', data.cards)
    assert.doesNotMatch(JSON.stringify(data),/禁止复制/)
    return JSON.stringify(data.cards)
  }
  assert.match(await ask(2,'清单是最新版吗？'),/原始清单/)
  await until(()=>db.prepare("SELECT count(*) AS n FROM reading_items WHERE projected_at IS NOT NULL").get().n===3,"三条消息已落到线索")
  const board = () => api('canvas')
  const frame=(await board()).frames.find(f=>f.id==='box')
  assert(frame)
  const [a,b]=[0,1].map(i=>db.prepare('SELECT item FROM chat_signals WHERE root=?').get(work()[i].event).item)
  assert(frame.cards.includes(a)&&frame.cards.includes(b))
  const change=async action=>{
    const seen=await board()
    console.log('请求前',action,seen.version,seen.frames.map(f=>f.cards.length))
    try{return await api('canvas/actions','POST',{...action,requestId:crypto.randomUUID(),baseVersion:seen.version})}
    catch (error){const next=await board();console.log('请求后',next.version,next.cards.filter(c=>!seen.cards.some(x=>JSON.stringify(x)===JSON.stringify(c))));throw error}
  }
  for(const kind of ['order','wait','conflict']){
    const edge={from:a,to:b,kind}
    await change({action:'link',...edge})
    await change({action:'unlink',...edge})
    for(const source of ['reply','agent']){
      new TaskLines(db,owner).infer(kind==='conflict'?{...edge,from:b,to:a}:edge,source,work()[1].event,Date.now()+1e10)
    }
  }
  await change({action:'detach',card:a})
  db.prepare("INSERT INTO situations(situation_id,owner,title,first_seen_at,last_activity_at) VALUES('merged',?,'合并',?,?)").run(owner,now,now)
  assert(new ClueIndex(db).union(owner,'merged','box','合并后仍尊重手动拆分',now))
  await command('restart')
  const detached=await board()
  assert(detached.frames.some(f=>f.id==='merged'))
  assert(!detached.frames.some(f=>f.cards.includes(a)))
  assert.equal(detached.lines.filter(x=>[a,b].includes(x.from)&&[a,b].includes(x.to)).length,0)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM task_lines WHERE origin='removed'").get().n,3)
  console.log('三种线在重新推断和重启后都没有重现')
  assert.doesNotMatch(await ask(3,'群里的也是吗？'),/原始清单/)
  const restored=await change({action:'restore',card:a})
  assert(restored.frames.some(f=>f.cards.includes(a)&&f.cards.includes(b)))
  assert.match(await ask(4,'请再看最新版吗？'),/原始清单/)
  assert.deepEqual(await receipts(),[])
  console.log('通过。手动拖出后从本次草稿排除，主动还原后再进入。')
})
