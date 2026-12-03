import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { z } from 'zod'
import { withReadSlot } from './read-slot.ts'

// Repository, number and cursor grammars are shared with the Spy recording protocol.
export const repositoryPath=z.string().max(240).regex(/^[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)+$/u)
export const decimalId=z.string().regex(/^[1-9]\d{0,31}$/u)
export const tenantId=z.union([z.literal('0'),decimalId])
const cursor=z.string().min(1).max(8192).refine(s=>!s.startsWith('-') && !/[\s\x00-\x1f\x7f]/u.test(s))
export type MRQuery='review'|'authored'
export type MRCommand={kind:'identity'}|{kind:'search',query:MRQuery,repository:string,page?:string}|
  {kind:'mr',repository:string,iid:string}|{kind:'reviewers',repoId:string,mrId:string}
export type MRTransport=(command:MRCommand)=>Promise<unknown>
export const unavailable=()=>({kind:'unavailable' as const,message:'Codebase source unavailable'})

export function codebaseArgs(command:MRCommand) {
  const base=['--no-auto-upgrade','--json','codebase']
  if(command.kind==='identity') return [...base,'user','get']
  if(command.kind==='reviewers')return [...base,'mr','reviewer','list','--repo-id',decimalId.parse(command.repoId),
    '--mr-id',decimalId.parse(command.mrId),'--with-pending-effective-approver','true']
  const repo=repositoryPath.parse(command.repository)
  if(command.kind==='search') {
    const query=z.enum(['review','authored']).parse(command.query)
    return [...base,'search','mr','--repo-path',repo,query==='review'?'--reviewer':'--author','@me',
      '--status','open','--page-size','100',...(command.page!==undefined?['--page-token',cursor.parse(command.page)]:[])]
  }
  const iid=decimalId.parse(command.iid)
  switch(command.kind) {
    case 'mr':return [...base,'mr','get','-R',repo,iid]
    default:throw unavailable()
  }
}

const run=promisify(execFile)
export const codebaseCLI:MRTransport=async command=>{
  const args=codebaseArgs(command)
  return withReadSlot(async()=>{
    let stdout:string
    try { ({stdout}=await run('bytedcli',args,{encoding:'utf8',timeout:30_000,maxBuffer:8*1024*1024,killSignal:'SIGKILL'})) }
    catch(error) {
      if ((error as {killed?:boolean}).killed) throw {kind:'timeout',message:'Codebase request timed out'}
      throw unavailable()
    }
    let result:unknown
    try { result=JSON.parse(stdout) } catch { throw unavailable() }
    const parsed=z.object({status:z.literal('success'),data:z.object({}).passthrough()}).safeParse(result)
    if (!parsed.success) throw unavailable()
    return parsed.data.data
  })
}
