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
  onError?: (err: unknown) => void;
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
    payload_sha: typeof obj.payload_sha === 'string' ? obj.payload_sha : undefined,
  };
}

function extractMeetingId(payload: Record<string, unknown>): string {
  const event = (payload.event as Record<string, unknown> | undefined) ?? payload;
  const meeting = (event.meeting as Record<string, unknown> | undefined) ?? {};
  const candidates: unknown[] = [
    event.meeting_id,
    meeting.id,
    meeting.meeting_id,
    event.minute_token,
    event.object_id,
    event.topic,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return `meeting_${Date.now()}`;
}

function extractMinutesToken(payload: Record<string, unknown>): string {
  const event = (payload.event as Record<string, unknown> | undefined) ?? payload;
  const candidates: unknown[] = [
    event.minute_token,
    event.minutes_token,
    (event.minute as Record<string, unknown> | undefined)?.token,
    event.token,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return '';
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
  private readonly onError: (err: unknown) => void;

  private wsClient: lark.WSClient | null = null;
  private readonly pending = new Set<Promise<void>>();

  constructor(opts: LarkWsSensorOptions) {
    this.appId = opts.appId ?? process.env.FEISHU_APP_ID;
    this.appSecret = opts.appSecret ?? process.env.FEISHU_APP_SECRET;
    this.executor = opts.executor;
    this.notifier = opts.notifier;
    this.cards = opts.cards;
    this.onMeetingEnded = opts.onMeetingEnded;
    this.onMinutesGenerated = opts.onMinutesGenerated;
    this.onError = opts.onError ?? (() => {});
  }

  /**
   * Starts the single long-connection WSClient registering:
   * - `card.action.trigger`
   * - `vc.meeting.participant_meeting_ended_v1`
   * - `minutes.minute.generated_v1`
   */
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
   * Handles Feishu `card.action.trigger` callback:
   * IMMEDIATELY returns toast `<3s` SLA, dispatches `execute()` asynchronously,
   * and patches the Feishu card with the resulting state.
   */
  handleCardAction(event: CardActionCallbackPayload): CardActionToastResponse {
    const parsed = parseActionValue(event.action);
    if (!parsed) {
      return {
        toast: { type: 'warning', content: '无效的卡片操作参数' },
      };
    }

    const messageId = event.open_message_id ?? event.context?.open_message_id ?? null;

    const task = (async () => {
      try {
        const res = await this.executor.execute({
          thread_key: parsed.thread_key,
          choice: parsed.choice,
          via: 'feishu',
        });
        const updatedCard = res.card ?? this.cards?.get(parsed.thread_key) ?? null;
        const targetMsgId = messageId ?? updatedCard?.feishu_msg_id ?? null;
        if (updatedCard && targetMsgId) {
          await this.notifier.patchCard(targetMsgId, updatedCard);
        }
      } catch (err) {
        this.onError(err);
      }
    })();

    this.pending.add(task);
    void task.finally(() => {
      this.pending.delete(task);
    });

    return {
      toast: { type: 'info', content: '执行中…' },
    };
  }

  /**
   * Handles Feishu meeting & minutes user events directly (also used in unit tests).
   */
  async handleMeetingEvent(
    type: 'vc.meeting.participant_meeting_ended_v1' | 'minutes.minute.generated_v1',
    payload: Record<string, unknown>,
  ): Promise<void> {
    const meetingId = extractMeetingId(payload);
    if (type === 'vc.meeting.participant_meeting_ended_v1') {
      await this.onMeetingEnded?.(meetingId, payload);
      return;
    }
    const minutesToken = extractMinutesToken(payload);
    await this.onMinutesGenerated?.(meetingId, minutesToken, payload);
  }

  /**
   * Awaits all in-flight async card-action dispatches (helpful in tests and graceful shutdown).
   */
  async flushPending(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }
}
