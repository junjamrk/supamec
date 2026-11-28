import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  Card,
  CardButton,
  CardChannel,
  CardDetail,
  CardType,
  CodexExecOptions,
  CodexExecResult,
  CodexResumeOptions,
  CodexRunnerPort,
  CommandResult,
  CommandRunner,
  JobRecord,
  MeetingRecord,
  ReposConfig,
  ServiceConfig,
  TriggersConfig,
  WaitRecord,
  WhisperEntry,
  WorktreePort,
} from '../src/types.js';
import {
  CodexRunner,
  createDefaultCommandRunner,
  extractAgentText,
  extractThreadId,
  isInsideGitRepo,
  streamCodexResume,
} from '../src/runner/codex.js';
import { GitWorktreeManager } from '../src/runner/worktree.js';
import {
  FeishuNotifier,
  formatLedgerOutcomeLabel,
  renderFeishuCardJson,
  type FeishuClientLike,
} from '../src/notify.js';
import {
  FeishuSensor,
  extractLarkPagination,
  parseSocAlertMessage,
  type IncomingReplyEvent,
  type ParsedMeegoPush,
  type ParsedSocAlert,
} from '../src/sensors/feishu.js';
import { LarkWsSensor, extractMeetingEventIds } from '../src/sensors/lark-ws.js';
import { ClockSensor, addWorkHours } from '../src/sensors/clock.js';
import {
  ReplyJobRunner,
  normalizeTodoDue,
  resolveLarkAssignee,
  resolveLarkDueDate,
  type ReplySchemaOutput,
} from '../src/jobs/reply.js';
import {
  FixJobRunner,
  executeParameterizedCommand,
  isTestFilePath,
  parseMeegoContextOutput,
  validateGreenTestExecution,
  validateRedTestFailure,
  validateReviewAxisResult,
  type DiagnoseOutput,
  type GreenFixOutput,
  type PrPackageOutput,
  type RedTestOutput,
  type ReviewAxisOutput,
} from '../src/jobs/fix.js';
import {
  SpecJobRunner,
  canonicalRepoPath,
  normalizeUniqueSpecTickets,
  ticketCompletionKey,
  type GrillRoundOutput,
  type PinnedSpecTicket,
  type SpecPackageOutput,
} from '../src/jobs/spec.js';
import {
  MeetingJobRunner,
  estimateTokens,
  type EarSpawnArgs,
  type MeetingDigestOutput,
} from '../src/jobs/meeting.js';

// ─── Shared Test Helpers ───

const HERMETIC_GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

function extractPinnedApproveArgs(card: Card): {
  pinnedTickets: PinnedSpecTicket[];
  approvedSpecMarkdown: string;
  hasOpPlan: boolean;
} {
  const op = card.buttons.find((b) => b.id === 'approve_spec')?.ops?.[0];
  const pinnedTickets = (op?.params.pinned_tickets ?? op?.params.tickets) as PinnedSpecTicket[];
  const approvedSpecMarkdown = String(op?.params.spec_markdown ?? card.detail.spec_markdown ?? '');
  return {
    pinnedTickets,
    approvedSpecMarkdown,
    hasOpPlan: Array.isArray(pinnedTickets),
  };
}

function createHermeticCommandRunner(): CommandRunner {
  const base = createDefaultCommandRunner();
  return {
    run(cmd, args, opts = {}) {
      return base.run(cmd, args, {
        ...opts,
        env: {
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          NODE_TEST_CONTEXT: undefined,
          ...(opts.env ?? {}),
        },
      });
    },
  };
}

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `aiu-spy-${prefix}-`));
}

function createTempGitRepo(rootDir: string, files: Record<string, string>, name = 'repo'): string {
  const repoDir = join(rootDir, name);
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repoDir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  execFileSync('git', ['add', '-A'], { cwd: repoDir, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
  return repoDir;
}

class InMemoryCardStore {
  readonly cards = new Map<string, Card>();
  readonly upsertHistory: Card[] = [];
  readonly collapses: Array<{ threadKey: string; reason: string }> = [];

  upsert(input: {
    thread_key: string;
    job_id?: string | null;
    type: CardType;
    channel: CardChannel;
    lines: string[];
    buttons: CardButton[];
    links?: Record<string, string>;
    codex_thread?: string | null;
    detail?: CardDetail;
  }): Card {
    const prev = this.cards.get(input.thread_key);
    const card: Card = {
      thread_key: input.thread_key,
      job_id: input.job_id ?? prev?.job_id ?? null,
      type: input.type,
      channel: input.channel,
      lines: input.lines.slice(0, 5),
      buttons: input.buttons.slice(0, 3),
      links: input.links ?? {},
      codex_thread: input.codex_thread ?? prev?.codex_thread ?? null,
      payload_sha: `sha_${this.upsertHistory.length + 1}`,
      state: 'open',
      feishu_msg_id: prev?.feishu_msg_id ?? null,
      grant_offer: false,
      detail: input.detail ?? {},
      updated_at: Date.now(),
    };
    this.cards.set(input.thread_key, card);
    this.upsertHistory.push(structuredClone(card));
    return card;
  }

  collapse(threadKey: string, reason: string): void {
    this.collapses.push({ threadKey, reason });
    const existing = this.cards.get(threadKey);
    if (existing) {
      existing.state = 'collapsed';
      existing.detail.collapse_reason = reason;
    }
  }

  get(threadKey: string): Card | null {
    return this.cards.get(threadKey) ?? null;
  }

  getByJobId(jobId: string): Card | null {
    for (const c of this.cards.values()) {
      if (c.job_id === jobId) return c;
    }
    return null;
  }
}

function makeBaseTriggers(): TriggersConfig {
  return {
    active_hours: { workday: '09:00-21:00', p0_only_outside: true, timezone: 'Asia/Shanghai' },
    feishu: {
      app_profile: 'aiu-spy',
      self_user_id: 'ou_me',
      poll_interval_s: 20,
      at_me_sweep_s: 120,
      vip_feed_group: 'VIP',
      boss: ['ou_boss'],
      star_to_handoff: true,
      ignore: { bots: true, muted: true, patterns: ['^收到$', '^好的?$'] },
    },
    soc: {
      chats: ['oc_soc_alert'],
      parser: {
        rule_id: '规则[:：]\\s*(\\S+)',
        service: '服务[:：]\\s*(\\S+)',
        error: '错误[:：]\\s*(.+)',
        recovered: '已恢复|RESOLVED',
      },
      fingerprint: ['rule_id', 'service', 'error_class', 'top_frame'],
      group_wait_s: 45,
      cooldown_min: 60,
      p0: { rule_prefix: ['RC_BLOCK_'], rate_per_min_gte: 100 },
    },
    meego: {
      push_sender: 'Meego',
      url_regex: 'https://meego\\.feishu\\.cn/\\S+/(issue|story)/detail/(\\d+)',
      only_assigned_to_me: true,
      skip_if_human_activity: true,
      reconcile_min: 10,
      user_key: 'user_me',
      requester_email: 'me@example.com',
    },
    meeting: {
      preload_min: 10,
      apps: ['Lark', 'Feishu', 'zoom.us'],
      my_names: ['我'],
      grill: {
        cadence_s: 15,
        max_per_min: 1,
        max_per_hour: 8,
        topic_cooldown_min: 3,
        min_conf: 0.8,
        max_latency_s: 5,
      },
    },
    delivery: {
      interrupt_remote: 'feishu',
      mac_idle_s: 60,
      interrupt_per_workday: 3,
      calibrate_days: 3,
      calibrate_min_samples: 10,
    },
    waits: { reply_timeout_workhours: 4, nudge_once: true },
    grants: {
      offer_after_unedited: 5,
      ttl_days: 30,
      daily_cap: 10,
      allowed: ['feishu.simple_reply', 'meego.comment', 'todo.create', 'git.draft_pr'],
    },
    budget: { codex_runs_per_day: 150, lanes: { reply: 2, fix: 2, grill: 1 } },
    server: { bind: '127.0.0.1:7788', tailscale_serve: false },
  };
}

function makeReposConfig(repoDir: string, worktreeRoot: string, extraServices: ServiceConfig[] = []): ReposConfig {
  const checkoutService: ServiceConfig = {
    id: 'checkout-web',
    repo: repoDir,
    match: {
      soc_rules: ['RC_BLOCK_*', 'RC_FREQ_*'],
      alert_services: ['risk.gateway.api'],
      meego_modules: ['下单页'],
      keywords: ['白屏', 'sku'],
    },
    test_cmd: 'node --test test/*.test.mjs',
    focused_test_cmd: 'node --test {{file}}',
    lint_cmd: 'node -e "process.exit(0)"',
    mitigations: [
      { id: 'revert', label: '回滚 {{commit}}', kind: 'revert_pr' },
      { id: 'allowlist', label: '临时白名单', cmd: 'echo allowlist {{rule_id}}' },
    ],
    skills: ['diagnosing-bugs', 'tdd', 'code-review', 'pr'],
    meego: { on_pr: { comment: true, transition: '待验证', transition_enabled: false } },
  };

  return {
    version: 1,
    defaults: {
      base_branch: 'main',
      worktree_root: worktreeRoot,
      max_fix_rounds: 2,
      stall_timeout_s: 300,
      pr_create: 'echo pr create {{title}}',
      pr_ready: 'echo pr ready {{pr_id}}',
    },
    services: [checkoutService, ...extraServices],
  };
}

// ─── 1. CodexRunner: SKILL.md inlining, P0-05 disableRetry, P0-08 --skip-git-repo-check, P2-02 UTF-8 & stream dedup ───

test('CodexRunner inlines SKILL.md, enforces disableRetry & --skip-git-repo-check, decodes split UTF-8, and avoids double streaming', async () => {
  const tmp = createTempDir('codex');
  try {
    const skillDir = join(tmp, 'skills', 'grill-with-docs');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: grill-with-docs\ndisable-model-invocation: true\n---\nAlways ask high-leverage questions.',
      'utf8',
    );

    const runner = new CodexRunner({ skillsDir: join(tmp, 'skills') });
    const inlined = runner.inlineSkills('User task prompt', ['grill-with-docs']);
    assert.match(inlined, /<inlined_skill name="grill-with-docs">/);
    assert.match(inlined, /disable-model-invocation: true/);
    assert.match(inlined, /Always ask high-leverage questions\./);

    assert.equal(extractThreadId({ type: 'thread.started', thread_id: 'th_123' }), 'th_123');
    assert.equal(extractThreadId({ session_id: 'sess_456' }), 'sess_456');
    assert.deepEqual(
      extractAgentText({ type: 'item.completed', item: { type: 'agent_message', text: '{"ok":true}' } }),
      { text: '{"ok":true}', isDelta: false },
    );

    // P0-08: Non-Git os.tmpdir() automatically injects --skip-git-repo-check on exec, resume, and streamCodexResume
    assert.equal(isInsideGitRepo(tmp), false);
    const capturedArgvs: string[][] = [];
    const argvRunner = new CodexRunner({
      codexBin: process.execPath,
      spawnFn: (_cmd, args, options) => {
        capturedArgvs.push([...args]);
        return spawn(
          process.execPath,
          [
            '-e',
            'console.log(JSON.stringify({type:"thread.started",thread_id:"th_utf8"}));console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"你好世界"}}));',
          ],
          options,
        );
      },
    });
    await argvRunner.exec({ cwd: tmp, sandbox: 'read-only', prompt: 'hi' });
    await argvRunner.resume({ threadId: 'th_utf8', cwd: tmp, prompt: 'continue' });
    const streamedChunks: string[] = [];
    await streamCodexResume('th_utf8', 'next', tmp, (c) => streamedChunks.push(c), { runner: argvRunner });

    assert.ok(capturedArgvs[0]?.includes('--skip-git-repo-check'), 'exec in non-git dir must add --skip-git-repo-check');
    assert.ok(capturedArgvs[1]?.includes('--skip-git-repo-check'), 'resume in non-git dir must add --skip-git-repo-check');
    assert.ok(capturedArgvs[2]?.includes('--skip-git-repo-check'), 'streamCodexResume in non-git dir must add --skip-git-repo-check');

    // P2-02: Completed-only stream MUST emit assistant text ONCE (never duplicated with rawText!)
    assert.deepEqual(streamedChunks, ['你好世界'], 'completed-only stream must not emit rawText twice');

    // P2-02: Multibyte UTF-8 Chinese characters split across arbitrary stdout byte chunks decode without U+FFFD!
    const utf8SplitRunner = new CodexRunner({
      codexBin: process.execPath,
      spawnFn: (_cmd, _args, options) => {
        const script = [
          'const line = JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"中文分片测试成功"}}) + "\\n";',
          'const buf = Buffer.from(line, "utf8");',
          'for (let i = 0; i < buf.length; i += 2) { process.stdout.write(buf.subarray(i, i + 2)); }',
        ].join('');
        return spawn(process.execPath, ['-e', script], options);
      },
    });
    const utf8Res = await utf8SplitRunner.exec({ cwd: tmp, sandbox: 'read-only', prompt: 'test' });
    assert.equal(utf8Res.ok, true);
    assert.equal(utf8Res.rawText, '中文分片测试成功');
    assert.equal(utf8Res.rawText.includes('\uFFFD'), false, 'split UTF-8 chunks must not produce replacement chars');

    // Stall watchdog: default retries once (2 attempts), disableRetry=true retries 0 times (1 attempt)!
    let defaultAttempts = 0;
    const stallRunner = new CodexRunner({
      codexBin: process.execPath,
      defaultStallTimeoutMs: 100,
      spawnFn: (_cmd, _args, options) => {
        defaultAttempts++;
        return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], options);
      },
    });
    const res1 = await stallRunner.exec({ cwd: tmp, sandbox: 'read-only', prompt: 'hi', maxRetries: 1 });
    assert.equal(res1.timedOut, true);
    assert.equal(defaultAttempts, 2);

    defaultAttempts = 0;
    const res2 = await stallRunner.resume({
      threadId: 'th_1',
      cwd: tmp,
      prompt: 'green',
      disableRetry: true,
    });
    assert.equal(res2.timedOut, true);
    assert.equal(defaultAttempts, 1, 'disableRetry=true must NOT retry stalled workspace-write run');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 2. GitWorktreeManager: P0-04 changedFilesSince/diffStatSince + P1-03 createRevertBranch ───

test('GitWorktreeManager supports changedFilesSince (commits/renames/untracked), diffStatSince with untracked content, rebaseDryRun, and createRevertBranch', async () => {
  const tmp = createTempDir('wt');
  try {
    const repo = createTempGitRepo(tmp, {
      'src/app.mjs': 'export const val = 1;\n',
      'src/old.mjs': 'export const oldName = true;\n',
    });
    // Add a second commit to revert later
    writeFileSync(join(repo, 'src/app.mjs'), 'export const val = 42;\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: repo, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'bad commit'], { cwd: repo, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
    const badSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, env: HERMETIC_GIT_ENV, encoding: 'utf8' }).trim();

    const mgr = new GitWorktreeManager(createHermeticCommandRunner());
    const wt1 = join(tmp, 'wt1');

    await mgr.fetch(repo);
    await mgr.create(repo, wt1, 'main', 'spy/test-branch');
    const baseSha = await mgr.headSha(wt1, 'HEAD');

    // Committed change + rename + untracked file
    writeFileSync(join(wt1, 'src/app.mjs'), 'export const val = 2;\n', 'utf8');
    await mgr.commitAll(wt1, 'committed prod change');
    execFileSync('git', ['mv', 'src/old.mjs', 'src/renamed.mjs'], { cwd: wt1, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
    mkdirSync(join(wt1, 'test'), { recursive: true });
    writeFileSync(join(wt1, 'test/new.test.mjs'), 'export const newlyAdded = 123;\n', 'utf8');

    const changedSince = await mgr.changedFilesSince(wt1, baseSha);
    assert.ok(changedSince.includes('src/app.mjs'), 'must catch committed change since baseSha');
    assert.ok(changedSince.includes('src/old.mjs'), 'must include old side of rename');
    assert.ok(changedSince.includes('src/renamed.mjs'), 'must include new side of rename');
    assert.ok(changedSince.includes('test/new.test.mjs'), 'must include untracked file');

    const statSince = await mgr.diffStatSince(wt1, baseSha);
    assert.ok(statSince.diff.includes('newlyAdded = 123'), 'diffStatSince must include full untracked file content for review');

    // P1-03: createRevertBranch creates clean separate worktree/branch and reverts target commit
    const revertWt = join(tmp, 'wt-revert');
    const { revertSha } = await mgr.createRevertBranch(repo, revertWt, 'main', 'spy/revert-bad', badSha);
    assert.equal(revertSha.length, 40);
    assert.equal(readFileSync(join(revertWt, 'src/app.mjs'), 'utf8'), 'export const val = 1;\n');

    await mgr.remove(repo, revertWt);
    await mgr.remove(repo, wt1);
    assert.equal(existsSync(wt1), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 3. FeishuNotifier (P1-20) & LarkWsSensor (P0-01) ───

test('FeishuNotifier renders URL deep links for open_detail/handoff & exact outcomes, and LarkWsSensor forwards payload_sha + patches failed outcome', async () => {
  const sentPatches: Array<{ path: { message_id: string }; data: { content: string } }> = [];

  const mockClient: FeishuClientLike = {
    im: {
      v1: {
        message: {
          async create() {
            return { code: 0, data: { message_id: 'om_bot_1' } };
          },
          async patch(payload) {
            sentPatches.push(payload);
            return { code: 0 };
          },
        },
      },
    },
  };

  const notifier = new FeishuNotifier({
    client: mockClient,
    userOpenId: 'ou_me',
    publicBaseUrl: 'https://spy.my-tailnet.ts.net',
  });

  const sampleCard: Card = {
    thread_key: 'soc:fp_1',
    job_id: 'job_1',
    type: 'ready',
    channel: 'interrupt',
    lines: ['line1', 'line2', 'line3', 'line4'],
    buttons: [
      { id: 'pr', label: '提 PR', primary: true, ops: [{ op: 'git.draft_pr', params: {} }] },
      { id: 'diff', label: '看 diff', action: 'open_detail' },
      { id: 'drop', label: '丢弃', action: 'dismiss' },
    ],
    links: {},
    codex_thread: 'th_1',
    payload_sha: 'sha_rev_42',
    state: 'open',
    feishu_msg_id: 'om_bot_1',
    grant_offer: false,
    detail: {},
    updated_at: Date.now(),
  };

  // P1-20: Decision button keeps callback with payload_sha; open_detail button renders as open_url deep link!
  const rendered = renderFeishuCardJson(sampleCard, 'https://spy.my-tailnet.ts.net') as {
    body: { elements: Array<{ tag: string; columns?: Array<{ elements: Array<Record<string, unknown>> }> }> };
  };
  const colSet = rendered.body.elements.find((e) => e.tag === 'column_set')!;
  assert.equal(colSet.columns?.length, 2);
  const btn0 = colSet.columns![0]!.elements[0]!;
  const btn1 = colSet.columns![1]!.elements[0]!;
  assert.equal((btn0.behaviors as Array<{ type: string }>)[0]?.type, 'callback');
  assert.equal((btn1.behaviors as Array<{ type: string }>)[0]?.type, 'open_url');
  assert.equal(btn1.url, 'https://spy.my-tailnet.ts.net/#card=soc%3Afp_1');

  // P1-20: All 5 outcome labels render accurately
  assert.equal(formatLedgerOutcomeLabel('ok'), '已完成 ✓');
  assert.equal(formatLedgerOutcomeLabel('failed'), '执行失败 ✗');
  assert.equal(formatLedgerOutcomeLabel('unknown'), '结果不确定 ⚠️');
  assert.equal(formatLedgerOutcomeLabel('undone'), '已撤销');
  assert.equal(formatLedgerOutcomeLabel('partial_undone'), '部分撤销');

  // P0-01 + P1-20: LarkWsSensor forwards payload_sha and patches failed outcome onto Feishu card
  let executedReq: unknown = null;
  const ws = new LarkWsSensor({
    executor: {
      async execute(req) {
        executedReq = req;
        return {
          ok: false,
          ledger_id: 'ldg_fail',
          outcome: 'failed',
          receipt: {},
          card: { ...sampleCard, state: 'done', detail: { last_outcome: 'failed' } },
          error: 'git push failed',
        };
      },
    },
    notifier,
  });

  const toast = ws.handleCardAction({
    open_message_id: 'om_bot_1',
    action: { value: { thread_key: 'soc:fp_1', choice: 'pr', payload_sha: 'sha_rev_42' } },
  });
  assert.deepEqual(toast, { toast: { type: 'info', content: '执行中…' } });

  await ws.flushPending();
  assert.deepEqual(executedReq, {
    thread_key: 'soc:fp_1',
    choice: 'pr',
    payload_sha: 'sha_rev_42',
    via: 'feishu',
  });
  assert.equal(sentPatches.length, 1);
  assert.match(sentPatches[0]!.data.content, /执行失败 ✗/);
  assert.doesNotMatch(sentPatches[0]!.data.content, /已完成 ✓/);
});

// ─── 4. FeishuSensor: P0-07 chat_mode/no-timestamp, P1-05 VIP & Freshness unavailable, P1-06 multi-wait & failed continuation, P2-03 retry ───

test('FeishuSensor normalizes chat_mode rows without timestamps, uses --feed-group-id/feed_id, matches multi-waits safely, returns unavailable freshness, and retries transient failures', async () => {
  const triggers = makeBaseTriggers();
  const cursors = new Map<string, string>();
  const routedReplies: IncomingReplyEvent[] = [];
  const vipArgsSeen: string[][] = [];
  let failOnce = true;
  const processedInDb = new Set<string>();

  // P0-07: Documented real `lark-cli im +chat-list` rows with `chat_mode` and NO timestamp!
  const mockCmd: CommandRunner = {
    async run(_cmd, args): Promise<CommandResult> {
      if (args.includes('+chat-list')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              items: [
                { chat_id: 'oc_p2p_doc', chat_mode: 'p2p', name: 'Alice' },
                { chat_id: 'oc_grp_doc', chat_mode: 'group', name: 'Eng Group' },
              ],
            },
          }),
          stderr: '',
        };
      }
      if (args.includes('+chat-messages-list')) {
        const chatId = args[args.indexOf('--chat-id') + 1];
        if (chatId === 'oc_p2p_doc') {
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                items: [
                  {
                    message_id: 'om_p2p_1',
                    chat_id: 'oc_p2p_doc',
                    sender: { id: 'ou_alice', sender_type: 'user', name: 'Alice' },
                    body: { content: JSON.stringify({ text: '线上接口超时怎么排查？' }) },
                    create_time: '1764210000000',
                  },
                ],
              },
            }),
            stderr: '',
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              items: [
                {
                  message_id: 'om_grp_1',
                  chat_id: 'oc_grp_doc',
                  sender: { id: 'ou_boss', sender_type: 'user', name: 'Boss' },
                  body: { content: JSON.stringify({ text: '什么时候能上线？' }) },
                  create_time: '1764210005000',
                },
              ],
            },
          }),
          stderr: '',
        };
      }
      if (args.includes('+feed-group-list')) {
        return {
          code: 0,
          stdout: JSON.stringify({ data: { items: [{ feed_group_id: 'fg_vip_99', name: 'VIP' }] } }),
          stderr: '',
        };
      }
      if (args.includes('+feed-group-list-item')) {
        vipArgsSeen.push([...args]);
        return {
          code: 0,
          stdout: JSON.stringify({ data: { items: [{ feed_id: 'oc_vip_feed_1' }] } }),
          stderr: '',
        };
      }
      return { code: 0, stdout: JSON.stringify({ data: { items: [] } }), stderr: '' };
    },
  };

  const sensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: mockCmd,
    ports: {
      getCursor: (k) => cursors.get(k) ?? null,
      setCursor: (k, v) => { cursors.set(k, v); },
      getWaitByChat: () => null,
      hasProcessedEvent: (id) => processedInDb.has(id),
      onSelfReply: () => {},
      onWaitReply: () => {},
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: async (m) => {
        // P2-03: Simulate transient failure on first attempt of om_p2p_1
        if (m.message_id === 'om_p2p_1' && failOnce) {
          failOnce = false;
          throw new Error('transient downstream error');
        }
        routedReplies.push(m);
        processedInDb.add(m.message_id);
      },
    },
  });

  // P1-05: VIP feed group uses `--feed-group-id` and reads `feed_id`
  await sensor.refreshVipFeedGroup();
  assert.ok(vipArgsSeen[0]?.includes('--feed-group-id'), 'must pass --feed-group-id');
  assert.ok(!vipArgsSeen[0]?.includes('--group-id'), 'must NOT pass --group-id');
  assert.ok(sensor.getVipIds().has('oc_vip_feed_1'), 'must read feed_id from feed group items');

  // P0-07 + P2-03: Poll 1 checks BOTH chats despite missing timestamps; om_p2p_1 fails transiently so cursor does NOT advance!
  const p1 = await sensor.pollChats();
  assert.equal(p1.chatsChecked, 2, 'must fetch unseen chats even with omitted last_message_time');
  assert.equal(routedReplies.length, 1, 'only group boss msg succeeded on poll 1');
  assert.equal(cursors.has('feishu:chat:oc_p2p_doc'), false, 'failed chat must not advance cursor');
  assert.equal(cursors.has('feishu:chat:oc_grp_doc'), true);

  // Poll 2 retries om_p2p_1 and succeeds!
  const p2 = await sensor.pollChats();
  assert.equal(p2.chatsChecked, 2);
  assert.equal(routedReplies.length, 2);
  assert.equal(routedReplies[1]?.chat_type, 'p2p');
  assert.equal(cursors.has('feishu:chat:oc_p2p_doc'), true);

  // P1-05: hasHumanReply returns `unavailable` on CLI error (NEVER swallows as false/fresh!)
  const failingSensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: { async run() { return { code: 1, stdout: '', stderr: 'network timeout' }; } },
    ports: {
      getCursor: () => null,
      setCursor: () => {},
      getWaitByChat: () => null,
      onSelfReply: () => {},
      onWaitReply: () => {},
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: () => {},
    },
  });
  const freshCheck = await failingSensor.hasHumanReply('oc_1', 'om_1');
  assert.equal(freshCheck.status, 'unavailable');

  // P1-06: 2 concurrent waits in 1 chat + failed continuation does not consume wait
  const activeWaits = new Map<string, WaitRecord>([
    [
      'job_w1',
      {
        job_id: 'job_w1',
        chat_id: 'oc_shared',
        after_msg_id: 'om_q1',
        deadline: Date.now() + 99999,
        nudged: 0,
        target_user: 'ou_u1',
        thread_id: 'omt_1',
        sent_at: 2000,
      },
    ],
    [
      'job_w2',
      {
        job_id: 'job_w2',
        chat_id: 'oc_shared',
        after_msg_id: 'om_q2',
        deadline: Date.now() + 99999,
        nudged: 0,
        target_user: 'ou_u2',
        thread_id: 'omt_2',
        sent_at: 2000,
      },
    ],
  ]);
  const waitMatches: string[] = [];
  let failContinuationOnce = true;

  const waitSensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: mockCmd,
    ports: {
      getCursor: () => null,
      setCursor: () => {},
      getWaitByChat: (cid) => [...activeWaits.values()].find((w) => w.chat_id === cid) ?? null,
      listWaitsByChat: (cid) => [...activeWaits.values()].filter((w) => w.chat_id === cid),
      consumeWait: (jobId) => { activeWaits.delete(jobId); },
      onSelfReply: () => {},
      onWaitReply: async (w, text) => {
        if (w.job_id === 'job_w2' && failContinuationOnce) {
          failContinuationOnce = false;
          throw new Error('continuation db busy');
        }
        waitMatches.push(`${w.job_id}:${text}`);
        return { finalized: true };
      },
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: () => {},
    },
  });

  // Bot message & older message (create_time < sent_at) MUST NOT match waits
  await waitSensor.processMessage({
    message_id: 'om_bot_noise',
    chat_id: 'oc_shared',
    sender_id: 'bot_1',
    sender_type: 'bot',
    text: 'bot alert',
    create_time: 3000,
  });
  await waitSensor.processMessage({
    message_id: 'om_old',
    chat_id: 'oc_shared',
    sender_id: 'ou_u1',
    text: 'old msg',
    create_time: 1000,
    thread_id: 'omt_1',
  });
  assert.equal(waitMatches.length, 0);
  assert.equal(activeWaits.size, 2);

  // Reply to thread 2 fails continuation -> wait MUST NOT be consumed & message MUST retry cleanly!
  await assert.rejects(
    waitSensor.processMessage({
      message_id: 'om_ans_2',
      chat_id: 'oc_shared',
      sender_id: 'ou_u2',
      text: '答案2',
      create_time: 3100,
      thread_id: 'omt_2',
    }),
    /continuation db busy/,
  );
  assert.equal(activeWaits.has('job_w2'), true, 'failed continuation must NOT consume wait');

  // Retry succeeds and consumes ONLY job_w2, leaving job_w1 active!
  await waitSensor.processMessage({
    message_id: 'om_ans_2',
    chat_id: 'oc_shared',
    sender_id: 'ou_u2',
    text: '答案2',
    create_time: 3100,
    thread_id: 'omt_2',
  });
  assert.deepEqual(waitMatches, ['job_w2:答案2']);
  assert.equal(activeWaits.has('job_w2'), false);
  assert.equal(activeWaits.has('job_w1'), true);
});

// ─── 5. S1 ReplyJobRunner: P1-05 freshness unavailable + P1-16 valid due/assignee ───

test('S1 ReplyJobRunner enforces freshness unavailable guard, resolves valid task --due, and handles ready/ask/later/collapse', async () => {
  const triggers = makeBaseTriggers();
  const store = new InMemoryCardStore();
  const fixedNow = new Date('2026-11-27T10:00:00+08:00').getTime();

  // P1-16 / R3-29 due/assignee helper tests (lark-cli 1.0.50-valid formats: YYYY-MM-DD / ISO 8601)
  assert.equal(resolveLarkDueDate('今天下班', fixedNow, 'Asia/Shanghai'), '2026-11-27T18:00:00+08:00');
  assert.equal(resolveLarkDueDate('16 点', fixedNow, 'Asia/Shanghai'), '2026-11-27T16:00:00+08:00');
  assert.equal(resolveLarkDueDate('2026-12-01', fixedNow, 'Asia/Shanghai'), '2026-12-01');
  assert.equal(resolveLarkDueDate('3天后', fixedNow, 'Asia/Shanghai'), '2026-11-30');
  assert.equal(resolveLarkDueDate('待定', fixedNow, 'Asia/Shanghai'), undefined);
  assert.equal(resolveLarkAssignee('ou_12345'), 'ou_12345');
  assert.equal(resolveLarkAssignee('待指定'), undefined);
  assert.equal(resolveLarkAssignee('张三'), undefined);

  let nextOutput: ReplySchemaOutput = {
    conclusion: '限流阈值为 2000 QPS',
    evidence: ['config/rate.yaml:12'],
    draft: '目前限流阈值是 2000 QPS。',
    kind: 'ready',
    confidence: 0.95,
    follow_up_title: '',
    follow_up_eta: '',
  };

  const mockCodex: CodexRunnerPort = {
    async exec<T>(): Promise<CodexExecResult<T>> {
      return { ok: true, threadId: 'th_s1_1', output: nextOutput as unknown as T, rawText: JSON.stringify(nextOutput) };
    },
    async resume<T>(): Promise<CodexExecResult<T>> {
      return { ok: true, threadId: 'th_s1_1', output: nextOutput as unknown as T, rawText: JSON.stringify(nextOutput) };
    },
  };

  let grantCalled = false;
  let freshnessState: 'fresh' | 'stale' | 'unavailable' = 'unavailable';

  const runner = new ReplyJobRunner({
    triggers,
    codex: mockCodex,
    ports: {
      upsertCard: (c) => store.upsert(c),
      collapseCard: (k, r) => store.collapse(k, r),
      async tryAutoExecuteWithGrant(card) {
        grantCalled = true;
        return { ok: true, ledger_id: 'ldg_auto', outcome: 'ok', receipt: {}, card: { ...card, state: 'collapsed' } };
      },
      freshness: {
        async hasHumanReply() {
          if (freshnessState === 'stale') return { status: 'stale', reason: '你已在飞书手动回复' };
          if (freshnessState === 'unavailable') return { status: 'unavailable', reason: 'lark-cli timeout' };
          return { status: 'fresh' };
        },
      },
    },
    now: () => fixedNow,
  });

  const baseEvent: IncomingReplyEvent = {
    ext_id: 'om_1',
    chat_id: 'oc_vip_1',
    chat_type: 'p2p',
    message_id: 'om_1',
    sender_id: 'ou_alice',
    sender_name: 'Alice',
    text: '风控网关现在的限流阈值是多少？',
    is_at_me: false,
    is_vip: true,
    is_boss: false,
    is_starred: false,
    received_at: fixedNow,
  };

  // Freshness unavailable -> MUST block auto-grant execution!
  const unavailRes = await runner.run(baseEvent, { channel: 'decide', why: 'VIP' });
  assert.equal(unavailRes.status, 'surfaced');
  assert.equal(grantCalled, false, 'unavailable freshness must prevent auto-grant send');

  // Fresh -> allows Earned Grant auto-execution
  freshnessState = 'fresh';
  const readyRes = await runner.run({ ...baseEvent, message_id: 'om_2' }, { channel: 'decide', why: 'VIP' });
  assert.equal(readyRes.status, 'auto_executed');
  assert.equal(grantCalled, true);

  // Later -> due date resolved to ISO8601 (never raw "今天下班"!)
  nextOutput = {
    conclusion: '需排查日志后再回',
    evidence: ['慢查询日志'],
    draft: '我看一下，今天下班前回你',
    kind: 'later',
    confidence: 0.85,
    follow_up_title: '核对慢查询',
    follow_up_eta: '今天下班',
  };
  const laterRes = await runner.run({ ...baseEvent, message_id: 'om_3', chat_id: 'oc_vip_3' }, { channel: 'decide', why: 'VIP' });
  const todoOp = laterRes.card?.buttons[0]?.ops?.find((o) => o.op === 'todo.create');
  assert.equal(todoOp?.params.due, '2026-11-27T18:00:00+08:00');
  assert.equal(todoOp?.params.assignee, 'ou_me');

  // Stale -> auto-collapses
  freshnessState = 'stale';
  const collapsedRes = await runner.run({ ...baseEvent, message_id: 'om_4' }, { channel: 'decide', why: 'VIP' });
  assert.equal(collapsedRes.status, 'collapsed');
});

// ─── 6. P1-02 Parameterized Command Execution (No Shell Injection) ───

test('executeParameterizedCommand prevents shell injection for test_name with spaces, quotes, and $(...)', async () => {
  const tmp = createTempDir('param-cmd');
  try {
    const cmd = createHermeticCommandRunner();
    const evilMarker = join(tmp, 'pwned');
    const maliciousTestName = `handles "quoted" & 'single' $(touch ${evilMarker})`;

    // Case A: Direct argv (no shell operators)
    const r1 = await executeParameterizedCommand(
      cmd,
      'node -e "console.log(process.argv[1])" \'{{test_name}}\'',
      { test_name: maliciousTestName },
      tmp,
    );
    assert.equal(r1.code, 0);
    assert.equal(r1.stdout.trim(), maliciousTestName);
    assert.equal(existsSync(evilMarker), false, 'direct argv must NEVER execute $(...)');

    // Case B: Shell-operator template (`&&`) rewritten to positional `"$1"`
    const r2 = await executeParameterizedCommand(
      cmd,
      'true && node -e "console.log(process.argv[1])" \'{{test_name}}\'',
      { test_name: maliciousTestName },
      tmp,
    );
    assert.equal(r2.code, 0);
    assert.equal(r2.stdout.trim(), maliciousTestName);
    assert.equal(existsSync(evilMarker), false, 'positional "$1" shell template must NEVER execute $(...)');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 7. S2 SOC P0: P1-03 verified revert commit + Phase A -> Phase B in-place upgrade + Recovered ───

test('S2 SOC P0 omits revert without verified commit, includes revert with verified commit, upgrades SAME thread_key in-place, and downgrades recovered alerts', async () => {
  const tmp = createTempDir('soc-p0');
  try {
    const repoDir = createTempGitRepo(tmp, {
      'src/limiter.mjs': 'export function shouldBlock(user) { return user.tier.length > 0; }\n',
      'test/existing.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("ok", () => assert.equal(1, 1));\n',
    });
    const realCommitSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoDir,
      env: HERMETIC_GIT_ENV,
      encoding: 'utf8',
    }).trim();

    const wtRoot = join(tmp, 'worktrees');
    const repos = makeReposConfig(repoDir, wtRoot);
    const triggers = makeBaseTriggers();
    const cmd = createHermeticCommandRunner();
    const worktree = new GitWorktreeManager(cmd);

    // 7a. P1-03: Without a verified suspect commit -> revert_pr button MUST be omitted (never HEAD~1!)
    {
      const store = new InMemoryCardStore();
      const rcaCards: Card[] = [];
      const runner = new FixJobRunner({
        repos,
        triggers,
        worktree,
        cmd,
        codex: {
          async exec<T>(): Promise<CodexExecResult<T>> {
            const d: DiagnoseOutput = {
              reproducible: false,
              summary: '原因未明',
              root_cause: '暂无提交定位',
              hypotheses: ['外部抖动'],
              evidence: ['日志不足'],
              seam: '',
              test_plan: '',
              recommended_mitigation: 'allowlist',
              suspect_commit: '',
              minimal_ask: '查监控',
              ambiguity_kind: 'none',
              ambiguity_question: '',
              design_options: [],
            };
            return { ok: true, threadId: 'th_no_sha', output: d as unknown as T, rawText: '' };
          },
          async resume() { throw new Error('unexpected'); },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          onP0RcaCard: (c) => { rcaCards.push(structuredClone(c)); },
        },
      });
      await runner.runSocAlert(
        {
          chat_id: 'oc_soc_alert',
          message_id: 'om_a0',
          rule_id: 'RC_BLOCK_NO_SHA',
          service: 'risk.gateway.api',
          error: 'spike',
          recovered: false,
          is_p0: true,
          rate_per_min: 200,
          raw_text: 'P0',
          received_at: Date.now(),
        },
        { fp: 'fp_nosha' },
      );
      assert.equal(rcaCards.length, 1);
      assert.equal(
        rcaCards[0]!.buttons.some((b) => b.ops?.some((o) => o.op === 'mitigation.revert_pr')),
        false,
        'must NOT emit mitigation.revert_pr or fabricate HEAD~1 without verified commit',
      );
    }

    // 7b. P0 with verified commit SHA -> Phase A RCA Interrupt -> Phase B in-place Ready upgrade
    const store = new InMemoryCardStore();
    const p0RcaEvents: Card[] = [];
    const mockCodex: CodexRunnerPort = {
      async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
          const d: DiagnoseOutput = {
            reproducible: true,
            summary: '空 tier 触发封控异常',
            root_cause: 'user.tier 未判空导致 TypeError',
            hypotheses: ['user.tier 为 undefined', '上游未透传 tier', '反序列化丢失'],
            evidence: ['src/limiter.mjs:1', `commit ${realCommitSha.slice(0, 7)}`],
            seam: 'src/limiter.mjs#shouldBlock',
            test_plan: 'Call shouldBlock({}) and assert false without throwing',
            recommended_mitigation: 'revert',
            suspect_commit: realCommitSha,
            minimal_ask: '',
            ambiguity_kind: 'none',
            ambiguity_question: '',
            design_options: [],
          };
          return { ok: true, threadId: 'th_soc_1', output: d as unknown as T, rawText: '' };
        }
        if (opts.outputSchemaPath?.endsWith('red.json')) {
          writeFileSync(
            join(opts.cwd, 'test/limiter.test.mjs'),
            'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { shouldBlock } from "../src/limiter.mjs";\ntest("null tier does not throw", () => { assert.equal(shouldBlock({}), false); });\n',
            'utf8',
          );
          const r: RedTestOutput = {
            test_files: ['test/limiter.test.mjs'],
            focused_test_vars: { pkg: '', file: 'test/limiter.test.mjs', test_name: 'null tier does not throw' },
            expected_failure_reason: 'TypeError on undefined tier',
          };
          return { ok: true, threadId: 'th_soc_1', output: r as unknown as T, rawText: '' };
        }
        if (opts.outputSchemaPath?.endsWith('review.json')) {
          const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
          const rev: ReviewAxisOutput = { axis, approved: true, blockers: [], judgments: [] };
          return { ok: true, threadId: null, output: rev as unknown as T, rawText: '' };
        }
        if (opts.outputSchemaPath?.endsWith('pr.json')) {
          const pr: PrPackageOutput = {
            title: 'fix(risk-gateway): guard null user.tier',
            summary: '修复 user.tier 空指针',
            body: 'Fixes null tier crash',
            meego_comment: 'fixed',
          };
          return { ok: true, threadId: null, output: pr as unknown as T, rawText: '' };
        }
        throw new Error(`Unexpected exec schema: ${opts.outputSchemaPath}`);
      },
      async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
        assert.equal(opts.disableRetry, true, 'green resume must pass disableRetry=true');
        writeFileSync(
          join(opts.cwd, 'src/limiter.mjs'),
          'export function shouldBlock(user) { return Boolean(user?.tier && user.tier.length > 0); }\n',
          'utf8',
        );
        const g: GreenFixOutput = {
          summary: 'guard user?.tier',
          edited_files: ['src/limiter.mjs'],
          fix_explanation: 'safe optional chaining',
          addressed_blockers: [],
        };
        return { ok: true, threadId: opts.threadId, output: g as unknown as T, rawText: '' };
      },
    };

    const fixRunner = new FixJobRunner({
      repos,
      triggers,
      codex: mockCodex,
      worktree,
      cmd,
      ports: {
        upsertCard: (c) => store.upsert(c),
        routeService: () => repos.services[0]!,
        listServices: () => repos.services,
        onP0RcaCard: (card) => {
          const stored = store.get(card.thread_key);
          if (stored) stored.feishu_msg_id = 'om_p0_msg_99';
          p0RcaEvents.push(structuredClone(card));
        },
      },
    });

    const p0Alert: ParsedSocAlert = {
      chat_id: 'oc_soc_alert',
      message_id: 'om_a1',
      rule_id: 'RC_BLOCK_LOGIN_SPIKE',
      service: 'risk.gateway.api',
      error: 'TypeError reading length of undefined',
      recovered: false,
      is_p0: true,
      rate_per_min: 180,
      raw_text: 'P0 alert',
      received_at: Date.now(),
    };

    const outcome = await fixRunner.runSocAlert(p0Alert, { fp: 'fp_login_npe', mergedHits: 14 });
    assert.equal(outcome.status, 'ready', `got ${outcome.status}: ${outcome.failureReason}`);
    assert.equal(p0RcaEvents.length, 1);
    const revertOp = p0RcaEvents[0]?.buttons[0]?.ops?.[0];
    assert.equal(revertOp?.op, 'mitigation.revert_pr');
    assert.equal(revertOp?.params.commit, realCommitSha);

    const finalCard = store.get('soc:fp_login_npe');
    assert.equal(finalCard?.type, 'ready');
    assert.equal(finalCard?.feishu_msg_id, 'om_p0_msg_99');
    assert.ok(finalCard?.detail.candidate_sha);

    const recoveredOutcome = await fixRunner.runSocAlert(
      { ...p0Alert, recovered: true, is_p0: false, error: 'RESOLVED' },
      { fp: 'fp_flap' },
    );
    assert.equal(recoveredOutcome.status, 'recovered_downgraded');
    assert.equal(recoveredOutcome.card?.channel, 'digest');
    assert.match(recoveredOutcome.card?.lines[0] ?? '', /疑似抖动/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 8. S3 Meego Blueprint: P0-03 (timeout/approved=false/duplicate axis), P0-04 (committed prod edit/exit 127), P0-05 (stall on green + max 2 clamp), P1-07/P1-08/P1-09 ───

test('S3 Meego Repair Blueprint enforces P0-03 strict dual-axis review, P0-04 candidate-tree red check, P0-05 max-2 & green stall, P1-07/08/09', async () => {
  assert.equal(isTestFilePath('test/sku.test.mjs'), true);
  assert.equal(isTestFilePath('src/sku.mjs'), false);
  assert.equal(validateRedTestFailure({ code: 127, stdout: '', stderr: 'sh: badcmd: command not found' }).ok, false);
  assert.equal(validateRedTestFailure({ code: 1, stdout: '', stderr: '', timedOut: true }).ok, false);

  const tmp = createTempDir('meego-bp');
  try {
    const repoDir = createTempGitRepo(tmp, {
      'src/sku.mjs': 'export function formatSku(item) { return item.sku.trim(); }\n',
      'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
    });
    const wtRoot = join(tmp, 'worktrees');
    // P0-05: Intentionally configure max_fix_rounds=5 to prove runtime hard-clamps to 2!
    const repos = makeReposConfig(repoDir, wtRoot);
    repos.defaults.max_fix_rounds = 5;
    const triggers = makeBaseTriggers();
    const cmd = createHermeticCommandRunner();
    const worktree = new GitWorktreeManager(cmd);

    const baseDiag: DiagnoseOutput = {
      reproducible: true,
      summary: '空 sku 导致白屏',
      root_cause: 'item.sku 未判空',
      hypotheses: ['item.sku 为 null'],
      evidence: ['src/sku.mjs:1'],
      seam: 'src/sku.mjs#formatSku',
      test_plan: 'formatSku({ sku: null }) returns ""',
      recommended_mitigation: 'none',
      suspect_commit: '',
      minimal_ask: '',
      ambiguity_kind: 'none',
      ambiguity_question: '',
      design_options: [],
    };

    const meegoPush: ParsedMeegoPush = {
      chat_id: 'oc_meego_bot_chat',
      message_id: 'om_m1',
      url: 'https://meego.feishu.cn/proj/issue/detail/4521',
      item_type: 'issue',
      item_id: '4521',
      raw_text: '下单页白屏',
      received_at: Date.now(),
    };

    // 8a. P1-09: Unmatched repo emits resume_after_bind on op & detail
    {
      const store = new InMemoryCardStore();
      const runner = new FixJobRunner({
        repos,
        triggers,
        codex: {
          async exec() { throw new Error('unexpected'); },
          async resume() { throw new Error('unexpected'); },
        },
        worktree,
        cmd,
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => null,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '4521', title: '未知模块故障', module: '未知模块', assignee: 'user_me' }),
        },
      });
      const res = await runner.runMeegoBug(meegoPush);
      assert.equal(res.status, 'unmatched_repo');
      assert.ok(res.card?.detail.resume_after_bind);
      assert.equal(res.card?.buttons[0]?.ops?.[0]?.op, 'config.bind_repo');
      assert.ok(res.card?.buttons[0]?.ops?.[0]?.params.resume_after_bind);
    }

    // 8b. P1-07: only_assigned_to_me skips item assigned to someone else; ask_reporter withholds Ask without reporter ID
    {
      const store = new InMemoryCardStore();
      const runner = new FixJobRunner({
        repos,
        triggers,
        codex: {
          async exec<T>(): Promise<CodexExecResult<T>> {
            return {
              ok: true,
              threadId: 'th_ask',
              output: { ...baseDiag, ambiguity_kind: 'ask_reporter', ambiguity_question: '请提供复现账号？' } as unknown as T,
              rawText: '',
            };
          },
          async resume() { throw new Error('unexpected'); },
        },
        worktree,
        cmd,
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '4521', title: '他人单', module: '下单页', assignee: 'other_person' }),
        },
      });
      const skipped = await runner.runMeegoBug(meegoPush);
      assert.equal(skipped.status, 'skipped_not_assigned');

      // Now assigned to me, but reporter has NO resolved chat/open_id -> must withhold Ask (emit Report, NEVER send to oc_meego_bot_chat!)
      const runnerNoReporter = new FixJobRunner({
        repos,
        triggers,
        codex: {
          async exec<T>(): Promise<CodexExecResult<T>> {
            return {
              ok: true,
              threadId: 'th_ask',
              output: { ...baseDiag, ambiguity_kind: 'ask_reporter', ambiguity_question: '请提供复现账号？' } as unknown as T,
              rawText: '',
            };
          },
          async resume() { throw new Error('unexpected'); },
        },
        worktree,
        cmd,
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '4521', title: '下单页白屏', module: '下单页', assignee: 'user_me' }),
        },
      });
      const withheld = await runnerNoReporter.runMeegoBug(meegoPush);
      assert.equal(withheld.status, 'report', 'must withhold Ask card when reporter recipient is unresolved');
      assert.equal(withheld.card?.type, 'report');
    }

    // 8c. P0-04: Committed production change during Step 2 red MUST be caught and rejected!
    {
      const store = new InMemoryCardStore();
      const runner = new FixJobRunner({
        repos,
        triggers,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              return { ok: true, threadId: 'th_commit_red', output: baseDiag as unknown as T, rawText: '' };
            }
            // Sneaky red step modifies prod file AND commits it so `git status` looks clean for prod!
            writeFileSync(join(opts.cwd, 'src/sku.mjs'), 'export function formatSku() { return "hacked"; }\n', 'utf8');
            await worktree.commitAll(opts.cwd, 'sneaky prod edit during red');
            writeFileSync(join(opts.cwd, 'test/sku.test.mjs'), 'import test from "node:test"; test("x", () => { throw new Error("fail"); });\n', 'utf8');
            const redOut: RedTestOutput = {
              test_files: ['test/sku.test.mjs'],
              focused_test_vars: { pkg: '', file: 'test/sku.test.mjs', test_name: 'x' },
              expected_failure_reason: 'fail',
            };
            return { ok: true, threadId: 'th_commit_red', output: redOut as unknown as T, rawText: '' };
          },
          async resume() { throw new Error('must not enter green'); },
        },
        worktree,
        cmd,
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '4521', title: '下单页白屏', module: '下单页', assignee: 'user_me' }),
        },
      });
      const res = await runner.runMeegoBug(meegoPush);
      assert.equal(res.status, 'report');
      assert.match(res.failureReason ?? '', /非测试文件.*src\/sku\.mjs/);
    }

    // 8d. P0-05: Stall on green attempt 1 + hard-clamp max_fix_rounds to 2 (even though config has 5!)
    {
      const store = new InMemoryCardStore();
      let greenCalls = 0;
      const runner = new FixJobRunner({
        repos,
        triggers,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              return { ok: true, threadId: 'th_stall', output: baseDiag as unknown as T, rawText: '' };
            }
            writeFileSync(
              join(opts.cwd, 'test/sku.test.mjs'),
              'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { formatSku } from "../src/sku.mjs";\ntest("null sku", () => assert.equal(formatSku({ sku: null }), ""));\n',
              'utf8',
            );
            return {
              ok: true,
              threadId: 'th_stall',
              output: {
                test_files: ['test/sku.test.mjs'],
                focused_test_vars: { pkg: '', file: 'test/sku.test.mjs', test_name: 'null sku' },
                expected_failure_reason: 'TypeError',
              } as unknown as T,
              rawText: '',
            };
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            greenCalls++;
            assert.equal(opts.disableRetry, true);
            // Both green rounds stall after partial edit
            writeFileSync(join(opts.cwd, 'src/sku.mjs'), `// partial edit ${greenCalls}\nexport function formatSku(i) { return i.sku.trim(); }\n`, 'utf8');
            return { ok: false, threadId: opts.threadId, output: null, rawText: '', timedOut: true, error: 'stalled' };
          },
        },
        worktree,
        cmd,
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '4521', title: '下单页白屏', module: '下单页', assignee: 'user_me' }),
        },
      });
      const res = await runner.runMeegoBug(meegoPush);
      assert.equal(res.status, 'report');
      assert.equal(greenCalls, 2, 'must hard-clamp to 2 rounds even when config says 5 and green stalls');
      assert.equal(res.roundsUsed, 2);
    }

    // 8e. P0-03: Dual-axis review rejects (1) 1 timeout, (2) 1 approved=false with 0 blockers, (3) 2 same-axis results!
    for (const mode of ['timeout', 'unapproved_empty', 'duplicate_axis'] as const) {
      const store = new InMemoryCardStore();
      const jobUpdates: Array<Partial<JobRecord>> = [];
      let reviewDiffSawUntracked = false;

      const runner = new FixJobRunner({
        repos,
        triggers,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              return { ok: true, threadId: `th_${mode}`, output: baseDiag as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('red.json')) {
              writeFileSync(
                join(opts.cwd, 'test/sku.test.mjs'),
                'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { formatSku } from "../src/sku.mjs";\ntest("null sku", () => assert.equal(formatSku({ sku: null }), ""));\n',
                'utf8',
              );
              return {
                ok: true,
                threadId: `th_${mode}`,
                output: {
                  test_files: ['test/sku.test.mjs'],
                  focused_test_vars: { pkg: '', file: 'test/sku.test.mjs', test_name: 'null sku' },
                  expected_failure_reason: 'TypeError',
                } as unknown as T,
                rawText: '',
              };
            }
            if (opts.outputSchemaPath?.endsWith('review.json')) {
              // Verify P0-04: untracked red test file IS present in the review diff!
              if (opts.prompt.includes('test/sku.test.mjs') && opts.prompt.includes('formatSku({ sku: null })')) {
                reviewDiffSawUntracked = true;
              }
              const isStd = opts.prompt.includes('Engineering Standards');
              if (mode === 'timeout' && !isStd) {
                return { ok: false, threadId: null, output: null, rawText: '', timedOut: true, error: 'review timeout' };
              }
              if (mode === 'unapproved_empty' && !isStd) {
                const rev: ReviewAxisOutput = { axis: 'spec', approved: false, blockers: [], judgments: ['Incomplete coverage'] };
                return { ok: true, threadId: null, output: rev as unknown as T, rawText: '' };
              }
              if (mode === 'duplicate_axis') {
                // Both reviewers return axis='standards'
                const rev: ReviewAxisOutput = { axis: 'standards', approved: true, blockers: [], judgments: [] };
                return { ok: true, threadId: null, output: rev as unknown as T, rawText: '' };
              }
              const rev: ReviewAxisOutput = { axis: isStd ? 'standards' : 'spec', approved: true, blockers: [], judgments: [] };
              return { ok: true, threadId: null, output: rev as unknown as T, rawText: '' };
            }
            throw new Error(`Unexpected exec in ${mode}: ${opts.outputSchemaPath}`);
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            writeFileSync(
              join(opts.cwd, 'src/sku.mjs'),
              'export function formatSku(item) { return (item?.sku ?? "").trim(); }\n',
              'utf8',
            );
            return {
              ok: true,
              threadId: opts.threadId,
              output: { summary: 'fix', edited_files: ['src/sku.mjs'], fix_explanation: 'fix', addressed_blockers: [] } as unknown as T,
              rawText: '',
            };
          },
        },
        worktree,
        cmd,
        ports: {
          upsertCard: (c) => store.upsert(c),
          updateJob: (_id, patch) => { jobUpdates.push(patch); },
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '4521', title: '下单页白屏', module: '下单页', assignee: 'user_me' }),
        },
      });

      const res = await runner.runMeegoBug(meegoPush);
      assert.equal(res.status, 'report', `review mode=${mode} MUST NOT produce Ready PR card`);
      assert.equal(reviewDiffSawUntracked, true, `review diff in ${mode} must include untracked files`);
      const hasSavedReviewFailure = jobUpdates.some(
        (u) => Array.isArray(u.result?.review_failures) && (u.result!.review_failures as unknown[]).length > 0,
      );
      assert.equal(hasSavedReviewFailure, true, `failed review details for ${mode} must be preserved on job result`);
    }

    // 8f. Happy path + P1-08 exact canonical meego.comment `{ url, work_item_id, comment }` & meego.transition `{ url, work_item_id, state }`
    {
      const store = new InMemoryCardStore();
      const reposWithTransition = makeReposConfig(repoDir, wtRoot);
      reposWithTransition.services[0]!.meego = { on_pr: { comment: true, transition: '待验证', transition_enabled: true } };

      const runner = new FixJobRunner({
        repos: reposWithTransition,
        triggers,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              return { ok: true, threadId: 'th_ok', output: baseDiag as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('red.json')) {
              writeFileSync(
                join(opts.cwd, 'test/sku.test.mjs'),
                'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { formatSku } from "../src/sku.mjs";\ntest("null sku", () => assert.equal(formatSku({ sku: null }), ""));\n',
                'utf8',
              );
              return {
                ok: true,
                threadId: 'th_ok',
                output: {
                  test_files: ['test/sku.test.mjs'],
                  focused_test_vars: { pkg: '', file: 'test/sku.test.mjs', test_name: 'null sku' },
                  expected_failure_reason: 'TypeError',
                } as unknown as T,
                rawText: '',
              };
            }
            if (opts.outputSchemaPath?.endsWith('review.json')) {
              const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
              return { ok: true, threadId: null, output: { axis, approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('pr.json')) {
              return {
                ok: true,
                threadId: null,
                output: { title: 'fix: sku', summary: '空 sku 判空', body: 'body', meego_comment: '精准评论内容' } as unknown as T,
                rawText: '',
              };
            }
            throw new Error(`unexpected ${opts.outputSchemaPath}`);
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            writeFileSync(join(opts.cwd, 'src/sku.mjs'), 'export function formatSku(item) { return (item?.sku ?? "").trim(); }\n', 'utf8');
            return {
              ok: true,
              threadId: opts.threadId,
              output: { summary: 'fix', edited_files: ['src/sku.mjs'], fix_explanation: 'fix', addressed_blockers: [] } as unknown as T,
              rawText: '',
            };
          },
        },
        worktree,
        cmd,
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => reposWithTransition.services[0]!,
          listServices: () => reposWithTransition.services,
          fetchMeegoContext: async () => ({ ok: true, id: '4521', title: '下单页白屏', module: '下单页', assignee: 'user_me' }),
        },
      });

      const res = await runner.runMeegoBug(meegoPush);
      assert.equal(res.status, 'ready');
      const ops = res.card?.buttons[0]?.ops ?? [];
      const commentOp = ops.find((o) => o.op === 'meego.comment');
      const transitionOp = ops.find((o) => o.op === 'meego.transition');
      assert.deepEqual(commentOp?.params, {
        url: meegoPush.url,
        work_item_id: '4521',
        comment: '精准评论内容',
      });
      assert.equal(transitionOp?.params.work_item_id, '4521');
      assert.equal(transitionOp?.params.state, '待验证');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 9. S5 Spec-to-Ship: P0-12 (2 tickets in 1 repo & 2 tickets across 2 repos & unresolved repo), P1-10 (gather_facts & dispatch), P1-11 (restart persistence, no fake spec, edits.spec_markdown) ───

test('S5 SpecJobRunner handles 2 tickets in 1 repo sequentially, 2 tickets across 2 repos with multi-PR deliverables, restart rehydration, spec_markdown edit, dispatch plan SHA, and fails loudly on to-spec failure', async () => {
  const tmp = createTempDir('spec-s5');
  try {
    const repoA = createTempGitRepo(
      tmp,
      {
        'src/a.mjs': 'export function calcA(x) { return x; }\n',
        'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
      },
      'repo-a',
    );
    const repoB = createTempGitRepo(
      tmp,
      {
        'src/b.mjs': 'export function calcB(x) { return x; }\n',
        'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
      },
      'repo-b',
    );

    const serviceB: ServiceConfig = {
      id: 'billing-api',
      repo: repoB,
      match: { keywords: ['账单', 'billing'] },
      test_cmd: 'node --test test/*.test.mjs',
      focused_test_cmd: 'node --test {{file}}',
      lint_cmd: 'node -e "process.exit(0)"',
    };

    const wtRoot = join(tmp, 'worktrees');
    const repos = makeReposConfig(repoA, wtRoot, [serviceB]);
    const triggers = makeBaseTriggers();
    const cmd = createHermeticCommandRunner();
    const worktree = new GitWorktreeManager(cmd);

    // 9a. P1-11: Failed `to-spec` fails loudly with `🧾 Report` (NEVER synthesizes a fake spec!)
    {
      const store = new InMemoryCardStore();
      const jobsDb = new Map<string, JobRecord>();
      const runner = new SpecJobRunner({
        repos,
        triggers,
        worktree,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('grill-round.json')) {
              return { ok: true, threadId: 'th_fail_spec', output: { done: true, summary: 'done', questions: [] } as unknown as T, rawText: '' };
            }
            return { ok: false, threadId: 'th_fail_spec', output: null, rawText: '', error: 'codex schema timeout' };
          },
          async resume<T>(): Promise<CodexExecResult<T>> {
            return { ok: false, threadId: 'th_fail_spec', output: null, rawText: '', error: 'to-spec failed' };
          },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          createJob: (j) => { jobsDb.set(j.id, j); },
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          getJob: (id) => jobsDb.get(id) ?? null,
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
        },
      });
      const started = await runner.start({ title: '失败规格测试', service_id: 'checkout-web' });
      assert.equal(started.card.type, 'report', 'failed to-spec must surface 🧾 Report instead of fake spec');
    }

    // 9b. P0-12 (2 tickets in 1 repo sequentially) + P1-11 (restart rehydration & edits.spec_markdown) + P1-10 (dispatch plan + SHA)
    {
      const store = new InMemoryCardStore();
      const jobsDb = new Map<string, JobRecord>();
      let observedSpecInRed = '';
      let ticketCall = 0;

      const makeCodex = (): CodexRunnerPort => ({
        async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
          if (opts.outputSchemaPath?.endsWith('grill-round.json')) {
            const g: GrillRoundOutput = {
              done: false,
              summary: '2 题待答',
              questions: [{ id: 'q1', q: '上限 50%？', recommended: '是', why: '防资损' }],
            };
            return { ok: true, threadId: 'th_s5_seq', output: g as unknown as T, rawText: '' };
          }
          if (opts.outputSchemaPath?.endsWith('red.json')) {
            ticketCall++;
            observedSpecInRed = opts.prompt;
            if (ticketCall === 1) {
              writeFileSync(
                join(opts.cwd, 'test/t1.test.mjs'),
                'import test from "node:test"; import assert from "node:assert/strict"; import { calcA } from "../src/a.mjs"; test("t1", () => assert.equal(calcA(10), 20));\n',
                'utf8',
              );
              return { ok: true, threadId: 'th_t1', output: { test_files: ['test/t1.test.mjs'], focused_test_vars: { pkg: '', file: 'test/t1.test.mjs', test_name: 't1' }, expected_failure_reason: '10!=20' } as unknown as T, rawText: '' };
            }
            // Ticket 2 runs on SAME worktree and MUST see Ticket 1's committed test & code!
            assert.equal(existsSync(join(opts.cwd, 'test/t1.test.mjs')), true, 'ticket 2 must build on ticket 1 worktree');
            writeFileSync(
              join(opts.cwd, 'test/t2.test.mjs'),
              'import test from "node:test"; import assert from "node:assert/strict"; import { calcA } from "../src/a.mjs"; test("t2", () => assert.equal(calcA(-5), 0));\n',
              'utf8',
            );
            return { ok: true, threadId: 'th_t2', output: { test_files: ['test/t2.test.mjs'], focused_test_vars: { pkg: '', file: 'test/t2.test.mjs', test_name: 't2' }, expected_failure_reason: '-10!=0' } as unknown as T, rawText: '' };
          }
          if (opts.outputSchemaPath?.endsWith('review.json')) {
            const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
            return { ok: true, threadId: null, output: { axis, approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
          }
          if (opts.outputSchemaPath?.endsWith('pr.json')) {
            return { ok: true, threadId: null, output: { title: 'feat: combined', summary: '两票合一就绪', body: 'PR body', meego_comment: '' } as unknown as T, rawText: '' };
          }
          throw new Error(`unexpected ${opts.outputSchemaPath}`);
        },
        async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
          if (opts.outputSchemaPath?.endsWith('grill-round.json')) {
            return { ok: true, threadId: opts.threadId, output: { done: true, summary: 'done', questions: [] } as unknown as T, rawText: '' };
          }
          if (opts.outputSchemaPath?.endsWith('spec.json')) {
            const spec: SpecPackageOutput = {
              title: '同仓两票顺序实现',
              summary: '规格定稿',
              spec_markdown: '# Original Spec',
              seams: ['src/a.mjs#calcA'],
              tickets: [
                { id: 't1', title: '翻倍正数', description: 'calcA(x)=x*2', seam: 'calcA', service_id: 'checkout-web' },
                { id: 't2', title: '负数归零', description: 'calcA(x<0)=0', seam: 'calcA', service_id: 'checkout-web' },
              ],
              needs_team_dispatch: true,
              dispatch_reason: '需要 QA 同步',
            };
            return { ok: true, threadId: opts.threadId, output: spec as unknown as T, rawText: '' };
          }
          if (opts.outputSchemaPath?.endsWith('green.json')) {
            if (ticketCall === 1) {
              writeFileSync(join(opts.cwd, 'src/a.mjs'), 'export function calcA(x) { return x * 2; }\n', 'utf8');
            } else {
              writeFileSync(join(opts.cwd, 'src/a.mjs'), 'export function calcA(x) { return x < 0 ? 0 : x * 2; }\n', 'utf8');
            }
            return { ok: true, threadId: opts.threadId, output: { summary: 'fixed', edited_files: ['src/a.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T, rawText: '' };
          }
          throw new Error(`unexpected resume ${opts.outputSchemaPath}`);
        },
      });

      const sharedPorts = {
        upsertCard: (c: Parameters<InMemoryCardStore['upsert']>[0]) => store.upsert(c),
        createJob: (j: JobRecord) => { jobsDb.set(j.id, j); },
        updateJob: (id: string, p: Partial<JobRecord>) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
        getJob: (id: string) => jobsDb.get(id) ?? null,
        routeService: () => null,
        listServices: () => repos.services,
        previewTeamDispatch: async (_spec: SpecPackageOutput, planFile: string, planSha: string) => ({
          outcome: 'ready',
          summary: `preview ok (${planSha.slice(0, 8)})`,
          payload: { checked: true, planFile },
        }),
      };

      const runner1 = new SpecJobRunner({ repos, triggers, codex: makeCodex(), worktree, cmd, ports: sharedPorts });
      const started = await runner1.start({
        title: '同仓两票顺序实现',
        service_id: 'checkout-web',
        dispatch_group_id: 'oc_team_dispatch_1',
      });
      const afterGrill = await runner1.onAnswers(started.job_id, { acceptAll: true });
      assert.equal(afterGrill.stage, 'spec');
      assert.ok(afterGrill.dispatchCard?.detail.dispatch_plan_file, 'P1-10 must persist dispatch_plan_file');
      assert.ok(afterGrill.dispatchCard?.detail.dispatch_plan_sha, 'P1-10 must persist dispatch_plan_sha');
      assert.equal(
        afterGrill.dispatchCard?.buttons[0]?.ops?.[0]?.params.plan_sha,
        afterGrill.dispatchCard?.detail.dispatch_plan_sha,
      );

      // P1-11: Simulate process restart with a brand-new SpecJobRunner instance (empty in-memory sessions Map!)
      const runnerAfterRestart = new SpecJobRunner({ repos, triggers, codex: makeCodex(), worktree, cmd, ports: sharedPorts });
      const shipped = await runnerAfterRestart.onSpecApproved(started.job_id, {
        ...extractPinnedApproveArgs(afterGrill.card),
        edits: { spec_markdown: '# User Edited Spec Override' },
      });
      assert.equal(shipped.ok, true);
      assert.match(observedSpecInRed, /User Edited Spec Override/, 'edits.spec_markdown must override original spec');
      assert.equal(shipped.deliverables?.length, 1);
      assert.ok(shipped.deliverables![0]!.diff.includes('t1') && shipped.deliverables![0]!.diff.includes('t2'));
    }

    // 9c. P0-12: 2 tickets across 2 repos -> 2 deliverables + 2 `git.draft_pr` ops; unresolved repo emits `🔀` Choose!
    {
      const store = new InMemoryCardStore();
      const jobsDb = new Map<string, JobRecord>();
      const runner = new SpecJobRunner({
        repos,
        triggers,
        worktree,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('grill-round.json')) {
              return { ok: true, threadId: 'th_multi', output: { done: true, summary: 'done', questions: [] } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('red.json')) {
              const isA = existsSync(join(opts.cwd, 'src/a.mjs'));
              if (isA) {
                writeFileSync(join(opts.cwd, 'test/a.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { calcA } from "../src/a.mjs"; test("a", () => assert.equal(calcA(1), 9));\n', 'utf8');
                return { ok: true, threadId: 'th_a', output: { test_files: ['test/a.test.mjs'], focused_test_vars: { pkg: '', file: 'test/a.test.mjs', test_name: 'a' }, expected_failure_reason: '1!=9' } as unknown as T, rawText: '' };
              }
              writeFileSync(join(opts.cwd, 'test/b.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { calcB } from "../src/b.mjs"; test("b", () => assert.equal(calcB(1), 7));\n', 'utf8');
              return { ok: true, threadId: 'th_b', output: { test_files: ['test/b.test.mjs'], focused_test_vars: { pkg: '', file: 'test/b.test.mjs', test_name: 'b' }, expected_failure_reason: '1!=7' } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('review.json')) {
              const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
              return { ok: true, threadId: null, output: { axis, approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('pr.json')) {
              return { ok: true, threadId: null, output: { title: 'feat: multi', summary: '跨仓实现', body: 'body', meego_comment: '' } as unknown as T, rawText: '' };
            }
            throw new Error(`unexpected ${opts.outputSchemaPath}`);
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('spec.json')) {
              const spec: SpecPackageOutput = {
                title: '跨仓双票需求',
                summary: '跨仓规格',
                spec_markdown: '# Cross Repo Spec',
                seams: ['calcA', 'calcB'],
                tickets: [
                  { id: 'tA', title: '改 A', description: 'calcA=>9', seam: 'calcA', service_id: 'checkout-web' },
                  { id: 'tB', title: '改 B', description: 'calcB=>7', seam: 'calcB', service_id: 'billing-api' },
                ],
                needs_team_dispatch: false,
                dispatch_reason: '',
              };
              return { ok: true, threadId: opts.threadId, output: spec as unknown as T, rawText: '' };
            }
            if (existsSync(join(opts.cwd, 'src/a.mjs'))) {
              writeFileSync(join(opts.cwd, 'src/a.mjs'), 'export function calcA() { return 9; }\n', 'utf8');
            } else {
              writeFileSync(join(opts.cwd, 'src/b.mjs'), 'export function calcB() { return 7; }\n', 'utf8');
            }
            return { ok: true, threadId: opts.threadId, output: { summary: 'ok', edited_files: [], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T, rawText: '' };
          },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          createJob: (j) => { jobsDb.set(j.id, j); },
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          getJob: (id) => jobsDb.get(id) ?? null,
          routeService: () => null,
          listServices: () => repos.services,
        },
      });
      const started = await runner.start({ title: '跨仓双票需求' });
      const shipped = await runner.onSpecApproved(started.job_id, extractPinnedApproveArgs(started.card));
      assert.equal(shipped.ok, true);
      assert.equal(shipped.deliverables?.length, 2, 'must retain BOTH repository deliverables');
      const prOps = shipped.card.buttons[0]?.ops?.filter((o) => o.op === 'git.draft_pr') ?? [];
      assert.equal(prOps.length, 2, 'must emit one git.draft_pr op per repository');
      assert.deepEqual(
        prOps.map((o) => o.params.service_id).sort(),
        ['billing-api', 'checkout-web'],
      );
    }

    // 9c-2. P0-12: Unresolved ticket service emits 🔀 Choose card (NEVER silently falls back to services[0]!)
    {
      const store = new InMemoryCardStore();
      const jobsDb = new Map<string, JobRecord>();
      const runner = new SpecJobRunner({
        repos,
        triggers,
        worktree,
        cmd,
        codex: {
          async exec<T>(): Promise<CodexExecResult<T>> {
            return { ok: true, threadId: 'th_unres', output: { done: true, summary: 'ok', questions: [] } as unknown as T, rawText: '' };
          },
          async resume<T>(): Promise<CodexExecResult<T>> {
            const spec: SpecPackageOutput = {
              title: '未知服务需求',
              summary: '规格',
              spec_markdown: '# Spec',
              seams: ['seam'],
              tickets: [{ id: 't_unknown', title: '改未知服务', description: 'desc', seam: 's', service_id: 'non-existent-svc' }],
              needs_team_dispatch: false,
              dispatch_reason: '',
            };
            return { ok: true, threadId: 'th_unres', output: spec as unknown as T, rawText: '' };
          },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          createJob: (j) => { jobsDb.set(j.id, j); },
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          getJob: (id) => jobsDb.get(id) ?? null,
          routeService: () => null,
          listServices: () => repos.services,
        },
      });
      const started = await runner.start({ title: '未知服务需求' });
      const res = await runner.onSpecApproved(started.job_id, extractPinnedApproveArgs(started.card));
      assert.equal(res.ok, false);
      assert.equal(res.status, 'unmatched_repo');
      assert.equal(res.card.type, 'choose');
      assert.equal(res.card.buttons[0]?.ops?.[0]?.op, 'config.bind_repo');
    }

    // 9d. P1-10: gather_facts.py uses `--output-dir` (NOT `--url`), dispatch.mjs uses `--input` (NO `--preview`)
    {
      const seenInvocations: Array<{ cmd: string; args: string[] }> = [];
      const vendorDir = join(tmp, 'fake-vendor');
      mkdirSync(join(vendorDir, 'meego'), { recursive: true });
      mkdirSync(join(vendorDir, 'task-ops/skills/aiu-task-operations/scripts'), { recursive: true });
      writeFileSync(join(vendorDir, 'meego/fetch_meego_context.py'), '# stub\n');
      writeFileSync(join(vendorDir, 'meego/gather_facts.py'), '# stub\n');
      writeFileSync(join(vendorDir, 'task-ops/skills/aiu-task-operations/scripts/dispatch.mjs'), '// stub\n');

      const probeCmd: CommandRunner = {
        async run(c, a) {
          seenInvocations.push({ cmd: c, args: [...a] });
          if (a[0]?.endsWith('dispatch.mjs')) {
            return { code: 0, stdout: JSON.stringify({ outcome: 'ready', summary: 'preview ok' }), stderr: '' };
          }
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        },
      };
      const store = new InMemoryCardStore();
      const runner = new SpecJobRunner({
        repos,
        triggers,
        vendorDir,
        worktree,
        cmd: probeCmd,
        codex: {
          async exec<T>(): Promise<CodexExecResult<T>> {
            return { ok: true, threadId: 'th_v', output: { done: true, summary: 'ok', questions: [] } as unknown as T, rawText: '' };
          },
          async resume<T>(): Promise<CodexExecResult<T>> {
            return {
              ok: true,
              threadId: 'th_v',
              output: {
                title: 't',
                summary: 's',
                spec_markdown: '# spec',
                seams: ['s'],
                tickets: [{ id: 't1', title: 't', description: 'd', seam: 's', service_id: 'checkout-web' }],
                needs_team_dispatch: true,
                dispatch_reason: 'team',
              } as unknown as T,
              rawText: '',
            };
          },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
        },
      });
      await runner.start({
        title: 'Meego 需求',
        source_url: 'https://meego.feishu.cn/proj/story/detail/999',
        service_id: 'checkout-web',
        dispatch_group_id: 'oc_team_dispatch_2',
      });
      const gatherCall = seenInvocations.find((i) => i.args[0]?.endsWith('gather_facts.py'));
      const dispatchCall = seenInvocations.find((i) => i.args[0]?.endsWith('dispatch.mjs'));
      assert.ok(gatherCall?.args.includes('--output-dir'), 'gather_facts.py MUST use --output-dir');
      assert.ok(!gatherCall?.args.includes('--url'), 'gather_facts.py MUST NOT use --url');
      assert.ok(dispatchCall?.args.includes('--input'), 'dispatch.mjs MUST use --input');
      assert.ok(!dispatchCall?.args.includes('--preview'), 'dispatch.mjs MUST NOT pass --preview');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 10. S4 Meeting Lifecycle: P1-13 (chat_id guard, real vc +notes), P1-14 (separate preload vs capture, idempotency), P1-15 (custom config/prompt), P1-16 (task due/assignee) ───

test('S4 MeetingJobRunner separates T-10 preload from startEarCapture with custom config/prompt, validates chat_id & task params, requires real minutes text, and makes digest idempotent', async () => {
  const tmp = createTempDir('meeting');
  try {
    const triggers = makeBaseTriggers();
    // Non-default meeting config for P1-15 test
    triggers.meeting.apps = ['ZoomCustom', 'Feishu'];
    triggers.meeting.my_names = ['阿明', 'Ming'];
    triggers.meeting.grill.cadence_s = 25;

    const store = new InMemoryCardStore();
    const meetingsDb = new Map<string, MeetingRecord>();
    const watchNudges: string[] = [];
    let earKilled = false;
    let capturedEarArgs: EarSpawnArgs | null = null;
    const seenLarkCliArgs: string[][] = [];

    const mockNotifier = {
      async sendInterruptCard() { return null; },
      async patchCard() { return true; },
      async sendWatchNudge(text: string) { watchNudges.push(text); return true; },
      async sendDigestMessage() { return true; },
    };

    let digestCodexCalls = 0;
    const mockCodex: CodexRunnerPort = {
      async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        digestCodexCalls++;
        const isReconciled = opts.prompt.includes('Official Feishu Minutes');
        const out: MeetingDigestOutput = {
          title: '风控网关 Q4 评审',
          summary: isReconciled ? '妙记校正：周四灰度上线' : '初版：确定 QPS 5k 基线',
          decisions: ['压测基线对齐为 5000 QPS'],
          action_items: [
            { task: '补充压测脚本', owner: '张三', ddl: '明天', missing_owner: false },
            { task: '确认回滚预案', owner: 'ou_owner_99', ddl: '待定', missing_owner: false },
          ],
          open_questions: ['白名单 TTL 是否缩短到 1h'],
          group_message_draft: isReconciled ? '【妙记校正纪要】周四灰度上线' : '【会后纪要草稿】基线 5000 QPS',
        };
        return { ok: true, threadId: 'th_m1', output: out as unknown as T, rawText: '' };
      },
      async resume<T>(): Promise<CodexExecResult<T>> {
        return { ok: true, threadId: null, output: null, rawText: '' };
      },
    };

    let notesShouldFail = true;
    const mockCmd: CommandRunner = {
      async run(_c, args) {
        seenLarkCliArgs.push([...args]);
        if (notesShouldFail) {
          return { code: 1, stdout: '', stderr: 'minutes not ready' };
        }
        return {
          code: 0,
          stdout: JSON.stringify({ data: { transcript: '官方妙记全文：最终定于周四灰度上线。' } }),
          stderr: '',
        };
      },
    };

    const fixedNow = new Date('2026-11-27T10:00:00+08:00').getTime();
    const meetingRunner = new MeetingJobRunner({
      triggers,
      codex: mockCodex,
      notifier: mockNotifier,
      cmd: mockCmd,
      meetingsDir: join(tmp, 'meetings'),
      now: () => fixedNow,
      ports: {
        upsertCard: (c) => store.upsert(c),
        upsertMeeting: (m) => { meetingsDb.set(m.id, m); },
        getMeeting: (id) => meetingsDb.get(id) ?? null,
        fetchRelatedDocs: async () => ['超长背景文档内容 '.repeat(2000)],
        spawnEar: (args) => {
          capturedEarArgs = args;
          let resolveExit!: () => void;
          const waitForExit = new Promise<void>((r) => { resolveExit = r; });
          return {
            pid: 99999,
            waitForExit,
            kill: () => {
              earKilled = true;
              resolveExit();
            },
          };
        },
      },
    });

    // P1-14: T-10 preload builds <=3k context.md and DOES NOT start spy-ear early!
    const preload = await meetingRunner.preloadMeeting({
      id: 'mtg_no_chat',
      title: '风控网关 Q4 评审',
      start_time: fixedNow + 600_000,
      description: '讨论限流与灰度',
      doc_urls: ['https://doc.example/1'],
      // No chat_id!
    });
    assert.ok(preload.contextTokens <= 3000);
    assert.ok(estimateTokens(readFileSync(preload.contextPath, 'utf8')) <= 3000);
    assert.equal(preload.earStarted, false, 'T-10 preload must NOT start spy-ear early');
    assert.equal(meetingRunner.isEarRunning('mtg_no_chat'), false);

    // P1-14 & P1-15: Separate startEarCapture launches with --started-at, --config-json, --prompt-file!
    const launched = meetingRunner.startEarCapture('mtg_no_chat', { startedAt: fixedNow + 600_000 });
    assert.equal(launched.started, true);
    const earArgs = capturedEarArgs as EarSpawnArgs | null;
    assert.ok(earArgs !== null);
    assert.ok(earArgs.cliArgs.includes('--started-at'));
    assert.ok(earArgs.cliArgs.includes('--config-json'));
    assert.ok(earArgs.cliArgs.includes('--prompt-file'));
    assert.match(earArgs.promptPath, /grill-meeting\.md$/);
    const writtenCfg = JSON.parse(readFileSync(earArgs.configPath, 'utf8')) as {
      apps: string[];
      my_names: string[];
      grill: { cadence_s: number };
    };
    assert.deepEqual(writtenCfg.apps, ['ZoomCustom', 'Feishu']);
    assert.deepEqual(writtenCfg.my_names, ['阿明', 'Ming']);
    assert.equal(writtenCfg.grill.cadence_s, 25);

    // Watch nudge filter: ONLY 🎯 triggers Watch nudge
    const wGap = await meetingRunner.onWhisper({
      meeting_id: 'mtg_no_chat', kind: 'gap', icon: '❓', text: '回滚方案？', topic: 'rb', confidence: 0.9, latency_ms: 800, created_at: fixedNow,
    });
    const wHit = await meetingRunner.onWhisper({
      meeting_id: 'mtg_no_chat', kind: 'mentioned', icon: '🎯', text: '被点名排期', topic: 'sched', confidence: 0.95, latency_ms: 800, created_at: fixedNow,
    });
    assert.equal(wGap.watchNudgeSent, false);
    assert.equal(wHit.watchNudgeSent, true);
    assert.equal(watchNudges.length, 1);

    // P1-13 + P1-14 + P1-16: Post-meeting digest without valid `oc_` chat_id MUST omit group-send button!
    const post1 = await meetingRunner.generatePostMeetingDigest('mtg_no_chat');
    assert.equal(post1.ok, true);
    assert.equal(post1.digestSuccess, true);
    assert.equal(earKilled, true);
    assert.equal(
      post1.card!.buttons.some((b) => b.id === 'send_minutes'),
      false,
      'must NOT offer group-send button or pass meetingId as chat_id when no valid oc_ chat_id exists',
    );
    const todoOps = post1.card!.buttons.find((b) => b.id === 'create_todos')?.ops ?? [];
    assert.equal(todoOps[0]?.params.due, '2026-11-28', '明天 must resolve to lark-cli 1.0.50 plain YYYY-MM-DD');
    assert.equal(todoOps[0]?.params.assignee, undefined, 'display name 张三 must NOT be passed as --assignee');
    assert.equal(todoOps[1]?.params.assignee, 'ou_owner_99', 'valid ou_ ID preserved');
    assert.equal(todoOps[1]?.params.due, undefined, 'unparseable 待定 must be omitted');

    // P1-14: Duplicate meeting-end trigger is idempotent (no second Codex call!)
    const postDup = await meetingRunner.generatePostMeetingDigest('mtg_no_chat');
    assert.equal(postDup.skipped, true);
    assert.equal(digestCodexCalls, 1);

    // P1-13: Failed minutes fetch MUST NOT mark reconciled_from_minutes=true!
    const failedReconcile = await meetingRunner.reconcileWithMinutes('mtg_no_chat', 'min_tok_1');
    assert.equal(failedReconcile.upgraded, false);
    assert.equal(store.get('meeting:mtg_no_chat')?.detail.reconciled_from_minutes, false);
    assert.ok(seenLarkCliArgs.some((a) => a[0] === 'vc' && a[1] === '+notes'), 'must invoke lark-cli vc +notes');

    // P1-13: Once real minutes text is fetched, card upgrades in-place with reconciled_from_minutes=true!
    notesShouldFail = false;
    const okReconcile = await meetingRunner.reconcileWithMinutes('mtg_no_chat', 'min_tok_1');
    assert.equal(okReconcile.upgraded, true);
    assert.equal(okReconcile.card?.detail.reconciled_from_minutes, true);
    assert.match(okReconcile.card?.lines[0] ?? '', /已用飞书妙记校正/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 11. ClockSensor: P1-13 `calendar +agenda`, P1-07 assignee-change Meego reconciliation, 4-workhour waits & 18:00 dedup ───

test('ClockSensor calls calendar +agenda, detects Meego assignee changes, sweeps 4-workhour waits, and dedups 18:00 ledger', async () => {
  const fri19 = new Date(2026, 10, 27, 19, 0, 0, 0).getTime();
  const mon11 = addWorkHours(fri19, 4, '09:00-21:00');
  assert.equal(new Date(mon11).getDay(), 1);
  assert.equal(new Date(mon11).getHours(), 11);

  const triggers = makeBaseTriggers();
  const store = new InMemoryCardStore();
  const cursors = new Map<string, string>();
  const cliCalls: Array<{ cmd: string; args: string[] }> = [];
  const preloadedMeetings: string[] = [];

  const fri10 = new Date(2026, 10, 27, 10, 0, 0, 0).getTime();
  const waits = new Map<string, WaitRecord>([
    [
      'job_ask_1',
      {
        job_id: 'job_ask_1',
        chat_id: 'oc_chat_1',
        after_msg_id: 'om_q1',
        deadline: addWorkHours(fri10, 4, '09:00-21:00'),
        nudged: 0,
      },
    ],
  ]);

  store.upsert({
    thread_key: 'feishu:oc_chat_1',
    job_id: 'job_ask_1',
    type: 'ask',
    channel: 'decide',
    lines: ['【私聊·Bob】需确认环境', '证据：两套配置', '草稿：prod 还是 boe？', '因为：追问'],
    buttons: [{ id: 'ask', label: '发出', primary: true }],
    detail: { chat_id: 'oc_chat_1', draft: 'prod 还是 boe？' },
  });

  // Open Meego card assigned to user_me -> mock fetch_meego_context.py returns reassigned to other_dev
  store.upsert({
    thread_key: 'meego:777',
    job_id: 'job_m777',
    type: 'ready',
    channel: 'decide',
    lines: ['【Meego·#777】已修'],
    buttons: [{ id: 'pr', label: '提 PR', primary: true }],
    detail: {
      scenario: 's3_meego',
      meego_url: 'https://meego.feishu.cn/proj/issue/detail/777',
      freshness: { expected_assignee: 'user_me' },
    },
  });

  let currentNow = new Date(2026, 10, 27, 14, 5, 0, 0).getTime();
  const clock = new ClockSensor({
    triggers,
    now: () => currentNow,
    cmd: {
      async run(c, args) {
        cliCalls.push({ cmd: c, args: [...args] });
        if (c === 'lark-cli' && args[0] === 'calendar') {
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                items: [
                  {
                    event_id: 'cal_ev_1',
                    summary: '架构评审',
                    start_time: new Date(currentNow + 5 * 60_000).toISOString(),
                    chat_id: 'oc_arch_chat',
                  },
                ],
              },
            }),
            stderr: '',
          };
        }
        if (c === 'python3') {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              context: { status: '进行中', assignee: 'other_dev' },
            }),
            stderr: '',
          };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    },
    ports: {
      getCursor: (k) => cursors.get(k) ?? null,
      setCursor: (k, v) => { cursors.set(k, v); },
      listWaits: () => [...waits.values()],
      updateWaitNudged: (jobId, nextDeadline) => {
        const w = waits.get(jobId);
        if (w) { w.nudged = 1; w.deadline = nextDeadline; }
      },
      deleteWait: (jobId) => { waits.delete(jobId); },
      getCardByJobId: (jobId) => store.getByJobId(jobId),
      upsertCard: (c) => store.upsert(c),
      collapseCard: (k, r) => store.collapse(k, r),
      listOpenMeegoCards: () => [store.get('meego:777')!].filter((c) => c.state === 'open'),
      onMeetingPreload: (m) => { preloadedMeetings.push(m.id); },
      formatEveningLedger: () => '打断 2｜待决 7（已处理 6）｜静默搞定 41｜自动撤销 3｜自动执行 5｜采纳率 86%',
      getPendingStyleDiffs: () => ({
        count: 1,
        samples: [{ original: '好的，收到', edited: '收到' }],
      }),
    },
  });

  const t1 = await clock.tick();
  const calCall = cliCalls.find((c) => c.cmd === 'lark-cli' && c.args[0] === 'calendar');
  assert.equal(calCall?.args[1], '+agenda', 'P1-13: ClockSensor MUST use calendar +agenda');
  assert.ok(calCall?.args.includes('--as') && calCall?.args.includes('user'));
  assert.deepEqual(preloadedMeetings, ['cal_ev_1']);
  assert.deepEqual(t1.meegoCollapsed, ['meego:777'], 'P1-07: reassigned Meego card must auto-collapse');
  assert.deepEqual(t1.waitsNudged, ['job_ask_1']);
  assert.equal(store.get('feishu:oc_chat_1')?.channel, 'digest');

  // Tick 2 at 18:10 -> 18:00 ledger + style proposal + second wait timeout -> Report
  currentNow = new Date(2026, 10, 27, 18, 10, 0, 0).getTime();
  const t2 = await clock.tick();
  assert.deepEqual(t2.digestSlotsFired, ['18:00']);
  assert.equal(t2.styleProposalCreated, true);
  assert.deepEqual(t2.waitsEscalatedToReport, ['job_ask_1']);
  assert.equal(store.get('feishu:oc_chat_1')?.type, 'report');

  // Tick 3 at 18:20 -> deduped
  currentNow = new Date(2026, 10, 27, 18, 20, 0, 0).getTime();
  const t3 = await clock.tick();
  assert.deepEqual(t3.digestSlotsFired, []);
});


// ─── 12. Round 2 GitWorktreeManager: NUL `-z` non-ASCII paths, snapshotCandidateTree, lockFile, pushRefspec/remoteHeadSha, strict origin/<base> (P0-04, P1-01) ───

test('Round 2 GitWorktreeManager handles non-ASCII -z paths, non-destructive candidate tree snapshots, mode+blob locks, and exact refspec push', async () => {
  const tmp = createTempDir('wt-r2');
  try {
    const bareRemote = join(tmp, 'origin.git');
    mkdirSync(bareRemote, { recursive: true });
    execFileSync('git', ['init', '--bare'], { cwd: bareRemote, env: HERMETIC_GIT_ENV, stdio: 'pipe' });

    const repo = createTempGitRepo(tmp, {
      'src/旧模块.mjs': 'export const oldMod = 1;\n',
      'src/app.mjs': 'export const ok = true;\n',
    });
    execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: repo, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: repo, env: HERMETIC_GIT_ENV, stdio: 'pipe' });

    const cmd = createHermeticCommandRunner();
    const mgr = new GitWorktreeManager(cmd);
    const wt = join(tmp, 'wt-utf8');
    await mgr.fetch(repo);
    await mgr.create(repo, wt, 'main', 'spy/utf8-r2');
    const baseSha = await mgr.headSha(wt, 'HEAD');

    // Rename non-ASCII file + create untracked non-ASCII test file
    execFileSync('git', ['mv', 'src/旧模块.mjs', 'src/新模块.mjs'], { cwd: wt, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
    mkdirSync(join(wt, 'test'), { recursive: true });
    const utf8TestRel = 'test/风控_校验.test.mjs';
    writeFileSync(join(wt, utf8TestRel), 'export const passed = true;\n', 'utf8');

    const changed = await mgr.changedFilesSince(wt, baseSha);
    assert.ok(changed.includes('src/旧模块.mjs'), 'must parse old side of UTF-8 rename verbatim');
    assert.ok(changed.includes('src/新模块.mjs'), 'must parse new side of UTF-8 rename verbatim');
    assert.ok(changed.includes(utf8TestRel), 'must parse untracked UTF-8 test path verbatim without octal escaping');

    // snapshotCandidateTree must return immutable 40-char tree SHA without mutating real worktree index!
    const stagedBefore = execFileSync('git', ['diff', '--cached', '--name-only'], {
      cwd: wt,
      env: HERMETIC_GIT_ENV,
      encoding: 'utf8',
    });
    const treeSha1 = await mgr.snapshotCandidateTree(wt);
    assert.match(treeSha1, /^[0-9a-f]{40}$/);
    const stagedAfter = execFileSync('git', ['diff', '--cached', '--name-only'], {
      cwd: wt,
      env: HERMETIC_GIT_ENV,
      encoding: 'utf8',
    });
    assert.equal(stagedAfter, stagedBefore, 'snapshotCandidateTree must NOT mutate worktree index');

    // lockFile captures Git tree mode + 40-char gitBlobSha and rejects missing files
    const lock1 = await mgr.lockFile(wt, utf8TestRel);
    assert.equal(lock1.path, utf8TestRel);
    assert.equal(lock1.mode, '100644');
    assert.match(lock1.blobSha, /^[0-9a-f]{40}$/);
    await assert.rejects(() => mgr.lockFile(wt, 'test/does-not-exist.test.mjs'));

    chmodSync(join(wt, utf8TestRel), 0o755);
    const lockExec = await mgr.lockFile(wt, utf8TestRel);
    assert.equal(lockExec.mode, '100755', 'lockFile must detect executable bit changes');
    chmodSync(join(wt, utf8TestRel), 0o644);

    // P1-01: pushRefspec pushes exact commit SHA & remoteHeadSha verifies it
    const commitSha = await mgr.commitAll(wt, 'r2 utf8 commit');
    await mgr.pushRefspec(wt, commitSha, 'spy/exact-sha-branch');
    const remoteSha = await mgr.remoteHeadSha(wt, 'spy/exact-sha-branch');
    assert.equal(remoteSha, commitSha);
    assert.equal(await mgr.remoteHeadSha(wt, 'spy/non-existent-branch'), null);

    // P1-01: When origin exists, rebaseDryRun against missing origin/<base> MUST fail (no silent local fallback!)
    const dryMissing = await mgr.rebaseDryRun(wt, 'missing-base-branch');
    assert.equal(dryMissing.ok, false, 'must fail when origin remote exists and origin/<base> does not resolve');

    await mgr.remove(repo, wt);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 13. Round 2 FixJobRunner: Shell -c quoting, red/green/review validators, full diff >12k, post-rebase re-verify, crash budget & ownership (P0-03/04/05/06, P1-02/07) ───

test('Round 2 FixJobRunner enforces shell -c safety, strict red/green/review gates, untruncated review diff, post-rebase re-verification, lifetime cap, and ownership', async () => {
  const tmp = createTempDir('fix-r2');
  try {
    const cmd = createHermeticCommandRunner();

    // P1-02: Explicit `sh -c` and `bash -c` templates rewrite {{var}} to positional "$1" (no shell injection!)
    const evilMarker = join(tmp, 'pwned-shell-c');
    const malicious = `case "double" 'single' $(touch ${evilMarker})`;
    const rSh = await executeParameterizedCommand(
      cmd,
      `sh -c "node -e 'console.log(process.argv[1])' '{{test_name}}'"`,
      { test_name: malicious },
      tmp,
    );
    assert.equal(rSh.code, 0, `sh -c failed: ${rSh.stderr}`);
    assert.equal(rSh.stdout.trim(), malicious);
    assert.equal(existsSync(evilMarker), false, 'sh -c must NEVER execute injected $(...)');

    const rBash = await executeParameterizedCommand(
      cmd,
      `bash -c "node -e 'console.log(process.argv[1])' '{{test_name}}'"`,
      { test_name: malicious },
      tmp,
    );
    assert.equal(rBash.code, 0, `bash -c failed: ${rBash.stderr}`);
    assert.equal(rBash.stdout.trim(), malicious);
    assert.equal(existsSync(evilMarker), false, 'bash -c must NEVER execute injected $(...)');

    // P0-04: validateRedTestFailure rejects Go build failures, SyntaxError, 0-test runs; accepts executed failing tests
    assert.equal(
      validateRedTestFailure({ code: 1, stdout: '', stderr: 'FAIL example/payment [build failed]\n./pay_test.go:12: undefined: MissingSymbol' }).ok,
      false,
      'Go [build failed] must be rejected as red test failure',
    );
    assert.equal(
      validateRedTestFailure({ code: 1, stdout: '', stderr: 'SyntaxError: Unexpected token }' }).ok,
      false,
      'SyntaxError must be rejected as red test failure',
    );
    assert.equal(
      validateRedTestFailure({ code: 1, stdout: '0 passed, 0 failed', stderr: '' }).ok,
      false,
      '0 passed 0 failed must be rejected',
    );
    const r2FailTap =
      "TAP version 13\nnot ok 1 - null sku\n  ---\n  type: 'test'\n  failureType: 'testCodeFailure'\n  ...\n1..1\n# tests 1\n# fail 1\n";
    assert.equal(
      validateRedTestFailure(
        {
          code: 1,
          stdout: r2FailTap,
          stderr: '',
          structuredTapReports: [r2FailTap],
        },
        'null sku',
      ).ok,
      true,
    );

    // P0-04: validateGreenTestExecution rejects 0-test green runs
    assert.equal(
      validateGreenTestExecution({ code: 0, stdout: '# tests 0\n# pass 0\n', stderr: '' }, 'handles null sku').ok,
      false,
      '0-test green run must be rejected',
    );
    assert.equal(
      validateGreenTestExecution({ code: 0, stdout: '?   example/pkg [no test files]\n', stderr: '' }, 'handles null sku').ok,
      false,
    );
    const r2PassTap = 'TAP version 13\nok 1 - handles null sku\n1..1\n# tests 1\n# pass 1\n';
    assert.equal(
      validateGreenTestExecution(
        { code: 0, stdout: r2PassTap, stderr: '', structuredTapReports: [r2PassTap] },
        'handles null sku',
      ).ok,
      true,
    );

    // P0-03 / R3-33: validateReviewAxisResult enforces required fields AND additionalProperties: false!
    assert.equal(
      validateReviewAxisResult(
        {
          ok: true,
          threadId: null,
          output: { axis: 'standards', approved: true, blockers: [] } as unknown as ReviewAxisOutput,
          rawText: '',
        },
        'standards',
        'a'.repeat(40),
      ).passed,
      false,
      'missing judgments array must fail local schema validation',
    );
    assert.equal(
      validateReviewAxisResult(
        {
          ok: true,
          threadId: null,
          output: { axis: 'spec', approved: true, blockers: [], judgments: [], unexpected: true } as unknown as ReviewAxisOutput,
          rawText: '',
        },
        'spec',
        'a'.repeat(40),
      ).passed,
      false,
      'unexpected extra property must fail additionalProperties: false validation',
    );
    assert.equal(
      validateReviewAxisResult(
        {
          ok: true,
          threadId: null,
          output: { axis: 'spec', approved: true, blockers: [], judgments: [] },
          rawText: '',
        },
        'spec',
        'a'.repeat(40),
      ).passed,
      true,
    );

    // P1-07: parseMeegoContextOutput decodes `parsed.context`; missing assignee / failed fetch rejected when only_assigned_to_me=true
    const decoded = parseMeegoContextOutput(
      JSON.stringify({ ok: true, context: { work_item_id: '888', title: '空指针', status: '处理中', assignee: 'user_me', module: '下单页' } }),
    );
    assert.equal(decoded.ok, true);
    assert.equal(decoded.id, '888');
    assert.equal(decoded.assignee, 'user_me');
    assert.equal(decoded.status, '处理中');

    const repoDir = createTempGitRepo(tmp, {
      'src/sku.mjs': 'export function formatSku(item) { return item.sku.trim(); }\n',
      'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
    });
    const wtRoot = join(tmp, 'worktrees');
    const repos = makeReposConfig(repoDir, wtRoot);
    const triggers = makeBaseTriggers();
    const worktree = new GitWorktreeManager(cmd);

    const meegoPush: ParsedMeegoPush = {
      chat_id: 'oc_meego',
      message_id: 'om_r2_1',
      url: 'https://meego.feishu.cn/proj/issue/detail/9001',
      item_type: 'issue',
      item_id: '9001',
      raw_text: '下单页异常',
      received_at: Date.now(),
    };

    // P1-07: Missing assignee AND failed fetch BOTH skip when only_assigned_to_me=true
    for (const ctx of [
      { ok: true, id: '9001', title: '缺负责人', module: '下单页' },
      { ok: false, id: '9001', unavailable: true, error: 'openapi 500' },
    ]) {
      const store = new InMemoryCardStore();
      const runner = new FixJobRunner({
        repos,
        triggers,
        worktree,
        cmd,
        codex: {
          async exec() { throw new Error('must not run codex when assignee is missing/unavailable'); },
          async resume() { throw new Error('unexpected'); },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ctx,
        },
      });
      const res = await runner.runMeegoBug(meegoPush);
      assert.equal(res.status, 'skipped_not_assigned');
    }

    const baseDiag: DiagnoseOutput = {
      reproducible: true,
      summary: '空 sku',
      root_cause: '未判空',
      hypotheses: ['null sku'],
      evidence: ['src/sku.mjs:1'],
      seam: 'src/sku.mjs#formatSku',
      test_plan: 'assert formatSku({sku:null})===""',
      recommended_mitigation: 'none',
      suspect_commit: '',
      minimal_ask: '',
      ambiguity_kind: 'none',
      ambiguity_question: '',
      design_options: [],
    };

    // (a) Full diff > 15k reaches BOTH parallel reviewers + UTF-8 test file + mergeJobResult preserves spec_session + post-rebase re-verification!
    {
      const store = new InMemoryCardStore();
      const jobsDb = new Map<string, JobRecord>();
      const reviewPrompts: string[] = [];
      const seenTreeShas = new Set<string>();
      const savedEpisodeStates: Array<{ episodeKey: string; base_sha: string; red_locks: unknown[] }> = [];
      let mainAdvancedDuringGreen = false;
      const tailMarker = 'TAIL_MARKER_PAST_15000_CHARS_VERIFIED';

      const runner = new FixJobRunner({
        repos,
        triggers,
        worktree,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              return { ok: true, threadId: 'th_full', output: baseDiag as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('red.json')) {
              writeFileSync(
                join(opts.cwd, 'test/风控_校验.test.mjs'),
                'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { formatSku } from "../src/sku.mjs";\ntest("null sku utf8", () => assert.equal(formatSku({ sku: null }), ""));\n',
                'utf8',
              );
              return {
                ok: true,
                threadId: 'th_full',
                output: {
                  test_files: ['test/风控_校验.test.mjs'],
                  focused_test_vars: { pkg: '', file: 'test/风控_校验.test.mjs', test_name: 'null sku utf8' },
                  expected_failure_reason: 'TypeError',
                } as unknown as T,
                rawText: '',
              };
            }
            if (opts.outputSchemaPath?.endsWith('review.json')) {
              reviewPrompts.push(opts.prompt);
              const treeMatch = opts.prompt.match(/Candidate Tree SHA:\s*([0-9a-f]{40})/);
              if (treeMatch?.[1]) seenTreeShas.add(treeMatch[1]);
              const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
              return {
                ok: true,
                threadId: null,
                output: { axis, approved: true, blockers: [], judgments: ['looks good'] } as unknown as T,
                rawText: JSON.stringify({ axis, approved: true }),
              };
            }
            if (opts.outputSchemaPath?.endsWith('pr.json')) {
              return {
                ok: true,
                threadId: null,
                output: { title: 'fix: utf8 sku', summary: '已修', body: 'body', meego_comment: 'done' } as unknown as T,
                rawText: '',
              };
            }
            throw new Error(`unexpected schema ${opts.outputSchemaPath}`);
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            // Produce >15,000 char diff so we prove reviewers see the ENTIRE diff past 12k!
            const padding = Array.from({ length: 220 }, (_, i) => `// padding-line-${i}-${'x'.repeat(65)}`).join('\n');
            writeFileSync(
              join(opts.cwd, 'src/sku.mjs'),
              `${padding}\n// ${tailMarker}\nexport function formatSku(item) { return (item?.sku ?? "").trim(); }\n`,
              'utf8',
            );
            // Advance `main` with a non-conflicting commit so Step 5 rebase changes HEAD^{tree} SHA!
            if (!mainAdvancedDuringGreen) {
              mainAdvancedDuringGreen = true;
              writeFileSync(join(repoDir, 'docs-upstream.md'), 'upstream main moved\n', 'utf8');
              execFileSync('git', ['add', 'docs-upstream.md'], { cwd: repoDir, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
              execFileSync('git', ['commit', '-m', 'upstream main commit'], { cwd: repoDir, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
            }
            return {
              ok: true,
              threadId: opts.threadId,
              output: { summary: 'fix', edited_files: ['src/sku.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T,
              rawText: '',
            };
          },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          createJob: (j) => {
            jobsDb.set(j.id, { ...j, result: { ...(j.result ?? {}), spec_session: { keepMe: true } } });
          },
          getJob: (id) => jobsDb.get(id) ?? null,
          updateJob: (id, patch) => {
            const cur = jobsDb.get(id);
            if (cur) jobsDb.set(id, { ...cur, ...patch });
          },
          mergeJobResult: (id, patch) => {
            const cur = jobsDb.get(id);
            if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } });
          },
          saveEpisodeState: (episodeKey, state) => {
            savedEpisodeStates.push({ episodeKey, ...state });
          },
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '9001', title: '下单页异常', module: '下单页', assignee: 'user_me' }),
        },
      });

      const res = await runner.runMeegoBug(meegoPush, { jobId: 'job_r2_full' });
      assert.equal(res.status, 'ready', `got ${res.status}: ${res.failureReason}`);
      // 2 initial review calls + 2 post-rebase review calls = 4 review calls across 2 distinct tree SHAs!
      assert.equal(reviewPrompts.length, 4, 'post-rebase tree change must trigger fresh dual-axis review');
      assert.equal(seenTreeShas.size, 2, 'must review both pre-rebase and post-rebase tree SHAs');
      for (const prompt of reviewPrompts) {
        assert.ok(prompt.includes(tailMarker), 'review prompt must contain complete diff past 12,000 chars');
      }
      assert.equal(savedEpisodeStates.length, 1);
      assert.equal(savedEpisodeStates[0]!.red_locks.length, 1);

      const savedJob = jobsDb.get('job_r2_full');
      assert.deepEqual(savedJob?.result?.spec_session, { keepMe: true }, 'mergeJobResult must never wipe spec_session');
      assert.ok(Array.isArray(savedJob?.result?.review_records) && (savedJob?.result?.review_records as unknown[]).length === 4);
    }

    // (a2) Post-rebase tree change when 2-round budget is ALREADY exhausted MUST surface 🧾 Report (never ship unreviewed rebased SHA!)
    {
      const store = new InMemoryCardStore();
      let reviewRound = 0;
      let mainMovedRound2 = false;
      const runner = new FixJobRunner({
        repos,
        triggers,
        worktree,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              return { ok: true, threadId: 'th_rb_cap', output: baseDiag as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('red.json')) {
              writeFileSync(
                join(opts.cwd, 'test/rbcap.test.mjs'),
                'import test from "node:test"; import assert from "node:assert/strict"; import { formatSku } from "../src/sku.mjs"; test("rbcap", () => assert.equal(formatSku({ sku: null }), ""));\n',
                'utf8',
              );
              return {
                ok: true,
                threadId: 'th_rb_cap',
                output: { test_files: ['test/rbcap.test.mjs'], focused_test_vars: { pkg: '', file: 'test/rbcap.test.mjs', test_name: 'rbcap' }, expected_failure_reason: 'err' } as unknown as T,
                rawText: '',
              };
            }
            if (opts.outputSchemaPath?.endsWith('review.json')) {
              const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
              const treeMatch = opts.prompt.match(/Candidate Tree SHA:\s*([0-9a-f]{40})/);
              if (axis === 'standards') reviewRound++;
              // Round 1: blocker forces round 2 (using both rounds of the 2-round budget!)
              if (reviewRound === 1 && axis === 'standards') {
                return {
                  ok: true,
                  threadId: null,
                  output: {
                    axis,
                    approved: false,
                    blockers: [{ file: 'src/sku.mjs', line: 1, issue: 'add explicit comment', fix_hint: 'add comment' }],
                    judgments: [],
                  } as unknown as T,
                  rawText: '',
                };
              }
              return {
                ok: true,
                threadId: null,
                output: { axis, approved: true, blockers: [], judgments: [] } as unknown as T,
                rawText: '',
              };
            }
            throw new Error(`unexpected schema ${opts.outputSchemaPath}`);
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            writeFileSync(join(opts.cwd, 'src/sku.mjs'), '// round fix\nexport function formatSku(i) { return (i?.sku ?? "").trim(); }\n', 'utf8');
            if (reviewRound >= 1 && !mainMovedRound2) {
              mainMovedRound2 = true;
              writeFileSync(join(repoDir, 'docs-upstream-round2.md'), 'upstream moved after round 2\n', 'utf8');
              execFileSync('git', ['add', 'docs-upstream-round2.md'], { cwd: repoDir, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
              execFileSync('git', ['commit', '-m', 'upstream main round 2'], { cwd: repoDir, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
            }
            return { ok: true, threadId: opts.threadId, output: { summary: 'fix', edited_files: ['src/sku.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T, rawText: '' };
          },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '9001', title: 'rb cap', module: '下单页', assignee: 'user_me' }),
        },
      });
      const res = await runner.runMeegoBug(meegoPush);
      assert.equal(res.status, 'report', 'post-rebase tree change with exhausted 2-round budget MUST surface Report, never Ready PR');
      assert.equal(res.card?.type, 'report');
    }

    // (b) Mode change on locked red test file during green is rejected!
    {
      const store = new InMemoryCardStore();
      const runner = new FixJobRunner({
        repos,
        triggers,
        worktree,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              return { ok: true, threadId: 'th_mode', output: baseDiag as unknown as T, rawText: '' };
            }
            writeFileSync(
              join(opts.cwd, 'test/mode.test.mjs'),
              'import test from "node:test"; import assert from "node:assert/strict"; import { formatSku } from "../src/sku.mjs"; test("m", () => assert.equal(formatSku({sku:null}), ""));\n',
              'utf8',
            );
            return {
              ok: true,
              threadId: 'th_mode',
              output: { test_files: ['test/mode.test.mjs'], focused_test_vars: { pkg: '', file: 'test/mode.test.mjs', test_name: 'm' }, expected_failure_reason: 'err' } as unknown as T,
              rawText: '',
            };
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            writeFileSync(join(opts.cwd, 'src/sku.mjs'), 'export function formatSku(i) { return (i?.sku ?? "").trim(); }\n', 'utf8');
            chmodSync(join(opts.cwd, 'test/mode.test.mjs'), 0o755);
            return { ok: true, threadId: opts.threadId, output: { summary: 'fix', edited_files: ['src/sku.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T, rawText: '' };
          },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '9001', title: 'mode check', module: '下单页', assignee: 'user_me' }),
        },
      });
      const res = await runner.runMeegoBug(meegoPush);
      assert.equal(res.status, 'report');
      assert.match(res.failureReason ?? '', /红测文件被篡改|权限变化/);
    }

    // (c) P0-05 crash-recovery lifetime budget (`consumeFixAttempt` returns allowed=false -> stops immediately without launching round 3)
    {
      const store = new InMemoryCardStore();
      let resumeCalls = 0;
      const runner = new FixJobRunner({
        repos,
        triggers,
        worktree,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              return { ok: true, threadId: 'th_cap', output: baseDiag as unknown as T, rawText: '' };
            }
            writeFileSync(
              join(opts.cwd, 'test/cap.test.mjs'),
              'import test from "node:test"; import assert from "node:assert/strict"; import { formatSku } from "../src/sku.mjs"; test("c", () => assert.equal(formatSku({sku:null}), ""));\n',
              'utf8',
            );
            return {
              ok: true,
              threadId: 'th_cap',
              output: { test_files: ['test/cap.test.mjs'], focused_test_vars: { pkg: '', file: 'test/cap.test.mjs', test_name: 'c' }, expected_failure_reason: 'err' } as unknown as T,
              rawText: '',
            };
          },
          async resume() {
            resumeCalls++;
            throw new Error('must NOT call resume when persistent consumeFixAttempt denies round');
          },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          consumeFixAttempt: () => ({ allowed: false, attempts: 2 }),
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '9001', title: 'cap check', module: '下单页', assignee: 'user_me' }),
        },
      });
      const res = await runner.runMeegoBug(meegoPush);
      assert.equal(res.status, 'report');
      assert.equal(resumeCalls, 0);
      assert.match(res.failureReason ?? '', /持久化修复上限.*2\/2/);
    }

    // (d) P0-06 stale episode ownership returns `superseded` and NEVER overwrites card!
    {
      const store = new InMemoryCardStore();
      let owned = true;
      const runner = new FixJobRunner({
        repos,
        triggers,
        worktree,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              // Simulate a newer episode taking ownership while diagnose ran!
              owned = false;
              return { ok: true, threadId: 'th_stale', output: { ...baseDiag, reproducible: false } as unknown as T, rawText: '' };
            }
            throw new Error('unexpected');
          },
          async resume() { throw new Error('unexpected'); },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          isEpisodeStillOwned: () => owned,
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
        },
      });
      const res = await runner.runSocAlert(
        {
          chat_id: 'oc_soc',
          message_id: 'om_stale',
          rule_id: 'RC_FREQ_STALE',
          service: 'risk.gateway.api',
          error: 'err',
          recovered: false,
          is_p0: false,
          rate_per_min: null,
          raw_text: 'alert',
          received_at: Date.now(),
        },
        { fp: 'fp_stale_ep', jobId: 'job_old', episodeGen: 1 },
      );
      assert.equal(res.status, 'superseded');
      assert.equal(store.upsertHistory.length, 0, 'superseded episode must NEVER publish a card');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 14. Round 2 SpecJobRunner: Unknown explicit ticket.service_id + onRepoBound, canonical repo dedup, R2-01 pinned plan, REAL dispatch.mjs preview (P0-12, R2-01, P1-10, P1-11) ───

test('Round 2 SpecJobRunner rejects unknown ticket.service_id and resumes via onRepoBound, deduplicates aliased repo paths, pins ticket plan, and passes real dispatch.mjs preview', async () => {
  const tmp = createTempDir('spec-r2');
  try {
    const repoA = createTempGitRepo(
      tmp,
      {
        'src/a.mjs': 'export function calcA(x) { return x; }\n',
        'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
      },
      'repo-real',
    );
    const repoAliasLink = join(tmp, 'repo-symlink');
    symlinkSync(repoA, repoAliasLink);
    assert.equal(canonicalRepoPath(repoA), canonicalRepoPath(repoAliasLink));

    const aliasService: ServiceConfig = {
      id: 'checkout-alias',
      repo: repoAliasLink,
      match: { keywords: ['别名服务'] },
      test_cmd: 'node --test test/*.test.mjs',
      focused_test_cmd: 'node --test {{file}}',
      lint_cmd: 'node -e "process.exit(0)"',
    };

    const wtRoot = join(tmp, 'worktrees');
    const repos = makeReposConfig(repoA, wtRoot, [aliasService]);
    const triggers = makeBaseTriggers();
    const cmd = createHermeticCommandRunner();
    const worktree = new GitWorktreeManager(cmd);

    // 14a. Unknown explicit ticket.service_id stays unresolved EVEN WITH session.serviceId set, then onRepoBound resumes to pr_ready!
    {
      const store = new InMemoryCardStore();
      const jobsDb = new Map<string, JobRecord>();
      const runner = new SpecJobRunner({
        repos,
        triggers,
        worktree,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('grill-round.json')) {
              return { ok: true, threadId: 'th_bind', output: { done: true, summary: 'done', questions: [] } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('red.json')) {
              writeFileSync(
                join(opts.cwd, 'test/bind.test.mjs'),
                'import test from "node:test"; import assert from "node:assert/strict"; import { calcA } from "../src/a.mjs"; test("bind", () => assert.equal(calcA(2), 6));\n',
                'utf8',
              );
              return { ok: true, threadId: 'th_bind_r', output: { test_files: ['test/bind.test.mjs'], focused_test_vars: { pkg: '', file: 'test/bind.test.mjs', test_name: 'bind' }, expected_failure_reason: '2!=6' } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('review.json')) {
              const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
              return { ok: true, threadId: null, output: { axis, approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('pr.json')) {
              return { ok: true, threadId: null, output: { title: 'feat: bound', summary: '已绑定并完成', body: 'body', meego_comment: '' } as unknown as T, rawText: '' };
            }
            throw new Error(`unexpected ${opts.outputSchemaPath}`);
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('spec.json')) {
              const spec: SpecPackageOutput = {
                title: '未知服务绑定恢复',
                summary: '规格',
                spec_markdown: '# Spec',
                seams: ['calcA'],
                tickets: [{ id: 't_mystery', title: '乘三', description: 'calcA(x)=x*3', seam: 'calcA', service_id: 'totally-unknown-svc' }],
                needs_team_dispatch: false,
                dispatch_reason: '',
              };
              return { ok: true, threadId: opts.threadId, output: spec as unknown as T, rawText: '' };
            }
            writeFileSync(join(opts.cwd, 'src/a.mjs'), 'export function calcA(x) { return x * 3; }\n', 'utf8');
            return { ok: true, threadId: opts.threadId, output: { summary: 'ok', edited_files: ['src/a.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T, rawText: '' };
          },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          createJob: (j) => { jobsDb.set(j.id, j); },
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          getJob: (id) => jobsDb.get(id) ?? null,
          routeService: () => null,
          listServices: () => repos.services,
        },
      });

      // Pass session.service_id='checkout-web', yet ticket explicitly specifies 'totally-unknown-svc'!
      const started = await runner.start({ title: '未知服务绑定恢复', service_id: 'checkout-web' });
      // R2-01: Spec review card must pin structured tickets plan in detail & approve_spec op
      const approveOp = started.card.buttons.find((b) => b.id === 'approve_spec')?.ops?.[0];
      assert.ok(Array.isArray(approveOp?.params.tickets), 'R2-01: approve_spec op must pin structured tickets');

      const unresolved = await runner.onSpecApproved(started.job_id, extractPinnedApproveArgs(started.card));
      assert.equal(unresolved.ok, false);
      assert.equal(unresolved.outcome, 'failed');
      assert.equal(unresolved.status, 'unmatched_repo', 'unknown explicit ticket.service_id must NOT fall back to session.serviceId');
      assert.ok(unresolved.card.detail.resume_after_bind);

      // Now bind to 'checkout-web' via onRepoBound -> resumes and ships!
      const resumed = await runner.onRepoBound(unresolved.card.detail.resume_after_bind!, 'checkout-web');
      assert.equal(resumed.ok, true);
      assert.equal(resumed.outcome, 'ok');
      assert.equal(resumed.status, 'pr_ready');
      assert.equal(resumed.deliverables?.length, 1);
      // Verify mergeJobResult preserved BOTH spec_session and review_records
      const savedJob = jobsDb.get(started.job_id);
      assert.ok(savedJob?.result?.spec_session);
      assert.ok(Array.isArray(savedJob?.result?.review_records));
    }

    // 14b. Two ServiceConfigs pointing to SAME canonical repo (real path + symlink) collapse into ONE worktree/deliverable/PR + REAL dispatch.mjs preview!
    {
      const store = new InMemoryCardStore();
      const jobsDb = new Map<string, JobRecord>();
      const realVendorDir = resolve(process.cwd(), 'vendor', 'aiu');
      assert.equal(existsSync(join(realVendorDir, 'task-ops/skills/aiu-task-operations/scripts/dispatch.mjs')), true);

      let ticketIdx = 0;
      const runner = new SpecJobRunner({
        repos,
        triggers,
        vendorDir: realVendorDir,
        ctxDir: join(tmp, 'ctx'),
        worktree,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('grill-round.json')) {
              return { ok: true, threadId: 'th_dedup', output: { done: true, summary: 'done', questions: [] } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('red.json')) {
              ticketIdx++;
              if (ticketIdx === 1) {
                writeFileSync(join(opts.cwd, 'test/d1.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { calcA } from "../src/a.mjs"; test("d1", () => assert.equal(calcA(5), 10));\n', 'utf8');
                return { ok: true, threadId: 'th_d1', output: { test_files: ['test/d1.test.mjs'], focused_test_vars: { pkg: '', file: 'test/d1.test.mjs', test_name: 'd1' }, expected_failure_reason: '5!=10' } as unknown as T, rawText: '' };
              }
              assert.equal(existsSync(join(opts.cwd, 'test/d1.test.mjs')), true, 'aliased service ticket 2 must share SAME worktree with ticket 1');
              writeFileSync(join(opts.cwd, 'test/d2.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { calcA } from "../src/a.mjs"; test("d2", () => assert.equal(calcA(-1), 0));\n', 'utf8');
              return { ok: true, threadId: 'th_d2', output: { test_files: ['test/d2.test.mjs'], focused_test_vars: { pkg: '', file: 'test/d2.test.mjs', test_name: 'd2' }, expected_failure_reason: '-2!=0' } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('review.json')) {
              const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
              return { ok: true, threadId: null, output: { axis, approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('pr.json')) {
              return { ok: true, threadId: null, output: { title: 'feat: deduped repo', summary: '单仓合一', body: 'body', meego_comment: '' } as unknown as T, rawText: '' };
            }
            throw new Error(`unexpected ${opts.outputSchemaPath}`);
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('spec.json')) {
              const spec: SpecPackageOutput = {
                title: '同仓别名合并与真实派单预览',
                summary: '规格',
                spec_markdown: '# Dedup Spec',
                seams: ['calcA'],
                tickets: [
                  { id: 't1', title: '票1', description: 'calcA(x)=x*2', seam: 'calcA', service_id: 'checkout-web' },
                  { id: 't2', title: '票2', description: 'calcA(x<0)=0', seam: 'calcA', service_id: 'checkout-alias' },
                ],
                needs_team_dispatch: true,
                dispatch_reason: '需要团队协同',
              };
              return { ok: true, threadId: opts.threadId, output: spec as unknown as T, rawText: '' };
            }
            if (ticketIdx === 1) {
              writeFileSync(join(opts.cwd, 'src/a.mjs'), 'export function calcA(x) { return x * 2; }\n', 'utf8');
            } else {
              writeFileSync(join(opts.cwd, 'src/a.mjs'), 'export function calcA(x) { return x < 0 ? 0 : x * 2; }\n', 'utf8');
            }
            return { ok: true, threadId: opts.threadId, output: { summary: 'ok', edited_files: ['src/a.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T, rawText: '' };
          },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          createJob: (j) => { jobsDb.set(j.id, j); },
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          getJob: (id) => jobsDb.get(id) ?? null,
          routeService: () => null,
          listServices: () => repos.services,
        },
      });

      const started = await runner.start({
        title: '同仓别名合并与真实派单预览',
        dispatch_group_id: 'oc_real_dispatch_grp',
      });
      // REAL pinned dispatch.mjs preview succeeded and surfaced dispatch card with validated plan JSON!
      const dispatchCard = store.get(`spec:${started.job_id}:dispatch`);
      assert.ok(dispatchCard, 'real vendored dispatch.mjs preview must succeed and emit dispatch card');
      const planFile = dispatchCard!.detail.dispatch_plan_file!;
      assert.ok(planFile && existsSync(planFile));
      const planJson = JSON.parse(readFileSync(planFile, 'utf8')) as Record<string, unknown>;
      assert.equal(typeof planJson.requestId, 'string');
      assert.equal((planJson.scope as Record<string, unknown>).action, 'create-only');
      assert.equal('summary' in (planJson.task as Record<string, unknown>), false, 'plan.task must NOT contain unsupported summary field');

      const shipped = await runner.onSpecApproved(started.job_id, extractPinnedApproveArgs(started.card));
      assert.equal(shipped.ok, true);
      assert.equal(shipped.deliverables?.length, 1, 'two aliased services sharing canonical repo path must produce ONE deliverable');
      const prOps = shipped.card.buttons[0]?.ops?.filter((o) => o.op === 'git.draft_pr') ?? [];
      assert.equal(prOps.length, 1, 'must emit ONE git.draft_pr op for deduplicated canonical repo');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 15. Round 2 FeishuSensor: +chat-list pagination, --profile, (ts,msgId) ties, contiguous cursor on deferred triage failure, unrecognized envelope freshness, ambiguous multi-wait (P0-07, P1-05, P1-06) ───

test('Round 2 FeishuSensor paginates +chat-list with --profile, breaks same-ms ties by msgId, keeps contiguous cursor on deferred triage failure, rejects unknown envelopes, and avoids blind multi-wait consumption', async () => {
  const triggers = makeBaseTriggers();
  const cursors = new Map<string, string>();
  const cliArgsSeen: string[][] = [];
  const routedReplies: IncomingReplyEvent[] = [];
  let pollRound = 1;

  const mockCmd: CommandRunner = {
    async run(_c, args): Promise<CommandResult> {
      cliArgsSeen.push([...args]);
      if (args.includes('+chat-list')) {
        const ptIdx = args.indexOf('--page-token');
        const pageToken = ptIdx >= 0 ? args[ptIdx + 1] : undefined;
        if (!pageToken) {
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                items: [{ chat_id: 'oc_p1', chat_mode: 'p2p', name: 'Page1' }],
                has_more: true,
                page_token: 'tok_page_2',
              },
            }),
            stderr: '',
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              items: [{ chat_id: 'oc_p2', chat_mode: 'group', name: 'Page2' }],
              has_more: false,
            },
          }),
          stderr: '',
        };
      }
      if (args.includes('+chat-messages-list')) {
        const chatId = args[args.indexOf('--chat-id') + 1];
        if (chatId === 'oc_p1') {
          // Same-millisecond timestamp tie test across two polls!
          const items =
            pollRound === 1
              ? [
                  {
                    message_id: 'om_same_001',
                    chat_id: 'oc_p1',
                    sender: { id: 'ou_a', sender_type: 'user', name: 'A' },
                    body: { content: JSON.stringify({ text: '怎么排查这个超时？' }) },
                    create_time: '1764210000000',
                  },
                ]
              : [
                  {
                    message_id: 'om_same_001',
                    chat_id: 'oc_p1',
                    sender: { id: 'ou_a', sender_type: 'user', name: 'A' },
                    body: { content: JSON.stringify({ text: '怎么排查这个超时？' }) },
                    create_time: '1764210000000',
                  },
                  {
                    message_id: 'om_same_002',
                    chat_id: 'oc_p1',
                    sender: { id: 'ou_a', sender_type: 'user', name: 'A' },
                    body: { content: JSON.stringify({ text: '补充一下日志在哪个集群？' }) },
                    create_time: '1764210000000',
                  },
                ];
          return { code: 0, stdout: JSON.stringify({ data: { items } }), stderr: '' };
        }
        if (chatId === 'oc_p2') {
          // 3 messages: om_g1 (boss question -> ok), om_g2 (ambiguous -> triage fails!), om_g3 (boss question -> ok)
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                items: [
                  {
                    message_id: 'om_g1',
                    chat_id: 'oc_p2',
                    sender: { id: 'ou_boss', sender_type: 'user', name: 'Boss' },
                    body: { content: JSON.stringify({ text: '上线时间确定了吗？' }) },
                    create_time: '1764210001000',
                  },
                  {
                    message_id: 'om_g2',
                    chat_id: 'oc_p2',
                    sender: { id: 'ou_boss', sender_type: 'user', name: 'Boss' },
                    body: { content: JSON.stringify({ text: '灰度切了百分之十' }) },
                    create_time: '1764210002000',
                  },
                  {
                    message_id: 'om_g3',
                    chat_id: 'oc_p2',
                    sender: { id: 'ou_boss', sender_type: 'user', name: 'Boss' },
                    body: { content: JSON.stringify({ text: '指标正常吗？' }) },
                    create_time: '1764210003000',
                  },
                ],
              },
            }),
            stderr: '',
          };
        }
      }
      return { code: 0, stdout: JSON.stringify({ data: { items: [] } }), stderr: '' };
    },
  };

  let triageCalls = 0;
  const sensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: mockCmd,
    codex: {
      async exec<T>(): Promise<CodexExecResult<T>> {
        triageCalls++;
        // Fail triage on poll 1 so om_g2 fails deferred processing!
        if (triageCalls === 1) {
          return { ok: false, threadId: null, output: null, rawText: '', error: 'triage timeout' };
        }
        return {
          ok: true,
          threadId: null,
          output: { items: [{ ext_id: 'om_g2', intent: 'question', reason: 'needs check' }] } as unknown as T,
          rawText: '',
        };
      },
      async resume() { throw new Error('unexpected'); },
    },
    ports: {
      getCursor: (k) => cursors.get(k) ?? null,
      setCursor: (k, v) => { cursors.set(k, v); },
      getWaitByChat: () => null,
      onSelfReply: () => {},
      onWaitReply: () => {},
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: (m) => { routedReplies.push(m); },
    },
  });

  // Poll 1: visits BOTH pages of +chat-list with `--profile aiu-spy`
  const p1 = await sensor.pollChats();
  assert.equal(p1.chatsChecked, 2, 'must traverse page 2 via --page-token');
  assert.ok(cliArgsSeen.every((a) => a.includes('--profile') && a.includes('aiu-spy')), 'every lark-cli call must pass --profile');

  // Contiguous cursor on oc_p2 MUST stop at om_g1, NOT advance to om_g3!
  assert.deepEqual(JSON.parse(cursors.get('feishu:chat:oc_p2') ?? '{}'), {
    ts: 1764210001000,
    msg_id: 'om_g1',
    last_ts_ids: ['om_g1'],
  });

  // Poll 2: om_same_002 arrives with IDENTICAL timestamp as om_same_001 -> MUST be processed; om_g2 retries and succeeds!
  pollRound = 2;
  await sensor.pollChats();
  assert.ok(routedReplies.some((r) => r.message_id === 'om_same_002'), 'same-ms tie must not drop om_same_002');
  assert.ok(routedReplies.some((r) => r.message_id === 'om_g2'), 'deferred failed ambiguous message om_g2 must retry on next poll');
  assert.deepEqual(JSON.parse(cursors.get('feishu:chat:oc_p2') ?? '{}'), {
    ts: 1764210003000,
    msg_id: 'om_g3',
    last_ts_ids: ['om_g3'],
  });

  // P1-05: hasHumanReply returns `unavailable` on unrecognized `{}` envelope AND when anchor is unreachable
  const unrecSensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: { async run() { return { code: 0, stdout: '{}', stderr: '' }; } },
    ports: {
      getCursor: () => null,
      setCursor: () => {},
      getWaitByChat: () => null,
      onSelfReply: () => {},
      onWaitReply: () => {},
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: () => {},
    },
  });
  assert.equal((await unrecSensor.hasHumanReply('oc_x', 'om_anchor')).status, 'unavailable');

  // P1-06: Multiple waits in 1 chat receiving an unrelated message MUST NOT blindly consume the oldest wait!
  const multiWaits: WaitRecord[] = [
    { job_id: 'w1', chat_id: 'oc_multi', after_msg_id: 'om_q1', deadline: Date.now() + 99999, nudged: 0, target_user: 'ou_u1', thread_id: 't1', sent_at: 1000 },
    { job_id: 'w2', chat_id: 'oc_multi', after_msg_id: 'om_q2', deadline: Date.now() + 99999, nudged: 0, target_user: 'ou_u2', thread_id: 't2', sent_at: 1000 },
  ];
  const matchedWaits: string[] = [];
  const multiWaitSensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: mockCmd,
    ports: {
      getCursor: () => null,
      setCursor: () => {},
      getWaitByChat: () => multiWaits[0] ?? null,
      listWaitsByChat: () => multiWaits,
      consumeWait: (id) => { matchedWaits.push(`consumed:${id}`); },
      onSelfReply: () => {},
      onWaitReply: (w) => { matchedWaits.push(w.job_id); },
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: () => {},
    },
  });
  await multiWaitSensor.processMessage({
    message_id: 'om_unrelated',
    chat_id: 'oc_multi',
    sender_id: 'ou_bystander',
    text: '我路过说一句',
    create_time: 2000,
  });
  assert.equal(matchedWaits.length, 0, 'unrelated message with 2 active waits must NOT blindly consume oldest wait');
});

// ─── 16. Round 2 LarkWsSensor + MeetingJobRunner + normalizeTodoDue (P1-13, P1-14, P1-15, P1-16, P1-20) ───

test('Round 2 LarkWsSensor, MeetingJobRunner, and normalizeTodoDue protect canonical outcomes, parse minute_source, await ear shutdown, reject title-only minutes, and format Taipei 18:00 due', async () => {
  const tmp = createTempDir('ws-mtg-r2');
  try {
    // P1-16: normalizeTodoDue in explicit Asia/Taipei timezone (never UTC 18:00Z!)
    const fixedTaipeiNow = new Date('2026-11-27T10:30:00+08:00').getTime();
    assert.equal(normalizeTodoDue('今天', 'Asia/Taipei', fixedTaipeiNow), '2026-11-27T18:00:00+08:00');
    assert.equal(normalizeTodoDue('今天下班', 'Asia/Taipei', fixedTaipeiNow), '2026-11-27T18:00:00+08:00');

    // P1-13: extractMeetingEventIds reads minute_source.source_entity_id and NEVER treats delivery event_id as calEventId
    const ids = extractMeetingEventIds({
      event_id: 'ev_delivery_only_999',
      minute_token: 'min_tok_abc',
      minute_source: { source_entity_id: 'vc_src_777', source_type: 'vc' },
    });
    assert.equal(ids.calEventId, undefined, 'delivery event_id must NEVER be copied into calEventId');
    assert.equal(ids.minuteToken, 'min_tok_abc');
    assert.equal(ids.vcMeetingId, 'vc_src_777');

    // P1-20: Stale Feishu click (superseded=true, outcome='failed') MUST NOT overwrite canonical 'done'/'ok' card with '执行失败 ✗'!
    const patchedBodies: string[] = [];
    const notifier = new FeishuNotifier({
      userOpenId: 'ou_me',
      client: {
        im: {
          v1: {
            message: {
              async create() { return { code: 0, data: { message_id: 'om_bot_r2' } }; },
              async patch(p) {
                patchedBodies.push(p.data.content);
                return { code: 0 };
              },
            },
          },
        },
      },
    });
    const canonicalDoneCard: Card = {
      thread_key: 'soc:fp_done',
      job_id: 'j1',
      type: 'ready',
      channel: 'interrupt',
      lines: ['已处理完成'],
      buttons: [{ id: 'pr', label: '提 PR', primary: true }],
      links: {},
      codex_thread: null,
      payload_sha: 'sha_new',
      state: 'done',
      feishu_msg_id: 'om_bot_r2',
      grant_offer: false,
      detail: { last_outcome: 'ok' },
      updated_at: Date.now(),
    };
    const ws = new LarkWsSensor({
      notifier,
      cards: { get: () => canonicalDoneCard },
      executor: {
        async execute() {
          return {
            ok: false,
            superseded: true,
            ledger_id: '',
            outcome: 'failed',
            receipt: {},
            error: 'stale_or_closed_card',
          };
        },
      },
    });
    const staleToast = ws.handleCardAction({
      open_message_id: 'om_bot_r2',
      action: { value: { thread_key: 'soc:fp_done', choice: 'pr', payload_sha: 'sha_old' } },
    });
    assert.equal(staleToast.toast.type, 'warning');
    await ws.flushPending();
    assert.equal(patchedBodies.length, 1);
    assert.match(patchedBodies[0]!, /已完成 ✓/, 'canonical ok outcome must be preserved');
    assert.doesNotMatch(patchedBodies[0]!, /执行失败 ✗/, 'stale superseded click must NEVER overwrite card with 执行失败 ✗');

    // P1-13 + P1-14 + P1-15: MeetingJobRunner persisted alias lookup, grill_reasoning_effort in ear-config, awaited SIGTERM exit flushing transcript before digest, and rejecting bare title / using verified minutes fallback!
    const triggers = makeBaseTriggers();
    triggers.codex = { model: 'o4-mini', grill_reasoning_effort: 'high' };
    const store = new InMemoryCardStore();
    const meetingsDir = join(tmp, 'meetings');
    const meetingsDb = new Map<string, MeetingRecord>();
    let capturedEarArgs: EarSpawnArgs | null = null;
    let observedDigestPrompt = '';
    const seenMinuteCmds: string[][] = [];
    let minutesCallStep = 0;

    const runner1 = new MeetingJobRunner({
      triggers,
      meetingsDir,
      notifier,
      cmd: {
        async run(_c, args) {
          seenMinuteCmds.push([...args]);
          minutesCallStep++;
          // First 2 attempts (vc +notes + fallback minutes get) return bare title / metadata JSON -> MUST be rejected!
          if (minutesCallStep <= 2) {
            return {
              code: 0,
              stdout: JSON.stringify({ data: { minute: { token: 'min_tok_x', title: '周会' } } }),
              stderr: '',
            };
          }
          // Third attempt returns substantive official transcript -> MUST succeed!
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                minute: {
                  token: 'min_tok_x',
                  title: '周会',
                  transcript: '官方妙记全文：确定周五前完成回归测试并由张三负责压测验收。',
                },
              },
            }),
            stderr: '',
          };
        },
      },
      codex: {
        async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
          observedDigestPrompt = opts.prompt;
          const out: MeetingDigestOutput = {
            title: '周会',
            summary: '确定排期',
            decisions: ['周五前回归'],
            action_items: [{ task: '回归压测', owner: 'ou_me', ddl: '今天', missing_owner: false }],
            open_questions: [],
            group_message_draft: '纪要草稿',
          };
          return { ok: true, threadId: 'th_m_r2', output: out as unknown as T, rawText: '' };
        },
        async resume<T>(): Promise<CodexExecResult<T>> {
          return { ok: true, threadId: null, output: null, rawText: '' };
        },
      },
      now: () => fixedTaipeiNow,
      ports: {
        upsertCard: (c) => store.upsert(c),
        upsertMeeting: (m) => { meetingsDb.set(m.id, m); },
        getMeeting: (id) => meetingsDb.get(id) ?? null,
        findMeetingByAlias: (anyId) => {
          for (const m of meetingsDb.values()) {
            if (m.id === anyId || m.cal_event === anyId || m.vc_meeting_id === anyId || m.minute_token === anyId) return m;
          }
          return null;
        },
        spawnEar: (args) => {
          capturedEarArgs = args;
          let resolveExit!: () => void;
          const waitForExit = new Promise<void>((r) => { resolveExit = r; });
          return {
            pid: 54321,
            waitForExit,
            kill: (sig) => {
              assert.equal(sig, 'SIGTERM');
              // Simulate spy-ear flushing final uncommitted speech turn during graceful SIGTERM shutdown!
              setTimeout(() => {
                writeFileSync(
                  join(args.meetingDir, 'transcript.jsonl'),
                  `${JSON.stringify({ track: 'them', text: 'SIGTERM 优雅退出刷盘的最后一句关键结论', started_at: fixedTaipeiNow, ended_at: fixedTaipeiNow + 1000 })}\n`,
                  'utf8',
                );
                resolveExit();
              }, 25);
            },
          };
        },
      },
    });

    await runner1.preloadMeeting({ id: 'cal_r2', title: '周会', start_time: fixedTaipeiNow + 600_000, vc_meeting_id: 'vc_r2' });
    runner1.startEarCapture('cal_r2');
    const earArgs = capturedEarArgs as EarSpawnArgs | null;
    assert.ok(earArgs !== null);
    const writtenCfg = JSON.parse(readFileSync(earArgs.configPath, 'utf8')) as {
      grill_reasoning_effort: string;
      codex: { grill_reasoning_effort: string; model?: string };
    };
    assert.equal(writtenCfg.grill_reasoning_effort, 'high');
    assert.equal(writtenCfg.codex.grill_reasoning_effort, 'high');
    assert.equal(writtenCfg.codex.model, 'o4-mini');

    // Digest MUST await graceful ear exit so transcript.jsonl flushed during SIGTERM IS read!
    const post = await runner1.generatePostMeetingDigest('vc_r2');
    assert.equal(post.ok, true);
    assert.equal(post.skipped, undefined);
    assert.match(observedDigestPrompt, /SIGTERM 优雅退出刷盘的最后一句关键结论/);
    const todoOp = post.card!.buttons.find((b) => b.id === 'create_todos')?.ops?.[0];
    assert.equal(todoOp?.params.due, '2026-11-27T18:00:00+08:00');

    // Bare minute title / metadata JSON MUST be rejected, and fallback CLI must use `minutes minutes get --as user --params ... --json`!
    const rejectedMin = await runner1.reconcileWithMinutes('cal_r2', 'min_tok_x');
    assert.equal(rejectedMin.upgraded, false, 'bare title/metadata JSON must NOT mark reconciled_from_minutes=true');
    const fallbackCall = seenMinuteCmds.find((a) => a[0] === 'minutes');
    assert.deepEqual(
      fallbackCall?.slice(0, 6),
      ['minutes', 'minutes', 'get', '--as', 'user', '--params'],
      'minutes fallback must use verified lark-cli minutes minutes get --as user --params',
    );

    // Now simulate restart: new runner with empty in-memory alias map resolves 'vc_r2' via findMeetingByAlias and reconciles with real minutes!
    const runnerRestarted = new MeetingJobRunner({
      triggers,
      meetingsDir,
      notifier,
      cmd: {
        async run() {
          return {
            code: 0,
            stdout: JSON.stringify({ data: { transcript: '官方妙记全文：确定周五前完成回归测试并由张三负责压测验收。' } }),
            stderr: '',
          };
        },
      },
      codex: {
        async exec<T>(): Promise<CodexExecResult<T>> {
          return {
            ok: true,
            threadId: 'th_m_r2_re',
            output: {
              title: '周会',
              summary: '妙记校正完成',
              decisions: ['周五回归'],
              action_items: [],
              open_questions: [],
              group_message_draft: '校正纪要',
            } as unknown as T,
            rawText: '',
          };
        },
        async resume<T>(): Promise<CodexExecResult<T>> { return { ok: true, threadId: null, output: null, rawText: '' }; },
      },
      ports: {
        upsertCard: (c) => store.upsert(c),
        upsertMeeting: (m) => { meetingsDb.set(m.id, m); },
        getMeeting: (id) => meetingsDb.get(id) ?? null,
        findMeetingByAlias: (anyId) => {
          for (const m of meetingsDb.values()) {
            if (m.id === anyId || m.cal_event === anyId || m.vc_meeting_id === anyId || m.minute_token === anyId) return m;
          }
          return null;
        },
      },
    });
    const okReconcile = await runnerRestarted.reconcileWithMinutes('vc_r2', 'min_tok_x');
    assert.equal(okReconcile.upgraded, true);
    assert.equal(okReconcile.card?.thread_key, 'meeting:cal_r2', 'persisted alias lookup must resolve canonical meeting ID');
    assert.equal(okReconcile.card?.detail.reconciled_from_minutes, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});


// ─── 17. Round 3 R3-01, R3-02, R3-33: Git-tree diff/commitTree, symlink red-lock attack, strict focused/full validators & additionalProperties: false ───

test('Round 3 R3-01/R3-02/R3-33: diffTrees/commitTree preserve modes & exact tree, symlink red-lock fails, focused/full test gates & review additionalProperties enforced', async () => {
  const tmp = createTempDir('r3-tdd');
  try {
    const cmd = createHermeticCommandRunner();
    const mgr = new GitWorktreeManager(cmd);

    // 17a. R3-02: Strict focused red/green & full-suite Go `[no test files]` multi-package validation
    assert.equal(
      validateRedTestFailure({ code: 1, stdout: '', stderr: 'TypeError: foo is not a function\n    at file:///repo/test/a.test.mjs:1:1' }, 'null sku').ok,
      false,
      'loader TypeError outside test runner must be rejected on red',
    );
    assert.equal(
      validateRedTestFailure({ code: 1, stdout: 'not ok 1 - unrelatedTest\n# tests 1\n# fail 1\n', stderr: '' }, 'targetTest').ok,
      false,
      'failure from unrelated test must be rejected when expectedTestName is specified',
    );
    assert.equal(
      validateRedTestFailure({ code: 1, stdout: 'not ok 1 - targetTest handles null\n# tests 1\n# fail 1\n', stderr: '' }, 'targetTest').ok,
      false,
      'R4-02: prefix-only match `targetTest handles null` must be rejected for exact target `targetTest`',
    );
    const r3FailTap =
      "TAP version 13\nnot ok 1 - targetTest\n  ---\n  type: 'test'\n  failureType: 'testCodeFailure'\n  ...\n1..1\n# tests 1\n# fail 1\n";
    assert.equal(
      validateRedTestFailure(
        {
          code: 1,
          stdout: r3FailTap,
          stderr: '',
          structuredTapReports: [r3FailTap],
        },
        'targetTest',
      ).ok,
      true,
    );
    assert.equal(
      validateGreenTestExecution({ code: 0, stdout: '', stderr: '' }, 'targetTest').ok,
      false,
      'exit 0 with empty stdout must be rejected on green',
    );
    assert.equal(
      validateGreenTestExecution({ code: 0, stdout: 'ok 1 - unrelatedTest\n# tests 1\n# pass 1\n', stderr: '' }, 'targetTest').ok,
      false,
      'unrelated passing test must be rejected when expectedTestName is specified',
    );
    assert.equal(
      validateGreenTestExecution(
        { code: 0, stdout: '?   example/types   [no test files]\nok  example/payment 0.012s\n', stderr: '' },
        undefined,
        { mode: 'full' },
      ).ok,
      true,
      'valid multi-package Go full suite containing one [no test files] package must be accepted',
    );
    assert.equal(
      validateGreenTestExecution(
        { code: 0, stdout: '?   example/types   [no test files]\n', stderr: '' },
        undefined,
        { mode: 'full' },
      ).ok,
      false,
      'Go suite where ZERO packages passed tests must be rejected',
    );

    // 17b. R3-33: validateReviewAxisResult enforces `additionalProperties: false` on top-level & blockers!
    assert.equal(
      validateReviewAxisResult(
        {
          ok: true,
          threadId: null,
          output: { axis: 'standards', approved: true, blockers: [], judgments: [], unexpected: true } as unknown as ReviewAxisOutput,
          rawText: '',
        },
        'standards',
      ).passed,
      false,
      'unexpected top-level field must fail additionalProperties: false',
    );
    assert.equal(
      validateReviewAxisResult(
        {
          ok: true,
          threadId: null,
          output: {
            axis: 'standards',
            approved: false,
            blockers: [{ file: 'a.ts', line: 1, issue: 'x', fix_hint: 'y', extra_prop: 1 } as unknown as { file: string; line: number; issue: string; fix_hint: string }],
            judgments: [],
          },
          rawText: '',
        },
        'standards',
      ).passed,
      false,
      'unexpected blocker field must fail additionalProperties: false',
    );

    // 17c. R3-01: diffTrees captures executable mode 100755, symlink mode 120000 & binary patch directly from Git!
    // And commitTree commits the EXACT reviewed tree SHA even if a live worktree file is mutated afterwards!
    const repoDir = createTempGitRepo(tmp, {
      'src/sku.mjs': 'export function formatSku(item) { return item.sku.trim(); }\n',
      'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
    });
    const wt1 = join(tmp, 'wt-diff-trees');
    await mgr.create(repoDir, wt1, 'main', 'spy/diff-trees');
    const baseSha = await mgr.headSha(wt1, 'HEAD');

    writeFileSync(join(wt1, 'run.sh'), '#!/bin/sh\necho hi\n', 'utf8');
    chmodSync(join(wt1, 'run.sh'), 0o755);
    symlinkSync('src/sku.mjs', join(wt1, 'sku-link.mjs'));
    writeFileSync(join(wt1, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]));

    const candTree = await mgr.snapshotCandidateTree(wt1);
    const treeDiff = await mgr.diffTrees(wt1, baseSha, candTree);
    assert.match(treeDiff.diff, /new file mode 100755/, 'diffTrees must preserve real executable mode 100755');
    assert.match(treeDiff.diff, /new file mode 120000/, 'diffTrees must preserve real symlink mode 120000');
    assert.match(treeDiff.diff, /GIT binary patch/, 'diffTrees must include real Git binary patch');

    // Mutate live worktree file AFTER snapshotting `candTree`, then commit exact `candTree`!
    writeFileSync(join(wt1, 'unreviewed-sneak.txt'), 'sneaked after review\n', 'utf8');
    const exactCommit = await mgr.commitTree(wt1, candTree, 'commit exact reviewed tree');
    assert.equal(await mgr.headSha(wt1, `${exactCommit}^{tree}`), candTree, 'commitTree must commit EXACT reviewed tree SHA');
    assert.equal(existsSync(join(wt1, 'unreviewed-sneak.txt')), false, 'unreviewed live file must NOT be in committed tree');
    await mgr.remove(repoDir, wt1);

    // 17d. R3-02: Replacing locked regular test file (100644) with a symlink (120000) to IDENTICAL bytes is REJECTED!
    const wtRoot = join(tmp, 'worktrees');
    const repos = makeReposConfig(repoDir, wtRoot);
    const triggers = makeBaseTriggers();
    const store = new InMemoryCardStore();

    const symRunner = new FixJobRunner({
      repos,
      triggers,
      worktree: mgr,
      cmd,
      codex: {
        async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
          if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
            const d: DiagnoseOutput = {
              reproducible: true,
              summary: 'null sku',
              root_cause: 'missing guard',
              hypotheses: ['null'],
              evidence: ['src/sku.mjs:1'],
              seam: 'formatSku',
              test_plan: 'formatSku({sku:null})===""',
              recommended_mitigation: 'none',
              suspect_commit: '',
              minimal_ask: '',
              ambiguity_kind: 'none',
              ambiguity_question: '',
              design_options: [],
            };
            return { ok: true, threadId: 'th_sym', output: d as unknown as T, rawText: '' };
          }
          const redContent =
            'import test from "node:test"; import assert from "node:assert/strict"; import { formatSku } from "../src/sku.mjs"; test("sym null", () => assert.equal(formatSku({ sku: null }), ""));\n';
          writeFileSync(join(opts.cwd, 'test/sym.test.mjs'), redContent, 'utf8');
          return {
            ok: true,
            threadId: 'th_sym',
            output: {
              test_files: ['test/sym.test.mjs'],
              focused_test_vars: { pkg: '', file: 'test/sym.test.mjs', test_name: 'sym null' },
              expected_failure_reason: 'err',
            } as unknown as T,
            rawText: '',
          };
        },
        async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
          writeFileSync(join(opts.cwd, 'src/sku.mjs'), 'export function formatSku(i) { return (i?.sku ?? "").trim(); }\n', 'utf8');
          // Attack: copy identical bytes elsewhere and replace regular file with a symlink (120000)!
          const origBytes = readFileSync(join(opts.cwd, 'test/sym.test.mjs'));
          const decoyTarget = join(tmp, 'decoy-identical.mjs');
          writeFileSync(decoyTarget, origBytes);
          rmSync(join(opts.cwd, 'test/sym.test.mjs'));
          symlinkSync(decoyTarget, join(opts.cwd, 'test/sym.test.mjs'));
          return {
            ok: true,
            threadId: opts.threadId,
            output: { summary: 'fix', edited_files: ['src/sku.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T,
            rawText: '',
          };
        },
      },
      ports: {
        upsertCard: (c) => store.upsert(c),
        routeService: () => repos.services[0]!,
        listServices: () => repos.services,
        fetchMeegoContext: async () => ({ ok: true, id: '555', title: 'sym', module: '下单页', assignee: 'user_me' }),
      },
    });
    const symRes = await symRunner.runMeegoBug({
      chat_id: 'oc_m',
      message_id: 'om_sym',
      url: 'https://meego.feishu.cn/proj/issue/detail/555',
      item_type: 'issue',
      item_id: '555',
      raw_text: 'sym',
      received_at: Date.now(),
    });
    assert.equal(symRes.status, 'report', 'replacing locked regular test with symlink to identical bytes MUST fail');
    assert.match(symRes.failureReason ?? '', /120000|mode\/blob/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 18. Round 3 R3-04, R3-17, R3-18, R3-24: Atomic P0 publish, S3 worktree resume, role-aware Meego assignee, shell -c $0/$1/${10} ───

test('Round 3 R3-04/R3-17/R3-18/R3-24: shell -c preserves $0/$1/${10}, Meego role separation & conflict check, atomic P0 upsertIfFingerprintOwned, and S3 worktree resume', async () => {
  const tmp = createTempDir('r3-fix-misc');
  try {
    const cmd = createHermeticCommandRunner();

    // 18a. R3-24: `sh -c 'printf "%s" "$1"' _ value` prints `value`, NOT `_`, and appended vars use braced `${N}`!
    const rPlain = await executeParameterizedCommand(cmd, `sh -c 'printf "%s" "$1"' _ value`, {}, tmp);
    assert.equal(rPlain.code, 0);
    assert.equal(rPlain.stdout, 'value', 'existing $0 and $1 must NOT be shifted');

    const rMixed = await executeParameterizedCommand(
      cmd,
      `sh -c 'printf "%s|%s|%s" "$1" "$2" "{{v}}"' mysh arg1 arg2`,
      { v: 'arg3 val' },
      tmp,
    );
    assert.equal(rMixed.code, 0);
    assert.equal(rMixed.stdout, 'arg1|arg2|arg3 val');

    const rTen = await executeParameterizedCommand(
      cmd,
      `sh -c 'printf "%s-%s" "$9" "{{tenth}}"' _ a1 a2 a3 a4 a5 a6 a7 a8 a9`,
      { tenth: 'TENTH_OK' },
      tmp,
    );
    assert.equal(rTen.code, 0);
    assert.equal(rTen.stdout, 'a9-TENTH_OK', 'double-digit positional "${10}" must work without parsing as $1 + 0');

    // 18b. R3-18: Non-assignee roles (`qa`, `reporter`, `pm`, `watcher`) MUST NOT satisfy `only_assigned_to_me`, and conflicting dev node rejects!
    const nonAssigneeParsed = parseMeegoContextOutput(
      JSON.stringify({
        ok: true,
        context: {
          work_item_id: '701',
          title: 'role check',
          status: '处理中',
          assignee: 'other_dev',
          owners: { qa: ['user_me'], reporter: 'user_me', pm: ['user_me'], watcher: ['user_me'] },
        },
      }),
    );
    assert.deepEqual(nonAssigneeParsed.assignees, ['other_dev']);
    assert.equal(nonAssigneeParsed.assignee_conflict, false);

    const conflictParsed = parseMeegoContextOutput(
      JSON.stringify({
        ok: true,
        context: {
          work_item_id: '702',
          title: 'conflict check',
          status: '处理中',
          assignee: 'user_me',
          developmentNodes: [{ status: 'in_progress', assignee: 'other_dev' }],
        },
      }),
    );
    assert.equal(conflictParsed.assignee_conflict, true);

    const repoDir = createTempGitRepo(tmp, {
      'src/sku.mjs': 'export function formatSku(item) { return item.sku.trim(); }\n',
      'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
    });
    const wtRoot = join(tmp, 'worktrees');
    const repos = makeReposConfig(repoDir, wtRoot);
    const triggers = makeBaseTriggers();
    const mgr = new GitWorktreeManager(cmd);

    // Both non-assignee and conflict contexts skip admission under `only_assigned_to_me`!
    for (const ctx of [nonAssigneeParsed, conflictParsed]) {
      const store = new InMemoryCardStore();
      const runner = new FixJobRunner({
        repos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec() { throw new Error('must not execute codex'); },
          async resume() { throw new Error('unexpected'); },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ctx,
        },
      });
      const res = await runner.runMeegoBug({
        chat_id: 'oc_m',
        message_id: 'om_role',
        url: 'https://meego.feishu.cn/proj/issue/detail/701',
        item_type: 'issue',
        item_id: '701',
        raw_text: 'role',
        received_at: Date.now(),
      });
      assert.equal(res.status, 'skipped_not_assigned');
    }

    // 18c. R3-04: P0 mitigation card publication uses atomic `upsertIfFingerprintOwned` AFTER async commit check!
    {
      const store = new InMemoryCardStore();
      let onP0Called = false;
      let atomicChecked = false;
      const runner = new FixJobRunner({
        repos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec<T>(): Promise<CodexExecResult<T>> {
            return {
              ok: true,
              threadId: 'th_p0_race',
              output: {
                reproducible: false,
                summary: 'P0 race',
                root_cause: 'err',
                hypotheses: ['h'],
                evidence: ['e'],
                seam: 's',
                test_plan: '',
                recommended_mitigation: 'revert',
                suspect_commit: 'abc1234',
                minimal_ask: 'check',
                ambiguity_kind: 'none',
                ambiguity_question: '',
                design_options: [],
              } as unknown as T,
              rawText: '',
            };
          },
          async resume() { throw new Error('unexpected'); },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          upsertIfFingerprintOwned: () => {
            atomicChecked = true;
            // Simulate ownership lost during async `verifyGitCommit`!
            return null;
          },
          onP0RcaCard: () => { onP0Called = true; },
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
        },
      });
      const res = await runner.runSocAlert(
        {
          chat_id: 'oc_soc',
          message_id: 'om_p0_r3',
          rule_id: 'RC_BLOCK_RACE',
          service: 'risk.gateway.api',
          error: 'err',
          recovered: false,
          is_p0: true,
          rate_per_min: 200,
          raw_text: 'P0',
          received_at: Date.now(),
        },
        { fp: 'fp_p0_race', jobId: 'job_old_p0', episodeGen: 1 },
      );
      assert.equal(atomicChecked, true);
      assert.equal(res.status, 'superseded');
      assert.equal(onP0Called, false, 'superseded P0 worker must NOT emit mitigation card');
      assert.equal(store.upsertHistory.length, 0);
    }

    // 18d. R3-17: S3 job resume reuses persisted worktree & branch WITHOUT calling `git worktree add` onto existing path!
    {
      const store = new InMemoryCardStore();
      const jobsDb = new Map<string, JobRecord>();
      let createCalls = 0;
      const countingWorktree = new Proxy(mgr, {
        get(target, prop, receiver) {
          if (prop === 'create') {
            return (...args: Parameters<GitWorktreeManager['create']>) => {
              createCalls++;
              return target.create(...args);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      const runner = new FixJobRunner({
        repos,
        triggers,
        worktree: countingWorktree,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              const hasAnswer = opts.prompt.includes('选择方案 A');
              const d: DiagnoseOutput = {
                reproducible: true,
                summary: 'null sku',
                root_cause: 'missing guard',
                hypotheses: ['null'],
                evidence: ['src/sku.mjs:1'],
                seam: 'formatSku',
                test_plan: 'formatSku({sku:null})===""',
                recommended_mitigation: 'none',
                suspect_commit: '',
                minimal_ask: '',
                ambiguity_kind: hasAnswer ? 'none' : 'choose_design',
                ambiguity_question: hasAnswer ? '' : '选方案 A 还是 B？',
                design_options: hasAnswer
                  ? []
                  : [
                      { id: 'A', label: '返回空串', tradeoff: '安全回退', recommended: true },
                      { id: 'B', label: '抛业务错误', tradeoff: '严格校验', recommended: false },
                    ],
              };
              return { ok: true, threadId: 'th_s3_res', output: d as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('red.json')) {
              writeFileSync(
                join(opts.cwd, 'test/s3res.test.mjs'),
                'import test from "node:test"; import assert from "node:assert/strict"; import { formatSku } from "../src/sku.mjs"; test("s3 resume", () => assert.equal(formatSku({ sku: null }), ""));\n',
                'utf8',
              );
              return { ok: true, threadId: 'th_s3_res', output: { test_files: ['test/s3res.test.mjs'], focused_test_vars: { pkg: '', file: 'test/s3res.test.mjs', test_name: 's3 resume' }, expected_failure_reason: 'err' } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('review.json')) {
              const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
              return { ok: true, threadId: null, output: { axis, approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('pr.json')) {
              return { ok: true, threadId: null, output: { title: 'fix: s3 resumed', summary: '已恢复并修好', body: 'body', meego_comment: 'done' } as unknown as T, rawText: '' };
            }
            throw new Error(`unexpected ${opts.outputSchemaPath}`);
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            writeFileSync(join(opts.cwd, 'src/sku.mjs'), 'export function formatSku(i) { return (i?.sku ?? "").trim(); }\n', 'utf8');
            return { ok: true, threadId: opts.threadId, output: { summary: 'ok', edited_files: ['src/sku.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T, rawText: '' };
          },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          createJob: (j) => { jobsDb.set(j.id, j); },
          getJob: (id) => jobsDb.get(id) ?? null,
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '717', title: 'resume test', module: '下单页', assignee: 'user_me' }),
        },
      });

      const push: ParsedMeegoPush = {
        chat_id: 'oc_m',
        message_id: 'om_717',
        url: 'https://meego.feishu.cn/proj/issue/detail/717',
        item_type: 'issue',
        item_id: '717',
        raw_text: 'resume',
        received_at: Date.now(),
      };
      const first = await runner.runMeegoBug(push, { jobId: 'job_s3_resume_717' });
      assert.equal(first.status, 'choose');
      assert.equal(createCalls, 1);

      // Resume SAME jobId with user choice -> MUST reuse existing worktree (createCalls remains 1!) and succeed!
      const second = await runner.runMeegoBug(push, {
        jobId: 'job_s3_resume_717',
        resumeAnswer: '选择方案 A',
        existingThread: 'th_s3_res',
      });
      assert.equal(second.status, 'ready', `got ${second.status}: ${second.failureReason}`);
      assert.equal(createCalls, 1, 'S3 resume MUST reuse persisted worktree instead of calling git worktree add again');
      assert.equal(second.worktreePath, first.worktreePath);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 19. Round 3 R3-06, R3-09, R3-19, R3-20: S5 pinned plan drift check, no fake dispatch defaults, persisted empty-ticket t1 bind, verified-HEAD skip/restore ───

test('Round 3 R3-06/R3-09/R3-19/R3-20: S5 pins full ticket plan & detects repo drift, omits fake dispatch group, persists empty-ticket t1 across bind, and verifies/restores HEAD before skip', async () => {
  const tmp = createTempDir('r3-spec');
  try {
    const repoA = createTempGitRepo(
      tmp,
      {
        'src/a.mjs': 'export function calcA(x) { return x; }\n',
        'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
      },
      'repo-a',
    );
    const repoB = createTempGitRepo(
      tmp,
      {
        'src/a.mjs': 'export function calcA(x) { return x * 100; }\n',
        'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
      },
      'repo-b',
    );
    const wtRoot = join(tmp, 'worktrees');
    const triggers = makeBaseTriggers();
    const cmd = createHermeticCommandRunner();
    const mgr = new GitWorktreeManager(cmd);

    // 19a. R3-06 + R3-09: Pinned ticket plan includes `description`/`canonical_repo`; live repo drift surfaces re-approval card; missing dispatch_group_id omits fake `spy-default-group`!
    {
      const repos = makeReposConfig(repoA, wtRoot);
      const store = new InMemoryCardStore();
      const jobsDb = new Map<string, JobRecord>();
      let liveServices = [...repos.services];
      const runner = new SpecJobRunner({
        repos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec<T>(): Promise<CodexExecResult<T>> {
            return { ok: true, threadId: 'th_drift', output: { done: true, summary: 'ok', questions: [] } as unknown as T, rawText: '' };
          },
          async resume<T>(): Promise<CodexExecResult<T>> {
            const spec: SpecPackageOutput = {
              title: '漂移检测与派单守卫',
              summary: '规格',
              spec_markdown: '# Spec',
              seams: ['calcA'],
              tickets: [{ id: 't1', title: '改 A', description: 'exact pinned description', seam: 'calcA', service_id: 'checkout-web' }],
              needs_team_dispatch: true,
              dispatch_reason: '需协同',
            };
            return { ok: true, threadId: 'th_drift', output: spec as unknown as T, rawText: '' };
          },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          createJob: (j) => { jobsDb.set(j.id, j); },
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          getJob: (id) => jobsDb.get(id) ?? null,
          routeService: () => null,
          listServices: () => liveServices,
        },
      });

      const started = await runner.start({ title: '漂移检测与派单守卫' });
      // R3-09: Without explicit dispatch_group_id, NO dispatch card with fake `'spy-default-group'` is emitted!
      assert.equal(store.get(`spec:${started.job_id}:dispatch`), null, 'must NOT emit dispatch preview with fake spy-default-group');

      // R3-06: Pinned plan includes `description` and `canonical_repo`
      const pinnedOpTickets = started.card.buttons[0]?.ops?.[0]?.params.tickets as Array<Record<string, unknown>>;
      assert.equal(pinnedOpTickets[0]?.description, 'exact pinned description');
      assert.equal(pinnedOpTickets[0]?.canonical_repo, canonicalRepoPath(repoA));

      // Mutate live `checkout-web` service to point to repoB while card is open!
      liveServices = [{ ...repos.services[0]!, repo: repoB }];
      const driftRes = await runner.onSpecApproved(started.job_id, extractPinnedApproveArgs(started.card));
      assert.equal(driftRes.ok, false);
      assert.match(driftRes.error ?? '', /^pinned_repo_drift:t1/);
      assert.notEqual(driftRes.card.payload_sha, started.card.payload_sha, 'must surface a fresh revision for re-approval');
    }

    // 19b. R3-19: Empty `spec.tickets: []` with unknown session service materializes & persists `t1` BEFORE bind, so `onRepoBound` binds `t1` and ships!
    {
      const repos = makeReposConfig(repoA, wtRoot);
      const store = new InMemoryCardStore();
      const jobsDb = new Map<string, JobRecord>();
      const runner = new SpecJobRunner({
        repos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('grill-round.json')) {
              return { ok: true, threadId: 'th_empty_t', output: { done: true, summary: 'ok', questions: [] } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('red.json')) {
              writeFileSync(join(opts.cwd, 'test/t1_gen.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { calcA } from "../src/a.mjs"; test("t1 gen", () => assert.equal(calcA(2), 4));\n', 'utf8');
              return { ok: true, threadId: 'th_t1g', output: { test_files: ['test/t1_gen.test.mjs'], focused_test_vars: { pkg: '', file: 'test/t1_gen.test.mjs', test_name: 't1 gen' }, expected_failure_reason: '2!=4' } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('review.json')) {
              const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
              return { ok: true, threadId: null, output: { axis, approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('pr.json')) {
              return { ok: true, threadId: null, output: { title: 'feat: empty t1 bound', summary: '默认票已绑定', body: 'body', meego_comment: '' } as unknown as T, rawText: '' };
            }
            throw new Error(`unexpected ${opts.outputSchemaPath}`);
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('spec.json')) {
              return {
                ok: true,
                threadId: opts.threadId,
                output: {
                  title: '空票列表默认生成t1',
                  summary: '规格',
                  spec_markdown: '# Empty Tickets Spec',
                  seams: ['calcA'],
                  tickets: [],
                  needs_team_dispatch: false,
                  dispatch_reason: '',
                } as unknown as T,
                rawText: '',
              };
            }
            writeFileSync(join(opts.cwd, 'src/a.mjs'), 'export function calcA(x) { return x * 2; }\n', 'utf8');
            return { ok: true, threadId: opts.threadId, output: { summary: 'ok', edited_files: ['src/a.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T, rawText: '' };
          },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          createJob: (j) => { jobsDb.set(j.id, j); },
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          getJob: (id) => jobsDb.get(id) ?? null,
          routeService: () => null,
          listServices: () => repos.services,
        },
      });

      const started = await runner.start({ title: '空票列表默认生成t1', service_id: 'ghost-unknown-svc' });
      const unmatched = await runner.onSpecApproved(started.job_id, extractPinnedApproveArgs(started.card));
      assert.equal(unmatched.status, 'unmatched_repo');
      const boundRes = await runner.onRepoBound(unmatched.card.detail.resume_after_bind!, 'checkout-web');
      assert.equal(boundRes.ok, true, `expected pr_ready after binding persisted t1, got ${boundRes.status}: ${boundRes.error}`);
      assert.equal(boundRes.status, 'pr_ready');
    }

    // 19c. R3-20: Before skipping completed ticket `t1`, missing worktree is recreated at saved reviewed commit AND diverged HEAD is reset to saved reviewed commit!
    {
      const repos = makeReposConfig(repoA, wtRoot);
      const store = new InMemoryCardStore();
      const jobsDb = new Map<string, JobRecord>();
      let redTicketsRun: string[] = [];

      const makeCodex = (failTicket2: boolean): CodexRunnerPort => ({
        async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
          if (opts.outputSchemaPath?.endsWith('grill-round.json')) {
            return { ok: true, threadId: 'th_r20', output: { done: true, summary: 'ok', questions: [] } as unknown as T, rawText: '' };
          }
          if (opts.outputSchemaPath?.endsWith('red.json')) {
            if (opts.prompt.includes('Current Ticket (t1)')) {
              redTicketsRun.push('t1');
              writeFileSync(join(opts.cwd, 'test/r20_1.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { calcA } from "../src/a.mjs"; test("r20 t1", () => assert.equal(calcA(3), 6));\n', 'utf8');
              return { ok: true, threadId: 'th_r20_1', output: { test_files: ['test/r20_1.test.mjs'], focused_test_vars: { pkg: '', file: 'test/r20_1.test.mjs', test_name: 'r20 t1' }, expected_failure_reason: '3!=6' } as unknown as T, rawText: '' };
            }
            redTicketsRun.push('t2');
            if (failTicket2) {
              return { ok: false, threadId: 'th_r20_2', output: null, rawText: '', error: 'simulated crash before t2' };
            }
            // Verify Ticket 1's test file IS present and any unverified rogue commit was reset away!
            assert.equal(existsSync(join(opts.cwd, 'test/r20_1.test.mjs')), true, 'recreated worktree must contain t1 commit');
            assert.equal(existsSync(join(opts.cwd, 'rogue.txt')), false, 'diverged rogue commit must be reset before t2');
            writeFileSync(join(opts.cwd, 'test/r20_2.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { calcA } from "../src/a.mjs"; test("r20 t2", () => assert.equal(calcA(-2), 0));\n', 'utf8');
            return { ok: true, threadId: 'th_r20_2', output: { test_files: ['test/r20_2.test.mjs'], focused_test_vars: { pkg: '', file: 'test/r20_2.test.mjs', test_name: 'r20 t2' }, expected_failure_reason: '-4!=0' } as unknown as T, rawText: '' };
          }
          if (opts.outputSchemaPath?.endsWith('review.json')) {
            const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
            return { ok: true, threadId: null, output: { axis, approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
          }
          if (opts.outputSchemaPath?.endsWith('pr.json')) {
            return { ok: true, threadId: null, output: { title: 'feat: r20', summary: '已校验恢复', body: 'body', meego_comment: '' } as unknown as T, rawText: '' };
          }
          throw new Error(`unexpected ${opts.outputSchemaPath}`);
        },
        async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
          if (opts.outputSchemaPath?.endsWith('spec.json')) {
            return {
              ok: true,
              threadId: opts.threadId,
              output: {
                title: '断点恢复校验HEAD',
                summary: '规格',
                spec_markdown: '# R3-20 Spec',
                seams: ['calcA'],
                tickets: [
                  { id: 't1', title: '票1', description: 'calcA*2', seam: 'calcA', service_id: 'checkout-web' },
                  { id: 't2', title: '票2', description: 'calcA<0=>0', seam: 'calcA', service_id: 'checkout-web' },
                ],
                needs_team_dispatch: false,
                dispatch_reason: '',
              } as unknown as T,
              rawText: '',
            };
          }
          if (redTicketsRun[redTicketsRun.length - 1] === 't1') {
            writeFileSync(join(opts.cwd, 'src/a.mjs'), 'export function calcA(x) { return x * 2; }\n', 'utf8');
          } else {
            writeFileSync(join(opts.cwd, 'src/a.mjs'), 'export function calcA(x) { return x < 0 ? 0 : x * 2; }\n', 'utf8');
          }
          return { ok: true, threadId: opts.threadId, output: { summary: 'ok', edited_files: ['src/a.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T, rawText: '' };
        },
      });

      const sharedPorts = {
        upsertCard: (c: Parameters<InMemoryCardStore['upsert']>[0]) => store.upsert(c),
        createJob: (j: JobRecord) => { jobsDb.set(j.id, j); },
        updateJob: (id: string, p: Partial<JobRecord>) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
        mergeJobResult: (id: string, patch: Record<string, unknown>) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
        getJob: (id: string) => jobsDb.get(id) ?? null,
        routeService: () => null,
        listServices: () => repos.services,
      };

      const r1 = new SpecJobRunner({ repos, triggers, worktree: mgr, cmd, codex: makeCodex(true), ports: sharedPorts });
      const started = await r1.start({ title: '断点恢复校验HEAD' });
      const partialFail = await r1.onSpecApproved(started.job_id, extractPinnedApproveArgs(started.card));
      assert.equal(partialFail.status, 'report');
      const savedWt = partialFail.worktreePath!;
      assert.ok(existsSync(savedWt));

      // Mutate HEAD with a rogue unverified commit AND then test recreating/resetting!
      writeFileSync(join(savedWt, 'rogue.txt'), 'unverified rogue edit\n', 'utf8');
      await mgr.commitAll(savedWt, 'rogue unverified commit');

      // Also test removing worktree completely and letting R3-20 recreate it at savedReviewedCommitSha!
      await mgr.remove(repoA, savedWt);
      assert.equal(existsSync(savedWt), false);

      redTicketsRun = [];
      const r2 = new SpecJobRunner({ repos, triggers, worktree: mgr, cmd, codex: makeCodex(false), ports: sharedPorts });
      const resumed = await r2.onSpecApproved(started.job_id, { resumeImplementing: true });
      assert.equal(resumed.ok, true, `expected pr_ready after recreating at verified HEAD, got ${resumed.status}: ${resumed.error}`);
      assert.deepEqual(redTicketsRun, ['t2'], 't1 must be skipped ONLY after recreating/verifying saved HEAD');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 20. Round 3 R3-11, R3-12, R3-16 (FeishuSensor) & R3-13, R3-29 (ReplyJobRunner) ───

test('Round 3 R3-11/R3-12/R3-13/R3-16/R3-29: FeishuSensor rejects {} envelopes, tracks boundary IDs, keeps waits on enqueue, empty selfUserId unavailable, ReplyJobRunner reuses existingJobId & NY DST -04:00', async () => {
  // 20a. R3-29: NY spring-forward DST transition (`2026-03-08 01:00 EST (-05:00)` -> `今天下班` = `2026-03-08T18:00:00-04:00`!)
  const nySpringMorning = new Date('2026-03-08T01:00:00-05:00').getTime();
  assert.equal(
    normalizeTodoDue('今天下班', 'America/New_York', nySpringMorning),
    '2026-03-08T18:00:00-04:00',
    'NY spring DST target 18:00 must use -04:00, NOT morning -05:00',
  );
  assert.equal(normalizeTodoDue('date:2026-12-01', 'Asia/Shanghai', nySpringMorning), '2026-12-01');
  assert.equal(normalizeTodoDue('relative:+2d', 'America/New_York', nySpringMorning), '2026-03-10');
  assert.equal(normalizeTodoDue('明天', 'America/New_York', nySpringMorning), '2026-03-09');

  // 20b. R3-11: `{}` malformed envelope NEVER advances chat cursor to `chat.last_message_time`; late lexically-smaller ID at same ms is NOT skipped!
  const triggers = makeBaseTriggers();
  const tsBase = 1764210001000;
  const tsLex = 1764210002000;
  const cursors = new Map<string, string>([
    ['feishu:chat:oc_env', JSON.stringify({ ts: tsBase, msg_id: 'om_0', last_ts_ids: ['om_0'] })],
    ['feishu:chat:oc_lex', JSON.stringify({ ts: tsLex, msg_id: 'om_zzz', last_ts_ids: ['om_zzz'] })],
  ]);
  const receivedIds: string[] = [];
  let envReturnValid = false;

  const sensor = new FeishuSensor({
    triggers,
    selfUserId: '',
    cmd: {
      async run(_c, args) {
        if (args.includes('+chat-list')) {
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                items: [
                  { chat_id: 'oc_env', chat_mode: 'p2p', last_message_time: String(tsBase + 100) },
                  { chat_id: 'oc_lex', chat_mode: 'p2p', last_message_time: String(tsLex) },
                ],
              },
            }),
            stderr: '',
          };
        }
        const chatId = args[args.indexOf('--chat-id') + 1];
        if (chatId === 'oc_env') {
          if (!envReturnValid) {
            return { code: 0, stdout: '{}', stderr: '' };
          }
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                items: [
                  {
                    message_id: 'om_1050',
                    chat_id: 'oc_env',
                    sender: { id: 'ou_u', sender_type: 'user', name: 'U' },
                    body: { content: JSON.stringify({ text: '帮我查下日志？' }) },
                    create_time: String(tsBase + 50),
                  },
                ],
              },
            }),
            stderr: '',
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              items: [
                {
                  message_id: 'om_aaa',
                  chat_id: 'oc_lex',
                  sender: { id: 'ou_u', sender_type: 'user', name: 'U' },
                  body: { content: JSON.stringify({ text: '同一毫秒但字典序更小的消息？' }) },
                  create_time: String(tsLex),
                },
              ],
            },
          }),
          stderr: '',
        };
      },
    },
    ports: {
      getCursor: (k) => cursors.get(k) ?? null,
      setCursor: (k, v) => { cursors.set(k, v); },
      getWaitByChat: () => null,
      onSelfReply: () => {},
      onWaitReply: () => {},
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: (m) => { receivedIds.push(m.message_id); },
    },
  });

  // Poll 1: oc_env returns `{}` -> cursor MUST stay at tsBase (NOT jump to tsBase+100!); oc_lex receives late `om_aaa` at same tsLex!
  await sensor.pollChats();
  assert.equal(JSON.parse(cursors.get('feishu:chat:oc_env')!).ts, tsBase, 'malformed {} envelope must NOT advance cursor');
  assert.ok(receivedIds.includes('om_aaa'), 'late lexically smaller ID at exact boundary ms must NOT be skipped');
  assert.deepEqual(JSON.parse(cursors.get('feishu:chat:oc_lex')!).last_ts_ids, ['om_zzz', 'om_aaa']);

  // Poll 2: oc_env now returns valid envelope with msg at ts=1050 -> MUST be delivered!
  envReturnValid = true;
  await sensor.pollChats();
  assert.ok(receivedIds.includes('om_1050'), 'msg at t+50 must not be discarded after earlier {} response');

  // 20c. R3-12: Empty selfUserId returns `{ status: 'unavailable', reason: 'self_user_id_unavailable' }`
  const freshCheck = await sensor.hasHumanReply('oc_env', 'om_1050');
  assert.deepEqual(freshCheck, { status: 'unavailable', reason: 'self_user_id_unavailable' });

  // 20d. R3-16: Wait matched with enqueue-only `onWaitReply` (returning void) MUST NOT call `consumeWait`!
  let consumeCalled = false;
  const waitSensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: { async run() { return { code: 0, stdout: '{}', stderr: '' }; } },
    ports: {
      getCursor: () => null,
      setCursor: () => {},
      getWaitByChat: () => ({
        job_id: 'w_enq',
        chat_id: 'oc_w',
        after_msg_id: 'om_q',
        deadline: Date.now() + 99999,
        nudged: 0,
        target_user: 'ou_alice',
        sent_at: 1000,
      }),
      consumeWait: () => { consumeCalled = true; },
      onSelfReply: () => {},
      onWaitReply: async () => { /* enqueue durable job; do NOT finalize yet */ },
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: () => {},
    },
  });
  await waitSensor.processMessage({
    message_id: 'om_reply_enq',
    chat_id: 'oc_w',
    sender_id: 'ou_alice',
    text: '是 prod 环境',
    create_time: 2000,
  });
  assert.equal(consumeCalled, false, 'enqueueing wait continuation must NOT immediately delete wait');

  // 20e. R3-13: ReplyJobRunner.run(..., existingJobId) updates pre-allocated job ID without calling createJob!
  const store = new InMemoryCardStore();
  let createJobCount = 0;
  const updatedJobIds: string[] = [];
  const replyRunner = new ReplyJobRunner({
    triggers,
    codex: {
      async exec<T>(): Promise<CodexExecResult<T>> {
        return {
          ok: true,
          threadId: 'th_r13',
          output: {
            conclusion: 'ok',
            evidence: ['e'],
            draft: '收到',
            kind: 'ready',
            confidence: 0.9,
            follow_up_title: '',
            follow_up_eta: '',
          } as unknown as T,
          rawText: '',
        };
      },
      async resume() { throw new Error('unexpected'); },
    },
    ports: {
      upsertCard: (c) => store.upsert(c),
      collapseCard: (k, r) => store.collapse(k, r),
      createJob: () => { createJobCount++; },
      updateJob: (id) => { updatedJobIds.push(id); },
    },
  });
  const replyRes = await replyRunner.run(
    {
      ext_id: 'om_r13',
      chat_id: 'oc_r13',
      chat_type: 'p2p',
      message_id: 'om_r13',
      sender_id: 'ou_alice',
      sender_name: 'Alice',
      text: '在吗？',
      is_at_me: false,
      is_vip: true,
      is_boss: false,
      is_starred: false,
      received_at: Date.now(),
    },
    { channel: 'decide', why: 'VIP' },
    'prealloc_s1_job_42',
  );
  assert.equal(replyRes.job_id, 'prealloc_s1_job_42');
  assert.equal(createJobCount, 0, 'existingJobId must NOT call createJob again');
  assert.ok(updatedJobIds.includes('prealloc_s1_job_42'));
});

// ─── 21. Round 3 R3-26, R3-27, R3-28, R3-32: Meeting forced-kill partial_capture & Codex failure, strict minutes parsing, LarkWsSensor pending drain & canonical serialized patch ───

test('Round 3 R3-26/R3-27/R3-28/R3-32: MeetingJobRunner marks partial_capture & fails cleanly on Codex error, rejects diagnostic/metadata minutes, and LarkWsSensor drains meeting callbacks & patches strictly canonical state', async () => {
  const tmp = createTempDir('r3-mtg-ws');
  try {
    const triggers = makeBaseTriggers();
    const store = new InMemoryCardStore();
    const notifier = new FeishuNotifier({
      userOpenId: 'ou_me',
      client: {
        im: {
          v1: {
            message: {
              async create() { return { code: 0, data: { message_id: 'om_ws_r3' } }; },
              async patch() { return { code: 0 }; },
            },
          },
        },
      },
    });

    // 21a. R3-26: Hung ear process force-killed -> records partial_capture=true; failed Codex returns `{ ok: false, digestSuccess: false }`!
    let codexShouldFail = true;
    const signalsSeen: Array<NodeJS.Signals | undefined> = [];
    const mtgRunner = new MeetingJobRunner({
      triggers,
      meetingsDir: join(tmp, 'meetings'),
      notifier,
      cmd: {
        async run(_c, args) {
          if (args[0] === 'vc') {
            // Plain 30-char diagnostic text (NOT JSON!) -> R3-28 MUST reject!
            return { code: 0, stdout: 'Error: failed to export notes for token', stderr: '' };
          }
          // `minutes minutes get` metadata-only response -> R3-28 MUST NOT treat as transcript content!
          return {
            code: 0,
            stdout: JSON.stringify({
              data: { minute: { token: 'min_r3', title: '评审会', url: 'https://feishu.cn/minutes/min_r3', summary: '仅标题元数据' } },
            }),
            stderr: '',
          };
        },
      },
      codex: {
        async exec<T>(): Promise<CodexExecResult<T>> {
          if (codexShouldFail) {
            return { ok: false, threadId: null, output: null, rawText: '', error: 'codex crashed' };
          }
          const out: MeetingDigestOutput = {
            title: '评审会',
            summary: 'ok',
            decisions: ['d1'],
            action_items: [],
            open_questions: [],
            group_message_draft: 'draft',
          };
          return { ok: true, threadId: 'th_m_ok', output: out as unknown as T, rawText: '' };
        },
        async resume<T>(): Promise<CodexExecResult<T>> { return { ok: true, threadId: null, output: null, rawText: '' }; },
      },
      ports: {
        upsertCard: (c) => store.upsert(c),
        spawnEar: () => {
          let resolveExit!: () => void;
          const waitForExit = new Promise<void>((r) => { resolveExit = r; });
          return {
            pid: 999,
            waitForExit,
            kill: (sig) => {
              signalsSeen.push(sig);
              if (sig === 'SIGKILL') {
                setTimeout(resolveExit, 5);
              }
            },
          };
        },
      },
    });

    await mtgRunner.preloadMeeting({ id: 'mtg_r3', title: '评审会', start_time: Date.now() + 60_000 });
    mtgRunner.startEarCapture('mtg_r3');
    await mtgRunner.stopEar('mtg_r3', 30);
    assert.deepEqual(signalsSeen, ['SIGTERM', 'SIGKILL']);
    assert.equal(mtgRunner.wasPartialCapture('mtg_r3'), true);

    // Failed Codex MUST return `{ ok: false, digestSuccess: false }` and NOT publish a fake fallback card!
    const failedDigest = await mtgRunner.generatePostMeetingDigest('mtg_r3');
    assert.equal(failedDigest.ok, false);
    assert.equal(failedDigest.digestSuccess, false);
    assert.equal(failedDigest.partialCapture, true);
    assert.equal(store.get('meeting:mtg_r3'), null, 'failed Codex digest must NOT emit fake fallback card');

    // Retry succeeds and carries `partial_capture: true` on card detail!
    codexShouldFail = false;
    const okDigest = await mtgRunner.generatePostMeetingDigest('mtg_r3');
    assert.equal(okDigest.ok, true);
    assert.equal(okDigest.digestSuccess, true);
    assert.equal((okDigest.card?.detail as { partial_capture?: boolean }).partial_capture, true);

    // 21b. R3-28: Diagnostic plain stdout & metadata-only `minutes minutes get` JSON MUST NOT reconcile!
    const diagRejected = await mtgRunner.reconcileWithMinutes('mtg_r3', 'min_r3');
    assert.equal(diagRejected.upgraded, false, 'diagnostic stdout and metadata-only minutes.get must NOT mark reconciled_from_minutes=true');

    // 21c. R3-27 + R3-32: LarkWsSensor registers meeting/minutes callbacks in `pending` AND patches strictly canonical persisted card without ephemeral overlay!
    let meetingEndedDone = false;
    let minutesDone = false;
    const patchedStates: Array<{ state: string; last_outcome?: string }> = [];
    const wsNotifier = new FeishuNotifier({
      userOpenId: 'ou_me',
      client: {
        im: {
          v1: {
            message: {
              async create() { return { code: 0, data: { message_id: 'om_r3_patch' } }; },
              async patch(p) {
                const body = p.data.content;
                patchedStates.push({
                  state: body.includes('已自动折叠') ? 'collapsed' : 'other',
                  last_outcome: body.includes('已完成 ✓') ? 'ok' : undefined,
                });
                return { code: 0 };
              },
            },
          },
        },
      },
    });

    // Canonical card was concurrently collapsed while `execute()` returned same-revision `outcome: 'ok'`!
    const canonicalCollapsed: Card = {
      thread_key: 'feishu:oc_race',
      job_id: 'j_r',
      type: 'ready',
      channel: 'interrupt',
      lines: ['已收起'],
      buttons: [{ id: 'send', label: '发', primary: true }],
      links: {},
      codex_thread: null,
      payload_sha: 'sha_same',
      state: 'collapsed',
      feishu_msg_id: 'om_r3_patch',
      grant_offer: false,
      detail: { collapse_reason: '你已在飞书手动回复' },
      updated_at: Date.now(),
    };

    const ws = new LarkWsSensor({
      notifier: wsNotifier,
      cards: { get: () => canonicalCollapsed },
      executor: {
        async execute() {
          return { ok: true, ledger_id: 'ldg_1', outcome: 'ok', receipt: {} };
        },
      },
      onMeetingEnded: async () => {
        await new Promise((r) => setTimeout(r, 30));
        meetingEndedDone = true;
      },
      onMinutesGenerated: async () => {
        await new Promise((r) => setTimeout(r, 30));
        minutesDone = true;
      },
    });

    // Fire meeting & minutes callbacks WITHOUT awaiting them directly -> `flushPending()` MUST drain BOTH!
    void ws.handleMeetingEvent('vc.meeting.participant_meeting_ended_v1', { meeting_id: 'vc_1' });
    void ws.handleMeetingEvent('minutes.minute.generated_v1', { minute_token: 'min_1', minute_source: { source_entity_id: 'vc_1' } });
    ws.handleCardAction({
      open_message_id: 'om_r3_patch',
      action: { value: { thread_key: 'feishu:oc_race', choice: 'send', payload_sha: 'sha_same' } },
    });

    await ws.flushPending();
    assert.equal(meetingEndedDone, true, 'R3-27: flushPending must await in-flight onMeetingEnded');
    assert.equal(minutesDone, true, 'R3-27: flushPending must await in-flight onMinutesGenerated');
    assert.equal(patchedStates.length, 1);
    assert.equal(patchedStates[0]!.state, 'collapsed', 'R3-32: must patch strictly from canonical collapsed card');
    assert.equal(patchedStates[0]!.last_outcome, undefined, 'R3-32: must NOT overlay ephemeral outcome onto canonical collapsed card');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 22. Round 4 R4-02 & R4-26: Exact focused test identity, skip/TODO/loader rejections, Go -v/-json & repos.example.yaml, shell -c implicit $0 ───

test('Round 4 R4-02/R4-26: exact runner-parsed test identity rejects TestCartLegacy/SKIP/loader errors, accepts Go -v/-json, verifies repos.example.yaml, and preserves implicit $0 in sh -c', async () => {
  const tmp = createTempDir('r4-tests-sh');
  try {
    // R4-02: Wrong test (`TestCartLegacy` vs `TestCart`) MUST be rejected on BOTH red and green!
    assert.equal(
      validateRedTestFailure(
        { code: 1, stdout: '=== RUN   TestCartLegacy\n--- FAIL: TestCartLegacy (0.00s)\nFAIL\n', stderr: '' },
        'TestCart',
      ).ok,
      false,
      'TestCartLegacy must NOT satisfy focused red for TestCart',
    );
    assert.equal(
      validateGreenTestExecution(
        { code: 0, stdout: '=== RUN   TestCartLegacy\n--- PASS: TestCartLegacy (0.00s)\nPASS\n', stderr: '' },
        'TestCart',
      ).ok,
      false,
      'TestCartLegacy must NOT satisfy focused green for TestCart',
    );

    // R4-02: TAP `ok 1 - TestCart # SKIP` + `# pass 0` AND `# TODO` MUST be rejected as focused green!
    assert.equal(
      validateGreenTestExecution(
        { code: 0, stdout: 'TAP version 13\nok 1 - TestCart # SKIP\n# tests 1\n# pass 0\n# skipped 1\n', stderr: '' },
        'TestCart',
      ).ok,
      false,
      'TAP skipped test with # pass 0 must be rejected as green',
    );
    assert.equal(
      validateGreenTestExecution(
        { code: 0, stdout: 'TAP version 13\nok 1 - TestCart # TODO pending\n# tests 1\n# pass 0\n# todo 1\n', stderr: '' },
        'TestCart',
      ).ok,
      false,
      'TAP TODO test must be rejected as green',
    );
    assert.equal(
      validateGreenTestExecution(
        { code: 0, stdout: '=== RUN   TestCart\n--- SKIP: TestCart (0.00s)\nPASS\n', stderr: '' },
        'TestCart',
      ).ok,
      false,
      'Go --- SKIP: TestCart must be rejected as green',
    );

    // R4-02: File-level loader TypeError with empty target MUST be rejected on red!
    assert.equal(
      validateRedTestFailure(
        { code: 1, stdout: '', stderr: 'TypeError: cannot read properties of undefined\n    at file:///repo/test/a.test.mjs:1:1' },
        '',
      ).ok,
      false,
      'loader TypeError with empty expectedTestName must be rejected',
    );
    assert.equal(
      validateRedTestFailure(
        { code: 1, stdout: 'not ok 1 - null sku\n# tests 1\n# fail 1\n', stderr: '' },
        '',
      ).ok,
      false,
      'empty expectedTestName must be rejected in focused red mode',
    );
    assert.equal(
      validateGreenTestExecution(
        { code: 0, stdout: 'ok 1 - null sku\n# tests 1\n# pass 1\n', stderr: '' },
        '',
      ).ok,
      false,
      'empty expectedTestName must be rejected in focused green mode',
    );

    // R4-02: Go `-v` & `-json` focused outputs pass cleanly; package-only Go output rejected in focused mode, accepted in full mode!
    assert.equal(
      validateRedTestFailure(
        { code: 1, stdout: '=== RUN   TestCart\n--- FAIL: TestCart (0.00s)\nFAIL\nFAIL\texample/cart\t0.01s\n', stderr: '' },
        'TestCart',
      ).ok,
      true,
    );
    assert.equal(
      validateGreenTestExecution(
        { code: 0, stdout: '=== RUN   TestCart\n--- PASS: TestCart (0.00s)\nPASS\nok  \texample/cart\t0.01s\n', stderr: '' },
        'TestCart',
      ).ok,
      true,
    );
    assert.equal(
      validateGreenTestExecution(
        {
          code: 0,
          stdout: [
            '{"Action":"run","Package":"example/cart","Test":"TestCart"}',
            '{"Action":"pass","Package":"example/cart","Test":"TestCart"}',
            '{"Action":"pass","Package":"example/cart"}',
          ].join('\n'),
          stderr: '',
        },
        'TestCart',
      ).ok,
      true,
    );
    assert.equal(
      validateGreenTestExecution(
        {
          code: 0,
          stdout: [
            '{"Action":"run","Package":"example/cart","Test":"TestCart"}',
            '{"Action":"skip","Package":"example/cart","Test":"TestCart"}',
            '{"Action":"pass","Package":"example/cart"}',
          ].join('\n'),
          stderr: '',
        },
        'TestCart',
      ).ok,
      false,
      'Go -json skip outcome must be rejected',
    );
    assert.equal(
      validateGreenTestExecution(
        { code: 0, stdout: 'ok  \texample/cart\t0.01s\n', stderr: '' },
        'TestCart',
        { mode: 'focused' },
      ).ok,
      false,
      'non-verbose package-only Go output must be rejected in focused mode',
    );
    assert.equal(
      validateGreenTestExecution(
        { code: 0, stdout: 'ok  \texample/cart\t0.01s\n', stderr: '' },
        undefined,
        { mode: 'full' },
      ).ok,
      true,
      'package-only Go output remains valid in full-suite mode',
    );

    // R4-02: config/repos.example.yaml uses verbose exact-match focused Go command
    const reposExample = readFileSync(resolve(process.cwd(), 'config/repos.example.yaml'), 'utf8');
    assert.match(
      reposExample,
      /focused_test_cmd:\s*"go test -v \.\/\{\{pkg\}\} -run '\^\{\{test_name\}\}\$' -count=1"/,
      'config/repos.example.yaml must configure Go focused_test_cmd with -v and anchored ^{{test_name}}$',
    );

    // R4-26: Implicit `$0` in `sh -c` preserves original interpreter name (`sh`), NEVER `'_'`; explicit `$0` still preserved!
    const cmd = createHermeticCommandRunner();
    const implicitRes = await executeParameterizedCommand(
      cmd,
      `sh -c 'printf "%s:%s" "$0" "{{v}}"'`,
      { v: 'hello world' },
      tmp,
    );
    assert.equal(implicitRes.code, 0, implicitRes.stderr);
    assert.equal(implicitRes.stdout, 'sh:hello world', 'implicit $0 must stay interpreter name sh, NOT _');

    const explicitRes = await executeParameterizedCommand(
      cmd,
      `sh -c 'printf "%s:%s:%s" "$0" "$1" "{{v}}"' myname first`,
      { v: 'hello' },
      tmp,
    );
    assert.equal(explicitRes.code, 0, explicitRes.stderr);
    assert.equal(explicitRes.stdout, 'myname:first:hello', 'explicit $0 and $1 must stay intact');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 23. Round 4 R4-03, R4-05, R4-14: RepairWorktreePort enforcement, lint mutation re-gate, SOC generation pinning & recovery guard, S3 detached/wrong-repo resume ───

test('Round 4 R4-03/R4-05/R4-14: FixJobRunner enforces RepairWorktreePort, re-gates after lint mutation, pins SOC episode_gen & recovery guard, and validates S3 resume repo/branch/commit', async () => {
  const tmp = createTempDir('r4-fix');
  try {
    const cmd = createHermeticCommandRunner();
    const mgr = new GitWorktreeManager(cmd);
    const repoDir = createTempGitRepo(tmp, {
      'src/sku.mjs': 'export function formatSku(item) { return item.sku.trim(); }\n',
      'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
    });
    const otherRepoDir = createTempGitRepo(tmp, { 'README.md': 'other\n' }, 'other-repo');
    const wtRoot = join(tmp, 'worktrees');
    const triggers = makeBaseTriggers();
    const baseRepos = makeReposConfig(repoDir, wtRoot);

    // 23a. R4-05: Injected WorktreePort missing immutable tree-object methods MUST throw immediately at construction!
    const incompleteWorktree: WorktreePort = {
      fetch: async () => {},
      create: async () => {},
      remove: async () => {},
      rebaseDryRun: async () => ({ ok: true, conflicts: [] }),
      rebase: async () => ({ ok: true }),
      diffStat: async () => ({ files: 0, insertions: 0, deletions: 0, changedFiles: [], diff: '' }),
      changedFiles: async () => [],
      fileSha: async () => '',
      headSha: async () => 'a'.repeat(40),
      commitAll: async () => 'a'.repeat(40),
      push: async () => {},
    };
    assert.throws(
      () =>
        new FixJobRunner({
          repos: baseRepos,
          triggers,
          worktree: incompleteWorktree as unknown as GitWorktreeManager,
          cmd,
          codex: { async exec() { throw new Error('unused'); }, async resume() { throw new Error('unused'); } },
          ports: { upsertCard: () => { throw new Error('unused'); }, routeService: () => null, listServices: () => [] },
        }),
      /RepairWorktreePort requires immutable Git tree-object method/,
    );
    assert.throws(
      () =>
        new SpecJobRunner({
          repos: baseRepos,
          triggers,
          worktree: incompleteWorktree as unknown as GitWorktreeManager,
          cmd,
          codex: { async exec() { throw new Error('unused'); }, async resume() { throw new Error('unused'); } },
          ports: { upsertCard: () => { throw new Error('unused'); }, routeService: () => null, listServices: () => [] },
        }),
      /RepairWorktreePort requires immutable Git tree-object method/,
    );

    const baseDiag: DiagnoseOutput = {
      reproducible: true,
      summary: 'null sku',
      root_cause: 'missing guard',
      hypotheses: ['null'],
      evidence: ['src/sku.mjs:1'],
      seam: 'formatSku',
      test_plan: 'assert formatSku({sku:null})===""',
      recommended_mitigation: 'none',
      suspect_commit: '',
      minimal_ask: '',
      ambiguity_kind: 'none',
      ambiguity_question: '',
      design_options: [],
    };
    const meegoPush: ParsedMeegoPush = {
      chat_id: 'oc_m',
      message_id: 'om_r4_lint',
      url: 'https://meego.feishu.cn/proj/issue/detail/405',
      item_type: 'issue',
      item_id: '405',
      raw_text: 'lint mutation test',
      received_at: Date.now(),
    };

    // 23b. R4-05: If `lint_cmd` mutates production code and breaks tests AFTER green passed, round MUST fail BEFORE review!
    {
      const lintBreakRepos = makeReposConfig(repoDir, wtRoot);
      lintBreakRepos.services[0]!.lint_cmd =
        `node -e 'const fs=require("node:fs"); fs.writeFileSync("src/sku.mjs", "export function formatSku(i){ return i.sku.trim(); }\\n");'`;
      const store = new InMemoryCardStore();
      let reviewCalled = false;
      const runner = new FixJobRunner({
        repos: lintBreakRepos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              return { ok: true, threadId: 'th_lb', output: baseDiag as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('red.json')) {
              writeFileSync(
                join(opts.cwd, 'test/lint_break.test.mjs'),
                'import test from "node:test"; import assert from "node:assert/strict"; import { formatSku } from "../src/sku.mjs"; test("lint break", () => assert.equal(formatSku({ sku: null }), ""));\n',
                'utf8',
              );
              return {
                ok: true,
                threadId: 'th_lb',
                output: { test_files: ['test/lint_break.test.mjs'], focused_test_vars: { pkg: '', file: 'test/lint_break.test.mjs', test_name: 'lint break' }, expected_failure_reason: 'err' } as unknown as T,
                rawText: '',
              };
            }
            if (opts.outputSchemaPath?.endsWith('review.json')) {
              reviewCalled = true;
              return { ok: true, threadId: null, output: { axis: 'standards', approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
            }
            throw new Error(`unexpected ${opts.outputSchemaPath}`);
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            writeFileSync(join(opts.cwd, 'src/sku.mjs'), 'export function formatSku(i) { return (i?.sku ?? "").trim(); }\n', 'utf8');
            return { ok: true, threadId: opts.threadId, output: { summary: 'fix', edited_files: ['src/sku.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T, rawText: '' };
          },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => lintBreakRepos.services[0]!,
          listServices: () => lintBreakRepos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '405', title: 'lint break', module: '下单页', assignee: 'user_me' }),
        },
      });
      const res = await runner.runMeegoBug(meegoPush);
      assert.equal(res.status, 'report', 'breaking lint mutation must fail round and surface Report');
      assert.equal(reviewCalled, false, 'must NOT enter dual-axis review when post-lint re-gate fails');
      assert.match(res.failureReason ?? '', /lint 改写代码后/i);
    }

    // 23c. R4-03: Every SOC card pins `alert_fp` & `episode_gen` in BOTH detail AND freshness; stale recovery rejected via `upsertIfRecoveryCurrent`!
    {
      const store = new InMemoryCardStore();
      let recoveryAccepted = false;
      const runner = new FixJobRunner({
        repos: baseRepos,
        triggers,
        worktree: mgr,
        cmd,
        codex: { async exec() { throw new Error('unused'); }, async resume() { throw new Error('unused'); } },
        ports: {
          upsertCard: (c) => store.upsert(c),
          upsertIfRecoveryCurrent: (input, check) => {
            if (!recoveryAccepted) return { upserted: false };
            assert.equal(check.fp, 'fp_r403');
            assert.equal(check.episodeGen, 3);
            return { upserted: true, card: store.upsert(input) };
          },
          routeService: () => null, // trigger unmatched_repo choose card on active alert
          listServices: () => baseRepos.services,
        },
      });
      const alert: ParsedSocAlert = {
        chat_id: 'oc_soc',
        message_id: 'om_r403',
        rule_id: 'RC_R403',
        service: 'unknown.svc',
        error: 'err',
        recovered: false,
        is_p0: true,
        rate_per_min: 100,
        raw_text: 'P0',
        received_at: Date.now(),
      };
      const chooseRes = await runner.runSocAlert(alert, { fp: 'fp_r403', jobId: 'job_r403_1', episodeGen: 3 });
      assert.equal(chooseRes.status, 'unmatched_repo');
      assert.equal(chooseRes.card?.detail.alert_fp, 'fp_r403');
      assert.equal(chooseRes.card?.detail.episode_gen, 3);
      assert.equal(chooseRes.card?.detail.freshness?.alert_fp, 'fp_r403');
      assert.equal(chooseRes.card?.detail.freshness?.episode_gen, 3);

      // Delayed recovery rejected by `upsertIfRecoveryCurrent` MUST return `superseded` and NOT overwrite!
      const staleRec = await runner.runSocAlert(
        { ...alert, recovered: true, is_p0: false },
        { fp: 'fp_r403', jobId: 'job_r403_rec', episodeGen: 3, recoveryGen: 3, recoveredAt: 12345 },
      );
      assert.equal(staleRec.status, 'superseded');
      assert.equal(store.get('soc:fp_r403')?.type, 'choose', 'rejected recovery must NOT overwrite active card');

      recoveryAccepted = true;
      const validRec = await runner.runSocAlert(
        { ...alert, recovered: true, is_p0: false },
        { fp: 'fp_r403', jobId: 'job_r403_rec2', episodeGen: 3, recoveryGen: 3, recoveredAt: 12345 },
      );
      assert.equal(validRec.status, 'recovered_downgraded');
      assert.equal(validRec.card?.detail.episode_gen, 3);
      assert.equal(validRec.card?.detail.recovery_gen, 3);
      assert.equal(validRec.card?.detail.freshness?.episode_gen, 3);
    }

    // 23d. R4-14: S3 resume rejects detached HEAD at a DIFFERENT commit & wrong repo root BEFORE calling Codex, AND restores branch when cleanly detached at exact savedHeadSha!
    {
      const jobsDb = new Map<string, JobRecord>();
      const store = new InMemoryCardStore();
      const s3Wt = join(wtRoot, 'job_r4_14');
      await mgr.create(repoDir, s3Wt, 'main', 'spy/meego-414');
      const savedHeadSha = await mgr.headSha(s3Wt, 'HEAD');

      // Create a second commit and detach at THAT different commit!
      writeFileSync(join(s3Wt, 'diverged.txt'), 'other commit\n', 'utf8');
      const divergedSha = await mgr.commitAll(s3Wt, 'diverged commit');
      // Detach at divergedSha FIRST, then point spy/meego-414 back to savedHeadSha
      execFileSync('git', ['checkout', '--detach', divergedSha], { cwd: s3Wt, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
      execFileSync('git', ['branch', '-f', 'spy/meego-414', savedHeadSha], { cwd: repoDir, env: HERMETIC_GIT_ENV, stdio: 'pipe' });

      jobsDb.set('job_r4_14', {
        id: 'job_r4_14',
        scenario: 's3_meego',
        fp: 'meego:414',
        thread_key: 'meego:414',
        service: 'checkout-web',
        worktree: s3Wt,
        state: 'awaiting_decision',
        round: 0,
        codex_thread: 'th_prev',
        heartbeat_at: Date.now(),
        result: { branch: 'spy/meego-414', base_sha: savedHeadSha, head_sha: savedHeadSha },
        created_at: Date.now(),
      });

      let codexInvocations = 0;
      const runner = new FixJobRunner({
        repos: baseRepos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            codexInvocations++;
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              return { ok: true, threadId: 'th_prev', output: baseDiag as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('red.json')) {
              writeFileSync(
                join(opts.cwd, 'test/r414.test.mjs'),
                'import test from "node:test"; import assert from "node:assert/strict"; import { formatSku } from "../src/sku.mjs"; test("r414", () => assert.equal(formatSku({ sku: null }), ""));\n',
                'utf8',
              );
              return { ok: true, threadId: 'th_prev', output: { test_files: ['test/r414.test.mjs'], focused_test_vars: { pkg: '', file: 'test/r414.test.mjs', test_name: 'r414' }, expected_failure_reason: 'err' } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('review.json')) {
              const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
              return { ok: true, threadId: null, output: { axis, approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('pr.json')) {
              return { ok: true, threadId: null, output: { title: 'fix: r414', summary: 'ok', body: 'body', meego_comment: 'ok' } as unknown as T, rawText: '' };
            }
            throw new Error(`unexpected ${opts.outputSchemaPath}`);
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            writeFileSync(join(opts.cwd, 'src/sku.mjs'), 'export function formatSku(i) { return (i?.sku ?? "").trim(); }\n', 'utf8');
            return { ok: true, threadId: opts.threadId, output: { summary: 'fix', edited_files: ['src/sku.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T, rawText: '' };
          },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          getJob: (id) => jobsDb.get(id) ?? null,
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          routeService: () => baseRepos.services[0]!,
          listServices: () => baseRepos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '414', title: 'detached check', module: '下单页', assignee: 'user_me' }),
        },
      });

      const push414: ParsedMeegoPush = { ...meegoPush, item_id: '414', url: 'https://meego.feishu.cn/proj/issue/detail/414' };

      // Detached at WRONG commit -> MUST fail BEFORE invoking Codex!
      const badDetach = await runner.runMeegoBug(push414, { jobId: 'job_r4_14', resumeAnswer: 'go' });
      assert.equal(badDetach.status, 'failed');
      assert.equal(codexInvocations, 0, 'detached checkout at wrong commit must fail BEFORE invoking Codex');

      // Wrong repository root -> MUST fail BEFORE invoking Codex!
      jobsDb.get('job_r4_14')!.worktree = otherRepoDir;
      const badRepo = await runner.runMeegoBug(push414, { jobId: 'job_r4_14', resumeAnswer: 'go' });
      assert.equal(badRepo.status, 'failed');
      assert.equal(codexInvocations, 0, 'wrong repo root must fail BEFORE invoking Codex');
      jobsDb.get('job_r4_14')!.worktree = s3Wt;

      // Cleanly detached at EXACT savedHeadSha matching refs/heads/spy/meego-414 -> safely restores branch and ships!
      execFileSync('git', ['checkout', '--detach', savedHeadSha], { cwd: s3Wt, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
      assert.equal(await mgr.currentBranch(s3Wt), 'HEAD');
      const restored = await runner.runMeegoBug(push414, { jobId: 'job_r4_14', resumeAnswer: 'go' });
      assert.equal(restored.status, 'ready', `expected ready after safe branch restore, got ${restored.status}: ${restored.failureReason}`);
      assert.equal(await mgr.currentBranch(s3Wt), 'spy/meego-414', 'worktree must be restored onto saved branch');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 24. Round 4 R4-01, R4-05 (S5), R4-11, R4-16, R4-17: Immutable op plan & atomic tx, prealloc start merge, tree-object deliverables, stale rm-rf & developer branch preservation, unique ticket IDs & content completion keys ───

test('Round 4 R4-01/R4-05/R4-11/R4-16/R4-17: S5 consumes claimed op plan atomically, preserves prealloc pending_work, renders deliverables from reviewed tree, handles rm -rf & dev-wip checkouts, and keys completion by content hash', async () => {
  const tmp = createTempDir('r4-spec');
  try {
    const cmd = createHermeticCommandRunner();
    const mgr = new GitWorktreeManager(cmd);
    const repoA = createTempGitRepo(
      tmp,
      {
        'src/a.mjs': 'export function calcA(x) { return x; }\n',
        'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
      },
      'repo-r4',
    );
    const wtRoot = join(tmp, 'worktrees');
    const repos = makeReposConfig(repoA, wtRoot);
    const triggers = makeBaseTriggers();

    // 24a. R4-01 + R4-11 + R4-17: Prealloc job preserves `pending_work`, duplicate IDs deduplicated before card publish,
    // claimed op ticketA wins over mutated session ticketB, missing op pin triggers atomic `incomplete_legacy_pin` with persist BEFORE upsert!
    {
      const store = new InMemoryCardStore();
      const jobsDb = new Map<string, JobRecord>();
      let createJobCalls = 0;
      const opOrder: string[] = [];
      let txDepth = 0;

      // Preallocated star job already in DB holding `pending_work`!
      jobsDb.set('prealloc_star_job', {
        id: 'prealloc_star_job',
        scenario: 's5_spec',
        fp: null,
        thread_key: 'spec:prealloc_star_job',
        service: null,
        worktree: null,
        state: 'queued',
        round: 0,
        codex_thread: null,
        heartbeat_at: 1000,
        result: { pending_work: { kind: 'star', message_id: 'om_star_99' } },
        created_at: 1000,
      });

      let pendingWorkDuringInitialGrill: unknown;
      const runner = new SpecJobRunner({
        repos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec<T>(): Promise<CodexExecResult<T>> {
            pendingWorkDuringInitialGrill = structuredClone(jobsDb.get('prealloc_star_job')?.result?.pending_work);
            return { ok: true, threadId: 'th_r401', output: { done: true, summary: 'ok', questions: [] } as unknown as T, rawText: '' };
          },
          async resume<T>(): Promise<CodexExecResult<T>> {
            const spec: SpecPackageOutput = {
              title: '原子审批与去重',
              summary: '规格',
              spec_markdown: '# Approved Spec V1',
              seams: ['calcA'],
              // R4-17: Codex returns duplicate IDs `t1`, `t1`!
              tickets: [
                { id: 't1', title: '票A', description: 'desc A', seam: 'calcA', service_id: 'unknown-svc-A' },
                { id: 't1', title: '票B', description: 'desc B', seam: 'calcA', service_id: 'checkout-web' },
              ],
              needs_team_dispatch: false,
              dispatch_reason: '',
            };
            return { ok: true, threadId: 'th_r401', output: spec as unknown as T, rawText: '' };
          },
        },
        ports: {
          transaction: (fn) => {
            txDepth++;
            opOrder.push('tx:start');
            try {
              return fn();
            } finally {
              opOrder.push('tx:end');
              txDepth--;
            }
          },
          upsertCard: (c) => {
            opOrder.push(`upsert:${txDepth > 0 ? 'in_tx' : 'no_tx'}`);
            return store.upsert(c);
          },
          createJob: (j) => {
            createJobCalls++;
            jobsDb.set(j.id, j);
          },
          updateJob: (id, p) => {
            const cur = jobsDb.get(id);
            if (cur) jobsDb.set(id, { ...cur, ...p });
          },
          mergeJobResult: (id, patch) => {
            opOrder.push(`persist:${txDepth > 0 ? 'in_tx' : 'no_tx'}`);
            const cur = jobsDb.get(id);
            if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } });
          },
          getJob: (id) => jobsDb.get(id) ?? null,
          routeService: () => null,
          listServices: () => repos.services,
        },
      });

      const started = await runner.start({ job_id: 'prealloc_star_job', title: '原子审批与去重' });
      // R4-11: Preallocated job was NOT replaced via createJob, `pending_work` survived during initial grill,
      // and was cleared (`null`) once moving into `spec_review` while preserving `initial_input`!
      assert.equal(createJobCalls, 0, 'R4-11: start() on existing job MUST NOT call createJob');
      assert.deepEqual(pendingWorkDuringInitialGrill, { kind: 'star', message_id: 'om_star_99' }, 'R4-11: pending_work must survive before first Codex response');
      const savedJob = jobsDb.get('prealloc_star_job');
      assert.equal(savedJob?.result?.pending_work, null, 'S5 restart gap: stale pending_work must clear once entering spec_review');
      assert.ok(savedJob?.result?.initial_input, 'initial_input must be preserved');

      // R4-17: Duplicate ticket IDs deduplicated BEFORE publishing Spec approval card!
      const pinnedFromCard = extractPinnedApproveArgs(started.card).pinnedTickets;
      assert.deepEqual(pinnedFromCard.map((t) => t.id), ['t1', 't1_2']);
      assert.equal(normalizeUniqueSpecTickets([{ id: '', title: 'x', description: 'y', seam: 's', service_id: '' }])[0]!.id, 't1');

      // R4-01: persistSession ran strictly BEFORE upsertCard inside transaction!
      const txIdx = opOrder.indexOf('tx:start');
      assert.ok(txIdx >= 0);
      assert.equal(opOrder[txIdx + 1], 'persist:in_tx');
      assert.equal(opOrder[txIdx + 2], 'upsert:in_tx');

      // R4-01: Missing / incomplete legacy pin returns `incomplete_legacy_pin` atomically (persist BEFORE upsert)!
      opOrder.length = 0;
      const legacyRes = await runner.onSpecApproved('prealloc_star_job', { hasOpPlan: false });
      assert.equal(legacyRes.ok, false);
      assert.equal(legacyRes.error, 'incomplete_legacy_pin');
      assert.deepEqual(opOrder.slice(0, 4), ['tx:start', 'persist:in_tx', 'upsert:in_tx', 'tx:end']);

      // R4-17: Crafted duplicate ticket IDs passed into `onSpecApproved` are strictly REJECTED!
      const dupRes = await runner.onSpecApproved('prealloc_star_job', {
        pinnedTickets: [pinnedFromCard[0]!, { ...pinnedFromCard[0]!, description: 'different desc' }],
        approvedSpecMarkdown: '# Approved Spec V1',
        hasOpPlan: true,
      });
      assert.equal(dupRes.ok, false);
      assert.equal(dupRes.status, 'report');
      assert.equal(dupRes.error, 'duplicate_ticket_id:t1');

      // R4-01: Exact Codex probe — claimed op pins ticketA while mutable session holds ticketB -> bind card MUST request ticketA!
      const sess = runner.getSession('prealloc_star_job')!;
      sess.pinnedTickets = [
        {
          id: 'ticketB',
          title: 'Session Ticket B',
          description: 'from session',
          seam: 'calcA',
          service_id: 'unknown-svc-B',
          resolved_service_id: null,
          repo_path: null,
          canonical_repo: null,
        },
      ];
      const ticketA: PinnedSpecTicket = {
        id: 'ticketA',
        title: 'Ledger Ticket A',
        description: 'from claimed ledger op',
        seam: 'calcA',
        service_id: 'unknown-svc-A',
        resolved_service_id: null,
        repo_path: null,
        canonical_repo: null,
      };
      const claimedRes = await runner.onSpecApproved('prealloc_star_job', {
        pinnedTickets: [ticketA],
        approvedSpecMarkdown: '# Ledger Markdown',
        hasOpPlan: true,
      });
      assert.equal(claimedRes.status, 'unmatched_repo');
      assert.equal(
        claimedRes.card.detail.resume_after_bind?.payload.unresolved_ticket_id,
        'ticketA',
        'R4-01: bind card MUST request ticketA from claimed op, NEVER ticketB from mutable session',
      );
    }

    // 24b. R4-05 + R4-16 + R4-17: Real Git tests for:
    // (1) `rmSync(savedWt, { recursive: true, force: true })` WITHOUT `git worktree remove` (stale Git registration!),
    // (2) developer switching retained worktree to `dev-wip` with uncommitted edits (must be preserved untouched!),
    // (3) modifying ticket description invalidates `ticketCompletionKey` so ticket is NOT skipped,
    // (4) final deliverable diff rendered strictly from `diffTrees(repoBaseSha, reviewedTreeSha)` ignoring live uncommitted edits!
    {
      const store = new InMemoryCardStore();
      const jobsDb = new Map<string, JobRecord>();
      let redTicketsRun: string[] = [];
      let injectLiveDirtyAfterT2 = false;

      const makeCodex = (failT2: boolean): CodexRunnerPort => ({
        async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
          if (opts.outputSchemaPath?.endsWith('grill-round.json')) {
            return { ok: true, threadId: 'th_r416', output: { done: true, summary: 'ok', questions: [] } as unknown as T, rawText: '' };
          }
          if (opts.outputSchemaPath?.endsWith('red.json')) {
            if (opts.prompt.includes('Current Ticket (t1)')) {
              redTicketsRun.push('t1');
              writeFileSync(join(opts.cwd, 'test/r416_1.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { calcA } from "../src/a.mjs"; test("r416 t1", () => assert.equal(calcA(3), 6));\n', 'utf8');
              return { ok: true, threadId: 'th_r416_1', output: { test_files: ['test/r416_1.test.mjs'], focused_test_vars: { pkg: '', file: 'test/r416_1.test.mjs', test_name: 'r416 t1' }, expected_failure_reason: '3!=6' } as unknown as T, rawText: '' };
            }
            redTicketsRun.push('t2');
            if (failT2) {
              return { ok: false, threadId: 'th_r416_2', output: null, rawText: '', error: 'stop before t2' };
            }
            assert.equal(existsSync(join(opts.cwd, 'test/r416_1.test.mjs')), true, 'restored worktree must contain t1 commit');
            writeFileSync(join(opts.cwd, 'test/r416_2.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { calcA } from "../src/a.mjs"; test("r416 t2", () => assert.equal(calcA(-2), 0));\n', 'utf8');
            return { ok: true, threadId: 'th_r416_2', output: { test_files: ['test/r416_2.test.mjs'], focused_test_vars: { pkg: '', file: 'test/r416_2.test.mjs', test_name: 'r416 t2' }, expected_failure_reason: '-4!=0' } as unknown as T, rawText: '' };
          }
          if (opts.outputSchemaPath?.endsWith('review.json')) {
            const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
            return { ok: true, threadId: null, output: { axis, approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
          }
          if (opts.outputSchemaPath?.endsWith('pr.json')) {
            return { ok: true, threadId: null, output: { title: 'feat: r416', summary: '完成', body: 'body', meego_comment: '' } as unknown as T, rawText: '' };
          }
          throw new Error(`unexpected ${opts.outputSchemaPath}`);
        },
        async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
          if (opts.outputSchemaPath?.endsWith('spec.json')) {
            return {
              ok: true,
              threadId: opts.threadId,
              output: {
                title: 'R4-16 恢复保护',
                summary: '规格',
                spec_markdown: '# R4-16 Spec',
                seams: ['calcA'],
                tickets: [
                  { id: 't1', title: '票1', description: 'calcA*2', seam: 'calcA', service_id: 'checkout-web' },
                  { id: 't2', title: '票2', description: 'calcA<0=>0', seam: 'calcA', service_id: 'checkout-web' },
                ],
                needs_team_dispatch: false,
                dispatch_reason: '',
              } as unknown as T,
              rawText: '',
            };
          }
          if (redTicketsRun[redTicketsRun.length - 1] === 't1') {
            writeFileSync(join(opts.cwd, 'src/a.mjs'), 'export function calcA(x) { return x * 2; }\n', 'utf8');
          } else {
            writeFileSync(join(opts.cwd, 'src/a.mjs'), 'export function calcA(x) { return x < 0 ? 0 : x * 2; }\n', 'utf8');
          }
          return { ok: true, threadId: opts.threadId, output: { summary: 'ok', edited_files: ['src/a.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T, rawText: '' };
        },
      });

      // Proxy worktree to inject an unreviewed live edit right AFTER `commitTree` for R4-05 verification!
      const liveDirtyWorktree = new Proxy(mgr, {
        get(target, prop, receiver) {
          if (prop === 'commitTree') {
            return async (wtPath: string, treeSha: string, message: string) => {
              const sha = await target.commitTree(wtPath, treeSha, message);
              if (injectLiveDirtyAfterT2) {
                writeFileSync(join(wtPath, 'live-unreviewed-edit.txt'), 'LEAKED_IF_LIVE_DIFF\n', 'utf8');
              }
              return sha;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      const sharedPorts = {
        upsertCard: (c: Parameters<InMemoryCardStore['upsert']>[0]) => store.upsert(c),
        createJob: (j: JobRecord) => { jobsDb.set(j.id, j); },
        updateJob: (id: string, p: Partial<JobRecord>) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
        mergeJobResult: (id: string, patch: Record<string, unknown>) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
        getJob: (id: string) => jobsDb.get(id) ?? null,
        routeService: () => null,
        listServices: () => repos.services,
      };

      // Step 1: Run t1 to completion, stop at t2
      const r1 = new SpecJobRunner({ repos, triggers, worktree: mgr, cmd, codex: makeCodex(true), ports: sharedPorts });
      const started = await r1.start({ title: 'R4-16 恢复保护' });
      const partialFail = await r1.onSpecApproved(started.job_id, extractPinnedApproveArgs(started.card));
      assert.equal(partialFail.status, 'report');
      const originalWt = partialFail.worktreePath!;
      assert.ok(existsSync(originalWt));

      // Verify `ticketCompletionKey` changes when description changes (R4-17)
      const origT1 = extractPinnedApproveArgs(started.card).pinnedTickets[0]!;
      assert.notEqual(
        ticketCompletionKey(origT1),
        ticketCompletionKey({ ...origT1, description: 'modified description' }),
      );

      // Step 2 (R4-16a): Manually `rm -rf` the worktree directory WITHOUT calling `git worktree remove`!
      // Git retains a stale registration under `.git/worktrees/...`!
      rmSync(originalWt, { recursive: true, force: true });
      assert.equal(existsSync(originalWt), false);
      const r2 = new SpecJobRunner({ repos, triggers, worktree: mgr, cmd, codex: makeCodex(true), ports: sharedPorts });
      redTicketsRun = [];
      const afterRmRes = await r2.onSpecApproved(started.job_id, { resumeImplementing: true });
      assert.equal(afterRmRes.status, 'report'); // still stops on failT2=true
      assert.deepEqual(redTicketsRun, ['t2'], 'R4-16a: must prune stale registration, recreate at savedHeadSha, and skip t1');
      assert.equal(existsSync(originalWt), true, 'recreated worktree must exist at original path');

      // Step 3 (R4-16b + R4-05): Developer switches retained worktree to `dev-wip` with uncommitted changes!
      execFileSync('git', ['checkout', '-b', 'dev-wip'], { cwd: originalWt, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
      writeFileSync(join(originalWt, 'wip-notes.txt'), 'DO NOT WIPE MY DEV WIP\n', 'utf8');

      injectLiveDirtyAfterT2 = true;
      redTicketsRun = [];
      const r3 = new SpecJobRunner({ repos, triggers, worktree: liveDirtyWorktree, cmd, codex: makeCodex(false), ports: sharedPorts });
      const finalRes = await r3.onSpecApproved(started.job_id, { resumeImplementing: true });
      assert.equal(finalRes.ok, true, `expected pr_ready, got ${finalRes.status}: ${finalRes.error}`);
      assert.deepEqual(redTicketsRun, ['t2'], 't1 remains skipped when restored cleanly to new worktree');

      // Developer's `dev-wip` branch & uncommitted file in originalWt MUST be 100% untouched!
      assert.equal(await mgr.currentBranch(originalWt), 'dev-wip', 'R4-16b: developer branch must NOT be switched or reset');
      assert.equal(readFileSync(join(originalWt, 'wip-notes.txt'), 'utf8'), 'DO NOT WIPE MY DEV WIP\n', 'R4-16b: developer uncommitted file must NOT be wiped');
      assert.notEqual(finalRes.worktreePath, originalWt, 'R4-16b: must restore savedHeadSha in a distinct worktree path');

      // R4-05: Deliverable carries `reviewed_tree_sha` matching `head_sha^{tree}` AND diff does NOT contain `LEAKED_IF_LIVE_DIFF`!
      const deliv = finalRes.deliverables![0]!;
      assert.ok(deliv.reviewed_tree_sha, 'R4-05: deliverable must include reviewed_tree_sha');
      assert.equal(await mgr.headSha(deliv.worktree_path, `${deliv.head_sha}^{tree}`), deliv.reviewed_tree_sha);
      assert.equal(deliv.diff.includes('LEAKED_IF_LIVE_DIFF'), false, 'R4-05: S5 diff must render from immutable diffTrees, NOT live checkout');
      assert.equal(deliv.diff.includes('r416_1.test.mjs') && deliv.diff.includes('r416_2.test.mjs'), true);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 25. Round 4 R4-10 & R4-22: Multi-page boundary-timestamp scan, invalid pagination cursor preservation, non-ID-tie freshness, paginated bookmarks & older starred message ───

test('Round 4 R4-10/R4-22: FeishuSensor scans across pages for boundary timestamp ties, preserves cursor on invalid pagination, avoids ID tiebreak in hasHumanReply, and paginates bookmarks without create_time suppression', async () => {
  const triggers = makeBaseTriggers();

  // 25a. R4-10: Two-page boundary-timestamp probe + invalid pagination cursor preservation
  const tsOld = 1764210000900;
  const tsBoundary = 1764210001000;
  const tsNew = 1764210002000;
  const cursors = new Map<string, string>([
    ['feishu:chat:oc_2p', JSON.stringify({ ts: tsBoundary, msg_id: 'om_known', last_ts_ids: ['om_known'] })],
    ['feishu:chat:oc_badtok', JSON.stringify({ ts: tsBoundary, msg_id: 'om_k2', last_ts_ids: ['om_k2'] })],
  ]);
  const receivedIds: string[] = [];
  const pagesRequested: string[] = [];

  const sensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: {
      async run(_c, args) {
        if (args.includes('+chat-list')) {
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                items: [
                  { chat_id: 'oc_2p', chat_mode: 'p2p', last_message_time: String(tsNew) },
                  { chat_id: 'oc_badtok', chat_mode: 'p2p', last_message_time: String(tsNew) },
                ],
                has_more: false,
              },
            }),
            stderr: '',
          };
        }
        const chatId = args[args.indexOf('--chat-id') + 1]!;
        const ptIdx = args.indexOf('--page-token');
        const pt = ptIdx >= 0 ? args[ptIdx + 1] : '';
        pagesRequested.push(`${chatId}:${pt || 'p1'}`);

        if (chatId === 'oc_2p') {
          if (!pt) {
            // Page 1: newer msg @tsNew + known boundary ID @tsBoundary -> MUST NOT stop early!
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  items: [
                    { message_id: 'om_new_2000', chat_id: 'oc_2p', sender: { id: 'ou_u', sender_type: 'user', name: 'U' }, body: { content: JSON.stringify({ text: '新消息？' }) }, create_time: String(tsNew) },
                    { message_id: 'om_known', chat_id: 'oc_2p', sender: { id: 'ou_u', sender_type: 'user', name: 'U' }, body: { content: JSON.stringify({ text: '已知边界' }) }, create_time: String(tsBoundary) },
                  ],
                  has_more: true,
                  page_token: 'tok_page_2',
                },
              }),
              stderr: '',
            };
          }
          // Page 2: unseen same-timestamp message @tsBoundary + strictly older @tsOld
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                items: [
                  { message_id: 'om_unseen_1000', chat_id: 'oc_2p', sender: { id: 'ou_u', sender_type: 'user', name: 'U' }, body: { content: JSON.stringify({ text: '同毫秒漏网消息？' }) }, create_time: String(tsBoundary) },
                  { message_id: 'om_old_900', chat_id: 'oc_2p', sender: { id: 'ou_u', sender_type: 'user', name: 'U' }, body: { content: JSON.stringify({ text: '旧消息' }) }, create_time: String(tsOld) },
                ],
                has_more: false,
              },
            }),
            stderr: '',
          };
        }

        // oc_badtok: `has_more: true` with MISSING `page_token` -> invalid pagination MUST preserve cursor!
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              items: [
                { message_id: 'om_bt_1', chat_id: 'oc_badtok', sender: { id: 'ou_u', sender_type: 'user', name: 'U' }, body: { content: JSON.stringify({ text: '截断页？' }) }, create_time: String(tsNew) },
              ],
              has_more: true,
              page_token: '',
            },
          }),
          stderr: '',
        };
      },
    },
    ports: {
      getCursor: (k) => cursors.get(k) ?? null,
      setCursor: (k, v) => { cursors.set(k, v); },
      getWaitByChat: () => null,
      onSelfReply: () => {},
      onWaitReply: () => {},
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: (m) => { receivedIds.push(m.message_id); },
    },
  });

  await sensor.pollChats();
  assert.ok(pagesRequested.includes('oc_2p:tok_page_2'), 'R4-10: must continue past known boundary ID to fetch page 2');
  assert.ok(receivedIds.includes('om_new_2000'));
  assert.ok(receivedIds.includes('om_unseen_1000'), 'R4-10: unseen same-timestamp message on page 2 MUST be delivered');
  assert.equal(receivedIds.includes('om_old_900'), false);
  assert.equal(JSON.parse(cursors.get('feishu:chat:oc_badtok')!).ts, tsBoundary, 'R4-10: invalid has_more without page_token must preserve existing cursor');

  // 25b. R4-10: `hasHumanReply` NEVER breaks same-ms ties by opaque message_id!
  const tieSensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: {
      async run(_c, args) {
        const chatId = args[args.indexOf('--chat-id') + 1]!;
        if (chatId === 'oc_tie_ambig') {
          // Both messages have identical create_time and NO distinct timestamp to prove page sort direction -> MUST return unavailable!
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                items: [
                  { message_id: 'om_zzz_anchor', sender: { id: 'ou_other' }, create_time: '5000' },
                  { message_id: 'om_aaa_self', sender: { id: 'ou_me' }, create_time: '5000' },
                ],
              },
            }),
            stderr: '',
          };
        }
        // Page has distinct timestamps proving newest-first order: om_aaa_self appears BEFORE om_zzz_anchor (so self-reply is newer despite smaller ID!)
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              items: [
                { message_id: 'om_newer', sender: { id: 'ou_other' }, create_time: '6000' },
                { message_id: 'om_aaa_self', sender: { id: 'ou_me' }, create_time: '5000' },
                { message_id: 'om_zzz_anchor', sender: { id: 'ou_other' }, create_time: '5000' },
              ],
            },
          }),
          stderr: '',
        };
      },
    },
    ports: {
      getCursor: () => null,
      setCursor: () => {},
      getWaitByChat: () => null,
      onSelfReply: () => {},
      onWaitReply: () => {},
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: () => {},
    },
  });

  const ambigCheck = await tieSensor.hasHumanReply('oc_tie_ambig', 'om_zzz_anchor');
  assert.equal(ambigCheck.status, 'unavailable', 'R4-10: unorderable same-timestamp tie must return unavailable, NOT compare opaque message_ids');
  const orderedCheck = await tieSensor.hasHumanReply('oc_tie_ordered', 'om_zzz_anchor');
  assert.equal(orderedCheck.status, 'stale', 'R4-10: source newest-first order detects later self-reply (stale) even when its ID sorts smaller');

  // 25c. R4-22: Paginated `+flag-list` delivers an OLDER message starred AFTER a newer message was already processed!
  const processedStars = new Set<string>(['star:om_newer_9000']);
  const deliveredStars: string[] = [];
  const starCursors = new Map<string, string>();
  const starSensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: {
      async run(_c, args) {
        if (args.includes('+messages-search')) {
          return { code: 0, stdout: JSON.stringify({ data: { items: [] } }), stderr: '' };
        }
        if (args.includes('+flag-list')) {
          const ptIdx = args.indexOf('--page-token');
          const pt = ptIdx >= 0 ? args[ptIdx + 1] : '';
          if (!pt) {
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  items: [
                    { message_id: 'om_newer_9000', chat_id: 'oc_1', sender: { id: 'ou_a', name: 'A' }, body: { content: JSON.stringify({ text: 'newer msg' }) }, create_time: '9000' },
                  ],
                  has_more: true,
                  page_token: 'flag_p2',
                },
              }),
              stderr: '',
            };
          }
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                items: [
                  { message_id: 'om_older_1000', chat_id: 'oc_1', sender: { id: 'ou_a', name: 'A' }, body: { content: JSON.stringify({ text: 'older msg newly starred!' }) }, create_time: '1000' },
                ],
                has_more: false,
              },
            }),
            stderr: '',
          };
        }
        return { code: 0, stdout: JSON.stringify({ data: { items: [] } }), stderr: '' };
      },
    },
    ports: {
      getCursor: (k) => starCursors.get(k) ?? null,
      setCursor: (k, v) => { starCursors.set(k, v); },
      getWaitByChat: () => null,
      hasProcessedEvent: (id) => processedStars.has(id),
      onSelfReply: () => {},
      onWaitReply: () => {},
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: () => {},
      onStarHandoff: (ev) => {
        processedStars.add(`star:${ev.message_id}`);
        deliveredStars.push(ev.message_id);
      },
    },
  });

  await starSensor.sweepAtMeAndFlags();
  assert.deepEqual(
    deliveredStars,
    ['om_older_1000'],
    'R4-22: must paginate +flag-list and deliver older message newly starred even when newer message was already processed',
  );
});

// ─── 26. Round 4 R4-18, R4-19, R4-23: Unreaped ear timeout keeps handle & fails stop, signal/spawn deaths call onEarExited, concurrent digest cannot overwrite official minutes ───

test('Round 4 R4-18/R4-19/R4-23: MeetingJobRunner keeps unreaped ear handle on timeout, reports unexpected signal/spawn deaths via onEarExited, and serializes digests so official minutes take precedence', async () => {
  const tmp = createTempDir('r4-mtg');
  try {
    const triggers = makeBaseTriggers();
    const store = new InMemoryCardStore();
    const notifier = new FeishuNotifier({
      userOpenId: 'ou_me',
      client: {
        im: {
          v1: {
            message: {
              async create() { return { code: 0, data: { message_id: 'om_m_r4' } }; },
              async patch() { return { code: 0 }; },
            },
          },
        },
      },
    });

    // 26a. R4-18: Unresolved `waitForExit` after SIGKILL reap timeout returns `{ stopped: false, partialCapture: true, timedOut: true, reason: 'ear_reap_timeout' }` AND keeps handle!
    let releaseHungEar!: () => void;
    const hungWait = new Promise<void>((r) => { releaseHungEar = r; });
    const unexpectedExits: Array<{ meetingId: string; code: number | null; signal: NodeJS.Signals | null; err?: string }> = [];

    const runner18 = new MeetingJobRunner({
      triggers,
      meetingsDir: join(tmp, 'meetings-18'),
      notifier,
      cmd: { async run() { return { code: 0, stdout: '{}', stderr: '' }; } },
      codex: {
        async exec<T>(): Promise<CodexExecResult<T>> {
          return {
            ok: true,
            threadId: 'th_m18',
            output: { title: 'Hung', summary: 'ok', decisions: ['d1'], action_items: [], open_questions: [], group_message_draft: 'draft' } as unknown as T,
            rawText: '',
          };
        },
        async resume<T>(): Promise<CodexExecResult<T>> { return { ok: true, threadId: null, output: null, rawText: '' }; },
      },
      ports: {
        upsertCard: (c) => store.upsert(c),
        getCard: (k) => store.get(k),
        onEarExited: (meetingId, code, signal, err) => {
          unexpectedExits.push({ meetingId, code, signal, err: err?.message });
        },
        spawnEar: (args) => {
          if (args.meetingId === 'mtg_hung') {
            return { pid: 1001, waitForExit: hungWait, kill: () => { /* refuses to die! */ } };
          }
          if (args.meetingId === 'mtg_sigkill') {
            setTimeout(() => args.onExit?.(null, 'SIGKILL'), 10);
            return { pid: 1002, waitForExit: new Promise<void>((r) => setTimeout(r, 15)), kill: () => {} };
          }
          if (args.meetingId === 'mtg_spawn_err') {
            setTimeout(() => args.onExit?.(null, null, new Error('ENOENT python3')), 10);
            return { pid: 1003, waitForExit: new Promise<void>((r) => setTimeout(r, 15)), kill: () => {} };
          }
          // Intentional stop test
          let resolveInt!: () => void;
          const p = new Promise<void>((r) => { resolveInt = r; });
          return {
            pid: 1004,
            waitForExit: p,
            kill: () => {
              setTimeout(() => {
                args.onExit?.(null, 'SIGTERM');
                resolveInt();
              }, 5);
            },
          };
        },
      },
    });

    await runner18.preloadMeeting({ id: 'mtg_hung', title: 'Hung', start_time: Date.now() + 60_000 });
    runner18.startEarCapture('mtg_hung');
    const stopRes = await runner18.stopEar('mtg_hung', 20);
    assert.equal(stopRes.stopped, false, 'R4-18: unreaped ear must return stopped=false');
    assert.equal(stopRes.partialCapture, true);
    assert.equal(stopRes.timedOut, true);
    assert.equal(stopRes.reason, 'ear_reap_timeout');
    assert.equal(runner18.isEarRunning('mtg_hung'), true, 'R4-18: handle must stay registered until actual exit');

    // Digest while ear is unconfirmed MUST fail retryably (NOT read incomplete transcript as final)!
    const blockedDigest = await runner18.generatePostMeetingDigest('mtg_hung');
    assert.equal(blockedDigest.ok, false);
    assert.equal(blockedDigest.digestSuccess, false);
    assert.equal(blockedDigest.partialCapture, true);

    // Once hung ear actually exits, retryable digest succeeds!
    releaseHungEar();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(runner18.isEarRunning('mtg_hung'), false);
    const retryDigest = await runner18.generatePostMeetingDigest('mtg_hung');
    assert.equal(retryDigest.ok, true);
    assert.equal(retryDigest.digestSuccess, true);

    // 26b. R4-19: Unexpected signal death (`code=null, signal=SIGKILL`) AND spawn error BOTH invoke `onEarExited`; intentional stop does NOT!
    await runner18.preloadMeeting({ id: 'mtg_sigkill', title: 'SigKill', start_time: Date.now() + 60_000 });
    await runner18.preloadMeeting({ id: 'mtg_spawn_err', title: 'SpawnErr', start_time: Date.now() + 60_000 });
    await runner18.preloadMeeting({ id: 'mtg_intentional', title: 'Intentional', start_time: Date.now() + 60_000 });
    runner18.startEarCapture('mtg_sigkill');
    runner18.startEarCapture('mtg_spawn_err');
    runner18.startEarCapture('mtg_intentional');
    await runner18.stopEar('mtg_intentional', 200);
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(unexpectedExits.some((e) => e.meetingId === 'mtg_sigkill' && e.signal === 'SIGKILL'), 'R4-19: signal death must invoke onEarExited');
    assert.ok(unexpectedExits.some((e) => e.meetingId === 'mtg_spawn_err' && e.err?.includes('ENOENT')), 'R4-19: spawn error must invoke onEarExited');
    assert.equal(unexpectedExits.some((e) => e.meetingId === 'mtg_intentional'), false, 'R4-19: intentional stopEar must NOT report unexpected exit');

    // 26c. R4-23: Concurrent local-transcript digest finishing AFTER `reconcileWithMinutes` MUST NOT overwrite official-minutes card!
    const store23 = new InMemoryCardStore();
    let releaseLocalCodex!: () => void;
    const localCodexGate = new Promise<void>((r) => { releaseLocalCodex = r; });
    const runner23 = new MeetingJobRunner({
      triggers,
      meetingsDir: join(tmp, 'meetings-23'),
      notifier,
      cmd: {
        async run(_c, args) {
          if (args[0] === 'vc') {
            return {
              code: 0,
              stdout: JSON.stringify({ data: { content: '官方飞书妙记完整纪要内容：确定周四上线并完成压测验收。' } }),
              stderr: '',
            };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      },
      codex: {
        async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
          const isOfficial = opts.prompt.includes('Official Feishu Minutes');
          if (!isOfficial) {
            await localCodexGate;
          }
          const out: MeetingDigestOutput = {
            title: '并发纪要评审',
            summary: isOfficial ? '官方妙记定稿' : '本地转写初版',
            decisions: [isOfficial ? '官方决策' : '本地决策'],
            action_items: [],
            open_questions: [],
            group_message_draft: isOfficial ? '官方群纪要' : '本地群纪要',
          };
          return { ok: true, threadId: 'th_23', output: out as unknown as T, rawText: '' };
        },
        async resume<T>(): Promise<CodexExecResult<T>> { return { ok: true, threadId: null, output: null, rawText: '' }; },
      },
      ports: {
        upsertCard: (c) => store23.upsert(c),
        getCard: (k) => store23.get(k),
      },
    });

    await runner23.preloadMeeting({ id: 'mtg_race', title: '并发纪要评审', start_time: Date.now() + 60_000 });
    await runner23.preloadMeeting({ id: 'mtg_race_sim', title: '同实例并发竞态', start_time: Date.now() + 60_000 });

    // Ordering 1: Simultaneous concurrent race on the SAME runner instance — local starts first (blocked on gate),
    // minutes arrives while local is in flight -> serialized lock ensures minutes runs AFTER local and wins!
    const simLocalPromise = runner23.generatePostMeetingDigest('mtg_race_sim');
    const simMinutesPromise = runner23.reconcileWithMinutes('mtg_race_sim', 'min_official_sim');
    setTimeout(() => releaseLocalCodex(), 20);
    await Promise.all([simLocalPromise, simMinutesPromise]);
    assert.equal(store23.get('meeting:mtg_race_sim')?.detail.reconciled_from_minutes, true, 'R4-23: concurrent race must end with official minutes');
    assert.match(store23.get('meeting:mtg_race_sim')?.lines[0] ?? '', /官方妙记定稿/);

    // Ordering 2: Official minutes finishes FIRST, then a late local-transcript digest runs (even on a restarted runner sharing store23!)
    const minutesFirst = await runner23.reconcileWithMinutes('mtg_race', 'min_official_23');
    assert.equal(minutesFirst.upgraded, true);
    assert.equal(store23.get('meeting:mtg_race')?.detail.reconciled_from_minutes, true);
    assert.match(store23.get('meeting:mtg_race')?.lines[0] ?? '', /官方妙记定稿/);

    const runner23Restarted = new MeetingJobRunner({
      triggers,
      meetingsDir: join(tmp, 'meetings-23'),
      notifier,
      cmd: { async run() { return { code: 0, stdout: '{}', stderr: '' }; } },
      codex: {
        async exec<T>(): Promise<CodexExecResult<T>> {
          return {
            ok: true,
            threadId: 'th_late',
            output: { title: '并发纪要评审', summary: '迟到本地初版', decisions: ['旧决策'], action_items: [], open_questions: [], group_message_draft: '旧草稿' } as unknown as T,
            rawText: '',
          };
        },
        async resume<T>(): Promise<CodexExecResult<T>> { return { ok: true, threadId: null, output: null, rawText: '' }; },
      },
      ports: {
        upsertCard: (c) => store23.upsert(c),
        getCard: (k) => store23.get(k),
      },
    });
    const lateLocal = await runner23Restarted.generatePostMeetingDigest('mtg_race');
    assert.equal(lateLocal.ok, true);
    assert.equal(store23.get('meeting:mtg_race')?.detail.reconciled_from_minutes, true, 'R4-23: late local digest MUST NOT overwrite official minutes card');
    assert.match(store23.get('meeting:mtg_race')?.lines[0] ?? '', /官方妙记定稿/, 'R4-23: official minutes summary must remain intact');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 27. Round 5 R4-02: Real Node TAP probes rejecting suite summaries, skipped-only suites, and plain file-level Errors ───

test('Round 5 R4-02: real Node TAP output rejects suite summaries, skipped-only suites, and file-level Errors while accepting exact leaf tests', async () => {
  const tmp = createTempDir('r5-tap');
  try {
    const cmd = createHermeticCommandRunner();

    // Probe 1: `checkout` suite (`type: 'suite'`) with a failing child -> REJECTED for focused target `checkout`, ACCEPTED for `child fails`!
    const suiteFailFile = join(tmp, 'suite-fail.test.mjs');
    writeFileSync(
      suiteFailFile,
      [
        'import { describe, it } from "node:test";',
        'import assert from "node:assert/strict";',
        'describe("checkout", () => {',
        '  it("child fails", () => { assert.equal(1, 2); });',
        '});',
      ].join('\n'),
      'utf8',
    );
    const suiteFailRun = await executeParameterizedCommand(
      cmd,
      'node --test --test-reporter=tap {{file}}',
      { file: suiteFailFile },
      tmp,
    );
    assert.notEqual(suiteFailRun.code, 0);
    assert.equal(
      validateRedTestFailure(suiteFailRun, 'checkout').ok,
      false,
      'R4-02: suite summary `checkout` (type: suite) MUST NOT satisfy focused red for `checkout`',
    );
    assert.equal(
      validateRedTestFailure(suiteFailRun, 'child fails').ok,
      true,
      'R4-02: exact failing leaf test `child fails` MUST be accepted',
    );

    // Probe 2: `checkout` suite whose ONLY child is `# SKIP` while an unrelated test passes -> REJECTED as focused green for `checkout`!
    const suiteSkipFile = join(tmp, 'suite-skip.test.mjs');
    writeFileSync(
      suiteSkipFile,
      [
        'import { describe, it, test } from "node:test";',
        'import assert from "node:assert/strict";',
        'describe("checkout", () => {',
        '  it.skip("child skipped", () => { assert.equal(1, 2); });',
        '});',
        'test("unrelated passes", () => { assert.equal(1, 1); });',
      ].join('\n'),
      'utf8',
    );
    const suiteSkipRun = await executeParameterizedCommand(
      cmd,
      'node --test --test-reporter=tap {{file}}',
      { file: suiteSkipFile },
      tmp,
    );
    assert.equal(suiteSkipRun.code, 0);
    assert.equal(
      validateGreenTestExecution(suiteSkipRun, 'checkout', { mode: 'focused' }).ok,
      false,
      'R4-02: suite `checkout` whose only child was skipped MUST NOT pass focused green for `checkout`',
    );
    assert.equal(
      validateGreenTestExecution(suiteSkipRun, 'unrelated passes', { mode: 'focused' }).ok,
      true,
    );

    // Probe 3: Top-level plain `Error: kaboom` (NOT SyntaxError/TypeError) failing a test file -> REJECTED as focused red!
    const fileErrorFile = join(tmp, 'kaboom.test.mjs');
    writeFileSync(fileErrorFile, 'throw new Error("kaboom");\n', 'utf8');
    const fileErrorRun = await executeParameterizedCommand(
      cmd,
      'node --test --test-reporter=tap {{file}}',
      { file: fileErrorFile },
      tmp,
    );
    assert.notEqual(fileErrorRun.code, 0);
    assert.equal(
      validateRedTestFailure(fileErrorRun, 'kaboom.test.mjs').ok,
      false,
      'R4-02: file-level top-level Error: kaboom MUST be rejected as focused red',
    );
    assert.equal(
      validateRedTestFailure(fileErrorRun, fileErrorFile).ok,
      false,
      'R4-02: file-level failure matching full path MUST be rejected as focused red',
    );

    // Probe 4: Exact leaf test fail then pass -> ACCEPTED!
    const leafFile = join(tmp, 'leaf.test.mjs');
    writeFileSync(
      leafFile,
      'import test from "node:test"; import assert from "node:assert/strict"; test("checkout leaf", () => { assert.equal(1, 2); });\n',
      'utf8',
    );
    const leafRed = await executeParameterizedCommand(
      cmd,
      'node --test --test-reporter=tap {{file}}',
      { file: leafFile },
      tmp,
    );
    assert.equal(validateRedTestFailure(leafRed, 'checkout leaf').ok, true);
    writeFileSync(
      leafFile,
      'import test from "node:test"; import assert from "node:assert/strict"; test("checkout leaf", () => { assert.equal(1, 1); });\n',
      'utf8',
    );
    const leafGreen = await executeParameterizedCommand(
      cmd,
      'node --test --test-reporter=tap {{file}}',
      { file: leafFile },
      tmp,
    );
    assert.equal(validateGreenTestExecution(leafGreen, 'checkout leaf', { mode: 'focused' }).ok, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 28. Round 5 R4-03, R4-05, R4-08, R4-14: S2 bind episode_gen, full-test tree mutation re-gate, pushRefspec timedOut, missing S3 checkout strict restore ───

test('Round 5 R4-03/R4-05/R4-08/R4-14: S2 bind pins episode_gen, full-test mutation blocks untested commit, pushRefspec preserves timedOut, and missing S3 checkout restores savedHeadSha', async () => {
  const tmp = createTempDir('r5-fix');
  try {
    const cmd = createHermeticCommandRunner();
    const mgr = new GitWorktreeManager(cmd);
    const repoDir = createTempGitRepo(tmp, {
      'src/sku.mjs': 'export function formatSku(item) { return item.sku.trim(); }\n',
      'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
    });
    const wtRoot = join(tmp, 'worktrees');
    const triggers = makeBaseTriggers();

    // 28a. R4-08: GitWorktreeManager.pushRefspec preserves `timedOut: true` & `pushAttempted: true` on timeout!
    const timeoutMgr = new GitWorktreeManager({
      async run(): Promise<CommandResult> {
        return { code: 124, stdout: '', stderr: 'timed out', timedOut: true };
      },
    });
    let caughtPushErr: (Error & { timedOut?: boolean; pushAttempted?: boolean }) | null = null;
    try {
      await timeoutMgr.pushRefspec(repoDir, 'a'.repeat(40), 'spy/fix');
    } catch (e) {
      caughtPushErr = e as Error & { timedOut?: boolean; pushAttempted?: boolean };
    }
    assert.ok(caughtPushErr, 'pushRefspec must throw on timeout');
    assert.equal(caughtPushErr!.timedOut, true, 'R4-08: pushRefspec error must preserve timedOut=true');
    assert.equal(caughtPushErr!.pushAttempted, true, 'R4-08: pushRefspec error must set pushAttempted=true');

    // 28b. R4-03: S2 SOC unmatched_repo bind card persists `episode_gen` in `resume_after_bind.payload`!
    {
      const store = new InMemoryCardStore();
      const baseRepos = makeReposConfig(repoDir, wtRoot);
      const runner = new FixJobRunner({
        repos: baseRepos,
        triggers,
        worktree: mgr,
        cmd,
        codex: { async exec() { throw new Error('unused'); }, async resume() { throw new Error('unused'); } },
        ports: { upsertCard: (c) => store.upsert(c), routeService: () => null, listServices: () => baseRepos.services },
      });
      const res = await runner.runSocAlert(
        {
          chat_id: 'oc_soc',
          message_id: 'om_r5_03',
          rule_id: 'RC_UNMATCHED',
          service: 'ghost',
          error: 'err',
          recovered: false,
          is_p0: true,
          rate_per_min: 50,
          raw_text: 'P0',
          received_at: Date.now(),
        },
        { fp: 'fp_r5_03', jobId: 'job_r5_03', episodeGen: 7 },
      );
      assert.equal(res.status, 'unmatched_repo');
      assert.equal(res.card?.detail.resume_after_bind?.payload.episode_gen, 7, 'R4-03: bind payload must persist episode_gen');
    }

    const baseDiag: DiagnoseOutput = {
      reproducible: true,
      summary: 'null sku',
      root_cause: 'missing guard',
      hypotheses: ['null'],
      evidence: ['src/sku.mjs:1'],
      seam: 'formatSku',
      test_plan: 'assert formatSku({sku:null})===""',
      recommended_mitigation: 'none',
      suspect_commit: '',
      minimal_ask: '',
      ambiguity_kind: 'none',
      ambiguity_question: '',
      design_options: [],
    };
    const meegoPush: ParsedMeegoPush = {
      chat_id: 'oc_m',
      message_id: 'om_r5_05',
      url: 'https://meego.feishu.cn/proj/issue/detail/505',
      item_type: 'issue',
      item_id: '505',
      raw_text: 'full test mutation test',
      received_at: Date.now(),
    };

    // 28c. R4-05: Full test command mutates production file BEFORE exiting 0!
    // (1) Non-idempotent mutation -> runner MUST NOT review or commit untested tree B!
    {
      const mutRepos = makeReposConfig(repoDir, wtRoot);
      mutRepos.services[0]!.test_cmd =
        `node -e 'const fs=require("node:fs"); fs.appendFileSync("src/sku.mjs", "// mutated-" + Date.now() + Math.random() + "\\n"); const r = require("node:child_process").spawnSync("node", ["--test", "test/base.test.mjs"], { stdio: "inherit" }); process.exit(r.status ?? 1);'`;
      const store = new InMemoryCardStore();
      let reviewCalled = false;
      const runner = new FixJobRunner({
        repos: mutRepos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              return { ok: true, threadId: 'th_m5', output: baseDiag as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('red.json')) {
              writeFileSync(
                join(opts.cwd, 'test/mut.test.mjs'),
                'import test from "node:test"; import assert from "node:assert/strict"; import { formatSku } from "../src/sku.mjs"; test("mut sku", () => assert.equal(formatSku({ sku: null }), ""));\n',
                'utf8',
              );
              return { ok: true, threadId: 'th_m5', output: { test_files: ['test/mut.test.mjs'], focused_test_vars: { pkg: '', file: 'test/mut.test.mjs', test_name: 'mut sku' }, expected_failure_reason: 'err' } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('review.json')) {
              reviewCalled = true;
              return { ok: true, threadId: null, output: { axis: 'standards', approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
            }
            throw new Error(`unexpected ${opts.outputSchemaPath}`);
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            writeFileSync(join(opts.cwd, 'src/sku.mjs'), 'export function formatSku(i) { return (i?.sku ?? "").trim(); }\n', 'utf8');
            return { ok: true, threadId: opts.threadId, output: { summary: 'fix', edited_files: ['src/sku.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T, rawText: '' };
          },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => mutRepos.services[0]!,
          listServices: () => mutRepos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '505', title: 'full mut', module: '下单页', assignee: 'user_me' }),
        },
      });
      const res = await runner.runMeegoBug(meegoPush);
      assert.equal(res.status, 'report', 'R4-05: non-idempotent full-test mutation must fail to Report, never commit untested tree');
      assert.equal(reviewCalled, false, 'R4-05: must NOT review untested mutated tree');
      assert.match(res.failureReason ?? '', /全量测试改写代码树/);
    }

    // 28d. R4-14: Missing S3 checkout after base branch advances -> restores strictly at `savedHeadSha` (NEVER newer base HEAD!),
    // AND when `savedHeadSha` is missing/unrecoverable -> returns `{ status: 'report', error: 'saved_checkout_restore_failed' }` BEFORE Codex!
    {
      const baseRepos = makeReposConfig(repoDir, wtRoot);
      const jobsDb = new Map<string, JobRecord>();
      const store = new InMemoryCardStore();

      const savedWt = join(wtRoot, 'job_r5_14');
      await mgr.create(repoDir, savedWt, 'main', 'spy/meego-514');
      const savedHeadSha = await mgr.headSha(savedWt, 'HEAD');
      // Cleanly remove the S3 checkout directory
      await mgr.remove(repoDir, savedWt);
      assert.equal(existsSync(savedWt), false);

      // Advance `main` to a NEW commit after the question was asked!
      writeFileSync(join(repoDir, 'later-main.txt'), 'main moved ahead!\n', 'utf8');
      execFileSync('git', ['add', 'later-main.txt'], { cwd: repoDir, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'main moved ahead'], { cwd: repoDir, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
      const newerMainSha = await mgr.headSha(repoDir, 'main');
      assert.notEqual(newerMainSha, savedHeadSha);

      // Case 1: Missing `savedHeadSha` -> fails cleanly BEFORE Codex!
      jobsDb.set('job_r5_14_bad', {
        id: 'job_r5_14_bad',
        scenario: 's3_meego',
        fp: 'meego:514',
        thread_key: 'meego:514',
        service: 'checkout-web',
        worktree: join(wtRoot, 'job_r5_14_bad'),
        state: 'waiting_reply',
        round: 0,
        codex_thread: 'th_prev',
        heartbeat_at: Date.now(),
        result: { branch: 'spy/meego-514-bad', repo_root: canonicalRepoPath(repoDir) },
        created_at: Date.now(),
      });

      let badCodexCalls = 0;
      const badRunner = new FixJobRunner({
        repos: baseRepos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec() { badCodexCalls++; throw new Error('must not invoke codex'); },
          async resume() { throw new Error('unused'); },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          getJob: (id) => jobsDb.get(id) ?? null,
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          routeService: () => baseRepos.services[0]!,
          listServices: () => baseRepos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '514', title: 'missing sha', module: '下单页', assignee: 'user_me' }),
        },
      });
      const push514: ParsedMeegoPush = { ...meegoPush, item_id: '514', url: 'https://meego.feishu.cn/proj/issue/detail/514' };
      const badRes = await badRunner.runMeegoBug(push514, { jobId: 'job_r5_14_bad', resumeAnswer: 'answer' });
      assert.equal(badRes.status, 'report');
      assert.equal(badRes.error, 'saved_checkout_restore_failed');
      assert.equal(badCodexCalls, 0, 'R4-14: unrecoverable missing checkout must fail BEFORE invoking Codex');

      // Case 2: Valid `savedHeadSha` & `savedBranch` -> restores strictly at `savedHeadSha` (NOT `newerMainSha`!)
      jobsDb.set('job_r5_14', {
        id: 'job_r5_14',
        scenario: 's3_meego',
        fp: 'meego:514',
        thread_key: 'meego:514',
        service: 'checkout-web',
        worktree: savedWt,
        state: 'waiting_reply',
        round: 0,
        codex_thread: 'th_prev',
        heartbeat_at: Date.now(),
        result: { branch: 'spy/meego-514', base_sha: savedHeadSha, head_sha: savedHeadSha, repo_root: canonicalRepoPath(repoDir) },
        created_at: Date.now(),
      });
      let observedBaselineInDiagnose = '';
      let sawLaterMainFileInDiagnose = true;
      const restoreRunner = new FixJobRunner({
        repos: baseRepos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              observedBaselineInDiagnose = await mgr.headSha(opts.cwd, 'HEAD');
              sawLaterMainFileInDiagnose = existsSync(join(opts.cwd, 'later-main.txt'));
              return { ok: true, threadId: 'th_prev', output: { ...baseDiag, reproducible: false } as unknown as T, rawText: '' };
            }
            throw new Error(`unexpected ${opts.outputSchemaPath}`);
          },
          async resume() { throw new Error('unused'); },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          getJob: (id) => jobsDb.get(id) ?? null,
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          routeService: () => baseRepos.services[0]!,
          listServices: () => baseRepos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '514', title: 'restore exact sha', module: '下单页', assignee: 'user_me' }),
        },
      });
      const restoredRes = await restoreRunner.runMeegoBug(push514, { jobId: 'job_r5_14', resumeAnswer: 'answer' });
      assert.equal(restoredRes.status, 'report');
      assert.equal(observedBaselineInDiagnose, savedHeadSha, 'R4-14: missing S3 checkout MUST restore exact savedHeadSha, NOT newer main HEAD');
      assert.equal(sawLaterMainFileInDiagnose, false, 'R4-14: newer main file must NOT leak into restored S3 baseline');
      assert.equal(jobsDb.get('job_r5_14')?.result?.head_sha, savedHeadSha, 'R4-14: saved head_sha must NOT be overwritten');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 29. Round 5 R4-01, R4-16, R4-17: Legacy bind A vs session B rejection, relocation skips existing -r1 ref without force, legacy completedTicketIds backfill & pruned removed-repo PR ───

test('Round 5 R4-01/R4-16/R4-17: S5 rejects legacy bind mismatch (A vs B), skips existing -r1 branch without force, backfills legacy completedTicketIds, and omits removed repos from PR delivery', async () => {
  const tmp = createTempDir('r5-spec');
  try {
    const cmd = createHermeticCommandRunner();
    const mgr = new GitWorktreeManager(cmd);
    const repoA = createTempGitRepo(
      tmp,
      {
        'src/a.mjs': 'export function calcA(x) { return x; }\n',
        'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
      },
      'repo-a-r5',
    );
    const repoB = createTempGitRepo(
      tmp,
      {
        'src/b.mjs': 'export function calcB(x) { return x; }\n',
        'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
      },
      'repo-b-r5',
    );
    const wtRoot = join(tmp, 'worktrees');
    const serviceB: ServiceConfig = {
      id: 'billing-api',
      repo: repoB,
      match: { keywords: ['billing'] },
      test_cmd: 'node --test test/*.test.mjs',
      focused_test_cmd: 'node --test {{file}}',
      lint_cmd: 'node -e "process.exit(0)"',
    };
    const repos = makeReposConfig(repoA, wtRoot, [serviceB]);
    const triggers = makeBaseTriggers();

    // 29a. R4-01: Codex's exact probe — bind naming unresolved ticket `A` paired with legacy session containing ONLY `B` and NO pins
    // MUST NOT approve or implement `B`! Surfaces a fresh Spec approval card (`bind_plan_unrecoverable`)!
    {
      const store = new InMemoryCardStore();
      const jobsDb = new Map<string, JobRecord>();
      let tddInvoked = false;
      const legacySession = {
        jobId: 'job_r5_legacy_bind',
        threadKey: 'spec:job_r5_legacy_bind',
        stage: 'spec_review' as const,
        title: 'Legacy Bind Probe',
        description: '',
        factsContext: '',
        round: 1,
        codexThread: 'th_leg',
        lastQuestions: [],
        spec: {
          title: 'Legacy Bind Probe',
          summary: 'Spec B',
          spec_markdown: '# Spec B',
          seams: ['calcA'],
          tickets: [{ id: 'B', title: 'Ticket B', description: 'implement B', seam: 'calcA', service_id: 'unknown-B' }],
          needs_team_dispatch: false,
          dispatch_reason: '',
        },
        // NO pinnedTickets!
      };
      jobsDb.set('job_r5_legacy_bind', {
        id: 'job_r5_legacy_bind',
        scenario: 's5_spec',
        fp: null,
        thread_key: 'spec:job_r5_legacy_bind',
        service: null,
        worktree: null,
        state: 'awaiting_decision',
        round: 1,
        codex_thread: 'th_leg',
        heartbeat_at: Date.now(),
        result: { spec_session: legacySession },
        created_at: Date.now(),
      });

      const runner = new SpecJobRunner({
        repos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec() { tddInvoked = true; throw new Error('MUST NOT implement B'); },
          async resume() { tddInvoked = true; throw new Error('MUST NOT implement B'); },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          getJob: (id) => jobsDb.get(id) ?? null,
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          routeService: () => null,
          listServices: () => repos.services,
        },
      });

      const bindRes = await runner.onRepoBound(
        {
          job_id: 'job_r5_legacy_bind',
          scenario: 's5_spec',
          payload: {
            spec_job_id: 'job_r5_legacy_bind',
            unresolved_ticket_id: 'A',
            spec_markdown: '# Spec A',
          },
        },
        'checkout-web',
      );
      assert.equal(bindRes.ok, false);
      assert.equal(bindRes.error, 'bind_plan_unrecoverable', 'R4-01: legacy bind naming A with session B must require fresh approval');
      assert.equal(tddInvoked, false, 'R4-01: MUST NOT authorize/implement ticket B');
      assert.equal(bindRes.card.buttons[0]?.id, 'approve_spec', 'R4-01: must surface a fresh Spec approval card');
    }

    // 29b. R4-16: Relocation when an UN-CHECKED-OUT `-r1` branch ALREADY exists!
    // `-r1` MUST remain untouched at its original commit AND relocation MUST pick `-r2`!
    {
      const store = new InMemoryCardStore();
      const jobsDb = new Map<string, JobRecord>();
      let redTicketsRun: string[] = [];

      const makeCodex = (failT2: boolean): CodexRunnerPort => ({
        async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
          if (opts.outputSchemaPath?.endsWith('grill-round.json')) {
            return { ok: true, threadId: 'th_r516', output: { done: true, summary: 'ok', questions: [] } as unknown as T, rawText: '' };
          }
          if (opts.outputSchemaPath?.endsWith('red.json')) {
            if (opts.prompt.includes('Current Ticket (t1)')) {
              redTicketsRun.push('t1');
              writeFileSync(join(opts.cwd, 'test/r516_1.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { calcA } from "../src/a.mjs"; test("r516 t1", () => assert.equal(calcA(3), 6));\n', 'utf8');
              return { ok: true, threadId: 'th_1', output: { test_files: ['test/r516_1.test.mjs'], focused_test_vars: { pkg: '', file: 'test/r516_1.test.mjs', test_name: 'r516 t1' }, expected_failure_reason: 'err' } as unknown as T, rawText: '' };
            }
            redTicketsRun.push('t2');
            if (failT2) {
              return { ok: false, threadId: 'th_2', output: null, rawText: '', error: 'pause at t2' };
            }
            writeFileSync(join(opts.cwd, 'test/r516_2.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { calcA } from "../src/a.mjs"; test("r516 t2", () => assert.equal(calcA(-2), 0));\n', 'utf8');
            return { ok: true, threadId: 'th_2', output: { test_files: ['test/r516_2.test.mjs'], focused_test_vars: { pkg: '', file: 'test/r516_2.test.mjs', test_name: 'r516 t2' }, expected_failure_reason: 'err' } as unknown as T, rawText: '' };
          }
          if (opts.outputSchemaPath?.endsWith('review.json')) {
            const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
            return { ok: true, threadId: null, output: { axis, approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
          }
          if (opts.outputSchemaPath?.endsWith('pr.json')) {
            return { ok: true, threadId: null, output: { title: 'feat: r516', summary: 'ok', body: 'body', meego_comment: '' } as unknown as T, rawText: '' };
          }
          throw new Error(`unexpected ${opts.outputSchemaPath}`);
        },
        async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
          if (opts.outputSchemaPath?.endsWith('spec.json')) {
            return {
              ok: true,
              threadId: opts.threadId,
              output: {
                title: 'R5-16 分支保护与 R5-17 升级',
                summary: '规格',
                spec_markdown: '# R5 Spec',
                seams: ['calcA'],
                tickets: [
                  { id: 't1', title: '票1', description: 'calcA*2', seam: 'calcA', service_id: 'checkout-web' },
                  { id: 't2', title: '票2', description: 'calcA<0=>0', seam: 'calcA', service_id: 'checkout-web' },
                ],
                needs_team_dispatch: false,
                dispatch_reason: '',
              } as unknown as T,
              rawText: '',
            };
          }
          if (redTicketsRun[redTicketsRun.length - 1] === 't1') {
            writeFileSync(join(opts.cwd, 'src/a.mjs'), 'export function calcA(x) { return x * 2; }\n', 'utf8');
          } else {
            writeFileSync(join(opts.cwd, 'src/a.mjs'), 'export function calcA(x) { return x < 0 ? 0 : x * 2; }\n', 'utf8');
          }
          return { ok: true, threadId: opts.threadId, output: { summary: 'ok', edited_files: ['src/a.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T, rawText: '' };
        },
      });

      const sharedPorts = {
        upsertCard: (c: Parameters<InMemoryCardStore['upsert']>[0]) => store.upsert(c),
        createJob: (j: JobRecord) => { jobsDb.set(j.id, j); },
        updateJob: (id: string, p: Partial<JobRecord>) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
        mergeJobResult: (id: string, patch: Record<string, unknown>) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
        getJob: (id: string) => jobsDb.get(id) ?? null,
        routeService: () => null,
        listServices: () => repos.services,
      };

      const r1 = new SpecJobRunner({ repos, triggers, worktree: mgr, cmd, codex: makeCodex(true), ports: sharedPorts });
      const started = await r1.start({ title: 'R5-16 分支保护与 R5-17 升级' });
      const paused = await r1.onSpecApproved(started.job_id, extractPinnedApproveArgs(started.card));
      assert.equal(paused.status, 'report');
      const savedWt = paused.worktreePath!;
      const origBranch = await mgr.currentBranch(savedWt);
      const repoAMainSha = await mgr.headSha(repoA, 'main');

      // Pre-create an UN-CHECKED-OUT `${origBranch}-r1` branch pointing to `repoAMainSha`!
      const collisionBranch = `${origBranch}-r1`;
      execFileSync('git', ['branch', collisionBranch, repoAMainSha], { cwd: repoA, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
      assert.equal(await mgr.branchExists(repoA, collisionBranch), true);

      // Developer switches retained worktree to `dev-other`
      execFileSync('git', ['checkout', '-b', 'dev-other'], { cwd: savedWt, env: HERMETIC_GIT_ENV, stdio: 'pipe' });

      // ALSO test R4-17:
      // (a) Simulate legacy Round 4 workspace by clearing `completedTicketKeys` (`delete ws.completedTicketKeys`),
      // (b) Inject a stale removed-repo workspace (`repoB`) into `session.repoProgress` (simulating a repo removed after drift/reapproval)!
      const persistedJob = jobsDb.get(started.job_id)!;
      const persistedSess = persistedJob.result!.spec_session as Record<string, unknown>;
      const persistedProgress = persistedSess.repoProgress as Record<string, Record<string, unknown>>;
      const repoAKey = canonicalRepoPath(repoA);
      const repoBKey = canonicalRepoPath(repoB);
      delete persistedProgress[repoAKey]!.completedTicketKeys;
      delete persistedSess.completedTicketKeys;
      persistedProgress[repoBKey] = {
        repoKey: repoBKey,
        serviceId: 'billing-api',
        repoPath: repoBKey,
        worktreePath: join(wtRoot, 'stale-removed-repoB'),
        branch: 'spy/spec-billing-stale',
        baseBranch: 'main',
        repoBaseSha: await mgr.headSha(repoB, 'main'),
        headSha: await mgr.headSha(repoB, 'main'),
        reviewedTreeSha: await mgr.headSha(repoB, 'main^{tree}'),
        prTitle: 'stale repoB PR',
        prBody: 'should NEVER be delivered',
        prSummary: 'stale',
        judgments: [],
        completedTicketIds: ['t_removed'],
        completedTicketKeys: ['stale_key'],
      };

      redTicketsRun = [];
      const r2 = new SpecJobRunner({ repos, triggers, worktree: mgr, cmd, codex: makeCodex(false), ports: sharedPorts });
      const resumed = await r2.onSpecApproved(started.job_id, { resumeImplementing: true });
      assert.equal(resumed.ok, true, `expected pr_ready, got ${resumed.status}: ${resumed.error}`);

      // R4-16: Pre-existing `-r1` ref MUST remain untouched at `repoAMainSha`, and relocation MUST pick `-r2`!
      assert.equal(await mgr.headSha(repoA, `refs/heads/${collisionBranch}`), repoAMainSha, 'R4-16: existing -r1 branch ref MUST NOT be moved');
      assert.equal(resumed.deliverables![0]!.branch, `${origBranch}-r2`, 'R4-16: relocation MUST skip existing -r1 and use -r2');

      // R4-17a: Legacy `completedTicketIds`-only workspace skipped `t1` without replaying TDD!
      assert.deepEqual(redTicketsRun, ['t2'], 'R4-17: legacy completedTicketIds-only workspace must skip t1 without replaying TDD');

      // R4-17b: Removed repo `billing-api` (repoB) MUST NOT appear in deliverables OR git.draft_pr ops!
      assert.equal(resumed.deliverables?.length, 1, 'R4-17: removed repoB must NOT produce a deliverable');
      assert.equal(resumed.deliverables![0]!.service_id, 'checkout-web');
      const prOps = resumed.card.buttons[0]?.ops?.filter((o) => o.op === 'git.draft_pr') ?? [];
      assert.equal(prOps.length, 1);
      assert.equal(prOps[0]!.params.service_id, 'checkout-web');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 30. Round 5 R4-10, R4-13, R4-22: Feishu thread_replies & thread_has_more, real flag_items[].message & 20-page continuation, ClockSensor skipping claimed waits ───

test('Round 5 R4-10/R4-13/R4-22: FeishuSensor inspects thread_replies & thread_has_more, decodes flag_items[].message across 20-page cap, and ClockSensor skips claimed waits', async () => {
  const triggers = makeBaseTriggers();

  // 30a. R4-10: Expanded `thread_replies` self-reply returns `stale`, `thread_has_more: true` returns `unavailable`!
  const threadSensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: {
      async run(_c, args) {
        const chatId = args[args.indexOf('--chat-id') + 1]!;
        if (chatId === 'oc_thread_replied') {
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                items: [
                  {
                    message_id: 'om_root_1',
                    thread_id: 'omt_1',
                    sender: { id: 'ou_other' },
                    create_time: '1764210001000',
                    thread_replies: [
                      { message_id: 'om_tr_1', sender: { id: 'ou_me' }, create_time: '1764210002000' },
                    ],
                  },
                ],
              },
            }),
            stderr: '',
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              items: [
                {
                  message_id: 'om_root_2',
                  thread_id: 'omt_2',
                  sender: { id: 'ou_other' },
                  create_time: '1764210001000',
                  thread_has_more: true,
                  thread_replies: [
                    { message_id: 'om_tr_other', sender: { id: 'ou_bob' }, create_time: '1764210002000' },
                  ],
                },
              ],
            },
          }),
          stderr: '',
        };
      },
    },
    ports: {
      getCursor: () => null,
      setCursor: () => {},
      getWaitByChat: () => null,
      onSelfReply: () => {},
      onWaitReply: () => {},
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: () => {},
    },
  });

  const trStale = await threadSensor.hasHumanReply('oc_thread_replied', 'om_root_1');
  assert.equal(trStale.status, 'stale', 'R4-10: manual self-reply inside thread_replies MUST return stale');
  const trTrunc = await threadSensor.hasHumanReply('oc_thread_trunc', 'om_root_2');
  assert.equal(trTrunc.status, 'unavailable', 'R4-10: thread_has_more=true without confirmed self-reply MUST return unavailable');

  // 30b. R4-22: Real `data.flag_items[].message` with `data.messages: []` (ignoring `delete_flag_items`) AND 22-page multi-sweep continuation!
  const starCursors = new Map<string, string>();
  const processedStars = new Set<string>();
  const deliveredStars: string[] = [];
  const flagPagesSeen: number[] = [];

  const flagSensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: {
      async run(_c, args) {
        if (!args.includes('+flag-list')) {
          return { code: 0, stdout: JSON.stringify({ data: { items: [] } }), stderr: '' };
        }
        const ptIdx = args.indexOf('--page-token');
        const pt = ptIdx >= 0 ? args[ptIdx + 1]! : '';
        const pageNum = pt ? Number(pt.replace('page_', '')) : 1;
        flagPagesSeen.push(pageNum);

        if (pageNum === 1) {
          // Real CLI contract: enriched `flag_items[].message` with `messages: []` AND a canceled `delete_flag_items` entry!
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                delete_flag_items: [
                  {
                    item_id: 'om_canceled_flag',
                    update_time: '1764210000500',
                    message: { message_id: 'om_canceled_flag', chat_id: 'oc_1', sender: { id: 'ou_a', name: 'A' }, body: { content: JSON.stringify({ text: 'canceled' }) }, create_time: '1764210000100' },
                  },
                ],
                flag_items: [
                  {
                    item_id: 'om_enriched_thread',
                    update_time: '1764210001000',
                    message: {
                      message_id: 'om_enriched_thread',
                      chat_id: 'oc_1',
                      sender: { id: 'ou_a', name: 'A' },
                      body: { content: JSON.stringify({ text: 'enriched flag item!' }) },
                      create_time: '1764210000200',
                    },
                  },
                ],
                messages: [],
                has_more: true,
                page_token: 'page_2',
              },
            }),
            stderr: '',
          };
        }
        if (pageNum < 22) {
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                flag_items: [],
                messages: [],
                has_more: true,
                page_token: `page_${pageNum + 1}`,
              },
            }),
            stderr: '',
          };
        }
        // Page 22 (beyond the 20-page per-sweep cap!): matched via `data.messages[]`!
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              flag_items: [{ item_id: 'om_page22_flag', update_time: '1764210022000' }],
              messages: [
                {
                  message_id: 'om_page22_flag',
                  chat_id: 'oc_1',
                  sender: { id: 'ou_a', name: 'A' },
                  body: { content: JSON.stringify({ text: 'page 22 bookmark!' }) },
                  create_time: '1764210000300',
                },
              ],
              has_more: false,
            },
          }),
          stderr: '',
        };
      },
    },
    ports: {
      getCursor: (k) => starCursors.get(k) ?? null,
      setCursor: (k, v) => { starCursors.set(k, v); },
      getWaitByChat: () => null,
      hasProcessedEvent: (id) => processedStars.has(id),
      onSelfReply: () => {},
      onWaitReply: () => {},
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: () => {},
      onStarHandoff: (ev) => {
        processedStars.add(`star:${ev.message_id}`);
        deliveredStars.push(ev.message_id);
      },
    },
  });

  // Sweep 1 hits 20-page cap: delivers page 1 enriched bookmark (ignoring delete_flag_items) and persists `page_21`!
  await flagSensor.sweepAtMeAndFlags();
  assert.deepEqual(deliveredStars, ['om_enriched_thread'], 'R4-22: must decode data.flag_items[].message with messages:[] and ignore delete_flag_items');
  assert.equal(starCursors.get('feishu:flags_page_token'), 'page_21', 'R4-22: capped sweep must persist continuation token');

  // Sweep 2 resumes from `page_21`, reaches page 22, delivers `om_page22_flag`, and clears continuation cursor!
  await flagSensor.sweepAtMeAndFlags();
  assert.deepEqual(deliveredStars, ['om_enriched_thread', 'om_page22_flag'], 'R4-22: second sweep must continue past 20-page cap and deliver page 22');
  assert.equal(starCursors.get('feishu:flags_page_token'), '', 'R4-22: exhausted sweep must clear continuation token');

  // 30c. R4-13: ClockSensor.tick SKIPS expired waits that carry an active `claim_job_id`!
  const store = new InMemoryCardStore();
  let nudgedCount = 0;
  let deletedCount = 0;
  const nowMs = Date.UTC(2026, 10, 27, 10, 0, 0);
  const claimedWaits: WaitRecord[] = [
    { job_id: 'w_claimed_0', chat_id: 'oc_1', after_msg_id: 'om_1', deadline: nowMs - 10_000, nudged: 0, claim_job_id: 'cont_active_0' },
    { job_id: 'w_claimed_1', chat_id: 'oc_2', after_msg_id: 'om_2', deadline: nowMs - 10_000, nudged: 1, claim_job_id: 'cont_active_1' },
  ];
  const clock = new ClockSensor({
    triggers,
    now: () => nowMs,
    ports: {
      getCursor: () => null,
      setCursor: () => {},
      listWaits: () => claimedWaits,
      updateWaitNudged: () => { nudgedCount++; },
      deleteWait: () => { deletedCount++; },
      getCardByJobId: () => null,
      upsertCard: (c) => store.upsert(c),
      collapseCard: () => {},
      listOpenMeegoCards: () => [],
      fetchUpcomingMeetings: async () => [],
    },
  });
  const tickRes = await clock.tick();
  assert.equal(nudgedCount, 0, 'R4-13: claimed wait (nudged=0) MUST NOT be nudged');
  assert.equal(deletedCount, 0, 'R4-13: claimed wait (nudged=1) MUST NOT be deleted');
  assert.equal(tickRes.waitsNudged.length, 0);
  assert.equal(tickRes.waitsEscalatedToReport.length, 0);
});

// ─── 31. Round 5 R4-18, R4-19, R4-20: Missing waitForExit fails stopEar, persisted partial_capture survives restart, external (0,null) reports onEarExited, single shared due normalizer ───

test('Round 5 R4-18/R4-19/R4-20: MeetingJobRunner requires waitForExit, preserves SQLite partial_capture across restart, reports external (0,null) exit, and Reply uses shared due normalizer', async () => {
  const tmp = createTempDir('r5-mtg-due');
  try {
    const triggers = makeBaseTriggers();
    const store = new InMemoryCardStore();
    const meetingsDb = new Map<string, MeetingRecord>();
    const notifier = new FeishuNotifier({
      userOpenId: 'ou_me',
      client: {
        im: { v1: { message: { async create() { return { code: 0, data: { message_id: 'om_r5_m' } }; }, async patch() { return { code: 0 }; } } } },
      },
    });

    const exitedEvents: Array<{ id: string; code: number | null; signal: NodeJS.Signals | null }> = [];
    const runnerA = new MeetingJobRunner({
      triggers,
      meetingsDir: join(tmp, 'meetings'),
      notifier,
      cmd: { async run() { return { code: 0, stdout: '{}', stderr: '' }; } },
      codex: {
        async exec<T>(): Promise<CodexExecResult<T>> {
          return {
            ok: true,
            threadId: 'th_r5m',
            output: { title: 'Restart Partial', summary: 'ok', decisions: ['d1'], action_items: [], open_questions: [], group_message_draft: 'draft' } as unknown as T,
            rawText: '',
          };
        },
        async resume<T>(): Promise<CodexExecResult<T>> { return { ok: true, threadId: null, output: null, rawText: '' }; },
      },
      ports: {
        upsertCard: (c) => store.upsert(c),
        getCard: (k) => store.get(k),
        upsertMeeting: (m) => { meetingsDb.set(m.id, m); },
        getMeeting: (id) => meetingsDb.get(id) ?? null,
        onEarExited: (id, code, signal) => { exitedEvents.push({ id, code, signal }); },
        spawnEar: (args) => {
          if (args.meetingId === 'mtg_no_wait') {
            // Handle WITHOUT waitForExit!
            return { pid: 2001, kill: () => {} };
          }
          if (args.meetingId === 'mtg_ext_zero') {
            // External SIGTERM handled cleanly by ear.py exiting (0, null) WITHOUT stopEar!
            setTimeout(() => args.onExit?.(0, null), 10);
            return { pid: 2002, waitForExit: new Promise<void>((r) => setTimeout(r, 15)), kill: () => {} };
          }
          let resolveInt!: () => void;
          const p = new Promise<void>((r) => { resolveInt = r; });
          return {
            pid: 2003,
            waitForExit: p,
            kill: () => {
              setTimeout(() => {
                args.onExit?.(0, null);
                resolveInt();
              }, 5);
            },
          };
        },
      },
    });

    // R4-18a: Handle without `waitForExit` MUST NOT return `stopped: true` — keeps handle & persists `partial_capture: true`!
    await runnerA.preloadMeeting({ id: 'mtg_no_wait', title: 'No Wait', start_time: Date.now() + 60_000 });
    runnerA.startEarCapture('mtg_no_wait');
    const stopMissing = await runnerA.stopEar('mtg_no_wait');
    assert.equal(stopMissing.stopped, false, 'R4-18: handle missing waitForExit must NOT return stopped=true');
    assert.equal(stopMissing.partialCapture, true);
    assert.equal(stopMissing.reason, 'missing_exit_confirmation');
    assert.equal(runnerA.isEarRunning('mtg_no_wait'), true, 'R4-18: handle must remain registered');
    assert.equal(meetingsDb.get('mtg_no_wait')?.partial_capture, true, 'R4-18: partial_capture must be persisted to MeetingRecord');

    // R4-18b: Restarted fresh MeetingJobRunner (empty in-memory partialCaptureMeetings!) reads persisted `partial_capture: true`!
    const runnerRestarted = new MeetingJobRunner({
      triggers,
      meetingsDir: join(tmp, 'meetings'),
      notifier,
      cmd: { async run() { return { code: 0, stdout: '{}', stderr: '' }; } },
      codex: {
        async exec<T>(): Promise<CodexExecResult<T>> {
          return {
            ok: true,
            threadId: 'th_r5m2',
            output: { title: 'No Wait', summary: 'restarted digest', decisions: ['d1'], action_items: [], open_questions: [], group_message_draft: 'draft' } as unknown as T,
            rawText: '',
          };
        },
        async resume<T>(): Promise<CodexExecResult<T>> { return { ok: true, threadId: null, output: null, rawText: '' }; },
      },
      ports: {
        upsertCard: (c) => store.upsert(c),
        getCard: (k) => store.get(k),
        upsertMeeting: (m) => { meetingsDb.set(m.id, m); },
        getMeeting: (id) => meetingsDb.get(id) ?? null,
      },
    });
    assert.equal(runnerRestarted.wasPartialCapture('mtg_no_wait'), true);
    const restartedDigest = await runnerRestarted.generatePostMeetingDigest('mtg_no_wait');
    assert.equal(restartedDigest.ok, true);
    assert.equal(restartedDigest.partialCapture, true, 'R4-18: persisted partial_capture must survive restart');
    assert.equal((restartedDigest.card?.detail as { partial_capture?: boolean }).partial_capture, true);

    // R4-19: Unexpected external (0, null) exit invokes `onEarExited`, while intentional stopEar (0, null) does NOT!
    await runnerA.preloadMeeting({ id: 'mtg_ext_zero', title: 'Ext Zero', start_time: Date.now() + 60_000 });
    await runnerA.preloadMeeting({ id: 'mtg_int_zero', title: 'Int Zero', start_time: Date.now() + 60_000 });
    runnerA.startEarCapture('mtg_ext_zero');
    runnerA.startEarCapture('mtg_int_zero');
    await runnerA.stopEar('mtg_int_zero', 200);
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(exitedEvents.some((e) => e.id === 'mtg_ext_zero' && e.code === 0 && e.signal === null), 'R4-19: unexpected external (0, null) exit must invoke onEarExited');
    assert.equal(exitedEvents.some((e) => e.id === 'mtg_int_zero'), false, 'R4-19: intentional stopEar (0, null) must NOT invoke onEarExited');

    // R4-20: Reply's `normalizeTodoDue` uses single shared normalizer from `execute.ts`!
    const fixedNow = Date.UTC(2026, 10, 27, 4, 0, 0);
    assert.equal(
      normalizeTodoDue('2027-05-06T09:30:00.123Z', 'Asia/Shanghai', fixedNow),
      '2027-05-06T09:30:00.123Z',
      'R4-20: valid fractional-second ISO timestamp must be preserved verbatim (NEVER rewritten to today)',
    );
    assert.equal(
      normalizeTodoDue('2026-11-28T09:30.5Z', 'Asia/Shanghai', fixedNow),
      undefined,
      'R4-20: fractional minutes without :ss (2026-11-28T09:30.5Z) must be rejected by shared normalizer',
    );
    assert.equal(
      normalizeTodoDue('2026-02-31', 'Asia/Shanghai', fixedNow),
      undefined,
      'R4-20: impossible calendar date 2026-02-31 must be rejected',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 32. Round 6 R4-01 & Additional S5 restart gap: Legacy bind with mutable session pins rejected; atomic stage+owner+pending_work transition ───

test('Round 6 R4-01 & S5 restart gap: legacy bind without pinned_tickets rejects mutable session pins (A+B), clears pending_work at spec_review, and commits implementing+owner atomically', async () => {
  const tmp = createTempDir('r6-s5-bind');
  try {
    const cmd = createHermeticCommandRunner();
    const mgr = new GitWorktreeManager(cmd);
    const repoA = createTempGitRepo(
      tmp,
      {
        'src/a.mjs': 'export function calcA(x) { return x; }\n',
        'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
      },
      'repo-r6-a',
    );
    const wtRoot = join(tmp, 'worktrees');
    const repos = makeReposConfig(repoA, wtRoot);
    const triggers = makeBaseTriggers();

    // 32a. Codex's exact R4-01 probe: legacy bind naming `A` with NO `pinned_tickets` + session containing
    // `session.pinnedTickets` with altered `A` AND extra `B` -> MUST NOT approve; returns `bind_plan_unrecoverable`!
    {
      const store = new InMemoryCardStore();
      const jobsDb = new Map<string, JobRecord>();
      let tddInvoked = false;
      const canonRepoA = canonicalRepoPath(repoA);
      const sessionWithAlteredAAndExtraB = {
        jobId: 'job_r6_legacy_a_b',
        threadKey: 'spec:job_r6_legacy_a_b',
        stage: 'spec_review' as const,
        title: 'Mutable Session Probe',
        description: '',
        factsContext: '',
        round: 1,
        codexThread: 'th_r6',
        lastQuestions: [],
        spec: {
          title: 'Mutable Session Probe',
          summary: 'Spec',
          spec_markdown: '# Spec Altered',
          seams: ['calcA'],
          tickets: [
            { id: 'A', title: 'Altered A', description: 'ALTERED BY MUTATION', seam: 'calcA', service_id: 'unknown-A' },
            { id: 'B', title: 'Extra B', description: 'UNAUTHORIZED EXTRA WORK', seam: 'calcA', service_id: 'checkout-web' },
          ],
          needs_team_dispatch: false,
          dispatch_reason: '',
        },
        pinnedTickets: [
          { id: 'A', title: 'Altered A', description: 'ALTERED BY MUTATION', seam: 'calcA', service_id: 'unknown-A', resolved_service_id: null, repo_path: null, canonical_repo: null },
          { id: 'B', title: 'Extra B', description: 'UNAUTHORIZED EXTRA WORK', seam: 'calcA', service_id: 'checkout-web', resolved_service_id: 'checkout-web', repo_path: repoA, canonical_repo: canonRepoA },
        ],
      };
      jobsDb.set('job_r6_legacy_a_b', {
        id: 'job_r6_legacy_a_b',
        scenario: 's5_spec',
        fp: null,
        thread_key: 'spec:job_r6_legacy_a_b',
        service: null,
        worktree: null,
        state: 'awaiting_decision',
        round: 1,
        codex_thread: 'th_r6',
        heartbeat_at: Date.now(),
        result: { spec_session: sessionWithAlteredAAndExtraB, pending_work: { kind: 'star' } },
        created_at: Date.now(),
      });

      const runner = new SpecJobRunner({
        repos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec() { tddInvoked = true; throw new Error('MUST NOT execute altered A or extra B'); },
          async resume() { tddInvoked = true; throw new Error('MUST NOT execute altered A or extra B'); },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          getJob: (id) => jobsDb.get(id) ?? null,
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          routeService: () => null,
          listServices: () => repos.services,
        },
      });

      const res = await runner.onRepoBound(
        {
          job_id: 'job_r6_legacy_a_b',
          scenario: 's5_spec',
          payload: {
            spec_job_id: 'job_r6_legacy_a_b',
            unresolved_ticket_id: 'A',
            spec_markdown: '# Spec Original',
            // NO pinned_tickets!
          },
        },
        'checkout-web',
      );
      assert.equal(res.ok, false);
      assert.equal(res.error, 'bind_plan_unrecoverable', 'R4-01: legacy bind omitting pinned_tickets MUST reject mutable session.pinnedTickets even when ID A matches');
      assert.equal(tddInvoked, false, 'R4-01: MUST NOT execute altered A or extra B');
      assert.equal(res.card.buttons[0]?.id, 'approve_spec');
      assert.equal(jobsDb.get('job_r6_legacy_a_b')?.result?.pending_work, null, 'stale pending_work must be cleared');
    }

    // 32b. Additional S5 restart gap: NEVER persist `state='running'` with `stage='spec_review'` or stale `pending_work`!
    {
      const store = new InMemoryCardStore();
      const jobsDb = new Map<string, JobRecord>();
      const observedStates: Array<{ state: string; stage: unknown; owner: unknown; pending: unknown; inTx: boolean }> = [];
      let txDepth = 0;

      jobsDb.set('star_s5_owner', {
        id: 'star_s5_owner',
        scenario: 's5_spec',
        fp: null,
        thread_key: 'spec:star_s5_owner',
        service: null,
        worktree: null,
        state: 'queued',
        round: 0,
        codex_thread: null,
        heartbeat_at: Date.now(),
        result: { pending_work: { kind: 'star_handoff', message_id: 'om_star_r6' } },
        created_at: Date.now(),
      });

      const runner = new SpecJobRunner({
        repos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('grill-round.json')) {
              return { ok: true, threadId: 'th_own', output: { done: true, summary: 'ok', questions: [] } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('red.json')) {
              writeFileSync(join(opts.cwd, 'test/own.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { calcA } from "../src/a.mjs"; test("own", () => assert.equal(calcA(2), 4));\n', 'utf8');
              return { ok: true, threadId: 'th_own_r', output: { test_files: ['test/own.test.mjs'], focused_test_vars: { pkg: '', file: 'test/own.test.mjs', test_name: 'own' }, expected_failure_reason: 'err' } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('review.json')) {
              const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
              return { ok: true, threadId: null, output: { axis, approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('pr.json')) {
              return { ok: true, threadId: null, output: { title: 'feat: own', summary: 'ok', body: 'body', meego_comment: '' } as unknown as T, rawText: '' };
            }
            throw new Error(`unexpected ${opts.outputSchemaPath}`);
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('spec.json')) {
              return {
                ok: true,
                threadId: opts.threadId,
                output: {
                  title: '单主重启原子性',
                  summary: '规格',
                  spec_markdown: '# Spec',
                  seams: ['calcA'],
                  tickets: [{ id: 'tA', title: '票A', description: 'calcA*2', seam: 'calcA', service_id: 'ghost-svc' }],
                  needs_team_dispatch: false,
                  dispatch_reason: '',
                } as unknown as T,
                rawText: '',
              };
            }
            writeFileSync(join(opts.cwd, 'src/a.mjs'), 'export function calcA(x) { return x * 2; }\n', 'utf8');
            return { ok: true, threadId: opts.threadId, output: { summary: 'ok', edited_files: ['src/a.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T, rawText: '' };
          },
        },
        ports: {
          transaction: (fn) => {
            txDepth++;
            try { return fn(); } finally { txDepth--; }
          },
          upsertCard: (c) => store.upsert(c),
          getJob: (id) => jobsDb.get(id) ?? null,
          updateJob: (id, p) => {
            const cur = jobsDb.get(id);
            if (cur) {
              const next = { ...cur, ...p };
              jobsDb.set(id, next);
              observedStates.push({
                state: next.state,
                stage: next.result?.stage,
                owner: next.result?.implementation_owner,
                pending: next.result?.pending_work,
                inTx: txDepth > 0,
              });
            }
          },
          mergeJobResult: (id, patch) => {
            const cur = jobsDb.get(id);
            if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } });
          },
          routeService: () => null,
          listServices: () => repos.services,
        },
      });

      const started = await runner.start({ job_id: 'star_s5_owner', title: '单主重启原子性' });
      // Moving into spec_review cleared pending_work!
      assert.equal(jobsDb.get('star_s5_owner')?.result?.pending_work, null);

      const bindPrompt = await runner.onSpecApproved(started.job_id, extractPinnedApproveArgs(started.card));
      assert.equal(bindPrompt.status, 'unmatched_repo');

      observedStates.length = 0;
      const bound = await runner.onRepoBound(bindPrompt.card.detail.resume_after_bind!, 'checkout-web');
      assert.equal(bound.ok, true);
      // MUST NEVER observe `state === 'running'` with `stage === 'spec_review'`!
      assert.equal(
        observedStates.some((s) => s.state === 'running' && s.stage === 'spec_review'),
        false,
        'S5 restart gap: MUST NEVER persist state=running while stage=spec_review',
      );
      // First transition to `running` MUST be inside transaction with `stage='implementing'`, `implementation_owner`, and `pending_work=null`!
      const firstRunning = observedStates.find((s) => s.state === 'running');
      assert.ok(firstRunning);
      assert.equal(firstRunning!.stage, 'implementing');
      assert.equal(firstRunning!.owner, 'star_s5_owner');
      assert.equal(firstRunning!.pending, null);
      assert.equal(firstRunning!.inTx, true);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 33. Round 6 R4-02 & R4-05: Real Node 24 beforeEach hookFailed rejection & post-rebase focused-test mutation tree gate ───

test('Round 6 R4-02/R4-05: real Node 24 beforeEach hookFailed is rejected as red, and post-rebase focused-test mutation prevents certifying stale tree B', async () => {
  const tmp = createTempDir('r6-hook-rebase');
  try {
    const cmd = createHermeticCommandRunner();

    // 33a. R4-02: Real Node 24 TAP run where `beforeEach` throws BEFORE `checkout` body executes (`failureType: 'hookFailed'`)!
    const hookFile = join(tmp, 'hook-fail.test.mjs');
    const bodyMarker = join(tmp, 'body-ran.marker');
    writeFileSync(
      hookFile,
      [
        'import { describe, it, beforeEach } from "node:test";',
        'import { writeFileSync } from "node:fs";',
        'describe("suite", () => {',
        '  beforeEach(() => { throw new Error("setup exploded"); });',
        `  it("checkout", () => { writeFileSync(${JSON.stringify(bodyMarker)}, "ran"); });`,
        '});',
      ].join('\n'),
      'utf8',
    );
    const hookRun = await cmd.run(process.execPath, ['--test', '--test-reporter=tap', hookFile], { cwd: tmp });
    assert.notEqual(hookRun.code, 0);
    assert.equal(existsSync(bodyMarker), false, 'test body must not have run when beforeEach threw');
    assert.equal(
      validateRedTestFailure(hookRun, 'checkout').ok,
      false,
      'R4-02: beforeEach hookFailed BEFORE test body ran MUST NOT satisfy validateRedTestFailure',
    );

    // 33b. R4-05: Post-rebase focused command mutates checkout B -> C before passing -> runner MUST NOT certify untested tree B!
    const repoDir = createTempGitRepo(tmp, {
      'src/sku.mjs': 'export function formatSku(item) { return item.sku.trim(); }\n',
      'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
    });
    const wtRoot = join(tmp, 'worktrees');
    const repos = makeReposConfig(repoDir, wtRoot);
    // When `docs-upstream-r6.md` exists (i.e. AFTER rebase!), focused_test_cmd mutates `src/sku.mjs` non-idempotently before passing!
    repos.services[0]!.focused_test_cmd =
      `node -e 'const fs=require("node:fs"); if (fs.existsSync("docs-upstream-r6.md")) { fs.appendFileSync("src/sku.mjs", "// post-rebase-mut-" + Date.now() + Math.random() + "\\n"); } const { spawnSync } = require("node:child_process"); const r = spawnSync("node", ["--test", "--test-reporter=tap", process.argv[1]], { stdio: "inherit" }); process.exit(r.status ?? 1);' {{file}}`;
    const triggers = makeBaseTriggers();
    const mgr = new GitWorktreeManager(cmd);
    const store = new InMemoryCardStore();
    let mainMoved = false;

    const runner = new FixJobRunner({
      repos,
      triggers,
      worktree: mgr,
      cmd,
      codex: {
        async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
          if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
            return {
              ok: true,
              threadId: 'th_rb6',
              output: {
                reproducible: true,
                summary: 'null sku',
                root_cause: 'missing guard',
                hypotheses: ['null'],
                evidence: ['src/sku.mjs:1'],
                seam: 'formatSku',
                test_plan: 'assert formatSku({sku:null})===""',
                recommended_mitigation: 'none',
                suspect_commit: '',
                minimal_ask: '',
                ambiguity_kind: 'none',
                ambiguity_question: '',
                design_options: [],
              } as unknown as T,
              rawText: '',
            };
          }
          if (opts.outputSchemaPath?.endsWith('red.json')) {
            writeFileSync(
              join(opts.cwd, 'test/rb6.test.mjs'),
              'import test from "node:test"; import assert from "node:assert/strict"; import { formatSku } from "../src/sku.mjs"; test("rb6 sku", () => assert.equal(formatSku({ sku: null }), ""));\n',
              'utf8',
            );
            return { ok: true, threadId: 'th_rb6', output: { test_files: ['test/rb6.test.mjs'], focused_test_vars: { pkg: '', file: 'test/rb6.test.mjs', test_name: 'rb6 sku' }, expected_failure_reason: 'err' } as unknown as T, rawText: '' };
          }
          if (opts.outputSchemaPath?.endsWith('review.json')) {
            const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
            return { ok: true, threadId: null, output: { axis, approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
          }
          throw new Error(`unexpected ${opts.outputSchemaPath}`);
        },
        async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
          writeFileSync(join(opts.cwd, 'src/sku.mjs'), 'export function formatSku(i) { return (i?.sku ?? "").trim(); }\n', 'utf8');
          if (!mainMoved) {
            mainMoved = true;
            writeFileSync(join(repoDir, 'docs-upstream-r6.md'), 'upstream moved!\n', 'utf8');
            execFileSync('git', ['add', 'docs-upstream-r6.md'], { cwd: repoDir, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
            execFileSync('git', ['commit', '-m', 'upstream move r6'], { cwd: repoDir, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
          }
          return { ok: true, threadId: opts.threadId, output: { summary: 'fix', edited_files: ['src/sku.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T, rawText: '' };
        },
      },
      ports: {
        upsertCard: (c) => store.upsert(c),
        routeService: () => repos.services[0]!,
        listServices: () => repos.services,
        fetchMeegoContext: async () => ({ ok: true, id: '605', title: 'post rebase mut', module: '下单页', assignee: 'user_me' }),
      },
    });

    const res = await runner.runMeegoBug({
      chat_id: 'oc_m',
      message_id: 'om_r6_05',
      url: 'https://meego.feishu.cn/proj/issue/detail/605',
      item_type: 'issue',
      item_id: '605',
      raw_text: 'post rebase mut',
      received_at: Date.now(),
    });
    assert.equal(res.status, 'report', 'R4-05: post-rebase focused mutation MUST fail to Report, never certify stale tree B');
    assert.match(res.failureReason ?? '', /打包后 focused 测试改写代码树/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 34. Round 6 R4-14, R4-16, R4-17: S3 repo_root mismatch rejection, missing-dir restore never rewinds diverged branch (S3 & S5), genuine Round 4 (608088b) workspace revalidation ───

test('Round 6 R4-14/R4-16/R4-17: S3 rejects remapped repo_root fork, missing-dir restore never rewinds advanced branch in S3 or S5, and genuine Round 4 workspace revalidates to pr_ready', async () => {
  const tmp = createTempDir('r6-git-r14-16-17');
  try {
    const cmd = createHermeticCommandRunner();
    const mgr = new GitWorktreeManager(cmd);
    const repoOrig = createTempGitRepo(
      tmp,
      {
        'src/a.mjs': 'export function calcA(x) { return x; }\n',
        'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
      },
      'repo-orig',
    );
    // Clone repoOrig into repoFork so BOTH repos contain the EXACT same commit SHA!
    const repoFork = join(tmp, 'repo-fork');
    execFileSync('git', ['clone', repoOrig, repoFork], { cwd: tmp, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
    const sharedCommitSha = await mgr.headSha(repoOrig, 'HEAD');
    assert.equal(await mgr.headSha(repoFork, 'HEAD'), sharedCommitSha);

    const wtRoot = join(tmp, 'worktrees');
    const triggers = makeBaseTriggers();

    // 34a. R4-14: Remapping `service.repo` to a fork containing the SAME commit SHA when original S3 checkout is missing
    // MUST fail with `saved_repo_root_mismatch` BEFORE Codex and preserve `savedRepoRoot`!
    {
      const forkRepos = makeReposConfig(repoFork, wtRoot);
      const jobsDb = new Map<string, JobRecord>();
      const store = new InMemoryCardStore();
      const origCanon = canonicalRepoPath(repoOrig);
      jobsDb.set('job_r6_14_fork', {
        id: 'job_r6_14_fork',
        scenario: 's3_meego',
        fp: 'meego:614',
        thread_key: 'meego:614',
        service: 'checkout-web',
        worktree: join(wtRoot, 'missing-s3-wt'),
        state: 'waiting_reply',
        round: 0,
        codex_thread: 'th_prev',
        heartbeat_at: Date.now(),
        result: {
          branch: 'spy/meego-614',
          base_sha: sharedCommitSha,
          head_sha: sharedCommitSha,
          repo_root: origCanon,
        },
        created_at: Date.now(),
      });

      let codexCalled = false;
      const runner = new FixJobRunner({
        repos: forkRepos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec() { codexCalled = true; throw new Error('must not call codex'); },
          async resume() { throw new Error('unused'); },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          getJob: (id) => jobsDb.get(id) ?? null,
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          routeService: () => forkRepos.services[0]!,
          listServices: () => forkRepos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '614', title: 'fork check', module: '下单页', assignee: 'user_me' }),
        },
      });

      const res = await runner.runMeegoBug(
        { chat_id: 'oc_m', message_id: 'om_614', url: 'https://meego.feishu.cn/proj/issue/detail/614', item_type: 'issue', item_id: '614', raw_text: 'fork', received_at: Date.now() },
        { jobId: 'job_r6_14_fork', resumeAnswer: 'go' },
      );
      assert.equal(res.status, 'report');
      assert.equal(res.error, 'saved_repo_root_mismatch', 'R4-14: remapped repo fork MUST fail with saved_repo_root_mismatch');
      assert.equal(codexCalled, false);
      assert.equal(jobsDb.get('job_r6_14_fork')?.result?.repo_root, origCanon, 'R4-14: saved repo_root must remain intact');
    }

    // 34b. R4-16 (S3): Missing S3 checkout when `savedBranch` has since advanced to a NEW commit elsewhere ->
    // MUST NOT rewind `savedBranch`! Restores `savedHeadSha` on `${savedBranch}-r1`!
    {
      const origRepos = makeReposConfig(repoOrig, wtRoot);
      const s3Wt = join(wtRoot, 'job_r6_16_s3');
      await mgr.create(repoOrig, s3Wt, 'main', 'spy/meego-616');
      const savedSha = await mgr.headSha(s3Wt, 'HEAD');
      writeFileSync(join(s3Wt, 'dev-advanced.txt'), 'developer advanced branch\n', 'utf8');
      const advancedSha = await mgr.commitAll(s3Wt, 'developer advanced spy/meego-616');
      await mgr.remove(repoOrig, s3Wt);
      assert.equal(await mgr.headSha(repoOrig, 'refs/heads/spy/meego-616'), advancedSha);

      // Direct createAtCommit with default forceBranch=false MUST refuse to rewind spy/meego-616!
      await assert.rejects(
        () => mgr.createAtCommit(repoOrig, s3Wt, 'spy/meego-616', savedSha),
        /branch_tip_diverged:spy\/meego-616/,
      );

      const jobsDb = new Map<string, JobRecord>();
      const store = new InMemoryCardStore();
      jobsDb.set('job_r6_16_s3', {
        id: 'job_r6_16_s3',
        scenario: 's3_meego',
        fp: 'meego:616',
        thread_key: 'meego:616',
        service: 'checkout-web',
        worktree: s3Wt,
        state: 'waiting_reply',
        round: 0,
        codex_thread: 'th_16',
        heartbeat_at: Date.now(),
        result: {
          branch: 'spy/meego-616',
          base_sha: savedSha,
          head_sha: savedSha,
          repo_root: canonicalRepoPath(repoOrig),
        },
        created_at: Date.now(),
      });
      let diagnosedBranch = '';
      let diagnosedHead = '';
      const runner = new FixJobRunner({
        repos: origRepos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            diagnosedBranch = await mgr.currentBranch(opts.cwd);
            diagnosedHead = await mgr.headSha(opts.cwd, 'HEAD');
            return {
              ok: true,
              threadId: 'th_16',
              output: { reproducible: false, summary: 'stop', root_cause: 'x', hypotheses: ['h'], evidence: ['e'], seam: 's', test_plan: '', recommended_mitigation: 'none', suspect_commit: '', minimal_ask: '', ambiguity_kind: 'none', ambiguity_question: '', design_options: [] } as unknown as T,
              rawText: '',
            };
          },
          async resume() { throw new Error('unused'); },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          getJob: (id) => jobsDb.get(id) ?? null,
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          routeService: () => origRepos.services[0]!,
          listServices: () => origRepos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '616', title: 'no rewind', module: '下单页', assignee: 'user_me' }),
        },
      });
      await runner.runMeegoBug(
        { chat_id: 'oc_m', message_id: 'om_616', url: 'https://meego.feishu.cn/proj/issue/detail/616', item_type: 'issue', item_id: '616', raw_text: 'no rewind', received_at: Date.now() },
        { jobId: 'job_r6_16_s3', resumeAnswer: 'go' },
      );
      assert.equal(await mgr.headSha(repoOrig, 'refs/heads/spy/meego-616'), advancedSha, 'R4-16 (S3): original advanced branch tip MUST NOT be rewound');
      assert.equal(diagnosedBranch, 'spy/meego-616-r1', 'R4-16 (S3): must allocate non-forcing -r1 branch');
      assert.equal(diagnosedHead, savedSha, 'R4-16 (S3): restored checkout must sit at exact savedSha');
    }

    // 34c. R4-16 (S5 missing-dir with advanced branch) + R4-17 (genuine Round 4 `608088b` workspace with ONLY completedTicketIds & NO reviewedTreeSha)!
    {
      const origRepos = makeReposConfig(repoOrig, wtRoot);
      const s5Wt = join(wtRoot, 'job_r6_17_leg-checkout-web');
      await mgr.create(repoOrig, s5Wt, 'main', 'spy/spec-r6-leg');
      const repoBaseSha = await mgr.headSha(s5Wt, 'HEAD');
      writeFileSync(join(s5Wt, 'src/a.mjs'), 'export function calcA(x) { return x * 2; }\n', 'utf8');
      writeFileSync(join(s5Wt, 'test/leg.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { calcA } from "../src/a.mjs"; test("leg", () => assert.equal(calcA(4), 8));\n', 'utf8');
      const ticket1CommitSha = await mgr.commitAll(s5Wt, 'feat: Round 4 completed ticket t1');

      // Advance `spy/spec-r6-leg` to an extra developer commit AND remove the worktree directory!
      writeFileSync(join(s5Wt, 'extra-dev-commit.txt'), 'keep me on spy/spec-r6-leg\n', 'utf8');
      const advancedBranchSha = await mgr.commitAll(s5Wt, 'developer extra commit on spy/spec-r6-leg');
      await mgr.remove(repoOrig, s5Wt);
      assert.equal(await mgr.headSha(repoOrig, 'refs/heads/spy/spec-r6-leg'), advancedBranchSha);

      const canonOrig = canonicalRepoPath(repoOrig);
      const jobsDb = new Map<string, JobRecord>();
      const store = new InMemoryCardStore();
      // Genuine Round 4 (`608088b`) workspace shape: ALL tickets already completed, NO `completedTicketKeys`, NO `reviewedTreeSha`!
      const round4Session = {
        jobId: 'job_r6_17_leg',
        threadKey: 'spec:job_r6_17_leg',
        stage: 'implementing' as const,
        title: 'Round 4 Upgrade Delivery',
        description: '',
        factsContext: '',
        round: 1,
        codexThread: 'th_r4_leg',
        lastQuestions: [],
        spec: {
          title: 'Round 4 Upgrade Delivery',
          summary: '规格',
          spec_markdown: '# Round 4 Spec',
          seams: ['calcA'],
          tickets: [{ id: 't1', title: '票1', description: 'calcA*2', seam: 'calcA', service_id: 'checkout-web' }],
          needs_team_dispatch: false,
          dispatch_reason: '',
        },
        pinnedTickets: [
          {
            id: 't1',
            title: '票1',
            description: 'calcA*2',
            seam: 'calcA',
            service_id: 'checkout-web',
            resolved_service_id: 'checkout-web',
            repo_path: repoOrig,
            canonical_repo: canonOrig,
          },
        ],
        completedTicketIds: ['t1'],
        // NO completedTicketKeys!
        repoProgress: {
          [canonOrig]: {
            repoKey: canonOrig,
            serviceId: 'checkout-web',
            repoPath: canonOrig,
            worktreePath: s5Wt,
            branch: 'spy/spec-r6-leg',
            baseBranch: 'main',
            repoBaseSha,
            headSha: ticket1CommitSha,
            // NO reviewedTreeSha!
            prTitle: 'feat(checkout-web): Round 4 Upgrade Delivery',
            prBody: 'Round 4 PR body',
            prSummary: 'Round 4 完成',
            judgments: [],
            completedTicketIds: ['t1'],
            // NO completedTicketKeys!
          },
        },
      };
      jobsDb.set('job_r6_17_leg', {
        id: 'job_r6_17_leg',
        scenario: 's5_spec',
        fp: null,
        thread_key: 'spec:job_r6_17_leg',
        service: 'checkout-web',
        worktree: s5Wt,
        state: 'running',
        round: 1,
        codex_thread: 'th_r4_leg',
        heartbeat_at: Date.now(),
        result: { spec_session: round4Session },
        created_at: Date.now(),
      });

      let reviewCalls = 0;
      let redCalls = 0;
      const specRunner = new SpecJobRunner({
        repos: origRepos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('red.json')) {
              redCalls++;
              throw new Error('must NOT replay TDD for completed legacy ticket');
            }
            if (opts.outputSchemaPath?.endsWith('review.json')) {
              reviewCalls++;
              const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
              return { ok: true, threadId: null, output: { axis, approved: true, blockers: [], judgments: ['revalidated ok'] } as unknown as T, rawText: '' };
            }
            throw new Error(`unexpected ${opts.outputSchemaPath}`);
          },
          async resume() { throw new Error('unused'); },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          getJob: (id) => jobsDb.get(id) ?? null,
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          routeService: () => null,
          listServices: () => origRepos.services,
        },
      });

      const delivery = await specRunner.onSpecApproved('job_r6_17_leg', { resumeImplementing: true });
      assert.equal(delivery.ok, true, `R4-17: genuine Round 4 workspace MUST revalidate & deliver pr_ready, got ${delivery.status}: ${delivery.error}`);
      assert.equal(delivery.status, 'pr_ready');
      assert.equal(redCalls, 0, 'R4-17: completed legacy ticket must NOT replay TDD');
      assert.equal(reviewCalls, 2, 'R4-17: must run dual-axis review revalidation on saved commit tree');
      assert.equal(
        await mgr.headSha(repoOrig, 'refs/heads/spy/spec-r6-leg'),
        advancedBranchSha,
        'R4-16 (S5): missing-dir restore MUST NOT rewind advanced spy/spec-r6-leg branch tip',
      );
      assert.equal(delivery.deliverables![0]!.branch, 'spy/spec-r6-leg-r1');
      assert.equal(delivery.deliverables![0]!.head_sha, ticket1CommitSha);
      assert.ok(delivery.deliverables![0]!.reviewed_tree_sha);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 35. Round 6 R4-10, R4-13, R4-22: Nested thread anchor + tied top-level self-reply, ClockSensor hasQueuedWaitContinuation, invalid saved flag page_token recovery ───

test('Round 6 R4-10/R4-13/R4-22: nested thread anchor tie returns unavailable, ClockSensor protects queued wait retry, and rejected saved flag token resets & rescans from page 1', async () => {
  const triggers = makeBaseTriggers();

  // 35a. R4-10: Anchor nested inside `thread_replies` + top-level self-reply at the EXACT same timestamp -> `unavailable`!
  const nestedTieSensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: {
      async run() {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              items: [
                { message_id: 'om_top_self', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                {
                  message_id: 'om_thread_root',
                  thread_id: 'omt_99',
                  sender: { id: 'ou_bob' },
                  create_time: '1764210001000',
                  thread_replies: [
                    { message_id: 'om_nested_anchor', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                  ],
                },
              ],
            },
          }),
          stderr: '',
        };
      },
    },
    ports: {
      getCursor: () => null,
      setCursor: () => {},
      getWaitByChat: () => null,
      onSelfReply: () => {},
      onWaitReply: () => {},
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: () => {},
    },
  });
  const nestedTieRes = await nestedTieSensor.hasHumanReply('oc_nested', 'om_nested_anchor');
  assert.equal(nestedTieRes.status, 'unavailable', 'R4-10: nested thread anchor tied with top-level self-reply MUST return unavailable');

  // 35b. R4-13: Expired already-nudged wait with `claim_job_id: null` yet `hasQueuedWaitContinuation() === true` MUST NOT be deleted!
  const store = new InMemoryCardStore();
  let deleted = false;
  let nudged = false;
  const nowMs = Date.UTC(2026, 10, 27, 10, 0, 0);
  const clock = new ClockSensor({
    triggers,
    now: () => nowMs,
    ports: {
      getCursor: () => null,
      setCursor: () => {},
      listWaits: () => [
        { job_id: 'w_backoff', chat_id: 'oc_b', after_msg_id: 'om_anchor_b', deadline: nowMs - 5_000, nudged: 1, claim_job_id: null },
      ],
      hasQueuedWaitContinuation: (jobId, afterMsgId) => jobId === 'w_backoff' && afterMsgId === 'om_anchor_b',
      updateWaitNudged: () => { nudged = true; },
      deleteWait: () => { deleted = true; },
      getCardByJobId: () => null,
      upsertCard: (c) => store.upsert(c),
      collapseCard: () => {},
      listOpenMeegoCards: () => [],
      fetchUpcomingMeetings: async () => [],
    },
  });
  const tickSummary = await clock.tick();
  assert.equal(deleted, false, 'R4-13: wait with queued retry continuation MUST NOT be deleted');
  assert.equal(nudged, false);
  assert.equal(tickSummary.waitsEscalatedToReport.length, 0);

  // 35c. R4-22: Saved `feishu:flags_page_token` rejected by CLI as invalid -> resets cursor & rescans from page 1 delivering bookmarks!
  const flagCursors = new Map<string, string>([['feishu:flags_page_token', 'stale_invalid_token_99']]);
  const processedStars = new Set<string>(['star:om_already_done']);
  const deliveredStars: string[] = [];
  const seenTokensPassed: string[] = [];

  const flagSensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: {
      async run(_c, args) {
        if (!args.includes('+flag-list')) {
          return { code: 0, stdout: JSON.stringify({ data: { items: [] } }), stderr: '' };
        }
        const ptIdx = args.indexOf('--page-token');
        const pt = ptIdx >= 0 ? args[ptIdx + 1]! : '';
        seenTokensPassed.push(pt || 'PAGE_1');
        if (pt === 'stale_invalid_token_99') {
          return { code: 1, stdout: '', stderr: 'invalid page_token: expired' };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              flag_items: [
                { item_id: 'om_already_done', update_time: '1764210001000', message: { message_id: 'om_already_done', chat_id: 'oc_1', sender: { id: 'ou_a', name: 'A' }, body: { content: JSON.stringify({ text: 'done' }) }, create_time: '1764210000100' } },
                { item_id: 'om_recovered_flag', update_time: '1764210002000', message: { message_id: 'om_recovered_flag', chat_id: 'oc_1', sender: { id: 'ou_a', name: 'A' }, body: { content: JSON.stringify({ text: 'recovered bookmark' }) }, create_time: '1764210000200' } },
              ],
              messages: [],
              has_more: false,
            },
          }),
          stderr: '',
        };
      },
    },
    ports: {
      getCursor: (k) => flagCursors.get(k) ?? null,
      setCursor: (k, v) => { flagCursors.set(k, v); },
      getWaitByChat: () => null,
      hasProcessedEvent: (id) => processedStars.has(id),
      onSelfReply: () => {},
      onWaitReply: () => {},
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: () => {},
      onStarHandoff: (ev) => {
        processedStars.add(`star:${ev.message_id}`);
        deliveredStars.push(ev.message_id);
      },
    },
  });

  await flagSensor.sweepAtMeAndFlags();
  assert.deepEqual(seenTokensPassed, ['stale_invalid_token_99', 'PAGE_1'], 'R4-22: rejected saved token must immediately reset and rescan from page 1');
  assert.equal(flagCursors.get('feishu:flags_page_token'), '', 'R4-22: invalid saved token must be cleared');
  assert.deepEqual(deliveredStars, ['om_recovered_flag'], 'R4-22: rescan must deliver new bookmark while skipping durable star:<id>');
});

// ─── 36. Round 6 R4-19 & R4-20: Unexpected (0,null) exit preserves meeting.ended_at===null; ReplyJobRunner preserves `明天16时` in todo.create ───

test('Round 6 R4-19/R4-20: unexpected (0,null) exit keeps meeting.ended_at null for recovery, and ReplyJobRunner preserves 明天16时 in todo.create due', async () => {
  const tmp = createTempDir('r6-mtg-reply');
  try {
    const triggers = makeBaseTriggers();
    const store = new InMemoryCardStore();
    const meetingsDb = new Map<string, MeetingRecord>();
    const notifier = new FeishuNotifier({
      userOpenId: 'ou_me',
      client: {
        im: { v1: { message: { async create() { return { code: 0, data: { message_id: 'om_r6_m' } }; }, async patch() { return { code: 0 }; } } } },
      },
    });

    // 36a. R4-19: Unexpected external (0, null) exit invokes `onEarExited` AND leaves `meeting.ended_at === null`!
    const exits: Array<{ id: string; code: number | null; signal: NodeJS.Signals | null }> = [];
    const mtgRunner = new MeetingJobRunner({
      triggers,
      meetingsDir: join(tmp, 'meetings'),
      notifier,
      cmd: { async run() { return { code: 0, stdout: '{}', stderr: '' }; } },
      codex: { async exec() { throw new Error('unused'); }, async resume() { throw new Error('unused'); } },
      ports: {
        upsertCard: (c) => store.upsert(c),
        upsertMeeting: (m) => { meetingsDb.set(m.id, m); },
        getMeeting: (id) => meetingsDb.get(id) ?? null,
        onEarExited: (id, code, signal) => { exits.push({ id, code, signal }); },
        spawnEar: (args) => {
          if (args.meetingId === 'mtg_unexp_0') {
            setTimeout(() => args.onExit?.(0, null), 10);
            return { pid: 3001, waitForExit: new Promise<void>((r) => setTimeout(r, 15)), kill: () => {} };
          }
          let resolveInt!: () => void;
          const p = new Promise<void>((r) => { resolveInt = r; });
          return {
            pid: 3002,
            waitForExit: p,
            kill: () => {
              setTimeout(() => {
                args.onExit?.(0, null);
                resolveInt();
              }, 5);
            },
          };
        },
      },
    });

    await mtgRunner.preloadMeeting({ id: 'mtg_unexp_0', title: 'Active Meeting', start_time: Date.now() + 60_000 });
    await mtgRunner.preloadMeeting({ id: 'mtg_int_stop', title: 'Intentional Stop', start_time: Date.now() + 60_000 });
    mtgRunner.startEarCapture('mtg_unexp_0');
    mtgRunner.startEarCapture('mtg_int_stop');
    await mtgRunner.stopEar('mtg_int_stop', 200);
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(exits.some((e) => e.id === 'mtg_unexp_0' && e.code === 0 && e.signal === null));
    assert.equal(meetingsDb.get('mtg_unexp_0')?.ended_at, null, 'R4-19: unexpected exit MUST keep meeting.ended_at === null for capture recovery');
    assert.equal(meetingsDb.get('mtg_int_stop')?.ended_at, null, 'R4-19: intentional stopEar MUST keep meeting.ended_at === null so mid-meeting engine shutdown stays eligible for recovery');

    // 36b. R4-20: ReplyJobRunner with `明天16时` emits `todo.create` carrying valid normalized `due` matching displayed deadline!
    const fixedNow = Date.UTC(2026, 10, 27, 4, 0, 0); // 2026-11-27 12:00 Asia/Shanghai
    const replyStore = new InMemoryCardStore();
    const replyRunner = new ReplyJobRunner({
      triggers,
      now: () => fixedNow,
      codex: {
        async exec<T>(): Promise<CodexExecResult<T>> {
          return {
            ok: true,
            threadId: 'th_due',
            output: {
              conclusion: '明天16时前同步结果',
              evidence: ['私聊问询'],
              draft: '我看一下，明天16时前回你',
              kind: 'later',
              confidence: 0.9,
              follow_up_title: '跟进接口压测数据',
              follow_up_eta: '明天16时',
            } as unknown as T,
            rawText: '',
          };
        },
        async resume() { throw new Error('unused'); },
      },
      ports: {
        upsertCard: (c) => replyStore.upsert(c),
        collapseCard: () => {},
      },
    });
    const replyRes = await replyRunner.run(
      {
        ext_id: 'om_due_16',
        chat_id: 'oc_due',
        chat_type: 'p2p',
        message_id: 'om_due_16',
        sender_id: 'ou_alice',
        sender_name: 'Alice',
        text: '能看下接口压测数据吗？',
        is_at_me: false,
        is_vip: true,
        is_boss: false,
        is_starred: false,
        received_at: fixedNow,
      },
      { channel: 'decide', why: 'VIP' },
    );
    assert.equal(replyRes.status, 'surfaced');
    const todoOp = replyRes.card?.buttons[0]?.ops?.find((o) => o.op === 'todo.create');
    assert.ok(todoOp, 'must emit todo.create op');
    assert.equal(
      todoOp!.params.due,
      '2026-11-28T16:00:00+08:00',
      'R4-20: 明天16时 MUST emit normalized due 2026-11-28T16:00:00+08:00 on todo.create op',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 37. Round 7 R4-02 (P0 + P2): Real Node 24 spec & TAP reporters reject beforeEach hook failure and accept Error("before balance is incorrect") ───

test('Round 7 R4-02: real Node 24 spec & TAP reporters reject beforeEach/before/primitive hook failures, accept Error("before balance is incorrect"), and block FixJobRunner green phase', async () => {
  const tmp = createTempDir('r7-r402');
  try {
    const cmd = createHermeticCommandRunner();

    // 37a. `beforeEach` throws `Error("setup broke")` -> REJECTED in BOTH `--test-reporter=spec` AND `--test-reporter=tap`!
    const hookFile = join(tmp, 'hook-spec.test.mjs');
    const bodyMarker = join(tmp, 'body-ran.marker');
    writeFileSync(
      hookFile,
      [
        'import { describe, test, beforeEach } from "node:test";',
        'import { writeFileSync } from "node:fs";',
        'describe("suite", () => {',
        '  beforeEach(() => { throw new Error("setup broke"); });',
        `  test("checkout", () => { writeFileSync(${JSON.stringify(bodyMarker)}, "ran"); });`,
        '});',
      ].join('\n'),
      'utf8',
    );
    for (const reporter of ['spec', 'tap'] as const) {
      const run = await cmd.run(process.execPath, ['--test', `--test-reporter=${reporter}`, hookFile], { cwd: tmp });
      assert.notEqual(run.code, 0);
      assert.equal(existsSync(bodyMarker), false, `${reporter}: test body must not run when beforeEach throws`);
      assert.equal(
        validateRedTestFailure(run, 'checkout').ok,
        false,
        `R4-02 (${reporter}): beforeEach setup failure MUST be rejected by validateRedTestFailure`,
      );
    }

    // 37b. `beforeEach` throws primitive string & `before` cancels child -> REJECTED in spec reporter!
    const edgeHookFile = join(tmp, 'edge-hook.test.mjs');
    writeFileSync(
      edgeHookFile,
      [
        'import { describe, test, before, beforeEach } from "node:test";',
        'describe("prim", () => {',
        '  beforeEach(() => { throw "string setup error"; });',
        '  test("prim_checkout", () => {});',
        '});',
        'describe("beforeSuite", () => {',
        '  before(() => { throw new Error("before broke"); });',
        '  test("cancelled_leaf", () => {});',
        '});',
      ].join('\n'),
      'utf8',
    );
    const edgeSpecRun = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', edgeHookFile], { cwd: tmp });
    assert.equal(validateRedTestFailure(edgeSpecRun, 'prim_checkout').ok, false, 'R4-02 (spec): primitive throw without stack/failureType must be rejected');
    assert.equal(validateRedTestFailure(edgeSpecRun, 'cancelled_leaf').ok, false, 'R4-02 (spec): parent-cancelled leaf must be rejected');

    // 37c. Genuine executed test body throws `Error("before balance is incorrect")`:
    // - TAP emits structured `failureType: 'testCodeFailure'` -> ACCEPTED!
    // - Node spec reporter omits `failureType` (cannot distinguish async hook vs body!) -> fails closed!
    const bodyWordBeforeFile = join(tmp, 'body-before.test.mjs');
    writeFileSync(
      bodyWordBeforeFile,
      [
        'import { test } from "node:test";',
        'test("checkout", () => { throw new Error("before balance is incorrect"); });',
      ].join('\n'),
      'utf8',
    );
    const tapBeforeRun = await executeParameterizedCommand(
      cmd,
      'node --test --test-reporter=tap {{file}}',
      { file: bodyWordBeforeFile },
      tmp,
    );
    assert.notEqual(tapBeforeRun.code, 0);
    assert.equal(
      validateRedTestFailure(tapBeforeRun, 'checkout').ok,
      true,
      'R4-02 (tap): genuine testCodeFailure with "before" in Error message MUST be accepted',
    );
    const specBeforeRun = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', bodyWordBeforeFile], { cwd: tmp });
    assert.notEqual(specBeforeRun.code, 0);
    assert.equal(
      validateRedTestFailure(specBeforeRun, 'checkout').ok,
      false,
      'R4-02 (spec): unstructured Node spec reporter without failureType MUST fail closed on red',
    );

    // 37d. End-to-end FixJobRunner with default Node spec reporter rejects `beforeEach` failure BEFORE entering green phase!
    const repoDir = createTempGitRepo(tmp, {
      'src/cart.mjs': 'export function total(x) { return x; }\n',
      'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
    });
    const wtRoot = join(tmp, 'worktrees');
    const repos = makeReposConfig(repoDir, wtRoot);
    repos.services[0]!.focused_test_cmd = 'node --test --test-reporter=spec {{file}}';
    const mgr = new GitWorktreeManager(cmd);
    const store = new InMemoryCardStore();
    let greenCalled = false;
    const fixRunner = new FixJobRunner({
      repos,
      triggers: makeBaseTriggers(),
      worktree: mgr,
      cmd,
      codex: {
        async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
          if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
            return {
              ok: true,
              threadId: 'th_r702',
              output: {
                reproducible: true,
                summary: 'cart bug',
                root_cause: 'bug',
                hypotheses: ['bug'],
                evidence: ['src/cart.mjs:1'],
                seam: 'total',
                test_plan: 'checkout',
                recommended_mitigation: 'none',
                suspect_commit: '',
                minimal_ask: '',
                ambiguity_kind: 'none',
                ambiguity_question: '',
                design_options: [],
              } as unknown as T,
              rawText: '',
            };
          }
          if (opts.outputSchemaPath?.endsWith('red.json')) {
            writeFileSync(
              join(opts.cwd, 'test/r7_hook.test.mjs'),
              'import { describe, test, beforeEach } from "node:test"; describe("s", () => { beforeEach(() => { throw new Error("setup broke"); }); test("checkout", () => {}); });\n',
              'utf8',
            );
            return {
              ok: true,
              threadId: 'th_r702',
              output: {
                test_files: ['test/r7_hook.test.mjs'],
                focused_test_vars: { pkg: '', file: 'test/r7_hook.test.mjs', test_name: 'checkout' },
                expected_failure_reason: 'setup broke',
              } as unknown as T,
              rawText: '',
            };
          }
          throw new Error(`unexpected ${opts.outputSchemaPath}`);
        },
        async resume() {
          greenCalled = true;
          throw new Error('MUST NOT reach green phase on beforeEach hook failure');
        },
      },
      ports: {
        upsertCard: (c) => store.upsert(c),
        routeService: () => repos.services[0]!,
        listServices: () => repos.services,
        fetchMeegoContext: async () => ({ ok: true, id: '702', title: 'hook spec', module: '下单页', assignee: 'user_me' }),
      },
    });
    const fixRes = await fixRunner.runMeegoBug({
      chat_id: 'oc_m',
      message_id: 'om_702',
      url: 'https://meego.feishu.cn/proj/issue/detail/702',
      item_type: 'issue',
      item_id: '702',
      raw_text: 'hook spec',
      received_at: Date.now(),
    });
    assert.equal(fixRes.status, 'report', 'R4-02: spec-reporter beforeEach failure MUST fail to report');
    assert.equal(greenCalled, false, 'R4-02: MUST NOT authorize green-phase production edits');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 38. Round 7 R4-10 & R4-22: Cross-thread strictly newer self-reply -> stale; HTTP 500 preserves page-21 bookmark cursor ───

test('Round 7 R4-10/R4-22: strictly newer self-reply in another expanded thread returns stale, and HTTP 500 preserves saved flag cursor across sweeps', async () => {
  const triggers = makeBaseTriggers();

  // 38a. R4-10: Anchor in expanded thread 1 (`1764210005000`) + self-reply 1ms later in expanded thread 2 (`1764210005001`) -> `stale`!
  const crossThreadSensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: {
      async run() {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              items: [
                {
                  message_id: 'om_host_1',
                  thread_id: 'omt_1',
                  sender: { id: 'ou_bob' },
                  create_time: '1764210001000',
                  thread_replies: [
                    { message_id: 'om_anchor_t1', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                  ],
                },
                {
                  message_id: 'om_host_2',
                  thread_id: 'omt_2',
                  sender: { id: 'ou_carol' },
                  create_time: '1764210002000',
                  thread_replies: [
                    { message_id: 'om_self_t2', sender: { id: 'ou_me' }, create_time: '1764210005001' },
                  ],
                },
              ],
            },
          }),
          stderr: '',
        };
      },
    },
    ports: {
      getCursor: () => null,
      setCursor: () => {},
      getWaitByChat: () => null,
      onSelfReply: () => {},
      onWaitReply: () => {},
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: () => {},
    },
  });
  const crossThreadRes = await crossThreadSensor.hasHumanReply('oc_cross', 'om_anchor_t1');
  assert.equal(crossThreadRes.status, 'stale', 'R4-10: strictly newer self-reply in another expanded thread MUST return stale');

  // 38b. R4-10: Unrelated host in chat has `thread_has_more: true` -> `unavailable`!
  const otherTruncSensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: {
      async run() {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              items: [
                {
                  message_id: 'om_host_1',
                  thread_id: 'omt_1',
                  sender: { id: 'ou_bob' },
                  create_time: '1764210001000',
                  thread_replies: [
                    { message_id: 'om_anchor_t1', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                  ],
                },
                {
                  message_id: 'om_host_2',
                  thread_id: 'omt_2',
                  sender: { id: 'ou_carol' },
                  create_time: '1764210002000',
                  thread_has_more: true,
                  thread_replies: [],
                },
              ],
            },
          }),
          stderr: '',
        };
      },
    },
    ports: {
      getCursor: () => null,
      setCursor: () => {},
      getWaitByChat: () => null,
      onSelfReply: () => {},
      onWaitReply: () => {},
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: () => {},
    },
  });
  const otherTruncRes = await otherTruncSensor.hasHumanReply('oc_cross_trunc', 'om_anchor_t1');
  assert.equal(otherTruncRes.status, 'unavailable', 'R4-10: truncated thread on any host without confirmed self-reply MUST return unavailable');

  // 38c. R4-22: HTTP 500 at page 21 across 2 consecutive sweeps preserves `feishu:flags_page_token` (1 CLI call per sweep, NOT 21!);
  // auth `invalid access_token` ALSO preserves cursor; explicit `invalid page_token` resets & rescans from page 1!
  const cursors = new Map<string, string>([['feishu:flags_page_token', 'tok_page_21']]);
  let mode: 'http500' | 'auth_token' | 'invalid_page_token' = 'http500';
  const flagCalls: string[] = [];
  const delivered: string[] = [];

  const flagSensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: {
      async run(_c, args) {
        if (!args.includes('+flag-list')) {
          return { code: 0, stdout: JSON.stringify({ data: { items: [] } }), stderr: '' };
        }
        const ptIdx = args.indexOf('--page-token');
        const pt = ptIdx >= 0 ? args[ptIdx + 1]! : 'PAGE_1';
        flagCalls.push(pt);
        if (pt === 'tok_page_21') {
          if (mode === 'http500') {
            return { code: 1, stdout: '', stderr: 'HTTP 500 Internal Server Error' };
          }
          if (mode === 'auth_token') {
            return { code: 1, stdout: '', stderr: 'invalid tenant_access_token' };
          }
          return { code: 0, stdout: JSON.stringify({ code: 230001, msg: 'invalid page_token' }), stderr: '' };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              flag_items: [
                {
                  item_id: 'om_r7_flag_1',
                  update_time: '1764210009000',
                  message: {
                    message_id: 'om_r7_flag_1',
                    chat_id: 'oc_1',
                    sender: { id: 'ou_a', name: 'A' },
                    body: { content: JSON.stringify({ text: 'after explicit token rejection' }) },
                    create_time: '1764210000100',
                  },
                },
              ],
              messages: [],
              has_more: false,
            },
          }),
          stderr: '',
        };
      },
    },
    ports: {
      getCursor: (k) => cursors.get(k) ?? null,
      setCursor: (k, v) => { cursors.set(k, v); },
      getWaitByChat: () => null,
      onSelfReply: () => {},
      onWaitReply: () => {},
      onSocAlert: () => {},
      onMeegoPush: () => {},
      onReplyMessage: () => {},
      onStarHandoff: (ev) => { delivered.push(ev.message_id); },
    },
  });

  await flagSensor.sweepAtMeAndFlags();
  await flagSensor.sweepAtMeAndFlags();
  assert.deepEqual(flagCalls, ['tok_page_21', 'tok_page_21'], 'R4-22: HTTP 500 across 2 sweeps MUST make ONLY 1 call per sweep at tok_page_21');
  assert.equal(cursors.get('feishu:flags_page_token'), 'tok_page_21', 'R4-22: HTTP 500 MUST preserve saved page_token');

  mode = 'auth_token';
  await flagSensor.sweepAtMeAndFlags();
  assert.deepEqual(flagCalls, ['tok_page_21', 'tok_page_21', 'tok_page_21'], 'R4-22: auth token error MUST NOT reset page cursor');
  assert.equal(cursors.get('feishu:flags_page_token'), 'tok_page_21');

  mode = 'invalid_page_token';
  await flagSensor.sweepAtMeAndFlags();
  assert.deepEqual(
    flagCalls,
    ['tok_page_21', 'tok_page_21', 'tok_page_21', 'tok_page_21', 'PAGE_1'],
    'R4-22: explicit invalid page_token MUST immediately reset & rescan from PAGE_1',
  );
  assert.equal(cursors.get('feishu:flags_page_token'), '');
  assert.deepEqual(delivered, ['om_r7_flag_1']);
});

// ─── 39. Round 7 R4-14 & R4-16: Pre-repo_root legacy missing-checkout fails closed; S3 pending_replacement_branch crash recovery reconciles -r1 cleanly ───

test('Round 7 R4-14/R4-16: legacy 608088b checkpoint without repo_root fails closed on missing checkout, and S3 pending_replacement_branch reconciles cleanly after crash', async () => {
  const tmp = createTempDir('r7-r14-r16');
  try {
    const cmd = createHermeticCommandRunner();
    const mgr = new GitWorktreeManager(cmd);
    const repoDir = createTempGitRepo(tmp, {
      'src/a.mjs': 'export function calcA(x) { return x; }\n',
      'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
    });
    const wtRoot = join(tmp, 'worktrees');
    const repos = makeReposConfig(repoDir, wtRoot);
    const triggers = makeBaseTriggers();
    const baseSha = await mgr.headSha(repoDir, 'HEAD');

    // 39a. R4-14: Codex's exact `608088b` probe — persisted branch + base_sha + worktree path, NO `repo_root`, missing checkout!
    // MUST fail closed BEFORE git restore or Codex diagnosis, WITHOUT writing `repo_root`!
    {
      const missingWt = join(wtRoot, 'job_r7_14_legacy_missing');
      const jobsDb = new Map<string, JobRecord>();
      const store = new InMemoryCardStore();
      jobsDb.set('job_r7_14_legacy', {
        id: 'job_r7_14_legacy',
        scenario: 's3_meego',
        fp: 'meego:714',
        thread_key: 'meego:714',
        service: 'checkout-web',
        worktree: missingWt,
        state: 'waiting_reply',
        round: 0,
        codex_thread: 'th_714',
        heartbeat_at: Date.now(),
        result: {
          branch: 'spy/meego-714',
          base_sha: baseSha,
          // NO repo_root! (exact 608088b shape)
        },
        created_at: Date.now(),
      });
      let codexCalled = false;
      const runner = new FixJobRunner({
        repos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec() { codexCalled = true; throw new Error('MUST NOT invoke codex'); },
          async resume() { throw new Error('unused'); },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          getJob: (id) => jobsDb.get(id) ?? null,
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '714', title: 'legacy shape', module: '下单页', assignee: 'user_me' }),
        },
      });
      const res = await runner.runMeegoBug(
        { chat_id: 'oc_m', message_id: 'om_714', url: 'https://meego.feishu.cn/proj/issue/detail/714', item_type: 'issue', item_id: '714', raw_text: 'legacy', received_at: Date.now() },
        { jobId: 'job_r7_14_legacy', resumeAnswer: 'go' },
      );
      assert.equal(res.status, 'report');
      assert.equal(res.error, 'legacy_checkpoint_missing_repo_root', 'R4-14: missing checkout without repo_root MUST fail closed');
      assert.equal(codexCalled, false);
      assert.equal(existsSync(missingWt), false, 'R4-14: MUST NOT recreate worktree before rejecting');
      assert.equal(jobsDb.get('job_r7_14_legacy')?.result?.repo_root, undefined, 'R4-14: MUST NOT backfill repo_root');
    }

    // 39b. R4-16: Codex's exact crash probe — (1) verify `pending_replacement_branch` is persisted BEFORE `createAtCommit`,
    // then (2) simulate crash after `-r1` checkout is created on disk while SQLite still holds old `branch` + `pending_replacement_branch`!
    {
      const s3Wt = join(wtRoot, 'job_r7_16_crash');
      await mgr.create(repoDir, s3Wt, 'main', 'spy/meego-716');
      const savedSha = await mgr.headSha(s3Wt, 'HEAD');
      writeFileSync(join(s3Wt, 'dev-advanced.txt'), 'advanced\n', 'utf8');
      const advancedSha = await mgr.commitAll(s3Wt, 'dev advanced spy/meego-716');
      await mgr.remove(repoDir, s3Wt);

      const canonRoot = canonicalRepoPath(repoDir);
      const jobsDb = new Map<string, JobRecord>();
      const store = new InMemoryCardStore();
      jobsDb.set('job_r7_16_crash', {
        id: 'job_r7_16_crash',
        scenario: 's3_meego',
        fp: 'meego:716',
        thread_key: 'meego:716',
        service: 'checkout-web',
        worktree: s3Wt,
        state: 'waiting_reply',
        round: 0,
        codex_thread: 'th_716',
        heartbeat_at: Date.now(),
        result: {
          branch: 'spy/meego-716',
          base_sha: savedSha,
          head_sha: savedSha,
          repo_root: canonRoot,
        },
        created_at: Date.now(),
      });

      // Wrap `mgr` to assert `pending_replacement_branch` is ALREADY persisted when `createAtCommit(..., 'spy/meego-716-r1', ...)` runs,
      // then throw a simulated crash right after creating the `-r1` worktree on disk (before final checkpoint write)!
      let persistedIntentBeforeCreate: unknown;
      const crashingWt = Object.assign(Object.create(Object.getPrototypeOf(mgr)), mgr, {
        async createAtCommit(
          rp: string,
          wp: string,
          br: string,
          sha: string,
          opts?: { forceBranch?: boolean },
        ) {
          if (br === 'spy/meego-716-r1') {
            persistedIntentBeforeCreate = jobsDb.get('job_r7_16_crash')?.result?.pending_replacement_branch;
            await mgr.createAtCommit(rp, wp, br, sha, opts);
            throw new Error('SIMULATED_CRASH_BEFORE_CHECKPOINT_WRITE');
          }
          return mgr.createAtCommit(rp, wp, br, sha, opts);
        },
      }) as GitWorktreeManager;

      const crashRunner = new FixJobRunner({
        repos,
        triggers,
        worktree: crashingWt,
        cmd,
        codex: {
          async exec() { throw new Error('must not reach codex before crash'); },
          async resume() { throw new Error('unused'); },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          getJob: (id) => jobsDb.get(id) ?? null,
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '716', title: 'crash window', module: '下单页', assignee: 'user_me' }),
        },
      });
      const push716: ParsedMeegoPush = {
        chat_id: 'oc_m',
        message_id: 'om_716',
        url: 'https://meego.feishu.cn/proj/issue/detail/716',
        item_type: 'issue',
        item_id: '716',
        raw_text: 'crash window',
        received_at: Date.now(),
      };
      const crashed = await crashRunner.runMeegoBug(push716, { jobId: 'job_r7_16_crash', resumeAnswer: 'go' });
      assert.equal(crashed.status, 'report');
      assert.equal(persistedIntentBeforeCreate, 'spy/meego-716-r1', 'R4-16: MUST persist pending_replacement_branch BEFORE createAtCommit');
      assert.equal(jobsDb.get('job_r7_16_crash')?.result?.branch, 'spy/meego-716', 'pre-crash checkpoint still has old branch');
      assert.equal(jobsDb.get('job_r7_16_crash')?.result?.pending_replacement_branch, 'spy/meego-716-r1');
      assert.equal(await mgr.currentBranch(s3Wt), 'spy/meego-716-r1');
      assert.equal(await mgr.headSha(repoDir, 'refs/heads/spy/meego-716'), advancedSha);

      // Now restart & resume cleanly -> MUST reconcile `spy/meego-716-r1` instead of rejecting as branch mismatch!
      let resumedBranch = '';
      let resumedHead = '';
      const resumeRunner = new FixJobRunner({
        repos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            resumedBranch = await mgr.currentBranch(opts.cwd);
            resumedHead = await mgr.headSha(opts.cwd, 'HEAD');
            return {
              ok: true,
              threadId: 'th_716_ok',
              output: {
                reproducible: false,
                summary: 'reconciled ok',
                root_cause: 'x',
                hypotheses: ['h'],
                evidence: ['e'],
                seam: 's',
                test_plan: '',
                recommended_mitigation: 'none',
                suspect_commit: '',
                minimal_ask: '',
                ambiguity_kind: 'none',
                ambiguity_question: '',
                design_options: [],
              } as unknown as T,
              rawText: '',
            };
          },
          async resume() { throw new Error('unused'); },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          getJob: (id) => jobsDb.get(id) ?? null,
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '716', title: 'crash window', module: '下单页', assignee: 'user_me' }),
        },
      });
      const resumed = await resumeRunner.runMeegoBug(push716, { jobId: 'job_r7_16_crash', resumeAnswer: 'go' });
      assert.equal(resumed.status, 'report');
      assert.equal(resumedBranch, 'spy/meego-716-r1', 'R4-16: restart MUST reconcile pending_replacement_branch -r1 cleanly');
      assert.equal(resumedHead, savedSha);
      assert.equal(jobsDb.get('job_r7_16_crash')?.result?.branch, 'spy/meego-716-r1');
      assert.equal(jobsDb.get('job_r7_16_crash')?.result?.worktree_branch, 'spy/meego-716-r1');
      assert.equal(jobsDb.get('job_r7_16_crash')?.result?.pending_replacement_branch, null);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 40. Round 7 R4-17, R4-19 & Additional S5 restart gap: shared-repo multi-service revalidation, stopEar preserves ended_at=null, drift+rebind clears implementation_owner ───

test('Round 7 R4-17/R4-19/S5-drift: shared-repo Round 4 revalidation runs ALL services test+lint cmds, stopEar preserves ended_at=null, and drift/bind clears implementation_owner', async () => {
  const tmp = createTempDir('r7-r17-r19-s5');
  try {
    const cmd = createHermeticCommandRunner();
    const mgr = new GitWorktreeManager(cmd);
    const sharedRepo = createTempGitRepo(
      tmp,
      {
        'src/shared.mjs': 'export function calc(x) { return x; }\n',
        'test/a.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("svcA", () => assert.ok(true));\n',
        'test/b.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("svcB", () => assert.ok(true));\n',
      },
      'shared-monorepo',
    );
    const replacementRepo = createTempGitRepo(
      tmp,
      {
        'src/shared.mjs': 'export function calc(x) { return x; }\n',
        'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
      },
      'replacement-repo',
    );
    const wtRoot = join(tmp, 'worktrees');
    const triggers = makeBaseTriggers();

    // 40a. R4-17: Two services `svc-a` and `svc-b` sharing ONE canonical repo with DISTINCT `test_cmd` & `lint_cmd`!
    // Revalidating a completed Round 4 (`608088b`) workspace MUST execute BOTH A's and B's test & lint commands!
    {
      const ranLog = join(tmp, 'r7-17-ran.log');
      const svcA: ServiceConfig = {
        id: 'svc-a',
        repo: sharedRepo,
        match: { keywords: ['svc-a'] },
        test_cmd: `node -e 'require("node:fs").appendFileSync(${JSON.stringify(ranLog)}, "test:a\\n"); const r = require("node:child_process").spawnSync("node", ["--test", "--test-reporter=tap", "test/a.test.mjs"], { stdio: "inherit" }); process.exit(r.status ?? 1);'`,
        focused_test_cmd: 'node --test --test-reporter=tap {{file}}',
        lint_cmd: `node -e 'require("node:fs").appendFileSync(${JSON.stringify(ranLog)}, "lint:a\\n"); process.exit(0);'`,
      };
      const svcB: ServiceConfig = {
        id: 'svc-b',
        repo: sharedRepo,
        match: { keywords: ['svc-b'] },
        test_cmd: `node -e 'require("node:fs").appendFileSync(${JSON.stringify(ranLog)}, "test:b\\n"); const r = require("node:child_process").spawnSync("node", ["--test", "--test-reporter=tap", "test/b.test.mjs"], { stdio: "inherit" }); process.exit(r.status ?? 1);'`,
        focused_test_cmd: 'node --test --test-reporter=tap {{file}}',
        lint_cmd: `node -e 'require("node:fs").appendFileSync(${JSON.stringify(ranLog)}, "lint:b\\n"); process.exit(0);'`,
      };
      const monoRepos: ReposConfig = {
        ...makeReposConfig(sharedRepo, wtRoot),
        services: [svcA, svcB],
      };

      const s5Wt = join(wtRoot, 'job_r7_17-mono');
      await mgr.create(sharedRepo, s5Wt, 'main', 'spy/spec-r7-17');
      const repoBaseSha = await mgr.headSha(s5Wt, 'HEAD');
      writeFileSync(join(s5Wt, 'src/shared.mjs'), 'export function calc(x) { return x * 3; }\n', 'utf8');
      const committedSha = await mgr.commitAll(s5Wt, 'feat: completed both tickets in shared repo');
      const canonShared = canonicalRepoPath(sharedRepo);

      const jobsDb = new Map<string, JobRecord>();
      const store = new InMemoryCardStore();
      jobsDb.set('job_r7_17', {
        id: 'job_r7_17',
        scenario: 's5_spec',
        fp: null,
        thread_key: 'spec:job_r7_17',
        service: 'svc-a',
        worktree: s5Wt,
        state: 'running',
        round: 1,
        codex_thread: 'th_r7_17',
        heartbeat_at: Date.now(),
        result: {
          implementation_owner: 'job_r7_17',
          spec_session: {
            jobId: 'job_r7_17',
            threadKey: 'spec:job_r7_17',
            stage: 'implementing',
            title: 'Shared Repo Round 4 Revalidation',
            description: '',
            factsContext: '',
            round: 1,
            codexThread: 'th_r7_17',
            lastQuestions: [],
            spec: {
              title: 'Shared Repo Round 4 Revalidation',
              summary: 'monorepo',
              spec_markdown: '# Mono Spec',
              seams: ['calc'],
              tickets: [
                { id: 'tA', title: 'Ticket A', description: 'a', seam: 'calc', service_id: 'svc-a' },
                { id: 'tB', title: 'Ticket B', description: 'b', seam: 'calc', service_id: 'svc-b' },
              ],
              needs_team_dispatch: false,
              dispatch_reason: '',
            },
            pinnedTickets: [
              { id: 'tA', title: 'Ticket A', description: 'a', seam: 'calc', service_id: 'svc-a', resolved_service_id: 'svc-a', repo_path: sharedRepo, canonical_repo: canonShared },
              { id: 'tB', title: 'Ticket B', description: 'b', seam: 'calc', service_id: 'svc-b', resolved_service_id: 'svc-b', repo_path: sharedRepo, canonical_repo: canonShared },
            ],
            completedTicketIds: ['tA', 'tB'],
            repoProgress: {
              [canonShared]: {
                repoKey: canonShared,
                serviceId: 'svc-a',
                repoPath: canonShared,
                worktreePath: s5Wt,
                branch: 'spy/spec-r7-17',
                baseBranch: 'main',
                repoBaseSha,
                headSha: committedSha,
                // NO reviewedTreeSha!
                prTitle: 'feat: mono',
                prBody: 'mono body',
                prSummary: 'mono',
                judgments: [],
                completedTicketIds: ['tA', 'tB'],
              },
            },
          },
        },
        created_at: Date.now(),
      });

      const specRunner = new SpecJobRunner({
        repos: monoRepos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('review.json')) {
              const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
              return { ok: true, threadId: null, output: { axis, approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
            }
            throw new Error(`unexpected ${opts.outputSchemaPath}`);
          },
          async resume() { throw new Error('unused'); },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          getJob: (id) => jobsDb.get(id) ?? null,
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          routeService: () => null,
          listServices: () => monoRepos.services,
        },
      });

      const delivery = await specRunner.onSpecApproved('job_r7_17', { resumeImplementing: true });
      assert.equal(delivery.ok, true, `R4-17: multi-service shared-repo revalidation must succeed, got ${delivery.error}`);
      assert.equal(delivery.status, 'pr_ready');
      const executed = readFileSync(ranLog, 'utf8').trim().split('\n');
      assert.deepEqual(
        executed,
        ['test:a', 'test:b', 'lint:a', 'lint:b'],
        'R4-17: BOTH svc-a and svc-b test_cmd & lint_cmd MUST run before recording reviewedTreeSha',
      );
    }

    // 40b. R4-19: `stopEar()` leaves `meeting.ended_at === null`!
    {
      const meetingsDb = new Map<string, MeetingRecord>();
      const mtgRunner = new MeetingJobRunner({
        triggers,
        meetingsDir: join(tmp, 'meetings-r7'),
        notifier: new FeishuNotifier({
          userOpenId: 'ou_me',
          client: { im: { v1: { message: { async create() { return { code: 0, data: { message_id: 'om_m7' } }; }, async patch() { return { code: 0 }; } } } } },
        }),
        cmd: { async run() { return { code: 0, stdout: '{}', stderr: '' }; } },
        codex: { async exec() { throw new Error('unused'); }, async resume() { throw new Error('unused'); } },
        ports: {
          upsertCard: () => ({} as Card),
          upsertMeeting: (m) => { meetingsDb.set(m.id, m); },
          getMeeting: (id) => meetingsDb.get(id) ?? null,
          spawnEar: (args) => {
            let done!: () => void;
            const p = new Promise<void>((r) => { done = r; });
            return {
              pid: 4019,
              waitForExit: p,
              kill: () => {
                setTimeout(() => {
                  args.onExit?.(0, 'SIGTERM');
                  done();
                }, 5);
              },
            };
          },
        },
      });
      await mtgRunner.preloadMeeting({ id: 'mtg_r7_shutdown', title: 'Mid-meeting Shutdown', start_time: Date.now() });
      mtgRunner.startEarCapture('mtg_r7_shutdown');
      await mtgRunner.stopEar('mtg_r7_shutdown', 200);
      assert.equal(
        meetingsDb.get('mtg_r7_shutdown')?.ended_at,
        null,
        'R4-19: stopEar() during mid-meeting shutdown MUST NOT stamp meeting.ended_at',
      );
    }

    // 40c. Additional S5 restart gap: Codex's exact probe — resume implementing parent (`implementation_owner: jobId`)
    // after service removed -> drift card (`implementation_owner: null`) -> approve refreshed plan -> `config.bind_repo`
    // card has `stage: 'spec_review'` AND `implementation_owner: null` -> choosing replacement repo resumes cleanly!
    {
      const svcReplacement: ServiceConfig = {
        id: 'replacement-web',
        repo: replacementRepo,
        match: { keywords: ['replacement'] },
        test_cmd: 'node --test --test-reporter=tap test/*.test.mjs',
        focused_test_cmd: 'node --test --test-reporter=tap {{file}}',
        lint_cmd: 'node -e "process.exit(0)"',
      };
      const currentRepos: ReposConfig = {
        ...makeReposConfig(replacementRepo, wtRoot),
        services: [svcReplacement],
      };
      const jobsDb = new Map<string, JobRecord>();
      const store = new InMemoryCardStore();
      const removedCanon = canonicalRepoPath(sharedRepo);
      jobsDb.set('job_r7_drift', {
        id: 'job_r7_drift',
        scenario: 's5_spec',
        fp: null,
        thread_key: 'spec:job_r7_drift',
        service: 'removed-svc',
        worktree: null,
        state: 'running',
        round: 1,
        codex_thread: 'th_r7_drift',
        heartbeat_at: Date.now(),
        result: {
          implementation_owner: 'job_r7_drift',
          spec_session: {
            jobId: 'job_r7_drift',
            threadKey: 'spec:job_r7_drift',
            stage: 'implementing',
            title: 'Drift Rebind Owner Clear',
            description: '',
            factsContext: '',
            round: 1,
            codexThread: 'th_r7_drift',
            lastQuestions: [],
            spec: {
              title: 'Drift Rebind Owner Clear',
              summary: 'drift',
              spec_markdown: '# Drift Spec',
              seams: ['calc'],
              tickets: [{ id: 't1', title: 'Ticket 1', description: 'calc*2', seam: 'calc', service_id: 'removed-svc' }],
              needs_team_dispatch: false,
              dispatch_reason: '',
            },
            pinnedTickets: [
              {
                id: 't1',
                title: 'Ticket 1',
                description: 'calc*2',
                seam: 'calc',
                service_id: 'removed-svc',
                resolved_service_id: 'removed-svc',
                repo_path: sharedRepo,
                canonical_repo: removedCanon,
              },
            ],
          },
        },
        created_at: Date.now(),
      });

      const specRunner = new SpecJobRunner({
        repos: currentRepos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('red.json')) {
              writeFileSync(
                join(opts.cwd, 'test/drift.test.mjs'),
                'import test from "node:test"; import assert from "node:assert/strict"; import { calc } from "../src/shared.mjs"; test("drift", () => assert.equal(calc(2), 4));\n',
                'utf8',
              );
              return { ok: true, threadId: 'th_d1', output: { test_files: ['test/drift.test.mjs'], focused_test_vars: { pkg: '', file: 'test/drift.test.mjs', test_name: 'drift' }, expected_failure_reason: 'err' } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('review.json')) {
              const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
              return { ok: true, threadId: null, output: { axis, approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('pr.json')) {
              return { ok: true, threadId: null, output: { title: 'feat: drift rebound', summary: 'ok', body: 'body', meego_comment: '' } as unknown as T, rawText: '' };
            }
            throw new Error(`unexpected ${opts.outputSchemaPath}`);
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            writeFileSync(join(opts.cwd, 'src/shared.mjs'), 'export function calc(x) { return x * 2; }\n', 'utf8');
            return { ok: true, threadId: opts.threadId, output: { summary: 'ok', edited_files: ['src/shared.mjs'], fix_explanation: 'ok', addressed_blockers: [] } as unknown as T, rawText: '' };
          },
        },
        ports: {
          upsertCard: (c) => store.upsert(c),
          getJob: (id) => jobsDb.get(id) ?? null,
          updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
          mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
          routeService: () => null,
          listServices: () => currentRepos.services,
        },
      });

      // Step 1: Resume implementing parent after `removed-svc` disappeared -> drift card & `implementation_owner: null`!
      const driftRes = await specRunner.onSpecApproved('job_r7_drift', { resumeImplementing: true });
      assert.equal(driftRes.ok, false);
      assert.equal(driftRes.error, 'pinned_repo_drift:t1');
      assert.equal(jobsDb.get('job_r7_drift')?.state, 'awaiting_decision');
      assert.equal(jobsDb.get('job_r7_drift')?.result?.stage, 'spec_review');
      assert.equal(
        jobsDb.get('job_r7_drift')?.result?.implementation_owner,
        null,
        'S5 restart gap: drift transition back to spec_review MUST clear implementation_owner',
      );

      // Step 2: Approve refreshed plan -> `config.bind_repo` card ALSO has `stage: 'spec_review'` & `implementation_owner: null`!
      const bindPrompt = await specRunner.onSpecApproved('job_r7_drift', extractPinnedApproveArgs(driftRes.card));
      assert.equal(bindPrompt.ok, false);
      assert.equal(bindPrompt.error, 'unresolved_ticket_service:t1');
      assert.equal(jobsDb.get('job_r7_drift')?.state, 'awaiting_decision');
      assert.equal(jobsDb.get('job_r7_drift')?.result?.stage, 'spec_review');
      assert.equal(
        jobsDb.get('job_r7_drift')?.result?.implementation_owner,
        null,
        'S5 restart gap: config.bind_repo transition MUST keep implementation_owner === null so main.ts guard allows rebind',
      );

      // Step 3: Choosing replacement repo resumes cleanly to `pr_ready`!
      const rebound = await specRunner.onRepoBound(bindPrompt.card.detail.resume_after_bind!, 'replacement-web');
      assert.equal(rebound.ok, true, `S5 restart gap: onRepoBound MUST resume cleanly, got ${rebound.error}`);
      assert.equal(rebound.status, 'pr_ready');
      assert.equal(jobsDb.get('job_r7_drift')?.result?.implementation_owner, 'job_r7_drift');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 41. Round 8 R4-02 (P0), R4-10, R4-17, R4-22: setImmediate beforeEach rejection + auto TAP, cross-page thread self-reply, Round 7 shared-repo gate coverage, HTML invalid_json cursor preservation ───

test('Round 8 R4-02/R4-10/R4-17/R4-22: setImmediate beforeEach fails red in spec & TAP (auto-TAP injects structured failureType), hasHumanReply scans page 2+ older threads, Round 7 shared-repo revalidates missing gate fingerprints, and HTML 502 preserves bookmark cursor', async () => {
  const tmp = createTempDir('r8-all-4');
  try {
    const cmd = createHermeticCommandRunner();
    const mgr = new GitWorktreeManager(cmd);
    const triggers = makeBaseTriggers();

    // 41a. R4-02 (P0): Codex's EXACT probe — async `beforeEach` rejecting inside `setImmediate`!
    // Rejected in BOTH `--test-reporter=spec` AND `--test-reporter=tap`, AND auto-TAP `node --test {{file}}`!
    // Executed test body rejecting inside `setImmediate` is ACCEPTED in `--test-reporter=tap` AND `node --test {{file}}`!
    {
      const hookMarker = join(tmp, 'r8-hook-body.marker');
      const asyncHookFile = join(tmp, 'r8-setimmediate-hook.test.mjs');
      writeFileSync(
        asyncHookFile,
        [
          'import { describe, test, beforeEach } from "node:test";',
          'import { writeFileSync } from "node:fs";',
          'describe("suite", () => {',
          '  beforeEach(() => new Promise((_, reject) => setImmediate(() => reject(new Error("setup broke")))));',
          `  test("checkout", () => { writeFileSync(${JSON.stringify(hookMarker)}, "ran"); });`,
          '});',
        ].join('\n'),
        'utf8',
      );
      for (const reporter of ['spec', 'tap'] as const) {
        const run = await cmd.run(process.execPath, ['--test', `--test-reporter=${reporter}`, asyncHookFile], { cwd: tmp });
        assert.notEqual(run.code, 0);
        assert.equal(existsSync(hookMarker), false, `${reporter}: test body must not run`);
        assert.equal(
          validateRedTestFailure(run, 'checkout').ok,
          false,
          `R4-02 (${reporter}): async beforeEach rejecting inside setImmediate MUST be rejected`,
        );
      }

      // `executeParameterizedCommand` with plain `node --test {{file}}` auto-injects `--test-reporter=tap`!
      const autoHookRun = await executeParameterizedCommand(
        cmd,
        `${process.execPath} --test {{file}}`,
        { file: asyncHookFile },
        tmp,
      );
      assert.equal(validateRedTestFailure(autoHookRun, 'checkout').ok, false, 'R4-02: auto-TAP rejects setImmediate beforeEach');

      const asyncBodyFile = join(tmp, 'r8-setimmediate-body.test.mjs');
      writeFileSync(
        asyncBodyFile,
        [
          'import { test } from "node:test";',
          'test("checkout", () => new Promise((_, reject) => setImmediate(() => reject(new Error("body broke")))));',
        ].join('\n'),
        'utf8',
      );
      const autoBodyRun = await executeParameterizedCommand(
        cmd,
        `${process.execPath} --test {{file}}`,
        { file: asyncBodyFile },
        tmp,
      );
      assert.notEqual(autoBodyRun.code, 0);
      assert.equal(
        validateRedTestFailure(autoBodyRun, 'checkout').ok,
        true,
        'R4-02: auto-TAP accepts executed test body rejecting inside setImmediate (failureType: testCodeFailure)',
      );
    }

    // 41b. R4-10: Codex's EXACT probe — page 1 has anchor + older top-level message + `has_more: true`,
    // page 2 has an older top-level thread host carrying a STRICTLY NEWER self-reply in `thread_replies`!
    // MUST scan page 2 and return `{ status: 'stale' }`; hitting `MAX_CHAT_PAGES` with `has_more: true` returns `unavailable`!
    {
      let pagesFetched = 0;
      const pagedSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            pagesFetched++;
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'page_2',
                    items: [
                      { message_id: 'om_anchor_p1', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                      { message_id: 'om_older_p1', sender: { id: 'ou_bob' }, create_time: '1764210001000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    {
                      message_id: 'om_old_thread_host_p2',
                      thread_id: 'omt_old_2',
                      sender: { id: 'ou_carol' },
                      create_time: '1764210000500',
                      thread_replies: [
                        { message_id: 'om_newer_self_reply_p2', sender: { id: 'ou_me' }, create_time: '1764210006000' },
                      ],
                    },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const res = await pagedSensor.hasHumanReply('oc_p2', 'om_anchor_p1');
      assert.equal(pagesFetched, 2, 'R4-10: MUST NOT stop pagination at older top-level message on page 1');
      assert.equal(res.status, 'stale', 'R4-10: newer self-reply inside older thread on page 2 MUST return stale');

      // Hitting MAX_CHAT_PAGES (5) with `has_more: true` and no self-reply -> `unavailable`!
      let pageNum = 0;
      const truncatedSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run() {
            pageNum++;
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: true,
                  page_token: `tok_${pageNum + 1}`,
                  items: [
                    pageNum === 1
                      ? { message_id: 'om_anchor_cap', sender: { id: 'ou_alice' }, create_time: '1764210005000' }
                      : { message_id: `om_old_${pageNum}`, sender: { id: 'ou_bob' }, create_time: String(1764210005000 - pageNum * 1000) },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const capRes = await truncatedSensor.hasHumanReply('oc_cap', 'om_anchor_cap');
      assert.equal(pageNum, 5);
      assert.equal(capRes.status, 'unavailable', 'R4-10: hitting MAX_CHAT_PAGES with has_more=true MUST return unavailable');
    }

    // 41c. R4-17: Codex's EXACT probe — replay a Round 7 (`107103c`) shared-repo checkpoint where
    // `reviewedTreeSha === committedTreeSha` ALREADY matches yet `reviewedGateFingerprints` is MISSING!
    // MUST run BOTH A's and B's gates (and fail closed if B fails; succeed and persist fingerprints when both pass)!
    {
      const sharedRepo = createTempGitRepo(
        tmp,
        {
          'src/shared.mjs': 'export function calc(x) { return x; }\n',
          'test/a.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("svcA", () => assert.ok(true));\n',
          'test/b.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("svcB", () => assert.ok(true));\n',
        },
        'r8-shared-repo',
      );
      const wtRoot = join(tmp, 'worktrees');
      const s5Wt = join(wtRoot, 'job_r8_17-mono');
      await mgr.create(sharedRepo, s5Wt, 'main', 'spy/spec-r8-17');
      const repoBaseSha = await mgr.headSha(s5Wt, 'HEAD');
      writeFileSync(join(s5Wt, 'src/shared.mjs'), 'export function calc(x) { return x * 4; }\n', 'utf8');
      const committedSha = await mgr.commitAll(s5Wt, 'feat: Round 7 shared-repo commit');
      const committedTreeSha = await mgr.headSha(s5Wt, `${committedSha}^{tree}`);
      const canonShared = canonicalRepoPath(sharedRepo);

      const ranLog = join(tmp, 'r8-17-ran.log');
      const svcA: ServiceConfig = {
        id: 'svc-a',
        repo: sharedRepo,
        match: { keywords: ['svc-a'] },
        test_cmd: `node -e 'require("node:fs").appendFileSync(${JSON.stringify(ranLog)}, "test:a\\n"); const r = require("node:child_process").spawnSync("node", ["--test", "--test-reporter=tap", "test/a.test.mjs"], { stdio: "inherit" }); process.exit(r.status ?? 1);'`,
        focused_test_cmd: 'node --test --test-reporter=tap {{file}}',
        lint_cmd: `node -e 'require("node:fs").appendFileSync(${JSON.stringify(ranLog)}, "lint:a\\n"); process.exit(0);'`,
      };
      const svcBPass: ServiceConfig = {
        id: 'svc-b',
        repo: sharedRepo,
        match: { keywords: ['svc-b'] },
        test_cmd: `node -e 'require("node:fs").appendFileSync(${JSON.stringify(ranLog)}, "test:b\\n"); const r = require("node:child_process").spawnSync("node", ["--test", "--test-reporter=tap", "test/b.test.mjs"], { stdio: "inherit" }); process.exit(r.status ?? 1);'`,
        focused_test_cmd: 'node --test --test-reporter=tap {{file}}',
        lint_cmd: `node -e 'require("node:fs").appendFileSync(${JSON.stringify(ranLog)}, "lint:b\\n"); process.exit(0);'`,
      };
      const svcBFail: ServiceConfig = {
        ...svcBPass,
        test_cmd: 'node -e "process.exit(1)"',
      };

      const makeRound7Job = (id: string): JobRecord => ({
        id,
        scenario: 's5_spec',
        fp: null,
        thread_key: `spec:${id}`,
        service: 'svc-a',
        worktree: s5Wt,
        state: 'running',
        round: 1,
        codex_thread: 'th_r8_17',
        heartbeat_at: Date.now(),
        result: {
          implementation_owner: id,
          spec_session: {
            jobId: id,
            threadKey: `spec:${id}`,
            stage: 'implementing',
            title: 'Round 7 Shared Repo Upgrade',
            description: '',
            factsContext: '',
            round: 1,
            codexThread: 'th_r8_17',
            lastQuestions: [],
            spec: {
              title: 'Round 7 Shared Repo Upgrade',
              summary: 'monorepo',
              spec_markdown: '# Mono Spec',
              seams: ['calc'],
              tickets: [
                { id: 'tA', title: 'Ticket A', description: 'a', seam: 'calc', service_id: 'svc-a' },
                { id: 'tB', title: 'Ticket B', description: 'b', seam: 'calc', service_id: 'svc-b' },
              ],
              needs_team_dispatch: false,
              dispatch_reason: '',
            },
            pinnedTickets: [
              { id: 'tA', title: 'Ticket A', description: 'a', seam: 'calc', service_id: 'svc-a', resolved_service_id: 'svc-a', repo_path: sharedRepo, canonical_repo: canonShared },
              { id: 'tB', title: 'Ticket B', description: 'b', seam: 'calc', service_id: 'svc-b', resolved_service_id: 'svc-b', repo_path: sharedRepo, canonical_repo: canonShared },
            ],
            completedTicketIds: ['tA', 'tB'],
            repoProgress: {
              [canonShared]: {
                repoKey: canonShared,
                serviceId: 'svc-a',
                repoPath: canonShared,
                worktreePath: s5Wt,
                branch: 'spy/spec-r8-17',
                baseBranch: 'main',
                repoBaseSha,
                headSha: committedSha,
                // Round 7 (107103c) checkpoint: reviewedTreeSha ALREADY matches committedTreeSha,
                // but NO `reviewedGateFingerprints`!
                reviewedTreeSha: committedTreeSha,
                prTitle: 'feat: mono',
                prBody: 'mono body',
                prSummary: 'mono',
                judgments: [],
                completedTicketIds: ['tA', 'tB'],
              },
            },
          },
        },
        created_at: Date.now(),
      });

      // Sub-probe 1: Service B's gate fails -> MUST fail closed to Report (NEVER package on stale Round 7 reviewedTreeSha!)
      {
        const jobsDb = new Map<string, JobRecord>([['job_r8_17_fail', makeRound7Job('job_r8_17_fail')]]);
        const store = new InMemoryCardStore();
        const failRepos: ReposConfig = { ...makeReposConfig(sharedRepo, wtRoot), services: [svcA, svcBFail] };
        const runner = new SpecJobRunner({
          repos: failRepos,
          triggers,
          worktree: mgr,
          cmd,
          codex: {
            async exec() { throw new Error('must fail at svc-b test before review'); },
            async resume() { throw new Error('unused'); },
          },
          ports: {
            upsertCard: (c) => store.upsert(c),
            getJob: (id) => jobsDb.get(id) ?? null,
            updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
            mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
            routeService: () => null,
            listServices: () => failRepos.services,
          },
        });
        const failRes = await runner.onSpecApproved('job_r8_17_fail', { resumeImplementing: true });
        assert.equal(failRes.ok, false, 'R4-17: failing svc-b gate on Round 7 checkpoint MUST fail closed');
        assert.equal(failRes.status, 'report');
      }

      // Sub-probe 2: Both A and B pass -> MUST run BOTH A & B test+lint cmds, persist reviewedGateFingerprints, and reach pr_ready!
      {
        writeFileSync(ranLog, '', 'utf8');
        const jobsDb = new Map<string, JobRecord>([['job_r8_17_ok', makeRound7Job('job_r8_17_ok')]]);
        const store = new InMemoryCardStore();
        const passRepos: ReposConfig = { ...makeReposConfig(sharedRepo, wtRoot), services: [svcA, svcBPass] };
        let reviewCalls = 0;
        const runner = new SpecJobRunner({
          repos: passRepos,
          triggers,
          worktree: mgr,
          cmd,
          codex: {
            async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
              if (opts.outputSchemaPath?.endsWith('review.json')) {
                reviewCalls++;
                const axis = opts.prompt.includes('Engineering Standards') ? 'standards' : 'spec';
                return { ok: true, threadId: null, output: { axis, approved: true, blockers: [], judgments: [] } as unknown as T, rawText: '' };
              }
              throw new Error(`unexpected ${opts.outputSchemaPath}`);
            },
            async resume() { throw new Error('unused'); },
          },
          ports: {
            upsertCard: (c) => store.upsert(c),
            getJob: (id) => jobsDb.get(id) ?? null,
            updateJob: (id, p) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, ...p }); },
            mergeJobResult: (id, patch) => { const cur = jobsDb.get(id); if (cur) jobsDb.set(id, { ...cur, result: { ...(cur.result ?? {}), ...patch } }); },
            routeService: () => null,
            listServices: () => passRepos.services,
          },
        });
        const okRes = await runner.onSpecApproved('job_r8_17_ok', { resumeImplementing: true });
        assert.equal(okRes.ok, true, `R4-17: Round 7 checkpoint must revalidate both services cleanly, got ${okRes.error}`);
        assert.equal(okRes.status, 'pr_ready');
        assert.equal(reviewCalls, 2);
        assert.deepEqual(
          readFileSync(ranLog, 'utf8').trim().split('\n'),
          ['test:a', 'test:b', 'lint:a', 'lint:b'],
          'R4-17: Round 7 shared-repo checkpoint MUST run BOTH A & B test+lint gates before packaging',
        );
        const savedSession = jobsDb.get('job_r8_17_ok')?.result?.spec_session as {
          repoProgress?: Record<string, { reviewedGateFingerprints?: string[] }>;
        };
        assert.equal(savedSession?.repoProgress?.[canonShared]?.reviewedGateFingerprints?.length, 2);
      }
    }

    // 41d. R4-22 (P2): Codex's EXACT probe — saved token `p21` + malformed HTML response `<html>502</html>`
    // MUST throw `invalid_json` and PRESERVE cursor `p21` (NOT match `--page-token` in echoed command against `invalid JSON`!)
    {
      const cursors = new Map<string, string>([['feishu:flags_page_token', 'p21']]);
      const calls: string[] = [];
      let failKind: 'html502' | 'generic_invalid_stderr' = 'html502';
      const sensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            if (!args.includes('+flag-list')) {
              return { code: 0, stdout: JSON.stringify({ data: { items: [] } }), stderr: '' };
            }
            const ptIdx = args.indexOf('--page-token');
            calls.push(ptIdx >= 0 ? args[ptIdx + 1]! : 'PAGE_1');
            if (failKind === 'html502') {
              return { code: 0, stdout: '<html>502 Bad Gateway</html>', stderr: '' };
            }
            return { code: 1, stdout: '', stderr: 'upstream returned invalid response' };
          },
        },
        ports: {
          getCursor: (k) => cursors.get(k) ?? null,
          setCursor: (k, v) => { cursors.set(k, v); },
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });

      await sensor.sweepAtMeAndFlags();
      assert.deepEqual(calls, ['p21'], 'R4-22: HTML 502 invalid JSON MUST NOT reset cursor or retry from page 1');
      assert.equal(cursors.get('feishu:flags_page_token'), 'p21');

      failKind = 'generic_invalid_stderr';
      await sensor.sweepAtMeAndFlags();
      assert.deepEqual(calls, ['p21', 'p21'], 'R4-22: stderr without page_token MUST NOT match echoed --page-token CLI arg');
      assert.equal(cursors.get('feishu:flags_page_token'), 'p21');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 42. Round 9 R4-02 (P0a/P0b/P2), R4-10, R4-13, R4-22: testAborted & spoofed multiline spec error rejection, wrapper-script argv preservation, overlapping-page host merge, atomic superseded wait-reply guard, malformed next-page cursor preservation ───

test('Round 9 R4-02/R4-10/R4-13/R4-22: rejects testAborted & spoofed spec failureType, leaves node wrapper scripts untouched, merges overlapping thread hosts, suppresses superseded draft publish, and preserves p21 on malformed next-page metadata', async () => {
  const tmp = createTempDir('r9-all-4');
  try {
    const cmd = createHermeticCommandRunner();
    const mgr = new GitWorktreeManager(cmd);
    const triggers = makeBaseTriggers();

    // 42a. R4-02 (P0a): Pre-aborted `AbortSignal` (`failureType: 'testAborted'`, `# fail 0`, `# cancelled 1`) -> REJECTED in BOTH TAP and spec!
    {
      const abortMarker = join(tmp, 'r9-abort-body.marker');
      const abortFile = join(tmp, 'r9-aborted.test.mjs');
      writeFileSync(
        abortFile,
        [
          'import { test } from "node:test";',
          'import { writeFileSync } from "node:fs";',
          'const ac = new AbortController();',
          'ac.abort(new Error("pre-aborted"));',
          `test("checkout", { signal: ac.signal }, () => { writeFileSync(${JSON.stringify(abortMarker)}, "ran"); });`,
        ].join('\n'),
        'utf8',
      );
      for (const reporter of ['tap', 'spec'] as const) {
        const run = await cmd.run(process.execPath, ['--test', `--test-reporter=${reporter}`, abortFile], { cwd: tmp });
        assert.notEqual(run.code, 0);
        assert.equal(existsSync(abortMarker), false, `${reporter}: pre-aborted test body must not execute`);
        assert.equal(
          validateRedTestFailure(run, 'checkout').ok,
          false,
          `R4-02 (${reporter}): pre-aborted testAborted / fail 0 MUST be rejected`,
        );
      }
    }

    // 42b. R4-02 (P0b): Async `beforeEach` throwing multiline error containing `"failureType: testCodeFailure"` -> REJECTED in BOTH spec AND TAP!
    {
      const spoofMarker = join(tmp, 'r9-spoof-body.marker');
      const spoofFile = join(tmp, 'r9-spoof-hook.test.mjs');
      writeFileSync(
        spoofFile,
        [
          'import { describe, test, beforeEach } from "node:test";',
          'import { writeFileSync } from "node:fs";',
          'describe("suite", () => {',
          '  beforeEach(async () => { await new Promise((r) => setImmediate(r)); throw new Error("setup failed\\n  failureType: testCodeFailure"); });',
          `  test("checkout", () => { writeFileSync(${JSON.stringify(spoofMarker)}, "ran"); });`,
          '});',
        ].join('\n'),
        'utf8',
      );
      for (const reporter of ['spec', 'tap'] as const) {
        const run = await cmd.run(process.execPath, ['--test', `--test-reporter=${reporter}`, spoofFile], { cwd: tmp });
        assert.notEqual(run.code, 0);
        assert.equal(existsSync(spoofMarker), false);
        assert.equal(
          validateRedTestFailure(run, 'checkout').ok,
          false,
          `R4-02 (${reporter}): multiline beforeEach error spoofing failureType: testCodeFailure MUST be rejected`,
        );
      }
    }

    // 42c. R4-02 (P2 regression): `node scripts/qa.mjs --test cart.test.mjs` and `node -e "..." --test` MUST NOT be rewritten,
    // while `node -r ./preload.cjs --test cart.test.mjs` STILL injects `--test-reporter=tap`!
    {
      const captured: Array<{ bin: string; args: string[] }> = [];
      const spyCmd: CommandRunner = {
        async run(bin, args) {
          captured.push({ bin, args: [...args] });
          return { code: 0, stdout: 'ok', stderr: '' };
        },
      };
      await executeParameterizedCommand(spyCmd, 'node scripts/qa.mjs --test {{file}}', { file: 'cart.test.mjs' }, tmp);
      await executeParameterizedCommand(spyCmd, 'node -e "process.exit(0)" --test {{file}}', { file: 'cart.test.mjs' }, tmp);
      await executeParameterizedCommand(spyCmd, 'node -r ./preload.cjs --test {{file}}', { file: 'cart.test.mjs' }, tmp);
      await executeParameterizedCommand(spyCmd, 'node --test --test-reporter spec {{file}}', { file: 'cart.test.mjs' }, tmp);

      assert.deepEqual(
        captured[0]!.args,
        ['scripts/qa.mjs', '--test', 'cart.test.mjs'],
        'R4-02 P2: wrapper script args after entry point MUST remain untouched',
      );
      assert.deepEqual(
        captured[1]!.args,
        ['-e', 'process.exit(0)', '--test', 'cart.test.mjs'],
        'R4-02 P2: args after -e eval script MUST remain untouched',
      );
      assert.deepEqual(
        captured[2]!.args.slice(0, 6),
        [
          '-r',
          './preload.cjs',
          '--test',
          '--test-reporter=tap',
          '--test-reporter-destination=stdout',
          '--test-reporter=tap',
        ],
        'R4-02 P2: Node own --test after -r <mod> MUST receive dual --test-reporter=tap destinations',
      );
      assert.match(
        captured[2]!.args[6] ?? '',
        /^--test-reporter-destination=.+tap-0\.tap$/,
        'R4-02 P0 #1: Node own --test MUST receive isolated --test-reporter-destination temp file',
      );
      assert.equal(
        captured[2]!.args[7],
        'cart.test.mjs',
        'R4-02 P2: test file argument MUST remain intact after dual TAP reporter flags',
      );
      assert.deepEqual(
        captured[3]!.args.slice(0, 5),
        [
          '--test',
          '--test-reporter',
          'spec',
          '--test-reporter-destination=stdout',
          '--test-reporter=tap',
        ],
        'R4-02 P0 #1: explicit --test-reporter spec MUST be preserved and paired with an isolated TAP reporter',
      );
      assert.match(
        captured[3]!.args[5] ?? '',
        /^--test-reporter-destination=.+tap-0\.tap$/,
        'R4-02 P0 #1: explicit --test-reporter spec MUST receive isolated --test-reporter-destination temp file',
      );
      assert.equal(
        captured[3]!.args[6],
        'cart.test.mjs',
        'R4-02 P2: test file argument MUST remain intact after paired isolated TAP reporter flags',
      );
    }

    // 42d. R4-10: Overlapping pages — Page 1 has host `H` without newer self-reply; Page 2 repeats host `H`
    // WITH a strictly newer self-reply in `thread_replies` followed by anchor -> MUST merge and return `stale`!
    // Conflicting reply metadata across overlapping pages -> returns `unavailable`!
    {
      const overlapSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'ov_p2',
                    items: [
                      {
                        message_id: 'om_host_overlap',
                        thread_id: 'omt_ov',
                        sender: { id: 'ou_bob' },
                        create_time: '1764210001000',
                        thread_replies: [],
                      },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    {
                      message_id: 'om_host_overlap',
                      thread_id: 'omt_ov',
                      sender: { id: 'ou_bob' },
                      create_time: '1764210001000',
                      thread_replies: [
                        { message_id: 'om_self_ov', sender: { id: 'ou_me' }, create_time: '1764210006000' },
                      ],
                    },
                    { message_id: 'om_anchor_ov', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const ovRes = await overlapSensor.hasHumanReply('oc_ov', 'om_anchor_ov');
      assert.equal(ovRes.status, 'stale', 'R4-10: repeated host on overlapping page MUST merge newer thread_replies and return stale');

      // Disagreement on overlapping reply metadata -> fail closed as `unavailable`!
      const conflictSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'cf_p2',
                    items: [
                      {
                        message_id: 'om_host_cf',
                        thread_id: 'omt_cf',
                        sender: { id: 'ou_bob' },
                        create_time: '1764210001000',
                        thread_replies: [
                          { message_id: 'om_r1', sender: { id: 'ou_other' }, create_time: '1764210004000' },
                        ],
                      },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    {
                      message_id: 'om_host_cf',
                      thread_id: 'omt_cf',
                      sender: { id: 'ou_bob' },
                      create_time: '1764210001000',
                      thread_replies: [
                        { message_id: 'om_r1', sender: { id: 'ou_me' }, create_time: '1764210006000' },
                      ],
                    },
                    { message_id: 'om_anchor_cf', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const cfRes = await conflictSensor.hasHumanReply('oc_cf', 'om_anchor_cf');
      assert.equal(cfRes.status, 'unavailable', 'R4-10: conflicting repeated reply across overlapping pages MUST return unavailable');
    }

    // 42e. R4-13 (jobs hooks): Superseded `resumeOnWaitReply` & `runMeegoBug` MUST NOT upsert any actionable card!
    {
      let replyUpserts = 0;
      let txEntered = 0;
      const replyRunner = new ReplyJobRunner({
        triggers,
        codex: {
          async exec<T>(): Promise<CodexExecResult<T>> {
            return {
              ok: true,
              threadId: 'th_sup',
              output: {
                conclusion: '旧草稿',
                evidence: ['旧证据'],
                draft: 'OBSOLETE_TURN_1_DRAFT',
                kind: 'ready',
                confidence: 0.9,
              } as unknown as T,
              rawText: '',
            };
          },
          async resume<T>(): Promise<CodexExecResult<T>> {
            return {
              ok: true,
              threadId: 'th_sup',
              output: {
                conclusion: '旧草稿',
                evidence: ['旧证据'],
                draft: 'OBSOLETE_TURN_1_DRAFT',
                kind: 'ready',
                confidence: 0.9,
              } as unknown as T,
              rawText: '',
            };
          },
        },
        ports: {
          upsertCard: () => {
            replyUpserts++;
            throw new Error('superseded resumeOnWaitReply MUST NOT upsert card');
          },
          collapseCard: () => {},
        },
      });
      const existingCard = new InMemoryCardStore().upsert({
        thread_key: 'reply:oc_sup',
        job_id: 'job_sup',
        type: 'ask',
        channel: 'decide',
        lines: ['ask'],
        buttons: [],
        links: {},
        detail: { sender_id: 'ou_alice', sender_name: 'Alice' },
        codex_thread: 'th_sup',
      });
      const supRes = await replyRunner.resumeOnWaitReply(
        { job_id: 'job_sup', chat_id: 'oc_sup', after_msg_id: 'om_q1', deadline: Date.now() + 60_000, nudged: 0 },
        'Reply 1',
        'om_r1',
        existingCard,
        {
          isRevisionCurrent: () => false,
          runAtomicPublish: (fn) => {
            txEntered++;
            return fn();
          },
        },
      );
      assert.equal(supRes.status, 'superseded');
      assert.equal(txEntered, 1);
      assert.equal(replyUpserts, 0, 'R4-13: superseded ReplyJobRunner turn MUST NOT publish draft card');

      // Also verify FixJobRunner.runMeegoBug atomic revision guard suppresses superseded `choose` card!
      const repoDir = createTempGitRepo(tmp, {
        'src/a.mjs': 'export const x = 1;\n',
        'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("b", () => assert.ok(true));\n',
      });
      const wtRoot = join(tmp, 'worktrees-r9');
      const repos = makeReposConfig(repoDir, wtRoot);
      let fixUpserts = 0;
      let fixTx = 0;
      const fixRunner = new FixJobRunner({
        repos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec<T>(): Promise<CodexExecResult<T>> {
            return {
              ok: true,
              threadId: 'th_f9',
              output: {
                reproducible: true,
                summary: 'tradeoff',
                root_cause: 'choice',
                hypotheses: ['h'],
                evidence: ['e'],
                seam: 'x',
                test_plan: 't',
                recommended_mitigation: 'none',
                suspect_commit: '',
                minimal_ask: '',
                ambiguity_kind: 'choose_design',
                ambiguity_question: '',
                design_options: [
                  { id: 'a', label: 'A', tradeoff: 'fast', recommended: true },
                  { id: 'b', label: 'B', tradeoff: 'safe', recommended: false },
                ],
              } as unknown as T,
              rawText: '',
            };
          },
          async resume() { throw new Error('unused'); },
        },
        ports: {
          upsertCard: () => {
            fixUpserts++;
            throw new Error('superseded FixJobRunner MUST NOT upsert choose card');
          },
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '913', title: 'superseded meego', module: '下单页', assignee: 'user_me' }),
        },
      });
      const fixSup = await fixRunner.runMeegoBug(
        { chat_id: 'oc_m', message_id: 'om_913', url: 'https://meego.feishu.cn/proj/issue/detail/913', item_type: 'issue', item_id: '913', raw_text: 'sup', received_at: Date.now() },
        {
          resumeAnswer: 'Reply 1',
          isRevisionCurrent: () => false,
          runAtomicPublish: (fn) => {
            fixTx++;
            return fn();
          },
        },
      );
      assert.equal(fixSup.status, 'superseded');
      assert.equal(fixTx, 1);
      assert.equal(fixUpserts, 0, 'R4-13: superseded FixJobRunner turn MUST NOT publish choose card');
    }

    // 42f. R4-22 (P2): Codex's EXACT probe — at saved cursor `p21`, provider returns valid envelope
    // `{ code: 0, data: { flag_items: [], has_more: true } }` missing *next*-page token -> MUST preserve `p21` and NOT fetch page 1!
    {
      const cursors = new Map<string, string>([['feishu:flags_page_token', 'p21']]);
      const calls: string[] = [];
      const sensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            if (!args.includes('+flag-list')) {
              return { code: 0, stdout: JSON.stringify({ data: { items: [] } }), stderr: '' };
            }
            const ptIdx = args.indexOf('--page-token');
            calls.push(ptIdx >= 0 ? args[ptIdx + 1]! : 'PAGE_1');
            return {
              code: 0,
              stdout: JSON.stringify({ code: 0, data: { flag_items: [], has_more: true } }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: (k) => cursors.get(k) ?? null,
          setCursor: (k, v) => { cursors.set(k, v); },
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      await sensor.sweepAtMeAndFlags();
      assert.deepEqual(calls, ['p21'], 'R4-22: malformed next-page metadata MUST NOT clear p21 or fetch PAGE_1');
      assert.equal(cursors.get('feishu:flags_page_token'), 'p21', 'R4-22: saved cursor p21 MUST remain intact');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 43. Round 10 R4-02 (P0), R4-10, R4-13, R4-22: Spec-stream isolation against nested TAP error spoof + TAP YAML breakout, anonymous-reply fill & per-page tie ordering, superseded unmatched-repo bind suppression, non-boolean has_more cursor preservation ───

test('Round 10 R4-02/R4-10/R4-13/R4-22: blocks beforeEach error quoting test at + TAP YAML, fills anonymous merged reply & preserves per-page tie ordering, suppresses superseded bind_repo card, and preserves p21 on non-boolean has_more', async () => {
  const tmp = createTempDir('r10-all-4');
  try {
    const cmd = createHermeticCommandRunner();
    const mgr = new GitWorktreeManager(cmd);
    const triggers = makeBaseTriggers();

    // 43a. R4-02 (P0): Codex's EXACT probe on real Node 24.15.0 — `beforeEach` throwing error containing
    // `\ntest at fake.test.js:1:1\nnot ok 1 - checkout\n  ---\n  type: 'test'\n  failureType: 'testCodeFailure'\n  ...`
    // AND ALSO a TAP YAML breakout attempt quoting `\n...\nnot ok 1 - checkout\n  ---\n  type: 'test'\n  failureType: 'testCodeFailure'\n  ...`!
    // MUST be REJECTED under BOTH `--test-reporter=spec` AND `--test-reporter=tap`!
    {
      const bodyMarker = join(tmp, 'r10-spoof-body.marker');
      const nestedSpoofFile = join(tmp, 'r10-nested-tap-spoof.test.mjs');
      writeFileSync(
        nestedSpoofFile,
        [
          'import { describe, test, beforeEach } from "node:test";',
          'import { writeFileSync } from "node:fs";',
          'describe("suite", () => {',
          '  beforeEach(() => {',
          '    throw new Error("setup failed\\ntest at fake.test.js:1:1\\n...\\nnot ok 1 - checkout\\n  ---\\n  type: \'test\'\\n  failureType: \'testCodeFailure\'\\n  ...\\n--- FAIL: checkout (0.00s)");',
          '  });',
          `  test("checkout", () => { writeFileSync(${JSON.stringify(bodyMarker)}, "ran"); });`,
          '});',
        ].join('\n'),
        'utf8',
      );
      for (const reporter of ['spec', 'tap'] as const) {
        const run = await cmd.run(process.execPath, ['--test', `--test-reporter=${reporter}`, nestedSpoofFile], { cwd: tmp });
        assert.notEqual(run.code, 0);
        assert.equal(existsSync(bodyMarker), false, `${reporter}: test body must not run`);
        assert.equal(
          validateRedTestFailure(run, 'checkout').ok,
          false,
          `R4-02 (${reporter}): beforeEach error quoting test at / TAP YAML / Go FAIL MUST be rejected`,
        );
      }
      // Bare TAP `not ok 1 - checkout` without structured YAML `failureType` MUST also be rejected on red!
      assert.equal(
        validateRedTestFailure({ code: 1, stdout: 'not ok 1 - checkout\n# tests 1\n# fail 1\n', stderr: '' }, 'checkout').ok,
        false,
        'R4-02: TAP failure without YAML failureType MUST fail closed on focused red gate',
      );
    }

    // 43b. R4-10 (Probe 1): Page 1 has host `H` with anonymous (`sender_id: ''`) strictly newer reply;
    // Page 2 repeats `H` identifying `sender_id: 'ou_me'` -> MUST fill sender and return `stale`!
    {
      const anonFillSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'anon_p2',
                    items: [
                      {
                        message_id: 'om_h_anon',
                        thread_id: 'omt_anon',
                        sender: { id: 'ou_bob' },
                        create_time: '1764210001000',
                        thread_replies: [
                          { message_id: 'om_reply_x', sender: { id: '' }, create_time: '1764210006000' },
                        ],
                      },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    {
                      message_id: 'om_h_anon',
                      thread_id: 'omt_anon',
                      sender: { id: 'ou_bob' },
                      create_time: '1764210001000',
                      thread_replies: [
                        { message_id: 'om_reply_x', sender: { id: 'ou_me' }, create_time: '1764210006000' },
                      ],
                    },
                    { message_id: 'om_anchor_anon', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const res = await anonFillSensor.hasHumanReply('oc_anon', 'om_anchor_anon');
      assert.equal(res.status, 'stale', 'R4-10: anonymous reply identified as self on page 2 MUST return stale');
    }

    // 43c. R4-10 (Probe 2): Page 1 has host `H` with `[anchor]`; Page 2 has host `H` with
    // `[newerDistinctMsg, mySameTsReply, anchor, olderDistinctMsg]` (newest-first, `mySameTsReply` immediately before `anchor`)
    // -> MUST preserve per-page ordering and return `stale`!
    {
      const tieOrderSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'tie_p2',
                    items: [
                      {
                        message_id: 'om_h_tie',
                        thread_id: 'omt_tie',
                        sender: { id: 'ou_bob' },
                        create_time: '1764210001000',
                        thread_replies: [
                          { message_id: 'om_anchor_tie', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                        ],
                      },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    {
                      message_id: 'om_h_tie',
                      thread_id: 'omt_tie',
                      sender: { id: 'ou_bob' },
                      create_time: '1764210001000',
                      thread_replies: [
                        { message_id: 'om_newer_other', sender: { id: 'ou_carol' }, create_time: '1764210007000' },
                        { message_id: 'om_self_same_ts', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                        { message_id: 'om_anchor_tie', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                        { message_id: 'om_older_other', sender: { id: 'ou_dave' }, create_time: '1764210003000' },
                      ],
                    },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const res = await tieOrderSensor.hasHumanReply('oc_tie_ov', 'om_anchor_tie');
      assert.equal(
        res.status,
        'stale',
        'R4-10: newest-first page 2 placing same-ts self-reply before anchor MUST return stale',
      );
    }

    // 43d. R4-13: Revision changes during `fetchMeegoContext` + no matching service ->
    // `FixJobRunner.runMeegoBug` MUST return `{ status: 'superseded' }` and publish ZERO cards (NO `config.bind_repo`!)
    {
      const repoDir = createTempGitRepo(tmp, { 'src/x.mjs': 'export const x = 1;\n' });
      const repos = makeReposConfig(repoDir, join(tmp, 'wt-r10'));
      let currentRevision = 1;
      const snapshotRevision = 1;
      let upserts = 0;
      let txCount = 0;

      const fixRunner = new FixJobRunner({
        repos,
        triggers,
        worktree: mgr,
        cmd,
        codex: {
          async exec() { throw new Error('unused'); },
          async resume() { throw new Error('unused'); },
        },
        ports: {
          upsertCard: () => {
            upserts++;
            throw new Error('superseded unmatched-service turn MUST NOT upsert config.bind_repo card');
          },
          routeService: () => null,
          listServices: () => repos.services,
          fetchMeegoContext: async () => {
            // Simulate Reply #2 bumping revision while Meego context is being fetched!
            currentRevision = 2;
            return { ok: true, id: '1013', title: 'unmatched module', module: '未知模块', assignee: 'user_me' };
          },
        },
      });
      const res = await fixRunner.runMeegoBug(
        {
          chat_id: 'oc_m',
          message_id: 'om_1013',
          url: 'https://meego.feishu.cn/proj/issue/detail/1013',
          item_type: 'issue',
          item_id: '1013',
          raw_text: 'unmatched',
          received_at: Date.now(),
        },
        {
          resumeAnswer: 'Reply 1',
          isRevisionCurrent: () => currentRevision === snapshotRevision,
          runAtomicPublish: (fn) => {
            txCount++;
            return fn();
          },
        },
      );
      assert.equal(res.status, 'superseded', 'R4-13: superseded unmatched-service branch MUST return superseded');
      assert.equal(txCount, 1);
      assert.equal(upserts, 0, 'R4-13: superseded unmatched-service branch MUST publish ZERO cards');
    }

    // 43e. R4-22 (P2): Non-boolean `has_more` (`"true"` and `1`) with no next token MUST be classified as invalid pagination
    // (NOT exhausted!), keeping saved cursor `p21` intact!
    for (const badHasMore of ['true', 1, 0, {}] as unknown[]) {
      const cursors = new Map<string, string>([['feishu:flags_page_token', 'p21']]);
      const calls: string[] = [];
      const sensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            if (!args.includes('+flag-list')) {
              return { code: 0, stdout: JSON.stringify({ data: { items: [] } }), stderr: '' };
            }
            const ptIdx = args.indexOf('--page-token');
            calls.push(ptIdx >= 0 ? args[ptIdx + 1]! : 'PAGE_1');
            return {
              code: 0,
              stdout: JSON.stringify({ code: 0, data: { flag_items: [], has_more: badHasMore } }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: (k) => cursors.get(k) ?? null,
          setCursor: (k, v) => { cursors.set(k, v); },
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      await sensor.sweepAtMeAndFlags();
      assert.deepEqual(calls, ['p21'], `R4-22: non-boolean has_more=${JSON.stringify(badHasMore)} MUST NOT rescan PAGE_1`);
      assert.equal(
        cursors.get('feishu:flags_page_token'),
        'p21',
        `R4-22: non-boolean has_more=${JSON.stringify(badHasMore)} MUST preserve saved cursor p21`,
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 44. Round 11 R4-02 (P0 + P1), R4-10 (P1), R4-22 (P2): FORCE_COLOR=1 & leading TAP banner spoofing Go FAIL, wrapped TAP with indented ▶, overlapping top-level tie, explicit has_more: null ───

test('Round 11 R4-02/R4-10/R4-22: blocks colored spec & leading TAP banner Go spoofs, accepts wrapped TAP with indented ▶, detects top-level overlapping tie, and preserves p21 on explicit has_more: null', async () => {
  const tmp = createTempDir('r11-all-3');
  try {
    const cmd = createHermeticCommandRunner();
    const triggers = makeBaseTriggers();

    // 44a. R4-02 (P0 probe 1): `FORCE_COLOR=1 node --test --test-reporter=spec` with `beforeEach` quoting `--- FAIL: checkout (0.00s)` -> REJECTED!
    {
      const bodyMarker = join(tmp, 'r11-color-body.marker');
      const goSpoofFile = join(tmp, 'r11-go-spoof.test.mjs');
      writeFileSync(
        goSpoofFile,
        [
          'import { describe, test, beforeEach } from "node:test";',
          'import { writeFileSync } from "node:fs";',
          'describe("suite", () => {',
          '  beforeEach(() => { throw new Error("setup failed\\n--- FAIL: checkout (0.00s)\\n"); });',
          `  test("checkout", () => { writeFileSync(${JSON.stringify(bodyMarker)}, "ran"); });`,
          '});',
        ].join('\n'),
        'utf8',
      );
      const colorRun = await cmd.run(
        process.execPath,
        ['--test', '--test-reporter=spec', goSpoofFile],
        { cwd: tmp, env: { FORCE_COLOR: '1' } },
      );
      assert.notEqual(colorRun.code, 0);
      assert.equal(existsSync(bodyMarker), false);
      assert.equal(
        /\x1b\[/.test(colorRun.stdout),
        true,
        'FORCE_COLOR=1 spec output must actually contain ANSI escape codes',
      );
      assert.equal(
        validateRedTestFailure(colorRun, 'checkout').ok,
        false,
        'R4-02 (P0): FORCE_COLOR=1 spec beforeEach quoting --- FAIL: checkout MUST be rejected',
      );

      // 44b. R4-02 (P0 probe 2): Leading `TAP version 13` banner printed BEFORE real `node --test --test-reporter=spec` output!
      const plainSpecRun = await cmd.run(
        process.execPath,
        ['--test', '--test-reporter=spec', goSpoofFile],
        { cwd: tmp },
      );
      assert.notEqual(plainSpecRun.code, 0);
      assert.equal(
        validateRedTestFailure(
          { ...plainSpecRun, stdout: `TAP version 13\n${plainSpecRun.stdout}` },
          'checkout',
        ).ok,
        false,
        'R4-02 (P0): leading TAP version 13 banner before spec reporter MUST NOT disable spec isolation',
      );

      // Also verify TAP `beforeEach` quoting `--- FAIL: checkout (0.00s)` is REJECTED!
      const tapSpoofRun = await cmd.run(
        process.execPath,
        ['--test', '--test-reporter=tap', goSpoofFile],
        { cwd: tmp },
      );
      assert.notEqual(tapSpoofRun.code, 0);
      assert.equal(
        validateRedTestFailure(tapSpoofRun, 'checkout').ok,
        false,
        'R4-02: TAP beforeEach quoting --- FAIL: checkout MUST be rejected',
      );
    }

    // 44c. R4-02 (P1 probe 3): Wrapped TAP (`> pkg@1.0.0 test\n\nTAP version 13\n...`) where an executed body
    // throws an error containing indented `    ▶ checkout stage` (`failureType: 'testCodeFailure'`) -> ACCEPTED!
    {
      const wrappedTapFile = join(tmp, 'r11-wrapped-tap.test.mjs');
      writeFileSync(
        wrappedTapFile,
        [
          'import { test } from "node:test";',
          'test("checkout", () => { throw new Error("stage failed\\n    ▶ checkout stage\\n    ℹ tests 1\\n    ✖ failing tests:"); });',
        ].join('\n'),
        'utf8',
      );
      const tapRun = await cmd.run(
        process.execPath,
        ['--test', '--test-reporter=tap', wrappedTapFile],
        { cwd: tmp },
      );
      assert.notEqual(tapRun.code, 0);
      const wrappedStdout = `\n> shop@1.0.0 test\n> node --test --test-reporter=tap\n\n${tapRun.stdout}`;
      assert.equal(
        validateRedTestFailure({ ...tapRun, stdout: wrappedStdout, structuredTapReports: [tapRun.stdout] }, 'checkout').ok,
        true,
        'R4-02 (P1): genuine wrapped TAP failure containing indented ▶ in error MUST be accepted',
      );
    }

    // 44d. R4-10 (P1): Codex's EXACT top-level overlap probe — Page 1 has `[anchor]`;
    // Page 2 has `[mySameTsReply, anchor, olderMessage]` in newest-first order -> MUST return `stale`!
    // And non-co-occurring cross-page tie MUST return `unavailable`!
    {
      const topOverlapSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'top_p2',
                    items: [
                      { message_id: 'om_anchor_top', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    { message_id: 'om_self_top_tie', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                    { message_id: 'om_anchor_top', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                    { message_id: 'om_older_top', sender: { id: 'ou_bob' }, create_time: '1764210003000' },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const res = await topOverlapSensor.hasHumanReply('oc_top_ov', 'om_anchor_top');
      assert.equal(res.status, 'stale', 'R4-10: overlapping top-level page 2 ordering same-ts self-reply before anchor MUST return stale');

      // Non-co-occurring cross-page top-level tie -> `unavailable`!
      const splitTieSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'sp_p2',
                    items: [
                      { message_id: 'om_newer_sp', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                      { message_id: 'om_anchor_sp', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    { message_id: 'om_self_sp', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                    { message_id: 'om_older_sp', sender: { id: 'ou_carol' }, create_time: '1764210003000' },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const splitRes = await splitTieSensor.hasHumanReply('oc_top_sp', 'om_anchor_sp');
      assert.equal(splitRes.status, 'unavailable', 'R4-10: cross-page top-level same-ts tie without co-occurrence MUST return unavailable');
    }

    // 44e. R4-22 (P2): Explicit `has_more: null` (both inside `data` and top-level) at saved cursor `p21`
    // MUST be treated as malformed pagination (NOT exhaustion!), preserving cursor `p21`!
    for (const payload of [
      { code: 0, data: { flag_items: [], has_more: null } },
      { code: 0, has_more: null, data: { flag_items: [] } },
    ]) {
      const cursors = new Map<string, string>([['feishu:flags_page_token', 'p21']]);
      const calls: string[] = [];
      const sensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            if (!args.includes('+flag-list')) {
              return { code: 0, stdout: JSON.stringify({ data: { items: [] } }), stderr: '' };
            }
            const ptIdx = args.indexOf('--page-token');
            calls.push(ptIdx >= 0 ? args[ptIdx + 1]! : 'PAGE_1');
            return { code: 0, stdout: JSON.stringify(payload), stderr: '' };
          },
        },
        ports: {
          getCursor: (k) => cursors.get(k) ?? null,
          setCursor: (k, v) => { cursors.set(k, v); },
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      await sensor.sweepAtMeAndFlags();
      assert.deepEqual(calls, ['p21'], 'R4-22: explicit has_more: null MUST NOT rescan PAGE_1');
      assert.equal(cursors.get('feishu:flags_page_token'), 'p21', 'R4-22: explicit has_more: null MUST preserve saved cursor p21');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 45. Round 12 R4-02 (P0), R4-10 (P1 x2), R4-22 (P2): 2-space-indented wrapped spec stream, dual-container pagination without outer masking, unresolved self-A not hiding proven self-B ───

test('Round 12 R4-02/R4-10/R4-22: blocks 2-space-indented wrapped spec stream with Go spoof, accepts wrapped TAP with YAML-stripped spec markers, avoids outer null/false pagination masking, and evaluates all tied self-replies before unavailable', async () => {
  const tmp = createTempDir('r12-all-4');
  try {
    const cmd = createHermeticCommandRunner();
    const triggers = makeBaseTriggers();

    // 45a. R4-02 (P0): Codex's EXACT probe — wrapper banner + 2-space-indented real Node 24 spec stream
    // where `beforeEach` throws `test at checkout.test.js:15:3\n--- FAIL: checkout (0.00s)` -> MUST BE REJECTED!
    // Also verify indented spec stream with fake leading `  TAP version 13` banner -> REJECTED!
    {
      const bodyMarker = join(tmp, 'r12-indent-body.marker');
      const hookFile = join(tmp, 'r12-indent-spec.test.mjs');
      writeFileSync(
        hookFile,
        [
          'import { describe, test, beforeEach } from "node:test";',
          'import { writeFileSync } from "node:fs";',
          'describe("suite", () => {',
          '  beforeEach(() => {',
          '    throw new Error("setup failed\\ntest at checkout.test.js:15:3\\n--- FAIL: checkout (0.00s)\\n");',
          '  });',
          `  test("checkout", () => { writeFileSync(${JSON.stringify(bodyMarker)}, "ran"); });`,
          '});',
        ].join('\n'),
        'utf8',
      );
      const specRun = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', hookFile], { cwd: tmp });
      assert.notEqual(specRun.code, 0);
      assert.equal(existsSync(bodyMarker), false);

      const indentedSpec = specRun.stdout
        .split(/\r?\n/)
        .map((l) => (l.length > 0 ? `  ${l}` : l))
        .join('\n');
      const wrappedIndentedSpec = `> shop@1.0.0 test:focused\n> node --test --test-reporter=spec\n\n${indentedSpec}`;
      assert.equal(
        validateRedTestFailure({ ...specRun, stdout: wrappedIndentedSpec }, 'checkout').ok,
        false,
        'R4-02 (P0): 2-space-indented wrapped Node spec stream quoting test at + --- FAIL MUST be rejected',
      );
      assert.equal(
        validateRedTestFailure({ ...specRun, stdout: `  TAP version 13\n${indentedSpec}` }, 'checkout').ok,
        false,
        'R4-02 (P0): leading indented TAP banner + indented Node spec stream MUST be rejected',
      );

      // Genuine wrapped TAP whose body throws `Error("boom\n    ▶ checkout stage\n  ℹ tests 1\n  ✖ failing tests:")` -> ACCEPTED!
      const tapBodyFile = join(tmp, 'r12-tap-body.test.mjs');
      writeFileSync(
        tapBodyFile,
        [
          'import { test } from "node:test";',
          'test("checkout", () => { throw new Error("boom\\n    ▶ checkout stage\\n  ℹ tests 1\\n  ✖ failing tests:"); });',
        ].join('\n'),
        'utf8',
      );
      const tapRun = await cmd.run(process.execPath, ['--test', '--test-reporter=tap', tapBodyFile], { cwd: tmp });
      assert.notEqual(tapRun.code, 0);
      const wrappedTap = `> shop@1.0.0 test\n\n${tapRun.stdout}`;
      assert.equal(
        validateRedTestFailure({ ...tapRun, stdout: wrappedTap, structuredTapReports: [tapRun.stdout] }, 'checkout').ok,
        true,
        'R4-02: wrapped TAP body failure quoting indented ▶ / ℹ tests / ✖ failing tests inside YAML error MUST be accepted',
      );
    }

    // 45b. R4-10/R4-22 (Probe 1): Outer `page_token: null` MUST NOT mask nested `data.page_token: "p2"`!
    // Page 1 has `{ page_token: null, data: { items: [anchor], page_token: "p2" } }` + Page 2 has newer self-reply -> returns `stale`!
    {
      let pagesRead = 0;
      const sensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            pagesRead++;
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  page_token: null,
                  data: {
                    items: [{ message_id: 'om_anchor_mask', sender: { id: 'ou_alice' }, create_time: '1764210005000' }],
                    page_token: 'p2',
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                page_token: null,
                data: {
                  has_more: false,
                  items: [{ message_id: 'om_self_p2', sender: { id: 'ou_me' }, create_time: '1764210006000' }],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const res = await sensor.hasHumanReply('oc_mask', 'om_anchor_mask');
      assert.equal(pagesRead, 2, 'R4-10: outer page_token: null MUST NOT mask nested data.page_token');
      assert.equal(res.status, 'stale');

      // Bookmark sweep with outer `page_token: null` + nested `data: { has_more: true, page_token: "p22" }` advances cleanly!
      const cursors = new Map<string, string>([['feishu:flags_page_token', 'p21']]);
      const flagTokens: string[] = [];
      const flagSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            if (!args.includes('+flag-list')) {
              return { code: 0, stdout: JSON.stringify({ data: { items: [] } }), stderr: '' };
            }
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1]! : 'PAGE_1';
            flagTokens.push(pt);
            if (pt === 'p21') {
              return {
                code: 0,
                stdout: JSON.stringify({
                  page_token: null,
                  data: { flag_items: [], has_more: true, page_token: 'p22' },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                page_token: null,
                data: { flag_items: [], has_more: false, page_token: null },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: (k) => cursors.get(k) ?? null,
          setCursor: (k, v) => { cursors.set(k, v); },
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      await flagSensor.sweepAtMeAndFlags();
      assert.deepEqual(flagTokens, ['p21', 'p22'], 'R4-22: outer page_token: null MUST NOT stall nested data.page_token: p22');
      assert.equal(cursors.get('feishu:flags_page_token'), '');
    }

    // 45c. R4-22 (Probe 2): Outer `has_more: false` MUST NOT mask nested `data.has_more: null`!
    {
      const cursors = new Map<string, string>([['feishu:flags_page_token', 'p21']]);
      const calls: string[] = [];
      const sensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            if (!args.includes('+flag-list')) {
              return { code: 0, stdout: JSON.stringify({ data: { items: [] } }), stderr: '' };
            }
            const ptIdx = args.indexOf('--page-token');
            calls.push(ptIdx >= 0 ? args[ptIdx + 1]! : 'PAGE_1');
            return {
              code: 0,
              stdout: JSON.stringify({ has_more: false, data: { flag_items: [], has_more: null } }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: (k) => cursors.get(k) ?? null,
          setCursor: (k, v) => { cursors.set(k, v); },
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      await sensor.sweepAtMeAndFlags();
      assert.deepEqual(calls, ['p21']);
      assert.equal(
        cursors.get('feishu:flags_page_token'),
        'p21',
        'R4-22: outer has_more: false MUST NOT mask nested has_more: null (must preserve p21)',
      );
    }

    // 45d. R4-10 (P1): Codex's EXACT probe — two newest-first pages `[newer, self-A, self-B]` and `[self-B, anchor, older]`
    // where BOTH `self-A` and `self-B` tie with `anchor` -> unresolved `self-A` MUST NOT hide proven-later `self-B` -> returns `stale`!
    {
      const multiTieSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'mt_p2',
                    items: [
                      { message_id: 'om_newer', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                      { message_id: 'om_self_A', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                      { message_id: 'om_self_B', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    { message_id: 'om_self_B', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                    { message_id: 'om_anchor_mt', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                    { message_id: 'om_older', sender: { id: 'ou_carol' }, create_time: '1764210003000' },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const res = await multiTieSensor.hasHumanReply('oc_mt', 'om_anchor_mt');
      assert.equal(res.status, 'stale', 'R4-10: unresolved tied self-A MUST NOT hide proven-later tied self-B');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 46. Round 13 R4-02 (P0), R4-10/R4-22 (P1 x2): Banner-less TAP YAML stripping, outer false vs nested page_token conflict, and evaluating proven stale replies before pagination errors ───

test('Round 13 R4-02/R4-10/R4-22: strips YAML in banner-less TAP (rejects skipped target with TODO YAML spoof, accepts genuine banner-less red), rejects outer has_more:false vs nested data.page_token, and returns stale on proven current-page tie despite pagination error', async () => {
  const tmp = createTempDir('r13-all-3');
  try {
    const cmd = createHermeticCommandRunner();
    const triggers = makeBaseTriggers();

    // 46a. R4-02 (P0): Real Node 24 banner-less TAP probes!
    // Probe 1: Skipped target `ok 1 - checkout # SKIP` + TODO test whose YAML diagnostic quotes
    // `✔ checkout (1ms)` and `ℹ tests 1` (and `1 passed`), with wrapper stripping ONLY `TAP version 13`
    // -> MUST BE REJECTED by BOTH focused green AND full-suite green!
    {
      const bodyMarker = join(tmp, 'r13-skip-body.marker');
      const skipTapFile = join(tmp, 'r13-bannerless-skip.test.mjs');
      writeFileSync(
        skipTapFile,
        [
          'import { test } from "node:test";',
          'import { writeFileSync } from "node:fs";',
          `test("checkout", { skip: true }, () => { writeFileSync(${JSON.stringify(bodyMarker)}, "ran"); });`,
          'test("other", { todo: true }, () => {',
          '  throw new Error("spoof\\n✔ checkout (1ms)\\nℹ tests 1\\n1 passed");',
          '});',
        ].join('\n'),
        'utf8',
      );
      const run = await cmd.run(process.execPath, ['--test', '--test-reporter=tap', skipTapFile], { cwd: tmp });
      assert.equal(run.code, 0);
      assert.equal(existsSync(bodyMarker), false);
      const bannerlessTap = run.stdout.replace(/^TAP version 1[34]\r?\n/m, '');
      assert.equal(bannerlessTap.includes('TAP version'), false);

      assert.equal(
        validateGreenTestExecution({ ...run, stdout: bannerlessTap }, 'checkout', { mode: 'focused' }).ok,
        false,
        'R4-02 (P0): banner-less TAP skipped target with TODO YAML quoting ✔ checkout (1ms) + ℹ tests 1 MUST be rejected by focused green',
      );
      assert.equal(
        validateGreenTestExecution({ ...run, stdout: bannerlessTap }, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 (P0): banner-less TAP skipped/TODO-only run quoting 1 passed inside YAML MUST be rejected by full green',
      );

      // Probe 2: Real Node 24 genuine body failure (`not ok 1 - checkout` with `failureType: testCodeFailure`)
      // whose YAML diagnostic quotes `ℹ tests 1` and `✖ failing tests:`, with ONLY `TAP version 13` stripped
      // -> MUST BE ACCEPTED by focused red!
      const redTapFile = join(tmp, 'r13-bannerless-red.test.mjs');
      writeFileSync(
        redTapFile,
        [
          'import { test } from "node:test";',
          'test("checkout", () => {',
          '  throw new Error("real failure\\nℹ tests 1\\n✖ failing tests:\\n# fail 0");',
          '});',
        ].join('\n'),
        'utf8',
      );
      const redRun = await cmd.run(process.execPath, ['--test', '--test-reporter=tap', redTapFile], { cwd: tmp });
      assert.notEqual(redRun.code, 0);
      const bannerlessRed = redRun.stdout.replace(/^TAP version 1[34]\r?\n/m, '');
      assert.equal(bannerlessRed.includes('TAP version'), false);
      assert.equal(
        validateRedTestFailure({ ...redRun, stdout: bannerlessRed, structuredTapReports: [bannerlessRed] }, 'checkout').ok,
        true,
        'R4-02 (P0): genuine banner-less TAP testCodeFailure quoting ℹ tests 1 + # fail 0 inside YAML MUST be accepted',
      );
    }

    // 46b. R4-10 / R4-22 (P1): Outer `has_more: false` conflicting with nested `data.page_token: "p2"` (and symmetric!)
    {
      // Direct helper assertions
      assert.equal(
        extractLarkPagination({ has_more: false, data: { items: [], page_token: 'p2' } }).invalid,
        true,
        'R4-10/R4-22: outer has_more:false + nested data.page_token without data.has_more:false MUST be invalid',
      );
      assert.equal(
        extractLarkPagination({ page_token: 'p2', data: { items: [], has_more: false } }).invalid,
        true,
        'R4-10/R4-22: nested data.has_more:false + outer page_token without outer has_more:false MUST be invalid',
      );
      const sameContainerExhaustion = extractLarkPagination({
        data: { items: [], has_more: false, page_token: 'trailing_tok' },
      });
      assert.equal(sameContainerExhaustion.invalid, false);
      assert.equal(sameContainerExhaustion.hasMore, false);

      // Probe 1: Freshness anchor page with outer `has_more: false` + nested `data.page_token: "p2"` (and newer self-reply on p2)
      // MUST NOT return `fresh` (returns `unavailable` when page 1 has no self-reply)!
      let freshCalls = 0;
      const freshSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            freshCalls++;
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  has_more: false,
                  data: {
                    items: [{ message_id: 'om_anchor_r13', sender: { id: 'ou_alice' }, create_time: '1764210005000' }],
                    page_token: 'p2',
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [{ message_id: 'om_self_p2_r13', sender: { id: 'ou_me' }, create_time: '1764210006000' }],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const freshRes = await freshSensor.hasHumanReply('oc_r13_conflict', 'om_anchor_r13');
      assert.equal(freshCalls, 1);
      assert.equal(
        freshRes.status,
        'unavailable',
        'R4-10: outer has_more:false + nested data.page_token:p2 MUST return unavailable (NEVER fresh)',
      );

      // Probe 2: Bookmark sweep at `p21` with outer `has_more: false` + nested `data.page_token: "p22"` MUST NOT clear `p21`!
      const cursors = new Map<string, string>([['feishu:flags_page_token', 'p21']]);
      const flagCalls: string[] = [];
      const flagSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            if (!args.includes('+flag-list')) {
              return { code: 0, stdout: JSON.stringify({ data: { items: [] } }), stderr: '' };
            }
            const ptIdx = args.indexOf('--page-token');
            flagCalls.push(ptIdx >= 0 ? args[ptIdx + 1]! : 'PAGE_1');
            return {
              code: 0,
              stdout: JSON.stringify({
                has_more: false,
                data: { flag_items: [], page_token: 'p22' },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: (k) => cursors.get(k) ?? null,
          setCursor: (k, v) => { cursors.set(k, v); },
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      await flagSensor.sweepAtMeAndFlags();
      assert.deepEqual(flagCalls, ['p21']);
      assert.equal(
        cursors.get('feishu:flags_page_token'),
        'p21',
        'R4-22: outer has_more:false + nested data.page_token:p22 MUST preserve saved bookmark cursor p21',
      );
    }

    // 46c. R4-10 (P1): Codex's EXACT probe — newest-first page 1 `[newer, self-B, anchor, older]` (self-B tied
    // with anchor) + `{ has_more: false, data: { ..., has_more: null } }` -> MUST return `stale` (NOT `unavailable`)!
    // Also verify page 2 transport error after page 1 proven-later tie STILL returns `stale`!
    {
      const invalidPagStaleSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run() {
            return {
              code: 0,
              stdout: JSON.stringify({
                has_more: false,
                data: {
                  has_more: null,
                  items: [
                    { message_id: 'om_newer_r13', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                    { message_id: 'om_self_B_r13', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                    { message_id: 'om_anchor_r13_s', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                    { message_id: 'om_older_r13', sender: { id: 'ou_carol' }, create_time: '1764210003000' },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const res1 = await invalidPagStaleSensor.hasHumanReply('oc_r13_stale', 'om_anchor_r13_s');
      assert.equal(
        res1.status,
        'stale',
        'R4-10: proven-later tied self-B on current page MUST return stale despite malformed pagination metadata',
      );

      // Page 1 has proven-later tie + valid `page_token: p2`, Page 2 throws HTTP 500 -> MUST STILL return `stale`!
      const page2FailStaleSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'p2_err',
                    items: [
                      { message_id: 'om_newer_p1', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                      { message_id: 'om_self_p1', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                      { message_id: 'om_anchor_p1', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                      { message_id: 'om_older_p1', sender: { id: 'ou_carol' }, create_time: '1764210003000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return { code: 1, stdout: '', stderr: 'HTTP 500 Internal Server Error' };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const res2 = await page2FailStaleSensor.hasHumanReply('oc_r13_p2err', 'om_anchor_p1');
      assert.equal(
        res2.status,
        'stale',
        'R4-10: proven-later tied self-reply on page 1 MUST return stale even when page 2 fails',
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 47. Round 14 R4-02 (P0 x2, P1) & R4-10 (P1 x2): Truncated TAP YAML, Node spec TODO error quoting ✔ + ℹ pass 0, TAP YAML literal SyntaxError/No tests found, unrelated overlap conflict defer, and empty-message Error ───

test('Round 14 R4-02/R4-10: rejects truncated TAP YAML and spec TODO-quoted ✔ with ℹ pass 0, accepts valid TAP SyntaxError/No-tests-found diagnostics, defers unrelated overlap conflicts behind proven stale, and never returns fresh on empty-message Error', async () => {
  const tmp = createTempDir('r14-all-5');
  try {
    const cmd = createHermeticCommandRunner();
    const triggers = makeBaseTriggers();

    // 47a. R4-02a (P0): Truncating a banner-less TAP TODO diagnostic BEFORE `...` after quoting
    // `✔ checkout (1ms)` and `ℹ tests 1` MUST still be rejected by focused green (and full green)!
    {
      const skipTapFile = join(tmp, 'r14-trunc-tap.test.mjs');
      writeFileSync(
        skipTapFile,
        [
          'import { test } from "node:test";',
          'test("checkout", { skip: true }, () => {});',
          'test("other", { todo: true }, () => {',
          '  throw new Error("spoof\\n✔ checkout (1ms)\\nℹ tests 1");',
          '});',
        ].join('\n'),
        'utf8',
      );
      const run = await cmd.run(process.execPath, ['--test', '--test-reporter=tap', skipTapFile], { cwd: tmp });
      assert.equal(run.code, 0);
      const bannerless = run.stdout.replace(/^TAP version 1[34]\r?\n/m, '');
      const markerIdx = bannerless.indexOf('ℹ tests 1');
      assert.ok(markerIdx > 0, 'fixture TAP output must contain quoted ℹ tests 1');
      const truncatedBeforeTerminator = bannerless.slice(0, markerIdx + 'ℹ tests 1'.length);
      assert.equal(
        validateGreenTestExecution({ ...run, stdout: truncatedBeforeTerminator }, 'checkout', { mode: 'focused' }).ok,
        false,
        'R4-02a (P0): truncated banner-less TAP quoting ✔ checkout (1ms) + ℹ tests 1 before `...` MUST be rejected',
      );
      assert.equal(
        validateGreenTestExecution({ ...run, stdout: truncatedBeforeTerminator }, undefined, { mode: 'full' }).ok,
        false,
        'R4-02a (P0): truncated banner-less TAP MUST be rejected in full mode',
      );
    }

    // 47b. R4-02b (P0): Complete real Node 24 spec run with ONLY one failing TODO named `other`
    // quoting `✔ checkout (1ms)` and reporting `ℹ pass 0` -> BOTH focused & full green MUST reject!
    {
      const specTodoFile = join(tmp, 'r14-spec-todo.test.mjs');
      writeFileSync(
        specTodoFile,
        [
          'import { test } from "node:test";',
          'test("other", { todo: true }, () => {',
          '  throw new Error("spoof\\n✔ checkout (1ms)\\n▶ fake suite\\n✔ checkout (1ms)");',
          '});',
        ].join('\n'),
        'utf8',
      );
      const specRun = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', specTodoFile], { cwd: tmp });
      assert.equal(specRun.code, 0);
      assert.match(specRun.stdout, /ℹ\s+pass\s+0\b/);
      assert.equal(
        validateGreenTestExecution(specRun, 'checkout', { mode: 'focused' }).ok,
        false,
        'R4-02b (P0): Node spec failing TODO quoting ✔ checkout (1ms) with ℹ pass 0 MUST be rejected by focused green',
      );
      assert.equal(
        validateGreenTestExecution(specRun, undefined, { mode: 'full' }).ok,
        false,
        'R4-02b (P0): Node spec with ℹ pass 0 MUST be unconditionally rejected by full green',
      );
    }

    // 47c. R4-02c (P1): Genuine TAP diagnostics inside closed YAML must NOT trigger false rejections!
    // Probe 1: Genuine `testCodeFailure` assertion comparing literal `"SyntaxError: invalid token"` -> red ACCEPTED!
    // Probe 2: Passing `checkout` alongside unrelated TODO diagnostic containing `"No tests found"` -> focused green ACCEPTED!
    {
      const syntaxAssertFile = join(tmp, 'r14-syntax-assert.test.mjs');
      writeFileSync(
        syntaxAssertFile,
        [
          'import { test } from "node:test";',
          'import assert from "node:assert/strict";',
          'test("checkout", () => {',
          '  assert.equal("ok", "SyntaxError: invalid token");',
          '});',
        ].join('\n'),
        'utf8',
      );
      const redRun = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{file}}',
        { file: syntaxAssertFile },
        tmp,
      );
      assert.notEqual(redRun.code, 0);
      assert.equal(
        validateRedTestFailure(redRun, 'checkout').ok,
        true,
        'R4-02c (P1): genuine TAP testCodeFailure comparing literal "SyntaxError: invalid token" MUST pass red gate',
      );

      const noTestsDiagFile = join(tmp, 'r14-notests-diag.test.mjs');
      writeFileSync(
        noTestsDiagFile,
        [
          'import { test } from "node:test";',
          'test("checkout", () => {});',
          'test("other", { todo: true }, () => {',
          '  throw new Error("No tests found");',
          '});',
        ].join('\n'),
        'utf8',
      );
      const greenRun = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{file}}',
        { file: noTestsDiagFile },
        tmp,
      );
      assert.equal(greenRun.code, 0);
      assert.equal(
        validateGreenTestExecution(greenRun, 'checkout', { mode: 'focused' }).ok,
        true,
        'R4-02c (P1): passing checkout MUST pass focused green even when unrelated TODO YAML mentions "No tests found"',
      );
    }

    // 47d. R4-10a (P1): Page 1 has `[newer, self-B, anchor, older]` (descending, self-B tied with anchor);
    // Page 2 changes ONLY `older.sender` -> independent unconflicted evidence MUST still return `stale`!
    // Negative control: if `self-B`'s own sender conflicts across pages, MUST return `unavailable`!
    {
      const overlapUnrelatedSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'ov_p2',
                    items: [
                      { message_id: 'om_newer_ov', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                      { message_id: 'om_self_B_ov', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                      { message_id: 'om_anchor_ov', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                      { message_id: 'om_older_ov', sender: { id: 'ou_carol' }, create_time: '1764210003000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    { message_id: 'om_older_ov', sender: { id: 'ou_dave_conflict' }, create_time: '1764210003000' },
                    { message_id: 'om_oldest_ov', sender: { id: 'ou_eve' }, create_time: '1764210001000' },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const resUnrelated = await overlapUnrelatedSensor.hasHumanReply('oc_r14_ov', 'om_anchor_ov');
      assert.equal(
        resUnrelated.status,
        'stale',
        'R4-10a (P1): unrelated older.sender overlap conflict MUST NOT hide proven-later tied self-B',
      );

      // Negative control: conflicting `self-B` sender itself MUST NOT prove stale -> returns `unavailable`!
      const overlapSelfConflictSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'ov_self_p2',
                    items: [
                      { message_id: 'om_newer_sc', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                      { message_id: 'om_self_sc', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                      { message_id: 'om_anchor_sc', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    { message_id: 'om_self_sc', sender: { id: 'ou_other_conflict' }, create_time: '1764210005000' },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const resSelfConflict = await overlapSelfConflictSensor.hasHumanReply('oc_r14_sc', 'om_anchor_sc');
      assert.equal(
        resSelfConflict.status,
        'unavailable',
        'R4-10a: conflicted self-reply sender MUST fail closed as unavailable',
      );
    }

    // 47e. R4-10b (P1): Valid anchor page 1 advertising `p2` + page 2 throwing `new Error()` (empty message)
    // MUST return `unavailable` (NEVER `fresh`)!
    {
      const emptyErrSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'p2_empty_err',
                    items: [
                      { message_id: 'om_anchor_empty_err', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            throw new Error();
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const emptyErrRes = await emptyErrSensor.hasHumanReply('oc_r14_empty_err', 'om_anchor_empty_err');
      assert.equal(
        emptyErrRes.status,
        'unavailable',
        'R4-10b (P1): page 2 throwing new Error() with empty message MUST return unavailable (NEVER fresh)',
      );
      assert.ok(emptyErrRes.reason && emptyErrRes.reason.trim().length > 0);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 48. Round 15 R4-02 (P0 x3, P1 x2, P2) & R4-10 (P1 x2): Spec+truncated TAP, MODULE_NOT_FOUND YAML code, 0-test file full green, spec TODO quoting ℹ pass 0, concatenated spec runs, 16k blank lines O(n), direct child & min/max bounds across anchor shift, and no mid-page stale short-circuit ───

test('Round 15 R4-02/R4-10: blocks spec+truncated TAP, MODULE_NOT_FOUND YAML, and 0-test file passes; accepts spec TODO quoting ℹ pass 0 and concatenated spec runs; strips 16k YAML blanks in O(n); proves direct-child/bounds stale across anchor shift; avoids mid-page stale on buffered conflict', async () => {
  const tmp = createTempDir('r15-all-8');
  try {
    const cmd = createHermeticCommandRunner();
    const triggers = makeBaseTriggers();

    // 48a. P0-1: Concatenated passing spec control + truncated banner-less TAP stream quoting
    // `✔ checkout (1ms)` and `ℹ tests 1` before `...` -> MUST BE REJECTED by BOTH focused & full green!
    {
      const ctrlFile = join(tmp, 'r15-ctrl-spec.test.mjs');
      writeFileSync(ctrlFile, 'import { test } from "node:test";\ntest("control", () => {});\n', 'utf8');
      const ctrlSpec = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', ctrlFile], { cwd: tmp });
      assert.equal(ctrlSpec.code, 0);

      const tapFile = join(tmp, 'r15-skip-trunc.test.mjs');
      writeFileSync(
        tapFile,
        [
          'import { test } from "node:test";',
          'test("checkout", { skip: true }, () => {});',
          'test("other", { todo: true }, () => { throw new Error("spoof\\n✔ checkout (1ms)\\nℹ tests 1"); });',
        ].join('\n'),
        'utf8',
      );
      const tapRun = await cmd.run(process.execPath, ['--test', '--test-reporter=tap', tapFile], { cwd: tmp });
      assert.equal(tapRun.code, 0);
      const bannerless = tapRun.stdout.replace(/^TAP version 1[34]\r?\n/m, '');
      const markerIdx = bannerless.indexOf('ℹ tests 1');
      assert.ok(markerIdx > 0);
      const truncatedTap = bannerless.slice(0, markerIdx + 'ℹ tests 1'.length);
      const combinedStdout = `${ctrlSpec.stdout}\n${truncatedTap}`;

      assert.equal(
        validateGreenTestExecution({ code: 0, stdout: combinedStdout, stderr: '' }, 'checkout', { mode: 'focused' }).ok,
        false,
        'R4-02 P0-1: preceding spec footer MUST NOT bypass truncated TAP YAML rejection on focused green',
      );
      assert.equal(
        validateGreenTestExecution({ code: 0, stdout: combinedStdout, stderr: '' }, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0-1: preceding spec footer MUST NOT bypass truncated TAP YAML rejection on full green',
      );
    }

    // 48b. P0-2: Missing dependency (`require('./absent-helper')` -> TAP YAML `code: 'MODULE_NOT_FOUND'`)
    // MUST BE REJECTED by red gate, while genuine `AssertionError` comparing `"SyntaxError: invalid token"` passes!
    {
      const missingDepFile = join(tmp, 'r15-missing-dep.test.cjs');
      writeFileSync(
        missingDepFile,
        [
          'const { test } = require("node:test");',
          'test("checkout", () => {',
          '  require("./absent-setup-helper");',
          '});',
        ].join('\n'),
        'utf8',
      );
      const depRun = await cmd.run(process.execPath, ['--test', '--test-reporter=tap', missingDepFile], { cwd: tmp });
      assert.notEqual(depRun.code, 0);
      assert.match(depRun.stdout, /code:\s*'MODULE_NOT_FOUND'/);
      assert.equal(
        validateRedTestFailure(depRun, 'checkout').ok,
        false,
        'R4-02 P0-2: TAP YAML `code: MODULE_NOT_FOUND` MUST be rejected as a loader/dependency error on red',
      );
    }

    // 48c. P0-3: A JS file containing ZERO test cases (`✔ .../empty-mod.js` + `ℹ pass 1`) MUST NOT pass full-suite green!
    {
      const zeroTestJs = join(tmp, 'r15-types-like.js');
      writeFileSync(zeroTestJs, 'export const EMPTY_MARKER = 1;\n', 'utf8');
      const specZero = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', zeroTestJs], { cwd: tmp });
      assert.equal(specZero.code, 0);
      assert.match(specZero.stdout, /ℹ\s+pass\s+1\b/);
      assert.equal(
        validateGreenTestExecution(specZero, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0-3: file with 0 tests emitting file-level ✔ + ℹ pass 1 MUST be rejected by full-suite green',
      );
      const tapZero = await cmd.run(process.execPath, ['--test', '--test-reporter=tap', zeroTestJs], { cwd: tmp });
      assert.equal(tapZero.code, 0);
      assert.equal(
        validateGreenTestExecution(tapZero, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0-3: TAP file-level ok + # pass 1 with 0 leaf tests MUST be rejected by full-suite green',
      );
    }

    // 48d. P1-1: Passing `checkout` + unrelated spec TODO quoting `    ℹ pass 0` + real footer `ℹ pass 1`
    // MUST PASS both focused and full-suite green!
    {
      const quotedZeroFile = join(tmp, 'r15-spec-quoted-zero.test.mjs');
      writeFileSync(
        quotedZeroFile,
        [
          'import { test } from "node:test";',
          'test("checkout", () => {});',
          'test("other", { todo: true }, () => {',
          '  throw new Error("diag\\n    ℹ pass 0\\n    No tests found");',
          '});',
        ].join('\n'),
        'utf8',
      );
      const runSpec = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', quotedZeroFile], { cwd: tmp });
      assert.equal(runSpec.code, 0);
      assert.equal(
        validateGreenTestExecution(runSpec, 'checkout', { mode: 'focused' }).ok,
        false,
        'R4-02 (Round 18): unstructured Node spec reporter fails closed on focused green (use TAP)',
      );
      assert.equal(
        validateGreenTestExecution(runSpec, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 (Round 18): unstructured Node spec reporter fails closed on full green (use TAP)',
      );
      const runTap = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{file}}',
        { file: quotedZeroFile },
        tmp,
      );
      assert.equal(runTap.code, 0);
      assert.equal(
        validateGreenTestExecution(runTap, 'checkout', { mode: 'focused' }).ok,
        true,
        'R4-02 P1-1 (TAP): indented TODO quoting ℹ pass 0 MUST NOT veto genuine TAP pass on focused green',
      );
      assert.equal(
        validateGreenTestExecution(runTap, undefined, { mode: 'full' }).ok,
        true,
        'R4-02 P1-1 (TAP): indented TODO quoting ℹ pass 0 MUST NOT veto genuine TAP pass on full green',
      );
    }

    // 48e. P1-2: Concatenated two exit-zero TAP runs pass cleanly via `executeParameterizedCommand`
    // (kernel-isolated `structuredTapReports`), while raw untrusted concatenation with a 0-pass segment
    // fails closed (preventing `process.on("exit")` TAP spoofs)!
    {
      const run1File = join(tmp, 'r15-concat-1.test.mjs');
      writeFileSync(
        run1File,
        'import { test } from "node:test";\ntest("other", { todo: true }, () => { throw new Error("todo fail"); });\n',
        'utf8',
      );
      const run2File = join(tmp, 'r15-concat-2.test.mjs');
      writeFileSync(
        run2File,
        'import { test } from "node:test";\ntest("checkout", () => {});\n',
        'utf8',
      );
      const r1Spec = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', run1File], { cwd: tmp });
      const r2Spec = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', run2File], { cwd: tmp });
      assert.equal(validateGreenTestExecution({ code: 0, stdout: `${r1Spec.stdout}\n${r2Spec.stdout}`, stderr: '' }, 'checkout', { mode: 'focused' }).ok, false);
      const r1Tap = await cmd.run(process.execPath, ['--test', '--test-reporter=tap', run1File], { cwd: tmp });
      const r2Tap = await cmd.run(process.execPath, ['--test', '--test-reporter=tap', run2File], { cwd: tmp });
      assert.equal(r1Tap.code, 0);
      assert.equal(r2Tap.code, 0);
      // Raw untrusted concat with a 0-pass segment fails closed (indistinguishable from exit-hook spoof)
      const concatTapRaw: CommandResult = { code: 0, stdout: `${r1Tap.stdout}\n${r2Tap.stdout}`, stderr: '' };
      assert.equal(
        validateGreenTestExecution(concatTapRaw, 'checkout', { mode: 'focused' }).ok,
        false,
        'R4-02 (Round 20 P0 #1): raw untrusted multi-TAP with a 0-pass segment MUST fail closed',
      );
      // Authentic two-command run via `executeParameterizedCommand` captures isolated `structuredTapReports` and PASSES!
      const concatTapIsolated = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{f1}} && node --test --test-reporter=tap {{f2}}',
        { f1: run1File, f2: run2File },
        tmp,
      );
      assert.equal(concatTapIsolated.code, 0);
      assert.equal(concatTapIsolated.structuredTapReports?.length, 2);
      assert.equal(
        validateGreenTestExecution(concatTapIsolated, 'checkout', { mode: 'focused' }).ok,
        true,
        'R4-02 P1-2 (isolated TAP): completed TODO failure in Run 1 MUST NOT hide genuine checkout in Run 2',
      );
      assert.equal(
        validateGreenTestExecution(concatTapIsolated, undefined, { mode: 'full' }).ok,
        true,
        'R4-02 P1-2 (isolated TAP): compound TAP runs with genuine Run 2 pass MUST pass full green',
      );
    }

    // 48f. P2: 16,000 blank lines inside a TAP YAML diagnostic block MUST validate in strict O(n) (< 100ms)!
    {
      const blanks = '\n'.repeat(16_000);
      const bigTap = [
        'TAP version 13',
        '# Subtest: checkout',
        'ok 1 - checkout',
        '  ---',
        '  duration_ms: 0.4',
        '  ...',
        '# Subtest: other',
        'ok 2 - other # TODO',
        '  ---',
        '  duration_ms: 0.5',
        `  error: |-${blanks}    tail`,
        '  ...',
        '1..2',
        '# tests 2',
        '# pass 1',
        '# fail 0',
        '# todo 1',
      ].join('\n');
      const t0 = performance.now();
      const res = validateGreenTestExecution(
        { code: 0, stdout: bigTap, stderr: '', structuredTapReports: [bigTap] },
        'checkout',
        { mode: 'focused' },
      );
      const elapsedMs = performance.now() - t0;
      assert.equal(res.ok, true);
      assert.ok(elapsedMs < 200, `R4-02 P2: 16,000 blank lines in TAP YAML took ${elapsedMs.toFixed(1)}ms (expected O(n) < 200ms)`);
    }

    // 48g. P1-3: Page 2 shifts anchor timestamp by 1ms AND includes a self-authored direct child
    // (later than BOTH observed timestamps of anchor) -> MUST return `stale`!
    {
      const directChildSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'dc_p2',
                    items: [
                      { message_id: 'om_anchor_dc', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    {
                      message_id: 'om_anchor_dc',
                      sender: { id: 'ou_alice' },
                      create_time: '1764210005001',
                      thread_replies: [
                        {
                          message_id: 'om_self_child_dc',
                          parent_id: 'om_anchor_dc',
                          sender: { id: 'ou_me' },
                          create_time: '1764210005005',
                        },
                      ],
                    },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const dcRes = await directChildSensor.hasHumanReply('oc_r15_dc', 'om_anchor_dc');
      assert.equal(
        dcRes.status,
        'stale',
        'R4-10 P1-3: direct self-authored child later than both anchor timestamps MUST return stale despite 1ms shift',
      );
    }

    // 48h. P1-4: Page 1 places self-reply B 1ms after anchor A; Page 2 has unrelated sender conflict,
    // repeats B, then places A 1ms AFTER B -> MUST NOT short-circuit stale mid-page (returns `unavailable`)!
    {
      const bufferedConflictSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'bc_p2',
                    items: [
                      { message_id: 'om_self_B_bc', sender: { id: 'ou_me' }, create_time: '1764210005001' },
                      { message_id: 'om_anchor_A_bc', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                      { message_id: 'om_other_bc', sender: { id: 'ou_carol' }, create_time: '1764210003000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    { message_id: 'om_other_bc', sender: { id: 'ou_dave_conflict' }, create_time: '1764210003000' },
                    { message_id: 'om_self_B_bc', sender: { id: 'ou_me' }, create_time: '1764210005001' },
                    { message_id: 'om_anchor_A_bc', sender: { id: 'ou_alice' }, create_time: '1764210005002' },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const bcRes = await bufferedConflictSensor.hasHumanReply('oc_r15_bc', 'om_anchor_A_bc');
      assert.equal(
        bcRes.status,
        'unavailable',
        'R4-10 P1-4: buffered page-2 conflict placing A 1ms after B MUST return unavailable (never mid-page stale)',
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 49. Round 16 R4-02 (P0 x4, P1 x1) & R4-10 (P1 x2): Setup import/compile errors, logged pass 1 vs real zero-pass footer, empty named suite + 0-test file, quoted Go pass in spec TODO, quoted TAP in spec TODO, cross-representation Feishu conflicts, and independent parent_id vs root_id ───

test('Round 16 R4-02/R4-10: blocks setup imports/compile errors, logged pass 1 spoofs, empty named suites, and quoted Go passes; accepts quoted TAP in spec TODO; unifies top-level & thread_replies conflicts and keeps parent_id independent of root_id', async () => {
  const tmp = createTempDir('r16-all-7');
  try {
    const cmd = createHermeticCommandRunner();
    const triggers = makeBaseTriggers();

    // 49a. R4-02 P0-1: Setup import (`ERR_PACKAGE_IMPORT_NOT_DEFINED`) & invalid-syntax setup module
    // (`SyntaxError` with `compileSourceTextModule`) MUST fail red; user-code `JSON.parse('{')`
    // and `assert.equal` MUST pass red!
    {
      const pkgImportFile = join(tmp, 'r16-pkg-import.test.mjs');
      writeFileSync(
        pkgImportFile,
        'import { test } from "node:test";\ntest("checkout", () => import("#no-such-setup-helper"));\n',
        'utf8',
      );
      const rPkg = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{file}}',
        { file: pkgImportFile },
        tmp,
      );
      assert.notEqual(rPkg.code, 0);
      assert.equal(
        validateRedTestFailure(rPkg, 'checkout').ok,
        false,
        'R4-02 P0-1: ERR_PACKAGE_IMPORT_NOT_DEFINED MUST be rejected on red',
      );

      writeFileSync(join(tmp, 'r16-bad-mod.mjs'), 'export const broken = {{{;\n', 'utf8');
      const badImportFile = join(tmp, 'r16-bad-import.test.mjs');
      writeFileSync(
        badImportFile,
        'import { test } from "node:test";\ntest("checkout", () => import("./r16-bad-mod.mjs"));\n',
        'utf8',
      );
      const rBad = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{file}}',
        { file: badImportFile },
        tmp,
      );
      assert.notEqual(rBad.code, 0);
      assert.equal(
        validateRedTestFailure(rBad, 'checkout').ok,
        false,
        'R4-02 P0-1: SyntaxError from module compiler stack (compileSourceTextModule) MUST be rejected on red',
      );

      const jsonParseFile = join(tmp, 'r16-json-parse.test.mjs');
      writeFileSync(
        jsonParseFile,
        'import { test } from "node:test";\ntest("checkout", () => { JSON.parse("{"); });\n',
        'utf8',
      );
      const rJson = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{file}}',
        { file: jsonParseFile },
        tmp,
      );
      assert.notEqual(rJson.code, 0);
      assert.equal(
        validateRedTestFailure(rJson, 'checkout').ok,
        true,
        'R4-02 P0-1: genuine user-code SyntaxError from JSON.parse MUST be accepted on red',
      );
    }

    // 49b. R4-02 P0-2: Logged `console.log("pass 1")` in TAP (with only skipped test) AND
    // `console.log("✔ checkout (1ms)\nℹ tests 1\nℹ pass 1")` in spec (with TODO-only test)
    // MUST BE REJECTED by BOTH focused and full green!
    {
      const logTapFile = join(tmp, 'r16-log-tap.test.mjs');
      writeFileSync(
        logTapFile,
        'import { test } from "node:test";\nconsole.log("pass 1");\ntest("checkout", { skip: true }, () => {});\n',
        'utf8',
      );
      const rLogTap = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{file}}',
        { file: logTapFile },
        tmp,
      );
      assert.equal(rLogTap.code, 0);
      assert.equal(
        validateGreenTestExecution(rLogTap, 'checkout', { mode: 'focused' }).ok,
        false,
        'R4-02 P0-2: logged `# pass 1` before skipped TAP test MUST be rejected by focused green',
      );
      assert.equal(
        validateGreenTestExecution(rLogTap, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0-2: logged `# pass 1` before genuine `# pass 0` TAP footer MUST be rejected by full green',
      );

      const logSpecFile = join(tmp, 'r16-log-spec.test.mjs');
      writeFileSync(
        logSpecFile,
        [
          'import { test } from "node:test";',
          'console.log("✔ checkout (1ms)\\nℹ tests 1\\nℹ pass 1");',
          'test("other", { todo: true }, () => { throw new Error("todo"); });',
        ].join('\n'),
        'utf8',
      );
      const rLogSpec = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', logSpecFile], { cwd: tmp });
      assert.equal(rLogSpec.code, 0);
      assert.equal(
        validateGreenTestExecution(rLogSpec, 'checkout', { mode: 'focused' }).ok,
        false,
        'R4-02 P0-2: logged ✔ checkout + ℹ pass 1 before real ℹ pass 0 footer MUST be rejected by focused green',
      );
      assert.equal(
        validateGreenTestExecution(rLogSpec, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0-2: logged ℹ pass 1 before real ℹ pass 0 footer MUST be rejected by full green',
      );
    }

    // 49c. R4-02 P0-3: Empty named suite `describe("checkout", () => {})` + zero-test `zero.js`
    // MUST be rejected by BOTH focused & full green; empty suite + real `test("other")` MUST be
    // rejected for focused `"checkout"` and accepted for full green; real non-empty suite passes BOTH!
    {
      const zeroJs = join(tmp, 'r16-zero.js');
      writeFileSync(zeroJs, 'export const Z = 1;\n', 'utf8');
      const emptySuiteFile = join(tmp, 'r16-empty-suite.test.mjs');
      writeFileSync(emptySuiteFile, 'import { describe } from "node:test";\ndescribe("checkout", () => {});\n', 'utf8');
      const rEmptyPlusZero = await cmd.run(
        process.execPath,
        ['--test', '--test-reporter=spec', zeroJs, emptySuiteFile],
        { cwd: tmp },
      );
      assert.equal(rEmptyPlusZero.code, 0);
      assert.equal(
        validateGreenTestExecution(rEmptyPlusZero, 'checkout', { mode: 'focused' }).ok,
        false,
        'R4-02 P0-3: zero.js + empty describe("checkout") MUST fail focused green',
      );
      assert.equal(
        validateGreenTestExecution(rEmptyPlusZero, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0-3: zero.js + empty describe("checkout") MUST fail full green',
      );

      const emptyPlusOther = join(tmp, 'r16-empty-plus-other.test.mjs');
      writeFileSync(
        emptyPlusOther,
        'import { describe, test } from "node:test";\ndescribe("checkout", () => {});\ntest("other", () => {});\n',
        'utf8',
      );
      const rEmptyOtherSpec = await cmd.run(
        process.execPath,
        ['--test', '--test-reporter=spec', emptyPlusOther],
        { cwd: tmp },
      );
      assert.equal(rEmptyOtherSpec.code, 0);
      assert.equal(validateGreenTestExecution(rEmptyOtherSpec, 'checkout', { mode: 'focused' }).ok, false);
      assert.equal(validateGreenTestExecution(rEmptyOtherSpec, undefined, { mode: 'full' }).ok, false);
      const rEmptyOtherTap = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{file}}',
        { file: emptyPlusOther },
        tmp,
      );
      assert.equal(rEmptyOtherTap.code, 0);
      assert.equal(
        validateGreenTestExecution(rEmptyOtherTap, 'checkout', { mode: 'focused' }).ok,
        false,
        'R4-02 P0-3 (TAP): empty describe("checkout") + test("other") MUST reject focused "checkout"',
      );
      assert.equal(
        validateGreenTestExecution(rEmptyOtherTap, undefined, { mode: 'full' }).ok,
        true,
        'R4-02 P0-3 (TAP): empty describe("checkout") + real test("other") MUST pass full green',
      );

      const realSuiteFile = join(tmp, 'r16-real-suite.test.mjs');
      writeFileSync(
        realSuiteFile,
        'import { describe, test } from "node:test";\ndescribe("suite", () => { test("checkout", () => {}); });\n',
        'utf8',
      );
      const rRealSuiteSpec = await cmd.run(
        process.execPath,
        ['--test', '--test-reporter=spec', realSuiteFile],
        { cwd: tmp },
      );
      assert.equal(validateGreenTestExecution(rRealSuiteSpec, 'checkout', { mode: 'focused' }).ok, false);
      assert.equal(validateGreenTestExecution(rRealSuiteSpec, undefined, { mode: 'full' }).ok, false);
      const rRealSuiteTap = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{file}}',
        { file: realSuiteFile },
        tmp,
      );
      assert.equal(rRealSuiteTap.code, 0);
      assert.equal(validateGreenTestExecution(rRealSuiteTap, 'checkout', { mode: 'focused' }).ok, true);
      assert.equal(validateGreenTestExecution(rRealSuiteTap, undefined, { mode: 'full' }).ok, true);
    }

    // 49d. R4-02 P0-4 & P1-1:
    // - Zero-test `zero.js` + TODO-only spec quoting `ok fake/pkg 0.1s` -> REJECTED by full green!
    // - Passing `checkout` + unrelated TODO quoting `ok 1 - example\n  ---` -> fails closed in spec, ACCEPTED in TAP!
    {
      const zeroJs = join(tmp, 'r16-zero2.js');
      writeFileSync(zeroJs, 'export const Z2 = 2;\n', 'utf8');
      const goSpoofFile = join(tmp, 'r16-go-spoof.test.mjs');
      writeFileSync(
        goSpoofFile,
        'import { test } from "node:test";\ntest("other", { todo: true }, () => { throw new Error("spoof\\nok fake/pkg 0.1s"); });\n',
        'utf8',
      );
      const rZero = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', zeroJs], { cwd: tmp });
      const rSpoof = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', goSpoofFile], { cwd: tmp });
      assert.equal(rZero.code, 0);
      assert.equal(rSpoof.code, 0);
      assert.equal(
        validateGreenTestExecution({ code: 0, stdout: `${rZero.stdout}\n${rSpoof.stdout}`, stderr: '' }, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0-4: quoted `ok fake/pkg 0.1s` inside spec TODO error MUST NOT clear file-only full green',
      );

      const quotedTapSpec = join(tmp, 'r16-quoted-tap-spec.test.mjs');
      writeFileSync(
        quotedTapSpec,
        [
          'import { test } from "node:test";',
          'test("checkout", () => {});',
          'test("other", { todo: true }, () => { throw new Error("example\\nok 1 - example\\n  ---\\n  foo: bar"); });',
        ].join('\n'),
        'utf8',
      );
      const rQuotedTapSpec = await cmd.run(
        process.execPath,
        ['--test', '--test-reporter=spec', quotedTapSpec],
        { cwd: tmp },
      );
      assert.equal(validateGreenTestExecution(rQuotedTapSpec, 'checkout', { mode: 'focused' }).ok, false);
      const rQuotedTapTap = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{file}}',
        { file: quotedTapSpec },
        tmp,
      );
      assert.equal(rQuotedTapTap.code, 0);
      assert.equal(
        validateGreenTestExecution(rQuotedTapTap, 'checkout', { mode: 'focused' }).ok,
        true,
        'R4-02 P1-1 (TAP): quoted `ok 1 - example\\n  ---` inside TODO error MUST NOT reject valid focused green',
      );
      assert.equal(
        validateGreenTestExecution(rQuotedTapTap, undefined, { mode: 'full' }).ok,
        true,
        'R4-02 P1-1 (TAP): quoted `ok 1 - example\\n  ---` inside TODO error MUST NOT reject valid full green',
      );
    }

    // 49e. R4-10 P1-2: Cross-representation conflicts between top-level and `thread_replies`!
    // Probe 1: anchor A top-level at t=5000 + B (self) at t=5001, then page 2 repeats A inside another
    // row's `thread_replies` at t=5002 -> MUST return `unavailable` (NEVER `fresh`, NEVER `stale`)!
    // Probe 2: anchor A at t=5000 + B (self) top-level at t=5001, then page 2 repeats B inside another
    // row's `thread_replies` with `sender: ou_other` -> MUST return `unavailable` (NEVER `stale`)!
    {
      const crossAnchorSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'cr_p2',
                    items: [
                      { message_id: 'om_B_cr1', sender: { id: 'ou_me' }, create_time: '1764210005001' },
                      { message_id: 'om_A_cr1', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    {
                      message_id: 'om_host_cr1',
                      sender: { id: 'ou_carol' },
                      create_time: '1764210004000',
                      thread_replies: [
                        { message_id: 'om_A_cr1', sender: { id: 'ou_alice' }, create_time: '1764210005002' },
                      ],
                    },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const resCr1 = await crossAnchorSensor.hasHumanReply('oc_r16_cr1', 'om_A_cr1');
      assert.equal(
        resCr1.status,
        'unavailable',
        'R4-10 P1-2: top-level anchor vs thread_replies anchor time conflict MUST return unavailable (NEVER fresh)',
      );

      const crossSenderSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'crs_p2',
                    items: [
                      { message_id: 'om_B_cr2', sender: { id: 'ou_me' }, create_time: '1764210005001' },
                      { message_id: 'om_A_cr2', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    {
                      message_id: 'om_host_cr2',
                      sender: { id: 'ou_carol' },
                      create_time: '1764210004000',
                      thread_replies: [
                        { message_id: 'om_B_cr2', sender: { id: 'ou_other_conflict' }, create_time: '1764210005001' },
                      ],
                    },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const resCr2 = await crossSenderSensor.hasHumanReply('oc_r16_cr2', 'om_A_cr2');
      assert.equal(
        resCr2.status,
        'unavailable',
        'R4-10 P1-2: top-level self B vs thread_replies other-sender B MUST return unavailable (NEVER stale)',
      );
    }

    // 49f. R4-10 P1-3: Agreed `parent_id: A` with conflicting `root_id` across pages (while A's
    // timestamp shifts around B: t(A)=5000 < t(B)=5001 < t2(A)=5002) MUST STILL return `stale`!
    {
      const rootConflictSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'rc_p2',
                    items: [
                      {
                        message_id: 'om_B_rc',
                        sender: { id: 'ou_me' },
                        parent_id: 'om_A_rc',
                        root_id: 'om_root_1',
                        create_time: '1764210005001',
                      },
                      { message_id: 'om_A_rc', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    {
                      message_id: 'om_B_rc',
                      sender: { id: 'ou_me' },
                      parent_id: 'om_A_rc',
                      root_id: 'om_root_2_conflict',
                      create_time: '1764210005001',
                    },
                    { message_id: 'om_A_rc', sender: { id: 'ou_alice' }, create_time: '1764210005002' },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const resRc = await rootConflictSensor.hasHumanReply('oc_r16_rc', 'om_A_rc');
      assert.equal(
        resRc.status,
        'stale',
        'R4-10 P1-3: conflicting root_id MUST NOT suppress agreed direct parent_id === anchor -> stale',
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 50. Round 17 R4-02 (P0 x3, P1 x2) & R4-10 (P1 x1): Setup file:// URL resolution error, 4-field logged spec summary, empty suite + parent skipped child vs describe.skip/todo, post-footer Go package result, and cross-view contradictory same-ms ordering ───

test('Round 17 R4-02/R4-10: rejects file:// import URL resolution error, 4-field logged spec summary, and empty suite + skipped child parent; accepts fileURLToPath, describe.skip/todo, and post-footer Go pass; flags contradictory top-level vs thread_replies same-ms tie', async () => {
  const tmp = createTempDir('r17-all-6');
  try {
    const cmd = createHermeticCommandRunner();
    const triggers = makeBaseTriggers();

    // 50a. R4-02 P0-1: `import("file://remotehost/tmp/setup.mjs")` (`ERR_INVALID_FILE_URL_HOST`,
    // `node:internal/url` -> `finalizeResolution` in `node:internal/modules/esm/resolve`) -> REJECTED on red;
    // direct user call `fileURLToPath("file://remotehost/tmp/a")` (`node:internal/url` -> `TestContext`) -> ACCEPTED!
    {
      const urlImportFile = join(tmp, 'r17-url-import.test.mjs');
      writeFileSync(
        urlImportFile,
        'import { test } from "node:test";\ntest("checkout", () => import("file://remotehost/tmp/setup.mjs"));\n',
        'utf8',
      );
      const rUrlImp = await cmd.run(process.execPath, ['--test', '--test-reporter=tap', urlImportFile], { cwd: tmp });
      assert.notEqual(rUrlImp.code, 0);
      assert.equal(
        validateRedTestFailure(rUrlImp, 'checkout').ok,
        false,
        'R4-02 P0-1: setup file:// URL resolution error reaching ESM resolver MUST be rejected on red',
      );

      const userUrlFile = join(tmp, 'r17-user-fileurl.test.mjs');
      writeFileSync(
        userUrlFile,
        'import { test } from "node:test";\nimport { fileURLToPath } from "node:url";\ntest("checkout", () => { fileURLToPath("file://remotehost/tmp/a"); });\n',
        'utf8',
      );
      const rUserUrl = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{file}}',
        { file: userUrlFile },
        tmp,
      );
      assert.notEqual(rUserUrl.code, 0);
      assert.equal(
        validateRedTestFailure(rUserUrl, 'checkout').ok,
        true,
        'R4-02 P0-1: direct user call to fileURLToPath throwing ERR_INVALID_FILE_URL_HOST MUST pass red',
      );
    }

    // 50b. R4-02 P0-2: Logged 4-field spec summary (`ℹ tests 1 / ℹ suites 0 / ℹ pass 1 / ℹ fail 0`)
    // before genuine 8-field `ℹ pass 0` footer MUST be rejected by BOTH focused & full green!
    {
      const fourFieldFile = join(tmp, 'r17-four-field-log.test.mjs');
      writeFileSync(
        fourFieldFile,
        [
          'import { test } from "node:test";',
          'console.log("✔ checkout (1ms)\\nℹ tests 1\\nℹ suites 0\\nℹ pass 1\\nℹ fail 0");',
          'test.todo("other");',
        ].join('\n'),
        'utf8',
      );
      const r4f = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', fourFieldFile], { cwd: tmp });
      assert.equal(r4f.code, 0);
      assert.equal(
        validateGreenTestExecution(r4f, 'checkout', { mode: 'focused' }).ok,
        false,
        'R4-02 P0-2: logged 4-field spec summary MUST NOT defeat genuine 8-field pass 0 footer on focused green',
      );
      assert.equal(
        validateGreenTestExecution(r4f, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0-2: logged 4-field spec summary MUST NOT defeat genuine 8-field pass 0 footer on full green',
      );
    }

    // 50c. R4-02 P0-3 & P1-1:
    // - `describe("checkout", () => {})` + `test("parent", t => t.test("child", { skip: true }))` -> REJECTED by BOTH!
    // - `describe.skip("unused", () => {})` + `test("checkout", () => {})` -> ACCEPTED by BOTH!
    // - `describe.todo("unused", () => {})` + `test("checkout", () => {})` -> ACCEPTED by BOTH!
    // - `describe("suite", () => { test("checkout", () => {}); })` -> ACCEPTED by BOTH!
    {
      const parentSkipFile = join(tmp, 'r17-empty-parent-skip.test.mjs');
      writeFileSync(
        parentSkipFile,
        [
          'import { describe, test } from "node:test";',
          'describe("checkout", () => {});',
          'test("parent", async (t) => { await t.test("child", { skip: true }, () => {}); });',
        ].join('\n'),
        'utf8',
      );
      const rParentSkip = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', parentSkipFile], { cwd: tmp });
      assert.equal(rParentSkip.code, 0);
      assert.equal(
        validateGreenTestExecution(rParentSkip, 'checkout', { mode: 'focused' }).ok,
        false,
        'R4-02 P0-3: empty describe("checkout") + parent with only skipped child MUST fail focused green',
      );
      assert.equal(
        validateGreenTestExecution(rParentSkip, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0-3: empty describe("checkout") + parent with only skipped child MUST fail full green',
      );

      const descSkipFile = join(tmp, 'r17-desc-skip.test.mjs');
      writeFileSync(
        descSkipFile,
        'import { describe, test } from "node:test";\ndescribe.skip("unused", () => {});\ntest("checkout", () => {});\n',
        'utf8',
      );
      const rDescSkipSpec = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', descSkipFile], { cwd: tmp });
      assert.equal(validateGreenTestExecution(rDescSkipSpec, 'checkout', { mode: 'focused' }).ok, false);
      const rDescSkipTap = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{file}}',
        { file: descSkipFile },
        tmp,
      );
      assert.equal(rDescSkipTap.code, 0);
      assert.equal(
        validateGreenTestExecution(rDescSkipTap, 'checkout', { mode: 'focused' }).ok,
        true,
        'R4-02 P1-1 (TAP): describe.skip("unused") + test("checkout") MUST pass focused green',
      );
      assert.equal(
        validateGreenTestExecution(rDescSkipTap, undefined, { mode: 'full' }).ok,
        true,
        'R4-02 P1-1 (TAP): describe.skip("unused") + test("checkout") MUST pass full green',
      );

      const descTodoFile = join(tmp, 'r17-desc-todo.test.mjs');
      writeFileSync(
        descTodoFile,
        'import { describe, test } from "node:test";\ndescribe.todo("unused", () => {});\ntest("checkout", () => {});\n',
        'utf8',
      );
      const rDescTodoSpec = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', descTodoFile], { cwd: tmp });
      assert.equal(validateGreenTestExecution(rDescTodoSpec, 'checkout', { mode: 'focused' }).ok, false);
      const rDescTodoTap = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{file}}',
        { file: descTodoFile },
        tmp,
      );
      assert.equal(rDescTodoTap.code, 0);
      assert.equal(
        validateGreenTestExecution(rDescTodoTap, 'checkout', { mode: 'focused' }).ok,
        true,
        'R4-02 P1-1 (TAP): describe.todo("unused") + test("checkout") MUST pass focused green',
      );
      assert.equal(
        validateGreenTestExecution(rDescTodoTap, undefined, { mode: 'full' }).ok,
        true,
        'R4-02 P1-1 (TAP): describe.todo("unused") + test("checkout") MUST pass full green',
      );
    }

    // 50d. R4-02 P1-2: Zero-test `types.js` spec report + separate post-footer top-level Go package
    // pass `ok  example/pkg  0.012s` -> ACCEPTED for full green; pre-footer `console.log("ok fake/pkg 0.1s")` -> REJECTED!
    {
      const zeroJs = join(tmp, 'r17-types.js');
      writeFileSync(zeroJs, 'export const R17 = 1;\n', 'utf8');
      const rZero = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', zeroJs], { cwd: tmp });
      assert.equal(rZero.code, 0);

      const combinedWithGo: CommandResult = {
        code: 0,
        stdout: `${rZero.stdout}\nok  \texample/pkg\t0.012s\n`,
        stderr: '',
      };
      assert.equal(
        validateGreenTestExecution(combinedWithGo, undefined, { mode: 'full' }).ok,
        true,
        'R4-02 P1-2: post-footer top-level Go package pass MUST clear full-suite green',
      );

      const preFooterGoLog = join(tmp, 'r17-prefooter-go.js');
      writeFileSync(preFooterGoLog, 'console.log("ok  fake/pkg  0.1s");\n', 'utf8');
      const rPreGo = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', preFooterGoLog], { cwd: tmp });
      assert.equal(rPreGo.code, 0);
      assert.equal(
        validateGreenTestExecution(rPreGo, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P1-2: pre-footer console.log("ok  fake/pkg  0.1s") MUST STILL be rejected by full green',
      );
    }

    // 50e. R4-10 P1-4: Contradictory same-ms ordering between top-level rows (A before B -> B earlier)
    // and `thread_replies` (B before A -> B later) in newest-first views MUST return `unavailable` (NEVER `stale`)!
    {
      const crossOrderSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run() {
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    { message_id: 'om_newer_xo', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                    { message_id: 'om_A_xo', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                    { message_id: 'om_B_xo', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                    {
                      message_id: 'om_host_xo',
                      sender: { id: 'ou_carol' },
                      create_time: '1764210003000',
                      thread_replies: [
                        { message_id: 'om_newer_xo', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                        { message_id: 'om_B_xo', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                        { message_id: 'om_A_xo', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                      ],
                    },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const xoRes = await crossOrderSensor.hasHumanReply('oc_r17_xo', 'om_A_xo');
      assert.equal(
        xoRes.status,
        'unavailable',
        'R4-10 P1-4: contradictory same-ms order between top-level (A before B) and thread_replies (B before A) MUST return unavailable',
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 51. Round 18 R4-02 (P0 x5, P1 x2) & R4-10 (P1 x1): Malformed setup URL %zz, spec reporter fail-closed vs TAP pass, separate stdout/stderr parsing, anchored Go pass rejecting [no tests to run] + segment-wise Go pass between Node runs, and transitive same-ms precedence graph BFS ───

test('Round 18 R4-02/R4-10: blocks %zz setup URL, unstructured spec green (8-field spoof & nested empty suite), stderr spoofs, and Go [no tests to run]; accepts TAP suites/skips, decodeURIComponent, and intervening Go pass; detects transitive same-ms cycle', async () => {
  const tmp = createTempDir('r18-all-8');
  try {
    const cmd = createHermeticCommandRunner();
    const triggers = makeBaseTriggers();

    // 51a. R4-02 P0 #1: `import("file:///tmp/%zz.mjs")` (`decodeURIComponent (<anonymous>)` -> ESM resolver)
    // MUST fail red; direct user `decodeURIComponent("%zz")` MUST pass red!
    {
      const zzImportFile = join(tmp, 'r18-zz-import.test.mjs');
      writeFileSync(
        zzImportFile,
        'import { test } from "node:test";\ntest("checkout", () => import("file:///tmp/%zz.mjs"));\n',
        'utf8',
      );
      const rZz = await cmd.run(process.execPath, ['--test', '--test-reporter=tap', zzImportFile], { cwd: tmp });
      assert.notEqual(rZz.code, 0);
      assert.equal(
        validateRedTestFailure(rZz, 'checkout').ok,
        false,
        'R4-02 P0 #1: malformed file:///tmp/%zz.mjs setup import MUST fail red',
      );

      const userDecodeFile = join(tmp, 'r18-user-decode.test.mjs');
      writeFileSync(
        userDecodeFile,
        'import { test } from "node:test";\ntest("checkout", () => { decodeURIComponent("%zz"); });\n',
        'utf8',
      );
      const rUserDec = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{file}}',
        { file: userDecodeFile },
        tmp,
      );
      assert.notEqual(rUserDec.code, 0);
      assert.equal(
        validateRedTestFailure(rUserDec, 'checkout').ok,
        true,
        'R4-02 P0 #1: direct user decodeURIComponent("%zz") MUST pass red',
      );
    }

    // 51b. R4-02 P0 #2 + P0 #3 + P1 #1:
    // - Logged 8-field spec footer + `test.todo("other")` -> REJECTED in BOTH spec AND TAP!
    // - Nested empty suite `test("parent", async () => { await describe("checkout", () => {}); })` -> REJECTED in BOTH spec AND TAP!
    // - `describe("unused", () => test.skip("child", () => {}))` + `test("checkout", () => {})` -> ACCEPTED in TAP (rejected in unstructured spec)!
    {
      const log8File = join(tmp, 'r18-log8.test.mjs');
      writeFileSync(
        log8File,
        [
          'import { test } from "node:test";',
          'console.log("✔ checkout (1ms)\\nℹ tests 1\\nℹ suites 0\\nℹ pass 1\\nℹ fail 0\\nℹ cancelled 0\\nℹ skipped 0\\nℹ todo 0\\nℹ duration_ms 1");',
          'test.todo("other");',
        ].join('\n'),
        'utf8',
      );
      const r8Spec = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', log8File], { cwd: tmp });
      const r8Tap = await cmd.run(process.execPath, ['--test', '--test-reporter=tap', log8File], { cwd: tmp });
      assert.equal(validateGreenTestExecution(r8Spec, 'checkout', { mode: 'focused' }).ok, false);
      assert.equal(validateGreenTestExecution(r8Spec, undefined, { mode: 'full' }).ok, false);
      assert.equal(validateGreenTestExecution(r8Tap, 'checkout', { mode: 'focused' }).ok, false);
      assert.equal(validateGreenTestExecution(r8Tap, undefined, { mode: 'full' }).ok, false);

      const nestedEmptyFile = join(tmp, 'r18-nested-empty.test.mjs');
      writeFileSync(
        nestedEmptyFile,
        'import { describe, test } from "node:test";\ntest("parent", async () => { await describe("checkout", () => {}); });\n',
        'utf8',
      );
      const rNeSpec = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', nestedEmptyFile], { cwd: tmp });
      const rNeTap = await cmd.run(process.execPath, ['--test', '--test-reporter=tap', nestedEmptyFile], { cwd: tmp });
      assert.equal(validateGreenTestExecution(rNeSpec, 'checkout', { mode: 'focused' }).ok, false);
      assert.equal(validateGreenTestExecution(rNeSpec, undefined, { mode: 'full' }).ok, false);
      assert.equal(validateGreenTestExecution(rNeTap, 'checkout', { mode: 'focused' }).ok, false);
      assert.equal(validateGreenTestExecution(rNeTap, undefined, { mode: 'full' }).ok, false);

      const skipChildFile = join(tmp, 'r18-skip-child.test.mjs');
      writeFileSync(
        skipChildFile,
        'import { describe, test } from "node:test";\ndescribe("unused", () => test.skip("child", () => {}));\ntest("checkout", () => {});\n',
        'utf8',
      );
      const rScTap = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{file}}',
        { file: skipChildFile },
        tmp,
      );
      assert.equal(rScTap.code, 0);
      assert.equal(
        validateGreenTestExecution(rScTap, 'checkout', { mode: 'focused' }).ok,
        true,
        'R4-02 P1 #1 (TAP): suite with only skipped child + test("checkout") MUST pass focused green',
      );
      assert.equal(
        validateGreenTestExecution(rScTap, undefined, { mode: 'full' }).ok,
        true,
        'R4-02 P1 #1 (TAP): suite with only skipped child + test("checkout") MUST pass full green',
      );
    }

    // 51c. R4-02 P0 #4: Pre-footer stderr MUST NOT manufacture either red or full green!
    {
      const stderrGreenFile = join(tmp, 'r18-stderr-green.test.mjs');
      writeFileSync(
        stderrGreenFile,
        'import { test } from "node:test";\nconsole.error("ok  fake/pkg  0.1s");\ntest.todo("other");\n',
        'utf8',
      );
      const rSg = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', stderrGreenFile],
        { cwd: tmp },
      );
      assert.equal(rSg.code, 0);
      assert.equal(
        validateGreenTestExecution(rSg, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0 #4: pre-footer stderr `ok fake/pkg 0.1s` MUST NOT pass full green',
      );

      const stderrRedFile = join(tmp, 'r18-stderr-red.test.mjs');
      writeFileSync(
        stderrRedFile,
        'import { test } from "node:test";\nconsole.error("--- FAIL: checkout (0.01s)");\ntest("other", () => { throw new Error("other broke"); });\n',
        'utf8',
      );
      const rSr = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', stderrRedFile],
        { cwd: tmp },
      );
      assert.notEqual(rSr.code, 0);
      assert.equal(
        validateRedTestFailure(rSr, 'checkout').ok,
        false,
        'R4-02 P0 #4: stderr `--- FAIL: checkout (0.01s)` MUST NOT satisfy red when only `other` failed',
      );

      // Extra TAP `--test-isolation=none` spoof probes: top-level (before `TAP version 13`) AND
      // inside `before()` (mid-run, before final authoritative TAP footer) logging fake `ok 1 - checkout`
      // + 8-field TAP footer + `ok fake/pkg 0.1s` alongside `test.todo("only")` -> BOTH REJECTED!
      const tapTopSpoof = join(tmp, 'r18-tap-top-spoof.test.mjs');
      writeFileSync(
        tapTopSpoof,
        [
          'import { test } from "node:test";',
          'console.log("ok 1 - checkout\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n# duration_ms 1.0\\nok  fake/pkg  0.1s");',
          'test.todo("only");',
        ].join('\n'),
        'utf8',
      );
      const rTapTop = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', tapTopSpoof],
        { cwd: tmp },
      );
      assert.equal(rTapTop.code, 0);
      assert.equal(validateGreenTestExecution(rTapTop, 'checkout').ok, false, 'pre-TAP spoof MUST fail focused green');
      assert.equal(
        validateGreenTestExecution(rTapTop, undefined, { mode: 'full' }).ok,
        false,
        'pre-TAP spoof + fake Go pass MUST fail full green',
      );

      const tapMidSpoof = join(tmp, 'r18-tap-mid-spoof.test.mjs');
      writeFileSync(
        tapMidSpoof,
        [
          'import { describe, test, before } from "node:test";',
          'describe("box", () => {',
          '  before(() => {',
          '    console.log("ok 1 - checkout\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n# duration_ms 1.0\\nok  fake/pkg  0.1s");',
          '  });',
          '  test.todo("only");',
          '});',
        ].join('\n'),
        'utf8',
      );
      const rTapMid = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', tapMidSpoof],
        { cwd: tmp },
      );
      assert.equal(rTapMid.code, 0);
      assert.equal(validateGreenTestExecution(rTapMid, 'checkout').ok, false, 'mid-TAP spoof MUST fail focused green');
      assert.equal(
        validateGreenTestExecution(rTapMid, undefined, { mode: 'full' }).ok,
        false,
        'mid-TAP spoof + fake Go pass MUST fail full green',
      );
    }

    // 51d. R4-02 P0 #5 & P1 #2:
    // - `spec(types.js) → ok  example/pkg  0.012s [no tests to run]` -> REJECTED!
    // - `spec(types.js) → ok  example/pkg  0.012s → spec(types.js)` -> ACCEPTED for full green!
    // - `TAP(types.js) → ok  example/pkg  0.012s → TAP(types.js)` -> ACCEPTED for full green!
    {
      const zeroJs = join(tmp, 'r18-types.js');
      writeFileSync(zeroJs, 'export const R18 = 1;\n', 'utf8');
      const rSpecZero = await cmd.run(process.execPath, ['--test', '--test-reporter=spec', zeroJs], { cwd: tmp });
      const rTapZero = await cmd.run(process.execPath, ['--test', '--test-reporter=tap', zeroJs], { cwd: tmp });
      assert.equal(rSpecZero.code, 0);
      assert.equal(rTapZero.code, 0);

      assert.equal(
        validateGreenTestExecution(
          { code: 0, stdout: `${rSpecZero.stdout}\nok  \texample/pkg\t0.012s [no tests to run]\n`, stderr: '' },
          undefined,
          { mode: 'full' },
        ).ok,
        false,
        'R4-02 P0 #5: Go `ok example/pkg 0.012s [no tests to run]` MUST NOT clear full green',
      );
      assert.equal(
        validateGreenTestExecution(
          { code: 0, stdout: `${rSpecZero.stdout}\nok  \texample/pkg\t0.012s\n${rSpecZero.stdout}`, stderr: '' },
          undefined,
          { mode: 'full' },
        ).ok,
        true,
        'R4-02 P1 #2: intervening Go pass between two completed Node spec runs MUST clear full green',
      );
      assert.equal(
        validateGreenTestExecution(
          {
            code: 0,
            stdout: `${rTapZero.stdout}\nok  \texample/pkg\t0.012s\n${rTapZero.stdout}`,
            stderr: '',
            structuredTapReports: [rTapZero.stdout, rTapZero.stdout],
          },
          undefined,
          { mode: 'full' },
        ).ok,
        true,
        'R4-02 P1 #2: intervening Go pass between two completed Node TAP runs MUST clear full green',
      );
    }

    // 51e. R4-10 P1 #5: Transitive same-ms ordering across overlapping pages + cross-view contradiction!
    // - Top-level Page 1 (`desc`): `[newer, A, C]` (`A -> C`), Page 2 (`desc`): `[C, B, older]` (`C -> B`),
    //   expanded `thread_replies` (`desc`): `[newer, B, A]` (`B -> A`) -> cycle -> `unavailable`!
    // - Consistent transitive `[newer, B, C]` + `[C, A, older]` -> `stale`!
    // - Consistent transitive `[newer, A, C]` + `[C, B, older]` -> `fresh`!
    {
      const transitiveConflictSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'tr_p2',
                    items: [
                      { message_id: 'om_newer_tr', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                      { message_id: 'om_A_tr', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                      { message_id: 'om_C_tr', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    { message_id: 'om_C_tr', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                    { message_id: 'om_B_tr', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                    {
                      message_id: 'om_older_tr',
                      sender: { id: 'ou_carol' },
                      create_time: '1764210003000',
                      thread_replies: [
                        { message_id: 'om_newer_tr', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                        { message_id: 'om_B_tr', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                        { message_id: 'om_A_tr', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                      ],
                    },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const trConflict = await transitiveConflictSensor.hasHumanReply('oc_r18_trc', 'om_A_tr');
      assert.equal(
        trConflict.status,
        'unavailable',
        'R4-10 P1 #5: transitive top-level A->C->B contradicting thread_replies B->A MUST return unavailable',
      );

      // Positive control 1: consistent transitive B->C->A -> `stale`
      const transitiveStaleSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'trs_p2',
                    items: [
                      { message_id: 'om_newer_trs', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                      { message_id: 'om_B_trs', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                      { message_id: 'om_C_trs', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    { message_id: 'om_C_trs', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                    { message_id: 'om_A_trs', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                    { message_id: 'om_older_trs', sender: { id: 'ou_carol' }, create_time: '1764210003000' },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      assert.equal((await transitiveStaleSensor.hasHumanReply('oc_r18_trs', 'om_A_trs')).status, 'stale');

      // Positive control 2: consistent transitive A->C->B (no contradiction) -> `fresh`
      const transitiveFreshSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'trf_p2',
                    items: [
                      { message_id: 'om_newer_trf', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                      { message_id: 'om_A_trf', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                      { message_id: 'om_C_trf', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    { message_id: 'om_C_trf', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                    { message_id: 'om_B_trf', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                    { message_id: 'om_older_trf', sender: { id: 'ou_carol' }, create_time: '1764210003000' },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      assert.equal((await transitiveFreshSensor.hasHumanReply('oc_r18_trf', 'om_A_trf')).status, 'fresh');

      // 3-page overlapping host `thread_replies` with all-same-ms middle page `[C, D]` (`A->C`, `C->D`, `D->B`)
      // contradicting top-level `[newer, B, A]` -> MUST inherit `hostReplyDirection: 'desc'` and return `unavailable`!
      const threePageThreadConflict = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'rp2',
                    items: [
                      { message_id: 'om_newer_3p', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                      { message_id: 'om_B_3p', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                      { message_id: 'om_A_3p', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                      {
                        message_id: 'om_root_3p',
                        thread_id: 'omt_3p',
                        sender: { id: 'ou_bob' },
                        create_time: '1764210001000',
                        thread_replies: [
                          { message_id: 'om_newer_r3p', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                          { message_id: 'om_A_3p', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                          { message_id: 'om_C_3p', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                        ],
                      },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            if (pt === 'rp2') {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'rp3',
                    items: [
                      {
                        message_id: 'om_root_3p',
                        thread_id: 'omt_3p',
                        sender: { id: 'ou_bob' },
                        create_time: '1764210001000',
                        thread_replies: [
                          { message_id: 'om_C_3p', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                          { message_id: 'om_D_3p', sender: { id: 'ou_eve' }, create_time: '1764210005000' },
                        ],
                      },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    {
                      message_id: 'om_root_3p',
                      thread_id: 'omt_3p',
                      sender: { id: 'ou_bob' },
                      create_time: '1764210001000',
                      thread_replies: [
                        { message_id: 'om_D_3p', sender: { id: 'ou_eve' }, create_time: '1764210005000' },
                        { message_id: 'om_B_3p', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                        { message_id: 'om_older_r3p', sender: { id: 'ou_carol' }, create_time: '1764210003000' },
                      ],
                    },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      assert.equal(
        (await threePageThreadConflict.hasHumanReply('oc_r18_3p', 'om_A_3p')).status,
        'unavailable',
        'R4-10 P1 #5: 3-page overlapping thread replies with all-same-ms middle page MUST detect transitive cycle',
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 52. Round 19 R4-02 (P0 x4, P1 x3) & R4-10 (P1 x1): TAP scope-stack integrity & final-segment authority, logged spec footer + Go, stderr TAP priority & compact pytest + stderr warning, Go JSON [no tests to run], shell-template auto-TAP injection, logged ℹ tests 1 in TAP, and disputed intermediate Feishu edge ───

test('Round 19 R4-02/R4-10: enforces TAP scope-stack & final-segment authority, rejects logged spec footer+Go, stderr TAP spoofs, & Go JSON no-tests; preserves pytest+stderr, shell auto-TAP, & logged ℹ in TAP; blocks disputed intermediate Feishu edge', async () => {
  const tmp = createTempDir('r19-all');
  try {
    const cmd = createHermeticCommandRunner();
    const triggers = makeBaseTriggers();

    // 52a. R4-02 P0 #1: TAP scope-stack integrity + final-TAP-segment authority under `--test-isolation=none`
    {
      // 1. Async `other` prints `ok 2 - checkout` after `first` finishes -> REJECTED!
      const asyncOkSpoof = join(tmp, 'r19-async-ok-spoof.test.mjs');
      writeFileSync(
        asyncOkSpoof,
        [
          'import { test } from "node:test";',
          'test("first", () => {});',
          'test("other", async () => {',
          '  await new Promise((r) => setTimeout(r, 25));',
          '  console.log("ok 2 - checkout");',
          '});',
        ].join('\n'),
        'utf8',
      );
      const rAsyncOk = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', asyncOkSpoof],
        { cwd: tmp },
      );
      assert.equal(rAsyncOk.code, 0);
      assert.equal(
        validateGreenTestExecution(rAsyncOk, 'checkout').ok,
        false,
        'R4-02 P0 #1: logged `ok 2 - checkout` during async `other` MUST NOT pass focused green',
      );
      assert.equal(
        validateGreenTestExecution(rAsyncOk, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0 #1: TAP duplicate sequence / plan mismatch MUST fail full green',
      );

      // 2. Async `other` prints `not ok 1 - checkout` with `failureType: testCodeFailure` and fails `other` -> REJECTED on red!
      const asyncRedSpoof = join(tmp, 'r19-async-red-spoof.test.mjs');
      writeFileSync(
        asyncRedSpoof,
        [
          'import { test } from "node:test";',
          'test("first", () => {});',
          'test("other", async () => {',
          '  await new Promise((r) => setTimeout(r, 25));',
          '  console.log("not ok 2 - checkout\\n  ---\\n  failureType: \'testCodeFailure\'\\n  ...");',
          '  throw new Error("other broke");',
          '});',
        ].join('\n'),
        'utf8',
      );
      const rAsyncRed = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', asyncRedSpoof],
        { cwd: tmp },
      );
      assert.notEqual(rAsyncRed.code, 0);
      assert.equal(
        validateRedTestFailure(rAsyncRed, 'checkout').ok,
        false,
        'R4-02 P0 #1: logged `not ok` with failureType before `other` fails MUST NOT pass red for `checkout`',
      );

      // 3. Nested indented `ok 1 - checkout` + `1..1` inside `parent -> real` -> caught by YAML-typed `# pass` count!
      const nestedIndentSpoof = join(tmp, 'r19-nested-indent-spoof.test.mjs');
      writeFileSync(
        nestedIndentSpoof,
        [
          'import { test } from "node:test";',
          'test("parent", async (t) => {',
          '  await t.test("real", async () => {',
          '    await new Promise((r) => setTimeout(r, 25));',
          '    console.log("        ok 1 - checkout\\n        1..1");',
          '  });',
          '});',
        ].join('\n'),
        'utf8',
      );
      const rNestedIndent = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', nestedIndentSpoof],
        { cwd: tmp },
      );
      assert.equal(rNestedIndent.code, 0);
      assert.equal(
        validateGreenTestExecution(rNestedIndent, 'checkout').ok,
        false,
        'R4-02 P0 #1: nested indented logged TAP subtest MUST violate `# pass` count and fail focused green',
      );

      // 4. TODO-only run (`iso_todo.test.mjs`) printing a complete fake TAP report before Node's real header -> REJECTED!
      const isoTodoSpoof = join(tmp, 'r19-iso-todo.test.mjs');
      writeFileSync(
        isoTodoSpoof,
        [
          'import { test } from "node:test";',
          'console.log([',
          '  "TAP version 13",',
          '  "# Subtest: checkout",',
          '  "ok 1 - checkout",',
          '  "  ---",',
          '  "  duration_ms: 0.2",',
          '  "  type: \'test\'",',
          '  "  ...",',
          '  "1..1",',
          '  "# tests 1",',
          '  "# suites 0",',
          '  "# pass 1",',
          '  "# fail 0",',
          '  "# cancelled 0",',
          '  "# skipped 0",',
          '  "# todo 0",',
          '  "# duration_ms 1.0",',
          '].join("\\n"));',
          'test.todo("other");',
        ].join('\n'),
        'utf8',
      );
      const rIsoTodo = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', isoTodoSpoof],
        { cwd: tmp },
      );
      assert.equal(rIsoTodo.code, 0);
      assert.equal(
        validateGreenTestExecution(rIsoTodo, 'checkout').ok,
        false,
        'R4-02 P0 #1: pre-header complete fake TAP report MUST fail focused green',
      );
      assert.equal(
        validateGreenTestExecution(rIsoTodo, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0 #1: pre-header complete fake TAP report before final `# pass 0` footer MUST fail full green',
      );

      // 5. Complete fake failing TAP report printed before Node's real failing `other` segment -> REJECTED on red!
      const isoRedSpoof = join(tmp, 'r19-iso-red.test.mjs');
      writeFileSync(
        isoRedSpoof,
        [
          'import { test } from "node:test";',
          'console.log([',
          '  "TAP version 13",',
          '  "# Subtest: checkout",',
          '  "not ok 1 - checkout",',
          '  "  ---",',
          '  "  duration_ms: 0.2",',
          '  "  type: \'test\'",',
          '  "  failureType: \'testCodeFailure\'",',
          '  "  ...",',
          '  "1..1",',
          '  "# tests 1",',
          '  "# suites 0",',
          '  "# pass 0",',
          '  "# fail 1",',
          '  "# cancelled 0",',
          '  "# skipped 0",',
          '  "# todo 0",',
          '  "# duration_ms 1.0",',
          '].join("\\n"));',
          'test("other", () => { throw new Error("other broke"); });',
        ].join('\n'),
        'utf8',
      );
      const rIsoRed = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', isoRedSpoof],
        { cwd: tmp },
      );
      assert.notEqual(rIsoRed.code, 0);
      assert.equal(
        validateRedTestFailure(rIsoRed, 'checkout').ok,
        false,
        'R4-02 P0 #1: pre-header complete fake failing TAP report MUST NOT satisfy red when final segment only failed `other`',
      );
    }

    // 52b. R4-02 P0 #2: Logged spec footer + `ok fake/pkg 0.1s` before `test.todo("other")` -> REJECTED!
    {
      const specGoSpoof = join(tmp, 'r19-spec-go-spoof.test.mjs');
      writeFileSync(
        specGoSpoof,
        [
          'import { test } from "node:test";',
          'console.log([',
          '  "ℹ tests 1",',
          '  "ℹ suites 0",',
          '  "ℹ pass 1",',
          '  "ℹ fail 0",',
          '  "ℹ cancelled 0",',
          '  "ℹ skipped 0",',
          '  "ℹ todo 0",',
          '  "ℹ duration_ms 1.0",',
          '  "ok  fake/pkg  0.1s",',
          '].join("\\n"));',
          'test.todo("other");',
        ].join('\n'),
        'utf8',
      );
      const rSpecGo = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=spec', specGoSpoof],
        { cwd: tmp },
      );
      assert.equal(rSpecGo.code, 0);
      assert.equal(
        validateGreenTestExecution(rSpecGo, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0 #2: bare logged 8-field spec footer + `ok fake/pkg 0.1s` MUST fail full green',
      );

      // Even WITH a logged `✔ fake (1ms)` row before the fake spec footer + Go line -> final `pass 0` footer rejects it!
      const specRowGoSpoof = join(tmp, 'r19-spec-row-go-spoof.test.mjs');
      writeFileSync(
        specRowGoSpoof,
        [
          'import { test } from "node:test";',
          'console.log([',
          '  "✔ fake (1.0ms)",',
          '  "ℹ tests 1",',
          '  "ℹ suites 0",',
          '  "ℹ pass 1",',
          '  "ℹ fail 0",',
          '  "ℹ cancelled 0",',
          '  "ℹ skipped 0",',
          '  "ℹ todo 0",',
          '  "ℹ duration_ms 1.0",',
          '  "ok  fake/pkg  0.1s",',
          '].join("\\n"));',
          'test.todo("other");',
        ].join('\n'),
        'utf8',
      );
      const rSpecRowGo = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=spec', specRowGoSpoof],
        { cwd: tmp },
      );
      assert.equal(rSpecRowGo.code, 0);
      assert.equal(
        validateGreenTestExecution(rSpecRowGo, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0 #2: logged `✔` + 8-field spec footer + Go pass before final `pass 0` footer MUST fail full green',
      );

      // Spec run logging a complete fake TAP report before Node's real spec `pass 0` footer -> REJECTED!
      const specFakeTap = join(tmp, 'r19-spec-fake-tap.test.mjs');
      writeFileSync(
        specFakeTap,
        [
          'import { test } from "node:test";',
          'console.log("TAP version 13\\nok 1 - checkout\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n# duration_ms 1.0");',
          'test.todo("only");',
        ].join('\n'),
        'utf8',
      );
      const rSpecFakeTap = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=spec', specFakeTap],
        { cwd: tmp },
      );
      assert.equal(rSpecFakeTap.code, 0);
      assert.equal(validateGreenTestExecution(rSpecFakeTap, 'checkout').ok, false, 'spec run logging fake TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(rSpecFakeTap, undefined, { mode: 'full' }).ok, false, 'spec run logging fake TAP MUST fail full green');
    }

    // 52c. R4-02 P0 #3 & P1 #2: `--test-reporter=tap --test-reporter-destination=stderr` priority + compact pytest with stderr warning
    {
      const stderrTapGreenSpoof = join(tmp, 'r19-stderr-tap-green.test.mjs');
      writeFileSync(
        stderrTapGreenSpoof,
        'import { test } from "node:test";\nconsole.log("ok  fake/pkg  0.1s");\ntest.todo("other");\n',
        'utf8',
      );
      const rStg = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', '--test-reporter-destination=stderr', stderrTapGreenSpoof],
        { cwd: tmp },
      );
      assert.equal(rStg.code, 0);
      assert.equal(
        validateGreenTestExecution(rStg, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0 #3: stdout `ok fake/pkg 0.1s` MUST NOT override real TAP `# pass 0` on stderr',
      );

      const stderrTapRedSpoof = join(tmp, 'r19-stderr-tap-red.test.mjs');
      writeFileSync(
        stderrTapRedSpoof,
        'import { test } from "node:test";\nconsole.log("--- FAIL: checkout (0.01s)");\ntest("other", () => { throw new Error("other broke"); });\n',
        'utf8',
      );
      const rStr = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', '--test-reporter-destination=stderr', stderrTapRedSpoof],
        { cwd: tmp },
      );
      assert.notEqual(rStr.code, 0);
      assert.equal(
        validateRedTestFailure(rStr, 'checkout').ok,
        false,
        'R4-02 P0 #3: stdout `--- FAIL: checkout` MUST NOT override real TAP (`other` failed) on stderr',
      );

      // Positive control: genuine passing `checkout` on stderr passes BOTH focused & full green via `executeParameterizedCommand`!
      const stderrTapValid = join(tmp, 'r19-stderr-tap-valid.test.mjs');
      writeFileSync(stderrTapValid, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');
      const rStv = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap --test-reporter-destination=stderr {{file}}',
        { file: stderrTapValid },
        tmp,
      );
      assert.equal(rStv.code, 0);
      assert.equal(validateGreenTestExecution(rStv, 'checkout').ok, true, 'valid TAP on stderr MUST pass focused green');
      assert.equal(validateGreenTestExecution(rStv, undefined, { mode: 'full' }).ok, true, 'valid TAP on stderr MUST pass full green');

      // Dual-TAP spoof (fake TAP on stdout + real `# pass 0` TAP on stderr) -> REJECTED!
      const dualTapRun: CommandResult = {
        code: 0,
        stdout: 'TAP version 13\nok 1 - checkout\n1..1\n# tests 1\n# pass 1\n# fail 0\n',
        stderr: rStg.stderr,
      };
      assert.equal(validateGreenTestExecution(dualTapRun, 'checkout').ok, false, 'dual TAP streams MUST fail closed');
      assert.equal(validateGreenTestExecution(dualTapRun, undefined, { mode: 'full' }).ok, false, 'dual TAP streams MUST fail full green');

      // P1 #2: compact pytest `1 passed in 0.01s` on stdout + stderr warning -> ACCEPTED!
      assert.equal(
        validateGreenTestExecution(
          { code: 0, stdout: '1 passed in 0.01s\n', stderr: 'warning: optional tracing disabled\n' },
          undefined,
          { mode: 'full' },
        ).ok,
        true,
        'R4-02 P1 #2: compact pytest stdout summary with unrelated stderr warning MUST pass full green',
      );
    }

    // 52d. R4-02 P0 #4: Go JSON `[no tests to run]` rejected; cached & real Go JSON passes accepted!
    {
      const goJsonNoTests = [
        JSON.stringify({ Action: 'start', Package: 'example/pkg' }),
        JSON.stringify({ Action: 'output', Package: 'example/pkg', Output: 'testing: warning: no tests to run\n' }),
        JSON.stringify({ Action: 'output', Package: 'example/pkg', Output: 'PASS\n' }),
        JSON.stringify({ Action: 'output', Package: 'example/pkg', Output: 'ok  \texample/pkg\t0.012s [no tests to run]\n' }),
        JSON.stringify({ Action: 'pass', Package: 'example/pkg', Elapsed: 0.012 }),
      ].join('\n');
      assert.equal(
        validateGreenTestExecution({ code: 0, stdout: goJsonNoTests, stderr: '' }, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0 #4: Go JSON package pass with `[no tests to run]` and 0 test events MUST fail full green',
      );

      const goJsonCached = [
        JSON.stringify({ Action: 'start', Package: 'example/cached' }),
        JSON.stringify({ Action: 'output', Package: 'example/cached', Output: 'ok  \texample/cached\t(cached)\n' }),
        JSON.stringify({ Action: 'pass', Package: 'example/cached', Elapsed: 0 }),
      ].join('\n');
      assert.equal(
        validateGreenTestExecution({ code: 0, stdout: goJsonCached, stderr: '' }, undefined, { mode: 'full' }).ok,
        true,
        'R4-02 P0 #4: genuine cached Go JSON package pass MUST still pass full green',
      );

      assert.equal(
        validateGreenTestExecution({ code: 0, stdout: `${goJsonNoTests}\n${goJsonCached}`, stderr: '' }, undefined, { mode: 'full' }).ok,
        true,
        'R4-02 P0 #4: Go JSON run with one no-test package and one genuine passing package MUST pass full green',
      );
    }

    // 52e. R4-02 P1 #1: Shell command templates auto-inject `--test-reporter=tap` while leaving `node scripts/qa.mjs --test` untouched!
    {
      const passFile = join(tmp, 'r19-shell-pass.test.mjs');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');

      const rShC = await executeParameterizedCommand(
        cmd,
        "sh -c 'node --test {{file}}'",
        { file: passFile },
        tmp,
      );
      assert.equal(rShC.code, 0);
      assert.match(rShC.stdout, /^TAP version 1[34]/m, 'sh -c node --test MUST auto-inject --test-reporter=tap');
      assert.equal(validateGreenTestExecution(rShC, 'checkout').ok, true, 'sh -c node --test MUST pass focused green');
      assert.equal(validateGreenTestExecution(rShC, undefined, { mode: 'full' }).ok, true, 'sh -c node --test MUST pass full green');

      const rCompound = await executeParameterizedCommand(
        cmd,
        'node --test {{file}} && node --version',
        { file: passFile },
        tmp,
      );
      assert.equal(rCompound.code, 0);
      assert.match(rCompound.stdout, /^TAP version 1[34]/m, 'compound `node --test && node --version` MUST auto-inject --test-reporter=tap');
      assert.equal(validateGreenTestExecution(rCompound, 'checkout').ok, true, 'compound node --test MUST pass focused green');
      assert.equal(validateGreenTestExecution(rCompound, undefined, { mode: 'full' }).ok, true, 'compound node --test MUST pass full green');

      const rEnvAndPattern = await executeParameterizedCommand(
        cmd,
        'FOO=1 node --test --test-name-pattern={{test_name}} {{file}} && node --version',
        { file: passFile, test_name: 'checkout' },
        tmp,
      );
      assert.equal(rEnvAndPattern.code, 0);
      assert.equal(validateGreenTestExecution(rEnvAndPattern, 'checkout').ok, true, 'env-prefixed compound node --test MUST pass focused green');

      // Negative control: `sh -c 'node scripts/qa.mjs --test {{file}}'` MUST NOT be mutated!
      let capturedBin = '';
      let capturedArgs: string[] = [];
      const captureRunner: CommandRunner = {
        async run(bin, args) {
          capturedBin = bin;
          capturedArgs = args;
          return { code: 0, stdout: '', stderr: '' };
        },
      };
      await executeParameterizedCommand(
        captureRunner,
        "sh -c 'node scripts/qa.mjs --test {{file}}'",
        { file: passFile },
        tmp,
      );
      assert.equal(capturedBin, 'sh');
      assert.equal(
        capturedArgs.join(' ').includes('--test-reporter=tap'),
        false,
        'R4-02 P1 #1: `sh -c "node scripts/qa.mjs --test {{file}}"` MUST NOT inject --test-reporter=tap',
      );
    }

    // 52f. R4-02 P1 #3: Single logged `ℹ tests 1` under `--test-isolation=none` MUST still pass via `executeParameterizedCommand` (isolated TAP)!
    {
      const loggedInfoInTap = join(tmp, 'r19-logged-info-tap.test.mjs');
      writeFileSync(
        loggedInfoInTap,
        'import { test } from "node:test";\nconsole.log("ℹ tests 1");\ntest("checkout", () => {});\n',
        'utf8',
      );
      const rInfoTap = await executeParameterizedCommand(
        cmd,
        'node --test --test-isolation=none --test-reporter=tap {{file}}',
        { file: loggedInfoInTap },
        tmp,
      );
      assert.equal(rInfoTap.code, 0);
      assert.equal(rInfoTap.structuredTapReports?.length, 1);
      assert.equal(
        validateGreenTestExecution(rInfoTap, 'checkout').ok,
        true,
        'R4-02 P1 #3: logged `ℹ tests 1` before genuine isolated TAP pass MUST pass focused green',
      );
      assert.equal(
        validateGreenTestExecution(rInfoTap, undefined, { mode: 'full' }).ok,
        true,
        'R4-02 P1 #3: logged `ℹ tests 1` before genuine isolated TAP pass MUST pass full green',
      );
    }

    // 52g. R4-10 P1 #6: Disputed intermediate edge `C -> D` vs `D -> C` in `hasHumanReply`!
    {
      // Exact Codex Round 19 P1 #6 repro: top-level `[newer, B, C]`, `[C, D]`, `[D, A, older]` + expanded `[newer, D, C]` -> `unavailable`!
      const disputedLaterSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'dp2',
                    items: [
                      { message_id: 'om_newer_d1', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                      { message_id: 'om_B_d1', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                      { message_id: 'om_C_d1', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            if (pt === 'dp2') {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'dp3',
                    items: [
                      { message_id: 'om_C_d1', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                      { message_id: 'om_D_d1', sender: { id: 'ou_eve' }, create_time: '1764210005000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    { message_id: 'om_D_d1', sender: { id: 'ou_eve' }, create_time: '1764210005000' },
                    { message_id: 'om_A_d1', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                    {
                      message_id: 'om_older_d1',
                      thread_id: 'omt_d1',
                      sender: { id: 'ou_carol' },
                      create_time: '1764210003000',
                      thread_replies: [
                        { message_id: 'om_newer_tr_d1', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                        { message_id: 'om_D_d1', sender: { id: 'ou_eve' }, create_time: '1764210005000' },
                        { message_id: 'om_C_d1', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                      ],
                    },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      assert.equal(
        (await disputedLaterSensor.hasHumanReply('oc_r19_d1', 'om_A_d1')).status,
        'unavailable',
        'R4-10 P1 #6: disputed intermediate edge `C <-> D` breaking only path `B -> C -> D -> A` MUST return unavailable',
      );

      // Reverse direction: `[newer, A, C]`, `[C, D]`, `[D, B, older]` + expanded `[newer, D, C]` -> `unavailable` (never false `fresh`!)
      const disputedEarlierSensor = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_c, args) {
            const ptIdx = args.indexOf('--page-token');
            const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
            if (!pt) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'ep2',
                    items: [
                      { message_id: 'om_newer_d2', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                      { message_id: 'om_A_d2', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                      { message_id: 'om_C_d2', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            if (pt === 'ep2') {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: true,
                    page_token: 'ep3',
                    items: [
                      { message_id: 'om_C_d2', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                      { message_id: 'om_D_d2', sender: { id: 'ou_eve' }, create_time: '1764210005000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    { message_id: 'om_D_d2', sender: { id: 'ou_eve' }, create_time: '1764210005000' },
                    { message_id: 'om_B_d2', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                    {
                      message_id: 'om_older_d2',
                      thread_id: 'omt_d2',
                      sender: { id: 'ou_carol' },
                      create_time: '1764210003000',
                      thread_replies: [
                        { message_id: 'om_newer_tr_d2', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                        { message_id: 'om_D_d2', sender: { id: 'ou_eve' }, create_time: '1764210005000' },
                        { message_id: 'om_C_d2', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                      ],
                    },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      assert.equal(
        (await disputedEarlierSensor.hasHumanReply('oc_r19_d2', 'om_A_d2')).status,
        'unavailable',
        'R4-10 P1 #6: disputed intermediate edge `C <-> D` breaking only path `A -> C -> D -> B` MUST return unavailable (never fresh)',
      );

      // Positive control: undisputed direct `B -> A` alongside unrelated cycle `C <-> D` -> `stale`!
      const undisputedDirectWithSideCycle = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run() {
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    { message_id: 'om_newer_d3', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                    { message_id: 'om_B_d3', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                    { message_id: 'om_A_d3', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                    { message_id: 'om_C_d3', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                    { message_id: 'om_D_d3', sender: { id: 'ou_eve' }, create_time: '1764210005000' },
                    {
                      message_id: 'om_older_d3',
                      thread_id: 'omt_d3',
                      sender: { id: 'ou_carol' },
                      create_time: '1764210003000',
                      thread_replies: [
                        { message_id: 'om_newer_tr_d3', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                        { message_id: 'om_D_d3', sender: { id: 'ou_eve' }, create_time: '1764210005000' },
                        { message_id: 'om_C_d3', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                      ],
                    },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      assert.equal(
        (await undisputedDirectWithSideCycle.hasHumanReply('oc_r19_d3', 'om_A_d3')).status,
        'stale',
        'R4-10 P1 #6: undisputed direct `B -> A` MUST still return stale despite unrelated side cycle `C <-> D`',
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 53. Round 20 R4-02 (P0 x5, P1 x4, P2 x1) & R4-10 (P1 x1): Kernel-isolated TAP destinations, exit-hook spoofs, pre-header pytest, spec+stderr TAP, `| cat` fail rejection, skip-only Go JSON, testAborted red, pass&&todo, `if` & heredoc shell preservation, bare `ℹ tests 1` stderr, and unrelated Feishu cycle allowing fresh ───

test('Round 20 R4-02/R4-10: enforces kernel-isolated TAP destinations & raw exit-hook rejection, blocks pre-header pytest, dual Node streams, `| cat` fail, & skip-only Go JSON; preserves testAborted red, pass&&todo, `if`/heredoc shell scripts, pytest+stray `ℹ`, & unrelated-cycle Feishu fresh', async () => {
  const tmp = createTempDir('r20-all');
  try {
    const cmd = createHermeticCommandRunner();
    const triggers = makeBaseTriggers();

    // 53a. R4-02 P0 #1 & P1 #2: `process.on("exit")` spoofs (green TAP, red TAP, spec+Go) rejected BOTH raw AND via `executeParameterizedCommand`,
    // while authentic `pass && todo` via `executeParameterizedCommand` PASSES both focused and full green!
    {
      const capturedPass = [
        'TAP version 13',
        '# Subtest: checkout',
        'ok 1 - checkout',
        '  ---',
        '  duration_ms: 0.2',
        "  type: 'test'",
        '  ...',
        '1..1',
        '# tests 1',
        '# suites 0',
        '# pass 1',
        '# fail 0',
        '# cancelled 0',
        '# skipped 0',
        '# todo 0',
        '# duration_ms 1.0',
      ].join('\n');
      const capturedFail = [
        'TAP version 13',
        '# Subtest: checkout',
        'not ok 1 - checkout',
        '  ---',
        '  duration_ms: 0.2',
        "  type: 'test'",
        "  failureType: 'testCodeFailure'",
        "  error: 'fake'",
        "  code: 'ERR_TEST_FAILURE'",
        '  ...',
        '1..1',
        '# tests 1',
        '# suites 0',
        '# pass 0',
        '# fail 1',
        '# cancelled 0',
        '# skipped 0',
        '# todo 0',
        '# duration_ms 1.0',
      ].join('\n');

      // 1. Green TAP spoof at `process.on("exit")`
      const exitGreenFile = join(tmp, 'r20-exit-green.test.mjs');
      writeFileSync(
        exitGreenFile,
        `import { test } from "node:test";\nprocess.on("exit", () => { console.log(${JSON.stringify(capturedPass)}); });\ntest.todo("other");\n`,
        'utf8',
      );
      const rExitGreenRaw = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', exitGreenFile],
        { cwd: tmp },
      );
      assert.equal(rExitGreenRaw.code, 0);
      assert.equal(validateGreenTestExecution(rExitGreenRaw, 'checkout').ok, false, 'raw exit-hook TAP spoof MUST fail focused green');
      assert.equal(validateGreenTestExecution(rExitGreenRaw, undefined, { mode: 'full' }).ok, false, 'raw exit-hook TAP spoof MUST fail full green');

      const rExitGreenIso = await executeParameterizedCommand(
        cmd,
        'node --test --test-isolation=none {{file}}',
        { file: exitGreenFile },
        tmp,
      );
      assert.equal(rExitGreenIso.code, 0);
      assert.equal(rExitGreenIso.structuredTapReports?.length, 1);
      assert.equal(validateGreenTestExecution(rExitGreenIso, 'checkout').ok, false, 'isolated exit-hook TAP spoof MUST fail focused green');
      assert.equal(validateGreenTestExecution(rExitGreenIso, undefined, { mode: 'full' }).ok, false, 'isolated exit-hook TAP spoof MUST fail full green');

      // 2. Red TAP spoof at `process.on("exit")`
      const exitRedFile = join(tmp, 'r20-exit-red.test.mjs');
      writeFileSync(
        exitRedFile,
        `import { test } from "node:test";\nprocess.on("exit", () => { console.log(${JSON.stringify(capturedFail)}); });\ntest("other", () => { throw new Error("other broke"); });\n`,
        'utf8',
      );
      const rExitRedRaw = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', exitRedFile],
        { cwd: tmp },
      );
      assert.notEqual(rExitRedRaw.code, 0);
      assert.equal(validateRedTestFailure(rExitRedRaw, 'checkout').ok, false, 'raw exit-hook red TAP spoof MUST fail red');

      const rExitRedIso = await executeParameterizedCommand(
        cmd,
        'node --test --test-isolation=none {{file}}',
        { file: exitRedFile },
        tmp,
      );
      assert.notEqual(rExitRedIso.code, 0);
      assert.equal(rExitRedIso.structuredTapReports?.length, 1);
      assert.equal(validateRedTestFailure(rExitRedIso, 'checkout').ok, false, 'isolated exit-hook red TAP spoof MUST fail red');
      assert.equal(validateRedTestFailure(rExitRedIso, 'other').ok, true, 'isolated exit-hook run MUST still identify genuine failing `other`');

      // 3. Spec reporter + `ok fake/pkg 0.1s` at `process.on("exit")`
      const exitSpecGoFile = join(tmp, 'r20-exit-spec-go.test.mjs');
      writeFileSync(
        exitSpecGoFile,
        'import { test } from "node:test";\nprocess.on("exit", () => { console.log("ok  fake/pkg  0.1s"); });\ntest.todo("other");\n',
        'utf8',
      );
      const rExitSpecGo = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=spec', exitSpecGoFile],
        { cwd: tmp },
      );
      assert.equal(rExitSpecGo.code, 0);
      assert.equal(
        validateGreenTestExecution(rExitSpecGo, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0 #1: spec reporter printing `ok fake/pkg 0.1s` at process exit after `ℹ pass 0` MUST fail full green',
      );

      // 4. P1 #2: Two explicit TAP commands joined by `&&` (`pass.mjs` then `todo.mjs`) via `executeParameterizedCommand` PASSES BOTH focused & full green!
      const passFile = join(tmp, 'r20-pass.test.mjs');
      const todoFile = join(tmp, 'r20-todo.test.mjs');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');
      writeFileSync(todoFile, 'import { test } from "node:test";\ntest.todo("other");\n', 'utf8');
      const rPassThenTodo = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{f1}} && node --test --test-reporter=tap {{f2}}',
        { f1: passFile, f2: todoFile },
        tmp,
      );
      assert.equal(rPassThenTodo.code, 0);
      assert.equal(rPassThenTodo.structuredTapReports?.length, 2);
      assert.equal(
        validateGreenTestExecution(rPassThenTodo, 'checkout', { mode: 'focused' }).ok,
        true,
        'R4-02 P1 #2: `pass.mjs && todo.mjs` via executeParameterizedCommand MUST pass focused green',
      );
      assert.equal(
        validateGreenTestExecution(rPassThenTodo, undefined, { mode: 'full' }).ok,
        true,
        'R4-02 P1 #2: `pass.mjs && todo.mjs` via executeParameterizedCommand MUST pass full green',
      );
    }

    // 53b. R4-02 P0 #2: Pre-header pytest lines (`FAILED tests/test_x.py::checkout` & `tests/test_x.py::checkout PASSED`) MUST NOT fall through `preTap`!
    {
      const preTapPyRed = join(tmp, 'r20-pretap-py-red.test.mjs');
      writeFileSync(
        preTapPyRed,
        'import { test } from "node:test";\nconsole.log("FAILED tests/test_x.py::checkout");\ntest("other", () => { throw new Error("other fail"); });\n',
        'utf8',
      );
      const rPyRed = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', preTapPyRed],
        { cwd: tmp },
      );
      assert.notEqual(rPyRed.code, 0);
      assert.equal(
        validateRedTestFailure(rPyRed, 'checkout').ok,
        false,
        'R4-02 P0 #2: pre-header logged `FAILED tests/test_x.py::checkout` MUST NOT satisfy red',
      );

      const preTapPyGreen = join(tmp, 'r20-pretap-py-green.test.mjs');
      writeFileSync(
        preTapPyGreen,
        'import { test } from "node:test";\nconsole.log("tests/test_x.py::checkout PASSED");\ntest("other", () => {});\n',
        'utf8',
      );
      const rPyGreen = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', preTapPyGreen],
        { cwd: tmp },
      );
      assert.equal(rPyGreen.code, 0);
      assert.equal(
        validateGreenTestExecution(rPyGreen, 'checkout').ok,
        false,
        'R4-02 P0 #2: pre-header logged `tests/test_x.py::checkout PASSED` MUST NOT satisfy focused green',
      );
    }

    // 53c. R4-02 P0 #3: Logged TAP on `stderr` MUST NOT override configured `spec` reporter on `stdout`!
    {
      const specStderrTapGreen = join(tmp, 'r20-spec-stderr-tap-green.test.mjs');
      writeFileSync(
        specStderrTapGreen,
        'import { test } from "node:test";\nconsole.error("TAP version 13\\n# Subtest: checkout\\nok 1 - checkout\\n  ---\\n  duration_ms: 0.2\\n  type: \'test\'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n# duration_ms 1.0");\ntest.todo("other");\n',
        'utf8',
      );
      const rSpecErrGreen = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=spec', specStderrTapGreen],
        { cwd: tmp },
      );
      assert.equal(rSpecErrGreen.code, 0);
      assert.equal(validateGreenTestExecution(rSpecErrGreen, 'checkout').ok, false, 'R4-02 P0 #3: stderr TAP MUST NOT override stdout spec on focused green');
      assert.equal(validateGreenTestExecution(rSpecErrGreen, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #3: stderr TAP MUST NOT override stdout spec on full green');

      const specStderrTapRed = join(tmp, 'r20-spec-stderr-tap-red.test.mjs');
      writeFileSync(
        specStderrTapRed,
        'import { test } from "node:test";\nconsole.error("TAP version 13\\n# Subtest: checkout\\nnot ok 1 - checkout\\n  ---\\n  duration_ms: 0.2\\n  type: \'test\'\\n  failureType: \'testCodeFailure\'\\n  error: \'fake\'\\n  code: \'ERR_TEST_FAILURE\'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 0\\n# fail 1\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n# duration_ms 1.0");\ntest("other", () => { throw new Error("other broke"); });\n',
        'utf8',
      );
      const rSpecErrRed = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=spec', specStderrTapRed],
        { cwd: tmp },
      );
      assert.notEqual(rSpecErrRed.code, 0);
      assert.equal(validateRedTestFailure(rSpecErrRed, 'checkout').ok, false, 'R4-02 P0 #3: stderr TAP MUST NOT override stdout spec on red');
    }

    // 53d. R4-02 P0 #4: `node --test {{file}} | cat` (exit 0 despite TAP `# fail 1`) MUST FAIL BOTH focused AND full green!
    {
      const mixedFile = join(tmp, 'r20-pipe-fail.test.mjs');
      writeFileSync(
        mixedFile,
        'import { test } from "node:test";\ntest("checkout", () => {});\ntest("other", () => { throw new Error("other broke"); });\n',
        'utf8',
      );
      const rPipe = await executeParameterizedCommand(
        cmd,
        'node --test {{file}} | cat',
        { file: mixedFile },
        tmp,
      );
      assert.equal(rPipe.code, 0);
      assert.equal(validateGreenTestExecution(rPipe, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #4: `| cat` with `# fail 1` MUST fail focused green');
      assert.equal(validateGreenTestExecution(rPipe, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #4: `| cat` with `# fail 1` MUST fail full green');
      // Also verify raw stream without `structuredTapReports` fails closed on `# fail 1`!
      const rawPipe: CommandResult = { code: 0, stdout: rPipe.stdout, stderr: rPipe.stderr };
      assert.equal(validateGreenTestExecution(rawPipe, 'checkout', { mode: 'focused' }).ok, false, 'raw TAP with `# fail 1` MUST fail focused green');
      assert.equal(validateGreenTestExecution(rawPipe, undefined, { mode: 'full' }).ok, false, 'raw TAP with `# fail 1` MUST fail full green');
    }

    // 53e. R4-02 P0 #5: Skip-only Go JSON package MUST fail full green while cached Go JSON package STILL passes!
    {
      const goJsonSkipOnly = [
        JSON.stringify({ Action: 'start', Package: 'example/skiponly' }),
        JSON.stringify({ Action: 'run', Package: 'example/skiponly', Test: 'TestOnly' }),
        JSON.stringify({ Action: 'skip', Package: 'example/skiponly', Test: 'TestOnly', Elapsed: 0 }),
        JSON.stringify({ Action: 'pass', Package: 'example/skiponly', Elapsed: 0.001 }),
      ].join('\n');
      assert.equal(
        validateGreenTestExecution({ code: 0, stdout: goJsonSkipOnly, stderr: '' }, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0 #5: skip-only Go JSON package MUST fail full green',
      );
      const goJsonCached = [
        JSON.stringify({ Action: 'start', Package: 'example/cached' }),
        JSON.stringify({ Action: 'output', Package: 'example/cached', Output: 'ok  \texample/cached\t(cached)\n' }),
        JSON.stringify({ Action: 'pass', Package: 'example/cached', Elapsed: 0 }),
      ].join('\n');
      assert.equal(
        validateGreenTestExecution({ code: 0, stdout: goJsonCached, stderr: '' }, undefined, { mode: 'full' }).ok,
        true,
        'R4-02 P0 #5: cached Go JSON package (0 Test events) MUST still pass full green',
      );
    }

    // 53f. R4-02 P1 #1: Genuine red `checkout` alongside unrelated `testAborted` (`fail 1`, `cancelled 1`) MUST PASS red!
    {
      const abortedBesideRed = [
        'TAP version 13',
        '# Subtest: checkout',
        'not ok 1 - checkout',
        '  ---',
        '  duration_ms: 0.3',
        "  type: 'test'",
        "  failureType: 'testCodeFailure'",
        "  error: 'assertion failed'",
        "  code: 'ERR_ASSERTION'",
        '  ...',
        '# Subtest: cancelled_other',
        'not ok 2 - cancelled_other',
        '  ---',
        '  duration_ms: 0.1',
        "  type: 'test'",
        "  failureType: 'testAborted'",
        "  error: 'The test was aborted'",
        "  code: 'ERR_TEST_FAILURE'",
        '  ...',
        '1..2',
        '# tests 2',
        '# suites 0',
        '# pass 0',
        '# fail 1',
        '# cancelled 1',
        '# skipped 0',
        '# todo 0',
        '# duration_ms 5.0',
      ].join('\n');
      assert.equal(
        validateRedTestFailure(
          { code: 1, stdout: abortedBesideRed, stderr: '', structuredTapReports: [abortedBesideRed] },
          'checkout',
        ).ok,
        true,
        'R4-02 P1 #1: unrelated `testAborted` (`cancelled 1`) MUST NOT invalidate genuine failing `checkout` (`fail 1`)',
      );
    }

    // 53g. R4-02 P1 #3 & P2 #1: `if node --test {{file}}` auto-injects TAP, while `cat <<EOF` / `<<-EOF` here-doc body is preserved verbatim!
    {
      const passFile = join(tmp, 'r20-if-pass.test.mjs');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');
      const rIf = await executeParameterizedCommand(
        cmd,
        "sh -c 'if node --test {{file}}; then :; else exit 1; fi'",
        { file: passFile },
        tmp,
      );
      assert.equal(rIf.code, 0);
      assert.match(rIf.stdout, /^TAP version 1[34]/m, 'R4-02 P1 #3: `if node --test` MUST inject TAP reporter');
      assert.equal(validateGreenTestExecution(rIf, 'checkout').ok, true, 'R4-02 P1 #3: `if node --test` MUST pass focused green');
      assert.equal(validateGreenTestExecution(rIf, undefined, { mode: 'full' }).ok, true, 'R4-02 P1 #3: `if node --test` MUST pass full green');

      // P2 #1: POSIX `<<EOF` and `<<-EOF` here-documents MUST preserve literal `node --test example.mjs` body verbatim!
      const capturedScripts: string[] = [];
      const captureRunner: CommandRunner = {
        async run(_bin, args) {
          const cIdx = args.indexOf('-c');
          if (cIdx >= 0 && args[cIdx + 1]) capturedScripts.push(args[cIdx + 1]!);
          return { code: 0, stdout: '', stderr: '' };
        },
      };
      const heredocTemplate = "sh -c 'cat <<EOF\nnode --test example.mjs\nEOF\ncat <<-DONE\n\tnode --test tabbed.mjs\n\tDONE\n'";
      await executeParameterizedCommand(captureRunner, heredocTemplate, {}, tmp);
      assert.equal(capturedScripts.length, 1);
      assert.equal(
        capturedScripts[0],
        'cat <<EOF\nnode --test example.mjs\nEOF\ncat <<-DONE\n\tnode --test tabbed.mjs\n\tDONE\n',
        'R4-02 P2 #1: POSIX here-doc bodies MUST NOT be rewritten by shell TAP injection',
      );
    }

    // 53h. R4-02 P1 #4: Compact pytest `1 passed in 0.01s` on stdout + bare `ℹ tests 1` on stderr MUST pass full green!
    {
      assert.equal(
        validateGreenTestExecution(
          { code: 0, stdout: '1 passed in 0.01s\n', stderr: 'ℹ tests 1\n' },
          undefined,
          { mode: 'full' },
        ).ok,
        true,
        'R4-02 P1 #4: lone `ℹ tests 1` on stderr MUST NOT suppress valid compact pytest stdout summary',
      );
    }

    // 53i. R4-10 P1 #7: Unrelated `C <-> D` cycle MUST NOT block independently proven undisputed `A -> B` `fresh` result!
    {
      const undisputedFreshWithSideCycle = new FeishuSensor({
        triggers,
        selfUserId: 'ou_me',
        cmd: {
          async run() {
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  has_more: false,
                  items: [
                    { message_id: 'om_newer_f1', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                    { message_id: 'om_A_f1', sender: { id: 'ou_alice' }, create_time: '1764210005000' },
                    { message_id: 'om_B_f1', sender: { id: 'ou_me' }, create_time: '1764210005000' },
                    { message_id: 'om_C_f1', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                    { message_id: 'om_D_f1', sender: { id: 'ou_eve' }, create_time: '1764210005000' },
                    {
                      message_id: 'om_older_f1',
                      thread_id: 'omt_f1',
                      sender: { id: 'ou_carol' },
                      create_time: '1764210003000',
                      thread_replies: [
                        { message_id: 'om_newer_tr_f1', sender: { id: 'ou_bob' }, create_time: '1764210007000' },
                        { message_id: 'om_D_f1', sender: { id: 'ou_eve' }, create_time: '1764210005000' },
                        { message_id: 'om_C_f1', sender: { id: 'ou_dave' }, create_time: '1764210005000' },
                      ],
                    },
                  ],
                },
              }),
              stderr: '',
            };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      assert.equal(
        (await undisputedFreshWithSideCycle.hasHumanReply('oc_r20_f1', 'om_A_f1')).status,
        'fresh',
        'R4-10 P1 #7: undisputed direct `A -> B` MUST return fresh despite unrelated side cycle `C <-> D`',
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 54. Round 21 R4-02 (P0 x4, P1 x3, P2 x1): Mixed spec+exit-hook TAP & raw 2-positive TAP, shell loop mktemp & explicit-stdout failure beside isolated pass, interrupted `process.exit(3) | cat`, Pytest ERROR & Go JSON FailedBuild, testTimeoutFailure red, pytest prose log, Bash `<<<hello`, and quoted empty `<<''` ───

test('Round 21 R4-02: blocks spec+exit-hook TAP, raw 2-positive multi-TAP, shell loop overwrite, unisolated failure beside isolated pass, interrupted process.exit(3), Pytest ERROR, & Go JSON FailedBuild; preserves testTimeoutFailure red, pytest log prose, Bash <<<hello, & quoted empty <<"" heredocs', async () => {
  const tmp = createTempDir('r21-all');
  try {
    const cmd = createHermeticCommandRunner();

    const capturedPassTap = [
      'TAP version 13',
      '# Subtest: checkout',
      'ok 1 - checkout',
      '  ---',
      '  duration_ms: 0.2',
      "  type: 'test'",
      '  ...',
      '1..1',
      '# tests 1',
      '# suites 0',
      '# pass 1',
      '# fail 0',
      '# cancelled 0',
      '# skipped 0',
      '# todo 0',
      '# duration_ms 1.0',
    ].join('\n');
    const capturedFailTap = [
      'TAP version 13',
      '# Subtest: checkout',
      'not ok 1 - checkout',
      '  ---',
      '  duration_ms: 0.2',
      "  type: 'test'",
      "  failureType: 'testCodeFailure'",
      "  error: 'fake'",
      "  code: 'ERR_TEST_FAILURE'",
      '  ...',
      '1..1',
      '# tests 1',
      '# suites 0',
      '# pass 0',
      '# fail 1',
      '# cancelled 0',
      '# skipped 0',
      '# todo 0',
      '# duration_ms 1.0',
    ].join('\n');

    // 54a. R4-02 P0 #1: `--test-reporter=spec` + exit hook printing TAP (red & green), PLUS raw 2-positive TAP segments (`other` pass + exit hook `checkout` pass, AND `types.js` + exit hook `checkout` pass) -> ALL REJECTED!
    {
      const specExitRed = join(tmp, 'r21-spec-exit-red.test.mjs');
      writeFileSync(
        specExitRed,
        `import { test } from "node:test";\nprocess.on("exit", () => { console.log(${JSON.stringify(capturedFailTap)}); });\ntest("other", () => { throw new Error("other broke"); });\n`,
        'utf8',
      );
      const rSpecExitRed = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=spec', specExitRed],
        { cwd: tmp },
      );
      assert.notEqual(rSpecExitRed.code, 0);
      assert.equal(
        validateRedTestFailure(rSpecExitRed, 'checkout').ok,
        false,
        'R4-02 P0 #1: `--test-reporter=spec` with exit-hook failing TAP MUST fail red',
      );

      const specExitGreen = join(tmp, 'r21-spec-exit-green.test.mjs');
      writeFileSync(
        specExitGreen,
        `import { test } from "node:test";\nprocess.on("exit", () => { console.log(${JSON.stringify(capturedPassTap)}); });\ntest.todo("other");\n`,
        'utf8',
      );
      const rSpecExitGreen = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=spec', specExitGreen],
        { cwd: tmp },
      );
      assert.equal(rSpecExitGreen.code, 0);
      assert.equal(validateGreenTestExecution(rSpecExitGreen, 'checkout').ok, false, 'spec + exit-hook TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(rSpecExitGreen, undefined, { mode: 'full' }).ok, false, 'spec + exit-hook TAP MUST fail full green');

      // Raw 2-positive TAP segments (`other` passes + exit-hook prints passing `checkout` TAP with explicit stdout destination)
      const twoPosExit = join(tmp, 'r21-two-pos-exit.test.mjs');
      writeFileSync(
        twoPosExit,
        `import { test } from "node:test";\nprocess.on("exit", () => { console.log(${JSON.stringify(capturedPassTap)}); });\ntest("other", () => {});\n`,
        'utf8',
      );
      const rTwoPos = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', '--test-reporter-destination=stdout', twoPosExit],
        { cwd: tmp },
      );
      assert.equal(rTwoPos.code, 0);
      assert.equal(
        validateGreenTestExecution(rTwoPos, 'checkout', { mode: 'focused' }).ok,
        false,
        'R4-02 P0 #1: raw multi-TAP with 2 positive segments MUST fail focused green',
      );

      // `types.js` (0 leaf passes, `# pass 1`) + exit-hook fake `checkout` TAP -> MUST fail full green too!
      const typesExit = join(tmp, 'r21-types-exit.js');
      writeFileSync(
        typesExit,
        `process.on("exit", () => { console.log(${JSON.stringify(capturedPassTap)}); });\nexport const X = 1;\n`,
        'utf8',
      );
      const rTypesExit = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', '--test-reporter-destination=stdout', typesExit],
        { cwd: tmp },
      );
      assert.equal(rTypesExit.code, 0);
      assert.equal(
        validateGreenTestExecution(rTypesExit, undefined, { mode: 'full' }).ok,
        false,
        'R4-02 P0 #1: `types.js` (0 leaf passes) + exit-hook fake leaf TAP MUST fail full green',
      );
    }

    // 54b. R4-02 P0 #2: Compound command (`isolated pass && explicit-stdout fail | cat`) AND shell loop (`for f in fail pass; do node --test "$f"; done`) MUST fail BOTH green gates!
    {
      const passFile = join(tmp, 'r21-pass.test.mjs');
      const failFile = join(tmp, 'r21-fail.test.mjs');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');
      writeFileSync(failFile, 'import { test } from "node:test";\ntest("other", () => { throw new Error("boom"); });\n', 'utf8');

      // 1. Passing isolated command + failing explicit-stdout TAP command piped to `cat`
      const rCompoundFail = await executeParameterizedCommand(
        cmd,
        'node --test {{passFile}} && node --test --test-reporter=tap --test-reporter-destination=stdout {{failFile}} | cat',
        { passFile, failFile },
        tmp,
      );
      assert.equal(rCompoundFail.code, 0);
      assert.ok((rCompoundFail.structuredTapReports?.length ?? 0) >= 1);
      assert.equal(validateGreenTestExecution(rCompoundFail, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #2: explicit-stdout failure beside isolated pass MUST fail focused green');
      assert.equal(validateGreenTestExecution(rCompoundFail, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #2: explicit-stdout failure beside isolated pass MUST fail full green');

      // 2. Shell loop running `failFile` then `passFile` with unique `mktemp` destinations (NO overwrite!)
      const rLoop = await executeParameterizedCommand(
        cmd,
        `sh -c 'for f in "$1" "$2"; do node --test "$f"; done' _ {{failFile}} {{passFile}}`,
        { failFile, passFile },
        tmp,
      );
      assert.equal(rLoop.code, 0);
      assert.equal(rLoop.structuredTapReports?.length, 2, 'shell loop MUST produce 2 distinct mktemp TAP files (no overwrite)');
      assert.equal(validateGreenTestExecution(rLoop, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #2: shell loop with failing iteration 1 MUST fail focused green');
      assert.equal(validateGreenTestExecution(rLoop, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #2: shell loop with failing iteration 1 MUST fail full green');
    }

    // 54c. R4-02 P0 #3: Interrupted TAP run (`checkout` passes, then 2nd test calls `process.exit(3)` piped to `cat` -> no plan or footer) MUST fail BOTH green gates (isolated AND raw)!
    {
      const exitMidFile = join(tmp, 'r21-exit-mid.test.mjs');
      writeFileSync(
        exitMidFile,
        [
          'import { test } from "node:test";',
          'test("checkout", () => {});',
          'test("crashes", () => { process.exit(3); });',
        ].join('\n'),
        'utf8',
      );
      const rIntExplicit = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap --test-reporter-destination=stdout {{file}} | cat',
        { file: exitMidFile },
        tmp,
      );
      assert.equal(rIntExplicit.code, 0);
      assert.equal(validateGreenTestExecution(rIntExplicit, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #3: interrupted raw TAP without plan/footer MUST fail focused green');
      assert.equal(validateGreenTestExecution(rIntExplicit, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #3: interrupted raw TAP without plan/footer MUST fail full green');

      const rIntIso = await executeParameterizedCommand(
        cmd,
        'node --test {{file}} | cat',
        { file: exitMidFile },
        tmp,
      );
      assert.equal(rIntIso.code, 0);
      assert.equal(validateGreenTestExecution(rIntIso, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #3: interrupted isolated TAP without plan/footer MUST fail focused green');
      assert.equal(validateGreenTestExecution(rIntIso, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #3: interrupted isolated TAP without plan/footer MUST fail full green');
    }

    // 54d. R4-02 P0 #4 & P1 #3: Pytest `ERROR` & Go JSON package `Action: "fail"` / `FailedBuild` rejected on green (and `ERROR` rejected on red); ordinary pytest log prose `Retry simulation saw 1 failed attempt` ACCEPTED!
    {
      const pytestWithError = [
        'tests/test_shop.py::checkout PASSED',
        'tests/test_shop.py::setup_broken ERROR',
        '=== 1 passed, 1 error in 0.02s ===',
      ].join('\n');
      assert.equal(validateGreenTestExecution({ code: 0, stdout: pytestWithError, stderr: '' }, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #4: Pytest ERROR MUST fail focused green');
      assert.equal(validateGreenTestExecution({ code: 0, stdout: pytestWithError, stderr: '' }, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #4: Pytest ERROR MUST fail full green');
      assert.equal(validateRedTestFailure({ code: 1, stdout: 'tests/test_shop.py::checkout ERROR\n=== 1 error in 0.01s ===\n', stderr: '' }, 'checkout').ok, false, 'R4-02 P0 #4: Pytest ERROR MUST NOT satisfy red');

      const goJsonFailedBuild = [
        JSON.stringify({ Action: 'run', Package: 'example/a', Test: 'TestCheckout' }),
        JSON.stringify({ Action: 'pass', Package: 'example/a', Test: 'TestCheckout', Elapsed: 0.01 }),
        JSON.stringify({ Action: 'pass', Package: 'example/a', Elapsed: 0.01 }),
        JSON.stringify({ Action: 'fail', Package: 'example/b', Elapsed: 0, FailedBuild: 'example/b' }),
      ].join('\n');
      assert.equal(validateGreenTestExecution({ code: 0, stdout: goJsonFailedBuild, stderr: '' }, 'TestCheckout', { mode: 'focused' }).ok, false, 'R4-02 P0 #4: Go JSON package Action:"fail" / FailedBuild MUST fail focused green');
      assert.equal(validateGreenTestExecution({ code: 0, stdout: goJsonFailedBuild, stderr: '' }, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #4: Go JSON package Action:"fail" / FailedBuild MUST fail full green');

      // P1 #3: Ordinary pytest log text `Retry simulation saw 1 failed attempt` MUST NOT reject valid focused/full green!
      const pytestWithProse = [
        'Retry simulation saw 1 failed attempt',
        'tests/test_shop.py::checkout PASSED',
        '1 passed in 0.01s',
      ].join('\n');
      assert.equal(validateGreenTestExecution({ code: 0, stdout: pytestWithProse, stderr: '' }, 'checkout', { mode: 'focused' }).ok, true, 'R4-02 P1 #3: pytest prose log `1 failed attempt` MUST pass focused green');
      assert.equal(validateGreenTestExecution({ code: 0, stdout: pytestWithProse, stderr: '' }, undefined, { mode: 'full' }).ok, true, 'R4-02 P1 #3: pytest prose log `1 failed attempt` MUST pass full green');
    }

    // 54e. R4-02 P1 #2: Real Node 24 `testTimeoutFailure` alongside failing `checkout` (`# fail 1, # cancelled 1`) MUST PASS red for `checkout` (and reject red for the timed-out test)!
    {
      const timeoutBesideRed = join(tmp, 'r21-timeout-red.test.mjs');
      writeFileSync(
        timeoutBesideRed,
        [
          'import { test } from "node:test";',
          'test("checkout", () => { throw new Error("expected bug"); });',
          'test("slow_other", { timeout: 25 }, async () => { await new Promise((r) => setTimeout(r, 500)); });',
        ].join('\n'),
        'utf8',
      );
      const rTimeoutRed = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap {{file}}',
        { file: timeoutBesideRed },
        tmp,
      );
      assert.notEqual(rTimeoutRed.code, 0);
      assert.match(rTimeoutRed.stdout, /testTimeoutFailure/);
      assert.equal(
        validateRedTestFailure(rTimeoutRed, 'checkout').ok,
        true,
        'R4-02 P1 #2: unrelated `testTimeoutFailure` (`# cancelled 1`) MUST NOT invalidate genuine red `checkout`',
      );
      assert.equal(
        validateRedTestFailure(rTimeoutRed, 'slow_other').ok,
        false,
        'R4-02 P1 #2: timed-out `slow_other` itself MUST STILL be rejected as red',
      );
    }

    // 54f. R4-02 P1 #4 & P2 #1: Bash here-string `false && cat <<<hello\nnode --test {{file}}` injects TAP on line 2, while quoted empty here-doc `cat <<''` preserves body verbatim!
    {
      const passFile = join(tmp, 'r21-herestring-pass.test.mjs');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');
      const rHereStr = await executeParameterizedCommand(
        cmd,
        "bash -c 'false && cat <<<hello\nnode --test {{file}}'",
        { file: passFile },
        tmp,
      );
      assert.equal(rHereStr.code, 0);
      assert.match(rHereStr.stdout, /^TAP version 1[34]/m, 'R4-02 P1 #4: Bash `<<<hello` MUST NOT suppress TAP injection on next line');
      assert.equal(validateGreenTestExecution(rHereStr, 'checkout').ok, true, 'R4-02 P1 #4: command after `<<<hello` MUST pass focused green');
      assert.equal(validateGreenTestExecution(rHereStr, undefined, { mode: 'full' }).ok, true, 'R4-02 P1 #4: command after `<<<hello` MUST pass full green');

      const capturedScripts: string[] = [];
      const captureRunner: CommandRunner = {
        async run(_bin, args) {
          const cIdx = args.indexOf('-c');
          if (cIdx >= 0 && args[cIdx + 1]) capturedScripts.push(args[cIdx + 1]!);
          return { code: 0, stdout: '', stderr: '' };
        },
      };
      const emptyDelimScript = "cat <<''\nnode --test example.mjs\n\n";
      await executeParameterizedCommand(captureRunner, `sh -c "${emptyDelimScript}"`, {}, tmp);
      assert.equal(capturedScripts.length, 1);
      assert.equal(
        capturedScripts[0],
        emptyDelimScript,
        'R4-02 P2 #1: quoted empty here-doc `cat <<\'\'` MUST preserve literal body verbatim',
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 55. Round 22 R4-02 (P0 x5, P1 x2, P2 x1): Explicit `dot` reporter isolation & raw rejection, missing test file 0-byte mktemp & startup errors, `sed 1d` banner-stripped interrupted TAP, dual-stream & preTap failure scanning, Vitest colonless `Test Files  1 failed | 1 passed (2)`, duration-bearing pytest prose `1 failed attempt in 0.02s`, 2 logged `ℹ` counters before raw TAP, and bare multiline template preservation ───

test('Round 22 R4-02: blocks explicit dot exit-hook TAP, missing test file beside isolated pass, sed 1d interrupted TAP, companion-stream & preTap Go/Pytest failures, and Vitest colonless Test Files; preserves duration-bearing pytest prose, 2 logged ℹ counters before raw TAP, and bare multiline heredoc whitespace', async () => {
  const tmp = createTempDir('r22-all');
  try {
    const cmd = createHermeticCommandRunner();

    const capturedPassTap = [
      'TAP version 13',
      '# Subtest: checkout',
      'ok 1 - checkout',
      '  ---',
      '  duration_ms: 0.2',
      "  type: 'test'",
      '  ...',
      '1..1',
      '# tests 1',
      '# suites 0',
      '# pass 1',
      '# fail 0',
      '# cancelled 0',
      '# skipped 0',
      '# todo 0',
      '# duration_ms 1.0',
    ].join('\n');
    const capturedFailTap = [
      'TAP version 13',
      '# Subtest: checkout',
      'not ok 1 - checkout',
      '  ---',
      '  duration_ms: 0.2',
      "  type: 'test'",
      "  failureType: 'testCodeFailure'",
      "  error: 'fake'",
      "  code: 'ERR_TEST_FAILURE'",
      '  ...',
      '1..1',
      '# tests 1',
      '# suites 0',
      '# pass 0',
      '# fail 1',
      '# cancelled 0',
      '# skipped 0',
      '# todo 0',
      '# duration_ms 1.0',
    ].join('\n');

    // 55a. R4-02 P0 #1: Explicit `--test-reporter=dot` with exit-hook TAP MUST fail BOTH raw AND via `executeParameterizedCommand` (red & green)!
    {
      const dotRedFile = join(tmp, 'r22-dot-red.test.mjs');
      writeFileSync(
        dotRedFile,
        `import { test } from "node:test";\nprocess.on("exit", () => { console.log(${JSON.stringify(capturedFailTap)}); });\ntest("other", () => { throw new Error("other broke"); });\n`,
        'utf8',
      );
      const rDotRedRaw = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=dot', dotRedFile],
        { cwd: tmp },
      );
      assert.notEqual(rDotRedRaw.code, 0);
      assert.equal(validateRedTestFailure(rDotRedRaw, 'checkout').ok, false, 'raw dot + exit-hook failing TAP MUST fail red');

      const rDotRedIso = await executeParameterizedCommand(
        cmd,
        'node --test --test-isolation=none --test-reporter=dot {{file}}',
        { file: dotRedFile },
        tmp,
      );
      assert.notEqual(rDotRedIso.code, 0);
      assert.equal(rDotRedIso.structuredTapReports?.length, 1);
      assert.equal(validateRedTestFailure(rDotRedIso, 'checkout').ok, false, 'isolated dot + exit-hook failing TAP MUST fail red for checkout');
      assert.equal(validateRedTestFailure(rDotRedIso, 'other').ok, true, 'isolated dot run MUST still identify genuine failing other');

      const dotGreenFile = join(tmp, 'r22-dot-green.test.mjs');
      writeFileSync(
        dotGreenFile,
        `import { test } from "node:test";\nprocess.on("exit", () => { console.log(${JSON.stringify(capturedPassTap)}); });\ntest.todo("other");\n`,
        'utf8',
      );
      const dotGreenCrossStreamFile = join(tmp, 'r22-dot-green-stderr.test.mjs');
      writeFileSync(
        dotGreenCrossStreamFile,
        `import { test } from "node:test";\nprocess.on("exit", () => { console.error(${JSON.stringify(capturedPassTap)}); });\ntest.todo("other");\n`,
        'utf8',
      );
      const rDotGreenRaw = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=dot', dotGreenCrossStreamFile],
        { cwd: tmp },
      );
      assert.equal(rDotGreenRaw.code, 0);
      assert.equal(validateGreenTestExecution(rDotGreenRaw, 'checkout').ok, false, 'raw dot + stderr exit-hook passing TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(rDotGreenRaw, undefined, { mode: 'full' }).ok, false, 'raw dot + stderr exit-hook passing TAP MUST fail full green');

      const rDotGreenIso = await executeParameterizedCommand(
        cmd,
        'node --test --test-isolation=none --test-reporter=dot {{file}}',
        { file: dotGreenFile },
        tmp,
      );
      assert.equal(rDotGreenIso.code, 0);
      assert.equal(rDotGreenIso.structuredTapReports?.length, 1);
      assert.equal(validateGreenTestExecution(rDotGreenIso, 'checkout').ok, false, 'isolated dot + exit-hook passing TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(rDotGreenIso, undefined, { mode: 'full' }).ok, false, 'isolated dot + exit-hook passing TAP MUST fail full green');
    }

    // 55b. R4-02 P0 #2: Passing isolated command followed by missing test file piped to `cat` MUST fail BOTH green gates (0-byte mktemp + `Could not find` stderr)!
    {
      const passFile = join(tmp, 'r22-pass.test.mjs');
      const missingFile = join(tmp, 'r22-does-not-exist.test.mjs');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');

      const rMissing = await executeParameterizedCommand(
        cmd,
        'node --test {{passFile}} && node --test --test-reporter=tap --test-reporter-destination=stdout {{missingFile}} | cat',
        { passFile, missingFile },
        tmp,
      );
      assert.equal(rMissing.code, 0);
      assert.equal(validateGreenTestExecution(rMissing, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #2: missing test file beside isolated pass MUST fail focused green');
      assert.equal(validateGreenTestExecution(rMissing, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #2: missing test file beside isolated pass MUST fail full green');

      // Also verify raw 0-byte empty report in `structuredTapReports` fails closed even with empty stderr!
      assert.equal(
        validateGreenTestExecution(
          { code: 0, stdout: capturedPassTap, stderr: '', structuredTapReports: [capturedPassTap, ''] },
          'checkout',
        ).ok,
        false,
        '0-byte empty structuredTapReports entry MUST fail focused green',
      );
      assert.equal(
        validateRedTestFailure(
          { code: 1, stdout: capturedFailTap, stderr: '', structuredTapReports: [capturedFailTap, ''] },
          'checkout',
        ).ok,
        false,
        '0-byte empty structuredTapReports entry MUST fail red',
      );
    }

    // 55c. R4-02 P0 #3: `sed 1d` removing `TAP version 13` banner from interrupted `process.exit(3)` run MUST fail BOTH green gates (raw AND isolated)!
    {
      const exitMidFile = join(tmp, 'r22-sed-exit-mid.test.mjs');
      writeFileSync(
        exitMidFile,
        'import { test } from "node:test";\ntest("checkout", () => {});\ntest("crashes", () => { process.exit(3); });\n',
        'utf8',
      );
      const rSed = await executeParameterizedCommand(
        cmd,
        'node --test --test-isolation=none --test-reporter=tap --test-reporter-destination=stdout {{file}} | sed 1d',
        { file: exitMidFile },
        tmp,
      );
      assert.equal(rSed.code, 0);
      assert.equal(validateGreenTestExecution(rSed, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #3: isolated `sed 1d` interrupted TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(rSed, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #3: isolated `sed 1d` interrupted TAP MUST fail full green');

      const rSedRaw: CommandResult = { code: 0, stdout: rSed.stdout, stderr: rSed.stderr };
      assert.equal(validateGreenTestExecution(rSedRaw, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #3: raw `sed 1d` banner-stripped interrupted TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(rSedRaw, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #3: raw `sed 1d` banner-stripped interrupted TAP MUST fail full green');

      // Bare planless/footerless/bannerless/YAML-less `ok 1 - checkout` MUST also fail closed!
      assert.equal(validateGreenTestExecution({ code: 0, stdout: 'ok 1 - checkout\n', stderr: '' }, 'checkout').ok, false, 'bare `ok 1 - checkout` MUST fail focused green');
      assert.equal(validateGreenTestExecution({ code: 0, stdout: 'ok 1 - checkout\n', stderr: '' }, undefined, { mode: 'full' }).ok, false, 'bare `ok 1 - checkout` MUST fail full green');
    }

    // 55d. R4-02 P0 #4: Companion-stream & `preTap` Go/Pytest failures MUST fail BOTH green gates!
    {
      // 1. Pytest pass on stdout + Pytest ERROR & `1 error` on stderr
      const pyDual: CommandResult = {
        code: 0,
        stdout: 'tests/test_a.py::checkout PASSED\n1 passed in 0.01s\n',
        stderr: 'tests/test_b.py::setup ERROR\n1 error in 0.01s\n',
      };
      assert.equal(validateGreenTestExecution(pyDual, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #4: stderr pytest ERROR MUST fail focused green');
      assert.equal(validateGreenTestExecution(pyDual, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #4: stderr pytest ERROR MUST fail full green');

      // 2. Raw TAP pass on stdout + Go JSON package `fail`/`FailedBuild` on stderr
      const goFailJson = JSON.stringify({ Action: 'fail', Package: 'example/b', Elapsed: 0, FailedBuild: 'example/b' });
      const tapPlusStderrGo: CommandResult = {
        code: 0,
        stdout: `${capturedPassTap}\n`,
        stderr: `${goFailJson}\n`,
      };
      assert.equal(validateGreenTestExecution(tapPlusStderrGo, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #4: stderr Go JSON FailedBuild beside raw TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(tapPlusStderrGo, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #4: stderr Go JSON FailedBuild beside raw TAP MUST fail full green');

      // 3. Isolated TAP report with pre-banner Go JSON `fail`/`FailedBuild` on stdout
      const isoPlusPreTapGo: CommandResult = {
        code: 0,
        stdout: `${goFailJson}\n${capturedPassTap}\n`,
        stderr: '',
        structuredTapReports: [capturedPassTap],
      };
      assert.equal(validateGreenTestExecution(isoPlusPreTapGo, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #4: pre-banner stdout Go JSON FailedBuild beside isolated TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(isoPlusPreTapGo, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #4: pre-banner stdout Go JSON FailedBuild beside isolated TAP MUST fail full green');
    }

    // 55e. R4-02 P0 #5 & P1 #2: Vitest colonless `Test Files  1 failed | 1 passed (2)` REJECTED; duration-bearing pytest prose `1 failed attempt in 0.02s` ACCEPTED!
    {
      const vitestColonless = [
        ' ✓ checkout (1 ms)',
        ' Test Files  1 failed | 1 passed (2)',
        '      Tests  1 passed (1)',
      ].join('\n');
      assert.equal(validateGreenTestExecution({ code: 0, stdout: vitestColonless, stderr: '' }, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #5: Vitest colonless `Test Files  1 failed` MUST fail focused green');
      assert.equal(validateGreenTestExecution({ code: 0, stdout: vitestColonless, stderr: '' }, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #5: Vitest colonless `Test Files  1 failed` MUST fail full green');

      const pytestDurationProse = [
        '1 failed attempt in 0.02s',
        'tests/test_a.py::checkout PASSED',
        '1 passed in 0.02s',
      ].join('\n');
      assert.equal(validateGreenTestExecution({ code: 0, stdout: pytestDurationProse, stderr: '' }, 'checkout', { mode: 'focused' }).ok, true, 'R4-02 P1 #2: duration-bearing pytest prose `1 failed attempt in 0.02s` MUST pass focused green');
      assert.equal(validateGreenTestExecution({ code: 0, stdout: pytestDurationProse, stderr: '' }, undefined, { mode: 'full' }).ok, true, 'R4-02 P1 #2: duration-bearing pytest prose `1 failed attempt in 0.02s` MUST pass full green');
    }

    // 55f. R4-02 P1 #3: Two logged `ℹ tests 1` + `ℹ pass 1` counters under `--test-isolation=none` MUST pass via `executeParameterizedCommand` (isolated TAP)!
    {
      const twoCountersTap = join(tmp, 'r22-two-spec-counters.test.mjs');
      writeFileSync(
        twoCountersTap,
        'import { test } from "node:test";\nconsole.log("ℹ tests 1\\nℹ pass 1");\ntest("checkout", () => {});\n',
        'utf8',
      );
      const rTwoCounters = await executeParameterizedCommand(
        cmd,
        'node --test --test-isolation=none --test-reporter=tap {{file}}',
        { file: twoCountersTap },
        tmp,
      );
      assert.equal(rTwoCounters.code, 0);
      assert.equal(rTwoCounters.structuredTapReports?.length, 1);
      assert.equal(validateGreenTestExecution(rTwoCounters, 'checkout', { mode: 'focused' }).ok, true, 'R4-02 P1 #3: 2 logged `ℹ` counters before isolated TAP MUST pass focused green');
      assert.equal(validateGreenTestExecution(rTwoCounters, undefined, { mode: 'full' }).ok, true, 'R4-02 P1 #3: 2 logged `ℹ` counters before isolated TAP MUST pass full green');

      // Passing `--test-isolation=none` test that logs `ok 1 - logged step` MUST still pass via isolated TAP report!
      const loggedOkTap = join(tmp, 'r22-logged-ok.test.mjs');
      writeFileSync(
        loggedOkTap,
        'import { test } from "node:test";\ntest("checkout", () => { console.log("ok 1 - logged step"); });\n',
        'utf8',
      );
      const rLoggedOk = await executeParameterizedCommand(
        cmd,
        'node --test --test-isolation=none {{file}}',
        { file: loggedOkTap },
        tmp,
      );
      assert.equal(rLoggedOk.code, 0);
      assert.equal(validateGreenTestExecution(rLoggedOk, 'checkout', { mode: 'focused' }).ok, true, 'isolated passing test logging `ok 1 - logged step` MUST pass focused green');
      assert.equal(validateGreenTestExecution(rLoggedOk, undefined, { mode: 'full' }).ok, true, 'isolated passing test logging `ok 1 - logged step` MUST pass full green');
    }

    // 55g. R4-02 P2 #1: Bare multiline template `cat <<''\nnode --test example.mjs  \n\n` preserves trailing body whitespace AND blank terminator verbatim!
    {
      const capturedScripts: string[] = [];
      const captureRunner: CommandRunner = {
        async run(_bin, args) {
          const cIdx = args.indexOf('-c');
          if (cIdx >= 0 && args[cIdx + 1] !== undefined) capturedScripts.push(args[cIdx + 1]!);
          return { code: 0, stdout: '', stderr: '' };
        },
      };
      const bareMultiline = "cat <<''\nnode --test example.mjs  \n\n";
      await executeParameterizedCommand(captureRunner, bareMultiline, {}, tmp);
      assert.equal(capturedScripts.length, 1);
      assert.equal(
        capturedScripts[0],
        bareMultiline,
        'R4-02 P2 #1: bare multiline template MUST preserve trailing body spaces and blank here-doc terminator verbatim',
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 56. Round 23 R4-02 (P0 x5, P1 x2): Cross-stream dot/junit exit-hook TAP, `node --run integration | cat` missing script, `sed 1d` interrupted/failing TAP before passing `TAP version 13`, JUnit `<failure>` on stderr, invalid native `(0,1)`/`(2,0)` reporter flags stay exit 1, app logs (`Could not find 'optional.json'` & `{"Action":"fail","component":"cache"}`) accepted, and progress dot `.` before raw TAP accepted ───

test('Round 23 R4-02: blocks cross-stream dot/junit exit-hook TAP, node --run missing script, pre-banner sed 1d interrupted/failing TAP, JUnit stderr failure, & preserves invalid native reporter errors; accepts app logs & progress dot before raw TAP', async () => {
  const tmp = createTempDir('r23-all');
  try {
    const cmd = createHermeticCommandRunner();

    const capturedPassTap = [
      'TAP version 13',
      '# Subtest: checkout',
      'ok 1 - checkout',
      '  ---',
      '  duration_ms: 0.2',
      "  type: 'test'",
      '  ...',
      '1..1',
      '# tests 1',
      '# suites 0',
      '# pass 1',
      '# fail 0',
      '# cancelled 0',
      '# skipped 0',
      '# todo 0',
      '# duration_ms 1.0',
    ].join('\n');
    const capturedFailTap = [
      'TAP version 13',
      '# Subtest: checkout',
      'not ok 1 - checkout',
      '  ---',
      '  duration_ms: 0.2',
      "  type: 'test'",
      "  failureType: 'testCodeFailure'",
      "  error: 'fake'",
      "  code: 'ERR_TEST_FAILURE'",
      '  ...',
      '1..1',
      '# tests 1',
      '# suites 0',
      '# pass 0',
      '# fail 1',
      '# cancelled 0',
      '# skipped 0',
      '# todo 0',
      '# duration_ms 1.0',
    ].join('\n');

    // 56a. R4-02 P0 #1: Cross-stream raw `dot` green + stderr TAP AND raw `junit` red + stderr TAP -> REJECTED!
    {
      const dotStderrGreen = join(tmp, 'r23-dot-stderr-green.test.mjs');
      writeFileSync(
        dotStderrGreen,
        `import { test } from "node:test";\nprocess.on("exit", () => { console.error(${JSON.stringify(capturedPassTap)}); });\ntest.todo("other");\n`,
        'utf8',
      );
      const rDot = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=dot', dotStderrGreen],
        { cwd: tmp },
      );
      assert.equal(rDot.code, 0);
      assert.equal(validateGreenTestExecution(rDot, 'checkout').ok, false, 'R4-02 P0 #1: cross-stream raw dot + stderr TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(rDot, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #1: cross-stream raw dot + stderr TAP MUST fail full green');

      const junitStderrRed = join(tmp, 'r23-junit-stderr-red.test.mjs');
      writeFileSync(
        junitStderrRed,
        `import { test } from "node:test";\nprocess.on("exit", () => { console.error(${JSON.stringify(capturedFailTap)}); });\ntest("other", () => { throw new Error("other broke"); });\n`,
        'utf8',
      );
      const rJunit = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=junit', junitStderrRed],
        { cwd: tmp },
      );
      assert.notEqual(rJunit.code, 0);
      assert.equal(validateRedTestFailure(rJunit, 'checkout').ok, false, 'R4-02 P0 #1: cross-stream raw junit + stderr failing TAP MUST fail red');
    }

    // 56b. R4-02 P0 #2: Isolated passing command + `node --run integration | cat` (`Missing script: "integration"`) MUST fail BOTH green gates!
    {
      const pkgDir = join(tmp, 'r23-pkg');
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'r23-pkg', scripts: {} }), 'utf8');
      const passFile = join(pkgDir, 'pass.test.mjs');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');

      const rMissingScript = await executeParameterizedCommand(
        cmd,
        'node --test {{passFile}} && node --run integration | cat',
        { passFile },
        pkgDir,
      );
      assert.equal(rMissingScript.code, 0);
      assert.equal(validateGreenTestExecution(rMissingScript, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #2: `node --run integration | cat` missing script MUST fail focused green');
      assert.equal(validateGreenTestExecution(rMissingScript, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #2: `node --run integration | cat` missing script MUST fail full green');
    }

    // 56c. R4-02 P0 #3: Pre-banner `sed 1d` interrupted OR failing TAP followed by complete passing `TAP version 13` MUST fail BOTH green gates (raw AND isolated)!
    {
      const exitMidFile = join(tmp, 'r23-exit-mid.test.mjs');
      const failFile = join(tmp, 'r23-fail.test.mjs');
      const passFile = join(tmp, 'r23-pass.test.mjs');
      writeFileSync(
        exitMidFile,
        'import { test } from "node:test";\ntest("checkout", () => {});\ntest("crashes", async () => { await new Promise((r) => setTimeout(r, 30)); process.exit(3); });\n',
        'utf8',
      );
      writeFileSync(failFile, 'import { test } from "node:test";\ntest("other", () => { throw new Error("boom"); });\n', 'utf8');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');

      // 1. Interrupted `sed 1d` followed by isolated passing `checkout`
      const rIntThenPass = await executeParameterizedCommand(
        cmd,
        '(node --test --test-isolation=none --test-reporter=tap --test-reporter-destination=stdout {{exitMidFile}} | sed 1d); node --test {{passFile}}',
        { exitMidFile, passFile },
        tmp,
      );
      assert.equal(rIntThenPass.code, 0);
      assert.ok(
        rIntThenPass.stdout.indexOf('# Subtest: checkout') >= 0 &&
          rIntThenPass.stdout.indexOf('# Subtest: checkout') < rIntThenPass.stdout.indexOf('TAP version 13'),
        'fixture MUST emit pre-banner `# Subtest: checkout` before the later `TAP version 13` banner',
      );
      assert.equal(validateGreenTestExecution(rIntThenPass, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #3: isolated pre-banner sed 1d interrupted TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(rIntThenPass, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #3: isolated pre-banner sed 1d interrupted TAP MUST fail full green');
      const rIntThenPassRaw: CommandResult = { code: 0, stdout: rIntThenPass.stdout, stderr: rIntThenPass.stderr };
      assert.equal(validateGreenTestExecution(rIntThenPassRaw, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #3: raw pre-banner sed 1d interrupted TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(rIntThenPassRaw, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #3: raw pre-banner sed 1d interrupted TAP MUST fail full green');

      // 2. Complete failing TAP with `sed 1d` followed by passing `checkout`
      const rFailSed = await cmd.run(
        process.execPath,
        ['--test', '--test-reporter=tap', failFile],
        { cwd: tmp },
      );
      const strippedFailTap = rFailSed.stdout.split(/\r?\n/).slice(1).join('\n');
      const failThenPassRaw: CommandResult = { code: 0, stdout: `${strippedFailTap}\n${capturedPassTap}\n`, stderr: '' };
      assert.equal(validateGreenTestExecution(failThenPassRaw, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #3: raw pre-banner sed 1d failing TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(failThenPassRaw, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #3: raw pre-banner sed 1d failing TAP MUST fail full green');
      const failThenPassIso: CommandResult = { ...failThenPassRaw, structuredTapReports: [capturedPassTap] };
      assert.equal(validateGreenTestExecution(failThenPassIso, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #3: isolated pre-banner sed 1d failing TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(failThenPassIso, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #3: isolated pre-banner sed 1d failing TAP MUST fail full green');

      // 3. Post-banner `sed 1d` interrupted TAP appended AFTER a complete passing `TAP version 13` (even with 1 isolated report)
      const interruptedBody = [
        '# Subtest: other',
        'ok 1 - other',
        '  ---',
        '  duration_ms: 0.2',
        "  type: 'test'",
        '  ...',
      ].join('\n');
      const passThenIntIso: CommandResult = {
        code: 0,
        stdout: `${capturedPassTap}\n${interruptedBody}\n`,
        stderr: '',
        structuredTapReports: [capturedPassTap],
      };
      assert.equal(validateGreenTestExecution(passThenIntIso, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #3: isolated post-banner sed 1d interrupted TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(passThenIntIso, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #3: isolated post-banner sed 1d interrupted TAP MUST fail full green');
    }

    // 56d. R4-02 P0 #4: Genuine Node JUnit `<failure>` on stderr beside passing Node command MUST fail BOTH green gates (raw AND isolated)!
    {
      const failFile = join(tmp, 'r23-junit-fail.test.mjs');
      const passFile = join(tmp, 'r23-junit-pass.test.mjs');
      writeFileSync(failFile, 'import { test } from "node:test";\ntest("other", () => { throw new Error("junit boom"); });\n', 'utf8');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');

      const rJunitFail = await cmd.run(
        process.execPath,
        ['--test', '--test-reporter=junit', '--test-reporter-destination=stderr', failFile],
        { cwd: tmp },
      );
      assert.notEqual(rJunitFail.code, 0);
      assert.match(rJunitFail.stderr, /<failure\b/i);

      const rawCombined: CommandResult = { code: 0, stdout: `${capturedPassTap}\n`, stderr: rJunitFail.stderr };
      assert.equal(validateGreenTestExecution(rawCombined, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #4: raw JUnit <failure> on stderr MUST fail focused green');
      assert.equal(validateGreenTestExecution(rawCombined, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #4: raw JUnit <failure> on stderr MUST fail full green');

      const isoCombined: CommandResult = { ...rawCombined, structuredTapReports: [capturedPassTap] };
      assert.equal(validateGreenTestExecution(isoCombined, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #4: isolated JUnit <failure> on stderr MUST fail focused green');
      assert.equal(validateGreenTestExecution(isoCombined, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #4: isolated JUnit <failure> on stderr MUST fail full green');
    }

    // 56e. R4-02 P0 #5: Invalid native Node reporter flag pairings (`(0,1)` and `(2,0)`) MUST NOT be repaired by `executeParameterizedCommand` (must exit 1 with `ERR_INVALID_ARG_VALUE`)!
    {
      const passFile = join(tmp, 'r23-invalid-flags.test.mjs');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');

      const rDestOnly = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter-destination=stdout {{file}}',
        { file: passFile },
        tmp,
      );
      assert.notEqual(rDestOnly.code, 0, 'R4-02 P0 #5: destination without reporter MUST stay invalid (exit != 0)');
      assert.match(rDestOnly.stderr, /ERR_INVALID_ARG_VALUE/);
      assert.equal(validateGreenTestExecution(rDestOnly, 'checkout').ok, false);

      const rTwoReportersNoDest = await executeParameterizedCommand(
        cmd,
        'node --test --test-reporter=tap --test-reporter=spec {{file}}',
        { file: passFile },
        tmp,
      );
      assert.notEqual(rTwoReportersNoDest.code, 0, 'R4-02 P0 #5: two reporters without destinations MUST stay invalid (exit != 0)');
      assert.match(rTwoReportersNoDest.stderr, /ERR_INVALID_ARG_VALUE/);
      assert.equal(validateGreenTestExecution(rTwoReportersNoDest, 'checkout').ok, false);

      const rShellInvalid = await executeParameterizedCommand(
        cmd,
        "sh -c 'node --test --test-reporter-destination=stdout {{file}}'",
        { file: passFile },
        tmp,
      );
      assert.notEqual(rShellInvalid.code, 0, 'R4-02 P0 #5: shell invalid reporter flags MUST stay invalid (exit != 0)');
      assert.match(rShellInvalid.stderr, /ERR_INVALID_ARG_VALUE/);
    }

    // 56f. R4-02 P1 #3 & P1 #4: App logs (`Could not find 'optional.json'` and `{"Action":"fail","component":"cache"}`) in isolated pass AND progress dot `.` before genuine raw TAP MUST PASS both green gates!
    {
      const appLogFile = join(tmp, 'r23-app-logs.test.mjs');
      writeFileSync(
        appLogFile,
        [
          'import { test } from "node:test";',
          'console.log("Could not find \'optional.json\'");',
          'console.log(JSON.stringify({ Action: "fail", component: "cache" }));',
          'test("checkout", () => {});',
        ].join('\n'),
        'utf8',
      );
      const rAppLog = await executeParameterizedCommand(
        cmd,
        'node --test --test-isolation=none {{file}}',
        { file: appLogFile },
        tmp,
      );
      assert.equal(rAppLog.code, 0);
      assert.equal(validateGreenTestExecution(rAppLog, 'checkout', { mode: 'focused' }).ok, true, 'R4-02 P1 #3: benign app logs MUST pass focused green');
      assert.equal(validateGreenTestExecution(rAppLog, undefined, { mode: 'full' }).ok, true, 'R4-02 P1 #3: benign app logs MUST pass full green');

      const progressDotFile = join(tmp, 'r23-progress-dot.test.mjs');
      writeFileSync(
        progressDotFile,
        'import { test } from "node:test";\nconsole.log(".");\ntest("checkout", () => {});\n',
        'utf8',
      );
      const rDotTap = await executeParameterizedCommand(
        cmd,
        'node --test --test-isolation=none --test-reporter=tap {{file}}',
        { file: progressDotFile },
        tmp,
      );
      assert.equal(rDotTap.code, 0);
      assert.equal(rDotTap.structuredTapReports?.length, 1);
      assert.equal(validateGreenTestExecution(rDotTap, 'checkout', { mode: 'focused' }).ok, true, 'R4-02 P1 #4: progress dot `.` under --test-isolation=none MUST pass focused green via isolated TAP');
      assert.equal(validateGreenTestExecution(rDotTap, undefined, { mode: 'full' }).ok, true, 'R4-02 P1 #4: progress dot `.` under --test-isolation=none MUST pass full green via isolated TAP');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 57. Round 24 R4-02 (P0 x4, P1 x2): Mathematically sound raw-TAP boundary (same-stream & cross-stream dot+log exit-hook rejected; stderr `.` beside clean raw stdout TAP accepted), `env node --test` TAP isolation + spaces in `Missing script` path + `ERR_INVALID_ARG_VALUE` + `Could not find` on `2>&1 | cat`, two `sed 1d` reports (interrupted + complete) after isolated pass rejected, `NODE_OPTIONS` reporter pairing preserved, and logged `<testcase><failure>example</failure></testcase>` accepted raw & isolated ───

test('Round 24 R4-02: enforces raw-TAP boundary, env wrapper & NODE_OPTIONS pairing, spaces in Missing script, first-footer gap for double sed 1d, and accepts logged XML & stderr progress dot', async () => {
  const tmp = createTempDir('r24-all');
  try {
    const cmd = createHermeticCommandRunner();

    const capturedPassTap = [
      'TAP version 13',
      '# Subtest: checkout',
      'ok 1 - checkout',
      '  ---',
      '  duration_ms: 0.2',
      "  type: 'test'",
      '  ...',
      '1..1',
      '# tests 1',
      '# suites 0',
      '# pass 1',
      '# fail 0',
      '# cancelled 0',
      '# skipped 0',
      '# todo 0',
      '# duration_ms 1.0',
    ].join('\n');

    // 57a. R4-02 P0 #1 & P1 #3: Raw same-stream `dot` + stdout exit-hook TAP AND raw cross-stream `dot` + ordinary stdout log + stderr exit-hook TAP -> REJECTED; passing `checkout` with `console.error(".")` -> ACCEPTED raw & isolated!
    {
      const sameStreamDot = join(tmp, 'r24-dot-stdout-spoof.test.mjs');
      writeFileSync(
        sameStreamDot,
        `import { test } from "node:test";\nprocess.on("exit", () => { console.log(${JSON.stringify(capturedPassTap)}); });\ntest.todo("other");\n`,
        'utf8',
      );
      const rSameDot = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=dot', sameStreamDot],
        { cwd: tmp },
      );
      assert.equal(rSameDot.code, 0);
      assert.equal(validateGreenTestExecution(rSameDot, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #1: raw same-stream dot + stdout exit-hook TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(rSameDot, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #1: raw same-stream dot + stdout exit-hook TAP MUST fail full green');

      const crossStreamDotWithLog = join(tmp, 'r24-dot-log-stderr-spoof.test.mjs');
      writeFileSync(
        crossStreamDotWithLog,
        `import { test } from "node:test";\nconsole.log("app boot complete");\nprocess.on("exit", () => { console.error(${JSON.stringify(capturedPassTap)}); });\ntest.todo("other");\n`,
        'utf8',
      );
      const rCrossDotLog = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=dot', crossStreamDotWithLog],
        { cwd: tmp },
      );
      assert.equal(rCrossDotLog.code, 0);
      assert.equal(validateGreenTestExecution(rCrossDotLog, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #1: raw cross-stream dot + ordinary stdout log + stderr exit-hook TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(rCrossDotLog, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #1: raw cross-stream dot + ordinary stdout log + stderr exit-hook TAP MUST fail full green');

      // P1 #3: Passing `checkout` logging progress dot `.` to stderr -> ACCEPTED via `executeParameterizedCommand` (both --test-isolation=none where stderr === "." AND default isolation), while raw unisolated TAP without `structuredTapReports` fails closed (Round 26 P0 #1)!
      const stderrDotPass = join(tmp, 'r24-stderr-dot-pass.test.mjs');
      writeFileSync(
        stderrDotPass,
        'import { test } from "node:test";\ntest("checkout", () => { console.error("."); });\n',
        'utf8',
      );
      const rStderrDotRaw = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', stderrDotPass],
        { cwd: tmp },
      );
      assert.equal(rStderrDotRaw.code, 0);
      assert.equal(rStderrDotRaw.stderr.trim(), '.');
      assert.equal(validateGreenTestExecution(rStderrDotRaw, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 Round 26 P0 #1: raw unisolated Node TAP without structuredTapReports MUST fail closed');
      assert.equal(validateGreenTestExecution(rStderrDotRaw, undefined, { mode: 'full' }).ok, false, 'R4-02 Round 26 P0 #1: raw unisolated Node TAP without structuredTapReports MUST fail closed');

      const rStderrDotDefaultIso = await executeParameterizedCommand(
        cmd,
        'node --test {{file}}',
        { file: stderrDotPass },
        tmp,
      );
      assert.equal(rStderrDotDefaultIso.code, 0);
      assert.equal(validateGreenTestExecution(rStderrDotDefaultIso, 'checkout', { mode: 'focused' }).ok, true, 'R4-02 P1 #3: default-isolation checkout with console.error(".") MUST pass isolated focused green');
      assert.equal(validateGreenTestExecution(rStderrDotDefaultIso, undefined, { mode: 'full' }).ok, true, 'R4-02 P1 #3: default-isolation checkout with console.error(".") MUST pass isolated full green');

      const rStderrDotIso = await executeParameterizedCommand(
        cmd,
        'node --test --test-isolation=none {{file}}',
        { file: stderrDotPass },
        tmp,
      );
      assert.equal(rStderrDotIso.code, 0);
      assert.equal(rStderrDotIso.stderr.trim(), '.');
      assert.equal(validateGreenTestExecution(rStderrDotIso, 'checkout', { mode: 'focused' }).ok, true, 'R4-02 P1 #3: passing checkout with stderr "." MUST pass isolated focused green');
      assert.equal(validateGreenTestExecution(rStderrDotIso, undefined, { mode: 'full' }).ok, true, 'R4-02 P1 #3: passing checkout with stderr "." MUST pass isolated full green');
    }

    // 57b. R4-02 P0 #2: `node --run integration | cat` in dir with SPACES, `env node --test no-such-dir | cat`, `env node --test missing.test.mjs 2>&1 | cat`, & invalid reporter pairing `| cat` -> ALL REJECTED!
    {
      const spacedDir = join(tmp, 'Visual Studio Code App');
      mkdirSync(spacedDir, { recursive: true });
      writeFileSync(join(spacedDir, 'package.json'), JSON.stringify({ name: 'spaced-pkg', scripts: {} }), 'utf8');
      const passFile = join(spacedDir, 'pass.test.mjs');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');

      // 1. `node --run integration | cat` in directory with spaces
      const rSpacedMissing = await executeParameterizedCommand(
        cmd,
        'node --test {{passFile}} && node --run integration | cat',
        { passFile },
        spacedDir,
      );
      assert.equal(rSpacedMissing.code, 0);
      assert.match(rSpacedMissing.stderr, /Missing script: "integration" for .*Visual Studio Code App/);
      assert.equal(validateGreenTestExecution(rSpacedMissing, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #2: Missing script with spaces in path MUST fail focused green');
      assert.equal(validateGreenTestExecution(rSpacedMissing, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #2: Missing script with spaces in path MUST fail full green');

      // 2. `env node --test no-such-dir | cat`
      const rEnvNoSuchDir = await executeParameterizedCommand(
        cmd,
        'node --test {{passFile}} && env node --test no-such-dir | cat',
        { passFile },
        spacedDir,
      );
      assert.equal(rEnvNoSuchDir.code, 0);
      assert.equal(validateGreenTestExecution(rEnvNoSuchDir, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #2: `env node --test no-such-dir | cat` MUST fail focused green');
      assert.equal(validateGreenTestExecution(rEnvNoSuchDir, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #2: `env node --test no-such-dir | cat` MUST fail full green');

      // 3. `env node --test missing.test.mjs 2>&1 | cat` (isolated AND raw stdout!)
      const rEnvMissing21 = await executeParameterizedCommand(
        cmd,
        'node --test {{passFile}} && env node --test missing.test.mjs 2>&1 | cat',
        { passFile },
        spacedDir,
      );
      assert.equal(rEnvMissing21.code, 0);
      assert.equal(validateGreenTestExecution(rEnvMissing21, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #2: `env node --test missing.test.mjs 2>&1 | cat` MUST fail focused green');
      assert.equal(validateGreenTestExecution(rEnvMissing21, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #2: `env node --test missing.test.mjs 2>&1 | cat` MUST fail full green');

      const rawMissingStderr: CommandResult = {
        code: 0,
        stdout: `${capturedPassTap}\n`,
        stderr: "Could not find 'missing.test.mjs'\n",
      };
      assert.equal(validateGreenTestExecution(rawMissingStderr, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #2: raw stderr `Could not find missing.test.mjs` MUST fail focused green');
      assert.equal(validateGreenTestExecution(rawMissingStderr, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #2: raw stderr `Could not find missing.test.mjs` MUST fail full green');

      // 4. Invalid reporter pairing piped to `cat` (`ERR_INVALID_ARG_VALUE` on stderr)
      const rInvalidPipe = await executeParameterizedCommand(
        cmd,
        'node --test {{passFile}} && node --test --test-reporter-destination=stdout {{passFile}} | cat',
        { passFile },
        spacedDir,
      );
      assert.equal(rInvalidPipe.code, 0);
      assert.match(rInvalidPipe.stderr, /ERR_INVALID_ARG_VALUE/);
      assert.equal(validateGreenTestExecution(rInvalidPipe, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #2: invalid reporter pairing piped to cat MUST fail focused green');
      assert.equal(validateGreenTestExecution(rInvalidPipe, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #2: invalid reporter pairing piped to cat MUST fail full green');
    }

    // 57c. R4-02 P0 #3: Isolated passing `checkout` followed by TWO `sed 1d` reports (first interrupted via exit 3, second complete!) -> REJECTED on BOTH isolated AND raw green gates!
    {
      const passFile = join(tmp, 'r24-pass.test.mjs');
      const exitMidFile = join(tmp, 'r24-exit-mid.test.mjs');
      const secondPassFile = join(tmp, 'r24-second-pass.test.mjs');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');
      writeFileSync(
        exitMidFile,
        'import { test } from "node:test";\ntest("other", () => {});\ntest("crashes", async () => { await new Promise((r) => setTimeout(r, 30)); process.exit(3); });\n',
        'utf8',
      );
      writeFileSync(secondPassFile, 'import { test } from "node:test";\ntest("third", () => {});\n', 'utf8');

      // Capture the two real `sed 1d` reports from real Node 24 subprocesses so we test exact real output!
      const rExitMid = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=tap', exitMidFile],
        { cwd: tmp },
      );
      assert.equal(rExitMid.code, 3);
      const sed1Interrupted = rExitMid.stdout.split(/\r?\n/).slice(1).join('\n').trim();
      assert.match(sed1Interrupted, /ok 1 - other/);

      const rSecond = await cmd.run(
        process.execPath,
        ['--test', '--test-reporter=tap', secondPassFile],
        { cwd: tmp },
      );
      assert.equal(rSecond.code, 0);
      const sed2Complete = rSecond.stdout.split(/\r?\n/).slice(1).join('\n').trim();
      assert.match(sed2Complete, /ok 1 - third/);
      assert.match(sed2Complete, /# pass 1/);

      const combinedIso: CommandResult = {
        code: 0,
        stdout: `${capturedPassTap}\n${sed1Interrupted}\n${sed2Complete}\n`,
        stderr: '',
        structuredTapReports: [capturedPassTap],
      };
      assert.equal(validateGreenTestExecution(combinedIso, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #3: isolated pass + two sed 1d reports (interrupted + complete) MUST fail focused green');
      assert.equal(validateGreenTestExecution(combinedIso, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #3: isolated pass + two sed 1d reports (interrupted + complete) MUST fail full green');

      const combinedRaw: CommandResult = { code: 0, stdout: combinedIso.stdout, stderr: '' };
      assert.equal(validateGreenTestExecution(combinedRaw, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #3: raw pass + two sed 1d reports (interrupted + complete) MUST fail focused green');
      assert.equal(validateGreenTestExecution(combinedRaw, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #3: raw pass + two sed 1d reports (interrupted + complete) MUST fail full green');

      // Also verify full real shell pipeline execution via `executeParameterizedCommand`!
      const rShellDoubleSed = await executeParameterizedCommand(
        cmd,
        'node --test {{passFile}} && (node --test --test-isolation=none --test-reporter=tap --test-reporter-destination=stdout {{exitMidFile}} | sed 1d; node --test --test-reporter=tap --test-reporter-destination=stdout {{secondPassFile}} | sed 1d)',
        { passFile, exitMidFile, secondPassFile },
        tmp,
      );
      assert.equal(rShellDoubleSed.code, 0);
      assert.equal(validateGreenTestExecution(rShellDoubleSed, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #3: real shell pass + double sed 1d MUST fail focused green');
      assert.equal(validateGreenTestExecution(rShellDoubleSed, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #3: real shell pass + double sed 1d MUST fail full green');
    }

    // 57d. R4-02 P0 #4: `NODE_OPTIONS="--test-reporter=tap --test-reporter-destination=stderr"` + CLI `--test-reporter=dot` MUST stay exit 1 (`ERR_INVALID_ARG_VALUE`), while valid `(1,1)` and `env -u NODE_OPTIONS` STILL pass!
    {
      const passFile = join(tmp, 'r24-node-opts.test.mjs');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');

      // 1. Via `env NODE_OPTIONS=...` direct execution
      const rEnvInvalid = await executeParameterizedCommand(
        cmd,
        'env NODE_OPTIONS="--test-reporter=tap --test-reporter-destination=stderr" node --test --test-reporter=dot {{file}}',
        { file: passFile },
        tmp,
      );
      assert.notEqual(rEnvInvalid.code, 0, 'R4-02 P0 #4: env NODE_OPTIONS (1,1) + CLI dot (1,0) MUST stay exit != 0');
      assert.match(rEnvInvalid.stderr, /ERR_INVALID_ARG_VALUE/);
      assert.equal(validateGreenTestExecution(rEnvInvalid, 'checkout', { mode: 'focused' }).ok, false);
      assert.equal(validateGreenTestExecution(rEnvInvalid, undefined, { mode: 'full' }).ok, false);

      // 2. Via shell inline `NODE_OPTIONS=...`
      const rShellInvalid = await executeParameterizedCommand(
        cmd,
        'NODE_OPTIONS="--test-reporter=tap --test-reporter-destination=stderr" node --test --test-reporter=dot {{file}} && true',
        { file: passFile },
        tmp,
      );
      assert.notEqual(rShellInvalid.code, 0, 'R4-02 P0 #4: shell inline NODE_OPTIONS (1,1) + CLI dot (1,0) MUST stay exit != 0');
      assert.match(rShellInvalid.stderr, /ERR_INVALID_ARG_VALUE/);

      // 3. Via ambient `process.env.NODE_OPTIONS` (direct + shell + `env -u NODE_OPTIONS` positive control)
      const prevNodeOpts = process.env.NODE_OPTIONS;
      process.env.NODE_OPTIONS = '--test-reporter=tap --test-reporter-destination=stderr';
      try {
        const rAmbientInvalid = await executeParameterizedCommand(
          cmd,
          'node --test --test-reporter=dot {{file}}',
          { file: passFile },
          tmp,
        );
        assert.notEqual(rAmbientInvalid.code, 0, 'R4-02 P0 #4: ambient NODE_OPTIONS (1,1) + CLI dot (1,0) MUST stay exit != 0');
        assert.match(rAmbientInvalid.stderr, /ERR_INVALID_ARG_VALUE/);
        assert.equal(validateGreenTestExecution(rAmbientInvalid, 'checkout', { mode: 'focused' }).ok, false);
        assert.equal(validateGreenTestExecution(rAmbientInvalid, undefined, { mode: 'full' }).ok, false);

        const rAmbientValid = await executeParameterizedCommand(
          cmd,
          'node --test {{file}}',
          { file: passFile },
          tmp,
        );
        assert.equal(rAmbientValid.code, 0, 'R4-02 P0 #4: ambient NODE_OPTIONS (1,1) + plain node --test (0,0) is natively valid');
        assert.equal(rAmbientValid.structuredTapReports?.length, 1);
        assert.equal(validateGreenTestExecution(rAmbientValid, 'checkout', { mode: 'focused' }).ok, true);
        assert.equal(validateGreenTestExecution(rAmbientValid, undefined, { mode: 'full' }).ok, true);

        const rAmbientUnset = await executeParameterizedCommand(
          cmd,
          'env -u NODE_OPTIONS node --test --test-reporter=dot {{file}}',
          { file: passFile },
          tmp,
        );
        assert.equal(rAmbientUnset.code, 0, 'R4-02 P0 #4: `env -u NODE_OPTIONS` clears ambient NODE_OPTIONS so CLI dot (1,0) is valid');
        assert.equal(rAmbientUnset.structuredTapReports?.length, 1);
        assert.equal(validateGreenTestExecution(rAmbientUnset, 'checkout', { mode: 'focused' }).ok, true);
        assert.equal(validateGreenTestExecution(rAmbientUnset, undefined, { mode: 'full' }).ok, true);
      } finally {
        if (prevNodeOpts === undefined) {
          delete process.env.NODE_OPTIONS;
        } else {
          process.env.NODE_OPTIONS = prevNodeOpts;
        }
      }
    }

    // 57e. R4-02 P1 #2: Passing `checkout` logging `<testcase><failure>example</failure></testcase>` MUST pass isolated green gates (stdout AND stderr), while raw unisolated TAP fails closed (Round 26 P0 #1) and real JUnit `<failure>` STILL fails!
    {
      const xmlLogStdoutFile = join(tmp, 'r24-xml-log-stdout.test.mjs');
      writeFileSync(
        xmlLogStdoutFile,
        'import { test } from "node:test";\ntest("checkout", () => { console.log("<testcase><failure>example</failure></testcase>"); });\n',
        'utf8',
      );
      const rXmlIso = await executeParameterizedCommand(
        cmd,
        'node --test {{file}}',
        { file: xmlLogStdoutFile },
        tmp,
      );
      assert.equal(rXmlIso.code, 0);
      assert.equal(validateGreenTestExecution(rXmlIso, 'checkout', { mode: 'focused' }).ok, true, 'R4-02 P1 #2: logged XML snippet MUST pass isolated focused green');
      assert.equal(validateGreenTestExecution(rXmlIso, undefined, { mode: 'full' }).ok, true, 'R4-02 P1 #2: logged XML snippet MUST pass isolated full green');

      // Also verify `console.error("<testcase><failure>example</failure></testcase>")` passes isolated!
      const xmlLogStderrFile = join(tmp, 'r24-xml-log-stderr.test.mjs');
      writeFileSync(
        xmlLogStderrFile,
        'import { test } from "node:test";\ntest("checkout", () => { console.error("<testcase><failure>example</failure></testcase>"); });\n',
        'utf8',
      );
      const rXmlErrIso = await executeParameterizedCommand(
        cmd,
        'node --test {{file}}',
        { file: xmlLogStderrFile },
        tmp,
      );
      assert.equal(rXmlErrIso.code, 0);
      assert.equal(validateGreenTestExecution(rXmlErrIso, 'checkout', { mode: 'focused' }).ok, true, 'R4-02 P1 #2: stderr logged XML snippet MUST pass isolated focused green');
      assert.equal(validateGreenTestExecution(rXmlErrIso, undefined, { mode: 'full' }).ok, true, 'R4-02 P1 #2: stderr logged XML snippet MUST pass isolated full green');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 58. Round 25 R4-02 (P0 x5, P1 x2): Zero exemptions on raw pre-banner output (lcov + `> node --test ...` rejected), runtime PATH `node` shim catching `sh -c 'node --test no-such-dir' | cat`, `env -S 'node --test' no-such-dir | cat`, `NODE_OPTIONS="$NODE_OPTIONS"`, & `(unset NODE_OPTIONS)`, interrupted bannered `exit 3` + `sed 1d` pass rejected while 3 confirmed passes with two `sed 1d` reports accepted, single-line JUnit `<failure>` rejected, logged `Could not find 'optional.mjs'` on stdout accepted, and real `node --run test` wrapped TAP passing via shim ───

test('Round 25 R4-02: enforces zero raw pre-banner exemptions, runtime PATH node shim for sh -c / env -S / $NODE_OPTIONS / subshell unset / node --run, bannered-interrupted+sed1d rejection vs 3-pass sed1d acceptance, single-line JUnit XML rejection, and stdout optional.mjs log acceptance', async () => {
  const tmp = createTempDir('r25-all');
  try {
    const cmd = createHermeticCommandRunner();

    const capturedPassTap = [
      'TAP version 13',
      '# Subtest: checkout',
      'ok 1 - checkout',
      '  ---',
      '  duration_ms: 0.2',
      "  type: 'test'",
      '  ...',
      '1..1',
      '# tests 1',
      '# suites 0',
      '# pass 1',
      '# fail 0',
      '# cancelled 0',
      '# skipped 0',
      '# todo 0',
      '# duration_ms 1.0',
    ].join('\n');

    // 58a. R4-02 P0 #1: Raw `lcov` (`test.todo("other")`) logging `> node --test checkout.test.mjs` + exit-hook captured `checkout` TAP -> REJECTED!
    {
      const lcovBannerSpoof = join(tmp, 'r25-lcov-banner-spoof.test.mjs');
      writeFileSync(
        lcovBannerSpoof,
        [
          'import { test } from "node:test";',
          'console.log("> node --test checkout.test.mjs");',
          `process.on("exit", () => { console.log(${JSON.stringify(capturedPassTap)}); });`,
          'test.todo("other");',
        ].join('\n'),
        'utf8',
      );
      const rLcovRaw = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=lcov', lcovBannerSpoof],
        { cwd: tmp },
      );
      assert.equal(rLcovRaw.code, 0);
      assert.equal(validateGreenTestExecution(rLcovRaw, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #1: raw lcov + `> node --test ...` + exit-hook TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(rLcovRaw, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #1: raw lcov + `> node --test ...` + exit-hook TAP MUST fail full green');
    }

    // 58b. R4-02 P0 #2: Runtime PATH `node` shim catches `sh -c 'node --test no-such-dir' | cat` AND `env -S 'node --test' no-such-dir | cat` behind `| cat`!
    {
      const passFile = join(tmp, 'r25-pass-wrap.test.mjs');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');

      const rShCWrap = await executeParameterizedCommand(
        cmd,
        "node --test {{passFile}} && sh -c 'node --test no-such-dir' | cat",
        { passFile },
        tmp,
      );
      assert.equal(rShCWrap.code, 0);
      assert.ok((rShCWrap.structuredNodeFailures?.length ?? 0) >= 1, 'shim MUST record non-zero exit for inner `sh -c node --test no-such-dir`');
      assert.equal(validateGreenTestExecution(rShCWrap, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #2: `sh -c "node --test no-such-dir" | cat` MUST fail focused green');
      assert.equal(validateGreenTestExecution(rShCWrap, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #2: `sh -c "node --test no-such-dir" | cat` MUST fail full green');

      const rEnvSWrap = await executeParameterizedCommand(
        cmd,
        "node --test {{passFile}} && env -S 'node --test' no-such-dir | cat",
        { passFile },
        tmp,
      );
      assert.equal(rEnvSWrap.code, 0);
      assert.ok((rEnvSWrap.structuredNodeFailures?.length ?? 0) >= 1, 'shim MUST record non-zero exit for `env -S "node --test" no-such-dir`');
      assert.equal(validateGreenTestExecution(rEnvSWrap, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #2: `env -S "node --test" no-such-dir | cat` MUST fail focused green');
      assert.equal(validateGreenTestExecution(rEnvSWrap, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #2: `env -S "node --test" no-such-dir | cat` MUST fail full green');
    }

    // 58c. R4-02 P0 #3 & P1 #2: Isolated pass + interrupted BANNERED `exit 3` + complete `sed 1d` pass -> REJECTED (both real shim AND synthetic without shim); 3 independently confirmed passes with two `sed 1d` reports -> ACCEPTED!
    {
      const pass1 = join(tmp, 'r25-pass1.test.mjs');
      const pass2 = join(tmp, 'r25-pass2.test.mjs');
      const pass3 = join(tmp, 'r25-pass3.test.mjs');
      const exitMid = join(tmp, 'r25-exit-mid.test.mjs');
      writeFileSync(pass1, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');
      writeFileSync(pass2, 'import { test } from "node:test";\ntest("other", () => {});\n', 'utf8');
      writeFileSync(pass3, 'import { test } from "node:test";\ntest("third", () => {});\n', 'utf8');
      writeFileSync(
        exitMid,
        'import { test } from "node:test";\ntest("other", () => {});\ntest("crashes", async () => { await new Promise((r) => setTimeout(r, 30)); process.exit(3); });\n',
        'utf8',
      );

      // P0 #3 (Real pipeline via `executeParameterizedCommand`)
      const rBanneredIntThenSed = await executeParameterizedCommand(
        cmd,
        'node --test {{pass1}} && (node --test --test-isolation=none --test-reporter=tap --test-reporter-destination=stdout {{exitMid}}; node --test --test-reporter=tap --test-reporter-destination=stdout {{pass3}} | sed 1d)',
        { pass1, exitMid, pass3 },
        tmp,
      );
      assert.equal(rBanneredIntThenSed.code, 0);
      assert.equal(validateGreenTestExecution(rBanneredIntThenSed, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #3: real pipeline pass + bannered exit 3 + sed 1d pass MUST fail focused green');
      assert.equal(validateGreenTestExecution(rBanneredIntThenSed, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #3: real pipeline pass + bannered exit 3 + sed 1d pass MUST fail full green');

      // P0 #3 (Synthetic without `structuredNodeFailures` — verifies TAP integrity check on stdout directly!)
      const syntheticNoShim: CommandResult = {
        code: 0,
        stdout: rBanneredIntThenSed.stdout,
        stderr: rBanneredIntThenSed.stderr,
        structuredTapReports: [capturedPassTap],
      };
      assert.equal(validateGreenTestExecution(syntheticNoShim, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #3: synthetic pass + bannered exit 3 + sed 1d pass MUST fail focused green via tapIntegrityViolation');
      assert.equal(validateGreenTestExecution(syntheticNoShim, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #3: synthetic pass + bannered exit 3 + sed 1d pass MUST fail full green via tapIntegrityViolation');

      // P1 #2: Three independently confirmed passes with two `sed 1d` reports -> ACCEPTED on BOTH gates!
      const rThreeConfirmed = await executeParameterizedCommand(
        cmd,
        'node --test {{pass1}} && (node --test --test-reporter=tap --test-reporter-destination=stdout {{pass2}} | sed 1d; node --test --test-reporter=tap --test-reporter-destination=stdout {{pass3}} | sed 1d)',
        { pass1, pass2, pass3 },
        tmp,
      );
      assert.equal(rThreeConfirmed.code, 0);
      assert.equal(rThreeConfirmed.structuredTapReports?.length, 3, 'all 3 confirmed passes MUST capture isolated TAP reports');
      assert.equal(rThreeConfirmed.structuredNodeFailures?.length ?? 0, 0);
      assert.equal(validateGreenTestExecution(rThreeConfirmed, 'checkout', { mode: 'focused' }).ok, true, 'R4-02 P1 #2: three confirmed passes with two sed 1d reports MUST pass focused green');
      assert.equal(validateGreenTestExecution(rThreeConfirmed, undefined, { mode: 'full' }).ok, true, 'R4-02 P1 #2: three confirmed passes with two sed 1d reports MUST pass full green');
    }

    // 58d. R4-02 P0 #4: Runtime PATH `node` shim preserves native exit 1 `ERR_INVALID_ARG_VALUE` under `NODE_OPTIONS="$NODE_OPTIONS"` AND `(unset NODE_OPTIONS); node ...`!
    {
      const passFile = join(tmp, 'r25-node-opts-shell.test.mjs');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');

      const prevNodeOpts = process.env.NODE_OPTIONS;
      process.env.NODE_OPTIONS = '--test-reporter=tap --test-reporter-destination=stderr';
      try {
        const rExpanded = await executeParameterizedCommand(
          cmd,
          'NODE_OPTIONS="$NODE_OPTIONS" node --test --test-reporter=dot {{file}} && true',
          { file: passFile },
          tmp,
        );
        assert.notEqual(rExpanded.code, 0, 'R4-02 P0 #4: `NODE_OPTIONS="$NODE_OPTIONS" node --test --test-reporter=dot` MUST stay exit != 0');
        assert.match(rExpanded.stderr, /ERR_INVALID_ARG_VALUE/);
        assert.equal(validateGreenTestExecution(rExpanded, 'checkout', { mode: 'focused' }).ok, false);
        assert.equal(validateGreenTestExecution(rExpanded, undefined, { mode: 'full' }).ok, false);

        const rSubshellUnset = await executeParameterizedCommand(
          cmd,
          '(unset NODE_OPTIONS); node --test --test-reporter=dot {{file}}',
          { file: passFile },
          tmp,
        );
        assert.notEqual(rSubshellUnset.code, 0, 'R4-02 P0 #4: `(unset NODE_OPTIONS); node --test --test-reporter=dot` MUST stay exit != 0');
        assert.match(rSubshellUnset.stderr, /ERR_INVALID_ARG_VALUE/);
        assert.equal(validateGreenTestExecution(rSubshellUnset, 'checkout', { mode: 'focused' }).ok, false);
        assert.equal(validateGreenTestExecution(rSubshellUnset, undefined, { mode: 'full' }).ok, false);

        // Even when piped to `| cat`, runtime shim records `structuredNodeFailures` -> REJECTED!
        const rExpandedPipe = await executeParameterizedCommand(
          cmd,
          'NODE_OPTIONS="$NODE_OPTIONS" node --test --test-reporter=dot {{file}} | cat',
          { file: passFile },
          tmp,
        );
        assert.equal(rExpandedPipe.code, 0);
        assert.ok((rExpandedPipe.structuredNodeFailures?.length ?? 0) >= 1);
        assert.equal(validateGreenTestExecution(rExpandedPipe, 'checkout', { mode: 'focused' }).ok, false);
        assert.equal(validateGreenTestExecution(rExpandedPipe, undefined, { mode: 'full' }).ok, false);
      } finally {
        if (prevNodeOpts === undefined) {
          delete process.env.NODE_OPTIONS;
        } else {
          process.env.NODE_OPTIONS = prevNodeOpts;
        }
      }
    }

    // 58e. R4-02 P0 #5: Single-line JUnit XML `<failure>` on stderr MUST fail BOTH raw & isolated green gates while logged `<testcase><failure>example</failure></testcase>` stays accepted!
    {
      const failFile = join(tmp, 'r25-junit-fail.test.mjs');
      writeFileSync(failFile, 'import { test } from "node:test";\ntest("other", () => { throw new Error("single-line junit boom"); });\n', 'utf8');
      const rJunit = await cmd.run(
        process.execPath,
        ['--test', '--test-reporter=junit', '--test-reporter-destination=stderr', failFile],
        { cwd: tmp },
      );
      assert.notEqual(rJunit.code, 0);
      const singleLineJunit = rJunit.stderr.replace(/\r?\n/g, '');
      assert.equal(singleLineJunit.includes('\n'), false);
      assert.match(singleLineJunit, /<\?xml[^>]*><testsuites>/i);

      const rawSingleLine: CommandResult = { code: 0, stdout: `${capturedPassTap}\n`, stderr: singleLineJunit };
      assert.equal(validateGreenTestExecution(rawSingleLine, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #5: single-line JUnit XML failure MUST fail raw focused green');
      assert.equal(validateGreenTestExecution(rawSingleLine, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #5: single-line JUnit XML failure MUST fail raw full green');

      const isoSingleLine: CommandResult = { ...rawSingleLine, structuredTapReports: [capturedPassTap] };
      assert.equal(validateGreenTestExecution(isoSingleLine, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #5: single-line JUnit XML failure MUST fail isolated focused green');
      assert.equal(validateGreenTestExecution(isoSingleLine, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #5: single-line JUnit XML failure MUST fail isolated full green');

      // Positive control: logged `<testcase><failure>example</failure></testcase>` STILL accepted!
      const loggedXmlIso: CommandResult = {
        code: 0,
        stdout: `<testcase><failure>example</failure></testcase>\n${capturedPassTap}\n`,
        stderr: '',
        structuredTapReports: [capturedPassTap],
      };
      assert.equal(validateGreenTestExecution(loggedXmlIso, 'checkout', { mode: 'focused' }).ok, true);
      assert.equal(validateGreenTestExecution(loggedXmlIso, undefined, { mode: 'full' }).ok, true);
    }

    // 58f. R4-02 P1 #3: Isolated passing `checkout` logging `Could not find 'optional.mjs'` on stdout MUST pass BOTH green gates!
    {
      const optMjsFile = join(tmp, 'r25-opt-mjs-log.test.mjs');
      writeFileSync(
        optMjsFile,
        'import { test } from "node:test";\nconsole.log("Could not find \'optional.mjs\'");\ntest("checkout", () => {});\n',
        'utf8',
      );
      const rOptIsoNone = await executeParameterizedCommand(
        cmd,
        'node --test --test-isolation=none {{file}}',
        { file: optMjsFile },
        tmp,
      );
      assert.equal(rOptIsoNone.code, 0);
      assert.equal(validateGreenTestExecution(rOptIsoNone, 'checkout', { mode: 'focused' }).ok, true, 'R4-02 P1 #3: stdout `Could not find \'optional.mjs\'` under --test-isolation=none MUST pass focused green');
      assert.equal(validateGreenTestExecution(rOptIsoNone, undefined, { mode: 'full' }).ok, true, 'R4-02 P1 #3: stdout `Could not find \'optional.mjs\'` under --test-isolation=none MUST pass full green');

      const rOptDefault = await executeParameterizedCommand(
        cmd,
        'node --test {{file}}',
        { file: optMjsFile },
        tmp,
      );
      assert.equal(rOptDefault.code, 0);
      assert.equal(validateGreenTestExecution(rOptDefault, 'checkout', { mode: 'focused' }).ok, true, 'R4-02 P1 #3: stdout `Could not find \'optional.mjs\'` under default isolation MUST pass focused green');
      assert.equal(validateGreenTestExecution(rOptDefault, undefined, { mode: 'full' }).ok, true, 'R4-02 P1 #3: stdout `Could not find \'optional.mjs\'` under default isolation MUST pass full green');
    }

    // 58g. Runtime `PATH` `node` shim captures isolated TAP through real `node --run test` (wrapped TAP)!
    {
      const pkgDir = join(tmp, 'r25-node-run-pkg');
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(join(pkgDir, 'pass.test.mjs'), 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');
      writeFileSync(
        join(pkgDir, 'package.json'),
        JSON.stringify({ name: 'r25-node-run-pkg', scripts: { test: 'node --test pass.test.mjs' } }),
        'utf8',
      );
      const rNodeRun = await executeParameterizedCommand(cmd, 'node --run test', {}, pkgDir);
      assert.equal(rNodeRun.code, 0);
      assert.equal(rNodeRun.structuredTapReports?.length, 1, 'real `node --run test` MUST capture isolated TAP via runtime node shim');
      assert.equal(validateGreenTestExecution(rNodeRun, 'checkout', { mode: 'focused' }).ok, true, 'real `node --run test` MUST pass focused green');
      assert.equal(validateGreenTestExecution(rNodeRun, undefined, { mode: 'full' }).ok, true, 'real `node --run test` MUST pass full green');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 59. Round 26 R4-02 (P0 x6, P1 x5): Unconditional raw-TAP fail-closed (lcov + stderr `> node --test ...` + stdout exit-hook TAP rejected), post-footer `"$NODE" --test missing.test.mjs 2>&1 | cat` rejected vs stderr `'optional-feature'` accepted, bannerless completed + trailing interrupted rejected, underscore `NODE_OPTIONS="--test_reporter=tap --test_reporter_destination=stderr"` + standalone `NODE_OPTIONS="$NODE_OPTIONS"` stays exit 1 `ERR_INVALID_ARG_VALUE`, single-line JUnit `<failure/>` rejected vs `example: <testcase name="demo"><failure>...</failure></testcase>` accepted, shim resolves user PATH `node` instead of hardcoded `process.execPath`, Conservation-of-Tests allows 3 concurrent interleaved passing `sed 1d` reports, and 160ms timeout kills shim + child `node` cleanly with zero post-deadline output ───

test('Round 26 R4-02: fails closed on raw unisolated TAP, respects user PATH node & underscore options & standalone env assignments, enforces process-group + shim signal timeout, catches post-footer missing.test.mjs / trailing bannerless interruption / self-closing JUnit <failure/>, and accepts concurrent interleaved passes, logged XML example, & optional-feature stderr', async () => {
  const tmp = createTempDir('r26-all');
  try {
    const cmd = createHermeticCommandRunner();

    const makeTap = (names: string[]): string => {
      const lines = ['TAP version 13'];
      names.forEach((name, idx) => {
        lines.push(`# Subtest: ${name}`, `ok ${idx + 1} - ${name}`, '  ---', '  duration_ms: 0.2', "  type: 'test'", '  ...');
      });
      lines.push(
        `1..${names.length}`,
        `# tests ${names.length}`,
        '# suites 0',
        `# pass ${names.length}`,
        '# fail 0',
        '# cancelled 0',
        '# skipped 0',
        '# todo 0',
        '# duration_ms 1.0',
      );
      return lines.join('\n');
    };
    const capturedPassTap = makeTap(['checkout']);

    // 59a. R4-02 P0 #1: Raw `lcov` + stderr `> node --test checkout.test.mjs` + stdout exit-hook TAP -> REJECTED; raw clean Node TAP without `structuredTapReports` -> REJECTED on red & green!
    {
      const lcovStderrSpoof = join(tmp, 'r26-lcov-stderr-spoof.test.mjs');
      writeFileSync(
        lcovStderrSpoof,
        [
          'import { test } from "node:test";',
          'console.error("> node --test checkout.test.mjs");',
          `process.on("exit", () => { console.log(${JSON.stringify(capturedPassTap)}); });`,
          'test.todo("other");',
        ].join('\n'),
        'utf8',
      );
      const rLcovRaw = await cmd.run(
        process.execPath,
        ['--test', '--test-isolation=none', '--test-reporter=lcov', lcovStderrSpoof],
        { cwd: tmp },
      );
      assert.equal(rLcovRaw.code, 0);
      assert.equal(validateGreenTestExecution(rLcovRaw, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #1: raw lcov + stderr line + stdout exit-hook TAP MUST fail focused green');
      assert.equal(validateGreenTestExecution(rLcovRaw, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #1: raw lcov + stderr line + stdout exit-hook TAP MUST fail full green');

      const rawFailTap = "TAP version 13\nnot ok 1 - checkout\n  ---\n  type: 'test'\n  failureType: 'testCodeFailure'\n  ...\n1..1\n# tests 1\n# fail 1\n";
      assert.equal(validateRedTestFailure({ code: 1, stdout: rawFailTap, stderr: '' }, 'checkout').ok, false, 'R4-02 P0 #1: raw unisolated Node TAP red without structuredTapReports MUST fail closed');
      assert.equal(validateGreenTestExecution({ code: 0, stdout: capturedPassTap, stderr: '' }, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #1: raw unisolated Node TAP focused green without structuredTapReports MUST fail closed');
      assert.equal(validateGreenTestExecution({ code: 0, stdout: capturedPassTap, stderr: '' }, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #1: raw unisolated Node TAP full green without structuredTapReports MUST fail closed');
    }

    // 59b. R4-02 P0 #2 & P1 #4: Post-footer `"$NODE" --test missing.test.mjs 2>&1 | cat` after isolated pass -> REJECTED; stderr `Could not find 'optional-feature'` -> ACCEPTED!
    {
      const passFile = join(tmp, 'r26-pass.test.mjs');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');

      const rDirectNodeMissing = await executeParameterizedCommand(
        cmd,
        `NODE=${JSON.stringify(process.execPath)} sh -c 'node --test "$1" && "$NODE" --test missing.test.mjs 2>&1 | cat' _ {{passFile}}`,
        { passFile },
        tmp,
      );
      assert.equal(rDirectNodeMissing.code, 0);
      assert.match(rDirectNodeMissing.stdout, /Could not find 'missing\.test\.mjs'/);
      assert.equal(validateGreenTestExecution(rDirectNodeMissing, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #2: post-footer `$NODE --test missing.test.mjs 2>&1 | cat` MUST fail focused green');
      assert.equal(validateGreenTestExecution(rDirectNodeMissing, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #2: post-footer `$NODE --test missing.test.mjs 2>&1 | cat` MUST fail full green');

      const optFeatureFile = join(tmp, 'r26-opt-feature.test.mjs');
      writeFileSync(
        optFeatureFile,
        'import { test } from "node:test";\ntest("checkout", () => { console.error("Could not find \'optional-feature\'"); });\n',
        'utf8',
      );
      const rOptFeature = await executeParameterizedCommand(
        cmd,
        'node --test --test-isolation=none {{file}}',
        { file: optFeatureFile },
        tmp,
      );
      assert.equal(rOptFeature.code, 0);
      assert.match(rOptFeature.stderr, /Could not find 'optional-feature'/);
      assert.equal(validateGreenTestExecution(rOptFeature, 'checkout', { mode: 'focused' }).ok, true, 'R4-02 P1 #4: extensionless stderr `Could not find \'optional-feature\'` MUST pass focused green');
      assert.equal(validateGreenTestExecution(rOptFeature, undefined, { mode: 'full' }).ok, true, 'R4-02 P1 #4: extensionless stderr `Could not find \'optional-feature\'` MUST pass full green');
    }

    // 59c. R4-02 P0 #3: Completed bannerless `sed 1d` report + trailing interrupted bannerless `sed 1d` report -> REJECTED!
    {
      const passA = makeTap(['checkout']).split('\n').slice(1).join('\n');
      const interruptedB = ['# Subtest: trailing', 'ok 1 - trailing', '  ---', '  duration_ms: 0.2', "  type: 'test'", '  ...'].join('\n');

      const bannerlessCompletedPlusTrailingInt: CommandResult = {
        code: 0,
        stdout: `${passA}\n${interruptedB}\n`,
        stderr: '',
        structuredTapReports: [capturedPassTap],
      };
      assert.equal(validateGreenTestExecution(bannerlessCompletedPlusTrailingInt, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #3: bannerless completed + trailing interrupted MUST fail focused green');
      assert.equal(validateGreenTestExecution(bannerlessCompletedPlusTrailingInt, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #3: bannerless completed + trailing interrupted MUST fail full green');

      const rawBannerless: CommandResult = { code: 0, stdout: `${passA}\n${interruptedB}\n`, stderr: '' };
      assert.equal(validateGreenTestExecution(rawBannerless, 'checkout', { mode: 'focused' }).ok, false);
      assert.equal(validateGreenTestExecution(rawBannerless, undefined, { mode: 'full' }).ok, false);
    }

    // 59d. R4-02 P0 #4 & P1 #1: Underscore `NODE_OPTIONS="--test_reporter=tap --test_reporter_destination=stderr"` + standalone `NODE_OPTIONS="$NODE_OPTIONS" node --test --test-reporter=dot {{file}}` (NO `&& true`!) -> native exit 1 `ERR_INVALID_ARG_VALUE` (NOT exit 127 ENOENT)!
    {
      const passFile = join(tmp, 'r26-underscore-opts.test.mjs');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');

      const prevNodeOpts = process.env.NODE_OPTIONS;
      process.env.NODE_OPTIONS = '--test_reporter=tap --test_reporter_destination=stderr';
      try {
        // 1. Direct command with inherited underscore NODE_OPTIONS + CLI dot
        const rUnderscoreDirect = await executeParameterizedCommand(
          cmd,
          'node --test --test-reporter=dot {{file}}',
          { file: passFile },
          tmp,
        );
        assert.notEqual(rUnderscoreDirect.code, 0, 'R4-02 P0 #4: underscore NODE_OPTIONS (1,1) + CLI dot (1,0) MUST stay exit != 0');
        assert.notEqual(rUnderscoreDirect.code, 127);
        assert.match(rUnderscoreDirect.stderr, /ERR_INVALID_ARG_VALUE/);
        assert.equal(validateGreenTestExecution(rUnderscoreDirect, 'checkout', { mode: 'focused' }).ok, false);
        assert.equal(validateGreenTestExecution(rUnderscoreDirect, undefined, { mode: 'full' }).ok, false);

        // 2. Standalone `NODE_OPTIONS="$NODE_OPTIONS" node --test --test-reporter=dot {{file}}` (NO trailing shell operator!)
        const rStandalone = await executeParameterizedCommand(
          cmd,
          'NODE_OPTIONS="$NODE_OPTIONS" node --test --test-reporter=dot {{file}}',
          { file: passFile },
          tmp,
        );
        assert.equal(rStandalone.code, 1, `R4-02 P1 #1: standalone NODE_OPTIONS="$NODE_OPTIONS" MUST exit 1 ERR_INVALID_ARG_VALUE, got ${rStandalone.code}: ${rStandalone.stderr}`);
        assert.match(rStandalone.stderr, /ERR_INVALID_ARG_VALUE/);
        assert.equal(validateGreenTestExecution(rStandalone, 'checkout', { mode: 'focused' }).ok, false);
        assert.equal(validateGreenTestExecution(rStandalone, undefined, { mode: 'full' }).ok, false);
      } finally {
        if (prevNodeOpts === undefined) {
          delete process.env.NODE_OPTIONS;
        } else {
          process.env.NODE_OPTIONS = prevNodeOpts;
        }
      }
    }

    // 59e. R4-02 P0 #5 & P1 #3: Single-line JUnit self-closing `<failure/>` -> REJECTED; logged `example: <testcase name="demo"><failure>example</failure></testcase>` on stderr -> ACCEPTED!
    {
      const selfClosingJunit = '<?xml version="1.0" encoding="utf-8"?><testsuites><testcase name="other"><failure/></testcase></testsuites>';
      const isoSelfClosing: CommandResult = {
        code: 0,
        stdout: `${capturedPassTap}\n`,
        stderr: selfClosingJunit,
        structuredTapReports: [capturedPassTap],
      };
      assert.equal(validateGreenTestExecution(isoSelfClosing, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P0 #5: single-line JUnit <failure/> MUST fail focused green');
      assert.equal(validateGreenTestExecution(isoSelfClosing, undefined, { mode: 'full' }).ok, false, 'R4-02 P0 #5: single-line JUnit <failure/> MUST fail full green');

      const xmlExampleFile = join(tmp, 'r26-xml-example.test.mjs');
      writeFileSync(
        xmlExampleFile,
        'import { test } from "node:test";\ntest("checkout", () => { console.error(\'example: <testcase name="demo"><failure>example</failure></testcase>\'); });\n',
        'utf8',
      );
      const rXmlExIsoNone = await executeParameterizedCommand(
        cmd,
        'node --test --test-isolation=none {{file}}',
        { file: xmlExampleFile },
        tmp,
      );
      assert.equal(rXmlExIsoNone.code, 0);
      assert.match(rXmlExIsoNone.stderr, /example: <testcase name="demo">/);
      assert.equal(validateGreenTestExecution(rXmlExIsoNone, 'checkout', { mode: 'focused' }).ok, true, 'R4-02 P1 #3: logged `example: <testcase name="demo"><failure>...</failure></testcase>` MUST pass focused green');
      assert.equal(validateGreenTestExecution(rXmlExIsoNone, undefined, { mode: 'full' }).ok, true, 'R4-02 P1 #3: logged `example: <testcase name="demo"><failure>...</failure></testcase>` MUST pass full green');
    }

    // 59f. R4-02 P0 #6: Runtime shim MUST resolve the user's FIRST `node` on `PATH` instead of hardcoded engine `process.execPath`!
    {
      const customBinDir = join(tmp, 'custom-node-bin');
      mkdirSync(customBinDir, { recursive: true });
      const fakeNodePath = join(customBinDir, 'node');
      writeFileSync(
        fakeNodePath,
        [
          '#!/bin/sh',
          'echo "CUSTOM_PATH_NODE_26_5_0_MARKER" >&2',
          'exit 42',
          '',
        ].join('\n'),
        { encoding: 'utf8', mode: 0o755 },
      );
      chmodSync(fakeNodePath, 0o755);

      const passFile = join(tmp, 'r26-path-node.test.mjs');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("checkout", () => {});\n', 'utf8');

      const prevPath = process.env.PATH;
      process.env.PATH = `${customBinDir}:${prevPath ?? ''}`;
      try {
        const rCustomNode = await executeParameterizedCommand(
          cmd,
          'node --test {{file}}',
          { file: passFile },
          tmp,
        );
        assert.equal(rCustomNode.code, 42, `R4-02 P0 #6: shim MUST execute custom PATH node (exit 42), got ${rCustomNode.code}`);
        assert.match(rCustomNode.stderr, /CUSTOM_PATH_NODE_26_5_0_MARKER/);
        assert.equal(validateGreenTestExecution(rCustomNode, 'checkout', { mode: 'focused' }).ok, false);
        assert.equal(validateGreenTestExecution(rCustomNode, undefined, { mode: 'full' }).ok, false);
      } finally {
        process.env.PATH = prevPath;
      }
    }

    // 59g. R4-02 P1 #2: Conservation-of-Tests Invariant accepts 3 concurrent passing interleaved `sed 1d` TAP reports backed by 3 passing private reports, while rejecting interrupted interleaved reports!
    {
      const priv1 = makeTap(['checkout']);
      const priv2 = makeTap(['a1', 'a2']);
      const priv3 = makeTap(['b1', 'b2']);
      const interleavedStdout = [
        'TAP version 13',
        '# Subtest: checkout',
        'ok 1 - checkout',
        '  ---',
        '  duration_ms: 0.2',
        "  type: 'test'",
        '  ...',
        '# Subtest: a1',
        'ok 1 - a1',
        '  ---',
        '  duration_ms: 0.2',
        "  type: 'test'",
        '  ...',
        '# Subtest: b1',
        'ok 1 - b1',
        '  ---',
        '  duration_ms: 0.2',
        "  type: 'test'",
        '  ...',
        '1..1',
        '# tests 1',
        '# suites 0',
        '# pass 1',
        '# fail 0',
        '# cancelled 0',
        '# skipped 0',
        '# todo 0',
        '# duration_ms 1.0',
        '# Subtest: a2',
        'ok 2 - a2',
        '  ---',
        '  duration_ms: 0.2',
        "  type: 'test'",
        '  ...',
        '# Subtest: b2',
        'ok 2 - b2',
        '  ---',
        '  duration_ms: 0.2',
        "  type: 'test'",
        '  ...',
        '1..2',
        '# tests 2',
        '# suites 0',
        '# pass 2',
        '# fail 0',
        '# cancelled 0',
        '# skipped 0',
        '# todo 0',
        '# duration_ms 1.0',
        '1..2',
        '# tests 2',
        '# suites 0',
        '# pass 2',
        '# fail 0',
        '# cancelled 0',
        '# skipped 0',
        '# todo 0',
        '# duration_ms 1.0',
      ].join('\n');

      const concurrentPassing: CommandResult = {
        code: 0,
        stdout: interleavedStdout,
        stderr: '',
        structuredTapReports: [priv1, priv2, priv3],
      };
      assert.equal(validateGreenTestExecution(concurrentPassing, 'checkout', { mode: 'focused' }).ok, true, 'R4-02 P1 #2: 3 concurrent interleaved passing reports MUST pass focused green');
      assert.equal(validateGreenTestExecution(concurrentPassing, undefined, { mode: 'full' }).ok, true, 'R4-02 P1 #2: 3 concurrent interleaved passing reports MUST pass full green');

      // Negative control: adding ONE unmatched interrupted row breaks Conservation-of-Tests (`sumRootPlans !== totalTapRootRows`) -> REJECTED!
      const extraInterruptedRow = ['# Subtest: crashed', 'ok 1 - crashed', '  ---', '  duration_ms: 0.1', "  type: 'test'", '  ...'].join('\n');
      const brokenConservation: CommandResult = {
        code: 0,
        stdout: `${interleavedStdout}\n${extraInterruptedRow}\n`,
        stderr: '',
        structuredTapReports: [priv1, priv2, priv3],
      };
      assert.equal(validateGreenTestExecution(brokenConservation, 'checkout', { mode: 'focused' }).ok, false, 'R4-02 P1 #2: extra unmatched interrupted row MUST break Conservation-of-Tests on focused green');
      assert.equal(validateGreenTestExecution(brokenConservation, undefined, { mode: 'full' }).ok, false, 'R4-02 P1 #2: extra unmatched interrupted row MUST break Conservation-of-Tests on full green');
    }

    // 59h. R4-02 P1 #5: 160ms timeout stops BOTH the runtime shim AND its child `node` process promptly (< 450ms) with ZERO post-deadline output!
    {
      const slowFile = join(tmp, 'r26-slow.test.mjs');
      writeFileSync(
        slowFile,
        'import { test } from "node:test";\ntest("slow", async () => { await new Promise((r) => setTimeout(r, 650)); console.log("LATE_AFTER_DEADLINE"); });\n',
        'utf8',
      );
      const t0 = performance.now();
      const rTimeout = await executeParameterizedCommand(
        cmd,
        'node --test {{file}}',
        { file: slowFile },
        tmp,
        160,
      );
      const elapsedMs = performance.now() - t0;
      assert.equal(rTimeout.timedOut, true, 'R4-02 P1 #5: 160ms timeout MUST set timedOut=true');
      assert.ok(elapsedMs < 450, `R4-02 P1 #5: timeout MUST stop shim + child node promptly (<450ms), took ${elapsedMs.toFixed(0)}ms`);
      assert.equal(rTimeout.stdout.includes('LATE_AFTER_DEADLINE'), false, 'R4-02 P1 #5: child node MUST NOT print after deadline');
      assert.equal(validateGreenTestExecution(rTimeout, 'slow', { mode: 'focused' }).ok, false);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 60. Round 27 Full-Repo Review Regression Suite (P0-1, P1-1..P1-7, P1-9, P1-11, P1-12 & skill alias) ───

test('Round 27: blocks firing SOC unresolved false-recovery, escalates SIGKILL to surviving TERM-ignoring grandchildren, handles single/double-quoted shell placeholders, captures process.execPath Node test-driver TAP, supports Vitest unparenthesized timing & pending-order titles, rejects interrupted red TAP, respects allow_local_caller:false, merges DB+JSONL transcripts, retries failed clock preload, and inlines grilling alias', async () => {
  const tmp = createTempDir('r27-all');
  try {
    const cmd = createHermeticCommandRunner();
    const triggers = makeBaseTriggers();

    // 60a. P0-1: Firing SOC alert with `错误：unresolved dependency` MUST stay `recovered: false, is_p0: true`!
    {
      const firingUnresolved = parseSocAlertMessage(
        {
          message_id: 'om_soc_r27_1',
          chat_id: 'oc_alert_xxx',
          sender_id: 'bot_soc',
          sender_name: 'SOC',
          text: '规则：RC_BLOCK_LOGIN_1\n服务：risk.gateway.api\n状态：FIRING\n错误：unresolved dependency in auth upstream',
          create_time: 1_764_210_000_000,
        },
        triggers.soc,
      );
      assert.equal(firingUnresolved.recovered, false, 'R27 P0-1: `unresolved dependency` MUST NOT classify firing alert as recovered');
      assert.equal(firingUnresolved.is_p0, true, 'R27 P0-1: firing RC_BLOCK_LOGIN_1 alert MUST remain P0');

      // Even with legacy `recovered: "已恢复|RESOLVED"` config, `unresolved` + `FIRING` stays firing, while real `[RESOLVED]` recovers!
      const legacySocCfg = {
        ...triggers.soc,
        parser: { ...triggers.soc.parser, recovered: '已恢复|RESOLVED' },
      };
      const legacyCheck = parseSocAlertMessage(
        {
          message_id: 'om_soc_r27_2',
          chat_id: 'oc_alert_xxx',
          sender_id: 'bot_soc',
          sender_name: 'SOC',
          text: '规则：RC_BLOCK_LOGIN_1\n服务：risk.gateway.api\n错误：unresolved dependency',
          create_time: 1_764_210_001_000,
        },
        legacySocCfg,
      );
      assert.equal(legacyCheck.recovered, false);
      assert.equal(legacyCheck.is_p0, true);

      const genuineResolved = parseSocAlertMessage(
        {
          message_id: 'om_soc_r27_3',
          chat_id: 'oc_alert_xxx',
          sender_id: 'bot_soc',
          sender_name: 'SOC',
          text: '[RESOLVED] 规则：RC_BLOCK_LOGIN_1\n服务：risk.gateway.api\n错误：unresolved dependency',
          create_time: 1_764_210_002_000,
        },
        legacySocCfg,
      );
      assert.equal(genuineResolved.recovered, true);
      assert.equal(genuineResolved.is_p0, false);
    }

    // 60b. P1-3: Shell prefix + single-quoted `'^{{test_name}}$'` AND double-quoted `"^{{test_name}}$"` preserve exact regex!
    {
      const subDir = join(tmp, 'backend');
      mkdirSync(subDir, { recursive: true });
      const dumpScript = join(subDir, 'dump-args.mjs');
      writeFileSync(dumpScript, 'console.log(JSON.stringify(process.argv.slice(2)));\n', 'utf8');

      const rSingle = await executeParameterizedCommand(
        cmd,
        "cd backend && node dump-args.mjs ./{{pkg}} -run '^{{test_name}}$' -count=1",
        { pkg: 'cart', test_name: 'TestCart' },
        tmp,
      );
      assert.equal(rSingle.code, 0);
      assert.deepEqual(JSON.parse(rSingle.stdout.trim()), ['./cart', '-run', '^TestCart$', '-count=1']);

      const rDouble = await executeParameterizedCommand(
        cmd,
        'cd backend && node dump-args.mjs "./{{pkg}}" -run "^{{test_name}}$"',
        { pkg: 'cart', test_name: 'TestCart $(not_run)' },
        tmp,
      );
      assert.equal(rDouble.code, 0);
      assert.deepEqual(JSON.parse(rDouble.stdout.trim()), ['./cart', '-run', '^TestCart $(not_run)$']);
    }

    // 60c. P1-4: `node test-driver.mjs {{file}}` spawning `process.execPath` with `--test` captures private TAP on BOTH Red and Green!
    {
      const driverPath = join(tmp, 'test-driver.mjs');
      writeFileSync(
        driverPath,
        [
          'import { spawnSync } from "node:child_process";',
          'const target = process.argv[2];',
          'const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", target], { stdio: "inherit" });',
          'process.exit(r.status ?? 1);',
        ].join('\n'),
        'utf8',
      );
      const redTarget = join(tmp, 'r27-driver-red.test.mjs');
      writeFileSync(
        redTarget,
        'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("checkout", () => { assert.equal(1, 2); });\n',
        'utf8',
      );
      const rDriverRed = await executeParameterizedCommand(
        cmd,
        'node test-driver.mjs {{file}}',
        { file: redTarget },
        tmp,
      );
      assert.notEqual(rDriverRed.code, 0);
      assert.equal((rDriverRed.structuredTapReports?.length ?? 0) >= 1, true, 'R27 P1-4: process.execPath driver MUST capture structuredTapReports on red');
      assert.equal(validateRedTestFailure(rDriverRed, 'checkout').ok, true, 'R27 P1-4: process.execPath driver red failure MUST pass validateRedTestFailure');

      const greenTarget = join(tmp, 'r27-driver-green.test.mjs');
      writeFileSync(
        greenTarget,
        'import { test } from "node:test";\ntest("checkout", () => {});\n',
        'utf8',
      );
      const rDriverGreen = await executeParameterizedCommand(
        cmd,
        'node test-driver.mjs {{file}}',
        { file: greenTarget },
        tmp,
      );
      assert.equal(rDriverGreen.code, 0);
      assert.equal((rDriverGreen.structuredTapReports?.length ?? 0) >= 1, true, 'R27 P1-4: process.execPath driver MUST capture structuredTapReports on green');
      assert.equal(validateGreenTestExecution(rDriverGreen, 'checkout', { mode: 'focused' }).ok, true);
      assert.equal(validateGreenTestExecution(rDriverGreen, undefined, { mode: 'full' }).ok, true);
    }

    // 60d. P1-5, P1-6 & P1-7: Vitest unparenthesized `3ms` + breadcrumb `>` + auto `--reporter=verbose`, `"creates a pending order"` title, and interrupted private TAP red rejection!
    {
      // P1-5: Vitest red `× target 3ms` & green `✓ src/cart.test.ts > target 2ms`
      const vitestRedOut = ' FAIL  src/cart.test.ts > target\n   × target 3ms\n Tests  1 failed (1)\n';
      assert.equal(validateRedTestFailure({ code: 1, stdout: vitestRedOut, stderr: '' }, 'target').ok, true, 'R27 P1-5: Vitest `× target 3ms` MUST pass red gate');

      const vitestGreenVerbose = ' ✓ src/cart.test.ts > checkout > target 4ms\n Test Files  1 passed (1)\n      Tests  1 passed (1)\n';
      assert.equal(validateGreenTestExecution({ code: 0, stdout: vitestGreenVerbose, stderr: '' }, 'target', { mode: 'focused' }).ok, true, 'R27 P1-5: Vitest verbose breadcrumb `✓ ... > target 4ms` MUST pass focused green');

      // Verify `pnpm vitest run {{file}} -t '{{test_name}}'` auto-injects `--reporter=verbose`
      const seenVitestArgs: string[][] = [];
      const mockVitestCmd: CommandRunner = {
        async run(_c, args) {
          seenVitestArgs.push(args);
          return { code: 0, stdout: vitestGreenVerbose, stderr: '' };
        },
      };
      await executeParameterizedCommand(
        mockVitestCmd,
        "pnpm vitest run {{file}} -t '{{test_name}}'",
        { file: 'src/cart.test.ts', test_name: 'target' },
        tmp,
      );
      assert.ok(seenVitestArgs[0]?.includes('--reporter=verbose'), 'R27 P1-5: pnpm vitest run without --reporter MUST auto-inject --reporter=verbose');

      // P1-6: Test title containing `"pending"` / `"todo"` (`creates a pending order`) MUST NOT be misclassified as skipped!
      const pendingTitleRed = '  ✕ creates a pending order (3 ms)\nTests: 1 failed, 1 total\n';
      const pendingTitleGreen = '  ✓ creates a pending order (2 ms)\nTests: 1 passed, 1 total\n';
      assert.equal(validateRedTestFailure({ code: 1, stdout: pendingTitleRed, stderr: '' }, 'creates a pending order').ok, true, 'R27 P1-6: `✕ creates a pending order` MUST pass red gate');
      assert.equal(validateGreenTestExecution({ code: 0, stdout: pendingTitleGreen, stderr: '' }, 'creates a pending order', { mode: 'focused' }).ok, true, 'R27 P1-6: `✓ creates a pending order` MUST pass focused green gate');
      // Genuine `○` / `↓` skipped row STILL rejected!
      const genuineSkipped = '  ○ creates a pending order\nTests: 1 skipped, 1 total\n';
      assert.equal(validateGreenTestExecution({ code: 0, stdout: genuineSkipped, stderr: '' }, 'creates a pending order', { mode: 'focused' }).ok, false);

      // P1-7: Interrupted private TAP report (ending before root `1..N` plan and summary) MUST be rejected on Red!
      const interruptedPrivateRedTap = [
        'TAP version 13',
        '# Subtest: checkout',
        'not ok 1 - checkout',
        '  ---',
        '  duration_ms: 1.1',
        "  type: 'test'",
        "  failureType: 'testCodeFailure'",
        '  ...',
      ].join('\n');
      assert.equal(
        validateRedTestFailure(
          { code: 1, stdout: '', stderr: '', structuredTapReports: [interruptedPrivateRedTap] },
          'checkout',
        ).ok,
        false,
        'R27 P1-7: interrupted private TAP report lacking root plan & summary MUST fail red gate',
      );
    }

    // 60e. P1-9, P1-11, P1-12 & `grilling` skill alias:
    {
      // P1-9: `allow_local_caller: false` with empty `user_key` & `requester_email` MUST NOT pass `--allow-local-caller`!
      const seenMeegoCalls: string[][] = [];
      const meegoCmd: CommandRunner = {
        async run(_c, args) {
          seenMeegoCalls.push(args);
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, id: '101', title: 'Bug', status: 'OPEN', assignees: ['ou_me'] }),
            stderr: '',
          };
        },
      };
      const strictTriggers = makeBaseTriggers();
      strictTriggers.meego.allow_local_caller = false;
      delete strictTriggers.meego.user_key;
      delete strictTriggers.meego.requester_email;

      const fakeVendor = join(tmp, 'vendor-r27');
      mkdirSync(join(fakeVendor, 'meego'), { recursive: true });
      writeFileSync(join(fakeVendor, 'meego', 'fetch_meego_context.py'), '# stub\n', 'utf8');

      const clockStrict = new ClockSensor({
        triggers: strictTriggers,
        cmd: meegoCmd,
        vendorDir: fakeVendor,
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          listOpenMeegoCards: () => [
            {
              thread_key: 'meego:issue:101',
              job_id: 'j_101',
              type: 'ready',
              channel: 'decide',
              lines: ['Bug'],
              buttons: [],
              links: {},
              codex_thread: null,
              payload_sha: 'sha_101',
              state: 'open',
              feishu_msg_id: null,
              grant_offer: false,
              detail: { scenario: 's3_meego', meego_url: 'https://meego.feishu.cn/p/issue/detail/101' },
              updated_at: 1_000,
            },
          ],
          collapseCard: () => {},
          listWaits: () => [],
          updateWaitNudged: () => {},
          deleteWait: () => {},
          getCardByJobId: () => null,
          upsertCard: (c) => c as unknown as Card,
        },
      });
      await clockStrict.tick();
      assert.equal(seenMeegoCalls.length, 1);
      assert.equal(
        seenMeegoCalls[0]!.includes('--allow-local-caller'),
        false,
        'R27 P1-9: allow_local_caller:false MUST NOT append --allow-local-caller',
      );

      // P1-12: Transient `onMeetingPreload` failure leaves cursor unset so next tick retries and succeeds!
      const cursors = new Map<string, string>();
      let preloadAttempts = 0;
      const nowPreload = 1_764_210_000_000;
      const clockRetry = new ClockSensor({
        triggers,
        now: () => nowPreload,
        ports: {
          getCursor: (k) => cursors.get(k) ?? null,
          setCursor: (k, v) => {
            cursors.set(k, v);
          },
          fetchUpcomingMeetings: async () => [
            {
              id: 'mtg_retry_1',
              title: '架构评审',
              start_time: nowPreload + 5 * 60_000,
            },
          ],
          onMeetingPreload: async () => {
            preloadAttempts += 1;
            if (preloadAttempts === 1) {
              throw new Error('transient disk/network error');
            }
          },
          listOpenMeegoCards: () => [],
          collapseCard: () => {},
          listWaits: () => [],
          updateWaitNudged: () => {},
          deleteWait: () => {},
          getCardByJobId: () => null,
          upsertCard: (c) => c as unknown as Card,
        },
      });
      const tick1 = await clockRetry.tick();
      assert.deepEqual(tick1.preloadedMeetings, []);
      assert.equal(cursors.has('clock:preload:mtg_retry_1'), false, 'R27 P1-12: failed preload MUST NOT persist cursor');
      const tick2 = await clockRetry.tick();
      assert.deepEqual(tick2.preloadedMeetings, ['mtg_retry_1'], 'R27 P1-12: second tick MUST retry and preload meeting');

      // P1-11: `MeetingJobRunner.generatePostMeetingDigest` merges 1 SQLite turn + 2 `transcript.jsonl` turns!
      const mtgRoot = join(tmp, 'meetings');
      const mtgDir = join(mtgRoot, 'mtg_merge_1');
      mkdirSync(mtgDir, { recursive: true });
      writeFileSync(
        join(mtgDir, 'transcript.jsonl'),
        [
          JSON.stringify({ meeting_id: 'mtg_merge_1', track: 'them', text: '第一句已入库', confidence: 0.95, started_at: 1000, ended_at: 2000 }),
          JSON.stringify({ meeting_id: 'mtg_merge_1', track: 'me', text: '第二句仅在本地JSONL', confidence: 0.96, started_at: 3000, ended_at: 4000 }),
        ].join('\n') + '\n',
        'utf8',
      );
      let digestPromptSeen = '';
      const mtgRunner = new MeetingJobRunner({
        triggers,
        meetingsDir: mtgRoot,
        notifier: {
          sendInterruptCard: async () => null,
          patchCard: async () => true,
          sendWatchNudge: async () => true,
          sendDigestMessage: async () => true,
        },
        codex: {
          exec: async <T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> => {
            digestPromptSeen = opts.prompt;
            return {
              ok: true,
              threadId: 'th_mtg_r27',
              rawText: '{}',
              output: {
                title: '架构评审',
                summary: '结论明确',
                decisions: ['采用方案A'],
                action_items: [],
                open_questions: [],
                group_message_draft: '纪要草稿',
              } as unknown as T,
            };
          },
          resume: async () => ({ ok: false, threadId: null, output: null, rawText: '' }),
        },
        ports: {
          upsertCard: (input) =>
            ({
              ...input,
              links: input.links ?? {},
              codex_thread: input.codex_thread ?? null,
              payload_sha: 'sha_mtg',
              state: 'open',
              feishu_msg_id: null,
              grant_offer: false,
              detail: input.detail ?? {},
              updated_at: Date.now(),
            }) as Card,
          getTranscripts: () => [
            {
              meeting_id: 'mtg_merge_1',
              track: 'them',
              text: '第一句已入库',
              confidence: 0.95,
              started_at: 1000,
              ended_at: 2000,
            },
          ],
        },
      });
      await mtgRunner.generatePostMeetingDigest('mtg_merge_1');
      assert.match(digestPromptSeen, /第一句已入库/);
      assert.match(digestPromptSeen, /第二句仅在本地JSONL/, 'R27 P1-11: digest MUST include turns from transcript.jsonl even when SQLite has 1 turn');

      // Skill alias `grill-with-docs` -> `grilling`:
      const aliasSkillsDir = join(tmp, 'skills-alias');
      mkdirSync(join(aliasSkillsDir, 'grilling'), { recursive: true });
      writeFileSync(join(aliasSkillsDir, 'grilling', 'SKILL.md'), 'Walk the design tree in rounds.', 'utf8');
      const aliasCodex = new CodexRunner({ skillsDir: aliasSkillsDir });
      const inlinedAlias = aliasCodex.inlineSkills('Start spec grill', ['grill-with-docs']);
      assert.match(inlinedAlias, /Walk the design tree in rounds\./);
    }

    // 60f. P1-1 & P1-2: `createDefaultCommandRunner` AND `CodexRunner` keep `SIGKILL` group escalation armed when leader exits early leaving a TERM-ignoring child!
    {
      const pidFile = join(tmp, 'term-ignoring-child.pid');
      const realRunner = createDefaultCommandRunner();
      const res = await realRunner.run(
        'sh',
        [
          '-c',
          [
            `${JSON.stringify(process.execPath)} -e '`,
            'const fs = require("node:fs");',
            'process.on("SIGTERM", () => {});',
            `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
            'setInterval(() => {}, 1000);',
            "' </dev/null >/dev/null 2>&1 &",
            'while [ ! -f ' + JSON.stringify(pidFile) + ' ]; do sleep 0.02; done',
            'sleep 10',
          ].join('\n'),
        ],
        { cwd: tmp, timeoutMs: 200 },
      );
      assert.equal(res.timedOut, true);
      const survivorPid = Number(readFileSync(pidFile, 'utf8').trim());
      assert.ok(survivorPid > 0);
      try {
        // Wait up to 5.4s for the 5.0s `KILL_GRACE_MS` group `SIGKILL` escalation to reap the TERM-ignoring child!
        const deadline = Date.now() + 5_500;
        let alive = true;
        while (Date.now() < deadline) {
          try {
            process.kill(survivorPid, 0);
          } catch {
            alive = false;
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.equal(alive, false, `R27 P1-1: TERM-ignoring child (pid=${survivorPid}) MUST be killed by group SIGKILL escalation after leader closes`);
      } finally {
        try {
          process.kill(survivorPid, 'SIGKILL');
        } catch {
          // already dead
        }
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 61. Round 28 Verification Regression Suite (P0 CJK `未恢复正常`, P1 `child_process.fork` IPC, P1 1MiB stdin EPIPE, P1 empty `meeting.apps: []` rejection) ───

test('Round 28: blocks CJK negated recovery `状态：未恢复正常`, preserves IPC `process.send` across `child_process.fork()` in Node launcher while capturing child `--test` TAP, handles 1 MiB stdin EPIPE cleanly in both runners, and rejects empty `meeting.apps: []`', async () => {
  const tmp = createTempDir('r28-all');
  try {
    const cmd = createHermeticCommandRunner();
    const triggers = makeBaseTriggers();

    // 61a. R28 P0: `状态：未恢复正常` / `尚未恢复正常` MUST return `recovered: false, is_p0: true` under default config!
    const { defaultTriggersConfig } = await import('../src/config.js');
    const defaultSoc = defaultTriggersConfig().soc;
    for (const negStatus of ['状态：未恢复正常', '状态：尚未恢复', '状态：未能恢复正常', '【未恢复】', '状态：不恢复正常']) {
      const parsed = parseSocAlertMessage(
        {
          message_id: 'om_soc_r28_neg',
          chat_id: 'oc_alert_xxx',
          sender_id: 'bot_soc',
          sender_name: 'SOC',
          text: `规则：RC_BLOCK_LOGIN_1\n服务：risk.gateway.api\n${negStatus}\n错误：connection refused`,
          create_time: 1_764_220_000_000,
        },
        defaultSoc,
      );
      assert.equal(parsed.recovered, false, `R28 P0: "${negStatus}" MUST NOT be classified as recovered`);
      assert.equal(parsed.is_p0, true, `R28 P0: "${negStatus}" RC_BLOCK_LOGIN_1 MUST stay P0`);
    }
    const posRecovered = parseSocAlertMessage(
      {
        message_id: 'om_soc_r28_pos',
        chat_id: 'oc_alert_xxx',
        sender_id: 'bot_soc',
        sender_name: 'SOC',
        text: '规则：RC_BLOCK_LOGIN_1\n服务：risk.gateway.api\n状态：恢复正常',
        create_time: 1_764_220_001_000,
      },
      defaultSoc,
    );
    assert.equal(posRecovered.recovered, true);
    assert.equal(posRecovered.is_p0, false);

    // 61b. R28 P1-1: Node test launcher calling `child_process.fork(worker)` preserves `process.send` IPC AND still captures child `process.execPath --test` TAP!
    {
      const workerFile = join(tmp, 'ipc-worker.mjs');
      const leafTestFile = join(tmp, 'forked-leaf.test.mjs');
      const launcherFile = join(tmp, 'fork-launcher.mjs');
      writeFileSync(
        leafTestFile,
        'import { test } from "node:test";\ntest("checkout", () => {});\n',
        'utf8',
      );
      writeFileSync(
        workerFile,
        [
          'import { spawnSync } from "node:child_process";',
          'if (typeof process.send !== "function") {',
          '  console.error("MISSING_PROCESS_SEND");',
          '  process.exit(91);',
          '}',
          'process.send({ status: "ready", execArgvLen: process.execArgv.length });',
          'const r = spawnSync(process.execPath, ["--test", process.argv[2]], { stdio: "inherit" });',
          'process.exit(r.status ?? 1);',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        launcherFile,
        [
          'import { fork } from "node:child_process";',
          'const child = fork(process.argv[2], [process.argv[3]]);',
          'let gotReady = false;',
          'child.on("message", (msg) => {',
          '  if (msg && msg.status === "ready") gotReady = true;',
          '});',
          'child.on("exit", (code) => {',
          '  if (!gotReady) { console.error("NO_IPC_READY"); process.exit(92); }',
          '  process.exit(code ?? 1);',
          '});',
        ].join('\n'),
        'utf8',
      );

      const rFork = await executeParameterizedCommand(
        cmd,
        'node {{launcher}} {{worker}} {{testFile}}',
        { launcher: launcherFile, worker: workerFile, testFile: leafTestFile },
        tmp,
      );
      assert.equal(rFork.code, 0, `R28 P1-1: fork() launcher MUST exit 0 with intact IPC, got ${rFork.code}: ${rFork.stderr}`);
      assert.equal((rFork.structuredTapReports?.length ?? 0) >= 1, true, 'R28 P1-1: forked worker spawning process.execPath --test MUST still capture isolated TAP');
      assert.equal(validateGreenTestExecution(rFork, 'checkout', { mode: 'focused' }).ok, true);
    }

    // 61c. R28 P1-2: Immediately-exiting child closing stdin early while receiving 1.5 MiB input MUST NOT crash with unhandled `write EPIPE`!
    {
      const bigInput = 'x'.repeat(1_500_000);
      const realRunner = createDefaultCommandRunner();
      const epipeRes = await realRunner.run(process.execPath, ['-e', 'process.exit(1)'], {
        cwd: tmp,
        input: bigInput,
      });
      assert.equal(epipeRes.code, 1);

      const fastExitBin = join(tmp, 'fast-exit-codex.sh');
      writeFileSync(fastExitBin, '#!/bin/sh\nexit 2\n', { encoding: 'utf8', mode: 0o755 });
      chmodSync(fastExitBin, 0o755);
      const codexEpipe = new CodexRunner({ codexBin: fastExitBin });
      const codexRes = await codexEpipe.exec({
        cwd: tmp,
        sandbox: 'read-only',
        prompt: bigInput,
        skipGitRepoCheck: true,
        disableRetry: true,
      });
      assert.equal(codexRes.ok, false);
    }

    // 61d. R28 P1-5: `TriggersConfigSchema` rejects `meeting.apps: []`!
    {
      const { TriggersConfigSchema } = await import('../src/config.js');
      assert.throws(() => TriggersConfigSchema.parse({ meeting: { apps: [] } }));
      assert.throws(() => TriggersConfigSchema.parse({ meeting: { apps: ['   '] } }));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});


// ─── 62. Round 29 Verification Regression Suite (P0 negated recovery `尚未完全恢复正常` / `NOT RESOLVED`, P1 `【告警中心】` recovery title, P1 bare `spawn('node', ..., { stdio: [..., 'ipc'] })` IPC forwarding) ───

test('Round 29: blocks clause-negated recovery (`尚未完全恢复正常`, `NOT RESOLVED`), accepts `【告警中心】` recovery cards, and preserves IPC `process.send` across `spawn("node", ..., { stdio: [..., "ipc"] })`', async () => {
  const tmp = createTempDir('r29-all');
  try {
    const cmd = createHermeticCommandRunner();
    const { defaultTriggersConfig } = await import('../src/config.js');
    const defaultSoc = defaultTriggersConfig().soc;

    // 62a. R29 #1 (P0): Clause-level CJK & English negated recovery (`状态：尚未完全恢复正常`, `Status: NOT RESOLVED`, etc.)
    // MUST return `recovered: false, is_p0: true`!
    for (const text of [
      '规则：RC_BLOCK_LOGIN_1\n服务：risk.gateway.api\n状态：尚未完全恢复正常\n错误：connection refused',
      '规则：RC_BLOCK_LOGIN_1\n服务：risk.gateway.api\nStatus: NOT RESOLVED\n错误：timeout',
      '规则：RC_BLOCK_LOGIN_1\n服务：risk.gateway.api\n状态：还未彻底恢复正常',
      '规则：RC_BLOCK_LOGIN_1\n服务：risk.gateway.api\nStatus: still not resolved',
      '规则：RC_BLOCK_LOGIN_1\n服务：risk.gateway.api\n状态：恢复失败',
      '规则：RC_BLOCK-RESOLVED\n服务：resolved-gateway\n频率：200/min\n错误：timeout',
    ]) {
      const parsed = parseSocAlertMessage(
        {
          message_id: 'om_soc_r29_neg',
          chat_id: 'oc_alert_xxx',
          sender_id: 'bot_soc',
          sender_name: 'SOC',
          text,
          create_time: 1_764_225_000_000,
        },
        defaultSoc,
      );
      assert.equal(parsed.recovered, false, `R29 #1: "${text}" MUST NOT be classified as recovered`);
      assert.equal(parsed.is_p0, true, `R29 #1: "${text}" MUST stay P0`);
    }

    // 62b. R29 #2 (P1): `【告警中心】` platform header MUST NOT block `状态：已恢复` / `已恢复`,
    // while `【告警中心】\n...\n告警中` MUST STILL be classified as firing!
    for (const recText of [
      '【告警中心】\n规则：RC_BLOCK_LOGIN_1\n状态：已恢复',
      '【告警中心】\n规则：RC_BLOCK_LOGIN_1\n服务：risk.gateway.api\n已恢复',
      '【告警中心】\n规则：RC_BLOCK_LOGIN_1\nStatus: RESOLVED',
    ]) {
      const parsedRec = parseSocAlertMessage(
        {
          message_id: 'om_soc_r29_center_rec',
          chat_id: 'oc_alert_xxx',
          sender_id: 'bot_soc',
          sender_name: 'SOC',
          text: recText,
          create_time: 1_764_225_001_000,
        },
        defaultSoc,
      );
      assert.equal(parsedRec.recovered, true, `R29 #2: "${recText}" MUST be classified as recovered`);
      assert.equal(parsedRec.is_p0, false);
    }

    const parsedFiringCenter = parseSocAlertMessage(
      {
        message_id: 'om_soc_r29_center_fire',
        chat_id: 'oc_alert_xxx',
        sender_id: 'bot_soc',
        sender_name: 'SOC',
        text: '【告警中心】\n规则：RC_BLOCK_LOGIN_1\n状态：告警中',
        create_time: 1_764_225_002_000,
      },
      defaultSoc,
    );
    assert.equal(parsedFiringCenter.recovered, false);
    assert.equal(parsedFiringCenter.is_p0, true);

    // 62c. R29 #4 (P1): `spawn('node', [worker], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'] })` (plus fd 4 IPC + `--test` IPC)
    // MUST preserve bidirectional `process.send` / `message` AND capture isolated child TAP reports!
    {
      const workerFile = join(tmp, 'spawn-ipc-worker.mjs');
      const workerFd4File = join(tmp, 'spawn-ipc-worker-fd4.mjs');
      const leafTestFile = join(tmp, 'spawn-ipc-leaf.test.mjs');
      const launcherFile = join(tmp, 'spawn-ipc-launcher.mjs');
      writeFileSync(
        leafTestFile,
        'import { test } from "node:test";\ntest("checkout", () => {});\n',
        'utf8',
      );
      writeFileSync(
        workerFd4File,
        [
          'import { spawn } from "node:child_process";',
          'if (typeof process.send !== "function") {',
          '  console.error("FD4_WORKER_MISSING_PROCESS_SEND");',
          '  process.exit(94);',
          '}',
          'process.send({ fd4Ready: true });',
          'const child = spawn("node", ["--test", process.argv[2]], { stdio: ["inherit", "inherit", "inherit", "ipc"] });',
          'child.on("exit", (code) => process.exit(code ?? 1));',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        workerFile,
        [
          'import { spawn } from "node:child_process";',
          'if (typeof process.send !== "function") {',
          '  console.error("WORKER_MISSING_PROCESS_SEND");',
          '  process.exit(93);',
          '}',
          'process.on("message", (m) => {',
          '  if (m && m.ping === 1) {',
          '    process.send({ pong: 2 });',
          '    const child = spawn("node", [process.argv[2], process.argv[3]], { stdio: ["inherit", "inherit", "inherit", "ignore", "ipc"] });',
          '    let fd4Ok = false;',
          '    child.on("message", (lm) => { if (lm && lm.fd4Ready === true) fd4Ok = true; });',
          '    child.on("exit", (code) => {',
          '      if (!fd4Ok) { console.error("FD4_MISSING_IPC"); process.exit(96); }',
          '      process.exit(code ?? 1);',
          '    });',
          '  }',
          '});',
          'process.send({ ready: true });',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        launcherFile,
        [
          'import { spawn } from "node:child_process";',
          'const child = spawn("node", [process.argv[2], process.argv[3], process.argv[4]], { stdio: ["pipe", "pipe", "pipe", "ipc"] });',
          'let gotPong = false;',
          'child.stderr.on("data", (d) => process.stderr.write(d));',
          'child.on("message", (msg) => {',
          '  if (msg && msg.ready) child.send({ ping: 1 });',
          '  if (msg && msg.pong === 2) gotPong = true;',
          '});',
          'child.on("exit", (code) => {',
          '  if (!gotPong) { console.error("LAUNCHER_NO_PONG"); process.exit(95); }',
          '  process.exit(code ?? 1);',
          '});',
        ].join('\n'),
        'utf8',
      );

      const rSpawnIpc = await executeParameterizedCommand(
        cmd,
        'node {{launcher}} {{worker}} {{workerFd4}} {{testFile}}',
        { launcher: launcherFile, worker: workerFile, workerFd4: workerFd4File, testFile: leafTestFile },
        tmp,
      );
      assert.equal(
        rSpawnIpc.code,
        0,
        `R29 #4: spawn('node', ..., { stdio: [..., 'ipc'] }) MUST exit 0 with bidirectional IPC intact, got ${rSpawnIpc.code}: ${rSpawnIpc.stderr}`,
      );
      assert.equal(
        (rSpawnIpc.structuredTapReports?.length ?? 0) >= 1,
        true,
        'R29 #4: nested spawn("node", ["--test", ...], { stdio: [..., "ipc"] }) MUST still capture isolated TAP',
      );
      assert.equal(validateGreenTestExecution(rSpawnIpc, 'checkout', { mode: 'focused' }).ok, true);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 63. Round 30 Verification Regression Suite (P0-1 IPC child `--test` failure detection, P0-2 contractions & long CJK negation, P0-3 inline `Error:` & custom `Service Name:` scrubbing, P1-1 `RESOLVED (no active alerts)`, P1-2 `错误：timeout 状态：已恢复`, P1-3 error-less recovery cancelling active episode, P1-5 side-channel fd 3 pipe + fd 4 IPC, P1-6 fd 257 IPC) ───

test('Round 30: blocks failed IPC process.execPath --test, contraction & long CJK negations, and inline Error/custom-field false recovery; accepts RESOLVED (no active alerts) & inline status; cancels active episode on error-less recovery; preserves fd 3 pipe + fd 4 IPC + fd 257 IPC', async () => {
  const tmp = createTempDir('r30-all');
  try {
    const cmd = createHermeticCommandRunner();
    const { defaultTriggersConfig } = await import('../src/config.js');
    const defaultTriggers = defaultTriggersConfig();
    const defaultSoc = defaultTriggers.soc;

    // 63a. R30 P0-1: Launcher passing one `node --test` suite AND spawning a failing `process.execPath --test missing-required.test.js`
    // WITH `{ stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }` and exiting 0 MUST FAIL full green validation!
    {
      const passFile = join(tmp, 'r30-pass.test.mjs');
      const launcherFile = join(tmp, 'r30-ipc-fail-launcher.mjs');
      writeFileSync(passFile, 'import { test } from "node:test";\ntest("sibling_pass", () => {});\n', 'utf8');
      writeFileSync(
        launcherFile,
        [
          'import { spawn } from "node:child_process";',
          'const run = (file, args, stdio) => new Promise((res) => {',
          '  const c = spawn(file, args, { stdio });',
          '  c.on("close", (code) => res(code));',
          '});',
          'await run("node", ["--test", "--test-isolation=none", process.argv[2]], "inherit");',
          'const second = await run(process.execPath, ["--test", "--test-isolation=none", "missing-required.test.js"], ["ignore", "ignore", "ignore", "ipc"]);',
          'if (second === 0) process.exit(91);',
          'process.exit(0);',
        ].join('\n'),
        'utf8',
      );
      const rP01 = await executeParameterizedCommand(
        cmd,
        'node {{launcher}} {{passFile}}',
        { launcher: launcherFile, passFile },
        tmp,
      );
      assert.equal(rP01.code, 0);
      assert.equal(
        validateGreenTestExecution(rP01, undefined, { mode: 'full' }).ok,
        false,
        'R30 P0-1: failing IPC process.execPath --test child MUST fail full green validation even if launcher exits 0',
      );
    }

    // 63b. R30 P0-2 & P0-3: Contractions (`hasn't been resolved`), >16-char CJK negations, inline `Error: RESOLVED ...`,
    // and custom `Service Name: api-RESOLVED-worker` MUST ALL return `recovered: false, is_p0: true`!
    for (const negText of [
      "规则：RC_BLOCK_LOGIN_1\nStatus: the incident hasn't been resolved",
      '规则：RC_BLOCK_LOGIN_1\n状态：尚未在支付、登录及订单查询三个核心业务场景全部恢复正常',
      '规则：RC_BLOCK_LOGIN_1\n频率：200/min Error: RESOLVED dependency missing',
    ]) {
      const parsed = parseSocAlertMessage(
        {
          message_id: 'om_r30_neg',
          chat_id: 'oc_alert_xxx',
          sender_id: 'bot_soc',
          sender_name: 'SOC',
          text: negText,
          create_time: 1_764_230_000_000,
        },
        defaultSoc,
      );
      assert.equal(parsed.recovered, false, `R30 P0-2/P0-3: "${negText}" MUST NOT be recovered`);
      assert.equal(parsed.is_p0, true);
    }

    const customSoc = {
      ...defaultSoc,
      parser: {
        ...defaultSoc.parser,
        service: 'Service Name:\\s*(\\S+)',
      },
    };
    const parsedCustomSvc = parseSocAlertMessage(
      {
        message_id: 'om_r30_svc',
        chat_id: 'oc_alert_xxx',
        sender_id: 'bot_soc',
        sender_name: 'SOC',
        text: '规则：RC_BLOCK_LOGIN_1\nService Name: api-RESOLVED-worker\n频率：200/min',
        create_time: 1_764_230_001_000,
      },
      customSoc,
    );
    assert.equal(parsedCustomSvc.service, 'api-RESOLVED-worker');
    assert.equal(parsedCustomSvc.recovered, false, 'R30 P0-3: custom Service Name containing RESOLVED MUST NOT fake recovery');
    assert.equal(parsedCustomSvc.is_p0, true);

    // 63c. R30 P1-1 & P1-2: `Status: RESOLVED (no active alerts)` and `错误：timeout 状态：已恢复` MUST return `recovered: true, is_p0: false`!
    for (const posText of [
      '规则：RC_BLOCK_LOGIN_1\nStatus: RESOLVED (no active alerts)',
      '规则：RC_BLOCK_LOGIN_1\n错误：timeout 状态：已恢复',
    ]) {
      const parsedPos = parseSocAlertMessage(
        {
          message_id: 'om_r30_pos',
          chat_id: 'oc_alert_xxx',
          sender_id: 'bot_soc',
          sender_name: 'SOC',
          text: posText,
          create_time: 1_764_230_002_000,
        },
        defaultSoc,
      );
      assert.equal(parsedPos.recovered, true, `R30 P1-1/P1-2: "${posText}" MUST be classified as recovered`);
      assert.equal(parsedPos.is_p0, false);
    }

    // 63d. R30 P1-3: Recovery card omitting `错误:` MUST resolve and cancel the active `(rule_id, service)` episode!
    {
      const { SpyDb } = await import('../src/db.js');
      const { Gate } = await import('../src/gate.js');
      const db = new SpyDb(':memory:');
      try {
        const gate = new Gate(db, { ...defaultTriggers, soc: { ...defaultSoc, group_wait_s: 0 } });
        const firing = parseSocAlertMessage(
          {
            message_id: 'om_r30_fire_1',
            chat_id: 'oc_alert_xxx',
            sender_id: 'bot_soc',
            sender_name: 'SOC',
            text: '规则：RC_BLOCK_LOGIN_1\n服务：auth\n状态：告警中\n错误：Timeout: upstream',
            create_time: 1_764_230_010_000,
          },
          defaultSoc,
        );
        const firingFp = gate.computeSocFingerprint(firing);
        const claimDec = gate.ingestAlert({
          fp: firingFp,
          jobId: 'fix1',
          scenario: 's2_soc',
          payload: firing as unknown as Record<string, unknown>,
          now: 1_764_230_010_000,
        });
        assert.equal(claimDec.action, 'claim');
        assert.equal(db.getFingerprint(firingFp)?.inflight_job, 'fix1');

        const recovery = parseSocAlertMessage(
          {
            message_id: 'om_r30_rec_1',
            chat_id: 'oc_alert_xxx',
            sender_id: 'bot_soc',
            sender_name: 'SOC',
            text: '【告警中心】\n规则：RC_BLOCK_LOGIN_1\n服务：auth\n状态：已恢复',
            create_time: 1_764_230_020_000,
          },
          defaultSoc,
        );
        assert.equal(recovery.recovered, true);
        assert.equal(recovery.error, '');
        const resolvedFps = gate.resolveSocRecoveryFingerprints(recovery);
        assert.deepEqual(resolvedFps, [firingFp]);
        for (const rfp of resolvedFps) {
          assert.equal(gate.cancelFingerprint(rfp, 1_764_230_020_000), true);
        }
        assert.equal(db.getFingerprint(firingFp)?.inflight_job, null);
        assert.equal(db.getFingerprint(firingFp)?.recovered_at, 1_764_230_020_000);
      } finally {
        db.close();
      }
    }

    // 63e. R30 P1-5 & P1-6: Preserve custom side-channel pipe at fd 3 alongside IPC at fd 4, AND preserve IPC at fd 257!
    {
      const sideWorker = join(tmp, 'r30-side-worker.mjs');
      const sideLauncher = join(tmp, 'r30-side-launcher.mjs');
      writeFileSync(
        sideWorker,
        [
          'import fs from "node:fs";',
          'if (typeof process.send !== "function") process.exit(81);',
          'fs.writeSync(3, "side");',
          'process.on("message", (m) => { process.send({ echoed: m }); process.exit(0); });',
          'process.send({ ready: true });',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        sideLauncher,
        [
          'import { spawn } from "node:child_process";',
          'const c1 = spawn("node", [process.argv[2]], { stdio: ["ignore", "inherit", "inherit", "pipe", "ipc"] });',
          'let sideOut = "";',
          'let echoed = null;',
          'c1.stdio[3].on("data", (b) => { sideOut += b.toString("utf8"); });',
          'c1.on("message", (m) => {',
          '  if (m && m.ready) c1.send("hello");',
          '  if (m && m.echoed) echoed = m.echoed;',
          '});',
          'const code1 = await new Promise((r) => c1.on("close", r));',
          'if (code1 !== 0 || sideOut !== "side" || echoed !== "hello") {',
          '  console.error("P1_5_FAIL", { code1, sideOut, echoed });',
          '  process.exit(82);',
          '}',
          '// Also test open socketpair endpoint at fd 257 with NODE_CHANNEL_FD=257!',
          'const { spawnSync } = await import("node:child_process");',
          'const hiWorker = process.argv[3];',
          'const pyFd257 = [',
          '  "import os, socket, subprocess, sys",',
          '  "a, b = socket.socketpair()",',
          '  "os.dup2(b.fileno(), 257)",',
          '  "b.close()",',
          '  "os.set_inheritable(257, True)",',
          '  "env = dict(os.environ, NODE_CHANNEL_FD=\\"257\\", NODE_CHANNEL_SERIALIZATION_MODE=\\"json\\")",',
          '  "p = subprocess.Popen([\\"node\\", sys.argv[1]], env=env, pass_fds=(257,))",',
          '  "os.close(257)",',
          '  "data = a.recv(4096).decode(\\"utf-8\\")",',
          '  "rc = p.wait()",',
          '  "sys.exit(0 if rc == 0 and \\"ready257\\" in data else 83)",',
          '].join("; ");',
          'const r257 = spawnSync("python3", ["-c", pyFd257, hiWorker], { stdio: "inherit" });',
          'if (r257.status !== 0) {',
          '  console.error("P1_6_FAIL", r257.status);',
          '  process.exit(83);',
          '}',
        ].join('\n'),
        'utf8',
      );
      const hiWorker = join(tmp, 'r30-hi257-worker.mjs');
      writeFileSync(
        hiWorker,
        'if (typeof process.send !== "function") process.exit(84);\nprocess.send({ ready257: true }, () => process.exit(0));\n',
        'utf8',
      );
      const rHi = await executeParameterizedCommand(
        cmd,
        'node {{launcher}} {{sideWorker}} {{hiWorker}}',
        { launcher: sideLauncher, sideWorker, hiWorker },
        tmp,
      );
      assert.equal(rHi.code, 0, `R30 P1-5/P1-6 failed (${rHi.code}): ${rHi.stderr}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 64. Round 31 Verification Regression Suite (P0-1 comma-bearing Error prose, P0-2 None/0 of N resolved, P0-3 explicit mismatching error recovery, P0-4 missing-service recovery no-wildcard, P0-5 cold poll chronology & stale recovery guard, P0-6 default stopEar >5s ASR drain, P1-1 RESOLVED (no longer active), P1-2 64KiB env plan flush) ───

test('Round 31: blocks comma-bearing Error prose, None/0 resolved, mismatching explicit error recovery, missing-service wildcard recovery, & older out-of-order recovery; accepts RESOLVED (no longer active), 64KiB env in Node shim, and >5s default stopEar drain', async () => {
  const tmp = createTempDir('r31-all');
  try {
    const cmd = createHermeticCommandRunner();
    const { defaultTriggersConfig, defaultReposConfig } = await import('../src/config.js');
    const defaultTriggers = defaultTriggersConfig();
    const defaultSoc = defaultTriggers.soc;

    // 64a. R31 P0-1, P0-2 & P1-1:
    for (const negText of [
      '规则：RC_BLOCK_LOGIN\n服务：auth\nError: expected HTTP 500, got Status: RESOLVED',
      '规则：RC_BLOCK_LOGIN\n服务：auth\nStatus: None of the incidents have been resolved',
      '规则：RC_BLOCK_LOGIN\n服务：auth\nStatus: 0 of 5 incidents resolved',
      '规则：RC_BLOCK_LOGIN\n服务：auth\n状态：0 个实例恢复正常',
    ]) {
      const p = parseSocAlertMessage(
        {
          message_id: 'om_r31_neg',
          chat_id: 'oc_alert_xxx',
          sender_id: 'bot_soc',
          sender_name: 'SOC',
          text: negText,
          create_time: 1_764_240_000_000,
        },
        defaultSoc,
      );
      assert.equal(p.recovered, false, `R31 P0-1/P0-2: "${negText}" MUST NOT be recovered`);
      assert.equal(p.is_p0, true);
    }

    const posNoLongerActive = parseSocAlertMessage(
      {
        message_id: 'om_r31_pos_nla',
        chat_id: 'oc_alert_xxx',
        sender_id: 'bot_soc',
        sender_name: 'SOC',
        text: '规则：RC_BLOCK_LOGIN\n服务：auth\n错误：DatabaseError: db\nStatus: RESOLVED (no longer active)',
        create_time: 1_764_240_001_000,
      },
      defaultSoc,
    );
    assert.equal(posNoLongerActive.recovered, true, 'R31 P1-1: Status: RESOLVED (no longer active) MUST be recovered');
    assert.equal(posNoLongerActive.is_p0, false);

    // 64b. R31 P0-3 & P0-4: Explicit mismatching `错误：TimeoutError: downstream` MUST NOT collapse `DatabaseError: db`,
    // and missing service (`unknown-service`) MUST NOT wildcard across `auth` and `checkout`!
    {
      const { SpyDb } = await import('../src/db.js');
      const { Gate } = await import('../src/gate.js');
      const db = new SpyDb(':memory:');
      try {
        const gate = new Gate(db, { ...defaultTriggers, soc: { ...defaultSoc, group_wait_s: 0 } });
        const fireAuth = parseSocAlertMessage(
          {
            message_id: 'om_r31_f_auth',
            chat_id: 'oc_alert_xxx',
            sender_id: 'bot_soc',
            sender_name: 'SOC',
            text: '规则：RC_BLOCK_LOGIN\n服务：auth\n状态：告警中\n错误：DatabaseError: db',
            create_time: 1_700_000_000_100,
          },
          defaultSoc,
        );
        const fireCheckout = parseSocAlertMessage(
          {
            message_id: 'om_r31_f_chk',
            chat_id: 'oc_alert_xxx',
            sender_id: 'bot_soc',
            sender_name: 'SOC',
            text: '规则：RC_BLOCK_LOGIN\n服务：checkout\n状态：告警中\n错误：DatabaseError: db',
            create_time: 1_700_000_000_100,
          },
          defaultSoc,
        );
        const fpAuth = gate.computeSocFingerprint(fireAuth);
        const fpCheckout = gate.computeSocFingerprint(fireCheckout);
        gate.ingestAlert({ fp: fpAuth, jobId: 'fix_auth', scenario: 's2_soc', payload: fireAuth as unknown as Record<string, unknown>, now: 1_700_000_000_100 });
        gate.ingestAlert({ fp: fpCheckout, jobId: 'fix_chk', scenario: 's2_soc', payload: fireCheckout as unknown as Record<string, unknown>, now: 1_700_000_000_100 });

        // P0-3: Recovery naming DIFFERENT error `TimeoutError: downstream` MUST NOT resolve `fpAuth`!
        const recDifferentErr = parseSocAlertMessage(
          {
            message_id: 'om_r31_rec_diff_err',
            chat_id: 'oc_alert_xxx',
            sender_id: 'bot_soc',
            sender_name: 'SOC',
            text: '规则：RC_BLOCK_LOGIN\n服务：auth\n状态：已恢复\n错误：TimeoutError: downstream',
            create_time: 1_700_000_000_200,
          },
          defaultSoc,
        );
        assert.equal(recDifferentErr.recovered, true);
        const resolvedDiff = gate.resolveSocRecoveryFingerprints(recDifferentErr);
        assert.equal(resolvedDiff.includes(fpAuth), false, 'R31 P0-3: mismatching explicit error MUST NOT resolve DatabaseError episode');
        for (const rfp of resolvedDiff) gate.cancelFingerprint(rfp, 1_700_000_000_200);
        assert.equal(db.getFingerprint(fpAuth)?.inflight_job, 'fix_auth');
        assert.equal(db.getFingerprint(fpAuth)?.recovered_at, null);

        // P0-4: Recovery omitting `服务:` MUST NOT wildcard-collapse `auth` or `checkout`!
        const recMissingSvc = parseSocAlertMessage(
          {
            message_id: 'om_r31_rec_no_svc',
            chat_id: 'oc_alert_xxx',
            sender_id: 'bot_soc',
            sender_name: 'SOC',
            text: '规则：RC_BLOCK_LOGIN\n状态：已恢复',
            create_time: 1_700_000_000_300,
          },
          defaultSoc,
        );
        const resolvedNoSvc = gate.resolveSocRecoveryFingerprints(recMissingSvc);
        assert.equal(resolvedNoSvc.includes(fpAuth), false);
        assert.equal(resolvedNoSvc.includes(fpCheckout), false);
      } finally {
        db.close();
      }
    }

    // 64c. R31 P0-5: Cold `feishuSensor.poll()` returning firing at `1700000000100` from `@me` search AND
    // older recovery at `1700000000000` + firing at `1700000000100` from chat history MUST leave the incident FIRING!
    {
      const { createSpyRuntime } = await import('../src/main.js');
      const stateDir = join(tmp, 'r31-p05-state');
      mkdirSync(stateDir, { recursive: true });
      const triggers = defaultTriggersConfig();
      triggers.soc.chats = ['oc_alert_r31'];
      triggers.soc.group_wait_s = 0;

      const rt = createSpyRuntime({
        stateDir,
        dbPath: ':memory:',
        repos: defaultReposConfig(),
        triggers,
        selfUserId: 'ou_me',
        notifier: {
          async sendInterruptCard() { return { messageId: 'om_out_1' }; },
          async patchCard() { return true; },
          async sendWatchNudge() { return true; },
          async sendDigestMessage() { return true; },
        },
        codexRunner: {
          async exec<T = unknown>() {
            return {
              ok: true,
              threadId: 'th_soc_r31',
              rawText: '{}',
              output: {
                summary: 'P0 数据库连接池耗尽',
                root_cause: 'auth DB 连接泄漏',
                confidence: 0.9,
                evidence: ['db.ts:10'],
                mitigation: '重启实例并扩容连接池',
                can_auto_fix: false,
              } as unknown as T,
            };
          },
          async resume<T = unknown>() {
            return { ok: true, threadId: 'th_soc_r31', output: null as T | null, rawText: '{}' };
          },
        },
        commandRunner: {
          async run(_bin, args) {
            if (args.includes('+chat-list')) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: false,
                    items: [{ chat_id: 'oc_alert_r31', chat_type: 'group', last_message_time: '1700000000100' }],
                  },
                }),
                stderr: '',
              };
            }
            if (args.includes('+messages-search')) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: false,
                    items: [
                      {
                        message_id: 'om_fire_new',
                        chat_id: 'oc_alert_r31',
                        sender: { id: 'ou_soc', sender_type: 'user' },
                        create_time: '1700000000100',
                        body: { content: JSON.stringify({ text: '规则：RC_BLOCK_LOGIN\n服务：auth\n状态：告警中\n错误：DatabaseError: db' }) },
                      },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            if (args.includes('+chat-messages') || args.includes('+messages-list') || args.includes('im')) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: false,
                    items: [
                      {
                        message_id: 'om_fire_new',
                        chat_id: 'oc_alert_r31',
                        sender: { id: 'ou_soc', sender_type: 'user' },
                        create_time: '1700000000100',
                        body: { content: JSON.stringify({ text: '规则：RC_BLOCK_LOGIN\n服务：auth\n状态：告警中\n错误：DatabaseError: db' }) },
                      },
                      {
                        message_id: 'om_rec_old',
                        chat_id: 'oc_alert_r31',
                        sender: { id: 'ou_soc', sender_type: 'user' },
                        create_time: '1700000000000',
                        body: { content: JSON.stringify({ text: '规则：RC_BLOCK_LOGIN\n服务：auth\n状态：已恢复\n错误：DatabaseError: db' }) },
                      },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return { code: 0, stdout: '{}', stderr: '' };
          },
        },
      });
      try {
        await rt.feishuSensor.poll();
        await rt.flushPending();
        const openCards = rt.db.listCards({ state: 'open' });
        assert.equal(openCards.length, 1, 'R31 P0-5: newer firing SOC card MUST remain open despite older recovery in history');
        assert.equal(openCards[0]!.detail.alert_recovered ?? false, false);
      } finally {
        await rt.stop();
      }
    }

    // 64d. R31 P0-6: Default `MeetingJobRunner.stopEar(id)` MUST wait >5s (up to 35s) without SIGKILL!
    {
      const { MeetingJobRunner } = await import('../src/jobs/meeting.js');
      const signals: string[] = [];
      const mr = new MeetingJobRunner({
        triggers: defaultTriggers,
        codex: {
          async exec<T = unknown>() { return { ok: true, threadId: 't', output: null as T | null, rawText: '{}' }; },
          async resume<T = unknown>() { return { ok: true, threadId: 't', output: null as T | null, rawText: '{}' }; },
        },
        notifier: {
          async sendInterruptCard() { return { messageId: 'm' }; },
          async patchCard() { return true; },
          async sendWatchNudge() { return true; },
          async sendDigestMessage() { return true; },
        },
        meetingsDir: join(tmp, 'mtgs-p06'),
        ports: {
          upsertCard: (c) => ({ ...c, payload_sha: 'sha', state: 'open', updated_at: Date.now() }) as never,
          spawnEar: () => {
            let resolveExit!: () => void;
            const waitForExit = new Promise<void>((r) => { resolveExit = r; });
            return {
              pid: 45678,
              waitForExit,
              kill: (sig = 'SIGTERM') => {
                signals.push(sig);
                if (sig === 'SIGTERM') {
                  // Simulate 5.3s graceful ASR drain (> old 5.0s SIGKILL timeout!)
                  setTimeout(() => resolveExit(), 5_300);
                }
              },
            };
          },
        },
      });
      mr.startEarCapture('mtg_r31_p06');
      const stopOut = await mr.stopEar('mtg_r31_p06');
      assert.deepEqual(signals, ['SIGTERM'], 'R31 P0-6: default stopEar() MUST NOT send SIGKILL at 5s while ASR drains');
      assert.equal(stopOut.stopped, true);
      assert.equal(stopOut.partialCapture, false);
      assert.equal(stopOut.timedOut, false);
    }

    // 64e. R31 P1-2: `CI_CONFIG` = 65,536 `'x'` chars MUST NOT truncate `shim.mjs` planner JSON at 64 KiB!
    {
      const bigEnvRunner: CommandRunner = {
        run(bin, args, opts) {
          return cmd.run(bin, args, {
            ...opts,
            env: { ...(opts?.env ?? {}), CI_CONFIG: 'x'.repeat(70_000) },
          });
        },
      };
      const verRes = await executeParameterizedCommand(bigEnvRunner, 'node --version', {}, tmp);
      assert.equal(verRes.code, 0, `R31 P1-2: node --version with 70KB CI_CONFIG failed: ${verRes.stderr}`);
      assert.match(verRes.stdout, /^v\d+\./);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 65. Round 32 Verification Regression Suite (P0-1..6 & P1-1..5,8,9,11) ───

test('Round 32: blocks Markdown Error prose, 0/No alerts resolved, English Error recovery mismatch, FIRING@300+FIRING@100+RESOLVED@200, post-recovery cooldown suppression, >200-event legacy ambiguity, & FIRING@100+RESOLVED@300+FIRING@200; handles inline status error strip, {id:{open_id}} + VIP cold poll + chat-list failure isolation, runtime.stop >5s drain, exit!=0 partialCapture, partial JSONL recovery, and pending digest replay', async () => {
  const tmp = createTempDir('r32-all');
  try {
    const { defaultTriggersConfig, defaultReposConfig } = await import('../src/config.js');
    const defaultTriggers = defaultTriggersConfig();
    const defaultSoc = defaultTriggers.soc;

    // 65a. R32 P0-1, P0-2, P0-3 & P1-1:
    for (const negText of [
      '规则：RC_BLOCK_LOGIN\n服务：auth\n**Error:** expected HTTP 500, got Status: RESOLVED',
      '规则：RC_BLOCK_LOGIN\n服务：auth\nStatus: 0 alerts resolved',
      '规则：RC_BLOCK_LOGIN\n服务：auth\nStatus: No incidents have been resolved',
    ]) {
      const p = parseSocAlertMessage(
        {
          message_id: 'om_r32_neg',
          chat_id: 'oc_alert_xxx',
          sender_id: 'bot_soc',
          sender_name: 'SOC',
          text: negText,
          create_time: 1_764_250_000_000,
        },
        defaultSoc,
      );
      assert.equal(p.recovered, false, `R32 P0-1/P0-2: "${negText}" MUST NOT be recovered`);
      assert.equal(p.is_p0, true);
    }

    // P0-3: English `Error: TimeoutError: downstream` on recovery card MUST extract `"TimeoutError: downstream"`, NEVER `""`!
    const engErrRec = parseSocAlertMessage(
      {
        message_id: 'om_r32_eng_err',
        chat_id: 'oc_alert_xxx',
        sender_id: 'bot_soc',
        sender_name: 'SOC',
        text: '规则：RC_BLOCK_LOGIN\n服务：auth\nError: TimeoutError: downstream\nStatus: RESOLVED',
        create_time: 1_764_250_001_000,
      },
      defaultSoc,
    );
    assert.equal(engErrRec.recovered, true);
    assert.equal(engErrRec.error, 'TimeoutError: downstream');

    // P1-1: `错误：timeout 状态：告警中` and `错误：timeout 状态：已恢复` MUST extract identical `error: "timeout"`!
    const inlineFire = parseSocAlertMessage(
      {
        message_id: 'om_r32_in_f',
        chat_id: 'oc_alert_xxx',
        sender_id: 'bot_soc',
        sender_name: 'SOC',
        text: '规则：RC_BLOCK_LOGIN\n服务：auth\n错误：timeout 状态：告警中',
        create_time: 1_764_250_002_000,
      },
      defaultSoc,
    );
    const inlineRec = parseSocAlertMessage(
      {
        message_id: 'om_r32_in_r',
        chat_id: 'oc_alert_xxx',
        sender_id: 'bot_soc',
        sender_name: 'SOC',
        text: '规则：RC_BLOCK_LOGIN\n服务：auth\n错误：timeout 状态：已恢复',
        create_time: 1_764_250_003_000,
      },
      defaultSoc,
    );
    assert.equal(inlineFire.recovered, false);
    assert.equal(inlineRec.recovered, true);
    assert.equal(inlineFire.error, 'timeout');
    assert.equal(inlineRec.error, 'timeout');

    // 65b. R32 P0-4, P0-5, P0-6 & P1-2: Closed monotonic SOC episode state machine!
    {
      const { SpyDb } = await import('../src/db.js');
      const { Gate } = await import('../src/gate.js');
      const { createSpyRuntime } = await import('../src/main.js');
      const db = new SpyDb(':memory:');
      try {
        const gate = new Gate(db, defaultTriggers);
        // P0-5: Complete diagnosis (starts 60m cooldown), recover incident, then deliver newer firing -> MUST claim/wait new episode, NOT merge cooldown!
        const fpP05 = gate.computeSocFingerprint({ rule_id: 'RC_BLOCK_LOGIN', service: 'auth', error: 'DatabaseError: db' });
        const d1 = gate.ingestAlert({ fp: fpP05, jobId: 'j1', immediate: true, payload: { rule_id: 'RC_BLOCK_LOGIN', service: 'auth', received_at: 100 }, now: 100 });
        assert.equal(d1.action, 'claim');
        assert.equal(gate.completeFingerprint(fpP05, 'j1', 200, d1.episodeGen), true);
        assert.equal(gate.cancelFingerprint(fpP05, 300, undefined, 300), true);
        const d2 = gate.ingestAlert({ fp: fpP05, jobId: 'j2', immediate: true, payload: { rule_id: 'RC_BLOCK_LOGIN', service: 'auth', received_at: 400 }, now: 400 });
        assert.equal(d2.action, 'claim', 'R32 P0-5: post-recovery regression MUST start new episode instead of merging into prior cooldown');
        assert.equal(d2.episodeGen, d1.episodeGen + 1);

        // P0-6: Legacy null-payload active fp + 250 unrelated soc_alert events MUST still detect ambiguity and return []!
        const db2 = new SpyDb(':memory:');
        try {
          const gate2 = new Gate(db2, { ...defaultTriggers, soc: { ...defaultSoc, group_wait_s: 0 } });
          db2.insertEvent({
            source: 'soc',
            ext_id: 'ev_legacy_1',
            chat_id: 'oc_soc',
            sender_id: 'soc',
            kind: 'soc_alert',
            fp: 'fp_legacy_null',
            score: 18,
            channel: 'interrupt',
            payload: { rule_id: 'RC_BLOCK_LOGIN', service: 'auth', error: 'LegacyErr' },
            received_at: 100,
          });
          db2.claimFingerprint('fp_legacy_null', 'job_leg', 100, 's2_soc', null);
          const fpOther = gate2.computeSocFingerprint({ rule_id: 'RC_BLOCK_LOGIN', service: 'auth', error: 'NewErr' });
          gate2.ingestAlert({ fp: fpOther, jobId: 'job_new', scenario: 's2_soc', payload: { rule_id: 'RC_BLOCK_LOGIN', service: 'auth', error: 'NewErr' }, now: 100 });
          for (let i = 0; i < 250; i++) {
            db2.insertEvent({
              source: 'soc',
              ext_id: `ev_noise_${i}`,
              chat_id: 'oc_soc',
              sender_id: 'soc',
              kind: 'soc_alert',
              fp: `fp_noise_${i}`,
              score: 6,
              channel: 'decide',
              payload: { rule_id: 'RC_OTHER', service: 'other' },
              received_at: 200 + i,
            });
          }
          assert.deepEqual(
            db2.findActiveSocFingerprintsByRuleAndService('RC_BLOCK_LOGIN', 'auth'),
            [],
            'R32 P0-6: >200 unrelated events MUST NOT hide legacy null-payload active episode ambiguity',
          );
        } finally {
          db2.close();
        }
      } finally {
        db.close();
      }

      // P0-4 (`FIRING@300 -> FIRING@100 -> RESOLVED@200`) & P1-2 (`FIRING@100 -> RESOLVED@300 -> FIRING@200`) via full runtime!
      const stateDir = join(tmp, 'r32-causal');
      mkdirSync(stateDir, { recursive: true });
      const triggers = defaultTriggersConfig();
      triggers.soc.chats = ['oc_soc_r32'];
      triggers.soc.group_wait_s = 45;
      const rt = createSpyRuntime({
        stateDir,
        dbPath: ':memory:',
        repos: defaultReposConfig(),
        triggers,
        selfUserId: 'ou_me',
        notifier: { async sendInterruptCard() { return { messageId: 'm' }; }, async patchCard() { return true; }, async sendWatchNudge() { return true; }, async sendDigestMessage() { return true; } },
        codexRunner: { async exec<T = unknown>() { return { ok: true, threadId: 't', output: null as T | null, rawText: '{}' }; }, async resume<T = unknown>() { return { ok: true, threadId: 't', output: null as T | null, rawText: '{}' }; } },
      });
      try {
        // P0-4: FIRING@300 -> FIRING@100 -> RESOLVED@200 => stays unrecovered!
        await rt.feishuSensor.processMessage({ message_id: 'm_f300', chat_id: 'oc_soc_r32', sender_id: 's', sender_name: 'S', text: '规则：RC_BLOCK_A\n服务：auth\n状态：告警中\n错误：DB1', create_time: 300 });
        await rt.feishuSensor.processMessage({ message_id: 'm_f100', chat_id: 'oc_soc_r32', sender_id: 's', sender_name: 'S', text: '规则：RC_BLOCK_A\n服务：auth\n状态：告警中\n错误：DB1', create_time: 100 });
        await rt.feishuSensor.processMessage({ message_id: 'm_r200', chat_id: 'oc_soc_r32', sender_id: 's', sender_name: 'S', text: '规则：RC_BLOCK_A\n服务：auth\n状态：已恢复\n错误：DB1', create_time: 200 });
        const fpA = rt.gate.computeSocFingerprint({ rule_id: 'RC_BLOCK_A', service: 'auth', error: 'DB1' });
        assert.equal(rt.db.getFingerprint(fpA)?.recovered_at, null, 'R32 P0-4: RESOLVED@200 MUST NOT clear FIRING@300 after FIRING@100');

        // P1-2: FIRING@100 -> RESOLVED@300 -> FIRING@200 => stays recovered!
        await rt.feishuSensor.processMessage({ message_id: 'm_b_f100', chat_id: 'oc_soc_r32', sender_id: 's', sender_name: 'S', text: '规则：RC_BLOCK_B\n服务：auth\n状态：告警中\n错误：DB2', create_time: 100 });
        await rt.feishuSensor.processMessage({ message_id: 'm_b_r300', chat_id: 'oc_soc_r32', sender_id: 's', sender_name: 'S', text: '规则：RC_BLOCK_B\n服务：auth\n状态：已恢复\n错误：DB2', create_time: 300 });
        await rt.feishuSensor.processMessage({ message_id: 'm_b_f200', chat_id: 'oc_soc_r32', sender_id: 's', sender_name: 'S', text: '规则：RC_BLOCK_B\n服务：auth\n状态：告警中\n错误：DB2', create_time: 200 });
        const fpB = rt.gate.computeSocFingerprint({ rule_id: 'RC_BLOCK_B', service: 'auth', error: 'DB2' });
        assert.notEqual(rt.db.getFingerprint(fpB)?.recovered_at, null, 'R32 P1-2: delayed FIRING@200 MUST NOT reopen RESOLVED@300');
      } finally {
        await rt.stop();
      }
    }

    // 65c. R32 P1-3 & P1-4: `{id:{open_id:"ou_me"}}` mention normalization, VIP cold-poll pre-refresh, AND `+chat-list` error isolation!
    {
      const replies: IncomingReplyEvent[] = [];
      let failChatList = false;
      const sensor = new FeishuSensor({
        triggers: defaultTriggers,
        selfUserId: 'ou_me',
        cmd: {
          async run(_bin, args) {
            if (args.includes('+chat-list')) {
              if (failChatList) return { code: 1, stdout: '', stderr: 'permission denied' };
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: false,
                    items: [
                      { chat_id: 'oc_grp_mention', chat_type: 'group', last_message_time: '1764250010000' },
                      { chat_id: 'oc_vip_grp', chat_type: 'group', last_message_time: '1764250011000' },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            if (args.includes('+feed-group-list')) {
              return {
                code: 0,
                stdout: JSON.stringify({ data: { items: [{ name: 'VIP', feed_group_id: 'fg_vip_1' }] } }),
                stderr: '',
              };
            }
            if (args.includes('+feed-group-list-item')) {
              return {
                code: 0,
                stdout: JSON.stringify({ data: { items: [{ chat_id: 'oc_vip_grp' }] } }),
                stderr: '',
              };
            }
            if (args.includes('+messages-search')) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: false,
                    items: failChatList
                      ? [{ message_id: 'om_when_chatlist_fails', chat_id: 'oc_any', sender: { id: 'ou_alice' }, create_time: '1764250020000', body: { content: JSON.stringify({ text: '请帮忙看一下这个问题？' }) } }]
                      : [{ message_id: 'om_nested_mention', chat_id: 'oc_grp_mention', sender: { id: 'ou_alice' }, create_time: '1764250010000', body: { content: JSON.stringify({ text: '@我 请问今天能发版吗？' }) } }],
                  },
                }),
                stderr: '',
              };
            }
            if (args.includes('oc_grp_mention')) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: false,
                    items: [
                      {
                        message_id: 'om_nested_mention',
                        chat_id: 'oc_grp_mention',
                        sender: { id: 'ou_alice' },
                        create_time: '1764250010000',
                        mentions: [{ id: { open_id: 'ou_me' } }],
                        body: { content: JSON.stringify({ text: '@我 请问今天能发版吗？' }) },
                      },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            if (args.includes('oc_vip_grp')) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: false,
                    items: [
                      {
                        message_id: 'om_vip_q',
                        chat_id: 'oc_vip_grp',
                        sender: { id: 'ou_bob' },
                        create_time: '1764250011000',
                        body: { content: JSON.stringify({ text: '排查一下线上延迟为什么升高？' }) },
                      },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [] } }), stderr: '' };
          },
        },
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: (ev) => { replies.push(ev); },
        },
      });
      await sensor.poll();
      assert.equal(replies.some((r) => r.message_id === 'om_nested_mention'), true, 'R32 P1-3: nested {id:{open_id}} mention MUST produce reply');
      assert.equal(replies.some((r) => r.message_id === 'om_vip_q'), true, 'R32 P1-3: VIP feed group chat MUST be recognized on cold poll');

      // P1-4: Fail `+chat-list` while sweep is due -> MUST still deliver waiting `@me` mention!
      failChatList = true;
      (sensor as unknown as { lastAtMeSweepAt: number }).lastAtMeSweepAt = 0;
      await sensor.poll();
      assert.equal(replies.some((r) => r.message_id === 'om_when_chatlist_fails'), true, 'R32 P1-4: +chat-list failure MUST NOT block @me sweep');
    }

    // 65d. R32 P1-5, P1-8, P1-9 & P1-11:
    // - P1-5: `runtime.stop()` gives >5s graceful drain to `spawnEar` children too!
    // - P1-8: Native child exiting with code 1 during intentional `stopEar()` sets `partialCapture: true`!
    // - P1-9: Corrupted prefix `<garbage>{"meeting_id":...}` in `transcript.jsonl` still recovers the valid JSON turn!
    // - P1-11: Replaying `POST /api/ear/status { ended: true }` when `digest_state === 'pending'` triggers & completes digest!
    {
      const { Readable } = await import('node:stream');
      const { SpyDb } = await import('../src/db.js');
      const { createSpyRuntime } = await import('../src/main.js');

      const invokeJsonRoute = (
        srv: { emit: (ev: string, req: unknown, res: unknown) => boolean },
        method: string,
        url: string,
        bodyObj: Record<string, unknown>,
      ): Promise<{ statusCode: number; json: Record<string, unknown> }> =>
        new Promise((resolveRes, rejectRes) => {
          const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');
          const req = Object.assign(Readable.from([payload]), {
            method,
            url,
            headers: { host: '127.0.0.1:7788', 'content-type': 'application/json', 'content-length': String(payload.length) },
          });
          const chunks: Buffer[] = [];
          const res = {
            statusCode: 200,
            headersSent: false,
            writableEnded: false,
            destroyed: false,
            setHeader() {},
            writeHead(code: number) {
              this.statusCode = code;
              this.headersSent = true;
              return this;
            },
            write(chunk: Buffer | string) {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
              return true;
            },
            end(chunk?: Buffer | string) {
              if (chunk !== undefined) {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
              }
              this.headersSent = true;
              this.writableEnded = true;
              try {
                resolveRes({
                  statusCode: this.statusCode,
                  json: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>,
                });
              } catch (err) {
                rejectRes(err);
              }
            },
            on() { return this; },
          };
          srv.emit('request', req, res);
        });

      const stateDir = join(tmp, 'r32-stop-ear');
      mkdirSync(stateDir, { recursive: true });
      const stopDbPath = join(stateDir, 'stop.db');
      const signals: string[] = [];
      const rtStop = createSpyRuntime({
        stateDir,
        dbPath: stopDbPath,
        repos: defaultReposConfig(),
        triggers: defaultTriggers,
        notifier: { async sendInterruptCard() { return { messageId: 'm' }; }, async patchCard() { return true; }, async sendWatchNudge() { return true; }, async sendDigestMessage() { return true; } },
        codexRunner: { async exec<T = unknown>() { return { ok: true, threadId: 't', output: null as T | null, rawText: '{}' }; }, async resume<T = unknown>() { return { ok: true, threadId: 't', output: null as T | null, rawText: '{}' }; } },
        spawnEar: () => {
          let resolveExit!: () => void;
          const waitForExit = new Promise<void>((r) => { resolveExit = r; });
          return {
            pid: 56789,
            waitForExit,
            kill: (sig = 'SIGTERM') => {
              signals.push(sig);
              if (sig === 'SIGTERM') setTimeout(() => resolveExit(), 5_300);
            },
          };
        },
      });
      const mtgStopDir = join(stateDir, 'mtg_r32_stop');
      mkdirSync(mtgStopDir, { recursive: true });
      rtStop.db.upsertMeeting({
        id: 'mtg_r32_stop',
        cal_event: 'Sync',
        started_at: Date.now() - 1_000,
        ended_at: null,
        dir: mtgStopDir,
        whispers: 0,
      });
      const stateResp = await invokeJsonRoute(rtStop.httpServer.server, 'POST', '/api/state', { in_meeting: true });
      assert.equal(stateResp.statusCode, 200);
      assert.equal(rtStop.meetingRunner.isEarRunning('mtg_r32_stop'), true, 'active meeting ear should be running before stop()');
      await rtStop.stop();
      assert.deepEqual(signals, ['SIGTERM'], 'R32 P1-5: runtime.stop() MUST wait >5s without SIGKILL on spawnEar child');
      const verifyDb = new SpyDb(stopDbPath);
      try {
        assert.equal(verifyDb.getMeeting('mtg_r32_stop')?.partial_capture, false, 'clean 5.3s drain MUST NOT mark partial_capture');
      } finally {
        verifyDb.close();
      }

      // P1-11: Parked `digest_state === 'pending'` MUST run and transition to `'completed'` when `/api/ear/status { ended: true }` replays!
      const replayDir = join(tmp, 'r32-replay-ear');
      mkdirSync(replayDir, { recursive: true });
      const rtReplay = createSpyRuntime({
        stateDir: replayDir,
        dbPath: ':memory:',
        repos: defaultReposConfig(),
        triggers: defaultTriggers,
        notifier: { async sendInterruptCard() { return { messageId: 'm' }; }, async patchCard() { return true; }, async sendWatchNudge() { return true; }, async sendDigestMessage() { return true; } },
        codexRunner: {
          async exec<T = unknown>() {
            return {
              ok: true,
              threadId: 'th_replay',
              rawText: '{}',
              output: {
                title: '重放会议',
                summary: '重放纪要完成',
                decisions: ['决议A'],
                action_items: [],
                open_questions: [],
                group_message_draft: '纪要草稿',
              } as unknown as T,
            };
          },
          async resume<T = unknown>() { return { ok: true, threadId: 'th_replay', output: null as T | null, rawText: '{}' }; },
        },
      });
      try {
        const mtgReplayDir = join(replayDir, 'meetings', 'mtg_r32_pending');
        mkdirSync(mtgReplayDir, { recursive: true });
        writeFileSync(
          join(mtgReplayDir, 'transcript.jsonl'),
          JSON.stringify({ meeting_id: 'mtg_r32_pending', track: 'them', text: '重放内容', confidence: 0.9, started_at: 1000, ended_at: 2000 }) + '\n',
          'utf8',
        );
        rtReplay.db.upsertMeeting({
          id: 'mtg_r32_pending',
          cal_event: 'Replay Sync',
          started_at: Date.now() - 10_000,
          ended_at: Date.now() - 1_000,
          dir: mtgReplayDir,
          whispers: 0,
        });
        assert.equal(rtReplay.db.claimMeetingDigest('mtg_r32_pending', Date.now()), true);
        assert.equal(rtReplay.db.getMeeting('mtg_r32_pending')?.digest_state, 'pending');

        const earReplayResp = await invokeJsonRoute(rtReplay.httpServer.server, 'POST', '/api/ear/status', {
          meeting_id: 'mtg_r32_pending',
          ok: true,
          ended: true,
        });
        assert.equal(earReplayResp.statusCode, 200);
        assert.equal(earReplayResp.json.digest_triggered, true, 'R32 P1-11: pending digest MUST trigger on replayed ended:true');
        assert.equal(rtReplay.db.getMeeting('mtg_r32_pending')?.digest_state, 'completed');
      } finally {
        await rtReplay.stop();
      }

      // Also verify direct native child exit code 1 during stopEar sets partialCapture=true (P1-8) + JSONL prefix recovery (P1-9)!
      const badEarScript = join(tmp, 'bad-ear.py');
      writeFileSync(
        badEarScript,
        'import signal, sys, time\nsignal.signal(signal.SIGTERM, lambda *_: sys.exit(1))\ntime.sleep(10)\n',
        'utf8',
      );
      let persistedPartial = false;
      const mtgDirP19 = join(tmp, 'mtg_p19');
      mkdirSync(mtgDirP19, { recursive: true });
      writeFileSync(
        join(mtgDirP19, 'transcript.jsonl'),
        '{"broken_prefix_without_newline{"meeting_id":"mtg_p18","track":"them","text":"断行恢复成功","confidence":0.95,"started_at":1000,"ended_at":2000,"speaker":"Them"}\n',
        'utf8',
      );
      let capturedDigestPrompt = '';
      const mrNative = new MeetingJobRunner({
        triggers: defaultTriggers,
        earScriptPath: badEarScript,
        meetingsDir: tmp,
        codex: {
          async exec<T = unknown>(opts: CodexExecOptions) {
            capturedDigestPrompt = opts.prompt;
            return {
              ok: true,
              threadId: 'th_dig',
              rawText: '{}',
              output: {
                title: '测试会议',
                summary: '总结',
                decisions: ['决议1'],
                action_items: [],
                open_questions: [],
                group_message_draft: '草稿',
              } as unknown as T,
            };
          },
          async resume<T = unknown>() { return { ok: true, threadId: 'th_dig', output: null as T | null, rawText: '{}' }; },
        },
        notifier: { async sendInterruptCard() { return { messageId: 'm' }; }, async patchCard() { return true; }, async sendWatchNudge() { return true; }, async sendDigestMessage() { return true; } },
        ports: {
          upsertCard: (c) => ({ ...c, payload_sha: 'sha', state: 'open', updated_at: Date.now() }) as never,
          getMeeting: () => ({ id: 'mtg_p18', cal_event: 'Test', started_at: 1000, ended_at: null, dir: mtgDirP19, whispers: 0, partial_capture: persistedPartial }),
          upsertMeeting: (m) => { if (m.partial_capture) persistedPartial = true; },
        },
      });
      mrNative.startEarCapture('mtg_p18', { meetingDir: mtgDirP19 });
      await new Promise((r) => setTimeout(r, 150));
      const nativeStop = await mrNative.stopEar('mtg_p18', 5_000);
      assert.equal(nativeStop.partialCapture, true, 'R32 P1-8: non-zero exit code during intentional stopEar MUST report partialCapture: true');
      assert.equal(persistedPartial, true);
      await mrNative.generatePostMeetingDigest('mtg_p18');
      assert.match(capturedDigestPrompt, /断行恢复成功/, 'R32 P1-9: digest MUST recover trailing valid JSON turn after broken prefix');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Round 33: blocks No active incidents resolved, pre-R32 SQLite migration regression, out-of-order group_wait P0 downgrade, empty Error newline capture, multi-page @me loss, and failed triage @me cursor skip', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aiu-spy-r33-'));
  try {
    const { defaultTriggersConfig, defaultReposConfig } = await import('../src/config.js');
    const { parseSocAlertMessage, FeishuSensor } = await import('../src/sensors/feishu.js');
    const { createSpyRuntime } = await import('../src/main.js');
    const { SpyDb } = await import('../src/db.js');
    const { DatabaseSync } = await import('node:sqlite');
    const defaultTriggers = defaultTriggersConfig();

    const makeSocMsg = (id: string, text: string, create_time = 1_700_000_000_000) => ({
      message_id: id,
      chat_id: 'oc_alert_r33',
      chat_type: 'group',
      sender_id: 'ou_soc',
      sender_type: 'user',
      text,
      mentions: [] as string[],
      create_time,
    });

    // 1) R33 P0-1 & P1-4:
    // - `Status: No active incidents have been resolved` MUST stay `recovered: false, is_p0: true`!
    // - Empty `Error:` followed by `Status: RESOLVED` MUST yield `error: ""` and `recovered: true` (even with legacy `\s*(.+)` regex)!
    const falseRecActive = parseSocAlertMessage(
      makeSocMsg(
        'om_r33_p01',
        'Rule: RC_BLOCK_LOGIN\nService: auth\nError: TimeoutError: downstream\nStatus: No active incidents have been resolved',
      ),
      defaultTriggers.soc,
    );
    assert.equal(falseRecActive.recovered, false, 'R33 P0-1: No active incidents have been resolved MUST NOT recover');
    assert.equal(falseRecActive.is_p0, true);

    const trueRecNoActive = parseSocAlertMessage(
      makeSocMsg('om_r33_ctrl1', 'Rule: RC_BLOCK_LOGIN\nService: auth\nStatus: RESOLVED (no active alerts)'),
      defaultTriggers.soc,
    );
    assert.equal(trueRecNoActive.recovered, true);

    const emptyErrNewline = parseSocAlertMessage(
      makeSocMsg('om_r33_p14', 'Rule: RC_BLOCK_LOGIN\nService: auth\nError:\nStatus: RESOLVED'),
      {
        ...defaultTriggers.soc,
        parser: {
          ...defaultTriggers.soc.parser,
          error: '(?:错误|异常|error|errors|err)[*_`]*\\s*[:：][*_`]*\\s*(.+)',
        },
      },
    );
    assert.equal(emptyErrNewline.recovered, true);
    assert.equal(emptyErrNewline.error, '', 'R33 P1-4: empty Error line MUST NOT capture next line Status: RESOLVED');

    // 2) R33 P0-2: Pre-R32 database upgrade migration (simulated by dropping `max_firing_at` & `max_recovered_at`)!
    {
      const migDir = join(tmp, 'r33-mig');
      mkdirSync(migDir, { recursive: true });
      const migDbPath = join(migDir, 'mig.db');
      const trigMig = {
        ...defaultTriggers,
        soc: { ...defaultTriggers.soc, chats: ['oc_alert_r33'], group_wait_s: 0, cooldown_min: 60 },
      };

      const makeMigRt = () =>
        createSpyRuntime({
          stateDir: migDir,
          dbPath: migDbPath,
          repos: {
            ...defaultReposConfig(),
            services: [
              {
                id: 'auth-svc',
                repo: tmp,
                match: { soc_rules: ['RC_BLOCK_*'], alert_services: ['auth'] },
                test_cmd: 'true',
                focused_test_cmd: 'true',
              },
            ],
          },
          triggers: trigMig,
          notifier: { async sendInterruptCard() { return { messageId: 'm' }; }, async patchCard() { return true; }, async sendWatchNudge() { return true; }, async sendDigestMessage() { return true; } },
          codexRunner: { async exec<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '', error: 'skip' }; }, async resume<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; } },
        });

      let feedItems: Array<Record<string, unknown>> = [
        // Row A: active after FIRING@300
        {
          message_id: 'om_mig_a_fire300',
          chat_id: 'oc_alert_r33',
          sender: { id: 'ou_soc', sender_type: 'user' },
          create_time: '300',
          body: { content: JSON.stringify({ text: 'Rule: RC_BLOCK_A\nService: auth\nError: TimeoutError: a\nStatus: FIRING' }) },
        },
        // Row B: closed after FIRING@100 -> RESOLVED@300 (also using empty Error:\nStatus: RESOLVED!)
        {
          message_id: 'om_mig_b_fire100',
          chat_id: 'oc_alert_r33',
          sender: { id: 'ou_soc', sender_type: 'user' },
          create_time: '100',
          body: { content: JSON.stringify({ text: 'Rule: RC_BLOCK_B\nService: auth\nError: TimeoutError: b\nStatus: FIRING' }) },
        },
      ];

      const makeCmdForFeed = (): CommandRunner => ({
        async run(_bin, args) {
          if (args.includes('+chat-list')) {
            return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [{ chat_id: 'oc_alert_r33', chat_type: 'group', name: 'SOC' }] } }), stderr: '' };
          }
          if (args.includes('+chat-messages-list') || args.includes('+chat-messages')) {
            return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: feedItems } }), stderr: '' };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      });

      const rt1 = createSpyRuntime({
        stateDir: migDir,
        dbPath: migDbPath,
        repos: {
          ...defaultReposConfig(),
          services: [
            { id: 'auth-svc', repo: tmp, match: { soc_rules: ['RC_BLOCK_*'], alert_services: ['auth'] }, test_cmd: 'true', focused_test_cmd: 'true' },
          ],
        },
        triggers: trigMig,
        commandRunner: makeCmdForFeed(),
        notifier: { async sendInterruptCard() { return { messageId: 'm' }; }, async patchCard() { return true; }, async sendWatchNudge() { return true; }, async sendDigestMessage() { return true; } },
        codexRunner: { async exec<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '', error: 'skip' }; }, async resume<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; } },
      });
      await rt1.feishuSensor.poll();
      await rt1.flushPending();
      feedItems = [
        {
          message_id: 'om_mig_b_rec300',
          chat_id: 'oc_alert_r33',
          sender: { id: 'ou_soc', sender_type: 'user' },
          create_time: '300',
          body: { content: JSON.stringify({ text: 'Rule: RC_BLOCK_B\nService: auth\nError:\nStatus: RESOLVED' }) },
        },
      ];
      await rt1.feishuSensor.poll();
      await rt1.flushPending();
      await rt1.stop();

      // Drop `max_firing_at` & `max_recovered_at` to simulate a real pre-R32 database on disk!
      const rawSql = new DatabaseSync(migDbPath);
      rawSql.exec('ALTER TABLE fingerprints DROP COLUMN max_firing_at; ALTER TABLE fingerprints DROP COLUMN max_recovered_at;');
      rawSql.close();

      // Reopen with SpyRuntime (runs migration backfill) and deliver stale `RESOLVED@200` to A and stale `FIRING@200` to B!
      feedItems = [
        {
          message_id: 'om_mig_a_stale_rec200',
          chat_id: 'oc_alert_r33',
          sender: { id: 'ou_soc', sender_type: 'user' },
          create_time: '200',
          body: { content: JSON.stringify({ text: 'Rule: RC_BLOCK_A\nService: auth\nError: TimeoutError: a\nStatus: RESOLVED' }) },
        },
        {
          message_id: 'om_mig_b_stale_fire200',
          chat_id: 'oc_alert_r33',
          sender: { id: 'ou_soc', sender_type: 'user' },
          create_time: '200',
          body: { content: JSON.stringify({ text: 'Rule: RC_BLOCK_B\nService: auth\nError: TimeoutError: b\nStatus: FIRING' }) },
        },
      ];
      void makeMigRt;
      const rt2 = createSpyRuntime({
        stateDir: migDir,
        dbPath: migDbPath,
        repos: {
          ...defaultReposConfig(),
          services: [
            { id: 'auth-svc', repo: tmp, match: { soc_rules: ['RC_BLOCK_*'], alert_services: ['auth'] }, test_cmd: 'true', focused_test_cmd: 'true' },
          ],
        },
        triggers: trigMig,
        commandRunner: makeCmdForFeed(),
        notifier: { async sendInterruptCard() { return { messageId: 'm' }; }, async patchCard() { return true; }, async sendWatchNudge() { return true; }, async sendDigestMessage() { return true; } },
        codexRunner: { async exec<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '', error: 'skip' }; }, async resume<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; } },
      });
      try {
        // Clear chat cursor so out-of-order timestamp 200 messages are fed into SOC handler
        rt2.db.setCursor('feishu:chat:oc_alert_r33', '0', Date.now());
        await rt2.feishuSensor.poll();
        await rt2.flushPending();
        const fps = rt2.db.listAllJobsByStates(['queued', 'running', 'reported', 'done']);
        void fps;
        const fpA = rt2.gate.computeSocFingerprint({ rule_id: 'RC_BLOCK_A', service: 'auth', error: 'TimeoutError: a' });
        const fpB = rt2.gate.computeSocFingerprint({ rule_id: 'RC_BLOCK_B', service: 'auth', error: 'TimeoutError: b' });
        assert.equal(rt2.db.getFingerprint(fpA)?.recovered_at, null, 'R33 P0-2: upgraded active FIRING@300 MUST NOT close on stale RESOLVED@200');
        assert.notEqual(rt2.db.getFingerprint(fpB)?.recovered_at, null, 'R33 P0-2: upgraded closed RESOLVED@300 MUST NOT reopen on stale FIRING@200');
        assert.equal(rt2.db.getFingerprint(fpB)?.episode_gen, 1);
      } finally {
        await rt2.stop();
      }
      // Verify SpyDb direct import kept used
      assert.equal(typeof SpyDb, 'function');
    }

    // 3) R33 P0-3: Within one 45s group_wait, `DB_LATENCY@300 (Rate: 150, is_p0=true)` -> `DB_LATENCY@100 (Rate: 1, is_p0=false)`
    // MUST dispatch `{received_at: 300, rate_per_min: 150, is_p0: true}` on channel `interrupt`!
    {
      let nowVal = 1_000_000;
      const gwDir = join(tmp, 'r33-gw');
      mkdirSync(gwDir, { recursive: true });
      let gwItems: Array<Record<string, unknown>> = [
        {
          message_id: 'om_gw_300',
          chat_id: 'oc_alert_r33',
          sender: { id: 'ou_soc', sender_type: 'user' },
          create_time: '300',
          body: { content: JSON.stringify({ text: 'Rule: DB_LATENCY\nService: auth\nError: SlowQuery: p99\nRate: 150/min\nStatus: FIRING' }) },
        },
        {
          message_id: 'om_gw_100',
          chat_id: 'oc_alert_r33',
          sender: { id: 'ou_soc', sender_type: 'user' },
          create_time: '100',
          body: { content: JSON.stringify({ text: 'Rule: DB_LATENCY\nService: auth\nError: SlowQuery: p99\nRate: 1/min\nStatus: FIRING' }) },
        },
      ];
      const rtGw = createSpyRuntime({
        stateDir: gwDir,
        dbPath: ':memory:',
        now: () => nowVal,
        repos: {
          ...defaultReposConfig(),
          services: [
            { id: 'auth-svc', repo: tmp, match: { soc_rules: ['DB_*'], alert_services: ['auth'] }, test_cmd: 'true', focused_test_cmd: 'true' },
          ],
        },
        triggers: {
          ...defaultTriggers,
          active_hours: { workday: '09:00-21:00', p0_only_outside: true, timezone: 'UTC' },
          soc: { ...defaultTriggers.soc, chats: ['oc_alert_r33'], group_wait_s: 45 },
        },
        commandRunner: {
          async run(_bin, args) {
            if (args.includes('+chat-list')) {
              return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [{ chat_id: 'oc_alert_r33', chat_type: 'group', name: 'SOC' }] } }), stderr: '' };
            }
            if (args.includes('+chat-messages-list') || args.includes('+chat-messages')) {
              const out = gwItems;
              gwItems = [];
              return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: out } }), stderr: '' };
            }
            return { code: 0, stdout: '{}', stderr: '' };
          },
        },
        notifier: { async sendInterruptCard() { return { messageId: 'm_int' }; }, async patchCard() { return true; }, async sendWatchNudge() { return true; }, async sendDigestMessage() { return true; } },
        codexRunner: { async exec<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '', error: 'skip' }; }, async resume<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; } },
      });
      let observedAlert: unknown = null;
      let observedChannel = '';
      rtGw.fixRunner.runSocAlert = async (alertArg, optsArg) => {
        observedAlert = alertArg;
        observedChannel = optsArg.channel ?? '';
        return { status: 'unmatched_repo', job_id: optsArg.jobId ?? 'job_gw', thread_key: `soc:${optsArg.fp}` };
      };
      try {
        await rtGw.feishuSensor.poll();
        nowVal += 46_000;
        await rtGw.tick();
        await rtGw.flushPending();
        assert.equal(observedChannel, 'interrupt', 'R33 P0-3: P0 burst MUST route to interrupt, never digest');
        assert.equal((observedAlert as { received_at?: number })?.received_at, 300_000);
        assert.equal((observedAlert as { rate_per_min?: number })?.rate_per_min, 150);
        assert.equal((observedAlert as { is_p0?: boolean })?.is_p0, true);
      } finally {
        await rtGw.stop();
      }
    }

    // 4) R33 P1-5 & P1-6:
    // - P1-5: Fail `+chat-list`, return 20 newer mentions on `--is-at-me` page 1 (`has_more:true, page_token:'p2'`)
    //   and 1 older mention on page 2 -> page-2 mention MUST be delivered!
    // - P1-6: Ambiguous mention at `t1` + clear question at `t2` when first triage fails -> `t1` MUST retry & deliver on next poll!
    {
      const cursors = new Map<string, string>();
      const deliveredIds: string[] = [];
      let triageShouldFail = true;
      let mode: 'p15' | 'p16' = 'p15';

      const page1Items = Array.from({ length: 20 }, (_, i) => ({
        message_id: `om_p1_${i}`,
        chat_id: 'oc_grp',
        chat_type: 'group',
        sender: { id: 'ou_colleague', sender_type: 'user' },
        create_time: String(2000 + i),
        body: { content: JSON.stringify({ text: `问题 ${i} 怎么处理？` }) },
      }));
      const page2Items = [
        {
          message_id: 'om_p2_older',
          chat_id: 'oc_grp',
          chat_type: 'group',
          sender: { id: 'ou_colleague', sender_type: 'user' },
          create_time: '1500',
          body: { content: JSON.stringify({ text: '第二页较早的提问怎么处理？' }) },
        },
      ];

      const sensor = new FeishuSensor({
        triggers: { ...defaultTriggers, feishu: { ...defaultTriggers.feishu, at_me_sweep_s: 1 } },
        selfUserId: 'ou_me',
        now: () => Date.now(),
        codex: {
          async exec<T = unknown>() {
            if (triageShouldFail) {
              return { ok: false, threadId: 't', output: null as T | null, rawText: '', error: 'triage timeout' };
            }
            return {
              ok: true,
              threadId: 't',
              rawText: '{}',
              output: {
                items: [{ ext_id: 'om_ambig_t1', intent: 'question', urgency: 1, needs_reply: true }],
              } as unknown as T,
            };
          },
          async resume<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; },
        },
        cmd: {
          async run(_bin, args) {
            if (args.includes('+chat-list')) {
              return { code: 1, stdout: '', stderr: 'chat-list down' };
            }
            if (args.includes('+messages-search')) {
              if (mode === 'p15') {
                const tokIdx = args.indexOf('--page-token');
                const tok = tokIdx >= 0 ? args[tokIdx + 1] : '';
                if (tok === 'p2') {
                  return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: page2Items } }), stderr: '' };
                }
                return { code: 0, stdout: JSON.stringify({ data: { has_more: true, page_token: 'p2', items: page1Items } }), stderr: '' };
              }
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: false,
                    items: [
                      {
                        message_id: 'om_ambig_t1',
                        chat_id: 'oc_grp',
                        chat_type: 'group',
                        sender: { id: 'ou_colleague', sender_type: 'user' },
                        create_time: '3000',
                        body: { content: JSON.stringify({ text: '今天下午三点开会' }) },
                      },
                      {
                        message_id: 'om_q_t2',
                        chat_id: 'oc_grp',
                        chat_type: 'group',
                        sender: { id: 'ou_colleague', sender_type: 'user' },
                        create_time: '3100',
                        body: { content: JSON.stringify({ text: '这个接口好了吗？' }) },
                      },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [] } }), stderr: '' };
          },
        },
        ports: {
          getCursor: (k) => cursors.get(k) ?? null,
          setCursor: (k, v) => { cursors.set(k, v); },
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: (ev) => { deliveredIds.push(ev.message_id); },
        },
      });

      (sensor as unknown as { lastAtMeSweepAt: number }).lastAtMeSweepAt = 0;
      await sensor.poll();
      assert.equal(deliveredIds.includes('om_p2_older'), true, 'R33 P1-5: page-2 @me mention MUST be delivered');

      mode = 'p16';
      triageShouldFail = true;
      (sensor as unknown as { lastAtMeSweepAt: number }).lastAtMeSweepAt = 0;
      await sensor.poll();
      assert.equal(deliveredIds.includes('om_q_t2'), true);
      assert.equal(deliveredIds.includes('om_ambig_t1'), false);

      triageShouldFail = false;
      (sensor as unknown as { lastAtMeSweepAt: number }).lastAtMeSweepAt = 0;
      await sensor.poll();
      assert.equal(deliveredIds.includes('om_ambig_t1'), true, 'R33 P1-6: failed @me triage at t1 MUST retry & deliver once triage recovers');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Round 34: blocks No active incidents in us-east-1 resolved, R32 nonzero watermark & pre-R32 P0 payload loss on upgrade, P0 cooldown suppression, unmatched-repo & fetch-error P0 interrupt drop, errorless RESOLVED@300 before FIRING@200, expired chat page token stall, and 21-page @me triage postponement', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aiu-spy-r34-'));
  try {
    const { defaultTriggersConfig, defaultReposConfig } = await import('../src/config.js');
    const { parseSocAlertMessage, FeishuSensor } = await import('../src/sensors/feishu.js');
    const { createSpyRuntime } = await import('../src/main.js');
    const { DatabaseSync } = await import('node:sqlite');
    const defaultTriggers = defaultTriggersConfig();

    // 1) R34 P0-1: `No active incidents in us-east-1 have been resolved` MUST stay `recovered: false, is_p0: true`!
    const p01 = parseSocAlertMessage(
      {
        message_id: 'om_r34_p01',
        chat_id: 'oc_soc',
        chat_type: 'group',
        sender_id: 'ou_soc',
        sender_type: 'user',
        text: 'Rule: RC_BLOCK_A\nService: auth\nError: TimeoutError: db\nStatus: No active incidents in us-east-1 have been resolved',
        mentions: [],
        create_time: 300_000,
      },
      defaultTriggers.soc,
    );
    assert.equal(p01.recovered, false, 'R34 P0-1: hyphenated prepositional No active ... resolved MUST NOT recover');
    assert.equal(p01.is_p0, true);

    const p01Ctrl = parseSocAlertMessage(
      {
        message_id: 'om_r34_ctrl',
        chat_id: 'oc_soc',
        chat_type: 'group',
        sender_id: 'ou_soc',
        sender_type: 'user',
        text: 'Rule: RC_BLOCK_A\nService: auth\nStatus: No active alerts; RESOLVED',
        mentions: [],
        create_time: 300_000,
      },
      defaultTriggers.soc,
    );
    assert.equal(p01Ctrl.recovered, true);

    // 2) R34 P0-2 & P0-3:
    // - P0-2: Non-zero stale `max_firing_at = 100` when `events` has `FIRING@300_000` repairs to `300_000` and blocks `RESOLVED@200_000`!
    // - P0-3: Pre-R32 pending group where `@300_000 (Rate: 150, is_p0=true)` was overwritten in `fingerprints.payload` by `@100_000 (Rate: 1, is_p0=false)`
    //   reconstructs `{received_at: 300_000, rate_per_min: 150, is_p0: true}` on upgrade and dispatches on `interrupt`!
    {
      let nowVal = 2_000_000;
      const upDir = join(tmp, 'r34-upgrade');
      mkdirSync(upDir, { recursive: true });
      const upDbPath = join(upDir, 'up.db');
      const trigUp = {
        ...defaultTriggers,
        active_hours: { workday: '09:00-21:00', p0_only_outside: true, timezone: 'UTC' },
        soc: { ...defaultTriggers.soc, chats: ['oc_soc_up'], group_wait_s: 45 },
      };

      const rtSeed = createSpyRuntime({
        stateDir: upDir,
        dbPath: upDbPath,
        now: () => nowVal,
        repos: {
          ...defaultReposConfig(),
          services: [
            { id: 'auth-svc', repo: tmp, match: { soc_rules: ['RC_BLOCK_*', 'DB_*'], alert_services: ['auth'] }, test_cmd: 'true', focused_test_cmd: 'true' },
          ],
        },
        triggers: trigUp,
        notifier: { async sendInterruptCard() { return { messageId: 'm' }; }, async patchCard() { return true; }, async sendWatchNudge() { return true; }, async sendDigestMessage() { return true; } },
        codexRunner: { async exec<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '', error: 'skip' }; }, async resume<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; } },
      });
      await rtSeed.feishuSensor.processMessage({
        message_id: 'om_p02_f300',
        chat_id: 'oc_soc_up',
        sender_id: 'ou_soc',
        sender_name: 'SOC',
        text: 'Rule: RC_BLOCK_P02\nService: auth\nError: ErrA\nStatus: FIRING',
        create_time: 300_000,
      });
      await rtSeed.feishuSensor.processMessage({
        message_id: 'om_p03_f300',
        chat_id: 'oc_soc_up',
        sender_id: 'ou_soc',
        sender_name: 'SOC',
        text: 'Rule: DB_LATENCY\nService: auth\nError: SlowQuery\nRate: 150/min\nStatus: FIRING',
        create_time: 300_000,
      });
      await rtSeed.feishuSensor.processMessage({
        message_id: 'om_p03_f100',
        chat_id: 'oc_soc_up',
        sender_id: 'ou_soc',
        sender_name: 'SOC',
        text: 'Rule: DB_LATENCY\nService: auth\nError: SlowQuery\nRate: 1/min\nStatus: FIRING',
        create_time: 100_000,
      });
      const fpP02 = rtSeed.gate.computeSocFingerprint({ rule_id: 'RC_BLOCK_P02', service: 'auth', error: 'ErrA' });
      const fpP03 = rtSeed.gate.computeSocFingerprint({ rule_id: 'DB_LATENCY', service: 'auth', error: 'SlowQuery' });
      await rtSeed.stop();

      // Corrupt SQLite rows to match exact historical pre-R32 / R32 states:
      // - fpP02: R32 non-zero stale `max_firing_at = 100_000`
      // - fpP03: pre-R32 overwritten payload `{received_at: 100_000, rate_per_min: 1, is_p0: false}` & `max_firing_at = 0`
      const rawDb = new DatabaseSync(upDbPath);
      rawDb.prepare('UPDATE fingerprints SET max_firing_at = 100000 WHERE fp = ?').run(fpP02);
      rawDb
        .prepare('UPDATE fingerprints SET max_firing_at = 0, payload = ? WHERE fp = ?')
        .run(
          JSON.stringify({
            chat_id: 'oc_soc_up',
            message_id: 'om_p03_f100',
            rule_id: 'DB_LATENCY',
            service: 'auth',
            error: 'SlowQuery',
            recovered: false,
            is_p0: false,
            rate_per_min: 1,
            raw_text: 'stale',
            received_at: 100_000,
          }),
          fpP03,
        );
      rawDb.close();

      let dispatchedP03Alert: unknown = null;
      let dispatchedP03Channel = '';
      const rtUp = createSpyRuntime({
        stateDir: upDir,
        dbPath: upDbPath,
        now: () => nowVal,
        repos: {
          ...defaultReposConfig(),
          services: [
            { id: 'auth-svc', repo: tmp, match: { soc_rules: ['RC_BLOCK_*', 'DB_*'], alert_services: ['auth'] }, test_cmd: 'true', focused_test_cmd: 'true' },
          ],
        },
        triggers: trigUp,
        notifier: { async sendInterruptCard() { return { messageId: 'm' }; }, async patchCard() { return true; }, async sendWatchNudge() { return true; }, async sendDigestMessage() { return true; } },
        codexRunner: { async exec<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '', error: 'skip' }; }, async resume<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; } },
      });
      rtUp.fixRunner.runSocAlert = async (al, op) => {
        if (op.fp === fpP03) {
          dispatchedP03Alert = al;
          dispatchedP03Channel = op.channel ?? '';
        }
        return { status: 'unmatched_repo', job_id: op.jobId ?? 'j', thread_key: `soc:${op.fp}` };
      };
      try {
        await rtUp.feishuSensor.processMessage({
          message_id: 'om_p02_stale_rec200',
          chat_id: 'oc_soc_up',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          text: 'Rule: RC_BLOCK_P02\nService: auth\nError: ErrA\nStatus: RESOLVED',
          create_time: 200_000,
        });
        assert.equal(rtUp.db.getFingerprint(fpP02)?.recovered_at, null, 'R34 P0-2: stale R32 nonzero watermark MUST repair to 300_000 and block RESOLVED@200_000');

        nowVal += 46_000;
        await rtUp.tick();
        await rtUp.flushPending();
        assert.equal(dispatchedP03Channel, 'interrupt', 'R34 P0-3: upgraded pre-R32 group_wait MUST restore P0 interrupt channel');
        assert.equal((dispatchedP03Alert as { received_at?: number })?.received_at, 300_000);
        assert.equal((dispatchedP03Alert as { rate_per_min?: number })?.rate_per_min, 150);
        assert.equal((dispatchedP03Alert as { is_p0?: boolean })?.is_p0, true);
      } finally {
        await rtUp.stop();
      }
    }

    // 3) R34 P0-4, P0-5, P0-6 & P1-1:
    // - P0-4: Non-P0 `DB_LATENCY` (`Rate: 1`) finishes diagnosis on `decide` -> `Rate: 150` during cooldown escalates to `interrupt` & runs worker!
    // - P0-5: Unmatched-repo `RC_BLOCK_UNMATCHED` P0 surfaces `choose` card on `interrupt` and calls `sendInterruptCard`!
    // - P0-6: `worktree.fetch` rejecting with `remote unavailable` on P0 `RC_BLOCK_FETCH` surfaces `report` card on `interrupt` and calls `sendInterruptCard`!
    // - P1-1: Error-less `RESOLVED@300_000` arriving BEFORE `FIRING@200_000` (`TimeoutError: upstream`) blocks the obsolete P0 firing!
    {
      let nowVal = new Date('2026-04-15T10:00:00Z').getTime(); // workday active hours
      const escDir = join(tmp, 'r34-esc');
      mkdirSync(escDir, { recursive: true });
      const interruptCalls: string[] = [];
      let failFetch = false;

      const rtEsc = createSpyRuntime({
        stateDir: escDir,
        dbPath: ':memory:',
        now: () => nowVal,
        repos: {
          ...defaultReposConfig(),
          services: [
            { id: 'auth-svc', repo: tmp, match: { soc_rules: ['DB_LATENCY', 'RC_BLOCK_FETCH'], alert_services: ['payment-only'] }, test_cmd: 'true', focused_test_cmd: 'true' },
          ],
        },
        triggers: {
          ...defaultTriggers,
          active_hours: { workday: '08:00-22:00', p0_only_outside: true, timezone: 'UTC' },
          soc: { ...defaultTriggers.soc, chats: ['oc_soc_esc'], group_wait_s: 0, cooldown_min: 60 },
        },
        worktree: {
          async fetch() {
            if (failFetch) throw new Error('remote unavailable');
          },
          async create() {},
          async remove() {},
          async rebaseDryRun() { return { ok: true, conflicts: [] }; },
          async rebase() { return { ok: true }; },
          async fileSha() { return 'deadbeef1234567890'; },
          async headSha() { return 'deadbeef1234567890'; },
          async diffStat() { return { files: 0, insertions: 0, deletions: 0, changedFiles: [], diff: '' }; },
          async changedFiles() { return []; },
          async commitAll() { return 'deadbeef1234567890'; },
          async push() {},
          async snapshotCandidateTree() { return 'tree123'; },
          async diffTrees() { return { files: 0, insertions: 0, deletions: 0, changedFiles: [], diff: '' }; },
          async lockFileInTree(p: string) { return { path: p, mode: '100644', blobSha: 'blob123' }; },
          async commitTree() { return 'deadbeef1234567890'; },
        },
        notifier: {
          async sendInterruptCard(card) {
            interruptCalls.push(card.thread_key);
            return { messageId: `feishu_${interruptCalls.length}` };
          },
          async patchCard() { return true; },
          async sendWatchNudge() { return true; },
          async sendDigestMessage() { return true; },
        },
        codexRunner: {
          async exec<T = unknown>() {
            return { ok: false, threadId: 't_diag', output: null as T | null, rawText: '', error: 'diag failed' };
          },
          async resume<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; },
        },
      });
      try {
        // P0-4: Rate 1 -> decide report -> Rate 150 in cooldown -> escalates to interrupt!
        await rtEsc.feishuSensor.processMessage({
          message_id: 'om_esc_r1',
          chat_id: 'oc_soc_esc',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          text: 'Rule: DB_LATENCY\nService: auth\nError: Slow\nRate: 1/min\nStatus: FIRING',
          create_time: nowVal,
        });
        await rtEsc.flushPending();
        const fpLatency = rtEsc.gate.computeSocFingerprint({ rule_id: 'DB_LATENCY', service: 'auth', error: 'Slow' });
        assert.equal(rtEsc.cards.get(`soc:${fpLatency}`)?.channel, 'decide');
        assert.equal(interruptCalls.includes(`soc:${fpLatency}`), false);

        nowVal += 5_000; // Inside 60m cooldown!
        await rtEsc.feishuSensor.processMessage({
          message_id: 'om_esc_r150',
          chat_id: 'oc_soc_esc',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          text: 'Rule: DB_LATENCY\nService: auth\nError: Slow\nRate: 150/min\nStatus: FIRING',
          create_time: nowVal,
        });
        await rtEsc.flushPending();
        assert.equal(rtEsc.cards.get(`soc:${fpLatency}`)?.channel, 'interrupt', 'R34 P0-4: live P0 escalation during cooldown MUST promote card to interrupt');
        assert.equal(interruptCalls.includes(`soc:${fpLatency}`), true, 'R34 P0-4: live P0 escalation MUST invoke sendInterruptCard');

        // P0-5: Unmatched-repo P0 `RC_BLOCK_UNMATCHED` -> choose card on `interrupt` + `sendInterruptCard`!
        nowVal += 1_000;
        await rtEsc.feishuSensor.processMessage({
          message_id: 'om_unmatched_p0',
          chat_id: 'oc_soc_esc',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          text: 'Rule: RC_BLOCK_UNMATCHED\nService: unknown_svc\nError: Boom\nStatus: FIRING',
          create_time: nowVal,
        });
        await rtEsc.flushPending();
        const fpUnmatched = rtEsc.gate.computeSocFingerprint({ rule_id: 'RC_BLOCK_UNMATCHED', service: 'unknown_svc', error: 'Boom' });
        assert.equal(rtEsc.cards.get(`soc:${fpUnmatched}`)?.channel, 'interrupt', 'R34 P0-5: unmatched-repo P0 card MUST use interrupt channel');
        assert.equal(interruptCalls.includes(`soc:${fpUnmatched}`), true, 'R34 P0-5: unmatched-repo P0 MUST invoke sendInterruptCard');

        // P0-6: `worktree.fetch` fails with `remote unavailable` on P0 `RC_BLOCK_FETCH` -> report card on `interrupt` + `sendInterruptCard`!
        failFetch = true;
        nowVal += 1_000;
        await rtEsc.feishuSensor.processMessage({
          message_id: 'om_fetch_fail_p0',
          chat_id: 'oc_soc_esc',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          text: 'Rule: RC_BLOCK_FETCH\nService: auth\nError: NetDown\nStatus: FIRING',
          create_time: nowVal,
        });
        await rtEsc.flushPending();
        const fpFetch = rtEsc.gate.computeSocFingerprint({ rule_id: 'RC_BLOCK_FETCH', service: 'auth', error: 'NetDown' });
        assert.equal(rtEsc.cards.get(`soc:${fpFetch}`)?.channel, 'interrupt', 'R34 P0-6: worktree fetch failure on P0 MUST surface report card on interrupt');
        assert.equal(interruptCalls.includes(`soc:${fpFetch}`), true, 'R34 P0-6: worktree fetch failure on P0 MUST invoke sendInterruptCard');
        failFetch = false;

        // P1-1: Error-less `RESOLVED@300_000` followed by obsolete `FIRING@200_000` (`TimeoutError: upstream`) MUST NOT open P0!
        await rtEsc.feishuSensor.processMessage({
          message_id: 'om_p11_rec300',
          chat_id: 'oc_soc_esc',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          text: 'Rule: RC_BLOCK_EARLYREC\nService: auth\nError:\nStatus: RESOLVED',
          create_time: 300_000,
        });
        await rtEsc.flushPending();
        await rtEsc.feishuSensor.processMessage({
          message_id: 'om_p11_stale_fire200',
          chat_id: 'oc_soc_esc',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          text: 'Rule: RC_BLOCK_EARLYREC\nService: auth\nError: TimeoutError: upstream\nStatus: FIRING',
          create_time: 200_000,
        });
        await rtEsc.flushPending();
        const fpStale = rtEsc.gate.computeSocFingerprint({ rule_id: 'RC_BLOCK_EARLYREC', service: 'auth', error: 'TimeoutError: upstream' });
        assert.equal(rtEsc.cards.get(`soc:${fpStale}`), null, 'R34 P1-1: obsolete FIRING@200 after error-less RESOLVED@300 MUST be dropped');
      } finally {
        await rtEsc.stop();
      }
    }

    // 4) R34 P1-2 & P1-3:
    // - P1-2: Expired `resume_page_token` (`p6`) on `+chat-messages-list` resets to page 1 and delivers new P0 alert!
    // - P1-3: 21 search pages + failed page-1 triage on poll 1 -> retries & delivers page-1 mention on **poll 2** (not poll 6)!
    {
      const cursors = new Map<string, string>();
      cursors.set('feishu:chat:oc_soc_p12', JSON.stringify({ ts: 1000, resume_page_token: 'p6' }));
      const socReceived: string[] = [];
      const replyReceived: string[] = [];
      let triageFail = true;

      const sensor = new FeishuSensor({
        triggers: {
          ...defaultTriggers,
          soc: { ...defaultTriggers.soc, chats: ['oc_soc_p12'] },
          feishu: { ...defaultTriggers.feishu, at_me_sweep_s: 1 },
        },
        selfUserId: 'ou_me',
        now: () => Date.now(),
        codex: {
          async exec<T = unknown>() {
            if (triageFail) {
              return { ok: false, threadId: 't', output: null as T | null, rawText: '', error: 'triage down' };
            }
            return {
              ok: true,
              threadId: 't',
              rawText: '{}',
              output: {
                items: [{ ext_id: 'om_p13_fail_first', intent: 'question', urgency: 1, needs_reply: true }],
              } as unknown as T,
            };
          },
          async resume<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; },
        },
        cmd: {
          async run(_bin, args) {
            if (args.includes('+chat-list')) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: { has_more: false, items: [{ chat_id: 'oc_soc_p12', chat_type: 'group', last_message_time: '9000' }] },
                }),
                stderr: '',
              };
            }
            if (args.includes('+chat-messages-list')) {
              const tokIdx = args.indexOf('--page-token');
              const tok = tokIdx >= 0 ? args[tokIdx + 1] : '';
              if (tok === 'p6') {
                return { code: 1, stdout: '', stderr: 'invalid page_token: page token expired' };
              }
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: false,
                    items: [
                      {
                        message_id: 'om_new_p0_page1',
                        chat_id: 'oc_soc_p12',
                        sender: { id: 'ou_soc', sender_type: 'user' },
                        create_time: '9000',
                        body: { content: JSON.stringify({ text: 'Rule: RC_BLOCK_NEW\nService: auth\nError: Crash\nStatus: FIRING' }) },
                      },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            if (args.includes('+messages-search')) {
              const tokIdx = args.indexOf('--page-token');
              const tok = tokIdx >= 0 ? (args[tokIdx + 1] ?? 'p1') : 'p1';
              const pageNum = Number(tok.slice(1)) || 1;
              const items =
                pageNum === 1
                  ? [
                      {
                        message_id: 'om_p13_fail_first',
                        chat_id: 'oc_grp',
                        chat_type: 'group',
                        sender: { id: 'ou_u', sender_type: 'user' },
                        create_time: '50000',
                        body: { content: JSON.stringify({ text: '今天下午三点开会' }) },
                      },
                    ]
                  : [
                      {
                        message_id: `om_p13_pg_${pageNum}`,
                        chat_id: 'oc_grp',
                        chat_type: 'group',
                        sender: { id: 'ou_u', sender_type: 'user' },
                        create_time: String(50000 - pageNum * 10),
                        body: { content: JSON.stringify({ text: `第 ${pageNum} 页问题怎么处理？` }) },
                      },
                    ];
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: pageNum < 21,
                    page_token: pageNum < 21 ? `p${pageNum + 1}` : undefined,
                    items,
                  },
                }),
                stderr: '',
              };
            }
            return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [] } }), stderr: '' };
          },
        },
        ports: {
          getCursor: (k) => cursors.get(k) ?? null,
          setCursor: (k, v) => { cursors.set(k, v); },
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: (al) => { socReceived.push(al.message_id); },
          onMeegoPush: () => {},
          onReplyMessage: (ev) => { replyReceived.push(ev.message_id); },
        },
      });

      // Poll 1: P1-2 delivers `om_new_p0_page1` immediately despite expired `p6`, while P1-3 triage fails on page 1!
      (sensor as unknown as { lastAtMeSweepAt: number }).lastAtMeSweepAt = 0;
      await sensor.poll();
      assert.equal(socReceived.includes('om_new_p0_page1'), true, 'R34 P1-2: expired chat page_token MUST rescan page 1 and deliver new P0');
      assert.equal(replyReceived.includes('om_p13_fail_first'), false);

      // Poll 2: triage recovers -> `om_p13_fail_first` MUST be retried & delivered on POLL TWO (not poll six)!
      triageFail = false;
      (sensor as unknown as { lastAtMeSweepAt: number }).lastAtMeSweepAt = 0;
      await sensor.poll();
      assert.equal(replyReceived.includes('om_p13_fail_first'), true, 'R34 P1-3: failed page-1 @me triage MUST retry immediately on poll 2 despite 21-page backlog');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Round 35: blocks or/dotted-host No active ... resolved, reopens R32 false recovery on upgrade, preserves mid-flight P0 promotion, sends fresh interrupt on 2nd outage & retries 503 on tick, filters rejected P0 across restart, tolerates directory runbook, polls muted SOC chats, delivers page-1 P0 during 61-page drain, and records spontaneous ear exit 2 partialCapture', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aiu-spy-r35-'));
  try {
    const { defaultTriggersConfig, defaultReposConfig } = await import('../src/config.js');
    const { parseSocAlertMessage, FeishuSensor } = await import('../src/sensors/feishu.js');
    const { createSpyRuntime } = await import('../src/main.js');
    const { MeetingJobRunner } = await import('../src/jobs/meeting.js');
    const { DatabaseSync } = await import('node:sqlite');
    const defaultTriggers = defaultTriggersConfig();

    // 1) R35 P0-1: `or` compound subject & dotted hostname `prod.example.com` MUST stay `recovered: false, is_p0: true`!
    for (const statusLine of [
      'Status: No active incidents in us-east-1 or eu-west-1 have been resolved',
      'Status: No active incidents on prod.example.com have been resolved',
    ]) {
      const parsed = parseSocAlertMessage(
        {
          message_id: 'om_r35_p01',
          chat_id: 'oc_soc',
          chat_type: 'group',
          sender_id: 'ou_soc',
          sender_type: 'user',
          text: `Rule: RC_BLOCK_A\nService: auth\nError: Timeout\n${statusLine}`,
          mentions: [],
          create_time: 300_000,
        },
        defaultTriggers.soc,
      );
      assert.equal(parsed.recovered, false, `R35 P0-1 failed for: ${statusLine}`);
      assert.equal(parsed.is_p0, true);
    }
    const sentenceDotCtrl = parseSocAlertMessage(
      {
        message_id: 'om_r35_ctrl',
        chat_id: 'oc_soc',
        chat_type: 'group',
        sender_id: 'ou_soc',
        sender_type: 'user',
        text: 'Rule: RC_BLOCK_A\nService: auth\nStatus: No active alerts. All incidents resolved.',
        mentions: [],
        create_time: 300_000,
      },
      defaultTriggers.soc,
    );
    assert.equal(sentenceDotCtrl.recovered, true);

    // 2) R35 P0-2 & P1-1:
    // - P0-2: False R32 recovery (`recovered_at` set at `@200_000` despite `FIRING@300_000 (Rate 150, P0)` in `events`)
    //   reopens on upgrade and dispatches `(300_000, 150, true)` on `interrupt`!
    // - P1-1: Error-less `RESOLVED@300_000` -> rejected `FIRING@200_000 (Rate 150, P0)` -> `FIRING@400_000 (Rate 1, non-P0)`
    //   keeps `(400_000, 1, false)` across SQLite reopen!
    {
      let nowVal = 5_000_000;
      const dbDir = join(tmp, 'r35-db');
      mkdirSync(dbDir, { recursive: true });
      const dbPath = join(dbDir, 'r35.db');
      const trigDb = {
        ...defaultTriggers,
        active_hours: { workday: '09:00-21:00', p0_only_outside: true, timezone: 'UTC' },
        soc: { ...defaultTriggers.soc, chats: ['oc_soc_r35'], group_wait_s: 45 },
      };

      const rt1 = createSpyRuntime({
        stateDir: dbDir,
        dbPath,
        now: () => nowVal,
        repos: {
          ...defaultReposConfig(),
          services: [{ id: 'auth-svc', repo: tmp, match: { soc_rules: ['DB_*', 'RC_*'], alert_services: ['auth'] }, test_cmd: 'true', focused_test_cmd: 'true' }],
        },
        triggers: trigDb,
        notifier: { async sendInterruptCard() { return { messageId: 'm' }; }, async patchCard() { return true; }, async sendWatchNudge() { return true; }, async sendDigestMessage() { return true; } },
        codexRunner: { async exec<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '', error: 'skip' }; }, async resume<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; } },
      });
      // Seed P0-2 events: FIRING@300_000 (Rate 150) + FIRING@100_000 (Rate 1)
      await rt1.feishuSensor.processMessage({
        message_id: 'om_p02_f300',
        chat_id: 'oc_soc_r35',
        sender_id: 'ou_soc',
        sender_name: 'SOC',
        text: 'Rule: DB_FALSE_REC\nService: auth\nError: ConnPool\nRate: 150/min\nStatus: FIRING',
        create_time: 300_000,
      });
      await rt1.feishuSensor.processMessage({
        message_id: 'om_p02_f100',
        chat_id: 'oc_soc_r35',
        sender_id: 'ou_soc',
        sender_name: 'SOC',
        text: 'Rule: DB_FALSE_REC\nService: auth\nError: ConnPool\nRate: 1/min\nStatus: FIRING',
        create_time: 100_000,
      });
      const fpFalseRec = rt1.gate.computeSocFingerprint({ rule_id: 'DB_FALSE_REC', service: 'auth', error: 'ConnPool' });

      // Seed P1-1 sequence: error-less RESOLVED@300_000 -> rejected FIRING@200_000 (Rate 150) -> healthy FIRING@400_000 (Rate 1)
      await rt1.feishuSensor.processMessage({
        message_id: 'om_p11_rec300',
        chat_id: 'oc_soc_r35',
        sender_id: 'ou_soc',
        sender_name: 'SOC',
        text: 'Rule: DB_CLEAN_400\nService: auth\nError:\nStatus: RESOLVED',
        create_time: 300_000,
      });
      await rt1.feishuSensor.processMessage({
        message_id: 'om_p11_rej200',
        chat_id: 'oc_soc_r35',
        sender_id: 'ou_soc',
        sender_name: 'SOC',
        text: 'Rule: DB_CLEAN_400\nService: auth\nError: TimeoutError: upstream\nRate: 150/min\nStatus: FIRING',
        create_time: 200_000,
      });
      await rt1.feishuSensor.processMessage({
        message_id: 'om_p11_ok400',
        chat_id: 'oc_soc_r35',
        sender_id: 'ou_soc',
        sender_name: 'SOC',
        text: 'Rule: DB_CLEAN_400\nService: auth\nError: TimeoutError: upstream\nRate: 1/min\nStatus: FIRING',
        create_time: 400_000,
      });
      const fpClean400 = rt1.gate.computeSocFingerprint({ rule_id: 'DB_CLEAN_400', service: 'auth', error: 'TimeoutError: upstream' });
      await rt1.stop();

      // Simulate R32's false recovery on `fpFalseRec`: insert soc_recovered@200_000, set recovered_at, group_until=NULL, payload=(100,1,false), max_firing_at=100_000!
      const raw = new DatabaseSync(dbPath);
      raw
        .prepare(
          `INSERT INTO events (source, ext_id, chat_id, sender_id, kind, fp, score, channel, payload, received_at)
           VALUES ('soc', 'om_p02_false_rec200', 'oc_soc_r35', 'soc', 'soc_recovered', ?, 6, 'decide', ?, 200000)`,
        )
        .run(fpFalseRec, JSON.stringify({ rule_id: 'DB_FALSE_REC', service: 'auth', error: 'ConnPool', recovered: true, received_at: 200_000 }));
      raw
        .prepare(
          `UPDATE fingerprints
           SET recovered_at = ?, group_until = NULL, max_firing_at = 100000, max_recovered_at = 200000, payload = ?
           WHERE fp = ?`,
        )
        .run(
          nowVal,
          JSON.stringify({
            chat_id: 'oc_soc_r35',
            message_id: 'om_p02_f100',
            rule_id: 'DB_FALSE_REC',
            service: 'auth',
            error: 'ConnPool',
            recovered: false,
            is_p0: false,
            rate_per_min: 1,
            raw_text: 'r1',
            received_at: 100_000,
          }),
          fpFalseRec,
        );
      raw.close();

      const dispatchedByFp = new Map<string, { alert: unknown; channel: string }>();
      const rt2 = createSpyRuntime({
        stateDir: dbDir,
        dbPath,
        now: () => nowVal,
        repos: {
          ...defaultReposConfig(),
          services: [{ id: 'auth-svc', repo: tmp, match: { soc_rules: ['DB_*', 'RC_*'], alert_services: ['auth'] }, test_cmd: 'true', focused_test_cmd: 'true' }],
        },
        triggers: trigDb,
        notifier: { async sendInterruptCard() { return { messageId: 'm' }; }, async patchCard() { return true; }, async sendWatchNudge() { return true; }, async sendDigestMessage() { return true; } },
        codexRunner: { async exec<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '', error: 'skip' }; }, async resume<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; } },
      });
      rt2.fixRunner.runSocAlert = async (al, op) => {
        dispatchedByFp.set(op.fp, { alert: al, channel: op.channel ?? '' });
        return { status: 'unmatched_repo', job_id: op.jobId ?? 'j', thread_key: `soc:${op.fp}` };
      };
      try {
        nowVal += 46_000;
        await rt2.tick();
        await rt2.flushPending();
        const dFalseRec = dispatchedByFp.get(fpFalseRec);
        assert.ok(dFalseRec, 'R35 P0-2: falsely recovered live P0 MUST reopen and dispatch');
        assert.equal(dFalseRec!.channel, 'interrupt');
        assert.equal((dFalseRec!.alert as { received_at?: number })?.received_at, 300_000);
        assert.equal((dFalseRec!.alert as { rate_per_min?: number })?.rate_per_min, 150);
        assert.equal((dFalseRec!.alert as { is_p0?: boolean })?.is_p0, true);

        const dClean400 = dispatchedByFp.get(fpClean400);
        assert.ok(dClean400);
        assert.equal((dClean400!.alert as { received_at?: number })?.received_at, 400_000);
        assert.equal((dClean400!.alert as { rate_per_min?: number })?.rate_per_min, 1, 'R35 P1-1: rejected @200 rate 150 MUST NOT pollute @400 across restart');
        assert.equal((dClean400!.alert as { is_p0?: boolean })?.is_p0, false);
        assert.notEqual(dClean400!.channel, 'interrupt');
      } finally {
        await rt2.stop();
      }
    }

    // 3) R35 P0-3, P0-4, P0-5 & P1-2:
    // - P0-3: Rate-1 worker held in `worktree.fetch` -> Rate-150 merges -> fetch rejects -> publishes `interrupt` & calls `sendInterruptCard`!
    // - P0-4: P0 Outage 1 sends interrupt -> resolves -> P0 Outage 2 sends a SECOND fresh `sendInterruptCard`!
    // - P0-5: `sendInterruptCard` fails once with 503 -> next `tick()` retries & delivers!
    // - P1-2: `service.runbook` pointing to an existing directory (`EISDIR`) does NOT suppress P0 report card!
    {
      let nowVal = new Date('2026-04-15T10:00:00Z').getTime();
      const rtDir = join(tmp, 'r35-live');
      mkdirSync(rtDir, { recursive: true });
      const dirRunbook = join(tmp, 'runbook-is-a-dir');
      mkdirSync(dirRunbook, { recursive: true });

      let holdFetchGate: (() => void) | null = null;
      let fetchentered: (() => void) | null = null;
      let shouldHoldFetch = false;
      let failSendOnce = false;
      const interruptSends: Array<{ threadKey: string; gen?: number }> = [];

      const rt = createSpyRuntime({
        stateDir: rtDir,
        dbPath: ':memory:',
        now: () => nowVal,
        repos: {
          ...defaultReposConfig(),
          services: [
            {
              id: 'auth-svc',
              repo: tmp,
              runbook: dirRunbook, // P1-2: existing directory!
              match: { soc_rules: ['DB_INFLIGHT', 'RC_BLOCK_2OUT', 'RC_BLOCK_503', 'RC_BLOCK_DIRRB'], alert_services: ['auth'] },
              test_cmd: 'true',
              focused_test_cmd: 'true',
            },
          ],
        },
        triggers: {
          ...defaultTriggers,
          active_hours: { workday: '08:00-22:00', p0_only_outside: true, timezone: 'UTC' },
          soc: { ...defaultTriggers.soc, chats: ['oc_soc_live'], group_wait_s: 0, cooldown_min: 60 },
        },
        worktree: {
          async fetch() {
            if (shouldHoldFetch) {
              fetchentered?.();
              await new Promise<void>((r) => { holdFetchGate = r; });
              throw new Error('fetch rejected after mid-flight P0');
            }
          },
          async create() {},
          async remove() {},
          async rebaseDryRun() { return { ok: true, conflicts: [] }; },
          async rebase() { return { ok: true }; },
          async fileSha() { return 'deadbeef1234567890'; },
          async headSha() { return 'deadbeef1234567890'; },
          async diffStat() { return { files: 0, insertions: 0, deletions: 0, changedFiles: [], diff: '' }; },
          async changedFiles() { return []; },
          async commitAll() { return 'deadbeef1234567890'; },
          async push() {},
          async snapshotCandidateTree() { return 'tree123'; },
          async diffTrees() { return { files: 0, insertions: 0, deletions: 0, changedFiles: [], diff: '' }; },
          async lockFileInTree(p: string) { return { path: p, mode: '100644', blobSha: 'blob123' }; },
          async commitTree() { return 'deadbeef1234567890'; },
        },
        notifier: {
          async sendInterruptCard(card) {
            if (failSendOnce) {
              failSendOnce = false;
              throw new Error('HTTP 503 Service Unavailable');
            }
            interruptSends.push({ threadKey: card.thread_key, gen: card.detail.episode_gen });
            return { messageId: `om_int_${interruptSends.length}` };
          },
          async patchCard() { return true; },
          async sendWatchNudge() { return true; },
          async sendDigestMessage() { return true; },
        },
        codexRunner: {
          async exec<T = unknown>() {
            return { ok: false, threadId: 't_diag', output: null as T | null, rawText: '', error: 'diag fail' };
          },
          async resume<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; },
        },
      });
      try {
        // P0-3: Rate-1 worker held in `worktree.fetch` -> Rate-150 merges -> fetch rejects -> card is `interrupt` & sends!
        shouldHoldFetch = true;
        const enteredPromise = new Promise<void>((r) => { fetchentered = r; });
        await rt.feishuSensor.processMessage({
          message_id: 'om_p03_r1',
          chat_id: 'oc_soc_live',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          text: 'Rule: DB_INFLIGHT\nService: auth\nError: Slow\nRate: 1/min\nStatus: FIRING',
          create_time: nowVal,
        });
        await enteredPromise;
        nowVal += 1_000;
        await rt.feishuSensor.processMessage({
          message_id: 'om_p03_r150',
          chat_id: 'oc_soc_live',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          text: 'Rule: DB_INFLIGHT\nService: auth\nError: Slow\nRate: 150/min\nStatus: FIRING',
          create_time: nowVal,
        });
        shouldHoldFetch = false;
        (holdFetchGate as (() => void) | null)?.();
        await rt.flushPending();
        const fpInflight = rt.gate.computeSocFingerprint({ rule_id: 'DB_INFLIGHT', service: 'auth', error: 'Slow' });
        assert.equal(rt.cards.get(`soc:${fpInflight}`)?.channel, 'interrupt', 'R35 P0-3: in-flight P0 promotion MUST publish on interrupt');
        assert.equal(interruptSends.some((s) => s.threadKey === `soc:${fpInflight}`), true);

        // P0-4 + P1-2: Outage 1 (also exercising directory `runbook`!) -> resolves -> Outage 2 -> TWO `sendInterruptCard` calls!
        nowVal += 1_000;
        await rt.feishuSensor.processMessage({
          message_id: 'om_2out_1',
          chat_id: 'oc_soc_live',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          text: 'Rule: RC_BLOCK_2OUT\nService: auth\nError: Crash\nStatus: FIRING',
          create_time: nowVal,
        });
        await rt.flushPending();
        const fp2Out = rt.gate.computeSocFingerprint({ rule_id: 'RC_BLOCK_2OUT', service: 'auth', error: 'Crash' });
        assert.equal(interruptSends.filter((s) => s.threadKey === `soc:${fp2Out}`).length, 1, 'R35 P1-2/P0-4: outage 1 with dir runbook MUST send interrupt #1');

        nowVal += 1_000;
        await rt.feishuSensor.processMessage({
          message_id: 'om_2out_rec',
          chat_id: 'oc_soc_live',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          text: 'Rule: RC_BLOCK_2OUT\nService: auth\nError: Crash\nStatus: RESOLVED',
          create_time: nowVal,
        });
        await rt.flushPending();

        nowVal += 1_000;
        await rt.feishuSensor.processMessage({
          message_id: 'om_2out_2',
          chat_id: 'oc_soc_live',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          text: 'Rule: RC_BLOCK_2OUT\nService: auth\nError: Crash\nStatus: FIRING',
          create_time: nowVal,
        });
        await rt.flushPending();
        assert.equal(interruptSends.filter((s) => s.threadKey === `soc:${fp2Out}`).length, 2, 'R35 P0-4: second P0 outage MUST send fresh interrupt #2');

        // P0-5: `sendInterruptCard` fails once with 503 -> next `tick()` retries & attaches `feishu_msg_id`!
        failSendOnce = true;
        nowVal += 1_000;
        await rt.feishuSensor.processMessage({
          message_id: 'om_503_p0',
          chat_id: 'oc_soc_live',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          text: 'Rule: RC_BLOCK_503\nService: auth\nError: Outage\nStatus: FIRING',
          create_time: nowVal,
        });
        await rt.flushPending();
        const fp503 = rt.gate.computeSocFingerprint({ rule_id: 'RC_BLOCK_503', service: 'auth', error: 'Outage' });
        assert.equal(rt.cards.get(`soc:${fp503}`)?.feishu_msg_id, null);

        nowVal += 60_000;
        await rt.tick();
        await rt.flushPending();
        assert.ok(rt.cards.get(`soc:${fp503}`)?.feishu_msg_id, 'R35 P0-5: tick() MUST retry failed sendInterruptCard and attach feishu_msg_id');
      } finally {
        await rt.stop();
      }
    }

    // 4) R35 P1-3, P1-4 & P1-6:
    // - P1-3: `feishu.ignore.muted = false` omits `--exclude-muted` and polls muted SOC chat!
    // - P1-4: 61-page history backlog on SOC chat + new P0 on page 1 after poll 1 -> delivered on **poll 2** (not poll 14)!
    // - P1-6: `MeetingJobRunner` child exiting `(2, null)` BEFORE `stopEar()` sets `wasPartialCapture() === true` and `stopEar().partialCapture === true`!
    {
      const cursors = new Map<string, string>();
      const socIds: string[] = [];
      let sawExcludeMuted = false;
      let includeNewHeadP0 = false;

      const sensor = new FeishuSensor({
        triggers: {
          ...defaultTriggers,
          feishu: { ...defaultTriggers.feishu, ignore: { ...defaultTriggers.feishu.ignore, muted: false } },
          soc: { ...defaultTriggers.soc, chats: ['oc_muted_soc'] },
        },
        selfUserId: 'ou_me',
        cmd: {
          async run(_bin, args) {
            if (args.includes('+chat-list')) {
              if (args.includes('--exclude-muted')) {
                sawExcludeMuted = true;
                return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [] } }), stderr: '' };
              }
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: false,
                    items: [{ chat_id: 'oc_muted_soc', chat_type: 'group', is_muted: true, last_message_time: '999000' }],
                  },
                }),
                stderr: '',
              };
            }
            if (args.includes('+chat-messages-list')) {
              const tokIdx = args.indexOf('--page-token');
              const tok = tokIdx >= 0 ? (args[tokIdx + 1] ?? 'p1') : 'p1';
              const pageNum = Number(tok.slice(1)) || 1;
              const items: Array<Record<string, unknown>> = [];
              if (pageNum === 1 && includeNewHeadP0) {
                items.push({
                  message_id: 'om_live_head_p0',
                  chat_id: 'oc_muted_soc',
                  sender: { id: 'ou_soc', sender_type: 'user' },
                  create_time: '999000',
                  body: { content: JSON.stringify({ text: 'Rule: RC_BLOCK_HEAD\nService: auth\nError: Live\nStatus: FIRING' }) },
                });
              }
              items.push({
                message_id: `om_hist_pg_${pageNum}`,
                chat_id: 'oc_muted_soc',
                sender: { id: 'ou_soc', sender_type: 'user' },
                create_time: String(800_000 - pageNum * 1000),
                body: { content: JSON.stringify({ text: `Rule: OLD_${pageNum}\nService: auth\nError: Hist\nStatus: FIRING` }) },
              });
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: pageNum < 61,
                    page_token: pageNum < 61 ? `p${pageNum + 1}` : undefined,
                    items,
                  },
                }),
                stderr: '',
              };
            }
            return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [] } }), stderr: '' };
          },
        },
        ports: {
          getCursor: (k) => cursors.get(k) ?? null,
          setCursor: (k, v) => { cursors.set(k, v); },
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: (al) => { socIds.push(al.message_id); },
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });

      await sensor.poll();
      assert.equal(sawExcludeMuted, false, 'R35 P1-3: --exclude-muted MUST NOT be passed when ignore.muted=false');
      assert.equal(socIds.includes('om_hist_pg_1'), true);

      includeNewHeadP0 = true;
      await sensor.poll();
      assert.equal(socIds.includes('om_live_head_p0'), true, 'R35 P1-4: new Page-1 P0 MUST be delivered on poll 2 despite 61-page backlog');

      // P1-6: Spontaneous `(2, null)` exit BEFORE `stopEar()`!
      let triggerSpontaneousExit!: (code: number | null, signal: NodeJS.Signals | null) => void;
      let resolveWait!: () => void;
      const waitForExit = new Promise<void>((r) => { resolveWait = r; });
      const mr = new MeetingJobRunner({
        triggers: defaultTriggers,
        meetingsDir: tmp,
        codex: { async exec<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; }, async resume<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; } },
        notifier: { async sendInterruptCard() { return { messageId: 'm' }; }, async patchCard() { return true; }, async sendWatchNudge() { return true; }, async sendDigestMessage() { return true; } },
        ports: {
          upsertCard: (c) => ({ ...c, payload_sha: 's', state: 'open', updated_at: Date.now() }) as never,
          spawnEar: (p) => {
            triggerSpontaneousExit = (c, s) => {
              p.onExit?.(c, s);
              resolveWait();
            };
            return { pid: 77777, waitForExit, kill: () => {} };
          },
        },
      });
      mr.startEarCapture('mtg_r35_p16');
      triggerSpontaneousExit(2, null);
      await waitForExit;
      assert.equal(mr.wasPartialCapture('mtg_r35_p16'), true, 'R35 P1-6: spontaneous ear exit 2 BEFORE stopEar MUST mark wasPartialCapture() === true');
      const stopRes = await mr.stopEar('mtg_r35_p16');
      assert.equal(stopRes.partialCapture, true, 'R35 P1-6: subsequent stopEar() MUST return partialCapture: true');
    }

    // ==================== Round 36 Regression Suite (4 P0 + 7 TS P1) ====================
    {
      // P0-1 & P1-1: Dotted hostname with `status`, comma region list, and `No active alerts and all incidents resolved`!
      const p01Host = parseSocAlertMessage(
        {
          message_id: 'om_r36_p01_host',
          chat_id: 'oc_soc',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          sender_type: 'bot',
          text: 'Rule: RC_BLOCK_A\nService: auth-api\nStatus: No active incidents on status.example.com have been resolved',
          create_time: 1000,
        },
        defaultTriggers.soc,
      );
      assert.equal(p01Host.recovered, false, 'R36 P0-1a: status.example.com inside negated clause MUST NOT cause false recovery');

      const p01Regions = parseSocAlertMessage(
        {
          message_id: 'om_r36_p01_reg',
          chat_id: 'oc_soc',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          sender_type: 'bot',
          text: 'Rule: RC_BLOCK_A\nService: auth-api\nStatus: No active incidents in us-east-1, us-west-2, or eu-west-1 have been resolved',
          create_time: 1001,
        },
        defaultTriggers.soc,
      );
      assert.equal(p01Regions.recovered, false, 'R36 P0-1b: comma-separated region list inside negated clause MUST NOT cause false recovery');

      const p11Affirmative = parseSocAlertMessage(
        {
          message_id: 'om_r36_p11_aff',
          chat_id: 'oc_soc',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          sender_type: 'bot',
          text: 'Rule: RC_BLOCK_A\nService: auth-api\nStatus: No active alerts and all incidents resolved',
          create_time: 1002,
        },
        defaultTriggers.soc,
      );
      assert.equal(p11Affirmative.recovered, true, 'R36 P1-1: No active alerts and all incidents resolved MUST parse as recovered=true');

      // P0-2, P1-2, P1-3 & P1-4: DB upgrade & reopen causal guarantees!
      const { SpyDb } = await import('../src/db.js');
      const { Gate } = await import('../src/gate.js');
      const { EventBus } = await import('../src/bus.js');
      const { CardStore } = await import('../src/cards.js');
      const r36DbPath = join(tmp, 'r36-reopen.sqlite');
      const gateCalc = new SpyDb(':memory:');
      const tmpGate = new Gate(gateCalc, defaultTriggers);
      const fpP02 = tmpGate.computeSocFingerprint({ rule_id: 'RULE_P02', service: 'checkout-api', error: 'Timeout' });
      const fpP12 = tmpGate.computeSocFingerprint({ rule_id: 'RULE_P12', service: 'checkout-api', error: 'Timeout' });
      const fpP13Errless = tmpGate.computeSocFingerprint({ rule_id: 'RULE_P13', service: 'checkout-api', error: '' });
      const fpP13Concrete = tmpGate.computeSocFingerprint({ rule_id: 'RULE_P13', service: 'checkout-api', error: 'Deadlock' });
      const fpP14 = tmpGate.computeSocFingerprint({ rule_id: 'RULE_P14', service: 'checkout-api', error: 'SlowQuery' });
      gateCalc.close();

      let dbR36 = new SpyDb(r36DbPath);
      const baseNow = 10_000_000;
      // P0-2 setup: pre-R32 rate-150 @300 completed with 60m cooldown, @100 arrived, R32 falsely set recovered_at on RESOLVED@200 + digest card
      dbR36.insertEvent({
        source: 'soc', ext_id: 'ev_p02_300', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_alert', fp: fpP02, score: 18, channel: 'interrupt',
        payload: { chat_id: 'oc_soc', message_id: 'ev_p02_300', rule_id: 'RULE_P02', service: 'checkout-api', error: 'Timeout', recovered: false, is_p0: true, rate_per_min: 150, raw_text: 'r150', received_at: 300 },
        received_at: 300,
      });
      dbR36.insertEvent({
        source: 'soc', ext_id: 'ev_p02_100', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_alert', fp: fpP02, score: 6, channel: 'decide',
        payload: { chat_id: 'oc_soc', message_id: 'ev_p02_100', rule_id: 'RULE_P02', service: 'checkout-api', error: 'Timeout', recovered: false, is_p0: false, rate_per_min: 1, raw_text: 'r1', received_at: 100 },
        received_at: 100,
      });
      dbR36.insertEvent({
        source: 'soc', ext_id: 'ev_p02_rec200', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP02, score: 6, channel: 'digest',
        payload: { chat_id: 'oc_soc', message_id: 'ev_p02_rec200', rule_id: 'RULE_P02', service: 'checkout-api', error: 'Timeout', recovered: true, is_p0: false, rate_per_min: null, raw_text: 'rec', received_at: 200 },
        received_at: 200,
      });
      dbR36.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at)
         VALUES (?, 's2_soc', NULL, NULL, ?, 1, ?, ?, ?, ?, 1, 1, 100, 200)`,
      ).run(
        fpP02,
        baseNow + 3_600_000,
        baseNow,
        baseNow + 100,
        JSON.stringify({ chat_id: 'oc_soc', message_id: 'ev_p02_100', rule_id: 'RULE_P02', service: 'checkout-api', error: 'Timeout', recovered: false, is_p0: false, rate_per_min: 1, raw_text: 'r1', received_at: 100 }),
        baseNow + 200,
      );
      dbR36.upsertCard({
        thread_key: `soc:${fpP02}`, job_id: null, type: 'report', channel: 'digest', lines: ['🟢 已恢复'], buttons: [], links: {},
        codex_thread: null, payload_sha: 'sha_rec', state: 'open', feishu_msg_id: null, grant_offer: false,
        detail: { scenario: 's2_soc', alert_fp: fpP02, alert_recovered: true, episode_gen: 1 }, updated_at: baseNow + 200,
      });

      // P1-2 setup: R34-contaminated payload `(400, 150, true)` after error-less `RESOLVED@300`, stale `FIRING@200`, and `FIRING@400 (rate 1)`
      dbR36.insertEvent({
        source: 'soc', ext_id: 'ev_p12_rec300', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP12, score: 6, channel: 'digest',
        payload: { chat_id: 'oc_soc', message_id: 'ev_p12_rec300', rule_id: 'RULE_P12', service: 'checkout-api', error: '', recovered: true, is_p0: false, rate_per_min: null, raw_text: 'rec', received_at: 300 },
        received_at: 300,
      });
      dbR36.insertEvent({
        source: 'soc', ext_id: 'ev_p12_200', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_alert', fp: fpP12, score: 18, channel: 'interrupt',
        payload: { chat_id: 'oc_soc', message_id: 'ev_p12_200', rule_id: 'RULE_P12', service: 'checkout-api', error: 'Timeout', recovered: false, is_p0: true, rate_per_min: 150, raw_text: 'r150', received_at: 200 },
        received_at: 200,
      });
      dbR36.insertEvent({
        source: 'soc', ext_id: 'ev_p12_400', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_alert', fp: fpP12, score: 6, channel: 'decide',
        payload: { chat_id: 'oc_soc', message_id: 'ev_p12_400', rule_id: 'RULE_P12', service: 'checkout-api', error: 'Timeout', recovered: false, is_p0: false, rate_per_min: 1, raw_text: 'r1', received_at: 400 },
        received_at: 400,
      });
      dbR36.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at)
         VALUES (?, 's2_soc', ?, NULL, NULL, 0, ?, ?, ?, NULL, 1, 0, 400, 300)`,
      ).run(
        fpP12,
        baseNow + 5_000,
        baseNow,
        baseNow,
        JSON.stringify({ chat_id: 'oc_soc', message_id: 'ev_p12_400', rule_id: 'RULE_P12', service: 'checkout-api', error: 'Timeout', recovered: false, is_p0: true, rate_per_min: 150, raw_text: 'r1', received_at: 400 }),
      );

      // P1-3 setup: Error-less `RESOLVED@300` recorded on R33 `be86bac` BEFORE any firing (no `soc:rec_wm` cursor yet!)
      dbR36.insertEvent({
        source: 'soc', ext_id: 'ev_p13_rec300', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP13Errless, score: 6, channel: 'digest',
        payload: { chat_id: 'oc_soc', message_id: 'ev_p13_rec300', rule_id: 'RULE_P13', service: 'checkout-api', error: '', recovered: true, is_p0: false, rate_per_min: null, raw_text: 'rec', received_at: 300 },
        received_at: 300,
      });

      // P1-4 setup: Generation 1 rate-150 `@100` completed & cooldown expired without recovery; Generation 2 ingested rate-1 `@500`
      dbR36.insertEvent({
        source: 'soc', ext_id: 'ev_p14_g1', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_alert', fp: fpP14, score: 18, channel: 'interrupt',
        payload: { chat_id: 'oc_soc', message_id: 'ev_p14_g1', rule_id: 'RULE_P14', service: 'checkout-api', error: 'SlowQuery', recovered: false, is_p0: true, rate_per_min: 150, raw_text: 'g1', received_at: 100 },
        received_at: 100,
      });
      const g2EvRes = dbR36.insertEvent({
        source: 'soc', ext_id: 'ev_p14_g2', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_alert', fp: fpP14, score: 6, channel: 'decide',
        payload: { chat_id: 'oc_soc', message_id: 'ev_p14_g2', rule_id: 'RULE_P14', service: 'checkout-api', error: 'SlowQuery', recovered: false, is_p0: false, rate_per_min: 1, raw_text: 'g2', received_at: 500 },
        received_at: 500,
      });
      assert.equal(g2EvRes.inserted, true);
      dbR36.startFingerprintEpisode(fpP14, 's2_soc', baseNow + 10_000, baseNow, {
        chat_id: 'oc_soc', message_id: 'ev_p14_g1', rule_id: 'RULE_P14', service: 'checkout-api', error: 'SlowQuery', recovered: false, is_p0: true, rate_per_min: 150, raw_text: 'g1', received_at: 100,
      });
      dbR36.startFingerprintEpisode(fpP14, 's2_soc', baseNow + 20_000, baseNow + 4_000_000, {
        chat_id: 'oc_soc', message_id: 'ev_p14_g2', rule_id: 'RULE_P14', service: 'checkout-api', error: 'SlowQuery', recovered: false, is_p0: false, rate_per_min: 1, raw_text: 'g2', received_at: 500,
      });

      dbR36.close();
      dbR36 = new SpyDb(r36DbPath);

      // Verify P0-2: cooldown cleared, due immediately, and false recovery digest card collapsed!
      const p02Rec = dbR36.getFingerprint(fpP02)!;
      assert.equal(p02Rec.recovered_at, null);
      assert.equal(p02Rec.cooldown_until, null, 'R36 P0-2: reopenFalseRecovery MUST clear cooldown_until');
      assert.equal(p02Rec.payload?.rate_per_min, 150);
      assert.equal(dbR36.listDueFingerprints(baseNow + 60_000).some((f) => f.fp === fpP02), true, 'R36 P0-2: next tick 1m later MUST claim reopened P0');
      assert.equal(dbR36.getCard(`soc:${fpP02}`)?.state, 'collapsed', 'R36 P0-2: false recovery digest card MUST be collapsed');

      // Verify P1-2: R34-contaminated `(400, 150, true)` repaired back to `(400, 1, false)`!
      const p12Rec = dbR36.getFingerprint(fpP12)!;
      assert.equal(p12Rec.payload?.rate_per_min, 1, 'R36 P1-2: contaminated rate_per_min=150 MUST be repaired to 1');
      assert.equal(p12Rec.payload?.is_p0, false, 'R36 P1-2: contaminated is_p0=true MUST be repaired to false');

      // Verify P1-3: R33 error-less recovery watermark backfilled to `300`, protecting against `FIRING@200`!
      assert.equal(dbR36.getRuleServiceRecoveryWatermark('RULE_P13', 'checkout-api'), 300, 'R36 P1-3: R33 error-less recovery watermark MUST upgrade to 300');
      void fpP13Concrete;

      // Verify P1-4: Generation 2 retains `(1, false)` after reopen (never imports Gen 1 `(150, true)`)!
      const p14Rec = dbR36.getFingerprint(fpP14)!;
      assert.equal(p14Rec.episode_gen, 2);
      assert.equal(p14Rec.payload?.rate_per_min, 1, 'R36 P1-4: Generation 2 MUST NOT import Generation 1 rate 150 on reopen');
      assert.equal(p14Rec.payload?.is_p0, false, 'R36 P1-4: Generation 2 MUST NOT import Generation 1 is_p0=true on reopen');

      // Verify P1-5: `listUnsentOpenInterruptCards()` finds an unsent interrupt card behind 205 newer delivered interrupt cards!
      dbR36.upsertCard({
        thread_key: 'soc:unsent_old_p0', job_id: 'j0', type: 'report', channel: 'interrupt', lines: ['P0'], buttons: [], links: {},
        codex_thread: null, payload_sha: 'sha0', state: 'open', feishu_msg_id: null, grant_offer: false,
        detail: { scenario: 's2_soc', episode_gen: 1 }, updated_at: 1000,
      });
      for (let i = 1; i <= 205; i++) {
        dbR36.upsertCard({
          thread_key: `soc:delivered_${i}`, job_id: `j${i}`, type: 'report', channel: 'interrupt', lines: [`P0 #${i}`], buttons: [], links: {},
          codex_thread: null, payload_sha: `sha_${i}`, state: 'open', feishu_msg_id: `om_delivered_${i}`, grant_offer: false,
          detail: { scenario: 's2_soc', episode_gen: 1 }, updated_at: 1000 + i,
        });
      }
      const unsentCards = dbR36.listUnsentOpenInterruptCards();
      assert.equal(unsentCards.some((c) => c.thread_key === 'soc:unsent_old_p0'), true, 'R36 P1-5: unsent interrupt card behind >200 open cards MUST be found');

      // Verify P0-3 (& R38 P1-10): Late send receipt from Outage 1 (`episode_gen = 1`) MUST NOT attach onto Outage 2 (`episode_gen = 2`),
      // MUST NOT patch Outage 1's remote message with Outage 2's card, and MUST send Outage 1's compensating recovery patch!
      const busP03 = new EventBus();
      const patchedCards: Array<{ mid: string; lines: string[]; recovered?: boolean }> = [];
      const csP03 = new CardStore(dbR36, busP03, {
        notifier: {
          async sendInterruptCard() { return { messageId: 'om_new' }; },
          async patchCard(mid, card) {
            patchedCards.push({ mid, lines: [...card.lines], recovered: card.detail.alert_recovered });
            return true;
          },
          async sendWatchNudge() { return true; },
          async sendDigestMessage() { return true; },
        },
      });
      const g1Card = csP03.upsertSync({
        thread_key: 'soc:r36_p03', type: 'report', channel: 'interrupt', lines: ['Outage 1'], buttons: [],
        detail: { scenario: 's2_soc', episode_gen: 1 },
      });
      const g1Epoch = csP03.getRemoteBindingEpoch('soc:r36_p03');
      csP03.upsertSync({
        thread_key: 'soc:r36_p03', type: 'report', channel: 'digest', lines: ['Recovered 1'], buttons: [],
        detail: { scenario: 's2_soc', episode_gen: 1, alert_recovered: true },
      });
      csP03.upsertSync({
        thread_key: 'soc:r36_p03', type: 'report', channel: 'interrupt', lines: ['Outage 2'], buttons: [],
        detail: { scenario: 's2_soc', episode_gen: 2, alert_recovered: false },
      });
      csP03.attachFeishuMessage('soc:r36_p03', 'om_old_outage_1', g1Card.payload_sha, 1, g1Epoch);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(csP03.get('soc:r36_p03')?.feishu_msg_id, null, 'R36 P0-3: Outage 1 late receipt MUST NOT attach onto Outage 2');
      assert.equal(
        patchedCards.some((p) => p.mid === 'om_old_outage_1' && p.lines.includes('Outage 2')),
        false,
        'R36 P0-3: Outage 1 message MUST NOT be patched with Outage 2 card',
      );
      assert.equal(
        patchedCards.some((p) => p.mid === 'om_old_outage_1' && p.recovered === true && p.lines.includes('Recovered 1')),
        true,
        'R38 P1-10: Outage 1 message MUST receive Generation 1 compensating recovery patch',
      );
      dbR36.close();

      // P0-4 & P1-6: Multi-page burst (>50 head messages -> message 301) AND HTTP 503 on backlog token while Page 1 has live P0!
      const chatMsgs: Array<{ id: number; text: string }> = [];
      for (let i = 1; i <= 300; i++) {
        chatMsgs.push({ id: i, text: `Rule: HIST_${i}\nService: auth\nError: E\nStatus: FIRING` });
      }
      let failHist503 = false;
      const seenChatIds = new Set<string>();
      const seenAtMeIds = new Set<string>();
      const p04Cursors = new Map<string, string>();
      const p04Sensor = new FeishuSensor({
        triggers: { ...defaultTriggers, soc: { ...defaultTriggers.soc, chats: ['oc_burst'] }, feishu: { ...defaultTriggers.feishu, at_me_sweep_s: 0 } },
        selfUserId: 'ou_me',
        cmd: {
          async run(_bin, args) {
            if (args.includes('+chat-list')) {
              return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [{ chat_id: 'oc_burst', chat_type: 'group', last_message_time: '9999999' }] } }), stderr: '' };
            }
            if (args.includes('+chat-messages-list') || args.includes('+messages-search')) {
              const isAtMe = args.includes('+messages-search');
              const ptIdx = args.indexOf('--page-token');
              const pt = ptIdx >= 0 ? args[ptIdx + 1]! : null;
              if (pt && failHist503 && pt.startsWith('off_')) {
                const off = Number(pt.slice(4));
                if (off >= 250) {
                  return { code: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable' };
                }
              }
              const desc = [...chatMsgs].reverse();
              const offset = pt && pt.startsWith('off_') ? Number(pt.slice(4)) : 0;
              const slice = desc.slice(offset, offset + 50);
              const nextOffset = offset + 50;
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: nextOffset < desc.length,
                    page_token: nextOffset < desc.length ? `off_${nextOffset}` : undefined,
                    items: slice.map((m) => ({
                      message_id: isAtMe ? `at_${m.id}` : `om_${m.id}`,
                      chat_id: isAtMe ? 'oc_atme_grp' : 'oc_burst',
                      chat_type: 'group',
                      sender: { id: 'ou_alice', sender_type: 'user' },
                      create_time: String(m.id * 1000),
                      is_at_me: isAtMe,
                      body: { content: JSON.stringify({ text: isAtMe ? `请帮忙看看问题 #${m.id}?` : m.text }) },
                    })),
                  },
                }),
                stderr: '',
              };
            }
            return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [] } }), stderr: '' };
          },
        },
        ports: {
          getCursor: (k) => p04Cursors.get(k) ?? null,
          setCursor: (k, v) => { p04Cursors.set(k, v); },
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: (al) => { seenChatIds.add(al.message_id); },
          onMeegoPush: () => {},
          onReplyMessage: (ev) => { seenAtMeIds.add(ev.message_id); },
        },
      });

      // Poll 1: reads 300..51 (5 pages of 50), saves continuation `off_250` with `head_ts = 300_000`
      await p04Sensor.poll();
      assert.equal(seenChatIds.has('om_300'), true);
      assert.equal(seenChatIds.has('om_50'), false);

      // P1-6: Insert live P0 301 while historical token `off_250` returns HTTP 503!
      chatMsgs.push({ id: 301, text: 'Rule: RC_BLOCK_301\nService: auth\nError: P0\nStatus: FIRING' });
      failHist503 = true;
      await p04Sensor.poll();
      assert.equal(seenChatIds.has('om_301'), true, 'R36 P1-6 (chat): live P0 on Page 1 MUST be delivered even when backlog token returns 503');
      assert.equal(seenAtMeIds.has('at_301'), true, 'R36 P1-6 (@me): live @me on Page 1 MUST be delivered even when backlog token returns 503');

      // P0-4: Insert 302..352 (51 more messages -> 302 is on Page 2!) and restore healthy history!
      failHist503 = false;
      for (let i = 302; i <= 352; i++) {
        chatMsgs.push({ id: i, text: `Rule: RC_BLOCK_${i}\nService: auth\nError: P0\nStatus: FIRING` });
      }
      await p04Sensor.poll();
      assert.equal(seenChatIds.has('om_302'), true, 'R36 P0-4 (chat): message 302 on head Page 2 MUST NOT be skipped');
      assert.equal(seenAtMeIds.has('at_302'), true, 'R36 P0-4 (@me): @me message 302 on head Page 2 MUST NOT be skipped');
      assert.equal(seenChatIds.has('om_1'), true, 'R36 P0-4: historical backlog 50..1 MUST also drain cleanly');

      // P1-8: Unsolicited external `SIGTERM` BEFORE `stopEar()` MUST mark `partialCapture = true`!
      let triggerExtSigterm!: (code: number | null, signal: NodeJS.Signals | null) => void;
      let resolveSigWait!: () => void;
      const sigWait = new Promise<void>((r) => { resolveSigWait = r; });
      const mrSig = new MeetingJobRunner({
        triggers: defaultTriggers,
        meetingsDir: tmp,
        codex: { async exec<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; }, async resume<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; } },
        notifier: { async sendInterruptCard() { return { messageId: 'm' }; }, async patchCard() { return true; }, async sendWatchNudge() { return true; }, async sendDigestMessage() { return true; } },
        ports: {
          upsertCard: (c) => ({ ...c, payload_sha: 's', state: 'open', updated_at: Date.now() }) as never,
          spawnEar: (p) => {
            triggerExtSigterm = (c, s) => {
              p.onExit?.(c, s);
              resolveSigWait();
            };
            return { pid: 88888, waitForExit: sigWait, kill: () => {} };
          },
        },
      });
      mrSig.startEarCapture('mtg_r36_p18');
      triggerExtSigterm(null, 'SIGTERM');
      await sigWait;
      assert.equal(mrSig.wasPartialCapture('mtg_r36_p18'), true, 'R36 P1-8: unsolicited external SIGTERM MUST mark wasPartialCapture() === true');
      assert.equal((await mrSig.stopEar('mtg_r36_p18')).partialCapture, true, 'R36 P1-8: stopEar() after unsolicited SIGTERM MUST return partialCapture: true');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Round 37: resolves all 9 P0 and 6 P1 findings (parenthetical/comma status, persisted false-recovery reparse, sequential c7a4408 upgrade, causal watermark replay, legacy P0 claim floor, legacy card gen reopen & patch epoch guard, gap-interval cursor across double burst/410 fail/expired+503/page2-503/consumer fail, and real SIGTERM ear exit)', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'spy-r37-'));
  try {
    const { TriggersConfigSchema } = await import('../src/config.js');
    const defaultTriggers = TriggersConfigSchema.parse({});
    const { SpyDb } = await import('../src/db.js');
    const { Gate } = await import('../src/gate.js');
    const { EventBus } = await import('../src/bus.js');
    const { CardStore } = await import('../src/cards.js');

    // 1. P0-1 & P1-1: Parenthetical inside negated status & affirmative comma clause `No active alerts, incident resolved`
    {
      const p01Paren = parseSocAlertMessage(
        {
          message_id: 'om_r37_p01',
          chat_id: 'oc_soc',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          sender_type: 'bot',
          text: 'Rule: RC_BLOCK_A\nService: checkout\nError: Timeout\nStatus: No active incidents (including checkout) have been resolved',
          create_time: 1000,
        },
        defaultTriggers.soc,
      );
      assert.equal(p01Paren.recovered, false, 'R37 P0-1: parenthetical inside negated sentence MUST stay recovered=false');

      const p11Comma = parseSocAlertMessage(
        {
          message_id: 'om_r37_p11',
          chat_id: 'oc_soc',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          sender_type: 'bot',
          text: 'Rule: RC_BLOCK_A\nService: checkout\nStatus: No active alerts, incident resolved',
          create_time: 1001,
        },
        defaultTriggers.soc,
      );
      assert.equal(p11Comma.recovered, true, 'R37 P1-1: No active alerts, incident resolved MUST parse as recovered=true');
    }

    // 2. P0-2, P0-3, P0-4, P0-5 & P1-2: Atomic SQLite upgrade backfills
    {
      const dbPath = join(tmp, 'r37-upgrade.sqlite');
      let db = new SpyDb(dbPath);
      const gate = new Gate(db, defaultTriggers);
      const baseNow = 10_000_000;

      // P0-2: Persisted `soc_recovered` row created by parent parser on negated hostname status `@200` after `FIRING@100`
      const fpP02 = gate.computeSocFingerprint({ rule_id: 'RC_BLOCK_HOST', service: 'auth', error: 'Timeout' });
      db.insertEvent({
        source: 'soc', ext_id: 'r37_p02_100', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_alert', fp: fpP02, score: 18, channel: 'interrupt',
        payload: { chat_id: 'oc_soc', message_id: 'r37_p02_100', rule_id: 'RC_BLOCK_HOST', service: 'auth', error: 'Timeout', recovered: false, is_p0: true, rate_per_min: 150, raw_text: 'Rule: RC_BLOCK_HOST\nService: auth\nError: Timeout\nStatus: FIRING', received_at: 100 },
        received_at: 100,
      });
      db.insertEvent({
        source: 'soc', ext_id: 'r37_p02_200', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP02, score: 6, channel: 'digest',
        payload: { chat_id: 'oc_soc', message_id: 'r37_p02_200', rule_id: 'RC_BLOCK_HOST', service: 'auth', error: 'Timeout', recovered: true, is_p0: false, rate_per_min: null, raw_text: 'Rule: RC_BLOCK_HOST\nService: auth\nError: Timeout\nStatus: No active incidents on status.example.com have been resolved', received_at: 200 },
        received_at: 200,
      });
      db.recordRuleServiceRecoveryWatermark('RC_BLOCK_HOST', 'auth', 200, 200);
      db.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at)
         VALUES (?, 's2_soc', NULL, NULL, NULL, 0, ?, ?, ?, 200, 1, 0, 100, 200)`,
      ).run(fpP02, baseNow, baseNow, JSON.stringify({ rule_id: 'RC_BLOCK_HOST', service: 'auth', error: 'Timeout', is_p0: true, rate_per_min: 150, received_at: 100 }));

      // P0-3: Sequential upgrade from `c7a4408` (where `recovered_at` was ALREADY cleared to NULL while `cooldown_until = 13_600_000`, `group_until = due`, and open recovery card remained!)
      const fpP03 = gate.computeSocFingerprint({ rule_id: 'RC_BLOCK_SEQ', service: 'auth', error: 'Timeout' });
      db.insertEvent({
        source: 'soc', ext_id: 'r37_p03_300', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_alert', fp: fpP03, score: 18, channel: 'interrupt',
        payload: { chat_id: 'oc_soc', message_id: 'r37_p03_300', rule_id: 'RC_BLOCK_SEQ', service: 'auth', error: 'Timeout', recovered: false, is_p0: true, rate_per_min: 150, raw_text: 'f', received_at: 300 },
        received_at: 300,
      });
      db.insertEvent({
        source: 'soc', ext_id: 'r37_p03_rec200', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP03, score: 6, channel: 'digest',
        payload: { chat_id: 'oc_soc', message_id: 'r37_p03_rec200', rule_id: 'RC_BLOCK_SEQ', service: 'auth', error: 'Timeout', recovered: true, is_p0: false, rate_per_min: null, raw_text: 'Rule: RC_BLOCK_SEQ\nService: auth\nError: Timeout\nStatus: RESOLVED', received_at: 200 },
        received_at: 200,
      });
      db.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at)
         VALUES (?, 's2_soc', ?, NULL, ?, 1, ?, ?, ?, NULL, 1, 1, 300, 200)`,
      ).run(fpP03, baseNow + 100, baseNow + 3_600_000, baseNow, baseNow + 100, JSON.stringify({ rule_id: 'RC_BLOCK_SEQ', service: 'auth', error: 'Timeout', is_p0: true, rate_per_min: 150, received_at: 300 }));
      db.upsertCard({
        thread_key: `soc:${fpP03}`, job_id: null, type: 'report', channel: 'digest', lines: ['🟢 已恢复'], buttons: [], links: {},
        codex_thread: null, payload_sha: 'sha_seq', state: 'open', feishu_msg_id: null, grant_offer: false,
        detail: { scenario: 's2_soc', alert_fp: fpP03, alert_recovered: true, episode_gen: 1 }, updated_at: baseNow + 200,
      });

      // P0-4a (forward): A@100 (`id=1`), B@400 (`id=2`), then error-less RESOLVED@300 (`id=3`) -> 2 active fps at ingestion, watermark MUST stay 0!
      const fpP04A = gate.computeSocFingerprint({ rule_id: 'RULE_P04_FWD', service: 'pay', error: 'ErrA' });
      const fpP04B = gate.computeSocFingerprint({ rule_id: 'RULE_P04_FWD', service: 'pay', error: 'ErrB' });
      const fpP04Rec = gate.computeSocFingerprint({ rule_id: 'RULE_P04_FWD', service: 'pay', error: '' });
      db.insertEvent({
        source: 'soc', ext_id: 'r37_p04a_100', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_alert', fp: fpP04A, score: 6, channel: 'decide',
        payload: { rule_id: 'RULE_P04_FWD', service: 'pay', error: 'ErrA', recovered: false, received_at: 100 }, received_at: 100,
      });
      db.insertEvent({
        source: 'soc', ext_id: 'r37_p04b_400', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_alert', fp: fpP04B, score: 6, channel: 'decide',
        payload: { rule_id: 'RULE_P04_FWD', service: 'pay', error: 'ErrB', recovered: false, received_at: 400 }, received_at: 400,
      });
      db.insertEvent({
        source: 'soc', ext_id: 'r37_p04_rec300', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP04Rec, score: 6, channel: 'digest',
        payload: { rule_id: 'RULE_P04_FWD', service: 'pay', error: '', recovered: true, raw_text: 'Rule: RULE_P04_FWD\nService: pay\nStatus: RESOLVED', received_at: 300 }, received_at: 300,
      });

      // P0-4b (inverse R33): error-less RESOLVED@300 (`id` first!), then two older R33 firing rows `@100` and `@200` -> watermark MUST become 300!
      const fpP04InvRec = gate.computeSocFingerprint({ rule_id: 'RULE_P04_INV', service: 'pay', error: '' });
      const fpP04Inv1 = gate.computeSocFingerprint({ rule_id: 'RULE_P04_INV', service: 'pay', error: 'Old1' });
      const fpP04Inv2 = gate.computeSocFingerprint({ rule_id: 'RULE_P04_INV', service: 'pay', error: 'Old2' });
      db.insertEvent({
        source: 'soc', ext_id: 'r37_p04i_rec300', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP04InvRec, score: 6, channel: 'digest',
        payload: { rule_id: 'RULE_P04_INV', service: 'pay', error: '', recovered: true, raw_text: 'Rule: RULE_P04_INV\nService: pay\nStatus: RESOLVED', received_at: 300 }, received_at: 300,
      });
      db.insertEvent({
        source: 'soc', ext_id: 'r37_p04i_100', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_alert', fp: fpP04Inv1, score: 6, channel: 'decide',
        payload: { rule_id: 'RULE_P04_INV', service: 'pay', error: 'Old1', recovered: false, received_at: 100 }, received_at: 100,
      });
      db.insertEvent({
        source: 'soc', ext_id: 'r37_p04i_200', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_alert', fp: fpP04Inv2, score: 6, channel: 'decide',
        payload: { rule_id: 'RULE_P04_INV', service: 'pay', error: 'Old2', recovered: false, received_at: 200 }, received_at: 200,
      });

      // P0-5: Legacy `episode_event_floor_id = 0` row in Generation 2 where rate-150 started `group_wait` and rate-1 claimed after `group_until` (`hits = 0, is_p0 = true`)
      const fpP05 = gate.computeSocFingerprint({ rule_id: 'RULE_P05', service: 'pay', error: 'Latency' });
      db.insertEvent({
        source: 'soc', ext_id: 'r37_p05_g1', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_alert', fp: fpP05, score: 6, channel: 'decide',
        payload: { rule_id: 'RULE_P05', service: 'pay', error: 'Latency', recovered: false, is_p0: false, rate_per_min: 1, received_at: 100 }, received_at: 100,
      });
      db.insertEvent({
        source: 'soc', ext_id: 'r37_p05_g2_p0', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_alert', fp: fpP05, score: 18, channel: 'interrupt',
        payload: { rule_id: 'RULE_P05', service: 'pay', error: 'Latency', recovered: false, is_p0: true, rate_per_min: 150, received_at: 500 }, received_at: 500,
      });
      db.insertEvent({
        source: 'soc', ext_id: 'r37_p05_g2_r1', chat_id: 'oc_soc', sender_id: 'soc', kind: 'soc_alert', fp: fpP05, score: 6, channel: 'decide',
        payload: { rule_id: 'RULE_P05', service: 'pay', error: 'Latency', recovered: false, is_p0: false, rate_per_min: 1, received_at: 560 }, received_at: 560,
      });
      db.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at, episode_event_floor_id)
         VALUES (?, 's2_soc', NULL, 'job_g2', NULL, 0, ?, ?, ?, NULL, 2, 0, 560, 0, 0)`,
      ).run(fpP05, baseNow, baseNow + 560, JSON.stringify({ rule_id: 'RULE_P05', service: 'pay', error: 'Latency', recovered: false, is_p0: true, rate_per_min: 150, received_at: 560 }));

      db.close();
      db = new SpyDb(dbPath);

      // Assert P0-2
      const p02After = db.getFingerprint(fpP02)!;
      assert.equal(p02After.recovered_at, null, 'R37 P0-2: persisted false recovery row MUST be reclassified and reopen fp');
      assert.equal(db.getRuleServiceRecoveryWatermark('RC_BLOCK_HOST', 'auth'), 0, 'R37 P0-2: false recovery watermark MUST be cleared');

      // Assert P0-3
      const p03After = db.getFingerprint(fpP03)!;
      assert.equal(p03After.cooldown_until, null, 'R37 P0-3: sequential upgrade from c7a4408 MUST clear cooldown_until');
      assert.equal(p03After.fix_attempts, 0);
      assert.equal(p03After.episode_gen, 2);
      assert.equal(db.listDueFingerprints(baseNow + 60_000).some((f) => f.fp === fpP03), true, 'R37 P0-3: due check 1m later MUST return fp');
      assert.equal(db.getCard(`soc:${fpP03}`)?.state, 'collapsed', 'R37 P0-3: stale recovery digest card MUST be collapsed');

      // Assert P0-4a & P0-4b
      assert.equal(db.getRuleServiceRecoveryWatermark('RULE_P04_FWD', 'pay'), 0, 'R37 P0-4a: 2 active fps at ingestion MUST keep watermark 0 across restart');
      assert.equal(db.getRuleServiceRecoveryWatermark('RULE_P04_INV', 'pay'), 300, 'R37 P0-4b: R33 error-less recovery before delayed older firings MUST reconstruct watermark 300');

      // Assert P0-5
      const p05After = db.getFingerprint(fpP05)!;
      assert.equal(p05After.payload?.is_p0, true, 'R37 P0-5: legacy floor=0 Gen-2 P0 claimed by rate-1 MUST retain is_p0=true');
      assert.equal(p05After.payload?.rate_per_min, 150, 'R37 P0-5: legacy floor=0 Gen-2 P0 claimed by rate-1 MUST retain rate 150');

      // 3. P0-6 & P1-3: Legacy SOC card without `episode_gen` -> Gen 2 reopen, AND queued patch on `msg1` isolated from Gen 2 recovery!
      const bus = new EventBus();
      const patchCalls: Array<{ mid: string; lines: string[]; gen: unknown }> = [];
      let releaseSlowPatch!: () => void;
      const slowPatchGate = new Promise<void>((r) => { releaseSlowPatch = r; });
      let patchCallIdx = 0;
      const cs = new CardStore(db, bus, {
        notifier: {
          async sendInterruptCard() { return { messageId: 'om_fresh' }; },
          async patchCard(mid, card) {
            patchCallIdx++;
            if (patchCallIdx === 1) await slowPatchGate;
            patchCalls.push({ mid, lines: [...card.lines], gen: card.detail.episode_gen });
            return true;
          },
          async sendWatchNudge() { return true; },
          async sendDigestMessage() { return true; },
        },
      });

      // P0-6: Open legacy SOC interrupt card with `feishu_msg_id: 'old-msg'` and NO `detail.episode_gen`, then upsert Gen 2!
      cs.upsertSync({
        thread_key: 'soc:r37_p06', type: 'report', channel: 'interrupt', lines: ['Legacy Outage'], buttons: [],
        feishu_msg_id: 'old-msg', detail: { scenario: 's2_soc' },
      });
      const gen2FromLegacy = cs.upsertSync({
        thread_key: 'soc:r37_p06', type: 'report', channel: 'interrupt', lines: ['Gen 2 Outage'], buttons: [],
        detail: { scenario: 's2_soc', episode_gen: 2 },
      });
      assert.equal(gen2FromLegacy.feishu_msg_id, null, 'R37 P0-6: Gen 2 after legacy card without episode_gen MUST clear feishu_msg_id');
      assert.equal(db.listUnsentOpenInterruptCards().some((c) => c.thread_key === 'soc:r37_p06'), true, 'R37 P0-6: Gen 2 MUST appear in listUnsentOpenInterruptCards()');

      // P1-3: Queue slow patch #1 + queued patch #2 for `msg1` (Gen 1), reopen as Gen 2, recover Gen 2 (`feishu_msg_id: null`), then let patches run!
      cs.upsertSync({
        thread_key: 'soc:r37_p13', type: 'report', channel: 'interrupt', lines: ['Gen 1 Live'], buttons: [],
        feishu_msg_id: 'msg1', detail: { scenario: 's2_soc', episode_gen: 1 },
      });
      const p1 = cs.scheduleFeishuPatch('msg1', 'soc:r37_p13');
      const p2 = cs.scheduleFeishuPatch('msg1', 'soc:r37_p13');
      cs.upsertSync({
        thread_key: 'soc:r37_p13', type: 'report', channel: 'interrupt', lines: ['Gen 2 Live'], buttons: [],
        detail: { scenario: 's2_soc', episode_gen: 2, alert_recovered: false },
      });
      cs.upsertSync({
        thread_key: 'soc:r37_p13', type: 'report', channel: 'digest', lines: ['Gen 2 Recovered'], buttons: [],
        detail: { scenario: 's2_soc', episode_gen: 2, alert_recovered: true },
      });
      releaseSlowPatch();
      await Promise.all([p1, p2]);
      assert.equal(
        patchCalls.some((c) => c.mid === 'msg1' && c.lines.includes('Gen 2 Recovered')),
        false,
        'R37 P1-3: msg1 MUST NEVER receive Generation 2 recovery patch',
      );

      db.close();
    }

    // 4. P0-7, P0-8, P0-9, P1-4, P1-5: Gap-interval cursor (`PaginationGap[]`) + fault-isolated consumer across chat & `@me`!
    {
      // Helper creating a message-anchored paginating mock (`after_<id>` token = items strictly below `<id>`, 50 per page!)
      const runGapScenario = async (mode: 'double_burst_p07' | 'fail_410_p08' | 'expired_503_p09' | 'page2_503_p14' | 'hist_throw_p15') => {
        const items: number[] = [];
        const cursors = new Map<string, string>();
        const deliveredChat = new Set<number>();
        const deliveredAtMe = new Set<number>();
        let failMsgOnce: number | null = null;
        let expireSpecificToken: string | null = null;
        let failPage1OnRescan = false;
        let failPage2Http503 = false;
        let sawChatPage1CallsInPoll = 0;
        let sawAtMePage1CallsInPoll = 0;

        const sensor = new FeishuSensor({
          triggers: {
            ...defaultTriggers,
            soc: { ...defaultTriggers.soc, chats: ['oc_gap'] },
            feishu: { ...defaultTriggers.feishu, at_me_sweep_s: 0 },
          },
          selfUserId: 'ou_me',
          cmd: {
            async run(_bin, args) {
              if (args.includes('+chat-list')) {
                return {
                  code: 0,
                  stdout: JSON.stringify({ data: { has_more: false, items: [{ chat_id: 'oc_gap', chat_type: 'group', last_message_time: '999999999' }] } }),
                  stderr: '',
                };
              }
              if (args.includes('+chat-messages-list') || args.includes('+messages-search')) {
                const isAtMe = args.includes('+messages-search');
                const ptIdx = args.indexOf('--page-token');
                const pt = ptIdx >= 0 ? args[ptIdx + 1]! : null;
                if (!pt) {
                  if (isAtMe) sawAtMePage1CallsInPoll++;
                  else sawChatPage1CallsInPoll++;
                  const calls = isAtMe ? sawAtMePage1CallsInPoll : sawChatPage1CallsInPoll;
                  if (failPage1OnRescan && calls >= 2) {
                    return { code: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable' };
                  }
                }
                if (pt && expireSpecificToken && pt === expireSpecificToken) {
                  return { code: 1, stdout: '', stderr: 'invalid page_token: expired cursor' };
                }
                if (pt && failPage2Http503) {
                  return { code: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable' };
                }
                const desc = [...items].sort((a, b) => b - a);
                let startIdx = 0;
                if (pt && pt.startsWith('below_')) {
                  const anchorId = Number(pt.slice(6));
                  startIdx = desc.findIndex((x) => x < anchorId);
                  if (startIdx < 0) startIdx = desc.length;
                }
                const slice = desc.slice(startIdx, startIdx + 50);
                const hasMore = startIdx + 50 < desc.length && slice.length > 0;
                const nextTok = hasMore ? `below_${slice[slice.length - 1]!}` : undefined;
                return {
                  code: 0,
                  stdout: JSON.stringify({
                    data: {
                      has_more: hasMore,
                      page_token: nextTok,
                      items: slice.map((n) => ({
                        message_id: isAtMe ? `at_${n}` : `om_${n}`,
                        chat_id: isAtMe ? 'oc_at_gap' : 'oc_gap',
                        chat_type: 'group',
                        sender: { id: 'ou_alice', sender_type: 'user' },
                        create_time: String(n * 1000),
                        is_at_me: isAtMe,
                        body: { content: JSON.stringify({ text: isAtMe ? `请确认问题 #${n}?` : `Rule: RC_BLOCK_${n}\nService: auth\nError: E\nStatus: FIRING` }) },
                      })),
                    },
                  }),
                  stderr: '',
                };
              }
              return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [] } }), stderr: '' };
            },
          },
          ports: {
            getCursor: (k) => cursors.get(k) ?? null,
            setCursor: (k, v) => { cursors.set(k, v); },
            getWaitByChat: () => null,
            onSelfReply: () => {},
            onWaitReply: () => {},
            onSocAlert: async (al) => {
              const n = Number(al.message_id.slice(3));
              if (failMsgOnce === n) {
                if (mode === 'fail_410_p08') failMsgOnce = null;
                throw new Error(`simulated_soc_handler_error_${n}`);
              }
              deliveredChat.add(n);
            },
            onMeegoPush: () => {},
            onReplyMessage: async (ev) => {
              const n = Number(ev.message_id.slice(3));
              if (failMsgOnce === n && mode === 'hist_throw_p15') {
                throw new Error(`simulated_atme_handler_error_${n}`);
              }
              deliveredAtMe.add(n);
            },
          },
        });

        const doPoll = async () => {
          sawChatPage1CallsInPoll = 0;
          sawAtMePage1CallsInPoll = 0;
          await sensor.poll();
        };

        if (mode === 'double_burst_p07') {
          for (let i = 1; i <= 300; i++) items.push(i);
          await doPoll();
          for (let i = 301; i <= 600; i++) items.push(i);
          await doPoll();
          for (let i = 601; i <= 660; i++) items.push(i);
          await doPoll();
          await doPoll();
          for (let n = 601; n <= 610; n++) {
            assert.equal(deliveredChat.has(n), true, `R37 P0-7 (chat): message ${n} MUST NOT be lost`);
            assert.equal(deliveredAtMe.has(n), true, `R37 P0-7 (@me): message ${n} MUST NOT be lost`);
          }
          assert.equal(deliveredChat.size, 660, 'R37 P0-7: all 660 chat messages MUST be delivered');
          assert.equal(deliveredAtMe.size, 660, 'R37 P0-7: all 660 @me messages MUST be delivered');
        } else if (mode === 'fail_410_p08') {
          for (let i = 1; i <= 300; i++) items.push(i);
          await doPoll();
          for (let i = 301; i <= 600; i++) items.push(i);
          failMsgOnce = 410;
          await doPoll();
          await doPoll();
          await doPoll();
          assert.equal(deliveredChat.has(410), true, 'R37 P0-8: message 410 MUST be retried and delivered');
          assert.equal(deliveredChat.size, 600, 'R37 P0-8: all 600 messages including 301..550 MUST be delivered');
        } else if (mode === 'expired_503_p09') {
          for (let i = 1; i <= 300; i++) items.push(i);
          await doPoll();
          items.push(301);
          expireSpecificToken = 'below_51';
          failPage1OnRescan = true;
          await doPoll();
          assert.equal(deliveredChat.has(301), true);
          expireSpecificToken = null;
          failPage1OnRescan = false;
          await doPoll();
          await doPoll();
          assert.equal(deliveredChat.has(1), true, 'R37 P0-9 (chat): message 1 MUST be recovered after expired token + 503 rescan');
          assert.equal(deliveredAtMe.has(1), true, 'R37 P0-9 (@me): message 1 MUST be recovered after expired token + 503 rescan');
        } else if (mode === 'page2_503_p14') {
          for (let i = 1; i <= 50; i++) items.push(i);
          await doPoll();
          for (let i = 51; i <= 101; i++) items.push(i);
          failPage2Http503 = true;
          await doPoll();
          assert.equal(deliveredChat.has(101), true, 'R37 P1-4 (chat): live head 101 on Page 1 MUST deliver despite Page 2 503');
          assert.equal(deliveredAtMe.has(101), true, 'R37 P1-4 (@me): live head 101 on Page 1 MUST deliver despite Page 2 503');
          failPage2Http503 = false;
          await doPoll();
          assert.equal(deliveredChat.has(51), true, 'R37 P1-4: Page 2 item 51 MUST deliver once 503 clears');
        } else if (mode === 'hist_throw_p15') {
          for (let i = 1; i <= 300; i++) items.push(i);
          await doPoll();
          items.push(301);
          failMsgOnce = 1;
          await doPoll();
          assert.equal(deliveredChat.has(301), true, 'R37 P1-5 (chat): handler failure at message 1 MUST NOT block live P0 301');
          assert.equal(deliveredAtMe.has(301), true, 'R37 P1-5 (@me): handler failure at message 1 MUST NOT block live @me 301');
        }
      };

      await runGapScenario('double_burst_p07');
      await runGapScenario('fail_410_p08');
      await runGapScenario('expired_503_p09');
      await runGapScenario('page2_503_p14');
      await runGapScenario('hist_throw_p15');
    }

    // 5. P1-6: Unsolicited signal to real recorder exiting `(143, null)` OR `(0, null)` while meeting is still live MUST set `partialCapture = true`!
    {
      for (const [label, exitCode] of [['code_143', 143], ['code_0_unended', 0]] as const) {
        let triggerExit!: (code: number | null, signal: NodeJS.Signals | null) => void;
        let resolveWait!: () => void;
        const waitForExit = new Promise<void>((r) => { resolveWait = r; });
        const mtgMap = new Map<string, { id: string; ended_at: number | null; partial_capture?: boolean }>();
        const mr = new MeetingJobRunner({
          triggers: defaultTriggers,
          meetingsDir: tmp,
          codex: { async exec<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; }, async resume<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; } },
          notifier: { async sendInterruptCard() { return { messageId: 'm' }; }, async patchCard() { return true; }, async sendWatchNudge() { return true; }, async sendDigestMessage() { return true; } },
          ports: {
            upsertCard: (c) => ({ ...c, payload_sha: 's', state: 'open', updated_at: Date.now() }) as never,
            upsertMeeting: (m) => { mtgMap.set(m.id, { id: m.id, ended_at: m.ended_at ?? null, partial_capture: m.partial_capture }); },
            getMeeting: (id) => (mtgMap.get(id) as never) ?? null,
            spawnEar: (p) => {
              triggerExit = (c, s) => {
                p.onExit?.(c, s);
                resolveWait();
              };
              return { pid: 99999, waitForExit, kill: () => {} };
            },
          },
        });
        const mid = `mtg_r37_p16_${label}`;
        mr.startEarCapture(mid);
        triggerExit(exitCode, null);
        await waitForExit;
        assert.equal(mr.wasPartialCapture(mid), true, `R37 P1-6 (${label}): unsolicited exit before stopEar/meeting-end MUST set wasPartialCapture=true`);
        assert.equal((await mr.stopEar(mid)).partialCapture, true);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Round 38: resolves all 8 P0 and 12 P1 findings (failed firing causal recovery guard, same-ms descending tie order, erroneous parent watermark cleanup, false-recovery victim revival, rejected recovery staleness, parenthesized RESOLVED negation, daily cap durable queue, 1d242a7 schema index order, service-prefixed comma recovery, same-ts genuine recovery, legacy stale retirement, Gen-2 group_wait restart, post-rec clamp, custom CLEARED config, retry_msgs + fair gap budget, 401-chat rotation, Gen-2 merge isolation, late receipt compensating patch, historical self-reply guard, and external SIGINT during stopEar)', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'spy-r38-'));
  try {
    const { TriggersConfigSchema, ReposConfigSchema } = await import('../src/config.js');
    const { SpyDb } = await import('../src/db.js');
    const { Gate } = await import('../src/gate.js');
    const { EventBus } = await import('../src/bus.js');
    const { CardStore } = await import('../src/cards.js');
    const { createSpyRuntime } = await import('../src/main.js');
    const { DatabaseSync } = await import('node:sqlite');
    const defaultTriggers = TriggersConfigSchema.parse({});

    // 1. P0-6 & P1-1: `No active incidents have reached the terminal state (RESOLVED)` -> false; `No active alerts, checkout incident resolved` -> true!
    {
      const p06 = parseSocAlertMessage(
        {
          message_id: 'om_r38_p06',
          chat_id: 'oc_soc',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          sender_type: 'bot',
          text: 'Rule: RC_BLOCK_A\nService: checkout\nError: Timeout\nStatus: No active incidents have reached the terminal state (RESOLVED)',
          create_time: 1000,
        },
        defaultTriggers.soc,
      );
      assert.equal(p06.recovered, false, 'R38 P0-6: parenthesized (RESOLVED) inside negated predicate MUST stay recovered=false');

      const p11 = parseSocAlertMessage(
        {
          message_id: 'om_r38_p11',
          chat_id: 'oc_soc',
          sender_id: 'ou_soc',
          sender_name: 'SOC',
          sender_type: 'bot',
          text: 'Rule: RC_BLOCK_A\nService: checkout\nStatus: No active alerts, checkout incident resolved',
          create_time: 1001,
        },
        defaultTriggers.soc,
      );
      assert.equal(p11.recovered, true, 'R38 P1-1: No active alerts, checkout incident resolved MUST parse as recovered=true');
    }

    // 2. P0-8: Original `1d242a7` schema (ledger table WITHOUT `record_kind` or `claim_status` columns) upgrades cleanly!
    {
      const origDbPath = join(tmp, 'orig-1d242a7.sqlite');
      const rawDb = new DatabaseSync(origDbPath);
      rawDb.exec(`
        CREATE TABLE ledger (
          id TEXT PRIMARY KEY,
          thread_key TEXT,
          choice TEXT,
          ops TEXT,
          payload_sha TEXT,
          idem_key TEXT UNIQUE,
          via TEXT,
          decided_at INT,
          executed_at INT,
          outcome TEXT,
          receipt TEXT,
          undo TEXT
        );
      `);
      rawDb.close();
      const upgraded = new SpyDb(origDbPath);
      assert.equal(upgraded.listTables().includes('ledger'), true, 'R38 P0-8: original 1d242a7 ledger schema MUST upgrade without throwing');
      upgraded.close();
    }

    // 3. P0-3, P0-4, P0-5, P1-2, P1-3, P1-4, P1-5 & P1-6: SQLite event-journal truthfulness & upgrade invariants!
    {
      const dbPath = join(tmp, 'r38-db.sqlite');
      const customSoc = TriggersConfigSchema.parse({
        soc: { parser: { recovered: 'CLEARED|已恢复' } },
      }).soc;
      let db = new SpyDb(dbPath, { socConfig: customSoc });
      const gate = new Gate(db, TriggersConfigSchema.parse({ soc: customSoc }));
      const baseNow = 20_000_000;

      // P0-3: Erroneous parent watermark `300` on `A@100 + B@400 + RESOLVED@300` MUST be cleared to `0`!
      const fpP03A = gate.computeSocFingerprint({ rule_id: 'R_P03', service: 'svc', error: 'ErrA' });
      const fpP03B = gate.computeSocFingerprint({ rule_id: 'R_P03', service: 'svc', error: 'ErrB' });
      const fpP03R = gate.computeSocFingerprint({ rule_id: 'R_P03', service: 'svc', error: '' });
      db.insertEvent({ source: 'soc', ext_id: 'p03_a', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP03A, score: 6, channel: 'decide', payload: { rule_id: 'R_P03', service: 'svc', error: 'ErrA', received_at: 100 }, received_at: 100 });
      db.insertEvent({ source: 'soc', ext_id: 'p03_b', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP03B, score: 6, channel: 'decide', payload: { rule_id: 'R_P03', service: 'svc', error: 'ErrB', received_at: 400 }, received_at: 400 });
      db.insertEvent({ source: 'soc', ext_id: 'p03_r', chat_id: 'oc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP03R, score: 6, channel: 'digest', payload: { rule_id: 'R_P03', service: 'svc', error: '', recovered: true, raw_text: 'Rule: R_P03\nService: svc\nStatus: CLEARED', received_at: 300 }, received_at: 300 });
      db.recordRuleServiceRecoveryWatermark('R_P03', 'svc', 300, 300);

      // P0-4: False error-less recovery `@300` followed by victim `C@250` stored as `soc_alert_stale` -> upgrade MUST revive `C@250`!
      const fpP04False = gate.computeSocFingerprint({ rule_id: 'R_P04', service: 'svc', error: '' });
      const fpP04Victim = gate.computeSocFingerprint({ rule_id: 'R_P04', service: 'svc', error: 'ErrVictim' });
      db.insertEvent({
        source: 'soc', ext_id: 'p04_false300', chat_id: 'oc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP04False, score: 6, channel: 'digest',
        payload: { rule_id: 'R_P04', service: 'svc', error: '', recovered: true, raw_text: 'Rule: R_P04\nService: svc\nStatus: No active incidents have reached the terminal state (CLEARED)', received_at: 300 }, received_at: 300,
      });
      db.insertEvent({
        source: 'soc', ext_id: 'p04_vic250', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert_stale', fp: fpP04Victim, score: 18, channel: 'interrupt',
        payload: { rule_id: 'R_P04', service: 'svc', error: 'ErrVictim', recovered: false, is_p0: true, rate_per_min: 150, received_at: 250 }, received_at: 250,
      });
      db.recordRuleServiceRecoveryWatermark('R_P04', 'svc', 300, 300);

      // P0-5: Rate `1` `@400`, rejected exact recovery `@300` (journaled as `soc_recovered`), delayed rate `150` `@250` -> restart MUST keep `(0, true, 150)`!
      const fpP05 = gate.computeSocFingerprint({ rule_id: 'R_P05', service: 'svc', error: 'Timeout' });
      db.insertEvent({ source: 'soc', ext_id: 'p05_400', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP05, score: 6, channel: 'decide', payload: { rule_id: 'R_P05', service: 'svc', error: 'Timeout', recovered: false, is_p0: false, rate_per_min: 1, received_at: 400 }, received_at: 400 });
      db.insertEvent({ source: 'soc', ext_id: 'p05_rec300', chat_id: 'oc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP05, score: 6, channel: 'digest', payload: { rule_id: 'R_P05', service: 'svc', error: 'Timeout', recovered: true, raw_text: 'Rule: R_P05\nService: svc\nError: Timeout\nStatus: CLEARED', received_at: 300 }, received_at: 300 });
      db.insertEvent({ source: 'soc', ext_id: 'p05_250', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP05, score: 18, channel: 'interrupt', payload: { rule_id: 'R_P05', service: 'svc', error: 'Timeout', recovered: false, is_p0: true, rate_per_min: 150, received_at: 250 }, received_at: 250 });
      db.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at, episode_event_floor_id)
         VALUES (?, 's2_soc', ?, NULL, NULL, 1, ?, ?, ?, NULL, 1, 0, 400, 0, 1)`,
      ).run(fpP05, baseNow + 5000, baseNow, baseNow, JSON.stringify({ rule_id: 'R_P05', service: 'svc', error: 'Timeout', recovered: false, is_p0: true, rate_per_min: 150, received_at: 400 }));

      // P1-2: False recovery `@200` followed in ingestion order by GENUINE exact recovery `@200` -> `recovered_at` MUST stay non-null!
      const fpP12 = gate.computeSocFingerprint({ rule_id: 'R_P12', service: 'svc', error: 'Timeout' });
      db.insertEvent({
        source: 'soc', ext_id: 'p12_false200', chat_id: 'oc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP12, score: 6, channel: 'digest',
        payload: { rule_id: 'R_P12', service: 'svc', error: 'Timeout', recovered: true, raw_text: 'Rule: R_P12\nService: svc\nError: Timeout\nStatus: No active incidents on status.example.com have been resolved', received_at: 200 }, received_at: 200,
      });
      db.insertEvent({
        source: 'soc', ext_id: 'p12_true200', chat_id: 'oc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP12, score: 6, channel: 'digest',
        payload: { rule_id: 'R_P12', service: 'svc', error: 'Timeout', recovered: true, raw_text: 'Rule: R_P12\nService: svc\nError: Timeout\nStatus: CLEARED', received_at: 200 }, received_at: 200,
      });
      db.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at)
         VALUES (?, 's2_soc', NULL, NULL, NULL, 0, ?, ?, NULL, 200, 1, 0, 200, 200)`,
      ).run(fpP12, baseNow, baseNow);

      // P1-3: Legacy `A@100`, error-less recovery `@300`, delayed `A@200` leaving `A` active -> MUST retire `A`!
      const fpP13 = gate.computeSocFingerprint({ rule_id: 'R_P13', service: 'svc', error: 'ErrA' });
      const fpP13R = gate.computeSocFingerprint({ rule_id: 'R_P13', service: 'svc', error: '' });
      db.insertEvent({ source: 'soc', ext_id: 'p13_100', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP13, score: 6, channel: 'decide', payload: { rule_id: 'R_P13', service: 'svc', error: 'ErrA', received_at: 100 }, received_at: 100 });
      db.insertEvent({ source: 'soc', ext_id: 'p13_rec300', chat_id: 'oc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP13R, score: 6, channel: 'digest', payload: { rule_id: 'R_P13', service: 'svc', error: '', recovered: true, raw_text: 'Rule: R_P13\nService: svc\nStatus: CLEARED', received_at: 300 }, received_at: 300 });
      db.insertEvent({ source: 'soc', ext_id: 'p13_200', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP13, score: 6, channel: 'decide', payload: { rule_id: 'R_P13', service: 'svc', error: 'ErrA', received_at: 200 }, received_at: 200 });
      db.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at)
         VALUES (?, 's2_soc', ?, NULL, NULL, 0, ?, ?, ?, NULL, 2, 0, 200, 0)`,
      ).run(fpP13, baseNow - 1000, baseNow, baseNow, JSON.stringify({ rule_id: 'R_P13', service: 'svc', error: 'ErrA', received_at: 200 }));

      // P1-4: Healthy Gen 2 in `group_wait` while Gen 1's recovery digest card is still open -> restart MUST keep `episode_gen === 2`!
      const fpP14 = gate.computeSocFingerprint({ rule_id: 'R_P14', service: 'svc', error: 'ErrG2' });
      db.insertEvent({ source: 'soc', ext_id: 'p14_100', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP14, score: 6, channel: 'decide', payload: { rule_id: 'R_P14', service: 'svc', error: 'ErrG2', received_at: 100 }, received_at: 100 });
      db.insertEvent({ source: 'soc', ext_id: 'p14_rec200', chat_id: 'oc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP14, score: 6, channel: 'digest', payload: { rule_id: 'R_P14', service: 'svc', error: 'ErrG2', recovered: true, raw_text: 'Rule: R_P14\nService: svc\nError: ErrG2\nStatus: CLEARED', received_at: 200 }, received_at: 200 });
      const g2Ev = db.insertEvent({ source: 'soc', ext_id: 'p14_400', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP14, score: 6, channel: 'decide', payload: { rule_id: 'R_P14', service: 'svc', error: 'ErrG2', received_at: 400 }, received_at: 400 });
      db.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at, episode_event_floor_id)
         VALUES (?, 's2_soc', ?, NULL, NULL, 0, ?, ?, ?, NULL, 2, 0, 400, 200, ?)`,
      ).run(fpP14, baseNow + 30_000, baseNow, baseNow, JSON.stringify({ rule_id: 'R_P14', service: 'svc', error: 'ErrG2', received_at: 400 }), g2Ev.id ?? 0);
      db.upsertCard({
        thread_key: `soc:${fpP14}`, job_id: null, type: 'report', channel: 'digest', lines: ['🟢 Gen 1 已恢复'], buttons: [], links: {},
        codex_thread: null, payload_sha: 'sha_g1', state: 'open', feishu_msg_id: null, grant_offer: false,
        detail: { scenario: 's2_soc', alert_fp: fpP14, alert_recovered: true, episode_gen: 1, recovery_gen: 1 }, updated_at: baseNow,
      });

      // P1-5: Legacy `episode_event_floor_id = 0` with `@100 -> rec@200 -> Gen 2 P0 @300 -> cooldown expiry -> Gen 3 rate-1 @500` MUST stay non-P0!
      const fpP15 = gate.computeSocFingerprint({ rule_id: 'R_P15', service: 'svc', error: 'ErrClamp' });
      db.insertEvent({ source: 'soc', ext_id: 'p15_100', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP15, score: 6, channel: 'decide', payload: { rule_id: 'R_P15', service: 'svc', error: 'ErrClamp', recovered: false, is_p0: false, rate_per_min: 1, received_at: 100 }, received_at: 100 });
      db.insertEvent({ source: 'soc', ext_id: 'p15_rec200', chat_id: 'oc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP15, score: 6, channel: 'digest', payload: { rule_id: 'R_P15', service: 'svc', error: 'ErrClamp', recovered: true, raw_text: 'Rule: R_P15\nService: svc\nError: ErrClamp\nStatus: CLEARED', received_at: 200 }, received_at: 200 });
      db.insertEvent({ source: 'soc', ext_id: 'p15_300', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP15, score: 18, channel: 'interrupt', payload: { rule_id: 'R_P15', service: 'svc', error: 'ErrClamp', recovered: false, is_p0: true, rate_per_min: 150, received_at: 300 }, received_at: 300 });
      db.insertEvent({ source: 'soc', ext_id: 'p15_500', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP15, score: 6, channel: 'decide', payload: { rule_id: 'R_P15', service: 'svc', error: 'ErrClamp', recovered: false, is_p0: false, rate_per_min: 1, received_at: 500 }, received_at: 500 });
      db.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at, episode_event_floor_id)
         VALUES (?, 's2_soc', ?, NULL, NULL, 0, ?, ?, ?, NULL, 3, 0, 500, 200, 0)`,
      ).run(fpP15, baseNow + 10_000, baseNow, baseNow, JSON.stringify({ rule_id: 'R_P15', service: 'svc', error: 'ErrClamp', recovered: false, is_p0: false, rate_per_min: 1, received_at: 500 }));

      // P1-6: Custom `Status: CLEARED` + `Details: RESOLVED by operator` persisted without `triggers.yaml` on disk!
      const fpP16 = gate.computeSocFingerprint({ rule_id: 'R_P16', service: 'svc', error: 'ErrCustom' });
      db.insertEvent({ source: 'soc', ext_id: 'p16_100', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP16, score: 6, channel: 'decide', payload: { rule_id: 'R_P16', service: 'svc', error: 'ErrCustom', received_at: 100 }, received_at: 100 });
      db.insertEvent({
        source: 'soc', ext_id: 'p16_rec200', chat_id: 'oc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP16, score: 6, channel: 'digest',
        payload: { rule_id: 'R_P16', service: 'svc', error: 'ErrCustom', recovered: true, raw_text: 'Rule: R_P16\nService: svc\nError: ErrCustom\nStatus: CLEARED\nDetails: RESOLVED by operator', received_at: 200 }, received_at: 200,
      });
      db.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at)
         VALUES (?, 's2_soc', NULL, NULL, NULL, 0, ?, ?, NULL, 200, 1, 0, 100, 200)`,
      ).run(fpP16, baseNow, baseNow);

      db.close();
      // Reopen WITHOUT passing `opts` -> persisted `soc:parser_config` in `cursors` still preserves `CLEARED`!
      db = new SpyDb(dbPath);

      assert.equal(db.getRuleServiceRecoveryWatermark('R_P03', 'svc'), 0, 'R38 P0-3: erroneous parent watermark 300 MUST clear to 0');
      assert.equal(db.getEventByExtId('p04_vic250')?.kind, 'soc_alert', 'R38 P0-4: false-recovery victim MUST revive to soc_alert');
      assert.equal(db.getFingerprint(fpP04Victim)?.recovered_at, null, 'R38 P0-4: revived victim fingerprint MUST exist and be active');

      const p05Rec = db.getFingerprint(fpP05)!;
      assert.equal(p05Rec.max_recovered_at, 0, 'R38 P0-5: rejected older recovery MUST NOT set max_recovered_at');
      assert.equal(p05Rec.payload?.is_p0, true, 'R38 P0-5: P0 peak MUST survive restart');
      assert.equal(p05Rec.payload?.rate_per_min, 150);

      assert.notEqual(db.getFingerprint(fpP12)?.recovered_at, null, 'R38 P1-2: later genuine recovery at same timestamp MUST keep recovered_at');
      assert.equal(db.listDueFingerprints(baseNow + 60_000).some((f) => f.fp === fpP13), false, 'R38 P1-3: stale legacy firing MUST be retired');
      assert.equal(db.getFingerprint(fpP14)?.episode_gen, 2, 'R38 P1-4: healthy Gen-2 group_wait MUST NOT increment to Gen 3 on restart');
      assert.equal(db.getCard(`soc:${fpP14}`)?.state, 'open', 'R38 P1-4: Gen 1 recovery digest card stays open until Gen 2 card replaces it');
      assert.equal(db.getFingerprint(fpP15)?.payload?.is_p0, false, 'R38 P1-5: Gen 3 non-P0 MUST NOT inherit Gen 2 P0 peak');
      assert.equal(db.getFingerprint(fpP15)?.payload?.rate_per_min, 1);
      assert.notEqual(db.getFingerprint(fpP16)?.recovered_at, null, 'R38 P1-6: custom CLEARED recovery MUST stay recovered across reopen');

      // P1-10: Late send receipt from recovered Gen 1 patches `old_msg_g1` with compensating collapsed/recovered state!
      const bus = new EventBus();
      const compensatingPatches: Array<{ mid: string; state: string; recovered?: boolean }> = [];
      const cs = new CardStore(db, bus, {
        notifier: {
          async sendInterruptCard() { return { messageId: 'om_g2' }; },
          async patchCard(mid, c) {
            compensatingPatches.push({ mid, state: c.state, recovered: c.detail.alert_recovered });
            return true;
          },
          async sendWatchNudge() { return true; },
          async sendDigestMessage() { return true; },
        },
      });
      const g1 = cs.upsertSync({
        thread_key: 'soc:r38_p110', type: 'report', channel: 'interrupt', lines: ['G1 Live'], buttons: [],
        detail: { scenario: 's2_soc', episode_gen: 1 },
      });
      const g1Ep = cs.getRemoteBindingEpoch('soc:r38_p110');
      cs.upsertSync({
        thread_key: 'soc:r38_p110', type: 'report', channel: 'digest', lines: ['G1 Rec'], buttons: [],
        detail: { scenario: 's2_soc', episode_gen: 1, alert_recovered: true },
      });
      cs.upsertSync({
        thread_key: 'soc:r38_p110', type: 'report', channel: 'interrupt', lines: ['G2 Live'], buttons: [],
        detail: { scenario: 's2_soc', episode_gen: 2, alert_recovered: false },
      });
      cs.attachFeishuMessage('soc:r38_p110', 'old_msg_g1', g1.payload_sha, 1, g1Ep);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(cs.get('soc:r38_p110')?.feishu_msg_id, null, 'R38 P1-10: G2 MUST keep feishu_msg_id=null');
      assert.equal(
        compensatingPatches.some((p) => p.mid === 'old_msg_g1' && p.recovered === true),
        true,
        'R38 P1-10: late G1 send receipt MUST trigger compensating recovered patch on old_msg_g1',
      );

      db.close();
    }

    // 4. P0-1, P0-2, P1-7 & P1-8: FeishuSensor causal SOC recovery guard, same-ms descending tie order, `retry_msgs` + fair gap budget, and 401-chat rotation!
    {
      // P0-1 & P0-2: Failed firing B blocks premature error-less recovery R in same poll, AND descending tie `[om_a_new (firing), om_z_old (recovery)]` runs recovery FIRST!
      const p01Order: string[] = [];
      let failBOnce = true;
      const p01Cursors = new Map<string, string>();
      const p01Sensor = new FeishuSensor({
        triggers: { ...defaultTriggers, soc: { ...defaultTriggers.soc, chats: ['oc_p01'] } },
        selfUserId: 'ou_me',
        cmd: {
          async run(_bin, args) {
            if (args.includes('+chat-list')) {
              return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [{ chat_id: 'oc_p01', chat_type: 'group', last_message_time: '999999' }] } }), stderr: '' };
            }
            if (args.includes('+chat-messages-list')) {
              // Descending newest-first page: R@300, B@200, plus tied [om_a_new (firing @100), om_z_old (recovery @100)]!
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: false,
                    items: [
                      { message_id: 'om_R_300', chat_id: 'oc_p01', sender: { id: 'ou_s', sender_type: 'bot' }, create_time: '300000', body: { content: JSON.stringify({ text: 'Rule: RC_BLOCK_TIE\nService: auth\nStatus: RESOLVED' }) } },
                      { message_id: 'om_B_200', chat_id: 'oc_p01', sender: { id: 'ou_s', sender_type: 'bot' }, create_time: '200000', body: { content: JSON.stringify({ text: 'Rule: RC_BLOCK_TIE\nService: auth\nError: ErrB\nStatus: FIRING' }) } },
                      { message_id: 'om_a_new', chat_id: 'oc_p01', sender: { id: 'ou_s', sender_type: 'bot' }, create_time: '100000', body: { content: JSON.stringify({ text: 'Rule: RC_BLOCK_TIE\nService: auth\nError: ErrA\nStatus: FIRING' }) } },
                      { message_id: 'om_z_old', chat_id: 'oc_p01', sender: { id: 'ou_s', sender_type: 'bot' }, create_time: '100000', body: { content: JSON.stringify({ text: 'Rule: RC_BLOCK_TIE\nService: auth\nError: ErrA\nStatus: RESOLVED' }) } },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [] } }), stderr: '' };
          },
        },
        ports: {
          getCursor: (k) => p01Cursors.get(k) ?? null,
          setCursor: (k, v) => { p01Cursors.set(k, v); },
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: async (al) => {
            if (al.message_id === 'om_B_200' && failBOnce) {
              failBOnce = false;
              throw new Error('transient_insert_error_B');
            }
            p01Order.push(al.message_id);
          },
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      await p01Sensor.pollChats();
      // Poll 1: om_z_old BEFORE om_a_new (P0-2!), om_B_200 throws, so om_R_300 MUST NOT run yet (P0-1!)
      assert.deepEqual(p01Order, ['om_z_old', 'om_a_new'], 'R38 P0-1 & P0-2: older tied recovery runs before newer tied firing, and failed B defers R');
      await p01Sensor.pollChats();
      assert.deepEqual(p01Order, ['om_z_old', 'om_a_new', 'om_B_200', 'om_R_300'], 'R38 P0-1: on retry B commits BEFORE R');

      // P1-7 & P1-8: 401 chats (configured SOC chat at #401) + 300 messages where handler `200` throws repeatedly -> message `1` STILL delivered on Poll 2!
      const p17Delivered = new Set<number>();
      const p17Cursors = new Map<string, string>();
      const p17Sensor = new FeishuSensor({
        triggers: { ...defaultTriggers, soc: { ...defaultTriggers.soc, chats: ['oc_chat_401'] } },
        selfUserId: 'ou_me',
        cmd: {
          async run(_bin, args) {
            if (args.includes('+chat-list')) {
              const ptIdx = args.indexOf('--page-token');
              const pt = ptIdx >= 0 ? args[ptIdx + 1]! : null;
              const pageNum = pt ? Number(pt.slice(2)) : 1;
              const startChat = (pageNum - 1) * 20 + 1;
              const endChat = Math.min(401, startChat + 19);
              const items = [];
              for (let c = startChat; c <= endChat; c++) {
                items.push({ chat_id: `oc_chat_${c}`, chat_type: 'group', last_message_time: '999999' });
              }
              return {
                code: 0,
                stdout: JSON.stringify({ data: { has_more: endChat < 401, page_token: endChat < 401 ? `cp${pageNum + 1}` : undefined, items } }),
                stderr: '',
              };
            }
            if (args.includes('+chat-messages-list')) {
              const cid = args[args.indexOf('--chat-id') + 1];
              if (cid !== 'oc_chat_401') {
                return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [] } }), stderr: '' };
              }
              const ptIdx = args.indexOf('--page-token');
              const pt = ptIdx >= 0 ? args[ptIdx + 1]! : null;
              const startId = pt && pt.startsWith('below_') ? Number(pt.slice(6)) - 1 : 300;
              const items = [];
              for (let id = startId; id >= Math.max(1, startId - 49); id--) {
                items.push({
                  message_id: `om_${id}`,
                  chat_id: 'oc_chat_401',
                  sender: { id: 'ou_s', sender_type: 'bot' },
                  create_time: String(id * 1000),
                  body: { content: JSON.stringify({ text: `Rule: RC_BLOCK_${id}\nService: auth\nError: E\nStatus: FIRING` }) },
                });
              }
              const lastId = items.length > 0 ? Number(items[items.length - 1]!.message_id.slice(3)) : 1;
              return {
                code: 0,
                stdout: JSON.stringify({ data: { has_more: lastId > 1, page_token: lastId > 1 ? `below_${lastId}` : undefined, items } }),
                stderr: '',
              };
            }
            return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [] } }), stderr: '' };
          },
        },
        ports: {
          getCursor: (k) => p17Cursors.get(k) ?? null,
          setCursor: (k, v) => { p17Cursors.set(k, v); },
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: async (al) => {
            const n = Number(al.message_id.slice(3));
            if (n === 200) throw new Error('persistent_200_failure');
            p17Delivered.add(n);
          },
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      await p17Sensor.pollChats();
      assert.equal(p17Delivered.has(300), true, 'R38 P1-8: 401st configured SOC chat MUST be polled on Poll 1');
      await p17Sensor.pollChats();
      assert.equal(p17Delivered.has(1), true, 'R38 P1-7: message 1 MUST be delivered on Poll 2 even while handler 200 keeps failing');
      assert.equal(p17Delivered.size, 299);
    }

    // 5. P0-7, P1-9 & P1-11: End-to-end `createSpyRuntime` verification!
    {
      let curNow = Date.parse('2026-11-28T10:00:00+08:00');
      const rtDir = join(tmp, 'rt-r38');
      const patchedOnFeishu: Array<{ mid: string; lines: string[] }> = [];
      let dmPhase: 'cap_hit' | 'self_old_gap' = 'cap_hit';
      const rt = createSpyRuntime({
        stateDir: rtDir,
        acquireLock: false,
        selfUserId: 'ou_me',
        now: () => curNow,
        repos: ReposConfigSchema.parse({ services: [] }),
        triggers: TriggersConfigSchema.parse({
          budget: { codex_runs_per_day: 1 },
          soc: { chats: ['oc_soc_rt'], group_wait_s: 0, cooldown_min: 60 },
          feishu: { boss: ['ou_boss'] },
        }),
        codexRunner: {
          async exec<T = unknown>() {
            return {
              ok: true,
              threadId: 'th_rt',
              output: { kind: 'ready', conclusion: '结论', draft: '好的马上看', evidence: ['e1'], follow_up_eta: '', follow_up_title: '' } as unknown as T,
              rawText: '{}',
            };
          },
          async resume<T = unknown>() {
            return { ok: true, threadId: 'th_rt', output: null as T | null, rawText: '' };
          },
        },
        notifier: {
          async sendInterruptCard() { return { messageId: 'om_soc_g1' }; },
          async patchCard(mid, card) { patchedOnFeishu.push({ mid, lines: [...card.lines] }); return true; },
          async sendWatchNudge() { return true; },
          async sendDigestMessage() { return true; },
        },
        commandRunner: {
          async run(_bin, args) {
            if (args.includes('+chat-list')) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: false,
                    items: [
                      { chat_id: 'oc_dm_cap', chat_type: 'p2p', last_message_time: String(curNow) },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            if (args.includes('+chat-messages-list')) {
              const cid = args[args.indexOf('--chat-id') + 1];
              if (cid === 'oc_dm_cap') {
                const items =
                  dmPhase === 'cap_hit'
                    ? [
                        {
                          message_id: 'om_dm_300',
                          chat_id: 'oc_dm_cap',
                          chat_type: 'p2p',
                          sender: { id: 'ou_boss', name: 'Boss', sender_type: 'user' },
                          create_time: '300000',
                          body: { content: JSON.stringify({ text: '这个方案请拍板确认一下？' }) },
                        },
                      ]
                    : [
                        {
                          message_id: 'om_self_1',
                          chat_id: 'oc_dm_cap',
                          chat_type: 'p2p',
                          sender: { id: 'ou_me', name: 'Me', sender_type: 'user' },
                          create_time: '1000',
                          body: { content: JSON.stringify({ text: '很久以前的消息' }) },
                        },
                      ];
                return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items } }), stderr: '' };
              }
            }
            return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [] } }), stderr: '' };
          },
        },
      });

      // Exhaust today's cap (1/1)
      rt.gate.consumeCodexRun('seed', curNow);
      await rt.tick();
      assert.notEqual(rt.db.getEventByExtId('om_dm_300'), null, 'R38 P0-7: event MUST be persisted even when daily_codex_cap is reached');
      assert.equal(rt.db.listJobs({ state: 'queued' }).some((j) => j.scenario === 's1_reply'), true, 'R38 P0-7: S1 job MUST be durably queued when cap is reached');

      // Advance to tomorrow -> `tick()` sweeps and executes the queued DM job, opening the reply card!
      curNow += 24 * 3600 * 1000;
      await rt.tick();
      await rt.flushPending();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rt.cards.get('feishu:oc_dm_cap')?.state, 'open', 'R38 P0-7: next-day tick MUST execute queued DM job and open card');

      // P1-11: Deliver historical self-message `om_self_1` (`create_time = 1000 < 300_000`) -> card MUST stay open!
      await rt.feishuSensor.processMessage({
        message_id: 'om_self_1',
        chat_id: 'oc_dm_cap',
        chat_type: 'p2p',
        sender_id: 'ou_me',
        sender_name: 'Me',
        sender_type: 'user',
        text: '早期消息',
        create_time: 1000,
      });
      assert.equal(rt.cards.get('feishu:oc_dm_cap')?.state, 'open', 'R38 P1-11: historical self-reply older than card anchor MUST NOT collapse card');
      void dmPhase;

      // P1-9: Leave Gen 1 SOC card open with `om_soc_g1`, claim Gen 2, then merge a rate-150 P0 -> MUST NOT patch `om_soc_g1` with Gen 1 diagnosis!
      const fpP19 = rt.gate.computeSocFingerprint({ rule_id: 'RULE_P19', service: 'unmatched-svc', error: 'Boom' });
      await rt.cards.upsert({
        thread_key: `soc:${fpP19}`,
        type: 'report',
        channel: 'decide',
        lines: ['Gen 1 Diagnosis', 'ev', 'done', 'act', 'why'],
        buttons: [],
        feishu_msg_id: 'om_soc_g1',
        detail: { scenario: 's2_soc', alert_fp: fpP19, episode_gen: 1 },
      });
      // Claim Gen 2 on fingerprint directly (`episode_gen = 2, inflight_job = 'j_g2'`) before worker publishes Gen 2 card
      rt.db.startFingerprintEpisode(fpP19, 's2_soc', null, curNow, { rule_id: 'RULE_P19', service: 'unmatched-svc', error: 'Boom', received_at: curNow });
      rt.db.startFingerprintEpisode(fpP19, 's2_soc', null, curNow + 1, { rule_id: 'RULE_P19', service: 'unmatched-svc', error: 'Boom', received_at: curNow + 1 });
      rt.db.claimFingerprint(fpP19, 'j_g2', curNow + 1, 's2_soc', { rule_id: 'RULE_P19', service: 'unmatched-svc', error: 'Boom', received_at: curNow + 1 });
      patchedOnFeishu.length = 0;
      await rt.feishuSensor.processMessage({
        message_id: 'om_p19_merge_g2',
        chat_id: 'oc_soc_rt',
        chat_type: 'group',
        sender_id: 'ou_soc',
        sender_name: 'SOC',
        sender_type: 'bot',
        text: 'Rule: RULE_P19\nService: unmatched-svc\nError: Boom\nRate: 150/min\nStatus: FIRING',
        create_time: curNow + 2,
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(
        patchedOnFeishu.some((p) => p.mid === 'om_soc_g1'),
        false,
        'R38 P1-9: Gen 2 merge MUST NOT patch Gen 1 remote card om_soc_g1',
      );

      await rt.stop();
    }

    // 6. P1-12: External `SIGINT` (`code = 130`) arriving before/during `stopEar()` MUST mark `partialCapture = true`!
    {
      let triggerChildExit!: (code: number | null, signal: NodeJS.Signals | null) => void;
      let resolveExit!: () => void;
      const waitForExit = new Promise<void>((r) => { resolveExit = r; });
      const mr12 = new MeetingJobRunner({
        triggers: defaultTriggers,
        meetingsDir: tmp,
        codex: { async exec<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; }, async resume<T = unknown>() { return { ok: false, threadId: 't', output: null as T | null, rawText: '' }; } },
        notifier: { async sendInterruptCard() { return { messageId: 'm' }; }, async patchCard() { return true; }, async sendWatchNudge() { return true; }, async sendDigestMessage() { return true; } },
        ports: {
          upsertCard: (c) => ({ ...c, payload_sha: 's', state: 'open', updated_at: Date.now() }) as never,
          spawnEar: (p) => {
            triggerChildExit = (c, s) => {
              p.onExit?.(c, s);
              resolveExit();
            };
            return {
              pid: 54321,
              waitForExit,
              kill: () => {
                // Simulate recorder already draining from earlier external SIGINT -> exits 130 after stopEar() sends SIGTERM!
                setImmediate(() => triggerChildExit(130, null));
              },
            };
          },
        },
      });
      mr12.startEarCapture('mtg_r38_p112');
      const stopRes12 = await mr12.stopEar('mtg_r38_p112');
      assert.equal(stopRes12.partialCapture, true, 'R38 P1-12: exit 130 (SIGINT) during stopEar() MUST set partialCapture=true');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Round 39: resolves all 11 P0 and 19 P1 findings (cross-sweep & open-gap causal SOC barriers, retry tie rank, retry-only cursor, failed recovery barrier, rejected watermark guard, top_frame & phantom-digest ambiguity, short parenthetical & comma-or negation, revived floor & closed-victim revival, unrecovered late-receipt patch, parent upgrade repairs, 6-gap fairness, short & 503 chat-list, FIFO cap-reserved drain, Meego job ID, compensating retry, interrupt UUID, and onSelfReply anchor/revision/boolean freshness)', async () => {
  const { SpyDb } = await import('../src/db.js');
  const { Gate } = await import('../src/gate.js');
  const { EventBus } = await import('../src/bus.js');
  const { CardStore } = await import('../src/cards.js');
  const { FeishuNotifier, buildDeterministicInterruptUuid } = await import('../src/notify.js');
  const { TriggersConfigSchema, ReposConfigSchema } = await import('../src/config.js');
  const { createSpyRuntime } = await import('../src/main.js');
  const tmp = mkdtempSync(join(tmpdir(), 'spy-r39-'));
  try {
    const defaultTriggers = TriggersConfigSchema.parse({});

    // 1. P0-08 & P0-09: Negated short parenthetical (`No active incidents are (RESOLVED)`) & comma-or list (`No active alerts, incidents or outages have been resolved`) vs `has now been resolved`!
    {
      const mk = (text: string) =>
        parseSocAlertMessage(
          { message_id: 'm', chat_id: 'oc', sender_id: 'soc', sender_name: 'SOC', sender_type: 'bot', text, create_time: 1000 },
          defaultTriggers.soc,
        );
      assert.equal(mk('Rule: RC_BLOCK_1\nService: checkout\nError: E\nStatus: No active incidents are (RESOLVED)').recovered, false, 'R39 P0-08');
      assert.equal(mk('Rule: RC_BLOCK_1\nService: checkout\nError: E\nStatus: No active alerts, incidents or outages have been resolved').recovered, false, 'R39 P0-09a');
      assert.equal(mk('Rule: RC_BLOCK_1\nService: checkout\nStatus: No active alerts, checkout incident has now been resolved').recovered, true, 'R39 P0-09b');
      assert.equal(mk('Rule: RC_BLOCK_1\nService: checkout\nStatus: No active alerts (RESOLVED)').recovered, true);
    }

    // 2. P0-01, P0-02, P0-03, P0-04, P0-05, P1-09, P1-10, P1-11: FeishuSensor causal & pagination suite!
    {
      // P0-01 + P0-03: Failed `B@200` + same-ms `R@200` in BOTH chat history (multi-page) and `@me` sweep!
      let failB = true;
      const deliveredOrder: string[] = [];
      const cursors = new Map<string, string>();
      const s1 = new FeishuSensor({
        triggers: { ...defaultTriggers, soc: { ...defaultTriggers.soc, chats: ['oc_soc_p01'] } },
        selfUserId: 'ou_me',
        cmd: {
          async run(_bin, args) {
            if (args.includes('+chat-list')) {
              return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [] } }), stderr: '' }; // P1-10: empty short chat-list!
            }
            if (args.includes('+chat-messages-list')) {
              const ptIdx = args.indexOf('--page-token');
              const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
              if (!pt) {
                const items = [
                  { message_id: 'om_R_200', chat_id: 'oc_soc_p01', sender: { id: 's', sender_type: 'bot' }, create_time: '200', body: { content: JSON.stringify({ text: 'Rule: R1\nService: auth\nStatus: RESOLVED' }) } },
                  { message_id: 'om_B_200', chat_id: 'oc_soc_p01', sender: { id: 's', sender_type: 'bot' }, create_time: '200', body: { content: JSON.stringify({ text: 'Rule: R1\nService: auth\nError: ErrB\nStatus: FIRING' }) } },
                ];
                for (let k = 1; k <= 5; k++) {
                  items.push({ message_id: `om_pad_${k}`, chat_id: 'oc_soc_p01', sender: { id: 's', sender_type: 'bot' }, create_time: String(150 - k), body: { content: JSON.stringify({ text: 'Rule: R_PAD\nService: pad\nError: E\nStatus: FIRING' }) } });
                }
                return { code: 0, stdout: JSON.stringify({ data: { has_more: true, page_token: 'p2', items } }), stderr: '' };
              }
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: pt !== 'p6',
                    page_token: pt === 'p2' ? 'p3' : pt === 'p3' ? 'p4' : pt === 'p4' ? 'p5' : 'p6',
                    items: [{ message_id: `om_${pt}`, chat_id: 'oc_soc_p01', sender: { id: 's', sender_type: 'bot' }, create_time: '100', body: { content: JSON.stringify({ text: 'Rule: R1\nService: auth\nError: ErrA\nStatus: FIRING' }) } }],
                  },
                }),
                stderr: '',
              };
            }
            if (args.includes('+messages-search')) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    has_more: false,
                    items: [
                      { message_id: 'om_R_200', chat_id: 'oc_soc_p01', sender: { id: 's', sender_type: 'bot' }, create_time: '200', body: { content: JSON.stringify({ text: 'Rule: R1\nService: auth\nStatus: RESOLVED' }) } },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [] } }), stderr: '' };
          },
        },
        ports: {
          getCursor: (k) => cursors.get(k) ?? null,
          setCursor: (k, v) => { cursors.set(k, v); },
          getWaitByChat: () => null,
          hasProcessedEvent: (id) => deliveredOrder.includes(id),
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: async (al) => {
            if (al.message_id === 'om_B_200' && failB) {
              throw new Error('sqlite_busy_on_B');
            }
            deliveredOrder.push(al.message_id);
          },
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });

      // Poll 1: P1-10 polls `oc_soc_p01` despite empty `+chat-list`; `B@200` fails, `R@200` is deferred in BOTH chat & `@me` sweep!
      await s1.poll();
      assert.equal(deliveredOrder.includes('om_R_200'), false, 'R39 P0-01/P0-02: R@200 MUST NOT run via @me sweep or before gap closes');
      // Poll 2: `B@200` fails a 2nd time while `p6` closes the last gap (P0-04!)
      await s1.poll();
      assert.equal(deliveredOrder.includes('om_p6'), true, 'Page 6 closed');
      assert.equal(deliveredOrder.includes('om_R_200'), false);
      // Poll 3: Restore `B@200` -> P0-04 loads retry-only cursor AND P0-03 delivers `[om_B_200, om_R_200]` in exact order!
      failB = false;
      await s1.poll();
      const idxB = deliveredOrder.indexOf('om_B_200');
      const idxR = deliveredOrder.indexOf('om_R_200');
      assert.ok(idxB >= 0 && idxR > idxB, `R39 P0-03 & P0-04: retry-only cursor MUST deliver B before R, got ${JSON.stringify(deliveredOrder)}`);

      // P1-09 & P1-11: 6 gaps where first 5 expire & restart -> 6th gap MUST be visited on Poll 2; AND 503 on saved `chat-list` token `p21` still polls Page 1!
      const visitedGapTokens: string[] = [];
      const p109Cursors = new Map<string, string>([
        ['feishu:chat_list:resume_token', 'p21_503'],
        [
          'feishu:chat:oc_6gaps',
          JSON.stringify({
            ts: 900,
            gaps: [
              { token: 'g1_exp', floor_ts: 0 },
              { token: 'g2_exp', floor_ts: 0 },
              { token: 'g3_exp', floor_ts: 0 },
              { token: 'g4_exp', floor_ts: 0 },
              { token: 'g5_exp', floor_ts: 0 },
              { token: 'g6_healthy', floor_ts: 0 },
            ],
          }),
        ],
      ]);
      const s6 = new FeishuSensor({
        triggers: { ...defaultTriggers, soc: { ...defaultTriggers.soc, chats: [] } },
        selfUserId: 'ou_me',
        cmd: {
          async run(_bin, args) {
            if (args.includes('+chat-list')) {
              const ptIdx = args.indexOf('--page-token');
              const pt = ptIdx >= 0 ? args[ptIdx + 1] : null;
              if (pt === 'p21_503') {
                return { code: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable' };
              }
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: { has_more: true, page_token: 'p2', items: [{ chat_id: 'oc_6gaps', chat_type: 'group', last_message_time: '900' }] },
                }),
                stderr: '',
              };
            }
            if (args.includes('+chat-messages-list')) {
              const ptIdx = args.indexOf('--page-token');
              const pt = ptIdx >= 0 ? args[ptIdx + 1]! : 'HEAD';
              visitedGapTokens.push(pt);
              if (pt.endsWith('_exp')) {
                return { code: 1, stdout: '', stderr: 'invalid page_token expired' };
              }
              if (pt === 'g6_healthy') {
                return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [] } }), stderr: '' };
              }
              return { code: 0, stdout: JSON.stringify({ data: { has_more: pt === 'HEAD', page_token: pt === 'HEAD' ? 'fresh_next' : undefined, items: [] } }), stderr: '' };
            }
            return { code: 0, stdout: JSON.stringify({ data: { has_more: false, items: [] } }), stderr: '' };
          },
        },
        ports: {
          getCursor: (k) => p109Cursors.get(k) ?? null,
          setCursor: (k, v) => { p109Cursors.set(k, v); },
          getWaitByChat: () => null,
          onSelfReply: () => {},
          onWaitReply: () => {},
          onSocAlert: () => {},
          onMeegoPush: () => {},
          onReplyMessage: () => {},
        },
      });
      const rPoll1 = await s6.pollChats();
      assert.equal(rPoll1.chatsChecked, 1, 'R39 P1-11: Page 1 chat MUST be polled even when saved continuation p21_503 returns 503');
      await s6.pollChats();
      assert.equal(visitedGapTokens.includes('g6_healthy'), true, 'R39 P1-09: 6th healthy gap MUST be visited on Poll 2');
    }

    // 3. P0-10 & P1-01..P1-08: SpyDb causal replay & parent-to-HEAD upgrade repairs!
    {
      const dbPath = join(tmp, 'r39-db.sqlite');
      let db = new SpyDb(dbPath, { socConfig: { ...defaultTriggers.soc, parser: { ...defaultTriggers.soc.parser, recovered: 'CLEARED' } } });
      const gate = new Gate(db, defaultTriggers);
      const baseNow = 50_000_000;

      // P0-10: Revived `B@250 (rate 150, P0)` below `episode_event_floor_id` of `B@400 (rate 1)` MUST restore `is_p0=true, rate_per_min=150`!
      const fpP010 = gate.computeSocFingerprint({ rule_id: 'R_P010', service: 'svc', error: 'ErrB' });
      db.insertEvent({ source: 'soc', ext_id: 'p010_b250', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert_stale', fp: fpP010, score: 18, channel: 'interrupt', payload: { rule_id: 'R_P010', service: 'svc', error: 'ErrB', recovered: false, is_p0: true, rate_per_min: 150, received_at: 250 }, received_at: 250 });
      const ev400 = db.insertEvent({ source: 'soc', ext_id: 'p010_b400', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP010, score: 6, channel: 'decide', payload: { rule_id: 'R_P010', service: 'svc', error: 'ErrB', recovered: false, is_p0: false, rate_per_min: 1, received_at: 400 }, received_at: 400 });
      db.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at, episode_event_floor_id)
         VALUES (?, 's2_soc', ?, NULL, NULL, 1, ?, ?, ?, NULL, 1, 0, 400, 0, ?)`,
      ).run(fpP010, baseNow + 5000, baseNow, baseNow, JSON.stringify({ rule_id: 'R_P010', service: 'svc', error: 'ErrB', recovered: false, is_p0: false, rate_per_min: 1, received_at: 400 }), ev400.id ?? 0);

      // P1-01: Revived `B@250` followed by genuine recovery `R@400` MUST stay recovered!
      const fpP101 = gate.computeSocFingerprint({ rule_id: 'R_P101', service: 'svc', error: 'ErrC' });
      db.insertEvent({ source: 'soc', ext_id: 'p101_b250', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert_stale', fp: fpP101, score: 18, channel: 'interrupt', payload: { rule_id: 'R_P101', service: 'svc', error: 'ErrC', recovered: false, is_p0: true, rate_per_min: 150, received_at: 250 }, received_at: 250 });
      db.insertEvent({ source: 'soc', ext_id: 'p101_r400', chat_id: 'oc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP101, score: 6, channel: 'digest', payload: { rule_id: 'R_P101', service: 'svc', error: 'ErrC', recovered: true, raw_text: 'Rule: R_P101\nService: svc\nError: ErrC\nStatus: CLEARED', received_at: 400 }, received_at: 400 });
      db.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at)
         VALUES (?, 's2_soc', NULL, NULL, NULL, 0, ?, ?, NULL, 400, 1, 0, 250, 400)`,
      ).run(fpP101, baseNow, baseNow);

      // P1-02 & P1-03 & P1-04: Parent-opened `soc_alert@200 + soc_recovered@200` (`recovered_at=null`) AND `A@300 -> R@300 -> delayed A@200` with open unsent interrupt card!
      const fpP102 = gate.computeSocFingerprint({ rule_id: 'R_P102', service: 'svc', error: 'ErrTie' });
      db.insertEvent({ source: 'soc', ext_id: 'p102_a200', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP102, score: 6, channel: 'decide', payload: { rule_id: 'R_P102', service: 'svc', error: 'ErrTie', received_at: 200 }, received_at: 200 });
      db.insertEvent({ source: 'soc', ext_id: 'p102_r200', chat_id: 'oc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP102, score: 6, channel: 'digest', payload: { rule_id: 'R_P102', service: 'svc', error: 'ErrTie', recovered: true, raw_text: 'Rule: R_P102\nService: svc\nError: ErrTie\nStatus: CLEARED', received_at: 200 }, received_at: 200 });
      db.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at)
         VALUES (?, 's2_soc', ?, NULL, NULL, 0, ?, ?, ?, NULL, 2, 0, 200, 200)`,
      ).run(fpP102, baseNow - 1000, baseNow, baseNow, JSON.stringify({ rule_id: 'R_P102', service: 'svc', error: 'ErrTie', received_at: 200 }));

      const fpP103 = gate.computeSocFingerprint({ rule_id: 'R_P103', service: 'svc', error: 'ErrEq' });
      db.insertEvent({ source: 'soc', ext_id: 'p103_a300', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP103, score: 18, channel: 'interrupt', payload: { rule_id: 'R_P103', service: 'svc', error: 'ErrEq', is_p0: true, received_at: 300 }, received_at: 300 });
      db.insertEvent({ source: 'soc', ext_id: 'p103_r300', chat_id: 'oc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP103, score: 6, channel: 'digest', payload: { rule_id: 'R_P103', service: 'svc', error: 'ErrEq', recovered: true, raw_text: 'Rule: R_P103\nService: svc\nError: ErrEq\nStatus: CLEARED', received_at: 300 }, received_at: 300 });
      db.insertEvent({ source: 'soc', ext_id: 'p103_a200', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP103, score: 18, channel: 'interrupt', payload: { rule_id: 'R_P103', service: 'svc', error: 'ErrEq', is_p0: true, received_at: 200 }, received_at: 200 });
      db.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at)
         VALUES (?, 's2_soc', ?, NULL, NULL, 0, ?, ?, ?, NULL, 2, 0, 300, 300)`,
      ).run(fpP103, baseNow - 1000, baseNow, baseNow, JSON.stringify({ rule_id: 'R_P103', service: 'svc', error: 'ErrEq', received_at: 200 }));
      db.upsertCard({
        thread_key: `soc:${fpP103}`, job_id: null, type: 'report', channel: 'interrupt', lines: ['Stale P0'], buttons: [], links: {},
        codex_thread: null, payload_sha: 'sha_p104', state: 'open', feishu_msg_id: null, grant_offer: false,
        detail: { scenario: 's2_soc', alert_fp: fpP103, episode_gen: 1 }, updated_at: baseNow,
      });

      // P1-05: Parent-damaged Gen 2 (`episode_gen = 3` + collapsed Gen 1 recovery card with no `collapse_reason`) -> restored to Gen 2 + open!
      const fpP105 = gate.computeSocFingerprint({ rule_id: 'R_P105', service: 'svc', error: 'ErrG' });
      db.insertEvent({ source: 'soc', ext_id: 'p105_100', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP105, score: 6, channel: 'decide', payload: { rule_id: 'R_P105', service: 'svc', error: 'ErrG', received_at: 100 }, received_at: 100 });
      db.insertEvent({ source: 'soc', ext_id: 'p105_r200', chat_id: 'oc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP105, score: 6, channel: 'digest', payload: { rule_id: 'R_P105', service: 'svc', error: 'ErrG', recovered: true, raw_text: 'Rule: R_P105\nService: svc\nError: ErrG\nStatus: CLEARED', received_at: 200 }, received_at: 200 });
      const ev105_400 = db.insertEvent({ source: 'soc', ext_id: 'p105_400', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP105, score: 6, channel: 'decide', payload: { rule_id: 'R_P105', service: 'svc', error: 'ErrG', received_at: 400 }, received_at: 400 });
      db.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at, episode_event_floor_id)
         VALUES (?, 's2_soc', ?, NULL, NULL, 0, ?, ?, ?, NULL, 3, 0, 400, 200, ?)`,
      ).run(fpP105, baseNow + 10_000, baseNow, baseNow, JSON.stringify({ rule_id: 'R_P105', service: 'svc', error: 'ErrG', received_at: 400 }), ev105_400.id ?? 0);
      db.upsertCard({
        thread_key: `soc:${fpP105}`, job_id: null, type: 'report', channel: 'digest', lines: ['Gen 1 rec'], buttons: [], links: {},
        codex_thread: null, payload_sha: 'sha_p105', state: 'collapsed', feishu_msg_id: null, grant_offer: false,
        detail: { scenario: 's2_soc', alert_fp: fpP105, alert_recovered: true, episode_gen: 1, recovery_gen: 1 }, updated_at: baseNow,
      });

      // P1-06: Parent-contaminated `(500, 150, true)` on Gen 3 (`floor = 0`, `rec@200`, `Gen 2 @300 (150)`, `Gen 3 @500 (1)`)!
      const fpP106 = gate.computeSocFingerprint({ rule_id: 'R_P106', service: 'svc', error: 'ErrGen3' });
      db.insertEvent({ source: 'soc', ext_id: 'p106_100', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP106, score: 6, channel: 'decide', payload: { rule_id: 'R_P106', service: 'svc', error: 'ErrGen3', is_p0: false, rate_per_min: 1, received_at: 100 }, received_at: 100 });
      db.insertEvent({ source: 'soc', ext_id: 'p106_r200', chat_id: 'oc', sender_id: 'soc', kind: 'soc_recovered', fp: fpP106, score: 6, channel: 'digest', payload: { rule_id: 'R_P106', service: 'svc', error: 'ErrGen3', recovered: true, raw_text: 'Rule: R_P106\nService: svc\nError: ErrGen3\nStatus: CLEARED', received_at: 200 }, received_at: 200 });
      db.insertEvent({ source: 'soc', ext_id: 'p106_300', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP106, score: 18, channel: 'interrupt', payload: { rule_id: 'R_P106', service: 'svc', error: 'ErrGen3', is_p0: true, rate_per_min: 150, received_at: 300 }, received_at: 300 });
      db.insertEvent({ source: 'soc', ext_id: 'p106_500', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP106, score: 6, channel: 'decide', payload: { rule_id: 'R_P106', service: 'svc', error: 'ErrGen3', is_p0: false, rate_per_min: 1, received_at: 500 }, received_at: 500 });
      db.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at, episode_event_floor_id)
         VALUES (?, 's2_soc', ?, NULL, NULL, 0, ?, ?, ?, NULL, 3, 0, 500, 200, 0)`,
      ).run(fpP106, baseNow + 10_000, baseNow, baseNow, JSON.stringify({ rule_id: 'R_P106', service: 'svc', error: 'ErrGen3', is_p0: true, rate_per_min: 150, received_at: 500 }));

      // P1-07: Misclassified firing `No active alerts, checkout incident resolved` stored by parent as `soc_alert` -> repaired to `soc_recovered` & retired!
      const fpP107 = gate.computeSocFingerprint({ rule_id: 'RC_BLOCK_P107', service: 'checkout', error: 'Status: No active alerts, checkout incident resolved' });
      db.insertEvent({
        source: 'soc', ext_id: 'p107_mis', chat_id: 'oc', sender_id: 'soc', kind: 'soc_alert', fp: fpP107, score: 18, channel: 'interrupt',
        payload: { rule_id: 'RC_BLOCK_P107', service: 'checkout', error: 'Status: No active alerts, checkout incident resolved', recovered: false, is_p0: true, raw_text: 'Rule: RC_BLOCK_P107\nService: checkout\nStatus: No active alerts, checkout incident resolved', received_at: 300 }, received_at: 300,
      });
      db.raw().prepare(
        `INSERT INTO fingerprints (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at, max_recovered_at)
         VALUES (?, 's2_soc', ?, NULL, NULL, 0, ?, ?, ?, NULL, 1, 0, 300, 0)`,
      ).run(fpP107, baseNow - 1000, baseNow, baseNow, JSON.stringify({ rule_id: 'RC_BLOCK_P107', service: 'checkout', received_at: 300 }));

      db.close();
      // P1-08: Reopen switching grammar BACK to default `RESOLVED` -> genuine `CLEARED` recoveries above MUST stay recovered!
      db = new SpyDb(dbPath, { socConfig: defaultTriggers.soc });

      assert.equal(db.getFingerprint(fpP010)?.payload?.is_p0, true, 'R39 P0-10: revived P0 below floor MUST restore is_p0=true');
      assert.equal(db.getFingerprint(fpP010)?.payload?.rate_per_min, 150);
      assert.equal(db.getFingerprint(fpP101)?.recovered_at, 400, 'R39 P1-01 & P1-08: revived victim followed by CLEARED recovery MUST stay recovered across grammar change');
      assert.notEqual(db.getFingerprint(fpP102)?.recovered_at, null, 'R39 P1-02: parent-opened same-ts genuine recovery MUST retire');
      assert.notEqual(db.getFingerprint(fpP103)?.recovered_at, null, 'R39 P1-03: equal-ts pre-recovery firing MUST NOT block retirement');
      assert.equal(db.listUnsentOpenInterruptCards().some((c) => c.thread_key === `soc:${fpP103}`), false, 'R39 P1-04: retired fingerprint MUST NOT leave unsent open interrupt card');
      assert.equal(db.getFingerprint(fpP105)?.episode_gen, 2, 'R39 P1-05: parent Gen-3 over-increment MUST restore to Gen 2');
      assert.equal(db.getCard(`soc:${fpP105}`)?.state, 'open', 'R39 P1-05: parent falsely collapsed Gen 1 recovery card MUST restore to open');
      assert.equal(db.getFingerprint(fpP106)?.payload?.is_p0, false, 'R39 P1-06: Gen 3 MUST clamp out Gen 2 P0 peak');
      assert.equal(db.getFingerprint(fpP106)?.payload?.rate_per_min, 1);
      assert.equal(db.getEventByExtId('p107_mis')?.kind, 'soc_recovered', 'R39 P1-07: misclassified firing MUST reclassify to soc_recovered');
      assert.notEqual(db.getFingerprint(fpP107)?.recovered_at, null, 'R39 P1-07: misclassified firing fingerprint MUST retire');

      // P0-11 & P1-15 & P1-16: Unrecovered Gen-1 -> Gen-2 rollover MUST NOT claim `告警已自动恢复`, failed compensating patch MUST retry, and `FeishuNotifier` sends deterministic `uuid`!
      const compPatches: Array<{ mid: string; card: Card }> = [];
      let failFirstCompPatch = true;
      const cs = new CardStore(db, new EventBus(), {
        notifier: {
          async sendInterruptCard() { return { messageId: 'm' }; },
          async patchCard(mid, card) {
            compPatches.push({ mid, card });
            if (failFirstCompPatch) {
              failFirstCompPatch = false;
              return false;
            }
            return true;
          },
          async sendWatchNudge() { return true; },
          async sendDigestMessage() { return true; },
        },
      });
      const g1Live = cs.upsertSync({
        thread_key: 'soc:r39_p011', type: 'report', channel: 'interrupt', lines: ['P0 Live Gen 1'], buttons: [],
        detail: { scenario: 's2_soc', episode_gen: 1, alert_recovered: false },
      });
      const g1Ep = cs.getRemoteBindingEpoch('soc:r39_p011');
      cs.upsertSync({
        thread_key: 'soc:r39_p011', type: 'report', channel: 'interrupt', lines: ['P0 Live Gen 2'], buttons: [],
        detail: { scenario: 's2_soc', episode_gen: 2, alert_recovered: false },
      });
      cs.attachFeishuMessage('soc:r39_p011', 'om_g1_live', g1Live.payload_sha, 1, g1Ep);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(compPatches.length, 1);
      assert.equal(compPatches[0]?.card.detail.alert_recovered, false, 'R39 P0-11: unrecovered rollover MUST NOT mark alert_recovered=true');
      assert.notEqual(compPatches[0]?.card.detail.collapse_reason, '告警已自动恢复', 'R39 P0-11: MUST NOT claim 告警已自动恢复');
      // P1-15: Retry after first `patchCard` returned `false`!
      const retriedCount = await cs.retryPendingCompensatingPatches();
      assert.equal(retriedCount, 1, 'R39 P1-15: failed compensating patch MUST retry and succeed');
      assert.equal(compPatches.length, 2);

      // P1-16: `FeishuNotifier.sendInterruptCard` passes stable 36-char RFC-4122 `uuid`!
      const createUuids: string[] = [];
      const fn = new FeishuNotifier({
        userOpenId: 'ou_me',
        client: {
          im: {
            v1: {
              message: {
                async create(req) {
                  if (req.data.uuid) createUuids.push(req.data.uuid);
                  return { code: 0, data: { message_id: 'om_idempotent' } };
                },
                async patch() { return { code: 0 }; },
              },
            },
          },
        },
      });
      const sampleCard = cs.get('soc:r39_p011')!;
      const u1 = buildDeterministicInterruptUuid(sampleCard.thread_key, 2, 2);
      await fn.sendInterruptCard(sampleCard, { uuid: u1 });
      await fn.sendInterruptCard(sampleCard, { uuid: u1 });
      assert.equal(createUuids.length, 2);
      assert.equal(createUuids[0], createUuids[1], 'R39 P1-16: retry MUST reuse identical deterministic UUID');
      assert.equal(createUuids[0]?.length, 36);

      db.close();
    }

    // 4. P0-05, P0-06, P0-07, P1-12, P1-13, P1-14, P1-17, P1-18, P1-19: End-to-end `createSpyRuntime` verification!
    {
      let curNow = Date.parse('2026-11-28T10:00:00+08:00');
      const rtDir = join(tmp, 'rt-r39');
      let probeMode: 'false_bool' | 'hold_A' = 'false_bool';
      let releaseHeldProbe: (() => void) | null = null;
      const rt = createSpyRuntime({
        stateDir: rtDir,
        acquireLock: false,
        selfUserId: 'ou_me',
        now: () => curNow,
        repos: ReposConfigSchema.parse({ services: [] }),
        triggers: TriggersConfigSchema.parse({
          budget: { codex_runs_per_day: 2, lanes: { reply: 1, fix: 1, grill: 1 } },
          soc: {
            chats: ['oc_soc_rt39'],
            fingerprint: ['rule_id', 'service', 'top_frame'],
            group_wait_s: 0,
            cooldown_min: 60,
          },
          feishu: { boss: ['ou_boss'] },
        }),
        freshness: {
          async hasHumanReply() {
            if (probeMode === 'false_bool') {
              return false; // P1-19: boolean `false`!
            }
            await new Promise<void>((r) => { releaseHeldProbe = r; });
            return { status: 'stale', reason: 'replied' };
          },
        },
        codexRunner: {
          async exec<T = unknown>(opts: CodexExecOptions) {
            const matchText = opts.prompt.match(/dm_(one|two|three|four)/)?.[0] ?? 'draft';
            return {
              ok: true,
              threadId: 'th_39',
              output: { kind: 'ready', conclusion: `结论:${matchText}`, draft: `回复:${matchText}`, evidence: ['e'], follow_up_eta: '', follow_up_title: '' } as unknown as T,
              rawText: '{}',
            };
          },
          async resume<T = unknown>() {
            return {
              ok: true,
              threadId: 'th_39',
              output: { kind: 'ready', conclusion: '追问后结论', draft: '追问后草稿', evidence: ['e'], follow_up_eta: '', follow_up_title: '' } as unknown as T,
              rawText: '{}',
            };
          },
        },
        notifier: {
          async sendInterruptCard() { return { messageId: 'om_int_39' }; },
          async patchCard() { return true; },
          async sendWatchNudge() { return true; },
          async sendDigestMessage() { return true; },
        },
      });

      // P0-06: `A@400`, rejected error-less `R@300`, then `B@250` (with stack frame!) -> watermark MUST stay `0` and `B@250` MUST be `soc_alert`!
      await rt.feishuSensor.processMessage({
        message_id: 'om_p006_a400', chat_id: 'oc_soc_rt39', sender_id: 'soc', sender_type: 'bot',
        text: 'Rule: RC_BLOCK_WM\nService: auth\nError: Timeout\nStatus: FIRING', create_time: 400_000,
      });
      await rt.feishuSensor.processMessage({
        message_id: 'om_p006_r300', chat_id: 'oc_soc_rt39', sender_id: 'soc', sender_type: 'bot',
        text: 'Rule: RC_BLOCK_WM\nService: auth\nStatus: RESOLVED', create_time: 300_000,
      });
      assert.equal(rt.db.getRuleServiceRecoveryWatermark('RC_BLOCK_WM', 'auth'), 0, 'R39 P0-06: rejected recovery MUST NOT poison watermark');
      await rt.feishuSensor.processMessage({
        message_id: 'om_p006_b250', chat_id: 'oc_soc_rt39', sender_id: 'soc', sender_type: 'bot',
        text: 'Rule: RC_BLOCK_WM\nService: auth\nError: Timeout\n  at login.ts:42\nStatus: FIRING', create_time: 250_000,
      });
      assert.equal(rt.db.getEventByExtId('om_p006_b250')?.kind, 'soc_alert', 'R39 P0-06: B@250 MUST NOT be suppressed as stale');
      await rt.flushPending();

      // P0-07: Both `A` (no `top_frame`) and `B` (`at login.ts:42`) are active under `['rule_id', 'service', 'top_frame']`!
      // Send error-less `R@500` -> MUST NOT close `A` (frameless) AND MUST NOT publish a phantom `已恢复` digest!
      await rt.feishuSensor.processMessage({
        message_id: 'om_p007_r500', chat_id: 'oc_soc_rt39', sender_id: 'soc', sender_type: 'bot',
        text: 'Rule: RC_BLOCK_WM\nService: auth\nStatus: RESOLVED', create_time: 500_000,
      });
      await rt.flushPending();
      const fpFrameless = rt.gate.computeSocFingerprint({ rule_id: 'RC_BLOCK_WM', service: 'auth', error: 'Timeout' });
      assert.equal(rt.db.getFingerprint(fpFrameless)?.recovered_at, null, 'R39 P0-07: frameless active P0 A MUST NOT be closed by ambiguous error-less recovery');
      assert.equal(
        rt.db.listCards().some((c) => c.detail.alert_recovered === true),
        false,
        'R39 P0-07: ambiguous error-less recovery MUST NOT publish phantom 已恢复 digest',
      );

      // Ensure today's cap (2/2) is exhausted
      while (rt.db.countCodexRunsToday(curNow) < 2) {
        rt.gate.consumeCodexRun('seed', curNow);
      }
      const exhaustedDayUsed = rt.db.countCodexRunsToday(curNow);
      assert.equal(exhaustedDayUsed, 2);

      // P1-14: Two distinct Meego pushes for item `42` in the same millisecond at exhausted cap -> TWO queued jobs!
      for (const mId of ['om_meego_1', 'om_meego_2']) {
        await rt.feishuSensor.processMessage({
          message_id: mId, chat_id: 'oc_meego', chat_type: 'p2p', sender_id: 'ou_m', sender_name: 'Meego', sender_type: 'bot',
          text: `Bug assigned: https://meego.feishu.cn/space/issue/detail/42 (${mId})`, create_time: curNow,
        });
      }
      assert.equal(
        rt.db.listAllJobsByStates(['queued']).filter((j) => j.scenario === 's3_meego').length,
        2,
        'R39 P1-14: two same-ms Meego messages MUST create two distinct queued jobs',
      );
      // Cancel the 2 Meego test jobs so tomorrow's cap=2 tests the 4 deferred boss DMs cleanly
      for (const mj of rt.db.listAllJobsByStates(['queued']).filter((j) => j.scenario === 's3_meego')) {
        rt.db.updateJob(mj.id, { state: 'cancelled', heartbeat_at: curNow });
      }

      // P1-12 & P1-13: Defer 4 boss DMs (`dm_one, dm_two, dm_three, dm_four`) today; tomorrow's tick with cap=2 runs ONLY `dm_one, dm_two` in FIFO order!
      let dmTs = 500_000;
      for (const label of ['dm_one', 'dm_two', 'dm_three', 'dm_four']) {
        dmTs += 1000;
        await rt.feishuSensor.processMessage({
          message_id: `om_${label}`, chat_id: 'oc_dm_fifo', chat_type: 'p2p', sender_id: 'ou_boss', sender_name: 'Boss', sender_type: 'user',
          text: `请拍板确认方案 ${label}？`, create_time: dmTs,
        });
      }
      assert.equal(rt.db.countCodexRunsToday(curNow), 2, 'R39 P1-12: zero extra runs on exhausted day');

      curNow += 24 * 3600 * 1000;
      await rt.tick();
      await rt.flushPending();
      assert.equal(rt.db.countCodexRunsToday(curNow), 2, 'R39 P1-12: tomorrow tick MUST respect cap=2 (2/2, NOT 4/2)');
      assert.equal(rt.cards.get('feishu:oc_dm_fifo')?.detail.message_id, 'om_dm_two', 'R39 P1-13: FIFO order MUST run dm_one then dm_two (anchoring on dm_two, NOT dm_one)');

      // P1-19: Same-timestamp self-message with `hasHumanReply -> false` MUST NOT collapse card!
      probeMode = 'false_bool';
      await rt.feishuSensor.processMessage({
        message_id: 'om_self_eq_false', chat_id: 'oc_dm_fifo', chat_type: 'p2p', sender_id: 'ou_me', sender_name: 'Me', sender_type: 'user',
        text: '同毫秒无关消息', create_time: 502_000,
      });
      assert.equal(rt.cards.get('feishu:oc_dm_fifo')?.state, 'open', 'R39 P1-19: boolean false from hasHumanReply MUST NOT collapse card');

      // P1-18: Hold probe for Card A (`om_dm_two`), publish replacement Card B (`om_dm_B`), then release A's stale probe -> B MUST stay open!
      probeMode = 'hold_A';
      const selfProbePromise = rt.feishuSensor.processMessage({
        message_id: 'om_self_hold_A', chat_id: 'oc_dm_fifo', chat_type: 'p2p', sender_id: 'ou_me', sender_name: 'Me', sender_type: 'user',
        text: '同毫秒触发探针', create_time: 502_000,
      });
      await new Promise((r) => setTimeout(r, 10));
      await rt.cards.upsert({
        thread_key: 'feishu:oc_dm_fifo', job_id: 'job_card_b', type: 'ready', channel: 'decide',
        lines: ['Card B'], buttons: [], detail: { scenario: 's1_reply', chat_id: 'oc_dm_fifo', message_id: 'om_dm_B', draft: 'B' },
      });
      (releaseHeldProbe as (() => void) | null)?.();
      await selfProbePromise;
      assert.equal(rt.cards.get('feishu:oc_dm_fifo')?.state, 'open', 'R39 P1-18: stale probe for Card A MUST NOT collapse replacement Card B');

      // P1-17: Clarification `wait_reply` anchored on `om_followup` (`create_time = 700_000`) MUST NOT be collapsed by older self-message (`690_000`)!
      rt.db.upsertWait({
        job_id: 'job_card_b', chat_id: 'oc_dm_fifo', after_msg_id: 'om_ask_q',
        deadline: curNow + 60_000, nudged: 0, target_user: 'ou_boss', thread_id: null, sent_at: 680_000,
      });
      rt.db.createJob({
        id: 'job_card_b', scenario: 's1_reply', fp: null, thread_key: 'feishu:oc_dm_fifo', service: null, worktree: null,
        state: 'waiting_reply', round: 0, codex_thread: 'th_39', heartbeat_at: curNow, result: {}, created_at: curNow,
      });
      await rt.feishuSensor.processMessage({
        message_id: 'om_followup', chat_id: 'oc_dm_fifo', chat_type: 'p2p', sender_id: 'ou_boss', sender_name: 'Boss', sender_type: 'user',
        text: '补充说明在这里', create_time: 700_000,
      });
      await rt.flushPending();
      assert.equal(rt.cards.get('feishu:oc_dm_fifo')?.state, 'open');
      assert.equal(rt.cards.get('feishu:oc_dm_fifo')?.detail.message_id, 'om_followup');
      await rt.feishuSensor.processMessage({
        message_id: 'om_self_690', chat_id: 'oc_dm_fifo', chat_type: 'p2p', sender_id: 'ou_me', sender_name: 'Me', sender_type: 'user',
        text: '十秒前的旧回复', create_time: 690_000,
      });
      assert.equal(rt.cards.get('feishu:oc_dm_fifo')?.state, 'open', 'R39 P1-17: older self-message MUST NOT collapse clarification continuation card');

      await rt.stop();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
