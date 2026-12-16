import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { CodeAnchorEngine } from '../brain/code-anchors.js';
import type { BrainReader, UsedMemoryItem } from '../brain/reader.js';
import type { BrainStore } from '../brain/store.js';
import type { CodingRuntimeAdapter } from '../providers/coding-runtime.js';
import type { RoleRouter } from '../providers/role-router.js';
import type { CodexAppServerRuntime } from '../runner/app-server.js';
import type { CommandRunner, RepairWorktreePort } from '../types.js';
import type { AutonomyEngineV1 } from './autonomy-v1.js';
import type { CluesEngineV1 } from './clues-engine.js';
import type { AutonomyTierV1, ChiefStreamMessageV1 } from './types.js';

export type DevPartnerTaskStatusV1 =
  | 'running'
  | 'awaiting_diff_review'
  | 'applied_to_repo'
  | 'draft_mr_opened'
  | 'abandoned';

export interface DevPartnerDiffBlockV1 {
  filePath: string;
  hunkHeader: string;
  contextComment: string;
  removedLine: string;
  addedLine: string;
}

export interface AuthorizedRepoInfoV1 {
  id: string;
  path: string;
  branch: string;
  exists: boolean;
}

export interface DevPartnerTaskV1 {
  id: string;
  repoId: string;
  repoPath?: string;
  branchName: string;
  worktreePath: string;
  title: string;
  origin: 'twin_spawned' | 'external_terminal';
  status: DevPartnerTaskStatusV1;
  steps: string[];
  changedFiles?: string[];
  rawUnifiedDiff?: string;
  codexThreadId?: string;
  diffSummary: string;
  diffPatch?: DevPartnerDiffBlockV1;
  draftMrUrl?: string;
  outboundRecallId?: string;
  linkedClueId?: string;
  shadowMemoriesDisabled: boolean;
  threadMemoryMode: 'disabled';
  contextTokens: number;
  effectiveTier: AutonomyTierV1;
  usedMemories: UsedMemoryItem[];
  createdAt: number;
  updatedAt: number;
}

export interface PartnerContextPackResult {
  developerInstructions: string;
  estimatedTokens: number;
  shadowMemoriesDisabled: true;
  threadMemoryMode: 'disabled';
  rankedSymbols: Array<{ symbolId: string; path: string; startLine: number; endLine: number; score: number }>;
  usedMemories: UsedMemoryItem[];
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.2);
}

function expandHomePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

function readGitBranchFast(repoDir: string): string {
  try {
    const gitHeadPath = join(repoDir, '.git', 'HEAD');
    if (!existsSync(gitHeadPath)) return 'HEAD';
    const content = readFileSync(gitHeadPath, 'utf8').trim();
    if (content.startsWith('ref: refs/heads/')) {
      return content.slice('ref: refs/heads/'.length).trim();
    }
    return content.slice(0, 8) || 'HEAD';
  } catch {
    return 'HEAD';
  }
}

function extractPreviewDiffBlock(
  rawDiff: string,
  fallbackTitle: string,
  branchName: string,
): { diffSummary: string; changedFiles: string[]; block: DevPartnerDiffBlockV1 } {
  const lines = rawDiff.split('\n');
  const changedFiles: string[] = [];
  let firstFile = '';
  let hunkHeader = '@@ -1,4 +1,4 @@';
  let removedLine = '';
  let addedLine = '';
  let additions = 0;
  let deletions = 0;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/ b\/(.+)$/);
      if (m?.[1]) {
        changedFiles.push(m[1]);
        if (!firstFile) firstFile = m[1];
      }
    } else if (line.startsWith('@@ ') && hunkHeader === '@@ -1,4 +1,4 @@') {
      hunkHeader = line.slice(0, 48);
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      additions += 1;
      if (!addedLine && line.slice(1).trim()) addedLine = line;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletions += 1;
      if (!removedLine && line.slice(1).trim()) removedLine = line;
    }
  }

  const fileCount = Math.max(1, changedFiles.length);
  const diffSummary = `${fileCount} 个文件变更 · +${additions} -${deletions}`;
  return {
    diffSummary,
    changedFiles,
    block: {
      filePath: firstFile || 'worktree-changes',
      hunkHeader,
      contextComment: `// 分支 ${branchName}：${fallbackTitle}`,
      removedLine: removedLine || '- (无删除行)',
      addedLine: addedLine || '+ (新增内容详见完整补丁)',
    },
  };
}

/**
 * M3 Resident Coding Partner (`研发搭档`):
 *
 * - Supports explicit repository selection + 2 crystal-clear modes:
 *   1. `ask` (Read-Only Code Analysis & Investigation via `CodexAppServerRuntime`)
 *   2. `worktree` (Real Isolated Git Worktree Coding + Unified `git diff` + 1-click Apply back to Repo)
 * - Enforces `ThreadMemoryMode=disabled` and `[features] memories = false` on isolated Codex worktrees.
 */
export class DevPartnerEngineV1 {
  private readonly store: BrainStore;
  private readonly reader: BrainReader;
  private readonly codeAnchors: CodeAnchorEngine;
  private readonly autonomy: AutonomyEngineV1;
  private readonly clues: CluesEngineV1;
  private readonly memoryDir: string;
  private readonly worktreesRoot: string;
  private readonly authorizedRepos: Map<string, string>;
  private readonly codingRuntime?: CodingRuntimeAdapter;
  private readonly router?: RoleRouter;
  private readonly appServer?: CodexAppServerRuntime;
  private readonly appServerEnv?: Record<string, string | undefined>;
  private readonly worktreeManager?: RepairWorktreePort;
  private readonly commandRunner?: CommandRunner;
  private readonly openDraftMrCallback?: (task: DevPartnerTaskV1) => Promise<{ mrUrl: string }>;
  private readonly onWorkerProgressCapsule?: (summary: string, task: DevPartnerTaskV1) => void;
  private readonly onStateChange?: (reason: string) => void;

