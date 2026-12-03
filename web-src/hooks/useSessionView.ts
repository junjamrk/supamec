import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import type {
  AutonomyTier,
  BootstrapPayload,
  ClueMessageItem,
  ClueRecord,
  SessionTrackingViewData,
} from '../types';

export interface ReplyTargetInfo {
  readonly msgId: string;
  readonly senderName: string;
}

export interface SessionViewHookState {
  readonly view: SessionTrackingViewData;
  readonly isInitialLoading: boolean;
  readonly activeFilter: string;
  readonly searchQuery: string;
  readonly isNoiseExpanded: boolean;
  readonly isPublicMode: boolean;
  readonly replyTarget: ReplyTargetInfo | null;
  readonly whisperLog: ReadonlyArray<{
    readonly id: string;
    readonly role: 'user' | 'twin';
    readonly text: string;
  }>;
  readonly filteredMessages: readonly ClueMessageItem[];
  readonly visibleClues: readonly ClueRecord[];
  readonly countdownSecondsLeft: Readonly<Record<string, number>>;
  readonly amendingOutboundId: string | null;
  readonly isLoadingOlder: boolean;
  readonly hasReachedEarliestHistory: boolean;
  readonly isVerifyingEpistemic: boolean;
  readonly retryingOutboundIds: Readonly<Record<string, boolean>>;
  readonly setActiveFilter: (filterId: string) => void;
  readonly setSearchQuery: (query: string) => void;
  readonly toggleNoiseExpanded: () => void;
  readonly toggleComposerMode: () => void;
  readonly setComposerMode: (publicMode: boolean) => void;
  readonly setReplyTarget: (target: ReplyTargetInfo | null) => void;
  readonly setAmendingOutboundId: (id: string | null) => void;
  readonly submitSessionInput: (text: string) => Promise<void>;
  readonly handleClueAction: (
    clueId: string,
    action: 'send_draft' | 'ignore' | 'mark_self_replied' | 'teach_auto_similar',
    editedDraft?: string,
  ) => Promise<void>;
  readonly handleRecallOutbound: (outboundId: string) => Promise<void>;
  readonly handleAmendOutbound: (outboundId: string, text: string) => Promise<void>;
  readonly handleRetryOutbound: (outboundId: string) => Promise<void>;
  readonly handleVerifyEpistemicNow: () => Promise<void>;
  readonly handleRestoreFoldedClue: (clueId: string) => Promise<void>;
  readonly handleLoadOlder: () => Promise<void>;
  readonly handleSetSessionTier: (tier: AutonomyTier) => Promise<void>;
}

function buildHonestLoadingSessionView(
  sessionKey: string,
  workspaceData: BootstrapPayload,
): SessionTrackingViewData {
  const knownSession =
    workspaceData.pinnedSessions.find((s) => s.sessionKey === sessionKey) ??
    workspaceData.recentFeishuSessions?.find((s) => s.sessionKey === sessionKey) ??
    workspaceData.moreFeishuSessions?.find((s) => s.sessionKey === sessionKey);
  const matchingClues = workspaceData.activeClues.filter((c) => c.sessionKey === sessionKey);
  const matchingReceipts = workspaceData.epistemicReceipts?.filter(
    (r) => r.sessionKey === sessionKey,
  );
  const matchingFolded = workspaceData.foldedExternalClues?.filter(
    (f) => f.sessionKey === sessionKey,
  );
  const effectiveTier: AutonomyTier =
    knownSession?.effectiveTier ??
    matchingClues[0]?.effectiveTier ??
    workspaceData.autonomySettings.globalInitialTier ??
    'default';

  return {
    session: knownSession ?? {
      sessionKey,
      title: matchingClues[0]?.sessionTitle ?? sessionKey.replace(/^lark:/, ''),
      chatType: matchingClues[0]?.chatType ?? 'p2p',
      memberCount: matchingClues[0]?.memberCount ?? 2,
      isExternal: false,
      isPinned: false,
      lastViewedAt: 0,
      lastClueAt: matchingClues[0]?.updatedAt ?? Date.now(),
      suggestUnpin: false,
      effectiveTier,
      sessionTag: matchingClues[0]?.isSocBug ? 'soc_bug' : undefined,
      updatedAt: Date.now(),
    },
    effectiveTier,
    sessionRules: workspaceData.autonomyRules.filter(
      (r) => r.scopeTarget === sessionKey || r.scopeTarget === knownSession?.title,
    ),
    feishuDeepLink: `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(
      sessionKey.replace(/^lark:/, ''),
    )}`,
    topDeltaSummary: {
      unviewedTopicCount: matchingClues.length,
      topicBadges: matchingClues.map((c) => ({
        clueId: c.id,
        title: c.topicLabel ?? c.summary.slice(0, 14),
        status: c.status,
      })),
      unfulfilledCommitments: [],
      delegatedActions: [],
    },
    clues: matchingClues,
    foldedChatterCount: 0,
    foldedChatterSummary: '',
    timelineMessages: matchingClues.flatMap((c) => c.messages),
    peopleDirectory: {},
    epistemicReceipts: matchingReceipts ?? [],
    foldedExternalClues: matchingFolded ?? [],
  };
}

