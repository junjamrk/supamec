import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { EventBus } from '../src/bus.js';
import {
  evaluateInterruptionChannel,
  handleTwinV1HttpRequest,
  parseNaturalRuleTeaching,
  TwinV1Service,
  type InboundFeishuMessageV1,
} from '../src/twin-v1/index.js';

async function invokeV1Api(
  twinV1: TwinV1Service,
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
  const handlerPromise = handleTwinV1HttpRequest({ req, res, url, twinV1 });

  if (body) {
    req.push(Buffer.from(JSON.stringify(body), 'utf8'));
  }
  req.push(null);

  await handlerPromise;
  await finished;
  socket.destroy();

  const rawText = Buffer.concat(chunks).toString('utf8');
  // ServerResponse raw buffer may include HTTP headers if written to mock socket; extract JSON body
  const jsonStart = rawText.indexOf('{');
  const parsed = jsonStart >= 0 ? (JSON.parse(rawText.slice(jsonStart)) as Record<string, unknown>) : {};
  return { status: res.statusCode, json: parsed };
}

describe('M2 End-to-End Verification: Zero-Disk Progressive Group Read, Clues, 4-Tier Autonomy & Session Tracking', () => {
  it('1. Unpinned group chatter leaves ZERO bytes on disk; @me triggers 3-step progressive read, Clue slice, and Session Tracking View', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiu-m2-clues-'));
    const sentMessages: Array<{ sessionKey: string; text: string }> = [];
    const recalledIds: string[] = [];
    const pushedMobileCards: string[] = [];
    let userAtDesk = false;
    let inMeeting = false;

    // Mock Feishu progressive history provider (simulating earlier messages + doc link unpack)
    const remoteHistory: InboundFeishuMessageV1[] = [
      {
        msgId: 'om_hist_1',
        sessionKey: 'lark:oc_release_group',
        chatId: 'oc_release_group',
        sessionTitle: '发布对齐群',
        chatType: 'group',
        memberCount: 45,
        position: 101,
        senderId: 'ou_wangwu',
        senderName: '王五',
        isSelf: false,
        isAtMe: false,
        text: '上次 5% 灰度跑了两天很稳，详情见 https://bytedance.feishu.cn/docx/GrayPlan001',
        occurredAt: 1_764_590_000_000,
      },
      {
        msgId: 'om_hist_2',
        sessionKey: 'lark:oc_release_group',
        chatId: 'oc_release_group',
        sessionTitle: '发布对齐群',
        chatType: 'group',
        memberCount: 45,
        position: 102,
        senderId: 'ou_lisi',
        senderName: '李四',
        isSelf: false,
        isAtMe: false,
        text: '直接开 20% 的话 oncall 怕扛不住峰值',
        occurredAt: 1_764_590_060_000,
      },
    ];

    const bus = new EventBus();
    const twin = new TwinV1Service({
      stateDir: tmp,
      bus,
      historySource: {
        fetchNeighborMessages: async (_chatId, anchorPos) =>
          remoteHistory.filter((m) => Math.abs((m.position ?? 0) - anchorPos) <= 8),
        fetchBeforePosition: async (_chatId, beforePos) =>
          remoteHistory.filter((m) => (m.position ?? 0) < beforePos),
        unpackReferenceUrl: async (url) => ({
          url,
          title: 'v2 灰度方案文档',
          summary: '首轮建议 5%，观察 48 小时 P99 无退化后再扩 20%',
        }),
      },
      sendFeishuText: async (opts) => {
        sentMessages.push({ sessionKey: opts.sessionKey, text: opts.text });
        return { feishuMsgId: `om_sent_${sentMessages.length}` };
      },
      recallFeishuMessage: async (rec) => {
        recalledIds.push(rec.id);
      },
      pushMobileRemoteCard: async (clue) => {
        pushedMobileCards.push(clue.id);
        return `card_mobile_${clue.id}`;
      },
      getPresence: () => ({ isUserAtDesk: userAtDesk, inLiveMeeting: inMeeting }),
    });

    try {
      // A. Send 5 unmentioned chatter/bot messages in an unpinned 45-person group -> MUST write ZERO rows to SQLite!
      for (let i = 1; i <= 5; i++) {
        const res = await twin.ingestInboundFeishu({
          msgId: `om_noise_${i}`,
          sessionKey: 'lark:oc_release_group',
          chatId: 'oc_release_group',
          sessionTitle: '发布对齐群',
          chatType: 'group',
          memberCount: 45,
          position: 50 + i,
          senderId: i === 1 ? 'cli_bot' : `ou_passer_${i}`,
          senderName: i === 1 ? '流水线助手' : `同事${i}`,
          senderType: i === 1 ? 'bot' : 'user',
          isSelf: false,
          isAtMe: false,
          text: i === 1 ? '[卡片] 构建成功' : '中午去哪一层食堂吃饭？',
          occurredAt: 1_764_589_000_000 + i * 1000,
        });
        assert.equal(res.triggered, false);
        assert.equal(res.persistedEvidenceCount, 0);
      }
      assert.equal(
        twin.store.listEvidence({ channelKey: 'lark:oc_release_group' }).length,
        0,
        'Unpinned group non-clue traffic MUST leave zero rows in SQLite!',
      );

      // B. Colleague @mentions user referencing "按上面说的" while user is away (`workWhileAway = true`) ->
      //    Triggers Step 1 & Step 2 progressive fetch + URL unpack + pushes 1 Feishu mobile remote card!
      const hit = await twin.ingestInboundFeishu({
        msgId: 'om_trigger_gray',
        sessionKey: 'lark:oc_release_group',
        chatId: 'oc_release_group',
        sessionTitle: '发布对齐群',
        chatType: 'group',
        memberCount: 45,
        position: 103,
        senderId: 'ou_zhangsan',
        senderName: '张三',
        isSelf: false,
        isAtMe: true,
        text: '@我 按上面说的，今天灰度比例定 5% 还是 20%？等你拍板',
        occurredAt: 1_764_590_120_000,
      });

      assert.equal(hit.triggered, true);
      assert.ok(hit.clue);
      assert.equal(hit.clue!.status, 'needs_you');
      // Verify progressive fetch pulled `om_hist_1` & `om_hist_2` into the Clue slice!
      assert.ok(hit.clue!.messages.some((m) => m.msgId === 'om_hist_1'));
      assert.ok(hit.clue!.messages.some((m) => m.msgId === 'om_hist_2'));
      // Verify away + urgent -> pushed 1 mobile card!
      assert.equal(pushedMobileCards.length, 1);

      // C. Inspect 10-Capability Session Tracking View via `/api/v1/sessions/:key`
      const viewRes = await invokeV1Api(
        twin,
        'GET',
        `/api/v1/sessions/${encodeURIComponent('lark:oc_release_group')}`,
      );
      assert.equal(viewRes.status, 200);
      const view = viewRes.json.view as {
        foldedChatterCount: number;
        clues: Array<{ id: string }>;
        peopleDirectory: Record<string, { displayName: string }>;
      };
      assert.equal(view.clues.length, 1);
      assert.ok(view.foldedChatterCount >= 5, 'Unrelated chatter & bot messages must fold into summary bar');
      assert.equal(view.peopleDirectory.ou_zhangsan?.displayName, '张三');

      // D. Whisper in session (`👻 问分身`) steers draft WITHOUT sending to Feishu!
      const whisperRes = await invokeV1Api(
        twin,
        'POST',
        `/api/v1/sessions/${encodeURIComponent('lark:oc_release_group')}/whisper`,
        { text: '把草稿改成：先按 5% 灰度跑 48 小时，周四看 P99 再决定是否放 20%', clueId: hit.clue!.id },
      );
      assert.equal(whisperRes.status, 200);
      assert.equal(sentMessages.length, 0, 'Whisper must NEVER send external Feishu messages!');
      assert.equal(
        twin.clues.getClue(hit.clue!.id)?.draftText,
        '先按 5% 灰度跑 48 小时，周四看 P99 再决定是否放 20%',
      );

      // E. Dual-end race guard ("谁先点算谁"): Feishu mobile approves first -> Desktop click is idempotent no-op!
      const mobileApprove = await invokeV1Api(twin, 'POST', '/api/v1/clues/act', {
        clueId: hit.clue!.id,
        action: 'send_draft',
        via: 'feishu_mobile',
      });
      assert.equal(mobileApprove.status, 200);
      assert.equal(sentMessages.length, 1);
      assert.equal(twin.clues.listActiveClues().length, 0, 'Settled clue disappears from active tray');

      const desktopLateClick = await invokeV1Api(twin, 'POST', '/api/v1/clues/act', {
        clueId: hit.clue!.id,
        action: 'send_draft',
        via: 'desktop',
      });
      assert.equal(desktopLateClick.status, 200);
      assert.equal(sentMessages.length, 1, 'Second click from other device MUST NOT double-send!');

      // F. Recall outbound (`[撤回]`) invokes Feishu recall cleanly
      const outId = (mobileApprove.json.outboundId as string) || '';
      const recallRes = await invokeV1Api(twin, 'POST', '/api/v1/outbound/recall', { outboundId: outId });
      assert.equal(recallRes.status, 200);
      assert.equal(recalledIds.length, 1);
    } finally {
      userAtDesk = true;
      inMeeting = false;
      twin.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('2. 7-Level Specificity Autonomy Rules, Conversational Rule Teaching, 7x Proposal & 4 Eternal Hard Redlines (beating bypass)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiu-m2-autonomy-'));
    const twin = new TwinV1Service({ stateDir: tmp });

    try {
      // Teach via Chief natural-language chat:
      // 1) "张三的消息一律先问我" -> person(张三) = strict (rank 4)
      // 2) "张三问进度你直接回" -> person_category(张三, progress_check) = auto (rank 2, MORE specific!)
      await invokeV1Api(twin, 'POST', '/api/v1/chief/send', { text: '张三的消息一律先问我' });
      await invokeV1Api(twin, 'POST', '/api/v1/chief/send', { text: '张三问进度你直接回' });

      assert.ok(parseNaturalRuleTeaching('老板的消息一律先问我'));

      // More specific `person × progress_check` (rank 2) beats `person` (rank 4) -> resolves to `auto`!
      const evalProgress = twin.autonomy.evaluate({
        sessionKey: 'lark:p2p_zhangsan',
        chatType: 'p2p',
        memberCount: 2,
        isExternal: false,
        senderName: '张三',
        category: 'progress_check',
        draftText: '接口单测已经跑通了，下午提 MR。',
        isUserPresent: true,
      });
      assert.equal(evalProgress.resolvedTier, 'auto');
      assert.equal(evalProgress.effectiveCanAutoReplyOrDraftPr, true);

      // Other categories from 张三 fall back to `person` (rank 4) -> `strict`!
      const evalFact = twin.autonomy.evaluate({
        sessionKey: 'lark:p2p_zhangsan',
        chatType: 'p2p',
        memberCount: 2,
        isExternal: false,
        senderName: '张三',
        category: 'fact_query',
        draftText: '文档在这个链接里。',
        isUserPresent: true,
      });
      assert.equal(evalFact.resolvedTier, 'strict');
      assert.equal(evalFact.effectiveCanAutoReplyOrDraftPr, false);

      // Even when global tier is `bypass`, ALL 4 Eternal Hard Redlines MUST block auto-send!
      twin.autonomy.updateSettings({ globalInitialTier: 'bypass', workWhileAway: true });

      // Redline 1: Schedule/HC commitment
      const rl1 = twin.autonomy.evaluate({
        sessionKey: 'lark:p2p_pm',
        chatType: 'p2p',
        memberCount: 2,
        isExternal: false,
        senderName: 'PM',
        category: 'progress_check',
        draftText: '包在我身上，保证下周三一定按时上线！',
        isUserPresent: true,
      });
      assert.equal(rl1.clampedByRedline, true);
      assert.equal(rl1.effectiveCanAutoReplyOrDraftPr, false);

      // Redline 2: Merge / Prod approval
      const rl2 = twin.autonomy.evaluate({
        sessionKey: 'lark:p2p_ops',
        chatType: 'p2p',
        memberCount: 2,
        isExternal: false,
        category: 'casual_confirm',
        actionKind: 'merge_or_deploy',
        draftText: 'merge to prod',
        isUserPresent: true,
      });
      assert.equal(rl2.clampedByRedline, true);
      assert.equal(rl2.effectiveCanAutoReplyOrDraftPr, false);

      // Redline 3: >= 100-member large group
      const rl3 = twin.autonomy.evaluate({
        sessionKey: 'lark:oc_200',
        chatType: 'group',
        memberCount: 238,
        isExternal: false,
        category: 'fact_query',
        draftText: '收到，已经修了。',
        isUserPresent: true,
      });
      assert.equal(rl3.clampedByRedline, true);
      assert.equal(rl3.effectiveCanAutoReplyOrDraftPr, false);

      // Redline 4: Cross-session P2P leak
      const rl4 = twin.autonomy.evaluate({
        sessionKey: 'lark:oc_small_team',
        chatType: 'group',
        memberCount: 8,
        isExternal: false,
        category: 'fact_query',
        draftText: '李四在私聊里跟我说他准备下月转岗。',
        citedMemoryChannelKeys: ['lark:p2p_lisi'],
        isUserPresent: true,
      });
      assert.equal(rl4.clampedByRedline, true);
      assert.equal(rl4.effectiveCanAutoReplyOrDraftPr, false);

      // 7x unedited approvals -> automatically generates a rule proposal requiring user `[好]` approval!
      let propId = '';
      for (let i = 0; i < 7; i++) {
        const prop = twin.autonomy.recordApprovalBehavior({
          personKey: 'ou_zhaoliu',
          personLabel: '赵六',
          category: 'progress_check',
          editedByUser: false,
        });
        if (prop) propId = prop.id;
      }
      assert.ok(propId, '7 consecutive unedited approvals must surface a rule proposal');
      const decideRes = await invokeV1Api(twin, 'POST', '/api/v1/autonomy/proposals/decide', {
        proposalId: propId,
        approve: true,
      });
      assert.equal(decideRes.status, 200);
      assert.ok(
        twin.autonomy.listRules().some((r) => r.scopeLabel === '赵六' && r.tier === 'auto'),
      );

      // Interruption rhythm table checks (meeting suppresses alerts; max 1 notification per clue)
      assert.equal(
        evaluateInterruptionChannel({
          status: 'needs_you',
          alreadyNotified: false,
          isUrgentOrStrictOrRedline: true,
          inLiveMeeting: true,
          isUserAtDesk: true,
          workWhileAway: true,
        }),
        'suppress_until_after_meeting',
      );
      assert.equal(
        evaluateInterruptionChannel({
          status: 'needs_you',
          alreadyNotified: true,
          isUrgentOrStrictOrRedline: true,
          inLiveMeeting: false,
          isUserAtDesk: true,
          workWhileAway: true,
        }),
        'silent_tray',
      );
    } finally {
      twin.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
