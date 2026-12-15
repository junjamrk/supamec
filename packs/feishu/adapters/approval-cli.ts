import { commandFor } from './commands.ts'
import { createFeishuCommands } from './commands.ts'
import { approvalCode,chatID,chatPageSize as pageSizeSchema,pageToken,profileName } from './lark-read-fields.ts'
export {approvalCode,chatID} from './lark-read-fields.ts'
import { z } from 'zod'
import type { ObservationError } from '../../../core/sdk/index.ts'

export const taskScope='approval:task:read', instanceScope='approval:instance:read'
export type ApprovalCommand={kind:'status'} | {kind:'instance',code:string} | {kind:'pending',definition:string,page?:string}
export type ApprovalTransport=(command:ApprovalCommand)=>Promise<unknown>
export type ChatCommand = {kind:'status'} | {kind:'rooms',page?:string} | {kind:'history',room:string,page?:string}
type ExactHistory = {kind:'serverHistory',room:string,page?:string}
type ReadCommand = ApprovalCommand | ChatCommand | ExactHistory
export type ChatTransport = (command:ChatCommand)=>Promise<unknown>
export const unavailable = (): ObservationError => ({kind:'unavailable',message:'Approval source unavailable'})
export const missingScope = (scope:string): ObservationError => ({kind:'auth_missing_scope',scope,message:'Approval read permission required'})
export const notFound = (): ObservationError => ({kind:'not_found',message:'Approval is unavailable in this project'})

export function larkReadArgs(profile:string, cmd:ReadCommand, chatPageSize=50) {
  const profileOption='--profile='+profileName.parse(profile)
  switch(cmd.kind){
    case 'status':return commandFor('larkStatus',{profileOption}).args
    case 'instance':return commandFor('larkInstance',{profileOption,approvalCode:cmd.code}).args
    case 'serverHistory':{
      const params={container_id_type:'chat',container_id:chatID.parse(cmd.room),sort_type:'ByCreateTimeDesc',page_size:pageSizeSchema.parse(chatPageSize),
        ...(cmd.page && {page_token:pageToken.parse(cmd.page)})}
      return commandFor('larkExactHistory',{profileOption,historyParams:JSON.stringify(params)}).args
    }
    case 'pending':
    case 'rooms':
    case 'history':{
      const options:Record<string,string>={profileOption}
      if(cmd.page)options.pageOption='--page-token='+pageToken.parse(cmd.page)
      if(cmd.kind==='pending')return commandFor(cmd.page?'larkPendingPage':'larkPending',{...options,approvalCode:cmd.definition}).args
      const chatSize=String(pageSizeSchema.parse(chatPageSize))
      if(cmd.kind==='rooms')return commandFor(cmd.page?'larkRoomsPage':'larkRooms',{...options,chatSize}).args
      return commandFor(cmd.page?'larkHistoryPage':'larkHistory',{...options,chatId:cmd.room,chatSize}).args
    }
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
/** Only typed, pinned-profile reads can reach a process. Never attach CLI output to an error. */
function readCLI(profile:string, chatPageSize=50, commands = createFeishuCommands()) {
  profileName.parse(profile)
  return async (command:ReadCommand)=>{
    const args=larkReadArgs(profile,command,chatPageSize)
    const {exitCode,stdout,stderr}=await commands.readCommand('lark-cli',args,{timeoutMs:8_000,maxBytes:2*1024*1024})
    if(exitCode!==0){
      if(exitCode===124)throw {kind:'timeout',message:'Approval query timed out'} satisfies ObservationError
      let body:unknown
      try{body=JSON.parse(stderr.trim() || stdout.trim())}catch{/* Discard unstructured diagnostics. */}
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
  }
}
export function approvalCLI(profile:string, commands = createFeishuCommands()):ApprovalTransport { return readCLI(profile, 50, commands) }
export function chatCLI(profile:string,pageSize=50, commands = createFeishuCommands()):ChatTransport { return readCLI(profile,pageSize,commands) }

/** Preserve official millisecond timestamps and original text for cross-source evidence checks. */
export function exactChatHistory(profile:string,pageSize=50) {
  const query=readCLI(profile,pageSize)
  return (room:string,page?:string)=>query({kind:'serverHistory',room,page})
}
