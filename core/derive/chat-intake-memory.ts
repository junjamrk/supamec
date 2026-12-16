import { readMecEnv } from '../bootstrap/legacy-compat.ts'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Ref } from '../domain.ts'
import type { Store } from '../storage/store.ts'
import type { OwnerMemoryRecord } from '../storage/owner-memory.ts'
import type {
  ChatLine,
  ChatScope,
  IntakeEntityAlias,
  IntakeMemoryContext,
  IntakeMemoryItem,
  IntakeOpenLoop,
  IntakeRuleHint,
} from './chat-intake-types.ts'

function tokenizeForMatching(text: string): string[] {
  const tokens = new Set<string>()
  const lower = text.toLowerCase()
  for (const m of lower.matchAll(/[a-z0-9_.-]{2,}/gu)) {
    tokens.add(m[0])
  }
  for (const m of lower.matchAll(/\p{Script=Han}+/gu)) {
    const run = m[0]
    if (run.length >= 2) tokens.add(run)
    for (let i = 0; i + 1 < run.length; i += 1) {
      tokens.add(run.slice(i, i + 2))
      if (i + 2 < run.length) tokens.add(run.slice(i, i + 3))
    }
  }
  return [...tokens]
}

function parseAliasList(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  let items: string[] = []
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (Array.isArray(parsed)) items = parsed.map(v => String(v))
    } catch {
      items = []
    }
  }
  if (items.length === 0) {
    items = trimmed.split(/[,，、;；|\n]+/u)
  }
  return [...new Set(items.map(s => s.trim()).filter(s => [...s].length >= 2))]
}

function isMemorySafeForScope(record: OwnerMemoryRecord, sensitivity: ChatScope['sensitivity']): boolean {
  if (sensitivity !== 'normal') return true
  const marker = `${record.project}\0${record.key}\0${record.sourceRef}`
  return !/\b(?:l4|private-brain|private_brain|secret|credential|password)\b/iu.test(marker)
}

function scoreMemoryRecord(record: OwnerMemoryRecord, queryText: string, queryTokens: readonly string[], project: string): number {
  let score = 0
  const haystack = `${record.key} ${record.value}`.toLowerCase()
  const keyLower = record.key.toLowerCase()
  const qLower = queryText.toLowerCase()
  if (record.project === project) score += 4
  if (keyLower.length >= 2 && qLower.includes(keyLower)) score += 10
  for (const token of queryTokens) {
    if (keyLower.includes(token)) score += 4
    else if (haystack.includes(token)) score += 2.5
  }
  if (record.section === 'user' || record.section === 'soul') score += 1
  return score
}

function readWorkBrainContext(workBrainDir: string | undefined): { entityAliases: IntakeEntityAlias[], memories: IntakeMemoryItem[] } {
  if (!workBrainDir || !existsSync(workBrainDir)) return { entityAliases: [], memories: [] }
  const entityAliases: IntakeEntityAlias[] = []
  const memories: IntakeMemoryItem[] = []
  try {
    const memoryMd = join(workBrainDir, 'MEMORY.md')
    if (existsSync(memoryMd)) {
      const raw = readFileSync(memoryMd, 'utf8').slice(0, 4096)
      for (const lineRaw of raw.split(/\r?\n/u)) {
        const lineText = lineRaw.trim()
        if (!lineText || lineText.startsWith('#')) continue
        const clean = lineText.replace(/^[-*]\s+/u, '').trim()
        if (clean) memories.push({ section: 'kb', project: 'work-brain', key: 'MEMORY', value: clean.slice(0, 180) })
        if (memories.length >= 8) break
      }
    }
    const peopleDir = join(workBrainDir, 'people')
    if (existsSync(peopleDir)) {
      for (const name of readdirSync(peopleDir).slice(0, 20)) {
        if (!name.endsWith('.md')) continue
        const content = readFileSync(join(peopleDir, name), 'utf8').slice(0, 4096)
        const openIdMatch = /\b(ou_[a-zA-Z0-9_-]{4,})\b/u.exec(content)
        const headingMatch = /^#\s+(.+)$/mu.exec(content)
        const aliasMatch = /^(?:aliases?|别名)\s*[:：]\s*(.+)$/imu.exec(content)
        const display = headingMatch?.[1]?.trim() ?? name.replace(/\.md$/u, '')
        const aliases = aliasMatch?.[1] ? parseAliasList(aliasMatch[1]) : []
        if (openIdMatch?.[1] || aliases.length > 0) {
          entityAliases.push({
            ...(openIdMatch?.[1] ? { ref: openIdMatch[1] } : {}),
            name: display,
            aliases,
            source: 'work-brain',
          })
        }
      }
    }
  } catch {
    // Work-brain markdown files are optional; unreadable files never block intake.
  }
  return { entityAliases, memories }
}

