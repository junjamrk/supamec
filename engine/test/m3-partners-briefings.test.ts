import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { EventBus } from '../src/bus.js';
import {
  handleTwinV1HttpRequest,
  TwinV1Service,
  type ClueRecordV1,
  type MeetingHudHintV1,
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
  const jsonStart = rawText.indexOf('{');
  const json = jsonStart >= 0 ? (JSON.parse(rawText.slice(jsonStart)) as Record<string, unknown>) : {};
  return { status: res.statusCode, json };
}

describe('M3 End-to-End Verification: Resident Coding Partner, Meeting Advisor HUD & Proactive Briefings', () => {
  it('1. Resident Coding Partner: <=2.5k Context Pack, ThreadMemoryMode=disabled, terminal isolation, Clue linkage & Draft MR autonomy', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiu-m3-dev-'));
    const repoDir = join(tmp, 'sample-repo');
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    mkdirSync(join(repoDir, 'src'), { recursive: true });
    writeFileSync(join(repoDir, '.git/HEAD'), 'abc1234567890def\n', 'utf8');
    writeFileSync(
      join(repoDir, 'src/payment-router.ts'),
      `export function settlePaymentOrder(orderId: string): boolean {\n  return orderId.length > 0;\n}\n`,
      'utf8',
    );

    const twin = new TwinV1Service({
      stateDir: tmp,
      authorizedRepos: { 'payment-repo': repoDir },
    });

    try {
      // Seed an agreed code decision
      twin.store.upsertCodeDecision({
        id: 'dec_settle_retry',
        repo: 'payment-repo',
        title: '支付结算重试收敛为 2 次',
        summary: '防止下游超时长尾放大',
        status: 'agreed',
        scopePaths: ['src/payment-router.ts'],
        symbolIds: [],
        citations: [],
        decidedAt: 1_764_500_000_000,
        updatedAt: 1_764_500_000_000,
      });

      // 1) Context pack must enforce <=2500 tokens & ThreadMemoryMode=disabled
      const pack = twin.devPartner.buildCodingContextPack({
        repoId: 'payment-repo',
        taskPrompt: '检查 settlePaymentOrder 的重试逻辑',
      });
      assert.equal(pack.shadowMemoriesDisabled, true);
      assert.equal(pack.threadMemoryMode, 'disabled');
      assert.ok(pack.estimatedTokens > 0 && pack.estimatedTokens <= 2500);
      assert.ok(pack.developerInstructions.includes('ThreadMemoryMode=disabled'));
      assert.ok(pack.rankedSymbols.some((s) => s.symbolId.includes('settlePaymentOrder')));

      // 2) User's own manual terminal Codex session MUST NOT enter active task tray
      const ext = twin.devPartner.ingestExternalTerminalCodexSession({
        sessionId: 'cli_991',
        repoId: 'payment-repo',
        summary: '本地手工调试日志格式',
      });
      assert.equal(ext.addedToTray, false);
      assert.equal(twin.devPartner.listTrayTasks().length, 0);

      // 3) Create a Feishu Clue and delegate coding fix to DevPartner under `default` tier
      const inbound = await twin.ingestInboundFeishu({
        msgId: 'om_ci_fail_1',
        sessionKey: 'p2p:ou_lisi',
        chatId: 'ou_lisi',
        sessionTitle: '李四',
        chatType: 'p2p',
        senderId: 'ou_lisi',
        senderName: '李四',
        isSelf: false,
        isAtMe: true,
        text: 'payment-repo 的 settlePaymentOrder 边界条件单测挂了，帮忙看下？',
        occurredAt: 1_764_500_100_000,
      });
      assert.ok(inbound.clue);

      const task = await twin.devPartner.spawnTask({
        repoId: 'payment-repo',
        title: '修复 settlePaymentOrder 边界单测',
        prompt: '修复 src/payment-router.ts 的空单号处理',
        linkedClueId: inbound.clue!.id,
      });
      assert.equal(task.status, 'awaiting_diff_review', 'default tier must stop at diff review without opening MR');
      assert.equal(task.shadowMemoriesDisabled, true);

      // Originating Clue must link back to the spawned partner task, and Chief gets a progress capsule
      const refreshedClue = twin.clues.getClue(inbound.clue!.id);
      assert.equal(refreshedClue?.linkedPartnerTaskId, task.id);
      assert.ok(
        twin.listChiefMessages().some((m) => m.role === 'receipt_summary' && m.content.includes(task.branchName)),
      );

      // 4) Request revision (`[让它再改]`) then approve Draft MR (`[开 Draft MR]`) via HTTP API
      const revRes = await invokeV1Api(twin, 'POST', '/api/v1/partner/dev/act', {
        taskId: task.id,
        action: 'request_revision',
        revisionInstruction: '补充空字符串断言',
      });
      assert.equal(revRes.status, 200);

      const mrRes = await invokeV1Api(twin, 'POST', '/api/v1/partner/dev/act', {
        taskId: task.id,
        action: 'open_draft_mr',
      });
      assert.equal(mrRes.status, 200);
      const updatedTask = twin.devPartner.getTask(task.id)!;
      assert.equal(updatedTask.status, 'draft_mr_opened');
      assert.ok(updatedTask.draftMrUrl?.includes('merge_requests'));

      // Code decision status advances from `agreed` -> `implementing`
      const decisions = twin.store.listCodeDecisions('payment-repo');
      assert.equal(decisions[0]?.status, 'implementing');

      // 5) Even under `bypass`, a production release/deploy task hits hard redline and stops at diff review!
      twin.autonomy.updateSettings({ globalInitialTier: 'bypass' });
      const prodTask = await twin.devPartner.spawnTask({
        repoId: 'payment-repo',
        title: '直接执行生产发布上线合并主干',
        prompt: '直接上线发布 prod deploy',
      });
      assert.equal(prodTask.status, 'awaiting_diff_review');
    } finally {
      twin.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('2. Meeting Advisor + Proactive Briefings: Live HUD, Meeting Alert Suppression, Post-Meeting Loops/Clues & 3-Trigger Rhythm', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiu-m3-mtg-'));
    const bus = new EventBus();
    const macAlerts: ClueRecordV1[] = [];
    const hudHints: MeetingHudHintV1[] = [];
    let isAtDesk = true;

    const twin = new TwinV1Service({
      stateDir: tmp,
      bus,
      onMacNotification: (clue) => macAlerts.push(clue),
      onHudHint: (hint) => hudHints.push(hint),
      getPresence: () => ({ isUserAtDesk: isAtDesk, inLiveMeeting: false }),
    });

    try {
      // Seed verified fact in Brain so live HUD can whisper grounded numbers
      const modEnt = twin.store.resolveOrCreateEntity({
        kind: 'module',
        slug: 'payment-settle',
        displayName: 'payment-settle',
      });
      const ev = twin.store.ingestEvidence({
        sourceKind: 'feishu_doc',
        externalId: 'doc_bench_452',
        authorKind: 'peer',
        trustTier: 'internal_trusted',
        content: 'payment-settle 2000 QPS 压测 P99 延迟为 38ms',
        occurredAt: 1_764_500_000_000,
      });
      twin.reconciler.reconcile({
        subjectId: modEnt.id,
        predicate: 'p99_latency',
        value: '38ms',
        authorKind: 'peer',
        trustTier: 'internal_trusted',
        confidence: 0.95,
        occurredAt: 1_764_500_000_000,
        citations: [
          {
            kind: 'discourse',
            anchor: {
              sourceKind: 'feishu_doc',
              externalId: 'doc_bench_452',
              evidenceId: ev.id,
              occurredAt: 1_764_500_000_000,
              quote: '压测 P99 延迟为 38ms',
            },
          },
        ],
      });

      // Queue a proactive initiation proposal — must NOT push immediately; waits for Morning Briefing!
      const queuedProp = twin.briefings.queueDailyInitiationProposal({
        title: '清理过期盯盘群',
        rationale: '网关旧群连续 14 天无新线索',
        suggestedAction: '取消固定追踪',
        nowMs: 1_764_550_000_000,
      });
      assert.equal(queuedProp.status, 'queued_for_morning');

      // 1) Morning First-Open Briefing fires ONCE per UTC+8 day and surfaces the queued daily proposal
      const dayStartMs = Date.UTC(2026, 11, 1, 1, 15, 0); // 09:15 UTC+8
      const morning1 = twin.briefings.recordUserOpenOrReturn(dayStartMs);
      assert.ok(morning1);
      assert.equal(morning1!.trigger, 'morning_first_open');
      assert.ok(morning1!.surfacedProposalIds.includes(queuedProp.id));
      assert.ok(morning1!.content.includes('清理过期盯盘群'));

      // Re-opening 10 minutes later MUST NOT fire a duplicate briefing!
      const morningDup = twin.briefings.recordUserOpenOrReturn(dayStartMs + 10 * 60_000);
      assert.equal(morningDup, null);

      // 2) Prepare Upcoming Meeting & start Live Meeting
      const { meeting } = twin.meetingAdvisor.upsertUpcomingMeeting({
        title: '支付灰度评审会',
        scheduledStartAt: dayStartMs + 30 * 60_000,
        attendees: [{ openId: 'ou_zs', name: '张三' }],
        nowMs: dayStartMs + 20 * 60_000,
      });
      assert.equal(meeting.stage, 'upcoming');
      assert.ok(meeting.preBriefingText?.includes('支付灰度评审会'));

      twin.meetingAdvisor.startLiveMeeting(meeting.id, dayStartMs + 30 * 60_000);
      assert.equal(twin.meetingAdvisor.isAnyMeetingLive(), true);

      // Live utterance calling user -> triggers silent private HUD whisper with grounded 38ms fact!
      const utt = await twin.meetingAdvisor.ingestLiveUtterance({
        meetingId: meeting.id,
        speakerName: '张三',
        text: '@你 payment-settle 压测 P99 延迟是多少？',
        isCallingUser: true,
        nowMs: dayStartMs + 35 * 60_000,
      });
      assert.ok(utt.hudHint);
      assert.ok(utt.hudHint!.whisperHint.includes('38ms'));
      assert.equal(hudHints.length, 1);

      // 3) Urgent redline Clue arriving DURING live meeting MUST be suppressed (0 macOS alerts)!
      const urgentDuringMeeting = await twin.ingestInboundFeishu(
        {
          msgId: 'om_urgent_prod_1',
          sessionKey: 'lark:oc_big_group',
          chatId: 'oc_big_group',
          sessionTitle: '核心发布大群',
          chatType: 'group',
          memberCount: 220,
          senderId: 'ou_ops',
          senderName: 'SRE王五',
          isSelf: false,
          isAtMe: true,
          text: '@我 请确认是否立即执行生产回滚审批？',
          occurredAt: dayStartMs + 36 * 60_000,
        },
        { nowMs: dayStartMs + 36 * 60_000 },
      );
      assert.ok(urgentDuringMeeting.clue);
      assert.equal(macAlerts.length, 0, 'All non-HUD alerts must be suppressed during live meeting');
      assert.equal(
        twin.clues.getClue(urgentDuringMeeting.clue!.id)?.notifiedChannel,
        'suppress_until_after_meeting',
      );

      // 4) End Meeting -> creates OpenLoop commitments + follow-up Feishu Clue draft + Post-Meeting Briefing!
      const ended = twin.meetingAdvisor.finishMeeting({
        meetingId: meeting.id,
        summary: '确认今晚先切 5% 灰度，周四同步压测复盘报告',
        actionItems: [
          {
            assignee: 'self',
            counterpartyName: '张三',
            counterpartyOpenId: 'ou_zs',
            summary: '周四前向张三同步灰度稳定性结论',
            targetSessionKey: 'p2p:ou_zs',
            targetSessionTitle: '张三',
            followUpDraft: '刚散会，周四前我把 5% 灰度稳定性结论发你。',
          },
        ],
        nowMs: dayStartMs + 60 * 60_000,
      });
      assert.equal(twin.meetingAdvisor.isAnyMeetingLive(), false);
      assert.equal(ended.createdLoopIds.length, 1);
      assert.equal(ended.createdClues.length, 1);
      assert.equal(ended.createdClues[0]?.sessionKey, 'p2p:ou_zs');

      const allBriefings = twin.briefings.listBriefings();
      const postMtgBriefing = allBriefings.find((b) => b.trigger === 'post_meeting');
      assert.ok(postMtgBriefing, 'Post-meeting briefing must fire automatically on finishMeeting');
      assert.ok(postMtgBriefing!.content.includes('压住的紧急提醒：共 1 条'));

      // 5) Single-reminder cap: urgent clue outside meeting triggers macOS alert ONCE and NEVER nags again!
      const urgentAfter = await twin.ingestInboundFeishu(
        {
          msgId: 'om_urgent_after_1',
          sessionKey: 'p2p:ou_boss',
          chatId: 'ou_boss',
          sessionTitle: '老板',
          chatType: 'p2p',
          senderId: 'ou_boss',
          senderName: '老板',
          isSelf: false,
          isAtMe: true,
          text: '下周排期承诺今天能拍板吗？',
          occurredAt: dayStartMs + 65 * 60_000,
        },
        { nowMs: dayStartMs + 65 * 60_000 },
      );
      assert.equal(macAlerts.length, 1);
      const secondTry = await twin.briefings.dispatchClueAlertIfEligible({
        clue: twin.clues.getClue(urgentAfter.clue!.id)!,
        isUrgentOrStrictOrRedline: true,
        isUserAtDesk: true,
        inLiveMeeting: false,
        nowMs: dayStartMs + 70 * 60_000,
      });
      assert.equal(secondTry, 'silent_tray', 'Must never nag more than once per clue');
      assert.equal(macAlerts.length, 1);

      // 6) Return-after-30m Briefing fires when user returns after >30m away and new clue activity occurred
      isAtDesk = false;
      await twin.ingestInboundFeishu(
        {
          msgId: 'om_while_away_1',
          sessionKey: 'p2p:ou_zl',
          chatId: 'ou_zl',
          sessionTitle: '赵六',
          chatType: 'p2p',
          senderId: 'ou_zl',
          senderName: '赵六',
          isSelf: false,
          isAtMe: true,
          text: '网关限流阈值我看下怎么调，你觉得设 5000 合适吗？',
          occurredAt: dayStartMs + 95 * 60_000,
        },
        { nowMs: dayStartMs + 95 * 60_000 },
      );
      isAtDesk = true;
      const returnBriefing = twin.briefings.recordUserOpenOrReturn(dayStartMs + 115 * 60_000);
      assert.ok(returnBriefing);
      assert.equal(returnBriefing!.trigger, 'return_after_30m');
    } finally {
      twin.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
