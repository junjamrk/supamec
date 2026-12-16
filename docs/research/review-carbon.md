# supamec v2 研究对抗性评审报告（Carbon Review）

- **评审结论**：`ISSUES`（核心方向与 Event Sourcing + Freshness 骨架成立，但三份研究稿之间及与 Settled Decisions 存在 **10 处结构性矛盾**、**7 项外部规范 / 本地 CLI 事实错误** 与 **7 个会导致实现卡死的规范缺口**，进入编码前必须按 §4 的统一最小契约收敛）。
- **评审范围**：`docs/research/memory-architecture.md`、`docs/research/source-protocol.md`、`docs/research/triage-ux.md`（提交 `d242f8a`）。
- **核验基准**：项目 Settled Decisions、公开协议一手规范（MCP、A2A、ACP、Matrix、Feishu Open Platform、Codex App Server、SQLite FTS5、RFC 9111/5861），以及本机静态 CLI 元数据（`codex-cli 0.172.0`、`lark-cli 1.0.100`、`bytedcli 0.207.0`、`sqlite3 3.51.0`）。

---

## 1. 跨文档与 Settled Decisions 之间的矛盾

### 1.1 `Source / Capability / Agent` 三元切分 vs 扁平 `source` 表
- **Settled Decision**：严格拆分 **Source**（会话与消息网络：Feishu IM、Slack、peer network、Codex app-server）、**Capability**（对业务实体的类型化 `Query/Act`：`bytedcli`、`lark-cli`、`git`）与 **Agent**（会话中的具名 participant，按 owner grants 暴露受限 capability）。
- **`memory-architecture.md`（§3 L59–62, L88–93, L197）**：将三者混入单一 `source` 表，`CHECK (kind IN ('cli','im','calendar','peer_agent','code_agent','user'))`，让 `probe_spec.source_id` 外键直接指向该表并存储裸 `command TEXT` 模板，且在 L197 声称 *"Peer agents and code agents are just `source` rows"*。
- **`source-protocol.md`（§1 L9–17, §3 L85–94, L216, L260）**：将三者拆成互斥 `Manifest.kind: "source" | "capability" | "agent"`，明确禁止任意命令模板（L260）；但 L17 又试图兼容旧表说 *"Observation.source 可以指向 Capability 实例"*——若沿用 `memory-architecture.md` 的外键和 `CHECK` 约束，写入 `kind='capability'` 会直接在 SQLite 层报错。

### 1.2 `Observation` 粒度、外键目标与 `trust` 归属冲突
- **`memory-architecture.md`（§3 L61, L104–126）**：
  - **实体整包快照**：每行 `observation` 存实体的完整归一化 JSON `fields` + `fields_hash`；`entity_state` 对每个 `entity_id` 只维护**唯一** `observation_id`、`last_confirmed_at` 与 `fresh_until / swr_until / sie_until`。
  - **静态表级 `trust`**：`trust` 定义在 `source` 表上（`'authoritative' | 'reported' | 'inferred'`），`observation` 表自身没有 `trust`、`observer` 或 `principal` 列。
- **`source-protocol.md`（§3.3 L210–222, L262, §4 L368, §5.3 L419–423）**：
  - **单字段元组**：`Observation` 接口定义为单字段 `{ subject, field, value, ttl_s, observer, source }`，且 §4 L368 要求 *"按实体、字段、principal、投影与 SoR revision 折叠"*。当 peer 在群里只披露单字段 `http.status=500`（L420），而本机查出完整 trace 字段时，`memory-architecture.md` 的整实体单行 `entity_state` 既无法并存局部字段新鲜度，也无法防止 `reported` 观测覆盖 `authoritative` 状态。
  - **动态行级 `trust`**：同一飞书 `Source`（`fs:back`）同时承载人类发言、系统 bot 卡片与已配对 peer bot 的 `Observation`。将 `trust` 绑死在 `source` 表上无法区分同一通道内不同发言主体的可信度；此外 `memory-architecture.md` 的 `'inferred'` 信任级违背了“Observation 是无副作用查询结果、SoR 状态不经 LLM 推断写入”的既定原则。

### 1.3 `Obligation` 状态机枚举 vs 既定五态生命周期（`待你 / 等别人 / 已了结 / 已忽略 / 稍后`）
- **Settled Decision**：生命周期固定为用户可感知的五态 **`待你 / 等别人 / 已了结 / 已忽略 / 稍后`**，关系方向为 `direction`（`i_owe / owed_to_me / waiting_on`）。
- **`memory-architecture.md`（§3 L140, L145）**：定义 `status IN ('open','snoozed','done','dismissed','suppressed','superseded')`，没有把“球在谁手上”与 `direction` 解耦——`status='open'` 同时混装了 `待你` 与 `等别人`。一旦某条 `direction='i_owe'` 的任务（如小林认领的 BOE 修复或本人发起的 MR）当前阻塞在 reviewer 评审或他人部署上，该表无法在不篡改 `direction='i_owe'` 的前提下将其移入 `等别人`。
- **`source-protocol.md`（§7.2 L538, §10 L601–614）**：L538 临时发明了未定义的子状态 `i_owe / 待决定是否接受` 与 `已承诺`；L601–614 给出的 `O17` JSON 投影更与 `memory-architecture.md` 的列名全面脱节（`origin` 变成嵌套对象 `system_of_record`、新增 `verified_state` 对象、`due_basis` 出现未声明的 `"unknown"`、`evidence` 字段从 `role/ref_id` 变成 `rel/ref` 且塞入了违反 `CHECK (ref_kind IN (...))` 的 `thr_demo/turn4` 与 `P4`）。
- **`triage-ux.md`（§1 L20, §2 L76, §3 L168–176）**：首页只画了三组（`需要你`、`等别人`、`今天已了结`），把 `已忽略` 和 `稍后` 藏进命令栏，并在 L76 与 L168–176 明确要求**同一条 `O17` / 同一个 MR 主行在 `需要你` 与 `等别人` 之间随球权来回切换**——这直接证明 `memory-architecture.md` 单靠 `direction` + `status='open'` 的建模无法支撑前端交互。

### 1.4 Code Agent 本地隔离 `worktree` 写权限直接违背 Settled Decision
- **Settled Decision**：*"Code agent = a conversation with an AI (Codex app-server thread/turn/steer/interrupt), **local isolated worktree writes allowed**, push/MR/comment need one-tap approval."*
- **`memory-architecture.md`（§3 L58）**：注释写死 *"dispatched code agents. All read-only in phase 1."*
- **`source-protocol.md`（§10 L594, §11 L626, L636）**：L594 写死 *"没有写工作树"*；L626 规定 *"禁用有写权限的工具……首期认证试验只委托输出文本"*；L636 将 *"自动写工作树"* 列入延后项。
- **`triage-ux.md`（序言 L13, §3 L136–140）**：明确指出 *"本任务明确允许 code agent 在隔离 worktree 编辑和测试，扩展了协议 §10 中仅给文本 patch 的例子"*。三份文档在 Codex 能否写本地隔离 `worktree` 上公开打架；禁止写 `worktree` 会使 Codex 无法编译和跑单测，退化为不可验证的纯文本补丁生成器。

