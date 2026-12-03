import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { SpyDb } from '../src/db.js';
import type { LarkChatOpsSensor } from '../src/sensors/lark-chat-ops.js';
import { TwinV1Service } from '../src/twin-v1/chief-service.js';
import {
  loadFullSessionTranscript,
  segmentAndFormatSessionTranscript,
  type ChiefControlPlaneDeps,
} from '../src/twin-v1/chief-tools.js';
import { buildFeishuImageUrl } from '../src/twin-v1/clues-engine.js';
import {
  parseFeishuCardFromText,
  projectMessageForLlm,
} from '../src/twin-v1/feishu-card-parser.js';
import { handleTwinV1HttpRequest } from '../src/twin-v1/http-handler.js';
import type { TrackedSessionV1 } from '../src/twin-v1/types.js';

async function invokeHttp(
  opts: {
    twinV1: TwinV1Service;
    spyDb?: SpyDb;
    larkChatOps?: unknown;
    headers?: Record<string, string>;
  },
  method: string,
  pathWithQuery: string,
  body?: Record<string, unknown>,
): Promise<{
  status: number;
  headers: Record<string, string | number | string[] | undefined>;
  rawBuffer: Buffer;
  json: Record<string, unknown>;
}> {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  req.method = method;
  req.url = pathWithQuery;
  req.headers = {
    'content-type': 'application/json',
    ...(opts.headers ?? {}),
  };

  const res = new ServerResponse(req);
  const chunks: Buffer[] = [];
  const capturedHeaders: Record<string, string | number | string[] | undefined> = {};
  const origWriteHead = res.writeHead.bind(res);
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);

  res.writeHead = ((statusCode: number, statusMessageOrHeaders?: unknown, maybeHeaders?: unknown) => {
    const hdrs =
      typeof statusMessageOrHeaders === 'object' && statusMessageOrHeaders !== null
        ? (statusMessageOrHeaders as Record<string, string>)
        : typeof maybeHeaders === 'object' && maybeHeaders !== null
          ? (maybeHeaders as Record<string, string>)
          : undefined;
    if (hdrs) {
      for (const [k, v] of Object.entries(hdrs)) {
        capturedHeaders[k.toLowerCase()] = v;
      }
    }
    return origWriteHead(statusCode, statusMessageOrHeaders as never, maybeHeaders as never);
  }) as typeof res.writeHead;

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
    twinV1: opts.twinV1,
    spyDb: opts.spyDb,
    larkChatOps: opts.larkChatOps as LarkChatOpsSensor | undefined,
  });

  if (body) {
    req.push(Buffer.from(JSON.stringify(body), 'utf8'));
  }
  req.push(null);

  await handlerPromise;
  await finished;
  socket.destroy();

  for (const [k, v] of Object.entries(res.getHeaders())) {
    capturedHeaders[k.toLowerCase()] = v as string | number | string[] | undefined;
  }

  const rawBuffer = Buffer.concat(chunks);
  const rawText = rawBuffer.toString('utf8');
  let json: Record<string, unknown> = {};
  const jsonStart = rawText.indexOf('{');
  if (jsonStart >= 0 && String(capturedHeaders['content-type'] ?? '').includes('application/json')) {
    json = JSON.parse(rawText.slice(jsonStart)) as Record<string, unknown>;
  }

  return {
    status: res.statusCode,
    headers: capturedHeaders,
    rawBuffer,
    json,
  };
}

