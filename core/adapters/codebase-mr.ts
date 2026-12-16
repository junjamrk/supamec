import { createHash } from 'node:crypto'
import { z } from 'zod'
import { formatRef,parseRef,type Obligation,type Observation } from '../domain.ts'
import type { Capability,Clock,ProjectedObligation,ResponsibilityFact,EvidenceContract,EvidenceSubject } from '../ports.ts'
import { codebaseCLI,decimalId,repositoryPath,tenantId,unavailable,verifyAccount,type MRQuery,type MRTransport } from './codebase-cli.ts'

export const mrName='codebase-mr',mrType='codebase.merge_request'
export const mrRoute={platform:'bytedance',tenant:'codebase'} as const
export const repoSchema=z.object({path:repositoryPath,id:decimalId}).strict()
type Repository=z.infer<typeof repoSchema> & {project:string,review?:boolean,authored?:boolean}
type Settings={userId:string,tenantId:string,owner:string,repositories:Repository[]}
const repo=z.object({path:repositoryPath,id:decimalId})
const row=z.object({Id:decimalId,Number:z.number().int().positive().safe(),TargetRepoId:decimalId,Status:z.enum(['open','merged','closed']),CreatedBy:z.object({Id:decimalId})})
const page=z.object({merge_requests:z.array(row).max(100),next_page_token:z.string().nullish()})
const object=z.object({repository:repo,merge_request:row.extend({UpdatedAt:z.string().datetime({offset:true}),CreatedAt:z.string().datetime({offset:true})})})
const roster=z.object({repository:repo.extend({path:repositoryPath.nullable()}),reviewers:z.array(z.object({Id:decimalId,User:z.object({Id:decimalId}).nullish(),
  System:z.boolean(),PendingEffectiveApprover:z.boolean().nullable()}))})
