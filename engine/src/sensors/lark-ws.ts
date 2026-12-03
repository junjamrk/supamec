import * as lark from '@larksuiteoapi/node-sdk';
import type { Card, ExecuteRequest, ExecuteResponse, Matter, NotifierPort } from '../types.js';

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

export interface LarkWsInboundMessage {
  messageId: string;
  chatId: string;
  chatType: 'p2p' | 'group' | string;
  senderOpenId: string;
  senderType: string;
  messageType: string;
  text: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  rawPayload: Record<string, unknown>;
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
  onDirectMessage?: (msg: LarkWsInboundMessage) => Promise<void> | void;
  onMatterAction?: (
    matterId: string,
    action: string,
    payload: { payload_sha?: string; messageId?: string | null },
  ) => Promise<{ ok: boolean; matter?: Matter | null; error?: string }>;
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

type ParsedCardAction =
  | { kind: 'card'; thread_key: string; choice: string; payload_sha?: string }
  | { kind: 'matter'; matter_id: string; action: string; payload_sha?: string };

function parseActionValue(
  raw: CardActionCallbackPayload['action'],
): ParsedCardAction | null {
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

  const payload_sha =
    typeof obj.payload_sha === 'string' && obj.payload_sha.trim()
      ? obj.payload_sha.trim()
      : undefined;

  const matter_id = typeof obj.matter_id === 'string' ? obj.matter_id.trim() : '';
  const action = typeof obj.action === 'string' ? obj.action.trim() : '';
  if (matter_id && action) {
    return { kind: 'matter', matter_id, action, payload_sha };
  }

  const thread_key = typeof obj.thread_key === 'string' ? obj.thread_key.trim() : '';
  const choice = typeof obj.choice === 'string' ? obj.choice.trim() : '';
  if (!thread_key || !choice) return null;

  return {
    kind: 'card',
    thread_key,
    choice,
    payload_sha,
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

function extractInteractiveCardPreview(parsed: Record<string, unknown>): string {
  const header = (parsed.header as Record<string, unknown> | undefined) ?? {};
  const headerTitle = header.title as Record<string, unknown> | string | undefined;
  const title =
    (typeof parsed.title === 'string' && parsed.title.trim()) ||
    (typeof headerTitle === 'string' && headerTitle.trim()) ||
    (headerTitle && typeof headerTitle === 'object' && typeof headerTitle.content === 'string'
      ? headerTitle.content.trim()
      : '') ||
    '';

  const snippets: string[] = [];
  const collectText = (node: unknown, depth = 0): void => {
    if (depth > 6 || snippets.length >= 6 || !node) return;
    if (Array.isArray(node)) {
      for (const item of node) collectText(item, depth + 1);
      return;
    }
    if (typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      if (typeof rec.text === 'string' && rec.text.trim()) {
        snippets.push(rec.text.trim());
      } else if (typeof rec.content === 'string' && rec.content.trim() && rec.tag !== 'plain_text') {
        snippets.push(rec.content.trim());
      }
      if (Array.isArray(rec.elements)) collectText(rec.elements, depth + 1);
      if (rec.body && typeof rec.body === 'object') collectText(rec.body, depth + 1);
      if (Array.isArray(rec.columns)) collectText(rec.columns, depth + 1);
    }
  };
  collectText(parsed.body ?? parsed.elements);

  const label = title ? `[卡片:${title}]` : '[卡片消息]';
  const bodyPreview = snippets
    .filter((s) => s !== title)
    .slice(0, 3)
    .join(' | ')
    .slice(0, 200);
  return bodyPreview ? `${label} ${bodyPreview}` : label;
}

/**
 * Formats any Feishu IM message content (text, post, interactive card, image, file,
 * share_chat, share_user, merge_forward, audio, media, sticker, etc.) into a human-readable
 * representation so forwarded/rich messages are NEVER silently dropped.
 */
export function formatFeishuContentPreview(messageType: string, rawContent: string): string {
  const msgType = (messageType || 'text').trim().toLowerCase();
  if (msgType === 'merge_forward') {
    return '[合并转发消息]';
  }

  let parsed: Record<string, unknown> | null = null;
  if (rawContent) {
    try {
      const candidate: unknown = JSON.parse(rawContent);
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      // keep rawContent fallback
    }
  }

  if (parsed) {
    if (msgType === 'text' || typeof parsed.text === 'string') {
      const txt = typeof parsed.text === 'string' ? parsed.text.trim() : '';
      if (txt) return txt;
    }

    if (msgType === 'post' || Array.isArray(parsed.content)) {
      const postRoot =
        Array.isArray(parsed.content)
          ? parsed
          : ((parsed.zh_cn ?? parsed.en_us ?? Object.values(parsed)[0]) as
              | Record<string, unknown>
              | undefined) ?? parsed;
      const lines: string[] = [];
      if (typeof postRoot.title === 'string' && postRoot.title.trim()) {
        lines.push(postRoot.title.trim());
      }
      if (Array.isArray(postRoot.content)) {
        for (const para of postRoot.content) {
          if (!Array.isArray(para)) continue;
          const row = para
            .map((el) => {
              if (!el || typeof el !== 'object') return '';
              const r = el as Record<string, unknown>;
              const tag = typeof r.tag === 'string' ? r.tag : '';
              if (tag === 'img') return '[图片]';
              if (tag === 'media') return '[视频]';
              if (tag === 'at') return `@${String(r.user_name ?? r.user_id ?? '某人')}`;
              if (tag === 'a') {
                const t = typeof r.text === 'string' ? r.text : '';
                const h = typeof r.href === 'string' ? r.href : '';
                return t && h ? `${t} (${h})` : t || h;
              }
              if (typeof r.text === 'string') return r.text;
              if (typeof r.href === 'string') return r.href;
              return '';
            })
            .join('');
          if (row.trim()) lines.push(row.trim());
        }
      }
      const joined = lines.join('\n').trim();
      if (joined) return joined;
    }

    if (msgType === 'interactive') {
      return extractInteractiveCardPreview(parsed);
    }

    if (msgType === 'image') {
      const key = typeof parsed.image_key === 'string' ? parsed.image_key.trim() : '';
      return key ? `[图片:${key}]` : '[图片]';
    }

    if (msgType === 'file') {
      const name =
        (typeof parsed.file_name === 'string' && parsed.file_name.trim()) ||
        (typeof parsed.file_key === 'string' && parsed.file_key.trim()) ||
        '未命名';
      return `[文件:${name}]`;
    }

    if (msgType === 'audio') {
      return '[语音消息]';
    }

    if (msgType === 'media' || msgType === 'video') {
      const name = typeof parsed.file_name === 'string' ? parsed.file_name.trim() : '';
      return name ? `[视频:${name}]` : '[视频]';
    }

    if (msgType === 'sticker') {
      return '[表情包]';
    }

    if (msgType === 'share_chat') {
      const chatLabel =
        (typeof parsed.chat_name === 'string' && parsed.chat_name.trim()) ||
        (typeof parsed.name === 'string' && parsed.name.trim()) ||
        (typeof parsed.chat_id === 'string' && parsed.chat_id.trim()) ||
        '';
      return chatLabel ? `[分享群:${chatLabel}]` : '[分享群]';
    }

    if (msgType === 'share_user') {
      const userLabel =
        (typeof parsed.user_name === 'string' && parsed.user_name.trim()) ||
        (typeof parsed.name === 'string' && parsed.name.trim()) ||
        (typeof parsed.user_id === 'string' && parsed.user_id.trim()) ||
        '';
      return userLabel ? `[分享联系人:${userLabel}]` : '[分享联系人]';
    }

    if (typeof parsed.title === 'string' && parsed.title.trim()) {
      return `[${msgType}:${parsed.title.trim()}]`;
    }
  }

  if (msgType === 'image') return '[图片]';
  if (msgType === 'file') return '[文件]';
  if (msgType === 'audio') return '[语音消息]';
  if (msgType === 'media' || msgType === 'video') return '[视频]';
  if (msgType === 'sticker') return '[表情包]';
  if (msgType === 'share_chat') return '[分享群]';
  if (msgType === 'share_user') return '[分享联系人]';
  if (msgType === 'interactive') return '[卡片消息]';

  const trimmedRaw = rawContent.trim();
  return trimmedRaw && !trimmedRaw.startsWith('{') ? trimmedRaw : `[${msgType}消息]`;
}

export function extractWsDirectMessage(payload: Record<string, unknown>): LarkWsInboundMessage | null {
  const event = (payload.event as Record<string, unknown> | undefined) ?? payload;
  const message = (event.message as Record<string, unknown> | undefined) ?? {};
  const sender = (event.sender as Record<string, unknown> | undefined) ?? {};
  const senderIdObj = (sender.sender_id as Record<string, unknown> | undefined) ?? {};

  const messageId = firstNonEmptyString([message.message_id, event.message_id]) ?? '';
  const chatId = firstNonEmptyString([message.chat_id, event.chat_id]) ?? '';
  if (!messageId || !chatId) return null;

  const chatType = firstNonEmptyString([message.chat_type, event.chat_type]) ?? 'p2p';
  const senderOpenId =
    firstNonEmptyString([senderIdObj.open_id, sender.open_id, senderIdObj.user_id]) ?? '';
  const senderType = firstNonEmptyString([sender.sender_type, event.sender_type]) ?? 'user';
  const messageType = firstNonEmptyString([message.message_type, message.msg_type]) ?? 'text';
  const rawContent = typeof message.content === 'string' ? message.content : '';

  const text = formatFeishuContentPreview(messageType, rawContent);
  if (!text) return null;
  const rootId = firstNonEmptyString([message.root_id, event.root_id]) ?? undefined;
  const parentId = firstNonEmptyString([message.parent_id, event.parent_id]) ?? undefined;
  const threadId = firstNonEmptyString([message.thread_id, event.thread_id]) ?? undefined;
  return {
    messageId,
    chatId,
    chatType,
    senderOpenId,
    senderType,
    messageType,
    text,
    ...(rootId ? { rootId } : {}),
    ...(parentId ? { parentId } : {}),
    ...(threadId ? { threadId } : {}),
    rawPayload: payload,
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
  private readonly onDirectMessage?: LarkWsSensorOptions['onDirectMessage'];
  private readonly onMatterAction?: LarkWsSensorOptions['onMatterAction'];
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
    this.onDirectMessage = opts.onDirectMessage;
    this.onMatterAction = opts.onMatterAction;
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
      'im.message.receive_v1': async (data: unknown) => {
        await this.handleIncomingMessage((data ?? {}) as Record<string, unknown>);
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

    // Ghost Lark 2.0: Live-transcluded Matter mobile card actions
    if (parsed.kind === 'matter') {
      if (!this.onMatterAction) {
        return { toast: { type: 'warning', content: 'Matter 回调处理器未就绪' } };
      }
      const task = (async () => {
        try {
          const res = await this.onMatterAction!(parsed.matter_id, parsed.action, {
            payload_sha: parsed.payload_sha,
            messageId,
          });
          const targetMsgId = messageId ?? res.matter?.feishu_msg_id ?? null;
          if (targetMsgId && res.matter && this.notifier.patchMatterCard) {
            await this.notifier.patchMatterCard(targetMsgId, res.matter);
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
        toast: {
          type: 'info',
          content: parsed.action === 'approve' ? '正在以本人身份发送…' : '正在同步状态…',
        },
      };
    }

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

  handleIncomingMessage(payload: Record<string, unknown>): Promise<void> {
    const parsed = extractWsDirectMessage(payload);
    if (!parsed || !this.onDirectMessage) {
      return Promise.resolve();
    }
    const task = (async () => {
      try {
        await this.onDirectMessage?.(parsed);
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
