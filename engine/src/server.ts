import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, resolve, sep } from 'node:path';
import type { AttentionEngine } from './attention.js';
import type { EventBus } from './bus.js';
import type { CardStore } from './cards.js';
import { formatDay, type SpyDb } from './db.js';
import type { ActionExecutor, ExtendedContinuationHandler } from './execute.js';
import type {
  Card,
  CardChannel,
  CardState,
  ExecuteRequest,
  GrantKind,
  NotifierPort,
  TranscriptEntry,
  UserStateSnapshot,
  WhisperEntry,
  WhisperKind,
} from './types.js';

export type HandoffStreamer = (
  threadId: string,
  text: string,
  cwd: string,
  onChunk: (chunk: string) => void,
) => Promise<{ ok: boolean; output?: string; error?: string }>;

export interface EarMeetingStatus {
  meeting_id?: string;
  ok: boolean;
  alert?: string;
  ended?: boolean;
  updated_at: number;
}

export interface SpyServerDeps {
  db: SpyDb;
  bus: EventBus;
  cards: CardStore;
  attention: AttentionEngine;
  executor: ActionExecutor;
  webDir?: string;
  notifier?: NotifierPort;
  meetingApps?: string[];
  continuation?: ExtendedContinuationHandler;
  handoffStreamer?: HandoffStreamer;
  onMeetingEnded?: (meetingId: string) => Promise<boolean | void> | boolean | void;
  onUserStateChanged?: (prev: UserStateSnapshot, next: UserStateSnapshot) => Promise<void> | void;
  heartbeatMs?: number;
  now?: () => number;
}

