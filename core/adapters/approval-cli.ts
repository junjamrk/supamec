import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { ObservationError } from '../domain.ts'

export const approvalCode=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u)
const profileName=z.string().min(1).max(128).refine(s=>s===s.trim() && !/[\p{Cc}\p{Cs}]/u.test(s))
const pageToken=z.string().min(1).max(2048).refine(s=>!/[\p{Cc}\p{Cs}]/u.test(s))
export const taskScope='approval:task:read', instanceScope='approval:instance:read'
export type ApprovalCommand={kind:'status'} | {kind:'instance',code:string} | {kind:'pending',definition:string,page?:string}
export type ApprovalTransport=(command:ApprovalCommand)=>Promise<unknown>
export const chatID = z.string().regex(/^oc_[A-Za-z0-9_-]{1,180}$/u)
export type ChatCommand = {kind:'status'} | {kind:'rooms',page?:string} | {kind:'history',room:string,page?:string}
type ExactHistory = {kind:'serverHistory',room:string,page?:string}
type ReadCommand = ApprovalCommand | ChatCommand | ExactHistory
export type ChatTransport = (command:ChatCommand)=>Promise<unknown>
export const unavailable = (): ObservationError => ({kind:'unavailable',message:'Approval source unavailable'})
export const missingScope = (scope:string): ObservationError => ({kind:'auth_missing_scope',scope,message:'Approval read permission required'})
export const notFound = (): ObservationError => ({kind:'not_found',message:'Approval is unavailable in this project'})

export function larkReadArgs(profile:string, cmd:ReadCommand, chatPageSize=50) {
  const args=['--profile='+profileName.parse(profile)]
  switch (cmd.kind) {
    case 'status': return [...args,'auth','status','--json']
    case 'serverHistory': {
      const size=z.number().int().min(1).max(50).parse(chatPageSize)
      const params={container_id_type:'chat',container_id:chatID.parse(cmd.room),sort_type:'ByCreateTimeDesc',page_size:size,
        ...(cmd.page ? {page_token:pageToken.parse(cmd.page)} : {})}
      return [...args,'api','GET','/open-apis/im/v1/messages','--as','user','--params',JSON.stringify(params),'--format','json']
    }
    case 'rooms':
    case 'history': {
      const query = cmd.kind === 'rooms' ? ['+chat-list','--types=p2p,group','--sort','active_time'] :
        ['+chat-messages-list','--chat-id',chatID.parse(cmd.room),'--order','desc']
      const size=z.number().int().min(1).max(50).parse(chatPageSize)
      return [...args,'im',...query,'--page-size',String(size),...(cmd.page ? ['--page-token='+pageToken.parse(cmd.page)] : []),
        '--as','user','--format','json']
    }
    case 'instance': return [...args,'approval','instances','get','--instance-code',approvalCode.parse(cmd.code),'--user-id-type','open_id','--as','user','--json']
    case 'pending': return [...args,'approval','tasks','query','--topic','1','--definition-code',approvalCode.parse(cmd.definition),
      '--page-size','100',...(cmd.page ? ['--page-token='+pageToken.parse(cmd.page)] : []),'--user-id-type','open_id','--as','user','--json']
    default: throw unavailable()
  }
}
export const approvalArgs = (profile:string,cmd:ApprovalCommand) => larkReadArgs(profile,cmd)
const failure=z.object({ok:z.literal(false),error:z.object({type:z.string().optional(),subtype:z.string().optional(),
  missing_scopes:z.array(z.string()).optional(),code:z.number().optional()})})
function classified(raw:unknown,command:ReadCommand) {
  const parsed=failure.safeParse(raw)
  if (command.kind === 'rooms' || command.kind === 'history' || command.kind === 'serverHistory') {
    const error=parsed.success ? parsed.data.error : undefined
    if (error?.type === 'authorization' || error?.type === 'authentication' || error?.subtype === 'missing_scope') {
      const scope=error.missing_scopes?.find(s=>/^im:[a-z_.:]+$/u.test(s))
      return {kind:'auth_missing_scope',scope,message:'Chat access unavailable'}
    }
    if (error?.type === 'not_found' || error?.subtype === 'not_found') return {kind:'not_found',message:'Chat not found'}
    return {kind:'unavailable',message:'Chat source unavailable'}
  }
  if (parsed.success && command.kind!=='status') {
    const expected=command.kind==='instance'?instanceScope:taskScope
    if (parsed.data.error.subtype==='missing_scope' || parsed.data.error.missing_scopes?.includes(expected)) return missingScope(expected)
    if (parsed.data.error.type==='not_found' || parsed.data.error.subtype==='not_found') return notFound()
  }
  return unavailable()
}
const success=z.object({ok:z.literal(true),identity:z.literal('user'),data:z.unknown()})
const run=promisify(execFile)
let active=0
const waiting:Array<()=>void>=[]
async function enter() {
  if (active<3) { active++; return }
  if (waiting.length>=128) throw unavailable()
  await new Promise<void>(resolve=>waiting.push(resolve))
}
function leave() {
  const next=waiting.shift()
  if (next) next()
  else active--
}
/** Only typed, pinned-profile reads can reach a process. Never attach CLI output to an error. */
function readCLI(profile:string, chatPageSize=50) {
  profileName.parse(profile)
  return async (command:ReadCommand)=>{
    const args=larkReadArgs(profile,command,chatPageSize)
    await enter()
    try {
      let stdout:string
      try { ({stdout}=await run('lark-cli',args,{encoding:'utf8',timeout:8_000,maxBuffer:2*1024*1024,killSignal:'SIGKILL'})) }
      catch (error) {
        const e=error as {stderr?:string,stdout?:string,killed?:boolean,code?:string}
        if (e.killed && e.code!=='ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw {kind:'timeout',message:'Approval query timed out'} satisfies ObservationError
        let body:unknown
        try { body=JSON.parse(e.stderr?.trim() || e.stdout?.trim() || '') } catch { /* Discard unstructured diagnostics. */ }
        throw classified(body,command)
      }
      let json:unknown
      try { json=JSON.parse(stdout) } catch { throw unavailable() }
      if (command.kind==='status') return json
      if (command.kind==='serverHistory') {
        const page=z.object({items:z.array(z.unknown()).max(chatPageSize),has_more:z.boolean()}).passthrough()
        const official=z.object({code:z.literal(0),data:page})
        const envelope=success.safeParse(json)
        if (envelope.success) {
          const direct=page.safeParse(envelope.data.data)
          if (direct.success) return direct.data
          const wrapped=official.safeParse(envelope.data.data)
          if (wrapped.success) return wrapped.data.data
        } else {
          const direct=official.safeParse(json)
          if (direct.success) return direct.data.data
        }
        throw classified(json,command)
      }
      const envelope=success.safeParse(json)
      if (!envelope.success || !Object.hasOwn(json as object,'data')) throw classified(json,command)
      return envelope.data.data
    } finally { leave() }
  }
}
export function approvalCLI(profile:string):ApprovalTransport { return readCLI(profile) }
export function chatCLI(profile:string,pageSize=50):ChatTransport { return readCLI(profile,pageSize) }

/** Preserve official millisecond timestamps and original text for cross-source evidence checks. */
export function exactChatHistory(profile:string,pageSize=50) {
  const query=readCLI(profile,pageSize)
  return (room:string,page?:string)=>query({kind:'serverHistory',room,page})
}
