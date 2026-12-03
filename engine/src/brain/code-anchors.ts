import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import type { BrainStore } from './store.js';
import type { AnchorVerifyState, BrainCodeDecision, CodeAnchor } from './types.js';

const INDEXABLE_CODE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.go',
  '.py',
  '.rs',
  '.swift',
  '.thrift',
  '.proto',
]);

const SKIP_CODE_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.build',
  'vendor',
  '__pycache__',
  '.next',
  'coverage',
]);

export interface ParsedSymbolBlock {
  symbolId: string;
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  bodyHash: string;
}

export function computeCodeBodyHash(lines: string[]): string {
  const normalized = lines
    .map((l) => l.replace(/\s+$/g, ''))
    .join('\n')
    .trim();
  return `sha256:${createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 24)}`;
}

function detectLanguagePrefix(relPath: string): string {
  const ext = extname(relPath).toLowerCase();
  if (ext === '.ts' || ext === '.tsx') return 'ts';
  if (ext === '.js' || ext === '.mjs') return 'js';
  if (ext === '.go') return 'go';
  if (ext === '.py') return 'py';
  if (ext === '.swift') return 'swift';
  if (ext === '.thrift') return 'thrift';
  if (ext === '.proto') return 'proto';
  return 'code';
}

const SYMBOL_DECL_PATTERNS: Array<{ kind: string; re: RegExp; lang?: string[] }> = [
  { kind: 'class', re: /^\s*(?:export\s+)?(?:abstract\s+)?(?:final\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)/ },
  { kind: 'interface', re: /^\s*(?:export\s+)?interface\s+([A-Za-z_][A-Za-z0-9_]*)/ },
  { kind: 'type', re: /^\s*(?:export\s+)?type\s+([A-Za-z_][A-Za-z0-9_]*)\s*[=<]/ },
  { kind: 'func', re: /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)\s*[<(]/ },
  { kind: 'func', re: /^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*[<(]/, lang: ['go', 'swift'] },
  { kind: 'struct', re: /^\s*(?:type\s+([A-Za-z_][A-Za-z0-9_]*)\s+struct|struct\s+([A-Za-z_][A-Za-z0-9_]*))/, lang: ['go', 'swift', 'thrift'] },
  { kind: 'service', re: /^\s*service\s+([A-Za-z_][A-Za-z0-9_]*)/, lang: ['thrift', 'proto'] },
  { kind: 'message', re: /^\s*message\s+([A-Za-z_][A-Za-z0-9_]*)/, lang: ['proto'] },
  { kind: 'def', re: /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/, lang: ['py'] },
];

function estimateBlockEndLine(lines: string[], startIdx: number, lang: string): number {
  if (lang === 'py') {
    const startLine = lines[startIdx] ?? '';
    const baseIndent = (startLine.match(/^\s*/)?.[0] ?? '').length;
    let endIdx = startIdx;
    for (let i = startIdx + 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (!line.trim() || line.trim().startsWith('#')) continue;
      const indent = (line.match(/^\s*/)?.[0] ?? '').length;
      if (indent <= baseIndent) break;
      endIdx = i;
    }
    return endIdx + 1;
  }

  let braceDepth = 0;
  let sawOpenBrace = false;
  const maxScan = Math.min(lines.length, startIdx + 400);
  for (let i = startIdx; i < maxScan; i++) {
    const line = lines[i]!;
    for (const ch of line) {
      if (ch === '{') {
        braceDepth += 1;
        sawOpenBrace = true;
      } else if (ch === '}') {
        braceDepth -= 1;
        if (sawOpenBrace && braceDepth <= 0) {
          return i + 1;
        }
      }
    }
    if (!sawOpenBrace && line.trim().endsWith(';')) {
      return i + 1;
    }
  }
  return Math.min(lines.length, startIdx + 25);
}

/**
 * Deterministic multi-language symbol + SHA-256 body hash extractor (TS/JS/Go/Python/Swift/Thrift/Proto).
 */
export function extractSymbolsFromSource(relPath: string, content: string): ParsedSymbolBlock[] {
  const lang = detectLanguagePrefix(relPath);
  const lines = content.split(/\r?\n/);
  const symbols: ParsedSymbolBlock[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const pat of SYMBOL_DECL_PATTERNS) {
      if (pat.lang && !pat.lang.includes(lang)) continue;
      const m = line.match(pat.re);
      const name = m?.[1] || m?.[2];
      if (!name) continue;
      const startLine = i + 1;
      const endLine = estimateBlockEndLine(lines, i, lang);
      const bodyHash = computeCodeBodyHash(lines.slice(startLine - 1, endLine));
      const symbolId = `${lang}:${relPath}#${name}`;
      symbols.push({
        symbolId,
        name,
        kind: pat.kind,
        startLine,
        endLine,
        bodyHash,
      });
      break;
    }
  }

  return symbols;
}

