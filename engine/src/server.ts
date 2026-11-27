import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, resolve, sep } from 'node:path';
import type { AttentionEngine } from './attention.js';
import type { EventBus } from './bus.js';
import type { CardStore } from './cards.js';
import { formatDay, type SpyDb } from './db.js';
import type { ActionExecutor } from './execute.js';
import type {
  Card,
  CardChannel,
  CardState,
  ExecuteRequest,
  GrantKind,
  JobContinuationHandler,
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

export interface SpyServerDeps {
  db: SpyDb;
  bus: EventBus;
  cards: CardStore;
  attention: AttentionEngine;
  executor: ActionExecutor;
  webDir?: string;
  notifier?: NotifierPort;
  continuation?: JobContinuationHandler;
  handoffStreamer?: HandoffStreamer;
  heartbeatMs?: number;
  now?: () => number;
}

export interface SpyHttpServer {
  server: Server;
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

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res: ServerResponse, status: number, text: string, contentType = 'text/plain; charset=utf-8'): void {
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

  const serveStatic = (pathname: string, res: ServerResponse): boolean => {
    if (!resolvedWebDir) return false;
    let relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    try {
      relPath = decodeURIComponent(relPath);
    } catch {
      sendText(res, 400, 'Bad Request');
      return true;
    }

    // Strict path traversal guard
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

      // CORS preflight for local clients
      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        });
        res.end();
        return;
      }

      // 1. GET /api/health
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          uptime_s: Math.floor((Date.now() - startedAt) / 1000),
          db_tables: deps.db.listTables().length,
          sse_clients: sseClients.size,
          badge: deps.cards.getBadgeCounts(),
        });
        return;
      }

      // 2. GET /api/stream (SSE with heartbeat)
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

      // 6. POST /api/execute
      if (method === 'POST' && pathname === '/api/execute') {
        const body = await readJsonBody(req);
        const threadKey = typeof body.thread_key === 'string' ? body.thread_key : '';
        const choice = typeof body.choice === 'string' ? body.choice : '';
        if (!threadKey || !choice) {
          sendJson(res, 400, { ok: false, error: 'thread_key and choice are required' });
          return;
        }
        const execReq: ExecuteRequest = {
          thread_key: threadKey,
          choice,
          edits:
            body.edits && typeof body.edits === 'object' && !Array.isArray(body.edits)
              ? (body.edits as ExecuteRequest['edits'])
              : undefined,
          via:
            body.via === 'mac' || body.via === 'web' || body.via === 'feishu' || body.via === 'grant'
              ? body.via
              : 'web',
        };
        const result = await deps.executor.execute(execReq);
        sendJson(res, 200, result);
        return;
      }

      // 7. POST /api/handoff (streams codex exec resume chunks over SSE)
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

      // 8. POST /api/grant
      if (method === 'POST' && pathname === '/api/grant') {
        const body = await readJsonBody(req);
        const kind = typeof body.kind === 'string' ? body.kind : '';
        const target = typeof body.target === 'string' ? body.target : '';
        if (!kind || !target) {
          sendJson(res, 400, { ok: false, error: 'kind and target are required' });
          return;
        }
        try {
          const grant = deps.executor.grant(kind, target, {
            ttlDays: typeof body.ttl_days === 'number' ? body.ttl_days : undefined,
            dailyCap: typeof body.daily_cap === 'number' ? body.daily_cap : undefined,
          });
          if (typeof body.thread_key === 'string' && body.thread_key) {
            deps.cards.clearGrantOffer(body.thread_key);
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
        const kind = (url.searchParams.get('kind') ?? (typeof body.kind === 'string' ? body.kind : '')) as GrantKind;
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

      // 11. POST /api/undo/:ledger_id
      const undoMatch = pathname.match(/^\/api\/undo\/([^/]+)$/);
      if (method === 'POST' && undoMatch?.[1]) {
        const ledgerId = decodeURIComponent(undoMatch[1]);
        const result = await deps.executor.undo(ledgerId);
        sendJson(res, result.ok ? 200 : 400, result);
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

      // 13. POST /api/state
      if (method === 'POST' && pathname === '/api/state') {
        const body = await readJsonBody(req);
        const patch: Partial<Omit<UserStateSnapshot, 'updated_at'>> = {};
        if (typeof body.idle === 'number') patch.idle = body.idle;
        if (typeof body.front_app === 'string') patch.front_app = body.front_app;
        if (typeof body.mic_busy === 'boolean') patch.mic_busy = body.mic_busy;
        if (typeof body.locked === 'boolean') patch.locked = body.locked;
        if (typeof body.focus === 'string') patch.focus = body.focus;
        if (typeof body.in_meeting === 'boolean') patch.in_meeting = body.in_meeting;
        const state = deps.db.setUserState(patch, now());
        sendJson(res, 200, {
          ok: true,
          state,
          delivery: deps.attention.selectDeliveryTarget(state),
        });
        return;
      }

      // 14. GET /api/state
      if (method === 'GET' && pathname === '/api/state') {
        const state = deps.db.getUserState();
        sendJson(res, 200, {
          state,
          delivery: deps.attention.selectDeliveryTarget(),
        });
        return;
      }

      // 15. GET /api/attention
      if (method === 'GET' && pathname === '/api/attention') {
        const day = url.searchParams.get('day') ?? formatDay(now());
        const evening = deps.attention.formatEveningLedger(day);
        const calibration = deps.attention.getCalibrationStatus(now());
        sendJson(res, 200, {
          day,
          summary: deps.db.getAttentionDaySummary(day),
          ledger_text: evening.text,
          evening_ledger: evening.text,
          stats: evening.stats,
          calibration,
          delivery: deps.attention.selectDeliveryTarget(),
        });
        return;
      }

      // 16. Meeting routes: POST /api/meeting/:id/{whisper,transcript,bookmark} & GET /api/meeting/:id
      const meetingPostMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/(whisper|transcript|bookmark)$/);
      if (method === 'POST' && meetingPostMatch?.[1] && meetingPostMatch[2]) {
        const meetingId = decodeURIComponent(meetingPostMatch[1]);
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

          // Only 🎯 mentioned whispers trigger Watch nudge (§9).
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
          // If client sent raw whisper text when no stored whisper matched, persist it as a bookmarked whisper.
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
        const meetingId = decodeURIComponent(meetingGetMatch[1]);
        const details = deps.db.getMeetingDetails(meetingId);
        sendJson(res, 200, details);
        return;
      }

      // 17. POST /api/ear/status
      if (method === 'POST' && pathname === '/api/ear/status') {
        const body = await readJsonBody(req);
        const ok = Boolean(body.ok);
        const meetingId = typeof body.meeting_id === 'string' ? body.meeting_id : undefined;
        const alert = typeof body.alert === 'string' ? body.alert : undefined;
        deps.cards.setEarAlert(!ok);
        deps.bus.emit({ type: 'ear.status', meeting_id: meetingId, ok, alert });
        sendJson(res, 200, { ok: true, ear_alert: !ok });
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
            buttons: [
              { id: 'dismiss', label: '取消', action: 'dismiss' },
            ],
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

      // 20. Static PWA files under webDir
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
      return new Promise((resolvePromise, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolvePromise();
        });
      });
    },
  };
}
