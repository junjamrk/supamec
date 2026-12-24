import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { ensureBrainMemoryControlsSchema } from '../storage/migrations/100-brain-memory-controls.ts'
import { withStoreSavepoint } from '../storage/savepoint.ts'
import type { Store } from '../storage/store.ts'
import type { ClaimsStore, ClaimStatus, KbClaimRecord } from './claims-store.ts'
import { isContentOrSlugTombstoned } from './claims-store/mutations.ts'
import { escapeSqlLike, isMemoryPausedInDb } from './claims-store/read.ts'
import { normalizePageSlug, persistBrainBootFingerprint } from './dual-brain-pages.ts'
import type { DualBrainKB } from './dual-brain.ts'
import { containsSecret } from './ingest/document.ts'
import { assertContainedPath, detectL4OrSecretLeak } from './memfs-guards.ts'
import {
  importExternalMemories,
  type ExternalMemoryImportInput,
  type ExternalMemoryImportResult,
} from './memory-import.ts'
import { isForeignOwnerProtectedSlug, scopeKey } from './scope.ts'
import { listDocuments, removeDocument } from './scoped-documents.ts'
import type { BrainKind, SensitivityLevel, TrustTag } from './trust.ts'

export { importExternalMemories, type ExternalMemoryImportInput, type ExternalMemoryImportResult }

export interface CascadingForgetInput {
  owner: string
  query?: string
  claimId?: string
  pageSlug?: string
  documentId?: string
  brains?: readonly BrainKind[]
  readdBlockedDays?: number
  reason?: string
  nowMs?: number
}

export interface CascadingForgetResult {
  tombstoneId: string
  targetQuery: string
  purgedClaims: number
  purgedPages: number
  purgedChunks: number
  purgedSummaries: number
  purgedDoc2Query: number
  purgedOwnerMemory: number
  readdBlockedUntil: string
}

export interface SpeakingStyleRecord {
  owner: string
  scopeKind: 'global' | 'channel' | 'session'
  scopeId: string
  brain: BrainKind
  styleText: string
  rules: string[]
  sampleCount: number
  updatedAt: number
}

function hasTable(db: DatabaseSync, name: string): boolean {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name))
  } catch {
    return false
  }
}

export function isDocumentImportTombstoned(
  db: DatabaseSync,
  owner: string,
  doc: { documentId: string; path?: string; title?: string; text?: string },
  nowMs?: number,
): boolean {
  return isContentOrSlugTombstoned(db, owner, 'work', {
    documentId: doc.documentId,
    slug: doc.path,
    text: [doc.title, doc.text].filter(Boolean).join('\n'),
    nowIso: new Date(nowMs ?? Date.now()).toISOString(),
  })
}

export function isMemorySystemPaused(store: Store, owner: string): {
  paused: boolean
  reason: string
  updatedAt: number | null
} {
  try {
    return store.knowledgeJournal.isMemoryPaused(owner)
  } catch {
    return { paused: true, reason: 'pause_state_read_error', updatedAt: null }
  }
}

/**
 * Cascading Forget (`I5`):
 * Atomically purges matching claims, KB pages, uploaded document chunks (`scoped/` & `documents/`),
 * FTS5 + trigram rows, `kb_doc2query`, CSR PPR graph edges (`blocked_edge_tombstones`),
 * `owner_memory` entries, and LCM `summary_nodes`, recording a durable `memory_forget_tombstones` guard.
 */
