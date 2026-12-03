import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Bug,
  Command,
  Hash,
  MessageSquare,
  Mic,
  RefreshCw,
  Search,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type { AutonomyTier, TrackedSession } from '../types';
import { matchesSearchWithPinyin } from '../utils/pinyinMatch';

export interface CommandPaletteModalProps {
  readonly isOpen: boolean;
  readonly pinnedSessions: readonly TrackedSession[];
  readonly recentSessions: readonly TrackedSession[];
  readonly moreSessions: readonly TrackedSession[];
  readonly onClose: () => void;
  readonly onSyncFeishu: () => void;
  readonly onCleanupMore: () => void;
  readonly onCleanupStaleClues: () => void;
  readonly onChangeGlobalTier: (tier: AutonomyTier) => void;
}

interface PaletteEntry {
  readonly id: string;
  readonly group: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly badgeTone?: 'mint' | 'amber' | 'neutral';
  readonly icon: 'sparkle' | 'terminal' | 'mic' | 'settings' | 'sync' | 'trash' | 'shield' | 'dm' | 'group' | 'soc';
  readonly run: () => void;
}

export const CommandPaletteModal: React.FC<CommandPaletteModalProps> = ({
  isOpen,
  pinnedSessions,
  recentSessions,
  moreSessions,
  onClose,
  onSyncFeishu,
  onCleanupMore,
  onCleanupStaleClues,
  onChangeGlobalTier,
}) => {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setQuery('');
    setActiveIdx(0);
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 20);
    return () => window.clearTimeout(timer);
  }, [isOpen]);

  const allEntries = useMemo<readonly PaletteEntry[]>(() => {
    const entries: PaletteEntry[] = [
      {
        id: 'nav_chief',
        group: '工作区跳转',
        title: '分身主页',
        subtitle: '查看待拍板线索与实时态势对话',
        icon: 'sparkle',
        run: () => navigate('/'),
      },
      {
        id: 'nav_partner',
        group: '工作区跳转',
        title: '研发搭档',
        subtitle: '只读查源码根因或拉独立 Git Worktree 改代码',
        icon: 'terminal',
        run: () => navigate('/partner'),
      },
      {
        id: 'nav_meeting',
        group: '工作区跳转',
        title: '会议参谋',
        subtitle: '会前简报、会中 HUD 耳语与散会待办对账',
        icon: 'mic',
        run: () => navigate('/meeting'),
      },
      {
        id: 'nav_settings',
        group: '工作区跳转',
        title: '设置与自主权规则',
        subtitle: '管理模型路由、离席开关与已学习规则',
        icon: 'settings',
        run: () => navigate('/settings'),
      },
      {
        id: 'act_sync',
        group: '快捷指令',
        title: '立即同步飞书消息',
        subtitle: '主动拉取最新飞书私聊、群 @我 与图片消息',
        icon: 'sync',
        run: () => onSyncFeishu(),
      },
      {
        id: 'act_clean_more',
        group: '快捷指令',
        title: '一键清理全部 More 低优/超10天会话',
        subtitle: '归档静默未 @我 或超过 10 天的历史群聊',
        icon: 'trash',
        run: () => onCleanupMore(),
      },
      {
        id: 'act_clean_clues',
        group: '快捷指令',
        title: '清理过期旧线索',
        subtitle: '批量结清历史积压旧草稿，保持收件箱清零',
        icon: 'trash',
        run: () => onCleanupStaleClues(),
      },
      {
        id: 'tier_default',
        group: '全局托管档位',
        title: '全局档位切换为：拟稿待审 (default)',
        subtitle: '分身预先起草回复，经你点「发出」后再发送',
        icon: 'shield',
        run: () => onChangeGlobalTier('default'),
      },
      {
        id: 'tier_auto',
        group: '全局托管档位',
        title: '全局档位切换为：托管 auto (60s 可撤回)',
        subtitle: '常规消息倒计时 60 秒自动代发，硬红线依旧拦住问你',
        badge: 'AUTO',
        badgeTone: 'mint',
        icon: 'shield',
        run: () => onChangeGlobalTier('auto'),
      },
      {
        id: 'tier_strict',
        group: '全局托管档位',
        title: '全局档位切换为：严管 (strict)',
        subtitle: '仅提醒与摘要，绝不自动代发任何消息',
        icon: 'shield',
        run: () => onChangeGlobalTier('strict'),
      },
    ];

    const seenKeys = new Set<string>();
    const pushSession = (s: TrackedSession, groupLabel: string, fallbackBadge?: string) => {
      if (seenKeys.has(s.sessionKey)) return;
      seenKeys.add(s.sessionKey);
      const isSoc = s.sessionTag === 'soc_bug';
      entries.push({
        id: `sess_${s.sessionKey}`,
        group: groupLabel,
        title: s.title,
        subtitle: `${s.lastMessagePreview ? `${s.lastMessagePreview} · ` : ''}${s.sessionKey.replace(/^lark:/, '')}`,
        badge: isSoc
          ? 'SOC'
          : s.sessionTag === 'at_me'
            ? '@我'
            : s.badgeLabel || fallbackBadge,
        badgeTone: isSoc ? 'amber' : s.sessionTag === 'at_me' ? 'mint' : 'neutral',
        icon: isSoc ? 'soc' : s.chatType === 'p2p' ? 'dm' : 'group',
        run: () => navigate(`/session/${encodeURIComponent(s.sessionKey)}`),
      });
    };

    pinnedSessions.forEach((s) => pushSession(s, '重点盯防会话', '盯防'));
    recentSessions.forEach((s) => pushSession(s, '近 10 天与我相关'));
    moreSessions.forEach((s) => pushSession(s, 'More · 通知号与旁观群', 'More'));

    return entries;
  }, [
    moreSessions,
    navigate,
    onChangeGlobalTier,
    onCleanupMore,
    onCleanupStaleClues,
    onSyncFeishu,
    pinnedSessions,
    recentSessions,
  ]);

  const filtered = useMemo(() => {
    const rawTrimmed = query.trim();
    const q = rawTrimmed.toLowerCase();
    if (!q) return allEntries.slice(0, 18);
    const matches = allEntries
      .filter(
        (item) =>
          matchesSearchWithPinyin(item.title, rawTrimmed) ||
          (item.subtitle ?? '').toLowerCase().includes(q) ||
          item.group.toLowerCase().includes(q),
      )
      .slice(0, 24);

    const ocMatch = rawTrimmed.match(/^(?:lark:)?(oc_[A-Za-z0-9]{8,64})$/);
    if (ocMatch?.[1]) {
      const ocId = ocMatch[1];
      const directEntry: PaletteEntry = {
        id: `direct_oc_${ocId}`,
        group: '按飞书会话 ID 实时同步直达',
        title: `实时拉取并打开飞书会话 ${ocId}`,
        subtitle: '调用 lark-cli 即时解析群标题并回填最近 20 条消息上下文',
        badge: '直达',
        badgeTone: 'mint',
        icon: 'sync',
        run: () => navigate(`/session/${encodeURIComponent(`lark:${ocId}`)}`),
      };
      return [directEntry, ...matches];
    }

    return matches;
  }, [allEntries, navigate, query]);

  useEffect(() => {
    if (activeIdx >= filtered.length) {
      setActiveIdx(0);
    }
  }, [activeIdx, filtered.length]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIdx((prev) => (filtered.length > 0 ? (prev + 1) % filtered.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIdx((prev) =>
          filtered.length > 0 ? (prev <= 0 ? filtered.length - 1 : prev - 1) : 0,
        );
      } else if (e.key === 'Enter' && filtered[activeIdx]) {
        e.preventDefault();
        const chosen = filtered[activeIdx]!;
        onClose();
        chosen.run();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [activeIdx, filtered, isOpen, onClose]);

  if (!isOpen) return null;

  const renderIcon = (kind: PaletteEntry['icon']) => {
    const cls = 'w-4 h-4 shrink-0';
    switch (kind) {
      case 'sparkle':
        return <Sparkles className={`${cls} text-mint-ink dark:text-calibrated-mint`} strokeWidth={1.5} />;
      case 'terminal':
        return <Terminal className={cls} strokeWidth={1.5} />;
      case 'mic':
        return <Mic className={cls} strokeWidth={1.5} />;
      case 'settings':
        return <SlidersHorizontal className={cls} strokeWidth={1.5} />;
      case 'sync':
        return <RefreshCw className={`${cls} text-mint-ink dark:text-calibrated-mint`} strokeWidth={1.5} />;
      case 'trash':
        return <Trash2 className={`${cls} text-vermilion-ink dark:text-muted-vermilion`} strokeWidth={1.5} />;
      case 'shield':
        return <Shield className={cls} strokeWidth={1.5} />;
      case 'soc':
        return <Bug className={`${cls} text-amber-ink dark:text-safety-amber`} strokeWidth={1.5} />;
      case 'dm':
        return <MessageSquare className={cls} strokeWidth={1.5} />;
      default:
        return <Hash className={cls} strokeWidth={1.5} />;
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={onClose}
      className="fixed inset-0 z-50 bg-ink-strong/45 dark:bg-obsidian-canvas/80 backdrop-blur-sm flex items-start justify-center pt-[12vh] px-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl rounded-2xl bg-paper-pill dark:bg-frosted-carbon border border-hairline-light dark:border-white/10 composer-pill-surface overflow-hidden msg-enter"
      >
        <div className="h-12 px-4 border-b border-hairline-light dark:border-white/8 flex items-center gap-2.5">
          <Search className="w-4 h-4 text-mint-ink dark:text-calibrated-mint shrink-0" strokeWidth={1.5} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            placeholder="搜飞书同事、群聊（含 More）、SOC 工单或输入快捷指令..."
            className="flex-1 bg-transparent text-[14px] text-ink-strong dark:text-chalk-ink placeholder:text-ink-muted/75 dark:placeholder:text-muted-pewter/75 focus:outline-none"
          />
          <span className="font-mono text-[10.5px] px-1.5 py-0.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/8 text-ink-muted dark:text-muted-pewter">
            ESC
          </span>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink cursor-pointer"
          >
            <X className="w-4 h-4" strokeWidth={1.5} />
          </button>
        </div>

        <div className="max-h-96 overflow-y-auto py-1.5">
          {filtered.length === 0 ? (
            <p className="py-8 text-center text-[13px] text-ink-muted dark:text-muted-pewter">
              没有匹配的会话或指令
            </p>
          ) : (
            filtered.map((item, idx) => {
              const prevGroup = idx > 0 ? filtered[idx - 1]?.group : '';
              const showGroupHeader = item.group !== prevGroup;
              const isSelected = idx === activeIdx;

              return (
                <React.Fragment key={item.id}>
                  {showGroupHeader ? (
                    <div className="px-4 pt-2 pb-1 font-mono text-[10px] uppercase tracking-wider text-ink-muted dark:text-muted-pewter">
                      {item.group}
                    </div>
                  ) : null}
                  <button
                    type="button"
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => {
                      onClose();
                      item.run();
                    }}
                    className={`w-full px-4 py-2 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-paper-hover dark:bg-graphite-hover text-ink-strong dark:text-chalk-ink'
                        : 'text-ink-body dark:text-on-surface hover:bg-paper-hover/60 dark:hover:bg-graphite-hover/60'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      {renderIcon(item.icon)}
                      <div className="flex flex-col min-w-0">
                        <span className="text-[13px] font-medium truncate">{item.title}</span>
                        {item.subtitle ? (
                          <span className="text-[11.5px] text-ink-muted dark:text-muted-pewter truncate">
                            {item.subtitle}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {item.badge ? (
                      <span
                        className={`font-mono text-[10.5px] px-1.5 py-0.5 rounded shrink-0 border ${
                          item.badgeTone === 'mint'
                            ? 'bg-mint-ink/12 dark:bg-calibrated-mint/14 border-mint-ink/25 dark:border-calibrated-mint/25 text-mint-ink dark:text-calibrated-mint'
                            : item.badgeTone === 'amber'
                              ? 'bg-amber-ink/12 dark:bg-safety-amber/15 border-amber-ink/30 dark:border-safety-amber/30 text-amber-ink dark:text-safety-amber'
                              : 'bg-paper-well dark:bg-slate-pill border-hairline-light dark:border-white/8 text-ink-muted dark:text-muted-pewter'
                        }`}
                      >
                        {item.badge}
                      </span>
                    ) : null}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div className="px-4 py-2 border-t border-hairline-light dark:border-white/8 bg-paper-well/60 dark:bg-surface-lowest/60 flex items-center justify-between font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter">
          <span className="inline-flex items-center gap-1.5">
            <Command className="w-3 h-3" strokeWidth={1.5} />
            <span>全局命令面板 (Cmd+K)</span>
          </span>
          <span>↑↓ 选择 · Enter 执行</span>
        </div>
      </div>
    </div>
  );
};

export default CommandPaletteModal;
