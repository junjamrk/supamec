import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowDown,
  CheckCircle2,
  ChevronRight,
  Lock,
  PanelRight,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Undo2,
  X,
} from 'lucide-react';
import type { PeekSessionTarget } from '../components/CluePeekDrawer';
import { buildSocInvestigatePrompt, ClueTray } from '../components/ClueTray';
import { ChiefThreadCardItem, ConversationMessage } from '../components/ConversationMessage';
import { FloatingComposerPill } from '../components/FloatingComposerPill';
import { LiveContextInspector } from '../components/LiveContextInspector';
import { RuleProposalBanner } from '../components/RuleProposalBanner';
import { AUTONOMY_TIERS, TIER_SHORT_LABELS, UI_COPY } from '../data/mockData';
import type { TwinWorkspaceState } from '../hooks/useTwinWorkspace';
import { useViewportAnchor, type ViewportAnchorItem } from '../hooks/useViewportAnchor';
import type { ChiefThreadCard, ClueRecord } from '../types';

export interface ChiefHomePageProps {
  readonly workspace: TwinWorkspaceState;
  readonly inspectorOpen?: boolean;
  readonly mobileInspectorOpen?: boolean;
  readonly onToggleInspector?: () => void;
  readonly onEnsureInspectorOpen?: () => void;
  readonly onCloseInspector?: () => void;
  readonly onCloseMobileInspector?: () => void;
}

const QUICK_CHIEF_PROMPTS: readonly string[] = [
  '现在什么情况？帮我理一下待办优先级并附上原会话链接',
  '核验所有待办最新外部状态并过滤已结清事项',
  '帮我看看有没有 SOC 缺陷或报错需要研发搭档查代码',
];