export async function executeCascadingForget(params: {
  store: Store
  db: DatabaseSync
  claims: ClaimsStore
  dualBrain: DualBrainKB
  onGraphDirty: (brain?: BrainKind) => void
  input: CascadingForgetInput
}): Promise<CascadingForgetResult> {
  const { db, claims, dualBrain, input } = params
  if (isMemorySystemPaused(params.store, input.owner).paused || isMemoryPausedInDb(db, input.owner)) {
    throw new Error('Memory is paused by owner')
  }
  ensureBrainMemoryControlsSchema(db)
  const now = input.nowMs ?? Date.now()
  const blockedDays = Math.max(1, input.readdBlockedDays ?? 365)
  const readdBlockedUntil = new Date(now + blockedDays * 86_400_000).toISOString()

  const normalizedSlugInput = input.pageSlug?.trim() ? normalizePageSlug(input.pageSlug.trim()) : undefined
  if (normalizedSlugInput && isForeignOwnerProtectedSlug(normalizedSlugInput, input.owner)) {
    throw new Error('Cross-owner document or scoped page slug forbidden')
  }

  const queryTerm = (input.query ?? '').trim()
  const targetQuery = (queryTerm || normalizedSlugInput || input.claimId || input.documentId || '').trim()
  if (!targetQuery) {
    throw new Error('Cascading forget requires one of query, claimId, pageSlug, or documentId')
  }
  const allowedBrains: BrainKind[] = input.brains && input.brains.length > 0 ? [...input.brains] : ['work', 'private']
  const ownerHash = scopeKey(input.owner)
  const ownerBrainPrefix = `documents/${ownerHash}-b-`
  const ownerScopedPrefix = `scoped/${ownerHash}-`

  // 1. Pre-resolve canonical tombstone tokens & persist durable pending tombstones FIRST (`I5`)
  const preMatchedClaims = (queryTerm || input.claimId)
    ? claims.inspectForgetTargetClaims(input.owner, queryTerm || (input.claimId ?? ''), {
        brains: allowedBrains,
        ...(input.claimId ? { claimId: input.claimId } : {}),
      })
    : []
  const derivedClaimVal = !queryTerm && input.claimId && (preMatchedClaims[0]?.valueText?.length ?? 0) >= 3
    ? preMatchedClaims[0]!.valueText!
    : ''
  const effectiveTerm = queryTerm || derivedClaimVal
  const queryLower = effectiveTerm.toLowerCase()
  const hasCascadeTerm = queryTerm.length >= 1 || derivedClaimVal.length >= 3
  const escapedQueryPat = `%${escapeSqlLike(queryLower)}%`

  const tombstoneTokens: string[] = []
  if (queryTerm.length >= 1) tombstoneTokens.push(queryTerm.toLowerCase())
  if (normalizedSlugInput) tombstoneTokens.push(`slug:${normalizedSlugInput.toLowerCase()}`)
  if (input.documentId?.trim()) tombstoneTokens.push(`doc:${input.documentId.trim().toLowerCase()}`)
  for (const m of preMatchedClaims) {
    if (!tombstoneTokens.includes(m.factToken)) tombstoneTokens.push(m.factToken)
  }
  if (tombstoneTokens.length === 0) {
    tombstoneTokens.push(targetQuery.toLowerCase())
  }

  const tombstoneId = `fgt_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  // 2. Run core-DB atomic purges & tombstones BEFORE irreversible disk file deletion!
  let purgedClaims = 0
  let purgedOwnerMemory = 0
  let purgedSummaries = 0
  withStoreSavepoint(db, () => {
    const ins = db.prepare(`
      INSERT INTO memory_forget_tombstones(
        tombstone_id, owner, target_query, normalized_token, brains_json,
        purged_claims, purged_pages, purged_chunks, purged_summaries,
        readd_blocked_until, reason, created_at
      ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?)
    `)
    tombstoneTokens.forEach((tok, idx) => {
      const id = idx === 0 ? tombstoneId : `fgt_${randomUUID().replace(/-/g, '').slice(0, 16)}`
      ins.run(id, input.owner, targetQuery, tok, JSON.stringify(allowedBrains), readdBlockedUntil, input.reason ?? 'owner_forget', now)
    })

    if (queryTerm || input.claimId) {
      const claimPurge = claims.cascadingForgetClaims(input.owner, queryTerm || (input.claimId ?? ''), {
        brains: allowedBrains,
        ...(input.claimId ? { claimId: input.claimId } : {}),
        nowMs: now,
      })
      purgedClaims = claimPurge.purgedClaimIds.length
      if (input.claimId && derivedClaimVal.length >= 3) {
        for (const m of preMatchedClaims) {
          claims.recordBlockedEdgeTombstone(input.owner, m.subjectId, derivedClaimVal.toLowerCase(), {
            reason: 'owner_cascading_forget', nowMs: now,
          })
        }
      }
    }

    if (hasCascadeTerm && hasTable(db, 'owner_memory')) {
      if (hasTable(db, 'owner_memory_revisions')) {
        const revRes = db.prepare(`
          DELETE FROM owner_memory_revisions
          WHERE memory_id IN (SELECT id FROM owner_memory WHERE owner = ?)
            AND (
              lower(value) LIKE ? ESCAPE '\\'
              OR memory_id IN (
                SELECT id FROM owner_memory
                WHERE owner = ? AND (lower(key) LIKE ? ESCAPE '\\' OR lower(value) LIKE ? ESCAPE '\\' OR lower(project) LIKE ? ESCAPE '\\')
              )
            )
        `).run(input.owner, escapedQueryPat, input.owner, escapedQueryPat, escapedQueryPat, escapedQueryPat)
        purgedOwnerMemory += Number(revRes.changes ?? 0)
      }
      const res = db.prepare(`
        DELETE FROM owner_memory
        WHERE owner = ? AND (lower(key) LIKE ? ESCAPE '\\' OR lower(value) LIKE ? ESCAPE '\\' OR lower(project) LIKE ? ESCAPE '\\')
      `).run(input.owner, escapedQueryPat, escapedQueryPat, escapedQueryPat)
      purgedOwnerMemory += Number(res.changes ?? 0)
    }

    if (hasCascadeTerm && hasTable(db, 'situation_edges')) {
      db.prepare(`
        DELETE FROM situation_edges
        WHERE owner = ? AND (lower(src_node) LIKE ? ESCAPE '\\' OR lower(dst_node) LIKE ? ESCAPE '\\' OR lower(rationale) LIKE ? ESCAPE '\\')
      `).run(input.owner, escapedQueryPat, escapedQueryPat, escapedQueryPat)
    }

    if (hasCascadeTerm && hasTable(db, 'speaking_styles')) {
      const brainPh = allowedBrains.map(() => '?').join(', ')
      const styleRows = db.prepare(`
        SELECT scope_kind, scope_id, brain, style_text, rules_json
        FROM speaking_styles
        WHERE owner = ? AND brain IN (${brainPh})
          AND (lower(style_text) LIKE ? ESCAPE '\\' OR lower(rules_json) LIKE ? ESCAPE '\\')
      `).all(input.owner, ...allowedBrains, escapedQueryPat, escapedQueryPat) as Array<{
        scope_kind: string; scope_id: string; brain: string; style_text: string; rules_json: string
      }>
      const delStyle = db.prepare('DELETE FROM speaking_styles WHERE owner = ? AND scope_kind = ? AND scope_id = ? AND brain = ?')
      const updStyle = db.prepare('UPDATE speaking_styles SET style_text = ?, rules_json = ?, updated_at = ? WHERE owner = ? AND scope_kind = ? AND scope_id = ? AND brain = ?')
      for (const row of styleRows) {
        const keptLines = row.style_text.split(/\r?\n/u).filter(line => !line.toLowerCase().includes(queryLower)).join('\n').trim()
        let keptRules: string[] = []
        try {
          const parsed = JSON.parse(row.rules_json) as unknown
          if (Array.isArray(parsed)) keptRules = parsed.filter((x): x is string => typeof x === 'string' && !x.toLowerCase().includes(queryLower))
        } catch { /* ignore */ }
        if (!keptLines && keptRules.length === 0) delStyle.run(input.owner, row.scope_kind, row.scope_id, row.brain)
        else updStyle.run(keptLines || keptRules.join('\n'), JSON.stringify(keptRules), now, input.owner, row.scope_kind, row.scope_id, row.brain)
      }
    }

    if (hasCascadeTerm && hasTable(db, 'summary_nodes')) {
      const hasOwnerJoin = hasTable(db, 'sessions') && hasTable(db, 'runs')
      const summaryRows = (hasOwnerJoin
        ? db.prepare(`
            SELECT sn.node_id, sn.session_id, sn.summary_text
            FROM summary_nodes sn
            JOIN sessions s ON s.session_id = sn.session_id
            JOIN runs r ON r.run_id = s.run_id
            WHERE r.owner = ? AND lower(sn.summary_text) LIKE ? ESCAPE '\\'
          `).all(input.owner, escapedQueryPat)
        : []) as Array<{ node_id: string; session_id: string; summary_text: string }>
      const updateSummary = db.prepare('UPDATE summary_nodes SET summary_text = ? WHERE node_id = ?')
      const detachChildren = db.prepare('UPDATE summary_nodes SET parent_id = NULL WHERE parent_id = ?')
      const deleteSummary = db.prepare('DELETE FROM summary_nodes WHERE node_id = ?')
      const deletedNodeIdsBySession = new Map<string, Set<string>>()
      for (const row of summaryRows) {
        const filtered = row.summary_text.split(/\r?\n/u).filter(line => !line.toLowerCase().includes(queryLower)).join('\n').trim()
        if (!filtered) {
          detachChildren.run(row.node_id)
          deleteSummary.run(row.node_id)
          let set = deletedNodeIdsBySession.get(row.session_id)
          if (!set) { set = new Set<string>(); deletedNodeIdsBySession.set(row.session_id, set) }
          set.add(row.node_id)
        } else {
          updateSummary.run(filtered, row.node_id)
        }
        purgedSummaries += 1
      }
      if (deletedNodeIdsBySession.size > 0) {
        const updParentChildren = db.prepare('UPDATE summary_nodes SET child_ids_json = ? WHERE node_id = ?')
        for (const [sessId, deletedIds] of deletedNodeIdsBySession.entries()) {
          const parents = db.prepare('SELECT node_id, child_ids_json FROM summary_nodes WHERE session_id = ?').all(sessId) as Array<{ node_id: string; child_ids_json: string }>
          for (const p of parents) {
            try {
              const arr = JSON.parse(p.child_ids_json) as unknown
              if (!Array.isArray(arr)) continue
              const filteredChildren = arr.filter((id): id is string => typeof id === 'string' && !deletedIds.has(id))
              if (filteredChildren.length !== arr.length) updParentChildren.run(JSON.stringify(filteredChildren), p.node_id)
            } catch { /* ignore */ }
          }
        }
      }
    }
  })

  // 3. Purge or redact matching KB pages + owner-scoped document chunks
  let purgedPages = 0
  let purgedChunks = 0
  let purgedDoc2Query = 0
  const purgedSlugsByBrain = new Map<BrainKind, Set<string>>([['work', new Set()], ['private', new Set()]])
  const purgedGroups: string[] = []

  const deleteDoc2QueryOnDb = (targetDb: DatabaseSync, brain: BrainKind): number => {
    if (!hasTable(targetDb, 'kb_doc2query')) return 0
    let removed = 0
    for (const slug of purgedSlugsByBrain.get(brain) ?? []) {
      removed += Number(targetDb.prepare('DELETE FROM kb_doc2query WHERE brain = ? AND slug = ?').run(brain, slug).changes ?? 0)
    }
    if (brain === 'work') {
      for (const group of purgedGroups) {
        removed += Number(targetDb.prepare('DELETE FROM kb_doc2query WHERE brain = ? AND slug GLOB ?').run('work', `${group}/*`).changes ?? 0)
      }
    }
    if (hasCascadeTerm) {
      const res = targetDb.prepare(`
        DELETE FROM kb_doc2query
        WHERE brain = ?
          AND ((NOT (slug GLOB 'documents/*' OR slug GLOB 'scoped/*')) OR slug GLOB ? OR slug GLOB ?)
          AND (lower(slug) LIKE ? ESCAPE '\\' OR lower(queries_json) LIKE ? ESCAPE '\\' OR lower(bilingual_terms_json) LIKE ? ESCAPE '\\')
      `).run(brain, `${ownerBrainPrefix}*`, `${ownerScopedPrefix}*`, escapedQueryPat, escapedQueryPat, escapedQueryPat)
      removed += Number(res.changes ?? 0)
    }
    return removed
  }

  for (const brain of allowedBrains) {
    await dualBrain.flushBrainWrites(brain)
    const adapter = dualBrain.adapterFor(brain)
    const adapterDb = adapter.getDatabase()

    if (brain === 'work') {
      if (input.documentId && /^[a-f0-9]{32}$/u.test(input.documentId)) {
        if (removeDocument(adapter, input.owner, { kind: 'brain' }, input.documentId)) {
          purgedGroups.push(`${ownerBrainPrefix}${input.documentId}`)
          purgedChunks += 1
        }
      }
      if (hasCascadeTerm && hasTable(adapterDb, 'kb_docs')) {
        const chunkRows = adapterDb.prepare(`
          SELECT slug FROM kb_docs
          WHERE (slug GLOB ? OR slug GLOB ?)
            AND (lower(title) LIKE ? ESCAPE '\\' OR lower(compiled_truth) LIKE ? ESCAPE '\\' OR lower(source_ref) LIKE ? ESCAPE '\\' OR lower(frontmatter_json) LIKE ? ESCAPE '\\')
        `).all(`${ownerBrainPrefix}*`, `${ownerScopedPrefix}*`, escapedQueryPat, escapedQueryPat, escapedQueryPat, escapedQueryPat) as Array<{ slug: string }>
        const groups = new Set<string>()
        for (const r of chunkRows) {
          const idx = r.slug.lastIndexOf('/')
          if (idx > 0) groups.add(r.slug.slice(0, idx))
        }
        for (const group of groups) {
          const mBrain = new RegExp(`^documents/${ownerHash}-b-([a-f0-9]{32})$`, 'u').exec(group)
          if (mBrain?.[1]) {
            if (removeDocument(adapter, input.owner, { kind: 'brain' }, mBrain[1])) {
              purgedGroups.push(group)
              purgedChunks += 1
              const docTok = `doc:${mBrain[1].toLowerCase()}`
              if (!tombstoneTokens.includes(docTok)) {
                tombstoneTokens.push(docTok)
                db.prepare(`
                  INSERT INTO memory_forget_tombstones(
                    tombstone_id, owner, target_query, normalized_token, brains_json,
                    purged_claims, purged_pages, purged_chunks, purged_summaries,
                    readd_blocked_until, reason, created_at
                  ) VALUES (?, ?, ?, ?, ?, 0, 0, 1, 0, ?, ?, ?)
                `).run(`fgt_${randomUUID().replace(/-/g, '').slice(0, 16)}`, input.owner, targetQuery, docTok, JSON.stringify(allowedBrains), readdBlockedUntil, input.reason ?? 'owner_forget', now)
              }
            }
            continue
          }
          if (!group.startsWith(ownerScopedPrefix)) continue
          const dir = join(adapter.repoDir, group)
          assertContainedPath(join(adapter.repoDir, 'scoped'), dir)
          const countRow = adapterDb.prepare('SELECT COUNT(*) AS c FROM kb_docs WHERE slug GLOB ?').get(`${group}/*`) as { c?: number } | undefined
          if (existsSync(dir) && lstatSync(dir).isDirectory()) rmSync(dir, { recursive: true, force: true })
          adapter.replaceScopedGroup(group, [])
          persistBrainBootFingerprint(adapter.repoDir, adapter.brain, adapterDb)
          purgedGroups.push(group)
          purgedChunks += Math.max(1, Number(countRow?.c ?? 1))
        }
      }
    }

    if (normalizedSlugInput) {
      const deleted = await dualBrain.deletePage(brain, normalizedSlugInput, `kb(${brain}): cascading forget ${normalizedSlugInput}`)
      if (deleted) {
        purgedPages += 1
        purgedSlugsByBrain.get(brain)?.add(normalizedSlugInput)
      }
    } else if (hasCascadeTerm && hasTable(adapterDb, 'kb_docs')) {
      const docs = adapterDb.prepare(`
        SELECT slug, title, compiled_truth, trust_tag, sensitivity, source_ref
        FROM kb_docs
        WHERE NOT (slug GLOB 'documents/*' OR slug GLOB 'scoped/*')
      `).all() as Array<{ slug: string; title: string; compiled_truth: string; trust_tag: string; sensitivity: string; source_ref: string }>
      for (const doc of docs) {
        const fullPage = dualBrain.readPage(brain, doc.slug, 'owner')
        const truthText = fullPage?.compiledTruth ?? doc.compiled_truth ?? ''
        const timelineText = fullPage?.timeline ?? ''
        const fmObj = fullPage?.frontmatter ?? {}
        const slugMatch = doc.slug.toLowerCase().includes(queryLower) || doc.title.toLowerCase().includes(queryLower)
        const truthMatch = truthText.toLowerCase().includes(queryLower)
        const timelineMatch = timelineText.toLowerCase().includes(queryLower)
        const fmMatch = JSON.stringify(fmObj).toLowerCase().includes(queryLower)
        if (!slugMatch && !truthMatch && !timelineMatch && !fmMatch) continue
        if (slugMatch) {
          const deleted = await dualBrain.deletePage(brain, doc.slug, `kb(${brain}): cascading forget ${doc.slug}`)
          if (deleted) {
            purgedPages += 1
            purgedSlugsByBrain.get(brain)?.add(doc.slug)
          }
        } else {
          const nextTruth = truthText.split(/\r?\n/u).filter(line => !line.toLowerCase().includes(queryLower)).join('\n').trim()
          const nextTimeline = timelineText.split(/\r?\n/u).filter(line => !line.toLowerCase().includes(queryLower)).join('\n').trim()
          const cleanedFm: Record<string, string> = {}
          for (const [k, v] of Object.entries(fmObj)) {
            if (k === 'queries' || k === 'aliases') {
              const keptTerms = String(v).split(',').map(t => t.trim()).filter(t => t && !t.toLowerCase().includes(queryLower))
              if (keptTerms.length > 0) cleanedFm[k] = keptTerms.join(', ')
              continue
            }
            if (!String(v).toLowerCase().includes(queryLower)) cleanedFm[k] = String(v)
          }
          const keptLinks = (fullPage?.wikilinks ?? []).filter(w => !w.toLowerCase().includes(queryLower))
          if (!nextTruth && !nextTimeline) {
            const deleted = await dualBrain.deletePage(brain, doc.slug, `kb(${brain}): cascading forget empty ${doc.slug}`)
            if (deleted) {
              purgedPages += 1
              purgedSlugsByBrain.get(brain)?.add(doc.slug)
            }
          } else {
            purgedSlugsByBrain.get(brain)?.add(doc.slug)
            await dualBrain.writePage({
              brain,
              slug: doc.slug,
              title: doc.title,
              compiledTruth: nextTruth || '_Redacted by owner forget._',
              timelineEntry: nextTimeline,
              appendTimeline: false,
              clearTimeline: !nextTimeline,
              replaceMetadata: true,
              wikilinks: keptLinks,
              trustTag: (fullPage?.trustTag ?? doc.trust_tag) as TrustTag,
              sensitivity: (fullPage?.sensitivity ?? doc.sensitivity) as SensitivityLevel,
              sourceRef: fullPage?.sourceRef ?? doc.source_ref,
              extraFrontmatter: cleanedFm,
              caller: 'owner',
              commitMessage: `kb(${brain}): redact forgotten fact from ${doc.slug}`,
              nowMs: now,
            })
            purgedPages += 1
          }
        }
      }
    }
    await dualBrain.flushBrainWrites(brain)
    purgedDoc2Query += deleteDoc2QueryOnDb(adapterDb, brain)
    if (db !== adapterDb) purgedDoc2Query += deleteDoc2QueryOnDb(db, brain)
  }

  db.prepare(`
    UPDATE memory_forget_tombstones
    SET purged_claims = ?, purged_pages = ?, purged_chunks = ?, purged_summaries = ?
    WHERE tombstone_id = ?
  `).run(purgedClaims, purgedPages, purgedChunks, purgedSummaries, tombstoneId)

  for (const brain of allowedBrains) params.onGraphDirty(brain)
  return {
    tombstoneId,
    targetQuery,
    purgedClaims,
    purgedPages,
    purgedChunks,
    purgedSummaries,
    purgedDoc2Query,
    purgedOwnerMemory,
    readdBlockedUntil,
  }
}

export function upsertSpeakingStyle(
  db: DatabaseSync,
  input: {
    owner: string
    scopeKind: 'global' | 'channel' | 'session'
    scopeId: string
    brain?: BrainKind
    styleText: string
    rules?: readonly string[]
    append?: boolean
    nowMs?: number
  },
): SpeakingStyleRecord {
  if (isMemoryPausedInDb(db, input.owner)) {
    throw new Error('Memory is paused by owner')
  }
  ensureBrainMemoryControlsSchema(db)
  const brain: BrainKind = input.brain ?? 'work'
  const scopeId = input.scopeKind === 'global' ? 'global' : input.scopeId.trim()
  if (!scopeId) throw new Error('scopeId is required for speaking style')
  const cleanText = input.styleText.trim()
  if (!cleanText) throw new Error('styleText must be non-empty')
  if (brain === 'work' && (containsSecret(cleanText) || detectL4OrSecretLeak(cleanText).leaked)) {
    throw new Error('Speaking style in work brain cannot contain secrets or L4 data')
  }
  const now = input.nowMs ?? Date.now()

  const existing = db.prepare(`
    SELECT style_text, rules_json, sample_count
    FROM speaking_styles
    WHERE owner = ? AND scope_kind = ? AND scope_id = ? AND brain = ?
  `).get(input.owner, input.scopeKind, scopeId, brain) as { style_text?: string; rules_json?: string; sample_count?: number } | undefined

  let mergedRules: string[] = []
  if (existing?.rules_json) {
    try {
      const parsed = JSON.parse(existing.rules_json) as unknown
      if (Array.isArray(parsed)) mergedRules = parsed.filter((x): x is string => typeof x === 'string')
    } catch { /* ignore */ }
  }
  for (const r of input.rules ?? []) {
    const trimmed = r.trim()
    if (trimmed && !mergedRules.includes(trimmed)) mergedRules.push(trimmed)
  }

  // No 240-char truncation (`I9`): preserve full per-session & per-channel speaking style without wiping existing lines on duplicate append
  const nextStyleText = input.append && existing?.style_text
    ? (existing.style_text.split(/\r?\n/u).map(l => l.trim()).includes(cleanText) || existing.style_text.includes(cleanText)
        ? existing.style_text
        : `${existing.style_text}\n${cleanText}`)
    : cleanText
  const nextCount = existing ? Number(existing.sample_count ?? 1) + 1 : 1

  db.prepare(`
    INSERT INTO speaking_styles(owner, scope_kind, scope_id, brain, style_text, rules_json, sample_count, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner, scope_kind, scope_id, brain) DO UPDATE SET
      style_text = excluded.style_text,
      rules_json = excluded.rules_json,
      sample_count = excluded.sample_count,
      updated_at = excluded.updated_at
  `).run(input.owner, input.scopeKind, scopeId, brain, nextStyleText, JSON.stringify(mergedRules), nextCount, now)

  return {
    owner: input.owner,
    scopeKind: input.scopeKind,
    scopeId,
    brain,
    styleText: nextStyleText,
    rules: mergedRules,
    sampleCount: nextCount,
    updatedAt: now,
  }
}

