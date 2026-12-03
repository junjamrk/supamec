import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowUpRight,
  BellOff,
  Bug,
  Check,
  ExternalLink,
  Loader2,
  Send,
  Terminal,
  X,
} from 'lucide-react';
import { api } from '../api';
import type { ClueRecord, SessionTrackingViewData } from '../types';
import { ChatBubbleItem } from './ChatBubbleItem';
import { buildSocInvestigatePrompt } from './ClueTray';
import { ImageLightbox } from './ImageLightbox';
import { InlineDraftApproval } from './InlineDraftApproval';

export interface PeekSessionTarget {
  readonly sessionKey: string;
  readonly title?: string;
  readonly clueId?: string;
  readonly anchorMsgId?: string;
  readonly quoteSnapshot?: string;
  readonly anchorSenderName?: string;
  readonly anchorOccurredAt?: number;
}

export interface CluePeekDrawerProps {
  readonly clue?: ClueRecord | null;
  readonly peekSession?: PeekSessionTarget | null;
  readonly avatarUrl: string;
  readonly invertAvatarForTwin: boolean;
  readonly onClose: () => void;
  readonly onActOnClue: (
    clueId: string,
    action: 'send_draft' | 'ignore' | 'mark_self_replied' | 'teach_auto_similar',
    editedDraftText?: string,
  ) => void;
  readonly onMuteSession?: (sessionKey: string) => void;
  readonly onAfterReplySent?: () => void;
}

