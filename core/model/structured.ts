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
  wireApi:z.enum(['chat','responses']).optional(),
  headers:z.record(z.string().min(1),z.string()).optional(),
}).strict()

const MIN_RETRY_AFTER_MS=250
const MAX_RETRY_AFTER_MS=60_000
const DEFAULT_BACKOFF_MS=[2000,8000] as const

export function retryAfterDelayMs(header:string|null,attempt:number,nowMs=Date.now()):number {
  const fallback=DEFAULT_BACKOFF_MS[Math.min(attempt,DEFAULT_BACKOFF_MS.length-1)]!
  if(!header)return fallback
  const trimmed=header.trim()
  if(!trimmed)return fallback
  if(/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const ms=Math.round(Number(trimmed)*1000)
    if(Number.isFinite(ms))return Math.max(MIN_RETRY_AFTER_MS,Math.min(MAX_RETRY_AFTER_MS,ms))
  }
  const dateMs=Date.parse(trimmed)
  if(Number.isFinite(dateMs)) {
    return Math.max(MIN_RETRY_AFTER_MS,Math.min(MAX_RETRY_AFTER_MS,dateMs-nowMs))
  }
  return fallback
}

/** Aggregates SSE `/v1/responses` streams into one JSON response when a gateway streams non-streaming calls. */
export async function aggregateSseResponsesBody(response:Response):Promise<unknown> {
  const contentType=(response.headers.get('content-type') ?? '').toLowerCase()
  if(!contentType.includes('text/event-stream'))return response.json()
  const text=await response.text()
  let responseId='resp_sse_agg'
  let model='unknown'
  let outputText=''
  let completed:Record<string,unknown>|null=null
  let usage:Record<string,unknown>={input_tokens:0,output_tokens:0,total_tokens:0}
  for(const rawLine of text.split(/\r?\n/)) {
    const line=rawLine.trim()
    if(!line.startsWith('data:'))continue
    const payload=line.slice(5).trim()
    if(!payload || payload==='[DONE]')continue
    try {
      const evt=JSON.parse(payload) as Record<string,unknown>
      const type=String(evt.type ?? '')
      const resp=evt.response as Record<string,unknown>|undefined
      if(resp && typeof resp.id==='string')responseId=resp.id
      if(resp && typeof resp.model==='string')model=resp.model
      if(resp && resp.usage && typeof resp.usage==='object')usage=resp.usage as Record<string,unknown>
      if(type==='response.output_text.delta' && typeof evt.delta==='string')outputText+=evt.delta
      else if(type==='response.completed' && resp && Array.isArray(resp.output))completed=resp
    } catch { /* ignore malformed SSE comments/chunks */ }
  }
  return completed ?? {
    id:responseId,object:'response',model,status:'completed',
    output:[{type:'message',role:'assistant',content:[{type:'output_text',text:outputText}]}],
    usage,
  }
}

export function extractJsonText(raw:string):string {
  const trimmed=raw.trim()
  const fenced=/^```(?:json)?\s*([\s\S]*?)```$/i.exec(trimmed)
  return fenced?.[1] ? fenced[1].trim() : trimmed
}

function readResponsesOutput(payload:unknown):{content:string|null,refusal?:string|null}|null {
  if(!payload || typeof payload!=='object')return null
  const record=payload as Record<string,unknown>
  if(typeof record.output_text==='string')return {content:record.output_text}
  if(!Array.isArray(record.output))return null
  const parts:string[]=[]
  for(const item of record.output) {
    if(!item || typeof item!=='object')continue
    const entry=item as Record<string,unknown>
    if(entry.type!=='message' || !Array.isArray(entry.content))continue
    for(const block of entry.content) {
      if(!block || typeof block!=='object')continue
      const b=block as Record<string,unknown>
      if(b.type==='refusal' && typeof b.refusal==='string')return {content:null,refusal:b.refusal}
      if((b.type==='output_text' || b.type==='text') && typeof b.text==='string')parts.push(b.text)
    }
  }
  return parts.length ? {content:parts.join('')} : null
}

