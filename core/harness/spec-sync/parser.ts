import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import type { SendMode } from '../../domain.ts'
import type { RuntimeSensitivity, SandboxTier } from '../../runtime/adapter.ts'
import { resolveMecPaths } from '../../storage/paths.ts'
import {
  normalizeAgentMemoryScope,
  normalizeAgentSpecFrontmatter,
  toAgentSpecFrontmatter,
  type AgentEffort,
  type AgentSpecEgress,
  type WorkspaceMode as WorkspaceModeV4,
} from '../agent-spec.ts'
import {
  extractCanonicalRuntimeId,
  sandboxTierSchema,
  type AgentSpec,
  type AgentSpecBudget,
  type WorkspaceMode,
} from '../schema.ts'
import { AgentSpecValidationError, type ParsedAgentSpecFile } from './types.ts'

const CONFLICT_FILE_RE = /\.conflict-\d+\.md$/iu
export const SAFE_SPEC_ID_RE = /^[a-zA-Z0-9._-]+$/u

export function defaultAgentsDir(): string {
  return resolveMecPaths().agentsDir
}

export function workspaceAgentsDirFor(workspaceDir: string): string {
  return join(resolve(workspaceDir), '.mec', 'agents')
}

export function isAgentSpecConflictFilename(name: string): boolean {
  return CONFLICT_FILE_RE.test(name)
}

export function validateAgentSpecSandboxTier(
  specId: string,
  runtimeId: string,
  sandboxTier: SandboxTier,
): void {
  const parsedTier = sandboxTierSchema.safeParse(sandboxTier)
  if (!parsedTier.success) {
    throw new AgentSpecValidationError(specId, `Invalid sandboxTier '${String(sandboxTier)}'`)
  }
  const canonical = extractCanonicalRuntimeId(runtimeId)
  if ((canonical === 'pty' || canonical === 'opencode') && sandboxTier !== 'srt' && sandboxTier !== 'seatbelt_egress' && sandboxTier !== 'microvm' && sandboxTier !== 'ssh_remote') {
    throw new AgentSpecValidationError(
      specId,
      `Runtime '${runtimeId}' requires sandboxTier 'srt'/'seatbelt_egress' (or 'microvm'/'ssh_remote'); got '${sandboxTier}'`,
    )
  }
  if ((canonical === 'codex' || canonical === 'claude') && sandboxTier === 'srt') {
    throw new AgentSpecValidationError(
      specId,
      `Runtime '${runtimeId}' must use native sandbox (seatbelt_ro/seatbelt_rw/microvm), never 'srt'`,
    )
  }
}

export function defaultSandboxTierForRuntime(runtimeId: string): SandboxTier {
  const canonical = extractCanonicalRuntimeId(runtimeId)
  if (canonical === 'pty' || canonical === 'opencode') return 'srt'
  if (canonical === 'microvm') return 'microvm'
  return 'seatbelt_ro'
}