### 1.5 Phase 1 审批动作（`approval.task.approve`）：一键执行 vs 仅停在 `prepare` 跳转飞书
- **Settled Decision**：*"Phase 1: zero autonomous side effects"*（无自主副作用；受控外部动作需本人一键确认）。
- **`source-protocol.md`（§3.1 L129, §5.6 L474, §11 L627）**：明确规定 Phase 1 **不执行业务 `Act`**——`act()` 直接返回 `NEEDS_OWNER` 或 `UNSUPPORTED`，审批在 `prepare` 结束，UI 仅提供“去飞书处理”（且指出 `larksuite/cli#780` 用户态审批写接口存在上游 bug）。
- **`triage-ux.md`（序言 L5, §1 L24, §6 L321–324, §7 L354, L439）**：把 **`[同意 A731 延期 7 天]` 并在应用内/飞书卡片/macOS 通知一键提交审批、等回执自动跳下一单** 作为核心交互卖点与原型计时基准。两边对 Phase 1 到底调不调 `approval.tasks.approve` 完全相反。

### 1.6 `done_predicate`（按承诺类型的了结谓词）有概念无存储契约
- **Settled Decision**：*"done-predicates per commitment type."*
- **`memory-architecture.md`（§3 L137–152）**：`obligation` 表无任何 `done_predicate` 字段，默认单一 `subject_entity_id` 进入 `is_terminal=1` 或人工点击即关闭。
- **`source-protocol.md`（§10 L596, L617, §12 L659）** 与 **`triage-ux.md`（§3 L166–177）**：均依赖多步复合完成条件（如“代码合入 + 同 revision 部署到 BOE + 部署后新请求 200 + 群回复回执”），但既未定义结构化谓词 schema，还在 `source-protocol.md` §12 L659 把已敲定的决策重新抛回给人类提问。

### 1.7 MCP 修订版本与 Peer 传输角色冲突
- **`memory-architecture.md`（§3 L197）**：引用旧版 MCP `2025-06-18` 的 `resources/subscribe`，提议将 MCP 作为 peer Source 候选传输协议。
- **`source-protocol.md`（§2 L33–34, §9 L569）**：基于 MCP `2026-07-28` 指出 `resources/subscribe` 已废弃（改为 `subscriptions/listen`），判定 MCP resources 无会话成员与历史语义、不能充当 Conversation Source，并按 Settled Decision 锁定 Phase 1 用 **飞书群话题 + 各自独立应用 bot** 作为 peer 载体。

### 1.8 `owner` 术语碰撞与时间字符串字典序隐患
- **命名碰撞**：`memory-architecture.md` L156 用 `evidence.owner_id` 指代“拥有该证据的 `obligation/episode/rule` ID”；`source-protocol.md` 全文用 `owner` 指代人类控制者（如 `person:back`）。
- **时间比较隐患**：`memory-architecture.md` L55 要求全部存储 UTC ISO-8601，而 `source-protocol.md` L63 允许“带时区的 RFC 3339”。在 SQLite `TEXT` 列中若混入 `2026-12-03T09:00:00+08:00` 与 `2026-12-03T01:05:00Z`，`snooze_until <= ?`、`fresh_until` 与 `ORDER BY occurred_at` 的字典序比较会直接算错先后顺序。

### 1.9 摘要推送批次、信任词典与规则 Dry-Run 口径漂移（`triage-ux.md` vs 前两稿）
- **摘要默认时段漂移（仅标记，属用户可配项）**：既有方案默认每日三批 `09:30 / 14:00 / 19:00`（恰对应 `triage-ux.md` §6 L278 引用的 Fitz 等人“每日三批”实验）；但 `triage-ux.md` §9 L520 改成了每日两批 `09:00 / 17:30`（且 §6 L295 示例又用 `12:30`）；而 `memory-architecture.md` §5 L276 与 §6 L296 只设计了夜间预渲染单次晨报（morning digest）外加每周一次的规则隐藏统计周报。
- **`reported` / `本人自报` 证据边界冲突**：Settled Decision 规定 *"peer-reported observations are 'reported' trust"*，`source-protocol.md` §5.3 也仅允许已配对 peer agent 写入结构化 `Observation(reported)`，人类聊天只算 `event` 信号；但 `triage-ux.md` §1 L29 与 §4 L194、L205 新增了第三类 **`本人自报`**（如快递“我已取件”直接结案），并把人类同事小周在群里的一句口头消息也渲染为结构化报告态（`「小周报告 09:09 已恢复」`）。
- **规则 Dry-Run 窗口与无标签历史阻断悖论**：`memory-architecture.md` §6 L294 要求回放 **30–90 天**历史，且“命中任何 gold-set 必办项即硬阻断提交”；`triage-ux.md` §5 L266–273 则改为 **14 天**试算，并指出了前者的逻辑死结——真实日常运行中的最近 14 天历史并未做人工 gold-set 标注，因此要求未标注时显示“误伤待核”而非硬阻断或显示 `0`。

### 1.10 双端通知交互动作与单库无对应存储契约（`triage-ux.md` vs 前两稿）
- `triage-ux.md` §6（L284, L308–333）引入了“每对象每实质变化一次双端中断预算”、“上次成功投递摘要水位游标”、飞书 `card.action.trigger` 回调以及 macOS `UNNotificationCategory` 跨端共享业务 `action ID` 抢占状态机，但 `memory-architecture.md` 的 SQLite 表与 `source-protocol.md` 的 `Source` 接口均没有任何投递预算、摘要水位或跨端动作抢占锁的定义。

---

## 2. 外部系统与本地 CLI 事实核查（Primary Source Verification）

每项声明均核对一手规范或本机静态 CLI/SQLite 元数据，标记为 **CONFIRMED** / **WRONG** / **UNVERIFIABLE**：

