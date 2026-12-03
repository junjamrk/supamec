import { createHash, createHmac, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { chatCLI, chatID, type ChatTransport } from './approval-cli.ts'

const text = z.string().min(1)
const token = z.string().min(1).max(2048)
const principal = z.object({appId:text,identities:z.object({user:z.object({
  available:z.literal(true),openId:text,grantedAt:text,scope:z.string(),
})})})
const paging = z.object({has_more:z.boolean(),page_token:z.string().nullable().optional()})
const rooms = paging.extend({chats:z.array(z.object({
  chat_id:chatID,name:z.string().nullish(),chat_mode:z.enum(['p2p','group','topic']),
  chat_status:z.string().optional(),
})).max(50)})
const messages = paging.extend({messages:z.array(z.object({
  chat_id:chatID,message_id:z.string().regex(/^om_[A-Za-z0-9_-]+$/u),msg_type:text,
  content:z.string().nullish(),create_time:z.string(),message_position:z.string().optional(),
  deleted:z.boolean(),updated:z.boolean().optional(),sender:z.object({id:z.string().optional(),id_type:z.string().optional(),name:z.string().nullish(),
    sender_type:z.string().optional(),is_agent:z.boolean().optional()}).nullish(),
})).max(50)})

export class ChatReadError extends Error {
  readonly status:number
  readonly code:string
  readonly scope?:string
  constructor(status:number,code:string,scope?:string) { super(code); this.status=status; this.code=code; this.scope=scope }
}
const unavailable = () => new ChatReadError(503,'chat_unavailable')
const denied = () => new ChatReadError(403,'account_access_changed')
const digest = (parts:unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
interface Settings { profile:string; tenant:string; owner:string; appId:string; openId:string }
interface Cursor { grant:string; resource:string; page:string; expires:number }

/** Reads a single page on demand under the configured user. No account content is written to the public archive. */
export class AccountChats {
  private config:Settings
  private source:ChatTransport
  private cursors = new Map<string,Cursor>()
  private cursorKey=randomBytes(32)
  private account:string
  constructor(config:Settings, source:ChatTransport=chatCLI(config.profile)) {
    this.config=config
    this.source=source
    this.account=digest([config.profile,config.tenant,config.owner,config.appId,config.openId])
  }
  private async grant() {
    const result=principal.safeParse(await this.source({kind:'status'}))
    if (!result.success) throw denied()
    const {appId,identities:{user}}=result.data
    if (appId!==this.config.appId || user.openId!==this.config.openId) throw denied()
    return digest([this.account,user.grantedAt,...new Set(user.scope.trim().split(/[\s,]+/u).sort())])
  }
  private next(grant:string,resource:string,raw:string|null|undefined,more:boolean,previous:string|undefined) {
    if (!more) return null
    const parsed=token.safeParse(raw)
    if (!parsed.success || parsed.data===previous) throw unavailable()
    // Give the same upstream continuation the same local handle. Clients can detect multi-page loops.
    const key=createHmac('sha256',this.cursorKey).update(JSON.stringify([grant,resource,parsed.data])).digest('base64url')
    this.cursors.delete(key)
    if (this.cursors.size>=1024) this.cursors.delete(this.cursors.keys().next().value!)
    this.cursors.set(key,{grant,resource,page:parsed.data,expires:Date.now()+15*60_000})
    return key
  }
  async read(owner:string,room:string|null,cursor:string|null,session:string|null) {
    if (owner!==this.config.owner) throw denied()
    if (room!==null && !chatID.safeParse(room).success) throw new ChatReadError(400,'invalid_room')
    try {
      const grant=await this.grant(), resource=room ?? 'rooms'
      if ((room!==null || cursor!==null || session!==null) && session!==grant) throw denied()
      const continuation=cursor===null ? undefined : this.cursors.get(cursor)
      if (cursor!==null && (!continuation || continuation.resource!==resource || continuation.grant!==grant ||
          continuation.expires<=Date.now())) throw new ChatReadError(409,'invalid_cursor')
      const page=continuation?.page
      let raw:unknown
      try { raw = await this.source(room===null ? {kind:'rooms',page} : {kind:'history',room,page}) }
      finally { if (await this.grant()!==grant) throw denied() }
      const common={enabled:true,account:this.account,session:grant}
      if (room===null) {
        const result=rooms.parse(raw)
        return {...common,items:result.chats.filter(c=>!c.chat_status || c.chat_status==='normal').map(c=>({
          id:c.chat_id,name:c.name ?? '',kind:c.chat_mode,
        })),next:this.next(grant,resource,result.page_token,result.has_more,page)}
      }
      const result=messages.parse(raw)
      if (result.messages.some(m=>m.chat_id!==room)) throw denied()
      const items=result.messages.filter(m=>!m.deleted).map(m=>{
        const author=m.sender
        const position=Number(m.message_position)
        return {id:m.message_id,room,author:author?.id ?? '',name:author?.name ?? '',
          own:author?.id_type==='open_id' && author.id===this.config.openId,
          role:author?.is_agent?'agent':author?.sender_type==='app'?'bot':'human',kind:m.msg_type,
          text:m.msg_type==='text' ? m.content ?? '' : null,edited:m.updated===true,
          position:Number.isSafeInteger(position) && position>0 ? position:null,displayTime:m.create_time}
      })
      return {...common,room,items,withdrawn:result.messages.filter(m=>m.deleted).map(m=>m.message_id),
        next:this.next(grant,resource,result.page_token,result.has_more,page)}
    } catch (error) {
      if (error instanceof ChatReadError) throw error
      const issue=z.object({kind:z.string(),scope:z.string().optional()}).safeParse(error)
      if (issue.success && issue.data.kind==='auth_missing_scope') throw new ChatReadError(403,'chat_access_required',issue.data.scope)
      if (issue.success && issue.data.kind==='not_found') throw new ChatReadError(404,'chat_unavailable')
      throw unavailable()
    }
  }
}
