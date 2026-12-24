import { resolve, sep } from 'node:path'
import { resolveMecPaths } from '../storage/paths.ts'
import { isChiefSpec } from './chief-spec.ts'
import { extractCanonicalRuntimeId, type AgentSpec } from './schema.ts'
import type { HarnessStore } from './store.ts'

function normalize(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase().replace(/[\s_-]+/gu, ' ')
}

export function isHelperSpec(spec: AgentSpec): boolean {
  return !isChiefSpec(spec) && !spec.specId.startsWith('app.') && !!spec.name.trim()
}

export function listHelperSpecs(store: Pick<HarnessStore, 'listAgentSpecs'>, owner: string): AgentSpec[] {
  return store.listAgentSpecs(owner, { includeDeleted: false, includeDisabled: false }).filter(isHelperSpec)
}

export function hasHelperBinding(spec: AgentSpec): boolean {
  const canonical = extractCanonicalRuntimeId(spec.runtimeId)
  return Boolean(spec.model.trim() || canonical === 'acp' || canonical === 'internal')
}

export function isWritableWorkspacePermission(perm: string | null | undefined): boolean {
  return perm === 'accept_edits' || perm === 'write' || perm === 'auto_edit'
}

export function defaultAssistantDescription(spec: {
  name: string
  role: string
  runtimeId: string
  sandboxTier?: string
  workspacePermission?: string | null
  description?: string | null
}): string {
  const explicit = spec.description?.trim()
  if (explicit) return explicit
  const writable = spec.workspacePermission !== 'read_only'
    && (isWritableWorkspacePermission(spec.workspacePermission) || spec.sandboxTier === 'seatbelt_rw')
  // The owner reads this in the assistant's settings, and the chief reads it when it chooses whom to send.
  const canonical = extractCanonicalRuntimeId(spec.runtimeId)
  const program = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' }[canonical as string]
  const role = ['assistant', 'chief'].includes(spec.role.trim()) ? '' : spec.role.trim()
  const about = [role, program && `用 ${program}`].filter(Boolean).join('，')
  return `${spec.name.trim() || '助手'}${about ? `（${about}）` : ''}：${writable ? '可以改文件，只改自己的副本' : '查资料、看文件，不改任何东西'}。`
}

export function helperSessionLabel(spec: AgentSpec): string {
  return spec.role.trim() || normalize(spec.name) || 'worker'
}

export function findHelperSpec(specs: readonly AgentSpec[], role: string): AgentSpec | null {
  const key = normalize(role)
  if (!key || key === 'worker' || key === 'helper' || key === 'assistant') return null
  const match = (spec: AgentSpec): number => {
    if (normalize(spec.specId) === key) return 4
    if (normalize(spec.name) === key) return 3
    if (normalize(spec.role) === key) return 2
    const description = normalize(spec.description ?? '')
    return description && description.split(' ').includes(key) ? 1 : 0
  }
  const globalAgentsDir = resolve(resolveMecPaths().agentsDir)
  const scope = ({ sourcePath }: AgentSpec): number => {
    if (sourcePath?.startsWith('preset:')) return 1
    if (!sourcePath) return 2
    const path = resolve(sourcePath)
    return !path.startsWith(`${globalAgentsDir}${sep}`) && path.includes(`${sep}.mec${sep}agents${sep}`) ? 3 : 2
  }
  return specs
    .map(spec => ({ spec, score: match(spec) }))
    .filter(candidate => candidate.score > 0)
    .sort((a, b) => scope(b.spec) - scope(a.spec) || b.score - a.score || b.spec.updatedAt - a.spec.updatedAt)[0]?.spec ?? null
}
