import { immutableMap, immutableSet } from '../sdk/collections.ts'

/**
 * What a paired device may do. A device acts as the owner for day-to-day use (read, approve, dismiss,
 * ask the agent, stop it) but cannot change what the agent is allowed to do or what it is connected
 * to: model keys, connectors, the vault, MCP servers, packs and plugins, autonomy and send policy,
 * presence, and remote access itself. Resources not listed are refused, so new routes start closed.
 */

type Rule = 'read' | 'all' | ((method: string, path: readonly string[]) => boolean)

const isRead = (method: string) => method === 'GET' || method === 'HEAD'

const RULES = immutableMap<string, Rule>([
  // Day-to-day product surfaces.
  ['health', 'read'], ['status', 'read'], ['account', 'read'], ['briefings', 'read'],
  ['decisions', 'read'], ['events', 'read'], ['ledger', 'read'], ['notifications', 'read'],
  ['digest', 'read'], ['sessions', 'read'],
  ['desk', 'all'], ['clues', 'all'], ['obligations', 'all'],
  ['intents', 'all'], ['preferences', 'all'], ['proposals', 'all'],
  ['learning', 'all'], ['knowledge', 'all'], ['memory', 'all'], ['chief', 'all'], ['routines', 'all'],
  ['rules', 'all'], ['stop', 'all'],
  // Coding runs: approve, steer, stop and review from anywhere; agent definitions stay local.
  ['harness', (method, path) => isRead(method) || path[3] !== 'specs'],
  // Visible but not changeable remotely.
  ['sources', 'read'], ['models', 'read'], ['packs', 'read'], ['apps', 'read'], ['policy', 'read'],
  ['presence', 'read'], ['runtimes', 'read'],
  ['outbound', (method, path) => isRead(method) || (method === 'POST' && path[4] === 'visible' && path.length === 5)],
])

/** Never reachable remotely, whatever the method. Listed for clarity; anything unlisted is refused too. */
export const REMOTE_REFUSED_RESOURCES = immutableSet(['setup', 'mcp', 'remote', 'webhooks', 'app-events', 'voice', 'vault'])

/** `path` is the split URL path: `['', 'api', resource, ...]`. */
export function remoteRouteAllowed(method: string, path: readonly string[]): boolean {
  if (path[1] !== 'api') return false
  const resource = path[2] ?? ''
  if (REMOTE_REFUSED_RESOURCES.has(resource)) return false
  const rule = RULES.get(resource)
  if (rule === undefined) return false
  const verb = method.toUpperCase()
  if (rule === 'read') return isRead(verb)
  if (rule === 'all') return true
  return rule(verb, path)
}
