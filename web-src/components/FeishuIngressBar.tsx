import React from 'react';
import { Radio, RefreshCw } from 'lucide-react';
import { AUTONOMY_TIERS, TIER_SHORT_LABELS, UI_COPY } from '../data/mockData';
import type { AutonomyTier, FeishuIngressStatus } from '../types';

export interface FeishuIngressBarProps {
  readonly ingress?: FeishuIngressStatus;
  readonly activeCluesCount: number;
  readonly globalTier: AutonomyTier;
  readonly isSyncing: boolean;
  readonly onSyncNow: () => void;
  readonly onChangeGlobalTier: (tier: AutonomyTier) => void;
}

export const FeishuIngressBar: React.FC<FeishuIngressBarProps> = ({
  ingress,
  activeCluesCount,
  globalTier,
  isSyncing,
  onSyncNow,
  onChangeGlobalTier,
}) => {
  const detailText = ingress?.detail || UI_COPY.feishuIngress.defaultConnected;
  const isRealtimeWs = ingress?.mode === 'lark_chat_ops_ws';

  return (
    <section className="w-full rounded-xl bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7 px-space-md py-2.5 flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${
              isRealtimeWs
                ? 'bg-mint-ink dark:bg-calibrated-mint animate-pulse'
                : 'bg-mint-ink/80 dark:bg-calibrated-mint/80'
            }`}
          />
          <Radio
            className="w-3.5 h-3.5 text-mint-ink dark:text-calibrated-mint shrink-0"
            strokeWidth={1.5}
          />
          <span className="font-mono text-[11px] text-ink-strong dark:text-chalk-ink truncate">
            {detailText}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <div
            role="group"
            aria-label="Global autonomy tier"
            className="inline-flex items-center p-0.5 rounded-md bg-paper-canvas dark:bg-obsidian-canvas border border-hairline-light dark:border-white/8"
          >
            {AUTONOMY_TIERS.map((tier) => {
              const selected = globalTier === tier;
              const isAuto = tier === 'auto' || tier === 'bypass';
              return (
                <button
                  key={tier}
                  type="button"
                  onClick={() => onChangeGlobalTier(tier)}
                  className={`h-5 px-2 rounded font-mono text-[11px] transition-colors cursor-pointer ${
                    selected
                      ? isAuto
                        ? 'bg-mint-ink/15 dark:bg-calibrated-mint/15 text-mint-ink dark:text-calibrated-mint border border-mint-ink/40 dark:border-calibrated-mint/40 font-medium'
                        : 'bg-paper-hover dark:bg-graphite-hover text-ink-strong dark:text-chalk-ink font-medium'
                      : 'text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink'
                  }`}
                >
                  {TIER_SHORT_LABELS[tier]}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            disabled={isSyncing}
            onClick={onSyncNow}
            className="h-6 px-2.5 rounded-md bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-[11px] font-mono text-ink-strong dark:text-chalk-ink hover:bg-paper-well dark:hover:bg-surface-high inline-flex items-center gap-1.5 transition-colors cursor-pointer shrink-0 disabled:opacity-50"
          >
            <RefreshCw
              className={`w-3 h-3 ${isSyncing ? 'animate-spin text-mint-ink dark:text-calibrated-mint' : ''}`}
              strokeWidth={1.5}
            />
            <span>
              {isSyncing ? UI_COPY.feishuIngress.syncingBtn : UI_COPY.feishuIngress.syncBtn}
            </span>
          </button>
        </div>
      </div>

      {activeCluesCount === 0 ? (
        <p className="text-[12px] text-ink-muted dark:text-muted-pewter pl-6">
          {UI_COPY.feishuIngress.emptyTrayDesc}
        </p>
      ) : null}

      {ingress?.mode === 'needs_login' && ingress.loginCommand ? (
        <div className="pl-6 pt-0.5 font-mono text-[11px] text-ink-muted dark:text-muted-pewter truncate">
          <span>{UI_COPY.feishuIngress.upgradeHintPrefix} </span>
          <code className="px-1.5 py-0.5 rounded bg-paper-hover dark:bg-graphite-hover text-mint-ink dark:text-calibrated-mint">
            {ingress.loginCommand}
          </code>
        </div>
      ) : null}
    </section>
  );
};

export default FeishuIngressBar;
