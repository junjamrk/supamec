import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  Card,
  CardButton,
  CardChannel,
  CardDetail,
  CardType,
  CodexRunnerPort,
  CommandRunner,
  DeliverableSpec,
  ExecutionOp,
  GrillQuestion,
  JobRecord,
  JobScenario,
  RepairWorktreePort,
  ReposConfig,
  ServiceConfig,
  TriggersConfig,
} from '../types.js';
import type { GitWorktreeManager } from '../runner/worktree.js';
import { expandHomePath } from '../runner/codex.js';
import { assertRepairWorktreePort, FixJobRunner, type DiagnoseOutput } from './fix.js';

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

export interface PinnedSpecTicket {
  id: string;
  title: string;
  description: string;
  seam: string;
  service_id: string;
  resolved_service_id: string | null;
  repo_path: string | null;
  canonical_repo: string | null;
}

export interface SpecPackageOutput {
  title: string;
  summary: string;
  spec_markdown: string;
  seams: string[];
  tickets: SpecTicket[];
  needs_team_dispatch: boolean;
  dispatch_reason: string;
  dispatch_group_id?: string;
  dispatch_assignees?: string[];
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
  /** R4-01: Transactional wrapper committing job session state and card revision atomically. */
  transaction?<T>(fn: () => T): T;
  createJob?(job: JobRecord): void;
  updateJob?(id: string, patch: Partial<JobRecord>): void;
  mergeJobResult?(id: string, patch: Record<string, unknown>): void;
  getJob?(id: string): JobRecord | null;
  routeService(criteria: {
    socRule?: string;
    alertService?: string;
    meegoModule?: string;
    text?: string;
  }): ServiceConfig | null;
  listServices(): ServiceConfig[];
  gatherFacts?(meegoUrl: string, outputDir: string): Promise<string>;
  previewTeamDispatch?(
    spec: SpecPackageOutput,
    planFile: string,
    planSha: string,
  ): Promise<{ outcome: string; summary: string; payload: Record<string, unknown> } | null>;
}

export interface SpecJobOptions {
  repos: ReposConfig;
  triggers: TriggersConfig;
  codex: CodexRunnerPort;
  worktree: RepairWorktreePort;
  cmd: CommandRunner;
  ports: SpecJobPorts;
  fixRunner?: FixJobRunner;
  vendorDir?: string;
  promptsDir?: string;
  schemasDir?: string;
  ctxDir?: string;
  now?: () => number;
}

export interface PersistedRepoWorkspaceProgress {
  repoKey: string;
  serviceId: string;
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  repoBaseSha: string;
  headSha: string;
  /** R4-05: Exact immutable Git tree SHA that passed tests, lint, and dual-axis review. */
  reviewedTreeSha?: string;
  /** R4-17: Sorted canonical gate fingerprints (`serviceId::test_cmd::lint_cmd`) verified on `reviewedTreeSha`. */
  reviewedGateFingerprints?: string[];
  prTitle: string;
  prBody: string;
  prSummary: string;
  judgments: string[];
  completedTicketIds: string[];
  /** R4-17: Content+repo hashes of completed tickets so duplicate/modified tickets cannot inherit completion. */
  completedTicketKeys?: string[];
}

function serviceGateFingerprint(svc: ServiceConfig): string {
  return `${svc.id}::${(svc.test_cmd ?? '').trim()}::${(svc.lint_cmd ?? '').trim()}`;
}

export interface SpecSessionState {
  jobId: string;
  threadKey: string;
  stage: 'grill' | 'spec_review' | 'implementing' | 'pr_ready';
  title: string;
  description: string;
  sourceUrl?: string;
  serviceId?: string;
  dispatchGroupId?: string;
  dispatchAssignees?: string[];
  factsContext: string;
  round: number;
  codexThread: string | null;
  lastQuestions: GrillQuestion[];
  spec?: SpecPackageOutput;
  pinnedTickets?: PinnedSpecTicket[];
  completedTicketIds?: string[];
  /** R4-17: Content+repo completion keys (`ticketCompletionKey`) persisted across restarts. */
  completedTicketKeys?: string[];
  repoProgress?: Record<string, PersistedRepoWorkspaceProgress>;
}

export interface SpecAnswersResult {
  ok: boolean;
  outcome: 'ok' | 'failed';
  stage: 'grill' | 'spec' | 'report';
  card: Card;
  dispatchCard?: Card;
  error?: string;
}

export interface SpecApproveResult {
  ok: boolean;
  outcome: 'ok' | 'failed';
  status: 'pr_ready' | 'unmatched_repo' | 'report';
  card: Card;
  worktreePath?: string;
  deliverables?: DeliverableSpec[];
  error?: string;
}

function truncate(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 32) || 'spec';
}

/**
 * P0-12: Canonicalizes repository path via `realpathSync` so two services pointing to the same
 * repo (e.g. via symlink or relative path) collapse into ONE worktree, ONE branch, and ONE PR!
 */
export function canonicalRepoPath(repoPath: string): string {
  const expanded = expandHomePath(repoPath);
  try {
    return realpathSync(expanded);
  } catch {
    return resolve(expanded);
  }
}

/**
 * R4-17: Stable content+repo completion key so a distinct or modified ticket sharing a ticket ID
 * can NEVER inherit earlier completion across retries/restarts!
 */
export function ticketCompletionKey(
  ticket: Pick<PinnedSpecTicket, 'id' | 'title' | 'description' | 'seam' | 'canonical_repo'>,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        id: ticket.id,
        title: ticket.title,
        description: ticket.description,
        seam: ticket.seam,
        canonical_repo: ticket.canonical_repo,
      }),
    )
    .digest('hex');
}

/**
 * R4-17: Validates & normalizes unique non-empty ticket IDs BEFORE publishing a Spec approval card.
 * Blank IDs receive `t<index>`, and duplicate IDs receive deterministic `<id>_2`, `<id>_3`, ... suffixes.
 */
export function normalizeUniqueSpecTickets(tickets: SpecTicket[]): SpecTicket[] {
  const used = new Set<string>();
  return tickets.map((raw, idx) => {
    const baseId = (raw.id ?? '').trim() || `t${idx + 1}`;
    let uniqueId = baseId;
    if (used.has(uniqueId)) {
      let suffix = 2;
      while (used.has(`${baseId}_${suffix}`)) {
        suffix++;
      }
      uniqueId = `${baseId}_${suffix}`;
    }
    used.add(uniqueId);
    return {
      ...raw,
      id: uniqueId,
    };
  });
}

/**
 * R4-01: Validates that an entry in a claimed `approve_spec` op plan is a complete, immutable
 * `PinnedSpecTicket` (NOT a legacy/partial ticket missing description or resolved repo fields).
 */
export function isValidCompletePinnedTicket(value: unknown): value is PinnedSpecTicket {
  if (!value || typeof value !== 'object') return false;
  const t = value as Record<string, unknown>;
  if (typeof t.id !== 'string' || !t.id.trim()) return false;
  if (typeof t.title !== 'string' || !t.title.trim()) return false;
  if (typeof t.description !== 'string' || !t.description.trim()) return false;
  if (typeof t.seam !== 'string') return false;
  if (typeof t.service_id !== 'string') return false;
  if (!('resolved_service_id' in t) || !('repo_path' in t) || !('canonical_repo' in t)) return false;

  const resolvedSvc = t.resolved_service_id;
  const repoPath = t.repo_path;
  const canonicalRepo = t.canonical_repo;

  if (resolvedSvc === null) {
    return repoPath === null && canonicalRepo === null;
  }
  if (typeof resolvedSvc !== 'string' || !resolvedSvc.trim()) return false;
  if (typeof repoPath !== 'string' || !repoPath.trim()) return false;
  if (typeof canonicalRepo !== 'string' || !canonicalRepo.trim()) return false;
  return true;
}

