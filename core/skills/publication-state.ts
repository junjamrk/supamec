import { randomUUID } from 'node:crypto'
import { lstatSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { digest, entryAt, readSkillFile, skillDirectory } from './files.ts'
import type { SkillSummary } from './types.ts'

const placement = z.object({
  id: z.string(),
  kind: z.enum(['link', 'copy']),
  identity: z.string(),
})
const publication = z.object({
  name: z.string(),
  source: z.enum(['learned', 'builtin']),
  history: z.array(z.string()),
  versions: z.record(z.string().regex(/^[a-f0-9]{64}$/u), z.string().regex(/^[a-f0-9]{64}$/u)),
  placements: z.array(placement),
})
export type Publication = z.infer<typeof publication>
export type Placement = z.infer<typeof placement>

export function publicationDir(stateDir: string, name: string): string {
  return join(stateDir, 'skill-publications', digest(name))
}

export function readPublication(stateDir: string, name: string): Publication | null {
  const file = readSkillFile(join(publicationDir(stateDir, name), 'current.json'))
  if (!file) return null
  const state = publication.parse(JSON.parse(file.data.toString('utf8')))
  if (state.name !== name) throw new Error('Skill publication name mismatch')
  return state
}

export function savePublication(dir: string, state: Publication): void {
  if (!skillDirectory(dir)) throw new Error('Missing skill publication directory')
  const path = join(dir, 'current.json')
  const temporary = join(dir, '.' + randomUUID())
  const current = entryAt(path)
  if (current && (!current.isFile() || current.nlink !== 1)) throw new Error('Unsafe skill publication record')
  writeFileSync(temporary, JSON.stringify(state), { flag: 'wx', mode: 0o600, flush: true })
  try {
    renameSync(temporary, path)
  } catch (error) {
    unlinkSync(temporary)
    throw error
  }
}

export function identity(path: string): string {
  const stat = lstatSync(path, { bigint: true })
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

export function publishedSummary(skill: SkillSummary, stateDir: string): SkillSummary {
  if (skill.layer !== 'user' || skill.source === 'pack' || basename(skill.dir) !== skill.name) return skill
  const state = readPublication(stateDir, skill.name)
  const revision = state?.history.at(-1)
  if (!state || !revision) return skill
  const key = identity(skill.dir)
  if (!state.placements.some(item => item.kind === 'copy' && item.identity === key)) return skill
  const { sourceId, ...summary } = skill
  return { ...summary, source: state.source, revision }
}
