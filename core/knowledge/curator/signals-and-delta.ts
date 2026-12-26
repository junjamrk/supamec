import { immutableSet } from '../../sdk/collections.ts'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isLocalOnlyStream } from '../../connectors/local-only.ts'
import type { Store } from '../../storage/store.ts'
import { segmentForCjkFts } from '../cjk-fts.ts'
import { ClaimsStore, type LearningSignalRecord } from '../claims-store.ts'
import { matterStreams, openMatters } from '../fixed-context-data.ts'
import { detectL4OrSecretLeak } from '../memfs.ts'
import type { BrainKind, SensitivityLevel } from '../trust.ts'
import type { NightlyScope } from '../nightly-scope.ts'
import {
  EXPEL_INITIAL_SCORE,
  OWNER_LOCKED_END_RE,
  OWNER_LOCKED_START_RE,
  READD_BLOCK_DAYS,
  type ParsedExpeLBullet,
  type ReaddTombstone,
  type ReflectorInputBundle,
} from './schemas.ts'
import { isVerifiedTrajectory } from '../signals.ts'
import { isNonSemanticPatternId, normalizeTrajectoryPatternSlug } from './pattern-slug.ts'

export * from './schemas.ts'

// ---- Stable Line Anchor (`L<line>#<hash4>`) Helpers ----

export function computeLineHash4(lineText: string): string {
  return createHash('sha256').update(lineText.trim(), 'utf8').digest('hex').slice(0, 4)
}

export function formatLineAnchor(lineNumber1Based: number, lineText: string): string {
  return `L${lineNumber1Based}#${computeLineHash4(lineText)}`
}

export function parseLineAnchor(anchor: string): { line: number, hash4: string } | null {
  const m = /^L(\d+)#([0-9a-f]{4})$/iu.exec(anchor.trim())
  if (!m) return null
  return { line: Number(m[1]), hash4: m[2]!.toLowerCase() }
}

// ---- ExpeL Bullet Score Helpers ----

const EXPEL_META_RE = /^(\s*[-*+]\s+)\[(?:rule:([^|\]]+)\|)?score:(-?\d+)\]\s*(.*)$/u

export function parseExpeLBullet(line: string): ParsedExpeLBullet {
  const meta = EXPEL_META_RE.exec(line)
  if (meta) {
    return {
      isBullet: true,
      prefix: meta[1]!,
      ...(meta[2] ? { bulletId: meta[2].trim() } : {}),
      score: Number(meta[3]),
      hasExplicitScore: true,
      body: meta[4]!.trim(),
    }
  }
  const plain = /^(\s*[-*+]\s+)(.*)$/u.exec(line)
  if (plain) {
    return {
      isBullet: true,
      prefix: plain[1]!,
      score: EXPEL_INITIAL_SCORE,
      hasExplicitScore: false,
      body: plain[2]!.trim(),
    }
  }
  return {
    isBullet: false,
    prefix: '',
    score: EXPEL_INITIAL_SCORE,
    hasExplicitScore: false,
    body: line.trim(),
  }
}

export function renderExpeLBullet(opts: {
  prefix?: string
  bulletId?: string
  score: number
  body: string
}): string {
  const prefix = opts.prefix ?? '- '
  const tag = opts.bulletId
    ? `[rule:${opts.bulletId}|score:${opts.score}]`
    : `[score:${opts.score}]`
  return `${prefix}${tag} ${opts.body.trim()}`
}

// ---- Lexical Similarity (Embedding-Free CJK Bigram + Identifier Jaccard) ----

export function tokenizeForLexicalMatch(text: string): string[] {
  const clean = text
    .replace(/\[(?:rule:[^|\]]+\|)?score:-?\d+\]/giu, ' ')
    .replace(/\[dream:[^\]]+\]/giu, ' ')
    .trim()
  if (!clean) return []
  const seg = segmentForCjkFts(clean, { forQuery: true })
  return [...new Set(seg.split(/\s+/u).map(s => s.trim().toLowerCase()).filter(t => t.length >= 2))]
}

