import { migratedWorktreePath } from '../workspace/worktree-migration.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { stableId } from './record-keys.ts'
import { ensureLivingKbSchema } from './migrations/index.ts'

export interface KbPersonAliasRecord {
  aliasId: string
  owner: string
  openId: string
  canonicalName: string
  alias: string
  sourceRef: string
  confidence: number
  updatedAt: number
}

export type KbAnchorStatus = 'verified' | 'drifted' | 'healed' | 'stale'

export interface KbAnchorRecord {
  anchorId: string
  owner: string
  brain: 'private' | 'work'
  pageSlug: string
  codeAnchor: string | null
  lineHash: string | null
  discourseRef: string | null
  status: KbAnchorStatus
  lastCheckedAt: number
}

export type KbDreamTriggerKind = 'idle' | 'session_end' | 'nightly' | 'manual'

export type KbDreamStatus = 'running' | 'committed' | 'auto_reverted' | 'manual_reverted' | 'failed'

export interface KbDreamRunRecord {
  dreamId: string
  owner: string
  triggerKind: KbDreamTriggerKind
  layer?: string | null
  branchName: string
  baseSha: string
  headSha: string | null
  worktreePath: string
  status: KbDreamStatus
  pagesUpdated: number
  diffSummary: string
  filesChanged: string[]
  evalScoreBefore: number | null
  evalScoreAfter: number | null
  regressionSamplePath: string | null
  createdAt: number
  revertedAt: number | null
}

export interface KbSessionCommitRecord {
  pointerId: string
  owner: string
  sessionId: string
  cliKind: string
  brain: 'private' | 'work'
  commitSha: string
  branchName: string | null
  summary: string
  createdAt: number
}

function hasTable(db: DatabaseSync, tableName: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName))
}

function mapPersonAlias(r: Record<string, unknown>): KbPersonAliasRecord {
  return {
    aliasId: String(r.alias_id),
    owner: String(r.owner),
    openId: String(r.open_id),
    canonicalName: String(r.canonical_name),
    alias: String(r.alias),
    sourceRef: String(r.source_ref),
    confidence: Number(r.confidence),
    updatedAt: Number(r.updated_at),
  }
}

function mapKbAnchor(r: Record<string, unknown>): KbAnchorRecord {
  return {
    anchorId: String(r.anchor_id),
    owner: String(r.owner),
    brain: String(r.brain) as 'private' | 'work',
    pageSlug: String(r.page_slug),
    codeAnchor: r.code_anchor == null ? null : String(r.code_anchor),
    lineHash: r.line_hash == null ? null : String(r.line_hash),
    discourseRef: r.discourse_ref == null ? null : String(r.discourse_ref),
    status: String(r.status) as KbAnchorStatus,
    lastCheckedAt: Number(r.last_checked_at),
  }
}

function mapDreamRun(r: Record<string, unknown>): KbDreamRunRecord {
  return {
    dreamId: String(r.dream_id),
    owner: String(r.owner),
    triggerKind: String(r.trigger_kind) as KbDreamTriggerKind,
    ...(r.layer != null && String(r.layer).trim() ? { layer: String(r.layer) } : {}),
    branchName: String(r.branch_name),
    baseSha: String(r.base_sha),
    headSha: r.head_sha == null ? null : String(r.head_sha),
    worktreePath: migratedWorktreePath(String(r.worktree_path)),
    status: String(r.status) as KbDreamStatus,
    pagesUpdated: Number(r.pages_updated ?? 0),
    diffSummary: String(r.diff_summary ?? ''),
    filesChanged: JSON.parse(String(r.files_changed_json ?? '[]')) as string[],
    evalScoreBefore: r.eval_score_before == null ? null : Number(r.eval_score_before),
    evalScoreAfter: r.eval_score_after == null ? null : Number(r.eval_score_after),
    regressionSamplePath: r.regression_sample_path == null ? null : String(r.regression_sample_path),
    createdAt: Number(r.created_at),
    revertedAt: r.reverted_at == null ? null : Number(r.reverted_at),
  }
}

