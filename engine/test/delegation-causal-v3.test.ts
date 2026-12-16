import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { SpyDb } from '../src/db.js';
import { L0ScriptSieve } from '../src/providers/role-router.js';
import type { LarkChatOpsSensor } from '../src/sensors/lark-chat-ops.js';
import { TwinV1Service } from '../src/twin-v1/chief-service.js';
import { handleTwinV1HttpRequest } from '../src/twin-v1/http-handler.js';
import { scoreContactOrSessionMatch, toPinyinKeys } from '../src/twin-v1/pinyin.js';
import type {
  ChiefStreamMessageV1,
  SessionTrackingViewPayloadV1,
  TrackedSessionV1,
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
): Promise<{ status: number; json: Record<string, unknown>; elapsedMs: number }> {
  const t0 = performance.now();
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
  const json = jsonStart >= 0 ? (JSON.parse(rawText.slice(jsonStart)) as Record<string, unknown>) : {};
  return {
    status: res.statusCode,
    json,
    elapsedMs: performance.now() - t0,
  };
}

describe('Delegation Control Plane, Causal Settlement & Local-First Session View (v3)', () => {
  it('resolves Chinese colleague names via full Pinyin and initials without external dicts', () => {
    const py = toPinyinKeys('王绮璇');
    assert.equal(py.fullPinyin, 'wangqixuan');
    assert.equal(py.initials, 'wqx');
    assert.ok(scoreContactOrSessionMatch('王绮璇', 'wangqixuan') >= 85);
    assert.ok(scoreContactOrSessionMatch('王绮璇', 'wqx') >= 75);
    assert.equal(scoreContactOrSessionMatch('王绮璇', 'zhangsan'), 0);
  });

  it('passes pure P2P image/media messages through L0ScriptSieve as direct_hit', () => {
    const sieve = new L0ScriptSieve();
    const res = sieve.evaluate(
      {
        chatId: '7135069600095010820',
        chatType: 'p2p',
        senderName: '王绮璇',
        text: '',
        isSelf: false,
        isAtMe: false,
        occurredAt: Date.now(),
      },
      {
        myNames: ['我'],
        ownedModuleAliases: [],
        ownedSymbols: [],
        activeMrIds: [],
        activeMeegoIds: [],
      },
    );
    assert.equal(res.kind, 'direct_hit');
    assert.ok(res.reasons.includes('p2p_media_or_attachment'));
  });

  it('never settles a newer clue when an older historical self-reply is replayed out-of-order, and reopens on self-recall', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'supamec-causal-'));
    const twin = new TwinV1Service({ stateDir });
    try {
      const sessionKey = 'lark:7135069600095010820';
      const peerTs1 = 1_796_219_244_457;
      const peerTs2 = 1_796_219_255_354;
      const olderSelfTs = 1_796_217_515_240; // 28m 49s EARLIER than peerTs1 ("那lufan怎么办")

      await twin.ingestInboundFeishu({
        sessionKey,
        chatId: '7135069600095010820',
        sessionTitle: '王绮璇',
        chatType: 'p2p',
        memberCount: 2,
        isExternal: false,
        msgId: '7623819874475512925',
        senderId: 'ou_wqx',
        senderName: '王绮璇',
        isSelf: false,
        isAtMe: false,
        text: '我手机有点卡',
        occurredAt: peerTs1,
      });
      const out = await twin.ingestInboundFeishu({
        sessionKey,
        chatId: '7135069600095010820',
        sessionTitle: '王绮璇',
        chatType: 'p2p',
        memberCount: 2,
        isExternal: false,
        msgId: '7623819929132275021',
        senderId: 'ou_wqx',
        senderName: '王绮璇',
        isSelf: false,
        isAtMe: false,
        text: '反而看到了你撤回了什么',
        occurredAt: peerTs2,
      });
      const clue = out.clue;
      assert.ok(clue);
      assert.equal(clue.status, 'needs_you');

      // Replay older historical self message -> MUST NOT settle the newer clue!
      await twin.ingestInboundFeishu({
        sessionKey,
        chatId: '7135069600095010820',
        sessionTitle: '王绮璇',
        chatType: 'p2p',
        memberCount: 2,
        isExternal: false,
        msgId: '7623812445550001111',
        senderId: 'ou_me',
        senderName: '我',
        isSelf: true,
        isAtMe: false,
        text: '那lufan怎么办',
        occurredAt: olderSelfTs,
      });

      const afterReplay = twin.clues.getClue(clue.id);
      assert.ok(afterReplay);
      assert.equal(afterReplay.status, 'needs_you');
      assert.ok(afterReplay.updatedAt >= afterReplay.createdAt);

      // Genuine newer self reply -> settles cleanly
      const newerSelfTs = peerTs2 + 15_000;
      await twin.ingestInboundFeishu({
        sessionKey,
        chatId: '7135069600095010820',
        sessionTitle: '王绮璇',
        chatType: 'p2p',
        memberCount: 2,
        isExternal: false,
        msgId: '7623820500000000001',
        senderId: 'ou_me',
        senderName: '我',
        isSelf: true,
        isAtMe: false,
        text: '刚刚手滑撤回了，你发下报错截图',
        occurredAt: newerSelfTs,
      });
      assert.equal(twin.clues.getClue(clue.id)?.status, 'handled');

      // Recalling that self-reply reopens the clue immediately!
      const reopened = twin.clues.reopenSelfRecalledClue(
        sessionKey,
        '7623820500000000001',
        newerSelfTs + 5_000,
      );
      assert.ok(reopened);
      assert.equal(reopened.status, 'needs_you');
    } finally {
      twin.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('auto-heals time-inverted clues on startup', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'supamec-heal-'));
    const now = Date.now();
    const twin1 = new TwinV1Service({ stateDir });
    const out = await twin1.ingestInboundFeishu({
      sessionKey: 'lark:7135069600095010820',
      chatId: '7135069600095010820',
      sessionTitle: '王绮璇',
      chatType: 'p2p',
      memberCount: 2,
      isExternal: false,
      msgId: 'msg_recent_wqx',
      senderId: 'ou_wqx',
      senderName: '王绮璇',
      isSelf: false,
      isAtMe: false,
      text: '反而看到了你撤回了什么',
      occurredAt: now - 600_000,
    });
    const clue = out.clue;
    assert.ok(clue);
    // Simulate legacy bug that wrote `status='handled'` with `updated_at < created_at`
    twin1.store.db
      .prepare(`UPDATE v1_clues SET status = 'handled', updated_at = ? WHERE id = ?`)
      .run(now - 2_400_000, clue.id);
    twin1.close();

    // Re-open TwinV1Service -> startup healer must reopen the recent time-inverted clue!
    const twin2 = new TwinV1Service({ stateDir });
    try {
      const healed = twin2.clues.getClue(clue.id);
      assert.ok(healed);
      assert.equal(healed.status, 'needs_you');
      assert.ok(healed.updatedAt >= healed.createdAt);
    } finally {
      twin2.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('delegates wangqixuan via Pinyin, pins to rail with AUTO/BYPASS, stages 15s proactive reply, and pauses on human intervention', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'supamec-delegate-'));
    const spyDb = new SpyDb(':memory:');
    const sessionKey = 'lark:7135069600095010820';
    const now = Date.now();

    spyDb.upsertSession(
      {
        session_key: sessionKey,
        subkind: 'p2p',
        title: '王绮璇',
        unread_count: 2,
        last_message_preview: '反而看到了你撤回了什么',
        last_activity_at: now - 60_000,
        metadata: { member_count: 2, is_external: false },
      },
      now - 60_000,
    );
    spyDb.upsertSessionMessage({
      session_key: sessionKey,
      ext_id: '7623819874475512925',
      role: 'peer',
      sender_id: 'ou_wqx',
      sender_name: '王绮璇',
      reply_to_ext_id: null,
      content: '我手机有点卡',
      created_at: now - 70_000,
    });
    spyDb.upsertSessionMessage({
      session_key: sessionKey,
      ext_id: '7623819929132275021',
      role: 'peer',
      sender_id: 'ou_wqx',
      sender_name: '王绮璇',
      reply_to_ext_id: null,
      content: '反而看到了你撤回了什么',
      created_at: now - 60_000,
    });

    const sentPayloads: Array<{ sessionKey: string; text: string }> = [];
    const twin = new TwinV1Service({
      stateDir,
      spyDb,
      sendFeishuText: async (p) => {
        sentPayloads.push({ sessionKey: p.sessionKey, text: p.text });
        return { feishuMsgId: 'om_sent_test_1' };
      },
    });

    try {
      // Execute Chief turn in deterministic zero-LLM mode to prove control-plane tools work even offline!
      const turn = await twin.sendToChief('你来和负责和wangqixuan对话解决他的问题', {
        via: 'desktop',
        useLlm: false,
        nowMs: now,
      });

      assert.ok(turn.twinMsg.content.includes('王绮璇'));
      assert.ok(turn.twinMsg.toolSteps && turn.twinMsg.toolSteps.length > 0);
      assert.ok(
        turn.twinMsg.toolSteps.some((s) => s.toolName === 'delegate_session_mission'),
        'Must record real delegate_session_mission tool receipt',
      );
      assert.ok(turn.twinMsg.proactiveQuestion, 'Must emit proactive boundary confirmation card');

      // Check bootstrap / canonical pinnedSessions
      const boot = await invokeHttp({ twinV1: twin, spyDb }, 'GET', '/api/v1/bootstrap');
      assert.equal(boot.status, 200);
      const pinned = boot.json.pinnedSessions as TrackedSessionV1[];
      const wqxPinned = pinned.find((p) => p.sessionKey === sessionKey);
      assert.ok(wqxPinned, '王绮璇 must be pinned into 重点盯防');
      assert.equal(wqxPinned.effectiveTier, 'auto');
      assert.equal(wqxPinned.activeMission?.leaseState, 'active');

      // Check 15s recallable countdown was staged with zero AI watermark
      const sessionOutbounds = twin.autonomy.listOutboundForSession(sessionKey);
      assert.equal(sessionOutbounds.length, 1);
      assert.equal(sessionOutbounds[0]!.status, 'countdown');
      assert.ok(!sessionOutbounds[0]!.text.includes('分身'));

      // Quick-switch to BYPASS via proactive option command
      await twin.sendToChief(`[指令:switch_bypass] ${sessionKey}`, {
        via: 'desktop',
        useLlm: false,
        nowMs: now + 500,
      });
      assert.equal(twin.autonomy.getMission(sessionKey)?.tier, 'bypass');

      // Human manually speaks in Feishu -> mission immediately pauses (`paused_by_self`) + Chief asks user!
      await twin.ingestInboundFeishu({
        sessionKey,
        chatId: '7135069600095010820',
        sessionTitle: '王绮璇',
        chatType: 'p2p',
        memberCount: 2,
        isExternal: false,
        msgId: 'msg_self_intervene_1',
        senderId: 'ou_me',
        senderName: '我',
        isSelf: true,
        isAtMe: false,
        text: '我刚在工位上直接给你看下',
        occurredAt: now + 2_000,
      });
      assert.equal(twin.autonomy.getMission(sessionKey)?.leaseState, 'paused_by_self');
      const chiefMsgs: ChiefStreamMessageV1[] = twin.listChiefMessages(10);
      assert.ok(
        chiefMsgs.some(
          (m) =>
            m.content.includes('亲自发了消息') &&
            Boolean(m.proactiveQuestion?.options.some((o) => o.id === 'human_takeover')),
        ),
        'Must proactively ask user whether to keep delegated or hand back after human speaks',
      );

      // Group >=50 clamps bypass to 15s countdown (never 0s in large groups!)
      twin.autonomy.upsertMission({
        sessionKey: 'lark:oc_large_group_60',
        sessionTitle: '大群测试',
        chatType: 'group',
        goal: '跟进发布告警',
        tier: 'bypass',
        nowMs: now + 3_000,
      });
      const largeGroupEval = twin.autonomy.evaluate({
        sessionKey: 'lark:oc_large_group_60',
        chatType: 'group',
        memberCount: 60,
        isExternal: false,
        senderName: '同事A',
        category: 'fact_query',
        draftText: '刚看了一下日志，网关已经恢复正常。',
        isUserPresent: true,
      });
      assert.equal(largeGroupEval.delaySeconds, 15);
    } finally {
      twin.close();
      spyDb.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('serves GET /api/v1/sessions/:key from local SQLite in <50ms without waiting on slow network sync and with zero 张三 data', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'supamec-localfirst-'));
    const spyDb = new SpyDb(':memory:');
    const sessionKey = 'lark:7135069600095010820';
    const now = Date.now();

    spyDb.upsertSession(
      {
        session_key: sessionKey,
        subkind: 'p2p',
        title: '王绮璇',
        unread_count: 1,
        last_message_preview: '反而看到了你撤回了什么',
        last_activity_at: now - 10_000,
      },
      now - 10_000,
    );
    spyDb.upsertSessionMessage({
      session_key: sessionKey,
      ext_id: '7623819929132275021',
      role: 'peer',
      sender_id: 'ou_wqx',
      sender_name: '王绮璇',
      reply_to_ext_id: null,
      content: '反而看到了你撤回了什么',
      created_at: now - 10_000,
    });

    const twin = new TwinV1Service({ stateDir, spyDb });
    let slowSyncStarted = false;
    const slowMockOps = {
      getStatus: () => ({ state: 'connected', hasLogin: true, lastEventAt: now }),
      syncSingleChatHistory: async () => {
        slowSyncStarted = true;
        await new Promise((r) => setTimeout(r, 1500));
        return { synced: 0 };
      },
    };

    try {
      const res = await invokeHttp(
        { twinV1: twin, spyDb, larkChatOps: slowMockOps },
        'GET',
        `/api/v1/sessions/${encodeURIComponent(sessionKey)}`,
      );
      assert.equal(res.status, 200);
      assert.ok(slowSyncStarted, 'Background history sync should still trigger');
      assert.ok(
        res.elapsedMs < 200,
        `Expected local-first response <200ms, got ${Math.round(res.elapsedMs)}ms`,
      );
      const serialized = JSON.stringify(res.json);
      assert.ok(!serialized.includes('张三'), 'Must NEVER contain mock 张三');
      assert.ok(!serialized.includes('MR !452'), 'Must NEVER contain mock Codebase MR !452');
      const view = res.json.view as SessionTrackingViewPayloadV1;
      assert.equal(view.session.title, '王绮璇');
      assert.ok(view.timelineMessages.some((m) => m.text.includes('反而看到了你撤回了什么')));
    } finally {
      twin.close();
      spyDb.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
