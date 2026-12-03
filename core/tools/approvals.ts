import { accessSync,constants,mkdirSync,readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { isAbsolute,join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { approvalCLI,approvalCode,chatCLI,instanceScope,taskScope,type ApprovalTransport,type ChatTransport } from '../adapters/approval-cli.ts'
import { AccountChats } from '../adapters/account-chats.ts'
import { LarkApproval } from '../adapters/lark-approval.ts'
import { SystemClock,type Clock } from '../clock.ts'
import { createEngine } from '../engine.ts'
import { gitProjectDocument } from '../knowledge/git-document.ts'

const text=z.string().trim().min(1),path=text.refine(isAbsolute)
const configSchema=z.object({
  profile:text,tenant:text,owner:text,appId:text,openId:text,stateDirectory:path,port:z.number().int().min(0).max(65535).default(7477),
  discoveryIntervalMs:z.number().int().positive().max(2_147_483_647).default(900_000),
  accountChats:z.boolean().default(false),
  accountChatPageSize:z.number().int().min(1).max(50).default(50),
  projects:z.array(z.object({project:text,definitions:z.array(approvalCode).min(1),agreement:z.object({
    repository:path,path:text,refspec:text,ref:text,heading:text,field:text,signers:z.array(text).min(1),
  }).strict()}).strict()).default([]),
}).strict().refine(c=>c.accountChats || c.projects.length>0,'Configure an account chat or approval source')
export async function approvalAccess(profile:string,transport=approvalCLI(profile)) {
  const status=z.object({identities:z.object({user:z.object({available:z.boolean(),scope:z.string().optional()})})}).safeParse(await transport({kind:'status'}))
  if (!status.success) return {userAvailable:false,taskRead:false,instanceRead:false}
  const user=status.data.identities.user, scopes=new Set(user.scope?.split(/[\s,]+/u))
  return {userAvailable:user.available,taskRead:scopes.has(taskScope),instanceRead:scopes.has(instanceScope)}
}
export function approvalEngine(input:unknown,token:string,clock:Clock=new SystemClock(),transport?:ApprovalTransport,chatTransport?:ChatTransport) {
  const config=configSchema.parse(input)
  if (!token || /[^\x21-\x7e]/u.test(token)) throw Error('Provide AIU_CORE_TOKEN to Core and Pachat')
  if (new Set(config.projects.map(p=>p.project)).size!==config.projects.length) throw Error('Duplicate approval project')
  const {profile,tenant,owner,appId,openId}=config
  const capability=config.projects.length ? new LarkApproval({profile,tenant,owner,appId,openId,
    definitions:config.projects.flatMap(p=>p.definitions.map(code=>({code,project:p.project})))},clock,transport) : undefined
  const subject='approval-deadline'
  const documents=config.projects.map(({project,agreement})=>{
    const {signers,...binding}=agreement
    return gitProjectDocument({...binding,project,subject,claimId:project+'/审批提醒时限',decisionSigners:()=>signers,canRead:()=>{
      try { accessSync(binding.repository,constants.R_OK|constants.X_OK); return true } catch { return false }
    }})
  })
  const projects=new Set(config.projects.map(p=>p.project))
  const identity=createHash('sha256').update(JSON.stringify([profile,tenant,owner,appId,openId])).digest('hex')
  const directory=join(config.stateDirectory,identity)
  mkdirSync(directory,{mode:0o700,recursive:true})
  return createEngine({clock,dbPath:join(directory,'approvals.sqlite'),apiPort:config.port,connectors:{},capabilities:[],
    personalAccess:{owner,token,accountChats:config.accountChats ? new AccountChats(config,chatTransport ?? chatCLI(profile,config.accountChatPageSize)) : undefined,
      canView:d=>d.owner===owner && projects.has(d.project),knowledge:{
      canRead:k=>projects.has(k.project),canCorrect:k=>k.owner===owner && projects.has(k.project)}},
    personalWorker:{owner,capabilities:capability?[capability]:[],documents,discoveryIntervalMs:config.discoveryIntervalMs,
      discoveryBindings:config.projects.map(p=>({project:p.project,subject,query:'approvals',capability:capability!.descriptor.name,
        platform:'feishu',tenant,nativeIdPrefix:'approval:',entityType:'lark.approval_task',projectField:'project',closedField:'closedForSelf',
        measures:{start:'startedAt',pending:'actionRequired'},predicate:{kind:'elapsed',anchor:'start'},requires:{pending:true}})),
      policy:{knowledgeEnabled:true,settings:()=>({version:'approval-watch-v1',privateEnabled:true}),
        canRead:k=>projects.has(k.project),readSource:async()=>null},
      onError:()=>console.error('Approval or project source unavailable. Check the personal inbox and configured project access.')}})
}
async function main(args:string[]) {
  if (args.length===2 && args[0]==='--check-profile') {
    console.log(JSON.stringify(await approvalAccess(args[1]!)))
    return
  }
  if (args.length!==2 || args[0]!=='--config') throw Error('Usage: core:approvals -- --config FILE | --check-profile PROFILE')
  const engine=approvalEngine(JSON.parse(readFileSync(args[1]!,'utf8')),process.env.AIU_CORE_TOKEN ?? '')
  for (const signal of ['SIGINT','SIGTERM'] as const) process.once(signal,()=>{void engine.stop()})
  console.log(await engine.start())
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  process.umask(0o077)
  main(process.argv.slice(2)).catch(()=>{console.error('Approval Core failed. Check profile, configuration, read permissions and loopback port.');process.exitCode=1})
}
