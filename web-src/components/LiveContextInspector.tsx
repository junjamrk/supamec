import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUpRight,
  BellOff,
  Bot,
  Bug,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  CornerDownRight,
  ExternalLink,
  Loader2,
  MapPin,
  PanelRightClose,
  Quote,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  ShieldCheck,
  Terminal,
  Undo2,
  Users,
  X,
} from 'lucide-react';
import { api } from '../api';
import { TIER_SHORT_LABELS, UI_COPY } from '../data/mockData';
import type { TwinWorkspaceState } from '../hooks/useTwinWorkspace';
import type {
  ClueMessageItem,
  ClueRecord,
  EpistemicProbeReceipt,
  FoldedExternalClue,
  SessionTrackingViewData,
} from '../types';
import { ChatBubbleItem } from './ChatBubbleItem';
import type { PeekSessionTarget } from './CluePeekDrawer';
import { buildSocInvestigatePrompt } from './ClueTray';
import { ImageLightbox } from './ImageLightbox';
import { InlineDraftApproval } from './InlineDraftApproval';

export interface SessionInspectorProps {
  readonly mode: 'session';
  readonly isOpen: boolean;
  readonly isMobileOpen: boolean;
  readonly onClose: () => void;
  readonly view: SessionTrackingViewData;
  readonly avatarUrl: string;
  readonly invertAvatarForTwin: boolean;
  readonly visibleClues: readonly ClueRecord[];
  readonly countdownSecondsLeft: Readonly<Record<string, number>>;
  readonly amendingOutboundId: string | null;
  readonly isVerifyingEpistemic: boolean;
  readonly retryingOutboundIds: Readonly<Record<string, boolean>>;
  readonly onStartAmend: (outboundId: string | null) => void;
  readonly onRecallOutbound: (outboundId: string) => void;
  readonly onSubmitAmend: (outboundId: string, text: string) => void;
  readonly onRetryOutbound: (outboundId: string) => void;
  readonly onClueAction: (
    clueId: string,
    action: 'send_draft' | 'ignore' | 'mark_self_replied' | 'teach_auto_similar',
    editedDraft?: string,
  ) => void;
  readonly onVerifyEpistemicNow: () => void;
  readonly onRestoreFoldedClue: (clueId: string) => void;
  readonly onSelectMemberReply?: (target: {
    readonly msgId: string;
    readonly senderName: string;
  }) => void;
}

export interface ChiefInspectorProps {
  readonly mode: 'chief';
  readonly isOpen: boolean;
  readonly isMobileOpen: boolean;
  readonly onClose: () => void;
  readonly workspace: TwinWorkspaceState;
  readonly selectedTarget: PeekSessionTarget | null;
  readonly onSelectTarget: (target: PeekSessionTarget | null) => void;
}

export type LiveContextInspectorProps = SessionInspectorProps | ChiefInspectorProps;

interface RosterMemberItem {
  readonly key: string;
  readonly displayName: string;
  readonly isBot: boolean;
  readonly isSelf: boolean;
  readonly isPlaceholderName: boolean;
  readonly roleSummary: string;
  readonly ownedModules: readonly string[];
  readonly lastActiveAt: number;
  readonly lastMsgId?: string;
  readonly activeStatusLabel: string;
  readonly isRecentOnline: boolean;
  readonly openCommitmentsCount: number;
}

function normalizeAdapterBadge(raw?: string): string {
  if (!raw) return 'lark-cli';
  if (raw === 'bytedcli' || raw === 'meego_workitem' || raw === 'codebase_mr') {
    return 'bytedcli';
  }
  if (raw === 'git' || raw === 'git_ref') {
    return 'git';
  }
  return 'lark-cli';
}

