import { createHash } from 'node:crypto';
import type { EventBus } from './bus.js';
import type { SpyDb } from './db.js';
import {
  ALLOWED_GRANT_KINDS,
  type Card,
  type CardButton,
  type CardChannel,
  type CardDetail,
  type CardState,
  type CardType,
  type GrantKind,
  type LedgerOutcome,
  type NotifierPort,
  type TriggersConfig,
} from './types.js';

export interface CardUpsertInput {
  thread_key: string;
  job_id?: string | null;
  type: CardType;
  channel: CardChannel;
  lines: string[];
  buttons: CardButton[];
  links?: Record<string, string>;
  codex_thread?: string | null;
  state?: CardState;
  feishu_msg_id?: string | null;
  grant_offer?: boolean;
  detail?: CardDetail;
  updated_at?: number;
}

export interface CardStoreOptions {
  notifier?: NotifierPort;
  triggers?: TriggersConfig;
  now?: () => number;
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries = keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`);
  return `{${entries.join(',')}}`;
}

export function normalizeCardLines(lines: string[]): string[] {
  const cleaned = lines.map((l) => l.trim()).filter((l) => l.length > 0);
  if (cleaned.length <= 5) return cleaned;
  const last = cleaned[cleaned.length - 1] ?? '';
  if (last.startsWith('因为：') || last.startsWith('因为:')) {
    return [...cleaned.slice(0, 4), last];
  }
  return cleaned.slice(0, 5);
}

export function normalizeCardButtons(buttons: CardButton[]): CardButton[] {
  return buttons.slice(0, 3);
}

/**
 * Computes the complete displayed revision digest (P0-01, R2-01, R3-06):
 * includes lines, buttons (with ops/urls), draft, spec_markdown, structured tickets
 * (including descriptions/service_id/canonical_repo/repo_path), service_id, deliverables,
 * candidate_sha, base_sha, questions, branch, diff_stat, dispatch artifacts, resume_after_bind,
 * and choice_ops.
 */
export function computeCardPayloadSha(input: {
  thread_key: string;
  type: CardType;
  lines: string[];
  buttons: CardButton[];
  detail: CardDetail;
}): string {
  const detailAny = input.detail as Record<string, unknown>;
  const canonical = stableStringify({
    thread_key: input.thread_key,
    type: input.type,
    lines: input.lines,
    buttons: input.buttons.map((b) => ({
      id: b.id,
      label: b.label,
      primary: Boolean(b.primary),
      style: b.style ?? null,
      ops: b.ops ?? [],
      action: b.action ?? 'execute',
      url: b.url ?? null,
    })),
    draft: input.detail.draft ?? null,
    service_id: input.detail.service_id ?? null,
    spec_markdown: input.detail.spec_markdown ?? null,
    spec_stage: input.detail.spec_stage ?? null,
    tickets: detailAny.tickets ?? null,
    deliverables: input.detail.deliverables ?? null,
    candidate_sha: input.detail.candidate_sha ?? null,
    base_sha: input.detail.base_sha ?? null,
    questions: input.detail.questions ?? null,
    branch: input.detail.branch ?? null,
    diff_stat: input.detail.diff_stat ?? null,
    choice_ops: input.detail.choice_ops ?? null,
    dispatch_plan_file: input.detail.dispatch_plan_file ?? null,
    dispatch_plan_sha: input.detail.dispatch_plan_sha ?? null,
    resume_after_bind: input.detail.resume_after_bind ?? null,
    alert_fp: input.detail.alert_fp ?? null,
    episode_gen: input.detail.episode_gen ?? null,
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}

/**
 * R4-21: Complete signature over EVERY field that affects the rendered remote Feishu card
 * (including `state`, `detail.open_url`, `links`, `grant_offer`, `collapse_reason`, `last_outcome`, `payload_sha`).
 */
export function computeFeishuRenderSignature(card: Card): string {
  const canonical = stableStringify({
    thread_key: card.thread_key,
    type: card.type,
    channel: card.channel,
    state: card.state,
    lines: card.lines,
    buttons: card.buttons,
    links: card.links,
    grant_offer: card.grant_offer,
    payload_sha: card.payload_sha,
    open_url: card.detail.open_url ?? null,
    collapse_reason: card.detail.collapse_reason ?? null,
    last_outcome: card.detail.last_outcome ?? null,
  });
  return `sig:${createHash('sha256').update(canonical).digest('hex').slice(0, 24)}`;
}

function outcomeStatusText(state: CardState, outcome?: LedgerOutcome, collapseReason?: string): string {
  if (state === 'collapsed') {
    if (outcome === 'undone') return '状态：已撤销';
    return `状态：已折叠（${collapseReason ?? '已处理'}）`;
  }
  switch (outcome) {
    case 'failed':
      return '状态：执行失败 ✗';
    case 'unknown':
      return '状态：结果不确定 ⚠️';
    case 'undone':
      return '状态：已撤销';
    case 'partial_undone':
      return '状态：部分撤销 ⚠️';
    case 'ok':
    default:
      return '状态：已完成 ✓';
  }
}

export function renderFeishuInteractiveCard(
  card: Card,
  publicBaseUrl?: string,
): Record<string, unknown> {
  const displayLines = card.lines.slice(0, 3);
  const title = displayLines[0] ?? card.thread_key;
  const bodyLines = displayLines.slice(1);

  const templateByState: Record<CardState, string> = {
    open: card.channel === 'interrupt' ? 'red' : 'blue',
    done: card.detail.last_outcome === 'failed' || card.detail.last_outcome === 'unknown' ? 'orange' : 'green',
    collapsed: 'grey',
  };

  const stateTag =
    card.state === 'done'
      ? card.detail.last_outcome === 'failed'
        ? ' · 执行失败 ✗'
        : card.detail.last_outcome === 'unknown'
          ? ' · 结果不确定 ⚠️'
          : card.detail.last_outcome === 'partial_undone'
            ? ' · 部分撤销'
            : ' · 已完成 ✓'
      : card.state === 'collapsed'
        ? ` · ${card.detail.collapse_reason ?? '已折叠'}`
        : '';

  const elements: Array<Record<string, unknown>> = [];

  if (bodyLines.length > 0) {
    elements.push({
      tag: 'markdown',
      content: bodyLines.join('\n'),
    });
  }

  if (card.detail.last_outcome === 'unknown') {
    elements.push({
      tag: 'markdown',
      content: '⚠️ **结果不确定，请人工核对（未自动重试）**',
    });
  }

  if (card.state === 'open') {
    const remoteButtons = card.buttons.slice(0, 2);
    if (remoteButtons.length > 0) {
      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        columns: remoteButtons.map((btn) => {
          const isNavAction = btn.action === 'open_detail' || btn.action === 'handoff_terminal';
          const resolvedUrl =
            btn.url ??
            card.detail.open_url ??
            (publicBaseUrl
              ? `${publicBaseUrl.replace(/\/+$/, '')}/#card=${encodeURIComponent(card.thread_key)}`
              : undefined);

          if (isNavAction && resolvedUrl) {
            return {
              tag: 'column',
              width: 'auto',
              elements: [
                {
                  tag: 'button',
                  text: { tag: 'plain_text', content: btn.label },
                  type: btn.primary || btn.style === 'primary' ? 'primary' : 'default',
                  url: resolvedUrl,
                  behaviors: [{ type: 'open_url', default_url: resolvedUrl }],
                },
              ],
            };
          }

          return {
            tag: 'column',
            width: 'auto',
            elements: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: btn.label },
                type:
                  btn.primary || btn.style === 'primary'
                    ? 'primary'
                    : btn.style === 'danger'
                      ? 'danger'
                      : 'default',
                value: {
                  thread_key: card.thread_key,
                  choice: btn.id,
                  payload_sha: card.payload_sha,
                },
              },
            ],
          };
        }),
      });
    }
  } else {
    elements.push({
      tag: 'markdown',
      content: outcomeStatusText(card.state, card.detail.last_outcome, card.detail.collapse_reason),
    });
  }

  return {
    schema: '2.0',
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    header: {
      title: {
        tag: 'plain_text',
        content: `${title}${stateTag}`.slice(0, 100),
      },
      template: templateByState[card.state],
    },
    body: {
      elements,
    },
  };
}

