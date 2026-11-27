import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  Card,
  CardButton,
  CardChannel,
  CardDetail,
  CardType,
  CodexRunnerPort,
  CommandRunner,
  GrillQuestion,
  JobRecord,
  ReposConfig,
  ServiceConfig,
  TriggersConfig,
  WorktreePort,
} from '../types.js';
import { expandHomePath } from '../runner/codex.js';
import { FixJobRunner, type DiagnoseOutput } from './fix.js';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
function resolveEngineRoot(dir: string): string {
  for (const rel of ['..', join('..', '..'), join('..', '..', '..')]) {
    const candidate = join(dir, rel);
    if (existsSync(join(candidate, 'prompts')) && existsSync(join(candidate, 'schemas'))) {
      return candidate;
    }
  }
  return join(dir, '..', '..');
}
const ENGINE_ROOT = resolveEngineRoot(MODULE_DIR);

export interface GrillRoundOutput {
  done: boolean;
  summary: string;
  questions: GrillQuestion[];
}

export interface SpecTicket {
  id: string;
  title: string;
  description: string;
  seam: string;
  service_id: string;
}

export interface SpecPackageOutput {
  title: string;
  summary: string;
  spec_markdown: string;
  seams: string[];
  tickets: SpecTicket[];
  needs_team_dispatch: boolean;
  dispatch_reason: string;
}

export interface SpecCardUpsertInput {
  thread_key: string;
  job_id?: string | null;
  type: CardType;
  channel: CardChannel;
  lines: string[];
  buttons: CardButton[];
  links?: Record<string, string>;
  codex_thread?: string | null;
  detail?: CardDetail;
}

export interface SpecJobPorts {
  upsertCard(input: SpecCardUpsertInput): Card;
  createJob?(job: JobRecord): void;
  updateJob?(id: string, patch: Partial<JobRecord>): void;
  routeService(criteria: {
    socRule?: string;
    alertService?: string;
    meegoModule?: string;
    text?: string;
  }): ServiceConfig | null;
  listServices(): ServiceConfig[];
  gatherFacts?(meegoUrl: string): Promise<string>;
  previewTeamDispatch?(spec: SpecPackageOutput): Promise<{ summary: string; payload: Record<string, unknown> } | null>;
}

export interface SpecJobOptions {
  repos: ReposConfig;
  triggers: TriggersConfig;
  codex: CodexRunnerPort;
  worktree: WorktreePort;
  cmd: CommandRunner;
  ports: SpecJobPorts;
  fixRunner?: FixJobRunner;
  vendorDir?: string;
  promptsDir?: string;
  schemasDir?: string;
  ctxDir?: string;
  now?: () => number;
}

export interface SpecSessionState {
  jobId: string;
  threadKey: string;
  title: string;
  description: string;
  sourceUrl?: string;
  serviceId?: string;
  factsContext: string;
  round: number;
  codexThread: string | null;
  lastQuestions: GrillQuestion[];
  spec?: SpecPackageOutput;
}

function truncate(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 32) || 'spec';
}

export class SpecJobRunner {
  private readonly repos: ReposConfig;
  private readonly triggers: TriggersConfig;
  private readonly codex: CodexRunnerPort;
  private readonly worktree: WorktreePort;
  private readonly cmd: CommandRunner;
  private readonly ports: SpecJobPorts;
  private readonly fixRunner: FixJobRunner;
  private readonly vendorDir: string;
  private readonly promptsDir: string;
  private readonly schemasDir: string;
  private readonly ctxDir: string;
  private readonly now: () => number;

  private readonly sessions = new Map<string, SpecSessionState>();

