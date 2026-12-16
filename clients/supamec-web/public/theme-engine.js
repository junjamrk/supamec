/* SupaMec Workbench Theme Engine (VS Code IWorkbenchThemeService-inspired)
 * - Declarative VS Code color-theme JSON token model (uiTheme: vs | vs-dark | hc-black | hc-light)
 * - Instant 0ms live preview on ↑/↓ & hover + Esc rollback
 * - window.autoDetectColorScheme + preferredLightColorTheme / preferredDarkColorTheme
 * - workbench.colorCustomizations live token overrides
 * - JSONC-tolerant VS Code *-color-theme.json importer & exporter
 */

const SETTINGS_STORAGE_KEY = 'supamec.workbench.themeSettings.v1'
const CUSTOM_THEMES_KEY = 'supamec.workbench.customThemes.v1'
const COLOR_CUSTOMIZATIONS_KEY = 'supamec.workbench.colorCustomizations.v1'

export const BUILTIN_THEMES = [
  {
    $schema: 'vscode://schemas/color-theme',
    id: 'supamec-ligne-claire',
    name: 'SupaMec 清线暖彩（默认）',
    subtitle: '巴黎 × 达喀尔 Ligne Claire 多色粉彩渐变',
    type: 'light',
    uiTheme: 'vs',
    builtin: true,
    colors: {
      'activityBar.background': '#ffe7da',
      'activityBar.foreground': '#18181b',
      'activityBar.border': 'rgba(24, 24, 27, 0.08)',
      'sideBar.background': '#fffaf5',
      'sideBar.foreground': '#18181b',
      'sideBar.border': '#e9e2d8',
      'editor.background': '#fffdf9',
      'editor.foreground': '#18181b',
      descriptionForeground: '#666a73',
      'editorWidget.background': '#ffffff',
      'editorWidget.border': '#e9e2d8',
      'input.background': '#ffffff',
      'list.hoverBackground': 'rgba(24, 24, 27, 0.04)',
      'list.activeSelectionBackground': '#fae9db',
      'button.background': '#e04f33',
      'button.foreground': '#ffffff',
      'badge.background': '#fdece8',
      'badge.foreground': '#e04f33',
      focusBorder: '#e04f33',
      'testing.iconPassed': '#0f766e',
      'editorWarning.foreground': '#b45309',
      'editorError.foreground': '#dc2626',
      'terminal.background': '#17161d',
      'terminal.foreground': '#ececf1',
      'supamec.railGradient': 'linear-gradient(180deg, #ffe7da 0%, #fde4de 28%, #f6efe6 56%, #ddf3ee 82%, #dae7f8 100%)',
      'supamec.sidebarGradient': 'linear-gradient(180deg, #fff2e8 0%, #fffaf5 22%, #faf8f5 72%, #f4f8f7 100%)',
      'supamec.stageGradient': 'linear-gradient(180deg, #fffdf9 0%, #fffaf3 100%)',
      'supamec.heroGradient': 'linear-gradient(135deg, #fff1e6 0%, #fff9f3 50%, #e6f7f3 100%)',
      'supamec.heroActiveGradient': 'linear-gradient(135deg, #ffe8db 0%, #fff6ee 48%, #dff4ef 100%)',
      'supamec.hudGradient': 'linear-gradient(90deg, #fff3ea 0%, #fff9f3 48%, #eaf8f5 100%)',
      'supamec.surface2': '#f7f3ec',
      'supamec.surface3': '#efe6da',
      'supamec.pinnedBg': '#fff6ee',
      'supamec.humanBubble': '#e6faf6',
      'supamec.neutralBubble': '#f6ede2',
      'supamec.paperBg': '#fff8f0',
      'supamec.warnSoft': '#fef6e0',
      'supamec.dangerSoft': '#fee2e2',
      'supamec.previewStops': ['#ffe7da', '#fffaf5', '#fffdf9', '#e04f33', '#14b8a6'],
    },
  },
  {
    $schema: 'vscode://schemas/color-theme',
    id: 'github-light-default',
    name: 'GitHub Light Default',
    subtitle: '极简冷白工程工作台 · Primer 蓝与清爽灰阶',
    type: 'light',
    uiTheme: 'vs',
    builtin: true,
    colors: {
      'activityBar.background': '#eaeef2',
      'activityBar.foreground': '#1f2328',
      'activityBar.border': '#d0d7de',
      'sideBar.background': '#f6f8fa',
      'sideBar.foreground': '#1f2328',
      'sideBar.border': '#d0d7de',
      'editor.background': '#ffffff',
      'editor.foreground': '#1f2328',
      descriptionForeground: '#59636e',
      'editorWidget.background': '#ffffff',
      'editorWidget.border': '#d0d7de',
      'input.background': '#ffffff',
      'list.hoverBackground': 'rgba(31, 35, 40, 0.045)',
      'list.activeSelectionBackground': '#ddf4ff',
      'button.background': '#0969da',
      'button.foreground': '#ffffff',
      'badge.background': '#ddf4ff',
      'badge.foreground': '#0969da',
      focusBorder: '#0969da',
      'testing.iconPassed': '#1a7f37',
      'editorWarning.foreground': '#9a6700',
      'editorError.foreground': '#d1242f',
      'terminal.background': '#24292f',
      'terminal.foreground': '#f6f8fa',
      'supamec.railGradient': 'linear-gradient(180deg, #e8eff8 0%, #eef2f6 48%, #e6f4ef 100%)',
      'supamec.sidebarGradient': 'linear-gradient(180deg, #f3f6fa 0%, #f6f8fa 100%)',
      'supamec.stageGradient': 'linear-gradient(180deg, #ffffff 0%, #fafbfc 100%)',
      'supamec.heroGradient': 'linear-gradient(135deg, #eef7ff 0%, #ffffff 52%, #ecfdf3 100%)',
      'supamec.heroActiveGradient': 'linear-gradient(135deg, #ddf4ff 0%, #f5faff 50%, #dafbe1 100%)',
      'supamec.hudGradient': 'linear-gradient(90deg, #f0f7ff 0%, #f8fafc 50%, #edfdf4 100%)',
      'supamec.surface2': '#f6f8fa',
      'supamec.surface3': '#eaeef2',
      'supamec.pinnedBg': '#f0f7ff',
      'supamec.humanBubble': '#dafbe1',
      'supamec.neutralBubble': '#f6f8fa',
      'supamec.paperBg': '#f6f8fa',
      'supamec.warnSoft': '#fff8c5',
      'supamec.dangerSoft': '#ffebe9',
      'supamec.previewStops': ['#e8eff8', '#f6f8fa', '#ffffff', '#0969da', '#1a7f37'],
    },
  },
  {
    $schema: 'vscode://schemas/color-theme',
    id: 'solarized-light',
    name: 'Solarized Light',
    subtitle: '经典护眼羊皮纸阅读配色 · 低蓝光长时专注',
    type: 'light',
    uiTheme: 'vs',
    builtin: true,
    colors: {
      'activityBar.background': '#e4ddc7',
      'activityBar.foreground': '#073642',
      'activityBar.border': '#d6ceb5',
      'sideBar.background': '#eee8d5',
      'sideBar.foreground': '#073642',
      'sideBar.border': '#dcd5be',
      'editor.background': '#fdf6e3',
      'editor.foreground': '#073642',
      descriptionForeground: '#586e75',
      'editorWidget.background': '#fffbf0',
      'editorWidget.border': '#dcd5be',
      'input.background': '#fffdf5',
      'list.hoverBackground': 'rgba(7, 54, 66, 0.05)',
      'list.activeSelectionBackground': '#e6dfc8',
      'button.background': '#cb4b16',
      'button.foreground': '#ffffff',
      'badge.background': '#f5e6d3',
      'badge.foreground': '#cb4b16',
      focusBorder: '#268bd2',
      'testing.iconPassed': '#2aa198',
      'editorWarning.foreground': '#b58900',
      'editorError.foreground': '#dc322f',
      'terminal.background': '#002b36',
      'terminal.foreground': '#93a1a1',
      'supamec.railGradient': 'linear-gradient(180deg, #eadfc8 0%, #e5dec9 55%, #d9e5dc 100%)',
      'supamec.sidebarGradient': 'linear-gradient(180deg, #f1ead6 0%, #eee8d5 100%)',
      'supamec.stageGradient': 'linear-gradient(180deg, #fdf6e3 0%, #faf2dc 100%)',
      'supamec.heroGradient': 'linear-gradient(135deg, #f8ebd4 0%, #fdf6e3 52%, #e4f2ec 100%)',
      'supamec.heroActiveGradient': 'linear-gradient(135deg, #f4e2c3 0%, #fbf1d8 50%, #daede5 100%)',
      'supamec.hudGradient': 'linear-gradient(90deg, #f6ead4 0%, #fbf3df 50%, #e5f1eb 100%)',
      'supamec.surface2': '#f3ecd8',
      'supamec.surface3': '#e6dfc8',
      'supamec.pinnedBg': '#f6eed9',
      'supamec.humanBubble': '#e2f1ec',
      'supamec.neutralBubble': '#eee8d5',
      'supamec.paperBg': '#faf2dc',
      'supamec.warnSoft': '#f7efd2',
      'supamec.dangerSoft': '#fae1dc',
      'supamec.previewStops': ['#eadfc8', '#eee8d5', '#fdf6e3', '#cb4b16', '#2aa198'],
    },
  },
  {
    $schema: 'vscode://schemas/color-theme',
    id: 'rose-pine-dawn',
    name: 'Rosé Pine Dawn',
    subtitle: '晨曦松林玫瑰粉雾 · 温柔低反差美学',
    type: 'light',
    uiTheme: 'vs',
    builtin: true,
    colors: {
      'activityBar.background': '#f2e9e1',
      'activityBar.foreground': '#575279',
      'activityBar.border': '#dfdad9',
      'sideBar.background': '#faf4ed',
      'sideBar.foreground': '#575279',
      'sideBar.border': '#e4dfde',
      'editor.background': '#fffaf3',
      'editor.foreground': '#464261',
      descriptionForeground: '#797593',
      'editorWidget.background': '#ffffff',
      'editorWidget.border': '#e4dfde',
      'input.background': '#ffffff',
      'list.hoverBackground': 'rgba(87, 82, 121, 0.055)',
      'list.activeSelectionBackground': '#f2e9e1',
      'button.background': '#b4637a',
      'button.foreground': '#ffffff',
      'badge.background': '#fae8ec',
      'badge.foreground': '#b4637a',
      focusBorder: '#b4637a',
      'testing.iconPassed': '#286983',
      'editorWarning.foreground': '#ea9d34',
      'editorError.foreground': '#b4637a',
      'terminal.background': '#1f1d2e',
      'terminal.foreground': '#e0def4',
      'supamec.railGradient': 'linear-gradient(180deg, #f7e7e4 0%, #f2e9e1 48%, #e4edf0 100%)',
      'supamec.sidebarGradient': 'linear-gradient(180deg, #fbf1ec 0%, #faf4ed 100%)',
      'supamec.stageGradient': 'linear-gradient(180deg, #fffaf3 0%, #fdf6ee 100%)',
      'supamec.heroGradient': 'linear-gradient(135deg, #fbe9eb 0%, #fffaf3 50%, #e7f2f4 100%)',
      'supamec.heroActiveGradient': 'linear-gradient(135deg, #f7dde1 0%, #fdf4ec 50%, #dcecf0 100%)',
      'supamec.hudGradient': 'linear-gradient(90deg, #fbecee 0%, #fffaf3 50%, #e9f3f5 100%)',
      'supamec.surface2': '#f4ede8',
      'supamec.surface3': '#ebe3dd',
      'supamec.pinnedBg': '#f9eef0',
      'supamec.humanBubble': '#e5f1f3',
      'supamec.neutralBubble': '#f2e9e1',
      'supamec.paperBg': '#faf4ed',
      'supamec.warnSoft': '#fcf1df',
      'supamec.dangerSoft': '#fae5ea',
      'supamec.previewStops': ['#f7e7e4', '#faf4ed', '#fffaf3', '#b4637a', '#286983'],
    },
  },
  {
    $schema: 'vscode://schemas/color-theme',
    id: 'supamec-dakar-night',
    name: 'SupaMec 达喀尔夜航（默认深色）',
    subtitle: '夜航驾驶舱微光渐变 · 朱砂余烬与雷达薄荷',
    type: 'dark',
    uiTheme: 'vs-dark',
    builtin: true,
    colors: {
      'activityBar.background': '#19161b',
      'activityBar.foreground': '#f4f0ea',
      'activityBar.border': 'rgba(255, 255, 255, 0.08)',
      'sideBar.background': '#16181f',
      'sideBar.foreground': '#f4f0ea',
      'sideBar.border': '#272b36',
      'editor.background': '#111318',
      'editor.foreground': '#f4f0ea',
      descriptionForeground: '#9ba1b0',
      'editorWidget.background': '#1b1f28',
      'editorWidget.border': '#2a2f3c',
      'input.background': '#171a22',
      'list.hoverBackground': 'rgba(255, 255, 255, 0.055)',
      'list.activeSelectionBackground': '#252229',
      'button.background': '#ff6b4a',
      'button.foreground': '#ffffff',
      'badge.background': 'rgba(255, 107, 74, 0.18)',
      'badge.foreground': '#ff876b',
      focusBorder: '#ff6b4a',
      'testing.iconPassed': '#2dd4bf',
      'editorWarning.foreground': '#f59e0b',
      'editorError.foreground': '#f87171',
      'terminal.background': '#0c0d12',
      'terminal.foreground': '#ececf1',
      'supamec.railGradient': 'linear-gradient(180deg, #2a1a19 0%, #1f1b24 34%, #152325 70%, #161f2f 100%)',
      'supamec.sidebarGradient': 'linear-gradient(180deg, #1d191e 0%, #16181f 28%, #14171e 100%)',
      'supamec.stageGradient': 'linear-gradient(180deg, #12141a 0%, #0f1116 100%)',
      'supamec.heroGradient': 'linear-gradient(135deg, #2a1c1b 0%, #1b1f28 52%, #152828 100%)',
      'supamec.heroActiveGradient': 'linear-gradient(135deg, #34201e 0%, #1f232d 50%, #183130 100%)',
      'supamec.hudGradient': 'linear-gradient(90deg, #241a1a 0%, #171a22 50%, #142425 100%)',
      'supamec.surface2': '#212632',
      'supamec.surface3': '#2a303f',
      'supamec.pinnedBg': '#221e24',
      'supamec.humanBubble': 'rgba(45, 212, 191, 0.14)',
      'supamec.neutralBubble': '#1e222c',
      'supamec.paperBg': '#181b23',
      'supamec.warnSoft': 'rgba(245, 158, 11, 0.16)',
      'supamec.dangerSoft': 'rgba(248, 113, 113, 0.16)',
      'supamec.previewStops': ['#2a1a19', '#16181f', '#111318', '#ff6b4a', '#2dd4bf'],
    },
  },
  {
    $schema: 'vscode://schemas/color-theme',
    id: 'vscode-dark-modern',
    name: 'VS Code Dark Modern',
    subtitle: 'VS Code 官方默认现代深色 · #1F1F1F 与 #0078D4',
    type: 'dark',
    uiTheme: 'vs-dark',
    builtin: true,
    colors: {
      'activityBar.background': '#181818',
      'activityBar.foreground': '#d7d7d7',
      'activityBar.border': '#2b2b2b',
      'sideBar.background': '#181818',
      'sideBar.foreground': '#cccccc',
      'sideBar.border': '#2b2b2b',
      'editor.background': '#1f1f1f',
      'editor.foreground': '#e4e4e4',
      descriptionForeground: '#9d9d9d',
      'editorWidget.background': '#252526',
      'editorWidget.border': '#333333',
      'input.background': '#2b2b2b',
      'list.hoverBackground': '#2a2d2e',
      'list.activeSelectionBackground': '#04395e',
      'button.background': '#0078d4',
      'button.foreground': '#ffffff',
      'badge.background': 'rgba(0, 120, 212, 0.22)',
      'badge.foreground': '#4daafc',
      focusBorder: '#0078d4',
      'testing.iconPassed': '#4ec9b0',
      'editorWarning.foreground': '#cca700',
      'editorError.foreground': '#f14c4c',
      'terminal.background': '#181818',
      'terminal.foreground': '#cccccc',
      'supamec.railGradient': 'linear-gradient(180deg, #181818 0%, #1b1d21 100%)',
      'supamec.sidebarGradient': 'linear-gradient(180deg, #181818 0%, #1a1a1a 100%)',
      'supamec.stageGradient': 'linear-gradient(180deg, #1f1f1f 0%, #1c1c1c 100%)',
      'supamec.heroGradient': 'linear-gradient(135deg, #1d2a3a 0%, #242526 55%, #192b29 100%)',
      'supamec.heroActiveGradient': 'linear-gradient(135deg, #093658 0%, #252729 52%, #1b3330 100%)',
      'supamec.hudGradient': 'linear-gradient(90deg, #1c2734 0%, #222222 50%, #192927 100%)',
      'supamec.surface2': '#2a2d2e',
      'supamec.surface3': '#333638',
      'supamec.pinnedBg': '#24292f',
      'supamec.humanBubble': 'rgba(78, 201, 176, 0.15)',
      'supamec.neutralBubble': '#2a2d2e',
      'supamec.paperBg': '#242424',
      'supamec.warnSoft': 'rgba(204, 167, 0, 0.18)',
      'supamec.dangerSoft': 'rgba(241, 76, 76, 0.18)',
      'supamec.previewStops': ['#181818', '#181818', '#1f1f1f', '#0078d4', '#4ec9b0'],
    },
  },
  {
    $schema: 'vscode://schemas/color-theme',
    id: 'catppuccin-mocha',
    name: 'Catppuccin Mocha',
    subtitle: '社区高人气摩卡粉彩夜色 · Peach × Mauve × Teal',
    type: 'dark',
    uiTheme: 'vs-dark',
    builtin: true,
    colors: {
      'activityBar.background': '#11111b',
      'activityBar.foreground': '#cdd6f4',
      'activityBar.border': '#313244',
      'sideBar.background': '#181825',
      'sideBar.foreground': '#cdd6f4',
      'sideBar.border': '#313244',
      'editor.background': '#1e1e2e',
      'editor.foreground': '#cdd6f4',
      descriptionForeground: '#a6adc8',
      'editorWidget.background': '#26273a',
      'editorWidget.border': '#36384f',
      'input.background': '#181825',
      'list.hoverBackground': 'rgba(205, 214, 244, 0.06)',
      'list.activeSelectionBackground': '#313244',
      'button.background': '#cba6f7',
      'button.foreground': '#11111b',
      'badge.background': 'rgba(203, 166, 247, 0.18)',
      'badge.foreground': '#cba6f7',
      focusBorder: '#cba6f7',
      'testing.iconPassed': '#94e2d5',
      'editorWarning.foreground': '#f9e2af',
      'editorError.foreground': '#f38ba8',
      'terminal.background': '#11111b',
      'terminal.foreground': '#cdd6f4',
      'supamec.railGradient': 'linear-gradient(180deg, #1f1926 0%, #161624 45%, #142026 100%)',
      'supamec.sidebarGradient': 'linear-gradient(180deg, #1c192a 0%, #181825 100%)',
      'supamec.stageGradient': 'linear-gradient(180deg, #1e1e2e 0%, #1a1a28 100%)',
      'supamec.heroGradient': 'linear-gradient(135deg, #2b2238 0%, #242538 52%, #1c2d31 100%)',
      'supamec.heroActiveGradient': 'linear-gradient(135deg, #352846 0%, #2a2b40 50%, #20363a 100%)',
      'supamec.hudGradient': 'linear-gradient(90deg, #272034 0%, #202132 50%, #1b2b2f 100%)',
      'supamec.surface2': '#313244',
      'supamec.surface3': '#3b3d54',
      'supamec.pinnedBg': '#28283d',
      'supamec.humanBubble': 'rgba(148, 226, 213, 0.15)',
      'supamec.neutralBubble': '#292a3d',
      'supamec.paperBg': '#242537',
      'supamec.warnSoft': 'rgba(249, 226, 175, 0.16)',
      'supamec.dangerSoft': 'rgba(243, 139, 168, 0.18)',
      'supamec.previewStops': ['#1f1926', '#181825', '#1e1e2e', '#cba6f7', '#94e2d5'],
    },
  },
  {
    $schema: 'vscode://schemas/color-theme',
    id: 'tokyo-night',
    name: 'Tokyo Night',
    subtitle: '东京午夜深蓝霓虹 · 清透蓝青对比',
    type: 'dark',
    uiTheme: 'vs-dark',
    builtin: true,
    colors: {
      'activityBar.background': '#16161e',
      'activityBar.foreground': '#c0caf5',
      'activityBar.border': '#292e42',
      'sideBar.background': '#16161e',
      'sideBar.foreground': '#c0caf5',
      'sideBar.border': '#292e42',
      'editor.background': '#1a1b26',
      'editor.foreground': '#c8d3f5',
      descriptionForeground: '#7982a9',
      'editorWidget.background': '#222436',
      'editorWidget.border': '#2f3549',
      'input.background': '#16161e',
      'list.hoverBackground': '#232637',
      'list.activeSelectionBackground': '#283457',
      'button.background': '#7aa2f7',
      'button.foreground': '#15161e',
      'badge.background': 'rgba(122, 162, 247, 0.18)',
      'badge.foreground': '#7aa2f7',
      focusBorder: '#7aa2f7',
      'testing.iconPassed': '#73daca',
      'editorWarning.foreground': '#e0af68',
      'editorError.foreground': '#f7768e',
      'terminal.background': '#15161e',
      'terminal.foreground': '#c0caf5',
      'supamec.railGradient': 'linear-gradient(180deg, #191b29 0%, #16161e 50%, #152028 100%)',
      'supamec.sidebarGradient': 'linear-gradient(180deg, #181924 0%, #16161e 100%)',
      'supamec.stageGradient': 'linear-gradient(180deg, #1a1b26 0%, #171822 100%)',
      'supamec.heroGradient': 'linear-gradient(135deg, #202946 0%, #1f2233 52%, #192d34 100%)',
      'supamec.heroActiveGradient': 'linear-gradient(135deg, #27345a 0%, #24283b 50%, #1d363e 100%)',
      'supamec.hudGradient': 'linear-gradient(90deg, #1f2740 0%, #1c1e2c 50%, #182a31 100%)',
      'supamec.surface2': '#24283b',
      'supamec.surface3': '#2f3549',
      'supamec.pinnedBg': '#21263a',
      'supamec.humanBubble': 'rgba(115, 218, 202, 0.14)',
      'supamec.neutralBubble': '#24283b',
      'supamec.paperBg': '#1f2233',
      'supamec.warnSoft': 'rgba(224, 175, 104, 0.16)',
      'supamec.dangerSoft': 'rgba(247, 118, 142, 0.18)',
      'supamec.previewStops': ['#191b29', '#16161e', '#1a1b26', '#7aa2f7', '#73daca'],
    },
  },
  {
    $schema: 'vscode://schemas/color-theme',
    id: 'hc-midnight',
    name: 'High Contrast Dark',
    subtitle: 'VS Code 无障碍纯黑高对比度 · 锐利青橙边界',
    type: 'hcDark',
    uiTheme: 'hc-black',
    builtin: true,
    colors: {
      'activityBar.background': '#000000',
      'activityBar.foreground': '#ffffff',
      'activityBar.border': '#6fc3df',
      'sideBar.background': '#000000',
      'sideBar.foreground': '#ffffff',
      'sideBar.border': '#6fc3df',
      'editor.background': '#000000',
      'editor.foreground': '#ffffff',
      descriptionForeground: '#d4d4d4',
      'editorWidget.background': '#0a0d12',
      'editorWidget.border': '#6fc3df',
      'input.background': '#000000',
      'list.hoverBackground': '#162430',
      'list.activeSelectionBackground': '#1a2f3d',
      'button.background': '#f38518',
      'button.foreground': '#000000',
      'badge.background': '#1f1406',
      'badge.foreground': '#ffab40',
      focusBorder: '#f38518',
      'testing.iconPassed': '#89d185',
      'editorWarning.foreground': '#ffd166',
      'editorError.foreground': '#ff6b6b',
      'terminal.background': '#000000',
      'terminal.foreground': '#ffffff',
      'supamec.railGradient': '#000000',
      'supamec.sidebarGradient': '#000000',
      'supamec.stageGradient': '#000000',
      'supamec.heroGradient': '#0c131a',
      'supamec.heroActiveGradient': '#13222e',
      'supamec.hudGradient': '#091017',
      'supamec.surface2': '#11161d',
      'supamec.surface3': '#1a232e',
      'supamec.pinnedBg': '#0f1822',
      'supamec.humanBubble': '#0f2419',
      'supamec.neutralBubble': '#121820',
      'supamec.paperBg': '#0a0e14',
      'supamec.warnSoft': '#261c05',
      'supamec.dangerSoft': '#2a0e10',
      'supamec.previewStops': ['#000000', '#000000', '#000000', '#f38518', '#6fc3df'],
    },
  },
]

