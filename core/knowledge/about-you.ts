import type { ScopedAutoAuthorityFact } from '../contracts/plan-to-nine.ts'
import type { PeopleDirectory } from '../pack-ports.ts'
import type { Store } from '../storage/store.ts'
import type { ClaimsStore, KbClaimRecord } from './claims-store.ts'
import type { DreamPageConsolidation } from './dream-types.ts'
import { type DualBrainKB, normalizePageSlug } from './dual-brain.ts'
import { containsSecret } from './ingest/document.ts'
import { detectL4OrSecretLeak } from './memfs-guards.ts'
import { ownerIdentity } from './owner-profile.ts'

export const ABOUT_YOU_SLUG = 'system/about-you'
/** A learned fact about a person. The claim's qualifier says what it is about, for example "job title". */
export const PERSON_FACT = 'custom:person.fact'
/** Something the owner said about a person that must not be mentioned to them. The twin never reads it. */
export const PERSON_NOTE = 'custom:person.note'
const EMPTY_PAGE = '_No compiled truth yet._'
const FACTS_HEADING = '## Current Profile & Working Context'
/** A night that changes more than 50 pages is reverted, so person pages are spread over several passes. */
const MAX_PERSON_PAGES = 30

const PUBLIC_PROFILE_SAFE_KEY_RE =
  /^(?:display[_-]?name|name|role|title|timezone|tz|language|locale|working[_-]?hours|response[_-]?style|comm[_-]?style|tone|format|preference|team|organization|department|focus|bio|public[_-])/iu

export function isShareablePublicLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return false
  if (/<\/?private\b|\[L4\]|\bsensitivity\s*[:=]\s*l4\b/iu.test(trimmed)) return false
  if (containsSecret(trimmed)) return false
  if (detectL4OrSecretLeak(trimmed).leaked) return false
  return true
}

function isConsolidatedOrVerifiedActiveClaim(c: KbClaimRecord): boolean {
  return c.status === 'active'
    && c.sensitivity === 'normal'
    && (c.trustTag === 'owner_verified' || c.trustTag === 'agent_consolidated' || c.trustTag === 'repo_declared')
}

function formatClaimText(c: KbClaimRecord): string {
  return `${claimLabel(c)}: ${claimValue(c)}`
}

function claimValue(c: KbClaimRecord): string {
  return typeof c.value === 'string' ? c.value.trim() : c.valueJson
}

function claimLabel(c: KbClaimRecord): string {
  if (c.predicate === PERSON_FACT) return c.qualifier
  if (c.predicate === PERSON_NOTE) return `${c.qualifier} (owner's note, do not mention to them)`
  return `${c.predicate}${c.qualifier ? ` (${c.qualifier})` : ''}`
}

/** The directory writes the top of a person page and this section belongs to consolidation. Neither may drop the other's part. */
export function splitPersonFacts(compiledTruth: string): { summary: string, facts: string } {
  const sections = compiledTruth.trim().split('\n\n')
  return {
    summary: sections.filter(section => !section.startsWith(FACTS_HEADING)).join('\n\n'),
    facts: sections.find(section => section.startsWith(FACTS_HEADING)) ?? '',
  }
}

/** The page of someone the owner spoke of whom no conversation has introduced yet. */
export function namedPersonSlug(name: string): string {
  return `people/${name.normalize('NFKC').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/gu, '') || 'unnamed'}`
}

/** What a person page says, as plain lines for a list. */
export function factLines(compiledTruth: string): string {
  return compiledTruth.split('\n').filter(line => line.trim() && !line.startsWith('#') && line.trim() !== EMPTY_PAGE)
    .map(line => line.replace(/^\s*[-*]\s+/u, '').replaceAll('**', '').replace(/\s*\[\^[^\]]*\]/gu, '').trim()).join(' · ').slice(0, 300)
}

function personSlugOf(subjectId: string): string | null {
  const clean = subjectId.trim()
  if (!clean) return null
  if (clean.startsWith('people/')) {
    try { return normalizePageSlug(clean) } catch { return null }
  }
  if (clean.startsWith('person:')) {
    const tail = clean.slice('person:'.length).trim().toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '')
    return tail ? `people/${tail}` : null
  }
  return null
}

export interface AboutYouConsolidationResult {
  aboutYouWritten: boolean
  personSlugsWritten: string[]
}

