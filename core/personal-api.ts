import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DecisionInputs, PersonalAgent } from './personal-agent.ts'
import type { OwnerNotification } from './notifications/inbox.ts'
import type { SavedDecision } from './watch/repository.ts'
import { personalDecisionResponse, personalInboxResponse } from './api-schemas.ts'

/** Constructed by the local host. Clients cannot select an owner or change evidence visibility. */
export interface PersonalAccess {
  owner: string
  token: string
  canView(decision: SavedDecision, evidence: DecisionInputs): boolean
}
function authenticated(received: string | string[] | undefined, expected: string) {
  if (!expected || typeof received !== 'string') return false
  const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest()
  return timingSafeEqual(digest(received), digest(expected))
}
function respond(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}
export function readPersonalResource(req: IncomingMessage, res: ServerResponse, path: string[], url: URL,
  core: PersonalAgent, access: PersonalAccess | undefined): boolean {
  if (path[2] !== 'decisions' && path[2] !== 'notifications') return false
  if (!access || !access.owner) { respond(res, 404, { error: 'Not found' }); return true }
  const port = req.socket.localPort
  const localHost = /^(?:127\.0\.0\.1|localhost)(?::(\d+))?$/i.exec(req.headers.host ?? '')
  if (!localHost || (port && Number(localHost[1] ?? 80) !== port) || !authenticated(req.headers['x-aiu-token'], access.token)) {
    respond(res,403,{ error:'Forbidden' }); return true
  }
  const visible = (id: number) => {
    const decision = core.watches.byId(access.owner, id)
    if (!decision) return null
    const evidence = core.trace(id, access.owner)
    return evidence && access.canView(decision, evidence) ? decision : null
  }
  if (path[2] === 'decisions' && path.length === 4 && /^\d+$/.test(path[3]!)) {
    const decision = visible(Number(path[3]))
    respond(res, decision ? 200 : 404, decision ? personalDecisionResponse.parse(decision) : { error:'Not found' }); return true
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
      for (const row of page.items) if (visible(row.decisionId)) items.push(row)
      if (!page.hasMore || items.length > limit) break
      cursor = page.nextCursor
    } while (cursor)
    const shown = items.slice(0,limit)
    respond(res,200,personalInboxResponse.parse({ items:shown, nextCursor:shown.at(-1)?.id ?? after, hasMore:items.length > limit })); return true
  }
  respond(res,404,{ error:'Not found' }); return true
}