  constructor(opts: SpecJobOptions) {
    this.repos = opts.repos;
    this.triggers = opts.triggers;
    this.codex = opts.codex;
    this.worktree = opts.worktree;
    this.cmd = opts.cmd;
    this.ports = opts.ports;
    this.vendorDir = opts.vendorDir ?? join(process.cwd(), 'vendor', 'aiu');
    this.promptsDir = opts.promptsDir ?? join(ENGINE_ROOT, 'prompts');
    this.schemasDir = opts.schemasDir ?? join(ENGINE_ROOT, 'schemas');
    this.ctxDir = expandHomePath(opts.ctxDir ?? '~/.aiu-spy/ctx');
    this.now = opts.now ?? (() => Date.now());

    this.fixRunner =
      opts.fixRunner ??
      new FixJobRunner({
        repos: opts.repos,
        triggers: opts.triggers,
        codex: opts.codex,
        worktree: opts.worktree,
        cmd: opts.cmd,
        ports: {
          upsertCard: (c) => opts.ports.upsertCard(c),
          createJob: opts.ports.createJob,
          updateJob: opts.ports.updateJob,
          routeService: (q) => opts.ports.routeService(q),
          listServices: () => opts.ports.listServices(),
        },
        vendorDir: this.vendorDir,
        promptsDir: this.promptsDir,
        schemasDir: this.schemasDir,
        now: this.now,
      });
  }

  getSession(jobId: string): SpecSessionState | null {
    return this.sessions.get(jobId) ?? null;
  }

  private readPrompt(name: string, fallback: string): string {
    const p = join(this.promptsDir, name);
    return existsSync(p) ? readFileSync(p, 'utf8') : fallback;
  }

  private schemaPath(name: string): string | undefined {
    const p = join(this.schemasDir, name);
    return existsSync(p) ? p : undefined;
  }

  private resolveWorkingDir(serviceId?: string, text?: string): string {
    const svc =
      (serviceId ? this.ports.listServices().find((s) => s.id === serviceId) : null) ??
      this.ports.routeService({ text });
    if (svc) {
      const p = expandHomePath(svc.repo);
      if (existsSync(p)) return p;
    }
    return existsSync(this.ctxDir) ? this.ctxDir : process.cwd();
  }

  private async preloadFacts(sourceUrl?: string): Promise<string> {
    if (!sourceUrl) return '';
    if (this.ports.gatherFacts) {
      return this.ports.gatherFacts(sourceUrl);
    }
    if (!/meego\.feishu\.cn/i.test(sourceUrl)) return '';

    const script = join(this.vendorDir, 'meego', 'gather_facts.py');
    if (!existsSync(script)) return '';
    const res = await this.cmd
      .run('python3', [script, '--url', sourceUrl], { timeoutMs: 30_000 })
      .catch(() => null);
    if (!res || res.code !== 0) return '';
    return res.stdout.slice(0, 8_000);
  }