export class CardStore {
  private earAlert = false;
  private readonly notifier?: NotifierPort;
  private readonly triggers?: TriggersConfig;
  private readonly now: () => number;
  // R3-32: Serialized per-feishu_msg_id patch queue so unordered patches NEVER overwrite newer canonical state!
  private readonly patchQueues = new Map<string, Promise<void>>();
  // R36 P0-3: Monotonic per-thread remote binding epoch incremented whenever `resetRemoteBindings` fires!
  private readonly remoteBindingEpoch = new Map<string, number>();
  // R38 P1-10: Superseded episode card snapshots keyed by `${threadKey}:${epoch}` so a late send receipt
  // from Outage 1 still receives a compensating collapsed/recovered patch without attaching to Outage 2!
  private readonly supersededSnapshots = new Map<string, Card>();

  constructor(
    private readonly db: SpyDb,
    private readonly bus: EventBus,
    opts?: CardStoreOptions,
  ) {
    this.notifier = opts?.notifier;
    this.triggers = opts?.triggers;
    this.now = opts?.now ?? (() => Date.now());
  }

  getRemoteBindingEpoch(threadKey: string): number {
    const cached = this.remoteBindingEpoch.get(threadKey);
    if (cached !== undefined) return cached;
    const persisted = Number(this.db.getCursor(`feishu:binding_epoch:${threadKey}`) ?? '0') || 0;
    if (persisted > 0) {
      this.remoteBindingEpoch.set(threadKey, persisted);
    }
    return persisted;
  }

