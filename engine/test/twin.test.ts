import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { defaultReposConfig, defaultTriggersConfig } from '../src/config.js';
import { createSpyRuntime } from '../src/main.js';
import {
  MemoryManager,
  discoverGitRepositories,
  extractStyleTraitsFromMessages,
  isRoutineDueAt,
  parseNaturalSchedule,
  parseRoutinesMarkdown,
  synthesizeStyleRulesFromDiffs,
} from '../src/memory.js';
import { CodexRunner } from '../src/runner/codex.js';
import { ClockSensor } from '../src/sensors/clock.js';
import { extractWsDirectMessage, formatFeishuContentPreview } from '../src/sensors/lark-ws.js';
import { formatJobDisplayTitle } from '../src/server.js';
import {
  SentinelShimManager,
  classifyCliWriteAttempt,
  extractTwinActions,
} from '../src/twin.js';
import type {
  Card,
  CodexExecOptions,
  CodexExecResult,
  CodexResumeOptions,
  CommandRunner,
  JobRecord,
} from '../src/types.js';

describe('Personal Digital Twin: Zero-Config Memory, Sentinel Write-Gate, TwinAgent & E2E Steward', () => {
  it('auto-discovers lark-cli default profile identity, pinned chats, SOUL traits, local Git repos & read capabilities without YAML', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'spy-twin-boot-'));
    try {
      const workspaceDir = join(tmp, 'workspace');
      const fakeRepo = join(workspaceDir, 'incentive-service');
      mkdirSync(join(fakeRepo, '.git'), { recursive: true });
      writeFileSync(
        join(fakeRepo, 'package.json'),
        JSON.stringify({
          name: '@byted/incentive-service',
          scripts: { test: 'node --test', lint: 'eslint .' },
        }),
        'utf8',
      );

      const discovered = discoverGitRepositories([workspaceDir]);
      assert.equal(discovered.length, 1);
      assert.equal(discovered[0]?.id, 'incentive-service');
      assert.equal(discovered[0]?.test_cmd, 'npm test');
      assert.equal(discovered[0]?.lint_cmd, 'npm run lint');

      const mockCmd: CommandRunner = {
        async run(cmd, args) {
          if (cmd === 'lark-cli' && args[0] === 'auth' && args[1] === 'status') {
            if (args.includes('--profile')) {
              return { code: 3, stdout: '{"ok":false,"error":{"subtype":"not_configured"}}', stderr: '' };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                appId: 'cli_test_app',
                identities: {
                  bot: { status: 'ready', available: true },
                  user: {
                    status: 'ready',
                    available: true,
                    openId: 'ou_owner_real_id',
                    userName: '马俊杰',
                  },
                },
              }),
              stderr: '',
            };
          }
          if (cmd === 'bytedcli') {
            return {
              code: 0,
              stdout: JSON.stringify({ status: 'success', data: { username: 'majunjie' } }),
              stderr: '',
            };
          }
          if (cmd === 'lark-cli' && args.includes('+feed-shortcut-list')) {
            return {
              code: 0,
              stdout: JSON.stringify({
                ok: true,
                data: {
                  items: [{ feed_card_id: 'oc_pinned_core', detail: { name: '核心研发群' } }],
                },
              }),
              stderr: '',
            };
          }
          if (cmd === 'lark-cli' && args.includes('+chat-list')) {
            return {
              code: 0,
              stdout: JSON.stringify({
                ok: true,
                data: { items: [{ chat_id: 'oc_pinned_core', name: '核心研发群' }] },
              }),
              stderr: '',
            };
          }
          if (cmd === 'lark-cli' && args.includes('+chat-messages-list')) {
            return {
              code: 0,
              stdout: JSON.stringify({
                ok: true,
                data: {
                  items: [
                    { sender_id: 'ou_owner_real_id', text: '好 我看下这个 PR 的单测' },
                    { sender_id: 'ou_owner_real_id', text: '可以 先在 boe 验证下 Case' },
                    { sender_id: 'ou_owner_real_id', text: '收到 稍等我拉下 Oncall 日志' },
                  ],
                },
              }),
              stderr: '',
            };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };

      const stateDir = join(tmp, 'state');
      const mem = new MemoryManager({ stateDir, cmd: mockCmd, scanRoots: [workspaceDir] });
      const triggers = defaultTriggersConfig();
      const repos = defaultReposConfig();

      const report = await mem.bootstrap({ triggers, repos });
      assert.equal(report.identity.userReady, true);
      assert.equal(report.identity.activeProfile, '', 'falls back from unconfigured aiu-spy profile to default profile');
      assert.equal(triggers.feishu.app_profile, '');
      assert.equal(triggers.feishu.self_user_id, 'ou_owner_real_id');
      assert.equal(triggers.meego.requester_email, 'majunjie@bytedance.com');
      assert.equal(triggers.meeting.my_names?.includes('马俊杰'), true);
      assert.equal(repos.services.some((s) => s.id === 'incentive-service'), true);
      assert.equal(report.soulSeededFromHistory, true);
      assert.equal(report.readCapabilities?.feishu_read.ok, true);
      assert.equal(report.readCapabilities?.bytedcli_read.ok, true);
      assert.equal(mem.resolveLabel('oc_pinned_core'), '核心研发群');
      assert.match(mem.read('SOUL.md'), /样本提炼/);
      assert.match(mem.read('CONTACTS.md'), /oc_pinned_core/);
      assert.match(mem.read('REPOS.md'), /incentive-service/);

      // Probe failure truthfully reports broken Feishu read capability
      const failingMem = new MemoryManager({
        stateDir: join(tmp, 'state-fail'),
        cmd: {
          async run(cmd, args) {
            if (cmd === 'lark-cli' && args.includes('+chat-list')) {
              return { code: 4, stdout: '', stderr: 'dial tcp: lookup open.feishu.cn: no such host' };
            }
            return { code: 1, stdout: '', stderr: 'not logged in' };
          },
        },
      });
      const probeFail = await failingMem.probeReadCapabilities();
      assert.equal(probeFail.feishu_read.ok, false);
      assert.match(probeFail.feishu_read.detail, /open\.feishu\.cn/);
      assert.equal(probeFail.bytedcli_read.ok, false);

      const traits = extractStyleTraitsFromMessages([
        '好 我看下 PR',
        '收到 先跑下 CI',
        '可以 没问题',
      ]);
      assert.equal(traits.length >= 2, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P0-1: enables workspace-write + network_access in CodexRunner exec/resume & isolates TwinAgent cwd while Sentinel blocks external writes', async () => {
    assert.equal(classifyCliWriteAttempt('lark-cli', ['im', '+chat-list', '--as', 'user']).blocked, false);
    assert.equal(classifyCliWriteAttempt('lark-cli', ['docs', '+fetch', '--api-version', 'v2', '--doc', 'abc']).blocked, false);
    assert.equal(classifyCliWriteAttempt('bytedcli', ['--json', 'insearch', 'query', 'kitex']).blocked, false);
    assert.equal(classifyCliWriteAttempt('bytedcli', ['tcc', 'config', 'update', '--dry-run']).blocked, false);
    assert.equal(classifyCliWriteAttempt('git', ['status', '-sb']).blocked, false);
    assert.equal(classifyCliWriteAttempt('git', ['-C', '/tmp/repo', 'status']).blocked, false);

    assert.equal(classifyCliWriteAttempt('lark-cli', ['im', '+messages-send', '--chat-id', 'oc_1', '--text', 'hi']).blocked, true);
    assert.equal(classifyCliWriteAttempt('lark-cli', ['im', '+messages-reply', '--message-id', 'om_1', '--text', 'yo']).blocked, true);
    assert.equal(classifyCliWriteAttempt('bytedcli', ['tcc', 'config', 'update', '--yes']).blocked, true);
    assert.equal(classifyCliWriteAttempt('git', ['push', 'origin', 'main']).blocked, true);
    assert.equal(classifyCliWriteAttempt('git', ['-C', '/tmp/repo', 'push', 'origin', 'main']).blocked, true);
    assert.equal(classifyCliWriteAttempt('git', ['-C', '/tmp/repo', 'commit', '-m', 'x']).blocked, true);
    assert.equal(classifyCliWriteAttempt('gh', ['pr', 'create', '--title', 'x']).blocked, true);

    const tmp = mkdtempSync(join(tmpdir(), 'spy-p01-'));
    try {
      // 1. Verify CodexRunner passes `-s workspace-write` & `-c sandbox_workspace_write.network_access=true`
      //    on exec(), and `-c sandbox_mode="workspace-write"` & network_access=true on resume()!
      const argsLog = join(tmp, 'codex-args.log');
      const fakeCodexBin = join(tmp, 'fake-codex');
      writeFileSync(
        fakeCodexBin,
        `#!/bin/sh
printf '%s\n' "$*" >> "${argsLog}"
echo '{"type":"thread.started","thread_id":"th_fake_1"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}'
`,
        'utf8',
      );
      chmodSync(fakeCodexBin, 0o755);

      const runner = new CodexRunner({ codexBin: fakeCodexBin });
      const execRes = await runner.exec({
        cwd: tmp,
        sandbox: 'workspace-write',
        networkAccess: true,
        skipGitRepoCheck: true,
        prompt: 'hello',
      });
      assert.equal(execRes.ok, true);
      const resumeRes = await runner.resume({
        threadId: 'th_fake_1',
        cwd: tmp,
        sandbox: 'workspace-write',
        networkAccess: true,
        skipGitRepoCheck: true,
        prompt: 'follow-up',
      });
      assert.equal(resumeRes.ok, true);

      const loggedLines = readFileSync(argsLog, 'utf8').trim().split('\n');
      assert.equal(loggedLines.length, 2);
      assert.match(loggedLines[0]!, /-s workspace-write/);
      assert.match(loggedLines[0]!, /-c sandbox_workspace_write\.network_access=true/);
      assert.match(loggedLines[1]!, /exec resume/);
      assert.match(loggedLines[1]!, /-c sandbox_mode="workspace-write"/);
      assert.match(loggedLines[1]!, /-c sandbox_workspace_write\.network_access=true/);

      // 2. Verify SentinelShimManager mechanically passes reads and blocks external writes (exit 42)
      const realBinDir = join(tmp, 'real-bin');
      mkdirSync(realBinDir, { recursive: true });
      const fakeLark = join(realBinDir, 'lark-cli');
      writeFileSync(fakeLark, '#!/bin/sh\necho "REAL_LARK_OK:$*"\n', 'utf8');
      chmodSync(fakeLark, 0o755);

      const stateDir = join(tmp, 'state');
      const proposalsFile = join(tmp, 'proposals.jsonl');
      const shim = new SentinelShimManager(stateDir);
      const env = shim.buildGuardedEnv(proposalsFile, `${realBinDir}:/usr/bin:/bin`);

      const readRes = spawnSync(join(shim.binDir, 'lark-cli'), ['im', '+chat-list', '--json'], {
        env: { ...process.env, ...env },
        encoding: 'utf8',
      });
      assert.equal(readRes.status, 0);
      assert.match(readRes.stdout, /REAL_LARK_OK:im \+chat-list --json/);
      assert.equal(existsSync(proposalsFile), false);

      const writeRes = spawnSync(
        join(shim.binDir, 'lark-cli'),
        ['im', '+messages-reply', '--chat-id', 'oc_biz', '--message-id', 'om_99', '--text', '未经审批偷发'],
        {
          env: { ...process.env, ...env },
          encoding: 'utf8',
        },
      );
      assert.equal(writeRes.status, 42);
      assert.match(writeRes.stderr, /SENTINEL_INTERCEPTED/);
      const recorded = readFileSync(proposalsFile, 'utf8').trim();
      assert.match(recorded, /\+messages-reply/);

      // 3. Verify TwinAgent runs Codex inside isolated `<stateDir>/ctx/twin-ws` with networkAccess=true
      let observedExecOpts: CodexExecOptions | null = null;
      const runtime = createSpyRuntime({
        stateDir: join(tmp, 'rt-state'),
        acquireLock: false,
        codexRunner: {
          async exec<T = unknown>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            observedExecOpts = opts;
            return { ok: true, threadId: 'th_iso_1', output: null, rawText: '已核查' };
          },
          async resume<T = unknown>(): Promise<CodexExecResult<T>> {
            return { ok: true, threadId: 'th_iso_1', output: null, rawText: 'ok' };
          },
        },
      });
      try {
        await runtime.twin.chat({ text: '帮我查下飞书消息', via: 'web' });
        assert.ok(observedExecOpts);
        assert.equal((observedExecOpts as CodexExecOptions).sandbox, 'workspace-write');
        assert.equal((observedExecOpts as CodexExecOptions).networkAccess, true);
        assert.equal(
          (observedExecOpts as CodexExecOptions).cwd,
          join(tmp, 'rt-state', 'ctx', 'twin-ws'),
          'TwinAgent isolates workspace-write cwd to <stateDir>/ctx/twin-ws',
        );
      } finally {
        await runtime.stop();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('runs TwinAgent persistent conversation, converts writes to <=5-line cards, inline reversible memory undo (no FYI spam) & Feishu 1v1 DM + E2E Steward', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'spy-twin-rt-'));
    let execCalls = 0;
    let resumeCalls = 0;
    const feishuTwinReplies: string[] = [];
    const reactionsAdded: Array<{ messageId: string; emoji: string }> = [];

    const mockCodex = {
      async exec<T = unknown>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        execCalls += 1;
        if (opts.prompt.includes('E2E 研发需求管家')) {
          const planOut = {
            summary: '新增激励任务叠加校验接口与双端灰度开关',
            key_risks: ['老版本客户端缺字段需服务端默认兜底'],
            erd_markdown: '# ERD\n- 接口契约与开关设计',
            tasks: [
              { role: 'BE', title: '实现叠加校验 RPC', due: '2026-12-02' },
              { role: 'QA', title: '构造并发领奖回归用例', due: '2026-12-03' },
            ],
          };
          return {
            ok: true,
            threadId: 'th_steward_1',
            output: planOut as unknown as T,
            rawText: JSON.stringify(planOut),
          };
        }
        opts.onEvent?.({ type: 'text.delta', delta: '已查清上下文，为你拟好回复草稿。' });
        const raw = [
          '已查清上下文，为你拟好回复草稿。',
          '<twin_action>{"kind":"propose_reply","chat_id":"oc_team_1","chat_name":"核心研发群","sender_name":"李四","message_id":"om_ask_1","draft":"这个接口幂等已经在预发验证通过，下午合入。","summary":"回复李四接口幂等进展","why":"对方在研发群询问上线时间"}</twin_action>',
        ].join('\n');
        return {
          ok: true,
          threadId: 'th_chief_persistent_1',
          output: null,
          rawText: raw,
        };
      },
      async resume<T = unknown>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
        resumeCalls += 1;
        assert.equal(opts.threadId, 'th_chief_persistent_1');
        assert.equal(opts.sandbox, 'workspace-write');
        assert.equal(opts.networkAccess, true);
        const raw = [
          '已在后台拉起 E2E 需求管家拆解任务。',
          '<twin_action>{"kind":"spawn_steward","title":"春节激励叠加升级","source_url":"https://bytedance.larkoffice.com/docx/doxcnTest1","chat_id":"oc_team_1"}</twin_action>',
        ].join('\n');
        return {
          ok: true,
          threadId: 'th_chief_persistent_1',
          output: null,
          rawText: raw,
        };
      },
    };

    const mockCmd: CommandRunner = {
      async run(cmd, args) {
        if (cmd === 'lark-cli' && args[0] === 'docs' && args[1] === '+fetch') {
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, data: { document: { content: '# 春节激励 PRD\n支持叠加领奖' } } }),
            stderr: '',
          };
        }
        return { code: 0, stdout: '{"ok":true,"data":{"items":[]}}', stderr: '' };
      },
    };

    const runtime = createSpyRuntime({
      stateDir: join(tmp, 'state'),
      acquireLock: false,
      commandRunner: mockCmd,
      codexRunner: mockCodex,
      notifier: {
        sendInterruptCard: async () => ({ messageId: 'om_int_1' }),
        patchCard: async () => true,
        sendWatchNudge: async () => true,
        sendDigestMessage: async () => true,
        sendTwinReply: async (text) => {
          feishuTwinReplies.push(text);
          return { messageId: 'om_twin_reply_1' };
        },
        sendCardToChat: async () => ({ messageId: 'om_twin_card_1' }),
        addMessageReaction: async (messageId, emoji = 'OnIt') => {
          reactionsAdded.push({ messageId, emoji });
          return true;
        },
      },
    });

    try {
      // 1. Instant conversational routine customization + 1-click Undo WITHOUT FYI digest spam (P1-6)!
      const sched = parseNaturalSchedule('每周五下午 4 点帮我汇总本周合入 PR');
      assert.equal(sched, 'fri@16:00');
      const friAfternoon = new Date('2026-12-04T16:10:00+08:00').getTime(); // Friday
      assert.equal(isRoutineDueAt('fri@16:00', friAfternoon).due, true);

      const routineTurn = await runtime.twin.chat({
        text: '每周五下午 4 点帮我汇总本周合入 PR 和下周重点',
        via: 'web',
      });
      assert.equal(routineTurn.ok, true);
      assert.equal(execCalls, 0, 'explicit routine directive uses instant zero-token path');
      const routinesAfterAdd = parseRoutinesMarkdown(runtime.memory.read('ROUTINES.md'));
      assert.equal(routinesAfterAdd.some((r) => r.schedule === 'fri@16:00'), true);

      // P1-6: Memory update MUST NOT create any noisy `memory:trace:*` FYI digest card!
      const traceCards = runtime.cards.list().filter((c) => c.thread_key.startsWith('memory:trace:'));
      assert.equal(traceCards.length, 0, 'memory updates attach inline undo tags instead of FYI digest cards');
      assert.equal(routineTurn.assistant_message.memory_undo_entries?.length, 1);

      // Verify 1-click Undo reverts ROUTINES.md cleanly!
      const memLedger = runtime.db.listLedger(5).find((l) => l.ops.some((o) => o.op === 'memory.update'));
      assert.ok(memLedger, 'memory update creates reversible ledger record');
      assert.equal(routineTurn.assistant_message.memory_undo_entries?.[0]?.ledger_id, memLedger!.id);
      const undoRes = await runtime.executor.undo(memLedger!.id);
      assert.equal(undoRes.ok, true);
      const routinesAfterUndo = parseRoutinesMarkdown(runtime.memory.read('ROUTINES.md'));
      assert.equal(routinesAfterUndo.some((r) => r.schedule === 'fri@16:00'), false, '1-click Undo restores previous ROUTINES.md');

      // 2. First Codex turn creates persistent thread & surfaces <=5-line reply card with human chat name
      const turn1 = await runtime.twin.chat({
        text: '帮我看下研发群李四问的接口幂等问题并拟个回复',
        via: 'web',
      });
      assert.equal(turn1.ok, true);
      assert.equal(execCalls, 1);
      assert.equal(turn1.cards.length, 1);
      assert.equal(turn1.cards[0]!.lines.length <= 5, true);
      assert.equal(turn1.cards[0]!.detail.draft, '这个接口幂等已经在预发验证通过，下午合入。');
      assert.equal(
        turn1.cards[0]!.lines.some((l) => l.includes('oc_team_1')),
        false,
        'card lines never expose raw oc_xxx chat IDs',
      );
      assert.equal(turn1.cards[0]!.lines.some((l) => l.includes('核心研发群')), true);

      // 3. Feishu 1v1 Bot WS DM: instant reaction ack, auto-binds owner selfUserId, warm-resumes thread, spawns E2E Steward & pushes milestones!
      const wsPayload = {
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_junjie_1' } },
          message: {
            message_id: 'om_dm_101',
            chat_id: 'oc_p2p_bot_1',
            chat_type: 'p2p',
            message_type: 'text',
            content: JSON.stringify({ text: '帮我推进春节激励叠加升级这个需求' }),
          },
        },
      };
      const extractedDm = extractWsDirectMessage(wsPayload);
      assert.equal(extractedDm?.senderOpenId, 'ou_junjie_1');
      await runtime.larkWsSensor.handleIncomingMessage(wsPayload);
      await runtime.flushPending();

      assert.equal(reactionsAdded.length, 1, 'DM triggers instant official reaction ack');
      assert.equal(reactionsAdded[0]?.messageId, 'om_dm_101');
      assert.equal(runtime.feishuSensor.getSelfUserId(), 'ou_junjie_1', 'first 1v1 DM auto-binds owner open_id');
      assert.equal(resumeCalls, 1, 'second turn warm-resumes persistent Codex thread');
      assert.equal(feishuTwinReplies.length >= 2, true, 'receives Twin reply + Steward milestone feedback on Feishu 1v1');

      const stewardCards = runtime.cards
        .list({ state: ['open'] })
        .filter((c) => c.detail.scenario === 's6_steward');
      assert.equal(stewardCards.length, 1, 'E2E Steward background macro produces <=5-line decision card');
      assert.equal(stewardCards[0]!.lines.length <= 5, true);
      assert.match(stewardCards[0]!.lines[0]!, /E2E 管家/);

      // 4. Verify extractTwinActions helper strips tags cleanly
      const parsedAct = extractTwinActions('结论如下\n<twin_action>{"kind":"remember","bullet":"测试记忆"}</twin_action>');
      assert.equal(parsedAct.cleanText, '结论如下');
      assert.equal(parsedAct.actions.length, 1);
    } finally {
      await runtime.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P0-2: resolves 4 natural-language binding & lookup intents via official lark-cli mocks with zero raw IDs asked', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'spy-p02-'));
    const repos = defaultReposConfig();
    repos.services.push({
      id: 'be-flow',
      repo: join(tmp, 'be-flow'),
      match: { keywords: ['flow'] },
      test_cmd: 'npm test',
      focused_test_cmd: 'npm test',
    });

    const larkCalls: string[][] = [];
    const mockCmd: CommandRunner = {
      async run(cmd, args) {
        if (cmd === 'lark-cli') {
          larkCalls.push(args);
          if (args.includes('+chat-search')) {
            const qIdx = args.indexOf('--query');
            const q = qIdx >= 0 ? args[qIdx + 1] : '';
            if (q === '激励核心群') {
              return {
                code: 0,
                stdout: JSON.stringify({
                  ok: true,
                  data: { items: [{ chat_id: 'oc_incentive_core', name: '激励核心群', member_count: 18 }] },
                }),
                stderr: '',
              };
            }
            if (q === '激励') {
              return {
                code: 0,
                stdout: JSON.stringify({
                  ok: true,
                  data: {
                    items: [
                      { chat_id: 'oc_incentive_core', name: '激励核心群', member_count: 18 },
                      { chat_id: 'oc_incentive_all', name: '激励全员通知大群', member_count: 420 },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            if (q === '大群' || q === '全员大群') {
              return {
                code: 0,
                stdout: JSON.stringify({
                  ok: true,
                  data: { items: [{ chat_id: 'oc_big_noise_500', name: '产研全员大群', member_count: 500 }] },
                }),
                stderr: '',
              };
            }
          }
        }
        return { code: 0, stdout: '{"ok":true,"data":{"items":[]}}', stderr: '' };
      },
    };

    let codexCalls = 0;
    const mockCodex = {
      async exec<T = unknown>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        codexCalls += 1;
        return mockCodexTurn<T>(opts.prompt);
      },
      async resume<T = unknown>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
        codexCalls += 1;
        return mockCodexTurn<T>(opts.prompt);
      },
    };

    function mockCodexTurn<T>(prompt: string): CodexExecResult<T> {
      if (prompt.includes('以后帮我盯着激励核心群')) {
        return {
          ok: true,
          threadId: 'th_p02_1',
          output: null,
          rawText:
            '好，我来查并帮你盯住激励核心群。\n<twin_action>{"kind":"chat_tier","chat_name":"激励核心群","tier":"watched"}</twin_action>',
        };
      }
      if (prompt.includes('以后帮我盯着激励群')) {
        return {
          ok: true,
          threadId: 'th_p02_1',
          output: null,
          rawText:
            '我先检索匹配的群。\n<twin_action>{"kind":"chat_tier","chat_name":"激励","tier":"watched"}</twin_action>',
        };
      }
      if (prompt.includes('以后大群别烦我')) {
        return {
          ok: true,
          threadId: 'th_p02_1',
          output: null,
          rawText:
            '好，已按你的要求静默大群。\n<twin_action>{"kind":"chat_tier","chat_name":"大群","tier":"muted"}</twin_action>',
        };
      }
      if (prompt.includes('这个告警对应 be-flow 仓')) {
        return {
          ok: true,
          threadId: 'th_p02_1',
          output: null,
          rawText:
            '收到，已将近期告警服务绑定到 be-flow 仓库。\n<twin_action>{"kind":"bind_repo","repo_name":"be-flow"}</twin_action>',
        };
      }
      if (prompt.includes('把刚才张三在群里问的事回一下')) {
        return {
          ok: true,
          threadId: 'th_p02_1',
          output: null,
          rawText:
            '已查到张三在激励核心群的提问并拟好回复。\n<twin_action>{"kind":"propose_reply","chat_id":"oc_incentive_core","chat_name":"激励核心群","sender_name":"张三","message_id":"om_zhangsan_99","draft":"灰度今天 16:00 放量到 20%，我同步盯着监控。","summary":"回复张三灰度放量时间","why":"刚才在激励核心群问放量节奏"}</twin_action>',
        };
      }
      return { ok: true, threadId: 'th_p02_1', output: null, rawText: '已处理' };
    }

    const runtime = createSpyRuntime({
      stateDir: join(tmp, 'state'),
      acquireLock: false,
      repos,
      commandRunner: mockCmd,
      codexRunner: mockCodex,
    });

    try {
      // Case 1: "以后帮我盯着激励核心群" -> resolves via +chat-search and writes CONTACTS.md
      const t1 = await runtime.twin.chat({ text: '以后帮我盯着激励核心群', via: 'web' });
      assert.equal(t1.ok, true);
      assert.equal(codexCalls, 1, 'name-based chat directive routes through LLM instead of asking for oc_xxx');
      assert.match(runtime.memory.read('CONTACTS.md'), /\[watched\] oc_incentive_core \| name=激励核心群/);
      assert.equal(
        larkCalls.some((a) => a.includes('+chat-search') && a.includes('激励核心群')),
        true,
      );

      // Case 1b (ambiguous multi-match): returns choose candidate card + quick_replies, and clicking executes cleanly
      const t1b = await runtime.twin.chat({ text: '以后帮我盯着激励群', via: 'web' });
      assert.equal(t1b.cards.length, 1);
      assert.equal(t1b.cards[0]!.type, 'choose');
      assert.equal(t1b.cards[0]!.buttons.length, 2);
      assert.equal((t1b.assistant_message.quick_replies?.length ?? 0) >= 2, true);
      const pickRes = await runtime.executor.execute({
        thread_key: t1b.cards[0]!.thread_key,
        choice: t1b.cards[0]!.buttons[1]!.id,
        payload_sha: t1b.cards[0]!.payload_sha,
        via: 'web',
      });
      assert.equal(pickRes.ok, true);
      assert.match(runtime.memory.read('CONTACTS.md'), /oc_incentive_all/);

      // Case 2: "以后大群别烦我" -> bypasses fast-path, resolves & mutes in CONTACTS.md
      const t2 = await runtime.twin.chat({ text: '以后大群别烦我', via: 'web' });
      assert.equal(t2.ok, true);
      assert.match(runtime.memory.read('CONTACTS.md'), /\[muted\] oc_big_noise_500 \| name=产研全员大群/);

      // Case 3: "这个告警对应 be-flow 仓" -> infers recent SOC alert_service, writes REPOS.md & updates live router + reversible Undo!
      await runtime.cards.upsert({
        thread_key: 'soc:fp_flow_1',
        type: 'choose',
        channel: 'decide',
        lines: ['【告警未匹配仓库】biz.incentive.flow 超时飙升', '请选择仓库绑定'],
        buttons: [{ id: 'dismiss', label: '忽略', action: 'dismiss' }],
        detail: {
          scenario: 's2_soc',
          alert_fp: 'fp_flow_1',
          alert_service: 'biz.incentive.flow',
          soc_rule: 'SOC_FLOW_TIMEOUT',
        },
      });
      assert.equal(runtime.router.route({ alert_service: 'biz.incentive.flow' }), null);

      const t3 = await runtime.twin.chat({ text: '这个告警对应 be-flow 仓', via: 'web' });
      assert.equal(t3.ok, true);
      assert.match(runtime.memory.read('REPOS.md'), /## 会话与模块绑定/);
      assert.match(runtime.memory.read('REPOS.md'), /be-flow/);
      assert.match(runtime.memory.read('REPOS.md'), /biz\.incentive\.flow/);
      assert.equal(
        runtime.router.route({ alert_service: 'biz.incentive.flow' })?.service.id,
        'be-flow',
        'live S2 RepoRouter immediately routes the newly bound alert_service',
      );

      // 1-click Undo reverts BOTH REPOS.md AND live router!
      const bindLedgerId = t3.assistant_message.memory_undo_entries?.[0]?.ledger_id;
      assert.ok(bindLedgerId);
      const undoBind = await runtime.executor.undo(bindLedgerId!);
      assert.equal(undoBind.ok, true);
      assert.equal(runtime.router.route({ alert_service: 'biz.incentive.flow' }), null);

      // Case 4: "把刚才张三在群里问的事回一下" -> <=5-line reply card with real message_id & human chat name (zero raw oc_xxx)
      const t4 = await runtime.twin.chat({ text: '把刚才张三在群里问的事回一下', via: 'web' });
      assert.equal(t4.ok, true);
      assert.equal(t4.cards.length, 1);
      const replyCard = t4.cards[0]!;
      assert.equal(replyCard.lines.length <= 5, true);
      assert.equal(replyCard.detail.message_id, 'om_zhangsan_99');
      assert.equal(replyCard.detail.chat_name, '激励核心群');
      assert.equal(replyCard.lines.some((l) => l.includes('oc_incentive_core')), false);
      assert.equal(replyCard.lines.some((l) => l.includes('激励核心群')), true);
    } finally {
      await runtime.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P0-3: runs built-in morning-focus/evening-closeout routines, isolates NO_OP silence, surfaces findings & never blocks foreground turns', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'spy-p03-'));
    const feishuPushes: string[] = [];
    const feishuCards: Card[] = [];
    let releaseSlowRoutine: (() => void) | null = null;

    const mockCodex = {
      async exec<T = unknown>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        if (opts.prompt.includes('【定时主动巡检·早间聚焦】')) {
          return { ok: true, threadId: null, output: null, rawText: 'NO_OP' };
        }
        if (opts.prompt.includes('【定时主动巡检·留痕巡检】')) {
          return { ok: true, threadId: null, output: null, rawText: 'NO_OP' };
        }
        if (opts.prompt.includes('【定时主动巡检·风险巡检】')) {
          return {
            ok: true,
            threadId: null,
            output: null,
            rawText:
              '发现 1 条老板催促消息未回，已起草回复。\n<twin_action>{"kind":"propose_reply","chat_id":"oc_boss_1","chat_name":"核心群","message_id":"om_boss_1","draft":"下午 3 点前发出复盘文档。","summary":"回复老板复盘时间"}</twin_action>',
          };
        }
        if (opts.prompt.includes('【定时主动巡检·慢速巡检】')) {
          await new Promise<void>((resolve) => {
            releaseSlowRoutine = resolve;
          });
          return { ok: true, threadId: null, output: null, rawText: 'NO_OP' };
        }
        return { ok: true, threadId: 'th_fg_1', output: null, rawText: '前台回复完成' };
      },
      async resume<T = unknown>(): Promise<CodexExecResult<T>> {
        return { ok: true, threadId: 'th_fg_1', output: null, rawText: '前台继续回复' };
      },
    };

    const runtime = createSpyRuntime({
      stateDir: join(tmp, 'state'),
      acquireLock: false,
      codexRunner: mockCodex,
      notifier: {
        sendInterruptCard: async () => ({ messageId: 'om_int' }),
        patchCard: async () => true,
        sendWatchNudge: async () => true,
        sendDigestMessage: async () => true,
        sendTwinReply: async (text) => {
          feishuPushes.push(text);
          return { messageId: 'om_r_1' };
        },
        sendCardToChat: async (card) => {
          feishuCards.push(card);
          return { messageId: 'om_rc_1' };
        },
      },
    });

    try {
      // 1. Silent NO_OP routine writes NOTHING to twin:chief and pushes NOTHING to Feishu
      const silentRes = await runtime.twin.runRoutine({
        id: 'morning-focus',
        title: '早间聚焦',
        schedule: 'workday@09:30',
        instruction: '巡检今日重点',
        enabled: true,
        silentWhenEmpty: true,
      });
      assert.equal(silentRes.silent, true);
      assert.equal(silentRes.surfaced, false);
      assert.equal(runtime.db.listTwinMessages('twin:chief', 20).length, 0);
      assert.equal(feishuPushes.length, 0);

      // 2. Non-silent NO_OP routine creates ONLY 1 digest FYI card, still zero twin:chief pollution!
      const fyiRes = await runtime.twin.runRoutine({
        id: 'fyi-check',
        title: '留痕巡检',
        schedule: 'daily@12:00',
        instruction: '确认告警清零',
        enabled: true,
        silentWhenEmpty: false,
      });
      assert.equal(fyiRes.silent, true);
      assert.equal(fyiRes.cards.length, 1);
      assert.equal(fyiRes.cards[0]!.channel, 'digest');
      assert.equal(runtime.db.listTwinMessages('twin:chief', 20).length, 0);
      assert.equal(feishuPushes.length, 0);

      // 3. Substantive routine finding surfaces into twin:chief (via='routine') AND pushes to Feishu 1v1 + card!
      const hitRes = await runtime.twin.runRoutine({
        id: 'risk-check',
        title: '风险巡检',
        schedule: 'workday@14:00',
        instruction: '查老板未回消息',
        enabled: true,
        silentWhenEmpty: true,
      });
      assert.equal(hitRes.surfaced, true);
      assert.equal(hitRes.cards.length, 1);
      const chiefMsgs = runtime.db.listTwinMessages('twin:chief', 20);
      assert.equal(chiefMsgs.length, 1);
      assert.equal(chiefMsgs[0]!.via, 'routine');
      assert.match(chiefMsgs[0]!.content, /【主动巡检·风险巡检】/);
      assert.equal(feishuPushes.length, 1);
      assert.equal(feishuCards.length, 1);

      // 4. Slow background routine NEVER blocks foreground twin.chat()!
      let slowDone = false;
      const slowPromise = runtime.twin
        .runRoutine({
          id: 'slow-check',
          title: '慢速巡检',
          schedule: 'daily@15:00',
          instruction: '慢速检查',
          enabled: true,
          silentWhenEmpty: true,
        })
        .then((r) => {
          slowDone = true;
          return r;
        });

      // Wait one tick so slowRoutine enters codex.exec
      await new Promise((r) => setTimeout(r, 10));
      const fgRes = await runtime.twin.chat({ text: '记住：不阻塞前台验证', via: 'web' });
      assert.equal(fgRes.ok, true);
      assert.equal(slowDone, false, 'foreground turn finished while slow routine is still in-flight');
      (releaseSlowRoutine as (() => void) | null)?.();
      await slowPromise;
      assert.equal(slowDone, true);

      // 5. ClockSensor executes built-in `morning-focus` and `evening-closeout` (no longer skipped!)
      const firedIds: string[] = [];
      const cursors = new Map<string, string>();
      const clockAtMorning = new ClockSensor({
        triggers: defaultTriggersConfig(),
        cmd: { async run() { return { code: 0, stdout: '{}', stderr: '' }; } },
        now: () => new Date('2026-12-01T09:35:00+08:00').getTime(), // Tuesday 09:35
        ports: {
          getCursor: (k) => cursors.get(k) ?? null,
          setCursor: (k, v) => { cursors.set(k, v); },
          listWaits: () => [],
          updateWaitNudged: () => {},
          deleteWait: () => {},
          getCardByJobId: () => null,
          upsertCard: (c) => c as unknown as Card,
          collapseCard: () => {},
          markJobState: () => {},
          listOpenMeegoCards: () => [],
          getPendingStyleDiffs: () => null,
          formatEveningLedger: () => '',
          onMeetingPreload: async () => {},
          onDigestSlot: async () => {},
          listRoutines: () => [
            {
              id: 'morning-focus',
              title: '早间聚焦',
              schedule: 'workday@09:30',
              instruction: '查今日重点',
              enabled: true,
              silentWhenEmpty: true,
            },
          ],
          onRoutineDue: async (r) => {
            firedIds.push(r.id);
          },
        },
      });
      await clockAtMorning.tick();
      assert.deepEqual(firedIds, ['morning-focus'], 'built-in morning-focus is executed by ClockSensor');
    } finally {
      await runtime.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P0-4: parses non-text Feishu messages, expands merge_forward, falls back to text ack & routes natural-language answer_card into S5 Grill', async () => {
    // 1. Non-text message types are NEVER dropped by extractWsDirectMessage
    const imgDm = extractWsDirectMessage({
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_u1' } },
        message: {
          message_id: 'om_img_1',
          chat_id: 'oc_p2p_1',
          chat_type: 'p2p',
          message_type: 'image',
          content: JSON.stringify({ image_key: 'img_v3_abc' }),
        },
      },
    });
    assert.ok(imgDm);
    assert.match(imgDm!.text, /\[图片:img_v3_abc\]/);

    const cardPreview = formatFeishuContentPreview(
      'interactive',
      JSON.stringify({ header: { title: { content: '发布审批单' } }, elements: [[{ text: '请确认放量' }]] }),
    );
    assert.match(cardPreview, /发布审批单/);
    assert.match(cardPreview, /请确认放量/);

    const sharePreview = formatFeishuContentPreview('share_chat', JSON.stringify({ chat_id: 'oc_99', name: '支付核心群' }));
    assert.match(sharePreview, /支付核心群/);

    // 2. Live runtime: fallback ack when reaction fails + merge_forward sub-message expansion + natural-language answer_card
    const tmp = mkdtempSync(join(tmpdir(), 'spy-p04-'));
    const feishuReplies: string[] = [];
    const seenPrompts: string[] = [];
    let grillRound = 0;

    const mockCodex = {
      async exec<T = unknown>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
        seenPrompts.push(opts.prompt);
        if (opts.prompt.includes('把刚才转的聊天') || opts.prompt.includes('合并转发消息')) {
          return {
            ok: true,
            threadId: 'th_p04_1',
            output: null,
            rawText: '已读完合并转发的 2 条记录：王五报了支付超时，赵六确认在 boe 可复现。',
          };
        }
        if (opts.prompt.includes('用 boe 泳道吧')) {
          return {
            ok: true,
            threadId: 'th_p04_1',
            output: null,
            rawText:
              '好，已按 boe 泳道推进该需求。\n<twin_action>{"kind":"answer_card","text":"用 boe 泳道吧"}</twin_action>',
          };
        }
        // S5 Spec Grill rounds
        if (opts.outputSchemaPath?.includes('grill')) {
          grillRound += 1;
          if (grillRound === 1) {
            return {
              ok: true,
              threadId: 'th_spec_1',
              output: {
                done: false,
                questions: [
                  {
                    id: 'q_env',
                    q: '验证环境用哪个泳道？',
                    why: '需要确定联调泳道',
                    recommended: 'prod_canary',
                  },
                ],
                assumptions: [],
              } as unknown as T,
              rawText: '{}',
            };
          }
          return {
            ok: true,
            threadId: 'th_spec_1',
            output: {
              done: true,
              questions: [],
              assumptions: ['使用用户指定的 boe 泳道'],
            } as unknown as T,
            rawText: '{}',
          };
        }
        if (opts.outputSchemaPath?.includes('spec')) {
          return {
            ok: true,
            threadId: 'th_spec_1',
            output: {
              title: '支付泳道切换',
              summary: '基于 boe 泳道完成验证方案',
              seams: ['config'],
              spec_markdown: '# Spec\n- 泳道：boe',
              tickets: [
                {
                  id: 't1',
                  title: '更新配置',
                  description: '配置 boe 泳道参数',
                  service_id: 'svc-a',
                  seam: 'config',
                },
              ],
            } as unknown as T,
            rawText: '{}',
          };
        }
        return { ok: true, threadId: 'th_p04_1', output: null, rawText: '已处理' };
      },
      async resume<T = unknown>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
        seenPrompts.push(opts.prompt);
        if (opts.prompt.includes('用 boe 泳道吧') && opts.threadId === 'th_p04_1') {
          return {
            ok: true,
            threadId: 'th_p04_1',
            output: null,
            rawText:
              '好，已将你的答复提交给需求卡片。\n<twin_action>{"kind":"answer_card","text":"用 boe 泳道吧"}</twin_action>',
          };
        }
        if (opts.threadId === 'th_spec_1') {
          if (opts.outputSchemaPath?.includes('grill')) {
            return {
              ok: true,
              threadId: 'th_spec_1',
              output: {
                done: true,
                questions: [],
                assumptions: ['确认用 boe 泳道'],
              } as unknown as T,
              rawText: '{}',
            };
          }
          if (opts.outputSchemaPath?.includes('spec')) {
            return {
              ok: true,
              threadId: 'th_spec_1',
              output: {
                title: '支付泳道切换',
                summary: '按 boe 泳道生成规格',
                seams: ['config'],
                spec_markdown: '# Spec\n- 泳道：boe',
                tickets: [
                  {
                    id: 't1',
                    title: '配置 boe 泳道',
                    description: '落盘 boe 泳道配置',
                    service_id: 'svc-a',
                    seam: 'config',
                  },
                ],
              } as unknown as T,
              rawText: '{}',
            };
          }
        }
        return { ok: true, threadId: opts.threadId, output: null, rawText: 'ok' };
      },
    };

    const runtime = createSpyRuntime({
      stateDir: join(tmp, 'state'),
      acquireLock: false,
      codexRunner: mockCodex,
      notifier: {
        sendInterruptCard: async () => ({ messageId: 'om_int_4' }),
        patchCard: async () => true,
        sendWatchNudge: async () => true,
        sendDigestMessage: async () => true,
        addMessageReaction: async () => false, // Force fallback text ack!
        getMessageDetail: async (mid) => {
          if (mid === 'om_mf_1') {
            return [
              { message_id: 'om_mf_1', msg_type: 'merge_forward', body: { content: 'Merged and Forwarded Message' } },
              {
                message_id: 'om_mf_sub1',
                msg_type: 'text',
                sender: { sender_name: '王五' },
                body: { content: JSON.stringify({ text: '支付回调出现 504 超时' }) },
              },
              {
                message_id: 'om_mf_sub2',
                msg_type: 'text',
                sender: { sender_name: '赵六' },
                body: { content: JSON.stringify({ text: '在 boe 环境稳定复现' }) },
              },
            ];
          }
          return null;
        },
        sendTwinReply: async (text) => {
          feishuReplies.push(text);
          return { messageId: `om_rep_${feishuReplies.length}` };
        },
        sendCardToChat: async () => ({ messageId: 'om_c_4' }),
      },
    });

    try {
      // 2a. Merge-forward DM triggers fallback ack ('收到，我查一下…') AND passes expanded sub-messages to TwinAgent
      await runtime.larkWsSensor.handleIncomingMessage({
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_4' } },
          message: {
            message_id: 'om_mf_1',
            chat_id: 'oc_p2p_4',
            chat_type: 'p2p',
            message_type: 'merge_forward',
            content: 'Merged and Forwarded Message',
          },
        },
      });
      assert.equal(feishuReplies[0], '收到，我查一下…', 'falls back to concise text ack when reaction fails');
      assert.match(feishuReplies[1] ?? '', /支付超时/);
      assert.equal(
        seenPrompts.some((p) => p.includes('王五：支付回调出现 504 超时') && p.includes('赵六：在 boe 环境稳定复现')),
        true,
        'merge_forward child messages are expanded before calling TwinAgent',
      );

      // 2b. Natural-language reply via `answer_card` advances an open S5 Grill ask card!
      const startedSpec = await runtime.specRunner.start({
        title: '支付泳道切换',
        description: '支持动态选择联调泳道',
      });
      const askCard = runtime.cards.get(startedSpec.thread_key);
      assert.equal(askCard?.type, 'choose');
      assert.equal(askCard?.detail.questions?.length, 1);

      const ansTurn = await runtime.twin.chat({ text: '用 boe 泳道吧', via: 'web' });
      assert.equal(ansTurn.ok, true);
      await runtime.flushPending();

      const updatedSpecCard = runtime.cards.get(startedSpec.thread_key);
      assert.equal(
        updatedSpecCard?.detail.spec_stage,
        'spec_review',
        'natural-language answer_card completes Grill and advances Spec card to spec_review',
      );
      assert.match(updatedSpecCard?.detail.spec_markdown ?? '', /boe/);
    } finally {
      await runtime.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P1-5 & P1-6: injects cross-turn deltas, distills style rules from draft diffs, suggests mute after 3 S1 dismissals & formats human job titles', async () => {
    // 1. Style diff synthesis extracts concrete rules across multiple daily draft diffs
    const rules = synthesizeStyleRulesFromDiffs([
      { original: '您好，请问这个问题方便您今天确认一下吗？谢谢！', edited: '这个问题今天确认下' },
      { original: '麻烦您帮忙看一下 PR，感谢。', edited: '看下这个 PR' },
    ]);
    assert.equal(rules.length >= 2, true);
    assert.equal(rules.some((r) => r.includes('客套') || r.includes('您') || r.includes('精简')), true);

    // 2. Human-readable job display titles (zero raw oc_xxx / opaque scenario IDs)
    const fakeJob: JobRecord = {
      id: 's3_999',
      scenario: 's3_meego',
      fp: null,
      thread_key: 'meego:999',
      service: 'be-flow',
      worktree: null,
      state: 'running',
      round: 1,
      codex_thread: null,
      heartbeat_at: Date.now(),
      result: { display_title: '修 Meego#999（be-flow）' },
      created_at: Date.now(),
    };
    assert.equal(formatJobDisplayTitle(fakeJob), '修 Meego#999（be-flow）');
    assert.equal(
      formatJobDisplayTitle({ ...fakeJob, scenario: 's1_reply', thread_key: 'feishu:oc_secret_raw', result: {} }),
      '起草飞书回复',
    );

    const tmp = mkdtempSync(join(tmpdir(), 'spy-p15-'));
    const resumePrompts: string[] = [];
    const runtime = createSpyRuntime({
      stateDir: join(tmp, 'state'),
      acquireLock: false,
      codexRunner: {
        async exec<T = unknown>(): Promise<CodexExecResult<T>> {
          return { ok: true, threadId: 'th_p15_1', output: null, rawText: '第一轮完成' };
        },
        async resume<T = unknown>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
          resumePrompts.push(opts.prompt);
          return { ok: true, threadId: 'th_p15_1', output: null, rawText: '第二轮完成' };
        },
      },
    });

    try {
      // Turn 1 initializes persistent thread + memory snapshot watermark
      await runtime.twin.chat({ text: '先打个招呼看看状态', via: 'web' });

      // Between turns:
      // (a) External edit to MEMORY.md (simulating Web Memory tab edit)
      runtime.memory.appendBullet('MEMORY.md', '周五下午固定做压测演练');
      // (b) Completed background job
      runtime.db.createJob({
        id: 'job_bg_done_1',
        scenario: 's6_steward',
        fp: null,
        thread_key: 'steward:job_bg_done_1',
        service: null,
        worktree: null,
        state: 'done',
        round: 1,
        codex_thread: null,
        heartbeat_at: Date.now() + 50,
        result: { display_title: 'E2E 管家：双十一压测', summary: '拆解 4 个子任务' },
        created_at: Date.now() + 10,
      });
      // (c) Executed decision card in Sent Ledger
      const sampleCard = await runtime.cards.upsert({
        thread_key: 'twin:note:1',
        type: 'ready',
        channel: 'decide',
        lines: ['测试审批卡'],
        buttons: [{ id: 'dismiss', label: '知道了', primary: true, action: 'dismiss' }],
        detail: { display_title: '测试审批卡' },
      });
      await runtime.executor.execute({
        thread_key: sampleCard.thread_key,
        choice: 'dismiss',
        payload_sha: sampleCard.payload_sha,
        via: 'web',
      });

      // Turn 2 resume prompt MUST carry `## 自上一轮以来的变化` with all 3 signals!
      await runtime.twin.chat({ text: '刚才后台有啥新变化？', via: 'web' });
      assert.equal(resumePrompts.length, 1);
      assert.match(resumePrompts[0]!, /## 自上一轮以来的变化/);
      assert.match(resumePrompts[0]!, /周五下午固定做压测演练/);
      assert.match(resumePrompts[0]!, /E2E 管家：双十一压测/);
      assert.match(resumePrompts[0]!, /\[账本\/ok\]/);

      // 3. Dismissing S1 cards for the same chat 3 times triggers a mute suggestion card (`twin:suggest_mute:*`)!
      runtime.memory.registerLabel('oc_noisy_group', '闲聊灌水群');
      for (let i = 1; i <= 3; i++) {
        const s1Card = await runtime.cards.upsert({
          thread_key: `feishu:oc_noisy_group:${i}`,
          type: 'ready',
          channel: 'decide',
          lines: [`【闲聊灌水群】消息 ${i}`, '拟回：收到'],
          buttons: [{ id: 'dismiss', label: '不用回', action: 'dismiss' }],
          detail: {
            scenario: 's1_reply',
            chat_id: 'oc_noisy_group',
            chat_name: '闲聊灌水群',
          },
        });
        const dRes = await runtime.executor.execute({
          thread_key: s1Card.thread_key,
          choice: 'dismiss',
          payload_sha: s1Card.payload_sha,
          via: 'web',
        });
        assert.equal(dRes.ok, true);
      }

      const suggestCard = runtime.cards.get('twin:suggest_mute:oc_noisy_group');
      assert.ok(suggestCard, '3 S1 dismissals for same chat triggers mute suggestion card');
      assert.equal(suggestCard!.lines.length <= 5, true);
      assert.match(suggestCard!.lines[0]!, /闲聊灌水群/);

      // Approving mute suggestion card writes [muted] to CONTACTS.md and is 1-click undoable!
      const muteExec = await runtime.executor.execute({
        thread_key: suggestCard!.thread_key,
        choice: 'mute_chat',
        payload_sha: suggestCard!.payload_sha,
        via: 'web',
      });
      assert.equal(muteExec.ok, true);
      assert.match(runtime.memory.read('CONTACTS.md'), /\[muted\] oc_noisy_group/);

      // 4. Evening 18:00 style proposal card writes distilled rules into SOUL.md with 1-click Undo!
      runtime.db.recordStyleDiff(
        'twin:reply:om_s1',
        '您好，请问今天方便确认一下方案吗？谢谢！',
        '今天确认下方案',
      );
      runtime.db.recordStyleDiff(
        'twin:reply:om_s2',
        '麻烦您帮忙看下这个单测，感谢。',
        '看下这个单测',
      );
      const eveningClock = new ClockSensor({
        triggers: defaultTriggersConfig(),
        cmd: { async run() { return { code: 0, stdout: '{}', stderr: '' }; } },
        now: () => new Date('2026-12-01T18:05:00+08:00').getTime(),
        ports: {
          getCursor: () => null,
          setCursor: () => {},
          listWaits: () => [],
          updateWaitNudged: () => {},
          deleteWait: () => {},
          getCardByJobId: () => null,
          upsertCard: (c) => runtime.cards.upsertSync(c),
          collapseCard: () => {},
          markJobState: () => {},
          listOpenMeegoCards: () => [],
          getPendingStyleDiffs: () => {
            const diffs = runtime.db.listStyleDiffs(0, 20);
            return {
              count: diffs.length,
              samples: diffs.map((d) => ({ original: d.original_draft, edited: d.edited_draft })),
            };
          },
          formatEveningLedger: () => '今日静默处理 5 项',
          onMeetingPreload: async () => {},
          onDigestSlot: async () => {},
        },
      });
      await eveningClock.tick();
      const styleCard = runtime.cards.get('style:2026-12-01');
      assert.ok(styleCard, '18:00 clock emits style evolution proposal card');
      const soulBefore = runtime.memory.read('SOUL.md');
      const applyStyle = await runtime.executor.execute({
        thread_key: styleCard!.thread_key,
        choice: 'apply_style',
        payload_sha: styleCard!.payload_sha,
        via: 'web',
      });
      assert.equal(applyStyle.ok, true);
      const soulAfter = runtime.memory.read('SOUL.md');
      assert.notEqual(soulAfter, soulBefore);
      assert.match(soulAfter, /客套|精简|您/);
      const undoStyle = await runtime.executor.undo(applyStyle.ledger_id);
      assert.equal(undoStyle.ok, true);
      assert.equal(runtime.memory.read('SOUL.md'), soulBefore);
    } finally {
      await runtime.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Review #8 regressions: Sentinel bypass hardening, 15m routine window & non-blocking tick, Feishu single-send dedup, natural_answer no style pollution, routine failure safety, in-flight watermark, S1 streak reset & empty bind_repo guard', async () => {
    // 1. Routine window tightened to +15m (does NOT fire at Wednesday 10:00 for 09:30 routine!)
    const wed0945 = new Date('2026-12-02T09:45:00+08:00').getTime();
    const wed0946 = new Date('2026-12-02T09:46:00+08:00').getTime();
    const wed1000 = new Date('2026-12-02T10:00:00+08:00').getTime();
    assert.equal(isRoutineDueAt('weekday@09:30', wed0945).due, true);
    assert.equal(isRoutineDueAt('weekday@09:30', wed0946).due, false);
    assert.equal(isRoutineDueAt('weekday@09:30', wed1000).due, false);

    // 2. Sentinel write-bypass regressions (unit + real executable PATH shim!)
    assert.equal(classifyCliWriteAttempt('git', ['-v']).blocked, false);
    assert.equal(classifyCliWriteAttempt('git', ['--version']).blocked, false);
    assert.equal(classifyCliWriteAttempt('git', ['push', '-v', 'origin', 'main']).blocked, true);
    assert.equal(classifyCliWriteAttempt('git', ['-C', '/repo', 'commit', '-v', '-m', 'x']).blocked, true);
    assert.equal(
      classifyCliWriteAttempt('lark-cli', ['--profile', 'default', 'im', '+messages-send', '--chat-id', 'oc_1', '--text', 'hi']).blocked,
      true,
    );
    assert.equal(
      classifyCliWriteAttempt('lark-cli', ['--as', 'user', 'im', '+messages-reply', '--message-id', 'om_1', '--text', 'yo']).blocked,
      true,
    );
    assert.equal(
      classifyCliWriteAttempt('lark-cli', ['api', 'POST', '/open-apis/im/v1/messages', '--data', '{}']).blocked,
      true,
    );
    assert.equal(
      classifyCliWriteAttempt('lark-cli', ['api', '-X', 'DELETE', '/open-apis/im/v1/messages/om_1']).blocked,
      true,
    );
    assert.equal(classifyCliWriteAttempt('lark-cli', ['api', 'GET', '/open-apis/im/v1/chats']).blocked, false);
    assert.equal(classifyCliWriteAttempt('gh', ['api', '-X', 'POST', '/repos/a/b/issues']).blocked, true);
    assert.equal(classifyCliWriteAttempt('gh', ['api', '/repos/a/b/issues', '-f', 'title=x']).blocked, true);
    assert.equal(classifyCliWriteAttempt('gh', ['api', '/repos/a/b/issues', '--raw-field', 'body=hi']).blocked, true);
    assert.equal(classifyCliWriteAttempt('gh', ['api', '/repos/a/b/issues', '--input', 'body.json']).blocked, true);
    assert.equal(classifyCliWriteAttempt('gh', ['api', '/repos/a/b/pulls']).blocked, false);

    const tmp = mkdtempSync(join(tmpdir(), 'spy-r8-reg-'));
    try {
      // Verify real PATH shims block these 3 bypass vectors with exit 42
      const realBin = join(tmp, 'real-bin');
      mkdirSync(realBin, { recursive: true });
      for (const binName of ['git', 'lark-cli', 'gh']) {
        const p = join(realBin, binName);
        writeFileSync(p, '#!/bin/sh\necho "REAL_RAN:$*"\n', 'utf8');
        chmodSync(p, 0o755);
      }
      const shim = new SentinelShimManager(join(tmp, 'shim-state'));
      const propFile = join(tmp, 'props.jsonl');
      const guardedEnv = { ...process.env, ...shim.buildGuardedEnv(propFile, `${realBin}:/usr/bin:/bin`) };
      assert.equal(spawnSync(join(shim.binDir, 'git'), ['push', '-v', 'origin', 'main'], { env: guardedEnv }).status, 42);
      assert.equal(
        spawnSync(join(shim.binDir, 'lark-cli'), ['--profile', 'default', 'im', '+messages-send', '--chat-id', 'oc_1', '--text', 'x'], { env: guardedEnv }).status,
        42,
      );
      assert.equal(
        spawnSync(join(shim.binDir, 'gh'), ['api', '/repos/a/b/issues', '-f', 'title=x'], { env: guardedEnv }).status,
        42,
      );

      // 3. Full runtime checks:
      //    - Feishu 1v1 spawn_spec sends card ONCE (no double-send race!)
      //    - Routine failure with silentWhenEmpty=false NEVER creates a false "无实质风险" FYI card
      //    - In-flight events during Codex thinking are preserved on next turn watermark
      //    - natural_answer on S3 card with original_draft NEVER pollutes style_diffs
      //    - S1 dismiss streak resets on successful send
      //    - bind_repo with no target context refuses empty REPOS.md write
      //    - memory.write('CONTACTS.md', ...) immediately refreshes label cache
      const repos = defaultReposConfig();
      repos.services.push({
        id: 'be-flow',
        repo: join(tmp, 'be-flow'),
        match: { keywords: ['flow'] },
        test_cmd: 'npm test',
        focused_test_cmd: 'npm test',
      });
      const sentFeishuCardKeys: string[] = [];
      let releaseThinkingTurn: (() => void) | null = null;
      const seenResumePrompts: string[] = [];

      const runtime = createSpyRuntime({
        stateDir: join(tmp, 'rt-state'),
        acquireLock: false,
        selfUserId: 'ou_self_r8',
        freshness: { hasHumanReply: async () => ({ status: 'fresh' }) },
        repos,
        commandRunner: {
          async run(cmd, args) {
            if (cmd === 'lark-cli' && args.includes('+messages-reply')) {
              return { code: 0, stdout: JSON.stringify({ ok: true, data: { message_id: 'om_sent_ok' } }), stderr: '' };
            }
            return { code: 0, stdout: '{"ok":true,"data":{"items":[]}}', stderr: '' };
          },
        },
        codexRunner: {
          async exec<T = unknown>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
            if (opts.prompt.includes('失败巡检')) {
              return { ok: false, threadId: null, output: null, rawText: '', error: 'codex_timeout' };
            }
            if (opts.prompt.includes('慢思考测试')) {
              await new Promise<void>((r) => {
                releaseThinkingTurn = r;
              });
              return { ok: true, threadId: 'th_r8_1', output: null, rawText: '第一轮慢思考完成' };
            }
            if (opts.outputSchemaPath?.includes('grill')) {
              return {
                ok: true,
                threadId: 'th_spec_r8',
                output: {
                  done: false,
                  questions: [{ id: 'q1', q: '确认泳道？', why: '联调', recommended: 'boe' }],
                  assumptions: [],
                } as unknown as T,
                rawText: '{}',
              };
            }
            if (opts.prompt.includes('拉起防重卡需求')) {
              return {
                ok: true,
                threadId: 'th_r8_1',
                output: null,
                rawText:
                  '好，已启动需求澄清。\n<twin_action>{"kind":"spawn_spec","title":"防重卡验证"}</twin_action>',
              };
            }
            return { ok: true, threadId: 'th_r8_1', output: null, rawText: 'ok' };
          },
          async resume<T = unknown>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
            seenResumePrompts.push(opts.prompt);
            if (opts.prompt.includes('空绑定仓')) {
              return {
                ok: true,
                threadId: 'th_r8_1',
                output: null,
                rawText: '尝试绑定。\n<twin_action>{"kind":"bind_repo","repo_name":"be-flow"}</twin_action>',
              };
            }
            if (opts.prompt.includes('拉起防重卡需求')) {
              return {
                ok: true,
                threadId: 'th_r8_1',
                output: null,
                rawText:
                  '好，已启动需求澄清。\n<twin_action>{"kind":"spawn_spec","title":"防重卡验证"}</twin_action>',
              };
            }
            return { ok: true, threadId: opts.threadId, output: null, rawText: '续聊完成' };
          },
        },
        notifier: {
          sendInterruptCard: async () => ({ messageId: 'om_int_r8' }),
          patchCard: async () => true,
          sendWatchNudge: async () => true,
          sendDigestMessage: async () => true,
          addMessageReaction: async () => true,
          sendTwinReply: async () => ({ messageId: 'om_txt_r8' }),
          sendCardToChat: async (card) => {
            // Simulate async network latency to expose any double-send race
            await new Promise((r) => setTimeout(r, 20));
            sentFeishuCardKeys.push(card.thread_key);
            return { messageId: `om_card_${sentFeishuCardKeys.length}` };
          },
        },
      });

      try {
        // 3a. Routine failure with silentWhenEmpty=false MUST NOT emit false "无实质风险" FYI card!
        const failedRoutine = await runtime.twin.runRoutine({
          id: 'fail-check',
          title: '失败巡检',
          schedule: 'daily@11:00',
          instruction: '检查失败场景',
          enabled: true,
          silentWhenEmpty: false,
        });
        assert.equal(failedRoutine.ok, false);
        assert.equal(failedRoutine.cards.length, 0);
        assert.equal(
          runtime.cards.list().some((c) => c.thread_key.startsWith('routine:fyi:fail-check')),
          false,
        );

        // 3b. Events occurring WHILE Turn 1 Codex is thinking MUST surface in Turn 2 prompt!
        const slowTurnPromise = runtime.twin.chat({ text: '慢思考测试', via: 'web' });
        await new Promise((r) => setTimeout(r, 15));
        // Mutate memory + complete a job + execute a card WHILE Codex is still thinking!
        runtime.memory.appendBullet('MEMORY.md', '思考期间新增的偏好规则');
        runtime.db.createJob({
          id: 'job_during_think',
          scenario: 's6_steward',
          fp: null,
          thread_key: 'steward:during_think',
          service: null,
          worktree: null,
          state: 'done',
          round: 1,
          codex_thread: null,
          heartbeat_at: Date.now() + 20,
          result: { display_title: '思考期间完成的后台任务', summary: '产出方案' },
          created_at: Date.now() + 10,
        });
        (releaseThinkingTurn as (() => void) | null)?.();
        await slowTurnPromise;

        await runtime.twin.chat({ text: '刚才我改了啥？', via: 'web' });
        assert.equal(seenResumePrompts.length, 1);
        assert.match(seenResumePrompts[0]!, /思考期间新增的偏好规则/);
        assert.match(seenResumePrompts[0]!, /思考期间完成的后台任务/);

        // 3c. Feishu 1v1 spawn_spec sends the Grill card EXACTLY ONCE (no concurrent double-send!)
        await runtime.twin.chat({
          text: '拉起防重卡需求',
          via: 'feishu',
          feishuChatId: 'oc_p2p_r8',
          feishuReplyToMsgId: 'om_dm_r8',
        });
        await runtime.flushPending();
        const specSentCount = sentFeishuCardKeys.filter((k) => k.startsWith('spec:')).length;
        assert.equal(specSentCount, 1, 'Feishu 1v1 Spec card is pushed exactly once without concurrent double-send');

        // 3d. Empty bind_repo (no recent SOC alert, no explicit target) refuses to write empty line to REPOS.md!
        const reposBeforeEmptyBind = runtime.memory.read('REPOS.md');
        const emptyBindTurn = await runtime.twin.chat({ text: '空绑定仓', via: 'web' });
        assert.equal(runtime.memory.read('REPOS.md'), reposBeforeEmptyBind);
        assert.match(emptyBindTurn.assistant_message.content, /未找到可绑定/);

        // 3e. natural_answer with edits.draft on card carrying original_draft MUST NOT pollute style_diffs!
        const s3Card = await runtime.cards.upsert({
          thread_key: 'meego:style_guard_1',
          job_id: 'job_s3_style_1',
          type: 'ask',
          channel: 'decide',
          lines: ['【Meego】需要补充复现路径'],
          buttons: [{ id: 'dismiss', label: '忽略', action: 'dismiss' }],
          detail: {
            scenario: 's3_meego',
            original_draft: '请问复现步骤是什么？',
            draft: '请问复现步骤是什么？',
          },
        });
        await runtime.executor.execute({
          thread_key: s3Card.thread_key,
          choice: 'dismiss',
          payload_sha: s3Card.payload_sha,
          edits: { draft: '复现路径是 boe 泳道点结算' },
          via: 'web',
        });
        assert.equal(
          runtime.db.listStyleDiffs(0, 20).filter((d) => d.thread_key === 'meego:style_guard_1').length,
          0,
          'non-Feishu-send execution never pollutes style_diffs',
        );

        // 3f. S1 dismiss streak resets when user sends a reply in that chat (truly consecutive!)
        for (let i = 1; i <= 2; i++) {
          const c = await runtime.cards.upsert({
            thread_key: `feishu:oc_streak_chat:d${i}`,
            type: 'ready',
            channel: 'decide',
            lines: [`消息 ${i}`],
            buttons: [{ id: 'dismiss', label: '忽略', action: 'dismiss' }],
            detail: { scenario: 's1_reply', chat_id: 'oc_streak_chat' },
          });
          await runtime.executor.execute({ thread_key: c.thread_key, choice: 'dismiss', payload_sha: c.payload_sha, via: 'web' });
        }
        // User sends a reply -> resets consecutive dismiss count to 0!
        const sendCard = await runtime.cards.upsert({
          thread_key: 'feishu:oc_streak_chat:send1',
          type: 'ready',
          channel: 'decide',
          lines: ['重要消息'],
          buttons: [
            {
              id: 'send',
              label: '发送',
              primary: true,
              ops: [{ op: 'feishu.reply', params: { chat_id: 'oc_streak_chat', message_id: 'om_s1_1', text: '收到' } }],
            },
          ],
          detail: { scenario: 's1_reply', chat_id: 'oc_streak_chat', message_id: 'om_s1_1' },
        });
        const sendRes = await runtime.executor.execute({
          thread_key: sendCard.thread_key,
          choice: 'send',
          payload_sha: sendCard.payload_sha,
          via: 'web',
        });
        assert.equal(sendRes.ok, true);
        // 2 more dismissals should NOT trigger mute suggestion yet (count = 2 < 3)
        for (let i = 3; i <= 4; i++) {
          const c = await runtime.cards.upsert({
            thread_key: `feishu:oc_streak_chat:d${i}`,
            type: 'ready',
            channel: 'decide',
            lines: [`消息 ${i}`],
            buttons: [{ id: 'dismiss', label: '忽略', action: 'dismiss' }],
            detail: { scenario: 's1_reply', chat_id: 'oc_streak_chat' },
          });
          await runtime.executor.execute({ thread_key: c.thread_key, choice: 'dismiss', payload_sha: c.payload_sha, via: 'web' });
        }
        assert.equal(runtime.cards.get('twin:suggest_mute:oc_streak_chat'), null, 'streak reset prevents premature mute suggestion');
        // 3rd consecutive dismissal triggers it!
        const d5 = await runtime.cards.upsert({
          thread_key: 'feishu:oc_streak_chat:d5',
          type: 'ready',
          channel: 'decide',
          lines: ['消息 5'],
          buttons: [{ id: 'dismiss', label: '忽略', action: 'dismiss' }],
          detail: { scenario: 's1_reply', chat_id: 'oc_streak_chat' },
        });
        await runtime.executor.execute({ thread_key: d5.thread_key, choice: 'dismiss', payload_sha: d5.payload_sha, via: 'web' });
        assert.ok(runtime.cards.get('twin:suggest_mute:oc_streak_chat'), '3rd consecutive dismissal triggers mute suggestion');

        // 3g. memory.write('CONTACTS.md', ...) immediately refreshes label cache
        runtime.memory.write('CONTACTS.md', '# CONTACTS\n- [watched] oc_manual_edit | name=手工编辑热生效群\n');
        assert.equal(runtime.memory.resolveLabel('oc_manual_edit'), '手工编辑热生效群');
      } finally {
        await runtime.stop();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
