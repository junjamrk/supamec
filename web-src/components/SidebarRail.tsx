import React, { useMemo, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  AlertTriangle,
  Bug,
  ChevronDown,
  ChevronRight,
  Hash,
  MessageSquare,
  Mic,
  Pin,
  Search,
  SlidersHorizontal,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { UI_COPY } from '../data/mockData';
import type { TrackedSession } from '../types';
import { matchesSearchWithPinyin } from '../utils/pinyinMatch';
import { TwinAvatar } from './TwinAvatar';

export interface SidebarRailProps {
  readonly twinName: string;
  readonly avatarUrl: string;
  readonly invertAvatarForTwin: boolean;
  readonly needsYouCount: number;
  readonly devTaskCount?: number;
  readonly pinnedSessions: readonly TrackedSession[];
  readonly recentFeishuSessions?: readonly TrackedSession[];
  readonly moreFeishuSessions?: readonly TrackedSession[];
  readonly isOnline: boolean;
  readonly isMobileOpen: boolean;
  readonly onCloseMobile: () => void;
  readonly onUnpinSession?: (
    sessionKey: string,
    title: string,
    chatType: string,
  ) => void;
  readonly onClearAllPinned?: () => void;
  readonly onCleanupSessions?: (
    mode: 'more_all' | 'selected' | 'stale_clues',
    sessionKeys?: readonly string[],
  ) => void;
  readonly onOpenCommandPalette?: () => void;
}

function formatRelativeActivity(ts?: number): string {
  if (!ts || ts <= 0) return '';
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d`;
  return `${Math.floor(diff / (30 * 86_400_000))}mo`;
}

function isNumericUnreadBadge(label?: string): boolean {
  if (!label) return false;
  return /^\d+\+?$/.test(label.trim());
}

export const SidebarRail: React.FC<SidebarRailProps> = ({
  twinName,
  avatarUrl,
  invertAvatarForTwin,
  needsYouCount,
  devTaskCount = 0,
  pinnedSessions,
  recentFeishuSessions = [],
  moreFeishuSessions = [],
  isOnline,
  isMobileOpen,
  onCloseMobile,
  onUnpinSession,
  onClearAllPinned,
  onCleanupSessions,
  onOpenCommandPalette,
}) => {
  const location = useLocation();
  const path = location.pathname;
  const [searchQuery, setSearchQuery] = useState('');
  const [showAllRecent, setShowAllRecent] = useState(false);
  const [moreExpanded, setMoreExpanded] = useState(false);

  const isChiefActive = path === '/';
  const isPartnerActive = path === '/partner';
  const isMeetingActive = path === '/meeting';
  const isSettingsActive = path === '/settings';

  const directOcMatch = useMemo(() => {
    const m = searchQuery.trim().match(/^(?:lark:)?(oc_[A-Za-z0-9]{8,64})$/);
    return m ? m[1]! : null;
  }, [searchQuery]);

  const sortedRecent = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = [...recentFeishuSessions].sort(
      (a, b) => (b.myActivityAt ?? b.updatedAt) - (a.myActivityAt ?? a.updatedAt),
    );
    if (!q) return list;
    return list.filter(
      (s) =>
        matchesSearchWithPinyin(s.title, q) ||
        s.sessionKey.toLowerCase().includes(q) ||
        (s.lastMessagePreview ?? '').toLowerCase().includes(q),
    );
  }, [recentFeishuSessions, searchQuery]);

  const filteredMore = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return moreFeishuSessions;
    return moreFeishuSessions.filter(
      (s) =>
        matchesSearchWithPinyin(s.title, q) ||
        s.sessionKey.toLowerCase().includes(q) ||
        (s.lastMessagePreview ?? '').toLowerCase().includes(q),
    );
  }, [moreFeishuSessions, searchQuery]);

  const displayedRecent =
    searchQuery.trim() || showAllRecent ? sortedRecent : sortedRecent.slice(0, 8);

  const isMoreOpen = moreExpanded || (Boolean(searchQuery.trim()) && filteredMore.length > 0);
  const hasAnyFeishuSessions =
    recentFeishuSessions.length > 0 || moreFeishuSessions.length > 0;

  const navItemClass = (active: boolean) =>
    active
      ? 'h-9 px-2.5 rounded-lg flex items-center justify-between transition-colors bg-paper-hover dark:bg-graphite-hover text-ink-strong dark:text-chalk-ink font-medium border-l-2 border-l-mint-ink dark:border-l-calibrated-mint'
      : 'h-9 px-2.5 rounded-lg flex items-center justify-between transition-colors text-ink-muted dark:text-muted-pewter hover:bg-paper-hover/70 dark:hover:bg-graphite-hover/70 hover:text-ink-strong dark:hover:text-chalk-ink';

  const renderSessionRow = (session: TrackedSession, mutedStyle = false) => {
    const target = `/session/${encodeURIComponent(session.sessionKey)}`;
    const active = path === target;
    const isSoc = session.sessionTag === 'soc_bug';
    const isAtMe = session.sessionTag === 'at_me';
    const isNeedsReply = session.badgeLabel === '待回';
    const isNotice = session.badgeLabel === '通知';
    const Icon = isSoc
      ? Bug
      : session.chatType === 'p2p' || session.sessionTag === 'dm'
        ? MessageSquare
        : Hash;
    const relTime = formatRelativeActivity(session.myActivityAt || session.updatedAt);
    const hasUnread = isNumericUnreadBadge(session.badgeLabel);

    return (
      <div key={session.sessionKey} className="group/row relative flex items-center">
        <Link
          to={target}
          onClick={onCloseMobile}
          className={`${navItemClass(active)} w-full gap-1.5 ${
            onCleanupSessions ? 'group-hover/row:pr-7' : ''
          } ${mutedStyle && !active ? 'opacity-80 hover:opacity-100' : ''}`}
        >
          <span className="flex items-center gap-1.5 min-w-0 flex-1">
            <Icon
              className={`w-3.5 h-3.5 shrink-0 ${
                isSoc
                  ? 'text-vermilion-ink dark:text-muted-vermilion'
                  : ''
              }`}
              strokeWidth={1.5}
            />
            <span className="truncate text-[12.5px]">{session.title}</span>

            {isSoc ? (
              <span className="font-mono text-[9.5px] px-1 py-0.2 rounded bg-vermilion-ink/12 dark:bg-muted-vermilion/15 border border-vermilion-ink/25 dark:border-muted-vermilion/25 text-vermilion-ink dark:text-muted-vermilion shrink-0">
                SOC
              </span>
            ) : isNeedsReply ? (
              <span className="font-mono text-[9.5px] px-1 py-0.2 rounded bg-amber-ink/14 dark:bg-safety-amber/16 border border-amber-ink/30 dark:border-safety-amber/30 text-amber-ink dark:text-safety-amber shrink-0">
                待回
              </span>
            ) : isAtMe ? (
              <span className="font-mono text-[9.5px] px-1 py-0.2 rounded bg-mint-ink/12 dark:bg-calibrated-mint/15 border border-mint-ink/25 dark:border-calibrated-mint/25 text-mint-ink dark:text-calibrated-mint shrink-0">
                @我
              </span>
            ) : isNotice ? (
              <span className="font-mono text-[9.5px] px-1 py-0.2 rounded bg-paper-well dark:bg-slate-pill border border-hairline-light dark:border-white/8 text-ink-muted dark:text-muted-pewter shrink-0">
                通知
              </span>
            ) : !mutedStyle && session.sessionTag === 'active' ? (
              <span className="font-mono text-[9.5px] px-1 py-0.2 rounded bg-paper-well dark:bg-slate-pill border border-hairline-light dark:border-white/8 text-ink-muted dark:text-muted-pewter shrink-0">
                参与
              </span>
            ) : null}
          </span>

          <span className="flex items-center gap-1.5 shrink-0">
            {hasUnread ? (
              <span
                title={`${session.badgeLabel} 条待你拍板事项`}
                className="font-mono text-[10px] tabular-nums px-1.5 py-0.2 rounded-full bg-mint-ink/14 dark:bg-calibrated-mint/16 text-mint-ink dark:text-calibrated-mint font-medium"
              >
                {session.badgeLabel}
              </span>
            ) : session.hasUnviewedActivity ? (
              <span
                title="有新消息尚未查看"
                className="w-1.5 h-1.5 rounded-full bg-mint-ink dark:bg-calibrated-mint shrink-0"
              />
            ) : null}
            {relTime ? (
              <span className="font-mono text-[10px] tabular-nums text-ink-muted/80 dark:text-muted-pewter/80">
                {relTime}
              </span>
            ) : null}
          </span>
        </Link>

        {onCleanupSessions ? (
          <button
            type="button"
            title="清理并隐藏此会话"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onCleanupSessions('selected', [session.sessionKey]);
            }}
            className="opacity-0 group-hover/row:opacity-100 absolute right-1.5 p-1 rounded text-ink-muted dark:text-muted-pewter hover:text-vermilion-ink dark:hover:text-muted-vermilion hover:bg-paper-pill dark:hover:bg-slate-pill transition-all cursor-pointer"
          >
            <X className="w-3 h-3" strokeWidth={1.5} />
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <>
      {isMobileOpen ? (
        <button
          type="button"
          aria-label="Close navigation"
          onClick={onCloseMobile}
          className="fixed inset-0 top-8 z-40 bg-ink-strong/40 dark:bg-obsidian-canvas/70 backdrop-blur-xs md:hidden"
        />
      ) : null}

      <aside
        className={`fixed left-0 top-8 bottom-0 md:static md:top-auto md:bottom-auto md:h-full w-rail shrink-0 bg-paper-rail/95 dark:bg-frosted-carbon/95 backdrop-blur-xl border-r border-hairline-light dark:border-white/7 z-50 md:z-auto flex flex-col justify-between select-none transition-transform duration-200 overflow-hidden ${
          isMobileOpen ? 'translate-x-0' : '-translate-x-full md:translate-x-0'
        }`}
      >
        <div className="flex flex-col min-h-0 flex-1 overflow-y-auto">
          <div className="px-3.5 pt-3.5 pb-3 border-b border-hairline-light dark:border-white/7 flex items-center justify-between shrink-0">
            <Link
              to="/"
              onClick={onCloseMobile}
              className="flex items-center gap-2.5 min-w-0 group"
            >
              <TwinAvatar
                avatarUrl={avatarUrl}
                invertNegative={invertAvatarForTwin}
                size="md"
              />
              <div className="flex flex-col min-w-0">
                <span className="text-[13px] font-medium tracking-tight text-ink-strong dark:text-chalk-ink group-hover:text-mint-ink dark:group-hover:text-calibrated-mint transition-colors truncate">
                  {UI_COPY.appBrand}
                </span>
                <span className="font-mono text-[11px] leading-3.5 text-ink-muted dark:text-muted-pewter">
                  {UI_COPY.appVersion}
                </span>
              </div>
            </Link>

            <button
              type="button"
              onClick={onCloseMobile}
              className="md:hidden p-1 rounded text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink"
            >
              <X className="w-4 h-4" strokeWidth={1.5} />
            </button>
          </div>

          <div className="px-2.5 pt-3.5 pb-1.5 shrink-0">
            <div className="px-2 mb-1.5 flex items-center justify-between">
              <span className="font-mono text-[11px] uppercase tracking-wider text-ink-muted dark:text-muted-pewter">
                {UI_COPY.nav.pinnedGroup}
              </span>
            </div>

            <nav className="flex flex-col gap-0.5 text-[13px]">
              <Link to="/" onClick={onCloseMobile} className={navItemClass(isChiefActive)}>
                <span className="flex items-center gap-2.5 min-w-0">
                  <TwinAvatar
                    avatarUrl={avatarUrl}
                    invertNegative={invertAvatarForTwin}
                    size="sm"
                  />
                  <span className="truncate">{twinName || UI_COPY.nav.chief}</span>
                </span>
                {needsYouCount > 0 ? (
                  <span className="font-mono text-[11px] tabular-nums px-1.5 py-0.5 rounded bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/8 text-mint-ink dark:text-calibrated-mint">
                    {needsYouCount}
                  </span>
                ) : null}
              </Link>

              <Link
                to="/partner"
                onClick={onCloseMobile}
                className={navItemClass(isPartnerActive)}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <Terminal className="w-4 h-4 shrink-0" strokeWidth={1.5} />
                  <span className="truncate">{UI_COPY.nav.devPartner}</span>
                </span>
                {devTaskCount > 0 ? (
                  <span className="font-mono text-[11px] tabular-nums px-1.5 py-0.5 rounded bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/8 text-mint-ink dark:text-calibrated-mint">
                    {devTaskCount}
                  </span>
                ) : (
                  <span className="w-1.5 h-1.5 rounded-full bg-mint-ink dark:bg-calibrated-mint" />
                )}
              </Link>

              <Link
                to="/meeting"
                onClick={onCloseMobile}
                className={navItemClass(isMeetingActive)}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <Mic className="w-4 h-4 shrink-0" strokeWidth={1.5} />
                  <span className="truncate">{UI_COPY.nav.meetingAdvisor}</span>
                </span>
              </Link>
            </nav>
          </div>

          <div className="px-2.5 pt-3 pb-1.5 shrink-0">
            <div className="px-2 mb-1.5 flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-ink-muted dark:text-muted-pewter">
                <Pin className="w-3 h-3" strokeWidth={1.5} />
                <span>重点盯防</span>
                {pinnedSessions.length > 0 ? (
                  <span className="tabular-nums">({pinnedSessions.length})</span>
                ) : null}
              </span>
              {pinnedSessions.length >= 2 && onClearAllPinned ? (
                <button
                  type="button"
                  onClick={onClearAllPinned}
                  className="font-mono text-[10px] text-ink-muted dark:text-muted-pewter hover:text-vermilion-ink dark:hover:text-muted-vermilion transition-colors cursor-pointer"
                >
                  清空
                </button>
              ) : null}
            </div>

            {pinnedSessions.length === 0 ? (
              <p className="px-2 py-1 text-[11px] leading-relaxed text-ink-muted/80 dark:text-muted-pewter/80">
                仅保留你手动点「追踪」的重点群，不再自动塞入无关会话
              </p>
            ) : (
              <nav className="flex flex-col gap-1 text-[13px]">
                {pinnedSessions.map((session) => {
                  const target = `/session/${encodeURIComponent(session.sessionKey)}`;
                  const active = path === target;
                  const isWarn = session.badgeTone === 'amber' || session.sessionTag === 'soc_bug';
                  const mission = session.activeMission;
                  const resolvedTier = mission?.tier ?? session.effectiveTier;
                  const isDelegatedLive =
                    mission?.leaseState === 'active' ||
                    (!mission && (resolvedTier === 'auto' || resolvedTier === 'bypass'));
                  const isPausedMission =
                    mission?.leaseState === 'paused_by_self' ||
                    mission?.leaseState === 'paused_needs_user';
                  const goalLabel = mission?.goal ?? session.watchCondition;
                  const Icon =
                    session.sessionTag === 'soc_bug'
                      ? Bug
                      : session.chatType === 'p2p'
                        ? MessageSquare
                        : isWarn
                          ? AlertTriangle
                          : Hash;

                  return (
                    <div
                      key={session.sessionKey}
                      className="group relative flex items-center rail-dock-enter"
                    >
                      <Link
                        to={target}
                        onClick={onCloseMobile}
                        title={goalLabel ? `${session.title} · ${goalLabel}` : session.title}
                        className={`${
                          active
                            ? 'px-2.5 py-1.5 rounded-lg flex flex-col justify-center transition-colors bg-paper-hover dark:bg-graphite-hover text-ink-strong dark:text-chalk-ink font-medium border-l-2 border-l-mint-ink dark:border-l-calibrated-mint'
                            : 'px-2.5 py-1.5 rounded-lg flex flex-col justify-center transition-colors text-ink-muted dark:text-muted-pewter hover:bg-paper-hover/70 dark:hover:bg-graphite-hover/70 hover:text-ink-strong dark:hover:text-chalk-ink'
                        } w-full pr-7 gap-0.5`}
                      >
                        <span className="flex items-center justify-between gap-1.5 w-full min-w-0">
                          <span className="flex items-center gap-1.5 min-w-0 flex-1">
                            {isDelegatedLive ? (
                              <span className="relative flex items-center justify-center w-3.5 h-3.5 shrink-0">
                                <span className="absolute inset-0 rounded-full bg-mint-ink/40 dark:bg-calibrated-mint/40 mission-radar-pulse" />
                                <span className="w-1.5 h-1.5 rounded-full bg-mint-ink dark:bg-calibrated-mint" />
                              </span>
                            ) : (
                              <Icon className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                            )}
                            <span className="truncate text-[12.5px]">{session.title}</span>
                          </span>

                          {isPausedMission ? (
                            <span
                              key={mission?.leaseState}
                              className="badge-flip-enter font-mono text-[9.5px] px-1.5 py-0.2 rounded bg-amber-ink/14 dark:bg-safety-amber/18 border border-amber-ink/30 dark:border-safety-amber/35 text-amber-ink dark:text-safety-amber shrink-0"
                            >
                              {mission?.leaseState === 'paused_by_self' ? '本人接手' : '待拍板'}
                            </span>
                          ) : resolvedTier === 'bypass' ? (
                            <span
                              key="bypass"
                              className="badge-flip-enter font-mono text-[9.5px] px-1.5 py-0.2 rounded bg-amber-ink/14 dark:bg-safety-amber/18 border border-amber-ink/35 dark:border-safety-amber/35 text-amber-ink dark:text-safety-amber font-semibold shrink-0"
                            >
                              BYPASS
                            </span>
                          ) : resolvedTier === 'auto' ? (
                            <span
                              key="auto"
                              className="badge-flip-enter font-mono text-[9.5px] px-1.5 py-0.2 rounded bg-mint-ink/14 dark:bg-calibrated-mint/18 border border-mint-ink/30 dark:border-calibrated-mint/35 text-mint-ink dark:text-calibrated-mint font-semibold shrink-0"
                            >
                              AUTO
                            </span>
                          ) : null}
                        </span>

                        {goalLabel ? (
                          <span className="pl-5 truncate text-[10.5px] font-normal text-ink-muted/85 dark:text-muted-pewter/85">
                            {goalLabel}
                          </span>
                        ) : null}
                      </Link>
                      {onUnpinSession ? (
                        <button
                          type="button"
                          title="移出重点盯防"
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            onUnpinSession(
                              session.sessionKey,
                              session.title,
                              session.chatType,
                            );
                          }}
                          className="opacity-0 group-hover:opacity-100 absolute right-1.5 top-2 p-1 rounded text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink hover:bg-paper-pill dark:hover:bg-slate-pill transition-all cursor-pointer"
                        >
                          <X className="w-3 h-3" strokeWidth={1.5} />
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </nav>
            )}
          </div>

          {hasAnyFeishuSessions ? (
            <div className="px-2.5 pt-2.5 pb-3 flex flex-col gap-2">
              <div>
                <div className="px-2 mb-1.5 flex items-center justify-between">
                  <span className="font-mono text-[11px] uppercase tracking-wider text-ink-muted dark:text-muted-pewter">
                    近 10 天与我相关
                    {sortedRecent.length > 0 ? ` (${sortedRecent.length})` : ''}
                  </span>
                  <span className="font-mono text-[10px] text-mint-ink dark:text-calibrated-mint">
                    按我活跃
                  </span>
                </div>

                <div className="px-1 mb-1.5">
                  <label className="h-7 px-2 rounded-md bg-paper-well dark:bg-surface-lowest border border-hairline-light dark:border-white/7 flex items-center gap-1.5">
                    <Search
                      className="w-3 h-3 text-ink-muted dark:text-muted-pewter shrink-0"
                      strokeWidth={1.5}
                    />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="搜群名、同事或消息..."
                      className="w-full bg-transparent text-[12px] text-ink-strong dark:text-chalk-ink placeholder:text-ink-muted/70 dark:placeholder:text-muted-pewter/70 focus:outline-none"
                    />
                    {searchQuery ? (
                      <button
                        type="button"
                        onClick={() => setSearchQuery('')}
                        className="text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink cursor-pointer"
                      >
                        <X className="w-3 h-3" strokeWidth={1.5} />
                      </button>
                    ) : null}
                  </label>
                </div>

                {directOcMatch ? (
                  <div className="px-1 mb-1.5">
                    <Link
                      to={`/session/${encodeURIComponent(`lark:${directOcMatch}`)}`}
                      onClick={() => {
                        setSearchQuery('');
                        onCloseMobile();
                      }}
                      className="h-8 px-2.5 rounded-md bg-mint-ink/12 dark:bg-calibrated-mint/14 hover:bg-mint-ink/20 dark:hover:bg-calibrated-mint/22 border border-mint-ink/30 dark:border-calibrated-mint/30 font-mono text-[11px] text-mint-ink dark:text-calibrated-mint flex items-center justify-between gap-1.5 transition-colors"
                    >
                      <span className="truncate">拉取并打开 {directOcMatch}</span>
                      <span className="shrink-0">直达</span>
                    </Link>
                  </div>
                ) : null}

                {displayedRecent.length === 0 ? (
                  <p className="px-2 py-1.5 text-[11px] text-ink-muted/80 dark:text-muted-pewter/80">
                    近 10 天暂无 @我 或本人参与的会话
                  </p>
                ) : (
                  <nav className="flex flex-col gap-0.5 text-[12.5px]">
                    {displayedRecent.map((session) => renderSessionRow(session, false))}
                  </nav>
                )}

                {!searchQuery.trim() && sortedRecent.length > 8 ? (
                  <button
                    type="button"
                    onClick={() => setShowAllRecent((prev) => !prev)}
                    className="mt-1 px-2 py-1 w-full flex items-center gap-1 font-mono text-[11px] text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink transition-colors cursor-pointer"
                  >
                    {showAllRecent ? (
                      <>
                        <ChevronDown className="w-3 h-3" strokeWidth={1.5} />
                        <span>收起列表</span>
                      </>
                    ) : (
                      <>
                        <ChevronRight className="w-3 h-3" strokeWidth={1.5} />
                        <span>展开其余 {sortedRecent.length - 8} 个近期会话</span>
                      </>
                    )}
                  </button>
                ) : null}
              </div>

              {filteredMore.length > 0 ? (
                <div className="pt-1 border-t border-hairline-light/70 dark:border-white/6 flex flex-col gap-1">
                  <button
                    type="button"
                    onClick={() => setMoreExpanded((prev) => !prev)}
                    className="px-2 py-1 rounded-md hover:bg-paper-hover/60 dark:hover:bg-graphite-hover/60 flex items-center justify-between font-mono text-[11px] text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink transition-colors cursor-pointer"
                  >
                    <span className="inline-flex items-center gap-1 min-w-0">
                      {isMoreOpen ? (
                        <ChevronDown className="w-3 h-3 shrink-0" strokeWidth={1.5} />
                      ) : (
                        <ChevronRight className="w-3 h-3 shrink-0" strokeWidth={1.5} />
                      )}
                      <span className="truncate">
                        More · 通知号与旁观群 ({filteredMore.length})
                      </span>
                    </span>
                  </button>

                  {isMoreOpen ? (
                    <div className="flex flex-col gap-1 pt-0.5">
                      {onCleanupSessions ? (
                        <div className="px-1.5 pb-1">
                          <button
                            type="button"
                            onClick={() => onCleanupSessions('more_all')}
                            className="w-full h-7 px-2.5 rounded-md bg-paper-pill dark:bg-slate-pill hover:bg-vermilion-ink/10 dark:hover:bg-muted-vermilion/15 border border-hairline-light dark:border-white/8 hover:border-vermilion-ink/30 dark:hover:border-muted-vermilion/30 font-mono text-[11px] text-ink-muted dark:text-muted-pewter hover:text-vermilion-ink dark:hover:text-muted-vermilion inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3 shrink-0" strokeWidth={1.5} />
                            <span>一键清理全部 ({filteredMore.length})</span>
                          </button>
                        </div>
                      ) : null}

                      <nav className="flex flex-col gap-0.5 text-[12px]">
                        {filteredMore.map((session) => renderSessionRow(session, true))}
                      </nav>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="p-2.5 border-t border-hairline-light dark:border-white/7 flex flex-col gap-2 shrink-0">
          <Link
            to="/settings"
            onClick={onCloseMobile}
            className={navItemClass(isSettingsActive)}
          >
            <span className="flex items-center gap-2.5">
              <SlidersHorizontal className="w-4 h-4 shrink-0" strokeWidth={1.5} />
              <span>{UI_COPY.nav.settings}</span>
            </span>
          </Link>

          <div className="px-2.5 py-1 flex items-center justify-between font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
            <span className="flex items-center gap-1.5">
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  isOnline
                    ? 'bg-mint-ink dark:bg-calibrated-mint'
                    : 'bg-amber-ink dark:bg-safety-amber'
                }`}
              />
              <span>{isOnline ? '守护在线' : '离线预览'}</span>
            </span>
            {onOpenCommandPalette ? (
              <button
                type="button"
                onClick={onOpenCommandPalette}
                title="打开全局命令与会话速跳面板 (Cmd+K)"
                className="px-1.5 py-0.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 hover:text-ink-strong dark:hover:text-chalk-ink transition-colors cursor-pointer"
              >
                Cmd+K
              </button>
            ) : (
              <span>/</span>
            )}
          </div>
        </div>
      </aside>
    </>
  );
};

export default SidebarRail;
