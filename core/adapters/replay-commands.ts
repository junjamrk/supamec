import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import { type ExecCommands, type Runner, type Result } from './exec.ts'
import { jsonLine,parseRaw } from '../tools/recorder/raw.ts'

const row=z.object({command:z.string(),args:z.array(z.string()),argvSHA256:z.string().optional(),
  exitCode:z.number().int(),stderr:z.string(),stdout:z.unknown()})

/** Each recording of the same command is consumed once, in recorded order. */
export async function replayCommands(files:readonly string[], commands: ExecCommands):Promise<Runner> {
  const results=new Map<string,{index:number,rows:Result[]}>()
  for(const file of files){
    const input=createReadStream(file,{encoding:'utf8'})
    const lines=createInterface({input,crlfDelay:Infinity})
    try{
      for await(const line of lines){
        if(!line.trim())continue
        const raw=parseRaw(line),parsed=row.safeParse(raw)
        if(!parsed.success || !Object.hasOwn(parsed.data,'stdout'))throw Error('Invalid recorder row')
        const r=parsed.data,key=commands.execCommandDigest(r.command,r.args)
        if(r.argvSHA256!==undefined && r.argvSHA256!==key)throw Error('Recorded command digest mismatch')
        const entry=results.get(key) ?? {index:0,rows:[]}
        entry.rows.push({exitCode:r.exitCode,stderr:r.stderr,stdout:typeof r.stdout==='string'?r.stdout:jsonLine(r.stdout).trimEnd()})
        results.set(key,entry)
      }
    }finally{lines.close();input.destroy()}
  }
  return async(command,args)=>{
    const entry=results.get(commands.execCommandDigest(command,args))
    if(!entry || entry.index>=entry.rows.length)throw Error('Replay has no remaining response for this command')
    return {...entry.rows[entry.index++]!}
  }
}
