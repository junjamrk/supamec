import React, { useState } from 'react';
import { Check, ChevronRight, FileCode2, FolderGit2, Trash2 } from 'lucide-react';
import { UI_COPY } from '../data/mockData';
import type { WorktreeTaskItem } from '../types';

export interface WorktreeTaskTrayProps {
  readonly trayTitle: string;
  readonly tasks: readonly WorktreeTaskItem[];
  readonly isExpanded: boolean;
  readonly expandedDiffTaskId: string | null;
  readonly actionFeedbackBanner: string | null;
  readonly showDevActions?: boolean;
  readonly onToggleExpand: () => void;
  readonly onToggleDiff: (taskId: string) => void;
  readonly onApplyToRepo?: (taskId: string) => void;
  readonly onMergeTask: (taskId: string) => void;
  readonly onReviseTask?: (taskId: string, note?: string) => void;
  readonly onAbandonTask?: (taskId: string) => void;
}

export const WorktreeTaskTray: React.FC<WorktreeTaskTrayProps> = ({
  trayTitle,
  tasks,
  isExpanded,
  expandedDiffTaskId,
  actionFeedbackBanner,
  showDevActions = true,
  onToggleExpand,
  onToggleDiff,
  onApplyToRepo,
  onMergeTask,
  onReviseTask,
  onAbandonTask,
}) => {
  const [revisingTaskId, setRevisingTaskId] = useState<string | null>(null);
  const [revisionNote, setRevisionNote] = useState('');

  if (tasks.length === 0 && !actionFeedbackBanner) {
    return null;
  }

  return (
    <section className="rounded-xl bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7 overflow-hidden transition-all">
      <div className="px-4 py-2.5 flex items-center justify-between border-b border-hairline-light dark:border-white/6 bg-paper-rail/50 dark:bg-frosted-carbon/40">
        <button
          type="button"
          onClick={onToggleExpand}
          className="inline-flex items-center gap-2 text-left cursor-pointer"
        >
          <ChevronRight
            className={`w-3.5 h-3.5 text-ink-muted dark:text-muted-pewter transition-transform duration-150 ${
              isExpanded ? 'rotate-90' : 'rotate-0'
            }`}
            strokeWidth={1.5}
          />
          <span className="text-[13px] font-medium text-ink-strong dark:text-chalk-ink">
            {trayTitle}
          </span>
          <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter bg-paper-hover dark:bg-white/6 px-1.5 py-0.5 rounded leading-none">
            {tasks.length}
          </span>
        </button>

        <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
          隔离分支改动先审阅 Diff，确认后再合回主目录
        </span>
      </div>

      {actionFeedbackBanner ? (
        <div className="px-4 py-2 border-b border-hairline-light dark:border-white/6 bg-mint-ink/8 dark:bg-calibrated-mint/10 flex items-center gap-2 font-mono text-[11px] text-mint-ink dark:text-calibrated-mint">
          <Check className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
          <span>{actionFeedbackBanner}</span>
        </div>
      ) : null}

      {isExpanded && tasks.length > 0 ? (
        <div className="flex flex-col divide-y divide-hairline-light dark:divide-white/6">
          {tasks.map((task) => {
            const isDiffOpen = expandedDiffTaskId === task.id;
            const isRunning = task.status === 'running';
            const isMerged = task.status === 'merged';
            const hasAnyDiff = Boolean(task.rawUnifiedDiff || task.diffPreview);

            return (
              <div
                key={task.id}
                className="p-3.5 flex flex-col gap-2.5 hover:bg-paper-hover/40 dark:hover:bg-graphite-hover/40 transition-colors"
              >
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                  <div className="flex flex-col gap-1.5 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className={`font-mono text-[11px] px-2 py-0.5 rounded border shrink-0 ${
                          task.status === 'review_diff'
                            ? 'text-mint-ink dark:text-calibrated-mint bg-mint-ink/10 dark:bg-calibrated-mint/10 border-mint-ink/25 dark:border-calibrated-mint/20'
                            : 'text-ink-muted dark:text-muted-pewter bg-paper-hover dark:bg-white/5 border-hairline-light dark:border-white/8'
                        }`}
                      >
                        {task.branchName}
                      </span>
                      <span className="text-[13px] font-medium text-ink-strong dark:text-chalk-ink truncate">
                        {task.title}
                      </span>
                    </div>

                    <div className="flex items-center gap-2.5 flex-wrap">
                      {isRunning ? (
                        <div className="inline-flex items-center gap-2 font-mono text-[11px] text-mint-ink dark:text-calibrated-mint">
                          <span className="w-1.5 h-1.5 rounded-full bg-mint-ink dark:bg-calibrated-mint animate-pulse" />
                          <span>{task.statusLabel}</span>
                        </div>
                      ) : (
                        <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter bg-paper-hover dark:bg-graphite-hover px-2 py-0.5 rounded border border-hairline-light dark:border-white/6">
                          {task.statusLabel}
                        </span>
                      )}
                      <span className="inline-flex items-center gap-1 font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
                        <FolderGit2 className="w-3 h-3" strokeWidth={1.5} />
                        <span>{task.metaTag}</span>
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0 self-end md:self-center flex-wrap">
                    {hasAnyDiff ? (
                      <button
                        type="button"
                        onClick={() => onToggleDiff(task.id)}
                        className="h-7 px-2.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-[12px] text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink transition-colors cursor-pointer"
                      >
                        {isDiffOpen ? UI_COPY.partner.hideDiffBtn : UI_COPY.partner.openDiffBtn}
                      </button>
                    ) : null}

                    {task.status === 'review_diff' ? (
                      <>
                        {showDevActions && onReviseTask ? (
                          <button
                            type="button"
                            onClick={() =>
                              setRevisingTaskId((prev) => (prev === task.id ? null : task.id))
                            }
                            className="h-7 px-2.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-[12px] text-ink-strong dark:text-chalk-ink hover:bg-paper-well dark:hover:bg-surface-high transition-colors cursor-pointer"
                          >
                            继续改
                          </button>
                        ) : null}

                        {showDevActions && onApplyToRepo ? (
                          <button
                            type="button"
                            onClick={() => onApplyToRepo(task.id)}
                            className="h-7 px-3 rounded bg-mint-ink dark:bg-calibrated-mint text-paper-canvas dark:text-obsidian-canvas text-[12px] font-medium hover:opacity-90 active:-translate-y-px transition-all cursor-pointer"
                          >
                            应用回主仓库
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onMergeTask(task.id)}
                            className="h-7 px-3 rounded bg-mint-ink dark:bg-calibrated-mint text-paper-canvas dark:text-obsidian-canvas text-[12px] font-medium hover:opacity-90 active:-translate-y-px transition-all cursor-pointer"
                          >
                            {UI_COPY.partner.mergeBtn}
                          </button>
                        )}

                        {showDevActions && onAbandonTask ? (
                          <button
                            type="button"
                            title="放弃并清理该隔离分支"
                            onClick={() => onAbandonTask(task.id)}
                            className="h-7 px-2 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-[12px] text-ink-muted dark:text-muted-pewter hover:text-vermilion-ink dark:hover:text-muted-vermilion inline-flex items-center gap-1 transition-colors cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" strokeWidth={1.5} />
                            <span>清理</span>
                          </button>
                        ) : null}
                      </>
                    ) : isMerged ? (
                      <span className="font-mono text-[11px] text-mint-ink dark:text-calibrated-mint">
                        已完成应用
                      </span>
                    ) : null}
                  </div>
                </div>

                {revisingTaskId === task.id && onReviseTask ? (
                  <div className="flex items-center gap-2 pt-1">
                    <input
                      type="text"
                      value={revisionNote}
                      onChange={(e) => setRevisionNote(e.target.value)}
                      placeholder="告诉研发搭档还需要怎么调整（如：补一下空值判断、把样式调紧凑）..."
                      className="flex-1 h-8 px-3 rounded-lg bg-paper-well dark:bg-surface-lowest border border-hairline-light dark:border-white/10 text-[12.5px] text-ink-strong dark:text-chalk-ink focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const note = revisionNote.trim();
                        setRevisingTaskId(null);
                        setRevisionNote('');
                        onReviseTask(task.id, note || undefined);
                      }}
                      className="h-8 px-3 rounded-lg bg-mint-ink dark:bg-calibrated-mint text-paper-canvas dark:text-obsidian-canvas text-[12px] font-medium cursor-pointer"
                    >
                      执行返工
                    </button>
                  </div>
                ) : null}

                {isDiffOpen ? (
                  task.rawUnifiedDiff ? (
                    <div className="border border-hairline-light dark:border-white/8 rounded-lg bg-paper-well dark:bg-surface-lowest overflow-hidden font-mono text-[11px]">
                      <div className="flex items-center justify-between px-3 py-1.5 bg-paper-hover/70 dark:bg-white/3 border-b border-hairline-light dark:border-white/6 text-ink-muted dark:text-muted-pewter">
                        <span className="inline-flex items-center gap-1.5 text-ink-strong dark:text-chalk-ink">
                          <FileCode2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                          <span>实际 Git Unified Diff</span>
                        </span>
                        {task.worktreePath ? (
                          <span className="truncate max-w-[360px]">{task.worktreePath}</span>
                        ) : null}
                      </div>
                      <div className="p-3 flex flex-col gap-0.5 overflow-x-auto max-h-96 overflow-y-auto">
                        {task.rawUnifiedDiff
                          .split('\n')
                          .slice(0, 180)
                          .map((line, idx) => {
                            const isAdd = line.startsWith('+') && !line.startsWith('+++');
                            const isDel = line.startsWith('-') && !line.startsWith('---');
                            const isHdr = line.startsWith('@@') || line.startsWith('diff --git');
                            const cls = isAdd
                              ? 'bg-mint-ink/10 dark:bg-calibrated-mint/15 text-mint-ink dark:text-calibrated-mint px-2 rounded-xs'
                              : isDel
                                ? 'bg-vermilion-ink/10 dark:bg-muted-vermilion/15 text-vermilion-ink dark:text-muted-vermilion px-2 rounded-xs'
                                : isHdr
                                  ? 'text-ink-strong dark:text-chalk-ink font-medium pt-1'
                                  : 'text-ink-muted dark:text-muted-pewter';
                            return (
                              <div key={`ud_${idx}`} className={`whitespace-pre ${cls}`}>
                                {line}
                              </div>
                            );
                          })}
                      </div>
                    </div>
                  ) : task.diffPreview ? (
                    <div className="border border-hairline-light dark:border-white/8 rounded-lg bg-paper-well dark:bg-surface-lowest overflow-hidden font-mono text-[11px]">
                      <div className="flex items-center justify-between px-3 py-1.5 bg-paper-hover/70 dark:bg-white/3 border-b border-hairline-light dark:border-white/6 text-ink-muted dark:text-muted-pewter">
                        <span className="inline-flex items-center gap-1.5 text-ink-strong dark:text-chalk-ink">
                          <FileCode2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                          <span>{task.diffPreview.filePath}</span>
                        </span>
                        <span>{task.diffPreview.hunkHeader}</span>
                      </div>
                      <div className="p-3 flex flex-col gap-1 overflow-x-auto">
                        <div className="text-ink-muted dark:text-muted-pewter whitespace-pre">
                          {task.diffPreview.contextComment}
                        </div>
                        <div className="bg-vermilion-ink/10 dark:bg-muted-vermilion/15 text-vermilion-ink dark:text-muted-vermilion px-2 py-0.5 rounded-xs border-l-2 border-vermilion-ink dark:border-muted-vermilion whitespace-pre">
                          {task.diffPreview.removedLine}
                        </div>
                        <div className="bg-mint-ink/10 dark:bg-calibrated-mint/15 text-mint-ink dark:text-calibrated-mint px-2 py-0.5 rounded-xs border-l-2 border-mint-ink dark:border-calibrated-mint whitespace-pre">
                          {task.diffPreview.addedLine}
                        </div>
                      </div>
                    </div>
                  ) : null
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
};

export default WorktreeTaskTray;