| # | 文档与位置 | 被核查声明 | 判定 | 核验事实与一手来源 URL |
|---|---|---|---|---|
| 1 | `source-protocol.md` §2 L33 | MCP 当前稳定修订为 `2026-07-28`；转向无状态核心，按请求声明版本，提供 `server/discover`、`tools/call`、`structuredContent` | **CONFIRMED** | MCP `2026-07-28` 废除了连接级 `initialize` 会话与 `Mcp-Session-Id`，改为每请求 `_meta["io.modelcontextprotocol/protocolVersion"]`（及 HTTP 头）声明版本，新增可选 `server/discover`。<br>URL: https://blog.modelcontextprotocol.io/posts/2026-07-28/ · https://modelcontextprotocol.io/specification/versioning · https://modelcontextprotocol.io/specification/2026-07-28/server/tools |
| 2 | `source-protocol.md` §2 L34 | MCP `2026-07-28` 用 `subscriptions/listen`（含 `resourceSubscriptions`）替代旧 `resources/subscribe`；`sampling` 已标 deprecated | **CONFIRMED** | `resources/subscribe` 与旧 GET SSE 流已被单流 `subscriptions/listen`（参数位于 `notifications.resourceSubscriptions`，首包回 `notifications/subscriptions/acknowledged`）替代；`sampling`（连同 `roots`、`logging`）在 SEP-2577 下正式标为 deprecated。<br>URL: https://blog.modelcontextprotocol.io/posts/2026-07-28/ · https://modelcontextprotocol.io/specification/2026-07-28/client/sampling · https://go.sdk.modelcontextprotocol.io/protocol/ |
| 3 | `memory-architecture.md` 序言 L3, §3 L197 | 声称于 `2026-12-03` 抓取一手源，引用 MCP `2025-06-18` 并推荐 `resources/subscribe` 作 peer 订阅传输 | **WRONG** | 在 `2026-12-03` 时点 MCP 稳定版已是 `2026-07-28`，`2025-06-18` 的 `resources/subscribe` 已废弃。<br>URL: https://modelcontextprotocol.io/specification/2026-07-28/server/resources · https://blog.modelcontextprotocol.io/posts/2026-07-28/ |
| 4 | `source-protocol.md` §2 L35, L59 | A2A 1.0 定义 Agent Card、`Message.messageId/contextId/taskId`、`Task.status`、`Artifact.artifactId/parts`；终态 Task 不可继续收消息重启，同 `contextId` 可开新工作 | **CONFIRMED** | A2A v1.0 规范吻合（细微字段名差异：`Task` 自身主键为 `Task.id`，`Message` 上的关联字段为 `taskId`）。终态（`completed/failed/canceled/rejected`）不可重启。<br>URL: https://a2a-protocol.org/latest/specification/ · https://github.com/a2aproject/A2A/releases |
| 5 | `source-protocol.md` §2 L59 | “A2A 的 `Message` `role` 描述 `client/server` 方向” | **WRONG** | A2A v1.0 中 `Message.role` 枚举值严格为 `"user" \| "agent"`（ProtoJSON 绑定为 `ROLE_USER` / `ROLE_AGENT`），并非 `client/server`。<br>URL: https://a2a-protocol.org/latest/specification/ |
| 6 | `source-protocol.md` §2 L36–37 | Zed ACP v1 含 `session/new, load, prompt, update, cancel`；IBM/BeeAI ACP 含 `AwaitRequest/AwaitResume` 且已并入 A2A | **CONFIRMED** | Zed ACP v1 方法与流式通知 `session/update` 属实；`i-am-bee/acp` 已归档并正式并入 Linux Foundation 下的 A2A。<br>URL: https://agentclientprotocol.com/protocol/v1/session-setup · https://agentclientprotocol.com/protocol/v1/prompt-turn · https://github.com/i-am-bee/acp |
| 7 | `source-protocol.md` §2 L38–39 | Matrix `/sync` 使用 `since ← next_batch`、`limited` 指示截断并由 `prev_batch` 向旧翻页、客户端分配 `txnId`；Appservice 在命名空间内通过 `#identity-assertion` masquerade | **CONFIRMED** | 与 Matrix Client-Server API 及 Application Service API（`as_token` + `user_id` 参数身份断言）完全一致。<br>URL: https://spec.matrix.org/latest/client-server-api/ · https://spec.matrix.org/latest/application-service-api/#identity-assertion |
| 8 | `source-protocol.md` §3.4 L320–321, §6 L493 | 飞书 scope：`im:message.group_at_msg.include_bot:readonly`（含其他 bot @）、`im:message.group_msg.include_bot:read`（全群含 bot 消息）、`im:message.group_msg:get_as_user`（用户态读群历史） | **CONFIRMED** | 三个权限键名（包括 `.include_bot:readonly` 与全量群消息 `.include_bot:read` 的后缀差异，以及后者属于需管理员审批的高敏权限）均与飞书开放平台一致。<br>URL: https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md · https://open.feishu.cn/document/server-docs/im-v1/message/list.md |
| 9 | `source-protocol.md` §9 L573 | 飞书长连接同一应用多客户端连接属“集群模式”，只随机投递给其中一个客户端，不广播 | **CONFIRMED** | 飞书官方文档明确规定长连接多客户端为集群模式随机单播（不支持广播，单应用最多 50 连接，3 秒内须处理完毕，仅支持企业自建应用）。<br>URL: https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case.md |
| 10 | `source-protocol.md` §4 L364, `triage-ux.md` §6 L321–325 | 飞书接收消息用 `message_id` 而非 `event_id` 做业务去重；发消息 `uuid` 去重窗口为 1 小时；卡片回调 3 秒响应、延迟更新 token 30 分钟有效 | **CONFIRMED** | 重投会产生新 `event_id` 但 `message_id` 不变；`POST /open-apis/im/v1/messages` 的 `uuid`（≤50 字符）去重窗口为 1 小时；卡片回调须 3 秒内 HTTP 200，延迟更新 `token` 有效期 30 分钟（最多用 2 次）。<br>URL: https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md · https://open.feishu.cn/document/server-docs/im-v1/message/create.md · https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/card-callback-communication.md |
| 11 | `source-protocol.md` §3.2 L155, §3.4 L320, §4 L364, §11 L641 | 飞书 IM 入站支持消息创建后的“编辑、撤回”事件，且在示例 manifest（仅授 `group_at_msg.include_bot:readonly`）下可通过验收测试 | **WRONG** | 1) 飞书开放平台**不存在**“消息被编辑”的事件订阅推送（编辑仅在拉取历史 `GET /open-apis/im/v1/messages` 的 `updated/update_time` 中可见）；<br>2) 消息撤回事件 `im.message.recalled_v1` 要求 `im:message` 或 `im:message:readonly`（仅授 `group_at_msg.include_bot:readonly` 无法接收），且本机 `lark-cli 1.0.100` 的 `event list --domain im` 未注册 `im.message.recalled_v1`。<br>URL: https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md · https://open.feishu.cn/document/server-docs/im-v1/message/events/recalled.md |
| 12 | `source-protocol.md` §5.6 L474, §11 L627 | 原生 `POST /open-apis/approval/v4/tasks/approve` 平台文档仅列 `tenant_access_token`，而 `lark-cli 1.0.100` 声明 `user` 身份 + `high-risk-write`，且上游有 `larksuite/cli#780` 记录该问题 | **CONFIRMED** | 经核对飞书原生审批文档、GitHub Issue `#780`（`[Bug] approval API user-identity calls broken: metadata uses ...`）及本机 `lark-cli schema approval.tasks.approve`，全部属实。（注：两份文档均漏掉了本机 `lark-cli 1.0.100` 已原生提供的用户态事件流 `approval.task.status_changed_v4`。）<br>URL: https://open.feishu.cn/document/server-docs/approval-v4/approval-overview · https://github.com/larksuite/cli/issues/780 |
| 13 | `source-protocol.md` §2 L47, §4 L365, §11 L626 | Codex app-server 支持 `thread/start, resume, read`、`thread/turns/list`、`turn/start, steer, interrupt`（`steer` 必带 `expectedTurnId`），本机为 `codex-cli 0.172.0` | **CONFIRMED** | 经核对官方文档及本机 `codex app-server generate-ts` 生成的 `ClientRequest.ts`、`TurnSteerParams.ts` 属实。<br>URL: https://developers.openai.com/codex/app-server/ |
| 14 | `source-protocol.md` §4 L365, §5.4 L444 | 声称 Codex `TurnCompletedNotification` 缺少发生时间需拿接收时间近似；且断线仅靠 `thread/turns/list`（备选 `thread/read`）即可读回完整持久 item | **WRONG** | 本机 `codex-cli 0.172.0` 生成的 `v2/Turn.ts` 明确包含 `startedAt: number \| null` 与 `completedAt: number \| null`（Unix 秒）；同时 `ThreadTurnsListParams.itemsView` **默认仅返回 `summary`**，且 `ThreadReadParams.includeTurns` 已标 **deprecated**，官方文档与类型注释要求配合 `thread/items/list`（或显式设 `itemsView`）拉取完整 item。<br>URL: https://developers.openai.com/codex/app-server/ · https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/typescript/v2/Turn.ts |
| 15 | `source-protocol.md` §11 L630 | Codebase MR 发现（待我 review / 我的 MR）使用本机 `bytedcli codebase mr list --reviewer`、`--attention @me` | **WRONG** | 经本机 `bytedcli 0.207.0` 核实：`codebase mr list` 是**单仓库命令**（必填 `-R <repo>` 或依赖当前 git origin，脱离仓库直接报错），且 `--reviewer` 未声明支持 `@me`。跨仓库发现必须用 `bytedcli codebase search mr --reviewer @me / --attention @me / --author @me --status open`。<br>URL: https://code.byted.org/byteapi/bytedcli |
| 16 | `memory-architecture.md` §4 L218, `source-protocol.md` §11 L631 | 定时跑 `"my failed runs, last 24 h"` 发现构建失败，且将构建统一建模为 `scm repo version list/get` | **WRONG** | 1) 本机 `bytedcli scm repo version list <repo>` 必须指定单个 SCM 仓库名或 `--repo-id`，**不存在**跨仓库“我过去 24h 的失败构建”列表接口；<br>2) 混淆了 **Codebase MR 门禁检查**（`bytedcli codebase checks mr` / `codebase pipeline runs` / `codebase search mr --check-run-summary-status failed`）与 **SCM 发版包构建**（`scm repo version`）。<br>URL: https://code.byted.org/byteapi/bytedcli |
| 17 | `memory-architecture.md` §4 L220, `source-protocol.md` §7.3 L546, §11 L628 | 每日轮询 `"risks owned by me/my projects"`（候选 `bytedcli security-fde` / Orbit），以及 ByteDance 内部租户 L4 分级策略 | **UNVERIFIABLE** | 1) 本机 `bytedcli security-fde` 面向政企客户 POC/交付项目（强制 `--scene poc\|delivery` 与客户维度），高度疑似并非字节内部向普通研发推卡的“安全中心 / SOC 漏洞平台”（`source-protocol.md` L628 已诚实标注未验证，而 `memory-architecture.md` L220 误作确定能力）；<br>2) 公有云 BytePlus AgentSentry 文档不能代表字节内部租户的 L4 机读标签与模型准入政策。<br>URL: https://code.byted.org/byteapi/bytedcli · https://docs.byteplus.com/en/docs/agentsentry/Add_a_sensitive_information_protection_policy |
| 18 | `memory-architecture.md` §2 L49, §3 L194 | 称 `CREATE VIRTUAL TABLE search_fts USING fts5(kind, ref_id UNINDEXED, body, content='')` 为 external-content table，用于统一全文检索 | **WRONG** | `content=''` 在 SQLite FTS5 中是 **contentless table**（external-content 语法为 `content='<table_name>'`）。经本机 `sqlite3 3.51.0` 实测：未声明 `contentless_unindexed=1` 时，`SELECT kind, ref_id, body FROM search_fts` 返回 **`NULL\|NULL\|NULL`**（根本无法取回命中行的 ULID `ref_id`），且执行 `DELETE` 直接报错 `cannot DELETE from contentless fts5 table`。<br>URL: https://www.sqlite.org/fts5.html |
| 19 | `memory-architecture.md` §1–2 L30, L38, L40, L42, L46, L47 | Letta MemFS、Mem0 ADD-only、Zep/Graphiti（含嵌入式 `relate` 驱动，替代已归档的 Kuzu）、ChatGPT Pulse 局限声明、Claude Code `MEMORY.md` 200行/25KB 上限、RFC 9111/5861 | **CONFIRMED** | 全部与对应论文、仓库及官方文档一致。<br>URL: https://docs.letta.com/concepts/memfs · https://github.com/mem0ai/mem0 · https://github.com/getzep/graphiti · https://openai.com/index/introducing-chatgpt-pulse/ · https://code.claude.com/docs/en/memory · https://www.rfc-editor.org/rfc/rfc9111 · https://www.rfc-editor.org/rfc/rfc5861 |
| 20 | `triage-ux.md` §2 L78, L85, §6 L329 | Slack于 2026-10 将 `Later` 替换为 `To-dos`（无提醒未完成项迁入 `Saved`）；飞书 `aily` 更名为豆包工作伙伴；macOS `UNNotificationCategory` 横幅仅展示前两个动作 | **CONFIRMED** | Slack 官方帮助文档、飞书 Aily/豆包公告及 Apple `UNNotificationCategory.actions` 文档（banner 仅显示前 2 个 action）全部属实。<br>URL: https://slack.com/help/articles/55757634348435-Later-is-now-To-dos · https://aily.feishu.cn/hc/1u7kleqg_1cnvbb55 · https://developer.apple.com/documentation/usernotifications/unnotificationcategory/actions |

