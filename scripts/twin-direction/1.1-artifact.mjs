import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { until } from '../session-model/demo-driver.mjs'
import { chatEpisodeId } from '../../core/perception/episode-ids.ts'
import { demo, owner, known, placed } from './fixture.mjs'

await demo(async ctx=>{
  const {db,incoming,work,api,configure,history,receipts,deliveries,stateDir}=ctx
  await incoming('我是苏晴')
  await until(()=>work()[0]?.deep_at,'收到前一条')
  const session=await known(ctx)
  await api(session,'PATCH',{level:'silent_auto'})
  const before=(await receipts()).length
  const original='请复核发布说明'
  configure({labels:{needs_owner:true}})
  await incoming(original,'dm',6*3600000)
  const root=await until(()=>work().find(e=>e.deep_at&&e.event!==work()[0].event&&e.rules===null)?.event,'建立一张聊天卡')
  const {stream,member}=db.prepare('SELECT stream,member FROM reading_items WHERE event=?').get(root)
  const id=chatEpisodeId(owner,{accountId:member,stream,eventId:root})
  const now=Date.now()
  db.prepare("INSERT INTO situations(situation_id,owner,title,first_seen_at,last_activity_at) VALUES('release',?,'清单',?,?)").run(owner,now,now)
  db.prepare(`INSERT INTO situation_episodes(episode_id,owner,situation_id,source_kind,stream_id,audience_scope,start_ts,end_ts,event_refs_json,clean_digest,disentangle_mode,created_at)
    VALUES(?,?,'release','im_subthread',?,'direct',?,?,?,'禁止复制整段摘要','hard_anchor',?) ON CONFLICT(episode_id) DO UPDATE SET situation_id='release'`)
    .run(id,owner,stream,now,now,JSON.stringify([root]),now)
  const items=db.prepare(`SELECT id,entity,json_extract(data,'$.conclusion') AS name FROM responsibility_loops WHERE owner=? ORDER BY id`).all(owner)
  const git=items.find(t=>t.entity.startsWith('ref:github/'))
  const other=items.filter(t=>t!==git)
  const attach=(item,access,level)=>db.prepare(`INSERT INTO artifacts_index(artifact_key,owner,situation_id,artifact_kind,title,summary,audience_scope,sensitivity,created_at,updated_at)
    VALUES(?,?,'release','review','禁止复制索引标题','禁止复制外部摘要',?,?,?,?)`).run(item.entity,owner,access,level,now,now)
  attach(git,'repo:demo','normal')
  attach(other[0],'local_private','normal')
  attach(other[1],'group:demo','l4')
  attach(other[2],'group:demo','unknown')
  await placed(db)
  const read=()=>api('canvas')
  const state=await read()
  const frame=state.frames.find(f=>f.cards.includes(git.id))
  assert(frame)
  const visible=state.cards.filter(c=>frame.cards.includes(c.id))
  console.log('画布同框',visible.map(c=>[c.source,c.title]))
  assert(visible.some(c=>c.title===original))
  assert(visible.some(c=>c.title===git.name))
  const ask=async(text,hold=false)=>{
    const n=work().length
    configure({hold,reply:'有蓝色版本。',labels:{needs_owner:true,same_matter:'A',should_speak:true}})
    await incoming(text,'dm',6*3600000)
    const payload=await until(()=>history().findLast(c=>c.evidence?.twin && c.evidence.text===text)?.evidence,'实际拟稿输入')
    console.log('拟稿同框',text,payload.twin.cards)
    const raw=JSON.stringify(payload)
    assert(!raw.includes('禁止复制'))
    assert(!raw.includes(git.entity))
    for(const item of other)assert(!raw.includes(item.name),'受保护或不在框内的标题不能外发')
    if(!hold)await until(()=>work()[n]?.deep_at,'处理完成')
    return payload.twin.cards.filter(c=>c.title===git.name)
  }
  const edit=async action=>api('canvas/actions','POST',{requestId:crypto.randomUUID(),baseVersion:(await read()).version,action,card:git.id})
  const race=process.argv.includes('--race')
  assert.equal((await ask('说明的封面是蓝色的吗？',race)).length,1,'拟稿只包含已核实且授权的同框事项')
  if(race) {
    await edit('detach')
    writeFileSync(join(stateDir,'release'),'1')
    await until(()=>work().some(e=>e.deep_wait==='permission'),'在途卡片移出后旧输出失效')
    assert.equal((await receipts()).length,before)
    assert(!(await deliveries()).some(d=>d.text?.includes('有蓝色版本。')))
    console.log('移出发生在拟稿返回前。无草稿，无发送。')
    return
  }
  const first=await until(async()=>(await deliveries()).find(d=>d.text?.includes('有蓝色版本。')),'审核卡')
  assert.equal(first.level,'ask')
  assert.equal((await receipts()).length,before)
  await edit('detach')
  assert.equal((await ask('再核对一下颜色好吗？')).length,0)
  await edit('restore')
  assert.equal((await ask('是蓝色的封面吗？')).length,1)
  console.log('同框跨应用只用账本可见标题。索引、私密、权限不明和移出项均未交给拟稿。跨来源须询问。')
})
