import { closeSync,existsSync,linkSync,mkdtempSync,openSync,readFileSync,rmSync,writeFileSync } from 'node:fs'
import { basename,dirname,join,resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { SystemClock } from '../../clock.ts'
import { codebaseTransport,repositoryPath,type MRQuery } from '../../adapters/codebase-cli.ts'
import { codebaseSource } from '../../adapters/codebase-source.ts'
import { sourceEntry,installSources } from '../../adapters/personal-source.ts'
import type { Runner } from '../../adapters/commands.ts'
import { readCommand } from '../../adapters/exec.ts'
import { replayCommands } from '../../adapters/replay-commands.ts'
import { recordedResponse } from './recorded-response.ts'
import { jsonLine } from './raw.ts'

const text=z.string().trim().min(1)
const config=z.object({owner:text,capabilities:z.array(sourceEntry)})
type Scope={project:string,repo:string,query:MRQuery}
const live:Runner=(command,args)=>readCommand(command,args,{timeoutMs:30_000,maxBytes:8*1024*1024})

/** Exercise the installed contract in an explicit project. Print aggregate counts only. */
async function discover(input:unknown,scope:Scope,run:Runner) {
  const c=config.parse(input),entries=c.capabilities.filter(s=>s.name==='codebase-mr')
  const [source]=installSources(entries,[codebaseSource(codebaseTransport(run))],c.owner,new SystemClock())
  const prefix=repositoryPath.parse(scope.repo)+'!'
  if(!source?.enabled || !source.bindings.some(b=>b.project===scope.project && b.query===scope.query && b.nativeIdPrefix===prefix))
    throw Error('Requested Codebase scope is not enabled')
  const keys=await source.capability.discoverKeys!(scope.query,{owner:c.owner,project:scope.project,nativeIdPrefix:prefix})
  return {matched:keys.length}
}
export async function codebaseRecording(mode:'record'|'replay',file:string,input:unknown,scope:Scope,read:Runner=live) {
  if(mode==='replay')return discover(input,scope,await replayCommands([file]))
  if(mode!=='record' || existsSync(file))throw Error('Expected a new recording file')
  const dir=mkdtempSync(join(dirname(file),'.mr-recording-'))
  const temp=join(dir,basename(file))
  try{
    const fd=openSync(temp,'wx',0o600)
    try{
      const result=await discover(input,scope,async(command,args)=>{
        const at=new Date().toISOString(),r=await read(command,args)
        writeFileSync(fd,jsonLine(recordedResponse('codebase',command,args,at,r,true)))
        return r
      })
      linkSync(temp,file)
      return result
    }finally{closeSync(fd)}
  }finally{rmSync(dir,{recursive:true,force:true})}
}
async function main(args:string[]) {
  const mode=z.enum(['record','replay']).parse(args[0])
  const {values}=parseArgs({args:args.slice(1),options:{config:{type:'string'},file:{type:'string'},project:{type:'string'},repo:{type:'string'},query:{type:'string'}}})
  const scope={project:text.parse(values.project),repo:repositoryPath.parse(values.repo),query:z.enum(['review','authored']).parse(values.query)}
  const input=JSON.parse(readFileSync(text.parse(values.config),'utf8'))
  console.log(JSON.stringify(await codebaseRecording(mode,resolve(text.parse(values.file)),input,scope)))
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  process.umask(0o077)
  main(process.argv.slice(2)).catch(()=>{console.error('Codebase recording or replay failed. Check the selected scope and recording.');process.exitCode=1})
}
