import type { Runner } from './commands.ts'
import { readCommand } from './exec.ts'
import { codebaseArgs,codebaseData,codebaseFailure,type MRTransport } from './codebase-command.ts'
import { readReviewerPage } from './codebase-rosters.ts'
export * from './codebase-command.ts'

export function codebaseTransport(run:Runner):MRTransport {
  return async command=>{
    const {exitCode,stdout}=await run('bytedcli',codebaseArgs(command))
    if(exitCode===124)throw {kind:'timeout',message:'Codebase request timed out'}
    if(exitCode!==0){
      let raw:unknown
      try{raw=JSON.parse(stdout)}catch{/* Discard unstructured command output. */}
      throw codebaseFailure(raw)
    }
    return codebaseData(stdout)
  }
}
export const codebaseCLI:MRTransport=Object.assign(
  codebaseTransport((command,args)=>readCommand(command,args,{timeoutMs:30_000,maxBytes:8*1024*1024})),
  {reviewerPage:readReviewerPage})
