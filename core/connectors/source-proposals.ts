import type { McpSourceMapping, SourceConfigField, SourceDeclaration } from './declarative-source-schema.ts'
import type { SecretVault } from '../security/vault.ts'
import { DEFAULT_HISTORY_SCAN_BUDGET, type DeclarativeSourceRegistry, type RegisteredDeclaredSource } from './declarative-source.ts'
import type { GenericSourceDrivers } from './generic-sources.ts'
import type { McpSourceService } from './mcp-source.ts'
import { assertScopedSourceVaultKey } from './network-safety.ts'

/** The owner's answer when they approve: what they typed, and whether recent history may be read. */
export interface SourceApproval {
  readonly fields: Readonly<Record<string, unknown>>
  readonly history: 'approved' | 'declined'
}

/** The source could not be reached or read as described. Nothing was enabled. */
export class SourceSampleError extends Error {}

/** Written by the host from what will actually run, because the agent's own words are not what the owner approves. */
function describe({ transport, risk }: SourceDeclaration, mapping: McpSourceMapping | undefined): string {
  if (mapping) {
    const { endpoint } = mapping
    const where = endpoint.kind === 'stdio' ? `Runs "${[endpoint.command, ...endpoint.args].join(' ')}" on this Mac, in a sandbox` : `Connects to ${endpoint.url}`
    return `${where}, and calls only its read-only tool "${mapping.toolName}".`
  }
  switch (transport) {
    case 'http_poll': return `Reads a feed from ${risk.allowedDomains.join(', ')}.`
    case 'local_file': return 'Reads one file on this Mac.'
    case 'webhook': return 'Accepts signed deliveries on this Mac.'
    case 'cron_synthetic': return 'Adds an item on a schedule. Connects to nothing.'
    default: return risk.note
  }
}

/** Every secret the mapping refers to becomes a field the owner fills in. The agent only ever names it. */
function secretFields(sourceId: string, mapping: McpSourceMapping | undefined, declared: readonly SourceConfigField[]): SourceConfigField[] {
  if (!mapping) return []
  const { endpoint } = mapping
  const named = endpoint.kind === 'stdio' ? endpoint.secretEnvVaultKeys : endpoint.secretHeaderVaultKeys
  return Object.entries(named ?? {}).flatMap(([label, vaultKey]): SourceConfigField[] => {
    const key = assertScopedSourceVaultKey(sourceId, vaultKey).slice(`source/${sourceId}/`.length)
    return declared.some(field => field.key === key) ? [] : [{ key, label, kind: 'secret', required: true, secret: true }]
  })
}

/**
 * Put a source in front of the owner. It is switched off, connects to nothing and holds no secret until they approve it,
 * so an agent can do this on its own.
 */
export function proposeSource(registry: DeclarativeSourceRegistry, owner: string, declaration: SourceDeclaration, mapping?: McpSourceMapping): { source: RegisteredDeclaredSource; lastFailure?: string } {
  if (declaration.origin === 'builtin' || declaration.transport === 'builtin_connector') throw new Error('Built-in sources are connected from the source list')
  if ((declaration.transport === 'mcp_readonly_tool') !== Boolean(mapping)) throw new Error('An MCP source needs a mapping, and only an MCP source has one')
  if (mapping && mapping.sourceId !== declaration.id) throw new Error('Declaration and mapping describe different sources')
  const lastFailure = registry.get(owner, declaration.id)?.sampleVerification?.failureReason
  const source = registry.propose(owner, {
    ...declaration,
    configFields: [...declaration.configFields, ...secretFields(declaration.id, mapping, declaration.configFields)],
    risk: { ...declaration.risk, note: `${describe(declaration, mapping)} ${declaration.risk.note}`.slice(0, 1_024) },
    trusted: false,
    sessionProjection: declaration.sessionProjection ?? { unit: 'per-connection', surface: 'builtin:feed', supportsOutboundReply: false, supportedActions: [] },
    initialHistoryBudget: declaration.initialHistoryBudget ?? DEFAULT_HISTORY_SCAN_BUDGET,
  }, mapping)
  return { source, ...(lastFailure ? { lastFailure } : {}) }
}

/**
 * What happens once the owner approves a proposal in their client, typing any secret there: the host tries the source,
 * and only one that returned what it promised is switched on.
 */
export class SourceApprovals {
  private readonly registry: DeclarativeSourceRegistry
  private readonly mcp: McpSourceService
  private readonly generic: GenericSourceDrivers
  private readonly vault?: SecretVault

  constructor(deps: { registry: DeclarativeSourceRegistry; mcp: McpSourceService; generic: GenericSourceDrivers; vault?: SecretVault }) {
    this.registry = deps.registry
    this.mcp = deps.mcp
    this.generic = deps.generic
    this.vault = deps.vault
  }

  async approve(owner: string, sourceId: string, { fields, history }: SourceApproval): Promise<RegisteredDeclaredSource> {
    const proposal = this.registry.get(owner, sourceId)
    if (!proposal?.proposed) throw new Error('Invalid approval: there is no such proposal')
    const { declaration, mcpMapping } = proposal
    const config: Record<string, unknown> = {}, secrets: Record<string, string> = {}
    for (const field of declaration.configFields) {
      const value = fields[field.key]
      if (value === undefined || value === '') continue
      if (field.secret || field.kind === 'secret') secrets[field.key] = String(value)
      else config[field.key] = value
    }
    try {
      if (mcpMapping) await this.mcp.registerSource({ owner, declaration, mapping: mcpMapping, config, secrets })
      else {
        // Saved switched off, so a sample can be read with the owner's settings before anything depends on it.
        this.registry.register({ owner, declaration, config, secrets, enabled: false, ...(this.vault ? { vault: this.vault } : {}) })
        await this.generic.sample(owner, sourceId)
        this.registry.accept(owner, sourceId)
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.registry.recordFailure(owner, sourceId, reason)
      throw new SourceSampleError(reason)
    }
    return this.registry.recordHistoryConsent(owner, sourceId, history)!
  }
}