export class SpecJobRunner {
  private readonly repos: ReposConfig;
  private readonly triggers: TriggersConfig;
  private readonly codex: CodexRunnerPort;
  private readonly worktree: RepairWorktreePort;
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
    // R4-05: Enforce immutable Git tree-object capabilities up-front (no mutable checkout fallbacks!).
    assertRepairWorktreePort(opts.worktree);
    this.repos = opts.repos;
    this.triggers = opts.triggers;
    this.codex = opts.codex;
    this.worktree = opts.worktree;
    this.cmd = opts.cmd;
    this.ports = opts.ports;
    this.vendorDir = opts.vendorDir ?? join(process.cwd(), 'vendor', 'integrations');
    this.promptsDir = opts.promptsDir ?? join(ENGINE_ROOT, 'prompts');
    this.schemasDir = opts.schemasDir ?? join(ENGINE_ROOT, 'schemas');
    this.ctxDir = expandHomePath(opts.ctxDir ?? '~/.supamec/ctx');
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
          getJob: opts.ports.getJob,
          mergeJobResult: opts.ports.mergeJobResult,
          routeService: (q) => opts.ports.routeService(q),
          listServices: () => opts.ports.listServices(),
        },
        vendorDir: this.vendorDir,
        promptsDir: this.promptsDir,
        schemasDir: this.schemasDir,
        now: this.now,
      });
  }

  private runInTx<T>(fn: () => T): T {
    return this.ports.transaction ? this.ports.transaction(fn) : fn();
  }

  getSession(jobId: string): SpecSessionState | null {
    const cached = this.sessions.get(jobId);
    if (cached) return cached;

    const persistedJob = this.ports.getJob?.(jobId);
    const saved = persistedJob?.result?.spec_session as SpecSessionState | undefined;
    if (saved && typeof saved === 'object' && saved.jobId === jobId) {
      this.sessions.set(jobId, saved);
      return saved;
    }
    return null;
  }

  /**
   * P1-11: Uses `mergeJobResult` (when available) so S5 session state & ticket progress are NEVER
   * overwritten by review/step records (and vice-versa)!
   */
  private persistSession(
    session: SpecSessionState,
    jobState: JobRecord['state'],
    extraResult?: Record<string, unknown>,
  ): void {
    this.sessions.set(session.jobId, session);
    const patch: Record<string, unknown> = {
      spec_session: structuredClone(session),
      stage: session.stage,
      spec_markdown: session.spec?.spec_markdown,
      tickets: session.spec?.tickets ?? [],
      questions: session.lastQuestions,
      ...(extraResult ?? {}),
    };
    if (this.ports.mergeJobResult) {
      this.ports.mergeJobResult(session.jobId, patch);
      this.ports.updateJob?.(session.jobId, {
        state: jobState,
        round: session.round,
        codex_thread: session.codexThread,
        heartbeat_at: this.now(),
      });
    } else {
      const existing = this.ports.getJob?.(session.jobId)?.result ?? {};
      this.ports.updateJob?.(session.jobId, {
        state: jobState,
        round: session.round,
        codex_thread: session.codexThread,
        heartbeat_at: this.now(),
        result: { ...existing, ...patch },
      });
    }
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

  private ensureSpecArtifactsDir(jobId: string): string {
    const dir = join(expandHomePath(this.repos.defaults.worktree_root), '.spec-artifacts', jobId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private async preloadFacts(jobId: string, sourceUrl?: string): Promise<string> {
    if (!sourceUrl) return '';
    const artifactsDir = this.ensureSpecArtifactsDir(jobId);
    if (this.ports.gatherFacts) {
      return this.ports.gatherFacts(sourceUrl, artifactsDir);
    }
    if (!/meego\.feishu\.cn|meego\.larkoffice\.com|project\.feishu\.cn/i.test(sourceUrl)) {
      return '';
    }

    const parts: string[] = [];

    const fetchScript = join(this.vendorDir, 'meego', 'fetch_meego_context.py');
    if (existsSync(fetchScript)) {
      const fetchArgs = [fetchScript, '--url', sourceUrl];
      if (this.triggers.meego.user_key) {
        fetchArgs.push('--user-key', this.triggers.meego.user_key);
      }
      if (this.triggers.meego.requester_email) {
        fetchArgs.push('--requester-email', this.triggers.meego.requester_email);
      }
      if (this.triggers.meego.allow_local_caller === true) {
        fetchArgs.push('--allow-local-caller');
      }
      const fetchRes = await this.cmd.run('python3', fetchArgs, { timeoutMs: 30_000 }).catch(() => null);
      if (fetchRes && fetchRes.code === 0 && fetchRes.stdout.trim()) {
        parts.push(`### Meego Context\n${fetchRes.stdout.trim().slice(0, 4_000)}`);
      }
    }

    const gatherScript = join(this.vendorDir, 'meego', 'gather_facts.py');
    if (existsSync(gatherScript)) {
      const factsOutDir = join(artifactsDir, 'facts');
      mkdirSync(factsOutDir, { recursive: true });
      const coordinationInput = JSON.stringify({
        meego: {
          url: sourceUrl,
          ...(this.triggers.meego.requester_email ? { requesterEmail: this.triggers.meego.requester_email } : {}),
          ...(this.triggers.meego.user_key ? { requesterUserKey: this.triggers.meego.user_key } : {}),
        },
      });
      const gatherRes = await this.cmd
        .run('python3', [gatherScript, '--output-dir', factsOutDir], {
          input: coordinationInput,
          timeoutMs: 30_000,
        })
        .catch(() => null);
      if (gatherRes && gatherRes.code === 0 && gatherRes.stdout.trim()) {
        parts.push(`### Gathered Facts\n${gatherRes.stdout.trim().slice(0, 4_000)}`);
      }
    }

    return parts.join('\n\n');
  }

  async start(input: {
    job_id?: string;
    title: string;
    source_url?: string;
    description?: string;
    service_id?: string;
    dispatch_group_id?: string;
    dispatch_assignees?: string[];
  }): Promise<{ job_id: string; thread_key: string; card: Card }> {
    const nowMs = this.now();
    const jobId = input.job_id ?? `s5_${sanitizeId(input.title)}_${nowMs}`;
    const threadKey = `spec:${jobId}`;

    const session: SpecSessionState = {
      jobId,
      threadKey,
      stage: 'grill',
      title: input.title,
      description: input.description ?? '',
      sourceUrl: input.source_url,
      serviceId: input.service_id,
      dispatchGroupId: input.dispatch_group_id,
      dispatchAssignees: input.dispatch_assignees,
      factsContext: '',
      round: 1,
      codexThread: null,
      lastQuestions: [],
      completedTicketIds: [],
      completedTicketKeys: [],
      repoProgress: {},
    };

    // R4-11: If a preallocated job already exists (e.g. star handoff carrying `result.pending_work`),
    // NEVER call `createJob` (which `INSERT OR REPLACE`s the row and wipes `pending_work`!).
    // Instead merge `spec_session` & `initial_input` into its existing result and update status.
    const existingJob = this.ports.getJob?.(jobId) ?? null;
    if (existingJob) {
      const initPatch: Record<string, unknown> = {
        spec_session: structuredClone(session),
        initial_input: structuredClone(input),
      };
      if (this.ports.mergeJobResult) {
        this.ports.mergeJobResult(jobId, initPatch);
        this.ports.updateJob?.(jobId, {
          state: 'running',
          round: 1,
          heartbeat_at: nowMs,
          service: input.service_id ?? existingJob.service ?? null,
        });
      } else {
        this.ports.updateJob?.(jobId, {
          state: 'running',
          round: 1,
          heartbeat_at: nowMs,
          service: input.service_id ?? existingJob.service ?? null,
          result: { ...(existingJob.result ?? {}), ...initPatch },
        });
      }
    } else {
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
        result: {
          spec_session: structuredClone(session),
          initial_input: structuredClone(input),
        },
        created_at: nowMs,
      });
    }

    session.factsContext = await this.preloadFacts(jobId, input.source_url);
    this.sessions.set(jobId, session);

    const cwd = this.resolveWorkingDir(input.service_id, `${input.title} ${input.description ?? ''}`);
    const prompt = [
      this.readPrompt('grill-round.md', 'Run headless grill-with-docs round.'),
      '',
      `## Requirement Title: ${input.title}`,
      input.source_url ? `Source URL: ${input.source_url}` : '',
      input.description ? `Description:\n${input.description}` : '',
      session.factsContext ? `\n## Preloaded Facts\n${session.factsContext}` : '',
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

    if (!grillRes.ok || !grillRes.output) {
      const failCard = this.runInTx(() => {
        this.persistSession(session, 'reported', { error: grillRes.error ?? 'grill_failed' });
        return this.ports.upsertCard({
          thread_key: threadKey,
          job_id: jobId,
          type: 'report',
          channel: 'decide',
          lines: [
            `🧾 【需求·${truncate(input.title, 14)}】Grill 澄清执行失败`,
            `证据：${truncate(grillRes.error ?? 'grill-with-docs 未返回合法结构化输出', 68)}`,
            '已做：已中止本轮澄清，未伪造问题或规格',
            '最小诉求：检查模型或重试发起需求',
            '因为：S5 Grill 阶段调用失败',
          ],
          buttons: [
            { id: 'terminal', label: '在终端接手', primary: true, action: 'handoff_terminal' },
            { id: 'close', label: '关闭', action: 'dismiss' },
          ],
          codex_thread: session.codexThread,
          detail: { scenario: 's5_spec', spec_stage: 'grill', evidence: [grillRes.error ?? 'grill_failed'] },
        });
      });
      return { job_id: jobId, thread_key: threadKey, card: failCard };
    }

    if (!grillRes.output.done && grillRes.output.questions.length > 0) {
      session.stage = 'grill';
      session.lastQuestions = grillRes.output.questions;
      const card = this.runInTx(() => {
        this.persistSession(session, 'awaiting_decision');
        return this.surfaceGrillCard(session, grillRes.output!);
      });
      return { job_id: jobId, thread_key: threadKey, card };
    }

    const { specCard } = await this.generateSpecWithOptionalDispatch(session);
    return { job_id: jobId, thread_key: threadKey, card: specCard };
  }

  /**
   * P1-11: Returns typed `{ ok, outcome, stage, card, dispatchCard?, error? }` so ledger accurately reflects failures!
   */
  async onAnswers(
    jobId: string,
    opts: { acceptAll?: boolean; answers?: Record<string, string>; freeformNote?: string } = {},
  ): Promise<SpecAnswersResult> {
    const session = this.getSession(jobId);
    if (!session) {
      throw new Error(`Spec session not found: ${jobId}`);
    }

    const freeform = opts.freeformNote?.trim() ?? '';
    const resolvedAnswers = session.lastQuestions.map((q) => {
      const override = opts.answers?.[q.id];
      const chosen =
        !opts.acceptAll && override && override.trim()
          ? override.trim()
          : !opts.acceptAll && freeform && session.lastQuestions.length === 1
            ? freeform
            : q.recommended;
      return { id: q.id, q: q.q, answer: chosen };
    });

    const cwd = this.resolveWorkingDir(session.serviceId, `${session.title} ${session.description}`);
    const prompt = [
      this.readPrompt('grill-round.md', 'Continue grill-with-docs with user answers.'),
      '',
      `## Answers for Grill Round ${session.round}`,
      ...resolvedAnswers.map((a) => `- [${a.id}] ${a.q} => ${a.answer}`),
      ...(freeform ? ['', '## User Natural-Language Clarification', freeform] : []),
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

    if (!nextRes.ok || !nextRes.output) {
      const errMsg = nextRes.error ?? 'grill-with-docs 续跑未返回有效结果';
      const failCard = this.runInTx(() => {
        this.persistSession(session, 'reported', { error: errMsg });
        return this.ports.upsertCard({
          thread_key: session.threadKey,
          job_id: jobId,
          type: 'report',
          channel: 'decide',
          lines: [
            `🧾 【需求·${truncate(session.title, 14)}】Grill 第 ${session.round} 轮失败`,
            `证据：${truncate(errMsg, 68)}`,
            '已做：保留当前会话上下文，未跳过澄清生成假规格',
            '最小诉求：在终端接手继续或重试',
            '因为：S5 澄清阶段失败',
          ],
          buttons: [
            { id: 'terminal', label: '在终端接手', primary: true, action: 'handoff_terminal' },
            { id: 'close', label: '关闭', action: 'dismiss' },
          ],
          codex_thread: session.codexThread,
          detail: { scenario: 's5_spec', spec_stage: 'grill', evidence: [errMsg] },
        });
      });
      return { ok: false, outcome: 'failed', stage: 'report', card: failCard, error: errMsg };
    }

    if (!nextRes.output.done && nextRes.output.questions.length > 0) {
      session.stage = 'grill';
      session.lastQuestions = nextRes.output.questions;
      const card = this.runInTx(() => {
        this.persistSession(session, 'awaiting_decision');
        return this.surfaceGrillCard(session, nextRes.output!);
      });
      return { ok: true, outcome: 'ok', stage: 'grill', card };
    }

    const { ok, specCard, dispatchCard, error } = await this.generateSpecWithOptionalDispatch(session);
    return {
      ok,
      outcome: ok ? 'ok' : 'failed',
      stage: ok ? 'spec' : 'report',
      card: specCard,
      dispatchCard,
      error,
    };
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
        spec_stage: 'grill',
        grill_round: session.round,
        questions: grill.questions,
        service_id: session.serviceId,
        meego_url: session.sourceUrl,
      },
    });
  }

  private async generateSpecWithOptionalDispatch(
    session: SpecSessionState,
  ): Promise<{ ok: boolean; specCard: Card; dispatchCard?: Card; error?: string }> {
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

    if (!specRes.ok || !specRes.output || !specRes.output.spec_markdown?.trim()) {
      const errMsg = specRes.error || 'to-spec 未返回合法的规格文档';
      const failCard = this.runInTx(() => {
        this.persistSession(session, 'reported', { error: errMsg });
        return this.ports.upsertCard({
          thread_key: session.threadKey,
          job_id: session.jobId,
          type: 'report',
          channel: 'decide',
          lines: [
            `🧾 【Spec·${truncate(session.title, 14)}】规格生成失败`,
            `证据：${truncate(errMsg, 68)}`,
            '已做：已中止规格产出，未合成伪造规格',
            '最小诉求：检查上下文或在终端接手重新生成 Spec',
            '因为：S5 to-spec 阶段失败',
          ],
          buttons: [
            { id: 'terminal', label: '在终端接手', primary: true, action: 'handoff_terminal' },
            { id: 'close', label: '关闭', action: 'dismiss' },
          ],
          codex_thread: session.codexThread,
          detail: {
            scenario: 's5_spec',
            spec_stage: 'spec_review',
            evidence: [errMsg],
          },
        });
      });
      return { ok: false, specCard: failCard, error: errMsg };
    }

    const spec = specRes.output;
    // R3-19: Materialize & persist default ticket `t1` immediately when `to-tickets` returns empty array
    // so `pinnedTicketPlan`, card hash, and `onRepoBound` always operate on a persisted ticket!
    if (!Array.isArray(spec.tickets) || spec.tickets.length === 0) {
      spec.tickets = [
        {
          id: 't1',
          title: spec.title,
          description: spec.spec_markdown,
          seam: spec.seams[0] ?? 'primary seam',
          service_id: session.serviceId ?? '',
        },
      ];
    }

    // R4-17: Enforce unique non-empty ticket IDs BEFORE pinning & publishing the Spec approval card!
    spec.tickets = normalizeUniqueSpecTickets(spec.tickets);

    session.spec = spec;
    session.stage = 'spec_review';
    session.lastQuestions = [];

    // R2-01 / R3-06 / R4-01: Pin COMPLETE executable ticket plan (including `description`, `resolved_service_id`,
    // `repo_path`, and `canonical_repo`) + `spec_markdown` inside BOTH card `detail` AND `approve_spec` op params,
    // and commit session persistence BEFORE card publication inside ONE atomic transaction!
    const pinnedTicketPlan = this.buildPinnedTicketPlan(spec.tickets, session);
    session.pinnedTickets = pinnedTicketPlan;

    const specCard = this.runInTx(() => {
      // Additional S5 restart gap: clear stale `pending_work` & `implementation_owner` when entering `spec_review`!
      this.persistSession(session, 'awaiting_decision', {
        pinned_tickets: pinnedTicketPlan,
        implementation_owner: null,
        pending_work: null,
      });
      return this.upsertSpecReviewCard(session, spec, pinnedTicketPlan);
    });

    let dispatchCard: Card | undefined;
    if (spec.needs_team_dispatch) {
      const preview = await this.buildDispatchPreview(session, spec);
      if (preview) {
        dispatchCard = this.ports.upsertCard({
          thread_key: `${session.threadKey}:dispatch`,
          job_id: session.jobId,
          type: 'ready',
          channel: 'decide',
          lines: [
            `【SupaMec 委派·${truncate(spec.title, 14)}】建议委派团队协同`,
            `证据：${truncate(spec.dispatch_reason || preview.summary, 68)}`,
            `已做：已通过 dispatch.mjs 预览校验（outcome=${preview.outcome}）`,
            `清单：${preview.planFile} (sha:${preview.planSha.slice(0, 12)})`,
            '因为：跨端/团队协作任务，点击后将对同一已审核计划执行 --apply',
          ],
          buttons: [
            {
              id: 'apply_dispatch',
              label: '确认委派 (--apply)',
              primary: true,
              ops: [
                {
                  op: 'task.dispatch',
                  params: {
                    plan_file: preview.planFile,
                    plan_sha: preview.planSha,
                    ...preview.payload,
                  },
                },
              ],
            },
            { id: 'dismiss', label: '仅自己做', action: 'dismiss' },
          ],
          detail: {
            scenario: 's5_spec',
            evidence: [preview.summary],
            dispatch_plan_file: preview.planFile,
            dispatch_plan_sha: preview.planSha,
          },
        });
      }
    }

    return { ok: true, specCard, dispatchCard };
  }

  private buildPinnedTicketPlan(tickets: SpecTicket[], session: SpecSessionState): PinnedSpecTicket[] {
    return tickets.map((t) => {
      const resolved = this.resolveTicketService(t, session);
      const repoPath = resolved ? expandHomePath(resolved.repo) : null;
      const canonical = resolved ? canonicalRepoPath(resolved.repo) : null;
      return {
        id: t.id,
        title: t.title,
        description: t.description,
        seam: t.seam,
        service_id: t.service_id,
        resolved_service_id: resolved?.id ?? null,
        repo_path: repoPath,
        canonical_repo: canonical,
      };
    });
  }

  private upsertSpecReviewCard(
    session: SpecSessionState,
    spec: SpecPackageOutput,
    pinnedTicketPlan: PinnedSpecTicket[],
    driftNotice?: string,
  ): Card {
    const specDetail: CardDetail & { tickets?: PinnedSpecTicket[] } = {
      scenario: 's5_spec',
      spec_stage: 'spec_review',
      spec_markdown: spec.spec_markdown,
      seam: spec.seams.join(', '),
      service_id: session.serviceId,
      meego_url: session.sourceUrl,
      tickets: pinnedTicketPlan,
      ...(driftNotice ? { evidence: [driftNotice] } : {}),
    };

    return this.ports.upsertCard({
      thread_key: session.threadKey,
      job_id: session.jobId,
      type: 'choose',
      channel: 'decide',
      lines: [
        `【Spec·${truncate(spec.title, 14)}】${truncate(driftNotice ?? spec.summary, 20)}`,
        `证据：已定义 ${spec.seams.length} 个测试 seam，拆分为 ${pinnedTicketPlan.length} 个 ticket`,
        driftNotice
          ? `注意：${truncate(driftNotice, 64)}`
          : '已做：完成 Grill 澄清并生成可执行 Spec（批准后无人值守实现）',
        `Seam：${truncate(spec.seams.join(' / '), 64)}`,
        '因为：S5 触点② · 批准后自动走 TDD + 双轴 Review 并出 PR 卡',
      ],
      buttons: [
        {
          id: 'approve_spec',
          label: driftNotice ? '重新批准 spec' : '批准 spec',
          primary: true,
          ops: [
            {
              op: 'job.choose',
              params: {
                job_id: session.jobId,
                choice: 'approve_spec',
                pinned_tickets: pinnedTicketPlan,
                tickets: pinnedTicketPlan,
                spec_markdown: spec.spec_markdown,
              },
            },
          ],
        },
        { id: 'edit_spec', label: '改', action: 'open_detail' },
        { id: 'terminal', label: '在终端接手', action: 'handoff_terminal' },
      ],
      links: { detail: `/cards/${encodeURIComponent(session.threadKey)}` },
      codex_thread: session.codexThread,
      detail: specDetail,
    });
  }

  /**
   * P1-10 / R3-09: Generates the EXACT validated plan shape accepted by pinned
   * `vendor/integrations/task-ops/skills/task-operations/scripts/dispatch.mjs` (NO `task.summary`!).
   * NEVER falls back to hard-coded `'spy-default-group'` or `'supamec-owner'` — only surfaces
   * the optional dispatch preview when explicit `groupId` AND `assignees` are resolved!
   */
  private async buildDispatchPreview(
    session: SpecSessionState,
    spec: SpecPackageOutput,
  ): Promise<{ outcome: string; summary: string; planFile: string; planSha: string; payload: Record<string, unknown> } | null> {
    const groupId = (
      session.dispatchGroupId ??
      spec.dispatch_group_id ??
      process.env.SUPAMEC_DISPATCH_GROUP_ID ??
      ''
    ).trim();

    const explicitAssignees = (
      session.dispatchAssignees ??
      spec.dispatch_assignees ??
      []
    )
      .map((a) => a.replace(/,/g, '').trim())
      .filter(Boolean);

    const configuredAssignee = (
      this.triggers.meego.requester_email?.split('@')[0] ??
      this.triggers.meego.user_key ??
      ''
    )
      .replace(/,/g, '')
      .trim();

    const assignees =
      explicitAssignees.length > 0
        ? explicitAssignees
        : configuredAssignee
          ? [configuredAssignee]
          : [];

    // R3-09: Refuse to emit preview with fake default group or assignee!
    if (!groupId || assignees.length === 0) {
      return null;
    }

    const artifactsDir = this.ensureSpecArtifactsDir(session.jobId);
    const planFile = join(artifactsDir, 'dispatch-plan.json');

    const goal = (spec.dispatch_reason || spec.summary || spec.title).trim();
    const planObj = {
      requestId: `spy-spec-${session.jobId}`,
      scope: {
        groupId,
        taskKey: sanitizeId(spec.title),
        action: 'create-only',
      },
      task: {
        title: spec.title.trim() || session.title,
        goal,
        assignees,
        preset: 'backend-development',
      },
    };
    const planContent = JSON.stringify(planObj, null, 2) + '\n';
    writeFileSync(planFile, planContent, 'utf8');
    const planSha = createHash('sha256').update(planContent).digest('hex');

    if (this.ports.previewTeamDispatch) {
      const custom = await this.ports.previewTeamDispatch(spec, planFile, planSha);
      if (!custom || custom.outcome === 'blocked' || custom.outcome === 'uncertain') {
        return null;
      }
      return {
        outcome: custom.outcome,
        summary: custom.summary,
        planFile,
        planSha,
        payload: { group_id: groupId, assignees, ...custom.payload },
      };
    }

    const script = join(
      this.vendorDir,
      'task-ops',
      'skills',
      'task-operations',
      'scripts',
      'dispatch.mjs',
    );
    if (!existsSync(script)) return null;

    const res = await this.cmd
      .run('node', [script, '--input', planFile], { timeoutMs: 20_000 })
      .catch(() => null);
    if (!res || res.code !== 0 || !res.stdout.trim()) return null;

    try {
      const parsed = JSON.parse(res.stdout) as { outcome?: string; summary?: string };
      const outcome = String(parsed.outcome ?? '');
      if (outcome !== 'preview' && outcome !== 'ready') {
        return null;
      }
      return {
        outcome,
        summary: parsed.summary || `dispatch ${outcome}`,
        planFile,
        planSha,
        payload: { outcome, group_id: groupId, assignees },
      };
    } catch {
      return null;
    }
  }

  /**
   * P0-12: Strictly resolves a ticket to an explicit `ServiceConfig`:
   * - If `ticket.service_id` is explicitly provided and NOT found in `listServices()`,
   *   treats it as UNRESOLVED (`null`) — NEVER falls through to `session.serviceId` or `services[0]`!
   * - Only when `ticket.service_id` is empty/omitted does it check `session.serviceId` -> `routeService`.
   */
  private resolveTicketService(ticket: SpecTicket, session: SpecSessionState): ServiceConfig | null {
    const services = this.ports.listServices();
    const explicitId = ticket.service_id?.trim() ?? '';
    if (explicitId) {
      return services.find((s) => s.id === explicitId) ?? null;
    }
    if (session.serviceId?.trim()) {
      const fromSession = services.find((s) => s.id === session.serviceId!.trim());
      if (fromSession) return fromSession;
    }
    return this.ports.routeService({
      text: `${ticket.title} ${ticket.description} ${ticket.seam} ${session.title}`,
    });
  }

  /**
   * R3-20 / R4-16: Verifies that a persisted worktree still belongs to the expected repo & branch
   * AND its `HEAD` matches the saved reviewed commit with a clean working tree:
   * - If the directory was manually `rm -rf`'d (leaving a stale Git worktree registration),
   *   `createAtCommit` prunes ONLY that specific stale registration and recreates it at `ws.headSha`.
   * - If the directory exists on a DIFFERENT branch or unrelated repo (e.g. a developer switched
   *   the retained worktree to `dev-wip` with uncommitted edits), PRESERVES that checkout completely
   *   untouched (NEVER runs `reset --hard` or `clean -fd` on it!) and recreates a fresh worktree
   *   at a distinct path & branch pinned to `ws.headSha`!
   * - Returns `{ ok, relocated }` so callers persist updated `worktreePath`/`branch` when relocated.
   */
  private async verifyOrRestoreRepoWorkspace(
    ws: PersistedRepoWorkspaceProgress,
    session: SpecSessionState,
  ): Promise<{ ok: boolean; relocated: boolean }> {
    if (!ws.headSha) return { ok: false, relocated: false };
    const mgr = this.worktree as Partial<GitWorktreeManager>;
    const expectedRepoRoot = canonicalRepoPath(ws.repoPath);

    if (!existsSync(ws.worktreePath)) {
      if (typeof mgr.createAtCommit !== 'function') {
        return { ok: false, relocated: false };
      }
      try {
        try {
          // R4-16: Always use `{ forceBranch: false }` so missing-directory restore NEVER rewinds `ws.branch`!
          await mgr.createAtCommit(ws.repoPath, ws.worktreePath, ws.branch, ws.headSha, { forceBranch: false });
          const createdHead = await this.worktree.headSha(ws.worktreePath, 'HEAD');
          if (createdHead !== ws.headSha) {
            return { ok: false, relocated: false };
          }
          if (ws.reviewedTreeSha) {
            const treeSha = await this.worktree.headSha(ws.worktreePath, `${ws.headSha}^{tree}`);
            if (treeSha !== ws.reviewedTreeSha) return { ok: false, relocated: false };
          }
          return { ok: true, relocated: false };
        } catch (createErr) {
          const errMsg = createErr instanceof Error ? createErr.message : String(createErr);
          if (!errMsg.includes('branch_tip_diverged:')) {
            return { ok: false, relocated: false };
          }
          // R4-16: `ws.branch` has advanced elsewhere! Leave `ws.branch` untouched and relocate to `-rN`!
          const worktreeRoot = expandHomePath(this.repos.defaults.worktree_root);
          const repoTag = sanitizeId(ws.serviceId);
          let attempt = 1;
          let freshPath = join(worktreeRoot, `${session.jobId}-${repoTag}-restored-${attempt}`);
          let freshBranch = `${ws.branch}-r${attempt}`;
          while (attempt < 100) {
            const pathTaken = existsSync(freshPath);
            const branchTaken =
              typeof mgr.branchExists === 'function'
                ? await mgr.branchExists(ws.repoPath, freshBranch)
                : false;
            if (!pathTaken && !branchTaken) break;
            attempt++;
            freshPath = join(worktreeRoot, `${session.jobId}-${repoTag}-restored-${attempt}`);
            freshBranch = `${ws.branch}-r${attempt}`;
          }
          await mgr.createAtCommit(ws.repoPath, freshPath, freshBranch, ws.headSha, { forceBranch: false });
          const restoredHead = await this.worktree.headSha(freshPath, 'HEAD');
          if (restoredHead !== ws.headSha) {
            return { ok: false, relocated: false };
          }
          if (ws.reviewedTreeSha) {
            const treeSha = await this.worktree.headSha(freshPath, `${ws.headSha}^{tree}`);
            if (treeSha !== ws.reviewedTreeSha) return { ok: false, relocated: false };
          }
          ws.worktreePath = freshPath;
          ws.branch = freshBranch;
          return { ok: true, relocated: true };
        }
      } catch {
        return { ok: false, relocated: false };
      }
    }

    try {
      // R4-16: Verify BOTH repository root identity AND current branch BEFORE any reset/clean!
      const actualRoot =
        typeof mgr.resolveRepoRoot === 'function'
          ? await mgr.resolveRepoRoot(ws.worktreePath)
          : expectedRepoRoot;
      let actualBranch: string | null = ws.branch;
      if (typeof mgr.currentBranch === 'function') {
        try {
          actualBranch = await mgr.currentBranch(ws.worktreePath);
        } catch {
          actualBranch = null;
        }
      }

      if (!actualRoot || actualRoot !== expectedRepoRoot || actualBranch !== ws.branch) {
        // Developer switched branches or directory belongs to an unrelated repo ->
        // LEAVE `ws.worktreePath` UNTOUCHED and restore `ws.headSha` in a distinct worktree!
        if (typeof mgr.createAtCommit !== 'function') {
          return { ok: false, relocated: false };
        }
        const worktreeRoot = expandHomePath(this.repos.defaults.worktree_root);
        const repoTag = sanitizeId(ws.serviceId);
        // R4-16: Check BOTH directory availability AND branch ref availability (`branchExists`)
        // independently, and create with `{ forceBranch: false }` (`-b`, NEVER `-B`) so an
        // existing un-checked-out `-r1` branch ref can NEVER be forcefully moved!
        let attempt = 1;
        let freshPath = join(worktreeRoot, `${session.jobId}-${repoTag}-restored-${attempt}`);
        let freshBranch = `${ws.branch}-r${attempt}`;
        while (attempt < 100) {
          const pathTaken = existsSync(freshPath);
          const branchTaken =
            typeof mgr.branchExists === 'function'
              ? await mgr.branchExists(ws.repoPath, freshBranch)
              : false;
          if (!pathTaken && !branchTaken) break;
          attempt++;
          freshPath = join(worktreeRoot, `${session.jobId}-${repoTag}-restored-${attempt}`);
          freshBranch = `${ws.branch}-r${attempt}`;
        }
        await mgr.createAtCommit(ws.repoPath, freshPath, freshBranch, ws.headSha, { forceBranch: false });
        const restoredHead = await this.worktree.headSha(freshPath, 'HEAD');
        if (restoredHead !== ws.headSha) {
          return { ok: false, relocated: false };
        }
        if (ws.reviewedTreeSha) {
          const treeSha = await this.worktree.headSha(freshPath, `${ws.headSha}^{tree}`);
          if (treeSha !== ws.reviewedTreeSha) return { ok: false, relocated: false };
        }
        ws.worktreePath = freshPath;
        ws.branch = freshBranch;
        return { ok: true, relocated: true };
      }

      // Repo root and branch match our retained checkout -> safe to verify or reset to exact `ws.headSha`
      const actualHead = await this.worktree.headSha(ws.worktreePath, 'HEAD');
      const dirty = await this.worktree.changedFiles(ws.worktreePath);
      if (actualHead !== ws.headSha || dirty.length > 0) {
        if (typeof mgr.resetHard !== 'function') {
          return { ok: false, relocated: false };
        }
        await mgr.resetHard(ws.worktreePath, ws.headSha);
        const recheckedHead = await this.worktree.headSha(ws.worktreePath, 'HEAD');
        if (recheckedHead !== ws.headSha) {
          return { ok: false, relocated: false };
        }
      }
      if (ws.reviewedTreeSha) {
        const treeSha = await this.worktree.headSha(ws.worktreePath, `${ws.headSha}^{tree}`);
        if (treeSha !== ws.reviewedTreeSha) return { ok: false, relocated: false };
      }
      return { ok: true, relocated: false };
    } catch {
      return { ok: false, relocated: false };
    }
  }

  /**
   * P0-12 / R3-06 / R3-19 / R4-01: Handles `config.bind_repo` continuation for S5:
   * - Recovers the approved pinned plan STRICTLY from `resume.payload.pinned_tickets` (or, for legacy
   *   binds omitting `pinned_tickets`, ONLY from an already-complete `session.pinnedTickets` that
   *   explicitly contains `unresolved_ticket_id` — NEVER mutating an unrelated ticket `B` via
   *   single-ticket fallback and NEVER reconstructing a brand-new plan with `hasOpPlan: true`!).
   * - If the approved plan cannot be recovered cleanly, atomically persists the updated session and
   *   surfaces a fresh Spec approval card (`awaiting_decision`) requiring explicit human approval!
   */
  async onRepoBound(
    resume: { job_id: string; scenario: JobScenario; payload: Record<string, unknown> },
    serviceId: string,
  ): Promise<SpecApproveResult> {
    const jobId = String(resume.payload.spec_job_id ?? resume.job_id);
    const session = this.getSession(jobId);
    if (!session || !session.spec) {
      throw new Error(`Spec session not found for repo binding: ${jobId}`);
    }

    const specOverride =
      typeof resume.payload.spec_markdown === 'string' && resume.payload.spec_markdown.trim()
        ? resume.payload.spec_markdown
        : undefined;

    const unresolvedTicketId =
      typeof resume.payload.unresolved_ticket_id === 'string' && resume.payload.unresolved_ticket_id.trim()
        ? resume.payload.unresolved_ticket_id.trim()
        : undefined;

    const services = this.ports.listServices();
    const boundService = services.find((s) => s.id === serviceId) ?? null;

    // 1. R4-01: Recover the exact approved pinned plan STRICTLY from `resume.payload.pinned_tickets`!
    // NEVER fall back to mutable `session.pinnedTickets` (a legacy bind omitting `pinned_tickets`
    // cannot prove which version/membership of tickets was approved even if ID `A` exists in session!).
    let recoveredPlan: PinnedSpecTicket[] | null = null;
    const rawPayloadPins = resume.payload.pinned_tickets;
    const expectedPlanSha =
      typeof resume.payload.approved_plan_sha === 'string' && resume.payload.approved_plan_sha.trim()
        ? resume.payload.approved_plan_sha.trim()
        : undefined;
    if (
      Array.isArray(rawPayloadPins) &&
      rawPayloadPins.length > 0 &&
      rawPayloadPins.every(isValidCompletePinnedTicket) &&
      (!unresolvedTicketId || rawPayloadPins.some((p) => p.id === unresolvedTicketId))
    ) {
      let shaValid = true;
      if (expectedPlanSha) {
        const computedSha = createHash('sha256')
          .update(
            JSON.stringify({
              spec_markdown: specOverride ?? session.spec.spec_markdown,
              pinned_tickets: rawPayloadPins,
            }),
          )
          .digest('hex');
        shaValid = computedSha === expectedPlanSha;
      }
      if (shaValid) {
        recoveredPlan = rawPayloadPins.map((p) => structuredClone(p));
      }
    }

    // 2. R4-01: If the exact immutable approved plan CANNOT be recovered from bind payload,
    // NEVER trust mutable session state or silently approve! Surface a fresh Spec approval card!
    if (!recoveredPlan) {
      const effectiveMd = specOverride ?? session.spec.spec_markdown;
      session.spec.spec_markdown = effectiveMd;
      if (!Array.isArray(session.spec.tickets) || session.spec.tickets.length === 0) {
        session.spec.tickets = [
          {
            id: 't1',
            title: session.spec.title,
            description: effectiveMd,
            seam: session.spec.seams[0] ?? 'primary seam',
            service_id: session.serviceId ?? '',
          },
        ];
      }
      session.spec.tickets = normalizeUniqueSpecTickets(session.spec.tickets);
      const refreshedPlan = this.buildPinnedTicketPlan(session.spec.tickets, session);
      session.stage = 'spec_review';
      session.pinnedTickets = refreshedPlan;
      const notice = `旧版绑定缺少不可变审批计划${unresolvedTicketId ? `（期望 ${unresolvedTicketId}）` : ''}，已刷新目标清单，请重新批准`;

      const reapprovalCard = this.runInTx(() => {
        this.persistSession(session, 'awaiting_decision', {
          pinned_tickets: refreshedPlan,
          repair_reason: 'bind_plan_unrecoverable',
          implementation_owner: null,
          pending_work: null,
        });
        return this.upsertSpecReviewCard(session, session.spec!, refreshedPlan, notice);
      });
      return {
        ok: false,
        outcome: 'failed',
        status: 'unmatched_repo',
        card: reapprovalCard,
        error: 'bind_plan_unrecoverable',
      };
    }

    // 3. Apply the repo binding ONLY to the exact matching `unresolvedTicketId` inside `recoveredPlan`!
    if (unresolvedTicketId) {
      for (const p of recoveredPlan) {
        if (p.id === unresolvedTicketId) {
          p.service_id = serviceId;
          p.resolved_service_id = boundService?.id ?? null;
          p.repo_path = boundService ? expandHomePath(boundService.repo) : null;
          p.canonical_repo = boundService ? canonicalRepoPath(boundService.repo) : null;
        }
      }
    } else {
      session.serviceId = serviceId;
      for (const p of recoveredPlan) {
        if (!p.resolved_service_id) {
          p.service_id = serviceId;
          p.resolved_service_id = boundService?.id ?? null;
          p.repo_path = boundService ? expandHomePath(boundService.repo) : null;
          p.canonical_repo = boundService ? canonicalRepoPath(boundService.repo) : null;
        }
      }
    }

    // Additional S5 restart gap: DO NOT persist `state = 'running'` while `stage === 'spec_review'`!
    // Delegate directly to `onSpecApproved`, which atomically commits `stage = 'implementing'`,
    // `implementation_owner`, `pinned_tickets`, and `pending_work: null` in ONE transaction!
    return this.onSpecApproved(jobId, {
      specMarkdownOverride: specOverride,
      approvedSpecMarkdown: specOverride ?? session.spec.spec_markdown,
      pinnedTickets: recoveredPlan,
      hasOpPlan: true,
    });
  }

  /**
   * Tap #2 -> Tap #3:
   * - R4-01: Strictly consumes the CLAIMED operation's immutable `pinnedTickets` & `approvedSpecMarkdown`
   *   (NEVER falling back to mutable `session.pinnedTickets` on user approval!). Incomplete/legacy pins
   *   atomically persist repaired session (`t1` materialized + unique IDs) and emit a fresh approval card
   *   inside ONE transaction (`persistSession` BEFORE `upsertCard`).
   * - R4-05: Verifies every workspace's committed tree against `reviewedTreeSha` and renders final
   *   approval diffs STRICTLY via `worktree.diffTrees(wt, repoBaseSha, reviewedTreeSha)`!
   * - R4-16: Verifies repo root & branch before any reset; preserves developer-switched checkouts untouched.
   * - R4-17: Rejects duplicate/blank ticket IDs and keys completion by `ticketCompletionKey(pinned)`.
   * - P0-12: Groups worktrees & final PRs by CANONICAL repository path (`realpathSync`)!
   */
  async onSpecApproved(
    jobId: string,
    opts: {
      specMarkdownOverride?: string;
      edits?: { spec_markdown?: string; draft?: string };
      pinnedTickets?: PinnedSpecTicket[];
      approvedSpecMarkdown?: string;
      hasOpPlan?: boolean;
      resumeImplementing?: boolean;
    } = {},
  ): Promise<SpecApproveResult> {
    const session = this.getSession(jobId);
    if (!session || !session.spec) {
      throw new Error(`Approved spec not found for job: ${jobId}`);
    }

    const spec = session.spec;
    const editedSpec =
      opts.edits?.spec_markdown?.trim() ||
      opts.specMarkdownOverride?.trim() ||
      opts.edits?.draft?.trim() ||
      '';
    const approvedBaseMarkdown =
      !opts.resumeImplementing && opts.approvedSpecMarkdown?.trim()
        ? opts.approvedSpecMarkdown.trim()
        : spec.spec_markdown;
    const effectiveMarkdown = editedSpec || approvedBaseMarkdown;

    let pinnedList: PinnedSpecTicket[];

    if (opts.resumeImplementing) {
      // Startup recovery resuming an already-approved `implementing` session
      const persisted = session.pinnedTickets;
      if (!Array.isArray(persisted) || persisted.length === 0 || !persisted.every(isValidCompletePinnedTicket)) {
        const errMsg = '重启恢复失败：持久化 Spec 会话缺少完整的已批准计划';
        const failCard = this.runInTx(() => {
          this.persistSession(session, 'reported', { error: errMsg });
          return this.ports.upsertCard({
            thread_key: session.threadKey,
            job_id: jobId,
            type: 'report',
            channel: 'decide',
            lines: [
              `🧾 【Spec·${truncate(spec.title, 14)}】恢复实现计划校验失败`,
              `证据：${errMsg}`,
              '已做：已中止恢复，拒绝按当前路由猜测执行',
              '最小诉求：请重新审批或接手终端继续',
              '因为：S5 持久化计划不完整',
            ],
            buttons: [
              { id: 'handoff', label: '在终端接手', primary: true, action: 'handoff_terminal' },
              { id: 'close', label: '关闭', action: 'dismiss' },
            ],
            codex_thread: session.codexThread,
            detail: { scenario: 's5_spec', spec_stage: 'implementing', evidence: [errMsg] },
          });
        });
        return { ok: false, outcome: 'failed', status: 'report', card: failCard, error: 'incomplete_persisted_pin' };
      }
      pinnedList = persisted.map((t) => structuredClone(t));
    } else {
      // R4-01: User approval / bind continuation — MUST use the claimed op's immutable `pinnedTickets`!
      // NEVER fall back to mutable `session.pinnedTickets` or rebuild silently from current routing!
      const hasValidOpPlan =
        opts.hasOpPlan !== false &&
        Array.isArray(opts.pinnedTickets) &&
        opts.pinnedTickets.length > 0 &&
        opts.pinnedTickets.every(isValidCompletePinnedTicket);

      if (!hasValidOpPlan) {
        spec.spec_markdown = effectiveMarkdown;
        if (!Array.isArray(spec.tickets) || spec.tickets.length === 0) {
          spec.tickets = [
            {
              id: 't1',
              title: spec.title,
              description: effectiveMarkdown,
              seam: spec.seams[0] ?? 'primary seam',
              service_id: session.serviceId ?? '',
            },
          ];
        }
        spec.tickets = normalizeUniqueSpecTickets(spec.tickets);
        const repairedPlan = this.buildPinnedTicketPlan(spec.tickets, session);
        session.stage = 'spec_review';
        session.pinnedTickets = repairedPlan;
        const notice = '旧版审批缺少完整锁定计划，已刷新目标清单，请重新批准';

        const reapprovalCard = this.runInTx(() => {
          this.persistSession(session, 'awaiting_decision', {
            pinned_tickets: repairedPlan,
            repair_reason: 'incomplete_legacy_pin',
            implementation_owner: null,
            pending_work: null,
          });
          return this.upsertSpecReviewCard(session, spec, repairedPlan, notice);
        });
        return {
          ok: false,
          outcome: 'failed',
          status: 'unmatched_repo',
          card: reapprovalCard,
          error: 'incomplete_legacy_pin',
        };
      }

      pinnedList = opts.pinnedTickets!.map((t) => structuredClone(t));
    }

    // R4-17: Strictly reject duplicate or blank ticket IDs in incoming execution plan!
    const seenIds = new Set<string>();
    for (const pinned of pinnedList) {
      const normalizedId = pinned.id.trim();
      if (!normalizedId || seenIds.has(normalizedId)) {
        const dupId = normalizedId || '(empty)';
        const errMsg = `Spec 审批计划包含重复或空 ticket ID: ${dupId}`;
        const failCard = this.runInTx(() => {
          this.persistSession(session, 'reported', { error: errMsg });
          return this.ports.upsertCard({
            thread_key: session.threadKey,
            job_id: jobId,
            type: 'report',
            channel: 'decide',
            lines: [
              `🧾 【Spec·${truncate(spec.title, 14)}】ticket 标识冲突`,
              `证据：${errMsg}`,
              '已做：已中止实现阶段，拒绝跳过重复 ID 的 ticket',
              '最小诉求：请修正 ticket ID 后重新生成并批准 Spec',
              '因为：每个 ticket 必须具有唯一非空标识',
            ],
            buttons: [
              { id: 'handoff', label: '在终端接手', primary: true, action: 'handoff_terminal' },
              { id: 'close', label: '关闭', action: 'dismiss' },
            ],
            codex_thread: session.codexThread,
            detail: { scenario: 's5_spec', spec_stage: 'spec_review', evidence: [errMsg] },
          });
        });
        return {
          ok: false,
          outcome: 'failed',
          status: 'report',
          card: failCard,
          error: `duplicate_ticket_id:${dupId}`,
        };
      }
      seenIds.add(normalizedId);
    }

    // Capture previous persisted tickets BEFORE syncing from claimed approval (for safe R4-17 legacy backfill)
    const previousSpecTickets = structuredClone(spec.tickets ?? []);
    const previousPinnedTickets = structuredClone(session.pinnedTickets ?? []);

    // Sync session spec & pinned plan strictly from the claimed immutable approval!
    spec.spec_markdown = effectiveMarkdown;
    spec.tickets = pinnedList.map((p) => ({
      id: p.id,
      title: p.title,
      description: p.description,
      seam: p.seam,
      service_id: p.service_id,
    }));
    session.pinnedTickets = pinnedList;

    const services = this.ports.listServices();

    // R3-06 / R4-01: Consume the EXACT pinned plan — NEVER silently re-route to a different checkout!
    const resolvedTickets: Array<{
      pinned: PinnedSpecTicket;
      ticket: SpecTicket;
      service: ServiceConfig;
      repoKey: string;
      completionKey: string;
    }> = [];

    for (const pinned of pinnedList) {
      const ticket: SpecTicket = {
        id: pinned.id,
        title: pinned.title,
        description: pinned.description,
        seam: pinned.seam,
        service_id: pinned.service_id,
      };

      if (pinned.resolved_service_id && pinned.canonical_repo) {
        const matchedSvc = services.find((s) => s.id === pinned.resolved_service_id) ?? null;
        const currentCanonical = matchedSvc ? canonicalRepoPath(matchedSvc.repo) : null;
        if (!matchedSvc || currentCanonical !== pinned.canonical_repo) {
          // R3-06 / R4-01: Target repo changed while card was open -> atomically persist + emit FRESH approval revision!
          const refreshedPlan = this.buildPinnedTicketPlan(spec.tickets, session);
          session.stage = 'spec_review';
          session.pinnedTickets = refreshedPlan;
          const driftMsg = `ticket ${ticket.id} 的目标仓库映射已变更（原 ${pinned.canonical_repo}），需重新批准`;
          const reapprovalCard = this.runInTx(() => {
            this.persistSession(session, 'awaiting_decision', {
              pinned_tickets: refreshedPlan,
              drift_reason: driftMsg,
              implementation_owner: null,
              pending_work: null,
            });
            return this.upsertSpecReviewCard(session, spec, refreshedPlan, driftMsg);
          });
          return {
            ok: false,
            outcome: 'failed',
            status: 'unmatched_repo',
            card: reapprovalCard,
            error: `pinned_repo_drift:${ticket.id}`,
          };
        }
        resolvedTickets.push({
          pinned,
          ticket,
          service: matchedSvc,
          repoKey: pinned.canonical_repo,
          completionKey: ticketCompletionKey(pinned),
        });
        continue;
      }

      // Ticket had no pinned resolved service -> atomically persist session (with claimed plan!) BEFORE emitting bind card!
      // R4-01: Carry the exact approved `pinned_tickets` + `approved_plan_sha` in `resume_after_bind.payload`!
      const candidates = services.slice(0, 2);
      const matchValue = ticket.service_id?.trim() || truncate(ticket.title, 16);
      const approvedPlanSha = createHash('sha256')
        .update(JSON.stringify({ spec_markdown: effectiveMarkdown, pinned_tickets: pinnedList }))
        .digest('hex');
      const resumeAfterBind = {
        job_id: jobId,
        scenario: 's5_spec' as const,
        payload: {
          spec_job_id: jobId,
          unresolved_ticket_id: ticket.id,
          spec_markdown: effectiveMarkdown,
          pinned_tickets: pinnedList,
          approved_plan_sha: approvedPlanSha,
        },
      };
      const buttons: CardButton[] = candidates.map((svc, idx) => ({
        id: `bind_${svc.id}`,
        label: idx === 0 ? `${svc.id}·推荐` : svc.id,
        primary: idx === 0,
        ops: [
          {
            op: 'config.bind_repo',
            params: {
              service_id: svc.id,
              field: 'keywords',
              value: matchValue,
              resume_after_bind: resumeAfterBind,
            },
          },
        ],
      }));
      buttons.push({ id: 'close', label: '关闭', action: 'dismiss' });

      session.stage = 'spec_review';
      const chooseCard = this.runInTx(() => {
        this.persistSession(session, 'awaiting_decision', {
          pinned_tickets: pinnedList,
          implementation_owner: null,
          pending_work: null,
        });
        return this.ports.upsertCard({
          thread_key: session.threadKey,
          job_id: jobId,
          type: 'choose',
          channel: 'decide',
          lines: [
            `【Spec·${truncate(spec.title, 14)}】ticket ${ticket.id} 未匹配到目标仓库`,
            `证据：未在 repos.yaml 匹配到 ${matchValue}（拒绝静默回退默认仓库）`,
            '已做：已暂停实现阶段，绑定仓库后将自动续跑',
            '因为：每个 ticket 必须明确归属目标代码库',
          ],
          buttons,
          detail: {
            scenario: 's5_spec',
            spec_stage: 'spec_review',
            spec_markdown: effectiveMarkdown,
            resume_after_bind: resumeAfterBind,
          },
        });
      });
      return {
        ok: false,
        outcome: 'failed',
        status: 'unmatched_repo',
        card: chooseCard,
        error: `unresolved_ticket_service:${ticket.id}`,
      };
    }

    session.completedTicketIds = session.completedTicketIds ?? [];
    session.completedTicketKeys = session.completedTicketKeys ?? [];
    session.repoProgress = session.repoProgress ?? {};
    // Additional S5 restart gap: atomically commit `stage = 'implementing'`, `pinned_tickets`,
    // `implementation_owner = jobId`, and `pending_work: null` in ONE transaction BEFORE starting implementation!
    this.runInTx(() => {
      session.stage = 'implementing';
      this.persistSession(session, 'running', {
        pinned_tickets: pinnedList,
        implementation_owner: jobId,
        pending_work: null,
      });
    });

    const baseBranch = this.repos.defaults.base_branch || 'main';
    const worktreeRoot = expandHomePath(this.repos.defaults.worktree_root);
    let lastThread = session.codexThread;

    // P0-12: Group workspaces strictly by CANONICAL repository path (`realpathSync`)!
    const repoWorkspaces = new Map<string, PersistedRepoWorkspaceProgress>(
      Object.entries(session.repoProgress),
    );
    // R4-17: Reconcile saved workspaces strictly against the currently approved `resolvedTickets` plan!
    const activeRepoKeys = new Set(resolvedTickets.map((r) => r.repoKey));

    const invalidateRepoWorkspace = (rk: string, existingWs: PersistedRepoWorkspaceProgress): void => {
      const invalidatedIds = new Set(existingWs.completedTicketIds);
      const invalidatedKeys = new Set(existingWs.completedTicketKeys ?? []);
      session.completedTicketIds = (session.completedTicketIds ?? []).filter((id) => !invalidatedIds.has(id));
      session.completedTicketKeys = (session.completedTicketKeys ?? []).filter((k) => !invalidatedKeys.has(k));
      repoWorkspaces.delete(rk);
      if (session.repoProgress) delete session.repoProgress[rk];
      this.persistSession(session, 'running', { pinned_tickets: pinnedList });
    };

    // Prune any persisted workspace for a repo removed from the currently approved plan (e.g. after drift/reapproval)
    for (const [rk, existingWs] of [...repoWorkspaces.entries()]) {
      if (!activeRepoKeys.has(rk)) {
        invalidateRepoWorkspace(rk, existingWs);
      }
    }

    // R3-20 / R4-16 / R4-17: Verify/restore EVERY active persisted repo workspace BEFORE deciding which tickets can be skipped,
    // and safely backfill `completedTicketKeys` for upgraded legacy Round 4 workspaces (`completedTicketKeys === undefined`)!
    for (const [rk, existingWs] of [...repoWorkspaces.entries()]) {
      if ((existingWs.completedTicketKeys?.length ?? 0) > 0 || existingWs.completedTicketIds.length > 0) {
        const res = await this.verifyOrRestoreRepoWorkspace(existingWs, session);
        if (!res.ok) {
          invalidateRepoWorkspace(rk, existingWs);
          continue;
        }
        let dirtyMeta = res.relocated;
        // R4-17: Upgrade legacy Round 4 workspace (has `completedTicketIds` but no `completedTicketKeys` array yet)
        if (existingWs.completedTicketKeys === undefined && existingWs.completedTicketIds.length > 0) {
          const legacyIdCounts = new Map<string, number>();
          for (const id of existingWs.completedTicketIds) {
            legacyIdCounts.set(id, (legacyIdCounts.get(id) ?? 0) + 1);
          }
          const backfilledKeys: string[] = [];
          for (const rt of resolvedTickets) {
            if (rt.repoKey !== rk) continue;
            if (legacyIdCounts.get(rt.ticket.id) !== 1) continue;
            // Verify ticket content has NOT changed compared to previously saved spec/pinned ticket
            const prevMatch =
              previousPinnedTickets.find((p) => p.id === rt.ticket.id) ??
              previousSpecTickets.find((t) => t.id === rt.ticket.id);
            if (
              prevMatch &&
              (prevMatch.title !== rt.ticket.title ||
                prevMatch.description !== rt.ticket.description ||
                prevMatch.seam !== rt.ticket.seam)
            ) {
              continue;
            }
            backfilledKeys.push(rt.completionKey);
            if (!session.completedTicketKeys.includes(rt.completionKey)) {
              session.completedTicketKeys.push(rt.completionKey);
            }
          }
          existingWs.completedTicketKeys = backfilledKeys;
          dirtyMeta = true;
        }
        if (dirtyMeta) {
          session.repoProgress[rk] = existingWs;
          this.persistSession(session, 'running', { pinned_tickets: pinnedList });
        }
      }
    }

    for (const { ticket, service, repoKey, completionKey } of resolvedTickets) {
      let ws = repoWorkspaces.get(repoKey);

      // R4-17: Skip ONLY when exact content+repo `completionKey` is recorded in BOTH session & workspace!
      const wsKeys = ws?.completedTicketKeys ?? [];
      if (ws && session.completedTicketKeys.includes(completionKey) && wsKeys.includes(completionKey)) {
        const res = await this.verifyOrRestoreRepoWorkspace(ws, session);
        if (res.ok) {
          if (res.relocated) {
            session.repoProgress[repoKey] = ws;
            this.persistSession(session, 'running', { pinned_tickets: pinnedList });
          }
          continue;
        }
        invalidateRepoWorkspace(repoKey, ws);
        ws = undefined;
      }

      if (ws) {
        // R3-20 / R4-16: Ensure existing workspace is cleanly at its verified `ws.headSha` before next ticket!
        const res = await this.verifyOrRestoreRepoWorkspace(ws, session);
        if (!res.ok) {
          invalidateRepoWorkspace(repoKey, ws);
          ws = undefined;
        } else if (res.relocated) {
          session.repoProgress[repoKey] = ws;
          this.persistSession(session, 'running', { pinned_tickets: pinnedList });
        }
      }

      if (!ws || !existsSync(ws.worktreePath)) {
        const repoPath = repoKey;
        const repoTag = sanitizeId(service.id);
        const wtPath = join(worktreeRoot, `${jobId}-${repoTag}`);
        const specBranchHash = createHash('sha256').update(`${jobId}:${repoTag}`).digest('hex').slice(0, 8);
        const branch = `spy/spec-${repoTag}-${specBranchHash}`;

        await this.worktree.fetch(repoPath);
        await this.worktree.create(repoPath, wtPath, baseBranch, branch);
        const repoBaseSha = await this.worktree.headSha(wtPath, 'HEAD');

        ws = {
          repoKey,
          serviceId: service.id,
          repoPath,
          worktreePath: wtPath,
          branch,
          baseBranch,
          repoBaseSha,
          headSha: repoBaseSha,
          prTitle: `feat(${service.id}): ${spec.title}`,
          prBody: '',
          prSummary: truncate(spec.summary || spec.title, 24),
          judgments: [],
          completedTicketIds: [],
          completedTicketKeys: [],
        };
        repoWorkspaces.set(repoKey, ws);
        session.repoProgress[repoKey] = ws;
        this.persistSession(session, 'running', { pinned_tickets: pinnedList });
      }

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
        episodeKey: `${session.threadKey}:${ticket.id}`,
        scenario: 's5_spec',
        threadKey: session.threadKey,
        service,
        worktreePath: ws.worktreePath,
        branchName: ws.branch,
        baseBranch,
        specContext: `# Approved Spec\n${effectiveMarkdown}\n\n## Current Ticket (${ticket.id})\n${ticket.title}\n${ticket.description}`,
        diagnose: syntheticDiag,
        initialCodexThread: lastThread,
        extraSkills: ['implement-spec'],
      });

      lastThread = bp.codexThread ?? lastThread;
      const ticketReviewedTree = bp.reviewedTreeSha ?? bp.candidateTreeSha;

      if (!bp.ok || !bp.pr || !bp.diffStat || !bp.commitSha || !ticketReviewedTree) {
        const errMsg = bp.failureReason ?? '实现失败';
        session.codexThread = lastThread;
        const failCard = this.runInTx(() => {
          this.persistSession(session, 'reported', { error: errMsg });
          return this.ports.upsertCard({
            thread_key: session.threadKey,
            job_id: jobId,
            type: 'report',
            channel: 'decide',
            lines: [
              `🧾 【Spec·${truncate(spec.title, 14)}】${ticket.id} 未能在 2 轮内通过`,
              `证据：${truncate(errMsg, 68)}`,
              `已做：已完成 ${session.completedTicketKeys?.length ?? 0}/${resolvedTickets.length} 个 ticket，保留 worktree`,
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
              spec_stage: 'implementing',
              worktree_path: ws.worktreePath,
              spec_markdown: effectiveMarkdown,
              evidence: [errMsg],
            },
          });
        });
        return {
          ok: false,
          outcome: 'failed',
          status: 'report',
          card: failCard,
          worktreePath: ws.worktreePath,
          error: errMsg,
        };
      }

      const prevReviewedTree = ws.reviewedTreeSha;
      const ticketGateFp = serviceGateFingerprint(service);
      ws.headSha = bp.commitSha;
      ws.reviewedTreeSha = ticketReviewedTree;
      if (prevReviewedTree && prevReviewedTree === ticketReviewedTree) {
        const merged = new Set(ws.reviewedGateFingerprints ?? []);
        merged.add(ticketGateFp);
        ws.reviewedGateFingerprints = [...merged].sort();
      } else {
        ws.reviewedGateFingerprints = [ticketGateFp];
      }
      ws.prTitle = bp.pr.title;
      ws.prSummary = bp.pr.summary;
      ws.prBody = ws.prBody ? `${ws.prBody}\n\n### ${ticket.id}: ${ticket.title}\n${bp.pr.body}` : bp.pr.body;
      ws.judgments.push(...bp.reviewJudgments);
      ws.completedTicketIds.push(ticket.id);
      ws.completedTicketKeys = ws.completedTicketKeys ?? [];
      ws.completedTicketKeys.push(completionKey);
      session.completedTicketIds.push(ticket.id);
      session.completedTicketKeys.push(completionKey);
      session.repoProgress[repoKey] = ws;
      session.codexThread = lastThread;
      this.persistSession(session, 'running', { pinned_tickets: pinnedList });
    }

    // R4-05: Render EVERY deliverable STRICTLY from its saved immutable `repoBaseSha` and verified
    // `reviewedTreeSha` (NEVER live checkout `diffStatSince`!), verifying `headSha^{tree} === reviewedTreeSha`!
    const deliverables: DeliverableSpec[] = [];
    const prOps: ExecutionOp[] = [];
    let totalFiles = 0;
    let totalInsertions = 0;
    let totalDeletions = 0;
    const allJudgments: string[] = [];
    const combinedDiffs: string[] = [];
    const artifactsDir = this.ensureSpecArtifactsDir(jobId);

    for (const [rk, ws] of repoWorkspaces.entries()) {
      // R4-17: Package ONLY repositories in the currently approved plan (`activeRepoKeys`)!
      if (!activeRepoKeys.has(rk)) continue;
      let committedTreeSha = '';
      try {
        committedTreeSha = await this.worktree.headSha(ws.worktreePath, `${ws.headSha}^{tree}`);
      } catch {
        committedTreeSha = '';
      }

      const repoServices: ServiceConfig[] = [];
      const seenServiceIds = new Set<string>();
      for (const r of resolvedTickets) {
        if (r.repoKey !== rk) continue;
        if (seenServiceIds.has(r.service.id)) continue;
        seenServiceIds.add(r.service.id);
        repoServices.push(r.service);
      }
      const requiredGateFingerprints = [
        ...new Set(repoServices.map((s) => serviceGateFingerprint(s))),
      ].sort();
      const needsGateCoverageCheck =
        repoServices.length > 1 || Array.isArray(ws.reviewedGateFingerprints);
      const hasAllRequiredGates = (covered: string[] | undefined): boolean => {
        if (!needsGateCoverageCheck) return true;
        const set = new Set(covered ?? []);
        return requiredGateFingerprints.every((fp) => set.has(fp));
      };

      // R4-17: Revalidate committed tree whenever:
      // 1. `!ws.reviewedTreeSha` (Round 4 `608088b` checkpoint missing `reviewedTreeSha`), OR
      // 2. `ws.reviewedTreeSha === committedTreeSha` yet gate coverage across ALL services sharing `rk`
      //    cannot be established (e.g. Round 7 `107103c` shared-repo checkpoint persisted without
      //    `reviewedGateFingerprints`, or multi-service repo where a later ticket changed the tree)!
      let revalidationFailure: string | undefined;
      const needsRevalidation =
        Boolean(committedTreeSha) &&
        (!ws.reviewedTreeSha ||
          (ws.reviewedTreeSha === committedTreeSha &&
            !hasAllRequiredGates(ws.reviewedGateFingerprints)));
      if (needsRevalidation) {
        const primaryService = repoServices[0];
        if (primaryService) {
          const serviceIdsLabel = repoServices.map((s) => s.id).join(', ');
          const reval = await this.fixRunner.revalidateCommittedTree({
            jobId,
            episodeKey: `${session.threadKey}:revalidate:${ws.serviceId}`,
            scenario: 's5_spec',
            threadKey: session.threadKey,
            service: primaryService,
            services: repoServices,
            worktreePath: ws.worktreePath,
            branchName: ws.branch,
            baseBranch: ws.baseBranch,
            baseSha: ws.repoBaseSha,
            commitSha: ws.headSha,
            specContext: `# Approved Spec\n${effectiveMarkdown}\n\n## Revalidated Legacy Workspace (${serviceIdsLabel})`,
            rootCause: spec.summary || spec.title,
            seam: spec.seams[0] ?? 'spec seam',
          });
          if (reval.ok && reval.reviewedTreeSha === committedTreeSha) {
            ws.reviewedTreeSha = committedTreeSha;
            ws.reviewedGateFingerprints = requiredGateFingerprints;
            ws.judgments.push(...reval.judgments);
            session.repoProgress[rk] = ws;
            this.persistSession(session, 'running', { pinned_tickets: pinnedList });
          } else {
            revalidationFailure = reval.failureReason ?? '升级复验未通过';
          }
        }
      }

      if (
        Boolean(revalidationFailure) ||
        !ws.reviewedTreeSha ||
        committedTreeSha !== ws.reviewedTreeSha ||
        !hasAllRequiredGates(ws.reviewedGateFingerprints)
      ) {
        const errMsg =
          revalidationFailure ??
          `交付物树校验失败 (${ws.serviceId}): committed tree ${committedTreeSha || 'missing'} !== reviewed tree ${ws.reviewedTreeSha ?? 'missing'}`;
        session.codexThread = lastThread;
        const failCard = this.runInTx(() => {
          this.persistSession(session, 'reported', { error: errMsg });
          return this.ports.upsertCard({
            thread_key: session.threadKey,
            job_id: jobId,
            type: 'report',
            channel: 'decide',
            lines: [
              `🧾 【Spec·${truncate(spec.title, 14)}】已评审树校验不一致`,
              `证据：${truncate(errMsg, 68)}`,
              '已做：已中止 PR 卡片发布，防止交付未经评审的代码树',
              '最小诉求：请检查 worktree 提交记录后在终端接手',
              '因为：commit tree 与双轴评审记录不匹配',
            ],
            buttons: [
              { id: 'handoff', label: '在终端接手', primary: true, action: 'handoff_terminal' },
              { id: 'close', label: '关闭', action: 'dismiss' },
            ],
            codex_thread: lastThread,
            detail: {
              scenario: 's5_spec',
              spec_stage: 'implementing',
              worktree_path: ws.worktreePath,
              spec_markdown: effectiveMarkdown,
              evidence: [errMsg],
            },
          });
        });
        return {
          ok: false,
          outcome: 'failed',
          status: 'report',
          card: failCard,
          worktreePath: ws.worktreePath,
          error: errMsg,
        };
      }

      const fullStat = await this.worktree.diffTrees(ws.worktreePath, ws.repoBaseSha, ws.reviewedTreeSha);

      // Write PR body into spec artifacts dir (outside worktree so checkout stays clean!)
      const bodyFile = join(artifactsDir, `${sanitizeId(ws.serviceId)}.spy-pr-body.md`);
      writeFileSync(bodyFile, ws.prBody, 'utf8');

      const deliverable: DeliverableSpec = {
        service_id: ws.serviceId,
        repo_path: ws.repoPath,
        worktree_path: ws.worktreePath,
        branch: ws.branch,
        base_branch: ws.baseBranch,
        head_sha: ws.headSha,
        base_sha: ws.repoBaseSha,
        reviewed_tree_sha: ws.reviewedTreeSha,
        diff_stat: {
          files: fullStat.files,
          insertions: fullStat.insertions,
          deletions: fullStat.deletions,
        },
        diff: fullStat.diff,
        pr_title: ws.prTitle,
        pr_body: ws.prBody,
      };
      deliverables.push(deliverable);

      totalFiles += fullStat.files;
      totalInsertions += fullStat.insertions;
      totalDeletions += fullStat.deletions;
      allJudgments.push(...ws.judgments);
      combinedDiffs.push(`# Repo: ${ws.serviceId} (${ws.branch})\n${fullStat.diff}`);

      prOps.push({
        op: 'git.draft_pr',
        grant_kind: 'git.draft_pr',
        target: ws.serviceId,
        params: {
          service_id: ws.serviceId,
          repo_path: ws.repoPath,
          worktree_path: ws.worktreePath,
          branch: ws.branch,
          base_branch: ws.baseBranch,
          head_sha: ws.headSha,
          base_sha: ws.repoBaseSha,
          reviewed_tree_sha: ws.reviewedTreeSha,
          title: ws.prTitle,
          body: ws.prBody,
          body_file: bodyFile,
        },
      });
    }

    const primaryDeliverable = deliverables[0]!;
    session.stage = 'pr_ready';
    session.codexThread = lastThread;

    const prLabel = deliverables.length > 1 ? `提 ${deliverables.length} 个 PR` : '提 PR';
    const prCard = this.runInTx(() => {
      this.persistSession(session, 'awaiting_decision', { deliverables, pinned_tickets: pinnedList });
      return this.ports.upsertCard({
        thread_key: session.threadKey,
        job_id: jobId,
        type: 'ready',
        channel: 'decide',
        lines: [
          `【Spec·${truncate(spec.title, 14)}】${truncate(spec.summary || primaryDeliverable.pr_title, 20)}`,
          `证据：${resolvedTickets.length} 个 ticket / ${deliverables.length} 个仓库红→绿 · Review 0 硬伤`,
          '已做：implement-spec + TDD + 双轴评审 + PR 正文就绪',
          `diff：${totalFiles} 文件 +${totalInsertions}/-${totalDeletions}`,
          '因为：S5 触点③ · 点击即可推分支建 Draft PR',
        ],
        buttons: [
          {
            id: 'pr',
            label: prLabel,
            primary: true,
            ops: prOps,
          },
          { id: 'diff', label: '看 diff', action: 'open_detail' },
          { id: 'drop', label: '丢弃', action: 'dismiss' },
        ],
        links: { diff: `/cards/${encodeURIComponent(session.threadKey)}` },
        codex_thread: lastThread,
        detail: {
          scenario: 's5_spec',
          spec_stage: 'pr_ready',
          service_id: primaryDeliverable.service_id,
          repo_path: primaryDeliverable.repo_path,
          worktree_path: primaryDeliverable.worktree_path,
          branch: primaryDeliverable.branch,
          base_branch: primaryDeliverable.base_branch,
          candidate_sha: primaryDeliverable.head_sha,
          base_sha: primaryDeliverable.base_sha,
          deliverables,
          spec_markdown: effectiveMarkdown,
          diff: combinedDiffs.join('\n\n'),
          diff_stat: {
            files: totalFiles,
            insertions: totalInsertions,
            deletions: totalDeletions,
          },
          review_judgments: allJudgments,
          freshness: {
            repo_path: primaryDeliverable.repo_path,
            worktree_path: primaryDeliverable.worktree_path,
            branch: primaryDeliverable.branch,
            base_branch: primaryDeliverable.base_branch,
            main_head_sha: primaryDeliverable.base_sha,
            candidate_sha: primaryDeliverable.head_sha,
          },
        },
      });
    });

    return {
      ok: true,
      outcome: 'ok',
      status: 'pr_ready',
      card: prCard,
      worktreePath: primaryDeliverable.worktree_path,
      deliverables,
    };
  }
}
