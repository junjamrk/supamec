import { randomUUID } from 'node:crypto';
import type { BrainStore } from './store.js';
import type { BrainOpenLoop, OpenLoopKind } from './types.js';

const PURE_ACK_RE =
  /^(?:收到|好的?|好嘞|ok|okay|嗯+|哈哈+|666|辛苦了?|谢谢|多谢|感谢|明白|了解|没问题|👍|👌|🙏|\+1)+[。.!！~～\s]*$/i;

const SOFT_COMMITMENT_RE =
  /^(?:我看(?:一下|下|看)|我查(?:一下|下)|稍后(?:回|看|同步)|晚点(?:回|看|给)|等下看|我跟进下)[。.!！~～\s]*$/i;

const OUTBOUND_QUESTION_RE =
  /(?:[?？]|确认(?:一)?下|什么时候|几点能|发我|同步(?:一)?下|看(?:一)?下|好吗|可以吗|来得及吗)/i;

/**
 * Computes elapsed working hours (`09:00–21:00` Mon–Fri, UTC+8) between two timestamps so
 * weekend/midnight messages don't prematurely trigger `reply_owed_by_me`.
 */
export function computeWorkingHoursBetween(startMs: number, endMs: number): number {
  if (endMs <= startMs) return 0;
  const stepMs = 15 * 60 * 1000; // 15-minute resolution
  let workMs = 0;
  const tzOffsetMs = 8 * 3600 * 1000; // Asia/Shanghai UTC+8

  for (let t = startMs; t < endMs; t += stepMs) {
    const sliceEnd = Math.min(endMs, t + stepMs);
    const local = new Date(t + tzOffsetMs);
    const day = local.getUTCDay(); // 0 = Sun, 6 = Sat
    if (day === 0 || day === 6) continue;
    const hour = local.getUTCHours() + local.getUTCMinutes() / 60;
    if (hour >= 9 && hour < 21) {
      workMs += sliceEnd - t;
    }
  }

  return workMs / 3_600_000;
}

export interface ThreadMessageTurn {
  evidenceId: string;
  channelKey: string;
  rootId?: string;
  isSelf: boolean;
  isAtMe: boolean;
  isP2p: boolean;
  senderId?: string;
  senderName?: string;
  isVipOrBoss?: boolean;
  text: string;
  occurredAt: number;
}

/**
 * First-Class Open-Loop Commitment Engine (`research-memory-agents.md` §4.5 & §9.6).
 *
 * Covers all 8 proactive signals:
 * 1. `reply_owed_by_me` (peer last substantive message, @me or P2P, >= 4 work hours)
 * 2. `awaiting_reply` (self last question/request, >= 1 workday [10 work hours])
 * 3. `i_owe` (self commitment or "我看下" soft commitment)
 * 4. `owed_to_me` (counterparty promise to self)
 * 5. `meeting_action` (VC minutes action item)
 * 6. `mr_review_or_ci` (MR review requested or own MR blocked / CI failed)
 * 7. `meego_due` (assigned Meego approaching deadline)
 * 8. `fyi_owned_module` (group discusses owned module without @me -> `digestOnly = true`)
 */
export class OpenLoopEngine {
  private readonly store: BrainStore;

  constructor(store: BrainStore) {
    this.store = store;
  }

