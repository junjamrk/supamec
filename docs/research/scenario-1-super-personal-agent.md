# S1 · Super Personal Agent：用我的工作身份，把事做到原话题

## 1. TL;DR

**本人账号可以委托，对等要逐项验收。** 飞书能署本人回群、评文档，改已发文本仅支持 bot。Slack 能改本人消息、移动已读游标；可见历史、实时投递和准许留存的范围各异。审批走原系统 deeplink。[飞书 IM](https://github.com/larksuite/cli/blob/main/skills/lark-im/SKILL.md) · [Slack Events](https://docs.slack.dev/apis/events-api/) · [Slack 条款](https://slack.com/terms/api) · [基线 R5](./consolidated-architecture.md#21-决策收敛总账decision-ledger)

[inference] 同事在哪条消息报错，我就从那里接单；中途能叫停，回帖能点开同一修复的测试、MR 和 CI。截至 **2026-12-03**。租户对等 [UNVERIFIED]。[Codex 协议](https://developers.openai.com/codex/app-server/) · [原话题同步](https://docs.devin.ai/integrations/slack)

## 2. 先例对照表

末列为建议 [inference]。

| 先例与机制 | 一手来源 | 我们抄什么 / 不抄什么 |
|---|---|---|
| Matrix 的 mautrix-slack 桥接远端账号，double puppeting 让两端都显示本人。Beeper 明示 Slack 走 cloud，移除连接后原网聊天仍在。 | [桥](https://github.com/mautrix/slack) · [映射](https://docs.mau.fi/bridges/general/double-puppeting.html) · [连接位置](https://help.beeper.com/chat-networks/using-on-device-chat-network-connections-in-beeper) · [移除](https://help.beeper.com/chat-networks/deleting-a-chat-network-from-beeper) | 抄账号映射与断开。逐笔审计、收件人侧披露 [UNVERIFIED]。 |
| Microsoft Copilot Studio 可选用户凭据和工具确认，Purview 记交互，Entra 撤权。Gemini for Workspace 沿用文件 ACL，管理员可查使用人，用户可断开连接。 | [工具](https://learn.microsoft.com/en-us/microsoft-copilot-studio/add-tools-custom-agent) · [日志](https://learn.microsoft.com/en-us/microsoft-copilot-studio/admin-logging-copilot-studio) · [撤权](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/manage-application-permissions) · [Gemini 权限](https://support.google.com/a/users/answer/17010577) · [日志](https://knowledge.workspace.google.com/admin/reports/gemini-for-workspace-log-events) · [断开](https://support.google.com/mail/answer/16796422) | 抄授权、审计、按连接撤权。收件人可见标记 [UNVERIFIED]。 |
| Glean 按工具设写前确认；Dust 的 Notion 评论署本人；Lindy 记审批人及动作；GitHub 并列展示本人头像与 App 标识。 | [Glean](https://docs.glean.com/agents/actions/inline-execution-of-write-actions) · [Dust](https://docs.dust.tt/changelog/notion-mcp-tools-now-use-official-notion-server) · [Lindy](https://www.lindy.ai/enterprise) · [GitHub 双归因](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user) | 账本记授权人与执行者，原站保留双归因。前三者逐工具撤权粒度 [UNVERIFIED]。 |
| OpenAI Codex CLI 本地改测，app-server 控制 turn，cloud 沙箱并行出 PR。Claude Code 后台 subagents 可各占 worktree，hooks 接工具事件，Agent SDK 嵌入宿主。 | [CLI](https://developers.openai.com/codex/cli/) · [协议](https://developers.openai.com/codex/app-server/) · [Cloud](https://openai.com/index/introducing-codex/) · [子代理](https://code.claude.com/docs/en/sub-agents) · [hooks](https://code.claude.com/docs/en/hooks) · [SDK](https://code.claude.com/docs/en/agent-sdk/overview) | 锁 base SHA；插话、中止、审阅留在本轮；push 单批。 |
| Cursor（11/30 更名 Grok Build）的 cloud agents（原 Background Agents）在 VM 运行应用并录像，Bugbot 评 PR。GitHub Copilot coding agent 从 issue 开 draft PR，Agent HQ 管多 agent。Slack Code PR tab 按读者权限拉 checks/reviews。 | [更名](https://forum.cursor.com/t/cursor-is-now-grok-build/179623) · [VM](https://docs.grok.com/build/agents-window/cloud-agent/capabilities) · [Bugbot](https://docs.grok.com/build/agents-window/bugbot) · [Copilot](https://docs.github.com/en/copilot/tutorials/cloud-agent/improve-a-project) · [HQ](https://github.blog/news-insights/company-news/pick-your-agent-use-claude-and-codex-on-agent-hq/) · [PR tab](https://docs.slack.dev/changelog/2026/11/30/slack-code-pr-tabs/) | 同屏审 diff、预览及 CI。回帖保留原站 ACL。 |
| Devin 可静音、双向同步 Slack thread；Factory Droid Exec 默认只读，可接 CI；OpenHands Canvas 并行会话；Amp 12/2 开放 HTTP 建 thread、读结果、追加指令。 | [Devin](https://docs.devin.ai/integrations/slack) · [Factory](https://docs.factory.com/droid-exec/overview) · [OpenHands](https://docs.openhands.dev/overview/introduction) · [Amp](https://ampcode.com/news/thread-creation-api) | 原帖续单，CI 唤醒；进展静音，授权单列。 |
| Google Jules 可审计划，11/11 后已只读，预定 12/31 关闭。Zed ACP 支持会话更新、权限请求与取消。 | [Jules 计划](https://jules.google/docs/review-plan/) · [关闭公告](https://jules.google/docs/changelog/2026-10-29) · [Zed](https://zed.dev/docs/ai/external-agents) · [ACP](https://agentclientprotocol.com/protocol/v1/prompt-turn) | 保留计划修订；区分排队、当前轮插话、停止完成。 |
| Conductor 分工作区；Sculptor 实验版分容器；vibe-kanban 有行评和预览，已转社区本地维护；Orca 多树竞解。 | [Conductor](https://www.conductor.build/docs) · [Sculptor](https://github.com/imbue-ai/sculptor) · [vibe-kanban](https://vibekanban.com/blog/shutdown) · [Orca](https://orca.dev/docs/first-session) | 比较候选，只合选中树；按文件、行、SHA 评改。 |

## 3. 身份代理的逐平台边界

“本人”以远端记录的行动者为准。

| 平台 | 官方感知与回补 | 本人行动 | 非官方途径与合规边界 |
|---|---|---|---|
| 飞书 / Lark | `user_access_token`（`lark-cli --as user`）按 DM/群 scope、成员关系分页回补；历史端点要求启用 bot 能力。IM 事件限 bot 私聊、群 @ 或授权所在群；保密群可拒绝回补，个人全量推送 [UNVERIFIED]。[历史](https://open.feishu.cn/document/server-docs/im-v1/message/list.md) · [事件](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md) | 本人发/回、表情、文档评论；发信 UUID 去重 1 小时。改文本仅 bot；可查已读，置已读 [UNVERIFIED]。[发信](https://open.feishu.cn/document/server-docs/im-v1/message/create.md) · [IM 动作](https://github.com/larksuite/cli/blob/main/skills/lark-im/SKILL.md) · [评论](https://github.com/larksuite/cli/blob/main/skills/lark-drive/references/lark-drive-add-comment.md) | larkx 网页流含本人回显；封装可发/回/撤回，入站缺 thread，未暴露编辑/标读。默认补 15 个会话，有水位每个最多 20 条。公开条款限制自动脚本及未授权工具；该租户许可、Lark 国际版同权 [UNVERIFIED]。[收](../../node_modules/@byted/lark-chat-ops/personal.py#L33) · [发](../../node_modules/@byted/lark-chat-ops/index.js#L36) · [补拉](../../engine/src/sensors/lark-chat-ops.ts#L384) · [条款 §5.2](https://www.feishu.cn/feishu-lite-terms) |
| Slack | user token + user Events 按公/私频道、DM/多人 DM 授权。Socket Mode 只换传输，不能公开上架。history/replies 补主楼/回复，临时消息不可回补；商业未上架新应用/新安装各限 1 次/分、15 条。RTM 对新 app 不可用，classic 淘汰已暂停。[事件](https://docs.slack.dev/apis/events-api/) · [Socket](https://docs.slack.dev/apis/events-api/using-socket-mode/) · [临时消息](https://docs.slack.dev/reference/methods/chat.postEphemeral/) · [配额](https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps/) · [RTM](https://docs.slack.dev/tools/node-slack-sdk/rtm-api/) · [延期](https://docs.slack.dev/changelog/2025/12/08/classic-apps-deprecation-paused/) | 本人发、改己帖、回应、标读；Canvas 本人写锚点评论 [UNVERIFIED]。Agent 有独立 UI，MCP 按授权操作，实时搜索服务用户查询。[发](https://docs.slack.dev/reference/methods/chat.postMessage/) · [改](https://docs.slack.dev/reference/methods/chat.update/) · [回应](https://docs.slack.dev/reference/methods/reactions.add/) · [标读](https://docs.slack.dev/reference/methods/conversations.mark/) · [Canvas](https://docs.slack.dev/reference/methods/agents.conversations.getCanvas/) · [Agent](https://docs.slack.dev/ai/developing-ai-apps/) · [MCP/搜索](https://docs.slack.dev/changelog/2026/02/17/slack-mcp/) | 私有桥有会话暴露风险；Slack 禁止应用冒充用户。对外批量导出需另约；上架 AI agent 按 zero-copy 留元数据。[上架规则](https://docs.slack.dev/slack-marketplace/slack-marketplace-app-guidelines-and-requirements/) · [桥](https://github.com/mautrix/slack) · [开发者政策](https://docs.slack.dev/developer-policy/) · [API 条款](https://slack.com/terms/api) |
| Microsoft Teams | Graph delegated `Chat.Read` 订本人 chats（用户级示例 beta）；频道另需管理员同意，分订分页。[权限](https://learn.microsoft.com/en-us/graph/permissions-reference#channelmessagereadall) · [订阅](https://learn.microsoft.com/en-us/graph/teams-changenotifications-chatmessage) · [历史](https://learn.microsoft.com/en-us/graph/api/chat-list-messages?view=graph-rest-1.0) | 委托发、改、回应；编辑受成员/联邦限制。`Chat.ReadWrite` 标读；Word 批注走 Add-in。[消息](https://learn.microsoft.com/en-us/graph/api/resources/chatmessage?view=graph-rest-1.0) · [改](https://learn.microsoft.com/en-us/graph/api/chatmessage-update?view=graph-rest-1.0) · [标读](https://learn.microsoft.com/en-us/graph/api/chat-markchatreadforuser?view=graph-rest-1.0) · [Word](https://learn.microsoft.com/en-us/javascript/api/word/word.range?view=office-js) | 私有 Web 自动化 [UNVERIFIED]；受租户授权和禁止绕过技术限制的条款约束。[微软 API 条款](https://learn.microsoft.com/en-us/legal/microsoft-apis/terms-of-use) |
| 企业微信 | CLI 可查群/单聊历史，受企业策略限制。bot 收自身私聊/群 @；会话存档另需开通、告知及同意。[历史](https://github.com/WecomTeam/wecom-cli/issues/102) · [策略](https://github.com/WecomTeam/wecom-cli/issues/135) · [SDK](https://github.com/WecomTeam/aibot-node-sdk) · [存档条款](https://market.cloud.tencent.com/marketplace/protocols/8076) | ≤10 人小团队模式曾确认可署本人；现行 `aibot send` 署机器人。大租户本人发、改、回应、标读及文档评论均 [UNVERIFIED]。[本人模式](https://github.com/WecomTeam/wecom-cli/issues/9) · [当前 CLI](https://github.com/WecomTeam/wecom-cli/blob/main/skills/wecomcli-message/SKILL.md) | 未授权客户端插件、自动登录受协议 §8.2.1 限制。[企微协议](https://work.weixin.qq.com/nl/eula) |
| GitHub | 安装仓库 webhook + REST 补 issue/PR；个人通知轮询与标读文档限定 classic PAT。[事件](https://docs.github.com/en/webhooks/webhook-events-and-payloads) · [通知](https://docs.github.com/en/rest/activity/notifications) | App user token 取本人/App 权限交集。可发改评论、回应，仓内文档可评 PR 行；显示双归因。[署名](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user) · [评论](https://docs.github.com/en/rest/issues/comments) · [行评](https://docs.github.com/en/rest/pulls/comments) · [反应](https://docs.github.com/en/rest/reactions/reactions) | 网页自动化仍受 AUP 用量和隐私限制。[AUP](https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies) |
| Email | IMAP 逐文件夹 IDLE + UID 回补；Gmail watch 提示后取 history，过期 404 重建。[IMAP](https://www.rfc-editor.org/rfc/rfc9051.html) · [Watch](https://developers.google.com/workspace/gmail/api/guides/push) · [同步](https://developers.google.com/workspace/gmail/api/guides/sync) | SMTP Submission 以授权邮箱发/回，可标读；已投递正文不可改，emoji 是新回信，云文档链接另授评论权。[发送](https://www.rfc-editor.org/rfc/rfc6409.html) · [反应](https://www.rfc-editor.org/rfc/rfc9078.html) · [Drive 评论](https://developers.google.com/workspace/drive/api/guides/manage-comments) | Webmail 自动化受服务商条款约束。Workspace 已公告 2027-02-01 起外部 AI agent 的 MCP 要求及内部例外。[生效表](https://developers.google.com/workspace/guides/quota-usage-tiers) |

## 4. 连接器接口草案

[inference] 飞书、Slack 共用接口；按安装及目标探测能力。Ref 带平台、租户、类型和原生 ID，未知别名返回空。飞书映射 numeric ↔ OpenAPI ID，Slack 用 channel/ts/thread_ts。[分级与探针](./connector-feasibility.md#9-connector-最小契约与分层) · [Slack 回复](https://docs.slack.dev/reference/methods/conversations.replies/)

```ts
type Ref = string
type Op =
  | { kind: "send" | "reply" | "edit", text: string }
  | { kind: "comment", text: string, anchor?: Ref }
  | { kind: "react", emoji: string } | { kind: "markRead" }
type Change = { id: Ref, kind: string, target: Ref, author: Ref, data: unknown,
  thread?: Ref, rev?: string, cursor?: string }
type Page<T> = { items: T[], next?: string, gaps: { from: string, to: string, reason: string }[] }
type Result = { state: "confirmed", receipt: Ref }
  | { state: "unknown" | "denied" | "unsupported", deeplink?: string }
interface UserSessionConnector {
  me(): Promise<{ owner: Ref, grantVersion: string }>
  resolve(alias: Ref): Promise<Ref | null>
  streams(page?: string): Promise<Page<Ref>>
  probe(target: Ref): Promise<{ live: "push" | "poll" | "none", since?: string,
    history: "range" | "snapshot" | "none", actions: Partial<Record<Op["kind"], "user" | "deeplink">> }>
  status(): Promise<{ link: "online" | "offline" | "revoked", presence?: string }>
  watch(cursor?: string): AsyncIterable<Change>
  backfill(stream: Ref, from: string, to: string, page?: string): Promise<Page<Change>>
  write(target: Ref, op: Op, key: string, grant: string): Promise<Result>
  reconcile(key: string): Promise<Result>
  revoke(): Promise<void>
}
```

重连先缓冲推送，重列会话，按固定时间窗重叠回补；事件、版本与本地水位同事务落盘。无上游重放时 cursor 留空，翻页结束仍可有 gap。写前登记意图；grant 绑定对象、锚点、版本、受众、内容及期限。凭原生回执匹配审阅点发/自动代发；同账号同文只算 unknown。超时先读回，未辨明不重发。连接在线与本人 presence 分开。[飞书历史](https://open.feishu.cn/document/server-docs/im-v1/message/list.md) · [恢复规则](./connector-feasibility.md#93-信封有四处需要明确的设计决定)

## 5. 三条编程目标旅程

[inference] **自动**限授权读取或本地隔离操作；**点批**绑定对象、版本；**发帖**校验受众，再按 strict 提醒、default 点发、auto 等 60 秒、bypass 即发。首次联系必点批，L4/未知密级禁外发。[基线 R4–R8](./consolidated-architecture.md#21-决策收敛总账decision-ledger)

**① 飞书群报 bug → 回原楼交付**　验收时从原楼能追到红绿测试、合入记录和回帖回执。[Codex](https://developers.openai.com/codex/app-server/) · [GitHub 检查](https://docs.github.com/en/rest/checks/runs)

1. 群消息建 Obligation，带原楼、复现输入、repo/base SHA、完成条件（连接器，自动）。
2. worktree 先复现红测再修绿，留 diff、命令、退出码（Codex，自动）。
3. 我审同 SHA 的 diff 后 push、建 MR（SCM，各点批）；以我身份在原楼 @ reviewer（发帖）。
4. 跟踪该 head 的 CI/review，由有权人合入；分别读回受测 head、实际合入 SHA，以我身份回原楼（查询自动；发帖）。

**② 告警改方向 → 只发布选中的修复**　验收时 B 无发布记录，只有 P0 或待我决定才打断我。[并行](https://orca.dev/docs/first-session) · [运行控制](https://developers.openai.com/codex/app-server/) · [恢复判据](./triage-ux.md#修复并答复用哪个完成点)

1. Slack 告警关联原 thread、环境、部署 revision、脱敏日志（权威查询，自动）。
2. 同 base 派 A 复现、B 查回归，各占 worktree/沙箱（自动）。我插话“只修解析器”，A 用 `expectedTurnId` 接当前轮；B 收 interrupt，等终态才释放树（本人指令）。
3. 同屏看 diff、测试和本地预览，选 A；push、建 MR 各点批。发版审批走 deeplink，由我决定。
4. 查到修复版本已部署、且部署后新请求成功，才回告警原串关账（查询自动；发帖）。

**③ MR 行评返工 → 约定留给下次**　验收时重投 webhook 只回一次，下次同目录任务可引用已确认规则。[交付去重](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks) · [仓库指令](https://developers.openai.com/codex/guides/agents-md/)

1. webhook 带 repo/PR/head/行评 ID 回到原任务；拉完整评论和目标行（SCM，自动）。
2. 读当前目录适用的 AGENTS.md，在原树续改、跑测试；行漂移先重定位（自动）。
3. 我审 diff/预览，点批新 SHA 的 push；只认新 head 的 CI（查询自动）。
4. 以我身份回原评审串，若源于群聊则另回原话题（各走发帖门禁）。我确认通用约定后记入 Knowledge，保留 repo、目录和来源（本人确认）。

## 6. 对基线的修改清单

| 位置 | 建议差异 [inference] |
|---|---|
| 新增 §3，接 R1/R3/R4.3 | Obligation 挂来源 thread、请求快照、repo/base/head、runner/turn/worktree、证据及回帖回执。单人直开，多人映射 Mission.Task。复用 [steer 分支](../../engine/src/runner/app-server.ts#L1461)。 |
| 修改 §1.1–1.2、§3 图及 §5 问 5/6 | FeishuUserSessionConnector 实现 §4 契约。保留 stream_alias、outbound_echo_registry；分列同步范围、可存字段、期限。ID 未映射留草稿；审批事件单进程接收。 |
| 删除 §4.2–4.4 的保证 | 删“搜尾标 100% 补齐”“无标记即真人指令”“查最近五条即可补发”。尾标辅助定位，保留协调人快照与熔断；显示 gap，本机确认控制指令，未知送达待核。 |

R1–R10、#8–#12 沿用总账；§5 OPEN 项待定。[统一架构](./consolidated-architecture.md) · [Mission 草案](../rfc/mission-protocol-draft.md)

## 7. 风险

- **撤权竞态。** 先冻结写队列、作废 grant，再撤远端授权/订阅并按期清缓存。云 runner 单独授权代码和材料；worktree 共享 Git 配置，进程与凭据另隔离。[Entra 撤权](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/manage-application-permissions) · [Git worktree](https://git-scm.com/docs/git-worktree)
- **披露越界。** 群 @ 一人仍全群可见。告警、附件、行评不能授权。发前重验受众、head、内容；预览会扩权时只给受控链接。[发布裁剪](./agent-plane.md#3-ai-在对话中决定发布什么人类纠偏的安全受界架构) · [Slack PR tab](https://docs.slack.dev/changelog/2026/11/30/slack-code-pr-tabs/)

## 8. 给 owner 的待拍板问题

1. **是否按实测覆盖承诺“对等”？** 推荐飞书、Slack 以本人客户端作对照，测 DM、普通群、话题、断线及五类动作；R1 三天样本列命中/应见、回执、缺口。
2. **是否把非官方网页会话设为单独授权项？** 推荐平台与租户许可明确后启用 larkx；撤权停发，缺动作回原端。Slack 按用途留存。
3. **是否采用“自动代发可辨、逐笔可查”？** 推荐保留 App 标识，自动发帖标「AI 分身」，审阅点发留审计。仅见署名记 unknown。
4. **是否用三条旅程作编程验收？** 推荐同屏审 diff、测试、预览；push、建 MR、发帖分别放行，SHA 或受众变化须重批。