describe('v4 Fixes: Feishu Card AST, Immutable Image Cache, Badge Semantics, Tier Override & Episode Freshness', () => {
  it('parses real Lark Protobuf / Card V2 JSON (小邮局取件提醒 & markdown_v1 fallback) and folds passive cards', async () => {
    const postOfficeRaw =
      '[卡片] 小邮局取件提醒 {"body":{"elements":[{"tag":"div","id":"1","property":{"fields":[' +
      '{"isShort":false,"text":{"tag":"markdown","id":"3","property":{"elements":[{"tag":"plain_text","id":"2","property":{"content":"Hi 马俊杰","textAlign":"left"}}],"lines":0,"originTag":"lark_md","textAlign":"left"}}},' +
      '{"isShort":false,"text":{"tag":"markdown","id":"6","property":{"elements":[{"tag":"plain_text","id":"4","property":{"content":"你的包裹已到达【上海新江湾广场T1小邮局】，请及时前往小邮局飞书扫码取件。","textAlign":"left"}},{"tag":"br","id":"5","property":{}}],"lines":0,"originTag":"lark_md","textAlign":"left"}}},' +
      '{"isShort":false,"text":{"tag":"markdown","id":"9","property":{"elements":[{"tag":"plain_text","id":"8","property":{"content":"包裹位置：P35-2-3842","textAlign":"left"}}],"lines":0,"originTag":"lark_md","textAlign":"left"}}},' +
      '{"isShort":false,"text":{"tag":"markdown","id":"11","property":{"elements":[{"tag":"plain_text","id":"10","property":{"content":"快递公司：顺丰快递","textAlign":"left"}}],"lines":0,"originTag":"lark_md","textAlign":"left"}}},' +
      '{"isShort":false,"text":{"tag":"markdown","id":"13","property":{"elements":[{"tag":"plain_text","id":"12","property":{"content":"快递单号：SF0200162153842","textAlign":"left"}}],"lines":0,"originTag":"lark_md","textAlign":"left"}}}' +
      ']}},{"tag":"hr","id":"14","property":{}},{"tag":"action","id":"18","property":{"actions":[{"tag":"button","id":"19","property":{"actionType":"link","text":{"tag":"plain_text","id":"20","property":{"content":"查看详情"}},"type":"primary","actions":[{"type":"open_url","action":{"androidURL":"https://m.feishu.cn/pkg","pcURL":"https://desktop.feishu.cn/pkg/3842"}}]}}]}}]}}';

    const parsed = parseFeishuCardFromText(postOfficeRaw);
    assert.ok(parsed, 'Expected post office card to parse into AST');
    assert.equal(parsed.title, '小邮局取件提醒');
    assert.equal(parsed.isPassiveNotification, true);

    const kvGrid = parsed.blocks.find((b) => b.kind === 'kv_grid');
    assert.ok(kvGrid && kvGrid.kind === 'kv_grid', 'Expected structured kv_grid block');
    assert.deepEqual(
      kvGrid.items.map((i) => [i.key, i.value]),
      [
        ['包裹位置', 'P35-2-3842'],
        ['快递公司', '顺丰快递'],
        ['快递单号', 'SF0200162153842'],
      ],
    );

    // Desktop-first pcURL preference over androidURL
    assert.equal(parsed.actions.length, 1);
    assert.equal(parsed.actions[0]?.label, '查看详情');
    assert.equal(parsed.actions[0]?.url, 'https://desktop.feishu.cn/pkg/3842');

    const compact = projectMessageForLlm(postOfficeRaw);
    assert.ok(compact.length < postOfficeRaw.length / 3);
    assert.ok(compact.includes('P35-2-3842'));
    assert.ok(!compact.includes('"originTag"'));

    // Also verify `markdown_v1` fallback + bold + link extraction
    const mdV1Raw =
      '[卡片] 变更评审通知 {"body":{"elements":[{"tag":"markdown_v1","fallback":{"tag":"markdown","property":{"elements":[' +
      '{"tag":"plain_text","property":{"content":"请核验 ","textStyle":{"attributes":[]}}},' +
      '{"tag":"plain_text","property":{"content":"MR !902","textStyle":{"attributes":["bold"]}}},' +
      '{"tag":"plain_text","property":{"content":" 详情："}},' +
      '{"tag":"link","property":{"content":"点击打开","url":{"url":"https://code.byted.org/mr/902"}}}' +
      ']}}}]}}';
    const mdCard = parseFeishuCardFromText(mdV1Raw);
    assert.ok(mdCard);
    assert.equal(mdCard.isPassiveNotification, false);
    assert.ok(mdCard.llmCompactText.includes('**MR !902**'));
    assert.ok(mdCard.llmCompactText.includes('[点击打开](https://code.byted.org/mr/902)'));

    // Verify passive placeholder card (`你收到了一张新卡片`) does NOT create an open `needs_you` clue
    const stateDir = mkdtempSync(join(tmpdir(), 'spy-v4-card-'));
    const twin = new TwinV1Service({ stateDir });
    try {
      const placeholderRaw =
        '[卡片] 你收到了一张新卡片 {"body":{"elements":[{"tag":"markdown","property":{"elements":[{"tag":"plain_text","property":{"content":"当前版本暂不支持查看此消息，请升级至最新版本客户端"}}]}}]},"header":{"property":{"title":{"property":{"content":"你收到了一张新卡片"}}}}}';
      await twin.ingestInboundFeishu({
        sessionKey: 'lark:chenqiyue_001',
        chatId: 'chenqiyue_001',
        sessionTitle: '陈祺悦',
        chatType: 'p2p',
        memberCount: 2,
        isExternal: false,
        senderName: '陈祺悦',
        senderId: 'ou_cqy',
        text: placeholderRaw,
        msgId: 'om_passive_card_1',
        occurredAt: Date.now(),
        isSelf: false,
        isAtMe: false,
      });
      const openForCqy = twin.clues
        .listActiveClues()
        .filter((c) => c.sessionKey === 'lark:chenqiyue_001' && c.status === 'needs_you');
      assert.equal(openForCqy.length, 0, 'Passive placeholder card must not become needs_you');
    } finally {
      twin.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('serves canonical query-free image URLs with immutable Cache-Control + ETag 304 Not Modified', async () => {
    assert.equal(
      buildFeishuImageUrl('img_v3_02abc987654', 'om_msg_a'),
      '/api/v1/feishu/image/img_v3_02abc987654',
    );
    assert.equal(
      buildFeishuImageUrl('img_v3_02abc987654', 'om_msg_b'),
      buildFeishuImageUrl('img_v3_02abc987654'),
    );

    const stateDir = mkdtempSync(join(tmpdir(), 'spy-v4-img-'));
    const twin = new TwinV1Service({ stateDir });
    let downloadCalls = 0;
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const fakeLarkOps = {
      downloadImageAttachment: async () => {
        downloadCalls += 1;
        return { bytes: pngBytes, mime: 'image/png' };
      },
    };

    try {
      const first = await invokeHttp(
        { twinV1: twin, larkChatOps: fakeLarkOps },
        'GET',
        '/api/v1/feishu/image/img_v3_02abc987654',
      );
      assert.equal(first.status, 200);
      assert.equal(
        first.headers['cache-control'],
        'public, max-age=31536000, immutable',
      );
      const etag = String(first.headers['etag'] ?? '');
      assert.ok(etag.startsWith('"img-'), 'Expected strong ETag header');
      assert.equal(first.rawBuffer.length, pngBytes.length);
      assert.equal(downloadCalls, 1);

      // Conditional revalidate with If-None-Match -> 304 Not Modified without calling larkChatOps!
      const second = await invokeHttp(
        {
          twinV1: twin,
          larkChatOps: fakeLarkOps,
          headers: { 'if-none-match': etag },
        },
        'GET',
        '/api/v1/feishu/image/img_v3_02abc987654',
      );
      assert.equal(second.status, 304);
      assert.equal(second.rawBuffer.length, 0);
      assert.equal(downloadCalls, 1, '304 path must short-circuit before resolveImageResource');
    } finally {
      twin.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('never leaks accumulated spy.db unread_count (e.g. 62) into sidebar badgeLabel and clears unviewed dot on open', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'spy-v4-badge-'));
    const spyDb = new SpyDb(':memory:');
    const twin = new TwinV1Service({ stateDir, spyDb });

    try {
      const now = Date.now();
      const sessionKey = 'lark:7119013942420193308';
      spyDb.upsertSession(
        {
          session_key: sessionKey,
          subkind: 'p2p',
          title: '柯富鑫',
          unread_count: 62,
          last_message_preview: '应该还是linux user权限的问题',
          last_activity_at: now - 10_000,
          metadata: { member_count: 2 },
        },
        now - 10_000,
      );
      spyDb.upsertSessionMessage({
        session_key: sessionKey,
        ext_id: 'om_kfx_peer_1',
        role: 'peer',
        sender_id: 'ou_kfx',
        sender_name: '柯富鑫',
        reply_to_ext_id: null,
        content: '应该还是linux user权限的问题',
        created_at: now - 10_000,
      });

      const boot1 = await invokeHttp(
        { twinV1: twin, spyDb },
        'GET',
        '/api/v1/bootstrap',
      );
      assert.equal(boot1.status, 200);
      const recent1 = boot1.json.recentFeishuSessions as TrackedSessionV1[];
      const kfx1 = recent1.find((s) => s.sessionKey === sessionKey);
      assert.ok(kfx1, 'Expected 柯富鑫 in recentFeishuSessions');
      assert.equal(kfx1.badgeLabel, undefined, 'Must NEVER show bogus 62 unread badge');
      assert.equal(kfx1.hasUnviewedActivity, true, 'Unviewed peer message shows subtle dot');

      // Opening the session marks it viewed and clears hasUnviewedActivity
      const viewRes = await invokeHttp(
        { twinV1: twin, spyDb },
        'GET',
        `/api/v1/sessions/${encodeURIComponent(sessionKey)}`,
      );
      assert.equal(viewRes.status, 200);

      const boot2 = await invokeHttp(
        { twinV1: twin, spyDb },
        'GET',
        '/api/v1/bootstrap',
      );
      const recent2 = boot2.json.recentFeishuSessions as TrackedSessionV1[];
      const kfx2 = recent2.find((s) => s.sessionKey === sessionKey);
      assert.ok(kfx2);
      assert.equal(kfx2.badgeLabel, undefined);
      assert.equal(Boolean(kfx2.hasUnviewedActivity), false, 'Opening session must clear unviewed dot');
    } finally {
      twin.close();
      spyDb.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('atomically terminates active mission + recalls countdown when switching 托管 auto -> 拟稿 default (zero bounce-back)', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'spy-v4-tier-'));
    const spyDb = new SpyDb(':memory:');
    const twin = new TwinV1Service({ stateDir, spyDb });

    try {
      const sessionKey = 'lark:7135069600095010820';
      const now = Date.now();
      spyDb.upsertSession(
        {
          session_key: sessionKey,
          subkind: 'p2p',
          title: '王绮璇',
          unread_count: 1,
          last_message_preview: '全栈工作流的ERD没了',
          last_activity_at: now - 5_000,
          metadata: { member_count: 2 },
        },
        now - 5_000,
      );

      // Simulate active auto delegation + conflicting P2P person rule + countdown outbound
      twin.autonomy.upsertMission({
        sessionKey,
        sessionTitle: '王绮璇',
        chatType: 'p2p',
        goal: '跟进王绮璇反馈问题',
        tier: 'auto',
      });
      twin.autonomy.addLearnedRule({
        scopeKind: 'person',
        scopeTarget: '王绮璇',
        scopeLabel: '王绮璇',
        tier: 'auto',
        humanSummary: '王绮璇 → auto',
        learnedVia: 'chat',
      });
      const outbound = twin.autonomy.scheduleOutbound({
        sessionKey,
        rawDraftText: '我先确认下 ERD 生成步骤。',
        delaySeconds: 60,
      });
      assert.equal(outbound.status, 'countdown');

      const beforeSwitch = await invokeHttp(
        { twinV1: twin, spyDb },
        'GET',
        '/api/v1/bootstrap',
      );
      const beforeAll = [
        ...(beforeSwitch.json.pinnedSessions as TrackedSessionV1[]),
        ...(beforeSwitch.json.recentFeishuSessions as TrackedSessionV1[]),
      ];
      const wqxBefore = beforeAll.find((s) => s.sessionKey === sessionKey);
      assert.equal(wqxBefore?.effectiveTier, 'auto');

      // Switch tier from `auto` -> `default` (`拟稿`)
      const switchRes = await invokeHttp(
        { twinV1: twin, spyDb },
        'POST',
        `/api/v1/sessions/${encodeURIComponent(sessionKey)}/tier`,
        { tier: 'default', title: '王绮璇' },
      );
      assert.equal(switchRes.status, 200);
      assert.equal(switchRes.json.effectiveTier, 'default');

      const afterSwitchAll = [
        ...(switchRes.json.pinnedSessions as TrackedSessionV1[]),
        ...(switchRes.json.recentFeishuSessions as TrackedSessionV1[]),
      ];
      const wqxImmediate = afterSwitchAll.find((s) => s.sessionKey === sessionKey);
      assert.equal(
        wqxImmediate?.effectiveTier,
        'default',
        'POST /tier response must immediately reflect default without bouncing back to auto',
      );
      assert.equal(twin.autonomy.getMission(sessionKey)?.leaseState, 'completed');
      assert.equal(
        twin.autonomy.listOutboundForSession(sessionKey)[0]?.status,
        'recalled',
      );

      // Subsequent bootstrap refresh + situational Chief query MUST stay `default`!
      const turn = await twin.sendToChief('现在什么情况？', {
        via: 'desktop',
        useLlm: false,
        nowMs: now + 1_000,
      });
      assert.equal(
        turn.twinMsg.toolSteps?.some((s) => s.toolName === 'delegate_session_mission') ?? false,
        false,
        'Situational query must never resurrect delegation mission',
      );

      const afterBoot = await invokeHttp(
        { twinV1: twin, spyDb },
        'GET',
        '/api/v1/bootstrap',
      );
      const afterBootAll = [
        ...(afterBoot.json.pinnedSessions as TrackedSessionV1[]),
        ...(afterBoot.json.recentFeishuSessions as TrackedSessionV1[]),
      ];
      const wqxAfterBoot = afterBootAll.find((s) => s.sessionKey === sessionKey);
      assert.equal(wqxAfterBoot?.effectiveTier, 'default');
    } finally {
      twin.close();
      spyDb.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('merges oc_ + numeric sibling transcripts, strips ghost_annotation, and detects 45min episode conclusions (柯富鑫)', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'spy-v4-kfx-'));
    const spyDb = new SpyDb(':memory:');
    const twin = new TwinV1Service({ stateDir, spyDb });

    try {
      const numKey = 'lark:7119013942420193308';
      const ocKey = 'lark:oc_kefuxin_shadow_pair';
      const baseTs = Date.parse('2026-12-02T16:26:00+08:00');
      const eveTs = Date.parse('2026-12-02T19:18:00+08:00');

      spyDb.upsertSession(
        {
          session_key: numKey,
          subkind: 'p2p',
          title: '柯富鑫',
          unread_count: 62,
          last_message_preview: '坏 -> 还',
          last_activity_at: eveTs + 31 * 60_000,
          metadata: { member_count: 2 },
        },
        eveTs + 31 * 60_000,
      );
      spyDb.upsertSession(
        {
          session_key: ocKey,
          subkind: 'p2p',
          title: '柯富鑫',
          unread_count: 0,
          last_message_preview: 'Buddy 运行环境离线',
          last_activity_at: baseTs + 8 * 60_000,
          metadata: { member_count: 2 },
        },
        baseTs + 8 * 60_000,
      );

      // Afternoon episode (`16:26 - 16:34`) including a legacy `ghost_annotation` row
      spyDb.upsertSessionMessage({
        session_key: ocKey,
        ext_id: 'om_kfx_1626',
        role: 'peer',
        sender_id: 'ou_kfx',
        sender_name: '柯富鑫',
        reply_to_ext_id: null,
        content: '从 E2E 报告点进 artifacts review 停止后显示 Buddy 运行环境离线',
        created_at: baseTs,
      });
      spyDb.upsertSessionMessage({
        session_key: numKey,
        ext_id: 'ann:ghost_1627',
        role: 'ghost_annotation',
        sender_id: 'ghost',
        sender_name: 'Ghost',
        reply_to_ext_id: null,
        content: '👻 本地未找到 Buddy 停止实现，暂不能判定停机原因。',
        created_at: baseTs + 60_000,
      });

      // Evening concluded episode (`19:18 - 19:49`, >45min later!)
      spyDb.upsertSessionMessage({
        session_key: numKey,
        ext_id: 'om_kfx_1918',
        role: 'peer',
        sender_id: 'ou_kfx',
        sender_name: '柯富鑫',
        reply_to_ext_id: null,
        content: '刚看了一下日志，应该还是linux user权限的问题',
        created_at: eveTs,
      });
      spyDb.upsertSessionMessage({
        session_key: numKey,
        ext_id: 'om_kfx_1932',
        role: 'peer',
        sender_id: 'ou_kfx',
        sender_name: '柯富鑫',
        reply_to_ext_id: null,
        content: '现在改成异步review了，给aiden他们提了',
        created_at: eveTs + 14 * 60_000,
      });
      spyDb.upsertSessionMessage({
        session_key: numKey,
        ext_id: 'om_kfx_1949',
        role: 'me',
        sender_id: 'ou_me',
        sender_name: '我',
        reply_to_ext_id: null,
        content: '坏 -> 还',
        created_at: eveTs + 31 * 60_000,
      });

      const deps: ChiefControlPlaneDeps = {
        spyDb,
        clues: twin.clues,
        autonomy: twin.autonomy,
        devPartner: twin.devPartner,
        resolveFeishuImage: async () => null,
      };

      // Reading from EITHER `ocKey` or `numKey` merges both and strips `ghost_annotation`!
      const transcript = loadFullSessionTranscript(deps, ocKey, 28);
      assert.equal(
        transcript.some((m) => m.text.includes('👻') || m.msgId.startsWith('ann:')),
        false,
        'Legacy ghost_annotation must never leak into transcript',
      );
      assert.equal(transcript.length, 4);
      assert.equal(transcript[transcript.length - 1]?.msgId, 'om_kfx_1949');

      const segmented = segmentAndFormatSessionTranscript(transcript, 0);
      assert.equal(segmented.episodeCount, 2);
      assert.equal(segmented.latestLastSpeakerRole, 'self');
      assert.equal(segmented.latestHasConclusion, true);
      assert.ok(segmented.formattedBlock.includes('历史话题段 #1'));
      assert.ok(segmented.formattedBlock.includes('已翻篇'));
      assert.ok(segmented.formattedBlock.includes('最新当前话题段 #2'));
      assert.ok(segmented.formattedBlock.includes('已达成原因与处理结论'));

      // Also verify live inbound conclusion gate settles an existing open clue in CluesEngineV1
      await twin.ingestInboundFeishu({
        sessionKey: numKey,
        chatId: '7119013942420193308',
        sessionTitle: '柯富鑫',
        chatType: 'p2p',
        memberCount: 2,
        isExternal: false,
        senderName: '柯富鑫',
        senderId: 'ou_kfx',
        text: '帮忙看下这个容器为啥离线了？',
        msgId: 'om_kfx_open_q',
        occurredAt: eveTs + 40 * 60_000,
        isSelf: false,
        isAtMe: false,
      });
      assert.equal(
        twin.clues
          .listActiveClues()
          .filter((c) => c.sessionKey === numKey && c.status === 'needs_you').length,
        1,
      );

      await twin.ingestInboundFeishu({
        sessionKey: numKey,
        chatId: '7119013942420193308',
        sessionTitle: '柯富鑫',
        chatType: 'p2p',
        memberCount: 2,
        isExternal: false,
        senderName: '柯富鑫',
        senderId: 'ou_kfx',
        text: '查清了，应该还是linux user权限的问题，已经改成异步review了',
        msgId: 'om_kfx_resolved_c',
        occurredAt: eveTs + 45 * 60_000,
        isSelf: false,
        isAtMe: false,
      });
      assert.equal(
        twin.clues
          .listActiveClues()
          .filter((c) => c.sessionKey === numKey && c.status === 'needs_you').length,
        0,
        'Inbound root-cause + fix conclusion must auto-settle prior open question',
      );

      // Ensure inspection query containing "未解决的问题" NEVER misfires delegation mission!
      const statusCheckTurn = await twin.sendToChief(
        '现在什么情况？顺便看下kefuxin那边还有没有未解决的问题',
        { via: 'desktop', useLlm: false },
      );
      assert.equal(
        statusCheckTurn.twinMsg.toolSteps?.some((s) => s.toolName === 'delegate_session_mission') ??
          false,
        false,
        '"未解决的问题" status check must NEVER trigger delegate_session_mission',
      );
      assert.equal(twin.autonomy.getMission(numKey), null);
    } finally {
      twin.close();
      spyDb.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
