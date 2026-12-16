import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  EpistemicProbeEngine,
  computeCanonicalFingerprint,
} from '../src/brain/epistemic-probes.js';
import type { ClueRecordV1 } from '../src/twin-v1/types.js';
import type { CommandResult, CommandRunner } from '../src/types.js';

function makeClue(overrides: Partial<ClueRecordV1> & { id: string }): ClueRecordV1 {
  const now = overrides.createdAt ?? 1_764_600_000_000;
  const triggerMsgId = overrides.triggerMsgId ?? `om_${overrides.id}`;
  const senderId = overrides.triggerSenderId ?? 'ou_peer_alice';
  const senderName = overrides.triggerSenderName ?? 'Alice';
  const summary = overrides.summary ?? '请帮忙确认并处理该事项';

  return {
    id: overrides.id,
    sessionKey: overrides.sessionKey ?? 'lark:oc_group_alpha',
    sessionTitle: overrides.sessionTitle ?? '研发协作群',
    chatType: overrides.chatType ?? 'group',
    memberCount: overrides.memberCount ?? 8,
    isExternal: overrides.isExternal ?? false,
    threadId: overrides.threadId,
    triggerMsgId,
    triggerSenderId: senderId,
    triggerSenderName: senderName,
    category: overrides.category ?? 'progress_check',
    status: overrides.status ?? 'needs_you',
    summary,
    draftText: overrides.draftText,
    draftUpdatedCount: overrides.draftUpdatedCount ?? 0,
    effectiveTier: overrides.effectiveTier ?? 'default',
    matchedRuleSummary: overrides.matchedRuleSummary,
    redlineReasons: overrides.redlineReasons ?? [],
    usedMemories: overrides.usedMemories ?? [],
    messages: overrides.messages ?? [
      {
        msgId: triggerMsgId,
        senderId,
        senderName,
        senderRole: 'peer',
        text: summary,
        occurredAt: now,
      },
    ],
    isSocBug: overrides.isSocBug,
    bugTicketUrl: overrides.bugTicketUrl,
    createdAt: now,
    updatedAt: overrides.updatedAt ?? now,
  };
}