function formatRelativeShort(ts: number): string {
  if (!ts || ts <= 0) return '';
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m 前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h 前`;
  return `${Math.floor(diff / 86_400_000)}d 前`;
}

function formatClock(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function getMonogram(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return '?';
  const chars = Array.from(cleaned);
  const first = chars[0] ?? '?';
  return /^[a-z]$/i.test(first) ? first.toUpperCase() : first;
}

function synthesizeSessionReceipts(view: SessionTrackingViewData): readonly EpistemicProbeReceipt[] {
  if (view.epistemicReceipts && view.epistemicReceipts.length > 0) {
    return view.epistemicReceipts;
  }
  const list: EpistemicProbeReceipt[] = [];
  const socOrTicketClue = view.clues.find((c) => Boolean(c.bugTicketUrl || c.isSocBug));
  if (socOrTicketClue) {
    list.push({
      id: `syn_ticket_${socOrTicketClue.id}`,
      clueId: socOrTicketClue.id,
      sessionKey: view.session.sessionKey,
      adapter: 'bytedcli',
      title: socOrTicketClue.topicLabel || 'Meego 缺陷单实时探针',
      summary:
        socOrTicketClue.status === 'needs_you'
          ? '状态：待处理 · 持续监听工单流转与经办人变更'
          : '状态：已闭环 · 外部工单状态已同步对账',
      statusTone: socOrTicketClue.status === 'needs_you' ? 'amber' : 'mint',
      statusBadge: socOrTicketClue.status === 'needs_you' ? '追踪中' : '已核销',
      externalUrl: socOrTicketClue.bugTicketUrl,
      observedAt: socOrTicketClue.updatedAt,
      tokensUsed: 0,
      evidenceGrade: 'strong',
    });
  }

  for (const clue of view.clues) {
    for (const mem of clue.usedMemories) {
      list.push({
        id: `syn_mem_${mem.id}`,
        clueId: clue.id,
        sessionKey: view.session.sessionKey,
        adapter: mem.trustTier === 'verified_code' ? 'git' : 'bytedcli',
        title: mem.summary,
        summary:
          mem.citations.length > 0
            ? `已对齐出处：${mem.citations.join(' · ')}`
            : '固态决策锚点已校验有效',
        statusTone: 'mint',
        statusBadge: mem.verifyState === 'healed' ? '已自愈' : '有效',
        observedAt: mem.occurredAt,
        tokensUsed: 0,
        evidenceGrade: 'strong',
      });
    }
  }

  list.push({
    id: `syn_lark_${view.session.sessionKey}`,
    sessionKey: view.session.sessionKey,
    adapter: 'lark-cli',
    title: '飞书外部动作对账',
    summary: '实时核验手机端表态确认、已读水位与跨私聊结案状态',
    statusTone: 'mint',
    statusBadge: 'L0 在线',
    resolutionNote: '指纹未变时 0 模型调用 · 指数退避保活',
    observedAt: view.session.updatedAt || Date.now(),
    tokensUsed: 0,
    evidenceGrade: 'strong',
  });

  return list;
}

function buildRosterMembers(view: SessionTrackingViewData): readonly RosterMemberItem[] {
  const map = new Map<string, RosterMemberItem>();

  for (const [dirKey, profile] of Object.entries(view.peopleDirectory)) {
    const key = profile.personId || profile.displayName || dirKey;
    const isOnline = Boolean(profile.isOnline);
    map.set(key, {
      key,
      displayName: profile.displayName || dirKey,
      isBot: false,
      isSelf: false,
      isPlaceholderName: profile.displayName === '群成员',
      roleSummary: profile.roleSummary || '飞书协作同事',
      ownedModules: profile.ownedModules,
      lastActiveAt: profile.lastActiveAt ?? 0,
      activeStatusLabel:
        profile.activeStatusLabel ||
        (isOnline
          ? '活跃中'
          : profile.lastActiveAt
            ? formatRelativeShort(profile.lastActiveAt)
            : '已同步'),
      isRecentOnline: isOnline,
      openCommitmentsCount: profile.openCommitments.length,
    });
  }

  for (const msg of view.timelineMessages) {
    const isSelf = msg.senderRole === 'self' || msg.senderRole === 'twin_delegated';
    const lookupByName = view.peopleDirectory[msg.senderName];
    const lookupById = msg.senderId ? view.peopleDirectory[msg.senderId] : undefined;
    const matchedProfile = lookupById ?? lookupByName;
    const key =
      matchedProfile?.personId ||
      msg.senderId ||
      (isSelf ? '__self__' : `name:${msg.senderName}`);

    const existing = map.get(key);
    const latestTs = Math.max(existing?.lastActiveAt ?? 0, msg.occurredAt);
    const recent = Date.now() - latestTs <= 15 * 60_000;
    const displayName = isSelf
      ? '你（本人 / 分身）'
      : matchedProfile?.displayName || existing?.displayName || msg.senderName;
    const isPlaceholder = displayName === '群成员';

    map.set(key, {
      key,
      displayName: isPlaceholder
        ? `待实名核验 · ${(msg.senderId ?? msg.msgId).slice(-4)}`
        : displayName,
      isBot: msg.senderRole === 'bot',
      isSelf,
      isPlaceholderName: isPlaceholder,
      roleSummary: isSelf
        ? '当前主账号'
        : matchedProfile?.roleSummary ||
          existing?.roleSummary ||
          (msg.senderRole === 'bot' ? '飞书通知机器人' : '群内发言成员'),
      ownedModules: matchedProfile?.ownedModules ?? existing?.ownedModules ?? [],
      lastActiveAt: latestTs,
      lastMsgId: msg.msgId,
      activeStatusLabel: recent ? '活跃中' : formatRelativeShort(latestTs),
      isRecentOnline: recent,
      openCommitmentsCount:
        matchedProfile?.openCommitments.length ?? existing?.openCommitmentsCount ?? 0,
    });
  }

  return Array.from(map.values()).sort((a, b) => {
    if (a.isSelf !== b.isSelf) return a.isSelf ? 1 : -1;
    if (a.isRecentOnline !== b.isRecentOnline) return a.isRecentOnline ? -1 : 1;
    return b.lastActiveAt - a.lastActiveAt;
  });
}

const ProbeReceiptCard: React.FC<{
  readonly receipt: EpistemicProbeReceipt;
}> = ({ receipt }) => {
  const adapterTag = normalizeAdapterBadge(receipt.adapter);
  const dotClass =
    receipt.statusTone === 'vermilion'
      ? 'bg-vermilion-ink dark:bg-muted-vermilion'
      : receipt.statusTone === 'amber'
        ? 'bg-amber-ink dark:bg-safety-amber'
        : 'bg-mint-ink dark:bg-calibrated-mint';
  const titleColorClass =
    receipt.statusTone === 'vermilion'
      ? 'text-vermilion-ink dark:text-muted-vermilion'
      : receipt.statusTone === 'amber'
        ? 'text-amber-ink dark:text-safety-amber'
        : 'text-mint-ink dark:text-calibrated-mint';

  return (
    <div className="rounded-lg bg-paper-canvas/85 dark:bg-obsidian-canvas/75 border border-hairline-light dark:border-white/7 px-3 py-2.5 flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          {receipt.externalUrl ? (
            <a
              href={receipt.externalUrl}
              target="_blank"
              rel="noreferrer"
              className={`font-mono text-[12px] font-medium truncate hover:underline inline-flex items-center gap-1 ${titleColorClass}`}
            >
              <span className="truncate">{receipt.title}</span>
              <ExternalLink className="w-2.5 h-2.5 shrink-0" strokeWidth={1.5} />
            </a>
          ) : (
            <span className={`font-mono text-[12px] font-medium truncate ${titleColorClass}`}>
              {receipt.title}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <span className="font-mono text-[10px] px-1.5 py-0.2 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-ink-muted dark:text-muted-pewter">
            {adapterTag}
          </span>
          <span className="font-mono text-[10px] px-1.5 py-0.2 rounded bg-mint-ink/10 dark:bg-calibrated-mint/12 text-mint-ink dark:text-calibrated-mint">
            {receipt.tokensUsed ?? 0} tok
          </span>
        </div>
      </div>

      <div className="flex items-start gap-1.5 text-[12px] leading-snug text-ink-body dark:text-on-surface">
        <span className={`w-1.5 h-1.5 rounded-full mt-1.5 shrink-0 ${dotClass}`} />
        <span className="flex-1 break-words">
          {receipt.summary}
          {receipt.observedAt ? (
            <span className="ml-1.5 font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter">
              ({formatRelativeShort(receipt.observedAt)})
            </span>
          ) : null}
        </span>
      </div>

      {receipt.resolutionNote ? (
        <div className="pl-3 flex items-center gap-1 font-mono text-[10.5px] text-mint-ink dark:text-calibrated-mint">
          <CornerDownRight className="w-3 h-3 shrink-0" strokeWidth={1.5} />
          <span className="truncate">{receipt.resolutionNote}</span>
        </div>
      ) : null}
    </div>
  );
};

const FoldedClueItemCard: React.FC<{
  readonly item: FoldedExternalClue;
  readonly onRestore: (clueId: string) => void;
}> = ({ item, onRestore }) => {
  const adapterTag = normalizeAdapterBadge(item.adapter);
  return (
    <div className="rounded-lg bg-mint-ink/6 dark:bg-calibrated-mint/8 border border-mint-ink/20 dark:border-calibrated-mint/20 px-3 py-2 flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[11px] font-medium text-mint-ink dark:text-calibrated-mint truncate">
          已自动折叠 · {item.sessionTitle}
        </span>
        <span className="font-mono text-[10px] px-1.5 py-0.2 rounded bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/8 text-ink-muted dark:text-muted-pewter shrink-0">
          {adapterTag} · 0 tok
        </span>
      </div>

      <p className="text-[12px] text-ink-strong dark:text-chalk-ink line-clamp-2">
        {item.summary}
      </p>

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <span className="font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter truncate">
          {item.reason}
        </span>

        {item.canRestore !== false ? (
          <button
            type="button"
            onClick={() => onRestore(item.clueId)}
            className="h-6 px-2 rounded bg-paper-pill dark:bg-slate-pill hover:bg-paper-hover dark:hover:bg-graphite-hover border border-hairline-light dark:border-white/10 font-mono text-[10.5px] text-ink-strong dark:text-chalk-ink inline-flex items-center gap-1 transition-colors cursor-pointer shrink-0"
          >
            <Undo2 className="w-2.5 h-2.5" strokeWidth={1.5} />
            <span>恢复待办</span>
          </button>
        ) : null}
      </div>
    </div>
  );
};

const SessionInspectorContent: React.FC<SessionInspectorProps> = ({
  onClose,
  view,
  visibleClues,
  countdownSecondsLeft,
  amendingOutboundId,
  isVerifyingEpistemic,
  retryingOutboundIds,
  onStartAmend,
  onRecallOutbound,
  onSubmitAmend,
  onRetryOutbound,
  onClueAction,
  onVerifyEpistemicNow,
  onRestoreFoldedClue,
  onSelectMemberReply,
}) => {
  const [activeTab, setActiveTab] = useState<'decisions' | 'members'>('decisions');
  const [amendBuffer, setAmendBuffer] = useState('');
  const [memberFilter, setMemberFilter] = useState('');

  const receipts = useMemo(() => synthesizeSessionReceipts(view), [view]);
  const foldedClues = view.foldedExternalClues ?? [];
  const rosterMembers = useMemo(() => buildRosterMembers(view), [view]);

  const activeDelegated = useMemo(
    () =>
      view.topDeltaSummary.delegatedActions.filter(
        (d) =>
          d.status === 'countdown' ||
          d.status === 'pending_ack' ||
          d.status === 'send_failed',
      ),
    [view.topDeltaSummary.delegatedActions],
  );

  const failedBubbleOutbounds = useMemo(() => {
    const knownIds = new Set(activeDelegated.map((d) => d.outboundId));
    return view.timelineMessages.filter((m) => {
      if (m.senderRole !== 'twin_delegated' || m.deliveryStatus !== 'send_failed') {
        return false;
      }
      const key = m.outboundId || m.msgId;
      return !knownIds.has(key);
    });
  }, [activeDelegated, view.timelineMessages]);

  const filteredRoster = useMemo(() => {
    const q = memberFilter.trim().toLowerCase();
    if (!q) return rosterMembers;
    return rosterMembers.filter(
      (m) =>
        m.displayName.toLowerCase().includes(q) ||
        m.roleSummary.toLowerCase().includes(q) ||
        m.ownedModules.some((mod) => mod.toLowerCase().includes(q)),
    );
  }, [memberFilter, rosterMembers]);

  const decisionBadgeCount =
    visibleClues.length + activeDelegated.length + failedBubbleOutbounds.length;

  const onlineRosterCount = rosterMembers.filter((m) => m.isRecentOnline).length;
  const displayMemberTotal = Math.max(view.session.memberCount, rosterMembers.length);

  return (
    <>
      <header className="h-12 shrink-0 px-3 border-b border-hairline-light dark:border-white/8 flex items-center justify-between gap-2">
        <div
          role="tablist"
          aria-label="会话检视面板切换"
          className="inline-flex items-center p-0.5 rounded-lg bg-paper-well dark:bg-obsidian-canvas border border-hairline-light dark:border-white/8 min-w-0"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'decisions'}
            onClick={() => setActiveTab('decisions')}
            className={`h-7 px-2.5 rounded-md text-[12px] inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
              activeTab === 'decisions'
                ? 'bg-paper-pill dark:bg-slate-pill text-ink-strong dark:text-chalk-ink font-medium border border-mint-ink/30 dark:border-calibrated-mint/30'
                : 'text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink'
            }`}
          >
            <span>决策与活知识</span>
            {decisionBadgeCount > 0 ? (
              <span className="font-mono text-[10.5px] px-1.5 py-0.2 rounded bg-mint-ink/15 dark:bg-calibrated-mint/18 text-mint-ink dark:text-calibrated-mint">
                {decisionBadgeCount}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'members'}
            onClick={() => setActiveTab('members')}
            className={`h-7 px-2.5 rounded-md text-[12px] inline-flex items-center gap-1 transition-colors cursor-pointer ${
              activeTab === 'members'
                ? 'bg-paper-pill dark:bg-slate-pill text-ink-strong dark:text-chalk-ink font-medium border border-mint-ink/30 dark:border-calibrated-mint/30'
                : 'text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink'
            }`}
          >
            <span>群成员名册</span>
            <span className="font-mono text-[10.5px] opacity-80">
              ({displayMemberTotal})
            </span>
          </button>
        </div>

        <button
          type="button"
          onClick={onClose}
          title="收起右侧检视面板 (⌘⇧I)"
          className="p-1.5 rounded-lg text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink hover:bg-paper-hover dark:hover:bg-graphite-hover transition-colors cursor-pointer shrink-0"
        >
          <PanelRightClose className="w-4 h-4" strokeWidth={1.5} />
        </button>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto p-3 flex flex-col gap-3">
        {activeTab === 'decisions' ? (
          <>
            {/* 1. Pending Drafts */}
            <section className="rounded-xl bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7 p-3 flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span
                    className={`w-2 h-2 rounded-full ${
                      visibleClues.length > 0
                        ? 'bg-amber-ink dark:bg-safety-amber'
                        : 'bg-mint-ink dark:bg-calibrated-mint'
                    }`}
                  />
                  <span className="text-[12.5px] font-medium text-ink-strong dark:text-chalk-ink">
                    待确认草稿
                  </span>
                </div>
                <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-amber-ink/12 dark:bg-safety-amber/15 border border-amber-ink/25 dark:border-safety-amber/25 text-amber-ink dark:text-safety-amber">
                  AUTONOMY: {TIER_SHORT_LABELS[view.effectiveTier]}
                </span>
              </div>

              {visibleClues.length === 0 ? (
                <p className="text-[12px] leading-relaxed text-ink-muted dark:text-muted-pewter">
                  当前会话无待确认草稿。分身拦截到的高优 @你 请求将在此独立呈现，不再挤压左侧对话视口。
                </p>
              ) : (
                <div className="flex flex-col gap-2.5">
                  {visibleClues.map((clue) => (
                    <InlineDraftApproval
                      key={clue.id}
                      clue={clue}
                      onAction={onClueAction}
                    />
                  ))}
                </div>
              )}
            </section>

            {/* 2. Outbound Delivery Status & Recall Queue */}
            {activeDelegated.length > 0 ||
            failedBubbleOutbounds.length > 0 ||
            view.topDeltaSummary.unfulfilledCommitments.length > 0 ? (
              <section className="rounded-xl bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7 p-3 flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-ink-strong dark:text-chalk-ink">
                    <Clock
                      className="w-3.5 h-3.5 text-amber-ink dark:text-safety-amber"
                      strokeWidth={1.5}
                    />
                    <span>外发队列与异常恢复</span>
                  </span>
                  <span className="font-mono text-[10px] text-ink-muted dark:text-muted-pewter">
                    OUTBOX_GUARD
                  </span>
                </div>

                {activeDelegated.map((act) => {
                  const secs = countdownSecondsLeft[act.outboundId];
                  const isAmending = amendingOutboundId === act.outboundId;
                  const isFailed =
                    act.status === 'send_failed' || act.deliveryStatus === 'send_failed';
                  const isRetrying = Boolean(retryingOutboundIds[act.outboundId]);

                  if (isFailed) {
                    return (
                      <div
                        key={act.outboundId}
                        className="rounded-lg bg-vermilion-ink/10 dark:bg-muted-vermilion/14 border border-vermilion-ink/30 dark:border-muted-vermilion/30 p-2.5 flex flex-col gap-2"
                      >
                        <div className="flex items-start gap-1.5 text-[12px] text-vermilion-ink dark:text-muted-vermilion font-medium">
                          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" strokeWidth={1.5} />
                          <span className="break-words">
                            代发未送达：{act.deliveryError || '缺少飞书服务端回执'}
                          </span>
                        </div>
                        <p className="text-[12px] text-ink-body dark:text-on-surface line-clamp-2">
                          {act.text}
                        </p>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isRetrying}
                            onClick={() => onRetryOutbound(act.outboundId)}
                            className="h-6 px-2.5 rounded bg-vermilion-ink dark:bg-muted-vermilion text-paper-canvas dark:text-chalk-ink font-mono text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                          >
                            <RotateCcw
                              className={`w-3 h-3 ${isRetrying ? 'animate-spin' : ''}`}
                              strokeWidth={1.5}
                            />
                            <span>{isRetrying ? '重试中' : '一键重试'}</span>
                          </button>
                          <a
                            href={view.feishuDeepLink}
                            target="_blank"
                            rel="noreferrer"
                            className="h-6 px-2.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/10 font-mono text-[11px] text-ink-strong dark:text-chalk-ink inline-flex items-center gap-1"
                          >
                            <span>飞书打开</span>
                            <ExternalLink className="w-2.5 h-2.5" strokeWidth={1.5} />
                          </a>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={act.outboundId}
                      className="rounded-lg bg-paper-canvas/85 dark:bg-obsidian-canvas/75 border border-hairline-light dark:border-white/8 p-2.5 flex flex-col gap-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[11px] text-amber-ink dark:text-safety-amber">
                          {act.status === 'countdown'
                            ? `60s 可撤回缓冲${
                                typeof secs === 'number' && secs > 0 ? ` (${secs}s)` : ''
                              }`
                            : '发送核验中 · 等待回执'}
                        </span>
                        <div className="flex items-center gap-1">
                          {act.canRecall ? (
                            <button
                              type="button"
                              onClick={() => onRecallOutbound(act.outboundId)}
                              className="h-6 px-2 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 font-mono text-[11px] text-vermilion-ink dark:text-muted-vermilion cursor-pointer"
                            >
                              {UI_COPY.session.recallBtn}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            onClick={() =>
                              onStartAmend(isAmending ? null : act.outboundId)
                            }
                            className="h-6 px-2 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 font-mono text-[11px] text-ink-strong dark:text-chalk-ink cursor-pointer"
                          >
                            {UI_COPY.session.amendBtn}
                          </button>
                        </div>
                      </div>

                      <p className="text-[12px] text-ink-body dark:text-on-surface break-words">
                        {act.text}
                      </p>

                      {isAmending ? (
                        <div className="flex items-center gap-1.5 pt-0.5">
                          <input
                            type="text"
                            value={amendBuffer}
                            onChange={(e) => setAmendBuffer(e.target.value)}
                            onKeyDown={(e) => {
                              if (
                                e.key === 'Enter' &&
                                !e.nativeEvent.isComposing &&
                                amendBuffer.trim()
                              ) {
                                e.preventDefault();
                                onSubmitAmend(act.outboundId, amendBuffer);
                                setAmendBuffer('');
                              }
                            }}
                            placeholder={UI_COPY.session.amendPromptPlaceholder}
                            className="flex-1 h-7 px-2 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/10 text-[12px] text-ink-strong dark:text-chalk-ink outline-none"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              onSubmitAmend(act.outboundId, amendBuffer);
                              setAmendBuffer('');
                            }}
                            className="h-7 px-2.5 rounded bg-mint-ink dark:bg-calibrated-mint text-paper-canvas dark:text-obsidian-canvas text-[11.5px] font-medium cursor-pointer"
                          >
                            {UI_COPY.session.amendConfirmBtn}
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}

                {failedBubbleOutbounds.map((msg) => {
                  const key = msg.outboundId || msg.msgId;
                  const isRetrying = Boolean(retryingOutboundIds[key]);
                  return (
                    <div
                      key={key}
                      className="rounded-lg bg-vermilion-ink/10 dark:bg-muted-vermilion/14 border border-vermilion-ink/30 dark:border-muted-vermilion/30 p-2.5 flex flex-col gap-2"
                    >
                      <div className="flex items-start gap-1.5 text-[12px] text-vermilion-ink dark:text-muted-vermilion font-medium">
                        <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" strokeWidth={1.5} />
                        <span className="break-words">
                          代发未送达：{msg.deliveryError || '缺少飞书服务端 om_ 回执'}
                        </span>
                      </div>
                      <p className="text-[12px] text-ink-body dark:text-on-surface line-clamp-2">
                        {msg.text}
                      </p>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isRetrying}
                          onClick={() => onRetryOutbound(key)}
                          className="h-6 px-2.5 rounded bg-vermilion-ink dark:bg-muted-vermilion text-paper-canvas dark:text-chalk-ink font-mono text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                        >
                          <RotateCcw
                            className={`w-3 h-3 ${isRetrying ? 'animate-spin' : ''}`}
                            strokeWidth={1.5}
                          />
                          <span>{isRetrying ? '重试中' : '一键重试'}</span>
                        </button>
                        <a
                          href={view.feishuDeepLink}
                          target="_blank"
                          rel="noreferrer"
                          className="h-6 px-2.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/10 font-mono text-[11px] text-ink-strong dark:text-chalk-ink inline-flex items-center gap-1"
                        >
                          <span>飞书打开</span>
                          <ExternalLink className="w-2.5 h-2.5" strokeWidth={1.5} />
                        </a>
                      </div>
                    </div>
                  );
                })}

                {view.topDeltaSummary.unfulfilledCommitments.map((c) => (
                  <div
                    key={c.id}
                    className="rounded-lg bg-paper-canvas/70 dark:bg-obsidian-canvas/60 border border-hairline-light dark:border-white/6 px-2.5 py-2 flex items-baseline justify-between gap-2 text-[12px]"
                  >
                    <span className="font-mono text-[10.5px] text-amber-ink dark:text-safety-amber shrink-0">
                      未履约承诺
                    </span>
                    <span className="text-ink-strong dark:text-chalk-ink truncate">
                      {c.summary}
                    </span>
                  </div>
                ))}
              </section>
            ) : null}

            {/* 3. Live Epistemic Probes (L0 Zero Token) */}
            <section className="rounded-xl bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7 p-3 flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <ShieldCheck
                    className="w-3.5 h-3.5 text-mint-ink dark:text-calibrated-mint shrink-0"
                    strokeWidth={1.5}
                  />
                  <span className="text-[12.5px] font-medium text-ink-strong dark:text-chalk-ink truncate">
                    活知识实时核验凭证
                  </span>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-ink-muted dark:text-muted-pewter">
                    L0 零 Token
                  </span>
                  <button
                    type="button"
                    disabled={isVerifyingEpistemic}
                    onClick={onVerifyEpistemicNow}
                    title="立即触发 L0 确定性外部探针复核"
                    className="h-6 px-2 rounded bg-paper-hover dark:bg-graphite-hover hover:bg-paper-well dark:hover:bg-surface-high border border-hairline-light dark:border-white/8 font-mono text-[10.5px] text-ink-strong dark:text-chalk-ink inline-flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`w-2.5 h-2.5 ${
                        isVerifyingEpistemic
                          ? 'animate-spin text-mint-ink dark:text-calibrated-mint'
                          : ''
                      }`}
                      strokeWidth={1.5}
                    />
                    <span>立即复核</span>
                  </button>
                </div>
              </div>

              {foldedClues.length > 0 ? (
                <div className="flex flex-col gap-2">
                  {foldedClues.map((fc) => (
                    <FoldedClueItemCard
                      key={fc.clueId}
                      item={fc}
                      onRestore={onRestoreFoldedClue}
                    />
                  ))}
                </div>
              ) : null}

              <div className="flex flex-col gap-2">
                {receipts.map((rcpt) => (
                  <ProbeReceiptCard key={rcpt.id} receipt={rcpt} />
                ))}
              </div>
            </section>
          </>
        ) : (
          /* Tab 2: Group Member Roster */
          <section className="rounded-xl bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7 p-3 flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-ink-strong dark:text-chalk-ink">
                <Users
                  className="w-3.5 h-3.5 text-mint-ink dark:text-calibrated-mint"
                  strokeWidth={1.5}
                />
                <span>群成员实名索引 (Synced)</span>
              </span>
              <span className="font-mono text-[10.5px] text-mint-ink dark:text-calibrated-mint">
                {onlineRosterCount} 位近期活跃
              </span>
            </div>

            <label className="h-7 px-2.5 rounded-lg bg-paper-well dark:bg-obsidian-canvas border border-hairline-light dark:border-white/8 flex items-center gap-1.5">
              <Search
                className="w-3 h-3 text-ink-muted dark:text-muted-pewter shrink-0"
                strokeWidth={1.5}
              />
              <input
                type="text"
                value={memberFilter}
                onChange={(e) => setMemberFilter(e.target.value)}
                placeholder="搜成员真名、职责或模块..."
                className="w-full bg-transparent text-[12px] text-ink-strong dark:text-chalk-ink placeholder:text-ink-muted/70 dark:placeholder:text-muted-pewter/70 focus:outline-none"
              />
              {memberFilter ? (
                <button
                  type="button"
                  onClick={() => setMemberFilter('')}
                  className="text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink cursor-pointer"
                >
                  <X className="w-3 h-3" strokeWidth={1.5} />
                </button>
              ) : null}
            </label>

            <div className="flex flex-col divide-y divide-hairline-light/70 dark:divide-white/6">
              {filteredRoster.map((member) => (
                <div
                  key={member.key}
                  className="py-2.5 flex items-center justify-between gap-2.5 group/member"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-7 h-7 rounded-lg bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/10 flex items-center justify-center font-mono text-[11.5px] font-semibold text-ink-strong dark:text-chalk-ink shrink-0">
                      {member.isBot ? (
                        <Bot className="w-3.5 h-3.5 text-ink-muted dark:text-muted-pewter" strokeWidth={1.5} />
                      ) : (
                        getMonogram(member.displayName)
                      )}
                    </div>

                    <div className="flex flex-col min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-[12.5px] font-medium text-ink-strong dark:text-chalk-ink truncate">
                          {member.displayName}
                        </span>
                        {member.openCommitmentsCount > 0 ? (
                          <span className="font-mono text-[9.5px] px-1 py-0.2 rounded bg-amber-ink/12 dark:bg-safety-amber/15 text-amber-ink dark:text-safety-amber shrink-0">
                            {member.openCommitmentsCount} 承诺
                          </span>
                        ) : null}
                      </div>

                      <span className="font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter truncate">
                        {member.roleSummary}
                        {member.ownedModules.length > 0
                          ? ` · ${member.ownedModules.join(', ')}`
                          : ''}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {!member.isSelf && member.lastMsgId && onSelectMemberReply ? (
                      <button
                        type="button"
                        onClick={() =>
                          onSelectMemberReply({
                            msgId: member.lastMsgId!,
                            senderName: member.displayName,
                          })
                        }
                        className="opacity-0 group-hover/member:opacity-100 h-5 px-1.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/10 font-mono text-[10px] text-ink-strong dark:text-chalk-ink transition-opacity cursor-pointer"
                      >
                        回复
                      </button>
                    ) : null}

                    {member.isRecentOnline ? (
                      <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-mint-ink/12 dark:bg-calibrated-mint/15 text-mint-ink dark:text-calibrated-mint">
                        {member.activeStatusLabel}
                      </span>
                    ) : (
                      <span className="font-mono text-[10.5px] tabular-nums text-ink-muted dark:text-muted-pewter">
                        {member.activeStatusLabel}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>

      <footer className="h-8 shrink-0 px-3 border-t border-hairline-light dark:border-white/7 flex items-center justify-between font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter">
        <span>MEM RECON: ACTIVE</span>
        <span>L0 0-TOK · JIT &lt;=2.8s</span>
      </footer>
    </>
  );
};

function isNonPlaceholderQuote(raw?: string): raw is string {
  const t = raw?.trim();
  if (!t) return false;
  if (
    /^(?:原消息引用|原消息|入库快照|暂无快照|消息已撤回|未找到|（.*）|\(.*\))$/.test(t) ||
    t.includes('原消息在飞书已被撤回') ||
    t.includes('超出拉取窗口') ||
    t.includes('未在当前窗口')
  ) {
    return false;
  }
  return true;
}

function escapeCssId(val: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(val);
  }
  return val.replace(/([^a-zA-Z0-9_-])/g, '\\$1');
}

const ChiefInspectorContent: React.FC<ChiefInspectorProps> = ({
  onClose,
  workspace,
  selectedTarget,
  onSelectTarget,
}) => {
  const navigate = useNavigate();
  const { data } = workspace;

  const pendingClues = useMemo(
    () => data.activeClues.filter((c) => c.status === 'needs_you'),
    [data.activeClues],
  );

  const effectiveTarget: PeekSessionTarget | null = useMemo(() => {
    if (selectedTarget) return selectedTarget;
    const topClue = pendingClues[0];
    if (topClue) {
      const lastMsg = topClue.messages[topClue.messages.length - 1];
      return {
        sessionKey: topClue.sessionKey,
        title: topClue.sessionTitle,
        clueId: topClue.id,
        anchorMsgId: topClue.triggerMsgId,
        quoteSnapshot: topClue.triggerQuoteSnapshot || lastMsg?.text || topClue.summary,
        anchorSenderName: topClue.triggerSenderName,
        anchorOccurredAt: lastMsg?.occurredAt ?? topClue.updatedAt,
      };
    }
    const firstRecent = data.recentFeishuSessions?.[0] ?? data.pinnedSessions[0];
    if (firstRecent) {
      return {
        sessionKey: firstRecent.sessionKey,
        title: firstRecent.title,
      };
    }
    return null;
  }, [data.pinnedSessions, data.recentFeishuSessions, pendingClues, selectedTarget]);

  const activeSessionKey = effectiveTarget?.sessionKey ?? null;
  const targetAnchorMsgId = effectiveTarget?.anchorMsgId;
  const targetIdentityKey = `${activeSessionKey ?? ''}::${targetAnchorMsgId ?? ''}`;

  const [sessionView, setSessionView] = useState<SessionTrackingViewData | null>(null);
  const [loading, setLoading] = useState(false);
  const [quickReply, setQuickReply] = useState('');
  const [sendingReply, setSendingReply] = useState(false);
  const [sentBanner, setSentBanner] = useState(false);
  const [newLiveCount, setNewLiveCount] = useState(0);
  const [probesExpanded, setProbesExpanded] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; alt?: string } | null>(
    null,
  );

  const timelineScrollerRef = useRef<HTMLDivElement | null>(null);
  const prevTargetKeyRef = useRef<string>('');
  const initialAnchorScrolledRef = useRef<boolean>(false);
  const isLockedOnAnchorRef = useRef<boolean>(false);
  const baselineMsgIdsRef = useRef<Set<string> | null>(null);

  // Fetch on open AND refresh silently on SSE workspace.data updates WITHOUT resetting scroll position
  useEffect(() => {
    const isTargetSwitch = prevTargetKeyRef.current !== targetIdentityKey;
    if (isTargetSwitch) {
      prevTargetKeyRef.current = targetIdentityKey;
      setQuickReply('');
      setSentBanner(false);
      setNewLiveCount(0);
      initialAnchorScrolledRef.current = false;
      baselineMsgIdsRef.current = null;
      isLockedOnAnchorRef.current = Boolean(targetAnchorMsgId);
    }

    if (!activeSessionKey) {
      setSessionView(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    if (isTargetSwitch) {
      setLoading(true);
    }

    if (workspace.isOnline) {
      void api
        .getSessionView(activeSessionKey, targetAnchorMsgId)
        .then((res) => {
          if (!cancelled) setSessionView(res.view);
        })
        .catch(() => {
          if (!cancelled && isTargetSwitch) setSessionView(null);
        })
        .finally(() => {
          if (!cancelled && isTargetSwitch) setLoading(false);
        });
    } else {
      if (isTargetSwitch) {
        setSessionView(null);
        setLoading(false);
      }
    }

    return () => {
      cancelled = true;
    };
  }, [activeSessionKey, targetAnchorMsgId, targetIdentityKey, workspace.isOnline]);

  const effectiveClue: ClueRecord | null = useMemo(() => {
    if (!activeSessionKey) return null;
    if (effectiveTarget?.clueId) {
      const exact = data.activeClues.find((c) => c.id === effectiveTarget.clueId);
      if (exact) return exact;
    }
    return (
      data.activeClues.find(
        (c) => c.sessionKey === activeSessionKey && c.status === 'needs_you',
      ) ??
      sessionView?.clues.find((c) => c.status === 'needs_you') ??
      null
    );
  }, [activeSessionKey, data.activeClues, effectiveTarget?.clueId, sessionView?.clues]);

  const matchedChiefCitation = useMemo(() => {
    if (!activeSessionKey) return undefined;
    for (let i = data.chiefMessages.length - 1; i >= 0; i -= 1) {
      const msg = data.chiefMessages[i];
      if (!msg?.citations) continue;
      if (targetAnchorMsgId) {
        const exact = msg.citations.find((c) => c.msgId === targetAnchorMsgId);
        if (exact) return exact;
      }
      const bySession = msg.citations.find((c) => c.sessionKey === activeSessionKey);
      if (bySession) return bySession;
    }
    return undefined;
  }, [activeSessionKey, data.chiefMessages, targetAnchorMsgId]);

  const displayTitle =
    sessionView?.session.title ||
    effectiveClue?.sessionTitle ||
    matchedChiefCitation?.sessionTitle ||
    effectiveTarget?.title ||
    activeSessionKey ||
    '原现场速览';

  const isSoc = Boolean(
    effectiveClue?.isSocBug ||
      effectiveClue?.category === 'soc_bug' ||
      sessionView?.session.sessionTag === 'soc_bug',
  );

  const messages: readonly ClueMessageItem[] = useMemo(() => {
    if (sessionView && sessionView.timelineMessages.length > 0) {
      return sessionView.timelineMessages;
    }
    if (effectiveClue && effectiveClue.messages.length > 0) {
      return effectiveClue.messages;
    }
    return [];
  }, [effectiveClue, sessionView]);

  const resolvedAnchor = useMemo(() => {
    const serverAnchor = sessionView?.anchorCitation;
    const msgId =
      serverAnchor?.msgId ||
      effectiveTarget?.anchorMsgId ||
      matchedChiefCitation?.msgId ||
      effectiveClue?.triggerMsgId;
    const senderName =
      serverAnchor?.senderName ||
      effectiveTarget?.anchorSenderName ||
      matchedChiefCitation?.senderName ||
      effectiveClue?.triggerSenderName;
    const occurredAt =
      serverAnchor?.occurredAt ||
      effectiveTarget?.anchorOccurredAt ||
      matchedChiefCitation?.occurredAt ||
      effectiveClue?.updatedAt;
    const quoteSnapshot =
      (isNonPlaceholderQuote(effectiveTarget?.quoteSnapshot)
        ? effectiveTarget.quoteSnapshot.trim()
        : undefined) ||
      (isNonPlaceholderQuote(serverAnchor?.quoteSnapshot)
        ? serverAnchor.quoteSnapshot.trim()
        : undefined) ||
      (isNonPlaceholderQuote(matchedChiefCitation?.quoteSnapshot)
        ? matchedChiefCitation.quoteSnapshot.trim()
        : undefined) ||
      effectiveClue?.triggerQuoteSnapshot ||
      effectiveClue?.summary;
    return {
      msgId,
      senderName,
      occurredAt,
      quoteSnapshot,
      serverFoundFlag: serverAnchor?.foundInTimeline,
    };
  }, [effectiveClue, effectiveTarget, matchedChiefCitation, sessionView?.anchorCitation]);

  const foundInMessages = useMemo(() => {
    if (!resolvedAnchor.msgId) return true;
    return messages.some((m) => m.msgId === resolvedAnchor.msgId);
  }, [messages, resolvedAnchor.msgId]);

  const isMissingFromTimeline = Boolean(
    resolvedAnchor.msgId &&
      (resolvedAnchor.serverFoundFlag === false || (!loading && !foundInMessages)),
  );

  // Exact Target Bubble Scroll Lock + Non-Jumping Live SSE Arrival Tracking
  useEffect(() => {
    if (loading) return;
    const scroller = timelineScrollerRef.current;
    if (!scroller) return;

    if (!initialAnchorScrolledRef.current) {
      baselineMsgIdsRef.current = new Set(messages.map((m) => m.msgId));
      initialAnchorScrolledRef.current = true;

      window.requestAnimationFrame(() => {
        const container = timelineScrollerRef.current;
        if (!container) return;
        if (resolvedAnchor.msgId && foundInMessages) {
          const targetEl = container.querySelector(
            `#msg-${escapeCssId(resolvedAnchor.msgId)}`,
          ) as HTMLElement | null;
          if (targetEl) {
            const targetTop =
              targetEl.offsetTop - Math.max(24, (container.clientHeight - targetEl.offsetHeight) / 3);
            container.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
            isLockedOnAnchorRef.current = true;
            return;
          }
        }
        if (isMissingFromTimeline) {
          container.scrollTop = 0;
          isLockedOnAnchorRef.current = true;
          return;
        }
        container.scrollTop = container.scrollHeight;
      });
      return;
    }

    const baseline = baselineMsgIdsRef.current ?? new Set<string>();
    const newlyArrived = messages.filter(
      (m) => !baseline.has(m.msgId) && !m.msgId.startsWith('self_'),
    );
    if (newlyArrived.length === 0) return;

    const distFromBottom =
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;

    if (isLockedOnAnchorRef.current || distFromBottom > 48) {
      setNewLiveCount(newlyArrived.length);
    } else {
      baselineMsgIdsRef.current = new Set(messages.map((m) => m.msgId));
      window.requestAnimationFrame(() => {
        if (timelineScrollerRef.current) {
          timelineScrollerRef.current.scrollTop =
            timelineScrollerRef.current.scrollHeight;
        }
      });
    }
  }, [foundInMessages, isMissingFromTimeline, loading, messages, resolvedAnchor.msgId]);

  const handleTimelineScroll = () => {
    const scroller = timelineScrollerRef.current;
    if (!scroller || newLiveCount === 0) return;
    const distFromBottom =
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    if (distFromBottom < 20) {
      baselineMsgIdsRef.current = new Set(messages.map((m) => m.msgId));
      isLockedOnAnchorRef.current = false;
      setNewLiveCount(0);
    }
  };

  const handleJumpToLatestLive = () => {
    const scroller = timelineScrollerRef.current;
    baselineMsgIdsRef.current = new Set(messages.map((m) => m.msgId));
    isLockedOnAnchorRef.current = false;
    setNewLiveCount(0);
    scroller?.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
  };

  const chiefProbeReceipts = useMemo(() => {
    const matchedGlobal = (data.epistemicReceipts ?? []).filter(
      (r) =>
        (activeSessionKey && r.sessionKey === activeSessionKey) ||
        (effectiveClue && r.clueId === effectiveClue.id),
    );
    const fromSession = sessionView?.epistemicReceipts ?? [];
    const merged = [...matchedGlobal];
    for (const r of fromSession) {
      if (!merged.some((x) => x.id === r.id)) {
        merged.push(r);
      }
    }
    if (merged.length > 0) return merged;

    const fallbackList: EpistemicProbeReceipt[] = [];
    if (effectiveClue?.bugTicketUrl || isSoc) {
      fallbackList.push({
        id: `chief_soc_${effectiveClue?.id ?? 'active'}`,
        adapter: 'bytedcli',
        title: effectiveClue?.topicLabel || 'Meego 缺陷单实时状态',
        summary: effectiveClue?.summary || '正在追踪缺陷修复排期与经办人变更',
        statusTone: 'vermilion',
        statusBadge: '待修复',
        externalUrl: effectiveClue?.bugTicketUrl,
        observedAt: effectiveClue?.updatedAt ?? Date.now(),
        tokensUsed: 0,
      });
    }
    fallbackList.push({
      id: `chief_lark_${activeSessionKey ?? 'none'}`,
      adapter: 'lark-cli',
      title: '飞书群内状态对账',
      summary:
        effectiveClue?.status === 'needs_you'
          ? `尚未检测到本人回复或表态确认 · 触发人 ${effectiveClue.triggerSenderName}`
          : '飞书消息已读与表态水位实时同步中',
      statusTone: effectiveClue?.status === 'needs_you' ? 'amber' : 'mint',
      statusBadge: effectiveClue?.status === 'needs_you' ? '待回应' : '已同步',
      observedAt: effectiveClue?.updatedAt ?? Date.now(),
      tokensUsed: 0,
    });
    return fallbackList;
  }, [activeSessionKey, data.epistemicReceipts, effectiveClue, isSoc, sessionView?.epistemicReceipts]);

  const sessionFoldedClues = useMemo(
    () =>
      (data.foldedExternalClues ?? []).filter(
        (f) => !activeSessionKey || f.sessionKey === activeSessionKey,
      ),
    [activeSessionKey, data.foldedExternalClues],
  );

  const handleInvestigate = () => {
    if (!activeSessionKey) return;
    const prompt = effectiveClue
      ? buildSocInvestigatePrompt(effectiveClue)
      : `请帮我结合飞书会话「${displayTitle}」（${activeSessionKey}）的近期讨论排查相关代码根因与解决方案：\n` +
        messages
          .slice(-6)
          .map((m) => `${m.senderName}: ${m.text.slice(0, 120)}`)
          .join('\n');
    navigate(`/partner?investigate=${encodeURIComponent(prompt)}`);
  };

  const handleQuickSend = async () => {
    const text = quickReply.trim();
    if (!text || !activeSessionKey || sendingReply) return;
    setSendingReply(true);
    try {
      if (workspace.isOnline) {
        const res = await api.sendSelfInSession(
          activeSessionKey,
          text,
          resolvedAnchor.msgId,
        );
        baselineMsgIdsRef.current = new Set(res.view.timelineMessages.map((m) => m.msgId));
        setSessionView(res.view);
        void workspace.refresh();
      } else {
        const localMsg: ClueMessageItem = {
          msgId: `self_${Date.now()}`,
          senderName: '你',
          senderRole: 'self',
          text,
          occurredAt: Date.now(),
        };
        setSessionView((prev) =>
          prev
            ? { ...prev, timelineMessages: [...prev.timelineMessages, localMsg] }
            : prev,
        );
      }
      setQuickReply('');
      setSentBanner(true);
      window.setTimeout(() => setSentBanner(false), 2500);
    } finally {
      setSendingReply(false);
    }
  };

  return (
    <>
      {/* 1. Drawer Top Bar */}
      <header className="px-3.5 py-2.5 shrink-0 border-b border-hairline-light dark:border-white/8 flex items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${
                isSoc
                  ? 'bg-vermilion-ink dark:bg-muted-vermilion'
                  : 'bg-mint-ink dark:bg-calibrated-mint'
              }`}
            />
            <span className="text-[12.5px] font-semibold text-ink-strong dark:text-chalk-ink shrink-0">
              原现场速览
            </span>
            <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter truncate">
              # {displayTitle}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="w-1.5 h-1.5 rounded-full bg-mint-ink dark:bg-calibrated-mint animate-pulse shrink-0" />
            <span className="font-mono text-[10px] text-mint-ink dark:text-calibrated-mint truncate">
              history() 已追平 · SSE 实时同步
            </span>
            {loading ? (
              <Loader2
                className="w-2.5 h-2.5 animate-spin text-mint-ink dark:text-calibrated-mint shrink-0"
                strokeWidth={1.5}
              />
            ) : null}
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {activeSessionKey ? (
            <>
              <button
                type="button"
                onClick={handleInvestigate}
                title="带入研发搭档只读排查代码根因"
                className="p-1.5 rounded-lg text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink hover:bg-paper-hover dark:hover:bg-graphite-hover transition-colors cursor-pointer"
              >
                <Terminal className="w-3.5 h-3.5" strokeWidth={1.5} />
              </button>

              <button
                type="button"
                title="静默此会话"
                onClick={() => {
                  void workspace.cleanupSessions('selected', [activeSessionKey]);
                  onSelectTarget(null);
                }}
                className="p-1.5 rounded-lg text-ink-muted dark:text-muted-pewter hover:text-vermilion-ink dark:hover:text-muted-vermilion hover:bg-paper-hover dark:hover:bg-graphite-hover transition-colors cursor-pointer"
              >
                <BellOff className="w-3.5 h-3.5" strokeWidth={1.5} />
              </button>

              <Link
                to={`/session/${encodeURIComponent(activeSessionKey)}`}
                title="进入完整会话追踪工作台"
                className="p-1.5 rounded-lg text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink hover:bg-paper-hover dark:hover:bg-graphite-hover transition-colors"
              >
                <ArrowUpRight className="w-3.5 h-3.5" strokeWidth={1.5} />
              </Link>
            </>
          ) : null}

          <button
            type="button"
            onClick={onClose}
            title="收起速览 (Esc)"
            className="p-1.5 rounded-lg text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink hover:bg-paper-hover dark:hover:bg-graphite-hover transition-colors cursor-pointer"
          >
            <X className="w-3.5 h-3.5" strokeWidth={1.5} />
          </button>
        </div>
      </header>

      {/* 2. Top Pinned Citation Anchor & Snapshot Fallback Strip (Q7) */}
      {resolvedAnchor.msgId || resolvedAnchor.quoteSnapshot ? (
        <div className="px-3.5 py-2.5 bg-paper-pill/85 dark:bg-slate-pill/85 border-b border-hairline-light dark:border-white/7 flex flex-col gap-1.5 shrink-0">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-mono tabular-nums text-[11px] font-medium text-mint-ink dark:text-calibrated-mint min-w-0">
              <MapPin className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
              <span className="truncate">
                定位锚点：{resolvedAnchor.senderName || '关联发言'}
                {resolvedAnchor.occurredAt ? ` · ${formatClock(resolvedAnchor.occurredAt)}` : ''}
                {resolvedAnchor.msgId ? ` (#${resolvedAnchor.msgId.slice(-8)})` : ''}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1 font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter">
            <Check
              className="w-3 h-3 text-mint-ink dark:text-calibrated-mint shrink-0"
              strokeWidth={1.5}
            />
            <span className="truncate">
              原文引用快照已在入库时固化（防撤回/防超期不可溯）
            </span>
          </div>

          {/* Snapshot Fallback Card when target message was recalled or outside pull window */}
          {isMissingFromTimeline ? (
            <div className="mt-1 rounded-lg bg-amber-ink/10 dark:bg-safety-amber/12 border border-amber-ink/35 dark:border-safety-amber/40 p-2.5 flex flex-col gap-1.5">
              <div className="flex items-center gap-1.5 font-mono text-[10.5px] font-medium text-amber-ink dark:text-safety-amber">
                <Quote className="w-3 h-3 shrink-0" strokeWidth={1.5} />
                <span>原消息在飞书已被撤回或超出拉取窗口，以下为入库时固化的原文快照</span>
              </div>
              <p className="text-[12.5px] leading-relaxed text-ink-strong dark:text-chalk-ink pl-2 border-l-2 border-amber-ink dark:border-safety-amber break-words">
                「{resolvedAnchor.quoteSnapshot || '（暂无快照文本）'}」
              </p>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 3. Feishu Native Timeline Stream (Viewport Scroll-Locked on Anchor) */}
      <div
        ref={timelineScrollerRef}
        onScroll={handleTimelineScroll}
        className="flex-1 min-h-0 overflow-y-auto viewport-scroller p-3.5 flex flex-col gap-3 relative"
      >
        {newLiveCount > 0 ? (
          <div className="sticky top-1 z-20 flex justify-center pointer-events-none">
            <button
              type="button"
              onClick={handleJumpToLatestLive}
              className="pointer-events-auto rounded-full bg-paper-pill/95 dark:bg-slate-pill/95 backdrop-blur-md border border-mint-ink/35 dark:border-calibrated-mint/35 px-2.5 py-1 shadow-lg font-mono tabular-nums text-[10.5px] text-mint-ink dark:text-calibrated-mint inline-flex items-center gap-1 hover:bg-paper-hover dark:hover:bg-graphite-hover transition-colors cursor-pointer"
            >
              <ArrowDown className="w-3 h-3 shrink-0" strokeWidth={1.5} />
              <span>下方新增 {newLiveCount} 条实时消息 · 视口保持锚定</span>
            </button>
          </div>
        ) : null}

        {!loading && messages.length === 0 ? (
          <div className="py-8 text-center flex flex-col items-center gap-1.5 text-[12px] text-ink-muted dark:text-muted-pewter">
            <span>
              {isMissingFromTimeline
                ? '时间线暂无可展示记录，上方已展示入库固化的原文快照。'
                : '当前未拉取到该会话近期消息，可点右上角进入完整会话视图查看。'}
            </span>
          </div>
        ) : (
          <div className="flex flex-col pb-1">
            {messages.map((msg, i) => {
              const prev = i > 0 ? messages[i - 1] : undefined;
              const profile = sessionView
                ? (msg.senderId ? sessionView.peopleDirectory[msg.senderId] : undefined) ??
                  sessionView.peopleDirectory[msg.senderName]
                : undefined;
              const isTargetBubble = Boolean(
                resolvedAnchor.msgId && msg.msgId === resolvedAnchor.msgId,
              );
              return (
                <ChatBubbleItem
                  key={msg.msgId}
                  message={msg}
                  prevMessage={prev}
                  isHighlighted={isTargetBubble}
                  personProfile={profile}
                  feishuDeepLink={sessionView?.feishuDeepLink}
                  avatarUrl={data.avatarUrl}
                  invertAvatarForTwin={data.invertAvatarForTwin}
                  onSelectReply={(m) => {
                    setQuickReply((curr) => (curr ? curr : `@${m.senderName} `));
                  }}
                  onOpenImage={(src, alt) => setLightboxImage({ src, alt })}
                />
              );
            })}
          </div>
        )}

        {/* Collapsible Live Epistemic Probe Ledger */}
        <section className="rounded-xl bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7 p-2.5 flex flex-col gap-2 shrink-0 mt-auto">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setProbesExpanded((prev) => !prev)}
              className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-ink-strong dark:text-chalk-ink cursor-pointer"
            >
              {probesExpanded ? (
                <ChevronDown className="w-3.5 h-3.5 text-ink-muted dark:text-muted-pewter" strokeWidth={1.5} />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-ink-muted dark:text-muted-pewter" strokeWidth={1.5} />
              )}
              <ShieldCheck
                className="w-3.5 h-3.5 text-mint-ink dark:text-calibrated-mint"
                strokeWidth={1.5}
              />
              <span>活知识探针凭证 ({chiefProbeReceipts.length})</span>
            </button>

            <div className="flex items-center gap-1.5">
              <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-mint-ink/10 dark:bg-calibrated-mint/12 text-mint-ink dark:text-calibrated-mint">
                L0 零 Token
              </span>
              <button
                type="button"
                disabled={workspace.isVerifyingEpistemic}
                onClick={() => {
                  void workspace.verifyEpistemicNow(
                    effectiveClue ? [effectiveClue.id] : undefined,
                  );
                }}
                title="立即触发外部探针对账"
                className="p-1 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-ink-strong dark:text-chalk-ink cursor-pointer disabled:opacity-50"
              >
                <RefreshCw
                  className={`w-3 h-3 ${
                    workspace.isVerifyingEpistemic
                      ? 'animate-spin text-mint-ink dark:text-calibrated-mint'
                      : ''
                  }`}
                  strokeWidth={1.5}
                />
              </button>
            </div>
          </div>

          {probesExpanded ? (
            <div className="flex flex-col gap-2 pt-0.5">
              {chiefProbeReceipts.map((rcpt) => (
                <ProbeReceiptCard key={rcpt.id} receipt={rcpt} />
              ))}

              {sessionFoldedClues.map((fc) => (
                <FoldedClueItemCard
                  key={fc.clueId}
                  item={fc}
                  onRestore={(id) => {
                    void workspace.restoreFoldedClue(id);
                  }}
                />
              ))}
            </div>
          ) : null}
        </section>
      </div>

      {/* 4. Docked Quick-Reply Footer */}
      <footer className="shrink-0 p-3 border-t border-hairline-light dark:border-white/8 bg-paper-well/80 dark:bg-surface-lowest/85 flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={quickReply}
            disabled={!activeSessionKey}
            onChange={(e) => setQuickReply(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                void handleQuickSend();
              }
            }}
            placeholder={
              activeSessionKey
                ? `以本人身份原位回复 ${displayTitle}...`
                : '选择左侧会话引用即可原位回复...'
            }
            className="flex-1 h-8 px-2.5 rounded-lg bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/8 text-[12px] text-ink-strong dark:text-chalk-ink placeholder:text-ink-muted/70 dark:placeholder:text-muted-pewter/70 focus:outline-none focus:border-mint-ink/40 dark:focus:border-calibrated-mint/40"
          />
          <button
            type="button"
            disabled={!activeSessionKey || !quickReply.trim() || sendingReply}
            onClick={() => {
              void handleQuickSend();
            }}
            className="h-8 px-3 rounded-lg bg-mint-ink dark:bg-calibrated-mint hover:opacity-90 text-paper-canvas dark:text-obsidian-canvas font-mono text-[11.5px] font-semibold inline-flex items-center gap-1 transition-opacity cursor-pointer disabled:opacity-45 shrink-0"
          >
            <Send className="w-3 h-3" strokeWidth={1.5} />
            <span>{sendingReply ? '发送中' : '原位发送'}</span>
          </button>
        </div>

        <div className="flex items-center justify-between px-0.5 font-mono text-[10px] text-ink-muted dark:text-muted-pewter">
          <span>
            {sentBanner ? (
              <span className="inline-flex items-center gap-1 text-mint-ink dark:text-calibrated-mint">
                <Check className="w-3 h-3" strokeWidth={1.5} />
                <span>已送达飞书会话</span>
              </span>
            ) : (
              <>
                按{' '}
                <kbd className="px-1 py-0.2 rounded bg-paper-hover dark:bg-graphite-hover text-ink-strong dark:text-chalk-ink">
                  Esc
                </kbd>{' '}
                收起速览
              </>
            )}
          </span>
          <span>视口零跳动保护已就绪</span>
        </div>
      </footer>

      <ImageLightbox
        src={lightboxImage?.src ?? null}
        alt={lightboxImage?.alt}
        onClose={() => setLightboxImage(null)}
      />
    </>
  );
};