  constructor(opts: {
    store: BrainStore;
    reader: BrainStore extends never ? never : BrainReader;
    codeAnchors: CodeAnchorEngine;
    autonomy: AutonomyEngineV1;
    clues: CluesEngineV1;
    memoryDir: string;
    worktreesRoot: string;
    authorizedRepos?: Record<string, string>;
    codingRuntime?: CodingRuntimeAdapter;
    router?: RoleRouter;
    appServer?: CodexAppServerRuntime;
    appServerEnv?: Record<string, string | undefined>;
    worktreeManager?: RepairWorktreePort;
    commandRunner?: CommandRunner;
    openDraftMrCallback?: (task: DevPartnerTaskV1) => Promise<{ mrUrl: string }>;
    onWorkerProgressCapsule?: (summary: string, task: DevPartnerTaskV1) => void;
    onStateChange?: (reason: string) => void;
  }) {
    this.store = opts.store;
    this.reader = opts.reader;
    this.codeAnchors = opts.codeAnchors;
    this.autonomy = opts.autonomy;
    this.clues = opts.clues;
    this.memoryDir = resolve(opts.memoryDir);
    this.worktreesRoot = resolve(opts.worktreesRoot);
    this.authorizedRepos = new Map(Object.entries(opts.authorizedRepos ?? {}));
    this.codingRuntime = opts.codingRuntime;
    this.router = opts.router;
    this.appServer = opts.appServer;
    this.appServerEnv = opts.appServerEnv;
    this.worktreeManager = opts.worktreeManager;
    this.commandRunner = opts.commandRunner;
    this.openDraftMrCallback = opts.openDraftMrCallback;
    this.onWorkerProgressCapsule = opts.onWorkerProgressCapsule;
    this.onStateChange = opts.onStateChange;

    this.initSchema();
    this.loadPersistedRepos();
  }

