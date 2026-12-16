import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { SpyDb } from '../db.js';

export interface IsolatedCodexHomeResult {
  codexHomeDir: string;
  sourceCodexHomeDir: string;
  linkedFiles: string[];
  materializedConfigPath?: string;
  purgedShadowMemoryFiles?: string[];
}

const SAFE_AUTH_AND_CONFIG_FILES = ['auth.json'] as const;

const SHADOW_MEMORY_PATTERNS: readonly RegExp[] = [
  /^memories(?:_v\d+)?(?:_\d+)?\.sqlite(?:-shm|-wal|-journal)?$/i,
  /^memories_v\d+$/i,
  /^memories.*\.sqlite(?:-shm|-wal|-journal)?$/i,
];

function upsertTomlSection(
  toml: string,
  sectionName: string,
  assignments: ReadonlyArray<readonly [string, string]>,
): string {
  const lines = toml.length > 0 ? toml.replace(/\r\n/g, '\n').split('\n') : [];
  const headerRe = new RegExp(`^\\s*\\[${sectionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]\\s*(?:#.*)?$`);
  const anySectionRe = /^\s*\[[^\]]+\]\s*(?:#.*)?$/;

  let sectionStart = -1;
  let sectionEnd = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (sectionStart === -1) {
      if (headerRe.test(line)) sectionStart = i;
    } else if (anySectionRe.test(line)) {
      sectionEnd = i;
      break;
    }
  }

  if (sectionStart === -1) {
    const trimmed = toml.trimEnd();
    const block = [`[${sectionName}]`, ...assignments.map(([k, v]) => `${k} = ${v}`)].join('\n');
    return trimmed.length > 0 ? `${trimmed}\n\n${block}\n` : `${block}\n`;
  }

  const bodyLines = lines.slice(sectionStart + 1, sectionEnd);
  const seenKeys = new Set<string>();
  const updatedBody: string[] = [];

  for (const line of bodyLines) {
    let replaced = false;
    for (const [key, value] of assignments) {
      const keyRe = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
      if (keyRe.test(line)) {
        if (!seenKeys.has(key)) {
          updatedBody.push(`${key} = ${value}`);
          seenKeys.add(key);
        }
        replaced = true;
        break;
      }
    }
    if (!replaced) updatedBody.push(line);
  }

  for (const [key, value] of assignments) {
    if (!seenKeys.has(key)) {
      let insertAt = updatedBody.length;
      while (insertAt > 0 && updatedBody[insertAt - 1]!.trim() === '') insertAt--;
      updatedBody.splice(insertAt, 0, `${key} = ${value}`);
    }
  }

  return `${[...lines.slice(0, sectionStart + 1), ...updatedBody, ...lines.slice(sectionEnd)].join('\n').replace(/\n+$/, '')}\n`;
}

function materializeIsolatedCodexConfig(codexHomeDir: string): string {
  const configPath = join(codexHomeDir, 'config.toml');
  let existing = '';
  try {
    const st = lstatSync(configPath);
    if (st.isSymbolicLink()) {
      // Never symlink ~/.codex/config.toml (it enables memories=true / shadow memory split).
      unlinkSync(configPath);
    } else if (st.isFile()) {
      existing = readFileSync(configPath, 'utf8');
    }
  } catch {
    // config.toml does not exist yet
  }
  const base =
    existing.trim().length > 0
      ? existing
      : '# Managed by SupaMec (isolated CODEX_HOME; ~/.codex/config.toml is never symlinked or modified)\n';
  const withFeatures = upsertTomlSection(base, 'features', [['memories', 'false']]);
  const next = upsertTomlSection(withFeatures, 'memories', [
    ['generate_memories', 'false'],
    ['use_memories', 'false'],
  ]);
  writeFileSync(configPath, next, { encoding: 'utf8', mode: 0o600 });
  chmodSync(configPath, 0o600);
  return configPath;
}

