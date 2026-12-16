import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { EventBus } from '../src/bus.js';
import { CardStore } from '../src/cards.js';
import { defaultReposConfig, defaultTriggersConfig } from '../src/config.js';
import { SpyDb } from '../src/db.js';
import {
  DelegationEngine,
  evaluateDelegation,
  stripOutboundWatermarks,
} from '../src/delegation.js';
import { ActionExecutor } from '../src/execute.js';
import { MeetingJobRunner, MeetingRoomCoordinator } from '../src/jobs/meeting.js';
import { createSpyRuntime } from '../src/main.js';
import { MemoryManager } from '../src/memory.js';
import { FeishuNotifier, renderMatterFeishuCardJson } from '../src/notify.js';
import {
  BROWSER_HISTORY_WHITELIST_SQL,
  EngineeringPulseService,
  queryWhitelistedBrowserHistory,
} from '../src/pulse.js';
import {
  CodexAppServerRuntime,
  selectAdaptiveEffort,
} from '../src/runner/app-server.js';
import { createDefaultCommandRunner, tryParseStructuredJson } from '../src/runner/codex.js';
import { FeishuMirrorSync } from '../src/sensors/feishu-sync.js';
import { LarkWsSensor } from '../src/sensors/lark-ws.js';
import type {
  BusEvent,
  CodexExecOptions,
  CodexExecResult,
  CodexResumeOptions,
  CodexRunnerPort,
  CommandRunner,
  Matter,
  NotifierPort,
  TraceEvent,
} from '../src/types.js';

function makeMockCodex(
  handler: (prompt: string, opts: CodexExecOptions | CodexResumeOptions) => string,
): CodexRunnerPort {
  return {
    async exec<T = unknown>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
      const text = handler(opts.prompt, opts);
      opts.onEvent?.({
        type: 'item.started',
        item: { type: 'command_execution', command: 'lark-cli im +chat-messages-list --as user' },
      });
      opts.onEvent?.({
        type: 'item.completed',
        item: {
          type: 'command_execution',
          command: 'lark-cli im +chat-messages-list --as user',
          exit_code: 0,
          aggregated_output: '{"ok":true}',
        },
      });
      opts.onEvent?.({ type: 'response.output_text.delta', delta: text });
      return { ok: true, threadId: 'thr_mock_1', output: tryParseStructuredJson<T>(text), rawText: text };
    },
    async resume<T = unknown>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
      const text = handler(opts.prompt, opts);
      opts.onEvent?.({ type: 'response.output_text.delta', delta: text });
      return { ok: true, threadId: opts.threadId, output: tryParseStructuredJson<T>(text), rawText: text };
    },
  };
}

