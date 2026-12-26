import { namesNoAgent, type AgentBinding } from '../harness/agent-binding.ts'
import { chiefSpecId } from '../harness/chief-spec.ts'
import type { AgentSpec } from '../harness/schema.ts'
import type { SourceSelection } from '../model/connection-types.ts'
import type { ProviderConnections } from '../model/provider-connections.ts'

export function bindingOf(choice: SourceSelection): AgentBinding {
  return { runtimeId: (choice.kind === 'provider' ? 'acp:provider:' : 'acp:') + choice.id, model: choice.model }
}

function namedAgent({ runtimeId, model }: AgentBinding, connections?: ProviderConnections): AgentBinding | undefined {
  if (!namesNoAgent(runtimeId)) return { runtimeId, model }
  const separator = model.indexOf(':')
  const explicit = runtimeId.startsWith('provider:')
  if (!explicit && separator < 1) return
  const id = explicit ? runtimeId.slice('provider:'.length) : model.slice(0, separator)
  if (connections?.has(id)) return bindingOf({ kind: 'provider', id, model: explicit ? model : model.slice(separator + 1) })
}

export function agentFor(
  stored: AgentBinding, owner: string,
  specs: { getAgentSpec(specId: string): AgentSpec | null }, connections: ProviderConnections | undefined,
): AgentBinding | undefined {
  const named = namedAgent(stored, connections)
  if (named || stored.runtimeId.startsWith('provider:') || stored.model.includes(':')) return named
  const chief = specs.getAgentSpec(chiefSpecId(owner))
  return chief?.enabled && chief.owner === owner ? namedAgent(chief, connections) : undefined
}
