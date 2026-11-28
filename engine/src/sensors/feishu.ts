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
  onSelfReply(chatId: string, messageId: string): Promise<void> | void;
  onWaitReply(
    wait: WaitRecord,
    replyText: string,
    replyMsgId: string,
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

interface ChatCursorState {
  ts: number;
  msg_id?: string;
  /** R3-11: Exact message IDs already processed at boundary timestamp `ts` (avoids lexical msgId <= lastMsgId drops!) */
  last_ts_ids?: string[];
  resume_page_token?: string;
  /** R36 P0-4 & P1-6: Upper contiguous watermark & head-gap token while a historical backlog (`resume_page_token`) is open! */
  head_ts?: number;
  head_last_ts_ids?: string[];
  head_resume_token?: string;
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
      const headLastTsIds = Array.isArray(obj.head_last_ts_ids)
        ? obj.head_last_ts_ids
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => x.trim())
        : undefined;
      return {
        ts: typeof obj.ts === 'number' && Number.isFinite(obj.ts) ? obj.ts : 0,
        msg_id: msgId,
        last_ts_ids: mergedIds,
        resume_page_token:
          typeof obj.resume_page_token === 'string' && obj.resume_page_token.trim()
            ? obj.resume_page_token.trim()
            : undefined,
        head_ts:
          typeof obj.head_ts === 'number' && Number.isFinite(obj.head_ts) && obj.head_ts > 0
            ? obj.head_ts
            : undefined,
        head_last_ts_ids: headLastTsIds && headLastTsIds.length > 0 ? headLastTsIds : undefined,
        head_resume_token:
          typeof obj.head_resume_token === 'string' && obj.head_resume_token.trim()
            ? obj.head_resume_token.trim()
            : undefined,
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
  const mentions = mentionsRaw
    .map((m) => {
      if (typeof m === 'string') return m.trim();
      if (m && typeof m === 'object') {
        const mo = m as Record<string, unknown>;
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

  const chatTypeRaw = raw.chat_type ?? raw.chat_mode ?? fallbackChatType;

  return {
    message_id: messageId,
    chat_id: chatId,
    chat_type: typeof chatTypeRaw === 'string' && chatTypeRaw.trim() ? chatTypeRaw.trim() : undefined,
    sender_id: senderId,
    sender_name: senderName,
    sender_type: senderType,
    text: extractLarkMessageText(raw),
    create_time: toTimestampMs(raw.create_time ?? raw.created_at ?? raw.timestamp),
    thread_id: typeof raw.thread_id === 'string' && raw.thread_id.trim() ? raw.thread_id.trim() : undefined,
    parent_id: typeof raw.parent_id === 'string' && raw.parent_id.trim() ? raw.parent_id.trim() : undefined,
    root_id: typeof raw.root_id === 'string' && raw.root_id.trim() ? raw.root_id.trim() : undefined,
    is_at_me: Boolean(raw.is_at_me),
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

function hasNegatedQuantifierRecovery(surface: string): boolean {
  // R36 P0-1 & P1-1: Split status surface into independent clauses while keeping dotted hostnames
  // (`status.example.com`), comma/or region lists (`in us-east-1, us-west-2, or eu-west-1`), and
  // compound negated subjects intact, yet cleanly separating affirmative second clauses like
  // `No active alerts and all incidents resolved` or `No active alerts, RESOLVED`!
  const clauses = surface.split(
    /\r?\n|[;；()（）|]|(?:[。!！?？]|\.(?=\s|$))|\s[-—–]\s|(?:^|[\s,，])(?:当前)?(?:状态|status|state)\s*[:=：]|(?:,\s*|\b(?:and|but|however|yet|so)\s+)(?=(?:(?:all|every|each|everything|the|this|that|these|those|our|current)\s+(?:[a-z0-9_-]+\s+){0,3}?(?:is|are|was|were|has\s+been|have\s+been|remains?|looks?)?\s*(?:now\s+|currently\s+|already\s+|fully\s+|completely\s+)?|(?:status|state|health|system|systems|service|services)\s*(?:is|are|was|were|has\s+been|have\s+been|remains?|looks?)?\s*(?:now\s+|currently\s+|already\s+|fully\s+|completely\s+|back\s+to\s+)?|(?:now\s+|currently\s+|already\s+|fully\s+|completely\s+)?)(?:resolved|recovered|ok|normal)\b)/i,
  );
  return clauses.some((clause) =>
    /\b(?:no|none|0|zero)\b[\s\S]{0,180}\b(?:resolved|recovered|ok|normal)\b/i.test(clause),
  );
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
  const extractedError = META_LABEL_ONLY.test(cleanedError) ? '' : cleanedError;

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

  let scrubbed = text;
  for (const pat of [
    socConfig.parser.error,
    socConfig.parser.rule_id,
    socConfig.parser.service,
  ]) {
    if (!pat || !pat.trim()) continue;
    try {
      scrubbed = scrubbed.replace(new RegExp(pat, 'gi'), ' ');
    } catch {
      // ignore invalid user regex
    }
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
  const hasNegatedRecovery =
    /(?:不|未|没|无法|难以|并非|非正常|待|无一|零|部分|\b0\s*(?:个|条|项|处|台|实例|服务|场景|告警)?)[^,，;；。.!！?？\r\n]{0,120}(?:恢复|正常)/.test(
      decisionSurface,
    ) ||
    hasNegatedQuantifierRecovery(decisionSurface) ||
    /\b(?:(?:isn|aren|wasn|weren|hasn|haven|hadn|doesn|don|didn|won|can|couldn|shouldn|wouldn)['’]t|cannot|not|never|non|neither|without|pending|awaiting|far\s+from|no\s+longer|no\s+recovery|none|partial|partially|hardly|scarcely|barely|(?:no|0|zero)(?!\s+(?:active|open|firing|alerting|triggered|unresolved|unrecovered)\b))\b[^,，;；。.!！?？\r\n]{0,120}\b(?:resolved|recovered|recovery|ok|normal)\b/i.test(
      decisionSurface,
    ) ||
    /\b(?:resolved|recovered)\s*(?:=|:)\s*(?:false|0|no)\b/i.test(decisionSurface);

  const normalizedRecoveredPattern = socConfig.parser.recovered
    .replace(/(^|\|)\s*RESOLVED\s*(?=$|\|)/gi, '$1\\bRESOLVED\\b')
    .replace(/(?<!\(\?<!未\|尚未\|未能\|没有\|不\))(已恢复|恢复正常)/g, '(?<!未|尚未|未能|没有|不)$1');
  let recovered = false;
  if (
    !hasHeaderFiringTag &&
    !hasFiringKeyword &&
    !hasNegatedRecovery &&
    decisionSurface.length > 0
  ) {
    try {
      recovered = new RegExp(normalizedRecoveredPattern, 'i').test(decisionSurface);
    } catch {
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
    received_at: msg.create_time || Date.now(),
  };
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
  private readonly selfUserId: string;
  private readonly larkCliBin: string;
  private readonly promptsDir: string;
  private readonly schemasDir: string;
  private readonly now: () => number;

  private readonly vipIds = new Set<string>();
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
    try {
      chatStats = await this.pollChats();
    } catch (err) {
      chatPollErr = err;
    }

    if (sweepDue) {
      this.lastAtMeSweepAt = nowMs;
      const sweepRes = await this.sweepAtMeAndFlags();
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
   * P0-07: Pages through ALL `+chat-list` pages using `--page-token`.
   */
  private async fetchAllChats(): Promise<FeishuChatSummary[]> {
    const byId = new Map<string, FeishuChatSummary>();
    let pageToken: string | null = null;
    const seenTokens = new Set<string>();

    for (let page = 0; page < MAX_CHAT_LIST_PAGES; page++) {
      const args = [
        'im',
        '+chat-list',
        '--types=p2p,group',
        '--sort-type',
        'ByActiveTimeDesc',
      ];
      // R35 P1-3: Omit `--exclude-muted` whenever `feishu.ignore.muted === false` OR explicit `soc.chats`
      // are configured (so muted SOC alert groups are still discovered and polled)!
      if (this.triggers.feishu.ignore.muted && this.triggers.soc.chats.length === 0) {
        args.push('--exclude-muted');
      }
      args.push('--json');
      if (pageToken) {
        args.push('--page-token', pageToken);
      }
      const chatListRaw = await this.runLarkCli(args);
      if (!isRecognizedLarkListEnvelope(chatListRaw)) {
        throw new Error('unrecognized_lark_chat_list_envelope');
      }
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
      const pag = extractLarkPagination(chatListRaw);
      if (pag.invalid || (pag.hasMore && pag.pageToken && seenTokens.has(pag.pageToken))) {
        throw new Error('invalid_lark_chat_list_pagination');
      }
      if (!pag.hasMore || !pag.pageToken) break;
      seenTokens.add(pag.pageToken);
      pageToken = pag.pageToken;
    }

    return [...byId.values()];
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

  private async fetchDualStreamIncremental(opts: {
    buildArgs: (pageToken: string | null) => string[];
    fallbackChatId?: string;
    fallbackChatType?: string;
    prevCursor: ChatCursorState | null;
    stopOnlyWhenPurelyOlder?: boolean;
    errorLabel: string;
  }): Promise<{
    items: Array<{ msg: FeishuRawMessage; fromHead: boolean }>;
    hadOpenBacklog: boolean;
    startedBacklogToken?: string;
    nextBacklogToken?: string;
    backlogIncomplete: boolean;
    resetExpiredBacklogToken: boolean;
    nextHeadGapToken?: string;
    headIncomplete: boolean;
  }> {
    const { prevCursor, buildArgs, fallbackChatId, fallbackChatType, stopOnlyWhenPurelyOlder, errorLabel } = opts;
    const hadOpenBacklog = Boolean(prevCursor?.resume_page_token || prevCursor?.head_resume_token);

    // Mode 1: Normal contiguous cursor (no open backlog or head gap)
    if (!hadOpenBacklog) {
      const collected: FeishuRawMessage[] = [];
      let pageToken: string | null = null;
      const seenTokens = new Set<string>();
      let nextBacklogToken: string | undefined;

      for (let page = 0; page < MAX_CHAT_PAGES; page++) {
        const raw = await this.runLarkCli(buildArgs(pageToken));
        if (!isRecognizedLarkListEnvelope(raw)) {
          throw new Error(`unrecognized_lark_messages_envelope:${errorLabel}`);
        }
        let sawStrictlyOlder = false;
        let sawAtOrAfter = false;
        for (const row of extractLarkItems(raw)) {
          const msg = normalizeLarkMessage(row, fallbackChatId, fallbackChatType);
          if (!msg) continue;
          if (prevCursor) {
            if (prevCursor.ts > 0 && msg.create_time > 0 && msg.create_time < prevCursor.ts) {
              sawStrictlyOlder = true;
              continue;
            }
            if (isAtOrBeforeCursor(msg, prevCursor)) {
              continue;
            }
          }
          sawAtOrAfter = true;
          collected.push(msg);
        }
        if (sawStrictlyOlder && (!stopOnlyWhenPurelyOlder || !sawAtOrAfter)) {
          nextBacklogToken = undefined;
          break;
        }
        const pag = extractLarkPagination(raw);
        if (pag.invalid || (pag.hasMore && pag.pageToken && seenTokens.has(pag.pageToken))) {
          throw new Error(`invalid_lark_pagination_token:${errorLabel}`);
        }
        if (!pag.hasMore || !pag.pageToken) {
          nextBacklogToken = undefined;
          break;
        }
        seenTokens.add(pag.pageToken);
        pageToken = pag.pageToken;
        if (page === MAX_CHAT_PAGES - 1) {
          nextBacklogToken = pag.pageToken;
        }
      }

      const byId = new Map<string, FeishuRawMessage>();
      for (const m of collected) byId.set(m.message_id, m);
      const sorted = [...byId.values()].sort((a, b) =>
        compareMessageTuple({ ts: a.create_time, msgId: a.message_id }, { ts: b.create_time, msgId: b.message_id }),
      );
      return {
        items: sorted.map((msg) => ({ msg, fromHead: false })),
        hadOpenBacklog: false,
        nextBacklogToken,
        backlogIncomplete: false,
        resetExpiredBacklogToken: false,
        headIncomplete: false,
      };
    }

    // Mode 2 (R36 P0-4 & P1-6): Dual-Stream Head + Backlog Pagination!
    // Stream A (`head`) pages across up to `MAX_CHAT_PAGES` pages down to `headAnchor` (`head_ts ?? ts`)
    // so multi-page head bursts (>50 messages) NEVER lose messages at the bottom of page 2+, and
    // Stream B (`backlog`) runs in its own isolated try/catch so HTTP 503 on historical tokens NEVER
    // discards or blocks healthy live P0 / `@me` messages from Stream A!
    const headAnchor: ChatCursorState =
      prevCursor?.head_ts && prevCursor.head_ts > 0
        ? {
            ts: prevCursor.head_ts,
            last_ts_ids: prevCursor.head_last_ts_ids,
            msg_id: prevCursor.head_last_ts_ids?.[prevCursor.head_last_ts_ids.length - 1],
          }
        : {
            ts: prevCursor?.ts ?? 0,
            last_ts_ids: prevCursor?.last_ts_ids,
            msg_id: prevCursor?.msg_id,
          };
    const floorAnchor: ChatCursorState = {
      ts: prevCursor?.ts ?? 0,
      last_ts_ids: prevCursor?.last_ts_ids,
      msg_id: prevCursor?.msg_id,
    };

    const headCollected: FeishuRawMessage[] = [];
    let savedHeadToken = prevCursor?.head_resume_token ?? null;
    let nextHeadGapToken: string | undefined;
    let headIncomplete = false;
    let headReachedBacklogToken = false;

    // If a multi-page head gap (`savedHeadToken`) was open, still probe Page 1 (`null`) first for live alerts!
    if (savedHeadToken) {
      try {
        const probeRaw = await this.runLarkCli(buildArgs(null));
        if (isRecognizedLarkListEnvelope(probeRaw)) {
          for (const row of extractLarkItems(probeRaw)) {
            const msg = normalizeLarkMessage(row, fallbackChatId, fallbackChatType);
            if (!msg) continue;
            if (isAtOrBeforeCursor(msg, headAnchor)) continue;
            headCollected.push(msg);
          }
        } else {
          headIncomplete = true;
        }
      } catch {
        headIncomplete = true;
      }
    }

    {
      let headPageToken: string | null = savedHeadToken;
      const seenHeadTokens = new Set<string>(headPageToken ? [headPageToken] : []);
      let resetHeadExpired = false;
      for (let page = 0; page < MAX_CHAT_PAGES; page++) {
        // If head pagination reached the saved backlog token directly, there is zero gap above the backlog!
        if (headPageToken && prevCursor?.resume_page_token && headPageToken === prevCursor.resume_page_token) {
          headReachedBacklogToken = true;
          nextHeadGapToken = undefined;
          break;
        }
        let raw: unknown;
        try {
          raw = await this.runLarkCli(buildArgs(headPageToken));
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
            page === 0 &&
            savedHeadToken &&
            !resetHeadExpired &&
            canReset &&
            this.isExplicitPageTokenRejection(diag)
          ) {
            savedHeadToken = null;
            headPageToken = null;
            seenHeadTokens.clear();
            resetHeadExpired = true;
            page = -1;
            continue;
          }
          headIncomplete = true;
          if (headPageToken) nextHeadGapToken = headPageToken;
          break;
        }
        if (!isRecognizedLarkListEnvelope(raw)) {
          if (
            page === 0 &&
            savedHeadToken &&
            !resetHeadExpired &&
            this.isExplicitPageTokenRejection('', raw)
          ) {
            savedHeadToken = null;
            headPageToken = null;
            seenHeadTokens.clear();
            resetHeadExpired = true;
            page = -1;
            continue;
          }
          headIncomplete = true;
          if (headPageToken) nextHeadGapToken = headPageToken;
          break;
        }

        let sawStrictlyOlder = false;
        let sawAtOrAfter = false;
        for (const row of extractLarkItems(raw)) {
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
          headCollected.push(msg);
        }

        if (sawStrictlyOlder && (!stopOnlyWhenPurelyOlder || !sawAtOrAfter)) {
          nextHeadGapToken = undefined;
          break;
        }

        const pag = extractLarkPagination(raw);
        if (pag.invalid || (pag.hasMore && pag.pageToken && seenHeadTokens.has(pag.pageToken))) {
          headIncomplete = true;
          if (headPageToken) nextHeadGapToken = headPageToken;
          break;
        }
        if (!pag.hasMore || !pag.pageToken) {
          nextHeadGapToken = undefined;
          break;
        }
        if (prevCursor?.resume_page_token && pag.pageToken === prevCursor.resume_page_token) {
          headReachedBacklogToken = true;
          nextHeadGapToken = undefined;
          break;
        }
        seenHeadTokens.add(pag.pageToken);
        headPageToken = pag.pageToken;
        if (page === MAX_CHAT_PAGES - 1) {
          nextHeadGapToken = pag.pageToken;
        }
      }
    }

    // Stream B: Historical backlog continuation (`prevCursor.resume_page_token`)
    const backlogCollected: FeishuRawMessage[] = [];
    let savedBacklogToken = prevCursor?.resume_page_token ?? null;
    const startedBacklogToken = savedBacklogToken ?? undefined;
    let nextBacklogToken: string | undefined = savedBacklogToken ?? undefined;
    let backlogIncomplete = false;
    let resetExpiredBacklogToken = false;

    if (savedBacklogToken) {
      let pageToken: string | null = savedBacklogToken;
      const seenTokens = new Set<string>([pageToken]);
      nextBacklogToken = undefined;

      for (let page = 0; page < MAX_CHAT_PAGES; page++) {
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
            page === 0 &&
            savedBacklogToken &&
            !resetExpiredBacklogToken &&
            canReset &&
            this.isExplicitPageTokenRejection(diag)
          ) {
            savedBacklogToken = null;
            pageToken = null;
            seenTokens.clear();
            resetExpiredBacklogToken = true;
            page = -1;
            continue;
          }
          backlogIncomplete = true;
          nextBacklogToken = pageToken ?? savedBacklogToken ?? undefined;
          break;
        }
        if (!isRecognizedLarkListEnvelope(raw)) {
          if (
            page === 0 &&
            savedBacklogToken &&
            !resetExpiredBacklogToken &&
            this.isExplicitPageTokenRejection('', raw)
          ) {
            savedBacklogToken = null;
            pageToken = null;
            seenTokens.clear();
            resetExpiredBacklogToken = true;
            page = -1;
            continue;
          }
          backlogIncomplete = true;
          nextBacklogToken = pageToken ?? savedBacklogToken ?? undefined;
          break;
        }

        let sawStrictlyOlder = false;
        let sawAtOrAfter = false;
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
          backlogCollected.push(msg);
        }

        if (sawStrictlyOlder && (!stopOnlyWhenPurelyOlder || !sawAtOrAfter)) {
          nextBacklogToken = undefined;
          break;
        }

        const pag = extractLarkPagination(raw);
        if (pag.invalid || (pag.hasMore && pag.pageToken && seenTokens.has(pag.pageToken))) {
          backlogIncomplete = true;
          nextBacklogToken = pageToken ?? savedBacklogToken ?? undefined;
          break;
        }
        if (!pag.hasMore || !pag.pageToken) {
          nextBacklogToken = undefined;
          break;
        }
        seenTokens.add(pag.pageToken);
        pageToken = pag.pageToken;
        if (page === MAX_CHAT_PAGES - 1) {
          nextBacklogToken = pag.pageToken;
        }
      }
    } else {
      nextBacklogToken = undefined;
    }

    // If BOTH head and backlog failed with zero messages collected, surface failure so caller preserves cursor untouched
    if (
      headIncomplete &&
      (backlogIncomplete || !prevCursor?.resume_page_token) &&
      headCollected.length === 0 &&
      backlogCollected.length === 0 &&
      !resetExpiredBacklogToken
    ) {
      throw new Error(`dual_stream_fetch_failed:${errorLabel}`);
    }

    void headReachedBacklogToken;
    const byId = new Map<string, { msg: FeishuRawMessage; fromHead: boolean }>();
    for (const m of backlogCollected) {
      byId.set(m.message_id, { msg: m, fromHead: false });
    }
    for (const m of headCollected) {
      if (!byId.has(m.message_id)) {
        byId.set(m.message_id, { msg: m, fromHead: true });
      }
    }
    const items = [...byId.values()].sort((a, b) =>
      compareMessageTuple(
        { ts: a.msg.create_time, msgId: a.msg.message_id },
        { ts: b.msg.create_time, msgId: b.msg.message_id },
      ),
    );
    return {
      items,
      hadOpenBacklog: true,
      startedBacklogToken: resetExpiredBacklogToken ? undefined : startedBacklogToken,
      nextBacklogToken,
      backlogIncomplete,
      resetExpiredBacklogToken,
      nextHeadGapToken,
      headIncomplete,
    };
  }

  private commitDualStreamCursor(opts: {
    cursorKey: string;
    prevCursor: ChatCursorState | null;
    hadOpenBacklog: boolean;
    startedBacklogToken?: string;
    nextBacklogToken?: string;
    backlogIncomplete: boolean;
    resetExpiredBacklogToken: boolean;
    nextHeadGapToken?: string;
    headIncomplete: boolean;
    entries: Array<{ msg: FeishuRawMessage; fromHead: boolean; status: 'ok' | 'deferred' | 'failed' }>;
  }): void {
    const {
      cursorKey,
      prevCursor,
      hadOpenBacklog,
      startedBacklogToken,
      nextBacklogToken,
      backlogIncomplete,
      resetExpiredBacklogToken,
      nextHeadGapToken,
      headIncomplete,
      entries,
    } = opts;

    // Single-stream commit (or full Page-1 rescan after expired backlog token)
    if (!hadOpenBacklog || resetExpiredBacklogToken) {
      const hasFailed = entries.some((e) => e.status !== 'ok');
      if (nextBacklogToken && !hasFailed) {
        let headMaxTs = prevCursor?.ts ?? 0;
        let headBoundaryIds = new Set<string>(
          prevCursor?.last_ts_ids ?? (prevCursor?.msg_id ? [prevCursor.msg_id] : []),
        );
        for (const e of entries) {
          const msgTs = e.msg.create_time;
          const msgId = e.msg.message_id;
          if (msgTs > headMaxTs) {
            headMaxTs = msgTs;
            headBoundaryIds = new Set([msgId]);
          } else if (msgTs === headMaxTs && !headBoundaryIds.has(msgId)) {
            headBoundaryIds.add(msgId);
          }
        }
        const trimmedHeadIds = [...headBoundaryIds].slice(-MAX_BOUNDARY_TS_IDS);
        this.ports.setCursor(
          cursorKey,
          formatChatCursor({
            ts: prevCursor?.ts ?? 0,
            msg_id: prevCursor?.msg_id,
            last_ts_ids: prevCursor?.last_ts_ids,
            resume_page_token: nextBacklogToken,
            head_ts: headMaxTs > 0 ? headMaxTs : undefined,
            head_last_ts_ids: trimmedHeadIds.length > 0 ? trimmedHeadIds : undefined,
          }),
          this.now(),
        );
        return;
      }
      if (nextBacklogToken && hasFailed) {
        if (resetExpiredBacklogToken && prevCursor?.resume_page_token) {
          this.ports.setCursor(
            cursorKey,
            formatChatCursor({
              ts: prevCursor.ts,
              msg_id: prevCursor.msg_id,
              last_ts_ids: prevCursor.last_ts_ids,
            }),
            this.now(),
          );
        }
        return;
      }

      let contiguousMaxTs = prevCursor?.ts ?? 0;
      let contiguousMsgId = prevCursor?.msg_id;
      let boundaryIds = new Set<string>(
        prevCursor?.last_ts_ids ?? (prevCursor?.msg_id ? [prevCursor.msg_id] : []),
      );
      let anyAdvanced = false;
      for (const e of entries) {
        if (e.status !== 'ok') break;
        const msgTs = e.msg.create_time;
        const msgId = e.msg.message_id;
        if (msgTs > contiguousMaxTs) {
          contiguousMaxTs = msgTs;
          contiguousMsgId = msgId;
          boundaryIds = new Set([msgId]);
          anyAdvanced = true;
        } else if (msgTs === contiguousMaxTs && !boundaryIds.has(msgId)) {
          boundaryIds.add(msgId);
          contiguousMsgId = msgId;
          anyAdvanced = true;
        }
      }
      const clearedExpired = Boolean(
        resetExpiredBacklogToken && (prevCursor?.resume_page_token || prevCursor?.head_resume_token),
      );
      if (anyAdvanced || clearedExpired) {
        const trimmed = [...boundaryIds].slice(-MAX_BOUNDARY_TS_IDS);
        this.ports.setCursor(
          cursorKey,
          formatChatCursor({
            ts: contiguousMaxTs,
            msg_id: contiguousMsgId,
            last_ts_ids: trimmed.length > 0 ? trimmed : undefined,
          }),
          this.now(),
        );
      }
      return;
    }

    // Dual-stream commit (`hadOpenBacklog === true`)
    const headEntries = entries.filter((e) => e.fromHead);
    const backlogEntries = entries.filter((e) => !e.fromHead);
    const backlogAllOk = backlogEntries.every((e) => e.status === 'ok');

    let nextHeadTs = prevCursor?.head_ts ?? prevCursor?.ts ?? 0;
    let nextHeadIds = new Set<string>(
      prevCursor?.head_last_ts_ids ??
        prevCursor?.last_ts_ids ??
        (prevCursor?.msg_id ? [prevCursor.msg_id] : []),
    );
    let finalHeadGapToken: string | undefined;

    if (!headIncomplete && !nextHeadGapToken) {
      for (const e of headEntries) {
        if (e.status !== 'ok') break;
        const msgTs = e.msg.create_time;
        const msgId = e.msg.message_id;
        if (msgTs > nextHeadTs) {
          nextHeadTs = msgTs;
          nextHeadIds = new Set([msgId]);
        } else if (msgTs === nextHeadTs && !nextHeadIds.has(msgId)) {
          nextHeadIds.add(msgId);
        }
      }
      finalHeadGapToken = undefined;
    } else {
      finalHeadGapToken = nextHeadGapToken ?? prevCursor?.head_resume_token;
    }

    let finalBacklogToken: string | undefined;
    if (!prevCursor?.resume_page_token) {
      finalBacklogToken = undefined;
    } else if (!backlogAllOk) {
      finalBacklogToken = startedBacklogToken ?? prevCursor.resume_page_token;
    } else if (backlogIncomplete) {
      finalBacklogToken = nextBacklogToken ?? startedBacklogToken ?? prevCursor.resume_page_token;
    } else {
      finalBacklogToken = nextBacklogToken;
    }

    // Full closure: both backlog and head gaps are completely drained!
    if (!finalBacklogToken && !finalHeadGapToken && backlogAllOk && !backlogIncomplete && !headIncomplete) {
      let closedTs = nextHeadTs;
      let closedIds = new Set<string>(nextHeadIds);
      for (const e of backlogEntries) {
        if (e.status !== 'ok') break;
        const msgTs = e.msg.create_time;
        const msgId = e.msg.message_id;
        if (msgTs > closedTs) {
          closedTs = msgTs;
          closedIds = new Set([msgId]);
        } else if (msgTs === closedTs && !closedIds.has(msgId)) {
          closedIds.add(msgId);
        }
      }
      const trimmedClosed = [...closedIds].slice(-MAX_BOUNDARY_TS_IDS);
      const closedMsgId =
        trimmedClosed.length > 0 ? trimmedClosed[trimmedClosed.length - 1] : prevCursor?.msg_id;
      this.ports.setCursor(
        cursorKey,
        formatChatCursor({
          ts: closedTs,
          msg_id: closedMsgId,
          last_ts_ids: trimmedClosed.length > 0 ? trimmedClosed : undefined,
        }),
        this.now(),
      );
      return;
    }

    const trimmedHeadIds = [...nextHeadIds].slice(-MAX_BOUNDARY_TS_IDS);
    const nextState: ChatCursorState = {
      ts: prevCursor?.ts ?? 0,
      msg_id: prevCursor?.msg_id,
      last_ts_ids: prevCursor?.last_ts_ids,
      resume_page_token: finalBacklogToken,
      head_ts: nextHeadTs > 0 ? nextHeadTs : undefined,
      head_last_ts_ids: trimmedHeadIds.length > 0 ? trimmedHeadIds : undefined,
      head_resume_token: finalHeadGapToken,
    };
    const nextSerialized = formatChatCursor(nextState);
    if (!prevCursor || nextSerialized !== formatChatCursor(prevCursor)) {
      this.ports.setCursor(cursorKey, nextSerialized, this.now());
    }
  }

  /**
   * P0-07 / R3-11 / R36 P0-4 & P1-6: Pages all chats with dual-stream head + backlog cursors, validates
   * every response envelope, persists boundary-timestamp ID sets (`last_ts_ids` & `head_last_ts_ids`),
   * and advances cursors ONLY through durably processed messages!
   */
  async pollChats(): Promise<{ chatsChecked: number; messagesProcessed: number; triaged: number }> {
    const chats = await this.fetchAllChats();

    let chatsChecked = 0;
    let messagesProcessed = 0;
    const ambiguousBatch: DeferredAmbiguousItem[] = [];

    interface ChatCommitTracker {
      cursorKey: string;
      prevCursor: ChatCursorState | null;
      hadOpenBacklog: boolean;
      startedBacklogToken?: string;
      nextBacklogToken?: string;
      backlogIncomplete: boolean;
      resetExpiredBacklogToken: boolean;
      nextHeadGapToken?: string;
      headIncomplete: boolean;
      entries: Array<{ msg: FeishuRawMessage; fromHead: boolean; status: 'ok' | 'deferred' | 'failed' }>;
    }
    const trackers: ChatCommitTracker[] = [];

    for (const chat of chats) {
      const cursorKey = `feishu:chat:${chat.chat_id}`;
      const prevCursor = parseChatCursor(this.ports.getCursor(cursorKey));

      // Skip ONLY if we have a completed cursor (no pending page gap) AND chat reports a strictly older timestamp!
      if (
        prevCursor &&
        !prevCursor.resume_page_token &&
        !prevCursor.head_resume_token &&
        chat.last_message_time !== null &&
        chat.last_message_time < prevCursor.ts
      ) {
        continue;
      }

      chatsChecked++;
      let fetched: Awaited<ReturnType<FeishuSensor['fetchDualStreamIncremental']>>;
      try {
        fetched = await this.fetchDualStreamIncremental({
          buildArgs: (pt) => {
            const args = ['im', '+chat-messages-list', '--chat-id', chat.chat_id, '--json'];
            if (pt) args.push('--page-token', pt);
            return args;
          },
          fallbackChatId: chat.chat_id,
          fallbackChatType: chat.chat_type,
          prevCursor,
          errorLabel: chat.chat_id,
        });
      } catch {
        continue;
      }

      const tracker: ChatCommitTracker = {
        cursorKey,
        prevCursor,
        hadOpenBacklog: fetched.hadOpenBacklog,
        startedBacklogToken: fetched.startedBacklogToken,
        nextBacklogToken: fetched.nextBacklogToken,
        backlogIncomplete: fetched.backlogIncomplete,
        resetExpiredBacklogToken: fetched.resetExpiredBacklogToken,
        nextHeadGapToken: fetched.nextHeadGapToken,
        headIncomplete: fetched.headIncomplete,
        entries: [],
      };
      trackers.push(tracker);

      for (const { msg, fromHead } of fetched.items) {
        if (!msg.chat_type && chat.chat_type) {
          msg.chat_type = chat.chat_type;
        }
        const entry: { msg: FeishuRawMessage; fromHead: boolean; status: 'ok' | 'deferred' | 'failed' } = {
          msg,
          fromHead,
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
          break;
        }
      }
    }

    // Flush batched L1 triage BEFORE committing contiguous cursors!
    const triaged = await this.flushAmbiguousBatch(ambiguousBatch);

    for (const tracker of trackers) {
      this.commitDualStreamCursor(tracker);
    }

    return { chatsChecked, messagesProcessed, triaged };
  }

  /**
   * L0 120s sweep: @me search + starred/flagged handoff + VIP feed group refresh.
   */
  async sweepAtMeAndFlags(): Promise<{ atMeCount: number; flaggedCount: number }> {
    await this.refreshVipFeedGroup().catch(() => {});

    const ambiguousBatch: DeferredAmbiguousItem[] = [];
    let atMeCount = 0;
    let flaggedCount = 0;

    const atMeCursorKey = 'feishu:at_me:last_time';
    const prevAtMeCursor = parseChatCursor(this.ports.getCursor(atMeCursorKey));
    const atMeEntries: Array<{ msg: FeishuRawMessage; fromHead: boolean; status: 'ok' | 'deferred' | 'failed' }> = [];
    let atMeFetched: Awaited<ReturnType<FeishuSensor['fetchDualStreamIncremental']>> | null = null;

    try {
      atMeFetched = await this.fetchDualStreamIncremental({
        buildArgs: (pt) => {
          const args = ['im', '+messages-search', '--is-at-me', '--json'];
          if (pt) args.push('--page-token', pt);
          return args;
        },
        prevCursor: prevAtMeCursor,
        stopOnlyWhenPurelyOlder: true,
        errorLabel: 'at_me_search',
      });

      for (const { msg, fromHead } of atMeFetched.items) {
        msg.is_at_me = true;
        const entry: { msg: FeishuRawMessage; fromHead: boolean; status: 'ok' | 'deferred' | 'failed' } = {
          msg,
          fromHead,
          status: 'ok',
        };
        atMeEntries.push(entry);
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
          break;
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

    // R33 P1-5, P1-6, R34 P1-3 & R36 P0-4/P1-6: Commit `feishu:at_me:last_time` ONLY AFTER `flushAmbiguousBatch`
    // using dual-stream head + backlog cursor semantics!
    if (atMeFetched) {
      this.commitDualStreamCursor({
        cursorKey: atMeCursorKey,
        prevCursor: prevAtMeCursor,
        hadOpenBacklog: atMeFetched.hadOpenBacklog,
        startedBacklogToken: atMeFetched.startedBacklogToken,
        nextBacklogToken: atMeFetched.nextBacklogToken,
        backlogIncomplete: atMeFetched.backlogIncomplete,
        resetExpiredBacklogToken: atMeFetched.resetExpiredBacklogToken,
        nextHeadGapToken: atMeFetched.nextHeadGapToken,
        headIncomplete: atMeFetched.headIncomplete,
        entries: atMeEntries,
      });
    }

    return { atMeCount, flaggedCount };
  }

  /**
   * P1-05: Uses verified `--feed-group-id` flag and reads `feed_id` (plus fallback IDs) from items.
   */
  async refreshVipFeedGroup(): Promise<void> {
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
      await this.ports.onSelfReply(msg.chat_id, msg.message_id);
      this.markProcessed(msg.message_id);
      return true;
    }

    const activeWaits = this.getActiveWaitsForChat(msg.chat_id);
    const matchedWait = this.selectMatchingWait(msg, activeWaits);
    if (matchedWait) {
      // R3-16: Do NOT delete a matched wait immediately upon enqueueing its continuation!
      // Only finalize via `consumeWait` if the handler explicitly returned `{ finalized: true }`
      // (durable lane handlers in `main.ts` finalize/delete the wait ONLY upon typed success).
      const waitRes = await this.ports.onWaitReply(matchedWait, msg.text, msg.message_id);
      if (waitRes && typeof waitRes === 'object' && waitRes.finalized === true) {
        this.ports.consumeWait?.(matchedWait.job_id);
      }
      this.markProcessed(msg.message_id);
      return true;
    }

    if (this.triggers.soc.chats.includes(msg.chat_id)) {
      const alert = parseSocAlertMessage(msg, this.triggers.soc);
      await this.ports.onSocAlert(alert);
      this.markProcessed(msg.message_id);
      return true;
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
    const isVip = this.vipIds.has(msg.chat_id) || this.vipIds.has(msg.sender_id);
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
