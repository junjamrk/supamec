# 会话模型重设计：技术方案

日期：2026-12-17。产品设计见 [07-session-model-design.md](07-session-model-design.md)。这份文档给开发会话用：现状在哪里、目标形状是什么、每一步改什么、怎么验收。

约定：带 `路径:行号` 的是对照代码核实过的事实。标"草案"的类型和结构是起点，开发时可以细化。标"调研"的外部事实（版本、行数、许可证）来自资料调研，使用前在对应仓库复核。

## 1. 现状：与本次改动相关的部分

| 领域 | 现状 | 位置 |
|---|---|---|
| 组合根 | `createSuperAgentDaemon` 装配配置、包、模型路由、存储 | `core/main.ts:118` |
| 扩展契约 | `ScenarioPack`：渠道、识别器、连接器、工具、例程、语音、Webhook 的可选能力集合；界面只有 `uiLabels` | `core/pack-ports.ts:298-319` |
| 内置包目录 | `coding`、`research`、`github` 默认启用；`feishu`、`slack`、`telegram`、`im-ingress` 惰性加载 | `packs/catalog.ts:15-50` |
| 连接器市场 | 只读内置清单；`ConnectorSetup` 提供安装向导 | `core/connectors/manifest.ts`、`core/connectors/setup-service.ts` |
| 应用市场 | `supamec.app.v1` 仅数据清单，`compileApp` 编译成只有观测源和 Agent 预设的包 | `core/extensions/app-manifest.ts:10-96` |
| Agent 执行 | `runs` + `sessions` 表；`kind` 为 `chief/coordinator/worker/helper`；并行派工、信箱、看板、验证 | `core/harness/schema.ts:121,284-350`、`core/harness/` |
| 助手定义 | `AgentSpec`：名称、头像、描述、`runtimeId`、`model`、系统提示、工具、触发器 | `core/harness/agent-spec.ts` |
| ACP | `runtime.acpAgents[{name,command,args,env,mode}]` 注册为 `acp:<name>` | `core/bootstrap/main-config.ts:121-127`、`core/runtime/acp-adapter.ts` |
| 模型路由 | 六个逻辑角色；只有 `chief` 和 `triage` 被使用；harness 的内部子 Agent 全用幕僚的路由 | `core/model/router/types.ts:85`、`core/main.ts:304-305`、`core/bootstrap/harness-and-chief.ts:186` |
| 帮手派生 | 只读蜂群按角色名起帮手，不带 spec 和模型 | `core/chief/intent-router.ts:470`、`core/chief/stages/adaptive-plan.ts:312` |
| 自主等级 | 五级 × 六类动作 × 四类受众；出厂值：本地自动，外发询问 | `core/policy/autonomy.ts:13-17,86-90` |
| 外发 | `OutboundGate`：预写、审批、红线、幂等、回读；非 IM 动作封顶为询问 | `core/outbound/gate*.ts`、`core/outbound/gate-helpers.ts:467` |
| IM 发送 | Slack、Telegram 的 `write()` 返回 `unsupported`，只有人工批准的定向发送；飞书有自动通路 | `packs/slack/connector.ts:250`、`packs/telegram/connector.ts:242`、`packs/feishu/index.ts:571-586` |
| 人员 | `kb_people_v2`、`kb_person_identities`；18 处读取，几乎都有回退；写入路径基本无人调用 | `core/knowledge/people-*.ts`、`core/storage/migrations/060-people-unify.ts` |
| 检索 | 声明 + FTS5/三元组 + 标题分段 + 哈希草图，加权 RRF 融合与图排序；无学习向量 | `core/knowledge/memory/router.ts`、`router-lanes.ts` |
| 摄取 | 整篇文档存为一页，超过 2 万字符被拒 | `core/knowledge/memfs-guards.ts:15`、`packs/research/index.ts:424-455` |
| 学习闸门 | 没有回放运行器就拒绝；生产代码不调用 `propose/promote` | `core/learning/skill-gate.ts:64`、`core/learning/promotion.ts` |
| 网页端 | 界面模块只通过 `createDeskApi` 取数；`renderSidebar`、`renderStage` 是 `app.js` 里的函数声明 | `clients/supamec-web/public/data/desk-api.js`、`app.js:402,622` |
| 迁移 | 最高编号 065 | `core/storage/migrations/` |

一个已知的坑：从 `core/api/agent-routes.ts` 分发的新顶层资源必须加进 `OWNED_RESOURCES`，否则静默返回 404（`core/api/context.ts:416`）。

## 2. 目标形状

```
来源（可安装，解耦）──事件──► 事件日志 ──► 片段 ──► 线索 ──► 待办 ──► 外发闸门 ──► 来源（动作）
                                  │                    │         │
                                  └──────── 归属到会话 ──────────┘
场景包 ──声明──► 会话提供者 ──► 会话记录 ──► /api/sessions + 事件流 ──► 客户端：会话列表 + 界面渲染器
        ├──► 界面（内置原生 | 沙箱网页）
        ├──► 助手、工具、动作（每个动作一个主动程度）
        └──► 触发器
```

要点：流水线不动；会话是它上面的寻址与呈现层；每个事件、待办、线索都归属到一个或多个会话。

## 3. 会话层

