# SupaMec 架构

SupaMec 在本机保存状态。Mac 和网页共用一个 Node 24 Core。Core 决定读取范围、执行权限和结果如何落账，用户选定的智能体负责理解上下文与生成回答。用[交接记录](ARCHITECTURE-HANDOFF.md)查改动和验证入口，用[真机清单](VERIFICATION.md)核对界面行为。

## 进程和数据边界

| 入口 | 职责 |
|---|---|
| [Mac](../clients/supamec-mac/) 和 [Web](../clients/supamec-web/) | 展示会话、事项、建议和审批，提交用户选定的版本。默认通过回环地址 `127.0.0.1:8766` 访问 Core。网页开发服务器代为附加本机令牌。 |
| [Core 入口](../core/main.ts) 和[运行时](../core/bootstrap/runtime.ts) | 建立各实例的 [CoreContext](../core/context.ts)，装配[来源与收件箱](../core/bootstrap/inbox-arrivals.ts)、[智能体和助手](../core/bootstrap/harness-and-chief.ts)、[目录应用](../core/bootstrap/apps.ts)。[HTTP](../core/api/router.ts) 和 [MCP](../core/mcp/server/) 共用权限与数据服务。 |
| [存储](../core/storage/) 和[知识库](../core/knowledge/) | 默认目录 `~/.mec`。`super-agent.sqlite` 保存事件、消费进度、事项、任务、发送意图和回执。工作脑和私有脑分开保存页面，读取受调用身份、敏感度和记忆开关约束。 |
| [场景包](../packs/catalog.ts) 与 [SDK](../core/sdk/) | 包提供来源、渠道和领域工具。宿主授予资源并执行权限检查。语音模块只在选用语音包时加载。 |

## 一条消息到一份收据

1. [来源运行器](../core/connectors/source-runner.ts) 区分[历史读取范围](../core/connectors/source-history.ts)与连接后的实时变化。事件标识、游标和轮询回查区间持久化。迟到消息可以跨重启补入，[收件箱](../core/connectors/unified-inbox.ts)按消息去重并检查授权版本。
2. [阅读任务](../core/reading/work.ts)记录判断、细读、等待和重试。[会话处理](../core/derive/chat-worker.ts)以引用原文的判断形成建议。重新登录后按新授权处理未完成的到达记录。无法交接时，用户能看到等待原因。
3. [事项账本](../core/personal/matters.ts)管理依赖、办结与重开。[个人账本](../core/personal/ledger.ts)按事项状态呈现待办，来源记录提供文字和证据。见[决策 0013](adr/0013-matter-state.md)。
4. [草稿与批准](../core/outbound/gate.ts)绑定会话版本和目标。[自动发送](../core/outbound/gate-auto-send.ts)检查主动程度和撤回窗口。[认领与发送](../core/outbound/gate-send.ts)共用[意图存储](../core/outbound/intents.ts)。最后一次渠道写入前复核时效、前置事项与会话授权。追问遇到同一轮待发答复时让位。
5. 渠道确认后记录结果。回执丢失时通过原渠道核对，未能确定则保留给用户处理，不自动重发。发出消息和事项办结分别记录。改稿学习通过确认记录取得两版文字，由[文风学习器](../core/knowledge/curator/style-learner.ts)在许可范围内提炼可复用偏好。[学习动态](../core/api/routes/learning-feed.ts)区分已应用、建议和历史，确认已读不会修改权限或锁定页面。

## 执行和授权

- [智能体连接](../core/api/routes/connections.ts)管理思考、阅读与对照用途。[Mec](../core/chief/acp-turn.ts) 和[助手](../core/harness/runner/)通过 ACP 执行。连接不可用时提示用户处理。Core 保留[连接设置、计价和预算](../core/model/)。后台阅读遵守用户对连接用途和订阅使用的选择。
- [派工](../core/harness/)分别记录每个任务、助手会话和检查点。部分启动失败时保留其他任务，重启时缺少原任务记录的助手进入受阻状态。[独立核验](../core/chief/host-facts.ts)依据工具执行事实和独立收据。
- [目录应用](APP-DISTRIBUTION.md)以 `supamec.app.v2` 运行。[动作授权](../core/extensions/app-action-gate.ts)绑定已批准的快照，[工作进程](../core/extensions/app-process-host.ts)在手动停止或切换权限前等候在途动作结束。紧急停用或进程中断后保留未决收据。旧版应用记录归档到 `retired/`。

## 生命周期

[移除来源](../core/storage/source-erasure.ts)会删除来源归档及仅由它支撑的派生数据。已发回复、智能体会话、已发布的自动任务结果和大脑页面中独立保存的内容仍保留。停用自定义来源会停止读取，保留原有数据。

[主库迁移](../core/storage/migrations/)在应用待执行的迁移前备份现有数据库。默认使用密钥文件的 Mac 会在验证[保险库](../core/security/vault.ts)可读后迁到登录钥匙串。移动状态目录时保留 `vault.keychain.id`，降级前按[回退说明](VAULT-UPGRADE.md)准备旧版密钥文件。
