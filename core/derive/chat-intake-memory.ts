import { isScopedPage } from '../knowledge/scope.ts'
import type { MemoryRouter } from '../knowledge/memory/router.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { Ref } from '../domain.ts'
import type { Store } from '../storage/store.ts'
import type {
  ChatLine,
  ChatScope,
  IntakeEntityAlias,
  IntakeMemoryContext,
  IntakeOpenLoop,
  IntakeRuleHint,
} from './chat-intake-types.ts'

export type IntakeKnowledge = Pick<IntakeMemoryContext, 'entityAliases' | 'memories'>

export type IntakeRecall = (scope: ChatScope, lines: readonly ChatLine[]) => Promise<IntakeKnowledge>

export async function recallForIntake(
  router: Pick<MemoryRouter, 'retrieve'>, scope: ChatScope, lines: readonly ChatLine[], sessionId?: string,
): Promise<IntakeKnowledge> {
  const query = lines.slice(-8).map(line => line.text).join(' ').trim().slice(0, 1600)
  if (!query || scope.sensitivity === 'l4') return { entityAliases: [], memories: [] }
  const result = await router.retrieve({
    owner: scope.owner, query, caller: 'external', maxSensitivity: 'normal', accountId: scope.sessionOwner,
    brains: ['work'], mode: 'fast', limit: 6, ...(sessionId ? { focus: { sessionId } } : {}),
  })
  return {
    entityAliases: result.matchedPeople.map(person => ({
      ref: person.openId, name: person.canonicalName, aliases: [...person.aliases], source: 'work-brain',
    })),
    memories: result.sections.map(section => ({
      section: section.trustTag === 'owner_verified' ? 'kb' : 'untrusted_evidence',
      project: scope.project, key: isScopedPage(section.slug) ? section.sourceRef : section.title,
      value: isScopedPage(section.slug) ? section.sectionContent : section.sectionContent.slice(0, 220),
    })),
  }
}

function readStreamOpenLoops(db: DatabaseSync | undefined, scope: ChatScope): IntakeOpenLoop[] {
  if (!db) return []
  try {
    const rows = db.prepare(`SELECT direction, state, title, opened_at FROM open_loops
        WHERE owner=? AND stream=? AND state IN ('pending_me','waiting_other') ORDER BY updated_at DESC LIMIT 8`)
      .all(scope.owner, scope.stream) as Array<{ direction: IntakeOpenLoop['direction'], state: string, title: string, opened_at: number }>
    return rows.map(r => ({ direction: r.direction, state: r.state, title: r.title.slice(0, 160), openedAt: r.opened_at }))
  } catch {
    return []
  }
}

export function loadIntakeMemoryContext(
  store: Store,
  scope: ChatScope,
  lines: readonly ChatLine[] = [],
  options: { knowledge?: IntakeKnowledge, maxMemories?: number, echoDb?: DatabaseSync } = {},
): IntakeMemoryContext {
  const entityAliases: IntakeEntityAlias[] = []
  const activeRules: IntakeRuleHint[] = []

  const participantRefs = new Set<Ref>([scope.sessionOwner])
  for (const l of lines) {
    participantRefs.add(l.author)
    for (const m of l.mentions) participantRefs.add(m)
  }

  for (const ref of participantRefs) {
    try {
      const name = store.participantName?.(ref)
      if (name) {
        entityAliases.push({ ref, name, aliases: [], source: 'participants' })
      }
    } catch { /* minimal test store without participantName */ }
  }

  try {
    const rules = store.personal?.rules?.list?.(scope.owner) ?? []
    for (const rule of rules) {
      if (rule.status !== 'active') continue
      if (rule.project !== scope.project && rule.project !== 'global') continue
      activeRules.push({
        id: rule.id,
        project: rule.project,
        description: rule.description.slice(0, 160),
      })
      if (activeRules.length >= 12) break
    }
  } catch { /* minimal mock store without personal.rules */ }

  if (options.knowledge) entityAliases.push(...options.knowledge.entityAliases)

  const echoDb =
    options.echoDb
    ?? scope.echoDb
    ?? store.outbound?.rawDb
    ?? store.rawDb

  const openLoops = readStreamOpenLoops(store.rawDb, scope)
  return {
    ownerAliases: [...new Set(entityAliases.filter(person => person.ref === scope.sessionOwner)
      .flatMap(person => [person.name, ...person.aliases]).filter(alias => alias.trim()))],
    entityAliases,
    memories: options.knowledge?.memories.slice(0, Math.max(0, Math.min(16, options.maxMemories ?? 16))) ?? [],
    ...(openLoops.length ? { openLoops } : {}),
    activeRules,
    ...(echoDb ? { echoDb } : {}),
  }
}
