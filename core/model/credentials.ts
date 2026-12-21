import { environmentKeyFor, loadProvidersStore, normalizeBaseUrl, standardCredentials } from './router/discovery.ts'
import type { ModelRouterOptions, NormalizedProvider } from './router/types.ts'

export interface ProviderCredentialCheckOptions {
  stateDir?: string
  env?: NodeJS.ProcessEnv
  hasSecret?: ModelRouterOptions['hasSecret']
}

type CredentialSource = Pick<NormalizedProvider, 'id' | 'baseUrl' | 'authCommand' | 'envKey'>

/** Looking up readiness must not materialize a key from the owner's keychain. */
export function hasProviderSecret(provider: CredentialSource, options: ProviderCredentialCheckOptions): boolean {
  const { id, baseUrl, authCommand, envKey } = provider
  if (authCommand) {
    try {
      return options.hasSecret?.(id, baseUrl, authCommand.args[0]) === true
    } catch {
      return false
    }
  }
  if (!envKey || envKey !== environmentKeyFor(id, baseUrl)) return false
  return Boolean((options.env ?? process.env)[envKey]?.trim())
}

/** Only the selected state directory and the three standard provider endpoints participate. */
export function hasConfiguredProviderToken(options: ProviderCredentialCheckOptions = {}): boolean {
  const store = loadProvidersStore(options.stateDir)
  const configured = new Map<string, CredentialSource>(standardCredentials.map(item => [item.id, item]))
  for (const provider of [...(store?.customProviders ?? []), ...(store?.sdkProviders ?? [])]) {
    const id = provider.id.trim().toLowerCase()
    const base = provider.baseUrl ?? configured.get(id)?.baseUrl
    if (!base || provider.enabled === false) {
      configured.delete(id)
      continue
    }
    const baseUrl = normalizeBaseUrl(base, provider.revision)
    const envKey = provider.envKey ?? environmentKeyFor(id, baseUrl)
    configured.set(id, { id, baseUrl, envKey, authCommand: provider.authCommand })
  }
  return [...configured.values()].some(provider => hasProviderSecret(provider, options))
}
