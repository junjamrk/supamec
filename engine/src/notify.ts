import { createHash } from 'node:crypto';
import * as lark from '@larksuiteoapi/node-sdk';
import type { Card, LedgerOutcome, NotifierPort, WhisperEntry } from './types.js';

export function buildDeterministicInterruptUuid(
  threadKey: string,
  bindingEpoch: number = 0,
  episodeGen: number = 0,
): string {
  const hex = createHash('sha256')
    .update(`aiu-spy:interrupt:${threadKey}:ep:${bindingEpoch}:gen:${episodeGen}`)
    .digest('hex');
  const v = ((parseInt(hex.slice(12, 14), 16) & 0x0f) | 0x40).toString(16).padStart(2, '0');
  const w = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${v}${hex.slice(14, 16)}-${w}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}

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
  publicBaseUrl?: string;
}

const DEFAULT_PUBLIC_BASE_URL = 'http://127.0.0.1:7788';

export function formatLedgerOutcomeLabel(outcome?: LedgerOutcome): string {
  switch (outcome) {
    case 'failed':
      return '执行失败 ✗';
    case 'unknown':
      return '结果不确定 ⚠️';
    case 'undone':
      return '已撤销';
    case 'partial_undone':
      return '部分撤销';
    case 'ok':
    default:
      return '已完成 ✓';
  }
}

function headerTemplateFor(card: Card): string {
  if (card.state === 'done') {
    const outcome = card.detail.last_outcome;
    if (outcome === 'failed') return 'red';
    if (outcome === 'unknown' || outcome === 'partial_undone') return 'orange';
    if (outcome === 'undone') return 'grey';
    return 'green';
  }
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

function resolveCardDeepLink(card: Card, explicitUrl?: string, publicBaseUrl?: string): string {
  if (explicitUrl && /^https?:\/\//i.test(explicitUrl)) {
    return explicitUrl;
  }
  const base = (publicBaseUrl ?? card.detail.open_url ?? DEFAULT_PUBLIC_BASE_URL).replace(/\/+$/, '');
  return `${base}/#card=${encodeURIComponent(card.thread_key)}`;
}

/**
 * Renders a remote Feishu Bot Schema 2.0 interactive card:
 * - Strictly <= 3 content lines and <= 2 action buttons for mobile/Watch readability.
 * - P1-20: Navigation buttons (`open_detail`, `handoff_terminal`, or explicit `btn.url`) render as
 *   Feishu URL deep links (`open_url`) rather than broken `card.action.trigger` execution callbacks.
 * - P1-20: Finished cards render the actual `card.detail.last_outcome` (`已完成 ✓`, `执行失败 ✗`,
 *   `结果不确定 ⚠️`, `已撤销`, `部分撤销`).
 */
export function renderFeishuCardJson(
  card: Card,
  publicBaseUrl?: string,
): Record<string, unknown> {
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
    const outcomeNote = formatLedgerOutcomeLabel(card.detail.last_outcome);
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
    // Also surface last failure/unknown notice if card stayed open after a failed attempt
    if (card.detail.last_outcome && card.detail.last_outcome !== 'ok') {
      elements.push({
        tag: 'markdown',
        content: `**${formatLedgerOutcomeLabel(card.detail.last_outcome)}**`,
      });
    }

    const cappedButtons = card.buttons.slice(0, 2);
    if (cappedButtons.length > 0) {
      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        background_style: 'default',
        columns: cappedButtons.map((btn) => {
          const btnType =
            btn.style === 'danger'
              ? 'danger'
              : btn.primary || btn.style === 'primary'
                ? 'primary'
                : 'default';

          const isNavigationButton =
            btn.action === 'open_detail' ||
            btn.action === 'handoff_terminal' ||
            Boolean(btn.url);

          if (isNavigationButton) {
            const targetUrl = resolveCardDeepLink(card, btn.url, publicBaseUrl);
            return {
              tag: 'column',
              width: 'auto',
              elements: [
                {
                  tag: 'button',
                  text: { tag: 'plain_text', content: btn.label },
                  type: btnType,
                  url: targetUrl,
                  behaviors: [
                    {
                      type: 'open_url',
                      default_url: targetUrl,
                      pc_url: targetUrl,
                      ios_url: targetUrl,
                      android_url: targetUrl,
                    },
                  ],
                },
              ],
            };
          }

          const payload = {
            thread_key: card.thread_key,
            choice: btn.id,
            payload_sha: card.payload_sha,
          };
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
  private readonly publicBaseUrl?: string;

  constructor(opts: FeishuNotifierOptions = {}) {
    this.userOpenId = opts.userOpenId ?? process.env.FEISHU_USER_OPEN_ID ?? null;
    this.publicBaseUrl = opts.publicBaseUrl ?? process.env.AIU_SPY_PUBLIC_URL;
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

  async sendInterruptCard(
    card: Card,
    opts?: { uuid?: string },
  ): Promise<{ messageId: string } | null> {
    if (!this.client || !this.userOpenId) return null;
    const cardJson = renderFeishuCardJson(card, this.publicBaseUrl);
    const episodeGen =
      typeof card.detail.episode_gen === 'number' ? card.detail.episode_gen : 0;
    const uuid =
      opts?.uuid ?? buildDeterministicInterruptUuid(card.thread_key, 0, episodeGen);
    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: 'open_id' },
      data: {
        receive_id: this.userOpenId,
        msg_type: 'interactive',
        content: JSON.stringify(cardJson),
        uuid,
      },
    });
    const messageId = res?.data?.message_id;
    if (!messageId) return null;
    return { messageId };
  }

  async patchCard(messageId: string, card: Card): Promise<boolean> {
    if (!this.client || !messageId) return false;
    const cardJson = renderFeishuCardJson(card, this.publicBaseUrl);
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
