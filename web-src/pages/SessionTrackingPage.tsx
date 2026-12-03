import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowDown,
  Check,
  ChevronsUpDown,
  ExternalLink,
  History,
  Loader2,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import { ChatBubbleItem } from '../components/ChatBubbleItem';
import { FloatingComposerPill } from '../components/FloatingComposerPill';
import { ImageLightbox } from '../components/ImageLightbox';
import { LiveContextInspector } from '../components/LiveContextInspector';
import { SessionTopHeader } from '../components/SessionTopHeader';
import { TwinAvatar } from '../components/TwinAvatar';
import { UI_COPY } from '../data/mockData';
import { useSessionView } from '../hooks/useSessionView';
import type { TwinWorkspaceState } from '../hooks/useTwinWorkspace';
import { useViewportAnchor, type ViewportAnchorItem } from '../hooks/useViewportAnchor';
import type { ClueMessageItem } from '../types';

export interface SessionTrackingPageProps {
  readonly workspace: TwinWorkspaceState;
  readonly inspectorOpen?: boolean;
  readonly mobileInspectorOpen?: boolean;
  readonly onToggleInspector?: () => void;
  readonly onCloseMobileInspector?: () => void;
}

export const SessionTrackingPage: React.FC<SessionTrackingPageProps> = ({
  workspace,
  inspectorOpen = true,
  mobileInspectorOpen = false,
  onToggleInspector,
  onCloseMobileInspector,
}) => {
  const navigate = useNavigate();
  const params = useParams<{ sessionKey: string }>();
  const [searchParams] = useSearchParams();
  const urlAnchorMsgId =
    searchParams.get('msgId')?.trim() || searchParams.get('anchorMsgId')?.trim() || undefined;
  const decodedKey = params.sessionKey
    ? decodeURIComponent(params.sessionKey)
    : 'chat:oc_release_align';

  const sessionState = useSessionView(
    decodedKey,
    workspace.data,
    workspace.isOnline,
    workspace.actOnClue,
    urlAnchorMsgId,
  );
  const { view } = sessionState;

  const [lightboxImage, setLightboxImage] = useState<{ src: string; alt?: string } | null>(
    null,
  );
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
  const [whisperDismissedCount, setWhisperDismissedCount] = useState<number>(0);

  const anchorItems: readonly ViewportAnchorItem[] = useMemo(
    () =>
      sessionState.filteredMessages.map((m) => ({
        id: m.msgId,
        isSelf: m.senderRole === 'self' || m.senderRole === 'twin_delegated',
        isAtMe:
          Boolean(m.isAtMe) ||
          m.text.includes('@你') ||
          m.text.includes(`@${workspace.data.twinName}`),
      })),
    [sessionState.filteredMessages, workspace.data.twinName],
  );

  const anchor = useViewportAnchor({
    sessionKey: view.session.sessionKey,
    items: anchorItems,
    layoutTrigger: `${inspectorOpen}-${sessionState.isNoiseExpanded}-${sessionState.whisperLog.length}`,
  });

  const messageById = useMemo(() => {
    const map = new Map<string, ClueMessageItem>();
    for (const m of view.timelineMessages) {
      map.set(m.msgId, m);
    }
    return map;
  }, [view.timelineMessages]);

  const socClue = useMemo(
    () => view.clues.find((c) => c.isSocBug || c.category === 'soc_bug'),
    [view.clues],
  );

  const isSocSession =
    view.session.sessionTag === 'soc_bug' ||
    Boolean(socClue) ||
    view.timelineMessages.some((m) => m.isSocBug);

  const failedOutboundSummary = useMemo(() => {
    const failedActions = view.topDeltaSummary.delegatedActions.filter(
      (a) => a.status === 'send_failed' || a.deliveryStatus === 'send_failed',
    );
    const failedMessages = view.timelineMessages.filter(
      (m) => m.senderRole === 'twin_delegated' && m.deliveryStatus === 'send_failed',
    );
    const firstAction = failedActions[0];
    if (firstAction) {
      return {
        count: Math.max(failedActions.length, failedMessages.length),
        outboundId: firstAction.outboundId,
        reason: firstAction.deliveryError || '缺少飞书服务端 om_ 会话回执',
      };
    }
    const firstMsg = failedMessages[0];
    if (firstMsg) {
      return {
        count: failedMessages.length,
        outboundId: firstMsg.outboundId || firstMsg.msgId,
        reason: firstMsg.deliveryError || '缺少飞书服务端 om_ 会话回执',
      };
    }
    return null;
  }, [view.timelineMessages, view.topDeltaSummary.delegatedActions]);

  const pendingDecisionCount =
    sessionState.visibleClues.length + (failedOutboundSummary ? failedOutboundSummary.count : 0);

  const navigateToPartnerInvestigation = useCallback(
    (focusMsg?: ClueMessageItem) => {
      const latestSignal =
        focusMsg?.text ??
        socClue?.summary ??
        view.timelineMessages[view.timelineMessages.length - 1]?.text ??
        view.session.title;
      const ticketPart = socClue?.bugTicketUrl ? ` · 工单链接：${socClue.bugTicketUrl}` : '';
      const prompt = `排查飞书会话「${view.session.title}」（${view.session.sessionKey}）${ticketPart}：${latestSignal.slice(0, 260)}。请先在仓库中只读检索相关模块、调用链与报错根因，并给出修复方案。`;
      navigate(`/partner?investigate=${encodeURIComponent(prompt)}`);
    },
    [navigate, socClue, view.session.sessionKey, view.session.title, view.timelineMessages],
  );

  const highlightMessageBriefly = useCallback((msgId: string) => {
    setHighlightedMsgId(msgId);
    window.setTimeout(() => {
      setHighlightedMsgId((prev) => (prev === msgId ? null : prev));
    }, 1800);
  }, []);

  const handleJumpToMessage = useCallback(
    (msgId: string) => {
      const el = document.getElementById(`msg-${msgId}`);
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      highlightMessageBriefly(msgId);
    },
    [highlightMessageBriefly],
  );

  // Auto-scroll and sweep spotlight when arriving via `[会话 · HH:mm ↗](session://...?msgId=...)`
  useEffect(() => {
    const targetMsgId = urlAnchorMsgId || view.anchorCitation?.msgId;
    if (!targetMsgId || sessionState.filteredMessages.length === 0) return;
    const timer = window.setTimeout(() => {
      const el = document.getElementById(`msg-${targetMsgId}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        highlightMessageBriefly(targetMsgId);
      }
    }, 80);
    return () => window.clearTimeout(timer);
  }, [
    highlightMessageBriefly,
    sessionState.filteredMessages.length,
    urlAnchorMsgId,
    view.anchorCitation?.msgId,
  ]);

  const handleCloseInspector = useCallback(() => {
    if (mobileInspectorOpen) {
      onCloseMobileInspector?.();
    } else {
      onToggleInspector?.();
    }
  }, [mobileInspectorOpen, onCloseMobileInspector, onToggleInspector]);

  const composerPlaceholder = sessionState.isPublicMode
    ? `${UI_COPY.composer.sessionPublicPlaceholderPrefix}${view.session.title}${UI_COPY.composer.sessionPublicPlaceholderSuffix}`
    : UI_COPY.composer.sessionWhisperPlaceholder;

  const visibleWhispers =
    sessionState.whisperLog.length > whisperDismissedCount
      ? sessionState.whisperLog.slice(whisperDismissedCount)
      : [];

  return (
    <div className="w-full h-full overflow-hidden flex">
      {/* Center Native Stage: Sticky Header -> Scrollable IM Viewport -> Docked Mode-Isolated Composer */}
      <div className="flex-1 min-w-0 h-full flex flex-col overflow-hidden bg-paper-canvas dark:bg-obsidian-canvas relative">
        <SessionTopHeader
          session={view.session}
          effectiveTier={view.effectiveTier}
          sessionRules={view.sessionRules}
          feishuDeepLink={view.feishuDeepLink}
          isSocBug={isSocSession}
          bugTicketUrl={socClue?.bugTicketUrl}
          inspectorOpen={inspectorOpen}
          pendingDecisionCount={pendingDecisionCount}
          onTogglePin={() => {
            void workspace.togglePinSession(
              view.session.sessionKey,
              !view.session.isPinned,
              view.session.title,
              view.session.chatType,
            );
          }}
          onSelectSessionTier={(tier) => {
            void sessionState.handleSetSessionTier(tier).then(() => workspace.refresh());
          }}
          onInvestigateSocBug={() => navigateToPartnerInvestigation()}
          onToggleInspector={onToggleInspector}
        />

        {/* Compact Sub-Toolbar (Search + Folded Noise Toggle + Load Older History) */}
        <div className="shrink-0 px-4 py-1.5 border-b border-hairline-light/70 dark:border-white/6 bg-paper-canvas/85 dark:bg-obsidian-canvas/85 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
              最近有效对话（{sessionState.filteredMessages.length} 条）
            </span>

            {view.foldedChatterCount > 0 ? (
              <button
                type="button"
                onClick={() => {
                  anchor.captureAnchorBeforeUpdate();
                  sessionState.toggleNoiseExpanded();
                }}
                className="h-6 px-2 rounded-md bg-paper-pill dark:bg-slate-pill hover:bg-paper-hover dark:hover:bg-graphite-hover border border-hairline-light dark:border-white/7 inline-flex items-center gap-1 font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink transition-colors cursor-pointer"
              >
                <ChevronsUpDown className="w-3 h-3 shrink-0" strokeWidth={1.5} />
                <span className="truncate max-w-56">
                  {sessionState.isNoiseExpanded
                    ? '收起已折叠通知'
                    : view.foldedChatterSummary ||
                      `${UI_COPY.session.foldedPrefix} ${view.foldedChatterCount} ${UI_COPY.session.foldedSuffix}`}
                </span>
              </button>
            ) : null}
          </div>

          <div className="flex items-center gap-2.5">
            <label className="h-6 px-2 rounded-md bg-paper-well dark:bg-surface-lowest border border-hairline-light dark:border-white/7 inline-flex items-center gap-1.5">
              <Search
                className="w-3 h-3 text-ink-muted dark:text-muted-pewter shrink-0"
                strokeWidth={1.5}
              />
              <input
                type="text"
                value={sessionState.searchQuery}
                onChange={(e) => sessionState.setSearchQuery(e.target.value)}
                placeholder={UI_COPY.session.searchPlaceholder}
                className="w-28 sm:w-36 bg-transparent text-[11.5px] text-ink-strong dark:text-chalk-ink placeholder:text-ink-muted/70 dark:placeholder:text-muted-pewter/70 focus:outline-none"
              />
              {sessionState.searchQuery ? (
                <button
                  type="button"
                  onClick={() => sessionState.setSearchQuery('')}
                  className="text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink cursor-pointer"
                >
                  <X className="w-3 h-3" strokeWidth={1.5} />
                </button>
              ) : null}
            </label>

            {sessionState.hasReachedEarliestHistory ? (
              <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-ink-muted/80 dark:text-muted-pewter/80">
                <Check className="w-3 h-3 text-mint-ink dark:text-calibrated-mint" strokeWidth={1.5} />
                <span>已到最早同步记录</span>
              </span>
            ) : (
              <button
                type="button"
                disabled={sessionState.isLoadingOlder}
                onClick={() => {
                  anchor.captureAnchorBeforeUpdate();
                  void sessionState.handleLoadOlder();
                }}
                className="inline-flex items-center gap-1 font-mono text-[11px] text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink transition-colors cursor-pointer disabled:opacity-50"
              >
                {sessionState.isLoadingOlder ? (
                  <Loader2 className="w-3 h-3 animate-spin" strokeWidth={1.5} />
                ) : (
                  <History className="w-3 h-3" strokeWidth={1.5} />
                )}
                <span>{sessionState.isLoadingOlder ? '拉取中...' : '加载更早消息'}</span>
              </button>
            )}
          </div>
        </div>

        {/* Optional Expanded Noise Strip */}
        {sessionState.isNoiseExpanded &&
        view.foldedPreviewLines &&
        view.foldedPreviewLines.length > 0 ? (
          <div className="shrink-0 px-4 py-2 border-b border-hairline-light/70 dark:border-white/6 bg-paper-well/80 dark:bg-surface-lowest/85">
            <div className="max-w-reading mx-auto flex flex-col gap-1 font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
              {view.foldedPreviewLines.map((line, i) => (
                <div key={`fp_${i}`} className="truncate">
                  {line}
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {/* Delivery Failure Alert Banner (matches Stitch Session 3-pane alert) */}
        {failedOutboundSummary ? (
          <div className="shrink-0 px-4 py-2 border-b border-vermilion-ink/25 dark:border-muted-vermilion/25 bg-vermilion-ink/8 dark:bg-muted-vermilion/12">
            <div className="max-w-reading mx-auto flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2 font-mono text-[11.5px] text-vermilion-ink dark:text-muted-vermilion font-medium">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                <span>
                  {failedOutboundSummary.count} 条代发未送达：{failedOutboundSummary.reason}
                </span>
              </span>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={Boolean(
                    sessionState.retryingOutboundIds[failedOutboundSummary.outboundId],
                  )}
                  onClick={() => {
                    void sessionState.handleRetryOutbound(failedOutboundSummary.outboundId);
                  }}
                  className="h-6 px-2.5 rounded bg-vermilion-ink dark:bg-muted-vermilion text-paper-canvas dark:text-chalk-ink font-mono text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  <RotateCcw
                    className={`w-3 h-3 ${
                      sessionState.retryingOutboundIds[failedOutboundSummary.outboundId]
                        ? 'animate-spin'
                        : ''
                    }`}
                    strokeWidth={1.5}
                  />
                  <span>一键重试</span>
                </button>
                <a
                  href={view.feishuDeepLink}
                  target="_blank"
                  rel="noreferrer"
                  className="h-6 px-2.5 rounded bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/10 font-mono text-[11px] text-ink-strong dark:text-chalk-ink inline-flex items-center gap-1"
                >
                  <span>在飞书打开</span>
                  <ExternalLink className="w-2.5 h-2.5" strokeWidth={1.5} />
                </a>
              </div>
            </div>
          </div>
        ) : null}

        {/* Dismissible Private Whisper Strip */}
        {visibleWhispers.length > 0 ? (
          <div className="shrink-0 px-4 py-2 border-b border-hairline-light/70 dark:border-white/6 bg-paper-pill/75 dark:bg-slate-pill/75">
            <div className="max-w-reading mx-auto flex items-start justify-between gap-2">
              <div className="flex flex-col gap-1.5 min-w-0 flex-1 max-h-24 overflow-y-auto">
                {visibleWhispers.slice(-2).map((entry) => (
                  <div
                    key={entry.id}
                    className="flex items-start gap-2 text-[12.5px] text-ink-body dark:text-on-surface"
                  >
                    {entry.role === 'twin' ? (
                      <TwinAvatar
                        avatarUrl={workspace.data.avatarUrl}
                        invertNegative={workspace.data.invertAvatarForTwin}
                        size="sm"
                      />
                    ) : (
                      <span className="font-mono text-[11px] text-mint-ink dark:text-calibrated-mint pt-0.5 shrink-0">
                        私下耳语:
                      </span>
                    )}
                    <span className="leading-relaxed">{entry.text}</span>
                  </div>
                ))}
              </div>
              <button
                type="button"
                onClick={() => setWhisperDismissedCount(sessionState.whisperLog.length)}
                title="收起耳语回执"
                className="p-1 text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink cursor-pointer shrink-0"
              >
                <X className="w-3.5 h-3.5" strokeWidth={1.5} />
              </button>
            </div>
          </div>
        ) : null}

        {/* Independent Zero-Jump Scrollable IM Viewport */}
        <div
          ref={anchor.scrollerRef}
          onScroll={anchor.handleScroll}
          className="flex-1 min-h-0 overflow-y-auto viewport-scroller px-5 py-4"
        >
          <div ref={anchor.contentRef} className="max-w-reading w-full mx-auto flex flex-col pb-2">
            {sessionState.filteredMessages.length === 0 ? (
              sessionState.isInitialLoading ? (
                <div className="py-10 flex flex-col gap-3 opacity-80">
                  <div className="inline-flex items-center gap-2 font-mono text-[11.5px] text-ink-muted dark:text-muted-pewter">
                    <Loader2
                      className="w-3.5 h-3.5 text-mint-ink dark:text-calibrated-mint animate-spin"
                      strokeWidth={1.5}
                    />
                    <span>正在读取「{view.session.title}」的本地对话记录...</span>
                  </div>
                  <div className="h-12 w-3/5 rounded-2xl bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/6 animate-pulse" />
                  <div className="h-12 w-1/2 self-end rounded-2xl bg-mint-ink/8 dark:bg-calibrated-mint/10 border border-mint-ink/15 dark:border-calibrated-mint/15 animate-pulse" />
                </div>
              ) : (
                <p className="py-12 text-center text-[13px] text-ink-muted dark:text-muted-pewter">
                  当前会话暂无需要展示的近期消息，可点上方「加载更早消息」调取历史记录。
                </p>
              )
            ) : (
              sessionState.filteredMessages.map((msg, idx) => {
                const prevMsg = idx > 0 ? sessionState.filteredMessages[idx - 1] : undefined;
                const personProfile =
                  (msg.senderId ? view.peopleDirectory[msg.senderId] : undefined) ??
                  view.peopleDirectory[msg.senderName];
                const fallbackReplyTarget =
                  !msg.replyPreview && msg.replyToMsgId
                    ? messageById.get(msg.replyToMsgId)
                    : undefined;
                const outboundKey = msg.outboundId || msg.msgId;

                return (
                  <ChatBubbleItem
                    key={msg.msgId}
                    message={msg}
                    prevMessage={prevMsg}
                    resolvedReplyPreview={
                      fallbackReplyTarget
                        ? {
                            senderName: fallbackReplyTarget.senderName,
                            text: fallbackReplyTarget.text,
                          }
                        : undefined
                    }
                    isHighlighted={highlightedMsgId === msg.msgId}
                    personProfile={personProfile}
                    feishuDeepLink={view.feishuDeepLink}
                    avatarUrl={workspace.data.avatarUrl}
                    invertAvatarForTwin={workspace.data.invertAvatarForTwin}
                    countdownSeconds={sessionState.countdownSecondsLeft[outboundKey]}
                    isRetryingOutbound={Boolean(sessionState.retryingOutboundIds[outboundKey])}
                    onSelectReply={(target) => sessionState.setReplyTarget(target)}
                    onJumpToMessage={handleJumpToMessage}
                    onOpenImage={(src, alt) => setLightboxImage({ src, alt })}
                    onInvestigateSocBug={(m) => navigateToPartnerInvestigation(m)}
                    onRetryOutbound={(id) => {
                      void sessionState.handleRetryOutbound(id);
                    }}
                    onRecallOutbound={(id) => {
                      void sessionState.handleRecallOutbound(id);
                    }}
                  />
                );
              })
            )}
          </div>
        </div>

        {/* Floating Unread / Jump-to-Bottom Pill when reading history */}
        {!anchor.followTail || anchor.unreadBelow > 0 ? (
          <div className="absolute bottom-24 left-1/2 -translate-x-1/2 z-20 flex items-center gap-1 rounded-full bg-paper-pill/95 dark:bg-slate-pill/95 backdrop-blur-md border border-mint-ink/35 dark:border-calibrated-mint/35 px-3 py-1 shadow-lg font-mono text-[11px] text-mint-ink dark:text-calibrated-mint">
            <button
              type="button"
              onClick={anchor.jumpToBottom}
              className="inline-flex items-center gap-1 hover:underline cursor-pointer"
            >
              <ArrowDown className="w-3 h-3" strokeWidth={1.5} />
              <span>
                {anchor.unreadBelow > 0
                  ? `${anchor.unreadBelow} 条新消息`
                  : '回到最新消息'}
              </span>
            </button>

            {anchor.hasAtMeBelow ? (
              <>
                <span className="text-ink-muted dark:text-muted-pewter">·</span>
                <button
                  type="button"
                  onClick={() => {
                    const id = anchor.jumpToFirstAtMe();
                    if (id) highlightMessageBriefly(id);
                  }}
                  className="font-semibold hover:underline cursor-pointer"
                >
                  跳至 @我
                </button>
              </>
            ) : null}
          </div>
        ) : null}

        {/* Docked Mode-Isolated Session Composer */}
        <FloatingComposerPill
          docked
          variant="session"
          sessionKey={view.session.sessionKey}
          placeholder={composerPlaceholder}
          isPublicMode={sessionState.isPublicMode}
          replyTarget={sessionState.replyTarget}
          onSelectMode={sessionState.setComposerMode}
          onToggleMode={sessionState.toggleComposerMode}
          onClearReplyTarget={() => sessionState.setReplyTarget(null)}
          onSubmit={sessionState.submitSessionInput}
        />
      </div>

      {/* Right Collapsible Native Inspector (Mode A: session) */}
      <LiveContextInspector
        mode="session"
        isOpen={inspectorOpen}
        isMobileOpen={mobileInspectorOpen}
        onClose={handleCloseInspector}
        view={view}
        avatarUrl={workspace.data.avatarUrl}
        invertAvatarForTwin={workspace.data.invertAvatarForTwin}
        visibleClues={sessionState.visibleClues}
        countdownSecondsLeft={sessionState.countdownSecondsLeft}
        amendingOutboundId={sessionState.amendingOutboundId}
        isVerifyingEpistemic={sessionState.isVerifyingEpistemic}
        retryingOutboundIds={sessionState.retryingOutboundIds}
        onStartAmend={sessionState.setAmendingOutboundId}
        onRecallOutbound={(id) => {
          void sessionState.handleRecallOutbound(id);
        }}
        onSubmitAmend={(id, txt) => {
          void sessionState.handleAmendOutbound(id, txt);
        }}
        onRetryOutbound={(id) => {
          void sessionState.handleRetryOutbound(id);
        }}
        onClueAction={(clueId, action, edited) => {
          void sessionState.handleClueAction(clueId, action, edited);
        }}
        onVerifyEpistemicNow={() => {
          void sessionState.handleVerifyEpistemicNow();
        }}
        onRestoreFoldedClue={(clueId) => {
          void sessionState.handleRestoreFoldedClue(clueId);
        }}
        onSelectMemberReply={(target) => {
          sessionState.setReplyTarget(target);
        }}
      />

      <ImageLightbox
        src={lightboxImage?.src ?? null}
        alt={lightboxImage?.alt}
        onClose={() => setLightboxImage(null)}
      />
    </div>
  );
};

export default SessionTrackingPage;
