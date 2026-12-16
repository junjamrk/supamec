import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface LogEntry {
  ts: string;
  at: number;
  level: LogLevel;
  scope: string;
  msg: string;
  meta?: Record<string, unknown>;
}

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  fatal: 50,
};

const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB per file
const MAX_ROTATIONS = 2; // keeps engine.log, engine.log.1, engine.log.2
const RING_BUFFER_LIMIT = 400;

function formatLocalIso(tsMs: number): string {
  const d = new Date(tsMs);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absOff = Math.abs(offsetMin);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(absOff / 60))}:${pad(absOff % 60)}`
  );
}

function serializeMetaValue(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') {
    const clean = val.replace(/\s+/g, ' ').trim();
    return clean.length > 260 ? `${clean.slice(0, 260)}…` : clean;
  }
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  try {
    const s = JSON.stringify(val);
    return s.length > 260 ? `${s.slice(0, 260)}…` : s;
  } catch {
    return String(val);
  }
}

export function formatErrorMeta(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return {
      error: err.message,
      name: err.name,
      stack: (err.stack || '').split('\n').slice(0, 8).join(' | '),
    };
  }
  return { error: String(err) };
}

/**
 * Lightweight, zero-dependency, crash-safe rotating file logger for SupaMec.
 * Writes human-readable lines to `<logsDir>/engine.log`, JSONL events to `<logsDir>/engine.jsonl`,
 * crash reports to `<logsDir>/crash.log`, and keeps an in-memory ring buffer for instant `GET /api/logs`.
 */
export class SpyLogger {
  readonly logsDir: string;
  readonly logFilePath: string;
  readonly jsonlFilePath: string;
  readonly crashLogPath: string;
  private readonly mirrorToConsole: boolean;
  private readonly ring: LogEntry[] = [];
  private writeCount = 0;

  constructor(logsDir: string, opts: { mirrorToConsole?: boolean } = {}) {
    this.logsDir = logsDir;
    this.logFilePath = join(logsDir, 'engine.log');
    this.jsonlFilePath = join(logsDir, 'engine.jsonl');
    this.crashLogPath = join(logsDir, 'crash.log');
    this.mirrorToConsole = opts.mirrorToConsole ?? false;
    try {
      mkdirSync(logsDir, { recursive: true });
    } catch {
      // non-fatal
    }
  }

  private rotateIfNeeded(filePath: string): void {
    try {
      if (!existsSync(filePath)) return;
      const st = statSync(filePath);
      if (st.size < MAX_LOG_BYTES) return;
      for (let i = MAX_ROTATIONS; i >= 1; i -= 1) {
        const src = i === 1 ? filePath : `${filePath}.${i - 1}`;
        const dst = `${filePath}.${i}`;
        if (existsSync(dst)) {
          try {
            unlinkSync(dst);
          } catch {
            // ignore
          }
        }
        if (existsSync(src)) {
          renameSync(src, dst);
        }
      }
    } catch {
      // non-fatal rotation error
    }
  }

  log(level: LogLevel, scope: string, msg: string, meta?: Record<string, unknown>): LogEntry {
    const at = Date.now();
    const ts = formatLocalIso(at);
    const cleanScope = scope.trim() || 'engine';
    const entry: LogEntry = {
      ts,
      at,
      level,
      scope: cleanScope,
      msg,
      ...(meta && Object.keys(meta).length > 0 ? { meta } : {}),
    };

    this.ring.push(entry);
    if (this.ring.length > RING_BUFFER_LIMIT) {
      this.ring.splice(0, this.ring.length - RING_BUFFER_LIMIT);
    }

    const metaPairs = meta
      ? Object.entries(meta)
          .filter(([, v]) => v !== undefined && v !== null && v !== '')
          .map(([k, v]) => `${k}=${serializeMetaValue(v)}`)
          .join(' ')
      : '';
    const line = `${ts} [${level.toUpperCase()}] [${cleanScope}] ${msg}${metaPairs ? ` | ${metaPairs}` : ''}\n`;

    this.writeCount += 1;
    if (this.writeCount % 64 === 0) {
      this.rotateIfNeeded(this.logFilePath);
      this.rotateIfNeeded(this.jsonlFilePath);
    }

    try {
      mkdirSync(this.logsDir, { recursive: true });
      appendFileSync(this.logFilePath, line, 'utf8');
      appendFileSync(this.jsonlFilePath, `${JSON.stringify(entry)}\n`, 'utf8');
      if (level === 'fatal') {
        appendFileSync(this.crashLogPath, line, 'utf8');
      }
    } catch {
      // never throw from logging
    }

    if (this.mirrorToConsole && LEVEL_RANK[level] >= LEVEL_RANK.warn) {
      try {
        process.stderr.write(line);
      } catch {
        // ignore
      }
    }
    return entry;
  }

  debug(scope: string, msg: string, meta?: Record<string, unknown>): LogEntry {
    return this.log('debug', scope, msg, meta);
  }

  info(scope: string, msg: string, meta?: Record<string, unknown>): LogEntry {
    return this.log('info', scope, msg, meta);
  }

  warn(scope: string, msg: string, meta?: Record<string, unknown>): LogEntry {
    return this.log('warn', scope, msg, meta);
  }

  error(scope: string, msg: string, meta?: Record<string, unknown>): LogEntry {
    return this.log('error', scope, msg, meta);
  }

  fatal(scope: string, msg: string, meta?: Record<string, unknown>): LogEntry {
    return this.log('fatal', scope, msg, meta);
  }

  getRecentEntries(opts: { level?: LogLevel | 'all'; scope?: string; limit?: number } = {}): LogEntry[] {
    const minRank = opts.level && opts.level !== 'all' ? LEVEL_RANK[opts.level] : 0;
    const scopeFilter = opts.scope?.trim().toLowerCase() || '';
    const limit = Math.max(1, Math.min(opts.limit ?? 200, 1000));

    // Prefer in-memory ring when warm; fall back to tailing engine.jsonl on disk across restarts
    let source: LogEntry[] = this.ring;
    if (source.length < limit && existsSync(this.jsonlFilePath)) {
      try {
        const raw = readFileSync(this.jsonlFilePath, 'utf8');
        const lines = raw.trim().split(/\r?\n/).slice(-Math.max(limit * 2, 400));
        const parsed: LogEntry[] = [];
        for (const l of lines) {
          if (!l.trim()) continue;
          try {
            parsed.push(JSON.parse(l) as LogEntry);
          } catch {
            // skip malformed line
          }
        }
        if (parsed.length > source.length) {
          source = parsed;
        }
      } catch {
        // use ring
      }
    }

    const filtered = source.filter((e) => {
      if (LEVEL_RANK[e.level] < minRank) return false;
      if (scopeFilter && !e.scope.toLowerCase().includes(scopeFilter)) return false;
      return true;
    });
    return filtered.slice(-limit);
  }

  readTextTail(lines = 200): string {
    try {
      if (!existsSync(this.logFilePath)) return '';
      const raw = readFileSync(this.logFilePath, 'utf8');
      const arr = raw.split(/\r?\n/);
      return arr.slice(-Math.max(1, Math.min(lines, 2000))).join('\n');
    } catch {
      return '';
    }
  }

  readCrashTail(lines = 80): string {
    try {
      if (!existsSync(this.crashLogPath)) return '';
      const raw = readFileSync(this.crashLogPath, 'utf8');
      const arr = raw.split(/\r?\n/);
      return arr.slice(-Math.max(1, Math.min(lines, 500))).join('\n');
    } catch {
      return '';
    }
  }
}

let activeLogger: SpyLogger | null = null;

export function setGlobalLogger(logger: SpyLogger | null): void {
  activeLogger = logger;
}

export function getGlobalLogger(): SpyLogger | null {
  return activeLogger;
}

export function logInfo(scope: string, msg: string, meta?: Record<string, unknown>): void {
  activeLogger?.info(scope, msg, meta);
}

export function logWarn(scope: string, msg: string, meta?: Record<string, unknown>): void {
  activeLogger?.warn(scope, msg, meta);
}

export function logError(scope: string, msg: string, meta?: Record<string, unknown>): void {
  activeLogger?.error(scope, msg, meta);
}

export function installProcessErrorHooks(logger: SpyLogger): () => void {
  const onUncaught = (err: Error) => {
    logger.fatal('process', 'Uncaught exception — engine crashing or unstable', formatErrorMeta(err));
  };
  const onRejection = (reason: unknown) => {
    logger.error('process', 'Unhandled promise rejection', formatErrorMeta(reason));
  };
  const onWarning = (warning: Error) => {
    logger.warn('process', `Node warning: ${warning.name}`, { message: warning.message });
  };
  const onExit = (code: number) => {
    logger.info('process', 'Engine process exiting', { pid: process.pid, code });
  };

  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onRejection);
  process.on('warning', onWarning);
  process.on('exit', onExit);

  return () => {
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onRejection);
    process.off('warning', onWarning);
    process.off('exit', onExit);
  };
}
