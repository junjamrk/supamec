import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { defaultReposConfig, defaultTriggersConfig } from '../src/config.js';
import { createSpyRuntime } from '../src/main.js';
import type {
  Card,
  CodexExecOptions,
  CodexExecResult,
  CodexResumeOptions,
  CodexRunnerPort,
  CommandResult,
  CommandRunner,
  NotifierPort,
  ReposConfig,
  WorktreePort,
} from '../src/types.js';

function invokeInProcess(
  server: Server,
  method: string,
  url: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; text: string; json: () => unknown }> {
  return new Promise((resolvePromise) => {
    const req = new EventEmitter() as EventEmitter & {
      method: string;
      url: string;
      destroy: () => void;
    };
    req.method = method;
    req.url = url;
    req.destroy = () => {};

    const res = new EventEmitter() as EventEmitter & {
      headersSent: boolean;
      writableEnded: boolean;
      destroyed: boolean;
      writeHead: (statusCode: number) => void;
      write: (chunk: Buffer | string) => boolean;
      end: (chunk?: Buffer | string) => void;
    };
    res.headersSent = false;
    res.writableEnded = false;
    res.destroyed = false;

    let status = 200;
    const chunks: Buffer[] = [];
    res.writeHead = (s) => {
      status = s;
      res.headersSent = true;
    };
    res.write = (c) => {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
      return true;
    };
    res.end = (c) => {
      if (c !== undefined) res.write(c);
      res.writableEnded = true;
      const text = Buffer.concat(chunks).toString('utf8');
      resolvePromise({
        status,
        text,
        json: () => JSON.parse(text),
      });
    };

    server.emit('request', req, res);
    process.nextTick(() => {
      if (body !== undefined) {
        req.emit('data', Buffer.from(JSON.stringify(body)));
      }
      req.emit('end');
    });
  });
}

function makeTrackingNotifier(): {
  notifier: NotifierPort;
  interruptCardsSent: Card[];
  patchedCards: Array<{ messageId: string; card: Card }>;
  watchNudges: string[];
  digestMessages: string[][];
} {
  let msgSeq = 0;
  const interruptCardsSent: Card[] = [];
  const patchedCards: Array<{ messageId: string; card: Card }> = [];
  const watchNudges: string[] = [];
  const digestMessages: string[][] = [];

  const notifier: NotifierPort = {
    async sendInterruptCard(card) {
      msgSeq += 1;
      interruptCardsSent.push(card);
      return { messageId: `om_bot_int_${msgSeq}` };
    },
    async patchCard(messageId, card) {
      patchedCards.push({ messageId, card });
      return true;
    },
    async sendWatchNudge(text) {
      watchNudges.push(text);
      return true;
    },
    async sendDigestMessage(lines) {
      digestMessages.push(lines);
      return true;
    },
  };

  return { notifier, interruptCardsSent, patchedCards, watchNudges, digestMessages };
}

function makeMockWorktree(): WorktreePort {
  let stage: 'red' | 'green' = 'red';
  return {
    async fetch() {},
    async create(_repoPath, worktreePath) {
      stage = 'red';
      const testFile = join(worktreePath, 'test', 'feature.test.ts');
      mkdirSync(dirname(testFile), { recursive: true });
      writeFileSync(testFile, 'test("gray flag", () => {});\n', 'utf8');
    },
    async remove() {},
    async rebaseDryRun() {
      return { ok: true, conflicts: [] };
    },
    async rebase() {
      return { ok: true };
    },
    async diffStat() {
      return {
        files: 2,
        insertions: 18,
        deletions: 2,
        changedFiles: ['test/feature.test.ts', 'src/feature.ts'],
        diff: '+export const featureEnabled = true;',
      };
    },
    async changedFiles() {
      return stage === 'red' ? ['test/feature.test.ts'] : ['test/feature.test.ts', 'src/feature.ts'];
    },
    async fileSha() {
      // Red test SHA stays invariant across green phase
      stage = 'green';
      return 'sha256_red_test_locked';
    },
    async headSha() {
      return 'deadbeef1234';
    },
    async commitAll() {
      return 'cafebabe5678';
    },
    async push() {},
  };
}