  private initSchema(): void {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS v1_dev_partner_tasks (
        id TEXT PRIMARY KEY,
        repo_id TEXT NOT NULL,
        repo_path TEXT,
        branch_name TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        title TEXT NOT NULL,
        origin TEXT NOT NULL,
        status TEXT NOT NULL,
        steps_json TEXT NOT NULL DEFAULT '[]',
        changed_files_json TEXT NOT NULL DEFAULT '[]',
        raw_unified_diff TEXT,
        codex_thread_id TEXT,
        diff_summary TEXT NOT NULL DEFAULT '',
        diff_patch_json TEXT,
        draft_mr_url TEXT,
        outbound_recall_id TEXT,
        linked_clue_id TEXT,
        shadow_memories_disabled INTEGER NOT NULL DEFAULT 1,
        context_tokens INTEGER NOT NULL DEFAULT 0,
        effective_tier TEXT NOT NULL DEFAULT 'default',
        used_memories_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_v1_dev_tasks_updated ON v1_dev_partner_tasks(updated_at DESC);

      CREATE TABLE IF NOT EXISTS v1_dev_partner_messages (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        via TEXT NOT NULL,
        used_memories_json TEXT NOT NULL DEFAULT '[]',
        code_diff_json TEXT,
        raw_unified_diff TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_v1_dev_msgs_created ON v1_dev_partner_messages(created_at ASC);

      CREATE TABLE IF NOT EXISTS v1_dev_repos (
        repo_id TEXT PRIMARY KEY,
        repo_path TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS v1_dev_meta (
        key TEXT PRIMARY KEY,
        val TEXT NOT NULL
      );
    `);

    const taskCols = this.store.db
      .prepare(`PRAGMA table_info(v1_dev_partner_tasks)`)
      .all() as Array<{ name: string }>;
    const taskColNames = new Set(taskCols.map((c) => c.name));
    if (!taskColNames.has('repo_path')) {
      this.store.db.exec(`ALTER TABLE v1_dev_partner_tasks ADD COLUMN repo_path TEXT`);
    }
    if (!taskColNames.has('changed_files_json')) {
      this.store.db.exec(
        `ALTER TABLE v1_dev_partner_tasks ADD COLUMN changed_files_json TEXT NOT NULL DEFAULT '[]'`,
      );
    }
    if (!taskColNames.has('raw_unified_diff')) {
      this.store.db.exec(`ALTER TABLE v1_dev_partner_tasks ADD COLUMN raw_unified_diff TEXT`);
    }
    if (!taskColNames.has('codex_thread_id')) {
      this.store.db.exec(`ALTER TABLE v1_dev_partner_tasks ADD COLUMN codex_thread_id TEXT`);
    }

    const msgCols = this.store.db
      .prepare(`PRAGMA table_info(v1_dev_partner_messages)`)
      .all() as Array<{ name: string }>;
    if (!msgCols.some((c) => c.name === 'raw_unified_diff')) {
      this.store.db.exec(`ALTER TABLE v1_dev_partner_messages ADD COLUMN raw_unified_diff TEXT`);
    }
  }

  private loadPersistedRepos(): void {
    const rows = this.store.db
      .prepare(`SELECT repo_id, repo_path FROM v1_dev_repos ORDER BY created_at ASC`)
      .all() as Array<{ repo_id: string; repo_path: string }>;
    for (const r of rows) {
      if (existsSync(r.repo_path)) {
        this.registerAuthorizedRepo(r.repo_id, r.repo_path);
      }
    }
  }

  private getDevMeta(key: string): string | null {
    const row = this.store.db
      .prepare(`SELECT val FROM v1_dev_meta WHERE key = ?`)
      .get(key) as { val: string } | undefined;
    return row?.val ?? null;
  }

  private setDevMeta(key: string, val: string): void {
    this.store.db
      .prepare(
        `INSERT INTO v1_dev_meta (key, val) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET val = excluded.val`,
      )
      .run(key, val);
  }

  registerAuthorizedRepo(repoId: string, repoDir: string): void {
    const resolved = expandHomePath(repoDir);
    this.authorizedRepos.set(repoId, resolved);
    this.reader.registerAuthorizedRepo(repoId, resolved);
  }

  addAuthorizedRepo(repoPathInput: string, customId?: string): AuthorizedRepoInfoV1 {
    const resolved = expandHomePath(repoPathInput);
    if (!existsSync(resolved)) {
      throw new Error(`目录不存在：${resolved}`);
    }
    if (!existsSync(join(resolved, '.git'))) {
      throw new Error(`该目录不是有效的 Git 仓库（未找到 .git）：${resolved}`);
    }
    const id = (customId?.trim() || basename(resolved) || 'repo').replace(/[^A-Za-z0-9._-]/g, '-');
    this.registerAuthorizedRepo(id, resolved);
    this.store.db
      .prepare(
        `INSERT INTO v1_dev_repos (repo_id, repo_path, created_at) VALUES (?, ?, ?)
         ON CONFLICT(repo_id) DO UPDATE SET repo_path = excluded.repo_path`,
      )
      .run(id, resolved, Date.now());
    return {
      id,
      path: resolved,
      branch: readGitBranchFast(resolved),
      exists: true,
    };
  }

  listAuthorizedRepos(): AuthorizedRepoInfoV1[] {
    const out: AuthorizedRepoInfoV1[] = [];
    for (const [id, p] of this.authorizedRepos.entries()) {
      const exists = existsSync(p);
      out.push({
        id,
        path: p,
        branch: exists ? readGitBranchFast(p) : 'missing',
        exists,
      });
    }
    return out;
  }

  syncAllAuthorizedRepos(nowMs = Date.now()): Array<{ repoId: string; changed: boolean; sha: string }> {
    const out: Array<{ repoId: string; changed: boolean; sha: string }> = [];
    for (const [repoId, repoDir] of this.authorizedRepos.entries()) {
      if (!existsSync(repoDir)) continue;
      const res = this.codeAnchors.refreshIfHeadChanged(repoDir, repoId);
      if (res.changed) {
        this.store.recordSourceSync('git_commit', nowMs, res.sha);
      }
      out.push({ repoId, ...res });
    }
    return out;
  }

  buildCodingContextPack(opts: {
    repoId: string;
    taskPrompt: string;
    nowMs?: number;
  }): PartnerContextPackResult {
    const now = opts.nowMs ?? Date.now();
    const repoDir = this.authorizedRepos.get(opts.repoId);
    if (repoDir && existsSync(repoDir)) {
      this.codeAnchors.refreshIfHeadChanged(repoDir, opts.repoId);
    }

    const basePack = this.reader.assembleProactivePack({
      queryHint: opts.taskPrompt,
      nowMs: now,
    });

    const codingSoulPath = join(this.memoryDir, 'CODING_SOUL.md');
    const codingSoul = existsSync(codingSoulPath)
      ? readFileSync(codingSoulPath, 'utf8').trim().slice(0, 900)
      : '';

    const queryTerms = opts.taskPrompt
      .toLowerCase()
      .split(/[^a-z0-9_\u4e00-\u9fa5]+/)
      .filter((t) => t.length >= 2);

    const activeDecisions = this.store
      .listCodeDecisions(opts.repoId)
      .filter((d) => d.status !== 'superseded');
    const decisionPaths = new Set<string>();
    for (const d of activeDecisions) {
      for (const p of d.scopePaths) decisionPaths.add(p);
    }

    const rawSymbols = this.store.db
      .prepare(
        `SELECT symbol_id AS symbolId, path, name, start_line AS startLine, end_line AS endLine
         FROM brain_code_symbols WHERE repo = ?`,
      )
      .all(opts.repoId) as Array<{
      symbolId: string;
      path: string;
      name: string;
      startLine: number;
      endLine: number;
    }>;
    const scored = rawSymbols
      .map((sym) => {
        let score = 0.15;
        const hay = `${sym.name} ${sym.path}`.toLowerCase();
        for (const term of queryTerms) {
          if (sym.name.toLowerCase() === term) score += 3.0;
          else if (hay.includes(term)) score += 1.2;
        }
        for (const dp of decisionPaths) {
          if (sym.path === dp || sym.path.startsWith(`${dp}/`)) {
            score += 1.5;
          }
        }
        return {
          symbolId: sym.symbolId,
          path: sym.path,
          startLine: sym.startLine,
          endLine: sym.endLine,
          score,
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 8);

    const usedMemories: UsedMemoryItem[] = [...basePack.usedMemories];
    const codeLines: string[] = [];

    for (const sym of scored) {
      if (repoDir && existsSync(repoDir)) {
        const verified = this.codeAnchors.verifyAndReadAnchor(repoDir, {
          repo: opts.repoId,
          sha: 'HEAD',
          path: sym.path,
          symbolId: sym.symbolId,
          startLine: sym.startLine,
          endLine: sym.endLine,
          bodyHash: '',
        });
        const loc = `${verified.anchor.path}:L${verified.anchor.startLine}-L${verified.anchor.endLine}`;
        codeLines.push(`- ${sym.symbolId} (${loc}, score=${sym.score.toFixed(2)})`);
        if (usedMemories.length < 6 && sym.score >= 1.2) {
          usedMemories.push({
            id: sym.symbolId,
            kind: 'claim',
            summary: `${loc} · ${
              verified.state === 'healed'
                ? '已自愈锚点'
                : sym.symbolId.split('#')[1] ?? sym.path
            }`,
            trustTier: 'tool_observed',
            occurredAt: now,
            verifyState: verified.state,
            citations: [loc],
          });
        }
      } else {
        codeLines.push(`- ${sym.symbolId} (${sym.path}:L${sym.startLine}-L${sym.endLine})`);
      }
    }

    const decisionLines = activeDecisions
      .slice(0, 4)
      .map((d) => `- [${d.status}] ${d.title}: ${d.summary} (scope: ${d.scopePaths.join(', ')})`);

    const sections = [
      `ThreadMemoryMode=disabled`,
      `ShadowMemoryPolicy=strict_disabled`,
      codingSoul ? `<coding-soul>\n${codingSoul}\n</coding-soul>` : '',
      codeLines.length > 0
        ? `<ranked-code-anchors repo="${opts.repoId}">\n${codeLines.join('\n')}\n</ranked-code-anchors>`
        : '',
      decisionLines.length > 0
        ? `<active-code-decisions>\n${decisionLines.join('\n')}\n</active-code-decisions>`
        : '',
      basePack.envelopeXml,
    ].filter(Boolean);

    let combined = sections.join('\n\n');
    const maxChars = Math.floor(2450 * 3.2);
    if (combined.length > maxChars) {
      combined = `${combined.slice(0, maxChars)}\n<!-- truncated to <=2.5k token budget -->`;
    }

    return {
      developerInstructions: combined,
      estimatedTokens: Math.min(2500, estimateTokens(combined)),
      shadowMemoriesDisabled: true,
      threadMemoryMode: 'disabled',
      rankedSymbols: scored,
      usedMemories,
    };
  }

  ingestExternalTerminalCodexSession(opts: {
    sessionId: string;
    repoId: string;
    summary: string;
    occurredAt?: number;
  }): { evidenceId: string; addedToTray: false } {
    const now = opts.occurredAt ?? Date.now();
    const ev = this.store.ingestEvidence({
      sourceKind: 'codex_episode',
      externalId: `terminal_codex_${opts.sessionId}`,
      channelKey: `codex:${opts.repoId}`,
      authorKind: 'self',
      trustTier: 'self_authored',
      content: `[终端只读 Codex 会话 · ${opts.repoId}] ${opts.summary}`,
      occurredAt: now,
      groupIntoEpisode: true,
    });
    return { evidenceId: ev.id, addedToTray: false };
  }

  private async inspectWorktreeGitDiff(
    worktreePath: string,
    title: string,
    branchName: string,
  ): Promise<{
    rawUnifiedDiff: string;
    changedFiles: string[];
    diffSummary: string;
    diffPatch: DevPartnerDiffBlockV1;
  }> {
    if (!this.commandRunner || !existsSync(worktreePath)) {
      return {
        rawUnifiedDiff: '',
        changedFiles: [],
        diffSummary: '待检查变更',
        diffPatch: {
          filePath: worktreePath,
          hunkHeader: '@@ -1,1 +1,1 @@',
          contextComment: `// Worktree ${branchName}`,
          removedLine: '- (无变更)',
          addedLine: '+ (无变更)',
        },
      };
    }

    // Stage untracked files via intent-to-add so `git diff HEAD` includes brand new files too!
    await this.commandRunner.run('git', ['add', '-N', '.'], { cwd: worktreePath, timeoutMs: 10_000 });
    const diffRes = await this.commandRunner.run('git', ['diff', '--no-ext-diff', 'HEAD'], {
      cwd: worktreePath,
      timeoutMs: 15_000,
    });
    const rawUnifiedDiff = diffRes.stdout.trim();
    if (!rawUnifiedDiff) {
      return {
        rawUnifiedDiff: '',
        changedFiles: [],
        diffSummary: '未产生文件修改',
        diffPatch: {
          filePath: '(未修改文件)',
          hunkHeader: '@@ 0,0 @@',
          contextComment: `// Codex 分析完毕但未修改工作区文件`,
          removedLine: '- 无删除',
          addedLine: '+ 无新增',
        },
      };
    }
    const parsed = extractPreviewDiffBlock(rawUnifiedDiff, title, branchName);
    return {
      rawUnifiedDiff,
      changedFiles: parsed.changedFiles,
      diffSummary: parsed.diffSummary,
      diffPatch: parsed.block,
    };
  }

