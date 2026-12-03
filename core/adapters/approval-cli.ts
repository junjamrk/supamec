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
export const unavailable = (): ObservationError => ({kind:'unavailable',message:'Approval source unavailable'})
export const missingScope = (scope:string): ObservationError => ({kind:'auth_missing_scope',scope,message:'Approval read permission required'})
export const notFound = (): ObservationError => ({kind:'not_found',message:'Approval is unavailable in this project'})

export function approvalArgs(profile:string, cmd:ApprovalCommand) {
  const args=['--profile='+profileName.parse(profile)]
  switch (cmd.kind) {
    case 'status': return [...args,'auth','status','--json']
    case 'instance': return [...args,'approval','instances','get','--instance-code',approvalCode.parse(cmd.code),'--user-id-type','open_id','--as','user','--json']
    case 'pending': return [...args,'approval','tasks','query','--topic','1','--definition-code',approvalCode.parse(cmd.definition),
      '--page-size','100',...(cmd.page ? ['--page-token='+pageToken.parse(cmd.page)] : []),'--user-id-type','open_id','--as','user','--json']
    default: throw unavailable()
  }
}
const failure=z.object({ok:z.literal(false),error:z.object({type:z.string().optional(),subtype:z.string().optional(),
  missing_scopes:z.array(z.string()).optional(),code:z.number().optional()})})
function classified(raw:unknown,command:ApprovalCommand) {
  const parsed=failure.safeParse(raw)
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
/** Only these three pinned-profile reads can reach a process. Never attach CLI output to an error. */
export function approvalCLI(profile:string): ApprovalTransport {
  profileName.parse(profile)
  return async command=>{
    const args=approvalArgs(profile,command)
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
      const envelope=success.safeParse(json)
      if (!envelope.success || !Object.hasOwn(json as object,'data')) throw classified(json,command)
      return envelope.data.data
    } finally { leave() }
  }
}
