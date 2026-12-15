import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  type BusinessGrant,
  type Capability,
  type Clock,
  type EvidenceContract,
  type EvidenceSubject,
  formatRef,
  type Obligation,
  type Observation,
  parseRef,
  type ProjectedObligation,
  type ResponsibilityFact,
} from '../../../core/sdk/index.ts'
import { approvalCLI,approvalCode,instanceScope,missingScope,notFound,taskScope,unavailable,type ApprovalTransport } from './approval-cli.ts'

const text=z.string().trim().min(1)
const settings=z.object({profile:text,tenant:text,owner:text,appId:text,openId:text,
  definitions:z.array(z.object({code:approvalCode,project:text}).strict()).min(1)}).strict()
export type ApprovalSettings=z.infer<typeof settings>
const identity=z.object({appId:text,identities:z.object({user:z.object({available:z.boolean(),openId:text,
  grantedAt:text,scope:z.string()})})})
const states=['PENDING','APPROVED','REJECTED','CANCELED','DELETED'] as const
const taskStates=['PENDING','APPROVED','REJECTED','TRANSFERRED','DONE'] as const
const timestamp=z.string().regex(/^(0|[0-9]{13})$/u)
const instance=z.object({instance_code:approvalCode,definition_code:approvalCode,status:z.enum(states),start_time:z.string().regex(/^\d{13}$/u),
  end_time:timestamp.optional(),reverted:z.boolean().optional(),tasks:z.array(z.object({id:text.optional(),user_id:z.string(),status:z.string(),
    start_time:timestamp.optional(),end_time:timestamp.optional()})).optional()})
const list=z.object({has_more:z.boolean(),page_token:z.string().optional(),tasks:z.array(z.object({
  instance_code:approvalCode,definition_code:approvalCode,topic:z.string().optional(),status:z.string(),user_id:z.string().optional(),
})).max(100)})
const name='lark-approval',type='lark.approval_task',prefix='approval:'
const active={maxAgeSec:900,swrSec:0,sieSec:0}, terminal={maxAgeSec:604800,swrSec:0,sieSec:0}
const display:EvidenceContract={entityType:type,version:'1',title:{zh:'飞书审批',en:'Feishu approval'},identifierField:'instanceCode',fields:[
  {key:'instanceCode',kind:'text',label:{zh:'审批编号',en:'Instance'}},{key:'instanceStatus',kind:'text',label:{zh:'单据状态',en:'Status'}},
  {key:'ownNode',kind:'text',label:{zh:'本人节点',en:'My step'}},
  {key:'actionRequired',kind:'boolean',label:{zh:'待本人审批',en:'My approval pending'}},{key:'startedAt',kind:'instant',label:{zh:'发起时间',en:'Started'}},
]}
const digest=(values:readonly unknown[])=>createHash('sha256').update(JSON.stringify(values)).digest('hex')

/** A pinned profile and definition determine whose approval belongs to which project. */
export class LarkApproval implements Capability {
  readonly descriptor:Capability['descriptor']
  private config:ApprovalSettings
  private projects:Map<string,string>
  private query:ApprovalTransport
  private clock:Clock

