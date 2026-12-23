import { deprecate } from 'node:util'

const warnLegacyInput = deprecate(
  () => {},
  'Deprecated SupaMec input name. Update your environment or request headers to use MEC names.',
  'MEC_LEGACY_INPUT',
)

function canonicalEnvKey(name: string): string {
  const upper = name.toUpperCase()
  // AIU Gateway is an independent provider with its own environment contract.
  if (upper.startsWith('AIU_GATEWAY_')) return name
  if (upper.startsWith('AIU_')) return 'MEC_' + upper.slice(4)
  if (upper === 'X_AIU_TOKEN') return 'X_MEC_TOKEN'
  if (upper === 'PACHAT_FIXTURE_TOKEN') return 'MEC_FIXTURE_TOKEN'
  return name
}

export function readMecEnv(env: Readonly<NodeJS.ProcessEnv> | undefined, name: `MEC_${string}`): string | undefined {
  if (!env) return undefined
  if (name === 'MEC_FIXTURE_TOKEN' && env.PACHAT_FIXTURE_TOKEN !== undefined) {
    warnLegacyInput()
    return env[name] ?? env.PACHAT_FIXTURE_TOKEN
  }
  const alias = 'AIU_' + name.slice(4)
  if (!name.startsWith('MEC_GATEWAY_') && env[alias] !== undefined) {
    warnLegacyInput()
    return env[name] ?? env[alias]
  }
  return env[name]
}

export function canonicalMecEnv<T extends string | undefined>(
  env: Readonly<Record<string, T>>,
): Record<string, T> {
  const out: Record<string, T> = Object.create(null)
  for (const [key, value] of Object.entries(env)) {
    const canonical = canonicalEnvKey(key)
    if (canonical !== key) {
      warnLegacyInput()
      if (Object.hasOwn(env, canonical)) continue
    }
    out[canonical] = value
  }
  return out
}

export const legacyHeaderPrefix = 'x-aiu-'

export function canonicalHeaderName(name: string): string {
  const lower = name.toLowerCase()
  if (!lower.startsWith(legacyHeaderPrefix)) return lower
  warnLegacyInput()
  return 'x-mec-' + lower.slice(6)
}

export function normalizeMecHeaders(headers: Record<string, string | string[] | undefined>): void {
  for (const [name, value] of Object.entries(headers)) {
    const canonical = canonicalHeaderName(name)
    if (canonical === name || !canonical.startsWith('x-mec-')) continue
    if (name.toLowerCase() === canonical || !Object.hasOwn(headers, canonical)) headers[canonical] = value
    delete headers[name]
  }
}

export function readMecFetchHeader(headers: Headers, name: `x-mec-${string}`): string | undefined {
  const old = headers.get(legacyHeaderPrefix + name.slice(6))
  if (old !== null) warnLegacyInput()
  return headers.get(name) ?? old ?? undefined
}

export function isLegacyProductWindowTitle(title: string): boolean {
  return /\bpachat\b/iu.test(title)
}

export function isProductEnvKey(name: string): boolean {
  return /^(?:MEC_|AIU_GATEWAY_|X_MEC_TOKEN$)/i.test(canonicalEnvKey(name))
}

export function isLegacyCredentialPlaceholder(value: string): boolean {
  return /^aiu-(?:placeholder-|vault:)/i.test(value)
}

// Both names may be set during rollout. Neither owner credential can be delegated.
export function matchesOwnerCredential(env: Readonly<NodeJS.ProcessEnv>, value: string): boolean {
  return [env.MEC_CORE_TOKEN, env.AIU_CORE_TOKEN].some(raw => raw?.trim() === value)
}
