import { z } from 'zod'
import { commandFor,positiveIdPattern,repoPattern } from './commands.ts'
export const repositoryPath=z.string().max(240).regex(repoPattern)
export const decimalId=z.string().regex(positiveIdPattern)
export const tenantId=z.union([z.literal('0'),decimalId])
export type MRQuery='review'|'authored'
export type MRCommand={kind:'identity'}|{kind:'search',query:MRQuery,repository:string,page?:string}|
  {kind:'mr',repository:string,iid:string}|{kind:'reviewers',repoId:string,mrId:string}
export type AccountPin={userId:string,tenantId:string}
export type ReviewerPage=AccountPin & {repoId:string,mrIds:string[]}
export type ReadReviewerPage=(request:ReviewerPage)=>Promise<Map<string,unknown>|undefined>
export type MRTransport=((command:MRCommand)=>Promise<unknown>) & {reviewerPage?:ReadReviewerPage}
export const unavailable=()=>({kind:'unavailable' as const,message:'Codebase source unavailable'})
const identity=z.object({User:z.object({Id:decimalId,TenantId:tenantId,Status:z.literal('active'),Type:z.literal('personal')})})
export function verifyAccount(raw:unknown,pin:AccountPin) {
  const data=identity.safeParse(raw)
  if(!data.success || data.data.User.Id!==pin.userId || data.data.User.TenantId!==pin.tenantId)throw unavailable()
}
export function codebaseArgs(command:MRCommand) {
  switch(command.kind){
    case 'identity':return commandFor('codebaseIdentity').args
    case 'reviewers':return commandFor('codebaseReviewers',{repoId:command.repoId,mrId:command.mrId}).args
    case 'mr':return commandFor('codebaseMR',{repo:repositoryPath.parse(command.repository),number:command.iid}).args
    case 'search':{
      const query=z.enum(['review','authored']).parse(command.query)
      return commandFor(query==='review'?'codebaseReview':'codebaseAuthored',{repo:repositoryPath.parse(command.repository)},command.page).args
    }
    default:throw unavailable()
  }
}
const failure=z.object({status:z.literal('error'),error:z.object({code:z.string().optional(),status_code:z.number().optional()})})
export function codebaseFailure(raw:unknown) {
  const parsed=failure.safeParse(raw)
  if(!parsed.success)return unavailable()
  const e=parsed.data.error
  if(e.status_code===404 || e.code==='CODEBASE_NOT_FOUND')return {kind:'not_found' as const,message:'Codebase record unavailable'}
  if(e.status_code===408 || e.status_code===504)return {kind:'timeout' as const,message:'Codebase request timed out'}
  return unavailable()
}
const success=z.object({status:z.literal('success'),data:z.object({}).passthrough()})
export function codebaseData(stdout:string) {
  let json:unknown
  try{json=JSON.parse(stdout)}catch{throw unavailable()}
  const parsed=success.safeParse(json)
  if(!parsed.success)throw codebaseFailure(json)
  return parsed.data.data
}
