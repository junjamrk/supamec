import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  ArrowDown,
  Bug,
  FolderGit2,
  GitBranch,
  PanelRight,
  PanelRightClose,
  Plus,
  SearchCode,
  ShieldCheck,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import { ConversationMessage } from '../components/ConversationMessage';
import { FloatingComposerPill } from '../components/FloatingComposerPill';
import { PartnerCallChainDiagram } from '../components/PartnerCallChainDiagram';
import { WorktreeTaskTray } from '../components/WorktreeTaskTray';
import { UI_COPY } from '../data/mockData';
import { usePartnerSession } from '../hooks/usePartnerSession';
import type { TwinWorkspaceState } from '../hooks/useTwinWorkspace';
import { useViewportAnchor, type ViewportAnchorItem } from '../hooks/useViewportAnchor';

export interface PartnerWorkspacePageProps {
  readonly mode: 'dev' | 'meeting';
  readonly workspace: TwinWorkspaceState;
  readonly inspectorOpen?: boolean;
  readonly mobileInspectorOpen?: boolean;
  readonly onToggleInspector?: () => void;
  readonly onCloseMobileInspector?: () => void;
}

interface StarterCardItem {
  readonly title: string;
  readonly desc: string;
  readonly prompt: string;
  readonly actionMode: 'ask' | 'worktree';
}

const DEV_STARTER_CARDS: readonly StarterCardItem[] = [
  {
    title: '梳理仓库架构与主链路',
    desc: '只读扫描当前仓库目录与入口，输出清晰的模块职责图谱',
    prompt: '帮我梳理一下当前仓库的核心目录结构、关键模块职责以及消息/请求主链路。',
    actionMode: 'ask',
  },
  {
    title: '定位某个功能或报错根因',
    desc: '直接在源码里用 rg 与 git 历史定位具体文件与行号',
    prompt: '帮我查一下当前仓库最近几次 git 提交主要改了什么，有没有潜在边界风险？',
    actionMode: 'ask',
  },
  {
    title: '开独立分支动手改代码',
    desc: '拉出隔离 Git Worktree 实改代码，生成真实 git diff 等你审阅后再合回',
    prompt: '帮我在隔离 Worktree 里检查一处可优化的代码细节并给出实际修改补丁供我审阅。',
    actionMode: 'worktree',
  },
];