export function listSpeakingStyles(
  db: DatabaseSync,
  owner: string,
  filter: { scopeKind?: 'global' | 'channel' | 'session'; scopeId?: string; includePrivate?: boolean; ignorePause?: boolean } = {},
): SpeakingStyleRecord[] {
  if (!filter.ignorePause && isMemoryPausedInDb(db, owner)) return []
  ensureBrainMemoryControlsSchema(db)
  const brains: BrainKind[] = filter.includePrivate ? ['work', 'private'] : ['work']
  const rows = db.prepare(`
    SELECT owner, scope_kind, scope_id, brain, style_text, rules_json, sample_count, updated_at
    FROM speaking_styles
    WHERE owner = ?
      AND brain IN (${brains.map(() => '?').join(', ')})
      AND (? IS NULL OR scope_kind = ?)
      AND (? IS NULL OR scope_id = ?)
    ORDER BY updated_at DESC
  `).all(
    owner,
    ...brains,
    filter.scopeKind ?? null,
    filter.scopeKind ?? null,
    filter.scopeId ?? null,
    filter.scopeId ?? null,
  ) as Array<Record<string, unknown>>

  return rows.map((r) => {
    let rules: string[] = []
    try {
      const parsed = JSON.parse(String(r.rules_json ?? '[]')) as unknown
      if (Array.isArray(parsed)) rules = parsed.filter((x): x is string => typeof x === 'string')
    } catch { /* ignore */ }
    return {
      owner: String(r.owner),
      scopeKind: String(r.scope_kind) as 'global' | 'channel' | 'session',
      scopeId: String(r.scope_id),
      brain: String(r.brain) as BrainKind,
      styleText: String(r.style_text),
      rules,
      sampleCount: Number(r.sample_count ?? 1),
      updatedAt: Number(r.updated_at ?? 0),
    }
  })
}

