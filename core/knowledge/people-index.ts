import type { Store } from '../storage/store.ts'
import type { KbPersonAliasRecord } from '../storage/super-agent.ts'
import type { DualBrainKB, ParsedDualZonePage } from './dual-brain.ts'
import type { TrustTag } from './trust.ts'

const OPEN_ID_PATTERN = /^ou_[a-zA-Z0-9_-]{2,}$/u

export function isValidFeishuOpenId(value: string): boolean {
  return OPEN_ID_PATTERN.test(value.trim())
}

export function assertValidFeishuOpenId(openId: string): string {
  const trimmed = openId.trim()
  if (!isValidFeishuOpenId(trimmed)) {
    throw new Error(`Strict open_id indexing requires a Feishu open_id (ou_*), received: '${openId}'`)
  }
  return trimmed
}

export interface UpsertPersonInput {
  owner: string
  openId: string
  canonicalName: string
  aliases?: readonly string[]
  role?: string
  team?: string
  sourceRef: string
  confidence?: number
  trustTag?: TrustTag
  note?: string
  wikilinks?: readonly string[]
  at?: number
}

export interface IndexedPersonEntry {
  openId: string
  canonicalName: string
  aliases: string[]
  records: KbPersonAliasRecord[]
  pageSlug: string
  page: ParsedDualZonePage | null
}

export class PeopleIndex {
  private readonly store: Store
  private readonly dualBrain: DualBrainKB
  private readonly nowMs: () => number

  constructor(options: {
    store: Store
    dualBrain: DualBrainKB
    nowMs?: () => number
  }) {
    this.store = options.store
    this.dualBrain = options.dualBrain
    this.nowMs = options.nowMs ?? (() => Date.now())
  }

  /**
   * Indexes a person strictly by Feishu `open_id` (`ou_*`).
   * Fuzzy name auto-merging is forbidden: distinct `open_id`s with identical display names
   * always remain separate records and separate `work-brain/people/<open_id>.md` pages.
   */
  async upsertPerson(input: UpsertPersonInput): Promise<IndexedPersonEntry> {
    const openId = assertValidFeishuOpenId(input.openId)
    const canonicalName = input.canonicalName.trim()
    if (!canonicalName) {
      throw new Error('canonicalName must be non-empty')
    }
    const at = input.at ?? this.nowMs()
    const confidence = input.confidence ?? 1.0
    const allAliases = [...new Set([canonicalName, ...(input.aliases ?? []).map(a => a.trim()).filter(Boolean)])]

    for (const alias of allAliases) {
      this.store.superAgent.upsertPersonAlias({
        owner: input.owner,
        openId,
        canonicalName,
        alias,
        sourceRef: input.sourceRef,
        confidence,
        updatedAt: at,
      })
    }

    const records = this.store.superAgent.listPeopleByOpenId(input.owner, openId)
    const mergedAliases = [...new Set(records.map(r => r.alias))]
    const pageSlug = `people/${openId}`
    const truthLines = [
      `- open_id: \`${openId}\``,
      `- canonical_name: ${canonicalName}`,
      `- aliases: ${mergedAliases.join(', ')}`,
      ...(input.role ? [`- role: ${input.role.trim()}`] : []),
      ...(input.team ? [`- team: ${input.team.trim()}`] : []),
      `- strict_identity: open_id_only (fuzzy_merge=forbidden)`,
      ...(input.note ? ['', input.note.trim()] : []),
    ]

    await this.dualBrain.writePage({
      brain: 'work',
      slug: pageSlug,
      title: `${canonicalName} (${openId})`,
      compiledTruth: truthLines.join('\n'),
      timelineEntry: `Indexed aliases [${mergedAliases.join(', ')}] from ${input.sourceRef}`,
      appendTimeline: true,
      wikilinks: input.wikilinks,
      trustTag: input.trustTag ?? 'owner_verified',
      sensitivity: 'normal',
      sourceRef: input.sourceRef,
      commitMessage: `kb(people): index ${openId}`,
      nowMs: at,
      extraFrontmatter: {
        open_id: openId,
        canonical_name: canonicalName,
      },
    })

    const page = this.dualBrain.readPage('work', pageSlug, 'owner')
    return {
      openId,
      canonicalName,
      aliases: mergedAliases,
      records,
      pageSlug,
      page,
    }
  }

  resolveByOpenId(owner: string, rawOpenId: string): IndexedPersonEntry | null {
    const openId = assertValidFeishuOpenId(rawOpenId)
    const records = this.store.superAgent.listPeopleByOpenId(owner, openId)
    const pageSlug = `people/${openId}`
    const page = this.dualBrain.readPage('work', pageSlug, 'owner')
    if (records.length === 0 && !page) return null
    const canonicalName = records[0]?.canonicalName ?? page?.frontmatter.canonical_name ?? openId
    const aliases = [...new Set(records.map(r => r.alias))]
    return {
      openId,
      canonicalName,
      aliases,
      records,
      pageSlug,
      page,
    }
  }

  /**
   * Returns all distinct `open_id` entries matching a name or alias WITHOUT merging them.
   * Callers receive an array so ambiguous display names remain explicitly disambiguated.
   */
  findByNameOrAlias(owner: string, query: string): IndexedPersonEntry[] {
    const matches = this.store.superAgent.findPeopleByAlias(owner, query)
    const distinctOpenIds = [...new Set(matches.map(m => m.openId))]
    const entries: IndexedPersonEntry[] = []
    for (const openId of distinctOpenIds) {
      const resolved = this.resolveByOpenId(owner, openId)
      if (resolved) entries.push(resolved)
    }
    return entries
  }
}
