import { createHash } from 'node:crypto'
import type { ProvidersStoreSnapshot } from '../model/provider-settings.ts'
import { DEFAULT_AGENT } from './agent-binding.ts'
import { normalizeWorkspacePermission } from '../runtime/types.ts'
import { immutableSet } from '../sdk/collections.ts'
import type { RegisteredTool } from '../tools/registry.ts'
import type { AgentSpec } from './agent-spec.ts'
import type { HarnessSession } from './schema.ts'
import type { HarnessStore } from './store/harness-store.ts'
import type { IndependentReviewRequest, IndependentReviewVerdict } from '../outbound/reviewer.ts'
import type { WorkspacePermission, SandboxTier, RuntimeSensitivity } from '../runtime/types.ts'
import type { MatterStatus, MatterReadinessView } from '../personal/matters.ts'
import type { Ref } from '../domain.ts'

export interface IndependentReviewerPort {
  reviewBeforeAutoSend(request: IndependentReviewRequest): Promise<IndependentReviewVerdict>
}

export interface DecoupledAgentAuthority {
  readonly workspacePermission: WorkspacePermission
  readonly canDelegate: boolean
  readonly maxDelegatedWorkspacePermission: WorkspacePermission
  readonly sandboxTier: SandboxTier
  readonly maxSensitivity: RuntimeSensitivity
}

export interface ChiefSurfaceFocus {
  readonly kind: 'session' | 'app' | 'clue_frame'; readonly targetId: string; readonly title: string
  readonly activeTabId?: string; readonly editAppRequested?: boolean; readonly stateSummary?: string
}

export interface FixedTurnContextEnvelope {
  readonly aboutOwnerMarkdown: string
  readonly counterpartMarkdown: string | null
  readonly mattersAndClues: readonly { readonly matterId: string; readonly title: string; readonly status: MatterStatus; readonly clueFrameId: string | null; readonly readiness: MatterReadinessView }[]
  readonly recentMessages: readonly { readonly ref: Ref | string; readonly authorLabel: string; readonly isOwner: boolean; readonly occurredAtIso: string; readonly text: string }[]
  readonly chiefFocus?: ChiefSurfaceFocus
}

/**
 * The tool list earlier versions wrote into the chief's spec when they created it. A saved list also hides
 * every tool added later, so a spec that still holds exactly this list means "the default", like an empty one.
 */
const FORMERLY_SEEDED_TOOLS: readonly string[] = Object.freeze([
  'create_draft', 'list_obligations', 'list_matters', 'get_entity_status', 'ledger_summary', 'list_clue_frames',
  'search_events', 'get_thread', 'query_kb', 'query_knowledge_base', 'manage_memory', 'write_knowledge_page',
  'list_agent_specs', 'invoke_subagent', 'harness_spawn', 'send_message', 'harness_board', 'harness_control',
  'harness_status', 'handoff_to_agent', 'wait', 'run_workflow', 'caps_list', 'define_agent', 'delete_agent_spec',
  'propose_app_manifest', 'propose_source_declaration',
])

/**
 * The tools the chief carries on every turn: to-dos and matters, reading and searching chats, drafting,
 * remembering, looking things up, and sending an assistant. Every other tool it may use, and any tool added
 * later, is reached with `find_tool` and `use_tool`. Each name here is paid for on every step of every turn.
 */
export const CHIEF_CARRIED_TOOLS: ReadonlySet<string> = immutableSet([
  'list_obligations', 'list_matters', 'search_events', 'get_thread', 'create_draft', 'manage_memory', 'query_kb', 'invoke_subagent',
])

/** Splits the tools a session may use into the ones it carries and the ones it looks up. An owner's own list is carried whole. */
export function shelveChiefTools<T extends { name: string }>(
  spec: Pick<AgentSpec, 'owner' | 'specId' | 'tools'> | null | undefined, tools: readonly T[],
): { carried: readonly T[]; shelf: readonly T[] } {
  if (!spec || !usesDefaultChiefTools(spec)) return { carried: tools, shelf: [] }
  return { carried: tools.filter(tool => CHIEF_CARRIED_TOOLS.has(tool.name)), shelf: tools.filter(tool => !CHIEF_CARRIED_TOOLS.has(tool.name)) }
}

/** True when the owner has not chosen the chief's tools, so it gets whatever Core offers at the time of the turn. */
export function usesDefaultChiefTools(spec: Pick<AgentSpec, 'owner' | 'specId' | 'tools'>): boolean {
  if (!isChiefSpec(spec)) return false
  const tools = new Set(spec.tools)
  return tools.size === 0 || (tools.size === FORMERLY_SEEDED_TOOLS.length && FORMERLY_SEEDED_TOOLS.every(t => tools.has(t)))
}

/** A read-only chief dispatches assistants to change files. Tools that write the checkout or run commands are not its own. */
export function isDefaultChiefTool(
  tool: Pick<RegisteredTool, 'sandboxRequirement'> | null | undefined,
  spec: Pick<AgentSpec, 'workspacePermission'>,
): boolean {
  if (tool?.sandboxRequirement !== 'seatbelt_rw' && tool?.sandboxRequirement !== 'microvm') return true
  return (normalizeWorkspacePermission(spec.workspacePermission) ?? 'read_only') !== 'read_only'
}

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
  return ''
}

export function seedChiefSpec(store: HarnessStore, owner: string, model: string, nowMs: number): AgentSpec {
  const specId = chiefSpecId(owner)
  return store.runInTransaction(() => {
    const existing = store.getAgentSpec(specId, { includeDeleted: true })
    if (existing && existing.owner !== owner) throw new Error('Chief spec belongs to another owner')
    return existing ?? store.upsertAgentSpec({
      specId, owner, name: 'Mec', role: 'chief', runtimeId: DEFAULT_AGENT, model: model.trim(),
      sandboxTier: 'seatbelt_ro', workspacePermission: 'read_only', maxSensitivity: 'normal',
      memoryScope: 'work', autonomy: 'ask', tools: [], nowMs,
    })
  })
}