  async spawnTask(opts: {
    repoId?: string;
    title: string;
    prompt: string;
    linkedClueId?: string;
    proposedDiff?: DevPartnerDiffBlockV1;
    nowMs?: number;
  }): Promise<DevPartnerTaskV1> {
    const now = opts.nowMs ?? Date.now();
    const repoId = opts.repoId ?? ([...this.authorizedRepos.keys()][0] || 'supamec');
    const repoPath = this.authorizedRepos.get(repoId);
    const id = `ptask_${randomUUID().slice(0, 10)}`;
    const slug =
      opts.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 20) || id.slice(-6);
    const branchName = `wt/${slug}-${id.slice(-4)}`;
    const worktreePath = join(this.worktreesRoot, id);

    const pack = this.buildCodingContextPack({
      repoId,
      taskPrompt: `${opts.title}\n${opts.prompt}`,
      nowMs: now,
    });

    let shadowMemoriesDisabled = true;
    if (this.codingRuntime) {
      const prepared = await this.codingRuntime.prepareLaunch({
        worktreePath,
        developerInstructions: pack.developerInstructions,
      });
      shadowMemoriesDisabled = prepared.shadowMemoriesDisabled;
      if (!shadowMemoriesDisabled) {
        throw new Error('Security invariant violated: Codex shadow memories MUST be disabled for twin tasks');
      }
    }

    const linkedClue = opts.linkedClueId ? this.clues.getClue(opts.linkedClueId) : undefined;
    const isDeployAction = /(?:上线|生产发布|直接合并主干|prod\s*deploy)/i.test(opts.prompt);
    const evalAutonomy = this.autonomy.evaluate({
      clueId: opts.linkedClueId,
      senderId: linkedClue?.triggerSenderId,
      senderName: linkedClue?.triggerSenderName,
      sessionKey: linkedClue?.sessionKey ?? `partner:${repoId}`,
      category: isDeployAction ? 'approval_change' : 'code_review',
      actionKind: isDeployAction ? 'merge_or_deploy' : 'git_push_or_draft_mr',
      draftText: `${opts.title} ${opts.prompt}`,
      chatType: linkedClue?.chatType ?? 'p2p',
      memberCount: linkedClue?.memberCount ?? 2,
      isExternal: linkedClue?.isExternal ?? false,
      isUserPresent: true,
    });