---

## 3. 单用户 Phase 1 过度工程化风险与实现卡点

### 3.1 过度工程化风险（Phase 1 应直接砍掉或延后的设计）

1. **群内多人抢单共识协议（`Part.control: claim/assign/handoff/accept/stop` + `revision` + `contested` 冻结）**（`source-protocol.md` §3.2, §6；`triage-ux.md` §3, §6）：
   - **裁剪理由**：Phase 1 核心服务**单个工程师**，且所有出站消息均由本人点确认。在没有多节点自治抢单的场景下，往飞书聊天里塞带版本号的分布式锁协议毫无收益。**Phase 1 直接砍掉 `Part.control`**；群里谁接手只作为普通聊天事件进入证据链。
2. **完整的通用 `Capability.prepare / act` 摘要锁与业务写回引擎**（`source-protocol.md` §3.3, §4）：
   - **裁剪理由**：Phase 1 零自主业务副作用，且 `lark-cli` 用户态审批写接口本身存在上游 `#780` 缺陷。为不执行的写操作实现 `ActIntent + digest + expected` 状态机纯属空转。**Phase 1 砍掉 `Capability.prepare/act`**，统一简化为单一的 `outbound_gate` 表（仅管控四类一键审批动作：飞书发消息、Codex 分支 `git push`、创建 MR、发 MR 评论；审批/Oncall/风险处理在 UI 直接提供深链跳转 + 返回后立即触发只读 `get` 复核）。
3. **双端并发通知动作仲裁（飞书交互卡片 `card.action.trigger` + 30 分钟延迟更新 + macOS 原生 `UNNotificationAction`）**（`triage-ux.md` §6）：
   - **裁剪理由**：在单库账本尚未跑通 Gold Set 召回率之前，同时开发 Web/桌面主界面、飞书卡片回调服务与 macOS 原生通知按钮及跨端幂等锁，会把工程量放大 3 倍。**Phase 1 只做本地 Web/桌面 Triage 界面 + 飞书个人 bot 纯文本/带深链单向提醒**；卡片回调与 macOS 通知按钮延至 Phase 2。
4. **Cold Tier Git Markdown 编译器 + 30–90 天回放碰撞阻断 + ExpeL 投票计分**（`memory-architecture.md` §3, §6）：
   - **裁剪理由**：新系统上线第 1 天根本没有 90 天历史库，也不需要双写 Git 文件再按 `git_sha` 编译进 SQLite。**Phase 1 规则直接存 SQLite `rule` 表**（支持一键导出单个 `rules.json` 进仓库备份），dry-run 仅在现有 `obligation` 表上跑 SQL 预览命中条数，砍掉 Git 同步器与 ExpeL 权重。
5. **在线回复后置 FActScore 原子 `claim` 抽取器与通用双时间轴图谱表 `relation`**（`memory-architecture.md` §3, §5）：
   - **裁剪理由**：在线每轮调 LLM 拆解原子 `claim` 会让响应延迟和成本翻倍；通用 EAV 图表 `relation` 在固定领域模型下只会制造悬空引用。**Phase 1 在线通过确定性模板渲染 `entity_state`（见 `triage-ux.md` §4 L215），把 `claim` 校验移入离线 `eval` 脚本；砍掉 `relation` 表，改用显式外键与 `evidence` 表**。
