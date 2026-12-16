import { useCallback, useEffect, useState } from 'react';
import {
  api,
  type ApiAuthorizedRepo,
  type ApiDevPartnerTask,
  type ApiMeetingRecord,
} from '../api';
import { UI_COPY } from '../data/mockData';
import type { LiveStreamState } from './useTwinWorkspace';
import type { ChiefMessage, WorktreeTaskItem } from '../types';

export type PartnerMessageItem = ChiefMessage & { readonly rawUnifiedDiff?: string };

export interface PartnerSessionHookState {
  readonly repos: readonly ApiAuthorizedRepo[];
  readonly selectedRepoId: string;
  readonly devActionMode: 'ask' | 'worktree';
  readonly tasks: readonly WorktreeTaskItem[];
  readonly messages: readonly PartnerMessageItem[];
  readonly liveStream: LiveStreamState;
  readonly isTrayExpanded: boolean;
  readonly expandedDiffTaskId: string | null;
  readonly actionFeedbackBanner: string | null;
  readonly isSending: boolean;
  readonly setSelectedRepoId: (repoId: string) => void;
  readonly setDevActionMode: (mode: 'ask' | 'worktree') => void;
  readonly addLocalRepo: (repoPath: string) => Promise<boolean>;
  readonly toggleTray: () => void;
  readonly toggleDiffPreview: (taskId: string) => void;
  readonly applyWorktreeToRepo: (taskId: string) => Promise<void>;
  readonly mergeWorktreeTask: (taskId: string) => Promise<void>;
  readonly reviseWorktreeTask: (taskId: string, note?: string) => Promise<void>;
  readonly abandonWorktreeTask: (taskId: string) => Promise<void>;
  readonly sendPartnerMessage: (
    text: string,
    overrideMode?: 'ask' | 'worktree',
  ) => Promise<void>;
}

const IDLE_STREAM: LiveStreamState = {
  active: false,
  statusText: '',
  draftText: '',
  reasoningPreview: '',
  toolSteps: [],
  startedAt: 0,
};

function cleanToolTitle(raw?: string): string {
  if (!raw) return '正在检索代码库';
  return raw.replace(/^[^\u4e00-\u9fa5A-Za-z0-9/._-]+/, '').trim() || '正在检索代码库';
}

function mapApiDevTask(t: ApiDevPartnerTask): WorktreeTaskItem {
  const status: WorktreeTaskItem['status'] =
    t.status === 'running'
      ? 'running'
      : t.status === 'draft_mr_opened' || t.status === 'applied_to_repo'
        ? 'merged'
        : 'review_diff';
  const statusLabel =
    t.status === 'applied_to_repo'
      ? `已应用回本地主仓库 · ${t.diffSummary}`
      : t.status === 'draft_mr_opened'
        ? `Draft MR · ${t.draftMrUrl ?? '已就绪'}`
        : `待审补丁 · ${t.diffSummary}`;
  return {
    id: t.id,
    branchName: t.branchName,
    title: t.title,
    status,
    statusLabel,
    metaTag: t.repoId,
    worktreePath: t.worktreePath,
    changedFiles: t.changedFiles,
    steps: t.steps,
    rawUnifiedDiff: t.rawUnifiedDiff,
    diffPreview: t.diffPatch,
  };
}

function mapApiMeetingTask(m: ApiMeetingRecord): WorktreeTaskItem {
  const d = new Date(m.scheduledStartAt);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return {
    id: m.id,
    branchName: `${hh}:${mm} · ${m.stage}`,
    title: m.title,
    status: m.stage === 'live' ? 'running' : m.stage === 'ended' ? 'merged' : 'review_diff',
    statusLabel:
      m.stage === 'ended'
        ? `已入账 ${m.createdLoopIds.length} 条承诺`
        : m.stage === 'live'
          ? '会中隐形 HUD 守候中'
          : '会前简报已就绪',
    metaTag: 'ear-hud',
  };
}