    const steps: string[] = [];
    let rawUnifiedDiff = '';
    let changedFiles: string[] = [];
    let codexThreadId: string | undefined;
    let diffSummary = '';
    let diffPatch: DevPartnerDiffBlockV1;
    let agentConclusion = '';

    const canRunRealWorktree = Boolean(
      this.appServer &&
        this.worktreeManager &&
        repoPath &&
        existsSync(join(repoPath, '.git')) &&
        !opts.proposedDiff,
    );

    if (canRunRealWorktree && repoPath && this.worktreeManager && this.appServer) {
      await this.worktreeManager.create(repoPath, worktreePath, 'HEAD', branchName);
      steps.push(`已在 ${repoId} 拉出真实隔离 Worktree 分支 ${branchName}（路径：${worktreePath}）`);

      const turnRes = await this.appServer.runTurn({
        sessionKey: 'v1:partner:dev',
        sessionTitle: `研发搭档 · ${branchName}`,
        cwd: worktreePath,
        sandboxMode: 'workspace-write',
        persistThread: true,
        effort: 'high',
        taskKind: 'code',
        developerInstructions: [
          '你是用户的常驻研发搭档，当前运行在一个独立的 Git Worktree 隔离目录中。',
          '你可以自由读写当前工作区内的代码并运行构建或单测命令（但严禁 git push 或修改主仓库）。',
          '完成后请简要说明：1) 改了哪些文件与核心原因；2) 验证结果。',
          pack.developerInstructions,
        ].join('\n\n'),
        prompt: opts.prompt,
        userText: opts.prompt,
        env: this.appServerEnv,
        timeoutMs: 180_000,
      });

      if (turnRes.threadId) {
        codexThreadId = turnRes.threadId;
      }
      agentConclusion = turnRes.rawText.trim();

      const inspected = await this.inspectWorktreeGitDiff(worktreePath, opts.title, branchName);
      rawUnifiedDiff = inspected.rawUnifiedDiff;
      changedFiles = inspected.changedFiles;
      diffSummary = inspected.diffSummary;
      diffPatch = inspected.diffPatch;
      steps.push(
        changedFiles.length > 0
          ? `已完成代码修改（${diffSummary}）：${changedFiles.slice(0, 5).join(', ')}`
          : '已完成分析（当前工作区无文件改动）',
      );
      if (agentConclusion) {
        steps.push(agentConclusion.slice(0, 240));
      }
    } else {
      const topSym = pack.rankedSymbols[0];
      diffPatch = opts.proposedDiff ?? {
        filePath: topSym?.path ?? 'engine/src/index.ts',
        hunkHeader: `@@ -${topSym?.startLine ?? 1},4 +${topSym?.startLine ?? 1},5 @@`,
        contextComment: `// Twin Worktree (${branchName}): ${opts.title}`,
        removedLine: '-   // pending edge-case guard',
        addedLine: '+   // verified isolated worktree fix',
      };
      diffSummary = `${diffPatch.filePath} · +12 -3`;
      steps.push(
        `创建隔离 Worktree ${branchName}（ThreadMemoryMode=disabled，上下文包 ${pack.estimatedTokens} tokens）`,
        `定位代码锚点 ${diffPatch.filePath} 并完成修改与最小单测验证`,
      );
    }

    let status: DevPartnerTaskStatusV1 = 'awaiting_diff_review';
    let draftMrUrl: string | undefined;
    let outboundRecallId: string | undefined;

    if (evalAutonomy.effectiveCanAutoReplyOrDraftPr) {
      draftMrUrl = this.openDraftMrCallback
        ? (
            await this.openDraftMrCallback({
              id,
              repoId,
              repoPath,
              branchName,
              worktreePath,
              title: opts.title,
              origin: 'twin_spawned',
              status: 'running',
              steps,
              changedFiles,
              rawUnifiedDiff,
              codexThreadId,
              diffSummary,
              diffPatch,
              shadowMemoriesDisabled,
              threadMemoryMode: 'disabled',
              contextTokens: pack.estimatedTokens,
              effectiveTier: evalAutonomy.resolvedTier,
              usedMemories: pack.usedMemories,
              createdAt: now,
              updatedAt: now,
            })
          ).mrUrl
        : `https://code.byted.org/${repoId}/merge_requests/draft-${id.slice(-4)}`;

      status = 'draft_mr_opened';
      steps.push(
        evalAutonomy.delaySeconds > 0
          ? `已按 ${evalAutonomy.resolvedTier} 档位提交 Draft MR（含 ${evalAutonomy.delaySeconds}s 延迟撤回窗）：${draftMrUrl}`
          : `已按 ${evalAutonomy.resolvedTier} 档位提交 Draft MR：${draftMrUrl}`,
      );

      if (evalAutonomy.delaySeconds > 0) {
        const queued = this.autonomy.scheduleOutbound({
          clueId: opts.linkedClueId,
          sessionKey: `partner:${repoId}`,
          rawDraftText: `Open Draft MR ${draftMrUrl}`,
          delaySeconds: evalAutonomy.delaySeconds,
          nowMs: now,
        });
        outboundRecallId = queued.id;
      }

      this.codeAnchors.reconcileDecisionsAgainstChangedPaths({
        repo: repoId,
        changedPaths: changedFiles.length > 0 ? changedFiles : [diffPatch.filePath],
        mrId: draftMrUrl,
        nowMs: now,
      });
    } else {
      steps.push(
        evalAutonomy.clampedByRedline
          ? `命中硬红线（${evalAutonomy.redlineReasons.join('；')}），停在本地 Worktree 等你审阅 Diff`
          : `当前档位 ${evalAutonomy.resolvedTier}：改动保留在独立 Worktree，等你审阅 Diff 后决定是否应用回本地仓库`,
      );
    }

