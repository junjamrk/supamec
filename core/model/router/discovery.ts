import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { immutableSet } from '../../sdk/collections.ts'
import { resolveStateDir } from '../../storage/paths.ts'
import {
  type LogicalRole,
  type ModelPresetConfig,
  providersStoreSchema,
  type ProvidersStoreSnapshot,
} from './types.ts'

export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1'
export const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1'
export const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'
export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434/v1'

export function defaultStateDir(): string {
  return resolveStateDir()
}

export function normalizeBaseUrl(raw: string): string {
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

/** Plain HTTP is allowed only on loopback; credentials and query strings never ride in the URL. */
export function isSafeLoopbackOrHttps(raw: string): boolean {
  try {
    const u = new URL(raw)
    if (u.username || u.password || u.search || u.hash) return false
    if (u.protocol === 'https:') return true
    return u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname)
  } catch {
    return false
  }
}

export function loadProvidersStore(stateDir = defaultStateDir()): ProvidersStoreSnapshot | null {
  const path = join(stateDir, 'providers.json')
  if (!existsSync(path)) return null
  try {
    const parsed = providersStoreSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')))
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

export function readDynamicSecret(
  envKey?: string,
  authCommand?: { command: string, args: string[], timeoutMs?: number },
  explicitApiKey?: string,
): string | undefined {
  if (explicitApiKey?.trim()) return explicitApiKey.trim()
  if (authCommand?.command) {
    try {
      const out = execFileSync(authCommand.command, authCommand.args, {
        encoding: 'utf8',
        timeout: authCommand.timeoutMs ?? 2_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      if (out) return out
    } catch {
      // fall through to envKey
    }
  }
  if (envKey) {
    const val = process.env[envKey]?.trim()
    if (val) return val
  }
  return undefined
}
