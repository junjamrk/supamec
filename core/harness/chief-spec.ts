import { createHash } from 'node:crypto'
import type { DecoupledAgentAuthority } from '../contracts/plan-to-nine.ts'
import type { ProvidersStoreSnapshot } from '../model/router.ts'
import { normalizeWorkspacePermission } from '../runtime/types.ts'
import type { AgentSpec } from './agent-spec.ts'
import type { HarnessSession } from './schema.ts'
import type { HarnessStore } from './store.ts'

/**
 * Default Core MCP toolset automatically mounted for Chief across all runtimes (A1),
 * including drafts, matters, clues/canvas, archive search, memory/KB, subagent delegation,
 * and declarative builders for assistants, apps, and sources.
 */
export const CHIEF_DEFAULT_MCP_TOOLS: readonly string[] = Object.freeze([
  // Drafts & outbound proposals
  'create_draft',
  // Matters, obligations & entities
  'list_obligations',
  'list_matters',
  'get_entity_status',
  'ledger_summary',
  // Clues & causal canvas
  'list_clue_frames',
  // Archive search & conversation threads
  'search_events',
  'get_thread',
  // Memory & Knowledge Base
  'query_kb',
  'query_knowledge_base',
  'manage_memory',
  'write_knowledge_page',
  // Subagent delegation & orchestration
  'list_agent_specs',
  'invoke_subagent',
  'harness_spawn',
  'send_message',
  'harness_board',
  'harness_control',
  'harness_status',
  'handoff_to_agent',
  'wait',
  'run_workflow',
  'caps_list',
  // Declarative builders (assistants, apps, sources)
  'define_agent',
  'delete_agent_spec',
  'propose_app_manifest',
  'propose_source_declaration',
])

/**
 * Read-only Desk & KB Core MCP tools granted by default to probed ACP assistants
 * instead of a blanket `toolsDeny: ['*']` (A1).
 */
export const PROGRAM_ASSISTANT_READONLY_TOOLS: readonly string[] = Object.freeze([
  'search_events',
  'get_thread',
  'list_obligations',
  'list_matters',
  'list_clue_frames',
  'get_entity_status',
  'query_kb',
  'query_knowledge_base',
  'harness_status',
  'caps_list',
  'ledger_summary',
])

export function chiefSpecId(owner: string): string {
  return 'chief_' + createHash('sha256').update(owner).digest('hex').slice(0, 24)
}

export function isChiefSpec(spec: Pick<AgentSpec, 'owner' | 'specId'>): boolean {
  return spec.specId === chiefSpecId(spec.owner)
}

/**
 * Decouples Chief delegation power from direct repository filesystem mutations (A1, G4):
 * Chief stays `read_only` on repository files directly while retaining `canDelegate: true`
 * to spawn writable helpers confined to isolated git worktrees.
 */
export function resolveChiefAuthority(
  spec?: Pick<AgentSpec, 'workspacePermission' | 'sandboxTier' | 'maxSensitivity' | 'toolsDeny'> | null,
): DecoupledAgentAuthority {
  const denied = new Set(spec?.toolsDeny ?? [])
  const canDelegate = !denied.has('*') && !denied.has('invoke_subagent') && !denied.has('harness_spawn')
  return {
    workspacePermission: normalizeWorkspacePermission(spec?.workspacePermission) ?? 'read_only',
    canDelegate,
    maxDelegatedWorkspacePermission: 'accept_edits',
    sandboxTier: spec?.sandboxTier ?? 'seatbelt_ro',
    maxSensitivity: spec?.maxSensitivity ?? 'normal',
  }
}

export function canChiefDelegate(
  spec: AgentSpec | null | undefined,
  session: Pick<
    HarnessSession,
    'kind' | 'depth' | 'parentSessionId' | 'abortIntent' | 'state' | 'blockedReason' | 'sessionId'
  >,
  opts: { owner?: string; activelyExecuting?: boolean } = {},
): boolean {
  if (!spec || !spec.enabled || !isChiefSpec(spec)) return false
  if (opts.owner && spec.owner !== opts.owner) return false
  if (session.kind !== 'chief' || session.depth !== 0 || session.parentSessionId || session.abortIntent) return false
  const active =
    session.state === 'running'
    || (session.state === 'blocked' && (session.blockedReason === 'policy_approval_required' || opts.activelyExecuting === true))
  if (!active) return false
  return resolveChiefAuthority(spec).canDelegate
}

export function initialChiefModel(store: ProvidersStoreSnapshot | null): string {
  const role = store?.roleBindings?.chief?.primary ?? store?.roleOverrides?.chief
    ?? store?.roleOverrides?.chat ?? store?.roleOverrides?.deep
  if (role) return `${role.providerId}:${role.model}`
  // A saved connection without a role is not authority to use it for the chief.
  const providers = [...(store?.customProviders ?? []), ...(store?.sdkProviders ?? [])].filter(item => !item.revision)
  const providerId = store?.activeProviderId?.trim() || providers.find(p => p.enabled !== false)?.id
  const provider = providers.find(p => p.id === providerId)
  if (provider?.enabled === false) return ''
  const model = store?.activeModel?.trim() || provider?.defaultModel?.trim()
  return providerId && model ? `${providerId}:${model}` : ''
}

export function seedChiefSpec(store: HarnessStore, owner: string, model: string, nowMs: number): AgentSpec {
  const specId = chiefSpecId(owner)
  return store.runInTransaction(() => {
    const existing = store.getAgentSpec(specId, { includeDeleted: true })
    if (existing && existing.owner !== owner) throw new Error('Chief spec belongs to another owner')
    return existing ?? store.upsertAgentSpec({
      specId, owner, name: 'Mec', role: 'chief', runtimeId: 'internal', model: model.trim(),
      sandboxTier: 'seatbelt_ro', workspacePermission: 'read_only', maxSensitivity: 'normal',
      memoryScope: 'work', autonomy: 'ask', tools: [...CHIEF_DEFAULT_MCP_TOOLS], nowMs,
    })
  })
}