export interface SpyHttpServer {
  server: Server;
  reportEarStatus(update: {
    meeting_id?: string;
    ok: boolean;
    alert?: string;
    ended?: boolean;
    updated_at?: number;
  }): { ear_alert: boolean; meeting_id?: string };
  listen(host?: string, port?: number): Promise<{ host: string; port: number; url: string }>;
  close(): Promise<void>;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const WHISPER_ICON_BY_KIND: Record<WhisperKind, '⚡' | '❓' | '👤' | '🎯'> = {
  conflict: '⚡',
  gap: '❓',
  owner: '👤',
  mentioned: '🎯',
};

const HUMAN_VIAS = new Set(['mac', 'web', 'feishu']);
const MAX_BODY_BYTES = 4 * 1024 * 1024;

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(
  res: ServerResponse,
  status: number,
  text: string,
  contentType = 'text/plain; charset=utf-8',
): void {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolvePromise({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolvePromise({});
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          resolvePromise(parsed as Record<string, unknown>);
        } else {
          reject(new Error('JSON body must be an object'));
        }
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function parseListParam<T extends string>(raw: string | null): T[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean) as T[];
  return items.length > 0 ? items : undefined;
}

export function createSpyServer(deps: SpyServerDeps): SpyHttpServer {
  const startedAt = Date.now();
  const now = deps.now ?? (() => Date.now());
  const heartbeatMs = deps.heartbeatMs ?? 15_000;
  const resolvedWebDir = deps.webDir ? resolve(deps.webDir) : null;
  const sseClients = new Set<{ res: ServerResponse; cleanup: () => void }>();

  // P1-18 & R3-30: Single authoritative per-meeting ear status store for HTTP reports,
  // unexpected capture child exits (`onEarExited`), and meeting-end events!
  const earStatusByMeeting = new Map<string, EarMeetingStatus>();
  let latestUnscopedEarStatus: EarMeetingStatus | null = null;
  let latestEarStatus: EarMeetingStatus | null = null;

  const computeGlobalEarAlert = (): {
    earAlert: boolean;
    activeAlert: EarMeetingStatus | null;
    activeAlerts: EarMeetingStatus[];
  } => {
    const activeAlerts: EarMeetingStatus[] = [];
    for (const entry of earStatusByMeeting.values()) {
      if (!entry.ended && !entry.ok) {
        activeAlerts.push(entry);
      }
    }
    if (latestUnscopedEarStatus && !latestUnscopedEarStatus.ended && !latestUnscopedEarStatus.ok) {
      activeAlerts.push(latestUnscopedEarStatus);
    }
    activeAlerts.sort((a, b) => b.updated_at - a.updated_at);
    return {
      earAlert: activeAlerts.length > 0,
      activeAlert: activeAlerts[0] ?? null,
      activeAlerts,
    };
  };

  /**
   * R3-30: Single unified status update path for ALL ear sources (`POST /api/ear/status`,
   * unexpected `onEarExited`, and meeting end). Derives global `ear_alert` across ALL active
   * entries and emits `ear.status` + updated `badge`!
   */
  const reportEarStatus = (update: {
    meeting_id?: string;
    ok: boolean;
    alert?: string;
    ended?: boolean;
    updated_at?: number;
  }): { ear_alert: boolean; meeting_id?: string } => {
    const rawId = update.meeting_id?.trim() || undefined;
    const canonicalMeetingId = rawId
      ? (deps.db.findMeetingByAlias(rawId)?.id ?? rawId)
      : undefined;
    const statusEntry: EarMeetingStatus = {
      meeting_id: canonicalMeetingId,
      ok: update.ok,
      alert: update.alert,
      ended: Boolean(update.ended),
      updated_at: update.updated_at ?? now(),
    };
    latestEarStatus = statusEntry;
    if (canonicalMeetingId) {
      earStatusByMeeting.set(canonicalMeetingId, statusEntry);
    } else {
      latestUnscopedEarStatus = statusEntry;
    }

    const derived = computeGlobalEarAlert();
    deps.cards.setEarAlert(derived.earAlert);
    deps.bus.emit({
      type: 'ear.status',
      meeting_id: canonicalMeetingId,
      ok: statusEntry.ok,
      alert: statusEntry.alert,
    });
    return { ear_alert: derived.earAlert, meeting_id: canonicalMeetingId };
  };

  const serveStatic = (pathname: string, res: ServerResponse): boolean => {
    if (!resolvedWebDir) return false;
    let relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    try {
      relPath = decodeURIComponent(relPath);
    } catch {
      sendText(res, 400, 'Bad Request');
      return true;
    }

    const targetPath = resolve(resolvedWebDir, relPath);
    if (targetPath !== resolvedWebDir && !targetPath.startsWith(resolvedWebDir + sep)) {
      sendText(res, 403, 'Forbidden');
      return true;
    }

    if (!existsSync(targetPath) || !statSync(targetPath).isFile()) {
      return false;
    }

    const ext = extname(targetPath).toLowerCase();
    const mime = MIME_TYPES[ext] ?? 'application/octet-stream';
    const data = readFileSync(targetPath);
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': ext === '.html' || ext === '.js' ? 'no-cache' : 'public, max-age=300',
    });
    res.end(data);
    return true;
  };

