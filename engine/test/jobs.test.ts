import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
} from '../src/runner/codex.js';
import { GitWorktreeManager } from '../src/runner/worktree.js';
import { FeishuNotifier, renderFeishuCardJson, type FeishuClientLike } from '../src/notify.js';
import { FeishuSensor, type IncomingReplyEvent, type ParsedMeegoPush, type ParsedSocAlert } from '../src/sensors/feishu.js';
import { LarkWsSensor } from '../src/sensors/lark-ws.js';
import { ClockSensor, addWorkHours } from '../src/sensors/clock.js';
import { ReplyJobRunner, type ReplySchemaOutput } from '../src/jobs/reply.js';
import {
  FixJobRunner,
  isTestFilePath,
  type DiagnoseOutput,
  type GreenFixOutput,
  type PrPackageOutput,
  type RedTestOutput,
  type ReviewAxisOutput,
} from '../src/jobs/fix.js';
import { SpecJobRunner, type GrillRoundOutput, type SpecPackageOutput } from '../src/jobs/spec.js';
import { MeetingJobRunner, estimateTokens, type MeetingDigestOutput } from '../src/jobs/meeting.js';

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

function createTempGitRepo(rootDir: string, files: Record<string, string>): string {
  const repoDir = join(rootDir, 'repo');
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
    active_hours: { workday: '09:00-21:00', p0_only_outside: true },
    feishu: {
      app_profile: 'aiu-spy',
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

function makeReposConfig(repoDir: string, worktreeRoot: string): ReposConfig {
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
    services: [checkoutService],
  };
}

// ─── 1. CodexRunner + GitWorktreeManager + FeishuNotifier + LarkWsSensor ───

test('CodexRunner inlines SKILL.md verbatim, parses JSONL, and kills stalled runs with retry', async () => {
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
    assert.deepEqual(extractAgentText({ type: 'item.completed', item: { type: 'agent_message', text: '{"ok":true}' } }), {
      text: '{"ok":true}',
      isDelta: false,
    });

    // Stall watchdog test using a real node child that sleeps without outputting
    const { spawn } = await import('node:child_process');
    let attempts = 0;
    const realStallRunner = new CodexRunner({
      codexBin: process.execPath,
      defaultStallTimeoutMs: 100,
      spawnFn: (_cmd, _args, options) => {
        attempts++;
        return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], options);
      },
    });
    const res = await realStallRunner.exec({
      cwd: tmp,
      sandbox: 'read-only',
      prompt: 'hi',
      maxRetries: 1,
    });
    assert.equal(res.ok, false);
    assert.equal(res.timedOut, true);
    assert.equal(attempts, 2, 'should retry at most once on stall (1 initial + 1 retry)');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('GitWorktreeManager manages real temp git worktrees, SHA locks, and rebaseDryRun conflicts', async () => {
  const tmp = createTempDir('wt');
  try {
    const repo = createTempGitRepo(tmp, {
      'src/app.mjs': 'export const val = 1;\n',
    });
    const mgr = new GitWorktreeManager(createHermeticCommandRunner());
    const wt1 = join(tmp, 'wt1');

    await mgr.fetch(repo);
    await mgr.create(repo, wt1, 'main', 'spy/test-branch');

    writeFileSync(join(wt1, 'src/app.mjs'), 'export const val = 2;\n', 'utf8');
    const changed = await mgr.changedFiles(wt1);
    assert.deepEqual(changed, ['src/app.mjs']);

    const shaBefore = await mgr.fileSha(join(wt1, 'src/app.mjs'));
    assert.equal(shaBefore.length, 64);

    await mgr.commitAll(wt1, 'update val to 2');
    const dryClean = await mgr.rebaseDryRun(wt1, 'main');
    assert.equal(dryClean.ok, true);

    // Create conflicting commit on main
    writeFileSync(join(repo, 'src/app.mjs'), 'export const val = 999;\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: repo, env: HERMETIC_GIT_ENV, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'main conflicting edit'], { cwd: repo, env: HERMETIC_GIT_ENV, stdio: 'pipe' });

    const dryConflict = await mgr.rebaseDryRun(wt1, 'main');
    assert.equal(dryConflict.ok, false);
    assert.ok(dryConflict.conflicts.length > 0);

    const stat = await mgr.diffStat(wt1, 'main');
    assert.equal(stat.files, 1);
    assert.ok(stat.diff.includes('export const val = 2'));

    await mgr.remove(repo, wt1);
    assert.equal(existsSync(wt1), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('FeishuNotifier renders <=3 lines & <=2 buttons and LarkWsSensor returns immediate toast + async patch', async () => {
  const sentCreates: unknown[] = [];
  const sentPatches: unknown[] = [];

  const mockClient: FeishuClientLike = {
    im: {
      v1: {
        message: {
          async create(payload) {
            sentCreates.push(payload);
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

  const notifier = new FeishuNotifier({ client: mockClient, userOpenId: 'ou_me' });
  const sampleCard: Card = {
    thread_key: 'soc:fp_1',
    job_id: 'job_1',
    type: 'choose',
    channel: 'interrupt',
    lines: ['line1', 'line2', 'line3', 'line4', 'line5'],
    buttons: [
      { id: 'revert', label: '回滚·推荐', primary: true },
      { id: 'allowlist', label: '临时白名单' },
      { id: 'take_over', label: '我来' },
    ],
    links: {},
    codex_thread: 'th_1',
    payload_sha: 'sha_abc',
    state: 'open',
    feishu_msg_id: 'om_bot_1',
    grant_offer: false,
    detail: {},
    updated_at: Date.now(),
  };

  const rendered = renderFeishuCardJson(sampleCard) as {
    schema: string;
    body: { elements: Array<{ tag: string; content?: string; columns?: unknown[] }> };
  };
  assert.equal(rendered.schema, '2.0');
  const mdEl = rendered.body.elements.find((e) => e.tag === 'markdown');
  assert.equal(mdEl?.content, 'line2\nline3', 'title=line1 + 2 body lines = strictly <=3 lines');
  const btnColSet = rendered.body.elements.find((e) => e.tag === 'column_set');
  assert.equal(btnColSet?.columns?.length, 2, 'remote Feishu card strictly <=2 buttons');

  const sendRes = await notifier.sendInterruptCard(sampleCard);
  assert.equal(sendRes?.messageId, 'om_bot_1');

  let executedReq: unknown = null;
  const ws = new LarkWsSensor({
    executor: {
      async execute(req) {
        executedReq = req;
        return {
          ok: true,
          ledger_id: 'ldg_1',
          outcome: 'ok',
          receipt: {},
          card: { ...sampleCard, state: 'done', detail: { last_outcome: 'ok' } },
        };
      },
    },
    notifier,
  });

  const toast = ws.handleCardAction({
    open_message_id: 'om_bot_1',
    action: { value: { thread_key: 'soc:fp_1', choice: 'revert', payload_sha: 'sha_abc' } },
  });
  assert.deepEqual(toast, { toast: { type: 'info', content: '执行中…' } });

  await ws.flushPending();
  assert.deepEqual(executedReq, { thread_key: 'soc:fp_1', choice: 'revert', via: 'feishu' });
  assert.equal(sentPatches.length, 1, 'should patch Feishu card with outcome after execute()');
});

// ─── 2. S1 Reply Job + FeishuSensor self-reply & batched L1 triage ───

test('S1 ReplyJobRunner handles ready (+grant), ask (+wait.start), later (+todo), and self-reply auto-collapse', async () => {
  const triggers = makeBaseTriggers();
  const store = new InMemoryCardStore();
  let nextOutput: ReplySchemaOutput = {
    conclusion: '已核对限流阈值为 2000 QPS',
    evidence: ['config/rate.yaml:12'],
    draft: '查了配置，目前风控网关限流阈值是 2000 QPS。',
    kind: 'ready',
    confidence: 0.95,
    follow_up_title: '',
    follow_up_eta: '',
  };

  const mockCodex: CodexRunnerPort = {
    async exec<T>(_opts: CodexExecOptions): Promise<CodexExecResult<T>> {
      return { ok: true, threadId: 'th_s1_1', output: nextOutput as unknown as T, rawText: JSON.stringify(nextOutput) };
    },
    async resume<T>(_opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
      return { ok: true, threadId: 'th_s1_1', output: nextOutput as unknown as T, rawText: JSON.stringify(nextOutput) };
    },
  };

  let grantCalled = false;
  let humanReplied = false;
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
          return humanReplied;
        },
      },
    },
    now: () => new Date('2026-11-27T10:00:00+08:00').getTime(),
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
    received_at: Date.now(),
  };

  // Case 1: ready + Earned Grant auto-exec
  const readyRes = await runner.run(baseEvent, { channel: 'decide', why: 'VIP 私聊提问' });
  assert.equal(readyRes.status, 'auto_executed');
  assert.equal(grantCalled, true);
  assert.equal(store.get('feishu:oc_vip_1')?.type, 'ready');
  assert.ok((store.get('feishu:oc_vip_1')?.lines.length ?? 0) <= 5);
  assert.ok((store.get('feishu:oc_vip_1')?.buttons.length ?? 0) <= 3);

  // Case 2: ask -> creates wait.start op
  nextOutput = {
    conclusion: '需确认查询的业务线环境',
    evidence: ['存在 prod/boe 两套配置'],
    draft: '你问的是国内 prod 还是 boe 环境的限流配置？',
    kind: 'ask',
    confidence: 0.9,
    follow_up_title: '',
    follow_up_eta: '',
  };
  const askRes = await runner.run({ ...baseEvent, message_id: 'om_2', chat_id: 'oc_vip_2' }, { channel: 'decide', why: 'VIP 提问存在歧义' });
  assert.equal(askRes.status, 'surfaced');
  assert.equal(askRes.card?.type, 'ask');
  const askOps = askRes.card?.buttons[0]?.ops ?? [];
  assert.ok(askOps.some((o) => o.op === 'wait.start'), 'ask card primary button must include wait.start op');

  // Case 3: later -> deferral draft + todo.create op
  nextOutput = {
    conclusion: '需排查日志后再给结论',
    evidence: ['需要查历史慢查询'],
    draft: '我看一下，16 点前回你',
    kind: 'later',
    confidence: 0.85,
    follow_up_title: '核对慢查询原因并回复 Alice',
    follow_up_eta: '16 点',
  };
  const laterRes = await runner.run({ ...baseEvent, message_id: 'om_3', chat_id: 'oc_vip_3' }, { channel: 'decide', why: '需进一步排查' });
  assert.equal(laterRes.status, 'surfaced');
  const laterOps = laterRes.card?.buttons[0]?.ops ?? [];
  assert.ok(laterOps.some((o) => o.op === 'feishu.reply'));
  assert.ok(laterOps.some((o) => o.op === 'todo.create'));

  // Case 4: self-reply freshness check auto-collapses card
  humanReplied = true;
  const collapsedRes = await runner.run({ ...baseEvent, message_id: 'om_4', chat_id: 'oc_vip_1' }, { channel: 'decide', why: 'VIP' });
  assert.equal(collapsedRes.status, 'collapsed');
  assert.equal(store.collapses.at(-1)?.reason, '你已在飞书手动回复');

  // Case 5: FeishuSensor self-message triggers collapse and NEVER triggers reply job; quiet cycle = 0 triage calls
  let triageCalls = 0;
  let selfCollapseChat = '';
  let waitResumedText = '';
  const routedReplies: IncomingReplyEvent[] = [];
  const routedAlerts: ParsedSocAlert[] = [];
  const routedMeego: ParsedMeegoPush[] = [];
  const cursors = new Map<string, string>();

  const sensor = new FeishuSensor({
    triggers,
    selfUserId: 'ou_me',
    cmd: {
      async run(_cmd, args): Promise<CommandResult> {
        if (args.includes('+chat-list')) {
          return { code: 0, stdout: JSON.stringify({ items: [] }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ items: [] }), stderr: '' };
      },
    },
    codex: {
      async exec<T>(): Promise<CodexExecResult<T>> {
        triageCalls++;
        return { ok: true, threadId: null, output: { items: [] } as unknown as T, rawText: '' };
      },
      async resume<T>(): Promise<CodexExecResult<T>> {
        return { ok: true, threadId: null, output: null, rawText: '' };
      },
    },
    ports: {
      getCursor: (k) => cursors.get(k) ?? null,
      setCursor: (k, v) => { cursors.set(k, v); },
      getWaitByChat: (chatId) =>
        chatId === 'oc_waiting'
          ? { job_id: 'job_w1', chat_id: 'oc_waiting', after_msg_id: 'om_q1', deadline: Date.now() + 9999, nudged: 0 }
          : null,
      onSelfReply: (chatId) => { selfCollapseChat = chatId; },
      onWaitReply: (_w, txt) => { waitResumedText = txt; },
      onSocAlert: (a) => { routedAlerts.push(a); },
      onMeegoPush: (p) => { routedMeego.push(p); },
      onReplyMessage: (m) => { routedReplies.push(m); },
    },
  });

  await sensor.pollChats();
  assert.equal(triageCalls, 0, 'quiet poll cycle MUST make 0 codex calls');

  await sensor.processMessage({
    message_id: 'om_self_1',
    chat_id: 'oc_vip_1',
    sender_id: 'ou_me',
    text: '我自己回复了',
    create_time: Date.now(),
  });
  assert.equal(selfCollapseChat, 'oc_vip_1');
  assert.equal(routedReplies.length, 0);

  await sensor.processMessage({
    message_id: 'om_wait_ans',
    chat_id: 'oc_waiting',
    sender_id: 'ou_bob',
    text: '是 prod 环境',
    create_time: Date.now(),
  });
  assert.equal(waitResumedText, '是 prod 环境');

  await sensor.processMessage({
    message_id: 'om_soc_1',
    chat_id: 'oc_soc_alert',
    sender_id: 'bot_soc',
    sender_type: 'bot',
    text: '规则: RC_BLOCK_LOGIN_SPIKE\n服务: risk.gateway.api\n错误: NullPointerException 150/min',
    create_time: Date.now(),
  });
  assert.equal(routedAlerts.length, 1);
  assert.equal(routedAlerts[0]?.is_p0, true);
  assert.equal(routedAlerts[0]?.rule_id, 'RC_BLOCK_LOGIN_SPIKE');

  await sensor.processMessage({
    message_id: 'om_meego_1',
    chat_id: 'oc_meego_bot',
    sender_id: 'Meego',
    sender_name: 'Meego',
    sender_type: 'bot',
    text: '指派给你：https://meego.feishu.cn/proj/issue/detail/4521',
    create_time: Date.now(),
  });
  assert.equal(routedMeego.length, 1);
  assert.equal(routedMeego[0]?.item_id, '4521');
});

// ─── 3. S2 SOC P0: Phase A RCA Interrupt -> Phase B in-place upgrade + Recovered downgrade ───

test('S2 SOC P0 surfaces Phase A Interrupt card then upgrades SAME thread_key in-place to Ready; recovered downgrades to Digest', async () => {
  const tmp = createTempDir('soc-p0');
  try {
    const repoDir = createTempGitRepo(tmp, {
      'src/limiter.mjs': 'export function shouldBlock(user) { return user.tier.length > 0; }\n',
      'test/existing.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("ok", () => assert.equal(1, 1));\n',
    });
    const wtRoot = join(tmp, 'worktrees');
    const repos = makeReposConfig(repoDir, wtRoot);
    const triggers = makeBaseTriggers();
    const store = new InMemoryCardStore();
    const cmd = createHermeticCommandRunner();
    const worktree = new GitWorktreeManager(cmd);

    const p0RcaEvents: Card[] = [];

    const mockCodex: CodexRunnerPort = {
      async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
          const d: DiagnoseOutput = {
            reproducible: true,
            summary: '空 tier 触发封控异常',
            root_cause: 'user.tier 未判空导致 TypeError',
            hypotheses: ['user.tier 为 undefined', '上游未透传 tier', '反序列化丢失'],
            evidence: ['src/limiter.mjs:1', 'commit abc1234'],
            seam: 'src/limiter.mjs#shouldBlock',
            test_plan: 'Call shouldBlock({}) and assert false without throwing',
            recommended_mitigation: 'revert',
            suspect_commit: 'abc1234',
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
          const axis = opts.prompt.includes('Standards') ? 'standards' : 'spec';
          const rev: ReviewAxisOutput = { axis, approved: true, blockers: [], judgments: ['建议补充 metrics'] };
          return { ok: true, threadId: null, output: rev as unknown as T, rawText: '' };
        }
        if (opts.outputSchemaPath?.endsWith('pr.json')) {
          const pr: PrPackageOutput = {
            title: 'fix(risk-gateway): guard null user.tier in shouldBlock',
            summary: '修复 user.tier 空指针',
            body: 'Fixes null tier crash',
            meego_comment: 'fixed',
          };
          return { ok: true, threadId: null, output: pr as unknown as T, rawText: '' };
        }
        throw new Error(`Unexpected exec schema: ${opts.outputSchemaPath}`);
      },
      async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
        writeFileSync(
          join(opts.cwd, 'src/limiter.mjs'),
          'export function shouldBlock(user) { return Boolean(user?.tier && user.tier.length > 0); }\n',
          'utf8',
        );
        const g: GreenFixOutput = {
          summary: 'guard user?.tier',
          edited_files: ['src/limiter.mjs'],
          fix_explanation: 'safe optional chaining on user?.tier',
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
          // Simulate Feishu bot assigning a message_id when P0 Interrupt card is delivered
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
    assert.equal(outcome.status, 'ready', `expected ready, got ${outcome.status}: ${outcome.failureReason}`);
    assert.equal(p0RcaEvents.length, 1, 'P0 must immediately surface Phase A RCA Interrupt card');
    assert.equal(p0RcaEvents[0]?.channel, 'interrupt');
    assert.equal(p0RcaEvents[0]?.thread_key, 'soc:fp_login_npe');
    assert.ok(p0RcaEvents[0]?.buttons.some((b) => b.ops?.[0]?.op === 'mitigation.revert_pr'));

    // Final card MUST be the exact same thread_key upgraded in-place preserving feishu_msg_id!
    const finalCard = store.get('soc:fp_login_npe');
    assert.equal(finalCard?.type, 'ready');
    assert.equal(finalCard?.feishu_msg_id, 'om_p0_msg_99', 'in-place upgrade must preserve feishu_msg_id');
    assert.equal(store.cards.size, 1, 'no duplicate card created for P0 upgrade');

    // Recovered alert downgrades card to Digest "疑似抖动"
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

// ─── 4. S3 Meego TDD Repair Blueprint strict invariants ───

test('S3 Meego Repair Blueprint enforces test-only Red, failing Red, Red SHA-256 lock, 2-axis blocker loop, max 2 rounds, and unmatched repo choose', async () => {
  assert.equal(isTestFilePath('test/sku.test.mjs'), true);
  assert.equal(isTestFilePath('pkg/handler_test.go'), true);
  assert.equal(isTestFilePath('src/sku.mjs'), false);

  const tmp = createTempDir('meego-bp');
  try {
    const repoDir = createTempGitRepo(tmp, {
      'src/sku.mjs': 'export function formatSku(item) { return item.sku.trim(); }\n',
      'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
    });
    const wtRoot = join(tmp, 'worktrees');
    const repos = makeReposConfig(repoDir, wtRoot);
    const triggers = makeBaseTriggers();
    const cmd = createHermeticCommandRunner();
    const worktree = new GitWorktreeManager(cmd);

    const baseDiag: DiagnoseOutput = {
      reproducible: true,
      summary: '空 sku 导致白屏',
      root_cause: 'item.sku 未判空',
      hypotheses: ['item.sku 为 null', 'SKU 字段缺失', '上游接口返回空对象'],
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
      chat_id: 'oc_meego',
      message_id: 'om_m1',
      url: 'https://meego.feishu.cn/proj/issue/detail/4521',
      item_type: 'issue',
      item_id: '4521',
      raw_text: '下单页白屏',
      received_at: Date.now(),
    };

    // 4a. Unmatched repo -> 🔀 Choose card with config.bind_repo
    {
      const store = new InMemoryCardStore();
      const runner = new FixJobRunner({
        repos,
        triggers,
        codex: {
          async exec() { throw new Error('should not call codex when unmatched'); },
          async resume() { throw new Error('should not call codex'); },
        },
        worktree,
        cmd,
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => null,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '4521', title: '未知模块故障', module: '未知模块' }),
        },
      });
      const res = await runner.runMeegoBug(meegoPush);
      assert.equal(res.status, 'unmatched_repo');
      assert.equal(res.card?.type, 'choose');
      assert.equal(res.card?.buttons[0]?.ops?.[0]?.op, 'config.bind_repo');
    }

    // 4b. Red step edits production code -> REJECTED immediately -> 🧾 Report
    {
      const store = new InMemoryCardStore();
      const runner = new FixJobRunner({
        repos,
        triggers,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              return { ok: true, threadId: 'th_bad_red', output: baseDiag as unknown as T, rawText: '' };
            }
            // Violates rule: edits prod file src/sku.mjs during red step!
            writeFileSync(join(opts.cwd, 'src/sku.mjs'), 'export function formatSku() { return ""; }\n', 'utf8');
            writeFileSync(join(opts.cwd, 'test/sku.test.mjs'), 'import test from "node:test"; test("x", () => {});\n', 'utf8');
            const redOut: RedTestOutput = {
              test_files: ['test/sku.test.mjs'],
              focused_test_vars: { pkg: '', file: 'test/sku.test.mjs', test_name: 'x' },
              expected_failure_reason: 'should fail',
            };
            return { ok: true, threadId: 'th_bad_red', output: redOut as unknown as T, rawText: '' };
          },
          async resume() { throw new Error('must not enter green when red edited prod code'); },
        },
        worktree,
        cmd,
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '4521', title: '下单页白屏', module: '下单页' }),
        },
      });
      const res = await runner.runMeegoBug(meegoPush);
      assert.equal(res.status, 'report');
      assert.match(res.failureReason ?? '', /非测试文件/);
      assert.ok(res.worktreePath && existsSync(res.worktreePath), 'worktree preserved for report');
    }

    // 4c. Red test PASSES on base (exit 0) -> REJECTED -> 🧾 Report
    {
      const store = new InMemoryCardStore();
      const runner = new FixJobRunner({
        repos,
        triggers,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              return { ok: true, threadId: 'th_pass_red', output: baseDiag as unknown as T, rawText: '' };
            }
            writeFileSync(
              join(opts.cwd, 'test/sku.test.mjs'),
              'import test from "node:test"; import assert from "node:assert/strict"; test("passes on base", () => assert.equal(1, 1));\n',
              'utf8',
            );
            const redOut: RedTestOutput = {
              test_files: ['test/sku.test.mjs'],
              focused_test_vars: { pkg: '', file: 'test/sku.test.mjs', test_name: 'passes' },
              expected_failure_reason: 'none',
            };
            return { ok: true, threadId: 'th_pass_red', output: redOut as unknown as T, rawText: '' };
          },
          async resume() { throw new Error('must not enter green when red test did not fail'); },
        },
        worktree,
        cmd,
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '4521', title: '下单页白屏', module: '下单页' }),
        },
      });
      const res = await runner.runMeegoBug(meegoPush);
      assert.equal(res.status, 'report');
      assert.match(res.failureReason ?? '', /意外通过/);
    }

    // 4d. Green round tampers with red test file -> SHA-256 lock rejects BOTH rounds -> 🧾 Report
    {
      const store = new InMemoryCardStore();
      let greenRounds = 0;
      const runner = new FixJobRunner({
        repos,
        triggers,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              return { ok: true, threadId: 'th_tamper', output: baseDiag as unknown as T, rawText: '' };
            }
            writeFileSync(
              join(opts.cwd, 'test/sku.test.mjs'),
              'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { formatSku } from "../src/sku.mjs";\ntest("null sku", () => assert.equal(formatSku({ sku: null }), ""));\n',
              'utf8',
            );
            const redOut: RedTestOutput = {
              test_files: ['test/sku.test.mjs'],
              focused_test_vars: { pkg: '', file: 'test/sku.test.mjs', test_name: 'null sku' },
              expected_failure_reason: 'TypeError',
            };
            return { ok: true, threadId: 'th_tamper', output: redOut as unknown as T, rawText: '' };
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            greenRounds++;
            // Cheating agent weakens the red test file instead of fixing prod cleanly!
            writeFileSync(
              join(opts.cwd, 'test/sku.test.mjs'),
              'import test from "node:test"; test("weakened", () => {});\n',
              'utf8',
            );
            const g: GreenFixOutput = {
              summary: 'weakened test',
              edited_files: ['test/sku.test.mjs'],
              fix_explanation: 'cheated',
              addressed_blockers: [],
            };
            return { ok: true, threadId: opts.threadId, output: g as unknown as T, rawText: '' };
          },
        },
        worktree,
        cmd,
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '4521', title: '下单页白屏', module: '下单页' }),
        },
      });
      const res = await runner.runMeegoBug(meegoPush);
      assert.equal(res.status, 'report');
      assert.equal(greenRounds, 2, `must enforce max 2 fix rounds (failureReason=${res.failureReason})`);
      assert.match(res.failureReason ?? '', /红测文件被篡改/);
      assert.ok(res.worktreePath && existsSync(res.worktreePath));
    }

    // 4e. Parallel 2-axis code-review returns blocker in Round 1 -> feeds back to Round 2 -> 0 blockers -> ✅ Ready
    {
      const store = new InMemoryCardStore();
      let greenRound = 0;
      let reviewCalls = 0;
      const seenAxes: string[] = [];
      let round2Prompt = '';

      const runner = new FixJobRunner({
        repos,
        triggers,
        codex: {
          async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.outputSchemaPath?.endsWith('diagnose.json')) {
              return { ok: true, threadId: 'th_happy', output: baseDiag as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('red.json')) {
              writeFileSync(
                join(opts.cwd, 'test/sku.test.mjs'),
                'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { formatSku } from "../src/sku.mjs";\ntest("null sku", () => assert.equal(formatSku({ sku: null }), ""));\n',
                'utf8',
              );
              const redOut: RedTestOutput = {
                test_files: ['test/sku.test.mjs'],
                focused_test_vars: { pkg: '', file: 'test/sku.test.mjs', test_name: 'null sku' },
                expected_failure_reason: 'TypeError',
              };
              return { ok: true, threadId: 'th_happy', output: redOut as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('review.json')) {
              reviewCalls++;
              const isStandards = opts.prompt.includes('Engineering Standards');
              seenAxes.push(isStandards ? 'standards' : 'spec');
              // On Round 1, Spec axis finds a blocker; on Round 2, both axes approve!
              if (greenRound === 1 && !isStandards) {
                const rev: ReviewAxisOutput = {
                  axis: 'spec',
                  approved: false,
                  blockers: [
                    {
                      file: 'src/sku.mjs',
                      line: 1,
                      issue: 'Handle undefined item itself, not only item.sku',
                      fix_hint: 'Use item?.sku ?? ""',
                    },
                  ],
                  judgments: [],
                };
                return { ok: true, threadId: null, output: rev as unknown as T, rawText: '' };
              }
              const rev: ReviewAxisOutput = {
                axis: isStandards ? 'standards' : 'spec',
                approved: true,
                blockers: [],
                judgments: isStandards ? ['命名清晰'] : [],
              };
              return { ok: true, threadId: null, output: rev as unknown as T, rawText: '' };
            }
            if (opts.outputSchemaPath?.endsWith('pr.json')) {
              const pr: PrPackageOutput = {
                title: 'fix(checkout-web): guard null sku',
                summary: '空 sku 判空修复',
                body: 'Fixes null sku white screen',
                meego_comment: '已提交 Draft PR',
              };
              return { ok: true, threadId: null, output: pr as unknown as T, rawText: '' };
            }
            throw new Error(`Unexpected exec: ${opts.outputSchemaPath}`);
          },
          async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            greenRound++;
            if (greenRound === 1) {
              writeFileSync(
                join(opts.cwd, 'src/sku.mjs'),
                'export function formatSku(item) { return (item.sku ?? "").trim(); }\n',
                'utf8',
              );
            } else {
              round2Prompt = opts.prompt;
              writeFileSync(
                join(opts.cwd, 'src/sku.mjs'),
                'export function formatSku(item) { return (item?.sku ?? "").trim(); }\n',
                'utf8',
              );
            }
            const g: GreenFixOutput = {
              summary: `round ${greenRound}`,
              edited_files: ['src/sku.mjs'],
              fix_explanation: 'handled null item & sku',
              addressed_blockers: greenRound === 2 ? ['Handle undefined item'] : [],
            };
            return { ok: true, threadId: opts.threadId, output: g as unknown as T, rawText: '' };
          },
        },
        worktree,
        cmd,
        ports: {
          upsertCard: (c) => store.upsert(c),
          routeService: () => repos.services[0]!,
          listServices: () => repos.services,
          fetchMeegoContext: async () => ({ ok: true, id: '4521', title: '下单页白屏', module: '下单页' }),
        },
      });

      const res = await runner.runMeegoBug(meegoPush);
      assert.equal(res.status, 'ready');
      assert.equal(res.roundsUsed, 2);
      assert.equal(reviewCalls, 4, '2 parallel review calls per round × 2 rounds = 4');
      assert.ok(seenAxes.includes('standards') && seenAxes.includes('spec'));
      assert.match(round2Prompt, /Handle undefined item/, 'Round 1 review blocker must be fed into Round 2');
      assert.equal(res.card?.type, 'ready');
      assert.equal(res.card?.buttons[0]?.label, '提 PR + Meego 评论');
      assert.ok(res.card?.buttons[0]?.ops?.some((o) => o.op === 'git.draft_pr'));
      assert.ok(res.card?.buttons[0]?.ops?.some((o) => o.op === 'meego.comment'));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 5. S4 Meeting Lifecycle ───