### 3.1 记录（草案）

```ts
type SessionKind = 'superagent' | 'brain' | 'assistant' | 'person' | 'group' | 'connection' | 'worktree' | 'app'

interface SessionRecord {
  id: string                 // 稳定：`<scenario>:<kind>:<nativeKey>`
  owner: string
  scenario: string           // 场景包 id
  kind: SessionKind
  title: string
  subtitle?: string
  source?: { id: string; label: string }      // 飞书 / Slack / GitHub…
  parent?: string            // 工作树 → 代码库分组；助手 → 幕僚
  surface: SurfaceRef        // 见第 5 节
  attention: 'needs' | 'undoable' | 'suggest' | 'working' | 'quiet'
  attentionCount?: number
  level?: AutonomyLevel      // 会话级主动程度；缺省 = 跟随总表
  muted: boolean
  pinned: boolean
  updatedAt: number
}
```

存储分两部分：
- **派生部分**（标题、关注度、计数）由提供者从现有数据算出，可重建。
- **拥有者状态**（`level`、`muted`、`pinned`）是新表，例如 `session_state(owner, session_id, level, muted, pinned, updated_at)`，迁移编号从 066 起。

现有 harness 的 `sessions` 表改名为"Agent 运行"留到最后做；代码里先用 `SessionRecord` 这个新名字，避免和 `HarnessSession` 混淆。

### 3.2 提供者（草案）

```ts
interface SessionProvider {
  scenario: string
  list(owner: string): SessionRecord[]
  /** 一个事件 / 待办 / 线索属于哪些会话 */
  attribute(ref: { stream?: Ref; author?: Ref; runId?: string; entityKey?: string }): string[]
}
```

第 4 步先做内置提供者，第 5 步再让它们由场景包声明：

| 提供者 | 数据来自 |
|---|---|
| 幕僚 | 固定一条；关注度来自待办账本与审批 |
| 大脑 | 固定一条，置顶；关注度来自验证中的候选与待你合并的提议（Q40） |
| 助手 | `AgentSpec`（`core/harness/agent-spec.ts`）+ 活动中的 harness 会话 |
| 人、群 | `conversations` 表里 `dm`/`group` 类型的流（`core/domain.ts:85-99`）；人按"平台 + 对方参与者"成一条 |
| GitHub 连接 | 连接器状态；PR/Issue 流是它的内容，不再各自成条 |
| 工作树 | harness 会话的 `worktreePath`、`cwd`，按代码库分组 |
| 应用 | 已安装的包 |

### 3.3 接口

- `GET /api/sessions`：全部会话，带 `scenario`、`attention` 过滤。
- `GET /api/sessions/{id}`：记录 + 该界面需要的数据引用。
- `PATCH /api/sessions/{id}`：`level`、`muted`、`pinned`（仅拥有者令牌）。
- 事件流新增 `session.updated`、`session.removed`。
- 记得把 `sessions` 加进 `OWNED_RESOURCES`，并在 `core/api/routes/` 下新增契约文件，沿用现有 zod → OpenAPI → 生成客户端的流程（`npm run typecheck` 包含 `api:check`）。

## 4. 助手与派工

- **助手 = `AgentSpec`。** 不新增概念。绑定即 spec 上的 `runtimeId` + `model`。
- **派工解析**（要改的地方）：
  - `core/chief/stages/adaptive-plan.ts:312` 起帮手时，先按角色名和描述在拥有者的 spec 里找匹配项，找到就带上 `agentSpecId`；找不到才回落到匿名帮手。
  - `core/harness/dag-auto-verifier.ts` 的验证者同理。
  - `/api/chief/ask` 的请求体没有 `model` 字段（`core/api/routes/chief-and-ops.contract.ts:351-369`），不需要加；前台助手由会话决定。
- **前台与后台**：代码会话记录当前前台助手；其余在同一 run 里作为子会话，用现有的 `message_agent`、`post_board`、`handoff_to_agent`。
- **向你提问并等待**：复用审批通道，或移植 Orca 的决策门（调研：`orchestration-records.ts`，356 行）。
- **同一张设定（Q46）**：幕僚和每个助手的设定页是 `AgentSpec` 的同一组字段：程序（`runtimeId`）、模型、常驻指令、能用的技能（`skills`，`core/harness/agent-spec.ts:338`）、能读大脑的多少（`memoryScope`，`core/harness/agent-spec.ts:38`）、主动程度、名下的自动任务（spec 上已有 `triggers` 字段，同文件 :339）。幕僚今天没有 spec，模型直接取自角色路由（`core/main.ts:304-305`）；要给它一份自己的 spec，不再是特例。

第 3 步拿来的部分（调研，使用前复核）：

