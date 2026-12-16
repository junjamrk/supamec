# SupaMec (Mec) · Personal SuperAgent Monorepo

<p align="left">
  <img src="./resources/brand/wordmark.png" alt="SupaMec" height="44" />
</p>

本仓库为 **SupaMec (Mec)** 自包含 Monorepo，同时包含 **Node.js Core 守护进程**（智能消息过滤、本地偏好记忆、安全沙箱与实时 Subagent 编排）与 **纯 SwiftUI macOS 原生应用 `SupaMec.app`**（零 WebKit，内置全套原生源码与品牌视觉资产 `resources/brand/`）。

v2 架构设计见 [docs/architecture-personal-agent-v2.md](docs/architecture-personal-agent-v2.md)，净室血统说明见 [docs/lineage.md](docs/lineage.md)。

## Monorepo 目录结构

| 目录 | 角色 | 技术栈 |
|---|---|---|
| `core/` | SuperAgent Core v2 后端（`ChiefAgent`、durable `HarnessAgentLoop`、4 状态 `HarnessEngine`、`DualBrainKB`、`DreamEngine`、飞书 `larkx` / `lark-cli`、`OutboundGate`、本地 MCP、loopback HTTP API） | Node.js `>= 24` / TypeScript + `core/knowledge/nl-embed.swift` |
| `clients/supamec-mac/` | 原生 macOS 客户端（`SupaMecClient` 静态库、`SupaMecCore` 完整宿主 App、`SupaMecMac` 轻量提醒窗、`Resources/` 原生图标与字体、`scripts/build-app.sh`） | Swift 5.9 / SwiftUI / AppKit |
| `clients/supamec-desk/` | 交互式 Web 快速原型台（`server.ts`、`demo-core.ts`、`public/`，复用了 `clients/supamec-mac/Resources/assets`） | Node.js `>= 24` / Vanilla JS |
| `scripts/dev-desktop.sh` | 一键联调脚本（按需构建 `dist/SupaMec.app`、拉起 `core/main.ts` 并注入 `SUPAMEC_CORE_TOKEN`） | Bash |
| `scripts/dev-web.sh` | 一键启动 Web 原型台（默认复用或拉起 `demo-core.ts` 于 `8765`，并在 `127.0.0.1:5178` 提供 UI） | Bash |
| `dist/` | 本地构建产物目录（`SupaMec.app`，已加入 `.gitignore`） | macOS `.app` |
| `engine/`、`mac/`、`ear/`、`web/`、`web-src/` | 历史 v1 目录（保留兼容，v2 主链路不依赖） | Legacy |

## v2 快速启动

```bash
# 1. 安装 Node 依赖
npm ci

# 2. 一键启动 Core v2（默认 --observe-only, 127.0.0.1:8766）并打开原生 SupaMec.app
npm run dev:desktop

# 2b. 可选：启动交互式 Web 快速原型台（http://127.0.0.1:5178/）
npm run dev:web

# 3. 单独构建签名后的原生 macOS 应用（输出 dist/SupaMec.app）
npm run app:build           # debug 快速增量构建
npm run app:build:release   # release 优化构建

# 4. 运行 v2 全量校验（TypeScript 类型检查 + Core 单测 + Swift 原生单测 + .app 打包签名）
npm run v2:check
```

---

## 历史 v1 说明

> **个人数字分身 SuperAgent**：飞书、Meego、Codebase 等全平台感官退居幕后，台前只呈现「你与分身的事项/项目/会议/研发 Sessions」。外部有人找你时，分身先查证并处理一遍——简单确定且无风险的事直接替你办掉并向主线汇报；复杂敏感事项自动归流到对应项目 Session，用万物可点的 `A2UI` 实体胶囊与一键动作按钮等你点一下放行。

架构规范见 [docs/superagent-v3-architecture.md](docs/superagent-v3-architecture.md)，净室血统说明见 [docs/lineage.md](docs/lineage.md)。

## 核心能力