function purgeIsolatedShadowMemory(codexHomeDir: string): string[] {
  const removed: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(codexHomeDir);
  } catch {
    return removed;
  }
  for (const name of entries) {
    if (!SHADOW_MEMORY_PATTERNS.some((re) => re.test(name))) continue;
    const full = join(codexHomeDir, name);
    try {
      rmSync(full, { recursive: true, force: true });
      removed.push(full);
    } catch {
      // best-effort cleanup
    }
  }
  return removed;
}

/**
 * Ensures `supamec` runs Codex inside an isolated `CODEX_HOME` (default `~/.supamec/codex-home`)
 * that symlinks ONLY `auth.json` from `~/.codex` and materializes an isolated `0600` `config.toml`
 * with shadow memory disabled (`memories = false`, `generate_memories = false`, `use_memories = false`),
 * so internal background turns NEVER write rollout files or shadow memories into `~/.codex`.
 */
export function ensureIsolatedCodexHome(opts: {
  stateDir?: string;
  isolatedHomeDir?: string;
  sourceCodexHomeDir?: string;
} = {}): IsolatedCodexHomeResult {
  const sourceCodexHomeDir = resolve(opts.sourceCodexHomeDir ?? join(homedir(), '.codex'));
  const codexHomeDir = resolve(
    opts.isolatedHomeDir ?? join(opts.stateDir ?? join(homedir(), '.supamec'), 'codex-home'),
  );
  mkdirSync(codexHomeDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(codexHomeDir, 'sessions'), { recursive: true, mode: 0o700 });

  const linkedFiles: string[] = [];
  let materializedConfigPath: string | undefined;
  let purgedShadowMemoryFiles: string[] = [];

  if (codexHomeDir !== sourceCodexHomeDir) {
    for (const filename of SAFE_AUTH_AND_CONFIG_FILES) {
      const src = join(sourceCodexHomeDir, filename);
      const dst = join(codexHomeDir, filename);
      if (!existsSync(src)) continue;
      try {
        if (existsSync(dst)) {
          const st = lstatSync(dst);
          if (st.isSymbolicLink()) {
            const target = readlinkSync(dst);
            if (resolve(target) === src) {
              linkedFiles.push(filename);
              continue;
            }
            unlinkSync(dst);
          } else {
            // Preserve user-supplied real override file inside isolated home
            linkedFiles.push(filename);
            continue;
          }
        } else {
          // Clean up broken symlink if present
          try {
            const st = lstatSync(dst);
            if (st.isSymbolicLink()) unlinkSync(dst);
          } catch {
            // does not exist
          }
        }
        symlinkSync(src, dst);
        linkedFiles.push(filename);
      } catch {
        // Best-effort symlink (e.g., restricted sandbox in unit tests)
      }
    }

    try {
      materializedConfigPath = materializeIsolatedCodexConfig(codexHomeDir);
    } catch {
      // Best-effort config materialization
    }
    purgedShadowMemoryFiles = purgeIsolatedShadowMemory(codexHomeDir);
  }

  return {
    codexHomeDir,
    sourceCodexHomeDir,
    linkedFiles,
    ...(materializedConfigPath ? { materializedConfigPath } : {}),
    purgedShadowMemoryFiles,
  };
}

export interface PollutedCodexSessionEntry {
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  cwd?: string;
  reason: string;
}

export interface CodexCleanupReport {
  dryRun: boolean;
  sourceCodexHomeDir: string;
  matchedFiles: number;
  deletedFiles: number;
  freedBytes: number;
  deletedDbSessions: number;
  sampleFiles: Array<{ file: string; cwd?: string; reason: string; sizeBytes: number }>;
  errors: string[];
}

const POLLUTION_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /[\\/]\.supamec[\\/]/i, reason: 'cwd/environment_context 指向 ~/.supamec/' },
  { re: /<cwd>[^<]*\.supamec[^<]*<\/cwd>/i, reason: 'Codex environment_context 为 supamec 内部目录' },
  { re: /你是\s*SupaMec|supamec-engine|SUPAMEC_SENTINEL/i, reason: 'SupaMec 内部推理会话' },
  { re: /只负责为飞书(?:私聊|群聊)草拟|你是用户的工程数字分身/i, reason: 'SupaMec 自动分身后台草拟会话' },
];

