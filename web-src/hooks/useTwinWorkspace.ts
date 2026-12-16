import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type {
  AutonomySettings,
  BootstrapPayload,
  ChiefCollisionItem,
  ChiefMessage,
  ChiefThreadCard,
} from '../types';

export interface LiveStreamState {
  readonly active: boolean;
  readonly statusText: string;
  readonly draftText: string;
  readonly reasoningPreview: string;
  readonly toolSteps: readonly string[];
  readonly startedAt: number;
}

export interface TwinWorkspaceState {
  readonly data: BootstrapPayload;
  readonly isOnline: boolean;
  readonly isSending: boolean;
  readonly isSyncingFeishu: boolean;
  readonly isReconnectingFeishu: boolean;
  readonly isVerifyingEpistemic: boolean;
  readonly chiefStream: LiveStreamState;
  readonly memoryFeedbackMap: Readonly<Record<string, string>>;
  readonly sentClueIds: Readonly<Record<string, boolean>>;
  readonly acceptedProposalNotice: string | null;
  readonly sendChiefMessage: (text: string) => Promise<void>;
  readonly syncFeishuNow: () => Promise<void>;
  readonly reconnectFeishu: () => Promise<void>;
  readonly verifyEpistemicNow: (clueIds?: readonly string[]) => Promise<void>;
  readonly restoreFoldedClue: (clueId: string) => Promise<void>;
  readonly synthesizeThreadDecision: (payload: {
    readonly messageId?: string;
    readonly cardId?: string;
    readonly clueId?: string;
    readonly sessionKey: string;
    readonly triggerMsgId: string;
    readonly decisionText: string;
  }) => Promise<{ readonly draftText: string; readonly card?: ChiefThreadCard }>;
  readonly sendThreadCardDraft: (payload: {
    readonly messageId?: string;
    readonly card: ChiefThreadCard;
    readonly draftText: string;
    readonly forceAfterCollision?: boolean;
  }) => Promise<{
    readonly ok: boolean;
    readonly collision?: boolean;
    readonly collisionMessages?: readonly ChiefCollisionItem[];
  }>;
  readonly archiveThreadCard: (card: ChiefThreadCard) => Promise<void>;
  readonly actOnClue: (
    clueId: string,
    action: 'send_draft' | 'ignore' | 'mark_self_replied' | 'teach_auto_similar',
    editedDraftText?: string,
  ) => Promise<void>;
  readonly decideRuleProposal: (proposalId: string, approve: boolean) => Promise<void>;
  readonly submitMemoryFeedback: (
    memoryId: string,
    feedback: 'wrong' | 'forget' | 'irrelevant',
    label: string,
  ) => Promise<void>;
  readonly updateSettings: (patch: Partial<AutonomySettings>) => Promise<void>;
  readonly removeRule: (ruleId: string) => Promise<void>;
  readonly togglePinSession: (
    sessionKey: string,
    isPinned: boolean,
    title?: string,
    chatType?: string,
  ) => Promise<void>;
  readonly clearAllPinnedSessions: () => Promise<void>;
  readonly cleanupSessions: (
    mode: 'more_all' | 'selected' | 'stale_clues',
    sessionKeys?: readonly string[],
  ) => Promise<void>;
  readonly refresh: () => Promise<void>;
}

const IDLE_STREAM: LiveStreamState = {
  active: false,
  statusText: '',
  draftText: '',
  reasoningPreview: '',
  toolSteps: [],
  startedAt: 0,
};

const EMPTY_BOOT_STATE: BootstrapPayload = {
  ok: true,
  twinName: '分身',
  avatarUrl: '/api/avatar/me',
  invertAvatarForTwin: true,
  counts: { needsYou: 0, processing: 0 },
  chiefMessages: [],
  activeClues: [],
  pinnedSessions: [],
  recentFeishuSessions: [],
  moreFeishuSessions: [],
  autonomySettings: { globalInitialTier: 'default', workWhileAway: true },
  autonomyRules: [],
  pendingProposals: [],
  providers: null,
  connections: {},
};

function cleanToolTitle(raw?: string): string {
  if (!raw) return '正在执行只读核查';
  return raw.replace(/^[^\u4e00-\u9fa5A-Za-z0-9/._-]+/, '').trim() || '正在执行只读核查';
}