  /**
   * Step 0 -> Step ①: Start S5 Spec-to-Ship pipeline.
   * Preloads Meego facts if URL provided, runs headless `grill-with-docs` Round 1,
   * surfaces Tap #1 card `"Grill 第 1 轮 · k 题待答"` (or moves straight to `to-spec` if done).
   */
  async start(input: {
    title: string;
    source_url?: string;
    description?: string;
    service_id?: string;
  }): Promise<{ job_id: string; thread_key: string; card: Card }> {
    const nowMs = this.now();
    const jobId = `s5_${sanitizeId(input.title)}_${nowMs}`;
    const threadKey = `spec:${jobId}`;

    this.ports.createJob?.({
      id: jobId,
      scenario: 's5_spec',
      fp: null,
      thread_key: threadKey,
      service: input.service_id ?? null,
      worktree: null,
      state: 'running',
      round: 1,
      codex_thread: null,
      heartbeat_at: nowMs,
      result: null,
      created_at: nowMs,
    });

    const factsContext = await this.preloadFacts(input.source_url);
    const session: SpecSessionState = {
      jobId,
      threadKey,
      title: input.title,
      description: input.description ?? '',
      sourceUrl: input.source_url,
      serviceId: input.service_id,
      factsContext,
      round: 1,
      codexThread: null,
      lastQuestions: [],
    };
    this.sessions.set(jobId, session);

    const cwd = this.resolveWorkingDir(input.service_id, `${input.title} ${input.description ?? ''}`);
    const prompt = [
      this.readPrompt('grill-round.md', 'Run headless grill-with-docs round.'),
      '',
      `## Requirement Title: ${input.title}`,
      input.source_url ? `Source URL: ${input.source_url}` : '',
      input.description ? `Description:\n${input.description}` : '',
      factsContext ? `\n## Preloaded Facts (gather_facts)\n${factsContext}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const grillRes = await this.codex.exec<GrillRoundOutput>({
      cwd,
      sandbox: 'read-only',
      prompt,
      skills: ['grill-with-docs'],
      outputSchemaPath: this.schemaPath('grill-round.json'),
      model: this.triggers.codex?.model,
    });

    session.codexThread = grillRes.threadId;

    if (grillRes.ok && grillRes.output && !grillRes.output.done && grillRes.output.questions.length > 0) {
      session.lastQuestions = grillRes.output.questions;
      const card = this.surfaceGrillCard(session, grillRes.output);
      this.ports.updateJob?.(jobId, {
        state: 'awaiting_decision',
        codex_thread: session.codexThread,
        heartbeat_at: this.now(),
      });
      return { job_id: jobId, thread_key: threadKey, card };
    }

    // Already clear -> advance directly to Step ② `to-spec`
    const specCard = await this.generateSpec(session);
    return { job_id: jobId, thread_key: threadKey, card: specCard };
  }

  /**
   * Tap #1 continuation: receives user's answers (or `acceptAll: true`),
   * resumes headless `grill-with-docs`, and either surfaces the next Grill round
   * or generates the Spec + Tickets card (Tap #2: `[批准 spec][改]`).
   */
  async onAnswers(
    jobId: string,
    opts: { acceptAll?: boolean; answers?: Record<string, string> } = {},
  ): Promise<{ stage: 'grill' | 'spec'; card: Card; dispatchCard?: Card }> {
    const session = this.sessions.get(jobId);
    if (!session) {
      throw new Error(`Spec session not found: ${jobId}`);
    }

    const resolvedAnswers = session.lastQuestions.map((q) => {
      const override = opts.answers?.[q.id];
      const chosen = !opts.acceptAll && override && override.trim() ? override.trim() : q.recommended;
      return { id: q.id, q: q.q, answer: chosen };
    });

    const cwd = this.resolveWorkingDir(session.serviceId, `${session.title} ${session.description}`);
    const prompt = [
      this.readPrompt('grill-round.md', 'Continue grill-with-docs with user answers.'),
      '',
      `## Answers for Grill Round ${session.round}`,
      ...resolvedAnswers.map((a) => `- [${a.id}] ${a.q} => ${a.answer}`),
    ].join('\n');

    session.round++;
    const nextRes = session.codexThread
      ? await this.codex.resume<GrillRoundOutput>({
          threadId: session.codexThread,
          cwd,
          prompt,
          skills: ['grill-with-docs'],
          outputSchemaPath: this.schemaPath('grill-round.json'),
          model: this.triggers.codex?.model,
        })
      : await this.codex.exec<GrillRoundOutput>({
          cwd,
          sandbox: 'read-only',
          prompt,
          skills: ['grill-with-docs'],
          outputSchemaPath: this.schemaPath('grill-round.json'),
          model: this.triggers.codex?.model,
        });

    session.codexThread = nextRes.threadId ?? session.codexThread;

    if (nextRes.ok && nextRes.output && !nextRes.output.done && nextRes.output.questions.length > 0) {
      session.lastQuestions = nextRes.output.questions;
      const card = this.surfaceGrillCard(session, nextRes.output);
      this.ports.updateJob?.(jobId, {
        round: session.round,
        state: 'awaiting_decision',
        codex_thread: session.codexThread,
        heartbeat_at: this.now(),
      });
      return { stage: 'grill', card };
    }

    const { specCard, dispatchCard } = await this.generateSpecWithOptionalDispatch(session);
    return { stage: 'spec', card: specCard, dispatchCard };
  }

