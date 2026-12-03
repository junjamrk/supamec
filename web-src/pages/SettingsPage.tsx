import React from 'react';
import { GitFork, Info, ShieldAlert, Terminal } from 'lucide-react';
import { AUTONOMY_TIERS, TIER_DESCRIPTIONS, UI_COPY } from '../data/mockData';
import type { TwinWorkspaceState } from '../hooks/useTwinWorkspace';
import type { AutonomyTier } from '../types';

export interface SettingsPageProps {
  readonly workspace: TwinWorkspaceState;
}

function tierBadgeStyle(tier: AutonomyTier): string {
  if (tier === 'auto') {
    return 'bg-mint-ink/10 dark:bg-calibrated-mint/10 border-mint-ink/30 dark:border-calibrated-mint/30 text-mint-ink dark:text-calibrated-mint';
  }
  if (tier === 'strict') {
    return 'bg-amber-ink/10 dark:bg-safety-amber/10 border-amber-ink/30 dark:border-safety-amber/30 text-amber-ink dark:text-safety-amber';
  }
  return 'bg-paper-pill dark:bg-slate-pill border-hairline-light dark:border-white/8 text-ink-strong dark:text-chalk-ink';
}

export const SettingsPage: React.FC<SettingsPageProps> = ({ workspace }) => {
  const { data } = workspace;
  const activeTier = data.autonomySettings.globalInitialTier;
  const workWhileAway = data.autonomySettings.workWhileAway;

  const feishuOk = data.connections.feishu?.ok ?? true;
  const bytedcliOk = data.connections.bytedcli?.ok ?? true;

  const activeDeepModel =
    data.providers?.activeModel || UI_COPY.settings.stage2Name;

  return (
    <div className="w-full h-full overflow-y-auto px-margin">
      <div className="w-full max-w-reading mx-auto py-6 flex flex-col">
      <div className="flex items-center justify-between pb-2">
        <div className="flex items-center gap-1.5 font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
          <span className="text-mint-ink dark:text-calibrated-mint">
            {UI_COPY.settings.breadcrumbRoot}
          </span>
          <span>/</span>
          <span>{UI_COPY.settings.breadcrumbFile}</span>
        </div>

        <div className="flex items-center gap-1.5 font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
          <span className="w-1.5 h-1.5 rounded-full bg-mint-ink dark:bg-calibrated-mint" />
          <span>{UI_COPY.settings.daemonSynced}</span>
        </div>
      </div>

      <header className="flex flex-col gap-1 pb-space-md border-b border-hairline-light dark:border-white/7">
        <div className="flex items-baseline justify-between">
          <h1 className="text-[24px] leading-8 font-medium tracking-tight text-ink-strong dark:text-chalk-ink">
            {UI_COPY.settings.title}
          </h1>
          <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7 text-ink-muted dark:text-muted-pewter">
            {UI_COPY.settings.revTag}
          </span>
        </div>
        <p className="text-[13px] text-ink-muted dark:text-muted-pewter">
          {UI_COPY.settings.subtitle}
        </p>
      </header>

      <div className="flex flex-col gap-space-xl pt-space-lg">
        <section className="flex flex-col gap-space-sm">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-medium tracking-tight text-ink-strong dark:text-chalk-ink">
                {UI_COPY.settings.groupRouting}
              </span>
              <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/7 text-ink-muted dark:text-muted-pewter">
                {UI_COPY.settings.systemBadge}
              </span>
            </div>
            <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
              {UI_COPY.settings.latencyBadge}
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
            <div className="flex items-center justify-between p-2.5 rounded-lg bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className={`w-2 h-2 rounded-full ${
                    feishuOk
                      ? 'bg-mint-ink dark:bg-calibrated-mint'
                      : 'bg-amber-ink dark:bg-safety-amber'
                  }`}
                />
                <span className="text-[13px] text-ink-strong dark:text-chalk-ink truncate">
                  {UI_COPY.settings.feishuChannel}
                </span>
              </div>
              <span className="font-mono text-[11px] text-mint-ink dark:text-calibrated-mint">
                {feishuOk ? UI_COPY.settings.statusReady : UI_COPY.settings.statusStandby}
              </span>
            </div>

            <div className="flex items-center justify-between p-2.5 rounded-lg bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className={`w-2 h-2 rounded-full ${
                    bytedcliOk
                      ? 'bg-mint-ink dark:bg-calibrated-mint'
                      : 'bg-amber-ink dark:bg-safety-amber'
                  }`}
                />
                <span className="text-[13px] text-ink-strong dark:text-chalk-ink truncate">
                  {UI_COPY.settings.bytedcliChannel}
                </span>
              </div>
              <span className="font-mono text-[11px] text-mint-ink dark:text-calibrated-mint">
                {bytedcliOk ? UI_COPY.settings.statusReady : UI_COPY.settings.statusStandby}
              </span>
            </div>

            <div className="flex items-center justify-between p-2.5 rounded-lg bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7">
              <div className="flex items-center gap-2 min-w-0">
                <span className="w-2 h-2 rounded-full bg-amber-ink dark:bg-safety-amber" />
                <span className="text-[13px] text-ink-strong dark:text-chalk-ink truncate">
                  {UI_COPY.settings.codexChannel}
                </span>
              </div>
              <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
                {UI_COPY.settings.statusShadowOff}
              </span>
            </div>
          </div>

          <div className="flex flex-col gap-3 p-space-md rounded-lg bg-paper-rail dark:bg-frosted-carbon border border-hairline-light dark:border-white/7">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <GitFork
                  className="w-3.5 h-3.5 text-ink-muted dark:text-muted-pewter"
                  strokeWidth={1.5}
                />
                <span className="text-[13px] font-medium text-ink-strong dark:text-chalk-ink">
                  {UI_COPY.settings.pipelineTitle}
                </span>
              </div>
              <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
                {UI_COPY.settings.pipelineFallback}
              </span>
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2 p-2.5 rounded bg-paper-canvas dark:bg-obsidian-canvas border border-hairline-light dark:border-white/6">
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter bg-paper-hover dark:bg-graphite-hover px-1.5 py-0.5 rounded border border-hairline-light dark:border-white/6">
                  {UI_COPY.settings.stage0Tag}
                </span>
                <span className="font-mono text-[12px] text-ink-strong dark:text-chalk-ink">
                  {UI_COPY.settings.stage0Name}
                </span>
                <span className="font-mono text-[11px] text-mint-ink/85 dark:text-calibrated-mint/85">
                  {UI_COPY.settings.stage0Latency}
                </span>
              </div>

              <span className="hidden sm:inline-block font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
                -&gt;
              </span>

              <div className="flex items-center gap-2 min-w-0">
                <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter bg-paper-hover dark:bg-graphite-hover px-1.5 py-0.5 rounded border border-hairline-light dark:border-white/6">
                  {UI_COPY.settings.stage1Tag}
                </span>
                <span className="font-mono text-[12px] text-ink-strong dark:text-chalk-ink truncate">
                  {UI_COPY.settings.stage1Name}
                </span>
                <span className="font-mono text-[11px] text-mint-ink/85 dark:text-calibrated-mint/85">
                  {UI_COPY.settings.stage1Latency}
                </span>
              </div>

              <span className="hidden sm:inline-block font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
                -&gt;
              </span>

              <div className="flex items-center gap-2 min-w-0">
                <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter bg-paper-hover dark:bg-graphite-hover px-1.5 py-0.5 rounded border border-hairline-light dark:border-white/6">
                  {UI_COPY.settings.stage2Tag}
                </span>
                <span className="font-mono text-[12px] text-ink-strong dark:text-chalk-ink truncate">
                  {activeDeepModel}
                </span>
                <span className="font-mono text-[11px] text-amber-ink/85 dark:text-safety-amber/85">
                  {UI_COPY.settings.stage2Latency}
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
              <span>{UI_COPY.settings.pipelineContextNote}</span>
              <span className="text-ink-strong/75 dark:text-chalk-ink/75">
                {UI_COPY.settings.pipelinePolicyNote}
              </span>
            </div>
          </div>
        </section>

        <section className="flex flex-col gap-space-md">
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-medium tracking-tight text-ink-strong dark:text-chalk-ink">
              {UI_COPY.settings.groupAutonomy}
            </span>
            <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter uppercase">
              {UI_COPY.settings.autonomyCodePrefix}
              {activeTier}
            </span>
          </div>

          <div className="flex flex-col gap-2 p-space-md rounded-lg bg-paper-rail dark:bg-frosted-carbon border border-hairline-light dark:border-white/7">
            <div className="flex items-center justify-between pb-1">
              <span className="text-[13px] font-medium text-ink-strong dark:text-chalk-ink">
                {UI_COPY.settings.globalTierLabel}
              </span>
              <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
                {UI_COPY.settings.globalDefaultsCode}
              </span>
            </div>

            <div
              role="tablist"
              className="grid grid-cols-4 p-1 rounded-lg bg-paper-canvas dark:bg-obsidian-canvas border border-hairline-light dark:border-white/7"
            >
              {AUTONOMY_TIERS.map((tier) => {
                const selected = tier === activeTier;
                return (
                  <button
                    key={tier}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => {
                      void workspace.updateSettings({ globalInitialTier: tier });
                    }}
                    className={
                      selected
                        ? 'py-1.5 px-2 rounded font-mono text-[11px] text-ink-strong dark:text-chalk-ink bg-paper-hover dark:bg-graphite-hover border border-mint-ink/40 dark:border-calibrated-mint/40 font-medium text-center cursor-pointer'
                        : 'py-1.5 px-2 rounded font-mono text-[11px] text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink transition-colors text-center cursor-pointer'
                    }
                  >
                    {tier}
                  </button>
                );
              })}
            </div>

            <div className="flex items-start gap-2 pt-1">
              <Info
                className="w-3.5 h-3.5 text-mint-ink dark:text-calibrated-mint mt-0.5 shrink-0"
                strokeWidth={1.5}
              />
              <p className="font-mono text-[11px] leading-relaxed text-ink-muted dark:text-muted-pewter">
                {TIER_DESCRIPTIONS[activeTier]}
              </p>
            </div>
          </div>

          <div className="flex items-center justify-between p-space-md rounded-lg bg-paper-rail dark:bg-frosted-carbon border border-hairline-light dark:border-white/7">
            <div className="flex flex-col gap-1 pr-4">
              <span className="text-[13px] font-medium text-ink-strong dark:text-chalk-ink">
                {UI_COPY.settings.presenceTitle}
              </span>
              <span className="text-[13px] text-ink-muted dark:text-muted-pewter">
                {UI_COPY.settings.presenceSubtitle}
              </span>
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={workWhileAway}
              onClick={() => {
                void workspace.updateSettings({ workWhileAway: !workWhileAway });
              }}
              className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border border-transparent transition-colors duration-200 ${
                workWhileAway
                  ? 'bg-mint-ink dark:bg-calibrated-mint'
                  : 'bg-paper-hover dark:bg-slate-pill'
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-4 w-4 transform rounded-full transition duration-200 mt-0.5 ml-0.5 ${
                  workWhileAway
                    ? 'translate-x-4 bg-paper-canvas dark:bg-frosted-carbon'
                    : 'translate-x-0 bg-ink-muted dark:bg-muted-pewter'
                }`}
              />
            </button>
          </div>

          <div className="flex items-start gap-3 p-3 rounded-lg border border-vermilion-ink/20 dark:border-muted-vermilion/20 bg-vermilion-ink/5 dark:bg-muted-vermilion/5">
            <ShieldAlert
              className="w-4 h-4 text-vermilion-ink dark:text-muted-vermilion mt-0.5 shrink-0"
              strokeWidth={1.5}
            />
            <div className="flex flex-col gap-1">
              <span className="font-mono text-[11px] font-medium text-ink-strong dark:text-chalk-ink">
                {UI_COPY.settings.redlinesTitle}
              </span>
              <p className="font-mono text-[11px] leading-relaxed text-ink-muted dark:text-muted-pewter">
                {UI_COPY.settings.redlinesBody}
              </p>
            </div>
          </div>
        </section>

        <section className="flex flex-col gap-space-sm pb-space-lg">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-medium tracking-tight text-ink-strong dark:text-chalk-ink">
                {UI_COPY.settings.groupRules}
              </span>
              <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7 text-ink-muted dark:text-muted-pewter">
                {data.autonomyRules.length}
                {UI_COPY.settings.rulesCountSuffix}
              </span>
            </div>
            <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
              {UI_COPY.settings.rulesPrecedence}
            </span>
          </div>

          <div className="flex flex-col rounded-lg bg-paper-rail dark:bg-frosted-carbon border border-hairline-light dark:border-white/7 overflow-hidden">
            {data.autonomyRules.length === 0 ? (
              <div className="p-space-md text-center font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
                {UI_COPY.settings.emptyRulesText}
              </div>
            ) : (
              data.autonomyRules.map((rule, idx) => (
                <div
                  key={rule.id}
                  className={`flex items-center justify-between px-space-md py-3 hover:bg-paper-hover/50 dark:hover:bg-graphite-hover/40 transition-colors ${
                    idx > 0 ? 'border-t border-hairline-light dark:border-white/6' : ''
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/7 text-ink-muted dark:text-muted-pewter shrink-0">
                      {rule.scopeKind}
                    </span>
                    <span className="text-[13px] text-ink-strong dark:text-chalk-ink truncate">
                      {rule.humanSummary || rule.scopeLabel}
                    </span>
                    <span className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter shrink-0">
                      -&gt;
                    </span>
                    <span
                      className={`font-mono text-[11px] px-2 py-0.5 rounded border shrink-0 font-medium ${tierBadgeStyle(
                        rule.tier,
                      )}`}
                    >
                      {rule.tier}
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      void workspace.removeRule(rule.id);
                    }}
                    className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter hover:text-vermilion-ink dark:hover:text-muted-vermilion transition-colors px-2 py-1 rounded hover:bg-paper-pill dark:hover:bg-slate-pill cursor-pointer"
                  >
                    {UI_COPY.settings.deleteRuleBtn}
                  </button>
                </div>
              ))
            )}
          </div>

          <div className="flex items-start gap-2 pt-2 px-1">
            <Terminal
              className="w-3.5 h-3.5 text-ink-muted dark:text-muted-pewter mt-0.5 shrink-0"
              strokeWidth={1.5}
            />
            <p className="font-mono text-[11px] leading-relaxed text-ink-muted/85 dark:text-muted-pewter/85">
              {UI_COPY.settings.gitFootnotePrefix}
              <span className="text-ink-strong dark:text-chalk-ink">
                {UI_COPY.settings.gitRulesPath}
              </span>
              {UI_COPY.settings.gitMidText}
              <span className="text-ink-strong dark:text-chalk-ink">
                {UI_COPY.settings.gitEntitiesPath}
              </span>
              {UI_COPY.settings.gitFootnoteSuffix}
            </p>
          </div>
        </section>
      </div>
      </div>
    </div>
  );
};

export default SettingsPage;