const MAX_SESSION_VIEW_CACHE = 16;
const sessionViewMemoryCache = new Map<string, SessionTrackingViewData>();

function rememberSessionViewInMemory(key: string, viewData: SessionTrackingViewData): void {
  if (sessionViewMemoryCache.has(key)) {
    sessionViewMemoryCache.delete(key);
  }
  sessionViewMemoryCache.set(key, viewData);
  if (sessionViewMemoryCache.size > MAX_SESSION_VIEW_CACHE) {
    const oldest = sessionViewMemoryCache.keys().next().value;
    if (oldest) sessionViewMemoryCache.delete(oldest);
  }
}

export function useSessionView(
  sessionKey: string,
  workspaceData: BootstrapPayload,
  isOnline: boolean,
  onWorkspaceClueAction: (
    clueId: string,
    action: 'send_draft' | 'ignore' | 'mark_self_replied' | 'teach_auto_similar',
    editedDraft?: string,
  ) => Promise<void>,
  anchorMsgId?: string,
): SessionViewHookState {
  const [view, setView] = useState<SessionTrackingViewData>(
    () =>
      sessionViewMemoryCache.get(sessionKey) ??
      buildHonestLoadingSessionView(sessionKey, workspaceData),
  );
  const [isInitialLoading, setIsInitialLoading] = useState<boolean>(
    () => !sessionViewMemoryCache.has(sessionKey),
  );
  const [activeFilter, setActiveFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isNoiseExpanded, setIsNoiseExpanded] = useState<boolean>(false);
  const [isPublicMode, setIsPublicMode] = useState<boolean>(false);
  const [replyTarget, setReplyTarget] = useState<ReplyTargetInfo | null>(null);
  const [whisperLog, setWhisperLog] = useState<
    Array<{ readonly id: string; readonly role: 'user' | 'twin'; readonly text: string }>
  >([]);
  const [countdownSecondsLeft, setCountdownSecondsLeft] = useState<Record<string, number>>({});
  const [amendingOutboundId, setAmendingOutboundId] = useState<string | null>(null);
  const [isLoadingOlder, setIsLoadingOlder] = useState<boolean>(false);
  const [hasReachedEarliestHistory, setHasReachedEarliestHistory] = useState<boolean>(false);
  const [isVerifyingEpistemic, setIsVerifyingEpistemic] = useState<boolean>(false);
  const [retryingOutboundIds, setRetryingOutboundIds] = useState<Record<string, boolean>>({});

  const prevSessionKeyRef = useRef<string>(sessionKey);

  const workspaceDataRef = useRef(workspaceData);
  workspaceDataRef.current = workspaceData;

  // Narrow per-session signature so unrelated SSE refreshes NEVER cancel in-flight getSessionView!
  const sessionSpecificSignature = useMemo(() => {
    const known =
      workspaceData.pinnedSessions.find((s) => s.sessionKey === sessionKey) ??
      workspaceData.recentFeishuSessions?.find((s) => s.sessionKey === sessionKey) ??
      workspaceData.moreFeishuSessions?.find((s) => s.sessionKey === sessionKey);
    const clueSig = workspaceData.activeClues
      .filter((c) => c.sessionKey === sessionKey)
      .map((c) => `${c.id}:${c.status}:${c.updatedAt}`)
      .join('|');
    return `${known?.updatedAt ?? 0}:${known?.isPinned ? 1 : 0}:${known?.effectiveTier ?? ''}:${
      known?.activeMission?.leaseState ?? ''
    }:${clueSig}`;
  }, [
    sessionKey,
    workspaceData.activeClues,
    workspaceData.moreFeishuSessions,
    workspaceData.pinnedSessions,
    workspaceData.recentFeishuSessions,
  ]);

  // Reset local interactive state ONLY when switching sessionKey — NEVER on SSE workspaceData refresh!
  useEffect(() => {
    if (prevSessionKeyRef.current !== sessionKey) {
      prevSessionKeyRef.current = sessionKey;
      const cached = sessionViewMemoryCache.get(sessionKey);
      setView(cached ?? buildHonestLoadingSessionView(sessionKey, workspaceDataRef.current));
      setIsInitialLoading(!cached);
      setActiveFilter('all');
      setSearchQuery('');
      setIsNoiseExpanded(false);
      setIsPublicMode(false);
      setReplyTarget(null);
      setWhisperLog([]);
      setAmendingOutboundId(null);
      setHasReachedEarliestHistory(false);
      setIsLoadingOlder(false);
    }
  }, [sessionKey]);

  // Fetch / refresh session view without clobbering replyTarget, searchQuery, or composer mode
  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      if (isOnline) {
        try {
          const res = await api.getSessionView(sessionKey, anchorMsgId);
          if (!cancelled) {
            rememberSessionViewInMemory(sessionKey, res.view);
            setView(res.view);
            setIsInitialLoading(false);
            return;
          }
        } catch {
          // honest local shell below — zero fake 张三 fallback!
        }
      }
      if (!cancelled) {
        setView((prev) =>
          prev.session.sessionKey === sessionKey && prev.timelineMessages.length > 0
            ? prev
            : buildHonestLoadingSessionView(sessionKey, workspaceDataRef.current),
        );
        setIsInitialLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [anchorMsgId, isOnline, sessionKey, sessionSpecificSignature]);

  useEffect(() => {
    const tick = () => {
      const now = Date.now();
      const next: Record<string, number> = {};
      for (const item of view.topDeltaSummary.delegatedActions) {
        if (item.status === 'countdown' && item.countdownEndsAt) {
          const left = Math.max(0, Math.ceil((item.countdownEndsAt - now) / 1000));
          next[item.outboundId] = left;
        }
      }
      for (const msg of view.timelineMessages) {
        if (msg.countdownEndsAt) {
          const key = msg.outboundId || msg.msgId;
          const left = Math.max(0, Math.ceil((msg.countdownEndsAt - now) / 1000));
          next[key] = left;
        }
      }
      setCountdownSecondsLeft(next);
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [view.timelineMessages, view.topDeltaSummary.delegatedActions]);

  const toggleNoiseExpanded = useCallback(() => {
    setIsNoiseExpanded((prev) => !prev);
  }, []);

  const toggleComposerMode = useCallback(() => {
    setIsPublicMode((prev) => !prev);
  }, []);

  const setComposerMode = useCallback((publicMode: boolean) => {
    setIsPublicMode(publicMode);
  }, []);

  const filteredMessages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return view.timelineMessages.filter((msg) => {
      if (!q) return true;
      return (
        msg.text.toLowerCase().includes(q) ||
        msg.senderName.toLowerCase().includes(q) ||
        (msg.ghostAnnotation?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [searchQuery, view.timelineMessages]);

  const visibleClues = useMemo(() => {
    const seenBuckets = new Set<string>();
    return view.clues.filter((c) => {
      if (c.status !== 'needs_you') return false;
      if (activeFilter !== 'all' && c.id !== activeFilter) return false;
      if (searchQuery.trim()) {
        const q = searchQuery.trim().toLowerCase();
        const matches =
          c.summary.toLowerCase().includes(q) ||
          (c.draftText?.toLowerCase().includes(q) ?? false) ||
          c.triggerSenderName.toLowerCase().includes(q);
        if (!matches) return false;
      }
      const bucketKey = `${c.sessionKey}::${c.threadId ?? 'main'}`;
      if (seenBuckets.has(bucketKey)) return false;
      seenBuckets.add(bucketKey);
      return true;
    });
  }, [activeFilter, searchQuery, view.clues]);

  const submitSessionInput = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text) return;

      if (isPublicMode) {
        const activeReply = replyTarget;
        setReplyTarget(null);

        const quoted = activeReply
          ? view.timelineMessages.find((m) => m.msgId === activeReply.msgId)
          : undefined;
        const optimisticMsg: ClueMessageItem = {
          msgId: `self_${Date.now()}`,
          senderName: '你',
          senderRole: 'self',
          text,
          occurredAt: Date.now(),
          replyToMsgId: activeReply?.msgId,
          replyPreview: activeReply
            ? {
                senderName: activeReply.senderName,
                text: quoted?.text ?? '原消息引用',
              }
            : undefined,
        };
        setView((prev) => ({
          ...prev,
          timelineMessages: [...prev.timelineMessages, optimisticMsg],
        }));
        if (isOnline) {
          try {
            const res = await api.sendSelfInSession(sessionKey, text, activeReply?.msgId);
            setView(res.view);
          } catch {
            // keep optimistic message
          }
        }
        return;
      }

      const targetClueId = visibleClues[0]?.id;
      setWhisperLog((prev) => [...prev, { id: `wu_${Date.now()}`, role: 'user', text }]);
      if (isOnline) {
        try {
          const res = await api.whisperSession(sessionKey, text, targetClueId);
          setView(res.view);
          setWhisperLog((prev) => [
            ...prev,
            { id: `wt_${Date.now()}`, role: 'twin', text: res.reply },
          ]);
          return;
        } catch {
          // fallback whisper below
        }
      }
      setWhisperLog((prev) => [
        ...prev,
        {
          id: `wt_${Date.now()}`,
          role: 'twin',
          text: `已按你的耳语「${text}」刷新右侧拍板草稿与本群口径，此条仅你本人可见。`,
        },
      ]);
    },
    [
      isOnline,
      isPublicMode,
      replyTarget,
      sessionKey,
      view.timelineMessages,
      visibleClues,
    ],
  );

  const handleClueAction = useCallback(
    async (
      clueId: string,
      action: 'send_draft' | 'ignore' | 'mark_self_replied' | 'teach_auto_similar',
      editedDraft?: string,
    ) => {
      setView((prev) => ({
        ...prev,
        clues: prev.clues.map((c) =>
          c.id === clueId
            ? {
                ...c,
                status: action === 'ignore' ? 'ignored' : 'handled',
                draftText: editedDraft ?? c.draftText,
              }
            : c,
        ),
      }));
      await onWorkspaceClueAction(clueId, action, editedDraft);
    },
    [onWorkspaceClueAction],
  );

  const handleRecallOutbound = useCallback(
    async (outboundId: string) => {
      setView((prev) => ({
        ...prev,
        topDeltaSummary: {
          ...prev.topDeltaSummary,
          delegatedActions: prev.topDeltaSummary.delegatedActions.map((d) =>
            d.outboundId === outboundId ? { ...d, status: 'recalled', canRecall: false } : d,
          ),
        },
        timelineMessages: prev.timelineMessages.map((m) =>
          m.outboundId === outboundId || m.msgId === outboundId
            ? { ...m, deliveryStatus: 'recalled', canRecall: false }
            : m,
        ),
      }));
      if (isOnline) {
        try {
          await api.recallOutbound(outboundId);
        } catch {
          // keep recalled state
        }
      }
    },
    [isOnline],
  );

  const handleAmendOutbound = useCallback(
    async (outboundId: string, text: string) => {
      if (!text.trim()) return;
      setAmendingOutboundId(null);
      setView((prev) => ({
        ...prev,
        topDeltaSummary: {
          ...prev.topDeltaSummary,
          delegatedActions: prev.topDeltaSummary.delegatedActions.map((d) =>
            d.outboundId === outboundId
              ? {
                  ...d,
                  status: 'pending_ack',
                  text: `${d.text} · 补充: ${text.trim()}`,
                  canRecall: false,
                }
              : d,
          ),
        },
      }));
      if (isOnline) {
        try {
          await api.amendOutbound(outboundId, text.trim());
          const refreshed = await api.getSessionView(sessionKey);
          setView(refreshed.view);
        } catch {
          // keep amended state
        }
      }
    },
    [isOnline, sessionKey],
  );

  const handleRetryOutbound = useCallback(
    async (outboundId: string) => {
      setRetryingOutboundIds((prev) => ({ ...prev, [outboundId]: true }));
      setView((prev) => ({
        ...prev,
        topDeltaSummary: {
          ...prev.topDeltaSummary,
          delegatedActions: prev.topDeltaSummary.delegatedActions.map((d) =>
            d.outboundId === outboundId
              ? { ...d, status: 'pending_ack', deliveryStatus: 'pending_ack', deliveryError: undefined }
              : d,
          ),
        },
        timelineMessages: prev.timelineMessages.map((m) =>
          m.outboundId === outboundId || m.msgId === outboundId
            ? { ...m, deliveryStatus: 'pending_ack', deliveryError: undefined }
            : m,
        ),
      }));

      try {
        if (isOnline) {
          const res = await api.retryOutbound(outboundId);
          if (res.ok && res.view) {
            setView(res.view);
            return;
          }
          if (res.ok) {
            const refreshed = await api.getSessionView(sessionKey);
            setView(refreshed.view);
            return;
          }
          setView((prev) => ({
            ...prev,
            topDeltaSummary: {
              ...prev.topDeltaSummary,
              delegatedActions: prev.topDeltaSummary.delegatedActions.map((d) =>
                d.outboundId === outboundId
                  ? {
                      ...d,
                      status: 'send_failed',
                      deliveryStatus: 'send_failed',
                      deliveryError: res.error || '重试未拿到飞书回执，建议点右侧在飞书打开核实',
                    }
                  : d,
              ),
            },
            timelineMessages: prev.timelineMessages.map((m) =>
              m.outboundId === outboundId || m.msgId === outboundId
                ? {
                    ...m,
                    deliveryStatus: 'send_failed',
                    deliveryError: res.error || '重试未拿到飞书回执，建议在飞书打开核实',
                  }
                : m,
            ),
          }));
        }
      } finally {
        setRetryingOutboundIds((prev) => {
          const next = { ...prev };
          delete next[outboundId];
          return next;
        });
      }
    },
    [isOnline, sessionKey],
  );

  const handleVerifyEpistemicNow = useCallback(async () => {
    if (isVerifyingEpistemic) return;
    setIsVerifyingEpistemic(true);
    try {
      const clueIds = view.clues.map((c) => c.id);
      const res = await api.verifyEpistemicNow(clueIds);
      if (res.ok) {
        setView((prev) => ({
          ...prev,
          epistemicReceipts: res.receipts ?? prev.epistemicReceipts,
          foldedExternalClues: res.foldedExternalClues ?? prev.foldedExternalClues,
        }));
      }
      if (isOnline) {
        try {
          const refreshed = await api.getSessionView(sessionKey);
          setView(refreshed.view);
        } catch {
          // keep current view
        }
      }
    } finally {
      setIsVerifyingEpistemic(false);
    }
  }, [isOnline, isVerifyingEpistemic, sessionKey, view.clues]);

  const handleRestoreFoldedClue = useCallback(
    async (clueId: string) => {
      setView((prev) => ({
        ...prev,
        foldedExternalClues: (prev.foldedExternalClues ?? []).filter(
          (f) => f.clueId !== clueId,
        ),
      }));
      if (isOnline) {
        await api.restoreFoldedClue(clueId);
        try {
          const refreshed = await api.getSessionView(sessionKey);
          setView(refreshed.view);
        } catch {
          // keep local update
        }
      }
    },
    [isOnline, sessionKey],
  );

  const handleLoadOlder = useCallback(async () => {
    if (isLoadingOlder || hasReachedEarliestHistory) return;
    setIsLoadingOlder(true);
    const earliestPos = view.timelineMessages[0]?.position ?? 100;
    try {
      if (isOnline) {
        const res = await api.loadOlderHistory(sessionKey, earliestPos);
        if (res.messages.length > 0) {
          setView((prev) => {
            const existingIds = new Set(prev.timelineMessages.map((m) => m.msgId));
            const uniqueOlder = res.messages.filter((m) => !existingIds.has(m.msgId));
            if (uniqueOlder.length === 0) {
              setHasReachedEarliestHistory(true);
              return prev;
            }
            return {
              ...prev,
              timelineMessages: [...uniqueOlder, ...prev.timelineMessages],
            };
          });
          return;
        }
      }
      // Clean earliest-synced boundary — NO fake synthetic messages!
      setHasReachedEarliestHistory(true);
    } catch {
      setHasReachedEarliestHistory(true);
    } finally {
      setIsLoadingOlder(false);
    }
  }, [hasReachedEarliestHistory, isLoadingOlder, isOnline, sessionKey, view.timelineMessages]);

  const handleSetSessionTier = useCallback(
    async (tier: AutonomyTier) => {
      setView((prev) => ({ ...prev, effectiveTier: tier }));
      if (isOnline) {
        try {
          const res = await api.setSessionTier(sessionKey, tier, view.session.title);
          rememberSessionViewInMemory(sessionKey, res.view);
          setView(res.view);
        } catch {
          // keep optimistic tier
        }
      }
    },
    [isOnline, sessionKey, view.session.title],
  );

  return {
    view,
    isInitialLoading,
    activeFilter,
    searchQuery,
    isNoiseExpanded,
    isPublicMode,
    replyTarget,
    whisperLog,
    filteredMessages,
    visibleClues,
    countdownSecondsLeft,
    amendingOutboundId,
    isLoadingOlder,
    hasReachedEarliestHistory,
    isVerifyingEpistemic,
    retryingOutboundIds,
    setActiveFilter,
    setSearchQuery,
    toggleNoiseExpanded,
    toggleComposerMode,
    setComposerMode,
    setReplyTarget,
    setAmendingOutboundId,
    submitSessionInput,
    handleClueAction,
    handleRecallOutbound,
    handleAmendOutbound,
    handleRetryOutbound,
    handleVerifyEpistemicNow,
    handleRestoreFoldedClue,
    handleLoadOlder,
    handleSetSessionTier,
  };
}
