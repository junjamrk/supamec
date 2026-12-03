import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EventBus } from './bus.js';
import { expandHome } from './config.js';
import { formatDay, type SpyDb } from './db.js';
import type { MemoryManager } from './memory.js';
import type {
  A2UICardBlock,
  A2UIEntityChip,
  CodexRunnerPort,
  CommandRunner,
  KnowledgeAnchor,
  KnowledgeCategory,
  KnowledgeOriginMode,
  KnowledgeProgressEvent,
  KnowledgeScope,
  KnowledgeSource,
  KnowledgeSourceKind,
  KnowledgeSummary,
  KnowledgeTrustTier,
  PageIndexNode,
  RepoCandidate,
} from './types.js';

const PROTECTED_BEHAVIOR_FILES = new Set([
  'SOUL.md',
  'AUTONOMY.md',
  'IDENTITY.md',
  'CONTACTS.md',
]);

const WORK_REPO_REMOTE_RE = /(?:code\.byted\.org|bytedance|byted\.org|feishu\.cn|larkoffice\.com)/i;

/**
 * GBrain Write Gate: prevents untrusted external content from mutating protected behavioral files
 * or overwriting user-confirmed facts.
 */
export function checkMemoryWriteGate(opts: {
  targetFile?: string;
  trustTier: KnowledgeTrustTier;
  existingTrustTier?: KnowledgeTrustTier;
}): { allowed: boolean; reason?: string } {
  const file = (opts.targetFile ?? '').trim();
  if (file && PROTECTED_BEHAVIOR_FILES.has(file) && opts.trustTier === 'external_untrusted') {
    return {
      allowed: false,
      reason: `Write Gate 拦截：外部不可信消息禁止修改受保护行为文件 ${file}`,
    };
  }
  if (opts.existingTrustTier === 'user_confirmed' && opts.trustTier === 'external_untrusted') {
    return {
      allowed: false,
      reason: 'Write Gate 拦截：外部不可信消息禁止覆盖用户已确认的事实',
    };
  }
  return { allowed: true };
}

function classifyRepoScope(remoteUrl: string | null, configuredWorkPaths: Set<string>, repoPath: string): KnowledgeScope {
  if (configuredWorkPaths.has(resolve(repoPath))) return 'work';
  if (remoteUrl && WORK_REPO_REMOTE_RE.test(remoteUrl)) return 'work';
  return 'personal';
}

function inspectRepoFileCounts(rootDir: string, maxInspect = 1200): {
  included: number;
  excluded: number;
  unsupported: number;
} {
  let included = 0;
  let excluded = 0;
  let unsupported = 0;
  let totalVisited = 0;

  const visit = (dir: string, depth: number) => {
    if (totalVisited >= maxInspect || depth > 4) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (totalVisited >= maxInspect) break;
      if (entry === '.git' || SKIP_DIRS.has(entry)) {
        excluded++;
        continue;
      }
      if (entry.startsWith('.')) {
        excluded++;
        continue;
      }
      const full = join(dir, entry);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      totalVisited++;
      if (st.isDirectory()) {
        visit(full, depth + 1);
      } else if (st.isFile()) {
        const ext = extname(entry).toLowerCase();
        if ((CODE_EXTENSIONS.has(ext) || DOC_EXTENSIONS.has(ext)) && st.size <= 160_000) {
          included++;
        } else {
          unsupported++;
        }
      }
    }
  };
  visit(rootDir, 0);
  return { included, excluded, unsupported };
}

function readGitHeadAndRemoteSync(repoDir: string): { branch: string; remoteUrl: string | null } {
  let branch = 'HEAD';
  let remoteUrl: string | null = null;
  try {
    const headPath = join(repoDir, '.git', 'HEAD');
    if (existsSync(headPath)) {
      const headRaw = readFileSync(headPath, 'utf8').trim();
      const m = headRaw.match(/^ref:\s*refs\/heads\/(.+)$/);
      if (m?.[1]) branch = m[1].trim();
    }
  } catch {
    // ignore
  }
  try {
    const cfgPath = join(repoDir, '.git', 'config');
    if (existsSync(cfgPath)) {
      const cfgRaw = readFileSync(cfgPath, 'utf8');
      const originSection = cfgRaw.match(/\[remote\s+"origin"\][\s\S]*?(?=\n\[|$)/i)?.[0] ?? cfgRaw;
      const urlMatch = originSection.match(/^\s*url\s*=\s*(.+)$/m);
      if (urlMatch?.[1]) remoteUrl = urlMatch[1].trim();
    }
  } catch {
    // ignore
  }
  return { branch, remoteUrl };
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

function resolveSkillPath(): string {
  for (const rel of [
    join('..', 'skills', 'memory-ingest', 'SKILL.md'),
    join('..', '..', 'skills', 'memory-ingest', 'SKILL.md'),
    join('..', '..', '..', 'skills', 'memory-ingest', 'SKILL.md'),
  ]) {
    const candidate = resolve(MODULE_DIR, rel);
    if (existsSync(candidate)) return candidate;
  }
  return resolve(MODULE_DIR, '..', 'skills', 'memory-ingest', 'SKILL.md');
}

const CODE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.swift',
  '.rs',
  '.java',
  '.kt',
  '.c',
  '.cpp',
  '.h',
]);
const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.txt', '.rst', '.json', '.yaml', '.yml']);
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.build',
  '__pycache__',
  '.next',
  '.venv',
  'target',
  'coverage',
  'bam-auto-generate',
  'ada-form',
  'auto-generate',
  '__snapshots__',
  '__mocks__',
  'fixtures',
  'vendor',
  'third_party',
  '.husky',
  '.vscode',
  '.idea',
]);

/**
 * Normalizes HTTPS/SSH Git repository URLs into a canonical `<host>/<org>/<repo>` key
 * (returns `null` for MR/PR URLs or non-repository web URLs).
 */