function listPublicRawOwnerMemoryRows(
  store: Store,
  owner: string,
): Array<{ section: string; key: string; value: string }> {
  try {
    const db = store.rawDb
    const hasTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'owner_memory'").get(),
    )
    if (!hasTable) return []
    const cols = new Set(
      (db.prepare("PRAGMA table_info('owner_memory')").all() as Array<{ name?: string }>).map(c => String(c.name ?? '')),
    )
    const sensExpr = cols.has('sensitivity') ? "COALESCE(sensitivity, 'normal')" : "'normal'"
    const brainExpr = cols.has('brain') ? "COALESCE(brain, 'work')" : "'work'"
    const rows = db.prepare(`
      SELECT section, key, value, ${sensExpr} AS sensitivity, ${brainExpr} AS brain
      FROM owner_memory
      WHERE owner = ? AND status = 'active' AND section IN ('user', 'preference', 'style', 'identity')
      ORDER BY updated_at DESC
    `).all(owner) as Array<{ section?: string; key?: string; value?: string; sensitivity?: string; brain?: string }>
    return rows
      .filter(r => String(r.sensitivity ?? 'normal') === 'normal' && String(r.brain ?? 'work') === 'work')
      .map(r => ({
        section: String(r.section ?? ''),
        key: String(r.key ?? ''),
        value: String(r.value ?? ''),
      }))
  } catch {
    return []
  }
}

/**
 * Zero-confirmation "About You" & Person Page synthesis (`I1`, `I3`):
 * 1. Reads the dated facts `learnFacts` keeps current (`agent_consolidated`), and what the owner verified.
 * 2. Projects public non-L4 identity, role, timezone, preferences, and speaking style into `work-brain/system/about-you.md`
 *    so cloud-LLM Chief and Twin both receive owner identity (`A3`) while `L4` secrets remain strictly locked in `private-brain`.
 * 3. Synthesizes clean `work-brain/people/<slug>.md` pages for active counterparties without confirmation spam.
 */
export function consolidateAboutYouAndPeople(params: {
  owner: string
  store: Store
  claims: ClaimsStore
  dualBrain: DualBrainKB
  writePage: (page: DreamPageConsolidation) => void
  nowMs?: number
}): AboutYouConsolidationResult {
  if (params.store.knowledgeJournal.isMemoryPaused(params.owner).paused) {
    return { aboutYouWritten: false, personSlugsWritten: [] }
  }

  // Gather shareable non-L4 public identity & preferences
  const identityLines: string[] = []
  const preferenceLines: string[] = []
  const styleLines: string[] = []

  // 1. Public fields from raw active normal-sensitivity owner_memory rows ONLY (never calling listCompatMemory / human.md / soul.md!)
  for (const rec of listPublicRawOwnerMemoryRows(params.store, params.owner)) {
    if (rec.section === 'user' && !PUBLIC_PROFILE_SAFE_KEY_RE.test(rec.key)) continue
    const candidate = `${rec.key}: ${rec.value.trim()}`
    if (!isShareablePublicLine(candidate)) continue
    if (rec.section === 'user') identityLines.push(`- **${rec.key}**: ${rec.value.trim()}`)
    else preferenceLines.push(`- **${rec.key}**: ${rec.value.trim()}`)
  }

  // 2. Active work-brain owner claims (strictly active verified + agent_consolidated, never contested/dreamed)
  const ownerSubjects = ['global', 'owner', params.owner, 'self', ABOUT_YOU_SLUG]
  const ownerClaims = params.claims.queryClaims({
    owner: params.owner,
    brain: 'work',
    subjectIds: ownerSubjects,
    status: 'active',
    maxSensitivity: 'normal',
    isExternalCaller: true,
    limit: 100,
  })
  for (const c of ownerClaims) {
    if (!isConsolidatedOrVerifiedActiveClaim(c)) continue
    const text = formatClaimText(c)
    if (!isShareablePublicLine(text)) continue
    const badge = c.trustTag === 'owner_verified' ? '[verified]' : '[consolidated]'
    if (c.predicate === 'comm_style') styleLines.push(`- ${badge} ${text}`)
    else if (c.predicate === 'current_role' || c.predicate === 'member_of' || c.predicate === 'reports_to') {
      identityLines.push(`- ${badge} ${text}`)
    } else {
      preferenceLines.push(`- ${badge} ${text}`)
    }
  }

  // 4. Global & channel speaking styles from speaking_styles table + style-playbook
  try {
    const db = params.store.rawDb
    const hasStyles = Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'speaking_styles'").get(),
    )
    if (hasStyles) {
      const rows = db.prepare(`
        SELECT scope_kind, scope_id, style_text
        FROM speaking_styles
        WHERE owner = ? AND brain = 'work' AND scope_kind IN ('global', 'channel')
        ORDER BY updated_at DESC LIMIT 12
      `).all(params.owner) as Array<{ scope_kind: string; scope_id: string; style_text: string }>
      for (const r of rows) {
        const clean = String(r.style_text ?? '').trim()
        if (!isShareablePublicLine(clean)) continue
        const scopeTag = r.scope_kind === 'global' ? 'global' : `channel:${r.scope_id}`
        styleLines.push(`- [${scopeTag}] ${clean}`)
      }
    }
  } catch {
    // optional
  }

  const list = (heading: string, lines: readonly string[], limit: number) =>
    lines.length ? [`${heading}\n${[...new Set(lines)].slice(0, limit).join('\n')}`] : []
  const identity = ownerIdentity(params.dualBrain.memfs, params.owner)
  const compiledTruth = [
    ...(identity ? [`## In Your Own Words\n${identity}`] : []),
    ...list('## Identity & Role', identityLines, 20),
    ...list('## Working Preferences & Decisions', preferenceLines, 30),
    ...list('## Communication Style', styleLines, 20),
  ].join('\n\n') || EMPTY_PAGE
  const page = params.dualBrain.readPage('work', ABOUT_YOU_SLUG, 'owner')
  const aboutYouWritten = compiledTruth !== (page?.compiledTruth.trim() ?? EMPTY_PAGE)
    && isShareablePublicLine(compiledTruth.replace(/\n+/gu, ' '))
  if (aboutYouWritten) {
    params.writePage({
      slug: ABOUT_YOU_SLUG,
      title: 'About You',
      compiledTruth,
      trustTag: 'agent_consolidated',
      sensitivity: 'normal',
      sourceRef: 'consolidation:about-you',
      extraFrontmatter: { consolidation_scope: 'agent_consolidated' },
    })
  }

  return { aboutYouWritten, personSlugsWritten: writePersonPages(params) }
}

