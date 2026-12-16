import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  BellOff,
  Check,
  ChevronRight,
  Copy,
  CornerDownRight,
  ExternalLink,
  Eye,
  FileCode2,
  GitBranch,
  Hash,
  Loader2,
  MessageSquare,
  Pencil,
  Quote,
  Send,
  ShieldAlert,
  Sparkles,
  Terminal,
  Wrench,
} from 'lucide-react';
import { UI_COPY } from '../data/mockData';
import type {
  ChiefCitationAnchor,
  ChiefCollisionItem,
  ChiefMessage,
  ChiefThreadCard,
} from '../types';
import type { PeekSessionTarget } from './CluePeekDrawer';
import {
  extractInlineImagesAndCleanText,
  ImageLightbox,
  InlineChatImage,
} from './ImageLightbox';
import { MemoryCitationCapsule } from './MemoryCitationCapsule';
import { TwinAvatar } from './TwinAvatar';

export interface ConversationMessageProps {
  readonly message: ChiefMessage;
  readonly twinName: string;
  readonly avatarUrl: string;
  readonly invertAvatarForTwin: boolean;
  readonly memoryFeedbackMap: Readonly<Record<string, string>>;
  readonly activePeekTarget?: PeekSessionTarget | null;
  readonly inspectorOpen?: boolean;
  readonly highlightedCardId?: string | null;
  readonly isStreaming?: boolean;
  readonly statusText?: string;
  readonly toolSteps?: readonly string[];
  readonly reasoningPreview?: string;
  readonly rawUnifiedDiff?: string;
  readonly onMemoryFeedback: (
    memoryId: string,
    feedback: 'wrong' | 'forget' | 'irrelevant',
    label: string,
  ) => void;
  readonly onOpenSessionPeek?: (target: PeekSessionTarget) => void;
  readonly onSynthesizeCardDecision?: (payload: {
    readonly messageId?: string;
    readonly cardId?: string;
    readonly clueId?: string;
    readonly sessionKey: string;
    readonly triggerMsgId: string;
    readonly decisionText: string;
  }) => Promise<{ readonly draftText: string; readonly card?: ChiefThreadCard }>;
  readonly onSendCardDraft?: (payload: {
    readonly messageId?: string;
    readonly card: ChiefThreadCard;
    readonly draftText: string;
    readonly forceAfterCollision?: boolean;
  }) => Promise<{
    readonly ok: boolean;
    readonly collision?: boolean;
    readonly collisionMessages?: readonly ChiefCollisionItem[];
  }>;
  readonly onArchiveCard?: (card: ChiefThreadCard) => Promise<void> | void;
  readonly onInvestigateCardCode?: (card: ChiefThreadCard) => void;
  readonly onMuteCardSession?: (sessionKey: string) => Promise<void> | void;
  readonly onSelectProactiveOption?: (commandText: string) => void;
}

function formatMsgTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function shortenUrlDisplay(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.includes('meego.feishu.cn')) {
      const seg = parsed.pathname.split('/').filter(Boolean).pop() ?? '工单';
      return `Meego · ${seg.slice(0, 14)}`;
    }
    const shortPath =
      parsed.pathname.length > 28
        ? `${parsed.pathname.slice(0, 26)}...`
        : parsed.pathname;
    return `${parsed.hostname}${shortPath === '/' ? '' : shortPath}`;
  } catch {
    return url.slice(0, 42);
  }
}

