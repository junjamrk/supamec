import * as lark from '@larksuiteoapi/node-sdk';
import type { Card, ExecuteRequest, ExecuteResponse, NotifierPort } from '../types.js';

export interface CardActionCallbackPayload {
  open_message_id?: string;
  open_chat_id?: string;
  operator?: {
    open_id?: string;
    user_id?: string;
  };
  action?: {
    tag?: string;
    value?:
      | string
      | {
          thread_key?: string;
          choice?: string;
          payload_sha?: string;
          [key: string]: unknown;
        };
  };
  context?: {
    open_message_id?: string;
    open_chat_id?: string;
  };
}

export interface CardActionToastResponse {
  toast: {
    type: 'info' | 'success' | 'warning' | 'error';
    content: string;
  };
}

export interface LarkWsExecutorPort {
  execute(req: ExecuteRequest): Promise<ExecuteResponse>;
}

export interface LarkWsCardLookupPort {
  get(threadKey: string): Card | null;
}

export interface LarkWsSensorOptions {
  appId?: string;
  appSecret?: string;
  executor: LarkWsExecutorPort;
  notifier: NotifierPort;
  cards?: LarkWsCardLookupPort;
  onMeetingEnded?: (meetingId: string, payload: Record<string, unknown>) => Promise<void> | void;
  onMinutesGenerated?: (
    meetingId: string,
    minutesToken: string,
    payload: Record<string, unknown>,
  ) => Promise<void> | void;
  onStaleAction?: (threadKey: string, res: ExecuteResponse) => void;
  onError?: (err: unknown) => void;
}

export interface NormalizedMeetingEventIds {
  meetingId: string;
  vcMeetingId?: string;
  calEventId?: string;
  minuteToken?: string;
  chatId?: string;
}

