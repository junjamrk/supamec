import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  CodexRunnerPort,
  CommandRunner,
  FreshnessCheckResult,
  FreshnessProbe,
  TriggersConfig,
  WaitRecord,
} from '../types.js';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
function resolveEngineRoot(dir: string): string {
  for (const rel of ['..', join('..', '..'), join('..', '..', '..')]) {
    const candidate = join(dir, rel);
    if (existsSync(join(candidate, 'prompts')) && existsSync(join(candidate, 'schemas'))) {
      return candidate;
    }
  }
  return join(dir, '..', '..');
}
const ENGINE_ROOT = resolveEngineRoot(MODULE_DIR);

const MAX_SEEN_CACHE = 5_000;
const MAX_CHAT_PAGES = 5;
const MAX_CHAT_LIST_PAGES = 20;

export class LarkCliError extends Error {
  readonly kind: 'nonzero_exit' | 'invalid_json' | 'timeout';
  readonly diagnostic: string;
  constructor(
    kind: 'nonzero_exit' | 'invalid_json' | 'timeout',
    message: string,
    diagnostic: string,
  ) {
    super(message);
    this.name = 'LarkCliError';
    this.kind = kind;
    this.diagnostic = diagnostic;
  }
}

export interface FeishuChatSummary {
  chat_id: string;
  name?: string;
  chat_type: 'p2p' | 'group' | string;
  last_message_time: number | null;
  is_muted?: boolean;
  syntheticSocFallback?: boolean;
}

export interface FeishuRawMessage {
  message_id: string;
  chat_id: string;
  chat_type?: 'p2p' | 'group' | string;
  sender_id: string;
  sender_name?: string;
  sender_type?: 'user' | 'app' | 'bot' | string;
  text: string;
  create_time: number;
  thread_id?: string;
  parent_id?: string;
  root_id?: string;
  is_at_me?: boolean;
  is_starred?: boolean;
  mentions?: string[];
  /** v8.0: Extracted Feishu `image_key`s from image/post attachments for multimodal download */
  image_keys?: string[];
  /** R41 P0-02: Monotonic interval provenance sequence (`smaller` = older history interval, `Infinity` = brand-new head). */
  _src_seq?: number;
  /** R41 P0-02: Descending-page rank within `_src_seq` (`larger` = older message on newest-first page). */
  _page_rank?: number;
}

export interface ParsedSocAlert {
  chat_id: string;
  message_id: string;
  rule_id: string;
  service: string;
  error: string;
  recovered: boolean;
  is_p0: boolean;
  rate_per_min: number | null;
  raw_text: string;
  received_at: number;
}

export interface ParsedMeegoPush {
  chat_id: string;
  message_id: string;
  url: string;
  item_type: string;
  item_id: string;
  raw_text: string;
  received_at: number;
}

export interface IncomingReplyEvent {
  ext_id: string;
  chat_id: string;
  chat_type: 'p2p' | 'group';
  message_id: string;
  sender_id: string;
  sender_name: string;
  text: string;
  is_at_me: boolean;
  is_vip: boolean;
  is_boss: boolean;
  is_starred: boolean;
  received_at: number;
  intent_hint?: 'chatter' | 'fyi' | 'question' | 'decision' | 'ambiguous';
  urgency_hint?: 1 | 2;
}

export interface TriageItemResult {
  ext_id: string;
  intent: 'chatter' | 'fyi' | 'question' | 'decision';
  urgency: 1 | 2;
  reason: string;
  needs_reply: boolean;
}

export interface FeishuSensorPorts {
  getCursor(source: string): string | null;
  setCursor(source: string, cursor: string, updatedAt?: number): void;
  getWaitByChat(chatId: string): WaitRecord | null;
  listWaitsByChat?(chatId: string): WaitRecord[];
  consumeWait?(jobId: string): void;
  hasProcessedEvent?(extId: string): boolean;
  onSelfReply(
    chatId: string,
    messageId: string,
    createTime?: number,
    parentId?: string,
  ): Promise<void> | void;
  onWaitReply(
    wait: WaitRecord,
    replyText: string,
    replyMsgId: string,
    replyCreateTime?: number,
  ): Promise<void | { finalized?: boolean }> | void | { finalized?: boolean };
  onSocAlert(alert: ParsedSocAlert): Promise<void> | void;
  onMeegoPush(push: ParsedMeegoPush): Promise<void> | void;
  onReplyMessage(msg: IncomingReplyEvent): Promise<void> | void;
  onStarHandoff?(msg: IncomingReplyEvent): Promise<void> | void;
}

export interface FeishuSensorOptions {
  triggers: TriggersConfig;
  cmd: CommandRunner;
  ports: FeishuSensorPorts;
  codex?: CodexRunnerPort;
  codexCwd?: string;
  selfUserId: string;
  larkCliBin?: string;
  promptsDir?: string;
  schemasDir?: string;
  now?: () => number;
}

interface PaginationGap {
  /** Continuation `page_token`, or `""` when an expired token requires rescanning from Page 1 down to `floor_ts`. */
  token: string;
  floor_ts: number;
  floor_ids?: string[];
  /** R41 P0-02: Monotonic gap interval sequence (`smaller` = older history interval). */
  seq?: number;
  /** R42 P0-02: Monotonic newest-first rank offset across resumed pages of the same gap (`larger` = older). */
  rank_offset?: number;
}

interface ChatCursorState {
  ts: number;
  msg_id?: string;
  /** R3-11: Exact message IDs already processed at boundary timestamp `ts` (avoids lexical msgId <= lastMsgId drops!) */
  last_ts_ids?: string[];
  /** R37 P0-7/P0-8/P0-9/P1-4/P1-5: Unread historical pagination intervals below `ts`! */
  gaps?: PaginationGap[];
  /** R38 P1-7: Bounded failed items queued for retry without blocking pagination progress across multi-page bursts! */
  retry_msgs?: FeishuRawMessage[];
  /** R41 P0-02: Next monotonic provenance sequence to allocate for newly pushed head gaps / head retries. */
  next_gap_seq?: number;
}

class BoundedSeenCache {
  private readonly keys = new Set<string>();
  private readonly maxSize: number;

  constructor(maxSize = MAX_SEEN_CACHE) {
    this.maxSize = maxSize;
  }

  has(key: string): boolean {
    return this.keys.has(key);
  }

  add(key: string): void {
    if (this.keys.has(key)) {
      this.keys.delete(key);
    }
    this.keys.add(key);
    while (this.keys.size > this.maxSize) {
      const oldest = this.keys.values().next().value;
      if (oldest === undefined) break;
      this.keys.delete(oldest);
    }
  }

  get size(): number {
    return this.keys.size;
  }
}

function safeJsonParse(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export function toTimestampMs(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val < 1e12 ? Math.round(val * 1000) : Math.round(val);
  }
  if (typeof val === 'string' && val.trim()) {
    const num = Number(val.trim());
    if (Number.isFinite(num)) {
      return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
    }
    const parsed = Date.parse(val);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

/**
 * P1-05: Checks whether a parsed `lark-cli` response actually contains a recognized list envelope
 * (prevents empty `{}` or error objects `{ code: 9999 }` from masquerading as an empty chat!).
 */
export function isRecognizedLarkListEnvelope(payload: unknown): boolean {
  if (Array.isArray(payload)) return true;
  if (!payload || typeof payload !== 'object') return false;
  const obj = payload as Record<string, unknown>;
  if (typeof obj.code === 'number' && obj.code !== 0) return false;
  const data = obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : undefined;
  const keys = ['items', 'chats', 'messages', 'groups', 'events', 'feed_group_items', 'feed_groups', 'flag_items'];
  for (const k of keys) {
    if (Array.isArray(obj[k]) || (data && Array.isArray(data[k]))) {
      return true;
    }
  }
  return false;
}

/**
 * P1-05: Shared `lark-cli` JSON envelope normalizer used across `sensors/feishu.ts`,
 * `sensors/clock.ts`, and `jobs/reply.ts`. Handles bare arrays, top-level keys, and `data.*` envelopes.
 */
export function extractLarkItems(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
  }
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    const data = obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : undefined;
    const candidates: unknown[] = [
      obj.items,
      obj.chats,
      obj.messages,
      obj.groups,
      obj.events,
      obj.feed_group_items,
      obj.feed_groups,
      data?.items,
      data?.chats,
      data?.messages,
      data?.groups,
      data?.events,
      data?.feed_group_items,
      data?.feed_groups,
    ];
    for (const c of candidates) {
      if (Array.isArray(c)) {
        return c.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
      }
    }
  }
  return [];
}

/**
 * R4-22: Decodes active bookmark/flag entries from real `lark-cli im +flag-list --json` responses:
 * - Reads ONLY active entries from `data.flag_items[]` (explicitly ignoring `delete_flag_items[]`!).
 * - Extracts embedded `entry.message` for `(thread, feed)` / `(msg_thread, feed)` enriched flags,
 *   OR looks up `entry.item_id` in `data.messages[]` for `(default, message)` flags!
 * - Falls back to generic `extractLarkItems` when `data.flag_items` is absent.
 */
export function extractActiveFlagRecords(
  payload: unknown,
): Array<{ rawMsg: Record<string, unknown>; eventTs: number }> {
  const results: Array<{ rawMsg: Record<string, unknown>; eventTs: number }> = [];
  if (!payload || typeof payload !== 'object') return results;

  const obj = payload as Record<string, unknown>;
  const data = obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : obj;

  if (Array.isArray(data.flag_items)) {
    const messagesById = new Map<string, Record<string, unknown>>();
    if (Array.isArray(data.messages)) {
      for (const m of data.messages) {
        if (!m || typeof m !== 'object') continue;
        const mObj = m as Record<string, unknown>;
        const mid = String(mObj.message_id ?? mObj.id ?? '').trim();
        if (mid) messagesById.set(mid, mObj);
      }
    }

    for (const rawEntry of data.flag_items) {
      if (!rawEntry || typeof rawEntry !== 'object') continue;
      const entry = rawEntry as Record<string, unknown>;
      const itemId = String(entry.item_id ?? entry.message_id ?? '').trim();
      const rawTs =
        entry.update_time ??
        entry.create_time ??
        entry.flag_time ??
        entry.flagged_at ??
        entry.bookmark_time ??
        entry.marked_at;
      const eventTs =
        rawTs !== undefined && rawTs !== null && rawTs !== '' ? toTimestampMs(rawTs) : 0;

      if (entry.message && typeof entry.message === 'object') {
        const embedded = entry.message as Record<string, unknown>;
        const enriched =
          !embedded.message_id && itemId ? { ...embedded, message_id: itemId } : embedded;
        results.push({ rawMsg: enriched, eventTs });
        continue;
      }

      if (itemId && messagesById.has(itemId)) {
        results.push({ rawMsg: messagesById.get(itemId)!, eventTs });
        continue;
      }

      // Direct message-shaped entry fallback
      if (entry.message_id && (entry.body || entry.content || entry.text)) {
        results.push({ rawMsg: entry, eventTs });
      }
    }
    return results;
  }

  for (const rawItem of extractLarkItems(payload)) {
    const rawBookmarkTs =
      rawItem.flag_time ?? rawItem.flagged_at ?? rawItem.bookmark_time ?? rawItem.marked_at;
    const eventTs =
      rawBookmarkTs !== undefined && rawBookmarkTs !== null && rawBookmarkTs !== ''
        ? toTimestampMs(rawBookmarkTs)
        : 0;
    results.push({ rawMsg: rawItem, eventTs });
  }
  return results;
}

export interface LarkPaginationInfo {
  hasMore: boolean;
  pageToken: string | null;
  invalid: boolean;
}

function extractContainerPagination(c: Record<string, unknown>): {
  hasMore: boolean | undefined;
  token: string | null;
  invalid: boolean;
} {
  const hasMoreValues: unknown[] = [];
  const rawTokenValues: unknown[] = [];
  if (Object.prototype.hasOwnProperty.call(c, 'has_more')) hasMoreValues.push(c.has_more);
  if (Object.prototype.hasOwnProperty.call(c, 'hasMore')) hasMoreValues.push(c.hasMore);
  if (Object.prototype.hasOwnProperty.call(c, 'page_token')) rawTokenValues.push(c.page_token);
  if (Object.prototype.hasOwnProperty.call(c, 'pageToken')) rawTokenValues.push(c.pageToken);

  let hasMore: boolean | undefined;
  for (const v of hasMoreValues) {
    if (typeof v !== 'boolean') {
      return { hasMore: undefined, token: null, invalid: true };
    }
    if (hasMore !== undefined && hasMore !== v) {
      return { hasMore: undefined, token: null, invalid: true };
    }
    hasMore = v;
  }

  let token: string | null = null;
  for (const v of rawTokenValues) {
    if (v === null || v === undefined) continue;
    if (typeof v !== 'string') {
      return { hasMore: undefined, token: null, invalid: true };
    }
    const trimmed = v.trim();
    if (!trimmed) continue;
    if (token !== null && token !== trimmed) {
      return { hasMore: undefined, token: null, invalid: true };
    }
    token = trimmed;
  }

  return { hasMore, token, invalid: false };
}

/**
 * R4-10 / R4-22: Explicitly distinguishes valid exhaustion (`has_more === false`) from invalid/truncated
 * pagination (`has_more === true` with missing/empty `page_token`) AND rejects cross-container
 * contradictions where outer `has_more: false` suppresses a nested `data.page_token` (or vice versa)
 * while preserving normal same-container last-page responses that carry an echoed trailing token.
 */
export function extractLarkPagination(payload: unknown): LarkPaginationInfo {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { hasMore: false, pageToken: null, invalid: false };
  }
  const obj = payload as Record<string, unknown>;
  const data =
    obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : undefined;

  const outer = extractContainerPagination(obj);
  const nested = data
    ? extractContainerPagination(data)
    : { hasMore: undefined as boolean | undefined, token: null as string | null, invalid: false };

  if (outer.invalid || nested.invalid) {
    return { hasMore: false, pageToken: null, invalid: true };
  }
  if (outer.hasMore !== undefined && nested.hasMore !== undefined && outer.hasMore !== nested.hasMore) {
    return { hasMore: false, pageToken: null, invalid: true };
  }
  if (outer.token !== null && nested.token !== null && outer.token !== nested.token) {
    return { hasMore: false, pageToken: null, invalid: true };
  }
  // R4-10 / R4-22: Cross-container conflict — outer `has_more: false` MUST NOT suppress a nested
  // continuation token when `data` did not itself declare `has_more: false` (and symmetrically!).
  if (
    (outer.hasMore === false && nested.hasMore === undefined && nested.token !== null) ||
    (nested.hasMore === false && outer.hasMore === undefined && outer.token !== null)
  ) {
    return { hasMore: false, pageToken: null, invalid: true };
  }

  const resolvedHasMore = outer.hasMore ?? nested.hasMore;
  const resolvedToken = outer.token ?? nested.token;

  if (resolvedHasMore === true) {
    if (!resolvedToken) {
      return { hasMore: true, pageToken: null, invalid: true };
    }
    return { hasMore: true, pageToken: resolvedToken, invalid: false };
  }
  if (resolvedHasMore === false) {
    return { hasMore: false, pageToken: null, invalid: false };
  }
  return resolvedToken
    ? { hasMore: true, pageToken: resolvedToken, invalid: false }
    : { hasMore: false, pageToken: null, invalid: false };
}

export function extractLarkPageToken(payload: unknown): string | null {
  const pag = extractLarkPagination(payload);
  return pag.hasMore && !pag.invalid ? pag.pageToken : null;
}

function parseChatCursor(raw: string | null): ChatCursorState | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    const parsed = safeJsonParse(trimmed);
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      const lastTsIds = Array.isArray(obj.last_ts_ids)
        ? obj.last_ts_ids
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => x.trim())
        : undefined;
      const msgId =
        typeof obj.msg_id === 'string' && obj.msg_id.trim() ? obj.msg_id.trim() : undefined;
      const mergedIds =
        lastTsIds && lastTsIds.length > 0
          ? lastTsIds
          : msgId
            ? [msgId]
            : undefined;
      const baseTs = typeof obj.ts === 'number' && Number.isFinite(obj.ts) ? obj.ts : 0;
      const retryMsgs = Array.isArray(obj.retry_msgs)
        ? obj.retry_msgs.filter(
            (m): m is FeishuRawMessage =>
              Boolean(m && typeof m === 'object' && typeof (m as FeishuRawMessage).message_id === 'string'),
          )
        : undefined;
      const validRetryMsgs = retryMsgs && retryMsgs.length > 0 ? retryMsgs : undefined;
      const nextGapSeq =
        typeof obj.next_gap_seq === 'number' && Number.isFinite(obj.next_gap_seq) && obj.next_gap_seq > 0
          ? obj.next_gap_seq
          : undefined;

      if (Array.isArray(obj.gaps)) {
        const parsedGaps: PaginationGap[] = [];
        for (const g of obj.gaps) {
          if (!g || typeof g !== 'object') continue;
          const gObj = g as Record<string, unknown>;
          const gToken = typeof gObj.token === 'string' ? gObj.token.trim() : undefined;
          if (gToken === undefined) continue;
          const floorTs =
            typeof gObj.floor_ts === 'number' && Number.isFinite(gObj.floor_ts) ? gObj.floor_ts : 0;
          const floorIds = Array.isArray(gObj.floor_ids)
            ? gObj.floor_ids
                .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
                .map((x) => x.trim())
            : undefined;
          const gSeq =
            typeof gObj.seq === 'number' && Number.isFinite(gObj.seq) && gObj.seq > 0
              ? gObj.seq
              : undefined;
          const gRankOffset =
            typeof gObj.rank_offset === 'number' && Number.isFinite(gObj.rank_offset) && gObj.rank_offset > 0
              ? gObj.rank_offset
              : undefined;
          parsedGaps.push({
            token: gToken,
            floor_ts: floorTs,
            floor_ids: floorIds && floorIds.length > 0 ? floorIds : undefined,
            ...(gSeq !== undefined ? { seq: gSeq } : {}),
            ...(gRankOffset !== undefined ? { rank_offset: gRankOffset } : {}),
          });
        }
        return {
          ts: baseTs,
          msg_id: msgId,
          last_ts_ids: mergedIds,
          gaps: parsedGaps.length > 0 ? parsedGaps : undefined,
          retry_msgs: validRetryMsgs,
          ...(nextGapSeq !== undefined ? { next_gap_seq: nextGapSeq } : {}),
        };
      }

      // Legacy cursor compatibility (`resume_page_token` / `head_ts` / `head_resume_token`) -> normalize to `gaps`!
      const legacyResume =
        typeof obj.resume_page_token === 'string' && obj.resume_page_token.trim()
          ? obj.resume_page_token.trim()
          : undefined;
      const legacyHeadTs =
        typeof obj.head_ts === 'number' && Number.isFinite(obj.head_ts) && obj.head_ts > 0
          ? obj.head_ts
          : undefined;
      const legacyHeadIds = Array.isArray(obj.head_last_ts_ids)
        ? obj.head_last_ts_ids
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => x.trim())
        : undefined;
      const legacyHeadResume =
        typeof obj.head_resume_token === 'string' && obj.head_resume_token.trim()
          ? obj.head_resume_token.trim()
          : undefined;

      if (legacyResume || legacyHeadResume) {
        const gaps: PaginationGap[] = [];
        if (legacyHeadResume) {
          gaps.push({
            token: legacyHeadResume,
            floor_ts: legacyHeadTs ?? baseTs,
            floor_ids: legacyHeadTs ? legacyHeadIds : mergedIds,
          });
        }
        if (legacyResume) {
          gaps.push({
            token: legacyResume,
            floor_ts: baseTs,
            floor_ids: mergedIds,
          });
        }
        const effectiveTs = !legacyHeadResume && legacyHeadTs ? legacyHeadTs : baseTs;
        const effectiveIds = !legacyHeadResume && legacyHeadTs ? legacyHeadIds : mergedIds;
        return {
          ts: effectiveTs,
          msg_id: effectiveIds?.[effectiveIds.length - 1] ?? msgId,
          last_ts_ids: effectiveIds,
          gaps,
          retry_msgs: validRetryMsgs,
        };
      }

      return {
        ts: baseTs,
        msg_id: msgId,
        last_ts_ids: mergedIds,
        retry_msgs: validRetryMsgs,
        ...(nextGapSeq !== undefined ? { next_gap_seq: nextGapSeq } : {}),
      };
    }
  }
  const num = Number(trimmed);
  if (Number.isFinite(num)) {
    return { ts: num };
  }
  return { ts: 0, msg_id: trimmed, last_ts_ids: [trimmed] };
}