export class ModelFailure extends Error {
  readonly kind:'route'|'transport'|'invalid_output'|'missing_record'|'refused'
  constructor(kind:ModelFailure['kind']) {super('Structured model: '+kind);this.kind=kind}
}
function toStrictOpenAiSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(toStrictOpenAiSchema)
  if (!node || typeof node !== 'object') return node
  const obj = node as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (k === '$schema') continue
    out[k] = toStrictOpenAiSchema(v)
  }
  if (out.type === 'object' && out.properties && typeof out.properties === 'object' && !Array.isArray(out.properties)) {
    const props = out.properties as Record<string, unknown>
    const existingReq = new Set(Array.isArray(out.required) ? out.required.map(String) : [])
    const allKeys = Object.keys(props)
    const nextProps: Record<string, unknown> = {}
    for (const key of allKeys) {
      const prop = props[key]
      if (!existingReq.has(key) && prop && typeof prop === 'object' && !Array.isArray(prop)) {
        const p = prop as Record<string, unknown>
        const alreadyNull = p.type === 'null'
          || (Array.isArray(p.type) && p.type.includes('null'))
          || (Array.isArray(p.anyOf) && p.anyOf.some(x => x && typeof x === 'object' && (x as Record<string, unknown>).type === 'null'))
        nextProps[key] = alreadyNull ? p : { anyOf: [p, { type: 'null' }] }
      } else {
        nextProps[key] = prop
      }
    }
    out.properties = nextProps
    out.required = allKeys
    out.additionalProperties = false
  }
  return out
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
  private tokenProvider?:()=>string|undefined
  constructor(config:z.infer<typeof approvedModel>,transport:typeof fetch=fetch,sleep:(ms:number)=>Promise<unknown>=delay,tokenProvider?:()=>string|undefined) {
    this.config=approvedModel.parse(config);this.model=this.config.model;this.transport=transport;this.sleep=sleep;this.tokenProvider=tokenProvider
  }
  async generate<T>(req:ModelRequest<T>):Promise<T> {
    if(!this.config.firstParty && req.sensitivity!=='normal')throw new ModelFailure('route')
    const token=this.tokenProvider?.() ?? (this.config.tokenEnv ? process.env[this.config.tokenEnv] : undefined)
    if(this.config.tokenEnv && !token)throw new ModelFailure('route')
    const schema=schemaOf(req)
    const wireApi=this.config.wireApi ?? (/\/responses\/?$/i.test(this.config.endpoint)?'responses':'chat')
    const wireSchema=wireApi==='responses' ? toStrictOpenAiSchema(schema) : schema
    const messages:{role:'system'|'user',content:string}[]=[{role:'system',content:req.instructions},{role:'user',content:req.context}]
    let transient=0
    for(let repair=0;repair<2;repair++) {
      const body=wireApi==='responses'
        ? JSON.stringify({
            model:this.model,
            instructions:req.instructions,
            input:messages.filter(m=>m.role==='user').map(m=>({role:'user',content:[{type:'input_text',text:m.content}]})),
            text:{format:{type:'json_schema',name:req.schemaName,strict:true,schema:wireSchema}},
          })
        : JSON.stringify({model:this.model,messages,response_format:{type:'json_schema',json_schema:{name:req.schemaName,strict:true,schema}}})
      let payload:unknown
      for(;;) {
        let response:Response|undefined,retry=false,waitMs:number|undefined
        try {
          response=await this.transport(this.config.endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(45_000),
            headers:{'content-type':'application/json',...(this.config.headers ?? {}),...(token && {authorization:'Bearer '+token})},body})
          if(response.status===429 || (response.status>=500 && response.status<=599)){
            waitMs=retryAfterDelayMs(response.status===429 ? response.headers.get('retry-after') : null,transient)
            await response.body?.cancel();retry=true
          }
          else if(!response.ok){await response.body?.cancel();throw new ModelFailure('transport')}
          else payload=wireApi==='responses' ? await aggregateSseResponsesBody(response) : await response.json()
        } catch(error) {
          if(error instanceof ModelFailure)throw error
          if(error instanceof SyntaxError && response?.ok)break
          if(!(error instanceof Error && ['TimeoutError','AbortError'].includes(error.name)))throw new ModelFailure('transport')
          retry=true
        }
        if(!retry)break
        if(transient===2)throw new ModelFailure('transport')
        const ms=waitMs ?? DEFAULT_BACKOFF_MS[transient]!
        transient++
        await this.sleep(ms)
      }
      const extracted=wireApi==='responses'
        ? readResponsesOutput(payload)
        : (()=>{const e=completion.safeParse(payload);return e.success?e.data.choices[0]!.message:null})()
      if(extracted) {
        if(extracted.refusal)throw new ModelFailure('refused')
        try {
          const value=req.output.safeParse(JSON.parse(extractJsonText(extracted.content ?? '')))
          if(value.success)return value.data
        } catch { /* Retry once using the same schema. */ }
      }
      messages.push({role:'user',content:'Return one JSON object matching the supplied schema and no surrounding text.'})
    }
    throw new ModelFailure('invalid_output')
  }
}
