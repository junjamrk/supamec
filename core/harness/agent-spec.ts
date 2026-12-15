import { immutableSet } from '../sdk/collections.ts'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { sendModes } from '../domain.ts'
import {
  RUNTIME_SENSITIVITIES,
  SANDBOX_TIERS,
  WORKSPACE_MODES,
  WORKSPACE_PERMISSIONS,
  type RuntimeSensitivity,
  type SandboxTier,
  type WorkspaceMode,
  type WorkspacePermission,
} from '../runtime/types.ts'

export {
  RUNTIME_SENSITIVITIES,
  SANDBOX_TIERS,
  WORKSPACE_MODES,
  WORKSPACE_PERMISSIONS,
  type RuntimeSensitivity,
  type SandboxTier,
  type WorkspaceMode,
  type WorkspacePermission,
}

export const PROVIDER_CEILINGS = RUNTIME_SENSITIVITIES
export type ProviderCeiling = RuntimeSensitivity
export const providerCeilingSchema = z.enum(PROVIDER_CEILINGS)
export const sandboxTierSchema = z.enum(SANDBOX_TIERS)
export const workspaceModeSchema = z.enum(WORKSPACE_MODES)
export const workspacePermissionSchema = z.enum(WORKSPACE_PERMISSIONS)

export const AGENT_EFFORTS = ['low', 'medium', 'high', 'max'] as const
export type AgentEffort = (typeof AGENT_EFFORTS)[number]
export const agentEffortSchema = z.enum(AGENT_EFFORTS)

export const AGENT_MEMORY_SCOPES = ['owner', 'work', 'run', 'none'] as const
export type CanonicalAgentMemoryScope = (typeof AGENT_MEMORY_SCOPES)[number]

const EXTERNAL_CLI_RUNTIMES = immutableSet(['codex', 'claude', 'opencode', 'acp', 'pty', 'microvm'])

function isExternalRuntimeId(runtimeId?: string | null): boolean {
  const clean = (runtimeId ?? '').trim().toLowerCase()
  if (!clean) return false
  const canonical = clean.includes(':') ? clean.slice(clean.lastIndexOf(':') + 1) : clean
  return EXTERNAL_CLI_RUNTIMES.has(canonical)
}

export function normalizeAgentMemoryScope(
  raw: string | null | undefined,
  opts: { runtimeId?: string | null; isExternal?: boolean } = {},
): string {
  const clean = (raw ?? '').trim().toLowerCase()
  let normalized = 'work'
  if (!clean || clean === 'shared' || clean === 'work') normalized = 'work'
  else if (clean === 'isolated' || clean === 'none') normalized = 'none'
  else if (clean === 'owner' || clean === 'run') normalized = clean
  else if (clean.startsWith('project:') && clean.length > 'project:'.length) {
    normalized = (raw ?? '').trim()
  }
  if (normalized === 'owner' && (opts.isExternal === true || isExternalRuntimeId(opts.runtimeId))) {
    return 'work'
  }
  return normalized
}

export function resolveEffectiveMemoryScope(
  raw: string | null | undefined,
  opts: { isExternal?: boolean } = {},
): { scope: CanonicalAgentMemoryScope; projectSlug?: string } {
  const normalized = normalizeAgentMemoryScope(raw)
  if (normalized === 'none') return { scope: 'none' }
  if (normalized === 'run') return { scope: 'run' }
  if (normalized === 'owner') {
    return { scope: opts.isExternal ? 'work' : 'owner' }
  }
  if (normalized.toLowerCase().startsWith('project:')) {
    const projectSlug = normalized.slice('project:'.length).trim()
    return { scope: 'work', ...(projectSlug ? { projectSlug } : {}) }
  }
  return { scope: 'work' }
}

export const agentMemoryScopeSchema = z.string().trim().min(1).refine(
  (v) => /^(?:owner|work|run|none|isolated|shared|project:[a-zA-Z0-9._/-]+)$/iu.test(v),
  { message: "memoryScope must be one of 'owner', 'work', 'run', 'none' (or legacy 'isolated'/'shared' / 'project:<slug>')" },
).transform((v) => normalizeAgentMemoryScope(v))

export const agentSpecBudgetSchema = z.object({
  maxTokens: z.number().int().min(0).optional(),
  maxTurns: z.number().int().min(1).optional(),
  timeoutMs: z.number().int().min(1).optional(),
  maxCostUsd: z.number().nonnegative().optional(),
}).passthrough()
export type AgentSpecBudget = z.infer<typeof agentSpecBudgetSchema>