/** Rewrites the facts section of each person page whose facts changed, and removes it when none are left. */
function writePersonPages(params: Pick<Parameters<typeof consolidateAboutYouAndPeople>[0], 'owner' | 'claims' | 'dualBrain' | 'writePage'>): string[] {
  const { owner, claims, dualBrain } = params
  const subjects = claims.personSubjects(owner)
  const written: string[] = []
  for (const [slug, ids] of Map.groupBy(subjects, personSlugOf)) {
    if (written.length >= MAX_PERSON_PAGES) break
    if (!slug) continue
    const facts = claims.queryClaims({
      owner, brain: 'work', subjectIds: ids, status: 'active', maxSensitivity: 'normal', isExternalCaller: true, limit: 24,
    }).filter(claim => isConsolidatedOrVerifiedActiveClaim(claim) && isShareablePublicLine(formatClaimText(claim)))
      .map(claim => `- **${claimLabel(claim)}**: ${claimValue(claim)}${claim.provenance?.footnote ? ` ${claim.provenance.footnote}` : ''}`)
    const page = dualBrain.readPage('work', slug, 'owner')
    const existing = page ? splitPersonFacts(page.compiledTruth) : { summary: '', facts: '' }
    const next = facts.length ? `${FACTS_HEADING}\n${[...new Set(facts)].join('\n')}` : ''
    if (existing.facts === next) continue
    const name = slug.slice('people/'.length).replace(/[-_]+/gu, ' ').trim()
    params.writePage({
      slug,
      title: page?.title ?? name.replace(/\b\w/gu, letter => letter.toUpperCase()),
      compiledTruth: [existing.summary, next].filter(Boolean).join('\n\n'),
      trustTag: page?.trustTag ?? 'agent_consolidated',
      sensitivity: 'normal',
      sourceRef: page?.sourceRef ?? `consolidation:${slug}`,
      extraFrontmatter: { consolidation_scope: 'agent_consolidated' },
    })
    written.push(slug)
  }
  return written
}

/**
 * Directly persists consolidated "About You" & Person pages into `work-brain` outside a Dream worktree
 * (used on wake/startup or after explicit owner profile updates), generating write-time `doc2Query` aliases.
 */
export async function syncShareableAboutYouToWorkBrain(params: {
  owner: string
  store: Store
  claims: ClaimsStore
  dualBrain: DualBrainKB
  nowMs?: number
}): Promise<AboutYouConsolidationResult> {
  const pendingPages: DreamPageConsolidation[] = []
  const res = consolidateAboutYouAndPeople({
    ...params,
    writePage: p => pendingPages.push(p),
  })
  for (const page of pendingPages) {
    await params.dualBrain.writePage({
      brain: 'work',
      slug: page.slug,
      title: page.title,
      compiledTruth: page.compiledTruth,
      wikilinks: page.wikilinks,
      sensitivity: 'normal',
      trustTag: page.trustTag ?? 'agent_consolidated',
      syncClaims: false,
      sourceRef: page.sourceRef ?? 'consolidation:about-you',
      caller: 'owner',
      extraFrontmatter: {
        consolidation_scope: 'agent_consolidated',
        ...(page.extraFrontmatter ?? {}),
      },
      commitMessage: `kb(work): consolidate ${page.slug}`,
      nowMs: params.nowMs,
    })
  }
  await params.dualBrain.flushBrainWrites('work')
  return res
}

