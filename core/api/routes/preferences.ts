import type { PreferenceRecord } from '../../knowledge/preferences/view.ts'
import { reply } from '../contract.ts'
import { respond, type ApiRouteContext } from '../context.ts'
import { listPreferences, retractPreference } from './preferences.contract.ts'

const STALE_MS = 10 * 60_000

const view = ({ key: _key, ...rest }: PreferenceRecord) => rest

/** Preferences describe the owner's own behaviour: owner token only. */
export async function handlePreferences(ctx: ApiRouteContext): Promise<boolean> {
  const { req, res, path, url, deps, auth, owner, nowMs } = ctx
  if (!auth.isOwnerToken) {
    respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
    return true
  }
  const preferences = deps.store.preferences
  if (path.length === 3 && req.method === 'GET') {
    const query = listPreferences.spec.query.safeParse(Object.fromEntries(url.searchParams))
    if (!query.success) { respond(res, 400, { error: 'Invalid preferences query' }); return true }
    const rebuild = preferences.rebuildIfStale(owner, STALE_MS, nowMs)
    reply(res, listPreferences, {
      preferences: preferences.list(owner, {
        ...(query.data.kind ? { kind: query.data.kind } : {}),
        ...(query.data.limit ? { limit: query.data.limit } : {}),
        includeRetracted: query.data.retracted === 'true',
      }).map(view),
      rebuild,
    })
    return true
  }
  if (path.length === 5 && req.method === 'POST' && path[4] === 'retract') {
    const updated = preferences.retract(owner, decodeURIComponent(path[3]!), nowMs)
    if (!updated) { respond(res, 404, { error: 'Unknown preference', code: 'unknown_preference' }); return true }
    reply(res, retractPreference, { preference: view(updated) })
    return true
  }
  respond(res, 405, { error: 'Method not allowed' })
  return true
}
