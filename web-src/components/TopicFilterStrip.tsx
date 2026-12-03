import React from 'react';
import { Search } from 'lucide-react';
import { UI_COPY } from '../data/mockData';
import type { ClueStatus } from '../types';

export interface TopicFilterStripProps {
  readonly topicBadges: ReadonlyArray<{
    readonly clueId: string;
    readonly title: string;
    readonly status: ClueStatus;
  }>;
  readonly activeFilter: string;
  readonly searchQuery: string;
  readonly onSelectFilter: (filterId: string) => void;
  readonly onSearchChange: (query: string) => void;
  readonly onLoadOlder: () => void;
}

export const TopicFilterStrip: React.FC<TopicFilterStripProps> = ({
  topicBadges,
  activeFilter,
  searchQuery,
  onSelectFilter,
  onSearchChange,
  onLoadOlder,
}) => {
  const pillClass = (active: boolean) =>
    active
      ? 'h-7 px-2.5 rounded-lg bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/10 text-ink-strong dark:text-chalk-ink text-[12px] font-medium transition-colors cursor-pointer'
      : 'h-7 px-2.5 rounded-lg bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/6 text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink text-[12px] font-medium transition-colors cursor-pointer';

  return (
    <div className="w-full flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => onSelectFilter('all')}
          className={pillClass(activeFilter === 'all')}
        >
          {UI_COPY.session.filterAll}
        </button>

        {topicBadges.map((b) => {
          const prefix =
            b.status === 'needs_you'
              ? UI_COPY.session.filterPendingPrefix
              : UI_COPY.session.filterHandledPrefix;
          return (
            <button
              key={b.clueId}
              type="button"
              onClick={() => onSelectFilter(b.clueId)}
              className={pillClass(activeFilter === b.clueId)}
            >
              {prefix}
              {b.title}
            </button>
          );
        })}
      </div>

      <div className="flex items-center gap-2.5">
        <div className="relative flex items-center">
          <Search
            className="w-3.5 h-3.5 text-ink-muted dark:text-muted-pewter absolute left-2.5 pointer-events-none"
            strokeWidth={1.5}
          />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={UI_COPY.session.searchPlaceholder}
            className="h-7 w-36 pl-7 pr-2 rounded-lg bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7 text-[12px] text-ink-strong dark:text-chalk-ink placeholder:text-ink-muted dark:placeholder:text-muted-pewter focus:outline-none focus:bg-paper-hover dark:focus:bg-graphite-hover transition-colors"
          />
        </div>

        <button
          type="button"
          onClick={onLoadOlder}
          className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter hover:text-mint-ink dark:hover:text-calibrated-mint transition-colors cursor-pointer"
        >
          {UI_COPY.session.loadOlderBtn}
        </button>
      </div>
    </div>
  );
};

export default TopicFilterStrip;