/**
 * Reads shareable non-L4 "About You" Markdown (`work-brain/system/about-you.md`) for BOTH local and cloud Chief & Twin (`A3`, `I3`).
 * Returns `''` immediately when memory is paused (`I5` True Pause).
 */
export function readShareableAboutYouMarkdown(params: {
  owner: string
  store?: Store
  dualBrain?: DualBrainKB
}): string {
  if (params.store?.knowledgeJournal.isMemoryPaused(params.owner).paused) return ''
  if (params.dualBrain) {
    const page = params.dualBrain.readPage('work', ABOUT_YOU_SLUG, 'external')
    if (page?.compiledTruth && page.compiledTruth !== EMPTY_PAGE) {
      return page.compiledTruth.trim()
    }
  }
  if (!params.store) return ''
  const lines: string[] = []
  for (const rec of listPublicRawOwnerMemoryRows(params.store, params.owner)) {
    if (rec.section === 'user' && !PUBLIC_PROFILE_SAFE_KEY_RE.test(rec.key)) continue
    const candidate = `${rec.key}: ${rec.value.trim()}`
    if (isShareablePublicLine(candidate)) {
      lines.push(`- **${rec.key}**: ${rec.value.trim()}`)
    }
  }
  try {
    const activeClaims = params.store.claims.queryClaims({
      owner: params.owner,
      brain: 'work',
      subjectIds: ['global', 'owner', params.owner, 'self', ABOUT_YOU_SLUG],
      status: 'active',
      maxSensitivity: 'normal',
      isExternalCaller: true,
      limit: 30,
    })
    for (const c of activeClaims) {
      if (!isConsolidatedOrVerifiedActiveClaim(c)) continue
      const text = formatClaimText(c)
      if (isShareablePublicLine(text)) lines.push(`- ${text}`)
    }
  } catch { /* optional */ }
  return [...new Set(lines)].slice(0, 20).join('\n')
}

export function readCounterpartyMarkdown(params: {
  owner: string
  counterpartRef?: string
  store?: Store
  dualBrain?: DualBrainKB
  people?: PeopleDirectory
  claims?: ClaimsStore
}): string | null {
  if (!params.counterpartRef?.trim()) return null
  if (params.store?.knowledgeJournal.isMemoryPaused(params.owner).paused) return null
  const ref = params.counterpartRef.trim()
  const matched = params.people?.scanQuery(params.owner, ref, undefined, [ref]) ?? []
  const candidateSlug = matched[0]?.pageSlug
    ?? (ref.startsWith('people/') ? ref : `people/${ref.toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '')}`)

  const parts: string[] = []
  if (params.dualBrain && candidateSlug) {
    const page = params.dualBrain.readPage('work', candidateSlug, 'external')
    if (page?.compiledTruth && page.compiledTruth !== EMPTY_PAGE) {
      parts.push(`### ${page.title}\n${page.compiledTruth.trim()}`)
    }
  }
  if (params.claims) {
    const subjectIds = [...new Set([ref, candidateSlug, ...(matched[0] ? [matched[0].personId, matched[0].openId, matched[0].canonicalName] : [])].filter(Boolean))]
    const active = params.claims.queryClaims({
      owner: params.owner,
      brain: 'work',
      subjectIds,
      status: 'open',
      maxSensitivity: 'normal',
      limit: 12,
    })
    if (active.length > 0) {
      parts.push(
        active
          .map(c => `- ${c.predicate}${c.qualifier ? ` (${c.qualifier})` : ''}: ${typeof c.value === 'string' ? c.value : c.valueJson}`)
          .join('\n'),
      )
    }
  }
  return parts.length > 0 ? parts.join('\n\n') : null
}

export function exportScopedConsolidatedFacts(params: {
  owner: string
  claims: ClaimsStore
  store?: Store
  subjectIds?: readonly string[]
  limit?: number
}): ScopedAutoAuthorityFact[] {
  if (params.store?.knowledgeJournal.isMemoryPaused(params.owner).paused) return []
  const rows = params.claims.queryClaims({
    owner: params.owner,
    brain: 'work',
    ...(params.subjectIds && params.subjectIds.length > 0 ? { subjectIds: params.subjectIds } : {}),
    status: 'open',
    maxSensitivity: 'normal',
    limit: params.limit ?? 24,
  })
  return rows
    .filter(c => c.trustTag === 'owner_verified' || c.consolidationScope === 'agent_consolidated')
    .map(c => ({
      factId: c.claimId,
      scope: c.trustTag === 'owner_verified' ? 'about_owner' : 'agent_consolidated',
      content: `${c.subjectId} ${c.predicate}${c.qualifier ? ` (${c.qualifier})` : ''}: ${typeof c.value === 'string' ? c.value : c.valueJson}`,
      revision: c.tRecordedAt,
    }))
}
