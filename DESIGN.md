# SupaMec Design System (`DESIGN.md`)

> **Brand Identity**: **SupaMec (`Mec`)** — *"Salut, mec."*  
> **Etymology**: 法语与法语非洲日常称谓 **`mec`**（最靠谱的伙伴与搭档，界面与品牌统一保留原词 `Mec`）与 **`Super`** 的双关融合（*"un super mec"*：既是永远替你兜底的 `Mec`，也是协同 *Petits Mecs* 子 Agent 的本机 **Personal SuperAgent**）。  
> **Visual Movement**: **巴黎 × 达喀尔法漫清线（Franco-Dakar *Ligne Claire*）** — 均匀炭墨轮廓线（`#18181B`）、暖米白纸感画布（`#FFF8F0` Café Crème）、达喀尔朱砂贝雷帽（`#E04F33`）、大西洋钴蓝卫衣（`#264673`）、雷达青绿感知护目镜（`#14B8A6`）与萨瓦纳赭金徽章星（`#EAA825`），无廉价紫粉渐变、无模糊霓虹光晕。

---

## 1. 项目真实架构与三栏空间骨架（Spatial Shell）

SupaMec 的每一件设计物料均严格对应本仓库三大真实前端表面（`clients/supamec-mac` 原生 SwiftUI、`clients/supamec-desk` 本地工作台、`web-src/` 态势 Web 端）及三大后端平面（`Plane A 感知漏斗`、`Plane B 无向量双脑记忆`、`Plane C Dynamic Harness 沙箱运行时`）：

| 区域 | 真实代码落点 | 尺寸与栅格契约 | 视觉与交互职责 |
| :--- | :--- | :--- | :--- |
| **1. 左侧运行时轨（Runtime Dock）** | `SuperAgentRuntimeDock` (`SuperAgentDockViews.swift`) / `#runtime-dock` (`runtime-ui.js`) | 展开 `64px` 宽；折叠 `4px` 边缘热区（悬停展至 `8px`，`⌘⇧B`） | 承载本机与远程主机（`devbox`）的 CLI 运行时圆角方槽（`40×40pt` squircle：`SupaMec`、`Codex`、`Claude`、`OpenCode`）、`120ms` 防抖悬停精灵帧动画、底部设置齿轮（`⌘,`）与「我」空间入口（`⌘0`）。 |
| **2. 双模温感侧栏（Dual-Mode Sidebar）** | `ChatView.sidebar` & `SuperAgentMeSidebar` (`SuperAgentMeViews.swift`) | `272px`（Desk）/ `280px`（macOS Live） | **日常态**：顶部 `wordmark.png`（`114×29pt`）+ `SuperAgentBrandStatusView`（Core `:8766` 在线胶囊、智能过滤计数、暂停发送徽标）+ `#1 Mec` 核心卡片与 `#2 待办` 置顶卡 + 运行中会话；**「我」态（`⌘0`）**：追踪页、自动化、技能与 Agent 库、三档连接器、偏好记忆。 |
| **3. 主舞台与右侧查证抽屉（Main Stage & Source Drawer）** | `PersonalDeskConversation` / `SuperAgentHarnessCockpitView` / `ChiefHomePage.tsx` | 主阅读流最大 `740–780px`；右侧抽屉 `340–400px` 按需滑出（`Esc` 收起） | 呈递 L3 决策卡（`<=5` 行正文、`<=3` 枚动作胶囊）、空间画布（`DeskCanvasView`）、Dynamic Harness 多子 Agent 驾驶舱及原始会话/代码 Diff 证据抽屉。 |

---

## 2. 色彩系统（Calibrated Palette & Semantic Tokens）

彻底废除旧版紫粉主色（`#5945C6` / `#F4EFFE`），全端（Swift `Theme`、Desk `--pc-*`、React Tailwind `@theme`）统一为高对比、长时阅读不疲劳的纸墨清线色板：

| Token 名称 | Swift `Theme` / CSS 变量 | Hex | 真实应用场景 |
| :--- | :--- | :--- | :--- |
| **Charcoal Ink（炭墨主线）** | `Theme.ink` / `--pc-ink` | `#18181B` | 主标题、法漫清线描边（`1.5px–2.5px`）、硬边投影（`3px–6px` 零模糊偏移）、主操作胶囊底色 |
| **Café Crème（暖米画布）** | `Theme.rail` / `--pc-paper` | `#FFF8F0` | 冷启动页底色、左侧 64px 运行时轨顶色、清线插画高光面 |
| **Warm Linen（亚麻次级层）** | `--pc-neutral-bubble` / `--mec-linen` | `#F6EDE2` | 骨架屏呼吸底条、未选中胶囊、运行时轨底色 |
| **Sand Hairline（暖砂分割线）** | `Theme.line` / `--pc-line` | `#E9E2D8` | 三栏 `1px` 物理分割线、卡片静态描边 |
| **Dakar Vermilion（达喀尔朱砂）** | `Theme.agent` / `--pc-agent` | `#E04F33` | SupaMec 标志性贝雷帽、主 Agent 强调色、活跃 Session 呼吸指示、60s 外发倒计时条 |
| **Vermilion Soft（浅朱砂底）** | `Theme.purple` / `--pc-purple` | `#FDECE8` | `#1 Mec` 与 `#2 待办` 选中态高亮、重点提示柔底 |
| **Atlantic Cobalt（大西洋钴蓝）** | `--mec-cobalt` | `#264673` | SupaMec 卫衣主色、Core 守护进程节点、Dream 夜间蒸馏深色画布 |
| **Radar Mint（雷达感知青）** | `Theme.green` (`#0F766E`) / `#14B8A6` | `#14B8A6` / `#0F766E` | 护目镜 HUD 扫描束、Core `:8766` 在线圆点、`SoR 已核验` 徽标、Git Diff 新增行 |
| **Savanna Ochre（萨瓦纳赭金）** | `--pc-warn` (`#B45309`) / `#EAA825` | `#EAA825` | 胸前 Super 星章、`answered_unverified` 待核验态、`taint` 染色标签与权限审批拦截 |
| **Terracotta Scribe（赤陶暖棕）** | `Claude` 专属色 | `#C86442` | *Petit Mec · Claude* 像素清线形象与审查轨道标识 |