function mapSessionCommit(r: Record<string, unknown>): KbSessionCommitRecord {
  return {
    pointerId: String(r.pointer_id),
    owner: String(r.owner),
    sessionId: String(r.session_id),
    cliKind: String(r.cli_kind),
    brain: String(r.brain) as 'private' | 'work',
    commitSha: String(r.commit_sha),
    branchName: r.branch_name == null ? null : String(r.branch_name),
    summary: String(r.summary ?? ''),
    createdAt: Number(r.created_at),
  }
}

export class KnowledgeJournal {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  isMemoryPaused(owner: string): { owner: string, paused: boolean, reason: string, updatedAt: number } {
    if (!hasTable(this.db, 'kb_settings')) {
      return { owner, paused: false, reason: '', updatedAt: 0 }
    }
    const row = this.db.prepare('SELECT paused, reason, updated_at FROM kb_settings WHERE owner = ?').get(owner)
    if (!row) {
      return { owner, paused: false, reason: '', updatedAt: 0 }
    }
    return {
      owner,
      paused: Number(row.paused) === 1,
      reason: String(row.reason ?? ''),
      updatedAt: Number(row.updated_at ?? 0),
    }
  }

  setMemoryPaused(owner: string, paused: boolean, at: number, reason = ''): { owner: string, paused: boolean, reason: string, updatedAt: number } {
    ensureLivingKbSchema(this.db)
    this.db.prepare(`
      INSERT INTO kb_settings(owner, paused, reason, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET
        paused = excluded.paused,
        reason = excluded.reason,
        updated_at = excluded.updated_at
    `).run(owner, paused ? 1 : 0, reason.trim(), at)
    return { owner, paused, reason: reason.trim(), updatedAt: at }
  }

  upsertPersonAlias(input: {
    aliasId?: string
    owner: string
    openId: string
    canonicalName: string
    alias: string
    sourceRef: string
    confidence?: number
    updatedAt: number
  }): KbPersonAliasRecord {
    ensureLivingKbSchema(this.db)
    const openId = input.openId.trim()
    const canonicalName = input.canonicalName.trim()
    const alias = input.alias.trim()
    if (!openId) throw new Error('openId is required')
    if (!canonicalName) throw new Error('canonicalName is required')
    if (!alias) throw new Error('alias is required')
    const aliasId = input.aliasId ?? stableId('pal', [input.owner, openId, alias])
    const confidence = input.confidence ?? 1.0
    this.db.prepare(`
      INSERT INTO kb_people_aliases(alias_id, owner, open_id, canonical_name, alias, source_ref, confidence, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner, open_id, alias) DO UPDATE SET
        canonical_name = excluded.canonical_name,
        source_ref = excluded.source_ref,
        confidence = excluded.confidence,
        updated_at = excluded.updated_at
    `).run(aliasId, input.owner, openId, canonicalName, alias, input.sourceRef.trim(), confidence, input.updatedAt)
    const row = this.db.prepare(`
      SELECT * FROM kb_people_aliases WHERE owner = ? AND open_id = ? AND alias = ?
    `).get(input.owner, openId, alias)!
    return mapPersonAlias(row)
  }

  removePersonAliasesFromSource(owner: string, openId: string, sourceRef: string): void {
    if (!hasTable(this.db, 'kb_people_aliases')) return
    this.db.prepare('DELETE FROM kb_people_aliases WHERE owner = ? AND open_id = ? AND source_ref = ?')
      .run(owner, openId.trim(), sourceRef.trim())
  }

  listPeopleByOpenId(owner: string, openId: string): KbPersonAliasRecord[] {
    if (!hasTable(this.db, 'kb_people_aliases')) return []
    const rows = this.db.prepare(`
      SELECT * FROM kb_people_aliases WHERE owner = ? AND open_id = ? ORDER BY updated_at DESC, alias ASC
    `).all(owner, openId.trim())
    return rows.map(r => mapPersonAlias(r))
  }

