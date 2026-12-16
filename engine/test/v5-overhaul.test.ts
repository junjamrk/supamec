import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { EventBus } from '../src/bus.js';
import { CardStore } from '../src/cards.js';
import { defaultReposConfig, defaultTriggersConfig } from '../src/config.js';
import { SpyDb } from '../src/db.js';
import { DelegationEngine } from '../src/delegation.js';
import { ActionExecutor } from '../src/execute.js';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { isAutomatedSystemNotification, PerceptionFunnel } from '../src/funnel.js';
import {
  checkMemoryWriteGate,
  extractRoutesFromSource,
  isBoilerplateRepoFile,
  KnowledgeEngine,
  normalizeGitRepoKey,
  scoreRepoFile,
  stripLeadingYamlFrontmatter,
} from '../src/knowledge.js';
import { SpyLogger } from '../src/logger.js';
import { MemoryManager } from '../src/memory.js';
import { EngineeringPulseService } from '../src/pulse.js';
import { AttentionEngine } from '../src/attention.js';
import { AutonomyEngine } from '../src/autonomy.js';
import { selectAdaptiveEffort } from '../src/runner/app-server.js';
import { createSpyServer } from '../src/server.js';
import { SentinelShimManager, TwinAgent } from '../src/twin.js';
import {
  cleanupPollutedCodexSessions,
  ensureIsolatedCodexHome,
} from '../src/runner/codex-isolation.js';
import {
  extractImageKeysFromFeishuPayload,
  FeishuMirrorSync,
} from '../src/sensors/feishu-sync.js';
import {
  LarkChatOpsSensor,
  type LarkChatOpsClient,
  type LarkChatOpsMessageEvent,
} from '../src/sensors/lark-chat-ops.js';
import {
  buildVolcSaucAudioChunkFrame,
  buildVolcSaucFullClientRequest,
  parseVolcSaucServerFrame,
} from '../src/voice/asr-pipeline.js';
import { FeishuMinutesPipeline } from '../src/voice/feishu-minutes.js';
import type { CommandRunner, KnowledgeProgressEvent } from '../src/types.js';