function formatChatCursor(state: ChatCursorState): string {
  return JSON.stringify(state);
}

const MAX_BOUNDARY_TS_IDS = 200;

/**
 * P0-07: Deterministic total ordering over `(create_time, message_id)`.
 */
function compareMessageTuple(
  a: { ts: number; msgId: string },
  b: { ts: number; msgId: string },
): number {
  if (a.ts !== b.ts) return a.ts - b.ts;
  if (a.msgId === b.msgId) return 0;
  return a.msgId < b.msgId ? -1 : 1;
}

/**
 * R3-11: Boundary-timestamp dedup strictly by processed ID set (`last_ts_ids`),
 * NEVER lexical `msg.message_id <= cursor.msg_id`!
 * A late message arriving at `msg.create_time === cursor.ts` with a lexically smaller ID is NOT skipped!
 */
function isAtOrBeforeCursor(msg: FeishuRawMessage, cursor: ChatCursorState): boolean {
  const boundaryIds = cursor.last_ts_ids ?? (cursor.msg_id ? [cursor.msg_id] : []);
  if (boundaryIds.includes(msg.message_id)) {
    return true;
  }
  if (cursor.ts > 0 && msg.create_time > 0) {
    if (msg.create_time < cursor.ts) return true;
    // At exact boundary timestamp `msg.create_time === cursor.ts`, only already-seen IDs in `boundaryIds` are skipped!
    if (msg.create_time === cursor.ts) return false;
  }
  return false;
}

export function extractLarkMessageText(raw: Record<string, unknown>): string {
  if (typeof raw.text === 'string') return raw.text;
  const body = raw.body as Record<string, unknown> | undefined;
  const content = raw.content ?? body?.content;
  if (typeof content === 'string') {
    const parsed = safeJsonParse(content);
    if (parsed && typeof parsed === 'object') {
      const p = parsed as Record<string, unknown>;
      if (typeof p.text === 'string') return p.text;
      if (typeof p.title === 'string') return p.title;
    }
    return content;
  }
  return '';
}

export function normalizeLarkMessage(
  raw: Record<string, unknown>,
  fallbackChatId?: string,
  fallbackChatType?: string,
  selfIdentity?: { userId?: string; userName?: string },
): FeishuRawMessage | null {
  const messageId = String(raw.message_id ?? raw.id ?? '').trim();
  const chatId = String(raw.chat_id ?? fallbackChatId ?? '').trim();
  if (!messageId || !chatId) return null;

  const sender = (raw.sender as Record<string, unknown> | undefined) ?? {};
  const senderIdObj = (sender.sender_id as Record<string, unknown> | undefined) ?? {};
  const senderId = String(
    raw.sender_id ?? sender.id ?? sender.open_id ?? senderIdObj.open_id ?? senderIdObj.user_id ?? '',
  ).trim();
  const senderName = String(raw.sender_name ?? sender.name ?? senderId).trim();
  const senderType = String(raw.sender_type ?? sender.sender_type ?? 'user').toLowerCase();

  const mentionsRaw = Array.isArray(raw.mentions) ? raw.mentions : [];
  const mentionNames: string[] = [];
  const mentions = mentionsRaw
    .map((m) => {
      if (typeof m === 'string') return m.trim();
      if (m && typeof m === 'object') {
        const mo = m as Record<string, unknown>;
        if (typeof mo.name === 'string' && mo.name.trim()) {
          mentionNames.push(mo.name.trim());
        }
        const idField = mo.id;
        const nestedOpenId =
          idField && typeof idField === 'object'
            ? ((idField as Record<string, unknown>).open_id ??
                (idField as Record<string, unknown>).user_id)
            : undefined;
        const resolved =
          (typeof mo.open_id === 'string' && mo.open_id) ||
          (typeof nestedOpenId === 'string' && nestedOpenId) ||
          (typeof idField === 'string' && idField) ||
          '';
        return resolved.trim();
      }
      return '';
    })
    .filter(Boolean);

  const text = extractLarkMessageText(raw);
  const selfId = selfIdentity?.userId?.trim() || '';
  const selfName = selfIdentity?.userName?.trim() || '';
  const detectedAtMe =
    Boolean(raw.is_at_me) ||
    Boolean(selfId && mentions.some((m) => m === selfId)) ||
    Boolean(selfId && text.includes(`user_id="${selfId}"`)) ||
    Boolean(
      selfName &&
        (mentionNames.some((n) => n === selfName) || text.includes(`@${selfName}`)),
    );

  const chatTypeRaw = raw.chat_type ?? raw.chat_mode ?? fallbackChatType;

  return {
    message_id: messageId,
    chat_id: chatId,
    chat_type: typeof chatTypeRaw === 'string' && chatTypeRaw.trim() ? chatTypeRaw.trim() : undefined,
    sender_id: senderId,
    sender_name: senderName,
    sender_type: senderType,
    text,
    create_time: toTimestampMs(raw.create_time ?? raw.created_at ?? raw.timestamp),
    thread_id: typeof raw.thread_id === 'string' && raw.thread_id.trim() ? raw.thread_id.trim() : undefined,
    parent_id: typeof raw.parent_id === 'string' && raw.parent_id.trim() ? raw.parent_id.trim() : undefined,
    root_id: typeof raw.root_id === 'string' && raw.root_id.trim() ? raw.root_id.trim() : undefined,
    is_at_me: detectedAtMe,
    is_starred: Boolean(raw.is_starred ?? raw.flagged),
    mentions,
  };
}

export function classifyIntentHeuristic(
  text: string,
): { intent: 'chatter' | 'fyi' | 'question' | 'decision' | 'ambiguous'; urgency: 1 | 2 } {
  const trimmed = text.trim();
  const urgent = /P0|紧急|线上故障|立刻|马上|今天\s*\d+\s*点前|1小时内|DDL|阻塞|blocker/i.test(trimmed) ? 2 : 1;

  if (/^(收到|好的?|ok|okay|谢谢|感谢|辛苦|👍|👌|哈哈|嗯嗯|明白|了解)[!！。.~～]*$/i.test(trimmed)) {
    return { intent: 'chatter', urgency: 1 };
  }
  if (/审批|拍板|确认一下方案|选\s*[AB]|是否同意|请批准|给个结论|定一下|DDL|今天下班前/i.test(trimmed)) {
    return { intent: 'decision', urgency: urgent };
  }
  if (/[?？]|怎么|为什么|能否|可以帮忙|啥时候|什么时候|进展|看看|排查|原因|在哪|有没有/i.test(trimmed)) {
    return { intent: 'question', urgency: urgent };
  }
  if (/^(同步|周知|FYI|汇报|已上线|已完成|已修复|通知)[:：]/i.test(trimmed)) {
    return { intent: 'fyi', urgency: 1 };
  }
  return { intent: 'ambiguous', urgency: urgent };
}

function extractParentheticalAndOuterSurfaces(
  surface: string,
  customRecoveredRe: RegExp | null = null,
): string[] {
  const surfaces: string[] = [];
  let stripped = surface;
  const parenRe = /\(([^()（）]*)\)|（([^()（）]*)）/g;
  for (let depth = 0; depth < 6; depth++) {
    let matched = false;
    stripped = stripped.replace(parenRe, (_m, g1?: string, g2?: string, offset?: number, fullStr?: string) => {
      matched = true;
      const inner = (g1 ?? g2 ?? '').trim();
      if (inner) surfaces.push(inner);
      // R38 P0-6: If `inner` carries a recovery keyword (`RESOLVED`, `CLEARED`, `recovered`, `OK`, `normal`, `已恢复`, or custom `soc.parser.recovered`),
      // ONLY strip it from the outer sentence when preceded by nothing or a standalone negated-firing count
      // (`No active alerts (RESOLVED)`). When preceded by a verb/preposition inside a negated clause
      // (`No active incidents have reached the terminal state (RESOLVED)`), keep `inner` inline so `No ... RESOLVED` stays negated!
      const hasRecToken =
        /\b(?:resolved|recovered|cleared|ok|normal)\b|已恢复|恢复正常/i.test(inner) ||
        Boolean(customRecoveredRe?.test(inner));
      if (hasRecToken) {
        const prefix = typeof offset === 'number' && typeof fullStr === 'string' ? fullStr.slice(0, offset) : '';
        const lastClausePrefix = prefix.split(/\r?\n|[;；|]|(?:[。!！?？]|\.(?=\s|$))|\s[-—–]\s/).pop() ?? '';
        const isStandaloneOrNegatedFiringPrefix =
          /^\s*(?:(?:no|none|0|zero)\s+(?:longer\s+)?(?:active|open|firing|alerting|triggered|unresolved|unrecovered)(?:\s+(?:incident|incidents|alert|alerts|alarm|alarms|issue|issues|outage|outages|problem|problems|error|errors|failure|failures|event|events))?)?\s*$/i.test(
            lastClausePrefix,
          );
        if (!isStandaloneOrNegatedFiringPrefix && /\b(?:no|none|0|zero|not|never|without|neither|pending|awaiting)\b/i.test(lastClausePrefix)) {
          // R40 P0-03: Strip inner `state:` / `status:` label when inlining `(state: RESOLVED)` inside a negated clause
          // so `clauseSplitter` does NOT split `No active incidents are marked (state: RESOLVED)` into an affirmative tail!
          const cleanedInner = inner.replace(/^(?:当前)?(?:状态|status|state)\s*[:=：]\s*/i, '').trim();
          return ` ${cleanedInner || inner} `;
        }
      }
      return ' ';
    });
    if (!matched) break;
  }
  surfaces.push(stripped);
  return surfaces;
}

function stripBenignImpactQualifiers(s: string): string {
  // R42 P1-01: Strip affirmative impact qualifiers such as `with no customer impact` or `with zero data loss`
  // so `no` in `no customer impact` never negates an affirmative `resolved` clause or subsequent `normal` clause!
  return s.replace(
    /\bwith\s+(?:no|zero|0)\s+(?:(?!(?:resolved|recovered|cleared|recovery|ok|normal)\b)[a-z0-9_.-]+\s+){0,3}(?:impact|loss|downtime|side[- ]effects?|regressions?|casualties)\b/gi,
    ' ',
  );
}

const INFINITIVAL_UNRESOLVED_NEGATORS =
  '(?:yet\\s+to(?:\\s+be)?|not\\s+yet|remains?\\s+to\\s+be|still\\s+to\\s+be|needs?\\s+to\\s+be|waiting\\s+to\\s+be|expected\\s+to\\s+be|due\\s+to\\s+be|unable\\s+to(?:\\s+be)?|fail(?:ed|s|ing)?\\s+to(?:\\s+be)?|unlikely\\s+to(?:\\s+be)?|far\\s+from(?:\\s+being)?|short\\s+of(?:\\s+being)?)';

function splitStatusClauses(
  candidateSurface: string,
  customRecoveredRe: RegExp | null = null,
): string[] {
  const baseSplitter =
    /\r?\n|[;；|]|(?:[。!！?？]|\.(?=\s|$))|\s[-—–]\s|(?:^|[,，;；|]\s*)(?:当前)?(?:状态|status|state)\s*[:=：]|\b(?:and|but|however|yet|so)\s+(?=(?:(?:(?:all|every|each|everything|the|this|that|these|those|our|current)\s+(?:(?!or\b|nor\b)[a-z0-9_.-]+\s+){0,3}?|(?:status|state|health|system|systems|service|services)\s+)(?:(?:is|are|was|were|remains?|looks?)\s+|(?:has|have)\s+(?:(?:now|currently|already|fully|completely|all|both|just|finally|officially|successfully)\s+){0,2}been\s+)?(?:(?:now|currently|already|fully|completely|all|both|back\s+to)\s+)*|(?:now\s+|currently\s+|already\s+|fully\s+|completely\s+)?)(?:resolved|recovered|cleared|ok|normal)\b)/i;

  const hasRecWord = (s: string): boolean =>
    /\b(?:resolved|recovered|cleared|ok|normal)\b/i.test(s) || Boolean(customRecoveredRe?.test(s));

  const negativeTailRe = new RegExp(
    `\\b(?:no|none|0|zero|not|never|without|neither|pending|awaiting|hardly|scarcely|barely|partial|partially|(?:isn|aren|wasn|weren|hasn|haven|hadn|doesn|don|didn|won|can|couldn|shouldn|wouldn)['’]t|cannot|${INFINITIVAL_UNRESOLVED_NEGATORS})\\b`,
    'i',
  );

  const out: string[] = [];
  for (const rawSeg of candidateSurface.split(baseSplitter)) {
    const seg = rawSeg.trim();
    if (!seg) continue;

    // R38 P1-1, R40 P0-03/P1-04, R41 P0-03/P1-01 & R42 P0-03/P1-01:
    // After a standalone negated-firing header (`No active alerts, <tail>`), split `<tail>` ONLY when `<tail>`
    // is a genuine affirmative status clause (`resolved`, `checkout incident resolved`,
    // `checkout and billing incidents have both been resolved with no customer impact`, `... have been CLEARED`),
    // and NEVER when `<tail>` is unresolved (`the incident has yet to be resolved`) or appositive/disjunctive!
    const negFireCommaMatch = seg.match(
      /^((?:(?:\[[^\]]*\]|[a-z0-9_./:-]+\])\s*)*(?:no|none|0|zero)\s+(?:longer\s+)?(?:active|open|firing|alerting|triggered|unresolved|unrecovered)(?:\s+(?!in\b|on\b|at\b|for\b|with\b|from\b|under\b)[a-z0-9_.-]+){0,2})\s*,\s*(.+)$/i,
    );
    if (negFireCommaMatch) {
      const headPart = negFireCommaMatch[1]!.trim();
      const tailPart = negFireCommaMatch[2]!.trim();
      const cleanedTail = stripBenignImpactQualifiers(tailPart).trim();
      const startsWithModifierOrNegator =
        /^(?:or|nor|including|excluding|like|such\s+as|especially|particularly|namely|whether|either|neither|no|none|not|never|without|pending|awaiting|0|zero)\b/i.test(
          cleanedTail,
        ) || /^(?:resolved|recovered|cleared|ok|normal)\s+(?:or|nor)\b/i.test(cleanedTail);
      const hasAppositiveMainClauseContinuation =
        /,\s*(?:are|is|were|was|have|has|had|remain|remains|stay|stays|can|cannot|could|should|would|will|may|might|must|need|needs)\b/i.test(
          cleanedTail,
        );
      const hasDisjunctiveOr = /\b(?:or|nor)\b/i.test(cleanedTail);
      const isNegativeTail = negativeTailRe.test(cleanedTail);

      const isStandaloneStatusTail =
        /^(?:(?:now|currently|already|fully|completely|all|both)\s+)*(?:resolved|recovered|cleared|ok|normal)\b/i.test(
          cleanedTail,
        );
      const isAffirmativeClauseTail =
        hasRecWord(cleanedTail) &&
        !isStandaloneStatusTail &&
        /^[a-z0-9_.-]+(?:\s+[a-z0-9_.,-]+)*\s+(?:(?:(?:is|are|was|were|remains?|looks?)\s+|(?:has|have|had)\s+(?:(?:now|currently|already|fully|completely|all|both|just|finally|officially|successfully)\s+)*been\s+)(?:(?:now|currently|already|fully|completely|all|both|back\s+to|successfully|finally)\s+)*)?(?:(?:resolved|recovered|cleared|ok|normal)\b|[a-z0-9_.-]+)/i.test(
          cleanedTail,
        );

      if (
        !startsWithModifierOrNegator &&
        !hasAppositiveMainClauseContinuation &&
        !hasDisjunctiveOr &&
        !isNegativeTail &&
        (isStandaloneStatusTail || isAffirmativeClauseTail)
      ) {
        out.push(headPart, cleanedTail);
        continue;
      }
    }
    out.push(seg);
  }
  return out;
}

function hasNegatedQuantifierRecovery(
  surface: string,
  customRecoveredRe: RegExp | null = null,
): boolean {
  const clauseNegRe = new RegExp(
    `\\b(?:(?:isn|aren|wasn|weren|hasn|haven|hadn|doesn|don|didn|won|can|couldn|shouldn|wouldn)['’]t|cannot|not|never|non|neither|without|pending|awaiting|${INFINITIVAL_UNRESOLVED_NEGATORS}|no\\s+longer|no\\s+recovery|partial|partially|hardly|scarcely|barely)\\b[^,，;；。!！?？\\r\\n]{0,140}\\b(?:resolved|recovered|cleared|recovery|ok|normal)\\b`,
    'i',
  );
  const customNegRe = new RegExp(
    `\\b(?:no|none|0|zero|(?:isn|aren|wasn|weren|hasn|haven|hadn|doesn|don|didn|won|can|couldn|shouldn|wouldn)['’]t|cannot|not|never|non|neither|without|pending|awaiting|${INFINITIVAL_UNRESOLVED_NEGATORS}|no\\s+longer|no\\s+recovery|partial|partially|hardly|scarcely|barely)\\b([\\s\\S]{0,180})$`,
    'i',
  );
  for (const candidateSurface of extractParentheticalAndOuterSurfaces(
    stripBenignImpactQualifiers(surface),
    customRecoveredRe,
  )) {
    const clauses = splitStatusClauses(candidateSurface, customRecoveredRe);
    for (const rawClause of clauses) {
      const clause = stripBenignImpactQualifiers(rawClause);
      if (/\b(?:no|none|0|zero)\b[\s\S]{0,180}\b(?:resolved|recovered|cleared|ok|normal)\b/i.test(clause)) {
        return true;
      }
      if (clauseNegRe.test(clause)) {
        return true;
      }
      if (customRecoveredRe) {
        const negMatch = clause.match(customNegRe);
        if (negMatch?.[1] && customRecoveredRe.test(negMatch[1])) {
          return true;
        }
      }
    }
  }
  return false;
}