| 能力 | 来源 | 处理 |
|---|---|---|
| ACP 标准输入输出客户端 | Cindy `packages/maker-core/src/agents/acp/` 约 860 行 | 复制，对照现有 `core/runtime/acp-adapter.ts` 取长补短 |
| 约 20 个 Agent 的启动规格 | Orca `src/main/acp/launch/` | 作为数据移植 |
| 审批策略（允许/询问/拒绝，路径包含检查） | T3 Code `packages/provider-acp/src/server/clientPolicy.ts` 369 行 | 复制 |
| 检查点（临时索引 → `write-tree` → `commit-tree` → 隐藏引用） | T3 Code `apps/server/src/vcs/GitVcsDriver.ts` | 移植做法 |
| 编排表结构（运行、带依赖的任务、派发、九种消息、决策门） | Orca `src/main/runtime/orchestration/db/orchestration-records.ts` | 对照现有 harness 表移植差异 |
| 调度器（cron、例程、Webhook、PR 触发） | Cindy `packages/maker-scheduler` 约 8.2k 行，零运行时依赖 | 复制，在 SQLite 上实现它的存储接口 |

## 5. 场景包契约

### 5.1 清单（草案）

```jsonc
{
  "protocol": "supamec.scenario.v1",
  "id": "work",
  "name": "工作",
  "trust": "trusted-worker",            // data | declarative | sandboxed-ui | trusted-worker
  "sources": { "reads": ["im.*"], "brings": [] },
  "sessions": [
    { "kind": "person", "unit": "per-counterpart-per-source", "surface": "builtin:conversation" },
    { "kind": "group",  "unit": "per-stream",                 "surface": "builtin:conversation" }
  ],
  "assistants": [],                      // AgentSpec 预设
  "tools":   { "mcp": [] },              // MCP 服务器
  "actions": [{ "id": "reply", "audience": "from-session", "defaultLevel": "ask" }],
  "automations": [],                     // 见 7.2：什么时候 → 谁来做 → 结果去哪
  "skills":  []                          // SKILL.md 目录
}
```

### 5.2 与现有机制的对应

| 今天 | 迁移后 |
|---|---|
| 内置 `ScenarioPack`（`core/pack-ports.ts`） | 场景包的受信实现；`ScenarioPack` 接口收敛为清单 + 能力 |
| 连接器清单 + `ConnectorSetup` | 来源（第 6 节）；安装向导保留 |
| `supamec.app.v1` 应用 | `trust: data` 的场景包；四个目录应用逐个转换后删除旧格式 |
| 动态插件 `plugin.json` | `trusted-worker` 或 `sandboxed-ui` 场景包 |
| MCP 服务器、技能 | 不变 |

### 5.3 协议组成（调研）

| 部分 | 采用 |
|---|---|
| 工具 | MCP（核心已有客户端与服务端，`core/mcp/`） |
| 沙箱网页界面 | MCP Apps（`ui://` 资源，沙箱 iframe，postMessage 上的 JSON-RPC） |
| Agent | ACP v1 |
| 知识 | 技能文件格式 |
| 事件进入 | 保留 `observation.v1`，信封向 CloudEvents 1.0 靠拢 |
| 我们自己的薄规范 | 清单、会话、来源账号与凭据生命周期、审批与主动程度、自动任务 |

注意：MCP 留在 Node 核心里，Swift 只做渲染（调研：Swift 的 MCP SDK 落后于规范）。不要依赖 MCP sampling。

### 5.4 界面

- **第一层，内置原生**：`builtin:conversation`、`builtin:feed`、`builtin:board`、`builtin:review`、`builtin:canvas`、`builtin:table`、`builtin:page`。每个有固定的数据契约；契约按将来能映射到 A2UI 自定义目录来设计，但现在不依赖 A2UI。
- **第二层，沙箱网页**：包提供 `ui://` 资源，核心转发，只能调用本会话范围内的接口。网页端用官方的宿主桥；Mac 端最后用 WKWebView 实现宿主。

```ts
type SurfaceRef = { tier: 'builtin'; name: string } | { tier: 'web'; resource: string }
```

## 6. 来源

### 6.1 适配接口（草案）

沿用现有 `UserSessionConnector`（`core/ports.ts:42-68`）的形状，补上以本人身份发送和实时能力声明：

```ts
interface SourceAdapter {
  id: string                         // 'feishu.larkagentx' | 'feishu.cli' | 'dingtalk.dws' | 'wechat.reader' | …
  platform: string
  identity: 'owner' | 'bot'
  capabilities: { history: boolean; realtime: boolean; send: boolean; media: boolean }
  setup: ConnectorSetup              // 点击安装时的步骤
  risk?: { level: 'low' | 'medium' | 'high'; note: string }   // 市场里明示
  connect(ctx): UserSessionConnector & { write?(op): Promise<WriteResult> }
}
```

### 6.2 各来源（调研）

| 来源 | 机制 | 集成方式 | 风险 |
|---|---|---|---|
| `feishu.larkagentx` | 逆向的网页协议 | 现有 Python 桥（`packs/feishu/connectors/feishu/live.ts`） | 无许可证文件；有封号提示 |
| `feishu.cli` | 官方 `lark-cli --as user` | 现有命令封装（`packs/feishu/adapters/commands.ts`） | 低；跨租户发送有已知失败 |
| `dingtalk.dws` | 官方 `dws`：`event consume` 输出 NDJSON，`chat message send` | 旁路进程 | 低；需管理员开启 |
| `telegram.user` | MTProto 用户会话 | 现用的 `telegram` 包据调研已归档，换 mtcute 或 TDLib | 刷屏会被永久封禁 |
| `slack.user` | 用户令牌 + Socket Mode | 现有；放开 `write()` | 低 |
| `wechat.reader` | 本地数据库读取 | 旁路进程，本地 HTTP 或 MCP | 低；需一次性关闭再开启系统完整性保护来取密钥，跨版本脆弱 |
| `wechat.pad` | iPad 协议 | 自托管服务 + 扫码登录 | 高：首次登录后约一天内可能被强制下线，有封号风险 |
| `wechat.desktop` | 桌面自动化 | 计算机使用提供方 | 低；慢且脆 |
| `wecom.*` | 本地读取 + 桌面自动化 | 同上 | 低 |

