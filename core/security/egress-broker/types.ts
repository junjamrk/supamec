import type { Server } from 'node:http'
import type { Duplex, Readable } from 'node:stream'
import type { SessionTokenClaims } from '../session-token.ts'
import type { SecretVault } from '../vault.ts'
import type { EphemeralCaAuthority } from './ephemeral-ca.ts'

export interface CredentialLookupContext {
  claims: SessionTokenClaims
  host: string
  rule: CredentialRule
}

export interface CredentialProvider {
  getSecret(vaultKey: string, ctx: CredentialLookupContext): string | null | Promise<string | null>
}

export interface CredentialRule {
  id?: string
  hostPattern: string
  vaultKey: string
  placeholderValue?: string
  placeholderPrefix?: string
  sourceHeader?: string
  targetHeader?: string
  headerPrefix?: string
  requiredTool?: string
  requiredScope?: string
  injectWithoutPlaceholder?: boolean
  stripHeaders?: readonly string[]
}

export interface UpstreamForwardRequest {
  method: string
  url: string
  targetHost: string
  targetPort: number
  headers: Record<string, string | string[]>
  body: Buffer
  claims?: SessionTokenClaims
  pinnedIps?: readonly string[]
  pinnedIp?: string
}

export interface UpstreamForwardResponse {
  statusCode: number
  headers?: Record<string, string | string[]>
  body: Buffer | string
  stream?: Readable
}

export type UpstreamHandler = (req: UpstreamForwardRequest) => Promise<UpstreamForwardResponse>
export type ConnectTunnelHandler = (host: string, port: number, pinnedIps?: readonly string[]) => Promise<Duplex>
export type DnsResolver = (hostname: string) => Promise<string[]>

export interface EgressAuditEntry {
  timestamp: string
  method: string
  targetHost: string
  targetPort: number
  path?: string
  decision: 'allow' | 'deny'
  statusCode: number
  reason: string
  sessionId?: string
  runId?: string
  owner?: string
  credentialInjected: boolean
  credentialRuleId?: string
  pinnedIp?: string
}

export interface EgressBrokerOptions {
  socketPath: string
  allowedDomains: readonly string[]
  packAuthorizedDomains?: readonly string[]
  isolatedDomainExclusions?: readonly string[]
  deniedDomains?: readonly string[]
  allowedConnectPorts?: readonly number[]
  listenHost?: string
  listenPort?: number
  tlsMitm?: boolean | 'credentials_only'
  requireSniMatch?: boolean
  caCertDir?: string
  vault?: SecretVault
  credentialProvider?: CredentialProvider
  credentialRules?: readonly CredentialRule[]
  sessionTokenSecret?: string
  requireSessionToken?: boolean
  nowSeconds?: () => number
  upstreamHandler?: UpstreamHandler
  connectHandler?: ConnectTunnelHandler
  dnsResolver?: DnsResolver
  checkDnsPrivateIp?: boolean
  requestTimeoutMs?: number
  maxBodyBytes?: number
  maxResponseBytes?: number
  maxAuditEntries?: number
}

export type BrokerAuthResult =
  | { ok: true; claims?: SessionTokenClaims }
  | { ok: false; statusCode: number; reason: string }

export interface BrokerDomainPolicyResult {
  allowed: boolean
  reason: string
  normalizedHost: string | null
  pinnedIps?: string[]
}

export type BrokerCredentialInjectionResult =
  | {
      ok: true
      extraStripHeaders: string[]
      injectedHeaders: Record<string, string>
      injectedSecrets: string[]
      credentialInjected: boolean
      credentialRuleId?: string
    }
  | {
      ok: false
      statusCode: number
      reason: string
    }

export interface BrokerPolicyConfig {
  allowedDomains: readonly string[]
  packAuthorizedDomains: readonly string[]
  isolatedDomainExclusions: readonly string[]
  deniedDomains: readonly string[]
  checkDnsPrivateIp: boolean
  dnsResolver: DnsResolver
  sessionTokenSecret: string | undefined
  requireSessionToken: boolean
  nowSeconds: () => number
  credentialRules: readonly CredentialRule[]
  credentialProvider: CredentialProvider | null
}

export interface BrokerHandlerContext extends BrokerPolicyConfig {
  allowedConnectPorts: ReadonlySet<number>
  requireSniMatch: boolean
  ephemeralCa: EphemeralCaAuthority
  upstreamHandler: UpstreamHandler
  connectHandler: ConnectTunnelHandler
  maxBodyBytes: number
  maxResponseBytes: number
  openSockets: Set<Duplex>
  openUpstreamSockets: Set<Duplex>
  tlsSocketMeta: WeakMap<
    object,
    { host: string; port: number; claims?: SessionTokenClaims; pinnedIps?: readonly string[] }
  >
  recordAudit: (entry: EgressAuditEntry) => void
  shouldUseTlsMitm: (host: string) => boolean
  ensureMitmHttpServer: () => Server
}
