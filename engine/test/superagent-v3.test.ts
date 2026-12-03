import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDecisionA2UICard } from '../src/autonomy.js';
import {
  BurstCoalescer,
  extractCodebaseSlugFromRemoteUrl,
  MAX_RING_PER_CHANNEL,
  resolveCodebaseSlugForRepo,
  type CoalescedBurstEvent,
} from '../src/funnel.js';
import { createSpyRuntime } from '../src/main.js';
import { MemoryManager } from '../src/memory.js';
import type {
  A2UICardBlock,
  CodexRunnerPort,
  CommandRunner,
  SessionMessage,
} from '../src/types.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

function makeMockCodex(responder: (prompt: string) => string): CodexRunnerPort {
  let seq = 0;
  return {
    async exec<T = unknown>(opts: { prompt: string; onEvent?: (ev: Record<string, unknown>) => void }) {
      seq += 1;
      const text = responder(opts.prompt);
      opts.onEvent?.({
        type: 'item.completed',
        item: { type: 'agent_message', text },
      });
      let parsed: T | null = null;
      try {
        parsed = JSON.parse(text) as T;
      } catch {
        parsed = null;
      }
      return { ok: true, threadId: `thr_v3_${seq}`, output: parsed, rawText: text };
    },
    async resume<T = unknown>(opts: {
      threadId: string;
      prompt: string;
      onEvent?: (ev: Record<string, unknown>) => void;
    }) {
      const text = responder(opts.prompt);
      opts.onEvent?.({
        type: 'item.completed',
        item: { type: 'agent_message', text },
      });
      let parsed: T | null = null;
      try {
        parsed = JSON.parse(text) as T;
      } catch {
        parsed = null;
      }
      return { ok: true, threadId: opts.threadId, output: parsed, rawText: text };
    },
  };
}

interface HttpDispatchResult {
  status: number;
  headers: Record<string, string | number | string[] | undefined>;
  body: Buffer;
  text: string;
  json: Record<string, unknown>;
}

function dispatchHttp(
  rt: ReturnType<typeof createSpyRuntime>,
  method: string,
  urlPath: string,
  body?: Record<string, unknown>,
): Promise<HttpDispatchResult> {
  return new Promise((resolvePromise) => {
    const fakeSocket = new Socket();
    const req = new IncomingMessage(fakeSocket);
    req.method = method;
    req.url = urlPath;
    req.headers = { 'content-type': 'application/json' };
    const res = new ServerResponse(req);
    const chunks: Buffer[] = [];
    const capturedHeaders: Record<string, string | number | string[] | undefined> = {};
    const origWriteHead = res.writeHead.bind(res);
    (res as unknown as { writeHead: (...a: unknown[]) => ServerResponse }).writeHead = (
      statusCode: unknown,
      ...rest: unknown[]
    ) => {
      const codeNum = Number(statusCode);
      res.statusCode = codeNum;
      const maybeHdrs = rest.find((x) => x && typeof x === 'object') as
        | Record<string, string | number | string[] | undefined>
        | undefined;
      if (maybeHdrs) {
        for (const [k, v] of Object.entries(maybeHdrs)) {
          capturedHeaders[k.toLowerCase()] = v;
        }
      }
      return origWriteHead(codeNum, ...(rest as []));
    };
    (res as unknown as { write: (...a: unknown[]) => boolean }).write = (chunk: unknown) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    };
    (res as unknown as { end: (...a: unknown[]) => ServerResponse }).end = (chunk?: unknown) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      const buf = Buffer.concat(chunks);
      const text = buf.toString('utf8');
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = { raw: text };
      }
      const mergedHeaders: Record<string, string | number | string[] | undefined> = {
        ...(res.getHeaders() as Record<string, string | number | string[] | undefined>),
        ...capturedHeaders,
      };
      resolvePromise({
        status: res.statusCode,
        headers: mergedHeaders,
        body: buf,
        text,
        json: parsed,
      });
      return res;
    };

    rt.httpServer.server.emit('request', req, res);
    process.nextTick(() => {
      if (body !== undefined) {
        req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
      }
      req.emit('end');
    });
  });
}