适配层的基础用 Cindy 的 IM 包（调研：`packages/lizi-im`，约 2.7 万行，宿主注入存储与进程间通信）。它是机器人身份；上表里 `identity: 'owner'` 的来源作为独立适配器接在同一接口上。

### 6.3 发送

`packs/slack/connector.ts:250`、`packs/telegram/connector.ts:242` 的 `write()` 要实现真实发送。所有发送仍走 `OutboundGate`；等级解析见第 7 节。

## 7. 分身

### 7.1 主动程度 = 自主等级

界面上的五段条就是 `autonomyLevels`（`core/policy/autonomy.ts:13`）。解析顺序：

```
会话级 level（若设置） → 矩阵[动作][受众] → 出厂值
        之后一律取更严：红线、不可信输入、弱模型、大受众、首次联系
```

在 `resolveAutonomy`（`core/policy/autonomy.ts:106`）的输入里加一个 `sessionLevel`；现有的"只会降低"的封顶逻辑不变。场景包声明的每个动作成为矩阵里新的一行。

### 7.2 发言

| 部件 | 做法 | 参考（调研） |
|---|---|---|
| 会话内卡片 | 带现成草稿；"需要你"和"建议"两条通道；建议可忽略或 30 天内不再提 | Superhuman、Orca 的 Suggestions / Needs you |
| 幕僚简报 | 幕僚名下的一条自动任务（Q43）：每天两到三个固定批次，有明确结尾，每行链到会话；别的自动任务可以往里交一行 | Orca Bot 的首页与 Look around、Slack recap；批处理研究 |
| 沉默默认 | 判断"该不该说"的输出允许为空，空则不产生任何气泡 | OpenClaw 的 `HEARTBEAT_OK`、Hermes 的 `[SILENT]`；现有 `collapseNoResponse`（`core/proactivity/ambient-engagement.ts`） |
| 系统通知 | 只给最高一档 | 现有 `AttentionEngine`（`core/proactivity/attention.ts`） |

现有可复用：简报（`core/notifications/briefings.ts`）、注意力路由、环境参与的草稿生成（`core/bootstrap/proactivity.ts`）。新增的是把输出**落到会话**（用 3.2 的 `attribute`）。

**自动任务（Q44，草案）。** 不新建子系统：在现有例行任务（`core/pack-ports.ts:102` 的五种触发）上加"谁来做"和"结果去哪"。

```ts
interface Automation {
  id: string
  owner: string
  name: string
  by: string                         // AgentSpec id；幕僚也是一个
  when: RoutineTrigger               // 现有：cron | event | watch_diff | sla_due | daily_checkin
  instructions: string
  runsIn: 'new' | 'session'          // 每次新开，还是接着某个会话
  resultsTo: Array<'session' | 'briefing' | { chat: string } | 'none'>
  silentWhenIdle: boolean            // 默认 true：没有新事就不出声
  origin: 'builtin' | 'owner' | 'pack'
}
```

幕僚自带三条：简报、四处看看（只读，结果进"建议"）、夜间整理大脑（即现有 dream，结果进"学习动态"）。现有按配置定时的简报任务（`core/notifications/briefing-store.ts:171`）改成第一条的实现；没人读的统一简报对象（`core/bootstrap/proactivity.ts:214-218`）并入或删除。接口沿用 `routines` 资源，列表支持按 `by` 过滤（助手设定里看自己的，幕僚首页看全部）。

### 7.3 计算机使用

- 默认提供方：把 Orca 的 Swift 包（调研：`native/computer-use-macos`，约 9.9k 行，只依赖系统框架）复制进 Mac 客户端，改掉其中写死的 bundle id。
- 可选提供方：Freefall 的 MCP 服务器（`freefall mcp`），走现有 MCP 客户端。
- 在矩阵里是独立的一行动作，按应用加白名单。

## 8. 大脑

