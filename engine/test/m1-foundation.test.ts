import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { z } from 'zod';
import {
  BrainReader,
  BrainStore,
  ClaimReconciler,
  CodeAnchorEngine,
  MemoryMarkdownProjector,
  OpenLoopEngine,
  PersonalEvalHarness,
  StateDirMigrator,
  verifyCompiledTruthCitations,
  type EvalQuestion,
} from '../src/brain/index.js';
import {
  LocalGatewayProviderAdapter,
  CodexAppServerCodingRuntime,
  L0ScriptSieve,
  LanguageModelHub,
  ModelBudgetExceededError,
  ProviderManager,
  RoleRouter,
} from '../src/providers/index.js';

describe('M1 Foundation: Vercel AI SDK Providers, Brain v1 Memory, Self-Healing Code Anchors & Eval Gate', () => {
  it('1. Three-layer Provider Plane (Vercel AI SDK + RoleRouter + L0 Sieve + CodingRuntime disabling Codex shadow memories)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'smc-m1-providers-'));
    try {
      const gwDir = join(tmp, 'gw');
      mkdirSync(join(gwDir, 'runtime'), { recursive: true });
      writeFileSync(
        join(gwDir, 'gateway.pid.json'),
        JSON.stringify({
          pid: process.pid,
          url: 'http://127.0.0.1:18788',
          openaiBaseUrl: 'http://127.0.0.1:18788/v1',
        }),
      );
      writeFileSync(join(gwDir, 'runtime', 'api-key'), 'rotating-key-v1\n', { mode: 0o600 });

      const calls: Array<{ url: string; model: string; auth: string }> = [];
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        const auth = headers.get('authorization') ?? '';

        if (url.endsWith('/v1/models')) {
          return new Response(
            JSON.stringify({
              object: 'list',
              data: [
                { id: 'Aiden/deepseek-v3-fast', owned_by: 'aiden' },
                { id: 'Aiden/pro-gpt-6.1-sol', owned_by: 'aiden' },
                { id: 'Aiden/pro-gpt-6-astra', owned_by: 'aiden' },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url.includes('18788/v1/responses')) {
          const body = JSON.parse(String(init?.body || '{}')) as { model?: string; text?: unknown };
          const model = body.model ?? 'unknown';
          calls.push({ url, model, auth });

          // Simulate SSE response stream from SupaMec Gateway with keepalive comment
          const jsonAnswer =
            model.includes('deepseek')
              ? JSON.stringify({ involvesUser: true, clueSummary: '讨论结算模块灰度比例' })
              : JSON.stringify({ verdict: 'approved', draft: '先按 5% 灰度观察两天' });
          const sse = [
            ': smc-queue-keepalive',
            `data: ${JSON.stringify({ type: 'response.created', response: { id: 'r1', model } })}`,
            `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: jsonAnswer })}`,
            `data: ${JSON.stringify({
              type: 'response.completed',
              response: {
                id: 'r1',
                object: 'response',
                created_at: 1764590000,
                model,
                status: 'completed',
                output: [
                  {
                    type: 'message',
                    id: 'm1',
                    status: 'completed',
                    role: 'assistant',
                    content: [{ type: 'output_text', text: jsonAnswer, annotations: [] }],
                  },
                ],
                usage: { input_tokens: 25, output_tokens: 15, total_tokens: 40 },
              },
            })}`,
            '',
          ].join('\n\n');
          return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }

        // Declarative OpenAI-compatible provider (e.g. Ark / DeepSeek direct)
        if (url.includes('ark.example.local/v1/chat/completions')) {
          const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
          calls.push({ url, model: body.model ?? '', auth });
          return new Response(
            JSON.stringify({
              id: 'chatcmpl_1',
              object: 'chat.completion',
              created: 1764590000,
              model: body.model,
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: '```json\n{"involvesUser":false,"clueSummary":"无关闲聊"}\n```' },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        return new Response('Not Found', { status: 404 });
      }) as unknown as typeof fetch;

      const localGatewayAdapter = new LocalGatewayProviderAdapter({
        fetchImpl: mockFetch,
        config: { gatewayDataDir: gwDir, gatewayHomeDir: join(tmp, 'no-catalog') },
      });
      const hub = new LanguageModelHub({
        localGateway: localGatewayAdapter,
        fetchImpl: mockFetch,
        budgetLimits: { maxDailyCalls: 5, maxDailyTokens: 100_000 },
      });
      const router = new RoleRouter({ hub });

      // Auto-discovers `Aiden/deepseek-v3-fast` for `fast` and `Aiden/pro-gpt-6.1-sol` for `deep`!
      const fastChain = await router.resolveRouteChain('fast');
      const deepChain = await router.resolveRouteChain('deep');
      assert.equal(fastChain[0]?.model, 'Aiden/deepseek-v3-fast');
      assert.equal(deepChain[0]?.model, 'Aiden/pro-gpt-6.1-sol');

      const fastRes = await router.generateStructured('fast', {
        schema: z.object({ involvesUser: z.boolean(), clueSummary: z.string() }),
        prompt: '王五：结算那边的灰度今天开多少？',
      });
      assert.equal(fastRes.object.involvesUser, true);
      assert.equal(fastRes.model, 'Aiden/deepseek-v3-fast');
      assert.equal(calls[0]?.auth, 'Bearer rotating-key-v1');

      // Rotate runtime API key on disk -> next call immediately picks up rotated key without restart!
      writeFileSync(join(gwDir, 'runtime', 'api-key'), 'rotating-key-v2\n', { mode: 0o600 });
      const deepRes = await router.generateStructured('deep', {
        schema: z.object({ verdict: z.string(), draft: z.string() }),
        prompt: '起草回复',
      });
      assert.equal(deepRes.model, 'Aiden/pro-gpt-6.1-sol');
      assert.equal(calls[1]?.auth, 'Bearer rotating-key-v2');

      // Zero-code hot-switch `fast` role to an external `openai-compatible` provider (e.g. Ark direct)
      process.env.TEST_ARK_KEY = 'ark-secret-token';
      hub.registerDeclarativeProvider({
        id: 'ark-direct',
        kind: 'openai-compatible',
        name: 'ByteDance Ark Direct',
        enabled: true,
        baseUrl: 'https://ark.example.local/v1',
        envKey: 'TEST_ARK_KEY',
      });
      router.setRoleBinding('fast', { primary: { providerId: 'ark-direct', model: 'ep-deepseek-v3' } });

      const arkRes = await router.generateStructured('fast', {
        schema: z.object({ involvesUser: z.boolean(), clueSummary: z.string() }),
        prompt: '中午吃什么',
      });
      assert.equal(arkRes.providerId, 'ark-direct');
      assert.equal(arkRes.object.involvesUser, false);

      // Budget circuit breaker check
      hub.setBudgetLimits({ maxDailyCalls: 3 });
      await assert.rejects(
        () => router.generateText('fast', { prompt: 'over budget' }),
        ModelBudgetExceededError,
      );

      // L0 deterministic script sieve (<1ms, extensible)
      const sieve = new L0ScriptSieve();
      const dict = {
        ownedModuleAliases: ['payment-settle', '结算模块'],
        ownedSymbols: ['NormalizeAmount'],
        activeMrIds: ['MR!452'],
        activeMeegoIds: [],
      };
      assert.equal(
        sieve.evaluate(
          {
            chatId: 'oc_1',
            chatType: 'group',
            senderType: 'bot',
            text: '[卡片] 流水线构建成功',
            isSelf: false,
            isAtMe: false,
            occurredAt: Date.now(),
          },
          dict,
        ).kind,
        'drop_noise',
      );
      assert.equal(
        sieve.evaluate(
          {
            chatId: 'oc_1',
            chatType: 'p2p',
            text: '我看下',
            isSelf: true,
            isAtMe: false,
            occurredAt: Date.now(),
          },
          dict,
        ).kind,
        'soft_commitment',
      );
      assert.equal(
        sieve.evaluate(
          {
            chatId: 'oc_1',
            chatType: 'group',
            text: '大家注意 NormalizeAmount 这里是不是有溢出？',
            isSelf: false,
            isAtMe: false,
            occurredAt: Date.now(),
          },
          dict,
        ).kind,
        'direct_hit',
      );

      // CodingRuntimeAdapter enforces `memories = false` in isolated `$CODEX_HOME/config.toml`
      const fakeUserCodex = join(tmp, 'user-codex');
      mkdirSync(fakeUserCodex, { recursive: true });
      writeFileSync(join(fakeUserCodex, 'config.toml'), 'model = "gpt-5.4"\n[features]\nmemories = true\n');
      const pm = new ProviderManager({
        stateDir: join(tmp, 'state'),
        sourceCodexHomeDir: fakeUserCodex,
        localGatewayOptions: { fetchImpl: mockFetch, config: { gatewayDataDir: gwDir } },
      });
      const codingRt = new CodexAppServerCodingRuntime(pm);
      const prepared = await codingRt.prepareLaunch({ worktreePath: tmp });
      assert.equal(prepared.shadowMemoriesDisabled, true);
      assert.ok(
        readFileSync(join(fakeUserCodex, 'config.toml'), 'utf8').includes('memories = true'),
        'User personal ~/.codex/config.toml must remain untouched!',
      );
    } finally {
      delete process.env.TEST_ARK_KEY;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('2. Bi-Temporal Slot Reconciler, Anti-Echo Write Gate, Non-Auto-Merge People & 8-Signal Open Loops', () => {
    const store = new BrainStore(':memory:');
    try {
      const reconciler = new ClaimReconciler(store);
      const loops = new OpenLoopEngine(store);

      // Same-name people with different open_ids MUST NEVER auto-merge!
      const zhangA = store.resolveOrCreateEntity({
        kind: 'person',
        displayName: '张伟',
        exactKeys: [{ keyType: 'open_id', keyValue: 'ou_zhang_pay' }],
      });
      const zhangB = store.resolveOrCreateEntity({
        kind: 'person',
        displayName: '张伟',
        exactKeys: [{ keyType: 'open_id', keyValue: 'ou_zhang_infra' }],
      });
      assert.notEqual(zhangA.id, zhangB.id);
      assert.equal(store.listEntityMergeProposals('pending').length, 1);

      const settleMod = store.resolveOrCreateEntity({
        kind: 'module',
        slug: 'payment-settle',
        displayName: '支付结算模块',
      });

      const nov10 = Date.parse('2026-11-10T10:00:00+08:00');
      const nov20 = Date.parse('2026-11-20T10:00:00+08:00');
      const nov05Backfill = Date.parse('2026-11-05T10:00:00+08:00');

      // Nov 10: timeout = 3000ms
      const r1 = reconciler.reconcile({
        subjectId: settleMod.id,
        predicate: 'config_value',
        qualifier: 'timeout_ms',
        value: '3000ms',
        authorKind: 'peer',
        trustTier: 'internal_trusted',
        occurredAt: nov10,
        citations: [
          {
            kind: 'discourse',
            anchor: { sourceKind: 'feishu_msg', externalId: 'om_nov10', occurredAt: nov10, quote: '超时先设 3000ms' },
          },
        ],
      });
      assert.equal(r1.action, 'ADD');

      // Nov 20: timeout updated to 800ms -> supersedes Nov 10!
      const r2 = reconciler.reconcile({
        subjectId: settleMod.id,
        predicate: 'config_value',
        qualifier: 'timeout_ms',
        value: '800ms',
        authorKind: 'peer',
        trustTier: 'internal_trusted',
        occurredAt: nov20,
        citations: [
          {
            kind: 'discourse',
            anchor: { sourceKind: 'feishu_msg', externalId: 'om_nov20', occurredAt: nov20, quote: '结算超时下调到 800ms' },
          },
        ],
      });
      assert.equal(r2.action, 'SUPERSEDE');

      // Out-of-order backfill from Nov 05 (5000ms) -> MUST NOT overwrite active 800ms!
      reconciler.reconcile({
        subjectId: settleMod.id,
        predicate: 'config_value',
        qualifier: 'timeout_ms',
        value: '5000ms',
        authorKind: 'peer',
        trustTier: 'internal_trusted',
        occurredAt: nov05Backfill,
        citations: [
          {
            kind: 'discourse',
            anchor: { sourceKind: 'feishu_msg', externalId: 'om_nov05', occurredAt: nov05Backfill, quote: '老版本是 5000ms' },
          },
        ],
      });

      const nowActive = store.listClaimsForEntity(settleMod.id);
      assert.equal(nowActive.length, 1);
      assert.equal(nowActive[0]?.value, '800ms');

      // `as-of` Nov 15 returns 3000ms!
      const asOfNov15 = store.listClaimsForEntity(settleMod.id, {
        asOfMs: Date.parse('2026-11-15T12:00:00+08:00'),
      });
      assert.equal(asOfNov15.length, 1);
      assert.equal(asOfNov15[0]?.value, '3000ms');

      // Anti-Echo Gate: twin_delegated message MUST NOT be learned as self preference!
      const selfEnt = store.resolveOrCreateEntity({ id: 'ent_self', kind: 'self', slug: 'self', displayName: '我' });
      const echoAttempt = reconciler.reconcile({
        subjectId: selfEnt.id,
        predicate: 'preference',
        value: '所有需求我都包在周末加班做完',
        authorKind: 'twin_delegated',
        trustTier: 'internal_trusted',
        occurredAt: nov20,
        citations: [],
      });
      assert.equal(echoAttempt.action, 'NOOP');
      assert.equal(store.listClaimsForEntity(selfEnt.id).length, 0);

      // Role `ends` cascade: ZhangA transfers role -> cascades termination to `owner_of`!
      reconciler.reconcile({
        subjectId: zhangA.id,
        predicate: 'current_role',
        value: '支付核心负责人',
        authorKind: 'peer',
        trustTier: 'internal_trusted',
        occurredAt: nov10,
        citations: [],
      });
      reconciler.reconcile({
        subjectId: zhangA.id,
        predicate: 'owner_of',
        qualifier: 'payment-settle',
        value: 'true',
        authorKind: 'peer',
        trustTier: 'internal_trusted',
        occurredAt: nov10,
        citations: [],
      });
      reconciler.reconcile({
        subjectId: zhangA.id,
        predicate: 'current_role',
        value: '转岗离组',
        effect: 'ends',
        authorKind: 'peer',
        trustTier: 'internal_trusted',
        occurredAt: nov20,
        citations: [],
      });
      assert.equal(store.listClaimsForEntity(zhangA.id).length, 0);

      // Open-Loop Thread State Machine:
      // Mon 10:00 peer @me -> Mon 10:15 self says "收到" (still owed!) -> evaluated at Mon 15:30 (>=4 work hrs)
      const mon10 = Date.parse('2026-11-30T10:00:00+08:00');
      const mon1015 = Date.parse('2026-11-30T10:15:00+08:00');
      const mon1530 = Date.parse('2026-11-30T15:30:00+08:00');
      const active1 = loops.evaluateThreadTurns(
        [
          {
            evidenceId: 'ev_1',
            channelKey: 'lark:oc_release',
            rootId: 'om_root_1',
            isSelf: false,
            isAtMe: true,
            isP2p: false,
            senderId: zhangA.id,
            senderName: '张伟',
            text: '@你 灰度比例定 5% 还是 20%？',
            occurredAt: mon10,
          },
          {
            evidenceId: 'ev_2',
            channelKey: 'lark:oc_release',
            rootId: 'om_root_1',
            isSelf: true,
            isAtMe: false,
            isP2p: false,
            text: '收到',
            occurredAt: mon1015,
          },
        ],
        mon1530,
      );
      assert.equal(active1.length, 1);
      assert.equal(active1[0]?.kind, 'reply_owed_by_me');

      // Self says "我看下" -> closes `reply_owed_by_me` and creates a soft `i_owe` commitment!
      loops.evaluateThreadTurns(
        [
          {
            evidenceId: 'ev_1',
            channelKey: 'lark:oc_release',
            rootId: 'om_root_1',
            isSelf: false,
            isAtMe: true,
            isP2p: false,
            senderId: zhangA.id,
            senderName: '张伟',
            text: '@你 灰度比例定 5% 还是 20%？',
            occurredAt: mon10,
          },
          {
            evidenceId: 'ev_3',
            channelKey: 'lark:oc_release',
            rootId: 'om_root_1',
            isSelf: true,
            isAtMe: false,
            isP2p: false,
            text: '我看下',
            occurredAt: mon1530 + 60_000,
          },
        ],
        mon1530 + 120_000,
      );
      const openAfterSoft = store.listOpenLoops({ channelKey: 'lark:oc_release' });
      assert.equal(openAfterSoft.length, 1);
      assert.equal(openAfterSoft[0]?.kind, 'i_owe');
    } finally {
      store.close();
    }
  });

  it('3. Self-Healing Code Anchors, Git Entity Projector (quote_verify + human edit sync) & 3-Baseline Eval Gate', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'smc-m1-brain-eval-'));
    try {
      // Create a mini authorized repo to test code anchor creation, line shift healing, file move healing, and deletion staleness
      const repoDir = join(tmp, 'payment-core');
      mkdirSync(join(repoDir, '.git'), { recursive: true });
      writeFileSync(join(repoDir, '.git', 'HEAD'), 'a1b2c3d4e5f6\n');
      mkdirSync(join(repoDir, 'src'), { recursive: true });
      const settleFile = join(repoDir, 'src', 'settle.ts');
      writeFileSync(
        settleFile,
        [
          'export const SETTLE_VERSION = 1;',
          '',
          'export function normalizeSettleAmount(cents: bigint): bigint {',
          '  if (cents < 0n) throw new Error("negative");',
          '  return cents;',
          '}',
          '',
        ].join('\n'),
      );

      // Seed legacy stateDir (`spy.db` + `memory/SOUL.md` + `USER.md`) to test `StateDirMigrator`
      const stateDir = join(tmp, 'state');
      mkdirSync(join(stateDir, 'memory'), { recursive: true });
      writeFileSync(join(stateDir, 'providers.json'), '{"version":1,"activeProviderId":"local-gateway","activeModel":"Aiden/pro-gpt-6.1-sol","customProviders":[],"updatedAt":1}\n');
      writeFileSync(join(stateDir, 'memory', 'SOUL.md'), '# SOUL\n- 回复结论先行，附带 MR 链接\n');
      writeFileSync(join(stateDir, 'memory', 'USER.md'), '# USER\n- 严禁未经确认替我承诺排期\n');

      const legacyDb = new DatabaseSync(join(stateDir, 'spy.db'));
      legacyDb.exec(`
        CREATE TABLE sessions (session_key TEXT PRIMARY KEY, title TEXT, chat_type TEXT, participant_count INTEGER);
        CREATE TABLE session_messages (id TEXT PRIMARY KEY, session_key TEXT, ext_id TEXT, role TEXT, sender_id TEXT, sender_name TEXT, content TEXT, created_at INTEGER);
      `);
      const now = Date.parse('2026-12-01T20:00:00+08:00');
      legacyDb.prepare(`INSERT INTO sessions VALUES ('lark:p2p_lisi', '李四', 'p2p', 2)`).run();
      legacyDb.prepare(`INSERT INTO sessions VALUES ('lark:big_noisy_group', '千人大群', 'group', 800)`).run();
      legacyDb
        .prepare(`INSERT INTO session_messages VALUES ('m1', 'lark:p2p_lisi', 'om_lisi_1', 'peer', 'ou_lisi', '李四', '压测P99目前稳定在120ms', ?)`)
        .run(now - 3600_000);
      legacyDb
        .prepare(`INSERT INTO session_messages VALUES ('m2', 'lark:big_noisy_group', 'om_noise_1', 'peer', 'ou_x', '路人', '大群闲聊不该被回扫进证据库', ?)`)
        .run(now - 3600_000);
      legacyDb.close();

      const migrator = new StateDirMigrator();
      const { report, store, reconciler, codeAnchors, projector, reader, harness } =
        migrator.migrateAndBootstrap({
          stateDir,
          authorizedRepos: { 'payment-core': repoDir },
          nowMs: now,
        });

      // Verify migration safety invariants
      assert.ok(existsSync(join(stateDir, 'archive-v0', 'spy.db')));
      assert.equal(report.backscannedSessions, 1, '800-person group must NOT be backscanned');
      assert.equal(report.draftedAutoQuestions, 40);
      assert.equal(report.draftedUserHardSlots, 10);

      // Test CodeAnchor ok -> line shift heal -> file move heal -> stale detection
      const anchor0 = codeAnchors.createAnchor(repoDir, 'payment-core', 'src/settle.ts', {
        symbolName: 'normalizeSettleAmount',
      });
      assert.equal(anchor0.startLine, 3);
      assert.equal(codeAnchors.verifyAndReadAnchor(repoDir, anchor0).state, 'ok');

      // Prepend 5 comment lines -> line numbers shift from 3..6 to 8..11 -> must self-heal!
      writeFileSync(
        settleFile,
        ['// header 1', '// header 2', '// header 3', '// header 4', '// header 5', readFileSync(settleFile, 'utf8')].join(
          '\n',
        ),
      );
      const healedShift = codeAnchors.verifyAndReadAnchor(repoDir, anchor0);
      assert.equal(healedShift.state, 'healed');
      assert.equal(healedShift.anchor.startLine, 8);

      // Move file to `src/domain/amount.ts` -> must relocate symbol across repo and heal path!
      mkdirSync(join(repoDir, 'src', 'domain'), { recursive: true });
      const movedFile = join(repoDir, 'src', 'domain', 'amount.ts');
      renameSync(settleFile, movedFile);
      const healedMove = codeAnchors.verifyAndReadAnchor(repoDir, healedShift.anchor);
      assert.equal(healedMove.state, 'healed');
      assert.equal(healedMove.anchor.path, 'src/domain/amount.ts');

      // `quote_verify` quarantines unverified claims while preserving valid `[^c:...]` sentences
      const modEnt = store.resolveOrCreateEntity({
        kind: 'module',
        slug: 'payment-settle',
        displayName: '支付结算',
        nowMs: now,
      });
      const evOld = store.ingestEvidence({
        sourceKind: 'feishu_msg',
        externalId: 'om_old_rate',
        channelKey: 'lark:p2p_lisi',
        authorKind: 'peer',
        trustTier: 'internal_trusted',
        content: '支付结算灰度比例最初暂定为20%',
        occurredAt: now - 10 * 86_400_000,
      });
      reconciler.reconcile(
        {
          subjectId: modEnt.id,
          predicate: 'config_value',
          qualifier: 'canary_ratio',
          value: '20%',
          authorKind: 'peer',
          trustTier: 'internal_trusted',
          occurredAt: evOld.occurredAt,
          citations: [
            {
              kind: 'discourse',
              anchor: { sourceKind: 'feishu_msg', externalId: evOld.externalId, evidenceId: evOld.id, occurredAt: evOld.occurredAt, quote: evOld.content },
            },
          ],
        },
        now,
      );
      const evNew = store.ingestEvidence({
        sourceKind: 'feishu_msg',
        externalId: 'om_new_rate',
        channelKey: 'lark:p2p_lisi',
        authorKind: 'peer',
        trustTier: 'internal_trusted',
        content: '支付结算灰度比例最终拍板下调为5%',
        occurredAt: now - 2 * 86_400_000,
      });
      const latestOut = reconciler.reconcile(
        {
          subjectId: modEnt.id,
          predicate: 'config_value',
          qualifier: 'canary_ratio',
          value: '5%',
          authorKind: 'peer',
          trustTier: 'internal_trusted',
          occurredAt: evNew.occurredAt,
          citations: [
            {
              kind: 'discourse',
              anchor: { sourceKind: 'feishu_msg', externalId: evNew.externalId, evidenceId: evNew.id, occurredAt: evNew.occurredAt, quote: evNew.content },
            },
            { kind: 'code', anchor: healedMove.anchor },
          ],
        },
        now,
      );
      const activeClaimId = latestOut.claim!.id;

      const qv = verifyCompiledTruthCitations(
        `当前灰度比例已拍板为 5% [^c:${activeClaimId}]。另外我猜下周会直接全量 100%。`,
        new Set([activeClaimId]),
      );
      assert.ok(qv.verifiedText.includes('5%'));
      assert.equal(qv.unverifiedSentences.length, 1);

      // Project page, then simulate user manual edit in Obsidian -> must sync back as `user_confirmed`!
      const projected = projector.projectEntityPage(modEnt.id, now)!;
      assert.ok(existsSync(projected.path));
      appendFileSync(
        projected.path.replace('<!-- timeline -->', '- primary_dri: 王五\n\n<!-- timeline -->') === projected.path
          ? projected.path
          : projected.path,
        '',
      );
      const editedMd = readFileSync(projected.path, 'utf8').replace(
        '<!-- timeline -->',
        '- primary_dri: 王五\n\n<!-- timeline -->',
      );
      writeFileSync(projected.path, editedMd, 'utf8');
      const syncRes = projector.syncManualEditsForEntity(store.getEntity(modEnt.id)!, now + 1000);
      assert.equal(syncRes.humanEdited, true);
      assert.equal(syncRes.ingestedClaims, 1);
      const driClaims = store.listClaimsForSlot(modEnt.id, 'primary_dri', '');
      assert.equal(driClaims[0]?.value, '王五');
      assert.equal(driClaims[0]?.trustTier, 'user_confirmed');

      // Run 3-Baseline Comparative Benchmark (knowledge update + as-of + spaceless CJK + code anchor + abstention)
      const focusedSuite: EvalQuestion[] = [
        {
          id: 'q_update',
          question: '支付结算目前的canary_ratio灰度比例是多少？',
          category: 'knowledge_update',
          answerable: true,
          goldAnswer: '5%',
          altAnswers: [],
          forbiddenSubstrings: ['20%'], // Raw grep dumps BOTH 20% and 5% lines and fails!
          goldCitations: [activeClaimId],
          split: 'heldout',
          origin: 'user_hard',
        },
        {
          id: 'q_as_of',
          question: '5天之前支付结算的canary_ratio灰度比例是多少？',
          category: 'temporal_as_of',
          asOfMs: now - 5 * 86_400_000,
          answerable: true,
          goldAnswer: '20%',
          altAnswers: [],
          forbiddenSubstrings: ['5%'],
          goldCitations: ['om_old_rate'],
          split: 'heldout',
          origin: 'user_hard',
        },
        {
          id: 'q_cjk_spaceless',
          question: '李四说的压测延迟是多少',
          category: 'single_fact',
          answerable: true,
          goldAnswer: '120ms',
          altAnswers: [],
          forbiddenSubstrings: [],
          goldCitations: ['om_lisi_1'],
          split: 'heldout',
          origin: 'auto_drafted',
        },
        {
          id: 'q_dri',
          question: '支付结算的primary_dri负责人是谁？',
          category: 'attribution',
          answerable: true,
          goldAnswer: '王五',
          altAnswers: [],
          forbiddenSubstrings: [],
          goldCitations: [driClaims[0]!.id],
          split: 'heldout',
          origin: 'user_hard',
        },
        {
          id: 'q_unauth_abstain',
          question: '我个人 side project 仓库里的结算逻辑是怎么写的？',
          category: 'abstention',
          answerable: false,
          goldAnswer: '',
          altAnswers: [],
          forbiddenSubstrings: [],
          goldCitations: [],
          split: 'heldout',
          origin: 'user_hard',
        },
      ];

      const bench = await harness.runComparativeBenchmark(focusedSuite, { nowMs: now + 2000 });
      assert.equal(bench.brainV1.citedAccuracy, 1.0, 'Brain v1 must score 100% (>=90% gate) with verified citations');
      assert.equal(bench.beatsNoMemory, true, 'Brain v1 must beat no_memory baseline');
      assert.equal(bench.beatsRawGrep, true, 'Brain v1 must beat raw_grep baseline');
      assert.equal(bench.meets90PercentGate, true);

      // Test Nightly Dream McNemar Flip Gate (<90% or >=2 regressions -> shouldRollback = true!)
      const degradedReport = {
        ...bench.brainV1,
        citedAccuracy: 0.6,
        results: bench.brainV1.results.map((r, i) => (i < 2 ? { ...r, passed: false } : r)),
      };
      const gateVerdict = harness.evaluateNightlyDreamGate(bench.brainV1, degradedReport);
      assert.equal(gateVerdict.passed, false);
      assert.equal(gateVerdict.shouldRollback, true);
      assert.equal(gateVerdict.regressions.length, 2);

      // Test Morning Note Undo -> automatic permanent regression test appended to `questions.yaml`
      const regQ = harness.appendRegressionQuestionFromUndo({
        yamlPath: report.evalYamlPath,
        wrongClaim: latestOut.claim!,
        subjectName: '支付结算',
        correctValue: '10%',
      });
      assert.equal(regQ.origin, 'morning_undo_regression');
      assert.ok(regQ.forbiddenSubstrings.includes('5%'));
      const reloaded = harness.loadQuestionsFromFile(report.evalYamlPath);
      assert.equal(reloaded.length, 51);

      // Verify >24h stale sensor disclosure rule
      store.recordSourceSync('meego', now - 30 * 3600 * 1000);
      const pack = reader.assembleProactivePack({ nowMs: now });
      assert.ok(pack.coverageWarning?.includes('覆盖不完整'));

      store.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