6. **双 sender 一次性 challenge 配对仪式与三元 `ExternalID` 跨网络地址翻译器**（`source-protocol.md` §3.1, §8）：
   - **裁剪理由**：Phase 1 试点最多 2 台笔记本在 1 个固定飞书群验证 `@agent`。用本地配置文件静态写入搭档 `(user_open_id, bot_open_id, chat_id)` 即可，延后在线配对握手协议。

### 3.2 欠规范的实现卡点（实现者必然阻塞的 7 处缺口）

1. **缺口 1：Signal + Observation → Obligation 的确定性折叠（Projector）规则完全空白**
   - **卡点**：我发起的 MR（`author=@me`）刚创建时球在 reviewer（`等别人`），一旦 CI 失败或 reviewer 点 `disapproved`，球回到我手上（`待你`），推新 commit 后又变回 `等别人`。`memory-architecture.md` 没有定义这种同条目状态翻转规则。
   - **补齐原则**：每类业务实体必须绑定纯函数 `projectObligation(entityState, selfIdentity, existingObligation) -> ProjectedObligation`，显式分离 `direction`（长期权责关系）与 `state`（当前球在谁手上：`pending_me` vs `waiting_other`）。
2. **缺口 2：跨来源同事项的归并与 Dedupe Key 冲突**
   - **卡点**：(a) 审批被退回（`ROLLBACK`）再提交到我节点时，`instance_code` 不变但会生成新 `task_id`；(b) 群里先口头答应修故障（生成 `commit:<chat>:<msg>`），随后建了 `MR !81` 或关联了 `Oncall #9921`，若各自独立生成 `obligation`，首页会出现 3 条重复待办。
   - **补齐原则**：审批去重键必须用任务级 `approval_task:<instance_code>:<task_id>`（同 `instance_code` 旧 task 自动终结）；群承诺关联上正式 SoR 实体（MR / Oncall）后，保留群承诺为主条目，将自动发现出的同源 MR/Oncall 义务标为 `state='ignored', closed_reason='superseded', superseded_by_id=<主条目ID>`，并将其 `entity_id` 挂入主条目的 `evidence` 与 `done_predicate`。
3. **缺口 3：`closed_fingerprint` 缺少逐类型字段白名单**
   - **卡点**：若实现者把 `updated_at` 或 `comment_count` 纳入 hash，任何无关评论都会令已忽略事项重新弹出，直接击穿 `re-surfaced handled items = 0` 的验收红线。必须在 schema 旁硬编码每种实体的实质变更字段（见 §4.2 表）。
4. **缺口 4：审批/系统 Bot 卡片的真实采集通道与“卡片 → 列表/详情查询”的转换链路**
   - **卡点**：个人自建飞书应用 bot **不在**“飞书审批 bot / 安全中心 bot / SCM bot ↔ 用户本人”的 P2P 单聊里，`im.message.receive_v1 --as bot` 收不到任何个人系统通知卡片！且卡片 JSON 往往只有 `instance_code` 或加密链接而无 `task_id`。
   - **补齐原则**：
     1) **审批主通道**：直接运行本机 `lark-cli event consume approval.task.status_changed_v4 -p subscription_type=INVOLVED_APPROVAL --as user`（实时推送 `instance_code + task_id + status`）+ 定时 `lark-cli approval tasks query --params '{"topic":"1"}' --as user` 兜底对账，彻底摆脱扫审批 bot 私聊卡片的脆弱路径；
     2) **其他系统 bot 通知（SCM / 安全 / Oncall）**：若出现在白名单工作群中，解析已登记 URL 模板提取实体 ID 触发定向 `get`，解析失败则触发该 Capability 的 `list`（若无 `list` 则生成 `needs_confirmation=1` 的待核实线索）。
5. **缺口 5：Owner 本人跨系统身份包（`SelfIdentity`）启动自举流程缺失**
   - **卡点**：飞书 bot 事件里的 `open_id`（app 级隔离）与 `lark-cli --as user` 的 `open_id` 不同；审批任务用租户 `user_id`；Codebase / SCM / Oncall 用域账号 `username`（如 `xiaolin`）或数字 uid。没有启动自举表，连“是不是指派给我”都无法本地判断。
   - **补齐原则**：内核启动时强制执行一次只读自举（`lark-cli contact +get-user --as user` 取 `user_id / union_id / email / open_id`；`bytedcli --json codebase user get @me` 取 `username / codebase_uid`），持久化至 `actor_alias` 表映射为 `'person:self'`。
6. **缺口 6：群聊口头承诺（Chat Commitment）抽取的触发过滤门禁**
   - **卡点**：对全量群消息逐条跑 LLM 抽取会产生大量客套话误报（“回头看看”“收到”）与高额开销。
   - **补齐原则**：仅对 **(a) 显式 `@我` 的消息** 与 **(b) 我本人在白名单群发出的含动作/时间词消息** 触发抽取，且抽取结果一律设 `needs_confirmation=1`，需人工一键确认立项或忽略。
7. **缺口 7：Codex App-Server 连接握手、反向审批 RPC 与 Worktree 回收**
   - **卡点**：`codex-cli 0.172.0` 启动 stdio 后必须先发 `initialize`，且执行命令或改文件时会向客户端发反向 JSON-RPC 请求（`ServerRequest`: `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`）。`source-protocol.md` 的 `Source` 接口没有处理反向审批的钩子。
   - **补齐原则**：内核用 `git worktree add --detach`（或独立本地分支）创建隔离目录传给 Codex；对限定在该 `worktree` 路径内的文件写入和无网络副作用测试命令自动回批 allow，对 `git push`、`bytedcli`、`lark-cli`、`curl/ssh` 等外部副作用命令一律拦截并转入 `outbound_gate` 等待用户一键批准。

---

## 4. 统一最小化 Schema 与接口集（Phase 1 收敛版）

以下 SQLite DDL（共 12 张核心表 + 1 张可用 `FTS5` 虚表，已通过本机 `sqlite3 3.51.0` `STRICT` + `PRAGMA foreign_keys = ON` 实测校验）与 TypeScript 接口消除了三份文档之间的全部冲突：
- **时间铁律**：所有时间列强制存 **UTC 毫秒级固定宽度字符串** `YYYY-MM-DDTHH:MM:SS.sssZ`，保证 SQLite 字典序比较恒等于真实时间序。
- **五态生命周期精确对齐**：`obligation.state` 严格取值 `'pending_me' | 'waiting_other' | 'snoozed' | 'done' | 'ignored'`，一一对应 **`待你 / 等别人 / 稍后 / 已了结 / 已忽略`**；`direction` 独立保留权责方向（`i_owe / owed_to_me / waiting_on`）。
- **权威与转述严格隔离**：`observation.trust` 取 `'authoritative' | 'reported'`；**唯有 `authoritative` 观测可写入/续期 `entity_state` 并触发 `i_owe` 的 `done_predicate` 了结**，`reported` 观测仅挂入 `evidence` 供界面并列展示。

### 4.1 SQLite Schema（`STRICT` 模式）

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- 1. 统一连接器注册表：明确区分 source / capability / agent
CREATE TABLE connector (
  id TEXT PRIMARY KEY,                  -- 'src:feishu_im' | 'src:codex' | 'cap:approval' | 'cap:codebase' | 'agent:peer_front'
  kind TEXT NOT NULL CHECK (kind IN ('source','capability','agent')),
  adapter TEXT NOT NULL,                -- feishu_im | codex_stdio | lark_approval | codebase | scm | oncall | security_risk | feishu_peer
  owner_id TEXT NOT NULL,               -- 'person:self' 或已配对同事 person id
  config TEXT NOT NULL CHECK (json_valid(config)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1))
) STRICT;

