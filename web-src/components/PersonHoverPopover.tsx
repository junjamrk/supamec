import React, { useState } from 'react';
import { UI_COPY } from '../data/mockData';
import type { PersonHoverSummary } from '../types';

export interface PersonHoverPopoverProps {
  readonly senderName: string;
  readonly profile?: PersonHoverSummary;
  readonly onSelectReply?: () => void;
}

export const PersonHoverPopover: React.FC<PersonHoverPopoverProps> = ({
  senderName,
  profile,
  onSelectReply,
}) => {
  const [open, setOpen] = useState(false);

  if (!profile) {
    return (
      <button
        type="button"
        onClick={onSelectReply}
        className="text-[13px] font-medium text-ink-strong dark:text-chalk-ink hover:text-mint-ink dark:hover:text-calibrated-mint transition-colors cursor-pointer"
      >
        {senderName}
      </button>
    );
  }

  return (
    <div
      className="relative inline-flex items-center"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        onClick={() => {
          setOpen((prev) => !prev);
          onSelectReply?.();
        }}
        className="text-[13px] font-medium text-ink-strong dark:text-chalk-ink hover:text-mint-ink dark:hover:text-calibrated-mint transition-colors cursor-pointer"
      >
        {senderName}
      </button>

      {open ? (
        <div className="absolute left-0 top-6 z-30 w-64 p-2.5 rounded-xl bg-paper-pill dark:bg-graphite-hover border border-hairline-light dark:border-white/10 shadow-xl flex flex-col gap-1">
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-medium text-ink-strong dark:text-chalk-ink">
              {profile.displayName}
            </span>
            <span className="font-mono text-[11px] text-mint-ink dark:text-calibrated-mint">
              {profile.roleSummary}
            </span>
          </div>

          {profile.ownedModules.length > 0 ? (
            <div className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
              {UI_COPY.session.personModulesPrefix}
              {profile.ownedModules.join(', ')}
            </div>
          ) : null}

          {profile.openCommitments[0] ? (
            <div className="font-mono text-[11px] text-amber-ink dark:text-safety-amber pt-0.5">
              {UI_COPY.session.personCommitmentPrefix}
              {profile.openCommitments[0].summary}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

export default PersonHoverPopover;