const display:EvidenceContract={entityType:mrType,version:'1',title:{zh:'合并请求',en:'Merge request'},identifierField:'identifier',fields:[
  {key:'identifier',kind:'text',label:{zh:'合并请求编号',en:'Merge request'}},
  {key:'state',kind:'text',label:{zh:'合并状态',en:'State'}},
  {key:'myReview',kind:'boolean',label:{zh:'待我评审',en:'My review pending'}},
  {key:'waitingForReviewer',kind:'boolean',label:{zh:'我正在等评审',en:'Awaiting a reviewer'}},
  {key:'createdAt',kind:'instant',label:{zh:'创建时间',en:'Created'}},
]}
const ttl=(maxAgeSec:number)=>({maxAgeSec,swrSec:0,sieSec:0})
const notFound=()=>({kind:'not_found' as const,message:'Merge request unavailable in this project'})
const digest=(parts:string[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex')
export class CodebaseMR implements Capability {
  readonly descriptor:Capability['descriptor']
  private byPath:Map<string,Repository>
  private config:Settings
  private clock:Clock
  private read:MRTransport
  constructor(config:Settings,clock:Clock,read:MRTransport=codebaseCLI) {
    this.config=config;this.clock=clock;this.read=read
    decimalId.parse(config.userId);tenantId.parse(config.tenantId)
    for(const r of config.repositories) repoSchema.parse({id:r.id,path:r.path})
    this.byPath=new Map(config.repositories.map(r=>[r.path,r]))
    if(this.byPath.size!==config.repositories.length || new Set(config.repositories.map(r=>r.id)).size!==this.byPath.size)
      throw Error('Each Codebase repository must have one project and one canonical path')
    this.descriptor={name:mrName,entityTypes:[mrType],evidence:[display],queries:[
      {name:'review',intervalSec:900,slowScanMs:20_000,freshness:ttl(900)},{name:'authored',intervalSec:1800,slowScanMs:20_000,freshness:ttl(1800)}],
      lookupRoutes:config.repositories.map(r=>({...mrRoute,nativeIdPrefix:r.path+'!',entityType:mrType,freshness:ttl(604800)}))}
  }
  private async grant(){
    verifyAccount(await this.read({kind:'identity'}),this.config)
    return {principal:digest(['codebase',this.config.tenantId,this.config.userId]),generation:'pinned-principal-v1'}
  }
  private location(key:string){
    const parts=parseRef(key),split=parts.nativeId.lastIndexOf('!')
    const repo=this.byPath.get(parts.nativeId.slice(0,split)),iid=decimalId.safeParse(parts.nativeId.slice(split+1))
    if(!repo || split<1 || !iid.success || formatRef(parts)!==key || parts.kind!=='entity' ||
        parts.platform!==mrRoute.platform || parts.tenant!==mrRoute.tenant)throw notFound()
    return {repo,iid:iid.data}
  }
  private async roles(repo:Repository,mrId:string,authorId:string){
    return this.projectRoles(repo,authorId,await this.read({kind:'reviewers',repoId:repo.id,mrId}))
  }
  private projectRoles(repo:Repository,authorId:string,raw:unknown){
    const body=roster.safeParse(raw)
    if(!body.success || (body.data.repository.path!==null && body.data.repository.path!==repo.path) || body.data.repository.id!==repo.id)throw unavailable()
    const humans=body.data.reviewers.filter(r=>!r.System)
    if(new Set(humans.map(r=>r.Id)).size!==humans.length || humans.some(r=>r.User && r.User.Id!==r.Id))throw unavailable()
    const own=humans.find(r=>r.Id===this.config.userId), authored=authorId===this.config.userId
    if(own?.PendingEffectiveApprover===null || authored && humans.some(r=>r.PendingEffectiveApprover===null))throw unavailable()
    const myReview=own?.PendingEffectiveApprover===true
    const waitingForReviewer=authored && !myReview && humans.some(r=>r.Id!==this.config.userId && r.PendingEffectiveApprover===true)
    return {myReview,waitingForReviewer}
  }
  private async one(key:string,project?:string) {
    const {repo,iid}=this.location(key)
    if(project!==undefined && repo.project!==project)throw notFound()
    const grant=await this.grant()
    const raw=object.safeParse(await this.read({kind:'mr',repository:repo.path,iid}))
    if(!raw.success)throw unavailable()
    const {repository,merge_request:mr}=raw.data
    if(repository.path!==repo.path || repository.id!==repo.id || mr.TargetRepoId!==repo.id || String(mr.Number)!==iid)throw notFound()
    const {myReview,waitingForReviewer}=mr.Status==='open' ? await this.roles(repo,mr.Id,mr.CreatedBy.Id) :
      {myReview:false,waitingForReviewer:false}
    if(mr.Status==='open'){
      // A merge, transfer or new revision between detail and roster invalidates the combined fact.
      const after=object.safeParse(await this.read({kind:'mr',repository:repo.path,iid}))
      if(!after.success || JSON.stringify(after.data)!==JSON.stringify(raw.data))throw unavailable()
    }
    await this.grant()
    const now=this.clock.now(),createdAt=Date.parse(mr.CreatedAt)
    if(!Number.isSafeInteger(createdAt) || createdAt<=0 || createdAt>now.getTime())throw unavailable()
    const updatedAt=Date.parse(mr.UpdatedAt)
    if (!Number.isSafeInteger(updatedAt) || updatedAt<createdAt || updatedAt>now.getTime())throw unavailable()
    const maxAge=mr.Status==='merged'?604800:mr.Status==='closed'?86400:myReview?900:1800
    const observation:Observation={entityKey:key,entityType:mrType,evidenceVersion:display.version,source:{capability:mrName,command:'mr',args:[repo.path,iid]},
      observedAt:now.toISOString(),status:'ok',freshness:ttl(maxAge),fields:{project:repo.project,identifier:repo.path+'!'+iid,
        state:mr.Status,lifecycle:mr.Status==='open'?'active':'terminal',waitingOn:myReview?'me':waitingForReviewer?'other':'nobody',
        createdAt,updatedAt,myReview,waitingForReviewer,reviewClosed:!myReview,authoredClosed:!waitingForReviewer}}
    return {observation,grant}
  }
  legacyConclusionEn(value:string) {
    const labels:Record<string,string>={'待我评审':'My review is due','我在等评审':'Waiting for a reviewer','已合入':'Merged',
      '已关闭':'Closed','当前没有评审责任':'No current review responsibility'}
    const parts=value.split(' · ')
    return parts.length===2 && labels[parts[1]!] ? parts[0]+' · '+labels[parts[1]!] : undefined
  }
  responsibility(item:Observation): ResponsibilityFact | null {
    if (item.status!=='ok')return null
    const {repo}=this.location(item.entityKey)
    const {state,updatedAt,identifier,myReview,waitingForReviewer}=item.fields
    if (typeof updatedAt!=='number' || typeof identifier!=='string' || (!repo.review && !repo.authored))return null
    const policy=JSON.stringify([!!repo.review,!!repo.authored])
    const phase=state==='closed' || state==='merged'?'done':repo.review && myReview===true?'pending_me':
      repo.authored && waitingForReviewer===true?'waiting_other':'released'
    const label=phase==='pending_me'?'待我评审':phase==='waiting_other'?'我在等评审':
      state==='merged'?'已合入':state==='closed'?'已关闭':'当前没有评审责任'
    const conclusion=identifier+' · '+label
    return {phase,policy,revision:updatedAt,category:'mr',conclusion,conclusionEn:this.legacyConclusionEn(conclusion)}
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
  async get(key:string){return (await this.one(key)).observation}
  async getAuthorized(s:EvidenceSubject){
    if(s.owner!==this.config.owner || s.entityType!==mrType)throw notFound()
    return this.one(s.entityKey,s.project)
  }
  async authorizeEvidence(s:EvidenceSubject){try{return (await this.getAuthorized(s)).grant}catch{return null}}
  async discoverKeys(query:string,scope:{owner:string,project:string,nativeIdPrefix?:string}){
    if(scope.owner!==this.config.owner || query!=='review' && query!=='authored')throw notFound()
    const repositories=this.config.repositories.filter(r=>r.project===scope.project && (!scope.nativeIdPrefix || scope.nativeIdPrefix===r.path+'!'))
    if(!repositories.length)throw notFound()
    await this.grant()
    const keys=new Set<string>()
    for(const repository of repositories){
      const seen=new Set<string>(),candidates=new Map<number,string>(),numbers=new Map<string,number>()
      let cursor:string|undefined
      do {
        const result=page.safeParse(await this.read({kind:'search',query,repository:repository.path,page:cursor}))
        if(!result.success)throw unavailable()
        const eligible:Array<z.infer<typeof row>>=[]
        for(const item of result.data.merge_requests){
          if(item.TargetRepoId!==repository.id)throw unavailable()
          if(numbers.has(item.Id) && numbers.get(item.Id)!==item.Number)throw unavailable()
          numbers.set(item.Id,item.Number)
          const fingerprint=JSON.stringify([item.Id,item.Status,item.CreatedBy.Id])
          if(candidates.has(item.Number)){
            if(candidates.get(item.Number)!==fingerprint)throw unavailable()
            continue
          }
          candidates.set(item.Number,fingerprint)
          if(item.Status!=='open' || query==='authored' && item.CreatedBy.Id!==this.config.userId)continue
          eligible.push(item)
        }
        const rosters=eligible.length ? await this.read.reviewerPage?.({repoId:repository.id,mrIds:eligible.map(r=>r.Id),
          userId:this.config.userId,tenantId:this.config.tenantId}) : undefined
        if(rosters && (rosters.size!==eligible.length || eligible.some(r=>!rosters.has(r.Id))))throw unavailable()
        for(let i=0;i<eligible.length;i+=3){
          const batch=await Promise.allSettled(eligible.slice(i,i+3).map(async item=>{
            const role=rosters ? this.projectRoles(repository,item.CreatedBy.Id,rosters.get(item.Id)) :
              await this.roles(repository,item.Id,item.CreatedBy.Id)
            if(query==='review' ? role.myReview : role.waitingForReviewer)
              return formatRef({...mrRoute,kind:'entity',nativeId:repository.path+'!'+item.Number})
          }))
          for(const result of batch){
            if(result.status==='rejected')throw result.reason
            if(result.value)keys.add(result.value)
          }
        }
        cursor=result.data.next_page_token || undefined
        if(cursor && (seen.has(cursor) || seen.size>=99))throw unavailable()
        if(cursor)seen.add(cursor)
      }while(cursor)
    }
    await this.grant()
    return [...keys]
  }
  async discover(query:MRQuery){
    const observations:Observation[]=[]
    for(const project of new Set(this.config.repositories.map(r=>r.project))){
      for(const key of await this.discoverKeys(query,{project,owner:this.config.owner})){
        const item=await this.get(key)
        if(item.fields[query==='review'?'myReview':'waitingForReviewer']===true)observations.push(item)
      }
    }
    return observations
  }
}
