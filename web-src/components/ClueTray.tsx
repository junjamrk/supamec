import React, { useEffect, useRef, useState } from 'react';
import { Radar, Trash2 } from 'lucide-react';
import type { ClueRecord } from '../types';

export interface ClueTrayProps {
  readonly clues: readonly ClueRecord[];
  readonly processingCount: number;
  readonly onJumpToClue: (clue: ClueRecord) => void;
  readonly onCleanupStaleClues?: () => void;
  readonly onPeekClue?: (clue: ClueRecord) => void;
}

function formatRelativeAge(ts: number): string {
  if (!ts || ts <= 0) return '';
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return `${Math.floor(diff / 86_400_000)}d`;
}

function isEditableElement(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return el.isContentEditable;
}

export function buildSocInvestigatePrompt(clue: ClueRecord): string {
  const ticketPart = clue.bugTicketUrl ? ` · 工单链接：${clue.bugTicketUrl}` : '';
  return `排查飞书 SOC / Bug 线索「${clue.sessionTitle}」（${clue.sessionKey}，触发人 ${clue.triggerSenderName}）${ticketPart}：${clue.summary}。请先在仓库中只读检索相关模块、调用链与根因，并给出修复方案。`;
}

export const ClueTray: React.FC<ClueTrayProps> = ({
  clues,
  processingCount,
  onJumpToClue,
  onCleanupStaleClues,
  onPeekClue,
}) => {
  const [focusedIdx, setFocusedIdx] = useState<number>(-1);
  const pillRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pendingClues = clues.filter((c) => c.status === 'needs_you');

  useEffect(() => {
    if (focusedIdx >= pendingClues.length) {
      setFocusedIdx(pendingClues.length > 0 ? pendingClues.length - 1 : -1);
    }
  }, [focusedIdx, pendingClues.length]);

  useEffect(() => {
    if (pendingClues.length === 0) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (isEditableElement(document.activeElement)) return;

      if (e.key === 'j' || e.key === 'J') {
        e.preventDefault();
        setFocusedIdx((prev) => {
          const next = (prev + 1) % pendingClues.length;
          pillRefs.current[next]?.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
          return next;
        });
        return;
      }

      if (e.key === 'k' || e.key === 'K') {
        e.preventDefault();
        setFocusedIdx((prev) => {
          const next = prev <= 0 ? pendingClues.length - 1 : prev - 1;
          pillRefs.current[next]?.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
          return next;
        });
        return;
      }

      if (e.key === 'Enter' && focusedIdx >= 0) {
        if (
          document.activeElement instanceof HTMLButtonElement ||
          document.activeElement instanceof HTMLAnchorElement
        ) {
          return;
        }
        const target = pendingClues[focusedIdx];
        if (target) {
          e.preventDefault();
          onJumpToClue(target);
        }
        return;
      }

      if (e.key === ' ' && onPeekClue) {
        if (
          document.activeElement instanceof HTMLButtonElement ||
          document.activeElement instanceof HTMLAnchorElement
        ) {
          return;
        }
        const target = focusedIdx >= 0 ? pendingClues[focusedIdx] : pendingClues[0];
        if (target) {
          e.preventDefault();
          onPeekClue(target);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [focusedIdx, onJumpToClue, onPeekClue, pendingClues]);

  if (pendingClues.length === 0 && processingCount === 0) {
    return null;
  }

  return (
    <section
      aria-label="待办雷达"
      className="w-full rounded-xl bg-paper-pill/90 dark:bg-slate-pill/90 border border-hairline-light dark:border-white/8 px-3 py-2 flex items-center justify-between gap-3 backdrop-blur-md transition-colors"
    >
      <div className="flex items-center gap-2.5 min-w-0 flex-1">
        <div className="flex items-center gap-1.5 shrink-0">
          <Radar
            className="w-4 h-4 text-mint-ink dark:text-calibrated-mint shrink-0"
            strokeWidth={1.5}
          />
          <span className="font-mono text-[11px] font-medium tracking-wide text-ink-strong dark:text-chalk-ink">
            待办雷达
          </span>
          <span className="inline-flex items-center justify-center px-1.5 py-0.5 rounded-full bg-mint-ink/12 dark:bg-calibrated-mint/15 border border-mint-ink/30 dark:border-calibrated-mint/30 font-mono tabular-nums text-[10px] font-semibold text-mint-ink dark:text-calibrated-mint">
            {pendingClues.length > 0
              ? `${pendingClues.length} 项待处理`
              : `${processingCount} 项处理中`}
          </span>
        </div>

        {pendingClues.length > 0 ? (
          <>
            <div className="h-3.5 w-px bg-hairline-light dark:bg-white/10 hidden sm:block shrink-0" />

            <div className="flex items-center gap-1.5 overflow-x-auto min-w-0 py-0.5">
              {pendingClues.map((clue, idx) => {
                const isFocused = idx === focusedIdx;
                const isSoc = Boolean(clue.isSocBug || clue.category === 'soc_bug');
                const isCollision = Boolean(
                  clue.collisionMessages && clue.collisionMessages.length > 0,
                );
                const needsDecision = Boolean(
                  clue.decisionPrompt ||
                    (clue.decisionOptions && clue.decisionOptions.length > 0) ||
                    !clue.draftText,
                );
                const age = formatRelativeAge(clue.updatedAt);

                const dotClass = isSoc
                  ? 'bg-vermilion-ink dark:bg-muted-vermilion'
                  : isCollision || needsDecision
                    ? 'bg-amber-ink dark:bg-safety-amber'
                    : 'bg-mint-ink dark:bg-calibrated-mint';

                const prefix = isSoc
                  ? 'SOC · '
                  : isCollision
                    ? '碰撞 · '
                    : needsDecision
                      ? '待处理 · '
                      : '';

                const hoverTone =
                  isCollision || needsDecision
                    ? 'hover:bg-amber-ink/10 dark:hover:bg-safety-amber/12 hover:border-amber-ink/35 dark:hover:border-safety-amber/40 hover:text-amber-ink dark:hover:text-safety-amber'
                    : 'hover:bg-mint-ink/10 dark:hover:bg-calibrated-mint/12 hover:border-mint-ink/35 dark:hover:border-calibrated-mint/35 hover:text-mint-ink dark:hover:text-calibrated-mint';

                const activeClass = isFocused
                  ? 'bg-mint-ink/12 dark:bg-calibrated-mint/14 border-mint-ink/45 dark:border-calibrated-mint/45 text-mint-ink dark:text-calibrated-mint ring-1 ring-mint-ink/35 dark:ring-calibrated-mint/35'
                  : `bg-paper-hover dark:bg-graphite-hover border-hairline-light dark:border-white/7 text-ink-body dark:text-on-surface ${hoverTone}`;

                return (
                  <button
                    key={clue.id}
                    ref={(el) => {
                      pillRefs.current[idx] = el;
                    }}
                    type="button"
                    onMouseEnter={() => setFocusedIdx(idx)}
                    onClick={() => {
                      setFocusedIdx(idx);
                      onJumpToClue(clue);
                    }}
                    title={`${clue.sessionTitle} — ${clue.summary}（点击定位处理卡 · Space 速览原现场）`}
                    className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border font-mono text-[11px] shrink-0 transition-all cursor-pointer ${activeClass}`}
                  >
                    <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotClass}`} />
                    <span className="truncate max-w-44 sm:max-w-56">
                      {prefix}
                      {clue.sessionTitle}
                    </span>
                    {age ? (
                      <span className="font-mono tabular-nums text-[10px] text-ink-muted dark:text-muted-pewter shrink-0">
                        {age}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </>
        ) : null}
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {clues.length >= 5 && onCleanupStaleClues ? (
          <button
            type="button"
            onClick={onCleanupStaleClues}
            className="h-6 px-2 rounded-md bg-paper-hover/70 dark:bg-graphite-hover/70 hover:bg-vermilion-ink/10 dark:hover:bg-muted-vermilion/15 border border-hairline-light dark:border-white/8 font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter hover:text-vermilion-ink dark:hover:text-muted-vermilion inline-flex items-center gap-1 transition-colors cursor-pointer"
          >
            <Trash2 className="w-3 h-3" strokeWidth={1.5} />
            <span>清理旧线索</span>
          </button>
        ) : null}

        {pendingClues.length > 0 ? (
          <div className="hidden lg:flex items-center gap-1 font-mono tabular-nums text-[10px] text-ink-muted dark:text-muted-pewter pl-1">
            <kbd className="px-1 py-0.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-[9.5px] text-ink-strong dark:text-chalk-ink">
              J
            </kbd>
            <span>/</span>
            <kbd className="px-1 py-0.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-[9.5px] text-ink-strong dark:text-chalk-ink">
              K
            </kbd>
            <span>切换</span>
            <span className="mx-0.5">·</span>
            <kbd className="px-1 py-0.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-[9.5px] text-ink-strong dark:text-chalk-ink">
              Enter
            </kbd>
            <span>定位</span>
          </div>
        ) : null}
      </div>
    </section>
  );
};

export default ClueTray;