export function computeAgentSpecContentSha256(spec: {
  specId: string
  owner: string
  name: string
  role: string
  runtimeId: string
  model?: string
  sandboxTier: SandboxTier
  maxSensitivity?: RuntimeSensitivity
  systemPrompt?: string
  tools?: readonly string[]
  avatar?: string | null
  description?: string | null
  command?: string | null
  args?: readonly string[]
  workspaceMode?: WorkspaceMode | WorkspaceModeV4
  defaultCwd?: string | null
  workspacePermission?: string
  memoryScope?: string
  sendMode?: SendMode
  budget?: AgentSpecBudget | null
  toolsDeny?: readonly string[]
  mcpServers?: readonly unknown[]
  skills?: readonly string[]
  triggers?: readonly unknown[]
  dailyCheckins?: boolean
  effort?: AgentEffort
  enabled?: boolean
  egress?: AgentSpecEgress | null
  deletedAt?: number | null
}): string {
  const canonical = {
    specId: spec.specId,
    owner: spec.owner,
    name: spec.name,
    role: spec.role,
    runtimeId: spec.runtimeId,
    model: spec.model ?? '',
    sandboxTier: spec.sandboxTier,
    maxSensitivity: spec.maxSensitivity ?? 'normal',
    systemPrompt: (spec.systemPrompt ?? '').replace(/\r\n?/gu, '\n').trim(),
    tools: [...(spec.tools ?? [])],
    avatar: spec.avatar ?? null,
    description: spec.description ?? null,
    command: spec.command ?? null,
    args: [...(spec.args ?? [])],
    workspaceMode: spec.workspaceMode ?? 'inherit',
    defaultCwd: spec.defaultCwd ?? null,
    workspacePermission: spec.workspacePermission ?? 'ask',
    memoryScope: normalizeAgentMemoryScope(spec.memoryScope),
    sendMode: spec.sendMode ?? 'default',
    budget: spec.budget ?? null,
    toolsDeny: [...(spec.toolsDeny ?? [])],
    mcpServers: [...(spec.mcpServers ?? [])],
    skills: [...(spec.skills ?? [])],
    triggers: [...(spec.triggers ?? [])],
    dailyCheckins: Boolean(spec.dailyCheckins),
    effort: spec.effort ?? 'medium',
    enabled: spec.enabled ?? true,
    egress: spec.egress ?? { allowedDomains: [], secrets: [] },
    deletedAt: spec.deletedAt ?? null,
  }
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

function splitFrontmatter(markdown: string): { frontmatter: Record<string, unknown>; body: string } {
  const normalized = markdown.replace(/\r\n?/gu, '\n')
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/u.exec(normalized)
  if (!match) {
    return { frontmatter: {}, body: normalized.trim() }
  }
  const rawYaml = match[1] ?? ''
  const body = (match[2] ?? '').trim()
  const parsed = parseYaml(rawYaml)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { frontmatter: {}, body }
  }
  return { frontmatter: parsed as Record<string, unknown>, body }
}

