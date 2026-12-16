import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { appAction } from '../../extensions/app-market.ts'
import { eventProtocol, eventReceipt } from '../../extensions/app-events.ts'
import { isLoopbackAddress } from '../../mcp/server/http-handler.ts'
import { isValidCsrfOrigin, isValidLocalHostHeader } from '../../security/http-csrf.ts'
import { ObservationConflict } from '../../storage/observations.ts'
import { reply } from '../contract.ts'
import { ApiError, readJson, respond, type ApiRouteContext, type SuperAgentApiDeps } from '../context.ts'
import {
  applyAppAction, getAppActivity, listApps, lookupAppEventReceipt, publishAppEvent, reviewApp, setAppProducer,
} from './apps.contract.ts'

export async function handleApps({ req, res, path, deps, auth, owner }: ApiRouteContext) {
  const market = deps.appMarket
  if (!auth.isOwnerToken) {
    respond(res,403,{error:'Owner token required'})
  } else if (!market || market.owner !== owner) {
    respond(res,503,{error:'Application catalog unavailable'})
  } else if (req.method === 'GET' && path.length === 3) {
    reply(res,listApps,{items:market.list(),catalogDir:market.catalogDir})
  } else if (req.method === 'GET' && path.length===5 && path[3] && path[4]==='activity') {
    try { reply(res,getAppActivity,market.activity(path[3])) }
    catch { respond(res,404,{error:'Application is inactive'}) }
  } else if (req.method === 'POST' && path.length===5 && path[3] && path[4]==='producer') {
    const approval = setAppProducer.spec.body.safeParse(await readJson(req))
    if (!approval.success) { respond(res,400,{error:'Invalid producer approval'}); return true }
    try { reply(res,setAppProducer,await market.producer(path[3],approval.data.digest,approval.data.revoke===true)) }
    catch { respond(res,409,{error:'Unable to change producer grant'}) }
  } else if (req.method === 'POST' && path.length===5 && path[3] && path[4]==='review') {
    const review = reviewApp.spec.body.safeParse(await readJson(req))
    if (!review.success) { respond(res,400,{error:'Invalid application review'}); return true }
    try { reply(res,reviewApp,await market.review(path[3],review.data)) }
    catch (err) { respond(res,409,{error:err instanceof Error ? err.message : 'Invalid review'}) }
  } else if (req.method === 'POST' && path.length === 5) {
    const action = appAction.safeParse(path[4])
    const receipt = applyAppAction.spec.body.safeParse(await readJson(req))
    if (!action.success || !receipt.success || !path[3]) {
      respond(res,400,{error:'Invalid application approval'})
      return true
    }
    try {
      await market.apply(path[3],action.data,receipt.data.digest)
      reply(res,applyAppAction,{items:market.list(),catalogDir:market.catalogDir})
    } catch (error) {
      respond(res,409,{error:error instanceof Error ? error.message : 'Application change failed'})
    }
  } else {
    respond(res,404,{error:'Unknown application operation'})
  }
  return true
}

// This branch terminates here. A producer credential never creates an owner or agent session.
export async function handleAppEvents(req:IncomingMessage, res:ServerResponse, path:readonly string[],
    owner:string|undefined, deps:SuperAgentApiDeps) {
  const fail = (status:number,error:string) => { respond(res,status,{error}); return true }
  if (!isValidLocalHostHeader(req) || !isValidCsrfOrigin(req) || !isLoopbackAddress(req.socket.remoteAddress)) {
    return fail(403,'Local request required')
  }
  const market = deps.appMarket, id = path[3], action = path[4]
  if (req.method!=='POST' || path.length!==5 || !id || (action!=='publish' && action!=='receipt')) {
    return fail(404,'Unknown operation')
  }
  const token = req.headers['x-mec-producer']
  try {
    if (!market || market.owner!==owner || !market.authorizeProducer(id,token)) return fail(403,'Producer grant required')
    const body = await readJson(req)
    // A slow request may span revocation, rotation or a new installation.
    const access = market.authorizeProducer(id,token)
    if (!access) return fail(403,'Producer grant required')
    const {queue,version,digest} = access
    let result
    if (action==='publish') {
      const {signal} = publishAppEvent.spec.body.parse(body)
      const now = deps.clock.now().getTime()
      if (Date.parse(signal.observedAt)>now) return fail(400,'Future observation')
      // Match observationSource's canonical field order for cross-transport retries.
      signal.fields = Object.fromEntries(Object.keys(signal.fields).sort().map(k=>[k,signal.fields[k]!]))
      if (Buffer.byteLength(JSON.stringify(signal))>16_384) return fail(413,'Observation too large')
      result = queue.log.publish(signal,now)
      if (result.status==='pending') queue.wake()
    } else {
      const {subject,revision} = lookupAppEventReceipt.spec.body.parse(body)
      result = queue.log.eventReceipt(subject,revision)
    }
    if (!result) return fail(404,'Unknown observation')
    const route = action==='publish' ? publishAppEvent : lookupAppEventReceipt
    reply(res,route,eventReceipt.parse({protocol:eventProtocol,persisted:true,version,digest,...result}))
  } catch (error) {
    if (error instanceof ApiError) return fail(error.status,error.message)
    if (error instanceof z.ZodError || error instanceof RangeError) return fail(400,'Invalid event request')
    if (error instanceof ObservationConflict) return fail(409,'Revision conflict')
    return fail(503,'Observation unavailable')
  }
  return true
}