export function resolveEffectiveSpeakingStyle(
  db: DatabaseSync,
  owner: string,
  opts: { sessionId?: string; channel?: string; includePrivate?: boolean } = {},
): string {
  const all = listSpeakingStyles(db, owner, { includePrivate: opts.includePrivate })
  const parts: string[] = []
  if (opts.sessionId) {
    const sess = all.find(s => s.scopeKind === 'session' && s.scopeId === opts.sessionId)
    if (sess) parts.push(`[Session Style (${sess.scopeId})]\n${sess.styleText}`)
  }
  const derivedChannel = opts.channel ?? (opts.sessionId ? opts.sessionId.split(':', 1)[0] : undefined)
  if (derivedChannel) {
    const ch = all.find(s => s.scopeKind === 'channel' && s.scopeId === derivedChannel)
    if (ch) parts.push(`[Channel Style (${ch.scopeId})]\n${ch.styleText}`)
  }
  const globalStyle = all.find(s => s.scopeKind === 'global')
  if (globalStyle) parts.push(`[Global Style]\n${globalStyle.styleText}`)
  return parts.join('\n\n')
}

export async function inspectMemoryState(params: {
  owner: string
  store: Store
  db: DatabaseSync
  claims: ClaimsStore
  dualBrain: DualBrainKB
  includePrivate: boolean
  limit?: number
}): Promise<{
  paused: boolean
  pauseReason: string
  claims: KbClaimRecord[]
  pages: Array<{ brain: BrainKind; slug: string; title: string; trustTag: string; sensitivity: string; updatedAt: number }>
  brainDocuments: ReturnType<typeof listDocuments>
  speakingStyles: SpeakingStyleRecord[]
  forgetTombstones: Array<{ tombstoneId: string; targetQuery: string; readdBlockedUntil: string; createdAt: number }>
}> {
  ensureBrainMemoryControlsSchema(params.db)
  const pause = isMemorySystemPaused(params.store, params.owner)
  if (pause.paused) {
    return {
      paused: true,
      pauseReason: pause.reason,
      claims: [],
      pages: [],
      brainDocuments: [],
      speakingStyles: [],
      forgetTombstones: [],
    }
  }
  const limit = Math.max(1, Math.min(200, params.limit ?? 100))
  const brains: BrainKind[] = params.includePrivate ? ['work', 'private'] : ['work']

  const claimsList = params.claims.queryClaims({
    owner: params.owner,
    brains,
    status: 'all',
    maxSensitivity: params.includePrivate ? 'l4' : 'normal',
    isExternalCaller: !params.includePrivate,
    limit,
  })

  const pages: Array<{ brain: BrainKind; slug: string; title: string; trustTag: string; sensitivity: string; updatedAt: number }> = []
  for (const brain of brains) {
    const docs = await params.dualBrain.adapterFor(brain).listDocuments({
      maxSensitivity: brain === 'private' ? 'l4' : 'normal',
      isExternalCaller: !params.includePrivate,
    })
    for (const d of docs) {
      if (d.slug.startsWith('documents/') || d.slug.startsWith('scoped/')) continue
      pages.push({
        brain,
        slug: d.slug,
        title: d.title,
        trustTag: d.trustTag,
        sensitivity: d.sensitivity,
        updatedAt: d.updatedAt,
      })
      if (pages.length >= limit * brains.length) break
    }
  }

  const brainDocuments = listDocuments(
    params.dualBrain.workAdapter.getDatabase(),
    params.owner,
    { kind: 'brain' },
  )

  const speakingStyles = listSpeakingStyles(params.db, params.owner, {
    includePrivate: params.includePrivate,
  })

  const forgetRows = params.db.prepare(`
    SELECT tombstone_id, target_query, readd_blocked_until, created_at
    FROM memory_forget_tombstones
    WHERE owner = ?
    ORDER BY created_at DESC LIMIT 50
  `).all(params.owner) as Array<Record<string, unknown>>

  return {
    paused: pause.paused,
    pauseReason: pause.reason,
    claims: claimsList,
    pages,
    brainDocuments,
    speakingStyles,
    forgetTombstones: forgetRows.map(r => ({
      tombstoneId: String(r.tombstone_id),
      targetQuery: String(r.target_query),
      readdBlockedUntil: String(r.readd_blocked_until),
      createdAt: Number(r.created_at ?? 0),
    })),
  }
}

