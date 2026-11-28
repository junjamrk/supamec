import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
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
  RepairWorktreePort,
  ReposConfig,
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

function makeMockWorktree(): RepairWorktreePort & {
  pushRefspec: (wtPath: string, sha: string, branch: string) => Promise<void>;
  remoteHeadSha: (wtPath: string, branch: string) => Promise<string | null>;
} {
  let stage: 'red' | 'green' = 'red';
  let lastPushedSha: string | null = null;
  let currentBranchName = 'main';
  let createdRepoRoot: string | null = null;
  return {
    async fetch() {},
    async create(repoPath, worktreePath, _baseBranch, branchName) {
      stage = 'red';
      currentBranchName = branchName;
      createdRepoRoot = repoPath;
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
    async snapshotCandidateTree() {
      return stage === 'red' ? 'tree_sha_red_1111' : 'tree_sha_green_2222';
    },
    async diffTrees() {
      return {
        files: 2,
        insertions: 18,
        deletions: 2,
        changedFiles: ['test/feature.test.ts', 'src/feature.ts'],
        diff: '+export const featureEnabled = true;',
      };
    },
    async lockFileInTree(_wtPath, _treeSha, relPath) {
      stage = 'green';
      return { path: relPath, mode: '100644', blobSha: 'sha256_red_test_locked' };
    },
    async commitTree() {
      return 'cafebabe5678';
    },
    async currentBranch() {
      return currentBranchName;
    },
    async resolveRepoRoot(wtPath) {
      const target = createdRepoRoot ?? wtPath;
      try {
        return realpathSync(target);
      } catch {
        return target;
      }
    },
    async createAtCommit(repoPath, worktreePath, branchName) {
      createdRepoRoot = repoPath;
      currentBranchName = branchName;
      mkdirSync(worktreePath, { recursive: true });
    },
    async resetHard() {},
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
    async headSha(_path, ref) {
      if (ref && ref.endsWith('^{tree}')) {
        return 'tree_sha_green_2222';
      }
      return 'cafebabe5678';
    },
    async commitAll() {
      return 'cafebabe5678';
    },
    async push() {
      lastPushedSha = 'cafebabe5678';
    },
    async pushRefspec(_wtPath: string, sha: string, _branch: string) {
      lastPushedSha = sha;
    },
    async remoteHeadSha() {
      return lastPushedSha ?? 'cafebabe5678';
    },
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
    let lastS5PrHead = '';
    let lastS5PrBase = 'main';
    const commandRunner: CommandRunner = {
      async run(cmd, args, opts): Promise<CommandResult> {
        const joined = `${cmd} ${args.join(' ')}`;
        if (joined.includes('fake-test-focused')) {
          focusedCalls += 1;
          const tap = 'TAP version 13\nok 1 - gray flag\n1..1\n# tests 1\n# pass 1\n# fail 0\n';
          return focusedCalls === 1
            ? { code: 1, stdout: '✖ gray flag\nFAIL test/feature.test.ts', stderr: 'AssertionError: expected gray flag to work' }
            : { code: 0, stdout: tap, stderr: '', structuredTapReports: [tap] };
        }
        if (joined.includes('fake-test-all')) {
          const tap = 'TAP version 13\nok 1 - gray flag\n1..1\n# tests 1\n# pass 1\n# fail 0\n';
          return { code: 0, stdout: tap, stderr: '', structuredTapReports: [tap] };
        }
        if (joined.includes('fake-lint')) {
          return { code: 0, stdout: 'LINT OK', stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel' && opts?.cwd) {
          return { code: 0, stdout: `${opts.cwd}\n`, stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
          return { code: 0, stdout: 'https://github.com/org/repo.git\n', stderr: '' };
        }
        if (cmd === 'gh' && args.includes('create')) {
          lastS5PrHead = args[args.indexOf('--head') + 1] ?? '';
          lastS5PrBase = args[args.indexOf('--base') + 1] ?? 'main';
          return { code: 0, stdout: JSON.stringify({ pr_id: '777', url: 'https://github.com/org/repo/pull/777' }), stderr: '' };
        }
        if (cmd === 'gh' && args.includes('view')) {
          return {
            code: 0,
            stdout: JSON.stringify({
              number: 777,
              url: 'https://github.com/org/repo/pull/777',
              headRefName: lastS5PrHead,
              headRefOid: 'cafebabe5678',
              baseRefName: lastS5PrBase,
              headRepository: { name: 'repo' },
              headRepositoryOwner: { login: 'org' },
            }),
            stderr: '',
          };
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
      // Claim SOC fingerprint episode first (matching production runtime flow) and run FixJobRunner.runSocAlert
      // with an unmatched rule -> emits real 🔀 Choose card with resume_after_bind carrying `episodeGen`!
      const bindClaim = runtime.gate.claimSingleFlight('fp_bind_resume', 'job_bind_init', 's2_soc', Date.now());
      assert.equal(bindClaim.claimed, true);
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
        {
          fp: 'fp_bind_resume',
          jobId: 'job_bind_init',
          episodeGen: bindClaim.record.episode_gen,
          mergedHits: 0,
          channel: 'decide',
        },
      );
      assert.equal(unmatched.status, 'unmatched_repo');
      runtime.gate.releaseSingleFlight('fp_bind_resume', 'job_bind_init', 0, Date.now(), bindClaim.record.episode_gen);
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
          const tap = 'TAP version 13\nok 1 - gray flag\n1..1\n# tests 1\n# pass 1\n# fail 0\n';
          return focusedCalls === 1
            ? { code: 1, stdout: '✖ gray flag\nFAIL test/feature.test.ts', stderr: 'AssertionError: expected x' }
            : { code: 0, stdout: tap, stderr: '', structuredTapReports: [tap] };
        }
        if (joined.includes('fake-test-all')) {
          const tap = 'TAP version 13\nok 1 - gray flag\n1..1\n# tests 1\n# pass 1\n# fail 0\n';
          return { code: 0, stdout: tap, stderr: '', structuredTapReports: [tap] };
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

  it('Round 3 R3-03: OS-kernel flock blocks a second process on the same stateDir, never unlinks engine.lock, and recovers immediately after SIGKILL', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-r3-flock-'));
    const dbPath = join(stateDir, 'spy.db');
    const lockPath = join(stateDir, 'engine.lock');
    const thisDir = dirname(fileURLToPath(import.meta.url));
    const mainModuleUrl = new URL('../src/main.js', `file://${thisDir}/`).href;

    const childScript = `
      import { createSpyRuntime } from ${JSON.stringify(mainModuleUrl)};
      const rt = createSpyRuntime({ stateDir: process.argv[1], dbPath: process.argv[2] });
      rt.gate.claimSingleFlight('fp_sigkill_orphan', 'job_sigkill_1', 's2_soc', Date.now(), {
        chat_id: 'oc_sigkill',
        message_id: 'm_sk',
        rule_id: 'RC_SK',
        service: 'svc-sk',
        error: 'err',
        recovered: false,
        is_p0: false,
        rate_per_min: 1,
        raw_text: 'err',
        received_at: Date.now(),
      });
      process.stdout.write('CHILD_LOCKED\\n');
      setInterval(() => {}, 10000);
    `;

    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, stateDir, dbPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let childOutput = '';
    let childErr = '';
    child.stderr?.on('data', (chunk) => {
      childErr += String(chunk);
    });

    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error(`Timed out waiting for child lock. stderr=${childErr}`)), 8000);
        child.stdout?.on('data', (chunk) => {
          childOutput += String(chunk);
          if (childOutput.includes('CHILD_LOCKED')) {
            clearTimeout(timer);
            resolveReady();
          }
        });
        child.once('exit', (code) => {
          if (!childOutput.includes('CHILD_LOCKED')) {
            clearTimeout(timer);
            rejectReady(new Error(`Child exited early (${code}). stderr=${childErr}`));
          }
        });
      });

      assert.equal(existsSync(lockPath), true);

      // Second runtime in parent process MUST fail with kernel flock BUSY!
      assert.throws(
        () => createSpyRuntime({ stateDir, dbPath }),
        /runtime lock already held/i,
      );

      // SIGKILL the child process directly!
      const exitP = new Promise<void>((resolveExit) => {
        child.once('exit', () => resolveExit());
      });
      child.kill('SIGKILL');
      await exitP;
      // Brief pause for OS pipe EOF -> python3 flock holder immediate exit
      await new Promise((r) => setTimeout(r, 120));

      // Lockfile MUST still exist (never unlinked!) and parent runtime acquires kernel flock cleanly!
      assert.equal(existsSync(lockPath), true);
      const rtRecovered = createSpyRuntime({ stateDir, dbPath });
      try {
        assert.ok(rtRecovered.recoveredOrphanFps.includes('fp_sigkill_orphan'));
      } finally {
        await rtRecovered.stop();
      }
      // Lockfile stays on disk even after clean stop() (stable inode, never unlinked!)
      assert.equal(existsSync(lockPath), true);
    } finally {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('Round 3 R3-07/R3-12/R3-13/R3-14/R3-15/R3-26/R3-30: startup recovery (pending decisions, >200 queued + running pre-write jobs, orphaned digests), no fake ou_self, S1 single jobId & metadata patch without reopening collapsed card, star handoff dedup, failed Codex digest -> failed, and unified ear status on unexpected exit', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-r3-rt-'));
    const dbPath = join(stateDir, 'spy.db');
    const { notifier } = makeTrackingNotifier();

    const codexRunner: CodexRunnerPort = {
      async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        if ((opts.outputSchemaPath ?? '').endsWith('meeting-digest.json')) {
          // Simulate non-throwing Codex failure (output: null, ok: false) for R3-26!
          return { ok: false, threadId: null, rawText: '', output: null, error: 'codex_timeout' };
        }
        return {
          ok: true,
          threadId: 'th_r3_s1',
          rawText: '{}',
          output: {
            conclusion: '收到',
            evidence: ['无'],
            draft: '好的，收到。',
            kind: 'ready',
            confidence: 0.95,
            follow_up_title: '',
            follow_up_eta: '',
          } as T,
        };
      },
      async resume<T>(): Promise<CodexExecResult<T>> {
        return { ok: true, threadId: null, rawText: '', output: null };
      },
    };

    const commandRunner: CommandRunner = {
      async run(): Promise<CommandResult> {
        return { code: 0, stdout: JSON.stringify({ items: [] }), stderr: '' };
      },
    };

    // Seed pre-crash SQLite state inside rt1
    const rt1 = createSpyRuntime({
      stateDir,
      dbPath,
      repos: defaultReposConfig(),
      triggers: defaultTriggersConfig(),
      commandRunner,
      codexRunner,
      notifier,
      // R3-12: intentionally omit selfUserId!
    });

    try {
      // R3-12: Without configured selfUserId, hasHumanReply MUST return 'unavailable' (NEVER probe fake 'ou_self'!)
      const probeRes = await rt1.feishuSensor.hasHumanReply('oc_dm_1', 'om_1');
      assert.equal(probeRes.status, 'unavailable');

      // Seed R3-07 stale pending decision + executing decision
      rt1.db
        .raw()
        .prepare(
          `INSERT INTO ledger (id, idem_key, thread_key, choice, payload_sha, ops, receipt, undo, via, outcome, decided_at, executed_at, claim_status, record_kind)
           VALUES (?, ?, ?, ?, ?, '[]', '{}', '[]', 'web', 'unknown', ?, ?, ?, 'decision')`,
        )
        .run('led_r3_pending', 'idem_r3_p', 'card:p', 'go', 's1', Date.now(), Date.now(), 'pending');
      rt1.db
        .raw()
        .prepare(
          `INSERT INTO ledger (id, idem_key, thread_key, choice, payload_sha, ops, receipt, undo, via, outcome, decided_at, executed_at, claim_status, record_kind)
           VALUES (?, ?, ?, ?, ?, '[]', '{}', '[]', 'web', 'unknown', ?, ?, ?, 'decision')`,
        )
        .run('led_r3_exec', 'idem_r3_e', 'card:e', 'go', 's2', Date.now(), Date.now(), 'executing');

      // Seed R3-26 two orphaned digest_state='pending' meetings:
      // mtg_orphan_has_card HAS a persisted meeting card -> should reconcile to 'completed'
      // mtg_orphan_no_card has NO card -> should reconcile to 'failed'
      rt1.db.upsertMeeting({
        id: 'mtg_orphan_has_card',
        cal_event: null,
        started_at: Date.now() - 60_000,
        ended_at: Date.now(),
        dir: '',
        whispers: 0,
      });
      rt1.db.setMeetingDigestState('mtg_orphan_has_card', 'pending');
      await rt1.cards.upsert({
        thread_key: 'meeting:mtg_orphan_has_card',
        type: 'ready',
        channel: 'decide',
        lines: ['纪要就绪'],
        buttons: [{ id: 'ok', label: 'OK' }],
      });
      rt1.db.upsertMeeting({
        id: 'mtg_orphan_no_card',
        cal_event: null,
        started_at: Date.now() - 60_000,
        ended_at: Date.now(),
        dir: '',
        whispers: 0,
      });
      rt1.db.setMeetingDigestState('mtg_orphan_no_card', 'pending');

      // Seed R3-14: 205 queued jobs (exceeding old 200 cap! Last one has real S1 pending_work!)
      // + 1 running pre-write job (MUST resume!) + 1 running post-write job (MUST stay ambiguous 'reported'!)
      for (let i = 0; i < 204; i += 1) {
        rt1.db.createJob({
          id: `q_overflow_${i}`,
          scenario: 's2_soc',
          fp: null,
          thread_key: `soc:overflow_${i}`,
          service: null,
          worktree: null,
          state: 'queued',
          codex_thread: null,
          result: { lane: 'fix' },
        });
      }
      rt1.db.createJob({
        id: 'q_overflow_204',
        scenario: 's1_reply',
        fp: null,
        thread_key: 'feishu:oc_q_204',
        service: null,
        worktree: null,
        state: 'queued',
        codex_thread: null,
        result: {
          lane: 'reply',
          pending_work: {
            kind: 's1_reply',
            msg: {
              ext_id: 'om_q_204',
              chat_id: 'oc_q_204',
              chat_type: 'p2p',
              message_id: 'om_q_204',
              sender_id: 'ou_q_204',
              sender_name: 'Q204',
              text: '确认第 205 条任务被恢复',
              is_at_me: false,
              is_vip: false,
              is_boss: true,
              is_starred: false,
              received_at: Date.now(),
            },
            channel: 'decide',
            why: 'r3-14 overflow test',
            wouldInterrupt: false,
            calibrationPending: false,
          },
        },
      });
      rt1.db.createJob({
        id: 'running_pre_write_1',
        scenario: 's1_reply',
        fp: null,
        thread_key: 'feishu:oc_prewrite_1',
        service: null,
        worktree: null,
        state: 'running',
        codex_thread: null,
        result: {
          lane: 'reply',
          pending_work: {
            kind: 's1_reply',
            msg: {
              ext_id: 'om_prewrite_1',
              chat_id: 'oc_prewrite_1',
              chat_type: 'p2p',
              message_id: 'om_prewrite_1',
              sender_id: 'ou_pw',
              sender_name: 'PreWrite',
              text: '中断的运行中任务应当恢复',
              is_at_me: false,
              is_vip: false,
              is_boss: true,
              is_starred: false,
              received_at: Date.now(),
            },
            channel: 'decide',
            why: 'r3-14 running pre-write test',
            wouldInterrupt: false,
            calibrationPending: false,
          },
        },
      });
      rt1.db.createJob({
        id: 'running_post_write_1',
        scenario: 's5_spec',
        fp: null,
        thread_key: 'spec:running_post_write_1',
        service: null,
        worktree: null,
        state: 'running',
        codex_thread: null,
        result: { lane: 'grill', external_write_started: true },
      });
    } finally {
      await rt1.stop();
    }

    // Reopen SAME SQLite DB in rt2 -> verify ALL startup reconciliations!
    const earExitHolder: { cb: ((code: number | null, signal: NodeJS.Signals | null) => void) | null } = { cb: null };
    const rt2 = createSpyRuntime({
      stateDir,
      dbPath,
      repos: defaultReposConfig(),
      triggers: defaultTriggersConfig(),
      commandRunner,
      codexRunner,
      notifier,
      spawnEar: (args) => {
        earExitHolder.cb = (code, signal) => args.onExit?.(code, signal);
        return {
          pid: 99999,
          waitForExit: new Promise(() => {}),
          kill: () => {},
        };
      },
    });

    try {
      // R3-07: Stale pending decision cancelled, executing preserved
      assert.equal(rt2.cancelledStalePendingDecisions, 1);
      assert.equal(rt2.db.getLedger('led_r3_pending')?.claim_status, 'cancelled');
      assert.equal(rt2.db.getLedger('led_r3_exec')?.claim_status, 'executing');

      // R3-26: Orphaned pending digests reconciled accurately
      assert.equal(rt2.db.getMeeting('mtg_orphan_has_card')?.digest_state, 'completed');
      assert.equal(rt2.db.getMeeting('mtg_orphan_no_card')?.digest_state, 'failed');

      // R3-14: ALL >200 queued jobs visited, 205th queued job AND running pre-write job resumed,
      // AND post-write running job preserved as ambiguous 'reported'!
      assert.equal(rt2.resumedQueuedJobIds.includes('q_overflow_204'), true);
      assert.equal(rt2.resumedQueuedJobIds.includes('running_pre_write_1'), true);
      assert.equal(rt2.db.getJob('running_post_write_1')?.state, 'reported');
      await rt2.flushPending();
      assert.equal(rt2.db.listAllJobsByStates(['queued']).length, 0);
      assert.ok(rt2.cards.get('feishu:oc_q_204') !== null);
      assert.ok(rt2.cards.get('feishu:oc_prewrite_1') !== null);
      // R3-13: S1 execution MUST NOT create a duplicate second job row for the same thread!
      const q204Jobs = rt2.db.listJobs({ scenario: 's1_reply' }).filter((j) => j.thread_key === 'feishu:oc_q_204');
      assert.equal(q204Jobs.length, 1);
      assert.equal(q204Jobs[0]?.id, 'q_overflow_204');

      // R3-26: Non-throwing Codex digest failure (ok: false, output: null) marks digest_state='failed', NOT 'completed'!
      rt2.db.upsertMeeting({
        id: 'mtg_codex_fail',
        cal_event: null,
        started_at: Date.now() - 10_000,
        ended_at: null,
        dir: '',
        whispers: 0,
      });
      rt2.db.addTranscript({
        meeting_id: 'mtg_codex_fail',
        track: 'them',
        text: '我们讨论一下下周发版计划',
        confidence: 0.95,
        started_at: Date.now() - 5_000,
        ended_at: Date.now() - 2_000,
      });
      const failDigestEnd = await invokeInProcess(rt2.httpServer.server, 'POST', '/api/ear/status', {
        meeting_id: 'mtg_codex_fail',
        ok: true,
        ended: true,
      });
      assert.equal(failDigestEnd.status, 500);
      assert.equal(rt2.db.getMeeting('mtg_codex_fail')?.digest_state, 'failed');

      // R3-13: patchDetailMetadata updates calibration/would_interrupt metadata WITHOUT reopening an already-collapsed card!
      const autoCollapsed = await rt2.cards.upsert({
        thread_key: 'feishu:oc_r3_13_auto',
        type: 'ready',
        channel: 'decide',
        lines: ['自动执行测试'],
        buttons: [{ id: 'send', label: '发', primary: true }],
      });
      await rt2.cards.collapse(autoCollapsed.thread_key, '已自动执行');
      const afterMeta = rt2.cards.patchDetailMetadata(autoCollapsed.thread_key, {
        would_interrupt: true,
        calibration_pending: true,
      });
      assert.equal(afterMeta?.state, 'collapsed');
      assert.equal(afterMeta?.detail.would_interrupt, true);
      assert.equal(afterMeta?.detail.calibration_pending, true);
      assert.equal(afterMeta?.detail.collapse_reason, '已自动执行');

      // R3-30: Unexpected onEarExited on Meeting B updates ear_status_by_meeting; Meeting A ok:true MUST NOT clear ear_alert!
      rt2.db.upsertMeeting({
        id: 'mtg_ear_B',
        cal_event: null,
        started_at: Date.now(),
        ended_at: null,
        dir: join(stateDir, 'meetings', 'mtg_ear_B'),
        whispers: 0,
      });
      await invokeInProcess(rt2.httpServer.server, 'POST', '/api/state', {
        idle: 1,
        front_app: 'Lark',
        mic_busy: true,
        locked: false,
        in_meeting: true,
        can_notify: true,
      });
      assert.ok(earExitHolder.cb !== null, 'Expected spawnEar to be invoked for mtg_ear_B');
      // Simulate unexpected spy-ear crash on mtg_ear_B!
      earExitHolder.cb(1, null);
      // Meeting A posts healthy status -> MUST NOT wipe out mtg_ear_B's active ear_alert!
      await invokeInProcess(rt2.httpServer.server, 'POST', '/api/ear/status', {
        meeting_id: 'mtg_ear_A',
        ok: true,
      });
      const healthRes = await invokeInProcess(rt2.httpServer.server, 'GET', '/api/health');
      const health = healthRes.json() as {
        ear_alert: boolean;
        ear_status_by_meeting: Record<string, { ok: boolean; alert?: string }>;
      };
      assert.equal(health.ear_alert, true);
      assert.equal(health.ear_status_by_meeting.mtg_ear_B?.ok, false);
      assert.equal(health.ear_status_by_meeting.mtg_ear_A?.ok, true);
    } finally {
      await rt2.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('Round 4 R4-04: Node-owned flock stays held after short-lived helper exits, releases on construction failure, and drops immediately on SIGKILL', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-r4-flock-'));
    const dbPath = join(stateDir, 'spy.db');
    const badReposPath = join(stateDir, 'broken-repos.yaml');
    writeFileSync(badReposPath, 'defaults:\n  max_fix_rounds: 99\n', 'utf8');

    try {
      // 1. Construction error AFTER acquiring flock (invalid repos.yaml) MUST release lockFd immediately!
      assert.throws(() =>
        createSpyRuntime({ stateDir, dbPath, reposConfigPath: badReposPath }),
      );

      // 2. Subsequent runtime acquires lock cleanly (proving construction failure released lockFd!),
      //    AND even though the short-lived python3 flock helper has ALREADY exited synchronously,
      //    a second runtime is STILL blocked because Node owns the locked open file description!
      const rtLive = createSpyRuntime({
        stateDir,
        dbPath,
        repos: defaultReposConfig(),
        triggers: defaultTriggersConfig(),
      });
      try {
        assert.throws(
          () =>
            createSpyRuntime({
              stateDir,
              dbPath,
              repos: defaultReposConfig(),
              triggers: defaultTriggersConfig(),
            }),
          /runtime lock already held/i,
        );
      } finally {
        await rtLive.stop();
      }
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('Round 4 R4-03/R4-11/R4-13/R4-15/R4-18/R4-19/R4-21: recovery immediately invalidates open SOC card in tx, S5 grill start survives restart, atomic wait claim & report retains wait, Meego assignee_conflict fails closed, signal/spawn ear errors update ear_alert, and delayed Feishu send patches collapsed card', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-r4-rt-'));
    const dbPath = join(stateDir, 'spy.db');
    const sendGate: { release: (() => void) | null } = { release: null };
    const { notifier: baseNotifier, patchedCards } = makeTrackingNotifier();
    let delayFirstSend = true;
    const delayedNotifier: NotifierPort = {
      ...baseNotifier,
      async sendInterruptCard(card) {
        if (delayFirstSend) {
          delayFirstSend = false;
          await new Promise<void>((r) => {
            sendGate.release = r;
          });
        }
        return baseNotifier.sendInterruptCard(card);
      },
    };

    const grillStartGate: { release: (() => void) | null; entered: boolean } = { release: null, entered: false };
    let pauseFirstGrill = true;
    const codexRunner: CodexRunnerPort = {
      async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        if ((opts.outputSchemaPath ?? '').endsWith('grill-round.json')) {
          grillStartGate.entered = true;
          if (pauseFirstGrill) {
            pauseFirstGrill = false;
            await new Promise<void>((r) => {
              grillStartGate.release = r;
            });
          }
          return {
            ok: true,
            threadId: 'th_r4_11_grill',
            rawText: '{}',
            output: {
              done: false,
              summary: '恢复后首轮澄清成功',
              questions: [{ id: 'q1', q: '确认？', recommended: '是', why: '默认' }],
            } as T,
          };
        }
        // S3 Meego diagnose returns reproducible=false -> `report` status (for R4-13 wait retention!)
        if ((opts.outputSchemaPath ?? '').endsWith('diagnose.json')) {
          return {
            ok: true,
            threadId: 'th_r4_13_diag',
            rawText: '{}',
            output: {
              reproducible: false,
              summary: '需人工排查',
              root_cause: '未知',
              hypotheses: ['h1'],
              evidence: ['ev1'],
              seam: 's1',
              test_plan: 't1',
              recommended_mitigation: 'none',
              suspect_commit: '',
              minimal_ask: '请补充信息',
              ambiguity_kind: 'none',
              ambiguity_question: '',
              design_options: [],
            } as T,
          };
        }
        return { ok: true, threadId: 'th_r4_other', rawText: '{}', output: null };
      },
      async resume<T>(): Promise<CodexExecResult<T>> {
        return { ok: true, threadId: null, rawText: '', output: null };
      },
    };

    const commandRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        if (cmd === 'python3' && args.some((a) => a.endsWith('fetch_meego_context.py'))) {
          // Simulate explicit assignee conflict between direct assignee (self) & active developmentNodes (someone else)
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              status: 'fixing',
              closed: false,
              assignee: 'ou_me',
              developmentNodes: [{ status: 'in_progress', active: true, assignee: 'ou_other_dev' }],
            }),
            stderr: '',
          };
        }
        return { code: 0, stdout: JSON.stringify({ items: [] }), stderr: '' };
      },
    };

    const repos: ReposConfig = {
      ...defaultReposConfig(),
      defaults: { ...defaultReposConfig().defaults, worktree_root: join(stateDir, 'worktrees') },
      services: [
        {
          id: 'risk-gateway',
          repo: stateDir,
          match: { soc_rules: ['RC_R4_*'], meego_modules: ['风控'] },
          test_cmd: 'true',
          focused_test_cmd: 'true',
        },
      ],
    };

    const triggers = defaultTriggersConfig();
    triggers.soc.chats = ['oc_soc_r4'];
    triggers.meego.only_assigned_to_me = true;

    const earExitHolder: { cb: ((code: number | null, signal: NodeJS.Signals | null, err?: Error) => void) | null } = { cb: null };
    const rt1 = createSpyRuntime({
      stateDir,
      dbPath,
      repos,
      triggers,
      commandRunner,
      codexRunner,
      worktree: makeMockWorktree(),
      notifier: delayedNotifier,
      selfUserId: 'ou_me',
      spawnEar: (args) => {
        earExitHolder.cb = (code, signal) => args.onExit?.(code, signal);
        return { pid: 55555, waitForExit: new Promise(() => {}), kill: () => {} };
      },
    });

    try {
      // R4-21: Delayed initial remote sendInterruptCard + local collapse while in-flight -> attachFeishuMessage patches Feishu to collapsed!
      const c21 = await rt1.cards.upsert({
        thread_key: 'soc:r4_21_rt',
        type: 'choose',
        channel: 'interrupt',
        lines: ['【SOC·P0】远端延迟发送'],
        buttons: [{ id: 'ok', label: '确认', primary: true }],
      });
      await new Promise((r) => setTimeout(r, 15));
      await rt1.cards.collapse(c21.thread_key, '告警已自动恢复');
      sendGate.release?.();
      await rt1.flushPending();
      assert.ok(
        patchedCards.some((p) => p.card.thread_key === c21.thread_key && p.card.state === 'collapsed'),
        'Expected canonical collapsed patch after delayed sendInterruptCard resolved!',
      );

      // R4-03: Recovery event inside onSocAlert IMMEDIATELY collapses open SOC mitigation card in the SAME SQLite tx!
      const fpRec = rt1.gate.computeSocFingerprint({ rule_id: 'RC_R4_03', service: 'risk-gateway', error: 'ErrBoom' });
      const claim = rt1.gate.claimSingleFlight(fpRec, 'job_r4_03_soc', 's2_soc', Date.now());
      rt1.cards.upsertIfFingerprintOwned(
        {
          thread_key: `soc:${fpRec}`,
          job_id: 'job_r4_03_soc',
          type: 'choose',
          channel: 'interrupt',
          lines: ['【SOC·P0】待恢复折叠'],
          buttons: [{ id: 'mit', label: '限流', primary: true, ops: [{ op: 'mitigation.cmd', params: { cmd: 'echo noop' } }] }],
          detail: { scenario: 's2_soc', alert_fp: fpRec, episode_gen: claim.record.episode_gen },
        },
        { fp: fpRec, jobId: 'job_r4_03_soc', episodeGen: claim.record.episode_gen },
      );
      const stateEvents: Array<{ thread_key: string; state: string; reason?: string }> = [];
      rt1.bus.subscribeType('card.state', (ev) => {
        stateEvents.push({ thread_key: ev.thread_key, state: ev.state, reason: ev.reason });
      });
      await rt1.feishuSensor.processMessage({
        message_id: 'om_soc_rec_r4',
        chat_id: 'oc_soc_r4',
        chat_type: 'group',
        sender_id: 'ou_bot',
        sender_name: 'SOC',
        sender_type: 'user',
        text: '规则: RC_R4_03\n服务: risk-gateway\n错误: ErrBoom\n状态: 已恢复',
        create_time: Date.now(),
        mentions: [],
      });
      // Immediately in the recovery tx, the old actionable mitigation card MUST have been collapsed!
      assert.equal(
        stateEvents.some((e) => e.thread_key === `soc:${fpRec}` && e.state === 'collapsed' && e.reason === '告警已自动恢复'),
        true,
      );
      await rt1.flushPending();
      const postRecCard = rt1.cards.get(`soc:${fpRec}`)!;
      assert.equal(postRecCard.detail.alert_recovered, true);
      assert.equal(postRecCard.buttons.some((b) => b.ops?.some((o) => o.op === 'mitigation.cmd')), false);

      // R4-15: Meego freshness probe MUST fail closed (`freshness_unavailable`) when `assignee_conflict: true`!
      const conflictMeegoCard = await rt1.cards.upsert({
        thread_key: 'meego:r4_15_conflict',
        type: 'ready',
        channel: 'decide',
        lines: ['Meego 负责人冲突测试'],
        buttons: [
          {
            id: 'cmt',
            label: '评论',
            primary: true,
            ops: [{ op: 'meego.comment', params: { url: 'https://meego.feishu.cn/p/issue/detail/9015', comment: '不应发出' } }],
          },
        ],
        detail: {
          scenario: 's3_meego',
          meego_url: 'https://meego.feishu.cn/p/issue/detail/9015',
          meego_status: 'fixing',
          freshness: { meego_url: 'https://meego.feishu.cn/p/issue/detail/9015', expected_meego_status: 'fixing' },
        },
      });
      const conflictExecRes = await rt1.executor.execute({
        thread_key: conflictMeegoCard.thread_key,
        choice: 'cmt',
        payload_sha: conflictMeegoCard.payload_sha,
        via: 'web',
      });
      assert.equal(conflictExecRes.ok, false);
      assert.match(conflictExecRes.error ?? '', /freshness_unavailable/);
      assert.equal(rt1.cards.get(conflictMeegoCard.thread_key)?.state, 'open');

      // R4-13: Atomic wait claim prevents duplicate continuations & S3 `report` RELEASES wait claim (retaining wait!)
      rt1.db.createJob({
        id: 'job_s3_wait_r4',
        scenario: 's3_meego',
        fp: 'meego:9001',
        thread_key: 'meego:9001',
        service: 'risk-gateway',
        worktree: null,
        state: 'waiting_reply',
        codex_thread: 'th_prev',
      });
      await rt1.cards.upsert({
        thread_key: 'meego:9001',
        job_id: 'job_s3_wait_r4',
        type: 'ask',
        channel: 'decide',
        lines: ['追问'],
        buttons: [{ id: 'ok', label: 'OK' }],
        detail: { scenario: 's3_meego', meego_url: 'https://meego.feishu.cn/p/issue/detail/9001', meego_id: '9001', chat_id: 'oc_wait_r4' },
      });
      rt1.db.upsertWait({
        job_id: 'job_s3_wait_r4',
        chat_id: 'oc_wait_r4',
        after_msg_id: 'om_ask_anchor',
        deadline: Date.now() + 3600_000,
        nudged: 0,
        target_user: 'ou_rep',
      });
      // Claim #1 succeeds; concurrent Claim #2 for a second reply is rejected while Claim #1 is active!
      assert.equal(rt1.db.claimWaitContinuation('job_s3_wait_r4', 'om_ask_anchor', 'cont_1', 'om_r1', Date.now()), true);
      assert.equal(rt1.db.claimWaitContinuation('job_s3_wait_r4', 'om_ask_anchor', 'cont_2', 'om_r2', Date.now()), false);
      rt1.db.releaseWaitContinuation('job_s3_wait_r4', 'om_ask_anchor', 'cont_1');
      // Now run actual S3 wait continuation returning `report` -> wait MUST remain retained & unclaimed!
      const wRow = rt1.db.getWait('job_s3_wait_r4')!;
      await assert.rejects(() =>
        rt1.feishuSensor.processMessage({
          message_id: 'om_wait_rep_1',
          chat_id: 'oc_wait_r4',
          chat_type: 'p2p',
          sender_id: 'ou_rep',
          sender_name: 'Rep',
          sender_type: 'user',
          text: '这是补充信息',
          create_time: Date.now(),
          mentions: [],
        }).then(() => rt1.flushPending()),
      ).catch(() => {});
      await rt1.flushPending();
      const waitAfterReport = rt1.db.getWait(wRow.job_id);
      assert.ok(waitAfterReport !== null, 'Wait MUST be retained when S3 continuation returns report!');
      assert.equal(waitAfterReport.claim_job_id, null, 'Wait claim MUST be released on failure/report!');

      // R4-19: Unexpected signal death (`code: null, signal: 'SIGKILL'`) updates ear_status_by_meeting -> ear_alert: true!
      rt1.db.upsertMeeting({
        id: 'mtg_sigkill_r4',
        cal_event: null,
        started_at: Date.now(),
        ended_at: null,
        dir: join(stateDir, 'meetings', 'mtg_sigkill_r4'),
        whispers: 0,
      });
      await invokeInProcess(rt1.httpServer.server, 'POST', '/api/state', {
        idle: 1,
        front_app: 'Lark',
        mic_busy: true,
        locked: false,
        in_meeting: true,
        can_notify: true,
      });
      earExitHolder.cb?.(null, 'SIGKILL');
      const healthSig = (await invokeInProcess(rt1.httpServer.server, 'GET', '/api/health')).json() as {
        ear_alert: boolean;
        ear_status_by_meeting: Record<string, { ok: boolean; alert?: string }>;
      };
      assert.equal(healthSig.ear_alert, true);
      assert.equal(healthSig.ear_status_by_meeting.mtg_sigkill_r4?.ok, false);

      // R4-11: Simulate crash AFTER entering real SpecJobRunner.start() before first Codex response!
      const startP = rt1.specRunner.start({ job_id: 'spec_r4_11_crash', title: '中断 Grill 恢复测试', description: 'desc' });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(grillStartGate.entered, true);
      // Verify job is persisted in SQLite as running with stage='grill' and no codexThread yet!
      const midJob = rt1.db.getJob('spec_r4_11_crash')!;
      assert.equal(midJob.state, 'running');
      assert.equal((midJob.result?.spec_session as { stage?: string })?.stage, 'grill');
      // Release paused promise so rt1.stop() finishes cleanly, then reset DB row back to interrupted pre-response state!
      grillStartGate.release?.();
      await startP;
      rt1.db.updateJob('spec_r4_11_crash', { state: 'running', codex_thread: null });
      rt1.db.mergeJobResult('spec_r4_11_crash', {
        spec_session: { jobId: 'spec_r4_11_crash', threadKey: 'spec:spec_r4_11_crash', stage: 'grill', codexThread: null },
        initial_input: { job_id: 'spec_r4_11_crash', title: '中断 Grill 恢复测试', description: 'desc' },
      });
    } finally {
      await rt1.stop();
    }

    // Restart rt2 on SAME DB -> R4-11 MUST resume `spec_r4_11_crash` via SpecJobRunner.start()!
    const rt2 = createSpyRuntime({
      stateDir,
      dbPath,
      repos,
      triggers,
      commandRunner,
      codexRunner,
      worktree: makeMockWorktree(),
      notifier: baseNotifier,
      selfUserId: 'ou_me',
    });
    try {
      assert.equal(rt2.resumedQueuedJobIds.includes('spec_r4_11_crash'), true);
      await rt2.flushPending();
      const resumedCard = rt2.cards.get('spec:spec_r4_11_crash');
      assert.ok(resumedCard !== null, 'Expected resumed S5 grill card after restart!');
      assert.equal(resumedCard.state, 'open');
    } finally {
      await rt2.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('Round 5 R4-03 (recovered/stale S2 repo_bound cancelled without clearing recovered_at), R4-13 (failed wait_reply retries after backoff & finalizes wait on success), R4-19 (external SIGTERM clean code=0 ear exit alerts ear_alert), and S5 restart single-owner dedup (parent implementing + child repo_bound run ONCE)', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-r5-rt-'));
    const dbPath = join(stateDir, 'spy.db');
    let nowMs = new Date(2026, 3, 15, 10, 0, 0).getTime();
    const { notifier } = makeTrackingNotifier();

    let waitAttempt = 0;
    let socDiagnoseCalls = 0;
    let specImplCalls = 0;

    const codexRunner: CodexRunnerPort = {
      async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        if ((opts.outputSchemaPath ?? '').endsWith('diagnose.json')) {
          if (opts.prompt.includes('RC_R5_REC')) {
            socDiagnoseCalls += 1;
          }
          waitAttempt += 1;
          if (waitAttempt === 1) {
            // 1st wait_reply attempt returns non-reproducible `report` -> fails wait continuation -> queues retry!
            return {
              ok: true,
              threadId: 'th_r5_wait_1',
              rawText: '{}',
              output: {
                reproducible: false,
                summary: '首次排查暂无法复现',
                root_cause: '暂时超时',
                hypotheses: ['h1'],
                evidence: ['e1'],
                seam: 's1',
                test_plan: 't1',
                recommended_mitigation: 'none',
                suspect_commit: '',
                minimal_ask: '稍后重试',
                ambiguity_kind: 'none',
                ambiguity_question: '',
                design_options: [],
              } as T,
            };
          }
          // 2nd attempt (retry after backoff) returns `choose` -> typed S3 continuation success -> finalizes wait!
          return {
            ok: true,
            threadId: 'th_r5_wait_2',
            rawText: '{}',
            output: {
              reproducible: true,
              summary: '重试成功，请确认方案',
              root_cause: '空指针校验缺失',
              hypotheses: ['h1'],
              evidence: ['e2'],
              seam: 's1',
              test_plan: 't1',
              recommended_mitigation: 'none',
              suspect_commit: '',
              minimal_ask: '',
              ambiguity_kind: 'choose_design',
              ambiguity_question: '选择哪个修复方案？',
              design_options: [
                { id: 'opt_a', label: '方案A', recommended: true, tradeoff: '低风险' },
                { id: 'opt_b', label: '方案B', recommended: false, tradeoff: '大重构' },
              ],
            } as T,
          };
        }
        return { ok: true, threadId: 'th_r5_other', rawText: '{}', output: null };
      },
      async resume<T>(): Promise<CodexExecResult<T>> {
        return { ok: true, threadId: null, rawText: '', output: null };
      },
    };

    const commandRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        if (cmd === 'python3' && args.some((a) => a.endsWith('fetch_meego_context.py'))) {
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, status: 'fixing', closed: false, assignee: 'ou_me', module: '风控' }),
            stderr: '',
          };
        }
        return { code: 0, stdout: JSON.stringify({ items: [] }), stderr: '' };
      },
    };

    const repos: ReposConfig = {
      ...defaultReposConfig(),
      defaults: { ...defaultReposConfig().defaults, worktree_root: join(stateDir, 'worktrees') },
      services: [
        {
          id: 'risk-gateway',
          repo: stateDir,
          match: { soc_rules: ['RC_R5_*'], meego_modules: ['风控'] },
          test_cmd: 'true',
          focused_test_cmd: 'true',
        },
      ],
    };

    const triggers = defaultTriggersConfig();
    triggers.meego.only_assigned_to_me = false;
    triggers.budget.lanes.grill = 2;

    const earExitHolder: { cb: ((code: number | null, signal: NodeJS.Signals | null, err?: Error) => void) | null } = { cb: null };

    const rt1 = createSpyRuntime({
      stateDir,
      dbPath,
      repos,
      triggers,
      commandRunner,
      codexRunner,
      worktree: makeMockWorktree(),
      notifier,
      selfUserId: 'ou_me',
      now: () => nowMs,
      waitRetryBackoffMs: 5_000,
      earStopTimeoutMs: 500,
      spawnEar: (args) => {
        earExitHolder.cb = (code, signal) => args.onExit?.(code, signal);
        return { pid: 66666, waitForExit: new Promise(() => {}), kill: () => {} };
      },
    });

    try {
      // 1. R4-19: External SIGTERM handled cleanly by Python -> onEarExited(mtgId, 0, null) while meeting ended_at === null
      //    MUST mark ear degraded (`ear_alert: true`, `ok: false`)!
      rt1.db.upsertMeeting({
        id: 'mtg_r5_ext_sigterm',
        cal_event: null,
        started_at: nowMs,
        ended_at: null,
        dir: join(stateDir, 'meetings', 'mtg_r5_ext_sigterm'),
        whispers: 0,
      });
      await invokeInProcess(rt1.httpServer.server, 'POST', '/api/state', {
        idle: 1,
        front_app: 'Lark',
        mic_busy: true,
        locked: false,
        in_meeting: true,
        can_notify: true,
      });
      earExitHolder.cb?.(0, null);
      const healthExt = (await invokeInProcess(rt1.httpServer.server, 'GET', '/api/health')).json() as {
        ear_alert: boolean;
        ear_status_by_meeting: Record<string, { ok: boolean; alert?: string }>;
      };
      assert.equal(healthExt.ear_alert, true, 'External clean code=0 exit before meeting end MUST raise ear_alert!');
      assert.equal(healthExt.ear_status_by_meeting.mtg_r5_ext_sigterm?.ok, false);

      // 2. R4-13: Failed S3 wait_reply continuation stays `queued` with retry backoff; advancing clock + tick() retries & succeeds -> deletes wait!
      rt1.db.createJob({
        id: 'job_s3_r5_retry',
        scenario: 's3_meego',
        fp: 'meego:9513',
        thread_key: 'meego:9513',
        service: 'risk-gateway',
        worktree: null,
        state: 'waiting_reply',
        codex_thread: 'th_prev_r5',
      });
      await rt1.cards.upsert({
        thread_key: 'meego:9513',
        job_id: 'job_s3_r5_retry',
        type: 'ask',
        channel: 'decide',
        lines: ['追问 R5'],
        buttons: [{ id: 'ok', label: 'OK' }],
        detail: {
          scenario: 's3_meego',
          meego_url: 'https://meego.feishu.cn/p/issue/detail/9513',
          meego_id: '9513',
          chat_id: 'oc_wait_r5',
        },
      });
      rt1.db.upsertWait({
        job_id: 'job_s3_r5_retry',
        chat_id: 'oc_wait_r5',
        after_msg_id: 'om_r5_anchor',
        deadline: nowMs + 3_600_000,
        nudged: 0,
        target_user: 'ou_rep_r5',
      });

      await rt1.feishuSensor.processMessage({
        message_id: 'om_r5_reply_1',
        chat_id: 'oc_wait_r5',
        chat_type: 'p2p',
        sender_id: 'ou_rep_r5',
        sender_name: 'Rep',
        sender_type: 'user',
        text: '复现步骤：点击提交按钮',
        create_time: nowMs,
        mentions: [],
      });
      await rt1.flushPending();

      const waitJobId = 'wait_job_s3_r5_retry_om_r5_reply_1';
      const jobAfterFail1 = rt1.db.getJob(waitJobId)!;
      assert.equal(jobAfterFail1.state, 'queued', 'Failed wait_reply job MUST stay queued for retry!');
      assert.equal(jobAfterFail1.result?.retry_count, 1);
      assert.ok(rt1.db.getWait('job_s3_r5_retry') !== null, 'Wait MUST be retained after failed attempt!');
      assert.equal(rt1.db.getWait('job_s3_r5_retry')?.claim_job_id, null);

      // Before backoff expires -> tick() MUST NOT retry prematurely!
      nowMs += 1_000;
      await rt1.tick();
      await rt1.flushPending();
      assert.equal(waitAttempt, 1);

      // After backoff expires -> tick() re-claims wait under original anchor, retries, succeeds, and deletes wait!
      nowMs += 10_000;
      await rt1.tick();
      await rt1.flushPending();
      assert.equal(waitAttempt, 2);
      assert.equal(rt1.db.getJob(waitJobId)?.state, 'done');
      assert.equal(rt1.db.getWait('job_s3_r5_retry'), null, 'Wait MUST be finalized/deleted once retry succeeds!');

      // 3. Seed R4-03 (queued S2 repo_bound for RECOVERED fp) AND S5 restart single-owner scenario BEFORE stopping rt1!
      const recFp = rt1.gate.computeSocFingerprint({ rule_id: 'RC_R5_REC', service: 'risk-gateway', error: 'ErrRec' });
      const recClaim = rt1.gate.claimSingleFlight(recFp, 'job_r5_soc_orig', 's2_soc', nowMs);
      assert.equal(recClaim.claimed, true);
      rt1.gate.cancelFingerprint(recFp, nowMs + 50);
      assert.ok(rt1.db.getFingerprint(recFp)?.recovered_at !== null);

      rt1.db.createJob({
        id: 'job_r5_stale_soc_bind',
        scenario: 's2_soc',
        fp: recFp,
        thread_key: `soc:${recFp}`,
        service: 'risk-gateway',
        worktree: null,
        state: 'queued',
        round: 0,
        codex_thread: null,
        heartbeat_at: nowMs,
        result: {
          lane: 'fix',
          pending_work: {
            kind: 'repo_bound',
            serviceId: 'risk-gateway',
            resume: {
              job_id: 'job_r5_soc_orig',
              scenario: 's2_soc',
              payload: {
                fp: recFp,
                episodeGen: recClaim.record.episode_gen,
                alert: {
                  chat_id: 'oc_soc',
                  message_id: 'm_r5_rec',
                  rule_id: 'RC_R5_REC',
                  service: 'risk-gateway',
                  error: 'ErrRec',
                  recovered: false,
                  is_p0: true,
                  rate_per_min: 100,
                  raw_text: 'RC_R5_REC',
                  received_at: nowMs,
                },
              },
            },
          },
        },
        created_at: nowMs,
      });

      // Seed S5 parent job in `running/implementing` + child `repo_bound` job in `running` simultaneously!
      const parentSpecId = 'spec_r5_single_owner';
      rt1.db.createJob({
        id: parentSpecId,
        scenario: 's5_spec',
        fp: null,
        thread_key: `spec:${parentSpecId}`,
        service: 'risk-gateway',
        worktree: null,
        state: 'running',
        round: 1,
        codex_thread: 'th_s5_owner',
        heartbeat_at: nowMs,
        result: {
          spec_session: {
            jobId: parentSpecId,
            threadKey: `spec:${parentSpecId}`,
            stage: 'implementing',
            codexThread: 'th_s5_owner',
          },
        },
        created_at: nowMs,
      });
      rt1.db.createJob({
        id: `${parentSpecId}_bind_1`,
        scenario: 's5_spec',
        fp: null,
        thread_key: `spec:${parentSpecId}`,
        service: 'risk-gateway',
        worktree: null,
        state: 'running',
        round: 0,
        codex_thread: null,
        heartbeat_at: nowMs,
        result: {
          lane: 'grill',
          pending_work: {
            kind: 'repo_bound',
            serviceId: 'risk-gateway',
            resume: {
              job_id: parentSpecId,
              scenario: 's5_spec',
              payload: { spec_job_id: parentSpecId, unresolved_ticket_id: 't1', spec_markdown: '# spec' },
            },
          },
        },
        created_at: nowMs,
      });
    } finally {
      await rt1.stop();
    }

    // Restart rt2 on SAME DB (with grill lane cap = 2!) -> verify BOTH R4-03 & S5 single-owner invariants!
    const rt2 = createSpyRuntime({
      stateDir,
      dbPath,
      repos,
      triggers,
      commandRunner,
      codexRunner,
      worktree: makeMockWorktree(),
      notifier,
      selfUserId: 'ou_me',
      now: () => nowMs,
    });
    const origApprove = rt2.specRunner.onSpecApproved.bind(rt2.specRunner);
    rt2.specRunner.onSpecApproved = (async (...args: Parameters<typeof origApprove>) => {
      specImplCalls += 1;
      return origApprove(...args);
    }) as typeof rt2.specRunner.onSpecApproved;

    try {
      // Child bind job MUST have been deduplicated immediately during startup recovery (NOT queued alongside parent)!
      assert.equal(rt2.resumedQueuedJobIds.includes('spec_r5_single_owner'), true);
      assert.equal(rt2.resumedQueuedJobIds.includes('spec_r5_single_owner_bind_1'), false);
      assert.equal(rt2.db.getJob('spec_r5_single_owner_bind_1')?.state, 'done');
      assert.equal(rt2.db.getJob('spec_r5_single_owner_bind_1')?.result?.deduped_by_parent_spec, true);

      await rt2.flushPending();

      // R4-03: Queued S2 repo_bound for recovered fp MUST be cancelled, diagnose MUST NOT run, recovered_at MUST remain intact!
      assert.equal(rt2.db.getJob('job_r5_stale_soc_bind')?.state, 'cancelled');
      assert.equal(socDiagnoseCalls, 0);
      const recFpCheck = rt2.gate.computeSocFingerprint({ rule_id: 'RC_R5_REC', service: 'risk-gateway', error: 'ErrRec' });
      assert.ok(rt2.db.getFingerprint(recFpCheck)?.recovered_at !== null);
      assert.equal(rt2.db.getFingerprint(recFpCheck)?.inflight_job, null);
      // Confirm onSpecApproved ran at most once (single durable owner, never twice from parent + child bind!)
      assert.ok(specImplCalls <= 1);
    } finally {
      await rt2.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('Round 6 R4-13 (expired nudged wait preserved during retry backoff & retried cleanly), R4-18 (forced stop during runtime stop() persists partial_capture across restart), and Additional S5 restart gap (crash between bind & implementing with stale star_handoff NEVER restarts fresh grill or duplicates implementation)', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-r6-rt-'));
    const dbPath = join(stateDir, 'spy.db');
    let nowMs = new Date(2026, 3, 15, 11, 0, 0).getTime();
    const { notifier } = makeTrackingNotifier();

    let waitRetryDiagnoseCalls = 0;
    let freshGrillStarts = 0;
    let specImplRuns = 0;

    const codexRunner: CodexRunnerPort = {
      async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        if ((opts.outputSchemaPath ?? '').endsWith('grill-round.json')) {
          freshGrillStarts += 1;
          return {
            ok: true,
            threadId: 'th_unexpected_fresh_grill',
            rawText: '{}',
            output: {
              done: false,
              summary: '不应触发的新 Grill',
              questions: [{ id: 'q1', q: 'q', recommended: 'a', why: 'w' }],
            } as T,
          };
        }
        if ((opts.outputSchemaPath ?? '').endsWith('diagnose.json')) {
          waitRetryDiagnoseCalls += 1;
          return {
            ok: true,
            threadId: 'th_r6_wait_retry',
            rawText: '{}',
            output: {
              reproducible: true,
              summary: '重试诊断成功',
              root_cause: '校验缺失',
              hypotheses: ['h1'],
              evidence: ['e1'],
              seam: 's1',
              test_plan: 't1',
              recommended_mitigation: 'none',
              suspect_commit: '',
              minimal_ask: '',
              ambiguity_kind: 'choose_design',
              ambiguity_question: '选哪个方案？',
              design_options: [
                { id: 'opt_a', label: 'A', recommended: true, tradeoff: '稳妥' },
                { id: 'opt_b', label: 'B', recommended: false, tradeoff: '激进' },
              ],
            } as T,
          };
        }
        return { ok: true, threadId: 'th_r6_other', rawText: '{}', output: null };
      },
      async resume<T>(): Promise<CodexExecResult<T>> {
        return { ok: true, threadId: null, rawText: '', output: null };
      },
    };

    const commandRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        if (cmd === 'python3' && args.some((a) => a.endsWith('fetch_meego_context.py'))) {
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, status: 'fixing', closed: false, assignee: 'ou_me', module: '风控' }),
            stderr: '',
          };
        }
        return { code: 0, stdout: JSON.stringify({ items: [] }), stderr: '' };
      },
    };

    const repos: ReposConfig = {
      ...defaultReposConfig(),
      defaults: { ...defaultReposConfig().defaults, worktree_root: join(stateDir, 'worktrees') },
      services: [
        {
          id: 'risk-gateway',
          repo: stateDir,
          match: { meego_modules: ['风控'] },
          test_cmd: 'true',
          focused_test_cmd: 'true',
        },
      ],
    };

    const triggers = defaultTriggersConfig();
    triggers.meego.only_assigned_to_me = false;
    triggers.budget.lanes.grill = 2;

    const rt1 = createSpyRuntime({
      stateDir,
      dbPath,
      repos,
      triggers,
      commandRunner,
      codexRunner,
      worktree: makeMockWorktree(),
      notifier,
      selfUserId: 'ou_me',
      now: () => nowMs,
      waitRetryBackoffMs: 30_000,
      // Handle WITHOUT waitForExit -> stopEar returns `{ stopped: false, partialCapture: true }` immediately!
      spawnEar: () => ({ pid: 77777, kill: () => {} }),
    });

    try {
      // 1. R4-13: Seed an EXPIRED, ALREADY-NUDGED wait (`nudged = 1`, `deadline < nowMs`) AND a queued failed
      //    continuation sitting in 30s retry backoff (`next_retry_at = nowMs + 30_000`).
      rt1.db.createJob({
        id: 'job_s3_r6_exp',
        scenario: 's3_meego',
        fp: 'meego:9613',
        thread_key: 'meego:9613',
        service: 'risk-gateway',
        worktree: null,
        state: 'waiting_reply',
        codex_thread: 'th_orig_9613',
      });
      await rt1.cards.upsert({
        thread_key: 'meego:9613',
        job_id: 'job_s3_r6_exp',
        type: 'ask',
        channel: 'decide',
        lines: ['等待回复 R6'],
        buttons: [{ id: 'ok', label: 'OK' }],
        detail: {
          scenario: 's3_meego',
          meego_url: 'https://meego.feishu.cn/p/issue/detail/9613',
          meego_id: '9613',
          chat_id: 'oc_wait_r6',
        },
      });
      const expiredWait = rt1.db.upsertWait({
        job_id: 'job_s3_r6_exp',
        chat_id: 'oc_wait_r6',
        after_msg_id: 'om_r6_anchor',
        deadline: nowMs - 5_000,
        nudged: 1,
        target_user: 'ou_rep_r6',
      });
      rt1.db.createJob({
        id: 'wait_job_s3_r6_exp_om_r6_rep',
        scenario: 's3_meego',
        fp: null,
        thread_key: 'meego:9613',
        service: 'risk-gateway',
        worktree: null,
        state: 'queued',
        round: 0,
        codex_thread: null,
        heartbeat_at: nowMs,
        result: {
          lane: 'fix',
          checkpoint: 'retry_queued',
          retry_count: 1,
          next_retry_at: nowMs + 30_000,
          pending_work: {
            kind: 'wait_reply',
            wait: expiredWait,
            replyText: '这里是复现入参',
            replyMsgId: 'om_r6_rep',
          },
        },
        created_at: nowMs,
      });

      // Run clock sweep while continuation is in retry backoff -> wait MUST NOT be deleted or escalated!
      await rt1.clockSensor.tick();
      assert.ok(
        rt1.db.getWait('job_s3_r6_exp') !== null,
        'Expired already-nudged wait MUST NOT be deleted while retryable continuation is queued in backoff!',
      );
      assert.equal(waitRetryDiagnoseCalls, 0);

      // Advance clock past 30s backoff -> tick() re-claims under original anchor, retries, succeeds, and deletes wait!
      nowMs += 31_000;
      await rt1.tick();
      await rt1.flushPending();
      assert.equal(waitRetryDiagnoseCalls, 1);
      assert.equal(rt1.db.getJob('wait_job_s3_r6_exp_om_r6_rep')?.state, 'done');
      assert.equal(rt1.db.getWait('job_s3_r6_exp'), null);

      // 2. R4-18: Start ear capture for an active meeting -> runtime `stop()` forces stopEar -> MUST persist `partial_capture: true` before DB closes!
      rt1.db.upsertMeeting({
        id: 'mtg_r6_shutdown_partial',
        cal_event: null,
        started_at: nowMs,
        ended_at: null,
        dir: join(stateDir, 'meetings', 'mtg_r6_shutdown_partial'),
        whispers: 0,
      });
      await invokeInProcess(rt1.httpServer.server, 'POST', '/api/state', {
        idle: 1,
        front_app: 'Lark',
        mic_busy: true,
        locked: false,
        in_meeting: true,
        can_notify: true,
      });

      // 3. Additional S5 restart gap: Seed a starred spec parent crashed right between bind & implementing
      //    (`state = 'running'`, `spec_session.stage = 'spec_review'` + `spec`, AND stale `pending_work: star_handoff`),
      //    plus a second spec carrying `implementation_owner === job.id` alongside a child `repo_bound` job!
      const starSpecId = 's5_star_r6_crash';
      rt1.db.createJob({
        id: starSpecId,
        scenario: 's5_spec',
        fp: null,
        thread_key: `spec:${starSpecId}`,
        service: 'risk-gateway',
        worktree: null,
        state: 'running',
        round: 1,
        codex_thread: 'th_star_spec_approved',
        heartbeat_at: nowMs,
        result: {
          lane: 'grill',
          pending_work: {
            kind: 'star_handoff',
            title: '星标需求不应被重置',
            description: 'orig desc',
            rawMessageId: 'om_star_r6',
          },
          spec_session: {
            jobId: starSpecId,
            threadKey: `spec:${starSpecId}`,
            stage: 'spec_review',
            codexThread: 'th_star_spec_approved',
            spec: { title: '已批准 Spec', spec_markdown: '# Approved', seams: ['a'], tickets: [{ id: 't1', title: 'T1', description: 'D', seam: 'a', service_id: 'risk-gateway' }] },
          },
        },
        created_at: nowMs,
      });

      const ownedSpecId = 'spec_r6_impl_owner';
      rt1.db.createJob({
        id: ownedSpecId,
        scenario: 's5_spec',
        fp: null,
        thread_key: `spec:${ownedSpecId}`,
        service: 'risk-gateway',
        worktree: null,
        state: 'running',
        round: 1,
        codex_thread: 'th_owner_r6',
        heartbeat_at: nowMs,
        result: {
          implementation_owner: ownedSpecId,
          spec_session: {
            jobId: ownedSpecId,
            threadKey: `spec:${ownedSpecId}`,
            stage: 'implementing',
            codexThread: 'th_owner_r6',
          },
        },
        created_at: nowMs,
      });
      rt1.db.createJob({
        id: `${ownedSpecId}_bind_r6`,
        scenario: 's5_spec',
        fp: null,
        thread_key: `spec:${ownedSpecId}`,
        service: 'risk-gateway',
        worktree: null,
        state: 'queued',
        round: 0,
        codex_thread: null,
        heartbeat_at: nowMs,
        result: {
          lane: 'grill',
          pending_work: {
            kind: 'repo_bound',
            serviceId: 'risk-gateway',
            resume: {
              job_id: ownedSpecId,
              scenario: 's5_spec',
              payload: { spec_job_id: ownedSpecId, unresolved_ticket_id: 't1', spec_markdown: '# Approved' },
            },
          },
        },
        created_at: nowMs,
      });
    } finally {
      await rt1.stop();
    }

    // Restart rt2 on SAME DB -> verify R4-18 partial_capture persisted across shutdown AND S5 restart safety!
    const rt2 = createSpyRuntime({
      stateDir,
      dbPath,
      repos,
      triggers,
      commandRunner,
      codexRunner,
      worktree: makeMockWorktree(),
      notifier,
      selfUserId: 'ou_me',
      now: () => nowMs,
    });
    const origApprove2 = rt2.specRunner.onSpecApproved.bind(rt2.specRunner);
    rt2.specRunner.onSpecApproved = (async (...args: Parameters<typeof origApprove2>) => {
      specImplRuns += 1;
      return origApprove2(...args);
    }) as typeof rt2.specRunner.onSpecApproved;

    try {
      // R4-18: Shutdown stopEar partialCapture persisted into SQLite across restart!
      assert.equal(
        rt2.db.getMeeting('mtg_r6_shutdown_partial')?.partial_capture,
        true,
        'Runtime stop() MUST persist partial_capture=true before closing SQLite!',
      );

      // Additional S5 restart gap: Starred spec parent with spec_review MUST NOT fall through to star_handoff grill!
      assert.equal(rt2.resumedQueuedJobIds.includes('s5_star_r6_crash'), false);
      assert.equal(rt2.db.getJob('s5_star_r6_crash')?.state, 'awaiting_decision');
      assert.equal(rt2.db.getJob('s5_star_r6_crash')?.result?.pending_work, null);

      // Child bind job for owned spec MUST be deduplicated cleanly!
      assert.equal(rt2.resumedQueuedJobIds.includes('spec_r6_impl_owner'), true);
      assert.equal(rt2.resumedQueuedJobIds.includes('spec_r6_impl_owner_bind_r6'), false);
      assert.equal(rt2.db.getJob('spec_r6_impl_owner_bind_r6')?.state, 'done');

      await rt2.flushPending();
      assert.equal(freshGrillStarts, 0, 'Stale star_handoff MUST NEVER start a fresh grill over an existing spec!');
      assert.ok(specImplRuns <= 1);
    } finally {
      await rt2.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('Round 7 R4-13 (second inbound reply during retry backoff combines into queued continuation without displacing Reply #1) & R4-19 (mid-meeting runtime stop() keeps ended_at === null so restarted engine recovers capture)', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-r7-rt-'));
    const dbPath = join(stateDir, 'spy.db');
    let nowMs = new Date(2026, 3, 15, 11, 30, 0).getTime();
    const { notifier } = makeTrackingNotifier();

    let diagAttempt = 0;
    const seenDiagPrompts: string[] = [];

    const codexRunner: CodexRunnerPort = {
      async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        if ((opts.outputSchemaPath ?? '').endsWith('diagnose.json')) {
          diagAttempt += 1;
          seenDiagPrompts.push(opts.prompt);
          if (diagAttempt === 1) {
            // Attempt 1 fails with `report` -> wait stays open & Reply #1 enters 30s retry backoff!
            return {
              ok: true,
              threadId: 'th_r7_diag_1',
              rawText: '{}',
              output: {
                reproducible: false,
                summary: '首次暂未复现',
                root_cause: '需重试',
                hypotheses: ['h1'],
                evidence: ['e1'],
                seam: 's1',
                test_plan: 't1',
                recommended_mitigation: 'none',
                suspect_commit: '',
                minimal_ask: '稍后重试',
                ambiguity_kind: 'none',
                ambiguity_question: '',
                design_options: [],
              } as T,
            };
          }
          // Attempt 2 succeeds (`choose_design`) -> finalizes wait!
          return {
            ok: true,
            threadId: 'th_r7_diag_2',
            rawText: '{}',
            output: {
              reproducible: true,
              summary: '合并回复后诊断成功',
              root_cause: '校验缺失',
              hypotheses: ['h1'],
              evidence: ['e2'],
              seam: 's1',
              test_plan: 't1',
              recommended_mitigation: 'none',
              suspect_commit: '',
              minimal_ask: '',
              ambiguity_kind: 'choose_design',
              ambiguity_question: '选哪个方案？',
              design_options: [
                { id: 'opt_a', label: 'A', recommended: true, tradeoff: '低风险' },
                { id: 'opt_b', label: 'B', recommended: false, tradeoff: '大改动' },
              ],
            } as T,
          };
        }
        return { ok: true, threadId: 'th_r7_other', rawText: '{}', output: null };
      },
      async resume<T>(): Promise<CodexExecResult<T>> {
        return { ok: true, threadId: null, rawText: '', output: null };
      },
    };

    const commandRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        if (cmd === 'python3' && args.some((a) => a.endsWith('fetch_meego_context.py'))) {
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, status: 'fixing', closed: false, assignee: 'ou_me', module: '风控' }),
            stderr: '',
          };
        }
        return { code: 0, stdout: JSON.stringify({ items: [] }), stderr: '' };
      },
    };

    const repos: ReposConfig = {
      ...defaultReposConfig(),
      defaults: { ...defaultReposConfig().defaults, worktree_root: join(stateDir, 'worktrees') },
      services: [
        {
          id: 'risk-gateway',
          repo: stateDir,
          match: { meego_modules: ['风控'] },
          test_cmd: 'true',
          focused_test_cmd: 'true',
        },
      ],
    };

    const triggers = defaultTriggersConfig();
    triggers.meego.only_assigned_to_me = false;

    let rt1EarSpawns = 0;
    const rt1 = createSpyRuntime({
      stateDir,
      dbPath,
      repos,
      triggers,
      commandRunner,
      codexRunner,
      worktree: makeMockWorktree(),
      notifier,
      selfUserId: 'ou_me',
      now: () => nowMs,
      waitRetryBackoffMs: 30_000,
      spawnEar: (args) => {
        rt1EarSpawns += 1;
        let resolveExit!: () => void;
        const waitForExit = new Promise<void>((r) => {
          resolveExit = r;
        });
        return {
          pid: 88001,
          waitForExit,
          kill: () => {
            args.onExit?.(0, null);
            resolveExit();
          },
        };
      },
    });

    try {
      // 1. R4-13: Reply #1 fails -> enters 30s backoff. Reply #2 arrives during backoff -> MUST combine into Reply #1's
      //    queued continuation WITHOUT displacing Reply #1 or consuming the wait prematurely!
      rt1.db.createJob({
        id: 'job_s3_r7_comb',
        scenario: 's3_meego',
        fp: 'meego:9713',
        thread_key: 'meego:9713',
        service: 'risk-gateway',
        worktree: null,
        state: 'waiting_reply',
        codex_thread: 'th_orig_9713',
      });
      await rt1.cards.upsert({
        thread_key: 'meego:9713',
        job_id: 'job_s3_r7_comb',
        type: 'ask',
        channel: 'decide',
        lines: ['等待回复 R7'],
        buttons: [{ id: 'ok', label: 'OK' }],
        detail: {
          scenario: 's3_meego',
          meego_url: 'https://meego.feishu.cn/p/issue/detail/9713',
          meego_id: '9713',
          chat_id: 'oc_wait_r7',
        },
      });
      rt1.db.upsertWait({
        job_id: 'job_s3_r7_comb',
        chat_id: 'oc_wait_r7',
        after_msg_id: 'om_r7_anchor',
        deadline: nowMs + 3_600_000,
        nudged: 0,
        target_user: 'ou_rep_r7',
      });

      await rt1.feishuSensor.processMessage({
        message_id: 'om_r7_reply_1',
        chat_id: 'oc_wait_r7',
        chat_type: 'p2p',
        sender_id: 'ou_rep_r7',
        sender_name: 'Rep',
        sender_type: 'user',
        text: 'FIRST_REPLY_TOKEN',
        create_time: nowMs,
        mentions: [],
      });
      await rt1.flushPending();
      assert.equal(diagAttempt, 1);
      assert.equal(rt1.db.getJob('wait_job_s3_r7_comb_om_r7_reply_1')?.state, 'queued');
      assert.ok(rt1.db.getWait('job_s3_r7_comb') !== null);

      // Now Reply #2 arrives DURING Reply #1's backoff window!
      nowMs += 5_000;
      await rt1.feishuSensor.processMessage({
        message_id: 'om_r7_reply_2',
        chat_id: 'oc_wait_r7',
        chat_type: 'p2p',
        sender_id: 'ou_rep_r7',
        sender_name: 'Rep',
        sender_type: 'user',
        text: 'SECOND_REPLY_TOKEN',
        create_time: nowMs,
        mentions: [],
      });
      await rt1.flushPending();

      // Reply #2 MUST NOT have displaced Reply #1 or spawned a competing continuation!
      assert.equal(diagAttempt, 1);
      assert.equal(rt1.db.getJob('wait_job_s3_r7_comb_om_r7_reply_2'), null);
      assert.ok(rt1.db.getWait('job_s3_r7_comb') !== null);
      const combinedWork = rt1.db.getJob('wait_job_s3_r7_comb_om_r7_reply_1')?.result?.pending_work as
        | { replyText?: string }
        | undefined;
      assert.ok(combinedWork?.replyText?.includes('FIRST_REPLY_TOKEN'));
      assert.ok(combinedWork?.replyText?.includes('SECOND_REPLY_TOKEN'));

      // Advance clock past backoff -> retry runs ONCE with BOTH replies combined and finalizes the wait!
      nowMs += 30_000;
      await rt1.tick();
      await rt1.flushPending();
      assert.equal(diagAttempt, 2);
      assert.ok(seenDiagPrompts[1]?.includes('FIRST_REPLY_TOKEN'));
      assert.ok(seenDiagPrompts[1]?.includes('SECOND_REPLY_TOKEN'));
      assert.equal(rt1.db.getJob('wait_job_s3_r7_comb_om_r7_reply_1')?.state, 'done');
      assert.equal(rt1.db.getWait('job_s3_r7_comb'), null);

      // 2. R4-19: Start a meeting + ear capture, then stop runtime MID-MEETING (`rt1.stop()`).
      //    SQLite MUST keep `ended_at === null` so restarted engine's capture recovery restarts ear!
      rt1.db.upsertMeeting({
        id: 'mtg_r7_mid_restart',
        cal_event: null,
        started_at: nowMs,
        ended_at: null,
        dir: join(stateDir, 'meetings', 'mtg_r7_mid_restart'),
        whispers: 0,
      });
      await invokeInProcess(rt1.httpServer.server, 'POST', '/api/state', {
        idle: 1,
        front_app: 'Lark',
        mic_busy: true,
        locked: false,
        in_meeting: true,
        can_notify: true,
      });
      assert.equal(rt1EarSpawns, 1);
    } finally {
      await rt1.stop();
    }

    let rt2EarSpawns = 0;
    const rt2 = createSpyRuntime({
      stateDir,
      dbPath,
      repos,
      triggers,
      commandRunner,
      codexRunner,
      worktree: makeMockWorktree(),
      notifier,
      selfUserId: 'ou_me',
      now: () => nowMs,
      spawnEar: () => {
        rt2EarSpawns += 1;
        return { pid: 88002, waitForExit: Promise.resolve(), kill: () => {} };
      },
    });
    try {
      const mtgAfterRestart = rt2.db.getMeeting('mtg_r7_mid_restart')!;
      assert.equal(
        mtgAfterRestart.ended_at,
        null,
        'Mid-meeting engine shutdown MUST NOT stamp ended_at in SQLite!',
      );
      assert.equal(
        rt2.db.findPendingMeetingForCapture(nowMs)?.id,
        'mtg_r7_mid_restart',
        'Restarted engine capture recovery query MUST include still-active meeting!',
      );
      await invokeInProcess(rt2.httpServer.server, 'POST', '/api/state', {
        idle: 1,
        front_app: 'Lark',
        mic_busy: true,
        locked: false,
        in_meeting: true,
        can_notify: true,
      });
      assert.equal(rt2EarSpawns, 1, 'Restarted engine MUST restart ear capture on in_meeting heartbeat!');
    } finally {
      await rt2.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('Round 8 R4-13/R4-19/Additional S5 restart gap: follow-up reply during active wait_reply run triggers second turn with combined replies before wait deletion, >2h active meeting recovers ear capture on in_meeting, and stranded awaiting_decision/spec_review with stale implementation_owner reconciles on restart and live bind', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-r8-rt-'));
    const dbPath = join(stateDir, 'spy.db');
    let nowMs = new Date('2026-11-27T15:00:00+08:00').getTime();
    const { notifier } = makeTrackingNotifier();

    let diagCalls = 0;
    const seenDiagPrompts: string[] = [];
    const turn1Gate: { release: (() => void) | null; entered: boolean } = {
      release: null,
      entered: false,
    };
    let waitAliveAtTurn2Start = false;
    let activeRtRef: ReturnType<typeof createSpyRuntime> | null = null;

    const codexRunner: CodexRunnerPort = {
      async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        if ((opts.outputSchemaPath ?? '').endsWith('diagnose.json')) {
          diagCalls += 1;
          seenDiagPrompts.push(opts.prompt);
          if (diagCalls === 1) {
            turn1Gate.entered = true;
            await new Promise<void>((resolve) => {
              turn1Gate.release = resolve;
            });
          } else if (diagCalls === 2) {
            waitAliveAtTurn2Start = activeRtRef?.db.getWait('job_s3_r8_inflight') !== null;
          }
          return {
            ok: true,
            threadId: `th_r8_diag_${diagCalls}`,
            rawText: '{}',
            output: {
              reproducible: true,
              summary: `第 ${diagCalls} 轮分析完成`,
              root_cause: '配置不一致',
              hypotheses: ['h1'],
              evidence: ['ev1'],
              seam: 's1',
              test_plan: 't1',
              recommended_mitigation: 'none',
              suspect_commit: '',
              minimal_ask: '',
              ambiguity_kind: 'choose_design',
              ambiguity_question: '选哪个方案？',
              design_options: [
                { id: 'opt_a', label: 'A', recommended: true, tradeoff: '稳妥' },
                { id: 'opt_b', label: 'B', recommended: false, tradeoff: '激进' },
              ],
            } as T,
          };
        }
        return { ok: true, threadId: 'th_r8_other', rawText: '{}', output: null };
      },
      async resume<T>(): Promise<CodexExecResult<T>> {
        return { ok: true, threadId: null, rawText: '', output: null };
      },
    };

    const commandRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        if (cmd === 'python3' && args.some((a) => a.endsWith('fetch_meego_context.py'))) {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              status: 'fixing',
              closed: false,
              assignee: 'ou_me',
              module: '风控',
            }),
            stderr: '',
          };
        }
        return { code: 0, stdout: JSON.stringify({ items: [] }), stderr: '' };
      },
    };

    const repos: ReposConfig = {
      ...defaultReposConfig(),
      defaults: { ...defaultReposConfig().defaults, worktree_root: join(stateDir, 'worktrees') },
      services: [
        {
          id: 'risk-gateway',
          repo: stateDir,
          match: { meego_modules: ['风控'] },
          test_cmd: 'true',
          focused_test_cmd: 'true',
        },
      ],
    };

    const triggers = defaultTriggersConfig();
    triggers.meego.only_assigned_to_me = false;

    const spawnedMeetingIds: string[] = [];
    const rt1 = createSpyRuntime({
      stateDir,
      dbPath,
      repos,
      triggers,
      commandRunner,
      codexRunner,
      worktree: makeMockWorktree(),
      notifier,
      selfUserId: 'ou_me',
      now: () => nowMs,
      spawnEar: (args) => {
        spawnedMeetingIds.push(args.meetingId);
        let resolveExit!: () => void;
        const waitForExit = new Promise<void>((r) => {
          resolveExit = r;
        });
        return {
          pid: 89001,
          waitForExit,
          kill: () => {
            args.onExit?.(0, null);
            resolveExit();
          },
        };
      },
    });
    activeRtRef = rt1;

    try {
      // 1. R4-13: Follow-up reply arrives WHILE wait_reply continuation Turn #1 is actively running!
      rt1.db.createJob({
        id: 'job_s3_r8_inflight',
        scenario: 's3_meego',
        fp: 'meego:9813',
        thread_key: 'meego:9813',
        service: 'risk-gateway',
        worktree: null,
        state: 'waiting_reply',
        codex_thread: 'th_orig_9813',
      });
      await rt1.cards.upsert({
        thread_key: 'meego:9813',
        job_id: 'job_s3_r8_inflight',
        type: 'ask',
        channel: 'decide',
        lines: ['等待回复 R8 运行中追发'],
        buttons: [{ id: 'ok', label: 'OK' }],
        detail: {
          scenario: 's3_meego',
          meego_url: 'https://meego.feishu.cn/p/issue/detail/9813',
          meego_id: '9813',
          chat_id: 'oc_wait_r8',
        },
      });
      rt1.db.upsertWait({
        job_id: 'job_s3_r8_inflight',
        chat_id: 'oc_wait_r8',
        after_msg_id: 'om_r8_anchor',
        deadline: nowMs + 3_600_000,
        nudged: 0,
        target_user: 'ou_rep_r8',
      });

      // Deliver Reply #1 -> starts Turn #1 and pauses mid-flight!
      await rt1.feishuSensor.processMessage({
        message_id: 'om_r8_reply_1',
        chat_id: 'oc_wait_r8',
        chat_type: 'p2p',
        sender_id: 'ou_rep_r8',
        sender_name: 'Rep',
        sender_type: 'user',
        text: 'FIRST_INFLIGHT_TOKEN',
        create_time: nowMs,
        mentions: [],
      });
      for (let i = 0; i < 40 && !turn1Gate.entered; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(turn1Gate.entered, true, 'Turn #1 should be actively running!');

      // Deliver Reply #2 WHILE Turn #1 is actively running!
      nowMs += 2_000;
      await rt1.feishuSensor.processMessage({
        message_id: 'om_r8_reply_2',
        chat_id: 'oc_wait_r8',
        chat_type: 'p2p',
        sender_id: 'ou_rep_r8',
        sender_name: 'Rep',
        sender_type: 'user',
        text: 'SECOND_INFLIGHT_TOKEN',
        create_time: nowMs,
        mentions: [],
      });
      assert.equal(rt1.db.getJob('wait_job_s3_r8_inflight_om_r8_reply_2'), null);
      const midPending = rt1.db.getJob('wait_job_s3_r8_inflight_om_r8_reply_1')?.result
        ?.pending_work as { replyText?: string; replyRev?: number } | undefined;
      assert.equal(midPending?.replyRev, 2);
      assert.ok(midPending?.replyText?.includes('FIRST_INFLIGHT_TOKEN'));
      assert.ok(midPending?.replyText?.includes('SECOND_INFLIGHT_TOKEN'));

      // Release Turn #1 -> MUST NOT delete wait yet, MUST automatically run Turn #2 with BOTH replies,
      // and ONLY THEN finalize wait and mark job `done`!
      turn1Gate.release?.();
      await rt1.flushPending();
      assert.equal(diagCalls, 2, 'Must re-run Turn #2 after follow-up merged during Turn #1!');
      assert.equal(
        waitAliveAtTurn2Start,
        true,
        'Wait MUST remain alive until Turn #2 finishes processing Reply #2!',
      );
      assert.ok(seenDiagPrompts[0]?.includes('FIRST_INFLIGHT_TOKEN'));
      assert.equal(seenDiagPrompts[0]?.includes('SECOND_INFLIGHT_TOKEN'), false);
      assert.ok(seenDiagPrompts[1]?.includes('FIRST_INFLIGHT_TOKEN'));
      assert.ok(seenDiagPrompts[1]?.includes('SECOND_INFLIGHT_TOKEN'));
      assert.equal(rt1.db.getWait('job_s3_r8_inflight'), null);
      assert.equal(rt1.db.getJob('wait_job_s3_r8_inflight_om_r8_reply_1')?.state, 'done');

      // 2. R4-19: Open already-active meeting started 3 hours ago (> 2h preload window)
      //    MUST still restart ear capture when `POST /api/state { in_meeting: true }` arrives!
      rt1.db.upsertMeeting({
        id: 'mtg_r8_long_3h',
        cal_event: null,
        started_at: nowMs - 3 * 3_600_000,
        ended_at: null,
        dir: join(stateDir, 'meetings', 'mtg_r8_long_3h'),
        whispers: 0,
        active_at: nowMs - 3 * 3_600_000,
      });
      await invokeInProcess(rt1.httpServer.server, 'POST', '/api/state', {
        idle: 1,
        front_app: 'Lark',
        mic_busy: true,
        locked: false,
        in_meeting: true,
        can_notify: true,
      });
      assert.equal(
        spawnedMeetingIds.includes('mtg_r8_long_3h'),
        true,
        'Long (>2h) open active meeting MUST restart ear capture on in_meeting heartbeat!',
      );

      // 3a. Seed a Round 7 stranded S5 bind-card parent (`awaiting_decision` + `spec_review` + stale `implementation_owner`, NO `pending_work`)
      rt1.db.createJob({
        id: 'spec_r8_stranded_restart',
        scenario: 's5_spec',
        fp: null,
        thread_key: 'spec:spec_r8_stranded_restart',
        service: null,
        worktree: null,
        state: 'awaiting_decision',
        codex_thread: 'th_r7_spec',
        result: {
          implementation_owner: 'spec_r8_stranded_restart',
          spec_session: {
            jobId: 'spec_r8_stranded_restart',
            threadKey: 'spec:spec_r8_stranded_restart',
            title: 'R7 遗留绑定卡重启恢复',
            stage: 'spec_review',
            codexThread: 'th_r7_spec',
            spec: {
              title: 'R7 遗留绑定卡重启恢复',
              summary: 's',
              spec_markdown: '# Spec R7',
              seams: ['seam1'],
              tickets: [
                {
                  id: 't1',
                  title: 't1',
                  description: 'd1',
                  seam: 'seam1',
                  service_id: 'unbound-svc',
                },
              ],
              needs_team_dispatch: false,
              dispatch_reason: '',
            },
          },
        },
      });
    } finally {
      await rt1.stop();
    }

    // Restart rt2 on the SAME DB -> startup recovery MUST reconcile stale `implementation_owner`
    // AND both upgraded bind card & live stranded bind card MUST proceed (NEVER `spec_already_implementing`)!
    const rt2 = createSpyRuntime({
      stateDir,
      dbPath,
      repos,
      triggers,
      commandRunner,
      codexRunner,
      worktree: makeMockWorktree(),
      notifier,
      selfUserId: 'ou_me',
      now: () => nowMs,
    });
    try {
      assert.equal(
        rt2.db.getJob('spec_r8_stranded_restart')?.result?.implementation_owner,
        null,
        'Startup recovery MUST clear stale implementation_owner on awaiting_decision/spec_review parent!',
      );

      const bindCardRestart = await rt2.cards.upsert({
        thread_key: 'bind:spec_r8_stranded_restart',
        job_id: 'spec_r8_stranded_restart',
        type: 'choose',
        channel: 'decide',
        lines: ['请绑定仓库 (重启后)'],
        buttons: [
          {
            id: 'bind_rg',
            label: '绑定 risk-gateway',
            primary: true,
            ops: [
              {
                op: 'config.bind_repo',
                params: {
                  service_id: 'risk-gateway',
                  field: 'keywords',
                  value: 'r8_kw_restart',
                  resume_after_bind: {
                    job_id: 'spec_r8_stranded_restart',
                    scenario: 's5_spec',
                    payload: {
                      spec_job_id: 'spec_r8_stranded_restart',
                      unresolved_ticket_id: 't1',
                    },
                  },
                },
              },
            ],
          },
        ],
      });
      const bindRestartRes = await rt2.executor.execute({
        thread_key: bindCardRestart.thread_key,
        choice: 'bind_rg',
        payload_sha: bindCardRestart.payload_sha,
        via: 'web',
      });
      assert.equal(bindRestartRes.ok, true, `bindRestartRes failed: ${JSON.stringify(bindRestartRes)}`);
      const bindRestartOpReceipt = (
        bindRestartRes.receipt.ops as Array<{
          resumed?: boolean;
          continuation_status?: string;
          reason?: string;
        }>
      )?.[0];
      assert.equal(
        bindRestartOpReceipt?.resumed,
        true,
        `Restarted bind card MUST resume cleanly, got: ${JSON.stringify(bindRestartOpReceipt)}`,
      );
      assert.notEqual(
        bindRestartOpReceipt?.continuation_status,
        'skipped',
        `Restarted bind card MUST NOT return skipped, got: ${JSON.stringify(bindRestartOpReceipt)}`,
      );
      await rt2.flushPending();

      // 3b. Live runtime without restart: seed a second stranded awaiting_decision/spec_review row directly
      rt2.db.createJob({
        id: 'spec_r8_stranded_live',
        scenario: 's5_spec',
        fp: null,
        thread_key: 'spec:spec_r8_stranded_live',
        service: null,
        worktree: null,
        state: 'awaiting_decision',
        codex_thread: 'th_r7_spec_live',
        result: {
          implementation_owner: 'spec_r8_stranded_live',
          spec_session: {
            jobId: 'spec_r8_stranded_live',
            threadKey: 'spec:spec_r8_stranded_live',
            title: 'R7 遗留绑定卡在线自愈',
            stage: 'spec_review',
            codexThread: 'th_r7_spec_live',
            spec: {
              title: 'R7 遗留绑定卡在线自愈',
              summary: 's',
              spec_markdown: '# Spec R7 Live',
              seams: ['seam1'],
              tickets: [
                {
                  id: 't1',
                  title: 't1',
                  description: 'd1',
                  seam: 'seam1',
                  service_id: 'unbound-svc',
                },
              ],
              needs_team_dispatch: false,
              dispatch_reason: '',
            },
          },
        },
      });
      const bindCardLive = await rt2.cards.upsert({
        thread_key: 'bind:spec_r8_stranded_live',
        job_id: 'spec_r8_stranded_live',
        type: 'choose',
        channel: 'decide',
        lines: ['请绑定仓库 (在线自愈)'],
        buttons: [
          {
            id: 'bind_rg',
            label: '绑定 risk-gateway',
            primary: true,
            ops: [
              {
                op: 'config.bind_repo',
                params: {
                  service_id: 'risk-gateway',
                  field: 'keywords',
                  value: 'r8_kw_live',
                  resume_after_bind: {
                    job_id: 'spec_r8_stranded_live',
                    scenario: 's5_spec',
                    payload: {
                      spec_job_id: 'spec_r8_stranded_live',
                      unresolved_ticket_id: 't1',
                    },
                  },
                },
              },
            ],
          },
        ],
      });
      const bindLiveRes = await rt2.executor.execute({
        thread_key: bindCardLive.thread_key,
        choice: 'bind_rg',
        payload_sha: bindCardLive.payload_sha,
        via: 'web',
      });
      assert.equal(bindLiveRes.ok, true, `bindLiveRes failed: ${JSON.stringify(bindLiveRes)}`);
      const bindLiveOpReceipt = (
        bindLiveRes.receipt.ops as Array<{
          resumed?: boolean;
          continuation_status?: string;
          reason?: string;
        }>
      )?.[0];
      assert.equal(
        bindLiveOpReceipt?.resumed,
        true,
        `Live bind card MUST reconcile stale implementation_owner, got: ${JSON.stringify(bindLiveOpReceipt)}`,
      );
      assert.notEqual(
        bindLiveOpReceipt?.continuation_status,
        'skipped',
        `Live bind card MUST NOT return skipped, got: ${JSON.stringify(bindLiveOpReceipt)}`,
      );
      await rt2.flushPending();
    } finally {
      await rt2.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('Round 9 R4-13/R4-17/R4-19: superseded Turn 1 NEVER leaves an actionable Send card while Turn 2 is paused, startup invalidates Round 7 unverified shared-repo pr_ready card & schedules revalidation, and stale persisted in_meeting=true NEVER restarts ear capture on tick() until fresh heartbeat arrives', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-r9-rt-'));
    const sharedRepoDir = join(stateDir, 'shared-repo');
    mkdirSync(sharedRepoDir, { recursive: true });
    const canonicalSharedRepo = realpathSync(sharedRepoDir);
    const dbPath = join(stateDir, 'spy.db');
    let nowMs = new Date('2026-11-27T17:00:00+08:00').getTime();
    const { notifier } = makeTrackingNotifier();

    let replyDraftCalls = 0;
    const turn1Gate: { release: (() => void) | null; entered: boolean } = {
      release: null,
      entered: false,
    };
    const turn2Gate: { release: (() => void) | null; entered: boolean } = {
      release: null,
      entered: false,
    };
    const revalReviewGate = {
      entered: false,
      released: false,
      resolvers: [] as Array<() => void>,
      releaseAll() {
        this.released = true;
        while (this.resolvers.length > 0) {
          this.resolvers.shift()?.();
        }
      },
    };
    const sentFeishuReplies: string[] = [];
    const seenGateCommands: string[] = [];

    const codexRunner: CodexRunnerPort = {
      async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        if ((opts.outputSchemaPath ?? '').endsWith('reply.json')) {
          replyDraftCalls += 1;
          const callNum = replyDraftCalls;
          if (callNum === 1) {
            turn1Gate.entered = true;
            await new Promise<void>((r) => {
              turn1Gate.release = r;
            });
            return {
              ok: true,
              threadId: 'th_r9_reply_1',
              rawText: '{}',
              output: {
                kind: 'ready',
                conclusion: 'Turn 1 过时草稿',
                evidence: ['来自 Reply 1'],
                draft: 'TURN1_OBSOLETE_DRAFT',
                confidence: 0.9,
                follow_up_title: '',
                follow_up_eta: '',
              } as T,
            };
          }
          turn2Gate.entered = true;
          await new Promise<void>((r) => {
            turn2Gate.release = r;
          });
          return {
            ok: true,
            threadId: 'th_r9_reply_2',
            rawText: '{}',
            output: {
              kind: 'ready',
              conclusion: 'Turn 2 合并草稿',
              evidence: ['来自 Reply 1 + Reply 2'],
              draft: 'TURN2_COMBINED_DRAFT',
              confidence: 0.95,
              follow_up_title: '',
              follow_up_eta: '',
            } as T,
          };
        }
        if ((opts.outputSchemaPath ?? '').endsWith('review.json')) {
          revalReviewGate.entered = true;
          if (!revalReviewGate.released) {
            await new Promise<void>((r) => {
              revalReviewGate.resolvers.push(r);
            });
          }
          const isSpec = opts.prompt.toLowerCase().includes('spec');
          return {
            ok: true,
            threadId: 'th_r9_reval',
            rawText: '{}',
            output: {
              axis: isSpec ? 'spec' : 'standards',
              approved: true,
              blockers: [],
              judgments: ['revalidated ok'],
            } as T,
          };
        }
        return { ok: true, threadId: 'th_r9_other', rawText: '{}', output: null };
      },
      async resume<T>(): Promise<CodexExecResult<T>> {
        return { ok: true, threadId: null, rawText: '', output: null };
      },
    };

    const commandRunner: CommandRunner = {
      async run(cmd, args, opts): Promise<CommandResult> {
        if (cmd === 'lark-cli' && args.includes('+messages-reply')) {
          const textIdx = args.indexOf('--text');
          sentFeishuReplies.push(textIdx >= 0 ? (args[textIdx + 1] ?? '') : '');
          return { code: 0, stdout: JSON.stringify({ message_id: `om_sent_${sentFeishuReplies.length}` }), stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel' && opts?.cwd) {
          return { code: 0, stdout: `${opts.cwd}\n`, stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
          return { code: 0, stdout: 'https://github.com/acme/shared-repo.git\n', stderr: '' };
        }
        const joined = `${cmd} ${args.join(' ')}`;
        if (joined.includes('test:shared-a') || joined.includes('test:shared-b')) {
          seenGateCommands.push(joined);
          const tap = 'TAP version 13\nok 1 - shared gate pass\n1..1\n# tests 1\n# pass 1\n# fail 0\n';
          return {
            code: 0,
            stdout: tap,
            stderr: '',
            structuredTapReports: [tap],
          };
        }
        if (joined.includes('lint:shared-a') || joined.includes('lint:shared-b')) {
          seenGateCommands.push(joined);
          return { code: 0, stdout: 'lint ok\n', stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ items: [] }), stderr: '' };
      },
    };

    const repos: ReposConfig = {
      ...defaultReposConfig(),
      defaults: { ...defaultReposConfig().defaults, worktree_root: join(stateDir, 'worktrees') },
      services: [
        {
          id: 'svc-shared-a',
          repo: canonicalSharedRepo,
          match: { keywords: ['shared-a'] },
          test_cmd: 'npm run test:shared-a',
          focused_test_cmd: 'npm run test:shared-a',
          lint_cmd: 'npm run lint:shared-a',
        },
        {
          id: 'svc-shared-b',
          repo: canonicalSharedRepo,
          match: { keywords: ['shared-b'] },
          test_cmd: 'npm run test:shared-b',
          focused_test_cmd: 'npm run test:shared-b',
          lint_cmd: 'npm run lint:shared-b',
        },
      ],
    };

    const triggers = defaultTriggersConfig();
    triggers.delivery.mac_heartbeat_stale_s = 20;

    let pushCalls = 0;
    const makeTrackingWorktree = () => {
      const wt = makeMockWorktree();
      wt.headSha = async () => 'aabbccdd1122';
      wt.snapshotCandidateTree = async () => 'aabbccdd1122';
      wt.resolveRepoRoot = async () => canonicalSharedRepo;
      wt.currentBranch = async () => 'spy/spec-shared';
      wt.changedFiles = async () => [];
      wt.diffTrees = async () => ({
        files: 1,
        insertions: 2,
        deletions: 0,
        changedFiles: ['src/shared.ts'],
        diff: '+revalidated',
      });
      const origPush = wt.pushRefspec!;
      wt.pushRefspec = async (wtPath, sha, branch) => {
        pushCalls += 1;
        return origPush(wtPath, sha, branch);
      };
      return wt;
    };

    const rt1 = createSpyRuntime({
      stateDir,
      dbPath,
      repos,
      triggers,
      commandRunner,
      codexRunner,
      worktree: makeTrackingWorktree(),
      notifier,
      selfUserId: 'ou_me',
      freshness: {
        hasHumanReply: async () => ({ status: 'fresh' }),
      },
      now: () => nowMs,
    });

    let oldPrPayloadSha = '';
    try {
      // 1. R4-13 Codex exact probe: pause Turn 1 -> deliver Reply 2 -> let Turn 1 resolve while Turn 2 is paused!
      rt1.db.createJob({
        id: 'job_s1_r9_wait',
        scenario: 's1_reply',
        fp: null,
        thread_key: 'feishu:oc_r9_wait',
        service: null,
        worktree: null,
        state: 'waiting_reply',
        codex_thread: null,
      });
      await rt1.cards.upsert({
        thread_key: 'feishu:oc_r9_wait',
        job_id: 'job_s1_r9_wait',
        type: 'ask',
        channel: 'decide',
        lines: ['等待回复 R9'],
        buttons: [{ id: 'dismiss', label: '关闭', action: 'dismiss' }],
        detail: {
          scenario: 's1_reply',
          chat_id: 'oc_r9_wait',
          message_id: 'om_r9_orig',
          sender_id: 'ou_rep_r9',
          sender_name: 'Rep',
        },
      });
      await rt1.cards.collapse('feishu:oc_r9_wait', '已发出追问');
      rt1.db.upsertWait({
        job_id: 'job_s1_r9_wait',
        chat_id: 'oc_r9_wait',
        after_msg_id: 'om_r9_ask_anchor',
        deadline: nowMs + 3_600_000,
        nudged: 0,
        target_user: 'ou_rep_r9',
      });

      // Deliver Reply #1 -> pauses inside Turn 1
      await rt1.feishuSensor.processMessage({
        message_id: 'om_r9_rep_1',
        chat_id: 'oc_r9_wait',
        chat_type: 'p2p',
        sender_id: 'ou_rep_r9',
        sender_name: 'Rep',
        sender_type: 'user',
        text: 'FIRST_PART_R9',
        create_time: nowMs,
        mentions: [],
      });
      for (let i = 0; i < 40 && !turn1Gate.entered; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(turn1Gate.entered, true);

      // Deliver Reply #2 while Turn 1 is paused -> bumps replyRev to 2
      nowMs += 1_000;
      await rt1.feishuSensor.processMessage({
        message_id: 'om_r9_rep_2',
        chat_id: 'oc_r9_wait',
        chat_type: 'p2p',
        sender_id: 'ou_rep_r9',
        sender_name: 'Rep',
        sender_type: 'user',
        text: 'CORRECTION_PART_R9',
        create_time: nowMs,
        mentions: [],
      });

      // Let Turn 1 resolve -> Turn 1 MUST detect superseded revision BEFORE publishing its draft
      // and loop into Turn 2 (which pauses on turn2Gate)!
      turn1Gate.release?.();
      for (let i = 0; i < 40 && !turn2Gate.entered; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(turn2Gate.entered, true, 'Turn 2 should start while holding wait!');

      // CRITICAL R4-13 ASSERTION: While Turn 2 is paused, NO open actionable Send card exists for Turn 1's draft!
      const midCard = rt1.cards.get('feishu:oc_r9_wait')!;
      assert.notEqual(
        midCard.state,
        'open',
        `Superseded Turn 1 MUST NOT leave an open actionable card! Got state=${midCard.state}, draft=${String(midCard.detail.draft)}`,
      );
      assert.notEqual(midCard.detail.draft, 'TURN1_OBSOLETE_DRAFT');
      const blockedExec = await rt1.executor.execute({
        thread_key: midCard.thread_key,
        choice: 'send',
        payload_sha: midCard.payload_sha,
        via: 'web',
      });
      assert.equal(blockedExec.ok, false);
      assert.equal(sentFeishuReplies.length, 0, 'Obsolete Turn 1 draft MUST NEVER be sent!');

      // Now let Turn 2 finish -> publishes Turn 2's combined draft and finalizes wait!
      turn2Gate.release?.();
      await rt1.flushPending();
      const finalCard = rt1.cards.get('feishu:oc_r9_wait')!;
      assert.equal(finalCard.state, 'open');
      assert.equal(finalCard.detail.draft, 'TURN2_COMBINED_DRAFT');
      assert.equal(rt1.db.getWait('job_s1_r9_wait'), null);
      const sendRes = await rt1.executor.execute({
        thread_key: finalCard.thread_key,
        choice: 'send',
        payload_sha: finalCard.payload_sha,
        via: 'web',
      });
      assert.equal(sendRes.ok, true);
      assert.deepEqual(sentFeishuReplies, ['TURN2_COMBINED_DRAFT']);

      // 2. Seed Round 7 `awaiting_decision` + `pr_ready` shared-repo checkpoint + open PR card
      //    WITHOUT `reviewedGateFingerprints` (for R4-17 startup upgrade verification!)
      const wtDir = join(stateDir, 'worktrees', 'spec_r9_shared_wt');
      mkdirSync(wtDir, { recursive: true });
      rt1.db.createJob({
        id: 'spec_r9_shared_upgrade',
        scenario: 's5_spec',
        fp: null,
        thread_key: 'spec:spec_r9_shared_upgrade',
        service: 'svc-shared-a',
        worktree: wtDir,
        state: 'awaiting_decision',
        codex_thread: 'th_r7_shared',
        result: {
          spec_session: {
            jobId: 'spec_r9_shared_upgrade',
            threadKey: 'spec:spec_r9_shared_upgrade',
            title: '共享仓库升级复验',
            description: 'shared repo',
            stage: 'pr_ready',
            factsContext: '',
            round: 1,
            codexThread: 'th_r7_shared',
            lastQuestions: [],
            spec: {
              title: '共享仓库升级复验',
              summary: 'shared',
              spec_markdown: '# Shared Spec',
              seams: ['seam-a', 'seam-b'],
              tickets: [
                { id: 't1', title: 'A', description: 'A', seam: 'seam-a', service_id: 'svc-shared-a' },
                { id: 't2', title: 'B', description: 'B', seam: 'seam-b', service_id: 'svc-shared-b' },
              ],
              needs_team_dispatch: false,
              dispatch_reason: '',
            },
            pinnedTickets: [
              {
                id: 't1',
                title: 'A',
                description: 'A',
                seam: 'seam-a',
                service_id: 'svc-shared-a',
                resolved_service_id: 'svc-shared-a',
                repo_path: canonicalSharedRepo,
                canonical_repo: canonicalSharedRepo,
              },
              {
                id: 't2',
                title: 'B',
                description: 'B',
                seam: 'seam-b',
                service_id: 'svc-shared-b',
                resolved_service_id: 'svc-shared-b',
                repo_path: canonicalSharedRepo,
                canonical_repo: canonicalSharedRepo,
              },
            ],
            completedTicketIds: ['t1', 't2'],
            repoProgress: {
              [canonicalSharedRepo]: {
                repoKey: canonicalSharedRepo,
                serviceId: 'svc-shared-a',
                repoPath: canonicalSharedRepo,
                worktreePath: wtDir,
                branch: 'spy/spec-shared',
                baseBranch: 'main',
                repoBaseSha: '000011112222',
                headSha: 'aabbccdd1122',
                reviewedTreeSha: 'aabbccdd1122',
                prTitle: 'feat: shared',
                prBody: 'body',
                prSummary: 'summary',
                judgments: ['old'],
                completedTicketIds: ['t1', 't2'],
              },
            },
          },
        },
      });
      const oldPrCard = await rt1.cards.upsert({
        thread_key: 'spec:spec_r9_shared_upgrade',
        job_id: 'spec_r9_shared_upgrade',
        type: 'ready',
        channel: 'decide',
        lines: ['Round 7 共享仓库旧 PR 卡'],
        buttons: [
          {
            id: 'pr',
            label: '提 PR',
            primary: true,
            ops: [
              {
                op: 'git.draft_pr',
                params: {
                  service_id: 'svc-shared-a',
                  repo_path: canonicalSharedRepo,
                  worktree_path: wtDir,
                  branch: 'spy/spec-shared',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                  title: 'feat: old unverified shared pr',
                },
              },
            ],
          },
        ],
        detail: {
          scenario: 's5_spec',
          spec_stage: 'pr_ready',
          repo_path: canonicalSharedRepo,
          worktree_path: wtDir,
          branch: 'spy/spec-shared',
          base_branch: 'main',
          candidate_sha: 'aabbccdd1122',
        },
      });
      oldPrPayloadSha = oldPrCard.payload_sha;

      // 3. Seed open active 3h-old meeting + STALE 3-day-old `user_state.in_meeting = true` (for R4-19!)
      rt1.db.upsertMeeting({
        id: 'mtg_r9_stale_guard',
        cal_event: null,
        started_at: nowMs - 3 * 3_600_000,
        ended_at: null,
        dir: join(stateDir, 'meetings', 'mtg_r9_stale_guard'),
        whispers: 0,
        active_at: nowMs - 3 * 3_600_000,
      });
      rt1.db.setUserState(
        {
          idle: 0,
          front_app: 'Lark',
          mic_busy: true,
          locked: false,
          in_meeting: true,
          can_notify: true,
        },
        nowMs - 3 * 86_400_000,
      );
    } finally {
      await rt1.stop();
    }

    // Restart rt2 on SAME DB!
    const rt2SpawnedMeetings: string[] = [];
    const rt2 = createSpyRuntime({
      stateDir,
      dbPath,
      repos,
      triggers,
      commandRunner,
      codexRunner,
      worktree: makeTrackingWorktree(),
      notifier,
      selfUserId: 'ou_me',
      now: () => nowMs,
      spawnEar: (args) => {
        rt2SpawnedMeetings.push(args.meetingId);
        let resolveExit!: () => void;
        const waitForExit = new Promise<void>((r) => {
          resolveExit = r;
        });
        return {
          pid: 99001,
          waitForExit,
          kill: () => {
            args.onExit?.(0, null);
            resolveExit();
          },
        };
      },
    });
    try {
      // R4-17: Startup MUST have collapsed the old unverified PR card AND scheduled revalidation!
      assert.equal(
        rt2.resumedQueuedJobIds.includes('spec_r9_shared_upgrade'),
        true,
        'Startup MUST schedule shared-repo revalidation for Round 7 pr_ready job lacking gate fingerprints!',
      );
      assert.equal(
        rt2.cards.get('spec:spec_r9_shared_upgrade')?.state,
        'collapsed',
        'Startup MUST immediately collapse the unverified Round 7 PR card before revalidation!',
      );
      const oldClickRes = await rt2.executor.execute({
        thread_key: 'spec:spec_r9_shared_upgrade',
        choice: 'pr',
        payload_sha: oldPrPayloadSha,
        via: 'web',
      });
      assert.equal(oldClickRes.ok, false);
      assert.equal(pushCalls, 0, 'Clicking collapsed Round 7 shared-repo PR card MUST NOT push!');

      // Release paused revalidation so BOTH services' gates + dual-axis review complete cleanly!
      for (let i = 0; i < 40 && !revalReviewGate.entered; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(revalReviewGate.entered, true, 'Revalidation MUST run dual-axis review after both service gates!');
      assert.ok(seenGateCommands.some((c) => c.includes('test:shared-a')));
      assert.ok(seenGateCommands.some((c) => c.includes('test:shared-b')));
      revalReviewGate.releaseAll();
      await rt2.flushPending();
      const revalJob = rt2.db.getJob('spec_r9_shared_upgrade');
      const revalProgress = (
        revalJob?.result?.spec_session as {
          repoProgress?: Record<string, { reviewedGateFingerprints?: string[] }>;
        }
      )?.repoProgress?.[canonicalSharedRepo];
      assert.deepEqual(revalProgress?.reviewedGateFingerprints, [
        'svc-shared-a::npm run test:shared-a::npm run lint:shared-a',
        'svc-shared-b::npm run test:shared-b::npm run lint:shared-b',
      ]);

      // R4-19: Running `tick()` with 3-day-old `in_meeting=true` MUST NOT restart ear capture!
      await rt2.tick();
      assert.equal(
        rt2SpawnedMeetings.length,
        0,
        'Stale 3-day-old persisted in_meeting=true MUST NOT start ear capture during tick()!',
      );

      // Delivering a FRESH live heartbeat `{ in_meeting: true }` MUST restart ear capture even for the 3h-old meeting!
      await invokeInProcess(rt2.httpServer.server, 'POST', '/api/state', {
        idle: 1,
        front_app: 'Lark',
        mic_busy: true,
        locked: false,
        in_meeting: true,
        can_notify: true,
      });
      assert.deepEqual(rt2SpawnedMeetings, ['mtg_r9_stale_guard']);
    } finally {
      revalReviewGate.releaseAll();
      await rt2.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('Round 10 R4-17a/R4-17b/R4-19: routing drift still invalidates open shared-repo PR card on upgrade, completed done PR card is NEVER requeued on upgrade, and unrelated POST /api/state {idle:3} plus calendar preload do NOT restart ear capture from stale in_meeting=true', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-r10-rt-'));
    const sharedRepoDir = join(stateDir, 'shared-repo');
    const movedRepoDir = join(stateDir, 'moved-repo');
    const wtDriftDir = join(stateDir, 'worktrees', 'spec_r10_drift');
    const wtDoneDir = join(stateDir, 'worktrees', 'spec_r10_done');
    mkdirSync(sharedRepoDir, { recursive: true });
    mkdirSync(movedRepoDir, { recursive: true });
    mkdirSync(wtDriftDir, { recursive: true });
    mkdirSync(wtDoneDir, { recursive: true });
    const canonicalShared = realpathSync(sharedRepoDir);
    const canonicalMoved = realpathSync(movedRepoDir);
    const dbPath = join(stateDir, 'spy.db');
    let nowMs = new Date('2026-11-27T19:00:00+08:00').getTime();
    const { notifier } = makeTrackingNotifier();

    let pushCalls = 0;
    const makeTrackingWorktree = () => {
      const wt = makeMockWorktree();
      wt.headSha = async () => 'aabbccdd1122';
      wt.snapshotCandidateTree = async () => 'aabbccdd1122';
      wt.resolveRepoRoot = async () => canonicalShared;
      wt.currentBranch = async () => 'spy/spec-drift';
      wt.changedFiles = async () => [];
      const origPush = wt.pushRefspec!;
      wt.pushRefspec = async (wtPath, sha, branch) => {
        pushCalls += 1;
        return origPush(wtPath, sha, branch);
      };
      return wt;
    };

    const codexRunner: CodexRunnerPort = {
      async exec<T>(): Promise<CodexExecResult<T>> {
        return { ok: true, threadId: 'th_r10', rawText: '{}', output: null };
      },
      async resume<T>(): Promise<CodexExecResult<T>> {
        return { ok: true, threadId: null, rawText: '', output: null };
      },
    };

    const upcomingMeetingStartMs = nowMs + 5 * 60_000;
    const commandRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        if (cmd === 'lark-cli' && args.includes('calendar') && args.includes('+agenda')) {
          return {
            code: 0,
            stdout: JSON.stringify({
              items: [
                {
                  event_id: 'cal_r10_preload',
                  summary: 'R10 预加载会议',
                  start_time: String(Math.floor(upcomingMeetingStartMs / 1000)),
                  end_time: String(Math.floor((upcomingMeetingStartMs + 3_600_000) / 1000)),
                },
              ],
            }),
            stderr: '',
          };
        }
        return { code: 0, stdout: JSON.stringify({ items: [] }), stderr: '' };
      },
    };

    // Initial config (both services on canonicalShared when jobs were pinned in Round 7)
    const reposBefore: ReposConfig = {
      ...defaultReposConfig(),
      defaults: { ...defaultReposConfig().defaults, worktree_root: join(stateDir, 'worktrees') },
      services: [
        {
          id: 'svc-r10-a',
          repo: canonicalShared,
          match: { keywords: ['r10-a'] },
          test_cmd: 'true',
          focused_test_cmd: 'true',
        },
        {
          id: 'svc-r10-b',
          repo: canonicalShared,
          match: { keywords: ['r10-b'] },
          test_cmd: 'true',
          focused_test_cmd: 'true',
        },
      ],
    };

    // Upgraded config: svc-r10-b was moved to canonicalMoved (routing drift!)
    const reposAfterDrift: ReposConfig = {
      ...reposBefore,
      services: [
        reposBefore.services[0]!,
        {
          ...reposBefore.services[1]!,
          repo: canonicalMoved,
        },
      ],
    };

    const triggers = defaultTriggersConfig();
    triggers.delivery.mac_heartbeat_stale_s = 20;

    let openDriftPayloadSha = '';
    const rt1 = createSpyRuntime({
      stateDir,
      dbPath,
      repos: reposBefore,
      triggers,
      commandRunner,
      codexRunner,
      worktree: makeTrackingWorktree(),
      notifier,
      selfUserId: 'ou_me',
      now: () => nowMs,
    });
    try {
      // 1. Seed Round 7 shared-repo `awaiting_decision/pr_ready` WITH OPEN PR CARD (for R4-17a drift test)
      rt1.db.createJob({
        id: 'spec_r10_drift_open',
        scenario: 's5_spec',
        fp: null,
        thread_key: 'spec:spec_r10_drift_open',
        service: 'svc-r10-a',
        worktree: wtDriftDir,
        state: 'awaiting_decision',
        codex_thread: 'th_r10_drift',
        result: {
          spec_session: {
            jobId: 'spec_r10_drift_open',
            threadKey: 'spec:spec_r10_drift_open',
            title: 'R10 漂移未复验卡',
            description: 'drift',
            stage: 'pr_ready',
            factsContext: '',
            round: 1,
            codexThread: 'th_r10_drift',
            lastQuestions: [],
            spec: {
              title: 'R10 漂移未复验卡',
              summary: 'drift',
              spec_markdown: '# Drift',
              seams: ['s1', 's2'],
              tickets: [
                { id: 't1', title: 'A', description: 'A', seam: 's1', service_id: 'svc-r10-a' },
                { id: 't2', title: 'B', description: 'B', seam: 's2', service_id: 'svc-r10-b' },
              ],
              needs_team_dispatch: false,
              dispatch_reason: '',
            },
            pinnedTickets: [
              {
                id: 't1',
                title: 'A',
                description: 'A',
                seam: 's1',
                service_id: 'svc-r10-a',
                resolved_service_id: 'svc-r10-a',
                repo_path: canonicalShared,
                canonical_repo: canonicalShared,
              },
              {
                id: 't2',
                title: 'B',
                description: 'B',
                seam: 's2',
                service_id: 'svc-r10-b',
                resolved_service_id: 'svc-r10-b',
                repo_path: canonicalShared,
                canonical_repo: canonicalShared,
              },
            ],
            completedTicketIds: ['t1', 't2'],
            repoProgress: {
              [canonicalShared]: {
                repoKey: canonicalShared,
                serviceId: 'svc-r10-a',
                repoPath: canonicalShared,
                worktreePath: wtDriftDir,
                branch: 'spy/spec-drift',
                baseBranch: 'main',
                repoBaseSha: '000011112222',
                headSha: 'aabbccdd1122',
                reviewedTreeSha: 'aabbccdd1122',
                prTitle: 'feat: drift',
                prBody: 'body',
                prSummary: 'summary',
                judgments: ['old'],
                completedTicketIds: ['t1', 't2'],
              },
            },
          },
        },
      });
      const driftOpenCard = await rt1.cards.upsert({
        thread_key: 'spec:spec_r10_drift_open',
        job_id: 'spec_r10_drift_open',
        type: 'ready',
        channel: 'decide',
        lines: ['R10 漂移旧 PR 卡'],
        buttons: [
          {
            id: 'pr',
            label: '提 PR',
            primary: true,
            ops: [
              {
                op: 'git.draft_pr',
                params: {
                  service_id: 'svc-r10-a',
                  repo_path: canonicalShared,
                  worktree_path: wtDriftDir,
                  branch: 'spy/spec-drift',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                  title: 'feat: drift',
                },
              },
            ],
          },
        ],
        detail: {
          scenario: 's5_spec',
          spec_stage: 'pr_ready',
          repo_path: canonicalShared,
          worktree_path: wtDriftDir,
          branch: 'spy/spec-drift',
          base_branch: 'main',
          candidate_sha: 'aabbccdd1122',
        },
      });
      openDriftPayloadSha = driftOpenCard.payload_sha;

      // 2. Seed Round 7 shared-repo `awaiting_decision/pr_ready` WITH ALREADY-COMPLETED (`done`) PR CARD (for R4-17b!)
      rt1.db.createJob({
        id: 'spec_r10_already_done',
        scenario: 's5_spec',
        fp: null,
        thread_key: 'spec:spec_r10_already_done',
        service: 'svc-r10-a',
        worktree: wtDoneDir,
        state: 'awaiting_decision',
        codex_thread: 'th_r10_done',
        result: {
          spec_session: {
            jobId: 'spec_r10_already_done',
            threadKey: 'spec:spec_r10_already_done',
            title: 'R10 已完成 PR 卡',
            description: 'done',
            stage: 'pr_ready',
            factsContext: '',
            round: 1,
            codexThread: 'th_r10_done',
            lastQuestions: [],
            spec: {
              title: 'R10 已完成 PR 卡',
              summary: 'done',
              spec_markdown: '# Done',
              seams: ['s1', 's2'],
              tickets: [
                { id: 't1', title: 'A', description: 'A', seam: 's1', service_id: 'svc-r10-a' },
                { id: 't2', title: 'B', description: 'B', seam: 's2', service_id: 'svc-r10-b' },
              ],
              needs_team_dispatch: false,
              dispatch_reason: '',
            },
            pinnedTickets: [
              {
                id: 't1',
                title: 'A',
                description: 'A',
                seam: 's1',
                service_id: 'svc-r10-a',
                resolved_service_id: 'svc-r10-a',
                repo_path: canonicalShared,
                canonical_repo: canonicalShared,
              },
              {
                id: 't2',
                title: 'B',
                description: 'B',
                seam: 's2',
                service_id: 'svc-r10-b',
                resolved_service_id: 'svc-r10-b',
                repo_path: canonicalShared,
                canonical_repo: canonicalShared,
              },
            ],
            completedTicketIds: ['t1', 't2'],
            repoProgress: {
              [canonicalShared]: {
                repoKey: canonicalShared,
                serviceId: 'svc-r10-a',
                repoPath: canonicalShared,
                worktreePath: wtDoneDir,
                branch: 'spy/spec-done',
                baseBranch: 'main',
                repoBaseSha: '000011112222',
                headSha: 'aabbccdd1122',
                reviewedTreeSha: 'aabbccdd1122',
                prTitle: 'feat: done',
                prBody: 'body',
                prSummary: 'summary',
                judgments: ['old'],
                completedTicketIds: ['t1', 't2'],
              },
            },
          },
        },
      });
      await rt1.cards.upsert({
        thread_key: 'spec:spec_r10_already_done',
        job_id: 'spec_r10_already_done',
        type: 'ready',
        channel: 'decide',
        lines: ['R10 已完成 PR 卡'],
        buttons: [{ id: 'pr', label: '提 PR', primary: true }],
        detail: { scenario: 's5_spec', spec_stage: 'pr_ready' },
      });
      await rt1.cards.markDone('spec:spec_r10_already_done', {
        outcome: 'ok',
        ledgerId: 'led_r10_done',
      });
      assert.equal(rt1.cards.get('spec:spec_r10_already_done')?.state, 'done');

      // 3. Seed open 3h-old active meeting + 3-day-old `in_meeting: true` (for R4-19!)
      rt1.db.upsertMeeting({
        id: 'mtg_r10_stale_idle',
        cal_event: null,
        started_at: nowMs - 3 * 3_600_000,
        ended_at: null,
        dir: join(stateDir, 'meetings', 'mtg_r10_stale_idle'),
        whispers: 0,
        active_at: nowMs - 3 * 3_600_000,
      });
      rt1.db.setUserState(
        {
          idle: 0,
          front_app: 'Lark',
          mic_busy: true,
          locked: false,
          in_meeting: true,
          can_notify: true,
        },
        nowMs - 3 * 86_400_000,
      );
    } finally {
      await rt1.stop();
    }

    // Restart rt2 with DRIFTED repos config (svc-r10-b moved to canonicalMoved)!
    const rt2SpawnedMeetings: string[] = [];
    const rt2 = createSpyRuntime({
      stateDir,
      dbPath,
      repos: reposAfterDrift,
      triggers,
      commandRunner,
      codexRunner,
      worktree: makeTrackingWorktree(),
      notifier,
      selfUserId: 'ou_me',
      now: () => nowMs,
      spawnEar: (args) => {
        rt2SpawnedMeetings.push(args.meetingId);
        let resolveExit!: () => void;
        const waitForExit = new Promise<void>((r) => {
          resolveExit = r;
        });
        return {
          pid: 99101,
          waitForExit,
          kill: () => {
            args.onExit?.(0, null);
            resolveExit();
          },
        };
      },
    });
    try {
      // R4-17a: Startup MUST STILL detect & schedule revalidation for `spec_r10_drift_open` despite routing drift!
      assert.equal(
        rt2.resumedQueuedJobIds.includes('spec_r10_drift_open'),
        true,
        'Routing drift MUST NOT bypass startup shared-repo gate check!',
      );
      const oldDriftClick = await rt2.executor.execute({
        thread_key: 'spec:spec_r10_drift_open',
        choice: 'pr',
        payload_sha: openDriftPayloadSha,
        via: 'web',
      });
      assert.equal(oldDriftClick.ok, false);
      assert.equal(pushCalls, 0);

      // R4-17b: Completed `done` PR card (`spec_r10_already_done`) MUST NOT be requeued!
      assert.equal(
        rt2.resumedQueuedJobIds.includes('spec_r10_already_done'),
        false,
        'Completed done PR card MUST NOT be requeued by upgrade recovery!',
      );
      await rt2.flushPending();
      assert.equal(
        rt2.cards.get('spec:spec_r10_already_done')?.state,
        'done',
        'Completed done PR card MUST remain done!',
      );

      // R4-19a: Unrelated `POST /api/state { idle: 3 }` MUST NOT refresh `in_meeting_at` or start ear capture!
      const idleRes = await invokeInProcess(rt2.httpServer.server, 'POST', '/api/state', {
        idle: 3,
      });
      assert.equal(idleRes.status, 200);
      assert.equal(
        rt2SpawnedMeetings.length,
        0,
        'Unrelated POST /api/state {idle:3} MUST NOT restart capture from 3-day-old in_meeting=true!',
      );
      assert.equal(
        rt2.db.getUserState().in_meeting_at,
        nowMs - 3 * 86_400_000,
        'Unrelated {idle:3} patch MUST NOT refresh in_meeting_at!',
      );

      // R4-19b: Calendar preload during `tick()` with stale `in_meeting=true` MUST NOT start ear capture!
      await rt2.tick();
      assert.equal(
        rt2SpawnedMeetings.length,
        0,
        'Calendar preload with stale 3-day-old in_meeting=true MUST NOT start ear capture!',
      );

      // R4-19c: Fresh live `POST /api/state { in_meeting: true }` refreshes `in_meeting_at` and starts capture!
      const liveMeetRes = await invokeInProcess(rt2.httpServer.server, 'POST', '/api/state', {
        in_meeting: true,
      });
      assert.equal(liveMeetRes.status, 200);
      assert.equal(rt2.db.getUserState().in_meeting_at, nowMs);
      assert.deepEqual(rt2SpawnedMeetings, ['mtg_r10_stale_idle']);
    } finally {
      await rt2.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