  private surfaceGrillCard(session: SpecSessionState, grill: GrillRoundOutput): Card {
    const k = grill.questions.length;
    const preview = grill.questions
      .slice(0, 2)
      .map((q) => `${q.q}（推荐：${q.recommended}）`)
      .join('；');

    return this.ports.upsertCard({
      thread_key: session.threadKey,
      job_id: session.jobId,
      type: 'choose',
      channel: 'decide',
      lines: [
        `【需求·${truncate(session.title, 12)}】Grill 第 ${session.round} 轮 · ${k} 题待答`,
        `证据：${truncate(grill.summary || '已完成代码与文档前置核查', 64)}`,
        `已做：仅保留需拍板的 ${k} 个决策项（默认均为推荐选项）`,
        `预览：${truncate(preview, 64)}`,
        '因为：S5 需求澄清，点一次即可全部采纳推荐项',
      ],
      buttons: [
        {
          id: 'accept_all',
          label: '全部接受推荐',
          primary: true,
          ops: [{ op: 'job.choose', params: { job_id: session.jobId, choice: 'accept_all' } }],
        },
        { id: 'edit_answers', label: '逐题改', action: 'open_detail' },
        { id: 'terminal', label: '在终端接手', action: 'handoff_terminal' },
      ],
      links: { detail: `/cards/${encodeURIComponent(session.threadKey)}` },
      codex_thread: session.codexThread,
      detail: {
        scenario: 's5_spec',
        grill_round: session.round,
        questions: grill.questions,
        service_id: session.serviceId,
        meego_url: session.sourceUrl,
      },
    });
  }

  private async generateSpec(session: SpecSessionState): Promise<Card> {
    const { specCard } = await this.generateSpecWithOptionalDispatch(session);
    return specCard;
  }

