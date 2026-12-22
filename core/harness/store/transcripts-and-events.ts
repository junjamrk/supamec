import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  normalizeTaintTags,
  type DurableRequestRecord,
  type DurableRequestScope,
  type DurableRequestStatus,
  type DurableToolCheckpoint,
  type DurableToolStatus,
  type DurableTranscriptMessage,
  type TranscriptAppend,
  type DurableTranscriptToolCall,
  type HarnessEvent,
  type ToolReplayPolicy,
} from '../schema.ts'
import {
  parseJsonSafe,
  parseStringArray,
  withSavepoint,
  type AppendEventInput,
  type SummaryNodeRecord,
} from './types.ts'

export class TranscriptsAndEventsStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  // ---- Events (append-only) ----

  appendEvent(input: AppendEventInput): HarnessEvent {
    const now = input.nowMs ?? Date.now()
    const taintTags = normalizeTaintTags(input.taintTags)
    const payloadJson = JSON.stringify(input.payload ?? {})
    const row = this.db.prepare(`
      INSERT INTO harness_events (
        run_id, session_id, kind, taint_tags_json, payload_json, artifact_sha256, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      RETURNING seq
    `).get(
      input.runId,
      input.sessionId ?? null,
      input.kind,
      JSON.stringify(taintTags),
      payloadJson,
      input.artifactSha256 ?? null,
      now,
    )
    const seq = Number(row?.seq)
    return this.getEvent(seq)!
  }

  getEvent(seq: number): HarnessEvent | null {
    const row = this.db.prepare('SELECT * FROM harness_events WHERE seq = ?').get(seq)
    return row ? this.mapEvent(row) : null
  }

  listEvents(
    runId: string,
    opts: { sessionId?: string; afterSeq?: number; kind?: string; limit?: number } = {},
  ): HarnessEvent[] {
    const limit = Math.max(1, Math.min(1000, Math.floor(opts.limit ?? 200)))
    const afterSeq = opts.afterSeq ?? 0
    const rows = this.db.prepare(`
      SELECT * FROM harness_events
      WHERE run_id = ?
        AND seq > ?
        AND (? IS NULL OR session_id = ?)
        AND (? IS NULL OR kind = ?)
      ORDER BY seq ASC
      LIMIT ?
    `).all(
      runId,
      afterSeq,
      opts.sessionId ?? null,
      opts.sessionId ?? null,
      opts.kind ?? null,
      opts.kind ?? null,
      limit,
    )
    return rows.map((r) => this.mapEvent(r))
  }

  latestSessionEvent(runId: string, sessionId: string, kind: string): HarnessEvent | null {
    const row = this.db.prepare(`
      SELECT * FROM harness_events WHERE run_id = ? AND session_id = ? AND kind = ?
      ORDER BY seq DESC LIMIT 1
    `).get(runId, sessionId, kind)
    return row ? this.mapEvent(row) : null
  }

  getLatestEventSeq(runId: string): number {
    const row = this.db.prepare('SELECT MAX(seq) AS max_seq FROM harness_events WHERE run_id = ?').get(runId)
    return row?.max_seq == null ? 0 : Number(row.max_seq)
  }

  private mapEvent(row: Record<string, unknown>): HarnessEvent {
    return {
      seq: Number(row.seq),
      runId: String(row.run_id),
      sessionId: row.session_id == null ? null : String(row.session_id),
      kind: String(row.kind),
      taintTags: parseStringArray(row.taint_tags_json),
      payload: parseJsonSafe(row.payload_json),
      artifactSha256: row.artifact_sha256 == null ? null : String(row.artifact_sha256),
      createdAt: Number(row.created_at),
    }
  }

  // ---- Durable Transcript, Tool Checkpoints & Request Idempotency (Path A) ----

  contextNonce(sessionId: string): string {
    const row = this.db.prepare('SELECT context_nonce FROM sessions WHERE session_id = ?').get(sessionId)
    if (!row) throw new Error('Unknown session')
    if (row.context_nonce) return String(row.context_nonce)
    const saved = this.db.prepare(`
      UPDATE sessions SET context_nonce = COALESCE(context_nonce, lower(hex(randomblob(16))))
      WHERE session_id = ? RETURNING context_nonce
    `).get(sessionId)
    if (!saved) throw new Error('Unknown session')
    return String(saved.context_nonce)
  }

  appendTranscriptMessage(
    sessionId: string,
    msg: TranscriptAppend,
    nowMs = Date.now(),
  ): number {
    return withSavepoint(this.db, () => {
      const row = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM durable_transcript WHERE session_id = ?')
        .get(sessionId) as { max_seq?: number } | undefined
      const seq = Number(row?.max_seq ?? 0) + 1
      this.db.prepare(`
        INSERT INTO durable_transcript (
          session_id, seq, role, content, tool_calls_json, tool_call_id, tool_name, is_error, created_at,
          model_prefix, model_scope
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sessionId,
        seq,
        msg.role,
        msg.content,
        msg.toolCalls && msg.toolCalls.length > 0 ? JSON.stringify(msg.toolCalls) : null,
        msg.toolCallId ?? null,
        msg.toolName ?? null,
        msg.isError ? 1 : 0,
        nowMs,
        msg.modelContext?.prefix ?? null,
        msg.modelContext?.scope ?? null,
      )
      return seq
    })
  }

  loadTranscript(sessionId: string, modelScope?: string): DurableTranscriptMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM durable_transcript WHERE session_id = ? ORDER BY seq ASC')
      .all(sessionId)
    return rows.map(row => {
      const message = this.mapTranscriptMessage(row)
      if (message.role === 'user' && modelScope && row.model_scope === modelScope && typeof row.model_prefix === 'string') {
        message.content = row.model_prefix + message.content
      }
      return message
    })
  }

  hasResumableTranscript(sessionId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS found FROM durable_transcript WHERE session_id = ? LIMIT 1')
      .get(sessionId)
    return Boolean(row)
  }

  hasIncompleteTranscript(sessionId: string): boolean {
    const transcript = this.loadTranscript(sessionId)
    if (transcript.length === 0) return false
    let lastUserIdx = -1
    let lastAssistantIdx = -1
    for (let i = 0; i < transcript.length; i += 1) {
      const role = transcript[i]!.role
      if (role === 'user') lastUserIdx = i
      else if (role === 'assistant') lastAssistantIdx = i
    }
    if (lastUserIdx > lastAssistantIdx) return true
    if (lastAssistantIdx >= 0) {
      const calls = transcript[lastAssistantIdx]!.toolCalls ?? []
      return calls.length > 0
    }
    return false
  }

  beginToolCheckpoint(input: {
    sessionId: string
    toolCallId: string
    toolName: string
    argsJson: string
    replayPolicy: ToolReplayPolicy
    nowMs?: number
  }): void {
    const now = input.nowMs ?? Date.now()
    this.db.prepare(`
      INSERT INTO durable_tool_checkpoints (
        session_id, tool_call_id, tool_name, args_json, replay_policy, status,
        result_json, error_message, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL)
      ON CONFLICT(session_id, tool_call_id) DO UPDATE SET
        tool_name = excluded.tool_name,
        args_json = excluded.args_json,
        replay_policy = excluded.replay_policy,
        status = 'pending',
        result_json = NULL,
        error_message = NULL,
        started_at = excluded.started_at,
        finished_at = NULL
    `).run(input.sessionId, input.toolCallId, input.toolName, input.argsJson, input.replayPolicy, now)
  }

  completeToolCheckpoint(input: {
    sessionId: string
    toolCallId: string
    status: Exclude<DurableToolStatus, 'pending'>
    resultJson?: string | null
    errorMessage?: string | null
    nowMs?: number
  }): void {
    const now = input.nowMs ?? Date.now()
    this.db.prepare(`
      UPDATE durable_tool_checkpoints
      SET status = ?, result_json = ?, error_message = ?, finished_at = ?
      WHERE session_id = ? AND tool_call_id = ?
    `).run(
      input.status,
      input.resultJson ?? null,
      input.errorMessage ?? null,
      now,
      input.sessionId,
      input.toolCallId,
    )
  }

  getToolCheckpoint(sessionId: string, toolCallId: string): DurableToolCheckpoint | null {
    const row = this.db
      .prepare('SELECT * FROM durable_tool_checkpoints WHERE session_id = ? AND tool_call_id = ?')
      .get(sessionId, toolCallId)
    return row ? this.mapToolCheckpoint(row) : null
  }

  listToolCheckpoints(sessionId: string, status?: DurableToolStatus): DurableToolCheckpoint[] {
    const rows = this.db.prepare(`
      SELECT * FROM durable_tool_checkpoints
      WHERE session_id = ? AND (? IS NULL OR status = ?)
      ORDER BY started_at ASC, tool_call_id ASC
    `).all(sessionId, status ?? null, status ?? null)
    return rows.map((r) => this.mapToolCheckpoint(r))
  }

  private mapToolCheckpoint(r: Record<string, unknown>): DurableToolCheckpoint {
    return {
      sessionId: String(r.session_id),
      toolCallId: String(r.tool_call_id),
      toolName: String(r.tool_name),
      argsJson: String(r.args_json),
      replayPolicy: r.replay_policy === 'safe' ? 'safe' : 'unsafe',
      status: String(r.status) as DurableToolStatus,
      resultJson: r.result_json == null ? null : String(r.result_json),
      errorMessage: r.error_message == null ? null : String(r.error_message),
      startedAt: Number(r.started_at),
      finishedAt: r.finished_at == null ? null : Number(r.finished_at),
    }
  }

  getDurableRequest(owner: string, scope: DurableRequestScope, requestId: string): DurableRequestRecord | null {
    const row = this.db.prepare(`
      SELECT * FROM durable_requests
      WHERE owner = ? AND scope = ? AND request_id = ?
    `).get(owner, scope, requestId)
    return row ? this.mapDurableRequest(row) : null
  }

  upsertDurableRequest(input: {
    mainQuestion?: string
    owner: string
    scope: DurableRequestScope
    requestId: string
    status: DurableRequestStatus
    bootEpoch?: string | null
    sessionId?: string | null
    runId?: string | null
    responseJson?: string | null
    errorMessage?: string | null
    nowMs?: number
  }): DurableRequestRecord {
    const now = input.nowMs ?? Date.now()
    this.db.prepare(`
      INSERT INTO durable_requests (
        owner, scope, request_id, status, boot_epoch, session_id, run_id, response_json, error_message, created_at, updated_at, main_question
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner, scope, request_id) DO UPDATE SET
        status = excluded.status,
        boot_epoch = COALESCE(excluded.boot_epoch, durable_requests.boot_epoch),
        session_id = COALESCE(excluded.session_id, durable_requests.session_id),
        run_id = COALESCE(excluded.run_id, durable_requests.run_id),
        response_json = COALESCE(excluded.response_json, durable_requests.response_json),
        error_message = excluded.error_message,
        updated_at = excluded.updated_at
    `).run(
      input.owner,
      input.scope,
      input.requestId,
      input.status,
      input.bootEpoch ?? null,
      input.sessionId ?? null,
      input.runId ?? null,
      input.responseJson ?? null,
      input.errorMessage ?? null,
      now,
      now,
      input.mainQuestion ?? null,
    )
    return this.getDurableRequest(input.owner, input.scope, input.requestId)!
  }

  private mapDurableRequest(r: Record<string, unknown>): DurableRequestRecord {
    return {
      owner: String(r.owner),
      scope: String(r.scope) as DurableRequestScope,
      mainQuestion: r.main_question == null ? null : String(r.main_question),
      requestId: String(r.request_id),
      status: String(r.status) as DurableRequestStatus,
      bootEpoch: r.boot_epoch == null ? null : String(r.boot_epoch),
      sessionId: r.session_id == null ? null : String(r.session_id),
      runId: r.run_id == null ? null : String(r.run_id),
      responseJson: r.response_json == null ? null : String(r.response_json),
      errorMessage: r.error_message == null ? null : String(r.error_message),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }
  }

  // ---- Fork Transcript Cloning ----

  cloneTranscriptForFork(
    sourceSessionId: string,
    targetSessionId: string,
    opts: { upToSeq?: number; nowMs?: number } = {},
  ): { clonedMessages: number; clonedCheckpoints: number } {
    return withSavepoint(this.db, () => {
      const upToSeq = opts.upToSeq ?? null
      const rows = this.db.prepare(`
        SELECT seq, role, content, tool_calls_json, tool_call_id, tool_name, is_error, created_at
        FROM durable_transcript
        WHERE session_id = ?
          AND (? IS NULL OR seq <= ?)
        ORDER BY seq ASC
      `).all(sourceSessionId, upToSeq, upToSeq)

      const insertMsg = this.db.prepare(`
        INSERT OR REPLACE INTO durable_transcript (
          session_id, seq, role, content, tool_calls_json, tool_call_id, tool_name, is_error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const referencedCallIds = new Set<string>()
      for (const r of rows) {
        insertMsg.run(
          targetSessionId,
          Number(r.seq),
          String(r.role),
          String(r.content ?? ''),
          r.tool_calls_json == null ? null : String(r.tool_calls_json),
          r.tool_call_id == null ? null : String(r.tool_call_id),
          r.tool_name == null ? null : String(r.tool_name),
          Number(r.is_error ?? 0),
          Number(r.created_at),
        )
        if (typeof r.tool_call_id === 'string' && r.tool_call_id) {
          referencedCallIds.add(r.tool_call_id)
        }
        if (typeof r.tool_calls_json === 'string' && r.tool_calls_json) {
          const parsed = parseJsonSafe(r.tool_calls_json)
          if (Array.isArray(parsed)) {
            for (const tc of parsed) {
              if (tc && typeof tc === 'object' && typeof (tc as { callId?: unknown }).callId === 'string') {
                referencedCallIds.add((tc as { callId: string }).callId)
              }
            }
          }
        }
      }

      let clonedCheckpoints = 0
      if (referencedCallIds.size > 0) {
        const ckpts = this.db.prepare(`
          SELECT tool_call_id, tool_name, args_json, replay_policy, status, result_json, error_message, started_at, finished_at
          FROM durable_tool_checkpoints
          WHERE session_id = ?
        `).all(sourceSessionId)
        const insertCkpt = this.db.prepare(`
          INSERT OR REPLACE INTO durable_tool_checkpoints (
            session_id, tool_call_id, tool_name, args_json, replay_policy, status, result_json, error_message, started_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        for (const c of ckpts) {
          const callId = String(c.tool_call_id)
          if (!referencedCallIds.has(callId)) continue
          insertCkpt.run(
            targetSessionId,
            callId,
            String(c.tool_name),
            String(c.args_json),
            String(c.replay_policy),
            String(c.status),
            c.result_json == null ? null : String(c.result_json),
            c.error_message == null ? null : String(c.error_message),
            Number(c.started_at),
            c.finished_at == null ? null : Number(c.finished_at),
          )
          clonedCheckpoints += 1
        }
      }

      return { clonedMessages: rows.length, clonedCheckpoints }
    })
  }

  // ---- LCM Summary Nodes & Transcript Slice/Search ----

  insertSummaryNode(input: {
    nodeId?: string
    sessionId: string
    level: number
    parentId?: string | null
    childIds?: readonly string[]
    summaryText: string
    tokenCount: number
    metadata?: Record<string, unknown>
    startSeq: number
    endSeq: number
    nowMs?: number
  }): SummaryNodeRecord {
    const nodeId = input.nodeId?.trim() || `sum_${randomUUID()}`
    const createdAt = input.nowMs ?? Date.now()
    this.db.prepare(`
      INSERT INTO summary_nodes (
        node_id, session_id, level, parent_id, child_ids_json,
        summary_text, token_count, metadata_json, start_seq, end_seq, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      nodeId,
      input.sessionId,
      Math.max(0, Math.floor(input.level)),
      input.parentId ?? null,
      JSON.stringify(input.childIds ?? []),
      input.summaryText,
      Math.max(0, Math.floor(input.tokenCount)),
      JSON.stringify(input.metadata ?? {}),
      Math.max(0, Math.floor(input.startSeq)),
      Math.max(0, Math.floor(input.endSeq)),
      createdAt,
    )
    return this.getSummaryNode(nodeId)!
  }

  getSummaryNode(nodeId: string): SummaryNodeRecord | null {
    const row = this.db.prepare('SELECT * FROM summary_nodes WHERE node_id = ?').get(nodeId)
    return row ? this.mapSummaryNode(row) : null
  }

  listSummaryNodes(
    sessionId: string,
    opts: { level?: number; unparentedOnly?: boolean } = {},
  ): SummaryNodeRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM summary_nodes
      WHERE session_id = ?
        AND (? IS NULL OR level = ?)
        AND (? = 0 OR parent_id IS NULL)
      ORDER BY level ASC, start_seq ASC, created_at ASC, node_id ASC
    `).all(
      sessionId,
      opts.level ?? null,
      opts.level ?? null,
      opts.unparentedOnly ? 1 : 0,
    )
    return rows.map((r) => this.mapSummaryNode(r))
  }

  linkSummaryChildren(childIds: readonly string[], parentId: string): number {
    if (childIds.length === 0) return 0
    return withSavepoint(this.db, () => {
      const stmt = this.db.prepare('UPDATE summary_nodes SET parent_id = ? WHERE node_id = ?')
      let count = 0
      for (const id of childIds) {
        count += Number(stmt.run(parentId, id).changes)
      }
      return count
    })
  }

  listTranscriptRange(sessionId: string, startSeq: number, endSeq: number): DurableTranscriptMessage[] {
    const rows = this.db.prepare(`
      SELECT * FROM durable_transcript
      WHERE session_id = ? AND seq >= ? AND seq <= ?
      ORDER BY seq ASC
    `).all(sessionId, Math.max(0, Math.floor(startSeq)), Math.max(0, Math.floor(endSeq)))
    return rows.map((r) => this.mapTranscriptMessage(r))
  }

  grepTranscriptAndSummaries(
    sessionId: string,
    query: string,
    opts: { limit?: number } = {},
  ): {
    transcriptMatches: DurableTranscriptMessage[]
    summaryMatches: SummaryNodeRecord[]
  } {
    const q = query.trim().toLowerCase()
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 30)))
    if (!q) {
      return { transcriptMatches: [], summaryMatches: [] }
    }
    const like = `%${q.replace(/[%_\\]/gu, '\\$&')}%`
    const txRows = this.db.prepare(`
      SELECT * FROM durable_transcript
      WHERE session_id = ?
        AND (
          LOWER(content) LIKE ? ESCAPE '\\'
          OR LOWER(COALESCE(tool_name, '')) LIKE ? ESCAPE '\\'
          OR LOWER(COALESCE(tool_calls_json, '')) LIKE ? ESCAPE '\\'
        )
      ORDER BY seq DESC
      LIMIT ?
    `).all(sessionId, like, like, like, limit)
    const sumRows = this.db.prepare(`
      SELECT * FROM summary_nodes
      WHERE session_id = ?
        AND (
          LOWER(summary_text) LIKE ? ESCAPE '\\'
          OR LOWER(metadata_json) LIKE ? ESCAPE '\\'
        )
      ORDER BY level DESC, end_seq DESC
      LIMIT ?
    `).all(sessionId, like, like, limit)
    return {
      transcriptMatches: txRows.map((r) => this.mapTranscriptMessage(r)),
      summaryMatches: sumRows.map((r) => this.mapSummaryNode(r)),
    }
  }

  private mapTranscriptMessage(r: Record<string, unknown>): DurableTranscriptMessage {
    let toolCalls: DurableTranscriptToolCall[] | undefined
    if (typeof r.tool_calls_json === 'string' && r.tool_calls_json) {
      const parsed = parseJsonSafe(r.tool_calls_json)
      if (Array.isArray(parsed)) {
        toolCalls = parsed as DurableTranscriptToolCall[]
      }
    }
    return {
      sessionId: String(r.session_id),
      seq: Number(r.seq),
      role: String(r.role) as DurableTranscriptMessage['role'],
      content: String(r.content ?? ''),
      ...(toolCalls ? { toolCalls } : {}),
      ...(typeof r.tool_call_id === 'string' ? { toolCallId: r.tool_call_id } : {}),
      ...(typeof r.tool_name === 'string' ? { toolName: r.tool_name } : {}),
      ...(Number(r.is_error ?? 0) === 1 ? { isError: true } : {}),
      createdAt: Number(r.created_at),
    }
  }

  private mapSummaryNode(row: Record<string, unknown>): SummaryNodeRecord {
    const parsedMeta = parseJsonSafe(row.metadata_json)
    return {
      nodeId: String(row.node_id),
      sessionId: String(row.session_id),
      level: Number(row.level),
      parentId: row.parent_id == null ? null : String(row.parent_id),
      childIds: parseStringArray(row.child_ids_json),
      summaryText: String(row.summary_text),
      tokenCount: Number(row.token_count),
      metadata: parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)
        ? (parsedMeta as Record<string, unknown>)
        : {},
      startSeq: Number(row.start_seq),
      endSeq: Number(row.end_seq),
      createdAt: Number(row.created_at),
    }
  }
}