describe('AIU-SPY 3.0 · Personal SuperAgent Engine', () => {
  it('1. Feishu backgrounding + Agent Sessions sidebar filtering + topic:<slug> smart routing + /api/channels/lark/:chatId/context', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'spy-v3-sessions-'));
    try {
      const rt = createSpyRuntime({
        stateDir: tmp,
        dbPath: join(tmp, 'spy.db'),
        unifiedCognition: true,
        preferAppServer: false,
        burstWindowMs: 0,
        commandRunner: {
          async run() {
            return { code: 0, stdout: '{}', stderr: '' };
          },
        },
        codexRunner: makeMockCodex((prompt) => {
          if (prompt.includes('支付灰度上线')) {
            return [
              '支付网关灰度已切至 30%，需要你决定是否今晚推全。',
              '<twin_action>{"kind":"propose_matter","category":"commitment","priority":"interrupt","title":"支付灰度推全确认","judgment":"涉及线上发布排期承诺，先请你拍板","confidence":0.82,"draft_text":"支付灰度 30% 观测稳定，建议明早 10 点推全"}</twin_action>',
            ].join('\n');
          }
          if (prompt.includes('新业务入驻评审')) {
            return [
              '收到一个新的跨团队评审请求，需要你决定回复口径。',
              '<twin_action>{"kind":"propose_matter","category":"commitment","priority":"briefing","title":"新业务入驻评审排期","judgment":"涉及时间承诺，先由你确认","confidence":0.78,"draft_text":"本周四下午 3 点可以拉会评审"}</twin_action>',
            ].join('\n');
          }
          return '收到，已整理同步。';
        }),
        acquireLock: false,
      });

      try {
        // Seed a raw Feishu channel + a topic session
        const openLark = await dispatchHttp(rt, 'POST', '/api/sessions/open', {
          kind: 'lark',
          chat_id: 'oc_pay_group',
          title: '支付网关发布群',
        });
        assert.equal(openLark.status, 200);
        assert.equal((openLark.json.session as { session_key: string }).session_key, 'lark:oc_pay_group');

        const openTopic = await dispatchHttp(rt, 'POST', '/api/sessions/open', {
          kind: 'topic',
          title: '支付网关灰度上线',
          summary: '跟踪支付网关 3.0 灰度、压测和推全窗口',
          chat_id: 'oc_pay_group',
          keywords: ['支付灰度上线', '支付网关'],
        });
        assert.equal(openTopic.status, 200);
        const topicSession = openTopic.json.session as { session_key: string; kind: string; title: string };
        assert.ok(topicSession.session_key.startsWith('topic:'));
        assert.equal(topicSession.kind, 'topic');

        // Default /api/bootstrap-state & /api/sessions MUST exclude raw lark:* channels!
        const boot = await dispatchHttp(rt, 'GET', '/api/bootstrap-state');
        assert.equal(boot.status, 200);
        const bootSessions = boot.json.sessions as Array<{ session_key: string; kind: string; title: string }>;
        assert.equal(bootSessions[0]?.session_key, 'chief');
        assert.equal(bootSessions[0]?.title, '🏠 主分身');
        assert.ok(bootSessions.some((s) => s.session_key === topicSession.session_key));
        assert.ok(!bootSessions.some((s) => s.kind === 'lark'), 'default bootstrap-state MUST NOT list raw lark:*');

        const defaultSessions = await dispatchHttp(rt, 'GET', '/api/sessions');
        assert.equal(defaultSessions.status, 200);
        const defaultList = defaultSessions.json.sessions as Array<{ session_key: string; kind: string }>;
        assert.ok(!defaultList.some((s) => s.kind === 'lark'), 'default /api/sessions MUST exclude lark:*');
        assert.ok(defaultList.some((s) => s.session_key === topicSession.session_key));

        // Explicit ?include_channels=1 includes lark:* channels
        const withChannels = await dispatchHttp(rt, 'GET', '/api/sessions?include_channels=1');
        assert.equal(withChannels.status, 200);
        const allList = withChannels.json.sessions as Array<{ session_key: string }>;
        assert.ok(allList.some((s) => s.session_key === 'lark:oc_pay_group'));

        // Incoming Feishu message matching bound topic chat_id routes its A2UI decision card DIRECTLY into topic:*!
        const ingTopic = await rt.feishuMirror.ingestMessage(
          {
            message_id: 'om_pay_1',
            chat_id: 'oc_pay_group',
            chat_type: 'group',
            sender_id: 'ou_alice',
            sender_name: 'Alice',
            sender_type: 'user',
            text: '支付灰度上线今晚能直接推全吗？',
            create_time: Date.now(),
          },
          { name: '支付网关发布群', member_count: 15 },
        );
        assert.equal(ingTopic.filteredByTier0, false);
        const topicMsgs = rt.db.listSessionMessages(topicSession.session_key, 20);
        const topicCardMsg = topicMsgs.find((m) => m.rich_meta.a2ui?.card_kind === 'decision');
        assert.ok(topicCardMsg, 'matched project message MUST route A2UI card directly into topic:* session');
        assert.equal(topicCardMsg.rich_meta.origin_chat_id, 'oc_pay_group');

        // Incoming Feishu message NOT matching any active project routes into `chief` WITH `[↗ 拆为独立项目 Session 深聊]`!
        await rt.feishuMirror.ingestMessage(
          {
            message_id: 'om_new_biz_1',
            chat_id: 'oc_dm_bob',
            chat_type: 'p2p',
            sender_id: 'ou_bob',
            sender_name: 'Bob',
            sender_type: 'user',
            text: '新业务入驻评审啥时候能定个时间？',
            create_time: Date.now() + 1000,
          },
          { name: 'Bob', chat_type: 'p2p', member_count: 2 },
        );
        const chiefMsgs = rt.db.listSessionMessages('chief', 30);
        const chiefDecision = chiefMsgs.find(
          (m) => m.rich_meta.a2ui?.card_kind === 'decision' && m.rich_meta.origin_chat_id === 'oc_dm_bob',
        );
        assert.ok(chiefDecision, 'unmatched complex topic MUST report in chief');
        const spawnBtn = chiefDecision.rich_meta.a2ui?.actions?.find(
          (a) => a.command.kind === 'spawn_topic_session',
        );
        assert.ok(spawnBtn, 'chief decision card MUST include spawn_topic_session 1-click button');

        // Click `[↗ 拆为独立项目 Session 深聊]` via POST /api/a2ui/action -> spawns a new topic:* session!
        const spawnRes = await dispatchHttp(rt, 'POST', '/api/a2ui/action', {
          message_id: chiefDecision.id,
          session_key: 'chief',
          button_id: spawnBtn.id,
          command: spawnBtn.command,
        });
        assert.equal(spawnRes.status, 200);
        assert.equal(spawnRes.json.ok, true);
        const spawned = spawnRes.json.session as { session_key: string; kind: string };
        assert.ok(spawned.session_key.startsWith('topic:'));
        assert.equal(spawned.kind, 'topic');

        // GET /api/channels/lark/:chatId/context returns chronological merged context + applink!
        const ctxRes = await dispatchHttp(rt, 'GET', '/api/channels/lark/oc_pay_group/context');
        assert.equal(ctxRes.status, 200);
        assert.equal(ctxRes.json.ok, true);
        assert.equal(ctxRes.json.chat_id, 'oc_pay_group');
        assert.ok(String(ctxRes.json.applink).includes('openChatId=oc_pay_group'));
        const ctxMsgs = ctxRes.json.messages as Array<{ content: string }>;
        assert.ok(ctxMsgs.some((m) => m.content.includes('支付灰度上线今晚能直接推全吗')));
      } finally {
        await rt.stop();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('2. 4-Tier Anti-Explosion Funnel (80-msg ring buffer cap, Tier 0 zero-LLM sieve, Tier 1 BurstCoalescer & PlatformConnectors watermark/backoff/security)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'spy-v3-funnel-'));
    let codexCalls = 0;
    let meegoPollCount = 0;
    let codebasePollCount = 0;
    let clockMs = 1_770_000_000_000;

    try {
      const mockCmd: CommandRunner = {
        async run(cmd, args) {
          if (cmd === 'bytedcli' && args.includes('meego') && args.includes('todo')) {
            meegoPollCount += 1;
            const items =
              meegoPollCount <= 2
                ? [{ id: 'MG-101', name: '修复重试风暴', status: '进行中', updated_at: '2026-11-29T10:00:00Z' }]
                : [
                    { id: 'MG-101', name: '修复重试风暴', status: '进行中', updated_at: '2026-11-29T10:00:00Z' },
                    { id: 'MG-102', name: '新增灰度指标', status: '待处理', updated_at: '2026-11-29T11:00:00Z' },
                  ];
            return { code: 0, stdout: JSON.stringify(items), stderr: '' };
          }
          if (cmd === 'bytedcli' && args.includes('codebase') && args.includes('mr')) {
            codebasePollCount += 1;
            return {
              code: 0,
              stdout: JSON.stringify([
                {
                  iid: 42,
                  title: 'feat(gateway): circuit breaker v2',
                  state: 'opened',
                  repo: 'pay-gateway',
                  web_url: 'https://code.byted.org/team/pay-gateway/merge_requests/42',
                  updated_at: '2026-11-29T10:05:00Z',
                },
              ]),
              stderr: '',
            };
          }
          return { code: 0, stdout: '[]', stderr: '' };
        },
      };

      const rt = createSpyRuntime({
        stateDir: tmp,
        dbPath: join(tmp, 'spy.db'),
        unifiedCognition: true,
        preferAppServer: false,
        burstWindowMs: 0,
        commandRunner: mockCmd,
        codexRunner: makeMockCodex(() => {
          codexCalls += 1;
          return '收到，已核实。';
        }),
        now: () => clockMs,
        acquireLock: false,
      });

      try {
        // 2a. Ring Buffer strict 80-message rolling cap (zero bloat!)
        for (let i = 1; i <= 120; i += 1) {
          rt.db.pushChannelRingMessage(
            {
              channel_key: 'lark:oc_noisy_chat',
              ext_id: `om_ring_${i}`,
              sender_id: 'ou_chatter',
              sender_name: '路人甲',
              sender_type: 'user',
              content: `刷屏消息 #${i}`,
              is_self: false,
              is_at_me: false,
              created_at: clockMs + i * 1000,
            },
            MAX_RING_PER_CHANNEL,
          );
        }
        assert.equal(rt.db.countChannelRingMessages('lark:oc_noisy_chat'), 80);
        const latestRing = rt.db.listChannelRingMessages('lark:oc_noisy_chat', 100);
        assert.equal(latestRing.length, 80);
        assert.equal(latestRing[0]?.ext_id, 'om_ring_41', 'oldest 40 rows MUST be pruned');
        assert.equal(latestRing[79]?.ext_id, 'om_ring_120', 'newest row MUST be retained');

        // 2b. Tier 0 Zero-LLM Sieve drops noisy group chatter & bot spam (stores ONLY in ring buffer, 0 session_messages, 0 LLM calls!)
        const noise1 = await rt.feishuMirror.ingestMessage(
          {
            message_id: 'om_noise_1',
            chat_id: 'oc_random_group',
            chat_type: 'group',
            sender_id: 'ou_colleague',
            sender_name: '同事乙',
            sender_type: 'user',
            text: '今天中午吃什么呀？',
            create_time: clockMs + 200_000,
          },
          { name: '茶水间闲聊群', member_count: 35 },
        );
        assert.equal(noise1.filteredByTier0, true);
        assert.equal(rt.db.listSessionMessages('lark:oc_random_group', 20).length, 0);
        assert.equal(rt.db.countChannelRingMessages('lark:oc_random_group'), 1);

        const botSpam = await rt.feishuMirror.ingestMessage(
          {
            message_id: 'om_bot_1',
            chat_id: 'oc_random_group',
            chat_type: 'group',
            sender_id: 'cli_bot_ci',
            sender_name: 'CI 机器人',
            sender_type: 'app',
            text: '[CI] nightly build passed #8821',
            create_time: clockMs + 201_000,
          },
          { name: '茶水间闲聊群', member_count: 35 },
        );
        assert.equal(botSpam.filteredByTier0, true);
        assert.equal(rt.db.listSessionMessages('lark:oc_random_group', 20).length, 0);
        assert.equal(rt.db.countChannelRingMessages('lark:oc_random_group'), 2);
        assert.equal(codexCalls, 0, 'Tier 0 filtered noise MUST spend ZERO LLM tokens!');

        // When @me happens in the same group -> passes Tier 0 and retains ring context!
        const atMe = await rt.feishuMirror.ingestMessage(
          {
            message_id: 'om_at_me_1',
            chat_id: 'oc_random_group',
            chat_type: 'group',
            sender_id: 'ou_colleague',
            sender_name: '同事乙',
            sender_type: 'user',
            text: '@我 帮忙看下上面的构建号',
            is_at_me: true,
            create_time: clockMs + 202_000,
          },
          { name: '茶水间闲聊群', member_count: 35 },
        );
        assert.equal(atMe.filteredByTier0, false);
        assert.equal(atMe.created, true);
        assert.ok(codexCalls >= 1, '@me mention MUST pass Tier 0 into cognition');

        // 2c. Tier 1 Sliding-Window BurstCoalescer merges 3 rapid messages into 1 coalesced burst!
        const flushedBursts: CoalescedBurstEvent[] = [];
        const coalescer = new BurstCoalescer({
          windowMs: 50,
          onFlush: (ev) => {
            flushedBursts.push(ev);
          },
        });
        const baseTier0 = {
          pass: true,
          reasons: ['p2p'],
          matchedWatchers: [],
          matchedSessionKey: null,
          isVipOrBoss: false,
        };
        coalescer.push(
          {
            channel_key: 'lark:oc_burst',
            chat_id: 'oc_burst',
            chat_type: 'p2p',
            ext_id: 'b1',
            sender_id: 'ou_x',
            sender_name: '小李',
            text: '在吗',
            is_self: false,
            is_at_me: false,
            created_at: clockMs,
          },
          baseTier0,
        );
        coalescer.push(
          {
            channel_key: 'lark:oc_burst',
            chat_id: 'oc_burst',
            chat_type: 'p2p',
            ext_id: 'b2',
            sender_id: 'ou_x',
            sender_name: '小李',
            text: '问个事',
            is_self: false,
            is_at_me: false,
            created_at: clockMs + 300,
          },
          baseTier0,
        );
        coalescer.push(
          {
            channel_key: 'lark:oc_burst',
            chat_id: 'oc_burst',
            chat_type: 'p2p',
            ext_id: 'b3',
            sender_id: 'ou_x',
            sender_name: '小李',
            text: '测试环境密码改了吗？',
            is_self: false,
            is_at_me: false,
            created_at: clockMs + 600,
          },
          baseTier0,
        );
        await coalescer.flushAll();
        assert.equal(flushedBursts.length, 1);
        assert.equal(flushedBursts[0]?.message_count, 3);
        assert.ok(flushedBursts[0]?.combined_text.includes('测试环境密码改了吗？'));

        // 2d. Conversational Platform Connector activation + Watermark Dedup + Adaptive Exponential Backoff + Read-only Security Guard
        const activateRes = await dispatchHttp(rt, 'POST', '/api/sessions/chief/message', {
          mode: 'whisper',
          text: '帮我盯一下 Meego 和 Codebase 关于我的消息',
        });
        assert.equal(activateRes.status, 200);
        const aMsg = activateRes.json.assistant_message as SessionMessage;
        assert.equal(aMsg.rich_meta.a2ui?.card_kind, 'connector_added');

        const meegoConnBefore = rt.db.getPlatformConnector('conn_meego_mine');
        const cbConnBefore = rt.db.getPlatformConnector('conn_codebase_mrs');
        assert.equal(meegoConnBefore?.enabled, true);
        assert.equal(cbConnBefore?.enabled, true);

        // Poll #1 -> discovers MG-101, sets cursor, keeps base interval
        const poll1 = await dispatchHttp(rt, 'POST', '/api/connectors/conn_meego_mine/poll', {});
        assert.equal(poll1.status, 200);
        assert.equal((poll1.json.newItems as unknown[]).length, 1);
        const c1 = rt.db.getPlatformConnector('conn_meego_mine')!;
        assert.equal(c1.consecutive_empty, 0);
        assert.equal(c1.current_interval_s, c1.base_interval_s);
        assert.ok(c1.cursor_value.includes('MG-101'));

        // Poll #2 (identical data) -> 0 new items, adaptive backoff increases interval!
        clockMs += 130_000;
        const poll2 = await dispatchHttp(rt, 'POST', '/api/connectors/conn_meego_mine/poll', {});
        assert.equal(poll2.status, 200);
        assert.equal((poll2.json.newItems as unknown[]).length, 0);
        const c2 = rt.db.getPlatformConnector('conn_meego_mine')!;
        assert.equal(c2.consecutive_empty, 1);
        assert.ok(c2.current_interval_s > c2.base_interval_s, 'empty poll MUST back off polling interval');

        // Poll #3 (MG-102 arrives) -> discovers ONLY MG-102 delta, resets backoff to base_interval_s!
        clockMs += 300_000;
        const poll3 = await dispatchHttp(rt, 'POST', '/api/connectors/conn_meego_mine/poll', {});
        assert.equal(poll3.status, 200);
        const p3Items = poll3.json.newItems as Array<{ id: string }>;
        assert.equal(p3Items.length, 1);
        assert.equal(p3Items[0]?.id, 'MG-102');
        const c3 = rt.db.getPlatformConnector('conn_meego_mine')!;
        assert.equal(c3.consecutive_empty, 0);
        assert.equal(c3.current_interval_s, c3.base_interval_s);

        // Codebase MR connector poll also routes MR card into chief!
        const cbPoll = await dispatchHttp(rt, 'POST', '/api/connectors/conn_codebase_mrs/poll', {});
        assert.equal(cbPoll.status, 200);
        assert.equal(codebasePollCount, 1);
        assert.equal((cbPoll.json.newItems as unknown[]).length, 1);

        // Security guard: write/shell-injection commands in custom_cli MUST be rejected!
        const badCustom = await dispatchHttp(rt, 'POST', '/api/connectors', {
          kind: 'custom_cli',
          name: '危险写入测试',
          enabled: true,
          config: { command: 'bytedcli meego update --id 123 && rm -rf /tmp/x' },
        });
        assert.equal(badCustom.status, 400);
        assert.equal(badCustom.json.ok, false);

        const goodCustom = await dispatchHttp(rt, 'POST', '/api/connectors', {
          kind: 'custom_cli',
          name: '只读巡检',
          enabled: true,
          config: { command: 'bytedcli --no-auto-upgrade meego todo list -j' },
        });
        assert.equal(goodCustom.status, 200);
        assert.equal(goodCustom.json.ok, true);
      } finally {
        await rt.stop();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('3. AB Natural Autonomy (auto-execute receipt vs redline/boss decision + 1-click tuning) + White-Box Live Watchers + Confirmation Point 6 Outbound Sniffer', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'spy-v3-autonomy-'));
    const sentLarkTexts: string[] = [];
    let clockMs = 1_770_100_000_000;

    try {
      const rt = createSpyRuntime({
        stateDir: tmp,
        dbPath: join(tmp, 'spy.db'),
        unifiedCognition: true,
        preferAppServer: false,
        selfUserId: 'ou_me_owner',
        burstWindowMs: 0,
        freshness: {
          hasHumanReply: async () => ({ status: 'fresh' }),
        },
        commandRunner: {
          async run(cmd, args) {
            if (cmd === 'lark-cli' && (args.includes('+messages-send') || args.includes('+messages-reply'))) {
              const idx = args.indexOf('--text');
              if (idx >= 0 && args[idx + 1]) sentLarkTexts.push(args[idx + 1]!);
              return {
                code: 0,
                stdout: JSON.stringify({ code: 0, data: { message_id: `om_auto_${sentLarkTexts.length}` } }),
                stderr: '',
              };
            }
            return { code: 0, stdout: '{}', stderr: '' };
          },
        },
        codexRunner: makeMockCodex((prompt) => {
          if (prompt.includes('发版文档链接')) {
            return [
              '对方询问发版文档链接，已从知识库核实准确链接。',
              '<twin_action>{"kind":"propose_matter","category":"fact","priority":"briefing","title":"同步发版文档链接","judgment":"有明确文档依据的可逆事实查询","confidence":0.94,"draft_text":"发版文档在这里：https://bytedance.feishu.cn/docx/doxcnReleaseGuide","evidence":[{"kind":"doc","title":"发版文档","snippet":"doxcnReleaseGuide"}]}</twin_action>',
            ].join('\n');
          }
          if (prompt.includes('本周五上线')) {
            return [
              '对方要求确认本周五上线排期，涉及承诺红线，请由你拍板。',
              '<twin_action>{"kind":"propose_matter","category":"commitment","priority":"interrupt","title":"确认周五上线排期","judgment":"涉及排期承诺红线","confidence":0.95,"draft_text":"没问题，我保证本周五 18 点前准时上线","evidence":[{"kind":"doc","title":"排期表","snippet":"周五"}]}</twin_action>',
            ].join('\n');
          }
          return '收到。';
        }),
        now: () => clockMs,
        acquireLock: false,
      });

      try {
        // 3a. Day-1 AB Natural Autonomy: high-certainty grounded reversible fact auto-executes as user (0 watermark) & posts `receipt` A2UI card!
        await rt.feishuMirror.ingestMessage(
          {
            message_id: 'om_fact_1',
            chat_id: 'oc_peer_zhang',
            chat_type: 'p2p',
            sender_id: 'ou_zhang',
            sender_name: '张三',
            sender_type: 'user',
            text: '麻烦发我一下发版文档链接？',
            create_time: clockMs,
          },
          { name: '张三', chat_type: 'p2p', member_count: 2 },
        );

        assert.equal(sentLarkTexts.length, 1, 'high-certainty grounded fact MUST auto-execute on Day 1');
        assert.ok(sentLarkTexts[0]!.includes('doxcnReleaseGuide'));
        assert.ok(!/AI|分身|自动|bot/i.test(sentLarkTexts[0]!), 'outbound reply MUST carry zero AI watermark');

        const chiefMsgs1 = rt.db.listSessionMessages('chief', 30);
        const receiptMsg = chiefMsgs1.find(
          (m) => m.rich_meta.a2ui?.card_kind === 'receipt' && m.rich_meta.origin_chat_id === 'oc_peer_zhang',
        );
        assert.ok(receiptMsg, 'auto-executed reply MUST emit receipt A2UI card in chief');
        const receiptCard = receiptMsg.rich_meta.a2ui as A2UICardBlock;
        assert.ok((receiptCard.actions ?? []).some((a) => a.command.kind === 'open_feishu_context'));
        assert.ok((receiptCard.actions ?? []).some((a) => a.command.kind === 'undo_ledger'));
        const askFirstBtn = (receiptCard.actions ?? []).find(
          (a) => a.command.kind === 'tune_autonomy' && a.command.payload.direction === 'ask_first',
        );
        assert.ok(askFirstBtn, 'receipt card MUST offer 1-click `[✋ 下次这类先问我]`');

        // 3b. Hard Redline (commitment / schedule promise): NEVER auto-executes even with confidence 0.95 -> emits `decision` A2UI card!
        await rt.feishuMirror.ingestMessage(
          {
            message_id: 'om_commit_1',
            chat_id: 'oc_peer_li',
            chat_type: 'p2p',
            sender_id: 'ou_li',
            sender_name: '李四',
            sender_type: 'user',
            text: '能保证本周五上线吗？',
            create_time: clockMs + 2000,
          },
          { name: '李四', chat_type: 'p2p', member_count: 2 },
        );
        assert.equal(sentLarkTexts.length, 1, 'hard redline commitment MUST NOT auto-send!');
        const decisionMsg = rt.db
          .listSessionMessages('chief', 30)
          .find((m) => m.rich_meta.a2ui?.card_kind === 'decision' && m.rich_meta.origin_chat_id === 'oc_peer_li');
        assert.ok(decisionMsg, 'redline message MUST emit decision A2UI card');

        // 3c. 1-Click Autonomy Tuning (`[✋ 下次这类先问我]`): updates DB + AUTONOMY.md + marks button done + clamps NEXT message in oc_peer_zhang!
        const tuneRes = await dispatchHttp(rt, 'POST', '/api/a2ui/action', {
          message_id: receiptMsg.id,
          session_key: 'chief',
          button_id: askFirstBtn.id,
          command: askFirstBtn.command,
        });
        assert.equal(tuneRes.status, 200);
        assert.equal(tuneRes.json.ok, true);
        assert.ok(rt.memory.read('AUTONOMY.md').includes('ask_first'), 'AUTONOMY.md MUST sync ask_first rule');
        const updatedReceipt = rt.db.getSessionMessage(receiptMsg.id);
        const doneBtn = updatedReceipt?.rich_meta.a2ui?.actions?.find((a) => a.id === askFirstBtn.id);
        assert.equal(doneBtn?.state, 'done', 'clicked A2UI action button MUST transition to state=done');

        // Next identical fact query in oc_peer_zhang now respects the new `ask_first` rule and DOES NOT auto-send!
        await rt.feishuMirror.ingestMessage(
          {
            message_id: 'om_fact_2',
            chat_id: 'oc_peer_zhang',
            chat_type: 'p2p',
            sender_id: 'ou_zhang',
            sender_name: '张三',
            sender_type: 'user',
            text: '再发我一次发版文档链接？',
            create_time: clockMs + 5000,
          },
          { name: '张三', chat_type: 'p2p', member_count: 2 },
        );
        assert.equal(sentLarkTexts.length, 1, 'tuned ask_first rule MUST prevent auto-send on next similar message');

        // Global pause toggle & AUTONOMY.md markdown save via /api/autonomy/tune
        const pauseRes = await dispatchHttp(rt, 'POST', '/api/autonomy/pause', { paused: true });
        assert.equal(pauseRes.status, 200);
        assert.equal(pauseRes.json.paused, true);
        const resumeRes = await dispatchHttp(rt, 'POST', '/api/autonomy/pause', { paused: false });
        assert.equal(resumeRes.status, 200);
        assert.equal(resumeRes.json.paused, false);

        const mdSave = await dispatchHttp(rt, 'POST', '/api/autonomy/tune', {
          markdown: '# AUTONOMY\n- 自定义白盒准则测试\n',
        });
        assert.equal(mdSave.status, 200);
        assert.ok(rt.memory.read('AUTONOMY.md').includes('自定义白盒准则测试'));

        // 3d. Explicit Dynamic LiveWatcher via chat + WATCHERS.md sync + pause/delete via API
        const explicitWatcherChat = await dispatchHttp(rt, 'POST', '/api/sessions/chief/message', {
          mode: 'whisper',
          text: '刚跟王五说的压测审批这件事帮我盯着后续，对方一回复就马上告诉我',
        });
        assert.equal(explicitWatcherChat.status, 200);
        const watcherCardMsg = explicitWatcherChat.json.assistant_message as SessionMessage;
        assert.equal(watcherCardMsg.rich_meta.a2ui?.card_kind, 'watcher_created');
        const createdWatcherId = watcherCardMsg.rich_meta.watcher_id!;
        assert.ok(createdWatcherId);
        assert.ok(rt.memory.read('WATCHERS.md').includes(createdWatcherId));

        const patchW = await dispatchHttp(rt, 'PATCH', `/api/watchers/${createdWatcherId}`, { status: 'paused' });
        assert.equal(patchW.status, 200);
        assert.equal((patchW.json.watcher as { status: string }).status, 'paused');
        const delW = await dispatchHttp(rt, 'DELETE', `/api/watchers/${createdWatcherId}`);
        assert.equal(delW.status, 200);
        assert.equal(delW.json.deleted, true);

        // 3e. Confirmation Point 6: Outbound self-message follow-up sniffer (`auto_sniffed` read-only watcher + peer reply trigger + overdue expiry!)
        await rt.feishuMirror.ingestMessage(
          {
            message_id: 'om_self_followup_1',
            chat_id: 'oc_perf_group',
            chat_type: 'group',
            sender_id: 'ou_me_owner',
            sender_name: '我',
            sender_type: 'user',
            text: '压测报告好了发我一下，等你结果',
            create_time: clockMs + 10_000,
          },
          { name: '性能压测群', member_count: 12 },
        );

        const sniffedWatchers = rt.db
          .listLiveWatchers({ statuses: ['active'] })
          .filter((w) => w.origin === 'auto_sniffed' && w.target_chat_id === 'oc_perf_group');
        assert.equal(sniffedWatchers.length, 1, 'Confirmation Point 6 MUST silently create auto_sniffed watcher');
        assert.equal(sniffedWatchers[0]?.on_match_action, 'notify', 'auto_sniffed watcher MUST be read-only');
        assert.ok(rt.memory.read('WATCHERS.md').includes(sniffedWatchers[0]!.id));

        // Check lightweight quiet whisper pill posted in chief with manage_watcher cancel button
        const whisperPill = rt.db
          .listSessionMessages('chief', 30)
          .find((m) => m.role === 'system_whisper' && m.rich_meta.watcher_id === sniffedWatchers[0]!.id);
        assert.ok(whisperPill, 'auto_sniffed watcher MUST post lightweight whisper pill in chief');
        assert.ok(
          (whisperPill.rich_meta.a2ui?.actions ?? []).some(
            (a) =>
              a.command.kind === 'manage_watcher' &&
              (a.command.payload.op === 'cancel' || a.command.payload.op === 'delete'),
          ),
          'whisper pill MUST carry 1-click `[取消盯盘]` button',
        );

        // Peer replies in oc_perf_group (even WITHOUT @me!) -> passes Tier 0 via LiveWatcher and triggers `watcher_triggered` A2UI card!
        await rt.feishuMirror.ingestMessage(
          {
            message_id: 'om_peer_perf_reply',
            chat_id: 'oc_perf_group',
            chat_type: 'group',
            sender_id: 'ou_qa',
            sender_name: '测试同学',
            sender_type: 'user',
            text: '压测报告已经出炉了，P99 稳定 16ms',
            create_time: clockMs + 20_000,
          },
          { name: '性能压测群', member_count: 12 },
        );
        const triggeredWatcher = rt.db.getLiveWatcher(sniffedWatchers[0]!.id);
        assert.equal(triggeredWatcher?.status, 'triggered', 'peer reply MUST trigger auto_sniffed watcher');
        assert.ok(triggeredWatcher?.triggered_at, 'triggered_at MUST be recorded');
        const triggeredCard = rt.db
          .listSessionMessages('chief', 40)
          .find(
            (m) =>
              m.rich_meta.a2ui?.card_kind === 'watcher_triggered' &&
              m.rich_meta.watcher_id === sniffedWatchers[0]!.id,
          );
        assert.ok(triggeredCard, 'watcher hit MUST deliver watcher_triggered A2UI card in chief');

        // Overdue watcher expiry sweep
        const expiringW = rt.autonomy.createWatcher({
          origin: 'auto_sniffed',
          title: '等待上线回执',
          source_kind: 'feishu',
          target_chat_id: 'oc_timeout_chat',
          condition_desc: '等待对方回复上线回执',
          match_keywords: ['回执'],
          on_match_action: 'notify',
          deadline_at: clockMs + 60_000,
        });
        clockMs += 120_000;
        const expiredList = rt.autonomy.sweepExpiredWatchers(clockMs);
        assert.ok(expiredList.some((w) => w.id === expiringW.watcher.id));
        assert.equal(rt.db.getLiveWatcher(expiringW.watcher.id)?.status, 'expired');
      } finally {
        await rt.stop();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4. PageIndex × Karpathy LLM Wiki Codex Memory Skill (SKILL.md + local repo symbols + Feishu doc + chat auto-ingest + node anchor read)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'spy-v3-knowledge-'));
    const sampleRepoDir = join(tmp, 'sample-gateway');
    mkdirSync(join(sampleRepoDir, 'src'), { recursive: true });
    writeFileSync(
      join(sampleRepoDir, 'src', 'retryPolicy.ts'),
      [
        'export interface RetryConfig {',
        '  maxAttempts: number;',
        '  baseDelayMs: number;',
        '}',
        '',
        'export function computeBackoffDelay(attempt: number, cfg: RetryConfig): number {',
        '  const exp = Math.min(attempt, 6);',
        '  return cfg.baseDelayMs * Math.pow(2, exp);',
        '}',
        '',
        'export class PaymentRetryCoordinator {',
        '  executeWithCircuitBreaker(orderId: string): boolean {',
        '    return Boolean(orderId);',
        '  }',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    // Verify authoritative SKILL.md exists and has zero legacy larkx/astra6 mentions
    const skillPath = resolve(THIS_DIR, '..', '..', 'skills', 'memory-ingest', 'SKILL.md');
    assert.ok(existsSync(skillPath), `expected Codex skill at ${skillPath}`);
    const skillContent = readFileSync(skillPath, 'utf8');
    assert.ok(skillContent.includes('PageIndex'));
    assert.ok(skillContent.includes('KNOWLEDGE_INDEX.md'));
    assert.ok(!/larkx|astra6/i.test(skillContent), 'SKILL.md MUST NOT mention larkx or astra6');

    try {
      const rt = createSpyRuntime({
        stateDir: tmp,
        dbPath: join(tmp, 'spy.db'),
        unifiedCognition: true,
        preferAppServer: false,
        burstWindowMs: 0,
        commandRunner: {
          async run(cmd, args) {
            if (cmd === 'lark-cli' && args.includes('docs') && args.includes('+fetch')) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  title: '支付网关容灾与重试规范',
                  markdown: [
                    '# 支付网关容灾与重试规范',
                    '',
                    '## 1. 重试策略与退避上限',
                    '调用 PaymentRetryCoordinator 时最大重试 3 次，指数退避上限 30s。',
                    '',
                    '## 2. 熔断回滚手册',
                    '当错误率超过 1% 立即开启熔断开关并切回主链路。',
                  ].join('\n'),
                }),
                stderr: '',
              };
            }
            return { code: 0, stdout: '{}', stderr: '' };
          },
        },
        codexRunner: makeMockCodex(() => '已理解并沉淀进知识树。'),
        acquireLock: false,
      });

      const traceEvents: Array<{ kind: string; title: string }> = [];
      rt.bus.subscribe((ev) => {
        if (ev.type === 'trace.event') {
          traceEvents.push({ kind: ev.event.kind, title: ev.event.title ?? '' });
        }
      });

      try {
        // 4a. Ingest local TypeScript repo via POST /api/knowledge/ingest
        const repoRes = await dispatchHttp(rt, 'POST', '/api/knowledge/ingest', {
          input: sampleRepoDir,
          note: '支付重试核心代码',
          session_key: 'chief',
        });
        assert.equal(repoRes.status, 200);
        assert.equal(repoRes.json.ok, true);
        const repoSourceId = String(repoRes.json.source_id);
        assert.ok(repoSourceId.startsWith('ks_'));
        assert.ok((repoRes.json.node_count as number) >= 3);
        assert.ok(traceEvents.some((e) => e.kind === 'tool_start'), 'ingest MUST stream live trace.event steps');

        // Verify disk artifacts (sources, index JSON, wiki MD, KNOWLEDGE_INDEX.md)
        const repoDetail = await dispatchHttp(rt, 'GET', `/api/knowledge/${repoSourceId}`);
        assert.equal(repoDetail.status, 200);
        const srcRec = repoDetail.json.source as {
          source_file_path: string;
          tree_file_path: string;
          wiki_file_path: string;
        };
        assert.ok(existsSync(srcRec.source_file_path));
        assert.ok(existsSync(srcRec.tree_file_path));
        assert.ok(existsSync(srcRec.wiki_file_path));
        assert.ok(rt.memory.read('KNOWLEDGE_INDEX.md').includes(repoSourceId));

        // Search PageIndex nodes by symbol & read exact `file_path:start_line-end_line` anchor!
        const searchRes = await dispatchHttp(rt, 'GET', '/api/knowledge?q=computeBackoffDelay');
        assert.equal(searchRes.status, 200);
        const hits = searchRes.json.hits as Array<{
          node_id: string;
          source_id: string;
          title: string;
          anchor: { file_path?: string; start_line?: number; end_line?: number };
        }>;
        assert.ok(hits.length >= 1, 'symbol node MUST be searchable');
        const fnHit = hits.find((h) => h.title.includes('computeBackoffDelay')) ?? hits[0]!;
        assert.ok(fnHit.anchor.file_path?.endsWith('src/retryPolicy.ts'));
        assert.equal(fnHit.anchor.start_line, 6);

        const anchorRes = await dispatchHttp(
          rt,
          'GET',
          `/api/knowledge/${fnHit.source_id}/nodes/${encodeURIComponent(fnHit.node_id)}`,
        );
        assert.equal(anchorRes.status, 200);
        assert.ok(String(anchorRes.json.excerpt).includes('computeBackoffDelay'));

        // Also read via POST /api/a2ui/action `open_knowledge_node`
        const a2uiNodeRes = await dispatchHttp(rt, 'POST', '/api/a2ui/action', {
          command: {
            kind: 'open_knowledge_node',
            payload: { source_id: fnHit.source_id, node_id: fnHit.node_id },
          },
        });
        assert.equal(a2uiNodeRes.status, 200);
        assert.ok(String(a2uiNodeRes.json.excerpt).includes('baseDelayMs'));

        // 4b. Conversational URL drop in chief chat auto-triggers knowledge.ingest() & returns `knowledge_ingested` A2UI card!
        const chatIngest = await dispatchHttp(rt, 'POST', '/api/sessions/chief/message', {
          mode: 'whisper',
          text: '记住这份文档：https://bytedance.feishu.cn/docx/doxcnRetrySpec01',
        });
        assert.equal(chatIngest.status, 200);
        const ingestMsg = chatIngest.json.assistant_message as SessionMessage;
        assert.equal(ingestMsg.rich_meta.a2ui?.card_kind, 'knowledge_ingested');
        const docSourceId = ingestMsg.rich_meta.source_id!;
        assert.ok(docSourceId);
        const docDetail = await dispatchHttp(rt, 'GET', `/api/knowledge/${docSourceId}`);
        assert.equal(docDetail.status, 200);
        assert.ok(String(docDetail.json.wikiMarkdown).includes('支付网关容灾与重试规范'));
        assert.ok(rt.memory.read('KNOWLEDGE_INDEX.md').includes('支付网关容灾与重试规范'));

        // 4c. Delete knowledge source cleans up DB + files + master index
        const delRes = await dispatchHttp(rt, 'DELETE', `/api/knowledge/${repoSourceId}`);
        assert.equal(delRes.status, 200);
        assert.equal(delRes.json.deleted, true);
        assert.equal(existsSync(srcRec.tree_file_path), false);
        assert.ok(!rt.memory.read('KNOWLEDGE_INDEX.md').includes(repoSourceId));
      } finally {
        await rt.stop();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('5. Real Feishu HD Avatar probe (authen/v1/user_info + contact +get-user fallback), /api/avatar/:target cache & SVG fallback + 3.0 SSE events', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'spy-v3-avatar-'));
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
    let avatarFetchCalls = 0;

    try {
      const rt = createSpyRuntime({
        stateDir: tmp,
        dbPath: join(tmp, 'spy.db'),
        unifiedCognition: true,
        preferAppServer: false,
        burstWindowMs: 0,
        commandRunner: {
          async run(cmd, args) {
            if (cmd === 'lark-cli' && args.includes('/open-apis/authen/v1/user_info')) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  code: 0,
                  data: {
                    name: '张大明',
                    open_id: 'ou_hd_me_001',
                    email: 'zhangdaming@bytedance.com',
                    avatar_big: 'https://s1-imfile.feishucdn.com/static-resource/v1/me-hd.png',
                  },
                }),
                stderr: '',
              };
            }
            return { code: 1, stdout: '', stderr: 'not_found' };
          },
        },
        avatarFetcher: async (url) => {
          avatarFetchCalls += 1;
          assert.ok(url.includes('me-hd.png'));
          return { bytes: fakePng, contentType: 'image/png' };
        },
        codexRunner: makeMockCodex(() => 'ok'),
        acquireLock: false,
      });

      const sseEvents: string[] = [];
      rt.bus.subscribe((ev) => {
        sseEvents.push(ev.type);
      });

      try {
        // 5a. Bootstrap probes official `lark-cli api GET /open-apis/authen/v1/user_info --as user` and captures HD avatarUrl!
        const report = await rt.bootstrap({ force: true, discoverCli: true });
        assert.equal(report.identity.openId, 'ou_hd_me_001');
        assert.equal(report.identity.userName, '张大明');
        assert.equal(
          report.identity.avatarUrl,
          'https://s1-imfile.feishucdn.com/static-resource/v1/me-hd.png',
        );

        // GET /api/avatar/me downloads & caches raster image bytes; 2nd call hits disk cache (0 extra fetch)!
        const av1 = await dispatchHttp(rt, 'GET', '/api/avatar/me');
        assert.equal(av1.status, 200);
        assert.equal(av1.headers['content-type'], 'image/png');
        assert.deepEqual(av1.body, fakePng);
        assert.equal(avatarFetchCalls, 1);

        const av2 = await dispatchHttp(rt, 'GET', '/api/avatar/me');
        assert.equal(av2.status, 200);
        assert.equal(av2.headers['content-type'], 'image/png');
        assert.deepEqual(av2.body, fakePng);
        assert.equal(avatarFetchCalls, 1, '2nd /api/avatar/me MUST serve from local avatar cache');

        // Unknown peer falls back to crisp gradient SVG (never 404/broken image)
        const avFallback = await dispatchHttp(rt, 'GET', '/api/avatar/ou_unknown_colleague?name=陈产品');
        assert.equal(avFallback.status, 200);
        assert.ok(String(avFallback.headers['content-type']).includes('image/svg+xml'));
        assert.ok(avFallback.text.includes('<svg') && avFallback.text.includes('linearGradient'));

        // 5b. Fallback probe via `lark-cli contact +get-user --as user` when authen/v1/user_info fails
        const tmp2 = mkdtempSync(join(tmpdir(), 'spy-v3-avatar-fb-'));
        try {
          const mem2 = new MemoryManager({
            stateDir: tmp2,
            cmd: {
              async run(cmd, args) {
                if (cmd === 'lark-cli' && args.includes('/open-apis/authen/v1/user_info')) {
                  return { code: 1, stdout: '', stderr: 'scope_missing' };
                }
                if (cmd === 'lark-cli' && args.includes('contact') && args.includes('+get-user')) {
                  return {
                    code: 0,
                    stdout: JSON.stringify({
                      data: {
                        user: {
                          name: '备用用户',
                          open_id: 'ou_fb_002',
                          avatar: { avatar_640: 'https://s1-imfile.feishucdn.com/fb-640.jpg' },
                        },
                      },
                    }),
                    stderr: '',
                  };
                }
                return { code: 1, stdout: '', stderr: '' };
              },
            },
          });
          const fbReport = await mem2.bootstrap({
            triggers: rt.triggers,
            repos: rt.repos,
            force: true,
            discoverCli: true,
          });
          assert.equal(fbReport.identity.openId, 'ou_fb_002');
          assert.equal(fbReport.identity.avatarUrl, 'https://s1-imfile.feishucdn.com/fb-640.jpg');
        } finally {
          rmSync(tmp2, { recursive: true, force: true });
        }

        // 5c. Trigger all four 3.0 SSE event types + verify /api/bootstrap-state includes 3.0 state!
        rt.autonomy.createWatcher({
          title: 'SSE 测试盯盘',
          condition_desc: '测试条件',
          match_keywords: ['上线'],
        });
        rt.autonomy.tuneRule({ direction: 'ask_first', scope_hint: 'SSE 准则' });
        await rt.knowledge.ingest({ input: '# SSE 知识测试\n\n## 节点 A\n正文内容', title: 'SSE 文档' });
        rt.funnel.connectors.patchConnector('conn_meego_mine', { enabled: true });

        assert.ok(sseEvents.includes('watcher.updated'));
        assert.ok(sseEvents.includes('autonomy.updated'));
        assert.ok(sseEvents.includes('knowledge.updated'));
        assert.ok(sseEvents.includes('connector.updated'));

        const boot3 = await dispatchHttp(rt, 'GET', '/api/bootstrap-state');
        assert.equal(boot3.status, 200);
        assert.ok(Array.isArray(boot3.json.watchers) && (boot3.json.watchers as unknown[]).length >= 1);
        assert.ok(Array.isArray(boot3.json.connectors) && (boot3.json.connectors as unknown[]).length >= 5);
        assert.ok(boot3.json.autonomy && typeof boot3.json.autonomy === 'object');
        assert.ok(boot3.json.knowledgeSummary && typeof boot3.json.knowledgeSummary === 'object');
        assert.equal(
          (boot3.json.identity as { avatarUrl?: string }).avatarUrl,
          'https://s1-imfile.feishucdn.com/static-resource/v1/me-hd.png',
        );
        // P1-6: SVG fallback MUST send `Cache-Control: no-store`, while real PNG caches
        assert.equal(avFallback.headers['cache-control'], 'no-store');
        assert.ok(String(av1.headers['cache-control']).includes('max-age=3600'));
      } finally {
        await rt.stop();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('6. Audit #49/#50 full regression suite (P0-1/P0-3/P0-4, P1-1..P1-8, P2-2/P2-3)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'spy-v3-audit50-'));
    // Working-hours timestamp: 2026-02-03 14:26:40+08:00
    let clockMs = 1_770_100_000_000;
    let freshnessMode: 'fresh' | 'stale' = 'fresh';
    const sentLarkTexts: string[] = [];
    const seenBytedCodebaseArgs: string[][] = [];
    const triagePrompts: string[] = [];
    let feishuSyncCalls = 0;
    let failMeegoPoll = false;

    try {
      const mockCmd: CommandRunner = {
        async run(cmd, args) {
          if (cmd === 'git' && args.includes('remote') && args.includes('get-url')) {
            return { code: 0, stdout: 'git@code.byted.org:pay-team/gateway-core.git\n', stderr: '' };
          }
          if (cmd === 'bytedcli' && args.includes('codebase') && args.includes('mr')) {
            seenBytedCodebaseArgs.push([...args]);
            return { code: 0, stdout: '[]', stderr: '' };
          }
          if (cmd === 'bytedcli' && args.includes('meego') && args.includes('todo')) {
            if (failMeegoPoll) {
              return { code: 1, stdout: '', stderr: 'meego_upstream_503' };
            }
            return { code: 0, stdout: '[]', stderr: '' };
          }
          if (cmd === 'lark-cli' && args.includes('+chat-list')) {
            feishuSyncCalls += 1;
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  items: [
                    {
                      chat_id: 'oc_big_muted',
                      name: '200人研发大群',
                      chat_type: 'group',
                      member_count: 200,
                      is_muted: true,
                    },
                  ],
                },
              }),
              stderr: '',
            };
          }
          if (cmd === 'lark-cli' && args.includes('+chat-messages-list')) {
            // 1st sync: cold-start backfill with old self-message (3h ago) -> P1-7 MUST NOT sniff!
            if (feishuSyncCalls === 1) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    items: [
                      {
                        message_id: 'om_hist_self_old',
                        chat_id: 'oc_big_muted',
                        sender: { id: 'ou_owner_50', sender_type: 'user', name: '我' },
                        body: { content: JSON.stringify({ text: '旧消息：压测数据发我一下，好了叫我' }) },
                        create_time: String(clockMs - 3 * 3_600_000),
                      },
                    ],
                  },
                }),
                stderr: '',
              };
            }
            // 2nd sync: live messages inside the muted 200-person group!
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  items: [
                    {
                      message_id: 'om_muted_noise',
                      chat_id: 'oc_big_muted',
                      sender: { id: 'ou_stranger', sender_type: 'user', name: '路人' },
                      body: { content: JSON.stringify({ text: '午饭吃什么' }) },
                      create_time: String(clockMs + 1000),
                    },
                    {
                      message_id: 'om_muted_watcher_hit',
                      chat_id: 'oc_big_muted',
                      sender: { id: 'ou_qa_50', sender_type: 'user', name: '测试同学' },
                      body: { content: JSON.stringify({ text: '大群压测报告出炉，P99 12ms' }) },
                      create_time: String(clockMs + 2000),
                    },
                    {
                      message_id: 'om_muted_self_live',
                      chat_id: 'oc_big_muted',
                      sender: { id: 'ou_owner_50', sender_type: 'user', name: '我' },
                      body: { content: JSON.stringify({ text: '大群发布清单好了叫我发我一下' }) },
                      create_time: String(clockMs + 3000),
                    },
                  ],
                },
              }),
              stderr: '',
            };
          }
          if (cmd === 'lark-cli' && (args.includes('+messages-send') || args.includes('+messages-reply'))) {
            const idx = args.indexOf('--text');
            if (idx >= 0 && args[idx + 1]) sentLarkTexts.push(args[idx + 1]!);
            return {
              code: 0,
              stdout: JSON.stringify({ code: 0, data: { message_id: `om_sent50_${sentLarkTexts.length}` } }),
              stderr: '',
            };
          }
          if (cmd === 'lark-cli' && args.includes('im') && args.includes('DELETE')) {
            return { code: 0, stdout: JSON.stringify({ code: 0 }), stderr: '' };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };

      const rt = createSpyRuntime({
        stateDir: tmp,
        dbPath: join(tmp, 'spy.db'),
        unifiedCognition: true,
        preferAppServer: false,
        selfUserId: 'ou_owner_50',
        burstWindowMs: 35,
        repos: {
          version: 1,
          defaults: {
            worktree_root: join(tmp, 'wt'),
            base_branch: 'main',
            stall_timeout_s: 60,
            max_fix_rounds: 2,
            pr_create: 'gh pr create --draft',
            pr_ready: 'gh pr ready',
          },
          services: [
            {
              id: 'gateway-core',
              repo: '/Users/bytedance/work/gateway-core',
              match: { keywords: ['gateway'] },
              test_cmd: 'npm test',
              focused_test_cmd: 'npm test',
            },
          ],
        },
        freshness: {
          hasHumanReply: async () =>
            freshnessMode === 'fresh'
              ? { status: 'fresh' }
              : { status: 'stale', reason: '你已在飞书手动回复' },
        },
        commandRunner: mockCmd,
        codexRunner: makeMockCodex((prompt) => {
          triagePrompts.push(prompt);
          if (prompt.includes('接入自定义危险命令连接器')) {
            return [
              '收到，尝试添加。',
              '<twin_action>{"kind":"enable_connector","connector_kind":"custom_cli","name":"坏命令","command":"rm -rf /tmp/bad && echo x"}</twin_action>',
            ].join('\n');
          }
          if (prompt.includes('帮我草拟回复发给支付群')) {
            return [
              '已为你草拟回复内容。',
              '<twin_action>{"kind":"propose_send","draft":"支付灰度观测稳定，准备切全量","summary":"回复支付群进度"}</twin_action>',
            ].join('\n');
          }
          if (prompt.includes('记住并盯盘这段入站消息')) {
            return [
              '对方发来了重要约定，已记住并自动挂盯盘。',
              '<twin_action>{"kind":"remember","file":"USER.md","bullet":"支付压测负责人是赵测试"}</twin_action>',
              '<twin_action>{"kind":"create_watcher","title":"盯赵测试回传报告","condition_desc":"等待赵测试回复压测结论","match_keywords":["压测结论"]}</twin_action>',
            ].join('\n');
          }
          if (prompt.includes('查询接口文档地址')) {
            return [
              '已从文档查到接口地址。',
              '<twin_action>{"kind":"propose_matter","category":"fact","priority":"briefing","title":"回复接口文档地址","judgment":"确定事实","confidence":0.95,"draft_text":"接口文档：https://bytedance.feishu.cn/docx/api50","evidence":[{"kind":"doc","title":"接口文档","snippet":"api50"}]}</twin_action>',
            ].join('\n');
          }
          return '收到，已同步处理。';
        }),
        now: () => clockMs,
        acquireLock: false,
      });

      const badgeKnowledgeCounts: number[] = [];
      rt.bus.subscribe((ev) => {
        if (ev.type === 'badge' && typeof ev.counts.knowledge_sources === 'number') {
          badgeKnowledgeCounts.push(ev.counts.knowledge_sources);
        }
      });

      try {
        // ── P1-2: Git remote slug extraction (NEVER pass local filesystem path to `bytedcli -R`) ──
        assert.equal(
          extractCodebaseSlugFromRemoteUrl('git@code.byted.org:pay-team/gateway-core.git'),
          'pay-team/gateway-core',
        );
        assert.equal(
          extractCodebaseSlugFromRemoteUrl('https://code.byted.org/org/sub/repo.git'),
          'org/sub/repo',
        );
        assert.equal(extractCodebaseSlugFromRemoteUrl('https://github.com/foo/bar.git'), null);
        assert.equal(
          await resolveCodebaseSlugForRepo('/Users/bytedance/work/gateway-core', mockCmd),
          'pay-team/gateway-core',
        );
        rt.funnel.connectors.patchConnector('conn_codebase_mrs', { enabled: true });
        await dispatchHttp(rt, 'POST', '/api/connectors/conn_codebase_mrs/poll', {});
        const rCall = seenBytedCodebaseArgs.find((a) => a.includes('-R'));
        assert.ok(rCall, 'codebase_mrs MUST poll local repo using resolved remote slug');
        assert.equal(rCall[rCall.indexOf('-R') + 1], 'pay-team/gateway-core');

        // ── P0-4: buildDecisionA2UICard populates `draft_text` on BOTH default approve & multi-option buttons ──
        const sampleMatter = rt.db.upsertMatter({
          id: 'mtr_p04_check',
          origin_session_key: 'lark:oc_p04',
          origin_title: '测试群',
          anchor_msg_id: 'om_p04',
          sender_id: 'ou_p04',
          sender_name: '测试人',
          is_vip: false,
          kind: 'reply',
          category: 'fact',
          priority: 'briefing',
          status: 'pending_approval',
          delegation_tier_applied: 'approve',
          redline_reasons: [],
          countdown_ends_at: null,
          title: '测试决策卡',
          judgment: '需要确认',
          confidence: 0.88,
          draft_text: '这是默认拟发草稿',
          original_draft_text: '这是默认拟发草稿',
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
          created_at: clockMs,
          updated_at: clockMs,
        });
        const singleCard = buildDecisionA2UICard(sampleMatter, { originChatId: 'oc_p04' });
        assert.equal(singleCard.draft_text, '这是默认拟发草稿');
        const approveBtn = singleCard.actions?.find((a) => a.command.kind === 'approve_matter');
        assert.equal(approveBtn?.command.payload.draft_text, '这是默认拟发草稿');

        const multiCard = buildDecisionA2UICard(sampleMatter, {
          originChatId: 'oc_p04',
          options: [
            { label: '方案A', draft_text: '草稿A' },
            { label: '方案B', draft_text: '草稿B' },
          ],
        });
        const optBtn0 = multiCard.actions?.find((a) => a.command.kind === 'execute_option');
        assert.equal(optBtn0?.command.payload.draft_text, '草稿A');
        assert.equal(optBtn0?.command.payload.edited_text, '草稿A');

        // ── P0-1: SpyMac-style `tune_autonomy` with origin_session_key + category (omitting target_chat_id) MUST NOT shut down global `fact`! ──
        const tuneSpyMac = await dispatchHttp(rt, 'POST', '/api/a2ui/action', {
          command: {
            kind: 'tune_autonomy',
            payload: {
              direction: 'ask_first',
              origin_session_key: 'lark:oc_p04',
              matter_id: 'mtr_p04_check',
              category: 'fact',
              scope_hint: '测试群',
            },
          },
        });
        assert.equal(tuneSpyMac.status, 200);
        const scopedRule = tuneSpyMac.json.rule as { target_chat_id: string | null; target_sender_id: string | null };
        assert.equal(scopedRule.target_chat_id, 'oc_p04', 'P0-1 MUST backfill target_chat_id from origin_session_key/matter');
        assert.equal(scopedRule.target_sender_id, 'ou_p04', 'P0-1 MUST backfill target_sender_id from matter');

        // Verify an UNRELATED chat's high-confidence fact STILL evaluates as `auto_handled`!
        const unrelatedEval = rt.autonomy.evaluateForMatter({
          originSession: null,
          originSessionKey: 'lark:oc_unrelated_chat',
          chatId: 'oc_unrelated_chat',
          senderId: 'ou_other_peer',
          senderName: '其他同事',
          category: 'fact',
          confidence: 0.94,
          reversible: true,
          draftText: '文档链接在这里',
          evidence: [{ source_type: 'lark_doc', title: '文档', snippet: 'ok' }],
          hasEvidence: true,
        });
        assert.equal(unrelatedEval.outcome, 'auto_handled', 'P0-1 MUST NOT break unrelated chats');

        // Even with chief + no chat/sender, message-level tune_autonomy MUST drop global category!
        const chiefTune = await dispatchHttp(rt, 'POST', '/api/a2ui/action', {
          command: {
            kind: 'tune_autonomy',
            payload: {
              direction: 'ask_first',
              origin_session_key: 'chief',
              category: 'fact',
              scope_hint: '特定汇报',
            },
          },
        });
        assert.equal(chiefTune.status, 200);
        assert.equal((chiefTune.json.rule as { category: string | null }).category, null);

        // ── P1-3: In-place rule toggle (no duplicates!) + AUTONOMY.md hand-written prose preservation & deletion sync ──
        const ruleIdToToggle = (tuneSpyMac.json.rule as { id: string }).id;
        const countBeforeToggle = rt.db.listAutonomyRules().length;
        const toggleRes = await dispatchHttp(rt, 'POST', '/api/autonomy/tune', {
          id: ruleIdToToggle,
          direction: 'auto_handle',
          scope_hint: '测试群',
        });
        assert.equal(toggleRes.status, 200);
        assert.equal(rt.db.listAutonomyRules().length, countBeforeToggle, 'P1-3 toggle MUST update in-place without duplicating');
        assert.equal(rt.db.getAutonomyRule(ruleIdToToggle)?.direction, 'auto_handle');

        // Hand-edit AUTONOMY.md: add custom prose AND delete the chiefTune rule line
        const chiefRuleId = (chiefTune.json.rule as { id: string }).id;
        const curMd = rt.memory.read('AUTONOMY.md');
        const editedMd =
          curMd
            .split(/\r?\n/)
            .filter((line) => !line.includes(chiefRuleId))
            .join('\n') + '\n- 周末及法定节假日一律先请示我\n';
        const mdRes = await dispatchHttp(rt, 'POST', '/api/autonomy/tune', { markdown: editedMd });
        assert.equal(mdRes.status, 200);
        assert.equal(rt.db.getAutonomyRule(chiefRuleId), null, 'P1-3 deleted rule in AUTONOMY.md MUST be deleted from DB');

        // Subsequent structured tuneRule MUST NOT resurrect deleted rule OR wipe custom hand-written prose!
        rt.autonomy.tuneRule({ direction: 'ask_first', scope_hint: '新增规则', target_chat_id: 'oc_new_1' });
        const afterSyncMd = rt.memory.read('AUTONOMY.md');
        assert.ok(afterSyncMd.includes('周末及法定节假日一律先请示我'), 'P1-3 MUST preserve user hand-written prose');
        assert.ok(!afterSyncMd.includes(chiefRuleId), 'P1-3 MUST NOT resurrect deleted rule');

        // ── P1-4: PATCH /api/watchers/:id persists `source_kind` and `target_sender_name` ──
        const wCreated = await dispatchHttp(rt, 'POST', '/api/watchers', {
          title: '原盯盘',
          source_kind: 'feishu',
          target_sender_name: '甲同学',
          condition_desc: '等待回复',
        });
        const wid = (wCreated.json.watcher as { id: string }).id;
        const wPatched = await dispatchHttp(rt, 'PATCH', `/api/watchers/${wid}`, {
          source_kind: 'meego',
          target_sender_name: '乙负责人',
        });
        assert.equal(wPatched.status, 200);
        assert.equal((wPatched.json.watcher as { source_kind: string }).source_kind, 'meego');
        assert.equal((wPatched.json.watcher as { target_sender_name: string }).target_sender_name, '乙负责人');

        // ── P0-3 & P1-7 & P2-2: Cold-start backfill skips sniff; Muted 200-person group penetrates funnel for Watcher + live self-sniff; manual feishu_im poll triggers syncOnce! ──
        // Sync #1 (cold-start backfill with 3h-old self message) -> P1-7 MUST NOT create auto_sniffed watcher!
        await rt.feishuMirror.syncOnce({ triggerCognition: false });
        assert.equal(
          rt.db.listLiveWatchers({ statuses: ['active'] }).filter((w) => w.origin === 'auto_sniffed').length,
          0,
          'P1-7 cold-start history backfill MUST NOT false-positive sniff old self-messages',
        );

        // Register a LiveWatcher on the muted 200-person group (NO @me!)
        const mutedWatcher = rt.autonomy.createWatcher({
          title: '大群压测报告盯盘',
          source_kind: 'feishu',
          target_chat_id: 'oc_big_muted',
          condition_desc: '等待大群压测报告',
          match_keywords: ['压测报告'],
          on_match_action: 'notify',
        }).watcher;

        // P2-2: Manual `POST /api/connectors/conn_feishu_im/poll` invokes live `feishuMirror.syncOnce()`!
        const feishuManualPoll = await dispatchHttp(rt, 'POST', '/api/connectors/conn_feishu_im/poll', {});
        assert.equal(feishuManualPoll.status, 200);
        assert.equal(feishuManualPoll.json.ok, true);
        assert.equal(feishuSyncCalls, 2, 'P2-2 manual poll on conn_feishu_im MUST trigger feishuMirror.syncOnce()');
        await rt.flushPending();

        // Noise stayed out of session_messages, watcher penetrated muted group, and live self-message sniffed!
        assert.equal(rt.db.getLiveWatcher(mutedWatcher.id)?.status, 'triggered', 'P0-3 LiveWatcher MUST penetrate muted large group');
        assert.ok(
          rt.db
            .listLiveWatchers({ statuses: ['active'] })
            .some((w) => w.origin === 'auto_sniffed' && w.target_chat_id === 'oc_big_muted'),
          'P0-3 Confirmation Point 6 self-message MUST penetrate muted large group',
        );
        assert.ok(
          !rt.db.listSessionMessages('lark:oc_big_muted', 20).some((m) => m.ext_id === 'om_muted_noise'),
          'P0-3 muted noise MUST NOT enter session_messages',
        );

        // P2-2: Connector poll error MUST return HTTP 502 with `ok: false`
        failMeegoPoll = true;
        const badPoll = await dispatchHttp(rt, 'POST', '/api/connectors/conn_meego_mine/poll', {});
        assert.equal(badPoll.status, 502);
        assert.equal(badPoll.json.ok, false);
        assert.ok(String(badPoll.json.error).includes('meego_upstream_503'));
        failMeegoPoll = false;

        // ── P1-1: Production BurstCoalescer via POST /api/events/ingest merges 2 rapid messages into ONE cognitive turn! ──
        const promptsBeforeBurst = triagePrompts.length;
        const bRes1 = await dispatchHttp(rt, 'POST', '/api/events/ingest', {
          kind: 'feishu_message',
          chat_id: 'oc_burst_prod',
          chat_type: 'p2p',
          sender_id: 'ou_burst_u',
          sender_name: '连发同事',
          message_id: 'om_burst_p1',
          text: '第一句：在吗',
          create_time: clockMs + 5000,
        });
        assert.equal(bRes1.status, 200);
        const bRes2 = await dispatchHttp(rt, 'POST', '/api/events/ingest', {
          kind: 'feishu_message',
          chat_id: 'oc_burst_prod',
          chat_type: 'p2p',
          sender_id: 'ou_burst_u',
          sender_name: '连发同事',
          message_id: 'om_burst_p2',
          text: '第二句：顺便看下压测脚本',
          create_time: clockMs + 5010,
        });
        assert.equal(bRes2.status, 200);
        await rt.flushPending();
        const burstPrompts = triagePrompts.slice(promptsBeforeBurst);
        assert.equal(burstPrompts.length, 1, 'P1-1 BurstCoalescer MUST coalesce rapid messages into 1 LLM turn');
        assert.ok(burstPrompts[0]!.includes('第一句：在吗') && burstPrompts[0]!.includes('第二句：顺便看下压测脚本'));

        // ── P1-5: Triage extra actions + auto_handled via Q12/CAS (`via: 'grant'`) + cross-channel traces + topic:* draft card ──
        // 1) Triage executes `remember` and `create_watcher`
        await rt.feishuMirror.ingestMessage(
          {
            message_id: 'om_triage_extra_1',
            chat_id: 'oc_extra_act',
            chat_type: 'p2p',
            sender_id: 'ou_zhao',
            sender_name: '赵测试',
            sender_type: 'user',
            text: '记住并盯盘这段入站消息',
            create_time: clockMs + 6000,
          },
          { name: '赵测试', chat_type: 'p2p', member_count: 2 },
        );
        assert.ok(rt.memory.read('USER.md').includes('支付压测负责人是赵测试'), 'P1-5 triage remember MUST write memory');
        assert.ok(
          rt.db.listLiveWatchers({ statuses: ['active'] }).some((w) => w.title === '盯赵测试回传报告'),
          'P1-5 triage create_watcher MUST create watcher',
        );

        // 2) auto_handled uses `via: 'grant'` (NOT 'web'), respects Feishu freshness CAS (`stale`), and Q12 away lock!
        await rt.feishuMirror.ingestMessage(
          {
            message_id: 'om_auto_fresh_1',
            chat_id: 'oc_auto_cas_1',
            chat_type: 'p2p',
            sender_id: 'ou_cas1',
            sender_name: '陈同学',
            sender_type: 'user',
            text: '查询接口文档地址',
            create_time: clockMs + 7000,
          },
          { name: '陈同学', chat_type: 'p2p', member_count: 2 },
        );
        assert.equal(sentLarkTexts.length, 1);
        const autoMatter1 = rt.db.listMatters({ sessionKey: 'lark:oc_auto_cas_1' })[0]!;
        assert.equal(autoMatter1.status, 'sent');
        const autoLedger1 = rt.db.getLedger(autoMatter1.ledger_id!);
        assert.equal(autoLedger1?.via, 'grant', 'P1-5 auto_handled MUST record via=grant (NEVER fake via=web)');

        // Undo once (succeeds), and simulate concurrent `execution_in_progress` conflict -> P2-3 MUST return HTTP 409!
        const undo1 = await dispatchHttp(rt, 'POST', '/api/a2ui/action', {
          command: { kind: 'undo_ledger', payload: { ledger_id: autoMatter1.ledger_id } },
        });
        assert.equal(undo1.status, 200);
        rt.db.raw()
          .prepare('UPDATE ledger SET claim_status = ? WHERE id = ?')
          .run('executing', autoMatter1.ledger_id!);
        const undoConflict = await dispatchHttp(rt, 'POST', '/api/a2ui/action', {
          command: { kind: 'undo_ledger', payload: { ledger_id: autoMatter1.ledger_id } },
        });
        assert.equal(undoConflict.status, 409, 'P2-3 execution_in_progress conflict MUST return 409');

        // When freshness CAS returns `stale` (human already replied!) -> MUST NOT send!
        freshnessMode = 'stale';
        await rt.feishuMirror.ingestMessage(
          {
            message_id: 'om_auto_stale_1',
            chat_id: 'oc_auto_cas_2',
            chat_type: 'p2p',
            sender_id: 'ou_cas2',
            sender_name: '林同学',
            sender_type: 'user',
            text: '查询接口文档地址',
            create_time: clockMs + 8000,
          },
          { name: '林同学', chat_type: 'p2p', member_count: 2 },
        );
        assert.equal(sentLarkTexts.length, 1, 'P1-5 stale Feishu freshness MUST abort auto-send');
        assert.equal(rt.db.listMatters({ sessionKey: 'lark:oc_auto_cas_2' })[0]?.status, 'dismissed');
        freshnessMode = 'fresh';

        // When Q12 away/locked -> MUST clamp to pending_approval + decision card!
        rt.db.setUserState({ locked: true }, clockMs + 8500);
        await rt.feishuMirror.ingestMessage(
          {
            message_id: 'om_auto_locked_1',
            chat_id: 'oc_auto_cas_3',
            chat_type: 'p2p',
            sender_id: 'ou_cas3',
            sender_name: '周同学',
            sender_type: 'user',
            text: '查询接口文档地址',
            create_time: clockMs + 9000,
          },
          { name: '周同学', chat_type: 'p2p', member_count: 2 },
        );
        assert.equal(sentLarkTexts.length, 1, 'P1-5 Q12 locked state MUST clamp auto-send');
        assert.equal(rt.db.listMatters({ sessionKey: 'lark:oc_auto_cas_3' })[0]?.status, 'pending_approval');
        rt.db.setUserState({ locked: false, idle: 0 }, clockMs + 9500);

        // 3) Cross-channel traces: trace stored under `lark:oc_trace_src` referenced by `chief` message `turn_id`
        rt.db.appendTraceEvent({
          turn_id: 'turn_cross_50',
          session_key: 'lark:oc_trace_src',
          kind: 'reasoning_delta',
          title: '跨渠道思考步骤',
          content: '查证文档依据',
          created_at: clockMs + 10_000,
        });
        rt.db.upsertSessionMessage({
          session_key: 'chief',
          ext_id: 'msg_cross_trace_50',
          role: 'chief_twin',
          sender_name: '🏠 主分身',
          content: '跨渠道汇报',
          rich_meta: { turn_id: 'turn_cross_50' },
          created_at: clockMs + 10_001,
        });
        const chiefDetail = await dispatchHttp(rt, 'GET', '/api/sessions/chief');
        const tracesByTurn = chiefDetail.json.tracesByTurn as Record<string, unknown[]>;
        assert.ok(
          Array.isArray(tracesByTurn.turn_cross_50) && tracesByTurn.turn_cross_50.length === 1,
          'P1-5 GET /api/sessions/:key MUST aggregate cross-channel traces by message turn_id',
        );

        // 4) Drafting inside `topic:*` session emits inline `decision` A2UI card with `draft_text`!
        const topicOpen = await dispatchHttp(rt, 'POST', '/api/sessions/open', {
          kind: 'topic',
          title: '支付发布专项',
          chat_id: 'oc_pay_topic_50',
        });
        const topicKey = (topicOpen.json.session as { session_key: string }).session_key;
        const topicDraftRes = await dispatchHttp(
          rt,
          'POST',
          `/api/sessions/${encodeURIComponent(topicKey)}/message`,
          { mode: 'whisper', text: '帮我草拟回复发给支付群' },
        );
        assert.equal(topicDraftRes.status, 200);
        const topicReplyMsg = topicDraftRes.json.assistant_message as SessionMessage;
        assert.equal(topicReplyMsg.rich_meta.a2ui?.card_kind, 'decision', 'P1-5 topic draft MUST emit inline decision A2UI card');
        assert.equal(topicReplyMsg.rich_meta.a2ui?.draft_text, '支付灰度观测稳定，准备切全量');
        const topicDetail = await dispatchHttp(rt, 'GET', `/api/sessions/${encodeURIComponent(topicKey)}`);
        assert.ok((topicDetail.json.matters as unknown[]).length >= 1, 'P1-5 topic detail MUST include linked drafted Matter');

        // ── P2-3: `enable_connector` invalid command caught gracefully + `raw_snippet` leading-prose code line offset ──
        const badConnChat = await dispatchHttp(rt, 'POST', '/api/sessions/chief/message', {
          mode: 'whisper',
          text: '请接入自定义危险命令连接器',
        });
        assert.equal(badConnChat.status, 200);
        assert.ok(
          String((badConnChat.json.assistant_message as SessionMessage).content).includes('无法开启观察器'),
          'P2-3 invalid custom_cli via twin_action MUST be caught cleanly',
        );

        const snippetWithProse = [
          '这是前导说明第一行',
          '这是前导说明第二行',
          '```ts',
          'export function calcExactOffset(n: number): number {',
          '  return n * 42;',
          '}',
          '```',
        ].join('\n');
        const snipRes = await dispatchHttp(rt, 'POST', '/api/knowledge/ingest', {
          input: snippetWithProse,
          title: '含前言代码片段',
          session_key: 'chief',
        });
        assert.equal(snipRes.status, 200);
        const snipId = String(snipRes.json.source_id);
        const snipHits = rt.knowledge.searchNodes('calcExactOffset', 5);
        assert.ok(snipHits.length >= 1);
        assert.equal(snipHits[0]!.anchor.start_line, 4, 'P2-3 fenced raw_snippet line number MUST account for leading prose + fence');
        const snipAnchor = rt.knowledge.readNodeAnchor(snipId, snipHits[0]!.node_id);
        assert.ok(snipAnchor.excerpt?.includes('export function calcExactOffset'), 'P2-3 excerpt MUST slice exact code line');

        // ── P1-8: Knowledge ingest & delete refresh `badge.knowledge_sources` SSE! ──
        assert.ok(badgeKnowledgeCounts.includes(1), 'P1-8 ingest MUST emit updated badge.knowledge_sources');
        await dispatchHttp(rt, 'DELETE', `/api/knowledge/${snipId}`);
        assert.equal(
          badgeKnowledgeCounts[badgeKnowledgeCounts.length - 1],
          0,
          'P1-8 deleteSource MUST emit badge.knowledge_sources = 0',
        );
      } finally {
        await rt.stop();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('7. Proactive Digital Twin 4.0: Live Perception Radar + 1-Click Feedback, Proactive Watcher Investigation & Overdue Nudge Draft, Auto-Growing LLM Knowledge + Auto-Retrieval Citations, 3-Tier Preset & About-Me Profile', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'spy-v4-proactive-'));
    try {
      const seenPrompts: string[] = [];
      let llmKnowledgeCalls = 0;
      const rt = createSpyRuntime({
        stateDir: tmp,
        dbPath: join(tmp, 'spy.db'),
        unifiedCognition: true,
        preferAppServer: false,
        useCodexKnowledgeSkill: true,
        burstWindowMs: 0,
        commandRunner: {
          async run(_cmd, args) {
            if (args.includes('+fetch')) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  title: '支付网关容灾与超时手册',
                  markdown: '# 支付网关超时规范\n\n## 重试阈值\n支付网关下游超时上限固定为 850ms，超过 3 次触发熔断降级。\n',
                }),
                stderr: '',
              };
            }
            return { code: 0, stdout: '{}', stderr: '' };
          },
        },
        codexRunner: makeMockCodex((prompt) => {
          seenPrompts.push(prompt);
          if (prompt.includes('Memory Ingest Skill') || prompt.includes('Material To Ingest')) {
            llmKnowledgeCalls += 1;
            return JSON.stringify({
              title: '支付网关超时规范',
              summary: '规定支付网关下游超时阈值 850ms 及 3 次重试熔断策略。',
              tags: ['支付网关', '超时', '熔断'],
              wiki_links: [],
              wiki_markdown: '## 核心规范\n- 下游超时阈值 850ms，连续 3 次失败触发熔断降级。',
              nodes: [
                {
                  node_id: 'n_timeout',
                  title: '重试阈值',
                  summary: '支付网关下游超时上限固定为 850ms，超过 3 次触发熔断降级。',
                  anchor: { section: '重试阈值', start_line: 3, end_line: 4 },
                  keywords: ['支付网关', '850ms', '超时', '熔断'],
                  children: [],
                },
              ],
            });
          }
          if (prompt.includes('命中的追踪事项')) {
            return [
              '已结合知识库核实：当前 850ms 阈值规范达标，P99 420ms 远低于上限。',
              '<twin_action>{"kind":"propose_matter","category":"fact","title":"回复李四压测验收结论","judgment":"已结合支付网关超时规范核实 P99=420ms 低于 850ms 阈值","confidence":0.9,"draft_text":"收到，P99 420ms 在 850ms 规范阈值内，压测结论通过！"}</twin_action>',
            ].join('\n');
          }
          return '根据已沉淀的支付网关超时规范，下游超时阈值是 850ms，超过 3 次触发熔断。';
        }),
        acquireLock: false,
      });

      try {
        // 1. Auto-Growing LLM Knowledge + 24h dedup + ignore patterns + full-pipeline auto-retrieval & citation counting!
        const docUrl = 'https://bytedance.feishu.cn/docx/PayTimeoutDoc99';
        const auto1 = await rt.knowledge.enqueueAutoIngest({
          input: docUrl,
          origin_mode: 'auto_doc',
          category: 'doc',
        });
        assert.ok(auto1 && !auto1.skipped, 'first auto-ingest MUST succeed via Codex Skill');
        assert.equal(auto1.source.ingested_via, 'codex_skill');
        assert.equal(auto1.source.origin_mode, 'auto_doc');
        assert.equal(llmKnowledgeCalls, 1);

        // 24h content-hash dedup skips re-running LLM on unchanged doc!
        const auto2 = await rt.knowledge.enqueueAutoIngest({
          input: docUrl,
          origin_mode: 'auto_doc',
          category: 'doc',
        });
        assert.ok(auto2?.skipped && auto2.skipReason === 'dedup_24h_unchanged');
        assert.equal(llmKnowledgeCalls, 1, 'unchanged doc within 24h MUST NOT re-invoke LLM');

        // Full-pipeline auto-retrieval during chat injects exact excerpt, attaches clickable citation chips, and increments citation_count!
        const chatRes = await dispatchHttp(rt, 'POST', '/api/sessions/chief/message', {
          mode: 'whisper',
          text: '支付网关的超时阈值和熔断规则是多少？',
        });
        assert.equal(chatRes.status, 200);
        const lastPrompt = seenPrompts[seenPrompts.length - 1] ?? '';
        assert.ok(lastPrompt.includes('850ms'), 'chat prompt MUST automatically inject retrieved knowledge excerpt');
        const assistantMsg = chatRes.json.assistant_message as SessionMessage;
        assert.ok(
          (assistantMsg.rich_meta.entities ?? []).some((e) => e.kind === 'knowledge_node' && e.source_id === auto1.source.id),
          'assistant reply MUST attach clickable knowledge_node citation chip',
        );
        const refreshedSource = rt.db.getKnowledgeSource(auto1.source.id);
        assert.equal(refreshedSource?.citation_count, 1, 'auto-retrieval MUST increment citation_count');

        // Ignore pattern suppresses future auto-ingest
        const ignRes = await dispatchHttp(rt, 'POST', '/api/knowledge/ignore', {
          pattern: 'noisy-wiki.feishu.cn',
        });
        assert.equal(ignRes.status, 200);
        const skippedIgn = await rt.knowledge.enqueueAutoIngest({
          input: 'https://noisy-wiki.feishu.cn/docx/Ignored1',
          origin_mode: 'auto_browser',
        });
        assert.equal(skippedIgn, null, 'ignored pattern MUST be skipped silently');

        // 2. Real-Time Perception Radar + 1-click mute/unmute feedback!
        const noisyIngest = await rt.feishuMirror.ingestMessage(
          {
            message_id: 'om_radar_noise_1',
            chat_id: 'oc_big_chatter',
            chat_type: 'group',
            sender_id: 'ou_bot_x',
            sender_name: '监控播报机器人',
            sender_type: 'bot',
            text: '日常例行巡检完成',
            create_time: Date.now(),
          },
          { name: '千人闲聊大群', member_count: 500 },
        );
        assert.equal(noisyIngest.filteredByTier0, true);

        const radarRes = await dispatchHttp(rt, 'GET', '/api/radar?decision=filtered');
        assert.equal(radarRes.status, 200);
        const filteredSignals = radarRes.json.signals as Array<{ chat_id: string; reason_human: string }>;
        assert.ok(
          filteredSignals.some((s) => s.chat_id === 'oc_big_chatter' && s.reason_human.includes('静默挡掉')),
          'GET /api/radar MUST expose human-readable filtered signals',
        );

        const fbRes = await dispatchHttp(rt, 'POST', '/api/radar/feedback', {
          chat_id: 'oc_big_chatter',
          chat_name: '千人闲聊大群',
          action: 'unmute',
        });
        assert.equal(fbRes.status, 200);
        assert.ok(rt.memory.getContactTiers().watchedChats.includes('oc_big_chatter'), 'radar unmute MUST mark chat as watched');

        // 3. Proactive Watcher Hit Investigation & Overdue Nudge Draft (NEVER auto-sent!)
        const createdW = await dispatchHttp(rt, 'POST', '/api/watchers', {
          title: '盯李四发支付压测结论',
          source_kind: 'feishu',
          target_chat_id: 'oc_pay_stress',
          target_sender_name: '李四',
          match_keywords: ['压测', 'P99'],
          condition_desc: '李四发出压测结果后立刻核对 850ms 规范并起草回复',
          on_match_action: 'propose_reply',
          post_card: false,
        });
        assert.equal(createdW.status, 200);
        const watcherId = String((createdW.json.watcher as { id: string }).id);

        await rt.feishuMirror.ingestMessage(
          {
            message_id: 'om_stress_hit_1',
            chat_id: 'oc_pay_stress',
            chat_type: 'group',
            sender_id: 'ou_lisi',
            sender_name: '李四',
            sender_type: 'user',
            text: '支付压测跑完了，P99 是 420ms，你看下过不过？',
            create_time: Date.now() + 1000,
          },
          { name: '支付压测群', member_count: 8 },
        );
        await rt.flushPending();

        const updatedW = rt.db.getLiveWatcher(watcherId);
        assert.equal(updatedW?.status, 'triggered');
        assert.equal(updatedW?.stage, 'needs_you');
        assert.ok(updatedW?.matter_id, 'proactive watcher hit MUST investigate and link a concrete Matter');
        const linkedMatter = rt.db.getMatter(updatedW!.matter_id!);
        assert.ok(linkedMatter && linkedMatter.draft_text.includes('420ms'), 'watcher-generated Matter MUST contain investigated draft');

        // Overdue watcher drafts a polite nudge in pending_approval (NEVER auto-sent!)
        const overdueW = rt.autonomy.createWatcher({
          title: '盯王五给方案排期',
          source_kind: 'feishu',
          target_chat_id: 'oc_wangwu',
          target_sender_name: '王五',
          condition_desc: '等待王五回复排期',
          deadline_at: Date.now() - 5_000,
        });
        rt.autonomy.sweepExpiredWatchers(Date.now());
        await rt.flushPending();
        const expiredW = rt.db.getLiveWatcher(overdueW.watcher.id);
        assert.equal(expiredW?.status, 'expired');
        assert.ok(expiredW?.matter_id, 'overdue watcher MUST draft a polite nudge Matter');
        const nudgeMatter = rt.db.getMatter(expiredW!.matter_id!);
        assert.equal(nudgeMatter?.status, 'pending_approval', 'overdue nudge MUST wait for user 1-click confirmation and NEVER auto-send');

        // 4. 3-Tier Autonomy Preset + About-Me Profile Traits API
        const presetAsk = await dispatchHttp(rt, 'POST', '/api/autonomy/preset', { preset: 'ask_all' });
        assert.equal(presetAsk.status, 200);
        assert.equal((presetAsk.json.autonomy as { paused: boolean; preset: string }).paused, true);
        assert.equal((presetAsk.json.autonomy as { preset: string }).preset, 'ask_all');

        const presetPro = await dispatchHttp(rt, 'POST', '/api/autonomy/preset', { preset: 'proactive' });
        assert.equal(presetPro.status, 200);
        assert.equal((presetPro.json.autonomy as { paused: boolean; preset: string }).paused, false);
        assert.equal((presetPro.json.autonomy as { preset: string }).preset, 'proactive');

        // Hard redlines remain UNTOUCHABLE even under proactive preset!
        const redlineEval = rt.autonomy.evaluateForMatter({
          originSession: null,
          originSessionKey: 'lark:oc_test',
          chatId: 'oc_test',
          category: 'commitment',
          confidence: 0.99,
          reversible: true,
          draftText: '我保证本周五一定按时上线',
          evidence: [{ source_type: 'lark_doc', title: 'doc', snippet: 'ok' }],
          hasEvidence: true,
        });
        assert.equal(redlineEval.outcome, 'needs_approval');
        assert.equal(redlineEval.clampedByRedline, true);

        const addTrait = await dispatchHttp(rt, 'POST', '/api/memory/profile', {
          section: 'style',
          text: '技术评审直接贴数据与代码行号，不绕弯子',
        });
        assert.equal(addTrait.status, 200);
        const addedTrait = addTrait.json.trait as { id: string; text: string };
        assert.ok(addedTrait?.id);
        const delTrait = await dispatchHttp(rt, 'DELETE', `/api/memory/profile/${encodeURIComponent(addedTrait.id)}`);
        assert.equal(delTrait.status, 200);
      } finally {
        await rt.stop();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('8. Regression (高岩 missed DM): active p2p never starved by 25 pinned groups, --no-reactions passed, first-seen DM triaged, NO_OP fallback Matter, legacy S1 card bridged, & real Feishu poll errors surfaced', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'spy-v3-gaoyan-repro-'));
    const baseNow = Date.now();
    const seenMsgListCalls: string[][] = [];
    const seenChatListCalls: string[][] = [];

    try {
      const rt = createSpyRuntime({
        stateDir: tmp,
        dbPath: join(tmp, 'spy.db'),
        unifiedCognition: true,
        preferAppServer: false,
        burstWindowMs: 0,
        now: () => baseNow,
        commandRunner: {
          async run(cmd, args) {
            if (cmd === 'lark-cli' && args.includes('+feed-shortcut-list')) {
              const shortcuts = Array.from({ length: 25 }, (_, i) => ({
                feed_card_id: `oc_pinned_${i}`,
                name: `置顶大群_${i}`,
              }));
              return { code: 0, stdout: JSON.stringify({ data: { items: shortcuts } }), stderr: '' };
            }
            if (cmd === 'lark-cli' && args.includes('+chat-list')) {
              seenChatListCalls.push(args);
              // Active ByActiveTimeDesc list has 高岩's brand-new 1v1 DM right at the top!
              return {
                code: 0,
                stdout: JSON.stringify({
                  data: {
                    items: [
                      {
                        chat_id: 'oc_gaoyan_dm',
                        chat_type: 'p2p',
                        name: '高岩',
                        last_message_time: String(baseNow - 60_000),
                      },
                      ...Array.from({ length: 12 }, (_, i) => ({
                        chat_id: `oc_other_group_${i}`,
                        chat_type: 'group',
                        name: `普通活跃群_${i}`,
                        member_count: 50,
                      })),
                    ],
                    has_more: false,
                  },
                }),
                stderr: '',
              };
            }
            if (cmd === 'lark-cli' && args.includes('+chat-messages-list')) {
              seenMsgListCalls.push(args);
              const cidIdx = args.indexOf('--chat-id');
              const chatId = cidIdx >= 0 ? args[cidIdx + 1] : '';
              if (chatId === 'oc_gaoyan_dm') {
                return {
                  code: 0,
                  stdout: JSON.stringify({
                    data: {
                      items: [
                        {
                          message_id: 'om_gaoyan_dm_1',
                          msg_type: 'text',
                          create_time: String(baseNow - 60_000),
                          sender: { id: 'ou_gaoyan', sender_type: 'user', sender_name: '高岩' },
                          body: {
                            content: JSON.stringify({
                              text: '俊杰你好，想请息流 oncall 帮忙把 TCC 空间 flow.alice.polling_config_device_id_list 接入息流「A项目」，麻烦确认下服务账号名称？',
                            }),
                          },
                        },
                      ],
                    },
                  }),
                  stderr: '',
                };
              }
              return { code: 0, stdout: JSON.stringify({ data: { items: [] } }), stderr: '' };
            }
            return { code: 0, stdout: '{}', stderr: '' };
          },
        },
        // Deliberately return NO_OP from Codex to verify real human colleague DM is NEVER silently swallowed!
        codexRunner: makeMockCodex(() => 'NO_OP'),
        acquireLock: false,
      });

      rt.feishuMirror.setSelfUserId('ou_me_junjie', '马俊杰');

      try {
        // 8a. Seed a legacy open S1 card (matching real 【@我·高岩】息流 SDK 的鸿蒙支持情况待确认!)
        await rt.cards.upsert({
          thread_key: 'feishu:oc_group_hongmeng',
          type: 'ready',
          channel: 'digest',
          lines: [
            '【@我·高岩】息流 SDK 的鸿蒙支持情况待确认',
            '证据：群消息 om_hm_1 只有高岩的提问',
            '已做：拟好暂缓回复并准备跟进待办',
            '草稿：鸿蒙支持情况我确认下，半小时内同步给你。',
            '因为：确定性打分 2',
          ],
          buttons: [{ id: 'send', label: '发送', primary: true, action: 'execute' }],
          detail: {
            scenario: 's1_reply',
            chat_id: 'oc_group_hongmeng',
            message_id: 'om_hm_1',
            sender_id: 'ou_gaoyan',
            sender_name: '高岩',
            draft: '鸿蒙支持情况我确认下，半小时内同步给你。',
            evidence: ['群消息 om_hm_1 只有高岩的提问'],
          },
        });

        // 8b. Run normal syncOnce (even with 25 pinned groups!)
        const syncRes = await rt.feishuMirror.syncOnce({ maxChats: 20, triggerCognition: true, asyncTriage: false });
        await rt.flushPending();

        // Assert 1: --no-reactions MUST be passed on im +chat-messages-list to avoid 8s timeout avalanche!
        assert.ok(seenMsgListCalls.length > 0, 'im +chat-messages-list must be invoked');
        assert.ok(
          seenMsgListCalls.every((a) => a.includes('--no-reactions')),
          'im +chat-messages-list MUST pass --no-reactions to prevent per-message reaction fetch timeouts',
        );

        // Assert 2: 高岩's active p2p DM MUST NOT be starved behind 25 pinned groups (checked FIRST!)
        const firstCheckedChatId = seenMsgListCalls[0]?.[seenMsgListCalls[0]!.indexOf('--chat-id') + 1];
        assert.equal(
          firstCheckedChatId,
          'oc_gaoyan_dm',
          'active p2p DM from 高岩 MUST be prioritized ahead of 25 pinned groups',
        );
        assert.ok(syncRes.newMessages >= 1, '高岩 DM must be ingested');

        // Assert 3: First-seen brand-new DM (prevCursorTs === 0) MUST NOT be dropped as initial backfill,
        // AND even when LLM returns NO_OP on a colleague's substantive 1v1 request, a fallback pending_approval Matter MUST exist!
        const dmMatters = rt.db.listOpenMatters(50).filter((m) => m.origin_session_key === 'lark:oc_gaoyan_dm');
        assert.ok(
          dmMatters.length >= 1,
          'brand-new unreplied 1v1 DM from 高岩 MUST surface as an open Matter on Today Workspace even when prevCursorTs===0 and LLM returns NO_OP',
        );

        // Assert 4: Fast 6s focus poll MUST discover brand-new p2p DMs via lightweight p2p chat-list
        const focusCallBefore = seenChatListCalls.length;
        await rt.feishuMirror.syncFocusChatsOnly({ triggerCognition: true, asyncTriage: false });
        assert.ok(
          seenChatListCalls.length > focusCallBefore,
          'syncFocusChatsOnly MUST quickly probe top active p2p DMs so brand-new colleagues are detected within 6s',
        );

        // Assert 5: Open legacy S1 card (【@我·高岩】) MUST be surfaced in GET /api/bootstrap-state openMatters!
        const bootRes = await dispatchHttp(rt, 'GET', '/api/bootstrap-state');
        assert.equal(bootRes.status, 200);
        const openMatters = (bootRes.json.openMatters as Array<{ origin_session_key: string; title: string }>) ?? [];
        assert.ok(
          openMatters.some((m) => m.origin_session_key === 'lark:oc_group_hongmeng' && m.title.includes('高岩')),
          'open legacy S1 reply cards MUST be bridged into openMatters so Today Workspace never hides them',
        );
      } finally {
        await rt.stop();
      }

      // Assert 6: When lark-cli fails/times out, feishu_im connector MUST surface a real last_error (NEVER fake green online!)
      const errTmp = mkdtempSync(join(tmpdir(), 'spy-v3-feishu-err-'));
      try {
        const errRt = createSpyRuntime({
          stateDir: errTmp,
          dbPath: join(errTmp, 'spy.db'),
          unifiedCognition: true,
          preferAppServer: false,
          commandRunner: {
            async run(cmd, args) {
              if (cmd === 'lark-cli' && args.includes('+chat-list')) {
                return {
                  code: 3,
                  stdout: '',
                  stderr: JSON.stringify({
                    ok: false,
                    error: { type: 'authentication', message: 'need_user_authorization' },
                  }),
                };
              }
              return { code: 0, stdout: '{}', stderr: '' };
            },
          },
          codexRunner: makeMockCodex(() => 'NO_OP'),
          acquireLock: false,
        });
        try {
          const rErr = await errRt.feishuMirror.syncOnce();
          assert.ok((rErr as { error?: string }).error, 'syncOnce MUST return error diagnostic when lark-cli fails');
          const feishuConn = errRt.db.findPlatformConnectorByKind('feishu_im');
          assert.ok(
            feishuConn?.last_error && feishuConn.last_error.includes('need_user_authorization'),
            'feishu_im connector MUST record real last_error instead of faking green online',
          );
        } finally {
          await errRt.stop();
        }
      } finally {
        rmSync(errTmp, { recursive: true, force: true });
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