test('S4 MeetingJobRunner enforces <=3k token context pack, Watch nudge filter for 🎯 only, post-meeting digest, and minutes in-place reconciliation', async () => {
  const tmp = createTempDir('meeting');
  try {
    const triggers = makeBaseTriggers();
    const store = new InMemoryCardStore();
    const watchNudges: string[] = [];
    let earKilled = false;

    const mockNotifier = {
      async sendInterruptCard() { return null; },
      async patchCard() { return true; },
      async sendWatchNudge(text: string) {
        watchNudges.push(text);
        return true;
      },
      async sendDigestMessage() { return true; },
    };

    let digestCallCount = 0;
    const mockCodex: CodexRunnerPort = {
      async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        digestCallCount++;
        const isReconciled = opts.prompt.includes('Official Feishu Minutes');
        const out: MeetingDigestOutput = {
          title: '风控网关 Q4 评审',
          summary: isReconciled ? '妙记校正：周四灰度上线' : '初版：确定 QPS 5k 基线',
          decisions: ['压测基线对齐为 5000 QPS'],
          action_items: [
            { task: '补充压测脚本', owner: '张三', ddl: '周三', missing_owner: false },
            { task: '确认回滚预案', owner: '', ddl: '', missing_owner: true },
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

    const bookmarked: WhisperEntry[] = [
      {
        meeting_id: 'mtg_100',
        kind: 'gap',
        icon: '❓',
        text: '回滚方案是什么？',
        topic: 'rollback',
        confidence: 0.9,
        latency_ms: 1200,
        bookmarked: true,
        created_at: Date.now(),
      },
    ];

    const meetingRunner = new MeetingJobRunner({
      triggers,
      codex: mockCodex,
      notifier: mockNotifier,
      meetingsDir: join(tmp, 'meetings'),
      ports: {
        upsertCard: (c) => store.upsert(c),
        getBookmarkedWhispers: () => bookmarked,
        fetchRelatedDocs: async () => ['超长背景文档内容 '.repeat(2000)],
        fetchPriorActionItems: async () => ['上次遗留：补全风控监控告警'],
        fetchRelatedMeego: async () => ['Meego#88 网关灰度方案'],
        spawnEar: () => ({
          pid: 99999,
          kill: () => { earKilled = true; },
        }),
      },
    });

    // T-10 preload with huge doc input -> strictly <= 3000 tokens + <= 4 lines card
    const preload = await meetingRunner.preloadMeeting({
      id: 'mtg_100',
      title: '风控网关 Q4 评审',
      start_time: Date.now() + 600_000,
      description: '讨论限流与灰度',
      doc_urls: ['https://doc.example/1'],
      chat_id: 'oc_mtg_chat',
    });

    assert.ok(preload.contextTokens <= 3000, `context.md must be <= 3000 tokens, got ${preload.contextTokens}`);
    const writtenCtx = readFileSync(preload.contextPath, 'utf8');
    assert.ok(estimateTokens(writtenCtx) <= 3000);
    assert.ok(preload.card.lines.length <= 4, 'pre-meeting card must be <= 4 lines');
    assert.equal(preload.earStarted, true);
    assert.equal(meetingRunner.isEarRunning('mtg_100'), true);

    // Watch nudge filter: ONLY 🎯 triggers Watch nudge; ⚡ / ❓ / 👤 MUST NOT!
    const wConflict = await meetingRunner.onWhisper({
      meeting_id: 'mtg_100', kind: 'conflict', icon: '⚡', text: 'QPS 2k 与 PRD 5k 冲突', topic: 'qps', confidence: 0.92, latency_ms: 900, created_at: Date.now(),
    });
    const wGap = await meetingRunner.onWhisper({
      meeting_id: 'mtg_100', kind: 'gap', icon: '❓', text: '回滚方案是什么？', topic: 'rollback', confidence: 0.9, latency_ms: 900, created_at: Date.now(),
    });
    const wOwner = await meetingRunner.onWhisper({
      meeting_id: 'mtg_100', kind: 'owner', icon: '👤', text: '后续跟进缺 Owner', topic: 'owner', confidence: 0.88, latency_ms: 900, created_at: Date.now(),
    });
    const wMentioned = await meetingRunner.onWhisper({
      meeting_id: 'mtg_100', kind: 'mentioned', icon: '🎯', text: '被问排期：①依赖#88 ②周四 ③风险联调', topic: 'schedule', confidence: 0.95, latency_ms: 800, created_at: Date.now(),
    });

    assert.equal(wConflict.watchNudgeSent, false);
    assert.equal(wGap.watchNudgeSent, false);
    assert.equal(wOwner.watchNudgeSent, false);
    assert.equal(wMentioned.watchNudgeSent, true);
    assert.equal(watchNudges.length, 1);
    assert.match(watchNudges[0]!, /^🎯/);

    // Post-meeting digest stops spy-ear and surfaces card highlighting missing owners
    const post = await meetingRunner.generatePostMeetingDigest('mtg_100');
    assert.equal(earKilled, true, 'spy-ear must be stopped on meeting end');
    assert.equal(post.card.thread_key, 'meeting:mtg_100');
    assert.match(post.card.lines.join('\n'), /缺 Owner/);
    assert.deepEqual(
      post.card.buttons.map((b) => b.label),
      ['发会议群纪要（草稿）', '建待办', '仅存档'],
    );
    // Simulate Feishu msg id to verify in-place reconciliation preserves it
    store.get('meeting:mtg_100')!.feishu_msg_id = 'om_mtg_card_1';

    // Minutes reconciliation upgrades EXACT SAME `meeting:mtg_100` card in-place
    const reconciled = await meetingRunner.reconcileWithMinutes(
      'mtg_100',
      'min_tok_1',
      '官方飞书妙记：最终定于周四灰度上线。',
    );
    assert.equal(digestCallCount, 2);
    assert.equal(reconciled.card.thread_key, 'meeting:mtg_100');
    assert.equal(reconciled.card.feishu_msg_id, 'om_mtg_card_1');
    assert.match(reconciled.card.lines[0] ?? '', /已用飞书妙记校正/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 6. S5 Spec-to-Ship 3-Tap Flow ───

test('S5 SpecJobRunner completes 3-tap flow: Grill accept-all -> Spec approve -> implement+review -> Ready PR card', async () => {
  const tmp = createTempDir('spec-s5');
  try {
    const repoDir = createTempGitRepo(tmp, {
      'src/feature.mjs': 'export function calcDiscount(price) { return price; }\n',
      'test/base.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("base", () => assert.ok(true));\n',
    });
    const wtRoot = join(tmp, 'worktrees');
    const repos = makeReposConfig(repoDir, wtRoot);
    const triggers = makeBaseTriggers();
    const store = new InMemoryCardStore();
    const cmd = createHermeticCommandRunner();
    const worktree = new GitWorktreeManager(cmd);

    const mockCodex: CodexRunnerPort = {
      async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        if (opts.outputSchemaPath?.endsWith('grill-round.json')) {
          const g: GrillRoundOutput = {
            done: false,
            summary: '识别出 2 个边界条件需要确认',
            questions: [
              { id: 'q1', q: '折扣上限是否封顶 50%？', recommended: '是，封顶 50%', why: '防资损' },
              { id: 'q2', q: '负数价格是否抛错？', recommended: '返回 0 不抛错', why: '兼容现有调用方' },
            ],
          };
          return { ok: true, threadId: 'th_s5_1', output: g as unknown as T, rawText: '' };
        }
        if (opts.outputSchemaPath?.endsWith('red.json')) {
          assert.ok(opts.skills?.includes('implement-spec'), 'S5 implementation must inline implement-spec');
          writeFileSync(
            join(opts.cwd, 'test/feature.test.mjs'),
            'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { calcDiscount } from "../src/feature.mjs";\ntest("caps discount at 50%", () => assert.equal(calcDiscount(100, 0.8), 50));\n',
            'utf8',
          );
          const red: RedTestOutput = {
            test_files: ['test/feature.test.mjs'],
            focused_test_vars: { pkg: '', file: 'test/feature.test.mjs', test_name: 'caps' },
            expected_failure_reason: 'returns 100 instead of 50',
          };
          return { ok: true, threadId: 'th_s5_impl', output: red as unknown as T, rawText: '' };
        }
        if (opts.outputSchemaPath?.endsWith('review.json')) {
          const rev: ReviewAxisOutput = { axis: 'standards', approved: true, blockers: [], judgments: [] };
          return { ok: true, threadId: null, output: rev as unknown as T, rawText: '' };
        }
        if (opts.outputSchemaPath?.endsWith('pr.json')) {
          const pr: PrPackageOutput = {
            title: 'feat(checkout-web): cap discount at 50%',
            summary: '折扣上限 50% 实现就绪',
            body: 'Implements spec with capped discount',
            meego_comment: 'PR ready',
          };
          return { ok: true, threadId: null, output: pr as unknown as T, rawText: '' };
        }
        throw new Error(`Unexpected S5 exec: ${opts.outputSchemaPath}`);
      },
      async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
        if (opts.outputSchemaPath?.endsWith('grill-round.json')) {
          const doneGrill: GrillRoundOutput = { done: true, summary: '已全部澄清', questions: [] };
          return { ok: true, threadId: opts.threadId, output: doneGrill as unknown as T, rawText: '' };
        }
        if (opts.outputSchemaPath?.endsWith('spec.json')) {
          const spec: SpecPackageOutput = {
            title: '折扣上限支持',
            summary: '折扣封顶 50% 规格定稿',
            spec_markdown: '# Spec\nCap discount at 50%.',
            seams: ['src/feature.mjs#calcDiscount'],
            tickets: [
              {
                id: 't1',
                title: '实现折扣封顶 50%',
                description: 'calcDiscount(price, rate) caps rate at 0.5',
                seam: 'src/feature.mjs#calcDiscount',
                service_id: 'checkout-web',
              },
            ],
            needs_team_dispatch: false,
            dispatch_reason: '',
          };
          return { ok: true, threadId: opts.threadId, output: spec as unknown as T, rawText: '' };
        }
        if (opts.outputSchemaPath?.endsWith('green.json')) {
          writeFileSync(
            join(opts.cwd, 'src/feature.mjs'),
            'export function calcDiscount(price, rate = 0) { if (price <= 0) return 0; const capped = Math.min(Math.max(rate, 0), 0.5); return price * (1 - capped); }\n',
            'utf8',
          );
          const g: GreenFixOutput = {
            summary: 'implemented discount cap',
            edited_files: ['src/feature.mjs'],
            fix_explanation: 'capped rate to [0, 0.5]',
            addressed_blockers: [],
          };
          return { ok: true, threadId: opts.threadId, output: g as unknown as T, rawText: '' };
        }
        throw new Error(`Unexpected S5 resume: ${opts.outputSchemaPath}`);
      },
    };

    const specRunner = new SpecJobRunner({
      repos,
      triggers,
      codex: mockCodex,
      worktree,
      cmd,
      ports: {
        upsertCard: (c) => store.upsert(c),
        routeService: () => repos.services[0]!,
        listServices: () => repos.services,
      },
    });

    // Step ①: Grill card (Tap #1 = 全部接受推荐)
    const started = await specRunner.start({ title: '折扣上限支持', service_id: 'checkout-web' });
    assert.equal(started.card.type, 'choose');
    assert.match(started.card.lines[0] ?? '', /Grill 第 1 轮 · 2 题待答/);
    assert.equal(started.card.buttons[0]?.label, '全部接受推荐');

    // Tap #1 -> Step ②: Spec card (Tap #2 = 批准 spec)
    const afterGrill = await specRunner.onAnswers(started.job_id, { acceptAll: true });
    assert.equal(afterGrill.stage, 'spec');
    assert.equal(afterGrill.card.buttons[0]?.label, '批准 spec');

    // Tap #2 -> Step ③–⑤: Autonomous implement-spec + TDD + 2-axis Review -> Tap #3 PR card
    const shipped = await specRunner.onSpecApproved(started.job_id);
    assert.equal(shipped.ok, true, `expected ok, card=${JSON.stringify(shipped.card.lines)}`);
    assert.equal(shipped.card.type, 'ready');
    assert.equal(shipped.card.buttons[0]?.label, '提 PR');
    assert.equal(shipped.card.buttons[0]?.ops?.[0]?.op, 'git.draft_pr');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 7. ClockSensor: 4-workhour waits sweep + 18:00 ledger slot dedup ───

test('ClockSensor enforces 4-workhour wait timeout -> Digest nudge -> second timeout -> Report, plus 18:00 ledger dedup', async () => {
  // Verify addWorkHours skips overnight (21:00-09:00) and weekends (Sat/Sun)
  // Friday 2026-11-27 19:00 local time + 4 workhours => Monday 2026-11-30 11:00 local time!
  const fri19 = new Date(2026, 10, 27, 19, 0, 0, 0).getTime();
  const mon11 = addWorkHours(fri19, 4, '09:00-21:00');
  const monDate = new Date(mon11);
  assert.equal(monDate.getDay(), 1, 'should land on Monday');
  assert.equal(monDate.getHours(), 11);
  assert.equal(monDate.getMinutes(), 0);

  const triggers = makeBaseTriggers();
  const store = new InMemoryCardStore();
  const cursors = new Map<string, string>();

  // Create initial Ask card + wait starting Friday 10:00 (4 workhours => Friday 14:00)
  const fri10 = new Date(2026, 10, 27, 10, 0, 0, 0).getTime();
  const firstDeadline = addWorkHours(fri10, 4, '09:00-21:00');
  const waits = new Map<string, WaitRecord>([
    [
      'job_ask_1',
      {
        job_id: 'job_ask_1',
        chat_id: 'oc_chat_1',
        after_msg_id: 'om_q1',
        deadline: firstDeadline,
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

  let currentNow = new Date(2026, 10, 27, 14, 5, 0, 0).getTime(); // Fri 14:05 (past 4 workhours)
  const markedJobStates: Array<{ id: string; state: string }> = [];

  const clock = new ClockSensor({
    triggers,
    now: () => currentNow,
    ports: {
      getCursor: (k) => cursors.get(k) ?? null,
      setCursor: (k, v) => { cursors.set(k, v); },
      listWaits: () => [...waits.values()],
      updateWaitNudged: (jobId, nextDeadline) => {
        const w = waits.get(jobId);
        if (w) {
          w.nudged = 1;
          w.deadline = nextDeadline;
        }
      },
      deleteWait: (jobId) => { waits.delete(jobId); },
      getCardByJobId: (jobId) => store.getByJobId(jobId),
      upsertCard: (c) => store.upsert(c),
      collapseCard: (k, r) => store.collapse(k, r),
      markJobState: (id, state) => { markedJobStates.push({ id, state }); },
      formatEveningLedger: () =>
        '打断 2｜待决 7（已处理 6）｜静默搞定 41｜自动撤销 3｜自动执行 5｜采纳率 86%',
      getPendingStyleDiffs: () => ({
        count: 2,
        samples: [{ original: '好的，我马上查看一下并回复您', edited: '我看下，稍后回你' }],
      }),
    },
  });

  // Tick 1 at Fri 14:05 -> first wait timeout downgrades to Digest `[催一下（已拟好）][我来]` & sets nudged=1
  const t1 = await clock.tick();
  assert.deepEqual(t1.waitsNudged, ['job_ask_1']);
  assert.equal(waits.get('job_ask_1')?.nudged, 1);
  const nudgedCard = store.get('feishu:oc_chat_1');
  assert.equal(nudgedCard?.channel, 'digest');
  assert.deepEqual(
    nudgedCard?.buttons.map((b) => b.label),
    ['催一下（已拟好）', '我来'],
  );

  // Tick 2 at Fri 18:05 -> 18:00 evening ledger + style proposal + second wait timeout -> 🧾 Report!
  currentNow = new Date(2026, 10, 27, 18, 10, 0, 0).getTime();
  const t2 = await clock.tick();
  assert.deepEqual(t2.digestSlotsFired, ['18:00']);
  assert.equal(t2.styleProposalCreated, true);
  assert.deepEqual(t2.waitsEscalatedToReport, ['job_ask_1']);
  assert.equal(waits.size, 0, 'wait should be deleted after escalating to Report');
  assert.equal(store.get('feishu:oc_chat_1')?.type, 'report');
  assert.equal(markedJobStates[0]?.state, 'reported');
  assert.ok(store.get('ledger:2026-11-27'), 'evening attention ledger card must exist');
  assert.ok(store.get('style:2026-11-27'), 'style-diff memory proposal card must exist');

  // Tick 3 at Fri 18:20 -> 18:00 slot MUST be deduped via cursor!
  currentNow = new Date(2026, 10, 27, 18, 20, 0, 0).getTime();
  const t3 = await clock.tick();
  assert.deepEqual(t3.digestSlotsFired, [], '18:00 slot must fire only once per day');
  assert.equal(t3.styleProposalCreated, false);
});
