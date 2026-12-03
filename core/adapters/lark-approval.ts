import { createHash } from 'node:crypto'
import { z } from 'zod'
import { formatRef,parseRef,type Observation } from '../domain.ts'
import type { BusinessGrant,Capability,Clock,EvidenceContract,EvidenceSubject } from '../ports.ts'
import { approvalCLI,approvalCode,instanceScope,missingScope,notFound,taskScope,unavailable,type ApprovalTransport } from './approval-cli.ts'

const text=z.string().trim().min(1)
const settings=z.object({profile:text,tenant:text,owner:text,appId:text,openId:text,
  definitions:z.array(z.object({code:approvalCode,project:text}).strict()).min(1)}).strict()
export type ApprovalSettings=z.infer<typeof settings>
const identity=z.object({appId:text,identities:z.object({user:z.object({available:z.boolean(),openId:text,
  grantedAt:text,scope:z.string()})})})
const states=['PENDING','APPROVED','REJECTED','CANCELED','DELETED'] as const
const taskStates=['PENDING','APPROVED','REJECTED','TRANSFERRED','DONE'] as const
const instance=z.object({instance_code:approvalCode,definition_code:approvalCode,status:z.enum(states),start_time:z.string().regex(/^\d{13}$/u),
  reverted:z.boolean().optional(),tasks:z.array(z.object({user_id:z.string(),status:z.string()})).optional()})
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
    const pending=own.some(t=>t.status==='PENDING')
    const unknown=!data.tasks || own.some(t=>!taskStates.some(s=>t.status===s))
    const ownNode=pending?'PENDING':unknown?'UNKNOWN':own.length?'SETTLED':'NONE'
    if (ongoing && ownNode==='UNKNOWN') throw unavailable()
    const actionRequired=ongoing && pending
    const closedForSelf=!ongoing || ownNode==='SETTLED'
    const now=this.clock.now(), startedAt=Number(data.start_time)
    if (!Number.isSafeInteger(startedAt) || startedAt<=0 || startedAt>now.getTime()) throw unavailable()
    const observation:Observation={entityKey:key,entityType:type,evidenceVersion:display.version,
      source:{capability:name,command:'instance',args:[code]},observedAt:now.toISOString(),status:'ok',
      freshness:ongoing?active:terminal,fields:{project:actualProject,instanceCode:code,startedAt,instanceStatus:data.status,
        ownNode,actionRequired,closedForSelf}}
    return {observation,grant}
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
  async pending(project:string) {
    const definitions=this.config.definitions.filter(d=>d.project===project)
    if (!definitions.length) throw notFound()
    const {result}=await this.checked(taskScope,async()=>{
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
    return result
  }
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
  async discoverKeys(query:string,scope:{owner:string,project:string}) {
    if (query!=='approvals' || scope.owner!==this.config.owner) throw notFound()
    const keys=await this.pending(scope.project)
    if (keys.length) await this.grant(instanceScope)
    return keys
  }
}