/**
 * Loads active owner memory, entity/sender aliases, active ignore rules, and optional `work-brain` context
 * so `ChatWorker` and `chat-intake` perform memory-grounded classification and entity resolution.
 */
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
  options: { workBrainDir?: string, maxMemories?: number, echoDb?: DatabaseSync } = {},
): IntakeMemoryContext {
  const ownerAliases = new Set<string>()
  const entityAliases: IntakeEntityAlias[] = []
  const memories: IntakeMemoryItem[] = []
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

  const queryParts = [
    scope.project,
    ...lines.map(l => l.text),
    ...entityAliases.map(e => e.name),
  ]
  const queryText = queryParts.join(' ')
  const queryTokens = tokenizeForMatching(queryText)

  try {
    const records = store.ownerMemory?.listMemory?.(scope.owner, { project: scope.project }) ?? []
    const safeRecords = records.filter(r => r.status === 'active' && isMemorySafeForScope(r, scope.sensitivity))

    for (const rec of safeRecords) {
      if (
        rec.section === 'user'
        && /(?:alias|aliases|nickname|nick|name|别名|昵称|花名|外号|称呼)/iu.test(rec.key)
      ) {
        for (const a of parseAliasList(rec.value)) ownerAliases.add(a)
      }
      if (/(?:^(?:ou_|ref:|alias:|person:|peer:|sender:)|关系|联系人|同事)/iu.test(rec.key)) {
        const refMatch = /(ref:[^\s,，;；]+|\bou_[a-zA-Z0-9_-]{4,}\b)/u.exec(`${rec.key} ${rec.value}`)
        const parsedAliases = parseAliasList(rec.value)
        const name = parsedAliases[0] ?? rec.key.replace(/^(?:alias:|person:|peer:|sender:)/iu, '').trim()
        if (name) {
          entityAliases.push({
            ...(refMatch?.[1] ? { ref: refMatch[1] } : {}),
            name,
            aliases: parsedAliases.slice(1),
            source: 'owner_memory',
          })
        }
      }
    }

    const maxMemories = Math.max(1, Math.min(30, options.maxMemories ?? 12))
    const ranked = safeRecords
      .map(rec => ({ rec, score: scoreMemoryRecord(rec, queryText, queryTokens, scope.project) }))
      .sort((a, b) => b.score - a.score || b.rec.updatedAt - a.rec.updatedAt || a.rec.id.localeCompare(b.rec.id))

    let totalChars = 0
    for (const { rec } of ranked) {
      if (memories.length >= maxMemories || totalChars >= 2400) break
      const val = rec.value.slice(0, 180)
      totalChars += rec.key.length + val.length
      memories.push({
        section: rec.section,
        project: rec.project,
        key: rec.key,
        value: val,
      })
    }
  } catch { /* minimal mock store without ownerMemory.listMemory */ }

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

  const brainDir = options.workBrainDir !== undefined
    ? options.workBrainDir
    : (scope.workBrainDir !== undefined ? scope.workBrainDir : readMecEnv(process.env, 'MEC_WORK_BRAIN_DIR'))
  const brain = readWorkBrainContext(brainDir)
  for (const alias of brain.entityAliases) entityAliases.push(alias)
  for (const mem of brain.memories) {
    if (memories.length < 16) memories.push(mem)
  }

  const echoDb =
    options.echoDb
    ?? scope.echoDb
    ?? store.outbound?.rawDb
    ?? store.rawDb

  const openLoops = readStreamOpenLoops(store.rawDb, scope)
  return {
    ownerAliases: [...ownerAliases],
    entityAliases,
    memories,
    ...(openLoops.length ? { openLoops } : {}),
    activeRules,
    ...(echoDb ? { echoDb } : {}),
  }
}