describe('Ghost Lark 2.0 Backend Engine & General Intelligence Kernel', () => {
  it('1. Unified SQLite tables, pinned #1 chief session, Matter live transclusion (seen_in_origin_at) & CODING_SOUL.md', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ghost-lark-db-'));
    try {
      const db = new SpyDb(join(tmp, 'spy.db'));
      const mem = new MemoryManager({ stateDir: tmp });
      try {
        const chief = db.getSession('chief');
        assert.ok(chief);
        assert.equal(chief.title, '🏠 主分身');
        assert.equal(chief.pinned_rank, 1000);

        // CODING_SOUL.md seeded and updatable
        assert.ok(mem.listFiles().some((f) => f.name === 'CODING_SOUL.md'));
        assert.ok(mem.read('CODING_SOUL.md').includes('CODING_SOUL'));
        const upd = mem.updateCodingSoulSummary(['偏好最小侵入式模块化改动', '改完必跑 typecheck'], '今日聚焦 Ghost Lark 引擎');
        assert.equal(upd.updated, true);
        assert.ok(mem.read('CODING_SOUL.md').includes('今日聚焦 Ghost Lark 引擎'));

        // Sessions ordering: chief #1, needs_you ahead of watching, muted last
        db.upsertSession({ session_key: 'lark:oc_muted', kind: 'lark', subkind: 'group', title: '千人大群', pinned_rank: -100, attention_state: 'muted', last_activity_at: 5000 });
        db.upsertSession({ session_key: 'lark:oc_normal', kind: 'lark', subkind: 'p2p', title: '李四', last_activity_at: 4000 });
        db.upsertSession({ session_key: 'lark:oc_vip', kind: 'lark', subkind: 'p2p', title: '张三', unread_count: 2, last_activity_at: 3000 });

        const matter = db.upsertMatter({
          id: 'mtr_transclude_1',
          origin_session_key: 'lark:oc_vip',
          origin_title: '张三',
          anchor_msg_id: 'om_1',
          kind: 'reply',
          category: 'fact',
          priority: 'briefing',
          status: 'pending_approval',
          delegation_tier_applied: 'approve',
          redline_reasons: [],
          countdown_ends_at: null,
          title: '同步灰度状态',
          judgment: '灰度已切 50%',
          confidence: 0.92,
          draft_text: '灰度已经切到 50%，指标平稳',
          original_draft_text: '灰度已经切到 50%，指标平稳',
          evidence: [],
          chain: [],
          scope_Dynamic_chips: [],
          ops: [],
          ledger_id: null,
          can_undo: false,
          seen_in_origin_at: null,
          seen_in_chief_at: null,
          resolved_via: null,
          turn_id: null,
          updated_at: 6000,
          created_at: 6000,
        });
        assert.equal(matter.seen_in_origin_at, null);

        const ordered = db.listSessions({ filter: 'all' });
        assert.equal(ordered[0]?.session_key, 'chief');
        assert.equal(ordered[1]?.session_key, 'lark:oc_vip');
        assert.equal(ordered[ordered.length - 1]?.session_key, 'lark:oc_muted');

        // Local read marks unread_count=0 and stamps seen_in_origin_at on open matters
        const readRes = db.markSessionRead('lark:oc_vip', 7000);
        assert.equal(readRes.session?.unread_count, 0);
        assert.equal(readRes.markedMatters.length, 1);
        assert.equal(db.getMatter('mtr_transclude_1')?.seen_in_origin_at, 7000);
      } finally {
        db.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('2. CodexAppServerRuntime: warm JSON-RPC stdio handshake, L0/L1/L2 TraceEvent streaming, live turn/steer, turn/interrupt, adaptive effort & local ~/.codex thread mirror', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ghost-lark-appserver-'));
    try {
      // Adaptive effort policy
      assert.equal(
        selectAdaptiveEffort({ sessionKey: 'lark:oc_1', prompt: '在吗', taskKind: 'triage' }).effort,
        'low',
      );
      const complex = selectAdaptiveEffort({
        sessionKey: 'lark:oc_1',
        prompt: '帮我用 bytedcli 排查回调 OOM 根因并看下代码 diff',
      });
      assert.equal(complex.effort, 'high');
      assert.equal(complex.summary, 'detailed');
      assert.equal(
        selectAdaptiveEffort({ sessionKey: 'codex:wt_1', prompt: '重构引擎', taskKind: 'code' }).effort,
        'xhigh',
      );

      // Seed a fake local `~/.codex/sessions/2026/11/29/rollout-disk1.jsonl`
      const codexSessionsDir = join(tmp, '.codex', 'sessions', '2026', '11', '29');
      mkdirSync(codexSessionsDir, { recursive: true });
      writeFileSync(
        join(codexSessionsDir, 'rollout-11111111-2222-3333-4444-555555555555.jsonl'),
        [
          JSON.stringify({
            type: 'session_meta',
            payload: {
              id: '11111111-2222-3333-4444-555555555555',
              cwd: '/tmp/my-repo',
              git: { branch: 'feat/ghost' },
              model: 'gpt-5.4',
              timestamp: '2026-11-29T05:00:00Z',
            },
          }),
          JSON.stringify({ type: 'user_message', payload: { role: 'user', text: '排查单测超时原因' } }),
          JSON.stringify({ type: 'agent_message', payload: { role: 'assistant', text: '已定位到定时器未 unref' } }),
        ].join('\n') + '\n',
        'utf8',
      );

      // Write a real mock `codex app-server` JSON-RPC stdio server script
      const mockServerPath = join(tmp, 'mock-codex-app-server.mjs');
      writeFileSync(
        mockServerPath,
        `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let activeTurn = null;
let finishTimer = null;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock-codex/1.0' } });
    return;
  }
  if (msg.method === 'initialized') return;
  if (msg.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { threadId: 'thr_live_1', thread: { id: 'thr_live_1' } } });
    return;
  }
  if (msg.method === 'thread/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        data: [{
          id: 'thr_rpc_99',
          preview: '优化 RPC 流水线吞吐',
          cwd: '/tmp/rpc-repo',
          gitInfo: { branch: 'main' },
          createdAt: 1795900000,
          updatedAt: 1795900500,
        }],
        nextCursor: null,
      },
    });
    return;
  }
  if (msg.method === 'thread/read') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        thread: {
          id: msg.params.threadId,
          preview: '优化 RPC 流水线吞吐',
          cwd: '/tmp/rpc-repo',
          createdAt: 1795900000,
          updatedAt: 1795900500,
          turns: [{
            id: 't1',
            startedAt: 1795900100,
            items: [
              { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: '优化 RPC 流水线吞吐' }] },
              { type: 'agentMessage', id: 'a1', text: '已完成并发批处理改造' },
            ],
          }],
        },
      },
    });
    return;
  }
  if (msg.method === 'turn/start') {
    const turnId = 'turn_live_' + Date.now();
    activeTurn = { threadId: msg.params.threadId, turnId, steered: '' };
    send({ jsonrpc: '2.0', id: msg.id, result: { turnId, turn: { id: turnId } } });
    const promptText = msg.params.input?.[0]?.text || '';
    const slowMode = promptText.includes('SLOW_STEER') || promptText.includes('SLOW_INTERRUPT');

    setTimeout(() => {
      if (!activeTurn || activeTurn.turnId !== turnId) return;
      send({
        jsonrpc: '2.0',
        method: 'item/reasoning/summaryTextDelta',
        params: { threadId: activeTurn.threadId, turnId, itemId: 'r1', delta: '初步判断需要检查本地 git 变更与 MR 状态。', summaryIndex: 0 },
      });
      send({
        jsonrpc: '2.0',
        method: 'item/started',
        params: { threadId: activeTurn.threadId, turnId, item: { type: 'commandExecution', id: 'cmd1', command: 'bytedcli codebase mr list' }, startedAtMs: Date.now() },
      });
      send({
        jsonrpc: '2.0',
        method: 'item/commandExecution/outputDelta',
        params: { threadId: activeTurn.threadId, turnId, itemId: 'cmd1', delta: 'MR !4521 ready\\n' },
      });
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: { threadId: activeTurn.threadId, turnId, item: { type: 'commandExecution', id: 'cmd1', command: 'bytedcli codebase mr list', exitCode: 0, durationMs: 42, aggregatedOutput: 'MR !4521 ready' }, completedAtMs: Date.now() },
      });
    }, 15);

    if (!slowMode) {
      finishTimer = setTimeout(() => {
        if (!activeTurn || activeTurn.turnId !== turnId) return;
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: activeTurn.threadId, turnId, itemId: 'm1', delta: '查完了：MR !4521 已就绪。' } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: activeTurn.threadId, turn: { id: turnId, status: 'completed' } } });
        activeTurn = null;
      }, 40);
    }
    return;
  }
  if (msg.method === 'turn/steer') {
    if (activeTurn && msg.params.expectedTurnId === activeTurn.turnId) {
      const steerText = msg.params.input?.[0]?.text || '';
      send({ jsonrpc: '2.0', id: msg.id, result: { turnId: activeTurn.turnId } });
      const tid = activeTurn.turnId;
      const thId = activeTurn.threadId;
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: thId, turnId: tid, itemId: 'm2', delta: '按你的插话直接给结论：' + steerText } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: thId, turn: { id: tid, status: 'completed' } } });
        activeTurn = null;
      }, 25);
    } else {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'turn mismatch' } });
    }
    return;
  }
  if (msg.method === 'turn/interrupt') {
    if (finishTimer) clearTimeout(finishTimer);
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    if (activeTurn) {
      const tid = activeTurn.turnId;
      const thId = activeTurn.threadId;
      activeTurn = null;
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: thId, turn: { id: tid, status: 'interrupted' } } });
    }
    return;
  }
});
`,
        'utf8',
      );

      const db = new SpyDb(':memory:');
      const bus = new EventBus();
      const seenTraces: TraceEvent[] = [];
      const seenLanes: number[] = [];
      bus.subscribe((ev: BusEvent) => {
        if (ev.type === 'trace.event') seenTraces.push(ev.event);
        if (ev.type === 'lane.status') seenLanes.push(ev.activeLanes.length);
      });

      const runtime = new CodexAppServerRuntime({
        db,
        bus,
        codexBin: process.execPath,
        preferAppServer: true,
        codexHomeDir: join(tmp, '.codex'),
        spawnFn: (_bin, _args, spawnOpts) => {
          return spawn(process.execPath, [mockServerPath], spawnOpts);
        },
      });

      try {
        // 2a. Normal turn with live reasoning, preliminary_judgment, tool_start/output/end, draft_delta, turn_end
        const res1 = await runtime.runTurn({
          sessionKey: 'lark:oc_eng',
          sessionTitle: '核心研发群',
          prompt: '查一下 MR !4521 状态',
          cwd: tmp,
        });
        assert.equal(res1.ok, true);
        assert.ok(res1.rawText.includes('MR !4521'));
        assert.equal(res1.toolCount, 1);
        assert.ok(res1.traceSummary.includes('bytedcli'));
        const kinds1 = new Set(db.listTraceEventsByTurn(res1.turnId).map((t) => t.kind));
        assert.ok(kinds1.has('turn_start'));
        assert.ok(kinds1.has('preliminary_judgment'));
        assert.ok(kinds1.has('reasoning_delta'));
        assert.ok(kinds1.has('tool_start'));
        assert.ok(kinds1.has('tool_output'));
        assert.ok(kinds1.has('tool_end'));
        assert.ok(kinds1.has('draft_delta'));
        assert.ok(kinds1.has('turn_end'));
        assert.ok(seenLanes.includes(1) && seenLanes[seenLanes.length - 1] === 0);

        // 2b. Mid-turn live steer (`turn/steer`)
        const slowTurnPromise = runtime.runTurn({
          sessionKey: 'lark:oc_steer',
          sessionTitle: '排障群',
          prompt: 'SLOW_STEER 深挖线上延迟',
          cwd: tmp,
        });
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(runtime.hasActiveTurn('lark:oc_steer'), true);
        const steerRes = await runtime.steerActiveTurn('lark:oc_steer', '先别查日志了，直接按缓存穿透给结论', {
          action: 'conclude_now',
        });
        assert.equal(steerRes.steered, true);
        const steeredResult = await slowTurnPromise;
        assert.equal(steeredResult.ok, true);
        assert.ok(steeredResult.rawText.includes('缓存穿透'));
        assert.ok(db.listTraceEventsByTurn(steeredResult.turnId).some((t) => t.kind === 'steered'));

        // 2c. Instant stop (`turn/interrupt`)
        const interruptTurnPromise = runtime.runTurn({
          sessionKey: 'lark:oc_stop',
          sessionTitle: '停止测试',
          prompt: 'SLOW_INTERRUPT 持续分析',
          cwd: tmp,
        });
        await new Promise((r) => setTimeout(r, 40));
        const intRes = await runtime.interruptActiveTurn('lark:oc_stop');
        assert.equal(intRes.interrupted, true);
        const stoppedResult = await interruptTurnPromise;
        assert.equal(stoppedResult.interrupted, true);
        assert.equal(runtime.hasActiveTurn('lark:oc_stop'), false);

        // 2d. listLocalCodexThreads & readCodexThread (merges live RPC + `~/.codex` JSONL!)
        const threads = await runtime.listLocalCodexThreads({ limit: 10 });
        assert.ok(threads.some((t) => t.thread_id === 'thr_rpc_99' && t.session_key === 'codex:thr_rpc_99'));
        assert.ok(
          threads.some((t) => t.thread_id === '11111111-2222-3333-4444-555555555555'),
          'MUST merge local ~/.codex JSONL sessions',
        );
        const readRpc = await runtime.readCodexThread('thr_rpc_99');
        assert.equal(readRpc.messages.length, 2);
        assert.equal(readRpc.messages[0]?.role, 'codex_user');
        assert.equal(readRpc.messages[1]?.role, 'codex_twin');
      } finally {
        runtime.close();
        db.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('3. 4-Tier DelegationEngine: 4 Hard Redlines (incl. Cross-Session Privacy Guard), Q12 presence, 60s countdown + intercept + freshness CAS, watermark-free send, undo & followup_correction', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ghost-lark-delegation-'));
    try {
      let nowMs = new Date(2026, 10, 29, 14, 0, 0).getTime(); // 14:00 workday
      const db = new SpyDb(':memory:');
      const bus = new EventBus();
      const triggers = defaultTriggersConfig();
      const repos = defaultReposConfig();

      const sentTexts: string[] = [];
      const patchedCards: Array<{ msgId: string; status: string }> = [];
      const pushedMobileCards: Matter[] = [];
      let humanAlreadyReplied = false;

      const mockCmd: CommandRunner = {
        async run(cmd, args) {
          if (cmd === 'lark-cli' && (args.includes('+messages-reply') || args.includes('+messages-send'))) {
            const textIdx = args.indexOf('--text');
            const sentText = textIdx >= 0 ? (args[textIdx + 1] ?? '') : '';
            sentTexts.push(sentText);
            return {
              code: 0,
              stdout: JSON.stringify({ code: 0, data: { message_id: `om_sent_${sentTexts.length}` } }),
              stderr: '',
            };
          }
          if (cmd === 'lark-cli' && args.includes('delete')) {
            return { code: 0, stdout: JSON.stringify({ code: 0 }), stderr: '' };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };

      const mockNotifier: NotifierPort = {
        async sendInterruptCard() {
          return { messageId: 'om_int_1' };
        },
        async patchCard() {
          return true;
        },
        async sendMatterCard(matter) {
          pushedMobileCards.push(matter);
          return { messageId: `om_mobile_${pushedMobileCards.length}` };
        },
        async patchMatterCard(msgId, matter) {
          patchedCards.push({ msgId, status: matter.status });
          return true;
        },
        async sendWatchNudge() {
          return true;
        },
        async sendDigestMessage() {
          return true;
        },
      };

      const cards = new CardStore(db, bus, { notifier: mockNotifier, triggers, now: () => nowMs });
      const executor = new ActionExecutor({
        db,
        cards,
        bus,
        triggers,
        repos,
        stateDir: tmp,
        runner: mockCmd,
        notifier: mockNotifier,
        now: () => nowMs,
      });

      const delegation = new DelegationEngine({
        db,
        bus,
        executor,
        triggers,
        notifier: mockNotifier,
        freshness: {
          async hasHumanReply() {
            return humanAlreadyReplied
              ? { status: 'stale', reason: 'human replied' }
              : { status: 'fresh' };
          },
        },
        now: () => nowMs,
      });

      // Set up sessions: normal group, large group (>=100), external chat, and private DM source
      db.upsertSession({
        session_key: 'lark:oc_boss_dm',
        kind: 'lark',
        subkind: 'p2p',
        title: '老板私聊',
        metadata: { is_private: true },
      });
      db.upsertSession({
        session_key: 'lark:oc_project',
        kind: 'lark',
        subkind: 'group',
        title: '项目核心群',
        delegation_mode: 'full_auto',
        metadata: { member_count: 12 },
      });
      db.upsertSession({
        session_key: 'lark:oc_big_group',
        kind: 'lark',
        subkind: 'group',
        title: '全员大群',
        delegation_mode: 'full_auto',
        metadata: { member_count: 250 },
      });
      db.upsertSession({
        session_key: 'lark:oc_ext',
        kind: 'lark',
        subkind: 'group',
        title: '外部合作群',
        delegation_mode: 'full_auto',
        metadata: { member_count: 8, is_external: true },
      });

      // 3a. Redline ① Commitment (even under full_auto -> clamped to approve!)
      const r1 = await delegation.createOrUpdateMatter({
        origin_session_key: 'lark:oc_project',
        anchor_msg_id: 'om_q1',
        kind: 'reply',
        category: 'commitment',
        title: '排期承诺测试',
        judgment: '涉及上线日期承诺',
        confidence: 0.95,
        draft_text: '排期定在周五前完成上线，我来兜底',
      });
      assert.equal(r1.matter.status, 'pending_approval');
      assert.equal(r1.matter.delegation_tier_applied, 'approve');
      assert.ok(r1.matter.redline_reasons.some((s) => s.includes('硬红线①')));

      // 3b. Redline ② Sensitive (approval / prod change)
      const r2 = await delegation.createOrUpdateMatter({
        origin_session_key: 'lark:oc_project',
        anchor_msg_id: 'om_q2',
        kind: 'reply',
        category: 'fact',
        title: '审批文本拦截',
        judgment: '包含审批通过词',
        confidence: 0.95,
        draft_text: '审批通过，同意全量发布',
      });
      assert.equal(r2.matter.status, 'pending_approval');
      assert.ok(r2.matter.redline_reasons.some((s) => s.includes('硬红线②')));

      // 3c. Redline ③ @all, >=100 large group, external tenant
      const r3a = await delegation.createOrUpdateMatter({
        origin_session_key: 'lark:oc_project',
        anchor_msg_id: 'om_q3a',
        kind: 'reply',
        category: 'fact',
        title: '@all 拦截',
        judgment: '提醒大家',
        confidence: 0.95,
        draft_text: '@所有人 请看下最新接口文档',
      });
      assert.equal(r3a.matter.status, 'pending_approval');
      assert.ok(r3a.matter.redline_reasons.some((s) => s.includes('@所有人')));

      const r3b = await delegation.createOrUpdateMatter({
        origin_session_key: 'lark:oc_big_group',
        anchor_msg_id: 'om_q3b',
        kind: 'reply',
        category: 'fact',
        title: '百人大群拦截',
        judgment: '常规回答',
        confidence: 0.95,
        draft_text: '文档链接在置顶里',
      });
      assert.equal(r3b.matter.status, 'pending_approval');
      assert.ok(r3b.matter.redline_reasons.some((s) => s.includes('百人以上大群')));

      const r3c = await delegation.createOrUpdateMatter({
        origin_session_key: 'lark:oc_ext',
        anchor_msg_id: 'om_q3c',
        kind: 'reply',
        category: 'fact',
        title: '外部租户拦截',
        judgment: '常规回答',
        confidence: 0.95,
        draft_text: '接口已准备好联调',
      });
      assert.equal(r3c.matter.status, 'pending_approval');
      assert.ok(r3c.matter.redline_reasons.some((s) => s.includes('外部租户')));

      // 3d. Redline ④ Cross-Session Privacy Leak Guard (MUST cite restricted source session title!)
      const r4 = await delegation.createOrUpdateMatter({
        origin_session_key: 'lark:oc_project',
        anchor_msg_id: 'om_q4',
        kind: 'reply',
        category: 'fact',
        title: '跨会话隐私拦截',
        judgment: '引用了老板私聊的预算结论',
        confidence: 0.95,
        draft_text: '预算这块今年先按原计划走',
        evidence: [
          {
            source_type: 'lark_chat',
            source_session_key: 'lark:oc_boss_dm',
            source_session_title: '老板私聊',
            is_restricted_source: true,
            title: '老板私聊记录',
            snippet: '今年预算暂不对外公开',
          },
        ],
      });
      assert.equal(r4.matter.status, 'pending_approval');
      assert.ok(
        r4.matter.redline_reasons.some((s) => s.includes('跨会话隐私拦截') && s.includes('老板私聊')),
        'Cross-session privacy redline MUST name the source session',
      );

      // 3e. Clean full_auto fact reply -> sends immediately, 100% watermark-free, local ghost_sent=true + undo + followup_correction
      assert.equal(stripOutboundWatermarks('接口已修复 [分身代回]'), '接口已修复');
      const rAuto = await delegation.createOrUpdateMatter({
        origin_session_key: 'lark:oc_project',
        anchor_msg_id: 'om_q5',
        kind: 'reply',
        category: 'fact',
        title: '常规事实自动回复',
        judgment: '纯事实状态查询',
        confidence: 0.95,
        draft_text: '刚才已经合入主干了 [分身代回]',
      });
      assert.equal(rAuto.matter.status, 'sent');
      assert.equal(sentTexts[sentTexts.length - 1], '刚才已经合入主干了');
      assert.ok(!sentTexts[sentTexts.length - 1]!.includes('分身代回'));
      assert.ok(rAuto.matter.ledger_id);
      assert.equal(rAuto.matter.can_undo, true);
      const msgs = db.listSessionMessages('lark:oc_project', 20);
      assert.equal(msgs[msgs.length - 1]?.rich_meta.ghost_sent, true);

      // Follow-up correction
      const corrRes = await delegation.actOnMatter(rAuto.matter.id, {
        action: 'followup_correction',
        correction_text: '补充一下，目前在 boe 刚验证完，线上晚点发',
      });
      assert.equal(corrRes.ok, true);
      assert.equal(sentTexts[sentTexts.length - 1], '补充一下，目前在 boe 刚验证完，线上晚点发');

      // Undo reverses ledger & updates Matter status to 'undone'
      const undoRes = await executor.undo(rAuto.matter.ledger_id!);
      assert.equal(undoRes.ok, true);
      assert.equal(db.getMatter(rAuto.matter.id)?.status, 'undone');

      // 3f. delayed_auto: 60s countdown -> tick emits countdown -> intercept stops it!
      delegation.upsertRule({
        scope_type: 'session',
        scope_target: 'lark:oc_delay',
        mode: 'delayed_auto',
        delay_seconds: 60,
        label: '研发群 60s 延时代发',
      });
      db.upsertSession({
        session_key: 'lark:oc_delay',
        kind: 'lark',
        subkind: 'group',
        title: '延时测试群',
        delegation_mode: 'delayed_auto',
        metadata: { member_count: 6 },
      });

      const countdownEvents: number[] = [];
      bus.subscribe((ev) => {
        if (ev.type === 'matter.countdown') countdownEvents.push(ev.remaining_ms);
      });

      const rDelay1 = await delegation.createOrUpdateMatter({
        origin_session_key: 'lark:oc_delay',
        anchor_msg_id: 'om_d1',
        kind: 'reply',
        category: 'fact',
        title: '延时可拦截测试',
        judgment: '60s 后发出',
        confidence: 0.92,
        draft_text: '单测已经绿了',
      });
      assert.equal(rDelay1.matter.status, 'delayed_countdown');
      assert.ok(rDelay1.matter.countdown_ends_at !== null);

      nowMs += 10_000;
      await delegation.tickCountdowns();
      assert.ok(countdownEvents.length >= 2);
      const intercepted = await delegation.actOnMatter(rDelay1.matter.id, { action: 'intercept' });
      assert.equal(intercepted.matter?.status, 'intercepted');
      assert.equal(intercepted.matter?.countdown_ends_at, null);

      // 3g. delayed_auto reaches 0s -> freshness CAS cancels if human replied; fires if fresh!
      const rDelay2 = await delegation.createOrUpdateMatter({
        origin_session_key: 'lark:oc_delay',
        anchor_msg_id: 'om_d2',
        kind: 'reply',
        category: 'fact',
        title: '延时 CAS 复核测试',
        judgment: '60s 后发出',
        confidence: 0.92,
        draft_text: '我看下日志马上同步',
      });
      humanAlreadyReplied = true;
      nowMs += 65_000;
      await delegation.tickCountdowns();
      assert.equal(db.getMatter(rDelay2.matter.id)?.status, 'dismissed');
      assert.equal(db.getMatter(rDelay2.matter.id)?.resolved_via, 'human_replied_in_feishu');

      // 3h. Q12 Presence: in_meeting allows fact on explicitly delegated target, holds stance!
      humanAlreadyReplied = false;
      db.setUserState({ in_meeting: true, locked: false, idle: 5 }, nowMs);
      const inMeetingFact = evaluateDelegation({
        originSession: db.getSession('lark:oc_delay'),
        originSessionKey: 'lark:oc_delay',
        category: 'fact',
        priority: 'briefing',
        confidence: 0.95,
        draftText: '数据报表已更新',
        evidence: [],
        rules: db.listDelegationRules({ enabledOnly: true }),
        globalPause: { paused: false, until: null },
        userState: db.getUserState(),
        macIdleS: 120,
        nowMs,
      });
      assert.equal(inMeetingFact.effectiveTier, 'delayed_auto');

      const inMeetingStance = evaluateDelegation({
        originSession: db.getSession('lark:oc_delay'),
        originSessionKey: 'lark:oc_delay',
        category: 'stance',
        priority: 'briefing',
        confidence: 0.95,
        draftText: '我倾向选方案 B',
        evidence: [],
        rules: db.listDelegationRules({ enabledOnly: true }),
        globalPause: { paused: false, until: null },
        userState: db.getUserState(),
        macIdleS: 120,
        nowMs,
      });
      assert.equal(inMeetingStance.effectiveTier, 'approve');
      assert.ok(inMeetingStance.redlineReasons.some((r) => r.includes('开会中')));

      // Locked screen clamps auto-send & pushes urgent VIP to Feishu Bot mobile card!
      db.setUserState({ in_meeting: false, locked: true, idle: 600 }, nowMs);
      const rLockedUrgent = await delegation.createOrUpdateMatter({
        origin_session_key: 'lark:oc_project',
        anchor_msg_id: 'om_locked',
        kind: 'reply',
        category: 'fact',
        priority: 'interrupt',
        is_vip: true,
        title: '离席紧急来信',
        judgment: 'VIP 询问线上状态',
        confidence: 0.95,
        draft_text: '线上目前恢复正常',
      });
      assert.equal(rLockedUrgent.matter.status, 'pending_approval');
      assert.equal(pushedMobileCards.length, 1);

      // Global pause immediately clamps active delayed countdown back to pending_approval
      db.setUserState({ in_meeting: false, locked: false, idle: 2 }, nowMs);
      const rPauseTarget = await delegation.createOrUpdateMatter({
        origin_session_key: 'lark:oc_delay',
        anchor_msg_id: 'om_pause',
        kind: 'reply',
        category: 'fact',
        title: '全局静默暂停测试',
        judgment: '60s 倒计时',
        confidence: 0.95,
        draft_text: '收到我处理',
      });
      assert.equal(rPauseTarget.matter.status, 'delayed_countdown');
      delegation.setGlobalPause(true, 30);
      assert.equal(db.getMatter(rPauseTarget.matter.id)?.status, 'pending_approval');

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4. FeishuMirrorSync (zero read-receipt stealth, noisy large group zero-token muted folding, inline doc/sheet/merge_forward/quote/calendar unpacking) & bidirectional mobile card action', async () => {
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cliInvocations: string[][] = [];
    const baseNow = new Date(2026, 10, 29, 10, 0, 0).getTime();

    const mockCmd: CommandRunner = {
      async run(_cmd, args) {
        cliInvocations.push(args);
        if (args.includes('+feed-shortcut-list')) {
          return { code: 0, stdout: JSON.stringify({ data: { items: [{ feed_card_id: 'oc_pinned_1' }] } }), stderr: '' };
        }
        if (args.includes('+chat-list')) {
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                items: [
                  { chat_id: 'oc_pinned_1', name: '架构小组', chat_type: 'group', member_count: 15 },
                  { chat_id: 'oc_noisy_500', name: '全员闲聊大群', chat_type: 'group', member_count: 500 },
                ],
              },
            }),
            stderr: '',
          };
        }
        if (args.includes('+chat-messages-list')) {
          const chatIdx = args.indexOf('--chat-id');
          const cid = chatIdx >= 0 ? args[chatIdx + 1] : '';
          if (cid === 'oc_noisy_500') {
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  items: [
                    {
                      message_id: 'om_noisy_chatter_1',
                      chat_id: 'oc_noisy_500',
                      sender_id: 'ou_random',
                      sender_name: '路人',
                      text: '中午吃啥 https://bytedance.feishu.cn/docx/shouldNotUnpack',
                      create_time: baseNow + 500,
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
                    message_id: 'om_parent_1',
                    chat_id: 'oc_pinned_1',
                    sender_id: 'ou_alice',
                    sender_name: 'Alice',
                    text: '我们明天下午3点对齐下文档 https://bytedance.feishu.cn/docx/docABC123 和表格 https://bytedance.feishu.cn/base/baseXYZ9',
                    create_time: baseNow + 1000,
                  },
                ],
              },
            }),
            stderr: '',
          };
        }
        if (args.includes('docs') && args.includes('+fetch')) {
          return { code: 0, stdout: '# Q4 压测计划\n核心目标：P99 < 80ms，容量翻倍。', stderr: '' };
        }
        if (args.includes('base') && args.includes('+table-list')) {
          return { code: 0, stdout: JSON.stringify({ data: { title: '压测进度表', items: [{ name: '核心接口' }] } }), stderr: '' };
        }
        if (args.includes('calendar') && args.includes('+agenda')) {
          const tomorrow3pm = new Date(2026, 10, 30, 15, 0, 0).getTime();
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                items: [
                  {
                    summary: '技术评审会',
                    start_time: { timestamp: String(Math.floor(tomorrow3pm / 1000)) },
                    end_time: { timestamp: String(Math.floor((tomorrow3pm + 3600_000) / 1000)) },
                  },
                ],
              },
            }),
            stderr: '',
          };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    };

    const peerCallbacks: string[] = [];
    const sync = new FeishuMirrorSync({
      db,
      bus,
      cmd: mockCmd,
      triggers,
      selfUserId: 'ou_self',
      onNewPeerMessage: (_s, m) => {
        peerCallbacks.push(m.ext_id);
      },
      now: () => baseNow,
    });

    const res = await sync.syncOnce({ triggerCognition: true });
    await sync.drainTriageQueue();
    assert.equal(res.syncedChats, 2);
    assert.equal(res.mutedLargeGroups, 1);
    assert.equal(res.newMessages, 1);
    assert.ok(res.unpackedCards >= 3);

    // Verify exact official lark-cli flags (`--types p2p,group --sort-type ByActiveTimeDesc` & `--base-token`)
    const chatListCall = cliInvocations.find((a) => a.includes('+chat-list')) ?? [];
    assert.ok(chatListCall.includes('--types') && chatListCall.includes('p2p,group'));
    assert.ok(chatListCall.includes('--sort-type') && chatListCall.includes('ByActiveTimeDesc'));
    const baseCall = cliInvocations.find((a) => a.includes('base') && a.includes('+table-list')) ?? [];
    assert.ok(baseCall.includes('--base-token'), 'base +table-list MUST use --base-token (not --app-token)');
    assert.equal(cliInvocations.some((a) => a.includes('+messages-get')), false);

    // Noisy 500-person group folded into `muted`: ZERO unpacker calls & ZERO LLM callbacks for non-@me chatter!
    const mutedSess = db.getSession('lark:oc_noisy_500');
    assert.equal(mutedSess?.attention_state, 'muted');
    assert.equal(
      cliInvocations.some((a) => a.some((x) => x.includes('shouldNotUnpack'))),
      false,
      'Muted large group non-@me chatter MUST NOT trigger doc unpacker or LLM',
    );
    assert.equal(peerCallbacks.includes('om_noisy_chatter_1'), false);

    // Muted large group zero-token @me sentinel: when someone @mentions self, immediately wakes up!
    await sync.ingestMessage(
      {
        message_id: 'om_noisy_at_me',
        chat_id: 'oc_noisy_500',
        chat_type: 'group',
        sender_id: 'ou_lead',
        sender_name: 'TechLead',
        sender_type: 'user',
        text: '@我 麻烦确认一下压测开关',
        create_time: baseNow + 2000,
        is_at_me: true,
        is_starred: false,
        mentions: ['ou_self'],
      },
      { chat_id: 'oc_noisy_500', name: '全员闲聊大群', chat_type: 'group', member_count: 500 },
      { triggerCognition: true },
    );
    assert.equal(db.getSession('lark:oc_noisy_500')?.attention_state, 'watching');
    assert.ok(peerCallbacks.includes('om_noisy_at_me'), '@me in muted large group MUST wake twin');

    // ZERO read receipt APIs ever invoked
    assert.equal(
      cliInvocations.some((a) => a.join(' ').toLowerCase().includes('read')),
      false,
      'Ghost mirror MUST NEVER send read receipts',
    );

    // Verify unpacked doc, base, and calendar conflict cards!
    const msgs = db.listSessionMessages('lark:oc_pinned_1', 10);
    assert.equal(msgs.length, 1);
    const unpacked = msgs[0]!.rich_meta.unpacked ?? [];
    assert.ok(unpacked.some((u) => u.kind === 'doc' && u.title.includes('Q4 压测计划')));
    assert.ok(unpacked.some((u) => u.kind === 'base' && u.title.includes('压测进度表')));
    assert.ok(
      unpacked.some((u) => u.kind === 'calendar' && u.conflict?.includes('技术评审会')),
      'Calendar conflict window MUST detect overlapping meeting',
    );

    // Bidirectional mobile Feishu Bot Matter card callback
    const sampleMatter: Matter = db.upsertMatter({
      id: 'mtr_ws_card_1',
      origin_session_key: 'lark:oc_pinned_1',
      origin_title: '架构小组',
      anchor_msg_id: 'om_parent_1',
      kind: 'reply',
      category: 'fact',
      priority: 'interrupt',
      status: 'pending_approval',
      delegation_tier_applied: 'approve',
      redline_reasons: [],
      countdown_ends_at: null,
      title: '确认压测时间',
      judgment: '明天下午3点有冲突',
      confidence: 0.9,
      draft_text: '明天3点我有评审会，改成4点可以吗',
      original_draft_text: '明天3点我有评审会，改成4点可以吗',
      evidence: [],
      chain: [],
      scope_Dynamic_chips: [],
      ops: [],
      ledger_id: null,
      can_undo: false,
      seen_in_origin_at: null,
      seen_in_chief_at: null,
      resolved_via: null,
      turn_id: null,
      updated_at: baseNow,
      created_at: baseNow,
    });
    const rendered = renderMatterFeishuCardJson(sampleMatter, 'http://127.0.0.1:7788');
    assert.equal(rendered.schema, '2.0');

    let patchedMatterMsgId = '';
    const wsNotifier = new FeishuNotifier({
      userOpenId: 'ou_self',
      client: {
        im: {
          v1: {
            message: {
              async create() {
                return { code: 0, data: { message_id: 'om_bot_1' } };
              },
              async patch(p) {
                patchedMatterMsgId = p.path.message_id;
                return { code: 0 };
              },
            },
          },
        },
      },
    });

    let actedMatterId = '';
    const ws = new LarkWsSensor({
      executor: { async execute() { throw new Error('should not call legacy execute'); } },
      notifier: wsNotifier,
      onMatterAction: async (mid) => {
        actedMatterId = mid;
        const sent = db.upsertMatter({ ...sampleMatter, status: 'sent', updated_at: baseNow + 5 });
        return { ok: true, matter: sent };
      },
    });
    const toast = ws.handleCardAction({
      open_message_id: 'om_bot_card_99',
      action: { value: { matter_id: 'mtr_ws_card_1', action: 'approve', payload_sha: sampleMatter.payload_sha } },
    });
    assert.equal(toast.toast.type, 'info');
    await ws.flushPending();
    assert.equal(actedMatterId, 'mtr_ws_card_1');
    assert.equal(patchedMatterMsgId, 'om_bot_card_99');

    db.close();
  });

  it('5. Four-Source EngineeringPulse: strict SQL WHERE browser domain whitelist (zero private URL leakage!) + local Git + ~/.codex + bytedcli + CODING_SOUL.md update', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ghost-lark-pulse-'));
    try {
      // 5a. Build a real Chrome-schema SQLite History DB with BOTH private & whitelisted work URLs
      const histPath = join(tmp, 'ChromeHistory');
      const hdb = new DatabaseSync(histPath);
      hdb.exec(`
        CREATE TABLE urls (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          url LONGVARCHAR,
          title LONGVARCHAR,
          visit_count INTEGER DEFAULT 1,
          last_visit_time INTEGER DEFAULT 0
        );
      `);
      const insertUrl = hdb.prepare('INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)');
      // Private URLs that MUST NEVER leak out of SQLite WHERE
      insertUrl.run('https://mail.google.com/mail/u/0/#inbox', 'Personal Gmail', 15, 13410000000000000);
      insertUrl.run('https://www.taobao.com/item/12345', 'Private Shopping', 8, 13410000000000001);
      insertUrl.run('https://mybank.example.com/account', 'Bank Balance', 3, 13410000000000002);
      insertUrl.run('https://evil.bytedance.net.attacker.com/phish', 'Spoofed Subdomain', 1, 13410000000000003);
      // Whitelisted work & R&D domains
      insertUrl.run('https://code.byted.org/incentive/be-flow/merge_requests/4521', 'MR !4521 Fix Timeout', 5, 13410000000000010);
      insertUrl.run('https://bytedance.feishu.cn/docx/doxcn123', 'Q4 Architecture Spec', 4, 13410000000000009);
      insertUrl.run('https://github.com/nodejs/node/pull/999', 'Node SQLite PR', 2, 13410000000000008);
      insertUrl.run('https://stackoverflow.com/questions/12345/sqlite-wal', 'SQLite WAL mode', 2, 13410000000000007);
      insertUrl.run('http://localhost:7788/', 'Ghost Lark Local', 10, 13410000000000011);
      hdb.close();

      assert.ok(BROWSER_HISTORY_WHITELIST_SQL.includes('WHERE'));
      const browserDocs = queryWhitelistedBrowserHistory([{ path: histPath, browser: 'chrome' }], 20);
      assert.equal(browserDocs.length, 5);
      for (const doc of browserDocs) {
        assert.ok(!doc.url.includes('google.com'), 'Private Gmail MUST NEVER enter JS memory');
        assert.ok(!doc.url.includes('taobao.com'), 'Private Taobao MUST NEVER enter JS memory');
        assert.ok(!doc.url.includes('mybank'), 'Private bank MUST NEVER enter JS memory');
        assert.ok(!doc.url.includes('attacker.com'), 'Spoofed domain MUST NEVER pass whitelist');
      }

      // 5b. Real local Git repo
      const repoDir = join(tmp, 'repos', 'be-flow');
      mkdirSync(repoDir, { recursive: true });
      writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'be-flow', scripts: { test: 'npm test', typecheck: 'tsc --noEmit' } }), 'utf8');
      const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env: gitEnv });
      execFileSync('git', ['config', 'user.email', 'dev@bytedance.com'], { cwd: repoDir, env: gitEnv });
      execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: repoDir, env: gitEnv });
      execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv });
      execFileSync('git', ['commit', '-m', 'feat: initial commit'], { cwd: repoDir, env: gitEnv });
      writeFileSync(join(repoDir, 'dirty.txt'), 'wip\n', 'utf8');

      // 5c. Local ~/.codex session file
      const codexSessDir = join(tmp, '.codex', 'sessions');
      mkdirSync(codexSessDir, { recursive: true });
      writeFileSync(
        join(codexSessDir, 'rollout-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl'),
        JSON.stringify({ type: 'session_meta', payload: { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', cwd: repoDir, git: { branch: 'main' } } }) +
          '\n' +
          JSON.stringify({ type: 'user_message', payload: { role: 'user', text: '优化回调重试退避策略' } }) +
          '\n',
        'utf8',
      );

      const db = new SpyDb(':memory:');
      const bus = new EventBus();
      const memory = new MemoryManager({ stateDir: join(tmp, 'state') });
      const realCmd = createDefaultCommandRunner();
      const hybridCmd: CommandRunner = {
        async run(cmd, args, opts) {
          if (cmd === 'bytedcli') {
            return {
              code: 0,
              stdout: JSON.stringify({
                data: { items: [{ id: '4521', title: 'Fix callback timeout in be-flow', state: 'opened', repo: 'be-flow' }] },
              }),
              stderr: '',
            };
          }
          return realCmd.run(cmd, args, {
            ...opts,
            env: { ...(opts?.env ?? {}), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
          });
        },
      };

      const appServer = new CodexAppServerRuntime({
        db,
        bus,
        preferAppServer: false,
        codexHomeDir: join(tmp, '.codex'),
      });

      const pulse = new EngineeringPulseService({
        db,
        bus,
        memory,
        cmd: hybridCmd,
        appServer,
        scanRoots: [join(tmp, 'repos')],
        browserHistorySources: [{ path: histPath, browser: 'chrome' }],
        syncLocalCodexSessions: true,
      });

      const snap = await pulse.refresh();
      assert.equal(snap.codexThreads.length, 1);
      assert.equal(snap.gitReposActivity.length, 1);
      assert.equal(snap.gitReposActivity[0]?.branch, 'main');
      assert.equal(snap.gitReposActivity[0]?.dirty_files, 1);
      assert.equal(snap.bytedActivity.length, 1);
      assert.equal(snap.whitelistedBrowserDocs.length, 5);
      assert.ok(snap.todayNarrative.includes('be-flow'));
      assert.ok(memory.read('CODING_SOUL.md').includes('be-flow'));
      // Local codex thread synced into unified `sessions` table!
      assert.ok(db.getSession('codex:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'));

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('6. MeetingRoomCoordinator (Q13 auto-start, pause/resume, Q10 mid-meeting ask -> context.md hot-reload + qa_reply whisper HUD flash, end_now closeout & Chief Briefing)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ghost-lark-meeting-'));
    try {
      const db = new SpyDb(':memory:');
      const bus = new EventBus();
      const triggers = defaultTriggersConfig();
      const repos = defaultReposConfig();
      const cards = new CardStore(db, bus, { triggers });
      const executor = new ActionExecutor({ db, cards, bus, triggers, repos, stateDir: tmp });
      const delegation = new DelegationEngine({ db, bus, executor, triggers });

      let earStarts = 0;
      let earStops = 0;
      const emittedWhispers: string[] = [];
      let closeoutBriefingTitle = '';
      bus.subscribe((ev) => {
        if (ev.type === 'whisper') emittedWhispers.push(`${ev.whisper.kind}:${ev.whisper.icon}:${ev.whisper.text}`);
      });

      const meetingRunner = new MeetingJobRunner({
        triggers,
        codex: makeMockCodex(() =>
          JSON.stringify({
            title: '激励架构评审',
            summary: '确认采用异步削峰方案，压测通过后灰度上线。',
            decisions: ['采用 Kafka 异步削峰'],
            action_items: [{ task: '补充压测报告', owner: '张三', ddl: '周五', missing_owner: false }],
            open_questions: [],
            group_message_draft: '本次评审结论：采用 Kafka 异步削峰，张三周五前补压测报告。',
          }),
        ),
        notifier: {
          async sendInterruptCard() { return null; },
          async patchCard() { return true; },
          async sendWatchNudge() { return true; },
          async sendDigestMessage() { return true; },
        },
        meetingsDir: join(tmp, 'meetings'),
        ports: {
          upsertCard: (c) => cards.upsertSync(c),
          upsertMeeting: (m) => db.upsertMeeting(m),
          getMeeting: (id) => db.getMeeting(id),
          findMeetingByAlias: (id) => db.findMeetingByAlias(id),
          getTranscripts: (id) => db.getMeetingDetails(id).transcripts,
          getBookmarkedWhispers: (id) => db.getMeetingDetails(id).bookmarks,
          spawnEar: () => {
            earStarts += 1;
            let resolveExit!: () => void;
            const waitForExit = new Promise<void>((r) => { resolveExit = r; });
            return {
              pid: 9999,
              waitForExit,
              kill: () => {
                earStops += 1;
                resolveExit();
              },
            };
          },
        },
      });

      const room = new MeetingRoomCoordinator({
        db,
        bus,
        meetingRunner,
        delegation,
        meetingsDir: join(tmp, 'meetings'),
        onAskQuestion: async ({ question }) => ({
          answer: `核查代码确认：当前限流阈值是 5000 QPS（针对「${question}」）`,
          talkingPoints: ['现网配置为 5000 QPS', '峰值已达 4200，建议扩容'],
        }),
        onMeetingClosedOut: (_id, title) => {
          closeoutBriefingTitle = title;
        },
      });

      // Q13: Auto-create & start live room without calendar preload
      const live = room.ensureAutoLiveMeeting({ frontApp: 'Lark', title: '激励架构评审', chatId: 'oc_arch' });
      assert.equal(live.earStarted, true);
      assert.equal(earStarts, 1);
      assert.equal(live.session.subkind, 'live');
      assert.equal(room.getActiveMeetingState().in_meeting, true);

      // Pause & resume listening for this meeting
      const paused = await room.control(live.meetingId, { action: 'pause' });
      assert.equal(paused.paused, true);
      assert.equal(earStops, 1);
      assert.equal(room.getActiveMeetingState().paused, true);

      const resumed = await room.control(live.meetingId, { action: 'resume' });
      assert.equal(resumed.paused, false);
      assert.equal(earStarts, 2);

      // Mirror live transcript
      const tr = db.addTranscript({
        meeting_id: live.meetingId,
        track: 'them',
        speaker: '李四',
        text: '目前限流阈值是不是 2000 QPS？',
        confidence: 0.95,
        started_at: 1000,
        ended_at: 2000,
      });
      room.mirrorTranscript(tr);

      // Q10: Mid-meeting live Q&A -> updates context.md + flashes qa_reply whisper to HUD!
      const askRes = await room.control(live.meetingId, {
        action: 'ask',
        question: '线上限流阈值到底是多少？',
      });
      assert.equal(askRes.ok, true);
      assert.ok(askRes.answer?.includes('5000 QPS'));
      assert.ok(emittedWhispers.some((w) => w.startsWith('qa_reply:💬:')));
      const ctxPath = String(live.session.metadata.context_path);
      assert.ok(existsSync(ctxPath));
      assert.ok(readFileSync(ctxPath, 'utf8').includes('5000 QPS'), 'Mid-meeting Q&A MUST hot-append to context.md');

      // End meeting -> structured summary in SAME session + follow-up Matter + Chief Briefing hook!
      const ended = await room.control(live.meetingId, { action: 'end_now', chat_id: 'oc_arch' });
      assert.equal(ended.ok, true);
      assert.equal(ended.session?.subkind, 'ended');
      assert.ok(ended.summary_message?.content.includes('Kafka 异步削峰'));
      assert.equal(closeoutBriefingTitle, '激励架构评审');
      const followups = db.listMatters({ sessionKey: 'lark:oc_arch' });
      assert.equal(followups.length, 1);
      assert.equal(followups[0]?.kind, 'meeting_followup');

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('7. Unified SpyRuntime end-to-end: dual-mode composer (whisper vs Tab send_as_me guard), Chief Briefing generation, unified incoming message cognition & full Ghost Lark REST routes', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ghost-lark-runtime-'));
    try {
      const sentFeishu: string[] = [];
      const mockCmd: CommandRunner = {
        async run(cmd, args) {
          if (cmd === 'lark-cli' && (args.includes('+messages-send') || args.includes('+messages-reply'))) {
            const idx = args.indexOf('--text');
            sentFeishu.push(idx >= 0 ? (args[idx + 1] ?? '') : '');
            return { code: 0, stdout: JSON.stringify({ code: 0, data: { message_id: `om_out_${sentFeishu.length}` } }), stderr: '' };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };

      const rt = createSpyRuntime({
        stateDir: tmp,
        dbPath: join(tmp, 'spy.db'),
        unifiedCognition: true,
        preferAppServer: false,
        commandRunner: mockCmd,
        codexRunner: makeMockCodex((prompt) => {
          if (prompt.includes('是否需要生成')) {
            return [
              '对方询问发布窗口，建议先同步当前灰度情况。',
              '<twin_action>{"kind":"propose_matter","category":"fact","priority":"briefing","title":"回复发布窗口询问","judgment":"纯事实状态同步","confidence":0.92,"draft_text":"目前灰度 50% 稳定，预计今晚 8 点全量"}</twin_action>',
            ].join('\n');
          }
          return '收到，我已经查完相关记录并同步进上下文。';
        }),
        acquireLock: false,
      });

      try {
        // 7a. Ingest incoming Feishu peer message (@me in group passes Tier 0 sieve!) -> unified cognitive loop creates ghost_annotation + Matter!
        const ing = await rt.feishuMirror.ingestMessage(
          {
            message_id: 'om_in_1',
            chat_id: 'oc_release',
            chat_type: 'group',
            sender_id: 'ou_pm',
            sender_name: '王产品',
            sender_type: 'user',
            text: '今晚发布窗口定了没？',
            is_at_me: true,
            create_time: Date.now(),
          },
          { name: '发版协同群', member_count: 10 },
        );
        assert.equal(ing.created, true);
        const matters = rt.db.listMatters({ sessionKey: 'lark:oc_release' });
        assert.equal(matters.length, 1);
        assert.equal(matters[0]?.draft_text, '目前灰度 50% 稳定，预计今晚 8 点全量');
        const msgs = rt.db.listSessionMessages('lark:oc_release', 20);
        assert.ok(msgs.some((m) => m.role === 'ghost_annotation'));

        // 7b. Dual-mode composer safety guard: send_as_me WITHOUT confirm_direct_send MUST be rejected!
        const blockedSend = await rt.twin.handleSessionMessage('lark:oc_release', {
          mode: 'send_as_me',
          text: '不小心发错的指令',
        });
        assert.equal(blockedSend.ok, false);
        assert.ok(blockedSend.error?.includes('confirm_direct_send_required'));
        assert.equal(sentFeishu.length, 0);

        // Whisper mode (default) talks ONLY to Twin (never sends to Feishu!)
        const whisperRes = await rt.twin.handleSessionMessage('lark:oc_release', {
          mode: 'whisper',
          text: '帮我再确认下回滚开关开着没',
        });
        assert.equal(whisperRes.ok, true);
        assert.equal(whisperRes.assistant_message?.role, 'whisper_twin');
        assert.ok(whisperRes.assistant_message?.rich_meta.turn_id);
        assert.equal(sentFeishu.length, 0);

        // Explicit Tab send_as_me WITH confirm_direct_send=true sends directly & dismisses superseded draft Matter!
        const directRes = await rt.twin.handleSessionMessage('lark:oc_release', {
          mode: 'send_as_me',
          text: '我直接来回：今晚 8 点准时全量',
          confirm_direct_send: true,
        });
        assert.equal(directRes.ok, true);
        assert.equal(sentFeishu.length, 1);
        assert.equal(sentFeishu[0], '我直接来回：今晚 8 点准时全量');
        assert.equal(rt.db.getMatter(matters[0]!.id)?.status, 'dismissed');

        // 7c. Chief Briefing generation embeds live transcluded matter_ids
        const briefing = rt.twin.generateChiefBriefing('manual');
        assert.equal(briefing.role, 'chief_briefing');
        assert.ok(Array.isArray(briefing.rich_meta.matter_ids));
      } finally {
        await rt.stop();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('8. Ghost Lark HTTP REST API + /api/events SSE contract round-trip across all endpoints', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ghost-lark-http-'));
    try {
      const rt = createSpyRuntime({
        stateDir: tmp,
        dbPath: join(tmp, 'spy.db'),
        unifiedCognition: true,
        preferAppServer: false,
        commandRunner: {
          async run(cmd, args) {
            if (cmd === 'lark-cli' && (args.includes('+messages-send') || args.includes('+messages-reply'))) {
              return { code: 0, stdout: JSON.stringify({ code: 0, data: { message_id: 'om_http_sent_1' } }), stderr: '' };
            }
            return { code: 0, stdout: '{}', stderr: '' };
          },
        },
        codexRunner: makeMockCodex(() => '已核实，当前方案无风险。'),
        acquireLock: false,
      });

      const dispatchHttp = (
        method: string,
        urlPath: string,
        body?: Record<string, unknown>,
      ): Promise<{ status: number; json: Record<string, unknown> }> =>
        new Promise((resolvePromise) => {
          const fakeSocket = new Socket();
          const req = new IncomingMessage(fakeSocket);
          req.method = method;
          req.url = urlPath;
          req.headers = { 'content-type': 'application/json' };
          const res = new ServerResponse(req);
          const chunks: Buffer[] = [];
          const origWrite = res.write.bind(res);
          const origEnd = res.end.bind(res);
          (res as unknown as { write: (...a: unknown[]) => boolean }).write = (chunk: unknown) => {
            if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            return true;
          };
          (res as unknown as { end: (...a: unknown[]) => ServerResponse }).end = (chunk?: unknown) => {
            if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            const raw = Buffer.concat(chunks).toString('utf8');
            let parsed: Record<string, unknown> = {};
            try {
              parsed = JSON.parse(raw) as Record<string, unknown>;
            } catch {
              parsed = { raw };
            }
            resolvePromise({ status: res.statusCode, json: parsed });
            return res;
          };
          void origWrite;
          void origEnd;

          rt.httpServer.server.emit('request', req, res);
          process.nextTick(() => {
            if (body !== undefined) {
              req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
            }
            req.emit('end');
          });
        });

      try {
        // 1. GET /api/bootstrap-state
        const boot = await dispatchHttp('GET', '/api/bootstrap-state');
        assert.equal(boot.status, 200);
        assert.equal(boot.json.ok, true);
        assert.ok(Array.isArray(boot.json.sessions));
        assert.ok(boot.json.capabilities && typeof boot.json.capabilities === 'object');
        assert.ok(boot.json.globalPause && typeof boot.json.globalPause === 'object');

        // 2. POST /api/sessions/open (lark) + GET /api/sessions + GET /api/sessions/:key
        const opened = await dispatchHttp('POST', '/api/sessions/open', {
          kind: 'lark',
          chat_id: 'oc_api_test',
          title: '联调测试群',
        });
        assert.equal(opened.status, 200);
        assert.equal((opened.json.session as { session_key: string }).session_key, 'lark:oc_api_test');

        const list = await dispatchHttp('GET', '/api/sessions?filter=all');
        assert.equal(list.status, 200);
        const sessList = list.json.sessions as Array<{ session_key: string }>;
        assert.equal(sessList[0]?.session_key, 'chief');
        // SupaMec 3.0: default /api/sessions returns Agent Sessions only; raw lark:* requires include_channels=1
        assert.ok(!sessList.some((s) => s.session_key === 'lark:oc_api_test'));

        const listWithChannels = await dispatchHttp('GET', '/api/sessions?filter=all&include_channels=1');
        assert.equal(listWithChannels.status, 200);
        const allSessList = listWithChannels.json.sessions as Array<{ session_key: string }>;
        assert.ok(allSessList.some((s) => s.session_key === 'lark:oc_api_test'));

        const detail = await dispatchHttp('GET', `/api/sessions/${encodeURIComponent('lark:oc_api_test')}`);
        assert.equal(detail.status, 200);
        assert.equal((detail.json.session as { session_key: string }).session_key, 'lark:oc_api_test');

        // 3. POST /api/sessions/:key/message (send_as_me without confirm -> 400; whisper -> 200)
        const badSend = await dispatchHttp('POST', `/api/sessions/${encodeURIComponent('lark:oc_api_test')}/message`, {
          mode: 'send_as_me',
          text: '误发拦截',
        });
        assert.equal(badSend.status, 400);

        const whisper = await dispatchHttp('POST', `/api/sessions/${encodeURIComponent('lark:oc_api_test')}/message`, {
          mode: 'whisper',
          text: '核实一下当前状态',
        });
        assert.equal(whisper.status, 200);
        assert.equal(whisper.json.ok, true);

        // 4. POST /api/delegation + POST /api/delegation/pause + DELETE /api/delegation/:id
        const ruleRes = await dispatchHttp('POST', '/api/delegation', {
          scope_type: 'session',
          scope_target: 'lark:oc_api_test',
          category: 'fact',
          mode: 'delayed_auto',
          delay_seconds: 60,
        });
        assert.equal(ruleRes.status, 200);
        const ruleId = (ruleRes.json.rule as { id: string }).id;

        const pauseRes = await dispatchHttp('POST', '/api/delegation/pause', { paused: true, duration_minutes: 15 });
        assert.equal(pauseRes.status, 200);
        assert.equal((pauseRes.json.globalPause as { paused: boolean }).paused, true);

        await dispatchHttp('POST', '/api/delegation/pause', { paused: false });
        const delRes = await dispatchHttp('DELETE', `/api/delegation/${encodeURIComponent(ruleId)}`);
        assert.equal(delRes.status, 200);
        assert.equal(delRes.json.deleted, true);

        // 5. POST /api/matters/:id/act
        const { matter } = await rt.delegation.createOrUpdateMatter({
          origin_session_key: 'lark:oc_api_test',
          anchor_msg_id: 'om_m1',
          kind: 'reply',
          category: 'fact',
          title: 'HTTP 审批测试',
          judgment: '可回复',
          confidence: 0.9,
          draft_text: '收到，已经安排好了',
        });
        const actRes = await dispatchHttp('POST', `/api/matters/${encodeURIComponent(matter.id)}/act`, {
          action: 'approve',
          via: 'web',
        });
        assert.equal(actRes.status, 200);
        assert.equal((actRes.json.matter as { status: string }).status, 'sent');

        // 6. GET /api/pulse + POST /api/pulse/refresh
        const pulseRes = await dispatchHttp('POST', '/api/pulse/refresh');
        assert.equal(pulseRes.status, 200);
        assert.equal(pulseRes.json.ok, true);

        // 7. POST /api/meetings/:id/control (start_manual -> ask -> end_now)
        const mtgStart = await dispatchHttp('POST', '/api/meetings/new/control', {
          action: 'start_manual',
          title: '架构同步会',
        });
        assert.equal(mtgStart.status, 200);
        const mtgId = String(mtgStart.json.meeting_id);

        const mtgAsk = await dispatchHttp('POST', `/api/meetings/${encodeURIComponent(mtgId)}/control`, {
          action: 'ask',
          question: '现在灰度比例是多少？',
        });
        assert.equal(mtgAsk.status, 200);
        assert.ok(mtgAsk.json.whisper);

        // 8. POST /api/briefing/generate
        const briefRes = await dispatchHttp('POST', '/api/briefing/generate', { trigger: 'manual' });
        assert.equal(briefRes.status, 200);
        assert.equal((briefRes.json.briefing as { role: string }).role, 'chief_briefing');

        // 9. GET /api/events SSE stream emits initial badge + lane.status + live events!
        const sseChunks: string[] = [];
        const sseSocket = new Socket();
        const sseReq = new IncomingMessage(sseSocket);
        sseReq.method = 'GET';
        sseReq.url = '/api/events';
        const sseRes = new ServerResponse(sseReq);
        (sseRes as unknown as { write: (c: unknown) => boolean }).write = (c: unknown) => {
          sseChunks.push(String(c));
          return true;
        };
        rt.httpServer.server.emit('request', sseReq, sseRes);
        await new Promise((r) => setTimeout(r, 20));
        rt.bus.emit({ type: 'matter.countdown', matter_id: 'm1', session_key: 'lark:oc_api_test', countdown_ends_at: Date.now() + 30_000, remaining_ms: 30_000 });
        await new Promise((r) => setTimeout(r, 15));
        sseReq.emit('close');
        const combinedSse = sseChunks.join('');
        assert.ok(combinedSse.includes('event: badge'));
        assert.ok(combinedSse.includes('event: lane.status'));
        assert.ok(combinedSse.includes('event: matter.countdown'));
      } finally {
        await rt.stop();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('9. Audit #29 regressions: app-server -c model placement & Sentinel offset cursor, fallback abort kill, Delegation person/observe/CAS/payload_sha, Peek anti-collapse, badge 2.0 & ledger undo sync, paused meeting no-restart, Worktree read-only guard & Pulse SQL host extraction', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ghost-lark-audit29-'));
    try {
      // 9a. app-server CLI args MUST put `-c model=...` BEFORE `app-server --stdio` (NEVER `-m` after `app-server`!),
      // AND persistent Sentinel JSONL cursor MUST capture Turn #2+ intercepted writes without losing proposals.
      const sentinelFile = join(tmp, 'app-server-sentinel.jsonl');
      writeFileSync(sentinelFile, '', 'utf8');
      let spawnedArgs: string[] = [];
      const appServerRt = new CodexAppServerRuntime({
        defaultModel: 'gpt-5.4-codex',
        preferAppServer: true,
        sentinelProposalPath: sentinelFile,
        spawnFn: (_bin, args) => {
          spawnedArgs = [...args];
          // Spawn a short script that exits immediately after capturing args
          return spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['pipe', 'pipe', 'pipe'] });
        },
      });
      await appServerRt.ensureConnected();
      appServerRt.close();
      const appServerIdx = spawnedArgs.indexOf('app-server');
      const modelCfgIdx = spawnedArgs.indexOf('model="gpt-5.4-codex"');
      assert.ok(appServerIdx > 0, 'app-server subcommand must appear after global -c model override');
      assert.ok(modelCfgIdx >= 0 && modelCfgIdx < appServerIdx, '-c model=... MUST precede app-server');
      assert.equal(spawnedArgs.includes('-m'), false, 'MUST NEVER pass -m after app-server');

      // Sentinel offset cursor across multiple turns
      const off1 = appServerRt.snapshotSentinelOffset();
      writeFileSync(
        sentinelFile,
        JSON.stringify({ tool: 'lark-cli', args: ['im', '+messages-send', '--chat-id', 'oc_1', '--text', 't1'], reason: 'blocked', timestamp: 1 }) + '\n',
        { flag: 'a' },
      );
      const r1 = appServerRt.readSentinelProposalsSince(off1);
      assert.equal(r1.proposals.length, 1);
      writeFileSync(
        sentinelFile,
        JSON.stringify({ tool: 'git', args: ['push', 'origin', 'ghost/fix'], reason: 'blocked git push', timestamp: 2 }) + '\n',
        { flag: 'a' },
      );
      const r2 = appServerRt.readSentinelProposalsSince(r1.nextOffset);
      assert.equal(r2.proposals.length, 1);
      assert.equal(r2.proposals[0]?.tool, 'git');

      // 9b. selectAdaptiveEffort evaluates ONLY userText (not memory keywords like PR/MR/bytedcli)
      const effortShort = selectAdaptiveEffort({
        sessionKey: 'lark:oc_normal',
        prompt: 'REPOS.md contains bytedcli and PR and worktree rules\nUser: 收到明天见',
        userText: '收到明天见',
        taskKind: 'triage',
      });
      assert.equal(effortShort.effort, 'low', 'Memory keywords MUST NOT inflate simple greeting to high effort');

      // 9c. exec_fallback interruptActiveTurn aborts signal cleanly & kills active fallback turn
      let receivedAbortSignal = false;
      const slowFallbackRunner: CodexRunnerPort = {
        async exec<T>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
          return new Promise<CodexExecResult<T>>((resolve) => {
            opts.signal?.addEventListener('abort', () => {
              receivedAbortSignal = true;
              resolve({ ok: false, threadId: null, output: null, rawText: '', error: 'interrupted' });
            });
          });
        },
        async resume<T>(): Promise<CodexExecResult<T>> {
          return { ok: true, threadId: null, output: null, rawText: '' };
        },
      };
      const fbRt = new CodexAppServerRuntime({
        preferAppServer: false,
        fallbackRunner: slowFallbackRunner,
      });
      const fbTurn = fbRt.runTurn({
        sessionKey: 'lark:oc_fb',
        sessionTitle: 'Fallback测试',
        prompt: '慢慢查',
        userText: '慢慢查',
        cwd: tmp,
      });
      await new Promise((r) => setTimeout(r, 15));
      const fbInt = await fbRt.interruptActiveTurn('lark:oc_fb');
      assert.equal(fbInt.interrupted, true);
      assert.equal(receivedAbortSignal, true, 'exec_fallback interrupt MUST trigger AbortSignal to kill child');
      const fbRes = await fbTurn;
      assert.equal(fbRes.interrupted, true);
      fbRt.close();

      // 9d. DelegationEngine pre-send triple hardening:
      // (i) person rule works after countdown; (ii) downgrade to `observe` aborts auto-send;
      // (iii) intercept during async freshness check aborts send via atomic CAS; (iv) payload_sha CAS!
      let nowMs = new Date(2026, 10, 29, 14, 0, 0).getTime();
      const db = new SpyDb(':memory:');
      const bus = new EventBus();
      const triggers = defaultTriggersConfig();
      const repos = defaultReposConfig();
      let sentCount = 0;
      const mockLarkCmd: CommandRunner = {
        async run() {
          sentCount += 1;
          return { code: 0, stdout: JSON.stringify({ data: { message_id: `om_s_${sentCount}` } }), stderr: '' };
        },
      };
      const holdFreshness: { resolve?: (v: boolean) => void } = {};
      const cards = new CardStore(db, bus, { triggers, now: () => nowMs });
      const executor = new ActionExecutor({
        db,
        cards,
        bus,
        triggers,
        repos,
        stateDir: tmp,
        runner: mockLarkCmd,
        now: () => nowMs,
      });
      const delegation = new DelegationEngine({
        db,
        bus,
        executor,
        triggers,
        freshness: {
          hasHumanReply: async (_chatId, afterMsgId) => {
            if (afterMsgId === 'om_race') {
              return new Promise<boolean>((r) => {
                holdFreshness.resolve = r;
              });
            }
            return false;
          },
        },
        now: () => nowMs,
      });
      db.setUserState({ idle: 2, locked: false, in_meeting: false }, nowMs);
      db.upsertSession({ session_key: 'lark:oc_person', kind: 'lark', subkind: 'p2p', title: '张三' }, nowMs);

      // (i) Person rule persists sender_id/sender_name and succeeds at countdown expiry
      delegation.upsertRule({
        scope_type: 'person',
        scope_target: 'ou_zhangsan',
        category: 'fact',
        mode: 'delayed_auto',
        delay_seconds: 10,
        label: '张三事实类 10s 延时代发',
        note: '常用合作同学',
      });
      const mPerson = await delegation.createOrUpdateMatter({
        origin_session_key: 'lark:oc_person',
        origin_title: '张三',
        anchor_msg_id: 'om_p1',
        sender_id: 'ou_zhangsan',
        sender_name: '张三',
        kind: 'reply',
        category: 'fact',
        title: '同步进展',
        judgment: '纯事实回复',
        draft_text: '已合入主干',
      });
      assert.equal(mPerson.matter.status, 'delayed_countdown');
      assert.equal(mPerson.matter.sender_id, 'ou_zhangsan');
      nowMs += 11_000;
      await delegation.tickCountdowns();
      assert.equal(db.getMatter(mPerson.matter.id)?.status, 'sent', 'Person-scoped rule MUST auto-send on expiry');

      // (ii) Rule downgraded to `observe` mid-countdown MUST abort auto-send
      const mObs = await delegation.createOrUpdateMatter({
        origin_session_key: 'lark:oc_person',
        origin_title: '张三',
        anchor_msg_id: 'om_p2',
        sender_id: 'ou_zhangsan',
        sender_name: '张三',
        kind: 'reply',
        category: 'fact',
        title: '第二条事实',
        judgment: '测试降级观察',
        draft_text: '不应该发出去',
      });
      assert.equal(mObs.matter.status, 'delayed_countdown');
      delegation.upsertRule({
        scope_type: 'person',
        scope_target: 'ou_zhangsan',
        category: 'fact',
        mode: 'observe',
      });
      // Also verify rule update preserved existing `label`, `delay_seconds`, `note`!
      const updatedRule = db.listDelegationRules().find((r) => r.scope_target === 'ou_zhangsan');
      assert.equal(updatedRule?.label, '张三事实类 10s 延时代发');
      assert.equal(updatedRule?.delay_seconds, 10);
      assert.equal(updatedRule?.note, '常用合作同学');
      nowMs += 11_000;
      const beforeObsCount = sentCount;
      await delegation.tickCountdowns();
      assert.equal(sentCount, beforeObsCount, 'Downgrading rule to observe MUST block auto-send');
      assert.equal(db.getMatter(mObs.matter.id)?.status, 'dismissed');

      // (iii) Intercept during async freshness probe MUST abort auto-send via atomic CAS!
      delegation.upsertRule({
        scope_type: 'person',
        scope_target: 'ou_zhangsan',
        category: 'fact',
        mode: 'delayed_auto',
        delay_seconds: 10,
      });
      const mRace = await delegation.createOrUpdateMatter({
        origin_session_key: 'lark:oc_person',
        origin_title: '张三',
        anchor_msg_id: 'om_race',
        sender_id: 'ou_zhangsan',
        sender_name: '张三',
        kind: 'reply',
        category: 'fact',
        title: '竞态拦下测试',
        judgment: '测试 TOCTOU',
        draft_text: '被拦下绝不能发出',
      });
      nowMs += 11_000;
      const beforeRaceCount = sentCount;
      const tickPromise = delegation.tickCountdowns();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(db.getMatter(mRace.matter.id)?.status, 'executing', 'Atomic CAS MUST claim executing before freshness await');
      await delegation.actOnMatter(mRace.matter.id, { action: 'intercept', via: 'web' });
      holdFreshness.resolve?.(false);
      await tickPromise;
      assert.equal(sentCount, beforeRaceCount, 'Intercept during freshness await MUST prevent send!');
      assert.equal(db.getMatter(mRace.matter.id)?.status, 'intercepted');

      // (iv) payload_sha CAS rejects stale mobile card approval!
      const staleAct = await delegation.actOnMatter(mRace.matter.id, {
        action: 'approve',
        payload_sha: 'wrong_stale_sha',
        via: 'feishu',
      });
      assert.equal(staleAct.ok, false);
      assert.equal(staleAct.error, 'stale_matter_revision');

      // 9e. SQL WHERE host extraction blocks query/userinfo bypasses directly inside SQLite!
      const bypassDbPath = join(tmp, 'bypass-history.sqlite');
      const hDb = new DatabaseSync(bypassDbPath);
      hDb.exec(`CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INT, last_visit_time INT)`);
      hDb.prepare('INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)').run(
        'https://private-bank.example.com/search?q=https://code.byted.org/foo',
        '私人查询参数绕过尝试',
        5,
        13410000000000000n,
      );
      hDb.prepare('INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)').run(
        'https://foo.feishu.cn@evil.example.com/phish',
        'Userinfo绕过尝试',
        2,
        13410000000000000n,
      );
      hDb.prepare('INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)').run(
        'https://code.byted.org:8443/team/repo/merge_requests/99',
        '合法研发链接',
        3,
        13410000000000000n,
      );
      // Execute BROWSER_HISTORY_WHITELIST_SQL directly to prove SQL itself returns ZERO bypass rows!
      const rawSqlStmt = hDb.prepare(BROWSER_HISTORY_WHITELIST_SQL);
      rawSqlStmt.setReadBigInts(true);
      const rawSqlRows = rawSqlStmt.all(20) as Array<{ url: string }>;
      hDb.close();
      assert.equal(rawSqlRows.length, 1, 'SQL WHERE host extraction MUST reject query & userinfo bypasses BEFORE JS memory!');
      assert.equal(rawSqlRows[0]?.url, 'https://code.byted.org:8443/team/repo/merge_requests/99');

      // 9f. Full runtime checks: Peek anti-collapse, badge 2.0 in counts + top-level, ledger fields + undo sync,
      // paused meeting NEVER restarted by 5s heartbeat, Worktree failure locks read-only!
      const rtDir = join(tmp, 'rt-audit29');
      const rtTriggers = defaultTriggersConfig();
      const rtRepos = defaultReposConfig();
      let earSpawns = 0;
      const rt = createSpyRuntime({
        stateDir: rtDir,
        triggers: rtTriggers,
        repos: rtRepos,
        unifiedCognition: true,
        codexRunner: makeMockCodex(() => '收到，已处理'),
        commandRunner: mockLarkCmd,
        spawnEar: () => {
          earSpawns += 1;
          return spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
            stdio: ['ignore', 'ignore', 'ignore'],
          });
        },
        worktree: {
          async fetch() {},
          async create() {
            throw new Error('simulated worktree creation failure');
          },
          async remove() {},
          async rebaseDryRun() { return { ok: true, conflicts: [] }; },
          async rebase() { return { ok: true }; },
          async diffStat() { return { files: 0, insertions: 0, deletions: 0, changedFiles: [], diff: '' }; },
          async changedFiles() { return []; },
          async fileSha() { return 'abc'; },
          async headSha() { return 'deadbeef'; },
          async commitAll() { return 'deadbeef'; },
          async push() {},
          async snapshotCandidateTree() { return 'tree1'; },
          async diffTrees() { return { files: 0, insertions: 0, deletions: 0, changedFiles: [], diff: '' }; },
          async lockFileInTree() { return { path: 'a.ts', mode: '100644', blobSha: 'blob1' }; },
          async commitTree() { return 'deadbeef'; },
        },
      });
      const dispatch = (method: string, pathUrl: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> =>
        new Promise((resolvePromise) => {
          const socket = new Socket();
          const req = new IncomingMessage(socket);
          req.method = method;
          req.url = pathUrl;
          req.headers = { 'content-type': 'application/json' };
          const res = new ServerResponse(req);
          const chunks: Buffer[] = [];
          const origEnd = res.end.bind(res);
          res.write = ((chunk: unknown) => {
            if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            return true;
          }) as typeof res.write;
          res.end = ((chunk?: unknown) => {
            if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            const raw = Buffer.concat(chunks).toString('utf8');
            let parsed: Record<string, unknown> = {};
            try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch { parsed = { raw }; }
            resolvePromise({ status: res.statusCode, json: parsed });
            return origEnd();
          }) as typeof res.end;
          rt.httpServer.server.emit('request', req, res);
          if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)));
          req.emit('end');
        });

      try {
        // Peek anti-collapse: GET /api/sessions/:key?peek=1 MUST NOT set seen_in_origin_at!
        rt.db.upsertSession({ session_key: 'lark:oc_peek', kind: 'lark', subkind: 'p2p', title: '李四' });
        const mPeek = await rt.delegation.createOrUpdateMatter({
          origin_session_key: 'lark:oc_peek',
          origin_title: '李四',
          kind: 'reply',
          category: 'fact',
          title: 'Peek防误折测试',
          judgment: '测试 peek=1',
          draft_text: '好的马上看',
        });
        const peekRes = await dispatch('GET', '/api/sessions/lark%3Aoc_peek?peek=1');
        assert.equal(peekRes.status, 200);
        assert.equal(rt.db.getMatter(mPeek.matter.id)?.seen_in_origin_at, null, '?peek=1 MUST NOT set seen_in_origin_at');
        const realOpen = await dispatch('GET', '/api/sessions/lark%3Aoc_peek');
        assert.equal(realOpen.status, 200);
        assert.notEqual(rt.db.getMatter(mPeek.matter.id)?.seen_in_origin_at, null, 'Real open MUST set seen_in_origin_at');

        // Approve -> Ledger convenience fields -> Undo marks session_messages.rich_meta.undone = true!
        const approved = await dispatch('POST', `/api/matters/${encodeURIComponent(mPeek.matter.id)}/act`, {
          action: 'approve',
          via: 'web',
        });
        assert.equal(approved.status, 200);
        const ledgerId = String(approved.json.ledger_id);
        const ledgerRes = await dispatch('GET', '/api/ledger?limit=5');
        const ledgerArr = ledgerRes.json.ledger as Array<Record<string, unknown>>;
        const firstLedger = ledgerArr.find((l) => l.id === ledgerId)!;
        assert.ok(String(firstLedger.summary).includes('Peek防误折测试'));
        assert.equal(firstLedger.preview, '好的马上看');
        assert.equal(firstLedger.can_undo, true);
        assert.ok(typeof firstLedger.created_at === 'number');

        const updatedMsgs: string[] = [];
        rt.bus.subscribe((ev) => {
          if (ev.type === 'message.updated' && ev.message.rich_meta.undone) {
            updatedMsgs.push(ev.message.id);
          }
        });
        const undoRes = await dispatch('POST', `/api/undo/${encodeURIComponent(ledgerId)}`);
        assert.equal(undoRes.status, 200);
        assert.ok(updatedMsgs.length >= 1, 'Undo MUST mark session_messages.rich_meta.undone = true and emit message.updated');

        // Badge 2.0 fields in BOTH top-level & counts on /api/status and /api/bootstrap-state
        await dispatch('POST', '/api/delegation/pause', { paused: true, duration_minutes: 30 });
        const statusRes = await dispatch('GET', '/api/status');
        assert.equal((statusRes.json.badge as Record<string, unknown>).global_paused, true);
        assert.equal(statusRes.json.global_paused, true);
        const bootRes = await dispatch('GET', '/api/bootstrap-state');
        assert.equal('activeMeetingId' in bootRes.json, true);
        assert.equal('meetingPaused' in bootRes.json, true);

        // Meeting pause MUST NOT be restarted by subsequent 5s `in_meeting: true` Mac heartbeats!
        const mtgStart = await dispatch('POST', '/api/meetings/new/control', {
          action: 'start_manual',
          title: '隐私暂停测试会',
        });
        const mtgId = String(mtgStart.json.meeting_id);
        const spawnsAfterStart = earSpawns;
        assert.equal(spawnsAfterStart, 1);
        const pauseRes = await dispatch('POST', '/api/meetings/live/control', { action: 'pause' });
        assert.equal(pauseRes.status, 200);
        assert.equal(pauseRes.json.paused, true);
        await dispatch('POST', '/api/state', { in_meeting: true, mic_busy: true, front_app: 'Lark' });
        assert.equal(earSpawns, spawnsAfterStart, 'Paused meeting MUST NOT restart spy-ear on in_meeting heartbeat!');

        // Worktree failure MUST lock sandbox_mode='read-only' instead of silently mutating main repo!
        const fakeRepo = join(tmp, 'fake-git-repo');
        mkdirSync(join(fakeRepo, '.git'), { recursive: true });
        const wtOpen = await rt.twin.openOrCreateSession({
          kind: 'codex',
          repo_path: fakeRepo,
          title: '失败保护测试',
          create_worktree: true,
        });
        assert.equal(wtOpen.ok, true);
        assert.equal(wtOpen.session?.metadata?.sandbox_mode, 'read-only', 'Failed worktree MUST lock read-only mode');
        assert.ok(String(wtOpen.session?.subtitle).includes('只读保护'));

        // Mobile Matter card thread reply routes into original session whisper thread!
        const mCard = await rt.delegation.createOrUpdateMatter({
          origin_session_key: 'lark:oc_peek',
          origin_title: '李四',
          kind: 'reply',
          category: 'fact',
          title: '手机话题回复路由测试',
          judgment: '待批',
          draft_text: '草稿1',
        });
        rt.db.attachMatterFeishuMessage(mCard.matter.id, 'om_feishu_card_999');
        await rt.larkWsSensor.handleIncomingMessage({
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_29' } },
            message: {
              message_id: 'om_mobile_thread_reply',
              chat_id: 'oc_bot_dm',
              chat_type: 'p2p',
              message_type: 'text',
              root_id: 'om_feishu_card_999',
              content: JSON.stringify({ text: '帮我改成周三下午再同步' }),
            },
          },
        });
        await rt.flushPending();
        const peekMsgs = rt.db.listSessionMessages('lark:oc_peek', 20);
        assert.ok(
          peekMsgs.some((m) => m.role === 'whisper_user' && m.content.includes('周三下午')),
          'Mobile reply under Matter card MUST route to original session whisper thread',
        );
      } finally {
        await rt.stop();
      }
      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
