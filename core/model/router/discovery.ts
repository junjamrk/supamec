import { constants, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { immutableSet } from '../../sdk/collections.ts'
import { resolveStateDir } from '../../storage/paths.ts'
import { isPrivateLanOrTailscaleHost } from '../provider-catalog.ts'
import {
  type CustomProviderConfig,
  type LogicalRole,
  type ModelPresetConfig,
  providersStoreSchema,
  type ProvidersStoreSnapshot,
} from './types.ts'

export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1'
export const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1'
export const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'
export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434/v1'

export const standardCredentials = [
  { id: 'openai', baseUrl: DEFAULT_OPENAI_BASE_URL, envKey: 'OPENAI_API_KEY' },
  { id: 'anthropic', baseUrl: DEFAULT_ANTHROPIC_BASE_URL, envKey: 'ANTHROPIC_API_KEY' },
  { id: 'openrouter', baseUrl: DEFAULT_OPENROUTER_BASE_URL, envKey: 'OPENROUTER_API_KEY' },
] as const

export function environmentKeyFor(id: string, baseUrl: string): CustomProviderConfig['envKey'] {
  return standardCredentials.find(item => item.id === id && item.baseUrl === baseUrl)?.envKey
}

export function defaultStateDir(): string {
  return resolveStateDir()
}

export function normalizeBaseUrl(raw: string, revision?: string): string {
  if (revision !== undefined) return raw
  const trimmed = raw.trim().replace(/\/+$/, '')
  return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`
}

const LOOPBACK_HOSTS = immutableSet(['127.0.0.1', 'localhost', '[::1]'])

/** True when requests to this URL never leave the machine. */
export function isLoopbackUrl(raw: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(raw).hostname)
  } catch {
    return false
  }
}

/** Plain HTTP is allowed on loopback and private LAN/Tailscale hosts (Ollama/vLLM); credentials and query strings never ride in the URL. */
export function isSafeLoopbackOrHttps(raw: string): boolean {
  try {
    const rawHost = /^https?:\/\/(\[[\da-f:.]+\]|[^\/:@%]+)(?::\d{1,5})?(?:\/|$)/iu.exec(raw.trim())?.[1]?.toLowerCase()
    if (!rawHost) return false
    const u = new URL(raw)
    if (u.username || u.password || /[?#\\\x00-\x20]/u.test(raw)) return false
    if (u.protocol === 'https:') return true
    if (u.protocol !== 'http:') return false
    return LOOPBACK_HOSTS.has(u.hostname) || (isPrivateLanOrTailscaleHost(rawHost) && u.hostname === rawHost)
  } catch {
    return false
  }
}

export function loadProvidersStore(stateDir = defaultStateDir()): ProvidersStoreSnapshot | null {
  const path = join(stateDir, 'providers.json')
  try {
    const file = lstatSync(path)
    if (!file.isFile() || file.nlink !== 1) return null
    const parsed = providersStoreSchema.safeParse(JSON.parse(readFileSync(path, {
      encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW,
    })))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/** Case-insensitive match against known catalog slugs so configured model IDs map cleanly to exact live casing. */
export function resolveModelSlug(requested: string, catalogIds: readonly string[], presets: ModelPresetConfig = {}): string {
  const trimmed = requested.trim()
  if (!trimmed) return presets.defaultModel?.trim() || (presets.strongModels ?? presets.catalog)?.[0]?.trim() || catalogIds[0] || 'default'
  const exact = catalogIds.find(id => id === trimmed)
  if (exact) return exact
  const lower = trimmed.toLowerCase()
  const ci = catalogIds.find(id => id.toLowerCase() === lower)
  return ci ?? trimmed
}

export function pickRoleModel(
  role: LogicalRole,
  store: ProvidersStoreSnapshot | null,
  catalogIds: readonly string[],
  explicitModel?: string,
  presets: ModelPresetConfig = {},
): string {
  if (explicitModel?.trim()) return resolveModelSlug(explicitModel, catalogIds, presets)
  const binding = store?.roleBindings?.[role]?.primary
  if (binding?.model) return resolveModelSlug(binding.model, catalogIds, presets)
  const override = store?.roleOverrides?.[role]
    ?? (role === 'chief' ? store?.roleOverrides?.chat ?? store?.roleOverrides?.deep : undefined)
    ?? (role === 'triage' ? store?.roleOverrides?.fast ?? store?.roleOverrides?.deep : undefined)
    ?? (role === 'coding' || role === 'judge' ? store?.roleOverrides?.deep : undefined)
  if (override?.model) return resolveModelSlug(override.model, catalogIds, presets)
  if (role === 'fast') {
    for (const pref of presets.fastModels ?? (presets.triageModel ? [presets.triageModel] : [])) {
      const hit = catalogIds.find(id => id.toLowerCase() === pref.trim().toLowerCase())
      if (hit) return hit
    }
  }
  if (store?.activeModel?.trim()) return resolveModelSlug(store.activeModel, catalogIds, presets)
  for (const pref of presets.strongModels ?? presets.catalog ?? []) {
    const hit = catalogIds.find(id => id.toLowerCase() === pref.trim().toLowerCase())
    if (hit) return hit
  }
  return catalogIds[0] ?? (presets.defaultModel?.trim() || 'default')
}

