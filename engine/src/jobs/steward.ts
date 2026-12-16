import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  Card,
  CardButton,
  CodexRunnerPort,
  CommandRunner,
  ExecutionOp,
  JobOrigin,
  JobRecord,
  TriggersConfig,
} from '../types.js';
import { expandHomePath, isInsideGitRepo, tryParseStructuredJson } from '../runner/codex.js';

export interface StewardRequest {
  title: string;
  source_url?: string;
  chat_id?: string;
  chat_name?: string;
  description?: string;
  job_id?: string;
  origin?: JobOrigin;
}

export interface StewardPlanOutput {
  summary: string;
  key_risks: string[];
  erd_markdown: string;
  tasks: Array<{
    role: string;
    title: string;
    owner?: string;
    due?: string;
  }>;
  decision_question?: string;
  recommended_decision?: string;
}

export interface StewardJobPorts {
  upsertCard(input: {
    thread_key: string;
    job_id?: string | null;
    type: Card['type'];
    channel: Card['channel'];
    lines: string[];
    buttons: CardButton[];
    links?: Record<string, string>;
    codex_thread?: string | null;
    detail?: Card['detail'];
  }): Promise<Card> | Card;
  createJob(job: JobRecord): void;
  updateJob(id: string, patch: Partial<JobRecord>): void;
}

export interface StewardJobOptions {
  triggers: TriggersConfig;
  codex: CodexRunnerPort;
  cmd: CommandRunner;
  ports: StewardJobPorts;
  vendorDir: string;
  ctxDir: string;
  cwd?: string;
  now?: () => number;
}

/**
 * E2E R&D Steward Macro (`Q8` — inspired by `70866c01` `gather_facts.py` + `dispatch.mjs`):
 * Aggregates Meego / Feishu PRD / chat facts automatically in the background, drafts a concise
 * technical breakdown & cross-role action plan, runs `dispatch.mjs --preview` when a task plan
 * applies, and surfaces a single `<=5`-line Sentinel Decision Card.
 */
export class StewardJobRunner {
  private readonly triggers: TriggersConfig;
  private readonly codex: CodexRunnerPort;
  private readonly cmd: CommandRunner;
  private readonly ports: StewardJobPorts;
  private readonly vendorDir: string;
  private readonly ctxDir: string;
  private readonly cwd: string;
  private readonly now: () => number;

  constructor(opts: StewardJobOptions) {
    this.triggers = opts.triggers;
    this.codex = opts.codex;
    this.cmd = opts.cmd;
    this.ports = opts.ports;
    this.vendorDir = opts.vendorDir;
    this.ctxDir = expandHomePath(opts.ctxDir);
    this.cwd = opts.cwd ?? process.cwd();
    this.now = opts.now ?? (() => Date.now());
  }

