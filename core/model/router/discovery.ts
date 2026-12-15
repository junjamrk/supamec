import { immutableSet } from '../../sdk/collections.ts'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveStateDir } from '../../storage/paths.ts'
import { ModelFailure } from '../structured.ts'
import {
  type GatewayPidInfo,
  type LogicalRole,
  type ModelPresetConfig,
  type ModelRouterOptions,
  providersStoreSchema,
  type ProvidersStoreSnapshot,
} from './types.ts'

export const DEFAULT_GATEWAY_BASE_URL = 'http://127.0.0.1:8788/v1'
export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1'
export const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1'
const INTERNAL_RESERVED_PORTS = immutableSet([8787, 8318])

export function defaultStateDir(): string {
  return resolveStateDir()
}

export function defaultGatewayDataDir(): string {
  const xdg = process.env.XDG_DATA_HOME?.trim()
  return join(xdg || join(homedir(), '.local', 'share'), 'aiu', 'data', 'gateway')
}

export function defaultAiuAppHomeDir(): string {
  return join(homedir(), '.codex', 'aiu-app-home')
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`
}

export function isSafeLoopbackOrHttps(raw: string, allowReservedInternalPorts = false): boolean {
  try {
    const u = new URL(raw)
    if (u.username || u.password || u.search || u.hash) return false
    if (u.protocol === 'https:') return true
    if (u.protocol !== 'http:') return false
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return false
    const port = Number(u.port || 80)
    return allowReservedInternalPorts || !INTERNAL_RESERVED_PORTS.has(port)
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

export function readGatewayPid(
  gatewayDataDir = defaultGatewayDataDir(),
  isPidAlive = defaultIsPidAlive,
): { state: GatewayPidInfo | null, alive: boolean } {
  const pidPath = join(gatewayDataDir, 'gateway.pid.json')
  if (!existsSync(pidPath)) return { state: null, alive: false }
  try {
    const state = JSON.parse(readFileSync(pidPath, 'utf8')) as GatewayPidInfo
    const alive = typeof state.pid === 'number' && isPidAlive(state.pid)
    return { state, alive }
  } catch {
    return { state: null, alive: false }
  }
}

export function resolveGatewayBaseUrl(
  options: { baseUrl?: string, gatewayDataDir?: string, isPidAlive?: (pid: number) => boolean } = {},
): string {
  if (options.baseUrl?.trim()) {
    const normalized = normalizeBaseUrl(options.baseUrl)
    if (!isSafeLoopbackOrHttps(normalized)) throw new ModelFailure('route')
    return normalized
  }
  const { state, alive } = readGatewayPid(options.gatewayDataDir, options.isPidAlive)
  const candidate = state?.openaiBaseUrl || (state?.url ? normalizeBaseUrl(state.url) : undefined)
  if (alive && candidate && isSafeLoopbackOrHttps(candidate)) {
    return normalizeBaseUrl(candidate)
  }
  return DEFAULT_GATEWAY_BASE_URL
}

/** Reads the rotating 0600 bearer key directly from disk on demand; never caches across rotations or logs content. */
export function readGatewayRuntimeKey(
  gatewayDataDir = defaultGatewayDataDir(),
  aiuAppHomeDir = defaultAiuAppHomeDir(),
): string | undefined {
  const candidates = [
    join(gatewayDataDir, 'runtime', 'api-key'),
    join(aiuAppHomeDir, 'modelhub-bridge-api-key'),
  ]
  for (const filePath of candidates) {
    try {
      if (!existsSync(filePath)) continue
      const st = statSync(filePath)
      if (!st.isFile() || st.size > 64 * 1024) continue
      const key = readFileSync(filePath, 'utf8').trim()
      if (key) return key
    } catch { /* try next */ }
  }
  return undefined
}

export function readCatalogModelIds(aiuAppHomeDir = defaultAiuAppHomeDir()): string[] {
  const filePath = join(aiuAppHomeDir, 'model-catalog.json')
  if (!existsSync(filePath)) return []
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { models?: Array<{ slug?: string, id?: string }> }
    const seen = new Set<string>()
    for (const m of parsed.models ?? []) {
      const id = (m.slug || m.id || '').trim()
      if (id) seen.add(id)
    }
    return [...seen]
  } catch {
    return []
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

export async function listLiveGatewayModels(
  options: Pick<ModelRouterOptions, 'baseUrl' | 'gatewayDataDir' | 'aiuAppHomeDir' | 'transport' | 'isPidAlive'> = {},
): Promise<string[]> {
  const baseUrl = resolveGatewayBaseUrl(options)
  const key = readGatewayRuntimeKey(options.gatewayDataDir, options.aiuAppHomeDir)
  const fetchImpl = options.transport ?? fetch
  const res = await fetchImpl(`${baseUrl}/models`, {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(4_000),
    headers: {
      'x-openai-actor-authorization': 'aiu',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
  })
  if (!res.ok) return []
  const body = (await res.json()) as { data?: Array<{ id?: string }> }
  return (body.data ?? []).map(m => (m.id ?? '').trim()).filter(Boolean)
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