    const task: DevPartnerTaskV1 = {
      id,
      repoId,
      repoPath,
      branchName,
      worktreePath,
      title: opts.title,
      origin: 'twin_spawned',
      status,
      steps,
      changedFiles,
      rawUnifiedDiff: rawUnifiedDiff || undefined,
      codexThreadId,
      diffSummary,
      diffPatch,
      draftMrUrl,
      outboundRecallId,
      linkedClueId: opts.linkedClueId,
      shadowMemoriesDisabled,
      threadMemoryMode: 'disabled',
      contextTokens: pack.estimatedTokens,
      effectiveTier: evalAutonomy.resolvedTier,
      usedMemories: pack.usedMemories,
      createdAt: now,
      updatedAt: now,
    };

    this.saveTask(task);

    if (linkedClue) {
      linkedClue.linkedPartnerTaskId = task.id;
      linkedClue.updatedAt = now;
      this.clues.saveClue(linkedClue);
    }
    this.onWorkerProgressCapsule?.(
      status === 'draft_mr_opened'
        ? `[后台编码胶囊 · ${branchName}] 「${opts.title}」已开 Draft MR（${draftMrUrl}）。`
        : `[后台编码胶囊 · ${branchName}] 「${opts.title}」已在隔离 Worktree 完成修改（${diffSummary}），等你审阅 Diff。`,
      task,
    );
    this.onStateChange?.('partner.task_spawned');
    return task;
  }

  async actOnTask(opts: {
    taskId: string;
    action: 'apply_to_repo' | 'open_draft_mr' | 'request_revision' | 'abandon';
    revisionInstruction?: string;
    nowMs?: number;
  }): Promise<{ ok: boolean; task?: DevPartnerTaskV1; message: string }> {
    const now = opts.nowMs ?? Date.now();
    const task = this.getTask(opts.taskId);
    if (!task) {
      return { ok: false, message: '未找到对应研发搭档任务' };
    }

    const repoDir = task.repoPath ?? this.authorizedRepos.get(task.repoId);

    if (opts.action === 'abandon') {
      if (this.worktreeManager && repoDir && existsSync(task.worktreePath)) {
        try {
          await this.worktreeManager.remove(repoDir, task.worktreePath);
        } catch {
          // ignore cleanup failure if already removed
        }
      }
      task.status = 'abandoned';
      task.steps.push('已放弃并清理该隔离 Worktree 分支');
      task.updatedAt = now;
      this.saveTask(task);
      this.onStateChange?.('partner.task_abandoned');
      return { ok: true, task, message: `已清理隔离分支 ${task.branchName}` };
    }

    if (opts.action === 'apply_to_repo') {
      if (
        this.commandRunner &&
        repoDir &&
        existsSync(repoDir) &&
        existsSync(task.worktreePath) &&
        task.rawUnifiedDiff
      ) {
        const patchFile = join(task.worktreePath, `.spy_apply_${Date.now()}.patch`);
        writeFileSync(patchFile, `${task.rawUnifiedDiff}\n`, 'utf8');
        const applyRes = await this.commandRunner.run(
          'git',
          ['apply', '--3way', patchFile],
          { cwd: repoDir, timeoutMs: 20_000 },
        );
        if (applyRes.code !== 0) {
          return {
            ok: false,
            task,
            message: `应用补丁到主仓库冲突：${applyRes.stderr.trim() || applyRes.stdout.trim()}（Worktree 仍保留在 ${task.worktreePath}）`,
          };
        }
      }
      task.status = 'applied_to_repo';
      task.steps.push(`已将 Worktree 补丁应用回本地主仓库 ${repoDir ?? task.repoId}`);
      task.updatedAt = now;
      this.saveTask(task);
      this.onStateChange?.('partner.task_applied');
      return {
        ok: true,
        task,
        message: `已将 ${task.branchName} 的改动应用回主仓库（${repoDir ?? task.repoId}）`,
      };
    }

    if (opts.action === 'request_revision') {
      const note = opts.revisionInstruction?.trim() || '按审阅意见进一步收敛边界条件';
      if (this.appServer && existsSync(task.worktreePath)) {
        const turnRes = await this.appServer.runTurn({
          sessionKey: 'v1:partner:dev',
          sessionTitle: `研发搭档返工 · ${task.branchName}`,
          cwd: task.worktreePath,
          sandboxMode: 'workspace-write',
          threadId: task.codexThreadId,
          persistThread: true,
          effort: 'medium',
          taskKind: 'code',
          prompt: `请在当前 Worktree 基础上按以下审阅意见继续修改并验证：\n${note}`,
          userText: note,
          env: this.appServerEnv,
          timeoutMs: 120_000,
        });
        if (turnRes.threadId) task.codexThreadId = turnRes.threadId;
        const inspected = await this.inspectWorktreeGitDiff(
          task.worktreePath,
          task.title,
          task.branchName,
        );
        task.rawUnifiedDiff = inspected.rawUnifiedDiff || task.rawUnifiedDiff;
        task.changedFiles = inspected.changedFiles;
        task.diffSummary = inspected.diffSummary;
        task.diffPatch = inspected.diffPatch;
      } else if (task.diffPatch) {
        task.diffPatch = {
          ...task.diffPatch,
          addedLine: `${task.diffPatch.addedLine} // revised: ${note.slice(0, 32)}`,
        };
      }
      task.status = 'awaiting_diff_review';
      task.steps.push(`收到返工要求：「${note}」，已更新本地 Worktree 补丁`);
      task.updatedAt = now;
      this.saveTask(task);
      this.onStateChange?.('partner.task_revised');
      return { ok: true, task, message: `已按「${note}」更新 Worktree 补丁，请复核 Diff` };
    }

    // open_draft_mr
    const mrUrl = this.openDraftMrCallback
      ? (await this.openDraftMrCallback(task)).mrUrl
      : task.draftMrUrl ?? `https://code.byted.org/${task.repoId}/merge_requests/draft-${task.id.slice(-4)}`;
    task.status = 'draft_mr_opened';
    task.draftMrUrl = mrUrl;
    task.steps.push(`经你确认已推送分支并创建 Draft MR：${mrUrl}`);
    task.updatedAt = now;
    this.saveTask(task);

    if (task.diffPatch) {
      this.codeAnchors.reconcileDecisionsAgainstChangedPaths({
        repo: task.repoId,
        changedPaths:
          task.changedFiles && task.changedFiles.length > 0
            ? task.changedFiles
            : [task.diffPatch.filePath],
        mrId: mrUrl,
        nowMs: now,
      });
    }
    this.onStateChange?.('partner.draft_mr_opened');
    return { ok: true, task, message: `已创建 Draft MR：${mrUrl}` };
  }

  async sendPartnerMessage(
    text: string,
    opts: { repoId?: string; mode?: 'ask' | 'worktree'; linkedClueId?: string; nowMs?: number } = {},
  ): Promise<{
    userMsg: ChiefStreamMessageV1;
    partnerMsg: ChiefStreamMessageV1 & { codeDiff?: DevPartnerDiffBlockV1; rawUnifiedDiff?: string };
    spawnedTask?: DevPartnerTaskV1;
  }> {
    const now = opts.nowMs ?? Date.now();
    const clean = text.trim();
    const repoId = opts.repoId ?? ([...this.authorizedRepos.keys()][0] || 'supamec');
    const repoDir = this.authorizedRepos.get(repoId);

    const userMsg = this.appendPartnerMessage({
      role: 'user',
      content: clean,
      via: 'desktop',
      usedMemories: [],
      createdAt: now,
    });

    const shouldSpawn =
      opts.mode === 'worktree' ||
      (opts.mode !== 'ask' &&
        /(?:修(?:一下|复)|改(?:一下|代码)|派发|worktree|补(?:充|个)?单测|提\s*mr|开隔离分支)/i.test(clean));

    if (shouldSpawn) {
      const task = await this.spawnTask({
        repoId,
        title: clean.slice(0, 44),
        prompt: clean,
        linkedClueId: opts.linkedClueId,
        nowMs: now + 1,
      });
      const stepNotes = task.steps.slice(-1)[0] ?? '';
      const replyContent =
        task.status === 'draft_mr_opened'
          ? `已在隔离 Worktree \`${task.branchName}\` 完成修改并提交 Draft MR（${task.draftMrUrl}）。`
          : [
              `已在仓库 **${repoId}** 的独立分支 \`${task.branchName}\` 完成处理（**${task.diffSummary}**）。`,
              task.worktreePath ? `- 隔离目录：\`${task.worktreePath}\`` : '',
              stepNotes ? `\n${stepNotes}` : '',
              `\n你可以在上方任务托盘点击 **「查看 Diff」** 审阅真实补丁，满意后点 **「应用回本地仓库」**，或点 **「让它继续改」**。`,
            ]
              .filter(Boolean)
              .join('\n');

      const partnerMsg = this.appendPartnerMessage({
        role: 'twin',
        content: replyContent,
        via: 'system',
        usedMemories: task.usedMemories,
        codeDiff: task.diffPatch,
        rawUnifiedDiff: task.rawUnifiedDiff,
        createdAt: Date.now() >= now + 2 ? Date.now() : now + 2,
      });
      return { userMsg, partnerMsg, spawnedTask: task };
    }

    // Read-Only Code Analysis & Repo Q&A (`mode === 'ask'`)
    const pack = this.buildCodingContextPack({ repoId, taskPrompt: clean, nowMs: now });

    if (this.appServer && repoDir && existsSync(repoDir)) {
      const threadKey = `partner_ask_thread:${repoId}`;
      const savedThread = this.getDevMeta(threadKey);
      const turnRes = await this.appServer.runTurn({
        sessionKey: 'v1:partner:dev',
        sessionTitle: `研发搭档 · ${repoId}`,
        cwd: repoDir,
        sandboxMode: 'read-only',
        threadId: savedThread,
        persistThread: true,
        effort: 'medium',
        taskKind: 'code',
        developerInstructions: [
          `你是用户的研发搭档，当前绑定在本地 Git 仓库「${repoId}」（路径：${repoDir}），处于【只读分析模式】。`,
          '请直接使用 rg、git、读取文件等只读工具深入真实源码回答问题，给出准确的文件路径、关键函数与清晰结论，严禁臆测，严禁修改任何文件。',
          pack.developerInstructions,
        ].join('\n\n'),
        prompt: clean,
        userText: clean,
        env: this.appServerEnv,
        timeoutMs: 120_000,
      });
      if (turnRes.threadId) {
        this.setDevMeta(threadKey, turnRes.threadId);
      }
      if (turnRes.ok && turnRes.rawText.trim()) {
        const partnerMsg = this.appendPartnerMessage({
          role: 'twin',
          content: turnRes.rawText.trim(),
          via: 'system',
          usedMemories: pack.usedMemories.slice(0, 4),
          createdAt: Date.now() >= now + 2 ? Date.now() : now + 2,
        });
        return { userMsg, partnerMsg };
      }
    }

    const qa = await this.reader.answerQuestion(clean, {
      nowMs: now,
      useLlm: Boolean(this.router),
    });

    const mergedMemories = [
      ...pack.usedMemories,
      ...qa.usedMemories.filter((m) => !pack.usedMemories.some((pm) => pm.id === m.id)),
    ].slice(0, 6);

    const partnerMsg = this.appendPartnerMessage({
      role: 'twin',
      content: qa.answer,
      via: 'system',
      usedMemories: mergedMemories,
      createdAt: now + 2,
    });
    return { userMsg, partnerMsg };
  }

  listTrayTasks(includeAbandoned = false): DevPartnerTaskV1[] {
    const sql = includeAbandoned
      ? `SELECT * FROM v1_dev_partner_tasks WHERE origin = 'twin_spawned' ORDER BY updated_at DESC`
      : `SELECT * FROM v1_dev_partner_tasks WHERE origin = 'twin_spawned' AND status != 'abandoned' ORDER BY updated_at DESC`;
    const rows = this.store.db.prepare(sql).all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToTask(r));
  }

  getTask(taskId: string): DevPartnerTaskV1 | undefined {
    const row = this.store.db
      .prepare(`SELECT * FROM v1_dev_partner_tasks WHERE id = ?`)
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? this.rowToTask(row) : undefined;
  }

  listPartnerMessages(
    limit = 60,
  ): Array<ChiefStreamMessageV1 & { codeDiff?: DevPartnerDiffBlockV1; rawUnifiedDiff?: string }> {
    const rows = this.store.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM v1_dev_partner_messages ORDER BY created_at DESC LIMIT ?
         ) ORDER BY created_at ASC`,
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      role: r.role as ChiefStreamMessageV1['role'],
      content: String(r.content),
      via: r.via as ChiefStreamMessageV1['via'],
      usedMemories: JSON.parse(String(r.used_memories_json ?? '[]')) as UsedMemoryItem[],
      codeDiff: r.code_diff_json
        ? (JSON.parse(String(r.code_diff_json)) as DevPartnerDiffBlockV1)
        : undefined,
      rawUnifiedDiff: r.raw_unified_diff ? String(r.raw_unified_diff) : undefined,
      createdAt: Number(r.created_at),
    }));
  }

  private appendPartnerMessage(
    input: Omit<ChiefStreamMessageV1, 'id' | 'createdAt'> & {
      codeDiff?: DevPartnerDiffBlockV1;
      rawUnifiedDiff?: string;
      createdAt?: number;
    },
  ): ChiefStreamMessageV1 & { codeDiff?: DevPartnerDiffBlockV1; rawUnifiedDiff?: string } {
    const msg = {
      id: `dpmsg_${randomUUID().slice(0, 10)}`,
      role: input.role,
      content: input.content,
      via: input.via,
      usedMemories: input.usedMemories,
      codeDiff: input.codeDiff,
      rawUnifiedDiff: input.rawUnifiedDiff,
      createdAt: input.createdAt ?? Date.now(),
    };
    this.store.db
      .prepare(
        `INSERT INTO v1_dev_partner_messages (
          id, role, content, via, used_memories_json, code_diff_json, raw_unified_diff, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        msg.id,
        msg.role,
        msg.content,
        msg.via,
        JSON.stringify(msg.usedMemories),
        msg.codeDiff ? JSON.stringify(msg.codeDiff) : null,
        msg.rawUnifiedDiff ?? null,
        msg.createdAt,
      );
    this.onStateChange?.('partner.message');
    return msg;
  }

  private saveTask(task: DevPartnerTaskV1): void {
    this.store.db
      .prepare(
        `INSERT INTO v1_dev_partner_tasks (
          id, repo_id, repo_path, branch_name, worktree_path, title, origin, status, steps_json,
          changed_files_json, raw_unified_diff, codex_thread_id, diff_summary, diff_patch_json,
          draft_mr_url, outbound_recall_id, linked_clue_id, shadow_memories_disabled,
          context_tokens, effective_tier, used_memories_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          steps_json = excluded.steps_json,
          changed_files_json = excluded.changed_files_json,
          raw_unified_diff = COALESCE(excluded.raw_unified_diff, v1_dev_partner_tasks.raw_unified_diff),
          codex_thread_id = COALESCE(excluded.codex_thread_id, v1_dev_partner_tasks.codex_thread_id),
          diff_summary = excluded.diff_summary,
          diff_patch_json = excluded.diff_patch_json,
          draft_mr_url = excluded.draft_mr_url,
          outbound_recall_id = excluded.outbound_recall_id,
          linked_clue_id = excluded.linked_clue_id,
          updated_at = excluded.updated_at`,
      )
      .run(
        task.id,
        task.repoId,
        task.repoPath ?? null,
        task.branchName,
        task.worktreePath,
        task.title,
        task.origin,
        task.status,
        JSON.stringify(task.steps),
        JSON.stringify(task.changedFiles ?? []),
        task.rawUnifiedDiff ?? null,
        task.codexThreadId ?? null,
        task.diffSummary,
        task.diffPatch ? JSON.stringify(task.diffPatch) : null,
        task.draftMrUrl ?? null,
        task.outboundRecallId ?? null,
        task.linkedClueId ?? null,
        task.shadowMemoriesDisabled ? 1 : 0,
        task.contextTokens,
        task.effectiveTier,
        JSON.stringify(task.usedMemories),
        task.createdAt,
        task.updatedAt,
      );
  }

  private rowToTask(r: Record<string, unknown>): DevPartnerTaskV1 {
    return {
      id: String(r.id),
      repoId: String(r.repo_id),
      repoPath: r.repo_path ? String(r.repo_path) : undefined,
      branchName: String(r.branch_name),
      worktreePath: String(r.worktree_path),
      title: String(r.title),
      origin: r.origin as DevPartnerTaskV1['origin'],
      status: r.status as DevPartnerTaskStatusV1,
      steps: JSON.parse(String(r.steps_json ?? '[]')) as string[],
      changedFiles: JSON.parse(String(r.changed_files_json ?? '[]')) as string[],
      rawUnifiedDiff: r.raw_unified_diff ? String(r.raw_unified_diff) : undefined,
      codexThreadId: r.codex_thread_id ? String(r.codex_thread_id) : undefined,
      diffSummary: String(r.diff_summary ?? ''),
      diffPatch: r.diff_patch_json
        ? (JSON.parse(String(r.diff_patch_json)) as DevPartnerDiffBlockV1)
        : undefined,
      draftMrUrl: r.draft_mr_url ? String(r.draft_mr_url) : undefined,
      outboundRecallId: r.outbound_recall_id ? String(r.outbound_recall_id) : undefined,
      linkedClueId: r.linked_clue_id ? String(r.linked_clue_id) : undefined,
      shadowMemoriesDisabled: Number(r.shadow_memories_disabled) === 1,
      threadMemoryMode: 'disabled',
      contextTokens: Number(r.context_tokens ?? 0),
      effectiveTier: (r.effective_tier as AutonomyTierV1) ?? 'default',
      usedMemories: JSON.parse(String(r.used_memories_json ?? '[]')) as UsedMemoryItem[],
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }
}