function readHeadUtf8(filePath: string, maxBytes = 24_576): string {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function walkRolloutJsonl(dir: string, out: Array<{ path: string; sizeBytes: number; mtimeMs: number }>, maxDepth = 5): void {
  if (maxDepth < 0 || !existsSync(dir)) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name.startsWith('.')) continue;
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (st.isDirectory()) {
        walkRolloutJsonl(full, out, maxDepth - 1);
      } else if (st.isFile() && name.endsWith('.jsonl')) {
        out.push({ path: full, sizeBytes: st.size, mtimeMs: st.mtimeMs });
      }
    } catch {
      // skip inaccessible entry
    }
  }
}

/**
 * Surgically identifies rollout JSONL files in `~/.codex/sessions/` that were produced by
 * internal `supamec` background runs (never touches real user coding sessions).
 */
export function scanPollutedCodexSessions(
  sourceCodexHomeDir: string = join(homedir(), '.codex'),
): PollutedCodexSessionEntry[] {
  const sessionsDir = join(sourceCodexHomeDir, 'sessions');
  if (!existsSync(sessionsDir)) return [];

  const files: Array<{ path: string; sizeBytes: number; mtimeMs: number }> = [];
  walkRolloutJsonl(sessionsDir, files, 5);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const matched: PollutedCodexSessionEntry[] = [];
  for (const f of files) {
    const head = readHeadUtf8(f.path, 24_576);
    if (!head) continue;

    let cwd: string | undefined;
    const cwdMatch = head.match(/"cwd"\s*:\s*"([^"]+)"/) ?? head.match(/<cwd>([^<]+)<\/cwd>/);
    if (cwdMatch?.[1]) {
      cwd = cwdMatch[1];
    }

    for (const rule of POLLUTION_PATTERNS) {
      if (rule.re.test(head)) {
        matched.push({
          path: f.path,
          sizeBytes: f.sizeBytes,
          mtimeMs: f.mtimeMs,
          cwd,
          reason: rule.reason,
        });
        break;
      }
    }
  }

  return matched;
}

/**
 * Cleans ONLY verified `supamec`-generated rollout JSONL files from `~/.codex/sessions/`
 * and removes legacy mirrored `local_codex` sessions from `spy.db`.
 */
export function cleanupPollutedCodexSessions(opts: {
  sourceCodexHomeDir?: string;
  db?: SpyDb;
  dryRun?: boolean;
} = {}): CodexCleanupReport {
  const sourceCodexHomeDir = resolve(opts.sourceCodexHomeDir ?? join(homedir(), '.codex'));
  const dryRun = opts.dryRun === true;
  const entries = scanPollutedCodexSessions(sourceCodexHomeDir);
  const errors: string[] = [];
  let deletedFiles = 0;
  let freedBytes = 0;

  if (!dryRun) {
    for (const entry of entries) {
      try {
        rmSync(entry.path, { force: true });
        deletedFiles++;
        freedBytes += entry.sizeBytes;
      } catch (err) {
        errors.push(`${basename(entry.path)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else {
    freedBytes = entries.reduce((sum, e) => sum + e.sizeBytes, 0);
  }

  let deletedDbSessions = 0;
  if (opts.db) {
    if (dryRun) {
      deletedDbSessions = opts.db
        .listSessions({ filter: 'codex', limit: 500 })
        .filter((s) => s.subkind === 'local_codex').length;
    } else {
      deletedDbSessions = opts.db.deleteLocalCodexSessions();
    }
  }

  return {
    dryRun,
    sourceCodexHomeDir,
    matchedFiles: entries.length,
    deletedFiles,
    freedBytes,
    deletedDbSessions,
    sampleFiles: entries.slice(0, 12).map((e) => ({
      file: basename(e.path),
      cwd: e.cwd,
      reason: e.reason,
      sizeBytes: e.sizeBytes,
    })),
    errors,
  };
}
