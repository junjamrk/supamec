import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createSpyRuntime } from '../src/main.js';
import { handleTwinV1HttpRequest } from '../src/twin-v1/index.js';
import type { CommandRunner } from '../src/types.js';

async function callRuntimeV1(
  runtime: ReturnType<typeof createSpyRuntime>,
  method: string,
  pathWithQuery: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  req.method = method;
  req.url = pathWithQuery;
  req.headers = { 'content-type': 'application/json' };

  const res = new ServerResponse(req);
  const chunks: Buffer[] = [];
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);

  res.write = ((chunk: unknown) => {
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return origWrite(chunk as never);
  }) as typeof res.write;

  let finishedResolve!: () => void;
  const finished = new Promise<void>((r) => {
    finishedResolve = r;
  });

  res.end = ((chunk?: unknown) => {
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    const out = origEnd(chunk as never);
    finishedResolve();
    return out;
  }) as typeof res.end;

  const url = new URL(pathWithQuery, 'http://127.0.0.1');
  const handlerPromise = handleTwinV1HttpRequest({
    req,
    res,
    url,
    twinV1: runtime.twinV1,
    providerManager: runtime.providerManager,
    spyDb: runtime.db,
    larkChatOps: runtime.larkChatOps,
    feishuMirror: runtime.feishuMirror,
  });

  if (body) {
    req.push(Buffer.from(JSON.stringify(body), 'utf8'));
  }
  req.push(null);

  await handlerPromise;
  await finished;
  socket.destroy();

  const rawText = Buffer.concat(chunks).toString('utf8');
  const jsonStart = rawText.indexOf('{');
  const json = jsonStart >= 0 ? (JSON.parse(rawText.slice(jsonStart)) as Record<string, unknown>) : {};
  return { status: res.statusCode, json };
}

async function callRuntimeV1Raw(
  runtime: ReturnType<typeof createSpyRuntime>,
  method: string,
  pathWithQuery: string,
  opts: { body?: Record<string, unknown>; now?: () => number } = {},
): Promise<{
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}> {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  req.method = method;
  req.url = pathWithQuery;
  req.headers = { 'content-type': 'application/json' };

  const res = new ServerResponse(req);
  const bodyChunks: Buffer[] = [];
  const origEnd = res.end.bind(res);

  let finishedResolve!: () => void;
  const finished = new Promise<void>((r) => {
    finishedResolve = r;
  });

  res.end = ((chunk?: unknown) => {
    if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
      bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    const out = origEnd(chunk as never);
    finishedResolve();
    return out;
  }) as typeof res.end;

  const url = new URL(pathWithQuery, 'http://127.0.0.1');
  const handlerPromise = handleTwinV1HttpRequest({
    req,
    res,
    url,
    twinV1: runtime.twinV1,
    providerManager: runtime.providerManager,
    spyDb: runtime.db,
    larkChatOps: runtime.larkChatOps,
    feishuMirror: runtime.feishuMirror,
    now: opts.now,
  });

  if (opts.body) {
    req.push(Buffer.from(JSON.stringify(opts.body), 'utf8'));
  }
  req.push(null);

  await handlerPromise;
  await finished;
  socket.destroy();

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(res.getHeaders())) {
    if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return {
    status: res.statusCode,
    headers,
    body: Buffer.concat(bodyChunks),
  };
}

