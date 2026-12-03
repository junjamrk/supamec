# 个人 Agent 的平台接入可行性

研究日期为 2026-12-03。范围为 Feishu/Lark、Slack、Microsoft Teams、企业微信、个人微信、GitHub 和 Email。
读者是需要决定首发接入方式、授权范围和产品承诺的产品及工程负责人。

**同一个本地 Agent 可以服务这些平台的用户。可复用的是理解一条工作关系、生成草稿、经授权回复的流程。** 每次安装能观察哪些会话、能代表谁发言、能否补齐离线窗口，要由该安装向核心声明。用户在客户端看到一条消息，只能作为验收样本，不能直接证明开发者 API 会投递它。

设想同事在现有私聊里请我处理一件事。我的 Agent 能自己发现吗？我能核对收件人，再从原处回复吗？下表按该旅程比较。主动发给 Agent 的私聊另行标明。

## 1. 对同一条用户旅程的回答

| 平台 | 个人 Agent 能从哪里发现工作 | 到哪能发、显示谁 | 只用笔记本能达到的程度 |
|---|---|---|---|
| Feishu/Lark | 用户授权读符合条件的 DM／群历史。bot 实时事件与用户审批状态有分别的订阅 | 获 scope 后以用户或 bot 回复原会话、话题 | 自建应用可 WSS，个人历史可轮询。字节租户实际 scope 为 **UNVERIFIED**。[IM](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list) · [出站](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create) · [WSS](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-) · [审批](https://github.com/larksuite/cli/blob/main/skills/lark-event/references/lark-event-approval.md) |
| Slack | 内部 app 可在成员授权及订阅范围收频道、DM、多人 DM。商业 AI 产品要按审查允许的路径读取 | 授权用户或 bot，可回复 thread | 内部可 Socket Mode。Marketplace 与 AI 产品的存储及分发边界见 §3。[Events](https://docs.slack.dev/apis/events-api/) · [Tokens](https://docs.slack.dev/authentication/tokens/) · [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/) · [分发条款](https://slack.com/terms/api) |
| Microsoft Teams | 企业账号可订用户参与的 chats，频道单独授权和订阅 | Graph 用户态回复。另有 Teams bot 身份 | 可轮询已选资源。常规实时订阅需要可达的接收设施。[订阅](https://learn.microsoft.com/en-us/graph/teams-changenotifications-chatmessage) · [发送](https://learn.microsoft.com/en-us/graph/api/chatmessage-post?view=graph-rest-1.0) · [投递](https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks) |
| 企业微信 | 智能机器人 DM／群 @ 可实时。另有受企业策略约束的员工聊天历史 | bot 在授权目标发言。特定小团队模式可本人署名 | 机器人可 WSS，CLI 可查询。企业存档需独立准入。[SDK](https://github.com/WecomTeam/aibot-node-sdk) · [历史](https://github.com/WecomTeam/wecom-cli/issues/102) · [署名](https://github.com/WecomTeam/wecom-cli/issues/9) · [存档条款](https://market.cloud.tencent.com/marketplace/protocols/8076) |
| 个人微信 | 已确认用户与绑定 Bot 的 direct 会话。原有好友私聊和群聊的全收件箱 **UNVERIFIED** | 已建立的 Bot 私聊内回复，显示 Bot | 腾讯插件用 HTTPS 长轮询。第三方商用及地区覆盖 **UNVERIFIED**。[腾讯插件](https://github.com/Tencent/openclaw-weixin) · [支持的会话](https://github.com/Tencent/openclaw-weixin/blob/main/src/channel.ts) · [协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md) |
| GitHub | 个人 Notifications 针对订阅、提及和 review 等。安装仓库的 PR、issue、review、check 有独立流 | 用户或 App 身份评论原对象，逐行 review 可回复 | classic PAT 可轮询 inbox。安装仓库可轮询对象或向可达入口推 webhook。[个人通知](https://docs.github.com/en/rest/activity/notifications) · [App 身份](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/differences-between-github-apps-and-oauth-apps) · [仓库事件](https://docs.github.com/en/webhooks/webhook-events-and-payloads) · [评论](https://docs.github.com/en/rest/pulls/comments) |
| Email | IMAP 观察所选 mailbox。Gmail REST 可做邮箱增量。外部 Workspace AI 产品另有 MCP 要求 | 经授权的邮箱发送或回复，收件人由邮件信封决定 | IMAP IDLE／轮询、Gmail 轮询可无公网入口。外部 AI 产品按 §8 选路。[IMAP](https://www.rfc-editor.org/rfc/rfc9051.html) · [Submission](https://www.rfc-editor.org/info/rfc6409/) · [Gmail Sync](https://developers.google.com/workspace/gmail/api/guides/sync) · [Workspace 迁移说明](https://developers.google.com/workspace/guides/quota-usage-tiers) |

### 1.1 如何解读覆盖

- **以用户身份**指平台承认该发言／查询来自授权用户。界面中另列实际发起动作的 Agent、所用安装、用户决定和回执。
- **实时**指平台向订阅方投递更新或维持增量长连接。轮询、用户交互时搜索和导出历史应在产品中分别标识。
- **全部**须同时限定组织、主体、已授权资源、时间窗和事件种类。只要其中一项未知，就不能依据“未收到”断言“没有发生”。
- **本机可运行**指用户无需对公网开放接收端。平台本身的托管服务、可选云队列和由我们运营的中继，在部署栏分别说明。
- **UNVERIFIED** 指官方证据缺失、限定产品／地区、来源有冲突或依赖目标租户配置。本文核的是公开 API、策略及厂商维护的 SDK／CLI，没有使用私人 token、真实租户消息或生产审批做验证。
- **跨公司**只讨论 connector 获准接收什么、能向谁披露什么。跨平台 agent 身份、组队路由和传输协议沿用独立研究。

### 1.2 与现有协议的接缝

本报告使用 `StreamRef(connector_id,stream_id,thread_id?)` 区分平台容器，以 `ActorRef` 表达发送主体，以 `audience` 记录出站实际可见范围。由 API 得到的可见消息、从业务系统读取的当前状态和本地 Agent 推断，分别保留来源。[Stream 协议 §2](./stream-protocol.md#2-统一事件信封event-envelope与流语义规范)

现有 Source 已有 `manifest/conversations/members/resolve/sync/history/send` 以及 `next_batch`、覆盖和 gap。这里提出的是这些字段和能力位在各平台的含义。没有修改协议或代码。具体需要扩展的 schema 见 §9.3。[Source 协议 §3.2](./source-protocol.md#32-source谁能在哪个会话发言)

## 2. Feishu / Lark　从飞书用户的一次审批开始

同事私聊我、同事在群里 @机器人、审批任务轮到我，这三件事会同时出现在客户端。connector 应为它们分别记录授权、传输和恢复方式。[会话历史](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list) · [IM 事件](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1) · [用户审批订阅](https://github.com/larksuite/cli/blob/main/skills/lark-event/references/lark-event-approval.md)

| 用户要做什么 | 身份、scope 和可见范围 |
|---|---|
| 连接公司帐号 | `user_access_token`（UAT）以授权用户行动。`tenant_access_token`（TAT）以应用行动。自建应用受版本发布及租户免审／需审设置控制。商店应用另有平台审查、租户安装及升级授权。[凭证](https://open.feishu.cn/document/server-docs/api-call-guide/calling-process/get-access-token?lang=zh-CN) · [租户权限审核](https://open.feishu.cn/document/ukTMukTMukTM/uQjN3QjL0YzN04CN2cDN?lang=zh-CN) · [Lark scopes](https://open.larksuite.com/document/server-docs/getting-started/overview-of-app-scopes) |
| 列举本人会话 | 用户身份可请求 `p2p,group`，官方 CLI 默认只列群。目录有会话 ID 之后还要验证消息读取。会话、群成员和消息分别授权。[会话参数](https://github.com/larksuite/cli/blob/main/skills/lark-im/references/lark-im-chat-list.md) · [IM API](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1) |
| 读本人的聊天 | `GET /im/v1/messages` 的用户身份路径按 DM／群分别要求 `im:message.p2p_msg:get_as_user`／`im:message.group_msg:get_as_user`，并取得 `im:message:readonly` 或 `im:message`。历史端点还明列启用 bot 与被查询群须入群等前置条件。[历史 API 的权限和错误码](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list) |
| 在线听 bot | `im.message.receive_v1` 的 bot DM、群内 @、所在群普通消息分别受 `im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`im:message.group_msg` 控制。其他 bot 在群里发的消息需相应 `include_bot` 自建应用权限。[接收事件与权限](https://open.larkenterprise.com/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/events/receive) · [SDK 订阅身份](https://github.com/larksuite/node-sdk) |
| 代用户／以 bot 发言 | 官方发送及回复支持用户身份，需 `im:message.send_as_user` 和 `im:message`。bot 走相应发信授权，如 `im:message:send_as_bot`。群和 DM 有各自目标，线程回复可选 `reply_in_thread=true`。[发送 API](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create?lang=en-US) · [回复](https://github.com/larksuite/cli/blob/main/skills/lark-im/references/lark-im-messages-reply.md) |

**能实时收到用户看见的全部消息吗？** 对 bot 未参与的人与人私聊，可按用户权限轮询。当前公开 IM 事件文档不足以证明全个人 inbox 推送。申请用户读权限后仍应分别展示“已订阅事件的范围”和“可查询历史的范围”。[IM 事件目录](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1) · [官方 CLI 事件类型](https://github.com/larksuite/cli/blob/main/skills/lark-event/SKILL.md) · [历史接口](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list)

### 2.1 历史、消息变化与卡片

- **回填**　`page_token` 续页，每页 1–50 条。聊天可按创建时间拉窗口。话题根之后，再用 `container_id_type=thread` 分页取回复。thread 不支持同样的时间窗。历史端点标示 1,000 次/分钟、50 次/秒。[List messages](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list)
- **留存**　租户可配置消息保留与删除，保密群可返回 231203，某些跨组织场景下用户态历史可返回 231204，入群前的话题也可能不可读。具体群最早可读日期应由首次 sync 观测。[API 错误码](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list) · [管理员数据保留](https://www.feishu.cn/hc/zh-CN/articles/229673951244-管理员使用数据保留)
- **撤回与反应**　有 `im.message.recalled_v1` 和 reaction 的 `created_v1/deleted_v1`，须按事件身份和授权范围使用。历史对象可给出 `updated/update_time/deleted`。普通消息每次编辑的完整推送 **UNVERIFIED**。[事件目录](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1) · [消息字段](https://open.feishu.cn/document/server-docs/im-v1/message/intro)
- **回复**　原消息的 `root_id/parent_id` 用来还原平台内的回复关系。不能用原生 `root_id` 自动填协议中代表跨流传播的 `correlation.root_id`。[消息字段](https://open.feishu.cn/document/server-docs/im-v1/message/intro)
- **读卡**　在有权读的会话中，可请求 `card_msg_content_type=user_card_content` 获取适用卡片的内容。卡片 JSON 可提取标题和实体线索，第三方按钮仍归原应用处理。[历史卡片参数](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list) · [回调机制](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/receive-and-handle-callbacks)

飞书明确要求用 `message_id` 处理重复 IM 推送，不依赖 `event_id`。审批事件则可以用其独立事件 ID 去重，变更记录还需保留所改的对象。建议为每个事件族单列去重键。[IM 接收规范](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md) · [审批事件](https://github.com/larksuite/cli/blob/main/skills/lark-event/references/lark-event-approval.md)

### 2.2 审批通知有独立的用户授权

1. 订阅个人任务 `approval.task.status_changed_v4`，用 `approval:task:read` 和 `POST /approval/v4/tasks/subscription`。实例级变化走 `approval.instance.status_changed_v4` 及实例订阅、对应 scope。[事件与 scope](https://github.com/larksuite/cli/blob/main/skills/lark-event/references/lark-event-approval.md)
2. 建议只启用 `INVOLVED_APPROVAL`。`MANAGED_APPROVAL` 还包含本人管理的定义。官方 CLI 省略参数会注册两种关系，退出 listener 后服务端订阅仍在。撤权／停用流程须单独处理。[订阅生命周期](https://github.com/larksuite/cli/blob/main/skills/lark-event/references/lark-event-approval.md)
3. 以 task、instance、status 归一化 `bot.notified`。离线后可用任务查询取当前状态。历史逐次变化的重放窗口 **UNVERIFIED**。应用按审批定义订阅的旧事件 `approval_task` 属于另一种授权。[审批 API](https://open.feishu.cn/document/server-docs/approval-v4/approval-overview) · [用户事件字段](https://github.com/larksuite/cli/blob/main/skills/lark-event/references/lark-event-approval.md)
4. 自有卡片可注册 `card.action.trigger`，交互需在 3 秒内响应。建议先确认接收，耗时动作异步执行。收到提示与决定是否同意审批分属两次操作。[卡片回调](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/receive-and-handle-callbacks)

### 2.3 本机运行与对外推广

自建应用可从笔记本建立 SDK WebSocket，不需公网入站。同一 app 最多 50 连接，事件随机给其中一个。多人共用 app 的本机连接可能各自缺消息。商店应用须按支持的服务器回调模式接事件，或把个人版本降为用户态 HTTP 轮询。[长连接条件与集群模式](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-)

官方 CLI 提供设备授权和 OS 凭证存储。申请 `offline_access` 后应串行刷新并原子替换失效的旧 refresh token。建议将 app secret 与个人凭证分开保管，以用户、租户、app 绑定本地 checkpoint。[官方 CLI](https://github.com/larksuite/cli) · [刷新与轮换](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/refresh-user-access-token-v3)

外部共享 bot 的建联与跨组织代调用有额外限制。字节租户的 Advanced scopes、允许的模型处理方式、Lark 国际租户对这些接口的实际开放状态均为 **UNVERIFIED**。飞书隐私政策说明第三方应用依据用户授权取得所需信息，用户可撤回授权。启用外部模型前还需确认该组织批准的用途。[外部机器人条件](https://open.feishu.cn/document/develop-robots/add-bot-to-external-group?lang=zh-CN) · [权限清单](https://open.larkoffice.com/document/ukTMukTMukTM/uYTM5UjL2ETO14iNxkTN/scope-list) · [平台隐私政策](https://www.feishu.cn/privacy?lang=zh)

## 3. Slack　内部试点与商业版要选不同的接入方式

**个人授权可以读写 Slack，但“成员可见”“实时收到”“允许长期保存”是三个不同的集合。** 企业内部试点可以验证成员事件。面向多家客户的产品还要满足分发、AI 应用审查和跨组织数据使用条件。[Events API](https://docs.slack.dev/apis/events-api/) · [API Terms](https://slack.com/terms/api) · [Marketplace 指南](https://docs.slack.dev/slack-marketplace/slack-marketplace-app-guidelines-and-requirements/)

| 视角 | 读取／实时接收 | 发言主体 |
|---|---|---|
| OAuth user token `xoxp` | 经 member OAuth 和所授 scopes 读取。Events API 可单列订阅 user events，覆盖按成员身份对相应会话投递的事件。[Tokens](https://docs.slack.dev/authentication/tokens/) · [Events](https://docs.slack.dev/apis/events-api/) | `chat:write` 代表授权成员发送，展示真实的用户身份。建议显式预览收件人和正文。[Scope](https://docs.slack.dev/reference/scopes/chat.write/) |
| Bot token `xoxb` | 按 bot 的会话成员关系接收。收到自身 DM 或加入频道的消息，不会据 owner 安装取得 owner 与他人的 DM。[Events](https://docs.slack.dev/apis/events-api/) · [History](https://docs.slack.dev/reference/methods/conversations.history/) | 默认显示 bot。`chat:write.customize` 可更改展示，Slack 要求用户有明确、可预期的触发动作。仍记录底层 bot 身份。[chat.postMessage](https://docs.slack.dev/reference/methods/chat.postMessage/) |
| App-level token `xapp` | `connections:write` 用于开 Socket Mode 连接，非某个成员的读取授权。[Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/) | 执行消息 API 另需相应 user 或 bot token。[Token 类型](https://docs.slack.dev/authentication/tokens/) |

Workspace Owner 可启用安装审批、预批准或限制 app。Enterprise Grid 可由 org 集中管理，多 workspace 安装需要按 workspace／成员解析事件的授权。Slack Connect 在一侧授权只赋予该侧可授予的范围。发到共享频道时受众包括外部成员。[Workspace 审批](https://slack.com/help/articles/222386767-Manage-app-approval-for-your-workspace) · [Enterprise 管理](https://docs.slack.dev/admins/managing-app-approvals/) · [Slack Connect](https://docs.slack.dev/apis/slack-connect/)

### 3.1 哪些消息能进本机

| 需要接收的会话 | 对应的事件和历史 scope |
|---|---|
| 公共频道 | `message.channels`、`channels:history`。用户有时可查未加入的公开频道。该历史读取能力不能直接当作实时订阅清单。[事件](https://docs.slack.dev/reference/events/message.channels/) · [可读历史](https://docs.slack.dev/reference/methods/conversations.history/) |
| 私有频道 | `message.groups`、`groups:history`，受授权主体所在的私有频道约束。[事件](https://docs.slack.dev/reference/events/message.groups/) · [History](https://docs.slack.dev/reference/methods/conversations.history/) |
| DM | `message.im`、`im:history`。用户与 bot 参与的 DM 集合分别计算。[事件](https://docs.slack.dev/reference/events/message.im/) · [Events API](https://docs.slack.dev/apis/events-api/) |
| 多人 DM | `message.mpim`、`mpim:history`。按授权主体参与的 MPIM 判断。[事件](https://docs.slack.dev/reference/events/message.mpim/) · [Events API](https://docs.slack.dev/apis/events-api/) |

Events API 是尽力投递。每 workspace 每 app 每 60 分钟最多 30,000 个事件，超量会发 `app_rate_limited`。部分 message subtype 不分发，ephemeral 消息也不能从历史恢复。因此即便四类 scope 全部获批，UI 仍应写明覆盖范围。[投递机制与额度](https://docs.slack.dev/apis/events-api/) · [Message subtypes](https://docs.slack.dev/reference/events/message/) · [Ephemeral](https://docs.slack.dev/reference/methods/chat.postEphemeral/)

**跨公司的原生成员。** Slack Connect 的 `conversations.members` 返回频道成员的 user ID，其中可包括外部成员。`users.info` 按权限取资料，外部成员的部分字段可能缺失。建议按 workspace、channel 和 stable user ID 解析参与者，已进入共享频道的消息标记外部受众。内部 DM 默认不随共享频道输出。[成员列表](https://docs.slack.dev/reference/methods/conversations.members/) · [Slack Connect 用户与事件](https://docs.slack.dev/apis/slack-connect/)

### 3.2 恢复、变化和出站

- **主楼与回复**　用 `conversations.history(channel,oldest,latest,cursor)` 拉时间窗口，用 `conversations.replies(channel,ts,cursor)` 读指定 thread。`next_cursor` 用于继续这一轮翻页。持久化时间水位和 channel/root ID。[History](https://docs.slack.dev/reference/methods/conversations.history/) · [Replies](https://docs.slack.dev/reference/methods/conversations.replies/)
- **速率分层**　对 2025-05-29 起新建的商业未上架 app 及既有此类 app 的新安装，上述两方法各 1 次/分钟，每页默认及上限 15 条。修订公告明确既有安装不受新限额影响。内部自建及 Marketplace 保持 Tier 3（50+ 次/分钟）。按方法、workspace 和 `Retry-After` 调度。[修订公告](https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps/) · [配额](https://docs.slack.dev/apis/web-api/rate-limits/)
- **留存**　Free 一般可看近 90 天，超过一年会删除，还可能选择较短留存。付费 workspace 可配置消息及编辑、删除记录留存。不得通过 app 绕过方案限制。[Free 方案](https://slack.com/help/articles/27204752526611-Feature-limitations-on-the-free-version-of-Slack) · [Retention](https://slack.com/help/articles/203457187-Customize-data-retention-in-Slack) · [Marketplace 指南](https://docs.slack.dev/slack-marketplace/slack-marketplace-app-guidelines-and-requirements/)
- **变更**　`message_changed`、`message_deleted.deleted_ts` 表示消息变更及目标。`reaction_added/removed` 需 `reactions:read`。建议以 `team + channel + ts` 定位消息、`event_id` 区分变化。离线期间消失的变更只标 gap。[修改](https://docs.slack.dev/reference/events/message/message_changed/) · [删除](https://docs.slack.dev/reference/events/message/message_deleted/) · [Reaction 增](https://docs.slack.dev/reference/events/reaction_added/) · [Reaction 删](https://docs.slack.dev/reference/events/reaction_removed/)
- **卡片**　获准读取的 app 消息可能有 `bot_id`、`bot_profile`、`blocks` 等字段。只从实际 payload 提取业务链接和 ID。通用审批实体及任意第三方交互授权 **UNVERIFIED**。[Bot message](https://docs.slack.dev/reference/events/message/bot_message/) · [Block Kit 消息](https://docs.slack.dev/reference/methods/chat.postMessage/)
- **发言与按钮**　`chat.postMessage` 支持 `thread_ts` 和 `blocks`。自有 app 的 `block_actions` 要在 3 秒内 ack，再执行后续动作。普通 send 只给平台返回的 `channel/ts` 入账。[发送](https://docs.slack.dev/reference/methods/chat.postMessage/) · [交互](https://docs.slack.dev/interactivity/handling-user-interaction/)

### 3.3 能否做一个交给任意 Slack 用户安装的版本

**本机内部试点。** Socket Mode 从本机发起 WebSocket，可收事件和按钮交互。每 app 最多十个并行连接，同一 payload 可给任一连接。多人直接复用一个 `xapp` 会导致消息错投到别人的 listener。建议一套试点只用一处受控接收端，或隔离 app。多租户发版不分发共享 app 凭证。[Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/)

**公开分发。** Socket Mode app 不能上公开 Marketplace。桌面 PKCE redirect 可拿 user scopes，不能用同一条路径取得 bot scopes。自定义 URI 的桌面流程会签发轮换 token，启用 PKCE 时 refresh token 有效期 30 天。建议用 OS 密钥库保存用户 token。商业产品可以本地按需访问，或以获审的 HTTP 事件入口服务获准的互动场景。[Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/) · [Desktop PKCE](https://docs.slack.dev/authentication/using-pkce/) · [Marketplace](https://docs.slack.dev/slack-marketplace/slack-marketplace-app-guidelines-and-requirements/)

**商业授权。** 对外提供应用须获安装组织对处理数据的授权。商业分发包括 freemium 或连接到付费产品，原则上需 Marketplace 或另行协议。对第三方供应商，条款限制用 API Data 训练 LLM、未经额外协议批量导出消息／文件、以及让一组织的数据直接使另一组织或第三方获益。开发者政策也禁止冒充用户、虚假表示和 spam。成员提供 OAuth consent 以后，仍需遵守这些限制。[App Developer Policy](https://docs.slack.dev/developer-policy/) · [Slack API Terms](https://slack.com/terms/api)

**AI 用户体验。** 启用 Agent or Assistant UI 的 Marketplace app，其指南要求 zero-copy，只存 metadata，按需读正文。按 automation platform 上架还有用户 history scopes 限制。我们会被归入哪类、会批准哪些事件均为 **UNVERIFIED**。不能把内部试点当作商业许可。[审核指南](https://docs.slack.dev/slack-marketplace/slack-marketplace-app-guidelines-and-requirements/)

**按需读取的可行产品。** Real-time Search（原 Data Access API）按用户交互取上下文。私有会话或 Slack 外发起的查询需用户 token。从 Slack Connect 共享频道发起的查询受该频道限制。第三方不能据此建立客户的持久索引。为补充 RTS 申请用户 `*:history` 的 app，指南还要求避免订阅 user-level message events。Slack MCP 可作按需 Capability，适用 internal／Marketplace app。[RTS](https://docs.slack.dev/apis/web-api/real-time-search-api/) · [更名公告](https://docs.slack.dev/changelog/2026/02/17/slack-mcp/) · [Slack MCP](https://docs.slack.dev/ai/slack-mcp-server/) · [API Terms](https://slack.com/terms/api)

## 4. Microsoft Teams　个人 chats 和团队 channels 要分开接入

以工作或学校账号为范围。用 Microsoft Graph 的 delegated token 才能代表登录用户。Teams bot 有自身安装范围。组织可用 Entra consent policy 限制普通成员授权。[Graph permissions](https://learn.microsoft.com/en-us/graph/permissions-reference#chatread) · [租户 consent](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/configure-user-consent)

| 接入选择 | 对产品的影响 |
|---|---|
| 用户参与的 chats | 对 `/users/{id}/chats/getAllMessages` **创建订阅**可用 delegated `Chat.Read`，覆盖此人的单聊与多人 chats。批量**读取历史**的同名 GET 只支持 application 权限。个人 Microsoft account 的支持应按 endpoint 区分。[订阅资源](https://learn.microsoft.com/en-us/graph/teams-changenotifications-chatmessage) · [批量 GET 权限表](https://learn.microsoft.com/en-us/graph/api/chats-getallmessages?view=graph-rest-1.0) |
| 公开／私有／共享频道 | 逐频道订 `/teams/{tid}/channels/{cid}/messages`。delegated `ChannelMessage.Read.All` 需管理员同意。全租户订阅要求 application permission。共享频道 application context 受拥有频道的 tenant 限制。[订阅范围](https://learn.microsoft.com/en-us/graph/teams-changenotifications-chatmessage) · [Scope](https://learn.microsoft.com/en-us/graph/permissions-reference#channelmessagereadall) · [频道可见性](https://learn.microsoft.com/en-us/graph/api/channel-list-messages?view=graph-rest-1.0) |
| Teams bot／RSC | 默认群／频道内按 @mention 投递。会话或团队所有者授予 resource-specific consent 后，bot 可收该范围内人发的消息，其他 bot 和 Workflows 消息仍有投递限制。[RSC 与实际投递](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/channel-messages-for-bots-and-agents) |
| 补史与恢复 | delegated 按 chat、channel 列消息，单页至多 50，跟进完整 `@odata.nextLink`。频道回复独立翻页。跨该用户 chats 的 `getAllMessages/delta` 是 application 权限，有八个月窗口，增量持久化 `@odata.deltaLink`。[Chat list](https://learn.microsoft.com/en-us/graph/api/chat-list-messages?view=graph-rest-1.0) · [Channel list](https://learn.microsoft.com/en-us/graph/api/channel-list-messages?view=graph-rest-1.0) · [Delta](https://learn.microsoft.com/en-us/graph/api/chatmessage-delta?view=graph-rest-1.0) |
| 编辑、删除、反应、线程 | Change notifications 支持 created、updated、deleted。`chatMessage` 提供编辑／删除时间、`reactions`、`messageHistory`、频道 `replyToId` 及系统事件。通过字段比较判断改动，更新事件本身不足以证明是一次编辑。[事件](https://learn.microsoft.com/en-us/graph/teams-changenotifications-chatmessage) · [chatMessage](https://learn.microsoft.com/en-us/graph/api/resources/chatmessage?view=graph-rest-1.0) |
| 业务系统通知 | 系统事件可有结构化 `eventDetail`。Approvals 还提供独立的 `approvalItem` 查询。本轮确认版本为 beta、用户权限为 `ApprovalSolution.Read`。稳定版和目标租户覆盖均 **UNVERIFIED**。[消息对象](https://learn.microsoft.com/en-us/graph/api/resources/chatmessage?view=graph-rest-1.0) · [Approval item](https://learn.microsoft.com/en-us/graph/api/approvalitem-get?view=graph-rest-beta) |
| 发送和按钮 | 正常代人发 chat／频道及回复分别用 delegated `ChatMessage.Send`／`ChannelMessage.Send`。application `Teamwork.Migrate.All` 用于迁移。bot 可以自己的身份发 Adaptive Cards，`Action.Execute` 回调所属 bot。[Chat send](https://learn.microsoft.com/en-us/graph/api/chat-post-messages?view=graph-rest-1.0) · [Channel send](https://learn.microsoft.com/en-us/graph/api/chatmessage-post?view=graph-rest-1.0) · [Adaptive Cards](https://learn.microsoft.com/en-us/microsoftteams/platform/task-modules-and-cards/cards/universal-actions-for-adaptive-cards/overview) |

**笔记本方案。** 本机以 MSAL 公共客户端和系统保护的 token cache，轮询用户勾选的会话。实时 Graph webhook 要可达的 HTTPS 端点，或用 Azure 托管投递设施。`chatMessage` 订阅寿命最长约三天。含 resource data 还需加密与更短的续订周期。没有公网入口仍能收窄到轮询，不应展示“实时全覆盖”。[Webhook](https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks) · [订阅时限](https://learn.microsoft.com/en-us/graph/api/resources/subscription?view=graph-rest-1.0) · [Graph 订阅](https://learn.microsoft.com/en-us/graph/teams-changenotifications-chatmessage) · [MSAL cache](https://learn.microsoft.com/en-us/entra/msal/dotnet/how-to/token-cache-serialization)

**组织政策与预算。** 管理员可为 chats 和 channels 配置不同 retention。合规副本不会直接出现在普通用户 API。限流取决于操作、app、租户和资源，例如频道发帖每 app 每频道每秒 1 次。收到 429 退避。Microsoft API Terms 约束数据抓取、保留和授权用途。试点应只订所需资源。[保留](https://learn.microsoft.com/en-us/purview/retention-policies-teams) · [Teams 限额](https://learn.microsoft.com/en-us/graph/throttling-limits#microsoft-teams-service-limits) · [API Terms](https://learn.microsoft.com/en-us/legal/microsoft-apis/terms-of-use)

## 5. WeCom（企业微信）　同一帐号可以授予哪些权限

可以先交付一个由员工在企微里对话、在群中被 @ 的助手。用户本人署名和已有会话历史存在额外路径，但取决于企业策略。采购了存档的企业还面临用途和数据主体同意要求。[智能机器人](https://github.com/WecomTeam/aibot-node-sdk) · [个人署名条件](https://github.com/WecomTeam/wecom-cli/issues/9) · [企业存档条款](https://market.cloud.tencent.com/marketplace/protocols/8076)

| 入口 | 谁授权、谁在行动 | 实际能看到什么 |
|---|---|---|
| 智能机器人 API | 管理员控制谁能创建，机器人用自己的 `botId + secret` | 给 Bot 的私聊、群内 @Bot 的消息与自有卡片事件。可以本机 WebSocket 接收。全部员工 DM／无 @ 群聊不在已证范围。[腾讯接入](https://cloud.tencent.com/document/product/213/129174) · [群触发条件](https://cloud.tencent.com/document/product/1831/137051) · [官方 SDK](https://github.com/WecomTeam/aibot-node-sdk) |
| CLI 消息授权 | 扫码授权人与机器人各有身份。维护者明确 ≤10 人的小团队模式可经 `send_message` 以授权人本人发信 | `wecom-cli chat` 有单聊和群聊记录查询。企业策略可能拒绝，同一帐号其他 API 仍可用。无法据此保证大型企业个人全量历史或实时订阅。[发件显示身份](https://github.com/WecomTeam/wecom-cli/issues/9) · [维护者确认 chat](https://github.com/WecomTeam/wecom-cli/issues/102) · [策略错误](https://github.com/WecomTeam/wecom-cli/issues/135) |
| 自建企业应用 | 使用企业／应用身份和管理员配置的回调 | 接收发给应用的消息及其授权事件。HTTP 加密回调需要企业微信可达的地址。发送应用消息不会把发件人显示成任意员工。[企微官方插件的两种模式](https://github.com/WecomTeam/wecom-openclaw-plugin/blob/main/README.zh.md) |
| 审批与微信客服 | 审批应用按权限、模板配置。客服由管理员选择授权客服帐号 | 特定模板的审批变化、客户与企业客服的交互，分别归入审批流和客服会话。[审批连接说明](https://hiflow.tencent.com/document/applications/wwx-approve/) · [微信客服授权](https://cloud.tencent.com/document/product/269/117050) |
| 会话内容存档 | 企业按最终用户采购、开通和配置范围 | 用于企业合规的内外部会话采集。个人 OAuth 或一位员工自愿登录，不能替代企业授权及数据主体同意。[存档定义](https://cloud.tencent.com/document/product/1194/41427) · [服务条款](https://market.cloud.tencent.com/marketplace/protocols/8076) |

### 5.1 智能机器人可直接在笔记本运行

- **接收**　SDK 主动建 WebSocket，消息带 `aibotid/msgid/from.userid/chattype`，群有 `chatid`。建议用企业和 bot 实例限定原生 ID 命名空间，未知群名单返回 `membership=unknown`。[官方消息结构](https://github.com/WecomTeam/aibot-node-sdk)
- **发送**　机器人可被动回复、主动发 Markdown、媒体或模板卡片。官方 CLI 的 `message aibot send` 可发给授权人，或发给机器人最近有往来的会话。其他目标应以本次 `sessions list` 实际返回为准。[SDK](https://github.com/WecomTeam/aibot-node-sdk) · [CLI 发送范围](https://github.com/WecomTeam/wecom-unified/blob/main/skills/wecom-unified/references/wecomcli-message.md)
- **交互**　模板卡片点击产生 `template_card_event`。SDK 要求响应点击的 `updateTemplateCard` 在 5 秒内调用。`feedback_event` 是机器人回复的反馈，不能当作群内通用 reaction。[SDK 事件与时限](https://github.com/WecomTeam/aibot-node-sdk)
- **恢复**　`quote` 可带引用内容。Bot 的离线事件重放、按时间补任意线程、消息编辑／撤回／emoji 通用事件及固定 QPS 均为 **UNVERIFIED**。此模式默认 `local_journal/none`，断线如实记 gap。[SDK 公开事件与接口](https://github.com/WecomTeam/aibot-node-sdk)
- **凭证**　建议每个企业／机器人单独保管 secret，只交给该实例的接收进程，断线重连不切换他人实例。[SDK 鉴权](https://github.com/WecomTeam/aibot-node-sdk)

### 5.2 员工授权可查询的历史要现场验证

维护者确认 CLI 自 v1.1.0 提供单聊和群聊的会话及记录查询，又确认 `853006` 是企业策略限制。小团队的本人署名答复只适用于其所述模式。大型企业是否可开通及允许的对象、历史天数、分页键、稳定消息 ID 和限速均为 **UNVERIFIED**。[历史支持](https://github.com/WecomTeam/wecom-cli/issues/102) · [企业策略答复](https://github.com/WecomTeam/wecom-cli/issues/135) · [本人署名](https://github.com/WecomTeam/wecom-cli/issues/9)

建议用一条双方知道的私聊和一条普通群消息做只读验证。本机留有凭证也可能已失去“消息”授权，设置页宜展示最近一次成功的读取范围。若只能收 bot，则仍可向用户明确交付 Bot 模式。[授权有效期答复](https://github.com/WecomTeam/wecom-cli/issues/87) · [机器人会话范围](https://github.com/WecomTeam/wecom-unified/blob/main/skills/wecom-unified/references/wecomcli-message.md)

### 5.3 业务通知、微信客服与存档

**审批。** 腾讯配置指引要求审批权限、选择模板并设置 URL、Token、Key。可区分发起、同意、拒绝，以审批编号定位后续查询。建议作为结构化 `bot.notified` 接入。原生 `sys_approval_change` 在目标企业可收到的模板及字段为 **UNVERIFIED**。[腾讯审批配置](https://hiflow.tencent.com/document/applications/wwx-approve/) · [原生回调入口](https://developer.work.weixin.qq.com/document/path/91815)

**客服。** 微信客户进入企业授权的客服帐号后，服务方才有该客服通道的关系。其消息同步有独立 `kf/sync_msg` 入口。管理员授权指定客服帐号，不赋予读取客户好友会话的权利。该原页本轮未能直读，历史窗口、页长、回复条数和回调依赖的精确数值标 **UNVERIFIED**。[腾讯客服授权](https://cloud.tencent.com/document/product/269/117050) · [客服同步入口](https://developer.work.weixin.qq.com/document/path/94670)

**存档。** 条款要求采购方明确说明所收集的种类、目的、保存地点和期限以及共享情况。收集个人信息须取得最终用户或相关数据主体明确同意，另作他用需要另行授权。购买许可不能自动授权给员工的个人模型或另一家公司。[腾讯存档条款 §§2、4、5](https://market.cloud.tencent.com/marketplace/protocols/8076)

传统存档 SDK 接口入口为 `GetChatData`。其 `seq` 起点／包含性、最大回看天数、实际批量与 QPS、租户适用版本、撤回类型及部署平台，本轮未能直接复核原页，均标 **UNVERIFIED**。建议企业侧核实这些条件，再决定是否提供范围受控的只读 Source。[原生 SDK 入口](https://developer.work.weixin.qq.com/document/path/91774) · [数据备份服务约定](https://market.cloud.tencent.com/marketplace/protocols/8076)

建议将存档密钥与员工本机隔离。即便企业侧获准读取存档，也只向特定 owner 投递获准用于该目的的数据、授权有效期与可回溯边界。个人端不借存档获得用户发言能力。

## 6. 个人微信 Weixin / WeChat　官方 Bot 能接哪一段对话

**“微信用户能和自己的 Agent 聊”已有腾讯一手实现。“Agent 能替我收发原有好友和群聊”仍缺少公开的个人号 API 依据。** 两者在产品上应显示不同的覆盖范围。[腾讯官方插件](https://github.com/Tencent/openclaw-weixin) · [支持的 chatTypes](https://github.com/Tencent/openclaw-weixin/blob/main/src/channel.ts) · [Bot 协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md)

| 问题 | 普通微信帐号实际获得的能力 |
|---|---|
| 用户如何授权 | 通过官方 iLink／微信插件扫码绑定，获得独立 Bot token、Bot ID 和绑定用户 ID。该通道体现个人绑定，未发现面向所有原有会话的用户 token。[认证流程](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md) |
| 能读哪些消息 | 官方 OpenClaw-Weixin channel 声明 `chatTypes: ["direct"]`。用户发给 agent 的文字／媒体可处理。好友 DM、既有微信群、个人系统通知和群成员册的通用读取均 **UNVERIFIED**。[Channel 声明](https://github.com/Tencent/openclaw-weixin/blob/main/src/channel.ts) · [消息类型](https://github.com/Tencent/openclaw-weixin) |
| 是否必须提供公网服务 | 笔记本可通过 HTTPS `getUpdates` 长轮询，`sendMessage` 发 Bot 消息，无需公网回调。扫码凭证属于本次 bot 绑定，建议 token 与上下文仅存本机密钥库。[客户端协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md) |
| 能连续多久、能补什么 | `get_updates_buf` 是 Bot 增量 checkpoint，首轮可传空，后续传上次非空值。按时间或会话拉取旧聊天记录、服务端 buffer 的持久期限和稳定速率为 **UNVERIFIED**。[getUpdates](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md) |
| 发给谁、以谁署名 | 回复用入站 `context_token`。插件缺 token 仍会尝试发送，官方说明没有服务端成功保证。以 Bot 回复已建立关系的对端可交付。用个人微信号给任意好友／群代发为 **UNVERIFIED**。[发送约束](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md) |
| 编辑、撤回、反应、线程、卡片 | 部分消息项可带引用。插件列出文字、图片、语音、文件和视频。通用编辑、撤回、reaction、可分页原生 thread、系统审批卡与按钮回调均 **UNVERIFIED**。[协议对象与操作](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md) |

**转发材料的身份。** 假设用户把原群的一张审批截图发给 Bot，本机只能证实“绑定用户在 Bot 私聊中发来此附件”。将这次投递记作 `message.posted`，原发件人、原群名单、审批状态保留为未知。不能合成一个已认证的审批机关或第三方参与者。

**崩溃恢复。** 建议把 `get_updates_buf` 作为安装级水位。同一批消息全部入账后提交，再为每个 DM 切分本地游标。有客户端生成的 `client_id`，尚无足够证据可承诺跨重试的服务端幂等，超时先标 `outcome_unknown`。[iLink 消息与发送字段](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md)

**本机实际存储。** 腾讯参考实现按 account 写 credentials、sync buffer 和 context tokens 到不同文件，对凭据文件尝试设置 `0600`。产品应核验文件权限、备份和退出后清理。采用 OS 密钥库属于本产品的加固选择。[腾讯账号存储源码](https://github.com/Tencent/openclaw-weixin/blob/main/src/auth/accounts.ts)

**协议与地区。** 微信软件协议限制未经许可的第三方软件登录、自动化控制和读取软件数据。首期建议使用腾讯发布的接入路径。第三方自研客户端的生产接入、商业发行授权及各地区国际版 WeChat 的同等可用性均为 **UNVERIFIED**。公众号和企业客服应作为各自服务身份单独显示。[微信软件许可 §8.2.1](https://oper.my-qcloud.com/cgi-bin/readtemplate?lang=zh_CN&s=default&t=weixin_agreement) · [微信官方插件](https://github.com/Tencent/openclaw-weixin) · [微信客服](https://cloud.tencent.com/document/product/269/117050)

## 7. GitHub　个人通知、仓库对话和按需查询

收到一个私有 PR 的 review 请求后，我想知道谁在等我、讨论在 PR 的哪一行，以及 CI 现在是否通过。第一个问题来自个人 inbox，第二个来自仓库对话，第三个是一次按需查询。一次登录可以完成其中一部分，具体取决于凭证、组织和 endpoint。[通知及 reason](https://docs.github.com/en/rest/activity/notifications) · [Review comments](https://docs.github.com/en/rest/pulls/comments) · [Check runs](https://docs.github.com/en/rest/checks/runs)

### 7.1 用户选择的身份决定能看到哪条流

| 凭证 | GitHub 上的行动主体 | 仓库边界与个人 inbox |
|---|---|---|
| GitHub App installation token | 应用，可作为 bot 留评论 | 组织或个人安装时选仓库，按 installation permissions 读写、收 webhook。不能列个人 Notifications。[安装](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party) · [身份比较](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/differences-between-github-apps-and-oauth-apps) · [Notifications](https://docs.github.com/en/rest/activity/notifications) |
| GitHub App user access token | 经用户授权，代表用户，平台保留应用归属 | 对私库取用户权限、App 权限、安装选仓的交集。适合限定仓库的用户态回复。个人 Notifications 明确排除此 token。[User token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) · [Notifications](https://docs.github.com/en/rest/activity/notifications) |
| OAuth App user token | 授权的 GitHub 用户 | OAuth scope 目录列有 `notifications`，但 Notifications REST 专页明确仅支持 classic PAT。因此 OAuth App 的 inbox 路径标 **UNVERIFIED**，不计入产品保证。访问私库的 `repo` 很宽，组织可限制。[通知授权](https://docs.github.com/en/rest/activity/notifications) · [Scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps) · [组织访问限制](https://docs.github.com/en/organizations/managing-oauth-access-to-your-organizations-data/about-oauth-app-access-restrictions) |
| PAT classic | 签发 PAT 的用户 | 功能取决于 scope，个人 inbox 可用 `notifications`。组织可禁用 classic 或要求 SAML SSO 单独授权。仅建议自用验证。[PAT](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) · [SSO](https://docs.github.com/en/enterprise-cloud%40latest/authentication/authenticating-with-single-sign-on/authorizing-a-personal-access-token-for-use-with-single-sign-on) · [Notifications](https://docs.github.com/en/rest/activity/notifications) |
| Fine-grained PAT | 签发 PAT 的用户 | 单个 resource owner、选仓及权限，组织可要求审批。可用受支持的评论接口。不能列个人 Notifications。[PAT 差异](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) · [Issue comments](https://docs.github.com/en/rest/issues/comments) · [Notifications](https://docs.github.com/en/rest/activity/notifications) |

组织 owner 可以限制 GitHub App 安装、OAuth App 请求及 PAT 使用。repo admin 只在组织允许且权限请求满足条件时可自行安装。owner 权限是按组织验证的，各公司分别授权。[组织控制](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/about-programmatic-access-to-your-organization) · [安装条件](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party)

产品建议用限定仓库的 GitHub App 做默认入口。在组织允许的本机显式接入 classic PAT 的 `notifications` 范围时，再开启个人 inbox。否则保留仓库流，或借已授权邮箱接收 GitHub 自己投递的通知。UI 应能表示“已收到 review request，正文尚未授权”。不把读完整私库的 `repo` 设为首次登录前提。[OAuth scope 权限明细](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps) · [GitHub 通知渠道](https://docs.github.com/en/subscriptions-and-notifications/concepts/about-notifications)

### 7.2 如何同步、复原与发言

| 对象 | 可取得的原生事实 | 对 connector 的含义 |
|---|---|---|
| 个人 inbox | `GET /notifications` 提供 thread ID、`reason`、仓库、`subject.type/url/latest_comment_url`、更新时间和读态。默认未读，`all`、`is_done`、`participating`、`since/before` 会改变集合。[字段与参数](https://docs.github.com/en/rest/activity/notifications) | 产生指向资源的 `bot.notified`。作为索引用的 notification thread 与 PR review thread 分配不同 ID。 |
| 普通 PR／issue 对话 | 二者共用 issue comments。仓库 webhook 可订 `issues`、`issue_comment`、`pull_request`，从 action 区分新增、编辑、删除等。[Webhook 目录](https://docs.github.com/en/webhooks/webhook-events-and-payloads#issue_comment) · [Comments](https://docs.github.com/en/rest/issues/comments) | 仓库和 issue/PR 是会话地址，一条评论有自己的稳定 ID。按内容版本或 delivery ID 去重，保留编辑的目标。 |
| 行级 review | `pull_request_review`、`pull_request_review_comment`、`pull_request_review_thread` 分别表达 review、逐行评论、线程解决状态。REST 提供评论及向原评论回复的端点。[Webhook](https://docs.github.com/en/webhooks/webhook-events-and-payloads#pull_request_review_thread) · [Review comments](https://docs.github.com/en/rest/pulls/comments) | 代码行、review thread 单独定位。总讨论区“写一条评论”不能代替行内回复。 |
| Checks | `check_suite`／`check_run` 事件及 REST 有 SHA、状态、结论等结构化字段。action button 属于特定 check，`requested_action` 对 App 有 Checks 写权限要求。[Check runs](https://docs.github.com/en/rest/checks/runs) · [Webhook 权限](https://docs.github.com/en/webhooks/webhook-events-and-payloads#check_run) | 建模为带 SHA 的 observation。按钮单独接 app 回调，普通 PR 评论可降级为链接。 |
| Reactions | 支持按 issue、issue comment、review comment 等对象列反应。在公开 webhook inventory 中未确认通用 reaction 增删事件。[Reactions REST](https://docs.github.com/en/rest/reactions/reactions) · [事件目录](https://docs.github.com/en/webhooks/webhook-events-and-payloads) | 能刷新当前集合。逐次发生顺序及两次轮询之间的增删为 UNVERIFIED。 |

用户只会收到其订阅、参与或通知规则产生的 inbox 项。一次 thread 更新可能包含多条对话改动。通知数量不能作为“所有我能看的仓库都没有新评论”的证据。[通知与订阅](https://docs.github.com/en/subscriptions-and-notifications/concepts/about-notifications) · [Notifications REST](https://docs.github.com/en/rest/activity/notifications)

笔记本只需出站 HTTP 即可按 `X-Poll-Interval` 轮询个人 inbox，以 `Last-Modified` 作下次 `If-Modified-Since`。合适的 304 不耗当前主额度。每页最多 50 条，分页跟 `Link`，持久化查询条件与变更水位，同一秒重叠取回。页码用于本轮遍历。[轮询协议](https://docs.github.com/en/rest/activity/notifications) · [REST 分页](https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api)

GitHub.com 的普通 Web inbox 保留期已由五个月缩至三个月。标记 Saved 的通知可长期保留，邮件通知不受此次变更。目标账号的实际回溯边界为 **UNVERIFIED**。仓库对象仍可访问时，按仓库、PR 和评论另行补正文。普通与 review comment 的列表可按 `since` 取更新。当前对象快照无法补出已消失的正文或每次中间编辑。[变更公告](https://github.blog/changelog/2026-04-24-changes-to-notification-retention-and-archived-repository-watches/) · [Saved 与 Done 的保留](https://docs.github.com/en/subscriptions-and-notifications/how-tos/viewing-and-triaging-notifications/managing-notifications-from-your-inbox) · [Issue comments](https://docs.github.com/en/rest/issues/comments) · [Review comments](https://docs.github.com/en/rest/pulls/comments)

GitHub.com 从 2026-12-01 起分批调整 `reason` 的选择优先级。同一 thread 的 reason 不应被解释成最近一次活动。需要判断待办时，回读具体请求、review 或评论。[迁移公告](https://github.blog/changelog/2026-11-24-more-predictable-notifications-on-github-com/)

另一个常被误用的入口 `/events` 最多给出 300 条、30 天内事件，延迟可从 30 秒到 6 小时。它不能承担个人实时事件流或长离线后的完整恢复。[Events API](https://docs.github.com/en/rest/activity/events)

仓库权限须按对象申请。issue／PR 普通评论可用 Issues 或 Pull requests 权限，行级评论用 Pull requests，check 用 Checks。读 check 与新建 check run 分开，GitHub 将写 Checks 的集成归于 GitHub App。[普通评论权限](https://docs.github.com/en/rest/issues/comments) · [行级权限](https://docs.github.com/en/rest/pulls/comments) · [Checks 权限](https://docs.github.com/en/rest/checks/runs)

需要近实时的仓库流时，安装方按仓库和权限订 webhook，GitHub 向可达的 HTTP 服务投递。用签名验证和 `X-GitHub-Delivery` 去重。失败不会自动重投，最近三天可请求 redelivery。长期离线退回 REST 并标 gap。[传输](https://docs.github.com/en/webhooks/about-webhooks) · [签名与投递 ID](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks) · [重投窗口](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks)

用户认证通常共享每小时 5,000 次的主额度，特定 Enterprise Cloud 情形更高。写评论还受次级限流和创建内容限额。遇到 403/429 按 `Retry-After`、`x-ratelimit-reset` 退避。GitHub AUP 禁止过量自动化、spam 等滥用。[REST 限流](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) · [AUP](https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies) · [API Terms](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service#h-api-terms)

### 7.3 在本机把 Source 与 Capability 接起来

1. **Source** 收到 `reason=review_requested`。保存 notification ID 和 subject。若正文无权读取，就呈现一条可打开的待办索引。[Notification reasons](https://docs.github.com/en/rest/activity/notifications)
2. **Capability** 在用户指定的 host/repo 上运行 `gh pr view 42 --repo OWNER/REPO --json reviewDecision,statusCheckRollup,url`，或对固定 repo 和 SHA 用 `gh api` 读详情。所得结果用 `observation.reported` 记录观测时间和资源 ID。[gh pr view](https://cli.github.com/manual/gh_pr_view) · [gh api](https://cli.github.com/manual/gh_api)
3. **Send** 另取该仓库的写授权，预览目标和出站身份，在普通评论区或行级 review thread 提交并记录服务端 comment ID。另一个公司的 agent 只获得 owner 允许对外披露的结果。[Issue comments](https://docs.github.com/en/rest/issues/comments) · [Review replies](https://docs.github.com/en/rest/pulls/comments)
4. **本地凭证** 按 host、principal、组织及用途分别放入 OS credential store。GitHub 要求设备端勿分发 App 签名私钥，推荐原生客户端使用 user token。OAuth 可按客户端类型选择 PKCE 或经启用的 device flow。`gh auth login` 在系统密钥库失败时可能回落到明文文件，产品应检测并提示。[App 安全](https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/best-practices-for-creating-a-github-app) · [OAuth 安全](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/best-practices-for-creating-an-oauth-app) · [gh auth login](https://cli.github.com/manual/gh_auth_login)

**验收证据**　同一个私有 PR 上，分别记录个人通知、仓库评论、具体 SHA 的 check 和一次 owner 确认后的回复 ID。再撤掉仓库正文权限，验证个人通知仍可单独展示。以上为建议测试，本研究未执行。

## 8. Email　通用 IMAP 与 Gmail

| 问题 | 通用邮箱（IMAP + Submission） | Gmail／Google Workspace |
|---|---|---|
| 身份／安装 | 以获准访问的 mailbox 登录 IMAP，发送另需 Submission 服务授权。组织、托管商分别决定可用认证和发信身份。[IMAP](https://www.rfc-editor.org/rfc/rfc9051.html) · [Submission](https://www.rfc-editor.org/info/rfc6409/) | 用户 OAuth。读正文用受限制的 `gmail.readonly`，发信可单授 sensitive `gmail.send`。组织 admin 可限制第三方，公开分发涉及验证，服务端传输或存储 restricted 数据涉及安全评估。[Scopes](https://developers.google.com/workspace/gmail/api/auth/scopes) · [Workspace policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy) |
| 入站／本机 | 本机连接所选 mailbox，IDLE 收 `EXISTS/FETCH/EXPUNGE` 等提示后按 UID 拉内容。多个文件夹需分别覆盖。单个 INBOX IDLE 不能代表归档、已发送或规则分流的邮件。[IMAP4rev2](https://www.rfc-editor.org/rfc/rfc9051.html) | REST 可直接轮询。`watch` 通过 Cloud Pub/Sub 发送 `emailAddress/historyId` 提示，push 需 endpoint，pull 可由本机出站但仍需云 topic/subscription。Google 推荐用户设备使用轮询。[同步](https://developers.google.com/workspace/gmail/api/guides/sync) · [Push](https://developers.google.com/workspace/gmail/api/guides/push) |
| 历史与保留 | UID 范围分批拉取，按 `mailbox + UIDVALIDITY + UID` 定位。UIDVALIDITY 改变需重建。支持 QRESYNC 时可取变化与 VANISHED。提供方的保留与速率须逐一确认，统一数值 UNVERIFIED。[IMAP](https://www.rfc-editor.org/rfc/rfc9051.html) · [QRESYNC](https://www.rfc-editor.org/info/rfc7162/) | 全量用 `messages.list/get` 及 `nextPageToken`，需显式决定是否包含 spam/trash。增量用 `history.list(startHistoryId)`。变更历史通常至少一周，有时更短，过期返回 404。重建可见状态并记录旧区间缺口。[List](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list) · [Sync](https://developers.google.com/workspace/gmail/api/guides/sync) |
| 修改与线程 | 已交付邮件正文对同一 IMAP UID 不变。expunge 只证明此 mailbox 中消失，不能归一化为发件人向所有人撤回。用 `Message-ID/In-Reply-To/References` 尽力恢复线程。反应可作为新回复表示，客户端支持有差异。[IMAP](https://www.rfc-editor.org/rfc/rfc9051.html) · [RFC 5322](https://www.rfc-editor.org/rfc/rfc5322.html) · [RFC 9078](https://www.rfc-editor.org/rfc/rfc9078.html) | Gmail 有 `threadId`。将发信加入原 thread 还需对应回复头和匹配主题。Gmail emoji reaction 本身是一封带特殊 MIME part 的回复。删除或换标签是 mailbox 事件。[Threads](https://developers.google.com/workspace/gmail/api/guides/threads) · [Reactions](https://developers.google.com/workspace/gmail/reactions/format) · [History](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list) |
| 系统通知／交互 | Delivery Status Notification 有机器可读格式。审批通知若只是正文或 HTML，给用户链接和摘要，保留来源。通用邮件没有本报告可确认的统一审批 callback。[DSN](https://www.rfc-editor.org/info/rfc3464/) · [邮件格式](https://www.rfc-editor.org/rfc/rfc5322.html) | Gmail markup 支持注册发件人提供 one-click actions，回调交给该发件人的服务。读取邮件不会授予调用审批服务的凭证。[One-click](https://developers.google.com/workspace/gmail/markup/reference/one-click-action) · [Sender registration](https://developers.google.com/workspace/gmail/markup/registering-with-google) |
| 出站 | 经授权的 SMTP Submission 发新信或回复，先预览含 CC/BCC 的实际收件人。建议保存本机 Message-ID。中断时仍须核对是否已投递。[Submission](https://www.rfc-editor.org/info/rfc6409/) · [RFC 5322](https://www.rfc-editor.org/rfc/rfc5322.html) | `messages.send`／`drafts.send` 代表授权邮箱。桌面 OAuth 支持系统浏览器和 loopback。refresh token 存入 OS 密钥库。[发送](https://developers.google.com/workspace/gmail/api/guides/sending) · [Desktop OAuth](https://developers.google.com/identity/protocols/oauth2/native-app) · [Credential storage](https://developers.google.com/identity/protocols/oauth2/resources/best-practices) |

**恢复与预算。** Gmail watch 至少每七天续订，单用户每秒最多一条提示，超量可能丢。REST 配额按方法计费，公布的标准速率为每项目每分钟 1,200,000 quota units、每用户每项目每分钟 6,000 units。部署时读项目的实际限制。提示丢失优先沿上个已提交 historyId 恢复。[Watch](https://developers.google.com/workspace/gmail/api/guides/push) · [Quota tiers](https://developers.google.com/workspace/gmail/api/guides/quotas)

**账号授权与产品政策。** Google 对用户受益的邮件生产力功能给出例子，包括生成摘要，但要求用途披露、最小权限并限制移交和二次用途。Gmail 的 IMAP OAuth 使用更广的 `https://mail.google.com/`。建议按任务、账户类型和提供方选择路径。[Workspace policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy) · [XOAUTH2](https://developers.google.com/workspace/gmail/imap/xoauth2-protocol)

**影响对外版本的生效日期。** Google 于 2026-11-24 公布 Workspace AI Tools Addendum，开发者迁移说明列出 2027-02-01 的实施节点。面向外部客户的 Workspace agent 应按 Google MCP 或调用 MCP 的 `gwscli` 规划。符合条件的组织内部用途在配额说明中有单列例外。也不能假定更换成 IMAP 就能规避适用条款。[条款正文](https://workspace.google.com/terms/ai-tools/) · [迁移时间表与内部例外](https://developers.google.com/workspace/guides/quota-usage-tiers)

条款要求处理数据与进行中的用户授权任务相符，断开或撤权后有删除要求。“30 天”针对定义中的 Google Technical Information，不能当作所有邮件正文的统一保存许可。已有 `search_threads/get_thread/reply` 等 MCP 工具。当前公开工具清单未列出与 REST `watch/history.list` 等价的订阅及变更游标。外部版本应先标 `recovery=snapshot`、覆盖 partial，事件同等覆盖为 **UNVERIFIED**。[Addendum §§1–2](https://workspace.google.com/terms/ai-tools/) · [Gmail MCP 工具表](https://developers.google.com/workspace/gmail/api/reference/mcp)

## 9. Connector 最小契约与分层

### 9.1 每个可用的安装最少交付什么

建议把一处获准、可定位的输入场景作为连接成功的起点。收到事件后，用户能看到是谁、在哪段对话、以什么身份向谁说了什么，以及当前能否回复。一条绑定 Bot 的 DM 也能满足这个门槛。只有查询能力的安装可以注册 Capability。没有个人收件箱权限的安装不应虚构一个全空收件箱。

| Source 方法 | 最低行为 | 对上层的约定 |
|---|---|---|
| `manifest()` | 报 owner、安装、登录主体、已获 scope、允许的资源、接入方式、特性和限额 | 能力按安装和主体求交集。文档支持、当前获权、最近一次实测分别显示。 |
| `conversations()` | 可从用户选择或实际到达的事件发现至少一个合法地址 | 不能列全的用 partial／unknown。目录为空和没有权限是两个结果。 |
| `members()/resolve()` | 只解析有证据的参与者。至少区分本人、对端、bot 和系统来源 | 原生 ID 带 host／tenant、app 和 namespace。未知成员、邮件列表、外部群保留 unknown。 |
| `sync(stream,since?)` | 产生标准 Batch，提供本地可恢复进度或明确能力不可用 | 返回 `events/next_batch/coverage` 及必要的 gap。重读不会重复生成已接纳的同一创建事件。 |
| `history()` | 能补则列页。只能取快照就写明。无相应能力返回 `UNSUPPORTED` | 页面结束仅表示本次查询走完。UI 不据此声称补回了删除、编辑或离线时的一切事件。 |
| `send(ctx,intent)` | 在相同地址提供“确认后发送”“只能以 bot 发”“只读／需授权”等可预判的结果 | 受权才发送。原生不支持返回 `UNSUPPORTED`，有接口但该主体无权返回 `FORBIDDEN`，缺 owner 决定返回 `NEEDS_OWNER`。 |
| `open?/control?` | 按安装显式声明 | IM 会话列表、PR review thread 或邮件抄送名单均不能暗示可建群或控制远端 Agent。 |

上述是对既有 Source 的建议解释。对于只看到一条通知的安装，点击“查看”可落到服务方原始对象。即使写权限缺失，用户也能把这条工作保留下来。[Source 方法与错误契约](./source-protocol.md)

### 9.2 能力级别与逐平台矩阵

建议在同一安装上组合以下能力，各级的授权和验收独立。例如只读历史可比 bot 聊天覆盖更广，但不能因此取得发言权。

| 级别 | 可验收的承诺 | 上层怎样使用 |
|---|---|---|
| T0　可观察 | 至少一条获准会话、可溯源输入、可重读本地批次、错误与覆盖可见 | 展示待核对项或原文链接。不能读取的系统仍可登记为未连接。 |
| T1　能回复 | 指定会话的文本回复、真实 sender、受众、写回执或明确的不确定结果 | 开启原处回复。只有读权的安装停在草稿。 |
| T2　能恢复 | 已声明的时间窗、历史类型、可用 cursor 或可复建快照，以及 gap | 恢复覆盖内的消息或状态。未闭合断层时暂停推导“对方未回复”。 |
| T3　原生增强 | 用户署名、逐次修改事件、线程、结构化业务通知、可交互卡片等逐项声明 | 只展示已授权并且有证据的动作。任一项成立不隐含其他项。 |

下表是建议的产品能力上限。**条件**表示需对应资源、身份、应用形态、同意或分发政策。**快照**表示能重查结果。**？**表示 **UNVERIFIED**。真实安装的 manifest 可以低于此表。

| 平台／安装 | T0 入站／T1 回复 | T2 补史 | T3 编辑／撤回／反应 | T3 原生 thread | T3 用户署名 | T3 卡片／动作 |
|---|---|---|---|---|---|---|
| Feishu/Lark | bot 事件／用户或 bot 回复 | 条件，按 chat/thread 分页 | 编辑快照／撤回事件／反应事件 | 支持 | 条件 | 审批有用户事件。自有卡回调。[IM](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1) · [发送](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create) · [审批](https://github.com/larksuite/cli/blob/main/skills/lark-event/references/lark-event-approval.md) |
| Slack | 成员或 bot 事件／按授权回复 | 条件，按频道及 thread | 范围内三类均有事件 | 支持 | 条件 | Blocks／自有卡交互。商业版受审查约束。[Events](https://docs.slack.dev/apis/events-api/) · [Replies](https://docs.slack.dev/reference/methods/conversations.replies/) · [Send](https://docs.slack.dev/reference/methods/chat.postMessage/) · [Marketplace](https://docs.slack.dev/slack-marketplace/slack-marketplace-app-guidelines-and-requirements/) |
| Teams | Graph 订阅或轮询／用户、bot | 逐资源分页，app 可另取 delta | 变更通知＋字段对账 | 频道回复 | delegated | Adaptive Cards 归所属 bot。[消息对象](https://learn.microsoft.com/en-us/graph/api/resources/chatmessage?view=graph-rest-1.0) · [Graph](https://learn.microsoft.com/en-us/graph/teams-changenotifications-chatmessage) · [发信](https://learn.microsoft.com/en-us/graph/api/chatmessage-post?view=graph-rest-1.0) · [卡片](https://learn.microsoft.com/en-us/microsoftteams/platform/task-modules-and-cards/cards/universal-actions-for-adaptive-cards/overview) |
| WeCom 智能机器人／员工授权 | Bot DM 和群 @／Bot 回复 | Bot 重放？员工 CLI 条件可查 | 通用三类？Bot 反馈单列 | 引用。可分页 thread？ | ≤10 人特定模式。大企业？ | 模板卡片回调、授权模板审批。[SDK](https://github.com/WecomTeam/aibot-node-sdk) · [本人署名](https://github.com/WecomTeam/wecom-cli/issues/9) · [历史条件](https://github.com/WecomTeam/wecom-cli/issues/102) · [审批](https://hiflow.tencent.com/document/applications/wwx-approve/) |
| WeCom 企业存档 | 仅获准数据／只读 | 依采购和开发接口核验 | 事件与字段按版本验收 | ？ | 无发信授权 | 另行接审批应用。[条款](https://market.cloud.tencent.com/marketplace/protocols/8076) · [开发入口](https://developer.work.weixin.qq.com/document/path/91774) |
| 个人微信 iLink Bot | 绑定 DM／Bot 回复 | 增量 buffer，任意旧史？ | 三类？ | 引用。原生 thread？ | ？ | 自有通用交互回调？[腾讯协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md) · [会话能力](https://github.com/Tencent/openclaw-weixin/blob/main/src/channel.ts) |
| GitHub | 通知或仓库事件／评论 | 通知窗口、资源分页与快照 | 评论编辑／删除 webhook。反应快照 | PR 对话与 review thread | 用户凭证 | 结构化 Checks、自有 check action。[Notifications](https://docs.github.com/en/rest/activity/notifications) · [Webhook](https://docs.github.com/en/webhooks/webhook-events-and-payloads) · [Reactions](https://docs.github.com/en/rest/reactions/reactions) · [Checks](https://docs.github.com/en/rest/checks/runs) |
| Email／IMAP | 所选 mailbox／SMTP | UID 范围，QRESYNC 条件 | 邮件版本不可改。本箱删除。反应可为新邮件 | 回复头推断 | 邮箱 | DSN 可解析。通用按钮？[IMAP](https://www.rfc-editor.org/rfc/rfc9051.html) · [SMTP](https://www.rfc-editor.org/info/rfc6409/) · [回复头](https://www.rfc-editor.org/rfc/rfc5322.html) · [Reaction](https://www.rfc-editor.org/rfc/rfc9078.html) |
| Gmail REST／Workspace AI | 邮箱历史或按需搜索／邮箱回复 | REST historyId。MCP 同等增量？ | mailbox 增删、标签。reaction 是邮件 | Gmail threadId | 邮箱 | 注册 sender 的 markup 动作。[History](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list) · [MCP](https://developers.google.com/workspace/gmail/api/reference/mcp) · [Threads](https://developers.google.com/workspace/gmail/api/guides/threads) · [Markup](https://developers.google.com/workspace/gmail/markup/registering-with-google) |

### 9.3 信封有四处需要明确的设计决定

1. **身份出处。** 现行 `carrier_attested.carrier` 只枚举 Feishu 和 Slack。增加 GitHub、WeCom、Teams 等标识须版本协商。TLS 读到邮件只能证明邮箱服务返回了该信。邮件 From、本地转发文本和平台认证 sender 要保留各自的可信程度。
2. **事件类别。** Source 有 `message.edited/redacted`，StreamPayload 有 `message.recalled`，目前没有通用 edit 或 reaction 类型。建议新 reader 协商支持对应 payload。旧 reader 展示带目标 ID 的变化摘要，只在来源明确撤回时归一为 recalled。
3. **权威观测。** bot 卡片、通知 reason、邮件、PR comment 都可以成为处理线索。确认审批是否仍待我处理、CI 是否通过，要记录权威对象的查询结果、版本与 `observed_at`。无法查询时保留“收到通知”的证据。
4. **数据保留。** 本机 journal 只保存允许存储的字段。metadata-only 安装持久化指针和必要的进度，按需拉取正文供即时显示。撤权后按来源政策清理正文、衍生索引及凭证，再决定还可保留哪些最小审计字段。

上述是设计建议。现有协议对未知扩展、顺序键、受众、默认零发布和幂等有约定。新的 carrier、事件类型和存储模式都需要单独实现并验证。[Stream §2](./stream-protocol.md) · [Source §3–4](./source-protocol.md)

### 9.4 在线、离线与发送的共同规则

**从源头到本机**

1. 以 `owner + connector instance + authority + principal + filter version` 绑定授权。两家公司的同名群、两个 app 下相同外观的 user ID 不自动合并。
2. 收到事件先检验安装归属和载体认证。ID 用 `ExternalID(network,authority,namespace,value)`。同名、相同邮箱或相同头像都不能自动建立跨公司 owner 绑定。
3. 把原生 thread／reply 放入 `thread_id/in_reply_to`，平台内的资源引用作为 `entity_hint`。跨平台 `root_id/cause_id` 只在有本机因果记录或已验证协议消息时写入。
4. 用户授权 agent 发言时，本机记录 agent 与 owner 的已验证关系、UI 预览和返回的原生 sender。另一端若只看见 Alice 的原生署名，无法据此判定是她手动发送还是软件代发。第三方 bot 自称“代表 Alice”只能算普通内容。
5. 用原生消息 ID 给创建去重，用目标 ID、事件类型以及稳定的事件 ID／版本标识变化。同一条消息先创建再编辑，即使都携带同一 message ID，也不能吞掉第二次变化。

**从睡眠中恢复**

1. 按平台存储 **页游标**、**上游变更水位**、**本地 journal checkpoint**。对多流共用的 mailbox／安装级水位，先在一笔事务中持久化整批，再给各 `StreamRef` 派发。
2. 恢复监听并缓冲新事件，再从上个已确认区间重叠回填。订阅无 native replay 的，声明 `resume=local_journal`。只得到当前结果就声明 `recovery=snapshot`。
3. 发生删除、过期、超额或撤权时，返回 `coverage=partial` 和已知的起止、原因。`CURSOR_EXPIRED` 触发新基线。更新页游标不能消灭历史缺口。
4. 重复事件沿本地事务去重，跨平台不存在共同序号。迟到状态按原生 revision 或版本对账，单流的确定排序不会被当作跨公司的因果证明。
5. 缺成员、缺正文和缺事件分别显示。看到群里一条回复只能证明该人曾发言。群人数未知时展示“受众待确认”，不把名单返回为空解释成只有自己。

**从草稿到回执**

1. 向 owner 同时展示平台、真实发送身份、目标 room/repo/mail recipients、原 thread、外部受众、待披露内容。群内 @ 一人仍是对所有可见成员发布。
2. 先审查来源许可和组织策略，再进入 owner 的出站 Gate。内部 DM、审批详情、邮件 BCC 不默认进入团队可分享状态，跨公司许可未知时仅生成本地草稿。
3. 每个动作绑定同一 `idempotency_key`、目标和参数摘要。超时先按原对象、意图和可用回执读回。若无法区分“未发”和“已发未回执”，保留 `OUTCOME_UNKNOWN`，等待人工核对。
4. 对交互卡片分别校验 action 所属 app、用户和有效期。ack 成功只表示接收点击，写入业务对象和回读状态另存。无 callback 能力时给 owner 原系统链接。
5. 对 SMTP 等缺乏原生持久消息回执的传输，可按 Source 契约返回已接受的本地逻辑 ID 并附传输证据，单独显示“服务端接受／送达／对方已读”的已证阶段。

这些规则是拟议的共同行为，依据是项目对 Batch、可见范围和未知提交结果的既有定义。[流语义 §2.3](./stream-protocol.md#23-流语义十项契约stream-semantics) · [恢复与新鲜度](./source-protocol.md#4-投递断线和新鲜度是三套进度)

## 10. 用什么证据把“文档支持”升为“这次安装可用”

下面是建议的验收用例。本次研究没有执行安装、发信、点卡片或审批，也没有将任何公司的真实资料交给另一平台。

### 10.1 一条跨公司协作怎样走通

设甲公司的 Alice 在飞书收到内部审批提醒，乙公司的 Bob 在 Slack 问交付日期，两人约定以某个共同获准可见的 GitHub issue 为对外协作记录。这个例子不假定两边租户互信。

1. Alice 的本机 Source 记录审批任务 ID、该任务与她的关系和原生来源。若历史或订阅缺口存在，UI 同时展示缺口。
2. Bob 的本机 Source 只看到获准的 Slack 提问。双方各自的私聊、审批正文和 GitHub 私库权限仍由各自安装控制。
3. Alice 选择对外发布一句自己确认可披露的日期，核对目标 issue 和读者。来源许可或组织政策不允许时，稿件只保留在她的本机。
4. 她的 connector 用该 issue 所属仓库的写授权提交并取得 comment ID。Bob 仅通过自己拥有的 repo 权限读取。他的 Agent 无需获得 Alice 的飞书 token。
5. Bob 看到 issue 中这一条公开给双方的更新后，在自己的 Slack 工作区内展示待回复草稿。若他没有该 issue 权限，界面显示“无法核对原文”，保留摘要的来源与不确定性。
6. 两个 agent 是否能交换单独签名的团队消息交由 agent-to-agent plane 决定。原平台读权、公开范围、可使用的数据和实际发送身份，始终在各自 connector 判断。

### 10.2 首轮验收的样本与失败判据

所有案例先固定平台版本、组织／host、app／installation、原生用户、权限和两个测试对象。只记脱敏 ID、时间、结果和可见边界。
分别记录预期可读的对象、确实取得的对象和已知不可见的对照对象。负例必须能解释为授权、入口类型、留存还是未知。

| 测试 | 正样本和负样本 | 通过条件 |
|---|---|---|
| Feishu/Lark | 一条 bot DM、一条同事→本人 DM、一条 bot 未入的私群消息。再选本人的审批 task | 分别记录 WSS、UAT list/history、task 事件与详情。能指出某条只可轮询、某条无权限，审批任务能按同一 task/instance 回查。 |
| Slack 内部 | 同一成员的 DM、多人 DM、私有频道，以及 bot 未加入的频道。选同一 thread 离线再恢复 | user 和 bot 各有可见性记录，根帖与回复分开补。撤掉某项 scope 后回退。看见一条被删除消息的残余记录时不承诺取得旧正文。 |
| Slack 对外版 | 给一次用户发起的上下文查询，再检查本地持久化及另一公司的接收记录 | 能说明已获授权的发行模式和 scope，metadata-only 模式不残留正文、全文索引或未经允许的跨组织副本。缺书面依据时保持待准入。 |
| Teams | 一个单聊、一个群聊、一个私有／共享频道，模拟 webhook 订阅失效 | 按订阅与 GET 两种权限分别取证，频道未获管理员同意时保留 chats 能力。过期后显示最后覆盖时间。 |
| WeCom | 智能机器人私聊、群内 @、无 @ 消息，以及 CLI 申请的一个已知会话 | 记录实际到达的消息、可查询范围和 `853006` 等失败。若启用本人署名，接收方截图和平台原生记录能辨认人或 bot。 |
| 个人微信 | 扫码后的 Bot DM，另准备此前用户与好友的消息作为范围对照 | 新消息可见，断线恢复 buffer 的结果有据。给 Bot 的转发保留“由用户提供”，不把本机已接收一批解释成好友历史已覆盖。 |
| GitHub | 固定私库 PR、review 请求、行内评论和 commit SHA。然后撤去其中一种凭证 | inbox、仓库回调／轮询、check 查询与评论回执能独立工作或降级。禁用 classic PAT 时，能清楚说明是否还有仓库模式。 |
| Email | INBOX 与规则分流的文件夹各一封，再模拟 UIDVALIDITY 变化或 Gmail 过期 historyId | 区分邮箱、文件夹、线程、水位。重新 baseline 后显示缺口，不将一封本地删除的邮件展示成对全体收件人撤回。 |

### 10.3 上线时可读的能力说明

建议在设置页告诉用户，连接成功后实际能看到什么、能做什么。下面是一位内部试点用户可能看到的说明。

> 我能观察你选定的两个会话。这个群由 bot 实时接收，另一个会话每次联网时查询。昨天 18:12 至今天 09:01 的编辑和撤回尚未补齐。你可以用自己的身份回复第一个群。向另一家公司发布需要重新核对内容和收件范围。

这段文案是示例，数字仅为演示。正式值来自本机观测并随授权、租户政策、重装和限流变化更新。建议设置页和审计视图同时显示这些信息。

- **连接主体和权限来源**　谁安装、谁授权、真实发言人、可撤销的 grant。
- **当前可见范围**　允许的会话类型、已选会话、外部成员是否已知、实际最早可见时间。
- **新鲜度与恢复**　最近收到事件的时间、最近成功的历史页、最近一次业务状态核验、未修复区间。
- **数据处理**　可以保留的字段和时长、是否会发往外部模型、断开连接后的处理。
- **出站**　是否只能草拟、支持的回帖目标、远端给过的回执、待用户对账的发送。

## 11. 请用户决定

以下各项的推荐答案均为“是”。

1. **是否接受分级的“个人 Agent”承诺？** 建议以“至少一条有来源的工作输入、可定位对端、能明确说明回复能力”为入门条件，安装页另列哪些已有 DM／群可读。
2. **是否先用 Feishu 自建应用验证基线？** 建议先取同事 DM、群 @ 和本人的审批各一条，分别证明用户历史、bot 实时与审批订阅，再把可复制的验收方法用于其他公司。
3. **Slack 是否分内部试点与对外发行？** 建议内部先验证 Socket Mode。商业版先以按需上下文、自有互动和最少 metadata 申请审核，把发行与数据许可列为上线条件。
4. **GitHub 是否默认连接选定仓库？** 建议将个人 Notifications 作为组织允许时的独立可选项，优先用限定仓库的用户或 App 权限处理评论、review 和 check。
5. **企微与个人微信是否分开命名和准入？** 建议分别显示“企微机器人”“企微员工授权”“微信 Bot 私聊”。企业存档单独签约、单独授权、单独部署。
6. **是否采用无公网入站优先、本机可以轮询的部署方式？** 建议仅在用户确有实时需要且组织允许时增加受控回调入口，按安装路由。单机模式展示精确的覆盖和延迟。
7. **是否给每个安装配置来源数据的存储与披露策略？** 建议支持仅 metadata、按需正文、撤权删除及禁止跨组织使用，先执行来源约束，再呈现 owner 的出站确认。
8. **是否把外部 Workspace AI 接入与普通 Email 分开交付？** 建议外部版先验证官方 MCP 的查询与回复。IMAP／Gmail REST 的历史能力只在适用账户和用途下单独声明。
9. **是否将真实租户验收设为启用高级能力的依据？** 建议以 §10 的正反样本、接收方可见身份、真实回执和离线缺口逐项启用。未验收的能力保持 **UNVERIFIED**。
