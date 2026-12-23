import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { privateReadId } from '../capability-evidence.ts'
import { messageRefSchema, type Obligation } from '../domain.ts'
import { CorrectionError } from '../knowledge/correction.ts'
import type { SourceSnapshot, Watch } from '../watch/decide.ts'

import { snoozeMigration } from './migrations/index.ts'

export { snoozeMigration }

const base = z.object({ requestId:z.string().uuid(), baseVersion:z.string().min(1).max(190) })
export const actionRequest = z.discriminatedUnion('action',[
  base.extend({action:z.literal('undo_progress'),event:messageRefSchema}).strict(),
  base.extend({action:z.literal('snooze'), until:z.union([
    z.object({time:z.string().datetime({offset:true})}).strict(),z.object({afterSeconds:z.literal(3600)}).strict(),z.object({condition:z.literal('system_complete')}).strict(),
    z.object({condition:z.literal('reply'),token:z.string().regex(/^[a-f0-9]{64}$/u)}).strict(),
  ])}).strict(), base.extend({action:z.literal('resume')}).strict(),base.extend({action:z.literal('undo')}).strict(),
])
export type OwnerAction=z.infer<typeof actionRequest>
export type ChatActionScope={scope:string,version:string,root:string}
type Action=OwnerAction
function isReply(r:Action) {return r.action==='snooze' && 'condition' in r.until && r.until.condition==='reply'}
type Row = { seq:number, epoch:string, phase:'pending_me'|'waiting_other', at:number, request:Action }
function row(raw:Record<string, unknown>):Row {
  return {seq:Number(raw.seq),epoch:String(raw.epoch),phase:raw.phase as Row['phase'],at:Number(raw.accepted_at),
    request:JSON.parse(String(raw.payload)) as Action}
}
const refOf = (entry:Obligation['history'][number]) => entry.evidence[0]?.ref ?? ''
export function businessEpoch(data:Obligation) {
  let index=data.history.length-1
  while(index>0 && data.history[index-1]!.state===data.state) index--
  return refOf(data.history[index]!)
}
function deadline(entry?:Row) {
  const request=entry?.request
  if(!entry || request?.action!=='snooze')return null
  if('afterSeconds' in request.until)return entry.at+request.until.afterSeconds*1000
  return 'time' in request.until ? Date.parse(request.until.time) : null
}
function active(entry:Row|undefined, epoch:string, at:number) {
  const due=deadline(entry)
  return entry?.epoch===epoch && entry.request.action==='snooze' && (due===null || due>at)
}