  listPeopleAliases(owner: string): KbPersonAliasRecord[] {
    if (!hasTable(this.db, 'kb_people_aliases')) return []
    const rows = this.db.prepare(`
      SELECT * FROM kb_people_aliases WHERE owner = ? ORDER BY open_id ASC, updated_at DESC, alias ASC
    `).all(owner)
    return rows.map(r => mapPersonAlias(r))
  }

  findPeopleByAlias(owner: string, query: string): KbPersonAliasRecord[] {
    if (!hasTable(this.db, 'kb_people_aliases')) return []
    const q = query.trim()
    if (!q) return []
    const rows = this.db.prepare(`
      SELECT * FROM kb_people_aliases
      WHERE owner = ? AND (alias = ? OR canonical_name = ?)
      ORDER BY confidence DESC, updated_at DESC, open_id ASC
    `).all(owner, q, q)
    return rows.map(r => mapPersonAlias(r))
  }

  getKbAnchor(owner: string, anchorId: string): KbAnchorRecord | null {
    if (!hasTable(this.db, 'kb_anchors')) return null
    const row = this.db.prepare('SELECT * FROM kb_anchors WHERE owner = ? AND anchor_id = ?').get(owner, anchorId)
    return row ? mapKbAnchor(row) : null
  }

  upsertKbAnchor(input: {
    anchorId?: string
    owner: string
    brain: 'private' | 'work'
    pageSlug: string
    codeAnchor?: string | null
    lineHash?: string | null
    discourseRef?: string | null
    status?: KbAnchorStatus
    lastCheckedAt: number
  }): KbAnchorRecord {
    ensureLivingKbSchema(this.db)
    const anchorId = input.anchorId ?? stableId('anc', [
      input.owner,
      input.brain,
      input.pageSlug,
      input.codeAnchor ?? '',
      input.discourseRef ?? '',
    ])
    this.db.prepare(`
      INSERT INTO kb_anchors(anchor_id, owner, brain, page_slug, code_anchor, line_hash, discourse_ref, status, last_checked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(anchor_id) DO UPDATE SET
        brain = excluded.brain,
        page_slug = excluded.page_slug,
        code_anchor = excluded.code_anchor,
        line_hash = excluded.line_hash,
        discourse_ref = excluded.discourse_ref,
        status = excluded.status,
        last_checked_at = excluded.last_checked_at
    `).run(
      anchorId,
      input.owner,
      input.brain,
      input.pageSlug.trim(),
      input.codeAnchor ?? null,
      input.lineHash ?? null,
      input.discourseRef ?? null,
      input.status ?? 'verified',
      input.lastCheckedAt,
    )
    return this.getKbAnchor(input.owner, anchorId)!
  }

  listKbAnchors(
    owner: string,
    opts: { brain?: 'private' | 'work', pageSlug?: string, discourseRef?: string, codeAnchor?: string } = {},
  ): KbAnchorRecord[] {
    if (!hasTable(this.db, 'kb_anchors')) return []
    const rows = this.db.prepare(`
      SELECT * FROM kb_anchors
      WHERE owner = ?
        AND (? IS NULL OR brain = ?)
        AND (? IS NULL OR page_slug = ?)
        AND (? IS NULL OR discourse_ref = ?)
        AND (? IS NULL OR code_anchor = ?)
      ORDER BY last_checked_at DESC, anchor_id ASC
    `).all(
      owner,
      opts.brain ?? null,
      opts.brain ?? null,
      opts.pageSlug ?? null,
      opts.pageSlug ?? null,
      opts.discourseRef ?? null,
      opts.discourseRef ?? null,
      opts.codeAnchor ?? null,
      opts.codeAnchor ?? null,
    )
    return rows.map(r => mapKbAnchor(r))
  }

