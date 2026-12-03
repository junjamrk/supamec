import React from 'react';
import {
  ArrowUpRight,
  Bug,
  ExternalLink,
  Hash,
  MessageSquare,
  PanelRight,
  Pin,
  Terminal,
} from 'lucide-react';
import { AUTONOMY_TIERS, TIER_SHORT_LABELS, UI_COPY } from '../data/mockData';
import type { AutonomyRule, AutonomyTier, TrackedSession } from '../types';

export interface SessionTopHeaderProps {
  readonly session: TrackedSession;
  readonly effectiveTier: AutonomyTier;
  readonly sessionRules: readonly AutonomyRule[];
  readonly feishuDeepLink: string;
  readonly isSocBug?: boolean;
  readonly bugTicketUrl?: string;
  readonly inspectorOpen?: boolean;
  readonly pendingDecisionCount?: number;
  readonly onTogglePin: () => void;
  readonly onSelectSessionTier: (tier: AutonomyTier) => void;
  readonly onInvestigateSocBug?: () => void;
  readonly onToggleInspector?: () => void;
}

export const SessionTopHeader: React.FC<SessionTopHeaderProps> = ({
  session,
  effectiveTier,
  feishuDeepLink,
  isSocBug = false,
  bugTicketUrl,
  inspectorOpen = true,
  pendingDecisionCount = 0,
  onTogglePin,
  onSelectSessionTier,
  onInvestigateSocBug,
  onToggleInspector,
}) => {
  const showSocBadge = isSocBug || session.sessionTag === 'soc_bug';
  const SessionIcon = session.chatType === 'p2p' ? MessageSquare : Hash;

  return (
    <header className="w-full min-h-12 px-4 py-2 shrink-0 border-b border-hairline-light dark:border-white/7 bg-paper-canvas/95 dark:bg-obsidian-canvas/95 flex flex-wrap items-center justify-between gap-2.5">
      <div className="flex items-center gap-2 min-w-0 flex-wrap">
        <div className="flex items-center gap-1.5 min-w-0">
          <SessionIcon
            className="w-4 h-4 text-ink-muted dark:text-muted-pewter shrink-0"
            strokeWidth={1.5}
          />
          <h1 className="text-[15px] font-medium tracking-tight text-ink-strong dark:text-chalk-ink truncate max-w-64 sm:max-w-80">
            {session.title}
          </h1>
          <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter shrink-0">
            ({session.memberCount} {UI_COPY.session.memberSuffix})
          </span>
        </div>

        {showSocBadge ? (
          <span className="h-5 px-2 rounded-full bg-vermilion-ink/12 dark:bg-muted-vermilion/15 border border-vermilion-ink/25 dark:border-muted-vermilion/25 text-vermilion-ink dark:text-muted-vermilion font-mono text-[10.5px] inline-flex items-center gap-1 shrink-0">
            <Bug className="w-3 h-3" strokeWidth={1.5} />
            <span>SOC / Bug</span>
          </span>
        ) : null}

        {bugTicketUrl ? (
          <a
            href={bugTicketUrl}
            target="_blank"
            rel="noreferrer"
            className="h-5 px-2 rounded-full bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/10 text-ink-strong dark:text-chalk-ink hover:text-mint-ink dark:hover:text-calibrated-mint font-mono text-[10.5px] inline-flex items-center gap-1 transition-colors shrink-0"
          >
            <span>工单</span>
            <ExternalLink className="w-2.5 h-2.5" strokeWidth={1.5} />
          </a>
        ) : null}

        <button
          type="button"
          onClick={onTogglePin}
          className={`h-6 px-2 rounded-md border text-[11px] font-mono inline-flex items-center gap-1 transition-colors cursor-pointer shrink-0 ${
            session.isPinned
              ? 'bg-mint-ink/10 dark:bg-calibrated-mint/12 border-mint-ink/30 dark:border-calibrated-mint/30 text-mint-ink dark:text-calibrated-mint'
              : 'bg-paper-hover dark:bg-graphite-hover border-hairline-light dark:border-white/8 text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink'
          }`}
        >
          <Pin className="w-3 h-3" strokeWidth={1.5} />
          <span>
            {session.isPinned
              ? UI_COPY.session.trackingActive
              : UI_COPY.session.trackingEphemeral}
          </span>
        </button>
      </div>

      <div className="flex items-center gap-2 shrink-0 flex-wrap">
        <div
          role="group"
          aria-label="Session autonomy tier"
          className="inline-flex items-center p-0.5 rounded-lg bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/8"
        >
          {AUTONOMY_TIERS.map((tier) => {
            const active = effectiveTier === tier;
            const isAutoTone = tier === 'auto' || tier === 'bypass';
            const activeClass = isAutoTone
              ? 'bg-mint-ink/15 dark:bg-calibrated-mint/15 text-mint-ink dark:text-calibrated-mint border border-mint-ink/40 dark:border-calibrated-mint/40 font-medium'
              : tier === 'strict'
                ? 'bg-amber-ink/15 dark:bg-safety-amber/15 text-amber-ink dark:text-safety-amber border border-amber-ink/40 dark:border-safety-amber/40 font-medium'
                : 'bg-paper-hover dark:bg-graphite-hover text-ink-strong dark:text-chalk-ink border border-hairline-light dark:border-white/15 font-medium';

            return (
              <button
                key={tier}
                type="button"
                onClick={() => onSelectSessionTier(tier)}
                className={`h-6 px-2 rounded-md font-mono text-[11px] transition-colors cursor-pointer ${
                  active
                    ? activeClass
                    : 'text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink'
                }`}
              >
                {TIER_SHORT_LABELS[tier]}
              </button>
            );
          })}
        </div>

        {onInvestigateSocBug ? (
          <button
            type="button"
            onClick={onInvestigateSocBug}
            className={`h-7 px-2.5 rounded-lg border text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
              showSocBadge
                ? 'bg-amber-ink/14 dark:bg-safety-amber/16 hover:bg-amber-ink/22 dark:hover:bg-safety-amber/25 border-amber-ink/35 dark:border-safety-amber/35 text-amber-ink dark:text-safety-amber'
                : 'bg-paper-hover dark:bg-graphite-hover hover:bg-paper-well dark:hover:bg-surface-high border-hairline-light dark:border-white/8 text-ink-strong dark:text-chalk-ink'
            }`}
          >
            <Terminal className="w-3.5 h-3.5" strokeWidth={1.5} />
            <span>查代码</span>
          </button>
        ) : null}

        <a
          href={feishuDeepLink}
          target="_blank"
          rel="noreferrer"
          className="h-7 px-2.5 rounded-lg bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-ink-strong dark:text-chalk-ink hover:bg-paper-well dark:hover:bg-surface-high text-[12px] font-medium inline-flex items-center gap-1 transition-colors"
        >
          <span>飞书打开</span>
          <ArrowUpRight className="w-3.5 h-3.5" strokeWidth={1.5} />
        </a>

        {onToggleInspector ? (
          <button
            type="button"
            onClick={onToggleInspector}
            title="切换右侧决策与活知识面板 (⌘⇧I)"
            className={`h-7 px-2 rounded-lg border inline-flex items-center gap-1 font-mono text-[11px] transition-colors cursor-pointer ${
              inspectorOpen
                ? 'bg-mint-ink/12 dark:bg-calibrated-mint/14 border-mint-ink/30 dark:border-calibrated-mint/30 text-mint-ink dark:text-calibrated-mint'
                : 'bg-paper-hover dark:bg-graphite-hover border-hairline-light dark:border-white/8 text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink'
            }`}
          >
            <PanelRight className="w-3.5 h-3.5" strokeWidth={1.5} />
            {!inspectorOpen && pendingDecisionCount > 0 ? (
              <span>{pendingDecisionCount}</span>
            ) : null}
          </button>
        ) : null}
      </div>
    </header>
  );
};

export default SessionTopHeader;