---

## 3. 角色体系与真实资产槽位清单（Character Cast & Bundled Slots）

所有角色与徽章均由原生矢量/像素管线渲染并安装至 `clients/supamec-mac/Resources/assets/`、`Sources/SupaMecClient/Resources/sprites/`、`clients/supamec-desk/public/sprites/` 与 `web-src/public/`：

### 3.1 核心角色家族（Chief & *Petits Mecs*）
1. **Personal Agent `Mec`**（[`supamec.png`](clients/supamec-mac/Resources/assets/supamec.png) / [`hermes.png`](clients/supamec-mac/Resources/assets/hermes.png)，`176×176 @4x`）：斜戴达喀尔朱砂贝雷帽、佩戴雷达青绿 HUD 护目镜、身着大西洋钴蓝卫衣与赭金胸星的个人 AI 助手 `Mec`。
2. **Owner「我」**（[`me.png`](clients/supamec-mac/Resources/assets/me.png)，`176×176 @4x`）：黑框眼镜与深青绿风衣的清线本人头像徽章。
3. **Petit Mec · Codex**（[`codex.png`](clients/supamec-mac/Resources/assets/codex.png)，对应 `DeskWorker.codex` / `CliPreset.codex`）：暖白 CRT 终端机头 + `>_` 雷达青绿提示符 + 顶部脉冲天线，专注隔离 Git worktree 代码修复与单测。
4. **Petit Mec · Claude**（[`claude.png`](clients/supamec-mac/Resources/assets/claude.png)，对应 `DeskWorker.claude` / `CliPreset.claude`）：赤陶暖棕贝雷帽 + 八芒赭金文思星徽，专注方案推演、代码审查与草稿润色。
5. **Petit Mec · Manus**（[`manus.png`](clients/supamec-mac/Resources/assets/manus.png)，对应 `DeskWorker.manus`）：双筒雷达青绿侦察镜 + 朱砂罗盘顶徽，专注跨系统（飞书/GitLab/审批）只读查证（SoR Verification）。
6. **Petit Mec · Spark**（[`chatgpt.png`](clients/supamec-mac/Resources/assets/chatgpt.png)）：萨瓦纳赭金六芒灵感伙伴，供「我 → 定制助手形象」切换。
7. **项目群组与看板插画**：6 枚清线群组徽章（`group-launch.png`、`group-news.png`、`group-q4.png`、`group-pair.png`、`group-seed.png`、`group-hiring.png`）+ `chart.png`（`1000×516 @2x` L0–L3 感知漏斗降噪看板）+ `unplugged.png` / `invite-friends.png` / `find-people.png`。

### 3.2 左侧 64px 运行时轨悬停精灵序列（Hover Sprite Sheets）
由 `SpritePlayerCoordinator`（SwiftUI）与 `runtime-ui.js`（Desk Canvas）统一驱动：**单槽互斥播放、`120ms` 悬停防抖、连续播放 `2` 个循环后归零静止、窗口失焦或开启 `Reduce Motion` 时立即停帧**：
- [`codex-sheet.png`](clients/supamec-desk/public/sprites/codex-sheet.png)：`1792×128`（`14` 帧 × `128×128`，`12 fps`，矢量清线插值），天线发射雷达波、`>_` 光标闪烁切换。
- [`claude-sheet.png`](clients/supamec-desk/public/sprites/claude-sheet.png)：`1280×80`（`16` 帧 × `80×80`，`8 fps`，`20×20` 逻辑像素网格 `4×` 整数倍放大，`.interpolation(.none)` / `imageSmoothingEnabled: false`），眨眼、星徽闪烁与挥手致意。
- [`supamec-sheet.png`](clients/supamec-desk/public/sprites/supamec-sheet.png)：`2048×128`（`16` 帧 × `128×128`，`12 fps`），轻扶朱砂贝雷帽、护目镜 HUD 光束横扫并竖起 `Mec` 标志性大拇指。
- [`opencode-cut.svg`](clients/supamec-desk/public/sprites/opencode-cut.svg)：`#18181B` 粗线外框 + `#E04F33` 朱砂内核几何图标。