export const agentSpecEgressSchema = z.object({
  allowedDomains: z.array(z.string().trim().min(1)).default([]),
  secrets: z.array(z.string().trim().min(1)).default([]),
}).strict()
export type AgentSpecEgress = z.infer<typeof agentSpecEgressSchema>

/**
 * Single Zod source of truth for AgentSpec (all 30 fields including v4 `effort` and `egress`).
 * Generates HTTP POST/PATCH schemas, `define_agent` tool params, YAML frontmatter normalization,
 * and `core/harness/agent-spec.schema.json`.
 */
export const agentSpecSchema = z.object({
  specId: z.string().min(1),
  owner: z.string().min(1),
  name: z.string().min(1),
  role: z.string().min(1),
  runtimeId: z.string().min(1),
  model: z.string(),
  sandboxTier: sandboxTierSchema,
  maxSensitivity: providerCeilingSchema,
  systemPrompt: z.string(),
  tools: z.array(z.string()),
  avatar: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  command: z.string().nullable().optional(),
  args: z.array(z.string()).optional(),
  workspaceMode: workspaceModeSchema.optional(),
  defaultCwd: z.string().nullable().optional(),
  workspacePermission: z.string().optional(),
  memoryScope: agentMemoryScopeSchema.optional(),
  sendMode: z.enum(sendModes).optional(),
  budget: agentSpecBudgetSchema.nullable().optional(),
  toolsDeny: z.array(z.string()).optional(),
  mcpServers: z.array(z.unknown()).optional(),
  skills: z.array(z.string()).optional(),
  triggers: z.array(z.unknown()).optional(),
  dailyCheckins: z.boolean().optional(),
  effort: agentEffortSchema.optional(),
  egress: agentSpecEgressSchema.nullable().optional(),
  enabled: z.boolean().default(true),
  contentSha256: z.string().nullable().optional(),
  sourcePath: z.string().nullable().optional(),
  deletedAt: z.number().int().nullable().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type AgentSpec = z.infer<typeof agentSpecSchema>

export type AgentSpecSeed = Omit<AgentSpec, 'owner' | 'enabled' | 'createdAt' | 'updatedAt'> & {
  owner?: string
  enabled?: boolean
  createdAt?: number
  updatedAt?: number
}

const agentSpecBilingualPatchFields = {
  spec_id: z.string().trim().min(1).optional(),
  specId: agentSpecSchema.shape.specId.optional(),
  name: z.string().trim().min(1).max(160).optional(),
  role: z.string().trim().min(1).max(120).optional(),
  runtime_id: z.string().trim().min(1).optional(),
  runtimeId: z.string().trim().min(1).optional(),
  model: z.string().trim().max(160).optional(),
  sandbox_tier: sandboxTierSchema.optional(),
  sandboxTier: sandboxTierSchema.optional(),
  max_sensitivity: providerCeilingSchema.optional(),
  maxSensitivity: providerCeilingSchema.optional(),
  system_prompt: z.string().max(16_000).optional(),
  systemPrompt: z.string().max(16_000).optional(),
  tools: z.array(z.string().trim().min(1)).optional(),
  avatar: agentSpecSchema.shape.avatar,
  description: agentSpecSchema.shape.description,
  command: agentSpecSchema.shape.command,
  args: z.array(z.string()).optional(),
  workspace_mode: workspaceModeSchema.optional(),
  workspaceMode: workspaceModeSchema.optional(),
  default_cwd: agentSpecSchema.shape.defaultCwd,
  defaultCwd: agentSpecSchema.shape.defaultCwd,
  workspace_permission: z.string().trim().min(1).max(64).optional(),
  workspacePermission: z.string().trim().min(1).max(64).optional(),
  memory_scope: agentMemoryScopeSchema.optional(),
  memoryScope: agentMemoryScopeSchema.optional(),
  send_mode: z.enum(sendModes).optional(),
  sendMode: z.enum(sendModes).optional(),
  budget: agentSpecBudgetSchema.nullable().optional(),
  tools_deny: z.array(z.string().trim().min(1)).optional(),
  toolsDeny: z.array(z.string().trim().min(1)).optional(),
  mcp_servers: z.array(z.unknown()).optional(),
  mcpServers: z.array(z.unknown()).optional(),
  skills: z.array(z.string().trim().min(1)).optional(),
  triggers: z.array(z.unknown()).optional(),
  daily_checkins: z.boolean().optional(),
  dailyCheckins: z.boolean().optional(),
  effort: agentEffortSchema.optional(),
  enabled: z.boolean().optional(),
  egress: z.object({
    allowedDomains: z.array(z.string().trim().min(1)).optional(),
    allowed_domains: z.array(z.string().trim().min(1)).optional(),
    secrets: z.array(z.string().trim().min(1)).optional(),
  }).strict().nullable().optional(),
}

export const agentSpecHttpUpsertSchema = z.object({
  ...agentSpecBilingualPatchFields,
  name: z.string().trim().min(1).max(160),
  role: z.string().trim().min(1).max(120),
}).strict().refine(
  v => Boolean(v.runtime_id ?? v.runtimeId),
  { message: 'runtime_id or runtimeId is required' },
)

export const agentSpecHttpPatchSchema = z.object(agentSpecBilingualPatchFields).strict()

export const defineAgentToolSchema = z.object({
  specId: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1),
  role: z.string().trim().min(1),
  runtimeId: z.string().trim().min(1),
  model: z.string().trim().optional(),
  sandboxTier: sandboxTierSchema.default('seatbelt_ro'),
  maxSensitivity: providerCeilingSchema.default('normal'),
  systemPrompt: z.string().default(''),
  tools: z.array(z.string().trim().min(1)).default([]),
  avatar: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  command: z.string().nullable().optional(),
  args: z.array(z.string()).optional(),
  workspaceMode: workspaceModeSchema.optional(),
  defaultCwd: z.string().nullable().optional(),
  workspacePermission: z.string().optional(),
  memoryScope: agentMemoryScopeSchema.optional(),
  sendMode: z.enum(sendModes).optional(),
  budget: agentSpecBudgetSchema.nullable().optional(),
  toolsDeny: z.array(z.string().trim().min(1)).optional(),
  mcpServers: z.array(z.unknown()).optional(),
  skills: z.array(z.string().trim().min(1)).optional(),
  triggers: z.array(z.unknown()).optional(),
  dailyCheckins: z.boolean().optional(),
  effort: agentEffortSchema.optional(),
  enabled: z.boolean().optional(),
  egress: agentSpecEgressSchema.nullable().optional(),
}).strict()
export type DefineAgentToolInput = z.infer<typeof defineAgentToolSchema>

export function normalizeEgressInput(
  raw: { allowedDomains?: string[]; allowed_domains?: string[]; secrets?: string[] } | null | undefined,
): AgentSpecEgress | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  return agentSpecEgressSchema.parse({
    allowedDomains: raw.allowedDomains ?? raw.allowed_domains ?? [],
    secrets: raw.secrets ?? [],
  })
}

