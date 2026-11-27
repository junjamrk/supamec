import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  type IncomingReplyEvent,
  type ParsedMeegoPush,
  type ParsedSocAlert,
} from '../src/sensors/feishu.js';
import { LarkWsSensor } from '../src/sensors/lark-ws.js';
import { ClockSensor, addWorkHours } from '../src/sensors/clock.js';
import {
  ReplyJobRunner,
  resolveLarkAssignee,
  resolveLarkDueDate,
  type ReplySchemaOutput,
} from '../src/jobs/reply.js';
import {
  FixJobRunner,
  executeParameterizedCommand,
  isTestFilePath,
  validateRedTestFailure,
  type DiagnoseOutput,
  type GreenFixOutput,
  type PrPackageOutput,
  type RedTestOutput,
  type ReviewAxisOutput,
} from '../src/jobs/fix.js';
import { SpecJobRunner, type GrillRoundOutput, type SpecPackageOutput } from '../src/jobs/spec.js';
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

  // P1-16 due/assignee helper tests
  assert.equal(resolveLarkDueDate('今天下班', fixedNow, 'Asia/Shanghai'), '2026-11-27T19:00:00+08:00');
  assert.equal(resolveLarkDueDate('16 点', fixedNow, 'Asia/Shanghai'), '2026-11-27T16:00:00+08:00');
  assert.equal(resolveLarkDueDate('2026-12-01', fixedNow, 'Asia/Shanghai'), 'date:2026-12-01');
  assert.equal(resolveLarkDueDate('3天后', fixedNow, 'Asia/Shanghai'), 'relative:+3d');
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
  assert.equal(todoOp?.params.due, '2026-11-27T19:00:00+08:00');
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
            focused_test_vars: { pkg: '', file: 'test/limiter.test.mjs', test_name: 'null tier' },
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
      const started = await runner1.start({ title: '同仓两票顺序实现', service_id: 'checkout-web' });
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
      const shipped = await runner.onSpecApproved(started.job_id);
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
      const res = await runner.onSpecApproved(started.job_id);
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
          return { pid: 99999, kill: () => { earKilled = true; } };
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
    assert.equal(earKilled, true);
    assert.equal(
      post1.card.buttons.some((b) => b.id === 'send_minutes'),
      false,
      'must NOT offer group-send button or pass meetingId as chat_id when no valid oc_ chat_id exists',
    );
    const todoOps = post1.card.buttons.find((b) => b.id === 'create_todos')?.ops ?? [];
    assert.equal(todoOps[0]?.params.due, 'date:2026-11-28', '明天 must resolve to date:YYYY-MM-DD');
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