function parseActionValue(
  raw: CardActionCallbackPayload['action'],
): { thread_key: string; choice: string; payload_sha?: string } | null {
  const val = raw?.value;
  let obj: Record<string, unknown> | null = null;
  if (typeof val === 'string') {
    try {
      const parsed: unknown = JSON.parse(val);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  } else if (val && typeof val === 'object') {
    obj = val as Record<string, unknown>;
  }
  if (!obj) return null;

  const thread_key = typeof obj.thread_key === 'string' ? obj.thread_key.trim() : '';
  const choice = typeof obj.choice === 'string' ? obj.choice.trim() : '';
  if (!thread_key || !choice) return null;

  return {
    thread_key,
    choice,
    payload_sha:
      typeof obj.payload_sha === 'string' && obj.payload_sha.trim()
        ? obj.payload_sha.trim()
        : undefined,
  };
}

function firstNonEmptyString(values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

/**
 * P1-13: Reads Feishu SDK meeting & minutes event envelopes cleanly:
 * - Consumes `minute_source.source_entity_id` (and `minute.minute_source.source_entity_id`) as VC meeting ID
 * - Reads explicit calendar IDs (`calendar_event_id` / `cal_event_id`) — NEVER treats the notification's
 *   delivery `event_id` as a calendar ID!
 */
export function extractMeetingEventIds(payload: Record<string, unknown>): NormalizedMeetingEventIds {
  const event = (payload.event as Record<string, unknown> | undefined) ?? payload;
  const meeting = (event.meeting as Record<string, unknown> | undefined) ?? {};
  const minute = (event.minute as Record<string, unknown> | undefined) ?? {};
  const minuteSource =
    (event.minute_source as Record<string, unknown> | undefined) ??
    (minute.minute_source as Record<string, unknown> | undefined) ??
    {};

  const sourceEntityId = firstNonEmptyString([
    minuteSource.source_entity_id,
    event.source_entity_id,
  ]);
  const sourceType = String(minuteSource.source_type ?? '').toLowerCase();

  const vcMeetingId = firstNonEmptyString([
    event.vc_meeting_id,
    event.meeting_id,
    meeting.id,
    meeting.meeting_id,
    minute.meeting_id,
    sourceType !== 'calendar' ? sourceEntityId : undefined,
  ]);
  const calEventId = firstNonEmptyString([
    event.cal_event_id,
    event.calendar_event_id,
    meeting.calendar_event_id,
    sourceType === 'calendar' ? sourceEntityId : undefined,
  ]);
  const minuteToken = firstNonEmptyString([
    event.minute_token,
    event.minutes_token,
    minute.token,
    event.token,
  ]);
  const rawChatId = firstNonEmptyString([
    event.chat_id,
    event.open_chat_id,
    meeting.chat_id,
    meeting.group_id,
  ]);
  const chatId = rawChatId && /^oc_/.test(rawChatId) ? rawChatId : undefined;

  const meetingId =
    vcMeetingId ??
    calEventId ??
    minuteToken ??
    firstNonEmptyString([event.object_id, event.topic]) ??
    `meeting_${Date.now()}`;

  return {
    meetingId,
    vcMeetingId,
    calEventId,
    minuteToken,
    chatId,
  };
}

/**
 * Single `@larksuiteoapi/node-sdk` WSClient consumer for AIU-SPY.
 * NEVER spawns `lark-cli event` (prevents Feishu random multi-connection event splits).
 */
export class LarkWsSensor {
  private readonly appId?: string;
  private readonly appSecret?: string;
  private readonly executor: LarkWsExecutorPort;
  private readonly notifier: NotifierPort;
  private readonly cards?: LarkWsCardLookupPort;
  private readonly onMeetingEnded?: LarkWsSensorOptions['onMeetingEnded'];
  private readonly onMinutesGenerated?: LarkWsSensorOptions['onMinutesGenerated'];
  private readonly onStaleAction?: LarkWsSensorOptions['onStaleAction'];
  private readonly onError: (err: unknown) => void;

  private wsClient: lark.WSClient | null = null;
  private readonly pending = new Set<Promise<void>>();
  private readonly patchQueues = new Map<string, Promise<void>>();

  constructor(opts: LarkWsSensorOptions) {
    this.appId = opts.appId ?? process.env.FEISHU_APP_ID;
    this.appSecret = opts.appSecret ?? process.env.FEISHU_APP_SECRET;
    this.executor = opts.executor;
    this.notifier = opts.notifier;
    this.cards = opts.cards;
    this.onMeetingEnded = opts.onMeetingEnded;
    this.onMinutesGenerated = opts.onMinutesGenerated;
    this.onStaleAction = opts.onStaleAction;
    this.onError = opts.onError ?? (() => {});
  }

  async start(): Promise<boolean> {
    if (!this.appId || !this.appSecret) {
      return false;
    }
    if (this.wsClient) {
      return true;
    }

    const eventDispatcher = new lark.EventDispatcher({}).register({
      'card.action.trigger': async (data: unknown) => {
        return this.handleCardAction((data ?? {}) as CardActionCallbackPayload);
      },
      'vc.meeting.participant_meeting_ended_v1': async (data: unknown) => {
        await this.handleMeetingEvent(
          'vc.meeting.participant_meeting_ended_v1',
          (data ?? {}) as Record<string, unknown>,
        );
      },
      'minutes.minute.generated_v1': async (data: unknown) => {
        await this.handleMeetingEvent(
          'minutes.minute.generated_v1',
          (data ?? {}) as Record<string, unknown>,
        );
      },
    });

    this.wsClient = new lark.WSClient({
      appId: this.appId,
      appSecret: this.appSecret,
      loggerLevel: lark.LoggerLevel.warn,
    });

    await this.wsClient.start({ eventDispatcher });
    return true;
  }

  stop(): void {
    if (this.wsClient) {
      this.wsClient.close({ force: true });
      this.wsClient = null;
    }
  }

  /**
   * R3-32: Serializes Feishu card patches per `messageId` and ALWAYS re-reads the latest canonical
   * persisted card immediately before sending each queued patch (NEVER overlaying ephemeral click outcomes!).
   */
  private enqueueCanonicalPatch(
    threadKey: string,
    targetMsgId: string,
    fallbackCard?: Card,
  ): Promise<void> {
    const prev = this.patchQueues.get(targetMsgId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        const canonicalCard = this.cards ? this.cards.get(threadKey) : (fallbackCard ?? null);
        if (!canonicalCard) return;
        await this.notifier.patchCard(targetMsgId, canonicalCard);
      });
    const tracked = next.finally(() => {
      if (this.patchQueues.get(targetMsgId) === tracked) {
        this.patchQueues.delete(targetMsgId);
      }
    });
    this.patchQueues.set(targetMsgId, tracked);
    return tracked;
  }

  /**
   * Handles Feishu `card.action.trigger` callback:
   * - IMMEDIATELY returns toast `<3s` SLA (reporting stale notice immediately when canonical card is already superseded/closed for a different revision).
   * - P0-01: Forwards the displayed `payload_sha` into `execute()`.
   * - P1-20 / R3-32: NEVER overlays an ephemeral click outcome onto a card snapshot — ALWAYS re-reads
   *   the latest canonical persisted card from `cards.get(threadKey)` inside a per-message serialized patch queue!
   */
  handleCardAction(event: CardActionCallbackPayload): CardActionToastResponse {
    const parsed = parseActionValue(event.action);
    if (!parsed) {
      return {
        toast: { type: 'warning', content: '无效的卡片操作参数' },
      };
    }

    const messageId = event.open_message_id ?? event.context?.open_message_id ?? null;

    // Fast-path toast hint if canonical card is already superseded to a different revision
    const existingCanonical = this.cards?.get(parsed.thread_key) ?? null;
    const looksStaleRevision =
      Boolean(existingCanonical) &&
      Boolean(parsed.payload_sha) &&
      existingCanonical!.payload_sha !== parsed.payload_sha;

    const task = (async () => {
      try {
        const res = await this.executor.execute({
          thread_key: parsed.thread_key,
          choice: parsed.choice,
          payload_sha: parsed.payload_sha,
          via: 'feishu',
        });

        const isSupersededOrStale =
          Boolean(res.superseded) ||
          res.error === 'stale_or_closed_card' ||
          res.error === 'revision_already_claimed' ||
          res.error === 'card_not_open' ||
          res.error === 'payload_sha_mismatch';

        if (isSupersededOrStale) {
          this.onStaleAction?.(parsed.thread_key, res);
        }

        const latestCard = this.cards?.get(parsed.thread_key) ?? res.card ?? null;
        const targetMsgId = messageId ?? latestCard?.feishu_msg_id ?? null;
        if (!targetMsgId) return;

        // R3-32: Patch strictly from canonical persisted state through the serialized per-message queue!
        await this.enqueueCanonicalPatch(
          parsed.thread_key,
          targetMsgId,
          this.cards ? undefined : res.card,
        );
      } catch (err) {
        this.onError(err);
      }
    })();

    this.pending.add(task);
    void task.finally(() => {
      this.pending.delete(task);
    });

    if (looksStaleRevision) {
      return {
        toast: { type: 'warning', content: '卡片已更新或已处理，正在同步最新状态…' },
      };
    }

    return {
      toast: { type: 'info', content: '执行中…' },
    };
  }

  /**
   * R3-27: Registers ALL `vc.meeting.participant_meeting_ended_v1` and `minutes.minute.generated_v1`
   * callback promises in `this.pending` BEFORE dispatch so `flushPending()` / shutdown ALWAYS awaits them!
   */
  handleMeetingEvent(
    type: 'vc.meeting.participant_meeting_ended_v1' | 'minutes.minute.generated_v1',
    payload: Record<string, unknown>,
  ): Promise<void> {
    const ids = extractMeetingEventIds(payload);
    const enrichedPayload: Record<string, unknown> = {
      ...payload,
      _normalized: ids,
    };
    const task = (async () => {
      try {
        if (type === 'vc.meeting.participant_meeting_ended_v1') {
          await this.onMeetingEnded?.(ids.meetingId, enrichedPayload);
          return;
        }
        await this.onMinutesGenerated?.(ids.meetingId, ids.minuteToken ?? '', enrichedPayload);
      } catch (err) {
        this.onError(err);
      }
    })();

    this.pending.add(task);
    void task.finally(() => {
      this.pending.delete(task);
    });
    return task;
  }

  async flushPending(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }
}