  private enqueueSerializedPatchOp(feishuMsgId: string, op: () => Promise<void>): Promise<void> {
    if (!feishuMsgId) return Promise.resolve();
    const prev = this.patchQueues.get(feishuMsgId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(op)
      .catch(() => {});
    const tracked = next.finally(() => {
      if (this.patchQueues.get(feishuMsgId) === tracked) {
        this.patchQueues.delete(feishuMsgId);
      }
    });
    this.patchQueues.set(feishuMsgId, tracked);
    return tracked;
  }

  /**
   * R3-32, R41 P1-13 & R41 P1-14:
   * - Serializes ALL Feishu patches (both ordinary & compensating!) per `feishu_msg_id`.
   * - Never overwrites a detached/rolled-over message with an old `open` `snapshotAtQueue`.
   * - Persists failed/false patch attempts into `feishu:pending_comp_patches` so subsequent ticks retry!
   */
  scheduleFeishuPatch(feishuMsgId: string, threadKey: string): Promise<void> {
    if (!this.notifier || !feishuMsgId) return Promise.resolve();
    const queuedEpoch = this.getRemoteBindingEpoch(threadKey);
    const snapshotAtQueue = this.db.getCard(threadKey);
    return this.enqueueSerializedPatchOp(feishuMsgId, async () => {
      if (!this.notifier) return;
      const canonical = this.db.getCard(threadKey);
      const pendingComp = this.readPendingCompensatingPatches();
      const epochStillMatches = this.getRemoteBindingEpoch(threadKey) === queuedEpoch;
      const genStillMatches =
        !snapshotAtQueue ||
        (snapshotAtQueue.detail.episode_gen ?? null) === (canonical?.detail.episode_gen ?? null);

      let targetCard: Card | null = null;
      let isCompensatingTarget = false;
      if (canonical && epochStillMatches && genStillMatches && canonical.feishu_msg_id === feishuMsgId) {
        targetCard = canonical;
      } else if (pendingComp[feishuMsgId]) {
        // R41 P1-13: Message already detached/superseded and has a compensating collapsed target — NEVER send `open`!
        targetCard = pendingComp[feishuMsgId]!;
        isCompensatingTarget = true;
      } else if (snapshotAtQueue && snapshotAtQueue.feishu_msg_id === feishuMsgId) {
        if (snapshotAtQueue.state !== 'open') {
          targetCard = snapshotAtQueue;
        } else {
          // Detached after an `open` snapshot was queued: synthesize collapsed compensating card, NEVER `open`!
          targetCard = this.buildSupersededCompensatingCard(
            threadKey,
            feishuMsgId,
            queuedEpoch,
            snapshotAtQueue.detail.episode_gen,
          );
          isCompensatingTarget = Boolean(targetCard);
        }
      }
      if (!targetCard) return;

      let patchOk = false;
      try {
        patchOk = Boolean(await this.notifier.patchCard(feishuMsgId, targetCard));
      } catch {
        patchOk = false;
      }
      // R42 P1-12: Re-read canonical card, epoch, and pending compensating map AFTER `await this.notifier.patchCard`
      // so an already-running Gen-1 `open` patch that resolves AFTER rollover to Gen-2 NEVER deletes or overwrites
      // the newer `collapsed` rollover patch!
      const postCanonical = this.db.getCard(threadKey);
      const postEpochMatches = this.getRemoteBindingEpoch(threadKey) === queuedEpoch;
      const postGenMatches =
        !snapshotAtQueue ||
        (snapshotAtQueue.detail.episode_gen ?? null) === (postCanonical?.detail.episode_gen ?? null);
      const stillBoundToSameGeneration =
        Boolean(postCanonical) &&
        postEpochMatches &&
        postGenMatches &&
        postCanonical!.feishu_msg_id === feishuMsgId;

      if (patchOk) {
        const latest = this.readPendingCompensatingPatches();
        const latestEntry = latest[feishuMsgId];
        if (
          latestEntry &&
          latestEntry.state === targetCard.state &&
          computeFeishuRenderSignature(latestEntry) === computeFeishuRenderSignature(targetCard)
        ) {
          delete latest[feishuMsgId];
          this.writePendingCompensatingPatches(latest);
        }
      } else {
        // R41 P1-14 & R42 P1-12: Persist failed patch target for retry on future ticks WITHOUT clobbering
        // a `collapsed` rollover compensating entry with a stale `open` target!
        const latest = this.readPendingCompensatingPatches();
        const existingPending = latest[feishuMsgId];
        if (stillBoundToSameGeneration && postCanonical) {
          latest[feishuMsgId] = postCanonical;
          this.writePendingCompensatingPatches(latest);
        } else if (isCompensatingTarget && targetCard.state !== 'open') {
          latest[feishuMsgId] = targetCard;
          this.writePendingCompensatingPatches(latest);
        } else if (!existingPending) {
          const fallbackComp =
            targetCard.state !== 'open'
              ? targetCard
              : this.buildSupersededCompensatingCard(
                  threadKey,
                  feishuMsgId,
                  queuedEpoch,
                  snapshotAtQueue?.detail.episode_gen ?? targetCard.detail.episode_gen,
                );
          if (fallbackComp) {
            latest[feishuMsgId] = fallbackComp;
            this.writePendingCompensatingPatches(latest);
          }
        }
      }
    });
  }

  /**
   * R3-32: Public entry point for external callers (e.g. LarkWsSensor) to patch Feishu strictly
   * from the canonical persisted SQLite card through the serialized per-message queue.
   */
  async patchFromCanonical(threadKey: string, feishuMsgId?: string): Promise<boolean> {
    const canonical = this.db.getCard(threadKey);
    const targetMsgId = feishuMsgId || canonical?.feishu_msg_id || '';
    if (!canonical || !targetMsgId || !this.notifier) return false;
    await this.scheduleFeishuPatch(targetMsgId, threadKey);
    return true;
  }

  async flushPatches(): Promise<void> {
    while (this.patchQueues.size > 0) {
      await Promise.allSettled([...this.patchQueues.values()]);
    }
  }

  private resolveGrantCandidate(
    buttons: CardButton[],
    detail: CardDetail,
  ): { kind: GrantKind; target: string } | null {
    if (detail.grant_candidate && ALLOWED_GRANT_KINDS.has(detail.grant_candidate.kind)) {
      return { kind: detail.grant_candidate.kind, target: detail.grant_candidate.target };
    }
    const primary = buttons.find((b) => b.primary) ?? buttons[0];
    if (!primary?.ops || primary.ops.length === 0) return null;
    for (const op of primary.ops) {
      if (op.grant_kind && ALLOWED_GRANT_KINDS.has(op.grant_kind)) {
        const target = op.target ?? detail.chat_id ?? detail.service_id ?? detail.sender_id;
        if (target) {
          return { kind: op.grant_kind, target };
        }
      }
    }
    return null;
  }

  private shouldOfferGrant(buttons: CardButton[], detail: CardDetail, now: number): boolean {
    const candidate = this.resolveGrantCandidate(buttons, detail);
    if (!candidate) return false;
    const allowedList = this.triggers?.grants.allowed;
    if (allowedList && !allowedList.includes(candidate.kind)) {
      return false;
    }
    if (this.db.getActiveGrant(candidate.kind, candidate.target, now)) {
      return false;
    }
    const threshold = Math.max(5, this.triggers?.grants.offer_after_unedited ?? 5);
    const streak = this.db.getUneditedApprovalStreak(candidate.kind, candidate.target);
    return streak >= threshold;
  }

  private buildNextDetail(existing: Card | null, incoming: CardDetail | undefined): CardDetail {
    const next: CardDetail = { ...(incoming ?? {}) };

    if (existing) {
      const prev = existing.detail;
      if (
        next.merged_hits === undefined &&
        prev.merged_hits !== undefined &&
        prev.alert_fp &&
        prev.alert_fp === next.alert_fp &&
        next.alert_recovered !== true
      ) {
        next.merged_hits = prev.merged_hits;
      }

      if (prev.meeting_id && prev.meeting_id === next.meeting_id) {
        if (next.meeting_chat_id === undefined && prev.meeting_chat_id !== undefined) {
          next.meeting_chat_id = prev.meeting_chat_id;
        }
        if (next.meeting_vc_id === undefined && prev.meeting_vc_id !== undefined) {
          next.meeting_vc_id = prev.meeting_vc_id;
        }
        if (next.meeting_cal_event_id === undefined && prev.meeting_cal_event_id !== undefined) {
          next.meeting_cal_event_id = prev.meeting_cal_event_id;
        }
        if (next.meeting_minute_token === undefined && prev.meeting_minute_token !== undefined) {
          next.meeting_minute_token = prev.meeting_minute_token;
        }
      }
    }

    if (next.draft && next.original_draft === undefined) {
      next.original_draft = next.draft;
    }

    return next;
  }

  private performUpsertInTx(
    input: CardUpsertInput,
    now: number,
  ): { saved: Card; detachedPriorRemote: { mid: string; card: Card } | null } {
    const existing = this.db.getCard(input.thread_key);
    const lines = normalizeCardLines(input.lines);
    const buttons = normalizeCardButtons(input.buttons);
    const detail = this.buildNextDetail(existing, input.detail);

    const candidate = this.resolveGrantCandidate(buttons, detail);
    if (candidate && !detail.grant_candidate) {
      detail.grant_candidate = candidate;
    }

    const grantOffer =
      input.grant_offer === true ||
      (input.grant_offer !== false && this.shouldOfferGrant(buttons, detail, now));

    const payloadSha = computeCardPayloadSha({
      thread_key: input.thread_key,
      type: input.type,
      lines,
      buttons,
      detail,
    });

    // P0-01: When revision changes, atomically cancel any pending pre-execution claims for old revision!
    if (existing && existing.payload_sha !== payloadSha) {
      this.db.cancelPendingDecisions(
        input.thread_key,
        'card_revision_superseded',
        existing.payload_sha,
      );
    }

    // R35 P0-4: For SOC episodes (`s2_soc`), only carry forward `feishu_msg_id` within the SAME active episode!
    // Reopening a closed/recovered SOC card OR starting a new `episode_gen` MUST send a fresh Feishu interrupt card!
    const isSocThread =
      detail.scenario === 's2_soc' ||
      existing?.detail.scenario === 's2_soc' ||
      input.thread_key.startsWith('soc:');
    const incomingExplicitGen =
      typeof input.detail?.episode_gen === 'number' ? input.detail.episode_gen : undefined;
    const existingExplicitGen =
      existing && typeof existing.detail.episode_gen === 'number'
        ? existing.detail.episode_gen
        : undefined;
    const isNewEpisodeOrReopen =
      isSocThread &&
      Boolean(existing) &&
      (((existing!.state !== 'open' || existing!.detail.alert_recovered === true) &&
        (input.state ?? 'open') === 'open' &&
        !detail.alert_recovered) ||
        // R37 P0-6: Also detect legacy SOC cards (`existing.detail.episode_gen === undefined`) transitioning
        // into a numbered generation (`incomingExplicitGen !== undefined`) so Outage 2 gets a fresh Feishu card!
        (incomingExplicitGen !== undefined && existingExplicitGen !== incomingExplicitGen));

    const feishuMsgId =
      input.feishu_msg_id !== undefined
        ? input.feishu_msg_id
        : isNewEpisodeOrReopen
          ? null
          : (existing?.feishu_msg_id ?? null);

    // R35 P0-3: Within the same open unrecovered SOC episode, once promoted to `interrupt`, never downgrade back to `decide`/`digest`!
    const effectiveChannel: CardChannel =
      isSocThread &&
      existing &&
      existing.state === 'open' &&
      existing.channel === 'interrupt' &&
      !existing.detail.alert_recovered &&
      !detail.alert_recovered &&
      (input.state ?? 'open') === 'open' &&
      !isNewEpisodeOrReopen
        ? 'interrupt'
        : input.channel;

    const card: Card = {
      thread_key: input.thread_key,
      job_id: input.job_id !== undefined ? input.job_id : (existing?.job_id ?? null),
      type: input.type,
      channel: effectiveChannel,
      lines,
      buttons,
      links: input.links ?? existing?.links ?? {},
      codex_thread:
        input.codex_thread !== undefined
          ? input.codex_thread
          : isNewEpisodeOrReopen
            ? null
            : (existing?.codex_thread ?? null),
      payload_sha: payloadSha,
      state: input.state ?? 'open',
      feishu_msg_id: feishuMsgId,
      grant_offer: grantOffer,
      detail,
      updated_at: now,
    };

    let detachedPriorRemote: { mid: string; card: Card } | null = null;
    if (isNewEpisodeOrReopen) {
      const prevEpoch = this.getRemoteBindingEpoch(input.thread_key);
      const nextEpoch = prevEpoch + 1;
      if (existing) {
        this.supersededSnapshots.set(`${input.thread_key}:${prevEpoch}`, existing);
        if (existingExplicitGen !== undefined) {
          this.supersededSnapshots.set(`${input.thread_key}:gen:${existingExplicitGen}`, existing);
        }
        // R40 P1-17: If the superseded episode ALREADY had an attached `feishu_msg_id` (`m1`) and is being
        // detached (`feishuMsgId === null` or a different ID), enqueue a compensating collapsed patch on `m1`
        // immediately so `m1` NEVER stays open on Feishu when Generation 2 rolls over!
        if (existing.feishu_msg_id && existing.feishu_msg_id !== feishuMsgId) {
          const priorRecovered = existing.detail.alert_recovered === true;
          const compCard: Card = {
            ...existing,
            state: 'collapsed',
            buttons: [],
            detail: {
              ...existing.detail,
              alert_recovered: priorRecovered,
              collapse_reason: priorRecovered
                ? existing.detail.collapse_reason ?? '告警已自动恢复'
                : existing.state === 'collapsed' && existing.detail.collapse_reason
                  ? existing.detail.collapse_reason
                  : '已更新至新一轮告警卡片',
            },
          };
          detachedPriorRemote = { mid: existing.feishu_msg_id, card: compCard };
        }
      }
      this.remoteBindingEpoch.set(input.thread_key, nextEpoch);
      // R40 P1-15: Persist `remoteBindingEpoch` in SQLite so restarts never reset epoch `1 -> 0` or change UUIDs!
      this.db.setCursor(`feishu:binding_epoch:${input.thread_key}`, String(nextEpoch), now);
    }

    const saved = this.db.upsertCard(card, { resetRemoteBindings: isNewEpisodeOrReopen });
    return { saved, detachedPriorRemote };
  }

  private upsertInternal(input: CardUpsertInput): Card {
    const now = input.updated_at ?? this.now();
    const { saved, detachedPriorRemote } = this.db.transaction(() =>
      this.performUpsertInTx(input, now),
    );
    this.bus.emit({ type: 'card.upsert', card: saved });
    this.emitBadge();
    if (detachedPriorRemote && this.notifier) {
      this.enqueueCompensatingPatch(detachedPriorRemote.mid, detachedPriorRemote.card);
    }
    return saved;
  }

  /**
   * R3-04: Atomically verifies `verifyFingerprintOwner(fp, jobId, episodeGen)` AND upserts the card
   * inside ONE SQLite transaction so a stale worker can NEVER replace a newer episode's card after an `await`!
   */
  upsertIfFingerprintOwned(
    input: CardUpsertInput,
    ownership: { fp: string; jobId: string; episodeGen?: number },
  ): Card | null {
    const now = input.updated_at ?? this.now();
    const txRes = this.db.transaction(() => {
      if (ownership.episodeGen !== undefined) {
        if (!this.db.verifyFingerprintOwner(ownership.fp, ownership.jobId, ownership.episodeGen)) {
          return null;
        }
      } else {
        const existingFp = this.db.getFingerprint(ownership.fp);
        if (existingFp && !this.db.verifyFingerprintOwner(ownership.fp, ownership.jobId)) {
          return null;
        }
      }
      return this.performUpsertInTx(input, now);
    });

    if (!txRes) return null;
    const { saved, detachedPriorRemote } = txRes;
    this.bus.emit({ type: 'card.upsert', card: saved });
    this.emitBadge();
    if (detachedPriorRemote && this.notifier) {
      this.enqueueCompensatingPatch(detachedPriorRemote.mid, detachedPriorRemote.card);
    }
    if (saved.feishu_msg_id && this.notifier) {
      void this.scheduleFeishuPatch(saved.feishu_msg_id, saved.thread_key);
    }
    return saved;
  }

  /**
   * R4-03: Atomically verifies `verifyRecoveryCurrent(fp, { episodeGen, recoveredAt })` AND upserts the
   * recovery/downgrade card inside ONE SQLite transaction so a delayed recovery worker NEVER overwrites
   * a newer active alert episode!
   */
  upsertIfRecoveryCurrent(
    input: CardUpsertInput,
    recovery: { fp: string; episodeGen?: number; recoveredAt?: number },
  ): Card | null {
    const now = input.updated_at ?? this.now();
    const txRes = this.db.transaction(() => {
      if (!this.db.verifyRecoveryCurrent(recovery.fp, recovery)) {
        return null;
      }
      return this.performUpsertInTx(input, now);
    });

    if (!txRes) return null;
    const { saved, detachedPriorRemote } = txRes;
    this.bus.emit({ type: 'card.upsert', card: saved });
    this.emitBadge();
    if (detachedPriorRemote && this.notifier) {
      this.enqueueCompensatingPatch(detachedPriorRemote.mid, detachedPriorRemote.card);
    }
    if (saved.feishu_msg_id && this.notifier) {
      void this.scheduleFeishuPatch(saved.feishu_msg_id, saved.thread_key);
    }
    return saved;
  }

  /**
   * R3-13 & R4-24: Updates classification metadata (`would_interrupt`, `calibration_pending`) inside `detail`
   * WITHOUT altering `state`, `payload_sha`, `lines`, or `buttons` (never reopening an auto-executed or collapsed card!),
   * and when `cond` is supplied, conditions the update atomically on BOTH `job_id` AND `payload_sha` so an older S1
   * completion NEVER corrupts a newer card in the same chat!
   */
  patchDetailMetadata(
    threadKey: string,
    patch: Partial<Pick<CardDetail, 'would_interrupt' | 'calibration_pending'>>,
    cond?: { expectedJobId?: string; expectedPayloadSha?: string },
  ): Card | null {
    const now = this.now();
    const res = this.db.transaction(() => {
      const existing = this.db.getCard(threadKey);
      if (!existing) return { matched: false, card: null as Card | null };
      if (cond?.expectedJobId !== undefined && existing.job_id !== cond.expectedJobId) {
        return { matched: false, card: null as Card | null };
      }
      if (cond?.expectedPayloadSha !== undefined && existing.payload_sha !== cond.expectedPayloadSha) {
        return { matched: false, card: null as Card | null };
      }
      const merged: CardDetail = {
        ...existing.detail,
        ...(patch.would_interrupt !== undefined ? { would_interrupt: patch.would_interrupt } : {}),
        ...(patch.calibration_pending !== undefined
          ? { calibration_pending: patch.calibration_pending }
          : {}),
      };
      const updated = this.db.updateCardState(
        threadKey,
        existing.state,
        merged,
        now,
        undefined,
        existing.payload_sha,
        false,
      );
      return { matched: true, card: updated.updated ? updated.card : existing };
    });
    if (res.matched && res.card) {
      this.bus.emit({ type: 'card.upsert', card: res.card });
      return res.card;
    }
    return null;
  }

  upsertSync(input: CardUpsertInput): Card {
    const saved = this.upsertInternal(input);
    if (saved.feishu_msg_id && this.notifier) {
      void this.scheduleFeishuPatch(saved.feishu_msg_id, saved.thread_key);
    }
    return saved;
  }

  async upsert(input: CardUpsertInput): Promise<Card> {
    const saved = this.upsertInternal(input);
    if (saved.feishu_msg_id && this.notifier) {
      await this.scheduleFeishuPatch(saved.feishu_msg_id, saved.thread_key);
    }
    return saved;
  }

  get(threadKey: string): Card | null {
    return this.db.getCard(threadKey);
  }

  list(filter?: {
    channel?: CardChannel | CardChannel[];
    state?: CardState | CardState[];
    limit?: number;
  }): Card[] {
    return this.db.listCards(filter);
  }

  /**
   * R4-21: Attaches the newly sent Feishu `message_id` and immediately enqueues a canonical patch
   * if ANY rendered field of the persisted card (including `state`, `payload_sha`, `detail.open_url`,
   * `links`, `buttons`, `lines`, `grant_offer`) changed while the initial send was in flight!
   */
  attachFeishuMessage(
    threadKey: string,
    feishuMsgId: string,
    sentPayloadShaOrSig?: string,
    expectedEpisodeGen?: number,
    expectedBindingEpoch?: number,
  ): Card | null {
    const attachOutcome = this.db.transaction(() => {
      const current = this.db.getCard(threadKey);
      if (!current) {
        return { attached: false, superseded: false, card: null as Card | null };
      }
      // R36 P0-3 & R38 P1-10: Never let a late `sendInterruptCard` receipt from Outage 1 (`episode_gen = 1` / older epoch)
      // attach onto Outage 2 (`episode_gen = 2` / newer epoch), while marking `superseded: true` so Outage 1's
      // remote message receives a compensating collapsed/recovered patch!
      if (
        expectedBindingEpoch !== undefined &&
        this.getRemoteBindingEpoch(threadKey) !== expectedBindingEpoch
      ) {
        return { attached: false, superseded: true, card: current };
      }
      if (expectedEpisodeGen !== undefined || typeof current.detail.episode_gen === 'number') {
        const curGen = typeof current.detail.episode_gen === 'number' ? current.detail.episode_gen : null;
        if ((expectedEpisodeGen ?? null) !== curGen) {
          return { attached: false, superseded: true, card: current };
        }
      }
      if (current.feishu_msg_id && current.feishu_msg_id !== feishuMsgId) {
        return { attached: false, superseded: false, card: current };
      }
      this.db.setCardFeishuMsgId(threadKey, feishuMsgId);
      const attachedCard = this.db.getCard(threadKey);
      if (attachedCard && this.notifier) {
        const currentRenderSig = computeFeishuRenderSignature(attachedCard);
        const needsDurablePatch =
          !sentPayloadShaOrSig ||
          (sentPayloadShaOrSig.startsWith('sig:')
            ? currentRenderSig !== sentPayloadShaOrSig
            : attachedCard.state !== 'open' || attachedCard.payload_sha !== sentPayloadShaOrSig);
        if (needsDurablePatch) {
          const latest = this.readPendingCompensatingPatches();
          latest[feishuMsgId] = attachedCard;
          this.writePendingCompensatingPatches(latest);
        }
      }
      return { attached: true, superseded: false, card: attachedCard };
    });
    if (!attachOutcome.attached) {
      if (attachOutcome.superseded && this.notifier) {
        const priorSnap =
          (expectedBindingEpoch !== undefined
            ? this.supersededSnapshots.get(`${threadKey}:${expectedBindingEpoch}`)
            : undefined) ??
          (expectedEpisodeGen !== undefined
            ? this.supersededSnapshots.get(`${threadKey}:gen:${expectedEpisodeGen}`)
            : undefined);
        const curCard = attachOutcome.card;
        // R39 P0-11: ONLY render `alert_recovered: true` (`告警已自动恢复`) when the superseded generation
        // ACTUALLY recovered (`priorSnap?.detail.alert_recovered === true`). When Generation 2 superseded
        // Generation 1 without an intervening recovery, collapse with `alert_recovered: false`!
        const priorWasRecovered = priorSnap?.detail.alert_recovered === true;
        const compensatingCard: Card | null = priorSnap
          ? priorWasRecovered
            ? priorSnap.state !== 'open'
              ? priorSnap
              : {
                  ...priorSnap,
                  state: 'collapsed',
                  buttons: [],
                  detail: {
                    ...priorSnap.detail,
                    alert_recovered: true,
                    collapse_reason: priorSnap.detail.collapse_reason ?? '告警已自动恢复',
                  },
                }
            : {
                ...priorSnap,
                state: 'collapsed',
                buttons: [],
                detail: {
                  ...priorSnap.detail,
                  alert_recovered: false,
                  collapse_reason:
                    priorSnap.state === 'collapsed' && priorSnap.detail.collapse_reason
                      ? priorSnap.detail.collapse_reason
                      : '已更新至新一轮告警卡片',
                },
              }
          : curCard
            ? {
                ...curCard,
                type: 'report',
                channel: 'digest',
                lines: [curCard.lines[0] ?? threadKey],
                buttons: [],
                state: 'collapsed',
                feishu_msg_id: feishuMsgId,
                detail: {
                  scenario: curCard.detail.scenario,
                  episode_gen: expectedEpisodeGen,
                  alert_recovered: false,
                  collapse_reason: '已更新至新一轮告警卡片',
                },
              }
            : null;
        if (compensatingCard) {
          this.enqueueCompensatingPatch(feishuMsgId, compensatingCard);
        }
      }
      return attachOutcome.card;
    }
    const updated = attachOutcome.card;
    if (updated) {
      this.bus.emit({ type: 'card.upsert', card: updated });
      const currentRenderSig = computeFeishuRenderSignature(updated);
      const needsPatch =
        !sentPayloadShaOrSig ||
        (sentPayloadShaOrSig.startsWith('sig:')
          ? currentRenderSig !== sentPayloadShaOrSig
          : updated.state !== 'open' || updated.payload_sha !== sentPayloadShaOrSig);
      if (this.notifier && needsPatch) {
        void this.scheduleFeishuPatch(feishuMsgId, threadKey);
      }
    }
    return updated;
  }

  clearGrantOffer(threadKey: string): Card | null {
    const existing = this.db.getCard(threadKey);
    if (!existing) return null;
    const saved = this.db.upsertCard({
      ...existing,
      grant_offer: false,
      updated_at: this.now(),
    });
    this.bus.emit({ type: 'card.upsert', card: saved });
    return saved;
  }

  /**
   * P0-01 & R3-07: Atomically cancels any `pending` pre-execution claims for `threadKey` AND transitions
   * the card to `collapsed` with SQL predicate on expected revision and open state!
   */
  async collapse(
    threadKey: string,
    reason: string,
    opts?: {
      countAsAutoCollapse?: boolean;
      outcome?: LedgerOutcome;
      ledgerId?: string;
      expectedPayloadSha?: string;
      requireOpen?: boolean;
    },
  ): Promise<Card | null> {
    const now = this.now();
    const requireOpen = opts?.requireOpen ?? false;
    const res = this.db.transaction(() => {
      const existing = this.db.getCard(threadKey);
      if (!existing) return { updated: false, card: null as Card | null };
      if (opts?.expectedPayloadSha && existing.payload_sha !== opts.expectedPayloadSha) {
        return { updated: false, card: existing };
      }
      if (requireOpen && existing.state !== 'open') {
        return { updated: false, card: existing };
      }

      // Cancel any pending pre-execution claims BEFORE/WITH collapse so paused freshness probes abort!
      this.db.cancelPendingDecisions(threadKey, reason, opts?.expectedPayloadSha);

      return this.db.updateCardState(
        threadKey,
        'collapsed',
        {
          collapse_reason: reason,
          ...(opts?.outcome ? { last_outcome: opts.outcome } : {}),
          ...(opts?.ledgerId ? { last_ledger_id: opts.ledgerId } : {}),
        },
        now,
        undefined,
        opts?.expectedPayloadSha,
        requireOpen,
      );
    });

    if (!res.card || !res.updated) return res.card;
    const updated = res.card;

    if (opts?.countAsAutoCollapse !== false) {
      this.db.incrementAttention('auto_collapsed', 1);
    }

    this.bus.emit({
      type: 'card.state',
      thread_key: threadKey,
      state: 'collapsed',
      reason,
      outcome: opts?.outcome,
    });
    this.bus.emit({ type: 'card.upsert', card: updated });
    this.emitBadge();

    if (updated.feishu_msg_id && this.notifier) {
      await this.scheduleFeishuPatch(updated.feishu_msg_id, updated.thread_key);
    }

    return updated;
  }

  /**
   * P0-01 & R3-32: Applies terminal state transitions with SQL predicate
   * `WHERE thread_key = ? AND payload_sha = ? AND state = 'open'` for execution completions
   * (`ok` / `unknown` / `failed`), while allowing post-completion `undone` / `partial_undone`
   * and patching Feishu strictly via the serialized canonical patch queue!
   */
  async markDone(
    threadKey: string,
    opts: {
      outcome: LedgerOutcome;
      ledgerId: string;
      summaryLine?: string;
      expectedPayloadSha?: string;
      requireOpen?: boolean;
    },
  ): Promise<Card | null> {
    const existing = this.db.getCard(threadKey);
    if (!existing) return null;
    if (opts.expectedPayloadSha && existing.payload_sha !== opts.expectedPayloadSha) {
      return existing;
    }
    const now = this.now();

    let nextState: CardState = 'done';
    let collapseReason = existing.detail.collapse_reason;
    let nextLines = existing.lines;

    if (opts.outcome === 'unknown') {
      nextState = 'open';
      const warning = opts.summaryLine ?? '⚠️ 结果不确定，请核对（未自动重试）';
      const withoutPrevWarn = existing.lines.filter((l) => !l.startsWith('⚠️'));
      nextLines = normalizeCardLines([
        withoutPrevWarn[0] ?? threadKey,
        warning,
        ...withoutPrevWarn.slice(1),
      ]);
    } else if (opts.outcome === 'undone') {
      nextState = 'collapsed';
      collapseReason = opts.summaryLine ?? '已撤销';
    } else if (opts.outcome === 'partial_undone') {
      nextState = 'done';
      collapseReason = opts.summaryLine ?? '部分撤销，请重试剩余项';
    } else if (opts.outcome === 'failed') {
      nextState = 'open';
    }

    const requireOpen =
      opts.requireOpen ?? (opts.outcome !== 'undone' && opts.outcome !== 'partial_undone');

    const res = this.db.updateCardState(
      threadKey,
      nextState,
      {
        last_outcome: opts.outcome,
        last_ledger_id: opts.ledgerId,
        ...(collapseReason ? { collapse_reason: collapseReason } : {}),
      },
      now,
      nextLines,
      opts.expectedPayloadSha,
      requireOpen,
    );
    if (!res.card || !res.updated) return res.card;
    const updated = res.card;

    this.bus.emit({
      type: 'card.state',
      thread_key: threadKey,
      state: nextState,
      reason: collapseReason,
      outcome: opts.outcome,
    });
    this.bus.emit({ type: 'card.upsert', card: updated });
    this.emitBadge();

    if (updated.feishu_msg_id && this.notifier) {
      await this.scheduleFeishuPatch(updated.feishu_msg_id, updated.thread_key);
    }

    return updated;
  }

  private readPendingCompensatingPatches(): Record<string, Card> {
    try {
      const raw = this.db.getCursor('feishu:pending_comp_patches');
      if (!raw) return {};
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, Card>;
      }
    } catch {
      // ignore malformed cursor or closed DB during teardown
    }
    return {};
  }