export function parseSpecMarkdown(
  markdown: string,
  opts: { fallbackSpecId?: string; defaultOwner?: string; mtimeMs?: number } = {},
): ParsedAgentSpecFile {
  const { frontmatter: fm, body } = splitFrontmatter(markdown)
  const rawSpecId =
    (typeof fm.spec_id === 'string' ? fm.spec_id.trim() : '') ||
    (typeof fm.specId === 'string' ? fm.specId.trim() : '') ||
    (typeof fm.id === 'string' ? fm.id.trim() : '') ||
    opts.fallbackSpecId?.trim() ||
    ''
  if (!rawSpecId || !SAFE_SPEC_ID_RE.test(rawSpecId)) {
    throw new AgentSpecValidationError(rawSpecId || '<unknown>', `Invalid or missing spec_id '${rawSpecId}'`)
  }

  const runtimeId =
    (typeof fm.runtime_id === 'string' && fm.runtime_id.trim()) ||
    (typeof fm.runtimeId === 'string' && fm.runtimeId.trim()) ||
    'internal'

  const hasExplicitTier =
    (typeof fm.sandbox_tier === 'string' && fm.sandbox_tier.trim().length > 0) ||
    (typeof fm.sandboxTier === 'string' && fm.sandboxTier.trim().length > 0)

  const augmentedFm: Record<string, unknown> = {
    ...fm,
    spec_id: rawSpecId,
    ...(typeof fm.name !== 'string' || !fm.name.trim() ? { name: rawSpecId } : {}),
    ...(!hasExplicitTier ? { sandbox_tier: defaultSandboxTierForRuntime(runtimeId) } : {}),
  }

  const nowFallback = opts.mtimeMs !== undefined ? Math.floor(opts.mtimeMs) : Date.now()
  let normalizedSpec
  try {
    normalizedSpec = normalizeAgentSpecFrontmatter(augmentedFm, body, {
      fallbackSpecId: rawSpecId,
      defaultOwner: opts.defaultOwner ?? 'owner',
      nowMs: nowFallback,
    })
  } catch (err) {
    throw new AgentSpecValidationError(
      rawSpecId,
      err instanceof Error ? err.message : String(err),
    )
  }

  validateAgentSpecSandboxTier(normalizedSpec.specId, normalizedSpec.runtimeId, normalizedSpec.sandboxTier)

  const egress: AgentSpecEgress | null =
    normalizedSpec.egress !== undefined
      ? (normalizedSpec.egress ?? null)
      : { allowedDomains: [], secrets: [] }

  const contentSha256 = computeAgentSpecContentSha256({
    specId: normalizedSpec.specId,
    owner: normalizedSpec.owner,
    name: normalizedSpec.name,
    role: normalizedSpec.role,
    runtimeId: normalizedSpec.runtimeId,
    model: normalizedSpec.model,
    sandboxTier: normalizedSpec.sandboxTier,
    maxSensitivity: normalizedSpec.maxSensitivity,
    systemPrompt: normalizedSpec.systemPrompt,
    tools: normalizedSpec.tools,
    avatar: normalizedSpec.avatar ?? null,
    description: normalizedSpec.description ?? null,
    command: normalizedSpec.command ?? null,
    args: normalizedSpec.args ?? [],
    workspaceMode: normalizedSpec.workspaceMode ?? 'inherit',
    defaultCwd: normalizedSpec.defaultCwd ?? null,
    workspacePermission: normalizedSpec.workspacePermission ?? 'ask',
    memoryScope: normalizeAgentMemoryScope(normalizedSpec.memoryScope),
    sendMode: normalizedSpec.sendMode ?? 'default',
    budget: normalizedSpec.budget ?? null,
    toolsDeny: normalizedSpec.toolsDeny ?? [],
    mcpServers: normalizedSpec.mcpServers ?? [],
    skills: normalizedSpec.skills ?? [],
    triggers: normalizedSpec.triggers ?? [],
    dailyCheckins: Boolean(normalizedSpec.dailyCheckins),
    effort: normalizedSpec.effort ?? 'medium',
    enabled: normalizedSpec.enabled ?? true,
    egress,
    deletedAt: normalizedSpec.deletedAt ?? null,
  })

  return {
    specId: normalizedSpec.specId,
    owner: normalizedSpec.owner,
    name: normalizedSpec.name,
    role: normalizedSpec.role,
    runtimeId: normalizedSpec.runtimeId,
    model: normalizedSpec.model,
    sandboxTier: normalizedSpec.sandboxTier,
    maxSensitivity: normalizedSpec.maxSensitivity,
    systemPrompt: normalizedSpec.systemPrompt,
    tools: [...normalizedSpec.tools],
    avatar: normalizedSpec.avatar ?? null,
    description: normalizedSpec.description ?? null,
    command: normalizedSpec.command ?? null,
    args: [...(normalizedSpec.args ?? [])],
    workspaceMode: (normalizedSpec.workspaceMode ?? 'inherit') as WorkspaceMode | WorkspaceModeV4,
    defaultCwd: normalizedSpec.defaultCwd ?? null,
    workspacePermission: normalizedSpec.workspacePermission ?? 'ask',
    memoryScope: normalizeAgentMemoryScope(normalizedSpec.memoryScope),
    sendMode: (normalizedSpec.sendMode ?? 'default') as SendMode,
    budget: normalizedSpec.budget ?? null,
    toolsDeny: [...(normalizedSpec.toolsDeny ?? [])],
    mcpServers: [...(normalizedSpec.mcpServers ?? [])],
    skills: [...(normalizedSpec.skills ?? [])],
    triggers: [...(normalizedSpec.triggers ?? [])],
    dailyCheckins: Boolean(normalizedSpec.dailyCheckins),
    effort: normalizedSpec.effort ?? 'medium',
    enabled: normalizedSpec.enabled ?? true,
    egress,
    deletedAt: normalizedSpec.deletedAt ?? null,
    updatedAt: normalizedSpec.updatedAt,
    contentSha256,
  }
}

export function serializeSpecMarkdown(spec: AgentSpec): string {
  const frontmatter = toAgentSpecFrontmatter({
    ...spec,
    workspaceMode: (spec.workspaceMode ?? 'inherit') as WorkspaceModeV4,
    effort: spec.effort ?? 'medium',
    egress: spec.egress ?? undefined,
  })
  const yamlText = stringifyYaml(frontmatter, { lineWidth: 0 }).trimEnd()
  const prompt = spec.systemPrompt.trim()
  return prompt.length > 0 ? `---\n${yamlText}\n---\n\n${prompt}\n` : `---\n${yamlText}\n---\n`
}
