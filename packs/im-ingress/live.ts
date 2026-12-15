import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { formatRef, parseRef, sha256Hex, type Ref } from '../../core/sdk/index.ts'
import { decode, identifier, type Message, type Platform } from './messages.ts'
import { dingTalk } from './stream.ts'

export interface Room { id:string; kind:'dm'|'group'; allowSend?:boolean }
export interface Account { platform:Platform; tenant:string; accountId:string; rooms:Room[] }
export interface NativeClient {
  page?(room:Room, from:number, until:number, cursor?:string): Promise<{messages:Message[],next?:string}>
  watch?(signal:AbortSignal): AsyncIterable<Message>
  commit?(): void
  send(room:Room, text:string, key:string, audience:Ref[]): Promise<string | undefined>
  verify?(room:Room, id:string, textHash:string): Promise<boolean>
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

function slack(s:NativeSession): NativeClient {
  const call = (method:string,query:Record<string,string>={},body?:unknown) =>
    json(s,'https://slack.com/api/'+method+(Object.keys(query).length?'?'+new URLSearchParams(query):''),body,
      {Authorization:'Bearer '+s.token()})
  const ok = z.object({ok:z.literal(true)})
  const scope = async (room:Room) => {
    const auth = ok.extend({team_id:z.literal(s.tenant),bot_id:identifier,user_id:identifier}).parse(await call('auth.test',{},{}))
    ok.extend({bot:z.object({id:z.literal(auth.bot_id),app_id:z.literal(s.accountId),deleted:z.literal(false).optional()})})
      .parse(await call('bots.info',{bot:auth.bot_id}))
    const {channel} = ok.extend({channel:z.object({id:z.literal(room.id),is_im:z.boolean(),user:identifier.optional(),
      is_ext_shared:z.literal(false).optional(), is_org_shared:z.literal(false).optional(), is_archived:z.literal(false).optional(),
      context_team_id:z.literal(s.tenant).optional()})}).parse(await call('conversations.info',{channel:room.id}))
    requireMatch(channel.is_im === (room.kind==='dm') && (!channel.is_im || channel.user))
    return {peer:channel.user,bot:auth.bot_id,user:auth.user_id}
  }
  const row = z.object({ts:identifier,user:identifier.optional(),team:identifier.optional(),bot_id:identifier.optional(),
    subtype:z.string().optional(),text:z.string().optional(),thread_ts:identifier.optional(),edited:z.unknown().optional()})
  const history = async (room:Room, opts:Record<string,string>) => ok.extend({messages:z.array(row),
    has_more:z.boolean().optional(), response_metadata:z.object({next_cursor:z.string().optional()}).optional()})
    .parse(await call('conversations.history',{channel:room.id,inclusive:'true',...opts}))
  return {
    async page(room,from,until,cursor) {
      const {peer,user} = await scope(room)
      const page = await history(room,{oldest:String(from/1000),latest:String(until/1000),limit:'100',...(cursor?{cursor}:{})})
      const messages:Message[] = []
      for (const e of page.messages) {
        if (e.subtype || e.bot_id || e.edited || !e.user || e.user===user || !e.text?.trim()) continue
        requireMatch(!peer || peer===e.user)
        messages.push(decode({...s,payload:{type:'event_callback',team_id:s.tenant,api_app_id:s.accountId,
          event:{...e,type:'message',channel:room.id,channel_type:room.kind==='dm'?'im':'channel'}}}))
      }
      const next = page.response_metadata?.next_cursor || undefined
      requireMatch((!page.has_more || next) && (!next || next!==cursor))
      return {messages,next}
    },
    async send(room,text,key,audience) {
      const auth = await scope(room)
      verifyPeer(s,room,audience,auth.peer)
      const sent = ok.extend({channel:z.literal(room.id),ts:identifier}).parse(await call('chat.postMessage',{},
        {channel:room.id,text,mrkdwn:false,parse:'none',unfurl_links:false,unfurl_media:false}))
      return sent.ts
    },
    async verify(room,id,textHash) {
      const {bot,user} = await scope(room)
      const {messages} = await history(room,{oldest:id,latest:id,limit:'1'})
      const m = messages[0]
      return messages.length===1 && m?.ts===id && m.user===user && m.bot_id===bot && !m.edited &&
        (!m.team || m.team===s.tenant) && typeof m.text==='string' && sha256Hex(m.text)===textHash
    },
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

function telegram(s:NativeSession): NativeClient {
  let offset:number|undefined
  const call = (method:string,body:unknown) => {
    const token = s.token()
    requireMatch(/^\d+:[a-zA-Z0-9_-]+$/.test(token) && token.split(':')[0]===s.accountId)
    return json(s,'https://api.telegram.org/bot'+token+'/'+method,body)
  }
  const ok = z.object({ok:z.literal(true)})
  const verify = async () => ok.extend({result:z.object({is_bot:z.literal(true),id:z.literal(Number(s.accountId))})})
    .parse(await call('getMe',{}))
  return {
    ...queue(s,async()=>{
      await verify()
      const {result} = ok.extend({result:z.array(z.object({update_id:z.number().int().safe().nonnegative(),
        message:z.object({text:z.string().optional(),from:z.object({is_bot:z.boolean()}).passthrough().optional(),
          sender_chat:z.unknown().optional()}).passthrough().optional()}))}).parse(await call('getUpdates',
          {offset,limit:100,timeout:0,allowed_updates:['message']}))
      const messages:Message[]=[]
      let next = offset
      for (const item of result) {
        requireMatch(next===undefined || item.update_id>=next)
        next=item.update_id+1
        if (item.message?.text?.trim() && item.message.from?.is_bot===false && !item.message.sender_chat)
          messages.push(decode({...s,payload:item}))
      }
      return {messages,commit(){offset=next}}
    }),
    async send(room,text,key,audience) {
      await verify()
      const chat = z.object({id:z.literal(Number(room.id)),type:room.kind==='dm'?z.literal('private'):z.enum(['group','supergroup'])})
      requireMatch(/^-?[1-9]\d*$/.test(room.id) && Number.isSafeInteger(Number(room.id)))
      ok.extend({result:chat}).parse(await call('getChat',{chat_id:room.id}))
      verifyPeer(s,room,audience,room.id)
      const {result} = ok.extend({result:z.object({chat,message_id:z.number().int().positive().safe(),text:z.literal(text)})})
        .parse(await call('sendMessage',{chat_id:room.id,text,link_preview_options:{is_disabled:true}}))
      return String(result.message_id)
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
    case 'slack': return slack(s)
    case 'telegram': return telegram(s)
    case 'wechat': return wechat(s)
    case 'dingtalk': return dingTalk(s)
  }
}