  constructor(config:ApprovalSettings,clock:Clock,transport?:ApprovalTransport) {
    this.config=settings.parse(config)
    this.projects=new Map(this.config.definitions.map(d=>[d.code,d.project]))
    if (this.projects.size!==this.config.definitions.length) throw new Error('Duplicate approval definition')
    this.query=transport ?? approvalCLI(this.config.profile)
    this.clock=clock
    this.descriptor={name,entityTypes:[type],evidence:[display],queries:[{name:'approvals',intervalSec:900,freshness:active}],
      lookupRoutes:[{platform:'feishu',tenant:this.config.tenant,nativeIdPrefix:prefix,entityType:type,freshness:terminal}]}
  }
  private async grant(scope:string):Promise<BusinessGrant> {
    const result=identity.safeParse(await this.query({kind:'status'}))
    if (!result.success) throw unavailable()
    const {appId,identities:{user}}=result.data
    if (!user.available || appId!==this.config.appId || user.openId!==this.config.openId) throw unavailable()
    const scopes=new Set(user.scope.trim().split(/[\s,]+/u))
    if (!scopes.has(scope)) throw missingScope(scope)
    return {principal:digest([this.config.profile,appId,user.openId]),generation:digest([user.grantedAt,...[...scopes].sort()])}
  }
  private async checked<T>(scope:string,read:()=>Promise<T>) {
    const grant=await this.grant(scope)
    const result=await read()
    const after=await this.grant(scope)
    if (grant.principal!==after.principal || grant.generation!==after.generation) throw unavailable()
    return {result,grant}
  }
  private code(key:string) {
    const ref=parseRef(key)
    if (ref.platform!=='feishu' || ref.tenant!==this.config.tenant || ref.kind!=='entity' || !ref.nativeId.startsWith(prefix) ||
        formatRef(ref)!==key) throw notFound()
    const value=approvalCode.safeParse(ref.nativeId.slice(prefix.length))
    if (!value.success) throw notFound()
    return value.data
  }
  private async read(key:string,project?:string) {
    const code=this.code(key)
    const {result,grant}=await this.checked(instanceScope,()=>this.query({kind:'instance',code}))
    const parsed=instance.safeParse(result)
    if (!parsed.success) throw unavailable()
    const data=parsed.data, actualProject=this.projects.get(data.definition_code)
    if (data.instance_code!==code || !actualProject || (project!==undefined && actualProject!==project)) throw notFound()
    const own=data.tasks?.filter(t=>t.user_id===this.config.openId) ?? []
    const ongoing=data.status==='PENDING' && data.reverted!==true
    if (ongoing) {
      const ownIds=new Set(own.flatMap(task=>task.id ? [task.id] : []))
      const versions=new Map<string,string>()
      for(const task of data.tasks ?? []) {
        if(!task.id || !ownIds.has(task.id))continue
        const version=JSON.stringify([task.user_id,task.status,task.start_time,task.end_time])
        if(versions.has(task.id) && versions.get(task.id)!==version)throw unavailable()
        versions.set(task.id,version)
      }
    }
    const pending=own.some(t=>t.status==='PENDING')
    const unknown=!data.tasks || own.some(t=>!taskStates.some(s=>t.status===s))
    const ownNode=pending?'PENDING':unknown?'UNKNOWN':own.length?'SETTLED':'NONE'
    if (ongoing && ownNode==='UNKNOWN') throw unavailable()
    const actionRequired=ongoing && pending
    const closedForSelf=!ongoing || ownNode==='SETTLED'
    const now=this.clock.now(), startedAt=Number(data.start_time)
    if (!Number.isSafeInteger(startedAt) || startedAt<=0 || startedAt>now.getTime()) throw unavailable()
    // The CLI exposes business times for the instance and its tasks, not an overall monotonic revision.
    // Only this owner's task boundaries and the instance boundaries can date an assignment or completion.
    let revision=startedAt
    for (const value of [data.end_time,...own.flatMap(task=>[task.start_time,task.end_time])]) {
      if (!value || value==='0')continue
      const time=Number(value)
      if(time<startedAt || time>now.getTime())throw unavailable()
      revision=Math.max(revision,time)
    }
    for(const task of own) {
      if(!task.end_time || task.end_time==='0')continue
      if((ongoing && task.status==='PENDING') || Number(task.end_time)<Number(task.start_time ?? startedAt))throw unavailable()
    }
    const pendingSince=own.reduce((latest,task)=>task.status==='PENDING' ? Math.max(latest,Number(task.start_time ?? 0)) : latest,0)
    const ownResult=ownNode==='SETTLED' && own.every(task=>task.status===own[0]?.status) ? own[0]!.status : ownNode
    const observation:Observation={entityKey:key,entityType:type,evidenceVersion:display.version,
      source:{capability:name,command:'instance',args:[code]},observedAt:now.toISOString(),status:'ok',
      freshness:ongoing?active:terminal,fields:{project:actualProject,instanceCode:code,startedAt,instanceStatus:data.reverted===true ? data.status+' (REVERTED)' : data.status,
        ownNode:ownResult,pendingSince,reportedStatus:data.status,reverted:data.reverted===true,revision,actionRequired,closedForSelf}}
    return {observation,grant}
  }
  responsibility(item:Observation):ResponsibilityFact|null {
    if (item.status!=='ok')return null
    const {instanceCode,reportedStatus:instanceStatus,ownNode:ownResult,reverted,revision,pendingSince}=item.fields
    if(typeof instanceCode!=='string' || typeof revision!=='number' || typeof instanceStatus!=='string')return null
    const policy='own-approval-step-v1'
    const outcomes:Record<string,[string,string]>={
      APPROVED:['单据已通过','Request approved'], REJECTED:['单据已拒绝','Request rejected'],
      CANCELED:['单据已撤回','Request canceled'], DELETED:['单据已删除','Request deleted']}
    const terminal=reverted===true ? ['单据已撤销','Request reverted'] : outcomes[instanceStatus]
    const own:Record<string,[string,string]>={
      TRANSFERRED:['本人已转交，单据流转中','My step was transferred. The request is pending.'],
      APPROVED:['本人已通过，单据流转中','I approved my step. The request is pending.'],
      REJECTED:['本人已拒绝，单据流转中','I rejected my step. The request is pending.'],
      DONE:['本人节点已结束，单据流转中','My step ended. The request is pending.'],
      SETTLED:['本人节点已结束，单据流转中','My step ended. The request is pending.']}
    const settled=typeof ownResult==='string' ? own[ownResult] : undefined
    const phase=terminal || settled ? 'done' : ownResult==='PENDING' ? 'pending_me' : 'released'
    const label=terminal ?? settled ?? (phase==='pending_me'?['待我审批','My approval is due']:['当前没有本人审批节点','No current approval step'])
    return {phase,policy,revision,reopenAt:typeof pendingSince==='number'?pendingSince:0,category:'approval',conclusion:instanceCode+' · '+label[0],conclusionEn:instanceCode+' · '+label[1],
      resolutionScope:terminal?'final-instance':settled?'personal-step':undefined}
  }
  projectObligation(entity:Observation,_selfId:string,_prev?:Obligation|null):ProjectedObligation|null {
    const fact=this.responsibility(entity)
    if (!fact)return null
    return {
      ...fact,
      ...(fact.phase==='pending_me'?{direction:'i_owe' as const}:fact.phase==='waiting_other'?{direction:'waiting_on' as const}:{}),
      entityKey:entity.entityKey,
    }
  }
  async get(key:string) { return (await this.read(key)).observation }
  async getAuthorized(s:EvidenceSubject) {
    if (s.owner!==this.config.owner || s.entityType!==type || !this.config.definitions.some(d=>d.project===s.project)) throw notFound()
    return this.read(s.entityKey,s.project)
  }
  async authorizeEvidence(s:EvidenceSubject) {
    // The instance API checks the business ACL on every opening, even when account scopes are unchanged.
    try { return (await this.getAuthorized(s)).grant } catch { return null }
  }
  private async listed(project:string) {
    const definitions=this.config.definitions.filter(d=>d.project===project)
    if (!definitions.length) throw notFound()
    return this.checked(taskScope,async()=>{
      const keys=new Set<string>()
      for (const definition of definitions) {
        const seen=new Set<string>()
        let page:string|undefined
        do {
          const data=list.safeParse(await this.query({kind:'pending',definition:definition.code,page}))
          if (!data.success) throw unavailable()
          for (const row of data.data.tasks) {
            if (row.definition_code!==definition.code || row.user_id && row.user_id!==this.config.openId ||
                row.topic && row.topic!=='1' || row.status!=='1') continue
            keys.add(formatRef({platform:'feishu',tenant:this.config.tenant,kind:'entity',nativeId:prefix+row.instance_code}))
          }
          if (!data.data.has_more) break
          page=data.data.page_token
          if (!page || seen.has(page) || seen.size>=99) throw unavailable()
          seen.add(page)
        } while (page)
      }
      return [...keys]
    })
  }
  async pending(project:string) { return (await this.listed(project)).result }
  async discover(query:string) {
    if (query!=='approvals') throw unavailable()
    const result:Observation[]=[]
    for (const project of new Set(this.projects.values())) {
      for (const key of await this.pending(project)) {
        const {observation}=await this.read(key,project)
        if (observation.fields.actionRequired===true) result.push(observation)
      }
    }
    return result
  }
  async discoverAuthorized(query:string,scope:{owner:string,project:string}) {
    if (query!=='approvals' || scope.owner!==this.config.owner) throw notFound()
    const {result:keys,grant}=await this.listed(scope.project)
    if (keys.length) {
      const current=await this.grant(instanceScope)
      if(grant.principal!==current.principal || grant.generation!==current.generation)throw unavailable()
    }
    return {keys,grant}
  }
  async discoverKeys(query:string,scope:{owner:string,project:string}) { return (await this.discoverAuthorized(query,scope)).keys }
}