describe('AIU-SPY End-to-End Runtime Integration (createSpyRuntime)', () => {
  it('routes S1 DM through FeishuSensor -> ReplyJobRunner -> CardStore -> LarkWsSensor -> ActionExecutor -> done + patch', async () => {
    const workdayNow = new Date(2026, 3, 15, 14, 0, 0).getTime();
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-int-s1-'));
    const { notifier, patchedCards } = makeTrackingNotifier();
    const larkCalls: Array<{ cmd: string; args: string[] }> = [];

    const commandRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        larkCalls.push({ cmd, args: [...args] });
        if (cmd === 'lark-cli' && args.includes('+chat-list')) {
          return {
            code: 0,
            stdout: JSON.stringify({
              items: [
                {
                  chat_id: 'oc_dm_alice',
                  chat_type: 'p2p',
                  name: 'Alice',
                  last_message_time: workdayNow,
                },
              ],
            }),
            stderr: '',
          };
        }
        if (cmd === 'lark-cli' && args.includes('+chat-messages-list')) {
          return {
            code: 0,
            stdout: JSON.stringify({
              items: [
                {
                  message_id: 'om_alice_q1',
                  chat_id: 'oc_dm_alice',
                  chat_type: 'p2p',
                  sender_id: 'ou_alice',
                  sender_name: 'Alice',
                  sender_type: 'user',
                  text: '今晚 8 点前能发布风控网关灰度吗？',
                  create_time: workdayNow,
                },
              ],
            }),
            stderr: '',
          };
        }
        if (cmd === 'lark-cli' && args.includes('+messages-reply')) {
          return {
            code: 0,
            stdout: JSON.stringify({ message_id: 'om_reply_sent_1' }),
            stderr: '',
          };
        }
        return { code: 0, stdout: JSON.stringify({ items: [] }), stderr: '' };
      },
    };

    const codexRunner: CodexRunnerPort = {
      async exec<T>(): Promise<CodexExecResult<T>> {
        return {
          ok: true,
          threadId: 'th_s1_alice',
          rawText: '{}',
          output: {
            conclusion: '可按时在 20:00 前完成灰度发布',
            evidence: ['CI 全绿，发布窗口已锁定'],
            draft: '可以，今晚 8 点前完成风控网关灰度发布。',
            kind: 'ready',
            confidence: 0.94,
            follow_up_title: '',
            follow_up_eta: '',
          } as T,
        };
      },
      async resume<T>(): Promise<CodexExecResult<T>> {
        return { ok: true, threadId: 'th_s1_alice', rawText: '', output: null };
      },
    };

    const triggers = defaultTriggersConfig();
    triggers.feishu.boss = ['ou_alice'];
    const runtime = createSpyRuntime({
      stateDir,
      dbPath: ':memory:',
      repos: defaultReposConfig(),
      triggers,
      commandRunner,
      codexRunner,
      notifier,
      selfUserId: 'ou_me',
      now: () => workdayNow,
    });

    try {
      // 1. FeishuSensor polls DM -> triggers ReplyJobRunner -> upserts Ready card
      const pollRes = await runtime.feishuSensor.poll();
      assert.equal(pollRes.messagesProcessed, 1);

      const card = runtime.cards.get('feishu:oc_dm_alice');
      assert.ok(card !== null, 'Expected S1 card to be created');
      assert.equal(card.type, 'ready');
      assert.equal(card.state, 'open');
      assert.ok(card.lines.length <= 5);
      assert.ok(card.buttons.length <= 3);

      // Attach a Feishu bot message id so LarkWsSensor & CardStore patch it on completion
      runtime.cards.attachFeishuMessage(card.thread_key, 'om_feishu_card_s1');

      // 2. Simulate user clicking primary button on Feishu interactive card via LarkWsSensor
      const toast = runtime.larkWsSensor.handleCardAction({
        open_message_id: 'om_feishu_card_s1',
        action: {
          value: {
            thread_key: card.thread_key,
            choice: 'send',
            payload_sha: card.payload_sha,
          },
        },
      });
      assert.equal(toast.toast.type, 'info');
      assert.match(toast.toast.content, /执行中/);

      // Wait for async execution & card patch to settle
      await runtime.flushPending();

      // 3. Verify outbound lark-cli --as user --idempotency-key fired once, card is done, and Feishu card patched!
      const replyCalls = larkCalls.filter((c) => c.cmd === 'lark-cli' && c.args.includes('+messages-reply'));
      assert.equal(replyCalls.length, 1);
      assert.ok(replyCalls[0]!.args.includes('--as'));
      assert.ok(replyCalls[0]!.args.includes('user'));
      assert.ok(replyCalls[0]!.args.includes('--idempotency-key'));

      const doneCard = runtime.cards.get(card.thread_key)!;
      assert.equal(doneCard.state, 'done');
      assert.equal(doneCard.detail.last_outcome, 'ok');
      assert.ok(
        patchedCards.some((p) => p.messageId === 'om_feishu_card_s1' && p.card.state === 'done'),
      );
    } finally {
      await runtime.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('enforces single-device Interrupt delivery: Mac active -> 0 Feishu cards; Mac locked/idle -> 1 Feishu card + feishu_msg_id attached', async () => {
    const nowTs = new Date(2026, 3, 15, 14, 30, 0).getTime();
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-int-dev-'));
    const { notifier, interruptCardsSent, patchedCards } = makeTrackingNotifier();

    const runtime = createSpyRuntime({
      stateDir,
      dbPath: ':memory:',
      repos: defaultReposConfig(),
      triggers: defaultTriggersConfig(),
      notifier,
      now: () => nowTs,
    });

    const sseUpserts: Card[] = [];
    runtime.bus.subscribeType('card.upsert', (ev) => sseUpserts.push(ev.card));

    try {
      // Case A: Mac unlocked, idle < 60s, not in meeting -> SSE only, ZERO Feishu bot cards!
      runtime.db.setUserState(
        { idle: 8, front_app: 'Safari', mic_busy: false, locked: false, focus: '', in_meeting: false },
        nowTs,
      );
      await runtime.cards.upsert({
        thread_key: 'soc:p0_mac_active',
        type: 'choose',
        channel: 'interrupt',
        lines: ['【SOC·P0】Mac 活跃时仅走本地横幅', '证据：日志异常', '因为：P0'],
        buttons: [{ id: 'revert', label: '回滚', primary: true }],
      });
      await runtime.flushPending();

      assert.equal(interruptCardsSent.length, 0);
      assert.ok(sseUpserts.some((c) => c.thread_key === 'soc:p0_mac_active'));
      assert.equal(runtime.cards.get('soc:p0_mac_active')?.feishu_msg_id, null);

      // Case B: Mac locked / idle -> sends EXACTLY 1 Feishu bot card and attaches feishu_msg_id!
      runtime.db.setUserState(
        { idle: 180, front_app: 'loginwindow', mic_busy: false, locked: true, focus: '', in_meeting: false },
        nowTs + 1000,
      );
      await runtime.cards.upsert({
        thread_key: 'soc:p0_remote',
        type: 'choose',
        channel: 'interrupt',
        lines: ['【SOC·P0】离开 Mac 推送飞书卡', '证据：误杀率飙升', '因为：P0'],
        buttons: [{ id: 'revert', label: '回滚', primary: true }],
      });
      await runtime.flushPending();

      assert.equal(interruptCardsSent.length, 1);
      const attached = runtime.cards.get('soc:p0_remote')!;
      assert.equal(attached.feishu_msg_id, 'om_bot_int_1');

      // In-place Phase B upgrade on the SAME thread_key patches instead of sending a 2nd Feishu card!
      await runtime.cards.upsert({
        thread_key: 'soc:p0_remote',
        type: 'ready',
        channel: 'interrupt',
        lines: ['【SOC·P0】已修好，等待提 PR', '证据：红→绿', '因为：P0'],
        buttons: [{ id: 'pr', label: '提 PR', primary: true }],
      });
      await runtime.flushPending();

      assert.equal(interruptCardsSent.length, 1);
      assert.ok(patchedCards.some((p) => p.messageId === 'om_bot_int_1' && p.card.type === 'ready'));
    } finally {
      await runtime.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('triggers Watch nudge ONLY for 🎯 mentioned whispers and NEVER for ⚡/❓/👤', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-int-whisper-'));
    const { notifier, watchNudges } = makeTrackingNotifier();

    const runtime = createSpyRuntime({
      stateDir,
      dbPath: ':memory:',
      repos: defaultReposConfig(),
      triggers: defaultTriggersConfig(),
      notifier,
    });

    try {
      for (const item of [
        { kind: 'conflict', icon: '⚡', text: '他说 QPS 2k，PRD 写 5k：基线按哪个？' },
        { kind: 'gap', icon: '❓', text: '只讲收益，回滚方案是什么？' },
        { kind: 'owner', icon: '👤', text: '"后续跟进"没有 Owner，问是谁、哪天？' },
      ]) {
        const res = await invokeInProcess(
          runtime.httpServer.server,
          'POST',
          '/api/meeting/mtg_42/whisper',
          { ...item, topic: item.kind, confidence: 0.92 },
        );
        assert.equal(res.status, 200);
      }
      await runtime.flushPending();
      assert.equal(watchNudges.length, 0);

      // Now send 🎯 mentioned whisper -> triggers EXACTLY 1 Watch nudge (no duplicates!)
      const mentionedRes = await invokeInProcess(
        runtime.httpServer.server,
        'POST',
        '/api/meeting/mtg_42/whisper',
        {
          kind: 'mentioned',
          icon: '🎯',
          text: '被问排期：①依赖 Meego#88 ②预计周四 ③风险在联调',
          topic: 'schedule',
          confidence: 0.95,
        },
      );
      assert.equal(mentionedRes.status, 200);
      await runtime.flushPending();

      assert.equal(watchNudges.length, 1);
      assert.match(watchNudges[0]!, /🎯/);
      assert.equal(runtime.db.getMeetingDetails('mtg_42').whispers.length, 4);
    } finally {
      await runtime.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('runs S5 Spec-to-Ship end-to-end (POST /api/spec/start -> grill accept-all -> spec approve -> PR card via ActionExecutor)', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-int-s5-'));
    const { notifier } = makeTrackingNotifier();

    const repos: ReposConfig = {
      ...defaultReposConfig(),
      defaults: {
        ...defaultReposConfig().defaults,
        worktree_root: join(stateDir, 'worktrees'),
      },
      services: [
        {
          id: 'checkout-web',
          repo: stateDir,
          match: { keywords: ['灰度', '开关', 'checkout'] },
          test_cmd: 'fake-test-all',
          focused_test_cmd: 'fake-test-focused {{file}}',
          lint_cmd: 'fake-lint',
        },
      ],
    };

    let focusedCalls = 0;
    const commandRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        if (cmd === 'sh' && args.join(' ').includes('fake-test-focused')) {
          focusedCalls += 1;
          // 1st focused run = Red (MUST FAIL), subsequent = Green (PASS)
          return focusedCalls === 1
            ? { code: 1, stdout: '', stderr: 'AssertionError: expected gray flag to work' }
            : { code: 0, stdout: 'PASS', stderr: '' };
        }
        if (cmd === 'sh' && args.join(' ').includes('fake-test-all')) {
          return { code: 0, stdout: 'ALL PASS', stderr: '' };
        }
        if (cmd === 'sh' && args.join(' ').includes('fake-lint')) {
          return { code: 0, stdout: 'LINT OK', stderr: '' };
        }
        if (cmd === 'gh' && args.includes('create')) {
          return { code: 0, stdout: JSON.stringify({ pr_id: '777', url: 'https://example/pull/777' }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    };

    const codexRunner: CodexRunnerPort = {
      async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        const schema = opts.outputSchemaPath ?? '';
        if (schema.endsWith('grill-round.json')) {
          return {
            ok: true,
            threadId: 'th_s5_1',
            rawText: '{}',
            output: {
              done: false,
              summary: '已查明灰度开关入口',
              questions: [
                {
                  id: 'q1',
                  q: '是否默认按用户尾号 10% 放量？',
                  recommended: '是，默认 10% 并支持白名单覆盖',
                  why: '可快速回滚且风险可控',
                },
              ],
            } as T,
          };
        }
        if (schema.endsWith('red.json')) {
          return {
            ok: true,
            threadId: 'th_s5_red',
            rawText: '{}',
            output: {
              test_files: ['test/feature.test.ts'],
              focused_test_vars: { pkg: '.', file: 'test/feature.test.ts', test_name: 'gray flag' },
              expected_failure_reason: 'missing gray flag logic',
            } as T,
          };
        }
        if (schema.endsWith('review.json')) {
          const isSpec = opts.prompt.toLowerCase().includes('spec');
          return {
            ok: true,
            threadId: 'th_s5_rev',
            rawText: '{}',
            output: {
              axis: isSpec ? 'spec' : 'standards',
              approved: true,
              blockers: [],
              judgments: ['可后续补充监控指标'],
            } as T,
          };
        }
        if (schema.endsWith('pr.json')) {
          return {
            ok: true,
            threadId: 'th_s5_pr',
            rawText: '{}',
            output: {
              title: 'feat(checkout): add gray release toggle',
              summary: '新增灰度开关并补齐单测',
              body: '## Summary\nAdded gray flag with unit tests.',
              meego_comment: '已提交 Draft PR',
            } as T,
          };
        }
        return { ok: true, threadId: 'th_s5_other', rawText: '{}', output: {} as T };
      },
      async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
        const schema = opts.outputSchemaPath ?? '';
        if (schema.endsWith('grill-round.json')) {
          return {
            ok: true,
            threadId: opts.threadId,
            rawText: '{}',
            output: { done: true, summary: '需求已澄清完毕', questions: [] } as T,
          };
        }
        if (schema.endsWith('spec.json')) {
          return {
            ok: true,
            threadId: opts.threadId,
            rawText: '{}',
            output: {
              title: '风控灰度开关',
              summary: '按尾号 10% 放量 + 白名单',
              spec_markdown: '# 风控灰度开关\n\n支持 10% 尾号与白名单覆盖。',
              seams: ['checkout-web/featureFlag'],
              tickets: [
                {
                  id: 't1',
                  title: '实现灰度开关判定逻辑',
                  description: '按用户尾号 10% 灰度放量',
                  seam: 'checkout-web/featureFlag',
                  service_id: 'checkout-web',
                },
              ],
              needs_team_dispatch: false,
              dispatch_reason: '',
            } as T,
          };
        }
        if (schema.endsWith('green.json')) {
          return {
            ok: true,
            threadId: opts.threadId,
            rawText: '{}',
            output: {
              summary: '实现灰度开关判定',
              edited_files: ['src/feature.ts'],
              fix_explanation: '新增 10% 尾号判定和白名单校验',
              addressed_blockers: [],
            } as T,
          };
        }
        return { ok: true, threadId: opts.threadId, rawText: '{}', output: {} as T };
      },
    };

    const runtime = createSpyRuntime({
      stateDir,
      dbPath: ':memory:',
      repos,
      triggers: defaultTriggersConfig(),
      commandRunner,
      codexRunner,
      worktree: makeMockWorktree(),
      notifier,
    });

    try {
      // Step 0 -> Tap #1: POST /api/spec/start creates Grill Round 1 card
      const startRes = await invokeInProcess(
        runtime.httpServer.server,
        'POST',
        '/api/spec/start',
        { title: '风控灰度开关', service_id: 'checkout-web', description: '支持灰度放量' },
      );
      assert.equal(startRes.status, 200);
      const started = startRes.json() as { ok: boolean; card: Card };
      assert.equal(started.ok, true);
      const threadKey = started.card.thread_key;
      assert.match(started.card.lines[0] ?? '', /Grill 第 1 轮/);
      assert.equal(started.card.state, 'open');

      // Tap #1: Click "全部接受推荐" via ActionExecutor -> upgrades SAME card to Tap #2 Spec card (open!)
      const tap1 = await runtime.executor.execute({
        thread_key: threadKey,
        choice: 'accept_all',
        via: 'web',
      });
      assert.equal(tap1.ok, true);
      const specCard = runtime.cards.get(threadKey)!;
      assert.equal(specCard.state, 'open');
      assert.match(specCard.lines[0] ?? '', /Spec/);
      assert.ok(specCard.buttons.some((b) => b.id === 'approve_spec'));

      // Tap #2: Click "批准 spec" via ActionExecutor -> runs TDD + Review -> upgrades SAME card to Tap #3 Ready PR card (open!)
      const tap2 = await runtime.executor.execute({
        thread_key: threadKey,
        choice: 'approve_spec',
        via: 'web',
      });
      assert.equal(tap2.ok, true);
      const prCard = runtime.cards.get(threadKey)!;
      assert.equal(prCard.state, 'open');
      assert.equal(prCard.type, 'ready');
      const primaryPrBtn = prCard.buttons.find((b) => b.primary);
      assert.ok(primaryPrBtn !== undefined);

      // Tap #3: Click primary PR button via ActionExecutor -> creates Draft PR & marks card done!
      const tap3 = await runtime.executor.execute({
        thread_key: threadKey,
        choice: primaryPrBtn.id,
        via: 'web',
      });
      assert.equal(tap3.ok, true);
      assert.equal(runtime.cards.get(threadKey)?.state, 'done');
    } finally {
      await runtime.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('incurs 0 Codex calls across a quiet 1-hour tick window (180 ticks at 20s interval)', async () => {
    let clockMs = new Date(2026, 3, 15, 10, 0, 0).getTime();
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-int-quiet-'));
    const { notifier } = makeTrackingNotifier();

    let codexCalls = 0;
    const codexRunner: CodexRunnerPort = {
      async exec<T>(): Promise<CodexExecResult<T>> {
        codexCalls += 1;
        return { ok: true, threadId: null, rawText: '', output: null };
      },
      async resume<T>(): Promise<CodexExecResult<T>> {
        codexCalls += 1;
        return { ok: true, threadId: null, rawText: '', output: null };
      },
    };

    const commandRunner: CommandRunner = {
      async run(): Promise<CommandResult> {
        return { code: 0, stdout: JSON.stringify({ items: [] }), stderr: '' };
      },
    };

    const runtime = createSpyRuntime({
      stateDir,
      dbPath: ':memory:',
      repos: defaultReposConfig(),
      triggers: defaultTriggersConfig(),
      commandRunner,
      codexRunner,
      notifier,
      now: () => clockMs,
    });

    try {
      // Simulate 1 full quiet hour: 180 ticks * 20 seconds = 3600s
      for (let i = 0; i < 180; i += 1) {
        await runtime.tick();
        clockMs += 20_000;
      }
      assert.equal(codexCalls, 0);
      assert.equal(runtime.db.countCodexRunsToday(clockMs), 0);
    } finally {
      await runtime.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