export const LiveContextInspector: React.FC<LiveContextInspectorProps> = (props) => {
  const { isOpen, isMobileOpen, onClose } = props;

  return (
    <>
      {/* Desktop >= lg docked right pane */}
      {isOpen ? (
        <aside className="hidden lg:flex w-96 xl:w-105 shrink-0 h-full border-l border-hairline-light dark:border-white/8 bg-paper-rail/70 dark:bg-frosted-carbon/90 flex-col overflow-hidden">
          {props.mode === 'session' ? (
            <SessionInspectorContent {...props} />
          ) : (
            <ChiefInspectorContent {...props} />
          )}
        </aside>
      ) : null}

      {/* Tablet/Mobile < lg slide-over drawer */}
      {isMobileOpen ? (
        <div className="lg:hidden fixed inset-0 top-8 z-40 flex justify-end">
          <button
            type="button"
            aria-label="Close inspector drawer"
            onClick={onClose}
            className="fixed inset-0 top-8 bg-ink-strong/35 dark:bg-obsidian-canvas/65 backdrop-blur-xs"
          />
          <aside className="relative z-50 w-96 max-w-[92vw] h-full border-l border-hairline-light dark:border-white/10 bg-paper-rail dark:bg-frosted-carbon shadow-2xl flex flex-col overflow-hidden">
            {props.mode === 'session' ? (
              <SessionInspectorContent {...props} />
            ) : (
              <ChiefInspectorContent {...props} />
            )}
          </aside>
        </div>
      ) : null}
    </>
  );
};

export default LiveContextInspector;
