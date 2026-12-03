import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { EventBus } from './bus.js';
import type { SpyDb } from './db.js';
import { discoverGitRepositories, inferRepoCommands, type MemoryManager } from './memory.js';
import type { CodexAppServerRuntime } from './runner/app-server.js';
import type {
  BrowserDocPulseItem,
  BytedPulseItem,
  CodexThreadSummary,
  CommandRunner,
  EngineeringPulseSnapshot,
  GitRepoPulseItem,
  ServiceConfig,
} from './types.js';

/**
 * Authoritative work & R&D domain whitelist enforced directly inside the SQLite `WHERE` clause
 * so non-whitelisted private URLs are NEVER returned into Node.js memory or persisted.
 */
export const WORK_BROWSER_DOMAIN_PATTERNS = [
  '%.bytedance.net',
  '%.byted.org',
  '%.feishu.cn',
  '%.larkoffice.com',
  'github.com',
  '%.github.com',
  'stackoverflow.com',
  'localhost',
  '127.0.0.1',
] as const;

export const BROWSER_HISTORY_WHITELIST_SQL = `
WITH extracted AS (
  SELECT
    url,
    title,
    visit_count,
    last_visit_time,
    CASE
      WHEN lower(url) LIKE 'https://%' THEN substr(url, 9)
      WHEN lower(url) LIKE 'http://%' THEN substr(url, 8)
      ELSE ''
    END AS no_scheme
  FROM urls
  WHERE lower(url) LIKE 'https://%' OR lower(url) LIKE 'http://%'
),
authority AS (
  SELECT
    url,
    title,
    visit_count,
    last_visit_time,
    lower(
      substr(
        no_scheme,
        1,
        CASE
          WHEN instr(no_scheme, '/') > 0
            AND (instr(no_scheme, '?') = 0 OR instr(no_scheme, '/') < instr(no_scheme, '?'))
            AND (instr(no_scheme, '#') = 0 OR instr(no_scheme, '/') < instr(no_scheme, '#'))
          THEN instr(no_scheme, '/') - 1
          WHEN instr(no_scheme, '?') > 0
            AND (instr(no_scheme, '#') = 0 OR instr(no_scheme, '?') < instr(no_scheme, '#'))
          THEN instr(no_scheme, '?') - 1
          WHEN instr(no_scheme, '#') > 0
          THEN instr(no_scheme, '#') - 1
          ELSE length(no_scheme)
        END
      )
    ) AS raw_auth
  FROM extracted
),
host_port_tbl AS (
  SELECT
    url,
    title,
    visit_count,
    last_visit_time,
    CASE
      WHEN instr(raw_auth, '@') > 0 THEN substr(raw_auth, instr(raw_auth, '@') + 1)
      ELSE raw_auth
    END AS host_port
  FROM authority
),
hosts AS (
  SELECT
    url,
    title,
    visit_count,
    last_visit_time,
    CASE
      WHEN instr(host_port, ':') > 0 THEN substr(host_port, 1, instr(host_port, ':') - 1)
      ELSE host_port
    END AS host
  FROM host_port_tbl
)
SELECT url, title, visit_count, last_visit_time
FROM hosts
WHERE (
  host LIKE '%.bytedance.net'
  OR host LIKE '%.byted.org'
  OR host LIKE '%.feishu.cn'
  OR host LIKE '%.larkoffice.com'
  OR host = 'github.com'
  OR host LIKE '%.github.com'
  OR host = 'stackoverflow.com'
  OR host = 'localhost'
  OR host = '127.0.0.1'
)
ORDER BY last_visit_time DESC
LIMIT ?
`.trim();

export function isWhitelistedWorkDomain(urlStr: string): { allowed: boolean; domain: string } {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    const allowed =
      host === 'github.com' ||
      host.endsWith('.github.com') ||
      host === 'stackoverflow.com' ||
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host.endsWith('.bytedance.net') ||
      host.endsWith('.byted.org') ||
      host.endsWith('.feishu.cn') ||
      host.endsWith('.larkoffice.com');
    return { allowed, domain: host };
  } catch {
    return { allowed: false, domain: '' };
  }
}