  private async generateSpecWithOptionalDispatch(
    session: SpecSessionState,
  ): Promise<{ specCard: Card; dispatchCard?: Card }> {
    const cwd = this.resolveWorkingDir(session.serviceId, `${session.title} ${session.description}`);
    const prompt = [
      'Produce the finalized technical specification with explicit test seams and scoped implementation tickets.',
      `Requirement: ${session.title}`,
      session.description ? `Description:\n${session.description}` : '',
      'Follow the inlined `to-spec` and `to-tickets` skills and return JSON matching spec.json.',
    ]
      .filter(Boolean)
      .join('\n');

    const skills = ['to-spec', 'to-tickets'];
    const specRes = session.codexThread
      ? await this.codex.resume<SpecPackageOutput>({
          threadId: session.codexThread,
          cwd,
          prompt,
          skills,
          outputSchemaPath: this.schemaPath('spec.json'),
          model: this.triggers.codex?.model,
        })
      : await this.codex.exec<SpecPackageOutput>({
          cwd,
          sandbox: 'read-only',
          prompt,
          skills,
          outputSchemaPath: this.schemaPath('spec.json'),
          model: this.triggers.codex?.model,
        });

    session.codexThread = specRes.threadId ?? session.codexThread;

    const spec: SpecPackageOutput = specRes.output ?? {
      title: session.title,
      summary: truncate(`已完成 ${session.title} 规格设计`, 24),
      spec_markdown: `# ${session.title}\n\n${session.description}`,
      seams: ['core integration seam'],
      tickets: [
        {
          id: 't1',
          title: session.title,
          description: session.description || session.title,
          seam: 'core integration seam',
          service_id: session.serviceId ?? '',
        },
      ],
      needs_team_dispatch: false,
      dispatch_reason: '',
    };

    session.spec = spec;

    const specCard = this.ports.upsertCard({
      thread_key: session.threadKey,
      job_id: session.jobId,
      type: 'choose',
      channel: 'decide',
      lines: [
        `【Spec·${truncate(spec.title, 14)}】${truncate(spec.summary, 20)}`,
        `证据：已定义 ${spec.seams.length} 个测试 seam，拆分为 ${spec.tickets.length} 个 ticket`,
        `已做：完成 Grill 澄清并生成可执行 Spec（批准后无人值守实现）`,
        `Seam：${truncate(spec.seams.join(' / '), 64)}`,
        '因为：S5 触点② · 批准后自动走 TDD + 双轴 Review 并出 PR 卡',
      ],
      buttons: [
        {
          id: 'approve_spec',
          label: '批准 spec',
          primary: true,
          ops: [{ op: 'job.choose', params: { job_id: session.jobId, choice: 'approve_spec' } }],
        },
        { id: 'edit_spec', label: '改', action: 'open_detail' },
        { id: 'terminal', label: '在终端接手', action: 'handoff_terminal' },
      ],
      links: { detail: `/cards/${encodeURIComponent(session.threadKey)}` },
      codex_thread: session.codexThread,
      detail: {
        scenario: 's5_spec',
        spec_markdown: spec.spec_markdown,
        seam: spec.seams.join(', '),
        service_id: session.serviceId,
        meego_url: session.sourceUrl,
      },
    });

    this.ports.updateJob?.(session.jobId, {
      state: 'awaiting_decision',
      codex_thread: session.codexThread,
      heartbeat_at: this.now(),
      result: { spec },
    });

    // Optional team AIU delegation card via `dispatch.mjs --preview`
    let dispatchCard: Card | undefined;
    if (spec.needs_team_dispatch) {
      const preview = await this.buildDispatchPreview(spec);
      if (preview) {
        dispatchCard = this.ports.upsertCard({
          thread_key: `${session.threadKey}:dispatch`,
          job_id: session.jobId,
          type: 'ready',
          channel: 'decide',
          lines: [
            `【AIU 委派·${truncate(spec.title, 14)}】建议委派团队协同`,
            `证据：${truncate(spec.dispatch_reason || preview.summary, 68)}`,
            '已做：已执行 dispatch.mjs --preview 校验委派清单',
            `因为：跨端/团队协作任务，点击后执行 --apply`,
          ],
          buttons: [
            {
              id: 'apply_dispatch',
              label: '确认委派 (--apply)',
              primary: true,
              ops: [{ op: 'aiu.dispatch', params: preview.payload }],
            },
            { id: 'dismiss', label: '仅自己做', action: 'dismiss' },
          ],
          detail: { scenario: 's5_spec', evidence: [preview.summary] },
        });
      }
    }

    return { specCard, dispatchCard };
  }

  private async buildDispatchPreview(
    spec: SpecPackageOutput,
  ): Promise<{ summary: string; payload: Record<string, unknown> } | null> {
    if (this.ports.previewTeamDispatch) {
      return this.ports.previewTeamDispatch(spec);
    }
    const script = join(
      this.vendorDir,
      'task-ops',
      'skills',
      'aiu-task-operations',
      'scripts',
      'dispatch.mjs',
    );
    if (!existsSync(script)) return null;
    const res = await this.cmd.run('node', [script, '--preview'], { timeoutMs: 20_000 }).catch(() => null);
    if (!res || res.code !== 0) return null;
    return {
      summary: res.stdout.trim().slice(0, 120) || 'dispatch preview ready',
      payload: { preview_output: res.stdout.trim() },
    };
  }

