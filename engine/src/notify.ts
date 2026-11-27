import * as lark from '@larksuiteoapi/node-sdk';
import type { Card, NotifierPort, WhisperEntry } from './types.js';

export interface FeishuMessageApi {
  create(payload: {
    params: { receive_id_type: 'open_id' | 'user_id' | 'union_id' | 'email' | 'chat_id' };
    data: { receive_id: string; msg_type: string; content: string; uuid?: string };
  }): Promise<{ code?: number; msg?: string; data?: { message_id?: string } }>;
  patch(payload: {
    path: { message_id: string };
    data: { content: string };
  }): Promise<{ code?: number; msg?: string }>;
}

export interface FeishuClientLike {
  im: {
    v1: {
      message: FeishuMessageApi;
    };
  };
}

export interface FeishuNotifierOptions {
  client?: FeishuClientLike;
  appId?: string;
  appSecret?: string;
  userOpenId?: string;
}

function headerTemplateFor(card: Card): string {
  if (card.state === 'done') return 'green';
  if (card.state === 'collapsed') return 'grey';
  if (card.channel === 'interrupt') return 'red';
  switch (card.type) {
    case 'ready':
      return 'blue';
    case 'choose':
    case 'ask':
      return 'orange';
    case 'report':
      return 'grey';
  }
}

/**
 * Renders a remote Feishu Bot Schema 2.0 interactive card:
 * strictly <= 3 content lines and <= 2 action buttons for mobile/Watch readability.
 */
export function renderFeishuCardJson(card: Card): Record<string, unknown> {
  const cappedLines = card.lines.slice(0, 3);
  const title = cappedLines[0] ?? card.thread_key;
  const bodyLines = cappedLines.slice(1);

  const elements: Record<string, unknown>[] = [];

  if (bodyLines.length > 0) {
    elements.push({
      tag: 'markdown',
      content: bodyLines.join('\n'),
    });
  }

  if (card.state === 'done') {
    const outcomeNote =
      card.detail.last_outcome === 'unknown' ? '⚠️ 结果不确定，请核对' : '✅ 已完成 ✓';
    elements.push({
      tag: 'markdown',
      content: `**${outcomeNote}**`,
    });
  } else if (card.state === 'collapsed') {
    const reason = card.detail.collapse_reason ? `：${card.detail.collapse_reason}` : '';
    elements.push({
      tag: 'markdown',
      content: `*已自动折叠${reason}*`,
    });
  } else {
    const cappedButtons = card.buttons.slice(0, 2);
    if (cappedButtons.length > 0) {
      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        background_style: 'default',
        columns: cappedButtons.map((btn) => {
          const payload = {
            thread_key: card.thread_key,
            choice: btn.id,
            payload_sha: card.payload_sha,
          };
          const btnType =
            btn.style === 'danger'
              ? 'danger'
              : btn.primary || btn.style === 'primary'
                ? 'primary'
                : 'default';
          return {
            tag: 'column',
            width: 'auto',
            elements: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: btn.label },
                type: btnType,
                behaviors: [{ type: 'callback', value: payload }],
                value: payload,
              },
            ],
          };
        }),
      });
    }
  }

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      wide_screen_mode: true,
    },
    header: {
      title: {
        tag: 'plain_text',
        content: title,
      },
      template: headerTemplateFor(card),
    },
    body: {
      elements,
    },
  };
}

/**
 * Only `🎯` (`mentioned`) meeting whispers are eligible for Watch nudge delivery (§9).
 */
export function isWatchNudgeWhisper(whisper: Pick<WhisperEntry, 'kind' | 'icon'>): boolean {
  return whisper.kind === 'mentioned' && whisper.icon === '🎯';
}

export class FeishuNotifier implements NotifierPort {
  private readonly client: FeishuClientLike | null;
  private readonly userOpenId: string | null;

  constructor(opts: FeishuNotifierOptions = {}) {
    this.userOpenId = opts.userOpenId ?? process.env.FEISHU_USER_OPEN_ID ?? null;
    if (opts.client) {
      this.client = opts.client;
    } else {
      const appId = opts.appId ?? process.env.FEISHU_APP_ID;
      const appSecret = opts.appSecret ?? process.env.FEISHU_APP_SECRET;
      if (appId && appSecret) {
        this.client = new lark.Client({
          appId,
          appSecret,
          disableTokenCache: false,
        }) as unknown as FeishuClientLike;
      } else {
        this.client = null;
      }
    }
  }

  async sendInterruptCard(card: Card): Promise<{ messageId: string } | null> {
    if (!this.client || !this.userOpenId) return null;
    const cardJson = renderFeishuCardJson(card);
    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: 'open_id' },
      data: {
        receive_id: this.userOpenId,
        msg_type: 'interactive',
        content: JSON.stringify(cardJson),
      },
    });
    const messageId = res?.data?.message_id;
    if (!messageId) return null;
    return { messageId };
  }

  async patchCard(messageId: string, card: Card): Promise<boolean> {
    if (!this.client || !messageId) return false;
    const cardJson = renderFeishuCardJson(card);
    const res = await this.client.im.v1.message.patch({
      path: { message_id: messageId },
      data: {
        content: JSON.stringify(cardJson),
      },
    });
    return res?.code === undefined || res.code === 0;
  }

  /**
   * Sends a concise Feishu bot message that triggers iPhone/Apple Watch haptic nudge.
   * Callers MUST only invoke this for S4 `🎯` mentioned whispers.
   */
  async sendWatchNudge(text: string): Promise<boolean> {
    if (!this.client || !this.userOpenId) return false;
    const trimmed = text.trim();
    if (!trimmed) return false;
    const prefixed = trimmed.startsWith('🎯') ? trimmed : `🎯 ${trimmed}`;
    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: 'open_id' },
      data: {
        receive_id: this.userOpenId,
        msg_type: 'text',
        content: JSON.stringify({ text: prefixed }),
      },
    });
    return res?.code === undefined || res.code === 0;
  }

  async sendDigestMessage(lines: string[]): Promise<boolean> {
    if (!this.client || !this.userOpenId) return false;
    const body = lines.slice(0, 7).join('\n').trim();
    if (!body) return false;
    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: 'open_id' },
      data: {
        receive_id: this.userOpenId,
        msg_type: 'text',
        content: JSON.stringify({ text: body }),
      },
    });
    return res?.code === undefined || res.code === 0;
  }
}