export function usePartnerSession(
  mode: 'dev' | 'meeting',
  isOnline: boolean,
): PartnerSessionHookState {
  const [repos, setRepos] = useState<readonly ApiAuthorizedRepo[]>([]);
  const [selectedRepoId, setSelectedRepoId] = useState<string>('supamec');
  const [devActionMode, setDevActionMode] = useState<'ask' | 'worktree'>('ask');
  const [devTasks, setDevTasks] = useState<readonly WorktreeTaskItem[]>([]);
  const [meetingTasks, setMeetingTasks] = useState<readonly WorktreeTaskItem[]>([]);
  const [devMessages, setDevMessages] = useState<readonly PartnerMessageItem[]>([]);
  const [meetingMessages, setMeetingMessages] = useState<readonly PartnerMessageItem[]>([]);
  const [liveStream, setLiveStream] = useState<LiveStreamState>(IDLE_STREAM);
  const [isTrayExpanded, setIsTrayExpanded] = useState(true);
  const [expandedDiffTaskId, setExpandedDiffTaskId] = useState<string | null>(null);
  const [actionFeedbackBanner, setActionFeedbackBanner] = useState<string | null>(null);
  const [isSending, setIsSending] = useState(false);

  const syncFromServer = useCallback(async () => {
    if (!isOnline) {
      return;
    }
    try {
      if (mode === 'dev') {
        const res = await api.getDevPartner();
        if (res.repos && res.repos.length > 0) {
          setRepos(res.repos);
          setSelectedRepoId((prev) =>
            res.repos!.some((r) => r.id === prev) ? prev : res.repos![0]!.id,
          );
        }
        setDevTasks(res.tasks.map(mapApiDevTask));
        setDevMessages(res.messages);
      } else {
        const res = await api.getMeetingPartner();
        setMeetingTasks(res.meetings.map(mapApiMeetingTask));
        setMeetingMessages(res.messages);
      }
    } catch {
      // keep existing state
    }
  }, [isOnline, mode]);

  useEffect(() => {
    void syncFromServer();
  }, [syncFromServer]);

  useEffect(() => {
    if (!isOnline || mode !== 'dev') return;
    let es: EventSource | null = null;
    try {
      es = new EventSource('/api/events');
      es.addEventListener('trace.event', (evt: MessageEvent) => {
        try {
          const parsed = JSON.parse(String(evt.data)) as {
            event?: {
              session_key?: string;
              kind?: string;
              title?: string;
              delta?: string;
            };
          };
          const ev = parsed.event;
          if (!ev || ev.session_key !== 'v1:partner:dev') return;

          if (ev.kind === 'turn_start') {
            setLiveStream((prev) => ({
              active: true,
              statusText: '正在定位仓库源码与符号锚点...',
              draftText: prev.active ? prev.draftText : '',
              reasoningPreview: '',
              toolSteps: prev.active ? prev.toolSteps : [],
              startedAt: prev.startedAt || Date.now(),
            }));
          } else if (ev.kind === 'tool_start') {
            const label = cleanToolTitle(ev.title);
            setLiveStream((prev) => ({
              ...prev,
              active: true,
              statusText: label,
              toolSteps: prev.toolSteps.includes(label)
                ? prev.toolSteps
                : [...prev.toolSteps, label],
            }));
          } else if (ev.kind === 'reasoning_delta' && ev.delta) {
            setLiveStream((prev) => ({
              ...prev,
              active: true,
              reasoningPreview: `${prev.reasoningPreview}${ev.delta}`.slice(-160),
            }));
          } else if (ev.kind === 'draft_delta' && ev.delta) {
            setLiveStream((prev) => ({
              ...prev,
              active: true,
              draftText: `${prev.draftText}${ev.delta}`,
            }));
          }
        } catch {
          // ignore
        }
      });
    } catch {
      // ignore
    }
    return () => {
      es?.close();
    };
  }, [isOnline, mode]);

  const tasks = mode === 'dev' ? devTasks : meetingTasks;
  const messages = mode === 'dev' ? devMessages : meetingMessages;

  const toggleTray = useCallback(() => {
    setIsTrayExpanded((prev) => !prev);
  }, []);

  const toggleDiffPreview = useCallback((taskId: string) => {
    setExpandedDiffTaskId((prev) => (prev === taskId ? null : taskId));
  }, []);

  const addLocalRepo = useCallback(
    async (repoPath: string): Promise<boolean> => {
      const trimmed = repoPath.trim();
      if (!trimmed || !isOnline) return false;
      try {
        const res = await api.addDevRepo(trimmed);
        setRepos(res.repos);
        const last = res.repos[res.repos.length - 1];
        if (last) setSelectedRepoId(last.id);
        setActionFeedbackBanner(`已绑定本地 Git 仓库：${last?.path ?? trimmed}`);
        return true;
      } catch (err) {
        setActionFeedbackBanner(
          err instanceof Error ? err.message : '添加仓库失败，请确认路径下包含 .git',
        );
        return false;
      }
    },
    [isOnline],
  );

  const applyWorktreeToRepo = useCallback(
    async (taskId: string) => {
      if (mode === 'dev' && isOnline) {
        try {
          const res = await api.actDevPartnerTask(taskId, 'apply_to_repo');
          setDevTasks(res.tasks.map(mapApiDevTask));
          setActionFeedbackBanner(res.message);
          return;
        } catch (err) {
          setActionFeedbackBanner(err instanceof Error ? err.message : '应用补丁失败');
        }
      }
    },
    [isOnline, mode],
  );

  const mergeWorktreeTask = useCallback(
    async (taskId: string) => {
      if (mode === 'dev' && isOnline) {
        try {
          const res = await api.actDevPartnerTask(taskId, 'open_draft_mr');
          setDevTasks(res.tasks.map(mapApiDevTask));
          setActionFeedbackBanner(res.message);
          return;
        } catch {
          // fallback below
        }
      }
      const updater = (list: readonly WorktreeTaskItem[]) =>
        list.map((item) =>
          item.id === taskId
            ? { ...item, status: 'merged' as const, statusLabel: UI_COPY.partner.mergedLabel }
            : item,
        );
      if (mode === 'dev') setDevTasks(updater);
      else setMeetingTasks(updater);
    },
    [isOnline, mode],
  );

  const reviseWorktreeTask = useCallback(
    async (taskId: string, note?: string) => {
      if (mode === 'dev' && isOnline) {
        setLiveStream({
          active: true,
          statusText: '正在隔离 Worktree 中按要求继续修改...',
          draftText: '',
          reasoningPreview: '',
          toolSteps: [],
          startedAt: Date.now(),
        });
        try {
          const res = await api.actDevPartnerTask(taskId, 'request_revision', note);
          setDevTasks(res.tasks.map(mapApiDevTask));
          setActionFeedbackBanner(res.message);
          return;
        } catch (err) {
          setActionFeedbackBanner(err instanceof Error ? err.message : '继续修改失败');
        } finally {
          setLiveStream(IDLE_STREAM);
        }
      }
    },
    [isOnline, mode],
  );

  const abandonWorktreeTask = useCallback(
    async (taskId: string) => {
      if (mode === 'dev' && isOnline) {
        try {
          const res = await api.actDevPartnerTask(taskId, 'abandon');
          setDevTasks(res.tasks.map(mapApiDevTask));
          setActionFeedbackBanner(res.message);
          return;
        } catch {
          // fallback below
        }
      }
      setDevTasks((prev) => prev.filter((item) => item.id !== taskId));
    },
    [isOnline, mode],
  );

  const sendPartnerMessage = useCallback(
    async (rawText: string, overrideMode?: 'ask' | 'worktree') => {
      const text = rawText.trim();
      if (!text || isSending) return;
      const effectiveMode = overrideMode ?? devActionMode;
      setIsSending(true);
      const setList = mode === 'dev' ? setDevMessages : setMeetingMessages;
      const authorLabel = mode === 'dev' ? `研发搭档 · ${selectedRepoId}` : '会议参谋 · HUD';
      const modelTag =
        mode === 'dev'
          ? effectiveMode === 'worktree'
            ? 'isolated-worktree'
            : 'read-only-code'
          : 'ear-hud';

      const now = Date.now();
      const optimisticId = `p_u_${now}`;
      setList((prev) => [
        ...prev,
        {
          id: optimisticId,
          role: 'user',
          content: text,
          via: 'desktop',
          usedMemories: [],
          createdAt: now,
        },
      ]);

      setLiveStream({
        active: true,
        statusText:
          mode === 'dev'
            ? effectiveMode === 'worktree'
              ? `正在为 ${selectedRepoId} 拉取独立 Git Worktree 并修改代码...`
              : `正在只读检索 ${selectedRepoId} 源码...`
            : '正在调取会议纪要与承诺账本...',
        draftText: '',
        reasoningPreview: '',
        toolSteps: [],
        startedAt: now,
      });

      try {
        if (isOnline) {
          if (mode === 'dev') {
            const res = await api.sendDevPartner(text, {
              repoId: selectedRepoId,
              mode: effectiveMode,
            });
            setDevMessages((prev) => [
              ...prev.filter((m) => m.id !== optimisticId),
              res.userMsg,
              { ...res.partnerMsg, authorLabel, modelTag },
            ]);
            setDevTasks(res.tasks.map(mapApiDevTask));
            if (res.tasks[0] && effectiveMode === 'worktree') {
              setExpandedDiffTaskId(res.tasks[0].id);
            }
          } else {
            const res = await api.askMeetingPartner(text);
            setMeetingMessages((prev) => [
              ...prev.filter((m) => m.id !== optimisticId),
              res.userMsg,
              { ...res.advisorMsg, authorLabel, modelTag },
            ]);
          }
        } else {
          setList((prev) => [
            ...prev,
            {
              id: `p_a_${Date.now()}`,
              role: 'twin',
              authorLabel,
              modelTag,
              content: `已收到指令：「${text}」。请确认分身守护进程在线（\`npm start\`）后执行。`,
              via: 'desktop',
              usedMemories: [],
              createdAt: Date.now(),
            },
          ]);
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : '执行失败';
        setList((prev) => [
          ...prev,
          {
            id: `p_err_${Date.now()}`,
            role: 'twin',
            authorLabel,
            modelTag,
            content: `执行遇到问题：${detail}`,
            via: 'system',
            usedMemories: [],
            createdAt: Date.now(),
          },
        ]);
      } finally {
        setLiveStream(IDLE_STREAM);
        setIsSending(false);
      }
    },
    [devActionMode, isOnline, isSending, mode, selectedRepoId],
  );

  return {
    repos,
    selectedRepoId,
    devActionMode,
    tasks,
    messages,
    liveStream,
    isTrayExpanded,
    expandedDiffTaskId,
    actionFeedbackBanner,
    isSending,
    setSelectedRepoId,
    setDevActionMode,
    addLocalRepo,
    toggleTray,
    toggleDiffPreview,
    applyWorktreeToRepo,
    mergeWorktreeTask,
    reviseWorktreeTask,
    abandonWorktreeTask,
    sendPartnerMessage,
  };
}