  /**
   * Tap #2 -> Tap #3: executes approved spec tickets using `implement-spec` + TDD Repair Blueprint (Steps 2–5),
   * surfacing the final `✅ Ready` PR card (`[提 PR][看 diff][丢弃]`).
   */
  async onSpecApproved(
    jobId: string,
    opts: { specMarkdownOverride?: string } = {},
  ): Promise<{ ok: boolean; card: Card; worktreePath?: string }> {
    const session = this.sessions.get(jobId);
    if (!session || !session.spec) {
      throw new Error(`Approved spec not found for job: ${jobId}`);
    }

    const spec = session.spec;
    const effectiveMarkdown = opts.specMarkdownOverride?.trim() || spec.spec_markdown;
    const tickets: SpecTicket[] =
      spec.tickets.length > 0
        ? spec.tickets
        : [
            {
              id: 't1',
              title: spec.title,
              description: effectiveMarkdown,
              seam: spec.seams[0] ?? 'primary seam',
              service_id: session.serviceId ?? '',
            },
          ];

    this.ports.updateJob?.(jobId, { state: 'running', heartbeat_at: this.now() });

    const baseBranch = this.repos.defaults.base_branch || 'main';
    const worktreeRoot = expandHomePath(this.repos.defaults.worktree_root);
    const completedSummaries: string[] = [];
    let lastWorktreePath: string | undefined;
    let lastBranchName = '';
    let lastService: ServiceConfig | null = null;
    let lastDiffStat: { files: number; insertions: number; deletions: number; changedFiles: string[]; diff: string } | undefined;
    let lastPr: { title: string; summary: string; body: string; meego_comment: string } | undefined;
    let lastJudgments: string[] = [];
    let lastThread = session.codexThread;

    for (const ticket of tickets) {
      const service =
        (ticket.service_id ? this.ports.listServices().find((s) => s.id === ticket.service_id) : null) ??
        (session.serviceId ? this.ports.listServices().find((s) => s.id === session.serviceId) : null) ??
        this.ports.routeService({ text: `${ticket.title} ${ticket.description} ${spec.title}` }) ??
        this.ports.listServices()[0] ??
        null;

      if (!service) {
        const failCard = this.ports.upsertCard({
          thread_key: session.threadKey,
          job_id: jobId,
          type: 'report',
          channel: 'decide',
          lines: [
            `🧾 【Spec·${truncate(spec.title, 14)}】未找到可实现的仓库`,
            `证据：ticket ${ticket.id} 未匹配到任何服务配置`,
            '已做：停止实现阶段，保留 spec',
            '最小诉求：请在 repos.yaml 中配置对应服务',
            '因为：S5 实现阶段需要目标仓库',
          ],
          buttons: [{ id: 'close', label: '关闭', primary: true, action: 'dismiss' }],
          detail: { scenario: 's5_spec', spec_markdown: effectiveMarkdown },
        });
        this.ports.updateJob?.(jobId, { state: 'reported', heartbeat_at: this.now() });
        return { ok: false, card: failCard };
      }

      const repoPath = expandHomePath(service.repo);
      const wtPath = join(worktreeRoot, `${jobId}-${sanitizeId(ticket.id)}`);
      const branch = `spy/spec-${sanitizeId(ticket.id)}-${this.now() % 10000}`;

      await this.worktree.fetch(repoPath);
      await this.worktree.create(repoPath, wtPath, baseBranch, branch);

      const syntheticDiag: DiagnoseOutput = {
        reproducible: true,
        summary: truncate(ticket.title, 24),
        root_cause: ticket.description,
        hypotheses: [ticket.description],
        evidence: [`Approved Spec: ${spec.title}`, `Ticket: ${ticket.id}`],
        seam: ticket.seam || spec.seams[0] || 'spec seam',
        test_plan: `Write failing acceptance/unit test covering ${ticket.title} at seam ${ticket.seam}`,
        recommended_mitigation: 'none',
        suspect_commit: '',
        minimal_ask: '',
        ambiguity_kind: 'none',
        ambiguity_question: '',
        design_options: [],
      };

      const bp = await this.fixRunner.runTddRepairSteps({
        jobId,
        scenario: 's5_spec',
        threadKey: session.threadKey,
        service,
        worktreePath: wtPath,
        branchName: branch,
        baseBranch,
        specContext: `# Approved Spec\n${effectiveMarkdown}\n\n## Current Ticket (${ticket.id})\n${ticket.title}\n${ticket.description}`,
        diagnose: syntheticDiag,
        initialCodexThread: lastThread,
        extraSkills: ['implement-spec'],
      });

      lastThread = bp.codexThread ?? lastThread;

      if (!bp.ok || !bp.pr || !bp.diffStat) {
        const failCard = this.ports.upsertCard({
          thread_key: session.threadKey,
          job_id: jobId,
          type: 'report',
          channel: 'decide',
          lines: [
            `🧾 【Spec·${truncate(spec.title, 14)}】${ticket.id} 未能在 2 轮内通过`,
            `证据：${truncate(bp.failureReason ?? '实现失败', 68)}`,
            `已做：已完成 ${completedSummaries.length}/${tickets.length} 个 ticket，保留 worktree`,
            '最小诉求：接手 worktree 排查剩余问题',
            '因为：S5 实现阶段触及 2 轮门禁上限',
          ],
          buttons: [
            { id: 'handoff', label: '在终端接手', primary: true, action: 'handoff_terminal' },
            { id: 'close', label: '关闭', action: 'dismiss' },
          ],
          codex_thread: lastThread,
          detail: {
            scenario: 's5_spec',
            worktree_path: wtPath,
            spec_markdown: effectiveMarkdown,
            evidence: [bp.failureReason ?? 'failed'],
          },
        });
        this.ports.updateJob?.(jobId, { state: 'reported', worktree: wtPath, heartbeat_at: this.now() });
        return { ok: false, card: failCard, worktreePath: wtPath };
      }

      completedSummaries.push(`${ticket.id}:${ticket.title}`);
      lastWorktreePath = wtPath;
      lastBranchName = branch;
      lastService = service;
      lastDiffStat = bp.diffStat;
      lastPr = bp.pr;
      lastJudgments = [...lastJudgments, ...bp.reviewJudgments];
    }

    // Tap #3: Final `✅ Ready` PR card
    const bodyFile = join(lastWorktreePath!, '.spy-pr-body.md');
    writeFileSync(bodyFile, lastPr!.body, 'utf8');

    const prCard = this.ports.upsertCard({
      thread_key: session.threadKey,
      job_id: jobId,
      type: 'ready',
      channel: 'decide',
      lines: [
        `【Spec·${truncate(spec.title, 14)}】${truncate(lastPr!.summary, 20)}`,
        `证据：${tickets.length} 个 ticket 红→绿 · 双轴 Review 0 硬伤`,
        `已做：implement-spec + TDD + Review + PR 正文就绪`,
        `diff：${lastDiffStat!.files} 文件 +${lastDiffStat!.insertions}/-${lastDiffStat!.deletions}`,
        '因为：S5 触点③ · 点击即可推分支建 Draft PR',
      ],
      buttons: [
        {
          id: 'pr',
          label: '提 PR',
          primary: true,
          ops: [
            {
              op: 'git.draft_pr',
              grant_kind: 'git.draft_pr',
              target: lastService!.id,
              params: {
                service_id: lastService!.id,
                worktree_path: lastWorktreePath!,
                branch: lastBranchName,
                title: lastPr!.title,
                body: lastPr!.body,
                body_file: bodyFile,
              },
            },
          ],
        },
        { id: 'diff', label: '看 diff', action: 'open_detail' },
        { id: 'drop', label: '丢弃', action: 'dismiss' },
      ],
      links: { diff: `/cards/${encodeURIComponent(session.threadKey)}` },
      codex_thread: lastThread,
      detail: {
        scenario: 's5_spec',
        service_id: lastService!.id,
        worktree_path: lastWorktreePath,
        branch: lastBranchName,
        base_branch: baseBranch,
        spec_markdown: effectiveMarkdown,
        diff: lastDiffStat!.diff,
        diff_stat: {
          files: lastDiffStat!.files,
          insertions: lastDiffStat!.insertions,
          deletions: lastDiffStat!.deletions,
        },
        review_judgments: lastJudgments,
      },
    });

    this.ports.updateJob?.(jobId, {
      state: 'awaiting_decision',
      worktree: lastWorktreePath ?? null,
      codex_thread: lastThread,
      heartbeat_at: this.now(),
    });

    return { ok: true, card: prCard, worktreePath: lastWorktreePath };
  }
}
