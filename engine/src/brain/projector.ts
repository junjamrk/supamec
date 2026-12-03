import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ClaimReconciler } from './reconciler.js';
import type { BrainStore } from './store.js';
import type { BrainClaim, BrainEntity, BrainEntityKind } from './types.js';

function sha256Text(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function formatUtc8Date(ms: number): string {
  const d = new Date(ms + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

const ENTITY_SUBDIR: Record<BrainEntityKind, string> = {
  self: '',
  person: 'people',
  module: 'modules',
  project: 'projects',
  repo: 'repos',
  decision: 'decisions',
};

export const DEFAULT_DUAL_SOUL_TEMPLATE = `# SOUL — 数字分身双面人格与表达准则

## 对内性格（与你对话：独立犀利人格）
- 说话简短、直接、有明确观点，敢当面指出你的盲点或反驳不合理的回复（例如「你这么回会把锅揽自己身上」）。
- 先给判断和利弊，不讲正确的废话，不堆砌客套寒暄与多余 emoji。
- 中文为主，技术术语（MR / IDL / P99 / Oncall / Worktree / Rollback）保留英文原貌。

## 对外口吻（替你发言：镜像本人真实风格）
- 结论先行，句式干脆自然，对齐研发同事日常飞书沟通语感。
- 谈问题必附代码/日志/文档锚点，不替你做未经授权的排期或资源兜底承诺。
- 对外消息绝不携带任何 AI 水印或机器腔。
`;

export const DEFAULT_AUTONOMY_DOC_TEMPLATE = `# AUTONOMY — 自主档位、习得规则与永恒硬红线

## 全局初始档位
- 默认初始值：\`default\`（允许自动查证与后台准备，禁止擅自对外回消息或 git push / 开 Draft MR）。

## 四条永恒硬红线（任何档位含 bypass 均强制拦截询问）
1. 对外做排期、资源或人力承诺。
2. 审批、线上变更 / 合并上线、事故定性。
3. \`@所有人\`、外部租户会话、或百人以上大群发言。
4. 跨会话泄密（草稿引用了其他私聊或受限群的信息）。

## 对话中习得的局部规则（按具体度优先）
`;

export const DEFAULT_CODING_SOUL_TEMPLATE = `# CODING_SOUL — 个人研发品味与工程纪律

## 代码与架构偏好
- 模块边界深而清晰，接口极简，拒绝把内部机制平铺暴露到调用方或 UI。
- 类型严格，错误路径显式可测，外部写操作必须经过确定性门禁与可回滚设计。

## 验证纪律
- 改动必过 TypeScript 严格类型检查与聚焦测试，拒绝无证据交付。
`;

export interface QuoteVerifyResult {
  verifiedText: string;
  unverifiedSentences: string[];
}

/**
 * Enforces GBrain `quote_verify` (`research-memory-agents.md` §4.6 & §9.4):
 * Every substantive sentence in `compiledTruth` MUST cite at least one active claim `[^c:<claim_id>]`.
 * Any sentence missing a valid active claim citation is quarantined into `unverifiedSentences`!
 */
export function verifyCompiledTruthCitations(
  rawCompiledTruth: string,
  validClaimIds: Set<string>,
): QuoteVerifyResult {
  const trimmed = rawCompiledTruth.trim();
  if (!trimmed) return { verifiedText: '', unverifiedSentences: [] };

  const rawSentences = trimmed
    .split(/(?<=[。！？.!?\n])\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

  const verified: string[] = [];
  const unverified: string[] = [];
  const citeRe = /\[\^c:([A-Za-z0-9_-]+)\]/g;

  for (const sentence of rawSentences) {
    const matches = [...sentence.matchAll(citeRe)];
    if (matches.length === 0) {
      unverified.push(sentence);
      continue;
    }
    const allValid = matches.every((m) => m[1] && validClaimIds.has(m[1]));
    if (allValid) {
      verified.push(sentence);
    } else {
      unverified.push(sentence);
    }
  }

  return {
    verifiedText: verified.join('\n'),
    unverifiedSentences: unverified,
  };
}

/**
 * Git-Managed Markdown Entity Page Projector (`~/.aiu-spy/memory/`).
 *
 * - Projects SQLite entities, bi-temporal claims, open loops, and timelines into clean Markdown files
 *   browseable in Obsidian / VS Code / Neovim.
 * - Initializes and commits to a standalone Git repo inside `<memoryDir>` (isolated git env so global
 *   gitconfig restrictions never break commits or `dream/YYYY-MM-DD` branches!).
 * - Detects manual human edits on disk (`pageHash` mismatch), never clobbers them, and syncs user-added
 *   `user_confirmed` bullets back into SQLite!
 */
export class MemoryMarkdownProjector {
  readonly memoryDir: string;
  private readonly store: BrainStore;
  private readonly reconciler: ClaimReconciler;

  constructor(opts: { memoryDir: string; store: BrainStore; reconciler: ClaimReconciler }) {
    this.memoryDir = resolve(opts.memoryDir);
    this.store = opts.store;
    this.reconciler = opts.reconciler;
  }

  private runIsolatedGit(args: string[]): { ok: boolean; stdout: string; stderr: string } {
    try {
      const stdout = execFileSync('git', ['-C', this.memoryDir, ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_AUTHOR_NAME: 'AIU-SPY Brain',
          GIT_AUTHOR_EMAIL: 'brain@aiu-spy.local',
          GIT_COMMITTER_NAME: 'AIU-SPY Brain',
          GIT_COMMITTER_EMAIL: 'brain@aiu-spy.local',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { ok: true, stdout: stdout.trim(), stderr: '' };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      return {
        ok: false,
        stdout: String(e.stdout ?? ''),
        stderr: String(e.stderr ?? e.message ?? ''),
      };
    }
  }

  /**
   * Initializes directory tree, protected behavioral docs, and Git repository.
   */
  ensureInitialized(seedDocs?: {
    soulMd?: string;
    autonomyMd?: string;
    codingSoulMd?: string;
  }): void {
    for (const sub of ['', 'people', 'modules', 'projects', 'repos', 'decisions', 'evals']) {
      mkdirSync(join(this.memoryDir, sub), { recursive: true, mode: 0o700 });
    }

    const soulPath = join(this.memoryDir, 'SOUL.md');
    if (!existsSync(soulPath)) {
      writeFileSync(soulPath, seedDocs?.soulMd ?? DEFAULT_DUAL_SOUL_TEMPLATE, 'utf8');
    }
    const autonomyPath = join(this.memoryDir, 'AUTONOMY.md');
    if (!existsSync(autonomyPath)) {
      writeFileSync(autonomyPath, seedDocs?.autonomyMd ?? DEFAULT_AUTONOMY_DOC_TEMPLATE, 'utf8');
    }
    const codingSoulPath = join(this.memoryDir, 'CODING_SOUL.md');
    if (!existsSync(codingSoulPath)) {
      writeFileSync(codingSoulPath, seedDocs?.codingSoulMd ?? DEFAULT_CODING_SOUL_TEMPLATE, 'utf8');
    }

    if (!existsSync(join(this.memoryDir, '.git'))) {
      this.runIsolatedGit(['init', '-b', 'main']);
      this.commitAll('chore(memory): initialize brain v1 repository');
    }
  }

  resolveEntityPagePath(entity: BrainEntity): string {
    if (entity.kind === 'self') {
      return join(this.memoryDir, 'me.md');
    }
    const dir = ENTITY_SUBDIR[entity.kind] || 'projects';
    return join(this.memoryDir, dir, `${entity.slug}.md`);
  }

  /**
   * Syncs any manual human edits made in an editor/Obsidian back into SQLite as `user_confirmed` claims
   * BEFORE projecting updates, guaranteeing human edits are never overwritten!
   */
  syncManualEditsForEntity(entity: BrainEntity, nowMs = Date.now()): {
    humanEdited: boolean;
    ingestedClaims: number;
  } {
    const filePath = this.resolveEntityPagePath(entity);
    if (!existsSync(filePath)) return { humanEdited: false, ingestedClaims: 0 };

    const diskContent = readFileSync(filePath, 'utf8');
    const diskHash = sha256Text(diskContent);
    if (!entity.pageHash || diskHash === entity.pageHash) {
      return { humanEdited: false, ingestedClaims: 0 };
    }

    // Parse user-written `- predicate: value` or free-form `- fact` bullets inside `## 手工确认` or `## 当前结论`
    let ingested = 0;
    const upperSection = diskContent.split('<!-- timeline -->')[0] ?? diskContent;
    for (const rawLine of upperSection.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('- ') || line.includes('[^c:')) continue;
      const body = line.slice(2).trim();
      if (!body || body.startsWith('**[')) continue;

      const kv = body.match(/^([a-z_]+)\s*[:：]\s*(.+)$/i);
      const predicate = kv?.[1] ? kv[1].toLowerCase() : 'note';
      const value = kv?.[2] ? kv[2].trim() : body;

      const ev = this.store.ingestEvidence({
        sourceKind: 'manual_edit',
        externalId: `manual_${entity.slug}_${sha256Text(body).slice(0, 10)}`,
        authorKind: 'self',
        trustTier: 'user_confirmed',
        content: body,
        occurredAt: nowMs,
        groupIntoEpisode: false,
      });

      const res = this.reconciler.reconcile(
        {
          subjectId: entity.id,
          predicate,
          value,
          authorKind: 'self',
          trustTier: 'user_confirmed',
          confidence: 1.0,
          occurredAt: nowMs,
          citations: [
            {
              kind: 'discourse',
              anchor: {
                sourceKind: 'manual_edit',
                externalId: ev.externalId,
                evidenceId: ev.id,
                speaker: 'self',
                occurredAt: nowMs,
                quote: body,
              },
            },
          ],
        },
        nowMs,
      );
      if (res.action === 'ADD' || res.action === 'SUPERSEDE') {
        ingested += 1;
      }
    }

    return { humanEdited: true, ingestedClaims: ingested };
  }

  /**
   * Renders a single entity page with `quote_verify` enforcement, active facts table, open loops,
   * and append-only historical timeline.
   */
  projectEntityPage(entityId: string, nowMs = Date.now()): { path: string; content: string } | null {
    const entity = this.store.getEntity(entityId);
    if (!entity) return null;

    // First sync any manual human edits on disk so we never clobber user work
    this.syncManualEditsForEntity(entity, nowMs);
    const refreshed = this.store.getEntity(entityId)!;

    const allClaims = this.store.listClaimsForEntity(entityId, { includeHistory: true });
    const activeClaims = allClaims.filter((c) => c.status === 'active' || c.status === 'contested');
    const validIds = new Set(activeClaims.map((c) => c.id));

    // Verify or synthesize Compiled Truth
    let verifiedTruth = '';
    let unverifiedSentences: string[] = [];
    if (refreshed.compiledTruth.trim()) {
      const qv = verifyCompiledTruthCitations(refreshed.compiledTruth, validIds);
      verifiedTruth = qv.verifiedText;
      unverifiedSentences = qv.unverifiedSentences;
    } else if (activeClaims.length > 0) {
      verifiedTruth = activeClaims
        .slice(0, 6)
        .map((c) => {
          const prefix = c.status === 'contested' ? '⚠️ [待裁决] ' : '';
          const qual = c.qualifier ? ` (${c.qualifier})` : '';
          return `${prefix}${c.predicate}${qual}: ${c.value} [^c:${c.id}]`;
        })
        .join('\n');
    }

    const openLoops = this.store.listOpenLoops({
      statuses: ['open', 'fulfilled_proposed'],
      counterpartyId: entity.kind === 'person' ? entity.id : undefined,
    });

    const formatCiteSummary = (c: BrainClaim): string => {
      if (c.citations.length === 0) return '无出处';
      return c.citations
        .map((cite) =>
          cite.kind === 'code'
            ? `\`${cite.anchor.repo}:${cite.anchor.path}:${cite.anchor.startLine}-${cite.anchor.endLine}@${cite.anchor.sha}\``
            : `${cite.anchor.sourceKind}(${cite.anchor.externalId})`,
        )
        .join(', ');
    };

    const lines: string[] = [
      '---',
      `id: ${refreshed.id}`,
      `kind: ${refreshed.kind}`,
      `slug: ${refreshed.slug}`,
      `display_name: ${JSON.stringify(refreshed.displayName)}`,
      `aliases: ${JSON.stringify(refreshed.aliases)}`,
      `page_revision: ${refreshed.pageRevision + 1}`,
      `updated_at: ${formatUtc8Date(nowMs)}`,
      '---',
      '',
      `# ${refreshed.displayName}`,
      '',
      '## 当前结论',
      verifiedTruth || '_暂无已核实结论_',
      '',
    ];

    if (unverifiedSentences.length > 0) {
      lines.push('## 待核实声明 (Unverified — 缺少有效活跃引用，未纳入结论)');
      for (const s of unverifiedSentences) {
        lines.push(`- ${s}`);
      }
      lines.push('');
    }

    lines.push('## 活跃事实槽位 (Active Claims)');
    if (activeClaims.length === 0) {
      lines.push('_暂无活跃事实_');
    } else {
      lines.push('| Claim ID | 谓词 | 槽位限定 | 当前值 | 状态 | 信任级 | 生效时间 | 出处 |');
      lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
      for (const c of activeClaims) {
        lines.push(
          `| \`${c.id}\` | \`${c.predicate}\` | ${c.qualifier || '-'} | ${c.value.replace(/\|/g, '\\|')} | ${c.status} | \`${c.trustTier}\` | ${formatUtc8Date(c.validFrom)} | ${formatCiteSummary(c)} |`,
        );
      }
    }
    lines.push('');

    if (openLoops.length > 0) {
      lines.push('## 未结承诺与待办 (Open Loops)');
      for (const l of openLoops) {
        const badge = l.status === 'fulfilled_proposed' ? '[待确认履约]' : `[${l.kind}]`;
        const due = l.dueAt ? ` · 截止 ${formatUtc8Date(l.dueAt)}` : '';
        lines.push(`- **${badge}** ${l.summary}${due}`);
      }
      lines.push('');
    }

    lines.push('<!-- timeline -->');
    lines.push('## 证据与变更时间线 (Append-Only Timeline)');
    const chronological = [...allClaims].sort((a, b) => a.validFrom - b.validFrom);
    for (const c of chronological) {
      const endTag =
        c.validTo !== null
          ? ` → 失效于 ${formatUtc8Date(c.validTo)}${c.supersededBy ? ` (被 \`${c.supersededBy}\` 取代)` : ''}`
          : '';
      lines.push(
        `- **${formatUtc8Date(c.validFrom)}** | \`${c.predicate}\`: ${c.value}${endTag} — 出处：${formatCiteSummary(c)}`,
      );
    }
    lines.push('');

    const content = lines.join('\n');
    const filePath = this.resolveEntityPagePath(refreshed);
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileSync(filePath, content, 'utf8');

    const newHash = sha256Text(content);
    this.store.updateEntityCompiledTruth(refreshed.id, refreshed.compiledTruth, {
      pageHash: newHash,
      dirty: false,
      nowMs,
    });

    return { path: filePath, content };
  }

  projectAllDirtyEntities(nowMs = Date.now()): number {
    const entities = this.store.listEntities().filter((e) => e.dirty || !e.pageHash);
    let count = 0;
    for (const ent of entities) {
      if (this.projectEntityPage(ent.id, nowMs)) count += 1;
    }
    if (count > 0) {
      this.commitAll(`chore(memory): project ${count} updated entity page(s)`);
    }
    return count;
  }

  commitAll(message: string): boolean {
    this.runIsolatedGit(['add', '-A']);
    const status = this.runIsolatedGit(['status', '--porcelain']);
    if (!status.ok || !status.stdout.trim()) return false;
    return this.runIsolatedGit(['commit', '-m', message]).ok;
  }

  getCurrentGitHead(): string | null {
    const res = this.runIsolatedGit(['rev-parse', 'HEAD']);
    return res.ok && res.stdout ? res.stdout : null;
  }

  getCurrentBranch(): string {
    const res = this.runIsolatedGit(['rev-parse', '--abbrev-ref', 'HEAD']);
    return res.ok && res.stdout ? res.stdout : 'main';
  }

  checkoutDreamBranch(branchName: string): boolean {
    return this.runIsolatedGit(['checkout', '-B', branchName]).ok;
  }

  mergeDreamBranchToMain(branchName: string): boolean {
    const co = this.runIsolatedGit(['checkout', 'main']);
    if (!co.ok) return false;
    const mg = this.runIsolatedGit(['merge', '--no-ff', branchName, '-m', `chore(dream): merge ${branchName}`]);
    return mg.ok;
  }

  abortDreamBranch(mainSha: string | null, branchName: string): void {
    this.runIsolatedGit(['checkout', '-f', 'main']);
    if (mainSha) {
      this.runIsolatedGit(['reset', '--hard', mainSha]);
    }
    this.runIsolatedGit(['clean', '-fd']);
    if (branchName !== 'main') {
      this.runIsolatedGit(['branch', '-D', branchName]);
    }
  }

  resetHardToCommit(sha: string): boolean {
    return this.runIsolatedGit(['reset', '--hard', sha]).ok;
  }
}
