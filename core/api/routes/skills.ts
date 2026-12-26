import type { HarnessFacade } from '../../harness/facade.ts'
import { reply } from '../contract.ts'
import { ApiError, readJson, type ApiRouteContext } from '../context.ts'
import { listSkills, readSkillText, setAssistantSkill } from './skills.contract.ts'

function revision(harness: HarnessFacade, owner: string, specId: string) {
  return harness.store.specRevisions.latest(owner, specId)?.revision ?? 0
}

export async function handleSkills(ctx: ApiRouteContext): Promise<boolean> {
  const { auth, owner, req, res, path, deps: { harness, skillLoader } } = ctx
  if (!auth.isOwnerToken) throw new ApiError(403, 'Owner token required')
  if (!harness || !skillLoader) throw new ApiError(503, 'Skill registry unavailable')
  if (path.length === 3 && req.method === 'GET') {
    const specs = harness.store.listAgentSpecs(owner, { includeDisabled: true })
      .filter(s => !s.specId.startsWith('app.'))
    const assistants = specs.map(({ specId, name, enabled }) => ({
      specId, name, enabled: enabled !== false, revision: revision(harness, owner, specId),
    }))
    const items = skillLoader.listSkills().map(({ name, description, path, source, sourceId, revision }) => ({
      name, description, path, source, sourceId, revision,
      enabledFor: specs.filter(s => s.skills?.includes(name)).map(s => s.specId),
    }))
    reply(res, listSkills, { items, assistants, inherited: skillLoader.inheritedSkills() })
    return true
  }
  if (path.length === 4 && path[3] === 'text' && req.method === 'GET') {
    const text = skillLoader.textAt(ctx.url.searchParams.get('path') ?? '')
    if (text === null) throw new ApiError(404, 'Skill not found')
    reply(res, readSkillText, { text })
    return true
  }
  if (path.length !== 4 || !path[3] || req.method !== 'PATCH') throw new ApiError(404, 'Unknown skill route')
  const parsed = setAssistantSkill.spec.body.safeParse(await readJson(req))
  if (!parsed.success) throw new ApiError(400, 'Invalid skill grant')
  const { specId, enabled, expectedRevision, skillRevision } = parsed.data
  const name = path[3]
  const spec = harness.store.getAgentSpec(specId)
  if (!spec || spec.owner !== owner || specId.startsWith('app.')) throw new ApiError(404, 'Assistant unavailable')
  if (revision(harness, owner, specId) !== expectedRevision) throw new ApiError(409, 'Assistant changed')
  const skill = skillLoader.reload().find(item => item.name === name)
  const skills = new Set(spec.skills)
  if (skill && skill.revision !== skillRevision) throw new ApiError(409, 'Skill changed')
  if (!skill && (enabled || !skills.has(name))) throw new ApiError(404, 'Skill unavailable')
  if (enabled !== skills.has(name)) {
    if (enabled) skills.add(name)
    else skills.delete(name)
    harness.defineAgent({ ...spec, skills: [...skills] })
  }
  reply(res, setAssistantSkill, { specId, revision: revision(harness, owner, specId), skills: [...skills] })
  return true
}