export function computeLexicalJaccard(a: string, b: string): number {
  const ta = new Set(tokenizeForLexicalMatch(a))
  const tb = new Set(tokenizeForLexicalMatch(b))
  if (ta.size === 0 || tb.size === 0) return 0
  let inter = 0
  for (const t of ta) {
    if (tb.has(t)) inter += 1
  }
  const union = ta.size + tb.size - inter
  return union > 0 ? inter / union : 0
}

// ---- 14-day `readd_blocked_until` Tombstone Store ----

export function readTombstones(tombstoneFilePath: string): ReaddTombstone[] {
  if (!existsSync(tombstoneFilePath)) return []
  try {
    const parsed = JSON.parse(readFileSync(tombstoneFilePath, 'utf8')) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed as ReaddTombstone[]
  } catch {
    return []
  }
}

export function writeTombstones(tombstoneFilePath: string, tombstones: readonly ReaddTombstone[]): void {
  mkdirSync(dirname(tombstoneFilePath), { recursive: true })
  writeFileSync(tombstoneFilePath, `${JSON.stringify(tombstones, null, 2)}\n`, 'utf8')
}

export function appendReaddTombstone(
  tombstoneFilePath: string,
  input: {
    brain: BrainKind
    slug?: string
    text: string
    reason: string
    nowMs: number
    blockedDays?: number
  },
): ReaddTombstone {
  const existing = readTombstones(tombstoneFilePath)
  const blockedDays = input.blockedDays ?? READD_BLOCK_DAYS
  const createdAtIso = new Date(input.nowMs).toISOString()
  const readdBlockedUntil = new Date(input.nowMs + blockedDays * 86_400_000).toISOString()
  const tomb: ReaddTombstone = {
    tombstoneId: `tomb_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    brain: input.brain,
    ...(input.slug ? { slug: input.slug } : {}),
    text: input.text.trim(),
    tokens: tokenizeForLexicalMatch(input.text),
    reason: input.reason,
    createdAtIso,
    readdBlockedUntil,
  }
  const pruned = existing.filter(t => t.readdBlockedUntil > createdAtIso)
  pruned.push(tomb)
  writeTombstones(tombstoneFilePath, pruned)
  return tomb
}

export function readSqliteTombstones(
  db: DatabaseSync | undefined,
  owner: string,
  brain: BrainKind,
  nowIso: string,
): ReaddTombstone[] {
  if (!db) return []
  const out: ReaddTombstone[] = []
  try {
    const claimRows = ClaimsStore.openExisting(db)?.activeTombstones(owner, brain, nowIso) ?? []
    for (const r of claimRows) {
      let text = String(r.value_json ?? '')
      try {
        const parsed = JSON.parse(text) as unknown
        if (typeof parsed === 'string') text = parsed
      } catch {
        // keep raw
      }
      if (!text.trim()) continue
      out.push({
        tombstoneId: String(r.claim_id),
        brain,
        slug: String(r.subject_id),
        text: text.trim(),
        tokens: tokenizeForLexicalMatch(text),
        reason: String(r.source_ref ?? 'sqlite_retracted_claim'),
        createdAtIso: String(r.t_recorded_at ?? nowIso),
        readdBlockedUntil: String(r.readd_blocked_until),
      })
    }
  } catch {
    // The host may omit the claims store.
  }
  try {
    const undoRows = db.prepare(`
      SELECT regression_id, dream_id, tombstone_text, blocked_until, created_at
      FROM dream_undo_regressions
      WHERE owner = ? AND brain = ? AND blocked_until > ?
    `).all(owner, brain, nowIso) as Array<Record<string, unknown>>
    for (const r of undoRows) {
      const lines = String(r.tombstone_text ?? '').split(/\r?\n/u).map(l => l.trim()).filter(Boolean)
      for (const line of lines) {
        out.push({
          tombstoneId: String(r.regression_id),
          brain,
          text: line,
          tokens: tokenizeForLexicalMatch(line),
          reason: `dream_undo_regression:${String(r.dream_id)}`,
          createdAtIso: String(r.created_at ?? nowIso),
          readdBlockedUntil: String(r.blocked_until),
        })
      }
    }
  } catch {
    // dream_undo_regressions optional
  }
  return out
}

/** Pass the shared `claims` instance; the `db` fallback is for tests that have no Store. */
export function recordSqliteTombstone(
  db: DatabaseSync | undefined,
  input: {
    owner: string
    brain: BrainKind
    slug?: string
    text: string
    reason: string
    nowMs: number
    blockedDays?: number
  },
  claims?: ClaimsStore,
): ReaddTombstone | null {
  if (!db && !claims) return null
  const text = input.text.trim()
  if (!text) return null
  const blockedDays = input.blockedDays ?? READD_BLOCK_DAYS
  const createdAtIso = new Date(input.nowMs).toISOString()
  const readdBlockedUntil = new Date(input.nowMs + blockedDays * 86_400_000).toISOString()
  const hash = createHash('sha256').update(`${input.owner}:${input.brain}:${input.slug ?? ''}:${text}`).digest('hex').slice(0, 16)
  const claimId = `tomb_${hash}`
  try {
    const store = claims ?? ClaimsStore.openExisting(db)
    if (!store) return null
    store.recordDreamTombstone(input.owner, input.brain, input.slug, text, input.reason, hash, createdAtIso, readdBlockedUntil)
    return {
      tombstoneId: claimId,
      brain: input.brain,
      ...(input.slug ? { slug: input.slug } : {}),
      text,
      tokens: tokenizeForLexicalMatch(text),
      reason: input.reason,
      createdAtIso,
      readdBlockedUntil,
    }
  } catch {
    return null
  }
}

export function findBlockingTombstone(
  tombstones: readonly ReaddTombstone[],
  brain: BrainKind,
  candidateText: string,
  nowIso: string,
  threshold = 0.75,
): ReaddTombstone | null {
  const normCandidate = candidateText.trim().toLowerCase()
  if (!normCandidate) return null
  for (const t of tombstones) {
    if (t.brain !== brain) continue
    if (t.readdBlockedUntil <= nowIso) continue
    const normTomb = t.text.trim().toLowerCase()
    if (normTomb === normCandidate || normCandidate.includes(normTomb) || normTomb.includes(normCandidate)) {
      return t
    }
    if (computeLexicalJaccard(candidateText, t.text) >= threshold) {
      return t
    }
  }
  return null
}

// ---- Page Protection & Sanitization Helpers ----

export function stripInjectedMemoryBlocks(text: string): string {
  return text
    .replace(/<memory_ctx_[a-f0-9]+\b[^>]*>[\s\S]*?<\/memory_ctx_[a-f0-9]+>/giu, '')
    .replace(/<memory\b[^>]*>[\s\S]*?<\/memory>/giu, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * ReDoS-safe regex validation for `disclosure_rules` (L0).
 * Rejects invalid syntax, >256 chars, nested quantifiers (`(a+)+`, `(a*)*`, `([a-z]+)+`), and overlapping alternations.
 */
export function isSafeDisclosureRegex(pattern: string): boolean {
  const trimmed = pattern.trim()
  if (!trimmed || trimmed.length > 256) return false
  // Detect nested quantifiers like (...+)+, (...*)+, (...+)*, (...{n,})+
  if (/\((?:[^()\\]|\\.)*[+*?}\]]\s*\)\s*[+*{]/u.test(trimmed)) return false
  // Detect repeated quantified groups
  if (/([+*]|\{\d+,\d*\})\s*\)\s*([+*]|\{\d+,\d*\})/u.test(trimmed)) return false
  // Detect catastrophic alternation inside quantified group like (a|aa)+
  if (/\([^)]*\|[^)]*\)\s*[+*{]/u.test(trimmed)) return false
  try {
    new RegExp(trimmed, 'iu')
    return true
  } catch {
    return false
  }
}

export function isOwnerLockedContent(rawMarkdown: string, frontmatter?: Record<string, string>): boolean {
  if (OWNER_LOCKED_START_RE.test(rawMarkdown)) return true
  if (!frontmatter) return false
  if (frontmatter.owner_locked === 'true' || frontmatter.ownerLocked === 'true' || frontmatter.locked === 'true') {
    return true
  }
  const tag = (frontmatter.trust_tag ?? frontmatter.trustTag ?? '').trim()
  return tag === 'owner_verified'
}

export function getLockedLineSet(lines: readonly string[]): Set<number> {
  const locked = new Set<number>()
  let inside = false
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i] ?? ''
    if (OWNER_LOCKED_START_RE.test(l)) {
      inside = true
      locked.add(i)
      continue
    }
    if (OWNER_LOCKED_END_RE.test(l)) {
      locked.add(i)
      inside = false
      continue
    }
    if (inside) locked.add(i)
  }
  return locked
}

// ---- Multi-Source Generator/Signal Collector ----

function extractDb(store: Store): DatabaseSync | undefined {
  return store && typeof store === 'object' && 'rawDb' in store ? store.rawDb : undefined
}

const PRIVATE_SYSTEM_SIGNAL_KINDS = immutableSet([
  'draft_edited',
  'code_review_feedback',
  'verbal_correction',
  'tool_policy_rejected',
])

function formatFailedCallItems(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.map((item) => {
    if (typeof item === 'string') return item.trim()
    if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>
      const tool = typeof obj.tool === 'string' ? obj.tool.trim() : ''
      const err = typeof obj.error === 'string' ? obj.error.trim() : ''
      const fix = typeof obj.fix === 'string' ? obj.fix.trim() : ''
      return [tool && `[${tool}]`, err, fix && `-> ${fix}`].filter(Boolean).join(' ')
    }
    return ''
  }).filter(Boolean)
}

export function collectReflectorInputs(opts: {
  store: Store
  claims: ClaimsStore
  owner: string
  brain: BrainKind
  streamSensitivity?: (stream: string) => SensitivityLevel
  scope?: NightlyScope
  limit?: number
}): ReflectorInputBundle {
  const isPrivate = opts.brain === 'private'
  const db = extractDb(opts.store)
  const cap = Math.max(10, Math.min(100, opts.limit ?? 40))

  // 1. Unprocessed learning_signals (isolated by brain; private brain also absorbs non-L4 style/coding/correction signals)
  const primarySignals = opts.claims.queryLearningSignals({
    owner: opts.owner,
    brain: opts.brain,
    unprocessedOnly: true,
    limit: cap,
  }).filter(sig => (!opts.scope || opts.scope.signal(sig)) &&
    (isPrivate || (sig.sensitivity !== 'l4' && (!sig.scopeKey || opts.streamSensitivity?.(sig.scopeKey) !== 'l4'))))

  const learningSignals: LearningSignalRecord[] = [...primarySignals]
  if (isPrivate) {
    const seenIds = new Set(learningSignals.map(s => s.signalId))
    const workStyleSignals = opts.claims.queryLearningSignals({
      owner: opts.owner,
      brain: 'work',
      unprocessedOnly: true,
      limit: cap,
    }).filter(sig =>
      !seenIds.has(sig.signalId)
      && (!opts.scope || opts.scope.signal(sig))
      && sig.sensitivity !== 'l4'
      && PRIVATE_SYSTEM_SIGNAL_KINDS.has(sig.kind),
    )
    for (const s of workStyleSignals) {
      seenIds.add(s.signalId)
      learningSignals.push(s)
    }
  }

  // 2. Chat events (isolated by sensitivity)
  const recentEvents: ReflectorInputBundle['recentEvents'] = []
  if (db) {
    try {
      const eventRows = db.prepare(`
        SELECT id, stream, kind, plain_text, occurred_at
        FROM events
        WHERE plain_text IS NOT NULL AND length(trim(plain_text)) > 0
        ORDER BY occurred_at DESC, rowid DESC
        LIMIT ?
      `).all(cap) as Array<Record<string, unknown>>
      for (const r of eventRows) {
        const stream = String(r.stream)
        if (opts.scope && !opts.scope.reference(String(r.id))) continue
        const sens = opts.streamSensitivity ? opts.streamSensitivity(stream) : 'normal'
        if (!isPrivate && sens === 'l4') continue
        const rawText = String(r.plain_text ?? '')
        const text = stripInjectedMemoryBlocks(rawText).slice(0, 400)
        if (!text) continue
        if (!isPrivate && detectL4OrSecretLeak(text).leaked) continue
        recentEvents.push({
          id: String(r.id),
          stream,
          kind: String(r.kind),
          text,
          occurredAt: String(r.occurred_at),
        })
      }
    } catch {
      // events table unavailable in minimal synthetic DBs
    }
  }

  // 3. Open matters
  const obligations: ReflectorInputBundle['obligations'] = []
  if (db) {
    try {
      for (const matter of openMatters(opts.store, opts.owner, Date.now())) {
        const streams = matterStreams(opts.store, opts.owner, matter)
        if (opts.scope && ![...streams, ...matter.counterpartRefs].every(opts.scope.reference)) continue
        if (!isPrivate && (detectL4OrSecretLeak(matter.title).leaked || streams.some(stream => opts.streamSensitivity?.(stream) === 'l4') ||
            // A declared source names its own conversations, so only its own switch says that it stays on this Mac.
            [...streams, ...matter.sessionIds, ...matter.sourceIds].some(key => isLocalOnlyStream(db, opts.owner, key)))) continue
        obligations.push({
          id: matter.matterId,
          state: matter.status,
          category: matter.category,
          conclusion: matter.title.slice(0, 240),
          ...(matter.dueAtMs ? { dueAt: new Date(matter.dueAtMs).toISOString() } : {}),
          entityKey: String(matter.entityRefs[0] ?? `matter:${matter.matterId}`),
        })
        if (obligations.length === 25) break
      }
    } catch {
      // ignore if matters are unavailable
    }
  }

  // 4. Harness trajectories (from learning_signals + harness_runs if present)
  const harnessTrajectories: ReflectorInputBundle['harnessTrajectories'] = []
  for (const sig of learningSignals) {
    if (sig.kind !== 'harness_trajectory') continue
    const p = (sig.payload && typeof sig.payload === 'object' ? sig.payload : {}) as Record<string, unknown>
    const steps = Array.isArray(p.steps)
      ? p.steps.map(s => (typeof s === 'string' ? s : JSON.stringify(s)))
      : Array.isArray(p.toolsUsed)
        ? p.toolsUsed.map(s => String(s))
        : []
    const failedCallsAndFixes = formatFailedCallItems(p.failedCallsAndFixes)
    const patternSlug = normalizeTrajectoryPatternSlug({
      patternSlug: p.patternSlug,
      taskPattern: p.taskPattern,
      taskCategory: p.taskCategory,
      goal: p.goal,
      summary: p.summary,
      scopeKey: sig.scopeKey,
      steps,
      toolsUsed: Array.isArray(p.toolsUsed) ? p.toolsUsed.map(String) : undefined,
    })
    harnessTrajectories.push({
      signalId: sig.signalId,
      ...(typeof p.runId === 'string' ? { runId: p.runId } : {}),
      patternSlug,
      verified: isVerifiedTrajectory(p),
      steps,
      ...(failedCallsAndFixes.length > 0 ? { failedCallsAndFixes } : {}),
      summary: stripInjectedMemoryBlocks(String(p.summary ?? p.goal ?? '')).slice(0, 400),
    })
  }
  if (db) {
    try {
      const runRows = db.prepare(`
        SELECT run_id, title, goal, state
        FROM harness_runs
        WHERE owner = ? AND state IN ('waiting', 'stopped')
        ORDER BY updated_at DESC
        LIMIT 10
      `).all(opts.owner) as Array<Record<string, unknown>>
      for (const rr of runRows) {
        if (opts.scope && !opts.scope.trajectory(String(rr.run_id))) continue
        const title = String(rr.title ?? '')
        const goal = String(rr.goal ?? '')
        if (!isPrivate && detectL4OrSecretLeak(`${title}\n${goal}`).leaked) continue
        harnessTrajectories.push({
          signalId: `hrun_${String(rr.run_id)}`,
          runId: String(rr.run_id),
          patternSlug: normalizeTrajectoryPatternSlug({ goal: title || goal, summary: goal }),
          verified: false,
          steps: [],
          summary: `${title}: ${goal}`.slice(0, 400),
        })
      }
    } catch {
      // harness_runs table optional
    }
  }

  // 5. Active ignore_rules
  const ignoreRules: ReflectorInputBundle['ignoreRules'] = []
  try {
    for (const r of opts.store.personal.rules.list(opts.owner).slice(0, 25)) {
      if (opts.scope && !opts.scope.reference(r.project)) continue
      if (!isPrivate && detectL4OrSecretLeak(r.description).leaked) continue
      ignoreRules.push({
        id: r.id,
        project: r.project,
        description: r.description,
        status: r.status,
        effects: r.effects,
      })
    }
  } catch {
    // ignore_rules optional
  }

  // 6. Legacy owner_memory + open candidates (filtered for brain sensitivity)
  const ownerMemory = opts.store.ownerMemory.listMemory(opts.owner).filter((m) => {
    if (isPrivate) return true
    const combined = `${m.project}\0${m.key}\0${m.sourceRef}\0${m.value}`
    if (/\b(?:l4|private[-_]brain|secret|credential|password)\b/iu.test(combined) || detectL4OrSecretLeak(combined).leaked) {
      return false
    }
    if (m.sourceRef.startsWith('ref:')) {
      if (!opts.streamSensitivity) return false
      return opts.streamSensitivity(m.sourceRef) === 'normal'
    }
    return true
  }).slice(0, 40).filter(m => !opts.scope || [m.project, m.sourceRef].every(opts.scope.reference)).map(m => ({
    section: m.section,
    project: m.project,
    key: m.key,
    value: m.value.slice(0, 320),
    sourceRef: m.sourceRef,
  }))

  const openCandidates = opts.store.funnel.listCandidates(opts.owner, { state: 'open' }).filter((c) => {
    if (isPrivate) return true
    if (!c.stream || !c.stream.startsWith('ref:')) return false
    if (!opts.streamSensitivity || opts.streamSensitivity(c.stream) !== 'normal') return false
    const combined = `${c.project}\0${c.title}\0${c.quote}\0${c.reason}`
    return !/\b(?:l4|private[-_]brain|secret|credential|password)\b/iu.test(combined) && !detectL4OrSecretLeak(combined).leaked
  }).slice(0, 25).filter(c => !opts.scope ||
    [c.stream, c.sender, c.anchor, ...c.evidence.map(e => e.ref)].every(opts.scope.reference)).map(c => ({
    title: c.title.slice(0, 160),
    sourceKind: c.sourceKind,
    project: c.project,
    urgency: c.urgency,
    dueAt: c.dueAt,
  }))

  return {
    owner: opts.owner,
    brain: opts.brain,
    learningSignals,
    recentEvents,
    obligations,
    harnessTrajectories,
    ignoreRules,
    ownerMemory,
    openCandidates,
  }
}