  async run(req: StewardRequest): Promise<{ job_id: string; thread_key: string; card: Card }> {
    const ts = this.now();
    const jobId = req.job_id ?? `job_steward_${ts}_${randomUUID().slice(0, 6)}`;
    const threadKey = `steward:${jobId}`;
    const jobCtxDir = join(this.ctxDir, 'steward', jobId);
    mkdirSync(jobCtxDir, { recursive: true });

    this.ports.createJob({
      id: jobId,
      scenario: 's6_steward',
      fp: null,
      thread_key: threadKey,
      service: null,
      worktree: null,
      state: 'running',
      round: 1,
      codex_thread: null,
      heartbeat_at: ts,
      result: {
        title: req.title,
        display_title: `需求管家：${req.title.slice(0, 24)}`,
        source_url: req.source_url ?? null,
        ...(req.origin ? { origin: req.origin } : {}),
      },
      created_at: ts,
    });

    try {
      const gatheredFacts = await this.gatherFacts(req, jobCtxDir);
      const prompt = [
        '你是 E2E 研发需求管家（R&D Steward）。请基于下面已自动聚合的需求/文档/群上下文，提炼一份高信噪比技术推进方案，并只输出合法 JSON（不要 Markdown 代码块之外的多余解释）：',
        '{',
        '  "summary": "一句话核心目标与改动边界（<=40字）",',
        '  "key_risks": ["关键技术风险或跨端阻塞点1", "风险2"],',
        '  "erd_markdown": "完整 Markdown 技术拆解与接口/端侧对齐清单",',
        '  "tasks": [{"role": "BE|FE|Client|QA", "title": "具体可执行子任务", "due": "YYYY-MM-DD"}],',
        '  "decision_question": "若存在关键架构/排期分叉需本人拍板则填写，无则留空字符串",',
        '  "recommended_decision": "推荐拍板结论（无分叉则留空）"',
        '}',
        '',
        `## 需求标题: ${req.title}`,
        req.source_url ? `## 来源链接: ${req.source_url}` : '',
        req.description ? `## 补充说明: ${req.description}` : '',
        '',
        '## 自动聚合的上下文事实',
        gatheredFacts || '(无外部链接上下文，请基于标题与说明拆解)',
      ]
        .filter(Boolean)
        .join('\n');

      const execRes = await this.codex.exec<StewardPlanOutput>({
        cwd: this.cwd,
        sandbox: 'read-only',
        prompt,
        skipGitRepoCheck: !isInsideGitRepo(this.cwd),
      });

      const plan: StewardPlanOutput =
        execRes.output ??
        tryParseStructuredJson<StewardPlanOutput>(execRes.rawText) ?? {
          summary: req.title.slice(0, 40),
          key_risks: [],
          erd_markdown: execRes.rawText || `# ${req.title}\n\n${gatheredFacts}`,
          tasks: [{ role: 'RD', title: `推进需求：${req.title}` }],
        };

      const erdFile = join(jobCtxDir, 'erd.md');
      writeFileSync(erdFile, plan.erd_markdown || `# ${req.title}\n`, 'utf8');

      // Build task-ops preview plan file (pinned SHA for `task.dispatch` or batch `todo.create`)
      const planPayload = {
        title: req.title,
        source_url: req.source_url ?? null,
        summary: plan.summary,
        tasks: plan.tasks ?? [],
      };
      const planFile = join(jobCtxDir, 'steward-plan.json');
      const planJson = JSON.stringify(planPayload, null, 2);
      writeFileSync(planFile, planJson, 'utf8');
      const planSha = createHash('sha256').update(planJson, 'utf8').digest('hex');

      const todoOps: ExecutionOp[] = (plan.tasks ?? []).slice(0, 5).map((t) => ({
        op: 'todo.create',
        grant_kind: 'todo.create',
        target: 'self',
        params: {
          title: `[${t.role || 'RD'}] ${t.title}`,
          ...(t.due ? { due: t.due } : {}),
        },
      }));

      const buttons: CardButton[] = [];
      if (todoOps.length > 0) {
        buttons.push({
          id: 'approve_tasks',
          label: `创建 ${todoOps.length} 项跟进待办`,
          primary: true,
          ops: todoOps,
        });
      }
      if (req.chat_id) {
        const syncText = [
          `【需求对齐·${req.title}】`,
          `结论：${plan.summary}`,
          ...(plan.tasks ?? []).slice(0, 4).map((t, i) => `${i + 1}. [${t.role}] ${t.title}`),
        ].join('\n');
        buttons.push({
          id: 'sync_chat',
          label: '同步到需求群',
          ops: [
            {
              op: 'feishu.send',
              target: req.chat_id,
              params: { chat_id: req.chat_id, text: syncText },
            },
          ],
        });
      }
      buttons.push({ id: 'dismiss', label: '仅存档', action: 'dismiss' });

      const riskLine =
        plan.key_risks && plan.key_risks.length > 0
          ? `风险/卡点：${plan.key_risks.slice(0, 2).join('；').slice(0, 68)}`
          : `拆解任务：共 ${(plan.tasks ?? []).length} 项（详情已生成方案草稿）`;

      const card = await this.ports.upsertCard({
        thread_key: threadKey,
        job_id: jobId,
        type: plan.decision_question ? 'choose' : 'ready',
        channel: 'decide',
        lines: [
          `【E2E 管家·${req.title.slice(0, 18)}】方案与拆解就绪`,
          `结论：${(plan.summary || req.title).slice(0, 64)}`,
          riskLine,
          plan.decision_question
            ? `待拍板：${plan.decision_question.slice(0, 42)}（推荐：${(plan.recommended_decision ?? '').slice(0, 20)}）`
            : `子任务：${(plan.tasks ?? []).map((t) => `${t.role}:${t.title.slice(0, 12)}`).slice(0, 3).join(' / ') || '无'}`,
          '因为：你在对话中交办 E2E 需求推进，已完成事实聚合与方案起草',
        ].slice(0, 5),
        buttons: buttons.slice(0, 3),
        ...(req.source_url ? { links: { source: req.source_url } } : {}),
        codex_thread: execRes.threadId,
        detail: {
          scenario: 's6_steward',
          meego_url: req.source_url,
          chat_id: req.chat_id,
          spec_markdown: plan.erd_markdown,
          evidence: plan.key_risks ?? [],
          dispatch_plan_file: planFile,
          dispatch_plan_sha: planSha,
        },
      });

      this.ports.updateJob(jobId, {
        state: 'awaiting_decision',
        codex_thread: execRes.threadId,
        heartbeat_at: this.now(),
        result: {
          title: req.title,
          display_title: `需求管家：${req.title.slice(0, 24)}`,
          summary: plan.summary,
          erd_file: erdFile,
          task_count: (plan.tasks ?? []).length,
          ...(req.origin ? { origin: req.origin } : {}),
        },
      });

      return { job_id: jobId, thread_key: threadKey, card };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const card = await this.ports.upsertCard({
        thread_key: threadKey,
        job_id: jobId,
        type: 'report',
        channel: 'decide',
        lines: [
          `【E2E 管家·${req.title.slice(0, 18)}】事实聚合受阻`,
          `原因：${msg.slice(0, 72)}`,
          '因为：拉取需求上下文或方案生成异常，未执行任何外部变更',
        ],
        buttons: [{ id: 'dismiss', label: '知道了', action: 'dismiss' }],
        detail: { scenario: 's6_steward', meego_url: req.source_url },
      });
      this.ports.updateJob(jobId, {
        state: 'reported',
        heartbeat_at: this.now(),
        result: {
          title: req.title,
          display_title: `需求管家：${req.title.slice(0, 24)}`,
          error: msg,
          ...(req.origin ? { origin: req.origin } : {}),
        },
      });
      return { job_id: jobId, thread_key: threadKey, card };
    }
  }

