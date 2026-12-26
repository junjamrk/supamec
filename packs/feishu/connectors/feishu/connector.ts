import { createHash,randomUUID } from 'node:crypto'
import type { Lark } from './transport.ts'
import { z } from 'zod'
import {
  type Change,
  type Conversation,
  isSqliteDatabaseLike,
  type Link,
  matchesSourceMessage,
  type Page,
  parseRef,
  type Participant,
  type Probe,
  type Ref,
  type UserSessionConnector,
  WatchCursorExpired,
} from '../../../../core/sdk/index.ts'
import { feishuRef, normalizeFeishuLive, normalizeFeishuRow } from './normalize.ts'
import { PositionHistory, type PositionHistoryPersistence } from './history.ts'

const id = z.string().regex(/^[1-9]\d*$/u)
export const feedConfig = z.object({
  account: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/u), region: z.enum(['feishu', 'lark']),
  userId: id, roomIds: z.union([z.literal('all'),z.array(id).nonempty().refine(ids => new Set(ids).size === ids.length)]),
})
type Settings = z.infer<typeof feedConfig>
export type FeedClient = Pick<Lark, 'me' | 'chats' | 'history' | 'messages' | 'listen'> & {
  members?(chatId: string): Promise<readonly string[]>
  close?(): void
}
export type FeedLease = (identity: string) => () => void
const noAccess: Probe = { live:'none', history:'none', actions:{} }

