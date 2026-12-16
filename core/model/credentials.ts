import { execFileSync } from 'node:child_process'
import {
  VAULT_KEY_GATEWAY_API_KEY,
  VAULT_KEY_MODELHUB_BRIDGE_KEY,
  type SecretVault,
} from '../security/vault.ts'
import { loadProvidersStore, readGatewayRuntimeKey } from './router.ts'

export interface ProviderCredentialCheckOptions {
  stateDir?: string
  gatewayDataDir?: string
  gatewayHomeDir?: string
  env?: NodeJS.ProcessEnv
  vault?: SecretVault
  allowAuthCommand?: boolean
}

const STANDARD_PROVIDER_ENV_KEYS = [
  'LOCAL_GATEWAY_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
] as const

const STANDARD_VAULT_PROVIDER_KEYS = [
  VAULT_KEY_GATEWAY_API_KEY,
  VAULT_KEY_MODELHUB_BRIDGE_KEY,
  'openai/api-key',
  'anthropic/api-key',
  'openrouter/api-key',
] as const

function safeVaultHasSecret(vault: SecretVault | undefined, key: string): boolean {
  if (!vault) return false
  try {
    const val = vault.getSecret(key)
    return typeof val === 'string' && val.trim().length > 0
  } catch {
    return false
  }
}

/**
 * Checks whether *any* configured model provider has valid credentials available
 * across `local-gateway` runtime keys, `providers.json` (`customProviders` / `sdkProviders`),
 * standard provider env vars, or the SecretVault.
 */
export function hasConfiguredProviderToken(options: ProviderCredentialCheckOptions = {}): boolean {
  const env = options.env ?? process.env

  // 1. First-party local-gateway runtime key on disk
  if (readGatewayRuntimeKey(options.gatewayDataDir, options.gatewayHomeDir)) {
    return true
  }

  // 2. SecretVault stored provider keys
  for (const vaultKey of STANDARD_VAULT_PROVIDER_KEYS) {
    if (safeVaultHasSecret(options.vault, vaultKey)) {
      return true
    }
  }

  // 3. Standard environment variable API keys
  for (const envKey of STANDARD_PROVIDER_ENV_KEYS) {
    const val = env[envKey]?.trim()
    if (val) return true
  }

  // 4. Configured providers in providers.json (stateDir or default ~/.supamec)
  const storeCandidates = [
    loadProvidersStore(options.stateDir),
    options.stateDir ? loadProvidersStore() : null,
  ]
  for (const store of storeCandidates) {
    if (!store) continue
    const providers = [
      ...(store.customProviders ?? []),
      ...(store.sdkProviders ?? []),
    ]
    for (const provider of providers) {
      if (provider.enabled === false) continue
      if (typeof provider.apiKey === 'string' && provider.apiKey.trim().length > 0) {
        return true
      }
      if (provider.envKey && env[provider.envKey]?.trim()) {
        return true
      }
      if (safeVaultHasSecret(options.vault, `${provider.id}/api-key`) || safeVaultHasSecret(options.vault, provider.id)) {
        return true
      }
      if (options.allowAuthCommand && provider.authCommand?.command) {
        try {
          const out = execFileSync(provider.authCommand.command, provider.authCommand.args ?? [], {
            encoding: 'utf8',
            timeout: provider.authCommand.timeoutMs ?? 2_000,
            stdio: ['ignore', 'pipe', 'ignore'],
          }).trim()
          if (out) return true
        } catch {
          // ignore failing authCommand probe and check next provider
        }
      }
    }
  }

  return false
}