export const PartnerWorkspacePage: React.FC<PartnerWorkspacePageProps> = ({
  mode,
  workspace,
  inspectorOpen = true,
  mobileInspectorOpen = false,
  onToggleInspector,
  onCloseMobileInspector,
}) => {
  const partner = usePartnerSession(mode, workspace.isOnline);
  const isDev = mode === 'dev';
  const [searchParams, setSearchParams] = useSearchParams();
  const [handoffPrompt, setHandoffPrompt] = useState<string>('');
  const [addingRepoOpen, setAddingRepoOpen] = useState(false);
  const [newRepoPath, setNewRepoPath] = useState('');

  useEffect(() => {
    const incoming = searchParams.get('investigate');
    if (isDev && incoming && incoming.trim()) {
      setHandoffPrompt(incoming.trim());
      partner.setDevActionMode('ask');
      const next = new URLSearchParams(searchParams);
      next.delete('investigate');
      setSearchParams(next, { replace: true });
    }
  }, [isDev, partner, searchParams, setSearchParams]);

  const anchorItems: readonly ViewportAnchorItem[] = useMemo(() => {
    const base = partner.messages.map((m) => ({
      id: m.id,
      isSelf: m.role === 'user',
    }));
    if (partner.liveStream.active) {
      return [...base, { id: 'live_partner_stream', isSelf: false }];
    }
    return base;
  }, [partner.liveStream.active, partner.messages]);

  const partnerAnchor = useViewportAnchor({
    sessionKey: isDev ? '__partner_dev_stream__' : '__partner_meeting_stream__',
    items: anchorItems,
    streamDigest: partner.liveStream.active
      ? `${partner.liveStream.statusText}:${partner.liveStream.draftText.length}`
      : 'idle',
    layoutTrigger: `${inspectorOpen}-${Boolean(handoffPrompt)}`,
  });

  const handleCloseInspector = useCallback(() => {
    if (mobileInspectorOpen) {
      onCloseMobileInspector?.();
    } else {
      onToggleInspector?.();
    }
  }, [mobileInspectorOpen, onCloseMobileInspector, onToggleInspector]);

  const activeRepo = partner.repos.find((r) => r.id === partner.selectedRepoId);

  const title = isDev ? '研发搭档' : UI_COPY.partner.meetingTitle;
  const subtitle = isDev
    ? '绑定本地 Git 仓库：只读查源码根因，或拉出隔离 Worktree 分支改代码审阅真实 Diff'
    : UI_COPY.partner.meetingSubtitle;

  const placeholder = isDev
    ? partner.devActionMode === 'worktree'
      ? `在 ${partner.selectedRepoId} 拉出独立 Worktree 分支并执行编码修改...`
      : `针对仓库 ${partner.selectedRepoId} 提问：查函数、顺链路、排查报错（只读不改文件）...`
    : UI_COPY.composer.meetingPlaceholder;

  const renderInspectorBody = () => (
    <>
      <header className="h-12 shrink-0 px-3 border-b border-hairline-light dark:border-white/8 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <GitBranch
            className="w-3.5 h-3.5 text-mint-ink dark:text-calibrated-mint shrink-0"
            strokeWidth={1.5}
          />
          <span className="text-[12.5px] font-medium text-ink-strong dark:text-chalk-ink truncate">
            {isDev ? '隔离分支改动托盘' : UI_COPY.partner.meetingTrayTitle}
          </span>
          <span className="font-mono text-[10.5px] px-1.5 py-0.2 rounded bg-paper-hover dark:bg-graphite-hover text-ink-muted dark:text-muted-pewter shrink-0">
            {partner.tasks.length}
          </span>
        </div>

        <button
          type="button"
          onClick={handleCloseInspector}
          title="收起右侧托盘面板 (⌘⇧I)"
          className="p-1.5 rounded-lg text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink hover:bg-paper-hover dark:hover:bg-graphite-hover transition-colors cursor-pointer shrink-0"
        >
          <PanelRightClose className="w-4 h-4" strokeWidth={1.5} />
        </button>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto p-3 flex flex-col gap-3">
        {partner.tasks.length === 0 && !partner.actionFeedbackBanner ? (
          <div className="rounded-xl bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7 p-4 flex flex-col gap-2 text-[12px] text-ink-muted dark:text-muted-pewter">
            <span className="font-medium text-ink-strong dark:text-chalk-ink">
              {isDev ? '当前暂无隔离 Worktree 改动' : '暂无近期会议参谋卡片'}
            </span>
            <p className="leading-relaxed">
              {isDev
                ? '切换到「开隔离分支改代码」模式后，所有代码改动均在独立 Git Worktree 生成真实 Unified Diff，审阅通过后再一键应用回主目录。'
                : '会前 10 分钟简报与会后承诺对账入账记录将自动汇总在此面板。'}
            </p>
          </div>
        ) : (
          <WorktreeTaskTray
            trayTitle={isDev ? '隔离分支改动托盘' : UI_COPY.partner.meetingTrayTitle}
            tasks={partner.tasks}
            isExpanded
            expandedDiffTaskId={partner.expandedDiffTaskId}
            actionFeedbackBanner={partner.actionFeedbackBanner}
            showDevActions={isDev}
            onToggleExpand={partner.toggleTray}
            onToggleDiff={partner.toggleDiffPreview}
            onApplyToRepo={(id) => {
              void partner.applyWorktreeToRepo(id);
            }}
            onMergeTask={(id) => {
              void partner.mergeWorktreeTask(id);
            }}
            onReviseTask={(id, note) => {
              void partner.reviseWorktreeTask(id, note);
            }}
            onAbandonTask={(id) => {
              void partner.abandonWorktreeTask(id);
            }}
          />
        )}
      </div>

      <footer className="h-8 shrink-0 px-3 border-t border-hairline-light dark:border-white/7 flex items-center justify-between font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter">
        <span>{isDev ? 'WORKTREE ISOLATION' : 'EAR_HUD READONLY'}</span>
        <span className="truncate max-w-44">
          {activeRepo ? `REPO: ${activeRepo.id}@${activeRepo.branch}` : 'REPO: supamec'}
        </span>
      </footer>
    </>
  );

  return (
    <div className="w-full h-full overflow-hidden flex">
      {/* Center Partner Stage */}
      <div className="flex-1 min-w-0 h-full flex flex-col overflow-hidden bg-paper-canvas dark:bg-obsidian-canvas relative">
        {/* Sticky Partner Header */}
        <header className="shrink-0 px-4 py-2.5 border-b border-hairline-light dark:border-white/7 bg-paper-canvas/95 dark:bg-obsidian-canvas/95 flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex items-baseline gap-2.5 min-w-0">
              <h1 className="text-[15px] font-medium tracking-tight text-ink-strong dark:text-chalk-ink shrink-0">
                {title}
              </h1>
              <p className="hidden sm:block text-[12px] text-ink-muted dark:text-muted-pewter truncate">
                {subtitle}
              </p>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {!isDev ? (
                <div className="px-2.5 py-0.5 rounded-full bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/7 text-mint-ink dark:text-calibrated-mint font-mono text-[11px] inline-flex items-center gap-1.5">
                  <ShieldCheck className="w-3 h-3" strokeWidth={1.5} />
                  <span>{UI_COPY.partner.meetingBadge}</span>
                </div>
              ) : null}

              {onToggleInspector ? (
                <button
                  type="button"
                  onClick={onToggleInspector}
                  title="切换右侧隔离分支改动托盘 (⌘⇧I)"
                  className={`h-7 px-2 rounded-lg border inline-flex items-center gap-1 font-mono text-[11px] transition-colors cursor-pointer ${
                    inspectorOpen
                      ? 'bg-mint-ink/12 dark:bg-calibrated-mint/14 border-mint-ink/30 dark:border-calibrated-mint/30 text-mint-ink dark:text-calibrated-mint'
                      : 'bg-paper-hover dark:bg-graphite-hover border-hairline-light dark:border-white/8 text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink'
                  }`}
                >
                  <PanelRight className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>{partner.tasks.length}</span>
                </button>
              ) : null}
            </div>
          </div>

          {isDev ? (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="inline-flex items-center gap-1 font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
                    <FolderGit2
                      className="w-3.5 h-3.5 text-mint-ink dark:text-calibrated-mint"
                      strokeWidth={1.5}
                    />
                    <span>仓库:</span>
                  </span>

                  {partner.repos.length > 0 ? (
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {partner.repos.map((repo) => {
                        const selected = repo.id === partner.selectedRepoId;
                        return (
                          <button
                            key={repo.id}
                            type="button"
                            onClick={() => partner.setSelectedRepoId(repo.id)}
                            title={repo.path}
                            className={`h-6 px-2 rounded-md font-mono text-[11px] inline-flex items-center gap-1 transition-all cursor-pointer border ${
                              selected
                                ? 'bg-mint-ink dark:bg-calibrated-mint text-paper-canvas dark:text-obsidian-canvas border-transparent font-medium'
                                : 'bg-paper-hover dark:bg-graphite-hover text-ink-strong dark:text-chalk-ink border-hairline-light dark:border-white/8 hover:border-mint-ink/40 dark:hover:border-calibrated-mint/40'
                            }`}
                          >
                            <span>{repo.id}</span>
                            <span className="opacity-75 text-[10px]">({repo.branch})</span>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <span className="font-mono text-[11px] text-ink-strong dark:text-chalk-ink">
                      supamec
                    </span>
                  )}

                  <button
                    type="button"
                    onClick={() => setAddingRepoOpen((prev) => !prev)}
                    className="h-6 px-2 rounded-md bg-paper-hover/70 dark:bg-graphite-hover/70 hover:bg-paper-hover dark:hover:bg-graphite-hover border border-hairline-light dark:border-white/8 font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink inline-flex items-center gap-1 transition-colors cursor-pointer"
                  >
                    <Plus className="w-3 h-3" strokeWidth={1.5} />
                    <span>添加仓库</span>
                  </button>
                </div>

                <div className="inline-flex items-center p-0.5 rounded-lg bg-paper-well dark:bg-surface-lowest border border-hairline-light dark:border-white/8">
                  <button
                    type="button"
                    onClick={() => partner.setDevActionMode('ask')}
                    className={`h-6 px-2.5 rounded-md text-[11.5px] inline-flex items-center gap-1.5 transition-all cursor-pointer ${
                      partner.devActionMode === 'ask'
                        ? 'bg-paper-pill dark:bg-graphite-hover text-ink-strong dark:text-chalk-ink font-medium shadow-2xs'
                        : 'text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink'
                    }`}
                  >
                    <SearchCode
                      className="w-3 h-3 text-mint-ink dark:text-calibrated-mint"
                      strokeWidth={1.5}
                    />
                    <span>读代码 / 查问题</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => partner.setDevActionMode('worktree')}
                    className={`h-6 px-2.5 rounded-md text-[11.5px] inline-flex items-center gap-1.5 transition-all cursor-pointer ${
                      partner.devActionMode === 'worktree'
                        ? 'bg-mint-ink dark:bg-calibrated-mint text-paper-canvas dark:text-obsidian-canvas font-medium'
                        : 'text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink'
                    }`}
                  >
                    <Wrench className="w-3 h-3" strokeWidth={1.5} />
                    <span>开隔离分支改代码</span>
                  </button>
                </div>
              </div>

              {addingRepoOpen ? (
                <div className="flex items-center gap-2 pt-1">
                  <input
                    type="text"
                    value={newRepoPath}
                    onChange={(e) => setNewRepoPath(e.target.value)}
                    placeholder="输入本机 Git 仓库绝对路径，例如 ~/Documents/my-service"
                    className="flex-1 h-7 px-3 rounded-lg bg-paper-well dark:bg-surface-lowest border border-hairline-light dark:border-white/10 font-mono text-[11.5px] text-ink-strong dark:text-chalk-ink focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      void partner.addLocalRepo(newRepoPath).then((ok) => {
                        if (ok) {
                          setNewRepoPath('');
                          setAddingRepoOpen(false);
                        }
                      });
                    }}
                    className="h-7 px-3 rounded-lg bg-mint-ink dark:bg-calibrated-mint text-paper-canvas dark:text-obsidian-canvas text-[11.5px] font-medium cursor-pointer"
                  >
                    绑定仓库
                  </button>
                  <button
                    type="button"
                    onClick={() => setAddingRepoOpen(false)}
                    className="p-1 text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" strokeWidth={1.5} />
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
        </header>

        {/* Scrollable Partner Stream */}
        <div
          ref={partnerAnchor.scrollerRef}
          onScroll={partnerAnchor.handleScroll}
          className="flex-1 min-h-0 overflow-y-auto viewport-scroller px-5 py-4"
        >
          <div
            ref={partnerAnchor.contentRef}
            className="max-w-reading w-full mx-auto flex flex-col gap-5 pb-2"
          >
            {isDev && handoffPrompt ? (
              <section className="p-3.5 rounded-xl bg-amber-ink/10 dark:bg-safety-amber/12 border border-amber-ink/30 dark:border-safety-amber/30 flex flex-col gap-2.5 msg-enter">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Bug
                      className="w-4 h-4 text-amber-ink dark:text-safety-amber shrink-0"
                      strokeWidth={1.5}
                    />
                    <span className="text-[13px] font-medium text-ink-strong dark:text-chalk-ink">
                      已从飞书载入 SOC / Bug 排查上下文
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setHandoffPrompt('')}
                    className="p-1 rounded text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" strokeWidth={1.5} />
                  </button>
                </div>

                <p className="text-[12.5px] leading-relaxed text-ink-body dark:text-on-surface line-clamp-3">
                  {handoffPrompt}
                </p>

                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    disabled={partner.isSending}
                    onClick={() => {
                      const promptToRun = handoffPrompt;
                      setHandoffPrompt('');
                      partner.setDevActionMode('ask');
                      void partner.sendPartnerMessage(promptToRun, 'ask');
                    }}
                    className="h-7 px-3 rounded-lg bg-mint-ink dark:bg-calibrated-mint text-paper-canvas dark:text-obsidian-canvas text-[12px] font-medium inline-flex items-center gap-1.5 hover:opacity-90 transition-opacity cursor-pointer"
                  >
                    <SearchCode className="w-3.5 h-3.5" strokeWidth={1.5} />
                    <span>立即只读排查根因</span>
                  </button>

                  <button
                    type="button"
                    disabled={partner.isSending}
                    onClick={() => {
                      const promptToRun = handoffPrompt;
                      setHandoffPrompt('');
                      partner.setDevActionMode('worktree');
                      void partner.sendPartnerMessage(promptToRun, 'worktree');
                    }}
                    className="h-7 px-3 rounded-lg bg-paper-pill dark:bg-slate-pill hover:bg-paper-hover dark:hover:bg-graphite-hover border border-hairline-light dark:border-white/10 text-ink-strong dark:text-chalk-ink text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <Wrench
                      className="w-3.5 h-3.5 text-mint-ink dark:text-calibrated-mint"
                      strokeWidth={1.5}
                    />
                    <span>拉隔离 Worktree 分支修复</span>
                  </button>
                </div>
              </section>
            ) : null}

            {isDev && partner.messages.length === 0 && !partner.liveStream.active ? (
              <section className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-1">
                {DEV_STARTER_CARDS.map((card) => (
                  <button
                    key={card.title}
                    type="button"
                    onClick={() => {
                      partner.setDevActionMode(card.actionMode);
                      void partner.sendPartnerMessage(card.prompt, card.actionMode);
                    }}
                    className="p-3.5 rounded-xl bg-paper-pill dark:bg-slate-pill hover:bg-paper-hover dark:hover:bg-graphite-hover border border-hairline-light dark:border-white/7 text-left flex flex-col justify-between gap-3 transition-all cursor-pointer group"
                  >
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[13px] font-medium text-ink-strong dark:text-chalk-ink group-hover:text-mint-ink dark:group-hover:text-calibrated-mint transition-colors">
                          {card.title}
                        </span>
                        <Sparkles
                          className="w-3.5 h-3.5 text-mint-ink dark:text-calibrated-mint shrink-0"
                          strokeWidth={1.5}
                        />
                      </div>
                      <p className="text-[12px] leading-relaxed text-ink-muted dark:text-muted-pewter">
                        {card.desc}
                      </p>
                    </div>
                    <span className="font-mono text-[10.5px] text-mint-ink dark:text-calibrated-mint">
                      {card.actionMode === 'worktree' ? '点击开分支实改 ->' : '点击只读分析 ->'}
                    </span>
                  </button>
                ))}
              </section>
            ) : null}

            {isDev && (partner.tasks.length > 0 || partner.liveStream.active) ? (
              <PartnerCallChainDiagram
                repoId={partner.selectedRepoId}
                activeTask={partner.tasks[0]}
                isStreaming={partner.liveStream.active}
                streamStatusText={partner.liveStream.statusText}
              />
            ) : null}

            <section className="flex flex-col gap-5 w-full">
              {partner.messages.map((msg) => (
                <ConversationMessage
                  key={msg.id}
                  message={msg}
                  rawUnifiedDiff={msg.rawUnifiedDiff}
                  twinName={workspace.data.twinName}
                  avatarUrl={workspace.data.avatarUrl}
                  invertAvatarForTwin={workspace.data.invertAvatarForTwin}
                  memoryFeedbackMap={workspace.memoryFeedbackMap}
                  onMemoryFeedback={(memId, fb, label) => {
                    void workspace.submitMemoryFeedback(memId, fb, label);
                  }}
                />
              ))}

              {partner.liveStream.active ? (
                <ConversationMessage
                  key="live_partner_stream"
                  message={{
                    id: 'live_partner_stream',
                    role: 'twin',
                    authorLabel: isDev
                      ? `研发搭档 · ${partner.selectedRepoId}`
                      : '会议参谋 · HUD',
                    content: partner.liveStream.draftText,
                    via: 'desktop',
                    usedMemories: [],
                    createdAt: partner.liveStream.startedAt || Date.now(),
                  }}
                  twinName={workspace.data.twinName}
                  avatarUrl={workspace.data.avatarUrl}
                  invertAvatarForTwin={workspace.data.invertAvatarForTwin}
                  memoryFeedbackMap={workspace.memoryFeedbackMap}
                  isStreaming
                  statusText={partner.liveStream.statusText}
                  toolSteps={partner.liveStream.toolSteps}
                  reasoningPreview={partner.liveStream.reasoningPreview}
                  onMemoryFeedback={() => {}}
                />
              ) : null}
            </section>
          </div>
        </div>

        {!partnerAnchor.followTail ? (
          <div className="absolute bottom-24 left-1/2 -translate-x-1/2 z-20">
            <button
              type="button"
              onClick={partnerAnchor.jumpToBottom}
              className="rounded-full bg-paper-pill/95 dark:bg-slate-pill/95 backdrop-blur-md border border-mint-ink/35 dark:border-calibrated-mint/35 px-3 py-1 shadow-lg font-mono text-[11px] text-mint-ink dark:text-calibrated-mint inline-flex items-center gap-1 hover:underline cursor-pointer"
            >
              <ArrowDown className="w-3 h-3" strokeWidth={1.5} />
              <span>回到底部</span>
            </button>
          </div>
        ) : null}

        {/* Docked Partner Composer */}
        <FloatingComposerPill
          docked
          variant="partner"
          sessionKey={isDev ? '__partner_dev__' : '__partner_meeting__'}
          placeholder={placeholder}
          prefillText={isDev ? handoffPrompt : undefined}
          isSending={partner.isSending}
          onSubmit={(txt) => {
            if (handoffPrompt) setHandoffPrompt('');
            return partner.sendPartnerMessage(txt);
          }}
        />
      </div>

      {/* Right Collapsible Worktree Task Tray Inspector */}
      {inspectorOpen ? (
        <aside className="hidden lg:flex w-85 xl:w-90 shrink-0 h-full border-l border-hairline-light dark:border-white/8 bg-paper-rail/70 dark:bg-frosted-carbon/85 flex-col overflow-hidden">
          {renderInspectorBody()}
        </aside>
      ) : null}

      {mobileInspectorOpen ? (
        <div className="lg:hidden fixed inset-0 top-8 z-40 flex justify-end">
          <button
            type="button"
            aria-label="Close partner inspector"
            onClick={handleCloseInspector}
            className="fixed inset-0 top-8 bg-ink-strong/35 dark:bg-obsidian-canvas/65 backdrop-blur-xs"
          />
          <aside className="relative z-50 w-85 max-w-[92vw] h-full border-l border-hairline-light dark:border-white/10 bg-paper-rail dark:bg-frosted-carbon shadow-2xl flex flex-col overflow-hidden">
            {renderInspectorBody()}
          </aside>
        </div>
      ) : null}
    </div>
  );
};

export default PartnerWorkspacePage;
