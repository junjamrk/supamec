import { spawn } from 'node:child_process'
import { sanitizeChildEnv } from '../runtime/sandbox.ts'
import { assertReadOnly,type Result,type Runner } from './commands.ts'
import { withReadSlot } from './read-slot.ts'

export function buildExecChildEnv(baseEnv:NodeJS.ProcessEnv=process.env):Record<string,string> {
  return sanitizeChildEnv({
    baseEnv,
    envAllowlist:{BYTEDCLI_NO_AUTO_UPGRADE:'1'},
    runtimeId:'adapters-exec',
  })
}

/** Keep the recorder's process-group cleanup for companion CLIs that inherit the output pipes. */
async function execute(command:string,args:readonly string[],timeoutMs:number,limit:number):Promise<Result> {
  const child=spawn(command,args,{shell:false,detached:true,stdio:['ignore','pipe','pipe'],
    env:buildExecChildEnv(process.env)})
  const stop=()=>{
    if(!child.pid)return
    try {process.kill(-child.pid,'SIGKILL')}catch(e){if((e as NodeJS.ErrnoException).code!=='ESRCH')child.kill('SIGKILL')}
  }
  let size=0,overflow=false,timedOut=false,launchError=''
  const stdout:Buffer[]=[],stderr:Buffer[]=[]
  const collect=(target:Buffer[],data:Buffer)=>{
    if(overflow)return
    size+=data.length
    if(size>limit){overflow=true;stdout.length=0;stderr.length=0;stop();return}
    target.push(data)
  }
  child.stdout.on('data',data=>collect(stdout,data))
  child.stderr.on('data',data=>collect(stderr,data))
  child.on('error',(e:NodeJS.ErrnoException)=>{launchError=e.code ?? 'SPAWN_ERROR'})
  const timer=setTimeout(()=>{timedOut=true;stop()},timeoutMs)
  const code=await new Promise<number|null>(resolve=>child.once('close',resolve))
  clearTimeout(timer)
  if(overflow)return {exitCode:125,stdout:'',stderr:'CLI response too large'}
  return {exitCode:timedOut?124:launchError?127:code??1,stdout:Buffer.concat(stdout).toString(),
    stderr:Buffer.concat(stderr).toString()+(timedOut?'\nCLI timeout':launchError)}
}
export function readCommand(command:string,args:readonly string[],limits:{timeoutMs:number,maxBytes:number}) {
  assertReadOnly(command,args)
  return withReadSlot(()=>execute(command,args,limits.timeoutMs,limits.maxBytes))
}
export const runCommand:Runner=(command,args)=>readCommand(command,args,{timeoutMs:120_000,maxBytes:64*1024*1024})