1. **去飞书列表化 · 纯事项 Session 驾驶舱 + Persona 风格气泡 + `A2UI` 一键交互**
   - 左栏只展示 **`🏠 主分身`** 与推进中的 **`📂 事项项目 (topic:*)` / `⌨️ Codex 研发` / `🎙️ 会议参谋`** Sessions，配备本人真实飞书高清头像（`GET /api/avatar/me`）。
   - 采用 `nwverse/persona` 风格对话气泡与 `WorkStepView` 实时折叠推理/工具步骤条（零干等、支持中途实时插话纠偏）；正文与卡片中的同事、飞书原现场、文档、Meego 单、MR、代码行与知识节点全部胶囊化可点击，结尾标配**零打字一键动作按钮**，点击 `[💬 看飞书原现场]` 才按需从右侧滑出原始聊天上下文抽屉。
2. **四级防膨胀感知漏斗 + 对话式可插拔平台观察器（`engine/src/funnel.ts`）**
   - **定长环形缓冲（Ring Buffer）**：单会话严格封顶保留最新 `80` 条消息；每天数千条大群闲聊与机器人刷屏经 **L0 零模型筛网**后仅滚动暂存于环形缓冲供后续回溯，绝不落入主库膨胀或消耗模型上下文；连发脉冲经 **L1 `BurstCoalescer`** 合并。
   - **嘴说即接入新平台**：内置飞书增量感知，支持一句话开启 `Meego 我的待办`、`Codebase MR`、`BITS MR`、`Oncall` 或自定义只读 CLI 观察器，具备水位游标去重与自适应指数退避。
3. **AB 融合自然自主权 + 100% 白盒动态盯盘（`engine/src/autonomy.ts`）**
   - 废除死板的规则配置表：开机即按「事实确定性 × 后果可逆性 × 4 条硬安全红线（含跨会话防泄密）」自主直办或带方案请示；气泡上一键点 `[✋ 下次这类先问我]` / `[⚡ 以后这类你自己定]` 或口头交代，双向同步至明文 `~/.supamec/memory/AUTONOMY.md`。
   - **动态 `🔭 Live Watchers`（含发信主动嗅探）**：无论口头交办“盯一下后续”还是你本人在飞书发出“等你结果/发我一下”，分身自动挂起可见可控的盯盘钩子（同步明文 `WATCHERS.md` 与顶栏 `🔭 盯盘与准则 (N)` 白盒雷达），对方回复或超期即刻唤醒汇报。
4. **`PageIndex × Karpathy LLM Wiki` 内置 Codex 记忆沉淀 Skill（`engine/skills/memory-ingest/SKILL.md`）**
   - 随手粘贴飞书文档/Wiki/多维表、Codebase/GitHub 链接、本地路径或代码片段，自动构建无向量分层推理目录树（`index/<id>.tree.json`，保留精确 `file:start_line-end_line` 与章节锚点）并编织进双向链接 `wiki/*.md` 与 `KNOWLEDGE_INDEX.md`，点击任意树节点直看精确行号源码切片。
5. **全周期会议 Runtime 参谋 + 四源个人研发分身**
   - 本地私有双轨听会（无感自动建房 + 防录屏隐形 HUD `sharingType = .none` 推送事实纠偏/拍板立场/点名替答 + 会中实时查代码问答 + 散会同会话总结）；融合 `~/.codex`、本地 Git、`bytedcli` 与白名单研发浏览足迹持续演化 `CODING_SOUL.md`，写代码强制隔离于 Git Worktree。

## 快速启动

```bash
# 1. 编译并启动本地 SuperAgent 引擎（默认 http://127.0.0.1:7788）
npm install
npm run build
npm start

# 2. 启动 macOS 原生伴侣（按 ⌘⇧L 秒呼出独立 SuperAgent 桌面主窗口 + 随身驾驶舱快瞥 + 隐形会议 HUD）
./mac/build-app.sh
open mac/dist/SpyMac.app

# 3. 运行全栈测试套件
npm run test:all
```
