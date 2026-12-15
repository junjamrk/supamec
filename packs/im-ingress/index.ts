import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { readJournalSnapshot, formatRef, sha256Hex, type Change, type Ref,
  type ScenarioPack, type UserSessionConnector } from '../../core/sdk/index.ts'
import { decode, envelope, identifier, platforms, type Message, type Platform } from './messages.ts'
import { manualDelivery, type Target } from './delivery.ts'
import { nativeClient, type LiveIO } from './live.ts'

const config = z.object({
  tenant:identifier, accountId:identifier,
  journalPath:z.string().refine(isAbsolute).optional(),
  live:z.object({credentialEnv:z.string().regex(/^MEC_IM_[A-Z0-9_]+$/u)}).strict().optional(),
  rooms:z.array(z.object({id:identifier,kind:z.enum(['dm','group']),allowSend:z.boolean().optional()}).strict()).min(1),
}).strict().refine(c=>Boolean(c.live)!==Boolean(c.journalPath) && (c.live || !c.rooms.some(r=>r.allowSend)),
  'Configure a live installation or a read-only journal')
type Config = z.infer<typeof config>
type Host = {owner:string;liveCliMode:boolean;writeEnabled:boolean;io?:LiveIO}

function roomMap(platform:Platform,cfg:Config) {
  const rooms = new Map<Ref, Target>()
  const {tenant,accountId}=cfg
  for (const room of cfg.rooms) {
    const ref = formatRef({platform,tenant,kind:'conversation',nativeId:JSON.stringify([accountId,room.id])})
    if (rooms.has(ref) || (platform === 'wechat' && room.kind !== 'dm')) throw new Error('Invalid IM room scope')
    rooms.set(ref,{...room,message:id=>formatRef({platform,tenant,kind:'message',nativeId:JSON.stringify([accountId,room.id,id])})})
  }
  return rooms
}