export function normalizeAgentSpecFrontmatter(
  fm: Record<string, unknown>,
  body: string,
  opts: { fallbackSpecId?: string; defaultOwner?: string; nowMs?: number } = {},
): AgentSpec {
  const now = opts.nowMs ?? Date.now()
  const str = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = fm[k]
      if (typeof v === 'string' && v.trim().length > 0) return v.trim()
    }
    return undefined
  }
  const optNullableStr = (...keys: string[]): string | null | undefined => {
    for (const k of keys) {
      if (!(k in fm)) continue
      const v = fm[k]
      if (v === null) return null
      if (typeof v === 'string') return v.trim() || null
    }
    return undefined
  }
  const strArr = (...keys: string[]): string[] => {
    for (const k of keys) {
      const v = fm[k]
      if (Array.isArray(v)) {
        return v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim())
      }
    }
    return []
  }
  const rawArr = (...keys: string[]): unknown[] => {
    for (const k of keys) {
      const v = fm[k]
      if (Array.isArray(v)) return v
    }
    return []
  }
  const ts = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = fm[k]
      if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return v
      if (typeof v === 'string' && v.trim().length > 0) {
        const n = Number(v)
        if (Number.isSafeInteger(n) && n >= 0) return n
        const parsed = Date.parse(v)
        if (Number.isFinite(parsed)) return Math.floor(parsed)
      }
    }
    return undefined
  }

  const rawEgress = fm.egress
  const egress = rawEgress && typeof rawEgress === 'object' && !Array.isArray(rawEgress)
    ? normalizeEgressInput(rawEgress as { allowedDomains?: string[]; allowed_domains?: string[]; secrets?: string[] })
    : undefined

  const rawEnabled = fm.enabled
  const enabled =
    typeof rawEnabled === 'boolean'
      ? rawEnabled
      : typeof rawEnabled === 'string'
        ? !['false', '0', 'no', 'off'].includes(rawEnabled.trim().toLowerCase())
        : typeof rawEnabled === 'number'
          ? rawEnabled !== 0
          : true

  const updatedAt = ts('updated_at', 'updatedAt') ?? now
  const createdAt = ts('created_at', 'createdAt') ?? updatedAt

  const resolvedRuntimeId = str('runtime_id', 'runtimeId') ?? 'internal'
  return agentSpecSchema.parse({
    specId: str('spec_id', 'specId', 'id') ?? opts.fallbackSpecId ?? '',
    owner: str('owner') ?? opts.defaultOwner ?? 'owner',
    name: str('name') ?? opts.fallbackSpecId ?? 'Unnamed Agent',
    role: str('role') ?? 'worker',
    runtimeId: resolvedRuntimeId,
    model: str('model') ?? '',
    sandboxTier: str('sandbox_tier', 'sandboxTier') ?? 'seatbelt_ro',
    maxSensitivity: str('max_sensitivity', 'maxSensitivity') ?? 'normal',
    systemPrompt: body,
    tools: strArr('tools'),
    avatar: optNullableStr('avatar') ?? null,
    description: optNullableStr('description') ?? null,
    command: optNullableStr('command') ?? null,
    args: strArr('args'),
    workspaceMode: str('workspace_mode', 'workspaceMode') ?? 'inherit',
    defaultCwd: optNullableStr('default_cwd', 'defaultCwd') ?? null,
    workspacePermission: str('workspace_permission', 'workspacePermission') ?? 'ask',
    memoryScope: normalizeAgentMemoryScope(str('memory_scope', 'memoryScope'), { runtimeId: resolvedRuntimeId }),
    sendMode: str('send_mode', 'sendMode') ?? 'default',
    budget: fm.budget && typeof fm.budget === 'object' && !Array.isArray(fm.budget) ? fm.budget : null,
    toolsDeny: strArr('tools_deny', 'toolsDeny'),
    mcpServers: rawArr('mcp_servers', 'mcpServers'),
    skills: strArr('skills'),
    triggers: rawArr('triggers'),
    dailyCheckins: Boolean(fm.daily_checkins ?? fm.dailyCheckins ?? false),
    effort: str('effort') ?? 'medium',
    enabled,
    ...(egress !== undefined ? { egress } : {}),
    contentSha256: optNullableStr('content_sha256', 'contentSha256') ?? null,
    sourcePath: optNullableStr('source_path', 'sourcePath') ?? null,
    deletedAt: ts('deleted_at', 'deletedAt') ?? null,
    createdAt,
    updatedAt,
  })
}

