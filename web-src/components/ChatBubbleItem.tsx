import React from 'react';
import {
  AlertTriangle,
  Bot,
  Bug,
  CheckCircle2,
  Clock,
  CornerUpLeft,
  ExternalLink,
  LocateFixed,
  RotateCcw,
  Wrench,
} from 'lucide-react';
import type { ClueMessageItem, PersonHoverSummary } from '../types';
import { parseFeishuCard } from '../utils/feishuCardParser';
import { FeishuCardView } from './FeishuCardView';
import { extractInlineImagesAndCleanText, InlineChatImage } from './ImageLightbox';
import { PersonHoverPopover } from './PersonHoverPopover';
import { TwinAvatar } from './TwinAvatar';

export interface ChatBubbleItemProps {
  readonly message: ClueMessageItem;
  readonly prevMessage?: ClueMessageItem;
  readonly resolvedReplyPreview?: { readonly senderName: string; readonly text: string };
  readonly isHighlighted?: boolean;
  readonly personProfile?: PersonHoverSummary;
  readonly feishuDeepLink?: string;
  readonly avatarUrl?: string;
  readonly invertAvatarForTwin?: boolean;
  readonly countdownSeconds?: number;
  readonly isRetryingOutbound?: boolean;
  readonly onSelectReply: (target: { readonly msgId: string; readonly senderName: string }) => void;
  readonly onJumpToMessage?: (msgId: string) => void;
  readonly onOpenImage: (src: string, alt?: string) => void;
  readonly onInvestigateSocBug?: (message: ClueMessageItem) => void;
  readonly onRetryOutbound?: (outboundId: string) => void;
  readonly onRecallOutbound?: (outboundId: string) => void;
}

type TwinResolvedDelivery = 'sent' | 'send_failed' | 'pending_ack' | 'countdown' | 'recalled';

function resolveTwinDeliveryState(message: ClueMessageItem): {
  readonly state: TwinResolvedDelivery;
  readonly receiptTag: string | null;
} {
  const receipt = message.feishuMsgId?.trim() ?? '';
  const hasNonOutReceipt =
    receipt.startsWith('om_') ||
    (receipt.length > 0 && !receipt.startsWith('out_') && !receipt.startsWith('local_'));
  const msgIdIsOm = message.msgId.startsWith('om_');
  const receiptLabel = hasNonOutReceipt
    ? receipt.length > 10
      ? `${receipt.slice(0, 6)}..${receipt.slice(-3)}`
      : receipt
    : msgIdIsOm
      ? message.msgId.length > 10
        ? `${message.msgId.slice(0, 6)}..${message.msgId.slice(-3)}`
        : message.msgId
      : null;

  if (
    message.deliveryStatus === 'send_failed' ||
    (message.msgId.startsWith('out_') && !hasNonOutReceipt && Boolean(message.deliveryError))
  ) {
    return { state: 'send_failed', receiptTag: null };
  }
  if (message.deliveryStatus === 'recalled') {
    return { state: 'recalled', receiptTag: null };
  }
  if (message.deliveryStatus === 'countdown') {
    return { state: 'countdown', receiptTag: null };
  }
  if (message.deliveryStatus === 'pending_ack') {
    return { state: 'pending_ack', receiptTag: null };
  }
  if (message.deliveryStatus === 'sent' || hasNonOutReceipt || (message.deliveryStatus === undefined && msgIdIsOm)) {
    return { state: 'sent', receiptTag: receiptLabel };
  }
  if (!message.msgId.startsWith('out_') && message.deliveryStatus === undefined) {
    return { state: 'sent', receiptTag: receiptLabel };
  }
  return { state: 'pending_ack', receiptTag: null };
}