export function createImIngress(platform:Platform, options:unknown, host?:Host): UserSessionConnector & {
  initialSyncMode:'baseline_only'|'backfill'
} {
  const cfg=config.parse(options)
  const {tenant,accountId,live}=cfg
  const rooms=roomMap(platform,cfg)
  const owner=formatRef({platform,tenant,kind:'participant',nativeId:JSON.stringify(['installation',accountId])})
  const io=host?.io ?? {fetch:globalThis.fetch,openSocket:(url:string)=>new WebSocket(url),now:Date.now,
    credential:(name:string)=>process.env[name]}
  if (live && (!host?.liveCliMode || !live.credentialEnv.startsWith('MEC_IM_'+platform.toUpperCase()+'_'))) {
    throw new Error('IM live access requires an authorized host and platform-specific credential reference')
  }
  const abort=new AbortController()
  const credential=()=>{
    const value=live && io.credential(live.credentialEnv)
    if (!value || !/^[!-~]+$/u.test(value)) throw new Error('IM credential unavailable')
    return value
  }
  const fingerprint=live ? sha256Hex(credential()) : ''
  const grantVersion='manual-only:v1:'+sha256Hex(JSON.stringify([platform,tenant,accountId,cfg.rooms,cfg.journalPath,live,fingerprint]))
  const check=()=>{
    if (abort.signal.aborted) throw new Error('IM source revoked')
    if (live && fingerprint!==sha256Hex(credential())) throw new Error('IM credential changed')
  }
  const client=live ? nativeClient({platform,tenant,accountId,rooms:cfg.rooms,io,token:credential,check,signal:abort.signal}) : undefined
  const room=(ref:Ref)=>{
    check()
    const value=rooms.get(ref)
    if (!value) throw new Error('Unknown IM room')
    return value
  }
  function project(stream:Ref,target:Target,m:Message):Change {
    if (target.id!==m.room || target.kind!==m.kind) throw new Error('IM room mismatch')
    const author=formatRef({platform,tenant,kind:'participant',nativeId:m.sender})
    if (author===owner) throw new Error('Invalid IM author')
    return {
      id:target.message(m.id),kind:'message.created',stream,conversationKind:m.kind,isSelf:false,authorKind:'human',author,
      occurredAt:new Date(m.timestamp).toISOString(),
      content:{blocks:[{type:'text',spans:[{type:'text',text:m.text}]}]},
      ...(m.reply ? {replyTo:target.message(m.reply)} : {}), ...(m.thread ? {thread:target.message(m.thread)} : {}),
    }
  }
  const push=!!client?.watch
  return {
    archiveAccess:'private', deliveryMode:push?'push':'poll', pollIntervalMs:platform==='slack' && live ? 60_000 : 10_000,
    initialSyncMode:push?'backfill':'baseline_only', ...(push?{watchResume:'history' as const}:{}),
    ...(live && platform==='slack'?{initialHistoryMs:86400_000}:{}),
    manualDelivery:manualDelivery(rooms,grantVersion,client,host?.owner,host?.writeEnabled===true,check),
    async me() { check(); return {owner,grantVersion} },
    async status() {
      try { check(); return {link:'online'} } catch { return {link:'revoked'} }
    },
    async streams() { check(); return {items:[...rooms.keys()],gaps:[]} },
    async resolve(alias) { check(); return rooms.has(alias) ? alias : null },
    async conversation(ref) { const {id,kind}=room(ref); return {ref,kind,title:id} },
    async probe(ref) { room(ref); return {live:push?'push':'poll',history:push?'none':'snapshot',actions:{}} },
    async *watch(_,signal) {
      check()
      if (!client?.watch) return
      const stop=signal?AbortSignal.any([signal,abort.signal]):abort.signal
      try {
        for await (const item of client.watch(stop)) {
          check()
          const match=[...rooms].find(([,target])=>target.id===item.room)
          if (match) yield project(match[0],match[1],item)
        }
      } catch { if (!stop.aborted) throw new Error('IM stream unavailable') }
    },
    async backfill(stream,from,to,cursor) {
      const target=room(stream)
      const start=Date.parse(from), end=Date.parse(to)
      if (!Number.isFinite(start) || !Number.isFinite(end) || end<start) throw new Error('Invalid IM window')
      const items=new Map<Ref,Change>()
      const add=(m:Message)=>{
        const change=project(stream,target,m)
        const previous=items.get(change.id)
        if (previous && JSON.stringify(previous)!==JSON.stringify(change)) throw new Error('Conflicting IM event')
        items.set(change.id,change)
      }
      let next:string|undefined
      if (cfg.journalPath) {
        const lines=await readJournalSnapshot(cfg.journalPath)
        check()
        for (const [i,line] of lines.entries()) {
          if (!line.trim()) continue
          try {
            const row=envelope.parse(JSON.parse(line))
            if (row.platform!==platform || row.tenant!==tenant || row.accountId!==accountId) throw new Error('IM scope mismatch')
            const m=decode(row)
            if (m.room===target.id) add(m)
          } catch { throw new Error('Invalid or conflicting '+platform+' journal event on line '+(i+1)) }
        }
      } else {
        if (!client?.page) throw new Error('IM history unavailable')
        try {
          const page=await client.page(target,start,end,cursor)
          check()
          next=page.next
          for (const m of page.messages) add(m)
        } catch { throw new Error('IM provider unavailable or inconsistent') }
      }
      return {items:[...items.values()].filter(row=>{
        // Queue-based providers deliver pending records, including delayed ones.
        if (client?.commit) return true
        const ts=Date.parse(row.occurredAt)
        return ts>=start && ts<=end
      }).sort((a,b)=>a.occurredAt.localeCompare(b.occurredAt)),gaps:[],...(next?{next}:{})}
    },
    commitPoll:client?.commit,
    async write() { return {state:live?'denied':'unsupported'} },
    async reconcile() { return {state:'unsupported'} },
    async revoke() { abort.abort() },
  }
}

function entries(options:Readonly<Record<string,unknown>>) {
  const seen=new Set<string>()
  const credentials=new Set<string>()
  return platforms.flatMap(platform=>{
    const value=options[platform]
    const accounts=Array.isArray(value)?value:value===undefined?[]:[value]
    return accounts.map(account=>{
      const cfg=config.parse(account)
      roomMap(platform,cfg)
      const key=JSON.stringify([platform,cfg.tenant,cfg.accountId])
      // Bot queues without a native tenant are exclusive to the physical account.
      const identity=cfg.live && (platform==='telegram' || platform==='wechat') ? JSON.stringify([platform,cfg.accountId]) : key
      if (seen.has(identity) || (cfg.live && credentials.has(cfg.live.credentialEnv))) throw new Error('Duplicate IM installation')
      seen.add(identity)
      if (cfg.live) credentials.add(cfg.live.credentialEnv)
      const id='im-'+platform+(Array.isArray(value)?'-'+sha256Hex(key).slice(0,16):'')
      return {id,displayName:platform,kind:'im' as const,create:()=>createImIngress(platform,cfg),
        runtime:(host:Host)=>createImIngress(platform,cfg,host)}
    })
  })
}

export function createImIngressPack(options:Record<string,unknown>={}, io?:LiveIO): ScenarioPack {
  return {
    id:'im-ingress',displayName:'Private IM accounts',version:'2.0.0',
    connectors:entries(options).map(({runtime,...entry})=>entry),
    createRuntimeConnectors(ctx) {
      if (ctx.enabledInConfig===false) return
      const configured=entries(ctx.connectorConfig??options)
      if (!configured.length) return
      return {connectors:Object.fromEntries(configured.map(e=>[e.id,e.runtime({...ctx,io})]))}
    },
  }
}

export const imIngressPack=createImIngressPack()
