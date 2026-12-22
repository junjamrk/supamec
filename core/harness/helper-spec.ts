import { resolve, sep } from 'node:path'
import { resolveMecPaths } from '../storage/paths.ts'
import { isChiefSpec } from './chief-spec.ts'
import { extractCanonicalRuntimeId, type AgentSpec } from './schema.ts'
import type { HarnessStore } from './store.ts'

const helperTerms = [
  { names: ['researcher', '研究员', '调研员'], description: /\bresearch(?:er)?\b|研究|调研/u },
  { names: ['analyst', '分析师', '分析员'], description: /\b(?:analyst|analysis)\b|分析/u },
  { names: ['kb reader', 'knowledge base reader', '知识库检索员', '知识库助手', '知识库读者'], description: /\b(?:kb reader|knowledge base)\b|知识库|知识检索/u },
  { names: ['verifier', '验证者', '验证员', '核验员', '核查员'], description: /\b(?:verifier|verification)\b|验证|核验|核查/u },
]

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
  return Boolean(spec.model.trim() || extractCanonicalRuntimeId(spec.runtimeId) === 'acp')
}

// Existing session readers use the canonical label even when a roster entry has a different internal tag.
export function helperSessionLabel(spec: AgentSpec): string {
  const name = normalize(spec.name)
  return helperTerms.find(term => term.names.includes(name))?.names[0] ?? spec.role
}

export function findHelperSpec(specs: readonly AgentSpec[], role: string): AgentSpec | null {
  const key = normalize(role)
  if (!key) return null
  const terms = helperTerms.find(t => t.names.includes(key))
  const names = terms?.names ?? [key]
  const match = (spec: AgentSpec): number => {
    if (names.includes(normalize(spec.name))) return 3
    if (key === 'worker' || key === 'helper' || key === 'assistant') return 0
    if (names.includes(normalize(spec.role))) return 2
    const description = normalize(spec.description ?? '')
    return description === key || terms?.description.test(description) ? 1 : 0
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