describe('Live Feishu -> Spy Digital Twin v1 End-to-End Bridge (`main.ts` Runtime)', () => {
  it('routes real incoming Feishu messages (DM & @me) into TwinV1 Clues, exposes real sessions via /api/v1/bootstrap, sends outbound Feishu replies, and auto-clears on self reply', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'smc-live-feishu-bridge-'));
    const sentCommands: Array<{ bin: string; args: string[] }> = [];

    const mockCmd: CommandRunner = {
      run: async (bin, args) => {
        sentCommands.push({ bin, args });
        if (bin === 'lark-cli' && (args.includes('+messages-reply') || args.includes('+messages-send'))) {
          return {
            code: 0,
            stdout: JSON.stringify({ data: { message_id: 'om_sent_reply_888' } }),
            stderr: '',
          };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    };

    const runtime = createSpyRuntime({
      stateDir: tmp,
      dbPath: ':memory:',
      acquireLock: false,
      commandRunner: mockCmd,
    });

    const syncEvents: string[] = [];
    runtime.bus.subscribe((ev) => {
      if (ev.type === 'v1.sync') {
        syncEvents.push(ev.reason);
      }
    });

    try {
      const t0 = 1_764_650_000_000;

      // 1. Unpinned group chatter WITHOUT @me -> stays in ephemeral RAM, creates ZERO clues!
      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_grp_noise_1',
          chat_id: 'oc_large_grp',
          chat_type: 'group',
          sender_id: 'ou_colleague_a',
          sender_name: '同事A',
          sender_type: 'user',
          text: '中午一起点外卖吗',
          create_time: t0,
          is_at_me: false,
        },
        { chat_id: 'oc_large_grp', name: '吃喝玩乐群', chat_type: 'group', member_count: 85 },
        { triggerCognition: false },
      );
      assert.equal(runtime.twinV1.clues.listActiveClues().length, 0);

      // 2. Real 1:1 Feishu DM arrives -> immediately creates a Clue in TwinV1 & emits SSE `v1.sync`!
      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_dm_peer_1',
          chat_id: 'oc_dm_zhangsan',
          chat_type: 'p2p',
          sender_id: 'ou_zhangsan',
          sender_name: '张三',
          sender_type: 'user',
          text: '今晚灰度窗口定在几点？帮忙确认一下',
          create_time: t0 + 5_000,
          is_at_me: false,
        },
        { chat_id: 'oc_dm_zhangsan', name: '张三', chat_type: 'p2p', member_count: 2 },
        { triggerCognition: false },
      );

      const cluesAfterDm = runtime.twinV1.clues.listActiveClues();
      assert.equal(cluesAfterDm.length, 1, 'Incoming Feishu DM must flow directly into TwinV1 Clues');
      assert.equal(cluesAfterDm[0]?.sessionTitle, '张三');
      assert.equal(cluesAfterDm[0]?.triggerMsgId, 'om_dm_peer_1');
      assert.ok(syncEvents.includes('clue.created'), 'SSE v1.sync must fire on incoming Feishu clue');

      // 3. Verify GET /api/v1/bootstrap returns real activeClues, recentFeishuSessions, and feishuIngress!
      const boot = await callRuntimeV1(runtime, 'GET', '/api/v1/bootstrap');
      assert.equal(boot.status, 200);
      const bootClues = boot.json.activeClues as Array<{ id: string; sessionKey: string }>;
      const recentSessions = boot.json.recentFeishuSessions as Array<{ sessionKey: string; title: string }>;
      const ingress = boot.json.feishuIngress as { connected: boolean; detail: string };
      assert.equal(bootClues.length, 1);
      assert.ok(recentSessions.some((s) => s.sessionKey === 'lark:oc_dm_zhangsan' && s.title === '张三'));
      assert.equal(ingress.connected, true);

      // 4. Verify GET /api/v1/sessions/:sessionKey returns real Feishu messages from SpyDb + TwinV1!
      const sessRes = await callRuntimeV1(
        runtime,
        'GET',
        `/api/v1/sessions/${encodeURIComponent('lark:oc_dm_zhangsan')}`,
      );
      assert.equal(sessRes.status, 200);
      const view = sessRes.json.view as { timelineMessages: Array<{ text: string }> };
      assert.ok(view.timelineMessages.some((m) => m.text.includes('今晚灰度窗口定在几点')));

      // 5. Clicking `[发出]` (`POST /api/v1/clues/act`) dispatches real Feishu reply via lark-cli!
      const actRes = await callRuntimeV1(runtime, 'POST', '/api/v1/clues/act', {
        clueId: cluesAfterDm[0]!.id,
        action: 'send_draft',
        editedDraftText: '今晚 20:00 准时开始灰度。',
      });
      assert.equal(actRes.status, 200);
      // Wait a tick for async dispatchNow(0s)
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(
        sentCommands.some(
          (c) => c.bin === 'lark-cli' && c.args.includes('+messages-reply') && c.args.includes('om_dm_peer_1'),
        ),
        'Approving a Clue draft must send a real Feishu reply',
      );

      // 6. Group @me arrives -> creates Clue; then user replies directly in Feishu (`forceIsSelf: true`) -> auto-clears!
      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_grp_at_1',
          chat_id: 'oc_release_grp',
          chat_type: 'group',
          sender_id: 'ou_lisi',
          sender_name: '李四',
          sender_type: 'user',
          text: '@我 接口兼容开关打开了吗？',
          create_time: t0 + 20_000,
          is_at_me: true,
        },
        { chat_id: 'oc_release_grp', name: '发布协同群', chat_type: 'group', member_count: 18 },
        { triggerCognition: false },
      );
      assert.equal(
        runtime.twinV1.clues.listActiveClues().filter((c) => c.status === 'needs_you').length,
        1,
      );

      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_grp_self_reply_1',
          chat_id: 'oc_release_grp',
          chat_type: 'group',
          parent_id: 'om_grp_at_1',
          sender_id: 'ou_me',
          sender_name: '我',
          sender_type: 'user',
          text: '已经打开了，配置中心已全量生效。',
          create_time: t0 + 25_000,
          is_at_me: false,
        },
        { chat_id: 'oc_release_grp', name: '发布协同群', chat_type: 'group', member_count: 18 },
        { triggerCognition: false, forceIsSelf: true },
      );
      assert.equal(
        runtime.twinV1.clues.listActiveClues().filter((c) => c.status === 'needs_you').length,
        0,
        'Replying directly inside Feishu must auto-settle the Clue in Spy',
      );

      // 7. Regression for triple-draft bug: 3 concurrent ingests of the SAME "@马俊杰 包子" message
      //    across numeric lark-chat-ops ID + lark-cli om_ ID MUST produce ONLY ONE draft card!
      await Promise.all([
        runtime.twinV1.ingestInboundFeishu({
          msgId: '749900112233445566',
          sessionKey: 'lark:oc_baozi_grp',
          chatId: 'oc_baozi_grp',
          sessionTitle: '研发闲聊群',
          chatType: 'group',
          memberCount: 15,
          isExternal: false,
          senderId: '7049550307499720706',
          senderName: '7049550307499720706',
          isSelf: false,
          isAtMe: true,
          text: '@马俊杰 包子',
          occurredAt: t0 + 40_000,
        }),
        runtime.twinV1.ingestInboundFeishu({
          msgId: 'om_baozi_mirror_1',
          sessionKey: 'lark:oc_baozi_grp',
          chatId: 'oc_baozi_grp',
          sessionTitle: '研发闲聊群',
          chatType: 'group',
          memberCount: 15,
          isExternal: false,
          senderId: 'ou_colleague_b',
          senderName: '王小明',
          isSelf: false,
          isAtMe: true,
          text: '@马俊杰 包子',
          occurredAt: t0 + 40_500,
        }),
        runtime.twinV1.ingestInboundFeishu({
          msgId: 'om_baozi_hydration_1',
          sessionKey: 'lark:oc_baozi_grp',
          chatId: 'oc_baozi_grp',
          sessionTitle: '研发闲聊群',
          chatType: 'group',
          memberCount: 15,
          isExternal: false,
          senderId: 'ou_colleague_b',
          senderName: '王小明',
          isSelf: false,
          isAtMe: true,
          text: '@马俊杰 包子',
          occurredAt: t0 + 40_800,
        }),
      ]);

      const baoziClues = runtime.twinV1.clues
        .listCluesForSession('lark:oc_baozi_grp')
        .filter((c) => c.status === 'needs_you');
      assert.equal(baoziClues.length, 1, 'Must never create 3 duplicate draft cards for the same message');
      assert.equal(baoziClues[0]?.triggerSenderName, '王小明');

      // 8. One-click session `auto` toggle (`POST /api/v1/sessions/:key/tier`) switches session to `auto`
      //    and moves the un-redlined pending draft into `delayed_send` (60s recallable countdown)!
      const tierRes = await callRuntimeV1(
        runtime,
        'POST',
        `/api/v1/sessions/${encodeURIComponent('lark:oc_baozi_grp')}/tier`,
        { tier: 'auto', title: '研发闲聊群' },
      );
      assert.equal(tierRes.status, 200);
      assert.equal(tierRes.json.effectiveTier, 'auto');
      const afterAutoClues = runtime.twinV1.clues.listCluesForSession('lark:oc_baozi_grp');
      assert.equal(afterAutoClues[0]?.status, 'delayed_send');

      // 9. Asking Chief "现在什么情况" NEVER dumps raw `[ep_xxx]` or `[Image: ...]` even when an episode contains "情况"
      runtime.twinV1.store.ingestEvidence({
        sourceKind: 'feishu_msg',
        externalId: 'om_old_lufan_1',
        channelKey: 'lark:oc_old_aiden',
        authorKind: 'peer',
        authorName: '卢凡',
        trustTier: 'internal_trusted',
        content: '详细情况AI自己总结了一下 [Image: img_v3_02173_104df6d8]',
        occurredAt: t0 - 30 * 86_400_000,
        groupIntoEpisode: true,
      });
      const chiefRes = await callRuntimeV1(runtime, 'POST', '/api/v1/chief/send', {
        text: '现在什么情况',
      });
      assert.equal(chiefRes.status, 200);
      const twinReply = String((chiefRes.json.twinMsg as { content?: string })?.content ?? '');
      assert.ok(!twinReply.includes('[ep_'), 'Chief reply must never dump raw [ep_xxx] episode headers');
      assert.ok(!twinReply.includes('[Image:'), 'Chief reply must never leak raw [Image: ...] tags');

      // 10. Manual pin vs unpin-all (`POST /api/v1/sessions/unpin-all`)
      await callRuntimeV1(
        runtime,
        'POST',
        `/api/v1/sessions/${encodeURIComponent('lark:oc_release_grp')}/pin`,
        { isPinned: true, title: '发布协同群', chatType: 'group' },
      );
      assert.equal(runtime.twinV1.clues.listPinnedSessions().length, 1);
      const unpinAllRes = await callRuntimeV1(runtime, 'POST', '/api/v1/sessions/unpin-all', {});
      assert.equal(unpinAllRes.status, 200);
      assert.equal(runtime.twinV1.clues.listPinnedSessions().length, 0);

      // 11. Dev Partner exposes bound local Git repositories out of the box
      const devRes = await callRuntimeV1(runtime, 'GET', '/api/v1/partner/dev');
      assert.equal(devRes.status, 200);
      const repos = (devRes.json.repos as Array<{ id: string }>) ?? [];
      assert.ok(repos.some((r) => r.id === 'supamec'), 'supamec workspace repo must be pre-registered');
    } finally {
      await runtime.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('unifies duplicate 陈祺悦 sessions, serves Feishu images via /api/v1/feishu/image/:key, surfaces oc_59cb3ca05295ad28820479f40fd8136c SOC bugs, and enforces 10-day myActivityAt sorting + More cleanup', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'smc-feishu-canonical-soc-img-'));
    const fixedNow = 1_796_200_000_000;
    const downloadCalls: Array<{ args: string[]; cwd?: string }> = [];

    // Minimal valid PNG header (`89 50 4E 47 0D 0A 1A 0A`) + payload
    const samplePngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    // Minimal valid JPEG header (`FF D8 FF E0`)
    const sampleJpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

    const mockCmd: CommandRunner = {
      run: async (bin, args, opts) => {
        if (bin === 'lark-cli' && args.includes('+messages-resources-download')) {
          downloadCalls.push({ args, cwd: opts?.cwd });
          const outIdx = args.indexOf('--output');
          const outName = outIdx >= 0 ? args[outIdx + 1] : '';
          if (outName && opts?.cwd) {
            mkdirSync(opts.cwd, { recursive: true });
            const keyIdx = args.indexOf('--file-key');
            const fKey = keyIdx >= 0 ? args[keyIdx + 1] : '';
            const bytes = fKey?.includes('jpeg') ? sampleJpegBytes : samplePngBytes;
            writeFileSync(join(opts.cwd, outName), bytes);
          }
          return { code: 0, stdout: '{"ok":true}', stderr: '' };
        }
        if (bin === 'lark-cli' && (args.includes('+messages-reply') || args.includes('+messages-send'))) {
          return {
            code: 0,
            stdout: JSON.stringify({ data: { message_id: 'om_unified_reply_01' } }),
            stderr: '',
          };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    };

    const runtime = createSpyRuntime({
      stateDir: tmp,
      dbPath: ':memory:',
      acquireLock: false,
      commandRunner: mockCmd,
      now: () => fixedNow,
    });

    const callJson = async (
      method: string,
      pathWithQuery: string,
      body?: Record<string, unknown>,
    ) => {
      const r = await callRuntimeV1Raw(runtime, method, pathWithQuery, {
        body,
        now: () => fixedNow,
      });
      const text = r.body.toString('utf8');
      const idx = text.indexOf('{');
      return {
        status: r.status,
        json: idx >= 0 ? (JSON.parse(text.slice(idx)) as Record<string, unknown>) : {},
      };
    };

    try {
      // ======================================================================
      // ① Duplicate `陈祺悦` across `lark:<numeric>` (`lark-chat-ops`) + `lark:oc_...` (`feishuMirror`)
      // ======================================================================
      const chenTimeA = fixedNow - 2 * 86_400_000; // 2 days ago (within 10d)
      const chenTimeB = chenTimeA + 35_000;

      // Numeric session created first by lark-chat-ops before oc_ was known
      await runtime.feishuMirror.ingestMessage(
        {
          message_id: '749911223344556677',
          chat_id: '749900001111222233',
          chat_type: 'p2p',
          sender_id: '704900112233',
          sender_name: '陈祺悦',
          sender_type: 'user',
          text: '帮忙看下这个报错截图 [Image: img_v3_02ab_deadbeef99]',
          create_time: chenTimeA,
          is_at_me: false,
        },
        { chat_id: '749900001111222233', name: '陈祺悦', chat_type: 'p2p', member_count: 2 },
        { triggerCognition: false },
      );

      // Same message + follow-up quoted reply mirrored via lark-cli on `oc_chenqiyue_hex01`
      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_chen_img_001',
          chat_id: 'oc_chenqiyue_hex01',
          chat_type: 'p2p',
          sender_id: 'ou_chenqiyue',
          sender_name: '陈祺悦',
          sender_type: 'user',
          text: '帮忙看下这个报错截图 [Image: img_v3_02ab_deadbeef99]',
          create_time: chenTimeA + 1_200,
          is_at_me: false,
        },
        { chat_id: 'oc_chenqiyue_hex01', name: '陈祺悦', chat_type: 'p2p', member_count: 2 },
        { triggerCognition: false },
      );

      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_chen_followup_002',
          chat_id: 'oc_chenqiyue_hex01',
          chat_type: 'p2p',
          parent_id: 'om_chen_img_001',
          sender_id: 'ou_chenqiyue',
          sender_name: '陈祺悦',
          sender_type: 'user',
          text: '上面这张图里网关返回了 403',
          create_time: chenTimeB,
          is_at_me: false,
        },
        { chat_id: 'oc_chenqiyue_hex01', name: '陈祺悦', chat_type: 'p2p', member_count: 2 },
        { triggerCognition: false },
      );

      // ======================================================================
      // ③ Raw `oc_59cb3ca05295ad28820479f40fd8136c` SOC Bug chat (unnamed raw oc_ + bot sender)
      // ======================================================================
      const socBugTime = fixedNow - 3 * 3_600_000; // 3 hours ago
      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_soc_bug_001',
          chat_id: 'oc_59cb3ca05295ad28820479f40fd8136c',
          chat_type: 'group',
          sender_id: 'cli_soc_bot',
          sender_name: 'SOC漏洞工单机器人',
          sender_type: 'bot',
          text: '【SOC漏洞工单】接口鉴权绕过缺陷待修复 https://meego.feishu.cn/supamec/issue/detail/998877 [Image: img_v3_jpeg_soc_01]',
          create_time: socBugTime,
          is_at_me: false,
        },
        {
          chat_id: 'oc_59cb3ca05295ad28820479f40fd8136c',
          // Intentionally omit `name` so DB stores raw `oc_59cb3ca05295ad28820479f40fd8136c`!
          chat_type: 'group',
          member_count: 6,
        },
        { triggerCognition: false },
      );

      // ======================================================================
      // ④ Additional sessions to test 10-day `myActivityAt` sorting + `moreFeishuSessions`
      // ======================================================================
      // A) Group `@我` 1 hour ago -> should rank #1 in `recentFeishuSessions`!
      const atMeTime = fixedNow - 1 * 3_600_000;
      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_at_me_recent',
          chat_id: 'oc_arch_review_grp',
          chat_type: 'group',
          sender_id: 'ou_tech_lead',
          sender_name: '赵架构',
          sender_type: 'user',
          text: '@我 核心链路超时阈值今天能拍板吗？',
          create_time: atMeTime,
          is_at_me: true,
        },
        { chat_id: 'oc_arch_review_grp', name: '核心架构评审群', chat_type: 'group', member_count: 16 },
        { triggerCognition: false },
      );

      // B) Noisy uninvolved group 5 minutes ago (fresh stranger chatter, NO @me, I never spoke -> myActivityAt = 0 -> More!)
      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_stranger_chatter_recent',
          chat_id: 'oc_tea_chatter_grp',
          chat_type: 'group',
          sender_id: 'ou_stranger_1',
          sender_name: '路人甲',
          sender_type: 'user',
          text: '下午茶拼单还差两杯奶茶',
          create_time: fixedNow - 5 * 60_000,
          is_at_me: false,
        },
        { chat_id: 'oc_tea_chatter_grp', name: '下午茶拼单群', chat_type: 'group', member_count: 42 },
        { triggerCognition: false },
      );

      // C) Old 1:1 DM from 14 days ago (> 10 days -> More + stale Clue!)
      const staleDmTime = fixedNow - 14 * 86_400_000;
      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_old_dm_14d',
          chat_id: 'oc_old_colleague',
          chat_type: 'p2p',
          sender_id: 'ou_old_colleague',
          sender_name: '孙老哥',
          sender_type: 'user',
          text: '上个月那份复盘文档发我一下？',
          create_time: staleDmTime,
          is_at_me: false,
        },
        { chat_id: 'oc_old_colleague', name: '孙老哥', chat_type: 'p2p', member_count: 2 },
        { triggerCognition: false },
      );

      // Verify `/api/v1/bootstrap`
      const boot = await callJson('GET', '/api/v1/bootstrap');
      assert.equal(boot.status, 200);

      const recent = boot.json.recentFeishuSessions as Array<{
        sessionKey: string;
        title: string;
        myActivityAt?: number;
        sessionTag?: string;
        aliasSessionKeys?: string[];
        badgeLabel?: string;
      }>;
      const more = boot.json.moreFeishuSessions as Array<{
        sessionKey: string;
        title: string;
        myActivityAt?: number;
        sessionTag?: string;
        aliasSessionKeys?: string[];
        badgeLabel?: string;
      }>;
      const activeClues = boot.json.activeClues as Array<{
        id: string;
        sessionKey: string;
        sessionTitle: string;
        isSocBug?: boolean;
        bugTicketUrl?: string;
      }>;

      // Check ①: ONLY ONE `陈祺悦` in `recentFeishuSessions`, primary key `lark:oc_chenqiyue_hex01`, merged aliases & unread!
      const chenSessions = [...recent, ...more].filter((s) => s.title === '陈祺悦');
      assert.equal(chenSessions.length, 1, 'Duplicate 陈祺悦 rows must be canonicalized into exactly 1 session');
      assert.equal(chenSessions[0]!.sessionKey, 'lark:oc_chenqiyue_hex01');
      assert.deepEqual(
        new Set(chenSessions[0]!.aliasSessionKeys),
        new Set(['lark:oc_chenqiyue_hex01', 'lark:749900001111222233']),
      );
      assert.equal(
        chenSessions[0]!.badgeLabel,
        '1',
        'Numeric badge must strictly reflect unified open needs_you clues (not raw unread message count)',
      );

      const chenClues = activeClues.filter((c) => c.sessionTitle === '陈祺悦');
      assert.equal(chenClues.length, 1, 'Duplicate 陈祺悦 clues across transports must unify into 1 active clue');
      assert.equal(chenClues[0]!.sessionKey, 'lark:oc_chenqiyue_hex01');

      // Check ③: `oc_59cb3ca05295ad28820479f40fd8136c` surfaced with synthesized `SOC Bug · ...` title & Clue!
      const socSess = recent.find(
        (s) => s.sessionKey === 'lark:oc_59cb3ca05295ad28820479f40fd8136c',
      );
      assert.ok(socSess, 'Raw oc_59cb3ca05295ad28820479f40fd8136c SOC bug chat must NEVER be dropped');
      assert.ok(
        socSess!.title.startsWith('SOC Bug · ') && socSess!.title.includes('接口鉴权绕过'),
        `Expected synthesized SOC Bug title, got: ${socSess!.title}`,
      );
      assert.equal(socSess!.sessionTag, 'soc_bug');

      const socClue = activeClues.find(
        (c) => c.sessionKey === 'lark:oc_59cb3ca05295ad28820479f40fd8136c',
      );
      assert.ok(socClue, 'SOC bug message must trigger a first-class Clue even from bot in unnamed oc_ chat');
      assert.equal(socClue!.isSocBug, true);
      assert.equal(socClue!.bugTicketUrl, 'https://meego.feishu.cn/supamec/issue/detail/998877');

      // Check ④: Strict `myActivityAt DESC` ordering in `recentFeishuSessions` (<=10d) vs `moreFeishuSessions`!
      assert.deepEqual(
        recent.map((s) => s.sessionKey),
        [
          'lark:oc_arch_review_grp', // 1h ago (@我)
          'lark:oc_59cb3ca05295ad28820479f40fd8136c', // 3h ago (SOC Bug)
          'lark:oc_chenqiyue_hex01', // 2d ago (1:1 DM)
        ],
        'recentFeishuSessions must contain ONLY <=10d personal-signal chats sorted strictly by myActivityAt DESC',
      );
      assert.equal(recent[0]!.sessionTag, 'at_me');
      assert.equal(recent[1]!.sessionTag, 'soc_bug');
      assert.equal(recent[2]!.sessionTag, 'dm');

      const moreKeys = more.map((s) => s.sessionKey);
      assert.ok(
        moreKeys.includes('lark:oc_tea_chatter_grp'),
        'Uninvolved group chatter (myActivityAt === 0) must go to moreFeishuSessions even if 5m ago',
      );
      assert.ok(
        moreKeys.includes('lark:oc_old_colleague'),
        'Sessions older than 10 days must go to moreFeishuSessions',
      );

      // Verify unified Session View via numeric alias key (`lark:749900001111222233`) -> merges messages, strips [Image:...], populates imageUrls & replyPreview!
      const chenViewRes = await callJson(
        'GET',
        `/api/v1/sessions/${encodeURIComponent('lark:749900001111222233')}`,
      );
      assert.equal(chenViewRes.status, 200);
      const chenView = chenViewRes.json.view as {
        session: { sessionKey: string; aliasSessionKeys?: string[] };
        timelineMessages: Array<{
          msgId: string;
          text: string;
          imageUrls?: string[];
          replyPreview?: { senderName: string; text: string };
        }>;
      };
      assert.equal(chenView.session.sessionKey, 'lark:oc_chenqiyue_hex01');
      const imgMsg = chenView.timelineMessages.find((m) => m.imageUrls && m.imageUrls.length > 0);
      assert.ok(imgMsg, 'Session timeline must expose structured imageUrls');
      assert.equal(imgMsg!.text, '帮忙看下这个报错截图', '[Image: img_...] tag must be stripped cleanly');
      assert.equal(
        imgMsg!.imageUrls![0],
        '/api/v1/feishu/image/img_v3_02ab_deadbeef99',
      );
      const followupMsg = chenView.timelineMessages.find((m) => m.msgId === 'om_chen_followup_002');
      assert.ok(followupMsg?.replyPreview, 'Quoted reply must populate replyPreview');
      assert.equal(followupMsg!.replyPreview!.senderName, '陈祺悦');
      assert.ok(followupMsg!.replyPreview!.text.includes('帮忙看下这个报错截图'));

      // ======================================================================
      // ② Verify `GET /api/v1/feishu/image/:imageKey` on-demand download + cache + magic bytes!
      // ======================================================================
      // Also push an uncached ring-buffer `om_...` image reference (simulating Tier-0 ring message not yet downloaded to disk)
      runtime.db.pushChannelRingMessage({
        channel_key: 'lark:oc_arch_review_grp',
        ext_id: 'om_cold_ring_img_99',
        sender_id: 'ou_tech_lead',
        sender_name: '赵架构',
        content: '压测火焰图 [Image: img_v3_cold_ondemand_77]',
        is_self: false,
        is_at_me: false,
        created_at: atMeTime + 1_000,
      });

      const downloadsBeforeCold = downloadCalls.length;
      // Call WITHOUT `?msgId=` so backend scans SpyDb (`findOmMessageIdByImageKey`) to resolve `om_cold_ring_img_99`!
      const imgRespCold = await callRuntimeV1Raw(
        runtime,
        'GET',
        '/api/v1/feishu/image/img_v3_cold_ondemand_77',
        { now: () => fixedNow },
      );
      assert.equal(imgRespCold.status, 200);
      assert.equal(imgRespCold.headers['content-type'], 'image/png');
      assert.equal(imgRespCold.headers['cache-control'], 'public, max-age=31536000, immutable');
      assert.deepEqual(imgRespCold.body, samplePngBytes);
      assert.equal(downloadCalls.length, downloadsBeforeCold + 1);
      assert.ok(downloadCalls[downloadCalls.length - 1]!.args.includes('om_cold_ring_img_99'));

      // Second request hits `<stateDir>/media/` cache directly (zero extra lark-cli spawns!)
      const imgRespCached = await callRuntimeV1Raw(
        runtime,
        'GET',
        '/api/v1/feishu/image/img_v3_cold_ondemand_77?msgId=om_cold_ring_img_99',
        { now: () => fixedNow },
      );
      assert.equal(imgRespCached.status, 200);
      assert.equal(
        downloadCalls.length,
        downloadsBeforeCold + 1,
        'Cached media file must serve without re-running lark-cli',
      );

      // Verify Chen Qiyue's image & SOC JPEG magic-byte detection (`FF D8 FF` -> `image/jpeg`)
      const chenImgResp = await callRuntimeV1Raw(
        runtime,
        'GET',
        '/api/v1/feishu/image/img_v3_02ab_deadbeef99',
        { now: () => fixedNow },
      );
      assert.equal(chenImgResp.status, 200);
      assert.equal(chenImgResp.headers['content-type'], 'image/png');
      assert.deepEqual(chenImgResp.body, samplePngBytes);

      const jpegResp = await callRuntimeV1Raw(
        runtime,
        'GET',
        '/api/v1/feishu/image/img_v3_jpeg_soc_01?msgId=om_soc_bug_001',
        { now: () => fixedNow },
      );
      assert.equal(jpegResp.status, 200);
      assert.equal(jpegResp.headers['content-type'], 'image/jpeg');
      assert.deepEqual(jpegResp.body, sampleJpegBytes);

      // ======================================================================
      // ④ Verify `POST /api/v1/sessions/cleanup` (`stale_clues`, `selected`, `more_all`)
      // ======================================================================
      // 1) `stale_clues`: settles the 14-day-old `孙老哥` clue while keeping fresh <=10d clues intact!
      const cleanStaleRes = await callJson('POST', '/api/v1/sessions/cleanup', {
        mode: 'stale_clues',
      });
      assert.equal(cleanStaleRes.status, 200);
      assert.equal(cleanStaleRes.json.cleanedCount, 1);
      const cluesAfterStale = cleanStaleRes.json.activeClues as Array<{ sessionKey: string }>;
      assert.ok(!cluesAfterStale.some((c) => c.sessionKey === 'lark:oc_old_colleague'));
      assert.ok(cluesAfterStale.some((c) => c.sessionKey === 'lark:oc_chenqiyue_hex01'));

      // 2) `selected`: cleaning `陈祺悦` via numeric alias key mutes BOTH `lark:7499...` and `lark:oc_...` & settles clue!
      const cleanSelectedRes = await callJson('POST', '/api/v1/sessions/cleanup', {
        mode: 'selected',
        sessionKeys: ['lark:749900001111222233'],
      });
      assert.equal(cleanSelectedRes.status, 200);
      const recentAfterSelected = cleanSelectedRes.json.recentFeishuSessions as Array<{ title: string }>;
      const moreAfterSelected = cleanSelectedRes.json.moreFeishuSessions as Array<{ title: string }>;
      const cluesAfterSelected = cleanSelectedRes.json.activeClues as Array<{ sessionTitle: string }>;
      assert.ok(!recentAfterSelected.some((s) => s.title === '陈祺悦'));
      assert.ok(!moreAfterSelected.some((s) => s.title === '陈祺悦'));
      assert.ok(!cluesAfterSelected.some((c) => c.sessionTitle === '陈祺悦'));

      // 3) `more_all`: sweeps all remaining sessions in `moreFeishuSessions` in one click!
      const cleanMoreAllRes = await callJson('POST', '/api/v1/sessions/cleanup', {
        mode: 'more_all',
      });
      assert.equal(cleanMoreAllRes.status, 200);
      assert.ok((cleanMoreAllRes.json.cleanedCount as number) >= 2);
      assert.deepEqual(cleanMoreAllRes.json.moreFeishuSessions, []);
      assert.equal(
        (cleanMoreAllRes.json.recentFeishuSessions as Array<unknown>).length,
        2,
        'Active <=10d sessions must remain untouched when sweeping More',
      );
    } finally {
      await runtime.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('quarantines corporate bot P2P notifications (飞连 VPN / Database Alarm / 任务创建提醒 / @Oncall助手), syncs cold oc_ chats on demand, and attaches sourceRefs + recommendedActions to Chief stream', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'smc-bot-quarantine-chief-refs-'));
    const fixedNow = 1_796_210_000_000;

    const mockCmd: CommandRunner = {
      run: async (bin, args) => {
        if (
          bin === 'lark-cli' &&
          args[0] === 'api' &&
          args[1] === 'GET' &&
          args[2]?.includes('oc_59cb3ca05295ad28820479f40fd8136c')
        ) {
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                name: 'SOC 安全缺陷跟进群',
                chat_mode: 'group',
                user_count: 8,
              },
            }),
            stderr: '',
          };
        }
        if (
          bin === 'lark-cli' &&
          args.includes('+chat-messages-list') &&
          args.includes('oc_59cb3ca05295ad28820479f40fd8136c')
        ) {
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                messages: [
                  {
                    message_id: 'om_ondemand_soc_01',
                    sender: { id: 'ou_sec_eng', name: '安全同学', sender_type: 'user' },
                    content: '【SOC】鉴权逻辑漏洞复测仍未通过，请尽快排查修复',
                    create_time: String(fixedNow - 3_600_000),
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

    const runtime = createSpyRuntime({
      stateDir: tmp,
      dbPath: ':memory:',
      acquireLock: false,
      commandRunner: mockCmd,
      now: () => fixedNow,
    });

    const callJson = async (
      method: string,
      pathWithQuery: string,
      body?: Record<string, unknown>,
    ) => {
      const r = await callRuntimeV1Raw(runtime, method, pathWithQuery, {
        body,
        now: () => fixedNow,
      });
      const text = r.body.toString('utf8');
      const idx = text.indexOf('{');
      return {
        status: r.status,
        json: idx >= 0 ? (JSON.parse(text.slice(idx)) as Record<string, unknown>) : {},
      };
    };

    try {
      // 1. Corporate P2P Bot notifications (`飞连`, `Database Alarm`, `Harness E2E 任务创建提醒`)
      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_bot_feilian_1',
          chat_id: 'oc_p2p_feilian',
          chat_type: 'p2p',
          sender_id: 'cli_feilian_bot',
          sender_name: '飞连',
          sender_type: 'user', // Even if Feishu marks app bot as user in p2p!
          text: '飞连 VPN 通知：OPPO Find N5 已连接企业网络',
          create_time: fixedNow - 10 * 60_000,
          is_at_me: false,
        },
        { chat_id: 'oc_p2p_feilian', name: '飞连', chat_type: 'p2p', member_count: 2 },
        { triggerCognition: false },
      );

      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_bot_db_alarm_1',
          chat_id: 'oc_grp_db_alarm',
          chat_type: 'group',
          sender_id: 'cli_db_alarm',
          sender_name: 'Database Alarm',
          sender_type: 'bot',
          text: '[卡片] CN 区域 Database Alarm 例行巡检通知',
          create_time: fixedNow - 8 * 60_000,
          is_at_me: false,
        },
        { chat_id: 'oc_grp_db_alarm', name: 'CN 区域 Database Alarm', chat_type: 'group', member_count: 50 },
        { triggerCognition: false },
      );

      // Group message mentioning `@Oncall助手` (NOT `@我`!)
      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_grp_other_at_1',
          chat_id: 'oc_xiliu_grp',
          chat_type: 'group',
          sender_id: 'ou_pm_a',
          sender_name: '产品甲',
          sender_type: 'user',
          text: '扫码清除活动数据报错，已 @Oncall助手 跟进',
          create_time: fixedNow - 6 * 60_000,
          is_at_me: false,
        },
        { chat_id: 'oc_xiliu_grp', name: '息流平台用户上帝群', chat_type: 'group', member_count: 120 },
        { triggerCognition: false },
      );

      assert.equal(
        runtime.twinV1.clues.listActiveClues().length,
        0,
        '飞连 VPN, Database Alarm, and @Oncall助手 must create ZERO clues',
      );

      // Real human colleague DM reporting an error -> MUST create a Clue & appear in `recentFeishuSessions`!
      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_real_peer_bug_1',
          chat_id: 'oc_dm_real_dev',
          chat_type: 'p2p',
          sender_id: 'ou_real_dev',
          sender_name: '林工',
          sender_type: 'user',
          text: 'Devbox 同步执行报错 403 权限被拒，你有空帮忙看一眼吗？',
          create_time: fixedNow - 4 * 60_000,
          is_at_me: false,
        },
        { chat_id: 'oc_dm_real_dev', name: '林工', chat_type: 'p2p', member_count: 2 },
        { triggerCognition: false },
      );

      const boot1 = await callJson('GET', '/api/v1/bootstrap');
      const recent1 = boot1.json.recentFeishuSessions as Array<{ sessionKey: string; title: string }>;
      const more1 = boot1.json.moreFeishuSessions as Array<{
        sessionKey: string;
        title: string;
        badgeLabel?: string;
      }>;

      assert.deepEqual(
        recent1.map((s) => s.sessionKey),
        ['lark:oc_dm_real_dev'],
        'Only genuine human personal sessions belong in recentFeishuSessions',
      );
      const feilianMore = more1.find((s) => s.sessionKey === 'lark:oc_p2p_feilian');
      assert.ok(feilianMore, '飞连 VPN bot P2P must be quarantined into moreFeishuSessions');
      assert.equal(feilianMore?.badgeLabel, '通知');

      // 2. Cold on-demand `GET /api/v1/sessions/lark:oc_59cb3ca05295ad28820479f40fd8136c` syncs via lark-cli on the fly!
      const coldSocRes = await callJson(
        'GET',
        `/api/v1/sessions/${encodeURIComponent('lark:oc_59cb3ca05295ad28820479f40fd8136c')}`,
      );
      assert.equal(coldSocRes.status, 200);
      const coldView = coldSocRes.json.view as {
        session: { title: string };
        timelineMessages: Array<{ text: string }>;
      };
      assert.equal(coldView.session.title, 'SOC 安全缺陷跟进群');
      assert.ok(coldView.timelineMessages.some((m) => m.text.includes('鉴权逻辑漏洞')));

      // 3. Chief `POST /api/v1/chief/send` ("现在什么情况") returns message-anchored `citations` + single-session `threadCards` and ZERO `recommendedActions` soup!
      const chiefRes = await callJson('POST', '/api/v1/chief/send', {
        text: '现在什么情况',
      });
      assert.equal(chiefRes.status, 200);
      const twinMsg = chiefRes.json.twinMsg as {
        content: string;
        citations?: Array<{ sessionKey: string; msgId: string; quoteSnapshot: string }>;
        threadCards?: Array<{
          sessionKey: string;
          triggerMsgId: string;
          state: string;
          canInvestigateCode?: boolean;
          draftText?: string;
        }>;
        sourceRefs?: Array<{ sessionKey: string; title: string }>;
        recommendedActions?: Array<{ kind: string; sessionKey: string; label: string }>;
      };
      assert.ok(
        twinMsg.content.includes('(session://lark:oc_dm_real_dev?msgId=om_real_peer_bug_1)'),
        'Chief situational reply must include exact message-anchored session://...?msgId= links',
      );
      assert.ok(
        !twinMsg.content.includes('飞连'),
        'Chief situational reply must never promote 飞连 VPN bot notices',
      );
      assert.equal(
        twinMsg.recommendedActions,
        undefined,
        'Deprecated mixed recommendedActions / peek_source soup must be completely gone',
      );
      assert.ok(
        (twinMsg.citations ?? []).some(
          (c) =>
            c.sessionKey === 'lark:oc_dm_real_dev' &&
            c.msgId === 'om_real_peer_bug_1' &&
            c.quoteSnapshot.includes('Devbox 同步执行报错 403'),
        ),
        'twinMsg must expose exact message-anchored citations with persisted quoteSnapshot',
      );
      const devCard = (twinMsg.threadCards ?? []).find(
        (c) => c.sessionKey === 'lark:oc_dm_real_dev',
      );
      assert.ok(devCard, 'Must emit single-session ChiefThreadCardV1 for open human clue');
      assert.equal(devCard?.triggerMsgId, 'om_real_peer_bug_1');
      assert.equal(devCard?.state, 'draft_ready');
      assert.equal(
        devCard?.canInvestigateCode,
        true,
        'Must enable Dev Partner code investigation on concrete error/bug card',
      );
    } finally {
      await runtime.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Module D Adversarial E2E: blocks phantom 分身代发 without receipt + retries cleanly, resolves group member roster without merging same-title groups, and auto-reconciles 👌 reactions + external DM follow-ups via Live Epistemic Probes', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'smc-module-d-adversarial-e2e-'));
    const fixedNow = 1_796_250_000_000;
    let allowOutboundSend = false;

    const mockCmd: CommandRunner = {
      run: async (bin, args) => {
        if (bin === 'lark-cli' && args.includes('+chat-members-list')) {
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                users: [
                  { member_id: 'ou_alice_real', name: '周敏' },
                  { member_id: 'ou_bob_peer', name: '韩磊' },
                ],
              },
            }),
            stderr: '',
          };
        }
        if (bin === 'lark-cli' && (args.includes('+messages-reply') || args.includes('+messages-send'))) {
          if (!allowOutboundSend) {
            return { code: 1, stdout: '', stderr: 'feishu network timeout / missing chat mapping' };
          }
          return {
            code: 0,
            stdout: JSON.stringify({ data: { message_id: 'om_verified_receipt_777' } }),
            stderr: '',
          };
        }
        if (bin === 'lark-cli' && args.includes('+messages-mget')) {
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                messages: [
                  {
                    message_id: 'om_emoji_ack_target',
                    content: '@我 请确认收到灰度通知',
                    create_time: String(fixedNow - 120_000),
                    reactions: {
                      counts: { OK: 1 },
                      details: [
                        {
                          reaction_type: 'OK',
                          operator_id: 'ou_self_me',
                          operator_type: 'user',
                        },
                      ],
                    },
                  },
                  {
                    message_id: 'om_dm_shift_target',
                    content: '@我 这个配置项怎么配？',
                    create_time: String(fixedNow - 90_000),
                  },
                ],
              },
            }),
            stderr: '',
          };
        }
        if (bin === 'lark-cli' && args.includes('+messages-read-status')) {
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                items: [
                  { message_id: 'om_emoji_ack_target', read: true },
                  { message_id: 'om_dm_shift_target', read: true },
                ],
              },
            }),
            stderr: '',
          };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    };

    const runtime = createSpyRuntime({
      stateDir: tmp,
      dbPath: ':memory:',
      acquireLock: false,
      commandRunner: mockCmd,
      now: () => fixedNow,
    });
    runtime.feishuMirror.setSelfUserId('ou_self_me', '马俊杰');

    const callJson = async (
      method: string,
      pathWithQuery: string,
      body?: Record<string, unknown>,
    ) => {
      const r = await callRuntimeV1Raw(runtime, method, pathWithQuery, {
        body,
        now: () => fixedNow,
      });
      const text = r.body.toString('utf8');
      const idx = text.indexOf('{');
      return {
        status: r.status,
        json: idx >= 0 ? (JSON.parse(text.slice(idx)) as Record<string, unknown>) : {},
      };
    };

    try {
      // 1. Two distinct `oc_` groups with the EXACT SAME title ("测试群") MUST NEVER merge!
      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_grp_alpha_1',
          chat_id: 'oc_same_name_alpha',
          chat_type: 'group',
          sender_id: 'ou_alice_real',
          sender_type: 'user',
          text: '@我 Alpha 集群联调开始了',
          create_time: fixedNow - 200_000,
          is_at_me: true,
        },
        { chat_id: 'oc_same_name_alpha', name: '测试群', chat_type: 'group', member_count: 10 },
        { triggerCognition: false },
      );
      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_grp_beta_1',
          chat_id: 'oc_same_name_beta',
          chat_type: 'group',
          sender_id: 'ou_bob_peer',
          sender_type: 'user',
          text: '@我 Beta 集群压测开始了',
          create_time: fixedNow - 180_000,
          is_at_me: true,
        },
        { chat_id: 'oc_same_name_beta', name: '测试群', chat_type: 'group', member_count: 10 },
        { triggerCognition: false },
      );

      const bootSameName = await callJson('GET', '/api/v1/bootstrap');
      const recentSameName = bootSameName.json.recentFeishuSessions as Array<{ sessionKey: string; title: string }>;
      assert.ok(recentSameName.some((s) => s.sessionKey === 'lark:oc_same_name_alpha'));
      assert.ok(recentSameName.some((s) => s.sessionKey === 'lark:oc_same_name_beta'));

      // Opening `lark:oc_same_name_alpha` hydrates `+chat-members-list` and resolves `ou_alice_real` -> `周敏` (zero `'群成员'`)!
      const alphaViewRes = await callJson(
        'GET',
        `/api/v1/sessions/${encodeURIComponent('lark:oc_same_name_alpha')}`,
      );
      const alphaView = alphaViewRes.json.view as {
        timelineMessages: Array<{ senderId?: string; senderName: string }>;
      };
      const aliceBubble = alphaView.timelineMessages.find((m) => m.senderId === 'ou_alice_real');
      assert.equal(aliceBubble?.senderName, '周敏', 'Group member roster must resolve ou_alice_real to 周敏');

      // 2. Phantom `分身代发` Rejection + `/api/v1/outbound/retry` Verified Receipt!
      const alphaClue = runtime.twinV1.clues.listCluesForSession('lark:oc_same_name_alpha')[0]!;
      allowOutboundSend = false; // Simulate Feishu send failure!
      const failedAct = await callJson('POST', '/api/v1/clues/act', {
        clueId: alphaClue.id,
        action: 'send_draft',
        editedDraftText: '收到，我马上看 Alpha 集群',
      });
      const outId = String(failedAct.json.outboundId ?? '');
      await new Promise((r) => setTimeout(r, 30));

      const afterFailRecord = runtime.twinV1.autonomy.getOutbound(outId);
      assert.equal(afterFailRecord?.status, 'send_failed', 'Failed send MUST NOT be marked sent');
      assert.equal(afterFailRecord?.feishuMsgId, undefined);
      assert.equal(
        runtime.twinV1.clues.getClue(alphaClue.id)?.status,
        'needs_you',
        'Failed outbound must reopen Clue to needs_you so user never loses it',
      );

      // Now restore network and hit `POST /api/v1/outbound/retry`!
      allowOutboundSend = true;
      const retryRes = await callJson('POST', '/api/v1/outbound/retry', { outboundId: outId });
      assert.equal(retryRes.status, 200);
      assert.equal(retryRes.json.ok, true);
      assert.equal(retryRes.json.feishuMsgId, 'om_verified_receipt_777');
      assert.equal(runtime.twinV1.autonomy.getOutbound(outId)?.status, 'sent');
      assert.equal(runtime.twinV1.clues.getClue(alphaClue.id)?.status, 'handled');

      // 3. Live Epistemic Probes (`/api/v1/epistemic/verify` & `/api/v1/epistemic/restore`)!
      // Clue 1: User tapped 👌 (`OK`) on Feishu mobile (`om_emoji_ack_target`)
      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_emoji_ack_target',
          chat_id: 'oc_epistemic_grp_1',
          chat_type: 'group',
          sender_id: 'ou_colleague_x',
          sender_name: '郑工',
          sender_type: 'user',
          text: '@我 请确认收到灰度通知',
          create_time: fixedNow - 120_000,
          is_at_me: true,
        },
        { chat_id: 'oc_epistemic_grp_1', name: '灰度通知群', chat_type: 'group', member_count: 15 },
        { triggerCognition: false },
      );

      // Clue 2: User read group message (`om_dm_shift_target`) AND messaged `钱工` in 1:1 DM within window -> Weak Fold!
      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_dm_shift_target',
          chat_id: 'oc_epistemic_grp_2',
          chat_type: 'group',
          sender_id: 'ou_qian',
          sender_name: '钱工',
          sender_type: 'user',
          text: '@我 这个配置项怎么配？',
          create_time: fixedNow - 90_000,
          is_at_me: true,
        },
        { chat_id: 'oc_epistemic_grp_2', name: '配置答疑群', chat_type: 'group', member_count: 20 },
        { triggerCognition: false },
      );
      await runtime.feishuMirror.ingestMessage(
        {
          message_id: 'om_self_dm_to_qian',
          chat_id: 'oc_p2p_qian',
          chat_type: 'p2p',
          sender_id: 'ou_self_me',
          sender_name: '我',
          sender_type: 'user',
          text: '刚群里你问的配置我私发你模板',
          create_time: fixedNow - 30_000,
          is_at_me: false,
        },
        { chat_id: 'oc_p2p_qian', name: '钱工', chat_type: 'p2p', member_count: 2 },
        { triggerCognition: false, forceIsSelf: true },
      );

      const emojiClue = runtime.twinV1.clues.listCluesForSession('lark:oc_epistemic_grp_1')[0]!;
      const dmShiftClue = runtime.twinV1.clues.listCluesForSession('lark:oc_epistemic_grp_2')[0]!;
      assert.equal(emojiClue.status, 'needs_you');
      assert.equal(dmShiftClue.status, 'needs_you');

      const verifyRes = await callJson('POST', '/api/v1/epistemic/verify', {});
      assert.equal(verifyRes.status, 200);
      const autoSettledIds = verifyRes.json.autoSettledClueIds as string[];
      const foldedList = verifyRes.json.foldedExternalClues as Array<{ clueId: string }>;

      assert.ok(
        autoSettledIds.includes(emojiClue.id),
        'Tapping 👌 on Feishu mobile must auto-settle the ack obligation in 0 tokens',
      );
      assert.equal(runtime.twinV1.clues.getClue(emojiClue.id)?.status, 'handled');
      assert.equal(verifyRes.json.tokensUsed, 0, 'L0 epistemic verification must consume 0 LLM tokens');

      assert.ok(
        foldedList.some((f) => f.clueId === dmShiftClue.id),
        'Reading group @me + following up in 1:1 DM must fold Clue into foldedExternalClues',
      );

      // Verify `/api/v1/bootstrap` excludes folded clue from interrupting `activeClues` while exposing `foldedExternalClues`
      const bootAfterVerify = await callJson('GET', '/api/v1/bootstrap');
      const activeAfterVerify = bootAfterVerify.json.activeClues as Array<{ id: string }>;
      assert.ok(!activeAfterVerify.some((c) => c.id === dmShiftClue.id));

      // Clicking `[恢复待办]` (`POST /api/v1/epistemic/restore`) restores `dmShiftClue` back to `activeClues`!
      const restoreRes = await callJson('POST', '/api/v1/epistemic/restore', {
        clueId: dmShiftClue.id,
      });
      assert.equal(restoreRes.status, 200);
      const activeAfterRestore = restoreRes.json.activeClues as Array<{ id: string }>;
      assert.ok(
        activeAfterRestore.some((c) => c.id === dmShiftClue.id),
        'restoreFoldedClue must immediately restore the clue back to activeClues',
      );
    } finally {
      await runtime.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