-- 2. 流消费游标表：每个 Source × 认证通道独立维护水位
CREATE TABLE sync_cursor (
  connector_id TEXT NOT NULL REFERENCES connector(id),
  stream_key TEXT NOT NULL,             -- 'bot_ws' | 'chat:oc_xxx:user_hist' | 'approval_events' | 'codex:thr_xxx'
  cursor TEXT NOT NULL,
  covered_from TEXT,
  gap_json TEXT CHECK (gap_json IS NULL OR json_valid(gap_json)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (connector_id, stream_key)
) STRICT;

-- 3. 跨系统身份映射表（含启动自举的 person:self 与静态配对 peer）
CREATE TABLE actor_alias (
  network TEXT NOT NULL,                -- 'feishu:app_bot' | 'feishu:user_oat' | 'feishu:tenant_uid' | 'codebase' | 'oncall'
  external_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,               -- 'person:self' | 'person:front' | 'agent:front' | 'bot:approval'
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human','agent','bot','system')),
  on_behalf_of TEXT,                    -- agent 所代表的已验证人类 actor_id
  verified_at TEXT NOT NULL,
  PRIMARY KEY (network, external_id)
) STRICT;

-- 4. 追加写事件日志（消息、系统通知、Codex turn、人工反馈、peer 请求）
CREATE TABLE event (
  id TEXT PRIMARY KEY,                  -- ULID
  connector_id TEXT NOT NULL REFERENCES connector(id),
  stream TEXT NOT NULL,                 -- 'chat:oc_xxx' | 'thread:omt_xxx' | 'codex:thr_xxx' | 'local:feedback'
  type TEXT NOT NULL,                   -- message.created | approval.status_changed | turn.completed | feedback.recorded | peer.request
  dedupe_key TEXT NOT NULL,             -- 非空幂等键：'msg:om_xxx' | 'apv_ev:<event_id>' | 'turn:<thr>:<turn>:end' | 'fb:<ulid>'
  actor_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,            -- UTC: YYYY-MM-DDTHH:MM:SS.sssZ
  recorded_at TEXT NOT NULL,
  classification TEXT NOT NULL DEFAULT 'unknown'
    CHECK (classification IN ('public','internal','confidential','l4','unknown')),
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  UNIQUE (connector_id, dedupe_key)
) STRICT;
CREATE INDEX idx_event_stream ON event(stream, occurred_at);

-- 5. 业务实体主表
CREATE TABLE entity (
  id TEXT PRIMARY KEY,                  -- 规范主键，见 §4.2 表
  type TEXT NOT NULL CHECK (type IN (
    'approval_task','approval_instance','merge_request','ci_check',
    'scm_build','oncall_flow','security_risk','codex_thread'
  )),
  connector_id TEXT REFERENCES connector(id),
  external_id TEXT NOT NULL,
  title TEXT,
  url TEXT,
  first_seen_at TEXT NOT NULL,
  UNIQUE (type, external_id)
) STRICT;

-- 6. 每次只读探测记录（即使字段未变也记录，用于推进 last_confirmed_at 与审计错误）
CREATE TABLE probe_run (
  id TEXT PRIMARY KEY,
  capability_id TEXT NOT NULL REFERENCES connector(id),
  operation TEXT NOT NULL,
  entity_id TEXT REFERENCES entity(id),
  trigger TEXT NOT NULL CHECK (trigger IN ('discovery','ttl','event_hint','pre_claim','peer_request','manual')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('ok','error','not_found','forbidden','rate_limited','timeout')),
  coverage TEXT NOT NULL DEFAULT 'complete' CHECK (coverage IN ('complete','partial')),
  observation_id TEXT,
  error_detail TEXT
) STRICT;

-- 7. Hot 层观测日志：仅在归一化字段变化（或新 peer 报告到达）时新增行
CREATE TABLE observation (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entity(id),
  connector_id TEXT NOT NULL REFERENCES connector(id), -- 本机 capability ID 或对端 peer agent ID
  observer_id TEXT NOT NULL,                           -- 'person:self' 或 'agent:front'
  trust TEXT NOT NULL CHECK (trust IN ('authoritative','reported')),
  classification TEXT NOT NULL DEFAULT 'unknown'
    CHECK (classification IN ('public','internal','confidential','l4','unknown')),
  fields TEXT NOT NULL CHECK (json_valid(fields)),
  fields_hash TEXT NOT NULL,
  source_updated_at TEXT,
  observed_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  ttl_s INTEGER NOT NULL,
  raw_ref TEXT
) STRICT;
CREATE INDEX idx_obs_entity ON observation(entity_id, trust, observed_at DESC);

-- 8. 权威实体当前态投影（仅由 trust='authoritative' 的 observation + probe_run 更新）
CREATE TABLE entity_state (
  entity_id TEXT PRIMARY KEY REFERENCES entity(id),
  state TEXT NOT NULL,
  fields TEXT NOT NULL CHECK (json_valid(fields)),
  fields_hash TEXT NOT NULL,
  is_terminal INTEGER NOT NULL CHECK (is_terminal IN (0,1)),
  observation_id TEXT NOT NULL REFERENCES observation(id),
  last_changed_at TEXT NOT NULL,
  last_confirmed_at TEXT NOT NULL,
  fresh_until TEXT NOT NULL,
  swr_until TEXT NOT NULL,
  sie_until TEXT NOT NULL,
  next_probe_at TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0
) STRICT;

-- 9. Cold 层确定性过滤/降权规则（经用户 dry-run 确认后写入，可导出 JSON 入 Git）
CREATE TABLE rule (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('suppress','demote','digest_only')),
  match_pred TEXT NOT NULL CHECK (json_valid(match_pred)),
  rationale TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  created_at TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  last_hit_at TEXT
) STRICT;

-- 10. 核心义务账本（严格对应 待你/等别人/稍后/已了结/已忽略）
CREATE TABLE obligation (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  direction TEXT NOT NULL CHECK (direction IN ('i_owe','owed_to_me','waiting_on')),
  state TEXT NOT NULL CHECK (state IN ('pending_me','waiting_other','snoozed','done','ignored')),
  needs_confirmation INTEGER NOT NULL DEFAULT 0 CHECK (needs_confirmation IN (0,1)),
  kind TEXT NOT NULL,                   -- approve | review_mr | update_mr | fix_build | handle_oncall | remediate_risk | fulfill_commitment
  origin TEXT NOT NULL CHECK (origin IN ('sor','chat_commitment','peer_request','manual')),
  primary_entity_id TEXT REFERENCES entity(id),
  counterparty_id TEXT,
  title TEXT NOT NULL,
  done_predicate TEXT NOT NULL CHECK (json_valid(done_predicate)),
  verified_state TEXT CHECK (verified_state IS NULL OR json_valid(verified_state)),
  verified_observation_id TEXT REFERENCES observation(id),
  verified_at TEXT,
  due_at TEXT,
  due_basis TEXT NOT NULL DEFAULT 'none' CHECK (due_basis IN ('sor','stated','none')),
  priority INTEGER NOT NULL DEFAULT 2,
  snooze_until TEXT,
  closed_reason TEXT CHECK (closed_reason IN ('predicate_met','manual','rule','superseded')),
  rule_id TEXT REFERENCES rule(id),
  superseded_by_id TEXT REFERENCES obligation(id),
  closed_fingerprint TEXT,              -- 关闭/忽略时的实质字段哈希；仅当新哈希不相等时自动重开
  opened_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
) STRICT;
CREATE INDEX idx_obligation_active ON obligation(state, due_at);