export class FeishuReadConnector implements UserSessionConnector {
  readonly archiveAccess = 'private' as const
  readonly watchResume = 'history' as const
  readonly initialHistoryMs = 90 * 86_400_000
  private client: FeedClient
  private config: Settings
  private context: { tenant:string, ownerId:string, botIds:ReadonlySet<string> }
  private grant: string
  private generation = 0
  private verified = false
  private people = new Map<Ref,Participant>()
  private groupRoster = new Map<string, Set<Ref>>()
  private directory = new Map<string,Conversation>()
  private directoryPages = new Map<string,{refs:Ref[],start:number,grant:string}>()
  private pageSize:number
  private revoked = false
  private listening?: AbortController
  private history: PositionHistory
  private lease: FeedLease
  private rooms: Set<string> | null
  constructor(
    tenant: string,
    settings: Settings,
    client: FeedClient,
    lease: FeedLease,
    botIds: readonly string[] = [],
    pageSize = 100,
    persistence?: PositionHistoryPersistence | unknown,
  ) {
    this.config = feedConfig.strict().parse(settings)
    this.rooms = settings.roomIds === 'all' ? null : new Set(settings.roomIds)
    this.context = { tenant, ownerId:settings.userId, botIds:new Set(botIds) }
    this.client = client
    this.lease = lease
    const resolvedPersistence: PositionHistoryPersistence | undefined =
      isSqliteDatabaseLike(persistence)
        ? { db: persistence, connectorId: `feishu:${tenant}:${settings.userId}` }
        : (persistence as PositionHistoryPersistence | undefined)
    this.history = new PositionHistory(client, this.context, pageSize, 5, resolvedPersistence)
    this.pageSize = pageSize
    this.grant = createHash('sha256').update(JSON.stringify([tenant,settings.region,settings.account,settings.userId,this.rooms ? [...this.rooms].sort() : 'all'])).digest('hex')
  }
  async me() {
    if (this.revoked) throw new Error('Source access revoked')
    try {
      const user = await this.client.me()
      if (this.revoked || !user.hasLogin || user.account !== this.config.account ||
          user.region !== this.config.region || user.userId !== this.config.userId) throw Error('Unexpected account')
      this.verified = true
      return {owner:feishuRef(this.context,'participant',user.userId), grantVersion:this.grant+'/'+this.generation}
    } catch {
      if (this.verified) {
        this.generation++
        this.history.clear()
        this.people.clear()
        this.directory.clear()
        this.directoryPages.clear()
        this.verified = false
      }
      throw Error('Feishu account unavailable')
    }
  }
  async status(): Promise<{link: Link}> {
    if (this.revoked) return { link:'revoked' }
    try { await this.me(); return { link:'online' } } catch { return { link:'offline' } }
  }
  private includes(value:string) { return id.safeParse(value).success && (this.rooms===null || this.rooms.has(value)) }
  private room(ref:Ref) {
    const parts = parseRef(ref)
    return parts.kind === 'conversation' && parts.platform === 'feishu' && parts.tenant === this.context.tenant &&
      this.includes(parts.nativeId) && ref === feishuRef(this.context,'conversation',parts.nativeId) ? parts.nativeId : null
  }
  private directoryPage(refs:Ref[],start:number,grant:string):Page<Ref> {
    const items=refs.slice(start,start+this.pageSize)
    if (start+items.length>=refs.length) return {items,gaps:[]}
    const next=randomUUID()
    if (this.directoryPages.size>=256) this.directoryPages.delete(this.directoryPages.keys().next().value!)
    this.directoryPages.set(next,{refs,start:start+items.length,grant})
    return {items,next,gaps:[]}
  }
  async streams(cursor?:string) {
    const member = await this.me()
    if (cursor!==undefined) {
      const page=this.directoryPages.get(cursor)
      if (!page || page.grant!==member.grantVersion) throw Error('Invalid directory continuation')
      return this.directoryPage(page.refs,page.start,page.grant)
    }
    // SDK directories have a limit. A valid configured room outside this listing can still supply history.
    let limit=Math.max(100,this.rooms?.size ?? 0)
    const known = new Map<string,Conversation>()
    for (;;) {
      let chats
      try { chats=await this.client.chats({limit}) } catch {
        if (!this.rooms) throw Error('Feishu directory unavailable')
        break
      }
      if ((await this.me()).grantVersion !== member.grantVersion) throw Error('Source account changed')
      for (const chat of chats) {
        if (this.includes(chat.chatId) && [1,2].includes(chat.type)) {
          known.set(chat.chatId,{ref:feishuRef(this.context,'conversation',chat.chatId),
            kind:chat.type===1?'dm':'group',title:chat.name?.trim() || chat.chatId})
        }
      }
      if (chats.length<limit || (this.rooms && known.size===this.rooms.size)) break
      if (limit>=100_000) throw Error('Feishu directory coverage is incomplete')
      limit=Math.min(100_000,limit*2)
    }
    this.directory=known
    const refs=[...(this.rooms ?? known.keys())].map(value=>feishuRef(this.context,'conversation',value))
    return this.directoryPage(refs,0,member.grantVersion)
  }
  private rememberAuthor(change: Change) {
    if (change.authorKind === 'human') {
      const roomId = this.room(change.stream)
      if (roomId) {
        let roster = this.groupRoster.get(roomId)
        if (!roster) { roster = new Set(); this.groupRoster.set(roomId, roster) }
        roster.add(change.author)
      }
    }
    const raw=change.raw
    if (!raw || typeof raw!=='object' || !('sender_name' in raw) || typeof raw.sender_name!=='string') return
    const displayName=raw.sender_name.trim()
    if (displayName) this.people.set(change.author,{ref:change.author,displayName,kind:change.authorKind})
  }
  async participant(ref:Ref) { return this.people.get(ref) ?? null }
  async conversation(ref:Ref) {
    const room=this.room(ref)
    return room ? this.directory.get(room) ?? null : null
  }
  async resolve(ref:Ref) { return this.room(ref) ? ref : null }
  async probe(ref:Ref, options?: { audience: boolean }): Promise<Probe> {
    const room = this.room(ref)
    if (!room) return noAccess
    try {
      const member = await this.me()
      const tail = await this.client.history(room,{count:1})
      if (!tail.length || tail.length !== 1 || tail[0]!.chat_id !== room) return noAccess
      if ((await this.me()).grantVersion !== member.grantVersion) return noAccess
      const conv = this.directory.get(room)
      let groupMembers: Ref[] | undefined
      if (options?.audience && conv?.kind === 'group' && this.client.members) {
        try {
          // E5 Safety: fail closed (omit groupMembers) if live roster API fails or returns empty.
          const fetched = await this.client.members(room)
          if (fetched.length > 0) {
            const roster = new Set<Ref>([member.owner, ...fetched.map(uid => feishuRef(this.context, 'participant', uid))])
            if (roster.size >= 2) {
              groupMembers = [...roster].sort()
              this.directory.set(room, { ...conv, members: groupMembers })
            }
          }
        } catch { /* Fail closed: never expose partial observed speakers as full groupMembers. */ }
      }
      return { live:'push', history:'range', actions:{}, ...(groupMembers ? { groupMembers } : {}) }
    } catch { return noAccess }
  }
  async backfill(ref:Ref, from:string, to:string, page?:string) {
    const room = this.room(ref)
    if (!room) throw new Error('Unconfigured Feishu room')
    const member = await this.me()
    const result = await this.history.read(room,from,to,member.grantVersion,page)
    if ((await this.me()).grantVersion !== member.grantVersion) throw new WatchCursorExpired()
    for (const item of result.items) this.rememberAuthor(item)
    return result
  }
  async *watch(_cursor?:string, signal?:AbortSignal): AsyncGenerator<Change> {
    if (this.listening) throw new Error('Feishu listener already owned')
    const controller = new AbortController()
    this.listening = controller
    const stop = () => controller.abort()
    signal?.addEventListener('abort',stop,{once:true})
    let release: (() => void) | undefined
    try {
      if (signal?.aborted) return
      const member = await this.me()
      if (controller.signal.aborted) return
      release = this.lease(this.config.region + '/' + this.config.userId)
      const events = this.client.listen({signal:controller.signal})
      const includes = (value:string) => this.includes(value)
      async function* selected() {
        for await (const item of events) {
          if (controller.signal.aborted) return
          if (includes(item.chatId)) yield item
        }
      }
      for await (const change of normalizeFeishuLive(selected(), this.client, this.context, true)) {
        if (controller.signal.aborted) return
        if ((await this.me()).grantVersion !== member.grantVersion) throw new WatchCursorExpired('Feishu account changed')
        if (controller.signal.aborted) return
        this.rememberAuthor(change)
        yield change
      }
    } finally {
      controller.abort()
      signal?.removeEventListener('abort',stop)
      this.listening = undefined
      release?.()
    }
  }
  async historyHead(stream:Ref,sessionOwner:Ref,grantVersion:string) {
    const room=this.room(stream),member=await this.me()
    if(!room || member.owner!==sessionOwner || member.grantVersion!==grantVersion)return null
    const tail=await this.client.history(room,{count:1}),actual=await this.me()
    const head=tail[0]
    return actual.owner===sessionOwner && actual.grantVersion===grantVersion && tail.length===1 && head?.chat_id===room &&
      Number.isSafeInteger(head.position) && head.position>0 ? head.position:null
  }
  /** 按位置问队尾：取最后一位，核对就是这一条，读完再确认位置没动。不碰续读游标。 */
  async confirmHead(stream:Ref,row:Change,_to:string,sessionOwner:Ref,grantVersion:string) {
    const room=this.room(stream)
    if(!room || row.stream!==stream || row.kind!=='message.created')return false
    const head=await this.historyHead(stream,sessionOwner,grantVersion)
    if(head===null)return false
    const page=await this.client.history(room,{start:head,count:1}),raw=page[0]
    if(page.length!==1 || !raw || raw.chat_id!==room || raw.position!==head)return false
    try { if(normalizeFeishuRow(raw,this.context).id!==row.id)return false } catch { return false }
    return await this.historyHead(stream,sessionOwner,grantVersion)===head
  }
  async verifyHistoryWindow(stream:Ref,owner:Ref,version:string,first:number,last:number,matches:(row:Change)=>boolean) {
    const room=this.room(stream)
    if(!room || !Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first<1 || last<first)return false
    for(let start=first;start<=last;start+=100) {
      const member=await this.me()
      if(member.owner!==owner || member.grantVersion!==version)return false
      const count=Math.min(last-start+1,100),page=await this.client.history(room,{start,count})
      if(page.length!==count)return false
      const seen=new Set<number>()
      for(const raw of page) {
        if(raw.chat_id!==room || !Number.isSafeInteger(raw.position) || raw.position<start ||
          raw.position>=start+count || seen.has(raw.position) || !matches(normalizeFeishuRow(raw,this.context)))return false
        seen.add(raw.position)
      }
    }
    return await this.historyHead(stream,owner,version)===last
  }
  /** Recheck the currently displayed historical rows, including withdrawals, at their actual SDK positions. */
  async confirmMessages(expectedOwner:Ref, rows:readonly Change[]):Promise<Set<Ref>> {
    const visible=new Set<Ref>()
    try {
      const member=await this.me(), first=rows[0]
      const room=first && this.room(first.stream)
      if (!room || expectedOwner!==member.owner) return visible
      const byPosition=new Map<number,Change>()
      for (const row of rows) {
        if (row.stream!==first.stream || !row.cursor) continue
        const cursor:unknown=JSON.parse(row.cursor)
        if (!Array.isArray(cursor) || cursor[0]!==room || cursor[2]!==row.id) continue
        const position=Number(cursor[1])
        if (Number.isSafeInteger(position) && position>0) byPosition.set(position,row)
      }
      const positions=[...byPosition.keys()].sort((a,b)=>a-b)
      for (let i=0;i<positions.length;) {
        const start=positions[i++]!
        while (i<positions.length && positions[i]!<start+100) i++
        const batch=await this.client.history(room,{start,count:positions[i-1]!-start+1})
        const seen=new Set<number>(),ambiguous=new Set<number>()
        for (const raw of batch) {
          if (raw.chat_id!==room) return new Set()
          const prior=byPosition.get(raw.position)
          if (!prior) continue
          if (seen.has(raw.position)) {ambiguous.add(raw.position);continue}
          seen.add(raw.position)
          const current=normalizeFeishuRow(raw,this.context)
          if (matchesSourceMessage(prior,current)) visible.add(prior.id)
        }
        for (const pos of ambiguous) visible.delete(byPosition.get(pos)!.id)
      }
      return (await this.me()).grantVersion===member.grantVersion ? visible : new Set()
    } catch { return new Set() }
  }
  async write() { return { state:'unsupported' as const } }
  async reconcile() { return { state:'unknown' as const } }
  async revoke() { this.revoked = true; this.listening?.abort(); this.history.clear(); this.directoryPages.clear(); this.directory.clear(); this.people.clear() }
}