const DEFAULT_THEME_SETTINGS = {
  colorTheme: 'supamec-ligne-claire',
  autoDetectColorScheme: false,
  preferredLightColorTheme: 'supamec-ligne-claire',
  preferredDarkColorTheme: 'supamec-dakar-night',
}

function parseHexRgb(hex) {
  const m = String(hex || '').trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i)
  if (!m) return null
  let h = m[1]
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2]
  const r = parseInt(h.slice(0, 2), 16)
  const g = parseInt(h.slice(2, 4), 16)
  const b = parseInt(h.slice(4, 6), 16)
  return { r, g, b }
}

function relLuminance(color, fallbackDark = false) {
  const rgb = parseHexRgb(color)
  if (!rgb) return fallbackDark ? 0.08 : 0.92
  const lin = (c) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(rgb.r) + 0.7152 * lin(rgb.g) + 0.0722 * lin(rgb.b)
}

function rgbaFromHex(hex, alpha, fallback) {
  const rgb = parseHexRgb(hex)
  if (!rgb) return fallback
  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${alpha})`
}

function stripJsonc(raw) {
  let out = ''
  let i = 0
  let inStr = false
  let esc = false
  while (i < raw.length) {
    const ch = raw[i]
    const next = raw[i + 1]
    if (inStr) {
      out += ch
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      i++
      continue
    }
    if (ch === '"') {
      inStr = true
      out += ch
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++
      i += 2
      continue
    }
    out += ch
    i++
  }
  return out.replace(/,\s*([}\]])/g, '$1')
}

export function isThemeDark(theme) {
  if (!theme) return false
  if (theme.type === 'dark' || theme.type === 'hcDark' || theme.uiTheme === 'vs-dark' || theme.uiTheme === 'hc-black') {
    return true
  }
  if (theme.type === 'light' || theme.type === 'hcLight' || theme.uiTheme === 'vs' || theme.uiTheme === 'hc-light') {
    return false
  }
  return relLuminance(theme.colors?.['editor.background'] || '#ffffff') < 0.35
}

export function isThemeHighContrast(theme) {
  return Boolean(
    theme &&
    (theme.type === 'hcDark' || theme.type === 'hcLight' || theme.uiTheme === 'hc-black' || theme.uiTheme === 'hc-light')
  )
}

export function compileThemeVars(theme, customizations = {}) {
  const c = { ...(theme?.colors || {}), ...(customizations || {}) }
  const dark = isThemeDark(theme)
  const hc = isThemeHighContrast(theme)

  const bg = c['editor.background'] || (dark ? '#111318' : '#fffdf9')
  const ink = c['editor.foreground'] || (dark ? '#f4f0ea' : '#18181b')
  const muted = c.descriptionForeground || c['editorLineNumber.foreground'] || (dark ? '#9ba1b0' : '#666a73')
  const line = c['sideBar.border'] || c['editorWidget.border'] || c['panel.border'] || (dark ? '#2a2f3c' : '#e9e2d8')
  const agent = c['button.background'] || c.focusBorder || (dark ? '#ff6b4a' : '#e04f33')
  const onAgent = c['button.foreground'] || (relLuminance(agent, dark) > 0.42 ? '#111318' : '#ffffff')
  const onInk = relLuminance(ink, !dark) > 0.42 ? '#111318' : '#ffffff'
  const green = c['testing.iconPassed'] || c['terminal.ansiGreen'] || (dark ? '#2dd4bf' : '#0f766e')
  const warn = c['editorWarning.foreground'] || (dark ? '#f59e0b' : '#b45309')
  const danger = c['editorError.foreground'] || (dark ? '#f87171' : '#dc2626')

  const surface1 = c['editorWidget.background'] || (dark ? '#1b1f28' : '#ffffff')
  const surface2 = c['supamec.surface2'] || c['sideBar.background'] || (dark ? '#222733' : '#f7f3ec')
  const surface3 = c['supamec.surface3'] || (dark ? '#2b3140' : '#efe6da')
  const inputBg = c['input.background'] || surface1
  const hoverBg = c['list.hoverBackground'] || (dark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(24, 24, 27, 0.04)')
  const activeRowBg = c['list.activeSelectionBackground'] || (dark ? '#272c3a' : '#fae9db')

  const badgeBg = c['badge.background'] || rgbaFromHex(agent, dark ? 0.2 : 0.12, dark ? 'rgba(255,107,74,0.2)' : '#fdece8')
  const pinnedBg = c['supamec.pinnedBg'] || rgbaFromHex(agent, dark ? 0.11 : 0.06, surface2)
  const humanBubble = c['supamec.humanBubble'] || rgbaFromHex(green, dark ? 0.16 : 0.11, dark ? 'rgba(45,212,191,0.16)' : '#e6faf6')
  const neutralBubble = c['supamec.neutralBubble'] || surface2
  const paperBg = c['supamec.paperBg'] || surface2
  const warnSoft = c['supamec.warnSoft'] || rgbaFromHex(warn, dark ? 0.16 : 0.12, dark ? 'rgba(245,158,11,0.16)' : '#fef6e0')
  const dangerSoft = c['supamec.dangerSoft'] || rgbaFromHex(danger, dark ? 0.18 : 0.12, dark ? 'rgba(248,113,113,0.18)' : '#fee2e2')

  const railSolid = c['activityBar.background'] || (dark ? '#18181f' : '#ffe7da')
  const sidebarSolid = c['sideBar.background'] || (dark ? '#16181f' : '#fffaf5')
  const railGrad = c['supamec.railGradient'] || railSolid
  const sidebarGrad = c['supamec.sidebarGradient'] || sidebarSolid
  const stageGrad = c['supamec.stageGradient'] || bg

  const heroGrad =
    c['supamec.heroGradient'] ||
    `linear-gradient(135deg, ${rgbaFromHex(agent, dark ? 0.2 : 0.11, surface2)} 0%, ${surface1} 52%, ${rgbaFromHex(green, dark ? 0.18 : 0.1, surface2)} 100%)`
  const heroActiveGrad =
    c['supamec.heroActiveGradient'] ||
    `linear-gradient(135deg, ${rgbaFromHex(agent, dark ? 0.28 : 0.17, activeRowBg)} 0%, ${surface1} 50%, ${rgbaFromHex(green, dark ? 0.24 : 0.15, surface2)} 100%)`
  const hudGrad =
    c['supamec.hudGradient'] ||
    `linear-gradient(90deg, ${rgbaFromHex(agent, dark ? 0.14 : 0.08, surface2)} 0%, ${bg} 50%, ${rgbaFromHex(green, dark ? 0.12 : 0.08, surface2)} 100%)`

  return {
    dark,
    hc,
    vars: {
      '--pc-bg': bg,
      '--pc-ink': ink,
      '--pc-muted': muted,
      '--pc-line': line,
      '--pc-agent': agent,
      '--pc-purple': badgeBg,
      '--pc-pinned': pinnedBg,
      '--pc-pinned-active': activeRowBg,
      '--pc-green': green,
      '--pc-human-bubble': humanBubble,
      '--pc-neutral-bubble': neutralBubble,
      '--pc-seg': surface3,
      '--pc-pill-bg': surface3,
      '--pc-danger': danger,
      '--pc-danger-soft': dangerSoft,
      '--pc-warn': warn,
      '--pc-warn-soft': warnSoft,
      '--pc-paper': paperBg,
      '--sm-rail-bg': railGrad,
      '--sm-rail-solid': railSolid,
      '--sm-rail-border': c['activityBar.border'] || line,
      '--sm-sidebar-bg': sidebarGrad,
      '--sm-sidebar-solid': sidebarSolid,
      '--sm-stage-bg': stageGrad,
      '--sm-surface-1': surface1,
      '--sm-surface-2': surface2,
      '--sm-surface-3': surface3,
      '--sm-input-bg': inputBg,
      '--sm-hover-bg': hoverBg,
      '--sm-on-ink': onInk,
      '--sm-on-agent': onAgent,
      '--sm-focus-border': c.focusBorder || agent,
      '--sm-hero-bg': heroGrad,
      '--sm-hero-active-bg': heroActiveGrad,
      '--sm-hero-border': hc ? line : rgbaFromHex(agent, dark ? 0.42 : 0.28, line),
      '--sm-hero-active-border': hc ? (c.focusBorder || agent) : rgbaFromHex(agent, dark ? 0.65 : 0.5, agent),
      '--sm-hud-bg': hudGrad,
      '--sm-lead-bg': hc ? surface1 : `linear-gradient(145deg, ${surface1} 0%, ${paperBg} 100%)`,
      '--sm-omnibar-fade': `linear-gradient(180deg, transparent 0%, ${bg} 34%)`,
      '--sm-backdrop': dark ? 'rgba(4, 6, 10, 0.62)' : 'rgba(20, 16, 40, 0.28)',
      '--sm-shadow-card': dark ? '0 10px 28px -10px rgba(0, 0, 0, 0.55)' : '0 6px 18px -8px rgba(24, 24, 27, 0.08)',
      '--sm-shadow-modal': dark ? '0 26px 70px rgba(0, 0, 0, 0.68)' : '0 24px 60px rgba(20, 16, 40, 0.22)',
      '--sm-terminal-bg': c['terminal.background'] || '#17161d',
      '--sm-terminal-fg': c['terminal.foreground'] || '#ececf1',
      '--sm-canvas-dot': dark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(20, 20, 20, 0.11)',
    },
    previewStops: c['supamec.previewStops'] || [railSolid, sidebarSolid, bg, agent, green],
  }
}

export function createThemeEngine() {
  let settings = readJsonStorage(SETTINGS_STORAGE_KEY, DEFAULT_THEME_SETTINGS)
  let customThemes = readJsonStorage(CUSTOM_THEMES_KEY, [])
  if (!Array.isArray(customThemes)) customThemes = []
  let customizations = readJsonStorage(COLOR_CUSTOMIZATIONS_KEY, {})
  if (!customizations || typeof customizations !== 'object') customizations = {}

  let previewId = null
  const listeners = new Set()
  const mq = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-color-scheme: dark)') : null

  function readJsonStorage(key, fallback) {
    try {
      const raw = localStorage.getItem(key)
      if (!raw) return typeof fallback === 'object' && fallback !== null ? structuredClone(fallback) : fallback
      const parsed = JSON.parse(raw)
      if (Array.isArray(fallback)) return Array.isArray(parsed) ? parsed : [...fallback]
      return { ...fallback, ...(parsed && typeof parsed === 'object' ? parsed : {}) }
    } catch {
      return Array.isArray(fallback) ? [...fallback] : { ...fallback }
    }
  }

  function saveJsonStorage(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val))
    } catch { /* ignore storage quota */ }
  }

  function getAllThemes() {
    return [...BUILTIN_THEMES, ...customThemes]
  }

  function getThemeById(id) {
    const all = getAllThemes()
    return all.find((t) => t.id === id) || all[0]
  }

  function resolveCommittedThemeId() {
    if (settings.autoDetectColorScheme) {
      const sysDark = Boolean(mq?.matches)
      return sysDark ? settings.preferredDarkColorTheme : settings.preferredLightColorTheme
    }
    return settings.colorTheme || 'supamec-ligne-claire'
  }

  function getActiveThemeId() {
    return previewId || resolveCommittedThemeId()
  }

  function getActiveTheme() {
    return getThemeById(getActiveThemeId())
  }

  function syncWordmarkImages(dark) {
    const targetSrc = dark ? '/assets/wordmark-dark.png' : '/assets/wordmark.png'
    document.querySelectorAll('img.wordmark').forEach((img) => {
      if (!img.getAttribute('src')?.endsWith(targetSrc)) {
        img.setAttribute('src', targetSrc)
      }
    })
  }

  function applyDomTheme() {
    const theme = getActiveTheme()
    const compiled = compileThemeVars(theme, customizations)
    const root = document.documentElement
    root.dataset.theme = theme.id
    root.dataset.colorScheme = compiled.dark ? 'dark' : 'light'
    root.dataset.hc = compiled.hc ? 'true' : 'false'
    root.style.colorScheme = compiled.dark ? 'dark' : 'light'
    for (const [k, v] of Object.entries(compiled.vars)) {
      root.style.setProperty(k, v)
    }
    syncWordmarkImages(compiled.dark)
    return { theme, compiled }
  }

  function notify() {
    const state = getState()
    listeners.forEach((fn) => {
      try { fn(state) } catch {}
    })
  }

  function previewTheme(themeId) {
    if (!getAllThemes().some((t) => t.id === themeId)) return
    previewId = themeId
    applyDomTheme()
  }

  function cancelPreview() {
    if (previewId === null) return
    previewId = null
    applyDomTheme()
    notify()
  }

  function commitTheme(themeId, opts = {}) {
    const target = getThemeById(themeId)
    previewId = null
    if (settings.autoDetectColorScheme && !opts.disableAutoUpdate) {
      if (isThemeDark(target)) {
        settings.preferredDarkColorTheme = target.id
      } else {
        settings.preferredLightColorTheme = target.id
      }
      settings.colorTheme = target.id
      // If user explicitly picked a theme of opposite polarity to OS, switch off auto-detect so choice sticks visibly
      const sysDark = Boolean(mq?.matches)
      if (isThemeDark(target) !== sysDark) {
        settings.autoDetectColorScheme = false
      }
    } else {
      settings.colorTheme = target.id
    }
    saveJsonStorage(SETTINGS_STORAGE_KEY, settings)
    applyDomTheme()
    notify()
    return target
  }

  function updateSettings(patch) {
    previewId = null
    settings = { ...settings, ...patch }
    saveJsonStorage(SETTINGS_STORAGE_KEY, settings)
    applyDomTheme()
    notify()
  }

  function setColorCustomizations(patch, replace = false) {
    if (replace) {
      customizations = { ...patch }
    } else {
      const next = { ...customizations, ...patch }
      for (const k of Object.keys(next)) {
        if (!next[k]) delete next[k]
      }
      customizations = next
    }
    saveJsonStorage(COLOR_CUSTOMIZATIONS_KEY, customizations)
    applyDomTheme()
    notify()
  }

  function resetColorCustomizations() {
    customizations = {}
    saveJsonStorage(COLOR_CUSTOMIZATIONS_KEY, customizations)
    applyDomTheme()
    notify()
  }

  function importVSCodeThemeJson(rawText, filenameHint = '') {
    const cleaned = stripJsonc(String(rawText || '').trim())
    const parsed = JSON.parse(cleaned)
    if (!parsed || typeof parsed !== 'object' || !parsed.colors || typeof parsed.colors !== 'object') {
      throw new Error('JSON 缺少有效的 VS Code "colors" 字段（例：{"name":"My Theme","type":"dark","colors":{"editor.background":"#1e1e2e"}}）')
    }
    const baseName = String(
      parsed.name ||
      filenameHint.replace(/(-color-theme)?\.jsonc?$/i, '') ||
      `Custom Theme ${customThemes.length + 1}`
    ).trim().slice(0, 42)
    const slug = baseName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `theme-${Date.now().toString(36)}`
    const id = parsed.id && !BUILTIN_THEMES.some((b) => b.id === parsed.id)
      ? String(parsed.id)
      : `custom-${slug}`
    const darkGuess = parsed.type
      ? (parsed.type === 'dark' || parsed.type === 'hcDark')
      : relLuminance(parsed.colors['editor.background'] || '#1e1e2e') < 0.35
    const uiTheme =
      parsed.uiTheme ||
      (parsed.type === 'hcDark' ? 'hc-black' : parsed.type === 'hcLight' ? 'hc-light' : darkGuess ? 'vs-dark' : 'vs')
    const entry = {
      $schema: 'vscode://schemas/color-theme',
      id,
      name: baseName,
      subtitle: parsed.subtitle || '用户导入的 VS Code 主题 JSON',
      type: parsed.type || (darkGuess ? 'dark' : 'light'),
      uiTheme,
      builtin: false,
      colors: parsed.colors,
    }
    customThemes = [entry, ...customThemes.filter((t) => t.id !== id)]
    saveJsonStorage(CUSTOM_THEMES_KEY, customThemes)
    commitTheme(entry.id)
    return entry
  }

  function removeCustomTheme(id) {
    customThemes = customThemes.filter((t) => t.id !== id)
    saveJsonStorage(CUSTOM_THEMES_KEY, customThemes)
    if (settings.colorTheme === id) settings.colorTheme = 'supamec-ligne-claire'
    if (settings.preferredLightColorTheme === id) settings.preferredLightColorTheme = 'supamec-ligne-claire'
    if (settings.preferredDarkColorTheme === id) settings.preferredDarkColorTheme = 'supamec-dakar-night'
    saveJsonStorage(SETTINGS_STORAGE_KEY, settings)
    applyDomTheme()
    notify()
  }

  function exportCurrentThemeJson() {
    const active = getActiveTheme()
    const payload = {
      $schema: 'vscode://schemas/color-theme',
      name: active.name,
      type: active.type,
      uiTheme: active.uiTheme,
      colors: {
        ...active.colors,
        ...customizations,
      },
    }
    return JSON.stringify(payload, null, 2)
  }

  function getState() {
    const active = getActiveTheme()
    return {
      themes: getAllThemes(),
      activeId: active.id,
      committedId: resolveCommittedThemeId(),
      activeTheme: active,
      isDark: isThemeDark(active),
      isHighContrast: isThemeHighContrast(active),
      isPreviewing: previewId !== null,
      settings: { ...settings },
      customizations: { ...customizations },
    }
  }

  function subscribe(fn) {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }

  if (mq?.addEventListener) {
    mq.addEventListener('change', () => {
      if (settings.autoDetectColorScheme && previewId === null) {
        applyDomTheme()
        notify()
      }
    })
  }

  // Apply synchronously on startup so first paint has zero theme flash
  applyDomTheme()

  return {
    getAllThemes,
    getThemeById,
    getActiveTheme,
    getActiveThemeId,
    getState,
    subscribe,
    applyDomTheme,
    previewTheme,
    cancelPreview,
    commitTheme,
    updateSettings,
    setColorCustomizations,
    resetColorCustomizations,
    importVSCodeThemeJson,
    removeCustomTheme,
    exportCurrentThemeJson,
    syncWordmarkImages,
  }
}
