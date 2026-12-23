import { markChanges, type ScheduleChange } from './task-schedule.ts'
import { pendingCards } from '../../sessions/cards.ts'
import { cancelBlocked, taskCurrent } from '../../reading/task-gate.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { Obligation } from '../../domain.ts'
import type { PersonalLedger } from '../../personal/ledger.ts'
import type { Store } from '../../storage/store.ts'
import { type CanvasAction, fingerprint, lineKey, TaskLines, type TaskLine } from '../../storage/task-lines.ts'
import { taskClosures, type Closure } from './task-closures.ts'
import { meetingFacts } from './task-facts.ts'
import { ClueIndex } from './clue-index.ts'
import { chatEpisodeId } from '../ingest/disentangler.ts'
import { artifactEpisodeId } from '../graph/situation-graph.ts'

export type CardInput = Obligation & {
  project:string
  actionVersion?:string
  counterparty?:{ref:string;name:string}
  progress?:{kind:'done'|'progress'|'rescheduled';event:string;quote:string}
}

export type DisplayLine = TaskLine & {
  origin:'agent'|'owner'|'reply'|'overlap'|'closure'
  event?:string
}

function membership(db:DatabaseSync,owner:string,items:CardInput[],detached:Set<string>) {
  const index=new ClueIndex(db)
  const byTask=new Map<string,string>()
  const byEvent=db.prepare(`SELECT r.member,r.stream,r.event FROM chat_signals c JOIN reading_items r
    ON r.scope=c.scope AND r.version=c.version AND r.event=c.root
    WHERE r.owner=? AND c.item=? AND c.root=c.anchor AND r.rules IS NULL`)
  const episode=db.prepare(`SELECT situation_id FROM situation_episodes WHERE owner=? AND episode_id IN (?,?)
    AND json_extract(event_refs_json,'$[0]')=? AND (source_kind='artifact_event' OR stream_id=?)`)
  const artifact=db.prepare('SELECT situation_id FROM artifacts_index WHERE owner=? AND artifact_key=?')
  for(const item of items){
    if(detached.has(item.id))continue
    let row
    if(item.systemOfRecord==='chat'){
      const root=byEvent.get(owner,item.id)
      if(!root || !item.evidence.some(e=>e.ref===root.event))continue
      const stream=String(root.stream), eventId=String(root.event)
      row=episode.get(owner,chatEpisodeId(owner,{accountId:String(root.member),stream,eventId}),
        artifactEpisodeId(owner,eventId),eventId,stream)
    }else row=artifact.get(owner,item.entityKey)
    if(row?.situation_id)byTask.set(item.id,index.find(owner,String(row.situation_id)))
  }
  return byTask
}

