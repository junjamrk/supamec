import type { MemoryRouter } from '../../knowledge/memory-router.ts'
import { normalizeMecHeaders } from '../../bootstrap/legacy-compat.ts'
import { confirmCalendarReservation } from '../../outbound/chat-reservation.ts'
import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DecisionInputs, PersonalAgent } from '../../personal/agent.ts'
import type { OwnerNotification } from '../../notifications/inbox.ts'
import type { SavedDecision } from '../../watch/repository.ts'
import type { Claim } from '../../knowledge/select.ts'
import { CorrectionError } from '../../knowledge/correction.ts'
import type { Clock } from '../../clock.ts'
import type { OutboundGate } from '../../outbound/gate.ts'
import { OutboundError } from '../../outbound/intents.ts'
import { messageRefSchema, streamSchema } from '../../domain.ts'
import type { MessageContextAPI, MessageAccess } from '../message-context.ts'
import type { InboxEvents } from '../../notifications/events.ts'
import type { PersonalLedger } from '../../personal/ledger.ts'
import { closeByOwner, reopenByOwner } from '../../personal/owner-closure.ts'
import { UnifiedMatterLedger } from '../../personal/matters.ts'
import { reply, type RouteResponse } from '../contract.ts'
import { respond } from '../context.ts'
import {
  actOnObligation, activateRule, correctKnowledge, deleteRule, disableRule, dryRunRule, getAccountFeedStatus, getConversationContext, getDecision,
  getDecisionObservation, getDecisionReply, getKnowledge, getLedger, getNotification, getObligation, getObligationMessage, getObligationObservation,
  getObligationRuleProposal, getRule, listAccountChatMessages, listAccountChats, listBriefings, listNotifications, listRules, reserveObligationCalendar,
  ruleChangeRequest,
} from './personal.contract.ts'
import type { z } from 'zod'

export interface AccountChatsPort {
  read(owner: string, chatId: string | null, cursor: string | null, session: string | null):
    Promise<RouteResponse<typeof listAccountChats> | RouteResponse<typeof listAccountChatMessages>>
}

interface ChatReadErrorShape {
  status: number
  code: string
  scope?: string
}

function isChatReadError(err: unknown): err is Error & ChatReadErrorShape {
  return err instanceof Error
    && typeof (err as Partial<ChatReadErrorShape>).status === 'number'
    && typeof (err as Partial<ChatReadErrorShape>).code === 'string'
}

const ruleId=/^rule_[a-f0-9]{24}$/u