-- 11. 证据链（避免使用歧义词 owner_id，统一称 subject_kind / subject_id）
CREATE TABLE evidence (
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('obligation','episode','rule')),
  subject_id TEXT NOT NULL,
  ref_kind TEXT NOT NULL CHECK (ref_kind IN ('event','observation','entity','artifact')),
  ref_id TEXT NOT NULL,
  role TEXT NOT NULL,                   -- triggered_by | verified_by | reported_by_peer | worktree_diff | closed_by
  added_at TEXT NOT NULL,
  PRIMARY KEY (subject_kind, subject_id, ref_kind, ref_id, role)
) STRICT;

-- 12. 跨 Owner 单对象一次性授权（查询确认与披露确认物理分离）及受控外部副作用门禁
CREATE TABLE peer_grant (
  id TEXT PRIMARY KEY,
  peer_agent_id TEXT NOT NULL REFERENCES connector(id),
  request_event_id TEXT NOT NULL REFERENCES event(id),
  operation TEXT NOT NULL,
  entity_id TEXT NOT NULL REFERENCES entity(id),
  allowed_args TEXT NOT NULL CHECK (json_valid(allowed_args)),
  disclose_fields TEXT NOT NULL CHECK (json_valid(disclose_fields)),
  reply_stream TEXT NOT NULL,
  query_approved_at TEXT,               -- 第 1 次确认：允许本机执行只读查询
  disclose_approved_at TEXT,            -- 第 2 次确认：允许将脱敏字段发往目标群话题
  used_at TEXT,
  expires_at TEXT NOT NULL
) STRICT;

CREATE TABLE outbound_gate (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  target_connector_id TEXT NOT NULL REFERENCES connector(id),
  action_kind TEXT NOT NULL CHECK (action_kind IN ('im_send','git_push','mr_create','mr_comment')),
  obligation_id TEXT REFERENCES obligation(id),
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  payload_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('draft','approved','sent','outcome_unknown','rejected')),
  approved_at TEXT,
  receipt_ref TEXT,
  created_at TEXT NOT NULL
) STRICT;

-- Warm 层会话摘要与全文检索（非 content=''，支持直接读回 ref_id 与 DELETE 更新）
CREATE TABLE episode (
  id TEXT PRIMARY KEY,
  stream TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  last_event_id TEXT REFERENCES event(id),
  recorded_at TEXT NOT NULL
) STRICT;

-- 注：trigram 支持 ≥3 字符中英混合 MATCH 索引检索，且自动加速 LIKE '%双字词%'（查询 <3 字符时代码路由至 LIKE）
CREATE VIRTUAL TABLE search_fts USING fts5(
  kind UNINDEXED,
  ref_id UNINDEXED,
  title,
  body,
  tokenize='trigram'
);
```

### 4.2 Phase 1 五大业务域的确定性映射、去重键与重开指纹

| 业务域 | 规范 `entity.id` / `obligation.dedupe_key` | 真实可用的 `list` 发现路径 | 真实可用的 `get` 核验路径 | 默认 `done_predicate` | 参与 `closed_fingerprint` 的实质字段（仅此集合变化才重开） |
|---|---|---|---|---|---|
| **Approval** | `approval_task:<instance_code>:<task_id>` | `lark-cli approval tasks query --params '{"topic":"1"}' --as user`（待我审）；`instances initiated --as user`（我发起）；辅以 `event consume approval.task.status_changed_v4 --as user` | `lark-cli approval instances get --params '{"instance_id":"<ic>"}' --as user` | `task.status IN ('APPROVED','REJECTED','TRANSFERRED','DONE')` 或实例终态 | `{ instance_code, task_id, node_id, status }`（退回重审生成新 `task_id` 自然立新项，已办旧 `task_id` 永不重开） |
| **Codebase MR** | 评审我欠：`mr_review:<repo>!<num>:self`<br>我作者：`mr_author:<repo>!<num>` | **跨仓必须用** `bytedcli --json codebase search mr --reviewer @me --status open` / `--attention @me` / `--author @me` | `bytedcli --json codebase mr get <num> -R <repo>` + `codebase mr status <num> -R <repo>`（含 `checks` 与 `ReviewRules`） | Reviewer：我对当前 `head_sha` 已提交 review 或 MR `merged/closed`；Author：MR `merged/closed` | Reviewer：`{ head_sha, my_attention }`（作者推新 commit 触发复审才重开；普通评论不重开）<br>Author：`{ state, review_summary_status, check_summary_status, mergeable }` |
| **SCM Build & MR CI** | SCM：`scm_ver:<repo>@<version>`<br>MR Check：`ci_check:<repo>#<check_id>` | SCM 无全局跨仓列表：仅对配置关注的 repo 调 `bytedcli --json scm repo version list <repo> --publisher <me> --status build_failed`，或由群卡片/MR commit 触发 | `bytedcli --json scm repo version get <repo> --version <ver>` + `scm repo diagnose`；MR 门禁走 `codebase checks mr <num> -R <repo>` | 同一分支/commit 出现新 `version/check` 且状态为 `build_ok / success`，或关联 MR 已关闭 | `{ repo, branch, commit_sha, status }`（单次 run/version 终态不可变，重跑是新实体） |
| **ByteOncall** | `oncall:<flow_id>` | `bytedcli oncall flow list --assigned-to-me --solved=false --format json`（及 `--mine --solved=false`） | `bytedcli oncall flow get --id <flow_id> --format json` + `flow timeline --id <flow_id> --format json` | `is_solved == true` 或 `handler != self`（已转交他人） | `{ handler_id, is_solved, stage, priority }`（群聊普通消息不重开已关单，除非 `is_solved` 变回 `false`） |
| **Security Risk** | `sec_risk:<external_id>` | **Phase 1 降级为无 `list`**（待确认内部安全平台 API 前，不误接政企 `security-fde`；由安全 bot 通知触发入账） | 若为政企 FDE 用户才启用 `security-fde risk get --scene <s > --risk-id <id>`；否则标 `unverified` 提供原卡片深链 | 权威状态 `closed`（无 API 时由本人点“已在安全中心处理”自报结案） | `{ risk_id, owner_id, status, sla_due_at }` |

### 4.3 Phase 1 最小 TypeScript 接口契约

