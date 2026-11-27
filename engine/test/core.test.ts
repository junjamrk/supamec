import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AttentionEngine } from '../src/attention.js';
import { EventBus } from '../src/bus.js';
import { CardStore, renderFeishuInteractiveCard } from '../src/cards.js';
import {
  bindServiceMatch,
  defaultReposConfig,
  defaultTriggersConfig,
  expandHome,
  loadReposConfig,
  loadTriggersConfig,
  saveReposConfig,
} from '../src/config.js';
import { formatDay, SpyDb } from '../src/db.js';
import { ActionExecutor } from '../src/execute.js';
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
      worktree_root: '~/.aiu-spy/worktrees',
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
    async run(cmd, args) {
      calls.push({ cmd, args: [...args] });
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

function makeMockWorktree(rebaseOk = true, conflicts: string[] = []): WorktreePort {
  return {
    async fetch() {},
    async create() {},
    async remove() {},
    async rebaseDryRun() {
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
      return 'deadbeef';
    },
    async commitAll() {
      return 'cafebabe';
    },
    async push() {},
  };
}

describe('SpyDb schema & Config/Router', () => {
  it('creates all 14 SQLite tables and handles config YAML round-trip + repo routing', () => {
    const db = new SpyDb(':memory:');
    try {
      const tables = db.listTables();
      const expected = [
        'attention',
        'cards',
        'cursors',
        'events',
        'fingerprints',
        'grants',
        'jobs',
        'ledger',
        'meeting_entries',
        'meetings',
        'metrics',
        'policies',
        'user_state',
        'waits',
      ];
      assert.deepEqual(tables, expected);
      assert.equal(tables.length, 14);
    } finally {
      db.close();
    }

    assert.ok(!expandHome('~/test-dir').startsWith('~'));
    const dir = mkdtempSync(join(tmpdir(), 'aiu-spy-cfg-'));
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

      const chooseCard = router.buildChooseRepoCard({
        threadKey: 'soc:unknown',
        scenario: 's2_soc',
        title: 'RC_UNKNOWN_999',
        matchField: 'soc_rules',
        matchValue: 'RC_UNKNOWN_999',
        reason: 'SOC 告警未命中已有规则',
      });
      assert.equal(chooseCard.type, 'choose');
      assert.ok(chooseCard.lines.length <= 5);
      assert.ok(chooseCard.buttons.length <= 3);
      assert.equal(chooseCard.buttons[0]?.ops?.[0]?.op, 'config.bind_repo');

      const bound = bindServiceMatch(reloaded, 'risk-gateway', 'soc_rules', 'RC_UNKNOWN_999', reposPath);
      router.updateConfig(bound);
      assert.equal(router.route({ soc_rule: 'RC_UNKNOWN_999' })?.service.id, 'risk-gateway');
      assert.ok(
        loadReposConfig(reposPath)
          .services.find((s) => s.id === 'risk-gateway')
          ?.match.soc_rules?.includes('RC_UNKNOWN_999'),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Gate: Single-Flight, 50-alert storm, cooldown, ignore & budget', () => {
  it('handles atomic Single-Flight claims and collapses a 50-alert storm across 3 fingerprints into 3 jobs', () => {
    let now = 1_700_000_000_000;
    const db = new SpyDb(':memory:');
    const triggers = defaultTriggersConfig();
    triggers.soc.group_wait_s = 45;
    triggers.soc.cooldown_min = 60;
    const gate = new Gate(db, triggers, () => now);

    try {
      // Atomic Single-Flight race test on a single fingerprint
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

      // 50-alert storm across 3 distinct fingerprints within 30s
      const stormFps = [
        gate.computeSocFingerprint({ rule_id: 'RC_FREQ_1', service: 'svc-a', error: 'ErrA: boom' }),
        gate.computeSocFingerprint({ rule_id: 'RC_FREQ_2', service: 'svc-b', error: 'ErrB: boom' }),
        gate.computeSocFingerprint({ rule_id: 'RC_BLOCK_3', service: 'svc-c', error: 'ErrC: boom' }),
      ];

      const counts = [20, 15, 15]; // 50 alerts total
      for (let i = 0; i < stormFps.length; i += 1) {
        const fp = stormFps[i]!;
        const count = counts[i]!;
        for (let k = 0; k < count; k += 1) {
          const decision = gate.ingestAlert({
            fp,
            jobId: `storm_${i}_${k}`,
            now: now + k * 1000, // all within 30s < 45s group_wait
          });
          assert.equal(decision.action, 'wait');
        }
      }

      // Advance past group_wait_s (45s) -> flush should claim EXACTLY 3 jobs!
      now += 46_000;
      let jobSeq = 0;
      const claimedJobs = gate.flushDueGroupWaits(() => `claimed_${++jobSeq}`, now);
      assert.equal(claimedJobs.length, 3);
      assert.equal(claimedJobs.find((j) => j.fp === stormFps[0])?.hits, 19);
      assert.equal(claimedJobs.find((j) => j.fp === stormFps[1])?.hits, 14);
      assert.equal(claimedJobs.find((j) => j.fp === stormFps[2])?.hits, 14);

      // Extra alerts while inflight are merged (+1)
      const inflightMerge = gate.ingestAlert({ fp: stormFps[0]!, jobId: 'late_1', now: now + 1000 });
      assert.equal(inflightMerge.action, 'merge');
      if (inflightMerge.action === 'merge') {
        assert.equal(inflightMerge.reason, 'inflight');
        assert.equal(inflightMerge.hits, 20);
      }

      // Complete job -> enters 60 min cooldown; alerts during cooldown are suppressed & merged
      gate.completeFingerprint(stormFps[0]!, now + 5000);
      const cooldownMerge = gate.ingestAlert({
        fp: stormFps[0]!,
        jobId: 'cooldown_1',
        now: now + 10 * 60_000,
      });
      assert.equal(cooldownMerge.action, 'merge');
      if (cooldownMerge.action === 'merge') {
        assert.equal(cooldownMerge.reason, 'cooldown');
        assert.equal(cooldownMerge.hits, 21);
      }

      // After 60 min cooldown expires -> new job can claim cleanly
      const afterCooldown = gate.ingestAlert({
        fp: stormFps[0]!,
        jobId: 'post_cooldown_job',
        now: now + 61 * 60_000,
      });
      assert.equal(afterCooldown.action, 'claim');

      // Ignore rules & P0 & budget checks
      assert.equal(gate.shouldIgnoreMessage({ text: '收到' }).ignore, true);
      assert.equal(gate.shouldIgnoreMessage({ text: '好的' }).ignore, true);
      assert.equal(gate.shouldIgnoreMessage({ text: '正常问题', isBot: true }).ignore, true);
      assert.equal(gate.shouldIgnoreMessage({ text: '正常问题', isMuted: true }).ignore, true);
      assert.equal(gate.shouldIgnoreMessage({ text: '线上接口报错了，帮忙看下' }).ignore, false);
      assert.equal(gate.isP0Alert({ rule_id: 'RC_BLOCK_PAY' }), true);
      assert.equal(gate.isP0Alert({ rule_id: 'RC_LOW', rate_per_min: 120 }), true);
      assert.equal(gate.isP0Alert({ rule_id: 'RC_LOW', rate_per_min: 5 }), false);

      // Budget lane concurrency check
      db.createJob({
        id: 'j1',
        scenario: 's1_reply',
        fp: null,
        thread_key: 'chat:1',
        service: null,
        worktree: null,
        state: 'running',
        codex_thread: null,
      });
      db.createJob({
        id: 'j2',
        scenario: 's1_reply',
        fp: null,
        thread_key: 'chat:2',
        service: null,
        worktree: null,
        state: 'running',
        codex_thread: null,
      });
      assert.equal(gate.checkBudget('reply', now).allowed, false);
      assert.equal(gate.checkBudget('fix', now).allowed, true);
    } finally {
      db.close();
    }
  });
});

describe('AttentionEngine: scoring, active_hours, user_state, cap, calibration, delivery & ledger', () => {
  it('enforces deterministic formula, calibration unlock, cap<=3 (P0 exempt), single-device delivery, and ledger format', () => {
    // Wednesday 2026-04-15 14:00 local time (workday inside 09:00-21:00)
    const workdayTs = new Date(2026, 3, 15, 14, 0, 0).getTime();
    // Wednesday 2026-04-15 22:30 local time (outside active_hours)
    const lateNightTs = new Date(2026, 3, 15, 22, 30, 0).getTime();
    // Saturday 2026-04-18 14:00 local time (weekend)
    const weekendTs = new Date(2026, 3, 18, 14, 0, 0).getTime();

    const db = new SpyDb(':memory:');
    const triggers = defaultTriggersConfig();
    triggers.feishu.boss = ['ou_boss'];
    const attention = new AttentionEngine(db, triggers, () => workdayTs);

    try {
      // 1. Calibration mode (<10 samples stays Decide with calibrationPending + wouldInterrupt)
      const beforeCal = attention.evaluate({
        senderId: 'ou_boss',
        intent: 'decision', // 3 * 3 * 1 = 9 -> raw interrupt
        now: workdayTs,
      });
      assert.equal(beforeCal.score, 9);
      assert.equal(beforeCal.rawChannel, 'interrupt');
      assert.equal(beforeCal.channel, 'decide');
      assert.equal(beforeCal.wouldInterrupt, true);
      assert.equal(beforeCal.calibrationPending, true);

      // 9 positive samples -> still <10, stays Decide
      for (let i = 0; i < 9; i += 1) {
        db.recordCalibrationVote(`cal_${i}`, true, workdayTs);
      }
      assert.equal(attention.isCalibrationUnlocked(workdayTs), false);

      // 10th sample negative (9/10 = 90% >= 80%) -> wait: let's first test 7/10 = 70% stays locked!
      // Reset with 3 negatives so 9 pos + 3 neg = 12 samples, 75% < 80% -> still locked!
      for (let i = 0; i < 3; i += 1) {
        db.recordCalibrationVote(`cal_neg_${i}`, false, workdayTs);
      }
      assert.equal(attention.isCalibrationUnlocked(workdayTs), false);
      assert.equal(
        attention.evaluate({ senderId: 'ou_boss', intent: 'decision', now: workdayTs }).channel,
        'decide',
      );

      // Add 3 more positives -> 12/15 = 80% >= 80% & >=10 samples -> UNLOCKED!
      for (let i = 0; i < 3; i += 1) {
        db.recordCalibrationVote(`cal_pos_extra_${i}`, true, workdayTs);
      }
      assert.equal(attention.isCalibrationUnlocked(workdayTs), true);
      const afterCal = attention.evaluate({
        senderId: 'ou_boss',
        intent: 'decision',
        now: workdayTs,
      });
      assert.equal(afterCal.channel, 'interrupt');
      assert.equal(afterCal.calibrationPending, false);

      // 2. Deterministic tiers
      assert.equal(
        attention.evaluate({ isVip: true, intent: 'question', now: workdayTs }).channel,
        'decide', // 2 * 2 * 1 = 4
      );
      assert.equal(
        attention.evaluate({ intent: 'inform', now: workdayTs }).channel,
        'digest', // 1 * 1 * 1 = 1
      );
      assert.equal(
        attention.evaluate({ intent: 'chatter', now: workdayTs }).channel,
        'silent', // 1 * 0 * 1 = 0
      );
      assert.equal(
        attention.evaluate({ isBot: true, intent: 'decision', now: workdayTs }).channel,
        'silent', // 0 * 3 * 1 = 0
      );

      // 3. Active hours & weekends: only P0 interrupts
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
      assert.equal(
        attention.evaluate({ intent: 'decision', isP0: true, now: weekendTs }).channel,
        'interrupt',
      );

      // 4. User state modifiers: in_meeting suspends non-P0; deep coding IDE raises threshold 1 tier
      const inMeetingState = db.setUserState(
        { idle: 5, front_app: 'Lark', mic_busy: true, locked: false, focus: '', in_meeting: true },
        workdayTs,
      );
      assert.equal(
        attention.evaluate({
          senderId: 'ou_boss',
          intent: 'decision',
          userState: inMeetingState,
          now: workdayTs,
        }).channel,
        'decide',
      );
      assert.equal(
        attention.evaluate({
          intent: 'decision',
          isP0: true,
          userState: inMeetingState,
          now: workdayTs,
        }).channel,
        'interrupt',
      );

      const codingState = db.setUserState(
        { idle: 2, front_app: 'Cursor', mic_busy: false, locked: false, focus: '', in_meeting: false },
        workdayTs,
      );
      assert.equal(
        attention.evaluate({
          senderId: 'ou_boss',
          intent: 'decision',
          userState: codingState,
          now: workdayTs,
        }).channel,
        'decide',
      );

      // Single-device delivery
      assert.equal(attention.selectDeliveryTarget(codingState), 'mac');
      assert.equal(attention.selectDeliveryTarget(inMeetingState), 'remote');
      assert.equal(
        attention.selectDeliveryTarget({ ...codingState, idle: 120 }),
        'remote',
      );
      assert.equal(
        attention.selectDeliveryTarget({ ...codingState, locked: true }),
        'remote',
      );

      // Clear coding app to active non-IDE app so cap test hits real interrupts
      const normalMac = db.setUserState(
        { idle: 10, front_app: 'Safari', mic_busy: false, locked: false, focus: '', in_meeting: false },
        workdayTs,
      );

      // 5. Workday interrupt cap <= 3 (P0 exempt)
      for (let i = 0; i < 3; i += 1) {
        const dec = attention.evaluate({
          senderId: 'ou_boss',
          intent: 'decision',
          userState: normalMac,
          now: workdayTs,
        });
        assert.equal(dec.channel, 'interrupt');
        attention.recordChannelEvent('interrupt', { isP0: false, now: workdayTs });
      }
      const overflow = attention.evaluate({
        senderId: 'ou_boss',
        intent: 'decision',
        userState: normalMac,
        now: workdayTs,
      });
      assert.equal(overflow.channel, 'decide');
      assert.equal(overflow.wouldInterrupt, true);

      // P0 still interrupts even when cap is full!
      const p0AfterCap = attention.evaluate({
        intent: 'decision',
        isP0: true,
        userState: normalMac,
        now: workdayTs,
      });
      assert.equal(p0AfterCap.channel, 'interrupt');

      // 6. Digest <= 7 lines & 18:00 evening attention ledger string format
      const day = formatDay(workdayTs);
      db.incrementAttention('decide', 7, day);
      db.incrementAttention('decide_handled', 6, day);
      db.incrementAttention('silent', 41, day);
      db.incrementAttention('auto_collapsed', 3, day);
      db.incrementAttention('grant_auto', 5, day);
      db.incrementAttention('accepted', 6, day);
      db.incrementAttention('dismissed', 1, day);

      const evening = attention.formatEveningLedger(day);
      assert.equal(
        evening.text,
        '打断 3｜待决 7（已处理 6）｜静默搞定 41｜自动撤销 3｜自动执行 5｜采纳率 86%',
      );

      const digest = attention.formatDigest('09:30', {
        day,
        meetings: [{ title: '风控周会', preloaded: true }],
        extraLines: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
      });
      assert.ok(digest.length <= 7);
    } finally {
      db.close();
    }
  });
});

describe('CardStore: <=5 lines / <=3 buttons, thread_key upsert preserving feishu_msg_id', () => {
  it('enforces limits, upgrades in-place preserving feishu_msg_id, and renders compact Feishu card', async () => {
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const { notifier, patched } = makeMockNotifier();
    const cards = new CardStore(db, bus, { notifier });
    const events: BusEvent[] = [];
    bus.subscribe((e) => events.push(e));

    try {
      const initial = await cards.upsert({
        thread_key: 'soc:fp1',
        type: 'choose',
        channel: 'interrupt',
        lines: [
          '【SOC·risk-gateway】P0 封控误杀，建议回滚',
          '证据：日志 150/min · SHA abc123',
          '已做：Phase A 根因分析完成',
          '止血：回滚或临时白名单',
          '多余行会被裁剪',
          '因为：P0 告警 RC_BLOCK_LOGIN_1',
        ],
        buttons: [
          { id: 'revert', label: '回滚·推荐', primary: true },
          { id: 'allowlist', label: '临时白名单' },
          { id: 'me', label: '我来' },
          { id: 'extra', label: '会被裁剪的第4按钮' },
        ],
        feishu_msg_id: 'om_feishu_card_99',
      });

      assert.equal(initial.lines.length, 5);
      assert.equal(initial.lines[4], '因为：P0 告警 RC_BLOCK_LOGIN_1');
      assert.equal(initial.buttons.length, 3);
      assert.equal(initial.feishu_msg_id, 'om_feishu_card_99');

      // Render Feishu interactive card (<=3 lines, <=2 buttons)
      const feishuJson = renderFeishuInteractiveCard(initial) as {
        schema: string;
        body: { elements: Array<{ tag: string; columns?: unknown[] }> };
      };
      assert.equal(feishuJson.schema, '2.0');
      const colSet = feishuJson.body.elements.find((el) => el.tag === 'column_set');
      assert.equal(colSet?.columns?.length, 2);

      // Phase B in-place upgrade WITHOUT passing feishu_msg_id -> MUST preserve om_feishu_card_99 and patch!
      const upgraded = await cards.upsert({
        thread_key: 'soc:fp1',
        type: 'ready',
        channel: 'interrupt',
        lines: [
          '【SOC·risk-gateway】已修：空指针判空',
          '证据：红测→绿灯 · Review 0 硬伤',
          '已做：复现单测 + 修复 + 双轴评审',
          'diff：2 文件 +14/-3',
          '因为：P0 告警 RC_BLOCK_LOGIN_1',
        ],
        buttons: [
          { id: 'pr', label: '提 PR', primary: true },
          { id: 'diff', label: '看 diff' },
          { id: 'drop', label: '丢弃' },
        ],
      });

      assert.equal(upgraded.type, 'ready');
      assert.equal(upgraded.feishu_msg_id, 'om_feishu_card_99');
      assert.ok(patched.length >= 2);
      assert.equal(patched[patched.length - 1]?.messageId, 'om_feishu_card_99');
      assert.ok(events.some((e) => e.type === 'card.upsert'));
      assert.ok(events.some((e) => e.type === 'badge'));
    } finally {
      db.close();
    }
  });
});

describe('ActionExecutor: idempotency, freshness CAS, unknown timeout, Earned Grant & undo', () => {
  it('deduplicates concurrent and sequential double-clicks into a single outbound call', async () => {
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const { runner, calls } = makeMockRunner(async () => {
      await new Promise((r) => setTimeout(r, 15));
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
      await cards.upsert({
        thread_key: 'feishu:oc_1:m1',
        type: 'ready',
        channel: 'decide',
        lines: ['【私聊·张三】今晚 8 点前发版', '证据：排期文档', '已做：核对发版日历', '草稿：今晚 8 点前发版', '因为：VIP 提问'],
        buttons: [
          {
            id: 'send',
            label: '发送',
            primary: true,
            ops: [
              {
                op: 'feishu.reply',
                grant_kind: 'feishu.simple_reply',
                target: 'oc_1',
                params: { message_id: 'om_in_1' },
              },
            ],
          },
        ],
        detail: { chat_id: 'oc_1', message_id: 'om_in_1', draft: '今晚 8 点前发版' },
      });

      // Concurrent double-click from Mac + PWA simultaneously
      const [r1, r2] = await Promise.all([
        executor.execute({ thread_key: 'feishu:oc_1:m1', choice: 'send', via: 'mac' }),
        executor.execute({ thread_key: 'feishu:oc_1:m1', choice: 'send', via: 'web' }),
      ]);
      // Sequential 3rd click
      const r3 = await executor.execute({ thread_key: 'feishu:oc_1:m1', choice: 'send', via: 'feishu' });

      assert.equal(calls.length, 1);
      assert.equal(r1.ok, true);
      assert.equal(r1.ledger_id, r2.ledger_id);
      assert.equal(r1.ledger_id, r3.ledger_id);
      assert.equal(r2.deduped, true);
      assert.equal(r3.deduped, true);
    } finally {
      db.close();
    }
  });

  it('auto-collapses on Freshness CAS failure (human replied / alert recovered / rebase conflict)', async () => {
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const { runner, calls } = makeMockRunner(() => ({
      code: 0,
      stdout: JSON.stringify({ message_id: 'should_not_send' }),
      stderr: '',
    }));

    const freshness: FreshnessProbe = {
      async hasHumanReply(chatId) {
        return chatId === 'oc_replied';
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
      worktree: makeMockWorktree(false, ['src/sku.ts']),
    });

    try {
      // 1. Human already replied
      await cards.upsert({
        thread_key: 'chat:replied',
        type: 'ready',
        channel: 'decide',
        lines: ['草稿'],
        buttons: [
          {
            id: 'send',
            label: '发送',
            primary: true,
            ops: [{ op: 'feishu.reply', params: { message_id: 'm1', text: 'hi' } }],
          },
        ],
        detail: { chat_id: 'oc_replied', message_id: 'm1', draft: 'hi' },
      });
      const resReply = await executor.execute({ thread_key: 'chat:replied', choice: 'send' });
      assert.equal(resReply.ok, false);
      assert.equal(resReply.collapsed, true);
      assert.equal(cards.get('chat:replied')?.state, 'collapsed');

      // 2. Alert already recovered
      await cards.upsert({
        thread_key: 'soc:recovered',
        type: 'ready',
        channel: 'decide',
        lines: ['告警修复'],
        buttons: [
          {
            id: 'mitigate',
            label: '放行',
            primary: true,
            ops: [{ op: 'mitigation.cmd', params: { cmd: 'opscli ok' } }],
          },
        ],
        detail: { alert_recovered: true },
      });
      const resAlert = await executor.execute({ thread_key: 'soc:recovered', choice: 'mitigate' });
      assert.equal(resAlert.collapsed, true);

      // 3. Rebase conflict
      await cards.upsert({
        thread_key: 'meego:conflict',
        type: 'ready',
        channel: 'decide',
        lines: ['提 PR'],
        buttons: [
          {
            id: 'pr',
            label: '提 PR',
            primary: true,
            ops: [{ op: 'git.draft_pr', params: { title: 'fix sku' } }],
          },
        ],
        detail: { worktree_path: '/tmp/fake-wt', branch: 'spy/fix', base_branch: 'main' },
      });
      const resRebase = await executor.execute({ thread_key: 'meego:conflict', choice: 'pr' });
      assert.equal(resRebase.collapsed, true);
      assert.match(resRebase.collapse_reason ?? '', /冲突/);

      // Zero outbound commands should have fired!
      assert.equal(calls.length, 0);
    } finally {
      db.close();
    }
  });

  it('marks timeout or missing receipt as unknown without ever auto-retrying', async () => {
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    const { runner, calls } = makeMockRunner(() => ({
      code: 0,
      stdout: '',
      stderr: '',
      timedOut: true,
    }));
    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: defaultReposConfig(),
      runner,
    });

    try {
      await cards.upsert({
        thread_key: 'chat:timeout',
        type: 'ready',
        channel: 'decide',
        lines: ['【私聊·李四】确认排期', '证据：文档', '已做：核对', '草稿：周四上线', '因为：提问'],
        buttons: [
          {
            id: 'send',
            label: '发送',
            primary: true,
            ops: [{ op: 'feishu.reply', params: { message_id: 'm_t1' } }],
          },
        ],
        detail: { message_id: 'm_t1', draft: '周四上线' },
      });

      const res = await executor.execute({ thread_key: 'chat:timeout', choice: 'send' });
      assert.equal(res.ok, false);
      assert.equal(res.outcome, 'unknown');
      assert.equal(calls.length, 1); // NEVER retried!
      const updated = cards.get('chat:timeout')!;
      assert.equal(updated.detail.last_outcome, 'unknown');
      assert.ok(updated.lines.some((l) => l.includes('结果不确定')));
    } finally {
      db.close();
    }
  });

  it('triggers Earned Grant after 5 unedited approvals, resets on edit/undo, blocks forbidden kinds, auto-executes, and undoes cleanly', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-spy-grant-'));
    const db = new SpyDb(':memory:');
    const bus = new EventBus();
    const triggers = defaultTriggersConfig();
    const cards = new CardStore(db, bus, { triggers });
    let msgCounter = 0;
    const { runner, calls } = makeMockRunner((cmd, args) => {
      if (cmd === 'lark-cli' && args.includes('+messages-reply')) {
        msgCounter += 1;
        return { code: 0, stdout: JSON.stringify({ message_id: `om_out_${msgCounter}` }), stderr: '' };
      }
      if (cmd === 'lark-cli' && args.includes('delete')) {
        return { code: 0, stdout: JSON.stringify({ deleted: true }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    const executor = new ActionExecutor({
      db,
      cards,
      bus,
      triggers,
      repos: makeSampleRepos(),
      stateDir,
      runner,
    });

    const makeReplyCard = (idx: number) =>
      cards.upsert({
        thread_key: `feishu:oc_vip:m_${idx}`,
        type: 'ready',
        channel: 'decide',
        lines: [`【私聊·王五】回复 #${idx}`, '证据：上下文', '已做：起草', '草稿：好的收到，下午同步', '因为：VIP'],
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
        detail: {
          chat_id: 'oc_vip',
          message_id: `om_in_${idx}`,
          draft: '好的收到，下午同步',
          original_draft: '好的收到，下午同步',
        },
      });

    try {
      // 3 unedited approvals
      for (let i = 1; i <= 3; i += 1) {
        const c = await makeReplyCard(i);
        assert.equal(c.grant_offer, false);
        const r = await executor.execute({ thread_key: c.thread_key, choice: 'send' });
        assert.equal(r.ok, true);
      }
      assert.equal(db.getUneditedApprovalStreak('feishu.simple_reply', 'oc_vip'), 3);

      // 4th approval WITH draft edit -> resets streak to 0 and records style diff!
      const editedCard = await makeReplyCard(4);
      const editRes = await executor.execute({
        thread_key: editedCard.thread_key,
        choice: 'send',
        edits: { draft: '好，我下午 3 点同步你' },
      });
      assert.equal(editRes.ok, true);
      assert.equal(db.getUneditedApprovalStreak('feishu.simple_reply', 'oc_vip'), 0);
      assert.equal(db.listStyleDiffs().length, 1);

      // Now 5 consecutive unedited approvals
      for (let i = 5; i <= 9; i += 1) {
        const c = await makeReplyCard(i);
        assert.equal(c.grant_offer, false);
        await executor.execute({ thread_key: c.thread_key, choice: 'send' });
      }
      assert.equal(db.getUneditedApprovalStreak('feishu.simple_reply', 'oc_vip'), 5);

      // 10th card automatically surfaces grant_offer = true!
      const tenthCard = await makeReplyCard(10);
      assert.equal(tenthCard.grant_offer, true);

      // Forbidden grant kinds MUST be blocked!
      assert.throws(() => executor.grant('mitigation.cmd', 'risk-gateway'));
      assert.throws(() => executor.grant('git.push_pr', 'risk-gateway'));

      // Grant feishu.simple_reply for oc_vip
      const g = executor.grant('feishu.simple_reply', 'oc_vip', { dailyCap: 2 });
      assert.equal(g.kind, 'feishu.simple_reply');

      // Auto-execute allowed card via grant
      const autoCard = await makeReplyCard(11);
      assert.equal(autoCard.grant_offer, false); // Already granted -> no offer prompt
      const autoRes = await executor.tryAutoExecuteWithGrant(autoCard);
      assert.ok(autoRes !== null);
      assert.equal(autoRes.ok, true);
      assert.equal(cards.get(autoCard.thread_key)?.state, 'collapsed');
      assert.match(cards.get(autoCard.thread_key)?.detail.collapse_reason ?? '', /已自动执行/);

      // Card with mitigation or git.push_pr MUST NEVER auto-execute
      const prodCard = await cards.upsert({
        thread_key: 'soc:prod_1',
        type: 'ready',
        channel: 'interrupt',
        lines: ['止血'],
        buttons: [
          {
            id: 'run',
            label: '回滚',
            primary: true,
            ops: [{ op: 'mitigation.cmd', grant_kind: 'feishu.simple_reply', target: 'oc_vip', params: { cmd: 'opscli rollback' } }],
          },
        ],
      });
      assert.equal(await executor.tryAutoExecuteWithGrant(prodCard), null);

      // Undo the auto-executed Feishu reply -> calls lark-cli delete, marks ledger undone, breaks streak!
      const undoRes = await executor.undo(autoRes.ledger_id);
      assert.equal(undoRes.ok, true);
      assert.equal(undoRes.ledger?.outcome, 'undone');
      assert.ok(calls.some((c) => c.cmd === 'lark-cli' && c.args.includes('delete')));
      assert.equal(db.getUneditedApprovalStreak('feishu.simple_reply', 'oc_vip'), 0);

      // memory.apply_style + undo
      await cards.upsert({
        thread_key: 'style:1',
        type: 'ready',
        channel: 'decide',
        lines: ['写入回复风格'],
        buttons: [
          {
            id: 'apply',
            label: '写入',
            primary: true,
            ops: [{ op: 'memory.apply_style', params: { rule: '回复不超过两句话，直接给时间点' } }],
          },
        ],
      });
      const styleRes = await executor.execute({ thread_key: 'style:1', choice: 'apply' });
      assert.equal(styleRes.ok, true);
      const userMd = join(stateDir, 'memory', 'USER.md');
      assert.ok(existsSync(userMd));
      assert.match(readFileSync(userMd, 'utf8'), /回复不超过两句话/);
      await executor.undo(styleRes.ledger_id);
      assert.doesNotMatch(readFileSync(userMd, 'utf8'), /回复不超过两句话/);
    } finally {
      db.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe('HTTP REST + SSE Server round-trip', () => {
  it('serves static files safely, streams SSE events, and handles all REST API routes', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'aiu-spy-web-'));
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>AIU-SPY</title>', 'utf8');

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

    const httpSrv = createSpyServer({
      db,
      bus,
      cards,
      attention,
      executor,
      webDir,
      notifier,
      heartbeatMs: 500,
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

      // Static index & path traversal guard
      const indexRes = await fetch(`${url}/`);
      assert.equal(indexRes.status, 200);
      assert.match(await indexRes.text(), /AIU-SPY/);

      const travRes = await fetch(`${url}/%2e%2e/package.json`);
      assert.ok(travRes.status === 403 || travRes.status === 404);

      // Health
      const health = (await (await fetch(`${url}/api/health`)).json()) as { ok: boolean; db_tables: number };
      assert.equal(health.ok, true);
      assert.equal(health.db_tables, 14);

      // Connect SSE stream
      const sseRes = await fetch(`${url}/api/stream`, { signal: ac.signal });
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
      const reader = sseRes.body!.getReader();
      sseReader = reader;
      const decoder = new TextDecoder();
      let sseBuffer = '';

      const readUntil = async (needle: string, timeoutMs = 3000): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (!sseBuffer.includes(needle)) {
          if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for SSE chunk containing "${needle}". Got:\n${sseBuffer}`);
          }
          const { value, done } = await reader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });
        }
      };

      await readUntil('event: badge');

      // Create a card & check GET /api/cards & GET /api/cards/:key
      await cards.upsert({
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

      const cardsRes = (await (await fetch(`${url}/api/cards?channel=decide&state=open`)).json()) as {
        cards: Card[];
      };
      assert.equal(cardsRes.cards.length, 1);
      const singleCard = (await (await fetch(`${url}/api/cards/${encodeURIComponent('meego:4521')}`)).json()) as Card;
      assert.equal(singleCard.thread_key, 'meego:4521');

      // Execute + Ledger + Undo
      const execRes = (await (
        await fetch(`${url}/api/execute`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ thread_key: 'meego:4521', choice: 'send', via: 'web' }),
        })
      ).json()) as { ok: boolean; ledger_id: string };
      assert.equal(execRes.ok, true);

      const ledgerList = (await (await fetch(`${url}/api/ledger`)).json()) as { ledger: Array<{ id: string }> };
      assert.equal(ledgerList.ledger.length, 1);

      const undoRes = (await (
        await fetch(`${url}/api/undo/${encodeURIComponent(execRes.ledger_id)}`, { method: 'POST' })
      ).json()) as { ok: boolean };
      assert.equal(undoRes.ok, true);

      // Handoff SSE streaming
      const handoffRes = (await (
        await fetch(`${url}/api/handoff`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ thread_key: 'meego:4521', text: '再加一个空数组边界单测' }),
        })
      ).json()) as { ok: boolean; output: string };
      assert.equal(handoffRes.ok, true);
      assert.match(handoffRes.output, /part2/);
      await readUntil('event: handoff.chunk');

      // Grants POST / GET / DELETE + forbidden 400
      const badGrant = await fetch(`${url}/api/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'git.push_pr', target: 'risk-gateway' }),
      });
      assert.equal(badGrant.status, 400);

      const goodGrant = await fetch(`${url}/api/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'meego.comment', target: 'checkout-web' }),
      });
      assert.equal(goodGrant.status, 200);
      const grantsData = (await (await fetch(`${url}/api/grants`)).json()) as { grants: unknown[] };
      assert.equal(grantsData.grants.length, 1);

      const delGrant = await fetch(`${url}/api/grant?kind=meego.comment&target=checkout-web`, {
        method: 'DELETE',
      });
      assert.equal(delGrant.status, 200);

      // State & Attention
      const statePost = (await (
        await fetch(`${url}/api/state`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idle: 8, front_app: 'Safari', locked: false, in_meeting: false }),
        })
      ).json()) as { delivery: string };
      assert.equal(statePost.delivery, 'mac');

      const attRes = (await (await fetch(`${url}/api/attention`)).json()) as { ledger_text: string };
      assert.match(attRes.ledger_text, /打断/);

      // Meeting whispers (Watch nudge ONLY on 'mentioned'!), transcript, bookmark & GET
      await fetch(`${url}/api/meeting/mtg_1/whisper`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'gap', text: '回滚方案是什么？', topic: 'rollback', confidence: 0.9 }),
      });
      assert.equal(watchNudges.length, 0);

      await fetch(`${url}/api/meeting/mtg_1/whisper`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'mentioned', text: '被问排期：周四联调', topic: 'schedule', confidence: 0.95 }),
      });
      assert.equal(watchNudges.length, 1);
      await readUntil('event: whisper');

      await fetch(`${url}/api/meeting/mtg_1/transcript`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ track: 'them', text: '这个 QPS 能撑 5k 吗？', confidence: 0.92 }),
      });
      await readUntil('event: transcript');

      const bmRes = (await (
        await fetch(`${url}/api/meeting/mtg_1/bookmark`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).json()) as { ok: boolean; whisper: { bookmarked: boolean } };
      assert.equal(bmRes.ok, true);
      assert.equal(bmRes.whisper.bookmarked, true);

      const mtgDetails = (await (await fetch(`${url}/api/meeting/mtg_1`)).json()) as {
        whispers: unknown[];
        transcripts: unknown[];
        bookmarks: unknown[];
      };
      assert.equal(mtgDetails.whispers.length, 2);
      assert.equal(mtgDetails.transcripts.length, 1);
      assert.equal(mtgDetails.bookmarks.length, 1);

      // Ear status & Spec start
      await fetch(`${url}/api/ear/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ meeting_id: 'mtg_1', ok: false, alert: '系统音频无输入' }),
      });
      await readUntil('event: ear.status');
      assert.equal(cards.getBadgeCounts().ear_alert, true);

      const specRes = (await (
        await fetch(`${url}/api/spec/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '支持风控灰度开关' }),
        })
      ).json()) as { ok: boolean; card: Card };
      assert.equal(specRes.ok, true);
      assert.match(specRes.card.thread_key, /^spec:/);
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
