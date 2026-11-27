import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
    async diffStatSince() {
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
    async changedFilesSince() {
      return stage === 'red' ? ['test/feature.test.ts'] : ['test/feature.test.ts', 'src/feature.ts'];
    },
    async fileSha() {
      stage = 'green';
      return 'sha256_red_test_locked';
    },
    async headSha() {
      return 'cafebabe5678';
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
                  chat_mode: 'p2p',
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
      const pollRes = await runtime.feishuSensor.poll();
      assert.equal(pollRes.messagesProcessed, 1);
      // P1-04: await decoupled async lane execution
      await runtime.flushPending();

      const card = runtime.cards.get('feishu:oc_dm_alice');
      assert.ok(card !== null, 'Expected S1 card to be created');
      assert.equal(card.type, 'ready');
      assert.equal(card.state, 'open');

      runtime.cards.attachFeishuMessage(card.thread_key, 'om_feishu_card_s1');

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

      await runtime.flushPending();

      const replyCalls = larkCalls.filter((c) => c.cmd === 'lark-cli' && c.args.includes('+messages-reply'));
      assert.equal(replyCalls.length, 1);
      const idemIdx = replyCalls[0]!.args.indexOf('--idempotency-key');
      assert.equal(replyCalls[0]!.args[idemIdx + 1]?.length, 36);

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

  it('enforces single-device Interrupt delivery including P1-19 stale heartbeat & can_notify=false remote routing', async () => {
    let nowTs = new Date(2026, 3, 15, 14, 30, 0).getTime();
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
      // Case A: Fresh Mac heartbeat + can_notify=true -> SSE only, 0 Feishu cards
      runtime.db.setUserState(
        {
          idle: 8,
          front_app: 'Safari',
          mic_busy: false,
          locked: false,
          focus: '',
          in_meeting: false,
          can_notify: true,
        },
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

      // Case B: Heartbeat goes stale (> 20s) -> routes to remote Feishu bot card!
      nowTs += 30_000;
      await runtime.cards.upsert({
        thread_key: 'soc:p0_stale_hb',
        type: 'choose',
        channel: 'interrupt',
        lines: ['【SOC·P0】Mac 心跳过期转飞书卡', '证据：误杀率飙升', '因为：P0'],
        buttons: [{ id: 'revert', label: '回滚', primary: true }],
      });
      await runtime.flushPending();
      assert.equal(interruptCardsSent.length, 1);
      assert.equal(runtime.cards.get('soc:p0_stale_hb')?.feishu_msg_id, 'om_bot_int_1');

      // In-place upgrade patches existing card rather than sending another
      await runtime.cards.upsert({
        thread_key: 'soc:p0_stale_hb',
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

  it('triggers Watch nudge ONLY for 🎯 mentioned whispers and handles P1-14 /api/ear/status ended:true idempotently', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-int-whisper-'));
    const { notifier, watchNudges } = makeTrackingNotifier();

    let digestCodexCalls = 0;
    const codexRunner: CodexRunnerPort = {
      async exec<T>(): Promise<CodexExecResult<T>> {
        digestCodexCalls += 1;
        return {
          ok: true,
          threadId: 'th_mtg_digest',
          rawText: '{}',
          output: {
            title: '风控架构评审',
            summary: '确定 QPS 5k 基线与回滚方案',
            decisions: ['基线按 5k QPS'],
            action_items: [],
            open_questions: [],
            group_message_draft: '纪要草稿',
          } as T,
        };
      },
      async resume<T>(): Promise<CodexExecResult<T>> {
        return { ok: true, threadId: null, rawText: '', output: null };
      },
    };

    const runtime = createSpyRuntime({
      stateDir,
      dbPath: ':memory:',
      repos: defaultReposConfig(),
      triggers: defaultTriggersConfig(),
      codexRunner,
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

      // P1-14: /api/ear/status with ended: true generates post-meeting digest ONCE idempotently
      const end1 = await invokeInProcess(runtime.httpServer.server, 'POST', '/api/ear/status', {
        meeting_id: 'mtg_42',
        ok: true,
        ended: true,
      });
      const end2 = await invokeInProcess(runtime.httpServer.server, 'POST', '/api/ear/status', {
        meeting_id: 'mtg_42',
        ok: true,
        ended: true,
      });
      assert.equal(end1.status, 200);
      assert.equal(end2.status, 200);
      await runtime.flushPending();

      assert.equal(digestCodexCalls, 1);
      assert.ok(runtime.db.getMeeting('mtg_42')?.ended_at !== null);
      assert.ok(runtime.cards.get('meeting:mtg_42') !== null);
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
        const joined = `${cmd} ${args.join(' ')}`;
        if (joined.includes('fake-test-focused')) {
          focusedCalls += 1;
          return focusedCalls === 1
            ? { code: 1, stdout: 'FAIL test/feature.test.ts', stderr: 'AssertionError: expected gray flag to work' }
            : { code: 0, stdout: 'PASS', stderr: '' };
        }
        if (joined.includes('fake-test-all')) {
          return { code: 0, stdout: 'ALL PASS', stderr: '' };
        }
        if (joined.includes('fake-lint')) {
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

      // Tap #1: accept_all with exact payload_sha
      const tap1 = await runtime.executor.execute({
        thread_key: threadKey,
        choice: 'accept_all',
        payload_sha: started.card.payload_sha,
        via: 'web',
      });
      assert.equal(tap1.ok, true);
      const specCard = runtime.cards.get(threadKey)!;
      assert.equal(specCard.state, 'open');
      assert.match(specCard.lines[0] ?? '', /Spec/);

      // Tap #2: approve_spec with exact payload_sha
      const tap2 = await runtime.executor.execute({
        thread_key: threadKey,
        choice: 'approve_spec',
        payload_sha: specCard.payload_sha,
        via: 'web',
      });
      assert.equal(tap2.ok, true);
      const prCard = runtime.cards.get(threadKey)!;
      assert.equal(prCard.state, 'open');
      assert.equal(prCard.type, 'ready');
      const primaryPrBtn = prCard.buttons.find((b) => b.primary)!;

      // Ensure candidate head_sha is present (works both before and after engine-jobs P0-12 patch)
      if (primaryPrBtn.ops?.[0] && !primaryPrBtn.ops[0].params.head_sha && !prCard.detail.candidate_sha) {
        await runtime.cards.upsert({
          ...prCard,
          detail: { ...prCard.detail, candidate_sha: 'cafebabe5678' },
        });
      }
      const latestPrCard = runtime.cards.get(threadKey)!;

      // Tap #3: create Draft PR with exact payload_sha
      const tap3 = await runtime.executor.execute({
        thread_key: threadKey,
        choice: primaryPrBtn.id,
        payload_sha: latestPrCard.payload_sha,
        via: 'web',
      });
      assert.equal(tap3.ok, true);
      assert.equal(runtime.cards.get(threadKey)?.state, 'done');
    } finally {
      await runtime.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('recovers orphaned SOC claims across restart (P0-06), creates logs dir (P2-05), decouples poll error from clock (P1-04), and incurs 0 Codex calls when quiet', async () => {
    let clockMs = new Date(2026, 3, 15, 10, 0, 0).getTime();
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-int-ops-'));
    const dbPath = join(stateDir, 'spy.db');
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

    let throwOnChatList = false;
    const commandRunner: CommandRunner = {
      async run(_cmd, args): Promise<CommandResult> {
        if (throwOnChatList && args.includes('+chat-list')) {
          throw new Error('simulated_network_down');
        }
        return { code: 0, stdout: JSON.stringify({ items: [] }), stderr: '' };
      },
    };

    // Instance 1: creates stateDir/logs (P2-05) & leaves an orphaned inflight SOC claim in SQLite
    const rt1 = createSpyRuntime({
      stateDir,
      dbPath,
      repos: defaultReposConfig(),
      triggers: defaultTriggersConfig(),
      commandRunner,
      codexRunner,
      notifier,
      now: () => clockMs,
    });

    try {
      assert.equal(existsSync(join(stateDir, 'logs')), true);
      rt1.gate.claimSingleFlight('fp_orphan_1', 'crashed_job_1', 's2_soc', clockMs, {
        chat_id: 'oc_alert',
        message_id: 'm1',
        rule_id: 'RC_UNMATCHED',
        service: 'unknown-svc',
        error: 'boom',
        recovered: false,
        is_p0: false,
        rate_per_min: null,
        raw_text: 'boom',
        received_at: clockMs,
      });
    } finally {
      await rt1.stop();
    }

    // Instance 2: reopens SAME SQLite DB -> recovers orphan on startup!
    const rt2 = createSpyRuntime({
      stateDir,
      dbPath,
      repos: defaultReposConfig(),
      triggers: defaultTriggersConfig(),
      commandRunner,
      codexRunner,
      notifier,
      now: () => clockMs,
    });

    try {
      assert.ok(rt2.recoveredOrphanFps.includes('fp_orphan_1'));
      // Clear fp_orphan_1 before quiet test so it doesn't trigger unmatched-repo card
      rt2.gate.cancelFingerprint('fp_orphan_1', clockMs);

      // P1-04: Even if Feishu poll throws, ClockSensor.tick() STILL runs cleanly!
      throwOnChatList = true;
      const errTick = await rt2.tick();
      assert.ok(errTick.clock !== null);
      throwOnChatList = false;

      // Quiet 1-hour tick window: 180 ticks * 20s -> 0 Codex calls!
      for (let i = 0; i < 180; i += 1) {
        await rt2.tick();
        clockMs += 20_000;
      }
      assert.equal(codexCalls, 0);
      assert.equal(rt2.db.countCodexRunsToday(clockMs), 0);
    } finally {
      await rt2.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('resumes triggering S2 SOC incident automatically after config.bind_repo (P1-09)', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-int-bind-'));
    const reposPath = join(stateDir, 'repos.yaml');
    const { notifier } = makeTrackingNotifier();

    const repos: ReposConfig = {
      ...defaultReposConfig(),
      defaults: {
        ...defaultReposConfig().defaults,
        worktree_root: join(stateDir, 'worktrees'),
      },
      services: [
        {
          id: 'risk-gateway',
          repo: stateDir,
          match: { soc_rules: ['RC_EXISTING_*'] },
          test_cmd: 'true',
          focused_test_cmd: 'true',
        },
      ],
    };

    let diagnoseCalled = 0;
    const codexRunner: CodexRunnerPort = {
      async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        if ((opts.outputSchemaPath ?? '').endsWith('diagnose.json')) {
          diagnoseCalled += 1;
          return {
            ok: true,
            threadId: 'th_resumed_soc',
            rawText: '{}',
            output: {
              reproducible: false,
              summary: '已定位但需人工核查环境',
              root_cause: '外部依赖超时',
              hypotheses: ['下游限流', '连接池满', '配置变更'],
              evidence: ['日志显示 timeout'],
              seam: 'gateway/client',
              test_plan: 'mock timeout',
              recommended_mitigation: 'none',
              suspect_commit: '',
              minimal_ask: '请核查下游状态',
              ambiguity_kind: 'none',
              ambiguity_question: '',
              design_options: [],
            } as T,
          };
        }
        return { ok: true, threadId: 'th_other', rawText: '{}', output: null };
      },
      async resume<T>(): Promise<CodexExecResult<T>> {
        return { ok: true, threadId: null, rawText: '', output: null };
      },
    };

    const commandRunner: CommandRunner = {
      async run(): Promise<CommandResult> {
        return { code: 0, stdout: '', stderr: '' };
      },
    };

    const runtime = createSpyRuntime({
      stateDir,
      dbPath: ':memory:',
      reposConfigPath: reposPath,
      repos,
      triggers: defaultTriggersConfig(),
      commandRunner,
      codexRunner,
      worktree: makeMockWorktree(),
      notifier,
    });

    try {
      // Run real FixJobRunner.runSocAlert with an unmatched rule -> emits real 🔀 Choose card with resume_after_bind!
      const unmatched = await runtime.fixRunner.runSocAlert(
        {
          chat_id: 'oc_alert',
          message_id: 'm_bind_1',
          rule_id: 'RC_NEW_RULE',
          service: 'unknown.service',
          error: 'TimeoutError',
          recovered: false,
          is_p0: false,
          rate_per_min: 10,
          raw_text: '规则: RC_NEW_RULE',
          received_at: Date.now(),
        },
        { fp: 'fp_bind_resume', mergedHits: 0, channel: 'decide' },
      );
      assert.equal(unmatched.status, 'unmatched_repo');
      const bindCard = runtime.cards.get('soc:fp_bind_resume')!;
      const bindBtn = bindCard.buttons.find((b) => b.ops?.some((o) => o.op === 'config.bind_repo'))!;

      const res = await runtime.executor.execute({
        thread_key: bindCard.thread_key,
        choice: bindBtn.id,
        payload_sha: bindCard.payload_sha,
        via: 'web',
      });
      assert.equal(res.ok, true);
      await runtime.flushPending();

      // Router learned RC_NEW_RULE AND resumed the triggering S2 job (diagnose ran)!
      assert.equal(runtime.router.route({ soc_rule: 'RC_NEW_RULE' })?.service.id, 'risk-gateway');
      assert.equal(diagnoseCalled, 1);
    } finally {
      await runtime.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('Round 2 P0-06 & P0-05: exclusive engine.lock blocks second engine from clearing live claims and crash recovery preserves 2-attempt cap', async () => {
    let nowMs = new Date(2026, 3, 15, 11, 0, 0).getTime();
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-r2-lock-'));
    const dbPath = join(stateDir, 'spy.db');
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

    const rt1 = createSpyRuntime({
      stateDir,
      dbPath,
      repos: defaultReposConfig(),
      triggers: defaultTriggersConfig(),
      commandRunner,
      codexRunner,
      notifier,
      now: () => nowMs,
    });

    try {
      const claim = rt1.gate.claimSingleFlight('fp_live_cap', 'job_live_1', 's2_soc', nowMs, {
        chat_id: 'oc_soc',
        message_id: 'm_cap',
        rule_id: 'RC_CAP_TEST',
        service: 'risk-gateway',
        error: 'timeout',
        recovered: false,
        is_p0: true,
        rate_per_min: 100,
        raw_text: 'timeout',
        received_at: nowMs,
      });
      assert.equal(claim.claimed, true);
      assert.equal(claim.record.episode_gen, 1);

      // Consume BOTH green repair attempts before simulated crash
      assert.equal(rt1.db.consumeFixAttempt('soc:fp_live_cap:g1', 2, nowMs).allowed, true);
      assert.equal(rt1.db.consumeFixAttempt('soc:fp_live_cap:g1', 2, nowMs).allowed, true);
      assert.equal(rt1.db.consumeFixAttempt('soc:fp_live_cap:g1', 2, nowMs).allowed, false);

      // P0-06: Starting a second engine against SAME stateDir MUST throw BEFORE clearing inflight_job!
      assert.throws(
        () =>
          createSpyRuntime({
            stateDir,
            dbPath,
            repos: defaultReposConfig(),
            triggers: defaultTriggersConfig(),
            commandRunner,
            codexRunner,
            notifier,
            now: () => nowMs,
          }),
        /runtime lock already held/i,
      );
      // Live engine's claim MUST remain untouched!
      assert.equal(rt1.db.getFingerprint('fp_live_cap')?.inflight_job, 'job_live_1');
    } finally {
      await rt1.stop();
    }

    // Write a stale lockfile with a dead PID to verify stale lock reclamation
    writeFileSync(
      join(stateDir, 'engine.lock'),
      JSON.stringify({ pid: 999999, token: 'dead', started_at: nowMs - 60_000 }) + '\n',
      'utf8',
    );

    const rt2 = createSpyRuntime({
      stateDir,
      dbPath,
      repos: defaultReposConfig(),
      triggers: defaultTriggersConfig(),
      commandRunner,
      codexRunner,
      notifier,
      now: () => nowMs,
    });

    try {
      assert.ok(rt2.recoveredOrphanFps.includes('fp_live_cap'));
      // Persisted fix_attempts=2 MUST survive orphan recovery!
      assert.equal(rt2.db.getFixAttempts('soc:fp_live_cap:g1'), 2);

      // Next tick claims recovered alert and immediately surfaces 🧾 Report with 0 Codex runs!
      nowMs += 1000;
      await rt2.tick();
      await rt2.flushPending();
      assert.equal(codexCalls, 0);
      const reportCard = rt2.cards.get('soc:fp_live_cap');
      assert.ok(reportCard !== null);
      assert.equal(reportCard.type, 'report');
      assert.match(reportCard.lines[0] ?? '', /上限/);
    } finally {
      await rt2.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('Round 2 P1-14 / R2-05: clock preload -> Mac POST /api/state (in_meeting:true) -> spawnEar -> transcript -> graceful stopEar -> SQLite digest_state & retry', async () => {
    const startMs = new Date(2026, 3, 15, 14, 0, 0).getTime();
    let nowMs = startMs - 5 * 60_000; // 5 minutes before meeting start
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-r2-mtg-'));
    const { notifier } = makeTrackingNotifier();

    const spawnedMeetings: string[] = [];
    let stopSignalReceived: string | null = null;
    let transcriptFlushedBeforeDigest = false;
    let failFirstDigest = true;
    let digestAttempts = 0;

    const codexRunner: CodexRunnerPort = {
      async exec<T>(): Promise<CodexExecResult<T>> {
        digestAttempts += 1;
        if (failFirstDigest) {
          failFirstDigest = false;
          throw new Error('transient_codex_digest_error');
        }
        return {
          ok: true,
          threadId: 'th_mtg_r2',
          rawText: '{}',
          output: {
            title: '风控周会',
            summary: '确认限流阈值与灰度排期',
            decisions: ['灰度窗口定在周四'],
            action_items: [],
            open_questions: [],
            group_message_draft: '周会纪要草稿',
          } as T,
        };
      },
      async resume<T>(): Promise<CodexExecResult<T>> {
        return { ok: true, threadId: null, rawText: '', output: null };
      },
    };

    const commandRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        if (cmd === 'lark-cli' && args.includes('calendar') && args.includes('+agenda')) {
          return {
            code: 0,
            stdout: JSON.stringify({
              items: [
                {
                  event_id: 'cal_r2_1',
                  summary: '风控周会',
                  start_time: String(Math.floor(startMs / 1000)),
                  end_time: String(Math.floor((startMs + 3600_000) / 1000)),
                },
              ],
            }),
            stderr: '',
          };
        }
        return { code: 0, stdout: JSON.stringify({ items: [] }), stderr: '' };
      },
    };

    let releaseExit: (() => void) | null = null;
    const runtime = createSpyRuntime({
      stateDir,
      dbPath: ':memory:',
      repos: defaultReposConfig(),
      triggers: defaultTriggersConfig(),
      commandRunner,
      codexRunner,
      notifier,
      now: () => nowMs,
      spawnEar: (args) => {
        spawnedMeetings.push(args.meetingId);
        const waitForExit = new Promise<void>((resolveExit) => {
          releaseExit = resolveExit;
        });
        return {
          pid: 42424,
          waitForExit,
          kill: (sig) => {
            stopSignalReceived = sig ?? 'SIGTERM';
            // Simulate ear.py draining & flushing buffered transcript before exit!
            setTimeout(() => {
              runtime.db.addTranscript({
                meeting_id: args.meetingId,
                track: 'them',
                text: '灰度窗口定在周四下午两点',
                confidence: 0.96,
                started_at: nowMs,
                ended_at: nowMs + 1000,
              });
              transcriptFlushedBeforeDigest = true;
              releaseExit?.();
            }, 15);
          },
        };
      },
    });

    try {
      // 1. Clock tick T-5m preloads calendar meeting (does NOT start ear yet since in_meeting=false)
      await runtime.clockSensor.tick();
      assert.equal(spawnedMeetings.length, 0);
      assert.ok(runtime.db.getMeeting('cal_r2_1') !== null);

      // 2. Mac reports in_meeting=true via POST /api/state -> MUST start spy-ear idempotently!
      nowMs = startMs + 10_000;
      const stateRes1 = await invokeInProcess(runtime.httpServer.server, 'POST', '/api/state', {
        idle: 2,
        front_app: 'Lark',
        mic_busy: true,
        locked: false,
        in_meeting: true,
        can_notify: true,
      });
      assert.equal(stateRes1.status, 200);
      assert.deepEqual(spawnedMeetings, ['cal_r2_1']);

      // Second heartbeat while still in meeting -> idempotent (does NOT spawn duplicate ear!)
      const stateRes2 = await invokeInProcess(runtime.httpServer.server, 'POST', '/api/state', {
        idle: 3,
        front_app: 'Lark',
        mic_busy: true,
        locked: false,
        in_meeting: true,
        can_notify: true,
      });
      assert.equal(stateRes2.status, 200);
      assert.deepEqual(spawnedMeetings, ['cal_r2_1']);

      // 3. First meeting end triggers SIGTERM drain + digest, which throws -> SQLite digest_state becomes 'failed' (retryable!)
      const failEnd = await invokeInProcess(runtime.httpServer.server, 'POST', '/api/ear/status', {
        meeting_id: 'cal_r2_1',
        ok: true,
        ended: true,
      });
      assert.equal(failEnd.status, 500);
      assert.equal(stopSignalReceived, 'SIGTERM');
      assert.equal(transcriptFlushedBeforeDigest, true);
      assert.equal(runtime.db.getMeeting('cal_r2_1')?.digest_state, 'failed');

      // 4. Retry succeeds -> SQLite digest_state becomes 'completed' and subsequent ends are idempotent!
      const okEnd = await invokeInProcess(runtime.httpServer.server, 'POST', '/api/ear/status', {
        meeting_id: 'cal_r2_1',
        ok: true,
        ended: true,
      });
      assert.equal(okEnd.status, 200);
      assert.equal(runtime.db.getMeeting('cal_r2_1')?.digest_state, 'completed');
      assert.equal(digestAttempts, 2);
      assert.ok(runtime.cards.get('meeting:cal_r2_1') !== null);

      const dupEnd = await invokeInProcess(runtime.httpServer.server, 'POST', '/api/ear/status', {
        meeting_id: 'cal_r2_1',
        ok: true,
        ended: true,
      });
      assert.equal(dupEnd.status, 200);
      assert.equal((dupEnd.json() as { digest_triggered: boolean }).digest_triggered, false);
      assert.equal(digestAttempts, 2);
    } finally {
      await runtime.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('Round 2 P0-12 / P1-09 & P1-04: S5 config.bind_repo resumes S5 with real continuation_status AND durable queued jobs resume after restart', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-r2-s5bind-'));
    const dbPath = join(stateDir, 'spy.db');
    const reposPath = join(stateDir, 'repos.yaml');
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
          match: { keywords: ['checkout'] },
          test_cmd: 'fake-test-all',
          focused_test_cmd: 'fake-test-focused {{file}}',
          lint_cmd: 'fake-lint',
        },
      ],
    };

    let focusedCalls = 0;
    const commandRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        const joined = `${cmd} ${args.join(' ')}`;
        if (joined.includes('fake-test-focused')) {
          focusedCalls += 1;
          return focusedCalls === 1
            ? { code: 1, stdout: 'FAIL test/feature.test.ts', stderr: 'AssertionError: expected x' }
            : { code: 0, stdout: 'PASS 1 passed', stderr: '' };
        }
        if (joined.includes('fake-test-all')) {
          return { code: 0, stdout: 'PASS 5 passed', stderr: '' };
        }
        if (joined.includes('fake-lint')) {
          return { code: 0, stdout: 'OK', stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ items: [] }), stderr: '' };
      },
    };

    const codexRunner: CodexRunnerPort = {
      async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        const schema = opts.outputSchemaPath ?? '';
        if (schema.endsWith('grill-round.json')) {
          return {
            ok: true,
            threadId: 'th_s5_bind',
            rawText: '{}',
            output: {
              done: true,
              summary: '已明确',
              questions: [],
            } as T,
          };
        }
        if (schema.endsWith('spec.json')) {
          return {
            ok: true,
            threadId: 'th_s5_bind',
            rawText: '{}',
            output: {
              title: '跨库开关',
              summary: '新增未知服务标识的开关',
              spec_markdown: '# 跨库开关',
              seams: ['unknown/seam'],
              tickets: [
                {
                  id: 't1',
                  title: '实现跨库开关',
                  description: '增加特性开关',
                  seam: 'unknown/seam',
                  service_id: 'unmapped-svc',
                },
              ],
              needs_team_dispatch: false,
              dispatch_reason: '',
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
              expected_failure_reason: 'missing',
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
              judgments: ['ok'],
            } as T,
          };
        }
        if (schema.endsWith('pr.json')) {
          return {
            ok: true,
            threadId: 'th_s5_pr',
            rawText: '{}',
            output: {
              title: 'feat: bind resumed PR',
              summary: '绑定仓库后自动续跑成功',
              body: 'PR body',
              meego_comment: 'comment',
            } as T,
          };
        }
        return { ok: true, threadId: 'th_s5_reply', rawText: '{}', output: {
          conclusion: '已恢复处理',
          evidence: ['重启恢复队列'],
          draft: '收到，马上处理。',
          kind: 'ready',
          confidence: 0.9,
          follow_up_title: '',
          follow_up_eta: '',
        } as T };
      },
      async resume<T>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
        const schema = opts.outputSchemaPath ?? '';
        if (schema.endsWith('spec.json')) {
          return {
            ok: true,
            threadId: opts.threadId,
            rawText: '{}',
            output: {
              title: '跨库开关',
              summary: '新增未知服务标识的开关',
              spec_markdown: '# 跨库开关',
              seams: ['unknown/seam'],
              tickets: [
                {
                  id: 't1',
                  title: '实现跨库开关',
                  description: '增加特性开关',
                  seam: 'unknown/seam',
                  service_id: 'unmapped-svc',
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
              summary: '完成实现',
              edited_files: ['src/feature.ts'],
              fix_explanation: 'added feature',
              addressed_blockers: [],
            } as T,
          };
        }
        return { ok: true, threadId: opts.threadId, rawText: '{}', output: {} as T };
      },
    };

    const rt1 = createSpyRuntime({
      stateDir,
      dbPath,
      reposConfigPath: reposPath,
      repos,
      triggers: defaultTriggersConfig(),
      commandRunner,
      codexRunner,
      worktree: makeMockWorktree(),
      notifier,
    });

    try {
      const started = await rt1.specRunner.start({ title: '跨库开关', description: 'test bind' });
      const specCard = rt1.cards.get(started.thread_key)!;
      // Approving spec with unknown ticket service_id surfaces choose card (and returns failed continuation outcome!)
      const approveRes = await rt1.executor.execute({
        thread_key: specCard.thread_key,
        choice: 'approve_spec',
        payload_sha: specCard.payload_sha,
        via: 'web',
      });
      assert.equal(approveRes.ok, false);
      assert.equal(approveRes.outcome, 'failed');
      const bindCard = rt1.cards.get(specCard.thread_key)!;
      assert.equal(bindCard.type, 'choose');
      assert.equal(bindCard.state, 'open');

      const bindBtn = bindCard.buttons.find((b) => b.ops?.some((o) => o.op === 'config.bind_repo'))!;
      const bindRes = await rt1.executor.execute({
        thread_key: bindCard.thread_key,
        choice: bindBtn.id,
        payload_sha: bindCard.payload_sha,
        via: 'web',
      });
      assert.equal(bindRes.ok, true);
      const opRec = (bindRes.receipt.ops as Array<Record<string, unknown>>)[0]!;
      assert.ok(opRec.continuation_status === 'queued' || opRec.continuation_status === 'running');
      await rt1.flushPending();

      // S5 resumed and produced the final PR-ready card!
      const prCard = rt1.cards.get(specCard.thread_key)!;
      assert.equal(prCard.type, 'ready');
      assert.equal(prCard.detail.spec_stage, 'pr_ready');

      // P1-04 / P2-03: Persist a durable queued S1 job before shutdown so restart resumes it!
      rt1.db.createJob({
        id: 's1_durable_restart_1',
        scenario: 's1_reply',
        fp: null,
        thread_key: 'feishu:oc_restart_dm',
        service: null,
        worktree: null,
        state: 'queued',
        round: 0,
        codex_thread: null,
        heartbeat_at: Date.now(),
        result: {
          lane: 'reply',
          pending_work: {
            kind: 's1_reply',
            msg: {
              ext_id: 'om_restart_1',
              chat_id: 'oc_restart_dm',
              chat_type: 'p2p',
              message_id: 'om_restart_1',
              sender_id: 'ou_bob',
              sender_name: 'Bob',
              text: '帮我确认一下发布计划',
              is_at_me: false,
              is_vip: false,
              is_boss: true,
              is_starred: false,
              received_at: Date.now(),
            },
            channel: 'decide',
            why: 'restart recovery',
            wouldInterrupt: false,
            calibrationPending: false,
          },
        },
        created_at: Date.now(),
      });
    } finally {
      await rt1.stop();
    }

    // Restart runtime on SAME SQLite DB -> resumes persisted queued S1 job automatically!
    const rt2 = createSpyRuntime({
      stateDir,
      dbPath,
      reposConfigPath: reposPath,
      repos,
      triggers: defaultTriggersConfig(),
      commandRunner,
      codexRunner,
      worktree: makeMockWorktree(),
      notifier,
    });
    try {
      assert.ok(rt2.resumedQueuedJobIds.includes('s1_durable_restart_1'));
      await rt2.flushPending();
      assert.ok(rt2.cards.get('feishu:oc_restart_dm') !== null);
      assert.notEqual(rt2.db.getJob('s1_durable_restart_1')?.state, 'queued');
    } finally {
      await rt2.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
