import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  CornerUpLeft,
  FolderGit2,
  Lock,
  RefreshCw,
  Send,
  X,
} from 'lucide-react';
import { UI_COPY } from '../data/mockData';
import type { ReplyTargetInfo } from '../hooks/useSessionView';

export interface FloatingComposerPillProps {
  readonly variant: 'chief' | 'partner' | 'session';
  readonly sessionKey?: string;
  readonly docked?: boolean;
  readonly placeholder: string;
  readonly prefillText?: string;
  readonly isSending?: boolean;
  readonly isPublicMode?: boolean;
  readonly replyTarget?: ReplyTargetInfo | null;
  readonly onSelectMode?: (publicMode: boolean) => void;
  readonly onToggleMode?: () => void;
  readonly onClearReplyTarget?: () => void;
  readonly onSubmit: (text: string) => void | Promise<void>;
}

export interface ModeIsolatedDraftBucket {
  readonly whisper: string;
  readonly public: string;
}

const PERSISTED_DRAFT_BUCKETS: Record<string, ModeIsolatedDraftBucket> = {};

function getBucket(key: string): ModeIsolatedDraftBucket {
  return PERSISTED_DRAFT_BUCKETS[key] ?? { whisper: '', public: '' };
}

export const FloatingComposerPill: React.FC<FloatingComposerPillProps> = ({
  variant,
  sessionKey,
  docked = false,
  placeholder,
  prefillText,
  isSending = false,
  isPublicMode = false,
  replyTarget = null,
  onSelectMode,
  onToggleMode,
  onClearReplyTarget,
  onSubmit,
}) => {
  const bucketKey = sessionKey ?? `__composer_${variant}__`;
  const [draftsByMode, setDraftsByMode] = useState<
    Record<string, ModeIsolatedDraftBucket>
  >(() => ({
    [bucketKey]: getBucket(bucketKey),
  }));
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const prevPrefillRef = useRef<string | undefined>(undefined);

  const activeBucket = draftsByMode[bucketKey] ?? getBucket(bucketKey);
  const isPublicBroadcast = variant === 'session' && isPublicMode;
  const activeText = isPublicBroadcast ? activeBucket.public : activeBucket.whisper;

  const writeDraftSlot = useCallback(
    (key: string, slot: 'whisper' | 'public', value: string) => {
      setDraftsByMode((prev) => {
        const current = prev[key] ?? getBucket(key);
        const updated: ModeIsolatedDraftBucket =
          slot === 'public'
            ? { ...current, public: value }
            : { ...current, whisper: value };
        PERSISTED_DRAFT_BUCKETS[key] = updated;
        return { ...prev, [key]: updated };
      });
    },
    [],
  );

  // Hydrate bucket entry when sessionKey changes
  useEffect(() => {
    setDraftsByMode((prev) => {
      if (prev[bucketKey]) return prev;
      return { ...prev, [bucketKey]: getBucket(bucketKey) };
    });
  }, [bucketKey]);

  // Support external prefillText (e.g. SOC bug investigation handoff on Partner page)
  useEffect(() => {
    if (prefillText && prefillText.trim()) {
      writeDraftSlot(bucketKey, 'whisper', prefillText);
      prevPrefillRef.current = prefillText;
      window.setTimeout(() => {
        textareaRef.current?.focus();
      }, 60);
    } else if (prevPrefillRef.current && !prefillText) {
      const lastPrefill = prevPrefillRef.current;
      prevPrefillRef.current = undefined;
      const curr = getBucket(bucketKey).whisper;
      if (curr === lastPrefill) {
        writeDraftSlot(bucketKey, 'whisper', '');
      }
    }
  }, [bucketKey, prefillText, writeDraftSlot]);

  const switchModeExplicit = useCallback(
    (nextPublic: boolean) => {
      if (variant !== 'session') return;
      if (onSelectMode) {
        onSelectMode(nextPublic);
      } else if (nextPublic !== isPublicMode && onToggleMode) {
        onToggleMode();
      }
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
    },
    [isPublicMode, onSelectMode, onToggleMode, variant],
  );

  // Global Cmd+Shift+M shortcut for session mode switching
  useEffect(() => {
    if (variant !== 'session') return;
    const handleGlobalModeShortcut = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        if (onSelectMode) {
          onSelectMode(!isPublicMode);
        } else {
          onToggleMode?.();
        }
        window.requestAnimationFrame(() => {
          textareaRef.current?.focus();
        });
      }
    };
    window.addEventListener('keydown', handleGlobalModeShortcut);
    return () => window.removeEventListener('keydown', handleGlobalModeShortcut);
  }, [isPublicMode, onSelectMode, onToggleMode, variant]);

  const handleSend = () => {
    const slot: 'whisper' | 'public' = isPublicBroadcast ? 'public' : 'whisper';
    const trimmed = activeText.trim();
    if (!trimmed || isSending) return;
    writeDraftSlot(bucketKey, slot, '');
    void onSubmit(trimmed);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Strictly never submit or switch mode during IME composition
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      return;
    }

    if (
      variant === 'session' &&
      (e.metaKey || e.ctrlKey) &&
      e.shiftKey &&
      e.key.toLowerCase() === 'm'
    ) {
      e.preventDefault();
      e.stopPropagation();
      if (onSelectMode) {
        onSelectMode(!isPublicMode);
      } else {
        onToggleMode?.();
      }
      return;
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const borderClass = isPublicBroadcast
    ? 'border-amber-ink/65 dark:border-safety-amber/65 ring-1 ring-amber-ink/20 dark:ring-safety-amber/20'
    : 'border-hairline-light dark:border-white/10 focus-within:border-mint-ink/40 dark:focus-within:border-calibrated-mint/40';
  const sendBtnClass = isPublicBroadcast
    ? 'bg-amber-ink dark:bg-safety-amber text-paper-canvas dark:text-obsidian-canvas'
    : 'bg-mint-ink dark:bg-calibrated-mint text-paper-canvas dark:text-obsidian-canvas';

  const outerContainerClass = docked
    ? 'w-full shrink-0 border-t border-hairline-light dark:border-white/8 bg-paper-canvas/95 dark:bg-obsidian-canvas/95 px-4 py-2.5 z-20'
    : 'fixed bottom-4 left-0 md:left-rail right-0 px-margin z-30 pointer-events-none';

  const surfaceClass = docked
    ? `max-w-reading w-full mx-auto bg-paper-pill dark:bg-slate-pill rounded-xl border ${borderClass} px-3 py-2 flex flex-col gap-2 transition-colors`
    : `max-w-reading w-full mx-auto pointer-events-auto bg-paper-pill/95 dark:bg-slate-pill/95 backdrop-blur-xl rounded-2xl border ${borderClass} composer-pill-surface p-3 flex flex-col gap-2 transition-colors`;

  const hasHiddenOtherDraft =
    variant === 'session' &&
    Boolean(
      isPublicBroadcast
        ? activeBucket.whisper.trim()
        : activeBucket.public.trim(),
    );

  return (
    <div className={outerContainerClass}>
      <div className={surfaceClass}>
        {variant === 'session' ? (
          <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b border-hairline-light/70 dark:border-white/6">
            <div className="flex items-center gap-1.5 flex-wrap min-w-0">
              <div
                role="tablist"
                aria-label="会话发送身份切换"
                className="inline-flex items-center p-0.5 rounded-lg bg-paper-well dark:bg-surface-lowest border border-hairline-light dark:border-white/8"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={!isPublicBroadcast}
                  onClick={() => switchModeExplicit(false)}
                  className={`h-6 px-2.5 rounded-md font-mono text-[11px] inline-flex items-center gap-1.5 transition-all cursor-pointer ${
                    !isPublicBroadcast
                      ? 'bg-mint-ink/15 dark:bg-calibrated-mint/16 text-mint-ink dark:text-calibrated-mint border border-mint-ink/35 dark:border-calibrated-mint/35 font-medium'
                      : 'text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink'
                  }`}
                >
                  <Lock className="w-2.5 h-2.5 shrink-0" strokeWidth={1.5} />
                  <span>耳语问分身</span>
                  {!isPublicBroadcast ? null : activeBucket.whisper.trim() ? (
                    <span className="w-1.5 h-1.5 rounded-full bg-mint-ink dark:bg-calibrated-mint" />
                  ) : null}
                </button>

                <button
                  type="button"
                  role="tab"
                  aria-selected={isPublicBroadcast}
                  onClick={() => switchModeExplicit(true)}
                  className={`h-6 px-2.5 rounded-md font-mono text-[11px] inline-flex items-center gap-1.5 transition-all cursor-pointer ${
                    isPublicBroadcast
                      ? 'bg-amber-ink/16 dark:bg-safety-amber/18 text-amber-ink dark:text-safety-amber border border-amber-ink/40 dark:border-safety-amber/40 font-medium'
                      : 'text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink'
                  }`}
                >
                  <Send className="w-2.5 h-2.5 shrink-0" strokeWidth={1.5} />
                  <span>以本人身份发飞书</span>
                  {isPublicBroadcast ? null : activeBucket.public.trim() ? (
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-ink dark:bg-safety-amber" />
                  ) : null}
                </button>
              </div>

              {replyTarget ? (
                <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 font-mono text-[11px] text-ink-strong dark:text-chalk-ink">
                  <CornerUpLeft
                    className="w-3 h-3 text-mint-ink dark:text-calibrated-mint shrink-0"
                    strokeWidth={1.5}
                  />
                  <span className="truncate max-w-44">
                    {UI_COPY.composer.replyPrefix} {replyTarget.senderName}
                  </span>
                  {onClearReplyTarget ? (
                    <button
                      type="button"
                      onClick={onClearReplyTarget}
                      title="取消引用回复"
                      className="text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink cursor-pointer"
                    >
                      <X className="w-3 h-3" strokeWidth={1.5} />
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="hidden sm:inline-flex items-center gap-2 font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter">
              {hasHiddenOtherDraft ? (
                <span className="text-mint-ink dark:text-calibrated-mint">
                  另一模式草稿已隔离保留
                </span>
              ) : null}
              <span>⌘⇧M 切换身份</span>
              <span>|</span>
              <span>Enter 发送 · ⇧Enter 换行</span>
            </div>
          </div>
        ) : null}

        <div className="flex items-end gap-2.5">
          <textarea
            id="global-composer-input"
            ref={textareaRef}
            rows={
              variant === 'chief' ||
              activeText.includes('\n') ||
              activeText.length > 72
                ? 2
                : 1
            }
            value={activeText}
            onChange={(e) =>
              writeDraftSlot(
                bucketKey,
                isPublicBroadcast ? 'public' : 'whisper',
                e.target.value,
              )
            }
            onKeyDown={handleKeyDown}
            placeholder={placeholder}
            className="flex-1 bg-transparent resize-none outline-none text-[13.5px] leading-relaxed text-ink-strong dark:text-chalk-ink placeholder:text-ink-muted/70 dark:placeholder:text-muted-pewter/70 max-h-32 overflow-y-auto"
          />

          <button
            type="button"
            disabled={isSending || !activeText.trim()}
            onClick={handleSend}
            aria-label={UI_COPY.composer.sendLabel}
            className={`h-7 px-3 rounded-lg text-[12px] font-medium inline-flex items-center gap-1 hover:opacity-90 active:-translate-y-px disabled:opacity-45 transition-all cursor-pointer shrink-0 ${sendBtnClass}`}
          >
            <span>
              {isPublicBroadcast ? '发飞书 (Enter)' : '发送 (Enter)'}
            </span>
            <ArrowUp className="w-3.5 h-3.5" strokeWidth={1.8} />
          </button>
        </div>

        {variant !== 'session' ? (
          <div className="flex items-center justify-between gap-3 pt-1 border-t border-hairline-light/60 dark:border-white/5">
            {variant === 'chief' ? (
              <div className="inline-flex items-center gap-1.5 font-mono text-[11px] text-ink-muted dark:text-muted-pewter min-w-0">
                <RefreshCw
                  className="w-3 h-3 text-mint-ink dark:text-calibrated-mint shrink-0"
                  strokeWidth={1.5}
                />
                <span className="truncate">{UI_COPY.composer.chiefMirrorHint}</span>
              </div>
            ) : (
              <div className="inline-flex items-center gap-2 flex-wrap">
                <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-ink-muted dark:text-muted-pewter bg-paper-hover dark:bg-graphite-hover px-2 py-0.5 rounded border border-hairline-light dark:border-white/6">
                  <span className="w-1.5 h-1.5 rounded-full bg-mint-ink dark:bg-calibrated-mint" />
                  <span>{UI_COPY.composer.contextBudgetTag}</span>
                </span>
                <span className="hidden sm:inline-flex items-center gap-1 font-mono text-[11px] text-ink-strong dark:text-chalk-ink bg-paper-hover dark:bg-graphite-hover px-2 py-0.5 rounded border border-hairline-light dark:border-white/6">
                  <FolderGit2
                    className="w-3 h-3 text-ink-muted dark:text-muted-pewter"
                    strokeWidth={1.5}
                  />
                  <span>{UI_COPY.composer.repoBadge}</span>
                </span>
              </div>
            )}

            <div className="hidden sm:inline-flex items-center gap-1.5 font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter shrink-0">
              <span>Enter 发送 · ⇧Enter 换行</span>
              {variant === 'chief' ? (
                <kbd className="px-1.5 py-0.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-ink-strong/80 dark:text-chalk-ink/80">
                  {UI_COPY.composer.keyCmdK}
                </kbd>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
};

export default FloatingComposerPill;
