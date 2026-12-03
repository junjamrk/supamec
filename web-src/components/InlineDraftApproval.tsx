import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bug, ExternalLink, ShieldAlert, Wrench } from 'lucide-react';
import { UI_COPY } from '../data/mockData';
import type { ClueRecord } from '../types';
import { buildSocInvestigatePrompt } from './ClueTray';

export interface InlineDraftApprovalProps {
  readonly clue: ClueRecord;
  readonly onAction: (
    clueId: string,
    action: 'send_draft' | 'ignore' | 'mark_self_replied' | 'teach_auto_similar',
    editedDraft?: string,
  ) => void;
}

export const InlineDraftApproval: React.FC<InlineDraftApprovalProps> = ({ clue, onAction }) => {
  const navigate = useNavigate();
  const [isEditing, setIsEditing] = useState(false);
  const [draftValue, setDraftValue] = useState(clue.draftText ?? '');
  const isSoc = Boolean(clue.isSocBug || clue.category === 'soc_bug');

  const handleSaveAndSend = () => {
    setIsEditing(false);
    onAction(clue.id, 'send_draft', draftValue);
  };

  return (
    <section className="w-full rounded-xl bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7 p-space-md flex flex-col gap-2.5">
      {isSoc || clue.matchedRuleSummary || clue.bugTicketUrl ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {isSoc ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-vermilion-ink/12 dark:bg-muted-vermilion/15 border border-vermilion-ink/25 dark:border-muted-vermilion/25 font-mono text-[11px] font-medium text-vermilion-ink dark:text-muted-vermilion">
                <Bug className="w-3 h-3" strokeWidth={1.5} />
                <span>SOC / Bug 线索</span>
              </span>
            ) : null}

            {clue.bugTicketUrl ? (
              <a
                href={clue.bugTicketUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/10 font-mono text-[11px] text-mint-ink dark:text-calibrated-mint hover:underline"
              >
                <span>查看工单</span>
                <ExternalLink className="w-3 h-3" strokeWidth={1.5} />
              </a>
            ) : null}

            {clue.matchedRuleSummary ? (
              <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
                {clue.matchedRuleSummary}
              </span>
            ) : null}
          </div>

          {isSoc ? (
            <button
              type="button"
              onClick={() => {
                const prompt = buildSocInvestigatePrompt(clue);
                navigate(`/partner?investigate=${encodeURIComponent(prompt)}`);
              }}
              className="h-7 px-2.5 rounded-lg bg-amber-ink/14 dark:bg-safety-amber/16 hover:bg-amber-ink/22 dark:hover:bg-safety-amber/25 border border-amber-ink/35 dark:border-safety-amber/35 text-amber-ink dark:text-safety-amber text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Wrench className="w-3.5 h-3.5" strokeWidth={1.5} />
              <span>交研发搭档排查</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {clue.redlineReasons.length > 0 ? (
        <div className="w-full px-2.5 py-1.5 rounded-lg bg-vermilion-ink/10 dark:bg-muted-vermilion/15 border border-vermilion-ink/20 dark:border-muted-vermilion/25 flex items-center gap-2">
          <ShieldAlert
            className="w-4 h-4 text-vermilion-ink dark:text-muted-vermilion shrink-0"
            strokeWidth={1.5}
          />
          <span className="font-mono text-[11px] text-vermilion-ink dark:text-muted-vermilion">
            {UI_COPY.session.redlinePrefix}
            {clue.redlineReasons.join(' · ')}
          </span>
        </div>
      ) : null}

      <div className="pl-3 border-l-2 border-mint-ink dark:border-calibrated-mint">
        {isEditing ? (
          <textarea
            rows={2}
            value={draftValue}
            onChange={(e) => setDraftValue(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                handleSaveAndSend();
              }
            }}
            className="w-full bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/10 rounded-lg p-2 text-[14px] leading-relaxed text-ink-strong dark:text-chalk-ink outline-none resize-none"
          />
        ) : (
          <p className="text-[14px] leading-relaxed text-ink-strong dark:text-chalk-ink">
            {draftValue || clue.summary}
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        <button
          type="button"
          onClick={handleSaveAndSend}
          className="h-7 px-3 rounded-lg bg-mint-ink dark:bg-calibrated-mint text-paper-canvas dark:text-obsidian-canvas text-[12px] font-medium hover:opacity-90 active:-translate-y-px transition-all cursor-pointer"
        >
          {isEditing ? UI_COPY.session.draftSaveSendBtn : UI_COPY.session.draftSendBtn}
        </button>

        <button
          type="button"
          onClick={() => setIsEditing((prev) => !prev)}
          className="h-7 px-2.5 rounded-lg bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-ink-strong dark:text-chalk-ink hover:bg-paper-well dark:hover:bg-surface-high text-[12px] font-medium transition-colors cursor-pointer"
        >
          {isEditing ? UI_COPY.session.cancelBtn : UI_COPY.session.draftEditBtn}
        </button>

        <button
          type="button"
          onClick={() => onAction(clue.id, 'mark_self_replied')}
          className="h-7 px-2.5 rounded-lg bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-ink-strong dark:text-chalk-ink hover:bg-paper-well dark:hover:bg-surface-high text-[12px] font-medium transition-colors cursor-pointer"
        >
          {UI_COPY.session.draftSelfRepliedBtn}
        </button>

        {clue.redlineReasons.length === 0 ? (
          <button
            type="button"
            onClick={() => onAction(clue.id, 'teach_auto_similar')}
            className="h-7 px-2.5 rounded-lg bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink text-[12px] font-medium transition-colors cursor-pointer"
          >
            {UI_COPY.session.draftAutoSimilarBtn}
          </button>
        ) : null}

        <button
          type="button"
          onClick={() => onAction(clue.id, 'ignore')}
          className="h-7 px-2.5 rounded-lg bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink text-[12px] font-medium transition-colors ml-auto cursor-pointer"
        >
          {UI_COPY.session.draftIgnoreBtn}
        </button>
      </div>
    </section>
  );
};

export default InlineDraftApproval;
