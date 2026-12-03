import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  HashRouter,
  Link,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from 'react-router-dom';
import { Command, Menu, PanelRight, ShieldCheck } from 'lucide-react';
import { CommandPaletteModal } from './components/CommandPaletteModal';
import { SidebarRail } from './components/SidebarRail';
import { UI_COPY } from './data/mockData';
import { useMacBridge } from './hooks/useMacBridge';
import { useTwinWorkspace } from './hooks/useTwinWorkspace';
import { ChiefHomePage } from './pages/ChiefHomePage';
import { PartnerWorkspacePage } from './pages/PartnerWorkspacePage';
import { SessionTrackingPage } from './pages/SessionTrackingPage';
import { SettingsPage } from './pages/SettingsPage';

export interface AppProps {
  readonly className?: string;
}

const INSPECTOR_STORAGE_KEY = 'aiu-spy:inspector-open';

function readInitialInspectorOpen(): boolean {
  try {
    return window.localStorage.getItem(INSPECTOR_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

const AppShell: React.FC<AppProps> = ({ className = '' }) => {
  const { isMacEmbedded } = useMacBridge();
  const navigate = useNavigate();
  const location = useLocation();
  const workspace = useTwinWorkspace();

  const [mobileRailOpen, setMobileRailOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Q7: Chief Home ("/") starts with right inspector collapsed (false) for a calm, focused reading column
  const [chiefInspectorOpen, setChiefInspectorOpen] = useState<boolean>(false);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(readInitialInspectorOpen);
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState<boolean>(false);

  const isChiefRoute = location.pathname === '/';
  const activeInspectorOpen = isChiefRoute ? chiefInspectorOpen : inspectorOpen;

  const toggleChiefInspector = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth < 1024) {
      setMobileInspectorOpen((prev) => !prev);
      return;
    }
    setChiefInspectorOpen((prev) => !prev);
  }, []);

  const closeChiefInspector = useCallback(() => {
    setMobileInspectorOpen(false);
    setChiefInspectorOpen(false);
  }, []);

  const ensureChiefInspectorVisible = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth < 1024) {
      setMobileInspectorOpen(true);
      return;
    }
    setChiefInspectorOpen(true);
  }, []);

  const toggleInspector = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth < 1024) {
      setMobileInspectorOpen((prev) => !prev);
      return;
    }
    setInspectorOpen((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(INSPECTOR_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  const toggleCurrentRouteInspector = useCallback(() => {
    if (location.pathname === '/') {
      toggleChiefInspector();
    } else {
      toggleInspector();
    }
  }, [location.pathname, toggleChiefInspector, toggleInspector]);

  useEffect(() => {
    const handleGlobalShortcuts = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;

      if (!e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((prev) => !prev);
      } else if (!e.shiftKey && e.key === ',') {
        e.preventDefault();
        navigate('/settings');
      } else if (
        (e.shiftKey && e.key.toLowerCase() === 'i') ||
        (!e.shiftKey && e.key === ']')
      ) {
        e.preventDefault();
        toggleCurrentRouteInspector();
      }
    };
    window.addEventListener('keydown', handleGlobalShortcuts);
    return () => window.removeEventListener('keydown', handleGlobalShortcuts);
  }, [navigate, toggleCurrentRouteInspector]);

  const workbenchBreadcrumb = useMemo(() => {
    const p = location.pathname;
    if (p.startsWith('/session/')) {
      return { primary: 'SESSION_WORKBENCH', secondary: null };
    }
    if (p === '/partner') {
      return { primary: 'PARTNER_WORKBENCH', secondary: 'DEV_WORKTREE' };
    }
    if (p === '/meeting') {
      return { primary: 'PARTNER_WORKBENCH', secondary: 'MEETING_HUD' };
    }
    if (p === '/settings') {
      return { primary: 'SYSTEM_POLICY', secondary: 'RUNTIME_CONFIG' };
    }
    return { primary: 'CHIEF_WORKBENCH', secondary: 'SITUATIONAL_CORE' };
  }, [location.pathname]);

  const isSettingsRoute = location.pathname === '/settings';
  const probeLatency = workspace.data.epistemicStats?.l0ProbeLatencyMs;

  return (
    <div
      className={`h-screen w-screen overflow-hidden flex flex-col bg-paper-canvas dark:bg-obsidian-canvas text-ink-strong dark:text-chalk-ink ${className}`}
    >
      {/* Top 32px macOS Native Window Titlebar / Status Strip */}
      <header className="h-8 shrink-0 px-3 bg-paper-rail/95 dark:bg-obsidian-canvas border-b border-hairline-light dark:border-white/7 flex items-center justify-between gap-3 select-none z-30">
        <div className="mac-titlebar-leading flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={() => setMobileRailOpen((prev) => !prev)}
            aria-label="打开工作区导航"
            className="md:hidden p-1 rounded bg-paper-hover dark:bg-graphite-hover text-ink-strong dark:text-chalk-ink cursor-pointer shrink-0"
          >
            <Menu className="w-3.5 h-3.5" strokeWidth={1.5} />
          </button>

          {!isMacEmbedded ? (
            <span
              aria-hidden="true"
              className="hidden sm:inline-flex items-center gap-1.5 pr-1 shrink-0"
            >
              <span className="w-2.5 h-2.5 rounded-full bg-vermilion-ink/75 dark:bg-muted-vermilion/80" />
              <span className="w-2.5 h-2.5 rounded-full bg-amber-ink/75 dark:bg-safety-amber/80" />
              <span className="w-2.5 h-2.5 rounded-full bg-mint-ink/75 dark:bg-calibrated-mint/80" />
            </span>
          ) : null}

          <div className="flex items-center gap-1.5 font-mono text-[11px] min-w-0">
            <Link
              to="/"
              className="inline-flex items-center gap-1 font-semibold text-ink-strong dark:text-chalk-ink hover:text-mint-ink dark:hover:text-calibrated-mint transition-colors shrink-0"
            >
              <ShieldCheck
                className="w-3.5 h-3.5 text-mint-ink dark:text-calibrated-mint"
                strokeWidth={1.5}
              />
              <span>{UI_COPY.appBrand}</span>
            </Link>
            <span className="text-ink-muted/60 dark:text-muted-pewter/60">/</span>
            <span className="text-ink-muted dark:text-muted-pewter truncate">
              {workbenchBreadcrumb.primary}
            </span>
            {workbenchBreadcrumb.secondary ? (
              <>
                <span className="hidden sm:inline text-ink-muted/60 dark:text-muted-pewter/60">
                  /
                </span>
                <span className="hidden sm:inline text-mint-ink dark:text-calibrated-mint truncate">
                  {workbenchBreadcrumb.secondary}
                </span>
              </>
            ) : null}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <div className="h-5 px-2.5 rounded-full bg-mint-ink/10 dark:bg-calibrated-mint/10 border border-mint-ink/25 dark:border-calibrated-mint/25 inline-flex items-center gap-1.5 font-mono text-[10.5px] text-mint-ink dark:text-calibrated-mint">
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                workspace.isOnline
                  ? 'bg-mint-ink dark:bg-calibrated-mint animate-pulse'
                  : 'bg-amber-ink dark:bg-safety-amber'
              }`}
            />
            <span className="hidden md:inline">
              {workspace.isOnline
                ? '守护在线 · 活知识 L0 零消耗运行中'
                : '离线预览 · 活知识 L0 待命'}
            </span>
            <span className="md:hidden">L0 零消耗运行中</span>
            {probeLatency ? (
              <span className="hidden lg:inline text-ink-muted dark:text-muted-pewter">
                {probeLatency}ms
              </span>
            ) : null}
          </div>

          {!isSettingsRoute ? (
            <button
              type="button"
              onClick={toggleCurrentRouteInspector}
              title="切换右侧检视器面板 (⌘] / ⌘⇧I)"
              className={`h-5 px-2 rounded border font-mono text-[10.5px] inline-flex items-center gap-1 transition-colors cursor-pointer ${
                activeInspectorOpen
                  ? 'bg-paper-pill dark:bg-slate-pill border-mint-ink/30 dark:border-calibrated-mint/30 text-mint-ink dark:text-calibrated-mint'
                  : 'bg-paper-hover dark:bg-graphite-hover border-hairline-light dark:border-white/8 text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink'
              }`}
            >
              <PanelRight className="w-3 h-3" strokeWidth={1.5} />
              <span className="hidden sm:inline">⌘]</span>
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            title="打开全局态势命令集 (⌘K)"
            className="h-5 px-2 rounded bg-paper-hover dark:bg-graphite-hover hover:bg-paper-pill dark:hover:bg-slate-pill border border-hairline-light dark:border-white/8 font-mono text-[10.5px] text-ink-strong dark:text-chalk-ink inline-flex items-center gap-1 transition-colors cursor-pointer"
          >
            <Command className="w-2.5 h-2.5 text-ink-muted dark:text-muted-pewter" strokeWidth={1.5} />
            <span>⌘K</span>
            <span className="hidden sm:inline text-ink-muted dark:text-muted-pewter">指令集</span>
          </button>
        </div>
      </header>

      {/* Main 100vh Workspace Body Below Titlebar */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        <SidebarRail
          twinName={workspace.data.twinName}
          avatarUrl={workspace.data.avatarUrl}
          invertAvatarForTwin={workspace.data.invertAvatarForTwin}
          needsYouCount={workspace.data.counts.needsYou}
          pinnedSessions={workspace.data.pinnedSessions}
          recentFeishuSessions={workspace.data.recentFeishuSessions}
          moreFeishuSessions={workspace.data.moreFeishuSessions}
          isOnline={workspace.isOnline}
          isMobileOpen={mobileRailOpen}
          onCloseMobile={() => setMobileRailOpen(false)}
          onUnpinSession={(key, title, chatType) => {
            void workspace.togglePinSession(key, false, title, chatType);
          }}
          onClearAllPinned={() => {
            void workspace.clearAllPinnedSessions();
          }}
          onCleanupSessions={(mode, sessionKeys) => {
            void workspace.cleanupSessions(mode, sessionKeys);
          }}
          onOpenCommandPalette={() => setPaletteOpen(true)}
        />

        <main className="flex-1 min-w-0 h-full overflow-hidden flex relative">
          <Routes>
            <Route
              path="/"
              element={
                <ChiefHomePage
                  workspace={workspace}
                  inspectorOpen={chiefInspectorOpen}
                  mobileInspectorOpen={mobileInspectorOpen}
                  onToggleInspector={toggleChiefInspector}
                  onEnsureInspectorOpen={ensureChiefInspectorVisible}
                  onCloseInspector={closeChiefInspector}
                  onCloseMobileInspector={() => setMobileInspectorOpen(false)}
                />
              }
            />
            <Route
              path="/partner"
              element={
                <PartnerWorkspacePage
                  mode="dev"
                  workspace={workspace}
                  inspectorOpen={inspectorOpen}
                  mobileInspectorOpen={mobileInspectorOpen}
                  onToggleInspector={toggleInspector}
                  onCloseMobileInspector={() => setMobileInspectorOpen(false)}
                />
              }
            />
            <Route
              path="/meeting"
              element={
                <PartnerWorkspacePage
                  mode="meeting"
                  workspace={workspace}
                  inspectorOpen={inspectorOpen}
                  mobileInspectorOpen={mobileInspectorOpen}
                  onToggleInspector={toggleInspector}
                  onCloseMobileInspector={() => setMobileInspectorOpen(false)}
                />
              }
            />
            <Route
              path="/session/:sessionKey"
              element={
                <SessionTrackingPage
                  workspace={workspace}
                  inspectorOpen={inspectorOpen}
                  mobileInspectorOpen={mobileInspectorOpen}
                  onToggleInspector={toggleInspector}
                  onCloseMobileInspector={() => setMobileInspectorOpen(false)}
                />
              }
            />
            <Route path="/settings" element={<SettingsPage workspace={workspace} />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </main>
      </div>

      <CommandPaletteModal
        isOpen={paletteOpen}
        pinnedSessions={workspace.data.pinnedSessions}
        recentSessions={workspace.data.recentFeishuSessions ?? []}
        moreSessions={workspace.data.moreFeishuSessions ?? []}
        onClose={() => setPaletteOpen(false)}
        onSyncFeishu={() => {
          void workspace.syncFeishuNow();
        }}
        onCleanupMore={() => {
          void workspace.cleanupSessions('more_all');
        }}
        onCleanupStaleClues={() => {
          void workspace.cleanupSessions('stale_clues');
        }}
        onChangeGlobalTier={(tier) => {
          void workspace.updateSettings({ globalInitialTier: tier });
        }}
      />
    </div>
  );
};

export const App: React.FC<AppProps> = (props) => {
  return (
    <HashRouter>
      <AppShell {...props} />
    </HashRouter>
  );
};

export default App;
