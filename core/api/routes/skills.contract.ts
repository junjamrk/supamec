import { z } from 'zod'
import { defineRoute } from '../contract.ts'

const name = z.string().trim().min(1).max(160)
const specId = z.string().min(1).max(256)
const revision = z.number().int().nonnegative()
const assistant = z.object({ specId, name: z.string(), revision, enabled: z.boolean() })
const summary = z.object({
  name, description: z.string(), path: z.string(), revision: z.string(),
  source: z.enum(['shared', 'cli', 'workspace', 'builtin', 'pack', 'learned']),
  sourceId: z.string().optional(), enabledFor: z.array(specId),
})
export const listSkills = defineRoute({
  method: 'GET', path: '/api/skills', summary: 'List skills and their assistant grants for the current workspace.',
  response: z.object({
    items: z.array(summary), assistants: z.array(assistant),
    /** Skills in the agents' own folders and plugins. Each agent loads its own; nothing here can change them. */
    inherited: z.array(z.object({ name: z.string(), description: z.string(), path: z.string(), program: z.string(), plugin: z.string().optional() })),
  }),
})
export const readSkillText = defineRoute({
  method: 'GET', path: '/api/skills/text', summary: 'The text of a listed skill.',
  query: z.object({ path: z.string() }), response: z.object({ text: z.string() }),
})
export const setAssistantSkill = defineRoute({
  method: 'PATCH', path: '/api/skills/{skillName}', summary: 'Enable or disable one installed skill on one assistant.',
  params: z.object({ skillName: name }),
  body: z.object({ specId, enabled: z.boolean(), expectedRevision: revision, skillRevision: z.string().min(1) }).strict(),
  response: z.object({ specId, revision, skills: z.array(z.string()) }),
})
