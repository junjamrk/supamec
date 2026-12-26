import type { BeforeToolCallPayload } from '../hooks/types.ts'
import type { SkillLoader } from '../skills/loader.ts'
import { isChiefSpec } from './chief-spec.ts'
import type { HarnessFacade } from './facade.ts'
import type { HarnessStore } from './store/harness-store.ts'

/** Reading a playbook changes nothing, so a skill's own tool limits never cover it. Running a skill's scripts still needs a ticked skill. */
export const SKILL_READING_TOOLS: readonly string[] = Object.freeze(['read_skill', 'read_skill_reference'])

// executionSpec rejects a stale grant. The current workspace can narrow the skill set further.
export function grantedSkills(
  store: HarnessStore, loader: SkillLoader, sessionId: string | undefined, owner: string,
): readonly string[] {
  const session = sessionId && store.getSession(sessionId)
  if (!session || !session.agentSpecId) return []
  const spec = store.executionSpec(session)
  if (!spec || spec.owner !== owner) return []
  const run = store.getRun(session.runId)
  const current = store.getAgentSpec(session.agentSpecId)
  if (run?.owner !== owner || !current?.enabled || current.owner !== owner || spec.specId !== current.specId) return []
  if (isChiefSpec(spec) && !store.hasConfiguredAgentSkills(spec.specId)) {
    const allNames = loader.listSkills().map(s => s.name)
    return loader.namesForWorkspace(allNames, session.cwd)
  }
  return loader.namesForWorkspace(spec.skills ?? [], session.cwd)
}

export function allowsSkillTool(harness: Pick<HarnessFacade, 'store' | 'resolveSessionAllowedTools'>, call: BeforeToolCallPayload) {
  const session = call.sessionId && harness.store.getSession(call.sessionId)
  if (!session) return true
  if (call.runId && call.runId !== session.runId) return false
  if (call.owner && call.owner !== harness.store.getRun(session.runId)?.owner) return false
  return harness.resolveSessionAllowedTools(session, [call.toolName]).has(call.toolName)
}