function cleanSourceLabel(raw: string): string {
  return raw
    .replace(/^[\u2197\u2192·#\s]+/, '')
    .replace(/[\s\u2197\u2192]+$/, '')
    .trim() || raw;
}

function extractTitleFromLabel(label: string): string {
  const idx = label.indexOf(' · ');
  return idx > 0 ? label.slice(0, idx).trim() : label;
}

function parseSessionHref(rawHref: string): {
  readonly sessionKey: string;
  readonly msgId?: string;
} {
  const qIdx = rawHref.indexOf('?');
  const rawPath = qIdx >= 0 ? rawHref.slice(0, qIdx) : rawHref;
  const queryStr = qIdx >= 0 ? rawHref.slice(qIdx + 1) : '';
  let decodedPath = rawPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    // keep rawPath
  }
  const sessionKey =
    decodedPath.startsWith('lark:') ||
    decodedPath.startsWith('chat:') ||
    decodedPath.startsWith('p2p:')
      ? decodedPath
      : `lark:${decodedPath}`;
  let msgId: string | undefined;
  if (queryStr) {
    const params = new URLSearchParams(queryStr);
    const m = params.get('msgId')?.trim();
    if (m) msgId = m;
  }
  return { sessionKey, msgId };
}

interface InlineCitationCapsuleProps {
  readonly sessionKey: string;
  readonly msgId?: string;
  readonly label: string;
  readonly anchor?: ChiefCitationAnchor;
  readonly isActivePeek: boolean;
  readonly onOpenSessionPeek?: (target: PeekSessionTarget) => void;
}

const InlineCitationCapsule: React.FC<InlineCitationCapsuleProps> = ({
  sessionKey,
  msgId,
  label,
  anchor,
  isActivePeek,
  onOpenSessionPeek,
}) => {
  const resolvedMsgId = msgId ?? anchor?.msgId;
  const resolvedTitle = anchor?.sessionTitle || extractTitleFromLabel(label);
  const isDm = anchor?.tag === 'dm' || sessionKey.startsWith('p2p:');
  const Icon = isDm ? MessageSquare : Hash;

  return (
    <span className="group/cite relative inline-flex align-baseline mx-0.5">
      <button
        type="button"
        onClick={() =>
          onOpenSessionPeek?.({
            sessionKey,
            title: resolvedTitle,
            anchorMsgId: resolvedMsgId,
            quoteSnapshot: anchor?.quoteSnapshot,
            anchorSenderName: anchor?.senderName,
            anchorOccurredAt: anchor?.occurredAt,
          })
        }
        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-mono tabular-nums text-[11px] font-normal transition-all cursor-pointer ${
          isActivePeek
            ? 'bg-mint-ink/15 dark:bg-calibrated-mint/18 text-mint-ink dark:text-calibrated-mint ring-1 ring-mint-ink dark:ring-calibrated-mint'
            : 'bg-paper-hover dark:bg-graphite-hover hover:bg-mint-ink/12 dark:hover:bg-calibrated-mint/15 border border-hairline-light dark:border-white/8 hover:border-mint-ink/35 dark:hover:border-calibrated-mint/35 text-mint-ink dark:text-calibrated-mint'
        }`}
      >
        <Icon className="w-3 h-3 shrink-0" strokeWidth={1.5} />
        <span className="truncate max-w-52">{label}</span>
        <ArrowUpRight className="w-3 h-3 shrink-0" strokeWidth={1.5} />
        {isActivePeek ? (
          <span className="ml-0.5 px-1 py-0.2 rounded bg-mint-ink/20 dark:bg-calibrated-mint/25 font-mono text-[9.5px] font-semibold">
            速览已激活
          </span>
        ) : null}
      </button>

      {anchor && anchor.quoteSnapshot ? (
        <span
          role="tooltip"
          className="pointer-events-none opacity-0 group-hover/cite:opacity-100 transition-opacity duration-150 absolute left-0 bottom-full mb-1.5 z-40 w-80 max-w-[82vw] rounded-lg bg-paper-pill dark:bg-frosted-carbon border border-hairline-light dark:border-white/12 p-2.5 shadow-xl text-left font-sans normal-case block"
        >
          <span className="flex items-start gap-2">
            <Quote
              className="w-3.5 h-3.5 text-mint-ink dark:text-calibrated-mint shrink-0 mt-0.5"
              strokeWidth={1.5}
            />
            <span className="flex flex-col gap-1 min-w-0">
              <span className="text-[11.5px] leading-relaxed text-ink-strong dark:text-chalk-ink break-words">
                <span className="font-mono tabular-nums font-medium text-mint-ink dark:text-calibrated-mint">
                  {anchor.senderName} · {formatMsgTime(anchor.occurredAt)}
                </span>{' '}
                —「{anchor.quoteSnapshot}」
              </span>
              <span className="font-mono text-[10px] text-ink-muted dark:text-muted-pewter inline-flex items-center gap-1">
                <Eye
                  className="w-3 h-3 text-mint-ink dark:text-calibrated-mint shrink-0"
                  strokeWidth={1.5}
                />
                <span>点击右侧高亮原消息</span>
              </span>
            </span>
          </span>
        </span>
      ) : null}
    </span>
  );
};

interface InlineRenderContext {
  readonly citations?: readonly ChiefCitationAnchor[];
  readonly activePeekTarget?: PeekSessionTarget | null;
  readonly inspectorOpen?: boolean;
  readonly onOpenSessionPeek?: (target: PeekSessionTarget) => void;
}

function findCitationAnchor(
  citations: readonly ChiefCitationAnchor[] | undefined,
  sessionKey: string,
  msgId?: string,
): ChiefCitationAnchor | undefined {
  if (!citations || citations.length === 0) return undefined;
  if (msgId) {
    const byMsg = citations.find((c) => c.msgId === msgId);
    if (byMsg) return byMsg;
  }
  return citations.find((c) => c.sessionKey === sessionKey);
}

function renderInlineNodes(
  text: string,
  ctx: InlineRenderContext,
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe =
    /(`[^`\n]+`|\[([^\]]+)\]\(session:\/\/([^)\s]+)\)|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*\n]+)\*\*|https?:\/\/[^\s<>()]+)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null = null;
  let keySeq = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index));
    }
    const full = match[0];
    if (full.startsWith('`') && full.endsWith('`')) {
      nodes.push(
        <code
          key={`ic_${keySeq++}`}
          className="px-1.5 py-0.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 font-mono text-[12.5px] text-ink-strong dark:text-chalk-ink"
        >
          {full.slice(1, -1)}
        </code>,
      );
    } else if (match[2] && match[3]) {
      const { sessionKey, msgId } = parseSessionHref(match[3]);
      const label = cleanSourceLabel(match[2]);
      const anchor = findCitationAnchor(ctx.citations, sessionKey, msgId);
      const effectiveMsgId = msgId ?? anchor?.msgId;
      const isActivePeek = Boolean(
        ctx.inspectorOpen &&
          ctx.activePeekTarget &&
          ctx.activePeekTarget.sessionKey === sessionKey &&
          (!effectiveMsgId ||
            !ctx.activePeekTarget.anchorMsgId ||
            ctx.activePeekTarget.anchorMsgId === effectiveMsgId),
      );
      nodes.push(
        <InlineCitationCapsule
          key={`sref_${keySeq++}`}
          sessionKey={sessionKey}
          msgId={effectiveMsgId}
          label={label}
          anchor={anchor}
          isActivePeek={isActivePeek}
          onOpenSessionPeek={ctx.onOpenSessionPeek}
        />,
      );
    } else if (match[4] && match[5]) {
      const label = match[4] === match[5] ? shortenUrlDisplay(match[5]) : match[4];
      nodes.push(
        <a
          key={`lnk_${keySeq++}`}
          href={match[5]}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-0.5 text-mint-ink dark:text-calibrated-mint hover:underline underline-offset-2 break-all"
        >
          <span>{label}</span>
          <ExternalLink className="w-3 h-3 shrink-0 inline" strokeWidth={1.5} />
        </a>,
      );
    } else if (match[6]) {
      nodes.push(
        <strong
          key={`b_${keySeq++}`}
          className="font-semibold text-ink-strong dark:text-chalk-ink"
        >
          {renderInlineNodes(match[6], ctx)}
        </strong>,
      );
    } else if (full.startsWith('http://') || full.startsWith('https://')) {
      nodes.push(
        <a
          key={`url_${keySeq++}`}
          href={full}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-paper-hover/80 dark:bg-white/6 border border-hairline-light dark:border-white/10 font-mono text-[11.5px] text-mint-ink dark:text-calibrated-mint hover:underline underline-offset-2 align-baseline"
        >
          <span>{shortenUrlDisplay(full)}</span>
          <ExternalLink className="w-3 h-3 shrink-0 inline" strokeWidth={1.5} />
        </a>,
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

interface CodeFenceBlockProps {
  readonly lang: string;
  readonly code: string;
}

const CodeFenceBlock: React.FC<CodeFenceBlockProps> = ({ lang, code }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="my-1.5 rounded-lg border border-hairline-light dark:border-white/8 bg-paper-well dark:bg-surface-lowest overflow-hidden">
      <div className="px-3 py-1.5 flex items-center justify-between bg-paper-hover/70 dark:bg-white/4 border-b border-hairline-light dark:border-white/6 font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
        <span>{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 hover:text-ink-strong dark:hover:text-chalk-ink transition-colors cursor-pointer"
        >
          {copied ? (
            <>
              <Check className="w-3 h-3 text-mint-ink dark:text-calibrated-mint" strokeWidth={1.5} />
              <span>已复制</span>
            </>
          ) : (
            <>
              <Copy className="w-3 h-3" strokeWidth={1.5} />
              <span>复制</span>
            </>
          )}
        </button>
      </div>
      <pre className="p-3 overflow-x-auto font-mono text-[12px] leading-relaxed text-ink-strong dark:text-chalk-ink">
        <code>{code}</code>
      </pre>
    </div>
  );
};

interface RichMarkdownProps {
  readonly content: string;
  readonly showStreamCaret?: boolean;
  readonly inlineContext: InlineRenderContext;
  readonly onZoomImage: (src: string, alt?: string) => void;
}

const RichMarkdown: React.FC<RichMarkdownProps> = ({
  content,
  showStreamCaret = false,
  inlineContext,
  onZoomImage,
}) => {
  const { cleanedText, images } = extractInlineImagesAndCleanText(content);
  const segments = cleanedText.split(/(```[\s\S]*?```)/g);
  const blocks: React.ReactNode[] = [];

  segments.forEach((seg, segIdx) => {
    const isLastSeg = segIdx === segments.length - 1;
    if (seg.startsWith('```') && seg.endsWith('```')) {
      const firstNewline = seg.indexOf('\n');
      const lang = firstNewline > 3 ? seg.slice(3, firstNewline).trim() : '';
      const code =
        firstNewline >= 0
          ? seg.slice(firstNewline + 1, -3).replace(/\n$/, '')
          : seg.slice(3, -3);
      blocks.push(<CodeFenceBlock key={`fence_${segIdx}`} lang={lang} code={code} />);
      return;
    }

    const lines = seg.split('\n');
    let ulBuffer: string[] = [];
    let orderedSeq = 0;

    const flushUl = (keySuffix: string) => {
      if (ulBuffer.length === 0) return;
      const items = [...ulBuffer];
      ulBuffer = [];
      blocks.push(
        <ul
          key={`ul_${segIdx}_${keySuffix}`}
          className={`flex flex-col gap-1 my-0.5 text-[13.5px] leading-relaxed text-ink-body dark:text-on-surface list-disc ${
            orderedSeq > 0 ? 'pl-9' : 'pl-5'
          }`}
        >
          {items.map((item, idx) => (
            <li key={`li_${idx}`} className="pl-0.5">
              {renderInlineNodes(item, inlineContext)}
            </li>
          ))}
        </ul>,
      );
    };

    lines.forEach((rawLine, lineIdx) => {
      const trimmed = rawLine.trim();
      const isVeryLastLine = isLastSeg && lineIdx === lines.length - 1;

      if (!trimmed) {
        flushUl(`blank_${lineIdx}`);
        return;
      }

      const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
      if (headingMatch) {
        flushUl(`h_${lineIdx}`);
        orderedSeq = 0;
        blocks.push(
          <h3
            key={`h_${segIdx}_${lineIdx}`}
            className="text-[14.5px] font-semibold tracking-tight text-ink-strong dark:text-chalk-ink pt-2 pb-0.5 border-b border-hairline-light/60 dark:border-white/6"
          >
            {renderInlineNodes(headingMatch[2]!, inlineContext)}
            {showStreamCaret && isVeryLastLine ? <span className="stream-caret" /> : null}
          </h3>,
        );
        return;
      }

      const sectionBannerMatch = trimmed.match(
        /^(?:\*\*)?(P[0-3]\s*[|｜:：·-]\s*.+?)(?:\*\*)?$/,
      );
      if (sectionBannerMatch) {
        flushUl(`sec_${lineIdx}`);
        orderedSeq = 0;
        blocks.push(
          <div
            key={`sec_${segIdx}_${lineIdx}`}
            className="pt-2 pb-0.5 flex items-center gap-2 text-[13px] font-semibold tracking-tight text-ink-strong dark:text-chalk-ink border-b border-hairline-light/60 dark:border-white/6"
          >
            {renderInlineNodes(sectionBannerMatch[1]!, inlineContext)}
            {showStreamCaret && isVeryLastLine ? <span className="stream-caret" /> : null}
          </div>,
        );
        return;
      }

      const ulMatch = trimmed.match(/^[-*•]\s+(.+)$/);
      if (ulMatch) {
        ulBuffer.push(ulMatch[1]!);
        if (isVeryLastLine) flushUl(`end_${lineIdx}`);
        return;
      }

      const olMatch = trimmed.match(/^(\d+)[.)、]\s+(.+)$/);
      if (olMatch) {
        flushUl(`pre_ol_${lineIdx}`);
        const parsedNum = Number(olMatch[1]);
        orderedSeq = parsedNum > orderedSeq ? parsedNum : orderedSeq + 1;
        blocks.push(
          <div
            key={`ol_${segIdx}_${lineIdx}`}
            className="flex items-baseline gap-2 pt-1.5 text-[14px] leading-relaxed text-ink-strong dark:text-chalk-ink"
          >
            <span className="font-mono text-[12px] font-semibold tabular-nums text-mint-ink dark:text-calibrated-mint shrink-0 min-w-5">
              {orderedSeq}.
            </span>
            <div className="flex-1 min-w-0 font-medium break-words">
              {renderInlineNodes(olMatch[2]!, inlineContext)}
              {showStreamCaret && isVeryLastLine ? <span className="stream-caret" /> : null}
            </div>
          </div>,
        );
        return;
      }

      flushUl(`p_${lineIdx}`);
      if (/^\*\*[^*]{2,24}\*\*[:：]?$/.test(trimmed)) {
        orderedSeq = 0;
      }
      blocks.push(
        <p
          key={`p_${segIdx}_${lineIdx}`}
          className="text-[14px] leading-relaxed text-ink-body dark:text-on-surface break-words"
        >
          {renderInlineNodes(rawLine, inlineContext)}
          {showStreamCaret && isVeryLastLine ? <span className="stream-caret" /> : null}
        </p>,
      );
    });

    flushUl('tail');
  });

  if (blocks.length === 0 && images.length === 0 && showStreamCaret) {
    return (
      <p className="text-[14px] leading-relaxed text-ink-body dark:text-on-surface">
        <span className="stream-caret" />
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-1.5 w-full">
      {blocks}
      {images.length > 0 ? (
        <div className="flex flex-wrap gap-2 pt-0.5">
          {images.map((img) => (
            <InlineChatImage
              key={img.src}
              src={img.src}
              alt={img.alt}
              onZoom={onZoomImage}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
};

export interface ChiefThreadCardItemProps {
  readonly card: ChiefThreadCard;
  readonly messageId?: string;
  readonly isHighlighted?: boolean;
  readonly onOpenSessionPeek?: (target: PeekSessionTarget) => void;
  readonly onSynthesizeDecision?: (payload: {
    readonly messageId?: string;
    readonly cardId?: string;
    readonly clueId?: string;
    readonly sessionKey: string;
    readonly triggerMsgId: string;
    readonly decisionText: string;
  }) => Promise<{ readonly draftText: string; readonly card?: ChiefThreadCard }>;
  readonly onSendDraft?: (payload: {
    readonly messageId?: string;
    readonly card: ChiefThreadCard;
    readonly draftText: string;
    readonly forceAfterCollision?: boolean;
  }) => Promise<{
    readonly ok: boolean;
    readonly collision?: boolean;
    readonly collisionMessages?: readonly ChiefCollisionItem[];
  }>;
  readonly onArchiveCard?: (card: ChiefThreadCard) => Promise<void> | void;
  readonly onInvestigateCode?: (card: ChiefThreadCard) => void;
  readonly onMuteSession?: (sessionKey: string) => Promise<void> | void;
}

export const ChiefThreadCardItem: React.FC<ChiefThreadCardItemProps> = ({
  card,
  messageId,
  isHighlighted = false,
  onOpenSessionPeek,
  onSynthesizeDecision,
  onSendDraft,
  onArchiveCard,
  onInvestigateCode,
  onMuteSession,
}) => {
  const [isEditing, setIsEditing] = useState(false);
  const [editingAfterCollision, setEditingAfterCollision] = useState(false);
  const [draftBuffer, setDraftBuffer] = useState(card.draftText ?? '');
  const [customDecision, setCustomDecision] = useState('');
  const [isSynthesizing, setIsSynthesizing] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [isArchiving, setIsArchiving] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (card.draftText !== undefined && !isEditing && !editingAfterCollision) {
      setDraftBuffer(card.draftText);
    }
  }, [card.draftText, editingAfterCollision, isEditing]);

  useEffect(() => {
    if (card.state !== 'collision_paused') {
      setEditingAfterCollision(false);
    }
  }, [card.state]);

  const focusDraftTextarea = () => {
    window.setTimeout(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        const len = el.value.length;
        el.setSelectionRange(len, len);
      }
    }, 10);
  };

  const handleOpenPeek = () => {
    onOpenSessionPeek?.({
      sessionKey: card.sessionKey,
      title: card.sessionTitle,
      clueId: card.clueId,
      anchorMsgId: card.triggerMsgId,
      quoteSnapshot: card.triggerQuoteSnapshot,
      anchorSenderName: card.triggerSenderName,
      anchorOccurredAt: card.triggerOccurredAt,
    });
  };

  const handleSynthesize = async (rawDecision: string) => {
    const decisionText = rawDecision.trim();
    if (!decisionText || !onSynthesizeDecision || isSynthesizing) return;
    setIsSynthesizing(true);
    try {
      const combined =
        customDecision.trim() && rawDecision !== customDecision
          ? `${decisionText}（${customDecision.trim()}）`
          : decisionText;
      const res = await onSynthesizeDecision({
        messageId,
        cardId: card.id,
        clueId: card.clueId,
        sessionKey: card.sessionKey,
        triggerMsgId: card.triggerMsgId,
        decisionText: combined,
      });
      setDraftBuffer(res.draftText);
      setCustomDecision('');
      setIsEditing(true);
      focusDraftTextarea();
    } finally {
      setIsSynthesizing(false);
    }
  };

  const activeEditorOpen = isEditing || editingAfterCollision;
  const effectiveDraft = activeEditorOpen
    ? draftBuffer
    : draftBuffer || card.draftText || '';

  const handleSend = async (forceAfterCollision = false) => {
    const rawDraft = activeEditorOpen
      ? draftBuffer
      : draftBuffer || card.draftText || '';
    const finalDraft = rawDraft.trim();
    if (!finalDraft || !onSendDraft || isSending) return;
    setIsSending(true);
    try {
      const res = await onSendDraft({
        messageId,
        card,
        draftText: finalDraft,
        forceAfterCollision,
      });
      if (res.ok && !res.collision) {
        setIsEditing(false);
        setEditingAfterCollision(false);
      } else if (res.collision) {
        setIsEditing(false);
        setEditingAfterCollision(false);
      }
    } finally {
      setIsSending(false);
    }
  };

  const handleArchive = async () => {
    if (!onArchiveCard || isArchiving) return;
    setIsArchiving(true);
    try {
      await onArchiveCard(card);
    } finally {
      setIsArchiving(false);
    }
  };

  const shortTriggerId = card.triggerMsgId.slice(-8);
  const highlightRing = isHighlighted
    ? 'ring-1 ring-mint-ink/60 dark:ring-calibrated-mint/60'
    : '';

  if (card.state === 'sent' || card.state === 'archived') {
    return (
      <div
        data-thread-card-id={card.id}
        data-thread-card-clue-id={card.clueId ?? ''}
        data-thread-card-session={card.sessionKey}
        className="max-w-[90%] w-full rounded-xl rounded-l-sm border-l-2 border-l-mint-ink dark:border-l-calibrated-mint bg-paper-pill/70 dark:bg-slate-pill/70 border border-hairline-light dark:border-white/7 px-3.5 py-2 flex items-center justify-between gap-2 opacity-80"
      >
        <div className="flex items-center gap-1.5 min-w-0 font-mono tabular-nums text-[11px]">
          <Check
            className="w-3.5 h-3.5 text-mint-ink dark:text-calibrated-mint shrink-0"
            strokeWidth={1.5}
          />
          <span className="text-ink-strong dark:text-chalk-ink font-medium truncate">
            {card.state === 'sent'
              ? `已发至：${card.sessionTitle}`
              : `已归档：${card.sessionTitle}`}
          </span>
          <span className="text-ink-muted dark:text-muted-pewter shrink-0">
            #{shortTriggerId}
          </span>
          {card.state === 'sent' && card.draftText ? (
            <span className="text-ink-muted dark:text-muted-pewter truncate hidden sm:inline">
              ·「{card.draftText}」
            </span>
          ) : null}
        </div>

        <button
          type="button"
          onClick={handleOpenPeek}
          className="font-mono text-[10.5px] text-mint-ink dark:text-calibrated-mint hover:underline shrink-0 cursor-pointer"
        >
          查看原现场
        </button>
      </div>
    );
  }

  return (
    <section
      data-thread-card-id={card.id}
      data-thread-card-clue-id={card.clueId ?? ''}
      data-thread-card-session={card.sessionKey}
      className={`max-w-[90%] w-full rounded-xl rounded-l-sm border-l-2 border-l-mint-ink dark:border-l-calibrated-mint bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/8 px-3.5 py-3 flex flex-col gap-2.5 transition-all ${highlightRing}`}
    >
      {/* Card Header: Strictly Scoped to Single Session & Trigger Message */}
      <div className="flex items-center justify-between flex-wrap gap-2 font-mono tabular-nums text-[11px]">
        <div className="flex items-center gap-1.5 min-w-0">
          <CornerDownRight
            className="w-3.5 h-3.5 text-mint-ink dark:text-calibrated-mint shrink-0"
            strokeWidth={1.5}
          />
          <span className="text-ink-muted dark:text-muted-pewter shrink-0">发至：</span>
          <button
            type="button"
            onClick={handleOpenPeek}
            title="点击右侧高亮查看触发原消息"
            className="font-sans text-[12.5px] font-medium text-ink-strong dark:text-chalk-ink hover:text-mint-ink dark:hover:text-calibrated-mint truncate cursor-pointer"
          >
            {card.sessionTitle}
          </button>
          <span className="text-ink-muted/75 dark:text-muted-pewter/75 shrink-0">
            #{shortTriggerId}
          </span>
        </div>

        <span className="px-1.5 py-0.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/7 text-[10px] text-ink-muted dark:text-muted-pewter shrink-0">
          {card.basisLabel || '单会话闭环'}
        </span>
      </div>

      {/* State 1: draft_ready */}
      {card.state === 'draft_ready' ? (
        <>
          {card.selectedDecision ? (
            <div className="flex items-center gap-1.5 font-mono text-[10.5px] text-mint-ink dark:text-calibrated-mint">
              <Check className="w-3 h-3 shrink-0" strokeWidth={1.5} />
              <span className="truncate">
                已按你的确认「{card.selectedDecision}」生成预览草稿，请确认后发出
              </span>
            </div>
          ) : null}

          <div className="rounded-lg bg-paper-canvas/85 dark:bg-obsidian-canvas/70 border border-hairline-light dark:border-white/7 p-2.5 flex flex-col gap-1.5">
            {isEditing ? (
              <textarea
                ref={textareaRef}
                rows={2}
                value={draftBuffer}
                onChange={(e) => setDraftBuffer(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    if (!draftBuffer.trim()) return;
                    void handleSend(false);
                  } else if (e.key === 'Escape') {
                    e.stopPropagation();
                    setIsEditing(false);
                    setDraftBuffer(card.draftText ?? '');
                  }
                }}
                placeholder="编辑即将发往本会话的回复内容..."
                className="w-full bg-transparent text-[13px] leading-relaxed text-ink-strong dark:text-chalk-ink placeholder:text-ink-muted dark:placeholder:text-muted-pewter focus:outline-none resize-none"
              />
            ) : (
              <p
                onClick={() => {
                  setIsEditing(true);
                  focusDraftTextarea();
                }}
                title="点击可直接修改草稿"
                className="text-[13px] leading-relaxed text-ink-strong dark:text-chalk-ink whitespace-pre-wrap break-words cursor-text"
              >
                「{effectiveDraft}」
              </p>
            )}

            <div className="flex items-center justify-end gap-1.5 font-mono tabular-nums text-[10px] text-ink-muted dark:text-muted-pewter">
              <span>{isEditing ? '编辑态 · Esc 取消' : '点击可改稿'}</span>
              <span>·</span>
              <span className="text-mint-ink dark:text-calibrated-mint font-medium">
                {effectiveDraft.trim().length} 字
              </span>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 flex-wrap pt-0.5">
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                disabled={isSending || !effectiveDraft.trim()}
                onClick={() => {
                  void handleSend(false);
                }}
                className="h-7 px-3 rounded-md bg-mint-ink dark:bg-calibrated-mint hover:opacity-90 text-paper-canvas dark:text-obsidian-canvas text-[12px] font-semibold inline-flex items-center gap-1.5 active:-translate-y-px transition-all cursor-pointer disabled:opacity-50"
              >
                <Send className="w-3 h-3" strokeWidth={1.5} />
                <span>{isSending ? '核验发送中' : '发出'}</span>
                <kbd className="font-mono tabular-nums text-[10px] opacity-80">⌘↵</kbd>
              </button>

              <button
                type="button"
                onClick={() => {
                  if (isEditing) {
                    setIsEditing(false);
                  } else {
                    setIsEditing(true);
                    focusDraftTextarea();
                  }
                }}
                className="h-7 px-2.5 rounded-md bg-paper-hover dark:bg-graphite-hover hover:bg-paper-well dark:hover:bg-surface-high border border-hairline-light dark:border-white/8 text-[12px] text-ink-strong dark:text-chalk-ink inline-flex items-center gap-1 transition-colors cursor-pointer"
              >
                <Pencil className="w-3 h-3" strokeWidth={1.5} />
                <span>{isEditing ? '完成预览' : '改稿'}</span>
              </button>
            </div>

            <div className="flex items-center gap-1.5 flex-wrap">
              {card.canInvestigateCode && onInvestigateCode ? (
                <button
                  type="button"
                  onClick={() => onInvestigateCode(card)}
                  className="h-7 px-2.5 rounded-md bg-paper-hover/70 dark:bg-graphite-hover/70 hover:bg-paper-hover dark:hover:bg-graphite-hover border border-hairline-light dark:border-white/8 text-[12px] text-ink-body dark:text-on-surface hover:text-ink-strong dark:hover:text-chalk-ink inline-flex items-center gap-1 transition-colors cursor-pointer"
                >
                  <Terminal className="w-3 h-3 text-mint-ink dark:text-calibrated-mint" strokeWidth={1.5} />
                  <span>交研发搭档查根因</span>
                </button>
              ) : null}

              {onArchiveCard ? (
                <button
                  type="button"
                  disabled={isArchiving}
                  onClick={() => {
                    void handleArchive();
                  }}
                  className="h-7 px-2 rounded-md text-[12px] text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink hover:bg-paper-hover dark:hover:bg-graphite-hover transition-colors cursor-pointer disabled:opacity-50"
                >
                  归档
                </button>
              ) : null}
            </div>
          </div>
        </>
      ) : null}

      {/* State 2: needs_decision (Q8 Two-Step Authorization) */}
      {card.state === 'needs_decision' ? (
        <>
          <div className="flex items-center justify-between gap-2 text-[12px]">
            <span className="inline-flex items-center gap-1.5 font-medium text-ink-strong dark:text-chalk-ink">
              <GitBranch
                className="w-3.5 h-3.5 text-amber-ink dark:text-safety-amber shrink-0"
                strokeWidth={1.5}
              />
              <span>
                {card.decisionPrompt || '需要你确认确认（点选后生成预览草稿，确认再发）：'}
              </span>
            </span>
            <span className="font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter shrink-0">
              {card.chatType === 'p2p' ? '私聊会话' : '群聊会话'}
            </span>
          </div>

          {card.decisionOptions && card.decisionOptions.length > 0 ? (
            <div className="flex items-center gap-2 flex-wrap">
              {card.decisionOptions.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  disabled={isSynthesizing}
                  onClick={() => {
                    void handleSynthesize(opt);
                  }}
                  className="h-7 px-3 rounded-lg bg-paper-hover dark:bg-graphite-hover hover:bg-mint-ink/12 dark:hover:bg-calibrated-mint/15 border border-hairline-light dark:border-white/8 hover:border-mint-ink/40 dark:hover:border-calibrated-mint/40 text-[12px] font-medium text-ink-strong dark:text-chalk-ink hover:text-mint-ink dark:hover:text-calibrated-mint inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
                >
                  {isSynthesizing ? (
                    <Loader2 className="w-3 h-3 animate-spin" strokeWidth={1.5} />
                  ) : (
                    <Check
                      className="w-3 h-3 text-mint-ink dark:text-calibrated-mint"
                      strokeWidth={1.5}
                    />
                  )}
                  <span>{opt}</span>
                </button>
              ))}
            </div>
          ) : null}

          <div className="flex items-center gap-2">
            <input
              type="text"
              value={customDecision}
              disabled={isSynthesizing}
              onChange={(e) => setCustomDecision(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229 &&
                  customDecision.trim()
                ) {
                  e.preventDefault();
                  void handleSynthesize(customDecision);
                }
              }}
              placeholder="输入自定义确认结论或补充叮嘱，按 Enter 生成预览草稿..."
              className="flex-1 h-8 px-2.5 rounded-lg bg-paper-canvas/85 dark:bg-obsidian-canvas/70 border border-hairline-light dark:border-white/8 text-[12.5px] text-ink-strong dark:text-chalk-ink placeholder:text-ink-muted/75 dark:placeholder:text-muted-pewter/75 focus:outline-none focus:border-mint-ink/40 dark:focus:border-calibrated-mint/40"
            />
            {customDecision.trim() ? (
              <button
                type="button"
                disabled={isSynthesizing}
                onClick={() => {
                  void handleSynthesize(customDecision);
                }}
                className="h-8 px-2.5 rounded-lg bg-mint-ink/15 dark:bg-calibrated-mint/18 border border-mint-ink/35 dark:border-calibrated-mint/35 font-mono text-[11px] text-mint-ink dark:text-calibrated-mint font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 shrink-0"
              >
                {isSynthesizing ? (
                  <Loader2 className="w-3 h-3 animate-spin" strokeWidth={1.5} />
                ) : null}
                <span>生成草稿</span>
              </button>
            ) : null}
          </div>

          <div className="flex items-center justify-end gap-1.5 pt-0.5">
            {card.canInvestigateCode && onInvestigateCode ? (
              <button
                type="button"
                onClick={() => onInvestigateCode(card)}
                className="h-7 px-2.5 rounded-md bg-paper-hover/70 dark:bg-graphite-hover/70 hover:bg-paper-hover dark:hover:bg-graphite-hover border border-hairline-light dark:border-white/8 text-[12px] text-ink-body dark:text-on-surface inline-flex items-center gap-1 transition-colors cursor-pointer"
              >
                <Terminal className="w-3 h-3 text-mint-ink dark:text-calibrated-mint" strokeWidth={1.5} />
                <span>交研发搭档查根因</span>
              </button>
            ) : null}

            {onArchiveCard ? (
              <button
                type="button"
                disabled={isArchiving}
                onClick={() => {
                  void handleArchive();
                }}
                className="h-7 px-2 rounded-md text-[12px] text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink hover:bg-paper-hover dark:hover:bg-graphite-hover transition-colors cursor-pointer disabled:opacity-50"
              >
                归档
              </button>
            ) : null}
          </div>
        </>
      ) : null}

      {/* State 3: collision_paused (Q8 Pre-Send Collision Guard) */}
      {card.state === 'collision_paused' ? (
        <div className="rounded-lg bg-amber-ink/10 dark:bg-safety-amber/12 border border-amber-ink/35 dark:border-safety-amber/40 p-3 flex flex-col gap-2.5">
          <div className="flex items-start gap-2">
            <ShieldAlert
              className="w-4 h-4 text-amber-ink dark:text-safety-amber shrink-0 mt-0.5"
              strokeWidth={1.5}
            />
            <div className="flex flex-col gap-1 min-w-0 flex-1">
              <span className="text-[12.5px] font-medium text-amber-ink dark:text-safety-amber">
                发前实时复核拦截：检测到会话刚新增消息
              </span>
              <div className="flex flex-col gap-1 text-[12px] leading-relaxed text-ink-body dark:text-on-surface">
                {(card.collisionMessages ?? []).map((m) => (
                  <div key={m.msgId} className="break-words">
                    「
                    <span className="font-medium text-ink-strong dark:text-chalk-ink">
                      {m.senderName}：{m.text}
                    </span>
                    」
                    {m.occurredAt ? (
                      <span className="ml-1.5 font-mono tabular-nums text-[10.5px] text-ink-muted dark:text-muted-pewter">
                        {formatMsgTime(m.occurredAt)}
                      </span>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          </div>

          {editingAfterCollision ? (
            <div className="flex flex-col gap-2 pt-0.5">
              <textarea
                ref={textareaRef}
                rows={2}
                value={draftBuffer}
                onChange={(e) => setDraftBuffer(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    if (!draftBuffer.trim()) return;
                    void handleSend(true);
                  } else if (e.key === 'Escape') {
                    e.stopPropagation();
                    setEditingAfterCollision(false);
                  }
                }}
                className="w-full rounded-lg bg-paper-pill dark:bg-obsidian-canvas/85 border border-amber-ink/40 dark:border-safety-amber/45 p-2.5 text-[13px] leading-relaxed text-ink-strong dark:text-chalk-ink focus:outline-none resize-none"
              />
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditingAfterCollision(false)}
                  className="h-7 px-2.5 rounded-md text-[11.5px] text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={isSending || !draftBuffer.trim()}
                  onClick={() => {
                    void handleSend(true);
                  }}
                  className="h-7 px-3 rounded-md bg-mint-ink dark:bg-calibrated-mint hover:opacity-90 text-paper-canvas dark:text-obsidian-canvas text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Send className="w-3 h-3" strokeWidth={1.5} />
                  <span>{isSending ? '发送中' : '确认发出'}</span>
                  <kbd className="font-mono tabular-nums text-[10px] opacity-80">⌘↵</kbd>
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-end gap-2 pt-0.5">
              {onArchiveCard ? (
                <button
                  type="button"
                  disabled={isArchiving}
                  onClick={() => {
                    void handleArchive();
                  }}
                  className="h-7 px-2.5 rounded-md bg-transparent hover:bg-paper-hover dark:hover:bg-white/6 text-[11.5px] text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink transition-colors cursor-pointer disabled:opacity-50"
                >
                  直接归档
                </button>
              ) : null}

              <button
                type="button"
                onClick={() => {
                  setDraftBuffer(card.draftText ?? '');
                  setEditingAfterCollision(true);
                  focusDraftTextarea();
                }}
                className="h-7 px-3 rounded-md bg-amber-ink/18 dark:bg-safety-amber/20 hover:bg-amber-ink/26 dark:hover:bg-safety-amber/30 border border-amber-ink/50 dark:border-safety-amber/55 text-[11.5px] font-medium text-ink-strong dark:text-chalk-ink inline-flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <Pencil
                  className="w-3 h-3 text-amber-ink dark:text-safety-amber"
                  strokeWidth={1.5}
                />
                <span>按新进展改稿</span>
              </button>
            </div>
          )}
        </div>
      ) : null}

      {/* State 4: action_only (Zero Boilerplate Draft Box) */}
      {card.state === 'action_only' ? (
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <p className="text-[12.5px] text-ink-body dark:text-on-surface min-w-0 flex-1">
            {card.summary}
          </p>

          <div className="flex items-center gap-1.5 shrink-0">
            {card.canInvestigateCode && onInvestigateCode ? (
              <button
                type="button"
                onClick={() => onInvestigateCode(card)}
                className="h-7 px-2.5 rounded-md bg-amber-ink/12 dark:bg-safety-amber/15 hover:bg-amber-ink/20 dark:hover:bg-safety-amber/24 border border-amber-ink/30 dark:border-safety-amber/35 text-amber-ink dark:text-safety-amber text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <Terminal className="w-3 h-3" strokeWidth={1.5} />
                <span>交研发搭档查根因</span>
              </button>
            ) : null}

            {card.canMuteSession && onMuteSession ? (
              <button
                type="button"
                onClick={() => {
                  void onMuteSession(card.sessionKey);
                }}
                className="h-7 px-2.5 rounded-md bg-paper-hover dark:bg-graphite-hover hover:bg-vermilion-ink/10 dark:hover:bg-muted-vermilion/15 border border-hairline-light dark:border-white/8 text-[12px] text-ink-muted dark:text-muted-pewter hover:text-vermilion-ink dark:hover:text-muted-vermilion inline-flex items-center gap-1 transition-colors cursor-pointer"
              >
                <BellOff className="w-3 h-3" strokeWidth={1.5} />
                <span>静默通知号</span>
              </button>
            ) : null}

            {onArchiveCard ? (
              <button
                type="button"
                disabled={isArchiving}
                onClick={() => {
                  void handleArchive();
                }}
                className="h-7 px-2.5 rounded-md bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-[12px] text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink transition-colors cursor-pointer disabled:opacity-50"
              >
                归档
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
};

export const ConversationMessage: React.FC<ConversationMessageProps> = ({
  message,
  twinName,
  avatarUrl,
  invertAvatarForTwin,
  memoryFeedbackMap,
  activePeekTarget = null,
  inspectorOpen = false,
  highlightedCardId = null,
  isStreaming = false,
  statusText,
  toolSteps = [],
  reasoningPreview,
  rawUnifiedDiff,
  onMemoryFeedback,
  onOpenSessionPeek,
  onSynthesizeCardDecision,
  onSendCardDraft,
  onArchiveCard,
  onInvestigateCardCode,
  onMuteCardSession,
  onSelectProactiveOption,
}) => {
  const [showSteps, setShowSteps] = useState(false);
  const [selectedProactiveOptionId, setSelectedProactiveOptionId] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; alt?: string } | null>(null);

  const mergedToolSteps =
    message.toolSteps && message.toolSteps.length > 0
      ? message.toolSteps
      : toolSteps.map((s, idx) => ({
          id: `live_ts_${idx}`,
          toolName: 'tool',
          label: s,
          status: (isStreaming && idx === toolSteps.length - 1 ? 'running' : 'done') as
            | 'running'
            | 'done',
        }));
  const totalToolDurationMs = mergedToolSteps.reduce(
    (sum, s) => sum + ('durationMs' in s && typeof s.durationMs === 'number' ? s.durationMs : 0),
    0,
  );

  const openZoom = (src: string, alt?: string) => {
    setLightboxImage({ src, alt });
  };

  if (message.role === 'user') {
    const { cleanedText, images } = extractInlineImagesAndCleanText(message.content);
    return (
      <>
        <article
          data-msg-id={message.id}
          className="flex flex-col items-end gap-1.5 w-full msg-enter"
        >
          <div className="flex items-center gap-1.5 font-mono text-[11px] tabular-nums text-ink-muted dark:text-muted-pewter pr-1">
            <span className="text-mint-ink dark:text-calibrated-mint font-medium">你</span>
            <span>·</span>
            <span>{formatMsgTime(message.createdAt)}</span>
          </div>
          <div className="max-w-[82%] bg-mint-ink/12 dark:bg-calibrated-mint/14 border border-mint-ink/25 dark:border-calibrated-mint/25 rounded-2xl rounded-tr-xs px-3.5 py-2.5 shadow-2xs flex flex-col gap-2">
            {cleanedText ? (
              <p className="text-[14px] leading-relaxed text-ink-strong dark:text-chalk-ink whitespace-pre-wrap break-words">
                {cleanedText}
              </p>
            ) : null}
            {images.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {images.map((img) => (
                  <InlineChatImage
                    key={img.src}
                    src={img.src}
                    alt={img.alt}
                    onZoom={openZoom}
                  />
                ))}
              </div>
            ) : null}
          </div>
        </article>

        <ImageLightbox
          src={lightboxImage?.src ?? null}
          alt={lightboxImage?.alt}
          onClose={() => setLightboxImage(null)}
        />
      </>
    );
  }

  const displayName = message.authorLabel || twinName || UI_COPY.twinDefaultName;
  const hasContent = message.content.trim().length > 0;
  const hasInlineSessionLinks = message.content.includes('(session://');
  const unlinkedCitations =
    !hasInlineSessionLinks && message.citations && message.citations.length > 0
      ? message.citations
      : [];

  return (
    <>
      <article
        data-msg-id={message.id}
        className="flex flex-col items-start gap-1.5 w-full msg-enter"
      >
        <div className="flex items-center gap-2">
          <div className="relative flex items-center justify-center">
            {isStreaming ? (
              <span className="absolute inset-0 rounded-full border border-mint-ink dark:border-calibrated-mint avatar-thinking-ring pointer-events-none" />
            ) : null}
            <TwinAvatar
              avatarUrl={avatarUrl}
              invertNegative={invertAvatarForTwin}
              size="sm"
            />
          </div>
          <span className="text-[13px] font-medium text-ink-strong dark:text-chalk-ink">
            {displayName}
          </span>
          <span className="font-mono text-[11px] tabular-nums text-ink-muted dark:text-muted-pewter">
            {formatMsgTime(message.createdAt)}
          </span>
          {message.modelTag ? (
            <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter bg-paper-hover dark:bg-white/4 border border-hairline-light dark:border-white/7 px-1.5 py-0.5 rounded">
              {message.modelTag}
            </span>
          ) : null}
          {isStreaming ? (
            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-mint-ink dark:text-calibrated-mint">
              <Sparkles className="w-3 h-3 animate-pulse" strokeWidth={1.5} />
              <span>实时生成中</span>
            </span>
          ) : null}
        </div>

        <div className="pl-7 flex flex-col gap-2.5 w-full">
          {mergedToolSteps.length > 0 ? (
            <div className="flex flex-col gap-1">
              <button
                type="button"
                onClick={() => setShowSteps((prev) => !prev)}
                className="self-start inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7 font-mono tabular-nums text-[11px] text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink transition-colors cursor-pointer"
              >
                <Wrench className="w-3 h-3 text-mint-ink dark:text-calibrated-mint" strokeWidth={1.5} />
                <span>
                  {isStreaming
                    ? mergedToolSteps[mergedToolSteps.length - 1]?.label
                    : `已执行 ${mergedToolSteps.length} 步受控工具${
                        totalToolDurationMs > 0 ? ` · ${totalToolDurationMs}ms` : ''
                      }`}
                </span>
                <ChevronRight
                  className={`w-3 h-3 transition-transform ${showSteps ? 'rotate-90' : ''}`}
                  strokeWidth={1.5}
                />
              </button>

              {showSteps || isStreaming ? (
                <div className="pl-2.5 border-l border-mint-ink/30 dark:border-calibrated-mint/30 flex flex-col gap-1 font-mono tabular-nums text-[11px] text-ink-muted dark:text-muted-pewter">
                  {mergedToolSteps.map((step, idx) => (
                    <div
                      key={step.id}
                      style={{ animationDelay: `${idx * 45}ms` }}
                      className="tool-step-stagger inline-flex items-center gap-1.5"
                    >
                      {step.status === 'running' ? (
                        <Loader2
                          className="w-3 h-3 text-mint-ink dark:text-calibrated-mint animate-spin shrink-0"
                          strokeWidth={1.5}
                        />
                      ) : (
                        <Check
                          className="w-3 h-3 text-mint-ink dark:text-calibrated-mint shrink-0"
                          strokeWidth={1.5}
                        />
                      )}
                      <span className="text-ink-strong dark:text-chalk-ink">{step.label}</span>
                      {'durationMs' in step && typeof step.durationMs === 'number' ? (
                        <span className="text-[10px] opacity-75">({step.durationMs}ms)</span>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {isStreaming && !hasContent ? (
            <div className="inline-flex items-center gap-2.5 py-2 px-3.5 rounded-2xl rounded-tl-xs bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/8 self-start shadow-2xs">
              <span className="inline-flex items-center gap-1">
                <span className="w-1.5 h-1.5 rounded-full bg-mint-ink dark:bg-calibrated-mint thinking-dot" />
                <span className="w-1.5 h-1.5 rounded-full bg-mint-ink dark:bg-calibrated-mint thinking-dot thinking-dot-delay-1" />
                <span className="w-1.5 h-1.5 rounded-full bg-mint-ink dark:bg-calibrated-mint thinking-dot thinking-dot-delay-2" />
              </span>
              <span className="font-mono text-[11.5px] text-ink-muted dark:text-muted-pewter">
                {statusText || '正在梳理当前线索与上下文...'}
              </span>
            </div>
          ) : (
            <div className="max-w-[90%] rounded-2xl rounded-tl-xs bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/8 px-4 py-3 shadow-2xs self-start flex flex-col gap-2">
              <RichMarkdown
                content={message.content}
                showStreamCaret={isStreaming}
                inlineContext={{
                  citations: message.citations,
                  activePeekTarget,
                  inspectorOpen,
                  onOpenSessionPeek,
                }}
                onZoomImage={openZoom}
              />

              {unlinkedCitations.length > 0 ? (
                <div className="pt-1.5 border-t border-hairline-light/60 dark:border-white/6 flex flex-wrap items-center gap-1.5">
                  {unlinkedCitations.map((cite) => {
                    const isActivePeek = Boolean(
                      inspectorOpen &&
                        activePeekTarget &&
                        activePeekTarget.sessionKey === cite.sessionKey &&
                        (!activePeekTarget.anchorMsgId ||
                          activePeekTarget.anchorMsgId === cite.msgId),
                    );
                    return (
                      <InlineCitationCapsule
                        key={`${cite.sessionKey}_${cite.msgId}`}
                        sessionKey={cite.sessionKey}
                        msgId={cite.msgId}
                        label={`${cite.sessionTitle} · ${formatMsgTime(cite.occurredAt)}`}
                        anchor={cite}
                        isActivePeek={isActivePeek}
                        onOpenSessionPeek={onOpenSessionPeek}
                      />
                    );
                  })}
                </div>
              ) : null}
            </div>
          )}

          {/* Proactive Question Spotlight Card (Q6 Bidirectional Proactive Clarification) */}
          {!isStreaming && message.proactiveQuestion ? (
            <section className="max-w-[90%] w-full rounded-xl bg-paper-pill dark:bg-slate-pill border border-mint-ink/35 dark:border-calibrated-mint/35 px-3.5 py-3 flex flex-col gap-2.5 proactive-spotlight-card">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium text-mint-ink dark:text-calibrated-mint">
                  <Sparkles className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                  <span>分身主动向你确认边界</span>
                </span>
                {message.proactiveQuestion.sessionTitle && message.proactiveQuestion.sessionKey ? (
                  <button
                    type="button"
                    onClick={() =>
                      onOpenSessionPeek?.({
                        sessionKey: message.proactiveQuestion!.sessionKey!,
                        title: message.proactiveQuestion!.sessionTitle!,
                      })
                    }
                    className="inline-flex items-center gap-1 font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter hover:text-mint-ink dark:hover:text-calibrated-mint transition-colors cursor-pointer"
                  >
                    <span>{message.proactiveQuestion.sessionTitle}</span>
                    <ArrowUpRight className="w-3 h-3 shrink-0" strokeWidth={1.5} />
                  </button>
                ) : null}
              </div>

              <p className="text-[13px] leading-relaxed text-ink-strong dark:text-chalk-ink">
                {message.proactiveQuestion.prompt}
              </p>

              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                {message.proactiveQuestion.options.map((opt) => {
                  const chosen = selectedProactiveOptionId === opt.id;
                  const toneCls =
                    opt.tone === 'mint'
                      ? 'bg-mint-ink dark:bg-calibrated-mint text-paper-canvas dark:text-obsidian-canvas border-transparent font-medium'
                      : opt.tone === 'amber'
                        ? 'bg-amber-ink/14 dark:bg-safety-amber/18 border-amber-ink/35 dark:border-safety-amber/35 text-amber-ink dark:text-safety-amber font-medium'
                        : 'bg-paper-hover dark:bg-graphite-hover border-hairline-light dark:border-white/10 text-ink-strong dark:text-chalk-ink';
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={Boolean(selectedProactiveOptionId) && !chosen}
                      onClick={() => {
                        setSelectedProactiveOptionId(opt.id);
                        onSelectProactiveOption?.(opt.commandText);
                      }}
                      className={`h-7 px-3 rounded-lg border text-[12px] inline-flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-45 ${toneCls}`}
                    >
                      {chosen ? <Check className="w-3 h-3 shrink-0" strokeWidth={1.5} /> : null}
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* Strictly Single-Session Thread Cards (Q2 + Q4 + Q8) */}
          {!isStreaming && message.threadCards && message.threadCards.length > 0 ? (
            <div className="flex flex-col gap-2.5 w-full">
              {message.threadCards.map((card) => (
                <ChiefThreadCardItem
                  key={card.id}
                  card={card}
                  messageId={message.id}
                  isHighlighted={
                    highlightedCardId === card.id ||
                    (Boolean(card.clueId) && highlightedCardId === card.clueId)
                  }
                  onOpenSessionPeek={onOpenSessionPeek}
                  onSynthesizeDecision={onSynthesizeCardDecision}
                  onSendDraft={onSendCardDraft}
                  onArchiveCard={onArchiveCard}
                  onInvestigateCode={onInvestigateCardCode}
                  onMuteSession={onMuteCardSession}
                />
              ))}
            </div>
          ) : null}

          {isStreaming && reasoningPreview && !hasContent ? (
            <p className="font-mono text-[11px] text-ink-muted/80 dark:text-muted-pewter/80 line-clamp-2 pl-2 border-l border-hairline-light dark:border-white/10">
              {reasoningPreview}
            </p>
          ) : null}

          {message.ruleAppliedSummary ? (
            <div className="pl-2.5 border-l-2 border-mint-ink dark:border-calibrated-mint font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
              {message.ruleAppliedSummary}
            </div>
          ) : null}

          {message.usedMemories.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              {message.usedMemories.map((mem) => (
                <MemoryCitationCapsule
                  key={mem.id}
                  memory={mem}
                  markedLabel={memoryFeedbackMap[mem.id]}
                  onFeedback={onMemoryFeedback}
                />
              ))}
            </div>
          ) : null}

          {rawUnifiedDiff ? (
            <div className="border border-hairline-light dark:border-white/8 rounded-lg bg-paper-well dark:bg-surface-lowest overflow-hidden font-mono text-[11px] mt-0.5">
              <div className="flex items-center justify-between px-3 py-1.5 bg-paper-hover/70 dark:bg-white/3 border-b border-hairline-light dark:border-white/6 text-ink-muted dark:text-muted-pewter">
                <span className="inline-flex items-center gap-1.5 text-ink-strong dark:text-chalk-ink">
                  <FileCode2 className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                  <span>Git Worktree 实际变更补丁</span>
                </span>
              </div>
              <div className="p-3 flex flex-col gap-0.5 overflow-x-auto max-h-80 overflow-y-auto leading-relaxed">
                {rawUnifiedDiff
                  .split('\n')
                  .slice(0, 120)
                  .map((line, i) => {
                    const isAdd = line.startsWith('+') && !line.startsWith('+++');
                    const isDel = line.startsWith('-') && !line.startsWith('---');
                    const isHunk = line.startsWith('@@') || line.startsWith('diff --git');
                    const lineCls = isAdd
                      ? 'bg-mint-ink/10 dark:bg-calibrated-mint/15 text-mint-ink dark:text-calibrated-mint px-2 rounded-xs'
                      : isDel
                        ? 'bg-vermilion-ink/10 dark:bg-muted-vermilion/15 text-vermilion-ink dark:text-muted-vermilion px-2 rounded-xs'
                        : isHunk
                          ? 'text-ink-strong dark:text-chalk-ink font-medium pt-1'
                          : 'text-ink-muted dark:text-muted-pewter';
                    return (
                      <div key={`dl_${i}`} className={`whitespace-pre ${lineCls}`}>
                        {line}
                      </div>
                    );
                  })}
              </div>
            </div>
          ) : message.codeDiff ? (
            <div className="border border-hairline-light dark:border-white/8 rounded-lg bg-paper-well dark:bg-surface-lowest overflow-hidden font-mono text-[11px] mt-0.5">
              <div className="flex items-center justify-between px-3 py-1.5 bg-paper-hover/70 dark:bg-white/3 border-b border-hairline-light dark:border-white/6 text-ink-muted dark:text-muted-pewter">
                <span className="inline-flex items-center gap-1.5 text-ink-strong dark:text-chalk-ink truncate">
                  <FileCode2 className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                  <span className="truncate">{message.codeDiff.filePath}</span>
                </span>
                <span className="shrink-0">{message.codeDiff.hunkHeader}</span>
              </div>
              <div className="p-3 flex flex-col gap-1 overflow-x-auto leading-relaxed">
                <div className="text-ink-muted dark:text-muted-pewter whitespace-pre">
                  {message.codeDiff.contextComment}
                </div>
                <div className="bg-vermilion-ink/10 dark:bg-muted-vermilion/15 text-vermilion-ink dark:text-muted-vermilion px-2 py-0.5 rounded-xs border-l-2 border-vermilion-ink dark:border-muted-vermilion whitespace-pre">
                  {message.codeDiff.removedLine}
                </div>
                <div className="bg-mint-ink/10 dark:bg-calibrated-mint/15 text-mint-ink dark:text-calibrated-mint px-2 py-0.5 rounded-xs border-l-2 border-mint-ink dark:border-calibrated-mint whitespace-pre">
                  {message.codeDiff.addedLine}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </article>

      <ImageLightbox
        src={lightboxImage?.src ?? null}
        alt={lightboxImage?.alt}
        onClose={() => setLightboxImage(null)}
      />
    </>
  );
};

export default ConversationMessage;