/** Constructed by the local host. Clients cannot select an owner or change evidence visibility. */
export interface PersonalAccess {
  calendarAccount?: string
  accountChats?: AccountChatsPort
  feedStatus?: () => {name:string,link:string,ready:boolean,openGaps:number,localVerification:boolean}[]
  messages?: MessageAccess
  knowledge?: {
    canRead(claim: Claim): boolean
    canCorrect(claim: Claim): boolean
    canViewWatch?(id: string): boolean
    canViewDraft?(id: string): boolean
  }
  owner: string
  token: string
  canView(decision: SavedDecision, evidence: DecisionInputs): boolean
}
function authenticated(received: string | string[] | undefined, expected: string) {
  if (!expected || typeof received !== 'string') return false
  const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest()
  return timingSafeEqual(digest(received), digest(expected))
}
export async function handlePersonalResource(req: IncomingMessage, res: ServerResponse, path: string[], url: URL,
  core: PersonalAgent, access: PersonalAccess | undefined, clock: Clock, messages?: MessageContextAPI, events?: InboxEvents, ledger?:PersonalLedger, readBriefings?:()=>Promise<unknown>, outbound?:OutboundGate, memory?: Pick<MemoryRouter, 'readProjectRevision'>): Promise<boolean> {
  normalizeMecHeaders(req.headers)
  const context = path.length === 5 && path[2] === 'conversations' && path[4] === 'context'
  const feed = path.length===4 && path[2]==='account' && path[3]==='feed'
  const chats = path[2] === 'account' && path[3] === 'chats'
  const ledgerRequest=!!access && (path[2]==='ledger' || path[2]==='obligations' || path[2]==='rules' || path[2]==='matters')
  if (path[2]!=='briefings' && !ledgerRequest && !context && !feed && !chats && path[2] !== 'decisions' && path[2] !== 'notifications' && path[2] !== 'knowledge') return false
  if (!access || !access.owner) { respond(res, 404, { error: 'Not found' }); return true }
  const port = req.socket.localPort
  const localHost = /^(?:127\.0\.0\.1|localhost)(?::(\d+))?$/i.exec(req.headers.host ?? '')
  if (!localHost || (port && Number(localHost[1] ?? 80) !== port) || !authenticated(req.headers['x-mec-token'], access.token)) {
    if (ledgerRequest) respond(res,404,{error:'Not found'})
    else respond(res,403,{error:'Forbidden'})
    return true
  }
  const visible = (id: number) => messages?.decisionView(id)
  if(path[2]==='briefings'){
    if(path.length!==3)respond(res,404,{error:'Not found'})
    else if(req.method!=='GET')respond(res,405,{error:'Method not allowed'})
    else reply(res,listBriefings,listBriefings.spec.response.parse({windows:await readBriefings?.() ?? []}))
    return true
  }
  if (ledgerRequest && path[2] === 'matters') {
    const db = ledger?.rawDb
    if (!db) { respond(res, 503, { error: 'Matter ledger unavailable' }); return true }
    const matters = new UnifiedMatterLedger(db, { nowMs: () => clock.now().getTime() })
    if (path.length === 3 && req.method === 'GET') {
      const clueFrameId = url.searchParams.get('clueFrameId') ?? undefined
      const sessionId = url.searchParams.get('sessionId') ?? undefined
      const items = matters.listMatters(access.owner, {
        ...(clueFrameId ? { clueFrameId } : {}),
        ...(sessionId ? { sessionId } : {}),
      })
      respond(res, 200, {
        matters: items.map(m => ({
          ...m,
          readiness: matters.evaluateReadiness(access.owner, m.matterId),
        })),
      })
      return true
    }
    if (path.length === 4 && path[3] && req.method === 'GET') {
      const m = matters.getMatter(access.owner, path[3])
      if (!m) { respond(res, 404, { error: 'Not found' }); return true }
      respond(res, 200, {
        matter: m,
        timers: matters.listBoundTimers(access.owner, m.matterId),
        readiness: matters.evaluateReadiness(access.owner, m.matterId),
        relations: matters.listRelations(access.owner, { matterId: m.matterId }),
      })
      return true
    }
    if (ledger && path.length === 5 && path[3] && (path[4] === 'resolve' || path[4] === 'reopen') && req.method === 'POST') {
      if (req.headers.origin !== undefined && req.headers.origin !== 'http://' + req.headers.host) {
        respond(res, 403, { error: 'Forbidden' })
        return true
      }
      const change = path[4] === 'resolve' ? closeByOwner : reopenByOwner
      try { respond(res, 200, change(ledger, access.owner, path[3], clock.now().getTime())) }
      catch (error) {
        if (!(error instanceof CorrectionError)) throw error
        respond(res, error.status, { error: error.message })
        return true
      }
      events?.changed(access.owner)
      return true
    }
    respond(res, 404, { error: 'Not found' })
    return true
  }
  if (ledgerRequest && path[2]==='rules') {
    try {
      const post=req.method==='POST', now=()=>clock.now()
      if(post && req.headers.origin!==undefined && req.headers.origin!=='http://'+req.headers.host)throw new CorrectionError(403,'Forbidden')
      const body=async <T>(schema:z.ZodType<T>)=>{
        const parsed=schema.safeParse(await readCorrectionBody(req))
        if(!parsed.success)throw new CorrectionError(400,'Invalid rule request')
        return parsed.data
      }
      if(!ledger)throw new CorrectionError(404,'Not found')
      else if(path.length===3 && req.method==='GET')reply(res,listRules,ledger.rules(access.owner))
      else if(path.length===3 && post)reply(res,activateRule,await ledger.activateRule(access.owner,await body(activateRule.spec.body),now))
      else if(path.length===4 && path[3]==='dry-run' && post)reply(res,dryRunRule,await ledger.dryRunRule(access.owner,await body(dryRunRule.spec.body),now))
      else if(path.length===4 && ruleId.test(path[3]!) && req.method==='GET')reply(res,getRule,await ledger.rule(access.owner,path[3]!,now))
      else if(path.length===5 && ruleId.test(path[3]!) && (path[4]==='disable' || path[4]==='delete') && post)
        reply(res,path[4]==='disable'?disableRule:deleteRule,await ledger.changeRule(access.owner,path[3]!,path[4],await body(ruleChangeRequest),now))
      else throw new CorrectionError(post || req.method==='GET' ? 404 : 405,post || req.method==='GET' ? 'Not found' : 'Method not allowed')
    } catch(error) {
      if(!(error instanceof CorrectionError))throw error
      respond(res,error.status,{error:error.message})
    }
    return true
  }
  if (ledgerRequest) {
    const detail=path[2]==='obligations'
    const original=detail && path.length===5 && path[4]==='message'
    const observation=detail && path.length===6 && path[4]==='observations' && /^[1-9]\d*$/.test(path[5] ?? '') && Number.isSafeInteger(Number(path[5]))
    if (detail && ledger && path.length===5 && path[4]==='calendar-reservation' && req.method==='POST') {
      try {
        if (req.headers.origin !== undefined && req.headers.origin !== 'http://'+req.headers.host) throw new CorrectionError(403,'Forbidden')
        if (!access.calendarAccount || !outbound) throw new CorrectionError(503,'Configure a local calendar first')
        const result = await confirmCalendarReservation(ledger.chats,outbound,access.owner,path[3]!,access.calendarAccount,await readCorrectionBody(req))
        reply(res,reserveObligationCalendar,result)
      } catch(error) {
        if (!(error instanceof CorrectionError || error instanceof OutboundError)) throw error
        respond(res,error.status,{error:error.message})
      }
      return true
    }
    if (detail && ledger && path.length===5 && path[4]==='actions' && /^[a-f0-9]{64}$/.test(path[3] ?? '') && req.method==='POST') {
      try {
        if(req.headers.origin!==undefined && req.headers.origin!=='http://'+req.headers.host)throw new CorrectionError(403,'Forbidden')
        const body=actOnObligation.spec.body.safeParse(await readCorrectionBody(req))
        if(!body.success)throw new CorrectionError(400,'Invalid action')
        const result=await ledger.act(access.owner,path[3]!,body.data,()=>clock.now())
        reply(res,actOnObligation,result)
      } catch(error) {
        if(!(error instanceof CorrectionError))throw error
        respond(res,error.status,{error:error.message})
      }
    } else if (detail && ledger && path.length===5 && path[4]==='rule' && /^[a-f0-9]{64}$/.test(path[3] ?? '') && req.method==='GET') {
      try { reply(res,getObligationRuleProposal,await ledger.ruleProposal(access.owner,path[3]!,()=>clock.now())) }
      catch(error) {
        if(!(error instanceof CorrectionError))throw error
        respond(res,error.status,{error:error.message})
      }
    } else if (req.method!=='GET') respond(res,405,{error:'Method not allowed'})
    else if (!ledger || (detail ? !observation && !original && path.length!==4 || !/^[a-f0-9]{64}$/.test(path[3] ?? '') : path.length!==3)) respond(res,404,{error:'Not found'})
    else if(original) {
      const parsed=messageRefSchema.safeParse(url.searchParams.get('event'))
      const proof=parsed.success && await ledger.chats?.original(access.owner,path[3]!,parsed.data)
      if(proof)reply(res,getObligationMessage,getObligationMessage.spec.response.parse(proof))
      else respond(res,404,{error:'Not found'})
    } else if (observation) {
      const proof=await ledger.observation(access.owner,clock.now(),path[3]!,'observation/private/'+path[5])
      if(proof)reply(res,getObligationObservation,getObligationObservation.spec.response.parse(proof))
      else respond(res,404,{error:'Not found'})
    } else if(detail) {
      const item=await ledger.inspect(access.owner,path[3]!,()=>clock.now())
      const calendarAvailable = item && 'systemOfRecord' in item && item.systemOfRecord==='chat' && item.state==='pending_me' && item.dueAt && access.calendarAccount && outbound
      if(!item)respond(res,404,{error:'Not found'})
      else reply(res,getObligation,calendarAvailable ? {...item,calendarReservationAccount:access.calendarAccount} : item)
    } else {
      const view=await ledger.read(access.owner,clock.now())
      reply(res,getLedger,getLedger.spec.response.parse({...view.groups,verificationIncomplete:view.verificationIncomplete}))
    }
    return true
  }
  if (feed) {
    if (req.method!=='GET') respond(res,405,{error:'Method not allowed'})
    else reply(res,getAccountFeedStatus,getAccountFeedStatus.spec.response.parse({sources:access.feedStatus?.() ?? []}))
    return true
  }
  if (chats) {
    if (req.method!=='GET') respond(res,405,{error:'Method not allowed'})
    else if (path.length!==4 && !(path.length===6 && path[5]==='messages')) respond(res,404,{error:'Not found'})
    else if (!access.accountChats) {
      if (path.length===4) reply(res,listAccountChats,{enabled:false,items:[],next:null})
      else respond(res,404,{error:'Not found'})
    } else {
      try {
        reply(res,path.length===4 ? listAccountChats : listAccountChatMessages,
          await access.accountChats.read(access.owner,path[4] ?? null,url.searchParams.get('cursor'),url.searchParams.get('session')))
      } catch (error) {
        if (!isChatReadError(error)) throw error
        respond(res, error.status, { error: error.code, scope: error.scope })
      }
    }
    return true
  }
  if (path[2] === 'knowledge') {
    const policy = access.knowledge
    const id = path[3]
    if (!policy || !id) { respond(res,404,{ error:'Not found' }); return true }
    const canRead = (claim: Claim) => claim.owner === access.owner && claim.readers.includes(access.owner) && policy.canRead(claim)
    const canCorrect = (claim: Claim) => canRead(claim) && policy.canCorrect(claim)
    try {
      if (req.method === 'GET' && path.length === 4) {
        const version = url.searchParams.get('revision')
        if (version !== null && (!/^[1-9]\d*$/.test(version) || !Number.isSafeInteger(Number(version)))) {
          throw new CorrectionError(400, 'Invalid revision')
        }
        const at = clock.now().getTime()
        const result = memory?.readProjectRevision(access.owner, id, at, version === null ? undefined : Number(version), canRead)
        if (!result) throw new CorrectionError(404,'Not found')
        const { head, record, previousRevision, edition } = result
        const valueKind = core.knowledgeValueKind(record)
        reply(res,getKnowledge,getKnowledge.spec.response.parse({ version:record, ...edition,
          valueKind, previousRevision, currentRevision:head.revision,
          canEdit: valueKind !== 'mixed' && record.revision === head.revision && canCorrect(head) && head.status === 'accepted' &&
            head.validFrom <= at && (head.validTo === null || at < head.validTo) }))
        return true
      }
      if (req.method === 'POST' && path.length === 5 && path[4] === 'revisions') {
        if (req.headers.origin !== undefined && req.headers.origin !== 'http://' + req.headers.host) {
          throw new CorrectionError(403,'Forbidden')
        }
        const body = correctKnowledge.spec.body.safeParse(await readCorrectionBody(req))
        if (!body.success) throw new CorrectionError(400,'Invalid correction')
        const {version, impact} = core.correct(access.owner,id,body.data,clock.now().getTime(),canCorrect,canRead)
        const decisions: number[]=[]
        for (const id of impact.decisions) if (await visible(id)) decisions.push(id)
        reply(res,correctKnowledge,correctKnowledge.spec.response.parse({version,impact:{
          watches:impact.watches.filter(w => policy.canViewWatch?.(w) === true),
          decisions,
          drafts:impact.drafts.filter(d => policy.canViewDraft?.(d) === true),
        }}))
        return true
      }
      throw new CorrectionError(req.method === 'GET' ? 404 : 405, req.method === 'GET' ? 'Not found' : 'Method not allowed')
    } catch (error) {
      if (!(error instanceof CorrectionError)) throw error
      respond(res,error.status,{error:error.message})
      return true
    }
  }
  if (req.method !== 'GET') { respond(res,405,{error:'Method not allowed'}); return true }
  if (context) {
    const stream=streamSchema.safeParse(path[3]), event=messageRefSchema.safeParse(url.searchParams.get('event'))
    const around=messageRefSchema.optional().safeParse(url.searchParams.get('around') ?? undefined)
    const radius=Number(url.searchParams.get('radius') ?? 6), origin=url.searchParams.get('decision')
    if (!stream.success || !event.success || !around.success || !Number.isInteger(radius) || radius<0 || radius>25 ||
        (origin!==null && (!/^[1-9]\d*$/.test(origin) || !Number.isSafeInteger(Number(origin))))) {
      respond(res,400,{error:'Invalid message context'}); return true
    }
    const result=await messages?.context(stream.data,event.data,origin===null?undefined:Number(origin),radius,()=>clock.now().getTime(),around.data)
    if(result)reply(res,getConversationContext,getConversationContext.spec.response.parse(result))
    else respond(res,404,{error:'Not found'})
    return true
  }
  if (path[2] === 'decisions' && /^[1-9]\d*$/.test(path[3] ?? '') && Number.isSafeInteger(Number(path[3]))) {
    const id=Number(path[3])
    if(path.length===6 && path[4]==='replies' && /^[1-9]\d*$/.test(path[5]!) && Number.isSafeInteger(Number(path[5]))) {
      const result=await messages?.reply(id,Number(path[5]),()=>clock.now().getTime())
      if(result)reply(res,getDecisionReply,getDecisionReply.spec.response.parse(result))
      else respond(res,404,{error:'Not found'})
      return true
    }
    if (path.length===6 && path[4]==='observations' && /^[1-9]\d*$/.test(path[5]!)) {
      const view=await visible(id), obs=view?.observation
      if (view && obs && obs.ref==='observation/private/'+path[5]) reply(res,getDecisionObservation,getDecisionObservation.spec.response.parse({
        decisionId:id,owner:view.decision.owner,project:view.decision.project,asOf:view.decision.asOf,...obs}))
      else respond(res,404,{error:'Not found'})
      return true
    }
    if (path.length!==4) { respond(res,404,{error:'Not found'}); return true }
    const view=await visible(id)
    // Business-only decisions have no conversation to resolve. Keep the single current ACL check.
    const needsAnchors=view?.decision.evidenceRefs.some(ref=>ref.startsWith('reply-check/') || messageRefSchema.safeParse(ref).success)
    const anchors=view && needsAnchors ? await messages?.anchors(view.decision) : undefined
    const current=needsAnchors ? await visible(id) : view
    if(current)reply(res,getDecision,getDecision.spec.response.parse({...current.decision,
      observationRef:current.observation?.ref,discoveryRef:current.discoveryRef,messageAnchors:anchors?.length?anchors:undefined}))
    else respond(res,404,{error:'Not found'})
    return true
  }
  if (path[2] === 'notifications' && path.length === 4) {
    if (path[3] === 'events' && events) events.subscribe(access.owner, res)
    else {
      const item = core.inbox.find(access.owner, path[3]!)
      if (item && await visible(item.decisionId)) reply(res,getNotification,getNotification.spec.response.parse(item))
      else respond(res,404,{ error:'Not found' })
    }
    return true
  }
  if (path[2] === 'notifications' && path.length === 3) {
    const limit = Number(url.searchParams.get('limit') ?? 50)
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) { respond(res,400,{ error:'Invalid page size' }); return true }
    const after = url.searchParams.get('after') || null
    let cursor = after
    const items: OwnerNotification[] = []
    do {
      let page
      try { page = core.inbox.page(access.owner,cursor,limit + (limit < 200 ? 1 : 0)) }
      catch (err) {
        if (!(err instanceof Error) || !err.message.startsWith('Unknown notification cursor')) throw err
        respond(res,400,{ error:'Invalid cursor' }); return true
      }
      for (let i=0;i<page.items.length;i+=3) {
        const group=page.items.slice(i,i+3), allowed=await Promise.all(group.map(row=>visible(row.decisionId)))
        group.forEach((row,j)=>{ if (allowed[j]) items.push(row) })
        if (items.length>limit) break
      }
      if (!page.hasMore || items.length > limit) break
      cursor = page.nextCursor
    } while (cursor)
    const shown = items.slice(0,limit)
    const issues=[...(messages?.discoveryIssues() ?? [])]
    const feedIssues=(access.feedStatus?.() ?? []).flatMap(status=>{
      const kind=status.link!=='online' ? 'feed_offline' : !status.ready ? 'feed_catching_up' : status.localVerification ? 'local_unverified' : status.openGaps ? 'history_gap' : null
      return kind ? [{source:status.name,title:{zh:'即时会话',en:'Chat sessions'},kind,...(status.openGaps && {openGaps:status.openGaps})}] : []
    })
    reply(res,listNotifications,listNotifications.spec.response.parse({ items:shown, nextCursor:shown.at(-1)?.id ?? after, hasMore:items.length > limit,
      sourceIssues:issues.length || feedIssues.length ? [...issues,...feedIssues] : undefined })); return true
  }
  respond(res,404,{ error:'Not found' }); return true
}

async function readCorrectionBody(req: IncomingMessage): Promise<unknown> {
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new CorrectionError(415,'Expected application/json')
  }
  const limit = 32 * 1024
  if (Number(req.headers['content-length']) > limit) throw new CorrectionError(413,'Request too large')
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size += chunk.length
    if (size > limit) { req.resume(); throw new CorrectionError(413,'Request too large') }
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new CorrectionError(400,'Invalid JSON') }
}
