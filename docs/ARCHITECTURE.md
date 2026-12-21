# SupaMec 架构

SupaMec 在用户的 Mac 上运行。Swift 客户端显示收件箱、工作台和审批状态。本机 Node.js 守护进程 Core 接收来源事件、保存任务状态并决定何时执行动作。场景包提供飞书、Git、日历、研究和语音等能力。工作区、来源账户、模型和外发渠道各有自己的授权范围。[守护进程入口](../core/main.ts) · [场景包](../packs/) · [原生客户端](../clients/supamec-mac/)

## 进程与数据

IM 是可选输入。宿主把[声明式应用](APP-MARKET.md)编译为现有的 ScenarioPack 和 AgentSpec。来源、执行和验收各有独立的授权与证据。代码构建和模拟账本通过同一套观测协议接入。

独立进程可以[提交事件或查询回执](LOCAL-APP-PROTOCOL.md)，文件轮询和 API 共享一条版本记录。宿主在派工前固定已批准路线，按权限调用[本地工作流](LOCAL-WORKFLOWS.md)。沙箱和台账核验逻辑在场景包内，Core 仅保管派工进度、验收证据和策略版本。工具写入以实体为目标，工作区变动保留文件来源，均不会生成模拟聊天或计入人工回复学习。

| 边界 | 持有的数据或资源 | 调用关系 |
|---|---|---|
| Mac 客户端 | 窗口状态、编辑中的草稿、系统权限 | 通过回环 HTTP 请求 Core，通过 SSE 接收更新。访问需要身份的接口时传入对应令牌。 |
| Core 组合根 | 当前配置、启用的包、连接器、模型路由、数据库和后台任务 | `createSuperAgentDaemon` 组装运行时。Core 默认监听回环端口 8766，HTTP API 和 MCP 提供不同的客户端入口。 |
| SQLite 与知识库 | 事件、同步游标、待办、运行记录、外发意图，以及工作和私有知识页 | 默认状态根是 `~/.mec/`，主库是 `super-agent.sqlite`。工作脑和私有脑各使用独立目录。 |
| 场景包与执行端 | 连接器、工具、渠道 writer、语音或 webhook 能力 | 包提供领域逻辑。Core 决定启用哪些能力，并向受限执行端传递本次任务获准使用的资源。 |

包清单中的权限请求由宿主裁定。对未受信插件，宿主控制工具、文件和网络授权，校验包目录完整性，并限制 MCP 可执行文件的来源。子进程使用的临时会话令牌和代理占位凭据由宿主注入。[插件加载](../packs/scenario-loader.ts) · [安全模块](../core/security/) · [执行沙箱](../core/runtime/sandbox/)

## 一条承诺怎样成为可核销的待办

1. 连接器把来源变化转换为 `Change`。消息、会话和实体通过 `Ref` 保留平台、租户和原始标识。Core 将事件和游标持久化，供断线补取和重启后继续处理。[领域类型](../core/domain.ts) · [存储实现](../core/storage/)
2. 卡片识别器和聊天处理器从事件提取责任人、期限和来源证据。`UnifiedLoopLedger` 记录待办状态，`AttentionEngine` 根据在场状态、打扰预算和历史反馈评估提醒。桌面可以展示事项，允许用户延后或处理。[识别与处置](../core/derive/) · [待办与打扰](../core/proactivity/)
3. 用户直接委托工作，或已授权的例程触发工作时，Chief 组织上下文、计划、执行和验证。Harness 管理运行、子会话、任务和结果回传。模型读取记忆时受数据范围约束。私有风格和私域规则带有 L4 标记，本轮未引用的知识页不获得正向归因。[Chief](../core/chief/) · [Harness](../core/harness/) · [记忆检索与归因](../core/knowledge/memory/)
4. 如需登记日历或发消息，Core 将外发意图交给 `OutboundGate`。提交钩子改写草稿后要重新检查红线。目标关系缺失时按首次联系处理。渠道 writer 执行授权动作。外部结果不明时，Core 可按幂等键调用渠道核对接口。核销事项所需的证据取决于原任务，例如日历事件的账户、UID 与起止时间。[外发模块](../core/outbound/) · [跨源事项测试](../core/test/shared-matter.test.ts)

## 收敛决策与落地条件

各阶段的设计理由见 [ADR](adr/)，验证结果见[能力验收](SUPERAGENT-ACCEPTANCE.md)。

| 范围 | 当前实现 | 验收条件 |
|---|---|---|
| 场景包与引擎实例 | `main.ts` 注入内置包及动态加载工厂，包通过 [SDK](../core/sdk/) 声明能力。每个引擎的 [CoreContext](../core/context.ts) 持有自己的命令权限、读槽、预算和订阅。 | 架构检查覆盖导入方向及模块级可变状态。双引擎用相同 owner 访问各自的工作区，关闭一个后，另一个可以继续检索并处理委派。 |
| 感知、判断与提醒 | 来源事件与语音转写进入 [Core 感知流水线](../core/perception/pipeline.ts)。确定性识别后，需要模型的聊天和群观察共享按授权版本保存的判断。漏斗决定处置，AttentionEngine 决定提醒或延迟。 | 真实入口测试覆盖两种抵达顺序、并发、授权变更、专注期延迟与定时冲刷。 |
| 待办、事实与检索 | [UnifiedLoopLedger](../core/proactivity/unified-loops.ts) 写待办，obligation 提供来源证据。[ClaimsStore](../core/knowledge/claims-store.ts) 保存事实与版本，[MemoryRouter](../core/knowledge/memory/router.ts) 提供检索及可见性检查。 | 架构测试限制 SQL 的归属。迁移 050 保留旧提醒、事实修订、引用及待办原始行，在旧库副本上验证重跑。 |
| API 与文件归属 | HTTP、API 路由和 MCP 分别有装配入口，仓库实施 800 行文件限制。 | Phase 5 由 `api/router.ts` 统一挂载路由。按职责合并或拆分文件，删除纯转发文件，最大长度改为 1500 行。 |

## 升级已有安装

Core 输出规范的 `MEC_*` 环境变量和 `X-MEC-*` 请求头。上一版输入有一个版本的兼容期。历史 Ref 在解码时解析平台别名，数据库保留原有标识。旧工作树目录的迁移会修复 Git 注册关系。桌面应用使用 `com.supamec.mac`，首次启动迁移已有偏好并提示确认系统权限。[Core 兼容层](../core/bootstrap/legacy-compat.ts) · [工作树迁移](../core/workspace/worktree-migration.ts) · [桌面迁移](../clients/supamec-mac/Sources/SupaMecClient/DesktopMigration.swift)

Core 在执行待应用的主库迁移前创建带原版本标识的 SQLite 备份。迁移验收分别使用回放夹具和真实库的只读快照，在临时副本上检查表行数、外键、数据库完整性和二次运行结果。[迁移入口](../core/storage/migrate.ts) · [副本验证脚本](../scripts/verify-migrations.ts)
