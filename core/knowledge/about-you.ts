import type { ScopedAutoAuthorityFact } from '../contracts/plan-to-nine.ts'
import type { PeopleDirectory } from '../pack-ports.ts'
import type { Store } from '../storage/store.ts'
import type { ClaimsStore, KbClaimRecord } from './claims-store.ts'
import type { DreamPageConsolidation } from './dream-types.ts'
import { type DualBrainKB, normalizePageSlug } from './dual-brain.ts'
import { containsSecret } from './ingest/document.ts'
import { detectL4OrSecretLeak } from './memfs-guards.ts'
import { getPeopleProjectionWatermark, savePeopleProjectionWatermark } from './memory-controls.ts'

export const ABOUT_YOU_SLUG = 'system/about-you'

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
  const val = typeof c.value === 'string' ? c.value.trim() : c.valueJson
  const qual = c.qualifier ? ` (${c.qualifier})` : ''
  return `${c.predicate}${qual}: ${val}`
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

export interface ConsolidatedFindingInput {
  subjectId: string
  predicate: string
  qualifier?: string
  value: string
  occurredAtIso?: string
  sourceRef: string
  cardinality?: 'single' | 'multi'
}

export interface AboutYouConsolidationResult {
  aboutYouWritten: boolean
  personSlugsWritten: string[]
  promotedClaimIds: string[]
  supersededClaimIds: string[]
  commitWatermark?: () => void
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
 * 1. Promotes verified findings into `agent_consolidated` temporal claims, closing `t_valid_to` on superseded conflicting facts.
 * 2. Projects public non-L4 identity, role, timezone, preferences, and speaking style into `work-brain/system/about-you.md`
 *    so cloud-LLM Chief and Twin both receive owner identity (`A3`) while `L4` secrets remain strictly locked in `private-brain`.
 * 3. Synthesizes clean `work-brain/people/<slug>.md` pages for active counterparties without confirmation spam.
 */
export function consolidateAboutYouAndPeople(params: {
  owner: string
  store: Store
  claims: ClaimsStore
  dualBrain: DualBrainKB
  findings?: readonly ConsolidatedFindingInput[]
  writePage: (page: DreamPageConsolidation) => void
  deferWatermarkCommit?: boolean
  nowMs?: number
}): AboutYouConsolidationResult {
  const now = params.nowMs ?? Date.now()
  const nowIso = new Date(now).toISOString()
  if (params.store.knowledgeJournal.isMemoryPaused(params.owner).paused) {
    return { aboutYouWritten: false, personSlugsWritten: [], promotedClaimIds: [], supersededClaimIds: [] }
  }

  const promotedClaimIds: string[] = []
  const supersededClaimIds: string[] = []

  for (const finding of params.findings ?? []) {
    if (!isShareablePublicLine(finding.value)) continue
    const rec = params.claims.reconcileClaim({
      owner: params.owner,
      brain: 'work',
      subjectId: finding.subjectId,
      predicate: finding.predicate,
      qualifier: finding.qualifier ?? '',
      value: finding.value,
      cardinality: finding.cardinality,
      trustTag: 'agent_consolidated',
      consolidationScope: 'agent_consolidated',
      sensitivity: 'normal',
      occurredAt: finding.occurredAtIso ?? nowIso,
      recordedAt: nowIso,
      sourceRef: finding.sourceRef,
    })
    if (rec.claim) promotedClaimIds.push(rec.claim.claimId)
    supersededClaimIds.push(...rec.supersededIds)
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

  let aboutYouWritten = false
  if (identityLines.length > 0 || preferenceLines.length > 0 || styleLines.length > 0) {
    const sections: string[] = []
    if (identityLines.length > 0) {
      sections.push(`## Identity & Role\n${[...new Set(identityLines)].slice(0, 20).join('\n')}`)
    }
    if (preferenceLines.length > 0) {
      sections.push(`## Working Preferences & Decisions\n${[...new Set(preferenceLines)].slice(0, 30).join('\n')}`)
    }
    if (styleLines.length > 0) {
      sections.push(`## Communication Style\n${[...new Set(styleLines)].slice(0, 20).join('\n')}`)
    }
    const compiledTruth = sections.join('\n\n').trim()
    if (compiledTruth && isShareablePublicLine(compiledTruth.replace(/\n+/gu, ' '))) {
      params.writePage({
        slug: ABOUT_YOU_SLUG,
        title: 'About You',
        compiledTruth,
        trustTag: 'agent_consolidated',
        sensitivity: 'normal',
        sourceRef: 'consolidation:about-you',
        extraFrontmatter: { consolidation_scope: 'agent_consolidated' },
      })
      aboutYouWritten = true
    }
  }

  // 5. Incremental Person Pages (`work-brain/people/<slug>.md`) from verified + agent_consolidated work claims (`I6` watermarked)
  const activeWorkClaims = params.claims.queryClaims({
    owner: params.owner,
    brain: 'work',
    status: 'active',
    maxSensitivity: 'normal',
    isExternalCaller: true,
    limit: 1000,
  })
  const byPersonSlug = new Map<string, KbClaimRecord[]>()
  for (const c of activeWorkClaims) {
    if (!isConsolidatedOrVerifiedActiveClaim(c)) continue
    const pSlug = personSlugOf(c.subjectId)
    if (!pSlug) continue
    let list = byPersonSlug.get(pSlug)
    if (!list) {
      list = []
      byPersonSlug.set(pSlug, list)
    }
    list.push(c)
  }

  const prevWatermark = getPeopleProjectionWatermark(params.store.rawDb, params.owner)
  let prevDigests: Record<string, string> = {}
  if (prevWatermark?.snapshotJson) {
    try {
      const parsed = JSON.parse(prevWatermark.snapshotJson) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        prevDigests = parsed as Record<string, string>
      }
    } catch { /* ignore */ }
  }
  const nextDigests: Record<string, string> = { ...prevDigests }

  const personSlugsWritten: string[] = []
  for (const [slug, personClaims] of byPersonSlug.entries()) {
    const facts: string[] = []
    for (const c of personClaims) {
      const line = formatClaimText(c)
      if (!isShareablePublicLine(line)) continue
      const provenanceNote = c.provenance?.footnote ? ` ${c.provenance.footnote}` : ''
      facts.push(`- **${c.predicate}**${c.qualifier ? ` (${c.qualifier})` : ''}: ${typeof c.value === 'string' ? c.value : c.valueJson}${provenanceNote}`)
    }
    if (facts.length === 0) continue
    const rawName = slug.slice('people/'.length).replace(/[-_]+/gu, ' ').trim()
    const title = rawName ? rawName.replace(/\b\w/gu, ch => ch.toUpperCase()) : slug
    const compiledTruth = `## Current Profile & Working Context\n${[...new Set(facts)].slice(0, 24).join('\n')}`
    const pageExists = Boolean(params.dualBrain.readPage('work', slug, 'owner'))
    if (pageExists && prevDigests[slug] === compiledTruth) {
      continue
    }
    params.writePage({
      slug,
      title,
      compiledTruth,
      trustTag: 'agent_consolidated',
      sensitivity: 'normal',
      sourceRef: `consolidation:${slug}`,
      wikilinks: [ABOUT_YOU_SLUG],
      extraFrontmatter: { consolidation_scope: 'agent_consolidated' },
    })
    nextDigests[slug] = compiledTruth
    personSlugsWritten.push(slug)
  }

  let commitWatermark: (() => void) | undefined
  if (personSlugsWritten.length > 0) {
    const maxEventRow = params.store.rawDb.prepare('SELECT COALESCE(MAX(rowid), 0) AS id FROM events').get() as { id?: number } | undefined
    const snapshotJson = JSON.stringify(nextDigests)
    const lastEventRowid = Number(maxEventRow?.id ?? prevWatermark?.lastEventRowid ?? 0)
    commitWatermark = () => {
      savePeopleProjectionWatermark(params.store.rawDb, params.owner, {
        lastEventRowid,
        lastOutboundUpdatedAt: now,
        snapshotJson,
        nowMs: now,
      })
    }
    if (!params.deferWatermarkCommit) {
      commitWatermark()
    }
  }

  return {
    aboutYouWritten,
    personSlugsWritten,
    promotedClaimIds,
    supersededClaimIds,
    ...(commitWatermark ? { commitWatermark } : {}),
  }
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
  findings?: readonly ConsolidatedFindingInput[]
  nowMs?: number
}): Promise<AboutYouConsolidationResult> {
  const pendingPages: DreamPageConsolidation[] = []
  const res = consolidateAboutYouAndPeople({
    ...params,
    deferWatermarkCommit: true,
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
  res.commitWatermark?.()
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
    if (page?.compiledTruth && page.compiledTruth !== '_No compiled truth yet._') {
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
    if (page?.compiledTruth && page.compiledTruth !== '_No compiled truth yet._') {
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