export const CluePeekDrawer: React.FC<CluePeekDrawerProps> = ({
  clue = null,
  peekSession = null,
  avatarUrl,
  invertAvatarForTwin,
  onClose,
  onActOnClue,
  onMuteSession,
  onAfterReplySent,
}) => {
  const navigate = useNavigate();
  const [sessionView, setSessionView] = useState<SessionTrackingViewData | null>(null);
  const [loading, setLoading] = useState(false);
  const [quickReply, setQuickReply] = useState('');
  const [sendingReply, setSendingReply] = useState(false);
  const [sentBanner, setSentBanner] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; alt?: string } | null>(null);

  const activeSessionKey = clue?.sessionKey ?? peekSession?.sessionKey ?? null;
  const activeAnchorMsgId = peekSession?.anchorMsgId ?? clue?.triggerMsgId;

  useEffect(() => {
    if (!activeSessionKey) {
      setSessionView(null);
      setQuickReply('');
      setSentBanner(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setSentBanner(false);
    void api
      .getSessionView(activeSessionKey, activeAnchorMsgId)
      .then((res) => {
        if (!cancelled) setSessionView(res.view);
      })
      .catch(() => {
        if (!cancelled) setSessionView(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeAnchorMsgId, activeSessionKey]);

  useEffect(() => {
    if (!activeSessionKey) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !lightboxImage) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleEsc);
    return () => window.removeEventListener('keydown', handleEsc);
  }, [activeSessionKey, lightboxImage, onClose]);

  if (!activeSessionKey) return null;

  const effectiveClue: ClueRecord | null =
    clue ??
    sessionView?.clues.find((c) =>
      peekSession?.clueId ? c.id === peekSession.clueId : c.status === 'needs_you',
    ) ??
    null;

  const displayTitle =
    sessionView?.session.title ||
    effectiveClue?.sessionTitle ||
    peekSession?.title ||
    activeSessionKey;

  const isSoc = Boolean(
    effectiveClue?.isSocBug ||
      effectiveClue?.category === 'soc_bug' ||
      sessionView?.session.sessionTag === 'soc_bug',
  );
  const messages = sessionView?.timelineMessages ?? effectiveClue?.messages ?? [];

  const handleInvestigate = () => {
    const prompt = effectiveClue
      ? buildSocInvestigatePrompt(effectiveClue)
      : `请帮我结合飞书会话「${displayTitle}」（${activeSessionKey}）的近期讨论排查相关代码根因与解决方案：\n` +
        messages
          .slice(-6)
          .map((m) => `${m.senderName}: ${m.text.slice(0, 120)}`)
          .join('\n');
    onClose();
    navigate(`/partner?investigate=${encodeURIComponent(prompt)}`);
  };

  const handleQuickSend = async () => {
    const text = quickReply.trim();
    if (!text || sendingReply) return;
    setSendingReply(true);
    try {
      const res = await api.sendSelfInSession(activeSessionKey, text);
      setSessionView(res.view);
      setQuickReply('');
      setSentBanner(true);
      onAfterReplySent?.();
      window.setTimeout(() => setSentBanner(false), 2500);
    } finally {
      setSendingReply(false);
    }
  };

  return (
    <>
      <div
        onClick={onClose}
        className="fixed inset-0 z-40 bg-ink-strong/30 dark:bg-obsidian-canvas/65 backdrop-blur-xs"
      />

      <aside className="fixed right-0 top-0 bottom-0 z-50 w-full max-w-xl bg-paper-canvas dark:bg-frosted-carbon border-l border-hairline-light dark:border-white/10 shadow-2xl flex flex-col msg-enter">
        <header className="px-5 py-3.5 border-b border-hairline-light dark:border-white/8 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            {isSoc ? (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-vermilion-ink/12 dark:bg-muted-vermilion/15 border border-vermilion-ink/25 dark:border-muted-vermilion/25 font-mono text-[10.5px] text-vermilion-ink dark:text-muted-vermilion shrink-0">
                <Bug className="w-3 h-3" strokeWidth={1.5} />
                <span>SOC / Bug</span>
              </span>
            ) : null}
            <h2 className="text-[15px] font-medium text-ink-strong dark:text-chalk-ink truncate">
              {displayTitle}
            </h2>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={handleInvestigate}
              title="将本会话上下文带入研发搭档只读排查根因"
              className="h-7 px-2.5 rounded-md bg-amber-ink/14 dark:bg-safety-amber/16 hover:bg-amber-ink/22 dark:hover:bg-safety-amber/24 border border-amber-ink/35 dark:border-safety-amber/35 text-amber-ink dark:text-safety-amber text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer"
            >
              <Terminal className="w-3 h-3" strokeWidth={1.5} />
              <span>查代码</span>
            </button>

            {onMuteSession ? (
              <button
                type="button"
                title="静默此会话（移出关注列表）"
                onClick={() => {
                  onMuteSession(activeSessionKey);
                  onClose();
                }}
                className="h-7 px-2 rounded-md bg-paper-hover dark:bg-graphite-hover hover:bg-vermilion-ink/10 dark:hover:bg-muted-vermilion/15 border border-hairline-light dark:border-white/8 text-[11.5px] text-ink-muted dark:text-muted-pewter hover:text-vermilion-ink dark:hover:text-muted-vermilion inline-flex items-center gap-1 cursor-pointer"
              >
                <BellOff className="w-3 h-3" strokeWidth={1.5} />
                <span>静默</span>
              </button>
            ) : null}

            <Link
              to={`/session/${encodeURIComponent(activeSessionKey)}`}
              onClick={onClose}
              className="h-7 px-2.5 rounded-md bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-[11.5px] text-ink-strong dark:text-chalk-ink inline-flex items-center gap-1"
            >
              <span>完整视图</span>
              <ArrowUpRight className="w-3 h-3" strokeWidth={1.5} />
            </Link>

            {sessionView?.feishuDeepLink ? (
              <a
                href={sessionView.feishuDeepLink}
                target="_blank"
                rel="noreferrer"
                className="h-7 px-2 rounded-md bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-[11.5px] text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink inline-flex items-center gap-1"
              >
                <span>飞书</span>
                <ExternalLink className="w-3 h-3" strokeWidth={1.5} />
              </a>
            ) : null}

            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink hover:bg-paper-hover dark:hover:bg-graphite-hover cursor-pointer"
            >
              <X className="w-4 h-4" strokeWidth={1.5} />
            </button>
          </div>
        </header>

        <div className="flex-1 overflow-y-auto px-5 py-4 flex flex-col gap-4">
          {effectiveClue && effectiveClue.status === 'needs_you' ? (
            <InlineDraftApproval
              clue={effectiveClue}
              onAction={(id, action, edited) => {
                onActOnClue(id, action, edited);
                if (
                  action === 'send_draft' ||
                  action === 'ignore' ||
                  action === 'mark_self_replied'
                ) {
                  onClose();
                }
              }}
            />
          ) : null}

          <div className="pt-1 border-t border-hairline-light dark:border-white/7 flex items-center justify-between">
            <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
              飞书原对话现场（{messages.length} 条 · {activeSessionKey.replace(/^lark:/, '')}）
            </span>
            {loading ? (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-mint-ink dark:text-calibrated-mint">
                <Loader2 className="w-3 h-3 animate-spin" strokeWidth={1.5} />
                <span>同步最新消息...</span>
              </span>
            ) : null}
          </div>

          {!loading && messages.length === 0 ? (
            <div className="py-10 text-center text-[13px] text-ink-muted dark:text-muted-pewter">
              暂未拉取到该会话的历史消息，可点击右上角「飞书」在客户端查看。
            </div>
          ) : (
            <div className="flex flex-col pb-4">
              {messages.map((msg, i) => {
                const prev = i > 0 ? messages[i - 1] : undefined;
                const profile = sessionView
                  ? (msg.senderId ? sessionView.peopleDirectory[msg.senderId] : undefined) ??
                    sessionView.peopleDirectory[msg.senderName]
                  : undefined;
                return (
                  <ChatBubbleItem
                    key={msg.msgId}
                    message={msg}
                    prevMessage={prev}
                    personProfile={profile}
                    feishuDeepLink={sessionView?.feishuDeepLink}
                    avatarUrl={avatarUrl}
                    invertAvatarForTwin={invertAvatarForTwin}
                    onSelectReply={(m) => {
                      setQuickReply((prevText) =>
                        prevText ? prevText : `@${m.senderName} `,
                      );
                    }}
                    onOpenImage={(src, alt) => setLightboxImage({ src, alt })}
                  />
                );
              })}
            </div>
          )}
        </div>

        <footer className="px-4 py-3 border-t border-hairline-light dark:border-white/8 bg-paper-well/80 dark:bg-surface-lowest/80 flex flex-col gap-2 shrink-0">
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={quickReply}
              onChange={(e) => setQuickReply(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleQuickSend();
                }
              }}
              placeholder={`直接以本人身份回复「${displayTitle}」...`}
              className="flex-1 h-8 px-3 rounded-lg bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/8 text-[12.5px] text-ink-strong dark:text-chalk-ink placeholder:text-ink-muted/70 dark:placeholder:text-muted-pewter/70 focus:outline-none focus:border-mint-ink/40 dark:focus:border-calibrated-mint/40"
            />
            <button
              type="button"
              disabled={!quickReply.trim() || sendingReply}
              onClick={() => {
                void handleQuickSend();
              }}
              className="h-8 px-3 rounded-lg bg-mint-ink dark:bg-calibrated-mint text-paper-canvas dark:text-obsidian-canvas text-[12px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-45"
            >
              <Send className="w-3 h-3" strokeWidth={1.5} />
              <span>{sendingReply ? '发送中' : '发出'}</span>
            </button>
          </div>
          <div className="flex items-center justify-between font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter">
            <span>
              {sentBanner ? (
                <span className="inline-flex items-center gap-1 text-mint-ink dark:text-calibrated-mint">
                  <Check className="w-3 h-3" strokeWidth={1.5} />
                  已发送到飞书会话
                </span>
              ) : (
                '原位速览模式（无需离开分身流）'
              )}
            </span>
            <span>ESC 关闭</span>
          </div>
        </footer>
      </aside>

      {lightboxImage ? (
        <ImageLightbox
          src={lightboxImage.src}
          alt={lightboxImage.alt}
          onClose={() => setLightboxImage(null)}
        />
      ) : null}
    </>
  );
};

export default CluePeekDrawer;