/** 先让账本验证来源。不得从未授权的线索摘要、未显示的相邻卡片或旧版本拼出标题。 */
export function projectCanvas(store:Store,owner:string,visible:CardInput[],verificationIncomplete=false,closures:Closure[]=[]) {
  const db=store.rawDb
  const links=new TaskLines(db,owner)
  const detached=links.detached()
  const items=[...visible].sort((a,b)=>a.pendingSince.localeCompare(b.pendingSince)||a.id.localeCompare(b.id))
  const group=membership(db,owner,items,detached)
  const boxes=new Map<string,{id:string;title:string;cards:string[]}>()
  const drawing=new Map<string,DisplayLine>()
  const schedule=meetingFacts(db,owner,items,drawing)
  const states=new Map(items.map(item=>[item.id,item.state]))
  const cards=items.map(item=>{
    // 看不见的前件只报一个标记。等待线和冲突线都挡着后件，闸门按同一份前件判断。
    const waitingFor=links.requires(item.id).filter(id=>states.has(id) && states.get(id)!=='done')
    const unverifiedWait=links.barriers(item.id).some(id=>!states.has(id))
    const readiness:'waiting'|'ready'|'paused'|'done'=item.state==='done'?'done':item.state==='snoozed'?'paused':
      waitingFor.length || unverifiedWait ? 'waiting' : 'ready'
    const frame=group.get(item.id)
    if(frame){
      const entry=boxes.get(frame)??{id:frame,title:item.conclusion,cards:[]}
      entry.cards.push(item.id)
      boxes.set(frame,entry)
    }
    return {
      id:item.id,title:item.conclusion,state:item.state,category:item.category,project:item.project,
      source:item.systemOfRecord,person:item.counterparty,dueAt:item.dueAt,pendingSince:item.pendingSince,
      streams:item.streams,evidence:item.evidence.map(e=>({kind:String(e.kind),ref:e.ref})),progress:item.progress,actionVersion:item.actionVersion,
      readiness,waitingFor,unverifiedWait,scheduleChanges:[] as ScheduleChange[],
      scheduledAt:schedule.get(item.id),detached:detached.has(item.id),
    }
  })
  const frames=[...boxes.values()].filter(f=>f.cards.length>1)
  const byId=new Map(cards.map(c=>[c.id,c]))
  for(const {edge,merge,current} of closures){
    const left=byId.get(edge.from),right=byId.get(edge.to)
    if(!current() || !left || !right || !edge.event)continue
    if(!left.evidence.some(e=>e.ref===merge))left.evidence.push({kind:'event',ref:merge})
    if(!right.evidence.some(e=>e.ref===edge.event))right.evidence.push({kind:'event',ref:edge.event})
    drawing.set(lineKey(edge),edge)
  }
  const saved=links.list()
  for(const row of saved){
    const {from,to,kind,event,origin}=row
    const left=byId.get(from),right=byId.get(to)
    if(!left || !right)continue
    if(origin==='removed'){drawing.delete(lineKey(row));continue}
    if(event && ![left,right].some(c=>c.evidence.some(e=>e.ref===event)))continue
    drawing.set(lineKey(row),{from,to,kind,origin,...(event && {event})})
  }
  const lines=[...drawing.values()].sort((a,b)=>lineKey(a).localeCompare(lineKey(b)))
  markChanges(byId,lines,saved)
  const needs=new Set(lines.filter(l=>l.kind==='conflict' && byId.get(l.from)?.state!=='done' &&
    byId.get(l.to)?.state!=='done').flatMap(l=>[l.from,l.to]))
  for(const {intent,attention} of pendingCards(store,owner)){
    const task=intent.sourceReply?.task
    if(!task)continue
    const card=byId.get(task.item)
    if(!card || card.readiness!=='ready' || !card.streams.includes(intent.target) ||
        !card.evidence.some(e=>e.ref===task.anchor) || !taskCurrent(store,owner,task))continue
    const lane=store.context.services.readingLane?.(owner,task.scope,task.version)
    if(!lane || lane.scope.muted || lane.scope.stream!==intent.target)continue
    card.evidence.push({kind:'draft',ref:intent.idempotencyKey})
    if(attention==='needs')needs.add(card.id)
  }
  const needsOwner=[...needs].sort()
  return {version:fingerprint([cards,frames,lines,needsOwner]),cards,frames,lines,needsOwner,verificationIncomplete}
}

export async function taskCanvas(store:Store,ledger:PersonalLedger,owner:string,now:Date,action?:CanvasAction) {
  // 包括今天之前已做完的前件，不能因为过了零点或来源不可用就推断完成。
  const view=await ledger.read(owner,now,undefined,0)
  const items=Object.values(view.groups).flat()
  const closures=ledger.chats ? await taskClosures(store,owner,ledger.chats,items) : []
  const project=()=>projectCanvas(store,owner,items,view.verificationIncomplete,closures)
  if(!action)return project()
  const gating='kind' in action ? action.kind!=='order' : action.action==='prune'
  const edited=store.transaction(()=>{
    const state=project()
    const parent='from' in action && state.cards.find(c=>c.id===action.from)
    new TaskLines(store.rawDb,owner).edit(action,state.version,new Set(state.cards.map(c=>c.id)),now.getTime(),{
      ...(parent ? {schedule:parent.scheduledAt??parent.dueAt} : {}),
      // 本人忽略的、来源说没有了的、已经离开账本的才算走了。登录过期、聊天还没接上的只是此刻看不见。
      released:other=>{
        if(view.ignored.some(item=>item.id===other) || view.gone.includes(other))return true
        if(store.responsibilities.candidates(owner,'',other).length)return false
        const chats=store.chats.scopesOf(owner,other)
        return !chats.length || !view.verificationIncomplete && !!ledger.chats?.connectedTo(chats)
      },
    })
    if(gating)cancelBlocked(store,owner,now.getTime())
    return project()
  })
  if(gating)ledger.chats?.resumeTasks(owner)
  return edited
}