const AVATAR_TONES: readonly string[] = [
  'bg-mint-ink/12 dark:bg-calibrated-mint/14 border-mint-ink/25 dark:border-calibrated-mint/25 text-mint-ink dark:text-calibrated-mint',
  'bg-amber-ink/12 dark:bg-safety-amber/14 border-amber-ink/25 dark:border-safety-amber/25 text-amber-ink dark:text-safety-amber',
  'bg-paper-hover dark:bg-graphite-hover border-hairline-light dark:border-white/12 text-ink-strong dark:text-chalk-ink',
  'bg-paper-well dark:bg-surface-high border-hairline-light dark:border-white/12 text-ink-body dark:text-on-surface',
];

function getMonogram(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return '?';
  const chars = Array.from(cleaned);
  const first = chars[0] ?? '?';
  return /^[a-z]$/i.test(first) ? first.toUpperCase() : first;
}

function getAvatarToneClass(name: string, isSocBug?: boolean): string {
  if (isSocBug) {
    return 'bg-vermilion-ink/12 dark:bg-muted-vermilion/15 border-vermilion-ink/25 dark:border-muted-vermilion/25 text-vermilion-ink dark:text-muted-vermilion';
  }
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  return AVATAR_TONES[hash % AVATAR_TONES.length] ?? AVATAR_TONES[0]!;
}

function formatSmartTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const clock = `${hh}:${mm}`;
  const diffMs = Date.now() - ts;
  if (diffMs >= 0 && diffMs < 60_000) return `刚刚 · ${clock}`;
  if (diffMs >= 60_000 && diffMs < 3_600_000) {
    return `${Math.floor(diffMs / 60_000)}m · ${clock}`;
  }
  if (diffMs >= 86_400_000) {
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${month}/${day} ${clock}`;
  }
  return clock;
}

function formatClockOnly(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatUrlLabel(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.hostname.includes('meego.feishu.cn')) {
      const lastSeg = u.pathname.split('/').filter(Boolean).pop() ?? '工单';
      return `Meego · ${lastSeg.slice(0, 14)}`;
    }
    if (u.hostname.includes('feishu.cn') || u.hostname.includes('larksuite.com')) {
      return `飞书链接 · ${u.pathname.slice(0, 18)}`;
    }
    const shortPath = u.pathname.length > 24 ? `${u.pathname.slice(0, 22)}...` : u.pathname;
    return `${u.hostname}${shortPath === '/' ? '' : shortPath}`;
  } catch {
    return rawUrl.slice(0, 36);
  }
}

function renderChatInlineText(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe =
    /(`[^`\n]+`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<>()]+|@[\u4e00-\u9fa5A-Za-z0-9_-]{1,20})/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null = null;
  let seq = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index));
    }
    const full = match[0];
    if (full.startsWith('`') && full.endsWith('`')) {
      nodes.push(
        <code
          key={`c_${seq++}`}
          className="px-1.5 py-0.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/10 font-mono text-[12px] text-ink-strong dark:text-chalk-ink"
        >
          {full.slice(1, -1)}
        </code>,
      );
    } else if (match[2] && match[3]) {
      nodes.push(
        <a
          key={`md_${seq++}`}
          href={match[3]}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-paper-hover/80 dark:bg-white/6 border border-hairline-light dark:border-white/10 font-mono text-[11.5px] text-mint-ink dark:text-calibrated-mint hover:underline underline-offset-2 align-baseline"
        >
          <span>{match[2]}</span>
          <ExternalLink className="w-3 h-3 shrink-0" strokeWidth={1.5} />
        </a>,
      );
    } else if (full.startsWith('http://') || full.startsWith('https://')) {
      nodes.push(
        <a
          key={`u_${seq++}`}
          href={full}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-paper-hover/80 dark:bg-white/6 border border-hairline-light dark:border-white/10 font-mono text-[11.5px] text-mint-ink dark:text-calibrated-mint hover:underline underline-offset-2 align-baseline"
        >
          <span>{formatUrlLabel(full)}</span>
          <ExternalLink className="w-3 h-3 shrink-0" strokeWidth={1.5} />
        </a>,
      );
    } else if (full.startsWith('@')) {
      nodes.push(
        <span
          key={`at_${seq++}`}
          className="font-medium text-mint-ink dark:text-calibrated-mint"
        >
          {full}
        </span>,
      );
    } else {
      nodes.push(full);
    }
    lastIdx = match.index + full.length;
  }

  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx));
  }
  return nodes;
}