function patchChiefMessagesThreadCards(
  messages: readonly ChiefMessage[],
  matcher: (card: ChiefThreadCard) => boolean,
  updater: (card: ChiefThreadCard) => ChiefThreadCard,
): readonly ChiefMessage[] {
  let changed = false;
  const next = messages.map((msg) => {
    if (!msg.threadCards || msg.threadCards.length === 0) return msg;
    let msgChanged = false;
    const nextCards = msg.threadCards.map((c) => {
      if (!matcher(c)) return c;
      msgChanged = true;
      changed = true;
      return updater(c);
    });
    return msgChanged ? { ...msg, threadCards: nextCards } : msg;
  });
  return changed ? next : messages;
}

export function useTwinWorkspace(): TwinWorkspaceState {
  const [data, setData] = useState<BootstrapPayload>(EMPTY_BOOT_STATE);
  const [isOnline, setIsOnline] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [isSyncingFeishu, setIsSyncingFeishu] = useState(false);
  const [isReconnectingFeishu, setIsReconnectingFeishu] = useState(false);
  const [isVerifyingEpistemic, setIsVerifyingEpistemic] = useState(false);
  const [chiefStream, setChiefStream] = useState<LiveStreamState>(IDLE_STREAM);
  const [memoryFeedbackMap, setMemoryFeedbackMap] = useState<Record<string, string>>({});
  const [sentClueIds, setSentClueIds] = useState<Record<string, boolean>>({});
  const [acceptedProposalNotice, setAcceptedProposalNotice] = useState<string | null>(null);
  const inFlightOptimisticRef = useRef<{ id: string; text: string; createdAt: number } | null>(null);
  const inFlightSettingsRef = useRef<Partial<AutonomySettings> | null>(null);

  const refresh = useCallback(async () => {
    try {
      const rawRes = await api.bootstrap();
      const res = inFlightSettingsRef.current
        ? {
            ...rawRes,
            autonomySettings: { ...rawRes.autonomySettings, ...inFlightSettingsRef.current },
          }
        : rawRes;
      setData(() => {
        const pending = inFlightOptimisticRef.current;
        if (!pending) return res;
        const alreadySaved = res.chiefMessages.some(
          (m) =>
            m.role === 'user' &&
            m.content.trim() === pending.text &&
            Math.abs(m.createdAt - pending.createdAt) <= 30_000,
        );
        if (alreadySaved) return res;
        return {
          ...res,
          chiefMessages: [
            ...res.chiefMessages,
            {
              id: pending.id,
              role: 'user',
              content: pending.text,
              via: 'desktop',
              usedMemories: [],
              createdAt: pending.createdAt,
            },
          ],
        };
      });
      setIsOnline(true);
    } catch {
      setIsOnline(false);
    }
  }, []);

  // Report live browser/app window focus so desktop alerts suppress when actively viewing SupaMec
  useEffect(() => {
    if (!isOnline) return;
    const report = () => {
      const focused = document.visibilityState === 'visible' && document.hasFocus();
      void api.reportWindowFocus(focused).catch(() => {});
    };
    report();
    window.addEventListener('focus', report);
    window.addEventListener('blur', report);
    document.addEventListener('visibilitychange', report);
    const hb = window.setInterval(report, 25_000);
    return () => {
      window.removeEventListener('focus', report);
      window.removeEventListener('blur', report);
      document.removeEventListener('visibilitychange', report);
      window.clearInterval(hb);
    };
  }, [isOnline]);

  useEffect(() => {
    void refresh();
    let es: EventSource | null = null;
    let debounceTimer: number | null = null;

    const scheduleRefresh = () => {
      if (debounceTimer !== null) return;
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null;
        void refresh();
      }, 220);
    };

    try {
      es = new EventSource('/api/events');

      // Named SSE events emitted by `server.ts` (`event: <type>`) MUST use `addEventListener`!
      es.addEventListener('v1.sync', () => {
        scheduleRefresh();
      });
      es.addEventListener('message.created', () => {
        scheduleRefresh();
      });
      es.addEventListener('session.updated', () => {
        scheduleRefresh();
      });

      es.addEventListener('trace.event', (evt: MessageEvent) => {
        try {
          const parsed = JSON.parse(String(evt.data)) as {
            event?: {
              session_key?: string;
              kind?: string;
              title?: string;
              delta?: string;
              content?: string;
            };
          };
          const ev = parsed.event;
          if (!ev || ev.session_key !== 'v1:chief') return;
          const deltaChunk = ev.delta ?? ev.content ?? '';

          if (ev.kind === 'turn_start') {
            setChiefStream((prev) => ({
              active: true,
              statusText: '正在执行受控工具面与上下文核查...',
              draftText: prev.active ? prev.draftText : '',
              reasoningPreview: '',
              toolSteps: prev.active ? prev.toolSteps : [],
              startedAt: prev.startedAt || Date.now(),
            }));
          } else if (ev.kind === 'tool_start') {
            const stepLabel = cleanToolTitle(ev.title);
            setChiefStream((prev) => ({
              ...prev,
              active: true,
              statusText: stepLabel,
              toolSteps: prev.toolSteps.includes(stepLabel)
                ? prev.toolSteps
                : [...prev.toolSteps, stepLabel],
            }));
          } else if (ev.kind === 'reasoning_delta' && deltaChunk) {
            setChiefStream((prev) => ({
              ...prev,
              active: true,
              reasoningPreview: `${prev.reasoningPreview}${deltaChunk}`.slice(-160),
            }));
          } else if (ev.kind === 'draft_delta' && deltaChunk) {
            setChiefStream((prev) => ({
              ...prev,
              active: true,
              draftText: `${prev.draftText}${deltaChunk}`,
            }));
          } else if (ev.kind === 'turn_end') {
            setChiefStream(IDLE_STREAM);
          }
        } catch {
          // ignore malformed SSE trace payload
        }
      });

      es.onerror = () => {
        // EventSource auto-reconnects; avoid force-closing so transient hiccups self-heal
      };
    } catch {
      // SSE unavailable in static preview
    }
    return () => {
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      es?.close();
    };
  }, [refresh]);

  const syncFeishuNow = useCallback(async () => {
    if (isSyncingFeishu) return;
    setIsSyncingFeishu(true);
    try {
      const res = await api.syncFeishuNow();
      setData((prev) => ({
        ...prev,
        activeClues: res.activeClues,
        pinnedSessions: res.pinnedSessions,
        recentFeishuSessions: res.recentFeishuSessions ?? prev.recentFeishuSessions,
        moreFeishuSessions: res.moreFeishuSessions ?? prev.moreFeishuSessions,
        feishuIngress: res.feishuIngress ?? prev.feishuIngress,
        counts: {
          needsYou: res.activeClues.filter((c) => c.status === 'needs_you').length,
          processing: res.activeClues.filter((c) => c.status !== 'needs_you').length,
        },
      }));
    } catch {
      await refresh();
    } finally {
      setIsSyncingFeishu(false);
    }
  }, [isSyncingFeishu, refresh]);

  const sendChiefMessage = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text || isSending) return;
      setIsSending(true);
      const now = Date.now();
      const optimisticId = `local_u_${now}`;
      inFlightOptimisticRef.current = { id: optimisticId, text, createdAt: now };

      setChiefStream({
        active: true,
        statusText: '正在汇总实时飞书线索与记忆...',
        draftText: '',
        reasoningPreview: '',
        toolSteps: [],
        startedAt: now,
      });

      setData((prev) => ({
        ...prev,
        chiefMessages: [
          ...prev.chiefMessages,
          {
            id: optimisticId,
            role: 'user',
            content: text,
            via: 'desktop',
            usedMemories: [],
            createdAt: now,
          },
        ],
      }));

      try {
        if (isOnline) {
          const res = await api.sendChief(text);
          inFlightOptimisticRef.current = null;
          setData((prev) => {
            const withoutDup = prev.chiefMessages.filter(
              (m) => m.id !== optimisticId && m.id !== res.userMsg.id && m.id !== res.twinMsg.id,
            );
            return {
              ...prev,
              chiefMessages: [...withoutDup, res.userMsg, res.twinMsg],
              activeClues: res.activeClues,
              pinnedSessions: res.pinnedSessions,
              recentFeishuSessions: res.recentFeishuSessions ?? prev.recentFeishuSessions,
              moreFeishuSessions: res.moreFeishuSessions ?? prev.moreFeishuSessions,
              autonomyRules: res.autonomyRules,
              counts: {
                needsYou: res.activeClues.filter((c) => c.status === 'needs_you').length,
                processing: res.activeClues.filter((c) => c.status !== 'needs_you').length,
              },
            };
          });
        } else {
          inFlightOptimisticRef.current = null;
          setData((prev) => ({
            ...prev,
            chiefMessages: [
              ...prev.chiefMessages,
              {
                id: `local_t_${Date.now()}`,
                role: 'twin',
                content: `收到：「${text}」。当前处于离线预览态，请确认分身守护进程已启动（\`npm start\`）。`,
                via: 'desktop',
                usedMemories: [],
                createdAt: Date.now(),
              },
            ],
          }));
        }
      } catch (err) {
        inFlightOptimisticRef.current = null;
        const detail = err instanceof Error ? err.message : '请求超时';
        setData((prev) => ({
          ...prev,
          chiefMessages: [
            ...prev.chiefMessages,
            {
              id: `local_err_${Date.now()}`,
              role: 'twin',
              content: `分身本次响应异常（${detail}），你可以直接重试。`,
              via: 'system',
              usedMemories: [],
              createdAt: Date.now(),
            },
          ],
        }));
      } finally {
        setChiefStream(IDLE_STREAM);
        setIsSending(false);
      }
    },
    [isOnline, isSending],
  );

  const reconnectFeishu = useCallback(async () => {
    if (isReconnectingFeishu) return;
    setIsReconnectingFeishu(true);
    try {
      if (isOnline) {
        const res = await api.reconnectFeishu();
        setData((prev) => {
          const nextClues = res.activeClues ?? prev.activeClues;
          return {
            ...prev,
            feishuIngress: res.feishuIngress ?? prev.feishuIngress,
            activeClues: nextClues,
            pinnedSessions: res.pinnedSessions ?? prev.pinnedSessions,
            recentFeishuSessions: res.recentFeishuSessions ?? prev.recentFeishuSessions,
            moreFeishuSessions: res.moreFeishuSessions ?? prev.moreFeishuSessions,
            counts: {
              needsYou: nextClues.filter((c) => c.status === 'needs_you').length,
              processing: nextClues.filter((c) => c.status !== 'needs_you').length,
            },
          };
        });
        await refresh();
      } else {
        setData((prev) =>
          prev.feishuIngress
            ? {
                ...prev,
                feishuIngress: {
                  ...prev.feishuIngress,
                  mode: 'lark_chat_ops_ws',
                  connected: true,
                  lockConflictPid: null,
                  detail: '个人飞书实时流已恢复在线（单源毫秒级监听）',
                },
              }
            : prev,
        );
      }
    } catch {
      await refresh();
    } finally {
      setIsReconnectingFeishu(false);
    }
  }, [isOnline, isReconnectingFeishu, refresh]);

  const synthesizeThreadDecision = useCallback(
    async (payload: {
      readonly messageId?: string;
      readonly cardId?: string;
      readonly clueId?: string;
      readonly sessionKey: string;
      readonly triggerMsgId: string;
      readonly decisionText: string;
    }): Promise<{ readonly draftText: string; readonly card?: ChiefThreadCard }> => {
      const matchesCard = (c: ChiefThreadCard) =>
        (payload.cardId && c.id === payload.cardId) ||
        (payload.clueId && c.clueId === payload.clueId) ||
        (c.sessionKey === payload.sessionKey && c.triggerMsgId === payload.triggerMsgId);

      if (isOnline) {
        const res = await api.synthesizeCardDraft(payload);
        setData((prev) => {
          const nextClues = res.activeClues
            ? res.activeClues
            : res.clue
              ? prev.activeClues.map((cl) => (cl.id === res.clue!.id ? res.clue! : cl))
              : payload.clueId
                ? prev.activeClues.map((cl) =>
                    cl.id === payload.clueId
                      ? {
                          ...cl,
                          draftText: res.draftText,
                          decisionPrompt: undefined,
                          decisionOptions: undefined,
                          collisionMessages: undefined,
                        }
                      : cl,
                  )
                : prev.activeClues;
          const nextChiefMessages = patchChiefMessagesThreadCards(
            prev.chiefMessages,
            matchesCard,
            (c) => ({
              ...c,
              ...(res.card ?? {}),
              state: 'draft_ready',
              draftText: res.draftText,
              selectedDecision: payload.decisionText,
              collisionMessages: undefined,
            }),
          );
          return {
            ...prev,
            activeClues: nextClues,
            chiefMessages: nextChiefMessages,
            counts: {
              needsYou: nextClues.filter((c) => c.status === 'needs_you').length,
              processing: nextClues.filter((c) => c.status !== 'needs_you').length,
            },
          };
        });
        return { draftText: res.draftText, card: res.card };
      }

      const cleanDecision = payload.decisionText.trim();
      const localDraft = cleanDecision;
      setData((prev) => {
        const nextClues = payload.clueId
          ? prev.activeClues.map((cl) =>
              cl.id === payload.clueId
                ? {
                    ...cl,
                    draftText: localDraft,
                    decisionPrompt: undefined,
                    decisionOptions: undefined,
                    collisionMessages: undefined,
                  }
                : cl,
            )
          : prev.activeClues;
        const nextChiefMessages = patchChiefMessagesThreadCards(
          prev.chiefMessages,
          matchesCard,
          (c) => ({
            ...c,
            state: 'draft_ready',
            draftText: localDraft,
            selectedDecision: cleanDecision,
            collisionMessages: undefined,
          }),
        );
        return {
          ...prev,
          activeClues: nextClues,
          chiefMessages: nextChiefMessages,
        };
      });
      return { draftText: localDraft };
    },
    [isOnline],
  );

  const sendThreadCardDraft = useCallback(
    async (payload: {
      readonly messageId?: string;
      readonly card: ChiefThreadCard;
      readonly draftText: string;
      readonly forceAfterCollision?: boolean;
    }): Promise<{
      readonly ok: boolean;
      readonly collision?: boolean;
      readonly collisionMessages?: readonly ChiefCollisionItem[];
    }> => {
      const { card, draftText, forceAfterCollision } = payload;
      const matchesCard = (c: ChiefThreadCard) =>
        c.id === card.id ||
        (Boolean(card.clueId) && c.clueId === card.clueId) ||
        (c.sessionKey === card.sessionKey && c.triggerMsgId === card.triggerMsgId);

      if (isOnline) {
        if (card.clueId) {
          const res = await api.actClue(card.clueId, 'send_draft', {
            editedDraftText: draftText,
            forceAfterCollision,
          });
          if (res.collision) {
            const collisions = res.collisionMessages ?? [];
            setData((prev) => {
              const nextClues = res.activeClues
                ? res.activeClues
                : res.clue
                  ? prev.activeClues.map((cl) => (cl.id === res.clue!.id ? res.clue! : cl))
                  : prev.activeClues.map((cl) =>
                      cl.id === card.clueId
                        ? { ...cl, draftText, collisionMessages: collisions }
                        : cl,
                    );
              const nextChiefMessages = patchChiefMessagesThreadCards(
                prev.chiefMessages,
                matchesCard,
                (c) => ({
                  ...c,
                  ...(res.card ?? {}),
                  state: 'collision_paused',
                  draftText,
                  collisionMessages: collisions,
                }),
              );
              return {
                ...prev,
                activeClues: nextClues,
                chiefMessages: nextChiefMessages,
              };
            });
            return { ok: false, collision: true, collisionMessages: collisions };
          }
          setSentClueIds((prev) => ({ ...prev, [card.clueId!]: true }));
        } else {
          await api.sendSelfInSession(card.sessionKey, draftText, card.triggerMsgId);
        }

        setData((prev) => {
          const nextClues = card.clueId
            ? prev.activeClues.map((cl) =>
                cl.id === card.clueId ? { ...cl, status: 'handled' as const, draftText } : cl,
              )
            : prev.activeClues;
          const nextChiefMessages = patchChiefMessagesThreadCards(
            prev.chiefMessages,
            matchesCard,
            (c) => ({
              ...c,
              state: 'sent',
              draftText,
              collisionMessages: undefined,
            }),
          );
          return {
            ...prev,
            activeClues: nextClues,
            chiefMessages: nextChiefMessages,
            counts: {
              ...prev.counts,
              needsYou: nextClues.filter((c) => c.status === 'needs_you').length,
            },
          };
        });
        await refresh();
        return { ok: true };
      }

      if (card.clueId) {
        setSentClueIds((prev) => ({ ...prev, [card.clueId!]: true }));
      }
      setData((prev) => {
        const nextClues = card.clueId
          ? prev.activeClues.map((cl) =>
              cl.id === card.clueId ? { ...cl, status: 'handled' as const, draftText } : cl,
            )
          : prev.activeClues;
        const nextChiefMessages = patchChiefMessagesThreadCards(
          prev.chiefMessages,
          matchesCard,
          (c) => ({
            ...c,
            state: 'sent',
            draftText,
            collisionMessages: undefined,
          }),
        );
        return {
          ...prev,
          activeClues: nextClues,
          chiefMessages: nextChiefMessages,
          counts: {
            ...prev.counts,
            needsYou: nextClues.filter((c) => c.status === 'needs_you').length,
          },
        };
      });
      return { ok: true };
    },
    [isOnline, refresh],
  );

  const archiveThreadCard = useCallback(
    async (card: ChiefThreadCard) => {
      const matchesCard = (c: ChiefThreadCard) =>
        c.id === card.id ||
        (Boolean(card.clueId) && c.clueId === card.clueId) ||
        (c.sessionKey === card.sessionKey && c.triggerMsgId === card.triggerMsgId);

      setData((prev) => {
        const nextClues = card.clueId
          ? prev.activeClues.filter((c) => c.id !== card.clueId)
          : prev.activeClues;
        const nextChiefMessages = patchChiefMessagesThreadCards(
          prev.chiefMessages,
          matchesCard,
          (c) => ({ ...c, state: 'archived', collisionMessages: undefined }),
        );
        return {
          ...prev,
          activeClues: nextClues,
          chiefMessages: nextChiefMessages,
          counts: {
            ...prev.counts,
            needsYou: nextClues.filter((c) => c.status === 'needs_you').length,
          },
        };
      });

      if (isOnline && card.clueId) {
        try {
          await api.actClue(card.clueId, 'ignore');
          await refresh();
        } catch {
          // keep optimistic archive state
        }
      }
    },
    [isOnline, refresh],
  );

  const actOnClue = useCallback(
    async (
      clueId: string,
      action: 'send_draft' | 'ignore' | 'mark_self_replied' | 'teach_auto_similar',
      editedDraftText?: string,
    ) => {
      const priorClue = data.activeClues.find((c) => c.id === clueId);
      if (action !== 'ignore') {
        setSentClueIds((prev) => ({ ...prev, [clueId]: true }));
      }
      setData((prev) => {
        const nextClues =
          action === 'ignore'
            ? prev.activeClues.filter((c) => c.id !== clueId)
            : prev.activeClues.map((c) =>
                c.id === clueId ? { ...c, status: 'handled' as const } : c,
              );
        const pendingCount = nextClues.filter((c) => c.status === 'needs_you').length;
        const nextChiefMessages = patchChiefMessagesThreadCards(
          prev.chiefMessages,
          (c) => c.clueId === clueId,
          (c) => ({
            ...c,
            state: action === 'ignore' ? 'archived' : 'sent',
            draftText: editedDraftText ?? c.draftText,
            collisionMessages: undefined,
          }),
        );
        return {
          ...prev,
          activeClues: nextClues,
          chiefMessages: nextChiefMessages,
          counts: { ...prev.counts, needsYou: pendingCount },
        };
      });
      if (isOnline) {
        try {
          const res = await api.actClue(clueId, action, editedDraftText);
          if (res.collision || res.ok === false) {
            const collisions = res.collisionMessages ?? [];
            setSentClueIds((prev) => {
              const next = { ...prev };
              delete next[clueId];
              return next;
            });
            setData((prev) => {
              let restoredClues = res.activeClues ? [...res.activeClues] : [...prev.activeClues];
              if (!res.activeClues) {
                const updatedClue = res.clue
                  ? res.clue
                  : priorClue
                    ? {
                        ...priorClue,
                        status: 'needs_you' as const,
                        draftText: editedDraftText ?? priorClue.draftText,
                        collisionMessages: collisions,
                      }
                    : null;
                if (updatedClue) {
                  const exists = restoredClues.some((c) => c.id === clueId);
                  restoredClues = exists
                    ? restoredClues.map((c) => (c.id === clueId ? updatedClue : c))
                    : [updatedClue, ...restoredClues];
                }
              }
              const nextChiefMessages = patchChiefMessagesThreadCards(
                prev.chiefMessages,
                (c) => c.clueId === clueId,
                (c) => ({
                  ...c,
                  ...(res.card ?? {}),
                  state: 'collision_paused',
                  draftText: editedDraftText ?? c.draftText,
                  collisionMessages: collisions,
                }),
              );
              return {
                ...prev,
                activeClues: restoredClues,
                chiefMessages: nextChiefMessages,
                counts: {
                  ...prev.counts,
                  needsYou: restoredClues.filter((c) => c.status === 'needs_you').length,
                },
              };
            });
            return;
          }
          await refresh();
        } catch {
          // keep optimistic transition
        }
      }
    },
    [data.activeClues, isOnline, refresh],
  );

  const decideRuleProposal = useCallback(
    async (proposalId: string, approve: boolean) => {
      const target = data.pendingProposals.find((p) => p.id === proposalId);
      setData((prev) => ({
        ...prev,
        pendingProposals: prev.pendingProposals.filter((p) => p.id !== proposalId),
      }));
      if (approve && target) {
        setAcceptedProposalNotice('已写入局部自主权规则，后续同类请求将自动代回');
      }
      if (isOnline) {
        try {
          const res = await api.decideProposal(proposalId, approve);
          setData((prev) => ({
            ...prev,
            pendingProposals: res.proposals,
            autonomyRules: res.rules,
          }));
        } catch {
          // keep optimistic update
        }
      }
    },
    [data.pendingProposals, isOnline],
  );

  const submitMemoryFeedback = useCallback(
    async (
      memoryId: string,
      feedback: 'wrong' | 'forget' | 'irrelevant',
      label: string,
    ) => {
      setMemoryFeedbackMap((prev) => ({ ...prev, [memoryId]: label }));
      if (isOnline) {
        try {
          await api.memoryFeedback(memoryId, feedback);
        } catch {
          // keep local visual confirmation
        }
      }
    },
    [isOnline],
  );

  const updateSettings = useCallback(
    async (patch: Partial<AutonomySettings>) => {
      inFlightSettingsRef.current = { ...(inFlightSettingsRef.current ?? {}), ...patch };
      setData((prev) => ({
        ...prev,
        autonomySettings: { ...prev.autonomySettings, ...patch },
      }));
      if (isOnline) {
        try {
          const res = await api.updateAutonomySettings(patch);
          inFlightSettingsRef.current = null;
          setData((prev) => ({ ...prev, autonomySettings: res.settings }));
        } catch {
          inFlightSettingsRef.current = null;
        }
      } else {
        inFlightSettingsRef.current = null;
      }
    },
    [isOnline],
  );

  const removeRule = useCallback(
    async (ruleId: string) => {
      setData((prev) => ({
        ...prev,
        autonomyRules: prev.autonomyRules.filter((r) => r.id !== ruleId),
      }));
      if (isOnline) {
        try {
          const res = await api.deleteRule(ruleId);
          setData((prev) => ({ ...prev, autonomyRules: res.rules }));
        } catch {
          // keep optimistic delete
        }
      }
    },
    [isOnline],
  );

  const togglePinSession = useCallback(
    async (
      sessionKey: string,
      isPinned: boolean,
      title?: string,
      chatType?: string,
    ) => {
      setData((prev) => {
        if (!isPinned) {
          return {
            ...prev,
            pinnedSessions: prev.pinnedSessions.filter((s) => s.sessionKey !== sessionKey),
          };
        }
        const exists = prev.pinnedSessions.some((s) => s.sessionKey === sessionKey);
        if (exists) return prev;
        return {
          ...prev,
          pinnedSessions: [
            {
              sessionKey,
              title: title ?? sessionKey,
              chatType: (chatType as 'p2p' | 'group' | 'topic') ?? 'group',
              memberCount: 8,
              isExternal: false,
              isPinned: true,
              lastViewedAt: Date.now(),
              lastClueAt: Date.now(),
              suggestUnpin: false,
              updatedAt: Date.now(),
            },
            ...prev.pinnedSessions,
          ],
        };
      });

      if (isOnline) {
        try {
          const res = await api.pinSession(sessionKey, { isPinned, title, chatType });
          setData((prev) => ({ ...prev, pinnedSessions: res.pinnedSessions }));
          await refresh();
        } catch {
          // keep optimistic pin toggle
        }
      }
    },
    [isOnline, refresh],
  );

  const clearAllPinnedSessions = useCallback(async () => {
    setData((prev) => ({ ...prev, pinnedSessions: [] }));
    if (isOnline) {
      try {
        const res = await api.unpinAllSessions();
        setData((prev) => ({
          ...prev,
          pinnedSessions: res.pinnedSessions,
          recentFeishuSessions: res.recentFeishuSessions ?? prev.recentFeishuSessions,
        }));
      } catch {
        // keep optimistic clear
      }
    }
  }, [isOnline]);

  const cleanupSessions = useCallback(
    async (
      mode: 'more_all' | 'selected' | 'stale_clues',
      sessionKeys?: readonly string[],
    ) => {
      const targetSet = new Set(sessionKeys ?? []);
      setData((prev) => {
        if (mode === 'more_all') {
          const moreKeys = new Set((prev.moreFeishuSessions ?? []).map((s) => s.sessionKey));
          const nextClues = prev.activeClues.filter((c) => !moreKeys.has(c.sessionKey));
          return {
            ...prev,
            moreFeishuSessions: [],
            activeClues: nextClues,
            counts: {
              needsYou: nextClues.filter((c) => c.status === 'needs_you').length,
              processing: nextClues.filter((c) => c.status !== 'needs_you').length,
            },
          };
        }

        if (mode === 'selected' && targetSet.size > 0) {
          const nextClues = prev.activeClues.filter((c) => !targetSet.has(c.sessionKey));
          return {
            ...prev,
            pinnedSessions: prev.pinnedSessions.filter((s) => !targetSet.has(s.sessionKey)),
            recentFeishuSessions: (prev.recentFeishuSessions ?? []).filter(
              (s) => !targetSet.has(s.sessionKey),
            ),
            moreFeishuSessions: (prev.moreFeishuSessions ?? []).filter(
              (s) => !targetSet.has(s.sessionKey),
            ),
            activeClues: nextClues,
            counts: {
              needsYou: nextClues.filter((c) => c.status === 'needs_you').length,
              processing: nextClues.filter((c) => c.status !== 'needs_you').length,
            },
          };
        }

        if (mode === 'stale_clues') {
          const tenDaysAgo = Date.now() - 10 * 86_400_000;
          const hasTenDayOld = prev.activeClues.some((c) => c.updatedAt < tenDaysAgo);
          const nextClues = hasTenDayOld
            ? prev.activeClues.filter((c) => c.updatedAt >= tenDaysAgo)
            : prev.activeClues.slice(0, 3);
          return {
            ...prev,
            activeClues: nextClues,
            counts: {
              needsYou: nextClues.filter((c) => c.status === 'needs_you').length,
              processing: nextClues.filter((c) => c.status !== 'needs_you').length,
            },
          };
        }

        return prev;
      });

      if (isOnline) {
        try {
          const res = await api.cleanupSessions({ mode, sessionKeys });
          setData((prev) => ({
            ...prev,
            activeClues: res.activeClues,
            pinnedSessions: res.pinnedSessions,
            recentFeishuSessions: res.recentFeishuSessions ?? prev.recentFeishuSessions,
            moreFeishuSessions: res.moreFeishuSessions ?? prev.moreFeishuSessions,
            counts: {
              needsYou: res.activeClues.filter((c) => c.status === 'needs_you').length,
              processing: res.activeClues.filter((c) => c.status !== 'needs_you').length,
            },
          }));
        } catch {
          // keep optimistic cleanup state
        }
      }
    },
    [isOnline],
  );

  const verifyEpistemicNow = useCallback(
    async (clueIds?: readonly string[]) => {
      if (isVerifyingEpistemic) return;
      setIsVerifyingEpistemic(true);
      try {
        const res = await api.verifyEpistemicNow(clueIds);
        if (res.ok) {
          setData((prev) => ({
            ...prev,
            epistemicReceipts: res.receipts ?? prev.epistemicReceipts,
            foldedExternalClues: res.foldedExternalClues ?? prev.foldedExternalClues,
          }));
          await refresh();
        } else if (isOnline) {
          await syncFeishuNow();
        }
      } finally {
        setIsVerifyingEpistemic(false);
      }
    },
    [isOnline, isVerifyingEpistemic, refresh, syncFeishuNow],
  );

  const restoreFoldedClue = useCallback(
    async (clueId: string) => {
      const targetFolded = data.foldedExternalClues?.find((f) => f.clueId === clueId);
      setData((prev) => {
        const remainingFolded = (prev.foldedExternalClues ?? []).filter(
          (f) => f.clueId !== clueId,
        );
        const alreadyActive = prev.activeClues.some((c) => c.id === clueId);
        const restoredClues =
          !alreadyActive && targetFolded
            ? [
                {
                  id: targetFolded.clueId,
                  sessionKey: targetFolded.sessionKey,
                  sessionTitle: targetFolded.sessionTitle,
                  chatType: 'group' as const,
                  memberCount: 8,
                  isExternal: false,
                  triggerMsgId: `restored_${targetFolded.clueId}`,
                  triggerSenderName: '外部核验恢复',
                  category: 'restored',
                  status: 'needs_you' as const,
                  summary: targetFolded.summary,
                  draftUpdatedCount: 0,
                  effectiveTier: prev.autonomySettings.globalInitialTier,
                  redlineReasons: [],
                  usedMemories: [],
                  messages: [],
                  createdAt: targetFolded.foldedAt,
                  updatedAt: Date.now(),
                },
                ...prev.activeClues,
              ]
            : prev.activeClues;
        return {
          ...prev,
          foldedExternalClues: remainingFolded,
          activeClues: restoredClues,
          counts: {
            ...prev.counts,
            needsYou: restoredClues.filter((c) => c.status === 'needs_you').length,
          },
        };
      });

      if (isOnline) {
        const res = await api.restoreFoldedClue(clueId);
        if (res.ok) {
          await refresh();
        }
      }
    },
    [data.foldedExternalClues, isOnline, refresh],
  );

  return {
    data,
    isOnline,
    isSending,
    isSyncingFeishu,
    isReconnectingFeishu,
    isVerifyingEpistemic,
    chiefStream,
    memoryFeedbackMap,
    sentClueIds,
    acceptedProposalNotice,
    sendChiefMessage,
    syncFeishuNow,
    reconnectFeishu,
    verifyEpistemicNow,
    restoreFoldedClue,
    synthesizeThreadDecision,
    sendThreadCardDraft,
    archiveThreadCard,
    actOnClue,
    decideRuleProposal,
    submitMemoryFeedback,
    updateSettings,
    removeRule,
    togglePinSession,
    clearAllPinnedSessions,
    cleanupSessions,
    refresh,
  };
}