---

## 4. 六大核心模块专属动态 GIF 与冷启动页（Motion & GIF Collateral）

每一张动态 GIF 均直接绑定至应用真实模块视图（macOS 通过 `SupaMecGifBannerView` / `BundledAnimatedGif` 渲染，Desk 与 Web 直接挂载 `/assets/*.gif`）：

| 文件名 | 规格与帧率 | 真实业务模块与代码接入点 | 叙事与视觉内容 |
| :--- | :--- | :--- | :--- |
| [`core-boot.gif`](clients/supamec-mac/Resources/assets/core-boot.gif) | `680×260` · 24f @ ~14fps | `SupaMecBootPage` (`StateViews.swift` / `ChatView.swift`)、`#mec-boot-splash` (`index.html`)、`loading-page.html` | SupaMec 握手 `127.0.0.1:8766`，依次点亮 **Plane A 感知漏斗**、**Plane B 双脑记忆**、**Plane C Dynamic Harness**。 |
| [`reconnecting.gif`](clients/supamec-mac/Resources/assets/reconnecting.gif) | `840×320` · 24f @ ~14fps | `OfflinePage` (`StateViews.swift` 断线重连态 `busy == true`) | 护目镜发射三层青绿雷达波，沿环回线缆向 `SUPAMEC CORE (/api/health · /api/events)` 发送重连脉冲星。 |
| [`funnel-sieve.gif`](clients/supamec-mac/Resources/assets/funnel-sieve.gif) | `640×230` · 24f @ ~13fps | `PersonalDeskConversation` (`DeskConversation.swift` 待办清空/漏斗态) | 左侧嘈杂飞书 `@全员`、`MR!17 催审 ×4`、`Oncall 抖动` 进入 `L0→L3 漏斗（-82% 噪音拦截）`，右侧凝练为单张 3 按钮 `L3 决策卡`。 |
| [`subagent-dispatch.gif`](clients/supamec-mac/Resources/assets/subagent-dispatch.gif) | `640×230` · 24f @ ~14fps | `SuperAgentHarnessCockpitView` (`SuperAgentDockViews.swift` 驾驶舱空态/引导) | 在 `R1–R6 HARD GATE` 护盾下，并行向 `Codex >_ (wt/fix-race · Seatbelt)`、`Claude (wt/review-spec)`、`Manus (SoR L2)` 分派任务流。 |
| [`dream-cycle.gif`](clients/supamec-mac/Resources/assets/dream-cycle.gif) | `640×230` · 24f @ 12.5fps | `SuperAgentMeViews`（记忆与知识页）、`DreamDiffSheetView` (`SuperAgentFunnelView.swift`)、`me-ui.js` | 夜间大西洋深蓝星空下，左侧 `WORK BRAIN` 蒸馏 `Memory.md / SKILL.md`（支持 `git revert`），右侧 `PRIVATE · L4 LOCK` 物理隔离私密脑并阻断 Taint 外发。 |
| [`outbound-buffer.gif`](clients/supamec-mac/Resources/assets/outbound-buffer.gif) | `600×200` · 24f @ ~13fps | 外发门禁 `OutboundGate (auto-60s)` 与安全策略示意 | 60 秒可逆缓冲倒计时圆环、进度条与 `[撤回]` / `[STOP]` 物理急停双按钮。 |

---

## 5. 核心组件与动效曲线规范（Component & Motion Rules）

1. **三栏同构冷启动页（Layout-Matched Cold-Boot Page）**：
   - 严禁白屏居中旋转菊花。冷启动页必须保持与真实主界面完全一致的 **`64px Runtime Dock + 272px Sidebar + Main Stage`** 三栏几何骨架，握手完成后以 `320ms cubic-bezier(0.16, 1, 0.3, 1)` 原地溶解切换至实时工作台，消除布局跳动（Zero CLS）。
2. **A2UI 决策卡（L3 Decision Card）**：
   - 单卡正文严格 `<= 5` 行、底部动作胶囊 `<= 3` 枚；必须附带 `SoR 已核验` 或 `待核验` 证据徽标，点击证据锚点以 `220ms cubic-bezier(0.22, 1, 0.36, 1)` 滑出右侧原始上下文抽屉。
3. **60s 可逆外发与全局 Stop 冻结门禁（OutboundGate & Hard Freeze）**：
   - `auto-60s` 卡片在进入视口（`reportOutboundVisible`）或点击签发后启动线性倒计时条；点击顶部红色 `Stop` 按钮立即弹出 `frozen-banner`（`200ms` 顶部滑入），清空全部待发缓冲队列并降级为纯只读查证。
4. **无障碍与低干扰承诺（Reduce Motion First）**：
   - SwiftUI `@Environment(\.accessibilityReduceMotion)` + `DesktopPreferences.shared.reduceMotion` 与 Web `prefers-reduced-motion: reduce` 全链路联动：开启后所有 GIF 停驻首帧、Dock 悬停精灵禁用循环、骨架屏停用流光。