export const ChatBubbleItem: React.FC<ChatBubbleItemProps> = ({
  message,
  prevMessage,
  resolvedReplyPreview,
  isHighlighted = false,
  personProfile,
  feishuDeepLink,
  avatarUrl,
  invertAvatarForTwin = true,
  countdownSeconds,
  isRetryingOutbound = false,
  onSelectReply,
  onJumpToMessage,
  onOpenImage,
  onInvestigateSocBug,
  onRetryOutbound,
  onRecallOutbound,
}) => {
  const isSelf = message.senderRole === 'self' || message.senderRole === 'twin_delegated';
  const replyPreview = message.replyPreview ?? resolvedReplyPreview;
  const twinDelivery =
    message.senderRole === 'twin_delegated' ? resolveTwinDeliveryState(message) : null;

  const sameSpeakerAsPrev = Boolean(
    prevMessage &&
      prevMessage.senderRole === message.senderRole &&
      (prevMessage.senderId && message.senderId
        ? prevMessage.senderId === message.senderId
        : prevMessage.senderName === message.senderName),
  );
  const withinThreeMinutes = Boolean(
    prevMessage && Math.abs(message.occurredAt - prevMessage.occurredAt) <= 180_000,
  );
  const isGroupedWithPrev =
    !isHighlighted && sameSpeakerAsPrev && withinThreeMinutes && !replyPreview;

  const parsedCard = parseFeishuCard(message.text);
  const { cleanedText, images } = parsedCard
    ? { cleanedText: '', images: [] as const }
    : extractInlineImagesAndCleanText(
        message.text,
        message.msgId,
        message.imageUrls,
      );

  const highlightRingClass = isHighlighted
    ? 'ring-2 ring-mint-ink/60 dark:ring-calibrated-mint/60 anchor-spotlight-sweep'
    : '';
  const peerBubbleSurfaceClass = isHighlighted
    ? 'rounded-2xl rounded-tl-xs border-l-[3px] border-l-mint-ink dark:border-l-calibrated-mint bg-mint-ink/8 dark:bg-calibrated-mint/10 border-y border-r border-mint-ink/35 dark:border-calibrated-mint/35 anchor-spotlight-sweep'
    : 'rounded-2xl rounded-tl-xs bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/8';

  const quoteBlock = replyPreview ? (
    <button
      type="button"
      onClick={() => {
        if (message.replyToMsgId && onJumpToMessage) {
          onJumpToMessage(message.replyToMsgId);
        }
      }}
      className={`w-full text-left pl-2.5 pr-2 py-1 rounded-r-lg border-l-2 border-mint-ink/70 dark:border-calibrated-mint/70 bg-paper-hover/70 dark:bg-obsidian-canvas/45 flex flex-col gap-0.5 text-[12px] transition-colors ${
        message.replyToMsgId && onJumpToMessage
          ? 'hover:bg-paper-hover dark:hover:bg-obsidian-canvas/70 cursor-pointer'
          : 'cursor-default'
      }`}
    >
      <span className="font-mono text-[11px] font-medium text-ink-strong dark:text-chalk-ink truncate">
        {replyPreview.senderName}
      </span>
      <span className="text-ink-muted dark:text-muted-pewter line-clamp-2 break-words">
        {replyPreview.text}
      </span>
    </button>
  ) : null;

  const imagesBlock =
    images.length > 0 ? (
      <div className="flex flex-wrap gap-2 pt-0.5">
        {images.map((img) => (
          <InlineChatImage
            key={img.src}
            src={img.src}
            alt={img.alt}
            fallbackUrl={feishuDeepLink}
            onZoom={onOpenImage}
          />
        ))}
      </div>
    ) : null;

  if (isSelf) {
    const isFailedTwin = twinDelivery?.state === 'send_failed';
    const isPendingTwin =
      twinDelivery?.state === 'pending_ack' || twinDelivery?.state === 'countdown';
    const isRecalledTwin = twinDelivery?.state === 'recalled';
    const selfBubbleSurface = isFailedTwin
      ? 'bg-vermilion-ink/10 dark:bg-muted-vermilion/12 border-vermilion-ink/35 dark:border-muted-vermilion/35'
      : isPendingTwin
        ? 'bg-amber-ink/10 dark:bg-safety-amber/12 border-amber-ink/30 dark:border-safety-amber/30'
        : isRecalledTwin
          ? 'bg-paper-hover/60 dark:bg-slate-pill/60 border-hairline-light dark:border-white/10 opacity-70'
          : 'bg-mint-ink/12 dark:bg-calibrated-mint/14 border-mint-ink/25 dark:border-calibrated-mint/25';

    const outboundKey = message.outboundId || message.msgId;

    return (
      <article
        id={`msg-${message.msgId}`}
        data-msg-id={message.msgId}
        className={`group/msg flex flex-col items-end gap-1 w-full msg-enter ${
          isGroupedWithPrev && !isFailedTwin ? 'mt-1' : 'mt-3.5'
        }`}
      >
        {!isGroupedWithPrev || isFailedTwin || isPendingTwin ? (
          <div className="flex flex-wrap items-center justify-end gap-2 pr-1">
            <button
              type="button"
              title="引用此条消息"
              onClick={() =>
                onSelectReply({ msgId: message.msgId, senderName: message.senderName })
              }
              className="opacity-0 group-hover/msg:opacity-100 p-1 rounded text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink hover:bg-paper-hover dark:hover:bg-graphite-hover transition-all cursor-pointer"
            >
              <CornerUpLeft className="w-3 h-3" strokeWidth={1.5} />
            </button>

            <span className="font-mono text-[11px] tabular-nums text-ink-muted dark:text-muted-pewter">
              {formatSmartTime(message.occurredAt)}
            </span>

            {isHighlighted ? (
              <span className="inline-flex items-center gap-1 font-mono text-[10px] font-medium px-1.5 py-0.5 rounded bg-mint-ink/15 dark:bg-calibrated-mint/20 border border-mint-ink/30 dark:border-calibrated-mint/35 text-mint-ink dark:text-calibrated-mint">
                <LocateFixed className="w-2.5 h-2.5 shrink-0" strokeWidth={1.5} />
                <span>当前引用锚点</span>
              </span>
            ) : null}

            {message.senderRole === 'twin_delegated' && twinDelivery ? (
              twinDelivery.state === 'sent' ? (
                <span className="inline-flex items-center gap-1 font-mono text-[10.5px] px-1.5 py-0.5 rounded bg-mint-ink/12 dark:bg-calibrated-mint/15 border border-mint-ink/25 dark:border-calibrated-mint/25 text-mint-ink dark:text-calibrated-mint">
                  <CheckCircle2 className="w-2.5 h-2.5 shrink-0" strokeWidth={1.5} />
                  <span>
                    分身代发 · 已送达
                    {twinDelivery.receiptTag ? ` ${twinDelivery.receiptTag}` : ''}
                  </span>
                  {message.canRecall && onRecallOutbound ? (
                    <button
                      type="button"
                      onClick={() => onRecallOutbound(outboundKey)}
                      className="ml-1 text-amber-ink dark:text-safety-amber hover:underline cursor-pointer"
                    >
                      撤回
                      {typeof countdownSeconds === 'number' && countdownSeconds > 0
                        ? `(${countdownSeconds}s)`
                        : ''}
                    </button>
                  ) : null}
                </span>
              ) : twinDelivery.state === 'send_failed' ? (
                <span className="inline-flex items-center gap-1 font-mono text-[10.5px] px-1.5 py-0.5 rounded bg-vermilion-ink/12 dark:bg-muted-vermilion/15 border border-vermilion-ink/30 dark:border-muted-vermilion/30 text-vermilion-ink dark:text-muted-vermilion font-medium">
                  <AlertTriangle className="w-2.5 h-2.5 shrink-0" strokeWidth={1.5} />
                  <span>代发未送达</span>
                </span>
              ) : twinDelivery.state === 'recalled' ? (
                <span className="inline-flex items-center gap-1 font-mono text-[10.5px] px-1.5 py-0.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/10 text-ink-muted dark:text-muted-pewter">
                  <span>分身代发 · 已撤回</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 font-mono text-[10.5px] px-1.5 py-0.5 rounded bg-amber-ink/12 dark:bg-safety-amber/15 border border-amber-ink/30 dark:border-safety-amber/30 text-amber-ink dark:text-safety-amber">
                  <Clock className="w-2.5 h-2.5 shrink-0" strokeWidth={1.5} />
                  <span>
                    {twinDelivery.state === 'countdown'
                      ? `分身代发 · 倒计时中${
                          typeof countdownSeconds === 'number' && countdownSeconds > 0
                            ? ` (${countdownSeconds}s)`
                            : ''
                        }`
                      : '分身代发 · 发送核验中'}
                  </span>
                </span>
              )
            ) : (
              <span className="font-mono text-[11px] font-medium px-1.5 py-0.5 rounded bg-mint-ink/10 dark:bg-calibrated-mint/12 text-mint-ink dark:text-calibrated-mint">
                你
              </span>
            )}

            {message.senderRole === 'twin_delegated' && avatarUrl ? (
              <TwinAvatar
                avatarUrl={avatarUrl}
                invertNegative={invertAvatarForTwin}
                size="sm"
              />
            ) : null}
          </div>
        ) : null}

        <div className="flex items-center justify-end gap-2 w-full">
          {isGroupedWithPrev && !isFailedTwin ? (
            <div className="opacity-0 group-hover/msg:opacity-100 flex items-center gap-1 transition-opacity">
              <button
                type="button"
                title="引用此条消息"
                onClick={() =>
                  onSelectReply({ msgId: message.msgId, senderName: message.senderName })
                }
                className="p-1 rounded text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink cursor-pointer"
              >
                <CornerUpLeft className="w-3 h-3" strokeWidth={1.5} />
              </button>
              <span className="font-mono text-[10px] tabular-nums text-ink-muted dark:text-muted-pewter">
                {formatClockOnly(message.occurredAt)}
              </span>
            </div>
          ) : null}

          <div
            className={`max-w-[82%] rounded-2xl rounded-tr-xs border ${selfBubbleSurface} px-3.5 py-2.5 shadow-2xs flex flex-col gap-2 transition-shadow ${highlightRingClass}`}
          >
            {quoteBlock}

            {parsedCard ? (
              <FeishuCardView
                card={parsedCard}
                feishuDeepLink={feishuDeepLink}
                onOpenImage={onOpenImage}
              />
            ) : null}

            {cleanedText ? (
              <p className="text-[14px] leading-relaxed text-ink-strong dark:text-chalk-ink whitespace-pre-wrap break-words">
                {renderChatInlineText(cleanedText)}
              </p>
            ) : null}

            {imagesBlock}

            {message.senderRole === 'twin_delegated' &&
            twinDelivery?.state === 'countdown' &&
            typeof countdownSeconds === 'number' &&
            countdownSeconds > 0 ? (
              <div className="pt-1.5 border-t border-amber-ink/20 dark:border-safety-amber/20 flex flex-col gap-1.5">
                <div className="h-1.5 w-full rounded-full bg-paper-hover dark:bg-obsidian-canvas/60 overflow-hidden">
                  <div
                    style={{
                      width: `${Math.max(6, Math.min(100, Math.round((countdownSeconds / 15) * 100)))}%`,
                    }}
                    className="h-full rounded-full bg-amber-ink dark:bg-safety-amber transition-all duration-700 ease-linear countdown-shimmer-bar"
                  />
                </div>
                <div className="flex items-center justify-between gap-3 font-mono tabular-nums text-[10.5px] text-amber-ink dark:text-safety-amber">
                  <span>{countdownSeconds}s 流光缓冲后自动发出</span>
                  {onRecallOutbound ? (
                    <button
                      type="button"
                      onClick={() => onRecallOutbound(outboundKey)}
                      className="px-2 py-0.5 rounded bg-amber-ink/15 dark:bg-safety-amber/20 hover:bg-amber-ink/25 dark:hover:bg-safety-amber/30 font-medium transition-colors cursor-pointer"
                    >
                      立即拦截撤回
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        </div>

        {isFailedTwin ? (
          <div className="max-w-[82%] w-full rounded-lg bg-vermilion-ink/8 dark:bg-muted-vermilion/12 border border-vermilion-ink/25 dark:border-muted-vermilion/25 px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-vermilion-ink dark:text-muted-vermilion">
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
              <span className="truncate">
                {message.deliveryError || '缺少飞书服务端 om_ 送达回执'}
              </span>
            </span>

            <span className="inline-flex items-center gap-1.5 shrink-0">
              {onRetryOutbound ? (
                <button
                  type="button"
                  disabled={isRetryingOutbound}
                  onClick={() => onRetryOutbound(outboundKey)}
                  className="h-6 px-2 rounded bg-vermilion-ink dark:bg-muted-vermilion text-paper-canvas dark:text-chalk-ink hover:opacity-90 font-medium inline-flex items-center gap-1 transition-opacity cursor-pointer disabled:opacity-50"
                >
                  <RotateCcw
                    className={`w-3 h-3 ${isRetryingOutbound ? 'animate-spin' : ''}`}
                    strokeWidth={1.5}
                  />
                  <span>{isRetryingOutbound ? '重试中' : '一键重试'}</span>
                </button>
              ) : null}

              {feishuDeepLink ? (
                <a
                  href={feishuDeepLink}
                  target="_blank"
                  rel="noreferrer"
                  className="h-6 px-2 rounded bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/10 text-ink-strong dark:text-chalk-ink inline-flex items-center gap-1 hover:underline"
                >
                  <span>在飞书打开</span>
                  <ExternalLink className="w-2.5 h-2.5" strokeWidth={1.5} />
                </a>
              ) : null}
            </span>
          </div>
        ) : null}

        {message.ghostAnnotation ? (
          <div className="pr-2 font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
            {message.ghostAnnotation}
          </div>
        ) : null}
      </article>
    );
  }

  const avatarTone = getAvatarToneClass(message.senderName, message.isSocBug);

  return (
    <article
      id={`msg-${message.msgId}`}
      data-msg-id={message.msgId}
      className={`group/msg flex items-start gap-2.5 w-full msg-enter ${
        isGroupedWithPrev ? 'mt-1' : 'mt-3.5'
      }`}
    >
      <div className="w-8 shrink-0 flex items-center justify-center pt-0.5">
        {!isGroupedWithPrev ? (
          <div
            aria-hidden="true"
            className={`w-8 h-8 rounded-full border flex items-center justify-center text-[12.5px] font-semibold select-none ${avatarTone}`}
          >
            {getMonogram(message.senderName)}
          </div>
        ) : (
          <span className="opacity-0 group-hover/msg:opacity-100 font-mono text-[10px] tabular-nums text-ink-muted dark:text-muted-pewter pt-2 transition-opacity">
            {formatClockOnly(message.occurredAt)}
          </span>
        )}
      </div>

      <div className="flex flex-col items-start gap-1 min-w-0 flex-1">
        {!isGroupedWithPrev ? (
          <div className="flex flex-wrap items-center gap-2">
            <PersonHoverPopover
              senderName={message.senderName}
              profile={personProfile}
              onSelectReply={() =>
                onSelectReply({ msgId: message.msgId, senderName: message.senderName })
              }
            />

            {message.isSocBug ? (
              <span className="inline-flex items-center gap-1 font-mono text-[10.5px] px-1.5 py-0.5 rounded bg-vermilion-ink/12 dark:bg-muted-vermilion/15 border border-vermilion-ink/25 dark:border-muted-vermilion/25 text-vermilion-ink dark:text-muted-vermilion">
                <Bug className="w-3 h-3" strokeWidth={1.5} />
                <span>SOC / Bug</span>
              </span>
            ) : null}

            {message.senderRole === 'bot' ? (
              <span className="inline-flex items-center gap-1 font-mono text-[10.5px] px-1.5 py-0.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/10 text-ink-muted dark:text-muted-pewter">
                <Bot className="w-3 h-3" strokeWidth={1.5} />
                <span>BOT</span>
              </span>
            ) : null}

            {message.topicTag ? (
              <span className="font-mono text-[10.5px] text-mint-ink dark:text-calibrated-mint">
                {message.topicTag}
              </span>
            ) : null}

            <span className="font-mono text-[11px] tabular-nums text-ink-muted dark:text-muted-pewter">
              {formatSmartTime(message.occurredAt)}
            </span>

            {isHighlighted ? (
              <span className="inline-flex items-center gap-1 font-mono text-[10px] font-medium px-1.5 py-0.5 rounded bg-mint-ink/15 dark:bg-calibrated-mint/20 border border-mint-ink/30 dark:border-calibrated-mint/35 text-mint-ink dark:text-calibrated-mint">
                <LocateFixed className="w-2.5 h-2.5 shrink-0" strokeWidth={1.5} />
                <span>当前引用锚点</span>
              </span>
            ) : null}

            <button
              type="button"
              title="引用回复"
              onClick={() =>
                onSelectReply({ msgId: message.msgId, senderName: message.senderName })
              }
              className="opacity-0 group-hover/msg:opacity-100 p-1 rounded text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink hover:bg-paper-hover dark:hover:bg-graphite-hover transition-all cursor-pointer"
            >
              <CornerUpLeft className="w-3 h-3" strokeWidth={1.5} />
            </button>

            {message.isSocBug && onInvestigateSocBug ? (
              <button
                type="button"
                onClick={() => onInvestigateSocBug(message)}
                className="h-5 px-2 rounded bg-amber-ink/12 dark:bg-safety-amber/15 hover:bg-amber-ink/20 dark:hover:bg-safety-amber/25 border border-amber-ink/30 dark:border-safety-amber/30 text-amber-ink dark:text-safety-amber font-mono text-[10.5px] inline-flex items-center gap-1 transition-colors cursor-pointer"
              >
                <Wrench className="w-2.5 h-2.5" strokeWidth={1.5} />
                <span>交研发搭档排查</span>
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="flex items-center gap-2 w-full">
          <div
            className={`max-w-[82%] ${peerBubbleSurfaceClass} px-3.5 py-2.5 shadow-2xs flex flex-col gap-2 transition-shadow`}
          >
            {quoteBlock}

            {parsedCard ? (
              <FeishuCardView
                card={parsedCard}
                feishuDeepLink={feishuDeepLink}
                onOpenImage={onOpenImage}
              />
            ) : null}

            {cleanedText ? (
              <p className="text-[14px] leading-relaxed text-ink-body dark:text-on-surface whitespace-pre-wrap break-words">
                {renderChatInlineText(cleanedText)}
              </p>
            ) : null}

            {imagesBlock}
          </div>

          {isGroupedWithPrev ? (
            <button
              type="button"
              title="引用回复"
              onClick={() =>
                onSelectReply({ msgId: message.msgId, senderName: message.senderName })
              }
              className="opacity-0 group-hover/msg:opacity-100 p-1 rounded text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink hover:bg-paper-hover dark:hover:bg-graphite-hover transition-all cursor-pointer shrink-0"
            >
              <CornerUpLeft className="w-3 h-3" strokeWidth={1.5} />
            </button>
          ) : null}
        </div>

        {message.ghostAnnotation ? (
          <div className="mt-0.5 pl-2.5 border-l-2 border-mint-ink/70 dark:border-calibrated-mint/70 font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
            {message.ghostAnnotation}
          </div>
        ) : null}
      </div>
    </article>
  );
};

export default ChatBubbleItem;