function escapeAttrSelector(val: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(val);
  }
  return val.replace(/["\\]/g, '\\$&');
}

function clueToThreadCard(
  clue: ClueRecord,
  sentClueIds: Readonly<Record<string, boolean>>,
): ChiefThreadCard {
  const isSoc = Boolean(clue.isSocBug || clue.category === 'soc_bug');
  const isSent = clue.status === 'handled' || Boolean(sentClueIds[clue.id]);
  const isArchived = clue.status === 'ignored';
  const hasCollision = Boolean(clue.collisionMessages && clue.collisionMessages.length > 0);
  const needsDecision = Boolean(
    clue.decisionPrompt || (clue.decisionOptions && clue.decisionOptions.length > 0),
  );
  const hasDraft = Boolean(clue.draftText && clue.draftText.trim().length > 0);

  const state: ChiefThreadCard['state'] = isSent
    ? 'sent'
    : isArchived
      ? 'archived'
      : hasCollision
        ? 'collision_paused'
        : hasDraft
          ? 'draft_ready'
          : needsDecision
            ? 'needs_decision'
            : 'action_only';

  const lastMsg = clue.messages[clue.messages.length - 1];

  return {
    id: `radar_card_${clue.id}`,
    clueId: clue.id,
    sessionKey: clue.sessionKey,
    sessionTitle: clue.sessionTitle,
    chatType: clue.chatType,
    triggerMsgId: clue.triggerMsgId,
    triggerPosition: clue.triggerPosition,
    triggerSenderName: clue.triggerSenderName,
    triggerOccurredAt: lastMsg?.occurredAt ?? clue.updatedAt,
    triggerQuoteSnapshot:
      clue.triggerQuoteSnapshot || lastMsg?.text || clue.summary,
    state,
    summary: clue.summary,
    basisLabel:
      clue.matchedRuleSummary ||
      (clue.usedMemories[0]
        ? `依据: ${clue.usedMemories[0].summary}`
        : '待办雷达定位 · 单会话闭环'),
    draftText: clue.draftText,
    decisionPrompt: clue.decisionPrompt,
    decisionOptions: clue.decisionOptions,
    canInvestigateCode: isSoc,
    investigatePrompt: isSoc ? buildSocInvestigatePrompt(clue) : undefined,
    canMuteSession: !isSoc && clue.chatType !== 'p2p',
    collisionMessages: clue.collisionMessages,
  };
}

export const ChiefHomePage: React.FC<ChiefHomePageProps> = ({
  workspace,
  inspectorOpen = false,
  mobileInspectorOpen = false,
  onToggleInspector,
  onEnsureInspectorOpen,
  onCloseInspector,
  onCloseMobileInspector,
}) => {
  const navigate = useNavigate();
  const { data, chiefStream } = workspace;
  const [selectedPeekTarget, setSelectedPeekTarget] = useState<PeekSessionTarget | null>(
    null,
  );
  const [reconciledExpanded, setReconciledExpanded] = useState(false);
  const [focusedRadarClueId, setFocusedRadarClueId] = useState<string | null>(null);
  const [highlightedCardId, setHighlightedCardId] = useState<string | null>(null);

  const foldedExternalClues = data.foldedExternalClues ?? [];
  const savedTokenPercent = data.epistemicStats?.savedTokenPercent;
  const globalTier = data.autonomySettings.globalInitialTier;
  const ingressDisconnected = Boolean(data.feishuIngress && !data.feishuIngress.connected);

  const anchorItems: readonly ViewportAnchorItem[] = useMemo(() => {
    const base = data.chiefMessages.map((m) => ({
      id: m.id,
      isSelf: m.role === 'user',
    }));
    if (chiefStream.active) {
      return [...base, { id: 'live_streaming_chief', isSelf: false }];
    }
    return base;
  }, [chiefStream.active, data.chiefMessages]);

  const chiefAnchor = useViewportAnchor({
    sessionKey: '__chief_stream__',
    items: anchorItems,
    streamDigest: chiefStream.active
      ? `${chiefStream.statusText}:${chiefStream.draftText.length}:${chiefStream.toolSteps.length}`
      : 'idle',
    layoutTrigger: `${inspectorOpen}-${reconciledExpanded}-${data.activeClues.length}-${Boolean(focusedRadarClueId)}`,
  });

  const pulseHighlightedCard = useCallback((id: string) => {
    setHighlightedCardId(id);
    window.setTimeout(() => {
      setHighlightedCardId((prev) => (prev === id ? null : prev));
    }, 1600);
  }, []);

  const handleOpenSessionPeek = useCallback(
    (target: PeekSessionTarget) => {
      chiefAnchor.captureAnchorBeforeUpdate();
      setSelectedPeekTarget(target);
      onEnsureInspectorOpen?.();
    },
    [chiefAnchor, onEnsureInspectorOpen],
  );

  const handleToggleInspector = useCallback(() => {
    chiefAnchor.captureAnchorBeforeUpdate();
    onToggleInspector?.();
  }, [chiefAnchor, onToggleInspector]);

  const handleCloseInspector = useCallback(() => {
    chiefAnchor.captureAnchorBeforeUpdate();
    if (mobileInspectorOpen) {
      onCloseMobileInspector?.();
    } else if (onCloseInspector) {
      onCloseInspector();
    } else {
      onToggleInspector?.();
    }
  }, [
    chiefAnchor,
    mobileInspectorOpen,
    onCloseInspector,
    onCloseMobileInspector,
    onToggleInspector,
  ]);

  // Q7: Pressing Escape closes the right inspector on ChiefHomePage without losing scroll position
  useEffect(() => {
    if (!inspectorOpen && !mobileInspectorOpen) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      handleCloseInspector();
    };
    window.addEventListener('keydown', handleEsc);
    return () => window.removeEventListener('keydown', handleEsc);
  }, [handleCloseInspector, inspectorOpen, mobileInspectorOpen]);

  const handleJumpToClue = useCallback(
    (clue: ClueRecord) => {
      const container = chiefAnchor.scrollerRef.current ?? document;
      const byClue = container.querySelector(
        `[data-thread-card-clue-id="${escapeAttrSelector(clue.id)}"]`,
      );
      const bySession = container.querySelector(
        `[data-thread-card-session="${escapeAttrSelector(clue.sessionKey)}"]`,
      );
      const targetEl = (byClue ?? bySession) as HTMLElement | null;

      if (targetEl) {
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        pulseHighlightedCard(clue.id);
        return;
      }

      // Clue does not yet have a card in the visible stream -> render focused single-session card
      chiefAnchor.captureAnchorBeforeUpdate();
      setFocusedRadarClueId(clue.id);
      window.requestAnimationFrame(() => {
        const fallbackEl = (chiefAnchor.scrollerRef.current ?? document).querySelector(
          `[data-thread-card-clue-id="${escapeAttrSelector(clue.id)}"]`,
        ) as HTMLElement | null;
        fallbackEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        pulseHighlightedCard(clue.id);
      });
    },
    [chiefAnchor, pulseHighlightedCard],
  );

  const handlePeekClue = useCallback(
    (clue: ClueRecord) => {
      const lastMsg = clue.messages[clue.messages.length - 1];
      handleOpenSessionPeek({
        sessionKey: clue.sessionKey,
        title: clue.sessionTitle,
        clueId: clue.id,
        anchorMsgId: clue.triggerMsgId,
        quoteSnapshot: clue.triggerQuoteSnapshot || lastMsg?.text || clue.summary,
        anchorSenderName: clue.triggerSenderName,
        anchorOccurredAt: lastMsg?.occurredAt ?? clue.updatedAt,
      });
    },
    [handleOpenSessionPeek],
  );

  const handleInvestigateCardCode = useCallback(
    (card: ChiefThreadCard) => {
      const prompt =
        card.investigatePrompt ||
        `排查飞书会话「${card.sessionTitle}」（${card.sessionKey}，消息 #${card.triggerMsgId.slice(-8)}）：${card.summary}。请先在仓库中只读检索相关模块与调用链，定位根因并给出修复方案。`;
      navigate(`/partner?investigate=${encodeURIComponent(prompt)}`);
    },
    [navigate],
  );

  const streamHasClueCard = useMemo(() => {
    if (!focusedRadarClueId) return false;
    return data.chiefMessages.some((m) =>
      m.threadCards?.some((c) => c.clueId === focusedRadarClueId),
    );
  }, [data.chiefMessages, focusedRadarClueId]);

  const focusedRadarCard: ChiefThreadCard | null = useMemo(() => {
    if (!focusedRadarClueId || streamHasClueCard) return null;
    const clue = data.activeClues.find((c) => c.id === focusedRadarClueId);
    if (!clue) return null;
    return clueToThreadCard(clue, workspace.sentClueIds);
  }, [data.activeClues, focusedRadarClueId, streamHasClueCard, workspace.sentClueIds]);

  const foldedPreviewText = useMemo(() => {
    return foldedExternalClues
      .slice(0, 2)
      .map((item) => `${item.sessionTitle}（${item.reason}）`)
      .join(' · ');
  }, [foldedExternalClues]);

  const isReconciling = workspace.isSyncingFeishu || workspace.isVerifyingEpistemic;

  return (
    <div className="w-full h-full overflow-hidden flex">
      {/* Center Situational Stage */}
      <div className="flex-1 min-w-0 h-full flex flex-col overflow-hidden bg-paper-canvas dark:bg-obsidian-canvas relative">
        {/* 1. Sticky 48px Top Situational Bar */}
        <header className="w-full min-h-12 px-4 py-2 shrink-0 border-b border-hairline-light dark:border-white/7 bg-paper-canvas/95 dark:bg-obsidian-canvas/95 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2.5 min-w-0 flex-wrap">
            <h1 className="text-[15px] font-medium tracking-tight text-ink-strong dark:text-chalk-ink shrink-0">
              分身 · 实时态势中枢
            </h1>

            <div
              className={`h-6 px-2.5 rounded-full border inline-flex items-center gap-1.5 font-mono tabular-nums text-[11px] min-w-0 ${
                ingressDisconnected
                  ? 'bg-amber-ink/10 dark:bg-safety-amber/12 border-amber-ink/30 dark:border-safety-amber/30 text-amber-ink dark:text-safety-amber'
                  : 'bg-mint-ink/10 dark:bg-calibrated-mint/12 border-mint-ink/25 dark:border-calibrated-mint/25 text-mint-ink dark:text-calibrated-mint'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  ingressDisconnected
                    ? 'bg-amber-ink dark:bg-safety-amber'
                    : 'bg-mint-ink dark:bg-calibrated-mint animate-pulse'
                }`}
              />
              <span className="truncate">
                {ingressDisconnected
                  ? '单源飞书实时流待恢复'
                  : '个人实时流在线 · 毫秒级监听'}
                {!ingressDisconnected && typeof savedTokenPercent === 'number'
                  ? ` · 节省 ${savedTokenPercent}% Token`
                  : ''}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            <div
              role="group"
              aria-label="Global autonomy tier"
              className="inline-flex items-center p-0.5 rounded-lg bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/8"
            >
              <span className="hidden xl:inline px-2 font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter">
                自主权:
              </span>
              {AUTONOMY_TIERS.map((tier) => {
                const selected = globalTier === tier;
                const isAuto = tier === 'auto' || tier === 'bypass';
                return (
                  <button
                    key={tier}
                    type="button"
                    onClick={() => {
                      void workspace.updateSettings({ globalInitialTier: tier });
                    }}
                    className={`h-6 px-2 rounded-md font-mono text-[11px] transition-colors cursor-pointer ${
                      selected
                        ? isAuto
                          ? 'bg-mint-ink/15 dark:bg-calibrated-mint/15 text-mint-ink dark:text-calibrated-mint border border-mint-ink/40 dark:border-calibrated-mint/40 font-medium'
                          : 'bg-paper-hover dark:bg-graphite-hover text-ink-strong dark:text-chalk-ink font-medium'
                        : 'text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink'
                    }`}
                  >
                    {TIER_SHORT_LABELS[tier]}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              disabled={isReconciling}
              onClick={() => {
                void workspace.verifyEpistemicNow();
                void workspace.syncFeishuNow();
              }}
              className="h-7 px-2.5 rounded-lg bg-paper-hover dark:bg-graphite-hover hover:bg-paper-well dark:hover:bg-surface-high border border-hairline-light dark:border-white/8 font-mono text-[11px] text-ink-strong dark:text-chalk-ink inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
            >
              <RefreshCw
                className={`w-3 h-3 ${
                  isReconciling ? 'animate-spin text-mint-ink dark:text-calibrated-mint' : ''
                }`}
                strokeWidth={1.5}
              />
              <span>{isReconciling ? '对账中...' : '立即对账'}</span>
            </button>

            {onToggleInspector ? (
              <button
                type="button"
                onClick={handleToggleInspector}
                title="切换右侧原现场速览面板 (⌘] / Esc)"
                className={`h-7 px-2.5 rounded-lg border inline-flex items-center gap-1.5 font-mono text-[11px] transition-colors cursor-pointer ${
                  inspectorOpen
                    ? 'bg-mint-ink/12 dark:bg-calibrated-mint/15 border-mint-ink/35 dark:border-calibrated-mint/40 text-mint-ink dark:text-calibrated-mint ring-1 ring-mint-ink/25 dark:ring-calibrated-mint/30'
                    : 'bg-paper-hover dark:bg-graphite-hover border-hairline-light dark:border-white/8 text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink'
                }`}
              >
                <PanelRight className="w-3.5 h-3.5" strokeWidth={1.5} />
                <span className="hidden sm:inline">速览面板</span>
                <kbd className="hidden md:inline font-mono tabular-nums text-[10px] opacity-80">
                  ⌘]
                </kbd>
              </button>
            ) : null}
          </div>
        </header>

        {/* Q5B: Explicit Single-Source Diagnostic / Lock-Conflict Guardrail Banner */}
        {data.feishuIngress && !data.feishuIngress.connected ? (
          <div
            role="alert"
            className="shrink-0 px-4 py-2 border-b border-amber-ink/25 dark:border-safety-amber/25 bg-amber-ink/10 dark:bg-safety-amber/10 flex flex-wrap items-center justify-between gap-2.5"
          >
            <div className="flex items-center gap-2 min-w-0 flex-wrap">
              {data.feishuIngress.mode === 'lock_conflict' ? (
                <Lock
                  className="w-4 h-4 text-amber-ink dark:text-safety-amber shrink-0"
                  strokeWidth={1.5}
                />
              ) : (
                <ShieldAlert
                  className="w-4 h-4 text-amber-ink dark:text-safety-amber shrink-0"
                  strokeWidth={1.5}
                />
              )}

              <span className="font-mono text-[11.5px] font-semibold text-amber-ink dark:text-safety-amber shrink-0">
                {data.feishuIngress.mode === 'lock_conflict'
                  ? '单源监听冲突预警'
                  : '个人飞书实时流未就绪（绝不静默回退双写）'}
              </span>

              <span className="text-[12.5px] text-ink-strong/90 dark:text-chalk-ink/90 break-words">
                {data.feishuIngress.detail}
              </span>

              {typeof data.feishuIngress.lockConflictPid === 'number' ? (
                <span className="font-mono tabular-nums text-[11px] px-1.5 py-0.5 rounded bg-amber-ink/16 dark:bg-safety-amber/20 border border-amber-ink/30 dark:border-safety-amber/30 text-amber-ink dark:text-safety-amber shrink-0">
                  PID {data.feishuIngress.lockConflictPid}
                </span>
              ) : null}

              {data.feishuIngress.mode === 'needs_login' &&
              data.feishuIngress.loginCommand ? (
                <code className="px-1.5 py-0.5 rounded bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/10 font-mono text-[11px] text-mint-ink dark:text-calibrated-mint">
                  {data.feishuIngress.loginCommand}
                </code>
              ) : null}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={workspace.isReconnectingFeishu}
                onClick={() => {
                  void workspace.reconnectFeishu();
                }}
                className="h-6 px-2.5 rounded bg-amber-ink/18 dark:bg-safety-amber/20 hover:bg-amber-ink/26 dark:hover:bg-safety-amber/30 border border-amber-ink/40 dark:border-safety-amber/45 font-mono text-[11px] font-medium text-amber-ink dark:text-safety-amber inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
              >
                <RefreshCw
                  className={`w-3 h-3 ${workspace.isReconnectingFeishu ? 'animate-spin' : ''}`}
                  strokeWidth={1.5}
                />
                <span>
                  {workspace.isReconnectingFeishu
                    ? '释放锁并重连中...'
                    : '一键释放残留锁并重连'}
                </span>
              </button>
            </div>
          </div>
        ) : null}

        {/* 2. Pinned Auto-Reconciled Epistemic Strip */}
        {foldedExternalClues.length > 0 ? (
          <div className="shrink-0 border-b border-mint-ink/20 dark:border-calibrated-mint/20 bg-mint-ink/6 dark:bg-calibrated-mint/8">
            <div className="px-4 py-2 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0 text-[12px]">
                <CheckCircle2
                  className="w-3.5 h-3.5 text-mint-ink dark:text-calibrated-mint shrink-0"
                  strokeWidth={1.5}
                />
                <span className="text-ink-body dark:text-on-surface truncate">
                  活知识对账已自动核销{' '}
                  <strong className="text-mint-ink dark:text-calibrated-mint font-mono tabular-nums">
                    {foldedExternalClues.length} 项
                  </strong>{' '}
                  你在外部处理完的事项：{foldedPreviewText}
                </span>
              </div>

              <button
                type="button"
                onClick={() => {
                  chiefAnchor.captureAnchorBeforeUpdate();
                  setReconciledExpanded((prev) => !prev);
                }}
                className="inline-flex items-center gap-0.5 font-mono text-[11px] text-mint-ink dark:text-calibrated-mint hover:underline shrink-0 cursor-pointer"
              >
                <span>{reconciledExpanded ? '收起凭证' : '查看凭证 / 恢复'}</span>
                <ChevronRight
                  className={`w-3.5 h-3.5 transition-transform ${
                    reconciledExpanded ? 'rotate-90' : ''
                  }`}
                  strokeWidth={1.5}
                />
              </button>
            </div>

            {reconciledExpanded ? (
              <div className="px-4 pb-2.5 flex flex-col gap-1.5">
                {foldedExternalClues.map((item) => (
                  <div
                    key={item.clueId}
                    className="rounded-lg bg-paper-pill/90 dark:bg-slate-pill/90 border border-hairline-light dark:border-white/8 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[12px]"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="font-mono tabular-nums text-[10.5px] px-1.5 py-0.2 rounded bg-paper-hover dark:bg-graphite-hover text-ink-muted dark:text-muted-pewter shrink-0">
                        {item.adapter || 'lark-cli'} · 0 tok
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          handleOpenSessionPeek({
                            sessionKey: item.sessionKey,
                            title: item.sessionTitle,
                            clueId: item.clueId,
                          })
                        }
                        className="font-medium text-ink-strong dark:text-chalk-ink hover:text-mint-ink dark:hover:text-calibrated-mint truncate cursor-pointer"
                      >
                        {item.sessionTitle}：{item.summary}
                      </button>
                      <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter truncate">
                        · {item.reason}
                      </span>
                    </div>

                    {item.canRestore !== false ? (
                      <button
                        type="button"
                        onClick={() => {
                          void workspace.restoreFoldedClue(item.clueId);
                        }}
                        className="h-6 px-2.5 rounded bg-paper-hover dark:bg-graphite-hover hover:bg-paper-well dark:hover:bg-surface-high border border-hairline-light dark:border-white/10 font-mono text-[11px] text-ink-strong dark:text-chalk-ink inline-flex items-center gap-1 transition-colors cursor-pointer shrink-0"
                      >
                        <Undo2 className="w-3 h-3" strokeWidth={1.5} />
                        <span>恢复待办</span>
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* 3. Zero-Jump Scrollable Chief Situational Stream */}
        <div
          ref={chiefAnchor.scrollerRef}
          onScroll={chiefAnchor.handleScroll}
          className="flex-1 min-h-0 overflow-y-auto viewport-scroller px-5 py-4"
        >
          <div
            ref={chiefAnchor.contentRef}
            className="max-w-reading w-full mx-auto flex flex-col gap-5 pb-2"
          >
            <ClueTray
              clues={data.activeClues}
              processingCount={data.counts.processing}
              onJumpToClue={handleJumpToClue}
              onCleanupStaleClues={() => {
                void workspace.cleanupSessions('stale_clues');
              }}
              onPeekClue={handlePeekClue}
            />

            {focusedRadarCard ? (
              <div className="flex flex-col gap-1.5 msg-enter">
                <div className="flex items-center justify-between px-1 font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter">
                  <span>待办雷达定位 · 单会话闭环卡片</span>
                  <button
                    type="button"
                    onClick={() => setFocusedRadarClueId(null)}
                    className="inline-flex items-center gap-0.5 hover:text-ink-strong dark:hover:text-chalk-ink cursor-pointer"
                  >
                    <X className="w-3 h-3" strokeWidth={1.5} />
                    <span>收起</span>
                  </button>
                </div>
                <ChiefThreadCardItem
                  card={focusedRadarCard}
                  isHighlighted={
                    highlightedCardId === focusedRadarCard.id ||
                    highlightedCardId === focusedRadarCard.clueId
                  }
                  onOpenSessionPeek={handleOpenSessionPeek}
                  onSynthesizeDecision={workspace.synthesizeThreadDecision}
                  onSendDraft={workspace.sendThreadCardDraft}
                  onArchiveCard={async (c) => {
                    await workspace.archiveThreadCard(c);
                    setFocusedRadarClueId(null);
                  }}
                  onInvestigateCode={handleInvestigateCardCode}
                  onMuteSession={(sessionKey) => {
                    void workspace.cleanupSessions('selected', [sessionKey]);
                    setFocusedRadarClueId(null);
                  }}
                />
              </div>
            ) : null}

            <RuleProposalBanner
              proposals={data.pendingProposals}
              acceptedNotice={workspace.acceptedProposalNotice}
              onDecide={(proposalId, approve) => {
                void workspace.decideRuleProposal(proposalId, approve);
              }}
            />

            <section className="flex flex-col gap-5">
              {data.chiefMessages.map((msg) => (
                <ConversationMessage
                  key={msg.id}
                  message={msg}
                  twinName={data.twinName}
                  avatarUrl={data.avatarUrl}
                  invertAvatarForTwin={data.invertAvatarForTwin}
                  memoryFeedbackMap={workspace.memoryFeedbackMap}
                  activePeekTarget={selectedPeekTarget}
                  inspectorOpen={inspectorOpen || mobileInspectorOpen}
                  highlightedCardId={highlightedCardId}
                  onMemoryFeedback={(memoryId, fb, label) => {
                    void workspace.submitMemoryFeedback(memoryId, fb, label);
                  }}
                  onOpenSessionPeek={handleOpenSessionPeek}
                  onSynthesizeCardDecision={workspace.synthesizeThreadDecision}
                  onSendCardDraft={workspace.sendThreadCardDraft}
                  onArchiveCard={workspace.archiveThreadCard}
                  onInvestigateCardCode={handleInvestigateCardCode}
                  onMuteCardSession={(sessionKey) => {
                    void workspace.cleanupSessions('selected', [sessionKey]);
                  }}
                  onSelectProactiveOption={(commandText) => {
                    void workspace.sendChiefMessage(commandText);
                  }}
                />
              ))}

              {chiefStream.active ? (
                <ConversationMessage
                  key="live_streaming_chief"
                  message={{
                    id: 'live_streaming_chief',
                    role: 'twin',
                    content: chiefStream.draftText,
                    via: 'desktop',
                    usedMemories: [],
                    createdAt: chiefStream.startedAt || Date.now(),
                  }}
                  twinName={data.twinName}
                  avatarUrl={data.avatarUrl}
                  invertAvatarForTwin={data.invertAvatarForTwin}
                  memoryFeedbackMap={workspace.memoryFeedbackMap}
                  activePeekTarget={selectedPeekTarget}
                  inspectorOpen={inspectorOpen || mobileInspectorOpen}
                  isStreaming
                  statusText={chiefStream.statusText}
                  toolSteps={chiefStream.toolSteps}
                  reasoningPreview={chiefStream.reasoningPreview}
                  onMemoryFeedback={() => {}}
                  onOpenSessionPeek={handleOpenSessionPeek}
                />
              ) : null}

              {!chiefStream.active ? (
                <div className="pt-1 flex flex-wrap items-center gap-2">
                  {QUICK_CHIEF_PROMPTS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => {
                        void workspace.sendChiefMessage(prompt);
                      }}
                      className="h-7 px-3 rounded-full bg-paper-pill dark:bg-slate-pill hover:bg-paper-hover dark:hover:bg-graphite-hover border border-hairline-light dark:border-white/7 text-[12px] text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink inline-flex items-center gap-1.5 transition-all cursor-pointer"
                    >
                      <Sparkles
                        className="w-3 h-3 text-mint-ink dark:text-calibrated-mint shrink-0"
                        strokeWidth={1.5}
                      />
                      <span>{prompt}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </section>
          </div>
        </div>

        {/* Floating Jump-to-Bottom Pill when reading earlier Chief analysis */}
        {!chiefAnchor.followTail ? (
          <div className="absolute bottom-24 left-1/2 -translate-x-1/2 z-20">
            <button
              type="button"
              onClick={chiefAnchor.jumpToBottom}
              className="rounded-full bg-paper-pill/95 dark:bg-slate-pill/95 backdrop-blur-md border border-mint-ink/35 dark:border-calibrated-mint/35 px-3 py-1 shadow-lg font-mono tabular-nums text-[11px] text-mint-ink dark:text-calibrated-mint inline-flex items-center gap-1 hover:underline cursor-pointer"
            >
              <ArrowDown className="w-3 h-3" strokeWidth={1.5} />
              <span>
                {chiefAnchor.unreadBelow > 0
                  ? `${chiefAnchor.unreadBelow} 条新态势回复`
                  : '回到最新态势'}
              </span>
            </button>
          </div>
        ) : null}

        {/* 4. Docked Bottom Chief Composer */}
        <FloatingComposerPill
          docked
          variant="chief"
          sessionKey="__chief__"
          placeholder={UI_COPY.composer.chiefPlaceholder}
          isSending={workspace.isSending}
          onSubmit={workspace.sendChiefMessage}
        />
      </div>

      {/* 5. Slide-Out Right Source Peek & Live-Memory Inspector (Q7) */}
      <LiveContextInspector
        mode="chief"
        isOpen={inspectorOpen}
        isMobileOpen={mobileInspectorOpen}
        onClose={handleCloseInspector}
        workspace={workspace}
        selectedTarget={selectedPeekTarget}
        onSelectTarget={setSelectedPeekTarget}
      />
    </div>
  );
};

export default ChiefHomePage;
