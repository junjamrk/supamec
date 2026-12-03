import React from 'react';
import { Code2, Database } from 'lucide-react';
import { UI_COPY } from '../data/mockData';
import type { UsedMemoryItem } from '../types';

export interface MemoryCitationCapsuleProps {
  readonly memory: UsedMemoryItem;
  readonly markedLabel?: string;
  readonly onFeedback: (
    memoryId: string,
    feedback: 'wrong' | 'forget' | 'irrelevant',
    label: string,
  ) => void;
}

export const MemoryCitationCapsule: React.FC<MemoryCitationCapsuleProps> = ({
  memory,
  markedLabel,
  onFeedback,
}) => {
  const isCodeAnchor = memory.verifyState === 'healed' || memory.summary.includes('.ts');
  const Icon = isCodeAnchor ? Code2 : Database;

  return (
    <div className="inline-flex flex-wrap items-center gap-2 self-start bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 rounded-md px-2.5 py-1">
      <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
        <Icon
          className="w-3 h-3 text-mint-ink dark:text-calibrated-mint shrink-0"
          strokeWidth={1.5}
        />
        <span className={isCodeAnchor ? 'text-mint-ink dark:text-calibrated-mint' : ''}>
          {isCodeAnchor ? `[${memory.summary}]` : `${UI_COPY.memory.prefix} ${memory.summary}`}
        </span>
      </span>

      <span className="font-mono text-[11px] text-hairline-light dark:text-outline-variant/60">
        |
      </span>

      {markedLabel ? (
        <span className="font-mono text-[11px] text-mint-ink dark:text-calibrated-mint">
          {UI_COPY.memory.markedPrefix} {markedLabel}
        </span>
      ) : (
        <div className="inline-flex items-center gap-2 font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
          <button
            type="button"
            onClick={() => onFeedback(memory.id, 'wrong', UI_COPY.memory.wrongBtn)}
            className="hover:text-ink-strong dark:hover:text-chalk-ink transition-colors cursor-pointer"
          >
            {UI_COPY.memory.wrongBtn}
          </button>
          <button
            type="button"
            onClick={() => onFeedback(memory.id, 'forget', UI_COPY.memory.forgetBtn)}
            className="hover:text-ink-strong dark:hover:text-chalk-ink transition-colors cursor-pointer"
          >
            {UI_COPY.memory.forgetBtn}
          </button>
          <button
            type="button"
            onClick={() => onFeedback(memory.id, 'irrelevant', UI_COPY.memory.irrelevantBtn)}
            className="hover:text-ink-strong dark:hover:text-chalk-ink transition-colors cursor-pointer"
          >
            {UI_COPY.memory.irrelevantBtn}
          </button>
        </div>
      )}
    </div>
  );
};

export default MemoryCitationCapsule;