export class Snoozes {
  private db:DatabaseSync
  constructor(db:DatabaseSync) { this.db=db }
  private rows(id:string, at:number,chat?:ChatActionScope) {
    return this.db.prepare('SELECT * FROM obligation_actions WHERE obligation=? AND accepted_at<=? AND chat_scope IS ? AND chat_version IS ? AND chat_root IS ? ORDER BY seq').all(id,at,chat?.scope ?? null,chat?.version ?? null,chat?.root ?? null).map(row)
  }
  private checks(ownerAction:string,id:string,at:number) {
    return this.db.prepare(`SELECT c.seq,c.at,c.confirmed FROM reply_wait_checks c JOIN reply_waits w USING(owner,request_id)
      WHERE w.obligation=? AND w.request_id=? AND c.at<=? ORDER BY seq`).all(id,ownerAction,at)
  }
  project(data:Obligation, at:number,chat?:ChatActionScope) {
    const entries=this.rows(data.id,at,chat), last=entries.findLast(e=>e.request.action!=='undo_progress'), epoch=businessEpoch(data)
    const confirmations=new Map(entries.filter(e=>isReply(e.request)).map(e=>[e.request.requestId,this.checks(e.request.requestId,data.id,at)]))
    const woke=last && confirmations.get(last.request.requestId)?.at(-1)?.confirmed===1
    const snoozed=!woke && active(last,epoch,at) && (data.state==='pending_me' || data.state==='waiting_other')
    const version=[refOf(data.history.at(-1)!),entries.at(-1)?.seq ?? 0,snoozed?'paused':'open'].join('/')
    const actionVersion=chat?createHash('sha256').update(JSON.stringify([chat.scope,chat.version,chat.root,version,...(data.streams.length>1?[data.evidence]:[])])).digest('hex'):version
    const history=[...data.history]
    for(const [index,entry] of entries.entries()) {
      const request=entry.request, paused=request.action==='snooze', due=deadline(entry)
      const evidence=[{kind:'manual' as const,ref:'owner-action/'+request.requestId}]
      if(request.action==='undo_progress'){
        history.push({state:entry.phase,occurredAt:new Date(entry.at).toISOString(),reason:'本人撤回了这条进展判断。',evidence})
        continue
      }
      const reason=isReply(request)?'本人选择等待指定回复。':paused ? (due===null?(chat?'本人选择等待会话中确认办结。':'本人选择等待系统办结。'):'本人推迟了这项提醒。') : '本人恢复了这项提醒。'
      const reasonEn=isReply(request)?'Waiting for the selected reply at your request.':paused ? (due===null?(chat?'Waiting for completion in chat at your request.':'Waiting for source completion at your request.'):'You snoozed this reminder.') : 'You resumed this reminder.'
      history.push({state:paused?'snoozed':entry.phase,occurredAt:new Date(entry.at).toISOString(),reason,reasonEn,evidence})
      for(const check of confirmations.get(request.requestId) ?? []) {
        const verified=check.confirmed===1
        history.push({state:verified?entry.phase:'snoozed',occurredAt:new Date(Number(check.at)).toISOString(),
          reason:verified?'已核验到指定回复。':'暂时无法复核指定回复，继续等待。',
          reasonEn:verified?'The selected reply was verified.':'The reply could not be verified again. Waiting.',evidence})
      }
      const start=data.history.findIndex(h=>refOf(h)===entry.epoch)
      const change=data.history.slice(start+1).find(h=>h.state!==entry.phase)
      if(due!==null && due<=at && due<(entries[index+1]?.at ?? Infinity) && due<(change?Date.parse(change.occurredAt):Infinity)) {
        history.push({state:entry.phase,occurredAt:new Date(due).toISOString(),reason:'推迟到期。',
          reasonEn:'The requested snooze period ended.',evidence})
      }
    }
    history.sort((a,b)=>Date.parse(a.occurredAt)-Date.parse(b.occurredAt))
    const end=deadline(last)
    const value:Obligation=snoozed && last?.request.action==='snooze' && (data.state==='pending_me'||data.state==='waiting_other') ?
      {...data,state:'snoozed',resumeState:data.state,until:end===null?{condition:isReply(last.request)?'reply':'system_complete'}:{time:new Date(end).toISOString()},history} : {...data,history}
    return {...value,actionVersion,actionAsOf:new Date(at).toISOString(),...(snoozed && last && at<last.at+5000 && {undoUntil:new Date(last.at+5000).toISOString()})}
  }
  replay(owner:string,id:string,request:Action,chat?:ChatActionScope) {
    const encoded=JSON.stringify(request)
    const replay=this.db.prepare('SELECT obligation,payload,chat_scope,chat_version,chat_root FROM obligation_actions WHERE owner=? AND request_id=?').get(owner,request.requestId)
    if(replay) {
      if(replay.obligation!==id || replay.payload!==encoded || replay.chat_scope!==(chat?.scope ?? null) ||
        replay.chat_version!==(chat?.version ?? null) || replay.chat_root!==(chat?.root ?? null)) throw new CorrectionError(409,'Request ID already used')
      return true
    }
    return false
  }
  /** Called inside the ledger's transaction after current business authorization. */
  apply(owner:string,data:Obligation,request:Action,at:number,chat?:ChatActionScope) {
    if(this.replay(owner,data.id,request,chat))return false
    if (this.db.prepare('SELECT 1 FROM obligation_actions WHERE obligation=? AND accepted_at>? LIMIT 1').get(data.id,at))
      throw new CorrectionError(409,'Host clock precedes the latest action')
    const view=this.project(data,at,chat)
    if(request.baseVersion!==view.actionVersion)throw new CorrectionError(409,'Item changed')
    let phase=data.state
    if(request.action==='undo_progress') {
      if(!chat || refOf(data.history.at(-1)!)!==request.event ||
        !this.db.prepare(`SELECT 1 FROM chat_signals WHERE scope=? AND version=? AND root=? AND item=? AND anchor=?
          AND root<>anchor AND json_extract(data,'$.signal.progress') IS NOT NULL`)
          .get(chat.scope,chat.version,chat.root,data.id,request.event))throw new CorrectionError(409,'Progress changed')
      phase=data.direction==='owe_other'?'pending_me':'waiting_other'
    } else if(data.state!=='pending_me' && data.state!=='waiting_other')throw new CorrectionError(409,'Item changed')
    else if(request.action==='snooze') {
      if(view.state==='snoozed')throw new CorrectionError(409,'Item already snoozed')
      if('time' in request.until && Date.parse(request.until.time)<=at)throw new CorrectionError(400,'Snooze must end in the future')
    } else if(view.state!=='snoozed' || request.action==='undo' && !view.undoUntil)throw new CorrectionError(409,'Action no longer available')
    const seq=Number(this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM obligation_actions WHERE obligation=?').get(data.id)!.n)
    this.db.prepare('INSERT INTO obligation_actions(owner,request_id,obligation,seq,epoch,phase,accepted_at,payload,business_ref,chat_scope,chat_version,chat_root) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(owner,request.requestId,data.id,seq,businessEpoch(data),phase,at,JSON.stringify(request),
        chat?null:data.id,chat?.scope ?? null,chat?.version ?? null,chat?.root ?? null)
    return true
  }
  binding(watch:Watch,ref:string) {
    const read=privateReadId(ref)
    if(!read || !(watch.cardBinding || watch.discoveryBinding))return
    return this.db.prepare(`SELECT o.id,o.data,o.phase,o.capability FROM personal_source_reads r
      JOIN private_evidence e ON e.read_id=r.id
      JOIN responsibility_loops o ON o.owner=r.owner AND o.project=r.project AND o.entity=r.entity_key AND o.capability=r.capability
      JOIN private_evidence head ON head.read_id=o.read_id AND head.grant_digest=e.grant_digest AND head.contract=e.contract
      WHERE r.id=? AND r.owner=? AND r.project=? AND r.entity_key=? ORDER BY o.read_id DESC LIMIT 1`).get(read,watch.owner,watch.project,watch.entity)
  }
  chatActionEvidence(watch:Watch,ref:string,at:number) {
    const b=watch.chatBinding
    return !!b && ref.startsWith('owner-action/') && !!this.db.prepare('SELECT 1 FROM obligation_actions WHERE owner=? AND request_id=? AND obligation=? AND chat_scope=? AND chat_version=? AND chat_root=? AND accepted_at<=?')
      .get(watch.owner,ref.slice(13),b.item,b.scope,b.version,watch.goalRef,at)
  }
  decisionInput(watch:Watch,observation:SourceSnapshot|null,at:number) {
    if(!observation)return
    if(observation.closed)return
    const match=watch.chatBinding?undefined:this.binding(watch,observation.ref)
    if(!watch.chatBinding && (!match || (match.phase!=='pending_me' && match.phase!=='waiting_other')))return
    const id=watch.chatBinding?.item ?? String(match!.id)
    // Cardless requests keep the direction of their verified root until completion.
    const epoch=watch.chatBinding?watch.goalRef:businessEpoch(JSON.parse(String(match!.data)))
    const raw=this.db.prepare('SELECT * FROM obligation_actions WHERE owner=? AND obligation=? AND accepted_at<=? AND chat_scope IS ? AND chat_version IS ? AND chat_root IS ? ORDER BY seq DESC LIMIT 1').get(watch.owner,id,at,watch.chatBinding?.scope ?? null,watch.chatBinding?.version ?? null,watch.chatBinding?watch.goalRef:null)
    if(!raw)return
    const entry=row(raw), due=deadline(entry)
    if(entry.epoch!==epoch || entry.request.action!=='snooze')return
    const ref='owner-action/'+entry.request.requestId
    if(isReply(entry.request)) {
      const check=this.checks(entry.request.requestId,id,at).at(-1)
      if(check?.confirmed===1)return {ref,waitUntil:null,replyProof:'reply-check/'+check.seq}
    }
    return {ref,waitUntil:due===null ? at+900_000 : due>at ? due : null}
  }
}
