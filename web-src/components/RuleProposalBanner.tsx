import React from 'react';
import { Check, Sparkles } from 'lucide-react';
import { UI_COPY } from '../data/mockData';
import type { AutonomyRuleProposal } from '../types';

export interface RuleProposalBannerProps {
  readonly proposals: readonly AutonomyRuleProposal[];
  readonly acceptedNotice: string | null;
  readonly onDecide: (proposalId: string, approve: boolean) => void;
}

export const RuleProposalBanner: React.FC<RuleProposalBannerProps> = ({
  proposals,
  acceptedNotice,
  onDecide,
}) => {
  const first = proposals[0];

  if (!first && !acceptedNotice) {
    return null;
  }

  if (!first && acceptedNotice) {
    return (
      <div className="w-full rounded-xl bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7 border-l-2 border-l-mint-ink dark:border-l-calibrated-mint px-space-md py-2.5 flex items-center gap-2 text-[13px] text-mint-ink dark:text-calibrated-mint">
        <Check className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
        <span>{acceptedNotice}</span>
      </div>
    );
  }

  if (!first) return null;

  return (
    <div className="w-full rounded-xl bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7 border-l-2 border-l-mint-ink dark:border-l-calibrated-mint px-space-md py-3 flex flex-wrap items-center justify-between gap-space-md">
      <div className="flex items-start gap-2.5 min-w-0 flex-1">
        <Sparkles
          className="w-4 h-4 text-mint-ink dark:text-calibrated-mint mt-0.5 shrink-0"
          strokeWidth={1.5}
        />
        <p className="text-[13px] leading-relaxed text-ink-body dark:text-on-surface">
          {first.promptText}
        </p>
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={() => onDecide(first.id, true)}
          className="h-7 px-3 rounded-md bg-mint-ink dark:bg-calibrated-mint text-paper-canvas dark:text-obsidian-canvas text-[12px] font-medium hover:opacity-90 active:-translate-y-px transition-all cursor-pointer"
        >
          {UI_COPY.proposal.acceptBtn}
        </button>
        <button
          type="button"
          onClick={() => onDecide(first.id, false)}
          className="h-7 px-3 rounded-md bg-paper-hover dark:bg-graphite-hover text-ink-strong dark:text-chalk-ink border border-hairline-light dark:border-white/8 text-[12px] font-medium hover:bg-paper-well dark:hover:bg-surface-high transition-colors cursor-pointer"
        >
          {UI_COPY.proposal.dismissBtn}
        </button>
      </div>
    </div>
  );
};

export default RuleProposalBanner;