  private writePendingCompensatingPatches(map: Record<string, Card>): void {
    try {
      const keys = Object.keys(map);
      this.db.setCursor(
        'feishu:pending_comp_patches',
        keys.length > 0 ? JSON.stringify(map) : '',
        this.now(),
      );
    } catch {
      // ignore closed DB during teardown
    }
  }

  enqueueCompensatingPatch(feishuMsgId: string, card: Card): void {
    const current = this.readPendingCompensatingPatches();
    current[feishuMsgId] = card;
    this.writePendingCompensatingPatches(current);
    void this.retryPendingCompensatingPatches().catch(() => {});
  }

  buildSupersededCompensatingCard(
    threadKey: string,
    feishuMsgId: string,
    expectedBindingEpoch?: number,
    expectedEpisodeGen?: number,
  ): Card | null {
    const priorSnap =
      (expectedBindingEpoch !== undefined
        ? this.supersededSnapshots.get(`${threadKey}:${expectedBindingEpoch}`)
        : undefined) ??
      (expectedEpisodeGen !== undefined
        ? this.supersededSnapshots.get(`${threadKey}:gen:${expectedEpisodeGen}`)
        : undefined);
    const curCard = this.db.getCard(threadKey);
    const snap =
      priorSnap ??
      (curCard &&
      (expectedEpisodeGen === undefined ||
        (curCard.detail.episode_gen ?? null) === expectedEpisodeGen)
        ? curCard
        : undefined);
    if (snap) {
      const priorWasRecovered = snap.detail.alert_recovered === true;
      const built: Card = priorWasRecovered
        ? snap.state !== 'open'
          ? { ...snap, feishu_msg_id: feishuMsgId || snap.feishu_msg_id }
          : {
              ...snap,
              state: 'collapsed',
              buttons: [],
              feishu_msg_id: feishuMsgId || snap.feishu_msg_id,
              detail: {
                ...snap.detail,
                alert_recovered: true,
                collapse_reason: snap.detail.collapse_reason ?? '告警已自动恢复',
              },
            }
        : {
            ...snap,
            state: 'collapsed',
            buttons: [],
            feishu_msg_id: feishuMsgId || snap.feishu_msg_id,
            detail: {
              ...snap.detail,
              alert_recovered: false,
              collapse_reason:
                snap.state === 'collapsed' && snap.detail.collapse_reason
                  ? snap.detail.collapse_reason
                  : '已更新至新一轮告警卡片',
            },
          };
      return {
        ...built,
        payload_sha: computeFeishuRenderSignature(built),
      };
    }
    if (!curCard) return null;
    const fallbackBuilt: Card = {
      ...curCard,
      type: 'report',
      channel: 'digest',
      lines: [curCard.lines[0] ?? threadKey],
      buttons: [],
      state: 'collapsed',
      feishu_msg_id: feishuMsgId,
      detail: {
        scenario: curCard.detail.scenario,
        episode_gen: expectedEpisodeGen,
        alert_recovered: false,
        collapse_reason: '已更新至新一轮告警卡片',
      },
    };
    return {
      ...fallbackBuilt,
      payload_sha: computeFeishuRenderSignature(fallbackBuilt),
    };
  }

