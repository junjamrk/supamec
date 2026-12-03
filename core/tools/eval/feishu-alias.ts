import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { chatCLI, chatID, exactChatHistory, type ChatTransport } from '../../adapters/approval-cli.ts'
import type { FeedClient } from '../../connectors/feishu/connector.ts'
import { readTransport } from '../../connectors/feishu/transport.ts'
import { compareHistorySamples } from '../../connectors/feishu-cli/correspondence.ts'

const status = z.object({appId:z.string().min(1),identities:z.object({user:z.object({
  available:z.literal(true),openId:z.string().min(1),grantedAt:z.string().min(1),scope:z.string(),
})})})
const directory = z.object({has_more:z.boolean(),chats:z.array(z.object({
  chat_id:chatID,name:z.string().nullish(),chat_mode:z.enum(['group','p2p','topic']),chat_status:z.string().optional(),
})).max(50)})
const items = z.object({has_more:z.boolean(),messages:z.array(z.object({
  chat_id:chatID,message_id:z.string(),message_position:z.string().nullish(),deleted:z.boolean(),updated:z.boolean().optional(),
})).max(50)})
const exact = z.object({has_more:z.boolean(),items:z.array(z.object({
  chat_id:chatID,message_id:z.string(),msg_type:z.string(),create_time:z.string(),body:z.object({content:z.string()}),
  deleted:z.boolean().optional(),updated:z.boolean().optional(),
})).max(50)})

type Reads = Pick<FeedClient, 'me' | 'chats' | 'history'>
type Query = (room:string)=>Promise<unknown>

/** A title narrows a bounded inspection to one candidate. This diagnostic has no storage or send port. */
export async function inspectAliasCandidate(sdk:Reads, official:ChatTransport, raw:Query) {
  async function identity() {
    const [member,principal]=await Promise.all([sdk.me(),official({kind:'status'})])
    if (!member.hasLogin || !member.userId) throw Error('Source identity unavailable')
    const {appId,identities:{user}}=status.parse(principal)
    return JSON.stringify([member.account,member.region,member.userId,appId,user.openId,
      user.grantedAt,user.scope.trim().split(/[\s,]+/u).sort()])
  }
  const before=await identity()
  const [sdkRooms,page]=await Promise.all([sdk.chats({limit:24}),official({kind:'rooms'})])
  const officialRooms=directory.parse(page)
  const room=sdkRooms.find(r=>[1,2].includes(r.type) && r.lastPosition>=1 && r.lastPosition<=300)
  const title=room?.name?.trim(), mode=room?.type===1 ? 'p2p' : 'group'
  const localCandidates=title ? sdkRooms.filter(r=>r.type===room?.type && r.name?.trim()===title).length : 0
  const candidates=title ? officialRooms.chats.filter(r=>r.name?.trim()===title && r.chat_mode===mode &&
    (!r.chat_status || r.chat_status==='normal')) : []
  const directories={sdkRows:sdkRooms.length,officialRows:officialRooms.chats.length,officialHasMore:officialRooms.has_more,
    sdkAtLimit:sdkRooms.length>=24,localCandidates,officialCandidates:candidates.length}
  let sample: ReturnType<typeof compareHistorySamples> | null=null
  let partialOfficial:boolean|null=null
  let partialNative:boolean|null=null
  if (room && localCandidates===1 && candidates.length===1) {
    if (await identity()!==before) throw Error('Source grant changed')
    const oid=candidates[0]!.chat_id
    const [tails,shortcut,source]=await Promise.all([sdk.history(room.chatId,{count:1}),official({kind:'history',room:oid}),raw(oid)])
    const summary=items.parse(shortcut), server=exact.parse(source), last=tails[0]
    if (tails.length!==1 || !last || last.chat_id!==room.chatId || !Number.isSafeInteger(last.position) || last.position<1 ||
        summary.messages.some(r=>r.chat_id!==oid) || server.items.some(r=>r.chat_id!==oid)) throw Error('Unverified range')
    const size=Math.min(50,last.position), first=last.position-size+1
    const native=await sdk.history(room.chatId,{start:first,count:size})
    if (native.length>size || native.some(r=>r.chat_id!==room.chatId || !Number.isSafeInteger(r.position) ||
        r.position<first || r.position>last.position)) throw Error('Unverified range')
    partialNative=first>1 || new Set(native.map(r=>r.position)).size!==size
    partialOfficial=summary.has_more || server.has_more
    sample=compareHistorySamples(native,server.items,summary.messages)
  }
  if (await identity()!==before) throw Error('Source grant changed')
  return {directories,comparedRoomPairs:sample ? 1 : 0,partialNative,partialOfficial,sample,persistedAliases:0,externalWrites:0}
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [profile,account,home,python,report]=process.argv.slice(2)
  if (!profile || !account || !home || !python || !report) {
    console.error('Usage: node core/tools/eval/feishu-alias.ts CLI_PROFILE SDK_ACCOUNT SDK_HOME SDK_PYTHON REPORT.json')
    process.exitCode=64
  } else {
    try {
      const data=await inspectAliasCandidate(readTransport({account,home,python}),chatCLI(profile,50),exactChatHistory(profile,50))
      writeFileSync(report,JSON.stringify(data,null,2)+'\n',{mode:0o600})
      console.log('Saved bounded, aggregate comparison.')
    } catch {
      console.error('Could not complete the comparison under the two active grants.')
      process.exitCode=1
    }
  }
}
