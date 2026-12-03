# AIU-SPY v2 统一架构收敛报告（AI 分身个人身份底座 × 多通道 Mission 协作）

> [!WARNING]
> **2026-12-03 晚，本文已有部分内容被取代。** P0 与 P1 的权威规格是 [`docs/specs/v2-p0-p1-personal-ledger.md`](../specs/v2-p0-p1-personal-ledger.md)，与本文冲突的地方以它为准。主要变化有以下几项：
> - **飞书发送**：收发都改走 larkx，larkx 不可用时降级到官方 `lark-cli --as user`。§5 问题 5 中「出站优先 lark-cli」的推荐已作废。
> - **组的状态存储**：P4 的组状态改为放在代码平台上的「组仓库」，认领任务就是推一个 commit，不再依赖发起人分身作为协调人在线。§4.2–§4.4 中的可靠性保证（尾标搜索、ack 等）随之作废。
> - **§5 中的 8 项问题**：问题 6、7、8 已采纳；问题 2 改为「P1 的外发全部经过本人审阅，一律不加标记」；问题 1、4 推迟到 P4 之前再定；问题 3 已被组仓库方案取代。

> **状态**：Consolidation Final（已按用户 17:38 核心纠偏彻底对齐重基线，并完整纳入 R1–R10 及 `#8`–`#12` 全部有效拍板）  
> **第一性原理（17:38 根基纠偏，一锤定音）**：  
> - **一切皆个人身份（Personal Identity Only）**：Personal Agent 就是工程师本人的 **AI 分身（AI Twin）**——以主人的个人飞书会话（`larkx` + `lark-cli --as user`）感知主人在飞书看到的一切，并在准出门禁（`Gate`）放行后**直接通过主人自己的账号以本人身份说话**。  
> - **彻底清退偏航设计**：**不设每人专属协作 Bot、不做 Bot 互 `@`、不做平台级 Agent-vs-Human 身份背书、不做 Bot 私聊对方主人、不做飞书卡片内嵌隐藏 JSON、不做跨公司中继与公钥签名链。** 分身与分身的协作，就发生在人与人原本正常的飞书私聊、群聊与话题里。  
> - **个人内核与 `Team/Mission` 分层（不强求同构）**：个人侧用本地 SQLite 管五层记忆与 `Obligation` 账本；多人协作通过聊天载体之上的领域对象 **`Team`（常驻或临时）** 与 **`Mission`**（绑定群话题 + 正常 1v1 私聊等多通道，发起人分身为可移交 `coordinator`，支持 UI 直接修改）完成，二者仅经 `Mission.Task ↔ Personal.Obligation` 连接。  
> **核验原则**：仓库实现均附精确 `file:line` 链接；未实测外部项显式标 `UNVERIFIED`。

---

## 1. 飞书通道代码事实核查：用户会话能感知什么、能发什么、有何风险？

### 1.1 仓库现有三条飞书通道的精确边界与 v2 定位