describe('Module B: Dual-Substrate Live Epistemic Memory (4-Table JTMS + Vectorized L0/L1/L2 Probes)', () => {
  it('1. Compound obligation splitting (ack vs resolve_bug — 👌 closes ack while leaving resolve_bug open until Meego closes)', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      let hasSelfOkReaction = false;
      let meegoStatus = 'open';
      let meegoAssignee = 'ou_self_me';

      const cmdCalls: Array<{ bin: string; args: string[] }> = [];
      const cmd: CommandRunner = {
        async run(bin: string, args: string[]): Promise<CommandResult> {
          cmdCalls.push({ bin, args });
          if (bin === 'lark-cli' && args[1] === '+messages-mget') {
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({
                messages: [
                  {
                    message_id: 'om_soc_bug_1',
                    msg_type: 'text',
                    create_time: '1764600000000',
                    sender: { id: 'ou_soc_bot', name: 'SOC 告警助手', sender_type: 'user' },
                    content: '请确认收到并修复高危漏洞',
                    ...(hasSelfOkReaction
                      ? {
                          reactions: {
                            counts: { OK: 1 },
                            details: [
                              {
                                reaction_id: 'rx_1',
                                emoji_type: 'OK',
                                operator: { operator_id: 'ou_self_me', operator_type: 'user' },
                              },
                            ],
                          },
                        }
                      : {}),
                  },
                ],
              }),
            };
          }
          if (bin === 'lark-cli' && args[1] === '+messages-read-status') {
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({
                items: [{ message_id: 'om_soc_bug_1', is_read: hasSelfOkReaction }],
                invalid_message_ids: [],
              }),
            };
          }
          if (bin === 'bytedcli' && args.includes('meego') && args.includes('workitem')) {
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({
                data: {
                  status: meegoStatus,
                  assignees: [meegoAssignee],
                },
              }),
            };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };

      const engine = new EpistemicProbeEngine({
        db,
        cmd,
        selfUserId: 'ou_self_me',
        selfUserName: '张三',
      });

      // Verify all 4 JTMS tables + reverse index exist in SQLite
      const tables = (
        db
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'v1_%' ORDER BY name`,
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      assert.ok(tables.includes('v1_obligations'));
      assert.ok(tables.includes('v1_obligation_inputs'));
      assert.ok(tables.includes('v1_live_probes'));
      assert.ok(tables.includes('v1_probe_receipts'));

      const reverseIdx = db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_v1_ob_inputs_probe'`,
        )
        .get() as { name: string } | undefined;
      assert.equal(reverseIdx?.name, 'idx_v1_ob_inputs_probe');

      const clue = makeClue({
        id: 'clue_compound_soc',
        sessionKey: 'lark:oc_soc_room',
        chatType: 'group',
        triggerMsgId: 'om_soc_bug_1',
        isSocBug: true,
        bugTicketUrl: 'https://meego.feishu.cn/supamec/issue/detail/88001',
        summary: '@张三 请确认收到并修复此安全缺陷 https://meego.feishu.cn/supamec/issue/detail/88001',
      });

      const initialObs = engine.registerClueObligations(clue, { nowMs: 1_000 });
      assert.equal(initialObs.length, 2, 'Should split into 2 atomic obligations: ack + resolve_bug');
      const predicates = initialObs.map((o) => o.predicate).sort();
      assert.deepEqual(predicates, ['ack', 'resolve_bug']);

      // Phase A: Both unread/unreacted & Meego open -> both open
      const stepA = await engine.verifyForDecision({
        clueIds: [clue.id],
        nowMs: 2_000,
        forceRefresh: true,
      });
      assert.deepEqual(stepA.autoSettledClueIds, []);
      assert.equal(
        stepA.obligationsByClueId[clue.id]?.find((o) => o.predicate === 'ack')?.outcome,
        'open',
      );
      assert.equal(
        stepA.obligationsByClueId[clue.id]?.find((o) => o.predicate === 'resolve_bug')?.outcome,
        'open',
      );

      // Phase B: User taps 👌 (OK) on mobile Feishu, Meego bug is STILL open!
      hasSelfOkReaction = true;
      const stepB = await engine.verifyForDecision({
        clueIds: [clue.id],
        nowMs: 100_000,
        forceRefresh: true,
      });
      const ackAfterOk = stepB.obligationsByClueId[clue.id]?.find((o) => o.predicate === 'ack');
      const bugAfterOk = stepB.obligationsByClueId[clue.id]?.find(
        (o) => o.predicate === 'resolve_bug',
      );
      assert.equal(ackAfterOk?.outcome, 'fulfilled', '👌 reaction MUST fulfill ack obligation');
      assert.equal(ackAfterOk?.evidenceGrade, 'strong');
      assert.equal(
        bugAfterOk?.outcome,
        'open',
        '👌 reaction MUST NOT prematurely close resolve_bug obligation!',
      );
      assert.deepEqual(
        stepB.autoSettledClueIds,
        [],
        'Compound clue MUST stay active while resolve_bug is still open',
      );

      // Phase C: Meego bug closes -> now BOTH obligations are strongly fulfilled -> Clue settles!
      meegoStatus = 'closed';
      const stepC = await engine.verifyForDecision({
        clueIds: [clue.id],
        nowMs: 200_000,
        forceRefresh: true,
      });
      const bugAfterClose = stepC.obligationsByClueId[clue.id]?.find(
        (o) => o.predicate === 'resolve_bug',
      );
      assert.equal(bugAfterClose?.outcome, 'fulfilled');
      assert.equal(bugAfterClose?.evidenceGrade, 'strong');
      assert.deepEqual(stepC.autoSettledClueIds, [clue.id]);
      assert.ok((stepC.receiptsByClueId[clue.id]?.length ?? 0) >= 2);
      assert.equal(stepC.tokensUsed, 0);
      assert.ok(cmdCalls.length > 0);
    } finally {
      db.close();
    }
  });

  it('2. Same-P2P two-topic isolation (replying to Topic 2 does NOT falsely settle Topic 1)', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const engine = new EpistemicProbeEngine({
        db,
        selfUserId: 'ou_self_me',
        selfUserName: '张三',
      });

      const sharedP2pSession = 'lark:oc_p2p_chenqiyue';

      const clueTopic1 = makeClue({
        id: 'clue_p2p_topic_1',
        sessionKey: sharedP2pSession,
        sessionTitle: '陈祺悦',
        chatType: 'p2p',
        triggerMsgId: 'om_topic_1',
        triggerSenderId: 'ou_chen',
        triggerSenderName: '陈祺悦',
        summary: 'Topic 1: 线上支付结算接口 504 超时能帮忙看下吗？',
        createdAt: 10_000,
        messages: [
          {
            msgId: 'om_topic_1',
            senderId: 'ou_chen',
            senderName: '陈祺悦',
            senderRole: 'peer',
            text: '线上支付结算接口 504 超时能帮忙看下吗？',
            occurredAt: 10_000,
          },
        ],
      });

      const clueTopic2 = makeClue({
        id: 'clue_p2p_topic_2',
        sessionKey: sharedP2pSession,
        sessionTitle: '陈祺悦',
        chatType: 'p2p',
        triggerMsgId: 'om_topic_2',
        triggerSenderId: 'ou_chen',
        triggerSenderName: '陈祺悦',
        summary: 'Topic 2: 另外下周架构评审的胶片发我一份？',
        createdAt: 20_000,
        messages: [
          {
            msgId: 'om_topic_2',
            senderId: 'ou_chen',
            senderName: '陈祺悦',
            senderRole: 'peer',
            text: '另外下周架构评审的胶片发我一份？',
            occurredAt: 20_000,
          },
        ],
      });

      engine.registerClueObligations(clueTopic1, { nowMs: 10_000 });
      engine.registerClueObligations(clueTopic2, { nowMs: 20_000 });

      // Subcase A: User sends an UNQUOTED message while BOTH Topic 1 and Topic 2 are open ->
      //            ambiguous window MUST NOT falsely close Topic 1!
      engine.recordLocalMessage({
        sessionKey: sharedP2pSession,
        msgId: 'om_self_ambiguous',
        senderId: 'ou_self_me',
        senderName: '张三',
        isSelf: true,
        text: '稍等我看一眼',
        occurredAt: 25_000,
        nowMs: 25_000,
      });

      const afterUnquoted = await engine.verifyForDecision({
        clueIds: [clueTopic1.id, clueTopic2.id],
        nowMs: 26_000,
      });
      assert.equal(
        afterUnquoted.autoSettledClueIds.includes(clueTopic1.id),
        false,
        'Unquoted reply in 2-topic P2P window MUST NOT falsely settle Topic 1!',
      );

      // Subcase B: User explicitly replies quoting Topic 2 (`replyToMsgId: 'om_topic_2'`) ->
      //            Topic 2 settles cleanly, while Topic 1 stays open!
      engine.recordLocalMessage({
        sessionKey: sharedP2pSession,
        msgId: 'om_self_reply_topic_2',
        senderId: 'ou_self_me',
        senderName: '张三',
        isSelf: true,
        text: '架构评审胶片刚发你飞书文档了',
        replyToMsgId: 'om_topic_2',
        occurredAt: 30_000,
        nowMs: 30_000,
      });

      const afterQuotedTopic2 = await engine.verifyForDecision({
        clueIds: [clueTopic1.id, clueTopic2.id],
        nowMs: 31_000,
      });
      assert.deepEqual(
        afterQuotedTopic2.autoSettledClueIds,
        [clueTopic2.id],
        'Replying to Topic 2 MUST settle Topic 2 ONLY and leave Topic 1 open!',
      );
      assert.equal(engine.getObligationsForClue(clueTopic1.id)[0]?.outcome, 'open');
      assert.equal(engine.getObligationsForClue(clueTopic2.id)[0]?.outcome, 'fulfilled');

      // Subcase C: Now that Topic 2 was already settled at t=30_000, Topic 1 is the sole remaining
      //            open topic -> a fresh reply quoting Topic 1 (or single-topic reply at t=40_000) settles Topic 1!
      engine.recordLocalMessage({
        sessionKey: sharedP2pSession,
        msgId: 'om_self_reply_topic_1',
        senderId: 'ou_self_me',
        senderName: '张三',
        isSelf: true,
        text: '504 超时定位到了，下游连接池已扩容恢复',
        occurredAt: 40_000,
        nowMs: 40_000,
      });

      const afterTopic1Reply = await engine.verifyForDecision({
        clueIds: [clueTopic1.id, clueTopic2.id],
        nowMs: 41_000,
      });
      assert.deepEqual(
        afterTopic1Reply.autoSettledClueIds.sort(),
        [clueTopic1.id, clueTopic2.id].sort(),
      );
    } finally {
      db.close();
    }
  });

  it('3. Reversible JTMS truth maintenance (removing 👌 / Meego reopened re-opens obligation; restoreFoldedObligation blocks stale weak re-folding; generation fencing)', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      let selfReactionPresent = true;
      let meegoAssignee = 'ou_colleague_lisi';
      let meegoStatus = 'open';
      let peerThreadReplies: Array<{ id: string; text: string }> = [];
      let selfReadGroupMsg = false;

      const cmd: CommandRunner = {
        async run(bin: string, args: string[]): Promise<CommandResult> {
          if (bin === 'lark-cli' && args[1] === '+messages-mget') {
            const ids = (args[args.indexOf('--message-ids') + 1] ?? '').split(',');
            const messages = ids.map((id) => {
              if (id === 'om_reversible_ack') {
                return {
                  message_id: id,
                  msg_type: 'text',
                  create_time: '10000',
                  sender: { id: 'ou_bob', name: 'Bob', sender_type: 'user' },
                  content: '请确认发布窗口',
                  ...(selfReactionPresent
                    ? {
                        reactions: {
                          counts: { OK: 1 },
                          details: [
                            {
                              reaction_id: 'rx_ok',
                              emoji_type: 'OK',
                              operator: { operator_id: 'ou_self_me', operator_type: 'user' },
                            },
                          ],
                        },
                      }
                    : {}),
                };
              }
              return {
                message_id: id,
                msg_type: 'text',
                create_time: '10000',
                sender: { id: 'ou_carol', name: 'Carol', sender_type: 'user' },
                content: '线上告警帮忙看下',
                thread_replies: peerThreadReplies.map((r, idx) => ({
                  message_id: r.id,
                  create_time: String(12_000 + idx * 1000),
                  sender: { id: 'ou_teammate_dave', name: 'Dave', sender_type: 'user' },
                  content: r.text,
                })),
              };
            });
            return { code: 0, stderr: '', stdout: JSON.stringify({ messages }) };
          }
          if (bin === 'lark-cli' && args[1] === '+messages-read-status') {
            const ids = (args[args.indexOf('--message-ids') + 1] ?? '').split(',');
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({
                items: ids.map((id) => ({
                  message_id: id,
                  is_read: id === 'om_fold_clue' ? selfReadGroupMsg : true,
                })),
              }),
            };
          }
          if (bin === 'bytedcli' && args.includes('meego')) {
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({
                data: {
                  status: meegoStatus,
                  assignees: [meegoAssignee],
                },
              }),
            };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };

      const engine = new EpistemicProbeEngine({
        db,
        cmd,
        selfUserId: 'ou_self_me',
        selfUserName: '张三',
      });

      // --- 3A: Removing 👌 reaction re-opens fulfilled obligation ---
      const clueAck = makeClue({
        id: 'clue_rev_ack',
        chatType: 'p2p',
        sessionKey: 'lark:oc_p2p_bob',
        triggerMsgId: 'om_reversible_ack',
        category: 'casual_confirm',
        createdAt: 10_000,
      });
      engine.registerClueObligations(clueAck, { nowMs: 10_000 });

      const r1 = await engine.verifyForDecision({
        clueIds: [clueAck.id],
        nowMs: 15_000,
        forceRefresh: true,
      });
      assert.deepEqual(r1.autoSettledClueIds, [clueAck.id]);
      assert.equal(engine.getObligationsForClue(clueAck.id)[0]?.outcome, 'fulfilled');

      // Now user removes 👌 reaction in Feishu!
      selfReactionPresent = false;
      const r2 = await engine.verifyForDecision({
        clueIds: [clueAck.id],
        nowMs: 25_000,
        forceRefresh: true,
      });
      assert.deepEqual(r2.autoSettledClueIds, []);
      assert.deepEqual(r2.reopenedClueIds, [clueAck.id], 'Removing 👌 MUST reversibly re-open clue');
      assert.equal(engine.getObligationsForClue(clueAck.id)[0]?.outcome, 'open');
      assert.equal(engine.getObligationsForClue(clueAck.id)[0]?.attention, 'normal');

      // --- 3B: Meego ticket reassigned away -> fulfilled; reassigned back to self -> re-opens! ---
      const clueBugOnly = makeClue({
        id: 'clue_rev_meego',
        triggerMsgId: '',
        bugTicketUrl: 'https://meego.feishu.cn/supamec/issue/detail/77701',
        summary: '修复核心崩溃工单',
        messages: [],
        createdAt: 10_000,
      });
      engine.registerClueObligations(clueBugOnly, { nowMs: 10_000 });

      const m1 = await engine.verifyForDecision({
        clueIds: [clueBugOnly.id],
        nowMs: 20_000,
        forceRefresh: true,
      });
      assert.deepEqual(
        m1.autoSettledClueIds,
        [clueBugOnly.id],
        'Assigned to colleague lisi -> fulfilled',
      );

      // Ticket gets reassigned back to self (`ou_self_me`) and remains open!
      meegoAssignee = 'ou_self_me';
      meegoStatus = 'in_progress';
      const m2 = await engine.verifyForDecision({
        clueIds: [clueBugOnly.id],
        nowMs: 30_000,
        forceRefresh: true,
      });
      assert.deepEqual(m2.autoSettledClueIds, []);
      assert.deepEqual(
        m2.reopenedClueIds,
        [clueBugOnly.id],
        'Ticket reassigned back to self MUST reversibly re-open obligation',
      );
      assert.equal(engine.getObligationsForClue(clueBugOnly.id)[0]?.outcome, 'open');

      // --- 3C: Weak evidence auto-folding + `restoreFoldedObligation` (`manual_override_rev`) ---
      const clueFold = makeClue({
        id: 'clue_weak_fold',
        sessionKey: 'lark:oc_group_ops',
        chatType: 'group',
        triggerMsgId: 'om_fold_clue',
        triggerSenderId: 'ou_carol',
        triggerSenderName: 'Carol',
        createdAt: 10_000,
      });
      engine.registerClueObligations(clueFold, { nowMs: 10_000 });

      // Read message + P2P DM contact within [-5m, +60m] -> conjunctive weak clause folds clue!
      selfReadGroupMsg = true;
      engine.recordContactInteraction({
        counterpartyId: 'ou_carol',
        counterpartyName: 'Carol',
        channel: 'p2p_dm',
        occurredAt: 10_000 + 10 * 60_000, // +10m inside [-5m, +60m]
        evidenceRef: 'om_dm_with_carol',
      });

      const f1 = await engine.verifyForDecision({
        clueIds: [clueFold.id],
        nowMs: 40_000,
        forceRefresh: true,
      });
      assert.equal(f1.autoFoldedClues.length, 1);
      assert.equal(f1.autoFoldedClues[0]?.clueId, clueFold.id);
      assert.equal(engine.getObligationsForClue(clueFold.id)[0]?.attention, 'folded');
      assert.equal(engine.getObligationsForClue(clueFold.id)[0]?.outcome, 'open');

      // User clicks `[恢复待办]` -> increments `manual_override_rev` & blocks stale weak re-folding!
      const restored = engine.restoreFoldedObligation(clueFold.id, 45_000);
      assert.equal(restored[0]?.manualOverrideRev, 1);
      assert.equal(restored[0]?.attention, 'normal');

      const f2 = await engine.verifyForDecision({
        clueIds: [clueFold.id],
        nowMs: 50_000,
        forceRefresh: true,
      });
      assert.equal(
        f2.autoFoldedClues.length,
        0,
        'Stale weak evidence MUST NOT re-fold after restoreFoldedObligation!',
      );
      assert.equal(engine.getObligationsForClue(clueFold.id)[0]?.attention, 'normal');

      // Brand-new weak evidence arrives (teammate Dave posts explicit fix in thread -> new fingerprint!)
      peerThreadReplies = [{ id: 'om_dave_fix_1', text: '我刚已经回滚修复了，告警已恢复' }];
      const f3 = await engine.verifyForDecision({
        clueIds: [clueFold.id],
        nowMs: 60_000,
        forceRefresh: true,
      });
      assert.equal(
        f3.autoFoldedClues.length,
        1,
        'Genuinely newer weak evidence arriving after manual restore MAY fold again',
      );

      // --- 3D: Out-of-order generation fencing ---
      const meegoProbe = engine.listProbes('meego_workitem')[0]!;
      const leaseStale = engine.leaseProbe(meegoProbe.id, 70_000)!;
      const leaseFresh = engine.leaseProbe(meegoProbe.id, 71_000)!;
      assert.equal(leaseFresh.generation, leaseStale.generation + 1);

      const freshCommit = engine.commitProbeObservation(
        meegoProbe.id,
        leaseFresh.generation,
        {
          coverage: 'complete',
          decisionFields: {
            status: 'closed',
            isTerminalClosed: true,
            assignees: ['ou_self_me'],
            assignedToSelf: true,
            assigneeChangedAwayFromSelf: false,
          },
          summary: 'Fresh closed state',
        },
        72_000,
      );
      assert.equal(freshCommit.committed, true);
      assert.equal(engine.getObligationsForClue(clueBugOnly.id)[0]?.outcome, 'fulfilled');

      // Stale out-of-order response from `leaseStale` claiming bug is still open MUST be rejected!
      const staleCommit = engine.commitProbeObservation(
        meegoProbe.id,
        leaseStale.generation,
        {
          coverage: 'complete',
          decisionFields: {
            status: 'open',
            isTerminalClosed: false,
            assignees: ['ou_self_me'],
            assignedToSelf: true,
            assigneeChangedAwayFromSelf: false,
          },
          summary: 'Stale open state',
        },
        73_000,
      );
      assert.equal(staleCommit.committed, false);
      assert.equal(staleCommit.staleIgnored, true);
      assert.equal(
        engine.getObligationsForClue(clueBugOnly.id)[0]?.outcome,
        'fulfilled',
        'Stale generation MUST NOT overwrite newer probe state!',
      );
    } finally {
      db.close();
    }
  });

  it('4. Vectorized +messages-mget batching (20 om_ probes -> 1 mget + 1 read-status spawn, plus >10 reaction truncation fallback)', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      let mgetSpawns = 0;
      let readStatusSpawns = 0;
      const reactionsListIds: string[] = [];

      const cmd: CommandRunner = {
        async run(bin: string, args: string[]): Promise<CommandResult> {
          if (bin === 'lark-cli' && args[1] === '+messages-mget') {
            mgetSpawns += 1;
            const csv = args[args.indexOf('--message-ids') + 1] ?? '';
            const ids = csv.split(',').filter(Boolean);
            const messages = ids.map((id) => {
              if (id === 'om_batch_05') {
                // Self reaction is directly in first 10 `details` -> immediate strong hit without fallback!
                return {
                  message_id: id,
                  msg_type: 'text',
                  create_time: '1000',
                  sender: { id: 'ou_peer', name: 'Peer', sender_type: 'user' },
                  content: 'Batch item 05',
                  reactions: {
                    counts: { THUMBSUP: 3 },
                    details: [
                      { emoji_type: 'THUMBSUP', operator: { operator_id: 'ou_other_1' } },
                      { emoji_type: 'THUMBSUP', operator: { operator_id: 'ou_self_me' } },
                      { emoji_type: 'THUMBSUP', operator: { operator_id: 'ou_other_2' } },
                    ],
                  },
                };
              }
              if (id === 'om_batch_14') {
                // Truncated! 15 people reacted `JIAYI`, `mget` caps `details` at 10 strangers -> MUST fallback!
                return {
                  message_id: id,
                  msg_type: 'text',
                  create_time: '1000',
                  sender: { id: 'ou_peer', name: 'Peer', sender_type: 'user' },
                  content: 'Batch item 14 (large group +1)',
                  reactions: {
                    counts: { JIAYI: 15 },
                    details: Array.from({ length: 10 }, (_, idx) => ({
                      reaction_id: `rx_other_${idx}`,
                      emoji_type: 'JIAYI',
                      operator: { operator_id: `ou_stranger_${idx}`, operator_type: 'user' },
                    })),
                  },
                };
              }
              if (id === 'om_batch_18') {
                // 15 people reacted `LAUGH` (non-ack emoji) -> MUST NOT waste fallback call!
                return {
                  message_id: id,
                  msg_type: 'text',
                  create_time: '1000',
                  sender: { id: 'ou_peer', name: 'Peer', sender_type: 'user' },
                  content: 'Batch item 18 (funny meme)',
                  reactions: {
                    counts: { LAUGH: 15 },
                    details: Array.from({ length: 10 }, (_, idx) => ({
                      emoji_type: 'LAUGH',
                      operator: { operator_id: `ou_stranger_${idx}` },
                    })),
                  },
                };
              }
              return {
                message_id: id,
                msg_type: 'text',
                create_time: '1000',
                sender: { id: 'ou_peer', name: 'Peer', sender_type: 'user' },
                content: `Msg ${id}`,
              };
            });
            return { code: 0, stderr: '', stdout: JSON.stringify({ messages }) };
          }

          if (bin === 'lark-cli' && args[1] === '+messages-read-status') {
            readStatusSpawns += 1;
            const csv = args[args.indexOf('--message-ids') + 1] ?? '';
            const ids = csv.split(',').filter(Boolean);
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({
                items: ids.map((id) => ({ message_id: id, is_read: false })),
                invalid_message_ids: [],
              }),
            };
          }

          if (bin === 'lark-cli' && args[1] === 'reactions' && args[2] === 'list') {
            const targetId = args[args.indexOf('--message-id') + 1] ?? '';
            reactionsListIds.push(targetId);
            const fullItems = [
              ...Array.from({ length: 11 }, (_, idx) => ({
                reaction_id: `rx_${idx}`,
                operator: { operator_id: `ou_stranger_${idx}`, operator_type: 'user' },
                reaction_type: { emoji_type: 'JIAYI' },
              })),
              {
                reaction_id: 'rx_self_12th',
                operator: { operator_id: 'ou_self_me', operator_type: 'user' },
                reaction_type: { emoji_type: 'JIAYI' },
              },
            ];
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({ items: fullItems, has_more: false }),
            };
          }

          throw new Error(`Unexpected CLI spawn: ${bin} ${args.join(' ')}`);
        },
      };

      const engine = new EpistemicProbeEngine({
        db,
        cmd,
        selfUserId: 'ou_self_me',
      });

      const clueIds: string[] = [];
      for (let i = 1; i <= 20; i += 1) {
        const suffix = String(i).padStart(2, '0');
        const cid = `clue_batch_${suffix}`;
        clueIds.push(cid);
        engine.registerClueObligations(
          makeClue({
            id: cid,
            sessionKey: `lark:oc_group_${suffix}`,
            chatType: 'group',
            triggerMsgId: `om_batch_${suffix}`,
            createdAt: 1_000,
          }),
          { nowMs: 1_000 },
        );
      }

      const summary = await engine.verifyForDecision({
        clueIds,
        nowMs: 5_000,
      });

      assert.equal(mgetSpawns, 1, '20 om_ probes MUST coalesce into 1 +messages-mget call');
      assert.equal(
        readStatusSpawns,
        1,
        '20 om_ probes MUST coalesce into 1 +messages-read-status call',
      );
      assert.deepEqual(
        reactionsListIds,
        ['om_batch_14'],
        'ONLY truncated acknowledging emoji probe om_batch_14 should trigger im reactions list fallback',
      );
      assert.deepEqual(
        summary.autoSettledClueIds.sort(),
        ['clue_batch_05', 'clue_batch_14'],
        'Both direct mget reaction (#05) and truncated >10 reaction (#14) MUST auto-settle!',
      );
      assert.equal(summary.tokensUsed, 0);
      assert.equal(summary.l1Calls, 0);
    } finally {
      db.close();
    }
  });

  it('5. 10,000 consecutive unchanged checks -> 0 L1 model calls / 0 tokens + exponential TTL backoff + L1 daily cap & weak-only ceiling', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      let externalPollCalls = 0;
      let l1Invocations = 0;

      const cmd: CommandRunner = {
        async run(bin: string, args: string[]): Promise<CommandResult> {
          externalPollCalls += 1;
          if (bin === 'lark-cli' && args[1] === '+messages-mget') {
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({
                messages: [
                  {
                    message_id: 'om_steady_1',
                    msg_type: 'text',
                    create_time: '1000',
                    sender: { id: 'ou_peer', name: 'Peer', sender_type: 'user' },
                    content: '还在排查吗？',
                  },
                ],
              }),
            };
          }
          if (bin === 'lark-cli' && args[1] === '+messages-read-status') {
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({
                items: [{ message_id: 'om_steady_1', is_read: false }],
                invalid_message_ids: [],
              }),
            };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };

      const baseTtlMs = 30_000;
      const maxTtlMs = 2 * 3_600_000;
      const engine = new EpistemicProbeEngine({
        db,
        cmd,
        selfUserId: 'ou_self_me',
        baseTtlMs,
        maxTtlMs,
        jitterRatio: 0.05,
        maxDailyL1Calls: 3,
        classifyAmbiguousThread: async () => {
          l1Invocations += 1;
          return {
            verdict: 'peer_resolved_weak',
            reason: '同事已在群内回复临时绕过方案',
            tokensUsed: 48,
          };
        },
      });

      const clue = makeClue({
        id: 'clue_steady_10k',
        sessionKey: 'lark:oc_p2p_steady',
        chatType: 'p2p',
        triggerMsgId: 'om_steady_1',
        createdAt: 1_000,
      });
      engine.registerClueObligations(clue, { nowMs: 1_000 });

      // Canonical fingerprint stability check (ignores volatile timestamps)
      const fpA = computeCanonicalFingerprint('lark_im_message', {
        selfRead: false,
        selfAckEmojis: [],
        fetchedAt: 111,
      });
      const fpB = computeCanonicalFingerprint('lark_im_message', {
        fetchedAt: 999_999,
        selfAckEmojis: [],
        selfRead: false,
      });
      assert.equal(fpA, fpB, 'Canonical SHA-256 fingerprint MUST ignore volatile timestamps & key order');

      // Run 10,000 consecutive full unchanged checks (stepping `simNow` past the 2h max TTL cap each time
      // so ALL 10,000 checks execute full SHA-256 fingerprint short-circuiting + exponential TTL backoff!)
      let simNow = 10_000;
      const observedTtls: number[] = [];
      let cumulativeL1 = 0;
      let cumulativeTokens = 0;

      for (let i = 0; i < 10_000; i += 1) {
        const res = await engine.verifyForDecision({
          clueIds: [clue.id],
          nowMs: simNow,
        });
        cumulativeL1 += res.l1Calls;
        cumulativeTokens += res.tokensUsed;

        if (observedTtls.length < 6) {
          const probe = engine.listProbes('lark_im_message')[0]!;
          observedTtls.push(probe.validUntil - simNow);
        }
        simNow += maxTtlMs + 1_000;
      }

      const finalProbe = engine.listProbes('lark_im_message')[0]!;
      assert.equal(finalProbe.unchangedStreak, 9_999, '10,000 unchanged checks -> streak = 9999');
      assert.equal(cumulativeL1, 0, '10,000 unchanged checks MUST trigger 0 L1 model calls');
      assert.equal(cumulativeTokens, 0, '10,000 unchanged checks MUST consume 0 LLM tokens');
      assert.ok(observedTtls.length >= 5, 'Should observe progressive exponential TTL steps');
      assert.ok(observedTtls[1]! > observedTtls[0]!, 'Streak 1 TTL > Streak 0 TTL (~2x)');
      assert.ok(observedTtls[2]! > observedTtls[1]!, 'Streak 2 TTL > Streak 1 TTL (~4x)');
      assert.ok(observedTtls[3]! > observedTtls[2]!, 'Streak 3 TTL > Streak 2 TTL (~8x)');
      assert.ok(observedTtls.every((ttl) => ttl <= maxTtlMs));
      assert.equal(externalPollCalls, 20_000, '10,000 checks x (1 mget + 1 read-status)');

      // Verify L1 Micro-Model Gate: weak-only ceiling (`folded`, NEVER `strong` silent deletion),
      // `(obligation_id, latest_reply_msg_id)` deduplication, and `maxDailyL1Calls` hard cap!
      const ambiguousClues = [1, 2, 3, 4].map((n) => {
        const c = makeClue({
          id: `clue_l1_${n}`,
          sessionKey: `lark:oc_group_l1_${n}`,
          chatType: 'group',
          triggerMsgId: `msg_local_l1_${n}`,
          createdAt: simNow,
        });
        engine.registerClueObligations(c, { nowMs: simNow });
        engine.recordLocalMessage({
          sessionKey: c.sessionKey,
          msgId: `msg_peer_ambig_${n}`,
          senderId: 'ou_teammate_z',
          senderName: '赵六',
          isSelf: false,
          replyToMsgId: c.triggerMsgId,
          text: '刚才切了下网关权重，现在曲线看着平稳下来了', // Ambiguous (no explicit "已修复" L0 keyword)
          occurredAt: simNow + 1_000,
          nowMs: simNow + 1_000,
        });
        return c;
      });

      const l1Pass1 = await engine.verifyForDecision({
        clueIds: ambiguousClues.map((c) => c.id),
        nowMs: simNow + 5_000,
      });
      assert.equal(
        l1Pass1.l1Calls,
        3,
        'Daily cap maxDailyL1Calls=3 MUST stop 4th clue from invoking L1!',
      );
      assert.equal(l1Invocations, 3);
      assert.equal(
        l1Pass1.autoSettledClueIds.length,
        0,
        'L1 MUST NEVER produce strong silent auto-settlement!',
      );
      assert.equal(
        l1Pass1.autoFoldedClues.length,
        3,
        'L1 peer_resolved_weak MUST only fold clues as weak evidence!',
      );

      // Re-verifying the exact same threads MUST hit `(obligation_id, latest_reply_msg_id)` dedup -> 0 new L1 calls!
      const l1Pass2 = await engine.verifyForDecision({
        clueIds: ambiguousClues.slice(0, 2).map((c) => c.id),
        nowMs: simNow + 10_000,
        forceRefresh: true,
      });
      assert.equal(l1Pass2.l1Calls, 0);
      assert.equal(l1Pass2.tokensUsed, 0);
    } finally {
      db.close();
    }
  });

  it('6. Codebase MR + Lark Approval adapters and Promise.race JIT deadline enforcement', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      let slowMode = false;
      const cmd: CommandRunner = {
        async run(bin: string, args: string[]): Promise<CommandResult> {
          if (slowMode) {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 250);
              t.unref?.();
            });
          }
          if (bin === 'bytedcli' && args.includes('codebase') && args.includes('mr')) {
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({ data: { state: 'merged', merged: true } }),
            };
          }
          if (bin === 'lark-cli' && args[0] === 'approval') {
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({
                status: 'PENDING',
                tasks: [{ id: 'task_1', user_id: 'ou_self_me', status: 'APPROVED' }],
              }),
            };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };

      const engine = new EpistemicProbeEngine({
        db,
        cmd,
        selfUserId: 'ou_self_me',
      });

      const mrClue = makeClue({
        id: 'clue_mr_1',
        triggerMsgId: '',
        messages: [],
        summary: '请帮忙合入 https://code.byted.org/supamec/engine-repo/merge_requests/821',
      });
      const approvalClue = makeClue({
        id: 'clue_approval_1',
        triggerMsgId: '',
        messages: [],
        summary: '请处理权限审批 instance_code: APR_INST_992817',
      });

      engine.registerClueObligations(mrClue, { nowMs: 1_000 });
      engine.registerClueObligations(approvalClue, { nowMs: 1_000 });

      // Test JIT deadline (`deadlineMs: 60` while CLI takes `250ms`)
      slowMode = true;
      const timedOutRun = await engine.verifyForDecision({
        clueIds: [mrClue.id, approvalClue.id],
        deadlineMs: 60,
        nowMs: 2_000,
        forceRefresh: true,
      });
      assert.ok(timedOutRun.timedOutCount >= 1, 'Should enforce Promise.race deadline cleanly');

      // Let in-flight finish, then verify fast path settles both MR and Approval
      await new Promise<void>((resolve) => setTimeout(resolve, 260));
      slowMode = false;
      const settledRun = await engine.verifyForDecision({
        clueIds: [mrClue.id, approvalClue.id],
        nowMs: 5_000,
        forceRefresh: true,
      });
      assert.deepEqual(
        settledRun.autoSettledClueIds.sort(),
        [approvalClue.id, mrClue.id].sort(),
      );
    } finally {
      db.close();
    }
  });

  it('7. Single-flight deduplication, maxDomainConcurrency=2 cap, git_ref & lark_thread adapters', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      let activeBytedCli = 0;
      let peakBytedCli = 0;
      let meegoSpawns = 0;
      let gitLanded = false;

      const cmd: CommandRunner = {
        async run(bin: string, args: string[]): Promise<CommandResult> {
          if (bin === 'bytedcli') {
            meegoSpawns += 1;
            activeBytedCli += 1;
            peakBytedCli = Math.max(peakBytedCli, activeBytedCli);
            await new Promise<void>((resolve) => setTimeout(resolve, 25));
            activeBytedCli -= 1;
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({ data: { status: 'closed', assignees: ['ou_self_me'] } }),
            };
          }
          if (bin === 'git' && args[0] === 'merge-base') {
            return { code: gitLanded ? 0 : 1, stdout: '', stderr: '' };
          }
          if (bin === 'lark-cli' && args[1] === '+threads-messages-list') {
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({
                messages: [
                  {
                    message_id: 'om_thread_self_1',
                    create_time: '5000',
                    sender: { id: 'ou_self_me', name: '张三', sender_type: 'user' },
                    content: '已在话题中答复确认',
                  },
                ],
              }),
            };
          }
          if (bin === 'lark-cli' && args[1] === '+messages-mget') {
            return { code: 0, stderr: '', stdout: JSON.stringify({ messages: [] }) };
          }
          if (bin === 'lark-cli' && args[1] === '+messages-read-status') {
            return { code: 0, stderr: '', stdout: JSON.stringify({ items: [] }) };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };

      const engine = new EpistemicProbeEngine({
        db,
        cmd,
        selfUserId: 'ou_self_me',
        maxDomainConcurrency: 2,
      });

      const meegoClueIds: string[] = [];
      for (let i = 1; i <= 5; i += 1) {
        const c = makeClue({
          id: `clue_conc_meego_${i}`,
          triggerMsgId: '',
          messages: [],
          bugTicketUrl: `https://meego.feishu.cn/supamec/issue/detail/5000${i}`,
        });
        meegoClueIds.push(c.id);
        engine.registerClueObligations(c, { nowMs: 1_000 });
      }

      // Fire two overlapping `verifyForDecision` calls concurrently on the same 5 Meego clues:
      // - Single-flight dedup MUST coalesce into 5 spawns (not 10!)
      // - Domain semaphore MUST bound peak concurrency on `bytedcli` to <= 2!
      const [waveA, waveB] = await Promise.all([
        engine.verifyForDecision({ clueIds: meegoClueIds, nowMs: 2_000 }),
        engine.verifyForDecision({ clueIds: meegoClueIds, nowMs: 2_000 }),
      ]);
      assert.equal(meegoSpawns, 5, 'Concurrent verifyForDecision calls MUST share single-flight probes');
      assert.ok(peakBytedCli <= 2, `Expected peak bytedcli concurrency <= 2, got ${peakBytedCli}`);
      assert.equal(waveA.autoSettledClueIds.length, 5);
      assert.equal(waveB.autoSettledClueIds.length, 5);

      // Verify `lark_thread` + `git_ref` (`deliver_commitment`) obligation lifecycle
      const gitAndThreadClue = makeClue({
        id: 'clue_thread_and_git',
        sessionKey: 'lark:oc_topic_dev',
        chatType: 'topic',
        threadId: 'omt_topic_thread_99',
        triggerMsgId: 'om_topic_root_99',
        createdAt: 1_000,
      });
      const obs = engine.registerClueObligations(gitAndThreadClue, {
        nowMs: 1_000,
        gitRef: {
          repoPath: '/repo/supamec',
          commitSha: 'deadbeef1234',
          targetBranch: 'origin/main',
        },
      });
      assert.deepEqual(
        obs.map((o) => o.predicate).sort(),
        ['ack', 'deliver_commitment'],
      );

      // Thread has self reply (`ack` -> fulfilled), git commit not yet ancestor (`deliver_commitment` -> open)
      const g1 = await engine.verifyForDecision({
        clueIds: [gitAndThreadClue.id],
        nowMs: 3_000,
        forceRefresh: true,
      });
      assert.equal(
        g1.obligationsByClueId[gitAndThreadClue.id]?.find((o) => o.predicate === 'ack')?.outcome,
        'fulfilled',
      );
      assert.equal(
        g1.obligationsByClueId[gitAndThreadClue.id]?.find(
          (o) => o.predicate === 'deliver_commitment',
        )?.outcome,
        'open',
      );
      assert.deepEqual(g1.autoSettledClueIds, []);

      // Commit lands on `origin/main` -> `deliver_commitment` fulfills -> Clue settles!
      gitLanded = true;
      const g2 = await engine.verifyForDecision({
        clueIds: [gitAndThreadClue.id],
        nowMs: 10_000,
        forceRefresh: true,
      });
      assert.deepEqual(g2.autoSettledClueIds, [gitAndThreadClue.id]);
    } finally {
      db.close();
    }
  });
});