  updateKbAnchorStatus(
    owner: string,
    anchorId: string,
    update: { status: KbAnchorStatus, codeAnchor?: string | null, lineHash?: string | null, lastCheckedAt: number },
  ): KbAnchorRecord | null {
    ensureLivingKbSchema(this.db)
    const current = this.getKbAnchor(owner, anchorId)
    if (!current) return null
    const nextCodeAnchor = update.codeAnchor !== undefined ? update.codeAnchor : current.codeAnchor
    const nextLineHash = update.lineHash !== undefined ? update.lineHash : current.lineHash
    this.db.prepare(`
      UPDATE kb_anchors
      SET status = ?, code_anchor = ?, line_hash = ?, last_checked_at = ?
      WHERE owner = ? AND anchor_id = ?
    `).run(update.status, nextCodeAnchor, nextLineHash, update.lastCheckedAt, owner, anchorId)
    return this.getKbAnchor(owner, anchorId)
  }

  getDreamRun(owner: string, dreamId: string): KbDreamRunRecord | null {
    if (!hasTable(this.db, 'kb_dream_runs')) return null
    const row = this.db.prepare('SELECT * FROM kb_dream_runs WHERE owner = ? AND dream_id = ?').get(owner, dreamId)
    return row ? mapDreamRun(row) : null
  }

