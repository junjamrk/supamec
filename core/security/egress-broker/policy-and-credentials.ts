import { isLegacyCredentialPlaceholder, normalizeMecHeaders } from '../../bootstrap/legacy-compat.ts'
import type { IncomingHttpHeaders } from 'node:http'
import { isIP } from 'node:net'
import { verifySessionToken, type SessionTokenClaims } from '../session-token.ts'
import { defaultDnsResolver } from './upstream-transport.ts'
import {
  extractPlaceholderCandidate,
  extractSessionTokenFlexible,
  headerAsString,
  isPrivateOrLoopbackHost,
  matchesAllowlistPattern,
  matchesDomainPattern,
  normalizeTargetHost,
} from './network-policy.ts'
import type {
  BrokerAuthResult,
  BrokerCredentialInjectionResult,
  BrokerDomainPolicyResult,
  BrokerPolicyConfig,
  CredentialRule,
} from './types.ts'

export async function evaluateBrokerDomainPolicy(
  cfg: Pick<
    BrokerPolicyConfig,
    'allowedDomains' | 'packAuthorizedDomains' | 'isolatedDomainExclusions' | 'deniedDomains' | 'checkDnsPrivateIp' | 'dnsResolver'
  >,
  host: string,
  claims?: SessionTokenClaims,
): Promise<BrokerDomainPolicyResult> {
  const normalizedHost = normalizeTargetHost(host)
  if (!normalizedHost) {
    return { allowed: false, reason: 'invalid_host', normalizedHost: null }
  }

  if (isPrivateOrLoopbackHost(normalizedHost)) {
    return { allowed: false, reason: 'private_or_loopback_blocked', normalizedHost }
  }

  if (cfg.deniedDomains.some((p) => matchesDomainPattern(normalizedHost, p))) {
    return { allowed: false, reason: 'explicit_denied_domain', normalizedHost }
  }

  const isPackAuthorized = cfg.packAuthorizedDomains.some((p) =>
    matchesAllowlistPattern(normalizedHost, p),
  )

  const isExcluded = cfg.isolatedDomainExclusions.some((p) =>
    matchesDomainPattern(normalizedHost, p),
  )

  if (isExcluded && !isPackAuthorized) {
    return { allowed: false, reason: 'excluded_domain_blocked', normalizedHost }
  }

  // The owner approved an app's domains for that app alone, so its token carries its own allowlist
  // and neither needs nor gets the domains allowed for the rest of Core.
  const isAllowlisted = claims?.appEgress !== undefined
    ? (claims.allowedDomains ?? []).some((p) => matchesAllowlistPattern(normalizedHost, p))
    : isPackAuthorized || cfg.allowedDomains.some((p) => matchesAllowlistPattern(normalizedHost, p))

  if (!isAllowlisted) {
    return { allowed: false, reason: 'domain_not_allowlisted', normalizedHost }
  }

  if (claims?.allowedDomains !== undefined) {
    const sessionAllowed = claims.allowedDomains.some((p) =>
      matchesAllowlistPattern(normalizedHost, p),
    )
    if (!sessionAllowed) {
      return { allowed: false, reason: 'session_domain_not_allowed', normalizedHost }
    }
  }

  let pinnedIps: string[] | undefined
  if ((cfg.checkDnsPrivateIp || cfg.dnsResolver !== defaultDnsResolver) && isIP(normalizedHost) === 0) {
    try {
      const resolvedIps = await cfg.dnsResolver(normalizedHost)
      if (resolvedIps.length === 0) {
        return { allowed: false, reason: 'dns_resolution_failed', normalizedHost }
      }
      if (cfg.checkDnsPrivateIp && resolvedIps.some((ip) => isPrivateOrLoopbackHost(ip))) {
        return { allowed: false, reason: 'dns_resolved_private_ip_blocked', normalizedHost }
      }
      pinnedIps = [...resolvedIps]
    } catch {
      return { allowed: false, reason: 'dns_resolution_failed', normalizedHost }
    }
  }

  return {
    allowed: true,
    reason: 'allowed',
    normalizedHost,
    ...(pinnedIps ? { pinnedIps } : {}),
  }
}