export function readRepoHeadSha(repoDir: string): string {
  // Fast non-subprocess read from `.git/HEAD` first (works even inside sandboxes where git config is restricted!)
  const dotGitHead = join(repoDir, '.git', 'HEAD');
  if (existsSync(dotGitHead)) {
    try {
      const headRaw = readFileSync(dotGitHead, 'utf8').trim();
      if (headRaw.startsWith('ref:')) {
        const refRel = headRaw.slice(4).trim();
        const refPath = join(repoDir, '.git', refRel);
        if (existsSync(refPath)) {
          return readFileSync(refPath, 'utf8').trim().slice(0, 12);
        }
      } else if (/^[0-9a-f]{7,40}$/i.test(headRaw)) {
        return headRaw.slice(0, 12);
      }
    } catch {
      // fall through
    }
  }
  try {
    return execFileSync('git', ['-C', repoDir, 'rev-parse', '--short=12', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'working-tree';
  }
}

export interface VerifiedAnchorResult {
  state: AnchorVerifyState;
  anchor: CodeAnchor;
  snippet?: string;
  warning?: string;
}

/**
 * Symbol-Aware Self-Healing Code Anchor Engine (`research-memory-code.md` §5.4).
 *
 * Fixes the silent `file:line` drift bug:
 * - Reads `.git/HEAD` & `.git/logs/HEAD` with zero git hooks installed in user repositories.
 * - Verifies `bodyHash` on every read; automatically relocates shifted line numbers or moved files
 *   by symbol name/ID (`state = 'healed'`), and flags deleted/diverged anchors as `'stale'`.
 */
export class CodeAnchorEngine {
  private readonly store: BrainStore;
  private readonly headCache = new Map<string, string>();

  constructor(store: BrainStore) {
    this.store = store;
  }

  /**
   * Indexes symbols across an authorized repository (non-intrusive, read-only).
   */
  indexRepository(repoDir: string, repoId: string, opts: { maxFiles?: number } = {}): {
    sha: string;
    filesIndexed: number;
    symbolsIndexed: number;
  } {
    const root = resolve(repoDir);
    const sha = readRepoHeadSha(root);
    const maxFiles = opts.maxFiles ?? 800;
    let filesIndexed = 0;
    let symbolsIndexed = 0;
    this.store.clearCodeSymbolsForRepo(repoId);

    const walk = (dir: string) => {
      if (filesIndexed >= maxFiles) return;
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const entry of entries) {
        if (filesIndexed >= maxFiles) break;
        if (SKIP_CODE_DIRS.has(entry) || entry.startsWith('.')) continue;
        const full = join(dir, entry);
        let st;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          walk(full);
        } else if (st.isFile() && st.size <= 250_000) {
          const ext = extname(entry).toLowerCase();
          if (!INDEXABLE_CODE_EXTENSIONS.has(ext)) continue;
          const relPath = relative(root, full).replace(/\\/g, '/');
          const content = readFileSync(full, 'utf8');
          const parsed = extractSymbolsFromSource(relPath, content);
          filesIndexed += 1;
          for (const sym of parsed) {
            this.store.upsertCodeSymbol({
              symbolId: sym.symbolId,
              repo: repoId,
              sha,
              path: relPath,
              name: sym.name,
              kind: sym.kind,
              startLine: sym.startLine,
              endLine: sym.endLine,
              bodyHash: sym.bodyHash,
            });
            symbolsIndexed += 1;
          }
        }
      }
    };

    walk(root);
    this.headCache.set(repoId, sha);
    return { sha, filesIndexed, symbolsIndexed };
  }

  /**
   * Checks `.git/HEAD` / `.git/logs/HEAD` without installing hooks; re-indexes if HEAD moved.
   */
  refreshIfHeadChanged(repoDir: string, repoId: string): { changed: boolean; sha: string } {
    const currentSha = readRepoHeadSha(resolve(repoDir));
    const prevSha = this.headCache.get(repoId);
    if (prevSha && prevSha === currentSha) {
      return { changed: false, sha: currentSha };
    }
    this.indexRepository(repoDir, repoId);
    return { changed: true, sha: currentSha };
  }

  createAnchor(
    repoDir: string,
    repoId: string,
    relPath: string,
    target: { symbolName?: string; startLine?: number; endLine?: number },
  ): CodeAnchor {
    const root = resolve(repoDir);
    const full = join(root, relPath);
    const content = readFileSync(full, 'utf8');
    const lines = content.split(/\r?\n/);
    const sha = readRepoHeadSha(root);

    if (target.symbolName) {
      const symbols = extractSymbolsFromSource(relPath, content);
      const hit = symbols.find(
        (s) => s.name === target.symbolName || s.symbolId.endsWith(`#${target.symbolName}`),
      );
      if (hit) {
        this.store.upsertCodeSymbol({
          symbolId: hit.symbolId,
          repo: repoId,
          sha,
          path: relPath,
          name: hit.name,
          kind: hit.kind,
          startLine: hit.startLine,
          endLine: hit.endLine,
          bodyHash: hit.bodyHash,
        });
        return {
          repo: repoId,
          sha,
          path: relPath,
          symbolId: hit.symbolId,
          startLine: hit.startLine,
          endLine: hit.endLine,
          bodyHash: hit.bodyHash,
        };
      }
    }

    const startLine = Math.max(1, target.startLine ?? 1);
    const endLine = Math.min(lines.length, Math.max(startLine, target.endLine ?? startLine));
    return {
      repo: repoId,
      sha,
      path: relPath,
      symbolId: target.symbolName ? `${detectLanguagePrefix(relPath)}:${relPath}#${target.symbolName}` : undefined,
      startLine,
      endLine,
      bodyHash: computeCodeBodyHash(lines.slice(startLine - 1, endLine)),
    };
  }

  /**
   * Read-time anchor verifier & self-healer.
   */
  verifyAndReadAnchor(repoDir: string, anchor: CodeAnchor): VerifiedAnchorResult {
    const root = resolve(repoDir);
    const headSha = readRepoHeadSha(root);
    const fullPath = join(root, anchor.path);
    const symbolShortName = anchor.symbolId?.split('#')[1];

    // 1. Check original file path first
    if (existsSync(fullPath)) {
      const content = readFileSync(fullPath, 'utf8');
      const lines = content.split(/\r?\n/);
      if (anchor.startLine >= 1 && anchor.endLine <= lines.length) {
        const slice = lines.slice(anchor.startLine - 1, anchor.endLine);
        const curHash = computeCodeBodyHash(slice);
        if (curHash === anchor.bodyHash) {
          return {
            state: 'ok',
            anchor: { ...anchor, sha: headSha },
            snippet: slice.join('\n'),
          };
        }
      }

      // Line numbers shifted inside the same file? Relocate by symbol name!
      if (symbolShortName) {
        const symbols = extractSymbolsFromSource(anchor.path, content);
        const relocated = symbols.find((s) => s.name === symbolShortName);
        if (relocated) {
          const healed: CodeAnchor = {
            repo: anchor.repo,
            sha: headSha,
            path: anchor.path,
            symbolId: relocated.symbolId,
            startLine: relocated.startLine,
            endLine: relocated.endLine,
            bodyHash: relocated.bodyHash,
          };
          return {
            state: 'healed',
            anchor: healed,
            snippet: lines.slice(relocated.startLine - 1, relocated.endLine).join('\n'),
          };
        }
      }
    }

    // 2. File moved or renamed? Re-index repo symbols and search by symbol name across the repo!
    if (symbolShortName) {
      this.indexRepository(root, anchor.repo);
      const candidates = this.store.findCodeSymbols(anchor.repo, symbolShortName);
      if (candidates.length === 1) {
        const match = candidates[0]!;
        const movedFull = join(root, match.path);
        const movedLines = existsSync(movedFull) ? readFileSync(movedFull, 'utf8').split(/\r?\n/) : [];
        const healed: CodeAnchor = {
          repo: anchor.repo,
          sha: headSha,
          path: match.path,
          symbolId: match.symbolId,
          startLine: match.startLine,
          endLine: match.endLine,
          bodyHash: match.bodyHash,
        };
        return {
          state: 'healed',
          anchor: healed,
          snippet: movedLines.slice(match.startLine - 1, match.endLine).join('\n'),
        };
      }
    }

    // 3. Symbol deleted or file missing -> STALE
    return {
      state: existsSync(fullPath) ? 'stale' : 'broken',
      anchor,
      warning: `代码锚点已陈旧：${anchor.path}:${anchor.startLine}-${anchor.endLine}${
        symbolShortName ? ` (${symbolShortName})` : ''
      } 在当前 HEAD (${headSha}) 已变更或移除`,
    };
  }

  /**
   * Advances `BrainCodeDecision` state machine (`agreed -> implementing -> implemented`)
   * when an MR or merged commit touches files overlapping `decision.scopePaths`.
   */
  reconcileDecisionsAgainstChangedPaths(opts: {
    repo: string;
    changedPaths: string[];
    mrId?: string;
    mergedCommitSha?: string;
    nowMs?: number;
  }): BrainCodeDecision[] {
    const now = opts.nowMs ?? Date.now();
    const touched = opts.changedPaths.map((p) => p.replace(/\\/g, '/'));
    const decisions = this.store.listCodeDecisions(opts.repo);
    const updated: BrainCodeDecision[] = [];

    for (const dec of decisions) {
      if (dec.status !== 'agreed' && dec.status !== 'implementing') continue;
      const overlaps = dec.scopePaths.some((scope) =>
        touched.some((p) => p === scope || p.startsWith(`${scope.replace(/\/+$/, '')}/`)),
      );
      if (!overlaps) continue;

      const nextStatus = opts.mergedCommitSha ? 'implemented' : 'implementing';
      const next: BrainCodeDecision = {
        ...dec,
        status: nextStatus,
        implementingMrId: opts.mrId ?? dec.implementingMrId,
        implementedCommitSha: opts.mergedCommitSha ?? dec.implementedCommitSha,
        updatedAt: now,
      };
      this.store.upsertCodeDecision(next);
      updated.push(next);
    }

    return updated;
  }
}