  const server = createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        });
        res.end();
        return;
      }

      // 1. GET /api/health (P1-18, R3-30 & P1-19)
      if (method === 'GET' && pathname === '/api/health') {
        const badge = deps.cards.getBadgeCounts();
        const derived = computeGlobalEarAlert();
        sendJson(res, 200, {
          ok: true,
          uptime_s: Math.floor((Date.now() - startedAt) / 1000),
          db_tables: deps.db.listTables().length,
          sse_clients: sseClients.size,
          badge,
          ear_alert: derived.earAlert,
          ear_status: derived.activeAlert ?? latestEarStatus,
          ear_status_by_meeting: Object.fromEntries(earStatusByMeeting.entries()),
          delivery: deps.attention.getDeliveryConfig(),
          meeting: {
            apps: deps.meetingApps ?? ['Lark', 'Feishu', 'zoom.us'],
          },
        });
        return;
      }

      // 2. GET /api/stream (SSE with heartbeat; replays all active ear warnings from the unified map)
      if (method === 'GET' && pathname === '/api/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });

        const writeEvent = (eventType: string, data: unknown): void => {
          if (res.writableEnded || res.destroyed) return;
          res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        res.write(': connected\n\n');
        writeEvent('badge', { type: 'badge', counts: deps.cards.getBadgeCounts() });
        const derived = computeGlobalEarAlert();
        for (const activeWarn of derived.activeAlerts) {
          writeEvent('ear.status', {
            type: 'ear.status',
            meeting_id: activeWarn.meeting_id,
            ok: false,
            alert: activeWarn.alert,
          });
        }

        const unsubscribe = deps.bus.subscribe((event) => {
          writeEvent(event.type, event);
        });

        const heartbeat = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) {
            res.write(': ping\n\n');
          }
        }, heartbeatMs);
        heartbeat.unref?.();

        const clientEntry = {
          res,
          cleanup: () => {
            clearInterval(heartbeat);
            unsubscribe();
            sseClients.delete(clientEntry);
          },
        };
        sseClients.add(clientEntry);

        req.on('close', clientEntry.cleanup);
        res.on('close', clientEntry.cleanup);
        return;
      }

      // 3. GET /api/cards (?channel=&state=)
      if (method === 'GET' && pathname === '/api/cards') {
        const channels = parseListParam<CardChannel>(url.searchParams.get('channel'));
        const states = parseListParam<CardState>(url.searchParams.get('state'));
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw ? Math.max(1, Math.min(500, Number(limitRaw) || 200)) : 200;
        const cards = deps.cards.list({ channel: channels, state: states, limit });
        sendJson(res, 200, {
          cards,
          badge: deps.cards.getBadgeCounts(),
        });
        return;
      }

      // 4. GET /api/cards/:key/diff or /cards/:key/diff
      const diffMatch = pathname.match(/^\/(?:api\/)?cards\/([^/]+)\/diff$/);
      if (method === 'GET' && diffMatch?.[1]) {
        const key = decodeURIComponent(diffMatch[1]);
        const card = deps.cards.get(key);
        if (!card) {
          sendJson(res, 404, { ok: false, error: 'Card not found' });
          return;
        }
        sendText(res, 200, card.detail.diff ?? '');
        return;
      }

      // 5. GET /api/cards/:key
      const cardMatch = pathname.match(/^\/api\/cards\/(.+)$/);
      if (method === 'GET' && cardMatch?.[1]) {
        const key = decodeURIComponent(cardMatch[1]);
        const card = deps.cards.get(key);
        if (!card) {
          sendJson(res, 404, { ok: false, error: 'Card not found' });
          return;
        }
        sendJson(res, 200, card);
        return;
      }

      // 6. POST /api/execute (P0-02: reject via:grant with 400; P0-01: 409 on superseded)
      if (method === 'POST' && pathname === '/api/execute') {
        const body = await readJsonBody(req);
        const threadKey = typeof body.thread_key === 'string' ? body.thread_key : '';
        const choice = typeof body.choice === 'string' ? body.choice : '';
        if (!threadKey || !choice) {
          sendJson(res, 400, { ok: false, error: 'thread_key and choice are required' });
          return;
        }
        if (body.via !== undefined && (typeof body.via !== 'string' || !HUMAN_VIAS.has(body.via))) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_decision_via: public /api/execute accepts only via in [mac, web, feishu]',
          });
          return;
        }
        const execReq: ExecuteRequest = {
          thread_key: threadKey,
          choice,
          payload_sha: typeof body.payload_sha === 'string' ? body.payload_sha : undefined,
          edits:
            body.edits && typeof body.edits === 'object' && !Array.isArray(body.edits)
              ? (body.edits as ExecuteRequest['edits'])
              : undefined,
          via: (body.via ?? 'web') as 'mac' | 'web' | 'feishu',
        };
        const result = await deps.executor.execute(execReq);
        const status = result.superseded ? 409 : 200;
        sendJson(res, status, result);
        return;
      }

      // 7. POST /api/handoff
      if (method === 'POST' && pathname === '/api/handoff') {
        const body = await readJsonBody(req);
        const threadKey = typeof body.thread_key === 'string' ? body.thread_key : '';
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!threadKey || !text) {
          sendJson(res, 400, { ok: false, error: 'thread_key and text are required' });
          return;
        }
        const card = deps.cards.get(threadKey);
        if (!card) {
          sendJson(res, 404, { ok: false, error: 'Card not found' });
          return;
        }
        const threadId = card.codex_thread;
        if (!threadId) {
          sendJson(res, 400, { ok: false, error: 'Card has no codex_thread to resume' });
          return;
        }
        if (!deps.handoffStreamer) {
          sendJson(res, 501, { ok: false, error: 'Handoff streamer not configured' });
          return;
        }
        const cwd = card.detail.worktree_path ?? card.detail.repo_path ?? process.cwd();
        const chunks: string[] = [];
        const resStream = await deps.handoffStreamer(threadId, text, cwd, (chunk) => {
          chunks.push(chunk);
          deps.bus.emit({
            type: 'handoff.chunk',
            thread_key: threadKey,
            chunk,
            done: false,
          });
        });
        deps.bus.emit({
          type: 'handoff.chunk',
          thread_key: threadKey,
          chunk: '',
          done: true,
        });
        sendJson(res, resStream.ok ? 200 : 500, {
          ok: resStream.ok,
          thread_key: threadKey,
          codex_thread: threadId,
          output: resStream.output ?? chunks.join(''),
          error: resStream.error,
        });
        return;
      }

      // 8. POST /api/grant (P0-02 & R2-01)
      if (method === 'POST' && pathname === '/api/grant') {
        const body = await readJsonBody(req);
        const threadKey = typeof body.thread_key === 'string' ? body.thread_key.trim() : '';
        let kind = typeof body.kind === 'string' ? body.kind : '';
        let target = typeof body.target === 'string' ? body.target : '';

        if (threadKey) {
          const reqPayloadSha = typeof body.payload_sha === 'string' ? body.payload_sha.trim() : '';
          if (!reqPayloadSha) {
            sendJson(res, 400, {
              ok: false,
              error: 'missing_payload_sha: displayed card revision payload_sha is required when granting from a card',
            });
            return;
          }
          const card = deps.cards.get(threadKey);
          if (!card) {
            sendJson(res, 404, { ok: false, error: `Card not found: ${threadKey}` });
            return;
          }
          if (card.state !== 'open' || card.payload_sha !== reqPayloadSha) {
            sendJson(res, 409, {
              ok: false,
              superseded: true,
              error: 'stale_or_closed_card',
              card,
            });
            return;
          }
          if (!card.detail.grant_candidate) {
            sendJson(res, 400, {
              ok: false,
              error: `Card "${threadKey}" has no engine-derived grant_candidate`,
            });
            return;
          }
          const cand = card.detail.grant_candidate;
          if ((kind && kind !== cand.kind) || (target && target !== cand.target)) {
            sendJson(res, 400, {
              ok: false,
              error: 'Grant scope mismatch with engine card grant_candidate',
            });
            return;
          }
          kind = cand.kind;
          target = cand.target;
        }

        if (!kind || !target) {
          sendJson(res, 400, { ok: false, error: 'kind and target (or thread_key) are required' });
          return;
        }

        try {
          const grant = deps.executor.grant(kind, target, {
            ttlDays: typeof body.ttl_days === 'number' ? body.ttl_days : undefined,
            dailyCap: typeof body.daily_cap === 'number' ? body.daily_cap : undefined,
          });
          if (threadKey) {
            deps.cards.clearGrantOffer(threadKey);
          }
          sendJson(res, 200, { ok: true, grant });
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      // 9. DELETE /api/grant
      if (method === 'DELETE' && pathname === '/api/grant') {
        const body = await readJsonBody(req);
        const kind = (url.searchParams.get('kind') ??
          (typeof body.kind === 'string' ? body.kind : '')) as GrantKind;
        const target =
          url.searchParams.get('target') ?? (typeof body.target === 'string' ? body.target : '');
        if (!kind || !target) {
          sendJson(res, 400, { ok: false, error: 'kind and target are required' });
          return;
        }
        const revoked = deps.executor.revokeGrant(kind, target);
        sendJson(res, 200, { ok: true, revoked });
        return;
      }

      // 10. GET /api/grants
      if (method === 'GET' && pathname === '/api/grants') {
        const includeExpired = url.searchParams.get('all') === '1';
        const grants = deps.db.listGrants({ activeOnly: !includeExpired, now: now() });
        sendJson(res, 200, { grants });
        return;
      }

      // 11. POST /api/undo/:ledger_id (P1-12 & R3-21: 409 on execution_in_progress / undo_in_progress / partial_undone)
      const undoMatch = pathname.match(/^\/api\/undo\/([^/]+)$/);
      if (method === 'POST' && undoMatch?.[1]) {
        const ledgerId = decodeURIComponent(undoMatch[1]);
        const result = await deps.executor.undo(ledgerId);
        const status = result.ok
          ? 200
          : result.ledger?.outcome === 'partial_undone' ||
              result.error === 'undo_in_progress' ||
              result.error === 'execution_in_progress'
            ? 409
            : 400;
        sendJson(res, status, result);
        return;
      }

      // 12. GET /api/ledger
      if (method === 'GET' && pathname === '/api/ledger') {
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw ? Math.max(1, Math.min(500, Number(limitRaw) || 100)) : 100;
        const ledger = deps.db.listLedger(limit);
        sendJson(res, 200, { ledger });
        return;
      }

      // 13. POST /api/state (P1-14, P1-19 & R3-31)
      if (method === 'POST' && pathname === '/api/state') {
        const body = await readJsonBody(req);
        const patch: Partial<Omit<UserStateSnapshot, 'updated_at'>> = {};
        if (typeof body.idle === 'number') patch.idle = body.idle;
        if (typeof body.front_app === 'string') patch.front_app = body.front_app;
        if (typeof body.mic_busy === 'boolean') patch.mic_busy = body.mic_busy;
        if (typeof body.locked === 'boolean') patch.locked = body.locked;
        if (typeof body.focus === 'string') patch.focus = body.focus;
        if (typeof body.in_meeting === 'boolean') patch.in_meeting = body.in_meeting;
        if (typeof body.can_notify === 'boolean') patch.can_notify = body.can_notify;
        const ts = now();
        const prevState = deps.db.getUserState();
        const state = deps.db.setUserState(patch, ts);
        if (deps.onUserStateChanged) {
          try {
            await deps.onUserStateChanged(prevState, state);
          } catch {
            // Do not fail Mac heartbeat response if ear launch fails.
          }
        }
        sendJson(res, 200, {
          ok: true,
          state,
          delivery: deps.attention.selectDeliveryTarget(state, ts),
        });
        return;
      }

      // 14. GET /api/state
      if (method === 'GET' && pathname === '/api/state') {
        const state = deps.db.getUserState();
        sendJson(res, 200, {
          state,
          delivery: deps.attention.selectDeliveryTarget(state, now()),
        });
        return;
      }

      // 15. GET /api/attention
      if (method === 'GET' && pathname === '/api/attention') {
        const ts = now();
        const day = url.searchParams.get('day') ?? formatDay(ts);
        const evening = deps.attention.formatEveningLedger(day);
        const calibration = deps.attention.getCalibrationStatus(ts);
        sendJson(res, 200, {
          day,
          summary: deps.db.getAttentionDaySummary(day),
          ledger_text: evening.text,
          evening_ledger: evening.text,
          stats: evening.stats,
          calibration,
          delivery: deps.attention.selectDeliveryTarget(undefined, ts),
        });
        return;
      }

      // 16. Meeting routes
      const meetingPostMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/(whisper|transcript|bookmark)$/);
      if (method === 'POST' && meetingPostMatch?.[1] && meetingPostMatch[2]) {
        const rawMeetingId = decodeURIComponent(meetingPostMatch[1]);
        const meetingId = deps.db.findMeetingByAlias(rawMeetingId)?.id ?? rawMeetingId;
        const sub = meetingPostMatch[2];
        const body = await readJsonBody(req);

        if (sub === 'whisper') {
          const kindRaw = typeof body.kind === 'string' ? body.kind : 'gap';
          const kind: WhisperKind =
            kindRaw === 'conflict' || kindRaw === 'gap' || kindRaw === 'owner' || kindRaw === 'mentioned'
              ? kindRaw
              : 'gap';
          const icon =
            body.icon === '⚡' || body.icon === '❓' || body.icon === '👤' || body.icon === '🎯'
              ? body.icon
              : WHISPER_ICON_BY_KIND[kind];
          const text = typeof body.text === 'string' ? body.text : '';
          if (!text) {
            sendJson(res, 400, { ok: false, error: 'whisper text is required' });
            return;
          }
          const whisperInput: Omit<WhisperEntry, 'id'> = {
            meeting_id: meetingId,
            kind,
            icon,
            text,
            source_quote: typeof body.source_quote === 'string' ? body.source_quote : undefined,
            topic: typeof body.topic === 'string' ? body.topic : '',
            confidence: typeof body.confidence === 'number' ? body.confidence : 0.9,
            latency_ms: typeof body.latency_ms === 'number' ? body.latency_ms : 0,
            bookmarked: Boolean(body.bookmarked),
            created_at: typeof body.created_at === 'number' ? body.created_at : now(),
          };
          const saved = deps.db.addWhisper(whisperInput);
          deps.bus.emit({ type: 'whisper', meeting_id: meetingId, whisper: saved });

          if (saved.kind === 'mentioned' && deps.notifier) {
            try {
              await deps.notifier.sendWatchNudge(`${saved.icon} ${saved.text}`);
            } catch {
              // Do not fail whisper ingestion on notifier failure.
            }
          }

          sendJson(res, 200, { ok: true, whisper: saved });
          return;
        }

        if (sub === 'transcript') {
          const text = typeof body.text === 'string' ? body.text : '';
          if (!text) {
            sendJson(res, 400, { ok: false, error: 'transcript text is required' });
            return;
          }
          const track = body.track === 'me' ? 'me' : 'them';
          const ts = now();
          const entryInput: Omit<TranscriptEntry, 'id'> = {
            meeting_id: meetingId,
            track,
            speaker: typeof body.speaker === 'string' ? body.speaker : undefined,
            text,
            confidence: typeof body.confidence === 'number' ? body.confidence : 1,
            started_at: typeof body.started_at === 'number' ? body.started_at : ts,
            ended_at: typeof body.ended_at === 'number' ? body.ended_at : ts,
          };
          const saved = deps.db.addTranscript(entryInput);
          deps.bus.emit({ type: 'transcript', meeting_id: meetingId, entry: saved });
          sendJson(res, 200, { ok: true, entry: saved });
          return;
        }

        if (sub === 'bookmark') {
          const whisperId =
            typeof body.whisper_id === 'number' && Number.isFinite(body.whisper_id)
              ? body.whisper_id
              : undefined;
          let bookmarked = deps.db.bookmarkWhisper(meetingId, whisperId);
          if (!bookmarked && typeof body.text === 'string' && body.text.trim().length > 0) {
            const kindRaw = typeof body.kind === 'string' ? body.kind : 'gap';
            const kind: WhisperKind =
              kindRaw === 'conflict' || kindRaw === 'gap' || kindRaw === 'owner' || kindRaw === 'mentioned'
                ? kindRaw
                : 'gap';
            bookmarked = deps.db.addWhisper({
              meeting_id: meetingId,
              kind,
              icon: WHISPER_ICON_BY_KIND[kind],
              text: body.text.trim(),
              source_quote: typeof body.source_quote === 'string' ? body.source_quote : undefined,
              topic: typeof body.topic === 'string' ? body.topic : '',
              confidence: 1,
              latency_ms: 0,
              bookmarked: true,
              created_at: now(),
            });
          }
          if (!bookmarked) {
            sendJson(res, 404, { ok: false, error: 'No whisper found to bookmark' });
            return;
          }
          sendJson(res, 200, { ok: true, whisper: bookmarked });
          return;
        }
      }

      const meetingGetMatch = pathname.match(/^\/api\/meeting\/([^/]+)$/);
      if (method === 'GET' && meetingGetMatch?.[1]) {
        const rawMeetingId = decodeURIComponent(meetingGetMatch[1]);
        const canonicalId = deps.db.findMeetingByAlias(rawMeetingId)?.id ?? rawMeetingId;
        const details = deps.db.getMeetingDetails(canonicalId);
        sendJson(res, 200, {
          ...details,
          ear_status: earStatusByMeeting.get(canonicalId) ?? null,
        });
        return;
      }

      // 17. POST /api/ear/status (R3-30 unified per-meeting status + R3-26 SQLite digest_state)
      if (method === 'POST' && pathname === '/api/ear/status') {
        const body = await readJsonBody(req);
        const ok = body.ok === undefined ? true : Boolean(body.ok);
        const rawMeetingId =
          typeof body.meeting_id === 'string' && body.meeting_id.trim()
            ? body.meeting_id.trim()
            : undefined;
        const alert = typeof body.alert === 'string' ? body.alert : undefined;
        const ended = body.ended === true;
        const ts = now();

        const reported = reportEarStatus({
          meeting_id: rawMeetingId,
          ok,
          alert,
          ended,
          updated_at: ts,
        });
        const meetingId = reported.meeting_id;

        let digestTriggered = false;
        if (ended && meetingId) {
          deps.db.endMeeting(meetingId, ts);
          const existingMtg = deps.db.getMeeting(meetingId);
          // R32 P1-11: Only `completed` is terminal; `pending` was specifically parked for retry after child reap!
          const alreadyHandled = existingMtg?.digest_state === 'completed';
          if (!alreadyHandled && deps.onMeetingEnded) {
            try {
              const resEnded = await deps.onMeetingEnded(meetingId);
              digestTriggered = resEnded !== false;
              const afterMtg = deps.db.getMeeting(meetingId);
              if (digestTriggered && (!afterMtg || afterMtg.digest_state === 'idle')) {
                deps.db.claimMeetingDigest(meetingId, ts);
                deps.db.setMeetingDigestState(meetingId, 'completed');
              }
            } catch (err) {
              deps.db.setMeetingDigestState(meetingId, 'failed');
              throw err;
            }
          }
        }

        sendJson(res, 200, {
          ok: true,
          ear_alert: reported.ear_alert,
          ended,
          digest_triggered: digestTriggered,
        });
        return;
      }

      // 18. POST /api/spec/start
      if (method === 'POST' && pathname === '/api/spec/start') {
        const body = await readJsonBody(req);
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        if (!title) {
          sendJson(res, 400, { ok: false, error: 'title is required' });
          return;
        }
        const payload = {
          title,
          source_url: typeof body.source_url === 'string' ? body.source_url : undefined,
          description: typeof body.description === 'string' ? body.description : undefined,
          service_id: typeof body.service_id === 'string' ? body.service_id : undefined,
        };
        let card: Card;
        if (deps.continuation?.onStartSpec) {
          card = await deps.continuation.onStartSpec(payload);
        } else {
          const slug = `spec:${now()}`;
          card = await deps.cards.upsert({
            thread_key: slug,
            type: 'choose',
            channel: 'decide',
            lines: [
              `【需求·${title.slice(0, 18)}】已创建，等待澄清`,
              payload.source_url ? `来源：${payload.source_url}` : '来源：手工发起',
              '已做：已排队进入 Grill 澄清流程',
              payload.description ? payload.description.slice(0, 60) : '待启动无头 grill-with-docs',
              '因为：用户主动发起 S5 需求流水线',
            ],
            buttons: [{ id: 'dismiss', label: '取消', action: 'dismiss' }],
            detail: {
              scenario: 's5_spec',
              service_id: payload.service_id,
              meego_url: payload.source_url,
            },
          });
        }
        sendJson(res, 200, { ok: true, card });
        return;
      }

      // 19. Unknown /api/* route
      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { ok: false, error: `Unknown API route: ${method} ${pathname}` });
        return;
      }

      // 20. Static PWA files under webDir (strict traversal guard on raw + decoded paths)
      const rawPathOnly = (req.url ?? '/').split('?')[0] ?? '/';
      if (/(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(rawPathOnly)) {
        sendText(res, 403, 'Forbidden');
        return;
      }
      if (method === 'GET' && serveStatic(pathname, res)) {
        return;
      }

      sendText(res, 404, 'Not Found');
    })().catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  return {
    server,
    reportEarStatus,
    listen(host = '127.0.0.1', port = 7788) {
      return new Promise((resolvePromise, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const addr = server.address() as AddressInfo;
          resolvePromise({
            host: addr.address,
            port: addr.port,
            url: `http://${addr.address}:${addr.port}`,
          });
        });
      });
    },
    close() {
      for (const client of [...sseClients]) {
        client.cleanup();
        try {
          client.res.end();
        } catch {
          // Ignore errors when closing client streams.
        }
      }
      return new Promise((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    },
  };
}
