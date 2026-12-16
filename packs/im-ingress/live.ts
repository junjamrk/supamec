import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { formatRef, parseRef, type Ref } from '../../core/sdk/index.ts'
import { decode, identifier, type Message, type Platform } from './messages.ts'
import { dingTalk } from './stream.ts'

export interface Room { id:string; kind:'dm'|'group'; allowSend?:boolean }
export interface Account { platform:Platform; tenant:string; accountId:string; rooms:Room[] }
export interface NativeClient {
  page?(room:Room, from:number, until:number, cursor?:string): Promise<{messages:Message[],next?:string}>
  watch?(signal:AbortSignal): AsyncIterable<Message>
  commit?(): void
  send(room:Room, text:string, key:string, audience:Ref[]): Promise<string | undefined>
}

export type LiveIO = {
  fetch: typeof globalThis.fetch
  openSocket:(url:string)=>WebSocket
  credential:(name:string)=>string|undefined
  now:()=>number
}

export type NativeSession = Account & {
  io:LiveIO
  token:()=>string
  signal:AbortSignal
  check:()=>void
}

export function requireMatch(ok:unknown): asserts ok {
  if (!ok) throw new Error('Unverified IM response')
}

// Only fixed provider endpoints or validated provider-issued stream URLs are
// accepted. Never pass through provider diagnostics (they may contain tokens).
export async function json(s:NativeSession, url:string, body?:unknown, headers?:Record<string,string>, abort?:AbortSignal) {
  s.check()
  const signal = AbortSignal.any([s.signal,AbortSignal.timeout(s.platform==='wechat'?45_000:12_000), ...(abort?[abort]:[])])
  try {
    const r = await s.io.fetch(url,{method:body===undefined?'GET':'POST',signal,redirect:'error',
      headers:{'Content-Type':'application/json',...headers}, body:body===undefined?undefined:JSON.stringify(body)})
    requireMatch(r.ok && r.body)
    const reader = r.body.getReader()
    const chunks:Uint8Array[] = []
    let n = 0
    while (true) {
      const {value,done} = await reader.read()
      if (done) break
      n += value.byteLength
      if (n > 4*1024*1024) { await reader.cancel(); throw new Error('IM response too large') }
      chunks.push(value)
    }
    s.check()
    // Preserve 64-bit iLink message ids at their original decimal precision.
    return JSON.parse(Buffer.concat(chunks).toString('utf8'),(key:string,value:unknown,ctx?:{source?:string})=>
      key==='message_id' && typeof value==='number' && !Number.isSafeInteger(value) ? ctx?.source : value
    ) as unknown
  } catch { throw new Error('IM provider request failed') }
}

export function verifyPeer(s:Account, room:Room, audience:Ref[], peer?:string) {
  for (const id of audience) {
    const owner = formatRef({platform:s.platform, tenant:s.tenant, kind:'participant',nativeId:JSON.stringify(['installation',s.accountId])})
    if (id === owner) continue
    if (room.kind === 'dm') requireMatch(peer && id === formatRef({platform:s.platform,tenant:s.tenant,kind:'participant',nativeId:peer}))
    else {
      const parsed=parseRef(id)
      requireMatch(parsed.platform===s.platform && parsed.tenant===s.tenant && parsed.kind==='participant')
    }
  }
}

// Both queues are account-wide. Hold the previous offset until SourceRunner
// commits every allowlisted room. Failed pages replay without acknowledging.
function queue(s:NativeSession, fetch:()=> Promise<{messages:Message[]; commit:()=>void}>) {
  let batch:Awaited<ReturnType<typeof fetch>> | undefined
  const covered = new Set<string>()
  return {
    async page(room:Room) {
      batch ??= await fetch()
      const messages = batch.messages.filter(m => m.room === room.id)
      requireMatch(messages.every(m => m.kind===room.kind))
      covered.add(room.id)
      return {messages}
    },
    commit() {
      if (!batch || !s.rooms.every(room=>covered.has(room.id))) return
      s.check()
      batch.commit()
      batch = undefined
      covered.clear()
    },
  }
}

function wechat(s:NativeSession): NativeClient {
  const context = new Map<string,string>()
  let cursor=''
  const call = (method:string,body:Record<string,unknown>) =>
    json(s,'https://ilinkai.weixin.qq.com/ilink/bot/'+method,{...body,base_info:{channel_version:'1.0.0',bot_agent:'SupaMec/1.0.0'}},
      {Authorization:'Bearer '+s.token(),AuthorizationType:'ilink_bot_token','iLink-App-Id':'bot','iLink-App-ClientVersion':'65536',
        'X-WECHAT-UIN':Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64')})
  const ok = z.object({ret:z.literal(0),errcode:z.literal(0).optional()})
  return {
    ...queue(s,async()=>{
      const result = ok.extend({msgs:z.array(z.object({message_type:z.number(),to_user_id:identifier,
        context_token:z.string().optional(),item_list:z.array(z.object({type:z.number()}).passthrough()).optional()}).passthrough()),
        get_updates_buf:z.string().optional()}).parse(await call('getupdates',{get_updates_buf:cursor}))
      const messages:Message[]=[]
      const next = new Map<string,string>()
      for (const item of result.msgs) {
        if (item.message_type!==1) continue
        requireMatch(item.to_user_id===s.accountId)
        if (item.item_list?.length!==1 || item.item_list[0]?.type!==1) continue
        const m = decode({...s,payload:item})
        messages.push(m)
        if (s.rooms.some(room=>room.id===m.room)) next.set(m.room,item.context_token ?? '')
      }
      return {messages,commit(){
        if (result.get_updates_buf) cursor=result.get_updates_buf
        for (const [room,value] of next) context.set(room,value)
      }}
    }),
    async send(room,text,key,audience) {
      const token=context.get(room.id)
      requireMatch(token)
      verifyPeer(s,room,audience,room.id)
      ok.parse(await call('sendmessage',{msg:{from_user_id:'',to_user_id:room.id,client_id:key,
        message_type:2,message_state:2,context_token:token,item_list:[{type:1,text_item:{text}}]}}))
      return undefined
    },
  }
}

export function nativeClient(s:NativeSession): NativeClient {
  switch (s.platform) {
    case 'wechat': return wechat(s)
    case 'dingtalk': return dingTalk(s)
  }
}