function chromeTimeToUnixMs(raw: number | bigint): number {
  if (typeof raw === 'bigint') {
    if (raw <= 0n) return 0;
    if (raw > 1_000_000_000_000_000n) {
      return Number(raw / 1000n - 11_644_473_600_000n);
    }
    if (raw > 1_000_000_000_000n) return Number(raw);
    return Number(raw * 1000n);
  }
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  // Chrome/Chromium WebKit microseconds since 1601-01-01 (> 1e15)
  if (raw > 1e15) {
    return Math.round(raw / 1000 - 11_644_473_600_000);
  }
  if (raw > 1e12) return Math.round(raw);
  return Math.round(raw * 1000);
}

/**
 * Copies a local Chromium-based browser History SQLite DB to a temporary file,
 * opens it read-only (with BigInt support for 64-bit WebKit microsecond timestamps),
 * executes ONLY the strict SQL `WHERE` domain whitelist query,
 * and deletes the temp copy immediately in `finally`.
 */
export function queryWhitelistedBrowserHistory(
  sources: Array<{ path: string; browser: BrowserDocPulseItem['browser'] }>,
  limit = 20,
): BrowserDocPulseItem[] {
  const results: BrowserDocPulseItem[] = [];
  const seenUrls = new Set<string>();

  for (const src of sources) {
    if (!existsSync(src.path)) continue;
    const tmpCopy = join(tmpdir(), `aiu-spy-hist-${randomUUID().slice(0, 10)}.sqlite`);
    const tmpWal = `${tmpCopy}-wal`;
    const tmpShm = `${tmpCopy}-shm`;
    let sqlite: DatabaseSync | null = null;
    try {
      copyFileSync(src.path, tmpCopy);
      if (existsSync(`${src.path}-wal`)) {
        try { copyFileSync(`${src.path}-wal`, tmpWal); } catch { /* ignore */ }
      }
      if (existsSync(`${src.path}-shm`)) {
        try { copyFileSync(`${src.path}-shm`, tmpShm); } catch { /* ignore */ }
      }
      sqlite = new DatabaseSync(tmpCopy, { readOnly: true });
      const stmt = sqlite.prepare(BROWSER_HISTORY_WHITELIST_SQL);
      stmt.setReadBigInts(true);
      const rows = stmt.all(Math.max(1, Math.min(50, limit))) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const url = typeof row.url === 'string' ? row.url.trim() : '';
        if (!url || seenUrls.has(url)) continue;
        // Defense-in-depth hostname check after SQL WHERE filter
        const domainCheck = isWhitelistedWorkDomain(url);
        if (!domainCheck.allowed) continue;
        seenUrls.add(url);
        const rawTime = row.last_visit_time;
        const lastVisited =
          typeof rawTime === 'bigint' || typeof rawTime === 'number'
            ? chromeTimeToUnixMs(rawTime)
            : 0;
        const rawVisits = row.visit_count;
        const visitCount =
          typeof rawVisits === 'bigint' ? Number(rawVisits) : (Number(rawVisits ?? 1) || 1);
        results.push({
          url,
          title: typeof row.title === 'string' && row.title.trim() ? row.title.trim() : domainCheck.domain,
          domain: domainCheck.domain,
          visit_count: visitCount,
          last_visited_at: lastVisited,
          browser: src.browser,
        });
      }
    } catch {
      // Gracefully skip locked/corrupt/unreadable browser History files
    } finally {
      try {
        sqlite?.close();
      } catch {
        // ignore
      }
      for (const f of [tmpCopy, tmpWal, tmpShm]) {
        try {
          if (existsSync(f)) rmSync(f, { force: true });
        } catch {
          // ignore
        }
      }
    }
  }

  return results
    .sort((a, b) => b.last_visited_at - a.last_visited_at)
    .slice(0, limit);
}

