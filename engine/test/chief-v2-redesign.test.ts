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
import { isBoilerplateDraft } from '../src/twin-v1/clues-engine.js';
import { handleTwinV1HttpRequest } from '../src/twin-v1/http-handler.js';
import type {
  ChiefCitationAnchorV1,
  ChiefCollisionItemV1,
  ChiefStreamMessageV1,
  ChiefThreadCardV1,
  ClueRecordV1,
  SessionTrackingViewPayloadV1,
} from '../src/twin-v1/types.js';

async function invokeHttp(
  opts: {
    twinV1: TwinV1Service;
    spyDb?: SpyDb;
    larkChatOps?: unknown;
  },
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

  const rawText = Buffer.concat(chunks).toString('utf8');
  const jsonStart = rawText.indexOf('{');
  return {
    status: res.statusCode,
    json: jsonStart >= 0 ? (JSON.parse(rawText.slice(jsonStart)) as Record<string, unknown>) : {},
  };
}

describe('Chief V2 Redesign — Single-Session Thread Cards, Exact Citation Snapshots, Zero-Boilerplate Draft Gate & Collision Guard', () => {
  it('1. Zero cross-session mixing & zero substring false positives: 3 cited chats produce separate single-session threadCards ONLY for actionable chats and ZERO card for informational chat', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'smc-chief-v2-isolation-'));
    const spyDb = new SpyDb(':memory:');
    const twin = new TwinV1Service({
      stateDir: tmp,
      spyDb,
      workspaceRoot: process.cwd(),
    });
    const baseTs = 1_780_000_000_000;

    try {
      // Session 1: Actionable SOC bug group chat
      await twin.ingestInboundFeishu({
        msgId: '7400001001',
        sessionKey: 'lark:7411111111',
        chatId: '7411111111',
        sessionTitle: '息流平台用户上帝群',
        chatType: 'group',
        memberCount: 28,
        position: 41,
        senderId: 'ou_peer_soc',
        senderName: '张工',
        isSelf: false,
        isAtMe: true,
        text: '@我 SOC 安全漏洞单：网关鉴权 bypass 报错 500，请尽快排查修复',
        occurredAt: baseTs + 1_000,
      });

      // Session 2: Actionable P2P schedule choice chat
      await twin.ingestInboundFeishu({
        msgId: '7400002002',
        sessionKey: 'lark:7422222222',
        chatId: '7422222222',
        sessionTitle: '柯富鑫',
        chatType: 'p2p',
        memberCount: 2,
        position: 18,
        senderId: 'ou_kefuxin',
        senderName: '柯富鑫',
        isSelf: false,
        isAtMe: false,
        text: '热修补丁今天发还是明天跟例行版本一起发？等你拍板定一下',
        occurredAt: baseTs + 2_000,
      });

      // Session 3: Informational weekly notes chat (no open needs_you clue, no bug)
      spyDb.upsertSession(
        {
          session_key: 'lark:7433333333',
          subkind: 'group',
          title: '架构周会纪要群',
          last_message_preview: '本周架构例会纪要已归档至知识库，供大家查阅',
          last_activity_at: baseTs + 3_000,
          unread_count: 1,
        },
        baseTs + 3_000,
      );
      spyDb.upsertSessionMessage({
        session_key: 'lark:7433333333',
        ext_id: '7400003003',
        role: 'peer',
        sender_id: 'ou_arch_sec',
        sender_name: '林秘书',
        reply_to_ext_id: null,
        content: '本周架构例会纪要已归档至知识库，供大家查阅',
        created_at: baseTs + 3_000,
      });

      // Session 4: Uncited session whose short title ("后端") appears as a plain word in Chief prose -> MUST NOT substring auto-link!
      spyDb.upsertSession(
        {
          session_key: 'lark:7444444444',
          subkind: 'group',
          title: '后端',
          last_message_preview: '日常技术分享',
          last_activity_at: baseTs + 500,
          unread_count: 0,
        },
        baseTs + 500,
      );

      // Append a Chief situational message explicitly citing Sessions 1, 2, and 3, while mentioning plain word "后端" in prose
      const rawReply = [
        '当前态势如下（后端服务整体稳定）：',
        '1. [息流平台用户上帝群](session://lark:7411111111?msgId=7400001001) 张工反馈网关鉴权 SOC 漏洞。',
        '2. [柯富鑫](session://lark:7422222222) 询问热修今天发还是明天发（省略了 msgId 也会自动补全锚点）。',
        '3. [架构周会纪要群](session://lark:7433333333?msgId=7400003003) 仅同步了周会纪要归档，无需回复。',
      ].join('\n');

      const msg: ChiefStreamMessageV1 = twin.appendChiefMessage({
        role: 'twin',
        via: 'system',
        content: rawReply,
        usedMemories: [],
        createdAt: baseTs + 5_000,
      });

      // 1) Zero deprecated recommendedActions
      assert.equal(msg.recommendedActions, undefined);

      // 2) Zero substring false-positive auto-linking for plain word "后端"
      assert.ok(
        !msg.content.includes('lark:7444444444'),
        'Plain prose word matching a session title must NEVER be substring auto-linked',
      );

      // 3) All 3 explicitly cited sessions are normalized to `?msgId=` and present in `citations`
      assert.ok(msg.content.includes('session://lark:7411111111?msgId=7400001001'));
      assert.ok(msg.content.includes('session://lark:7422222222?msgId=7400002002'));
      assert.ok(msg.content.includes('session://lark:7433333333?msgId=7400003003'));

      const citations = msg.citations ?? [];
      assert.equal(citations.length, 3);
      assert.deepEqual(
        citations.map((c: ChiefCitationAnchorV1) => c.sessionKey),
        ['lark:7411111111', 'lark:7422222222', 'lark:7433333333'],
      );

      // 4) Informational session (`lark:7433333333`) gets ZERO threadCard!
      const cards = msg.threadCards ?? [];
      assert.equal(cards.length, 2, 'Only the 2 actionable sessions may emit ChiefThreadCardV1');
      assert.ok(!cards.some((c) => c.sessionKey === 'lark:7433333333'));

      const socCard = cards.find((c) => c.sessionKey === 'lark:7411111111')!;
      const decisionCard = cards.find((c) => c.sessionKey === 'lark:7422222222')!;

      assert.equal(socCard.triggerMsgId, '7400001001');
      assert.equal(socCard.state, 'draft_ready');
      assert.equal(socCard.canInvestigateCode, true);

      assert.equal(decisionCard.triggerMsgId, '7400002002');
      assert.equal(decisionCard.state, 'needs_decision');
      assert.equal(
        decisionCard.canInvestigateCode,
        undefined,
        'Non-bug schedule card must NOT leak canInvestigateCode from sibling SOC session',
      );
    } finally {
      twin.close();
      spyDb.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('2. Zero-boilerplate draft gate & Q8 Step 1 two-step decision synthesis: choice question starts in needs_decision with draftText === undefined, then synthesize-draft transitions to draft_ready without sending', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'smc-chief-v2-decision-'));
    const sentExternal: Array<{ sessionKey: string; text: string }> = [];
    const twin = new TwinV1Service({
      stateDir: tmp,
      sendFeishuText: async ({ sessionKey, text }) => {
        sentExternal.push({ sessionKey, text });
        return { feishuMsgId: `sent_${sentExternal.length}` };
      },
    });

    try {
      // Verify boilerplate detector rejects filler acks while allowing concrete replies
      assert.equal(isBoilerplateDraft('收到，这块我刚看了一下上下文，确认细节后同步结论。'), true);
      assert.equal(isBoilerplateDraft('收到，我确认下回复你'), true);
      assert.equal(isBoilerplateDraft('看到啦，我刚确认一下这块细节，马上回你结论。'), true);
      assert.equal(isBoilerplateDraft('这块今天随热修发。'), false);

      const ingestRes = await twin.ingestInboundFeishu({
        msgId: '7500099001',
        sessionKey: 'lark:7599900011',
        chatId: '7599900011',
        sessionTitle: '版本发布拍板群',
        chatType: 'group',
        memberCount: 16,
        position: 88,
        senderId: 'ou_pm_release',
        senderName: '陈PM',
        isSelf: false,
        isAtMe: true,
        text: '@我 这个热修今天发还是明天跟例行版本发？麻烦定一下排期',
        occurredAt: 1_780_100_000_000,
      });

      assert.equal(ingestRes.triggered, true);
      const clue = ingestRes.clue!;
      assert.equal(clue.draftText, undefined, 'Schedule/choice clue without memory must NOT fabricate boilerplate draft');
      assert.ok(clue.decisionPrompt?.includes('拍板'));
      assert.ok((clue.decisionOptions?.length ?? 0) >= 2);

      // Ask Chief "现在什么情况" -> emits `needs_decision` threadCard
      const chiefRes = await invokeHttp({ twinV1: twin }, 'POST', '/api/v1/chief/send', {
        text: '现在什么情况',
      });
      assert.equal(chiefRes.status, 200);
      const twinMsg = chiefRes.json.twinMsg as ChiefStreamMessageV1;
      const initialCard = twinMsg.threadCards?.[0];
      assert.ok(initialCard);
      assert.equal(initialCard!.state, 'needs_decision');
      assert.equal(initialCard!.draftText, undefined);
      assert.ok((initialCard!.decisionOptions?.length ?? 0) >= 2);

      // Q8 Step 1: User clicks a decision option -> `POST /api/v1/chief/cards/synthesize-draft`
      const synthRes = await invokeHttp(
        { twinV1: twin },
        'POST',
        '/api/v1/chief/cards/synthesize-draft',
        {
          messageId: twinMsg.id,
          cardId: initialCard!.id,
          clueId: clue.id,
          sessionKey: clue.sessionKey,
          triggerMsgId: clue.triggerMsgId,
          decisionText: '今天随热修发',
        },
      );
      assert.equal(synthRes.status, 200);
      assert.equal(synthRes.json.ok, true);
      assert.equal(sentExternal.length, 0, 'Synthesizing preview draft MUST NOT send to Feishu!');

      const synthCard = synthRes.json.card as ChiefThreadCardV1;
      const synthClue = synthRes.json.clue as ClueRecordV1;
      assert.equal(synthCard.state, 'draft_ready');
      assert.equal(synthCard.selectedDecision, '今天随热修发');
      assert.ok(synthCard.draftText?.includes('今天随热修发'));
      assert.ok(!synthCard.draftText?.includes('有更新我同步'), 'Synthesized short decision must stay crisp without robotic tail');
      assert.equal(isBoilerplateDraft(synthCard.draftText), false);
      assert.equal(synthClue.status, 'needs_you', 'Clue remains needs_you until explicit Send');
      assert.equal(synthClue.decisionPrompt, undefined, 'decisionPrompt must clear once draft is synthesized');
      assert.equal(synthClue.decisionOptions, undefined, 'decisionOptions must clear once draft is synthesized');

      // Persisted Chief message in DB also reflects updated `draft_ready` card, and legacy `recommended_actions_json` is stripped on read
      twin.store.db
        .prepare(
          `INSERT INTO v1_chief_messages (
             id, role, content, via, used_memories_json, recommended_actions_json, created_at
           ) VALUES (?, 'twin', '旧版本历史消息', 'system', '[]', ?, ?)`,
        )
        .run(
          'cmsg_legacy_pre_v2',
          JSON.stringify([{ id: 'act_old', kind: 'peek_source', label: '速览原现场', sessionKey: 'lark:1', sessionTitle: '旧群' }]),
          1_780_099_000_000,
        );
      const allMsgs = twin.listChiefMessages(20);
      const persistedMsg = allMsgs.find((m) => m.id === twinMsg.id);
      assert.equal(persistedMsg?.threadCards?.[0]?.state, 'draft_ready');
      const legacyMsg = allMsgs.find((m) => m.id === 'cmsg_legacy_pre_v2');
      assert.equal(legacyMsg?.recommendedActions, undefined, 'Legacy recommendedActions must never resurrect on read');
    } finally {
      twin.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('3. Pre-send history() collision guard: blocks stale send when newer chat message arrived, transitions card to collision_paused, and allows explicit forceAfterCollision send', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'smc-chief-v2-collision-'));
    const sentExternal: Array<{ sessionKey: string; text: string }> = [];
    const twin = new TwinV1Service({
      stateDir: tmp,
      workspaceRoot: process.cwd(),
      sendFeishuText: async ({ sessionKey, text }) => {
        sentExternal.push({ sessionKey, text });
        return { feishuMsgId: `om_sent_after_review_${sentExternal.length}` };
      },
    });

    let simulateCollision = true;
    const mockLarkChatOps = {
      getStatus: () => ({
        state: 'connected',
        hasLogin: true,
        lastEventAt: 1_780_200_005_000,
        knownChats: 8,
      }),
      checkFreshnessBeforeSend: async () => {
        if (simulateCollision) {
          return {
            fresh: false,
            conflictingMessages: [
              {
                msgId: '7600000099',
                senderName: '王SRE',
                isSelf: false,
                text: '刚查明是网关限流配置变更引起，已经先回滚配置恢复了',
                position: 52,
                occurredAt: 1_780_200_004_000,
              },
            ],
          };
        }
        return { fresh: true, conflictingMessages: [] };
      },
    };

    try {
      const ingest = await twin.ingestInboundFeishu({
        msgId: '7600000050',
        sessionKey: 'lark:7612345678',
        chatId: '7612345678',
        sessionTitle: '线上网关应急群',
        chatType: 'group',
        memberCount: 20,
        position: 50,
        senderId: 'ou_dev_a',
        senderName: '李工',
        isSelf: false,
        isAtMe: true,
        text: '@我 网关接口突然大量 502 超时报错，帮忙看下！',
        occurredAt: 1_780_200_000_000,
      });
      const clue = ingest.clue!;
      assert.ok(clue.draftText);

      const chiefTurn = await invokeHttp(
        { twinV1: twin, larkChatOps: mockLarkChatOps },
        'POST',
        '/api/v1/chief/send',
        { text: '现在什么情况' },
      );
      const twinMsg = chiefTurn.json.twinMsg as ChiefStreamMessageV1;
      assert.equal(twinMsg.threadCards?.[0]?.state, 'draft_ready');

      // Attempt to send while `checkFreshnessBeforeSend` detects a newer message -> MUST INTERCEPT!
      const blockedAct = await invokeHttp(
        { twinV1: twin, larkChatOps: mockLarkChatOps },
        'POST',
        '/api/v1/clues/act',
        {
          clueId: clue.id,
          action: 'send_draft',
        },
      );
      assert.equal(blockedAct.status, 200);
      assert.equal(blockedAct.json.ok, false);
      assert.equal(blockedAct.json.collision, true);
      assert.equal(sentExternal.length, 0, 'Pre-send collision guard MUST block external Feishu send!');

      const collisions = blockedAct.json.collisionMessages as ChiefCollisionItemV1[];
      assert.equal(collisions.length, 1);
      assert.equal(collisions[0]?.senderName, '王SRE');
      assert.ok(collisions[0]?.text.includes('回滚配置'));

      const pausedCard = blockedAct.json.card as ChiefThreadCardV1;
      assert.equal(pausedCard.state, 'collision_paused');
      assert.equal(twin.clues.getClue(clue.id)?.status, 'needs_you');

      // `teach_auto_similar` ALSO dispatches a draft and MUST be guarded by `checkFreshnessBeforeSend`!
      const blockedTeach = await invokeHttp(
        { twinV1: twin, larkChatOps: mockLarkChatOps },
        'POST',
        '/api/v1/clues/act',
        {
          clueId: clue.id,
          action: 'teach_auto_similar',
        },
      );
      assert.equal(blockedTeach.status, 200);
      assert.equal(blockedTeach.json.ok, false);
      assert.equal(blockedTeach.json.collision, true);
      assert.equal(sentExternal.length, 0, 'teach_auto_similar must also be blocked on pre-send collision');

      // User adjusts draft and explicitly confirms with `forceAfterCollision: true` -> dispatches cleanly!
      const forcedAct = await invokeHttp(
        { twinV1: twin, larkChatOps: mockLarkChatOps },
        'POST',
        '/api/v1/clues/act',
        {
          clueId: clue.id,
          action: 'send_draft',
          editedDraftText: '收到，看到王SRE已回滚恢复，我再补一下根因复盘单。',
          forceAfterCollision: true,
        },
      );
      assert.equal(forcedAct.status, 200);
      assert.equal(forcedAct.json.ok, true);
      assert.equal(sentExternal.length, 1);
      assert.equal((forcedAct.json.card as ChiefThreadCardV1)?.state, 'sent');
    } finally {
      simulateCollision = false;
      twin.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4. Exact Anchor Jump + Recall-Proof Quote Snapshot Fallback + Single-Source Reconnect & Legacy oc_ Wipe', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'smc-chief-v2-anchor-recall-'));
    const spyDb = new SpyDb(':memory:');
    const twin = new TwinV1Service({
      stateDir: tmp,
      spyDb,
    });

    const syncSingleCalls: Array<{
      key: string;
      opts?: { anchorMsgId?: string; anchorPosition?: number; count?: number };
    }> = [];
    let reconnected = false;

    const mockLarkChatOps = {
      getStatus: () =>
        reconnected
          ? {
              state: 'connected',
              hasLogin: true,
              lastEventAt: 1_780_300_010_000,
              knownChats: 5,
            }
          : {
              state: 'lock_conflict',
              hasLogin: true,
              lastEventAt: null,
              lastError: 'AccountLock: 已有监听进程占用锁',
              lockConflictPid: 43210,
            },
      syncSingleChatHistory: async (
        key: string,
        opts?: { anchorMsgId?: string; anchorPosition?: number; count?: number },
      ) => {
        syncSingleCalls.push({ key, opts });
        return { synced: 0 };
      },
      forceReleaseLockAndReconnect: async () => {
        reconnected = true;
        return {
          state: 'connected',
          hasLogin: true,
          lastEventAt: 1_780_300_010_000,
          knownChats: 5,
        };
      },
    };

    try {
      // Ingest a clue with `position: 77` and important quote text
      const ingest = await twin.ingestInboundFeishu({
        msgId: '7700000077',
        sessionKey: 'lark:7788990011',
        chatId: '7788990011',
        sessionTitle: '核心交易链路群',
        chatType: 'group',
        memberCount: 25,
        position: 77,
        senderId: 'ou_trader_dev',
        senderName: '周架构',
        isSelf: false,
        isAtMe: true,
        text: '@我 结算批次超时阈值这周定 30s 还是 60s？请拍板',
        occurredAt: 1_780_300_000_000,
      });
      const clue = ingest.clue!;
      assert.equal(clue.triggerPosition, 77);
      assert.ok(clue.triggerQuoteSnapshot?.includes('结算批次超时阈值这周定 30s 还是 60s'));

      // Also emit a Chief message citing this exact message
      await invokeHttp(
        { twinV1: twin, spyDb, larkChatOps: mockLarkChatOps },
        'POST',
        '/api/v1/chief/send',
        { text: '现在什么情况' },
      );

      // Simulate recall / window eviction across restart: clear `clue.messages` and reopen TwinV1Service on the same SQLite DB
      clue.messages = [];
      twin.clues.saveClue(clue);
      twin.close();

      const twinReloaded = new TwinV1Service({
        stateDir: tmp,
        spyDb,
      });

      try {
        spyDb.upsertSession(
          {
            session_key: 'lark:7788990011',
            subkind: 'group',
            title: '核心交易链路群',
            last_message_preview: '后续其他讨论消息',
            last_activity_at: 1_780_300_009_000,
          },
          1_780_300_009_000,
        );
        spyDb.upsertSessionMessage({
          session_key: 'lark:7788990011',
          ext_id: '7700000085',
          role: 'peer',
          sender_id: 'ou_other',
          sender_name: '孙工',
          reply_to_ext_id: null,
          content: '后续其他讨论消息',
          created_at: 1_780_300_009_000,
        });

        // Case 4A: Open Source Peek with `?anchorMsgId=7700000077` when target message was recalled / missing from timeline
        const peekRes = await invokeHttp(
          { twinV1: twinReloaded, spyDb, larkChatOps: mockLarkChatOps },
          'GET',
          `/api/v1/sessions/${encodeURIComponent('lark:7788990011')}?anchorMsgId=7700000077`,
        );
        assert.equal(peekRes.status, 200);
        assert.equal(syncSingleCalls.length, 1);
        assert.equal(syncSingleCalls[0]?.opts?.anchorMsgId, '7700000077');
        assert.equal(syncSingleCalls[0]?.opts?.anchorPosition, 77);

        const view = peekRes.json.view as SessionTrackingViewPayloadV1;
        assert.ok(view.anchorCitation, 'Session view must return anchorCitation metadata');
        assert.equal(view.anchorCitation?.msgId, '7700000077');
        assert.equal(view.anchorCitation?.position, 77);
        assert.equal(view.anchorCitation?.senderName, '周架构');
        assert.equal(
          view.anchorCitation?.foundInTimeline,
          false,
          'Recalled/missing target message must set foundInTimeline = false',
        );
        assert.ok(
          view.anchorCitation?.quoteSnapshot.includes('结算批次超时阈值这周定 30s 还是 60s'),
          'Persisted quoteSnapshot must survive message recall / eviction & DB restart!',
        );

        // Case 4B: When `syncSingleChatHistory` backfills 30 messages where `anchorMsgId` is older than the last 24,
        // the 24-message slice centers around `anchorMsgId` (`foundInTimeline === true`) instead of cutting it off!
        spyDb.upsertSessionMessage({
          session_key: 'lark:7788990011',
          ext_id: '7700000077',
          role: 'peer',
          sender_id: 'ou_trader_dev',
          sender_name: '周架构',
          reply_to_ext_id: null,
          content: '@我 结算批次超时阈值这周定 30s 还是 60s？请拍板',
          created_at: 1_780_300_000_000,
        });
        for (let i = 1; i <= 28; i++) {
          spyDb.upsertSessionMessage({
            session_key: 'lark:7788990011',
            ext_id: `77000001${String(i).padStart(2, '0')}`,
            role: 'peer',
            sender_id: 'ou_other',
            sender_name: '群成员甲',
            reply_to_ext_id: null,
            content: `后续讨论跟进第 ${i} 条`,
            created_at: 1_780_300_010_000 + i * 1_000,
          });
        }

        const peekCentered = await invokeHttp(
          { twinV1: twinReloaded, spyDb, larkChatOps: mockLarkChatOps },
          'GET',
          `/api/v1/sessions/${encodeURIComponent('lark:7788990011')}?anchorMsgId=7700000077`,
        );
        const centeredView = peekCentered.json.view as SessionTrackingViewPayloadV1;
        assert.equal(centeredView.anchorCitation?.foundInTimeline, true);
        assert.ok(
          centeredView.timelineMessages.some((m) => m.msgId === '7700000077'),
          '24-message timeline slice must include older anchorMsgId instead of blindly slicing -24',
        );

        // Case 4C: Explicit `?msgId=` citing an unstored old message never substitutes a newer message's text,
        // and `GET /api/v1/sessions/:key?anchorMsgId=` returns `quoteSnapshot: ''` (no generic placeholder string)
        const unknownCiteMsg = twinReloaded.appendChiefMessage({
          role: 'twin',
          via: 'system',
          content: '回溯更早一条未缓存消息 [核心交易链路群](session://lark:7788990011?msgId=7700000001)',
          usedMemories: [],
        });
        assert.equal(
          unknownCiteMsg.citations?.[0]?.quoteSnapshot,
          '',
          'Explicit ?msgId= must not copy an unrelated newer message text when exact msgId is absent',
        );
        const unknownPeekRes = await invokeHttp(
          { twinV1: twinReloaded, spyDb, larkChatOps: mockLarkChatOps },
          'GET',
          `/api/v1/sessions/${encodeURIComponent('lark:7788990011')}?anchorMsgId=7700000001`,
        );
        const unknownPeekView = unknownPeekRes.json.view as SessionTrackingViewPayloadV1;
        assert.equal(unknownPeekView.anchorCitation?.foundInTimeline, false);
        assert.equal(
          unknownPeekView.anchorCitation?.quoteSnapshot,
          '',
          'Unknown anchorMsgId must return empty quoteSnapshot so client preserves effectiveTarget.quoteSnapshot',
        );

        // Verify `lock_conflict` diagnostic surface in `/api/v1/bootstrap` + `/api/v1/feishu/reconnect` + legacy `lark:oc_` wipe
        await twinReloaded.ingestInboundFeishu({
          msgId: 'om_legacy_dup_1',
          sessionKey: 'lark:oc_legacy_duplicate',
          chatId: 'oc_legacy_duplicate',
          sessionTitle: '旧双写残留群',
          chatType: 'group',
          memberCount: 10,
          senderId: 'ou_old',
          senderName: '旧通道',
          isSelf: false,
          isAtMe: true,
          text: '@我 旧 oc_ 残留线索',
          occurredAt: 1_780_299_000_000,
        });
        assert.ok(twinReloaded.clues.listCluesForSession('lark:oc_legacy_duplicate').length > 0);

        const bootBefore = await invokeHttp(
          { twinV1: twinReloaded, spyDb, larkChatOps: mockLarkChatOps },
          'GET',
          '/api/v1/bootstrap',
        );
        const ingressBefore = bootBefore.json.feishuIngress as {
          mode: string;
          connected: boolean;
          lockConflictPid?: number | null;
          canForceReconnect?: boolean;
        };
        assert.equal(ingressBefore.mode, 'lock_conflict');
        assert.equal(ingressBefore.connected, false);
        assert.equal(ingressBefore.lockConflictPid, 43210);
        assert.equal(ingressBefore.canForceReconnect, true);

        const reconnRes = await invokeHttp(
          { twinV1: twinReloaded, spyDb, larkChatOps: mockLarkChatOps },
          'POST',
          '/api/v1/feishu/reconnect',
          {},
        );
        assert.equal(reconnRes.status, 200);
        assert.equal(
          twinReloaded.clues.listCluesForSession('lark:oc_legacy_duplicate').length,
          0,
          'Reconnect must purge legacy lark:oc_* clues cleanly',
        );
        assert.ok(
          twinReloaded.clues.listCluesForSession('lark:7788990011').length > 0,
          'Numeric single-source lark:77* clues must remain intact',
        );
        const ingressAfter = reconnRes.json.feishuIngress as { mode: string; connected: boolean };
        assert.equal(ingressAfter.mode, 'lark_chat_ops_ws');
        assert.equal(ingressAfter.connected, true);
      } finally {
        twinReloaded.close();
      }
    } finally {
      spyDb.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
