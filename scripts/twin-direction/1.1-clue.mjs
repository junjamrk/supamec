import assert from 'node:assert/strict'
import { chatEpisodeId } from '../../core/perception/episode-ids.ts'
import { until } from '../session-model/demo-driver.mjs'
import { demo, owner, placed } from './fixture.mjs'

await demo(async ({incoming,configure,db,work,history,api,path,receipts})=>{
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
  await api(await path('group'),'PATCH',{muted:true})
  assert.doesNotMatch(await ask(3,'群里的也是吗？'),/原始清单/)
  assert.deepEqual(await receipts(),[])
  console.log('通过。线索框内另一会话的卡片进入草稿，静音后不再传递。')
})