| 能力 | 做法 |
|---|---|
| 存储 | 保留现有 Markdown + SQLite 双脑和双时态声明表 |
| 混合排序 | 移植 gbrain 的融合参数（调研：RRF k=60、编译事实加权、反向链接加权）到 `core/knowledge/memory/router-lanes.ts` |
| 向量通道 | `sqlite-vec` + 本地嵌入模型，作为多一条通道而不是替换（调研：需验证在 `node:sqlite` 下加载扩展） |
| 摄取 | 复制 gbrain 的文档转换器与分块器；新增文件夹/仓库导入；放开 2 万字符上限改为分块 |
| 事实失效 | 被推翻的事实关闭有效期而不删除（Graphiti 的规则）；表里已有 `t_valid_from/to` |
| 巩固 | 在现有 dream（`core/knowledge/dream*.ts`）里加确定性的晋升阈值（OpenClaw 的做法） |
| 人物页 | 摘要 + 只追加的证据日志 |
| 聊天分诊 | 改为走 `MemoryRouter`，不再直接读 `MEMORY.md` 前 4 KB（`core/derive/chat-intake-memory.ts:81`） |
| 回放运行器 | 新写：把记录的任务在"带候选"和"不带候选"两种条件下重跑，实现 `CounterfactualRunner`（`core/learning/replay.ts:18`）和 `SkillEpisodeRunner`（`core/learning/skill-gate.ts:51`） |
| 晋升调用方 | 在生产路径里调用 `propose/promote`；把 `skillEpisodeRunner` 传进 `EvolutionService`（`core/knowledge/evolution/service.ts:69`） |
| 清理 | 删除 `core/knowledge/gbrain-adapter.ts` 的外部子进程后端；界面与文档不出现 gbrain |
| 技能发现（Q41） | 扫描根（`core/skills/parse.ts:75-86`）加上 `~/.agents/skills`、各 CLI 自己的文件夹、每个代码库里的 `.agents/skills` 与 `.claude/skills`、场景包带来的。各 CLI 的文件夹表取自 Orca（调研，MIT） |
| 技能写入（Q41） | 自带的和学会的技能，正本写到 `~/.agents/skills/<名字>`，对不读共享文件夹的程序做链接，不能链接时复制；只改写没被人动过的副本，其余先备份（Orca 的做法）。候选不再写进加载器读不到的 `candidates/` |
| 技能接口 | 新增 `skills` 资源：列表（名字、说明、来源、路径、谁能用）、按助手启停；登记到 `core/api/context.ts:416` |
| 三个范围（Q42） | 同一存储上的筛选：关于你（`system/*.md` 与偏好）、挂在会话上的知识（页面的主题与项目字段对上会话 id）、助手笔记（按 spec id）。新增页面列表接口和"取某个会话那一片"的接口 |
| 学习动态 | 把提议、学习记录、偏好、整理差异这几个现有资源合成一条按时间排的读取接口，每条带撤回动作 |

### 人员模块接口（草案，由工作场景提供，可缺省）

```ts
interface PeopleDirectory {
  resolve(source: string, handle: string): PersonCard | null      // 显示名、头像、头衔、组织
  rank(handles: string[]): string[]                               // 只是顺序，不是绝对分数
  context(handle: string, tokenBudget: number): string            // 给模型的上下文
  openWith(handle: string): { waitingOnMe: number; waitingOnThem: number }
  observe(participant: Participant): void
  version(): string                                               // 缓存失效
}
```

迁出步骤：`router.ts:108` 和 `perception/engine.ts:91` 的构造改为注入；`timers-and-routines.ts:423` 的投影定时器移进包；`shared-matter.ts:38` 的 SQL 关联改走接口。接入方式参照 `VoiceCapability`（`core/pack-ports.ts:283-285`）：第一个提供者生效，没有就用空实现。

## 9. 客户端

- **网页端先行。** 唯一的数据缝是 `createDeskApi`；新增 `/desk/sessions` 读取后，侧栏由会话列表驱动。
- **原型怎么折叠进去**：`clients/supamec-web/prototype/sessions.js` 里的几块（侧栏重组、右侧应用、主动程度条、大脑、自动任务、同一张设定、设置与市场）在产品负责人修改定稿后，重写进 `public/app.js` 的 `renderSidebar` 与 `renderStage`，样式并入 `styles.css`；原型目录随后移到一个弃用分支，不留在 main。
- **随旧页面一起去掉，不迁移**：独立的"我"空间（`me-ui.js` 自带的侧栏）、记忆与技能抽屉（`app.js:334`）、报纸式简报弹层（`app.js:1838`）、`agent:` 页面、第 13.4 节列的写死与无效界面。
- **界面渲染器**：按 `SurfaceRef` 分发到内置视图或 MCP Apps 宿主。
- **Mac 端最后**：`SuperRoute`（`clients/supamec-mac/Sources/SupaMecClient/Stores/SuperAgentModels+Assets.swift:21`）换成会话列表 + 界面渲染器。

## 10. 分步与验收