export function parseSocAlertMessage(
  msg: FeishuRawMessage,
  socConfig: TriggersConfig['soc'],
): ParsedSocAlert {
  const text = msg.text;
  const lines = text.split(/\r?\n/);
  const META_LABEL_ONLY =
    /^[*_`]*(?:当前)?(?:状态|status|规则|rule|rule_id|服务|service|错误|异常|error|errors|err|频率|rate|时间|time|详情|detail|details)[*_`]*[:：]?$/i;
  // R33 P1-4: Match per-line when pattern has no explicit newline escape so `\s*` in user `triggers.yaml`
  // can NEVER cross an empty `Error:` / `Service:` / `Rule:` line onto the next line's `Status: RESOLVED`!
  const extract = (pattern: string): string => {
    try {
      const re = new RegExp(pattern, 'i');
      if (!/\\n|\\r|\n|\r/.test(pattern)) {
        for (const line of lines) {
          const m = line.match(re);
          const val = (m?.[1] ?? m?.[0] ?? '').trim();
          if (val) return val;
        }
        return '';
      }
      const m = text.match(re);
      return (m?.[1] ?? m?.[0] ?? '').trim();
    } catch {
      return '';
    }
  };

  const rawRuleId =
    extract(socConfig.parser.rule_id) ||
    extract('(?:规则|rule(?:_id)?)[*_`]*[ \\t]*[:：][*_`]*[ \\t]*([^\\s\\r\\n]+)');
  const rule_id = rawRuleId && !META_LABEL_ONLY.test(rawRuleId) ? rawRuleId : 'UNKNOWN_RULE';
  const rawService =
    extract(socConfig.parser.service) ||
    extract('(?:服务|service)[*_`]*[ \\t]*[:：][*_`]*[ \\t]*([^\\s\\r\\n]+)');
  const service = rawService && !META_LABEL_ONLY.test(rawService) ? rawService : 'unknown-service';
  const rawExtractedError =
    extract(socConfig.parser.error) ||
    extract('(?:^|[\\s,，;；|])[*_`>\\-\\s]*(?:错误|异常|error|errors|err)[*_`]*[ \\t]*[:：][*_`]*[ \\t]*([^\\r\\n]+)');
  // R32 P1-1 & R33 P1-4: Strip leading/trailing top-level status/metadata field suffixes from `extractedError` so
  // `错误：timeout 状态：告警中`, `错误：timeout 状态：已恢复`, and `Error: Status: RESOLVED` yield identical clean `error`!
  const inlineMetaSuffix =
    /(?:^|\s+)[*_`]*(?:当前)?(?:状态|status|规则|rule|rule_id|服务|service|频率|rate|时间|time)[*_`]*\s*[:：].*$/i;
  const cleanedError = rawExtractedError.replace(inlineMetaSuffix, '').trim();
  let extractedError = META_LABEL_ONLY.test(cleanedError) ? '' : cleanedError;
  // R39 P0-07: Preserve immediate stack-frame continuation lines (`  at ...` / `file.ts:42`) after `Error:`
  // so `top_frame` fingerprinting works even under the default single-line `soc.parser.error` regex!
  if (extractedError && !extractedError.includes('\n')) {
    const errLineIdx = lines.findIndex((l) =>
      /(?:^|[\s,，;；|])[*_`>\-\s]*(?:错误|异常|error|errors|err)[*_`]*[ \t]*[:：]/i.test(l),
    );
    if (errLineIdx >= 0) {
      const stackLines: string[] = [];
      for (let i = errLineIdx + 1; i < lines.length && stackLines.length < 5; i++) {
        const nextLine = lines[i] ?? '';
        const trimmedNext = nextLine.trim();
        if (!trimmedNext) break;
        if (inlineMetaSuffix.test(trimmedNext) || META_LABEL_ONLY.test(trimmedNext)) break;
        if (/^\s*at\s+\S+/.test(nextLine) || /\.(?:go|ts|tsx|js|mjs|cjs|py|rs|java|cc|cpp):\d+/.test(trimmedNext)) {
          stackLines.push(`  ${trimmedNext}`);
        } else {
          break;
        }
      }
      if (stackLines.length > 0) {
        extractedError = `${extractedError}\n${stackLines.join('\n')}`;
      }
    }
  }

  // R27 P0-1, R29 #1/#2, R30 & R31 & R32 P0-1/P0-2/P0-3:
  const trailingFieldBoundary =
    /\s+[*_`]*(?:错误|异常|详情|原因|堆栈|error|errors|err|detail|details|message|msg|stack|exception|reason|规则|rule|rule_id|服务|service|频率|rate|时间|time|链接|url)[*_`]*\s*[:：]/i;
  const statusScanText = text
    .split(/\r?\n/)
    .map((line) =>
      line
        // Preserve inline CJK `状态:` ONLY when preceded by a single-token CJK `错误：timeout 状态：已恢复`,
        // while stripping ALL other Markdown/plain error/detail/stack clauses ALL THE WAY to end-of-line
        // (including `**Error:** expected HTTP 500, got Status: RESOLVED`, R32 P0-1!)
        .replace(/[*_`>\-\s]*(?:错误|异常)[*_`]*\s*[:：][*_`]*\s*[^\s,，;；|:：]+(?=\s+[*_`]*(?:当前)?状态[*_`]*\s*[:：])/gi, ' ')
        .replace(
          /(?:^|[\s,，;；|*_`>\-])(?:错误|异常|详情|原因|堆栈|error|errors|err|detail|details|message|msg|stack|exception|reason)[*_`]*\s*[:：][*_`]*.*$/i,
          ' ',
        ),
    )
    .join('\n');
  const statusMatches = Array.from(
    statusScanText.matchAll(/(?:^|[\s,，;；|*_`>\-])(?:当前)?(?:状态|status)[*_`]*\s*[:：][*_`]*\s*([^\r\n]+)/gim),
  )
    .map((m) => {
      const rawTail = m[1] ?? '';
      const cut = rawTail.search(trailingFieldBoundary);
      return (cut >= 0 ? rawTail.slice(0, cut) : rawTail).replace(/^[*_`]+|[*_`]+$/g, '').trim();
    })
    .filter((s) => s.length > 0);

  // Match all 3 parser patterns against original `text` so overlapping header patterns (`\[([^/\]]+)/` + `\[[^/\]]+/([^\]]+)\]`)
  // blank out the ENTIRE `[RULE/svc]` span instead of leaving a partial `svc]` fragment!
  const blankSpans: Array<[number, number]> = [];
  for (const pat of [
    socConfig.parser.error,
    socConfig.parser.rule_id,
    socConfig.parser.service,
  ]) {
    if (!pat || !pat.trim()) continue;
    try {
      const re = new RegExp(pat, 'gi');
      for (const m of text.matchAll(re)) {
        if (m.index !== undefined && m[0].length > 0) {
          blankSpans.push([m.index, m.index + m[0].length]);
        }
      }
    } catch {
      // ignore invalid user regex
    }
  }
  let scrubbed = text;
  if (blankSpans.length > 0) {
    const chars = text.split('');
    for (const [s, e] of blankSpans) {
      for (let idx = s; idx < e && idx < chars.length; idx++) {
        if (chars[idx] !== '\n' && chars[idx] !== '\r') {
          chars[idx] = ' ';
        }
      }
    }
    scrubbed = chars.join('');
  }
  const nonErrorLines = scrubbed
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(
          /(?:^|[\s,，;；|*_`>\-])(?:错误|异常|详情|原因|堆栈|error|errors|err|detail|details|message|msg|stack|exception|reason)[*_`]*\s*[:：][*_`]*.*$/i,
          ' ',
        )
        .replace(/(?:规则|rule(?:_id)?|服务|service)[*_`]*\s*[:：][*_`]*\s*\S+/gi, ' ')
        .trim(),
    )
    .filter((line) => line.length > 0);
  const statusSurface = nonErrorLines.join('\n');
  const decisionSurface =
    statusMatches.length > 0 ? statusMatches.join('\n') : statusSurface;

  const hasHeaderFiringTag =
    /^\s*\[?\s*(?:FIRING|ALERTING|TRIGGERED|UNRESOLVED|UNRECOVERED)\s*\]?(?:\s|$)/im.test(
      statusSurface,
    );
  // Strip negated-firing explanations like `(no active alerts)`, `(no longer active)`, `0 active`, `not currently active` (R30 P1-1, R31 P1-1)
  const firingCheckSurface = decisionSurface.replace(
    /\b(?:no\s+longer|not\s+longer|no|none|0|zero|not(?:\s+[a-z]+)?|never|without|neither|(?:isn|aren|wasn|weren)['’]t)\s+(?:active|open|firing|alerting|triggered|unresolved|unrecovered)\b/gi,
    ' ',
  );
  const hasFiringKeyword =
    /\b(?:FIRING|ALERTING|TRIGGERED|OPEN|ACTIVE|UNRESOLVED|UNRECOVERED)\b/i.test(
      firingCheckSurface,
    ) ||
    /(?:告警中(?!心)|触发中|异常中(?!心)|故障中(?!心)|持续告警|恢复中|恢复失败|恢复异常|恢复超时)/.test(
      decisionSurface,
    );
  const normalizedRecoveredPattern = socConfig.parser.recovered
    .replace(/(^|\|)\s*RESOLVED\s*(?=$|\|)/gi, '$1\\bRESOLVED\\b')
    .replace(/(?<!\(\?<!未\|尚未\|未能\|没有\|不\))(已恢复|恢复正常)/g, '(?<!未|尚未|未能|没有|不)$1');
  let customRecoveredRe: RegExp | null = null;
  try {
    customRecoveredRe = new RegExp(normalizedRecoveredPattern, 'i');
  } catch {
    customRecoveredRe = null;
  }
  const cleanedDecisionSurface = stripBenignImpactQualifiers(decisionSurface);
  const surfaceNegRe = new RegExp(
    `\\b(?:(?:isn|aren|wasn|weren|hasn|haven|hadn|doesn|don|didn|won|can|couldn|shouldn|wouldn)['’]t|cannot|not|never|non|neither|without|pending|awaiting|${INFINITIVAL_UNRESOLVED_NEGATORS}|no\\s+longer|no\\s+recovery|none|partial|partially|hardly|scarcely|barely|(?:no|0|zero)(?!\\s+(?:active|open|firing|alerting|triggered|unresolved|unrecovered)\\b))\\b[^,，;；。.!！?？\\r\\n]{0,120}\\b(?:resolved|recovered|cleared|recovery|ok|normal)\\b`,
    'i',
  );
  const hasNegatedRecovery =
    /(?:不|未|没|无法|难以|并非|非正常|待|无一|零|部分|\b0\s*(?:个|条|项|处|台|实例|服务|场景|告警)?)[^,，;；。.!！?？\r\n]{0,120}(?:恢复|正常)/.test(
      cleanedDecisionSurface,
    ) ||
    hasNegatedQuantifierRecovery(cleanedDecisionSurface, customRecoveredRe) ||
    surfaceNegRe.test(cleanedDecisionSurface) ||
    /\b(?:resolved|recovered|cleared)\s*(?:=|:)\s*(?:false|0|no)\b/i.test(cleanedDecisionSurface);

  let recovered = false;
  if (
    !hasHeaderFiringTag &&
    !hasFiringKeyword &&
    !hasNegatedRecovery &&
    decisionSurface.length > 0
  ) {
    if (customRecoveredRe) {
      recovered = customRecoveredRe.test(decisionSurface);
    } else {
      recovered = /(?:(?<!未|尚未|未能|没有|不)(?:已恢复|恢复正常)|\bRESOLVED\b)/i.test(
        decisionSurface,
      );
    }
  }

  // R30 P1-3: Never substitute card body text for a missing `error` field on a recovery card!
  const error = extractedError || (recovered ? '' : text.slice(0, 120).trim());

  let rate_per_min: number | null = null;
  const rateMatch = text.match(/(?:rate|频率|速率|每分钟)[^\d]{0,8}(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*(?:次)?\s*\/\s*min/i);
  if (rateMatch) {
    const num = Number(rateMatch[1] ?? rateMatch[2]);
    if (Number.isFinite(num)) rate_per_min = num;
  }

  const prefixP0 = socConfig.p0.rule_prefix.some((p) => rule_id.startsWith(p));
  const rateP0 = rate_per_min !== null && rate_per_min >= socConfig.p0.rate_per_min_gte;
  const explicitP0 = /\bP0\b/i.test(text);

  return {
    chat_id: msg.chat_id,
    message_id: msg.message_id,
    rule_id,
    service,
    error,
    recovered,
    is_p0: !recovered && (prefixP0 || rateP0 || explicitP0),
    rate_per_min,
    raw_text: text,
    // R40 P0-09: NEVER invent `Date.now()` when `msg.create_time` is missing (`0`), which would grant
    // an undated historical recovery wall-clock authority to close newer live P0s and poison watermarks!
    received_at: msg.create_time > 0 ? msg.create_time : 0,
  };
}

interface SocCausalRef {
  rule_id: string;
  service: string;
}

interface SocPollCausalState {
  failedFiringsByChat: Map<string, SocCausalRef[]>;
  failedRecoveriesByChat: Map<string, SocCausalRef[]>;
  minOpenGapFloorByChat: Map<string, number>;
  unreadableSocChats: Set<string>;
}

function socCausalRefsOverlap(a: SocCausalRef, b: SocCausalRef): boolean {
  const rA = a.rule_id.trim().toLowerCase();
  const rB = b.rule_id.trim().toLowerCase();
  const sA = a.service.trim().toLowerCase();
  const sB = b.service.trim().toLowerCase();
  const ruleMatches =
    !rA || !rB || rA === 'unknown_rule' || rB === 'unknown_rule' || rA === rB;
  const svcMatches =
    !sA || !sB || sA === 'unknown-service' || sB === 'unknown-service' || sA === sB;
  return ruleMatches && svcMatches;
}

interface DeferredAmbiguousItem {
  event: IncomingReplyEvent;
  onOutcome: (ok: boolean) => void;
}

export class FeishuSensor implements FreshnessProbe {
  private readonly triggers: TriggersConfig;
  private readonly cmd: CommandRunner;
  private readonly ports: FeishuSensorPorts;
  private readonly codex?: CodexRunnerPort;
  private readonly codexCwd: string;
  private selfUserId: string;
  private readonly larkCliBin: string;
  private readonly promptsDir: string;
  private readonly schemasDir: string;
  private readonly now: () => number;

  private readonly vipIds = new Set<string>();
  private readonly pinnedChatIds = new Set<string>();
  private readonly watchedChatIds = new Set<string>();
  private readonly mutedChatIds = new Set<string>();
  private readonly extraAlertChatIds = new Set<string>();
  private knownServiceHints: string[] = [];
  private readonly seenMessages = new BoundedSeenCache(MAX_SEEN_CACHE);
  private lastAtMeSweepAt = 0;

  constructor(opts: FeishuSensorOptions) {
    this.triggers = opts.triggers;
    this.cmd = opts.cmd;
    this.ports = opts.ports;
    this.codex = opts.codex;
    this.codexCwd = opts.codexCwd ?? process.cwd();
    this.selfUserId = (opts.selfUserId ?? '').trim();
    this.larkCliBin = opts.larkCliBin ?? 'lark-cli';
    this.promptsDir = opts.promptsDir ?? join(ENGINE_ROOT, 'prompts');
    this.schemasDir = opts.schemasDir ?? join(ENGINE_ROOT, 'schemas');
    this.now = opts.now ?? (() => Date.now());
  }

  getVipIds(): ReadonlySet<string> {
    return this.vipIds;
  }

  setSelfUserId(openId: string): void {
    const trimmed = openId.trim();
    if (trimmed) {
      this.selfUserId = trimmed;
    }
  }

  getSelfUserId(): string {
    return this.selfUserId;
  }

  setContactTiers(tiers: {
    watchedChats?: Iterable<string>;
    mutedChats?: Iterable<string>;
    alertChats?: Iterable<string>;
    serviceHints?: Iterable<string>;
  }): void {
    if (tiers.watchedChats) {
      this.watchedChatIds.clear();
      for (const id of tiers.watchedChats) {
        if (id.trim()) this.watchedChatIds.add(id.trim());
      }
    }
    if (tiers.mutedChats) {
      this.mutedChatIds.clear();
      for (const id of tiers.mutedChats) {
        if (id.trim()) this.mutedChatIds.add(id.trim());
      }
    }
    if (tiers.alertChats) {
      this.extraAlertChatIds.clear();
      for (const id of tiers.alertChats) {
        if (id.trim()) this.extraAlertChatIds.add(id.trim());
      }
    }
    if (tiers.serviceHints) {
      this.knownServiceHints = [...tiers.serviceHints]
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length >= 3);
    }
  }

  getSeenCacheSize(): number {
    return this.seenMessages.size;
  }

  private isAlreadyProcessed(extId: string): boolean {
    if (this.seenMessages.has(extId)) return true;
    if (this.ports.hasProcessedEvent?.(extId)) {
      this.seenMessages.add(extId);
      return true;
    }
    return false;
  }

  private markProcessed(extId: string): void {
    this.seenMessages.add(extId);
  }

  /**
   * P1-05 / R4-22: Consistently appends configured `--profile <app_profile>` on sensor reads
   * so reads and outbound writes use the exact same Lark identity/profile!
   * Separates provider `diagnostic` from echoed CLI args inside `LarkCliError` so downstream
   * classifiers NEVER match `--page-token` CLI flags against `returned invalid JSON`!
   */
  private async runLarkCli(args: string[]): Promise<unknown> {
    const finalArgs = [...args];
    if (this.triggers.feishu.app_profile && !finalArgs.includes('--profile')) {
      finalArgs.push('--profile', this.triggers.feishu.app_profile);
    }
    const res = await this.cmd.run(this.larkCliBin, finalArgs, { timeoutMs: 25_000 });
    if (res.timedOut) {
      throw new LarkCliError(
        'timeout',
        `lark-cli ${finalArgs.join(' ')} timed out`,
        res.stderr.trim(),
      );
    }
    if (res.code !== 0) {
      const diagnostic = [res.stderr.trim(), res.stdout.trim()].filter(Boolean).join('\n');
      throw new LarkCliError(
        'nonzero_exit',
        `lark-cli ${finalArgs.join(' ')} failed (${res.code}): ${res.stderr.trim()}`,
        diagnostic,
      );
    }
    const parsed = safeJsonParse(res.stdout);
    if (parsed === null && res.stdout.trim().length > 0) {
      throw new LarkCliError(
        'invalid_json',
        `lark-cli ${finalArgs.join(' ')} returned invalid JSON`,
        res.stdout.trim().slice(0, 300),
      );
    }
    return parsed;
  }

  private matchesIgnorePattern(text: string): boolean {
    const trimmed = text.trim();
    for (const pat of this.triggers.feishu.ignore.patterns) {
      try {
        if (new RegExp(pat).test(trimmed)) return true;
      } catch {
        // ignore invalid regex
      }
    }
    return false;
  }

  private getActiveWaitsForChat(chatId: string): WaitRecord[] {
    if (this.ports.listWaitsByChat) {
      return this.ports.listWaitsByChat(chatId);
    }
    const single = this.ports.getWaitByChat(chatId);
    return single ? [single] : [];
  }

  /**
   * P1-06: Match an incoming non-self, non-bot message against ALL active waits in the chat.
   * When multiple waits exist in the same chat, requires an UNAMBIGUOUS respondent/thread/parent match
   * (NEVER blindly consumes the oldest wait on an unrelated message!).
   */
  private selectMatchingWait(msg: FeishuRawMessage, waits: WaitRecord[]): WaitRecord | null {
    if (waits.length === 0) return null;
    if (msg.sender_type === 'bot' || msg.sender_type === 'app') return null;

    const scored: Array<{ wait: WaitRecord; score: number }> = [];

    for (const w of waits) {
      if (msg.message_id === w.after_msg_id) continue;
      if (w.sent_at && msg.create_time > 0 && msg.create_time < w.sent_at) continue;
      if (w.target_user && msg.sender_id && msg.sender_id !== w.target_user) continue;

      let score = 0;

      if (msg.parent_id && msg.parent_id === w.after_msg_id) {
        score += 100;
      }

      if (w.thread_id) {
        const msgThread = msg.thread_id ?? msg.root_id;
        if (msgThread) {
          if (msgThread !== w.thread_id) continue;
          score += 50;
        } else if (msg.parent_id && msg.parent_id !== w.after_msg_id) {
          continue;
        }
      }

      if (w.target_user && msg.sender_id === w.target_user) {
        score += 20;
      }

      scored.push({ wait: w, score });
    }

    if (scored.length === 0) return null;
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (a.wait.sent_at ?? 0) - (b.wait.sent_at ?? 0);
    });

    // P1-06: With >1 active wait in this chat, require an unambiguous positive match (no blind tie-break!)
    if (waits.length > 1) {
      const top = scored[0]!;
      const second = scored[1];
      if (top.score === 0) return null;
      if (second && second.score === top.score) return null;
    }

    return scored[0]!.wait;
  }

  /**
   * Main L0 tick: runs chat-list diff every poll cycle and @me/flag/VIP sweep every at_me_sweep_s.
   */
  async poll(): Promise<{ chatsChecked: number; messagesProcessed: number; triaged: number }> {
    const nowMs = this.now();
    const sweepIntervalMs = this.triggers.feishu.at_me_sweep_s * 1000;
    const sweepDue = nowMs - this.lastAtMeSweepAt >= sweepIntervalMs;

    // R32 P1-3: Refresh VIP feed membership BEFORE `pollChats()` so cold-start VIP chats are recognized on first pass!
    if (sweepDue) {
      await this.refreshVipFeedGroup().catch(() => {});
    }

    // R31 P0-5 & R32 P1-4: Poll chronological chat histories FIRST, while isolating `+chat-list` errors
    // so `@me` search and starred-flag sweeps STILL run even when `+chat-list` fails!
    let chatStats: { chatsChecked: number; messagesProcessed: number; triaged: number } = {
      chatsChecked: 0,
      messagesProcessed: 0,
      triaged: 0,
    };
    let chatPollErr: unknown = null;
    const pollCausalState: SocPollCausalState = {
      failedFiringsByChat: new Map(),
      failedRecoveriesByChat: new Map(),
      minOpenGapFloorByChat: new Map(),
      unreadableSocChats: new Set(),
    };
    try {
      chatStats = await this.pollChats(pollCausalState);
    } catch (err) {
      chatPollErr = err;
    }

    if (sweepDue) {
      this.lastAtMeSweepAt = nowMs;
      const sweepRes = await this.sweepAtMeAndFlags(pollCausalState);
      chatStats = {
        ...chatStats,
        messagesProcessed: chatStats.messagesProcessed + sweepRes.atMeCount + sweepRes.flaggedCount,
      };
    }

    if (chatPollErr && !sweepDue) {
      throw chatPollErr;
    }
    return chatStats;
  }

  /**
   * P0-07, R38 P1-8, R39 P1-10/P1-11 & R40 P1-03: Pages through `+chat-list` with a rotating continuation cursor
   * while keeping Page 1 chats on continuation failure AND still returning configured `triggers.soc.chats`
   * even if Page 1 of `+chat-list` returns HTTP 503!
   */
  private async fetchAllChats(): Promise<{ chats: FeishuChatSummary[]; chatListError: unknown }> {
    const byId = new Map<string, FeishuChatSummary>();
    const chatListCursorKey = 'feishu:chat_list:resume_token';
    const savedResumeToken = (this.ports.getCursor(chatListCursorKey) ?? '').trim() || null;
    let pageToken: string | null = null;
    const seenTokens = new Set<string>();
    let usedSavedResume = false;
    let nextSavedResume = '';
    let chatListError: unknown = null;

    const ingestChatListItems = (chatListRaw: unknown): void => {
      for (const c of extractLarkItems(chatListRaw)) {
        const chatId = String(c.chat_id ?? c.id ?? '').trim();
        if (!chatId) continue;
        const isMuted = Boolean(c.is_muted ?? c.muted);
        if (this.triggers.feishu.ignore.muted && isMuted && !this.triggers.soc.chats.includes(chatId)) {
          continue;
        }
        const rawTime = c.last_message_time ?? c.updated_at ?? c.last_active_time;
        const parsedTime = rawTime !== undefined && rawTime !== null && rawTime !== '' ? toTimestampMs(rawTime) : 0;
        const chatType = String(c.chat_type ?? c.chat_mode ?? 'group').trim() || 'group';
        byId.set(chatId, {
          chat_id: chatId,
          name: typeof c.name === 'string' ? c.name : undefined,
          chat_type: chatType,
          last_message_time: parsedTime > 0 ? parsedTime : null,
          is_muted: isMuted,
        });
      }
    };

    const buildChatListArgs = (pt: string | null): string[] => {
      const args = [
        'im',
        '+chat-list',
        '--types=p2p,group',
        '--sort-type',
        'ByActiveTimeDesc',
      ];
      if (this.triggers.feishu.ignore.muted && this.triggers.soc.chats.length === 0) {
        args.push('--exclude-muted');
      }
      args.push('--json');
      if (pt) args.push('--page-token', pt);
      return args;
    };

    for (let page = 0; page < MAX_CHAT_LIST_PAGES; page++) {
      let chatListRaw: unknown;
      try {
        chatListRaw = await this.runLarkCli(buildChatListArgs(pageToken));
      } catch (cliErr) {
        if (page === 0) {
          if (this.triggers.soc.chats.length === 0) {
            throw cliErr;
          }
          chatListError = cliErr;
          nextSavedResume = savedResumeToken ?? '';
          break;
        }
        const diag =
          cliErr instanceof LarkCliError
            ? cliErr.diagnostic
            : cliErr instanceof Error
              ? cliErr.message
              : String(cliErr);
        if (usedSavedResume && pageToken === savedResumeToken && this.isExplicitPageTokenRejection(diag)) {
          nextSavedResume = '';
        } else {
          nextSavedResume = pageToken ?? savedResumeToken ?? '';
        }
        break;
      }
      if (!isRecognizedLarkListEnvelope(chatListRaw)) {
        if (page === 0) {
          const envErr = new Error('unrecognized_lark_chat_list_envelope');
          if (this.triggers.soc.chats.length === 0) {
            throw envErr;
          }
          chatListError = envErr;
          nextSavedResume = savedResumeToken ?? '';
          break;
        }
        if (usedSavedResume && pageToken === savedResumeToken && this.isExplicitPageTokenRejection('', chatListRaw)) {
          nextSavedResume = '';
        } else {
          nextSavedResume = pageToken ?? savedResumeToken ?? '';
        }
        break;
      }
      ingestChatListItems(chatListRaw);

      const pag = extractLarkPagination(chatListRaw);
      if (pag.invalid || (pag.hasMore && pag.pageToken && seenTokens.has(pag.pageToken))) {
        if (page === 0) {
          const pagErr = new Error('invalid_lark_chat_list_pagination');
          if (this.triggers.soc.chats.length === 0) {
            throw pagErr;
          }
          chatListError = pagErr;
          nextSavedResume = savedResumeToken ?? '';
          break;
        }
        nextSavedResume = pageToken ?? '';
        break;
      }
      if (!pag.hasMore || !pag.pageToken) {
        nextSavedResume = '';
        break;
      }
      if (page === 0 && savedResumeToken && savedResumeToken !== pag.pageToken) {
        usedSavedResume = true;
        seenTokens.add(savedResumeToken);
        pageToken = savedResumeToken;
        continue;
      }
      seenTokens.add(pag.pageToken);
      pageToken = pag.pageToken;
      if (page === MAX_CHAT_LIST_PAGES - 1) {
        nextSavedResume = pag.pageToken;
      }
    }

    if (!chatListError && (savedResumeToken ?? '') !== nextSavedResume) {
      this.ports.setCursor(chatListCursorKey, nextSavedResume, this.now());
    }

    // R38 P1-8, R39 P1-10 & R40 P1-03: Always include configured `triggers.soc.chats` even on empty or 503 `+chat-list`!
    for (const socChatId of this.triggers.soc.chats) {
      const trimmedId = socChatId.trim();
      if (trimmedId && !byId.has(trimmedId)) {
        byId.set(trimmedId, {
          chat_id: trimmedId,
          chat_type: 'group',
          last_message_time: null,
          syntheticSocFallback: true,
        });
      }
    }

    return { chats: [...byId.values()], chatListError };
  }

  /**
   * P0-07 / R4-10: Fetches incremental chat messages across pages:
   * - Skips known boundary IDs individually WITHOUT breaking pagination early (scans through the
   *   ENTIRE boundary timestamp across pages, stopping ONLY at a strictly older timestamp `msgTs < prevCursor.ts`
   *   or verified `has_more === false`!).
   * - Throws on invalid/missing/repeated `page_token` when `has_more === true` so `pollChats` preserves the cursor!
   */
  private isExplicitPageTokenRejection(errMsg: string, rawPayload?: unknown): boolean {
    const authTokenPattern =
      /\b(?:access|refresh|tenant_access|user_access|app_access|bearer|auth)[_ -]?token\b/i;
    const explicitPageTokenErr =
      /(?:invalid|expired|illegal|bad|unknown|malformed|stale|outdated|rejected|unrecognized)[^\n]{0,40}\b(?:page[_ -]?token|pageToken|cursor|pagination[_ -]?token)\b|\b(?:page[_ -]?token|pageToken|cursor|pagination[_ -]?token)\b[^\n]{0,40}(?:invalid|expired|illegal|bad|unknown|malformed|stale|outdated|rejected|unrecognized)|\b(?:invalid|expired|illegal|bad|malformed)\s+token\b/i;
    const matches = (text: string): boolean => {
      if (!text || authTokenPattern.test(text)) return false;
      return explicitPageTokenErr.test(text);
    };
    if (matches(errMsg)) return true;
    if (rawPayload && typeof rawPayload === 'object') {
      const obj = rawPayload as Record<string, unknown>;
      const errObj =
        obj.error && typeof obj.error === 'object' ? (obj.error as Record<string, unknown>) : null;
      const dataObj =
        obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : null;
      const textParts = [
        obj.msg,
        obj.message,
        typeof obj.error === 'string' ? obj.error : undefined,
        errObj?.message,
        errObj?.msg,
        dataObj?.msg,
        dataObj?.message,
      ]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .join(' ');
      if (matches(textParts)) return true;
    }
    return false;
  }

  private async fetchGapAwareIncremental(opts: {
    buildArgs: (pageToken: string | null) => string[];
    fallbackChatId?: string;
    fallbackChatType?: string;
    prevCursor: ChatCursorState | null;
    extraRetryMsgs?: FeishuRawMessage[];
    stopOnlyWhenPurelyOlder?: boolean;
    errorLabel: string;
  }): Promise<{
    items: Array<{
      msg: FeishuRawMessage;
      sources: Set<'head' | 'retry' | number>;
      srcSeq: number;
      pageRank: number;
      newestRank: number;
    }>;
    openGaps: PaginationGap[];
    headFailedAtPage0: boolean;
    headInvalidWithoutToken: boolean;
    headGapToken?: string;
    headGapSeq: number;
    headRankOffset: number;
    headBatchSeq: number;
    nextGapSeq: number;
    gapOutcomes: Array<{
      originalGap: PaginationGap;
      status: 'unvisited' | 'closed' | 'advanced' | 'failed_keep' | 'expired_need_page1';
      nextToken?: string;
      nextRankOffset?: number;
      resetToPage1: boolean;
    }>;
  }> {
    const {
      prevCursor,
      extraRetryMsgs,
      buildArgs,
      fallbackChatId,
      fallbackChatType,
      stopOnlyWhenPurelyOlder,
      errorLabel,
    } = opts;
    const rawGaps: PaginationGap[] = prevCursor?.gaps ? [...prevCursor.gaps] : [];
    // R41 P0-02: Assign deterministic interval provenance `seq` (`smaller` = older history interval!).
    // In `prevCursor.gaps`, index `0` is the newest unshifted head gap and index `N - 1` is older unless
    // explicit `seq` was already persisted!
    let maxExistingSeq = prevCursor?.next_gap_seq ? prevCursor.next_gap_seq - 1 : 0;
    for (const g of rawGaps) {
      if (typeof g.seq === 'number' && g.seq > maxExistingSeq) maxExistingSeq = g.seq;
    }
    for (const m of prevCursor?.retry_msgs ?? []) {
      if (typeof m._src_seq === 'number' && Number.isFinite(m._src_seq) && m._src_seq > maxExistingSeq) {
        maxExistingSeq = m._src_seq;
      }
    }
    const openGaps: PaginationGap[] = rawGaps.map((g, idx) => {
      if (typeof g.seq === 'number' && Number.isFinite(g.seq) && g.seq > 0) {
        return g;
      }
      // Unannotated legacy gaps: earlier index is newer (`rawGaps.length - idx`), while `floor_ts < prevCursor.ts` stays <= unannotated retry_msgs!
      const fallbackSeq = Math.max(1, rawGaps.length - idx);
      if (fallbackSeq > maxExistingSeq) maxExistingSeq = fallbackSeq;
      return { ...g, seq: fallbackSeq };
    });
    const defaultLegacyRetrySeq = maxExistingSeq + 1;
    let nextAllocSeq = defaultLegacyRetrySeq + 1;

    const retryDedup = new Map<string, FeishuRawMessage>();
    for (const m of prevCursor?.retry_msgs ?? []) {
      retryDedup.set(m.message_id, m);
    }
    for (const m of extraRetryMsgs ?? []) {
      if (!retryDedup.has(m.message_id)) {
        retryDedup.set(m.message_id, m);
      }
    }
    const savedRetryMsgs: FeishuRawMessage[] = [...retryDedup.values()];
    const existingGapTokens = new Set<string>(openGaps.map((g) => g.token).filter(Boolean));
    const headAnchor: ChatCursorState = {
      ts: prevCursor?.ts ?? 0,
      msg_id: prevCursor?.msg_id,
      last_ts_ids: prevCursor?.last_ts_ids,
    };

    const appendOrderedPageMessages = (
      pageMsgs: FeishuRawMessage[],
      dest: Array<{ msg: FeishuRawMessage; newestRank: number }>,
      allocRank: () => number,
    ): void => {
      if (pageMsgs.length === 0) return;
      // Detect whether a synthetic test returned the page in strictly ascending order (`first < last`);
      // real Feishu history/search pages are descending newest-first (`first >= last`)!
      const firstTs = pageMsgs[0]!.create_time;
      const lastTs = pageMsgs[pageMsgs.length - 1]!.create_time;
      const isAscendingMockPage = pageMsgs.length > 1 && firstTs > 0 && lastTs > 0 && firstTs < lastTs;
      const newestFirstList = isAscendingMockPage ? [...pageMsgs].reverse() : pageMsgs;
      for (const m of newestFirstList) {
        dest.push({ msg: m, newestRank: allocRank() });
      }
    };

    // Step 1: Head Scan (always starts at Page 1 `null`, paging up to `MAX_CHAT_PAGES` down toward `headAnchor`)
    const headCollected: Array<{ msg: FeishuRawMessage; newestRank: number }> = [];
    let headRankCounter = 0;
    let headPageToken: string | null = null;
    const seenHeadTokens = new Set<string>();
    let headGapToken: string | undefined;
    let headFailedAtPage0 = false;
    let headInvalidWithoutToken = false;

    for (let page = 0; page < MAX_CHAT_PAGES; page++) {
      let raw: unknown;
      try {
        raw = await this.runLarkCli(buildArgs(headPageToken));
      } catch {
        if (page === 0) {
          headFailedAtPage0 = true;
        } else if (headPageToken) {
          headGapToken = headPageToken;
        }
        break;
      }
      if (!isRecognizedLarkListEnvelope(raw)) {
        if (page === 0) {
          headFailedAtPage0 = true;
        } else if (headPageToken) {
          headGapToken = headPageToken;
        }
        break;
      }

      let sawStrictlyOlder = false;
      let sawAtOrAfter = false;
      const pageAccepted: FeishuRawMessage[] = [];
      for (const row of extractLarkItems(raw)) {
        const explicitRowChat = typeof row.chat_id === 'string' ? row.chat_id.trim() : '';
        if (fallbackChatId && explicitRowChat && explicitRowChat !== fallbackChatId) {
          continue;
        }
        const msg = normalizeLarkMessage(row, fallbackChatId, fallbackChatType);
        if (!msg) continue;
        if (headAnchor.ts > 0 && msg.create_time > 0 && msg.create_time < headAnchor.ts) {
          sawStrictlyOlder = true;
          continue;
        }
        if (isAtOrBeforeCursor(msg, headAnchor)) {
          continue;
        }
        sawAtOrAfter = true;
        pageAccepted.push(msg);
      }
      appendOrderedPageMessages(pageAccepted, headCollected, () => headRankCounter++);

      if (sawStrictlyOlder && (!stopOnlyWhenPurelyOlder || !sawAtOrAfter)) {
        headGapToken = undefined;
        break;
      }

      const pag = extractLarkPagination(raw);
      if (pag.invalid || (pag.hasMore && pag.pageToken && seenHeadTokens.has(pag.pageToken))) {
        if (page === 0) {
          headInvalidWithoutToken = true;
        } else if (headPageToken) {
          headGapToken = headPageToken;
        }
        break;
      }
      if (!pag.hasMore || !pag.pageToken) {
        headGapToken = undefined;
        break;
      }
      if (existingGapTokens.has(pag.pageToken)) {
        headGapToken = undefined;
        break;
      }
      seenHeadTokens.add(pag.pageToken);
      headPageToken = pag.pageToken;
      if (page === MAX_CHAT_PAGES - 1) {
        headGapToken = pag.pageToken;
      }
    }

    // Step 2 (R38 P1-7): Fairly split `MAX_CHAT_PAGES` across `openGaps` so a failing or deep first gap
    // NEVER starves an independent second gap!
    let remainingTotalGapBudget = MAX_CHAT_PAGES;
    const gapCollectedByIdx = new Map<number, Array<{ msg: FeishuRawMessage; newestRank: number }>>();
    const gapOutcomes: Array<{
      originalGap: PaginationGap;
      status: 'unvisited' | 'closed' | 'advanced' | 'failed_keep' | 'expired_need_page1';
      nextToken?: string;
      nextRankOffset?: number;
      resetToPage1: boolean;
    }> = [];

    for (let gapIdx = 0; gapIdx < openGaps.length; gapIdx++) {
      const gap = openGaps[gapIdx]!;
      const gItems: Array<{ msg: FeishuRawMessage; newestRank: number }> = [];
      gapCollectedByIdx.set(gapIdx, gItems);
      let gapRankCounter = gap.rank_offset ?? 0;

      if (remainingTotalGapBudget <= 0) {
        gapOutcomes.push({
          originalGap: gap,
          status: 'unvisited',
          nextRankOffset: gapRankCounter,
          resetToPage1: false,
        });
        continue;
      }
      const remainingGapsCount = openGaps.length - gapIdx;
      let thisGapBudget = Math.max(1, Math.ceil(remainingTotalGapBudget / remainingGapsCount));

      const floorAnchor: ChatCursorState = {
        ts: gap.floor_ts,
        last_ts_ids: gap.floor_ids,
        msg_id: gap.floor_ids?.[gap.floor_ids.length - 1],
      };
      let pageToken: string | null = gap.token ? gap.token : null;
      const seenTokens = new Set<string>(pageToken ? [pageToken] : []);
      let resetToPage1 = gap.token === '';
      let gapPage = 0;
      let status: 'unvisited' | 'closed' | 'advanced' | 'failed_keep' | 'expired_need_page1' = 'failed_keep';
      let nextToken: string | undefined;

      while (thisGapBudget > 0 && remainingTotalGapBudget > 0) {
        thisGapBudget--;
        remainingTotalGapBudget--;
        let raw: unknown;
        try {
          raw = await this.runLarkCli(buildArgs(pageToken));
        } catch (cliErr) {
          const canReset = !(
            cliErr instanceof LarkCliError &&
            (cliErr.kind === 'invalid_json' || cliErr.kind === 'timeout')
          );
          const diag =
            cliErr instanceof LarkCliError
              ? cliErr.diagnostic
              : cliErr instanceof Error
                ? cliErr.message
                : String(cliErr);
          if (
            gapPage === 0 &&
            pageToken !== null &&
            !resetToPage1 &&
            canReset &&
            this.isExplicitPageTokenRejection(diag)
          ) {
            pageToken = null;
            seenTokens.clear();
            resetToPage1 = true;
            thisGapBudget++;
            remainingTotalGapBudget++;
            continue;
          }
          if (resetToPage1 && pageToken === null) {
            status = 'expired_need_page1';
          } else if (gapPage > 0 && pageToken !== null) {
            status = 'advanced';
            nextToken = pageToken;
          } else {
            status = 'failed_keep';
          }
          break;
        }

        if (!isRecognizedLarkListEnvelope(raw)) {
          if (
            gapPage === 0 &&
            pageToken !== null &&
            !resetToPage1 &&
            this.isExplicitPageTokenRejection('', raw)
          ) {
            pageToken = null;
            seenTokens.clear();
            resetToPage1 = true;
            thisGapBudget++;
            remainingTotalGapBudget++;
            continue;
          }
          if (resetToPage1 && pageToken === null) {
            status = 'expired_need_page1';
          } else if (gapPage > 0 && pageToken !== null) {
            status = 'advanced';
            nextToken = pageToken;
          } else {
            status = 'failed_keep';
          }
          break;
        }

        let sawStrictlyOlder = false;
        let sawAtOrAfter = false;
        const pageAccepted: FeishuRawMessage[] = [];
        for (const row of extractLarkItems(raw)) {
          const msg = normalizeLarkMessage(row, fallbackChatId, fallbackChatType);
          if (!msg) continue;
          if (floorAnchor.ts > 0 && msg.create_time > 0 && msg.create_time < floorAnchor.ts) {
            sawStrictlyOlder = true;
            continue;
          }
          if (isAtOrBeforeCursor(msg, floorAnchor)) {
            continue;
          }
          sawAtOrAfter = true;
          pageAccepted.push(msg);
        }
        appendOrderedPageMessages(pageAccepted, gItems, () => gapRankCounter++);

        if (sawStrictlyOlder && (!stopOnlyWhenPurelyOlder || !sawAtOrAfter)) {
          status = 'closed';
          break;
        }

        const pag = extractLarkPagination(raw);
        if (pag.invalid || (pag.hasMore && pag.pageToken && seenTokens.has(pag.pageToken))) {
          if (resetToPage1 && gapPage === 0) {
            status = 'expired_need_page1';
          } else if (gapPage > 0 && pageToken !== null) {
            status = 'advanced';
            nextToken = pageToken;
          } else {
            status = 'failed_keep';
          }
          break;
        }
        if (!pag.hasMore || !pag.pageToken) {
          status = 'closed';
          break;
        }
        seenTokens.add(pag.pageToken);
        pageToken = pag.pageToken;
        gapPage++;
        if (thisGapBudget === 0 || remainingTotalGapBudget === 0) {
          status = 'advanced';
          nextToken = pag.pageToken;
          break;
        }
      }

      gapOutcomes.push({
        originalGap: gap,
        status,
        nextToken,
        nextRankOffset: gapRankCounter,
        resetToPage1,
      });
    }

    if ((headFailedAtPage0 || headInvalidWithoutToken) && openGaps.length === 0 && savedRetryMsgs.length === 0) {
      throw new Error(`gap_aware_head_fetch_failed:${errorLabel}`);
    }

    // R38 P0-2, R39 P0-03, R40 P0-02, R41 P0-02 & R42 P0-02: Exact provenance tie-ordering for equal `create_time`:
    //   - Smaller `srcSeq` = OLDER history interval (`openGaps` < `headGapSeq` < `headBatchSeq`) -> runs FIRST!
    //   - Within the same `srcSeq`, larger `pageRank` = appeared LATER on newest-first pages (including resumed
    //     continuation pages via persisted `rank_offset`!) = OLDER message -> runs FIRST!
    const headGapSeq = nextAllocSeq++;
    const headBatchSeq = nextAllocSeq++;
    const byId = new Map<
      string,
      {
        msg: FeishuRawMessage;
        sources: Set<'head' | 'retry' | number>;
        srcSeq: number;
        pageRank: number;
        newestRank: number;
      }
    >();

    for (let i = 0; i < savedRetryMsgs.length; i++) {
      const rm = savedRetryMsgs[i]!;
      const rmSeq =
        typeof rm._src_seq === 'number' && Number.isFinite(rm._src_seq) && rm._src_seq > 0
          ? rm._src_seq
          : defaultLegacyRetrySeq;
      const rmPageRank =
        typeof rm._page_rank === 'number' && Number.isFinite(rm._page_rank)
          ? rm._page_rank
          : savedRetryMsgs.length - 1 - i;
      byId.set(rm.message_id, {
        msg: { ...rm, _src_seq: rmSeq, _page_rank: rmPageRank },
        sources: new Set(['retry']),
        srcSeq: rmSeq,
        pageRank: rmPageRank,
        newestRank: rmPageRank,
      });
    }

    for (const [gIdx, gList] of gapCollectedByIdx) {
      const gSeq = openGaps[gIdx]?.seq ?? Math.max(1, openGaps.length - gIdx);
      for (const { msg, newestRank } of gList) {
        const existing = byId.get(msg.message_id);
        if (!existing) {
          byId.set(msg.message_id, {
            msg: { ...msg, _src_seq: gSeq, _page_rank: newestRank },
            sources: new Set([gIdx]),
            srcSeq: gSeq,
            pageRank: newestRank,
            newestRank,
          });
        } else {
          existing.sources.add(gIdx);
          if (gSeq < existing.srcSeq || (gSeq === existing.srcSeq && newestRank > existing.pageRank)) {
            existing.srcSeq = gSeq;
            existing.pageRank = newestRank;
            existing.msg = { ...existing.msg, _src_seq: gSeq, _page_rank: newestRank };
          }
        }
      }
    }

    for (const { msg, newestRank } of headCollected) {
      const existing = byId.get(msg.message_id);
      if (!existing) {
        byId.set(msg.message_id, {
          msg: { ...msg, _src_seq: headBatchSeq, _page_rank: newestRank },
          sources: new Set(['head']),
          srcSeq: headBatchSeq,
          pageRank: newestRank,
          newestRank,
        });
      } else {
        existing.sources.add('head');
      }
    }

    const items = [...byId.values()].sort((a, b) => {
      if (a.msg.create_time !== b.msg.create_time) {
        return a.msg.create_time - b.msg.create_time;
      }
      if (a.srcSeq !== b.srcSeq) {
        return a.srcSeq - b.srcSeq;
      }
      if (a.pageRank !== b.pageRank) {
        return b.pageRank - a.pageRank;
      }
      return compareMessageTuple(
        { ts: a.msg.create_time, msgId: a.msg.message_id },
        { ts: b.msg.create_time, msgId: b.msg.message_id },
      );
    });
    return {
      items,
      openGaps,
      headFailedAtPage0,
      headInvalidWithoutToken,
      headGapToken,
      headGapSeq,
      headRankOffset: headRankCounter,
      headBatchSeq,
      nextGapSeq: nextAllocSeq,
      gapOutcomes,
    };
  }

  private commitGapAwareCursor(opts: {
    cursorKey: string;
    prevCursor: ChatCursorState | null;
    headFailedAtPage0: boolean;
    headInvalidWithoutToken: boolean;
    headGapToken?: string;
    headGapSeq?: number;
    headRankOffset?: number;
    headBatchSeq?: number;
    nextGapSeq?: number;
    gapOutcomes: Array<{
      originalGap: PaginationGap;
      status: 'unvisited' | 'closed' | 'advanced' | 'failed_keep' | 'expired_need_page1';
      nextToken?: string;
      nextRankOffset?: number;
      resetToPage1: boolean;
    }>;
    entries: Array<{
      msg: FeishuRawMessage;
      sources: Set<'head' | 'retry' | number>;
      status: 'ok' | 'deferred' | 'failed';
    }>;
  }): void {
    const {
      cursorKey,
      prevCursor,
      headFailedAtPage0,
      headInvalidWithoutToken,
      headGapToken,
      headGapSeq,
      headRankOffset,
      headBatchSeq,
      nextGapSeq,
      gapOutcomes,
      entries,
    } = opts;

    const MAX_CURSOR_RETRY_MSGS = 500;
    const retryById = new Map<string, FeishuRawMessage>();
    // Carry forward any `retry` items that failed again
    for (const e of entries) {
      if (e.sources.has('retry') && e.status !== 'ok') {
        retryById.set(e.msg.message_id, e.msg);
      }
    }

    const unvisitedGaps: PaginationGap[] = [];
    const advancedGaps: PaginationGap[] = [];
    const rotatedFailedGaps: PaginationGap[] = [];

    for (let gapIdx = 0; gapIdx < gapOutcomes.length; gapIdx++) {
      const outcome = gapOutcomes[gapIdx]!;
      const failedGapEntries = entries.filter((e) => e.sources.has(gapIdx) && e.status !== 'ok');
      const canParkInRetryMsgs =
        failedGapEntries.length > 0 &&
        retryById.size + failedGapEntries.length <= MAX_CURSOR_RETRY_MSGS;
      const effectiveRankOffset = outcome.nextRankOffset ?? outcome.originalGap.rank_offset;

      if (failedGapEntries.length > 0 && !canParkInRetryMsgs) {
        rotatedFailedGaps.push({
          token: outcome.resetToPage1 ? '' : outcome.originalGap.token,
          floor_ts: outcome.originalGap.floor_ts,
          floor_ids: outcome.originalGap.floor_ids,
          ...(outcome.originalGap.seq !== undefined ? { seq: outcome.originalGap.seq } : {}),
          ...(effectiveRankOffset && effectiveRankOffset > 0 ? { rank_offset: effectiveRankOffset } : {}),
        });
        continue;
      }
      if (canParkInRetryMsgs) {
        for (const fe of failedGapEntries) {
          retryById.set(fe.msg.message_id, fe.msg);
        }
      }

      if (outcome.status === 'closed') {
        continue;
      }
      if (outcome.status === 'unvisited') {
        // R39 P1-09: Serve unvisited gaps FIRST on the next poll so expiring/restarted gaps never starve gap #6+!
        unvisitedGaps.push(outcome.originalGap);
        continue;
      }
      if (outcome.status === 'advanced' && outcome.nextToken !== undefined) {
        advancedGaps.push({
          token: outcome.nextToken,
          floor_ts: outcome.originalGap.floor_ts,
          floor_ids: outcome.originalGap.floor_ids,
          ...(outcome.originalGap.seq !== undefined ? { seq: outcome.originalGap.seq } : {}),
          ...(effectiveRankOffset && effectiveRankOffset > 0 ? { rank_offset: effectiveRankOffset } : {}),
        });
        continue;
      }
      if (outcome.status === 'expired_need_page1') {
        rotatedFailedGaps.push({
          token: '',
          floor_ts: outcome.originalGap.floor_ts,
          floor_ids: outcome.originalGap.floor_ids,
          ...(outcome.originalGap.seq !== undefined ? { seq: outcome.originalGap.seq } : {}),
          ...(effectiveRankOffset && effectiveRankOffset > 0 ? { rank_offset: effectiveRankOffset } : {}),
        });
        continue;
      }
      if (outcome.status === 'failed_keep') {
        // R38 P1-7: Rotate failing gaps behind healthy gaps so healthy history is never starved!
        rotatedFailedGaps.push({
          ...outcome.originalGap,
          ...(effectiveRankOffset && effectiveRankOffset > 0 ? { rank_offset: effectiveRankOffset } : {}),
        });
        continue;
      }
      advancedGaps.push(outcome.originalGap);
    }

    const nextGaps: PaginationGap[] = [...unvisitedGaps, ...advancedGaps, ...rotatedFailedGaps];

    let nextTs = prevCursor?.ts ?? 0;
    let nextMsgId = prevCursor?.msg_id;
    let nextIds = new Set<string>(
      prevCursor?.last_ts_ids ?? (prevCursor?.msg_id ? [prevCursor.msg_id] : []),
    );
    let allocSeq = nextGapSeq ?? prevCursor?.next_gap_seq;

    if (!headFailedAtPage0 && !headInvalidWithoutToken) {
      const headEntries = entries.filter((e) => e.sources.has('head'));
      const failedHeadEntries = headEntries.filter((e) => e.status !== 'ok');

      if (headGapToken !== undefined) {
        // R38 P1-7 & R37 P0-8: When a multi-page head window (`headGapToken` present) has <= 500 failed items
        // (e.g. item `200` or `410` threw), persist those exact failed items in `retry_msgs` AND advance `ts` +
        // push `headGapToken` so `1..50` / `301..350` are reached on the VERY NEXT poll without rescanning 250 items!
        const canParkHeadFailures =
          retryById.size + failedHeadEntries.length <= MAX_CURSOR_RETRY_MSGS;
        if (canParkHeadFailures) {
          for (const fe of failedHeadEntries) {
            retryById.set(fe.msg.message_id, fe.msg);
          }
          const prevAnchorTs = prevCursor?.ts ?? 0;
          const prevAnchorIds = prevCursor?.last_ts_ids ?? (prevCursor?.msg_id ? [prevCursor.msg_id] : []);
          for (const e of headEntries) {
            const msgTs = e.msg.create_time;
            const msgId = e.msg.message_id;
            if (msgTs > nextTs) {
              nextTs = msgTs;
              nextMsgId = msgId;
              nextIds = new Set([msgId]);
            } else if (msgTs === nextTs && !nextIds.has(msgId)) {
              nextIds.add(msgId);
              nextMsgId = msgId;
            }
          }
          // R42 P0-02: `headGapSeq` is strictly smaller (older!) than `headBatchSeq` (assigned to `headCollected`),
          // AND `headRankOffset` records how many newest-first items preceded `headGapToken` on earlier pages!
          const newHeadGapSeq = headGapSeq ?? ((headBatchSeq ?? 3) - 1);
          if (allocSeq === undefined || allocSeq <= Math.max(newHeadGapSeq, headBatchSeq ?? 0)) {
            allocSeq = Math.max(newHeadGapSeq, headBatchSeq ?? 0) + 1;
          }
          nextGaps.unshift({
            token: headGapToken,
            floor_ts: prevAnchorTs,
            floor_ids: prevAnchorIds.length > 0 ? prevAnchorIds.slice(-MAX_BOUNDARY_TS_IDS) : undefined,
            seq: newHeadGapSeq,
            ...(headRankOffset && headRankOffset > 0 ? { rank_offset: headRankOffset } : {}),
          });
        }
      } else {
        // Head Scan reached all the way down to `prevCursor.ts` (zero unread older gap below `headAnchor`!)
        // -> advance strictly across longest contiguous `'ok'` prefix (preserving Round 2 `oc_p2` semantics!).
        for (const e of headEntries) {
          if (e.status !== 'ok') break;
          const msgTs = e.msg.create_time;
          const msgId = e.msg.message_id;
          if (msgTs > nextTs) {
            nextTs = msgTs;
            nextMsgId = msgId;
            nextIds = new Set([msgId]);
          } else if (msgTs === nextTs && !nextIds.has(msgId)) {
            nextIds.add(msgId);
            nextMsgId = msgId;
          }
        }
        if (failedHeadEntries.length === 0 && nextGaps.length === 0 && retryById.size === 0) {
          for (const e of entries) {
            if (e.status !== 'ok') break;
            const msgTs = e.msg.create_time;
            const msgId = e.msg.message_id;
            if (msgTs > nextTs) {
              nextTs = msgTs;
              nextMsgId = msgId;
              nextIds = new Set([msgId]);
            } else if (msgTs === nextTs && !nextIds.has(msgId)) {
              nextIds.add(msgId);
              nextMsgId = msgId;
            }
          }
        }
      }
    }

    const dedupedGaps: PaginationGap[] = [];
    const seenGapKeys = new Set<string>();
    for (const g of nextGaps) {
      const k = `${g.token}|${g.floor_ts}|${(g.floor_ids ?? []).join(',')}`;
      if (seenGapKeys.has(k)) continue;
      seenGapKeys.add(k);
      dedupedGaps.push(g);
    }

    const trimmedIds = [...nextIds].slice(-MAX_BOUNDARY_TS_IDS);
    const nextRetryMsgs = [...retryById.values()];
    const hasPendingProvenance = dedupedGaps.length > 0 || nextRetryMsgs.length > 0;
    const nextState: ChatCursorState = {
      ts: nextTs,
      msg_id: nextMsgId ?? trimmedIds[trimmedIds.length - 1],
      last_ts_ids: trimmedIds.length > 0 ? trimmedIds : undefined,
      ...(dedupedGaps.length > 0 ? { gaps: dedupedGaps } : {}),
      ...(nextRetryMsgs.length > 0 ? { retry_msgs: nextRetryMsgs } : {}),
      ...(hasPendingProvenance && allocSeq !== undefined ? { next_gap_seq: allocSeq } : {}),
    };
    const nextSerialized = formatChatCursor(nextState);
    if (!prevCursor) {
      if (nextTs > 0 || dedupedGaps.length > 0 || trimmedIds.length > 0 || nextRetryMsgs.length > 0) {
        this.ports.setCursor(cursorKey, nextSerialized, this.now());
      }
      return;
    }
    if (nextSerialized !== formatChatCursor(prevCursor)) {
      this.ports.setCursor(cursorKey, nextSerialized, this.now());
    }
  }

  private readSocPendingMsgs(chatId: string): FeishuRawMessage[] {
    const raw = this.ports.getCursor(`feishu:soc_pending:${chatId}`);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (m): m is FeishuRawMessage =>
          Boolean(m && typeof m === 'object' && typeof (m as FeishuRawMessage).message_id === 'string'),
      );
    } catch {
      return [];
    }
  }

  private writeSocPendingMsgs(chatId: string, msgs: FeishuRawMessage[]): void {
    const prev = this.ports.getCursor(`feishu:soc_pending:${chatId}`) ?? '';
    const next = msgs.length > 0 ? JSON.stringify(msgs.slice(-500)) : '';
    if (prev !== next) {
      this.ports.setCursor(`feishu:soc_pending:${chatId}`, next, this.now());
    }
  }

  /**
   * P0-07 / R3-11 / R37..R40: Pages all chats with gap-interval cursors (`gaps` + `retry_msgs`),
   * enforces rule/service-scoped SOC causal ordering across unread gaps, short-page retries, and `@me` sweeps,
   * and advances cursors strictly over durable state!
   */
  async pollChats(causalState?: SocPollCausalState): Promise<{ chatsChecked: number; messagesProcessed: number; triaged: number }> {
    const { chats, chatListError } = await this.fetchAllChats();

    let chatsChecked = 0;
    let messagesProcessed = 0;
    const ambiguousBatch: DeferredAmbiguousItem[] = [];

    interface ChatCommitTracker {
      chatId: string;
      chatType?: FeishuChatSummary['chat_type'];
      isSocChat: boolean;
      cursorKey: string;
      prevCursor: ChatCursorState | null;
      headFailedAtPage0: boolean;
      headInvalidWithoutToken: boolean;
      headGapToken?: string;
      headGapSeq?: number;
      headRankOffset?: number;
      headBatchSeq?: number;
      nextGapSeq?: number;
      gapOutcomes: Awaited<ReturnType<FeishuSensor['fetchGapAwareIncremental']>>['gapOutcomes'];
      fetchedItems: Awaited<ReturnType<FeishuSensor['fetchGapAwareIncremental']>>['items'];
      minOpenGapFloor: number;
      entries: Array<{
        msg: FeishuRawMessage;
        sources: Set<'head' | 'retry' | number>;
        status: 'ok' | 'deferred' | 'failed';
      }>;
    }
    const trackers: ChatCommitTracker[] = [];
    let globalSocMinOpenGapFloor = Infinity;
    let hasUnreadableSocChat = false;

    // Phase 1 (R41 P0-01): Fetch ALL chats FIRST so multi-chat SOC alerts (`R@300` in chat 1 vs `B@200` in chat 2,
    // or page-1 503 / open gap in chat 2!) establish global causal order & barriers BEFORE any SOC recovery runs!
    for (const chat of chats) {
      const isSocChat = this.triggers.soc.chats.includes(chat.chat_id);
      const cursorKey = `feishu:chat:${chat.chat_id}`;
      const prevCursor = parseChatCursor(this.ports.getCursor(cursorKey));
      const socPendingMsgs = isSocChat
        ? this.readSocPendingMsgs(chat.chat_id).filter((m) => !this.isAlreadyProcessed(m.message_id))
        : [];

      // Skip ONLY if we have a completed cursor (zero pending pagination gaps & zero retry_msgs) AND chat reports a strictly older timestamp!
      if (
        prevCursor &&
        (!prevCursor.gaps || prevCursor.gaps.length === 0) &&
        (!prevCursor.retry_msgs || prevCursor.retry_msgs.length === 0) &&
        socPendingMsgs.length === 0 &&
        chat.last_message_time !== null &&
        chat.last_message_time < prevCursor.ts
      ) {
        continue;
      }

      if (!chat.syntheticSocFallback) {
        chatsChecked++;
      }
      let fetched: Awaited<ReturnType<FeishuSensor['fetchGapAwareIncremental']>>;
      try {
        fetched = await this.fetchGapAwareIncremental({
          buildArgs: (pt) => {
            const args = ['im', '+chat-messages-list', '--chat-id', chat.chat_id, '--json'];
            if (pt) args.push('--page-token', pt);
            return args;
          },
          fallbackChatId: chat.chat_id,
          fallbackChatType: chat.chat_type,
          prevCursor,
          extraRetryMsgs: socPendingMsgs,
          errorLabel: chat.chat_id,
        });
      } catch {
        // R40 P0-01 & R41 P0-01: First-page history failure on ANY SOC chat records a global SOC unread barrier!
        if (isSocChat) {
          hasUnreadableSocChat = true;
          globalSocMinOpenGapFloor = 0;
          causalState?.unreadableSocChats.add(chat.chat_id);
          causalState?.minOpenGapFloorByChat.set(chat.chat_id, 0);
          this.ports.setCursor(`feishu:soc_hist_err:${chat.chat_id}`, '1', this.now());
        }
        continue;
      }
      if (chat.syntheticSocFallback && fetched.items.length > 0) {
        chatsChecked++;
      }

      let minOpenGapFloor = Infinity;
      if (fetched.headFailedAtPage0 || fetched.headInvalidWithoutToken) {
        minOpenGapFloor = 0;
      } else {
        if (fetched.headGapToken !== undefined) {
          minOpenGapFloor = Math.min(minOpenGapFloor, prevCursor?.ts ?? 0);
        }
        for (const go of fetched.gapOutcomes) {
          if (go.status !== 'closed') {
            minOpenGapFloor = Math.min(minOpenGapFloor, go.originalGap.floor_ts);
          }
        }
      }

      if (isSocChat) {
        if (fetched.headFailedAtPage0 || fetched.headInvalidWithoutToken) {
          hasUnreadableSocChat = true;
          globalSocMinOpenGapFloor = 0;
          causalState?.unreadableSocChats.add(chat.chat_id);
          this.ports.setCursor(`feishu:soc_hist_err:${chat.chat_id}`, '1', this.now());
        } else if (this.ports.getCursor(`feishu:soc_hist_err:${chat.chat_id}`)) {
          this.ports.setCursor(`feishu:soc_hist_err:${chat.chat_id}`, '', this.now());
        }
        if (minOpenGapFloor !== Infinity) {
          globalSocMinOpenGapFloor = Math.min(globalSocMinOpenGapFloor, minOpenGapFloor);
          causalState?.minOpenGapFloorByChat.set(chat.chat_id, minOpenGapFloor);
        }
      }

      trackers.push({
        chatId: chat.chat_id,
        chatType: chat.chat_type,
        isSocChat,
        cursorKey,
        prevCursor,
        headFailedAtPage0: fetched.headFailedAtPage0,
        headInvalidWithoutToken: fetched.headInvalidWithoutToken,
        headGapToken: fetched.headGapToken,
        headGapSeq: fetched.headGapSeq,
        headRankOffset: fetched.headRankOffset,
        headBatchSeq: fetched.headBatchSeq,
        nextGapSeq: fetched.nextGapSeq,
        gapOutcomes: fetched.gapOutcomes,
        fetchedItems: fetched.items,
        minOpenGapFloor,
        entries: [],
      });
    }

    // Phase 2a: Dispatch non-SOC chats in normal chat order
    for (const tracker of trackers) {
      if (tracker.isSocChat) continue;
      for (const { msg, sources } of tracker.fetchedItems) {
        if (!msg.chat_type && tracker.chatType) {
          msg.chat_type = tracker.chatType;
        }
        const entry: {
          msg: FeishuRawMessage;
          sources: Set<'head' | 'retry' | number>;
          status: 'ok' | 'deferred' | 'failed';
        } = {
          msg,
          sources,
          status: 'ok',
        };
        tracker.entries.push(entry);
        const pendingBefore = ambiguousBatch.length;
        try {
          const processed = await this.processMessage(msg, ambiguousBatch, (ok) => {
            entry.status = ok ? 'ok' : 'failed';
          });
          if (processed) messagesProcessed++;
          if (ambiguousBatch.length > pendingBefore) {
            entry.status = 'deferred';
          }
        } catch {
          entry.status = 'failed';
        }
      }
    }

    // Phase 2b (R41 P0-01): Merge & dispatch ALL configured SOC chats in ONE global causal timeline!
    const globalSocFailedFirings: SocCausalRef[] = [];
    const globalSocFailedRecoveries: SocCausalRef[] = [];
    if (causalState) {
      for (const list of causalState.failedFiringsByChat.values()) {
        globalSocFailedFirings.push(...list);
      }
      for (const list of causalState.failedRecoveriesByChat.values()) {
        globalSocFailedRecoveries.push(...list);
      }
    }
    const pushSocFailedFiring = (chatId: string, ref: SocCausalRef): void => {
      globalSocFailedFirings.push(ref);
      const list = causalState?.failedFiringsByChat.get(chatId) ?? [];
      list.push(ref);
      causalState?.failedFiringsByChat.set(chatId, list);
    };
    const pushSocFailedRecovery = (chatId: string, ref: SocCausalRef): void => {
      globalSocFailedRecoveries.push(ref);
      const list = causalState?.failedRecoveriesByChat.get(chatId) ?? [];
      list.push(ref);
      causalState?.failedRecoveriesByChat.set(chatId, list);
    };

    const mergedSocWork: Array<{
      tracker: ChatCommitTracker;
      item: ChatCommitTracker['fetchedItems'][number];
      entry: ChatCommitTracker['entries'][number];
    }> = [];
    for (const tracker of trackers) {
      if (!tracker.isSocChat) continue;
      for (const item of tracker.fetchedItems) {
        if (!item.msg.chat_type && tracker.chatType) {
          item.msg.chat_type = tracker.chatType;
        }
        const entry: ChatCommitTracker['entries'][number] = {
          msg: item.msg,
          sources: item.sources,
          status: 'ok',
        };
        tracker.entries.push(entry);
        mergedSocWork.push({ tracker, item, entry });
      }
    }
    mergedSocWork.sort((a, b) => {
      if (a.item.msg.create_time !== b.item.msg.create_time) {
        return a.item.msg.create_time - b.item.msg.create_time;
      }
      if (a.item.srcSeq !== b.item.srcSeq) {
        return a.item.srcSeq - b.item.srcSeq;
      }
      if (a.item.pageRank !== b.item.pageRank) {
        return b.item.pageRank - a.item.pageRank;
      }
      return compareMessageTuple(
        { ts: a.item.msg.create_time, msgId: a.item.msg.message_id },
        { ts: b.item.msg.create_time, msgId: b.item.msg.message_id },
      );
    });

    for (const { tracker, entry } of mergedSocWork) {
      const msg = entry.msg;
      let parsedSocForGuard: ParsedSocAlert | null = null;
      if (!this.isAlreadyProcessed(msg.message_id)) {
        parsedSocForGuard = parseSocAlertMessage(msg, this.triggers.soc);
        const myRef: SocCausalRef = {
          rule_id: parsedSocForGuard.rule_id,
          service: parsedSocForGuard.service,
        };
        const hasMatchingFailedFiring = globalSocFailedFirings.some((f) => socCausalRefsOverlap(f, myRef));
        const hasMatchingFailedRecovery = globalSocFailedRecoveries.some((r) => socCausalRefsOverlap(r, myRef));
        if (parsedSocForGuard.recovered) {
          const hasOlderUnreadGap =
            hasUnreadableSocChat ||
            (globalSocMinOpenGapFloor !== Infinity &&
              (msg.create_time <= 0 || globalSocMinOpenGapFloor <= msg.create_time));
          // R42 P0-01: Hold back ANY recovery while a SOC chat is unreadable (`hasUnreadableSocChat`), AND hold back
          // error-less OR multiline-stack recoveries across ANY older unread gap so a missing stacked firing never
          // falls through onto an independent frameless P0!
          const isAmbiguousWithOpenGap =
            hasOlderUnreadGap &&
            (!parsedSocForGuard.error.trim() || parsedSocForGuard.error.includes('\n'));
          if (
            hasUnreadableSocChat ||
            hasMatchingFailedFiring ||
            hasMatchingFailedRecovery ||
            isAmbiguousWithOpenGap
          ) {
            entry.status = 'failed';
            pushSocFailedRecovery(tracker.chatId, myRef);
            continue;
          }
        } else if (hasMatchingFailedRecovery) {
          entry.status = 'failed';
          pushSocFailedFiring(tracker.chatId, myRef);
          continue;
        }
      }

      const pendingBefore = ambiguousBatch.length;
      try {
        const processed = await this.processMessage(msg, ambiguousBatch, (ok) => {
          entry.status = ok ? 'ok' : 'failed';
        });
        if (processed) messagesProcessed++;
        if (ambiguousBatch.length > pendingBefore) {
          entry.status = 'deferred';
        }
      } catch {
        entry.status = 'failed';
        if (parsedSocForGuard) {
          const myRef: SocCausalRef = {
            rule_id: parsedSocForGuard.rule_id,
            service: parsedSocForGuard.service,
          };
          if (parsedSocForGuard.recovered) {
            pushSocFailedRecovery(tracker.chatId, myRef);
          } else {
            pushSocFailedFiring(tracker.chatId, myRef);
          }
        }
      }
    }

    // Flush batched L1 triage BEFORE committing cursors!
    const triaged = await this.flushAmbiguousBatch(ambiguousBatch);

    for (const tracker of trackers) {
      this.commitGapAwareCursor(tracker);
      if (tracker.isSocChat) {
        const failedSocMsgs = tracker.entries
          .filter((e) => e.status !== 'ok' && !this.isAlreadyProcessed(e.msg.message_id))
          .map((e) => e.msg);
        this.writeSocPendingMsgs(tracker.chatId, failedSocMsgs);
      }
    }

    if (chatListError && messagesProcessed === 0) {
      throw chatListError;
    }

    return { chatsChecked, messagesProcessed, triaged };
  }

  /**
   * L0 120s sweep: @me search + starred/flagged handoff + VIP feed group refresh.
   */
  async sweepAtMeAndFlags(causalState?: SocPollCausalState): Promise<{ atMeCount: number; flaggedCount: number }> {
    await this.refreshVipFeedGroup().catch(() => {});

    const ambiguousBatch: DeferredAmbiguousItem[] = [];
    let atMeCount = 0;
    let flaggedCount = 0;

    const atMeCursorKey = 'feishu:at_me:last_time';
    const prevAtMeCursor = parseChatCursor(this.ports.getCursor(atMeCursorKey));
    const atMeEntries: Array<{
      msg: FeishuRawMessage;
      sources: Set<'head' | 'retry' | number>;
      status: 'ok' | 'deferred' | 'failed';
    }> = [];
    let atMeFetched: Awaited<ReturnType<FeishuSensor['fetchGapAwareIncremental']>> | null = null;

    try {
      atMeFetched = await this.fetchGapAwareIncremental({
        buildArgs: (pt) => {
          const args = ['im', '+messages-search', '--is-at-me', '--json'];
          if (pt) args.push('--page-token', pt);
          return args;
        },
        prevCursor: prevAtMeCursor,
        stopOnlyWhenPurelyOlder: true,
        errorLabel: 'at_me_search',
      });

      const failedFiringsByChat = new Map<string, SocCausalRef[]>();
      const failedRecoveriesByChat = new Map<string, SocCausalRef[]>();
      if (causalState) {
        for (const [k, v] of causalState.failedFiringsByChat) failedFiringsByChat.set(k, [...v]);
        for (const [k, v] of causalState.failedRecoveriesByChat) failedRecoveriesByChat.set(k, [...v]);
      }
      const unreadableSocChats = new Set<string>(causalState?.unreadableSocChats ?? []);
      const minOpenGapFloorByChat = new Map<string, number>(causalState?.minOpenGapFloorByChat ?? []);
      let atMeMinOpenGapFloor = Infinity;
      if (atMeFetched.headFailedAtPage0 || atMeFetched.headInvalidWithoutToken) {
        atMeMinOpenGapFloor = 0;
      } else {
        if (atMeFetched.headGapToken !== undefined) {
          atMeMinOpenGapFloor = Math.min(atMeMinOpenGapFloor, prevAtMeCursor?.ts ?? 0);
        }
        for (const go of atMeFetched.gapOutcomes) {
          if (go.status !== 'closed') {
            atMeMinOpenGapFloor = Math.min(atMeMinOpenGapFloor, go.originalGap.floor_ts);
          }
        }
      }

      for (const { msg, sources } of atMeFetched.items) {
        msg.is_at_me = true;
        const entry: {
          msg: FeishuRawMessage;
          sources: Set<'head' | 'retry' | number>;
          status: 'ok' | 'deferred' | 'failed';
        } = {
          msg,
          sources,
          status: 'ok',
        };
        atMeEntries.push(entry);

        const isSocChat = this.triggers.soc.chats.includes(msg.chat_id);
        let parsedSocForGuard: ParsedSocAlert | null = null;
        if (isSocChat && !this.isAlreadyProcessed(msg.message_id)) {
          parsedSocForGuard = parseSocAlertMessage(msg, this.triggers.soc);
          const myRef: SocCausalRef = {
            rule_id: parsedSocForGuard.rule_id,
            service: parsedSocForGuard.service,
          };
          // R41 P0-01: Aggregate unread/error/pending barriers across ALL configured SOC chats so `@me`
          // NEVER applies an error-less recovery in chat 1 while chat 2 has an unreadable gap or pending `B@200`!
          const allSocChats = new Set<string>([...this.triggers.soc.chats, msg.chat_id]);
          const allSocFirings: SocCausalRef[] = [];
          const allSocRecoveries: SocCausalRef[] = [];
          let globalGapFloor = atMeMinOpenGapFloor;
          let anySocUnreadable = false;

          for (const socChatId of allSocChats) {
            if (
              unreadableSocChats.has(socChatId) ||
              this.ports.getCursor(`feishu:soc_hist_err:${socChatId}`) === '1'
            ) {
              unreadableSocChats.add(socChatId);
              anySocUnreadable = true;
              globalGapFloor = 0;
            }
            const persistedChatCur = parseChatCursor(this.ports.getCursor(`feishu:chat:${socChatId}`));
            if (persistedChatCur?.gaps && persistedChatCur.gaps.length > 0) {
              const curMin = minOpenGapFloorByChat.get(socChatId) ?? Infinity;
              const gapMin = Math.min(...persistedChatCur.gaps.map((g) => g.floor_ts));
              minOpenGapFloorByChat.set(socChatId, Math.min(curMin, gapMin));
            }
            globalGapFloor = Math.min(globalGapFloor, minOpenGapFloorByChat.get(socChatId) ?? Infinity);
            allSocFirings.push(...(failedFiringsByChat.get(socChatId) ?? []));
            allSocRecoveries.push(...(failedRecoveriesByChat.get(socChatId) ?? []));

            const extraPending = [
              ...(persistedChatCur?.retry_msgs ?? []),
              ...this.readSocPendingMsgs(socChatId),
            ];
            for (const rm of extraPending) {
              if (this.isAlreadyProcessed(rm.message_id)) continue;
              const pRm = parseSocAlertMessage(rm, this.triggers.soc);
              const rRef: SocCausalRef = { rule_id: pRm.rule_id, service: pRm.service };
              if (pRm.recovered) {
                allSocRecoveries.push(rRef);
              } else {
                allSocFirings.push(rRef);
              }
            }
          }

          const hasMatchingFailedFiring = allSocFirings.some((f) => socCausalRefsOverlap(f, myRef));
          const hasMatchingFailedRecovery = allSocRecoveries.some((r) => socCausalRefsOverlap(r, myRef));
          if (parsedSocForGuard.recovered) {
            const hasOlderUnreadGap =
              anySocUnreadable ||
              (globalGapFloor !== Infinity && (msg.create_time <= 0 || globalGapFloor <= msg.create_time));
            const isAmbiguousWithOpenGap =
              hasOlderUnreadGap &&
              (!parsedSocForGuard.error.trim() || parsedSocForGuard.error.includes('\n'));
            if (
              anySocUnreadable ||
              hasMatchingFailedFiring ||
              hasMatchingFailedRecovery ||
              isAmbiguousWithOpenGap
            ) {
              entry.status = 'failed';
              const chatRecoveries = failedRecoveriesByChat.get(msg.chat_id) ?? [];
              chatRecoveries.push(myRef);
              failedRecoveriesByChat.set(msg.chat_id, chatRecoveries);
              continue;
            }
          } else if (hasMatchingFailedRecovery) {
            entry.status = 'failed';
            const chatFirings = failedFiringsByChat.get(msg.chat_id) ?? [];
            chatFirings.push(myRef);
            failedFiringsByChat.set(msg.chat_id, chatFirings);
            continue;
          }
        }

        const pendingBefore = ambiguousBatch.length;
        try {
          if (
            await this.processMessage(msg, ambiguousBatch, (ok) => {
              entry.status = ok ? 'ok' : 'failed';
            })
          ) {
            atMeCount++;
          }
          if (ambiguousBatch.length > pendingBefore) {
            entry.status = 'deferred';
          }
        } catch {
          entry.status = 'failed';
          if (parsedSocForGuard) {
            const myRef: SocCausalRef = {
              rule_id: parsedSocForGuard.rule_id,
              service: parsedSocForGuard.service,
            };
            if (parsedSocForGuard.recovered) {
              const list = failedRecoveriesByChat.get(msg.chat_id) ?? [];
              list.push(myRef);
              failedRecoveriesByChat.set(msg.chat_id, list);
            } else {
              const list = failedFiringsByChat.get(msg.chat_id) ?? [];
              list.push(myRef);
              failedFiringsByChat.set(msg.chat_id, list);
            }
          }
        }
      }
    } catch {
      // tolerate transient search errors
    }

    if (this.triggers.feishu.star_to_handoff) {
      // R4-22: Decode real `data.flag_items[]` (embedded `entry.message` + `data.messages[]` match,
      // ignoring `delete_flag_items[]`), persist pagination continuation (`feishu:flags_page_token`)
      // across 20-page-capped sweeps, reset & rescan from page 1 if a saved continuation token is
      // rejected as invalid/expired, deduplicate strictly by durable `star:<message_id>` key, and
      // NEVER suppress older newly-starred messages by message creation time!
      // R4-22: Strict allow-list for resetting `feishu:flags_page_token`!
      // ONLY reset on an EXPLICIT pagination-token/cursor rejection (never on HTTP 500/502/503/504/429,
      // auth/access_token expiry, generic CLI/server errors, or unknown errors)!
      const AUTH_TOKEN_PATTERN =
        /\b(?:access|refresh|tenant_access|user_access|app_access|bearer|auth)[_ -]?token\b/i;
      const EXPLICIT_PAGE_TOKEN_REJECTION =
        /(?:invalid|expired|illegal|bad|unknown|malformed|stale|outdated|rejected|unrecognized)[^\n]{0,40}\b(?:page[_ -]?token|pageToken|cursor|pagination[_ -]?token)\b|\b(?:page[_ -]?token|pageToken|cursor|pagination[_ -]?token)\b[^\n]{0,40}(?:invalid|expired|illegal|bad|unknown|malformed|stale|outdated|rejected|unrecognized)/i;
      const GENERIC_INVALID_TOKEN =
        /\b(?:invalid|expired|illegal|bad|malformed)\s+token\b/i;
      const matchesExplicitPageTokenError = (text: string): boolean => {
        if (!text || AUTH_TOKEN_PATTERN.test(text)) return false;
        return EXPLICIT_PAGE_TOKEN_REJECTION.test(text) || GENERIC_INVALID_TOKEN.test(text);
      };
      const isDefinitiveTokenRejection = (errMsg: string, rawPayload?: unknown): boolean => {
        if (matchesExplicitPageTokenError(errMsg)) {
          return true;
        }
        if (rawPayload && typeof rawPayload === 'object') {
          const obj = rawPayload as Record<string, unknown>;
          const errObj =
            obj.error && typeof obj.error === 'object'
              ? (obj.error as Record<string, unknown>)
              : null;
          const dataObj =
            obj.data && typeof obj.data === 'object'
              ? (obj.data as Record<string, unknown>)
              : null;
          const textParts = [
            obj.msg,
            obj.message,
            typeof obj.error === 'string' ? obj.error : undefined,
            errObj?.message,
            errObj?.msg,
            dataObj?.msg,
            dataObj?.message,
          ]
            .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            .join(' ');
          if (matchesExplicitPageTokenError(textParts)) {
            return true;
          }
        }
        return false;
      };

      try {
        const flagPageTokenCursorKey = 'feishu:flags_page_token';
        let savedPageToken = (this.ports.getCursor(flagPageTokenCursorKey) ?? '').trim();
        let allPagesSucceeded = true;
        let reachedExhaustion = false;
        let nextResumePageToken: string | null = null;

        const collectedFlags: Array<{ msg: FeishuRawMessage; eventTs: number }> = [];
        let pageToken: string | null = savedPageToken || null;
        const seenTokens = new Set<string>(pageToken ? [pageToken] : []);
        let resetAndRetriedFromPage1 = false;

        for (let page = 0; page < MAX_CHAT_LIST_PAGES; page++) {
          const args = ['im', '+flag-list', '--json'];
          if (pageToken) {
            args.push('--page-token', pageToken);
          }
          let flagRaw: unknown;
          try {
            flagRaw = await this.runLarkCli(args);
          } catch (cliErr) {
            // R4-22: NEVER treat `invalid_json` (e.g. HTML 502 error page) or `timeout` as a
            // pagination-token rejection, and classify strictly against provider `diagnostic`
            // (NEVER against echoed CLI args like `--page-token p21`!).
            const canResetForToken = !(
              cliErr instanceof LarkCliError &&
              (cliErr.kind === 'invalid_json' || cliErr.kind === 'timeout')
            );
            const providerDiagnostic =
              cliErr instanceof LarkCliError
                ? cliErr.diagnostic
                : cliErr instanceof Error
                  ? cliErr.message
                  : String(cliErr);
            if (
              page === 0 &&
              savedPageToken &&
              !resetAndRetriedFromPage1 &&
              canResetForToken &&
              isDefinitiveTokenRejection(providerDiagnostic)
            ) {
              // R4-22: Saved continuation token was rejected -> reset cursor and rescan from page 1!
              this.ports.setCursor(flagPageTokenCursorKey, '', this.now());
              savedPageToken = '';
              pageToken = null;
              seenTokens.clear();
              resetAndRetriedFromPage1 = true;
              page = -1;
              continue;
            }
            allPagesSucceeded = false;
            break;
          }
          if (!isRecognizedLarkListEnvelope(flagRaw)) {
            if (
              page === 0 &&
              savedPageToken &&
              !resetAndRetriedFromPage1 &&
              isDefinitiveTokenRejection('', flagRaw)
            ) {
              // R4-22: Saved continuation token returned non-zero/error envelope -> reset & rescan from page 1!
              this.ports.setCursor(flagPageTokenCursorKey, '', this.now());
              savedPageToken = '';
              pageToken = null;
              seenTokens.clear();
              resetAndRetriedFromPage1 = true;
              page = -1;
              continue;
            }
            allPagesSucceeded = false;
            break;
          }
          for (const { rawMsg, eventTs } of extractActiveFlagRecords(flagRaw)) {
            const msg = normalizeLarkMessage(rawMsg);
            if (!msg) continue;
            collectedFlags.push({ msg, eventTs });
          }
          const pag = extractLarkPagination(flagRaw);
          if (pag.invalid || (pag.hasMore && pag.pageToken && seenTokens.has(pag.pageToken))) {
            // R4-22: The provider accepted `savedPageToken` and returned a recognized envelope;
            // only the *next*-page pagination metadata is malformed or cyclic -> preserve saved cursor!
            allPagesSucceeded = false;
            break;
          }
          if (!pag.hasMore || !pag.pageToken) {
            reachedExhaustion = true;
            nextResumePageToken = null;
            break;
          }
          seenTokens.add(pag.pageToken);
          pageToken = pag.pageToken;
          if (page === MAX_CHAT_LIST_PAGES - 1) {
            nextResumePageToken = pag.pageToken;
          }
        }

        const dedupedByMsgId = new Map<string, { msg: FeishuRawMessage; eventTs: number }>();
        for (const item of collectedFlags) {
          if (!dedupedByMsgId.has(item.msg.message_id)) {
            dedupedByMsgId.set(item.msg.message_id, item);
          }
        }

        const orderedFlags = [...dedupedByMsgId.values()].sort((a, b) =>
          compareMessageTuple(
            { ts: a.eventTs || a.msg.create_time, msgId: a.msg.message_id },
            { ts: b.eventTs || b.msg.create_time, msgId: b.msg.message_id },
          ),
        );

        let allHandled = true;
        for (const { msg } of orderedFlags) {
          msg.is_starred = true;
          const starKey = `star:${msg.message_id}`;
          if (this.isAlreadyProcessed(starKey)) continue;

          const ev = this.toReplyEvent(msg, 'decision', 1);
          try {
            if (this.ports.onStarHandoff) {
              await this.ports.onStarHandoff(ev);
            } else {
              await this.ports.onReplyMessage(ev);
            }
            this.markProcessed(starKey);
            flaggedCount++;
          } catch {
            allHandled = false;
            break;
          }
        }
        if (allPagesSucceeded && allHandled) {
          if (reachedExhaustion && savedPageToken) {
            this.ports.setCursor(flagPageTokenCursorKey, '', this.now());
          } else if (nextResumePageToken) {
            this.ports.setCursor(flagPageTokenCursorKey, nextResumePageToken, this.now());
          }
        }
      } catch {
        // tolerate transient flag-list errors
      }
    }

    await this.flushAmbiguousBatch(ambiguousBatch);

    // R33 P1-5, P1-6, R34 P1-3 & R37 P0-7..P0-9/P1-4..P1-5: Commit `feishu:at_me:last_time` ONLY AFTER `flushAmbiguousBatch`
    // using gap-interval cursor semantics!
    if (atMeFetched) {
      this.commitGapAwareCursor({
        cursorKey: atMeCursorKey,
        prevCursor: prevAtMeCursor,
        headFailedAtPage0: atMeFetched.headFailedAtPage0,
        headInvalidWithoutToken: atMeFetched.headInvalidWithoutToken,
        headGapToken: atMeFetched.headGapToken,
        gapOutcomes: atMeFetched.gapOutcomes,
        entries: atMeEntries,
      });
    }

    return { atMeCount, flaggedCount };
  }

  /**
   * P1-05: Uses verified `--feed-group-id` flag and reads `feed_id` (plus fallback IDs) from items.
   */
  async refreshVipFeedGroup(): Promise<void> {
    // Refresh pinned shortcuts (`+feed-shortcut-list`) into Tier 1 active perception
    try {
      const pinnedRaw = await this.runLarkCli(['im', '+feed-shortcut-list', '--as', 'user', '--json']);
      this.pinnedChatIds.clear();
      for (const item of extractLarkItems(pinnedRaw)) {
        const detail = (item.detail as Record<string, unknown> | undefined) ?? {};
        const cid = String(item.feed_card_id ?? item.chat_id ?? detail.chat_id ?? '').trim();
        if (/^oc_/.test(cid)) this.pinnedChatIds.add(cid);
      }
    } catch {
      // optional best-effort
    }

    const targetName = this.triggers.feishu.vip_feed_group;
    if (!targetName) return;

    const groupsRaw = await this.runLarkCli(['im', '+feed-group-list', '--json']);
    const groups = extractLarkItems(groupsRaw);
    const vipGroup = groups.find(
      (g) => String(g.name ?? g.group_name ?? '').trim().toLowerCase() === targetName.trim().toLowerCase(),
    );
    const feedGroupId = vipGroup
      ? String(vipGroup.feed_group_id ?? vipGroup.group_id ?? vipGroup.id ?? '').trim()
      : '';
    if (!feedGroupId) return;

    const itemsRaw = await this.runLarkCli([
      'im',
      '+feed-group-list-item',
      '--feed-group-id',
      feedGroupId,
      '--json',
    ]);
    const items = extractLarkItems(itemsRaw);
    this.vipIds.clear();
    for (const item of items) {
      const id = String(
        item.feed_id ?? item.chat_id ?? item.open_id ?? item.user_id ?? item.id ?? '',
      ).trim();
      if (id) this.vipIds.add(id);
    }
  }

  /**
   * Processes a single raw message according to source routing rules.
   * P2-03: Only marks `message_id` processed AFTER the handler completes cleanly so transient failures retry!
   */
  async processMessage(
    msg: FeishuRawMessage,
    ambiguousBatch?: DeferredAmbiguousItem[],
    onDeferredOutcome?: (ok: boolean) => void,
  ): Promise<boolean> {
    if (this.isAlreadyProcessed(msg.message_id)) return false;

    if (msg.sender_id && msg.sender_id === this.selfUserId) {
      await this.ports.onSelfReply(msg.chat_id, msg.message_id, msg.create_time, msg.parent_id);
      this.markProcessed(msg.message_id);
      return true;
    }

    const activeWaits = this.getActiveWaitsForChat(msg.chat_id);
    const matchedWait = this.selectMatchingWait(msg, activeWaits);
    if (matchedWait) {
      // R3-16: Do NOT delete a matched wait immediately upon enqueueing its continuation!
      // Only finalize via `consumeWait` if the handler explicitly returned `{ finalized: true }`
      // (durable lane handlers in `main.ts` finalize/delete the wait ONLY upon typed success).
      const waitRes = await this.ports.onWaitReply(
        matchedWait,
        msg.text,
        msg.message_id,
        msg.create_time,
      );
      if (waitRes && typeof waitRes === 'object' && waitRes.finalized === true) {
        this.ports.consumeWait?.(matchedWait.job_id);
      }
      this.markProcessed(msg.message_id);
      return true;
    }

    if (this.mutedChatIds.has(msg.chat_id)) {
      this.markProcessed(msg.message_id);
      return false;
    }

    const isExplicitSocChat =
      this.triggers.soc.chats.includes(msg.chat_id) || this.extraAlertChatIds.has(msg.chat_id);
    if (isExplicitSocChat) {
      const alert = parseSocAlertMessage(msg, this.triggers.soc);
      await this.ports.onSocAlert(alert);
      this.markProcessed(msg.message_id);
      return true;
    }

    // Zero-Config SOC Alert Auto-Detection: when no static `soc.chats` matched, detect structured
    // alert messages that mention a discovered local service/repo hint + explicit rule/alert marker!
    if (
      msg.chat_type !== 'p2p' &&
      this.knownServiceHints.length > 0 &&
      /(?:告警|报警|封控|CRITICAL|\[P0\]|rule_id|规则\s*[:：])/i.test(msg.text)
    ) {
      const candidateAlert = parseSocAlertMessage(msg, this.triggers.soc);
      const lowerText = msg.text.toLowerCase();
      const matchesKnownService =
        (candidateAlert.service !== 'unknown-service' &&
          this.knownServiceHints.some((h) => candidateAlert.service.toLowerCase().includes(h))) ||
        (candidateAlert.rule_id !== 'UNKNOWN_RULE' &&
          this.knownServiceHints.some((h) => lowerText.includes(h)));
      if (matchesKnownService) {
        await this.ports.onSocAlert(candidateAlert);
        this.markProcessed(msg.message_id);
        return true;
      }
    }

    const meegoRegex = new RegExp(this.triggers.meego.url_regex, 'i');
    const meegoMatch = msg.text.match(meegoRegex);
    const isMeegoSender =
      msg.sender_name === this.triggers.meego.push_sender ||
      msg.sender_id === this.triggers.meego.push_sender;
    if (meegoMatch && (isMeegoSender || msg.chat_type === 'p2p' || msg.sender_type === 'bot' || msg.sender_type === 'app')) {
      const push: ParsedMeegoPush = {
        chat_id: msg.chat_id,
        message_id: msg.message_id,
        url: meegoMatch[0],
        item_type: meegoMatch[1] ?? 'issue',
        item_id: meegoMatch[2] ?? '',
        raw_text: msg.text,
        received_at: msg.create_time || this.now(),
      };
      await this.ports.onMeegoPush(push);
      this.markProcessed(msg.message_id);
      return true;
    }

    if (this.triggers.feishu.ignore.bots && (msg.sender_type === 'bot' || msg.sender_type === 'app')) {
      this.markProcessed(msg.message_id);
      return false;
    }
    if (this.matchesIgnorePattern(msg.text)) {
      this.markProcessed(msg.message_id);
      return false;
    }

    const isAtMe =
      Boolean(msg.is_at_me) || Boolean(msg.mentions && msg.mentions.includes(this.selfUserId));
    const isDm = msg.chat_type === 'p2p';
    const isPinnedOrWatched =
      this.pinnedChatIds.has(msg.chat_id) || this.watchedChatIds.has(msg.chat_id);
    const isVip = this.vipIds.has(msg.chat_id) || this.vipIds.has(msg.sender_id) || isPinnedOrWatched;
    const isBoss = this.triggers.feishu.boss.includes(msg.sender_id);

    if (!isDm && !isAtMe && !isVip && !isBoss) {
      // R32 P1-3: Do NOT mark seenMessages here — chat history already deduplicates via `feishu:chat:<id>`,
      // while leaving `seenMessages` unmarked allows `+messages-search --is-at-me` to still deliver the message
      // when history omitted `is_at_me` or before VIP membership loaded!
      return false;
    }

    const heuristic = classifyIntentHeuristic(msg.text);
    const event = this.toReplyEvent(msg, heuristic.intent, heuristic.urgency);
    event.is_at_me = isAtMe;
    event.is_vip = isVip;
    event.is_boss = isBoss;

    if (heuristic.intent === 'chatter') {
      this.markProcessed(msg.message_id);
      return false;
    }

    if (heuristic.intent === 'ambiguous' && ambiguousBatch && this.codex) {
      ambiguousBatch.push({
        event,
        onOutcome: onDeferredOutcome ?? (() => {}),
      });
      return true;
    }

    await this.ports.onReplyMessage(event);
    this.markProcessed(msg.message_id);
    return true;
  }

  private toReplyEvent(
    msg: FeishuRawMessage,
    intent: IncomingReplyEvent['intent_hint'],
    urgency: 1 | 2,
  ): IncomingReplyEvent {
    return {
      ext_id: msg.message_id,
      chat_id: msg.chat_id,
      chat_type: msg.chat_type === 'p2p' ? 'p2p' : 'group',
      message_id: msg.message_id,
      sender_id: msg.sender_id,
      sender_name: msg.sender_name || msg.sender_id,
      text: msg.text,
      is_at_me: Boolean(msg.is_at_me),
      is_vip: this.vipIds.has(msg.chat_id) || this.vipIds.has(msg.sender_id),
      is_boss: this.triggers.feishu.boss.includes(msg.sender_id),
      is_starred: Boolean(msg.is_starred),
      received_at: msg.create_time || this.now(),
      intent_hint: intent,
      urgency_hint: urgency,
    };
  }

  async triageAmbiguousBatch(
    messages: IncomingReplyEvent[],
  ): Promise<Map<string, TriageItemResult>> {
    const res = await this.runTriageBatch(messages);
    return res.items;
  }

  private async runTriageBatch(
    messages: IncomingReplyEvent[],
  ): Promise<{ ok: boolean; items: Map<string, TriageItemResult> }> {
    const out = new Map<string, TriageItemResult>();
    if (messages.length === 0 || !this.codex) {
      return { ok: true, items: out };
    }

    const promptPath = join(this.promptsDir, 'triage.md');
    const schemaPath = join(this.schemasDir, 'triage.json');
    const template = existsSync(promptPath)
      ? readFileSync(promptPath, 'utf8')
      : 'Classify each message intent (chatter|fyi|question|decision) and urgency (1|2).';

    const payload = messages.map((m) => ({
      ext_id: m.ext_id,
      chat_type: m.chat_type,
      sender: m.sender_name,
      is_boss: m.is_boss,
      is_vip: m.is_vip,
      is_at_me: m.is_at_me,
      text: m.text,
    }));

    const prompt = `${template}\n\n## Messages Batch\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
    let res: { ok: boolean; output: { items: TriageItemResult[] } | null };
    try {
      res = await this.codex.exec<{ items: TriageItemResult[] }>({
        cwd: this.codexCwd,
        sandbox: 'read-only',
        ephemeral: true,
        skipGitRepoCheck: true,
        outputSchemaPath: existsSync(schemaPath) ? schemaPath : undefined,
        prompt,
        model: this.triggers.codex?.model,
      });
    } catch {
      return { ok: false, items: out };
    }

    if (!res.ok || !res.output || !Array.isArray(res.output.items)) {
      return { ok: false, items: out };
    }

    for (const item of res.output.items) {
      if (item && typeof item.ext_id === 'string') {
        out.set(item.ext_id, item);
      }
    }
    return { ok: true, items: out };
  }

  private async flushAmbiguousBatch(batch: DeferredAmbiguousItem[]): Promise<number> {
    if (batch.length === 0) return 0;
    const triage = await this.runTriageBatch(batch.map((b) => b.event));
    if (!triage.ok) {
      // P0-07: If batched L1 triage fails/times out, mark every deferred item failed so
      // per-chat cursors stop strictly BEFORE the failed message and retry cleanly next poll!
      for (const item of batch) {
        item.onOutcome(false);
      }
      return 0;
    }

    const results = triage.items;
    let processed = 0;

    for (const item of batch) {
      const msg = item.event;
      const classified = results.get(msg.ext_id);
      if (classified) {
        if (classified.intent === 'chatter' && !classified.needs_reply) {
          this.markProcessed(msg.ext_id);
          item.onOutcome(true);
          processed++;
          continue;
        }
        msg.intent_hint = classified.intent;
        msg.urgency_hint = classified.urgency;
      } else {
        msg.intent_hint = msg.chat_type === 'p2p' || msg.is_at_me ? 'question' : 'fyi';
      }
      try {
        await this.ports.onReplyMessage(msg);
        this.markProcessed(msg.ext_id);
        item.onOutcome(true);
        processed++;
      } catch {
        item.onOutcome(false);
      }
    }

    return processed;
  }

  /**
   * P1-05 / R4-10: FreshnessProbe implementation returning structured `FreshnessCheckResult`:
   * - Requires configured `selfUserId`
   * - Validates `+chat-messages-list` response envelope & pagination tokens
   * - Pages back until `afterMsgId` is located (returning `unavailable` if unreachable)
   * - R4-10: NEVER breaks timestamp ties using opaque `message_id` comparison! Uses source page ordering
   *   when direction is established, or returns `unavailable` if anchor & self-reply share the same
   *   timestamp and their relative order cannot be unambiguously established!
   */
  async hasHumanReply(chatId: string, afterMsgId: string): Promise<FreshnessCheckResult> {
    if (!this.selfUserId || !this.selfUserId.trim()) {
      return { status: 'unavailable', reason: 'self_user_id_unavailable' };
    }
    try {
      interface CollectedHostRecord {
        msg: FeishuRawMessage;
        sourceIdx: number;
        threadId?: string;
        threadHasMore: boolean;
        threadRepliesError: boolean;
        threadReplies: FeishuRawMessage[];
        replyById: Map<string, FeishuRawMessage>;
        observedReplyPages: string[][];
      }
      const collected: CollectedHostRecord[] = [];
      const collectedById = new Map<string, CollectedHostRecord>();
      const observedTopLevelPages: string[][] = [];
      const seenTokens = new Set<string>();
      let pageToken: string | null = null;
      let anchorFound = !afterMsgId;
      let anchorTs = 0;
      let anchorThreadId: string | undefined;
      let anchorInThreadHost: CollectedHostRecord | null = null;
      let anchorInThreadMsg: FeishuRawMessage | null = null;
      let truncatedBeforeAnchor = false;
      let truncatedAtPageLimit = false;
      let hadFetchOrPaginationError = false;
      let paginationErrorReason: string | null = null;
      interface ObservedMessageRecord {
        minTime: number;
        maxTime: number;
        firstTime: number;
        timeConflict: boolean;
        senderId: string;
        senderConflict: boolean;
        parentId?: string;
        parentConflict: boolean;
        rootId?: string;
        rootConflict: boolean;
      }
      let overlapConflictReason: string | null = null;
      const observedById = new Map<string, ObservedMessageRecord>();
      const recordObservation = (
        msg: FeishuRawMessage,
        conflictLabel: string,
      ): ObservedMessageRecord => {
        let obs = observedById.get(msg.message_id);
        if (!obs) {
          obs = {
            minTime: msg.create_time > 0 ? msg.create_time : 0,
            maxTime: msg.create_time > 0 ? msg.create_time : 0,
            firstTime: msg.create_time > 0 ? msg.create_time : 0,
            timeConflict: false,
            senderId: msg.sender_id || '',
            senderConflict: false,
            parentId: msg.parent_id,
            parentConflict: false,
            rootId: msg.root_id,
            rootConflict: false,
          };
          observedById.set(msg.message_id, obs);
          return obs;
        }
        if (msg.create_time > 0) {
          if (obs.firstTime === 0) {
            obs.firstTime = msg.create_time;
            obs.minTime = msg.create_time;
            obs.maxTime = msg.create_time;
          } else {
            if (
              obs.firstTime !== msg.create_time ||
              obs.minTime !== msg.create_time ||
              obs.maxTime !== msg.create_time
            ) {
              obs.timeConflict = true;
              overlapConflictReason ??= conflictLabel;
            }
            obs.minTime = Math.min(obs.minTime, msg.create_time);
            obs.maxTime = Math.max(obs.maxTime, msg.create_time);
          }
        }
        if (msg.sender_id) {
          if (!obs.senderId) {
            obs.senderId = msg.sender_id;
          } else if (obs.senderId !== msg.sender_id) {
            obs.senderConflict = true;
            overlapConflictReason ??= conflictLabel;
          }
        }
        if (msg.parent_id) {
          if (!obs.parentId) {
            obs.parentId = msg.parent_id;
          } else if (obs.parentId !== msg.parent_id) {
            obs.parentConflict = true;
            overlapConflictReason ??= conflictLabel;
          }
        }
        if (msg.root_id) {
          if (!obs.rootId) {
            obs.rootId = msg.root_id;
          } else if (obs.rootId !== msg.root_id) {
            obs.rootConflict = true;
            overlapConflictReason ??= conflictLabel;
          }
        }
        return obs;
      };
      const isSelfUnconflicted = (id: string): boolean => {
        const obs = observedById.get(id);
        return Boolean(obs && obs.senderId === this.selfUserId && !obs.senderConflict);
      };
      let sourceCounter = 0;

      for (let page = 0; page < MAX_CHAT_PAGES; page++) {
        const args = ['im', '+chat-messages-list', '--chat-id', chatId, '--json'];
        if (pageToken) {
          args.push('--page-token', pageToken);
        }
        let raw: unknown;
        try {
          raw = await this.runLarkCli(args);
        } catch (err) {
          hadFetchOrPaginationError = true;
          const errMsg = (err instanceof Error ? err.message : typeof err === 'string' ? err : '').trim();
          paginationErrorReason ??= errMsg || '飞书新鲜度查询失败';
          break;
        }
        if (!isRecognizedLarkListEnvelope(raw)) {
          hadFetchOrPaginationError = true;
          paginationErrorReason ??= '飞书消息列表返回格式不可识别';
          break;
        }
        const rows = extractLarkItems(raw);
        const topLevelPageOrder: string[] = [];
        const seenTopLevelInPage = new Set<string>();
        for (const r of rows) {
          const norm = normalizeLarkMessage(r, chatId);
          if (!norm) continue;
          // R4-10 (P1-2 & P1-3): Record EVERY observation in the unified per-message_id table so
          // conflicts between top-level rows, `thread_replies`, or different hosts are ALL detected
          // per field (`timeConflict`, `senderConflict`, `parentConflict`, `rootConflict` independent)!
          recordObservation(norm, '重叠分页消息数据不一致，无法确认新鲜度');
          if (!seenTopLevelInPage.has(norm.message_id)) {
            seenTopLevelInPage.add(norm.message_id);
            topLevelPageOrder.push(norm.message_id);
          }
          const rawThreadId = typeof r.thread_id === 'string' && r.thread_id.trim() ? r.thread_id.trim() : undefined;
          const threadReplies: FeishuRawMessage[] = [];
          if (Array.isArray(r.thread_replies)) {
            for (const tr of r.thread_replies) {
              if (!tr || typeof tr !== 'object') continue;
              const trNorm = normalizeLarkMessage(tr as Record<string, unknown>, chatId);
              if (trNorm) {
                recordObservation(trNorm, '重叠分页话题回复数据不一致，无法确认新鲜度');
                threadReplies.push(trNorm);
              }
            }
          }

          let activeHostRec = collectedById.get(norm.message_id);
          if (!activeHostRec) {
            activeHostRec = {
              msg: norm,
              sourceIdx: sourceCounter++,
              threadId: rawThreadId,
              threadHasMore: r.thread_has_more === true,
              threadRepliesError: r.thread_replies_error === true,
              threadReplies: [],
              replyById: new Map<string, FeishuRawMessage>(),
              observedReplyPages: [],
            };
            collectedById.set(norm.message_id, activeHostRec);
            collected.push(activeHostRec);
          } else {
            const obs = observedById.get(norm.message_id)!;
            if (!obs.timeConflict && activeHostRec.msg.create_time === 0 && obs.firstTime > 0) {
              activeHostRec.msg.create_time = obs.firstTime;
            }
            if (!obs.senderConflict && !activeHostRec.msg.sender_id && obs.senderId) {
              activeHostRec.msg.sender_id = obs.senderId;
            }
            if (!obs.parentConflict && !activeHostRec.msg.parent_id && obs.parentId) {
              activeHostRec.msg.parent_id = obs.parentId;
            }
            if (!obs.rootConflict && !activeHostRec.msg.root_id && obs.rootId) {
              activeHostRec.msg.root_id = obs.rootId;
            }
            if (!activeHostRec.threadId && rawThreadId) {
              activeHostRec.threadId = rawThreadId;
            }
            activeHostRec.threadHasMore = activeHostRec.threadHasMore || r.thread_has_more === true;
            activeHostRec.threadRepliesError =
              activeHostRec.threadRepliesError || r.thread_replies_error === true;
          }

          if (threadReplies.length > 0) {
            const pageOrder: string[] = [];
            const seenInPage = new Set<string>();
            for (const tr of threadReplies) {
              const prev = activeHostRec.replyById.get(tr.message_id);
              if (prev) {
                const trObs = observedById.get(tr.message_id)!;
                if (!trObs.timeConflict && prev.create_time === 0 && trObs.firstTime > 0) {
                  prev.create_time = trObs.firstTime;
                }
                if (!trObs.senderConflict && !prev.sender_id && trObs.senderId) {
                  prev.sender_id = trObs.senderId;
                }
                if (!trObs.parentConflict && !prev.parent_id && trObs.parentId) {
                  prev.parent_id = trObs.parentId;
                }
                if (!trObs.rootConflict && !prev.root_id && trObs.rootId) {
                  prev.root_id = trObs.rootId;
                }
              } else {
                activeHostRec.replyById.set(tr.message_id, tr);
                activeHostRec.threadReplies.push(tr);
              }
              if (!seenInPage.has(tr.message_id)) {
                seenInPage.add(tr.message_id);
                pageOrder.push(tr.message_id);
              }
            }
            activeHostRec.observedReplyPages.push(pageOrder);
          }

          if (afterMsgId && norm.message_id === afterMsgId) {
            anchorFound = true;
            anchorTs = activeHostRec.msg.create_time;
            anchorThreadId = activeHostRec.threadId;
          } else if (afterMsgId) {
            const anchorReply = activeHostRec.replyById.get(afterMsgId);
            if (anchorReply) {
              anchorFound = true;
              anchorInThreadHost = activeHostRec;
              anchorInThreadMsg = anchorReply;
              anchorTs = anchorReply.create_time;
              anchorThreadId = activeHostRec.threadId;
            }
          }
          // R4-10 (P1-4): NEVER short-circuit `stale` mid-page or mid-loop before ingesting ALL
          // rows of ALL fetched pages!
        }
        if (topLevelPageOrder.length > 0) {
          observedTopLevelPages.push(topLevelPageOrder);
        }

        const pag = extractLarkPagination(raw);
        if (pag.invalid || (pag.hasMore && pag.pageToken && seenTokens.has(pag.pageToken))) {
          hadFetchOrPaginationError = true;
          paginationErrorReason ??= '飞书消息分页 token 异常，无法确认新鲜度';
          break;
        }
        if (!pag.hasMore || !pag.pageToken) {
          break;
        }
        seenTokens.add(pag.pageToken);
        pageToken = pag.pageToken;
        if (page === MAX_CHAT_PAGES - 1) {
          truncatedBeforeAnchor = !anchorFound;
          truncatedAtPageLimit = true;
        }
      }

      if (afterMsgId && !anchorFound) {
        return {
          status: 'unavailable',
          reason:
            (hadFetchOrPaginationError ? paginationErrorReason || '飞书新鲜度查询失败' : null) ??
            overlapConflictReason ??
            (truncatedBeforeAnchor
              ? '分页上限内未到达基准消息，无法确认新鲜度'
              : '消息列表中未找到基准消息，无法确认新鲜度'),
        };
      }

      if (!afterMsgId) {
        let hasIncompleteThread = false;
        for (const c of collected) {
          if (isSelfUnconflicted(c.msg.message_id)) {
            return { status: 'stale', reason: '你已在飞书手动回复' };
          }
          if (c.threadReplies.some((tr) => isSelfUnconflicted(tr.message_id))) {
            return { status: 'stale', reason: '你已在飞书话题中手动回复' };
          }
          if (c.threadHasMore || c.threadRepliesError) {
            hasIncompleteThread = true;
          }
        }
        if (overlapConflictReason) {
          return { status: 'unavailable', reason: overlapConflictReason };
        }
        if (hadFetchOrPaginationError || paginationErrorReason) {
          return { status: 'unavailable', reason: paginationErrorReason || '飞书新鲜度查询失败' };
        }
        if (hasIncompleteThread) {
          return { status: 'unavailable', reason: '话题回复展开不完整，无法确认新鲜度' };
        }
        if (truncatedAtPageLimit) {
          return {
            status: 'unavailable',
            reason: '消息分页超过检查上限，无法确认更早话题中是否存在新回复',
          };
        }
        return { status: 'fresh' };
      }

      const anchorEntry = collected.find((c) => c.msg.message_id === afterMsgId) ?? null;
      const effectiveAnchorMsg = anchorEntry?.msg ?? anchorInThreadMsg;
      const anchorObs = observedById.get(afterMsgId);
      if (!effectiveAnchorMsg || !anchorObs) {
        return { status: 'unavailable', reason: '消息列表中未找到基准消息，无法确认新鲜度' };
      }

      // 1. R4-10 (P1-2 & P1-3): Chat-wide check across BOTH top-level messages AND ALL expanded `thread_replies`
      // using the unified `observedById` table (spanning top-level AND all `thread_replies`!), keeping
      // `parentConflict` and `rootConflict` strictly independent so a `root_id` conflict never suppresses
      // an agreed direct `parent_id === afterMsgId`!
      const anchorTimeConflicted = anchorObs.timeConflict;
      const anchorMinTs = anchorObs.minTime > 0 ? anchorObs.minTime : undefined;
      const anchorMaxTs = anchorObs.maxTime > 0 ? anchorObs.maxTime : undefined;
      const anchorFirstTs = anchorObs.firstTime;
      const isDirectChildOfAnchor = (msgId: string, isUnderAnchorHost: boolean): boolean => {
        if (isUnderAnchorHost) return true;
        const obs = observedById.get(msgId);
        if (!obs) return false;
        if (!obs.parentConflict && obs.parentId === afterMsgId) return true;
        if (!obs.rootConflict && obs.rootId === afterMsgId) return true;
        return false;
      };
      const isProvenAfterAnchorByBoundsOrChild = (
        msgId: string,
        isUnderAnchorHost: boolean,
      ): boolean => {
        const obs = observedById.get(msgId);
        if (!obs) return false;
        const msgMinTs = obs.minTime > 0 ? obs.minTime : undefined;
        // Min/max timestamp proof: later than EVERY observed timestamp of the anchor across ALL representations!
        if (anchorMaxTs !== undefined && msgMinTs !== undefined && msgMinTs > anchorMaxTs) {
          return true;
        }
        // Causal direct-child proof: reply directly references `afterMsgId` via unconflicted `parent_id`,
        // unconflicted `root_id`, or sitting in `afterMsgId`'s own `thread_replies`, and does not contradict causality!
        if (isDirectChildOfAnchor(msgId, isUnderAnchorHost)) {
          if (anchorMinTs === undefined || msgMinTs === undefined || msgMinTs >= anchorMinTs) {
            return true;
          }
        }
        return false;
      };

      let incompleteThreadExpansion = false;
      for (const entry of collected) {
        if (entry.threadHasMore || entry.threadRepliesError) {
          incompleteThreadExpansion = true;
        }
        if (
          entry.msg.message_id !== afterMsgId &&
          isSelfUnconflicted(entry.msg.message_id) &&
          isProvenAfterAnchorByBoundsOrChild(entry.msg.message_id, false)
        ) {
          return { status: 'stale', reason: '你已在飞书手动回复' };
        }
        const isAnchorHost = entry.msg.message_id === afterMsgId;
        for (const reply of entry.threadReplies) {
          if (reply.message_id === afterMsgId) continue;
          if (!isSelfUnconflicted(reply.message_id)) continue;
          if (isProvenAfterAnchorByBoundsOrChild(reply.message_id, isAnchorHost)) {
            return { status: 'stale', reason: '你已在飞书话题中手动回复' };
          }
        }
      }

      // 1b & 2. R4-10 (P1 #5): Directed same-ms precedence graph (`newerEdges`) + BFS reachability
      // across EVERY ordered page in EVERY host's `observedReplyPages` AND `observedTopLevelPages`!
      // Edge `u -> v` means an ordered view observed same-ms message `u` to be newer (later in time)
      // than `v`. Transitive contradictions across overlapping pages (`A -> C`, `C -> B` top-level
      // vs `B -> A` in `thread_replies`) yield BOTH `canReach(B, A)` AND `canReach(A, B)` -> `unavailable`!
      let unresolvedTieReason: string | null = null;
      if (!anchorTimeConflicted) {
        const isSameMsNode = (id: string): boolean => {
          const obs = observedById.get(id);
          if (!obs || obs.timeConflict) return false;
          return obs.firstTime === anchorFirstTs || obs.firstTime === 0 || anchorFirstTs === 0;
        };
        const allTiedSelfIds = new Set<string>();
        const fromThreadIds = new Set<string>();
        for (const host of collected) {
          if (
            host.msg.message_id !== afterMsgId &&
            isSelfUnconflicted(host.msg.message_id) &&
            isSameMsNode(host.msg.message_id)
          ) {
            allTiedSelfIds.add(host.msg.message_id);
          }
          for (const reply of host.threadReplies) {
            if (
              reply.message_id !== afterMsgId &&
              isSelfUnconflicted(reply.message_id) &&
              isSameMsNode(reply.message_id)
            ) {
              allTiedSelfIds.add(reply.message_id);
              fromThreadIds.add(reply.message_id);
            }
          }
        }

        if (allTiedSelfIds.size > 0) {
          const newerEdges = new Map<string, Set<string>>();
          const addNewerEdge = (newerId: string, olderId: string): void => {
            if (newerId === olderId) return;
            let adj = newerEdges.get(newerId);
            if (!adj) {
              adj = new Set<string>();
              newerEdges.set(newerId, adj);
            }
            adj.add(olderId);
          };
          const canReachIn = (
            graph: Map<string, Set<string>>,
            start: string,
            target: string,
          ): boolean => {
            if (start === target) return false;
            const visited = new Set<string>([start]);
            const queue: string[] = [start];
            let head = 0;
            while (head < queue.length) {
              const cur = queue[head++]!;
              const nexts = graph.get(cur);
              if (!nexts) continue;
              for (const nxt of nexts) {
                if (nxt === target) return true;
                if (!visited.has(nxt)) {
                  visited.add(nxt);
                  queue.push(nxt);
                }
              }
            }
            return false;
          };
          const ambiguousCoOccurrenceIds = new Set<string>();

          // Pass A: Add same-ms edges from EVERY host's `observedReplyPages` (with per-host
          // direction fallback mirroring Pass B's `globalDirection` for all-same-ms middle pages!)
          for (const host of collected) {
            let hostReplyAsc = 0;
            let hostReplyDesc = 0;
            for (const pageIds of host.observedReplyPages) {
              let tAsc = 0;
              let tDesc = 0;
              let prevT = 0;
              for (const id of pageIds) {
                const idObs = observedById.get(id);
                if (!idObs || idObs.timeConflict || idObs.firstTime <= 0) continue;
                if (prevT > 0 && idObs.firstTime !== prevT) {
                  if (idObs.firstTime > prevT) tAsc++;
                  else tDesc++;
                }
                prevT = idObs.firstTime;
              }
              if (tAsc > 0 && tDesc > 0) {
                hostReplyAsc++;
                hostReplyDesc++;
              } else if (tAsc > 0) {
                hostReplyAsc++;
              } else if (tDesc > 0) {
                hostReplyDesc++;
              }
            }
            const hostReplyDirection: 'asc' | 'desc' | null =
              hostReplyAsc > 0 && hostReplyDesc === 0
                ? 'asc'
                : hostReplyDesc > 0 && hostReplyAsc === 0
                  ? 'desc'
                  : null;

            for (const pageIds of host.observedReplyPages) {
              let tAsc = 0;
              let tDesc = 0;
              let prevT = 0;
              for (const id of pageIds) {
                const idObs = observedById.get(id);
                if (!idObs || idObs.timeConflict || idObs.firstTime <= 0) continue;
                if (prevT > 0 && idObs.firstTime !== prevT) {
                  if (idObs.firstTime > prevT) tAsc++;
                  else tDesc++;
                }
                prevT = idObs.firstTime;
              }
              let pageDir: 'asc' | 'desc' | null = null;
              if (tAsc > 0 && tDesc === 0) pageDir = 'asc';
              else if (tDesc > 0 && tAsc === 0) pageDir = 'desc';
              else if (tAsc === 0 && tDesc === 0) pageDir = hostReplyDirection;
              if (!pageDir) {
                if (pageIds.includes(afterMsgId)) {
                  for (const id of pageIds) {
                    if (allTiedSelfIds.has(id)) ambiguousCoOccurrenceIds.add(id);
                  }
                }
                continue;
              }
              const sameMsOnPage = pageIds.filter(isSameMsNode);
              for (let k = 0; k + 1 < sameMsOnPage.length; k++) {
                const left = sameMsOnPage[k]!;
                const right = sameMsOnPage[k + 1]!;
                if (pageDir === 'desc') addNewerEdge(left, right);
                else addNewerEdge(right, left);
              }
            }
          }

          // Pass B: Add same-ms edges from EVERY page in `observedTopLevelPages`
          let globalPageAsc = 0;
          let globalPageDesc = 0;
          for (const pageIds of observedTopLevelPages) {
            let pAsc = 0;
            let pDesc = 0;
            let prevTs = 0;
            for (const id of pageIds) {
              const idObs = observedById.get(id);
              if (!idObs || idObs.timeConflict || idObs.firstTime <= 0) continue;
              const ts = idObs.firstTime;
              if (prevTs > 0 && ts !== prevTs) {
                if (ts > prevTs) pAsc++;
                else pDesc++;
              }
              prevTs = ts;
            }
            if (pAsc > 0 && pDesc > 0) {
              globalPageAsc++;
              globalPageDesc++;
            } else if (pAsc > 0) {
              globalPageAsc++;
            } else if (pDesc > 0) {
              globalPageDesc++;
            }
          }
          const globalDirection: 'asc' | 'desc' | null =
            globalPageAsc > 0 && globalPageDesc === 0
              ? 'asc'
              : globalPageDesc > 0 && globalPageAsc === 0
                ? 'desc'
                : null;

          for (const pageIds of observedTopLevelPages) {
            let pAsc = 0;
            let pDesc = 0;
            let prevTs = 0;
            for (const id of pageIds) {
              const idObs = observedById.get(id);
              if (!idObs || idObs.timeConflict || idObs.firstTime <= 0) continue;
              const ts = idObs.firstTime;
              if (prevTs > 0 && ts !== prevTs) {
                if (ts > prevTs) pAsc++;
                else pDesc++;
              }
              prevTs = ts;
            }
            let pageDir: 'asc' | 'desc' | null = null;
            if (pAsc > 0 && pDesc === 0) pageDir = 'asc';
            else if (pDesc > 0 && pAsc === 0) pageDir = 'desc';
            else if (pAsc === 0 && pDesc === 0) pageDir = globalDirection;

            if (!pageDir) {
              if (pageIds.includes(afterMsgId)) {
                for (const id of pageIds) {
                  if (allTiedSelfIds.has(id)) ambiguousCoOccurrenceIds.add(id);
                }
              }
              continue;
            }
            const sameMsOnPage = pageIds.filter(isSameMsNode);
            for (let k = 0; k + 1 < sameMsOnPage.length; k++) {
              const left = sameMsOnPage[k]!;
              const right = sameMsOnPage[k + 1]!;
              if (pageDir === 'desc') addNewerEdge(left, right);
              else addNewerEdge(right, left);
            }
          }

          // R4-10 (P1 #6): Build the undisputed condensation edge subgraph `undisputedEdges` by
          // removing every edge `u -> v` that participates in a directed cycle (`canReachIn(newerEdges, v, u)`),
          // so a disputed intermediate ordering (`C <-> D`) can NEVER certify `B -> C -> D -> A` as `stale`
          // or `A -> C -> D -> B` as `fresh`, while an undisputed direct edge `B -> A` still proves `stale`!
          const undisputedEdges = new Map<string, Set<string>>();
          let hasGraphCycle = false;
          for (const [u, nexts] of newerEdges) {
            for (const v of nexts) {
              if (canReachIn(newerEdges, v, u)) {
                hasGraphCycle = true;
                continue;
              }
              let adj = undisputedEdges.get(u);
              if (!adj) {
                adj = new Set<string>();
                undisputedEdges.set(u, adj);
              }
              adj.add(v);
            }
          }

          // Final unified transitive reachability verdict across ALL tied self-replies!
          for (const id of allTiedSelfIds) {
            const sawUndisputedLater = canReachIn(undisputedEdges, id, afterMsgId);
            const sawUndisputedEarlier = canReachIn(undisputedEdges, afterMsgId, id);
            if (sawUndisputedLater && !sawUndisputedEarlier) {
              return {
                status: 'stale',
                reason: fromThreadIds.has(id) ? '你已在飞书话题中手动回复' : '你已在飞书手动回复',
              };
            }
            // R4-10 (P1 #7): Independently proven undisputed earlier ordering (`afterMsgId -> id`)
            // with zero cyclic path placing `id` after `afterMsgId` is unaffected by unrelated cycles!
            if (
              sawUndisputedEarlier &&
              !sawUndisputedLater &&
              !ambiguousCoOccurrenceIds.has(id) &&
              !canReachIn(newerEdges, id, afterMsgId)
            ) {
              continue;
            }
            if (
              (canReachIn(newerEdges, id, afterMsgId) && canReachIn(newerEdges, afterMsgId, id)) ||
              hasGraphCycle
            ) {
              unresolvedTieReason ??= '跨视图/重叠分页同时间戳消息先后顺序冲突，无法确认新鲜度';
            } else if (!sawUndisputedEarlier || ambiguousCoOccurrenceIds.has(id)) {
              unresolvedTieReason ??= '同时间戳消息先后顺序无法确认，无法确认新鲜度';
            }
          }
        }
      }

      // 3. R4-10: Only AFTER checking ALL collected pages & ALL tied self-replies (ensuring no
      // confirmed `stale` reply was hidden behind an unrelated overlap conflict, pagination error,
      // or unresolved tie!), fail closed as `unavailable` if any anomaly occurred!
      if (overlapConflictReason) {
        return { status: 'unavailable', reason: overlapConflictReason };
      }
      if (hadFetchOrPaginationError || paginationErrorReason) {
        return { status: 'unavailable', reason: paginationErrorReason || '飞书新鲜度查询失败' };
      }
      if (unresolvedTieReason) {
        return { status: 'unavailable', reason: unresolvedTieReason };
      }
      if (incompleteThreadExpansion) {
        return { status: 'unavailable', reason: '话题回复展开不完整，无法确认新鲜度' };
      }
      if (truncatedAtPageLimit) {
        return {
          status: 'unavailable',
          reason: '消息分页超过检查上限，无法确认更早话题中是否存在新回复',
        };
      }

      return { status: 'fresh' };
    } catch (err) {
      const errMsg = (err instanceof Error ? err.message : typeof err === 'string' ? err : '').trim();
      return {
        status: 'unavailable',
        reason: errMsg || '飞书新鲜度查询失败',
      };
    }
  }
}