describe('SupaMec v5 Overhaul Verification', () => {
  it('1. Isolates CODEX_HOME (auth.json/config.toml only) and surgically cleans polluted ~/.codex/sessions/', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'v5-codex-iso-'));
    try {
      const fakeUserCodex = join(tmp, 'user-codex');
      const fakeStateDir = join(tmp, 'spy-state');
      mkdirSync(join(fakeUserCodex, 'sessions', '2026', '11', '29'), { recursive: true });
      writeFileSync(join(fakeUserCodex, 'auth.json'), '{"tokens":{"access_token":"ok"}}', 'utf8');
      writeFileSync(join(fakeUserCodex, 'config.toml'), 'model = "gpt-5"\n', 'utf8');

      // Write 1 real user project session and 2 polluted supamec sessions
      const realSession = join(fakeUserCodex, 'sessions', '2026', '11', '29', 'rollout-real.jsonl');
      const polluted1 = join(fakeUserCodex, 'sessions', '2026', '11', '29', 'rollout-spy-1.jsonl');
      const polluted2 = join(fakeUserCodex, 'sessions', '2026', '11', '29', 'rollout-spy-2.jsonl');
      writeFileSync(
        realSession,
        '{"type":"session_meta","payload":{"id":"real-1","cwd":"/Users/bytedance/Documents/my-work-repo"}}\n{"type":"user_message","text":"Fix bug in checkout"}\n',
        'utf8',
      );
      writeFileSync(
        polluted1,
        '{"type":"session_meta","payload":{"id":"spy-1","cwd":"/Users/bytedance/.supamec/ctx/twin-ws"}}\n',
        'utf8',
      );
      writeFileSync(
        polluted2,
        '{"type":"event","text":"<environment_context><cwd>/Users/bytedance/.supamec/ctx</cwd></environment_context>"}\n',
        'utf8',
      );

      // Verify isolated CODEX_HOME symlinks ONLY auth.json and materializes an isolated 0600 config.toml (NEVER sessions/ or config.toml symlink)
      const iso = ensureIsolatedCodexHome({
        stateDir: fakeStateDir,
        sourceCodexHomeDir: fakeUserCodex,
      });
      assert.ok(lstatSync(join(iso.codexHomeDir, 'auth.json')).isSymbolicLink());
      const cfgStat = lstatSync(join(iso.codexHomeDir, 'config.toml'));
      assert.equal(cfgStat.isSymbolicLink(), false);
      assert.equal(cfgStat.isFile(), true);
      assert.equal(cfgStat.mode & 0o777, 0o600);
      const cfgText = readFileSync(join(iso.codexHomeDir, 'config.toml'), 'utf8');
      assert.match(cfgText, /memories\s*=\s*false/);
      assert.match(cfgText, /generate_memories\s*=\s*false/);
      assert.match(cfgText, /use_memories\s*=\s*false/);
      assert.equal(lstatSync(join(iso.codexHomeDir, 'sessions')).isSymbolicLink(), false);
      assert.deepEqual(iso.linkedFiles, ['auth.json']);

      // Seed a legacy `local_codex` row + a real `twin_worktree` row in SpyDb
      const db = new SpyDb(':memory:');
      const now = Date.now();
      db.upsertSession(
        { session_key: 'codex:old-1', kind: 'codex', subkind: 'local_codex', title: 'Old History' },
        now,
      );
      db.upsertSession(
        { session_key: 'codex:wt_1', kind: 'codex', subkind: 'twin_worktree', title: 'Isolated Worktree Fix' },
        now,
      );

      // Dry-run matches 2 files + 1 DB session without deleting anything
      const dry = cleanupPollutedCodexSessions({ sourceCodexHomeDir: fakeUserCodex, db, dryRun: true });
      assert.equal(dry.matchedFiles, 2);
      assert.equal(dry.deletedFiles, 0);
      assert.equal(dry.deletedDbSessions, 1);
      assert.ok(existsSync(polluted1));

      // Real run deletes ONLY the 2 polluted files and 1 `local_codex` row, preserving realSession & worktree!
      const clean = cleanupPollutedCodexSessions({ sourceCodexHomeDir: fakeUserCodex, db, dryRun: false });
      assert.equal(clean.deletedFiles, 2);
      assert.equal(clean.deletedDbSessions, 1);
      assert.ok(existsSync(realSession), 'Real user Codex session MUST NOT be deleted');
      assert.equal(existsSync(polluted1), false);
      assert.equal(existsSync(polluted2), false);
      assert.equal(db.getSession('codex:old-1'), null);
      assert.ok(db.getSession('codex:wt_1'), 'Worktree session MUST be preserved');
      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('2. Enforces 1-Conversation-1-Card, instant self-echo auto-clear, and @byted/lark-chat-ops transport routing', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'v5-single-card-'));
    try {
      const db = new SpyDb(':memory:');
      const bus = new EventBus();
      const triggers = defaultTriggersConfig();
      const repos = defaultReposConfig();
      const cards = new CardStore(db, bus, { triggers });
      const executor = new ActionExecutor({ db, cards, bus, triggers, repos, stateDir: tmp });
      const delegation = new DelegationEngine({ db, bus, executor, triggers });

      const sessionKey = 'lark:oc_gaoyan';
      const baseTs = Date.now() - 10_000;
      db.upsertSession(
        {
          session_key: sessionKey,
          kind: 'lark',
          subkind: 'p2p',
          title: '高岩',
          metadata: { chat_id: 'oc_gaoyan', numeric_chat_id: '761234567890' },
        },
        baseTs,
      );

      // Message 1 -> creates Matter #1
      const m1 = await delegation.createOrUpdateMatter({
        origin_session_key: sessionKey,
        origin_title: '高岩',
        anchor_msg_id: '770000001',
        sender_name: '高岩',
        kind: 'reply',
        category: 'fact',
        title: '回复 高岩：进度对齐',
        judgment: '询问接口上线时间',
        draft_text: '预计今晚发测试环境。',
        force_approve: true,
      });

      // Message 2 in SAME DM -> MUST evolve Matter #1 IN PLACE (same id, still only 1 open matter!)
      const m2 = await delegation.createOrUpdateMatter({
        origin_session_key: sessionKey,
        origin_title: '高岩',
        anchor_msg_id: '770000002',
        sender_name: '高岩',
        kind: 'reply',
        category: 'fact',
        title: '回复 高岩：进度与联调时间',
        judgment: '追问明天上午能否联调',
        draft_text: '预计今晚发测试环境，明天上午 10 点可以联调。',
        force_approve: true,
      });

      assert.equal(m2.matter.id, m1.matter.id, 'Second message in same DM MUST reuse canonical Matter ID');
      assert.equal(db.listOpenMatters(50).filter((x) => x.origin_session_key === sessionKey).length, 1);

      // Wire mock @byted/lark-chat-ops client for live send, recall, and direction='out' self-echo!
      const sentCalls: Array<{ chatId: string; msgId?: string; text: string }> = [];
      const recalledIds: string[] = [];
      const mockClient: LarkChatOpsClient = {
        async me() {
          return { account: 'work', region: 'feishu', hasLogin: true, userId: '9990001' };
        },
        async send(chatId, content) {
          const text = typeof content === 'string' ? content : content.text;
          sentCalls.push({ chatId, text });
          return { chatId, messageId: '880000001' };
        },
        async reply(chatId, messageId, content) {
          const text = typeof content === 'string' ? content : content.text;
          sentCalls.push({ chatId, msgId: messageId, text });
          return { chatId, messageId: '880000002' };
        },
        async recall(messageId) {
          recalledIds.push(messageId);
        },
        async chats() {
          return [{ chatId: '761234567890', name: '高岩', type: 1, lastPosition: 10 }];
        },
        async history() {
          return [];
        },
        async messages() {
          return [];
        },
        async *listen() {
          // noop generator
        },
      };

      const funnel = new PerceptionFunnel({ db, bus, cmd: { async run() { return { code: 0, stdout: '', stderr: '' }; } }, burstWindowMs: 5000 });
      const mirror = new FeishuMirrorSync({
        db,
        bus,
        cmd: { async run() { return { code: 0, stdout: '', stderr: '' }; } },
        triggers,
        funnel,
        onSelfMessage: (sess, raw) => {
          funnel.cancelPendingForChannel(sess.session_key);
          delegation.resolveMattersExternally(sess.session_key, { selfMsgTs: raw.create_time });
        },
      });
      const chatOps = new LarkChatOpsSensor({
        db,
        bus,
        stateDir: tmp,
        clientFactory: () => mockClient,
        onInboundEvent: async ({ chatMeta, raw, direction }) => {
          await mirror.ingestMessage(raw, chatMeta, {
            triggerCognition: false,
            forceIsSelf: direction === 'out',
          });
        },
      });
      await chatOps.checkLogin();
      executor.setPersonalChatTransport(chatOps);

      // Test 2a: Personal transport handles numeric reply + recall
      const replyReceipt = await chatOps.replyText('761234567890', '770000002', '好的明天联调');
      assert.equal(replyReceipt.messageId, '880000002');
      await chatOps.recallMessage('880000002');
      assert.deepEqual(recalledIds, ['880000002']);

      // Test 2b: Real-time direction='out' self-echo IMMEDIATELY auto-clears open Matter in `lark:oc_gaoyan`!
      const selfEcho: LarkChatOpsMessageEvent = {
        messageId: '770000099',
        chatId: '761234567890',
        senderId: '9990001',
        direction: 'out',
        text: '我刚已经自己回复高岩了',
        type: 'text',
        position: 11,
      };
      await chatOps.dispatchMessageEvent(selfEcho);

      const afterEcho = db.getMatter(m1.matter.id);
      assert.equal(afterEcho?.status, 'dismissed');
      assert.equal(afterEcho?.resolved_via, 'human_replied_in_feishu');
      assert.equal(db.listOpenMatters(50).length, 0);

      funnel.dispose();
      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('3. GBrain Memory: opt-in repo discovery, SSE progress, FTS5/RRF scope isolation, Write Gate & auto_repo block', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'v5-gbrain-'));
    try {
      const db = new SpyDb(':memory:');
      const bus = new EventBus();
      const memory = new MemoryManager({ stateDir: tmp });

      // Create two local fake Git repos: one work (`code.byted.org`) and one personal (`github.com/me/autotrader`)
      const workRepo = join(tmp, 'repos', 'payment-gateway');
      const personalRepo = join(tmp, 'repos', 'autotrader');
      mkdirSync(join(workRepo, '.git'), { recursive: true });
      mkdirSync(join(workRepo, 'src'), { recursive: true });
      writeFileSync(join(workRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      writeFileSync(
        join(workRepo, '.git', 'config'),
        '[remote "origin"]\n\turl = git@code.byted.org:ecom/payment-gateway.git\n',
        'utf8',
      );
      writeFileSync(
        join(workRepo, 'src', 'retry.ts'),
        'export function retryCallbackOrder(orderId: string) { /* timeout threshold 3500ms */ return orderId; }\n',
        'utf8',
      );

      mkdirSync(join(personalRepo, '.git'), { recursive: true });
      mkdirSync(join(personalRepo, 'src'), { recursive: true });
      writeFileSync(join(personalRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      writeFileSync(
        join(personalRepo, '.git', 'config'),
        '[remote "origin"]\n\turl = https://github.com/me/autotrader.git\n',
        'utf8',
      );
      writeFileSync(
        join(personalRepo, 'src', 'strategy.ts'),
        'export function retryCallbackOrder(symbol: string) { /* personal quant strategy */ return symbol; }\n',
        'utf8',
      );

      const knowledge = new KnowledgeEngine({ stateDir: tmp, db, bus, memory });

      // 3a. Write Gate blocks untrusted external mutations on protected files & user_confirmed facts
      const blockedFile = checkMemoryWriteGate({ targetFile: 'SOUL.md', trustTier: 'external_untrusted' });
      assert.equal(blockedFile.allowed, false);
      const blockedFact = checkMemoryWriteGate({
        trustTier: 'external_untrusted',
        existingTrustTier: 'user_confirmed',
      });
      assert.equal(blockedFact.allowed, false);
      assert.equal(checkMemoryWriteGate({ targetFile: 'SOUL.md', trustTier: 'user_confirmed' }).allowed, true);

      // 3b. `enqueueAutoIngest` strictly refuses `auto_repo`
      const blockedAutoRepo = await knowledge.enqueueAutoIngest({
        input: personalRepo,
        origin_mode: 'auto_repo',
        category: 'project',
      });
      assert.equal(blockedAutoRepo, null);

      // 3c. `pulse.refresh()` does NOT auto-learn repos by default
      const autoCandidates: string[] = [];
      const pulse = new EngineeringPulseService({
        db,
        bus,
        memory,
        cmd: { async run() { return { code: 0, stdout: 'main', stderr: '' }; } },
        scanRoots: [join(tmp, 'repos')],
        browserHistorySources: [],
        onAutoLearnCandidate: (c) => autoCandidates.push(`${c.origin_mode}:${c.input}`),
      });
      await pulse.refresh();
      assert.equal(autoCandidates.some((x) => x.startsWith('auto_repo:')), false);

      // 3d. Read-only discovery classifies `work` vs `personal` without ingesting anything
      const candidates = knowledge.discoverLocalRepoCandidates({ scanRoots: [join(tmp, 'repos')] });
      assert.equal(candidates.length, 2);
      const workCand = candidates.find((c) => c.name === 'payment-gateway');
      const persCand = candidates.find((c) => c.name === 'autotrader');
      assert.equal(workCand?.suggested_scope, 'work');
      assert.equal(persCand?.suggested_scope, 'personal');
      assert.equal(db.listKnowledgeSources().length, 0, 'Discovery MUST be strictly read-only');

      // 3e. Explicit opt-in learning emits SSE progress stages and writes GBrain two-zone wiki + facts!
      const progressEvents: KnowledgeProgressEvent[] = [];
      bus.subscribe((ev) => {
        if (ev.type === 'knowledge.progress') progressEvents.push(ev.progress);
      });
      const learned = await knowledge.learnApprovedRepos([workRepo], { scope: 'work' });
      assert.equal(learned.ok, true);
      assert.ok(progressEvents.some((p) => p.stage === 'scanning'));
      assert.ok(progressEvents.some((p) => p.stage === 'indexing'));
      assert.ok(progressEvents.some((p) => p.stage === 'distilling'));
      assert.ok(progressEvents.some((p) => p.stage === 'linking'));
      assert.ok(progressEvents.some((p) => p.stage === 'done' && p.percent === 100));

      const srcId = learned.results[0]!.source_id!;
      const detail = knowledge.getSourceDetail(srcId)!;
      assert.ok(detail.wikiMarkdown.includes('## Compiled Truth'));
      assert.ok(detail.wikiMarkdown.includes('<!-- timeline -->'));
      assert.equal(db.listKnowledgeFacts(srcId).length, 1);

      // Also ingest personal repo with `scope: 'personal'` and verify default `'work'` search NEVER leaks it!
      await knowledge.learnApprovedRepos([personalRepo], { scope: 'personal' });
      const workHits = knowledge.searchNodes('retryCallbackOrder', 10);
      assert.ok(workHits.length > 0);
      for (const hit of workHits) {
        const s = db.getKnowledgeSource(hit.source_id!);
        assert.equal(s?.scope, 'work', 'Default work retrieval MUST isolate personal repos');
      }

      // 3f. `cleanupUnapprovedAutoRepos()` purges legacy auto_repo personal entries
      const legacyPers = db.upsertKnowledgeSource({
        id: 'ks_legacy_pers',
        slug: 'autotrader-legacy',
        title: 'autotrader',
        source_kind: 'local_code',
        origin_input: personalRepo,
        local_path: personalRepo,
        summary: 'legacy auto repo',
        tags: [],
        wiki_links: [],
        source_file_path: '',
        tree_file_path: '',
        wiki_file_path: '',
        node_count: 0,
        ingested_via: 'deterministic_parser',
        origin_mode: 'auto_repo',
        category: 'project',
        created_at: Date.now(),
        updated_at: Date.now(),
      });
      const purged = knowledge.cleanupUnapprovedAutoRepos();
      assert.ok(purged.removedIds.includes(legacyPers.id));
      assert.equal(db.getKnowledgeSource(legacyPers.id), null);

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4. Voice SAUC V3 framing & Official Feishu Meeting Minutes pipeline (vc +notes & minutes +upload)', async () => {
    // 4a. Official Volcengine SAUC V3 binary frame encoder/decoder check
    const initFrame = buildVolcSaucFullClientRequest({ hotwords: ['SupaMec', 'bytedcli'], enableSpeakerInfo: true });
    assert.equal(initFrame[0], 0x11);
    const audioFrame = buildVolcSaucAudioChunkFrame(Buffer.alloc(3200), true);
    assert.equal(audioFrame[1], 0x22);

    const mockRespPayload = gzipSync(
      Buffer.from(JSON.stringify({ result: { text: '测试中英混合 ASR', utterances: [{ definite: true }] } })),
    );
    const respHdr = Buffer.from([0x11, 0x90, 0x11, 0x00]);
    const seq = Buffer.alloc(4);
    const sz = Buffer.alloc(4);
    sz.writeUInt32BE(mockRespPayload.length, 0);
    const parsed = parseVolcSaucServerFrame(Buffer.concat([respHdr, seq, sz, mockRespPayload]));
    assert.equal(parsed?.text, '测试中英混合 ASR');
    assert.equal(parsed?.isFinal, true);

    // 4b. FeishuMinutesPipeline syncs VC meeting + uploads local audio -> GBrain memory + follow-up Matter!
    const tmp = mkdtempSync(join(tmpdir(), 'v5-minutes-'));
    try {
      const db = new SpyDb(':memory:');
      const bus = new EventBus();
      const triggers = defaultTriggersConfig();
      const repos = defaultReposConfig();
      const cards = new CardStore(db, bus, { triggers });
      const executor = new ActionExecutor({ db, cards, bus, triggers, repos, stateDir: tmp });
      const delegation = new DelegationEngine({ db, bus, executor, triggers });
      const memory = new MemoryManager({ stateDir: tmp });
      const knowledge = new KnowledgeEngine({ stateDir: tmp, db, bus, memory });

      const mockCmd: CommandRunner = {
        async run(bin, args) {
          if (bin === 'ffmpeg') return { code: 1, stdout: '', stderr: 'skip' };
          if (args[0] === 'vc' && args[1] === '+search') {
            return {
              code: 0,
              stdout: JSON.stringify({
                data: { items: [{ meeting_id: '741000111', topic: 'v5 架构评审', minute_token: 'obcn12345' }] },
              }),
              stderr: '',
            };
          }
          if (args[0] === 'vc' && args[1] === '+notes') {
            const outIdx = args.indexOf('--output-dir');
            if (outIdx >= 0 && args[outIdx + 1]) {
              writeFileSync(
                join(args[outIdx + 1]!, 'notes.md'),
                '# 会议纪要\n确定采用 Core Audio Process Tap + 飞书官方妙记。\n- 待办：我 本周五完成灰度发布验证\n',
                'utf8',
              );
            }
            return {
              code: 0,
              stdout: JSON.stringify({ data: { minute_token: 'obcn12345', url: 'https://bytedance.larkoffice.com/minutes/obcn12345' } }),
              stderr: '',
            };
          }
          if (args[0] === 'vc' && args[1] === 'meeting') {
            return {
              code: 0,
              stdout: JSON.stringify({ data: { participants: [{ user_name: '高岩' }, { user_name: '我' }] } }),
              stderr: '',
            };
          }
          if (args[0] === 'drive' && args[1] === '+upload') {
            return { code: 0, stdout: JSON.stringify({ data: { file_token: 'boxcn999' } }), stderr: '' };
          }
          if (args[0] === 'minutes' && args[1] === '+upload') {
            return {
              code: 0,
              stdout: JSON.stringify({ data: { minute_token: 'obcn99999', url: 'https://bytedance.larkoffice.com/minutes/obcn99999' } }),
              stderr: '',
            };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };

      const pipeline = new FeishuMinutesPipeline({
        db,
        bus,
        cmd: mockCmd,
        knowledge,
        delegation,
        stateDir: tmp,
      });

      const vcSync = await pipeline.syncRecentVcMeetings({ lookbackHours: 24 });
      assert.equal(vcSync.ok, true);
      assert.equal(vcSync.synced.length, 1);
      assert.equal(vcSync.synced[0]?.title, 'v5 架构评审');
      assert.deepEqual(vcSync.synced[0]?.participants, ['高岩', '我']);
      assert.ok(vcSync.synced[0]?.knowledge_source_id, 'Minutes MUST auto-ingest into GBrain memory');
      assert.ok(
        db.listOpenMatters(20).some((m) => m.kind === 'meeting_followup' && m.title.includes('v5 架构评审')),
        'Action item assigned to user MUST create meeting_followup Matter',
      );

      // Local recording upload -> official Feishu Minutes
      const fakeWav = join(tmp, 'meeting_recording.wav');
      writeFileSync(fakeWav, Buffer.alloc(16_384, 1));
      const up = await pipeline.uploadAudioToFeishuMinutes({ audioPath: fakeWav, title: '本地双轨会议录音' });
      assert.equal(up.ok, true);
      assert.equal(up.minuteToken, 'obcn99999');
      assert.ok(up.url?.includes('obcn99999'));

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('5. v5.1 Bot Filter + Live Message Transparency + Force-Process + Post-Approve Plan Execution + Memory Control', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'v51-agent-'));
    try {
      const db = new SpyDb(':memory:');
      const bus = new EventBus();
      const triggers = defaultTriggersConfig();
      const repos = defaultReposConfig();
      const cards = new CardStore(db, bus, { triggers });
      const memory = new MemoryManager({ stateDir: tmp });
      const cmdCalls: string[] = [];
      const mockCmd: CommandRunner = {
        async run(bin, args) {
          cmdCalls.push(`${bin} ${args.join(' ')}`);
          return {
            code: 0,
            stdout: JSON.stringify({ data: { message_id: `om_sent_${cmdCalls.length}` } }),
            stderr: '',
          };
        },
      };
      const executor = new ActionExecutor({ db, cards, bus, triggers, repos, runner: mockCmd, stateDir: tmp });
      const delegation = new DelegationEngine({ db, bus, executor, triggers });
      const autonomy = new AutonomyEngine({ db, bus, memory, triggers, delegation });
      const knowledge = new KnowledgeEngine({ stateDir: tmp, db, bus, memory });
      const funnel = new PerceptionFunnel({ db, bus, cmd: mockCmd });

      const executedPlans: string[] = [];
      delegation.setPlanStepRunner(async (matter, step) => {
        executedPlans.push(`${matter.id}:${step.id}:${step.kind}`);
        if (step.kind === 'create_watcher') {
          const w = autonomy.createWatcher({
            title: String(step.params?.title ?? step.label),
            origin: 'agent_followup',
            source_kind: 'feishu',
            target_chat_id: matter.origin_session_key.slice(5),
            condition_desc: step.label,
            on_match_action: 'propose_reply',
            matter_id: matter.id,
          });
          return { ok: true, note: `已开启追踪线「${w.watcher.title}」` };
        }
        return { ok: true, note: `已执行：${step.label}` };
      });

      let llmCallCount = 0;
      const mockCodex = {
        async exec() {
          llmCallCount++;
          return {
            ok: true,
            threadId: `thr_${llmCallCount}`,
            output: null,
            rawText: [
              '👻 已查证 TCC 空间上下文，需先跟息流 oncall 核实服务账号再授权。',
              '<twin_action>{"kind":"propose_matter","matter_kind":"reply","category":"sensitive","title":"确认 A 项目 TCC 接入身份","judgment":"需要向息流 oncall 核实服务账号后回复高岩","confidence":0.86,"draft_text":"项目 ID 325971 和 TCC 空间已收到，我马上跟息流 oncall 确认服务账号全名后同步你。","evidence":[{"source_type":"lark_chat","title":"高岩原消息","snippet":"确认 A 项目 TCC 接入"}],"follow_up_plan":[{"id":"ask_oncall","kind":"followup_send","label":"给息流 oncall 发核查消息","default_checked":true,"params":{"target_chat_id":"oc_xiliu","text":"帮忙确认下 325971 的 TCC 服务账号"}},{"id":"watch_gaoyan","kind":"create_watcher","label":"自动盯高岩后续回复","default_checked":true,"params":{"title":"盯高岩 TCC 后续"}},{"id":"todo_verify","kind":"create_todo","label":"创建 PPE 验证待办","default_checked":false,"params":{"title":"验证 ppe_project_a"}}]}</twin_action>',
            ].join('\n'),
          };
        },
        async resume() {
          return this.exec();
        },
      };

      const twin = new TwinAgent({
        stateDir: tmp,
        db,
        bus,
        cards,
        memory,
        codex: mockCodex,
        cmd: mockCmd,
        executor,
        delegation,
        autonomy,
        knowledge,
        funnel,
      });

      // 5a. Bot/system push notification detection & Tier 0 filtering (NEVER becomes a human DM card!)
      const botText =
        '[富文本] byteconf 配置发布(bytecycle环境) namespace: ugflow.activity.settings biz_tree_path: /pivot_test/fe_resource';
      assert.equal(isAutomatedSystemNotification(botText, '7161301661019029507', 'user', undefined), true);

      const mirror = new FeishuMirrorSync({
        db,
        bus,
        cmd: mockCmd,
        triggers,
        funnel,
        onNewPeerMessage: async (sess, msg, ctx) => {
          await twin.processIncomingLarkMessage(sess, msg, ctx);
        },
      });
      const botIngest = await mirror.ingestMessage(
        {
          message_id: '76000111222',
          chat_id: '7161301661019029507',
          chat_type: 'p2p',
          sender_id: '7161301661019029507',
          sender_type: 'user',
          text: botText,
          create_time: Date.now(),
        },
        { chat_type: 'p2p' },
        { triggerCognition: true },
      );
      assert.equal(botIngest.filteredByTier0, true, 'Bot push MUST be filtered at Tier 0');
      assert.equal(db.listOpenMatters(20).length, 0, 'Bot push MUST NOT create a reply Matter card');

      const botSignals = db.listRadarSignals({ decision: 'filtered', limit: 10 });
      assert.ok(
        botSignals.some((s) => s.reason_code === 'tier0_filtered_bot_noise'),
        'Filtered bot push MUST appear transparently in live radar_signals',
      );

      // 5b. Strict Memory Relevance: unrelated GBot memory MUST NOT leak into TCC query!
      const badMem = await knowledge.ingest({
        input: '# GBot | Telegram 群聊采集与喊单\n监控 Telegram 群聊并做虚拟货币喊单分析。',
        title: 'GBot | Telegram 群聊采集与喊单',
        origin_mode: 'manual',
        scope: 'work',
      });
      const tccRetrieval = knowledge.retrieveRelevantContext(
        '高岩 确认 A 项目 TCC 接入身份和授权范围 ppe_project_a /default/qa_did_list 群聊',
        { maxNodes: 3 },
      );
      assert.equal(
        tccRetrieval.matchedSources.some((s) => s.id === badMem.source.id),
        false,
        'Unrelated GBot memory MUST NOT match TCC query on generic word 群聊',
      );

      // 5c. In-memory HTTP Server dispatch: Force-Process skipped message + Exclude Evidence + Post-Approve Plan Execution
      const logger = new SpyLogger(join(tmp, 'logs'));
      const srv = createSpyServer({
        logger,
        db,
        cards,
        bus,
        executor,
        attention: new AttentionEngine(db, triggers),
        memory,
        twin,
        delegation,
        autonomy,
        knowledge,
        funnel,
      });

      const callApi = (
        method: string,
        urlPath: string,
        body?: Record<string, unknown>,
      ): Promise<Record<string, unknown>> =>
        new Promise((resolvePromise) => {
          const fakeSocket = new Socket();
          const req = new IncomingMessage(fakeSocket);
          req.method = method;
          req.url = urlPath;
          req.headers = { 'content-type': 'application/json' };
          const res = new ServerResponse(req);
          const chunks: Buffer[] = [];
          (res as unknown as { write: (c: unknown) => boolean }).write = (c: unknown) => {
            if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
            return true;
          };
          (res as unknown as { end: (c?: unknown) => ServerResponse }).end = (c?: unknown) => {
            if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: Record<string, unknown> = {};
            try {
              parsed = JSON.parse(text) as Record<string, unknown>;
            } catch {
              parsed = { raw: text };
            }
            resolvePromise(parsed);
            return res;
          };
          srv.server.emit('request', req, res);
          if (body !== undefined) {
            req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
          }
          req.emit('end');
        });

      const skippedSig = db.recordRadarSignal({
        source_kind: 'feishu',
        channel_key: 'lark:oc_gaoyan',
        chat_id: 'oc_gaoyan',
        ext_msg_id: 'om_gaoyan_tcc_1',
        channel_title: '高岩',
        sender_name: '高岩',
        preview: '项目 ID 325971 和 TCC 空间 ID 2828904199941232 帮忙确认下接入身份',
        decision: 'filtered',
        reason_code: 'tier0_filtered_noise',
        reason_human: '普通群聊消息，已跳过',
        created_at: Date.now(),
      });

      const forceRes = await callApi('POST', `/api/radar/${skippedSig.id}/force-process`, {});
      const forcedMatter = forceRes.matter as {
        id: string;
        follow_up_plan: Array<{ id: string; status?: string }>;
      };
      const forcedSig = forceRes.signal as { decision: string };
      assert.equal(forceRes.ok, true);
      assert.ok(forcedMatter?.id, 'force-process MUST create a pending Matter');
      assert.equal(forcedSig.decision, 'accepted', 'Signal MUST transition from filtered to accepted');
      assert.equal(executedPlans.length, 0, 'Plan steps MUST NOT run before user clicks Approve!');
      assert.equal(forcedMatter.follow_up_plan.length, 3);

      // Inject a wrong memory evidence chip and verify POST /api/matters/:id/exclude-evidence removes it + deletes source
      const matterId = forcedMatter.id;
      const curM = db.getMatter(matterId)!;
      db.upsertMatter({
        ...curM,
        evidence: [
          ...curM.evidence,
          {
            source_type: 'git',
            source_id: badMem.source.id,
            title: `记忆·${badMem.source.title}`,
            snippet: 'wrong memory',
          },
        ],
        updated_at: Date.now(),
      });
      const exRes = await callApi('POST', `/api/matters/${matterId}/exclude-evidence`, {
        source_id: badMem.source.id,
        delete_source: true,
      });
      const exMatter = exRes.matter as { evidence: Array<{ source_id?: string }> };
      assert.equal(exRes.ok, true);
      assert.equal(exRes.deleted_source, true);
      assert.equal(
        exMatter.evidence.some((e) => e.source_id === badMem.source.id),
        false,
        'Excluded memory chip MUST be removed from matter evidence',
      );
      assert.equal(db.getKnowledgeSource(badMem.source.id), null, 'delete_source=true MUST delete memory from GBrain');

      // Approve with ONLY 2 of 3 plan steps checked (skipping todo_verify!)
      const approveRes = await callApi('POST', `/api/matters/${matterId}/act`, {
        action: 'approve',
        edited_text: '收到，项目 325971 的 TCC 身份我马上跟息流 oncall 确认后发你！',
        selected_plan_step_ids: ['ask_oncall', 'watch_gaoyan'],
        via: 'web',
      });
      const approvedMatter = approveRes.matter as {
        status: string;
        draft_text: string;
        follow_up_plan: Array<{ id: string; status?: string }>;
      };
      assert.equal(approveRes.ok, true);
      assert.equal(approvedMatter.status, 'sent');
      assert.equal(
        approvedMatter.draft_text,
        '收到，项目 325971 的 TCC 身份我马上跟息流 oncall 确认后发你！',
        'approve MUST honor edited_text!',
      );
      assert.equal(executedPlans.length, 2, 'ONLY the 2 checked follow_up_plan steps MUST execute after Approve');
      assert.ok(executedPlans.some((p) => p.includes('ask_oncall:followup_send')));
      assert.ok(executedPlans.some((p) => p.includes('watch_gaoyan:create_watcher')));
      assert.ok(
        db.listLiveWatchers({ statuses: ['active'] }).some((w) => w.title.includes('盯高岩')),
        'Approved watcher step MUST create a real active LiveWatcher',
      );
      const skippedStep = approvedMatter.follow_up_plan.find((s) => s.id === 'todo_verify');
      assert.equal(skippedStep?.status, 'skipped', 'Unchecked plan step MUST remain skipped');

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('6. v5.2 Code-First Investigation (ugflow repos injected, high effort, anti-interrogation, live-chat & calendar/image guard)', async () => {
    // 6a. Technical symptom triage MUST elevate to effort=high (not low!)
    const eff = selectAdaptiveEffort({
      sessionKey: 'lark:7713846602888121376',
      prompt: 'test',
      userText: '这个是为什么，我有一个iOS能进去，安卓的都进不去息流',
      taskKind: 'triage',
    });
    assert.equal(eff.effort, 'high', 'Technical bug triage MUST run at high effort');

    // 6b. Calendar & sticker messages MUST be classified as automated/system noise
    assert.equal(isAutomatedSystemNotification('[日历] {"title":"邀请你加入会议"}'), true);
    assert.equal(isAutomatedSystemNotification('[表情包] stickerId=123'), true);

    // 6c. Prompt injects learned ugflow local_path + suppresses repetitive ungrounded questions during active chat
    const tmp = mkdtempSync(join(tmpdir(), 'v52-ugflow-'));
    try {
      const repoDir = join(tmp, 'ugflow-platform');
      mkdirSync(join(repoDir, '.git'), { recursive: true });
      writeFileSync(join(repoDir, 'README.md'), '# ugflow-platform\n息流与多机房 PPE 路由配置。\n');

      const db = new SpyDb(':memory:');
      const bus = new EventBus();
      const triggers = defaultTriggersConfig();
      const repos = defaultReposConfig();
      const cards = new CardStore(db, bus, { triggers });
      const memory = new MemoryManager({ stateDir: tmp });
      const mockCmd: CommandRunner = {
        async run() {
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };
      const executor = new ActionExecutor({ db, cards, bus, triggers, repos, runner: mockCmd, stateDir: tmp });
      const delegation = new DelegationEngine({ db, bus, executor, triggers });
      const autonomy = new AutonomyEngine({ db, bus, memory, triggers, delegation });
      const knowledge = new KnowledgeEngine({ stateDir: tmp, db, bus, memory });
      await knowledge.ingest({ input: repoDir, title: 'ugflow-platform', origin_mode: 'manual', scope: 'work' });

      const seenPrompts: string[] = [];
      const mockCodex = {
        async exec(opts: { prompt: string }) {
          seenPrompts.push(opts.prompt);
          return {
            ok: true,
            threadId: 'thr_q',
            output: null,
            rawText:
              '<twin_action>{"kind":"propose_matter","matter_kind":"reply","category":"fact","title":"确认卡在哪一步","judgment":"缺少信息","confidence":0.8,"draft_text":"你是卡在参与码输入页还是进不去剧本？","evidence":[]}</twin_action>',
          };
        },
        async resume(opts: { prompt: string }) {
          return this.exec(opts);
        },
      };

      const twin = new TwinAgent({
        stateDir: tmp,
        db,
        bus,
        cards,
        memory,
        codex: mockCodex,
        cmd: mockCmd,
        executor,
        delegation,
        autonomy,
        knowledge,
      });

      const nowTs = Date.now();
      const sess = db.upsertSession(
        { session_key: 'lark:7713846602888121376', kind: 'lark', subkind: 'p2p', title: '刘华伶' },
        nowTs,
      );
      // Seed prior messages: user ALREADY asked 2 questions & just replied 20s ago!
      db.upsertSessionMessage({
        session_key: sess.session_key,
        ext_id: 'm1',
        role: 'me',
        sender_name: '我',
        content: '你直接打开息流首页也会转圈吗？',
        rich_meta: {},
        created_at: nowTs - 90_000,
      });
      db.upsertSessionMessage({
        session_key: sess.session_key,
        ext_id: 'm2',
        role: 'me',
        sender_name: '我',
        content: '直接点链接能进剧本吗？',
        rich_meta: {},
        created_at: nowTs - 40_000,
      });
      db.upsertSessionMessage({
        session_key: sess.session_key,
        ext_id: 'm3',
        role: 'me',
        sender_name: '我',
        content: '说明你现在这个环境在华北6 息流没有华北6',
        rich_meta: {},
        created_at: nowTs - 15_000,
      });

      // 1) Pure image placeholder MUST NOT call LLM or pop a fallback card
      const { message: imgMsg } = db.upsertSessionMessage({
        session_key: sess.session_key,
        ext_id: 'm_img',
        role: 'peer',
        sender_name: '刘华伶',
        content: '[图片] imageKey=img_v3_abc (1080x2400) 已加密',
        rich_meta: {},
        created_at: nowTs - 5_000,
      });
      const imgRes = await twin.processIncomingLarkMessage(sess, imgMsg);
      assert.equal(imgRes.matter, null, 'Pure image placeholder MUST NOT pop a card');
      assert.equal(seenPrompts.length, 0);

      // 2) Follow-up technical question injects local ugflow-platform path into prompt,
      //    AND suppresses ungrounded repetitive clarifying question draft!
      const { message: peerMsg } = db.upsertSessionMessage({
        session_key: sess.session_key,
        ext_id: 'm_ios',
        role: 'peer',
        sender_name: '刘华伶',
        content: '这个是为什么，我有一个iOS能进去，安卓的都进不去息流',
        rich_meta: {},
        created_at: nowTs,
      });
      const res = await twin.processIncomingLarkMessage(sess, peerMsg);
      assert.equal(seenPrompts.length, 1);
      assert.ok(
        seenPrompts[0]!.includes(repoDir),
        'Triage prompt MUST explicitly inject learned ugflow-platform local repo path',
      );
      assert.equal(
        res.matter,
        null,
        'Ungrounded repetitive clarifying question during active chat MUST be suppressed!',
      );
      assert.ok(
        db.listRadarSignals({ decision: 'filtered', limit: 10 }).some(
          (s) => s.reason_code === 'anti_interrogation_suppressed',
        ),
        'Suppressed interrogation MUST be transparently visible in radar_signals',
      );

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('7. Per-Chat Shared Persistent Context: 1 chat_id shares 1 Codex thread across triage, rethink, drawer whisper & watcher hits, isolates other chats, deduplicates watcher double-turns, and rotates/falls back cleanly', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'spy-v5-shared-ctx-'));
    try {
      const db = new SpyDb(join(tmp, 'spy.db'));
      const bus = new EventBus();
      const memory = new MemoryManager({ stateDir: tmp });
      const triggers = defaultTriggersConfig();
      const repos = defaultReposConfig();
      let clockMs = 1_796_020_000_000;
      const now = () => clockMs;

      const cards = new CardStore(db, bus, { triggers, now });
      const mockCmd: CommandRunner = {
        async run() {
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };
      const executor = new ActionExecutor({
        db,
        cards,
        bus,
        triggers,
        repos,
        runner: mockCmd,
        stateDir: tmp,
        now,
      });
      const delegation = new DelegationEngine({ db, bus, executor, triggers, now });
      const autonomy = new AutonomyEngine({ db, bus, memory, triggers, delegation, now });
      const knowledge = new KnowledgeEngine({ stateDir: tmp, db, bus, memory, now });

      const calls: Array<{
        kind: 'exec' | 'resume';
        threadId?: string;
        ephemeral?: boolean;
        prompt: string;
      }> = [];
      let execSeq = 0;
      let failNextResume = false;

      const mockCodex = {
        async exec(opts: { prompt: string; ephemeral?: boolean }) {
          execSeq += 1;
          const tid = `thr_chat_${execSeq}`;
          calls.push({ kind: 'exec', threadId: tid, ephemeral: opts.ephemeral, prompt: opts.prompt });
          if (opts.prompt.includes('命中的追踪事项')) {
            return {
              ok: true,
              threadId: tid,
              output: null,
              rawText:
                '<twin_action>{"kind":"propose_matter","matter_kind":"reply","category":"fact","title":"追踪命中回复","judgment":"基于同会话上下文核实完毕","confidence":0.9,"draft_text":"收到，结合前面的排查我确认已恢复。","evidence":[]}</twin_action>',
            };
          }
          return {
            ok: true,
            threadId: tid,
            output: null,
            rawText:
              '<twin_action>{"kind":"propose_matter","matter_kind":"reply","category":"fact","title":"排查息流端上问题","judgment":"已查源码定位路由","confidence":0.88,"draft_text":"我查了 ugflow 源码，安卓多机房兜底路由不一致导致进不去。","evidence":[{"source_type":"git","title":"ugflow-platform/router.ts","snippet":"fallback cluster"}]}</twin_action>',
          };
        },
        async resume(opts: { threadId: string; prompt: string }) {
          calls.push({ kind: 'resume', threadId: opts.threadId, prompt: opts.prompt });
          if (failNextResume) {
            failNextResume = false;
            return { ok: false, threadId: opts.threadId, output: null, rawText: '', error: 'thread_expired' };
          }
          if (opts.prompt.includes('命中的追踪事项')) {
            return {
              ok: true,
              threadId: opts.threadId,
              output: null,
              rawText:
                '<twin_action>{"kind":"propose_matter","matter_kind":"reply","category":"fact","title":"追踪命中续轮","judgment":"承接之前排查记录，已闭环","confidence":0.92,"draft_text":"已看到安卓验证通过，这边同步关闭追踪。","evidence":[]}</twin_action>',
            };
          }
          return {
            ok: true,
            threadId: opts.threadId,
            output: null,
            rawText:
              '<twin_action>{"kind":"propose_matter","matter_kind":"reply","category":"fact","title":"续轮补充结论","judgment":"沿用同一会话上下文继续分析","confidence":0.9,"draft_text":"承接刚才的排查，安卓切回华北2即可正常进入。","evidence":[{"source_type":"git","title":"ugflow-platform/router.ts","snippet":"android cluster"}]}</twin_action>',
          };
        },
      };

      const twin = new TwinAgent({
        stateDir: tmp,
        db,
        bus,
        cards,
        memory,
        codex: mockCodex,
        cmd: mockCmd,
        executor,
        delegation,
        autonomy,
        knowledge,
        now,
      });

      const pendingWatcherJobs: Promise<unknown>[] = [];
      autonomy.setLifecycleCallbacks({
        onWatcherTriggered: (w, sig) => {
          pendingWatcherJobs.push(twin.handleWatcherTriggered(w, sig));
        },
      });

      const chatA = db.upsertSession(
        { session_key: 'lark:oc_shared_A', kind: 'lark', subkind: 'p2p', title: '刘华伶' },
        clockMs,
      );
      const chatB = db.upsertSession(
        { session_key: 'lark:oc_shared_B', kind: 'lark', subkind: 'p2p', title: '高岩' },
        clockMs,
      );

      // 1) Message #1 in Chat A -> cold `exec` creates persistent thread `thr_chat_1` (ephemeral: false)
      const { message: msgA1 } = db.upsertSessionMessage({
        session_key: chatA.session_key,
        ext_id: 'om_a1',
        role: 'peer',
        sender_name: '刘华伶',
        content: '我有一个iOS能进息流，安卓进不去一直转圈',
        rich_meta: {},
        created_at: clockMs,
      });
      const resA1 = await twin.processIncomingLarkMessage(chatA, msgA1);
      assert.ok(resA1.matter, 'Turn 1 in Chat A MUST create a Matter');
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.kind, 'exec');
      assert.equal(calls[0]!.ephemeral, false, 'Persistent chat session thread MUST pass ephemeral=false in isolated CODEX_HOME');
      assert.equal(db.getCursor('session:codex_thread:lark:oc_shared_A'), 'thr_chat_1');
      assert.equal(db.getSession('lark:oc_shared_A')?.metadata?.thread_id, 'thr_chat_1');
      assert.equal(db.getSession('lark:oc_shared_A')?.metadata?.thread_turns, 1);

      // 2) Message #2 in SAME Chat A -> MUST `resume` `thr_chat_1` with continuation delta + `[新]` tag!
      clockMs += 60_000;
      const { message: msgA2 } = db.upsertSessionMessage({
        session_key: chatA.session_key,
        ext_id: 'om_a2',
        role: 'peer',
        sender_name: '刘华伶',
        content: '我刚在安卓切了 PPE 还是不行，需要看下端上配置吗？',
        rich_meta: {},
        created_at: clockMs,
      });
      await twin.processIncomingLarkMessage(chatA, msgA2);
      assert.equal(calls.length, 2);
      assert.equal(calls[1]!.kind, 'resume', 'Message #2 in same chat_id MUST resume the SAME Codex thread');
      assert.equal(calls[1]!.threadId, 'thr_chat_1');
      assert.ok(calls[1]!.prompt.includes('续轮增量上下文'), 'Continuation turn MUST use compact incremental context');
      assert.ok(calls[1]!.prompt.includes('[新]'), 'Continuation turn MUST highlight messages newer than previous turn');
      assert.equal(db.getSession('lark:oc_shared_A')?.metadata?.thread_turns, 2);

      // 3) `rethinkMatter` on Chat A's Matter -> ALSO resumes `thr_chat_1`!
      clockMs += 30_000;
      const rethinkRes = await twin.rethinkMatter(resA1.matter!.id, {
        instruction: '重点说明下为什么 iOS 和安卓行为不同',
      });
      assert.equal(rethinkRes.ok, true);
      assert.equal(calls.length, 3);
      assert.equal(calls[2]!.kind, 'resume', 'rethinkMatter MUST reuse the same chat_id Codex thread');
      assert.equal(calls[2]!.threadId, 'thr_chat_1');
      assert.equal(db.getSession('lark:oc_shared_A')?.metadata?.thread_turns, 3);

      // 4) Drawer whisper (`handleSessionMessage`) on `lark:oc_shared_A` -> ALSO resumes `thr_chat_1`!
      clockMs += 30_000;
      const whisperRes = await twin.handleSessionMessage('lark:oc_shared_A', {
        mode: 'whisper',
        text: '你刚才查到的那个路由文件名发我一下',
      });
      assert.equal(whisperRes.ok, true);
      assert.equal(calls.length, 4);
      assert.equal(calls[3]!.kind, 'resume', 'Drawer whisper on lark:<chat_id> MUST resume the exact same thread');
      assert.equal(calls[3]!.threadId, 'thr_chat_1');
      assert.equal(db.getSession('lark:oc_shared_A')?.metadata?.thread_turns, 4);

      // 5) LiveWatcher triggered on Chat A -> runs ONCE (NO duplicate triage turn!), ALSO resumes `thr_chat_1`!
      clockMs += 30_000;
      autonomy.createWatcher({
        title: '盯刘华伶安卓验证结果',
        source_kind: 'feishu',
        target_chat_id: 'oc_shared_A',
        target_sender_name: '刘华伶',
        match_keywords: ['验证通过'],
        condition_desc: '等待刘华伶确认安卓切机房后恢复',
        on_match_action: 'propose_reply',
      });
      clockMs += 5_000;
      const { message: msgA3 } = db.upsertSessionMessage({
        session_key: chatA.session_key,
        ext_id: 'om_a3',
        role: 'peer',
        sender_name: '刘华伶',
        content: '切到华北2后安卓验证通过了，多谢！',
        rich_meta: {},
        created_at: clockMs,
      });
      await twin.processIncomingLarkMessage(chatA, msgA3);
      await Promise.all(pendingWatcherJobs);
      assert.equal(calls.length, 5, 'Watcher hit MUST run exactly ONE shared-thread turn (NO duplicate concurrent triage turn!)');
      assert.equal(calls[4]!.kind, 'resume', 'Watcher investigation on chat_id MUST resume the SAME chat_id Codex thread');
      assert.equal(calls[4]!.threadId, 'thr_chat_1');
      assert.equal(db.getSession('lark:oc_shared_A')?.metadata?.thread_turns, 5);
      // Verify 1-canonical-card-per-chat invariant held even with `mtr_watch_*`!
      const openChatAMatters = db.listMatters({
        sessionKey: 'lark:oc_shared_A',
        statuses: ['investigating', 'pending_approval', 'delayed_countdown', 'intercepted'],
      });
      assert.equal(openChatAMatters.length, 1, 'Chat A MUST still have at most 1 open Matter after watcher hit');

      // 6) Different Chat B -> completely isolated thread `thr_chat_2` (NEVER shares Chat A's thread!)
      clockMs += 10_000;
      const { message: msgB1 } = db.upsertSessionMessage({
        session_key: chatB.session_key,
        ext_id: 'om_b1',
        role: 'peer',
        sender_name: '高岩',
        content: '麻烦确认下 TCC 空间权限配置进度',
        rich_meta: {},
        created_at: clockMs,
      });
      await twin.processIncomingLarkMessage(chatB, msgB1);
      assert.equal(calls.length, 6);
      assert.equal(calls[5]!.kind, 'exec', 'Different chat_id MUST start its own isolated thread');
      assert.equal(calls[5]!.threadId, 'thr_chat_2');
      assert.equal(db.getSession('lark:oc_shared_B')?.metadata?.thread_id, 'thr_chat_2');
      assert.equal(db.getSession('lark:oc_shared_A')?.metadata?.thread_id, 'thr_chat_1');

      // 7) Automatic fallback when `resume()` fails (e.g., expired thread) -> retries with full `fallbackFreshPrompt`!
      clockMs += 10_000;
      failNextResume = true;
      const { message: msgB2 } = db.upsertSessionMessage({
        session_key: chatB.session_key,
        ext_id: 'om_b2',
        role: 'peer',
        sender_name: '高岩',
        content: '顺便把 PPE 命名空间也核对一下',
        rich_meta: {},
        created_at: clockMs,
      });
      await twin.processIncomingLarkMessage(chatB, msgB2);
      assert.equal(calls.length, 8, 'Failed resume MUST cleanly retry once via fresh exec');
      assert.equal(calls[6]!.kind, 'resume');
      assert.equal(calls[7]!.kind, 'exec');
      assert.ok(
        calls[7]!.prompt.includes('## 当前焦点会话'),
        'Fallback fresh exec MUST pass full cold-start prompt so thread never loses system instructions',
      );
      assert.equal(db.getSession('lark:oc_shared_B')?.metadata?.thread_id, 'thr_chat_3');

      // 8) Idle >24h rotation -> starts a fresh thread cleanly!
      clockMs += 25 * 3_600_000;
      const { message: msgA4 } = db.upsertSessionMessage({
        session_key: chatA.session_key,
        ext_id: 'om_a4',
        role: 'peer',
        sender_name: '刘华伶',
        content: '今天又有新问题想请教一下息流配置',
        rich_meta: {},
        created_at: clockMs,
      });
      await twin.processIncomingLarkMessage(chatA, msgA4);
      assert.equal(calls[calls.length - 1]!.kind, 'exec', 'Idle >24h chat MUST rotate to a fresh thread');
      assert.equal(db.getSession('lark:oc_shared_A')?.metadata?.thread_turns, 1);

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('8. Deep Codebase Knowledge Engine (v5.3): URL->local repo resolution, anti-boilerplate priority ranking, route extraction, cwd=repoPath agentic study, canonical dedup, relative anchor reading & relearn', async () => {
    // 8a. Pure unit checks
    assert.equal(
      normalizeGitRepoKey('https://code.byted.org/growth/ugflow-platform'),
      'code.byted.org/growth/ugflow-platform',
    );
    assert.equal(
      normalizeGitRepoKey('git@code.byted.org:growth/ugflow-platform.git'),
      'code.byted.org/growth/ugflow-platform',
    );
    assert.equal(
      normalizeGitRepoKey('https://code.byted.org/growth/ugflow-platform/merge_requests/42'),
      null,
      'MR URLs must NOT be treated as whole-repo keys',
    );
    assert.equal(isBoilerplateRepoFile('build.sh'), true);
    assert.equal(isBoilerplateRepoFile('bam.config.json'), true);
    assert.equal(isBoilerplateRepoFile('ada-form.config.json'), true);
    assert.equal(isBoilerplateRepoFile('update-idl.js'), true);
    assert.equal(isBoilerplateRepoFile('FEATURE_ADD_DOUYIN.md'), true);
    assert.equal(isBoilerplateRepoFile('README.md', '# my-app test\nProject created by Eden'), true);
    assert.equal(isBoilerplateRepoFile('server/app/router.ts'), false);
    assert.ok(
      scoreRepoFile('server/app/router.ts', 12_000) > scoreRepoFile('package.json', 4_000),
      'Business router MUST outrank package.json',
    );
    assert.ok(
      scoreRepoFile('server/app/controller/scene.ts', 8_000) > scoreRepoFile('build.sh', 500),
      'Business controller MUST outrank build.sh',
    );
    assert.equal(
      stripLeadingYamlFrontmatter('---\nid: x\n---\n\n## 核心架构\n内容'),
      '## 核心架构\n内容',
    );

    const sampleRouter = [
      '// 活动场景与一键环境',
      'router.get(`${PREFIX}/envFlow/oneStepForEnv`, controller.envFlow.oneStepForEnv)',
      'router.post(`${PREFIX}/scene/startSceneExperience`, controller.scene.startSceneExperience)',
      '// 包管理',
      'router.post(`${PREFIX}/package/setPackageConfig`, controller.package.setPackageConfig)',
    ].join('\n');
    const extractedRoutes = extractRoutesFromSource('server/app/router.ts', sampleRouter);
    assert.equal(extractedRoutes.length, 3);
    assert.equal(extractedRoutes[0]!.section, '活动场景与一键环境');
    assert.equal(extractedRoutes[0]!.path, '/envFlow/oneStepForEnv');
    assert.equal(extractedRoutes[2]!.section, '包管理');

    // 8b. End-to-end Deep Repo Learning + URL->Local Resolution + Canonical Dedup + Relative Anchor Read!
    const tmp = mkdtempSync(join(tmpdir(), 'spy-v53-deep-kb-'));
    try {
      const repoDir = join(tmp, 'ugflow-platform');
      mkdirSync(join(repoDir, '.git'), { recursive: true });
      writeFileSync(
        join(repoDir, '.git', 'HEAD'),
        'ref: refs/heads/main\n',
      );
      writeFileSync(
        join(repoDir, '.git', 'config'),
        '[remote "origin"]\n\turl = git@code.byted.org:growth/ugflow-platform.git\n',
      );
      // Seed boilerplate files that previously hijacked alphabetical 24-file scanning!
      writeFileSync(join(repoDir, 'CHANGELOG.md'), '# my-app\n> Project created by Eden\n');
      writeFileSync(join(repoDir, 'FEATURE_ADD_DOUYIN_JINGXUAN.md'), '# Single PR note\n');
      writeFileSync(join(repoDir, 'README.md'), '# my-app test\nProject created by Eden\n');
      writeFileSync(join(repoDir, 'build.sh'), '#!/bin/bash\neden pipeline --scene scm\n');
      writeFileSync(join(repoDir, 'bam.config.json'), '{"services":{"polarisTask":{}}}\n');
      writeFileSync(join(repoDir, 'ada-form.config.json'), '{"dir":"client/ada-form"}\n');
      writeFileSync(join(repoDir, 'update-idl.js'), '// commented config\nconfig.forEach(() => {})\n');
      mkdirSync(join(repoDir, 'client', 'bam-auto-generate'), { recursive: true });
      writeFileSync(join(repoDir, 'client', 'bam-auto-generate', 'gen.ts'), 'export const AUTO = 1;\n');
      // Seed REAL core business modules
      mkdirSync(join(repoDir, 'server', 'app', 'controller'), { recursive: true });
      mkdirSync(join(repoDir, 'server', 'app', 'service'), { recursive: true });
      writeFileSync(join(repoDir, 'server', 'app', 'router.ts'), sampleRouter + '\n');
      writeFileSync(
        join(repoDir, 'server', 'app', 'controller', 'scene.ts'),
        'export class SceneController {\n  async startSceneExperience() {\n    // PPE & multi-cluster routing\n    return { ok: true };\n  }\n}\n',
      );
      writeFileSync(
        join(repoDir, 'server', 'app', 'service', 'envFlow.ts'),
        'export function resolveClusterForDevice(os: string, cluster: string) {\n  if (cluster === "hb6") return "fallback_hb2";\n  return cluster;\n}\n',
      );

      const db = new SpyDb(join(tmp, 'spy.db'));
      const bus = new EventBus();
      const memory = new MemoryManager({ stateDir: tmp });
      // Register local repo in REPOS.md so `resolveLocalRepoForUrl` finds it hermetically!
      memory.write(
        'REPOS.md',
        `# REPOS\n- id=ugflow-platform | repo=${repoDir} | test=npm test | keywords=ugflow,息流\n`,
      );

      const codexCalls: Array<{ cwd: string; prompt: string }> = [];
      const mockCodex = {
        async exec(opts: { cwd: string; prompt: string }) {
          codexCalls.push({ cwd: opts.cwd, prompt: opts.prompt });
          return {
            ok: true,
            threadId: 'thr_kb_deep',
            output: null,
            rawText: JSON.stringify({
              title: 'ugflow-platform｜息流增长活动、场景体验与多机房环境平台',
              summary: '负责息流活动配置、场景体验、一键环境(PPE/多机房)及端上诊断契约。',
              tags: ['ugflow-platform', '息流', '场景体验', 'PPE', '多机房'],
              wiki_links: [],
              domain_facts: [
                {
                  key: 'cluster_hb6_fallback',
                  fact: '息流在华北6无集群时由 server/app/service/envFlow.ts 降级到 fallback_hb2',
                },
              ],
              wiki_markdown:
                '---\nid: dup_should_be_stripped\n---\n\n## 核心业务域\n- 活动场景与一键环境：`server/app/router.ts:1-3`',
              nodes: [
                {
                  node_id: 'domain_scene',
                  title: '场景体验与一键环境路由',
                  summary: '管理 oneStepForEnv 和 startSceneExperience，负责多机房与 PPE 路由。',
                  anchor: { file_path: 'server/app/router.ts', start_line: 1, end_line: 3 },
                  keywords: ['envFlow', 'scene', 'PPE', '多机房'],
                  children: [
                    {
                      node_id: 'domain_cluster_fallback',
                      title: '华北6多机房兜底策略',
                      summary: 'hb6 不可用时自动降级到 fallback_hb2。',
                      anchor: { file_path: 'server/app/service/envFlow.ts', start_line: 1, end_line: 4 },
                      keywords: ['hb6', 'resolveClusterForDevice', 'fallback_hb2'],
                      children: [],
                    },
                  ],
                },
              ],
            }),
          };
        },
        async resume() {
          return { ok: false, threadId: null, output: null, rawText: '' };
        },
      };

      const knowledge = new KnowledgeEngine({
        stateDir: tmp,
        db,
        bus,
        memory,
        codex: mockCodex,
        useCodexSkill: true,
      });

      // 1) Ingest Codebase URL directly -> MUST resolve to local clone, run Codex with cwd=repoDir,
      //    pass Architecture Blueprint (routes + business modules, NOT boilerplate!), strip duplicate frontmatter!
      const urlRes = await knowledge.ingest({
        input: 'https://code.byted.org/growth/ugflow-platform',
      });
      assert.equal(urlRes.ok, true);
      assert.equal(urlRes.source.local_path, repoDir, 'Codebase URL MUST auto-bind to local Git clone');
      assert.equal(urlRes.source.origin_url, 'https://code.byted.org/growth/ugflow-platform');
      assert.equal(codexCalls.length, 1);
      assert.equal(codexCalls[0]!.cwd, repoDir, 'Codex deep study MUST execute with cwd=repoDir');
      assert.ok(
        codexCalls[0]!.prompt.includes('Repository Architecture Blueprint'),
        'Prompt MUST include full repository architecture blueprint',
      );
      assert.ok(
        codexCalls[0]!.prompt.includes('/envFlow/oneStepForEnv'),
        'Architecture blueprint MUST include extracted business routes',
      );
      assert.ok(
        !codexCalls[0]!.prompt.includes('bam-auto-generate/gen.ts'),
        'Generated directories MUST be excluded from scanned repo files',
      );
      assert.ok(
        !urlRes.wikiMarkdown.includes('dup_should_be_stripped'),
        'Duplicate YAML frontmatter inside wiki_markdown MUST be stripped cleanly',
      );

      // 2) `readNodeAnchor` resolves repo-relative `file_path` directly to live source code lines!
      const anchorRead = knowledge.readNodeAnchor(
        urlRes.source.id,
        `${urlRes.source.id}_domain_cluster_fallback`,
      );
      assert.equal(anchorRead.ok, true);
      assert.ok(
        anchorRead.excerpt?.includes('resolveClusterForDevice'),
        'Relative file_path anchor MUST resolve against source.local_path to read real code!',
      );

      // 3) Domain facts persisted into SQLite `knowledge_facts`!
      const facts = db.listKnowledgeFacts(urlRes.source.id);
      assert.ok(
        facts.some((f) => f.fact_key === 'cluster_hb6_fallback' && f.fact_text.includes('fallback_hb2')),
        'Structured domain_facts MUST be persisted in SQLite knowledge_facts',
      );

      // 4) Ingesting the local path afterward MUST merge into the SAME canonical source (NO duplicate!)
      const localRes = await knowledge.ingest({ input: repoDir });
      assert.equal(localRes.source.id, urlRes.source.id, 'Local path and Codebase URL MUST canonicalize to 1 source');
      assert.equal(knowledge.listSources(20).length, 1, 'Must NOT leave duplicate sources for same repo');

      // 5) `relearnSource` re-runs deep study cleanly in place
      const relearnRes = await knowledge.relearnSource(urlRes.source.id);
      assert.ok(relearnRes?.ok);
      assert.equal(relearnRes!.source.id, urlRes.source.id);
      assert.equal(codexCalls.length, 3);

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('9. SuperAgent Single-Card Consolidation: deduplicates active watchers per chat_id, single-dispatches multi-watcher hits, injects existing pending Matter before regenerating, auto-closes on peer resolution, reconciles cross-ID P2P dupes & filters raw JSON bot cards', async () => {
    // 9a. Raw Feishu interactive bot card JSON MUST be blocked as automated system notification
    assert.equal(
      isAutomatedSystemNotification(
        '[卡片] {"body":{"elements":[{"tag":"column_set","id":"c1"}]}}',
        '7667514128679832823',
      ),
      true,
      'Raw JSON Feishu interactive cards MUST be filtered as automated bot notifications',
    );

    const tmp = mkdtempSync(join(tmpdir(), 'spy-v53-single-card-'));
    try {
      const db = new SpyDb(join(tmp, 'spy.db'));
      const bus = new EventBus();
      const memory = new MemoryManager({ stateDir: tmp });
      const triggers = defaultTriggersConfig();
      const repos = defaultReposConfig();
      let clockMs = 1_796_030_000_000;
      const now = () => clockMs;

      const cards = new CardStore(db, bus, { triggers, now });
      const mockCmd: CommandRunner = { async run() { return { code: 0, stdout: '{}', stderr: '' }; } };
      const executor = new ActionExecutor({ db, cards, bus, triggers, repos, runner: mockCmd, stateDir: tmp, now });
      const delegation = new DelegationEngine({ db, bus, executor, triggers, now });
      const autonomy = new AutonomyEngine({ db, bus, memory, triggers, delegation, now });
      const knowledge = new KnowledgeEngine({ stateDir: tmp, db, bus, memory, now });

      // 9b. Creating two agent_followup watchers on the SAME target_chat_id consolidates into ONE active watcher!
      const w1 = autonomy.createWatcher({
        title: '跟进「刘华伶」后续确认',
        origin: 'agent_followup',
        source_kind: 'feishu',
        target_chat_id: '7713846602888121376',
        target_sender_name: '刘华伶',
        match_keywords: ['转圈'],
        condition_desc: '等待刘华伶反馈转圈进展',
        on_match_action: 'propose_reply',
      });
      clockMs += 5_000;
      const w2 = autonomy.createWatcher({
        title: '跟进 382694 手机直开结果',
        origin: 'agent_followup',
        source_kind: 'feishu',
        target_chat_id: '7713846602888121376',
        target_sender_name: '刘华伶',
        match_keywords: ['382694'],
        condition_desc: '等待刘华伶确认 382694 直开结果',
        on_match_action: 'propose_reply',
      });
      assert.equal(w2.watcher.id, w1.watcher.id, 'Second watcher on same chat_id MUST consolidate into the existing active watcher');
      assert.equal(
        db.listLiveWatchers({ statuses: ['active'] }).filter((w) => w.target_chat_id === '7713846602888121376').length,
        1,
      );
      assert.ok(w2.watcher.match_keywords.includes('转圈') && w2.watcher.match_keywords.includes('382694'));

      // 9c. Even if 2 legacy watchers ALREADY exist in DB for same chat_id, `matchAndTriggerWatchers`
      //     dispatches `onWatcherTriggered` AT MOST ONCE for that chat_id!
      db.upsertLiveWatcher({
        id: 'w_legacy_dup_2',
        title: '旧重复盯盘',
        origin: 'agent_followup',
        source_kind: 'feishu',
        target_chat_id: '7713846602888121376',
        target_sender_name: '刘华伶',
        match_keywords: ['382694'],
        condition_desc: '旧重复盯盘',
        on_match_action: 'propose_reply',
        route_session_key: 'chief',
        status: 'active',
        stage: 'waiting',
        created_at: clockMs - 1_000,
      }, clockMs);
      let triggerCallbacks = 0;
      autonomy.setLifecycleCallbacks({
        onWatcherTriggered: () => {
          triggerCallbacks += 1;
        },
      });
      clockMs += 5_000;
      autonomy.matchAndTriggerWatchers({
        source_kind: 'feishu',
        chat_id: '7713846602888121376',
        sender_name: '刘华伶',
        text: '382694 还是转圈进不去',
        message_created_at: clockMs,
      });
      assert.equal(triggerCallbacks, 1, 'Multiple matched watchers on same chat_id MUST fire onWatcherTriggered AT MOST ONCE');

      // 9d. SuperAgent pre-generation consolidation: injects existing open Matter context into prompt,
      //     evolves it in place (still 1 card!), and auto-dismisses when peer confirms resolution + NO_OP!
      const seenPrompts: string[] = [];
      let turnNo = 0;
      const mockCodex = {
        async exec(opts: { prompt: string }) {
          turnNo += 1;
          seenPrompts.push(opts.prompt);
          if (turnNo === 1) {
            return {
              ok: true,
              threadId: 'thr_cons_1',
              output: null,
              rawText:
                '<twin_action>{"kind":"propose_matter","matter_kind":"reply","category":"fact","title":"首次排查剧本转圈","judgment":"初步定位多机房路由","confidence":0.85,"draft_text":"我先查下多机房路由配置，稍后发你。","evidence":[]}</twin_action>',
            };
          }
          return { ok: true, threadId: 'thr_cons_1', output: null, rawText: 'NO_OP' };
        },
        async resume(opts: { threadId: string; prompt: string }) {
          turnNo += 1;
          seenPrompts.push(opts.prompt);
          if (turnNo === 2) {
            return {
              ok: true,
              threadId: opts.threadId,
              output: null,
              rawText:
                '<twin_action>{"kind":"propose_matter","matter_kind":"reply","category":"fact","title":"合并升级排查结论","judgment":"结合新补充信息定位端上兼容","confidence":0.92,"draft_text":"结合你刚补充的现象，定位到安卓端路由参数缺失，已给出修复方案。","evidence":[]}</twin_action>',
            };
          }
          return { ok: true, threadId: opts.threadId, output: null, rawText: 'NO_OP' };
        },
      };

      const twin = new TwinAgent({
        stateDir: tmp,
        db,
        bus,
        cards,
        memory,
        codex: mockCodex,
        cmd: mockCmd,
        executor,
        delegation,
        autonomy,
        knowledge,
        now,
      });

      const sess = db.upsertSession(
        { session_key: 'lark:7713846602888121376', kind: 'lark', subkind: 'p2p', title: '刘华伶' },
        clockMs,
      );
      const { message: m1 } = db.upsertSessionMessage({
        session_key: sess.session_key,
        ext_id: 'om_c1',
        role: 'peer',
        sender_id: '7455498101221326850',
        sender_name: '刘华伶',
        content: '剧本 382694 扫码后一直转圈进不去',
        rich_meta: {},
        created_at: clockMs,
      });
      const r1 = await twin.processIncomingLarkMessage(sess, m1);
      assert.ok(r1.matter);

      clockMs += 30_000;
      const { message: m2 } = db.upsertSessionMessage({
        session_key: sess.session_key,
        ext_id: 'om_c2',
        role: 'peer',
        sender_id: '7455498101221326850',
        sender_name: '刘华伶',
        content: '我又试了几个之前可用的剧本，安卓端也全部转圈',
        rich_meta: {},
        created_at: clockMs,
      });
      const r2 = await twin.processIncomingLarkMessage(sess, m2);
      assert.ok(
        seenPrompts[1]!.includes('SuperAgent 合并前审要求') && seenPrompts[1]!.includes('首次排查剧本转圈'),
        'Prompt MUST surface existing open pending Matter so SuperAgent consolidates instead of duplicating',
      );
      assert.equal(r2.matter?.id, r1.matter!.id, 'Follow-up turn MUST evolve the exact same Matter card in place');
      assert.equal(
        db.listOpenMatters(50).filter((m) => m.origin_session_key === sess.session_key).length,
        1,
      );

      // Peer signals resolution + LLM returns NO_OP -> old pending Matter auto-dismisses cleanly!
      clockMs += 30_000;
      const { message: m3 } = db.upsertSessionMessage({
        session_key: sess.session_key,
        ext_id: 'om_c3',
        role: 'peer',
        sender_id: '7455498101221326850',
        sender_name: '刘华伶',
        content: '好了已经解决了，验证通过了，谢谢！',
        rich_meta: {},
        created_at: clockMs,
      });
      await twin.processIncomingLarkMessage(sess, m3);
      assert.equal(
        db.getMatter(r1.matter!.id)?.status,
        'dismissed',
        'Open pending Matter MUST auto-dismiss when peer confirms resolution and agent returns NO_OP',
      );
      assert.equal(db.getMatter(r1.matter!.id)?.resolved_via, 'superseded_by_peer_closure');

      // 9e. `reconcileDuplicateOpenMatters` collapses legacy same-session AND cross-ID P2P duplicates!
      db.upsertSession(
        { session_key: 'lark:oc_legacy_p2p', kind: 'lark', subkind: 'p2p', title: '刘华伶' },
        clockMs,
      );
      const baseMatter = r1.matter!;
      db.upsertMatter({
        ...baseMatter,
        id: 'mtr_dup_old',
        origin_session_key: 'lark:oc_legacy_p2p',
        origin_title: '刘华伶',
        sender_id: '7455498101221326850',
        status: 'pending_approval',
        title: '旧ID重复卡',
        judgment: '旧卡',
        confidence: 0.7,
        draft_text: '旧草稿',
        created_at: clockMs - 60_000,
        updated_at: clockMs - 60_000,
      });
      db.upsertMatter({
        ...baseMatter,
        id: 'mtr_dup_new',
        origin_session_key: 'lark:7713846602888121376',
        origin_title: '刘华伶',
        sender_id: '7455498101221326850',
        status: 'pending_approval',
        title: '新ID最新卡',
        judgment: '新卡',
        confidence: 0.9,
        draft_text: '新草稿',
        created_at: clockMs,
        updated_at: clockMs,
      });
      const rec = delegation.reconcileDuplicateOpenMatters();
      assert.deepEqual(rec.collapsedIds, ['mtr_dup_old']);
      assert.equal(db.getMatter('mtr_dup_old')?.status, 'dismissed');
      assert.equal(db.getMatter('mtr_dup_new')?.status, 'pending_approval');

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('10. v6.0 Case-Centric Workbench & Decoupled Read-Only Investigation Agent: auto-classifies bug cases, runs zero-send multi-repo investigation with cross-chat clues & shared thread, spawns isolated worktree fix, supports also_investigate & unified /api/tasks/create', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'spy-v60-workbench-'));
    try {
      const repoLynx = join(tmp, 'ugflow_lynx');
      const repoPlatform = join(tmp, 'ugflow-platform');
      mkdirSync(join(repoLynx, '.git'), { recursive: true });
      mkdirSync(join(repoPlatform, '.git'), { recursive: true });
      writeFileSync(join(repoLynx, 'lr_enter.ts'), 'export function joinInLr() { return "pending"; }\n', 'utf8');
      writeFileSync(join(repoPlatform, 'envFlow.ts'), 'export function resolveEnvFlow() { return "ppe"; }\n', 'utf8');

      const db = new SpyDb(join(tmp, 'spy.db'));
      const bus = new EventBus();
      const memory = new MemoryManager({ stateDir: tmp });
      memory.write(
        'REPOS.md',
        [
          '# REPOS — 本地代码仓自动索引与路由绑定',
          '## 已发现仓库',
          `- **ugflow_lynx** | repo=${repoLynx} | keywords=ugflow,lynx,剧本,lr_enter`,
          `- **ugflow-platform** | repo=${repoPlatform} | keywords=ugflow,息流,envFlow`,
        ].join('\n'),
      );

      const triggers = defaultTriggersConfig();
      const repos = defaultReposConfig();
      let clockMs = 1_796_040_000_000;
      const now = () => clockMs;

      const cards = new CardStore(db, bus, { triggers, now });
      const sentMessages: Array<{ target: string; text: string }> = [];
      const mockCmd: CommandRunner = {
        async run(cmd, args) {
          if (cmd === 'lark-cli' && (args.includes('+messages-send') || args.includes('+messages-reply'))) {
            const chatIdx = args.indexOf('--chat-id');
            const msgIdx = args.indexOf('--message-id');
            const textIdx = args.indexOf('--text');
            sentMessages.push({
              target:
                chatIdx >= 0
                  ? args[chatIdx + 1] ?? ''
                  : msgIdx >= 0
                    ? args[msgIdx + 1] ?? ''
                    : '',
              text: textIdx >= 0 ? args[textIdx + 1] ?? '' : '',
            });
            return { code: 0, stdout: JSON.stringify({ data: { message_id: `om_sent_${sentMessages.length}` } }), stderr: '' };
          }
          if (cmd === 'git' && args[0] === 'worktree' && args[1] === 'add') {
            const wtPath = args[args.length - 1] ?? join(tmp, 'wt-fallback');
            mkdirSync(wtPath, { recursive: true });
            return { code: 0, stdout: '', stderr: '' };
          }
          if (cmd === 'git' && args[0] === 'rev-parse') {
            return { code: 0, stdout: 'main\n', stderr: '' };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };

      const executor = new ActionExecutor({ db, cards, bus, triggers, repos, runner: mockCmd, stateDir: tmp, now });
      const delegation = new DelegationEngine({ db, bus, executor, triggers, now });
      const autonomy = new AutonomyEngine({ db, bus, memory, triggers, delegation, now });
      const knowledge = new KnowledgeEngine({ stateDir: tmp, db, bus, memory, now });
      const attention = new AttentionEngine(db, triggers);

      const codexCalls: Array<{
        mode: 'exec' | 'resume';
        threadId?: string;
        cwd?: string;
        prompt: string;
      }> = [];
      let callIdx = 0;
      const mockCodex = {
        async exec(opts: { prompt: string; cwd?: string }) {
          callIdx += 1;
          codexCalls.push({ mode: 'exec', cwd: opts.cwd, prompt: opts.prompt });
          if (opts.prompt.includes('<investigation_report>')) {
            return {
              ok: true,
              threadId: `thr_inv_${callIdx}`,
              output: null,
              rawText: `<investigation_report>${JSON.stringify({
                summary: 'standalone 排查完成：参与码校验接口返回 10042 导致前端未清 loading 状态',
                root_cause: 'ugflow_lynx/lr_enter.ts 在 joinInLr 异常分支缺少 finally 清理 loading，且 ugflow-platform/envFlow.ts 泳道映射未覆盖 ppe_ugflow_test_01。',
                findings: [
                  {
                    title: 'joinInLr 异常未清 loading',
                    file_path: 'ugflow_lynx/lr_enter.ts',
                    lines: 'L1-1',
                    detail: '返回非 0 错误码后直接提前 return，loading 锁死。',
                  },
                ],
                next_steps: ['在 joinInLr 补 finally 关闭转圈', '在 envFlow.ts 补齐泳道映射'],
                suggested_reply: '刚查完代码了：是 joinInLr 异常分支没清理 loading 加上测试泳道映射缺失导致一直转圈，我先把修复分支拉起来。',
              })}</investigation_report>`,
            };
          }
          return {
            ok: true,
            threadId: 'thr_case_liuhualing',
            output: null,
            rawText:
              '<twin_action>{"kind":"propose_matter","matter_kind":"reply","category":"fact","title":"排查剧本转圈并明天众测前给结论","judgment":"涉及剧本入口转圈故障，需先只读核查 ugflow_lynx 与 ugflow-platform 源码定位根因","confidence":0.82,"draft_text":"收到，我马上查一下剧本转圈的根因，查清楚发你结论。","evidence":[]}</twin_action>',
          };
        },
        async resume(opts: { threadId: string; prompt: string; cwd?: string }) {
          callIdx += 1;
          codexCalls.push({ mode: 'resume', threadId: opts.threadId, cwd: opts.cwd, prompt: opts.prompt });
          if (opts.prompt.includes('<investigation_report>')) {
            return {
              ok: true,
              threadId: opts.threadId,
              output: null,
              rawText: `<investigation_report>${JSON.stringify({
                summary: '已定位根因：joinInLr 在错误码 10042 时未清理 loading，且 ppe_ugflow_test_01 泳道路由缺失',
                root_cause: 'ugflow_lynx/lr_enter.ts 的 joinInLr 遇到非 0 状态码时缺少 finally 清理转圈态；同时 ugflow-platform/envFlow.ts 未注册 PPE 泳道映射。',
                findings: [
                  {
                    title: 'joinInLr 异常分支转圈死锁',
                    file_path: 'ugflow_lynx/lr_enter.ts',
                    lines: 'L1-1',
                    detail: '接口返回 10042 时未重置 loading 状态',
                  },
                  {
                    title: 'PPE 泳道环境流路由缺失',
                    file_path: 'ugflow-platform/envFlow.ts',
                    lines: 'L1-1',
                    detail: '未包含 ppe_ugflow_test_01 路由分支',
                  },
                ],
                next_steps: ['给 joinInLr 加 try/finally 兜底释放 loading', '补齐 envFlow PPE 泳道配置'],
                suggested_reply: '查清楚了：剧本转圈是因为 joinInLr 收到异常码后没释放 loading，同时测试环境泳道路由缺配置。今天就能修完，明天众测不受影响。',
              })}</investigation_report>`,
            };
          }
          return { ok: true, threadId: opts.threadId, output: null, rawText: '已记录你的指令并完成分析。' };
        },
      };

      const twin = new TwinAgent({
        stateDir: tmp,
        db,
        bus,
        cards,
        memory,
        codex: mockCodex,
        cmd: mockCmd,
        executor,
        delegation,
        autonomy,
        knowledge,
        now,
      });

      const logger = new SpyLogger(join(tmp, 'logs'));
      const srv = createSpyServer({
        logger,
        db,
        cards,
        attention,
        bus,
        memory,
        executor,
        delegation,
        autonomy,
        knowledge,
        twin,
        now,
      });

      const callApi = (
        method: string,
        urlPath: string,
        body?: Record<string, unknown>,
      ): Promise<Record<string, unknown>> =>
        new Promise((resolvePromise) => {
          const fakeSocket = new Socket();
          const req = new IncomingMessage(fakeSocket);
          req.method = method;
          req.url = urlPath;
          req.headers = { 'content-type': 'application/json' };
          const res = new ServerResponse(req);
          const chunks: Buffer[] = [];
          (res as unknown as { write: (c: unknown) => boolean }).write = (c: unknown) => {
            if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
            return true;
          };
          (res as unknown as { end: (c?: unknown) => ServerResponse }).end = (c?: unknown) => {
            if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: Record<string, unknown> = {};
            try {
              parsed = JSON.parse(text) as Record<string, unknown>;
            } catch {
              parsed = { raw: text };
            }
            resolvePromise(parsed);
            return res;
          };
          srv.server.emit('request', req, res);
          if (body !== undefined) {
            req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
          }
          req.emit('end');
        });

      // 10a. Seed a separate private DM from 刘华伶 containing a diagnostic clue (cross-chat clue source!)
      const dmSess = db.upsertSession(
        { session_key: 'lark:oc_dm_liuhualing', kind: 'lark', subkind: 'p2p', title: '刘华伶' },
        clockMs - 60_000,
      );
      db.upsertSessionMessage({
        session_key: dmSess.session_key,
        ext_id: 'om_dm_clue_1',
        role: 'peer',
        sender_id: 'u_liuhualing',
        sender_name: '刘华伶',
        content: '对了测试环境 PPE 泳道是 ppe_ugflow_test_01，参与码接口返回 10042',
        rich_meta: {},
        created_at: clockMs - 60_000,
      });

      // 10b. Incoming technical bug report in group oc_8f56ba71d1f9baa9e339b1f60381a012
      const grpSess = db.upsertSession(
        {
          session_key: 'lark:oc_8f56ba71d1f9baa9e339b1f60381a012',
          kind: 'lark',
          subkind: 'group',
          title: '剧本众测联调群',
        },
        clockMs,
      );
      const { message: grpMsg } = db.upsertSessionMessage({
        session_key: grpSess.session_key,
        ext_id: 'om_grp_bug_1',
        role: 'peer',
        sender_id: 'u_liuhualing',
        sender_name: '刘华伶',
        content: '新旧剧本都一直转圈进不去，明天众测前给个结论呗',
        rich_meta: {},
        created_at: clockMs,
      });

      const triage = await twin.processIncomingLarkMessage(grpSess, grpMsg);
      assert.ok(triage.matter, 'Bug report MUST produce a pending Matter');
      assert.equal(
        triage.matter!.recommended_action,
        'investigate',
        'Technical bug report MUST default recommended_action to investigate (NOT mandatory reply!)',
      );
      assert.ok(
        triage.matter!.investigation_repos?.includes('ugflow_lynx') &&
          triage.matter!.investigation_repos?.includes('ugflow-platform'),
        'Matched local ugflow repos MUST be pre-populated on Matter.investigation_repos',
      );
      assert.equal(sentMessages.length, 0, 'Triage MUST NOT send any outbound Feishu message');

      // 10c. Bootstrap state surfaces `availableRepos` for inline multi-repo chip selector
      const boot = await callApi('GET', '/api/bootstrap-state');
      const availRepos = (boot.availableRepos as Array<{ name: string }>) || [];
      assert.ok(
        availRepos.some((r) => r.name === 'ugflow_lynx') &&
          availRepos.some((r) => r.name === 'ugflow-platform'),
        'GET /api/bootstrap-state MUST expose availableRepos for inline repo chips',
      );

      // 10d. Click "🔍 派 Agent 查原因（不发消息）" -> strictly read-only, ZERO sends, cross-chat clues, same thread!
      const invRes = await callApi('POST', `/api/matters/${triage.matter!.id}/investigate`, {
        repos: ['ugflow_lynx', 'ugflow-platform'],
        goal: '排查剧本入口从 lr_enter 到 joinInLr 转圈的根因',
        sync: true,
      });
      assert.equal(invRes.ok, true);
      assert.equal(sentMessages.length, 0, 'Decoupled investigation MUST send ZERO outbound Feishu messages!');

      const invCall = codexCalls[codexCalls.length - 1]!;
      assert.equal(invCall.mode, 'resume', 'Investigation MUST reuse the SAME per-chat Codex thread!');
      assert.equal(invCall.threadId, 'thr_case_liuhualing');
      assert.equal(invCall.cwd, repoLynx, 'Primary repo path MUST be set as Codex cwd');
      assert.ok(invCall.prompt.includes(repoPlatform), 'Secondary selected repo path MUST be included in prompt');
      assert.ok(
        invCall.prompt.includes('ppe_ugflow_test_01') && invCall.prompt.includes('10042'),
        'Cross-chat read-only clue from same sender DM MUST be injected for investigation',
      );
      assert.ok(
        invCall.prompt.includes('严禁修改代码') && invCall.prompt.includes('严禁发送任何外部消息'),
        'Read-only and zero-send guardrails MUST be enforced in investigation prompt',
      );

      const invMatter = invRes.matter as {
        status: string;
        recommended_action: string;
        draft_text: string;
        investigation_report: {
          summary: string;
          root_cause: string;
          findings: Array<{ file_path?: string; lines?: string }>;
          next_steps: string[];
          repos_checked: string[];
        } | null;
      };
      assert.equal(invMatter.status, 'pending_approval');
      assert.equal(invMatter.recommended_action, 'investigated');
      assert.ok(invMatter.investigation_report?.summary.includes('10042'));
      assert.equal(invMatter.investigation_report?.findings.length, 2);
      assert.equal(invMatter.investigation_report?.findings[0]?.file_path, 'ugflow_lynx/lr_enter.ts');
      assert.ok(invMatter.draft_text.includes('joinInLr'), 'Grounded suggested_reply MUST refresh draft_text');

      // 10e. Post-investigation "⌨️ 在隔离区写修复代码" -> spawns isolated worktree and links onto report
      const fixRes = await callApi('POST', `/api/matters/${triage.matter!.id}/spawn-fix`, {
        repo_path: 'ugflow_lynx',
      });
      assert.equal(fixRes.ok, true);
      const fixSess = fixRes.session as { session_key: string; subkind: string } | null;
      const fixMatter = fixRes.matter as { investigation_report?: { worktree_session_key?: string } } | null;
      assert.ok(fixSess?.session_key.startsWith('codex:'));
      assert.equal(fixMatter?.investigation_report?.worktree_session_key, fixSess?.session_key);
      assert.equal(sentMessages.length, 0, 'Spawning isolated fix worktree MUST still send ZERO Feishu messages!');

      // 10f. Unified `+ 新建任务` (`POST /api/tasks/create`): standalone investigation & watcher
      const taskInvRes = await callApi('POST', '/api/tasks/create', {
        kind: 'investigate',
        prompt: '排查 ugflow_lynx 参与码报错 10042',
        repos: ['ugflow_lynx', 'ugflow-platform'],
        sync: true,
      });
      assert.equal(taskInvRes.ok, true);
      const taskMatter = taskInvRes.matter as {
        origin_session_key: string;
        recommended_action: string;
        investigation_report: { summary: string } | null;
      };
      assert.ok(taskMatter.origin_session_key.startsWith('topic:task_'));
      assert.equal(taskMatter.recommended_action, 'investigated');
      assert.ok(taskMatter.investigation_report?.summary.includes('10042'));

      const taskWatchRes = await callApi('POST', '/api/tasks/create', {
        kind: 'watcher',
        prompt: '盯着刘华伶明天众测验收反馈',
        target_name: '刘华伶',
      });
      assert.equal(taskWatchRes.ok, true);
      const taskWatcher = taskWatchRes.watcher as { status: string; target_sender_name?: string } | null;
      assert.equal(taskWatcher?.status, 'active');
      assert.equal(taskWatcher?.target_sender_name, '刘华伶');

      // 10g. Optional reply + `also_investigate: true` sends outbound message AND runs background investigation!
      const actRes = await callApi('POST', `/api/matters/${triage.matter!.id}/act`, {
        action: 'approve',
        also_investigate: true,
        investigation_repos: ['ugflow_lynx'],
        investigation_goal: '回复后复核端上边界情况',
        via: 'web',
      });
      assert.equal(actRes.ok, true, `actRes failed: ${JSON.stringify(actRes)}`);
      assert.equal(sentMessages.length, 1, 'Explicit user reply approval MUST send exactly 1 Feishu message');
      assert.ok(
        sentMessages[0]!.target === 'oc_8f56ba71d1f9baa9e339b1f60381a012' || sentMessages[0]!.target === 'om_grp_bug_1',
        'Reply MUST target the group chat or original message',
      );

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('11. v7.0 Chat-First Agent Task Workbench: Partner Mode ("怎么解决" never hijacks into ghost draft, parses suggested_steps, filters draft_delta), Promote-to-Task + Action Checklist inline execution, Active-Task survival on Feishu reply & message folding, manual Feishu Task export, & recoverable replied matters', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'spy-v70-task-wb-'));
    try {
      const repoPlatform = join(tmp, 'ugflow-platform');
      mkdirSync(join(repoPlatform, '.git'), { recursive: true });
      writeFileSync(join(repoPlatform, 'tce.ts'), 'export const regions = ["LF", "XH"];\n', 'utf8');

      const db = new SpyDb(join(tmp, 'spy.db'));
      const bus = new EventBus();
      const memory = new MemoryManager({ stateDir: tmp });
      memory.write(
        'REPOS.md',
        [
          '# REPOS',
          '## 已发现仓库',
          `- **ugflow-platform** | repo=${repoPlatform} | keywords=ugflow,息流,华6,PPE`,
        ].join('\n'),
      );

      const triggers = defaultTriggersConfig();
      const repos = defaultReposConfig();
      let clockMs = 1_796_050_000_000;
      const now = () => clockMs;

      const cards = new CardStore(db, bus, { triggers, now });
      const cliCalls: Array<{ bin: string; args: string[] }> = [];
      const mockCmd: CommandRunner = {
        async run(bin, args) {
          cliCalls.push({ bin, args });
          if (bin === 'lark-cli' && args[0] === 'task' && args[1] === '+create') {
            return {
              code: 0,
              stdout: JSON.stringify({ data: { task: { guid: 'feishu_task_guid_99', url: 'https://feishu.cn/task/99' } } }),
              stderr: '',
            };
          }
          if (bin === 'git' && args[0] === 'worktree' && args[1] === 'add') {
            const wtPath = args[args.length - 1] ?? join(tmp, 'wt-v70');
            mkdirSync(wtPath, { recursive: true });
            return { code: 0, stdout: '', stderr: '' };
          }
          if (bin === 'git' && args[0] === 'rev-parse') {
            return { code: 0, stdout: 'main\n', stderr: '' };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };

      const executor = new ActionExecutor({ db, cards, bus, triggers, repos, runner: mockCmd, stateDir: tmp, now });
      const delegation = new DelegationEngine({ db, bus, executor, triggers, now });
      const autonomy = new AutonomyEngine({ db, bus, memory, triggers, delegation, now });
      const knowledge = new KnowledgeEngine({ stateDir: tmp, db, bus, memory, now });
      const attention = new AttentionEngine(db, triggers);

      const codexCalls: Array<{ prompt: string; cwd?: string }> = [];
      const mockCodex = {
        async exec(opts: { prompt: string; cwd?: string }) {
          codexCalls.push({ prompt: opts.prompt, cwd: opts.cwd });
          if (opts.prompt.includes('<draft_reply>')) {
            return {
              ok: true,
              threadId: 'thr_v70_1',
              output: null,
              rawText: '<draft_reply>查清楚了：华6 XH 机房副本数为 0，我已在隔离分支补好 XH 机房部署配置，扩容后即可恢复扫码。</draft_reply>',
            };
          }
          if (opts.prompt.includes('<investigation_report>')) {
            return {
              ok: true,
              threadId: 'thr_v70_1',
              output: null,
              rawText: `<investigation_report>${JSON.stringify({
                summary: '华6（XH）机房部署配置缺失导致 ppe_ugflow_master 0 副本，扫码落华6必然 502',
                root_cause: 'ugflow-platform/tce.ts 中仅声明了 LF 1 副本，未给 XH 机房分配 PPE 实例。',
                findings: [{ title: 'tce 机房副本配置', file_path: 'ugflow-platform/tce.ts', lines: 'L1-1', detail: 'XH 机房未配置副本' }],
                next_steps: ['在 ugflow-platform 修改 tce.ts 补齐 XH 机房 1 副本代码配置', '回复任务页2.0群同步华6扩容进度'],
                suggested_reply: '定位到了，华6 XH 机房副本为 0，我马上把多机房配置补齐。',
              })}</investigation_report>`,
            };
          }
          if (opts.prompt.includes('<partner_actions>')) {
            return {
              ok: true,
              threadId: 'thr_v70_1',
              output: null,
              rawText: [
                '根治华6单机房 PPE 扫码路由问题分两步：',
                '1. 先在 `ugflow-platform/tce.ts` 为 XH 机房补齐 1 个副本配置；',
                '2. 发布后在群里同步王绮璇回归华6扫码。',
                `<partner_actions>${JSON.stringify({
                  steps: [
                    { kind: 'worktree_fix', title: '补齐 ugflow-platform XH 机房副本配置', detail: '修改 tce.ts 增加 XH=1 副本并跑校验', repo: 'ugflow-platform' },
                    { kind: 'feishu_reply', title: '同步王绮璇华6修复结论', detail: '告知华6已补齐副本' },
                  ],
                })}</partner_actions>`,
              ].join('\n'),
            };
          }
          return {
            ok: true,
            threadId: 'thr_v70_1',
            output: null,
            rawText:
              '<twin_action>{"kind":"propose_matter","matter_kind":"reply","category":"fact","title":"核对华6单机房 PPE 的息流扫码路由","judgment":"TCE 显示 XH 为 0 副本，需核对路由与机房配置","confidence":0.85,"draft_text":"我核对一下华6单机房路由。","evidence":[]}</twin_action>',
          };
        },
        async resume(opts: { threadId: string; prompt: string; cwd?: string }) {
          return this.exec({ prompt: opts.prompt, cwd: opts.cwd });
        },
      };

      const twin = new TwinAgent({
        stateDir: tmp,
        db,
        bus,
        cards,
        memory,
        codex: mockCodex,
        cmd: mockCmd,
        executor,
        delegation,
        autonomy,
        knowledge,
        now,
      });

      const logger = new SpyLogger(join(tmp, 'logs'));
      const srv = createSpyServer({
        logger,
        db,
        cards,
        attention,
        bus,
        memory,
        executor,
        delegation,
        autonomy,
        knowledge,
        twin,
        now,
      });

      const callApi = (
        method: string,
        urlPath: string,
        body?: Record<string, unknown>,
      ): Promise<Record<string, unknown>> =>
        new Promise((resolvePromise) => {
          const fakeSocket = new Socket();
          const req = new IncomingMessage(fakeSocket);
          req.method = method;
          req.url = urlPath;
          req.headers = { 'content-type': 'application/json' };
          const res = new ServerResponse(req);
          const chunks: Buffer[] = [];
          (res as unknown as { write: (c: unknown) => boolean }).write = (c: unknown) => {
            if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
            return true;
          };
          (res as unknown as { end: (c?: unknown) => ServerResponse }).end = (c?: unknown) => {
            if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: Record<string, unknown> = {};
            try {
              parsed = JSON.parse(text) as Record<string, unknown>;
            } catch {
              parsed = { raw: text };
            }
            resolvePromise(parsed);
            return res;
          };
          srv.server.emit('request', req, res);
          if (body !== undefined) {
            req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
          }
          req.emit('end');
        });

      // Seed 任务页2.0 group + incoming peer message
      const grpSess = db.upsertSession(
        { session_key: 'lark:7703828953064017087', kind: 'lark', subkind: 'group', title: '任务页2.0 息流问题反馈群' },
        clockMs,
      );
      const { message: peerMsg } = db.upsertSessionMessage({
        session_key: grpSess.session_key,
        ext_id: 'om_task2_1',
        role: 'peer',
        sender_id: 'u_wqx',
        sender_name: '王绮璇',
        content: '@马俊杰 息流华6这个怎么搞哇',
        rich_meta: {},
        created_at: clockMs,
      });
      const triage = await twin.processIncomingLarkMessage(grpSess, peerMsg);
      assert.ok(triage.matter);
      assert.equal(triage.matter!.is_task, false);

      // 11a. Partner Mode Chat ("怎么解决") -> real engineering answer, ZERO "已生成幽灵草稿", parses suggested_steps!
      const chatRes = await callApi('POST', `/api/sessions/${encodeURIComponent(grpSess.session_key)}/message`, {
        mode: 'whisper',
        text: '怎么解决',
        partner_mode: true,
        matter_id: triage.matter!.id,
        via: 'web',
      });
      assert.equal(chatRes.ok, true);
      const asstMsg = chatRes.assistant_message as {
        content: string;
        rich_meta: {
          partner_mode?: boolean;
          suggested_steps?: Array<{ kind: string; title: string }>;
          trace_steps?: Array<{ kind: string }>;
        };
      };
      assert.ok(asstMsg.content.includes('ugflow-platform/tce.ts'), 'Partner mode MUST return real engineering solution');
      assert.ok(!asstMsg.content.includes('已生成幽灵草稿'), 'Partner mode MUST NEVER hijack into ghost draft notice!');
      assert.equal(asstMsg.rich_meta.partner_mode, true);
      assert.equal(asstMsg.rich_meta.suggested_steps?.length, 2);
      assert.equal(
        (asstMsg.rich_meta.trace_steps ?? []).some((t) => t.kind === 'draft_delta' || t.kind === 'reasoning_delta'),
        false,
        'Clean trace_steps MUST strictly exclude draft_delta/reasoning_delta garbage',
      );
      assert.equal(
        cliCalls.filter((c) => c.bin === 'lark-cli').length,
        0,
        'Partner chat MUST NOT call lark-cli send or task create',
      );

      // 11b. Promote Matter -> Persistent Problem-Solving Task (`🎯 任务中`) + auto-investigate + auto checklist!
      const promoRes = await callApi('POST', `/api/matters/${triage.matter!.id}/promote-task`, {
        repos: ['ugflow-platform'],
        auto_investigate: true,
        sync: true,
      });
      assert.equal(promoRes.ok, true);
      const taskM = promoRes.matter as {
        id: string;
        is_task: boolean;
        task_stage: string;
        task_steps: Array<{ id: string; kind: string; title: string; status: string }>;
      };
      assert.equal(taskM.is_task, true);
      assert.equal(taskM.task_stage, 'working');
      assert.ok(taskM.task_steps.length >= 2, 'Promoting to task with investigation MUST auto-populate Action Checklist');
      assert.ok(taskM.task_steps.some((s) => s.kind === 'worktree_fix'));
      assert.ok(taskM.task_steps.some((s) => s.kind === 'feishu_reply'));

      // 11c. Q4 + Q10: Replying in Feishu NEVER dismisses an active Task, AND new peer messages fold into it!
      clockMs += 10_000;
      db.upsertSessionMessage({
        session_key: grpSess.session_key,
        ext_id: 'om_me_followup',
        role: 'me',
        sender_name: '我',
        content: '@王绮璇 帮忙抓个包看下华6请求',
        rich_meta: {},
        created_at: clockMs,
      });
      const dismissedList = delegation.resolveMattersExternally(grpSess.session_key, { selfMsgTs: clockMs });
      assert.equal(dismissedList.length, 0, 'Active persistent Task MUST NOT be dismissed when user replies in Feishu!');
      const recon = delegation.reconcileOpenConversationMatters();
      assert.equal(recon.dismissedReplied, 0, 'Reconciliation MUST preserve active persistent Tasks!');
      assert.equal(db.getMatter(taskM.id)?.status !== 'dismissed', true);

      // New incoming peer message folds into active Task (unread++) without creating duplicate Inbox Matter!
      clockMs += 10_000;
      const { message: peerMsg2 } = db.upsertSessionMessage({
        session_key: grpSess.session_key,
        ext_id: 'om_task2_2',
        role: 'peer',
        sender_id: 'u_wqx',
        sender_name: '王绮璇',
        content: '抓包日志发群里了，确实返回 502',
        rich_meta: {},
        created_at: clockMs,
      });
      const folded = await twin.processIncomingLarkMessage(grpSess, peerMsg2);
      assert.equal(folded.matter?.id, taskM.id, 'New message in active-task chat MUST fold into the active Task');
      assert.equal(db.getMatter(taskM.id)?.task_unread_count, 1);

      // 11d. Q7: Execute checklist steps inline inside the same Task stream (`worktree_fix` & `feishu_reply`)
      const wtStep = taskM.task_steps.find((s) => s.kind === 'worktree_fix')!;
      const runWtRes = await callApi('POST', `/api/matters/${taskM.id}/task/steps`, {
        action: 'run',
        step_id: wtStep.id,
      });
      assert.equal(runWtRes.ok, true);
      const wtStepAfter = (runWtRes.matter as { task_steps: Array<{ id: string; status: string; worktree_session_key?: string }> }).task_steps.find(
        (s) => s.id === wtStep.id,
      );
      assert.equal(wtStepAfter?.status, 'done');
      assert.ok(wtStepAfter?.worktree_session_key?.startsWith('codex:'));
      const sessMsgsAfterWt = db.listSessionMessages(grpSess.session_key, 30);
      assert.ok(
        sessMsgsAfterWt.some((m) => m.rich_meta?.worktree_session_key === wtStepAfter?.worktree_session_key),
        'Running worktree_fix step MUST post inline worktree card right inside the Task chat stream',
      );

      const replyStep = taskM.task_steps.find((s) => s.kind === 'feishu_reply')!;
      const runReplyRes = await callApi('POST', `/api/matters/${taskM.id}/task/steps`, {
        action: 'run',
        step_id: replyStep.id,
      });
      assert.equal(runReplyRes.ok, true);
      assert.ok(
        (runReplyRes.matter as { draft_text: string }).draft_text.includes('XH 机房'),
        'Running feishu_reply step MUST draft grounded reply without sending!',
      );
      assert.equal(
        cliCalls.filter((c) => c.bin === 'lark-cli' && c.args.some((a) => a.includes('+messages-'))).length,
        0,
        'Drafting reply step MUST NEVER auto-send to Feishu',
      );

      // 11e. Q8: Manual on-demand export to external Feishu Task (`lark-cli task +create`)
      assert.equal(cliCalls.filter((c) => c.bin === 'lark-cli' && c.args[0] === 'task').length, 0);
      const expRes = await callApi('POST', `/api/matters/${taskM.id}/export-feishu-task`, {});
      assert.equal(expRes.ok, true);
      assert.equal(expRes.external_task_id, 'feishu_task_guid_99');
      assert.equal(db.getMatter(taskM.id)?.external_task_id, 'feishu_task_guid_99');

      // 11f. Q4: Non-task `human_replied_in_feishu` dismissed Matter stays recoverable in `bootstrap-state.recentHandledMatters`!
      const otherSess = db.upsertSession(
        { session_key: 'lark:oc_replied_recoverable', kind: 'lark', subkind: 'group', title: '刘华伶, 翁澜锋, 马俊杰' },
        clockMs,
      );
      db.upsertMatter({
        ...db.getMatter(taskM.id)!,
        id: 'mtr_replied_rec_1',
        origin_session_key: otherSess.session_key,
        origin_title: otherSess.title,
        is_task: false,
        task_stage: null,
        task_steps: [],
        status: 'dismissed',
        resolved_via: 'human_replied_in_feishu',
        title: '核对剧本入口卡在哪个请求',
        updated_at: clockMs,
        created_at: clockMs,
      });
      const boot = await callApi('GET', '/api/bootstrap-state');
      const recentHandled = (boot.recentHandledMatters as Array<{ id: string }>) || [];
      assert.ok(
        recentHandled.some((m) => m.id === 'mtr_replied_rec_1'),
        'Recently human_replied_in_feishu Matter MUST remain recoverable in bootstrap-state.recentHandledMatters!',
      );

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('12. v8.0 Autonomous Engineering Autopilot: Feishu Vision multimodal images, 3-tier global/per-task modes, ENV_NO_AUTH_ERR blocker -> 1-click approve & relay wakeup -> PPE auto-deploy -> auto-close, & hard prod_approval redline guard', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'v8-autopilot-'));
    try {
      let clockMs = Date.UTC(2026, 10, 30, 10, 0, 0);
      const now = () => clockMs;
      const triggers = defaultTriggersConfig();
      const repos = defaultReposConfig();
      const db = new SpyDb(join(tmp, 'spy.db'));
      const bus = new EventBus();
      const cards = new CardStore(db, bus, { triggers, now });
      const memory = new MemoryManager({ stateDir: tmp });
      const attention = new AttentionEngine(db, triggers);
      const knowledge = new KnowledgeEngine({ stateDir: tmp, db, bus, memory, now });

      const repoRoot = join(tmp, 'repos', 'lr-activity-server');
      mkdirSync(join(repoRoot, 'server'), { recursive: true });
      writeFileSync(join(repoRoot, 'server', 'participation.ts'), 'export const script629 = true;\n');
      memory.write(
        'REPOS.md',
        `# Local Repositories\n- **lr-activity-server** (\`${repoRoot}\`): 活动剧本与 PPE 扫码参与服务\n`,
      );

      const cliCalls: Array<{ bin: string; args: string[]; cwd?: string }> = [];
      const mockCmd: CommandRunner = {
        async run(bin, args, opts) {
          cliCalls.push({ bin, args: [...args], cwd: opts?.cwd });
          if (bin === 'lark-cli' && args.includes('+messages-resources-download')) {
            const outIdx = args.indexOf('--output');
            const outArg = outIdx >= 0 ? args[outIdx + 1] : '';
            // Enforce real `lark-cli` rule: --output MUST be a relative path (no leading '/', no '..')!
            if (!outArg || outArg.startsWith('/') || outArg.includes('..')) {
              return { code: 1, stdout: '', stderr: 'output path must be relative' };
            }
            const resolvedOut = opts?.cwd ? join(opts.cwd, outArg) : outArg;
            writeFileSync(resolvedOut, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
            return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
          }
          if (bin === 'lark-cli' && (args.includes('+messages-send') || args.includes('+messages-reply'))) {
            return {
              code: 0,
              stdout: JSON.stringify({ data: { message_id: `om_auto_sent_${cliCalls.length}` } }),
              stderr: '',
            };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };

      const executor = new ActionExecutor({
        db,
        cards,
        bus,
        triggers,
        repos,
        runner: mockCmd,
        stateDir: tmp,
        now,
      });
      const delegation = new DelegationEngine({
        db,
        bus,
        executor,
        triggers,
        now,
      });
      const autonomy = new AutonomyEngine({
        db,
        bus,
        memory,
        triggers,
        delegation,
        now,
      });

      // 12a. Feishu Vision Pipeline: extract image_key from rich-text post & download to mediaDir
      const extractedKeys = extractImageKeysFromFeishuPayload({
        msg_type: 'post',
        content: JSON.stringify({
          zh_cn: {
            content: [[{ tag: 'text', text: '629 扫码报错截图' }, { tag: 'img', image_key: 'img_v3_02a_629_err' }]],
          },
        }),
      });
      assert.deepEqual(extractedKeys, ['img_v3_02a_629_err']);

      const mediaDir = join(tmp, 'media');
      const sync = new FeishuMirrorSync({
        db,
        bus,
        cmd: mockCmd,
        triggers: defaultTriggersConfig(),
        mediaDir,
        now,
      });
      const dl = await sync.downloadMessageImages({
        message_id: 'om_629_screenshot_1',
        chat_id: 'oc_8f56ba71d1f9baa9e339b1f60381a012',
        chat_type: 'group',
        sender_id: 'u_lhl',
        sender_name: '刘华伶',
        text: '[图片] 629 剧本扫码还是报错',
        image_keys: extractedKeys,
        create_time: clockMs,
      });
      assert.deepEqual(dl.imageKeys, ['img_v3_02a_629_err']);
      assert.equal(dl.localImages.length, 1);
      assert.ok(existsSync(dl.localImages[0]!), 'Feishu screenshot MUST be downloaded into mediaDir');

      // Mock Codex capturing received imagePaths & timeout across turns and driving realistic 629 Autopilot flow
      const codexTurns: Array<{ prompt: string; imagePaths?: string[]; sandboxMode?: string; stallTimeoutMs?: number }> = [];
      let autopilotTurnCount = 0;
      const mockCodex = {
        async exec(opts: { prompt: string; cwd?: string; imagePaths?: string[]; sandboxMode?: string; stallTimeoutMs?: number }) {
          codexTurns.push({
            prompt: opts.prompt,
            imagePaths: opts.imagePaths,
            sandboxMode: opts.sandboxMode,
            stallTimeoutMs: opts.stallTimeoutMs,
          });
          if (opts.prompt.includes('Autonomous Engineering Autopilot')) {
            autopilotTurnCount += 1;
            if (opts.prompt.includes('回滚线上 prod 网关')) {
              return {
                ok: true,
                threadId: 'thr_v8_prod_1',
                output: null,
                rawText:
                  '<autopilot_result>{"outcome":"needs_human_approval","summary":"涉及线上 prod 网关规则回滚，触发最高安全红线暂停","detail":"需人工确认线上变更单后再执行。","ppe_env":"","files_changed":0,"tests_passed":"","blocker":{"kind":"prod_approval","summary":"禁止自动操作线上 prod 网关，请本人拍板","target_person":"本人","request_message":"准备回滚线上 prod 网关","resume_instruction":"本人审批通过后手动执行"},"notify_message":""}</autopilot_result>',
              };
            }
            if (autopilotTurnCount === 1) {
              return {
                ok: true,
                threadId: 'thr_v8_629_1',
                output: null,
                rawText:
                  '<autopilot_result>{"outcome":"blocked_external","summary":"已定位并修复 629 剧本扫码 ActPassport RPC 校验回归（改 7 文件、10/10 单测通过、SCM 包已构好），发 PPE 泳道遇缺权限阻塞","detail":"移除了扫码读取参与信息时的多余 ActPassport RPC 校验，保留参与时登录限制。目标泳道 ppe_26_annual_rank_activity 返回 ENV_NO_AUTH_ERR。","ppe_env":"ppe_26_annual_rank_activity","files_changed":7,"tests_passed":"10/10","blocker":{"kind":"missing_permission","summary":"目标泳道 ppe_26_annual_rank_activity 返回 ENV_NO_AUTH_ERR，缺少操作员权限","target_person":"翁澜锋","request_message":"@翁澜锋 麻烦给 majunjie.m4kemav 加一下 ppe_26_annual_rank_activity 的环境操作员权限，代码已改完且 10 项测试通过，SCM 包已构好，授权后我马上发布验证。","resume_instruction":"拿到操作员权限后把已构好的 SCM 包发布到 ppe_26_annual_rank_activity 并验证 629 扫码接口"},"notify_message":""}</autopilot_result>',
              };
            }
            return {
              ok: true,
              threadId: 'thr_v8_629_1',
              output: null,
              rawText:
                '<autopilot_result>{"outcome":"resolved_and_deployed_ppe","summary":"已将 SCM 包成功发布至 ppe_26_annual_rank_activity 并自测通过，通知对方复测","detail":"翁澜锋授权到位后已完成泳道部署，剧本 629 扫码接口 200 正常返回。","ppe_env":"ppe_26_annual_rank_activity","files_changed":7,"tests_passed":"10/10","blocker":null,"notify_message":"@刘华伶 629 剧本的 PPE 修复已发到 ppe_26_annual_rank_activity 泳道了，可以重新扫码验证一下。"}</autopilot_result>',
            };
          }
          return {
            ok: true,
            threadId: 'thr_v8_triage',
            output: null,
            rawText:
              '<twin_action>{"kind":"propose_matter","matter_kind":"investigation","category":"fact","title":"排查剧本 629 在 PPE 泳道扫码报错","judgment":"疑似近期 ActPassport RPC 校验改动导致众测设备被拦","confidence":0.9,"draft_text":"","evidence":[]}</twin_action>',
          };
        },
        async resume(opts: { threadId: string; prompt: string; cwd?: string; imagePaths?: string[]; sandboxMode?: string; stallTimeoutMs?: number }) {
          return this.exec({
            prompt: opts.prompt,
            cwd: opts.cwd,
            imagePaths: opts.imagePaths,
            sandboxMode: opts.sandboxMode,
            stallTimeoutMs: opts.stallTimeoutMs,
          });
        },
      };

      const twin = new TwinAgent({
        stateDir: tmp,
        db,
        bus,
        cards,
        memory,
        codex: mockCodex,
        cmd: mockCmd,
        executor,
        delegation,
        autonomy,
        knowledge,
        now,
      });

      const logger = new SpyLogger(join(tmp, 'logs'));
      const srv = createSpyServer({
        logger,
        db,
        cards,
        attention,
        bus,
        memory,
        executor,
        delegation,
        autonomy,
        knowledge,
        twin,
        now,
      });

      const callApi = (
        method: string,
        urlPath: string,
        body?: Record<string, unknown>,
      ): Promise<Record<string, unknown>> =>
        new Promise((resolvePromise) => {
          const fakeSocket = new Socket();
          const req = new IncomingMessage(fakeSocket);
          req.method = method;
          req.url = urlPath;
          req.headers = { 'content-type': 'application/json' };
          const res = new ServerResponse(req);
          const chunks: Buffer[] = [];
          (res as unknown as { write: (c: unknown) => boolean }).write = (c: unknown) => {
            if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
            return true;
          };
          (res as unknown as { end: (c?: unknown) => ServerResponse }).end = (c?: unknown) => {
            if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: Record<string, unknown> = {};
            try {
              parsed = JSON.parse(text) as Record<string, unknown>;
            } catch {
              parsed = { raw: text };
            }
            resolvePromise(parsed);
            return res;
          };
          srv.server.emit('request', req, res);
          if (body !== undefined) {
            req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
          }
          req.emit('end');
        });

      // 12b. 2-Tier Global Mode API ('default' = ask me like before | 'auto' = AI advances, asks on sensitive) + legacy alias sync
      const mDef = await callApi('POST', '/api/autopilot/mode', { mode: 'default' });
      assert.equal(mDef.ok, true);
      assert.equal(mDef.globalAutopilotMode, 'default');
      assert.equal((mDef.globalPause as { paused: boolean }).paused, true);

      const mAuto = await callApi('POST', '/api/autopilot/mode', { mode: 'auto' });
      assert.equal(mAuto.ok, true);
      assert.equal(mAuto.globalAutopilotMode, 'auto');
      assert.equal((mAuto.globalPause as { paused: boolean }).paused, false);

      // Legacy alias compatibility ('review' -> 'default', 'autopilot' -> 'auto')
      const mLegacyAuto = await callApi('POST', '/api/autopilot/mode', { mode: 'autopilot' });
      assert.equal(mLegacyAuto.globalAutopilotMode, 'auto');
      const mLegacyDef = await callApi('POST', '/api/autopilot/mode', { mode: 'review' });
      assert.equal(mLegacyDef.globalAutopilotMode, 'default');
      const boot0 = await callApi('GET', '/api/bootstrap-state');
      assert.equal(boot0.globalAutopilotMode, 'default');

      // Seed real oc_8f56ba71d1f9baa9e339b1f60381a012 group with downloaded screenshot in rich_meta.local_images!
      const grpSess = db.upsertSession(
        {
          session_key: 'lark:oc_8f56ba71d1f9baa9e339b1f60381a012',
          kind: 'lark',
          subkind: 'group',
          title: '刘华伶, 翁澜锋, 马俊杰',
        },
        clockMs,
      );
      const { message: imgMsg } = db.upsertSessionMessage({
        session_key: grpSess.session_key,
        ext_id: 'om_629_screenshot_1',
        role: 'peer',
        sender_id: 'u_lhl',
        sender_name: '刘华伶',
        content: '@马俊杰 [图片] 629 剧本扫码还是报错，帮忙看下',
        rich_meta: {
          is_at_me: true,
          image_keys: dl.imageKeys,
          local_images: dl.localImages,
        },
        created_at: clockMs,
      });
      const triage629 = await twin.processIncomingLarkMessage(grpSess, imgMsg);
      assert.ok(triage629.matter, 'Triage MUST create a Matter for the 629 screenshot bug report');
      assert.ok(
        codexTurns[0]?.imagePaths?.includes(dl.localImages[0]!),
        'Even initial Feishu triage MUST receive downloaded screenshot via multimodal imagePaths!',
      );
      const seededMatter = db.upsertMatter({
        ...triage629.matter!,
        is_task: true,
        task_stage: 'working',
        task_steps: [],
        updated_at: clockMs,
      });

      // 12c. In `auto_work` mode: run Autopilot -> passes multimodal screenshot to Codex, hits ENV_NO_AUTH_ERR,
      // does NOT auto-send Feishu yet, populates ppe_env + timeline + blocker, ZERO manual homework steps!
      const run1 = await callApi('POST', `/api/matters/${seededMatter.id}/autopilot/run`, {
        repos: ['lr-activity-server'],
        sync: true,
      });
      assert.equal(run1.ok, true);
      const autopilotFirstTurn = codexTurns.find((t) => t.prompt.includes('Autonomous Engineering Autopilot'));
      assert.ok(
        autopilotFirstTurn?.imagePaths?.includes(dl.localImages[0]!),
        'Autopilot Codex turn MUST receive downloaded Feishu screenshot via multimodal imagePaths!',
      );
      const feishuSendsBeforeApprove = cliCalls.filter(
        (c) => c.bin === 'lark-cli' && (c.args.includes('+messages-send') || c.args.includes('+messages-reply')),
      );
      assert.equal(feishuSendsBeforeApprove.length, 0, 'auto_work mode MUST pause for approval before sending external permission request');

      const mAfterRun1 = run1.matter as {
        ppe_env: string | null;
        autopilot_blocker: { kind: string; auto_requested?: boolean; target_person?: string | null } | null;
        autopilot_timeline: Array<{ kind: string; label: string }>;
        task_steps: Array<{ kind: string }>;
        draft_text: string;
      };
      assert.equal(mAfterRun1.ppe_env, 'ppe_26_annual_rank_activity');
      assert.equal(mAfterRun1.autopilot_blocker?.kind, 'missing_permission');
      assert.equal(mAfterRun1.autopilot_blocker?.target_person, '翁澜锋');
      assert.equal(mAfterRun1.autopilot_blocker?.auto_requested, false);
      assert.ok(mAfterRun1.autopilot_timeline.length >= 2);
      assert.equal(
        (mAfterRun1.task_steps ?? []).some((s) => s.kind === 'manual'),
        false,
        'Autopilot MUST NEVER generate passive manual human homework items',
      );
      assert.ok(mAfterRun1.draft_text.includes('ppe_26_annual_rank_activity'));

      // 1-click Approve & Arm Relay -> sends 1 Feishu message & arms auto_requested = true!
      const relayRes = await callApi('POST', `/api/matters/${seededMatter.id}/autopilot/approve-relay`, {});
      assert.equal(relayRes.ok, true);
      const feishuSendsAfterApprove = cliCalls.filter(
        (c) => c.bin === 'lark-cli' && (c.args.includes('+messages-send') || c.args.includes('+messages-reply')),
      );
      assert.equal(feishuSendsAfterApprove.length, 1, '1-click approve-relay MUST send permission request once');
      const mArmed = db.getMatter(seededMatter.id)!;
      assert.equal(mArmed.task_stage, 'waiting');
      assert.equal(mArmed.autopilot_blocker?.auto_requested, true);

      // 12d. Set per-task mode to `auto`, simulate colleague replying "加好了，可以发了" ->
      // Relay automatically wakes up Autopilot, finishes PPE deploy & auto-notifies peer ->
      // Peer confirms "好了，629 正常能进去了" -> Task auto-closes!
      const patchMode = await callApi('PATCH', `/api/matters/${seededMatter.id}/autopilot`, { mode: 'auto' });
      assert.equal(patchMode.ok, true);
      assert.equal((patchMode.matter as { autopilot_mode: string }).autopilot_mode, 'auto');

      clockMs += 15_000;
      const { message: permReply } = db.upsertSessionMessage({
        session_key: grpSess.session_key,
        ext_id: 'om_wlf_perm_ok',
        role: 'peer',
        sender_id: 'u_wlf',
        sender_name: '翁澜锋',
        content: '加好了，操作员权限已经给了，可以发 PPE 了',
        rich_meta: {},
        created_at: clockMs,
      });
      await twin.processIncomingLarkMessage(grpSess, permReply);

      // Wait briefly for the fire-and-forget relay runAutopilotCycle to complete
      for (let i = 0; i < 40; i += 1) {
        if (autopilotTurnCount >= 2 && db.getMatter(seededMatter.id)?.autopilot_blocker === null) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(autopilotTurnCount, 2, 'Colleague reply MUST auto-wake Autopilot to resume blocked PPE deploy!');
      const feishuSendsAfterRelay = cliCalls.filter(
        (c) => c.bin === 'lark-cli' && (c.args.includes('+messages-send') || c.args.includes('+messages-reply')),
      );
      assert.equal(feishuSendsAfterRelay.length, 2, 'Autopilot mode MUST auto-notify peer once PPE is deployed');
      const mAfterDeploy = db.getMatter(seededMatter.id)!;
      assert.equal(mAfterDeploy.autopilot_blocker, null);
      assert.equal(mAfterDeploy.task_stage, 'waiting');
      assert.ok(mAfterDeploy.autopilot_timeline?.some((e) => e.kind === 'relay_resume'));
      assert.ok(mAfterDeploy.autopilot_timeline?.some((e) => e.kind === 'build_ppe'));
      assert.ok(mAfterDeploy.autopilot_timeline?.some((e) => e.kind === 'notify'));

      // Peer confirms resolution -> Task auto-closes!
      clockMs += 20_000;
      const { message: verifyOk } = db.upsertSessionMessage({
        session_key: grpSess.session_key,
        ext_id: 'om_lhl_verified',
        role: 'peer',
        sender_id: 'u_lhl',
        sender_name: '刘华伶',
        content: '好了，629 正常能进去了，验证通过！',
        rich_meta: {},
        created_at: clockMs,
      });
      await twin.processIncomingLarkMessage(grpSess, verifyOk);
      const mClosed = db.getMatter(seededMatter.id)!;
      assert.equal(mClosed.task_stage, 'resolved');
      assert.equal(mClosed.status, 'dismissed');
      assert.equal(mClosed.resolved_via, 'task_resolved');

      // 12e. Hard Redline Guard: Even in global `auto` mode, `prod_approval` NEVER auto-sends or deploys prod!
      await callApi('POST', '/api/autopilot/mode', { mode: 'auto' });
      const prodMatter = db.upsertMatter({
        ...seededMatter,
        id: 'mtr_prod_redline_guard',
        category: 'commitment',
        status: 'pending_approval',
        title: '回滚线上 prod 网关配置',
        judgment: '涉及线上生产环境',
        draft_text: '',
        is_task: true,
        task_stage: 'working',
        task_steps: [],
        autopilot_mode: null,
        autopilot_blocker: null,
        autopilot_timeline: [],
        ppe_env: null,
        created_at: clockMs,
        updated_at: clockMs,
      });
      const sendsBeforeProd = cliCalls.filter(
        (c) => c.bin === 'lark-cli' && (c.args.includes('+messages-send') || c.args.includes('+messages-reply')),
      ).length;
      const prodRun = await callApi('POST', `/api/matters/${prodMatter.id}/autopilot/run`, { sync: true });
      assert.equal(prodRun.ok, true);
      const sendsAfterProd = cliCalls.filter(
        (c) => c.bin === 'lark-cli' && (c.args.includes('+messages-send') || c.args.includes('+messages-reply')),
      ).length;
      assert.equal(sendsAfterProd, sendsBeforeProd, 'Hard prod_approval redline MUST NEVER auto-send even in autopilot mode!');
      const mProd = db.getMatter(prodMatter.id)!;
      assert.equal(mProd.autopilot_blocker?.kind, 'prod_approval');
      assert.equal(mProd.autopilot_blocker?.auto_requested, false);
      assert.ok(mProd.autopilot_timeline?.some((e) => e.kind === 'blocked'));

      // 12f. Autopilot turn timeout >= 10min (600_000ms) + Isolated-Worktree Sentinel Escape Hatch verification
      const apTurnCheck = codexTurns.find((t) => t.prompt.includes('Autonomous Engineering Autopilot'));
      assert.equal(apTurnCheck?.stallTimeoutMs, 600_000, 'Autopilot MUST pass 10-min timeout (600_000ms), never 3-min cutoff');

      const shimMgr = new SentinelShimManager(tmp);
      const shimEnv = { ...process.env, ...shimMgr.buildGuardedEnv(join(tmp, 'sentinel-test.jsonl')) };
      const wtDir = join(tmp, 'worktrees', 'autopilot-test-1');
      mkdirSync(wtDir, { recursive: true });
      const gitShim = join(shimMgr.binDir, 'git');
      const larkShim = join(shimMgr.binDir, 'lark-cli');
      const bytedShim = join(shimMgr.binDir, 'bytedcli');

      // Outside worktree -> git commit MUST be blocked (exit 42)
      const outsideGit = spawnSync(gitShim, ['commit', '-m', 'nope'], { cwd: repoRoot, env: shimEnv, encoding: 'utf8' });
      assert.equal(outsideGit.status, 42, 'git commit outside isolated worktree MUST stay blocked by Sentinel');
      // Inside worktree -> git commit MUST NOT be intercepted by Sentinel (status !== 42)
      const insideGit = spawnSync(gitShim, ['commit', '-m', 'fix'], { cwd: wtDir, env: shimEnv, encoding: 'utf8' });
      assert.notEqual(insideGit.status, 42, 'git commit inside <stateDir>/worktrees/* MUST NOT be intercepted by Sentinel');
      // Inside worktree -> git push origin main MUST STILL be blocked (exit 42)
      const pushMain = spawnSync(gitShim, ['push', 'origin', 'main'], { cwd: wtDir, env: shimEnv, encoding: 'utf8' });
      assert.equal(pushMain.status, 42, 'git push to main MUST stay blocked even inside isolated worktree');
      // Inside worktree -> bytedcli prod release MUST STILL be blocked (exit 42)
      const bytedProd = spawnSync(bytedShim, ['tce', 'release', 'prod'], { cwd: wtDir, env: shimEnv, encoding: 'utf8' });
      assert.equal(bytedProd.status, 42, 'bytedcli prod mutation MUST stay blocked even inside isolated worktree');
      // Inside worktree -> lark-cli send MUST STILL be blocked (exit 42)
      const larkSend = spawnSync(larkShim, ['im', '+messages-send', '--chat-id', 'oc_x', '--text', 'hi'], {
        cwd: wtDir,
        env: shimEnv,
        encoding: 'utf8',
      });
      assert.equal(larkSend.status, 42, 'lark-cli outbound send MUST stay blocked even inside isolated worktree');

      // 12g. Persistent SpyLogger + GET /api/logs (JSON & text tail + crash.log) verification
      logger.info('autopilot', 'E2E diagnostic log test', { matterId: seededMatter.id });
      logger.fatal('process', 'Simulated crash trace test', { code: 1 });
      assert.ok(existsSync(logger.logFilePath), 'engine.log MUST be persisted under <stateDir>/logs/');
      assert.ok(existsSync(logger.jsonlFilePath), 'engine.jsonl MUST be persisted under <stateDir>/logs/');
      assert.ok(existsSync(logger.crashLogPath), 'crash.log MUST be persisted on fatal events');
      const logsJson = await callApi('GET', '/api/logs?lines=50&scope=autopilot');
      assert.equal(logsJson.ok, true);
      const logEntries = (logsJson.entries as Array<{ scope: string; msg: string }>) || [];
      assert.ok(logEntries.some((e) => e.msg.includes('E2E diagnostic log test')));
      assert.ok(String(logsJson.crash_tail || '').includes('Simulated crash trace test'));

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('13. v8.1 Autopilot Integrity: memory-cited repo beats alphabetical first repo, immediate worktree binding, mid-cycle error recovery, & orphan worktree/dangling timeline reconciliation', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'v81-autopilot-integrity-'));
    try {
      let clockMs = 1_796_050_000_000;
      const now = () => clockMs;
      const triggers = defaultTriggersConfig();
      const repos = defaultReposConfig();
      const db = new SpyDb(':memory:');
      const bus = new EventBus();
      const cards = new CardStore(db, bus, { triggers, now });
      const memory = new MemoryManager({ stateDir: tmp });
      const knowledge = new KnowledgeEngine({ stateDir: tmp, db, bus, memory, now });

      // Create two fake local git work repos: alphabetically-first `supamec-harness-aiden` vs cited `dev_platform`
      const aidenRepo = join(tmp, 'repos', 'supamec-harness-aiden');
      const devPlatformRepo = join(tmp, 'repos', 'dev_platform');
      mkdirSync(join(aidenRepo, '.git'), { recursive: true });
      mkdirSync(join(devPlatformRepo, '.git'), { recursive: true });

      db.upsertKnowledgeSource({
        id: 'ks_aiden_repo',
        slug: 'supamec-harness-aiden',
        title: 'supamec-harness-aiden',
        source_kind: 'local_code',
        origin_input: aidenRepo,
        local_path: aidenRepo,
        summary: 'Aiden harness CLI',
        tags: ['aiden'],
        wiki_links: [],
        source_file_path: '',
        tree_file_path: '',
        wiki_file_path: '',
        node_count: 1,
        ingested_via: 'deterministic_parser',
        origin_mode: 'manual',
        scope: 'work',
        category: 'project',
        created_at: clockMs,
        updated_at: clockMs,
      });
      const devKs = db.upsertKnowledgeSource({
        id: 'ks_dev_platform',
        slug: 'dev-platform',
        title: 'dev_platform | Eden Monorepo',
        source_kind: 'local_code',
        origin_input: devPlatformRepo,
        local_path: devPlatformRepo,
        summary: 'Eden Monorepo 资源组上传与新建资源弹窗拆包逻辑',
        tags: ['lottie', 'eden'],
        wiki_links: [],
        source_file_path: '',
        tree_file_path: '',
        wiki_file_path: '',
        node_count: 1,
        ingested_via: 'deterministic_parser',
        origin_mode: 'manual',
        scope: 'work',
        category: 'project',
        created_at: clockMs,
        updated_at: clockMs,
      });

      const createdWorktrees: Array<{ repoPath: string; wtPath: string; branchName: string }> = [];
      const mockWorktree = {
        async fetch() {},
        async create(repoPath: string, wtPath: string, _base: string, branchName: string) {
          mkdirSync(wtPath, { recursive: true });
          createdWorktrees.push({ repoPath, wtPath, branchName });
        },
        async remove() {},
        async rebaseDryRun() {
          return { ok: true, conflicts: [] };
        },
        async rebase() {
          return { ok: true };
        },
        async diffStat() {
          return { files: 0, insertions: 0, deletions: 0, changedFiles: [], diff: '' };
        },
        async changedFiles() {
          return [];
        },
        async fileSha() {
          return 'sha_file';
        },
        async headSha() {
          return 'sha_head';
        },
        async commitAll() {
          return 'sha_commit';
        },
        async push() {},
      };

      const mockCmd = {
        async run() {
          return { code: 0, stdout: 'main\n', stderr: '' };
        },
      };

      let shouldThrowInCodex = false;
      let observedWtKeyDuringTurn = '';
      let inspectingMatterId = '';
      const mockCodex = {
        async exec(opts: { prompt: string; cwd?: string }) {
          if (inspectingMatterId) {
            observedWtKeyDuringTurn =
              db.getMatter(inspectingMatterId)?.investigation_report?.worktree_session_key ?? '';
          }
          if (shouldThrowInCodex) {
            throw new Error('simulated codex crash mid-turn');
          }
          return {
            ok: true,
            threadId: 'thr_lottie_1',
            output: null,
            rawText: `<autopilot_result>{"outcome":"code_ready_awaiting_deploy","summary":"已在 ${opts.cwd ?? ''} 修复新建资源弹窗漏传保留原包参数","detail":"补齐 keepZip 参数透传并通过单测","ppe_env":"","files_changed":2,"tests_passed":"4/4","blocker":null,"notify_message":""}</autopilot_result>`,
          };
        },
        async resume(opts: { prompt: string; cwd?: string }) {
          return this.exec(opts);
        },
      };

      const executor = new ActionExecutor({
        db,
        cards,
        bus,
        triggers,
        repos,
        runner: mockCmd,
        stateDir: tmp,
        now,
      });
      const delegation = new DelegationEngine({ db, bus, executor, triggers, now });
      const autonomy = new AutonomyEngine({ db, bus, memory, triggers, delegation, now });
      const twin = new TwinAgent({
        stateDir: tmp,
        db,
        bus,
        cards,
        memory,
        codex: mockCodex,
        cmd: mockCmd,
        executor,
        delegation,
        autonomy,
        knowledge,
        worktree: mockWorktree,
        worktreeRoot: join(tmp, 'worktrees'),
        now,
      });

      // 13a. Simulate the exact historic broken state from screenshot:
      // - Task has alphabetical `supamec-harness-aiden` first in `investigation_repos`, cites `dev_platform` in `evidence`
      // - `autopilot_timeline` stuck at 1 dangling entry `🚀 Autopilot 正在自主排查...`
      // - Orphaned `codex:wt_autopilot-*` session unlinked from `investigation_report`
      db.upsertSession(
        {
          session_key: 'lark:oc_cja_lottie',
          kind: 'lark',
          subkind: 'p2p',
          title: '陈俊安',
          last_activity_at: clockMs,
        },
        clockMs,
      );
      const lottieId = 'mtr_lottie_99aabbcc';
      const orphanWtKey = 'codex:wt_autopilot-99aabbcc-m0abc';
      const oldWrongWtDir = join(tmp, 'worktrees', 'autopilot-99aabbcc-m0abc');
      mkdirSync(oldWrongWtDir, { recursive: true });
      db.upsertSession(
        {
          session_key: orphanWtKey,
          kind: 'codex',
          subkind: 'twin_worktree',
          title: '自动修复：保留 Lottie 的 ZIP 原包',
          subtitle: 'supamec-harness-aiden · ghost/autopilot-99aabbcc-m0abc',
          metadata: {
            cwd: oldWrongWtDir,
            repo_path: aidenRepo,
            branch: 'ghost/autopilot-99aabbcc-m0abc',
            sandbox_mode: 'workspace-write',
          },
          last_activity_at: clockMs - 7_200_000,
        },
        clockMs - 7_200_000,
      );
      db.upsertMatter({
        id: lottieId,
        origin_session_key: 'lark:oc_cja_lottie',
        origin_title: '陈俊安',
        anchor_msg_id: null,
        kind: 'reply',
        category: 'fact',
        priority: 'briefing',
        status: 'pending_approval',
        delegation_tier_applied: 'approve',
        redline_reasons: [],
        countdown_ends_at: null,
        title: '保留 Lottie 的 ZIP 原包',
        judgment: '「新建资源」弹窗漏传取消拆包状态，触发服务端默认拆包。',
        confidence: 0.9,
        draft_text: '',
        original_draft_text: '',
        evidence: [
          {
            source_type: 'git',
            source_id: devKs.id,
            title: '记忆·dev_platform | Eden Monor',
            snippet: '资源组上传与新建资源弹窗逻辑',
          },
        ],
        follow_up_plan: [],
        investigation_repos: ['supamec-harness-aiden', 'dev_platform', 'ugflow-platform'],
        is_task: true,
        task_stage: 'working',
        autopilot_timeline: [
          {
            at: clockMs - 7_200_000,
            kind: 'investigate',
            label: '🚀 Autopilot 正在自主排查、隔离区修复与 PPE 构包（主仓 supamec-harness-aiden）…',
          },
        ],
        chain: [],
        scope_Dynamic_chips: [],
        ops: [],
        ledger_id: null,
        can_undo: false,
        seen_in_origin_at: null,
        seen_in_chief_at: null,
        resolved_via: null,
        turn_id: null,
        created_at: clockMs - 7_200_000,
        updated_at: clockMs - 3_600_000,
      });

      const healedReport = twin.reconcileStaleAutopilotState({ isStartup: true });
      assert.equal(healedReport.relinkedWorktrees, 1, 'Orphan worktree MUST be relinked to parent Matter');
      assert.equal(healedReport.recoveredInterrupted, 1, 'Dangling Autopilot start timeline MUST be healed');

      const healedMatter = db.getMatter(lottieId)!;
      assert.equal(healedMatter.investigation_report?.worktree_session_key, orphanWtKey);
      assert.equal(healedMatter.investigation_repos?.[0], 'dev_platform', 'Cited repo dev_platform MUST rank #1');
      assert.ok(
        healedMatter.autopilot_timeline?.some((e) => e.label.includes('上轮自动推进因重启或中断未跑完')),
        'Timeline MUST record interruption instead of staying stuck on 正在自主排查',
      );
      assert.equal(healedMatter.autopilot_blocker?.kind, 'manual_decision');

      // 13b. Resuming Autopilot MUST switch from wrong `supamec-harness-aiden` worktree to cited `dev_platform` worktree
      // AND persist `worktree_session_key` BEFORE Codex turn completes!
      clockMs += 10_000;
      inspectingMatterId = lottieId;
      const resumeRes = await twin.runAutopilotCycle(lottieId, { resumeFromBlocker: true, sync: true });
      assert.equal(resumeRes.ok, true);
      assert.equal(createdWorktrees.length, 1);
      assert.equal(
        createdWorktrees[0]?.repoPath,
        devPlatformRepo,
        'Autopilot MUST create worktree on cited dev_platform, NOT alphabetical supamec-harness-aiden!',
      );
      assert.ok(
        observedWtKeyDuringTurn?.startsWith('codex:wt_autopilot-'),
        'worktree_session_key MUST be persisted on Matter BEFORE Codex turn finishes!',
      );
      assert.notEqual(observedWtKeyDuringTurn, orphanWtKey);

      // 13c. Mid-cycle exception MUST record timeline failure + preserve worktree link + post whisper_twin bubble
      clockMs += 10_000;
      shouldThrowInCodex = true;
      const errRes = await twin.runAutopilotCycle(lottieId, { sync: true });
      assert.equal(errRes.ok, false);
      const afterErr = db.getMatter(lottieId)!;
      const lastTlAfterErr = afterErr.autopilot_timeline?.[afterErr.autopilot_timeline.length - 1];
      assert.ok(
        lastTlAfterErr?.label.includes('自动推进遇异常'),
        'Exception MUST append failure entry to autopilot_timeline instead of leaving 正在自主排查',
      );
      assert.ok(afterErr.investigation_report?.worktree_session_key?.startsWith('codex:wt_autopilot-'));
      const chatMsgs = db.listSessionMessages('lark:oc_cja_lottie', 20);
      assert.ok(
        chatMsgs.some((m) => m.role === 'whisper_twin' && m.content.includes('自动推进遇异常')),
        'Exception MUST emit visible whisper_twin bubble in task stream',
      );

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
