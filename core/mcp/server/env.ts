import { canonicalMecEnv } from '../../bootstrap/legacy-compat.ts'
import { RuntimeSandboxError } from '../../runtime/sandbox-error.ts'
import { sanitizeChildEnv } from '../../runtime/sandbox/env.ts'

export const MCP_SERVER_NAME = 'mec-core'
export const MCP_SERVER_VERSION = '2.0.0'

const MCP_ADDITIONAL_SECRET_ENV_PATTERNS: readonly RegExp[] = [
  /^MEC_CORE_TOKEN$/i,
  /^AIU_GATEWAY_/i,
  /^SUPERAGENT_VAULT_/i,
  /^KEYCHAIN_/i,
  /^MEC_FIXTURE_TOKEN$/i,
  /VAULT.*(?:SECRET|TOKEN|KEY)/i,
  /(?:SECRET|TOKEN|KEY|COOKIE)/i,
]

export interface CreateSanitizedMcpEnvOptions {
  sensitiveEnvPrefixes?: readonly string[]
  baseEnv?: NodeJS.ProcessEnv
  envAllowlist?: Readonly<Record<string, string>>
  extraEnv?: Readonly<Record<string, string | undefined>>
}

function isSecretMcpEnvKey(key: string, prefixes: readonly string[] = []): boolean {
  return MCP_ADDITIONAL_SECRET_ENV_PATTERNS.some(re => re.test(key))
    || prefixes.some(prefix => prefix.trim() && key.toUpperCase().startsWith(prefix.trim().toUpperCase()))
}

/**
 * Produces a clean environment map for local MCP processes, reusing `sanitizeChildEnv`
 * and additionally stripping Vault, Keychain, pack secrets, and Core API tokens.
 */
export function createSanitizedMcpEnv(options: CreateSanitizedMcpEnvOptions = {}): Record<string, string> {
  const sanitized = sanitizeChildEnv({
    baseEnv: options.baseEnv,
    envAllowlist: options.envAllowlist,
    extraEnv: options.extraEnv,
    runtimeId: 'mcp',
  })

  for (const key of Object.keys(sanitized)) {
    if (isSecretMcpEnvKey(key, options.sensitiveEnvPrefixes)) {
      delete sanitized[key]
    }
  }

  for (const source of [options.envAllowlist, options.extraEnv]) {
    if (!source) continue
    for (const [key, value] of Object.entries(canonicalMecEnv(source))) {
      if (value !== undefined && isSecretMcpEnvKey(key, options.sensitiveEnvPrefixes)) {
        throw new RuntimeSandboxError('policy_violation', {
          runtimeId: 'mcp',
          detail: `Refusing to inject secret env var into MCP environment: ${key}`,
        })
      }
    }
  }

  return sanitized
}