  insertDreamRun(input: {
    dreamId: string
    owner: string
    triggerKind: KbDreamTriggerKind
    layer?: string | null
    branchName: string
    baseSha: string
    headSha?: string | null
    worktreePath: string
    status: KbDreamStatus
    pagesUpdated?: number
    diffSummary?: string
    filesChanged?: readonly string[]
    evalScoreBefore?: number | null
    evalScoreAfter?: number | null
    regressionSamplePath?: string | null
    createdAt: number
    revertedAt?: number | null
  }): KbDreamRunRecord {
    ensureLivingKbSchema(this.db)
    const cols = new Set(
      (this.db.prepare('PRAGMA table_info(kb_dream_runs)').all() as Array<{ name?: string }>).map(c => String(c.name ?? '')),
    )
    if (cols.has('layer')) {
      this.db.prepare(`
        INSERT INTO kb_dream_runs(
          dream_id, owner, trigger_kind, layer, branch_name, base_sha, head_sha, worktree_path,
          status, pages_updated, diff_summary, files_changed_json,
          eval_score_before, eval_score_after, regression_sample_path, created_at, reverted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.dreamId,
        input.owner,
        input.triggerKind,
        input.layer ?? null,
        input.branchName,
        input.baseSha,
        input.headSha ?? null,
        input.worktreePath,
        input.status,
        input.pagesUpdated ?? 0,
        input.diffSummary ?? '',
        JSON.stringify(input.filesChanged ?? []),
        input.evalScoreBefore ?? null,
        input.evalScoreAfter ?? null,
        input.regressionSamplePath ?? null,
        input.createdAt,
        input.revertedAt ?? null,
      )
      return this.getDreamRun(input.owner, input.dreamId)!
    }
    this.db.prepare(`
      INSERT INTO kb_dream_runs(
        dream_id, owner, trigger_kind, branch_name, base_sha, head_sha, worktree_path,
        status, pages_updated, diff_summary, files_changed_json,
        eval_score_before, eval_score_after, regression_sample_path, created_at, reverted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.dreamId,
      input.owner,
      input.triggerKind,
      input.branchName,
      input.baseSha,
      input.headSha ?? null,
      input.worktreePath,
      input.status,
      input.pagesUpdated ?? 0,
      input.diffSummary ?? '',
      JSON.stringify(input.filesChanged ?? []),
      input.evalScoreBefore ?? null,
      input.evalScoreAfter ?? null,
      input.regressionSamplePath ?? null,
      input.createdAt,
      input.revertedAt ?? null,
    )
    return this.getDreamRun(input.owner, input.dreamId)!
  }

  updateDreamRun(
    owner: string,
    dreamId: string,
    patch: {
      headSha?: string | null
      status?: KbDreamStatus
      pagesUpdated?: number
      diffSummary?: string
      filesChanged?: readonly string[]
      evalScoreBefore?: number | null
      evalScoreAfter?: number | null
      regressionSamplePath?: string | null
      revertedAt?: number | null
    },
  ): KbDreamRunRecord | null {
    ensureLivingKbSchema(this.db)
    const current = this.getDreamRun(owner, dreamId)
    if (!current) return null
    this.db.prepare(`
      UPDATE kb_dream_runs SET
        head_sha = ?,
        status = ?,
        pages_updated = ?,
        diff_summary = ?,
        files_changed_json = ?,
        eval_score_before = ?,
        eval_score_after = ?,
        regression_sample_path = ?,
        reverted_at = ?
      WHERE owner = ? AND dream_id = ?
    `).run(
      patch.headSha !== undefined ? patch.headSha : current.headSha,
      patch.status ?? current.status,
      patch.pagesUpdated ?? current.pagesUpdated,
      patch.diffSummary ?? current.diffSummary,
      JSON.stringify(patch.filesChanged ?? current.filesChanged),
      patch.evalScoreBefore !== undefined ? patch.evalScoreBefore : current.evalScoreBefore,
      patch.evalScoreAfter !== undefined ? patch.evalScoreAfter : current.evalScoreAfter,
      patch.regressionSamplePath !== undefined ? patch.regressionSamplePath : current.regressionSamplePath,
      patch.revertedAt !== undefined ? patch.revertedAt : current.revertedAt,
      owner,
      dreamId,
    )
    return this.getDreamRun(owner, dreamId)
  }

  listDreamRuns(owner: string, opts: { status?: KbDreamStatus, limit?: number } = {}): KbDreamRunRecord[] {
    if (!hasTable(this.db, 'kb_dream_runs')) return []
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 20)))
    const rows = this.db.prepare(`
      SELECT * FROM kb_dream_runs
      WHERE owner = ? AND (? IS NULL OR status = ?)
      ORDER BY created_at DESC, dream_id DESC
      LIMIT ?
    `).all(owner, opts.status ?? null, opts.status ?? null, limit)
    return rows.map(r => mapDreamRun(r))
  }

  recordSessionCommit(input: {
    pointerId?: string
    owner: string
    sessionId: string
    cliKind: string
    brain: 'private' | 'work'
    commitSha: string
    branchName?: string | null
    summary?: string
    createdAt: number
  }): KbSessionCommitRecord {
    ensureLivingKbSchema(this.db)
    const pointerId = input.pointerId ?? `sc_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    this.db.prepare(`
      INSERT INTO kb_session_commits(pointer_id, owner, session_id, cli_kind, brain, commit_sha, branch_name, summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      pointerId,
      input.owner,
      input.sessionId.trim(),
      input.cliKind.trim(),
      input.brain,
      input.commitSha.trim(),
      input.branchName ?? null,
      (input.summary ?? '').trim(),
      input.createdAt,
    )
    const row = this.db.prepare('SELECT * FROM kb_session_commits WHERE pointer_id = ?').get(pointerId)!
    return mapSessionCommit(row)
  }

  listSessionCommits(
    owner: string,
    opts: { sessionId?: string, brain?: 'private' | 'work', limit?: number } = {},
  ): KbSessionCommitRecord[] {
    if (!hasTable(this.db, 'kb_session_commits')) return []
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)))
    const rows = this.db.prepare(`
      SELECT * FROM kb_session_commits
      WHERE owner = ?
        AND (? IS NULL OR session_id = ?)
        AND (? IS NULL OR brain = ?)
      ORDER BY created_at DESC, pointer_id DESC
      LIMIT ?
    `).all(owner, opts.sessionId ?? null, opts.sessionId ?? null, opts.brain ?? null, opts.brain ?? null, limit)
    return rows.map(r => mapSessionCommit(r))
  }
}
