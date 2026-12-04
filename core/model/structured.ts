import { createHash,randomUUID } from 'node:crypto'
import { readFileSync,mkdirSync,writeFileSync,linkSync,unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { ModelPort, ModelRequest } from '../ports.ts'

export const approvedModel=z.object({
  endpoint:z.string().url().refine(value=>{
    const u=new URL(value)
    return !u.username && !u.password && !u.search && !u.hash &&
      (u.protocol==='https:' || u.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname))
  },'Use an HTTPS or local model endpoint'),
  model:z.string().trim().min(1),firstParty:z.boolean(),tokenEnv:z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
}).strict()

export class ModelFailure extends Error {
  readonly kind:'route'|'transport'|'invalid_output'|'missing_record'|'refused'
  constructor(kind:ModelFailure['kind']) {super('Structured model: '+kind);this.kind=kind}
}
function schemaOf<T>(req:ModelRequest<T>){
  if(!/^[a-zA-Z0-9_-]{1,64}$/.test(req.schemaName) || !req.promptVersion.trim() || !req.instructions.trim() ||
    !['classify','knowledge','chief','draft','rule'].includes(req.purpose) || !['normal','unknown','l4'].includes(req.sensitivity))throw new ModelFailure('route')
  return zodToJsonSchema(req.output,{$refStrategy:'none',target:'jsonSchema7'})
}
export function modelRecordKey<T>(model:string,req:ModelRequest<T>) {
  return createHash('sha256').update(JSON.stringify([model,req.purpose,req.promptVersion,req.sensitivity,
    req.instructions,req.context,req.schemaName,schemaOf(req)])).digest('hex')
}
export class RecordedModel implements ModelPort {
  readonly model:string
  private records:ReadonlyMap<string,unknown>|string
  constructor(model:string,records:ReadonlyMap<string,unknown>|string){this.model=model;this.records=records}
  async generate<T>(req:ModelRequest<T>):Promise<T> {
    const key=modelRecordKey(this.model,req)
    let raw:unknown
    if(typeof this.records==='string'){
      try {raw=JSON.parse(readFileSync(join(this.records,key+'.json'),'utf8'))}
      catch(error){throw new ModelFailure((error as NodeJS.ErrnoException).code==='ENOENT'?'missing_record':'invalid_output')}
    } else {
      if(!this.records.has(key))throw new ModelFailure('missing_record')
      raw=this.records.get(key)
    }
    const value=req.output.safeParse(raw)
    if(!value.success)throw new ModelFailure('invalid_output')
    return value.data
  }
}
// Recording is explicit. Files contain the validated response, never the input conversation or credential.
export function recordingModel(source:ModelPort,directory:string):ModelPort {
  const replay=new RecordedModel(source.model,directory)
  return {model:source.model,async generate<T>(req:ModelRequest<T>) {
    try{return await replay.generate(req)}catch(e){if(!(e instanceof ModelFailure) || e.kind!=='missing_record')throw e}
    const value=req.output.parse(await source.generate(req))
    mkdirSync(directory,{recursive:true,mode:0o700})
    const dest=join(directory,modelRecordKey(source.model,req)+'.json'),tmp=dest+'.'+randomUUID()
    try{
      writeFileSync(tmp,JSON.stringify(value),{flag:'wx',mode:0o600})
      try{linkSync(tmp,dest)}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e}
    }finally{try{unlinkSync(tmp)}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}}
    return replay.generate(req)
  }}
}
const completion=z.object({choices:z.array(z.object({message:z.object({content:z.string().nullable(),refusal:z.string().nullable().optional()}),finish_reason:z.literal('stop').optional()})).length(1)})
export class HttpModel implements ModelPort {
  readonly model:string
  private config:z.infer<typeof approvedModel>
  private transport:typeof fetch
  private sleep:(ms:number)=>Promise<unknown>
  constructor(config:z.infer<typeof approvedModel>,transport:typeof fetch=fetch,sleep:(ms:number)=>Promise<unknown>=delay) {
    this.config=approvedModel.parse(config);this.model=this.config.model;this.transport=transport;this.sleep=sleep
  }
  async generate<T>(req:ModelRequest<T>):Promise<T> {
    if(!this.config.firstParty && req.sensitivity!=='normal')throw new ModelFailure('route')
    const token=this.config.tokenEnv && process.env[this.config.tokenEnv]
    if(this.config.tokenEnv && !token)throw new ModelFailure('route')
    const schema=schemaOf(req)
    const messages=[{role:'system',content:req.instructions},{role:'user',content:req.context}]
    let transient=0
    for(let repair=0;repair<2;repair++) {
      const body=JSON.stringify({model:this.model,messages,response_format:{type:'json_schema',json_schema:{name:req.schemaName,strict:true,schema}}})
      let payload:unknown
      for(;;) {
        let response:Response|undefined,retry=false
        try {
          response=await this.transport(this.config.endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(30_000),
            headers:{'content-type':'application/json',...(token && {authorization:'Bearer '+token})},body})
          if(response.status>=500 && response.status<=599){await response.body?.cancel();retry=true}
          else if(!response.ok){await response.body?.cancel();throw new ModelFailure('transport')}
          else payload=await response.json()
        } catch(error) {
          if(error instanceof ModelFailure)throw error
          if(error instanceof SyntaxError && response?.ok)break
          if(!(error instanceof Error && ['TimeoutError','AbortError'].includes(error.name)))throw new ModelFailure('transport')
          retry=true
        }
        if(!retry)break
        if(transient===2)throw new ModelFailure('transport')
        await this.sleep([2000,8000][transient++]!)
      }
      const envelope=completion.safeParse(payload)
      if(envelope.success) {
        const {content,refusal}=envelope.data.choices[0]!.message
        if(refusal)throw new ModelFailure('refused')
        try {
          const value=req.output.safeParse(JSON.parse(content ?? ''))
          if(value.success)return value.data
        } catch { /* Retry once using the same schema. */ }
      }
      messages.push({role:'user',content:'Return one JSON object matching the supplied schema and no surrounding text.'})
    }
    throw new ModelFailure('invalid_output')
  }
}
