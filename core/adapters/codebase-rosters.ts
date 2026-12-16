import { z } from 'zod'
import { sanitizeChildEnv } from '../runtime/sandbox.ts'
import { commandFor } from './commands.ts'
import { readCommand } from './exec.ts'
import { withReadSlot } from './read-slot.ts'
import { codebaseArgs,codebaseData,decimalId,tenantId,unavailable,verifyAccount,type MRCommand,type ReviewerPage } from './codebase-command.ts'

export function buildCodebaseRosterChildEnv(baseEnv:NodeJS.ProcessEnv=process.env):Record<string,string> {
  return sanitizeChildEnv({
    baseEnv,
    envAllowlist:{BYTEDCLI_NO_AUTO_UPGRADE:'1'},
    runtimeId:'codebase-rosters',
  })
}

type RosterRead=Extract<MRCommand,{kind:'identity'|'reviewers'}>
export interface RosterSession {read(command:RosterRead):Promise<unknown>,close():Promise<void>}
const page=z.object({userId:decimalId,tenantId,repoId:decimalId,mrIds:z.array(decimalId).min(1).max(100)})
  .refine(p=>new Set(p.mrIds).size===p.mrIds.length)

async function openSession():Promise<RosterSession> {
  const [{Client},{StdioClientTransport},{McpError,ErrorCode}]=await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),import('@modelcontextprotocol/sdk/client/stdio.js'),import('@modelcontextprotocol/sdk/types.js')])
  const classify=(error:unknown)=>error instanceof McpError && error.code===ErrorCode.RequestTimeout ?
    {kind:'timeout' as const,message:'Codebase request timed out'} : unavailable()
  const client=new Client({name:'supamec-codebase-read',version:'1'})
  const env=buildCodebaseRosterChildEnv(process.env)
  const transport=new StdioClientTransport({command:'bytedcli',
    args:['--no-auto-upgrade','mcp','--allow-domains','codebase','--load-mode','lazy','--max-response-buffer-mib','8'],
    env,stderr:'ignore',maxBufferSize:16*1024*1024})
  const close=()=>client.close()
  try{await client.connect(transport,{timeout:15_000})}catch(error){await close();throw classify(error)}
  return {close,async read(command){
    // Only fixed tokens and validated decimal operands enter the MCP command string.
    if(command.kind!=='identity' && command.kind!=='reviewers')throw unavailable()
    const argv=codebaseArgs(command).slice(2)
    const result=await client.callTool({name:'run_command',arguments:{command:argv.join(' '),json:true}},undefined,{timeout:30_000})
      .catch(error=>{throw classify(error)})
    const parts=result.content
    if(result.isError || !Array.isArray(parts) || parts.length!==1 || parts[0]?.type!=='text' || typeof parts[0].text!=='string')throw unavailable()
    return codebaseData(parts[0].text)
  }}
}

let supported:{path:string|undefined,value:Promise<boolean>}|undefined
function supportsSessions(){
  if(supported && supported.path===process.env.PATH)return supported.value
  const cmd=commandFor('codebaseMcpHelp')
  const value=readCommand(cmd.command,cmd.args,{timeoutMs:8_000,maxBytes:128*1024}).then(r=>
    r.exitCode===0 && ['--allow-domains','--load-mode','--max-response-buffer-mib'].every(f=>r.stdout.includes(f)))
  supported={path:process.env.PATH,value}
  return value
}

/** No session is shared across scans. A worker's results become visible only after its final identity check. */
export async function readRosterSessions(input:ReviewerPage,open:()=>Promise<RosterSession>=openSession) {
  const p=page.parse(input),rows=new Map<string,unknown>()
  let index=0,failed=false
  async function worker(){
    if(failed)return
    const session=await open()
    try{
      await verify()
      while(!failed && index<p.mrIds.length){
        const mrId=p.mrIds[index++]!
        rows.set(mrId,await session.read({kind:'reviewers',repoId:p.repoId,mrId}))
      }
      await verify()
    }catch(error){failed=true;throw error}
    finally{await session.close()}
    async function verify(){verifyAccount(await session.read({kind:'identity'}),p)}
  }
  const workers=Array.from({length:Math.min(3,p.mrIds.length)},()=>withReadSlot(worker))
  const settled=await Promise.allSettled(workers)
  for(const r of settled){
    if(r.status==='rejected'){
      if(r.reason?.kind==='timeout')throw {kind:'timeout',message:'Codebase request timed out'}
      throw unavailable()
    }
  }
  if(rows.size!==p.mrIds.length)throw unavailable()
  return rows
}
export async function readReviewerPage(p:ReviewerPage) {
  if(p.mrIds.length<4 || !await supportsSessions())return undefined
  return readRosterSessions(p)
}