  async retryPendingCompensatingPatches(): Promise<number> {
    if (!this.notifier) return 0;
    const pending = this.readPendingCompensatingPatches();
    const entries = Object.entries(pending);
    if (entries.length === 0) return 0;
    let succeeded = 0;
    for (const [mid, fallbackCard] of entries) {
      await this.enqueueSerializedPatchOp(mid, async () => {
        if (!this.notifier) return;
        const currentPending = this.readPendingCompensatingPatches();
        const card = currentPending[mid] ?? fallbackCard;
        if (!currentPending[mid]) {
          // Already satisfied & cleared by an earlier op in the serialized queue!
          return;
        }
        try {
          const ok = await this.notifier.patchCard(mid, card);
          if (ok) {
            const latest = this.readPendingCompensatingPatches();
            delete latest[mid];
            this.writePendingCompensatingPatches(latest);
            succeeded++;
          }
        } catch {
          // Leave persisted in `feishu:pending_comp_patches` for next tick/flush retry!
        }
      });
    }
    return succeeded;
  }

  setEarAlert(alert: boolean): void {
    this.earAlert = alert;
    this.emitBadge();
  }

  getBadgeCounts(): {
    needs_you: number;
    fyi: number;
    interrupt: number;
    ear_alert: boolean;
  } {
    return this.db.getBadgeCounts(this.earAlert);
  }

  emitBadge(): void {
    this.bus.emit({ type: 'badge', counts: this.getBadgeCounts() });
  }
}