export function authenticateBrokerRequest(
  cfg: Pick<BrokerPolicyConfig, 'requireSessionToken' | 'sessionTokenSecret' | 'nowSeconds'>,
  headers: IncomingHttpHeaders,
  fallbackClaims?: SessionTokenClaims,
): BrokerAuthResult {
  if (!cfg.requireSessionToken) {
    const token = extractSessionTokenFlexible(headers)
    if (!token || !cfg.sessionTokenSecret) {
      if (fallbackClaims?.maxSensitivity === 'l4') {
        return { ok: false, statusCode: 403, reason: 'l4_taint_egress_blocked' }
      }
      return { ok: true, ...(fallbackClaims ? { claims: fallbackClaims } : {}) }
    }
    const verified = verifySessionToken(token, cfg.sessionTokenSecret, {
      nowSeconds: cfg.nowSeconds(),
      maxAllowedSensitivity: 'unknown',
    })
    if (!verified.ok) {
      if (verified.reason === 'sensitivity_exceeded') {
        return { ok: false, statusCode: 403, reason: 'l4_taint_egress_blocked' }
      }
      return { ok: false, statusCode: 401, reason: `session_token_${verified.reason}` }
    }
    if (verified.claims.maxSensitivity === 'l4') {
      return { ok: false, statusCode: 403, reason: 'l4_taint_egress_blocked' }
    }
    return { ok: true, claims: verified.claims }
  }

  if (!cfg.sessionTokenSecret) {
    return { ok: false, statusCode: 401, reason: 'session_token_missing_secret' }
  }
  const token = extractSessionTokenFlexible(headers)
  if (!token && fallbackClaims) {
    if (fallbackClaims.maxSensitivity === 'l4') {
      return { ok: false, statusCode: 403, reason: 'l4_taint_egress_blocked' }
    }
    return { ok: true, claims: fallbackClaims }
  }
  const verified = verifySessionToken(token, cfg.sessionTokenSecret, {
    nowSeconds: cfg.nowSeconds(),
    maxAllowedSensitivity: 'unknown',
  })
  if (!verified.ok) {
    if (verified.reason === 'sensitivity_exceeded') {
      return { ok: false, statusCode: 403, reason: 'l4_taint_egress_blocked' }
    }
    return { ok: false, statusCode: 401, reason: `session_token_${verified.reason}` }
  }
  if (verified.claims.maxSensitivity === 'l4') {
    return { ok: false, statusCode: 403, reason: 'l4_taint_egress_blocked' }
  }
  return { ok: true, claims: verified.claims }
}

