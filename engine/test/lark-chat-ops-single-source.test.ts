import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { EventBus } from '../src/bus.js';
import { defaultTriggersConfig } from '../src/config.js';
import { SpyDb } from '../src/db.js';
import { createSpyRuntime } from '../src/main.js';
import { buildFeishuAppLink, FeishuMirrorSync } from '../src/sensors/feishu-sync.js';
import {
  LarkChatOpsSensor,
  type LarkChatOpsClient,
  type LarkChatOpsHistoryMessage,
  type LarkChatOpsMessageEvent,
} from '../src/sensors/lark-chat-ops.js';

// Valid 1x1 PNG header + payload bytes
const SAMPLE_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

describe('Single-source @byted/lark-chat-ops transport & storage invariants', () => {
  it('1. syncRecentChatsFromServer pulls server history() even when local chats() lastPosition is stale', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'lark-ops-sync-'));
    try {
      const db = new SpyDb(':memory:');
      const bus = new EventBus();
      const triggers = defaultTriggersConfig();
      const t0 = 1_760_000_000_000;

      // Pre-record cursor at position 10, while local `chats()` still reports stale lastPosition = 10!
      db.setCursor('lark_chat_ops:pos:7411223344', '10', t0);
      // Also seed a numeric session in SpyDb that is NOT returned in `client.chats()`
      db.upsertSession(
        {
          session_key: 'lark:7499887766',
          kind: 'lark',
          subkind: 'p2p',
          title: '柯富鑫',
        },
        t0,
      );

      const historyCalls: Array<{ chatId: string; start?: number; count?: number }> = [];
      const serverHistoryByChat: Record<string, LarkChatOpsHistoryMessage[]> = {
        '7411223344': [
          {
            msg_id: '7500000011',
            chat_id: '7411223344',
            from_id: '33001122',
            content: '刚断连期间发的新消息 A',
            position: 11,
            scope: 'all',
            anchor: '',
            msg_type_name: 'text',
          },
          {
            msg_id: '7500000012',
            chat_id: '7411223344',
            from_id: '33001122',
            content: '刚断连期间发的新消息 B',
            position: 12,
            scope: 'all',
            anchor: '',
            msg_type_name: 'text',
          },
        ],
        '7499887766': [
          {
            msg_id: '7500000099',
            chat_id: '7499887766',
            from_id: '44005566',
            content: '今天还是明天发版？',
            position: 5,
            scope: 'all',
            anchor: '',
            msg_type_name: 'text',
          },
        ],
      };

      const mockClient: LarkChatOpsClient = {
        async me() {
          return { account: 'test_sync', region: 'feishu', hasLogin: true, userId: '9990001' };
        },
        async send(chatId) {
          return { chatId, messageId: '880001' };
        },
        async reply(chatId) {
          return { chatId, messageId: '880002' };
        },
        async recall() {},
        async chats() {
          // Local larkx SQLite storage NEVER advanced past 10 while disconnected!
          return [{ chatId: '7411223344', name: '息流平台用户上帝群', type: 2, lastPosition: 10 }];
        },
        async history(chatId, options) {
          historyCalls.push({ chatId, start: options?.start, count: options?.count });
          return serverHistoryByChat[chatId] ?? [];
        },
        async messages() {
          return [];
        },
        async *listen() {},
      };

      const mirror = new FeishuMirrorSync({
        db,
        bus,
        cmd: { async run() { return { code: 0, stdout: '', stderr: '' }; } },
        triggers,
        now: () => t0 + 1_000,
      });

      const dispatched: Array<{ msgId: string; triggerCognition?: boolean }> = [];
      const sensor = new LarkChatOpsSensor({
        db,
        bus,
        stateDir: tmp,
        account: 'test_sync',
        clientFactory: () => mockClient,
        onInboundEvent: async ({ chatMeta, raw, direction, triggerCognition }) => {
          dispatched.push({ msgId: raw.message_id, triggerCognition });
          await mirror.ingestMessage(raw, chatMeta, {
            triggerCognition: false,
            forceIsSelf: direction === 'out',
          });
        },
        now: () => t0 + 1_000,
      });

      await sensor.checkLogin();
      const firstSync = await sensor.syncRecentChatsFromServer({ maxChats: 10, perChatCount: 20 });

      assert.equal(firstSync.checkedChats, 2);
      assert.equal(firstSync.newMessages, 3);
      assert.ok(
        historyCalls.some((c) => c.chatId === '7411223344' && c.start === 11 && c.count === 20),
        'Must query history(start: prevPos + 1) even when chat.lastPosition <= prevPos',
      );
      assert.ok(
        historyCalls.some((c) => c.chatId === '7499887766' && c.start === undefined),
        'Must also include recent numeric lark:<digits> sessions from SpyDb',
      );
      assert.equal(db.getCursor('lark_chat_ops:pos:7411223344'), '12');
      assert.equal(db.getCursor('lark_chat_ops:pos:7499887766'), '5');
      assert.equal(db.listSessionMessages('lark:7411223344', 10).length, 2);
      assert.equal(db.listSessionMessages('lark:7499887766', 10).length, 1);

      // Re-running with identical server history must deduplicate 100% (zero duplicate dispatches!)
      const secondSync = await sensor.syncRecentChatsFromServer({ maxChats: 10, perChatCount: 20 });
      assert.equal(secondSync.newMessages, 0);
      assert.equal(dispatched.length, 3);

      // Also verify syncSingleChatHistory lookback around anchorPosition sets triggerCognition: false
      serverHistoryByChat['7411223344'] = [
        {
          msg_id: '7500000050',
          chat_id: '7411223344',
          from_id: '33001122',
          content: '最新一条群消息',
          position: 50,
          scope: 'all',
          anchor: '',
          msg_type_name: 'text',
        },
      ];
      const lookbackClient: LarkChatOpsClient = {
        ...mockClient,
        async history(chatId, options) {
          historyCalls.push({ chatId, start: options?.start, count: options?.count });
          if (options?.start === 12) {
            return [
              {
                msg_id: '7500000019',
                chat_id: chatId,
                from_id: '33001122',
                content: '锚点前上下文消息',
                position: 19,
                scope: 'all',
                anchor: '',
                msg_type_name: 'text',
              },
              {
                msg_id: '7500000020',
                chat_id: chatId,
                from_id: '33001122',
                content: '被引用的原消息锚点',
                position: 20,
                scope: 'all',
                anchor: '',
                msg_type_name: 'text',
              },
            ];
          }
          return serverHistoryByChat[chatId] ?? [];
        },
      };
      const lookbackSensor = new LarkChatOpsSensor({
        db,
        bus,
        stateDir: tmp,
        account: 'test_sync',
        clientFactory: () => lookbackClient,
        onInboundEvent: async ({ chatMeta, raw, direction, triggerCognition }) => {
          dispatched.push({ msgId: raw.message_id, triggerCognition });
          await mirror.ingestMessage(raw, chatMeta, {
            triggerCognition: false,
            skipRawObserver: triggerCognition === false,
            forceIsSelf: direction === 'out',
          });
        },
        now: () => t0 + 5_000,
      });
      await lookbackSensor.checkLogin();
      const singleRes = await lookbackSensor.syncSingleChatHistory('lark:7411223344', {
        anchorMsgId: '7500000020',
        anchorPosition: 20,
        count: 15,
      });
      assert.equal(singleRes.synced, 3);
      const olderHit = dispatched.find((d) => d.msgId === '7500000019');
      const latestHit = dispatched.find((d) => d.msgId === '7500000050');
      assert.equal(olderHit?.triggerCognition, false, 'Older anchor lookback must pass triggerCognition: false');
      assert.equal(latestHit?.triggerCognition, undefined);

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('2. checkFreshnessBeforeSend detects new peer & self messages after afterMsgId', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'lark-ops-freshness-'));
    try {
      const db = new SpyDb(':memory:');
      const bus = new EventBus();
      const triggers = defaultTriggersConfig();
      const t0 = 1_760_000_100_000;

      let liveHistory: LarkChatOpsHistoryMessage[] = [
        {
          msg_id: '7600000001',
          chat_id: '7422334455',
          from_id: '55667788',
          content: '今天下午能发灰度吗？',
          position: 20,
          scope: 'all',
          anchor: '',
          msg_type_name: 'text',
        },
      ];

      const mockClient: LarkChatOpsClient = {
        async me() {
          return { account: 'test_fresh', region: 'feishu', hasLogin: true, userId: '9990001' };
        },
        async send(chatId) {
          return { chatId, messageId: '880010' };
        },
        async reply(chatId) {
          return { chatId, messageId: '880011' };
        },
        async recall() {},
        async chats() {
          return [{ chatId: '7422334455', name: '李明', type: 1, lastPosition: 20 }];
        },
        async history() {
          return liveHistory;
        },
        async messages() {
          return [];
        },
        async *listen() {},
      };

      const mirror = new FeishuMirrorSync({
        db,
        bus,
        cmd: { async run() { return { code: 0, stdout: '', stderr: '' }; } },
        triggers,
        now: () => t0,
      });

      const sensor = new LarkChatOpsSensor({
        db,
        bus,
        stateDir: tmp,
        account: 'test_fresh',
        clientFactory: () => mockClient,
        onInboundEvent: async ({ chatMeta, raw, direction }) => {
          await mirror.ingestMessage(raw, chatMeta, {
            triggerCognition: false,
            forceIsSelf: direction === 'out',
          });
        },
        now: () => t0,
      });

      await sensor.checkLogin();
      await sensor.refreshChatCache();

      // Case 2a: No messages after anchor 7600000001 -> fresh: true
      const checkClean = await sensor.checkFreshnessBeforeSend('lark:7422334455', {
        afterMsgId: '7600000001',
        sinceTs: t0,
      });
      assert.equal(checkClean.fresh, true);
      assert.equal(checkClean.conflictingMessages.length, 0);

      // Case 2b: Peer sends a follow-up + user also sent a reply from mobile Feishu!
      liveHistory = [
        ...liveHistory,
        {
          msg_id: '7600000002',
          chat_id: '7422334455',
          from_id: '55667788',
          content: '抱歉刚确认了下，今天封网改明天发吧',
          position: 21,
          scope: 'all',
          anchor: '',
          msg_type_name: 'text',
        },
        {
          msg_id: '7600000003',
          chat_id: '7422334455',
          from_id: '9990001',
          content: '好的收到，那排明天上午',
          position: 22,
          scope: 'all',
          anchor: '',
          msg_type_name: 'text',
        },
      ];

      const checkConflict = await sensor.checkFreshnessBeforeSend('lark:7422334455', {
        afterMsgId: '7600000001',
        sinceTs: t0,
      });
      assert.equal(checkConflict.fresh, false);
      assert.equal(checkConflict.conflictingMessages.length, 2);
      assert.deepEqual(
        checkConflict.conflictingMessages.map((m) => ({
          msgId: m.msgId,
          senderName: m.senderName,
          isSelf: m.isSelf,
          position: m.position,
        })),
        [
          { msgId: '7600000002', senderName: '李明', isSelf: false, position: 21 },
          { msgId: '7600000003', senderName: '我', isSelf: true, position: 22 },
        ],
      );

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('3. downloadImageAttachment resolves numeric (chatId, messageId), calls client.download, and caches bytes', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'lark-ops-img-'));
    try {
      const db = new SpyDb(':memory:');
      const bus = new EventBus();
      const imageKey = 'img_v3_02ab_encrypted_test_9988';

      db.upsertSession(
        {
          session_key: 'lark:7433445566',
          kind: 'lark',
          subkind: 'group',
          title: '线上排障群',
        },
        1_760_000_200_000,
      );
      db.upsertSessionMessage({
        session_key: 'lark:7433445566',
        ext_id: '7611223344',
        role: 'peer',
        sender_id: '66778899',
        sender_name: '王工',
        content: `[图片: ${imageKey}] 报错截图如下`,
        rich_meta: { image_keys: [imageKey] },
        created_at: 1_760_000_200_000,
      });

      const foundNumeric = db.findNumericMessageByImageKey(imageKey);
      assert.deepEqual(foundNumeric, {
        chatId: '7433445566',
        messageId: '7611223344',
      });

      const downloadCalls: Array<{ messageId: string; output: string; chatId?: string; key?: string }> = [];
      const mockClient: LarkChatOpsClient = {
        async me() {
          return { account: 'test_img', region: 'feishu', hasLogin: true, userId: '9990001' };
        },
        async send(chatId) {
          return { chatId, messageId: '1' };
        },
        async reply(chatId) {
          return { chatId, messageId: '2' };
        },
        async recall() {},
        async chats() {
          return [];
        },
        async history() {
          return [];
        },
        async messages() {
          return [];
        },
        async download(messageId, output, options) {
          downloadCalls.push({
            messageId,
            output,
            chatId: options?.chatId,
            key: options?.key,
          });
          writeFileSync(output, SAMPLE_PNG_BYTES);
        },
        async *listen() {},
      };

      const sensor = new LarkChatOpsSensor({
        db,
        bus,
        stateDir: tmp,
        account: 'test_img',
        clientFactory: () => mockClient,
      });
      await sensor.checkLogin();

      // First call resolves numeric chatId + messageId from SpyDb and downloads via lark-chat-ops
      const dl1 = await sensor.downloadImageAttachment(imageKey);
      assert.ok(dl1, 'downloadImageAttachment must return downloaded image');
      assert.equal(dl1.mime, 'image/png');
      assert.deepEqual(dl1.bytes, SAMPLE_PNG_BYTES);
      assert.equal(downloadCalls.length, 1);
      assert.equal(downloadCalls[0]?.messageId, '7611223344');
      assert.equal(downloadCalls[0]?.chatId, '7433445566');
      assert.equal(downloadCalls[0]?.key, imageKey);

      // Second call hits `<stateDir>/media/` cache directly without invoking `client.download` again
      const dl2 = await sensor.downloadImageAttachment(imageKey);
      assert.ok(dl2);
      assert.deepEqual(dl2.bytes, SAMPLE_PNG_BYTES);
      assert.equal(downloadCalls.length, 1, 'Cached media file must prevent duplicate client.download');

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4. AccountLock transitions state to lock_conflict and forceReleaseLockAndReconnect recovers cleanly', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'lark-ops-lock-'));
    try {
      const db = new SpyDb(':memory:');
      const bus = new EventBus();
      const homeDir = join(tmp, 'lark-chat-home');
      const accountDir = join(homeDir, 'accounts', 'test_lock');
      mkdirSync(accountDir, { recursive: true });
      const staleLockFile = join(accountDir, 'listen.lock');
      writeFileSync(staleLockFile, '43210\n', 'utf8');

      let shouldThrowLock = true;
      const observedStates: string[] = [];

      const mockClient: LarkChatOpsClient = {
        async me() {
          return { account: 'test_lock', region: 'feishu', hasLogin: true, userId: '9990001' };
        },
        async send(chatId) {
          return { chatId, messageId: '1' };
        },
        async reply(chatId) {
          return { chatId, messageId: '2' };
        },
        async recall() {},
        async chats() {
          return [{ chatId: '7455667788', name: '张工', type: 1, lastPosition: 3 }];
        },
        async history() {
          return [];
        },
        async messages() {
          return [];
        },
        async *listen(opts) {
          if (shouldThrowLock) {
            throw new Error('该账号已有监听进程 (AccountLock pid=43210)');
          }
          await new Promise<void>((resolve) => {
            if (opts?.signal?.aborted) {
              resolve();
              return;
            }
            opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          const noop: LarkChatOpsMessageEvent[] = [];
          yield* noop;
        },
      };

      let reachedLockConflict!: () => void;
      const lockConflictPromise = new Promise<void>((r) => {
        reachedLockConflict = r;
      });

      const sensor = new LarkChatOpsSensor({
        db,
        bus,
        stateDir: tmp,
        homeDir,
        account: 'test_lock',
        reconnectBaseMs: 5_000,
        loginPollIntervalMs: 5_000,
        clientFactory: () => mockClient,
        onStatusChanged: (st) => {
          observedStates.push(st.state);
          if (st.state === 'lock_conflict') {
            reachedLockConflict();
          }
        },
      });

      await sensor.start();
      await lockConflictPromise;

      const conflictStatus = sensor.getStatus();
      assert.equal(conflictStatus.state, 'lock_conflict');
      assert.equal(conflictStatus.lockConflictPid, 43210);
      assert.match(conflictStatus.lastError ?? '', /已有监听进程|AccountLock/);
      assert.equal(existsSync(staleLockFile), true);

      // Now simulate lock release via forceReleaseLockAndReconnect()
      shouldThrowLock = false;
      const recoveredStatus = await sensor.forceReleaseLockAndReconnect();

      assert.equal(existsSync(staleLockFile), false, 'Stale .lock file under homeDir must be cleaned');
      assert.equal(recoveredStatus.state, 'connected');
      assert.equal(recoveredStatus.lockConflictPid, null);

      await sensor.stop();
      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('5. purgeLegacyOcLarkData wipes lark:oc_* rows while preserving numeric rows, buildFeishuAppLink & outbound P2P name resolution', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'lark-ops-purge-'));
    try {
      const db = new SpyDb(':memory:');
      const bus = new EventBus();
      const triggers = defaultTriggersConfig();
      const ts = 1_760_000_300_000;

      // Seed both legacy `lark:oc_*` duplicates AND canonical numeric `lark:74*` rows
      db.upsertSession(
        {
          session_key: 'lark:oc_legacy_dup',
          kind: 'lark',
          subkind: 'p2p',
          title: '陈晨',
        },
        ts,
      );
      db.upsertSessionMessage({
        session_key: 'lark:oc_legacy_dup',
        ext_id: 'om_legacy_1',
        role: 'peer',
        content: '旧双写消息',
        created_at: ts,
      });
      db.pushChannelRingMessage({
        channel_key: 'lark:oc_legacy_dup',
        ext_id: 'om_legacy_1',
        content: '旧双写消息',
        is_self: false,
        is_at_me: false,
        reply_to_ext_id: null,
        created_at: ts,
      });
      db.upsertMatter({
        id: 'matter_legacy_oc',
        origin_session_key: 'lark:oc_legacy_dup',
        origin_title: '陈晨',
        anchor_msg_id: 'om_legacy_1',
        sender_id: 'ou_1',
        sender_name: '陈晨',
        is_vip: false,
        kind: 'reply',
        category: 'fact',
        priority: 'briefing',
        status: 'pending_approval',
        delegation_tier_applied: 'approve',
        redline_reasons: [],
        countdown_ends_at: null,
        title: '旧事项',
        judgment: '',
        confidence: 0.8,
        draft_text: '草稿',
        original_draft_text: '草稿',
        evidence: [],
        follow_up_plan: [],
        excluded_memory_ids: [],
        recommended_action: 'reply',
        investigation_goal: null,
        investigation_repos: [],
        investigation_report: null,
        is_task: false,
        task_stage: null,
        task_steps: [],
        task_unread_count: 0,
        external_task_id: null,
        external_task_url: null,
        autopilot_mode: null,
        autopilot_blocker: null,
        autopilot_timeline: [],
        ppe_env: null,
        chain: [],
        scope_Dynamic_chips: [],
        ops: [],
        payload_sha: 'sha1',
        ledger_id: null,
        can_undo: false,
        seen_in_origin_at: null,
        seen_in_chief_at: null,
        resolved_via: null,
        turn_id: null,
        feishu_msg_id: null,
        updated_at: ts,
        created_at: ts,
      });
      db.setCursor('mirror:chat:oc_legacy_dup', 'om_legacy_1', ts);

      // Canonical numeric session `lark:7488112233`
      db.upsertSession(
        {
          session_key: 'lark:7488112233',
          kind: 'lark',
          subkind: 'p2p',
          title: '私聊 · ..2233',
        },
        ts,
      );
      db.upsertSessionMessage({
        session_key: 'lark:7488112233',
        ext_id: '7688112233',
        role: 'peer',
        content: '单源数字会话消息',
        created_at: ts,
      });
      db.pushChannelRingMessage({
        channel_key: 'lark:7488112233',
        ext_id: '7688112233',
        content: '单源数字会话消息',
        is_self: false,
        is_at_me: false,
        reply_to_ext_id: null,
        created_at: ts,
      });
      db.setCursor('lark_chat_ops:pos:7488112233', '8', ts);

      const purgeRes = db.purgeLegacyOcLarkData();
      assert.equal(purgeRes.deletedSessions, 1);
      assert.equal(db.getSession('lark:oc_legacy_dup'), null);
      assert.equal(db.listSessionMessages('lark:oc_legacy_dup', 10).length, 0);
      assert.equal(db.listChannelRingMessages('lark:oc_legacy_dup', 10).length, 0);
      assert.equal(db.getMatter('matter_legacy_oc'), null);
      assert.equal(db.getCursor('mirror:chat:oc_legacy_dup'), null);

      // Numeric rows are 100% preserved
      assert.ok(db.getSession('lark:7488112233'));
      assert.equal(db.listSessionMessages('lark:7488112233', 10).length, 1);
      assert.equal(db.listChannelRingMessages('lark:7488112233', 10).length, 1);
      assert.equal(db.getCursor('lark_chat_ops:pos:7488112233'), '8');

      // Verify buildFeishuAppLink uses ?chatId= for numeric IDs and ?openChatId= for oc_... IDs
      assert.equal(
        buildFeishuAppLink('7488112233'),
        'https://applink.feishu.cn/client/chat/open?chatId=7488112233',
      );
      assert.equal(
        buildFeishuAppLink('oc_abcdef123456'),
        'https://applink.feishu.cn/client/chat/open?openChatId=oc_abcdef123456',
      );

      // Verify Bug 2 fix: outbound `direction === 'out'` on unnamed P2P (`私聊 · ..2233`) resolves real colleague name!
      const mirror = new FeishuMirrorSync({
        db,
        bus,
        cmd: { async run() { return { code: 0, stdout: '', stderr: '' }; } },
        triggers,
        now: () => ts + 2_000,
      });
      const mockClient: LarkChatOpsClient = {
        async me() {
          return { account: 'test_out', region: 'feishu', hasLogin: true, userId: '9990001' };
        },
        async send(chatId) {
          return { chatId, messageId: '1' };
        },
        async reply(chatId) {
          return { chatId, messageId: '2' };
        },
        async recall() {},
        async chats() {
          // Unnamed in local Storage cache (`name: ""`)
          return [{ chatId: '7488112233', name: '', type: 1, lastPosition: 9 }];
        },
        async history() {
          return [];
        },
        async messages() {
          return [];
        },
        async *listen() {},
      };

      const nameCalls: Array<{ chatId: string; direction: string; needsChat: boolean }> = [];
      const sensor = new LarkChatOpsSensor({
        db,
        bus,
        stateDir: tmp,
        account: 'test_out',
        clientFactory: () => mockClient,
        nameResolver: async ({ chatId, direction, needsChat }) => {
          nameCalls.push({ chatId, direction, needsChat });
          return { chatName: '陈晨', chatType: 'p2p' };
        },
        onInboundEvent: async ({ chatMeta, raw, direction }) => {
          await mirror.ingestMessage(raw, chatMeta, {
            triggerCognition: false,
            forceIsSelf: direction === 'out',
          });
        },
        now: () => ts + 2_000,
      });
      await sensor.checkLogin();
      await sensor.dispatchMessageEvent({
        messageId: '7688112234',
        chatId: '7488112233',
        senderId: '9990001',
        direction: 'out',
        text: '我刚看了下日志，稍后发你结果',
        type: 'text',
        position: 9,
      });

      assert.equal(nameCalls.length, 1);
      assert.equal(nameCalls[0]?.direction, 'out');
      assert.equal(nameCalls[0]?.needsChat, true);
      assert.equal(db.getSession('lark:7488112233')?.title, '陈晨');
      assert.equal(
        db.getSession('lark:7488112233')?.external_url,
        'https://applink.feishu.cn/client/chat/open?chatId=7488112233',
      );

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('6. createSpyRuntime wires triggerCognition:false lookback without spawning clues & prefers larkChatOps image download', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'lark-ops-runtime-'));
    try {
      const runtime = createSpyRuntime({
        stateDir: tmp,
        dbPath: ':memory:',
        acquireLock: false,
        unifiedCognition: true,
        commandRunner: {
          async run() {
            return { code: 0, stdout: '{}', stderr: '' };
          },
        },
      });

      // Dispatch a historical lookback message with `triggerCognition: false` -> stored in SpyDb, ZERO new Clues!
      await runtime.larkChatOps.dispatchMessageEvent(
        {
          messageId: '7799001100',
          chatId: '7499001100',
          senderId: '88776655',
          direction: 'in',
          text: '这条是按锚点往前补拉的旧上下文，今天能上线吗？',
          type: 'text',
          position: 12,
        },
        { triggerCognition: false, advanceCursor: false },
      );

      assert.equal(
        runtime.db.findSessionMessageByExtId('lark:7499001100', '7799001100')?.content,
        '这条是按锚点往前补拉的旧上下文，今天能上线吗？',
      );
      assert.equal(
        runtime.twinV1.clues.listActiveClues().length,
        0,
        'Historical lookback with triggerCognition: false must never spawn new TwinV1 clues',
      );

      // Verify `twinV1.resolveFeishuImage` calls `larkChatOps.downloadImageAttachment` first
      let opsDownloadCalled = false;
      const origDownload = runtime.larkChatOps.downloadImageAttachment.bind(runtime.larkChatOps);
      runtime.larkChatOps.downloadImageAttachment = async (key, opts) => {
        if (key === 'img_v3_runtime_priority_key') {
          opsDownloadCalled = true;
          assert.equal(opts?.messageId, '7799001100');
          return {
            filePath: join(tmp, 'media', 'img_v3_runtime_priority_key.png'),
            bytes: SAMPLE_PNG_BYTES,
            mime: 'image/png',
          };
        }
        return origDownload(key, opts);
      };

      const resolvedImg = await runtime.twinV1.resolveFeishuImage(
        'img_v3_runtime_priority_key',
        '7799001100',
      );
      assert.equal(opsDownloadCalled, true);
      assert.deepEqual(resolvedImg?.bytes, SAMPLE_PNG_BYTES);

      await runtime.stop();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('7. Round 2 invariants: tail history cursor gap protection & fail-closed checkFreshnessBeforeSend on RPC error', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'lark-ops-r2-'));
    try {
      const db = new SpyDb(':memory:');
      const bus = new EventBus();
      const triggers = defaultTriggersConfig();
      const t0 = 1_760_000_500_000;

      // Cursor is at position 10 before offline burst of 35 messages (positions 11..45)
      db.setCursor('lark_chat_ops:pos:7466778899', '10', t0);

      let shouldThrowHistory = false;
      const historyRequests: Array<{ start?: number; count?: number }> = [];

      const mockClient: LarkChatOpsClient = {
        async me() {
          return { account: 'test_r2', region: 'feishu', hasLogin: true, userId: '9990001' };
        },
        async send(chatId) {
          return { chatId, messageId: '1' };
        },
        async reply(chatId) {
          return { chatId, messageId: '2' };
        },
        async recall() {},
        async chats() {
          return [{ chatId: '7466778899', name: '核心架构群', type: 2, lastPosition: 10 }];
        },
        async history(chatId, options) {
          historyRequests.push({ start: options?.start, count: options?.count });
          if (shouldThrowHistory) {
            throw new Error('larkx history RPC timeout');
          }
          if (options?.start === 11) {
            // Contiguous catch-up from prevPos + 1 = 11
            return [
              {
                msg_id: '7800000011',
                chat_id: chatId,
                from_id: '22334455',
                content: '断连期间第 11 条消息（未丢失）',
                position: 11,
                scope: 'all',
                anchor: '',
                msg_type_name: 'text',
              },
              {
                msg_id: '7800000045',
                chat_id: chatId,
                from_id: '22334455',
                content: '断连期间第 45 条消息',
                position: 45,
                scope: 'all',
                anchor: '',
                msg_type_name: 'text',
              },
            ];
          }
          // Tail-only fetch (`{ count }`) returns positions 44..45 (gap 11..43 vs prevPos=10!)
          return [
            {
              msg_id: '7800000044',
              chat_id: chatId,
              from_id: '22334455',
              content: '尾部第 44 条消息',
              position: 44,
              scope: 'all',
              anchor: '',
              msg_type_name: 'text',
            },
            {
              msg_id: '7800000045',
              chat_id: chatId,
              from_id: '22334455',
              content: '尾部第 45 条消息',
              position: 45,
              scope: 'all',
              anchor: '',
              msg_type_name: 'text',
            },
          ];
        },
        async messages() {
          return [];
        },
        async *listen() {},
      };

      const mirror = new FeishuMirrorSync({
        db,
        bus,
        cmd: { async run() { return { code: 0, stdout: '', stderr: '' }; } },
        triggers,
        now: () => t0 + 1_000,
      });

      const sensor = new LarkChatOpsSensor({
        db,
        bus,
        stateDir: tmp,
        account: 'test_r2',
        clientFactory: () => mockClient,
        onInboundEvent: async ({ chatMeta, raw, direction }) => {
          await mirror.ingestMessage(raw, chatMeta, {
            triggerCognition: false,
            forceIsSelf: direction === 'out',
          });
        },
        now: () => t0 + 1_000,
      });
      await sensor.checkLogin();

      // 7a: Tail-only `syncSingleChatHistory` with gap (`minFetchedPosition = 44 > prevPos + 1 = 11`) MUST NOT jump cursor!
      await sensor.syncSingleChatHistory('lark:7466778899', { count: 2 });
      assert.equal(
        db.getCursor('lark_chat_ops:pos:7466778899'),
        '10',
        'syncSingleChatHistory must preserve prevPos=10 when minFetchedPosition (44) > prevPos + 1 (11)',
      );

      // 7b: Tail-only `checkFreshnessBeforeSend` with gap ALSO preserves prevPos=10!
      const gapFresh = await sensor.checkFreshnessBeforeSend('lark:7466778899', {
        afterMsgId: '7800000010',
        sinceTs: t0,
      });
      assert.equal(gapFresh.fresh, false);
      assert.equal(db.getCursor('lark_chat_ops:pos:7466778899'), '10');

      // 7c: Subsequent `syncRecentChatsFromServer` queries `start: 11` and recovers message 11, then advances cursor!
      const syncRes = await sensor.syncRecentChatsFromServer({ maxChats: 5, perChatCount: 20 });
      assert.equal(syncRes.newMessages, 1); // 44 & 45 already deduped, 11 newly recovered!
      assert.ok(historyRequests.some((r) => r.start === 11));
      assert.ok(db.findSessionMessageByExtId('lark:7466778899', '7800000011'));
      assert.equal(db.getCursor('lark_chat_ops:pos:7466778899'), '45');

      // 7d: Fail-closed `checkFreshnessBeforeSend` when `client.history()` throws
      shouldThrowHistory = true;
      const failClosed = await sensor.checkFreshnessBeforeSend('lark:7466778899', {
        afterMsgId: '7800000045',
      });
      assert.equal(failClosed.fresh, false, 'RPC failure during pre-send check must fail closed');
      assert.equal(failClosed.conflictingMessages.length, 1);
      assert.equal(failClosed.conflictingMessages[0]?.msgId, 'err_freshness_unavailable');
      assert.equal(failClosed.conflictingMessages[0]?.senderName, '系统安全拦截');

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