| 步 | 内容 | 验收（在产品负责人机器上能看到什么） | 状态 |
|---|---|---|---|
| 2 外壳 | 按定稿的原型重建网页端侧栏与各应用 | 对着演示数据，布局 A、三张置顶卡、各应用、大脑四页、同一张设定、设置与市场、主动程度条与原型一致；没有"我"空间；原有动效、画布、拖拽派工不变 | VERIFIED。演示数据与原型逐页核对，33 页剩余差异归于数据或 07 的决定。真实 Core 上中英各 14 项交互通过，另核四个新增项。列表与画布对同一任务分别派工，两个 ACP 执行重启后都在。见 [网页逐页表](../../.audit/session-model/codex2-web-pages.md) 和 [派工记录](../../.audit/session-model/codex2-final-2/run.txt) |
| 3 拿来 | ACP 客户端与启动规格、审批策略、检查点、编排表差异、调度器 | 用一个 ACP Agent 跑一次任务：能启动、审批落库、可回滚检查点 | VERIFIED。网页启动 ACP 编辑，批准前文件不变，批准后审批落库并消费，回滚与重启后字节均与原始文件一致。见 [五次独立读回](../../.audit/session-model/codex2-final-3/lifecycle.json) |
| 4 会话 | 会话记录、提供者、接口、事件；助手绑定与派工解析 | `GET /api/sessions` 返回全部类型；把"研究员"绑到一个模型后，蜂群帮手用的是它的模型 | VERIFIED。八类共 13 个会话，逐个核对详情。网页改绑后，蜂群的研究员实际使用 fixture-b，分析师仍为 fixture-a。见 [列表与帮手执行](../../.audit/session-model/codex2-final-4/run.txt) |
| 5 场景包 | 清单、SDK、信任等级；GitHub 与工作转换；删旧格式 | 连接 GitHub 后出现一个会话；四个目录应用以新格式运行；旧加载器已删 | VERIFIED。GitHub 从空归档到安装、重复安装、重启和断开依次为 0、1、1、1、0 个连接会话。新格式四包 5 个事件触发 7 次运行，重复输入未重复执行。见 [连接](../../.audit/session-model/codex2-final-5/snapshots.json)、[四包](../../.audit/session-model/codex2-final-5catalog/run.txt) 与 [旧加载器检查](../../.audit/session-model/codex2-old-signed.txt) |
| 6 来源 | 来源市场、适配层、各 IM 来源 | 点击安装一个来源后，该平台的人和群成为会话；Slack 能在设定等级下发出 | VERIFIED。网页安装本机模拟 Slack 来源后出现一人一群。只看时被拒，询问取消时无写入，批准后对端回读一条，重启重放仍一条，群为零。见 [实测记录](../../.audit/session-model/codex2-final-6/run.txt) |
| 7 分身 | 通道、自动任务（简报是第一条）、会话级等级、计算机使用 | 一条真实消息在对应会话里出现带草稿的卡片；把某人调到"自动 · 可撤回"后出现撤回窗口；给一个助手建一条自动任务，结果落在它的会话里并在简报里占一行 | VERIFIED。实时模拟入站生成同会话草稿。网页撤回未写入，离开会话计时为零，完整可见 61,661 毫秒后恰有一条回执。调度器先运行研究员任务，再生成简报，唯一一行回到同一助手。见 [可见时间线](../../.audit/session-model/codex2-final-7/timeline.json) 和 [自动任务](../../.audit/session-model/codex2-final-7cron/run.txt) |
| 8 大脑 | 排序、摄取、巩固、人物、回放、晋升；技能发现与写入；三个范围 | 拖入一个文件夹后能带引用回答；一条技能经回放验证后自动生效并可回滚；在 CLI 里装的一个技能出现在大脑的技能页，学会的技能在 CLI 里也能用 | VERIFIED。网页跨会话投放目录，回答引用第 7 段原文第 432 行，另一会话无权读取。CLI 双向发现，6 个留出案例回放全胜，Core 第 9 次使用新规则，撤回后第 10 次恢复原流程。CLI 选用技能后把全文送入隔离的本机测试请求，未选时不含正文。见 [引用](../../.audit/session-model/codex2-final-8/citation.png)、[回放与撤回](../../.audit/session-model/codex2-final-8skill/run.txt) 和 [CLI 正反对照](../../.audit/session-model/codex2-cli-content.txt) |
| 9 验证与 Mac | 模拟交易包；Mac 外壳 | 一个外部风格的包带自己的界面运行，下单动作过闸门；Mac 端与网页端一致 | VERIFIED。签名模拟包在两端中英文自带界面各运行一次，四库均为拒绝单无提交、红线确认后另一单有一张模拟回执。Mac 双语 72 次场景通过。按会话、权限、操作结果对齐，设定保存、措辞、窗口及后台暂停有原生差异，前台与真实来源需本人核对。见 [账本](../../.audit/session-model/codex2-paper-converged.json)、[原生验证](../../.audit/session-model/codex2-native.md)、[33 页逐项表](../../.audit/session-model/codex2-mac-pages.md) 和 [所有者复测](../../.audit/session-model/codex2-owner.md) |

## 11. 风险与未核实项

- 调研里的仓库路径、行数、版本、许可证没有逐项复核；复制代码前在对应仓库确认 LICENSE 与 NOTICE 要求。
- `sqlite-vec` 在 `node:sqlite` 下加载、`@pierre/diffs` 脱离 React 使用，都是推断。
- 微信本地读取在当前 4.1.x 版本上能否取到密钥，资料里没有定论。
- `telegram` 包"已归档"来自调研，我没能复核（当时被 GitHub 限流）。
- gbrain 上游约每天五个版本，按一次性快照对待，不跟随上游。
- 文档里提到的 `allowLarkxAutoSend` 开关在代码里没有任何读取点（只出现在 `docs/IM-PROTOCOL.md:25`、`packs/feishu/manifest.ts:27` 和一处注释），做来源时一并理清。

## 12. 开发约定

