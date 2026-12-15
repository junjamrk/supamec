import { z } from 'zod'
import { json, requireMatch, verifyPeer, type NativeClient, type NativeSession } from './live.ts'
import { decode, identifier } from './messages.ts'

const topic = '/v1.0/im/bot/messages/get'
const frame = z.object({type:z.enum(['SYSTEM','CALLBACK']),
  headers:z.object({messageId:identifier,topic:identifier}),data:z.string()})
const callback = z.object({robotCode:identifier,chatbotCorpId:identifier,msgtype:identifier,
  sessionWebhook:z.string().optional(),sessionWebhookExpiredTime:z.number().int().optional()}).passthrough()

// Yield a frame before acknowledging it. The SourceRunner advances this
// iterator only after its transaction has durably ingested the previous item.
async function* frames(s:NativeSession, abort:AbortSignal) {
  const opened = await json(s,'https://api.dingtalk.com/v1.0/gateway/connections/open',{
    clientId:s.accountId,clientSecret:s.token(),subscriptions:[{type:'CALLBACK',topic}],ua:'SupaMec/1.0.0',
  },undefined,abort)
  const {endpoint,ticket} = z.object({endpoint:z.string(),ticket:z.string().min(1)}).parse(opened)
  const url = new URL(endpoint)
  requireMatch(url.protocol==='wss:' && url.hostname.endsWith('.dingtalk.com') &&
    !url.port && !url.username && !url.password && !url.search && !url.hash)
  url.searchParams.set('ticket',ticket)
  abort.throwIfAborted()
  const ws = s.io.openSocket(url.toString())
  const queue:string[]=[]
  let wake:(()=>void)|undefined
  let closed=false
  const stop=()=>{closed=true; wake?.(); ws.close()}
  ws.onclose=()=>{closed=true; wake?.()}
  ws.onerror=stop
  ws.onmessage=e=>{
    if (typeof e.data!=='string' || e.data.length > 256*1024 || queue.length>=128) return stop()
    queue.push(e.data)
    wake?.()
  }
  abort.addEventListener('abort',stop,{once:true})
  try {
    while (!closed && !abort.aborted) {
      if (!queue.length) {
        const timeout=setTimeout(stop,120_000)
        await new Promise<void>(resolve=>{wake=resolve})
        clearTimeout(timeout)
        wake=undefined
        continue
      }
      s.check()
      const item = frame.parse(JSON.parse(queue.shift()!))
      if (item.type==='CALLBACK') {
        requireMatch(item.headers.topic===topic)
        yield callback.parse(JSON.parse(item.data))
      }
      if (abort.aborted) return
      s.check()
      ws.send(JSON.stringify({code:200,message:'OK',headers:{messageId:item.headers.messageId,contentType:'application/json'},
        data:item.type==='SYSTEM'?item.data:JSON.stringify({response:'OK'})}))
      if (item.type==='SYSTEM' && item.headers.topic==='disconnect') return
    }
  } finally {
    abort.removeEventListener('abort',stop)
    ws.close()
  }
}

export function dingTalk(s:NativeSession): NativeClient {
  const sessions=new Map<string,{url:string; expires:number; peer:string}>()
  return {
    async *watch(abort) {
      try {
        for await (const data of frames(s,abort)) {
          requireMatch(data.robotCode===s.accountId && data.chatbotCorpId===s.tenant)
          if (data.msgtype!=='text') continue
          const m=decode({...s,payload:data})
          const room=s.rooms.find(r=>r.id===m.room)
          if (!room) continue
          requireMatch(room.kind===m.kind)
          sessions.delete(room.id)
          if (room.allowSend && data.sessionWebhook && data.sessionWebhookExpiredTime) {
            const url=new URL(data.sessionWebhook)
            requireMatch(url.origin==='https://oapi.dingtalk.com' && url.pathname==='/robot/sendBySession' &&
              !url.username && !url.password && !url.hash)
            sessions.set(room.id,{url:url.href,expires:data.sessionWebhookExpiredTime,peer:m.sender})
          }
          yield m
        }
      } finally { sessions.clear() }
    },
    async send(room,text,key,audience) {
      const session=sessions.get(room.id)
      requireMatch(session && session.expires>s.io.now())
      verifyPeer(s,room,audience,session.peer)
      z.object({errcode:z.literal(0)}).parse(await json(s,session.url,{msgtype:'text',text:{content:text}}))
      return undefined
    },
  }
}