| 维度 | 通道 A：`larkx` 个人会话 WS（[lark-chat-ops.ts](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-chat-ops.ts)） | 通道 B：`lark-cli --as user`（[feishu-sync.ts](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/feishu-sync.ts) / [main.ts](file:///Users/bytedance/Documents/aiu-spy/engine/src/main.ts)） | 通道 C：官方应用 `WSClient`（[lark-ws.ts](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-ws.ts) / [notify.ts](file:///Users/bytedance/Documents/aiu-spy/engine/src/notify.ts)） |
|---|---|---|---|
| **底层机制** | `@byted/lark-chat-ops@0.3.0`（[personal.py](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/personal.py#L18-L80)、[index.js](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/index.js#L23-L100)），经 `npx lark-chat-login --account work`（[login.js](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/login.js#L1-L21)）扫码建立飞书网页端长连接，镜像库位于 `~/.aiu-spy/lark-chat-home/accounts/work/messages.db` | 官方飞书 OpenAPI CLI，使用主人授权的 `user_access_token`（`--as user`）调服务端 REST 接口 | `@larksuiteoapi/node-sdk` `WSClient`（应用凭据） |
| **ID 命名空间** | **纯数字字符串**（内部 int64，`/^\d{6,}$/`，见 [index.js](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/index.js#L3-L8)、[lark-chat-ops.ts](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-chat-ops.ts#L338-L343)） | **OpenAPI 标准 ID**（`oc_xxx`、`om_xxx`、`ou_xxx`） | **OpenAPI 标准 ID**（`oc_xxx`、`om_xxx`、`ou_xxx`） |
| **入站能感知什么** | **本人账号全量实时流（`<1s`）**：所有 1v1 私聊、所有已加入群聊的全量消息、所有系统通知机器人卡片（审批、SOC、Oncall、SCM）以及**本人全端发出的消息回显**（`direction: "out"`，见 [personal.py](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/personal.py#L34-L45)） | **服务端权威检索与补拉**：全局搜索 `im +messages-search`（`--is-at-me` 或任意 `mission_id` 关键字）、`im +chat-list`、`im +chat-messages-list`、`im +threads-messages-list`（完整话题全序）、`im +messages-mget` 及业务 `Capability`（`approval/docs/calendar`） | 审批状态变更 `approval.task.status_changed_v4`（单连接订阅，禁与 `lark-cli event` 混跑以免随机分流，见 [lark-ws.ts](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-ws.ts#L418-L420)） |
| **用户会话能发什么（实证核验）** | **一律以本人身份发出**（[index.js](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/index.js#L36-L75)）：① 纯文本 `text`（支持 `--mention` `@人`、`--root` 话题内回复、`--quote` 引用回复）；② 富文本 `markdown`（转为飞书 `post`）；③ 本地图片 `image` 与文件 `file`；④ 转发 `forward`（单条/合并）、撤回 `recall`、发起单聊 `openDirectChat`。<br>**不能发什么**：**不支持发或改 `interactive` 互动卡片**，且**无服务端幂等键** | **一律以本人身份发出**（需 `im:message.send_as_user`，见 [lark-im-messages-send.md](file:///Users/bytedance/.gemini/config/skills/lark-im/references/lark-im-messages-send.md#L21-L58)、[main.ts](file:///Users/bytedance/Documents/aiu-spy/engine/src/main.ts#L4686-L4691)）：① `--text`；② `--markdown` / `post` 富文本（支持挂 `--attachment` 文件附件）；③ 图片/文件/音视频；④ 表情回应 `reactions.create`；⑤ **原生支持 `--idempotency-key` 服务端幂等**与话题回复。<br>**不能做什么**：**飞书服务端禁止用户身份调用 `messages.edit` 改已发文本**（`bot-only`，见 [lark-im/SKILL.md](file:///Users/bytedance/.gemini/config/skills/lark-im/SKILL.md#L123)），且无卡片回调通道 | **v2 严禁用于任何对外社交或组队协作**！仅作为可选的“主人给自己手机推 P0 提醒”及消费官方审批事件流的内部辅助通道 |

### 1.2 `larkx` 合规性、丢包根因与可替换连接器契约

1. **`larkx` 来历与合规性实证**：
   - 依赖锁文件 [package-lock.json](file:///Users/bytedance/Documents/aiu-spy/package-lock.json#L135-L138) 显示 `@byted/lark-chat-ops@0.3.0` 拉取自字节内网 `https://bnpm.byted.org/`；但其安装脚本 [runtime-profile/install.py](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/runtime-profile/install.py#L11-L13) 在构建 `~/.aiu-spy/lark-chat-venv` 时实际拉取的是外部开源仓库 **`https://github.com/cv-cat/LarkAgentX.git`（固定提交 `d288ef4d`）**，通过逆向飞书网页版私有 Protobuf 协议收发消息。
   - **定性**：它是内网工程师上传到 `bnpm` 的便捷封装，**并非飞书开放平台或安全团队正式背书的合规 SDK**；上游文档明确提示高频自动发信可能触发网页端风控。
   - **工程准则**：① 入站抽象为 **`FeishuUserSessionConnector`**，内部用 `stream_alias (numeric_id ↔ oc_id)` 吸收纯数字 ID，不让任何 `larkx` 私有细节泄漏到业务表；若未来停用 `larkx`，可直接切换为 `lark-cli --as user` 轮询实现（从 `<1s` 实时推降级为 `10~15s` 增量轮询，上层协议零改动）；② **出站优先走官方合规且带 `--idempotency-key` 的 `lark-cli --as user`**，仅在尚无 `oc_id` 映射时回退 `larkx`，最大限度规避网页端发信风控。
2. **`larkx` 漏消息与自回显根因**：
   - **断线漏收**：合盖休眠期间 `messages.db` 本地 `last_position` 不推进；重连时 `catchUpMissedHistory(15)`（[lark-chat-ops.ts](file:///Users/bytedance/Documents/aiu-spy/engine/src/sensors/lark-chat-ops.ts#L477-L480)）仅按离线前旧排序补拉 15 个会话各 20 条，且 [personal.py](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/personal.py#L36-L45) 剥离了 `root_id/thread_id`——**飞书服务端其实并未丢消息，只是 `larkx` 本地漏同步**，由 `lark-cli --as user` 服务端检索补拉即可 100% 治愈。
   - **自回显误判**：[install.py](file:///Users/bytedance/Documents/aiu-spy/node_modules/@byted/lark-chat-ops/runtime-profile/install.py#L43-L69) 裁掉了上游 `mark_agent_sent`。分身代发的消息会被 `larkx.listen()` 作为 `direction: "out"` 回推，因此 `outbound_gate` 必须在调用发送前写入本地 `outbound_echo_registry (stream_id, sha256(text), sent_at)` 并在拿到回执时绑定 `msg_id`，精准区分“分身自动代发 / 本人在分身 UI 审阅点发 / 本人在飞书客户端手敲”。

---

## 2. 决策收敛总账（R1–R10 + `#8`–`#12`）与 10 份文档废弃章节清单

> **术语统一**：**`L1–L4` 唯一专指字节数据密级**（`L4` = 机密禁外发红线）；本地五层存储统一使用具名术语 **`Working / Hot / Warm / Knowledge / Archive`**。

### 2.1 决策收敛总账（Decision Ledger）

| 轮次与决策项 | 状态 | 当前权威口径 / 替代关系说明 |
|---|---|---|
| **R1** `Obligation` 账本为核心；3 天 Gold Set 验收；`Observation` 带 TTL + 信任序；Code Agent = `Codex app-server` 对话 | `SETTLED` | 信任序：`SoR Observation (fresh)` > `Human Direct` > `Twin Autonomous Claim` > `Stale Observation` |
| **R2** 全新 TS + SQLite 单进程内核（`legacy-freeze` 冻结，`v2` 重写）；分栏账本 + Conversation 原语 + `⌘K` Chief；逐事实新鲜度徽章；P0 推送 + macOS 通知；摘要时间可配；会议栈冻结 | `SETTLED` | 后端由 Codex Astra 实现，前端由 Coordinator 实现 |
| **R3** `Capability` = 本地工具（`bytedcli`/`lark-cli`/`git`）产出 `Observation`；五态 `Obligation`（待你/等别人/已了结/已忽略/稍后）+ SQLite 反馈规则（含 dry-run） | `SETTLED` | 库内状态：`pending_me / waiting_other / done / ignored / snoozed` |
| **R4.1** “飞书群内每人一个专属 Bot 作为载体”、“绝不以主人身份发言”、“Bot 互 `@` scope” | `SUPERSEDED` | **已被 `#12`（17:38 AI 分身前提）彻底废除**：不设协作 Bot，分身统一经主人本人账号感知并以本人身份发言（受 `Gate` 四档控制） |
| **R4.2** “个人与团队强行同构（无团队领域对象）” | `SUPERSEDED` | **已被 `#9`–`#11` 替代**：个人内核与多人协作明确不同构；协作层采用载体之上的 **`Team` / `Mission`** 领域对象，仅经 `Mission.Task ↔ Obligation` 连接 |
| **R4.3** 逐对象授权、查询与披露分离、`hop ≤ 2`、`done_predicate`、Codex 允许写本地隔离 `worktree`（`push`/MR 需审批）、`L4` 禁外发 | `SETTLED` | 交付顺序：单机个人分身闭环 → Codex 集成 → 双人/多人分身 `Mission` 协作 |
| **R5** 无 API 系统走“信号+Deeplink+自报”；全量流镜像 + `lark-cli` 补拉 + 审批事件流 + 15 分钟对账；审批不做应用内代点；一事一行 + 白名单防复活；获批模型可读未知密级但出站拦截；Phase 1 裁剪项 | `SETTLED` | 底层约束：`stream_alias` 合并 `numeric_id ↔ oc_id`；`outbound_echo_registry` 识别本机代发回显 |
| **R6 & R8.1** 双旋钮：`Initiative (0..4)` 激活策略（所有事件照常入库）× 两段式 `Gate`（Stage-1 不可绕过硬边界 + Stage-2 回归经典分身语义：`strict` 仅提醒 / `default` 拟稿待审 / `auto` 60s 延迟以我身份发出 / `bypass` 立即以我身份发出）；群受众取 `min`；AI 决定发布 + 人类纠偏；4 条硬红线必审 | `SETTLED` | 4 条硬红线：① 披露 `L4`/未知密级；② 业务写操作；③ `git push`/提 MR；④ 首次联系新对象 |
| **#10 & #11 (17:34)** **`Team` 常驻与临时双支持**（一键转常驻）；**`Mission` 为跨多通道领域对象**；**发起人分身为可移交协调人（`coordinator`）+ 产品 UI 支持人工改协调人/改派/改状态并记入日志**；**超宽通道走 Stage-1 裁剪**；**每条协议消息带 `mission_id`** | `SETTLED` | `#12` 修正：原本拟议的“Bot 私聊对方主人”与“飞书卡片隐藏 JSON”一并作废，私密通道直接回归双方本人正常的 1v1 飞书私聊 |
| **#12 重推导待拍板项 + R8/R9/R10 收尾项** Twin↔Twin 消息形态、分身标记可见策略、无 Bot 回执可靠同步、`FeishuUserSession` 封装、五层具名存储、冷启动 0 档与去硬配额 | `OPEN` | 已全部重推导并去重为 §5 的 8 个“Yes 即采纳”问题 |

### 2.2 现有 10 份研究与草案文档的废弃章节清单

| 文档 | 仍有效的核心内容（Active） | 已废弃 / 被替代的具体章节（Obsolete & Why） |
|---|---|---|
| 1. [memory-architecture.md](file:///Users/bytedance/Documents/aiu-spy/docs/research/memory-architecture.md) | §1 溯源发现、§4 TTL 新鲜度表、§5 上下文组装、§7 Gold Set 评测 | **§3** `source.kind` 混装、错误 `fts5(content='')`、`relation` 表、MCP 传输；**§5 末** 在线校验器；**§6** Git 编译规则流；**§8** 旧问题 |
| 2. [source-protocol.md](file:///Users/bytedance/Documents/aiu-spy/docs/research/source-protocol.md) | §4 投递/断线/新鲜度三套独立进度、§7 查询与披露分离直觉 | **§1/§6 伪同构、§2 A2A/Matrix/MCP、§3.2 争议状态机、§3.3 通用 `act`、§8/§9“每人自建 Bot 席位、不代表本人账号说话、Bot 互 `@` scope”、§10/§11 禁写本地文件与错误 CLI**（均被 `#12` 分身前提与 R4/R5 废弃） |
| 3. [triage-ux.md](file:///Users/bytedance/Documents/aiu-spy/docs/research/triage-ux.md) | §1–§5 分栏账本、委派追踪、逐事实新鲜度徽章、§7 线框、§8 评测 | **§2 & §7** 应用内直接执行 `approve(A731)`（R5 改为 Deeplink）；**§6** 飞书卡片按钮回调闭环与 macOS 通知按钮（R5 延后） |
| 4. [review-carbon.md](file:///Users/bytedance/Documents/aiu-spy/docs/research/review-carbon.md) | §2 CLI 实证核查、§3 防复活白名单指纹、§4 个人账本核心表结构 | **§2/§4 中关于群 Bot 席位、`im:message.group_at_msg.include_bot:readonly` 及静态 `peer_grant` 字段表的部分**（被 `#12` 分身本人账号与 R8 AI 动态裁剪替代） |
| 5. [stream-protocol.md](file:///Users/bytedance/Documents/aiu-spy/docs/research/stream-protocol.md) | §1 `Connector/Stream/Relationship` 三层、§3 双旋钮继承与两段式门禁 | **§1 H1 & §5 纯流无对象同构**（被 `Team/Mission` 替代）、**§2.2/§3.1 `ed25519_signed` 签名与独立 Agent Principal 席位**（被 `#12` 本人身份替代）、**§3.2 手工发布清单、§4.1 丢弃低档消息** |
| 6. [orca-rakazo-teardown.md](file:///Users/bytedance/Documents/aiu-spy/docs/research/orca-rakazo-teardown.md) | Orca `worktree` diff 审阅、Rakazo 作用域继承、`resolveDials` 与 `auto` 60s 撤回 | 下半部及“待你决定”中的 **Q10 衍生参数**（默认 1 档、自动升/降档、`conversation_budget` 每日 2 条硬预算）与独立 `@agent` Bot 寻址假设 |
| 7. [agent-plane.md](file:///Users/bytedance/Documents/aiu-spy/docs/research/agent-plane.md) | **仅保留 §3** `PublishPlanner` 证据污点追踪与改稿沉淀 `disclosure_rule` | **§1、§2、§4、§5 全部废弃**（跨公司盲中继、`aid:` 公钥链、E2EE、HLC+DAG、独立 Agent 身份平面） |
| 8. [connector-feasibility.md](file:///Users/bytedance/Documents/aiu-spy/docs/research/connector-feasibility.md) | §3–§8 外部平台边界实证、§9 `T0–T3` 分级契约、§10 安装探针 | **§1 & §2 中“必须建个人 Bot 进群通信”的前提已废弃**（仅保留其 `user_access_token` OpenAPI 边界事实供 `FeishuUserSessionConnector` 降级参考） |
| 9. [research-v4-cards-cache-freshness.md](file:///Users/bytedance/Documents/aiu-spy/docs/research-v4-cards-cache-freshness.md) | §一 图片不可变缓存、§二 入站卡片双路解析器、§五 对话收敛判定 | 针对冻结旧库 `spy.db` / `v1_clues` 的原位修补路径 |
| 10. [mission-protocol-draft.md](file:///Users/bytedance/Documents/aiu-spy/docs/rfc/mission-protocol-draft.md) | §0.5 跨通道绑定、§1（17:34 已拍板四项）、§5 个人与 Mission 边界表 | 正文顶部 `[!WARNING]` 已标明作废的部分：**§0/§6“用各自 Bot 说话”、§1“Bot 私聊对方主人”与 `ack` 刷屏假设、§4.1“飞书卡片内嵌原始 JSON”、§4.3 `from_agent` Bot ID 字段** |

---

## 3. 统一架构全景图与一页式设计说明（Personal AI Twin + Multi-Channel Mission）

```mermaid
flowchart TB
  subgraph Channels["真实人类会话空间 (Normal Human Channels, 本人身份收发)"]
    GrpThread["飞书业务群 / 话题 (受众=母群全员, 脱敏分工与结论)"]
    HumanDM["同事间正常 1v1 飞书私聊 (双方本人可见, 传非L4排障细节/跨群协作)"]
    ExtChan["可移植个人通道: 本地 Codex Worktree | GitHub 个人账号 | 未来 Slack"]
  end

  subgraph Domain["载体之上的协作领域层 (Team & Mission Above Channels)"]
    Team["Team (常驻 或 临时一键转常驻: 成员列表 / 默认通道)"]
    Mission["Mission (id: m-xxxx, 可移交 coordinator=发起人分身, epoch, seq, tasks[])"]
    Team --> Mission
    Mission --- GrpThread & HumanDM & ExtChan
  end

  subgraph Conn["可替换个人会话连接层 (FeishuUserSessionConnector)"]
    InWS["入站主干: larkx 个人会话 WS (T3 实时全量) | 备选切换: lark-cli 轮询 (T2)"]
    Sync["静默可靠补拉: lark-cli --as user (--is-at-me / --query m-xxxx / 15m & 唤醒对账)"]
    OutUser["本人身份出站: 优先 lark-cli --as user --idempotency-key | 回退 larkx.send/reply"]
  end

  subgraph Twin["单人本地 AI 分身内核 (Personal AI Twin: TS + SQLite)"]
    Guard["stream_alias (numeric <-> oc_) + outbound_echo_registry (精准识别本机代发回显)"]
    Store["五层具名记忆: Working(RAM) | Hot(Observation) | Warm(Obligation + Mission副本) | Knowledge(Rule/Fact) | Archive(Event+FTS5)"]
    Caps["本地只读 Capabilities: bytedcli (MR/SCM/Oncall) + lark-cli (Approval/Docs) + git"]
    Dials["双旋钮裁决: Initiative(0..4) -> PublishPlanner -> Stage-1(L4禁发/4红线/超宽通道裁剪/连发熔断) -> Stage-2(strict提醒 | default审稿 | auto 60s代我发 | bypass立即代我发)"]
    UI["桌面工作台: 左 Obligation 账本 + 右 Conversation/Mission 面板(人工改派/改状态/移交协调人) + Cmd+K Chief"]
  end

  GrpThread & HumanDM --> InWS & Sync
  InWS & Sync --> Guard --> Store
  Caps -->|"权威查证写 Hot"| Store
  Store <-->|"Mission.Task <-> Obligation 唯一桥梁"| Dials
  UI -->|"人工修改 -> 写入协调人日志"| Dials
  Dials -->|"以我本人身份发出 (文本/富文本/文件)"| OutUser --> GrpThread & HumanDM
  Dials <-->|"thread/turn/steer"| ExtChan
  Store <--> UI
```

### 一页式核心架构说明

1. **AI 分身单身份底座（One Person, One Identity）**：系统没有第二个“机器人马甲”。入站通过可替换的 `FeishuUserSessionConnector`（当前为 `larkx` 实时流 + `lark-cli --as user` 服务端检索补拉，经 `stream_alias` 统一 `numeric_id` 与 `oc_id`）完整感知主人在飞书里看到的一切；出站经主人双旋钮放行后，直接用主人的飞书账号（优先带服务端幂等键的 `lark-cli --as user`，回退 `larkx`）发送文本、富文本 `post` 或文件，并通过本地 `outbound_echo_registry` 标记本机发出的消息以免回显误触发。
2. **个人内核与业务真相（Personal Ledger & Capabilities）**：全部感知事件持久化入单进程 SQLite 五层具名记忆（`Working / Hot / Warm / Knowledge / Archive`）。聊天只是信号，本地无副作用 `Capability`（`bytedcli` 查 MR/构建/Oncall、`lark-cli` 查审批与文档、`git` 查代码库）自主拉取权威真相写入带 TTL 的 `Hot Observation`，驱动五态 **`Obligation` 账本**（`pending_me / waiting_other / snoozed / done / ignored`）按 `done_predicate` 核销。`Codex app-server` 在本地隔离 `git worktree` 中写代码跑测试。
3. **双旋钮经典分身语义**：按 `global → category → relationship → stream`（群聊取受众最严 `min`）解析。**`Initiative (0..4)`** 管何时唤醒干活；**`Gate`** 先过不可绕过的 **Stage-1 硬边界**（`L4`/未知密级禁外发、4 条红线必本人点批、按目标通道真实受众裁剪披露、防乒乓连发熔断），再按 **Stage-2** 执行：**`strict`（仅本地提醒我）/ `default`（拟好草稿等我点发）/ `auto`（60 秒可撤回倒计时后以我身份发出）/ `bypass`（立即以我身份发出）**。
4. **载体之上的 `Team / Mission` 多分身协作**：常驻 `Team` 与临时 `Team`（一键转常驻）均位于聊天载体之上。一次跨人排障或交付是一个 **`Mission`**，可同时绑定大群话题与多个同事间的**正常 1v1 飞书私聊**，每条相关消息携带短标识 `m-xxxx`。发起人的分身担任可移交 `coordinator` 记录并定序分工与状态，人类在桌面 UI 上的改派/改状态直接记入协调人日志；个人内核与 `Mission` 之间仅通过 `Mission.Task ↔ Obligation` 映射同步。

---

## 4. 基于“AI 分身（本人账号）”前提的四大核心机制重推导

### 4.1 分身前提下的 `Mission` 端到端协作流（BOE `/x` 500 实景）

去掉个人 Bot 后，协作不仅零权限门槛，而且**天然兼容“装了分身的同事”与“没装分身的同事”混合组队**：

1. **发起（以小周本人身份）**：小周分身发现 BOE `/x` 500，结合常驻 `Team` 或值班表起草问题清单；小周在桌面端一点批准，分身直接用小周账号在研发群话题（或私聊）发出清爽的人话清单并 `@李工 @陈工`：列出目标（恢复 200）、`T1 (@李工 查后端空指针)`、`T2 (@陈工 核对 BOE 部署版本)`，文末带轻尾标 `[m-8f2a#1]`。
2. **接单与混合协作**：
   - 假设**陈工根本没装 AIU-SPY**：陈工在手机飞书看到小周本人 `@` 他的清晰条目，随手回一句“我看下，当前是 `a7c`”——小周的协调人分身直接读懂陈工的真人回复并推进 `T2` 状态，流程零阻断！
   - **李工装了 AIU-SPY**：李工分身从李工 `larkx` 看到消息，自动在后台跑 `bytedcli` 查日志 + 拉起本地 `Codex worktree` 定位空指针，同时在李工本地账本生成 `i_owe Obligation(T1)`。若李工对该 `Team` 开了 `auto`，60 秒后自动以李工身份回帖接单；若为 `default`，李工扫一眼草稿点发送；写完代码触发 `git push`/提 MR 红线时由李工点一次批准。
3. **跨受众私密细节流转**：若小周与李工的分身需要交换不宜发在 180 人大群话题里的非 `L4` 详细堆栈，直接发在**小周与李工原本的 1v1 飞书私聊**（同样带 `[m-8f2a]`）——双方真人在飞书里透明可见，双方分身自动归入同一 `Mission` 视图，大群话题只同步脱敏结论（“`!81` 已合入”）。
4. **权威核验与各自关账**：小周的协调人分身用权威探针确认部署后新请求返回 `200`，在话题发出结单总结 `[m-8f2a#5 · 已结清]`；李工分身凭自己本地查到的 `!81 merged` `Observation` 核销李工的 `i_owe` 账本。

*(注：仍保留此前压测出的精简状态原则——`Mission` 共享状态仅设 `Active / Verifying / Closed / Abandoned` 4 态，招募/阻塞下沉为 `Task` 状态，避免部分认领死锁。)*

---

### 4.2 分身间协调该长什么样？（纯自然语言 vs 重 JSON vs 自然语言 + 轻尾标）

核验用户会话可发送的载体能力（`text`、富文本 `markdown/post`、文件）后，三种形态对比如下：

| 方案 | 人类观感 | 分身状态收敛与 `lark-cli` 防丢包补拉能力 | 结论 |
|---|---|---|---|
| **F1：纯自然语言（零标识）** | 最像闲聊 | **不可靠**：① `larkx` 休眠漏收时，`lark-cli im +messages-search` 没有确定性 `mission_id` 可搜，无法跨群和多个私聊精准捞回漏掉的消息；② 多台机器各自用大模型猜自然语言到了第几步极易分叉 | 不采用 |
| **F2：正文塞 JSON 协议块** | 群聊/私聊像机器日志，真人反感 | 解析简单，但严重破坏“以本人身份自然沟通”的体验 | 不采用 |
| **F3（推荐）：自然语言 Markdown + 单行轻文本尾标** | 正文 100% 是清爽的人类列表/短句，末尾仅缀一个极短引用标（如 `— [m-8f2a#2]`） | **兼得自然与精确**：① 真人无感，像工单号引用；② 一条 `lark-cli im +messages-search --query "m-8f2a" --as user` 即可跨全群与全私聊 100% 补齐漏包；③ `#2` 提供协调人单调递增序号，零歧义防乱序 | **强烈推荐** |

---

### 4.3 别人（及对方的分身）是否应该能看出某条消息是分身写的？

在去掉平台级 Bot 身份后，这是决定**社交信任**与**双分身防死循环**的核心设计抉择。对比三种策略：

| 策略 | 社交体验与人工接管 | 双分身开 `auto/bypass` 时的安全性 | 裁决 |
|---|---|---|---|
| **M0：一律不加标记（完全隐身）** | 本人开会时 `auto` 代发若措辞有偏差，同事误以为本人亲口承诺；日常真假难辨 | **危险**：小周分身与李工分身若都开了 `auto/bypass`，双方都看到 `from_id = 真人` 且无标记，互把对方当真人（`hop = 0`），**不仅引发无限乒乓互聊死循环，还会把分身的自动试探误判为“真人最高优先级指令”！** | **否决** |
| **M1（推荐）：仅无人值守自动发送（`auto` / `bypass`）加轻标，本人审阅点发（`default`）不加标** | **最符合真实责任归属**：在 `default` 档下，草稿经我亲眼审阅点击发送，代表我本人意志，发出干干净净的纯人工消息（零 AI 标签噪音）；仅当我在开会、分身按 `auto/bypass` **未经我逐条过目自动代发**时，尾标附带 `〔AI分身 · h1〕`（Mission 内合写为 `[m-8f2a#2 · AI分身 · h1]`），既坦诚免尴尬，又让同事知道随时可说“等本人确认” | **100% 闭环安全**：① 对方分身看到 `from_id == 小周` + `AI分身 · h1`，立即识别为分身自动发言，将跳数递增至 `h2` 并在 `hop == 2` 硬停；② 凡不带 `AI分身` 的本人消息即代表真人亲发（`hop = 0`），天然享有覆盖分身状态的最高人类优先级！ | **强烈推荐** |
| **M2：所有经分身起草的消息一律加标** | 连我自己点发送的普通 1v1 回复都挂“AI分身”尾巴，显得敷衍生硬，阻碍用户日常使用 `default` 拟稿 | 防环有效，但抹杀了“本人点发”与“机器盲发”的权威边界 | 不如 M1 |

> **双保险（防对方客户端不守规矩）**：除 M1 尾标外，在本地 Stage-1 内置**单会话自动连发熔断器**——同一会话在没有本人手动操作或新的权威业务 `Observation` 状态跃迁时，分身最多连续自动发出 **2 条** 消息即自动挂起转 `default` 待审。哪怕对方跑了一个不加标的野脚本，也绝不可能把本机拖入死循环。

---

### 4.4 没有 Bot 间 `ack` 回执，如何保证 `larkx` 丢包下的 Mission 可靠性？

在本人账号前提下，**绝不能让分身往人类的真实群聊和私聊里自动刷 `"收到 ack"`，也不能盲目重发整段话（因为 `larkx` 只是接收端本地漏同步，消息其实早已躺在飞书服务端聊天记录里，重发会导致真人在群里看到两条一模一样的复读消息！）**。正确做法是**“发端幂等一次上云 + 收端服务端拉取补洞 + 里程碑自包含检查点”**：

1. **发端一次上云不重发污染**：出站优先走 `lark-cli im +messages-send/reply --as user --idempotency-key <uuid>` 拿确定性服务端 `om_xxx` 回执；若回退 `larkx.send()` 遇到超时未明，先调 `larkx.history(chatId, { count: 5 })` 核实服务端是否已落库再决定补发，杜绝群内双发。
2. **收端靠 `lark-cli` 服务端拉取治愈 `larkx` 漏包（零聊天噪音）**：只要本机存在 `Active` 状态的 `Mission (m-xxxx)`，后台每 2~5 分钟、笔记本休眠唤醒瞬间、以及本机准备向该 `Mission` 发话前（JIT），自动静默执行一条官方只读查询：
   `lark-cli im +messages-search --query "m-xxxx" --as user`（若绑定了群话题则辅以 `+threads-messages-list`）。由于飞书服务端从未丢消息，**收端静默拉取即可 100% 找回 `larkx` 断线漏掉的所有状态变更，群里和私聊里 0 条多余消息**。
3. **协调人里程碑“自包含小总结”替代独立 `mission.sync` 报文**：≤5 人的 `Mission` 状态极小。每当分工确认、人工在 UI 改派或子任务完成时，协调人分身发出的正常人话进展里顺带列出最新一行任务表（如 `当前进度：T1 李工排查中 | T2 陈工已确认 a7c — [m-8f2a#3]`），本身就是全量快照，晚醒来的分身读到最新一条 `#3` 即刻对齐全局状态。
4. **语义回复即确认 + 静默超时转人工提醒**：成员接单/拒单/报进展本身就是业务确认；若超过邀请预设的 `ack_by` 时间（如紧急 15m、常规 2h）仍未搜到对方回复，协调人**不在群里自动连环催**，而是在发起人桌面 UI 温和提示：“李工暂未响应 T1（可能开会中），点此催问或改派”。

---

## 5. 去重后的待用户拍板问题（共 8 项，回复“是/Yes”即采纳推荐方案）

> 注：R1–R8 核心架构、17:34 四项 `Team/Mission` 领域决策、以及 17:38“全员个人身份 AI 分身（无协作 Bot）”均已列入 §2 `SETTLED`，以下仅保留最后 8 个收敛开关：

1. **分身间协调消息形态（对应 §4.2）**  
   **推荐方案**：采用**自然语言 Markdown + 单行轻尾标**（如 `— [m-8f2a#2]`），不使用飞书卡片隐藏 JSON 或大段代码块——正文保持 100% 真人可读（未装分身的同事也能直接打字参与协作），尾标提供 `mission_id` 供 `lark-cli` 跨群/跨私聊精准补拉与协调人 `#seq` 定序。**是否同意？（Yes 采纳）**

2. **外发消息的“AI 分身”可见标记策略（对应 §4.3）**  
   **推荐方案**：采用**按是否本人审阅区分（策略 M1）**——在 `default` 档下经你本人审阅点击发送的消息**不加任何 AI 标记**（纯本人发言，`hop = 0`）；仅在 `auto`（60 秒延迟）或 `bypass` 档下由分身**无人值守自动发出**的消息，末尾附带 `〔AI分身 · h1〕`（Mission 内合写为 `[m-8f2a#2 · AI分身 · h1]`），同时本地启用“无人工介入最多连续自动发 2 条”的防死循环熔断器。**是否同意？（Yes 采纳）**

3. **无聊天噪音的 `Mission` 防丢包可靠机制（对应 §4.4）**  
   **推荐方案**：不在真实群聊/私聊中自动发送 `"收到 ack"` 刷屏，也不盲目重发整段消息；改用**发端 `lark-cli --as user --idempotency-key` 幂等落库 + 收端定期/唤醒/发言前静默运行 `lark-cli im +messages-search --query <mission_id> --as user` 服务端补拉 + 协调人进展消息自带一行最新分工快照 + 超时未响应在发起人 UI 提示改派**。**是否同意？（Yes 采纳）**

4. **`Mission` 精简 4 态生命周期与正常 1v1 私密通道（重构草案 §2 & §4.1）**  
   **推荐方案**：一期每个 `Mission` 最多 ≤5 人，共享状态精简为 `Active / Verifying / Closed / Abandoned` 4 态（子任务独立跟踪 `unassigned / assigned / blocked / done / dropped`）；不宜发在大群话题里的非 `L4` 排障细节，经本人授权后直接走**双方真人原本的 1v1 飞书私聊**（挂同一 `mission_id`）或受限飞书云文档；协调人凭权威证据关 `Mission`，各成员凭各自本地 `Observation` 关个人账本。**是否同意？（Yes 采纳）**

5. **`FeishuUserSessionConnector` 可替换隔离与出站通道优先级（对应 §1.2 合规核查）**  
   **推荐方案**：鉴于 `larkx` 底层基于非官方网页协议 `LarkAgentX`，将其严格封装在 `FeishuUserSessionConnector` 接口内（用 `stream_alias` 合并 `numeric_id ↔ oc_id`，用 `outbound_echo_registry` 识别本机发信回显，审批事件 `approval.task.status_changed_v4` 走单进程 `WSClient`）；**出站优先调用合规幂等的 `lark-cli --as user`**，未来若停用 `larkx` 可零协议改动切换为 `lark-cli` 增量轮询。**是否同意？（Yes 采纳）**

6. **全量持久化五层具名存储与同租户可达边界（对应 R8/R9/R10）**  
   **推荐方案**：所有感知事件全量入库（低主动性仅抑制唤醒不丢数据），本地 SQLite 固定为 **`Working (RAM) / Hot (Observation 带 TTL) / Warm (Obligation + Episode + Team/Mission 副本) / Knowledge (Fact + Rule) / Archive (原始事件 + FTS5)`** 五层，将 `L1–L4` 唯一留给字节数据密级；协作限定在同租户彼此可达范围内（不做跨公司，砍掉盲中继/`Ed25519`/E2EE/DAG）。**是否同意？（Yes 采纳）**

7. **冷启动零打扰默认档位、纯手动滑块与取消每日硬配额（重构 R8 被驳回参数）**  
   **推荐方案**：新装全局默认设为 **`Initiative = 0`（静默记账分拣，零未经请求的外发草稿）+ `Gate = default`**；**不做任何自动升/降档算法**，两个旋钮仅在你手动拖动滑块时改变；砍掉“每会话每日限发 2 条”硬配额表，改靠 `hop ≤ 2`、连发熔断、顶栏今日自动外发计数与一键 `Stop / 降回 0 档` 控制。**是否同意？（Yes 采纳）**

8. **`Initiative = 3`（有据可答）的证据门槛与 `Knowledge` 沉淀边界（重构 R8 被驳回证据规则）**  
   **推荐方案**：在 `Initiative = 3` 下，分身仅凭**有效期内 `Hot Observation`** 或**你本人确认过的 `Knowledge` 事实/规则**即可拟答或代回（他人或对方分身的口头说法仅触发本地核验，不直接对外断言）；`Knowledge` 层的长期规则仅从你的显式确认/改稿/忽略动作写入，禁止模型从背景闲聊中静默自造规则。**是否同意？（Yes 采纳）**