```ts
export type ID = string;
export type UtcInstant = string; // 强制 YYYY-MM-DDTHH:MM:SS.sssZ
export type Classification = "public" | "internal" | "confidential" | "l4" | "unknown";
export type Trust = "authoritative" | "reported";
export type ObligationState = "pending_me" | "waiting_other" | "snoozed" | "done" | "ignored";

export type DonePredicate =
  | { kind: "entity_field_in"; entity_id: ID; field: string; values: unknown[] }
  | { kind: "outbound_sent"; gate_id: ID }
  | { kind: "worktree_verified"; thread_id: ID; require_tests_passed: boolean }
  | { kind: "all"; clauses: DonePredicate[] }
  | { kind: "manual_ack" };

export interface NormalizedEvent {
  id: ID;
  connector_id: ID;
  stream: string;
  type: "message.created" | "approval.status_changed" | "turn.completed" | "peer.request" | "feedback.recorded";
  dedupe_key: string;
  actor_id: ID;
  occurred_at: UtcInstant;
  recorded_at: UtcInstant;
  classification: Classification;
  mentions_self: boolean;
  mentions_self_agent: boolean;
  entity_hints: { type: string; external_id: string; url?: string }[];
  peer_observation?: {
    entity_id: ID;
    fields: Record<string, unknown>;
    observed_at: UtcInstant;
    ttl_s: number;
  };
  peer_request?: {
    request_id: ID;
    operation: string;
    entity_id: ID;
    args: Record<string, unknown>;
    return_fields: string[];
    expires_at: UtcInstant;
  };
  raw_meta: Record<string, string>;
}

// 1. Source：覆盖 Feishu IM（bot WS + 白名单群 user 历史回读）与本机 Codex app-server
export interface Source {
  readonly id: ID;
  startStream?(onEvent: (ev: NormalizedEvent) => Promise<void>): Promise<{ stop(): Promise<void> }>;
  pollBackfill(streamKey: string, sinceCursor?: string): Promise<{
    events: NormalizedEvent[];
    next_cursor: string;
    gap?: { from?: UtcInstant; to?: UtcInstant; reason: string };
  }>;
  // 所有外部发言必须带已批准的 outbound_gate 行，禁止裸调
  sendApproved(gateId: ID): Promise<{ receipt_ref: string }>;
}

export interface CodexWorktreeSource extends Source {
  openSession(params: {
    obligation_id: ID;
    repo_root: string;
    base_ref: string;
    brief: string;
  }): Promise<{ thread_id: ID; worktree_path: string; turn_id: ID }>;
  steer(threadId: ID, expectedTurnId: ID, input: string): Promise<{ turn_id: ID }>;
  interrupt(threadId: ID, turnId: ID): Promise<void>;
  // 处理 Codex ServerRequest：worktree 内改文件与本地单测自动放行，push/网络写转入 outbound_gate
  onServerApprovalRequest(
    handler: (req: { kind: "exec" | "patch"; command?: string[]; paths?: string[]; cwd: string }) => Promise<"allow" | "gate">
  ): void;
}

// 2. Capability：Phase 1 仅暴露类型化只读 Query + 外部原系统深链生成（无自治 Act）
export interface QuerySpec<I, O extends Record<string, unknown>> {
  readonly operation: string;
  readonly mode: "list" | "get";
  readonly entity_type: string;
  readonly default_ttl_s: number;
  readonly swr_s: number;
  readonly sie_s: number;
  execute(args: I): Promise<{
    coverage: "complete" | "partial";
    items: {
      entity_id: ID;
      external_id: string;
      title: string;
      url?: string;
      fields: O;
      source_updated_at?: UtcInstant;
      classification?: Classification;
    }[];
  }>;
  materialFingerprint(fields: O): string; // 固定白名单字段 SHA-256
}

export interface Capability {
  readonly id: ID;
  readonly queries: Record<string, QuerySpec<unknown, Record<string, unknown>>>;
  deepLink?(entityId: ID): string | undefined;
}

// 3. PeerAgent：仅响应显式 @，单对象一次性授权，查询与披露两步分离，L4/unknown 默认扣留
export interface PeerAgentHandler {
  readonly agent_id: ID;
  handleInboundRequest(ev: NormalizedEvent): Promise<{ grant_id: ID; status: "awaiting_query_approval" | "rejected" }>;
  executeApprovedQuery(grantId: ID): Promise<{ observation_id: ID; preview_disclosed: Record<string, unknown> }>;
  discloseApprovedResult(grantId: ID): Promise<{ outbound_gate_id: ID }>;
}
```

---

## 5. 面向人类的编号待决问题（Open Decisions for the Human）

已剔除所有可查证的技术事实与已在 Settled Decisions 中拍板的事项。以下每一题均给出推荐方案，**直接回复 `Yes` 即代表采纳该项建议**：

1. **内部安全中心（Security Center）数据源降级方案**：本机 `bytedcli` 仅含政企交付项目使用的 `security-fde`（Orbit），并无字节内部研发安全中心 / SOC 告警查询接口。**建议**：Phase 1 不接入 `security-fde`；对安全中心 bot 卡片先采用“捕获通知入账 + 提供原卡片深链跳转处理 + 本人一键确认已办结”，待你提供一条内部安全平台真实 URL 与对应 API/CLI 后再补权威 `Capability`——是否同意？
2. **飞书审批状态与群聊消息的实际采集边界**：个人应用 bot 仅开 `@bot` 权限时收不到系统 bot 单聊与普通群聊。**建议**：审批实时增量直接启用 `lark-cli event consume approval.task.status_changed_v4 --as user`（配合每 15 分钟 `tasks query` 兜底）；群聊历史补读与口头承诺抽取仅对你在配置中显式勾选的 **白名单重点群（初始 ≤10 个）** 按用户态定时拉取，不扫全量私聊与大群——是否同意？
3. **Phase 1 审批处理交互（跳转飞书原单 vs 应用内直调写接口）**：`triage-ux.md` 设计了应用内一键点“同意 A731”，但 `source-protocol.md` 规定首期业务 `Act` 不执行，且 `lark-cli` 的 `approval tasks approve` 存在上游用户态兼容缺陷（`#780`）。**建议**：Phase 1 主按钮统一实现为 **“打开飞书审批单 A731（并在切回窗口时自动 `instances get` 核验销账）”**，先做到零写风险与 100% 准确销账，等实测租户 token 兼容性后再开应用内直接审批——是否同意？
4. **群聊口头承诺（Chat Commitment）的入账确认门禁**：从群消息抽取的“我周五发你”易混入客套话。**建议**：Phase 1 仅对 `@我` 及我发出的白名单群消息抽取承诺，且新抽取条目一律标 `needs_confirmation=1`，在 `待你` 顶部展示【确认立项 / 忽略】轻量操作，未经你点确认前不触发逾期催办——是否同意？
5. **同源承诺与正式工单 / MR 的单行归并策略**：一件事常先在群里认领，随后产生 `Oncall` 工单或 `Codebase MR`。**建议**：同一事项在账本中只保留 **1 条主 `Obligation`**（随球权在 `待你` 与 `等别人` 之间切换），后续关联的 MR、CI/SCM 构建与工单全部作为该主条目的子证据和复合 `done_predicate` 条件挂载，自动抑制派生的重复条目——是否同意？
6. **重开指纹（`closed_fingerprint`）的严格白名单**：为守住 `re-surfaced handled items = 0`，必须忽略噪音更新。**建议**：评论新增、表情回复、`updated_at` 变化一律**不重开**已办结/已忽略项；仅当出现新审批 `task_id`、待我评审的 MR 推送了新 `head_sha`、我发起的 MR 新增 `disapproved`/门禁失败、或 Oncall 工单从已解决退回未解决时才重开——是否同意？
7. **未知数据分级（`unknown`）在合规模型网关与对外群披露之间的双层策略**：在接入企业机读密级标签前，本地数据默认均为 `unknown`。若对 `unknown` 连模型调用也禁止，chief 与 Codex 将无法运行。**建议**：允许经公司批准的企业内部模型端点（合规配置的 Codex / 内部 LLM 网关）在本机读取工作区与已授权查询结果；但对任何向飞书群或 peer agent 的对外输出，将 `l4` 与 `unknown` 一律视为默认扣留，必须由你在预览卡上逐次显式放行具体字段——是否同意？
8. **Phase 1 通知触达与交互表面收敛**：`triage-ux.md` 同时设计了本地界面、飞书交互式回调卡片（`card.action.trigger` + 延迟更新）与 macOS 系统通知按钮三端同步操作及跨端抢占锁。**建议**：Phase 1 砍掉飞书卡片按钮回调与 macOS 通知交互按钮，仅保留 **本地 Triage 主界面（采用方案 A 左右分栏） + 飞书个人 bot 单向文本/深链提醒（新 P0 即时推，普通变更按用户配置的定时批次推差异摘要）**，先把单端账本的 Gold Set 指标跑通——是否同意？