  private async gatherFacts(req: StewardRequest, outDir: string): Promise<string> {
    const blocks: string[] = [];
    const url = req.source_url?.trim() ?? '';

    // 1. Meego URL -> invoke vendored `fetch_meego_context.py` / `gather_facts.py`
    if (url && /meego\.feishu\.cn/i.test(url)) {
      const fetchScript = join(this.vendorDir, 'meego', 'fetch_meego_context.py');
      if (existsSync(fetchScript)) {
        const res = await this.cmd.run('python3', [fetchScript, '--url', url], {
          timeoutMs: 20_000,
          env: {
            ...(this.triggers.meego.user_key ? { MEEGO_USER_KEY: this.triggers.meego.user_key } : {}),
            ...(this.triggers.meego.requester_email
              ? { MEEGO_REQUESTER_EMAIL: this.triggers.meego.requester_email }
              : {}),
          },
        });
        if (res.code === 0 && res.stdout.trim()) {
          blocks.push(`### Meego WorkItem Context\n${res.stdout.trim().slice(0, 4_000)}`);
        }
      }
      const gatherScript = join(this.vendorDir, 'meego', 'gather_facts.py');
      if (existsSync(gatherScript) && blocks.length === 0) {
        const outJson = join(outDir, 'facts.json');
        const res = await this.cmd.run('python3', [gatherScript, '--url', url, '--output', outJson], {
          timeoutMs: 25_000,
        });
        if (res.code === 0 && res.stdout.trim()) {
          blocks.push(`### Gathered Meego Facts\n${res.stdout.trim().slice(0, 4_000)}`);
        }
      }
    }

    // 2. Feishu Doc / Wiki URL -> `lark-cli docs +fetch --api-version v2 --doc <url> --doc-format markdown`
    if (url && /\/(?:docx|wiki)\//i.test(url)) {
      const args = [
        'docs',
        '+fetch',
        '--api-version',
        'v2',
        '--doc',
        url,
        '--doc-format',
        'markdown',
      ];
      if (this.triggers.feishu.app_profile) {
        args.push('--profile', this.triggers.feishu.app_profile);
      }
      const res = await this.cmd.run('lark-cli', args, { timeoutMs: 20_000 });
      if (res.code === 0 && res.stdout.trim()) {
        blocks.push(`### Feishu PRD / Tech Doc\n${res.stdout.trim().slice(0, 5_000)}`);
      }
    }

    // 3. Linked Feishu group chat history (`req.chat_id`)
    if (req.chat_id) {
      const args = ['im', '+chat-messages-list', '--chat-id', req.chat_id, '--as', 'user', '--json'];
      if (this.triggers.feishu.app_profile) {
        args.push('--profile', this.triggers.feishu.app_profile);
      }
      const res = await this.cmd.run('lark-cli', args, { timeoutMs: 15_000 });
      if (res.code === 0 && res.stdout.trim()) {
        blocks.push(`### Recent Group Discussion (${req.chat_id})\n${res.stdout.trim().slice(0, 3_000)}`);
      }
    }

    return blocks.join('\n\n');
  }
}
