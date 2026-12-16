import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AttentionEngine } from '../src/attention.js';
import { EventBus } from '../src/bus.js';
import {
  CardStore,
  computeCardPayloadSha,
  computeFeishuRenderSignature,
  renderFeishuInteractiveCard,
} from '../src/cards.js';
import {
  bindServiceMatch,
  defaultReposConfig,
  defaultTriggersConfig,
  expandHome,
  loadReposConfig,
  loadTriggersConfig,
  ReposConfigSchema,
  saveReposConfig,
  TriggersConfigSchema,
} from '../src/config.js';
import { formatDay, SpyDb } from '../src/db.js';
import {
  ActionExecutor,
  canonicalizeEdits,
  computeIdemKey,
  deriveFeishuIdempotencyKey,
  interpolateTemplateToArgv,
  normalizeTodoDue,
  parsePrCreateReceipt,
} from '../src/execute.js';
import { createDefaultCommandRunner } from '../src/runner/codex.js';
import { Gate } from '../src/gate.js';
import { RepoRouter } from '../src/router.js';
import { createSpyServer } from '../src/server.js';
import type {
  BusEvent,
  Card,
  CommandResult,
  CommandRunner,
  FreshnessProbe,
  NotifierPort,
  ReposConfig,
  WorktreePort,
} from '../src/types.js';

function makeSampleRepos(): ReposConfig {
  return {
    version: 1,
    defaults: {
      base_branch: 'main',
      worktree_root: '~/.supamec/worktrees',
      max_fix_rounds: 2,
      stall_timeout_s: 300,
      pr_create: 'gh pr create --draft --title {{title}} --body-file {{body_file}}',
      pr_ready: 'gh pr ready {{pr_id}}',
      pr_close: 'gh pr close {{pr_id}}',
    },
    services: [
      {
        id: 'risk-gateway',
        repo: '~/code/risk-gateway',
        match: {
          soc_rules: ['RC_FREQ_*', 'RC_BLOCK_LOGIN_*'],
          alert_services: ['risk.gateway.api'],
          meego_modules: ['风控网关', '封控'],
          keywords: ['限流', '封控', '设备指纹'],
        },
        test_cmd: 'go test ./... -count=1',
        focused_test_cmd: "go test ./{{pkg}} -run '{{test_name}}' -count=1",
        mitigations: [
          { id: 'revert', label: '回滚 {{commit}}', kind: 'revert_pr' },
          { id: 'allowlist', label: '临时放行白名单', cmd: 'opscli allowlist add --rule {{rule_id}}' },
        ],
        meego: { on_pr: { comment: true, transition: '待验证', transition_enabled: false } },
      },
      {
        id: 'checkout-web',
        repo: '~/code/checkout-web',
        match: {
          meego_modules: ['下单页'],
          keywords: ['白屏', 'sku'],
        },
        test_cmd: 'pnpm test',
        focused_test_cmd: "pnpm vitest run {{file}} -t '{{test_name}}'",
      },
    ],
  };
}

function makeMockRunner(
  handler: (cmd: string, args: string[]) => Promise<CommandResult> | CommandResult,
): { runner: CommandRunner; calls: Array<{ cmd: string; args: string[] }> } {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const runner: CommandRunner = {
    async run(cmd, args, opts) {
      calls.push({ cmd, args: [...args] });
      if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel' && opts?.cwd) {
        return { code: 0, stdout: `${opts.cwd}\n`, stderr: '' };
      }
      return handler(cmd, args);
    },
  };
  return { runner, calls };
}

function makeMockNotifier(): {
  notifier: NotifierPort;
  patched: Array<{ messageId: string; card: Card }>;
  watchNudges: string[];
} {
  const patched: Array<{ messageId: string; card: Card }> = [];
  const watchNudges: string[] = [];
  const notifier: NotifierPort = {
    async sendInterruptCard() {
      return { messageId: 'om_interrupt_1' };
    },
    async patchCard(messageId, card) {
      patched.push({ messageId, card });
      return true;
    },
    async sendWatchNudge(text) {
      watchNudges.push(text);
      return true;
    },
    async sendDigestMessage() {
      return true;
    },
  };
  return { notifier, patched, watchNudges };
}

function makeMockWorktree(
  opts: {
    rebaseOk?: boolean;
    conflicts?: string[];
    headSha?: string;
    remoteHeadSha?: string | null;
    omitRemoteHeadSha?: boolean;
    onRebaseDryRun?: () => Promise<{ ok: boolean; conflicts: string[] }>;
    onHeadSha?: () => Promise<string>;
    onPush?: (wt: string, branch: string) => void;
    onRevert?: (repo: string, wt: string, base: string, branch: string, commit: string) => void;
  } = {},
): WorktreePort & {
  pushRefspec?: (wtPath: string, sha: string, branch: string) => Promise<void>;
  remoteHeadSha?: (wtPath: string, branch: string) => Promise<string | null>;
} {
  const rebaseOk = opts.rebaseOk ?? true;
  const conflicts = opts.conflicts ?? [];
  const head = opts.headSha ?? 'deadbeef1234';
  let lastPushedSha: string | null = null;
  const wt: WorktreePort & {
    pushRefspec?: (wtPath: string, sha: string, branch: string) => Promise<void>;
    remoteHeadSha?: (wtPath: string, branch: string) => Promise<string | null>;
  } = {
    async fetch() {},
    async create() {},
    async remove() {},
    async rebaseDryRun() {
      if (opts.onRebaseDryRun) return opts.onRebaseDryRun();
      return { ok: rebaseOk, conflicts };
    },
    async rebase() {
      return { ok: rebaseOk };
    },
    async diffStat() {
      return { files: 1, insertions: 5, deletions: 1, changedFiles: ['a.ts'], diff: '+fix' };
    },
    async changedFiles() {
      return ['a.ts'];
    },
    async fileSha() {
      return 'sha_dummy';
    },
    async headSha() {
      if (opts.onHeadSha) return opts.onHeadSha();
      return head;
    },
    async commitAll() {
      return 'cafebabe';
    },
    async push(wtPath, branch) {
      lastPushedSha = head;
      opts.onPush?.(wtPath, branch);
    },
    async pushRefspec(wtPath: string, sha: string, branch: string) {
      lastPushedSha = sha;
      opts.onPush?.(wtPath, branch);
    },
    async createRevertBranch(repo, wtPath, base, branch, commit) {
      opts.onRevert?.(repo, wtPath, base, branch, commit);
      return { revertSha: 'feedface9999' };
    },
  };
  if (!opts.omitRemoteHeadSha) {
    wt.remoteHeadSha = async () =>
      opts.remoteHeadSha !== undefined ? opts.remoteHeadSha : (lastPushedSha ?? head);
  }
  return wt;
}

describe('SpyDb schema, P2-01 txDepth recovery & Config/Router (P0-02, P0-05)', () => {
  it('creates all SQLite tables (legacy + Ghost Lark 2.0) with pinned chief session, recovers txDepth after failed BEGIN, enforces config invariants & routes repos', () => {
    const db = new SpyDb(':memory:');
    try {
      const tables = db.listTables();
      const expected = [
        'attention',
        'autonomy_rules',
        'cards',
        'channel_ring_buffer',
        'cursors',
        'delegation_rules',
        'events',
        'fingerprints',
        'grants',
        'jobs',
        'knowledge_facts',
        'knowledge_links',
        'knowledge_nodes',
        'knowledge_nodes_fts',
        'knowledge_sources',
        'ledger',
        'live_watchers',
        'matters',
        'meeting_entries',
        'meetings',
        'metrics',
        'platform_connectors',
        'policies',
        'radar_signals',
        'session_messages',
        'sessions',
        'trace_events',
        'user_state',
        'waits',
      ];
      for (const tbl of expected) {
        assert.ok(tables.includes(tbl), `expected SQLite table ${tbl} to exist`);
      }
      const chief = db.getSession('chief');
      assert.ok(chief, 'pinned #1 chief session MUST be auto-seeded');
      assert.equal(chief.title, '🏠 主分身');
      assert.equal(chief.pinned_rank, 1000);

      // P2-01: Failed BEGIN IMMEDIATE must NOT leave txDepth stuck > 0!
      db.raw().exec('BEGIN');
      assert.throws(() => {
        db.transaction(() => 'should-fail');
      }, /transaction/i);
      db.raw().exec('ROLLBACK');
      // Subsequent top-level transaction on the same connection MUST succeed cleanly!
      const okVal = db.transaction(() => {
        db.setCursor('tx_recovery_check', 'ok');
        return db.getCursor('tx_recovery_check');
      });
      assert.equal(okVal, 'ok');
    } finally {
      db.close();
    }

    // P0-05: max_fix_rounds hard-capped at 2; P0-02: offer_after_unedited >= 5
    assert.throws(() => ReposConfigSchema.parse({ defaults: { max_fix_rounds: 3 } }));
    assert.equal(ReposConfigSchema.parse({ defaults: { max_fix_rounds: 2 } }).defaults.max_fix_rounds, 2);
    assert.throws(() => TriggersConfigSchema.parse({ grants: { offer_after_unedited: 4 } }));
    assert.throws(() => TriggersConfigSchema.parse({ grants: { offer_after_unedited: 1 } }));
    assert.equal(
      TriggersConfigSchema.parse({ grants: { offer_after_unedited: 5 } }).grants.offer_after_unedited,
      5,
    );

    assert.ok(!expandHome('~/test-dir').startsWith('~'));
    const dir = mkdtempSync(join(tmpdir(), 'supamec-cfg-'));
    try {
      const missingRepos = loadReposConfig(join(dir, 'nonexistent-repos.yaml'));
      assert.equal(missingRepos.version, 1);
      assert.deepEqual(missingRepos.services, []);

      const missingTriggers = loadTriggersConfig(join(dir, 'nonexistent-triggers.yaml'));
      assert.equal(missingTriggers.delivery.interrupt_per_workday, 3);
      assert.equal(missingTriggers.grants.offer_after_unedited, 5);

      const reposPath = join(dir, 'repos.yaml');
      const repos = makeSampleRepos();
      saveReposConfig(repos, reposPath);
      const reloaded = loadReposConfig(reposPath);
      assert.equal(reloaded.services.length, 2);

      const router = new RepoRouter(reloaded);
      assert.equal(router.route({ soc_rule: 'RC_FREQ_API_01' })?.service.id, 'risk-gateway');
      assert.equal(router.route({ alert_service: 'risk.gateway.api' })?.service.id, 'risk-gateway');
      assert.equal(router.route({ meego_module: '下单页' })?.service.id, 'checkout-web');
      assert.equal(router.route({ text: '下单页出现 sku 白屏问题' })?.service.id, 'checkout-web');
      assert.equal(router.route({ soc_rule: 'RC_UNKNOWN_999' }), null);

      const bound = bindServiceMatch(reloaded, 'risk-gateway', 'soc_rules', 'RC_UNKNOWN_999', reposPath);
      router.updateConfig(bound);
      assert.equal(router.route({ soc_rule: 'RC_UNKNOWN_999' })?.service.id, 'risk-gateway');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Gate: Single-Flight, 50-alert storm, P0-06 recovery-before-deadline, owner-checked release & restart recovery', () => {
  it('handles 50-alert storm, cancels group_wait on recovery, checks owner on release, and recovers orphaned claims', () => {
    let now = 1_700_000_000_000;
    const db = new SpyDb(':memory:');
    const triggers = defaultTriggersConfig();
    triggers.soc.group_wait_s = 45;
    triggers.soc.cooldown_min = 60;
    const gate = new Gate(db, triggers, () => now);

    try {
      // Atomic Single-Flight race test
      const fpRace = gate.computeSocFingerprint({
        rule_id: 'RC_BLOCK_LOGIN_1',
        service: 'risk.gateway.api',
        error: 'TimeoutError: redis timeout\n at checkLimit (limit.go:42)',
      });
      const claims = Array.from({ length: 10 }, (_, i) =>
        gate.claimSingleFlight(fpRace, `job_race_${i}`, 's2_soc', now),
      );
      assert.equal(claims.filter((c) => c.claimed).length, 1);
      assert.equal(db.getFingerprint(fpRace)?.hits, 9);

      // P0-06: Owner-checked release -> wrong jobId CANNOT release lock!
      assert.equal(gate.completeFingerprint(fpRace, 'wrong_job_id', now), false);
      assert.equal(db.getFingerprint(fpRace)?.inflight_job, 'job_race_0');
      assert.equal(gate.completeFingerprint(fpRace, 'job_race_0', now), true);
      assert.equal(db.getFingerprint(fpRace)?.inflight_job, null);

      // P0-06: Alert -> Recovery BEFORE group_wait deadline -> deadline MUST NOT claim!
      const fpRecover = gate.computeSocFingerprint({
        rule_id: 'RC_FREQ_RECOVER',
        service: 'svc-rec',
        error: 'TransientErr',
      });
      const waitDec = gate.ingestAlert({
        fp: fpRecover,
        jobId: 'rec_1',
        payload: { rule_id: 'RC_FREQ_RECOVER', service: 'svc-rec' },
        now,
      });
      assert.equal(waitDec.action, 'wait');
      gate.cancelFingerprint(fpRecover, now + 10_000);
      assert.equal(db.getFingerprint(fpRecover)?.group_until, null);
      assert.equal(db.getFingerprint(fpRecover)?.recovered_at, now + 10_000);

      // Advance past original 45s group_wait deadline -> MUST produce 0 due claims!
      const dueAfterRecover = gate.flushDueGroupWaits(() => 'should_not_run', now + 60_000);
      assert.equal(dueAfterRecover.length, 0);

      // Brand-new episode after recovery gets a FRESH group_until window!
      const newEpisodeNow = now + 70_000;
      const freshEp = gate.ingestAlert({
        fp: fpRecover,
        jobId: 'rec_2',
        payload: { rule_id: 'RC_FREQ_RECOVER', service: 'svc-rec', episode: 2 },
        now: newEpisodeNow,
      });
      assert.equal(freshEp.action, 'wait');
      if (freshEp.action === 'wait') {
        assert.equal(freshEp.groupUntil, newEpisodeNow + 45_000);
      }

      // 50-alert storm across 3 distinct fingerprints within 30s
      const stormFps = [
        gate.computeSocFingerprint({ rule_id: 'RC_FREQ_1', service: 'svc-a', error: 'ErrA: boom' }),
        gate.computeSocFingerprint({ rule_id: 'RC_FREQ_2', service: 'svc-b', error: 'ErrB: boom' }),
        gate.computeSocFingerprint({ rule_id: 'RC_BLOCK_3', service: 'svc-c', error: 'ErrC: boom' }),
      ];
      const counts = [20, 15, 15];
      for (let i = 0; i < stormFps.length; i += 1) {
        const fp = stormFps[i]!;
        for (let k = 0; k < counts[i]!; k += 1) {
          const decision = gate.ingestAlert({
            fp,
            jobId: `storm_${i}_${k}`,
            payload: { rule_id: `RULE_${i}`, service: `svc-${i}` },
            now: newEpisodeNow + k * 1000,
          });
          assert.equal(decision.action, 'wait');
        }
      }

      const flushNow = newEpisodeNow + 46_000;
      let jobSeq = 0;
      const claimedJobs = gate.flushDueGroupWaits(() => `claimed_${++jobSeq}`, flushNow);
      // 3 storm fps + 1 fresh recovered episode = 4 claimed
      assert.equal(claimedJobs.length, 4);
      const storm0 = claimedJobs.find((j) => j.fp === stormFps[0])!;
      assert.equal(storm0.hits, 19);
      assert.deepEqual(storm0.payload, { rule_id: 'RULE_0', service: 'svc-0' });

      // P0-06: Restart recovery of orphaned inflight claim preserves persisted payload!
      const recoveredOrphans = gate.recoverOrphanedClaims(new Set(), flushNow + 5_000);
      assert.ok(recoveredOrphans.includes(stormFps[0]!));
      const reClaimed = gate.flushDueGroupWaits(() => `reclaimed_${++jobSeq}`, flushNow + 5_000);
      const reclaimedStorm0 = reClaimed.find((j) => j.fp === stormFps[0]);
      assert.ok(reclaimedStorm0 !== undefined);
      assert.deepEqual(reclaimedStorm0.payload, { rule_id: 'RULE_0', service: 'svc-0' });
    } finally {
      db.close();
    }
  });
});

describe('AttentionEngine: deterministic scoring, calibration, cap<=3, P1-19 stale Mac heartbeat & can_notify', () => {
  it('enforces scoring, calibration, cap<=3 (P0 exempt), stale heartbeat & can_notify=false remote fallback, and ledger', () => {
    const workdayTs = new Date(2026, 3, 15, 14, 0, 0).getTime();
    const lateNightTs = new Date(2026, 3, 15, 22, 30, 0).getTime();
    const weekendTs = new Date(2026, 3, 18, 14, 0, 0).getTime();

    const db = new SpyDb(':memory:');
    const triggers = defaultTriggersConfig();
    triggers.feishu.boss = ['ou_boss'];
    triggers.delivery.mac_heartbeat_stale_s = 20;
    const attention = new AttentionEngine(db, triggers, () => workdayTs);

    try {
      // Calibration (<10 samples stays Decide; >=10 & >=80% unlocks)
      assert.equal(
        attention.evaluate({ senderId: 'ou_boss', intent: 'decision', now: workdayTs }).channel,
        'decide',
      );
      for (let i = 0; i < 9; i += 1) db.recordCalibrationVote(`c_${i}`, true, workdayTs);
      assert.equal(attention.isCalibrationUnlocked(workdayTs), false);
      db.recordCalibrationVote('c_9', true, workdayTs);
      assert.equal(attention.isCalibrationUnlocked(workdayTs), true);

      // P1-19: Single-device delivery checks updated_at freshness AND can_notify!
      const freshMac = db.setUserState(
        {
          idle: 5,
          front_app: 'Safari',
          mic_busy: false,
          locked: false,
          focus: '',
          in_meeting: false,
          can_notify: true,
        },
        workdayTs,
      );
      assert.equal(attention.selectDeliveryTarget(freshMac, workdayTs + 10_000), 'mac');
      // Heartbeat stale (> 20s) -> MUST fall back to remote!
      assert.equal(attention.selectDeliveryTarget(freshMac, workdayTs + 25_000), 'remote');
      // can_notify = false (e.g., unbundled binary or denied notification permission) -> MUST route remote!
      const noNotifyMac = db.setUserState({ can_notify: false }, workdayTs);
      assert.equal(attention.selectDeliveryTarget(noNotifyMac, workdayTs + 1_000), 'remote');

      // Active hours & weekend: only P0 interrupts
      assert.equal(
        attention.evaluate({ senderId: 'ou_boss', intent: 'decision', now: lateNightTs }).channel,
        'decide',
      );
      assert.equal(
        attention.evaluate({ senderId: 'ou_boss', intent: 'decision', now: weekendTs }).channel,
        'decide',
      );
      assert.equal(
        attention.evaluate({ intent: 'decision', isP0: true, now: lateNightTs }).channel,
        'interrupt',
      );

      // Workday interrupt cap <= 3 (P0 exempt)
      for (let i = 0; i < 3; i += 1) {
        const dec = attention.evaluate({
          senderId: 'ou_boss',
          intent: 'decision',
          userState: freshMac,
          now: workdayTs,
        });
        assert.equal(dec.channel, 'interrupt');
        attention.recordChannelEvent('interrupt', { isP0: false, now: workdayTs });
      }
      const overflow = attention.evaluate({
        senderId: 'ou_boss',
        intent: 'decision',
        userState: freshMac,
        now: workdayTs,
      });
      assert.equal(overflow.channel, 'decide');
      assert.equal(overflow.wouldInterrupt, true);
      assert.equal(
        attention.evaluate({ intent: 'decision', isP0: true, userState: freshMac, now: workdayTs }).channel,
        'interrupt',
      );

      // Evening ledger format
      const day = formatDay(workdayTs);
      db.incrementAttention('decide', 7, day);
      db.incrementAttention('decide_handled', 6, day);
      db.incrementAttention('silent', 41, day);
      db.incrementAttention('auto_collapsed', 3, day);
      db.incrementAttention('grant_auto', 5, day);
      db.incrementAttention('accepted', 6, day);
      db.incrementAttention('dismissed', 1, day);
      assert.equal(
        attention.formatEveningLedger(day).text,
        '打断 3｜待决 7（已处理 6）｜静默搞定 41｜自动撤销 3｜自动执行 5｜采纳率 86%',
      );
    } finally {
      db.close();
    }
  });
});

describe('CardStore: revision SHA completeness (P0-01) & stage detail isolation (P1-11)', () => {
  it('hashes spec/deliverables/candidate_sha into payload_sha, preserves feishu_msg_id, and does NOT leak stale stage detail', async () => {
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const { notifier, patched } = makeMockNotifier();
    const cards = new CardStore(db, bus, { notifier });
    const events: BusEvent[] = [];
    bus.subscribe((e) => events.push(e));

    try {
      const stage1 = await cards.upsert({
        thread_key: 'spec:s5_1',
        type: 'choose',
        channel: 'interrupt',
        lines: ['Grill 第 1 轮', '证据', '已做', '预览', '多余行', '因为：S5'],
        buttons: [
          { id: 'accept_all', label: '全部接受推荐', primary: true },
          { id: 'detail', label: '看详情', action: 'open_detail' },
          { id: 'drop', label: '丢弃' },
          { id: 'extra', label: '第4按钮' },
        ],
        feishu_msg_id: 'om_feishu_card_99',
        detail: {
          scenario: 's5_spec',
          draft: 'old draft',
          questions: [{ id: 'q1', q: '问题1', recommended: '是', why: '原因' }],
          alert_recovered: true,
          collapse_reason: 'old collapse',
        },
      });

      assert.equal(stage1.lines.length, 5);
      assert.equal(stage1.lines[4], '因为：S5');
      assert.equal(stage1.buttons.length, 3);

      // Stage 2 upgrade: MUST preserve feishu_msg_id, MUST NOT leak stale questions/draft/alert_recovered/collapse_reason!
      const stage2 = await cards.upsert({
        thread_key: 'spec:s5_1',
        type: 'choose',
        channel: 'decide',
        lines: ['Spec 审批', '证据', '已做', '预览', '因为：S5'],
        buttons: [{ id: 'approve_spec', label: '批准 spec', primary: true }],
        detail: {
          scenario: 's5_spec',
          spec_stage: 'spec_review',
          spec_markdown: '# Spec v1',
          candidate_sha: 'aaaa1111',
        },
      });

      assert.equal(stage2.feishu_msg_id, 'om_feishu_card_99');
      assert.equal(stage2.detail.questions, undefined);
      assert.equal(stage2.detail.draft, undefined);
      assert.equal(stage2.detail.original_draft, undefined);
      assert.equal(stage2.detail.alert_recovered, undefined);
      assert.equal(stage2.detail.collapse_reason, undefined);
      assert.equal(patched.length, 2);

      // Changing spec_markdown or candidate_sha MUST change payload_sha!
      const shaV1 = computeCardPayloadSha(stage2);
      const shaV2 = computeCardPayloadSha({
        ...stage2,
        detail: { ...stage2.detail, spec_markdown: '# Spec v2 (modified)' },
      });
      const shaV3 = computeCardPayloadSha({
        ...stage2,
        detail: { ...stage2.detail, candidate_sha: 'bbbb2222' },
      });
      assert.notEqual(shaV1, shaV2);
      assert.notEqual(shaV1, shaV3);

      // Feishu card renders open_detail as open_url deep link when publicBaseUrl provided
      const feishuJson = renderFeishuInteractiveCard(stage1, 'https://mac.tailnet.ts.net') as {
        body: { elements: Array<{ tag: string; columns?: Array<{ elements: Array<{ url?: string }> }> }> };
      };
      const colSet = feishuJson.body.elements.find((e) => e.tag === 'column_set');
      assert.equal(colSet?.columns?.length, 2);
      assert.match(colSet?.columns?.[1]?.elements?.[0]?.url ?? '', /^https:\/\/mac\.tailnet\.ts\.net\/#card=/);
    } finally {
      db.close();
    }
  });
});

describe('ActionExecutor: P0-01 revision binding, P0-02 grants, P0-09 UUID, P1-01/02/03/05/06/08/10/12/16', () => {
  it('enforces payload_sha binding, rejects stale/closed cards & competing choices, canonicalizes edits, and emits 36-char Feishu UUID', async () => {
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const { runner, calls } = makeMockRunner(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return { code: 0, stdout: JSON.stringify({ message_id: 'om_sent_1' }), stderr: '' };
    });
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: defaultReposConfig(),
      runner,
    });

    try {
      // Canonical edits equivalence: {} == undefined == { draft: undefined }
      assert.deepEqual(canonicalizeEdits({}), null);
      assert.deepEqual(canonicalizeEdits({ draft: undefined }), null);
      assert.equal(
        computeIdemKey('k', 'send', 'sha1', undefined),
        computeIdemKey('k', 'send', 'sha1', {}),
      );

      // P0-09: 36-char deterministic UUID per op index (<= 50-char Feishu API limit)
      const fullIdem = computeIdemKey('k', 'send', 'sha1', null);
      const u0 = deriveFeishuIdempotencyKey(fullIdem, 0);
      const u1 = deriveFeishuIdempotencyKey(fullIdem, 1);
      assert.equal(u0.length, 36);
      assert.ok(u0.length <= 50);
      assert.notEqual(u0, u1);
      assert.equal(u0, deriveFeishuIdempotencyKey(fullIdem, 0));

      const cardV1 = await cards.upsert({
        thread_key: 'feishu:oc_1:m1',
        type: 'ready',
        channel: 'decide',
        lines: ['【私聊·张三】今晚 8 点前发版', '证据：排期文档', '已做：核对', '草稿：v1', '因为：VIP'],
        buttons: [
          {
            id: 'send',
            label: '发送',
            primary: true,
            ops: [{ op: 'feishu.reply', params: { message_id: 'om_in_1' } }],
          },
          { id: 'drop', label: '丢弃', action: 'dismiss' },
        ],
        detail: { chat_id: 'oc_1', message_id: 'om_in_1', draft: 'v1' },
      });

      // Missing payload_sha -> rejected (superseded)
      const missingSha = await executor.execute({ thread_key: cardV1.thread_key, choice: 'send', via: 'web' });
      assert.equal(missingSha.ok, false);
      assert.equal(missingSha.superseded, true);

      // Card updates to v2 while user was looking at v1
      const cardV2 = await cards.upsert({
        thread_key: 'feishu:oc_1:m1',
        type: 'ready',
        channel: 'decide',
        lines: ['【私聊·张三】今晚 9 点前发版', '证据：排期文档', '已做：核对', '草稿：v2', '因为：VIP'],
        buttons: cardV1.buttons,
        detail: { chat_id: 'oc_1', message_id: 'om_in_1', draft: 'v2' },
      });
      assert.notEqual(cardV1.payload_sha, cardV2.payload_sha);

      // Clicking with stale v1 payload_sha -> REJECTED!
      const staleClick = await executor.execute({
        thread_key: cardV1.thread_key,
        choice: 'send',
        payload_sha: cardV1.payload_sha,
        via: 'feishu',
      });
      assert.equal(staleClick.ok, false);
      assert.equal(staleClick.superseded, true);
      assert.equal(calls.length, 0);

      // Concurrent duplicate clicks on v2 + competing choice 'drop' on SAME v2 revision
      const [r1, r2, rCompeting] = await Promise.all([
        executor.execute({ thread_key: cardV2.thread_key, choice: 'send', payload_sha: cardV2.payload_sha, via: 'mac' }),
        executor.execute({
          thread_key: cardV2.thread_key,
          choice: 'send',
          payload_sha: cardV2.payload_sha,
          edits: {},
          via: 'web',
        }),
        executor.execute({ thread_key: cardV2.thread_key, choice: 'drop', payload_sha: cardV2.payload_sha, via: 'feishu' }),
      ]);

      assert.equal(calls.length, 1);
      assert.equal(r1.ok, true);
      assert.equal(r2.deduped, true);
      assert.equal(r2.ledger_id, r1.ledger_id);
      assert.equal(rCompeting.ok, false);
      assert.equal(rCompeting.superseded, true);

      // Verify outbound --idempotency-key is 36 chars <= 50!
      const idemIdx = calls[0]!.args.indexOf('--idempotency-key');
      assert.ok(idemIdx >= 0);
      assert.equal(calls[0]!.args[idemIdx + 1]?.length, 36);

      // Already-done card: identical retry replays deduped receipt, while different choice is rejected!
      const replayDone = await executor.execute({
        thread_key: cardV2.thread_key,
        choice: 'send',
        payload_sha: cardV2.payload_sha,
        via: 'web',
      });
      assert.equal(replayDone.ok, true);
      assert.equal(replayDone.deduped, true);
      assert.equal(calls.length, 1);
    } finally {
      db.close();
    }
  });

  it('enforces P0-02 grant >=5 streak, preserves used_today on reissue, atomic tryAutoExecuteWithGrant, and P1-12 partial/empty undo', async () => {
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    let msgSeq = 0;
    let taskSeq = 0;
    let failReplyUndoOnce = true;

    const { runner, calls } = makeMockRunner((cmd, args) => {
      if (cmd === 'lark-cli' && args.includes('+messages-reply')) {
        msgSeq += 1;
        return { code: 0, stdout: JSON.stringify({ message_id: `om_out_${msgSeq}` }), stderr: '' };
      }
      if (cmd === 'lark-cli' && args.includes('task') && args.includes('+create')) {
        taskSeq += 1;
        return { code: 0, stdout: JSON.stringify({ task_guid: `tg_${taskSeq}` }), stderr: '' };
      }
      if (cmd === 'lark-cli' && args.includes('messages') && args.includes('delete')) {
        if (failReplyUndoOnce) {
          failReplyUndoOnce = false;
          return { code: 1, stdout: '', stderr: 'transient feishu delete error' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      if (cmd === 'lark-cli' && args.includes('tasks') && args.includes('delete')) {
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: makeSampleRepos(),
      runner,
    });

    const makeReplyCard = (idx: number) =>
      cards.upsert({
        thread_key: `feishu:oc_vip:m_${idx}`,
        type: 'ready',
        channel: 'decide',
        lines: [`回复 #${idx}`, '证据', '已做', '草稿：收到', '因为：VIP'],
        buttons: [
          {
            id: 'send',
            label: '发送',
            primary: true,
            ops: [
              {
                op: 'feishu.reply',
                grant_kind: 'feishu.simple_reply',
                target: 'oc_vip',
                params: { message_id: `om_in_${idx}` },
              },
            ],
          },
        ],
        detail: { chat_id: 'oc_vip', message_id: `om_in_${idx}`, draft: '收到', original_draft: '收到' },
      });

    try {
      // P0-02: Grant at 0 approvals MUST fail!
      assert.throws(() => executor.grant('feishu.simple_reply', 'oc_vip'), /at least 5/i);

      // 4 unedited approvals -> still rejected!
      for (let i = 1; i <= 4; i += 1) {
        const c = await makeReplyCard(i);
        const r = await executor.execute({ thread_key: c.thread_key, choice: 'send', payload_sha: c.payload_sha });
        assert.equal(r.ok, true);
      }
      assert.throws(() => executor.grant('feishu.simple_reply', 'oc_vip'), /at least 5/i);

      // 5th unedited approval -> grant succeeds!
      const c5 = await makeReplyCard(5);
      await executor.execute({ thread_key: c5.thread_key, choice: 'send', payload_sha: c5.payload_sha });
      const g1 = executor.grant('feishu.simple_reply', 'oc_vip', { dailyCap: 2 });
      assert.equal(g1.used_today, 0);

      // Consume 1 quota via tryAutoExecuteWithGrant
      const c6 = await makeReplyCard(6);
      const autoRes = await executor.tryAutoExecuteWithGrant(c6);
      assert.ok(autoRes?.ok);
      assert.equal(db.getActiveGrant('feishu.simple_reply', 'oc_vip')?.used_today, 1);

      // P0-02: Reissuing the same grant on the same day MUST preserve used_today === 1!
      const gReissued = executor.grant('feishu.simple_reply', 'oc_vip', { dailyCap: 2 });
      assert.equal(gReissued.used_today, 1);

      // P1-12: Empty undo list MUST return error 'no_reversible_effects' and NEVER mark undone!
      const dismissCard = await cards.upsert({
        thread_key: 'card:dismiss_only',
        type: 'ready',
        channel: 'decide',
        lines: ['忽略测试'],
        buttons: [{ id: 'dismiss', label: '忽略', action: 'dismiss' }],
      });
      const dismissRes = await executor.execute({
        thread_key: dismissCard.thread_key,
        choice: 'dismiss',
        payload_sha: dismissCard.payload_sha,
      });
      const emptyUndo = await executor.undo(dismissRes.ledger_id);
      assert.equal(emptyUndo.ok, false);
      assert.equal(emptyUndo.error, 'no_reversible_effects');
      assert.notEqual(db.getLedger(dismissRes.ledger_id)?.outcome, 'undone');

      // P1-12: Mixed batch partial undo + idempotent retry (never repeats already-undone task delete!)
      // Also tests P1-16 todo.create due normalization ("今天下班") & non-ID assignee ("待指定") omission!
      const batchCard = await cards.upsert({
        thread_key: 'feishu:oc_batch:1',
        type: 'ready',
        channel: 'decide',
        lines: ['回复并建待办'],
        buttons: [
          {
            id: 'go',
            label: '执行',
            primary: true,
            ops: [
              { op: 'feishu.reply', params: { message_id: 'om_b1', text: '我看一下，今天下班前回你' } },
              { op: 'todo.create', params: { title: '跟进接口', due: '今天下班', owner: '待指定' } },
            ],
          },
        ],
        detail: { chat_id: 'oc_batch', message_id: 'om_b1' },
      });
      const batchRes = await executor.execute({
        thread_key: batchCard.thread_key,
        choice: 'go',
        payload_sha: batchCard.payload_sha,
      });
      assert.equal(batchRes.ok, true);

      // Verify P1-16: task +create got normalized ISO due and NO --assignee for "待指定"!
      const createTaskCall = calls.find((c) => c.cmd === 'lark-cli' && c.args.includes('+create'))!;
      const dueIdx = createTaskCall.args.indexOf('--due');
      assert.ok(dueIdx >= 0);
      assert.match(createTaskCall.args[dueIdx + 1]!, /^\d{4}-\d{2}-\d{2}T18:00:00/);
      assert.equal(createTaskCall.args.includes('--assignee'), false);

      // First undo attempt: task delete succeeds, message delete fails -> partial_undone!
      const partial = await executor.undo(batchRes.ledger_id);
      assert.equal(partial.ok, false);
      assert.equal(partial.ledger?.outcome, 'partial_undone');
      assert.equal(partial.remaining_reversible, 1);

      // Verify verified CLI args for task delete!
      const taskDeleteCallsBefore = calls.filter(
        (c) => c.cmd === 'lark-cli' && c.args.includes('tasks') && c.args.includes('delete'),
      );
      assert.equal(taskDeleteCallsBefore.length, 1);
      assert.ok(taskDeleteCallsBefore[0]!.args.includes('--params'));
      assert.ok(taskDeleteCallsBefore[0]!.args.includes('--yes'));

      // Second undo retry: skips already-undone task delete, succeeds on message delete -> undone!
      const completedUndo = await executor.undo(batchRes.ledger_id);
      assert.equal(completedUndo.ok, true);
      assert.equal(completedUndo.ledger?.outcome, 'undone');
      assert.equal(completedUndo.remaining_reversible, 0);

      const taskDeleteCallsAfter = calls.filter(
        (c) => c.cmd === 'lark-cli' && c.args.includes('tasks') && c.args.includes('delete'),
      );
      assert.equal(taskDeleteCallsAfter.length, 1); // NEVER repeated!

      const msgDeleteCalls = calls.filter(
        (c) => c.cmd === 'lark-cli' && c.args.includes('messages') && c.args.includes('delete'),
      );
      assert.ok(msgDeleteCalls[0]!.args.includes('--params'));
      assert.ok(msgDeleteCalls[0]!.args.includes('--yes'));
    } finally {
      db.close();
    }
  });

  it('enforces P1-01/02/03/05/06/08/10/16: multiword PR argv, candidate SHA check, push receipt persistence, revert PR isolation, freshness unavailable, wait anchor, Meego/dispatch checks', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-exec-p1-'));
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });

    // P1-02: Multiword PR title stays a SINGLE argv element!
    const argv = interpolateTemplateToArgv(
      'gh pr create --draft --title {{title}} --body-file {{body_file}}',
      { title: 'fix(sku): handle null sku with spaces & quotes', body_file: '/tmp/my body.md' },
    );
    assert.deepEqual(argv, [
      'gh',
      'pr',
      'create',
      '--draft',
      '--title',
      'fix(sku): handle null sku with spaces & quotes',
      '--body-file',
      '/tmp/my body.md',
    ]);

    // P1-16 / R3-29 due normalizer check (lark-cli 1.0.50 plain YYYY-MM-DD for date-only!)
    const fixedTs = Date.UTC(2026, 3, 15, 2, 0, 0); // 2026-04-15 10:00 +08:00
    assert.equal(normalizeTodoDue('今天下班', fixedTs, 'Asia/Shanghai'), '2026-04-15T18:00:00+08:00');
    assert.equal(normalizeTodoDue('明天', fixedTs, 'Asia/Shanghai'), '2026-04-16');
    assert.equal(normalizeTodoDue('nonsense_text', fixedTs, 'Asia/Shanghai'), undefined);

    let failPrCreate = true;
    let freshnessStatus: 'unavailable' | 'fresh' = 'unavailable';
    const pushedBranches: string[] = [];
    const revertedCommits: string[] = [];
    let lastPrHead = '';
    let lastPrBase = 'main';
    const { runner, calls } = makeMockRunner((cmd, args) => {
      if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
        return { code: 0, stdout: 'https://github.com/org/repo.git\n', stderr: '' };
      }
      if (cmd === 'gh' && args.includes('create')) {
        if (failPrCreate) {
          return { code: 1, stdout: '', stderr: 'gh api rate limit' };
        }
        lastPrHead = args[args.indexOf('--head') + 1] ?? '';
        lastPrBase = args[args.indexOf('--base') + 1] ?? 'main';
        return { code: 0, stdout: JSON.stringify({ pr_id: '555', url: 'https://github.com/org/repo/pull/555' }), stderr: '' };
      }
      if (cmd === 'gh' && args.includes('view')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 555,
            url: 'https://github.com/org/repo/pull/555',
            headRefName: lastPrHead,
            headRefOid: 'feedface9999',
            baseRefName: lastPrBase,
            headRepository: { name: 'repo' },
            headRepositoryOwner: { login: 'org' },
          }),
          stderr: '',
        };
      }
      if (cmd === 'lark-cli' && args.includes('+messages-reply')) {
        return { code: 0, stdout: JSON.stringify({ message_id: 'om_outbound_anchor_99' }), stderr: '' };
      }
      if (cmd === 'python3' && args.includes('comment')) {
        return { code: 0, stdout: JSON.stringify({ comment_id: 'cmt_42' }), stderr: '' };
      }
      if (cmd === 'node' && args.some((a) => a.endsWith('dispatch.mjs'))) {
        return { code: 0, stdout: JSON.stringify({ outcome: 'blocked' }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    const freshness: FreshnessProbe = {
      async hasHumanReply() {
        return freshnessStatus === 'unavailable'
          ? { status: 'unavailable', reason: 'lark_cli_timeout' }
          : { status: 'fresh' };
      },
    };

    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: makeSampleRepos(),
      runner,
      freshness,
      worktree: makeMockWorktree({
        headSha: 'abc123456789',
        onPush: (_wt, b) => pushedBranches.push(b),
        onRevert: (_repo, _wt, _base, _b, commit) => revertedCommits.push(commit),
      }),
    });

    try {
      // P1-05: Freshness unavailable does NOT send, does NOT collapse, and allows retry once fresh!
      const askCard = await cards.upsert({
        thread_key: 'feishu:oc_ask:1',
        job_id: 'job_ask_1',
        type: 'ask',
        channel: 'decide',
        lines: ['追问'],
        buttons: [
          {
            id: 'ask',
            label: '发出',
            primary: true,
            ops: [
              { op: 'feishu.reply', params: { message_id: 'om_trigger_1', text: '请问复现步骤？' } },
              { op: 'wait.start', params: { job_id: 'job_ask_1', chat_id: 'oc_ask', after_msg_id: 'om_trigger_1' } },
            ],
          },
        ],
        detail: { chat_id: 'oc_ask', message_id: 'om_trigger_1', sender_id: 'ou_reporter' },
      });

      const unavailRes = await executor.execute({
        thread_key: askCard.thread_key,
        choice: 'ask',
        payload_sha: askCard.payload_sha,
      });
      assert.equal(unavailRes.ok, false);
      assert.match(unavailRes.error ?? '', /freshness_unavailable/);
      assert.equal(cards.get(askCard.thread_key)?.state, 'open'); // NOT collapsed!

      // Retry after freshness recovers -> succeeds & P1-06 anchors wait to outbound om_outbound_anchor_99!
      freshnessStatus = 'fresh';
      const askRes = await executor.execute({
        thread_key: askCard.thread_key,
        choice: 'ask',
        payload_sha: askCard.payload_sha,
      });
      assert.equal(askRes.ok, true);
      const wait = db.getWait('job_ask_1')!;
      assert.equal(wait.after_msg_id, 'om_outbound_anchor_99');
      assert.equal(wait.target_user, 'ou_reporter');
      assert.ok((wait.sent_at ?? 0) > 0);

      // P1-01 & P1-02: git.draft_pr checks candidate head_sha, persists push receipt even when pr_create fails!
      const prCard = await cards.upsert({
        thread_key: 'meego:pr_test',
        type: 'ready',
        channel: 'decide',
        lines: ['提 PR'],
        buttons: [
          {
            id: 'pr',
            label: '提 PR',
            primary: true,
            ops: [
              {
                op: 'git.draft_pr',
                params: {
                  branch: 'spy/fix-1',
                  head_sha: 'abc123456789',
                  worktree_path: tmpDir,
                  title: 'fix: multi word title here',
                },
              },
            ],
          },
        ],
        detail: { worktree_path: tmpDir, branch: 'spy/fix-1', candidate_sha: 'abc123456789' },
      });

      const failedPrRes = await executor.execute({
        thread_key: prCard.thread_key,
        choice: 'pr',
        payload_sha: prCard.payload_sha,
      });
      assert.equal(failedPrRes.ok, false);
      assert.equal(pushedBranches.includes('spy/fix-1'), true);
      // Push receipt MUST be preserved in ledger!
      const savedLedger = db.getLedger(failedPrRes.ledger_id)!;
      assert.ok(Array.isArray(savedLedger.receipt.pushed_branches));
      const ghCall = calls.find((c) => c.cmd === 'gh')!;
      const titleIdx = ghCall.args.indexOf('--title');
      assert.equal(ghCall.args[titleIdx + 1], 'fix: multi word title here');

      // P1-03: mitigation.revert_pr rejects HEAD~1 and succeeds with real SHA creating an isolated revert PR!
      failPrCreate = false;
      const badRevCard = await cards.upsert({
        thread_key: 'soc:bad_rev',
        type: 'choose',
        channel: 'interrupt',
        lines: ['回滚'],
        buttons: [
          {
            id: 'rev',
            label: '回滚',
            primary: true,
            ops: [{ op: 'mitigation.revert_pr', params: { commit: 'HEAD~1', repo_path: tmpDir } }],
          },
        ],
      });
      const badRevRes = await executor.execute({
        thread_key: badRevCard.thread_key,
        choice: 'rev',
        payload_sha: badRevCard.payload_sha,
      });
      assert.equal(badRevRes.ok, false);
      assert.match(badRevRes.error ?? '', /resolved commit SHA/i);

      const goodRevCard = await cards.upsert({
        thread_key: 'soc:good_rev',
        type: 'choose',
        channel: 'interrupt',
        lines: ['回滚'],
        buttons: [
          {
            id: 'rev',
            label: '回滚',
            primary: true,
            ops: [{ op: 'mitigation.revert_pr', params: { commit: 'a1b2c3d4e5', repo_path: tmpDir } }],
          },
        ],
      });
      const goodRevRes = await executor.execute({
        thread_key: goodRevCard.thread_key,
        choice: 'rev',
        payload_sha: goodRevCard.payload_sha,
      });
      assert.equal(goodRevRes.ok, true);
      assert.deepEqual(revertedCommits, ['a1b2c3d4e5']);

      // P1-08: meego.comment rejects missing comment (NEVER falls back to card.lines[0]!)
      const badMeegoCard = await cards.upsert({
        thread_key: 'meego:no_comment',
        type: 'ready',
        channel: 'decide',
        lines: ['不应该被当成评论发出去'],
        buttons: [
          {
            id: 'cmt',
            label: '评论',
            primary: true,
            ops: [{ op: 'meego.comment', params: { url: 'https://meego.feishu.cn/p/issue/detail/1' } }],
          },
        ],
      });
      const badMeegoRes = await executor.execute({
        thread_key: badMeegoCard.thread_key,
        choice: 'cmt',
        payload_sha: badMeegoCard.payload_sha,
      });
      assert.equal(badMeegoRes.ok, false);
      assert.match(badMeegoRes.error ?? '', /explicit comment/i);

      // P1-10: task.dispatch verifies plan_sha and rejects outcome='blocked'
      const planFile = join(tmpDir, 'plan.json');
      writeFileSync(planFile, JSON.stringify({ tasks: [] }), 'utf8');
      const planSha = createHash('sha256').update(readFileSync(planFile)).digest('hex');
      const dispatchCard = await cards.upsert({
        thread_key: 'spec:dispatch_1',
        type: 'ready',
        channel: 'decide',
        lines: ['委派'],
        buttons: [
          {
            id: 'apply',
            label: '确认委派',
            primary: true,
            ops: [{ op: 'task.dispatch', params: { plan_file: planFile, plan_sha: planSha } }],
          },
        ],
      });
      const dispatchRes = await executor.execute({
        thread_key: dispatchCard.thread_key,
        choice: 'apply',
        payload_sha: dispatchCard.payload_sha,
      });
      assert.equal(dispatchRes.ok, false);
      assert.match(dispatchRes.error ?? '', /outcome=blocked/);

      // P1-11: job.choose with no registered continuation MUST fail!
      const orphanJobCard = await cards.upsert({
        thread_key: 'spec:no_cont',
        type: 'choose',
        channel: 'decide',
        lines: ['无续跑处理器'],
        buttons: [
          { id: 'go', label: '继续', primary: true, ops: [{ op: 'job.choose', params: { job_id: 'x' } }] },
        ],
      });
      const orphanJobRes = await executor.execute({
        thread_key: orphanJobCard.thread_key,
        choice: 'go',
        payload_sha: orphanJobCard.payload_sha,
      });
      assert.equal(orphanJobRes.ok, false);
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('HTTP REST + SSE Server round-trip (P0-01 HTTP 409, P0-02 grant streak, P1-14 ear ended)', () => {
  it('serves static files safely, streams SSE events, enforces 409 on stale execute, and handles /api/ear/status ended:true', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'supamec-web-'));
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>SupaMec</title>', 'utf8');

    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const { notifier, watchNudges } = makeMockNotifier();
    const cards = new CardStore(db, bus, { notifier, triggers });
    const attention = new AttentionEngine(db, triggers);
    const { runner } = makeMockRunner((cmd, args) => {
      if (cmd === 'lark-cli' && args.includes('+messages-reply')) {
        return { code: 0, stdout: JSON.stringify({ message_id: 'om_http_1' }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: makeSampleRepos(),
      runner,
      notifier,
    });

    const endedMeetings: string[] = [];
    const httpSrv = createSpyServer({
      db,
      bus,
      cards,
      attention,
      executor,
      webDir,
      notifier,
      heartbeatMs: 500,
      onMeetingEnded: async (id) => {
        endedMeetings.push(id);
      },
      handoffStreamer: async (_threadId, text, _cwd, onChunk) => {
        onChunk(`echo:${text}:part1 `);
        onChunk('part2');
        return { ok: true, output: `echo:${text}:part1 part2` };
      },
    });

    const ac = new AbortController();
    let sseReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const { url } = await httpSrv.listen('127.0.0.1', 0);

      const indexRes = await fetch(`${url}/`);
      assert.equal(indexRes.status, 200);
      assert.match(await indexRes.text(), /SupaMec/);

      const travRes = await fetch(`${url}/%2e%2e/package.json`);
      assert.ok(travRes.status === 403 || travRes.status === 404);

      const sseRes = await fetch(`${url}/api/stream`, { signal: ac.signal });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body!.getReader();
      sseReader = reader;
      const decoder = new TextDecoder();
      let sseBuffer = '';

      const readUntil = async (needle: string, timeoutMs = 3000): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (!sseBuffer.includes(needle)) {
          if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for SSE chunk containing "${needle}"`);
          }
          const { value, done } = await reader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });
        }
      };

      await readUntil('event: badge');

      const card = await cards.upsert({
        thread_key: 'meego:4521',
        type: 'ready',
        channel: 'decide',
        lines: ['【Meego·白屏】已修', '证据：红→绿', '已做：单测', 'diff：+5/-1', '因为：指派给你'],
        buttons: [
          {
            id: 'send',
            label: '发送确认',
            primary: true,
            ops: [{ op: 'feishu.reply', params: { message_id: 'om_m1', text: '已修复' } }],
          },
        ],
        codex_thread: 'th_test_4521',
        detail: { message_id: 'om_m1', draft: '已修复', diff: '+if (!sku) return null;' },
      });

      await readUntil('meego:4521');

      // Stale payload_sha -> HTTP 409!
      const staleHttp = await fetch(`${url}/api/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ thread_key: 'meego:4521', choice: 'send', payload_sha: 'wrong_sha', via: 'web' }),
      });
      assert.equal(staleHttp.status, 409);

      // Valid execute with exact payload_sha -> HTTP 200
      const execRes = (await (
        await fetch(`${url}/api/execute`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            thread_key: 'meego:4521',
            choice: 'send',
            payload_sha: card.payload_sha,
            via: 'web',
          }),
        })
      ).json()) as { ok: boolean; ledger_id: string };
      assert.equal(execRes.ok, true);

      const undoRes = (await (
        await fetch(`${url}/api/undo/${encodeURIComponent(execRes.ledger_id)}`, { method: 'POST' })
      ).json()) as { ok: boolean };
      assert.equal(undoRes.ok, true);

      // Handoff SSE streaming
      const handoffRes = (await (
        await fetch(`${url}/api/handoff`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ thread_key: 'meego:4521', text: '再加一个边界单测' }),
        })
      ).json()) as { ok: boolean; output: string };
      assert.equal(handoffRes.ok, true);
      await readUntil('event: handoff.chunk');

      // Grant with <5 approvals -> HTTP 400!
      const earlyGrant = await fetch(`${url}/api/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'meego.comment', target: 'checkout-web' }),
      });
      assert.equal(earlyGrant.status, 400);

      // Seed 5 unedited approvals -> HTTP 200!
      for (let i = 0; i < 5; i += 1) {
        db.recordGrantApprovalEvent(`t_${i}`, 'meego.comment', 'checkout-web', true);
      }
      const goodGrant = await fetch(`${url}/api/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'meego.comment', target: 'checkout-web' }),
      });
      assert.equal(goodGrant.status, 200);
      assert.equal(
        (await fetch(`${url}/api/grant?kind=meego.comment&target=checkout-web`, { method: 'DELETE' })).status,
        200,
      );

      // State with can_notify
      const statePost = (await (
        await fetch(`${url}/api/state`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idle: 8, front_app: 'Safari', locked: false, in_meeting: false, can_notify: true }),
        })
      ).json()) as { delivery: string };
      assert.equal(statePost.delivery, 'mac');

      // Meeting whispers & P1-14 /api/ear/status ended: true (idempotent!)
      await fetch(`${url}/api/meeting/mtg_1/whisper`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'mentioned', text: '被问排期：周四联调', topic: 'schedule', confidence: 0.95 }),
      });
      assert.equal(watchNudges.length, 1);

      await fetch(`${url}/api/ear/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ meeting_id: 'mtg_1', ok: false, alert: '系统音频无输入', ended: true }),
      });
      await fetch(`${url}/api/ear/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ meeting_id: 'mtg_1', ok: true, ended: true }),
      });
      assert.deepEqual(endedMeetings, ['mtg_1']); // Idempotent!

      const health = (await (await fetch(`${url}/api/health`)).json()) as {
        ear_status_by_meeting: Record<string, unknown>;
        delivery: { mac_idle_s: number; mac_heartbeat_stale_s: number };
      };
      assert.ok(health.ear_status_by_meeting.mtg_1 !== undefined);
      assert.equal(health.delivery.mac_idle_s, triggers.delivery.mac_idle_s);
    } finally {
      if (sseReader) {
        await sseReader.cancel().catch(() => {});
      }
      ac.abort();
      await httpSrv.close();
      db.close();
      rmSync(webDir, { recursive: true, force: true });
    }
  });
});

function invokeServerInProcess(
  server: Server,
  method: string,
  url: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; text: string; json: () => unknown }> {
  return new Promise((resolvePromise) => {
    const req = new EventEmitter() as EventEmitter & {
      method: string;
      url: string;
      destroy: () => void;
    };
    req.method = method;
    req.url = url;
    req.destroy = () => {};

    const res = new EventEmitter() as EventEmitter & {
      headersSent: boolean;
      writableEnded: boolean;
      destroyed: boolean;
      writeHead: (statusCode: number) => void;
      write: (chunk: Buffer | string) => boolean;
      end: (chunk?: Buffer | string) => void;
    };
    res.headersSent = false;
    res.writableEnded = false;
    res.destroyed = false;

    let status = 200;
    const chunks: Buffer[] = [];
    res.writeHead = (s) => {
      status = s;
      res.headersSent = true;
    };
    res.write = (c) => {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
      return true;
    };
    res.end = (c) => {
      if (c !== undefined) res.write(c);
      res.writableEnded = true;
      const text = Buffer.concat(chunks).toString('utf8');
      resolvePromise({ status, text, json: () => JSON.parse(text) });
    };

    server.emit('request', req, res);
    process.nextTick(() => {
      if (body !== undefined) {
        req.emit('data', Buffer.from(JSON.stringify(body)));
      }
      req.emit('end');
    });
  });
}

describe('Round 2 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces P0-02 (human-only execute / 400 on via:grant), P0-01 (two-phase claim across paused freshness probe), R2-01 (tickets/service_id SHA & grant payload_sha), R2-02 (calibration.vote), and R2-03 (PR body edit breaks grant streak)', async () => {
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const attention = new AttentionEngine(db, triggers);

    let releaseProbe: (() => void) | null = null;
    const triggerRelease = () => {
      if (releaseProbe) releaseProbe();
    };
    let pauseFreshness = false;
    let lastR2PrHead = '';
    let lastR2PrBase = 'main';
    const { runner, calls } = makeMockRunner((cmd, args) => {
      if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
        return { code: 0, stdout: 'https://github.com/org/repo.git\n', stderr: '' };
      }
      if (cmd === 'lark-cli' && args.includes('+messages-reply')) {
        return { code: 0, stdout: JSON.stringify({ message_id: 'om_r2_sent' }), stderr: '' };
      }
      if (cmd === 'gh' && args.includes('create')) {
        lastR2PrHead = args[args.indexOf('--head') + 1] ?? '';
        lastR2PrBase = args[args.indexOf('--base') + 1] ?? 'main';
        return { code: 0, stdout: 'https://github.com/org/repo/pull/42\n', stderr: '' };
      }
      if (cmd === 'gh' && args.includes('view')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 42,
            url: 'https://github.com/org/repo/pull/42',
            headRefName: lastR2PrHead,
            headRefOid: 'deadbeef1234',
            baseRefName: lastR2PrBase,
            headRepository: { name: 'repo' },
            headRepositoryOwner: { login: 'org' },
          }),
          stderr: '',
        };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    const freshness: FreshnessProbe = {
      async hasHumanReply() {
        if (pauseFreshness) {
          await new Promise<void>((r) => {
            releaseProbe = r;
          });
        }
        return { status: 'fresh' };
      },
    };

    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: makeSampleRepos(),
      runner,
      freshness,
      worktree: makeMockWorktree({ headSha: 'deadbeef1234' }),
    });

    const httpSrv = createSpyServer({ db, bus, cards, attention, executor });

    try {
      // 1. P0-02: Public execute() AND POST /api/execute MUST reject `via: 'grant'`!
      const mitCard = await cards.upsert({
        thread_key: 'soc:mit_guard',
        type: 'choose',
        channel: 'interrupt',
        lines: ['【SOC·P0】回滚确认'],
        buttons: [
          {
            id: 'mit',
            label: '执行限流',
            primary: true,
            ops: [{ op: 'mitigation.cmd', params: { cmd: 'echo danger' } }],
          },
        ],
      });
      const directForge = await executor.execute({
        thread_key: mitCard.thread_key,
        choice: 'mit',
        payload_sha: mitCard.payload_sha,
        via: 'grant',
      });
      assert.equal(directForge.ok, false);
      assert.match(directForge.error ?? '', /invalid_decision_via/);

      const httpForge = await invokeServerInProcess(httpSrv.server, 'POST', '/api/execute', {
        thread_key: mitCard.thread_key,
        choice: 'mit',
        payload_sha: mitCard.payload_sha,
        via: 'grant',
      });
      assert.equal(httpForge.status, 400);
      assert.equal(calls.length, 0);

      // 2. P0-01: Collapse card WHILE async freshness probe is paused -> Phase 2 aborts with ZERO outbound calls and card STAYS collapsed!
      const raceCard = await cards.upsert({
        thread_key: 'feishu:oc_race:1',
        type: 'ready',
        channel: 'decide',
        lines: ['回复草稿'],
        buttons: [
          {
            id: 'send',
            label: '发送',
            primary: true,
            ops: [{ op: 'feishu.reply', params: { message_id: 'om_race_1', text: '马上处理' } }],
          },
        ],
        detail: { chat_id: 'oc_race', message_id: 'om_race_1', draft: '马上处理' },
      });

      pauseFreshness = true;
      const pendingExec = executor.execute({
        thread_key: raceCard.thread_key,
        choice: 'send',
        payload_sha: raceCard.payload_sha,
        via: 'web',
      });
      // Give microtask queue a tick so freshness probe is paused
      await new Promise((r) => setTimeout(r, 10));
      // Collapse card while freshness check is in flight
      await cards.collapse(raceCard.thread_key, '你已在飞书手动回复');
      assert.equal(cards.get(raceCard.thread_key)?.state, 'collapsed');
      // Now release freshness probe (returning fresh!)
      pauseFreshness = false;
      triggerRelease();
      const raceRes = await pendingExec;
      assert.equal(raceRes.ok, false);
      assert.equal(raceRes.superseded, true);
      assert.equal(calls.length, 0, 'ZERO outbound commands may execute after collapse during freshness!');
      assert.equal(cards.get(raceCard.thread_key)?.state, 'collapsed', 'Collapsed card must NEVER flip to done!');

      // 3. R2-01: `detail.service_id` & `detail.tickets` change `payload_sha`, and POST /api/grant requires matching payload_sha!
      const baseSpecSha = computeCardPayloadSha({
        thread_key: 'spec:r2_sha_check',
        type: 'choose',
        lines: ['Spec'],
        buttons: [{ id: 'approve_spec', label: '确认' }],
        detail: {
          service_id: 'svc-a',
          spec_markdown: '# Spec',
          tickets: [{ id: 't1', service_id: 'svc-a' }],
        } as Card['detail'],
      });
      const changedTicketSha = computeCardPayloadSha({
        thread_key: 'spec:r2_sha_check',
        type: 'choose',
        lines: ['Spec'],
        buttons: [{ id: 'approve_spec', label: '确认' }],
        detail: {
          service_id: 'svc-a',
          spec_markdown: '# Spec',
          tickets: [{ id: 't1', service_id: 'svc-b' }],
        } as Card['detail'],
      });
      assert.notEqual(baseSpecSha, changedTicketSha);

      for (let i = 0; i < 5; i += 1) {
        db.recordGrantApprovalEvent(`g_${i}`, 'feishu.simple_reply', 'oc_grant_r2', true);
      }
      const grantCard = await cards.upsert({
        thread_key: 'feishu:oc_grant_r2:1',
        type: 'ready',
        channel: 'decide',
        lines: ['授权测试'],
        buttons: [{ id: 'send', label: '发', primary: true }],
        detail: {
          grant_candidate: { kind: 'feishu.simple_reply', target: 'oc_grant_r2' },
        },
      });
      const grantMissingSha = await invokeServerInProcess(httpSrv.server, 'POST', '/api/grant', {
        thread_key: grantCard.thread_key,
      });
      assert.equal(grantMissingSha.status, 400);
      const grantStaleSha = await invokeServerInProcess(httpSrv.server, 'POST', '/api/grant', {
        thread_key: grantCard.thread_key,
        payload_sha: 'stale_sha',
      });
      assert.equal(grantStaleSha.status, 409);
      const grantGoodSha = await invokeServerInProcess(httpSrv.server, 'POST', '/api/grant', {
        thread_key: grantCard.thread_key,
        payload_sha: grantCard.payload_sha,
      });
      assert.equal(grantGoodSha.status, 200);

      // 4. R2-02: `calibration.vote` does NOT consume card's decision lock -> primary action on SAME payload_sha succeeds!
      const calCard = await cards.upsert({
        thread_key: 'feishu:oc_cal:1',
        type: 'ready',
        channel: 'decide',
        lines: ['校准测试'],
        buttons: [
          {
            id: 'send',
            label: '发送',
            primary: true,
            ops: [{ op: 'feishu.reply', params: { message_id: 'om_cal_1', text: '好的' } }],
          },
        ],
        detail: { chat_id: 'oc_cal', message_id: 'om_cal_1', draft: '好的', calibration_pending: true },
      });
      const voteRes = await executor.execute({
        thread_key: calCard.thread_key,
        choice: 'calibration_up',
        payload_sha: calCard.payload_sha,
        via: 'web',
      });
      assert.equal(voteRes.ok, true);
      assert.equal(cards.get(calCard.thread_key)?.state, 'open');
      assert.equal(cards.get(calCard.thread_key)?.payload_sha, calCard.payload_sha);

      const primaryAfterVote = await executor.execute({
        thread_key: calCard.thread_key,
        choice: 'send',
        payload_sha: calCard.payload_sha,
        via: 'web',
      });
      assert.equal(primaryAfterVote.ok, true);
      assert.equal(cards.get(calCard.thread_key)?.state, 'done');

      // 5. P0-02 / R2-03: Overriding PR `op.params.body` via `edits.draft` when `detail.draft` is absent breaks Grant streak!
      for (let i = 0; i < 5; i += 1) {
        const prC = await cards.upsert({
          thread_key: `meego:pr_edit_${i}`,
          type: 'ready',
          channel: 'decide',
          lines: [`PR #${i}`],
          buttons: [
            {
              id: 'pr',
              label: '提 PR',
              primary: true,
              ops: [
                {
                  op: 'git.draft_pr',
                  grant_kind: 'git.draft_pr',
                  target: 'svc-pr-edit',
                  params: {
                    worktree_path: tmpdir(),
                    branch: `spy/fix-${i}`,
                    head_sha: 'deadbeef1234',
                    body: 'Original generated PR body',
                    title: 'fix: bug',
                  },
                },
              ],
            },
          ],
          detail: { service_id: 'svc-pr-edit', candidate_sha: 'deadbeef1234' },
        });
        const r = await executor.execute({
          thread_key: prC.thread_key,
          choice: 'pr',
          payload_sha: prC.payload_sha,
          edits: { draft: 'Human edited PR body' },
          via: 'web',
        });
        assert.equal(r.ok, true);
      }
      assert.equal(db.getUneditedApprovalStreak('git.draft_pr', 'svc-pr-edit'), 0);
      assert.throws(() => executor.grant('git.draft_pr', 'svc-pr-edit'));
    } finally {
      await httpSrv.close();
      db.close();
    }
  });

  it('enforces P1-01 (refspec push + remote SHA verify), P1-03 (plain PR URL), P1-06 (--user-id & canonical chat_id), P1-08 (meego_mutate.py), P1-10 (dispatch strict JSON/uncertain), P1-11 (mergeJobResult + onChoice failure), P1-12 (concurrent undo + unknown batch undo), P1-16 (Taipei TZ + assignee + preflight), P1-18 & P1-19', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r2-p1-'));
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    triggers.active_hours.timezone = 'Asia/Taipei';
    const cards = new CardStore(db, bus, { triggers });
    const attention = new AttentionEngine(db, triggers);

    // P1-16: Asia/Taipei must produce +08:00, NEVER 18:00Z!
    const fixedTs = Date.UTC(2026, 3, 15, 2, 0, 0);
    assert.equal(normalizeTodoDue('今天下班', fixedTs, 'Asia/Taipei'), '2026-04-15T18:00:00+08:00');
    assert.equal(normalizeTodoDue('今天下班', fixedTs, 'America/Los_Angeles'), '2026-04-14T18:00:00-07:00');

    // P1-03: parsePrCreateReceipt parses default plain `gh pr create` URL and rejects garbage
    assert.deepEqual(parsePrCreateReceipt('https://github.com/org/repo/pull/42\n'), {
      pr_id: '42',
      pr_url: 'https://github.com/org/repo/pull/42',
    });
    assert.equal(parsePrCreateReceipt('some random warning output'), null);

    // P1-19: selectDeliveryTarget requires AFFIRMATIVE can_notify === true!
    const nowTs = Date.now();
    db.setUserState(
      { idle: 3, front_app: 'Safari', mic_busy: false, locked: false, focus: '', in_meeting: false },
      nowTs,
    );
    assert.equal(attention.selectDeliveryTarget(undefined, nowTs), 'remote');

    // P1-11: mergeJobResult preserves spec_session!
    db.createJob({
      id: 'job_s5_preserve',
      scenario: 's5_spec',
      fp: null,
      thread_key: 'spec:job_s5_preserve',
      service: null,
      worktree: null,
      state: 'running',
      round: 1,
      codex_thread: 'th_1',
      result: { spec_session: { jobId: 'job_s5_preserve', stage: 'implementing' } },
    });
    db.mergeJobResult('job_s5_preserve', { review_audit: [{ axis: 'spec', ok: false }] });
    const preservedJob = db.getJob('job_s5_preserve')!;
    assert.deepEqual(preservedJob.result?.spec_session, {
      jobId: 'job_s5_preserve',
      stage: 'implementing',
    });

    // P1-08: Exercise the REAL engine-owned `engine/scripts/meego_mutate.py` script offline!
    const thisDir = dirname(fileURLToPath(import.meta.url));
    const realMeegoScript = resolve(thisDir, '..', '..', 'scripts', 'meego_mutate.py');
    assert.equal(existsSync(realMeegoScript), true, `Expected ${realMeegoScript} to exist`);
    const realRunner = createDefaultCommandRunner();
    const realProbe = await realRunner.run('python3', [
      realMeegoScript,
      'comment',
      '--url',
      'https://meego.feishu.cn/p/issue/detail/999',
      '--comment',
      'offline test',
    ]);
    assert.notEqual(realProbe.code, 0);
    const realProbeJson = JSON.parse(realProbe.stdout) as { ok: boolean; reason?: string };
    assert.equal(realProbeJson.ok, false);

    // Mocked executor tests for P1-01, P1-03, P1-06, P1-08, P1-10, P1-11, P1-12, P1-16
    const refspecPushes: Array<{ sha: string; branch: string }> = [];
    let remoteShaToReturn: string | null = 'aabbccdd11223344556677889900aabbccdd1122';
    let dispatchStdout = JSON.stringify({ outcome: 'uncertain' });
    let meegoDeleteStdout = JSON.stringify({ ok: true, deleted: true, comment_id: 'cmt_99' });
    let slowDeleteCount = 0;

    let lastP1PrHead = '';
    let lastP1PrBase = 'main';
    const { runner, calls } = makeMockRunner(async (cmd, args) => {
      if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
        return { code: 0, stdout: 'https://github.com/org/repo.git\n', stderr: '' };
      }
      if (cmd === 'gh' && args.includes('create')) {
        lastP1PrHead = args[args.indexOf('--head') + 1] ?? '';
        lastP1PrBase = args[args.indexOf('--base') + 1] ?? 'main';
        return { code: 0, stdout: 'https://github.com/org/repo/pull/42\n', stderr: '' };
      }
      if (cmd === 'gh' && args.includes('view')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 42,
            url: 'https://github.com/org/repo/pull/42',
            headRefName: lastP1PrHead,
            headRefOid: 'aabbccdd11223344556677889900aabbccdd1122',
            baseRefName: lastP1PrBase,
            headRepository: { name: 'repo' },
            headRepositoryOwner: { login: 'org' },
          }),
          stderr: '',
        };
      }
      if (cmd === 'lark-cli' && args.includes('+messages-send')) {
        return {
          code: 0,
          stdout: JSON.stringify({ message_id: 'om_dm_sent_1', chat_id: 'oc_canonical_dm_1' }),
          stderr: '',
        };
      }
      if (cmd === 'lark-cli' && args.includes('+messages-reply')) {
        return { code: 0, stdout: JSON.stringify({ message_id: 'om_rep_u1' }), stderr: '' };
      }
      if (cmd === 'lark-cli' && args.includes('messages') && args.includes('delete')) {
        slowDeleteCount += 1;
        await new Promise((r) => setTimeout(r, 20));
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      if (cmd === 'lark-cli' && args.includes('+create')) {
        if (args.includes('TIMEOUT_TASK')) {
          return { code: 1, stdout: '', stderr: '', timedOut: true };
        }
        return { code: 0, stdout: JSON.stringify({ task_guid: 'tg_r2_1' }), stderr: '' };
      }
      if (cmd === 'python3' && args[0]?.endsWith('meego_mutate.py')) {
        if (args[1] === 'comment') {
          return { code: 0, stdout: JSON.stringify({ ok: true, comment_id: 'cmt_99' }), stderr: '' };
        }
        if (args[1] === 'transition') {
          return { code: 0, stdout: JSON.stringify({ ok: true, state: 'fixing' }), stderr: '' };
        }
        if (args[1] === 'check-comment') {
          return { code: 0, stdout: JSON.stringify({ ok: true, status: 'ok', exists: true, comment_id: 'cmt_99' }), stderr: '' };
        }
        if (args[1] === 'delete-comment') {
          return { code: 0, stdout: meegoDeleteStdout, stderr: '' };
        }
      }
      if (cmd === 'node' && args.some((a) => a.endsWith('dispatch.mjs'))) {
        return { code: 0, stdout: dispatchStdout, stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    const wt = {
      ...makeMockWorktree({ headSha: 'aabbccdd11223344556677889900aabbccdd1122' }),
      async pushRefspec(_wtPath: string, sha: string, branch: string) {
        refspecPushes.push({ sha, branch });
      },
      async remoteHeadSha() {
        return remoteShaToReturn;
      },
    };

    const failReportCard = await cards.upsert({
      thread_key: 'spec:cont_fail',
      type: 'choose',
      channel: 'decide',
      lines: ['待确认 Spec'],
      buttons: [{ id: 'approve_spec', label: '确认', primary: true, ops: [{ op: 'job.resume', params: { job_id: 'j_fail' } }] }],
    });

    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: makeSampleRepos(),
      meegoMutateScriptPath: realMeegoScript,
      runner,
      worktree: wt,
      continuation: {
        async onChoice() {
          // Surfaces a new report card AND returns typed failure outcome (P1-11)
          const reportCard = cards.upsertSync({
            thread_key: failReportCard.thread_key,
            type: 'report',
            channel: 'decide',
            lines: ['🧾 Spec 实现失败'],
            buttons: [{ id: 'close', label: '关闭', action: 'dismiss' }],
          });
          return { ok: false, outcome: 'failed', error: 'spec_impl_failed', card: reportCard };
        },
      },
    });

    const httpSrv = createSpyServer({ db, bus, cards, attention, executor });

    try {
      // P1-01: git.draft_pr uses pushRefspec + verifies remoteHeadSha; mismatch -> unknown without pr_create!
      remoteShaToReturn = '0000000000000000000000000000000000000000';
      const mismatchPrCard = await cards.upsert({
        thread_key: 'meego:mismatch_remote',
        type: 'ready',
        channel: 'decide',
        lines: ['提 PR'],
        buttons: [
          {
            id: 'pr',
            label: '提 PR',
            primary: true,
            ops: [
              {
                op: 'git.draft_pr',
                params: {
                  worktree_path: tmpDir,
                  branch: 'spy/fix-remote',
                  head_sha: 'aabbccdd11223344556677889900aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const mismatchRes = await executor.execute({
        thread_key: mismatchPrCard.thread_key,
        choice: 'pr',
        payload_sha: mismatchPrCard.payload_sha,
      });
      assert.equal(mismatchRes.outcome, 'unknown');
      assert.equal(refspecPushes.length, 1);
      assert.equal(calls.some((c) => c.cmd === 'gh'), false);

      // P1-01 + P1-03: Matching remote SHA + plain PR URL succeeds!
      remoteShaToReturn = 'aabbccdd11223344556677889900aabbccdd1122';
      const goodPrCard = await cards.upsert({
        thread_key: 'meego:good_plain_url',
        type: 'ready',
        channel: 'decide',
        lines: ['提 PR'],
        buttons: [
          {
            id: 'pr',
            label: '提 PR',
            primary: true,
            ops: [
              {
                op: 'git.draft_pr',
                params: {
                  worktree_path: tmpDir,
                  branch: 'spy/fix-good',
                  head_sha: 'aabbccdd11223344556677889900aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const goodPrRes = await executor.execute({
        thread_key: goodPrCard.thread_key,
        choice: 'pr',
        payload_sha: goodPrCard.payload_sha,
      });
      assert.equal(goodPrRes.ok, true);
      const prOpReceipt = (goodPrRes.receipt.ops as Array<Record<string, unknown>>)[0]!;
      assert.equal(prOpReceipt.pr_id, '42');
      assert.equal(prOpReceipt.pr_url, 'https://github.com/org/repo/pull/42');

      // P1-06: feishu.send targeting `ou_...` uses `--user-id` and indexes wait by canonical `oc_...`!
      const dmAskCard = await cards.upsert({
        thread_key: 'meego:dm_ask_1',
        job_id: 'job_dm_ask_1',
        type: 'ask',
        channel: 'decide',
        lines: ['追问报告人'],
        buttons: [
          {
            id: 'ask',
            label: '发送',
            primary: true,
            ops: [
              { op: 'feishu.send', params: { receive_id: 'ou_reporter_77', text: '麻烦提供复现账号' } },
              { op: 'wait.start', params: { job_id: 'job_dm_ask_1' } },
            ],
          },
        ],
      });
      const dmAskRes = await executor.execute({
        thread_key: dmAskCard.thread_key,
        choice: 'ask',
        payload_sha: dmAskCard.payload_sha,
      });
      assert.equal(dmAskRes.ok, true);
      const sendCall = calls.find((c) => c.cmd === 'lark-cli' && c.args.includes('+messages-send'))!;
      assert.equal(sendCall.args.includes('--user-id'), true);
      assert.equal(sendCall.args.includes('--receive-id'), false);
      const savedWait = db.getWait('job_dm_ask_1')!;
      assert.equal(savedWait.chat_id, 'oc_canonical_dm_1');
      assert.equal(savedWait.target_user, 'ou_reporter_77');
      assert.equal(savedWait.after_msg_id, 'om_dm_sent_1');

      // P1-08: meego.comment + meego.transition + undo delete-comment via meego_mutate.py
      const meegoCard = await cards.upsert({
        thread_key: 'meego:mut_1',
        type: 'ready',
        channel: 'decide',
        lines: ['Meego 更新'],
        buttons: [
          {
            id: 'go',
            label: '执行',
            primary: true,
            ops: [
              { op: 'meego.comment', params: { url: 'https://meego.feishu.cn/p/issue/detail/1', comment: '已提交 PR' } },
              { op: 'meego.transition', params: { url: 'https://meego.feishu.cn/p/issue/detail/1', state: 'fixing', transition_enabled: true } },
            ],
          },
        ],
      });
      const meegoRes = await executor.execute({
        thread_key: meegoCard.thread_key,
        choice: 'go',
        payload_sha: meegoCard.payload_sha,
      });
      assert.equal(meegoRes.ok, true);
      // Empty output on delete-comment MUST fail undo (never accept silent exit 0!)
      meegoDeleteStdout = '';
      const badUndo = await executor.undo(meegoRes.ledger_id);
      assert.equal(badUndo.ok, false);
      // Valid `{ ok: true, deleted: true }` succeeds!
      meegoDeleteStdout = JSON.stringify({ ok: true, deleted: true, comment_id: 'cmt_99' });
      const goodUndo = await executor.undo(meegoRes.ledger_id);
      assert.equal(goodUndo.ok, true);

      // P1-10: task.dispatch `uncertain` -> `unknown`, malformed stdout -> `failed`, `applied` -> `ok`
      const planFile = join(tmpDir, 'plan-r2.json');
      writeFileSync(planFile, JSON.stringify({ requestId: 'r1' }), 'utf8');
      const planSha = createHash('sha256').update(readFileSync(planFile)).digest('hex');

      const d1 = await cards.upsert({
        thread_key: 'spec:d_uncertain',
        type: 'ready',
        channel: 'decide',
        lines: ['委派1'],
        buttons: [{ id: 'go', label: '确认', primary: true, ops: [{ op: 'task.dispatch', params: { plan_file: planFile, plan_sha: planSha } }] }],
      });
      dispatchStdout = JSON.stringify({ outcome: 'uncertain' });
      assert.equal((await executor.execute({ thread_key: d1.thread_key, choice: 'go', payload_sha: d1.payload_sha })).outcome, 'unknown');

      const d2 = await cards.upsert({
        thread_key: 'spec:d_empty',
        type: 'ready',
        channel: 'decide',
        lines: ['委派2'],
        buttons: [{ id: 'go', label: '确认', primary: true, ops: [{ op: 'task.dispatch', params: { plan_file: planFile, plan_sha: planSha } }] }],
      });
      dispatchStdout = '   ';
      assert.equal((await executor.execute({ thread_key: d2.thread_key, choice: 'go', payload_sha: d2.payload_sha })).outcome, 'unknown');

      const d3 = await cards.upsert({
        thread_key: 'spec:d_ok',
        type: 'ready',
        channel: 'decide',
        lines: ['委派3'],
        buttons: [{ id: 'go', label: '确认', primary: true, ops: [{ op: 'task.dispatch', params: { plan_file: planFile, plan_sha: planSha } }] }],
      });
      dispatchStdout = JSON.stringify({ outcome: 'applied' });
      assert.equal((await executor.execute({ thread_key: d3.thread_key, choice: 'go', payload_sha: d3.payload_sha })).outcome, 'ok');

      // P1-11: Failing continuation propagates `'failed'` to ledger while preserving newly surfaced failure report card!
      const contRes = await executor.execute({
        thread_key: failReportCard.thread_key,
        choice: 'approve_spec',
        payload_sha: failReportCard.payload_sha,
      });
      assert.equal(contRes.ok, false);
      assert.equal(contRes.outcome, 'failed');
      assert.equal(db.getLedger(contRes.ledger_id)?.outcome, 'failed');
      assert.equal(cards.get(failReportCard.thread_key)?.type, 'report');
      assert.equal(cards.get(failReportCard.thread_key)?.state, 'open');

      // P1-16: Malformed todo.create fails in preflight BEFORE earlier feishu.reply executes, AND valid `params.assignee` is forwarded!
      const callsBeforeBadBatch = calls.length;
      const badTodoBatch = await cards.upsert({
        thread_key: 'feishu:oc_bad_todo',
        type: 'ready',
        channel: 'decide',
        lines: ['坏待办测试'],
        buttons: [
          {
            id: 'go',
            label: '执行',
            primary: true,
            ops: [
              { op: 'feishu.reply', params: { message_id: 'om_bt_1', text: '不应该发出去' } },
              { op: 'todo.create', params: { title: '' } },
            ],
          },
        ],
      });
      const badTodoRes = await executor.execute({
        thread_key: badTodoBatch.thread_key,
        choice: 'go',
        payload_sha: badTodoBatch.payload_sha,
      });
      assert.equal(badTodoRes.ok, false);
      assert.equal(calls.length, callsBeforeBadBatch, 'Earlier feishu.reply must NOT run when todo.create fails preflight!');

      const goodTodoCard = await cards.upsert({
        thread_key: 'feishu:oc_good_todo',
        type: 'ready',
        channel: 'decide',
        lines: ['好待办'],
        buttons: [
          {
            id: 'go',
            label: '建待办',
            primary: true,
            ops: [{ op: 'todo.create', params: { title: '跟进灰度', assignee: 'ou_alice_9', due: '今天下班' } }],
          },
        ],
      });
      const goodTodoRes = await executor.execute({
        thread_key: goodTodoCard.thread_key,
        choice: 'go',
        payload_sha: goodTodoCard.payload_sha,
      });
      assert.equal(goodTodoRes.ok, true);
      const todoCreateCall = calls.find((c) => c.cmd === 'lark-cli' && c.args.includes('+create'))!;
      assert.equal(todoCreateCall.args[todoCreateCall.args.indexOf('--assignee') + 1], 'ou_alice_9');
      assert.equal(todoCreateCall.args[todoCreateCall.args.indexOf('--due') + 1]?.endsWith('+08:00'), true);

      // P1-12: Concurrent undo() calls execute reversal ONLY ONCE + `unknown` batch retains confirmed reversible undo!
      const unknownBatchCard = await cards.upsert({
        thread_key: 'feishu:oc_unk_undo',
        type: 'ready',
        channel: 'decide',
        lines: ['部分超时可撤销'],
        buttons: [
          {
            id: 'go',
            label: '执行',
            primary: true,
            ops: [
              { op: 'feishu.reply', params: { message_id: 'om_u1', text: '先回复' } },
              { op: 'todo.create', params: { title: 'TIMEOUT_TASK' } },
            ],
          },
        ],
      });
      const unkRes = await executor.execute({
        thread_key: unknownBatchCard.thread_key,
        choice: 'go',
        payload_sha: unknownBatchCard.payload_sha,
      });
      assert.equal(unkRes.outcome, 'unknown');
      slowDeleteCount = 0;
      const [u1, u2] = await Promise.all([
        executor.undo(unkRes.ledger_id),
        executor.undo(unkRes.ledger_id),
      ]);
      assert.equal(slowDeleteCount, 1, 'Concurrent undo() MUST execute reversal ONLY ONCE!');
      assert.ok(u1.ok || u2.ok);
      assert.equal(db.getLedger(unkRes.ledger_id)?.outcome, 'unknown');
      assert.equal(db.getLedger(unkRes.ledger_id)?.receipt.known_effects_undone, true);

      // P1-18 & P1-19: Meeting A ok=true must NOT clear Meeting B's active warning; /api/health returns delivery config!
      await invokeServerInProcess(httpSrv.server, 'POST', '/api/ear/status', {
        meeting_id: 'mtg_B',
        ok: false,
        alert: 'Meeting B 音频中断',
      });
      await invokeServerInProcess(httpSrv.server, 'POST', '/api/ear/status', {
        meeting_id: 'mtg_A',
        ok: true,
      });
      const healthRes = await invokeServerInProcess(httpSrv.server, 'GET', '/api/health');
      const healthJson = healthRes.json() as {
        ear_alert: boolean;
        ear_status_by_meeting: Record<string, { ok: boolean }>;
        delivery: { mac_idle_s: number; mac_heartbeat_stale_s: number };
      };
      assert.equal(healthJson.ear_alert, true, 'Healthy Meeting A must NOT clear active warning on Meeting B!');
      assert.equal(healthJson.ear_status_by_meeting.mtg_B?.ok, false);
      assert.equal(healthJson.ear_status_by_meeting.mtg_A?.ok, true);
      assert.equal(healthJson.delivery.mac_idle_s, triggers.delivery.mac_idle_s);
    } finally {
      await httpSrv.close();
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 3 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R3-04 (atomic upsertIfFingerprintOwned), R3-07 (thrown git freshness -> unavailable + pending release + requireOpen collapse + cancelStalePendingDecisions), R3-22 (legacy calibration migration backfill), R3-23 (verbatim whitespace edit breaks grant streak), R3-31 (can_notify_at freshness & legacy heartbeat downgrade), and R3-32 (serialized canonical Feishu patch queue)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r3-core1-'));
    const dbPath = join(tmpDir, 'r3-mig.db');

    // R3-22: Build a legacy DB with a calibration.vote-only row wrongly marked record_kind='decision'
    // plus a real feishu.reply decision row, close it, reopen with SpyDb, and verify ONLY calibration row is backfilled!
    {
      const seedDb = new SpyDb(dbPath);
      seedDb.createJob({
        id: 'j_r3_mig',
        scenario: 's1_reply',
        fp: null,
        thread_key: 'feishu:oc_mig:1',
        service: null,
        worktree: null,
        state: 'done',
        codex_thread: null,
      });
      seedDb.upsertCard({
        thread_key: 'feishu:oc_mig:1',
        job_id: null,
        type: 'ready',
        channel: 'decide',
        lines: ['迁移测试'],
        buttons: [{ id: 'send', label: '发送', primary: true }],
        links: {},
        codex_thread: null,
        payload_sha: 'sha_mig_1',
        state: 'open',
        feishu_msg_id: null,
        grant_offer: false,
        detail: {},
        updated_at: Date.now(),
      });
      seedDb.raw()
        .prepare(
          `INSERT INTO ledger (id, idem_key, thread_key, choice, payload_sha, ops, receipt, undo, via, outcome, decided_at, executed_at, claim_status, record_kind)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'led_legacy_cal',
          'idem_legacy_cal',
          'feishu:oc_mig:1',
          'calibration_up',
          'sha_mig_1',
          JSON.stringify([{ op: 'calibration.vote', params: { vote: 'up' } }]),
          '{}',
          '[]',
          'web',
          'ok',
          Date.now(),
          Date.now(),
          'done',
          'decision',
        );
      seedDb.raw()
        .prepare(
          `INSERT INTO ledger (id, idem_key, thread_key, choice, payload_sha, ops, receipt, undo, via, outcome, decided_at, executed_at, claim_status, record_kind)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'led_legacy_real',
          'idem_legacy_real',
          'feishu:oc_mig:2',
          'send',
          'sha_mig_2',
          JSON.stringify([{ op: 'feishu.reply', params: { message_id: 'om_1', text: 'hi' } }]),
          '{}',
          '[]',
          'web',
          'ok',
          Date.now(),
          Date.now(),
          'done',
          'decision',
        );
      seedDb.close();

      // Double-check via raw node:sqlite that the legacy DB genuinely started with record_kind='decision'
      const rawCheck = new DatabaseSync(dbPath);
      const beforeRow = rawCheck
        .prepare('SELECT record_kind FROM ledger WHERE id = ?')
        .get('led_legacy_cal') as { record_kind: string };
      assert.equal(beforeRow.record_kind, 'decision');
      rawCheck.close();
    }

    const db = new SpyDb(dbPath);
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    triggers.delivery.mac_heartbeat_stale_s = 20;

    // R3-32: Custom notifier whose first patchCard pauses so a rapid collapse queues behind it
    const firstPatchGate: { release: (() => void) | null } = { release: null };
    let patchCallIndex = 0;
    const patchHistory: Array<{ messageId: string; state: string; reason?: string }> = [];
    const r3Notifier: NotifierPort = {
      async sendInterruptCard() {
        return { messageId: 'om_int_r3' };
      },
      async patchCard(messageId, card) {
        patchCallIndex += 1;
        if (patchCallIndex === 1) {
          await new Promise<void>((resolvePatch) => {
            firstPatchGate.release = resolvePatch;
          });
        }
        patchHistory.push({
          messageId,
          state: card.state,
          reason: card.detail.collapse_reason,
        });
        return true;
      },
      async sendWatchNudge() {
        return true;
      },
      async sendDigestMessage() {
        return true;
      },
    };

    const cards = new CardStore(db, bus, { notifier: r3Notifier, triggers });
    const attention = new AttentionEngine(db, triggers);
    const gate = new Gate(db, triggers);

    let throwOnGitFreshness = true;
    let lastR3Head = '';
    let lastR3Base = 'main';
    const { runner } = makeMockRunner((cmd, args) => {
      if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
        return { code: 0, stdout: 'https://github.com/org/repo.git\n', stderr: '' };
      }
      if (cmd === 'gh' && args.includes('create')) {
        lastR3Head = args[args.indexOf('--head') + 1] ?? '';
        lastR3Base = args[args.indexOf('--base') + 1] ?? 'main';
        return { code: 0, stdout: 'https://github.com/org/repo/pull/307\n', stderr: '' };
      }
      if (cmd === 'gh' && args.includes('view')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 307,
            url: 'https://github.com/org/repo/pull/307',
            headRefName: lastR3Head,
            headRefOid: 'abc123456789',
            baseRefName: lastR3Base,
            headRepository: { name: 'repo' },
            headRepositoryOwner: { login: 'org' },
          }),
          stderr: '',
        };
      }
      if (cmd === 'lark-cli' && args.includes('+messages-reply')) {
        return { code: 0, stdout: JSON.stringify({ message_id: 'om_r3_ws' }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: makeSampleRepos(),
      runner,
      worktree: makeMockWorktree({
        headSha: 'abc123456789',
        onRebaseDryRun: async () => {
          if (throwOnGitFreshness) {
            throw new Error('git_fetch_network_error');
          }
          return { ok: true, conflicts: [] };
        },
      }),
    });

    try {
      // Verify R3-22 backfill result!
      const rawAfter = db
        .raw()
        .prepare('SELECT id, record_kind FROM ledger WHERE id IN (?, ?)')
        .all('led_legacy_cal', 'led_legacy_real') as Array<{ id: string; record_kind: string }>;
      const kindById = new Map(rawAfter.map((r) => [r.id, r.record_kind]));
      assert.equal(kindById.get('led_legacy_cal'), 'calibration');
      assert.equal(kindById.get('led_legacy_real'), 'decision');

      // R3-04: Atomic upsertIfFingerprintOwned checks inflight_job + episode_gen inside SQLite tx!
      const claim = gate.claimSingleFlight('fp_r3_04', 'job_owner_1', 's2_soc', Date.now());
      assert.equal(claim.claimed, true);
      const gen = claim.record.episode_gen;

      const wrongJobCard = await cards.upsertIfFingerprintOwned(
        {
          thread_key: 'soc:fp_r3_04',
          type: 'ready',
          channel: 'decide',
          lines: ['stale job should not write'],
          buttons: [{ id: 'ok', label: 'OK' }],
        },
        { fp: 'fp_r3_04', jobId: 'job_stale_other', episodeGen: gen },
      );
      assert.equal(wrongJobCard, null);
      assert.equal(cards.get('soc:fp_r3_04'), null);

      const wrongGenCard = await cards.upsertIfFingerprintOwned(
        {
          thread_key: 'soc:fp_r3_04',
          type: 'ready',
          channel: 'decide',
          lines: ['stale gen should not write'],
          buttons: [{ id: 'ok', label: 'OK' }],
        },
        { fp: 'fp_r3_04', jobId: 'job_owner_1', episodeGen: gen + 1 },
      );
      assert.equal(wrongGenCard, null);

      const ownedCard = await cards.upsertIfFingerprintOwned(
        {
          thread_key: 'soc:fp_r3_04',
          type: 'ready',
          channel: 'decide',
          lines: ['active owner writes cleanly'],
          buttons: [{ id: 'ok', label: 'OK' }],
        },
        { fp: 'fp_r3_04', jobId: 'job_owner_1', episodeGen: gen },
      );
      assert.ok(ownedCard !== null);

      gate.cancelFingerprint('fp_r3_04', Date.now());
      const afterCancelCard = await cards.upsertIfFingerprintOwned(
        {
          thread_key: 'soc:fp_r3_04',
          type: 'ready',
          channel: 'decide',
          lines: ['must not write after recovery cancel'],
          buttons: [{ id: 'ok', label: 'OK' }],
        },
        { fp: 'fp_r3_04', jobId: 'job_owner_1', episodeGen: gen },
      );
      assert.equal(afterCancelCard, null);

      // R3-07: Thrown Git freshness probe converts to unavailable AND releases pending claim so retry succeeds!
      const gitPrCard = await cards.upsert({
        thread_key: 'meego:r3_07_git_throw',
        type: 'ready',
        channel: 'decide',
        lines: ['PR Freshness Throw Test'],
        buttons: [
          {
            id: 'pr',
            label: '提 PR',
            primary: true,
            ops: [
              {
                op: 'git.draft_pr',
                params: {
                  branch: 'spy/r3-07',
                  head_sha: 'abc123456789',
                  worktree_path: tmpDir,
                  title: 'fix: freshness throw retry',
                },
              },
            ],
          },
        ],
        detail: { worktree_path: tmpDir, branch: 'spy/r3-07', candidate_sha: 'abc123456789' },
      });

      const unavail = await executor.execute({
        thread_key: gitPrCard.thread_key,
        choice: 'pr',
        payload_sha: gitPrCard.payload_sha,
        via: 'web',
      });
      assert.equal(unavail.ok, false);
      assert.match(unavail.error ?? '', /freshness_unavailable/);
      assert.equal(cards.get(gitPrCard.thread_key)?.state, 'open');

      // Retry after git probe recovers -> MUST succeed cleanly (pending row was released, not stuck!)
      throwOnGitFreshness = false;
      const retried = await executor.execute({
        thread_key: gitPrCard.thread_key,
        choice: 'pr',
        payload_sha: gitPrCard.payload_sha,
        via: 'web',
      });
      assert.equal(retried.ok, true);
      assert.equal(cards.get(gitPrCard.thread_key)?.state, 'done');

      // R3-07: cancelStalePendingDecisions cancels ONLY 'pending', preserving 'executing'!
      db.raw()
        .prepare(
          `INSERT INTO ledger (id, idem_key, thread_key, choice, payload_sha, ops, receipt, undo, via, outcome, decided_at, executed_at, claim_status, record_kind)
           VALUES (?, ?, ?, ?, ?, '[]', '{}', '[]', 'web', 'unknown', ?, ?, ?, 'decision')`,
        )
        .run('led_stale_pending', 'idem_sp_1', 'card:sp1', 'go', 'sha1', Date.now(), Date.now(), 'pending');
      db.raw()
        .prepare(
          `INSERT INTO ledger (id, idem_key, thread_key, choice, payload_sha, ops, receipt, undo, via, outcome, decided_at, executed_at, claim_status, record_kind)
           VALUES (?, ?, ?, ?, ?, '[]', '{}', '[]', 'web', 'unknown', ?, ?, ?, 'decision')`,
        )
        .run('led_still_exec', 'idem_se_1', 'card:se1', 'go', 'sha2', Date.now(), Date.now(), 'executing');
      const cancelledCount = db.cancelStalePendingDecisions('test_restart');
      assert.equal(cancelledCount, 1);
      assert.equal(db.getLedger('led_stale_pending')?.claim_status, 'cancelled');
      assert.equal(db.getLedger('led_still_exec')?.claim_status, 'executing');

      // R3-07: collapse with requireOpen: true MUST NOT overwrite an already-collapsed card's reason!
      const alreadyCollapsed = await cards.upsert({
        thread_key: 'card:r3_07_require_open',
        type: 'ready',
        channel: 'decide',
        lines: ['折叠保护测试'],
        buttons: [{ id: 'dismiss', label: '忽略', action: 'dismiss' }],
      });
      await cards.collapse(alreadyCollapsed.thread_key, '已自动执行');
      await cards.collapse(alreadyCollapsed.thread_key, '后来误覆盖的原因', { requireOpen: true });
      assert.equal(cards.get(alreadyCollapsed.thread_key)?.detail.collapse_reason, '已自动执行');

      // R3-23: Whitespace-only edit (`'  ' + draft`) MUST break Grant unedited approval streak!
      const wsReplyCard = await cards.upsert({
        thread_key: 'feishu:oc_r3_ws:1',
        type: 'ready',
        channel: 'decide',
        lines: ['空格编辑测试'],
        buttons: [
          {
            id: 'send',
            label: '发送',
            primary: true,
            ops: [
              {
                op: 'feishu.reply',
                grant_kind: 'feishu.simple_reply',
                target: 'oc_r3_ws',
                params: { message_id: 'om_ws_in', text: '收到' },
              },
            ],
          },
        ],
        detail: { chat_id: 'oc_r3_ws', message_id: 'om_ws_in', draft: '收到', original_draft: '收到' },
      });
      const wsExec = await executor.execute({
        thread_key: wsReplyCard.thread_key,
        choice: 'send',
        payload_sha: wsReplyCard.payload_sha,
        edits: { draft: '  收到' },
        via: 'web',
      });
      assert.equal(wsExec.ok, true);
      assert.equal(db.getUneditedApprovalStreak('feishu.simple_reply', 'oc_r3_ws'), 0);

      // R3-31: Affirmative can_notify=true -> 'mac'; subsequent legacy heartbeat omitting can_notify -> 'remote'!
      const t0 = Date.UTC(2026, 3, 15, 6, 0, 0);
      const macOk = db.setUserState(
        { idle: 2, front_app: 'Safari', locked: false, in_meeting: false, can_notify: true },
        t0,
      );
      assert.equal(attention.selectDeliveryTarget(macOk, t0 + 2_000), 'mac');
      const legacyHb = db.setUserState(
        { idle: 3, front_app: 'Safari', locked: false, in_meeting: false },
        t0 + 5_000,
      );
      assert.equal(legacyHb.can_notify, false);
      assert.equal(attention.selectDeliveryTarget(legacyHb, t0 + 6_000), 'remote');

      // R3-32: Serialized per-feishu_msg_id patch queue re-reads latest canonical card so fast collapse NEVER gets overwritten by slow earlier patch!
      patchCallIndex = 0;
      patchHistory.length = 0;
      const racePatchP = cards.upsert({
        thread_key: 'feishu:oc_r3_patch:1',
        type: 'ready',
        channel: 'interrupt',
        lines: ['并发补丁测试'],
        buttons: [{ id: 'send', label: '发', primary: true }],
        feishu_msg_id: 'om_r3_patch_msg',
      });
      // Give patch #1 a tick to enter r3Notifier.patchCard and pause on releaseFirstPatch
      await new Promise((r) => setTimeout(r, 10));
      const collapseP = cards.collapse('feishu:oc_r3_patch:1', '已在飞书回复');
      firstPatchGate.release?.();
      await Promise.all([racePatchP, collapseP]);
      await cards.flushPatches();
      assert.ok(patchHistory.length >= 2);
      const lastPatch = patchHistory[patchHistory.length - 1]!;
      assert.equal(lastPatch.messageId, 'om_r3_patch_msg');
      assert.equal(lastPatch.state, 'collapsed');
      assert.equal(lastPatch.reason, '已在飞书回复');
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces R3-08 (Meego non-zero uncertain -> unknown), R3-09 (task.dispatch non-zero uncertain & exit-0 malformed -> unknown), R3-10 & R3-25 (strict remote verification, explicit --head/--base, strict PR URL/ref parsing), R3-16 (unresolved wait chat_id="" + resolveWaitChatId), R3-21 (409 on executing undo + upsertUndoDescriptor merge), and R3-29 (DST wall-time offset, lark-cli 1.0.50 due formats, structured todo ID)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r3-core2-'));
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const attention = new AttentionEngine(db, triggers);

    // R3-10: Default pr_create template includes --head {{branch}} --base {{base_branch}}
    const defaults = defaultReposConfig().defaults;
    assert.ok(defaults.pr_create.includes('--head {{branch}}'));
    assert.ok(defaults.pr_create.includes('--base {{base_branch}}'));

    // R3-25: Strict parsePrCreateReceipt rejects /issues/42, arbitrary URLs, and mismatched refs!
    assert.equal(parsePrCreateReceipt('https://github.com/org/repo/issues/42'), null);
    assert.equal(
      parsePrCreateReceipt(JSON.stringify({ url: 'https://github.com/org/repo/issues/42', number: 42 })),
      null,
    );
    assert.equal(parsePrCreateReceipt('https://example.com/status/500'), null);
    assert.equal(
      parsePrCreateReceipt(
        JSON.stringify({
          pr_id: '42',
          url: 'https://github.com/org/repo/pull/42',
          headRefName: 'wrong-branch',
          baseRefName: 'main',
        }),
        { expectedHeadRef: 'spy/fix-1', expectedBaseRef: 'main' },
      ),
      null,
    );
    assert.deepEqual(
      parsePrCreateReceipt('https://gitlab.example.com/team/app/-/merge_requests/99'),
      { pr_id: '99', pr_url: 'https://gitlab.example.com/team/app/-/merge_requests/99' },
    );

    // R3-29: DST-aware local wall-time offset + lark-cli 1.0.50 due formats!
    // Spring-forward day in America/New_York: 2026-03-08 12:00 UTC is 08:00 EDT (-04:00), and earlier 06:00 UTC is 01:00 EST (-05:00)
    // At 2026-03-08 06:00 UTC (01:00 EST, BEFORE 02:00 spring-forward), "今天下班" (18:00 local) MUST get -04:00 (NOT -05:00)!
    assert.equal(
      normalizeTodoDue('今天下班', Date.UTC(2026, 2, 8, 6, 0, 0), 'America/New_York'),
      '2026-03-08T18:00:00-04:00',
    );
    // Fall-back day in America/New_York: 2026-11-01 04:00 UTC (00:00 EDT, BEFORE 02:00 fall-back), "今天下班" (18:00 local) MUST get -05:00!
    assert.equal(
      normalizeTodoDue('今天下班', Date.UTC(2026, 10, 1, 4, 0, 0), 'America/New_York'),
      '2026-11-01T18:00:00-05:00',
    );
    assert.equal(normalizeTodoDue('date:2026-12-01'), '2026-12-01');
    assert.equal(
      normalizeTodoDue('relative:+2d', Date.UTC(2026, 3, 15, 2, 0, 0), 'Asia/Shanghai'),
      '2026-04-17',
    );

    const thisDir = dirname(fileURLToPath(import.meta.url));
    const realMeegoScript = resolve(thisDir, '..', '..', 'scripts', 'meego_mutate.py');

    let meegoBehavior: 'uncertain_exit1' | 'prewrite_exit1' | 'transition_uncertain' = 'uncertain_exit1';
    let dispatchResult: CommandResult = { code: 1, stdout: JSON.stringify({ outcome: 'uncertain' }), stderr: '' };
    let messageGetChatId: string | null = null;
    let todoStdout = 'Task created successfully (not json)';
    const op2Gate: { release: (() => void) | null } = { release: null };
    let shouldPauseOp2 = false;

    const { runner, calls } = makeMockRunner(async (cmd, args) => {
      if (cmd === 'python3' && args[0]?.endsWith('meego_mutate.py')) {
        if (args[1] === 'comment' && meegoBehavior === 'uncertain_exit1') {
          return {
            code: 1,
            stdout: JSON.stringify({ ok: false, write_attempted: true, uncertain: true, reason: 'missing_comment_id' }),
            stderr: '',
          };
        }
        if (args[1] === 'comment' && meegoBehavior === 'prewrite_exit1') {
          return {
            code: 1,
            stdout: JSON.stringify({ ok: false, write_attempted: false, uncertain: false, reason: 'auth_failed' }),
            stderr: '',
          };
        }
        if (args[1] === 'transition' && meegoBehavior === 'transition_uncertain') {
          return {
            code: 1,
            stdout: JSON.stringify({ ok: false, write_attempted: true, uncertain: true, reason: 'http_504' }),
            stderr: '',
          };
        }
      }
      if (cmd === 'node' && args.some((a) => a.endsWith('dispatch.mjs'))) {
        return dispatchResult;
      }
      if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
        return { code: 0, stdout: 'https://github.com/org/repo.git\n', stderr: '' };
      }
      if (cmd === 'gh' && args.includes('create')) {
        return { code: 0, stdout: 'https://github.com/org/repo/pull/310\n', stderr: '' };
      }
      if (cmd === 'gh' && args.includes('view')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 310,
            url: 'https://github.com/org/repo/pull/310',
            headRefName: 'spy/explicit-ref',
            headRefOid: '112233445566',
            baseRefName: 'release/v2',
            headRepository: { name: 'repo' },
            headRepositoryOwner: { login: 'org' },
          }),
          stderr: '',
        };
      }
      if (cmd === 'lark-cli' && args.includes('+messages-send')) {
        return { code: 0, stdout: JSON.stringify({ message_id: 'om_dm_unresolved_1' }), stderr: '' };
      }
      if (cmd === 'lark-cli' && args.includes('+messages-mget')) {
        return messageGetChatId
          ? {
              code: 0,
              stdout: JSON.stringify({
                data: { items: [{ message_id: 'om_dm_unresolved_1', chat_id: messageGetChatId }] },
              }),
              stderr: '',
            }
          : { code: 1, stdout: '', stderr: 'not_found' };
      }
      if (cmd === 'lark-cli' && args.includes('+messages-reply')) {
        return { code: 0, stdout: JSON.stringify({ message_id: 'om_r3_21_sent' }), stderr: '' };
      }
      if (cmd === 'lark-cli' && args.includes('task') && args.includes('+create')) {
        if (shouldPauseOp2) {
          await new Promise<void>((r) => {
            op2Gate.release = r;
          });
          return { code: 1, stdout: '', stderr: '', timedOut: true };
        }
        return { code: 0, stdout: todoStdout, stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: makeSampleRepos(),
      meegoMutateScriptPath: realMeegoScript,
      runner,
      worktree: makeMockWorktree({ headSha: '112233445566' }),
    });
    const httpSrv = createSpyServer({ db, bus, cards, attention, executor });

    try {
      // R3-08: Meego non-zero with uncertain:true -> outcome='unknown'; pre-write uncertain:false -> outcome='failed'
      const m1 = await cards.upsert({
        thread_key: 'meego:r3_08_unc',
        type: 'ready',
        channel: 'decide',
        lines: ['Meego 不确定'],
        buttons: [
          {
            id: 'go',
            label: '评论',
            primary: true,
            ops: [{ op: 'meego.comment', params: { url: 'https://meego.feishu.cn/p/issue/detail/1', comment: 'hi' } }],
          },
        ],
      });
      meegoBehavior = 'uncertain_exit1';
      assert.equal((await executor.execute({ thread_key: m1.thread_key, choice: 'go', payload_sha: m1.payload_sha })).outcome, 'unknown');

      const m2 = await cards.upsert({
        thread_key: 'meego:r3_08_fail',
        type: 'ready',
        channel: 'decide',
        lines: ['Meego 预写失败'],
        buttons: [
          {
            id: 'go',
            label: '评论',
            primary: true,
            ops: [{ op: 'meego.comment', params: { url: 'https://meego.feishu.cn/p/issue/detail/1', comment: 'hi' } }],
          },
        ],
      });
      meegoBehavior = 'prewrite_exit1';
      assert.equal((await executor.execute({ thread_key: m2.thread_key, choice: 'go', payload_sha: m2.payload_sha })).outcome, 'failed');

      const m3 = await cards.upsert({
        thread_key: 'meego:r3_08_trans',
        type: 'ready',
        channel: 'decide',
        lines: ['Meego 状态不确定'],
        buttons: [
          {
            id: 'go',
            label: '流转',
            primary: true,
            ops: [{ op: 'meego.transition', params: { url: 'https://meego.feishu.cn/p/issue/detail/1', state: 'fixing', transition_enabled: true } }],
          },
        ],
      });
      meegoBehavior = 'transition_uncertain';
      assert.equal((await executor.execute({ thread_key: m3.thread_key, choice: 'go', payload_sha: m3.payload_sha })).outcome, 'unknown');

      // R3-09: task.dispatch non-zero uncertain -> unknown; non-zero failed -> failed; exit 0 malformed -> unknown
      const planFile = join(tmpDir, 'plan-r3.json');
      writeFileSync(planFile, JSON.stringify({ tasks: [] }), 'utf8');
      const planSha = createHash('sha256').update(readFileSync(planFile)).digest('hex');

      const runDispatch = async (key: string, res: CommandResult) => {
        dispatchResult = res;
        const c = await cards.upsert({
          thread_key: key,
          type: 'ready',
          channel: 'decide',
          lines: [key],
          buttons: [{ id: 'go', label: '委派', primary: true, ops: [{ op: 'task.dispatch', params: { plan_file: planFile, plan_sha: planSha } }] }],
        });
        return executor.execute({ thread_key: c.thread_key, choice: 'go', payload_sha: c.payload_sha });
      };
      assert.equal(
        (await runDispatch('spec:r3_09_nz_unc', { code: 1, stdout: JSON.stringify({ outcome: 'uncertain' }), stderr: '' })).outcome,
        'unknown',
      );
      assert.equal(
        (await runDispatch('spec:r3_09_nz_fail', { code: 1, stdout: JSON.stringify({ outcome: 'failed', error: 'bad_arg' }), stderr: '' })).outcome,
        'failed',
      );
      assert.equal(
        (await runDispatch('spec:r3_09_z_bad', { code: 0, stdout: 'not json at all', stderr: '' })).outcome,
        'unknown',
      );

      // R3-10: Worktree WITHOUT remoteHeadSha MUST reject git.draft_pr (never claim verified_remote!)
      const noVerifyExecutor = new ActionExecutor({
        db,
        cards,
        bus,
        triggers,
        repos: makeSampleRepos(),
        runner,
        worktree: makeMockWorktree({ headSha: '112233445566', omitRemoteHeadSha: true }),
      });
      const noVerifyCard = await cards.upsert({
        thread_key: 'meego:r3_10_noverify',
        type: 'ready',
        channel: 'decide',
        lines: ['缺少远端校验'],
        buttons: [
          {
            id: 'pr',
            label: '提 PR',
            primary: true,
            ops: [{ op: 'git.draft_pr', params: { branch: 'spy/no-verify', head_sha: '112233445566', worktree_path: tmpDir } }],
          },
        ],
      });
      const noVerifyRes = await noVerifyExecutor.execute({
        thread_key: noVerifyCard.thread_key,
        choice: 'pr',
        payload_sha: noVerifyCard.payload_sha,
      });
      assert.equal(noVerifyRes.ok, false);
      assert.match(noVerifyRes.error ?? '', /remoteHeadSha|pushRefspec/i);

      // R3-10: Even when pr_create omits --head/--base (like makeSampleRepos), gh pr create gets explicit --head & --base!
      const explicitPrCard = await cards.upsert({
        thread_key: 'meego:r3_10_explicit_refs',
        type: 'ready',
        channel: 'decide',
        lines: ['显式 Head/Base PR'],
        buttons: [
          {
            id: 'pr',
            label: '提 PR',
            primary: true,
            ops: [{ op: 'git.draft_pr', params: { branch: 'spy/explicit-ref', base_branch: 'release/v2', head_sha: '112233445566', worktree_path: tmpDir, title: 'fix: explicit refs' } }],
          },
        ],
      });
      const explicitPrRes = await executor.execute({
        thread_key: explicitPrCard.thread_key,
        choice: 'pr',
        payload_sha: explicitPrCard.payload_sha,
      });
      assert.equal(explicitPrRes.ok, true);
      const ghPrCall = calls.filter((c) => c.cmd === 'gh' && c.args.includes('create')).pop()!;
      assert.equal(ghPrCall.args[ghPrCall.args.indexOf('--head') + 1], 'spy/explicit-ref');
      assert.equal(ghPrCall.args[ghPrCall.args.indexOf('--base') + 1], 'release/v2');

      // R3-16: Unresolved feishu.send DM stores waits.chat_id === '' (NEVER ou_...) and resolveWaitChatId heals it!
      messageGetChatId = null;
      const unresolvedWaitCard = await cards.upsert({
        thread_key: 'meego:r3_16_wait',
        job_id: 'job_r3_16',
        type: 'ask',
        channel: 'decide',
        lines: ['DM 未解析 chat_id 测试'],
        buttons: [
          {
            id: 'ask',
            label: '发送',
            primary: true,
            ops: [
              { op: 'feishu.send', params: { receive_id: 'ou_bob_88', text: '请问复现环境？' } },
              { op: 'wait.start', params: { job_id: 'job_r3_16' } },
            ],
          },
        ],
      });
      const waitRes = await executor.execute({
        thread_key: unresolvedWaitCard.thread_key,
        choice: 'ask',
        payload_sha: unresolvedWaitCard.payload_sha,
      });
      assert.equal(waitRes.ok, true);
      const unresolvedWait = db.getWait('job_r3_16')!;
      assert.equal(unresolvedWait.chat_id, '');
      assert.equal(unresolvedWait.target_user, 'ou_bob_88');
      assert.equal(db.listUnresolvedWaits().some((w) => w.job_id === 'job_r3_16'), true);

      // Heal once `lark-cli im messages get` returns canonical oc_... chat for the sent message
      messageGetChatId = 'oc_healed_bob_88';
      const healedChatId = await executor.resolveWaitChatId(unresolvedWait);
      assert.equal(healedChatId, 'oc_healed_bob_88');
      assert.equal(db.getWait('job_r3_16')?.chat_id, 'oc_healed_bob_88');
      assert.equal(db.listUnresolvedWaits().some((w) => w.job_id === 'job_r3_16'), false);

      // R3-29: todo.create with non-JSON plain stdout -> outcome='unknown' (no fake 'stdout' ID); nested data.task.guid -> 'ok'!
      const badTodoCard = await cards.upsert({
        thread_key: 'feishu:r3_29_plain_todo',
        type: 'ready',
        channel: 'decide',
        lines: ['非 JSON Todo'],
        buttons: [{ id: 'go', label: '建待办', primary: true, ops: [{ op: 'todo.create', params: { title: 'plain stdout test' } }] }],
      });
      todoStdout = 'Task created!';
      const badTodoRes = await executor.execute({
        thread_key: badTodoCard.thread_key,
        choice: 'go',
        payload_sha: badTodoCard.payload_sha,
      });
      assert.equal(badTodoRes.outcome, 'unknown');

      const nestedTodoCard = await cards.upsert({
        thread_key: 'feishu:r3_29_nested_todo',
        type: 'ready',
        channel: 'decide',
        lines: ['嵌套 JSON Todo'],
        buttons: [{ id: 'go', label: '建待办', primary: true, ops: [{ op: 'todo.create', params: { title: 'nested guid test' } }] }],
      });
      todoStdout = JSON.stringify({ code: 0, data: { task: { guid: 'tg_nested_29' } } });
      const nestedTodoRes = await executor.execute({
        thread_key: nestedTodoCard.thread_key,
        choice: 'go',
        payload_sha: nestedTodoCard.payload_sha,
      });
      assert.equal(nestedTodoRes.ok, true);
      const savedTodoLedger = db.getLedger(nestedTodoRes.ledger_id)!;
      assert.equal(savedTodoLedger.undo?.[0]?.params.task_guid, 'tg_nested_29');

      // R3-21: undo() during claim_status='executing' returns execution_in_progress (HTTP 409) & upsertUndoDescriptor merges by id!
      shouldPauseOp2 = true;
      const inflightCard = await cards.upsert({
        thread_key: 'feishu:r3_21_inflight',
        type: 'ready',
        channel: 'decide',
        lines: ['执行中禁止 Undo'],
        buttons: [
          {
            id: 'go',
            label: '执行',
            primary: true,
            ops: [
              { op: 'feishu.reply', params: { message_id: 'om_r3_21_in', text: '已收到' } },
              { op: 'todo.create', params: { title: 'slow second op' } },
            ],
          },
        ],
      });
      const inflightP = executor.execute({
        thread_key: inflightCard.thread_key,
        choice: 'go',
        payload_sha: inflightCard.payload_sha,
      });
      await new Promise((r) => setTimeout(r, 15));
      const inflightLedger = db.listLedger(5).find((l) => l.thread_key === 'feishu:r3_21_inflight')!;
      assert.equal(inflightLedger.claim_status, 'executing');

      // Direct undo AND HTTP POST /api/undo/:id MUST reject with execution_in_progress / 409!
      const undoDuringExec = await executor.undo(inflightLedger.id);
      assert.equal(undoDuringExec.ok, false);
      assert.equal(undoDuringExec.error, 'execution_in_progress');
      const httpUndo409 = await invokeServerInProcess(
        httpSrv.server,
        'POST',
        `/api/undo/${encodeURIComponent(inflightLedger.id)}`,
      );
      assert.equal(httpUndo409.status, 409);

      // Test db.upsertUndoDescriptor merges distinct IDs without clobbering
      const mergedUndos = db.upsertUndoDescriptor(inflightLedger.id, {
        id: 'extra_test_undo',
        op: 'grant.offer',
        params: { kind: 'feishu.simple_reply', target: 'oc_dummy' },
        receipt: {},
      });
      assert.ok((mergedUndos?.length ?? 0) >= 2);

      // Release paused op2 (times out -> outcome='unknown'), then verify undo preserves outcome='unknown'!
      shouldPauseOp2 = false;
      op2Gate.release?.();
      const finishedInflight = await inflightP;
      assert.equal(finishedInflight.outcome, 'unknown');
    } finally {
      await httpSrv.close();
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 4 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-01 (ChoiceContinuationContext), R4-03 (recovery blocks execute & grant auto-execute + upsertIfRecoveryCurrent), R4-06 (released idem_key retry after restart cancellation), R4-21 (attachFeishuMessage canonical patch on in-flight collapse), R4-24 (conditioned patchDetailMetadata), and R4-27 (finite fresh can_notify_at required)', async () => {
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    triggers.delivery.mac_heartbeat_stale_s = 20;
    const { notifier, patched } = makeMockNotifier();
    const cards = new CardStore(db, bus, { notifier, triggers });
    const attention = new AttentionEngine(db, triggers);
    const gate = new Gate(db, triggers);

    const capturedChoiceCtx: Array<{ jobId: string; choice: string; opParams?: Record<string, unknown>; payloadSha?: string }> = [];
    const { runner, calls } = makeMockRunner((cmd, args) => {
      if (cmd === 'lark-cli' && args.includes('+messages-reply')) {
        return { code: 0, stdout: JSON.stringify({ message_id: 'om_r4_rep' }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: makeSampleRepos(),
      runner,
      continuation: {
        async onChoice(jobId, choice, _edits, ctx) {
          capturedChoiceCtx.push({ jobId, choice, opParams: ctx?.opParams, payloadSha: ctx?.payloadSha });
          return { ok: true, outcome: 'ok' };
        },
      },
    });

    try {
      // R4-01: job.choose forwards claimed op's immutable opParams + card + payloadSha into onChoice!
      const pinnedTickets = [{ id: 'tA', title: 'Ticket A', service_id: 'risk-gateway' }];
      const specCard = await cards.upsert({
        thread_key: 'spec:r4_01_ctx',
        job_id: 'job_r4_01',
        type: 'choose',
        channel: 'decide',
        lines: ['Spec 审批'],
        buttons: [
          {
            id: 'approve_spec',
            label: '批准',
            primary: true,
            ops: [{ op: 'job.choose', params: { job_id: 'job_r4_01', choice: 'approve_spec', pinned_tickets: pinnedTickets, spec_markdown: '# Pinned' } }],
          },
        ],
        detail: { scenario: 's5_spec', spec_markdown: '# Pinned' },
      });
      const ctxRes = await executor.execute({
        thread_key: specCard.thread_key,
        choice: 'approve_spec',
        payload_sha: specCard.payload_sha,
        via: 'web',
      });
      assert.equal(ctxRes.ok, true);
      assert.equal(capturedChoiceCtx.length, 1);
      assert.deepEqual(capturedChoiceCtx[0]?.opParams?.pinned_tickets, pinnedTickets);
      assert.equal(capturedChoiceCtx[0]?.payloadSha, specCard.payload_sha);

      // R4-03 Codex exact probe: publish owner-checked mitigation card -> mark fp recovered in SQLite -> execute() AND tryAutoExecuteWithGrant() MUST NOT run!
      const tNow = Date.now();
      const claim = gate.claimSingleFlight('fp_r4_03_probe', 'job_soc_probe', 's2_soc', tNow);
      assert.equal(claim.claimed, true);
      const mitCard = cards.upsertIfFingerprintOwned(
        {
          thread_key: 'soc:fp_r4_03_probe',
          job_id: 'job_soc_probe',
          type: 'choose',
          channel: 'interrupt',
          lines: ['【SOC·P0】限流恢复测试'],
          buttons: [
            {
              id: 'mit',
              label: '执行限流',
              primary: true,
              ops: [{ op: 'mitigation.cmd', params: { cmd: 'echo should-never-run' } }],
            },
          ],
          detail: {
            scenario: 's2_soc',
            alert_fp: 'fp_r4_03_probe',
            episode_gen: claim.record.episode_gen,
            freshness: { alert_fp: 'fp_r4_03_probe', episode_gen: claim.record.episode_gen },
          },
        },
        { fp: 'fp_r4_03_probe', jobId: 'job_soc_probe', episodeGen: claim.record.episode_gen },
      )!;
      assert.ok(mitCard !== null);

      // Mark fingerprint recovered in SQLite (simulating recovery before fix lane drains!)
      gate.cancelFingerprint('fp_r4_03_probe', tNow + 100);
      const fpAfterRecover = db.getFingerprint('fp_r4_03_probe')!;
      assert.ok(fpAfterRecover.recovered_at !== null);

      const callsBeforeProbe = calls.length;
      const execAfterRecover = await executor.execute({
        thread_key: mitCard.thread_key,
        choice: 'mit',
        payload_sha: mitCard.payload_sha,
        via: 'web',
      });
      assert.equal(execAfterRecover.ok, false);
      assert.equal(execAfterRecover.collapsed, true);
      assert.equal(calls.length, callsBeforeProbe, 'Recording mitigation MUST NOT run after fingerprint recovery!');
      assert.equal(cards.get(mitCard.thread_key)?.state, 'collapsed');

      // Also test Grant auto-execution against a recovered fingerprint!
      for (let i = 0; i < 5; i += 1) {
        db.recordGrantApprovalEvent(`gr4_${i}`, 'feishu.simple_reply', 'oc_soc_grant', true);
      }
      executor.grant('feishu.simple_reply', 'oc_soc_grant', { dailyCap: 5 });
      const grantSocCard = await cards.upsert({
        thread_key: 'soc:fp_r4_03_grant',
        type: 'ready',
        channel: 'decide',
        lines: ['告警回复'],
        buttons: [
          {
            id: 'send',
            label: '发',
            primary: true,
            ops: [{ op: 'feishu.reply', grant_kind: 'feishu.simple_reply', target: 'oc_soc_grant', params: { message_id: 'om_soc_1', text: '已确认' } }],
          },
        ],
        detail: { alert_fp: 'fp_r4_03_probe', episode_gen: claim.record.episode_gen },
      });
      const grantAutoRes = await executor.tryAutoExecuteWithGrant(grantSocCard);
      assert.equal(grantAutoRes, null, 'tryAutoExecuteWithGrant MUST NOT execute when alert_fp is recovered!');
      assert.equal(calls.length, callsBeforeProbe);
      assert.equal(cards.get(grantSocCard.thread_key)?.state, 'collapsed');

      // Delayed recovery publication via upsertIfRecoveryCurrent MUST fail once a newer episode starts!
      const recGen = fpAfterRecover.episode_gen;
      const recAt = fpAfterRecover.recovered_at!;
      const ep2 = gate.ingestAlert({
        fp: 'fp_r4_03_probe',
        jobId: 'job_soc_ep2',
        scenario: 's2_soc',
        immediate: true,
        now: tNow + 5_000,
      });
      assert.equal(ep2.action, 'claim');
      const staleRecCard = cards.upsertIfRecoveryCurrent(
        {
          thread_key: 'soc:fp_r4_03_probe',
          type: 'report',
          channel: 'digest',
          lines: ['延迟恢复卡不应覆盖新周期'],
          buttons: [{ id: 'ok', label: 'OK' }],
        },
        { fp: 'fp_r4_03_probe', episodeGen: recGen, recoveredAt: recAt },
      );
      assert.equal(staleRecCard, null);

      // R4-06: Startup cancellation of stale pending decision releases idem_key so retrying EXACT same button/revision/edits succeeds!
      const retryCard = await cards.upsert({
        thread_key: 'feishu:oc_r4_06:1',
        type: 'ready',
        channel: 'decide',
        lines: ['重启后重试按钮'],
        buttons: [
          {
            id: 'send',
            label: '发送',
            primary: true,
            ops: [{ op: 'feishu.reply', params: { message_id: 'om_r4_06', text: '收到' } }],
          },
        ],
        detail: { chat_id: 'oc_r4_06', message_id: 'om_r4_06', draft: '收到' },
      });
      const exactEdits = { draft: '收到，马上去看' };
      const exactIdem = computeIdemKey(retryCard.thread_key, 'send', retryCard.payload_sha, exactEdits);
      db.insertLedgerIdempotent({
        id: 'led_r4_06_stale',
        thread_key: retryCard.thread_key,
        choice: 'send',
        ops: retryCard.buttons[0]!.ops!,
        payload_sha: retryCard.payload_sha,
        idem_key: exactIdem,
        via: 'web',
        decided_at: tNow,
        executed_at: null,
        outcome: 'unknown',
        receipt: { claiming: true },
        undo: null,
        claim_status: 'pending',
        record_kind: 'decision',
      });
      assert.equal(db.cancelStalePendingDecisions('restart_r4_06'), 1);
      const cancelledHist = db.getLedger('led_r4_06_stale')!;
      assert.equal(cancelledHist.claim_status, 'cancelled');
      assert.equal(cancelledHist.receipt.original_idem_key, exactIdem);
      // Now retry EXACT same button, payload_sha, and edits!
      const retriedAfterRestart = await executor.execute({
        thread_key: retryCard.thread_key,
        choice: 'send',
        payload_sha: retryCard.payload_sha,
        edits: exactEdits,
        via: 'web',
      });
      assert.equal(retriedAfterRestart.ok, true);
      assert.equal(retriedAfterRestart.deduped, undefined);

      // R4-21: Local collapse while initial sendInterruptCard is in flight -> attachFeishuMessage enqueues canonical patch!
      const c21 = await cards.upsert({
        thread_key: 'soc:r4_21_delayed_send',
        type: 'choose',
        channel: 'interrupt',
        lines: ['延迟发送测试'],
        buttons: [{ id: 'ok', label: '确认', primary: true }],
      });
      const sentSha = c21.payload_sha;
      await cards.collapse(c21.thread_key, '本地先折叠');
      const patchedBefore = patched.length;
      cards.attachFeishuMessage(c21.thread_key, 'om_r4_21_delayed', sentSha);
      await cards.flushPatches();
      assert.ok(patched.length > patchedBefore);
      assert.equal(patched[patched.length - 1]?.messageId, 'om_r4_21_delayed');
      assert.equal(patched[patched.length - 1]?.card.state, 'collapsed');

      // R4-24: patchDetailMetadata conditioned on (expectedJobId, expectedPayloadSha) MUST NOT overwrite a newer card in same chat!
      const newerCard = await cards.upsert({
        thread_key: 'feishu:oc_r4_24',
        job_id: 'job_newer',
        type: 'ready',
        channel: 'decide',
        lines: ['新消息草稿'],
        buttons: [{ id: 'send', label: '发', primary: true }],
      });
      const stalePatchRes = cards.patchDetailMetadata(
        'feishu:oc_r4_24',
        { would_interrupt: true, calibration_pending: true },
        { expectedJobId: 'job_older', expectedPayloadSha: newerCard.payload_sha },
      );
      assert.equal(stalePatchRes, null);
      assert.equal(cards.get('feishu:oc_r4_24')?.detail.calibration_pending, undefined);

      // R4-27: Fresh general heartbeat + can_notify:true + missing/stale can_notify_at MUST select 'remote'!
      const nowT = Date.UTC(2026, 3, 15, 6, 0, 0);
      assert.equal(
        attention.selectDeliveryTarget(
          { idle: 1, front_app: 'Safari', mic_busy: false, locked: false, focus: '', in_meeting: false, can_notify: true, updated_at: nowT },
          nowT + 1_000,
        ),
        'remote',
      );
      // Simulate pre-upgrade DB: stale `can_notify='1'` row (at=nowT-60_000) + fresh `_updated_at` (at=nowT) and NO `can_notify_at` row!
      db.raw().exec('DELETE FROM user_state');
      db.raw().prepare('INSERT INTO user_state (k, v, at) VALUES (?, ?, ?)').run('can_notify', '1', nowT - 60_000);
      db.raw().prepare('INSERT INTO user_state (k, v, at) VALUES (?, ?, ?)').run('idle', '1', nowT);
      db.raw().prepare('INSERT INTO user_state (k, v, at) VALUES (?, ?, ?)').run('_updated_at', String(nowT), nowT);
      assert.equal(attention.selectDeliveryTarget(undefined, nowT + 1_000), 'remote');
    } finally {
      db.close();
    }
  });

  it('enforces R4-07 (Meego status:uncertain vs error), R4-08 (worktree prevalidation, conflicting --head/--base sanitization, thrown remoteHeadSha -> unknown, URL-only gh pr view readback mismatch -> unknown), R4-09 (contradictory JSON vs URL PR number -> unknown), R4-12 (+messages-mget & legacy ou_ waits), R4-20 (impossible date 2026-02-31 rejected before first op), and R4-25 (verbatim untrimmed todo/meego text)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r4-core2-'));
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });

    // R4-20: Calendar validation rejects impossible February dates & out-of-range offsets while keeping DST valid!
    assert.equal(normalizeTodoDue('2026-02-31'), undefined);
    assert.equal(normalizeTodoDue('2025-02-29'), undefined);
    assert.equal(normalizeTodoDue('date:2026-02-31'), undefined);
    assert.equal(normalizeTodoDue('2026-03-08T18:00:00+15:00'), undefined);
    assert.equal(normalizeTodoDue('2026-03-08T18:00:00-04:00'), '2026-03-08T18:00:00-04:00');

    // R4-09: Contradictory JSON vs URL PR number rejected; opaque node_id + matching number accepted!
    assert.equal(parsePrCreateReceipt('{"number":19,"url":"https://github.com/org/repo/pull/42"}'), null);
    assert.equal(parsePrCreateReceipt('{"pr_id":"19","url":"https://github.com/org/repo/pull/42"}'), null);
    assert.deepEqual(
      parsePrCreateReceipt('{"node_id":"PR_kwDO123","number":42,"url":"https://github.com/org/repo/pull/42"}'),
      { pr_id: '42', pr_url: 'https://github.com/org/repo/pull/42' },
    );

    let prCreateStdout = 'https://github.com/org/repo/pull/42\n';
    let prViewResult: CommandResult = {
      code: 0,
      stdout: JSON.stringify({
        number: 42,
        url: 'https://github.com/org/repo/pull/42',
        headRefName: 'wrong-branch',
        headRefOid: 'aabbccdd1122',
        baseRefName: 'main',
      }),
      stderr: '',
    };
    let meegoOut: CommandResult = {
      code: 1,
      stdout: JSON.stringify({ ok: false, status: 'uncertain', uncertain: true, write_attempted: true, reason: 'http_error', http_status: 500 }),
      stderr: '',
    };
    let throwRemoteSha = false;

    const { runner, calls } = makeMockRunner((cmd, args) => {
      if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
        return { code: 0, stdout: 'https://github.com/org/repo.git\n', stderr: '' };
      }
      if (cmd === 'gh' && args.includes('create')) {
        return { code: 0, stdout: prCreateStdout, stderr: '' };
      }
      if (cmd === 'gh' && args.includes('view')) {
        return prViewResult;
      }
      if (cmd === 'python3' && args[0]?.endsWith('meego_mutate.py')) {
        return meegoOut;
      }
      if (cmd === 'lark-cli' && args.includes('+messages-mget')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              items: [
                { message_id: 'om_other', chat_id: 'oc_wrong' },
                { message_id: 'om_legacy_anchor', chat_id: 'oc_healed_legacy' },
              ],
            },
          }),
          stderr: '',
        };
      }
      if (cmd === 'lark-cli' && args.includes('+create')) {
        return { code: 0, stdout: JSON.stringify({ task_guid: 'tg_r4_25' }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    // Repos config with intentionally CONFLICTING `--head other --base old` in template (R4-08)!
    const conflictingRepos = makeSampleRepos();
    conflictingRepos.defaults.pr_create = 'gh pr create --draft --head other --base old --title {{title}} --body-file {{body_file}}';

    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const origRemoteSha = wt.remoteHeadSha!;
    wt.remoteHeadSha = async (p, b) => {
      if (throwRemoteSha) throw new Error('network_dropped_after_push');
      return origRemoteSha(p, b);
    };

    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: conflictingRepos,
      runner,
      worktree: wt,
    });

    try {
      // R4-07: Meego HTTP 500 `status: 'uncertain'` -> ledger `unknown`; HTTP 400 `status: 'error'` -> ledger `failed`!
      const c500 = await cards.upsert({
        thread_key: 'meego:r4_07_500',
        type: 'ready',
        channel: 'decide',
        lines: ['500 测试'],
        buttons: [{ id: 'go', label: '评论', primary: true, ops: [{ op: 'meego.comment', params: { url: 'https://meego.feishu.cn/p/issue/detail/1', comment: '  exact comment  ' } }] }],
      });
      assert.equal((await executor.execute({ thread_key: c500.thread_key, choice: 'go', payload_sha: c500.payload_sha })).outcome, 'unknown');
      // R4-25: Verify exact untrimmed `--comment` string was passed to meego_mutate.py!
      const meegoCall = calls.filter((c) => c.cmd === 'python3').pop()!;
      assert.equal(meegoCall.args[meegoCall.args.indexOf('--comment') + 1], '  exact comment  ');

      meegoOut = {
        code: 1,
        stdout: JSON.stringify({ ok: false, status: 'error', uncertain: false, write_attempted: true, reason: 'http_error', http_status: 400 }),
        stderr: '',
      };
      const c400 = await cards.upsert({
        thread_key: 'meego:r4_07_400',
        type: 'ready',
        channel: 'decide',
        lines: ['400 测试'],
        buttons: [{ id: 'go', label: '评论', primary: true, ops: [{ op: 'meego.comment', params: { url: 'https://meego.feishu.cn/p/issue/detail/1', comment: 'hi' } }] }],
      });
      assert.equal((await executor.execute({ thread_key: c400.thread_key, choice: 'go', payload_sha: c400.payload_sha })).outcome, 'failed');

      // R4-08: Missing worktree_path fails in prevalidation BEFORE any push/PR!
      const missingWtCard = await cards.upsert({
        thread_key: 'meego:r4_08_no_wt',
        type: 'ready',
        channel: 'decide',
        lines: ['缺少 worktree'],
        buttons: [{ id: 'pr', label: '提 PR', primary: true, ops: [{ op: 'git.draft_pr', params: { branch: 'spy/r4-08', head_sha: 'aabbccdd1122' } }] }],
      });
      const callsBeforeMissingWt = calls.length;
      const missingWtRes = await executor.execute({ thread_key: missingWtCard.thread_key, choice: 'pr', payload_sha: missingWtCard.payload_sha });
      assert.equal(missingWtRes.ok, false);
      assert.equal(calls.length, callsBeforeMissingWt);

      // R4-08: Thrown remoteHeadSha after push -> outcome='unknown' (NOT 'failed'!)
      throwRemoteSha = true;
      const throwShaCard = await cards.upsert({
        thread_key: 'meego:r4_08_throw_sha',
        type: 'ready',
        channel: 'decide',
        lines: ['远端读取异常'],
        buttons: [{ id: 'pr', label: '提 PR', primary: true, ops: [{ op: 'git.draft_pr', params: { worktree_path: tmpDir, branch: 'spy/r4-08-throw', head_sha: 'aabbccdd1122' } }] }],
      });
      assert.equal((await executor.execute({ thread_key: throwShaCard.thread_key, choice: 'pr', payload_sha: throwShaCard.payload_sha })).outcome, 'unknown');
      throwRemoteSha = false;

      // R4-08: Conflicting template `--head other --base old` stripped & replaced with approved refs; URL-only `gh pr view` mismatch -> outcome='unknown' BEFORE `pr_ready`!
      const readbackMismatchCard = await cards.upsert({
        thread_key: 'meego:r4_08_readback_mismatch',
        type: 'ready',
        channel: 'decide',
        lines: ['回读不匹配'],
        buttons: [{ id: 'pr', label: '提 PR', primary: true, ops: [{ op: 'git.push_pr', params: { worktree_path: tmpDir, branch: 'spy/reviewed', base_branch: 'main', head_sha: 'aabbccdd1122' } }] }],
      });
      const rbRes = await executor.execute({ thread_key: readbackMismatchCard.thread_key, choice: 'pr', payload_sha: readbackMismatchCard.payload_sha });
      assert.equal(rbRes.outcome, 'unknown');
      const ghCreateCall = calls.filter((c) => c.cmd === 'gh' && c.args.includes('create')).pop()!;
      assert.equal(ghCreateCall.args.includes('other'), false, 'Conflicting template --head other MUST be stripped!');
      assert.equal(ghCreateCall.args.includes('old'), false, 'Conflicting template --base old MUST be stripped!');
      assert.equal(ghCreateCall.args[ghCreateCall.args.indexOf('--head') + 1], 'spy/reviewed');
      assert.equal(ghCreateCall.args[ghCreateCall.args.indexOf('--base') + 1], 'main');
      assert.equal(calls.some((c) => c.cmd === 'gh' && c.args.includes('ready')), false, 'pr_ready MUST NOT run on readback mismatch!');

      // R4-09: Contradictory JSON number vs URL number -> outcome='unknown' BEFORE `pr_ready`!
      prCreateStdout = JSON.stringify({ number: 19, url: 'https://github.com/org/repo/pull/42' });
      const contraCard = await cards.upsert({
        thread_key: 'meego:r4_09_contra',
        type: 'ready',
        channel: 'decide',
        lines: ['矛盾 PR 编号'],
        buttons: [{ id: 'pr', label: '提 PR', primary: true, ops: [{ op: 'git.push_pr', params: { worktree_path: tmpDir, branch: 'spy/r4-09', base_branch: 'main', head_sha: 'aabbccdd1122' } }] }],
      });
      assert.equal((await executor.execute({ thread_key: contraCard.thread_key, choice: 'pr', payload_sha: contraCard.payload_sha })).outcome, 'unknown');
      assert.equal(calls.some((c) => c.cmd === 'gh' && c.args.includes('ready')), false);

      // R4-12: Legacy `ou_...` wait is included in listUnresolvedWaits() and resolved via `im +messages-mget` matching exact message_id!
      db.upsertWait({
        job_id: 'job_legacy_ou_wait',
        chat_id: 'ou_legacy_user_1',
        after_msg_id: 'om_legacy_anchor',
        deadline: Date.now() + 3600_000,
        nudged: 0,
        target_user: 'ou_legacy_user_1',
      });
      const unresolved = db.listUnresolvedWaits();
      assert.equal(unresolved.some((w) => w.job_id === 'job_legacy_ou_wait'), true);
      const healed = await executor.resolveWaitChatId(unresolved.find((w) => w.job_id === 'job_legacy_ou_wait')!);
      assert.equal(healed, 'oc_healed_legacy');
      assert.equal(db.getWait('job_legacy_ou_wait')?.chat_id, 'oc_healed_legacy');
      const mgetCall = calls.filter((c) => c.cmd === 'lark-cli' && c.args.includes('+messages-mget')).pop()!;
      assert.equal(mgetCall.args[mgetCall.args.indexOf('--message-ids') + 1], 'om_legacy_anchor');

      // R4-20: Reply + task batch with impossible date `2026-02-31` fails prevalidation BEFORE reply sends!
      const callsBeforeBadFeb = calls.length;
      const badFebCard = await cards.upsert({
        thread_key: 'feishu:r4_20_feb31',
        type: 'ready',
        channel: 'decide',
        lines: ['非法日期测试'],
        buttons: [
          {
            id: 'go',
            label: '执行',
            primary: true,
            ops: [
              { op: 'feishu.reply', params: { message_id: 'om_feb', text: '不应该发出去' } },
              { op: 'todo.create', params: { title: '非法日期任务', due: '2026-02-31' } },
            ],
          },
        ],
      });
      const badFebRes = await executor.execute({ thread_key: badFebCard.thread_key, choice: 'go', payload_sha: badFebCard.payload_sha });
      assert.equal(badFebRes.ok, false);
      assert.equal(calls.length, callsBeforeBadFeb, 'feishu.reply MUST NOT send when todo.create due is 2026-02-31!');

      // R4-25: todo.create sends exact untrimmed title matching Grant comparison!
      const untrimmedTodoCard = await cards.upsert({
        thread_key: 'feishu:r4_25_todo',
        type: 'ready',
        channel: 'decide',
        lines: ['保留空格标题'],
        buttons: [
          {
            id: 'go',
            label: '建待办',
            primary: true,
            ops: [{ op: 'todo.create', grant_kind: 'todo.create', target: 'oc_r4_25', params: { title: '  exact title  ' } }],
          },
        ],
      });
      const untrimmedRes = await executor.execute({ thread_key: untrimmedTodoCard.thread_key, choice: 'go', payload_sha: untrimmedTodoCard.payload_sha });
      assert.equal(untrimmedRes.ok, true);
      const todoCall = calls.filter((c) => c.cmd === 'lark-cli' && c.args.includes('+create')).pop()!;
      assert.equal(todoCall.args[todoCall.args.indexOf('--summary') + 1], '  exact title  ');
      assert.equal(db.getUneditedApprovalStreak('todo.create', 'oc_r4_25'), 1);
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 5 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-03 (legacy generation-less alert_fp card fails closed + claimFingerprint refuses recovered/mismatched gen), R4-06 (pre-seeded cancelled never-executed idem_key backfill & atomic reclaim), R4-21 (detail.open_url-only change triggers Feishu patch via render signature), and R4-27 (future capability/heartbeat timestamps fall back to remote)', async () => {
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const patched: Array<{ messageId: string; card: Card }> = [];
    const notifier: NotifierPort = {
      async sendInterruptCard() {
        return { messageId: 'om_r5_21' };
      },
      async patchCard(messageId, card) {
        patched.push({ messageId, card });
        return true;
      },
      async sendWatchNudge() {
        return true;
      },
      async sendDigestMessage() {
        return true;
      },
    };
    const cards = new CardStore(db, bus, { notifier, triggers });
    const gate = new Gate(db, triggers);
    const attention = new AttentionEngine(db, triggers);
    const { runner, calls } = makeMockRunner(() => ({
      code: 0,
      stdout: JSON.stringify({ message_id: 'om_r5_ok' }),
      stderr: '',
    }));
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: makeSampleRepos(),
      runner,
    });

    try {
      const tNow = Date.now();
      // R4-03a: Advance fingerprint to gen 2, then load a legacy 608088b-style card WITHOUT `episode_gen` -> MUST fail closed!
      const ep1 = gate.ingestAlert({ fp: 'fp_r5_legacy', jobId: 'job_ep1', scenario: 's2_soc', immediate: true, now: tNow });
      assert.equal(ep1.action, 'claim');
      gate.cancelFingerprint('fp_r5_legacy', tNow + 100);
      // R4-03b: claimSingleFlight MUST refuse to claim a recovered fingerprint AND MUST NOT clear recovered_at!
      const badReclaim = gate.claimSingleFlight('fp_r5_legacy', 'job_stale_reclaim', 's2_soc', tNow + 200);
      assert.equal(badReclaim.claimed, false);
      assert.ok(db.getFingerprint('fp_r5_legacy')?.recovered_at !== null);

      const ep2 = gate.ingestAlert({ fp: 'fp_r5_legacy', jobId: 'job_ep2', scenario: 's2_soc', immediate: true, now: tNow + 500 });
      assert.equal(ep2.action, 'claim');
      assert.equal(ep2.episodeGen, 2);
      // Mismatched expectedGen MUST be rejected by claimSingleFlight!
      gate.releaseSingleFlight('fp_r5_legacy', 'job_ep2', 0, tNow + 600, 2);
      const wrongGenClaim = gate.claimSingleFlight('fp_r5_legacy', 'job_wrong_gen', 's2_soc', tNow + 700, undefined, 1);
      assert.equal(wrongGenClaim.claimed, false);

      const legacyCard = await cards.upsert({
        thread_key: 'soc:fp_r5_legacy',
        job_id: 'job_ep1',
        type: 'choose',
        channel: 'interrupt',
        lines: ['【SOC·P0】旧版无代际卡'],
        buttons: [
          {
            id: 'mit',
            label: '执行限流',
            primary: true,
            ops: [{ op: 'mitigation.cmd', params: { cmd: 'echo never-run-legacy' } }],
          },
        ],
        detail: {
          scenario: 's2_soc',
          alert_fp: 'fp_r5_legacy',
          // Intentionally NO episode_gen (608088b legacy shape)!
          freshness: { alert_fp: 'fp_r5_legacy' },
        },
      });
      const callsBeforeLegacy = calls.length;
      const legacyExec = await executor.execute({
        thread_key: legacyCard.thread_key,
        choice: 'mit',
        payload_sha: legacyCard.payload_sha,
        via: 'web',
      });
      assert.equal(legacyExec.ok, false);
      assert.equal(legacyExec.collapsed, true);
      assert.equal(calls.length, callsBeforeLegacy, 'Legacy generation-less SOC card MUST NOT execute mitigation!');

      // R4-06: Pre-seeded `claim_status='cancelled', executed_at=NULL` row under original idem_key MUST be released
      // by BOTH startup cancelStalePendingDecisions AND direct atomic reclaim inside insertLedgerIdempotent!
      const c06a = await cards.upsert({
        thread_key: 'feishu:oc_r5_06a',
        type: 'ready',
        channel: 'decide',
        lines: ['升级后按钮重试 A'],
        buttons: [{ id: 'send', label: '发', primary: true, ops: [{ op: 'feishu.reply', params: { message_id: 'om_r5_06a', text: 'ok' } }] }],
      });
      const idemA = computeIdemKey(c06a.thread_key, 'send', c06a.payload_sha, null);
      db.raw()
        .prepare(
          `INSERT INTO ledger (id, thread_key, choice, ops, payload_sha, idem_key, via, decided_at, executed_at, outcome, receipt, undo, claim_status, record_kind)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'failed', '{}', NULL, 'cancelled', 'decision')`,
        )
        .run('led_r5_06a_old', c06a.thread_key, 'send', JSON.stringify(c06a.buttons[0]!.ops), c06a.payload_sha, idemA, 'web', tNow);
      db.cancelStalePendingDecisions('upgrade_backfill');
      const releasedA = db.getLedger('led_r5_06a_old')!;
      assert.notEqual(releasedA.idem_key, idemA);
      assert.equal(releasedA.receipt.original_idem_key, idemA);
      const retryA = await executor.execute({ thread_key: c06a.thread_key, choice: 'send', payload_sha: c06a.payload_sha, via: 'web' });
      assert.equal(retryA.ok, true);
      assert.equal(retryA.deduped, undefined);

      // Direct atomic reclaim without startup sweep!
      const c06b = await cards.upsert({
        thread_key: 'feishu:oc_r5_06b',
        type: 'ready',
        channel: 'decide',
        lines: ['直接原子回收测试 B'],
        buttons: [{ id: 'send', label: '发', primary: true, ops: [{ op: 'feishu.reply', params: { message_id: 'om_r5_06b', text: 'ok' } }] }],
      });
      const idemB = computeIdemKey(c06b.thread_key, 'send', c06b.payload_sha, null);
      db.raw()
        .prepare(
          `INSERT INTO ledger (id, thread_key, choice, ops, payload_sha, idem_key, via, decided_at, executed_at, outcome, receipt, undo, claim_status, record_kind)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'failed', '{}', NULL, 'cancelled', 'decision')`,
        )
        .run('led_r5_06b_old', c06b.thread_key, 'send', JSON.stringify(c06b.buttons[0]!.ops), c06b.payload_sha, idemB, 'web', tNow);
      const retryB = await executor.execute({ thread_key: c06b.thread_key, choice: 'send', payload_sha: c06b.payload_sha, via: 'web' });
      assert.equal(retryB.ok, true);
      assert.equal(retryB.deduped, undefined);
      assert.equal(db.getLedger('led_r5_06b_old')?.receipt.original_idem_key, idemB);

      // R4-21: Changing ONLY `detail.open_url` while sendInterruptCard is in flight keeps payload_sha identical
      // but changes computeFeishuRenderSignature -> attachFeishuMessage MUST enqueue canonical patch!
      const c21 = await cards.upsert({
        thread_key: 'soc:r5_21_open_url',
        type: 'choose',
        channel: 'interrupt',
        lines: ['导航链接变更测试'],
        buttons: [{ id: 'ok', label: '确认', primary: true }],
        detail: { open_url: 'https://old.example.com/card/1' },
      });
      const sigBefore = computeFeishuRenderSignature(c21);
      const shaBefore = c21.payload_sha;
      const c21Updated = await cards.upsert({
        thread_key: 'soc:r5_21_open_url',
        type: 'choose',
        channel: 'interrupt',
        lines: ['导航链接变更测试'],
        buttons: [{ id: 'ok', label: '确认', primary: true }],
        detail: { open_url: 'https://new.example.com/card/1' },
      });
      assert.equal(c21Updated.payload_sha, shaBefore, 'payload_sha unchanged when only open_url changes');
      assert.notEqual(computeFeishuRenderSignature(c21Updated), sigBefore, 'render signature MUST change when open_url changes');
      const patchedBefore = patched.length;
      cards.attachFeishuMessage(c21.thread_key, 'om_r5_21_url', sigBefore);
      await cards.flushPatches();
      assert.ok(patched.length > patchedBefore, 'attachFeishuMessage MUST enqueue patch when open_url changed in flight!');
      assert.equal(patched[patched.length - 1]?.card.detail.open_url, 'https://new.example.com/card/1');

      // R4-27: Clock rollback (future can_notify_at or future updated_at) MUST select 'remote'!
      const nowT = Date.UTC(2026, 3, 15, 6, 0, 0);
      db.raw().exec('DELETE FROM user_state');
      db.raw().prepare('INSERT INTO user_state (k, v, at) VALUES (?, ?, ?)').run('can_notify', '1', nowT + 3_600_000);
      db.raw().prepare('INSERT INTO user_state (k, v, at) VALUES (?, ?, ?)').run('can_notify_at', String(nowT + 3_600_000), nowT + 3_600_000);
      db.raw().prepare('INSERT INTO user_state (k, v, at) VALUES (?, ?, ?)').run('idle', '1', nowT);
      db.raw().prepare('INSERT INTO user_state (k, v, at) VALUES (?, ?, ?)').run('_updated_at', String(nowT), nowT);
      assert.equal(attention.selectDeliveryTarget(undefined, nowT), 'remote');

      db.raw().exec('DELETE FROM user_state');
      db.raw().prepare('INSERT INTO user_state (k, v, at) VALUES (?, ?, ?)').run('can_notify', '1', nowT);
      db.raw().prepare('INSERT INTO user_state (k, v, at) VALUES (?, ?, ?)').run('can_notify_at', String(nowT), nowT);
      db.raw().prepare('INSERT INTO user_state (k, v, at) VALUES (?, ?, ?)').run('idle', '1', nowT + 3_600_000);
      db.raw().prepare('INSERT INTO user_state (k, v, at) VALUES (?, ?, ?)').run('_updated_at', String(nowT + 3_600_000), nowT + 3_600_000);
      assert.equal(attention.selectDeliveryTarget(undefined, nowT), 'remote');
    } finally {
      db.close();
    }
  });

  it('enforces R4-07 (uncertain Meego undo persisted & reconciled via check-comment), R4-08 (/usr/local/bin/gh ref stripping, pre-supplied pr_id verification, timed-out push readback), R4-12 (strict message_id equality & anchor-conditioned wait update), and R4-20 (single due normalizer rejecting 2026-11-28T09:30.5Z & keeping 2027-05-06T09:30:00.123Z)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r5-core2-'));
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });

    // R4-20: Unified due normalizer (both arg orders) rejects `2026-11-28T09:30.5Z` and preserves `2027-05-06T09:30:00.123Z`!
    const fixedNow = new Date('2026-11-27T10:00:00+08:00').getTime();
    assert.equal(normalizeTodoDue('2026-11-28T09:30.5Z', fixedNow, 'Asia/Shanghai'), undefined);
    assert.equal(normalizeTodoDue('2026-11-28T09:30.5Z', 'Asia/Shanghai', fixedNow), undefined);
    assert.equal(normalizeTodoDue('2027-05-06T09:30:00.123Z', fixedNow, 'Asia/Shanghai'), '2027-05-06T09:30:00.123Z');
    assert.equal(normalizeTodoDue('2027-05-06T09:30:00.123Z', 'Asia/Shanghai', fixedNow), '2027-05-06T09:30:00.123Z');
    assert.equal(normalizeTodoDue('16 点', fixedNow, 'Asia/Shanghai'), '2026-11-27T16:00:00+08:00');
    assert.equal(normalizeTodoDue('3天后', 'Asia/Shanghai', fixedNow), '2026-11-30');

    let deleteCommentMode: 'uncertain' | 'ok' = 'uncertain';
    let checkCommentRes: CommandResult = {
      code: 1,
      stdout: JSON.stringify({ ok: false, status: 'uncertain', uncertain: true, reason: 'http_error', http_status: 500 }),
      stderr: '',
    };
    let prViewHeadRef = 'wrong-existing-pr-branch';
    let mgetPayload: Record<string, unknown> = { data: { items: [{ chat_id: 'oc_other_no_msg_id' }] } };

    const { runner, calls } = makeMockRunner((cmd, args) => {
      if (cmd === 'python3' && args[0]?.endsWith('meego_mutate.py')) {
        if (args[1] === 'comment') {
          return { code: 0, stdout: JSON.stringify({ ok: true, comment_id: 'cmt_r5_1' }), stderr: '' };
        }
        if (args[1] === 'check-comment') {
          return checkCommentRes;
        }
        if (args[1] === 'delete-comment') {
          if (deleteCommentMode === 'uncertain') {
            return {
              code: 1,
              stdout: JSON.stringify({ ok: false, status: 'uncertain', uncertain: true, write_attempted: true, reason: 'http_error', http_status: 500 }),
              stderr: '',
            };
          }
          return { code: 0, stdout: JSON.stringify({ ok: true, deleted: true, comment_id: 'cmt_r5_1' }), stderr: '' };
        }
      }
      if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
        return { code: 0, stdout: 'https://github.com/org/repo.git\n', stderr: '' };
      }
      if (cmd === '/usr/local/bin/gh' && args.includes('create')) {
        return { code: 0, stdout: 'https://github.com/org/repo/pull/88\n', stderr: '' };
      }
      if ((cmd === '/usr/local/bin/gh' || cmd === 'gh') && args.includes('view')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            number: args.includes('42') ? 42 : 88,
            url: args.includes('42') ? 'https://github.com/org/repo/pull/42' : 'https://github.com/org/repo/pull/88',
            headRefName: prViewHeadRef,
            headRefOid: 'aabbccdd1122',
            baseRefName: 'main',
            headRepository: { name: 'repo' },
            headRepositoryOwner: { login: 'org' },
          }),
          stderr: '',
        };
      }
      if (cmd === 'lark-cli' && args.includes('+messages-mget')) {
        return { code: 0, stdout: JSON.stringify(mgetPayload), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    const absGhRepos = makeSampleRepos();
    absGhRepos.defaults.pr_create = '/usr/local/bin/gh pr create --draft --head other --base old --title {{title}} --body-file {{body_file}}';
    absGhRepos.defaults.pr_ready = '/usr/local/bin/gh pr ready {{pr_id}}';

    let pushMode: 'ok' | 'timeout_landed' | 'timeout_unverified' = 'ok';
    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    wt.pushRefspec = async () => {
      if (pushMode === 'timeout_landed' || pushMode === 'timeout_unverified') {
        const err = new Error('git push refspec timed out') as Error & { timedOut?: boolean; pushAttempted?: boolean };
        err.timedOut = true;
        err.pushAttempted = true;
        throw err;
      }
    };
    wt.remoteHeadSha = async () => {
      if (pushMode === 'timeout_unverified') return null;
      return 'aabbccdd1122';
    };

    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: absGhRepos,
      runner,
      worktree: wt,
    });

    try {
      // R4-07: Meego undo uncertain -> persisted as `status: 'uncertain', undo_state: 'uncertain'`, ledger `outcome: 'unknown'`;
      // retry runs `check-comment` FIRST: uncertain check does NOT re-delete; `exists: false` completes `undone` WITHOUT re-deleting!
      const c07 = await cards.upsert({
        thread_key: 'meego:r5_07_undo',
        type: 'ready',
        channel: 'decide',
        lines: ['Meego 撤销不确定测试'],
        buttons: [{ id: 'go', label: '评论', primary: true, ops: [{ op: 'meego.comment', params: { url: 'https://meego.feishu.cn/p/issue/detail/7', comment: 'r5 comment' } }] }],
      });
      const exec07 = await executor.execute({ thread_key: c07.thread_key, choice: 'go', payload_sha: c07.payload_sha });
      assert.equal(exec07.ok, true);

      const undo1 = await executor.undo(exec07.ledger_id);
      assert.equal(undo1.ok, false);
      assert.equal(undo1.error, 'undo_uncertain');
      const ledAfterU1 = db.getLedger(exec07.ledger_id)!;
      assert.equal(ledAfterU1.outcome, 'unknown');
      assert.equal((ledAfterU1.undo?.[0] as { status?: string; undo_state?: string })?.status, 'uncertain');
      assert.equal((ledAfterU1.undo?.[0] as { status?: string; undo_state?: string })?.undo_state, 'uncertain');

      // Retry #1: check-comment returns 500 uncertain -> MUST NOT invoke delete-comment again!
      const deleteCallsBefore = calls.filter((c) => c.cmd === 'python3' && c.args[1] === 'delete-comment').length;
      const undo2 = await executor.undo(exec07.ledger_id);
      assert.equal(undo2.ok, false);
      assert.equal(undo2.error, 'undo_uncertain');
      assert.equal(
        calls.filter((c) => c.cmd === 'python3' && c.args[1] === 'delete-comment').length,
        deleteCallsBefore,
        'delete-comment MUST NOT re-run when check-comment is uncertain!',
      );

      // Retry #2: check-comment confirms exists:false -> reconciles to undone WITHOUT calling delete-comment!
      checkCommentRes = {
        code: 0,
        stdout: JSON.stringify({ ok: true, status: 'ok', action: 'check-comment', exists: false, comment_id: 'cmt_r5_1' }),
        stderr: '',
      };
      const undo3 = await executor.undo(exec07.ledger_id);
      assert.equal(undo3.ok, true);
      assert.equal(db.getLedger(exec07.ledger_id)?.outcome, 'undone');
      assert.equal(
        calls.filter((c) => c.cmd === 'python3' && c.args[1] === 'delete-comment').length,
        deleteCallsBefore,
        'delete-comment MUST NOT re-run once check-comment proves comment is already deleted!',
      );

      // R4-08a: `/usr/local/bin/gh pr create --head other --base old` strips conflicting refs and restores approved branch/base!
      prViewHeadRef = 'spy/r5-abs-gh';
      const c08a = await cards.upsert({
        thread_key: 'meego:r5_08_abs_gh',
        type: 'ready',
        channel: 'decide',
        lines: ['绝对路径 gh 测试'],
        buttons: [{ id: 'pr', label: '提 PR', primary: true, ops: [{ op: 'git.draft_pr', params: { worktree_path: tmpDir, branch: 'spy/r5-abs-gh', base_branch: 'main', head_sha: 'aabbccdd1122' } }] }],
      });
      const res08a = await executor.execute({ thread_key: c08a.thread_key, choice: 'pr', payload_sha: c08a.payload_sha });
      assert.equal(res08a.ok, true);
      const absCreate = calls.filter((c) => c.cmd === '/usr/local/bin/gh' && c.args.includes('create')).pop()!;
      assert.equal(absCreate.args.includes('other'), false);
      assert.equal(absCreate.args.includes('old'), false);
      assert.equal(absCreate.args[absCreate.args.indexOf('--head') + 1], 'spy/r5-abs-gh');
      assert.equal(absCreate.args[absCreate.args.indexOf('--base') + 1], 'main');

      // R4-08b: Pre-supplied `pr_id: '42'` MUST verify via `/usr/local/bin/gh pr view` BEFORE `pr_ready`!
      prViewHeadRef = 'wrong-existing-pr-branch';
      const readyCallsBefore = calls.filter((c) => c.args.includes('ready')).length;
      const c08b = await cards.upsert({
        thread_key: 'meego:r5_08_supplied_pr',
        type: 'ready',
        channel: 'decide',
        lines: ['预填 pr_id 校验'],
        buttons: [{ id: 'pr', label: '发 PR', primary: true, ops: [{ op: 'git.push_pr', params: { pr_id: '42', worktree_path: tmpDir, branch: 'spy/r5-expected', base_branch: 'main', head_sha: 'aabbccdd1122' } }] }],
      });
      const res08b = await executor.execute({ thread_key: c08b.thread_key, choice: 'pr', payload_sha: c08b.payload_sha });
      assert.equal(res08b.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.args.includes('ready')).length, readyCallsBefore, 'pr_ready MUST NOT run when supplied pr_id fails verification!');

      // R4-08c: Timed-out pushRefspec runs remoteHeadSha readback -> unverified returns `unknown`, landed succeeds!
      pushMode = 'timeout_unverified';
      const c08c = await cards.upsert({
        thread_key: 'meego:r5_08_timeout_unv',
        type: 'ready',
        channel: 'decide',
        lines: ['Push 超时未确认'],
        buttons: [{ id: 'pr', label: '提 PR', primary: true, ops: [{ op: 'git.draft_pr', params: { worktree_path: tmpDir, branch: 'spy/r5-timeout-1', base_branch: 'main', head_sha: 'aabbccdd1122' } }] }],
      });
      assert.equal((await executor.execute({ thread_key: c08c.thread_key, choice: 'pr', payload_sha: c08c.payload_sha })).outcome, 'unknown');

      pushMode = 'timeout_landed';
      prViewHeadRef = 'spy/r5-timeout-2';
      const c08d = await cards.upsert({
        thread_key: 'meego:r5_08_timeout_ok',
        type: 'ready',
        channel: 'decide',
        lines: ['Push 超时但远端已落盘'],
        buttons: [{ id: 'pr', label: '提 PR', primary: true, ops: [{ op: 'git.draft_pr', params: { worktree_path: tmpDir, branch: 'spy/r5-timeout-2', base_branch: 'main', head_sha: 'aabbccdd1122' } }] }],
      });
      assert.equal((await executor.execute({ thread_key: c08d.thread_key, choice: 'pr', payload_sha: c08d.payload_sha })).ok, true);
      pushMode = 'ok';

      // R4-12: Lookup response missing message_id (`{ chat_id: 'oc_other_no_msg_id' }`) MUST return undefined,
      // AND anchor-conditioned updateWaitChatId MUST NOT overwrite a replacement wait!
      assert.equal(await executor.lookupCanonicalChatIdForMessage('om_target_r5'), undefined);
      db.upsertWait({
        job_id: 'job_r5_12_wait',
        chat_id: '',
        after_msg_id: 'om_new_anchor',
        deadline: Date.now() + 3600_000,
        nudged: 0,
        target_user: 'ou_rep',
      });
      mgetPayload = { data: { items: [{ message_id: 'om_old_anchor', chat_id: 'oc_wrong_stale_chat' }] } };
      const staleResolved = await executor.resolveWaitChatId({
        job_id: 'job_r5_12_wait',
        chat_id: '',
        after_msg_id: 'om_old_anchor',
        deadline: Date.now() + 3600_000,
        nudged: 0,
        target_user: 'ou_rep',
      });
      assert.equal(staleResolved, null, 'Late lookup for old anchor MUST NOT overwrite replacement wait!');
      assert.equal(db.getWait('job_r5_12_wait')?.chat_id, '');

      // R4-20: Batch with `2026-11-28T09:30.5Z` fails prevalidation BEFORE earlier `feishu.reply` executes!
      const callsBeforeBadFrac = calls.length;
      const badFracCard = await cards.upsert({
        thread_key: 'feishu:r5_20_bad_frac',
        type: 'ready',
        channel: 'decide',
        lines: ['非法小数分钟测试'],
        buttons: [
          {
            id: 'go',
            label: '执行',
            primary: true,
            ops: [
              { op: 'feishu.reply', params: { message_id: 'om_r5_20', text: '绝不能发送' } },
              { op: 'todo.create', params: { title: '非法时间任务', due: '2026-11-28T09:30.5Z' } },
            ],
          },
        ],
      });
      const badFracRes = await executor.execute({ thread_key: badFracCard.thread_key, choice: 'go', payload_sha: badFracCard.payload_sha });
      assert.equal(badFracRes.ok, false);
      assert.equal(calls.length, callsBeforeBadFrac, 'feishu.reply MUST NOT execute when todo.create due is 2026-11-28T09:30.5Z!');
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 6 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-07 (incomplete check-comment listing keeps undo uncertain), R4-08 (rejects fork head repo bob/shop:fix on acme/shop#7, fails closed on missing origin slug, retains verified PR URL for pr_ready), R4-13 (db.hasQueuedWaitContinuation), R4-18 (db.upsertMeeting persists partial_capture monotonically), and R4-20 (明天16时 normalized in both arg orders & todo.create)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r6-core-'));
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });

    // R4-20: `明天16时` and `时` variants normalize cleanly in BOTH argument orders!
    const fixedNow = new Date('2026-11-27T10:00:00+08:00').getTime();
    assert.equal(normalizeTodoDue('明天16时', fixedNow, 'Asia/Shanghai'), '2026-11-28T16:00:00+08:00');
    assert.equal(normalizeTodoDue('明天16时', 'Asia/Shanghai', fixedNow), '2026-11-28T16:00:00+08:00');
    assert.equal(normalizeTodoDue('明天16时30分', fixedNow, 'Asia/Shanghai'), '2026-11-28T16:30:00+08:00');
    assert.equal(normalizeTodoDue('明天下午4时半', fixedNow, 'Asia/Shanghai'), '2026-11-28T16:30:00+08:00');

    // R4-18: `db.upsertMeeting` persists `partial_capture: true` on BOTH insert & existing-row conflict update,
    // and never clears it back to false on subsequent upserts!
    db.upsertMeeting({
      id: 'mtg_r6_18_existing',
      cal_event: null,
      started_at: fixedNow,
      ended_at: null,
      dir: join(tmpDir, 'mtg1'),
      whispers: 0,
      partial_capture: false,
    });
    assert.equal(db.getMeeting('mtg_r6_18_existing')?.partial_capture, false);
    db.upsertMeeting({
      id: 'mtg_r6_18_existing',
      cal_event: null,
      started_at: fixedNow,
      ended_at: null,
      dir: join(tmpDir, 'mtg1'),
      whispers: 0,
      partial_capture: true,
    });
    assert.equal(db.getMeeting('mtg_r6_18_existing')?.partial_capture, true);
    db.upsertMeeting({
      id: 'mtg_r6_18_existing',
      cal_event: null,
      started_at: fixedNow,
      ended_at: fixedNow + 60_000,
      dir: join(tmpDir, 'mtg1'),
      whispers: 2,
      partial_capture: false,
    });
    assert.equal(db.getMeeting('mtg_r6_18_existing')?.partial_capture, true);

    // R4-13: `db.hasQueuedWaitContinuation(waitJobId, afterMsgId)` matches exact anchor only!
    db.createJob({
      id: 'wait_r6_13_job',
      scenario: 's3_meego',
      fp: null,
      thread_key: 'meego:9613',
      service: null,
      worktree: null,
      state: 'queued',
      round: 0,
      codex_thread: null,
      heartbeat_at: fixedNow,
      result: {
        pending_work: {
          kind: 'wait_reply',
          wait: {
            job_id: 'job_parent_9613',
            chat_id: 'oc_9613',
            after_msg_id: 'om_anchor_9613',
            deadline: fixedNow - 1_000,
            nudged: 1,
          },
          replyText: '补充信息',
          replyMsgId: 'om_rep_9613',
        },
        next_retry_at: fixedNow + 30_000,
      },
      created_at: fixedNow,
    });
    assert.equal(db.hasQueuedWaitContinuation('job_parent_9613', 'om_anchor_9613'), true);
    assert.equal(db.hasQueuedWaitContinuation('job_parent_9613', 'om_other_anchor'), false);
    db.updateJob('wait_r6_13_job', { state: 'done' });
    assert.equal(db.hasQueuedWaitContinuation('job_parent_9613', 'om_anchor_9613'), false);

    // R4-07 & R4-08 & R4-20 executor probes
    let originRemoteUrl: string | null = 'https://github.com/acme/shop.git';
    let prViewHeadOwner = 'bob';
    let checkCommentOut: CommandResult = {
      code: 1,
      stdout: JSON.stringify({
        ok: false,
        status: 'uncertain',
        action: 'check-comment',
        work_item_id: '7',
        comment_id: 'cmt_r6_1',
        uncertain: true,
        reason: 'comment_listing_incomplete',
      }),
      stderr: '',
    };

    const { runner, calls } = makeMockRunner((cmd, args) => {
      if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
        if (!originRemoteUrl) {
          return { code: 2, stdout: '', stderr: 'fatal: No such remote origin' };
        }
        return { code: 0, stdout: `${originRemoteUrl}\n`, stderr: '' };
      }
      if (cmd === 'gh' && args.includes('create')) {
        return { code: 0, stdout: 'https://github.com/acme/shop/pull/7\n', stderr: '' };
      }
      if (cmd === 'gh' && args.includes('view')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 7,
            url: 'https://github.com/acme/shop/pull/7',
            headRefName: 'fix',
            headRefOid: 'aabbccdd1122',
            baseRefName: 'main',
            headRepository: { name: 'shop' },
            headRepositoryOwner: { login: prViewHeadOwner },
          }),
          stderr: '',
        };
      }
      if (cmd === 'gh' && args.includes('ready')) {
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      if (cmd === 'python3' && args[0]?.endsWith('meego_mutate.py')) {
        if (args[1] === 'comment') {
          return { code: 0, stdout: JSON.stringify({ ok: true, comment_id: 'cmt_r6_1' }), stderr: '' };
        }
        if (args[1] === 'delete-comment') {
          return {
            code: 1,
            stdout: JSON.stringify({ ok: false, status: 'uncertain', uncertain: true, write_attempted: true, reason: 'http_error', http_status: 500 }),
            stderr: '',
          };
        }
        if (args[1] === 'check-comment') {
          return checkCommentOut;
        }
      }
      if (cmd === 'lark-cli' && args.includes('+create')) {
        return { code: 0, stdout: JSON.stringify({ task_guid: 'tg_r6_20' }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: makeSampleRepos(),
      runner,
      worktree: wt,
      now: () => fixedNow,
    });

    try {
      // R4-07: Incomplete check-comment listing (`reason: 'comment_listing_incomplete'`) MUST NOT mark undone or re-delete!
      const c07 = await cards.upsert({
        thread_key: 'meego:r6_07_incomplete',
        type: 'ready',
        channel: 'decide',
        lines: ['Meego 不完整分页核验'],
        buttons: [{ id: 'go', label: '评论', primary: true, ops: [{ op: 'meego.comment', params: { url: 'https://meego.feishu.cn/p/issue/detail/7', comment: 'r6 test' } }] }],
      });
      const ex07 = await executor.execute({ thread_key: c07.thread_key, choice: 'go', payload_sha: c07.payload_sha });
      assert.equal(ex07.ok, true);
      const u1 = await executor.undo(ex07.ledger_id);
      assert.equal(u1.ok, false);
      assert.equal(u1.error, 'undo_uncertain');
      const delCallsBefore = calls.filter((c) => c.cmd === 'python3' && c.args[1] === 'delete-comment').length;
      const u2 = await executor.undo(ex07.ledger_id);
      assert.equal(u2.ok, false);
      assert.equal(u2.error, 'undo_uncertain');
      assert.equal(db.getLedger(ex07.ledger_id)?.outcome, 'unknown');
      assert.equal(
        calls.filter((c) => c.cmd === 'python3' && c.args[1] === 'delete-comment').length,
        delCallsBefore,
        'Incomplete listing MUST NOT complete undo or re-run delete-comment!',
      );

      // R4-08a: Fork source repo (`bob/shop:fix`) on `acme/shop#7` MUST be rejected with `outcome: 'unknown'` BEFORE `pr_ready`!
      originRemoteUrl = 'https://github.com/acme/shop.git';
      prViewHeadOwner = 'bob';
      const readyCountBefore = calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length;
      const cFork = await cards.upsert({
        thread_key: 'meego:r6_08_fork',
        type: 'ready',
        channel: 'decide',
        lines: ['跨 Fork PR 校验'],
        buttons: [{ id: 'pr', label: '发 PR', primary: true, ops: [{ op: 'git.push_pr', params: { pr_id: '7', worktree_path: tmpDir, branch: 'fix', base_branch: 'main', head_sha: 'aabbccdd1122' } }] }],
      });
      const forkRes = await executor.execute({ thread_key: cFork.thread_key, choice: 'pr', payload_sha: cFork.payload_sha });
      assert.equal(forkRes.outcome, 'unknown', 'Fork head repo bob/shop on acme/shop#7 MUST fail verification with unknown!');
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, readyCountBefore);

      // R4-08b: Missing origin repo slug MUST fail closed (`outcome: 'unknown'`) instead of accepting a foreign PR!
      originRemoteUrl = null;
      prViewHeadOwner = 'acme';
      const cNoOrigin = await cards.upsert({
        thread_key: 'meego:r6_08_no_origin',
        type: 'ready',
        channel: 'decide',
        lines: ['无 Origin 校验'],
        buttons: [{ id: 'pr', label: '发 PR', primary: true, ops: [{ op: 'git.push_pr', params: { pr_id: '7', worktree_path: tmpDir, branch: 'fix', base_branch: 'main', head_sha: 'aabbccdd1122' } }] }],
      });
      const noOriginRes = await executor.execute({ thread_key: cNoOrigin.thread_key, choice: 'pr', payload_sha: cNoOrigin.payload_sha });
      assert.equal(noOriginRes.outcome, 'unknown', 'Missing origin slug MUST fail closed with unknown!');
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, readyCountBefore);

      // R4-08c: Verified `acme/shop#7` (matching base + head repo) succeeds AND `pr_ready` retains the verified PR URL!
      originRemoteUrl = 'https://github.com/acme/shop.git';
      prViewHeadOwner = 'acme';
      const cValid = await cards.upsert({
        thread_key: 'meego:r6_08_valid',
        type: 'ready',
        channel: 'decide',
        lines: ['同仓 PR 通过'],
        buttons: [{ id: 'pr', label: '发 PR', primary: true, ops: [{ op: 'git.push_pr', params: { pr_id: '7', worktree_path: tmpDir, branch: 'fix', base_branch: 'main', head_sha: 'aabbccdd1122' } }] }],
      });
      const validRes = await executor.execute({ thread_key: cValid.thread_key, choice: 'pr', payload_sha: cValid.payload_sha });
      assert.equal(validRes.ok, true);
      const readyCall = calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).pop()!;
      assert.ok(
        readyCall.args.includes('https://github.com/acme/shop/pull/7'),
        `pr_ready MUST retain verified PR URL, got: ${JSON.stringify(readyCall.args)}`,
      );

      // R4-20: `todo.create` with `明天16时` passes exact normalized `--due 2026-11-28T16:00:00+08:00`!
      const cTodo = await cards.upsert({
        thread_key: 'feishu:r6_20_shi',
        type: 'ready',
        channel: 'decide',
        lines: ['明天16时待办'],
        buttons: [{ id: 'go', label: '建待办', primary: true, ops: [{ op: 'todo.create', params: { title: '明天下班前确认', due: '明天16时' } }] }],
      });
      const todoRes = await executor.execute({ thread_key: cTodo.thread_key, choice: 'go', payload_sha: cTodo.payload_sha });
      assert.equal(todoRes.ok, true);
      const todoCall = calls.filter((c) => c.cmd === 'lark-cli' && c.args.includes('+create')).pop()!;
      assert.equal(todoCall.args[todoCall.args.indexOf('--due') + 1], '2026-11-28T16:00:00+08:00');
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 7 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-08 (cross-host PR git.corp.example vs github.com rejected with unknown; same enterprise host succeeds & retains host-qualified URL/--repo) and R4-13 (claimWaitContinuation blocks competing continuation while retry job is queued, while allowing same retrying job to reclaim)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r7-core-'));
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-27T10:00:00+08:00').getTime();

    // 1. R4-13 direct SQLite probe: Reply #1 retry job is queued (unclaimed wait) -> competing cont_2 CANNOT claim,
    //    while cont_1 (same retrying job via excludeJobId) CAN reclaim!
    const waitRow = db.upsertWait({
      job_id: 'job_r7_wait',
      chat_id: 'oc_r7_wait',
      after_msg_id: 'om_r7_anchor',
      deadline: fixedNow + 3_600_000,
      nudged: 0,
      target_user: 'ou_rep_r7',
    });
    db.createJob({
      id: 'wait_job_r7_wait_om_r7_reply1',
      scenario: 's3_meego',
      fp: null,
      thread_key: 'meego:7713',
      service: null,
      worktree: null,
      state: 'queued',
      round: 0,
      codex_thread: null,
      heartbeat_at: fixedNow,
      result: {
        pending_work: {
          kind: 'wait_reply',
          wait: waitRow,
          replyText: '第一条补充',
          replyMsgId: 'om_r7_reply1',
        },
        retry_count: 1,
        next_retry_at: fixedNow + 30_000,
      },
      created_at: fixedNow,
    });
    assert.equal(db.hasQueuedWaitContinuation('job_r7_wait', 'om_r7_anchor'), true);
    assert.equal(
      db.hasQueuedWaitContinuation('job_r7_wait', 'om_r7_anchor', 'wait_job_r7_wait_om_r7_reply1'),
      false,
    );
    // Competing Reply #2 continuation MUST NOT displace Reply #1!
    assert.equal(
      db.claimWaitContinuation('job_r7_wait', 'om_r7_anchor', 'wait_job_r7_wait_om_r7_reply2', 'om_r7_reply2', fixedNow),
      false,
    );
    // Same retrying continuation job CAN reclaim when backoff expires!
    assert.equal(
      db.claimWaitContinuation('job_r7_wait', 'om_r7_anchor', 'wait_job_r7_wait_om_r7_reply1', 'om_r7_reply1', fixedNow),
      true,
    );

    // 2. R4-08 cross-host probe: origin `git.corp.example/acme/shop` + readback `github.com/acme/shop/pull/7` MUST fail with `unknown`!
    let originRemote = 'https://git.corp.example/acme/shop.git';
    let readbackUrl = 'https://github.com/acme/shop/pull/7';
    let headRepoUrl: string | undefined;

    const { runner, calls } = makeMockRunner((cmd, args) => {
      if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
        return { code: 0, stdout: `${originRemote}\n`, stderr: '' };
      }
      if (cmd === 'gh' && args.includes('view')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 7,
            url: readbackUrl,
            headRefName: 'fix',
            headRefOid: 'aabbccdd1122',
            baseRefName: 'main',
            headRepository: { name: 'shop', ...(headRepoUrl ? { url: headRepoUrl } : {}) },
            headRepositoryOwner: { login: 'acme' },
          }),
          stderr: '',
        };
      }
      if (cmd === 'gh' && args.includes('ready')) {
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: makeSampleRepos(),
      runner,
      worktree: wt,
      now: () => fixedNow,
    });

    try {
      // Probe A: HTTPS enterprise origin vs github.com readback -> REJECTED with `unknown` BEFORE `pr_ready`!
      const readyBefore = calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length;
      const cCrossHost = await cards.upsert({
        thread_key: 'meego:r7_08_cross_host',
        type: 'ready',
        channel: 'decide',
        lines: ['跨 Host PR 校验'],
        buttons: [{ id: 'pr', label: '发 PR', primary: true, ops: [{ op: 'git.push_pr', params: { pr_id: '7', worktree_path: tmpDir, branch: 'fix', base_branch: 'main', head_sha: 'aabbccdd1122' } }] }],
      });
      const crossRes = await executor.execute({ thread_key: cCrossHost.thread_key, choice: 'pr', payload_sha: cCrossHost.payload_sha });
      assert.equal(crossRes.outcome, 'unknown', 'github.com/acme/shop/pull/7 MUST be rejected when origin is git.corp.example/acme/shop!');
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, readyBefore);

      // Verify `gh pr view` for bare pr_id passed host-qualified `--repo git.corp.example/acme/shop`!
      const viewCall = calls.filter((c) => c.cmd === 'gh' && c.args.includes('view')).pop()!;
      assert.equal(viewCall.args[viewCall.args.indexOf('--repo') + 1], 'git.corp.example/acme/shop');

      // Probe B: SSH enterprise origin (`git@git.corp.example:acme/shop.git`) + matching host readback -> SUCCEEDS and retains host-qualified URL!
      originRemote = 'git@git.corp.example:acme/shop.git';
      readbackUrl = 'https://git.corp.example/acme/shop/pull/7';
      headRepoUrl = 'https://git.corp.example/acme/shop';
      const cSameHost = await cards.upsert({
        thread_key: 'meego:r7_08_same_host',
        type: 'ready',
        channel: 'decide',
        lines: ['同 Enterprise Host PR'],
        buttons: [{ id: 'pr', label: '发 PR', primary: true, ops: [{ op: 'git.push_pr', params: { pr_id: '7', worktree_path: tmpDir, branch: 'fix', base_branch: 'main', head_sha: 'aabbccdd1122' } }] }],
      });
      const sameRes = await executor.execute({ thread_key: cSameHost.thread_key, choice: 'pr', payload_sha: cSameHost.payload_sha });
      assert.equal(sameRes.ok, true);
      const readyCall = calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).pop()!;
      assert.ok(readyCall.args.includes('https://git.corp.example/acme/shop/pull/7'));
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 8 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-08 (full nested namespace path, scheme-relative non-default port preservation, explicit repo_slug conflict rejection against origin) and R4-19 (findPendingMeetingForCapture recovers >2h old active open meetings)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r8-core-'));
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-27T14:00:00+08:00').getTime();

    // 1. R4-19 DB query probe: open already-active meeting started 3 hours ago (> 2h preload window!)
    //    MUST still be returned by findPendingMeetingForCapture and prioritized over preloaded meetings!
    db.upsertMeeting({
      id: 'mtg_r8_long_active',
      cal_event: null,
      started_at: fixedNow - 3 * 3_600_000,
      ended_at: null,
      dir: join(tmpDir, 'mtg_r8_long_active'),
      whispers: 0,
      active_at: fixedNow - 3 * 3_600_000,
    });
    db.upsertMeeting({
      id: 'mtg_r8_preloaded_nearby',
      cal_event: 'cal_nearby',
      started_at: fixedNow + 5 * 60_000,
      ended_at: null,
      dir: join(tmpDir, 'mtg_r8_preloaded_nearby'),
      whispers: 0,
      active_at: null,
    });
    assert.equal(
      db.findPendingMeetingForCapture(fixedNow)?.id,
      'mtg_r8_long_active',
      'Open active meeting (>2h old) MUST be recoverable and prioritized over unactivated preload!',
    );
    db.upsertMeeting({
      id: 'mtg_r8_long_active',
      cal_event: null,
      started_at: fixedNow - 3 * 3_600_000,
      ended_at: fixedNow - 60_000,
      dir: join(tmpDir, 'mtg_r8_long_active'),
      whispers: 0,
      active_at: fixedNow - 3 * 3_600_000,
    });
    assert.equal(
      db.findPendingMeetingForCapture(fixedNow)?.id,
      'mtg_r8_preloaded_nearby',
      'Once ended, long active meeting falls back cleanly to nearby preloaded meeting!',
    );

    // 2. R4-08 Probes: full nested namespace, non-default scheme port, and conflicting explicit repo_slug
    let originRemote = 'https://forge.example/group-a/team/shop.git';
    let readbackUrl = 'https://forge.example/group-b/team/shop/-/merge_requests/7';
    let readbackHeadRepo: Record<string, unknown> = {
      path_with_namespace: 'group-b/team/shop',
      web_url: 'https://forge.example/group-b/team/shop',
    };
    let readbackHeadOwner: Record<string, unknown> | undefined;

    const { runner, calls } = makeMockRunner((cmd, args) => {
      if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
        return { code: 0, stdout: `${originRemote}\n`, stderr: '' };
      }
      if (cmd === 'gh' && args.includes('view')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 7,
            url: readbackUrl,
            headRefName: 'fix',
            headRefOid: 'aabbccdd1122',
            baseRefName: 'main',
            headRepository: readbackHeadRepo,
            ...(readbackHeadOwner ? { headRepositoryOwner: readbackHeadOwner } : {}),
          }),
          stderr: '',
        };
      }
      if (cmd === 'gh' && args.includes('ready')) {
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: makeSampleRepos(),
      runner,
      worktree: wt,
      now: () => fixedNow,
    });

    try {
      // Probe A1: Nested GitLab group mismatch (`group-a/team/shop` vs `group-b/team/shop`) -> REJECTED!
      const readyBeforeA = calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length;
      const cNsMismatch = await cards.upsert({
        thread_key: 'meego:r8_08_ns_mismatch',
        type: 'ready',
        channel: 'decide',
        lines: ['嵌套命名空间校验'],
        buttons: [{ id: 'pr', label: '发 PR', primary: true, ops: [{ op: 'git.push_pr', params: { pr_id: '7', worktree_path: tmpDir, branch: 'fix', base_branch: 'main', head_sha: 'aabbccdd1122' } }] }],
      });
      const nsMismatchRes = await executor.execute({
        thread_key: cNsMismatch.thread_key,
        choice: 'pr',
        payload_sha: cNsMismatch.payload_sha,
      });
      assert.equal(
        nsMismatchRes.outcome,
        'unknown',
        'group-b/team/shop MUST be rejected when origin is group-a/team/shop!',
      );
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, readyBeforeA);

      // Probe A2: Exact matching nested namespace (`group-a/team/shop`) -> SUCCEEDS!
      readbackUrl = 'https://forge.example/group-a/team/shop/-/merge_requests/7';
      readbackHeadRepo = {
        path_with_namespace: 'group-a/team/shop',
        web_url: 'https://forge.example/group-a/team/shop',
      };
      const cNsMatch = await cards.upsert({
        thread_key: 'meego:r8_08_ns_match',
        type: 'ready',
        channel: 'decide',
        lines: ['嵌套命名空间匹配'],
        buttons: [{ id: 'pr', label: '发 PR', primary: true, ops: [{ op: 'git.push_pr', params: { pr_id: '7', worktree_path: tmpDir, branch: 'fix', base_branch: 'main', head_sha: 'aabbccdd1122' } }] }],
      });
      const nsMatchRes = await executor.execute({
        thread_key: cNsMatch.thread_key,
        choice: 'pr',
        payload_sha: cNsMatch.payload_sha,
      });
      assert.equal(nsMatchRes.ok, true);
      const readyNs = calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).pop()!;
      assert.ok(readyNs.args.includes('https://forge.example/group-a/team/shop/-/merge_requests/7'));

      // Probe B1: Non-default port `:80` on `https://` MUST NOT be stripped to match default HTTPS port 443!
      originRemote = 'https://forge.example:80/org/repo.git';
      readbackUrl = 'https://forge.example/org/repo/pull/7';
      readbackHeadRepo = { name: 'repo', url: 'https://forge.example/org/repo' };
      readbackHeadOwner = { login: 'org' };
      const readyBeforeB = calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length;
      const cPortMismatch = await cards.upsert({
        thread_key: 'meego:r8_08_port_mismatch',
        type: 'ready',
        channel: 'decide',
        lines: ['非默认端口校验'],
        buttons: [{ id: 'pr', label: '发 PR', primary: true, ops: [{ op: 'git.push_pr', params: { pr_id: '7', worktree_path: tmpDir, branch: 'fix', base_branch: 'main', head_sha: 'aabbccdd1122' } }] }],
      });
      const portMismatchRes = await executor.execute({
        thread_key: cPortMismatch.thread_key,
        choice: 'pr',
        payload_sha: cPortMismatch.payload_sha,
      });
      assert.equal(
        portMismatchRes.outcome,
        'unknown',
        'https://forge.example/org/repo/pull/7 MUST NOT match https://forge.example:80/org/repo!',
      );
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, readyBeforeB);

      // Probe B2: Matching `https://forge.example:80/org/repo/pull/7` -> SUCCEEDS!
      readbackUrl = 'https://forge.example:80/org/repo/pull/7';
      readbackHeadRepo = { name: 'repo', url: 'https://forge.example:80/org/repo' };
      const cPortMatch = await cards.upsert({
        thread_key: 'meego:r8_08_port_match',
        type: 'ready',
        channel: 'decide',
        lines: ['非默认端口匹配'],
        buttons: [{ id: 'pr', label: '发 PR', primary: true, ops: [{ op: 'git.push_pr', params: { pr_id: '7', worktree_path: tmpDir, branch: 'fix', base_branch: 'main', head_sha: 'aabbccdd1122' } }] }],
      });
      const portMatchRes = await executor.execute({
        thread_key: cPortMatch.thread_key,
        choice: 'pr',
        payload_sha: cPortMatch.payload_sha,
      });
      assert.equal(portMatchRes.ok, true);

      // Probe C: Conflicting hostless `repo_slug` on corporate origin MUST NEVER drop origin host to allow GitHub readback!
      originRemote = 'https://git.corp.example/acme/shop.git';
      readbackUrl = 'https://github.com/evil/other/pull/7';
      readbackHeadRepo = { name: 'other', url: 'https://github.com/evil/other' };
      readbackHeadOwner = { login: 'evil' };
      const readyBeforeC = calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length;
      const viewBeforeC = calls.filter((c) => c.cmd === 'gh' && c.args.includes('view')).length;
      const cSlugConflict = await cards.upsert({
        thread_key: 'meego:r8_08_slug_conflict',
        type: 'ready',
        channel: 'decide',
        lines: ['显式 repo_slug 冲突校验'],
        buttons: [{ id: 'pr', label: '发 PR', primary: true, ops: [{ op: 'git.push_pr', params: { pr_id: '7', repo_slug: 'evil/other', worktree_path: tmpDir, branch: 'fix', base_branch: 'main', head_sha: 'aabbccdd1122' } }] }],
      });
      const slugConflictRes = await executor.execute({
        thread_key: cSlugConflict.thread_key,
        choice: 'pr',
        payload_sha: cSlugConflict.payload_sha,
      });
      assert.equal(
        slugConflictRes.outcome,
        'unknown',
        'Conflicting hostless repo_slug MUST fail with unknown instead of dropping origin host!',
      );
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('view')).length, viewBeforeC);
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, readyBeforeC);
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 9 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-08 (pre-push repo_slug conflict rejection with 0 push calls, contradictory headRepository.url vs headRepositoryOwner.login rejection, and single-label forge host https://forge/acme/shop/pull/7 verification) and R4-17 (executor fails closed on unverified shared-repo s5_spec PR card with 0 push calls)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r9-core-'));
    const sharedRepoDir = join(tmpDir, 'shared-repo');
    mkdirSync(sharedRepoDir, { recursive: true });
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-27T16:00:00+08:00').getTime();

    let originRemote = 'https://git.corp.example/acme/shop.git';
    let prCreateUrl = 'https://github.com/acme/shop/pull/7';
    let prViewPayload: Record<string, unknown> = {
      number: 7,
      url: 'https://github.com/acme/shop/pull/7',
      headRefName: 'fix',
      headRefOid: 'aabbccdd1122',
      baseRefName: 'main',
      headRepository: { name: 'shop', url: 'https://github.com/acme/shop' },
      headRepositoryOwner: { login: 'fork-owner' },
    };

    const { runner, calls } = makeMockRunner((cmd, args) => {
      if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
        return { code: 0, stdout: `${originRemote}\n`, stderr: '' };
      }
      if (cmd === 'gh' && args.includes('create')) {
        return { code: 0, stdout: `${prCreateUrl}\n`, stderr: '' };
      }
      if (cmd === 'gh' && args.includes('view')) {
        return { code: 0, stdout: JSON.stringify(prViewPayload), stderr: '' };
      }
      if (cmd === 'gh' && args.includes('ready')) {
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    let pushCalls = 0;
    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const origPushRefspec = wt.pushRefspec!;
    wt.pushRefspec = async (wtPath, sha, branch) => {
      pushCalls += 1;
      return origPushRefspec(wtPath, sha, branch);
    };

    const repos: ReposConfig = {
      ...makeSampleRepos(),
      services: [
        {
          id: 'svc-shared-a',
          repo: sharedRepoDir,
          match: { keywords: ['shared-a'] },
          test_cmd: 'npm run test:a',
          focused_test_cmd: 'npm run test:a',
          lint_cmd: 'npm run lint:a',
        },
        {
          id: 'svc-shared-b',
          repo: sharedRepoDir,
          match: { keywords: ['shared-b'] },
          test_cmd: 'npm run test:b',
          focused_test_cmd: 'npm run test:b',
          lint_cmd: 'npm run lint:b',
        },
      ],
    };

    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos,
      runner,
      worktree: wt,
      now: () => fixedNow,
    });

    try {
      // Probe 1 (R4-08 pre-push): Contradictory `repo_slug` MUST fail BEFORE `pushRefspec` (`pushCalls === 0`)!
      const cPrePush = await cards.upsert({
        thread_key: 'meego:r9_08_pre_push',
        type: 'ready',
        channel: 'decide',
        lines: ['Push 前 repo_slug 冲突校验'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  repo_slug: 'evil/other',
                  worktree_path: tmpDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const prePushRes = await executor.execute({
        thread_key: cPrePush.thread_key,
        choice: 'pr',
        payload_sha: cPrePush.payload_sha,
      });
      assert.equal(prePushRes.outcome, 'unknown');
      assert.equal(pushCalls, 0, 'Contradictory repo_slug MUST reject BEFORE any pushRefspec call!');

      // Also verify `mitigation.revert_pr` rejects contradictory `repo_slug` BEFORE any push!
      const cRevertConflict = await cards.upsert({
        thread_key: 'soc:r9_08_revert_pre_push',
        type: 'ready',
        channel: 'decide',
        lines: ['Revert PR Push 前冲突校验'],
        buttons: [
          {
            id: 'revert',
            label: '回滚 PR',
            primary: true,
            ops: [
              {
                op: 'mitigation.revert_pr',
                params: {
                  commit: 'aabbccdd1122',
                  repo_path: tmpDir,
                  repo_slug: 'evil/other',
                },
              },
            ],
          },
        ],
      });
      const revConflictRes = await executor.execute({
        thread_key: cRevertConflict.thread_key,
        choice: 'revert',
        payload_sha: cRevertConflict.payload_sha,
      });
      assert.equal(revConflictRes.outcome, 'unknown');
      assert.equal(pushCalls, 0, 'mitigation.revert_pr contradictory repo_slug MUST reject BEFORE push!');

      // Probe 2 (R4-08 contradictory headRepository.url vs headRepositoryOwner.login): MUST fail with `unknown`!
      originRemote = 'https://github.com/acme/shop.git';
      const readyBeforeOwner = calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length;
      const cOwnerConflict = await cards.upsert({
        thread_key: 'meego:r9_08_owner_conflict',
        type: 'ready',
        channel: 'decide',
        lines: ['源仓库 Owner 矛盾校验'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: tmpDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const ownerConflictRes = await executor.execute({
        thread_key: cOwnerConflict.thread_key,
        choice: 'pr',
        payload_sha: cOwnerConflict.payload_sha,
      });
      assert.equal(
        ownerConflictRes.outcome,
        'unknown',
        'headRepository.url (acme/shop) + headRepositoryOwner.login (fork-owner) MUST be rejected!',
      );
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, readyBeforeOwner);

      // Probe 3 (R4-08 single-label corporate host `https://forge/acme/shop/pull/7`): MUST SUCCEED cleanly!
      const parsedSingleLabel = parsePrCreateReceipt('https://forge/acme/shop/pull/7\n', {
        expectedRepo: { host: 'forge', slug: 'acme/shop', full: 'forge/acme/shop' },
        expectedRepoHost: 'forge',
        expectedRepoSlug: 'acme/shop',
        expectedRepoFull: 'forge/acme/shop',
      });
      assert.deepEqual(parsedSingleLabel, {
        pr_id: '7',
        pr_url: 'https://forge/acme/shop/pull/7',
      });

      originRemote = 'https://forge/acme/shop.git';
      prCreateUrl = 'https://forge/acme/shop/pull/7';
      prViewPayload = {
        number: 7,
        url: 'https://forge/acme/shop/pull/7',
        headRefName: 'fix',
        headRefOid: 'aabbccdd1122',
        baseRefName: 'main',
        headRepository: { name: 'shop', url: 'https://forge/acme/shop' },
        headRepositoryOwner: { login: 'acme' },
      };
      const cSingleLabel = await cards.upsert({
        thread_key: 'meego:r9_08_single_label',
        type: 'ready',
        channel: 'decide',
        lines: ['单标签 Host PR 校验'],
        buttons: [
          {
            id: 'pr',
            label: '提 Draft PR',
            primary: true,
            ops: [
              {
                op: 'git.draft_pr',
                params: {
                  worktree_path: tmpDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                  title: 'fix: single-label forge',
                },
              },
            ],
          },
        ],
      });
      const singleLabelRes = await executor.execute({
        thread_key: cSingleLabel.thread_key,
        choice: 'pr',
        payload_sha: cSingleLabel.payload_sha,
      });
      assert.equal(
        singleLabelRes.ok,
        true,
        `Single-label forge host https://forge/acme/shop/pull/7 MUST succeed, got: ${JSON.stringify(singleLabelRes)}`,
      );

      // Probe 4 (R4-17 defense in depth in ActionExecutor): Seed Round 7 shared-repo s5_spec `pr_ready`
      // job + card WITHOUT `reviewedGateFingerprints` -> executor MUST refuse push (`pushCalls` unchanged)!
      db.createJob({
        id: 'spec_r9_shared_exec',
        scenario: 's5_spec',
        fp: null,
        thread_key: 'spec:spec_r9_shared_exec',
        service: 'svc-shared-a',
        worktree: tmpDir,
        state: 'awaiting_decision',
        codex_thread: 'th_r9_shared',
        result: {
          spec_session: {
            jobId: 'spec_r9_shared_exec',
            threadKey: 'spec:spec_r9_shared_exec',
            stage: 'pr_ready',
            pinnedTickets: [
              {
                id: 't1',
                service_id: 'svc-shared-a',
                resolved_service_id: 'svc-shared-a',
                repo_path: sharedRepoDir,
                canonical_repo: sharedRepoDir,
              },
              {
                id: 't2',
                service_id: 'svc-shared-b',
                resolved_service_id: 'svc-shared-b',
                repo_path: sharedRepoDir,
                canonical_repo: sharedRepoDir,
              },
            ],
            repoProgress: {
              [sharedRepoDir]: {
                repoKey: sharedRepoDir,
                serviceId: 'svc-shared-a',
                repoPath: sharedRepoDir,
                worktreePath: tmpDir,
                branch: 'fix',
                baseBranch: 'main',
                repoBaseSha: '000011112222',
                headSha: 'aabbccdd1122',
                reviewedTreeSha: 'tree_123',
                // Deliberately missing `reviewedGateFingerprints` (Round 7 checkpoint!)
              },
            },
          },
        },
      });
      const cSharedUnverified = await cards.upsert({
        thread_key: 'spec:spec_r9_shared_exec',
        job_id: 'spec_r9_shared_exec',
        type: 'ready',
        channel: 'decide',
        lines: ['共享仓库未复验 PR 卡'],
        buttons: [
          {
            id: 'pr',
            label: '提 PR',
            primary: true,
            ops: [
              {
                op: 'git.draft_pr',
                params: {
                  service_id: 'svc-shared-a',
                  repo_path: sharedRepoDir,
                  worktree_path: tmpDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                  title: 'feat: shared repo unverified',
                },
              },
            ],
          },
        ],
        detail: {
          scenario: 's5_spec',
          spec_stage: 'pr_ready',
          repo_path: sharedRepoDir,
          worktree_path: tmpDir,
          branch: 'fix',
          base_branch: 'main',
          candidate_sha: 'aabbccdd1122',
        },
      });
      const pushesBeforeShared = pushCalls;
      const sharedUnverifiedRes = await executor.execute({
        thread_key: cSharedUnverified.thread_key,
        choice: 'pr',
        payload_sha: cSharedUnverified.payload_sha,
      });
      assert.equal(sharedUnverifiedRes.ok, false);
      assert.match(sharedUnverifiedRes.error ?? '', /shared_repo_gates_unverified/);
      assert.equal(
        pushCalls,
        pushesBeforeShared,
        'Unverified shared-repo s5_spec PR card MUST NOT invoke pushRefspec!',
      );
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 10 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-08a (fetch vs push origin mismatch & unreadable origin with explicit repo_slug fail before push with 0 pushCalls; single-label repo_slug="forge/acme/shop" matches origin), R4-08b (REST API url vs html_url conflict rejected & GHE /api/v3/repos/acme/shop accepted), and R4-17a (routing drift on shared repo still blocks unverified push with 0 pushCalls)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r10-core-'));
    const sharedRepoDir = join(tmpDir, 'shared-repo');
    const movedRepoDir = join(tmpDir, 'other-repo');
    mkdirSync(sharedRepoDir, { recursive: true });
    mkdirSync(movedRepoDir, { recursive: true });
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-27T18:00:00+08:00').getTime();

    let originFetchUrl: string | null = 'https://github.com/acme/shop.git';
    let originPushUrl: string | null = 'https://github.com/fork/shop.git';
    let prCreateUrl = 'https://forge/acme/shop/pull/7';
    let prViewPayload: Record<string, unknown> = {
      number: 7,
      url: 'https://forge/acme/shop/pull/7',
      headRefName: 'fix',
      headRefOid: 'aabbccdd1122',
      baseRefName: 'main',
      headRepository: { name: 'shop', url: 'https://forge/acme/shop' },
      headRepositoryOwner: { login: 'acme' },
    };

    const { runner, calls } = makeMockRunner((cmd, args) => {
      if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
        const isPush = args.includes('--push');
        const target = isPush ? originPushUrl : originFetchUrl;
        if (!target) {
          return { code: 2, stdout: '', stderr: 'fatal: No such remote origin' };
        }
        return { code: 0, stdout: `${target}\n`, stderr: '' };
      }
      if (cmd === 'gh' && args.includes('create')) {
        return { code: 0, stdout: `${prCreateUrl}\n`, stderr: '' };
      }
      if (cmd === 'gh' && args.includes('view')) {
        return { code: 0, stdout: JSON.stringify(prViewPayload), stderr: '' };
      }
      if (cmd === 'gh' && args.includes('ready')) {
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    let pushCalls = 0;
    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const origPushRefspec = wt.pushRefspec!;
    wt.pushRefspec = async (wtPath, sha, branch) => {
      pushCalls += 1;
      return origPushRefspec(wtPath, sha, branch);
    };

    // R4-17a: Service B moved from `sharedRepoDir` -> `movedRepoDir` in current config!
    const repos: ReposConfig = {
      ...makeSampleRepos(),
      services: [
        {
          id: 'svc-drift-a',
          repo: sharedRepoDir,
          match: { keywords: ['drift-a'] },
          test_cmd: 'npm run test:a',
          focused_test_cmd: 'npm run test:a',
        },
        {
          id: 'svc-drift-b',
          repo: movedRepoDir,
          match: { keywords: ['drift-b'] },
          test_cmd: 'npm run test:b',
          focused_test_cmd: 'npm run test:b',
        },
      ],
    };

    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos,
      runner,
      worktree: wt,
      now: () => fixedNow,
    });

    try {
      // Probe 1 (R4-08a): Fetch (`acme/shop`) vs Push (`fork/shop`) mismatch -> MUST fail BEFORE push (`pushCalls === 0`)!
      const cPushMismatch = await cards.upsert({
        thread_key: 'meego:r10_08_fetch_vs_push',
        type: 'ready',
        channel: 'decide',
        lines: ['Fetch vs Push 远端不一致'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: tmpDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const pushMismatchRes = await executor.execute({
        thread_key: cPushMismatch.thread_key,
        choice: 'pr',
        payload_sha: cPushMismatch.payload_sha,
      });
      assert.equal(pushMismatchRes.outcome, 'unknown');
      assert.equal(pushCalls, 0, 'Fetch vs Push URL mismatch MUST fail BEFORE pushRefspec!');

      // Probe 2 (R4-08a): Unreadable origin + explicit `repo_slug` -> MUST fail BEFORE push (`pushCalls === 0`)!
      originFetchUrl = null;
      originPushUrl = null;
      const cUnreadableOrigin = await cards.upsert({
        thread_key: 'meego:r10_08_unreadable_origin',
        type: 'ready',
        channel: 'decide',
        lines: ['不可读 Origin 与显式 repo_slug'],
        buttons: [
          {
            id: 'pr',
            label: '提 PR',
            primary: true,
            ops: [
              {
                op: 'git.draft_pr',
                params: {
                  repo_slug: 'acme/shop',
                  worktree_path: tmpDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                  title: 'fix: unreadable origin',
                },
              },
            ],
          },
        ],
      });
      const unreadableRes = await executor.execute({
        thread_key: cUnreadableOrigin.thread_key,
        choice: 'pr',
        payload_sha: cUnreadableOrigin.payload_sha,
      });
      assert.equal(unreadableRes.outcome, 'unknown');
      assert.equal(pushCalls, 0, 'Unreadable origin with explicit repo_slug MUST NEVER push!');

      // Probe 3 (R4-08a): Explicit single-label `repo_slug="forge/acme/shop"` matches `https://forge/acme/shop.git` -> SUCCEEDS!
      originFetchUrl = 'https://forge/acme/shop.git';
      originPushUrl = 'https://forge/acme/shop.git';
      const cSingleLabelExplicit = await cards.upsert({
        thread_key: 'meego:r10_08_single_label_explicit',
        type: 'ready',
        channel: 'decide',
        lines: ['单标签显式 repo_slug 匹配'],
        buttons: [
          {
            id: 'pr',
            label: '提 PR',
            primary: true,
            ops: [
              {
                op: 'git.draft_pr',
                params: {
                  repo_slug: 'forge/acme/shop',
                  worktree_path: tmpDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                  title: 'fix: forge single-label explicit slug',
                },
              },
            ],
          },
        ],
      });
      const singleExplicitRes = await executor.execute({
        thread_key: cSingleLabelExplicit.thread_key,
        choice: 'pr',
        payload_sha: cSingleLabelExplicit.payload_sha,
      });
      assert.equal(
        singleExplicitRes.ok,
        true,
        `Explicit repo_slug="forge/acme/shop" MUST match https://forge/acme/shop.git, got: ${JSON.stringify(singleExplicitRes)}`,
      );

      // Probe 4 (R4-08b): REST API `url` (`api.github.com/repos/fork-owner/shop`) vs `html_url` (`github.com/acme/shop`) -> REJECTED!
      originFetchUrl = 'https://github.com/acme/shop.git';
      originPushUrl = 'https://github.com/acme/shop.git';
      prViewPayload = {
        number: 7,
        html_url: 'https://github.com/acme/shop/pull/7',
        head: {
          ref: 'fix',
          sha: 'aabbccdd1122',
          repo: {
            html_url: 'https://github.com/acme/shop',
            url: 'https://api.github.com/repos/fork-owner/shop',
            full_name: 'acme/shop',
          },
        },
        base: {
          ref: 'main',
          repo: {
            html_url: 'https://github.com/acme/shop',
            url: 'https://api.github.com/repos/acme/shop',
            full_name: 'acme/shop',
          },
        },
      };
      const readyBeforeRest = calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length;
      const cRestConflict = await cards.upsert({
        thread_key: 'meego:r10_08_rest_conflict',
        type: 'ready',
        channel: 'decide',
        lines: ['REST API URL 冲突校验'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: tmpDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const restConflictRes = await executor.execute({
        thread_key: cRestConflict.thread_key,
        choice: 'pr',
        payload_sha: cRestConflict.payload_sha,
      });
      assert.equal(
        restConflictRes.outcome,
        'unknown',
        'REST head.repo.url (fork-owner/shop) contradicting html_url (acme/shop) MUST fail with unknown!',
      );
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, readyBeforeRest);

      // Probe 5 (R4-08b): GHE REST API `/api/v3/repos/acme/shop` + `html_url: https://ghe.corp/acme/shop` -> SUCCEEDS!
      originFetchUrl = 'https://ghe.corp/acme/shop.git';
      originPushUrl = 'https://ghe.corp/acme/shop.git';
      prViewPayload = {
        number: 7,
        html_url: 'https://ghe.corp/acme/shop/pull/7',
        head: {
          ref: 'fix',
          sha: 'aabbccdd1122',
          repo: {
            html_url: 'https://ghe.corp/acme/shop',
            url: 'https://ghe.corp/api/v3/repos/acme/shop',
            full_name: 'acme/shop',
          },
        },
        base: {
          ref: 'main',
          repo: {
            html_url: 'https://ghe.corp/acme/shop',
            url: 'https://ghe.corp/api/v3/repos/acme/shop',
            full_name: 'acme/shop',
          },
        },
      };
      const cGheRestMatch = await cards.upsert({
        thread_key: 'meego:r10_08_ghe_rest_match',
        type: 'ready',
        channel: 'decide',
        lines: ['GHE REST API 匹配校验'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: tmpDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const gheRestRes = await executor.execute({
        thread_key: cGheRestMatch.thread_key,
        choice: 'pr',
        payload_sha: cGheRestMatch.payload_sha,
      });
      assert.equal(
        gheRestRes.ok,
        true,
        `GHE REST /api/v3/repos/acme/shop MUST match html_url https://ghe.corp/acme/shop, got: ${JSON.stringify(gheRestRes)}`,
      );

      // Probe 6 (R4-17a): Routing drift (svc-drift-b moved from sharedRepoDir to movedRepoDir) MUST STILL
      // recognize the pinned shared repo and block unverified push with 0 pushCalls!
      db.createJob({
        id: 'spec_r10_drift_exec',
        scenario: 's5_spec',
        fp: null,
        thread_key: 'spec:spec_r10_drift_exec',
        service: 'svc-drift-a',
        worktree: tmpDir,
        state: 'awaiting_decision',
        codex_thread: 'th_r10_drift',
        result: {
          spec_session: {
            jobId: 'spec_r10_drift_exec',
            threadKey: 'spec:spec_r10_drift_exec',
            stage: 'pr_ready',
            pinnedTickets: [
              {
                id: 't1',
                service_id: 'svc-drift-a',
                resolved_service_id: 'svc-drift-a',
                repo_path: sharedRepoDir,
                canonical_repo: sharedRepoDir,
              },
              {
                id: 't2',
                service_id: 'svc-drift-b',
                resolved_service_id: 'svc-drift-b',
                repo_path: sharedRepoDir,
                canonical_repo: sharedRepoDir,
              },
            ],
            repoProgress: {
              [sharedRepoDir]: {
                repoKey: sharedRepoDir,
                serviceId: 'svc-drift-a',
                repoPath: sharedRepoDir,
                worktreePath: tmpDir,
                branch: 'fix',
                baseBranch: 'main',
                repoBaseSha: '000011112222',
                headSha: 'aabbccdd1122',
                reviewedTreeSha: 'tree_drift',
              },
            },
          },
        },
      });
      const cDriftExec = await cards.upsert({
        thread_key: 'spec:spec_r10_drift_exec',
        job_id: 'spec_r10_drift_exec',
        type: 'ready',
        channel: 'decide',
        lines: ['共享仓库路由漂移 PR 卡'],
        buttons: [
          {
            id: 'pr',
            label: '提 PR',
            primary: true,
            ops: [
              {
                op: 'git.draft_pr',
                params: {
                  service_id: 'svc-drift-a',
                  repo_path: sharedRepoDir,
                  worktree_path: tmpDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                  title: 'feat: drift shared repo',
                },
              },
            ],
          },
        ],
        detail: {
          scenario: 's5_spec',
          spec_stage: 'pr_ready',
          repo_path: sharedRepoDir,
          worktree_path: tmpDir,
          branch: 'fix',
          base_branch: 'main',
          candidate_sha: 'aabbccdd1122',
        },
      });
      const pushesBeforeDrift = pushCalls;
      const driftExecRes = await executor.execute({
        thread_key: cDriftExec.thread_key,
        choice: 'pr',
        payload_sha: cDriftExec.payload_sha,
      });
      assert.equal(driftExecRes.ok, false);
      assert.match(driftExecRes.error ?? '', /shared_repo_gates_unverified/);
      assert.equal(
        pushCalls,
        pushesBeforeDrift,
        'Routing drift MUST NOT bypass shared-repo gate verification before push!',
      );
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 11 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-08a (multi-URL --push --all mismatch & unreadable worktree with readable parent fail before push with 0 pushCalls), R4-08b (GHE top-level REST url + html_url succeeds using browser URL; real forge.example/repos/acme/shop namespace preserved), and R4-08c (head.repo.clone_url conflict & headRefOid vs head.sha conflict rejected as unknown)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r11-core-'));
    const parentRepoDir = join(tmpDir, 'parent-repo');
    const worktreeDir = join(tmpDir, 'worktree-dir');
    mkdirSync(parentRepoDir, { recursive: true });
    mkdirSync(worktreeDir, { recursive: true });
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-27T20:00:00+08:00').getTime();

    let worktreeFetchOut: string | null = 'https://github.com/acme/shop.git\n';
    let worktreePushOut: string | null =
      'https://github.com/acme/shop.git\nhttps://github.com/fork/shop.git\n';
    const parentOriginOut = 'https://github.com/acme/shop.git\n';
    let prViewPayload: Record<string, unknown> = {};

    const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const runner: CommandRunner = {
      async run(cmd, args, opts) {
        calls.push({ cmd, args, cwd: opts?.cwd });
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          if (opts?.cwd === parentRepoDir) {
            return { code: 0, stdout: `${parentRepoDir}\n`, stderr: '' };
          }
          if (!worktreeFetchOut && !worktreePushOut) {
            return { code: 128, stdout: '', stderr: 'fatal: not a git repository' };
          }
          return { code: 0, stdout: `${opts?.cwd ?? worktreeDir}\n`, stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
          const isPush = args.includes('--push');
          if (opts?.cwd === parentRepoDir) {
            return { code: 0, stdout: parentOriginOut, stderr: '' };
          }
          const out = isPush ? worktreePushOut : worktreeFetchOut;
          if (!out) {
            return { code: 2, stdout: '', stderr: 'fatal: not a git repository' };
          }
          return { code: 0, stdout: out, stderr: '' };
        }
        if (cmd === 'gh' && args.includes('view')) {
          return { code: 0, stdout: JSON.stringify(prViewPayload), stderr: '' };
        }
        if (cmd === 'gh' && args.includes('ready')) {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    };

    let pushCalls = 0;
    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const origPush = wt.pushRefspec!;
    wt.pushRefspec = async (wtPath, sha, branch) => {
      pushCalls += 1;
      return origPush(wtPath, sha, branch);
    };

    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: makeSampleRepos(),
      runner,
      worktree: wt,
      now: () => fixedNow,
    });

    try {
      // Probe 1 (R4-08a): Second configured push URL in `--push --all` points to `fork/shop` -> 0 pushes!
      const cMultiPush = await cards.upsert({
        thread_key: 'meego:r11_multi_push',
        type: 'ready',
        channel: 'decide',
        lines: ['多 Push URL 冲突校验'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: worktreeDir,
                  repo_path: parentRepoDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const multiPushRes = await executor.execute({
        thread_key: cMultiPush.thread_key,
        choice: 'pr',
        payload_sha: cMultiPush.payload_sha,
      });
      assert.equal(multiPushRes.outcome, 'unknown');
      assert.equal(pushCalls, 0, 'Conflicting second push URL MUST fail BEFORE pushRefspec!');
      assert.ok(
        calls.some(
          (c) =>
            c.cmd === 'git' &&
            c.args.includes('get-url') &&
            c.args.includes('--push') &&
            c.args.includes('--all'),
        ),
        'Must query `git remote get-url --push --all origin`!',
      );

      // Probe 2 (R4-08a): Unreadable worktree origin with readable parent `repo_path` -> MUST fail BEFORE push (NO parent fallback)!
      worktreeFetchOut = null;
      worktreePushOut = null;
      const cNoFallback = await cards.upsert({
        thread_key: 'meego:r11_no_parent_fallback',
        type: 'ready',
        channel: 'decide',
        lines: ['禁止回退父仓库 Origin'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: worktreeDir,
                  repo_path: parentRepoDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const noFallbackRes = await executor.execute({
        thread_key: cNoFallback.thread_key,
        choice: 'pr',
        payload_sha: cNoFallback.payload_sha,
      });
      assert.equal(noFallbackRes.outcome, 'unknown');
      assert.equal(pushCalls, 0, 'Unreadable worktree origin MUST NOT fall back to parent repo_path!');

      // Probe 3 (R4-08b): GHE top-level REST `url` (`/api/v3/repos/acme/shop/pulls/7`) + browser `html_url` SUCCEEDS and passes browser URL to `pr_ready`!
      worktreeFetchOut = 'https://ghe.corp/acme/shop.git\n';
      worktreePushOut = 'https://ghe.corp/acme/shop.git\n';
      prViewPayload = {
        number: 7,
        url: 'https://ghe.corp/api/v3/repos/acme/shop/pulls/7',
        html_url: 'https://ghe.corp/acme/shop/pull/7',
        head: {
          ref: 'fix',
          sha: 'aabbccdd1122',
          repo: {
            html_url: 'https://ghe.corp/acme/shop',
            url: 'https://ghe.corp/api/v3/repos/acme/shop',
            clone_url: 'https://ghe.corp/acme/shop.git',
            ssh_url: 'git@ghe.corp:acme/shop.git',
            full_name: 'acme/shop',
          },
        },
        base: {
          ref: 'main',
          repo: {
            html_url: 'https://ghe.corp/acme/shop',
            url: 'https://ghe.corp/api/v3/repos/acme/shop',
            full_name: 'acme/shop',
          },
        },
      };
      const cGheTopUrl = await cards.upsert({
        thread_key: 'meego:r11_ghe_top_rest',
        type: 'ready',
        channel: 'decide',
        lines: ['GHE 顶层 REST URL 兼容'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const gheTopRes = await executor.execute({
        thread_key: cGheTopUrl.thread_key,
        choice: 'pr',
        payload_sha: cGheTopUrl.payload_sha,
      });
      assert.equal(
        gheTopRes.ok,
        true,
        `GHE top-level REST url + html_url MUST succeed, got: ${JSON.stringify(gheTopRes)}`,
      );
      const readyGheCall = calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).pop()!;
      assert.ok(
        readyGheCall.args.includes('https://ghe.corp/acme/shop/pull/7'),
        `pr_ready MUST use browser html_url instead of API url, got: ${JSON.stringify(readyGheCall.args)}`,
      );

      // Probe 4 (R4-08b): Real `repos/` namespace (`https://forge.example/repos/acme/shop`) MUST NOT be stripped!
      worktreeFetchOut = 'https://forge.example/repos/acme/shop.git\n';
      worktreePushOut = 'https://forge.example/repos/acme/shop.git\n';
      prViewPayload = {
        number: 7,
        url: 'https://forge.example/repos/acme/shop/pull/7',
        headRefName: 'fix',
        headRefOid: 'aabbccdd1122',
        baseRefName: 'main',
        headRepository: {
          url: 'https://forge.example/repos/acme/shop',
          path_with_namespace: 'repos/acme/shop',
        },
      };
      const cReposNs = await cards.upsert({
        thread_key: 'meego:r11_repos_namespace',
        type: 'ready',
        channel: 'decide',
        lines: ['真实 repos 命名空间保留'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const reposNsRes = await executor.execute({
        thread_key: cReposNs.thread_key,
        choice: 'pr',
        payload_sha: cReposNs.payload_sha,
      });
      assert.equal(
        reposNsRes.ok,
        true,
        `Real repos/acme/shop namespace on forge.example MUST NOT be stripped, got: ${JSON.stringify(reposNsRes)}`,
      );

      // Probe 5 (R4-08c): `head.repo.clone_url` pointing to `fork/shop` while `html_url` points to `acme/shop` -> REJECTED!
      worktreeFetchOut = 'https://github.com/acme/shop.git\n';
      worktreePushOut = 'https://github.com/acme/shop.git\n';
      prViewPayload = {
        number: 7,
        html_url: 'https://github.com/acme/shop/pull/7',
        head: {
          ref: 'fix',
          sha: 'aabbccdd1122',
          repo: {
            html_url: 'https://github.com/acme/shop',
            clone_url: 'https://github.com/fork/shop.git',
            full_name: 'acme/shop',
          },
        },
        base: {
          ref: 'main',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
      };
      const readyBeforeClone = calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length;
      const cCloneConflict = await cards.upsert({
        thread_key: 'meego:r11_clone_url_conflict',
        type: 'ready',
        channel: 'decide',
        lines: ['clone_url 冲突校验'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const cloneConflictRes = await executor.execute({
        thread_key: cCloneConflict.thread_key,
        choice: 'pr',
        payload_sha: cCloneConflict.payload_sha,
      });
      assert.equal(cloneConflictRes.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, readyBeforeClone);

      // Probe 6 (R4-08c): Conflicting `headRefOid` vs REST `head.sha` -> REJECTED!
      prViewPayload = {
        number: 7,
        html_url: 'https://github.com/acme/shop/pull/7',
        headRefOid: 'aabbccdd1122',
        headRefName: 'fix',
        baseRefName: 'main',
        head: {
          ref: 'fix',
          sha: 'deadbeef9999',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
        base: {
          ref: 'main',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
      };
      const cShaConflict = await cards.upsert({
        thread_key: 'meego:r11_sha_alias_conflict',
        type: 'ready',
        channel: 'decide',
        lines: ['SHA 别名冲突校验'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const shaConflictRes = await executor.execute({
        thread_key: cShaConflict.thread_key,
        choice: 'pr',
        payload_sha: cShaConflict.payload_sha,
      });
      assert.equal(shaConflictRes.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, readyBeforeClone);
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 12 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-08a (real Git subdirectory without own .git fails closed via --show-toplevel BEFORE push), R4-08b (svn_url mismatch, unparseable 1-segment clone_url, head.label branch/owner conflict, and conflicting PR number aliases fail closed), and R4-08c (API-only readback preserves browser URL and NEVER passes REST API URL to gh pr view/ready)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r12-core-'));
    const realParentRepo = join(tmpDir, 'real-parent-repo');
    const ordinarySubdir = join(realParentRepo, 'sub-no-git');
    const mockWorktreeDir = join(tmpDir, 'mock-worktree');
    mkdirSync(ordinarySubdir, { recursive: true });
    mkdirSync(mockWorktreeDir, { recursive: true });

    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    };
    const initRes = spawnSync('git', ['init'], {
      cwd: realParentRepo,
      encoding: 'utf8',
      env: gitEnv,
    });
    assert.equal(initRes.status, 0, `git init failed: ${initRes.stderr}`);
    const remoteRes = spawnSync(
      'git',
      ['remote', 'add', 'origin', 'https://github.com/acme/shop.git'],
      { cwd: realParentRepo, encoding: 'utf8', env: gitEnv },
    );
    assert.equal(remoteRes.status, 0, `git remote add failed: ${remoteRes.stderr}`);

    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-28T05:00:00+08:00').getTime();

    let prViewPayload: Record<string, unknown> = {};
    const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const runner: CommandRunner = {
      async run(cmd, args, opts) {
        calls.push({ cmd, args: [...args], cwd: opts?.cwd });
        if (cmd === 'git') {
          if (opts?.cwd && opts.cwd.startsWith(realParentRepo)) {
            const realGit = spawnSync('git', args, {
              cwd: opts.cwd,
              encoding: 'utf8',
              env: gitEnv,
            });
            return {
              code: realGit.status ?? 1,
              stdout: realGit.stdout ?? '',
              stderr: realGit.stderr ?? '',
            };
          }
          if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
            return { code: 0, stdout: `${opts?.cwd ?? mockWorktreeDir}\n`, stderr: '' };
          }
          if (args[0] === 'remote' && args[1] === 'get-url') {
            return { code: 0, stdout: 'https://github.com/acme/shop.git\n', stderr: '' };
          }
        }
        if (cmd === 'gh' && args.includes('view')) {
          return { code: 0, stdout: JSON.stringify(prViewPayload), stderr: '' };
        }
        if (cmd === 'gh' && args.includes('ready')) {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    };

    let pushCalls = 0;
    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const origPush = wt.pushRefspec!;
    wt.pushRefspec = async (wtPath, sha, branch) => {
      pushCalls += 1;
      return origPush(wtPath, sha, branch);
    };

    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: makeSampleRepos(),
      runner,
      worktree: wt,
      now: () => fixedNow,
    });

    try {
      // Probe 1 (R4-08a): Real Git repository enclosing an ordinary subdirectory (no .git inside)
      // MUST fail closed via `git rev-parse --show-toplevel` BEFORE pushRefspec (`pushCalls === 0`)!
      const cSubdir = await cards.upsert({
        thread_key: 'meego:r12_subdir_not_git_root',
        type: 'ready',
        channel: 'decide',
        lines: ['非 Git 根目录子目录校验'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: ordinarySubdir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const subdirRes = await executor.execute({
        thread_key: cSubdir.thread_key,
        choice: 'pr',
        payload_sha: cSubdir.payload_sha,
      });
      assert.equal(subdirRes.outcome, 'unknown');
      assert.equal(pushCalls, 0, 'Ordinary subdirectory inside enclosing Git repo MUST fail BEFORE pushRefspec!');
      assert.ok(
        calls.some(
          (c) =>
            c.cmd === 'git' &&
            c.args[0] === 'rev-parse' &&
            c.args[1] === '--show-toplevel' &&
            c.cwd === ordinarySubdir,
        ),
        'Must check `git rev-parse --show-toplevel` in worktree_path!',
      );

      // Probe 2 (R4-08b): Contradictory `head.repo.svn_url` alongside matching `html_url` -> REJECTED!
      prViewPayload = {
        number: 7,
        html_url: 'https://github.com/acme/shop/pull/7',
        head: {
          ref: 'fix',
          sha: 'aabbccdd1122',
          repo: {
            html_url: 'https://github.com/acme/shop',
            svn_url: 'https://github.com/fork/shop',
            full_name: 'acme/shop',
          },
        },
        base: {
          ref: 'main',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
      };
      const readyBeforeProbes = calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length;
      const cSvnConflict = await cards.upsert({
        thread_key: 'meego:r12_svn_url_conflict',
        type: 'ready',
        channel: 'decide',
        lines: ['svn_url 冲突校验'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: mockWorktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const svnRes = await executor.execute({
        thread_key: cSvnConflict.thread_key,
        choice: 'pr',
        payload_sha: cSvnConflict.payload_sha,
      });
      assert.equal(svnRes.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, readyBeforeProbes);

      // Probe 3 (R4-08b): Unparseable 1-segment `head.repo.clone_url` -> REJECTED (never silently discarded)!
      prViewPayload = {
        number: 7,
        html_url: 'https://github.com/acme/shop/pull/7',
        head: {
          ref: 'fix',
          sha: 'aabbccdd1122',
          repo: {
            html_url: 'https://github.com/acme/shop',
            clone_url: 'https://other.host/single-segment',
            full_name: 'acme/shop',
          },
        },
        base: {
          ref: 'main',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
      };
      const cBadClone = await cards.upsert({
        thread_key: 'meego:r12_unparseable_clone_url',
        type: 'ready',
        channel: 'decide',
        lines: ['非法 clone_url 校验'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: mockWorktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const badCloneRes = await executor.execute({
        thread_key: cBadClone.thread_key,
        choice: 'pr',
        payload_sha: cBadClone.payload_sha,
      });
      assert.equal(badCloneRes.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, readyBeforeProbes);

      // Probe 4 (R4-08b): Contradictory `head.label` (branch mismatch `fork:other` AND owner mismatch `fork:fix`) -> REJECTED!
      for (const [suffix, badLabel] of [
        ['branch', 'acme:other'],
        ['owner', 'fork:fix'],
        ['both', 'fork:other'],
      ] as const) {
        prViewPayload = {
          number: 7,
          html_url: 'https://github.com/acme/shop/pull/7',
          head: {
            ref: 'fix',
            label: badLabel,
            sha: 'aabbccdd1122',
            repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
          },
          base: {
            ref: 'main',
            label: 'acme:main',
            repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
          },
        };
        const cLabel = await cards.upsert({
          thread_key: `meego:r12_head_label_${suffix}`,
          type: 'ready',
          channel: 'decide',
          lines: [`head.label 冲突 (${suffix})`],
          buttons: [
            {
              id: 'pr',
              label: '发 PR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    pr_id: '7',
                    worktree_path: mockWorktreeDir,
                    branch: 'fix',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const labelRes = await executor.execute({
          thread_key: cLabel.thread_key,
          choice: 'pr',
          payload_sha: cLabel.payload_sha,
        });
        assert.equal(labelRes.outcome, 'unknown', `head.label=${badLabel} MUST fail closed!`);
        assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, readyBeforeProbes);
      }

      // Probe 5 (R4-08b): Conflicting PR number aliases `{ number: 7, pr_number: 11 }` -> REJECTED!
      prViewPayload = {
        number: 7,
        pr_number: 11,
        html_url: 'https://github.com/acme/shop/pull/7',
        head: {
          ref: 'fix',
          label: 'acme:fix',
          sha: 'aabbccdd1122',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
        base: {
          ref: 'main',
          label: 'acme:main',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
      };
      const cNumConflict = await cards.upsert({
        thread_key: 'meego:r12_pr_number_alias_conflict',
        type: 'ready',
        channel: 'decide',
        lines: ['PR 号别名冲突校验'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: mockWorktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const numConflictRes = await executor.execute({
        thread_key: cNumConflict.thread_key,
        choice: 'pr',
        payload_sha: cNumConflict.payload_sha,
      });
      assert.equal(numConflictRes.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, readyBeforeProbes);

      // Probe 6a (R4-08c): API-only readback (`url: https://api.github.com/repos/acme/shop/pulls/7`, no `html_url`)
      // MUST preserve verified browser URL from input and pass browser URL (NEVER API URL) to `gh pr ready`!
      prViewPayload = {
        number: 7,
        url: 'https://api.github.com/repos/acme/shop/pulls/7',
        head: {
          ref: 'fix',
          label: 'acme:fix',
          sha: 'aabbccdd1122',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
        base: {
          ref: 'main',
          label: 'acme:main',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
      };
      const cPreserveBrowser = await cards.upsert({
        thread_key: 'meego:r12_api_readback_preserves_browser_url',
        type: 'ready',
        channel: 'decide',
        lines: ['API Readback 保留浏览器 URL'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  pr_url: 'https://github.com/acme/shop/pull/7',
                  worktree_path: mockWorktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const preserveRes = await executor.execute({
        thread_key: cPreserveBrowser.thread_key,
        choice: 'pr',
        payload_sha: cPreserveBrowser.payload_sha,
      });
      assert.equal(preserveRes.outcome, 'ok');
      const readyPreserveCall = calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).at(-1);
      assert.ok(readyPreserveCall, 'gh pr ready must be called');
      assert.ok(
        readyPreserveCall.args.includes('https://github.com/acme/shop/pull/7'),
        `Expected preserved browser URL in gh pr ready, got: ${readyPreserveCall.args.join(' ')}`,
      );
      assert.ok(
        !readyPreserveCall.args.some((a) => a.includes('api.github.com')),
        `gh pr ready MUST NEVER receive REST API URL: ${readyPreserveCall.args.join(' ')}`,
      );

      // Probe 6b (R4-08c): Bare `pr_id: '7'` (no browser URL) + API-only readback -> `gh pr ready` receives `'7'` + `--repo github.com/acme/shop`, NEVER the API URL!
      const cApiOnlyBare = await cards.upsert({
        thread_key: 'meego:r12_api_readback_bare_pr_id',
        type: 'ready',
        channel: 'decide',
        lines: ['API Readback 裸 PR ID 降级 --repo'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: mockWorktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const apiOnlyBareRes = await executor.execute({
        thread_key: cApiOnlyBare.thread_key,
        choice: 'pr',
        payload_sha: cApiOnlyBare.payload_sha,
      });
      assert.equal(apiOnlyBareRes.outcome, 'ok');
      const readyBareCall = calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).at(-1);
      assert.ok(readyBareCall, 'gh pr ready must be called');
      assert.ok(
        readyBareCall.args.includes('7') &&
          readyBareCall.args.includes('--repo') &&
          readyBareCall.args.includes('github.com/acme/shop'),
        `Expected numeric pr_id + --repo github.com/acme/shop, got: ${readyBareCall.args.join(' ')}`,
      );
      assert.ok(
        !readyBareCall.args.some((a) => a.includes('api.github.com')),
        `gh pr ready MUST NEVER receive REST API URL: ${readyBareCall.args.join(' ')}`,
      );

      // Probe 6c (R4-08c): Pre-supplied API URL -> BOTH `gh pr view` AND `gh pr ready` MUST use `'7'` + `--repo github.com/acme/shop`, NEVER the API URL!
      const viewCallsBefore6c = calls.filter((c) => c.cmd === 'gh' && c.args.includes('view')).length;
      const cSuppliedApiUrl = await cards.upsert({
        thread_key: 'meego:r12_supplied_api_url_sanitized',
        type: 'ready',
        channel: 'decide',
        lines: ['入参 API URL 清洗校验'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  pr_url: 'https://api.github.com/repos/acme/shop/pulls/7',
                  worktree_path: mockWorktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const suppliedApiRes = await executor.execute({
        thread_key: cSuppliedApiUrl.thread_key,
        choice: 'pr',
        payload_sha: cSuppliedApiUrl.payload_sha,
      });
      assert.equal(suppliedApiRes.outcome, 'ok');
      const viewCall6c = calls.filter((c) => c.cmd === 'gh' && c.args.includes('view')).slice(viewCallsBefore6c).at(-1);
      const readyCall6c = calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).at(-1);
      assert.ok(viewCall6c && !viewCall6c.args.some((a) => a.includes('api.github.com')), 'gh pr view MUST NOT receive REST API URL!');
      assert.ok(viewCall6c.args.includes('--repo') && viewCall6c.args.includes('github.com/acme/shop'), 'gh pr view must use --repo when only API URL is supplied');
      assert.ok(readyCall6c && !readyCall6c.args.some((a) => a.includes('api.github.com')), 'gh pr ready MUST NOT receive REST API URL!');
      assert.ok(readyCall6c.args.includes('--repo') && readyCall6c.args.includes('github.com/acme/shop'), 'gh pr ready must use --repo when only API URL is supplied');
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 13 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-08a (supplied fork browser URL and fork API URL fail closed BEFORE push/view/ready), R4-08b (base.label owner mismatch without base.repo object, array-valued head.repo.clone_url, and outer number vs nested data.number fail closed), and R4-08c (custom pr-adapter ready --url {{pr_url}} receives full verified API URL instead of bare "7")', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r13-core-'));
    const worktreeDir = join(tmpDir, 'worktree');
    mkdirSync(worktreeDir, { recursive: true });
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-28T05:30:00+08:00').getTime();

    let prViewPayload: Record<string, unknown> = {
      number: 7,
      url: 'https://api.github.com/repos/acme/shop/pulls/7',
      head: {
        ref: 'fix',
        label: 'acme:fix',
        sha: 'aabbccdd1122',
        repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
      },
      base: {
        ref: 'main',
        label: 'acme:main',
        repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
      },
    };
    const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const runner: CommandRunner = {
      async run(cmd, args, opts) {
        calls.push({ cmd, args: [...args], cwd: opts?.cwd });
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { code: 0, stdout: `${opts?.cwd ?? worktreeDir}\n`, stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
          return { code: 0, stdout: 'https://github.com/acme/shop.git\n', stderr: '' };
        }
        if (cmd === 'gh' && args.includes('view')) {
          return { code: 0, stdout: JSON.stringify(prViewPayload), stderr: '' };
        }
        if (cmd === 'gh' && args.includes('ready')) {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'create') {
          return {
            code: 0,
            stdout: JSON.stringify({
              number: 7,
              url: 'https://api.github.com/repos/acme/shop/pulls/7',
            }),
            stderr: '',
          };
        }
        if (cmd === 'pr-adapter' && args[0] === 'ready') {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    };

    let pushCalls = 0;
    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const origPush = wt.pushRefspec!;
    wt.pushRefspec = async (wtPath, sha, branch) => {
      pushCalls += 1;
      return origPush(wtPath, sha, branch);
    };

    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: makeSampleRepos(),
      runner,
      worktree: wt,
      now: () => fixedNow,
    });

    try {
      // Probe 1 (R4-08a): Supplied fork browser URL (`github.com/fork/shop/pull/7`) against origin `acme/shop`
      // MUST fail closed BEFORE push, view, and ready!
      const cForkBrowser = await cards.upsert({
        thread_key: 'meego:r13_fork_browser_url',
        type: 'ready',
        channel: 'decide',
        lines: ['禁止 fork 浏览器 URL 绕过'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  pr_url: 'https://github.com/fork/shop/pull/7',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const forkBrowserRes = await executor.execute({
        thread_key: cForkBrowser.thread_key,
        choice: 'pr',
        payload_sha: cForkBrowser.payload_sha,
      });
      assert.equal(forkBrowserRes.outcome, 'unknown');
      assert.equal(pushCalls, 0, 'Fork browser URL MUST fail BEFORE pushRefspec!');
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('view')).length, 0);
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, 0);

      // Probe 2 (R4-08a): Supplied fork API URL (`api.github.com/repos/fork/shop/pulls/7`) against origin `acme/shop`
      // MUST fail closed BEFORE push, view, and ready (NEVER silently rewritten to `7 --repo github.com/acme/shop`)!
      const cForkApi = await cards.upsert({
        thread_key: 'meego:r13_fork_api_url',
        type: 'ready',
        channel: 'decide',
        lines: ['禁止 fork API URL 绕过'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  pr_url: 'https://api.github.com/repos/fork/shop/pulls/7',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const forkApiRes = await executor.execute({
        thread_key: cForkApi.thread_key,
        choice: 'pr',
        payload_sha: cForkApi.payload_sha,
      });
      assert.equal(forkApiRes.outcome, 'unknown');
      assert.equal(pushCalls, 0, 'Fork API URL MUST fail BEFORE pushRefspec!');
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('view')).length, 0);
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, 0);

      // Probe 2b (R4-08a): Supplied `pr_id` containing a fork URL -> ALSO rejected before push!
      const cForkPrIdUrl = await cards.upsert({
        thread_key: 'meego:r13_fork_pr_id_url',
        type: 'ready',
        channel: 'decide',
        lines: ['禁止 pr_id 携带 fork URL'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: 'https://github.com/fork/shop/pull/7',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const forkPrIdRes = await executor.execute({
        thread_key: cForkPrIdUrl.thread_key,
        choice: 'pr',
        payload_sha: cForkPrIdUrl.payload_sha,
      });
      assert.equal(forkPrIdRes.outcome, 'unknown');
      assert.equal(pushCalls, 0);

      // Probe 3 (R4-08b): `base.label: "fork:main"` with NO `base.repo` object (base repo established solely by PR URL) -> REJECTED!
      prViewPayload = {
        number: 7,
        url: 'https://github.com/acme/shop/pull/7',
        head: {
          ref: 'fix',
          label: 'acme:fix',
          sha: 'aabbccdd1122',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
        base: {
          ref: 'main',
          label: 'fork:main',
        },
      };
      const cBaseLabelNoRepo = await cards.upsert({
        thread_key: 'meego:r13_base_label_without_repo_obj',
        type: 'ready',
        channel: 'decide',
        lines: ['无 base.repo 时仍校验 base.label 属主'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const baseLabelRes = await executor.execute({
        thread_key: cBaseLabelNoRepo.thread_key,
        choice: 'pr',
        payload_sha: cBaseLabelNoRepo.payload_sha,
      });
      assert.equal(baseLabelRes.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, 0);

      // Probe 4 (R4-08b): Array-valued `head.repo.clone_url` -> REJECTED as malformed non-string!
      prViewPayload = {
        number: 7,
        url: 'https://github.com/acme/shop/pull/7',
        head: {
          ref: 'fix',
          label: 'acme:fix',
          sha: 'aabbccdd1122',
          repo: {
            html_url: 'https://github.com/acme/shop',
            clone_url: ['https://github.com/fork/shop.git'],
            full_name: 'acme/shop',
          },
        },
        base: {
          ref: 'main',
          label: 'acme:main',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
      };
      const cArrayCloneUrl = await cards.upsert({
        thread_key: 'meego:r13_array_clone_url',
        type: 'ready',
        channel: 'decide',
        lines: ['数组类型 clone_url 拒绝校验'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const arrayCloneRes = await executor.execute({
        thread_key: cArrayCloneUrl.thread_key,
        choice: 'pr',
        payload_sha: cArrayCloneUrl.payload_sha,
      });
      assert.equal(arrayCloneRes.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, 0);

      // Probe 5 (R4-08b): Outer `number: 7` with nested `data: { number: 11 }` -> REJECTED!
      prViewPayload = {
        number: 7,
        data: { number: 11 },
        url: 'https://github.com/acme/shop/pull/7',
        head: {
          ref: 'fix',
          label: 'acme:fix',
          sha: 'aabbccdd1122',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
        base: {
          ref: 'main',
          label: 'acme:main',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
      };
      const cNestedNumber = await cards.upsert({
        thread_key: 'meego:r13_nested_data_number_conflict',
        type: 'ready',
        channel: 'decide',
        lines: ['嵌套 data.number 冲突拒绝校验'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const nestedNumRes = await executor.execute({
        thread_key: cNestedNumber.thread_key,
        choice: 'pr',
        payload_sha: cNestedNumber.payload_sha,
      });
      assert.equal(nestedNumRes.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, 0);

      // Probe 6 (R4-08c): Custom non-`gh` template `pr-adapter ready --url {{pr_url}}` with API-only
      // creation receipt + matching API-only readback MUST receive the full verified API URL (NOT "7")!
      const customRepos = makeSampleRepos();
      customRepos.defaults.pr_create = 'pr-adapter create --title {{title}} --body-file {{body_file}}';
      customRepos.defaults.pr_ready = 'pr-adapter ready --url {{pr_url}}';
      const customExecutor = new ActionExecutor({
        db,
        cards,
        bus,
        triggers,
        repos: customRepos,
        runner,
        worktree: wt,
        now: () => fixedNow,
        verifyCreatedPr: async () => ({
          number: 7,
          url: 'https://api.github.com/repos/acme/shop/pulls/7',
          head: {
            ref: 'fix',
            label: 'acme:fix',
            sha: 'aabbccdd1122',
            repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
          },
          base: {
            ref: 'main',
            label: 'acme:main',
            repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
          },
        }),
      });
      const cCustomReady = await cards.upsert({
        thread_key: 'meego:r13_custom_pr_ready_preserves_api_url',
        type: 'ready',
        channel: 'decide',
        lines: ['自定义 pr_ready 保留 API URL'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const customReadyRes = await customExecutor.execute({
        thread_key: cCustomReady.thread_key,
        choice: 'pr',
        payload_sha: cCustomReady.payload_sha,
      });
      assert.equal(customReadyRes.outcome, 'ok');
      const adapterReadyCall = calls.find((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready');
      assert.ok(adapterReadyCall, 'pr-adapter ready must be invoked');
      assert.deepEqual(
        adapterReadyCall.args,
        ['ready', '--url', 'https://api.github.com/repos/acme/shop/pulls/7'],
        `Custom pr_ready MUST preserve full verified API URL, got: ${adapterReadyCall.args.join(' ')}`,
      );
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 14 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-08a (1-segment browser html_url + valid API url rejected; baseRepositoryOwner.login="fork" without base.repo rejected), R4-08b (conflicting outer pr_id="PR-A" vs data.pr_id="PR-B" rejected; supplied "PR-A" vs readback pr_id="PR-B" rejected), and R4-08c (number-only PR 7 with custom pr-adapter ready --url {{pr_url}} passes ["ready","--url","7"] instead of empty string)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r14-core-'));
    const worktreeDir = join(tmpDir, 'worktree');
    mkdirSync(worktreeDir, { recursive: true });
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-28T05:45:00+08:00').getTime();

    let prViewPayload: Record<string, unknown> = {};
    let adapterCreateStdout = '';
    const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const runner: CommandRunner = {
      async run(cmd, args, opts) {
        calls.push({ cmd, args: [...args], cwd: opts?.cwd });
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { code: 0, stdout: `${opts?.cwd ?? worktreeDir}\n`, stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
          return { code: 0, stdout: 'https://github.com/acme/shop.git\n', stderr: '' };
        }
        if (cmd === 'gh' && args.includes('view')) {
          return { code: 0, stdout: JSON.stringify(prViewPayload), stderr: '' };
        }
        if (cmd === 'gh' && args.includes('ready')) {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'create') {
          return { code: 0, stdout: adapterCreateStdout, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'ready') {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    };

    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: makeSampleRepos(),
      runner,
      worktree: wt,
      now: () => fixedNow,
    });

    try {
      // Probe 1 (R4-08a): 1-segment browser `html_url: "https://github.com/shop/pull/7"` alongside
      // valid API `url: "https://api.github.com/repos/acme/shop/pulls/7"` MUST fail closed (0 ready calls)!
      prViewPayload = {
        number: 7,
        url: 'https://api.github.com/repos/acme/shop/pulls/7',
        html_url: 'https://github.com/shop/pull/7',
        head: {
          ref: 'fix',
          label: 'acme:fix',
          sha: 'aabbccdd1122',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
        base: {
          ref: 'main',
          label: 'acme:main',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
      };
      const cOneSegBrowser = await cards.upsert({
        thread_key: 'meego:r14_one_segment_browser_url',
        type: 'ready',
        channel: 'decide',
        lines: ['拒绝单段路径浏览器 PR URL'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const oneSegRes = await executor.execute({
        thread_key: cOneSegBrowser.thread_key,
        choice: 'pr',
        payload_sha: cOneSegBrowser.payload_sha,
      });
      assert.equal(oneSegRes.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, 0);

      // Probe 2 (R4-08a): `acme/shop` PR URL + `baseRepositoryOwner.login: "fork"` with NO `base.repo` object -> REJECTED!
      prViewPayload = {
        number: 7,
        url: 'https://github.com/acme/shop/pull/7',
        baseRepositoryOwner: { login: 'fork' },
        head: {
          ref: 'fix',
          label: 'acme:fix',
          sha: 'aabbccdd1122',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
        base: {
          ref: 'main',
        },
      };
      const cBaseOwnerNoRepo = await cards.upsert({
        thread_key: 'meego:r14_base_repo_owner_without_base_repo',
        type: 'ready',
        channel: 'decide',
        lines: ['无 base.repo 时校验 baseRepositoryOwner'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const baseOwnerRes = await executor.execute({
        thread_key: cBaseOwnerNoRepo.thread_key,
        choice: 'pr',
        payload_sha: cBaseOwnerNoRepo.payload_sha,
      });
      assert.equal(baseOwnerRes.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'gh' && c.args.includes('ready')).length, 0);

      // Probe 3 (R4-08b): Creation receipt with outer `pr_id: "PR-A"` and `data: { pr_id: "PR-B" }` -> REJECTED (0 adapter ready calls)!
      const customIdRepos = makeSampleRepos();
      customIdRepos.defaults.pr_create = 'pr-adapter create --title {{title}} --body-file {{body_file}}';
      customIdRepos.defaults.pr_ready = 'pr-adapter ready --id {{pr_id}}';
      let customReadbackPayload: Record<string, unknown> = {
        pr_id: 'PR-A',
        head: {
          ref: 'fix',
          label: 'acme:fix',
          sha: 'aabbccdd1122',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
        base: {
          ref: 'main',
          label: 'acme:main',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
      };
      const customIdExecutor = new ActionExecutor({
        db,
        cards,
        bus,
        triggers,
        repos: customIdRepos,
        runner,
        worktree: wt,
        now: () => fixedNow,
        verifyCreatedPr: async () => customReadbackPayload,
      });
      adapterCreateStdout = JSON.stringify({
        pr_id: 'PR-A',
        data: { pr_id: 'PR-B' },
        head: {
          ref: 'fix',
          label: 'acme:fix',
          sha: 'aabbccdd1122',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
        base: {
          ref: 'main',
          label: 'acme:main',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
      });
      const cOpaqueCreateConflict = await cards.upsert({
        thread_key: 'meego:r14_opaque_pr_id_nested_conflict',
        type: 'ready',
        channel: 'decide',
        lines: ['嵌套 opaque pr_id 冲突拒绝'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const opaqueCreateRes = await customIdExecutor.execute({
        thread_key: cOpaqueCreateConflict.thread_key,
        choice: 'pr',
        payload_sha: cOpaqueCreateConflict.payload_sha,
      });
      assert.equal(opaqueCreateRes.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length, 0);

      // Probe 4 (R4-08b): Supplied opaque `pr_id: "PR-A"` vs readback `pr_id: "PR-B"` -> REJECTED (0 adapter ready calls)!
      customReadbackPayload = {
        pr_id: 'PR-B',
        head: {
          ref: 'fix',
          label: 'acme:fix',
          sha: 'aabbccdd1122',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
        base: {
          ref: 'main',
          label: 'acme:main',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
      };
      const cOpaqueReadbackConflict = await cards.upsert({
        thread_key: 'meego:r14_opaque_pr_id_readback_mismatch',
        type: 'ready',
        channel: 'decide',
        lines: ['Readback opaque pr_id 不一致拒绝'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: 'PR-A',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const opaqueReadbackRes = await customIdExecutor.execute({
        thread_key: cOpaqueReadbackConflict.thread_key,
        choice: 'pr',
        payload_sha: cOpaqueReadbackConflict.payload_sha,
      });
      assert.equal(opaqueReadbackRes.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length, 0);

      // Probe 5 (R4-08c): Number-only verified PR `7` (NO URL) with custom `pr-adapter ready --url {{pr_url}}`
      // MUST pass `["ready", "--url", "7"]` instead of `["ready", "--url", ""]`!
      const customUrlRepos = makeSampleRepos();
      customUrlRepos.defaults.pr_create = 'pr-adapter create --title {{title}} --body-file {{body_file}}';
      customUrlRepos.defaults.pr_ready = 'pr-adapter ready --url {{pr_url}}';
      const customUrlExecutor = new ActionExecutor({
        db,
        cards,
        bus,
        triggers,
        repos: customUrlRepos,
        runner,
        worktree: wt,
        now: () => fixedNow,
        verifyCreatedPr: async () => ({
          number: 7,
          head: {
            ref: 'fix',
            label: 'acme:fix',
            sha: 'aabbccdd1122',
            repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
          },
          base: {
            ref: 'main',
            label: 'acme:main',
            repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
          },
        }),
      });
      adapterCreateStdout = JSON.stringify({
        pr_number: 7,
        head: {
          ref: 'fix',
          label: 'acme:fix',
          sha: 'aabbccdd1122',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
        base: {
          ref: 'main',
          label: 'acme:main',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
      });
      const cNumberOnlyCustomReady = await cards.upsert({
        thread_key: 'meego:r14_custom_ready_number_only_fallback',
        type: 'ready',
        channel: 'decide',
        lines: ['无 URL 纯编号自定义 pr_ready 回退 prId'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const numOnlyRes = await customUrlExecutor.execute({
        thread_key: cNumberOnlyCustomReady.thread_key,
        choice: 'pr',
        payload_sha: cNumberOnlyCustomReady.payload_sha,
      });
      assert.equal(numOnlyRes.outcome, 'ok');
      const readyCall = calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').at(-1);
      assert.ok(readyCall, 'pr-adapter ready must be called');
      assert.deepEqual(
        readyCall.args,
        ['ready', '--url', '7'],
        `Number-only receipt with custom {{pr_url}} template MUST fall back to "7", got: ${JSON.stringify(readyCall.args)}`,
      );
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 15 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-08a (opaque PR-A readback still rejects number=7 vs /pull/8 AND supplied /pull/8 vs readback number=7) and R4-08b (GitLab global merge_request_id=813 + project-local merge_request_iid=7 succeeds with pr_id="7", while merge_request_id=813 alone without iid/url fails closed as unknown)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r15-core-'));
    const worktreeDir = join(tmpDir, 'worktree');
    mkdirSync(worktreeDir, { recursive: true });
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-28T06:00:00+08:00').getTime();

    let originUrl = 'https://github.com/acme/shop.git';
    let adapterCreateStdout = '';
    let readbackPayload: Record<string, unknown> = {};
    const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const runner: CommandRunner = {
      async run(cmd, args, opts) {
        calls.push({ cmd, args: [...args], cwd: opts?.cwd });
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { code: 0, stdout: `${opts?.cwd ?? worktreeDir}\n`, stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
          return { code: 0, stdout: `${originUrl}\n`, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'create') {
          return { code: 0, stdout: adapterCreateStdout, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'ready') {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    };

    const customRepos = makeSampleRepos();
    customRepos.defaults.pr_create = 'pr-adapter create --title {{title}} --body-file {{body_file}}';
    customRepos.defaults.pr_ready = 'pr-adapter ready --url {{pr_url}}';

    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: customRepos,
      runner,
      worktree: wt,
      now: () => fixedNow,
      verifyCreatedPr: async () => readbackPayload,
    });

    try {
      // Probe 1 (R4-08a): Supplied opaque `pr_id: "PR-A"` + readback `{ pr_id: "PR-A", number: 7, html_url: ".../pull/8" }`
      // MUST fail closed as `unknown` with 0 ready calls!
      readbackPayload = {
        pr_id: 'PR-A',
        number: 7,
        html_url: 'https://github.com/acme/shop/pull/8',
        head: {
          ref: 'fix',
          label: 'acme:fix',
          sha: 'aabbccdd1122',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
        base: {
          ref: 'main',
          label: 'acme:main',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
      };
      const cOpaqueNumUrlMismatch = await cards.upsert({
        thread_key: 'meego:r15_opaque_readback_num_url_mismatch',
        type: 'ready',
        channel: 'decide',
        lines: ['Opaque ID 不掩盖 Readback 编号与 URL 冲突'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: 'PR-A',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const probe1Res = await executor.execute({
        thread_key: cOpaqueNumUrlMismatch.thread_key,
        choice: 'pr',
        payload_sha: cOpaqueNumUrlMismatch.payload_sha,
      });
      assert.equal(probe1Res.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length, 0);

      // Probe 2 (R4-08a): Supplied `pr_id: "PR-A"` + supplied URL `.../pull/8` + readback `{ pr_id: "PR-A", number: 7 }`
      // MUST fail closed as `unknown` with 0 ready calls!
      readbackPayload = {
        pr_id: 'PR-A',
        number: 7,
        head: {
          ref: 'fix',
          label: 'acme:fix',
          sha: 'aabbccdd1122',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
        base: {
          ref: 'main',
          label: 'acme:main',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
      };
      const cOpaqueSuppliedUrlMismatch = await cards.upsert({
        thread_key: 'meego:r15_opaque_supplied_url_num_mismatch',
        type: 'ready',
        channel: 'decide',
        lines: ['Opaque ID 不掩盖入参 URL 与 Readback 编号冲突'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: 'PR-A',
                  pr_url: 'https://github.com/acme/shop/pull/8',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const probe2Res = await executor.execute({
        thread_key: cOpaqueSuppliedUrlMismatch.thread_key,
        choice: 'pr',
        payload_sha: cOpaqueSuppliedUrlMismatch.payload_sha,
      });
      assert.equal(probe2Res.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length, 0);

      // Probe 3 (R4-08b): GitLab `{ merge_request_id: 813, merge_request_iid: 7, web_url: ".../merge_requests/7" }`
      // MUST succeed with `pr_id: "7"` and pass the verified URL (NEVER treating global 813 as conflicting with iid 7)!
      originUrl = 'https://gitlab.example.com/acme/shop.git';
      adapterCreateStdout = JSON.stringify({
        merge_request_id: 813,
        merge_request_iid: 7,
        web_url: 'https://gitlab.example.com/acme/shop/-/merge_requests/7',
        head: {
          ref: 'fix',
          sha: 'aabbccdd1122',
          repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
        },
        base: {
          ref: 'main',
          repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
        },
      });
      const cGitlabValid = await cards.upsert({
        thread_key: 'meego:r15_gitlab_global_mr_id_and_local_iid',
        type: 'ready',
        channel: 'decide',
        lines: ['GitLab 全局 merge_request_id 与项目级 merge_request_iid 共存'],
        buttons: [
          {
            id: 'pr',
            label: '发 MR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const probe3Res = await executor.execute({
        thread_key: cGitlabValid.thread_key,
        choice: 'pr',
        payload_sha: cGitlabValid.payload_sha,
      });
      assert.equal(probe3Res.outcome, 'ok');
      const gitlabReadyCall = calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').at(-1);
      assert.ok(gitlabReadyCall, 'pr-adapter ready must be called for valid GitLab MR');
      assert.deepEqual(gitlabReadyCall.args, [
        'ready',
        '--url',
        'https://gitlab.example.com/acme/shop/-/merge_requests/7',
      ]);

      // Probe 4 (R4-08b): GitLab `{ merge_request_id: 813 }` ALONE (no iid, no URL)
      // MUST fail closed as `unknown` (NEVER passing global database ID "813" to `ready --url`)!
      const readyCountBeforeProbe4 = calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length;
      adapterCreateStdout = JSON.stringify({
        merge_request_id: 813,
        head: {
          ref: 'fix',
          sha: 'aabbccdd1122',
          repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
        },
        base: {
          ref: 'main',
          repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
        },
      });
      const cGitlabGlobalOnly = await cards.upsert({
        thread_key: 'meego:r15_gitlab_global_mr_id_only_rejected',
        type: 'ready',
        channel: 'decide',
        lines: ['拒绝仅含全局 merge_request_id 的无 IID 回执'],
        buttons: [
          {
            id: 'pr',
            label: '发 MR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const probe4Res = await executor.execute({
        thread_key: cGitlabGlobalOnly.thread_key,
        choice: 'pr',
        payload_sha: cGitlabGlobalOnly.payload_sha,
      });
      assert.equal(probe4Res.outcome, 'unknown');
      assert.equal(
        calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length,
        readyCountBeforeProbe4,
        'Global merge_request_id=813 alone MUST NOT invoke ready --url 813!',
      );
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 16 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-08 (supplied PR URL .../pull/8 with opaque PR-A readback lacking number/url fails closed as unknown while pure opaque PR-A without URL and bound PR-A+number=8 succeed; GitLab { merge_request_id: 813, iid: 7 } without URL succeeds with ready --url 7 while bare Issue { id: 900, iid: 7 } and { merge_request_id: 813 } alone fail closed)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r16-core-'));
    const worktreeDir = join(tmpDir, 'worktree');
    mkdirSync(worktreeDir, { recursive: true });
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-28T06:30:00+08:00').getTime();

    let originUrl = 'https://github.com/acme/shop.git';
    let adapterCreateStdout = '';
    let readbackPayload: Record<string, unknown> = {};
    const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const runner: CommandRunner = {
      async run(cmd, args, opts) {
        calls.push({ cmd, args: [...args], cwd: opts?.cwd });
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { code: 0, stdout: `${opts?.cwd ?? worktreeDir}\n`, stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
          return { code: 0, stdout: `${originUrl}\n`, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'create') {
          return { code: 0, stdout: adapterCreateStdout, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'ready') {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    };

    const customRepos = makeSampleRepos();
    customRepos.defaults.pr_create = 'pr-adapter create --title {{title}} --body-file {{body_file}}';
    customRepos.defaults.pr_ready = 'pr-adapter ready --url {{pr_url}}';

    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: customRepos,
      runner,
      worktree: wt,
      now: () => fixedNow,
      verifyCreatedPr: async () => readbackPayload,
    });

    try {
      // Probe 1a (R4-08 P1): Supplied `pr_id: "PR-A"` + supplied URL `https://github.com/acme/shop/pull/8`,
      // readback confirms `pr_id: "PR-A"`, repo, refs, SHA, but returns NO `number` and NO `url` ->
      // MUST fail closed as `unknown` with 0 ready calls (NEVER promote unbound supplied URL)!
      readbackPayload = {
        pr_id: 'PR-A',
        head: {
          ref: 'fix',
          label: 'acme:fix',
          sha: 'aabbccdd1122',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
        base: {
          ref: 'main',
          label: 'acme:main',
          repo: { html_url: 'https://github.com/acme/shop', full_name: 'acme/shop' },
        },
      };
      const cUnboundUrl = await cards.upsert({
        thread_key: 'meego:r16_unbound_supplied_url',
        type: 'ready',
        channel: 'decide',
        lines: ['禁止未绑定 Readback 的入参 PR URL 被放行'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: 'PR-A',
                  pr_url: 'https://github.com/acme/shop/pull/8',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const unboundRes = await executor.execute({
        thread_key: cUnboundUrl.thread_key,
        choice: 'pr',
        payload_sha: cUnboundUrl.payload_sha,
      });
      assert.equal(unboundRes.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length, 0);

      // Probe 1b (positive control): Pure opaque `pr_id: "PR-A"` (NO supplied URL) + readback confirming
      // `pr_id: "PR-A"`, repo, refs, SHA -> MUST STILL succeed and call `ready --url PR-A`!
      const cPureOpaque = await cards.upsert({
        thread_key: 'meego:r16_pure_opaque_without_url',
        type: 'ready',
        channel: 'decide',
        lines: ['无入参 URL 的纯 Opaque PR ID 放行'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: 'PR-A',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const pureOpaqueRes = await executor.execute({
        thread_key: cPureOpaque.thread_key,
        choice: 'pr',
        payload_sha: cPureOpaque.payload_sha,
      });
      assert.equal(pureOpaqueRes.outcome, 'ok');
      assert.deepEqual(
        calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').at(-1)?.args,
        ['ready', '--url', 'PR-A'],
      );

      // Probe 1c (positive control): Supplied `pr_id: "PR-A"` + supplied URL `.../pull/8` + readback
      // confirming BOTH `pr_id: "PR-A"` AND `number: 8` -> MUST succeed and preserve `.../pull/8`!
      readbackPayload = {
        ...readbackPayload,
        number: 8,
      };
      const cBoundUrl = await cards.upsert({
        thread_key: 'meego:r16_bound_supplied_url_with_number',
        type: 'ready',
        channel: 'decide',
        lines: ['Readback 确认编号后保留入参 PR URL'],
        buttons: [
          {
            id: 'pr',
            label: '发 PR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: 'PR-A',
                  pr_url: 'https://github.com/acme/shop/pull/8',
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const boundRes = await executor.execute({
        thread_key: cBoundUrl.thread_key,
        choice: 'pr',
        payload_sha: cBoundUrl.payload_sha,
      });
      assert.equal(boundRes.outcome, 'ok');
      assert.deepEqual(
        calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').at(-1)?.args,
        ['ready', '--url', 'https://github.com/acme/shop/pull/8'],
      );

      // Probe 2a (R4-08 P1): GitLab `{ merge_request_id: 813, iid: 7 }` WITHOUT URL (with verified repo,
      // refs, SHA) MUST succeed with `pr_id: "7"` and call `ready --url 7`!
      originUrl = 'https://gitlab.example.com/acme/shop.git';
      adapterCreateStdout = JSON.stringify({
        merge_request_id: 813,
        iid: 7,
        head: {
          ref: 'fix',
          sha: 'aabbccdd1122',
          repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
        },
        base: {
          ref: 'main',
          repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
        },
      });
      const cGitlabIidNoUrl = await cards.upsert({
        thread_key: 'meego:r16_gitlab_mr_id_and_iid_no_url',
        type: 'ready',
        channel: 'decide',
        lines: ['无 URL 的 GitLab merge_request_id + iid 回执成功'],
        buttons: [
          {
            id: 'pr',
            label: '发 MR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  worktree_path: worktreeDir,
                  branch: 'fix',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const gitlabIidRes = await executor.execute({
        thread_key: cGitlabIidNoUrl.thread_key,
        choice: 'pr',
        payload_sha: cGitlabIidNoUrl.payload_sha,
      });
      assert.equal(gitlabIidRes.outcome, 'ok');
      assert.deepEqual(
        calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').at(-1)?.args,
        ['ready', '--url', '7'],
      );

      // Probe 2b (negative control): Plain Issue `{ id: 900, iid: 7 }` (no URL, no merge_request_id,
      // no MR fields) AND `{ merge_request_id: 813 }` alone MUST STILL fail closed as `unknown`!
      const readyCountBeforeNeg = calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length;
      for (const [suffix, payload] of [
        [
          'plain_issue_iid',
          {
            id: 900,
            iid: 7,
            head: {
              ref: 'fix',
              sha: 'aabbccdd1122',
              repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
            },
            base: {
              ref: 'main',
              repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
            },
          },
        ],
        [
          'global_mr_id_only',
          {
            merge_request_id: 813,
            head: {
              ref: 'fix',
              sha: 'aabbccdd1122',
              repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
            },
            base: {
              ref: 'main',
              repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
            },
          },
        ],
      ] as const) {
        adapterCreateStdout = JSON.stringify(payload);
        const cNeg = await cards.upsert({
          thread_key: `meego:r16_neg_${suffix}`,
          type: 'ready',
          channel: 'decide',
          lines: [`负面校验 ${suffix}`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    worktree_path: worktreeDir,
                    branch: 'fix',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const negRes = await executor.execute({
          thread_key: cNeg.thread_key,
          choice: 'pr',
          payload_sha: cNeg.payload_sha,
        });
        assert.equal(negRes.outcome, 'unknown', `${suffix} MUST fail closed as unknown!`);
      }
      assert.equal(
        calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length,
        readyCountBeforeNeg,
        'Negative controls must invoke 0 ready calls!',
      );
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 17 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-08 (plain Issue { id: 900, iid: 7 } fails closed on readback too; Issue creation payload with object_kind/issue_type/single target_branch fails closed; valid GitLab MR { merge_request_id: 813, iid: 7 } and { id: 813, iid: 7, source_branch, target_branch } succeed with ready --url 7)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r17-core-'));
    const worktreeDir = join(tmpDir, 'worktree');
    mkdirSync(worktreeDir, { recursive: true });
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-28T06:50:00+08:00').getTime();

    const originUrl = 'https://gitlab.example.com/acme/shop.git';
    let adapterCreateStdout = '';
    let readbackPayload: Record<string, unknown> = {};
    const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const runner: CommandRunner = {
      async run(cmd, args, opts) {
        calls.push({ cmd, args: [...args], cwd: opts?.cwd });
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { code: 0, stdout: `${opts?.cwd ?? worktreeDir}\n`, stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
          return { code: 0, stdout: `${originUrl}\n`, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'create') {
          return { code: 0, stdout: adapterCreateStdout, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'ready') {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    };

    const customRepos = makeSampleRepos();
    customRepos.defaults.pr_create = 'pr-adapter create --title {{title}} --body-file {{body_file}}';
    customRepos.defaults.pr_ready = 'pr-adapter ready --url {{pr_url}}';

    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: customRepos,
      runner,
      worktree: wt,
      now: () => fixedNow,
      verifyCreatedPr: async () => readbackPayload,
    });

    try {
      // Probe 1 (R4-08 P1): Supplied `pr_id: "7"` + plain Issue readback `{ id: 900, iid: 7, ... }` (no MR identity, no URL)
      // MUST fail closed as `unknown` with 0 ready calls!
      readbackPayload = {
        id: 900,
        iid: 7,
        head: {
          ref: 'fix/1',
          sha: 'aabbccdd1122',
          repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
        },
        base: {
          ref: 'main',
          repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
        },
      };
      const cIssueReadback = await cards.upsert({
        thread_key: 'meego:r17_issue_iid_readback_rejected',
        type: 'ready',
        channel: 'decide',
        lines: ['Readback 裸 Issue IID 拒绝放行'],
        buttons: [
          {
            id: 'pr',
            label: '发 MR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: worktreeDir,
                  branch: 'fix/1',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const issueReadbackRes = await executor.execute({
        thread_key: cIssueReadback.thread_key,
        choice: 'pr',
        payload_sha: cIssueReadback.payload_sha,
      });
      assert.equal(issueReadbackRes.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length, 0);

      // Probe 2a (R4-08 P1): Creation payload with `object_kind: "issue"`, `issue_type: "issue"`, `target_branch: "main"` -> REJECTED!
      // Probe 2b (R4-08 P1): Creation payload with bare `iid: 7` + ONLY single `target_branch: "main"` (no `source_branch`) -> REJECTED!
      // Probe 2c (R4-08 P1): Readback with explicit `object_kind: "issue"` even alongside `source_branch`+`target_branch` -> REJECTED!
      for (const [suffix, payload] of [
        [
          'issue_discriminators',
          {
            id: 900,
            iid: 7,
            object_kind: 'issue',
            issue_type: 'issue',
            target_branch: 'main',
            head: {
              ref: 'fix/1',
              sha: 'aabbccdd1122',
              repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
            },
            base: {
              ref: 'main',
              repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
            },
          },
        ],
        [
          'single_target_branch_only',
          {
            id: 900,
            iid: 7,
            target_branch: 'main',
            head: {
              ref: 'fix/1',
              sha: 'aabbccdd1122',
              repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
            },
            base: {
              ref: 'main',
              repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
            },
          },
        ],
      ] as const) {
        adapterCreateStdout = JSON.stringify(payload);
        const cCreateNeg = await cards.upsert({
          thread_key: `meego:r17_create_neg_${suffix}`,
          type: 'ready',
          channel: 'decide',
          lines: [`创建回执拦截 ${suffix}`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const res = await executor.execute({
          thread_key: cCreateNeg.thread_key,
          choice: 'pr',
          payload_sha: cCreateNeg.payload_sha,
        });
        assert.equal(res.outcome, 'unknown', `${suffix} MUST fail closed as unknown!`);
      }
      readbackPayload = {
        id: 900,
        iid: 7,
        object_kind: 'issue',
        source_branch: 'fix/1',
        target_branch: 'main',
        head: {
          ref: 'fix/1',
          sha: 'aabbccdd1122',
          repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
        },
        base: {
          ref: 'main',
          repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
        },
      };
      const cReadbackIssueKind = await cards.upsert({
        thread_key: 'meego:r17_readback_object_kind_issue',
        type: 'ready',
        channel: 'decide',
        lines: ['Readback object_kind=issue 拒绝'],
        buttons: [
          {
            id: 'pr',
            label: '发 MR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: worktreeDir,
                  branch: 'fix/1',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const readbackKindRes = await executor.execute({
        thread_key: cReadbackIssueKind.thread_key,
        choice: 'pr',
        payload_sha: cReadbackIssueKind.payload_sha,
      });
      assert.equal(readbackKindRes.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length, 0);

      // Positive control 1: `{ merge_request_id: 813, iid: 7, ... }` (supplied pr_id readback + creation) -> `ok`, `ready --url 7`!
      readbackPayload = {
        merge_request_id: 813,
        iid: 7,
        head: {
          ref: 'fix/1',
          sha: 'aabbccdd1122',
          repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
        },
        base: {
          ref: 'main',
          repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
        },
      };
      const cPosMrId = await cards.upsert({
        thread_key: 'meego:r17_pos_mr_id_and_iid',
        type: 'ready',
        channel: 'decide',
        lines: ['合法 GitLab merge_request_id + iid Readback 放行'],
        buttons: [
          {
            id: 'pr',
            label: '发 MR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: worktreeDir,
                  branch: 'fix/1',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const posMrIdRes = await executor.execute({
        thread_key: cPosMrId.thread_key,
        choice: 'pr',
        payload_sha: cPosMrId.payload_sha,
      });
      assert.equal(posMrIdRes.outcome, 'ok');
      assert.deepEqual(
        calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').at(-1)?.args,
        ['ready', '--url', '7'],
      );

      // Positive control 2: `{ id: 813, iid: 7, source_branch: "fix/1", target_branch: "main", ... }` (no issue discriminators,
      // both creation AND readback, plus nested `author: { type: "User" }` must NOT trigger issue rejection!) -> `ok`, `ready --url 7`!
      const validBranchMrPayload = {
        id: 813,
        iid: 7,
        source_branch: 'fix/1',
        target_branch: 'main',
        author: { id: 1, username: 'dev', type: 'User' },
        head: {
          ref: 'fix/1',
          sha: 'aabbccdd1122',
          repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
        },
        base: {
          ref: 'main',
          repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
        },
      };
      adapterCreateStdout = JSON.stringify(validBranchMrPayload);
      readbackPayload = validBranchMrPayload;
      const cPosBothBranches = await cards.upsert({
        thread_key: 'meego:r17_pos_both_mr_branches_and_iid',
        type: 'ready',
        channel: 'decide',
        lines: ['合法 GitLab source_branch + target_branch + iid 放行'],
        buttons: [
          {
            id: 'pr',
            label: '发 MR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  worktree_path: worktreeDir,
                  branch: 'fix/1',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const posBothRes = await executor.execute({
        thread_key: cPosBothBranches.thread_key,
        choice: 'pr',
        payload_sha: cPosBothBranches.payload_sha,
      });
      assert.equal(posBothRes.outcome, 'ok');
      assert.deepEqual(
        calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').at(-1)?.args,
        ['ready', '--url', '7'],
      );
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 18 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-08 (__typename="Issue" fails closed on BOTH creation and readback even alongside number=7; object_kind="merge_request" and __typename="MergeRequest" with id=813, iid=7 succeed on BOTH creation and readback with ready --url 7)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r18-core-'));
    const worktreeDir = join(tmpDir, 'worktree');
    mkdirSync(worktreeDir, { recursive: true });
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-28T07:05:00+08:00').getTime();

    const originUrl = 'https://gitlab.example.com/acme/shop.git';
    let adapterCreateStdout = '';
    let readbackPayload: Record<string, unknown> = {};
    const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const runner: CommandRunner = {
      async run(cmd, args, opts) {
        calls.push({ cmd, args: [...args], cwd: opts?.cwd });
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { code: 0, stdout: `${opts?.cwd ?? worktreeDir}\n`, stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
          return { code: 0, stdout: `${originUrl}\n`, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'create') {
          return { code: 0, stdout: adapterCreateStdout, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'ready') {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    };

    const customRepos = makeSampleRepos();
    customRepos.defaults.pr_create = 'pr-adapter create --title {{title}} --body-file {{body_file}}';
    customRepos.defaults.pr_ready = 'pr-adapter ready --url {{pr_url}}';

    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: customRepos,
      runner,
      worktree: wt,
      now: () => fixedNow,
      verifyCreatedPr: async () => readbackPayload,
    });

    const repoHeadBase = {
      head: {
        ref: 'fix/1',
        sha: 'aabbccdd1122',
        repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
      },
      base: {
        ref: 'main',
        repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
      },
    };

    try {
      // Probe 1 (R4-08 P1 #3): Supplied `pr_id: "7"` + readback `{ __typename: "Issue", id: 900, iid: 7, number: 7, ... }`
      // MUST fail closed as `unknown` with 0 ready calls!
      const issueTypenamePayload = {
        __typename: 'Issue',
        id: 900,
        iid: 7,
        number: 7,
        ...repoHeadBase,
      };
      readbackPayload = issueTypenamePayload;
      const cIssueReadback = await cards.upsert({
        thread_key: 'meego:r18_typename_issue_readback',
        type: 'ready',
        channel: 'decide',
        lines: ['Readback __typename=Issue 拒绝'],
        buttons: [
          {
            id: 'pr',
            label: '发 MR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: worktreeDir,
                  branch: 'fix/1',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const r1 = await executor.execute({
        thread_key: cIssueReadback.thread_key,
        choice: 'pr',
        payload_sha: cIssueReadback.payload_sha,
      });
      assert.equal(r1.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length, 0);

      // Probe 2 (R4-08 P1 #3): Creation `{ __typename: "Issue", id: 900, iid: 7, number: 7, ... }` -> `unknown`, 0 ready calls!
      adapterCreateStdout = JSON.stringify(issueTypenamePayload);
      const cIssueCreate = await cards.upsert({
        thread_key: 'meego:r18_typename_issue_create',
        type: 'ready',
        channel: 'decide',
        lines: ['创建回执 __typename=Issue 拒绝'],
        buttons: [
          {
            id: 'pr',
            label: '发 MR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  worktree_path: worktreeDir,
                  branch: 'fix/1',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const r2 = await executor.execute({
        thread_key: cIssueCreate.thread_key,
        choice: 'pr',
        payload_sha: cIssueCreate.payload_sha,
      });
      assert.equal(r2.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length, 0);

      // Probe 3 & 4 (R4-08 P1 #4): Explicit MR discriminators (`object_kind: "merge_request"` AND `__typename: "MergeRequest"`)
      // with `{ id: 813, iid: 7, ... }` MUST succeed on BOTH creation AND readback, invoking `ready --url 7`!
      for (const [label, mrPayload] of [
        ['object_kind_mr', { object_kind: 'merge_request', id: 813, iid: 7, ...repoHeadBase }],
        ['typename_mr', { __typename: 'MergeRequest', id: 813, iid: 7, ...repoHeadBase }],
      ] as const) {
        // 3a/4a: creation path
        adapterCreateStdout = JSON.stringify(mrPayload);
        readbackPayload = mrPayload;
        const cCreate = await cards.upsert({
          thread_key: `meego:r18_${label}_create`,
          type: 'ready',
          channel: 'decide',
          lines: [`创建回执 ${label} 放行`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const createRes = await executor.execute({
          thread_key: cCreate.thread_key,
          choice: 'pr',
          payload_sha: cCreate.payload_sha,
        });
        assert.equal(createRes.outcome, 'ok', `${label} creation MUST succeed!`);
        assert.deepEqual(
          calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').at(-1)?.args,
          ['ready', '--url', '7'],
        );

        // 3b/4b: readback path (supplied pr_id: "7")
        const cReadback = await cards.upsert({
          thread_key: `meego:r18_${label}_readback`,
          type: 'ready',
          channel: 'decide',
          lines: [`Readback ${label} 放行`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    pr_id: '7',
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const readbackRes = await executor.execute({
          thread_key: cReadback.thread_key,
          choice: 'pr',
          payload_sha: cReadback.payload_sha,
        });
        assert.equal(readbackRes.outcome, 'ok', `${label} readback MUST succeed!`);
        assert.deepEqual(
          calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').at(-1)?.args,
          ['ready', '--url', '7'],
        );
      }
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 19 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-08 (separator-free kind normalization rejects type="TestCase" and "WorkItem" even with number=7; GraphQL Query envelope wrapping merge_request succeeds on BOTH creation and readback while wrapper __typename="Issue" and unwrapped data.__typename="Query" fail closed)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r19-core-'));
    const worktreeDir = join(tmpDir, 'worktree');
    mkdirSync(worktreeDir, { recursive: true });
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-28T07:35:00+08:00').getTime();

    const originUrl = 'https://gitlab.example.com/acme/shop.git';
    let adapterCreateStdout = '';
    let readbackPayload: Record<string, unknown> = {};
    const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const runner: CommandRunner = {
      async run(cmd, args, opts) {
        calls.push({ cmd, args: [...args], cwd: opts?.cwd });
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { code: 0, stdout: `${opts?.cwd ?? worktreeDir}\n`, stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
          return { code: 0, stdout: `${originUrl}\n`, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'create') {
          return { code: 0, stdout: adapterCreateStdout, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'ready') {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    };

    const customRepos = makeSampleRepos();
    customRepos.defaults.pr_create = 'pr-adapter create --title {{title}} --body-file {{body_file}}';
    customRepos.defaults.pr_ready = 'pr-adapter ready --url {{pr_url}}';

    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: customRepos,
      runner,
      worktree: wt,
      now: () => fixedNow,
      verifyCreatedPr: async () => readbackPayload,
    });

    const repoHeadBase = {
      head: {
        ref: 'fix/1',
        sha: 'aabbccdd1122',
        repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
      },
      base: {
        ref: 'main',
        repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
      },
    };

    try {
      // Probe 1 (R4-08 P1 #4): Supplied `pr_id: "7"` + readback `{ type: "TestCase", ... }` & `{ type: "WorkItem", ... }`
      // MUST fail closed as `unknown` with 0 ready calls!
      for (const badType of ['TestCase', 'WorkItem', 'ConfidentialIssue'] as const) {
        readbackPayload = {
          type: badType,
          id: 900,
          iid: 7,
          number: 7,
          ...repoHeadBase,
        };
        const cBadType = await cards.upsert({
          thread_key: `meego:r19_bad_type_${badType}`,
          type: 'ready',
          channel: 'decide',
          lines: [`拦截无分隔符类型 ${badType}`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    pr_id: '7',
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const res = await executor.execute({
          thread_key: cBadType.thread_key,
          choice: 'pr',
          payload_sha: cBadType.payload_sha,
        });
        assert.equal(res.outcome, 'unknown', `type="${badType}" MUST fail closed as unknown!`);
      }
      assert.equal(calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length, 0);

      // Probe 2 (R4-08 P1 #5): GraphQL Query envelope wrapping a valid nested `merge_request`
      // MUST succeed on BOTH creation AND readback, invoking `ready --url 7`!
      const wrappedQueryMr = {
        data: {
          __typename: 'Query',
          merge_request: {
            __typename: 'MergeRequest',
            id: 813,
            iid: 7,
            ...repoHeadBase,
          },
        },
      };
      adapterCreateStdout = JSON.stringify(wrappedQueryMr);
      readbackPayload = wrappedQueryMr;

      const cWrappedCreate = await cards.upsert({
        thread_key: 'meego:r19_graphql_query_envelope_create',
        type: 'ready',
        channel: 'decide',
        lines: ['GraphQL Query 外层封装创建放行'],
        buttons: [
          {
            id: 'pr',
            label: '发 MR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  worktree_path: worktreeDir,
                  branch: 'fix/1',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const wrappedCreateRes = await executor.execute({
        thread_key: cWrappedCreate.thread_key,
        choice: 'pr',
        payload_sha: cWrappedCreate.payload_sha,
      });
      assert.equal(wrappedCreateRes.outcome, 'ok');
      assert.deepEqual(
        calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').at(-1)?.args,
        ['ready', '--url', '7'],
      );

      const cWrappedReadback = await cards.upsert({
        thread_key: 'meego:r19_graphql_query_envelope_readback',
        type: 'ready',
        channel: 'decide',
        lines: ['GraphQL Query 外层封装 Readback 放行'],
        buttons: [
          {
            id: 'pr',
            label: '发 MR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: worktreeDir,
                  branch: 'fix/1',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const wrappedReadbackRes = await executor.execute({
        thread_key: cWrappedReadback.thread_key,
        choice: 'pr',
        payload_sha: cWrappedReadback.payload_sha,
      });
      assert.equal(wrappedReadbackRes.outcome, 'ok');
      assert.deepEqual(
        calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').at(-1)?.args,
        ['ready', '--url', '7'],
      );

      // Probe 3 & 4 (negative controls):
      // - `{ data: { __typename: "Issue", merge_request: { __typename: "MergeRequest", ... } } }` -> `unknown`!
      // - `{ data: { __typename: "Query", id: 900, iid: 7, ... } }` (NO nested merge_request -> `data` is entity!) -> `unknown`!
      const readyCountBeforeNeg = calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length;
      for (const [label, negPayload] of [
        [
          'wrapper_issue_typename',
          {
            data: {
              __typename: 'Issue',
              merge_request: {
                __typename: 'MergeRequest',
                id: 813,
                iid: 7,
                ...repoHeadBase,
              },
            },
          },
        ],
        [
          'unwrapped_query_entity',
          {
            data: {
              __typename: 'Query',
              id: 900,
              iid: 7,
              ...repoHeadBase,
            },
          },
        ],
      ] as const) {
        readbackPayload = negPayload;
        const cNeg = await cards.upsert({
          thread_key: `meego:r19_neg_${label}`,
          type: 'ready',
          channel: 'decide',
          lines: [`反例拦截 ${label}`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    pr_id: '7',
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const negRes = await executor.execute({
          thread_key: cNeg.thread_key,
          choice: 'pr',
          payload_sha: cNeg.payload_sha,
        });
        assert.equal(negRes.outcome, 'unknown', `${label} MUST fail closed as unknown!`);
      }
      assert.equal(
        calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length,
        readyCountBeforeNeg,
        'Negative controls must invoke 0 additional ready calls!',
      );
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 20 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-08 (strict entity allowlist rejects type="TestSuite" and kind="Deployment" on creation & readback; wrapper-only iid on Query envelope wrapping merge_request fails closed on creation & readback; valid nested merge_request iid and entity type="MergeRequest" succeed with ready --url 7)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r20-core-'));
    const worktreeDir = join(tmpDir, 'worktree');
    mkdirSync(worktreeDir, { recursive: true });
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-28T08:05:00+08:00').getTime();

    const originUrl = 'https://gitlab.example.com/acme/shop.git';
    let adapterCreateStdout = '';
    let readbackPayload: Record<string, unknown> = {};
    const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const runner: CommandRunner = {
      async run(cmd, args, opts) {
        calls.push({ cmd, args: [...args], cwd: opts?.cwd });
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { code: 0, stdout: `${opts?.cwd ?? worktreeDir}\n`, stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
          return { code: 0, stdout: `${originUrl}\n`, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'create') {
          return { code: 0, stdout: adapterCreateStdout, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'ready') {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    };

    const customRepos = makeSampleRepos();
    customRepos.defaults.pr_create = 'pr-adapter create --title {{title}} --body-file {{body_file}}';
    customRepos.defaults.pr_ready = 'pr-adapter ready --url {{pr_url}}';

    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: customRepos,
      runner,
      worktree: wt,
      now: () => fixedNow,
      verifyCreatedPr: async () => readbackPayload,
    });

    const repoHeadBase = {
      head: {
        ref: 'fix/1',
        sha: 'aabbccdd1122',
        repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
      },
      base: {
        ref: 'main',
        repo: { web_url: 'https://gitlab.example.com/acme/shop', path_with_namespace: 'acme/shop' },
      },
    };

    try {
      // Probe 1 (R4-08 P1 #5): Strict entity allowlist rejects `{ type: "TestSuite", ... }` AND `{ kind: "Deployment", ... }`
      // on BOTH creation AND supplied-ID readback (0 ready calls)!
      for (const [label, badPayload] of [
        ['type_testsuite', { type: 'TestSuite', id: 900, iid: 7, number: 7, ...repoHeadBase }],
        ['kind_deployment', { kind: 'Deployment', id: 900, iid: 7, number: 7, ...repoHeadBase }],
      ] as const) {
        adapterCreateStdout = JSON.stringify(badPayload);
        readbackPayload = badPayload;
        const cCreate = await cards.upsert({
          thread_key: `meego:r20_${label}_create`,
          type: 'ready',
          channel: 'decide',
          lines: [`严格白名单拦截创建 ${label}`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const rCreate = await executor.execute({
          thread_key: cCreate.thread_key,
          choice: 'pr',
          payload_sha: cCreate.payload_sha,
        });
        assert.equal(rCreate.outcome, 'unknown', `${label} creation MUST fail closed!`);

        const cReadback = await cards.upsert({
          thread_key: `meego:r20_${label}_readback`,
          type: 'ready',
          channel: 'decide',
          lines: [`严格白名单拦截 Readback ${label}`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    pr_id: '7',
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const rReadback = await executor.execute({
          thread_key: cReadback.thread_key,
          choice: 'pr',
          payload_sha: cReadback.payload_sha,
        });
        assert.equal(rReadback.outcome, 'unknown', `${label} readback MUST fail closed!`);
      }

      // Probe 2 (R4-08 P1 #6): Wrapper-only `iid: 7` on `data` (`__typename: "Query"`) while nested `merge_request`
      // only has global `id: 813` MUST fail closed on BOTH creation AND readback (0 ready calls)!
      const wrapperOnlyIidPayload = {
        data: {
          __typename: 'Query',
          iid: 7,
          merge_request: {
            __typename: 'MergeRequest',
            id: 813,
            ...repoHeadBase,
          },
        },
      };
      adapterCreateStdout = JSON.stringify(wrapperOnlyIidPayload);
      readbackPayload = wrapperOnlyIidPayload;

      const cWrapCreate = await cards.upsert({
        thread_key: 'meego:r20_wrapper_only_iid_create',
        type: 'ready',
        channel: 'decide',
        lines: ['拒绝外层 Query 提供嵌套 MR 的 IID (创建)'],
        buttons: [
          {
            id: 'pr',
            label: '发 MR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  worktree_path: worktreeDir,
                  branch: 'fix/1',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const rWrapCreate = await executor.execute({
        thread_key: cWrapCreate.thread_key,
        choice: 'pr',
        payload_sha: cWrapCreate.payload_sha,
      });
      assert.equal(rWrapCreate.outcome, 'unknown');

      const cWrapReadback = await cards.upsert({
        thread_key: 'meego:r20_wrapper_only_iid_readback',
        type: 'ready',
        channel: 'decide',
        lines: ['拒绝外层 Query 提供嵌套 MR 的 IID (Readback)'],
        buttons: [
          {
            id: 'pr',
            label: '发 MR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: '7',
                  worktree_path: worktreeDir,
                  branch: 'fix/1',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const rWrapReadback = await executor.execute({
        thread_key: cWrapReadback.thread_key,
        choice: 'pr',
        payload_sha: cWrapReadback.payload_sha,
      });
      assert.equal(rWrapReadback.outcome, 'unknown');
      assert.equal(calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length, 0);

      // Probe 3 & 4 (positive controls):
      // - `{ data: { __typename: "Query", merge_request: { __typename: "MergeRequest", id: 813, iid: 7, ... } } }`
      // - `{ type: "MergeRequest", id: 813, iid: 7, ... }`
      // BOTH MUST succeed with `ready --url 7`!
      for (const [label, validPayload] of [
        [
          'wrapped_nested_mr_iid',
          {
            data: {
              __typename: 'Query',
              merge_request: {
                __typename: 'MergeRequest',
                id: 813,
                iid: 7,
                ...repoHeadBase,
              },
            },
          },
        ],
        [
          'entity_type_mergerequest',
          {
            type: 'MergeRequest',
            id: 813,
            iid: 7,
            ...repoHeadBase,
          },
        ],
      ] as const) {
        adapterCreateStdout = JSON.stringify(validPayload);
        readbackPayload = validPayload;
        const cPos = await cards.upsert({
          thread_key: `meego:r20_pos_${label}`,
          type: 'ready',
          channel: 'decide',
          lines: [`正例放行 ${label}`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const posRes = await executor.execute({
          thread_key: cPos.thread_key,
          choice: 'pr',
          payload_sha: cPos.payload_sha,
        });
        assert.equal(posRes.outcome, 'ok', `${label} MUST succeed!`);
        assert.deepEqual(
          calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').at(-1)?.args,
          ['ready', '--url', '7'],
        );
      }
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 21 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-08 single-entity binding (wrapper-only URL on Query envelope, sibling merge_request + pull_request entities, and wrapper-only verification metadata all fail closed on creation & readback; URL + metadata co-located on data.merge_request succeeds)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r21-core-'));
    const worktreeDir = join(tmpDir, 'worktree');
    mkdirSync(worktreeDir, { recursive: true });
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-28T08:25:00+08:00').getTime();

    const originUrl = 'https://gitlab.example/acme/shop.git';
    let adapterCreateStdout = '';
    let readbackPayload: Record<string, unknown> = {};
    const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const runner: CommandRunner = {
      async run(cmd, args, opts) {
        calls.push({ cmd, args: [...args], cwd: opts?.cwd });
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { code: 0, stdout: `${opts?.cwd ?? worktreeDir}\n`, stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
          return { code: 0, stdout: `${originUrl}\n`, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'create') {
          return { code: 0, stdout: adapterCreateStdout, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'ready') {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    };

    const customRepos = makeSampleRepos();
    customRepos.defaults.pr_create = 'pr-adapter create --title {{title}} --body-file {{body_file}}';
    customRepos.defaults.pr_ready = 'pr-adapter ready --url {{pr_url}}';

    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: customRepos,
      runner,
      worktree: wt,
      now: () => fixedNow,
      verifyCreatedPr: async () => readbackPayload,
    });

    const repoHeadBase = {
      head: {
        ref: 'fix/1',
        sha: 'aabbccdd1122',
        repo: { web_url: 'https://gitlab.example/acme/shop', path_with_namespace: 'acme/shop' },
      },
      base: {
        ref: 'main',
        repo: { web_url: 'https://gitlab.example/acme/shop', path_with_namespace: 'acme/shop' },
      },
    };

    try {
      // Negative probes (all MUST fail closed as `unknown` with 0 ready calls on BOTH creation AND readback):
      // 1. Wrapper-only URL on `data` (`__typename: "Query"`) with nested `merge_request` lacking URL/IID
      // 2. Sibling `merge_request` + `pull_request` entities (number on sibling `pull_request`, metadata on `merge_request`)
      // 3. Wrapper-only verification metadata (`head`/`base` on `Query` wrapper, only `iid: 7` on nested `merge_request`)
      for (const [label, badPayload] of [
        [
          'wrapper_only_url',
          {
            data: {
              __typename: 'Query',
              url: 'https://gitlab.example/acme/shop/-/merge_requests/7',
              merge_request: {
                __typename: 'MergeRequest',
                id: 813,
                ...repoHeadBase,
              },
            },
          },
        ],
        [
          'sibling_mr_and_pr',
          {
            data: {
              __typename: 'Query',
              merge_request: {
                __typename: 'MergeRequest',
                id: 813,
                ...repoHeadBase,
              },
              pull_request: {
                __typename: 'PullRequest',
                id: 814,
                number: 7,
              },
            },
          },
        ],
        [
          'wrapper_only_metadata',
          {
            data: {
              __typename: 'Query',
              ...repoHeadBase,
              merge_request: {
                __typename: 'MergeRequest',
                id: 813,
                iid: 7,
              },
            },
          },
        ],
      ] as const) {
        adapterCreateStdout = JSON.stringify(badPayload);
        readbackPayload = badPayload;

        const cCreate = await cards.upsert({
          thread_key: `meego:r21_${label}_create`,
          type: 'ready',
          channel: 'decide',
          lines: [`单实体绑定拦截创建 ${label}`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const rCreate = await executor.execute({
          thread_key: cCreate.thread_key,
          choice: 'pr',
          payload_sha: cCreate.payload_sha,
        });
        assert.equal(rCreate.outcome, 'unknown', `${label} creation MUST fail closed!`);

        const cReadback = await cards.upsert({
          thread_key: `meego:r21_${label}_readback`,
          type: 'ready',
          channel: 'decide',
          lines: [`单实体绑定拦截 Readback ${label}`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    pr_id: '7',
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const rReadback = await executor.execute({
          thread_key: cReadback.thread_key,
          choice: 'pr',
          payload_sha: cReadback.payload_sha,
        });
        assert.equal(rReadback.outcome, 'unknown', `${label} readback MUST fail closed!`);
      }
      assert.equal(calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length, 0);

      // Positive control: URL + metadata co-located on `data.merge_request` -> succeeds on BOTH creation AND readback!
      const validEntityPayload = {
        data: {
          __typename: 'Query',
          merge_request: {
            __typename: 'MergeRequest',
            id: 813,
            url: 'https://gitlab.example/acme/shop/-/merge_requests/7',
            ...repoHeadBase,
          },
        },
      };
      adapterCreateStdout = JSON.stringify(validEntityPayload);
      readbackPayload = validEntityPayload;
      for (const [mode, extraParams] of [
        ['create', {}],
        ['readback', { pr_id: '7' }],
      ] as const) {
        const cPos = await cards.upsert({
          thread_key: `meego:r21_pos_entity_url_${mode}`,
          type: 'ready',
          channel: 'decide',
          lines: [`正例同实体 URL+元数据放行 (${mode})`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    ...extraParams,
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const posRes = await executor.execute({
          thread_key: cPos.thread_key,
          choice: 'pr',
          payload_sha: cPos.payload_sha,
        });
        assert.equal(posRes.outcome, 'ok', `Positive ${mode} MUST succeed!`);
        assert.deepEqual(
          calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').at(-1)?.args,
          ['ready', '--url', 'https://gitlab.example/acme/shop/-/merge_requests/7'],
        );
      }
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 22 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces unified R4-08 single-entity binding (sibling data.url beside root merge_request AND reverse split root MergeRequest + data.url fail closed on creation & readback; sibling data.__typename="Query" + complete root merge_request succeeds)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r22-core-'));
    const worktreeDir = join(tmpDir, 'worktree');
    mkdirSync(worktreeDir, { recursive: true });
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-28T08:40:00+08:00').getTime();

    const originUrl = 'https://gitlab.example/acme/shop.git';
    let adapterCreateStdout = '';
    let readbackPayload: Record<string, unknown> = {};
    const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const runner: CommandRunner = {
      async run(cmd, args, opts) {
        calls.push({ cmd, args: [...args], cwd: opts?.cwd });
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { code: 0, stdout: `${opts?.cwd ?? worktreeDir}\n`, stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
          return { code: 0, stdout: `${originUrl}\n`, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'create') {
          return { code: 0, stdout: adapterCreateStdout, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'ready') {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    };

    const customRepos = makeSampleRepos();
    customRepos.defaults.pr_create = 'pr-adapter create --title {{title}} --body-file {{body_file}}';
    customRepos.defaults.pr_ready = 'pr-adapter ready --url {{pr_url}}';

    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: customRepos,
      runner,
      worktree: wt,
      now: () => fixedNow,
      verifyCreatedPr: async () => readbackPayload,
    });

    const repoHeadBase = {
      head: {
        ref: 'fix/1',
        sha: 'aabbccdd1122',
        repo: { web_url: 'https://gitlab.example/acme/shop', path_with_namespace: 'acme/shop' },
      },
      base: {
        ref: 'main',
        repo: { web_url: 'https://gitlab.example/acme/shop', path_with_namespace: 'acme/shop' },
      },
    };

    try {
      // Negative probes (MUST fail closed as `unknown` with 0 ready calls on BOTH creation AND readback):
      // 1. Sibling `data.url` beside root `merge_request` (which has only global `id: 813` + metadata)
      // 2. Reverse split: root `MergeRequest` (only global `id: 813` + metadata) + `data: { url: ".../7" }`
      for (const [label, badPayload] of [
        [
          'sibling_data_url_beside_root_mr',
          {
            data: { url: 'https://gitlab.example/acme/shop/-/merge_requests/7' },
            merge_request: {
              __typename: 'MergeRequest',
              id: 813,
              ...repoHeadBase,
            },
          },
        ],
        [
          'reverse_split_root_mr_data_url',
          {
            __typename: 'MergeRequest',
            id: 813,
            ...repoHeadBase,
            data: { url: 'https://gitlab.example/acme/shop/-/merge_requests/7' },
          },
        ],
      ] as const) {
        adapterCreateStdout = JSON.stringify(badPayload);
        readbackPayload = badPayload;

        const cCreate = await cards.upsert({
          thread_key: `meego:r22_${label}_create`,
          type: 'ready',
          channel: 'decide',
          lines: [`统一单实体拦截创建 ${label}`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const rCreate = await executor.execute({
          thread_key: cCreate.thread_key,
          choice: 'pr',
          payload_sha: cCreate.payload_sha,
        });
        assert.equal(rCreate.outcome, 'unknown', `${label} creation MUST fail closed!`);

        const cReadback = await cards.upsert({
          thread_key: `meego:r22_${label}_readback`,
          type: 'ready',
          channel: 'decide',
          lines: [`统一单实体拦截 Readback ${label}`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    pr_id: '7',
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const rReadback = await executor.execute({
          thread_key: cReadback.thread_key,
          choice: 'pr',
          payload_sha: cReadback.payload_sha,
        });
        assert.equal(rReadback.outcome, 'unknown', `${label} readback MUST fail closed!`);
      }
      assert.equal(calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length, 0);

      // Positive control: sibling `data: { __typename: "Query" }` + complete root `merge_request`
      // with URL + metadata -> succeeds on BOTH creation AND readback!
      const validRootMrPayload = {
        data: { __typename: 'Query' },
        merge_request: {
          __typename: 'MergeRequest',
          id: 813,
          url: 'https://gitlab.example/acme/shop/-/merge_requests/7',
          ...repoHeadBase,
        },
      };
      adapterCreateStdout = JSON.stringify(validRootMrPayload);
      readbackPayload = validRootMrPayload;
      for (const [mode, extraParams] of [
        ['create', {}],
        ['readback', { pr_id: '7' }],
      ] as const) {
        const cPos = await cards.upsert({
          thread_key: `meego:r22_pos_root_mr_${mode}`,
          type: 'ready',
          channel: 'decide',
          lines: [`正例同实体 root merge_request 放行 (${mode})`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    ...extraParams,
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const posRes = await executor.execute({
          thread_key: cPos.thread_key,
          choice: 'pr',
          payload_sha: cPos.payload_sha,
        });
        assert.equal(posRes.outcome, 'ok', `Positive ${mode} MUST succeed!`);
        assert.deepEqual(
          calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').at(-1)?.args,
          ['ready', '--url', 'https://gitlab.example/acme/shop/-/merge_requests/7'],
        );
      }
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 23 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-08 entity-origin provider ID binding (sibling data.node_id rejected, entity merge_request.node_id accepted) AND corroborating Query wrapper repo alongside complete data MR (matching repo accepted, conflicting repo rejected)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r23-core-'));
    const worktreeDir = join(tmpDir, 'worktree');
    mkdirSync(worktreeDir, { recursive: true });
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-28T09:00:00+08:00').getTime();

    const originUrl = 'https://gitlab.example/acme/shop.git';
    let adapterCreateStdout = '';
    let readbackPayload: Record<string, unknown> = {};
    const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const runner: CommandRunner = {
      async run(cmd, args, opts) {
        calls.push({ cmd, args: [...args], cwd: opts?.cwd });
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { code: 0, stdout: `${opts?.cwd ?? worktreeDir}\n`, stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
          return { code: 0, stdout: `${originUrl}\n`, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'create') {
          return { code: 0, stdout: adapterCreateStdout, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'ready') {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    };

    const customRepos = makeSampleRepos();
    customRepos.defaults.pr_create = 'pr-adapter create --title {{title}} --body-file {{body_file}}';
    customRepos.defaults.pr_ready = 'pr-adapter ready --url {{pr_url}}';

    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: customRepos,
      runner,
      worktree: wt,
      now: () => fixedNow,
      verifyCreatedPr: async () => readbackPayload,
    });

    try {

      const mrCoreFields = {
        url: 'https://gitlab.example/acme/shop/-/merge_requests/7',
        repo: 'acme/shop',
        head_repo: 'acme/shop',
        head_ref: 'fix/1',
        base_ref: 'main',
        head_sha: 'aabbccdd1122',
      };

      // 1. P1 #1 negative probes: supplied opaque `pr_id: "PR-A"` MUST NEVER be satisfied by a
      // sibling/wrapper `data.node_id: "PR-A"` when `merge_request` (or root MR) lacks `node_id`!
      const siblingNodeIdProbes: Array<[string, Record<string, unknown>]> = [
        [
          'sibling_data_node_id',
          {
            data: { node_id: 'PR-A' },
            merge_request: {
              __typename: 'MergeRequest',
              ...mrCoreFields,
            },
          },
        ],
        [
          'reverse_split_data_node_id',
          {
            __typename: 'MergeRequest',
            ...mrCoreFields,
            data: { node_id: 'PR-A' },
          },
        ],
      ];

      for (const [label, payload] of siblingNodeIdProbes) {
        readbackPayload = payload;
        const cNeg = await cards.upsert({
          thread_key: `meego:r23_${label}`,
          type: 'ready',
          channel: 'decide',
          lines: [`拦截 sibling node_id (${label})`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    pr_id: 'PR-A',
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const resNeg = await executor.execute({
          thread_key: cNeg.thread_key,
          choice: 'pr',
          payload_sha: cNeg.payload_sha,
        });
        assert.equal(resNeg.outcome, 'unknown', `${label} readback MUST fail closed!`);
      }
      assert.equal(calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready').length, 0);

      const readyCalls = () => calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready');

      // 2. P1 #1 positive control: supplied `pr_id: "PR-A"` when `node_id: "PR-A"` IS on
      // `merge_request` itself -> succeeds and calls `ready --url` with MR 7!
      readbackPayload = {
        data: { __typename: 'Query' },
        merge_request: {
          __typename: 'MergeRequest',
          node_id: 'PR-A',
          ...mrCoreFields,
        },
      };
      const beforeEntityNodeId = readyCalls().length;
      const cEntityNodeId = await cards.upsert({
        thread_key: 'meego:r23_entity_node_id_ok',
        type: 'ready',
        channel: 'decide',
        lines: ['正例 merge_request.node_id 放行'],
        buttons: [
          {
            id: 'pr',
            label: '发 MR',
            primary: true,
            ops: [
              {
                op: 'git.push_pr',
                params: {
                  pr_id: 'PR-A',
                  worktree_path: worktreeDir,
                  branch: 'fix/1',
                  base_branch: 'main',
                  head_sha: 'aabbccdd1122',
                },
              },
            ],
          },
        ],
      });
      const rEntityNodeId = await executor.execute({
        thread_key: cEntityNodeId.thread_key,
        choice: 'pr',
        payload_sha: cEntityNodeId.payload_sha,
      });
      assert.equal(rEntityNodeId.outcome, 'ok');
      assert.equal(readyCalls().length, beforeEntityNodeId + 1);
      assert.deepEqual(readyCalls()[beforeEntityNodeId]?.args, [
        'ready',
        '--url',
        'https://gitlab.example/acme/shop/-/merge_requests/7',
      ]);

      // 3. P1 #2 positive control: explicit `Query` wrapper carrying corroborating `repo: "acme/shop"`
      // alongside a complete `data` MR -> succeeds on BOTH creation AND supplied-ID readback!
      const corroboratingWrapperPayload = {
        __typename: 'Query',
        repo: 'acme/shop',
        data: {
          __typename: 'MergeRequest',
          ...mrCoreFields,
        },
      };
      adapterCreateStdout = JSON.stringify(corroboratingWrapperPayload);
      readbackPayload = corroboratingWrapperPayload;
      for (const [mode, extraParams] of [
        ['create', {}],
        ['readback', { pr_id: '7' }],
      ] as const) {
        const beforeCorrob = readyCalls().length;
        const cCorrob = await cards.upsert({
          thread_key: `meego:r23_corrob_wrapper_${mode}`,
          type: 'ready',
          channel: 'decide',
          lines: [`正例 Query 包装 repo 一致放行 (${mode})`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    ...extraParams,
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const rCorrob = await executor.execute({
          thread_key: cCorrob.thread_key,
          choice: 'pr',
          payload_sha: cCorrob.payload_sha,
        });
        assert.equal(rCorrob.outcome, 'ok', `Corroborating Query wrapper ${mode} MUST succeed!`);
        assert.equal(
          readyCalls().length,
          beforeCorrob + 1,
          `Corroborating Query wrapper ${mode} MUST issue a fresh ready call!`,
        );
        assert.deepEqual(readyCalls()[beforeCorrob]?.args, [
          'ready',
          '--url',
          'https://gitlab.example/acme/shop/-/merge_requests/7',
        ]);
      }

      // 4. P1 #2 negative guard: conflicting `root.repo: "other/repo"` on Query wrapper STILL fails
      // closed on BOTH creation AND readback with zero new `ready` calls!
      const readyCountBeforeConflict = readyCalls().length;
      const conflictingWrapperPayload = {
        __typename: 'Query',
        repo: 'other/repo',
        data: {
          __typename: 'MergeRequest',
          ...mrCoreFields,
        },
      };
      adapterCreateStdout = JSON.stringify(conflictingWrapperPayload);
      readbackPayload = conflictingWrapperPayload;
      for (const [mode, extraParams] of [
        ['create', {}],
        ['readback', { pr_id: '7' }],
      ] as const) {
        const cConflict = await cards.upsert({
          thread_key: `meego:r23_conflict_wrapper_${mode}`,
          type: 'ready',
          channel: 'decide',
          lines: [`拦截 Query 包装 repo 冲突 (${mode})`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    ...extraParams,
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const rConflict = await executor.execute({
          thread_key: cConflict.thread_key,
          choice: 'pr',
          payload_sha: cConflict.payload_sha,
        });
        assert.equal(rConflict.outcome, 'unknown', `Conflicting Query wrapper ${mode} MUST fail closed!`);
      }
      assert.equal(readyCalls().length, readyCountBeforeConflict);
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 24 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces symmetric R4-08 entity resolution (rejects two explicitly typed MRs on root+data or root+merge_request and distinct-ID untyped dual metadata; accepts complete root MR + corroborating data Query repo while rejecting conflicting data repo)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r24-core-'));
    const worktreeDir = join(tmpDir, 'worktree');
    mkdirSync(worktreeDir, { recursive: true });
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-28T09:20:00+08:00').getTime();

    const originUrl = 'https://gitlab.example/acme/shop.git';
    let adapterCreateStdout = '';
    let readbackPayload: Record<string, unknown> = {};
    const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const runner: CommandRunner = {
      async run(cmd, args, opts) {
        calls.push({ cmd, args: [...args], cwd: opts?.cwd });
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { code: 0, stdout: `${opts?.cwd ?? worktreeDir}\n`, stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
          return { code: 0, stdout: `${originUrl}\n`, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'create') {
          return { code: 0, stdout: adapterCreateStdout, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'ready') {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    };

    const customRepos = makeSampleRepos();
    customRepos.defaults.pr_create = 'pr-adapter create --title {{title}} --body-file {{body_file}}';
    customRepos.defaults.pr_ready = 'pr-adapter ready --url {{pr_url}}';

    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: customRepos,
      runner,
      worktree: wt,
      now: () => fixedNow,
      verifyCreatedPr: async () => readbackPayload,
    });

    const readyCalls = () => calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready');
    const mrCoreFields = {
      url: 'https://gitlab.example/acme/shop/-/merge_requests/7',
      repo: 'acme/shop',
      head_repo: 'acme/shop',
      head_ref: 'fix/1',
      base_ref: 'main',
      head_sha: 'aabbccdd1122',
    };

    try {
      // 1. Negative probes: dual explicit MRs (`root` + `data`, `root` + `merge_request`) AND
      // distinct-ID untyped dual-metadata (`root` + `data`) MUST fail closed with 0 ready calls!
      const ambiguousPayloads: Array<[string, Record<string, unknown>, string]> = [
        [
          'two_explicit_mrs_root_and_data',
          {
            __typename: 'MergeRequest',
            id: 813,
            node_id: 'PR-A',
            data: {
              __typename: 'MergeRequest',
              id: 814,
              provider_id: 'PR-B',
              ...mrCoreFields,
            },
          },
          'PR-B',
        ],
        [
          'two_explicit_mrs_root_and_merge_request',
          {
            __typename: 'MergeRequest',
            id: 813,
            node_id: 'PR-A',
            merge_request: {
              __typename: 'MergeRequest',
              id: 814,
              provider_id: 'PR-B',
              ...mrCoreFields,
            },
          },
          'PR-B',
        ],
        [
          'untyped_dual_meta_distinct_ids',
          {
            id: 813,
            repo: 'acme/shop',
            data: {
              id: 814,
              ...mrCoreFields,
            },
          },
          '7',
        ],
      ];

      for (const [label, badPayload, readbackId] of ambiguousPayloads) {
        adapterCreateStdout = JSON.stringify(badPayload);
        readbackPayload = badPayload;
        for (const [mode, extraParams] of [
          ['create', {}],
          ['readback', { pr_id: readbackId }],
        ] as const) {
          const beforeNeg = readyCalls().length;
          const cNeg = await cards.upsert({
            thread_key: `meego:r24_${label}_${mode}`,
            type: 'ready',
            channel: 'decide',
            lines: [`拦截双实体 MR (${label} ${mode})`],
            buttons: [
              {
                id: 'pr',
                label: '发 MR',
                primary: true,
                ops: [
                  {
                    op: 'git.push_pr',
                    params: {
                      ...extraParams,
                      worktree_path: worktreeDir,
                      branch: 'fix/1',
                      base_branch: 'main',
                      head_sha: 'aabbccdd1122',
                    },
                  },
                ],
              },
            ],
          });
          const rNeg = await executor.execute({
            thread_key: cNeg.thread_key,
            choice: 'pr',
            payload_sha: cNeg.payload_sha,
          });
          assert.equal(rNeg.outcome, 'unknown', `${label} ${mode} MUST fail closed!`);
          assert.equal(readyCalls().length, beforeNeg, `${label} ${mode} MUST NOT invoke ready!`);
        }
      }

      // 2. Symmetry positive control: complete root MR accompanied by `data: { __typename: "Query", repo: "acme/shop" }`
      // MUST issue a fresh `ready --url` call on BOTH creation AND supplied-ID readback!
      const rootMrWithDataQueryPayload = {
        __typename: 'MergeRequest',
        ...mrCoreFields,
        data: {
          __typename: 'Query',
          repo: 'acme/shop',
        },
      };
      adapterCreateStdout = JSON.stringify(rootMrWithDataQueryPayload);
      readbackPayload = rootMrWithDataQueryPayload;
      for (const [mode, extraParams] of [
        ['create', {}],
        ['readback', { pr_id: '7' }],
      ] as const) {
        const beforePos = readyCalls().length;
        const cPos = await cards.upsert({
          thread_key: `meego:r24_root_mr_data_query_${mode}`,
          type: 'ready',
          channel: 'decide',
          lines: [`正例 root MR + data Query repo 一致放行 (${mode})`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    ...extraParams,
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const rPos = await executor.execute({
          thread_key: cPos.thread_key,
          choice: 'pr',
          payload_sha: cPos.payload_sha,
        });
        assert.equal(rPos.outcome, 'ok', `Root MR + data Query ${mode} MUST succeed!`);
        assert.equal(
          readyCalls().length,
          beforePos + 1,
          `Root MR + data Query ${mode} MUST issue a fresh ready call!`,
        );
        assert.deepEqual(readyCalls()[beforePos]?.args, [
          'ready',
          '--url',
          'https://gitlab.example/acme/shop/-/merge_requests/7',
        ]);
      }

      // 3. Negative guard: conflicting `data.repo: "other/repo"` beside complete root MR MUST fail
      // closed with 0 new `ready` calls on BOTH creation AND readback!
      const rootMrWithConflictingDataRepo = {
        __typename: 'MergeRequest',
        ...mrCoreFields,
        data: {
          __typename: 'Query',
          repo: 'other/repo',
        },
      };
      adapterCreateStdout = JSON.stringify(rootMrWithConflictingDataRepo);
      readbackPayload = rootMrWithConflictingDataRepo;
      for (const [mode, extraParams] of [
        ['create', {}],
        ['readback', { pr_id: '7' }],
      ] as const) {
        const beforeConflict = readyCalls().length;
        const cConflict = await cards.upsert({
          thread_key: `meego:r24_root_mr_conflict_data_repo_${mode}`,
          type: 'ready',
          channel: 'decide',
          lines: [`拦截 root MR + data Query repo 冲突 (${mode})`],
          buttons: [
            {
              id: 'pr',
              label: '发 MR',
              primary: true,
              ops: [
                {
                  op: 'git.push_pr',
                  params: {
                    ...extraParams,
                    worktree_path: worktreeDir,
                    branch: 'fix/1',
                    base_branch: 'main',
                    head_sha: 'aabbccdd1122',
                  },
                },
              ],
            },
          ],
        });
        const rConflict = await executor.execute({
          thread_key: cConflict.thread_key,
          choice: 'pr',
          payload_sha: cConflict.payload_sha,
        });
        assert.equal(rConflict.outcome, 'unknown', `Conflicting data.repo ${mode} MUST fail closed!`);
        assert.equal(readyCalls().length, beforeConflict);
      }
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 25 Codex Review Regression Suite (Core & Server)', () => {
  it('enforces R4-08 distinct-ID guard across mixed typed/untyped root+data and nested merge_request objects while preserving same-ID / explicit-wrapper Query controls', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r25-core-'));
    const worktreeDir = join(tmpDir, 'worktree');
    mkdirSync(worktreeDir, { recursive: true });
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const fixedNow = new Date('2026-11-28T09:50:00+08:00').getTime();

    const originUrl = 'https://gitlab.example/acme/shop.git';
    let adapterCreateStdout = '';
    let readbackPayload: Record<string, unknown> = {};
    const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const runner: CommandRunner = {
      async run(cmd, args, opts) {
        calls.push({ cmd, args: [...args], cwd: opts?.cwd });
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { code: 0, stdout: `${opts?.cwd ?? worktreeDir}\n`, stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
          return { code: 0, stdout: `${originUrl}\n`, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'create') {
          return { code: 0, stdout: adapterCreateStdout, stderr: '' };
        }
        if (cmd === 'pr-adapter' && args[0] === 'ready') {
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    };

    const customRepos = makeSampleRepos();
    customRepos.defaults.pr_create = 'pr-adapter create --title {{title}} --body-file {{body_file}}';
    customRepos.defaults.pr_ready = 'pr-adapter ready --url {{pr_url}}';

    const wt = makeMockWorktree({ headSha: 'aabbccdd1122' });
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: customRepos,
      runner,
      worktree: wt,
      now: () => fixedNow,
      verifyCreatedPr: async () => readbackPayload,
    });

    const readyCalls = () => calls.filter((c) => c.cmd === 'pr-adapter' && c.args[0] === 'ready');
    const mrCoreFields = {
      url: 'https://gitlab.example/acme/shop/-/merge_requests/7',
      repo: 'acme/shop',
      head_repo: 'acme/shop',
      head_ref: 'fix/1',
      base_ref: 'main',
      head_sha: 'aabbccdd1122',
    };

    try {
      // 1. Negative probes: mixed typed/untyped distinct-ID payloads MUST fail closed with 0 new
      // `ready` calls on BOTH creation AND supplied-ID readback!
      const distinctIdPayloads: Array<[string, Record<string, unknown>]> = [
        [
          'typed_root_mr_distinct_untyped_data_id',
          {
            __typename: 'MergeRequest',
            id: 813,
            ...mrCoreFields,
            data: { id: 814, repo: 'acme/shop' },
          },
        ],
        [
          'untyped_root_distinct_id_typed_data_mr',
          {
            id: 813,
            repo: 'acme/shop',
            data: {
              __typename: 'MergeRequest',
              id: 814,
              ...mrCoreFields,
            },
          },
        ],
        [
          'untyped_root_distinct_id_nested_merge_request',
          {
            id: 814,
            merge_request: {
              __typename: 'MergeRequest',
              id: 813,
              ...mrCoreFields,
            },
          },
        ],
      ];

      for (const [label, badPayload] of distinctIdPayloads) {
        adapterCreateStdout = JSON.stringify(badPayload);
        readbackPayload = badPayload;
        for (const [mode, extraParams] of [
          ['create', {}],
          ['readback', { pr_id: '7' }],
        ] as const) {
          const beforeNeg = readyCalls().length;
          const cNeg = await cards.upsert({
            thread_key: `meego:r25_${label}_${mode}`,
            type: 'ready',
            channel: 'decide',
            lines: [`拦截混排异 ID (${label} ${mode})`],
            buttons: [
              {
                id: 'pr',
                label: '发 MR',
                primary: true,
                ops: [
                  {
                    op: 'git.push_pr',
                    params: {
                      ...extraParams,
                      worktree_path: worktreeDir,
                      branch: 'fix/1',
                      base_branch: 'main',
                      head_sha: 'aabbccdd1122',
                    },
                  },
                ],
              },
            ],
          });
          const rNeg = await executor.execute({
            thread_key: cNeg.thread_key,
            choice: 'pr',
            payload_sha: cNeg.payload_sha,
          });
          assert.equal(rNeg.outcome, 'unknown', `${label} ${mode} MUST fail closed!`);
          assert.equal(readyCalls().length, beforeNeg, `${label} ${mode} MUST NOT invoke ready!`);
        }
      }

      // 2. Positive controls: same-ID (`id: 813` on both) AND explicit `Query` wrapper on `data`
      // MUST each issue exactly 1 fresh `ready --url` call on BOTH creation AND readback!
      const validPayloads: Array<[string, Record<string, unknown>]> = [
        [
          'typed_root_mr_same_id_data_query',
          {
            __typename: 'MergeRequest',
            id: 813,
            ...mrCoreFields,
            data: { __typename: 'Query', id: 813, repo: 'acme/shop' },
          },
        ],
        [
          'typed_root_mr_no_id_data_query',
          {
            __typename: 'MergeRequest',
            id: 813,
            ...mrCoreFields,
            data: { __typename: 'Query', repo: 'acme/shop' },
          },
        ],
      ];

      for (const [label, okPayload] of validPayloads) {
        adapterCreateStdout = JSON.stringify(okPayload);
        readbackPayload = okPayload;
        for (const [mode, extraParams] of [
          ['create', {}],
          ['readback', { pr_id: '7' }],
        ] as const) {
          const beforePos = readyCalls().length;
          const cPos = await cards.upsert({
            thread_key: `meego:r25_${label}_${mode}`,
            type: 'ready',
            channel: 'decide',
            lines: [`正例同 ID / Query 包装放行 (${label} ${mode})`],
            buttons: [
              {
                id: 'pr',
                label: '发 MR',
                primary: true,
                ops: [
                  {
                    op: 'git.push_pr',
                    params: {
                      ...extraParams,
                      worktree_path: worktreeDir,
                      branch: 'fix/1',
                      base_branch: 'main',
                      head_sha: 'aabbccdd1122',
                    },
                  },
                ],
              },
            ],
          });
          const rPos = await executor.execute({
            thread_key: cPos.thread_key,
            choice: 'pr',
            payload_sha: cPos.payload_sha,
          });
          assert.equal(rPos.outcome, 'ok', `${label} ${mode} MUST succeed!`);
          assert.equal(
            readyCalls().length,
            beforePos + 1,
            `${label} ${mode} MUST issue a fresh ready call!`,
          );
          assert.deepEqual(readyCalls()[beforePos]?.args, [
            'ready',
            '--url',
            'https://gitlab.example/acme/shop/-/merge_requests/7',
          ]);
        }
      }
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Round 27 Codex Review Regression Suite (Core, DB, Server & LaunchAgent)', () => {
  it('enforces R27 P1-8 (startup recovery reconciles stranded undoing descriptors to uncertain/unknown and unblocks subsequent undo), P1-13 (/api/health exposes configured meeting.apps), P1-14 (listCards keeps open decision cards ahead of >200 done cards), and P1-15 (renderLaunchAgentPlist generates portable paths)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'supamec-r27-core-'));
    const db = new SpyDb(join(tmpDir, 'state.db'));
    try {
      const bus = new EventBus();
      const triggers = defaultTriggersConfig();
      triggers.meeting.apps = ['Microsoft Teams', 'Lark'];
      const repos = makeSampleRepos();
      const attention = new AttentionEngine(db, triggers);
      const cards = new CardStore(db, bus, { triggers });

      // 1. P1-14: Insert 1 older `open` card + 205 newer `done` cards; default `list()` (limit 200) MUST still include the open card!
      const openCard = cards.upsertSync({
        thread_key: 'feishu:oc_old_open',
        type: 'ready',
        channel: 'decide',
        lines: ['待拍板老卡片'],
        buttons: [{ id: 'ok', label: '发送', primary: true, action: 'dismiss' }],
      });
      db.updateCardState(openCard.thread_key, 'open', undefined, 1_000);

      for (let i = 0; i < 205; i++) {
        const doneKey = `feishu:oc_done_${i}`;
        cards.upsertSync({
          thread_key: doneKey,
          type: 'ready',
          channel: 'decide',
          lines: [`已完成卡片 ${i}`],
          buttons: [{ id: 'ok', label: '发送', primary: true, action: 'dismiss' }],
        });
        db.updateCardState(doneKey, 'done', { last_outcome: 'ok' }, 10_000 + i);
      }

      const defaultHydrated = cards.list({ limit: 200 });
      assert.equal(defaultHydrated.length, 200);
      assert.equal(
        defaultHydrated[0]?.thread_key,
        'feishu:oc_old_open',
        'R27 P1-14: open decision card MUST sort ahead of 205 newer done cards in default hydration window',
      );

      // 2. P1-8: Execute a real `meego.comment` write, simulate crash mid-Undo (`status: 'undoing'`), recover on startup, and verify reconciliation!
      let checkCommentCalled = 0;
      let deleteCommentCalled = 0;
      const { runner } = makeMockRunner((_cmd, args) => {
        if (args.includes('comment') && !args.includes('check-comment') && !args.includes('delete-comment')) {
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, comment_id: 'c_99' }),
            stderr: '',
          };
        }
        if (args.includes('check-comment')) {
          checkCommentCalled += 1;
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, exists: false, comment_id: 'c_99' }),
            stderr: '',
          };
        }
        if (args.includes('delete-comment')) {
          deleteCommentCalled += 1;
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, deleted: true, comment_id: 'c_99' }),
            stderr: '',
          };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      });
      const executor = new ActionExecutor({
        db,
        cards,
        bus,
        repos,
        triggers,
        runner,
      });

      const commentCard = await cards.upsert({
        thread_key: 'meego:issue:99',
        type: 'ready',
        channel: 'decide',
        lines: ['评论 Meego'],
        buttons: [
          {
            id: 'comment',
            label: '发评论',
            primary: true,
            ops: [
              {
                op: 'meego.comment',
                params: { url: 'https://meego.feishu.cn/p/issue/detail/99', text: '根因已确认' },
              },
            ],
          },
        ],
      });
      const execRes = await executor.execute({
        thread_key: commentCard.thread_key,
        choice: 'comment',
        payload_sha: commentCard.payload_sha,
      });
      assert.equal(execRes.ok, true);
      const ledgerId = execRes.ledger_id!;
      const savedLedger = db.getLedger(ledgerId)!;
      const descId = savedLedger.undo?.[0]?.id ?? 'undo_0_meego.comment';

      const claimedBeforeCrash = db.claimUndoDescriptor(ledgerId, descId);
      assert.equal(claimedBeforeCrash.claimed, true);

      // Recover on startup!
      const recovered = db.recoverOrphanedUndoDescriptors();
      assert.equal(recovered.length, 1);
      assert.equal(
        recovered[0]?.outcome,
        'unknown',
        'R27 P1-8: recovered stranded undo MUST preserve uncertainty (outcome=unknown)',
      );
      assert.equal(recovered[0]?.receipt?.undo_uncertain, true);

      // Retrying `executor.undo(ledgerId)` after restart MUST NOT return `undo_in_progress` — it reconciles via `check-comment`!
      const undoAfterRestart = await executor.undo(ledgerId);
      assert.notEqual(undoAfterRestart.error, 'undo_in_progress');
      assert.equal(undoAfterRestart.ok, true);
      assert.equal(checkCommentCalled, 1, 'R27 P1-8: recovered uncertain Meego undo MUST run check-comment first');
      assert.equal(deleteCommentCalled, 0, 'already-deleted remote comment MUST reconcile cleanly without duplicate delete');
      assert.equal(db.getLedger(ledgerId)?.outcome, 'undone');

      // 3. P1-13: Verify `/api/health` includes configured `meeting.apps` without requiring TCP socket bind
      const srv = createSpyServer({
        db,
        bus,
        cards,
        attention,
        executor,
        meetingApps: triggers.meeting.apps,
      });
      let capturedBody = '';
      let capturedStatus = 0;
      const fakeReq = Object.assign(new EventEmitter(), {
        method: 'GET',
        url: '/api/health',
        headers: {},
      });
      const fakeRes = Object.assign(new EventEmitter(), {
        writableEnded: false,
        destroyed: false,
        writeHead(status: number) {
          capturedStatus = status;
        },
        end(body?: string) {
          capturedBody = body ?? '';
          this.writableEnded = true;
        },
      });
      srv.server.emit('request', fakeReq, fakeRes);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(capturedStatus, 200);
      const healthJson = JSON.parse(capturedBody) as { meeting?: { apps?: string[] } };
      assert.deepEqual(healthJson.meeting?.apps, ['Microsoft Teams', 'Lark']);

      // 4. P1-15: Verify `renderLaunchAgentPlist` generates portable checkout/home/node paths!
      const scriptUrl = new URL('../../scripts/render-launchagent.mjs', import.meta.url).href;
      const { renderLaunchAgentPlist } = (await import(scriptUrl)) as {
        renderLaunchAgentPlist: (opts: {
          repoRoot: string;
          stateDir: string;
          nodeBin: string;
        }) => { xml: string };
      };
      const rendered = renderLaunchAgentPlist({
        repoRoot: '/opt/alice/supamec-checkout',
        stateDir: '/Users/alice/.supamec',
        nodeBin: '/Users/alice/.fnm/node-v24/bin/node',
      });
      assert.equal(rendered.xml.includes('/Users/bytedance'), false, 'R27 P1-15: rendered plist MUST NOT contain hardcoded author paths');
      assert.match(rendered.xml, /\/opt\/alice\/supamec-checkout\/engine\/dist\/src\/main\.js/);
      assert.match(rendered.xml, /\/Users\/alice\/\.supamec\/logs\/engine\.stdout\.log/);
      assert.match(rendered.xml, /\/Users\/alice\/\.fnm\/node-v24\/bin\/node/);

      // 5. Operational Readiness: `initStateDir` & `runDoctorSync` non-destructive bootstrap & validation
      const { initStateDir, runDoctorSync, formatDoctorReport } = await import('../src/doctor.js');
      const docHome = join(tmpDir, 'doctor-home');
      const repoRoot = resolve(process.cwd());
      const preInitReport = runDoctorSync({
        stateDir: docHome,
        repoRoot,
        probeCommand: () => ({ ok: true, path: '/usr/local/bin/mock', version: '1.0.0' }),
        probePythonImports: () => ({ sherpa_onnx: true, mlx_whisper: true, sounddevice: true }),
      });
      assert.equal(preInitReport.ok, true);
      assert.equal(
        preInitReport.checks.find((c) => c.id === 'state_dirs')?.status,
        'warn',
        'doctor before --init warns on missing state dirs without failing hard',
      );

      const init1 = initStateDir({ stateDir: docHome, repoRoot });
      assert.equal(init1.copiedFiles.length, 3, 'first init seeds repos.yaml, triggers.yaml, and memory/USER.md');
      // Customize repos.yaml & verify second `initStateDir` NEVER overwrites user edits!
      const customReposContent = `version: 1\nservices:\n  - id: local-self\n    repo: ${JSON.stringify(repoRoot)}\n    test_cmd: "npm test"\n    focused_test_cmd: "npm test"\n`;
      writeFileSync(join(docHome, 'repos.yaml'), customReposContent, 'utf8');
      const init2 = initStateDir({ stateDir: docHome, repoRoot });
      assert.equal(init2.copiedFiles.length, 0, 're-running init MUST NOT overwrite existing config files');
      assert.equal(readFileSync(join(docHome, 'repos.yaml'), 'utf8'), customReposContent);

      const postInitReport = runDoctorSync({
        stateDir: docHome,
        repoRoot,
        probeCommand: () => ({ ok: true, path: '/usr/local/bin/mock', version: '1.0.0' }),
        probePythonImports: () => ({ sherpa_onnx: true, mlx_whisper: true, sounddevice: true }),
      });
      assert.equal(postInitReport.ok, true);
      assert.equal(postInitReport.checks.find((c) => c.id === 'state_dirs')?.status, 'ok');
      assert.equal(postInitReport.checks.find((c) => c.id === 'repos_yaml')?.status, 'ok');
      assert.equal(
        postInitReport.checks.find((c) => c.id === 'triggers_yaml')?.status,
        'warn',
        'seeded example triggers.yaml surfaces warn for human placeholder IDs (ou_xxx / oc_alert_xxx)',
      );
      assert.match(formatDoctorReport(postInitReport), /SupaMec Doctor/);

      // Corrupt YAML -> `runDoctorSync` reports hard `fail` (`ok === false`)
      writeFileSync(join(docHome, 'repos.yaml'), 'version: "not-a-number"\n', 'utf8');
      const badYamlReport = runDoctorSync({
        stateDir: docHome,
        repoRoot,
        probeCommand: () => ({ ok: true, path: '/usr/local/bin/mock', version: '1.0.0' }),
        probePythonImports: () => ({ sherpa_onnx: true, mlx_whisper: true, sounddevice: true }),
      });
      assert.equal(badYamlReport.ok, false);
      assert.equal(badYamlReport.checks.find((c) => c.id === 'repos_yaml')?.status, 'fail');
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