  /**
   * Deterministic L0 thread state machine: processes chronological turns in a thread/P2P
   * and opens/closes/converts `reply_owed_by_me`, `awaiting_reply`, and soft `i_owe` loops!
   */
  evaluateThreadTurns(turns: ThreadMessageTurn[], nowMs = Date.now()): BrainOpenLoop[] {
    if (turns.length === 0) return [];
    const sorted = [...turns].sort((a, b) => a.occurredAt - b.occurredAt);
    const first = sorted[0]!;
    const channelKey = first.channelKey;
    const rootId = first.rootId;
    const threadIdSuffix = rootId ? `${channelKey}#${rootId}` : channelKey;
    const replyOwedId = `loop_reply_${threadIdSuffix}`;
    const awaitingId = `loop_await_${threadIdSuffix}`;

    let earliestUnansweredPeer: ThreadMessageTurn | null = null;
    let lastSelfQuestion: ThreadMessageTurn | null = null;

    for (const turn of sorted) {
      const clean = turn.text.trim();
      if (!clean) continue;

      if (!turn.isSelf) {
        // Peer substantive reply closes our `awaiting_reply`
        if (!PURE_ACK_RE.test(clean)) {
          lastSelfQuestion = null;
          const existingAwait = this.store.getOpenLoop(awaitingId);
          if (existingAwait && existingAwait.status === 'open') {
            this.closeLoopInternal(existingAwait.id, turn.occurredAt);
          }
        }
        // Peer @me or P2P starts (but does not reset!) the unanswered clock
        if ((turn.isAtMe || turn.isP2p) && !PURE_ACK_RE.test(clean)) {
          if (!earliestUnansweredPeer) {
            earliestUnansweredPeer = turn;
          }
        }
      } else {
        // Self message!
        if (PURE_ACK_RE.test(clean)) {
          // Pure "收到/好的/👍" does NOT count as answering `reply_owed_by_me`!
          continue;
        }
        if (SOFT_COMMITMENT_RE.test(clean)) {
          // "我看下" closes raw `reply_owed_by_me` and converts it into a soft `i_owe` commitment!
          const contextPeer = earliestUnansweredPeer;
          earliestUnansweredPeer = null;
          const existingReply = this.store.getOpenLoop(replyOwedId);
          if (existingReply && existingReply.status === 'open') {
            this.closeLoopInternal(existingReply.id, turn.occurredAt);
          }
          this.registerExplicitLoop({
            id: `loop_soft_${turn.evidenceId}`,
            kind: 'i_owe',
            channelKey,
            rootId,
            counterpartyId: contextPeer?.senderId,
            counterpartyName: contextPeer?.senderName,
            isVipOrBoss: contextPeer?.isVipOrBoss,
            summary: contextPeer
              ? `你回复了「${clean}」，待跟进 ${contextPeer.senderName || '对方'} 的请求：${contextPeer.text.slice(0, 60)}`
              : `软承诺待兑现：「${clean}」`,
            quote: clean,
            sourceEvidenceId: turn.evidenceId,
            openedAt: turn.occurredAt,
            dueAt: turn.occurredAt + 24 * 3600 * 1000,
          });
          continue;
        }

        // Substantive self reply -> immediately closes `reply_owed_by_me`!
        earliestUnansweredPeer = null;
        const existingReply = this.store.getOpenLoop(replyOwedId);
        if (existingReply && existingReply.status === 'open') {
          this.closeLoopInternal(existingReply.id, turn.occurredAt);
        }

        if (OUTBOUND_QUESTION_RE.test(clean)) {
          lastSelfQuestion = turn;
        }
      }
    }

    const activeOut: BrainOpenLoop[] = [];

    // Check if `earliestUnansweredPeer` crossed >= 4 working hours
    if (earliestUnansweredPeer) {
      const workHrs = computeWorkingHoursBetween(earliestUnansweredPeer.occurredAt, nowMs);
      if (workHrs >= 4) {
        const loop = this.store.upsertOpenLoop({
          id: replyOwedId,
          kind: 'reply_owed_by_me',
          status: 'open',
          channelKey,
          rootId,
          counterpartyId: earliestUnansweredPeer.senderId,
          counterpartyName: earliestUnansweredPeer.senderName,
          isVipOrBoss: earliestUnansweredPeer.isVipOrBoss,
          summary: `欠回复 ${earliestUnansweredPeer.senderName || '同事'}（已超 ${Math.round(workHrs)} 工作小时）：${earliestUnansweredPeer.text.slice(0, 72)}`,
          quote: earliestUnansweredPeer.text.slice(0, 120),
          sourceEvidenceId: earliestUnansweredPeer.evidenceId,
          digestOnly: false,
          openedAt: earliestUnansweredPeer.occurredAt,
          dueAt: null,
          closedAt: null,
          updatedAt: nowMs,
        });
        activeOut.push(loop);
      }
    }

    // Check if `lastSelfQuestion` crossed >= 1 workday (10 working hours)
    if (lastSelfQuestion) {
      const workHrs = computeWorkingHoursBetween(lastSelfQuestion.occurredAt, nowMs);
      if (workHrs >= 10) {
        const lastPeer = [...sorted].reverse().find((t) => !t.isSelf);
        const loop = this.store.upsertOpenLoop({
          id: awaitingId,
          kind: 'awaiting_reply',
          status: 'open',
          channelKey,
          rootId,
          counterpartyId: lastPeer?.senderId,
          counterpartyName: lastPeer?.senderName,
          isVipOrBoss: lastPeer?.isVipOrBoss,
          summary: `等待对方回复（已超 ${Math.round(workHrs)} 工作小时）：${lastSelfQuestion.text.slice(0, 72)}`,
          quote: lastSelfQuestion.text.slice(0, 120),
          sourceEvidenceId: lastSelfQuestion.evidenceId,
          digestOnly: false,
          openedAt: lastSelfQuestion.occurredAt,
          dueAt: null,
          closedAt: null,
          updatedAt: nowMs,
        });
        activeOut.push(loop);
      }
    }

    return activeOut;
  }

