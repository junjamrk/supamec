import React, { useState } from 'react';
import { UI_COPY } from '../data/mockData';
import type { SessionTrackingViewData } from '../types';

export interface SessionDeltaBannerProps {
  readonly delta: SessionTrackingViewData['topDeltaSummary'];
  readonly countdownSecondsLeft: Readonly<Record<string, number>>;
  readonly amendingOutboundId: string | null;
  readonly onStartAmend: (outboundId: string | null) => void;
  readonly onRecall: (outboundId: string) => void;
  readonly onSubmitAmend: (outboundId: string, text: string) => void;
}

export const SessionDeltaBanner: React.FC<SessionDeltaBannerProps> = ({
  delta,
  countdownSecondsLeft,
  amendingOutboundId,
  onStartAmend,
  onRecall,
  onSubmitAmend,
}) => {
  const [amendText, setAmendText] = useState('');

  const hasContent =
    delta.topicBadges.length > 0 ||
    delta.unfulfilledCommitments.length > 0 ||
    delta.delegatedActions.length > 0;

  if (!hasContent) {
    return null;
  }

  return (
    <section className="w-full rounded-xl bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7 p-space-md flex flex-col gap-2.5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="w-1.5 h-1.5 rounded-full bg-mint-ink dark:bg-calibrated-mint" />
          <span className="text-[14px] font-medium tracking-tight text-ink-strong dark:text-chalk-ink">
            {UI_COPY.session.deltaTitle}
          </span>
        </div>
        <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
          {delta.deltaWindowLabel || UI_COPY.session.deltaDefaultWindow}
        </span>
      </div>

      <div className="flex flex-col gap-1.5 text-[13px] text-ink-body dark:text-on-surface">
        {delta.topicBadges.length > 0 ? (
          <div className="flex items-baseline gap-2">
            <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter w-14 shrink-0">
              {UI_COPY.session.topicStateLabel}
            </span>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ink-strong dark:text-chalk-ink">
              {delta.topicBadges.map((badge, idx) => (
                <React.Fragment key={badge.clueId}>
                  {idx > 0 ? (
                    <span className="text-ink-muted dark:text-muted-pewter">·</span>
                  ) : null}
                  <span>
                    {badge.title}:{' '}
                    <span
                      className={
                        badge.status === 'needs_you'
                          ? 'text-amber-ink dark:text-safety-amber font-medium'
                          : 'text-mint-ink dark:text-calibrated-mint font-medium'
                      }
                    >
                      {badge.status === 'needs_you'
                        ? UI_COPY.session.needsDecisionTag
                        : UI_COPY.session.delegatedDoneTag}
                    </span>
                  </span>
                </React.Fragment>
              ))}
            </div>
          </div>
        ) : null}

        {delta.unfulfilledCommitments.map((c) => (
          <div key={c.id} className="flex items-baseline gap-2">
            <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter w-14 shrink-0">
              {UI_COPY.session.unfulfilledLabel}
            </span>
            <span className="text-ink-strong dark:text-chalk-ink">{c.summary}</span>
          </div>
        ))}

        {delta.delegatedActions.map((act) => {
          if (act.status === 'recalled') return null;
          const secs = countdownSecondsLeft[act.outboundId];
          const isAmending = amendingOutboundId === act.outboundId;

          return (
            <div key={act.outboundId} className="flex flex-col gap-2 pt-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-baseline gap-2 min-w-0">
                  <span className="font-mono text-[11px] text-mint-ink dark:text-calibrated-mint w-14 shrink-0">
                    {UI_COPY.session.countdownLabel}
                  </span>
                  <span className="text-ink-strong dark:text-chalk-ink truncate">
                    {act.text}
                    {typeof secs === 'number' && secs > 0 ? (
                      <span className="ml-1.5 font-mono text-[11px] text-mint-ink dark:text-calibrated-mint">
                        ({secs}s)
                      </span>
                    ) : null}
                  </span>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {act.canRecall ? (
                    <button
                      type="button"
                      onClick={() => onRecall(act.outboundId)}
                      className="h-6 px-2 rounded-md bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-vermilion-ink dark:text-muted-vermilion hover:text-ink-strong dark:hover:text-chalk-ink text-[12px] font-medium transition-colors cursor-pointer"
                    >
                      {UI_COPY.session.recallBtn}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => onStartAmend(isAmending ? null : act.outboundId)}
                    className="h-6 px-2 rounded-md bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-ink-strong dark:text-chalk-ink hover:bg-paper-well dark:hover:bg-surface-high text-[12px] font-medium transition-colors cursor-pointer"
                  >
                    {UI_COPY.session.amendBtn}
                  </button>
                </div>
              </div>

              {isAmending ? (
                <div className="flex items-center gap-2 pl-16">
                  <input
                    type="text"
                    value={amendText}
                    onChange={(e) => setAmendText(e.target.value)}
                    placeholder={UI_COPY.session.amendPromptPlaceholder}
                    className="flex-1 h-7 px-2.5 rounded-md bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/10 text-[12px] text-ink-strong dark:text-chalk-ink placeholder:text-ink-muted dark:placeholder:text-muted-pewter outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      onSubmitAmend(act.outboundId, amendText);
                      setAmendText('');
                    }}
                    className="h-7 px-2.5 rounded-md bg-mint-ink dark:bg-calibrated-mint text-paper-canvas dark:text-obsidian-canvas text-[12px] font-medium cursor-pointer"
                  >
                    {UI_COPY.session.amendConfirmBtn}
                  </button>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
};

export default SessionDeltaBanner;