export async function resolveBrokerCredentialInjection(
  cfg: Pick<BrokerPolicyConfig, 'credentialRules' | 'credentialProvider'>,
  targetHost: string,
  headers: IncomingHttpHeaders,
  claims: SessionTokenClaims | undefined,
): Promise<BrokerCredentialInjectionResult> {
  const extraStripHeaders: string[] = []
  const injectedHeaders: Record<string, string> = {}
  const injectedSecrets: string[] = []
  let credentialInjected = false
  let credentialRuleId: string | undefined

  // Third-party code never gets one of the owner's stored keys attached to its requests.
  if (claims?.appEgress) return { ok: true, extraStripHeaders, injectedHeaders, injectedSecrets, credentialInjected }

  normalizeMecHeaders(headers)
  const explicitPlaceholderHeader = headerAsString(headers['x-mec-credential-placeholder'])?.trim()
  const authHeader = headerAsString(headers.authorization)
  const authCandidate = authHeader ? extractPlaceholderCandidate(authHeader) : undefined

  const matchingHostRules = cfg.credentialRules.filter((r) =>
    matchesAllowlistPattern(targetHost, r.hostPattern),
  )

  // Fail closed if child sent an `mec-placeholder-*` or `mec-vault:*` token with no matching rule.
  const genericPlaceholderPresent =
    Boolean(explicitPlaceholderHeader)
    || Boolean(authCandidate && (/^mec-(?:placeholder-|vault:)/i.test(authCandidate) || isLegacyCredentialPlaceholder(authCandidate)))

  let matchedRule: CredentialRule | undefined
  for (const rule of matchingHostRules) {
    const srcHeader = (rule.sourceHeader ?? rule.targetHeader ?? 'authorization').toLowerCase()
    const rawVal = headerAsString(headers[srcHeader])
    const candidate = rawVal ? extractPlaceholderCandidate(rawVal) : explicitPlaceholderHeader

    const matchesPlaceholder = Boolean(
      candidate && (
        (rule.placeholderValue !== undefined && candidate === rule.placeholderValue)
        || (rule.placeholderPrefix !== undefined && candidate.startsWith(rule.placeholderPrefix))
      ),
    )

    if (matchesPlaceholder || (rule.injectWithoutPlaceholder && claims)) {
      matchedRule = rule
      if (matchesPlaceholder) {
        extraStripHeaders.push(srcHeader)
      }
      break
    }
  }

  // Only reject as host mismatch if NO rule matched this targetHost AND the placeholder belongs to another host rule.
  if (!matchedRule) {
    const unmatchedHostPlaceholder = cfg.credentialRules.find((r) => {
      if (matchesAllowlistPattern(targetHost, r.hostPattern)) return false
      const srcHeader = (r.sourceHeader ?? r.targetHeader ?? 'authorization').toLowerCase()
      const rawVal = headerAsString(headers[srcHeader])
      const candidate = rawVal ? extractPlaceholderCandidate(rawVal) : explicitPlaceholderHeader
      if (!candidate) return false
      if (r.placeholderValue && candidate === r.placeholderValue) return true
      if (r.placeholderPrefix && candidate.startsWith(r.placeholderPrefix)) return true
      return false
    })
    if (unmatchedHostPlaceholder) {
      return { ok: false, statusCode: 403, reason: 'credential_host_mismatch' }
    }
  }

  if (!matchedRule && genericPlaceholderPresent) {
    return { ok: false, statusCode: 403, reason: 'credential_placeholder_unmatched' }
  }

  if (!matchedRule) {
    return {
      ok: true,
      extraStripHeaders,
      injectedHeaders,
      injectedSecrets,
      credentialInjected: false,
    }
  }

  if (!claims) {
    return { ok: false, statusCode: 401, reason: 'credential_requires_session_token' }
  }

  if (matchedRule.requiredTool && !claims.allowedTools.includes(matchedRule.requiredTool)) {
    return { ok: false, statusCode: 403, reason: 'credential_tool_not_allowed' }
  }
  if (matchedRule.requiredScope && !(claims.scope ?? []).includes(matchedRule.requiredScope)) {
    return { ok: false, statusCode: 403, reason: 'credential_scope_not_allowed' }
  }
  if (claims.egressAllowedSecrets !== undefined) {
    const secretAllowed =
      claims.egressAllowedSecrets.includes(matchedRule.vaultKey)
      || (matchedRule.id !== undefined && claims.egressAllowedSecrets.includes(matchedRule.id))
    if (!secretAllowed) {
      return { ok: false, statusCode: 403, reason: 'credential_secret_not_allowed' }
    }
  }
  if (!cfg.credentialProvider) {
    return { ok: false, statusCode: 502, reason: 'credential_provider_unconfigured' }
  }

  const secret = await cfg.credentialProvider.getSecret(matchedRule.vaultKey, {
    claims,
    host: targetHost,
    rule: matchedRule,
  })
  if (!secret) {
    return { ok: false, statusCode: 502, reason: 'credential_secret_unavailable' }
  }

  const targetHeader = (matchedRule.targetHeader ?? 'authorization').toLowerCase()
  const prefix = matchedRule.headerPrefix ?? (targetHeader === 'authorization' ? 'Bearer ' : '')
  extraStripHeaders.push(targetHeader)
  if (matchedRule.sourceHeader) {
    extraStripHeaders.push(matchedRule.sourceHeader.toLowerCase())
  }
  if (matchedRule.stripHeaders) {
    for (const h of matchedRule.stripHeaders) {
      extraStripHeaders.push(h.toLowerCase())
    }
  }

  injectedHeaders[targetHeader] = `${prefix}${secret}`
  injectedSecrets.push(secret)
  credentialInjected = true
  credentialRuleId = matchedRule.id ?? matchedRule.vaultKey

  return {
    ok: true,
    extraStripHeaders,
    injectedHeaders,
    injectedSecrets,
    credentialInjected,
    credentialRuleId,
  }
}