  /**
   * Registers any of the structured/extracted loop signals (`i_owe`, `owed_to_me`,
   * `meeting_action`, `mr_review_or_ci`, `meego_due`, `fyi_owned_module`).
   */
  registerExplicitLoop(input: {
    id?: string;
    kind: OpenLoopKind;
    channelKey: string;
    rootId?: string;
    counterpartyId?: string;
    counterpartyName?: string;
    isVipOrBoss?: boolean;
    summary: string;
    quote?: string;
    sourceEvidenceId?: string;
    linkedClaimId?: string;
    openedAt: number;
    dueAt?: number | null;
    nowMs?: number;
  }): BrainOpenLoop {
    const now = input.nowMs ?? Date.now();
    const id = input.id ?? `loop_${randomUUID().slice(0, 12)}`;
    const digestOnly = input.kind === 'fyi_owned_module';
    const loop = this.store.upsertOpenLoop({
      id,
      kind: input.kind,
      status: 'open',
      channelKey: input.channelKey,
      rootId: input.rootId,
      counterpartyId: input.counterpartyId,
      counterpartyName: input.counterpartyName,
      isVipOrBoss: input.isVipOrBoss,
      summary: input.summary,
      quote: input.quote,
      sourceEvidenceId: input.sourceEvidenceId,
      linkedClaimId: input.linkedClaimId,
      digestOnly,
      openedAt: input.openedAt,
      dueAt: input.dueAt ?? null,
      closedAt: null,
      updatedAt: now,
    });

    this.store.recordMemoryOp({
      opType: 'OPEN_LOOP',
      targetKind: 'loop',
      targetId: loop.id,
      beforeSnapshot: null,
      afterSnapshot: { loop },
      reason: `Opened ${loop.kind} loop`,
      createdAt: now,
    });

    return loop;
  }

  /**
   * Fulfillment detection NEVER auto-closes commitments: it proposes closure with evidence
   * (`fulfilled_proposed`) for 1-click user confirmation in Morning Note / Session View.
   */
  proposeFulfillment(
    loopId: string,
    fulfillmentEvidenceId: string,
    note: string,
    nowMs = Date.now(),
  ): BrainOpenLoop | null {
    const cur = this.store.getOpenLoop(loopId);
    if (!cur || cur.status === 'closed') return cur;
    return this.store.upsertOpenLoop({
      ...cur,
      status: 'fulfilled_proposed',
      fulfillmentEvidenceId,
      fulfillmentNote: note,
      updatedAt: nowMs,
    });
  }

  /**
   * Confirms closure of a loop AND expires its linked `brain_claims` row (`research-memory-agents.md` §4.5).
   */
  confirmCloseLoop(loopId: string, nowMs = Date.now()): BrainOpenLoop | null {
    return this.closeLoopInternal(loopId, nowMs);
  }

  private closeLoopInternal(loopId: string, closedAt: number): BrainOpenLoop | null {
    const cur = this.store.getOpenLoop(loopId);
    if (!cur) return null;
    const closed = this.store.upsertOpenLoop({
      ...cur,
      status: 'closed',
      closedAt,
      updatedAt: closedAt,
    });
    if (cur.linkedClaimId) {
      this.store.updateClaim(cur.linkedClaimId, {
        status: 'superseded',
        validTo: closedAt,
        updatedAt: closedAt,
      });
    }
    this.store.recordMemoryOp({
      opType: 'CLOSE_LOOP',
      targetKind: 'loop',
      targetId: loopId,
      beforeSnapshot: { status: cur.status },
      afterSnapshot: { status: 'closed', closedAt },
      reason: 'Closed open loop',
      createdAt: closedAt,
    });
    return closed;
  }

  /**
   * Deterministic urgency ranking (`asOfMs` reproducible).
   */
  rankActiveLoops(nowMs = Date.now(), opts: { includeDigestOnly?: boolean } = {}): BrainOpenLoop[] {
    const loops = this.store.listOpenLoops({
      statuses: ['open', 'fulfilled_proposed'],
      includeDigestOnly: opts.includeDigestOnly ?? false,
    });

    const counterpartyCounts = new Map<string, number>();
    for (const l of loops) {
      if (l.counterpartyId) {
        counterpartyCounts.set(l.counterpartyId, (counterpartyCounts.get(l.counterpartyId) ?? 0) + 1);
      }
    }

    const scoreLoop = (l: BrainOpenLoop): number => {
      let score = 0;
      if (l.isVipOrBoss) score += 40;
      if (l.dueAt !== null) {
        const hrsLeft = (l.dueAt - nowMs) / 3_600_000;
        if (hrsLeft <= 0) score += 60; // overdue
        else if (hrsLeft <= 4) score += 50;
        else if (hrsLeft <= 24) score += 35;
        else if (hrsLeft <= 48) score += 20;
      }
      const ageDays = Math.max(0, (nowMs - l.openedAt) / (24 * 3_600_000));
      score += Math.min(25, ageDays * 4);
      if (l.counterpartyId) {
        score += Math.min(15, ((counterpartyCounts.get(l.counterpartyId) ?? 1) - 1) * 5);
      }
      if (l.status === 'fulfilled_proposed') score -= 10;
      return score;
    };

    return [...loops].sort((a, b) => scoreLoop(b) - scoreLoop(a) || a.openedAt - b.openedAt);
  }
}