export function normalizeGitRepoKey(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (/\/(?:merge_requests|pull|pulls|issues|commit|commits)\//i.test(s)) return null;

  // SSH format: git@code.byted.org:growth/ugflow-platform.git
  const ssh = s.match(/^(?:ssh:\/\/)?git@([^:/]+)[:/]([^/]+\/[^/\s?#]+?)(?:\.git)?\/?$/i);
  if (ssh?.[1] && ssh[2]) {
    return `${ssh[1].toLowerCase()}/${ssh[2].toLowerCase().replace(/\.git$/i, '')}`;
  }

  // HTTPS format: https://code.byted.org/growth/ugflow-platform(.git)(/tree/...)
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    const parts = u.pathname
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .filter(Boolean);
    if (parts.length < 2) return null;
    if (parts[2] && !['-', 'tree', 'blob', 'src'].includes(parts[2].toLowerCase())) {
      // e.g. deeper group path like org/sub/repo
      const repoPart = parts[parts.length - 1]!.replace(/\.git$/i, '');
      return `${host}/${parts.slice(0, -1).join('/').toLowerCase()}/${repoPart.toLowerCase()}`;
    }
    const repoPart = parts[1]!.replace(/\.git$/i, '');
    return `${host}/${parts[0]!.toLowerCase()}/${repoPart.toLowerCase()}`;
  } catch {
    return null;
  }
}

const BOILERPLATE_FILE_RE =
  /(?:^|\/)(?:build\.sh|scm_build[^/]*|eden\.pipeline[^/]*|eden\.config[^/]*|ada-form\.config[^/]*|bam\.config[^/]*|update-idl[^/]*|doas-install[^/]*|changelog\.md|license(?:\.[^/]+)?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig[^/]*\.json|jest\.config[^/]*|babel\.config[^/]*|webpack\.config[^/]*|postcss\.config[^/]*|tailwind\.config[^/]*|vite\.config[^/]*|commitlint[^/]*|eslint[^/]*|prettier[^/]*|feature_[^/]+\.md)$/i;

const TEST_OR_GENERATED_FILE_RE =
  /(?:\.(?:test|spec|min|d|map)\.[a-z0-9]+$|(?:^|\/)(?:__tests__|test|tests|mocks?|fixtures?|generated|auto-generate|bam-auto-generate|ada-form)\/)/i;

export function isBoilerplateRepoFile(relPath: string, firstLines = ''): boolean {
  const norm = relPath.replace(/\\/g, '/');
  if (BOILERPLATE_FILE_RE.test(norm)) return true;
  if (/^readme\.md$/i.test(basename(norm)) && /project created by eden|my-app test|getting started with create react app/i.test(firstLines)) {
    return true;
  }
  return false;
}

/**
 * Scores a repository file by architectural & business-logic signal so real routers,
 * controllers, services, extensions, middlewares, models, and domain containers ALWAYS
 * rank above build scripts, codegen configs, and scaffold boilerplate.
 */
export function scoreRepoFile(relPath: string, sizeBytes: number, firstLines = ''): number {
  const norm = relPath.replace(/\\/g, '/');
  const low = norm.toLowerCase();
  const base = basename(low);
  let score = 10;

  if (isBoilerplateRepoFile(norm, firstLines)) return -120;
  if (TEST_OR_GENERATED_FILE_RE.test(low)) score -= 45;

  // Top-tier architecture & API contract registries
  if (/(?:^|\/)(?:router|routes|api|endpoints|server|app)\.(?:ts|tsx|js|jsx|go|py)$/.test(low)) {
    score += 110;
  }
  if (/(?:^|\/)(?:architecture|design|spec|agents|claude)\.md$/i.test(low)) {
    score += 95;
  }
  if (/(?:^|\/)(?:controller|controllers|handler|handlers|service|services|domain|domains|engine|core|extension|extensions|middleware|middlewares|model|models|schema|schemas|store|stores|containers|pages|modules|workflow|workflows)\//.test(low)) {
    score += 75;
  }
  if (/(?:^|\/)src\//.test(low)) {
    score += 35;
  }
  if (/(?:^|\/)(?:constants|types|enums|config)\.(?:ts|js|go|py)$/.test(low)) {
    score += 30;
  }
  if (base === 'package.json' || base === 'go.mod' || base === 'cargo.toml' || base === 'pyproject.toml') {
    score -= 25;
  }
  if (base === 'readme.md') {
    score += 15; // Real non-boilerplate README gets modest score, still below real source modules
  }
  // Prefer substantive code files over tiny 3-line barrel index re-exports
  if (sizeBytes >= 800 && sizeBytes <= 80_000) score += 15;
  if (sizeBytes < 180) score -= 10;
  // Slightly prefer shallower canonical modules over deeply nested UI leaf atoms
  const depth = norm.split('/').length - 1;
  if (depth >= 5) score -= 12;

  return score;
}

export interface ExtractedRouteEntry {
  method: string;
  path: string;
  handler: string;
  section: string;
  line: number;
}

/**
 * Extracts HTTP/RPC routes and adjacent section comments from router/server files
 * (supports Gulu/Koa/Express `router.get/post(...)`, Go Gin/Hertz, Python FastAPI/Flask, and HTTP pathname handlers).
 */
export function extractRoutesFromSource(relPath: string, content: string): ExtractedRouteEntry[] {
  const lines = content.split(/\r?\n/);
  const routes: ExtractedRouteEntry[] = [];
  let currentSection = basename(relPath);

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    // Track nearest section comment (e.g. `// 活动场景`, `/** 包管理 */`)
    const commentMatch = trimmed.match(/^(?:\/\/+|\/\*+|\*)\s*([^\n*/]{2,40})/);
    if (commentMatch?.[1] && !/^(?:eslint|@ts-|TODO|FIXME|router\.|app\.)/i.test(commentMatch[1].trim())) {
      const candidate = commentMatch[1].replace(/\*\/$/, '').trim();
      if (candidate.length >= 2 && candidate.length <= 36) {
        currentSection = candidate;
      }
    }

    // Match single-line or multi-line router.get/post/put/delete/patch(...)
    const routerStart = trimmed.match(
      /(?:^|\b)(?:router|apiRouter|app|r|v1|group)\.(get|post|put|delete|patch|GET|POST|PUT|DELETE|PATCH)\s*\(/,
    );
    if (routerStart?.[1]) {
      const block = lines.slice(i, Math.min(lines.length, i + 6)).join(' ');
      const pathMatch = block.match(/[`'"]([^`'"]*(?:\/[A-Za-z0-9_{}:.*$-]+)+[^`'"]*)[`'"]/);
      const handlerMatch = block.match(/((?:controller|ctrl|handlers?|service)\.[A-Za-z0-9_.]+)/);
      if (pathMatch?.[1]) {
        const cleanPath = pathMatch[1].replace(/\$\{PREFIX\}/g, '').replace(/\$\{OPEN_API_PREFIX\}/g, '/openApi');
        routes.push({
          method: routerStart[1].toUpperCase(),
          path: cleanPath,
          handler: handlerMatch?.[1] ?? '',
          section: currentSection,
          line: i + 1,
        });
      }
    }
  }
  return routes;
}

export function stripLeadingYamlFrontmatter(md: string): string {
  return md.replace(/^\s*---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim();
}

function sanitizeSlug(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || `mem-${Date.now().toString(36)}`
  );
}

function extractFirstUrl(text: string): string | null {
  const m = text.match(/https?:\/\/[^\s<>)"'`]+/i);
  return m?.[0] ? m[0].replace(/[.,;!?。，；！？]+$/, '') : null;
}

export function detectKnowledgeSourceKind(input: string): {
  kind: KnowledgeSourceKind;
  url?: string;
  localPath?: string;
  token?: string;
} {
  const trimmed = input.trim();
  const url = extractFirstUrl(trimmed);

  // Check local filesystem path first when input looks like a single path
  const singleLine = !trimmed.includes('\n') && trimmed.length <= 320;
  if (singleLine && !url) {
    const cleanedPath = trimmed.replace(/^["'`]|["'`]$/g, '').trim();
    if (cleanedPath.startsWith('/') || cleanedPath.startsWith('~/') || cleanedPath.startsWith('./')) {
      const expanded = expandHome(cleanedPath);
      if (existsSync(expanded)) {
        return { kind: 'local_code', localPath: resolve(expanded) };
      }
    }
  }

  if (url) {
    const feishuDocMatch = url.match(
      /https?:\/\/[A-Za-z0-9.-]*(?:feishu\.cn|larkoffice\.com|doubao\.com)\/(docx|wiki|docs|base)\/([A-Za-z0-9_-]+)/i,
    );
    if (feishuDocMatch?.[1]) {
      const seg = feishuDocMatch[1].toLowerCase();
      const token = feishuDocMatch[2];
      if (seg === 'wiki') return { kind: 'feishu_wiki', url, token };
      if (seg === 'base') return { kind: 'feishu_base', url, token };
      return { kind: 'feishu_doc', url, token };
    }
    if (/https?:\/\/code\.byted\.org\//i.test(url)) {
      return { kind: 'codebase_repo_or_mr', url };
    }
    if (/https?:\/\/(?:www\.)?github\.com\//i.test(url)) {
      return { kind: 'github', url };
    }
    return { kind: 'web_url', url };
  }

  return { kind: 'raw_snippet' };
}

/**
 * Detects whether a user chat turn intends to feed a URL / local code path / code block
 * into the `PageIndex × LLM Wiki` knowledge tree.
 */
export function detectChatIngestIntent(text: string): {
  shouldIngest: boolean;
  input: string;
  note?: string;
} {
  const trimmed = text.trim();
  if (!trimmed) return { shouldIngest: false, input: '' };

  const hasExplicitVerb =
    /(?:记住|记一下|沉淀|入库|存进(?:知识库|记忆|wiki)|收进(?:知识库|记忆)|学一下|读一下并记住|加入知识树|建(?:立)?记忆树|ingest)/i.test(
      trimmed,
    );
  const url = extractFirstUrl(trimmed);
  const hasCodeFence = /```[\s\S]{20,}```/.test(trimmed);

  // Case 1: Bare URL drop (or URL + tiny comment)
  if (url) {
    const withoutUrl = trimmed.replace(url, '').trim();
    if (withoutUrl.length <= 16 || hasExplicitVerb) {
      return {
        shouldIngest: true,
        input: url,
        note: withoutUrl || undefined,
      };
    }
  }

  // Case 2: Local file/dir path with explicit ingest verb or bare existing path
  const pathMatch = trimmed.match(/(?:^|\s)((?:~\/|\/)[A-Za-z0-9._\-\/]+)/);
  if (pathMatch?.[1]) {
    const candidate = expandHome(pathMatch[1]);
    if (existsSync(candidate)) {
      const rest = trimmed.replace(pathMatch[1], '').trim();
      if (rest.length <= 16 || hasExplicitVerb) {
        return {
          shouldIngest: true,
          input: candidate,
          note: rest || undefined,
        };
      }
    }
  }

  // Case 3: Code block pasted with explicit remember/ingest intent
  if (hasCodeFence && hasExplicitVerb) {
    return {
      shouldIngest: true,
      input: trimmed,
    };
  }

  return { shouldIngest: false, input: '' };
}

function extractKeywordsFromText(text: string, max = 6): string[] {
  const counts = new Map<string, number>();
  const engMatches = text.match(/\b[A-Za-z][A-Za-z0-9_.-]{2,28}\b/g) ?? [];
  const skip = new Set([
    'const',
    'export',
    'import',
    'return',
    'function',
    'async',
    'await',
    'interface',
    'class',
    'string',
    'number',
    'boolean',
    'undefined',
    'null',
    'true',
    'false',
    'from',
    'this',
    'that',
    'with',
    'default',
    'public',
    'private',
    'readonly',
    'void',
    'http',
    'https',
  ]);
  for (const w of engMatches) {
    const low = w.toLowerCase();
    if (skip.has(low)) continue;
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  const zhMatches = text.match(/[\u4e00-\u9fa5]{2,8}/g) ?? [];
  for (const w of zhMatches) {
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([k]) => k);
}

function summarizeLines(lines: string[], fallback: string): string {
  const substantive = lines
    .map((l) => l.trim().replace(/^[-*#>+\s]+/, '').replace(/`+/g, ''))
    .filter((l) => l.length >= 4 && !/^```/.test(l))
    .slice(0, 3)
    .join(' ');
  const cleaned = substantive.replace(/\s+/g, ' ').trim();
  return (cleaned || fallback).slice(0, 180);
}

function findBlockEndLine(lines: string[], startIdx: number, lang: 'brace' | 'indent'): number {
  if (lang === 'indent') {
    const startIndent = (lines[startIdx]?.match(/^(\s*)/)?.[1] ?? '').length;
    let endIdx = startIdx;
    for (let i = startIdx + 1; i < lines.length && i < startIdx + 200; i++) {
      const line = lines[i] ?? '';
      if (!line.trim()) continue;
      const curIndent = (line.match(/^(\s*)/)?.[1] ?? '').length;
      if (curIndent <= startIndent) break;
      endIdx = i;
    }
    return endIdx + 1;
  }

  let depth = 0;
  let seenOpen = false;
  for (let i = startIdx; i < lines.length && i < startIdx + 260; i++) {
    const line = lines[i] ?? '';
    for (const ch of line) {
      if (ch === '{') {
        depth += 1;
        seenOpen = true;
      } else if (ch === '}') {
        depth -= 1;
        if (seenOpen && depth <= 0) {
          return i + 1;
        }
      }
    }
  }
  return Math.min(lines.length, startIdx + 15);
}

/**
 * Deterministic Code Symbol PageIndex Parser (TS/JS, Python, Go, Swift, Rust).
 * Produces exact 1-based `start_line` and `end_line` anchors for every top-level symbol!
 */
export function parseCodeSymbolsToNodes(
  content: string,
  filePath: string,
  idPrefix: string,
  url?: string,
): PageIndexNode[] {
  const lines = content.split(/\r?\n/);
  const ext = extname(filePath).toLowerCase();
  const isPython = ext === '.py';
  const nodes: PageIndexNode[] = [];
  let seq = 0;

  const patterns: Array<{ re: RegExp; kind: string; mode: 'brace' | 'indent' }> = isPython
    ? [
        { re: /^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)/, kind: 'class', mode: 'indent' },
        { re: /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)/, kind: 'def', mode: 'indent' },
      ]
    : [
        {
          re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)/,
          kind: 'class',
          mode: 'brace',
        },
        {
          re: /^\s*(?:export\s+)?(?:interface|type|struct|enum|protocol|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/,
          kind: 'type',
          mode: 'brace',
        },
        {
          re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)/,
          kind: 'function',
          mode: 'brace',
        },
        {
          re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)/,
          kind: 'func',
          mode: 'brace',
        },
        {
          re: /^\s*(?:public\s+|internal\s+|private\s+)?(?:final\s+)?(?:class|struct|enum|actor|func)\s+([A-Za-z_][A-Za-z0-9_]*)/,
          kind: 'symbol',
          mode: 'brace',
        },
        {
          re: /^\s*export\s+const\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:async\s+)?\(/,
          kind: 'const_fn',
          mode: 'brace',
        },
      ];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const pat of patterns) {
      const m = line.match(pat.re);
      if (!m?.[1]) continue;
      seq += 1;
      const startLine = i + 1;
      const endLine = findBlockEndLine(lines, i, pat.mode);
      const snippetLines = lines.slice(i, Math.min(endLine, i + 6));
      const prevComment =
        i > 0 && /^\s*(?:\/\/|#|\/\*|\*)/.test(lines[i - 1]!)
          ? lines[i - 1]!.replace(/^\s*(?:\/\/|#|\/\*|\*)+/, '').trim()
          : '';
      nodes.push({
        node_id: `${idPrefix}_s${seq}`,
        title: `${pat.kind} ${m[1]}`,
        summary:
          prevComment ||
          summarizeLines(snippetLines, `${pat.kind} ${m[1]} (${filePath}:${startLine}-${endLine})`),
        anchor: {
          file_path: filePath,
          start_line: startLine,
          end_line: endLine,
          ...(url ? { url } : {}),
        },
        keywords: [m[1], ...extractKeywordsFromText(snippetLines.join('\n'), 4)].slice(0, 5),
        children: [],
      });
      break;
    }
    if (nodes.length >= 40) break;
  }

  return nodes;
}

/**
 * Deterministic Markdown Heading Tree Parser.
 * Builds a true nested `PageIndexNode[]` hierarchy matching `#`..`####` headings with exact line ranges!
 */
export function parseMarkdownHeadingsToTree(
  markdown: string,
  idPrefix: string,
  anchorBase: { file_path?: string; url?: string } = {},
): PageIndexNode[] {
  const lines = markdown.split(/\r?\n/);
  interface HeadingRec {
    level: number;
    title: string;
    startLine: number;
    endLine: number;
    node: PageIndexNode;
  }
  const headings: HeadingRec[] = [];
  let inFence = false;
  let seq = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (!m?.[1] || !m[2]) continue;
    seq += 1;
    headings.push({
      level: m[1].length,
      title: m[2].trim(),
      startLine: i + 1,
      endLine: lines.length,
      node: {
        node_id: `${idPrefix}_h${seq}`,
        title: m[2].trim(),
        summary: '',
        anchor: {
          ...(anchorBase.file_path ? { file_path: anchorBase.file_path } : {}),
          ...(anchorBase.url ? { url: anchorBase.url } : {}),
          section: m[2].trim(),
          start_line: i + 1,
          end_line: lines.length,
        },
        keywords: [],
        children: [],
      },
    });
  }

  if (headings.length === 0) {
    return [
      {
        node_id: `${idPrefix}_root`,
        title: summarizeLines(lines.slice(0, 3), '核心内容').slice(0, 48),
        summary: summarizeLines(lines, '知识正文摘要'),
        anchor: {
          ...(anchorBase.file_path ? { file_path: anchorBase.file_path } : {}),
          ...(anchorBase.url ? { url: anchorBase.url } : {}),
          start_line: 1,
          end_line: Math.max(1, lines.length),
        },
        keywords: extractKeywordsFromText(markdown, 6),
        children: [],
      },
    ];
  }

  // Compute exact end_line for each heading (stops before next heading of <= level)
  for (let i = 0; i < headings.length; i++) {
    const cur = headings[i]!;
    let end = lines.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j]!.level <= cur.level) {
        end = headings[j]!.startLine - 1;
        break;
      }
    }
    cur.endLine = Math.max(cur.startLine, end);
    cur.node.anchor.end_line = cur.endLine;
    const bodyLines = lines.slice(cur.startLine, Math.min(cur.endLine, cur.startLine + 12));
    cur.node.summary = summarizeLines(bodyLines, cur.title);
    cur.node.keywords = extractKeywordsFromText(`${cur.title}\n${bodyLines.join('\n')}`, 5);
  }

  const roots: PageIndexNode[] = [];
  const stack: HeadingRec[] = [];
  for (const h of headings) {
    while (stack.length > 0 && stack[stack.length - 1]!.level >= h.level) {
      stack.pop();
    }
    if (stack.length === 0) {
      roots.push(h.node);
    } else {
      stack[stack.length - 1]!.node.children.push(h.node);
    }
    stack.push(h);
  }
  return roots;
}

/**
 * Deterministic universal PageIndex tree builder (works 100% offline/hermetically on
 * local directories, single code files, Markdown docs, or raw snippets).
 */
export function buildDeterministicPageIndexTree(input: {
  sourceId: string;
  title: string;
  content: string;
  sourceKind: KnowledgeSourceKind;
  localPath?: string;
  originUrl?: string;
  scannedFiles?: Array<{ relPath: string; absPath: string; content: string }>;
}): {
  title: string;
  summary: string;
  tags: string[];
  nodes: PageIndexNode[];
} {
  // Multi-file directory tree
  if (input.scannedFiles && input.scannedFiles.length > 0) {
    const fileNodes: PageIndexNode[] = [];
    const allTextParts: string[] = [];
    input.scannedFiles.forEach((f, idx) => {
      const fLines = f.content.split(/\r?\n/);
      const ext = extname(f.relPath).toLowerCase();
      const children = CODE_EXTENSIONS.has(ext)
        ? parseCodeSymbolsToNodes(f.content, f.absPath, `${input.sourceId}_f${idx + 1}`, input.originUrl)
        : parseMarkdownHeadingsToTree(f.content, `${input.sourceId}_f${idx + 1}`, {
            file_path: f.absPath,
            url: input.originUrl,
          });
      allTextParts.push(`${f.relPath} ${children.map((c) => c.title).join(' ')}`);
      fileNodes.push({
        node_id: `${input.sourceId}_f${idx + 1}`,
        title: f.relPath,
        summary:
          children.length > 0
            ? `包含 ${children.length} 个主要节点：${children
                .slice(0, 4)
                .map((c) => c.title)
                .join('、')}`
            : summarizeLines(fLines.slice(0, 8), f.relPath),
        anchor: {
          file_path: f.absPath,
          start_line: 1,
          end_line: Math.max(1, fLines.length),
        },
        keywords: extractKeywordsFromText(`${f.relPath}\n${f.content.slice(0, 1200)}`, 5),
        children,
      });
    });

    return {
      title: input.title,
      summary: `本地代码目录「${input.title}」共索引 ${fileNodes.length} 个核心文件，支持按符号与精确行号推理直达。`,
      tags: extractKeywordsFromText(`${input.title} ${allTextParts.join(' ')}`, 6),
      nodes: fileNodes,
    };
  }

  // Single code file or fenced code block
  const isCodeFile = Boolean(input.localPath && CODE_EXTENSIONS.has(extname(input.localPath).toLowerCase()));
  const codeFenceMatch = input.content.match(/```([a-zA-Z0-9_-]*)\r?\n([\s\S]+?)```/);
  if (isCodeFile || (input.sourceKind === 'raw_snippet' && codeFenceMatch?.[2])) {
    const codeText = isCodeFile ? input.content : codeFenceMatch![2]!;
    // P2-3: Account for leading prose + opening ``` fence line so start_line/end_line map 1:1 to sourceFilePath!
    const codeLineOffset =
      !isCodeFile && codeFenceMatch && typeof codeFenceMatch.index === 'number'
        ? input.content.slice(0, codeFenceMatch.index).split(/\r?\n/).length
        : 0;
    const extHint = isCodeFile
      ? input.localPath!
      : `snippet.${(codeFenceMatch?.[1] || 'ts').toLowerCase()}`;
    const rawSymbolNodes = parseCodeSymbolsToNodes(
      codeText,
      input.localPath ?? extHint,
      input.sourceId,
      input.originUrl,
    );
    const shiftLineNumbers = (items: PageIndexNode[]): PageIndexNode[] =>
      codeLineOffset === 0
        ? items
        : items.map((n) => ({
            ...n,
            anchor: {
              ...n.anchor,
              ...(typeof n.anchor.start_line === 'number'
                ? { start_line: n.anchor.start_line + codeLineOffset }
                : {}),
              ...(typeof n.anchor.end_line === 'number'
                ? { end_line: n.anchor.end_line + codeLineOffset }
                : {}),
            },
            children: shiftLineNumbers(n.children),
          }));
    const symbolNodes = shiftLineNumbers(rawSymbolNodes);
    const totalLines = Math.max(1, codeText.split(/\r?\n/).length);
    const nodes =
      symbolNodes.length > 0
        ? symbolNodes
        : [
            {
              node_id: `${input.sourceId}_code1`,
              title: input.title,
              summary: summarizeLines(codeText.split(/\r?\n/), input.title),
              anchor: {
                file_path: input.localPath ?? extHint,
                start_line: 1 + codeLineOffset,
                end_line: totalLines + codeLineOffset,
              },
              keywords: extractKeywordsFromText(codeText, 6),
              children: [],
            },
          ];
    return {
      title: input.title,
      summary: `提取 ${nodes.length} 个代码结构节点（总计 ${totalLines} 行），保留精确 file_path:start_line-end_line 锚点。`,
      tags: extractKeywordsFromText(`${input.title}\n${codeText.slice(0, 2000)}`, 6),
      nodes,
    };
  }

  // Markdown / Document / Web / Raw text
  const nodes = parseMarkdownHeadingsToTree(input.content, input.sourceId, {
    file_path: input.localPath,
    url: input.originUrl,
  });
  const firstHeading = nodes[0]?.title;
  const resolvedTitle =
    input.title && input.title !== '未命名知识'
      ? input.title
      : firstHeading || '工程知识沉淀';
  return {
    title: resolvedTitle,
    summary: summarizeLines(
      input.content.split(/\r?\n/).filter((l) => !l.trim().startsWith('#')),
      resolvedTitle,
    ),
    tags: extractKeywordsFromText(`${resolvedTitle}\n${input.content.slice(0, 2500)}`, 6),
    nodes,
  };
}

function flattenTreePreview(
  nodes: PageIndexNode[],
  sourceId: string,
  maxItems = 8,
): Array<{ node_id: string; title: string; summary: string; anchor_label?: string; source_id: string }> {
  const out: Array<{ node_id: string; title: string; summary: string; anchor_label?: string; source_id: string }> = [];
  const visit = (list: PageIndexNode[], depth: number) => {
    for (const n of list) {
      if (out.length >= maxItems) return;
      const anchor = n.anchor ?? {};
      const anchorLabel = anchor.file_path
        ? `${basename(anchor.file_path)}${anchor.start_line ? `:${anchor.start_line}${anchor.end_line && anchor.end_line !== anchor.start_line ? `-${anchor.end_line}` : ''}` : ''}`
        : anchor.section
          ? `§ ${anchor.section}`
          : anchor.start_line
            ? `L${anchor.start_line}-${anchor.end_line ?? anchor.start_line}`
            : undefined;
      out.push({
        node_id: n.node_id,
        title: `${'  '.repeat(Math.min(2, depth))}${n.title}`,
        summary: n.summary,
        anchor_label: anchorLabel,
        source_id: sourceId,
      });
      if (Array.isArray(n.children) && n.children.length > 0) {
        visit(n.children, depth + 1);
      }
    }
  };
  visit(nodes, 0);
  return out;
}

export function buildKnowledgeIngestedA2UICard(
  source: KnowledgeSource,
  tree: PageIndexNode[],
): A2UICardBlock {
  const preview = flattenTreePreview(tree, source.id, 8);
  const entities: A2UIEntityChip[] = preview.slice(0, 4).map((p) => ({
    kind: 'knowledge_node',
    label: p.title.trim().slice(0, 26),
    node_id: p.node_id,
    source_id: source.id,
  }));
  if (source.origin_url) {
    entities.unshift({
      kind: source.source_kind.startsWith('feishu_') ? 'doc' : source.source_kind === 'codebase_repo_or_mr' ? 'mr' : 'url',
      label: source.title.slice(0, 26),
      url: source.origin_url,
    });
  }

  return {
    card_kind: 'knowledge_ingested',
    badge_label: 'PageIndex × LLM Wiki',
    headline: `🧠 已沉淀进长期记忆树：${source.title}`,
    bullets: [
      source.summary,
      `结构索引：${source.node_count} 个推理节点 · 标签：${source.tags.slice(0, 5).join('、') || '通用'}${source.wiki_links.length > 0 ? ` · 关联 Wiki：${source.wiki_links.map((w) => `[[${w}]]`).join(' ')}` : ''}`,
    ].filter(Boolean),
    entities,
    tree_preview: preview,
    actions: [
      {
        id: `open_tree_${source.id}`,
        label: '查看知识树节点',
        variant: 'primary',
        icon: '🧠',
        state: 'idle',
        command: {
          kind: 'open_knowledge_node',
          payload: {
            source_id: source.id,
            node_id: preview[0]?.node_id,
          },
        },
      },
      {
        id: `ask_tree_${source.id}`,
        label: '基于这份记忆深聊',
        variant: 'secondary',
        icon: '💬',
        state: 'idle',
        command: {
          kind: 'send_prompt',
          payload: {
            session_key: 'chief',
            prompt: `基于刚沉淀的知识树「${source.title}」（source_id=${source.id}），帮我提炼 3 个最值得关注的风险或架构要点。`,
          },
        },
      },
    ],
  };
}

function normalizeCodexTreeNodes(
  rawNodes: unknown,
  sourceId: string,
  fallbackAnchor: KnowledgeAnchor,
): PageIndexNode[] {
  if (!Array.isArray(rawNodes)) return [];
  let seq = 0;
  const convert = (items: unknown[]): PageIndexNode[] => {
    const res: PageIndexNode[] = [];
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const obj = raw as Record<string, unknown>;
      const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : '';
      if (!title) continue;
      seq += 1;
      const rawId = typeof obj.node_id === 'string' && obj.node_id.trim() ? obj.node_id.trim() : `n${seq}`;
      const nodeId = rawId.startsWith(sourceId) ? rawId : `${sourceId}_${rawId}`;
      const rawAnchor = (obj.anchor && typeof obj.anchor === 'object' ? obj.anchor : {}) as Record<
        string,
        unknown
      >;
      const anchor: KnowledgeAnchor = {
        ...(typeof rawAnchor.url === 'string' ? { url: rawAnchor.url } : fallbackAnchor.url ? { url: fallbackAnchor.url } : {}),
        ...(typeof rawAnchor.file_path === 'string'
          ? { file_path: rawAnchor.file_path }
          : fallbackAnchor.file_path
            ? { file_path: fallbackAnchor.file_path }
            : {}),
        ...(typeof rawAnchor.start_line === 'number' ? { start_line: rawAnchor.start_line } : {}),
        ...(typeof rawAnchor.end_line === 'number' ? { end_line: rawAnchor.end_line } : {}),
        ...(typeof rawAnchor.section === 'string' ? { section: rawAnchor.section } : {}),
      };
      res.push({
        node_id: nodeId,
        source_id: sourceId,
        title,
        summary:
          typeof obj.summary === 'string' && obj.summary.trim() ? obj.summary.trim() : title,
        anchor,
        keywords: Array.isArray(obj.keywords)
          ? obj.keywords.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
          : [],
        children: Array.isArray(obj.children) ? convert(obj.children) : [],
      });
    }
    return res;
  };
  return convert(rawNodes);
}

export interface KnowledgeEngineOptions {
  stateDir: string;
  db: SpyDb;
  bus: EventBus;
  memory: MemoryManager;
  cmd?: CommandRunner;
  codex?: CodexRunnerPort;
  larkCliBin?: string;
  bytedCliBin?: string;
  larkProfileProvider?: () => string;
  skillPath?: string;
  useCodexSkill?: boolean;
  maxDailyAutoLlm?: number;
  onBadgeChanged?: () => void;
  now?: () => number;
}

export interface KnowledgeIngestRequest {
  input: string;
  note?: string;
  title?: string;
  session_key?: string;
  turn_id?: string;
  use_codex_skill?: boolean;
  origin_mode?: KnowledgeOriginMode;
  category?: KnowledgeCategory;
  scope?: KnowledgeScope;
  trust_tier?: KnowledgeTrustTier;
  progressJobId?: string;
  progressTargetId?: string;
}

export interface KnowledgeIngestResult {
  ok: boolean;
  skipped?: boolean;
  skipReason?: string;
  source: KnowledgeSource;
  tree: PageIndexNode[];
  wikiMarkdown: string;
  a2uiCard: A2UICardBlock;
}

export interface RetrievedKnowledgeContext {
  promptBlock: string;
  citations: A2UIEntityChip[];
  matchedSources: KnowledgeSource[];
  matchedNodes: PageIndexNode[];
}

export class KnowledgeEngine {
  readonly sourcesDir: string;
  readonly indexDir: string;
  readonly wikiDir: string;
  readonly skillPath: string;
  readonly maxDailyAutoLlm: number;

  private readonly stateDir: string;
  private readonly db: SpyDb;
  private readonly bus: EventBus;
  private readonly memory: MemoryManager;
  private readonly cmd?: CommandRunner;
  private readonly codex?: CodexRunnerPort;
  private readonly larkCliBin: string;
  private readonly bytedCliBin: string;
  private readonly larkProfileProvider?: () => string;
  private readonly useCodexSkillDefault: boolean;
  private readonly onBadgeChanged?: () => void;
  private readonly now: () => number;
  private autoQueue: Promise<void> = Promise.resolve();
  private readonly inflightAutoInputs = new Set<string>();
  private readonly learningRepoPaths = new Set<string>();
  private readonly activeProgressJobs = new Map<string, KnowledgeProgressEvent>();

  constructor(opts: KnowledgeEngineOptions) {
    this.stateDir = opts.stateDir;
    this.db = opts.db;
    this.bus = opts.bus;
    this.memory = opts.memory;
    this.cmd = opts.cmd;
    this.codex = opts.codex;
    this.larkCliBin = opts.larkCliBin ?? 'lark-cli';
    this.bytedCliBin = opts.bytedCliBin ?? 'bytedcli';
    this.larkProfileProvider = opts.larkProfileProvider;
    this.skillPath = opts.skillPath ?? resolveSkillPath();
    this.useCodexSkillDefault = opts.useCodexSkill ?? false;
    this.maxDailyAutoLlm = Math.max(1, opts.maxDailyAutoLlm ?? 20);
    this.onBadgeChanged = opts.onBadgeChanged;
    this.now = opts.now ?? (() => Date.now());

    this.sourcesDir = join(this.memory.memoryDir, 'sources');
    this.indexDir = join(this.memory.memoryDir, 'index');
    this.wikiDir = join(this.memory.memoryDir, 'wiki');
    mkdirSync(this.sourcesDir, { recursive: true });
    mkdirSync(this.indexDir, { recursive: true });
    mkdirSync(this.wikiDir, { recursive: true });
  }

  getAutoLearnUsageToday(ts: number = this.now()): number {
    const key = `knowledge:auto_llm_day:${formatDay(ts)}`;
    return Number(this.db.getCursor(key) ?? '0') || 0;
  }

  private incrementAutoLearnUsageToday(ts: number = this.now()): number {
    const key = `knowledge:auto_llm_day:${formatDay(ts)}`;
    const next = this.getAutoLearnUsageToday(ts) + 1;
    this.db.setCursor(key, String(next), ts);
    return next;
  }

  getIgnoredPatterns(): string[] {
    const raw = this.db.getCursor('knowledge:ignored_patterns');
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed)
        ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : [];
    } catch {
      return [];
    }
  }

  addIgnoredPattern(pattern: string): string[] {
    const clean = pattern.trim();
    if (!clean) return this.getIgnoredPatterns();
    const list = [...new Set([...this.getIgnoredPatterns(), clean])];
    this.db.setCursor('knowledge:ignored_patterns', JSON.stringify(list), this.now());
    this.bus.emit({ type: 'knowledge.updated', summary: this.getSummary() });
    return list;
  }

  removeIgnoredPattern(pattern: string): string[] {
    const clean = pattern.trim().toLowerCase();
    const list = this.getIgnoredPatterns().filter((p) => p.toLowerCase() !== clean);
    this.db.setCursor('knowledge:ignored_patterns', JSON.stringify(list), this.now());
    this.bus.emit({ type: 'knowledge.updated', summary: this.getSummary() });
    return list;
  }

  isInputIgnored(input: string): boolean {
    const low = input.trim().toLowerCase();
    if (!low) return false;
    return this.getIgnoredPatterns().some((pat) => low.includes(pat.toLowerCase()));
  }

  /**
   * Enqueues a low-priority background auto-learning job (strictly serialized concurrency=1,
   * never blocking interactive chat/watcher turns!). Applies ignore-pattern filter, 24h hash dedup,
   * and the daily soft LLM cap (20/day -> graceful deterministic fallback).
   */
  enqueueAutoIngest(req: Omit<KnowledgeIngestRequest, 'session_key'>): Promise<KnowledgeIngestResult | null> {
    const rawInput = req.input.trim();
    if (!rawInput || this.isInputIgnored(rawInput)) {
      return Promise.resolve(null);
    }
    // v5 Hard Guard: NEVER silently auto-ingest local Git repositories! Local repos MUST go through
    // the explicit opt-in checklist (`learnApprovedRepos`) with live progress UI.
    if (req.origin_mode === 'auto_repo') {
      return Promise.resolve(null);
    }
    const dedupKey = createHash('sha256').update(rawInput.slice(0, 600)).digest('hex').slice(0, 14);
    if (this.inflightAutoInputs.has(dedupKey)) {
      return Promise.resolve(null);
    }
    this.inflightAutoInputs.add(dedupKey);

    const run = this.autoQueue
      .catch(() => {})
      .then(async (): Promise<KnowledgeIngestResult | null> => {
        try {
          return await this.ingest({
            ...req,
            origin_mode: req.origin_mode ?? 'auto_doc',
          });
        } catch {
          return null;
        } finally {
          this.inflightAutoInputs.delete(dedupKey);
        }
      });
    this.autoQueue = run.then(() => undefined);
    return run;
  }

  async drainAutoQueue(): Promise<void> {
    await this.autoQueue.catch(() => {});
  }

  private emitStep(
    sessionKey: string | undefined,
    turnId: string,
    kind: 'tool_start' | 'tool_end' | 'reasoning_delta',
    title: string,
    content?: string,
  ): void {
    if (!sessionKey) return;
    const ev = this.db.appendTraceEvent({
      turn_id: turnId,
      session_key: sessionKey,
      kind,
      title,
      content,
      tool_name: 'memory-ingest',
      created_at: this.now(),
    });
    this.bus.emit({ type: 'trace.event', event: ev });
  }

  /**
   * Resolves a remote Codebase/GitHub repository URL (e.g. `https://code.byted.org/growth/ugflow-platform`)
   * to an existing local Git clone on disk so we can inspect the REAL source tree instead of a 3-line URL stub!
   */
  resolveLocalRepoForUrl(url: string): { repoPath: string; remoteUrl: string | null } | null {
    const targetKey = normalizeGitRepoKey(url);
    if (!targetKey) return null;
    const [targetHost, , targetRepoName] = targetKey.split('/');

    const candidateDirs = new Set<string>();
    for (const s of this.db.listKnowledgeSources(300)) {
      if (s.local_path && existsSync(s.local_path)) {
        candidateDirs.add(resolve(s.local_path));
      }
    }
    for (const r of this.memory.getDiscoveredRepos()) {
      const p = resolve(expandHome(r.repo));
      if (existsSync(p) && existsSync(join(p, '.git'))) {
        candidateDirs.add(p);
      }
    }
    // Also read `REPOS.md` directly so manually added or persisted repo bindings always resolve!
    const reposMd = this.memory.read('REPOS.md');
    for (const line of reposMd.split(/\r?\n/)) {
      const repoMatch = line.match(/\brepo=([^\s|]+)/);
      if (!repoMatch?.[1]) continue;
      const p = resolve(expandHome(repoMatch[1].trim()));
      if (existsSync(p) && existsSync(join(p, '.git'))) {
        candidateDirs.add(p);
      }
    }
    for (const c of this.discoverLocalRepoCandidates({ maxRepos: 80 })) {
      candidateDirs.add(resolve(c.repo_path));
    }

    let nameFallback: { repoPath: string; remoteUrl: string | null } | null = null;
    for (const repoPath of candidateDirs) {
      if (!existsSync(join(repoPath, '.git'))) continue;
      const { remoteUrl } = readGitHeadAndRemoteSync(repoPath);
      const remoteKey = remoteUrl ? normalizeGitRepoKey(remoteUrl) : null;
      if (remoteKey && remoteKey === targetKey) {
        return { repoPath, remoteUrl };
      }
      if (
        !nameFallback &&
        targetRepoName &&
        basename(repoPath).toLowerCase() === targetRepoName &&
        (!remoteUrl || (targetHost && remoteUrl.toLowerCase().includes(targetHost)))
      ) {
        nameFallback = { repoPath, remoteUrl };
      }
    }
    return nameFallback;
  }

  /**
   * Architecture-First Repository Analyzer:
   * Walks the entire repository (up to 3,500 files, depth 6), filters out generated/boilerplate glue,
   * scores files by business-logic priority, balances coverage across domain folders, extracts HTTP/RPC
   * route maps + module symbol matrices + recent git commits, and produces a DeepWiki-ready digest!
   */
  async analyzeLocalRepository(
    rootDir: string,
    maxSelectedFiles = 36,
  ): Promise<{
    scannedFiles: Array<{ relPath: string; absPath: string; content: string }>;
    architectureDigest: string;
    totalRepoFiles: number;
    remoteUrl: string | null;
    branch: string;
  }> {
    interface CandidateFile {
      relPath: string;
      absPath: string;
      dirKey: string;
      size: number;
      score: number;
    }

    const allCandidates: CandidateFile[] = [];
    const dirStats = new Map<string, { count: number; sampleFiles: string[]; totalBytes: number }>();
    let totalRepoFiles = 0;
    const MAX_WALK = 3_500;

    const visit = (dir: string, depth: number) => {
      if (totalRepoFiles >= MAX_WALK || depth > 6) return;
      let entries: string[] = [];
      try {
        entries = readdirSync(dir).sort();
      } catch {
        return;
      }
      for (const entry of entries) {
        if (totalRepoFiles >= MAX_WALK) break;
        if (entry.startsWith('.') || SKIP_DIRS.has(entry)) continue;
        const full = join(dir, entry);
        let st;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          visit(full, depth + 1);
        } else if (st.isFile()) {
          totalRepoFiles += 1;
          const relPath = relative(rootDir, full).replace(/\\/g, '/');
          const ext = extname(entry).toLowerCase();
          if (!CODE_EXTENSIONS.has(ext) && !DOC_EXTENSIONS.has(ext)) continue;
          if (st.size > 240_000) continue;

          const parts = relPath.split('/');
          const dirKey = parts.length > 1 ? parts.slice(0, Math.min(3, parts.length - 1)).join('/') : '.';
          const statEntry = dirStats.get(dirKey) ?? { count: 0, sampleFiles: [], totalBytes: 0 };
          statEntry.count += 1;
          statEntry.totalBytes += st.size;
          if (statEntry.sampleFiles.length < 8 && !isBoilerplateRepoFile(relPath)) {
            statEntry.sampleFiles.push(entry);
          }
          dirStats.set(dirKey, statEntry);

          let firstLines = '';
          if (/^readme\.md$/i.test(entry)) {
            try {
              firstLines = readFileSync(full, 'utf8').slice(0, 400);
            } catch {
              // ignore
            }
          }
          const score = scoreRepoFile(relPath, st.size, firstLines);
          allCandidates.push({ relPath, absPath: full, dirKey, size: st.size, score });
        }
      }
    };
    visit(rootDir, 0);

    // Prioritize high-signal business files while enforcing per-directory diversity so no single
    // folder starves the rest of the repository's business domains!
    const nonBoilerplate = allCandidates
      .filter((c) => c.score > -50)
      .sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));
    const pool = nonBoilerplate.length > 0 ? nonBoilerplate : allCandidates.sort((a, b) => b.score - a.score);

    const selected: CandidateFile[] = [];
    const perDirCount = new Map<string, number>();
    const maxPerDir = pool.length > 16 ? 5 : maxSelectedFiles;

    for (const cand of pool) {
      if (selected.length >= maxSelectedFiles) break;
      const used = perDirCount.get(cand.dirKey) ?? 0;
      if (used >= maxPerDir) continue;
      perDirCount.set(cand.dirKey, used + 1);
      selected.push(cand);
    }
    // Fill remaining slots if diversity cap left room
    if (selected.length < maxSelectedFiles) {
      const picked = new Set(selected.map((s) => s.relPath));
      for (const cand of pool) {
        if (selected.length >= maxSelectedFiles) break;
        if (picked.has(cand.relPath)) continue;
        selected.push(cand);
      }
    }

    const scannedFiles: Array<{ relPath: string; absPath: string; content: string }> = [];
    for (const item of selected) {
      try {
        const content = readFileSync(item.absPath, 'utf8');
        scannedFiles.push({ relPath: item.relPath, absPath: item.absPath, content });
      } catch {
        // ignore unreadable file
      }
    }

    const { branch, remoteUrl } = readGitHeadAndRemoteSync(rootDir);

    // 1. Directory & Module Map
    const dirLines = [...dirStats.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 45)
      .map(
        ([dir, info]) =>
          `- \`${dir}/\` (${info.count} files${info.sampleFiles.length > 0 ? `: ${info.sampleFiles.join(', ')}` : ''})`,
      );

    // 2. Extracted HTTP/RPC Routes grouped by section comment
    const allRoutes: Array<ExtractedRouteEntry & { file: string }> = [];
    for (const f of scannedFiles) {
      if (/(?:router|routes|server|app|api)\.(?:ts|tsx|js|go|py)$/i.test(f.relPath)) {
        for (const r of extractRoutesFromSource(f.relPath, f.content)) {
          allRoutes.push({ ...r, file: f.relPath });
        }
      }
    }
    const routeGroups = new Map<string, Array<ExtractedRouteEntry & { file: string }>>();
    for (const r of allRoutes) {
      const grp = routeGroups.get(r.section) ?? [];
      grp.push(r);
      routeGroups.set(r.section, grp);
    }
    const routeDigestLines: string[] = [];
    for (const [sec, items] of [...routeGroups.entries()].slice(0, 28)) {
      const firstLine = items[0]!.line;
      const lastLine = items[items.length - 1]!.line;
      const file = items[0]!.file;
      const sample = items
        .slice(0, 6)
        .map((r) => `${r.method} ${r.path}${r.handler ? ` -> ${r.handler}` : ''}`)
        .join(' ; ');
      routeDigestLines.push(
        `- **${sec}** (\`${file}:${firstLine}-${lastLine}\`, 共 ${items.length} 条): ${sample}${items.length > 6 ? ` 等` : ''}`,
      );
    }

    // 3. Domain Module Symbol Matrix
    const symbolMatrixLines: string[] = [];
    for (const f of scannedFiles.slice(0, 30)) {
      const ext = extname(f.relPath).toLowerCase();
      if (!CODE_EXTENSIONS.has(ext)) continue;
      const syms = parseCodeSymbolsToNodes(f.content, f.relPath, 'm')
        .slice(0, 8)
        .map((s) => `${s.title}(L${s.anchor.start_line}-${s.anchor.end_line})`);
      const lineCount = f.content.split(/\r?\n/).length;
      symbolMatrixLines.push(
        `- \`${f.relPath}\` (${lineCount} lines)${syms.length > 0 ? `: ${syms.join(', ')}` : ''}`,
      );
    }

    // 4. Recent Git Activity (read-only, best effort)
    let recentCommits = '';
    if (this.cmd && existsSync(join(rootDir, '.git'))) {
      try {
        const logRes = await this.cmd.run(
          'git',
          ['-C', rootDir, 'log', '-n', '15', '--pretty=format:%h %ad %s', '--date=short'],
          { timeoutMs: 3_000 },
        );
        if (logRes.code === 0 && logRes.stdout.trim()) {
          recentCommits = logRes.stdout.trim();
        }
      } catch {
        // ignore git log errors
      }
    }

    // 5. Concise Tech Stack Line (from package.json / go.mod without making it a whole chapter)
    let techStackLine = '';
    const pkgPath = join(rootDir, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
          name?: string;
          dependencies?: Record<string, string>;
        };
        const deps = Object.keys(pkg.dependencies ?? {})
          .filter((d) => /react|vue|lynx|gulu|express|koa|next|mobx|redux|sequelize|typeorm|lark|tcc|semi|antd|formily/i.test(d))
          .slice(0, 12);
        techStackLine = `Node/TS (${pkg.name || basename(rootDir)}): ${deps.join(', ')}`;
      } catch {
        // ignore
      }
    }

    // 6. High-Signal Excerpts of Top Core Business Files
    const excerptBlocks: string[] = [];
    let excerptBudget = 16_000;
    for (const f of scannedFiles.slice(0, 14)) {
      if (excerptBudget <= 400) break;
      const chunk = f.content.slice(0, Math.min(2_200, excerptBudget));
      excerptBlocks.push(`### FILE: ${f.relPath}\n\`\`\`\n${chunk}\n\`\`\``);
      excerptBudget -= chunk.length;
    }

    const architectureDigest = [
      `# Repository Architecture Blueprint: ${basename(rootDir)}`,
      `- local_path: ${rootDir}`,
      `- branch: ${branch}`,
      ...(remoteUrl ? [`- remote_url: ${remoteUrl}`] : []),
      `- scanned_total_files: ${totalRepoFiles} (prioritized ${scannedFiles.length} core business files, excluded boilerplate/generated glue)`,
      ...(techStackLine ? [`- tech_stack: ${techStackLine}`] : []),
      '',
      '## 1. Directory & Module Map (Full Repository Overview)',
      ...(dirLines.length > 0 ? dirLines : ['- (single-directory repo)']),
      ...(routeDigestLines.length > 0
        ? ['', '## 2. Extracted HTTP / RPC Route Groups', ...routeDigestLines]
        : []),
      ...(symbolMatrixLines.length > 0
        ? ['', '## 3. Prioritized Business Modules & Key Symbols', ...symbolMatrixLines]
        : []),
      ...(recentCommits ? ['', '## 4. Recent Git Commits (Active Business Focus)', recentCommits] : []),
      ...(excerptBlocks.length > 0
        ? ['', '## 5. Key Core Source Excerpts (Use `rg`/`sed` in cwd to inspect deeper)', ...excerptBlocks]
        : []),
    ].join('\n');

    return { scannedFiles, architectureDigest, totalRepoFiles, remoteUrl, branch };
  }

  private async fetchSourceMaterial(
    rawInput: string,
    detected: ReturnType<typeof detectKnowledgeSourceKind>,
    explicitTitle?: string,
  ): Promise<{
    title: string;
    content: string;
    scannedFiles?: Array<{ relPath: string; absPath: string; content: string }>;
    resolvedLocalPath?: string;
    resolvedOriginUrl?: string;
    architectureDigest?: string;
    totalRepoFiles?: number;
  }> {
    const profile = this.larkProfileProvider?.()?.trim() || '';
    const withProfile = (args: string[]) => (profile ? [...args, '--profile', profile] : args);

    if (detected.kind === 'local_code' && detected.localPath) {
      const st = statSync(detected.localPath);
      if (st.isDirectory()) {
        const analysis = await this.analyzeLocalRepository(detected.localPath, 36);
        const title = explicitTitle?.trim() || basename(detected.localPath);
        const remoteHttpUrl = analysis.remoteUrl
          ? analysis.remoteUrl
              .replace(/^(?:ssh:\/\/)?git@([^:/]+)[:/](.+?)(?:\.git)?$/i, 'https://$1/$2')
              .replace(/\.git$/i, '')
          : undefined;
        return {
          title,
          content: analysis.architectureDigest,
          scannedFiles: analysis.scannedFiles,
          resolvedLocalPath: detected.localPath,
          resolvedOriginUrl:
            remoteHttpUrl && /^https?:\/\//i.test(remoteHttpUrl) ? remoteHttpUrl : undefined,
          architectureDigest: analysis.architectureDigest,
          totalRepoFiles: analysis.totalRepoFiles,
        };
      }
      const content = readFileSync(detected.localPath, 'utf8');
      return {
        title: explicitTitle?.trim() || basename(detected.localPath),
        content,
        resolvedLocalPath: detected.localPath,
      };
    }

    if ((detected.kind === 'feishu_doc' || detected.kind === 'feishu_wiki') && detected.url) {
      if (this.cmd) {
        try {
          const res = await this.cmd.run(
            this.larkCliBin,
            withProfile([
              'docs',
              '+fetch',
              '--api-version',
              'v2',
              '--doc',
              detected.url,
              '--doc-format',
              'markdown',
              '--as',
              'user',
            ]),
            { timeoutMs: 10_000 },
          );
          if (res.code === 0 && res.stdout.trim()) {
            let md = res.stdout.trim();
            let parsedTitle = '';
            try {
              const j = JSON.parse(md) as Record<string, unknown>;
              const data = (j.data as Record<string, unknown> | undefined) ?? j;
              if (typeof data.title === 'string') parsedTitle = data.title.trim();
              if (typeof data.markdown === 'string') md = data.markdown;
              else if (typeof data.content === 'string') md = data.content;
            } catch {
              // stdout is already markdown
            }
            const firstH1 = md.match(/^#\s+(.+)$/m)?.[1]?.trim();
            return {
              title: explicitTitle?.trim() || parsedTitle || firstH1 || `飞书文档 ${detected.token ?? ''}`.trim(),
              content: md,
            };
          }
        } catch {
          // fall through
        }
      }
      return {
        title: explicitTitle?.trim() || `飞书文档 (${detected.token ?? 'doc'})`,
        content: `# 飞书文档引用\n\n- URL: ${detected.url}\n- 说明：当前离线或无权限，已保留来源链接锚点。`,
      };
    }

    if (detected.kind === 'feishu_base' && detected.url && detected.token) {
      if (this.cmd) {
        try {
          const res = await this.cmd.run(
            this.larkCliBin,
            withProfile(['base', '+table-list', '--base-token', detected.token, '--as', 'user', '--json']),
            { timeoutMs: 8_000 },
          );
          if (res.code === 0 && res.stdout.trim()) {
            const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
            const data = (parsed.data as Record<string, unknown> | undefined) ?? parsed;
            const items = Array.isArray(data.items) ? (data.items as Array<Record<string, unknown>>) : [];
            const title =
              explicitTitle?.trim() ||
              (typeof data.title === 'string' && data.title.trim()) ||
              `飞书多维表格 (${detected.token.slice(0, 8)})`;
            const mdLines = [
              `# ${title}`,
              '',
              `- URL: ${detected.url}`,
              '',
              ...items.map(
                (t) => `## ${String(t.name ?? t.table_id ?? '数据表')}\n- table_id: ${String(t.table_id ?? '')}`,
              ),
            ];
            return { title, content: mdLines.join('\n') };
          }
        } catch {
          // fall through
        }
      }
      return {
        title: explicitTitle?.trim() || `飞书多维表格 (${detected.token.slice(0, 8)})`,
        content: `# 飞书多维表格\n\n- URL: ${detected.url}`,
      };
    }

    if (detected.kind === 'codebase_repo_or_mr' && detected.url) {
      const mrMatch = detected.url.match(/code\.byted\.org\/([^/]+\/[^/]+)\/(?:merge_requests|-\/merge_requests)\/(\d+)/i);
      if (mrMatch && this.cmd) {
        try {
          const res = await this.cmd.run(
            this.bytedCliBin,
            ['--no-auto-upgrade', 'codebase', 'mr', 'view', mrMatch[2]!, '-R', mrMatch[1]!, '-j'],
            { timeoutMs: 10_000 },
          );
          if (res.code === 0 && res.stdout.trim()) {
            const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
            const data = (parsed.data as Record<string, unknown> | undefined) ?? parsed;
            const mrTitle = String(data.title ?? `MR !${mrMatch[2]}`).trim();
            const desc = String(data.description ?? data.body ?? '').trim();
            const md = [
              `# ${mrMatch[1]} !${mrMatch[2]} · ${mrTitle}`,
              '',
              `- URL: ${detected.url}`,
              ...(data.state ? [`- 状态: ${String(data.state)}`] : []),
              '',
              '## 变更说明',
              desc || '(无描述)',
            ].join('\n');
            return { title: explicitTitle?.trim() || mrTitle, content: md, resolvedOriginUrl: detected.url };
          }
        } catch {
          // fall through
        }
      }

      // Repository URL (`https://code.byted.org/<org>/<repo>`):
      // 1) First match against ALREADY-CLONED local Git repositories on disk!
      const localMatch = this.resolveLocalRepoForUrl(detected.url);
      if (localMatch && existsSync(localMatch.repoPath)) {
        const analysis = await this.analyzeLocalRepository(localMatch.repoPath, 36);
        const repoTitle = explicitTitle?.trim() || basename(localMatch.repoPath);
        return {
          title: repoTitle,
          content: analysis.architectureDigest,
          scannedFiles: analysis.scannedFiles,
          resolvedLocalPath: localMatch.repoPath,
          resolvedOriginUrl: detected.url,
          architectureDigest: analysis.architectureDigest,
          totalRepoFiles: analysis.totalRepoFiles,
        };
      }

      // 2) If not cloned locally yet, try shallow read-only clone into `<stateDir>/repo-cache/`
      const repoKey = normalizeGitRepoKey(detected.url);
      if (repoKey && this.cmd) {
        const cacheSlug = repoKey.replace(/[^a-z0-9._-]+/gi, '__');
        const cacheDir = join(this.stateDir, 'repo-cache', cacheSlug);
        try {
          if (existsSync(join(cacheDir, '.git'))) {
            await this.cmd.run('git', ['-C', cacheDir, 'pull', '--ff-only'], { timeoutMs: 15_000 });
          } else {
            mkdirSync(dirname(cacheDir), { recursive: true });
            const cloneUrl = detected.url.replace(/\/(?:tree|blob)\/.*$/i, '').replace(/\/+$/, '');
            await this.cmd.run('git', ['clone', '--depth', '1', '--single-branch', cloneUrl, cacheDir], {
              timeoutMs: 25_000,
            });
          }
          if (existsSync(join(cacheDir, '.git'))) {
            const analysis = await this.analyzeLocalRepository(cacheDir, 36);
            const repoName = repoKey.split('/').pop() || cacheSlug;
            return {
              title: explicitTitle?.trim() || repoName,
              content: analysis.architectureDigest,
              scannedFiles: analysis.scannedFiles,
              resolvedLocalPath: cacheDir,
              resolvedOriginUrl: detected.url,
              architectureDigest: analysis.architectureDigest,
              totalRepoFiles: analysis.totalRepoFiles,
            };
          }
        } catch {
          // Offline / auth-blocked -> fall through cleanly
        }
      }

      const slugTitle = detected.url.replace(/^https?:\/\/code\.byted\.org\//i, '').slice(0, 48);
      return {
        title: explicitTitle?.trim() || `Codebase · ${slugTitle}`,
        content: `# Codebase ${slugTitle}\n\n- URL: ${detected.url}`,
        resolvedOriginUrl: detected.url,
      };
    }

    if ((detected.kind === 'web_url' || detected.kind === 'github') && detected.url) {
      if (detected.kind === 'github') {
        const localMatch = this.resolveLocalRepoForUrl(detected.url);
        if (localMatch && existsSync(localMatch.repoPath)) {
          const analysis = await this.analyzeLocalRepository(localMatch.repoPath, 36);
          return {
            title: explicitTitle?.trim() || basename(localMatch.repoPath),
            content: analysis.architectureDigest,
            scannedFiles: analysis.scannedFiles,
            resolvedLocalPath: localMatch.repoPath,
            resolvedOriginUrl: detected.url,
            architectureDigest: analysis.architectureDigest,
            totalRepoFiles: analysis.totalRepoFiles,
          };
        }
      }
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5_000);
        const resp = await fetch(detected.url, { signal: controller.signal });
        clearTimeout(timer);
        if (resp.ok) {
          const rawHtml = await resp.text();
          const titleTag = rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim();
          const stripped = rawHtml
            .replace(/<script[\s\S]*?<\/script>/gi, '')
            .replace(/<style[\s\S]*?<\/style>/gi, '')
            .replace(/<h([1-4])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl, txt) => `\n${'#'.repeat(Number(lvl))} ${String(txt).replace(/<[^>]+>/g, '').trim()}\n`)
            .replace(/<[^>]+>/g, ' ')
            .replace(/[ \t]+/g, ' ')
            .replace(/\n{3,}/g, '\n\n')
            .trim()
            .slice(0, 30_000);
          return {
            title: explicitTitle?.trim() || titleTag || detected.url.slice(0, 48),
            content: stripped || `# ${detected.url}\n`,
          };
        }
      } catch {
        // Offline / sandbox fallback
      }
      const fallbackTitle = detected.url.replace(/^https?:\/\//i, '').slice(0, 48);
      return {
        title: explicitTitle?.trim() || fallbackTitle,
        content: `# ${fallbackTitle}\n\n- URL: ${detected.url}\n- 说明：当前处于离线或网络受限环境，已记录网页锚点。`,
      };
    }

    // raw_snippet
    const firstLine = rawInput
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^#+\s*/, ''))
      .find((l) => l.length >= 2 && !l.startsWith('```'));
    return {
      title: explicitTitle?.trim() || firstLine?.slice(0, 48) || '知识片段',
      content: rawInput,
    };
  }

  private async tryCodexSkillEnrichment(opts: {
    sourceId: string;
    title: string;
    sourceKind: KnowledgeSourceKind;
    content: string;
    architectureDigest?: string;
    totalRepoFiles?: number;
    note?: string;
    originUrl?: string;
    localPath?: string;
  }): Promise<{
    title?: string;
    summary?: string;
    tags?: string[];
    wiki_links?: string[];
    wiki_markdown?: string;
    domain_facts?: Array<{ key: string; fact: string }>;
    nodes?: PageIndexNode[];
  } | null> {
    if (!this.codex) return null;
    const skillText = existsSync(this.skillPath)
      ? readFileSync(this.skillPath, 'utf8')
      : 'Build a PageIndex JSON tree and Karpathy LLM Wiki summary.';
    const existingWiki = this.db
      .listKnowledgeSources(30)
      .map((s) => `- [[${s.slug}]]: ${s.title} (${s.tags.join(', ')})`)
      .join('\n');

    const isRepoDir = Boolean(
      opts.localPath &&
        existsSync(opts.localPath) &&
        (() => {
          try {
            return statSync(opts.localPath!).isDirectory();
          } catch {
            return false;
          }
        })(),
    );
    const materialBody = (opts.architectureDigest ?? opts.content).slice(0, isRepoDir ? 32_000 : 16_000);
    const repoStudyDirective = isRepoDir
      ? [
          '',
          '## Deep Codebase Study Directive (MANDATORY FOR THIS REPOSITORY)',
          `- Your working directory \`cwd\` IS the repository root: \`${opts.localPath}\`${opts.totalRepoFiles ? ` (${opts.totalRepoFiles} files)` : ''}.`,
          '- Actively run read-only `rg`, `sed -n`, `ls`, and `git log` inside `cwd` to inspect the REAL core business routers, controllers, services, middlewares, extensions, models, and frontend containers across ALL major business domains.',
          '- STRICTLY BANNED as top-level nodes: `npm start`/dev scripts, `build.sh`/SCM build glue, generic Gulu/Eden/React bootstrap boilerplate, `bam.config`/`ada-form.config`/`update-idl` codegen stubs, `CHANGELOG.md`, or single-PR `FEATURE_*.md` notes.',
          '- Produce 15–35 well-nested domain nodes covering: (1) System Architecture & Layers, (2) ALL Core Business Domains & Workflows, (3) Auth / Middleware / Multi-Cluster / PPE / Client-Server Contracts, (4) External Integrations & Data Models, and (5) Troubleshooting Playbook (common failures -> exact files & line numbers).',
          '- Every `anchor.file_path` MUST be a verified repo-relative path (e.g. `server/app/router.ts`) with real 1-based `start_line` and `end_line`.',
          '- Do NOT include `---` YAML frontmatter inside `wiki_markdown`.',
        ].join('\n')
      : '';

    const prompt = [
      skillText,
      '',
      '## Existing Wiki Pages (use for bidirectional [[wiki-links]])',
      existingWiki || '(none yet)',
      repoStudyDirective,
      '',
      '## Material To Ingest',
      `- source_id: ${opts.sourceId}`,
      `- source_kind: ${opts.sourceKind}`,
      `- suggested_title: ${opts.title}`,
      ...(opts.originUrl ? [`- url: ${opts.originUrl}`] : []),
      ...(opts.localPath ? [`- file_path: ${opts.localPath}`] : []),
      ...(opts.note ? [`- user_note: ${opts.note}`] : []),
      '',
      '```',
      materialBody,
      '```',
      '',
      'Output ONLY the required JSON object matching the schema above.',
    ].join('\n');

    try {
      const res = await this.codex.exec({
        cwd: isRepoDir && opts.localPath ? opts.localPath : this.stateDir,
        sandbox: 'read-only',
        networkAccess: false,
        ephemeral: true,
        skipGitRepoCheck: true,
        disableRetry: true,
        prompt,
      });
      if (!res.ok || !res.rawText.trim()) return null;
      const jsonMatch = res.rawText.match(/\{[\s\S]*\}/);
      if (!jsonMatch?.[0]) return null;
      const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      const nodes = normalizeCodexTreeNodes(parsed.nodes, opts.sourceId, {
        url: opts.originUrl,
        file_path: isRepoDir ? undefined : opts.localPath,
      });
      if (nodes.length === 0) return null;
      const domainFacts = Array.isArray(parsed.domain_facts)
        ? parsed.domain_facts
            .filter(
              (f): f is { key?: unknown; fact?: unknown } =>
                Boolean(f) && typeof f === 'object',
            )
            .map((f, idx) => ({
              key:
                typeof f.key === 'string' && f.key.trim()
                  ? f.key.trim().slice(0, 64)
                  : `domain_fact_${idx + 1}`,
              fact: typeof f.fact === 'string' ? f.fact.trim() : '',
            }))
            .filter((f) => f.fact.length >= 8)
            .slice(0, 16)
        : undefined;
      return {
        title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : undefined,
        summary:
          typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim() : undefined,
        tags: Array.isArray(parsed.tags)
          ? parsed.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          : undefined,
        wiki_links: Array.isArray(parsed.wiki_links)
          ? parsed.wiki_links
              .filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
              .map((w) => w.replace(/^\[\[|\]\]$/g, '').trim())
          : undefined,
        wiki_markdown:
          typeof parsed.wiki_markdown === 'string' && parsed.wiki_markdown.trim()
            ? stripLeadingYamlFrontmatter(parsed.wiki_markdown)
            : undefined,
        domain_facts: domainFacts,
        nodes,
      };
    } catch {
      return null;
    }
  }

  private computeBidirectionalWikiLinks(
    slug: string,
    tags: string[],
    title: string,
    explicitLinks: string[] = [],
  ): string[] {
    const tagSet = new Set(tags.map((t) => t.toLowerCase()));
    const titleLow = title.toLowerCase();
    const linked = new Set<string>(explicitLinks.filter((l) => l && l !== slug));
    for (const other of this.db.listKnowledgeSources(100)) {
      if (other.slug === slug) continue;
      const overlap = other.tags.some((t) => tagSet.has(t.toLowerCase()));
      const titleOverlap =
        other.title.length >= 3 &&
        (titleLow.includes(other.title.toLowerCase()) ||
          other.title.toLowerCase().includes(titleLow));
      if (overlap || titleOverlap) {
        linked.add(other.slug);
      }
    }
    return [...linked].slice(0, 8);
  }

  rebuildMasterKnowledgeIndex(): string {
    const sources = this.db.listKnowledgeSources(200);
    const totalNodes = this.db.countKnowledgeNodes();
    const rows =
      sources.length > 0
        ? sources.map((s) => {
            const links = s.wiki_links.map((w) => `[[${w}]]`).join(' ');
            const tags = s.tags.slice(0, 5).map((t) => `#${t}`).join(' ');
            return `- [[${s.slug}]] (${s.id}) | **${s.title}** [${s.source_kind}, ${s.node_count} nodes] — ${s.summary.slice(0, 110)}${tags ? ` | ${tags}` : ''}${links ? ` | 关联: ${links}` : ''}`;
          })
        : ['- （暂无已沉淀记忆；直接向分身粘贴飞书文档/Codebase MR/本地代码路径或代码片段即可自动入库）'];

    const md = [
      '# KNOWLEDGE_INDEX — 🧠 PageIndex × LLM Wiki 长期记忆主目录',
      '',
      `> 共沉淀 **${sources.length}** 份知识源、**${totalNodes}** 个精确推理树节点。先读本目录定位 \`source_id\` / \`[[wiki]]\`，再按节点锚点 \`file_path:start_line-end_line\` 或章节精准读取原文。`,
      '',
      '## 已沉淀知识源',
      ...rows,
      '',
    ].join('\n');

    this.memory.write('KNOWLEDGE_INDEX.md', md);
    return md;
  }

  async ingest(req: KnowledgeIngestRequest): Promise<KnowledgeIngestResult> {
    const ts = this.now();
    const rawInput = req.input.trim();
    if (!rawInput) {
      throw new Error('input is required for knowledge ingest');
    }

    const turnId = req.turn_id || `ki_${ts}_${randomUUID().slice(0, 6)}`;
    const detected = detectKnowledgeSourceKind(rawInput);
    const initialHash = createHash('sha256')
      .update(`${detected.kind}:${detected.url ?? detected.localPath ?? rawInput.slice(0, 500)}`)
      .digest('hex')
      .slice(0, 10);
    let sourceId = `ks_${initialHash}`;

    const originMode: KnowledgeOriginMode = req.origin_mode ?? 'manual';
    const isAuto = originMode !== 'manual';
    if (isAuto && this.isInputIgnored(rawInput)) {
      const existing = this.db.getKnowledgeSource(sourceId);
      if (existing) {
        const tree = this.db.listKnowledgeNodes(sourceId);
        return {
          ok: true,
          skipped: true,
          skipReason: 'ignored_pattern',
          source: existing,
          tree,
          wikiMarkdown: '',
          a2uiCard: buildKnowledgeIngestedA2UICard(existing, tree),
        };
      }
      throw new Error('Auto-ingest skipped by user ignore pattern');
    }

    this.emitStep(
      req.session_key,
      turnId,
      'tool_start',
      `识别知识源（${detected.kind}）并拉取原始内容`,
      detected.url ?? detected.localPath ?? rawInput.slice(0, 120),
    );

    const fetched = await this.fetchSourceMaterial(rawInput, detected, req.title);
    const effectiveLocalPath = fetched.resolvedLocalPath ?? detected.localPath;
    const effectiveOriginUrl = fetched.resolvedOriginUrl ?? detected.url;

    // Canonical Repository Deduplication:
    // If a Codebase/GitHub URL resolves to an already-learned local clone (or vice versa),
    // merge into ONE authoritative source instead of spawning duplicate conflicting entries!
    const staleDuplicateIds: string[] = [];
    const targetRepoKey = effectiveOriginUrl ? normalizeGitRepoKey(effectiveOriginUrl) : null;
    if (effectiveLocalPath || targetRepoKey) {
      const resolvedLocalAbs = effectiveLocalPath ? resolve(effectiveLocalPath) : null;
      const allSources = this.db.listKnowledgeSources(300);
      const canonicalExisting = allSources.find(
        (s) =>
          (resolvedLocalAbs && s.local_path && resolve(s.local_path) === resolvedLocalAbs) ||
          (targetRepoKey && s.origin_url && normalizeGitRepoKey(s.origin_url) === targetRepoKey),
      );
      if (canonicalExisting && canonicalExisting.id !== sourceId) {
        if (this.db.getKnowledgeSource(sourceId)) {
          staleDuplicateIds.push(sourceId);
        }
        sourceId = canonicalExisting.id;
      }
      for (const other of allSources) {
        if (other.id === sourceId) continue;
        const sameLocal =
          resolvedLocalAbs && other.local_path && resolve(other.local_path) === resolvedLocalAbs;
        const sameRemote =
          targetRepoKey && other.origin_url && normalizeGitRepoKey(other.origin_url) === targetRepoKey;
        if (sameLocal || sameRemote) {
          staleDuplicateIds.push(other.id);
        }
      }
    }

    const contentHash = createHash('sha256')
      .update(`${fetched.title}\n${fetched.content.slice(0, 50_000)}`)
      .digest('hex')
      .slice(0, 16);

    // 24h content-hash dedup for background auto-learning so unchanged repos/docs never waste LLM budget!
    const existingSource = this.db.getKnowledgeSource(sourceId);
    if (
      isAuto &&
      existingSource &&
      existingSource.content_hash === contentHash &&
      ts - existingSource.updated_at < 24 * 3_600_000
    ) {
      const existingTree = this.db.listKnowledgeNodes(sourceId);
      return {
        ok: true,
        skipped: true,
        skipReason: 'dedup_24h_unchanged',
        source: existingSource,
        tree: existingTree,
        wikiMarkdown: '',
        a2uiCard: buildKnowledgeIngestedA2UICard(existingSource, existingTree),
      };
    }

    const sourceFilePath = join(this.sourcesDir, `${sourceId}.md`);
    mkdirSync(this.sourcesDir, { recursive: true });
    writeFileSync(sourceFilePath, fetched.content, 'utf8');

    this.emitStep(
      req.session_key,
      turnId,
      'tool_end',
      `已采集原文（${fetched.content.length} 字符${fetched.totalRepoFiles ? ` · 全仓 ${fetched.totalRepoFiles} 个文件` : ''}）`,
      fetched.title,
    );

    this.emitStep(
      req.session_key,
      turnId,
      'reasoning_delta',
      '构建结构化记忆目录与原文锚点',
      `正在抽取核心业务域、路由/代码符号与精确行号锚点…`,
    );

    const emitProgress = (
      stage: KnowledgeProgressEvent['stage'],
      percent: number,
      detail: string,
      extra: Partial<Pick<KnowledgeProgressEvent, 'files_done' | 'files_total' | 'source_id'>> = {},
    ) => {
      if (!req.progressJobId) return;
      const ev: KnowledgeProgressEvent = {
        job_id: req.progressJobId,
        target_id: req.progressTargetId ?? sourceId,
        title: req.title ?? fetched.title,
        stage,
        percent,
        detail,
        ...extra,
        updated_at: this.now(),
      };
      if (stage === 'done' || stage === 'error') {
        this.activeProgressJobs.delete(req.progressJobId);
      } else {
        this.activeProgressJobs.set(req.progressJobId, ev);
      }
      this.bus.emit({ type: 'knowledge.progress', progress: ev });
    };

    emitProgress(
      'indexing',
      38,
      fetched.totalRepoFiles
        ? `已测绘全仓 ${fetched.totalRepoFiles} 个文件（精选 ${fetched.scannedFiles?.length ?? 0} 个核心业务模块），正在构建架构索引…`
        : `已扫描 ${fetched.scannedFiles?.length ?? 1} 份文件，正在构建结构索引…`,
      {
        files_done: fetched.scannedFiles?.length ?? 1,
        files_total: fetched.totalRepoFiles ?? fetched.scannedFiles?.length ?? 1,
      },
    );

    const deterministic = buildDeterministicPageIndexTree({
      sourceId,
      title: fetched.title,
      content: fetched.content,
      sourceKind: effectiveLocalPath ? 'local_code' : detected.kind,
      localPath: effectiveLocalPath,
      originUrl: effectiveOriginUrl,
      scannedFiles: fetched.scannedFiles,
    });

    let title = deterministic.title;
    let summary = deterministic.summary;
    let tags = deterministic.tags;
    let tree = deterministic.nodes;
    let explicitWikiLinks: string[] = [];
    let customWikiBody: string | undefined;
    let domainFacts: Array<{ key: string; fact: string }> = [];
    let ingestedVia: KnowledgeSource['ingested_via'] = 'deterministic_parser';

    const wantCodexSkill = req.use_codex_skill ?? this.useCodexSkillDefault;
    const withinAutoBudget = !isAuto || this.getAutoLearnUsageToday(ts) < this.maxDailyAutoLlm;
    emitProgress('distilling', 68, '正在深入阅读核心业务代码并提炼架构共识与排查手册…');
    if (wantCodexSkill && withinAutoBudget) {
      const enriched = await this.tryCodexSkillEnrichment({
        sourceId,
        title: deterministic.title,
        sourceKind: effectiveLocalPath ? 'local_code' : detected.kind,
        content: fetched.content,
        architectureDigest: fetched.architectureDigest,
        totalRepoFiles: fetched.totalRepoFiles,
        note: req.note,
        originUrl: effectiveOriginUrl,
        localPath: effectiveLocalPath,
      });
      if (enriched && enriched.nodes && enriched.nodes.length > 0) {
        if (enriched.title) title = enriched.title;
        if (enriched.summary) summary = enriched.summary;
        if (enriched.tags && enriched.tags.length > 0) tags = enriched.tags;
        if (enriched.wiki_links) explicitWikiLinks = enriched.wiki_links;
        if (enriched.wiki_markdown) customWikiBody = stripLeadingYamlFrontmatter(enriched.wiki_markdown);
        if (enriched.domain_facts) domainFacts = enriched.domain_facts;
        tree = enriched.nodes;
        ingestedVia = 'codex_skill';
        if (isAuto) {
          this.incrementAutoLearnUsageToday(ts);
        }
      }
    }

    const slug = sanitizeSlug(title);
    emitProgress('linking', 90, '正在建立知识图谱关联与全文检索索引…');
    const wikiLinks = this.computeBidirectionalWikiLinks(slug, tags, title, explicitWikiLinks);

    // Persist PageIndex JSON tree
    const treeFilePath = join(this.indexDir, `${sourceId}.tree.json`);
    mkdirSync(this.indexDir, { recursive: true });
    writeFileSync(
      treeFilePath,
      JSON.stringify(
        {
          source_id: sourceId,
          slug,
          title,
          source_kind: effectiveLocalPath ? 'local_code' : detected.kind,
          origin_url: effectiveOriginUrl ?? null,
          local_path: effectiveLocalPath ?? null,
          summary,
          tags,
          wiki_links: wikiLinks,
          ingested_via: ingestedVia,
          updated_at: ts,
          nodes: tree,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    const effectiveScope: KnowledgeScope = req.scope ?? existingSource?.scope ?? 'work';
    const effectiveTrustTier: KnowledgeTrustTier =
      req.trust_tier ??
      existingSource?.trust_tier ??
      (originMode === 'manual' ? 'user_confirmed' : 'tool_observed');

    // GBrain Write Gate check before mutating existing high-trust knowledge
    const gate = checkMemoryWriteGate({
      trustTier: effectiveTrustTier,
      existingTrustTier: existingSource?.trust_tier,
    });
    if (!gate.allowed) {
      throw new Error(gate.reason || 'write_gate_blocked');
    }

    // Preserve append-only GBrain `<!-- timeline -->` entries if wiki file already exists
    const wikiFilePath = join(this.wikiDir, `${slug}.md`);
    let existingTimelineLines: string[] = [];
    if (existsSync(wikiFilePath)) {
      try {
        const prevMd = readFileSync(wikiFilePath, 'utf8');
        const splitIdx = prevMd.indexOf('<!-- timeline -->');
        if (splitIdx >= 0) {
          existingTimelineLines = prevMd
            .slice(splitIdx + '<!-- timeline -->'.length)
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l.startsWith('- '));
        }
      } catch {
        // ignore
      }
    }
    const stampIso = new Date(ts).toISOString().slice(0, 16).replace('T', ' ');
    const newTimelineEntry = `- [${stampIso}] (${originMode}/${effectiveTrustTier}) ${summary.slice(0, 140)}`;
    const mergedTimeline = [newTimelineEntry, ...existingTimelineLines].slice(0, 40);

    // Synthesize GBrain two-zone Wiki page (Compiled Truth above `<!-- timeline -->`, append-only timeline below)
    const previewLines = flattenTreePreview(tree, sourceId, 40).map(
      (n) =>
        `- **${n.title.trim()}** (\`${n.node_id}\`${n.anchor_label ? ` · \`${n.anchor_label}\`` : ''})：${n.summary}`,
    );
    const wikiMarkdown = [
      '---',
      `id: ${sourceId}`,
      `slug: ${slug}`,
      `title: "${title.replace(/"/g, '\\"')}"`,
      `source_kind: ${effectiveLocalPath ? 'local_code' : detected.kind}`,
      `scope: ${effectiveScope}`,
      `trust_tier: ${effectiveTrustTier}`,
      `tags: [${tags.join(', ')}]`,
      `updated_at: ${new Date(ts).toISOString()}`,
      '---',
      '',
      `# ${title}`,
      '',
      '## Compiled Truth（当前最新共识）',
      `> ${summary}`,
      ...(req.note ? ['', `> **用户备注**：${req.note}`] : []),
      ...(effectiveOriginUrl ? ['', `- 原文链接：${effectiveOriginUrl}`] : []),
      ...(effectiveLocalPath ? ['', `- 本地路径：\`${effectiveLocalPath}\``] : []),
      ...(wikiLinks.length > 0
        ? ['', `## 关联知识（Wiki Links）`, wikiLinks.map((w) => `- [[${w}]]`).join('\n')]
        : []),
      '',
      ...(customWikiBody ? [customWikiBody, ''] : []),
      '## PageIndex 推理目录与精确锚点',
      ...previewLines,
      '',
      '<!-- timeline -->',
      '## Timeline（只追加演进记录）',
      ...mergedTimeline,
      '',
    ].join('\n');

    mkdirSync(this.wikiDir, { recursive: true });
    writeFileSync(wikiFilePath, wikiMarkdown, 'utf8');

    const inferredCategory: KnowledgeCategory =
      req.category ??
      (effectiveLocalPath ||
      detected.kind === 'local_code' ||
      detected.kind === 'codebase_repo_or_mr' ||
      detected.kind === 'github'
        ? 'project'
        : 'doc');

    // Persist into SQLite `knowledge_sources` + `knowledge_nodes` + `knowledge_nodes_fts` + `knowledge_facts` + `knowledge_links`
    let source = this.db.upsertKnowledgeSource({
      id: sourceId,
      slug,
      title,
      source_kind: effectiveLocalPath ? 'local_code' : detected.kind,
      origin_input: rawInput.slice(0, 1000),
      origin_url: effectiveOriginUrl ?? existingSource?.origin_url ?? null,
      local_path: effectiveLocalPath ?? existingSource?.local_path ?? null,
      summary,
      tags,
      wiki_links: wikiLinks,
      source_file_path: sourceFilePath,
      tree_file_path: treeFilePath,
      wiki_file_path: wikiFilePath,
      node_count: 0,
      ingested_via: ingestedVia,
      origin_mode: originMode,
      category: inferredCategory,
      scope: effectiveScope,
      trust_tier: effectiveTrustTier,
      content_hash: contentHash,
      created_at: existingSource?.created_at ?? ts,
      updated_at: ts,
    });
    const nodeCount = this.db.replaceKnowledgeNodes(sourceId, tree);
    this.db.replaceKnowledgeLinks(sourceId, wikiLinks, ts);
    if (summary.trim().length >= 8) {
      this.db.upsertKnowledgeFact({
        source_id: sourceId,
        fact_key: 'compiled_truth',
        fact_text: summary.trim(),
        trust_tier: effectiveTrustTier,
        valid_from: ts,
      });
    }
    for (const df of domainFacts) {
      this.db.upsertKnowledgeFact({
        source_id: sourceId,
        fact_key: df.key,
        fact_text: df.fact,
        trust_tier: effectiveTrustTier,
        valid_from: ts,
      });
    }
    // Remove any stale duplicate entries that mapped to the exact same repository
    for (const dupId of [...new Set(staleDuplicateIds)]) {
      if (dupId !== sourceId) {
        this.deleteSource(dupId);
      }
    }
    source = this.db.getKnowledgeSource(sourceId) ?? { ...source, node_count: nodeCount };
    emitProgress('done', 100, `「${source.title}」学习完成（${source.node_count} 个结构节点）`, {
      source_id: source.id,
    });

    this.rebuildMasterKnowledgeIndex();
    const summaryPayload = this.getSummary();
    this.bus.emit({
      type: 'knowledge.updated',
      source,
      summary: summaryPayload,
    });
    this.bus.emit({
      type: 'memory.updated',
      file: 'KNOWLEDGE_INDEX.md',
      summary: `沉淀知识「${source.title}」（${source.node_count} 节点）`,
      updated_at: ts,
    });
    if (isAuto) {
      const radarSrc =
        originMode === 'auto_repo'
          ? 'git'
          : originMode === 'auto_meeting'
            ? 'meeting'
            : originMode === 'auto_browser'
              ? 'browser'
              : 'feishu';
      const savedSig = this.db.recordRadarSignal({
        source_kind: radarSrc,
        channel_title: '记忆外脑',
        preview: `${source.title} — ${source.summary.slice(0, 90)}`,
        decision: 'knowledge_learned',
        reason_code: `knowledge:${originMode}`,
        reason_human:
          ingestedVia === 'codex_skill'
            ? '已在后台深度消化并沉淀进你的长期记忆'
            : '已在后台整理目录索引并沉淀进长期记忆',
        related_source_id: source.id,
        created_at: ts,
      });
      this.bus.emit({
        type: 'radar.signal',
        signal: savedSig,
        stats: this.db.getRadarStats(60, ts),
      });
    }
    this.onBadgeChanged?.();

    const a2uiCard = buildKnowledgeIngestedA2UICard(source, tree);
    return {
      ok: true,
      source,
      tree,
      wikiMarkdown,
      a2uiCard,
    };
  }

  getSummary(limit = 30): KnowledgeSummary {
    const recentSources = this.db.listKnowledgeSources(limit);
    const totalSources = this.db.listKnowledgeSources(500).length;
    const nodeCount = this.db.countKnowledgeNodes();
    return {
      sourceCount: totalSources,
      nodeCount,
      recentSources,
      indexMarkdown: this.memory.read('KNOWLEDGE_INDEX.md'),
      autoLearnUsedToday: this.getAutoLearnUsageToday(),
      autoLearnDailyLimit: this.maxDailyAutoLlm,
      ignoredPatterns: this.getIgnoredPatterns(),
    };
  }

  listSources(limit = 100): KnowledgeSource[] {
    return this.db.listKnowledgeSources(limit);
  }

  getSourceDetail(sourceId: string): {
    source: KnowledgeSource;
    tree: PageIndexNode[];
    wikiMarkdown: string;
  } | null {
    const source = this.db.getKnowledgeSource(sourceId);
    if (!source) return null;
    const tree = this.db.listKnowledgeNodes(sourceId);
    let wikiMarkdown = '';
    try {
      if (source.wiki_file_path && existsSync(source.wiki_file_path)) {
        wikiMarkdown = readFileSync(source.wiki_file_path, 'utf8');
      }
    } catch {
      // ignore
    }
    return { source, tree, wikiMarkdown };
  }

  /**
   * Vectorless precision retrieval: reads the exact `start_line..end_line` slice for a `PageIndexNode`
   * directly from the local source file (or cached `sources/<id>.md`)!
   */
  readNodeAnchor(
    sourceId: string,
    nodeId?: string,
  ): {
    ok: boolean;
    source?: KnowledgeSource;
    node?: PageIndexNode;
    excerpt?: string;
    wikiMarkdown?: string;
    tree?: PageIndexNode[];
    error?: string;
  } {
    const detail = this.getSourceDetail(sourceId);
    if (!detail) {
      return { ok: false, error: `Knowledge source not found: ${sourceId}` };
    }
    const node = nodeId ? this.db.getKnowledgeNode(nodeId) : detail.tree[0] ?? null;
    if (!node) {
      return {
        ok: true,
        source: detail.source,
        tree: detail.tree,
        wikiMarkdown: detail.wikiMarkdown,
        excerpt: '',
      };
    }

    let rawContent = '';
    const rawFilePath = node.anchor.file_path?.trim();
    const candidatePaths: string[] = [];
    if (rawFilePath) {
      if (rawFilePath.startsWith('/')) {
        candidatePaths.push(rawFilePath);
        if (detail.source.local_path && existsSync(detail.source.local_path)) {
          const rootAbs = resolve(detail.source.local_path);
          const joined = resolve(rootAbs, rawFilePath.replace(/^\/+/, ''));
          if (joined === rootAbs || joined.startsWith(`${rootAbs}/`) || joined.startsWith(`${rootAbs}\\`)) {
            candidatePaths.push(joined);
          }
        }
      } else if (detail.source.local_path && existsSync(detail.source.local_path)) {
        const rootAbs = resolve(detail.source.local_path);
        const joined = resolve(rootAbs, rawFilePath);
        if (joined === rootAbs || joined.startsWith(`${rootAbs}/`) || joined.startsWith(`${rootAbs}\\`)) {
          candidatePaths.push(joined);
        }
      } else {
        candidatePaths.push(rawFilePath);
      }
    }
    for (const candidate of candidatePaths) {
      if (!existsSync(candidate)) continue;
      try {
        if (statSync(candidate).isFile()) {
          rawContent = readFileSync(candidate, 'utf8');
          break;
        }
      } catch {
        // try next candidate
      }
    }
    if (!rawContent && detail.source.source_file_path && existsSync(detail.source.source_file_path)) {
      try {
        rawContent = readFileSync(detail.source.source_file_path, 'utf8');
      } catch {
        // ignore
      }
    }

    let excerpt = node.summary;
    if (rawContent) {
      const lines = rawContent.split(/\r?\n/);
      const start = Math.max(1, node.anchor.start_line ?? 1);
      const end = Math.min(lines.length, node.anchor.end_line ?? Math.min(lines.length, start + 60));
      excerpt = lines
        .slice(start - 1, Math.min(end, start + 120))
        .map((l, idx) => `${start + idx}: ${l}`)
        .join('\n');
    }

    return {
      ok: true,
      source: detail.source,
      node,
      excerpt,
      wikiMarkdown: detail.wikiMarkdown,
      tree: detail.tree,
    };
  }

  /**
   * Re-runs Deep Codebase / Document learning on an existing knowledge source in place
   * (automatically resolving remote URLs to local clones and emitting live SSE progress!).
   */
  async relearnSource(
    sourceId: string,
    opts: { useCodexSkill?: boolean; note?: string } = {},
  ): Promise<KnowledgeIngestResult | null> {
    const existing = this.db.getKnowledgeSource(sourceId);
    if (!existing) return null;
    const bestInput =
      existing.local_path && existsSync(existing.local_path)
        ? existing.local_path
        : existing.origin_url || existing.origin_input;
    if (!bestInput) return null;
    const jobId = `kjob_relearn_${randomUUID().slice(0, 8)}`;
    return this.ingest({
      input: bestInput,
      note: opts.note,
      origin_mode: 'manual',
      category: existing.category,
      scope: existing.scope,
      trust_tier: existing.trust_tier,
      use_codex_skill: opts.useCodexSkill ?? this.useCodexSkillDefault,
      progressJobId: jobId,
      progressTargetId: existing.id,
    });
  }

  deleteSource(sourceId: string): boolean {
    const existing = this.db.getKnowledgeSource(sourceId);
    if (!existing) return false;
    const deleted = this.db.deleteKnowledgeSource(sourceId);
    if (deleted) {
      for (const f of [existing.source_file_path, existing.tree_file_path, existing.wiki_file_path]) {
        try {
          if (f && existsSync(f)) rmSync(f, { force: true });
        } catch {
          // ignore
        }
      }
      this.rebuildMasterKnowledgeIndex();
      this.bus.emit({
        type: 'knowledge.updated',
        deletedSourceId: sourceId,
        summary: this.getSummary(),
      });
      this.onBadgeChanged?.();
    }
    return deleted;
  }

  searchNodes(query: string, limit = 10, opts: { scope?: KnowledgeScope | 'all' } = {}): PageIndexNode[] {
    return this.db.searchKnowledgeNodes(query, limit, opts);
  }

  getActiveProgressJobs(): KnowledgeProgressEvent[] {
    return [...this.activeProgressJobs.values()];
  }

  /**
   * GBrain-style read-only local repository discovery (`sources inspect`):
   * Lists candidate local Git repos with `work` vs `personal` classification and file counts
   * WITHOUT ingesting anything until the user explicitly checks and clicks「开始学习」.
   */
  discoverLocalRepoCandidates(opts: {
    scanRoots?: string[];
    configuredWorkPaths?: string[];
    maxRepos?: number;
  } = {}): RepoCandidate[] {
    const scanRoots = opts.scanRoots ?? [join(homedir(), 'Documents')];
    const maxRepos = Math.max(1, Math.min(60, opts.maxRepos ?? 30));
    const workPathSet = new Set((opts.configuredWorkPaths ?? []).map((p) => resolve(expandHome(p))));
    const existingSources = this.db.listKnowledgeSources(500);
    const sourceByPath = new Map<string, KnowledgeSource>();
    for (const s of existingSources) {
      if (s.local_path) sourceByPath.set(resolve(s.local_path), s);
    }

    const foundDirs = new Set<string>();
    const scanDir = (dir: string, depth: number) => {
      if (foundDirs.size >= maxRepos || depth > 2 || !existsSync(dir)) return;
      if (existsSync(join(dir, '.git'))) {
        foundDirs.add(resolve(dir));
        return;
      }
      let entries: string[];
      try {
        entries = readdirSync(dir).sort();
      } catch {
        return;
      }
      for (const entry of entries) {
        if (foundDirs.size >= maxRepos) break;
        if (entry.startsWith('.') || SKIP_DIRS.has(entry)) continue;
        const full = join(dir, entry);
        try {
          if (statSync(full).isDirectory()) {
            scanDir(full, depth + 1);
          }
        } catch {
          // ignore unreadable dir
        }
      }
    };

    for (const wp of workPathSet) {
      if (existsSync(wp) && existsSync(join(wp, '.git'))) {
        foundDirs.add(wp);
      }
    }
    for (const root of scanRoots) {
      scanDir(expandHome(root), 0);
    }

    const candidates: RepoCandidate[] = [];
    for (const repoPath of foundDirs) {
      const name = basename(repoPath);
      const { branch, remoteUrl } = readGitHeadAndRemoteSync(repoPath);
      const counts = inspectRepoFileCounts(repoPath, 600);
      const suggestedScope = classifyRepoScope(remoteUrl, workPathSet, repoPath);
      const learnedSource = sourceByPath.get(repoPath) ?? null;
      const isLearning = this.learningRepoPaths.has(repoPath);
      const isIgnored = this.isInputIgnored(repoPath) || this.isInputIgnored(name);
      const id = `repo_${createHash('sha256').update(repoPath).digest('hex').slice(0, 12)}`;
      candidates.push({
        id,
        name,
        repo_path: repoPath,
        remote_url: remoteUrl,
        branch,
        suggested_scope: suggestedScope,
        included_files: counts.included,
        excluded_files: counts.excluded,
        unsupported_files: counts.unsupported,
        status: isLearning
          ? 'learning'
          : learnedSource
            ? 'learned'
            : isIgnored
              ? 'ignored'
              : 'discovered',
        source_id: learnedSource?.id ?? null,
        last_learned_at: learnedSource?.updated_at ?? null,
      });
    }

    // Sort: work repos first, then learned, then alphabetical
    candidates.sort((a, b) => {
      if (a.suggested_scope !== b.suggested_scope) {
        return a.suggested_scope === 'work' ? -1 : 1;
      }
      if (a.status !== b.status) {
        const rank = { learning: 0, discovered: 1, learned: 2, ignored: 3 };
        return rank[a.status] - rank[b.status];
      }
      return a.name.localeCompare(b.name);
    });

    return candidates;
  }

  /**
   * Explicitly learns ONLY user-approved local code repositories with live SSE `knowledge.progress` streaming.
   */
  async learnApprovedRepos(
    repoPaths: string[],
    opts: { scope?: KnowledgeScope; useCodexSkill?: boolean } = {},
  ): Promise<{
    ok: boolean;
    results: Array<{ repo_path: string; ok: boolean; source_id?: string; title?: string; error?: string }>;
  }> {
    const scope: KnowledgeScope = opts.scope ?? 'work';
    const results: Array<{ repo_path: string; ok: boolean; source_id?: string; title?: string; error?: string }> = [];

    for (const rawPath of repoPaths) {
      const repoPath = resolve(expandHome(rawPath));
      if (!existsSync(repoPath)) {
        results.push({ repo_path: repoPath, ok: false, error: '路径不存在' });
        continue;
      }
      const targetId = `repo_${createHash('sha256').update(repoPath).digest('hex').slice(0, 12)}`;
      const jobId = `kjob_${randomUUID().slice(0, 10)}`;
      const title = basename(repoPath);

      this.learningRepoPaths.add(repoPath);
      const startProgress: KnowledgeProgressEvent = {
        job_id: jobId,
        target_id: targetId,
        title,
        stage: 'scanning',
        percent: 12,
        detail: `正在扫描仓库「${title}」源码目录…`,
        updated_at: this.now(),
      };
      this.activeProgressJobs.set(jobId, startProgress);
      this.bus.emit({ type: 'knowledge.progress', progress: startProgress });

      try {
        // If user previously ignored this repo and now explicitly opts in, un-ignore it
        if (this.isInputIgnored(repoPath)) this.removeIgnoredPattern(repoPath);
        if (this.isInputIgnored(title)) this.removeIgnoredPattern(title);

        const res = await this.ingest({
          input: repoPath,
          title,
          origin_mode: 'manual',
          category: 'project',
          scope,
          trust_tier: 'user_confirmed',
          use_codex_skill: opts.useCodexSkill ?? this.useCodexSkillDefault,
          progressJobId: jobId,
          progressTargetId: targetId,
        });
        results.push({
          repo_path: repoPath,
          ok: res.ok,
          source_id: res.source.id,
          title: res.source.title,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.activeProgressJobs.delete(jobId);
        this.bus.emit({
          type: 'knowledge.progress',
          progress: {
            job_id: jobId,
            target_id: targetId,
            title,
            stage: 'error',
            percent: 100,
            detail: `学习失败：${errMsg}`,
            updated_at: this.now(),
          },
        });
        results.push({ repo_path: repoPath, ok: false, error: errMsg });
      } finally {
        this.learningRepoPaths.delete(repoPath);
      }
    }

    return { ok: results.every((r) => r.ok), results };
  }

  /**
   * Cleans out previously mis-learned `auto_repo` personal projects (e.g. autotrader, GBot, Graphloom
   * or any non-work repo auto-ingested before v5's explicit opt-in checklist).
   */
  cleanupUnapprovedAutoRepos(opts: { configuredWorkPaths?: string[] } = {}): {
    removedIds: string[];
    removedTitles: string[];
  } {
    const workPathSet = new Set((opts.configuredWorkPaths ?? []).map((p) => resolve(expandHome(p))));
    const all = this.db.listKnowledgeSources(500);
    const removedIds: string[] = [];
    const removedTitles: string[] = [];

    for (const src of all) {
      if (src.source_kind !== 'local_code') continue;
      if (src.origin_mode !== 'auto_repo') continue;
      const localPath = src.local_path ? resolve(src.local_path) : '';
      const remoteUrl = localPath && existsSync(localPath) ? readGitHeadAndRemoteSync(localPath).remoteUrl : null;
      const scope = classifyRepoScope(remoteUrl, workPathSet, localPath);
      if (scope === 'personal' || !workPathSet.has(localPath)) {
        if (this.deleteSource(src.id)) {
          removedIds.push(src.id);
          removedTitles.push(src.title);
        }
      }
    }
    return { removedIds, removedTitles };
  }

  /**
   * Automatic learning STRICTLY from live work conversations & problem-solving closures
   * (root cause, workaround, decision, verified answer) — never random side-project scanning.
   */
  async learnWorkResolution(input: {
    title: string;
    problem: string;
    resolution: string;
    sessionKey?: string;
    trustTier?: KnowledgeTrustTier;
    tags?: string[];
  }): Promise<KnowledgeIngestResult | null> {
    const problem = input.problem.trim();
    const resolution = input.resolution.trim();
    if (problem.length < 10 || resolution.length < 15) return null;
    const body = [
      `# ${input.title.trim()}`,
      '',
      '## 问题背景',
      problem,
      '',
      '## 根因与解决结论',
      resolution,
      ...(input.sessionKey ? ['', `- 来源会话：\`${input.sessionKey}\``] : []),
    ].join('\n');

    return this.enqueueAutoIngest({
      input: body,
      title: input.title.trim(),
      origin_mode: 'auto_conversation',
      category: 'doc',
      scope: 'work',
      trust_tier: input.trustTier ?? 'tool_observed',
      note: input.tags?.length ? `标签：${input.tags.join(', ')}` : undefined,
    });
  }

  /**
   * Full-pipeline automatic retrieval for chats, triage, watcher investigation, and drafting:
   * - Searches top relevant knowledge nodes across all ingested docs, repos, and meeting notes
   * - Reads exact line-range excerpts from disk (`readNodeAnchor`)
   * - Increments `citation_count` on cited sources so users see which memories are actively used
   * - Returns both a prompt-ready context block and clickable `A2UIEntityChip[]` source citations!
   */
  retrieveRelevantContext(
    query: string,
    opts: {
      maxNodes?: number;
      maxChars?: number;
      recordCitations?: boolean;
      excludeSourceIds?: string[];
    } = {},
  ): RetrievedKnowledgeContext {
    const clean = query.trim();
    if (!clean) {
      return { promptBlock: '', citations: [], matchedSources: [], matchedNodes: [] };
    }
    const maxNodes = Math.max(1, Math.min(6, opts.maxNodes ?? 3));
    const maxChars = Math.max(300, opts.maxChars ?? 1_600);
    const hits = this.db.searchKnowledgeNodes(clean, maxNodes * 3, {
      excludeSourceIds: opts.excludeSourceIds,
    });
    if (hits.length === 0) {
      return { promptBlock: '', citations: [], matchedSources: [], matchedNodes: [] };
    }

    const pickedNodes: PageIndexNode[] = [];
    const seenNodeIds = new Set<string>();
    const perSourceCount = new Map<string, number>();
    for (const n of hits) {
      if (pickedNodes.length >= maxNodes) break;
      if (seenNodeIds.has(n.node_id)) continue;
      const sid = n.source_id || '';
      if (sid && (perSourceCount.get(sid) ?? 0) >= 2) continue;
      seenNodeIds.add(n.node_id);
      if (sid) perSourceCount.set(sid, (perSourceCount.get(sid) ?? 0) + 1);
      pickedNodes.push(n);
    }

    const sections: string[] = [];
    const citations: A2UIEntityChip[] = [];
    const sourceMap = new Map<string, KnowledgeSource>();
    let usedChars = 0;

    for (const n of pickedNodes) {
      const sid = n.source_id;
      if (!sid) continue;
      const anchorRes = this.readNodeAnchor(sid, n.node_id);
      if (!anchorRes.ok || !anchorRes.source) continue;
      const src = anchorRes.source;
      sourceMap.set(src.id, src);

      const anchorLabel = n.anchor.file_path
        ? `${basename(n.anchor.file_path)}${n.anchor.start_line ? `:${n.anchor.start_line}-${n.anchor.end_line ?? n.anchor.start_line}` : ''}`
        : n.anchor.section
          ? `§ ${n.anchor.section}`
          : '';
      const excerptBudget = Math.max(160, Math.floor((maxChars - usedChars) / Math.max(1, pickedNodes.length - sections.length)));
      const excerptText = (anchorRes.excerpt || n.summary || '').slice(0, excerptBudget);
      const block = [
        `### [${src.title}] ${n.title}${anchorLabel ? ` (${anchorLabel})` : ''}`,
        `摘要：${n.summary}`,
        ...(excerptText ? ['原文切片：', excerptText] : []),
      ].join('\n');

      if (usedChars + block.length > maxChars && sections.length > 0) break;
      sections.push(block);
      usedChars += block.length;

      citations.push({
        kind: 'knowledge_node',
        label: `${src.title.slice(0, 16)} · ${n.title.slice(0, 16)}`,
        source_id: src.id,
        node_id: n.node_id,
        ...(n.anchor.url ? { url: n.anchor.url } : src.origin_url ? { url: src.origin_url } : {}),
        ...(n.anchor.file_path ? { file_path: n.anchor.file_path } : {}),
        ...(n.anchor.start_line ? { line: n.anchor.start_line } : {}),
      });
    }

    const matchedSources = [...sourceMap.values()];
    if (opts.recordCitations !== false && matchedSources.length > 0) {
      this.db.incrementKnowledgeCitation(
        matchedSources.map((s) => s.id),
        this.now(),
      );
      this.bus.emit({
        type: 'knowledge.updated',
        summary: this.getSummary(),
      });
    }

    return {
      promptBlock:
        sections.length > 0
          ? ['## 自动检索到的个人记忆与精准原文依据（优先引用并核对）', ...sections].join('\n\n')
          : '',
      citations,
      matchedSources,
      matchedNodes: pickedNodes,
    };
  }
}