export function toAgentSpecFrontmatter(spec: AgentSpec): Record<string, unknown> {
  const fm: Record<string, unknown> = {
    spec_id: spec.specId,
    owner: spec.owner,
    name: spec.name,
    role: spec.role,
    runtime_id: spec.runtimeId,
    model: spec.model,
    sandbox_tier: spec.sandboxTier,
    max_sensitivity: spec.maxSensitivity,
    tools: spec.tools,
    workspace_mode: spec.workspaceMode ?? 'inherit',
    workspace_permission: spec.workspacePermission ?? 'ask',
    memory_scope: normalizeAgentMemoryScope(spec.memoryScope),
    send_mode: spec.sendMode ?? 'default',
    daily_checkins: Boolean(spec.dailyCheckins),
    effort: spec.effort ?? 'medium',
    enabled: spec.enabled ?? true,
    updated_at: new Date(spec.updatedAt).toISOString(),
  }
  if (spec.avatar) fm.avatar = spec.avatar
  if (spec.description) fm.description = spec.description
  if (spec.command) fm.command = spec.command
  if (spec.args && spec.args.length > 0) fm.args = spec.args
  if (spec.defaultCwd) fm.default_cwd = spec.defaultCwd
  if (spec.budget) fm.budget = spec.budget
  if (spec.toolsDeny && spec.toolsDeny.length > 0) fm.tools_deny = spec.toolsDeny
  if (spec.mcpServers && spec.mcpServers.length > 0) fm.mcp_servers = spec.mcpServers
  if (spec.skills && spec.skills.length > 0) fm.skills = spec.skills
  if (spec.triggers && spec.triggers.length > 0) fm.triggers = spec.triggers
  if (spec.egress) {
    fm.egress = {
      allowed_domains: spec.egress.allowedDomains,
      secrets: spec.egress.secrets,
    }
  }
  if (spec.deletedAt != null) fm.deleted_at = new Date(spec.deletedAt).toISOString()
  return fm
}

function sortJsonKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonKeys)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortJsonKeys((value as Record<string, unknown>)[key])
    }
    return out
  }
  return value
}

export function exportAgentSpecJsonSchema(): Record<string, unknown> {
  const raw = zodToJsonSchema(agentSpecSchema, {
    name: 'AgentSpec',
    $refStrategy: 'none',
  }) as Record<string, unknown>
  return sortJsonKeys(raw) as Record<string, unknown>
}