- 开发在新会话里进行，充分使用本机的 pstack 技能（如 `architect`、`poteto-mode`、`blast-radius`、`interrogate`、`statechart`、`tdd`、`typescript-best-practices`）来细化架构和保证质量。
- 不提交、不推送，除非产品负责人要求。过程中只做类型检查（`npm run typecheck`、`swift build`），不跑测试套件；由产品负责人在自己机器上实测。
- 界面改动先在 `clients/supamec-web/prototype/` 里做，定稿后再动正式文件。
- 每个能力先找成熟的现成实现来整合，再考虑自己写。
- 冻结而不删除的既有决定仍然有效，见 [../FROZEN.md](../FROZEN.md)。

## 13. 复查发现（2026-12-17）

对应设计记录第 16 节（Q40–Q46，已确认）。**已读** = 我对着源码读过；**调研** = 来自只读调研，未逐项复核，动手前先确认。

### 13.1 技能

| 发现 | 位置 | 核实 |
|---|---|---|
| 核心已有技能支持：`<名字>/SKILL.md`，提示词里放名字与说明，全文按需加载 | `core/skills/parse.ts`、`core/skills/loader.ts`、`core/skills/tools.ts` | 已读（扫描根）；其余调研 |
| 只扫四处：`<工作区>/.agents/skills`、`<工作区>/.mec/skills`、`~/.mec/skills`、内置的一个手册 | `core/skills/parse.ts:75-86`，`core/storage/paths.ts:59` | 已读 |
| 不读任何 CLI 自己的技能文件夹，也不读 `~/.agents/skills` | 全库检索，唯一命中是反方向的写入 `core/knowledge/context-pack.ts:12,137-148`（写进工作树的 `.claude/skills`） | 已读 |
| 没有 `/api/skills` 路由；网页端"技能"页列的是助手规格，Mac 的技能页是内存里的演示数据 | `clients/supamec-web/public/app.js:340-341`，`data/me-model.js:3-4,56`；`clients/supamec-mac/.../MeSkillsViews.swift:160` | 网页端已读；Mac 调研 |
| ACP Agent 的提示词里有技能清单，但挂给它的服务器只有传入技能加载器时才带 `read_skill` | `core/mcp/server/core-server.ts:118-128`，`core/harness/runner/external-runtime.ts:51-62`，`core/mcp/server/cli-mount.ts:63` | 分支已读；"实际没有传入"是调研结论（`core/mcp/stdio.ts:199-211`） |
| 自动晋升永远过不了：演进服务创建时没有回放运行器 | `core/bootstrap/runtime.ts:447-456`，`core/learning/skill-gate.ts:64` | 已读 |
| 夜间整理产生的候选技能写在 `~/.mec/skills/candidates/`，加载器只看一层，读不到 | `core/knowledge/curator/skill-distiller.ts:185-249` | 调研 |
| 每周那一轮自动晋升失败后，可能把夜间那一轮开给你的提议置为已忽略 | `core/knowledge/curator/skill-distiller.ts:367-390,569-579` | 调研，且是推断，需复现 |

改法（第 8 步"大脑"里做）：扫描根加上共享文件夹和各 CLI 的文件夹，表可以直接取自 Orca 的 `src/shared/skills/installation/skill-install-providers.ts` 与 `src/main/skills/discovery/skill-discovery-sources.ts`（MIT）；学会的技能正本写到共享文件夹并对 Claude Code 做链接（Orca 的 `bundled-skill-targets.ts`、`bundled-skill-plan.ts` 是同一做法）；新增 `skills` 资源并登记到 `core/api/context.ts:416`。

### 13.2 记忆

| 发现 | 位置 | 核实 |
|---|---|---|
| 两个 Markdown 大脑（工作、私密），各是一个 git 仓库；种子文件是 `SOUL.md`、`MEMORY.md`、`ARCHIVE.md`、`system/*.md`，以及空的 `pages/`、`people/` | `core/knowledge/memfs.ts:129-178` | 已读 |
| `MEMORY.md` 是自动重建的索引，不是内容 | `core/knowledge/dual-brain.ts:452`，`dual-brain-pages.ts:539-668` | 调研 |
| 事实另存在 SQLite（`kb_claims`），偏好、人物、整理日志、学习账本各有表 | `core/storage` 迁移 034、041、057、060、063 | 调研 |
| 网页端的"Memory.md / Soul.md / Identity.md"是浏览器用 `GET /api/memory` 拼出来的虚拟文件；页面、文件、技能写死为空 | `clients/supamec-web/public/data/me-model.js:12,43-56` | 已读 |
| 没有列出页面的接口；Mac 调 `GET /api/memory/pages` 会落到 404 | `core/api/routes/memory.ts:304,496` | 调研 |
| Mac 保存页面发的是 `{markdown}`，被严格模式的校验拒绝，错误被 `try?` 吞掉 | `core/api/schemas.ts:445-461`，Mac `Operations.swift:519-524` | 调研 |
| 范围：每人一对大脑，没有按会话、场景、人的记忆；助手规格上有 `memoryScope`（`owner / work / run / none`） | `core/harness/agent-spec.ts:38` | 已读 |
| 人物页写入函数没有运行时调用方；人物投影只写表，对应的页面文件不存在 | `core/knowledge/people-index.ts:248-262,413` | 调研 |
| 聊天分诊拿不到大脑目录（与第 1 节"聊天分诊绕过检索"是同一件事） | `core/bootstrap/main-worker.ts:50-56` | 已读（此处确实没有传入） |
| 这台机器上没有 `~/.mec`，即没有跑过带真实状态的核心 | 本机 | 已读 |

