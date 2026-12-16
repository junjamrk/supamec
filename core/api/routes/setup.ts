import { hostTimeZone } from '../../clock.ts'
import { providerVaultKey } from '../../model/credentials.ts'
import { DEFAULT_ANTHROPIC_BASE_URL, DEFAULT_OPENAI_BASE_URL, DEFAULT_OPENROUTER_BASE_URL } from '../../model/router/discovery.ts'
import type { ModelRouter } from '../../model/router.ts'
import { reply } from '../contract.ts'
import { readJson, respond, type ApiRouteContext } from '../context.ts'
import { deleteModelKey, getSetup, keyedModelProviders, putModelKey } from './setup.contract.ts'

type KeyedProvider = (typeof keyedModelProviders)[number]
type Deps = ApiRouteContext['deps']

/** A cheap authenticated read per provider, so a mistyped key fails here and not mid-task. */
const KEY_CHECK: Record<KeyedProvider, { url: string, headers: (key: string) => Record<string, string> }> = {
  openai: { url: `${DEFAULT_OPENAI_BASE_URL}/models`, headers: key => ({ Authorization: `Bearer ${key}` }) },
  anthropic: { url: `${DEFAULT_ANTHROPIC_BASE_URL}/models`, headers: key => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }) },
  openrouter: { url: `${DEFAULT_OPENROUTER_BASE_URL}/key`, headers: key => ({ Authorization: `Bearer ${key}` }) },
}

async function checkKey(provider: KeyedProvider, apiKey: string): Promise<'ok' | 'rejected' | 'unreachable'> {
  const check = KEY_CHECK[provider]
  try {
    const res = await fetch(check.url, { headers: check.headers(apiKey), redirect: 'error', signal: AbortSignal.timeout(10_000) })
    if (res.ok) return 'ok'
    return res.status === 401 || res.status === 403 ? 'rejected' : 'unreachable'
  } catch {
    return 'unreachable'
  }
}

function routers(deps: Deps): ModelRouter[] {
  return [...new Set([...Object.values(deps.modelRouters ?? {}), deps.modelRouter].filter((r): r is ModelRouter => Boolean(r)))]
}

function setupState(deps: Deps) {
  const primary = deps.modelRouters?.chief ?? deps.modelRouter
  const statuses = primary?.getProviderStatuses() ?? []
  const stored = (id: string) => {
    try { return Boolean(deps.vault?.getSecret(providerVaultKey(id))?.trim()) } catch { return false }
  }
  const envKeys: Record<string, string> = { openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', openrouter: 'OPENROUTER_API_KEY' }
  const providers = statuses.map(p => ({
    id: p.id, local: /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/u.test(p.baseUrl),
    keyStored: stored(p.id), envKey: Boolean(envKeys[p.id] && process.env[envKeys[p.id]!]?.trim()),
  }))
  const connectors = deps.connectorSetup?.list() ?? []
  return {
    models: {
      ready: Boolean(primary && !primary.needsCredentials()) || providers.some(p => p.keyStored || p.envKey),
      activeProvider: primary?.resolveForRole('chief')[0]?.providerId ?? '',
      model: primary?.model ?? '',
      providers,
    },
    connectors: { connected: connectors.filter(c => c.account || c.activeSources.length > 0).length, available: connectors.length },
    timeZone: hostTimeZone(),
  }
}

/** First-run setup. Owner token only: it writes credentials. */
export async function handleSetup(ctx: ApiRouteContext): Promise<boolean> {
  const { req, res, path, deps, auth } = ctx
  if (!auth.isOwnerToken) {
    respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
    return true
  }
  if (path.length === 3 && req.method === 'GET') {
    reply(res, getSetup, setupState(deps))
    return true
  }
  if (path.length === 5 && path[3] === 'models') {
    const parsed = putModelKey.spec.params.safeParse({ providerId: path[4] })
    if (!parsed.success) { respond(res, 404, { error: 'Unknown model provider' }); return true }
    if (!deps.vault) { respond(res, 503, { error: 'The secret vault is unavailable on this host' }); return true }
    const provider = parsed.data.providerId
    if (req.method === 'PUT') {
      const body = putModelKey.spec.body.safeParse(await readJson(req))
      if (!body.success) { respond(res, 400, { error: 'Invalid API key' }); return true }
      const verdict = await checkKey(provider, body.data.apiKey)
      if (verdict === 'rejected') { respond(res, 400, { error: 'The provider rejected this API key', code: 'key_rejected' }); return true }
      if (verdict === 'unreachable') { respond(res, 502, { error: 'Could not reach the provider to check the key', code: 'provider_unreachable' }); return true }
      deps.vault.setSecret(providerVaultKey(provider), body.data.apiKey)
      for (const router of routers(deps)) router.reloadProviders()
      reply(res, putModelKey, setupState(deps))
      return true
    }
    if (req.method === 'DELETE') {
      deps.vault.deleteSecret(providerVaultKey(provider))
      for (const router of routers(deps)) router.reloadProviders()
      reply(res, deleteModelKey, setupState(deps))
      return true
    }
  }
  respond(res, 405, { error: 'Method not allowed' })
  return true
}