export function defaultBrowserHistorySources(home: string = homedir()): Array<{
  path: string;
  browser: BrowserDocPulseItem['browser'];
}> {
  return [
    {
      path: join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default', 'History'),
      browser: 'chrome',
    },
    {
      path: join(home, 'Library', 'Application Support', 'Arc', 'User Data', 'Default', 'History'),
      browser: 'arc',
    },
    {
      path: join(home, 'Library', 'Application Support', 'Microsoft Edge', 'Default', 'History'),
      browser: 'edge',
    },
  ];
}

function safeJsonParse(raw: string): unknown {
  const t = raw.trim();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

export interface EngineeringPulseOptions {
  db: SpyDb;
  bus: EventBus;
  memory: MemoryManager;
  cmd: CommandRunner;
  appServer?: CodexAppServerRuntime;
  scanRoots?: string[];
  getServices?: () => ServiceConfig[];
  browserHistorySources?: Array<{ path: string; browser: BrowserDocPulseItem['browser'] }>;
  bytedCliBin?: string;
  /** v5 default `false`: do NOT mirror `~/.codex/sessions/` into `aiu-spy` sessions table. */
  syncLocalCodexSessions?: boolean;
  /** v5 default `false`: never silently auto-ingest local Git repos without explicit user opt-in. */
  enableAutoRepoLearn?: boolean;
  onAutoLearnCandidate?: (candidate: {
    input: string;
    title?: string;
    origin_mode: 'auto_repo' | 'auto_browser';
    category: 'project' | 'doc';
  }) => void;
  now?: () => number;
}

export class EngineeringPulseService {
  private readonly db: SpyDb;
  private readonly bus: EventBus;
  private readonly memory: MemoryManager;
  private readonly cmd: CommandRunner;
  private readonly appServer?: CodexAppServerRuntime;
  private readonly scanRoots: string[];
  private readonly getServices?: () => ServiceConfig[];
  private readonly browserHistorySources: Array<{
    path: string;
    browser: BrowserDocPulseItem['browser'];
  }>;
  private readonly bytedCliBin: string;
  private readonly syncLocalCodexSessions: boolean;
  private readonly enableAutoRepoLearn: boolean;
  private readonly onAutoLearnCandidate?: EngineeringPulseOptions['onAutoLearnCandidate'];
  private readonly now: () => number;

  private cachedSnapshot: EngineeringPulseSnapshot | null = null;
  private lastBytedCache: BytedPulseItem[] = [];

  constructor(opts: EngineeringPulseOptions) {
    this.db = opts.db;
    this.bus = opts.bus;
    this.memory = opts.memory;
    this.cmd = opts.cmd;
    this.appServer = opts.appServer;
    this.scanRoots = opts.scanRoots ?? [join(homedir(), 'Documents')];
    this.getServices = opts.getServices;
    this.browserHistorySources = opts.browserHistorySources ?? defaultBrowserHistorySources();
    this.bytedCliBin = opts.bytedCliBin ?? 'bytedcli';
    this.syncLocalCodexSessions = opts.syncLocalCodexSessions ?? false;
    this.enableAutoRepoLearn = opts.enableAutoRepoLearn ?? false;
    this.onAutoLearnCandidate = opts.onAutoLearnCandidate;
    this.now = opts.now ?? (() => Date.now());
  }

  getLatestSnapshot(): EngineeringPulseSnapshot {
    if (this.cachedSnapshot) return this.cachedSnapshot;
    const savedRaw = this.db.getCursor('pulse:latest_snapshot');
    if (savedRaw) {
      const parsed = safeJsonParse(savedRaw);
      if (parsed && typeof parsed === 'object') {
        this.cachedSnapshot = parsed as EngineeringPulseSnapshot;
        return this.cachedSnapshot;
      }
    }
    return {
      codexThreads: [],
      gitReposActivity: [],
      bytedActivity: [],
      whitelistedBrowserDocs: [],
      codingSoulSummary: [],
      todayNarrative: '尚未刷新今日研发脉搏，点击「刷新脉搏」即可聚合本地 Codex / Git / bytedcli / 研发足迹。',
      updated_at: 0,
    };
  }

  async refresh(): Promise<EngineeringPulseSnapshot> {
    const ts = this.now();
    const degraded: string[] = [];

    // 1. Source 1: Local `~/.codex` sessions — disabled by default in v5 so we never mirror or clutter
    //    the user's personal Codex App history into `aiu-spy`.
    let codexThreads: CodexThreadSummary[] = [];
    if (this.appServer && this.syncLocalCodexSessions) {
      try {
        codexThreads = await this.appServer.listLocalCodexThreads({ limit: 25 });
        const existingCodexSessions = this.db.listSessions({ filter: 'codex', limit: 200 });
        const worktreeSessionByThreadId = new Map<string, string>();
        for (const s of existingCodexSessions) {
          const metaTid =
            typeof s.metadata?.thread_id === 'string' && s.metadata.thread_id.trim()
              ? s.metadata.thread_id.trim()
              : typeof s.metadata?.codex_thread_id === 'string' && s.metadata.codex_thread_id.trim()
                ? s.metadata.codex_thread_id.trim()
                : '';
          if (metaTid && s.session_key.startsWith('codex:wt_')) {
            worktreeSessionByThreadId.set(metaTid, s.session_key);
          }
        }
        for (const t of codexThreads) {
          const canonicalKey = worktreeSessionByThreadId.get(t.thread_id) ?? t.session_key;
          const existing = this.db.getSession(canonicalKey);
          const sess = this.db.upsertSession(
            {
              session_key: canonicalKey,
              kind: 'codex',
              subkind: existing?.subkind === 'twin_worktree' ? 'twin_worktree' : 'local_codex',
              title: existing?.title || t.title,
              subtitle:
                existing?.subtitle ||
                [basename(t.cwd || ''), t.branch].filter(Boolean).join(' · ') ||
                'Codex 会话',
              avatar_text: '⌨️',
              last_message_preview: t.preview || existing?.last_message_preview || '本地 Codex 会话',
              last_message_sender: 'Codex',
              last_activity_at: t.updated_at || ts,
              metadata: {
                ...(existing?.metadata ?? {}),
                thread_id: t.thread_id,
                cwd: existing?.metadata?.cwd ?? t.cwd,
                branch: existing?.metadata?.branch ?? t.branch,
                model: t.model ?? existing?.metadata?.model,
                source: existing?.metadata?.source ?? t.source ?? 'local_codex',
              },
            },
            ts,
          );
          this.bus.emit({ type: 'session.updated', session: sess });
        }
      } catch {
        degraded.push('codex');
      }
    }

    // 2. Source 2: Local Git repositories
    const { items: gitReposActivity, codeBytedRepos } = await this.collectGitPulse();

    // 3. Source 3: bytedcli personal Codebase MR / Review / BITS (short timeout + cached degradation)
    const { items: bytedActivity, ok: bytedOk } = await this.collectBytedPulse(codeBytedRepos);
    if (!bytedOk) degraded.push('bytedcli');

    // 4. Source 4: Local Chromium browser History with strict SQL WHERE whitelist
    let whitelistedBrowserDocs: BrowserDocPulseItem[] = [];
    try {
      whitelistedBrowserDocs = queryWhitelistedBrowserHistory(this.browserHistorySources, 20);
    } catch {
      degraded.push('browser_history');
    }

    // Synthesize Coding Soul & Today's R&D narrative
    const codingSoulSummary = this.synthesizeCodingSoul({
      codexThreads,
      gitReposActivity,
      bytedActivity,
      whitelistedBrowserDocs,
    });
    const todayNarrative = this.buildTodayNarrative({
      codexThreads,
      gitReposActivity,
      bytedActivity,
      whitelistedBrowserDocs,
    });

    const snapshot: EngineeringPulseSnapshot = {
      codexThreads,
      gitReposActivity,
      bytedActivity,
      whitelistedBrowserDocs,
      codingSoulSummary,
      todayNarrative,
      updated_at: ts,
      ...(degraded.length > 0 ? { degraded_sources: degraded } : {}),
    };

    this.cachedSnapshot = snapshot;
    this.db.setCursor('pulse:latest_snapshot', JSON.stringify(snapshot), ts);

    if (codingSoulSummary.length > 0 || todayNarrative) {
      const updated = this.memory.updateCodingSoulSummary(codingSoulSummary, todayNarrative);
      if (updated.updated) {
        this.bus.emit({
          type: 'memory.updated',
          file: 'CODING_SOUL.md',
          summary: '已根据四源研发脉搏自动提炼更新 CODING_SOUL.md',
          updated_at: ts,
        });
      }
    }

    this.bus.emit({ type: 'pulse.updated', pulse: snapshot });

    // v5.1: NEVER silently auto-ingest local Git repos OR SSO-gated browser URLs
    // (SSO pages like ByteCloud/ByteCycle produce useless empty login-wall stubs!).
    // Users explicitly opt into repos via checklist, or paste docs they want learned.
    if (this.onAutoLearnCandidate && this.enableAutoRepoLearn) {
      for (const repo of gitReposActivity.slice(0, 3)) {
        if (repo.repo_path && existsSync(repo.repo_path)) {
          this.onAutoLearnCandidate({
            input: repo.repo_path,
            title: repo.name,
            origin_mode: 'auto_repo',
            category: 'project',
          });
        }
      }
    }

    return snapshot;
  }

  private async collectGitPulse(): Promise<{
    items: GitRepoPulseItem[];
    codeBytedRepos: string[];
  }> {
    const knownServices = new Map<string, ServiceConfig>();
    for (const s of this.getServices?.() ?? []) {
      knownServices.set(s.repo, s);
    }
    for (const s of discoverGitRepositories(this.scanRoots, 12)) {
      if (!knownServices.has(s.repo)) knownServices.set(s.repo, s);
    }

    const items: GitRepoPulseItem[] = [];
    const codeBytedRepos = new Set<string>();
    for (const svc of [...knownServices.values()].slice(0, 10)) {
      if (!existsSync(svc.repo)) continue;
      try {
        const [branchRes, statusRes, diffRes, logRes, remoteRes] = await Promise.all([
          this.cmd.run('git', ['-C', svc.repo, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 3_000 }),
          this.cmd.run('git', ['-C', svc.repo, 'status', '--porcelain'], { timeoutMs: 3_000 }),
          this.cmd.run('git', ['-C', svc.repo, 'diff', '--shortstat'], { timeoutMs: 3_000 }),
          this.cmd.run(
            'git',
            ['-C', svc.repo, 'log', '-n', '5', '--format=%h%x1f%s%x1f%ai'],
            { timeoutMs: 3_000 },
          ),
          this.cmd.run('git', ['-C', svc.repo, 'remote', 'get-url', 'origin'], { timeoutMs: 2_000 }),
        ]);
        if (remoteRes.code === 0 && remoteRes.stdout.trim()) {
          const remoteUrl = remoteRes.stdout.trim();
          const m = remoteUrl.match(/code\.byted\.org[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/i);
          if (m?.[1]) codeBytedRepos.add(m[1]);
        }
        const branch = branchRes.code === 0 ? branchRes.stdout.trim() || 'HEAD' : 'unknown';
        const dirtyFiles =
          statusRes.code === 0
            ? statusRes.stdout
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter(Boolean).length
            : 0;
        const diffStat = diffRes.code === 0 ? diffRes.stdout.trim() : '';
        const recentCommits =
          logRes.code === 0
            ? logRes.stdout
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter(Boolean)
                .map((line) => {
                  const [sha = '', message = '', at = ''] = line.split('\x1f');
                  return { sha, message, ...(at ? { at } : {}) };
                })
                .filter((c) => Boolean(c.sha))
            : [];
        const inferred = inferRepoCommands(svc.repo);
        items.push({
          service_id: svc.id,
          name: basename(svc.repo),
          repo_path: svc.repo,
          branch,
          dirty_files: dirtyFiles,
          diff_stat: diffStat || (dirtyFiles > 0 ? `${dirtyFiles} files modified` : 'clean'),
          recent_commits: recentCommits,
          test_cmd: svc.test_cmd || inferred.test_cmd,
          focused_test_cmd: svc.focused_test_cmd || inferred.focused_test_cmd,
          lint_cmd: svc.lint_cmd ?? inferred.lint_cmd,
        });
      } catch {
        // skip unreadable repo
      }
    }
    return { items, codeBytedRepos: [...codeBytedRepos] };
  }

  private async collectBytedPulse(
    codeBytedRepos: string[] = [],
  ): Promise<{ items: BytedPulseItem[]; ok: boolean }> {
    const items: BytedPulseItem[] = [];
    let anySuccess = false;
    const ident = this.memory.getIdentity();
    const emailPrefix = ident?.email?.split('@')[0]?.trim();
    const bitsAuthor =
      ident?.bytedUsername?.trim() ||
      emailPrefix ||
      process.env.BYTED_USERNAME?.trim() ||
      process.env.USER?.trim() ||
      '';
    const probes: Array<{ args: string[]; kind: BytedPulseItem['kind']; repoHint?: string }> = [];
    if (bitsAuthor) {
      probes.push({
        args: ['--no-auto-upgrade', 'bits', 'mr', 'mine', '--author', bitsAuthor, '-j'],
        kind: 'bits',
      });
    }
    for (const orgRepo of codeBytedRepos.slice(0, 5)) {
      probes.push({
        args: ['--no-auto-upgrade', 'codebase', 'mr', 'list', '-R', orgRepo, '--state', 'open', '-j'],
        kind: 'mr',
        repoHint: orgRepo,
      });
    }

    const seenIds = new Set<string>();
    for (const p of probes) {
      try {
        const res = await this.cmd.run(this.bytedCliBin, p.args, { timeoutMs: 4_500 });
        if (res.code !== 0 || !res.stdout.trim()) continue;
        anySuccess = true;
        const parsed = safeJsonParse(res.stdout);
        const list = extractGenericArray(parsed);
        for (const raw of list.slice(0, 10)) {
          const id = String(raw.id ?? raw.iid ?? raw.mr_id ?? raw.number ?? '').trim();
          const title = String(raw.title ?? raw.name ?? raw.summary ?? '').trim();
          if (!title && !id) continue;
          const dedupKey = `${id || title}:${title}`;
          if (seenIds.has(dedupKey)) continue;
          seenIds.add(dedupKey);
          items.push({
            kind: p.kind,
            id: id || `${p.kind}_${items.length + 1}`,
            title: title || `${p.kind.toUpperCase()} #${id}`,
            status: typeof raw.state === 'string' ? raw.state : typeof raw.status === 'string' ? raw.status : undefined,
            repo:
              typeof raw.repo === 'string'
                ? raw.repo
                : typeof raw.project === 'string'
                  ? raw.project
                  : p.repoHint,
            url: typeof raw.url === 'string' ? raw.url : typeof raw.web_url === 'string' ? raw.web_url : undefined,
            updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : undefined,
          });
        }
      } catch {
        // Short timeout or offline: degrade cleanly
      }
    }

    if (anySuccess) {
      this.lastBytedCache = items;
      return { items, ok: true };
    }
    return { items: this.lastBytedCache, ok: false };
  }

  private synthesizeCodingSoul(data: {
    codexThreads: CodexThreadSummary[];
    gitReposActivity: GitRepoPulseItem[];
    bytedActivity: BytedPulseItem[];
    whitelistedBrowserDocs: BrowserDocPulseItem[];
  }): string[] {
    const bullets: string[] = [];
    if (data.gitReposActivity.length > 0) {
      const repoSummary = data.gitReposActivity
        .slice(0, 4)
        .map((r) => `${r.name}(${r.branch}${r.dirty_files > 0 ? `, ${r.dirty_files} 改动` : ''})`)
        .join('、');
      bullets.push(`活跃本地仓库：${repoSummary}`);

      const testCmds = [...new Set(data.gitReposActivity.map((r) => r.test_cmd).filter(Boolean))];
      if (testCmds.length > 0) {
        bullets.push(`本地测试命令惯例：${testCmds.slice(0, 3).join(' / ')}`);
      }
      const lintCmds = [...new Set(data.gitReposActivity.map((r) => r.lint_cmd).filter(Boolean))];
      if (lintCmds.length > 0) {
        bullets.push(`静态检查与类型校验习惯：${lintCmds.slice(0, 3).join(' / ')}`);
      }
    }
    if (data.codexThreads.length > 0) {
      const recentTitles = data.codexThreads
        .slice(0, 3)
        .map((t) => `「${t.title.slice(0, 24)}」`)
        .join('、');
      bullets.push(`近期 Codex 研发主题：${recentTitles}`);
    }
    if (data.bytedActivity.length > 0) {
      bullets.push(`字节平台进行中 MR / 研发任务：${data.bytedActivity.length} 项（如 ${data.bytedActivity[0]!.title.slice(0, 30)}）`);
    }
    if (data.whitelistedBrowserDocs.length > 0) {
      const topDomains = [...new Set(data.whitelistedBrowserDocs.map((d) => d.domain))].slice(0, 3);
      bullets.push(`近期高频查阅研发文档域：${topDomains.join('、')}（仅白名单工作域名）`);
    }
    return bullets;
  }

  private buildTodayNarrative(data: {
    codexThreads: CodexThreadSummary[];
    gitReposActivity: GitRepoPulseItem[];
    bytedActivity: BytedPulseItem[];
    whitelistedBrowserDocs: BrowserDocPulseItem[];
  }): string {
    const parts: string[] = [];
    const dirtyRepos = data.gitReposActivity.filter((r) => r.dirty_files > 0);
    if (dirtyRepos.length > 0) {
      parts.push(
        `本地正在改动 ${dirtyRepos.map((r) => `${r.name}(${r.branch})`).slice(0, 3).join('、')}`,
      );
    } else if (data.gitReposActivity.length > 0) {
      parts.push(`已追踪 ${data.gitReposActivity.length} 个本地代码仓`);
    }
    if (data.codexThreads.length > 0) {
      parts.push(`同步 ${data.codexThreads.length} 条本地 Codex 会话`);
    }
    if (data.bytedActivity.length > 0) {
      parts.push(`${data.bytedActivity.length} 条平台 MR/评审待关注`);
    }
    if (data.whitelistedBrowserDocs.length > 0) {
      parts.push(`近期浏览 ${data.whitelistedBrowserDocs.length} 篇研发/飞书文档`);
    }
    return parts.length > 0 ? `${parts.join('；')}。` : '当前暂无活跃研发变更记录。';
  }
}

function extractGenericArray(payload: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) {
    return payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
  }
  if (!payload || typeof payload !== 'object') return [];
  const obj = payload as Record<string, unknown>;
  const data = obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : undefined;
  for (const cand of [obj.items, obj.list, obj.mrs, obj.data, data?.items, data?.list, data?.mrs]) {
    if (Array.isArray(cand)) {
      return cand.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
    }
  }
  return [];
}