要补的：页面列表接口；把"关于你 / 挂在会话上的知识 / 助手笔记"三个范围做成同一存储上的筛选（页面已有主题与项目字段）；每个会话取自己那一片的接口。

### 13.3 简报

| 发现 | 位置 | 核实 |
|---|---|---|
| 简报是核心里一个固定的定时任务，默认 09:00、13:30、18:30，对待办账本做差分，不调用模型 | `core/notifications/briefing-store.ts:171`，`core/bootstrap/main-config.ts`（`briefingTimes`） | 已读 |
| 它不属于幕僚，也不是通用机制：场景包契约里没有简报能力，只能登记例行任务（`cron / event / watch_diff / sla_due / daily_checkin`） | `core/pack-ports.ts:102,278-281` | 已读 |
| 还有第二个"统一简报"对象，创建时没给数据库也没给摘要函数，只发一个事件，没有任何客户端读 | `core/bootstrap/proactivity.ts:214-218` | 已读 |
| 网页端的"期"是浏览器拼的：标题、"最该处理"、"安静处理"都按当前状态算，所以往期都显示今天的样子 | `clients/supamec-web/public/data/desk-model.js:256-294` | 已读 |
| "收进晚间简报"与"明早 09:30"发的是同一个请求 | `clients/supamec-web/public/app.js:1253-1255` | 调研 |
| 首页"帮你省了 N 条"是写死的 `max(12, n + 14)` | `clients/supamec-web/public/app.js:1571` | 已读 |

改法（第 7 步"分身"里做）：简报改为幕僚名下的一条例行任务，走现有的例行任务调度；例行任务增加"结果去哪"字段（本会话 / 简报里一行 / 某个聊天 / 不出声），形状可参照 Orca 的 `src/shared/automation-bot-target.ts`（`runsIn`、`resultsTo`）与 Cindy 调度器的 `silentWhenIdle`；删掉没人读的统一简报对象或并入。

### 13.4 客户端

| 发现 | 位置 | 核实 |
|---|---|---|
| 网页端"我"只有三段（记忆、自动任务、连接），Mac 有七段，且 Mac 的"连接器"里还放着模型、自主明细表、学习 | `clients/supamec-web/public/me-ui.js:379-387`；Mac `SuperAgentModels+Assets.swift:28`，`MeConnectorsAndPolicyViews.swift:40-44` | 已读 |
| 两条派工路径：从待办派出的带来源引用，从助手页或派工弹层派出的不带，于是任务和会话对不上 | `clients/supamec-web/public/data/actions.js:134-141` | 已读 |
| 按 Esc 会抛错：引用了不存在的 `modal-merge` | `clients/supamec-web/public/app.js:2571` | 已读 |
| 同一个助手有两个页面（`agent:` 与 `runtime:`） | `clients/supamec-web/public/app.js:1994`，`runtime-ui.js:751` | 调研 |
| 写死或无效的界面：若干设置开关存了不读；"编辑 Memory.md"打开的是只读框；头像设定说写入 Identity.md 实际写本地存储 | `me-ui.js:957,1594`，`data/actions.js:114` | 调研 |

重建外壳（第 2 步）时这些随旧页面一起去掉，不迁移。

### 13.5 核心有、界面没有的能力

没有任何客户端调用（调研，按生成的接口封装与路径片段检索，动态拼接的调用可能漏）：`models/providers`、`workspace`、`observe`、`ambient`、`GET /funnel`、`policy/elevations`、`outbound/settings`、`outbound/breaker`、助手规格的 `revisions / rollback / dry-run`、运行的 `board` 与任务核验、`memory/search`、`memory/claims`、`entities`。

只有 Mac 调用、网页端没有：`proposals`、`learnings`、`learning`、`preferences`、`policy`、`apps`、`mcp`、`packs`、`plugins`、`setup`、`remote`、`voice`、`presence`、`kb`。

归到哪里见设计记录 16.7。

### 13.6 外部做法（调研）

| 产品 | 技能 | 记忆 | 自动任务 |
|---|---|---|---|
| Orca | 不自建库：扫描各 CLI 的文件夹；自带技能写进 `~/.agents/skills` 再链接 | 普通会话不碰；Bot 各有 `SOUL.md`、`MEMORY.md`（启动时只载入前 200 行）、`memory/` | 全局一页 + 每个 Bot 的首页；结果去向可选 |
| Cindy | 扫描各 CLI 的文件夹；"学会"的写进 `~/.agents/skills` | 自己的存储，范围分 用户 / 项目 / 伙伴 | 侧栏一页 + 每个伙伴；可设"空闲时不出声" |
| T3 Code | 只沿用，可按名字停用 | 没有 | 设置里；结果落在一个线程 |

本机可见的佐证（已读）：`~/.agents/skills/orca-computer-use` 是正本，`~/.claude/skills/orca-computer-use` 是指向它的链接。

各 CLI 读哪些文件夹、Hermes 与 OpenClaw 的细节、ChatGPT 把每日推送并入定时任务，这几项只看到了搜索摘录，没能打开原页面，按未核实对待。