export function editClaimControl(params: {
  owner: string
  claimId: string
  claims: ClaimsStore
  patch: {
    value?: unknown
    qualifier?: string
    status?: ClaimStatus
    confidence?: number
  }
}): KbClaimRecord | null {
  return params.claims.updateClaim(params.owner, params.claimId, {
    ...params.patch,
    trustTag: 'owner_verified',
  })
}

export function getPeopleProjectionWatermark(db: DatabaseSync, owner: string): {
  lastEventRowid: number
  lastOutboundUpdatedAt: number
  snapshotJson: string
} | null {
  ensureBrainMemoryControlsSchema(db)
  const row = db.prepare(`
    SELECT last_event_rowid, last_outbound_updated_at, snapshot_json
    FROM people_projection_watermarks WHERE owner = ?
  `).get(owner) as { last_event_rowid?: number; last_outbound_updated_at?: number; snapshot_json?: string } | undefined
  if (!row) return null
  return {
    lastEventRowid: Number(row.last_event_rowid ?? 0),
    lastOutboundUpdatedAt: Number(row.last_outbound_updated_at ?? 0),
    snapshotJson: String(row.snapshot_json ?? '{}'),
  }
}

export function savePeopleProjectionWatermark(
  db: DatabaseSync,
  owner: string,
  watermark: { lastEventRowid: number; lastOutboundUpdatedAt: number; snapshotJson: string; nowMs?: number },
): void {
  ensureBrainMemoryControlsSchema(db)
  db.prepare(`
    INSERT INTO people_projection_watermarks(owner, last_event_rowid, last_outbound_updated_at, snapshot_json, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(owner) DO UPDATE SET
      last_event_rowid = excluded.last_event_rowid,
      last_outbound_updated_at = excluded.last_outbound_updated_at,
      snapshot_json = excluded.snapshot_json,
      updated_at = excluded.updated_at
  `).run(owner, watermark.lastEventRowid, watermark.lastOutboundUpdatedAt, watermark.snapshotJson, watermark.nowMs ?? Date.now())
}
