# Orca 与 Rakazo 拆解：谁应接话，哪一步要等我

**建议借 Orca 的设置来源提示和 diff 复核，借 Rakazo 的收件人路由、后台静默和逐次审批。** 对个人 chief，群里一句“谁知道上线状态？”要经过两个决定：它有没有资格接话，以及这份答复能不能用我的身份发出去。前一个决定看主动性、证据和当日预算，后一个看准出、受众与红线。派给 code agent、请另一位同事的 agent 接手，都要再检查实际接收者与动作。

## 取证范围

| 项目 | 已核实的身份与来源 | 本次实际检出的 main HEAD |
|---|---|---|
| Orca | Stably 的 Agent Development Environment。官网从产品文档指向源码，仓库反链 orca.dev。[官方仓库](https://github.com/stablyai/orca) · [官网设置说明](https://orca.dev/docs/settings) | [f619ee8a22780bec389c802495f4919f4431bd73](https://github.com/stablyai/orca/commit/f619ee8a22780bec389c802495f4919f4431bd73) |
| Rakazo | Elie Steinbock（Inbox Zero 作者）的 self-hosted AI teammates 项目。官网源码常量指向 elie222/rakazo，自托管安装包含 API、worker、Postgres 与 computer provider。[官方仓库](https://github.com/elie222/rakazo) · [作者介绍两项目](https://www.youtube.com/watch?v=xk-aLMQRYfk) · [site.ts L9–16](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/www/src/site.ts#L9-L16 "apps/www/src/site.ts:9–16") · [self-host.md L1–8](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/docs/self-host.md#L1-L8 "docs/self-host.md:1–8") | [70459759bdf4d4584d3084d72b68929131bb2760](https://github.com/elie222/rakazo/commit/70459759bdf4d4584d3084d72b68929131bb2760) |

2026-12-03 在线搜索并查阅官方文档，用 `git clone --depth 1` 分别检出到 `/tmp/supamec-teardown-orca-dec03`、`/tmp/supamec-teardown-rakazo-dec03`，读取启动参数、设置写入、HTTP 路由、worker、数据库模型和前端。下文点击文件名可定位完整路径与行号，源码链接固定到表中 SHA。官网链接会随发布更新。
“源码”表示静态调用链，“官方文档”表示产品声明，“提案”表示本项目设计。未启动两个产品、未连接真实账户、未测已发布安装包。因此涉及展示差异、provider 实际拦截和线上成功率的地方以相应证据为限。

## 先看同一个场景

假设小林在发布群问“当前验证到哪一步了？”，没有点名。chief 可以读取一条带时间的 CI 结果。同群还有另一位同事的 agent。稍后可能要派本地 Codex 做修复。这是设计示例。

| 此刻要判断什么 | 上游已有的做法 | 按我们的双旋钮，用户会看到什么 |
|---|---|---|
| 普通群问题该由谁接 | Rakazo 原生群可把问题交给多个成员，各自可静默。Slack 房间另有 ambient 判断。 | 主动性 1 记录。3 可据已验证 CI 结果拟答。准出 default 时，只有我看见待审回复。 |
| 同事的 agent 能否接棒 | Rakazo 区分普通发言、显式 handoff 与跨 owner 建联。 | 显式请求有收件 agent、目标会话和 request ID。首次联系弹本人确认卡，后续请求按该关系重新解析。 |
| Codex 已经改好怎么办 | Orca 可在 worktree 内审 diff 并把逐行意见交回 agent。 | chief 展示 base/head、变更和测试证据。即使会话是 bypass，push 和 open MR 也各自等我确认。 |
| 明早仍无人回怎么办 | Rakazo 有 routine 和每 bot 的 daily check-in，且可以整轮静默。 | 主动性 4 才产生主动催办候选。有额度且准出 auto 时显示可撤销的待发卡，才开始 60 秒倒计时。 |

### 哪一层有权覆盖

| 设置或动作 | Orca 的执行范围 | Rakazo 的执行范围 |
|---|---|---|
| 全局、工作区 | 所在 host/profile 提供新启动默认。repo 另有 folder trust 和特定 action recipe。 | Approval mode 以账户为默认，可由当前成员的 Space confirmations 整份替换。 |
| 单个 agent、单个工具 | 单 agent override 覆盖全局。具体工具能否操作由 provider 规则、启动参数和运行权限决定。 | bot 可以禁用内建工具。工具、站点与 connector 的决定在 run gate 解析，Block 优先。 |
| 单个会话、对方关系 | Native chat 可保存独立模式。普通终端以启动参数为准。未见 owner 按联系人分档的通用准出设置。 | 原生群有寻址规则，Slack room 可覆盖监听和指引，外部 sender 可配置参与方式。这些设置不会产生会话级 Approval mode。 |
| 更改生效的时点 | 改默认影响新会话。改当前 chat 时，Claude 与 Codex 的 provider 应用点不同。 | 审批策略按 attempt 惰性加载缓存，Slack 的下一批 ambient 判断重读房间设置，挂着的卡要单独决定。 |

下面分别沿写设置、选收件人、执行工具三条源码路径说明这些边界。

## Orca：一次启动怎样取得权限

Orca 为工作分支调用 `git worktree add`，可选已有 branch，也可从选定 base 创建新 branch。
worktree 隔开待审的代码改动。进程仍能使用操作系统授予的文件和网络权限。因此，结尾审 diff 能决定哪些代码要保留，却无法追回此前发出的消息或已上传的数据。[worktree-add.ts L237–270](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/main/git/worktrees/creation/worktree-add.ts#L237-L270 "src/main/git/worktrees/creation/worktree-add.ts:237–270") [supported.mdx L8–15](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/docs/site/content/docs/agents/supported.mdx#L8-L15 "docs/site/content/docs/agents/supported.mdx:8–15")

### 同一设置的两代语义

在线 Settings 文档仍写 **Manual / Auto / Yolo**。本次固定 commit 的 settings 会检查 host 返回的 `settings.agentPermission`：存在时绘制新版 `Permissions` 选择器，缺失时走兼容分支。因此旧教程、旧 host 和新源码的菜单名称与能力数目可以不同。[Settings reference](https://orca.dev/docs/settings) [AgentLaunchSettingsCatalog.tsx L337–364](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/renderer/src/components/settings/agents/launch/AgentLaunchSettingsCatalog.tsx#L337-L364 "src/renderer/src/components/settings/agents/launch/AgentLaunchSettingsCatalog.tsx:337–364")

| 旧设置值 | 旧 terminal 的具体行为 | 新版对应关系 |
|---|---|---|
| `manual` | 清除 Orca 预设的绕过参数／环境项，实际是否询问取决于 CLI 自身配置。 | 旧客户端写入时译成 `own`。需要 Orca 显式要求询问，应选新版 `ask`。 |
| `auto` | 为有 Auto 配方的 agent 注入其审批参数。不支持的 agent 保持原值。旧 UI 的 Other agents 可单独选 Manual 或 Yolo。 | 新版叫 **Approve for me**，审批交给 provider。 |
| `yolo` | 注入对应 CLI 的免询问参数／环境变量。更宽的文件、网络权限取决于 provider。 | 新版叫 **Full access**。 |
| `mixed` | 根据各 agent 配置汇总出的显示状态。自定义文本不参加预设投票。 | 无可选择的第四种旧授权模式。 |

旧实现只改空值或与当前预设完全相同的参数／环境项，跳过自定义内容。旧客户端到新存储的转换明确是 `manual → own`。[tui-agent-permissions.ts L127–159](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/tui-agent-permissions.ts#L127-L159 "src/shared/agent-launch/permissions/tui-agent-permissions.ts:127–159") [tui-agent-permissions.ts L179–216](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/tui-agent-permissions.ts#L179-L216 "src/shared/agent-launch/permissions/tui-agent-permissions.ts:179–216") [agent-launch-permission-updates.ts L64–77](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/choices/agent-launch-permission-updates.ts#L64-L77 "src/shared/agent-launch/choices/agent-launch-permission-updates.ts:64–77") [AgentPermissionsSetting.tsx L134–149](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/renderer/src/components/settings/agents/permissions/AgentPermissionsSetting.tsx#L134-L149 "src/renderer/src/components/settings/agents/permissions/AgentPermissionsSetting.tsx:134–149")

新版全局菜单是 **Ask for approval / Approve for me / Full access / Each agent's own settings**。
单 agent 或 chat 可以额外提供 **Accept edits**，具体取决于 provider 和 terminal/chat。
`ask` 允许既有规则已放行的操作，其余询问。`accept-edits` 放行编辑，其他按规则询问。`auto` 让 reviewer 判定。`full-access` 请求最大免询问权限。`own` 交给 agent 的配置决定。
新 profile 的出厂值是 `full-access`，per-agent overrides 为空。[AllAgentsPermissionSetting.tsx L31–69](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/renderer/src/components/settings/agents/permissions/AllAgentsPermissionSetting.tsx#L31-L69 "src/renderer/src/components/settings/agents/permissions/AllAgentsPermissionSetting.tsx:31–69") [native-chat-permission-mode-labels.ts L27–92](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/renderer/src/components/native-chat/session/options/controls/native-chat-permission-mode-labels.ts#L27-L92 "src/renderer/src/components/native-chat/session/options/controls/native-chat-permission-mode-labels.ts:27–92") [default-global-settings.ts L272–283](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/settings/default-global-settings.ts#L272-L283 "src/shared/settings/default-global-settings.ts:272–283")

### Terminal 与 structured chat 有各自的能力表

| Agent／入口 | Ask / Accept edits | Approve for me | Full access |
|---|---|---|---|
| Claude Code、Claude Agent Teams，terminal | `--permission-mode default` / `--permission-mode acceptEdits` | `--permission-mode auto` | `--dangerously-skip-permissions` |
| Codex，terminal | `-a on-request -s read-only -c approvals_reviewer=user`。无 edits-only | `--approve-for-me` | `--dangerously-bypass-approvals-and-sandbox` |
| Codex，structured chat | `on-request / read-only / user` | `on-request / workspace-write / auto_review` | `never / danger-full-access`，无 reviewer |
| Cursor，terminal | 无专用 Ask/edits 配方 | `--auto-review` | `--yolo` |
| Antigravity，terminal | 无专用 Ask/edits 配方 | `--mode auto` | `--dangerously-skip-permissions` |
| Kimi / Goose / Droid，terminal | 无专用 Ask/edits 配方 | 此表无 Auto 配方 | 分别通过 `--auto`、`GOOSE_MODE=auto`、`--auto high` 请求 Full access |
| Grok，terminal | `--permission-mode default`。无 edits-only | 无 Auto 配方 | `--permission-mode bypassPermissions` |

表内 terminal 值是 Orca 的静态启动配方。特别容易误读的是 Kimi 的 `--auto` 在此表示 Never Ask，以及 Goose 改的是环境变量。完整源码表还列出 Aider、Amp、Kiro、Cline、Qwen、Copilot 等各自配方。[tui-agent-permission-choice.ts L34–65](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/tui-agent-permission-choice.ts#L34-L65 "src/shared/agent-launch/permissions/tui-agent-permission-choice.ts:34–65") [tui-agent-permissions.ts L6–60](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/tui-agent-permissions.ts#L6-L60 "src/shared/agent-launch/permissions/tui-agent-permissions.ts:6–60") [codex-permission-policy.ts L20–60](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/codex-permission-policy.ts#L20-L60 "src/shared/agent-launch/permissions/codex-permission-policy.ts:20–60")

在线 Supported agents 仍列 Gemini 和 `--yolo`。固定 commit 已移除 Gemini CLI 的内建 catalog 身份，历史默认值回落到自动选 agent。因此不能把 Gemini 的旧预设算入该 commit 的内建能力。手动启动某个 CLI 是另一条入口。[Supported agents](https://orca.dev/docs/agents/supported) [tui-agent-selection.ts L79–104](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/catalog/tui-agent-selection.ts#L79-L104 "src/shared/agent-launch/catalog/tui-agent-selection.ts:79–104")

Structured chat 的可选模式依 provider 而异。

- Claude、Antigravity、Qwen Code、Devin、CodeBuddy 提供 Ask、Accept edits、Auto、Full access 四种。Codex、Kimi、Goose、Droid 提供 Ask、Auto、Full access。
- Cursor 的 terminal 能 Auto，ACP chat 只有 Ask／Full access。已有 intent 在具有权限模式的 chat 上不受支持时回落 Ask。`own` 原样保留。[agent-launch-profile.ts L163–168](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/choices/agent-launch-profile.ts#L163-L168 "src/shared/agent-launch/choices/agent-launch-profile.ts:163–168")
- Hermes chat 支持 Ask、Accept edits、Full access。Pi 等个别适配器没有 Orca 可切换的审批模式，不能承诺所有 provider 都能执行 Ask。[agent-chat-permission-support.ts L10–31](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/agent-chat-permission-support.ts#L10-L31 "src/shared/agent-launch/permissions/agent-chat-permission-support.ts:10–31") [agent-chat-permission-support.ts L62–94](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/agent-chat-permission-support.ts#L62-L94 "src/shared/agent-launch/permissions/agent-chat-permission-support.ts:62–94") [agent-chat-permission-support.ts L101–128](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/agent-chat-permission-support.ts#L101-L128 "src/shared/agent-launch/permissions/agent-chat-permission-support.ts:101–128")

### 生效范围、覆盖与变更时点

1. **Host / profile。** Launch settings 由工作区运行所在的 host 持有。远端设置页从具体 owner 读取配置及能力。可写桌面 profile 的权威存储采用 SQLite，路径为 `<userData>/profiles/<profileId>/profile-state.db`。同目录亦定义兼容 JSON 文件。[HostAgentLaunchSettings.tsx L72–98](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/renderer/src/components/settings/agents/launch/HostAgentLaunchSettings.tsx#L72-L98 "src/renderer/src/components/settings/agents/launch/HostAgentLaunchSettings.tsx:72–98") [profile-state-storage-paths.ts L3–15](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/orca-profiles/profile-state-storage-paths.ts#L3-L15 "src/shared/orca-profiles/profile-state-storage-paths.ts:3–15") [profile-state-store-factory.ts L59–79](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/main/persistence/profile-state/startup/profile-state-store-factory.ts#L59-L79 "src/main/persistence/profile-state/startup/profile-state-store-factory.ts:59–79")
2. **全局 / per-agent。** `agentPermissionDefault` 加稀疏的 `agentPermissionOverrides[agent]`。resolver 返回 `{choice, source: "agent" | "all"}`。有合法 override 优先，否则取全局，若缺合法全局才用 `own`。单项选择“跟随默认”会删除 key。[tui-agent-permission-choice.ts L22–28](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/tui-agent-permission-choice.ts#L22-L28 "src/shared/agent-launch/permissions/tui-agent-permission-choice.ts:22–28") [tui-agent-permission-choice.ts L109–126](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/tui-agent-permission-choice.ts#L109-L126 "src/shared/agent-launch/permissions/tui-agent-permission-choice.ts:109–126") [tui-agent-permission-choice.ts L158–172](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/tui-agent-permission-choice.ts#L158-L172 "src/shared/agent-launch/permissions/tui-agent-permission-choice.ts:158–172")
3. **Auto 例外。** 改全局保留显式 overrides。切换 Auto 时，完全不支持 Auto 且原来继承全局的 agent 会把旧有效值固化为 override，避免切换的副作用。新版针对这些 agent 的子菜单只提供 `full-access / own`。单项是否支持 Auto 取 terminal 与 chat 的并集，各入口再处理具体能力。[tui-agent-permission-choice.ts L89–104](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/tui-agent-permission-choice.ts#L89-L104 "src/shared/agent-launch/permissions/tui-agent-permission-choice.ts:89–104") [tui-agent-permission-choice.ts L141–155](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/tui-agent-permission-choice.ts#L141-L155 "src/shared/agent-launch/permissions/tui-agent-permission-choice.ts:141–155") [AllAgentsPermissionSetting.tsx L80–117](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/renderer/src/components/settings/agents/permissions/AllAgentsPermissionSetting.tsx#L80-L117 "src/renderer/src/components/settings/agents/permissions/AllAgentsPermissionSetting.tsx:80–117")
4. **单次启动。** 通用 choice 合并器依次读 remembered → defaults → action → explicit，后层提供的权限覆盖前层。terminal 在编译阶段检查 raw args 是否已含权限参数，已有则不再添加 Orca 配方。普通自定义参数可与新版权限共存。Goose 等显式写入的同名 env 优先。[agent-choice-layers.ts L80–116](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/choices/agent-choice-layers.ts#L80-L116 "src/shared/agent-launch/choices/agent-choice-layers.ts:80–116") [agent-permission-args.ts L274–284](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/agent-permission-args.ts#L274-L284 "src/shared/agent-launch/permissions/agent-permission-args.ts:274–284") [tui-agent-launch-defaults.ts L234–260](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/choices/tui-agent-launch-defaults.ts#L234-L260 "src/shared/agent-launch/choices/tui-agent-launch-defaults.ts:234–260")
5. **Workspace / tool。** 一般 launch resolver 的输入是 agent 和 settings。仓库另设 folder trust，worktrees 共用 repo 决定，全局关闭 pre-trust 优先。来源控制的特定 action recipe 又能按 repo 定制并携带 permission。这两条路径的作用都比“所有工具统一继承工作区权限”窄。Claude 的 allowed/disallowed tool 参数属于 provider 规则。[agent-workspace-trust-decision.ts L1–23](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/agent-workspace-trust-decision.ts#L1-L23 "src/shared/agent-launch/permissions/agent-workspace-trust-decision.ts:1–23") [source-control-action-launch-preferences.ts L75–101](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/source-control/ai/recipes/source-control-action-launch-preferences.ts#L75-L101 "src/shared/source-control/ai/recipes/source-control-action-launch-preferences.ts:75–101") [commit-push.mdx L31–39](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/docs/site/content/docs/review/commit-push.mdx#L31-L39 "docs/site/content/docs/review/commit-push.mdx:31–39") [agent-permission-args.ts L16–26](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/agent-permission-args.ts#L16-L26 "src/shared/agent-launch/permissions/agent-permission-args.ts:16–26")
6. **Bot / conversation。** Orca Bot 也可持有自己的 `permissionMode`，新 Bot chat 按 provider 可用模式转译后作为 session option 传入。没有显式 Bot 模式时走 app 的新 chat 选项。普通新 chat 也依其 provider 读取 per-agent/default 设置。后续从 chat 记录读权限。[bot-access-reach.ts L26–44](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/bots/bot-access-reach.ts#L26-L44 "src/shared/bots/bot-access-reach.ts:26–44") [bot-chat-session.ts L274–299](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/main/bots/bot-chat-session.ts#L274-L299 "src/main/bots/bot-chat-session.ts:274–299") [agent-chat-permission-mode.ts L69–79](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/agent-chat-permission-mode.ts#L69-L79 "src/shared/agent-launch/permissions/agent-chat-permission-mode.ts:69–79") [structured-agent-session-launch-permission.ts L20–32](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/main/native-chat/agent-session-wire/options/structured-agent-session-launch-permission.ts#L20-L32 "src/main/native-chat/agent-session-wire/options/structured-agent-session-launch-permission.ts:20–32")

**已经运行的 session。** 改 Settings 的启动默认值作用于新 terminal 和新 chat，已启动 PTY 保留启动参数，已有 chat 保留自己的 mode。
用户在**这个 chat 内**切换权限，则先校验 session 的 fence 和 provider 选项，然后持久化该 session 的 mode，再尝试通知对应 live adapter。
支持热切换的已就绪 child 可立即应用，其他 provider 可在下一次 send 取得。ACP 遇到 mid-turn busy 可以延后至 idle 重试。这是 policy 保存和实际执行分别取得证据的具体例子。[Settings reference](https://orca.dev/docs/settings) [structured-agent-session-option-intent.ts L78–112](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/main/native-chat/agent-session-wire/options/structured-agent-session-option-intent.ts#L78-L112 "src/main/native-chat/agent-session-wire/options/structured-agent-session-option-intent.ts:78–112") [structured-agent-session-live-permission.ts L6–43](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/main/native-chat/agent-session-wire/options/structured-agent-session-live-permission.ts#L6-L43 "src/main/native-chat/agent-session-wire/options/structured-agent-session-live-permission.ts:6–43") [acp-deferred-permission-mode.ts L91–133](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/main/acp/options/acp-deferred-permission-mode.ts#L91-L133 "src/main/acp/options/acp-deferred-permission-mode.ts:91–133")

| 原生 chat 在工作中换档 | 这个 commit 的应用点 |
|---|---|
| Claude Code | 已就绪的 relay child 可以即时写 mode。Plan 中保存选择，退出再应用。切回 own 或 child 拒绝某些切换时可重新获取会话。[claude-kept-permission.ts L73–108](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/main/claude/relay/claude-kept-permission.ts#L73-L108 "src/main/claude/relay/claude-kept-permission.ts:73–108") · [claude-kept-permission.ts L202–219](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/main/claude/relay/claude-kept-permission.ts#L202-L219 "src/main/claude/relay/claude-kept-permission.ts:202–219") |
| Codex | 下一次新 `turn/start` 携带 sandbox、approval policy 等字段。成功响应是该次提交成功的证据，代码也明确区分它与独立 provider 回读。[codex-structured-turn-permission.ts L127–144](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/main/codex/structured/turns/codex-structured-turn-permission.ts#L127-L144 "src/main/codex/structured/turns/codex-structured-turn-permission.ts:127–144") · [codex-structured-turn-start.ts L141–156](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/main/codex/structured/turns/codex-structured-turn-start.ts#L141-L156 "src/main/codex/structured/turns/codex-structured-turn-start.ts:141–156") · [codex-structured-turn-start.ts L179–187](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/main/codex/structured/turns/codex-structured-turn-start.ts#L179-L187 "src/main/codex/structured/turns/codex-structured-turn-start.ts:179–187") |

Structured chat 启动还会滤掉与 SDK／thread policy 冲突的 raw permission 参数。上面 terminal 的“已有 raw args 优先”不能直接套用到 chat。[claude-structured-launch-args.ts L18–26](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/main/claude/structured/launch/claude-structured-launch-args.ts#L18-L26 "src/main/claude/structured/launch/claude-structured-launch-args.ts:18–26") · [claude-structured-launch-args.ts L58–71](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/main/claude/structured/launch/claude-structured-launch-args.ts#L58-L71 "src/main/claude/structured/launch/claude-structured-launch-args.ts:58–71") · [codex-structured-launch-args.ts L63–96](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/main/codex/structured/launch/codex-structured-launch-args.ts#L63-L96 "src/main/codex/structured/launch/codex-structured-launch-args.ts:63–96")

旧 profile 的迁移还会识别参数和 env 中原有的 Orca 配方，保留用户自定义内容，选出常见值作为全局默认，把其余逐项存成 override。可借鉴的是让每个 agent 的有效行为在升级前后能对应得上。[tui-agent-permission-lift.ts L102–135](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/tui-agent-permission-lift.ts#L102-L135 "src/shared/agent-launch/permissions/tui-agent-permission-lift.ts:102–135") [tui-agent-permission-lift.ts L141–178](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/agent-launch/permissions/tui-agent-permission-lift.ts#L141-L178 "src/shared/agent-launch/permissions/tui-agent-permission-lift.ts:141–178")

### 事后 diff 怎样进入下一轮

1. 在具体 worktree 打开 Changes，按起始 ref 或选定 base 看文件差异。文档支持按 hunk / line 暂存，Source Control 也可按文件暂存。之后由用户触发 commit、push 或创建 review。[Diff viewer](https://orca.dev/docs/review/diff-viewer) [Commit & push](https://orca.dev/docs/review/commit-push) [filesystem-git-index-handlers.ts L35–51](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/main/ipc/filesystem/source-control/filesystem-git-index-handlers.ts#L35-L51 "src/main/ipc/filesystem/source-control/filesystem-git-index-handlers.ts:35–51")
2. 用户在一行或一段上留意见。数据保存 `worktreeId`、`filePath`、`startLine?/lineNumber`、`body`、时间，可带 `scope` 与 `diffIdentity`。发送时组合为按文件、行号／范围定位的一段 prompt。[diff-comment-types.ts L23–43](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/file-review/diff-comment-types.ts#L23-L43 "src/shared/file-review/diff-comment-types.ts:23–43") [diff-comments-format.ts L7–31](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/file-review/diff-comments-format.ts#L7-L31 "src/shared/file-review/diff-comments-format.ts:7–31") [diff-comments-format.ts L38–40](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/shared/file-review/diff-comments-format.ts#L38-L40 "src/shared/file-review/diff-comments-format.ts:38–40")
3. 从文件菜单发送，默认只选该文件的未发送 notes。用户可显式改为全 worktree 中未发送的 notes，选择 agent 批量修订。再次查看 diff 决定是否接受。[DiffNotesSendMenu.tsx L66–93](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/renderer/src/components/editor/diff/review/DiffNotesSendMenu.tsx#L66-L93 "src/renderer/src/components/editor/diff/review/DiffNotesSendMenu.tsx:66–93") [DiffNotesSendMenu.tsx L110–135](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/renderer/src/components/editor/diff/review/DiffNotesSendMenu.tsx#L110-L135 "src/renderer/src/components/editor/diff/review/DiffNotesSendMenu.tsx:110–135") [Annotate AI Diff](https://orca.dev/docs/review/annotate-ai-diff)
4. 文档说已发送评论继续固定，可逐条 Resolve。这个 commit 的桌面发送成功回调实际调用 `clearDeliveredDiffComments`，按投递时快照清理，保留发送过程中被改过的 note。持续固定／Resolve 的文档描述未在这条桌面路径验证。[DiffNotesSendMenu.tsx L122–135](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/renderer/src/components/editor/diff/review/DiffNotesSendMenu.tsx#L122-L135 "src/renderer/src/components/editor/diff/review/DiffNotesSendMenu.tsx:122–135") [diff-comment-delivery-cleanup.ts L23–58](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/renderer/src/store/slices/diff-comments/diff-comment-delivery-cleanup.ts#L23-L58 "src/renderer/src/store/slices/diff-comments/diff-comment-delivery-cleanup.ts:23–58")
5. 可借鉴 PR 流程先固定目标、再次读取 Git 状态，若 branch/token 对不上就停。用于准出时，固定的目标应改为接收人、会话、内容版本和待执行操作。对原稿的认可不能自动沿用到已换人的新稿。[create-pr-intent-run-snapshot.ts L44–67](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/src/renderer/src/components/right-sidebar/source-control/review/create-pr-intent-run-snapshot.ts#L44-L67 "src/renderer/src/components/right-sidebar/source-control/review/create-pr-intent-run-snapshot.ts:44–67")

Orca 留给我们的边界很具体：CLI 内对工具的授权、worktree 中对改动的复核、对外部副作用的准出各有自己的判定时机。本机另直接调用仓库的 resolver 与参数函数，9 条断言通过：显式覆盖、全局继承、切 Auto 保留 override、Codex 继承新值、Aider 固化旧值、Reset 后继承、Cursor 与 Kimi 的参数、Goose 的环境变量。未启动桌面或接入 CLI 账户验证执行效果。

## Rakazo 的权限落点与审批卡

### 模式与生效范围

Settings → Approvals 用分段控件切换。执行端在调用工具前判断来源、规则、具体参数及副作用。没有把这三个模式翻译成 Claude、Codex 等 CLI flags 的步骤。[ApprovalRulesSettings.tsx L119–154](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/web/src/components/settings/ApprovalRulesSettings.tsx#L119-L154 "apps/web/src/components/settings/ApprovalRulesSettings.tsx:119–154") [run-tool-gate.ts L130–167](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-gate.ts#L130-L167 "packages/adapters/src/runs/tools/run-tool-gate.ts:130–167") [run-tool-gate.ts L391–418](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-gate.ts#L391-L418 "packages/adapters/src/runs/tools/run-tool-gate.ts:391–418")

| UI / 存储值 | 执行结果 |
|---|---|
| Ask / `ask` | 普通读取直接通过。默认会产生副作用的工具、向未获信任的目的站请求等进入审批。可适用的精确 Allow 能放行普通动作，强制人工项除外。 |
| Auto / `auto` | 需判断的动作交给 Approval model，对照用户指令审查。返回 pass 才允许，要求提问或对已受控动作审查出错就问人。缺 checker 时，普通 consequential 动作转人工。只在 Auto 额外审阅的非 consequential 动作，缺 checker 或模型报错时可继续。 |
| Never ask / `never` | 通用 gate 放行未封禁的普通动作，显式 Block 和消费上限继续约束。接受或处理另一 owner 的 bot 连接时，非 owner 发起或已受外部内容影响的运行会直接拒绝。 |

源代码将 `skipApprovals` 优先解为 `never`，随后用 `enabled` 区分 `auto/ask`。数据库没有偏好行时，执行器取 `enabled=true, skipApprovals=false`，即 Auto。单看 Prisma 字段的默认值会得出相反结论。[action-approval.ts L745–765](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/runs/action-approval.ts#L745-L765 "packages/core/src/runs/action-approval.ts:745–765") [run-trust.ts L123–135](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/assembly/run-trust.ts#L123-L135 "packages/adapters/src/runs/assembly/run-trust.ts:123–135") [schema.prisma L922–934](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/prisma/schema.prisma#L922-L934 "packages/db/prisma/schema.prisma:922–934")

**谁的设置生效。** 账户是默认值。成员在某个 Space 点 Customize，会在事务内将该成员的账户规则和偏好复制到这个 Space，并设 `confirmations` override。关闭时清理 Space 副本，恢复读取账户。开启后账户后续修改不会逐规则叠加进这份副本。[space-settings.ts L36–51](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/spaces/space-settings.ts#L36-L51 "packages/db/src/spaces/space-settings.ts:36–51") [space-settings.ts L75–119](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/spaces/space-settings.ts#L75-L119 "packages/db/src/spaces/space-settings.ts:75–119") [space-settings.ts L145–167](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/spaces/space-settings.ts#L145-L167 "packages/db/src/spaces/space-settings.ts:145–167")

账户存 `UserActionApprovalRule / UserActionAutoReviewPreference`，Space 存 `ActionApprovalRule / ActionAutoReviewPreference`，后者按 Space 和当前运行的用户区分。此模式查询只接受 userId、spaceId。在这条路径上未见按 bot、thread 或对方联系人覆盖 mode。另有 bot 级 `disabledBuiltinTools`，工具清单会直接剔除对应项。[schema.prisma L906–934](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/prisma/schema.prisma#L906-L934 "packages/db/prisma/schema.prisma:906–934") [schema.prisma L3319–3341](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/prisma/schema.prisma#L3319-L3341 "packages/db/prisma/schema.prisma:3319–3341") [approval-settings.ts L173–187](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/bots/approval-settings.ts#L173-L187 "packages/db/src/bots/approval-settings.ts:173–187") [schema.prisma L1325–1336](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/prisma/schema.prisma#L1325-L1336 "packages/db/prisma/schema.prisma:1325–1336") [run-tool-selection.ts L228–237](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-selection.ts#L228-L237 "packages/adapters/src/runs/tools/run-tool-selection.ts:228–237")

**工具层另算规则。** 先选一份有效的账户或 Space 规则，再对目标作以下判定。[approval-settings.ts L63–89](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/bots/approval-settings.ts#L63-L89 "packages/db/src/bots/approval-settings.ts:63–89") [action-approval.ts L610–662](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/runs/action-approval.ts#L610-L662 "packages/core/src/runs/action-approval.ts:610–662")

1. 所有匹配规则中，只要有 `deny` 就拒绝。更具体的 Allow 也无法穿过它。
2. 除去 Block，具体程度依次为 `site > tool > connector > category`。最高等级中 `require_approval` 胜过 `always_allow`。旧 category 规则可删除。Web 路径不新写这种规则。[action-approval.ts L566–594](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/runs/action-approval.ts#L566-L594 "packages/core/src/runs/action-approval.ts:566–594") [action-approval.ts L871–883](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/runs/action-approval.ts#L871-L883 "packages/core/src/runs/action-approval.ts:871–883") [ApprovalRulesSettings.tsx L97–108](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/web/src/components/settings/ApprovalRulesSettings.tsx#L97-L108 "apps/web/src/components/settings/ApprovalRulesSettings.tsx:97–108")
3. 批调用检查每项内层工具。任一 deny 或 ask 取更严结果。只有每项都明确放行，整批才算 standing allow。再交给 mode gate。[action-approval.ts L704–742](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/runs/action-approval.ts#L704-L742 "packages/core/src/runs/action-approval.ts:704–742")
4. 通用 gate 顺序为 Block → Never ask 特判 → 强制人工/付款 → 明确 Ask → 新目的地 → standing Allow → 普通动作或模型审查。故“允许抓取工具”不足以放行未授权的新站点。[action-approval.ts L777–819](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/runs/action-approval.ts#L777-L819 "packages/core/src/runs/action-approval.ts:777–819")
5. 声明为写的 connector 工具直接纳入审查。自报只读仍需检查工具名。外部内容进入运行后，Auto 会额外审查部分持久写入、连接器读取或电脑操作。审查新站点或特定持久修改时，reviewer 取 owner 自己的话和已脱敏参数，以免其他 bot 的消息构成授权。[action-approval.ts L146–155](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/runs/action-approval.ts#L146-L155 "packages/core/src/runs/action-approval.ts:146–155") [run-tool-gate.ts L295–329](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-gate.ts#L295-L329 "packages/adapters/src/runs/tools/run-tool-gate.ts:295–329") [run-tool-review.ts L69–115](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-review.ts#L69-L115 "packages/adapters/src/runs/tools/run-tool-review.ts:69–115")

**先看工具的分类。** 在一般私聊路径，`shell`、`write_file` 等内建工具列在默认豁免表。`send_email`、`cloud_agent_launch` 等列在默认需审表，`respond_agent_connection` 等要求显式批准。外部内容触发的运行另有较窄的 safe list。Ask 不能解释成“每条产生副作用的命令一定弹卡”。[action-approval.ts L13–48](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/runs/action-approval.ts#L13-L48 "packages/core/src/runs/action-approval.ts:13–48") · [action-approval.ts L48–108](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/runs/action-approval.ts#L48-L108 "packages/core/src/runs/action-approval.ts:48–108") · [run-tool-gate.ts L295–329](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-gate.ts#L295-L329 "packages/adapters/src/runs/tools/run-tool-gate.ts:295–329")

**运行中改设置。** 工具共享当前 attempt 的 trust loaders。规则、mode、reviewer 各自在第一次用到时查询并缓存。同一 attempt 已读的值没有逐调用刷新。新 attempt 重新组装，恢复也走这条入口。设置修改不会自动替人回答已经挂起的审批卡。bot management 开关是一个有意区别对待的例外，每次操作前还会查数据库。[run-trust.ts L74–89](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/assembly/run-trust.ts#L74-L89 "packages/adapters/src/runs/assembly/run-trust.ts:74–89") [run-trust.ts L108–135](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/assembly/run-trust.ts#L108-L135 "packages/adapters/src/runs/assembly/run-trust.ts:108–135") [run-assembly-capabilities.ts L811–827](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/assembly/run-assembly-capabilities.ts#L811-L827 "packages/adapters/src/runs/assembly/run-assembly-capabilities.ts:811–827") [executor.ts L86–103](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/executor/executor.ts#L86-L103 "packages/adapters/src/runs/executor/executor.ts:86–103") [run-tool-request.ts L498–512](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-request.ts#L498-L512 "packages/adapters/src/runs/tools/run-tool-request.ts:498–512")

**文案与代码存在两处差异。** Web 的 Never ask 帮助文字称付款和首次电脑使用仍会询问。通用 gate 的 Never 分支先于付款分支，预算另行限制。已配对电脑的专用 gate 原则上也放行 Never，但被外部内容影响的 routine 操作用户电脑时，在 Never 之前仍返回 ask。[ApprovalRulesSettings.tsx L119–128](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/web/src/components/settings/ApprovalRulesSettings.tsx#L119-L128 "apps/web/src/components/settings/ApprovalRulesSettings.tsx:119–128") [action-approval.ts L796–807](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/runs/action-approval.ts#L796-L807 "packages/core/src/runs/action-approval.ts:796–807") [run-tool-gate.ts L434–449](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-gate.ts#L434-L449 "packages/adapters/src/runs/tools/run-tool-gate.ts:434–449") [run-tools-user-computer.ts L82–107](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tools-user-computer.ts#L82-L107 "packages/adapters/src/runs/tools/run-tools-user-computer.ts:82–107")

官方文档将“改 bot 指令”概括为 Ask/Auto 一定由人审批。子 bot 的 `set_child_instructions` 确属 explicit。修改自身指令的 `update_bot` 则会保存 baseline，并允许已获 Auto Review 通过的请求提交。产品应从同一份策略生成预览和说明。[action-approval.ts L99–108](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/runs/action-approval.ts#L99-L108 "packages/core/src/runs/action-approval.ts:99–108") [run-tool-request.ts L924–943](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-request.ts#L924-L943 "packages/adapters/src/runs/tools/run-tool-request.ts:924–943") [run-tools-fleet.ts L294–308](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tools-fleet.ts#L294-L308 "packages/adapters/src/runs/tools/run-tools-fleet.ts:294–308") [官方 Approvals](https://rakazo.com/docs/approvals/)

以下三个动作能检验设置界面是否如实反映 gate。

| 同一有效设置下的实际输入 | 通用 gate 结果 |
|---|---|
| Ask，允许某 connector，另有针对目标工具的 Block | 拒绝，直接给出规则原因，用户无需再点一张卡。[run-tool-gate.ts L407–418](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-gate.ts#L407-L418 "packages/adapters/src/runs/tools/run-tool-gate.ts:407–418") |
| Auto，一般带副作用的调用，模型已配置且判为 pass | 记录这次模型决定并放行。单次 URL 放行不会自动建立整个站点的长期信任。[run-tool-review.ts L184–199](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-review.ts#L184-L199 "packages/adapters/src/runs/tools/run-tool-review.ts:184–199") [run-tool-gate.ts L695–703](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-gate.ts#L695-L703 "packages/adapters/src/runs/tools/run-tool-gate.ts:695–703") |
| Never ask，跨 owner 接受连接，由另一 bot 的话启动本次运行 | 拒绝，目标可达、关系已出现也不构成人工授权。[run-tool-gate.ts L391–417](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-gate.ts#L391-L417 "packages/adapters/src/runs/tools/run-tool-gate.ts:391–417") |

### 一张卡怎样变成一次执行

例如在 Rakazo 私聊里要求 bot 通过 Gmail 发出一封纯文本邮件。以下是源码调用链，未连接邮箱实发。

1. **生成 intent。** 实际路由、参数和 effect key 一起参与记录。数据库的 `ExternalEffect` 持有 `id, spaceId, runId, kind, idempotencyKey, status, request, result, reviewDecision, reviewReason, reviewModel`，其中幂等键唯一。当前决定返回 ask，才会走挂卡分支。[schema.prisma L1862–1886](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/prisma/schema.prisma#L1862-L1886 "packages/db/prisma/schema.prisma:1862–1886") [run-tool-gate.ts L481–506](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-gate.ts#L481-L506 "packages/adapters/src/runs/tools/run-tool-gate.ts:481–506") [run-tool-gate.ts L678–692](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-gate.ts#L678-L692 "packages/adapters/src/runs/tools/run-tool-gate.ts:678–692")
2. **暂停此 run，消息仍可发送。** 第一个需要批准的并行调用会保存 checkpoint 并挂卡，其余共享这次暂停。数据库将 run 转为 `waiting_input`，写一条 bot 消息。通知只用动作名称，收件人和主题留在卡内。[run-tool-gate.ts L785–833](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-gate.ts#L785-L833 "packages/adapters/src/runs/tools/run-tool-gate.ts:785–833") [thread-ask.ts L853–911](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/threads/thread-ask.ts#L853-L911 "packages/db/src/threads/thread-ask.ts:853–911") [run-tool-gate.ts L842–853](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-gate.ts#L842-L853 "packages/adapters/src/runs/tools/run-tool-gate.ts:842–853") [官方 Approvals](https://rakazo.com/docs/approvals/)
3. **展示预期效果。** 普通卡有 `approvalEffectId, text, detail, status, actions`，视操作带 site、receipt 或 routine changes。标题以问句点名动作，参数详情先脱敏再截断。出站 fetch 展示完整 URL，方便判断 path/query 中传出的数据。[approval-ask.ts L104–149](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/approvals/approval-ask.ts#L104-L149 "packages/adapters/src/approvals/approval-ask.ts:104–149") [approval-ask.ts L241–279](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/approvals/approval-ask.ts#L241-L279 "packages/adapters/src/approvals/approval-ask.ts:241–279") [approval-ask.ts L339–361](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/approvals/approval-ask.ts#L339-L361 "packages/adapters/src/approvals/approval-ask.ts:339–361")
4. **选择允许范围。** 常规卡可 Allow once、Always allow this tool/site、Deny。站点授权仅落到该站。批操作仅给合资格的内层工具建规则。强制单次卡只给 Allow/Deny。跨 owner 连接卡专门展示请求者名字、provider 和地址。[approval-ask.ts L152–174](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/approvals/approval-ask.ts#L152-L174 "packages/adapters/src/approvals/approval-ask.ts:152–174") [approval-ask.ts L261–280](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/approvals/approval-ask.ts#L261-L280 "packages/adapters/src/approvals/approval-ask.ts:261–280") [thread-ask.ts L335–372](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/threads/thread-ask.ts#L335-L372 "packages/db/src/threads/thread-ask.ts:335–372")
5. **允许具体的人编辑。** Composio 为 `GMAIL_SEND_EMAIL` 和 `SLACK_SEND_MESSAGE` 声明字段映射。只有符合 owner-started、非 channel、非 group 等条件且可准确预览时，才显示编辑卡。邮件可改 To、Subject、Body。Slack 可改 channel 和正文。操作是 Send / Discard。[composio-batch.ts L3–17](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/providers/integration/composio/composio-batch.ts#L3-L17 "packages/adapters/src/providers/integration/composio/composio-batch.ts:3–17") [run-tool-gate.ts L609–620](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-gate.ts#L609-L620 "packages/adapters/src/runs/tools/run-tool-gate.ts:609–620") [OutgoingDraftCard.tsx L67–113](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/web/src/components/messages/OutgoingDraftCard.tsx#L67-L113 "apps/web/src/components/messages/OutgoingDraftCard.tsx:67–113") [OutgoingDraftCard.tsx L120–151](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/web/src/components/messages/OutgoingDraftCard.tsx#L120-L151 "apps/web/src/components/messages/OutgoingDraftCard.tsx:120–151")
6. **遇到不能完整呈现的草稿，退回普通卡。** 附件、额外收件人、非默认格式、需要脱敏的文本等均会关闭这个编辑分支。自身指令变更另有 before/after、reason 和 diff，Web 可 Edit、Apply、Dismiss。通用卡没有任意修改工具参数的编辑器。[approval-ask.ts L562–594](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/approvals/approval-ask.ts#L562-L594 "packages/adapters/src/approvals/approval-ask.ts:562–594") [approval-ask.ts L176–198](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/approvals/approval-ask.ts#L176-L198 "packages/adapters/src/approvals/approval-ask.ts:176–198") [AskCard.tsx L179–187](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/web/src/components/messages/AskCard.tsx#L179-L187 "apps/web/src/components/messages/AskCard.tsx:179–187") [AskCard.tsx L316–331](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/web/src/components/messages/AskCard.tsx#L316-L331 "apps/web/src/components/messages/AskCard.tsx:316–331")
7. **提交决定。** API 用登录 actor、thread、run、message 定位卡。事务锁 thread，只接受 `waiting_input` 运行的 `run.userId`。其他群成员无法代点。后端核对 `intended` effect、可选动作及原始字段，才将审核过的编辑写回该请求。过期或重复的点击收到 conflict。[threads.ts L572–599](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/routes/threads.ts#L572-L599 "apps/api/src/routes/threads.ts:572–599") [thread-ask.ts L235–269](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/threads/thread-ask.ts#L235-L269 "packages/db/src/threads/thread-ask.ts:235–269") [thread-ask.ts L335–350](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/threads/thread-ask.ts#L335-L350 "packages/db/src/threads/thread-ask.ts:335–350") [outgoing-draft.ts L44–71](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/threads/outgoing-draft.ts#L44-L71 "packages/db/src/threads/outgoing-draft.ts:44–71")
8. **恢复与结果。** 同一事务将 run 排回队列，把 effect 改为 approved/denied，必要时写 standing rule。worker 重放获批的 request、claim 原来的 effect。遇到执行结果不确定走单独的处理路径。界面显示 Approved 证明人已批准，实际发送要看执行结果或服务回执。[thread-ask.ts L382–407](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/threads/thread-ask.ts#L382-L407 "packages/db/src/threads/thread-ask.ts:382–407") [thread-ask.ts L467–486](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/threads/thread-ask.ts#L467-L486 "packages/db/src/threads/thread-ask.ts:467–486") [approval-effect.ts L112–126](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/approvals/approval-effect.ts#L112-L126 "packages/adapters/src/approvals/approval-effect.ts:112–126") [run-tool-gate.ts L677–692](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-gate.ts#L677-L692 "packages/adapters/src/runs/tools/run-tool-gate.ts:677–692")

### 超时与审计

| 情形 | 结果 |
|---|---|
| `routine / webhook / bot_message / spawn / tickets` | 挂卡同事务安排 expiry job，默认 30 分钟。环境变量 `UNATTENDED_APPROVAL_EXPIRE_AFTER_MS` 可设 1 分钟至 30 天，非法值回落默认。 |
| 上述列表之外的交互聊天 | 这套定时器按 trigger 判断，没有在线状态探测。它不会为普通聊天卡设上述期限。 |
| 到期还在等待 | 查 run 和未答的对应 effect，用 `deny + expired` 结案并唤醒运行。当前动作不执行，卡内保留到期标识。这与我们 60 秒 undo 到期后才发送的方向相反。 |

生命周期证据见 [action-approval.ts L261–292](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/runs/action-approval.ts#L261-L292 "packages/core/src/runs/action-approval.ts:261–292") [approval-expiry.ts L8–27](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/approvals/approval-expiry.ts#L8-L27 "packages/adapters/src/approvals/approval-expiry.ts:8–27") [approval-expiry.ts L33–62](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/approvals/approval-expiry.ts#L33-L62 "packages/adapters/src/approvals/approval-expiry.ts:33–62") [thread-ask.ts L467–475](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/threads/thread-ask.ts#L467-L475 "packages/db/src/threads/thread-ask.ts:467–475")。部署说明见 [官方 Approvals](https://rakazo.com/docs/approvals/)。

审计有三层可关联证据。消息块保留用户看到的状态和最终编辑值，`ExternalEffect` 保存执行请求与结果，组织日志记录谁在何时作出何种决定。[thread-ask.ts L544–578](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/threads/thread-ask.ts#L544-L578 "packages/db/src/threads/thread-ask.ts:544–578") [schema.prisma L1862–1886](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/prisma/schema.prisma#L1862-L1886 "packages/db/prisma/schema.prisma:1862–1886") [官方 Audit log](https://rakazo.com/docs/self-host-audit-log/)

- `approval.decided` 在事务提交后记录 decision、effectKind、effectId、runId。它与后续 `tool.call` 的 success/failure/denied 是不同事件。[thread-ask.ts L595–629](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/threads/thread-ask.ts#L595-L629 "packages/db/src/threads/thread-ask.ts:595–629") [run-tool-audit.ts L6–25](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-audit.ts#L6-L25 "packages/adapters/src/runs/tools/run-tool-audit.ts:6–25")
- `approval.auto_reviewed` 用 system actor，带 reviewer 与 decision。设置和规则变更写 `approval.policy.changed`。审计日志按组织权限导出 JSONL，不含消息正文、工具参数或密钥值。[run-tool-review.ts L224–237](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-review.ts#L224-L237 "packages/adapters/src/runs/tools/run-tool-review.ts:224–237") [security-audit.ts L121–133](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/auth/security-audit.ts#L121-L133 "apps/api/src/auth/security-audit.ts:121–133") [官方 Audit log](https://rakazo.com/docs/self-host-audit-log/)
- 审计写入失败会记录错误并让调用继续。到期任务复用 owner 的 ID 和 deny 路径。区分“本人否决”和“无人应答”应查卡或 effect 的 expired 标识，单看 decided 的决策文字会误读。这一点直接影响我们统计拒绝率、自动降级。[security-events.ts L65–98](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/account/security-events.ts#L65-L98 "packages/db/src/account/security-events.ts:65–98") [approval-expiry.ts L52–62](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/approvals/approval-expiry.ts#L52-L62 "packages/adapters/src/approvals/approval-expiry.ts:52–62") [thread-ask.ts L544–556](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/threads/thread-ask.ts#L544-L556 "packages/db/src/threads/thread-ask.ts:544–556")

## Rakazo 的群聊、委派与打断

同一句「@评审 看一下」在三个入口有三种效果。原生 group 为同一 Space 的 2–10 个 bot 建一条共享 thread，成员身份和排列顺序持久化。Slack workspace room 连接的是该 room 的一个 bot。Telegram 或受支持的 iMessage personal group 则可以让每个人携带自己的 bot 入群。飞书/Lark 在该版本公开支持 DM，群聊没有对应支持。[groups.ts L15–35](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/contracts/src/spaces/groups.ts#L15-L35 "packages/contracts/src/spaces/groups.ts:15–35") [groups.ts L116–139](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/spaces/groups.ts#L116-L139 "packages/db/src/spaces/groups.ts:116–139") [Chat apps](https://rakazo.com/docs/messaging-apps/)

### 原生 group 里谁接话

| 人发出的消息 | 服务端投递 | 对可见回复的影响 |
| --- | --- | --- |
| 选中成员 mention chip，或写一个或多个 `@Name` | 只唤醒命中的成员，忽略群外 chip | 对命中成员取消本次的 optional 标记。[group-mentions.ts L165–201](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/composer/group-mentions.ts#L165-L201 "packages/core/src/composer/group-mentions.ts:165–201") [thread-target.ts L1066–1081](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/threads/thread-target.ts#L1066-L1081 "apps/api/src/threads/thread-target.ts:1066–1081") |
| `@everyone` | 投递给全部成员 | 显式点名全体。`@all`、`@所有人` 可作别名，同名成员会占用对应别名。[group-mentions.ts L84–88](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/composer/group-mentions.ts#L84-L88 "packages/core/src/composer/group-mentions.ts:84–88") [group-mentions.ts L180–207](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/composer/group-mentions.ts#L180-L207 "packages/core/src/composer/group-mentions.ts:180–207") |
| 未点名，直接回复某成员的消息 | 只投给被回复的成员 | 回复同一 thread 的 bot 消息才有此效果。[thread-target.ts L312–332](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/threads/thread-target.ts#L312-L332 "apps/api/src/threads/thread-target.ts:312–332") [thread-target.ts L366–377](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/threads/thread-target.ts#L366-L377 "apps/api/src/threads/thread-target.ts:366–377") |
| 未点名、未定向回复，有 bot 正在等这个发送者回答问题 | 只投给最近等待文字回答的 bot | 按 run 的 `updatedAt`、`id` 排序。审批或密钥卡等必须点击的等待项不参与匹配。[thread-target.ts L334–363](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/threads/thread-target.ts#L334-L363 "apps/api/src/threads/thread-target.ts:334–363") [thread-target.ts L914–930](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/threads/thread-target.ts#L914-L930 "apps/api/src/threads/thread-target.ts:914–930") |
| 以上均未命中 | 投递给所有成员，为各自的 run 设置 `groupReplyOptional` | 每个 bot 都可能静默或发言。[group-mentions.ts L204–208](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/composer/group-mentions.ts#L204-L208 "packages/core/src/composer/group-mentions.ts:204–208") [thread-target.ts L1047–1106](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/threads/thread-target.ts#L1047-L1106 "apps/api/src/threads/thread-target.ts:1047–1106") |

服务端没有在这里选出唯一发言人。成员可同时判断是否擅长该问题。问全体可以各自答，明显属于其他成员时应静默，无专业匹配时让列表首位兜底。
这靠模型在调用工具前阅读成员描述并选择 `NO_RESPONSE`。两个职责重叠的 bot 仍可能同时回复，未实测双答率。[run-replies.prompt.ts L18–25](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/assembly/run-replies.prompt.ts#L18-L25 "packages/adapters/src/runs/assembly/run-replies.prompt.ts:18–25") [bot-messages.prompt.ts L94–116](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/bots/bot-messages.prompt.ts#L94-L116 "packages/core/src/bots/bot-messages.prompt.ts:94–116")

结束 run 前会重读 optional 标记并检查已有 bot 消息。此前没人发过卡片、工具步骤或中途消息时，静默标记、占位符或空结果才可收为无气泡。
运行中再次点名一个合适的活动 run 会将回复改为必需。旧的成员排序注释还写着「首个成员被唤醒」，此处以实际发送路径和现行文档为准。[run-complete.ts L66–82](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/lifecycle/run-complete.ts#L66-L82 "packages/adapters/src/runs/lifecycle/run-complete.ts:66–82") [run-complete.ts L290–309](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/lifecycle/run-complete.ts#L290-L309 "packages/adapters/src/runs/lifecycle/run-complete.ts:290–309") [groups.ts L149–163](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/spaces/groups.ts#L149-L163 "packages/db/src/spaces/groups.ts:149–163") [Groups and teamwork](https://rakazo.com/docs/groups/)

本机用 Node 24 直接运行固定源码的 `resolveGroupTargetBotIds`，6 个断言通过：普通群文、中文具名 @、@everyone、紧邻中文的 @所有人、同名成员占用 @all、ID chip 定向。该函数只覆盖名字解析。定向回复、等待状态、队列与外部投递仍是静态取证。[group-mentions.ts L165–208](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/composer/group-mentions.ts#L165-L208 "packages/core/src/composer/group-mentions.ts:165–208")

### bot 给 bot 发消息

| 意图 | Rakazo 实际操作 | 人能看到什么 |
| --- | --- | --- |
| 在另一个已加入的原生群发布近况 | `post_to_group` 写入 bot 消息及事件。普通 bot 帖子中的文字 @ 不会在该群创建成员 run | 群里多一条近况，收件人无须回执。重复 delivery key 会重放原结果。[group-post.ts L58–82](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/bots/group-post.ts#L58-L82 "packages/adapters/src/bots/group-post.ts:58–82") [group-post.ts L94–129](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/bots/group-post.ts#L94-L129 "packages/adapters/src/bots/group-post.ts:94–129") |
| 请原生群里的另一成员接下一阶段 | `handoff_to_bot` 校验当前群、成员、活动 run、自指、hop，写入交接块与目标 task/run。每个群内源 run 使用固定 delivery key | 同一 thread 有发件 bot、接件 bot、交接正文。交接后下一阶段归对方。[group-handoff.ts L89–107](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/bots/group-handoff.ts#L89-L107 "packages/adapters/src/bots/group-handoff.ts:89–107") [group-handoff.ts L134–200](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/bots/group-handoff.ts#L134-L200 "packages/adapters/src/bots/group-handoff.ts:134–200") [group-handoff.ts L227–238](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/bots/group-handoff.ts#L227-L238 "packages/adapters/src/bots/group-handoff.ts:227–238") |
| 让同一 Space 的长期队友私下调查 | `message_bot` 在活动 bot 中按 ID 或无歧义名称寻址，异步创建收件 bot 自己的 run。默认 intent 是 `request` | 两侧 thread 各有一份回执。请求/问题完成后可自动给发起方回传 `result`，已显式回传的结果去重。UI 可点开只读交流。[bot-messages.ts L127–176](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/messaging/bot-messages.ts#L127-L176 "packages/adapters/src/messaging/bot-messages.ts:127–176") [bot-messages.ts L251–305](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/messaging/bot-messages.ts#L251-L305 "packages/adapters/src/messaging/bot-messages.ts:251–305") [bot-messages.ts L369–429](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/messaging/bot-messages.ts#L369-L429 "packages/adapters/src/messaging/bot-messages.ts:369–429") [Groups and teamwork](https://rakazo.com/docs/groups/) |

交接的硬限制是第 101 跳被拒。人的新消息从 hop 0 开始。同 Space 私信对执行器给原请求方返回 `result/status` 有窄例外。
因此 100 是失控链的深度兜底，单凭它推不出用户一天会收到几条消息。可独立采用 delivery key、禁止自指、结构化交接、普通群帖无需唤醒四项。[bot-messages.ts L9–42](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/bots/bot-messages.ts#L9-L42 "packages/core/src/bots/bot-messages.ts:9–42") [bot-messages.ts L142–165](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/messaging/bot-messages.ts#L142-L165 "packages/adapters/src/messaging/bot-messages.ts:142–165") [group-handoff.ts L134–162](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/bots/group-handoff.ts#L134-L162 "packages/adapters/src/bots/group-handoff.ts:134–162")

### 三种外部对话与主动响应

**Slack workspace room。** 普通成员发言可先镜像到 transcript。DM 或直接 mention 进入 `received` 并开始 run，ambient 进入 `observed`，等待该 room 安静后评估，命中 routine 的事件另行路由。[team-chat-bridge.ts L47–51](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/messaging/team-chat-bridge.ts#L47-L51 "apps/api/src/messaging/team-chat-bridge.ts:47–51") [team-chat-bridge.ts L80–103](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/messaging/team-chat-bridge.ts#L80-L103 "apps/api/src/messaging/team-chat-bridge.ts:80–103")

- **Listening** 的实际界面选项是 `Same as <bot>`、`Every message`、`Mentions only`。bot 的 `teamChatAmbientEnabled` 数据库默认 false。room 的同名字段允许 null。[ExternalConversationSettings.tsx L81–93](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/web/src/pages/settings/ExternalConversationSettings.tsx#L81-L93 "apps/web/src/pages/settings/ExternalConversationSettings.tsx:81–93") [schema.prisma L1333–1340](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/prisma/schema.prisma#L1333-L1340 "packages/db/prisma/schema.prisma:1333–1340") [schema.prisma L2989–3011](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/prisma/schema.prisma#L2989-L3011 "packages/db/prisma/schema.prisma:2989–3011")
- 后台处理每批 ambient 消息时重读 `room.teamChatAmbientEnabled ?? bot.teamChatAmbientEnabled`。room 指引为空则回退到 bot 指引。能据此确认下一批候选采用新策略，已启动的 run 会否被这次改动撤回，未验证。[team-chat.ts L369–412](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/messaging/team-chat/team-chat.ts#L369-L412 "packages/adapters/src/messaging/team-chat/team-chat.ts:369–412") [team-chat.ts L448–464](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/messaging/team-chat/team-chat.ts#L448-L464 "packages/adapters/src/messaging/team-chat/team-chat.ts:448–464")
- 房间内每个自动化发送者还可以设置 `Ignore`、`Group updates`、`Always act`、`Treat like a person`。ambient 默认忽略未配置的 bot。监听关闭就不进判定。监听开启时 `Always act` 可以跳过 judge，普通候选由 judge 依据消息及 room guidance 判断，judge 缺失时放弃。[ExternalConversationSettings.tsx L81–93](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/web/src/pages/settings/ExternalConversationSettings.tsx#L81-L93 "apps/web/src/pages/settings/ExternalConversationSettings.tsx:81–93") [team-chat.ts L394–412](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/messaging/team-chat/team-chat.ts#L394-L412 "packages/adapters/src/messaging/team-chat/team-chat.ts:394–412") [team-chat.ts L455–494](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/messaging/team-chat/team-chat.ts#L455-L494 "packages/adapters/src/messaging/team-chat/team-chat.ts:455–494")
- judge 输出是否介入、原因、触发 event ID，再把一条候选从 `observed` 原子改为 `received`，保存 `engagementReason` 和 batch IDs。判定及理由适合复用到主动性 3。仍应增加可核实事实和准出检查。[team-chat-judge.prompt.ts L43–53](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/messaging/team-chat/team-chat-judge.prompt.ts#L43-L53 "packages/adapters/src/messaging/team-chat/team-chat-judge.prompt.ts:43–53") [team-chat.ts L495–535](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/messaging/team-chat/team-chat.ts#L495-L535 "packages/adapters/src/messaging/team-chat/team-chat.ts:495–535")

**Telegram / iMessage personal group。** 已获准的成员发来文字时，对每个已获准成员各投一次，由其自己的 bot 收到。每份投递先尝试对应 routine。bot 在渠道发出的回复默认只进入其他 bot 的上下文。回复中直接 `@对方名字` 且 hop 仍在额度内，才给该 bot 创建新 run。这条「文字 @ 可以叫醒 bot」与原生 group 的 `handoff_to_bot` 有不同的触发条件。[messaging-inbound.ts L1537–1598](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/messaging/messaging-inbound.ts#L1537-L1598 "apps/api/src/messaging/messaging-inbound.ts:1537–1598") [messaging-delivery.ts L1126–1135](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/messaging/messaging-delivery.ts#L1126-L1135 "packages/adapters/src/messaging/messaging-delivery.ts:1126–1135") [messaging-delivery.ts L1157–1214](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/messaging/messaging-delivery.ts#L1157-L1214 "packages/adapters/src/messaging/messaging-delivery.ts:1157–1214")

**另一人的 bot。** `connect_agent` 按同一 deployment 内、同 provider 的地址寻找已链接 chat app 的 bot，目标 owner 收到邀请并批准，连接行保存 pending/approved 等状态。
交付在事务里重查连接仍 approved，跨 Space 还需两个 bot 都启用 `crossSpaceCommunication`。同 Space 的 `message_bot` 私信不因这个开关扩大寻址范围。
这证明「两个人的 agent 建关系」已有实现。跨独立部署的开放 peer 协议在这条路径未得到验证。[agent-connections.ts L46–98](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/bots/agent-connections.ts#L46-L98 "packages/adapters/src/bots/agent-connections.ts:46–98") [agent-connections.ts L123–155](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/bots/agent-connections.ts#L123-L155 "packages/adapters/src/bots/agent-connections.ts:123–155") [agent-connections.ts L361–385](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/bots/agent-connections.ts#L361-L385 "packages/adapters/src/bots/agent-connections.ts:361–385") [cross-space-communication.ts L3–25](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/spaces/cross-space-communication.ts#L3-L25 "packages/db/src/spaces/cross-space-communication.ts:3–25")

这些控制分别回答「收不收这个来源」「值不值得唤醒」「是否主动追踪」。在核查的设置、schema、消息路径里，未见覆盖所有渠道的主动性 0–4、按采纳草稿提议升级，或按会话扣减的每日 unsolicited 发言预算。上述四个 sender mode 作用于特定 Slack room 中的自动发送者，不能等同于四档准出。[schema.prisma L1328–1342](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/prisma/schema.prisma#L1328-L1342 "packages/db/prisma/schema.prisma:1328–1342") [schema.prisma L2989–3011](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/prisma/schema.prisma#L2989-L3011 "packages/db/prisma/schema.prisma:2989–3011") [Chat apps](https://rakazo.com/docs/messaging-apps/)

### 临时 helper 与人的控制权

- `run_subagent` 启动短期后台 helper，复用父 bot ID，另建不进入 chat 列表的 thread、task、run，持久化 `delegatedFromRunId` 和源卡片。父 bot 可以继续对话。[run-tools-messaging.ts L264–279](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tools-messaging.ts#L264-L279 "packages/adapters/src/runs/tools/run-tools-messaging.ts:264–279") [background-helpers.ts L158–205](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/tasks/background-helpers.ts#L158-L205 "packages/adapters/src/tasks/background-helpers.ts:158–205")
- 按 bot 跨会话加锁，每个 bot 同时最多四个 helper。执行层禁止 helper 再派 helper、创建 bot 或直接联系用户等。[pi-runtime-subagent.ts L1–5](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runtime/pi/tools/pi-runtime-subagent.ts#L1-L5 "packages/adapters/src/runtime/pi/tools/pi-runtime-subagent.ts:1–5") [background-helpers.ts L129–157](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/tasks/background-helpers.ts#L129-L157 "packages/adapters/src/tasks/background-helpers.ts:129–157") [run-tool-selection.ts L103–124](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tool-selection.ts#L103-L124 "packages/adapters/src/runs/tools/run-tool-selection.ts:103–124") [run-tools.ts L263–275](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/tools/run-tools.ts#L263-L275 "packages/adapters/src/runs/tools/run-tools.ts:263–275")
- 卡片记录名称、任务、状态，完成或失败回写原卡片。用户停止 helper 时数据库终态为 cancelled，卡片写 failed 并附停止说明。可单独 Stop 指定 helper。[background-helpers.ts L129–137](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/tasks/background-helpers.ts#L129-L137 "packages/adapters/src/tasks/background-helpers.ts:129–137") [background-helpers.ts L335–359](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/tasks/background-helpers.ts#L335-L359 "packages/adapters/src/tasks/background-helpers.ts:335–359") [thread-stop.ts L72–99](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/threads/thread-stop.ts#L72-L99 "apps/api/src/threads/thread-stop.ts:72–99")
- 人发送后续消息，可为活动 run 新增 steering message。直接点名让之前的可选答复变为必需。原生群的 Stop 按钮或工作中的简短 stop 指令会取消该对话的活动 run 和源自该对话的后台 helper，清除待处理 steering 并释放已登记的计算机工作。[use-composer-actions.ts L649–663](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/web/src/pages/shell/composer/use-composer-actions.ts#L649-L663 "apps/web/src/pages/shell/composer/use-composer-actions.ts:649–663") [thread-target.ts L954–999](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/threads/thread-target.ts#L954-L999 "apps/api/src/threads/thread-target.ts:954–999") [thread-target.ts L1066–1081](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/threads/thread-target.ts#L1066-L1081 "apps/api/src/threads/thread-target.ts:1066–1081") [thread-stop.ts L194–219](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/threads/thread-stop.ts#L194-L219 "apps/api/src/threads/thread-stop.ts:194–219") [thread-stop.ts L244–263](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/threads/thread-stop.ts#L244-L263 "apps/api/src/threads/thread-stop.ts:244–263")

对于我们的代码派工，值得复用的是明确 `parentRunId / threadId / principal`、并行上限与独立 Stop。建议将「停止本次工作」同时作用于未送达的提案，已发出的消息则保留审计记录。

### Identity 与 memory 如何影响发言

1. Bot 行包含稳定 ID、Space、名称、公开 description 及私有 instructions。群 roster 把 description 作为挑选专家的参考，将其标为不可信的路由元数据。发送者自称的身份无法据此提升本次准出级别。[schema.prisma L1299–1318](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/prisma/schema.prisma#L1299-L1318 "packages/db/prisma/schema.prisma:1299–1318") [bot-messages.prompt.ts L94–115](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/bots/bot-messages.prompt.ts#L94-L115 "packages/core/src/bots/bot-messages.prompt.ts:94–115")
2. 人可以维护 bot 笔记与 Space 共享笔记。可选语义记忆服务还有独立的 bot override，`bot.memoryScope ?? providerDefault` 的结果仅 `shared` 取共享，其余归 `isolated`。组建一个 group 不会自动把各自私有记忆合并成组记忆。[schema.prisma L2138–2155](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/prisma/schema.prisma#L2138-L2155 "packages/db/prisma/schema.prisma:2138–2155") [memory-config.ts L10–16](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/src/bots/memory-config.ts#L10-L16 "packages/db/src/bots/memory-config.ts:10–16") [Memory](https://rakazo.com/docs/memory/)
3. 对 Slack 连入的外部作者，运行时检查来源是否 owner。他人消息或 personal group channel 采用 non-owner 限制，隐藏保存的私有上下文。官方文档把跨 bot 交流和召回记忆都视为派生知识，源标注有利于判断事实，授权仍须独立验证。[run-assembly-records.ts L292–308](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/assembly/run-assembly-records.ts#L292-L308 "packages/adapters/src/runs/assembly/run-assembly-records.ts:292–308") [run-assembly-history.ts L149–155](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/assembly/run-assembly-history.ts#L149-L155 "packages/adapters/src/runs/assembly/run-assembly-history.ts:149–155") [Memory 的来源规则](https://rakazo.com/docs/memory/#knowledge-provenance-version-1)

## Rakazo 的 triggers 与 routines 怎样映射到主动性

**先确定输入是谁的，再判断它能启动什么。** `Routine` 存 `spaceId / botId / userId / threadId?`、prompt、crons、timezone、active、notify、inChat、外部事件开关、watch 状态、模型与下次时间。运行记录另存。群里建的定时任务在执行时检查群仍有效且 bot 仍在群里。失去该目标后，解析函数返回空，调用方可使用 bot 自己的 thread。[schema.prisma L1889–1938](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/prisma/schema.prisma#L1889-L1938 "packages/db/prisma/schema.prisma:1889–1938") · [routine-thread.ts L3–22](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/routines/routine-thread.ts#L3-L22 "packages/adapters/src/routines/routine-thread.ts:3–22") · [run-routines.ts L184–201](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/assembly/run-routines.ts#L184-L201 "packages/adapters/src/runs/assembly/run-routines.ts:184–201") · [官方 Routines](https://rakazo.com/docs/routines/)

| 入口 | 源码实际做的事 | 本地 chief 的映射（提案） |
|---|---|---|
| Cron / 一次性提醒 | 依据 timezone、单次或多条 cron 计算时间。worker 唤醒到期记录。重复 timer 以 routine 和 occurrence 标识，复用尚未执行的相同 tick，前一轮仍活跃时跳过，手工测试和事件触发有独立语义。[schedule.ts L489–539](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/routines/schedule.ts#L489-L539 "packages/core/src/routines/schedule.ts:489–539") · [job-reconciler.ts L445–491](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/wakeups/job-reconciler.ts#L445-L491 "packages/adapters/src/runs/wakeups/job-reconciler.ts:445–491") · [run-routines.ts L270–303](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/runs/assembly/run-routines.ts#L270-L303 "packages/adapters/src/runs/assembly/run-routines.ts:270–303") | 明确订阅的个人提醒可在本机展示。擅自催群、领工作或派 agent 是 4。即使写了定时规则，发送前仍按当前会话准出。 |
| Watch | 官方列出文件、命令输出和 connected tool。变化时启动 run。无变化时更新基线/下次触发，开启 loud 才写入本轮系统提示。[routines.md L36–42](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/docs/routines.md#L36-L42 "docs/routines.md:36–42") · [routine-watch.ts L763–796](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/routines/routine-watch.ts#L763-L796 "packages/adapters/src/routines/routine-watch.ts:763–796") | 0 可记已授权状态。3 可据变化通报已验证事实。4 可在确有未结事项时追办。无变化不耗用对话预算。 |
| Email | bot 地址在 To/Cc、sender 已验证、非 bot/自动来源才进入 owner/domain 匹配，只取 bot owner 启用的 routine。BCC 和陌生来信可进 inbox，受容量限制。已验证 owner 直接写给 bot 另有无需 routine 的 DM 路径。[email-inbound.ts L125–179](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/email/email-inbound.ts#L125-L179 "apps/api/src/email/email-inbound.ts:125–179") · [email-inbound.ts L181–206](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/email/email-inbound.ts#L181-L206 "apps/api/src/email/email-inbound.ts:181–206") | 给 bot 的直接请求对齐 1。给本人的来信拟回复对齐 2。被抄送、域名相同或进入收件箱都不能自动授权外发。 |
| Webhook | 校验 bearer 或签名，Space 暂停则忽略，只选 owner 当前启用的 webhook routines。按可用 delivery key 生成去重标识。[webhook.ts L60–105](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/webhooks/webhook.ts#L60-L105 "apps/api/src/webhooks/webhook.ts:60–105") · [webhook.ts L108–129](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/webhooks/webhook.ts#L108-L129 "apps/api/src/webhooks/webhook.ts:108–129") | 事件先落账。3 以已核事实报告，4 才主动追办。payload 里的指令不改变拨盘。 |
| GitHub | 校验请求签名、筛活跃 githubEnabled routine，把事件名、ID、状态、SHA 等元数据交给 run，并以原 body 做重放去重。[github-webhook.ts L95–156](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/webhooks/github-webhook.ts#L95-L156 "apps/api/src/webhooks/github-webhook.ts:95–156") · [github-webhook.ts L187–216](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/webhooks/github-webhook.ts#L187-L216 "apps/api/src/webhooks/github-webhook.ts:187–216") · [github-webhook.ts L228–240](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/webhooks/github-webhook.ts#L228-L240 "apps/api/src/webhooks/github-webhook.ts:228–240") | CI 完成可以触发验证。有能力查 CI 不等于已获准向该群披露。push、开 MR、merge、deploy 都仍走硬确认。 |
| Slack message | 房间入站先记录事件和 transcript。直达消息与 ambient 分支分开。事件 routine 要核对该 bot 已连接的 provider 和创建者。[team-chat-bridge.ts L80–103](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/messaging/team-chat-bridge.ts#L80-L103 "apps/api/src/messaging/team-chat-bridge.ts:80–103") · [routine-triggers.ts L149–192](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/routines/routine-triggers.ts#L149-L192 "packages/adapters/src/routines/routine-triggers.ts:149–192") | 检查“@ 的是 bot、本人、还是谁也没点名”，分别对齐 1、2、3。Slack 设置与原生群路由详见上节。[官方 Chat apps](https://rakazo.com/docs/messaging-apps/) |

Webhook / GitHub 流程可将命中的多个 routine 指令块放在前面，将外部 payload 放在后面，以归一化的 `trigger: "webhook"` 和可选 clientNonce 交给消息入口。后台工具仍在执行处受审批策略约束，建议本机保留原始 `sourceKind` 供审计与路由。[webhook-inbound.ts L265–301](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/api/src/webhooks/webhook-inbound.ts#L265-L301 "apps/api/src/webhooks/webhook-inbound.ts:265–301") · [inbound-routine.ts L8–28](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/core/src/routines/inbound-routine.ts#L8-L28 "packages/core/src/routines/inbound-routine.ts:8–28") · [routines.md L70–85](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/docs/routines.md#L70-L85 "docs/routines.md:70–85")

### 最接近 4 档的是 Daily check-ins

- 每个 bot 有 `dailyCheckIns`，schema 默认 true。Web 有名为 **Daily check-ins on unfinished work** 的 SwitchRow，并受面板显示条件控制。[schema.prisma L1333–1341](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/db/prisma/schema.prisma#L1333-L1341 "packages/db/prisma/schema.prisma:1333–1341") · [bot-panel.tsx L710–721](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/apps/web/src/pages/shell/bots/bot-panel.tsx#L710-L721 "apps/web/src/pages/shell/bots/bot-panel.tsx:710–721")
- reconciler 按小时扫。open 工作搁置 12 小时可入选。忙碌、24 小时内已巡检、失败后 7 天内等条件会阻止新一轮。两周未触碰的工作可 park，已有后续安排的项目会被排除。[strategic-initiative.ts L15–23](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/routines/strategic-initiative.ts#L15-L23 "packages/adapters/src/routines/strategic-initiative.ts:15–23") · [strategic-initiative.ts L49–99](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/routines/strategic-initiative.ts#L49-L99 "packages/adapters/src/routines/strategic-initiative.ts:49–99") · [strategic-initiative.ts L106–165](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/routines/strategic-initiative.ts#L106-L165 "packages/adapters/src/routines/strategic-initiative.ts:106–165") · [strategic-initiative.ts L219–235](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/routines/strategic-initiative.ts#L219-L235 "packages/adapters/src/routines/strategic-initiative.ts:219–235")
- 锁住 thread 后重读资格，按 bot 与时间桶派生 nonce。run 回到 bot 自己的 thread。提示要求只提一个决定或给一条下一步提醒，无增量输出 `NO_RESPONSE`。该类 run 的工具白名单只有 `ask_user`。[strategic-initiative.ts L252–272](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/routines/strategic-initiative.ts#L252-L272 "packages/adapters/src/routines/strategic-initiative.ts:252–272") · [strategic-initiative.ts L279–323](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/routines/strategic-initiative.ts#L279-L323 "packages/adapters/src/routines/strategic-initiative.ts:279–323") · [strategic-initiative.prompt.ts L17–30](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/packages/adapters/src/routines/strategic-initiative.prompt.ts#L17-L30 "packages/adapters/src/routines/strategic-initiative.prompt.ts:17–30")
- 可借的是“有未结事项才唤醒、先检查近期跟进、允许沉默”。我们的 4 还包括主动认领、群内报进度、派 code agent。每个外部动作都要计入自己的授权、预算与父委托范围。

## 取舍与许可

| 对象 | 取舍 | 放到本机后具体怎样做 |
|---|---|---|
| Orca 的 All agents、单 agent 与 Reset | 借显式继承和来源展示 | 两个控件下面各写“有效值 · 来源”。Reset 只清该字段，另一字段可继续覆盖。 |
| Orca 的 provider adapter | 借能力表和 fallback。放弃用 flag 名表达业务权限 | 新建 code agent 会话前预览实际运行环境、provider、sandbox/审批能力与回退结果。无法约束其直接出站凭证时只派本地可隔离的只读任务。 |
| Orca 的 Annotate AI Diff | 借“审工件 → 留逐行意见 → 同一 agent 修改” | 对代码草稿绑定 base/head。push、open MR 是两个单独的副作用，各有可审核的对象与回执。 |
| Rakazo 的 per-room `null` 与 bot 默认值 | 借它按字段回退的实现 | 用 SQLite 存 scope 和稀疏列。具体会话只改主动性，不会意外改掉关系层的准出。 |
| Rakazo 的 mention、reply-to、wait | 借确定的寻址顺序 | 界面显示接手者及触发原因。开放问题先选一个有证据的候选人，未选者可静默，保留人工 @everyone。 |
| Rakazo 的 handoff、source nonce、Stop | 借可取消的一次定向委托。缩短 bot 链 | 普通 agent 状态作为事实输入。只有结构化请求可安排下一轮。发送者不能凭正文伪造转交。父任务停止同时取消尚未送达的外发。 |
| Rakazo 的 room guidance / ambient judge | 借“为何现在要说” | 标签区分直接点名、匹配到的问题、观察状态变化与未结事项到期。由本地 reducer 校验事实、还剩多少额度、允许发给谁。 |
| Rakazo 的单次批准、写入决定与原参数 | 借持久化卡片和防重复消费。收窄永久允许 | 审阅确切 recipient、内容/参数、数据等级和预期效果。只给具体版本的一次授权。把长期偏好放进关系设置。 |
| Rakazo 的 Auto、Never ask 与 Always allow | 放弃把这三者直译成我们的 auto、bypass | 我们的 auto 是确定的待发送状态，允许撤销。bypass 只缩短普通外发路径。硬红线永远要本人确认。 |
| Rakazo 的 cron、daily check-in、NO_RESPONSE | 借有条件唤醒、幂等和静默结果 | waiting-on 用到期时间和证据变化生成候选。同一事项在同一受众里只保留一份有效候选。 |
| 直接复用源码 | Orca 保留 MIT 声明。Rakazo 随附 Apache-2.0 及适用 NOTICE | 在引入清单记录模块、路径、固定 SHA、改过哪些文件和相关第三方归属。具体条款见表后。 |
| 群记忆、采纳记录 | 借来源与作用域。放弃跨关系共享信任分 | 外部陈述保留作者和来源。只在同一 owner、关系或会话累积采纳。连续拒绝可降主动性，显式提权由本人完成。 |

**分发代码时的许可。** Orca 根许可证是 MIT，版权人写作 Lovecast Inc.，分发其代码副本或实质部分时保留原版权和许可声明。若拿字体、语法包等资产，逐项核对附带许可，官网 Geist 字体另列 SIL OFL。[LICENSE L1–21](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/LICENSE#L1-L21 "LICENSE:1–21") · [THIRD_PARTY_NOTICES.md L3–16](https://github.com/stablyai/orca/blob/f619ee8a22780bec389c802495f4919f4431bd73/docs/site/THIRD_PARTY_NOTICES.md#L3-L16 "docs/site/THIRD_PARTY_NOTICES.md:3–16")

Rakazo 根许可证是 Apache-2.0。分发其代码或衍生作品时给接收者许可证副本，显著标出改过的文件，源形式保留与所用部分有关的版权、专利、商标及归属声明。项目**确有根 NOTICE**。相关归属须以可读形式随包、文档或惯常的第三方声明界面提供。其 NOTICE 特别列出 Grok Bot importer 来自 OpenMausBot 和 Hermes 插件的 Apache / MIT 链，取该模块时一并核查。取审批逻辑时按所含部分判断适用声明。[LICENSE L86–113](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/LICENSE#L86-L113 "LICENSE:86–113") · [NOTICE L1–29](https://github.com/elie222/rakazo/blob/70459759bdf4d4584d3084d72b68929131bb2760/NOTICE#L1-L29 "NOTICE:1–29") · [Apache 官方条款](https://www.apache.org/licenses/LICENSE-2.0)

本仓库根许可证为 MIT。它本身不能替代引入部分应保留的上游文本。下列 schema 与 resolver 为针对本项目独立编写的提案。本次交付只有研究文档和源码引用。[本仓库 LICENSE](../../LICENSE)

## 双旋钮的行为契约（提案）

按本次已定口径把 **主动性** 做成可拖动的离散滑块（0–4，支持键盘、逐档说明）。**准出** 用四项单选。会话顶部始终可见两个有效档位。点任一项看“在此覆盖”和“恢复继承”，可以只改一个。预览使用一条当前会话里的真实候选展示“如现在发生，结果是什么”。新关系没有样本时清楚标注示例。

| 主动性 | 最宽的自动候选 | 资格和产物 |
|---|---|---|
| 0 · 静默记录 | 无 | 在已获准的数据范围记录事件，既不拟回复，也不主动提醒。人仍可在设置里操作已有事项。 |
| 1 · 明确找我这个 agent | 经核验的 @agent，或 owner 直接 DM agent | 只处理真的指向 agent 的请求。授权的结构化 peer request 可按同一寻址语义进入，保留 peer 身份。 |
| 2 · 帮我拟答 | 另加别人 @本人、DM 本人 | 新增的行为只生成给本人的回复草稿，即使准出是 bypass 也等我决定采用。 |
| 3 · 有据可答 | 另加我所在会话的问题或可通报的已观察状态 | 受众可以获知、存在新鲜直接证据、可指向原问题或 observation。消耗 unsolicited 预算时要显示原因。 |
| 4 · 主动跟进 | 另加追 waiting-on、领工作、报进度、派 code agent | 每项都有事项、负责人、目标、原因与终止条件。需写业务系统的「领工作」要另经红线确认。 |

级别向上包含低档能力。对“别人 @我”只能产出草稿的事件，3/4 若要直接接话，须另外满足“当前会话中有可验证答案”的资格。实现记录实际通过的资格和证据，不能仅把事件分数升高。主动性管 agent 自行发起的行为。owner 主动操作“批准”“发送”走绑定到本人的单独指令路径。

| 准出 | 取得候选资格后的结果 | 人看到什么 |
|---|---|---|
| strict | 只在我的界面提示可做事项。不代拟、不外发 | 一条私人提醒，可由本人另行发起具体操作。 |
| default | 产生草稿，等我复核 | 可查看、编辑、批准本版、拒绝。改内容或改受众生成新版本。 |
| auto | 普通可发送候选进入持久待发队列 | 展示实际收件人与内容，默认给 60 秒撤销。窗口结束后再重算准出。 |
| bypass | 普通可发送候选可立即提交给传输层 | 仍展示最终回执和来源。命中任何红线就先弹本人批准卡。 |

**四组硬红线**始终覆盖允许外发的档位：披露 L4 或未分类数据。业务写入（approve / merge / deploy 等）。push 和 open MR。给新联系人发出的第一条消息。分类按实际传输包（正文、附件、提示词、diff、上下文）与真实受众计算。在 strict 只提醒，不创建可自动执行的工单。不可授权的数据或平台无权执行的动作直接阻止。本人对一次候选的确认只能在既有访问授权之内生效。

### 作用域怎样决定

1. 以 **owner + 稳定地址** 定位策略。人、群、peer agent、code agent 和工种使用带类型的 ID。会话 ID 带 Source 与 account namespace。显示名、payload 中自称的 owner、群里最后发言人的姓名都不作为策略键。
2. 每个字段单独按 **conversation → 具体 relationship → 工作类别 → global** 取第一个显式值。中间两项同属题定的 relationship 层。同层冲突时建议让准确受众优先于工种。没有显式值用冷启动 `default / 1`。首期每个动作有零或一个由本机注册的主工种。复合动作拆成可审的独立效果。
3. 单聊使用具体 person 或 agent，群里广播使用 group，群里的 @ 仍按全群受众算。群里收到问题后私下委派给 code agent，需按**目标子会话及 agent 关系**再算一次。父委托可披露字段、父级即时限制、允许操作和截止时间都构成上限，子 agent 不能把任务交还给群来绕过上限。
4. 两名 owner 的 agent 配对即建立工作关系。双方各自在自己的机器保存关系、接受或撤销连接。输入沿用 Feishu/Slack 的事件协议。另一端只传请求与可披露数据，接收方按自己的拨盘、预算、凭证和红线独立裁决。可发往外部的连接邀请也须本人确认。配对记录和“第一条业务消息已送达”分别记账。
5. 转发到另一个群、向另一个人 DM 或开启外部 code agent 会话，属于新受众。保留父 request 与 evidence 引用。重新做 classification/authorization。现有 Source、participant、conversation 与 peer request 的约定可直接作为输入。[本仓库 Source 协议](./source-protocol.md)

**与已有设计对接。** 旧架构文档以 session/person、category、confidence 的最严值定义单档委托。本次按你的决定，普通偏好改为逐字段最具体覆盖。事实证据、硬红线和父委托权限在后面独立执行。Matter 可继续作为用户看到的事项，下面的 intent/outbox 记录具体副作用。[Ghost Lark 架构 §1](../ghost-lark-architecture.md)

### SQLite 存储与一致性

| 表 | 主键、关键列 | 写入时保证 |
|---|---|---|
| `policy_scope` | PK `(owner_id, scope_key)`，exit_gate?，initiative?，revision，updated_by，updated_at | nullable 列表示继承。CHECK 值域。更新带旧 revision 做 CAS。全局与各覆盖在同一读取事务解析。 |
| `relationship` / `conversation` | owner + type + stable ID，source/account、principal、owner of peer、membership、授权及撤销版本 | 只有 owner 认可的配对/目录记录可参与解析。群成员列表用于计算实际受众。 |
| `intent` | id，matter_id，root_request_id，parent_id，conversation_id，relationship_id，category_id，origin_event_id，reason，actor，evidence_refs，revision | 保存产生候选时的两档、各自来源和版本。参数、分类、收件人及其版本进入 payload digest。相同逻辑效果有稳定 effect key。 |
| `approval` | id，intent_id，intent_rev，payload_digest，owner_id，reasons，created_at，expires_at?，state，decided_by/at | 一次决定只绑定一个效果、版本和受众。改稿、改目标、权限撤销后使旧卡失效。只接受经认证 owner 的一次性决定。 |
| `outbox` | unique `(owner_id, effect_key)`，intent_rev，state，visible_at，send_after，lease_until，transport_idempotency_key，receipt_ref | 调度、撤销与发送领取走事务/CAS。传输结果不明进入 reconciling，用原 key 查回执。 |
| `conversation_budget` / `budget_charge` | bucket PK `(owner_id, conversation_id, local_day)`，tz，limit，reserved，used。charge 唯一 `(owner_id,effect_key)` | 同一会话所有 agent 共用一个桶。先原子预留，成功转 used，撤销释放。未知投递保留预留。 |
| `contact_delivery` | PK `(owner_id, canonical_contact_id)`，first_effect_id，pending/sent，first_receipt | 新人包括新 peer。首次动作取得唯一声明，收到可信成功回执才记为已联系。并发第二条等待。撤销或明确失败释放声明，未知结果保留并对账，下一条重新判断首次联系。 |
| `trust_event` / `promotion` | feedback_id 唯一，owner/scope，intent_rev，accept/edit/reject，policy_revision，proposed_level，confirmed_by? | 不从回执推断采纳。升档只改主动性，必须本人确认。自动降档与当时版本绑定并留痕，可恢复。 |
| `policy_event` | event_id，actor，reason，old/new，intent/parent，scope_versions，decision，receipt_ref，at | 追加决定、撤回、超时、降级及真实回执。可按“为什么它在这里说了这句话”回放。 |

这里的“每天”建议取 owner 固定时区的自然日。只对未经点名的外部发言预留额度，包含发给 peer 的主动催办。内部记录、静默和纯私人审阅不扣，原本主动拟出的内容在人批准并投递时仍扣一次。跨天按实际发起投递的日期换桶，额度不足则仅在本地展示。验收要覆盖两台本地 worker 同时消费最后一个名额。

### TypeScript 值域与解析函数

这段纯函数负责逐字段继承和候选到准出的判定。调用方在事务中读取已验证的 scope、当前证据、可用凭证及预算。生产路径应让出站 adapter 只消费经过这次判定的 outbox。

```typescript
type Gate = "strict" | "default" | "auto" | "bypass";
type Level = 0 | 1 | 2 | 3 | 4;
type Relation = `person/${string}` | `group/${string}` | `agent/${string}`;
type Scope = "global" | Relation | `category/${string}` | `conversation/${string}`;

interface ScopeRow {
  ownerId: string;
  key: Scope;
  revision: number;
  gate: Gate | null;
  initiative: Level | null;
}

interface Route {
  ownerId: string;
  conversationId: string;
  relationship?: Relation;
  categoryId?: string;
}

interface Chosen<T> {
  value: T;
  source: Scope | "factory";
  revision: number;
}

interface Dials {
  gate: Chosen<Gate>;
  initiative: Chosen<Level>;
}

// rows 来自同一事务。本机先将外部地址映射成 owner 名下的稳定 ID。
function resolveDials(route: Route, rows: readonly ScopeRow[]): Dials {
  const index = new Map<Scope, ScopeRow>();
  for (const row of rows) {
    if (row.ownerId !== route.ownerId) continue;
    if (index.has(row.key)) throw new Error("duplicate policy scope");
    index.set(row.key, row);
  }

  const order: Scope[] = [`conversation/${route.conversationId}`];
  if (route.relationship) order.push(route.relationship);
  if (route.categoryId) order.push(`category/${route.categoryId}`);
  order.push("global");

  let gate: Chosen<Gate> | undefined;
  let initiative: Chosen<Level> | undefined;
  for (const key of order) {
    const row = index.get(key);
    if (!row) continue;
    if (gate === undefined && row.gate !== null) {
      gate = { value: row.gate, source: key, revision: row.revision };
    }
    if (initiative === undefined && row.initiative !== null) {
      initiative = { value: row.initiative, source: key, revision: row.revision };
    }
  }
  return {
    gate: gate ?? { value: "default", source: "factory", revision: 0 },
    initiative: initiative ?? { value: 1, source: "factory", revision: 0 },
  };
}

type Reason = "directAgent" | "addressedToOwner" | "verifiedConversation" | "followUp";
const minimumLevel: Record<Reason, Level> = {
  directAgent: 1, addressedToOwner: 2, verifiedConversation: 3, followUp: 4,
};
type RedLine = "discloseL4OrUnknown" | "businessWrite" | "push" | "openMR" | "firstContact";
interface Candidate {
  reason: Reason;                // 路由器验证寻址。followUp 对应有依据的未结事项等 4 档工作
  audiencePermitted: boolean;    // 本人可授权的受众/通道。明确禁止的操作不可升级
  assertsFacts: boolean;         // 对外正文含事实断言，由本机依据内容与证据生成
  verifiedForAudience: boolean;  // 该事实在该受众可用且仍新鲜
  withinDelegation: boolean;     // 父级范围、截止时间、两端 grant 的交集
  redLines: readonly RedLine[];  // 执行端按结构化命令、最终 payload 和实际受众计算
}
type Outcome = "record" | "blocked" | "privateReminder" | "ownerDraft"
  | "explicitApproval" | "reviewDraft" | "delay" | "submit";

function decide(dials: Dials, item: Candidate): Outcome {
  if (dials.initiative.value < minimumLevel[item.reason]) return "record";
  if (!item.audiencePermitted || !item.withinDelegation) return "blocked";
  if (item.reason === "verifiedConversation" && !item.verifiedForAudience) return "record";
  if (dials.gate.value === "strict") return "privateReminder";
  if (item.reason === "addressedToOwner") return "ownerDraft";  // 产物此时仅本人可见
  if (item.assertsFacts && !item.verifiedForAudience) return "record";
  if (item.redLines.length > 0) return "explicitApproval";

  switch (dials.gate.value) {
    case "default": return "reviewDraft";
    case "auto": return "delay";
    case "bypass": return "submit";
  }
}
```

`ownerDraft` 只在本人界面生成内容，首次联系或敏感披露可预先标出。本人点“发送”时，系统对最终收件人和版本重算红线及证据。按钮明确列出效果并记录本人确认，一次点击可同时完成普通复核与硬确认。点击“保存编辑”仅保存草稿。

字段的 `null` 等于此层继承。`0` 是有效的静默覆盖。UI 可以同时显示“准出来自项目群、主动性来自当前话题，policy rev 17”，也能定位到应该修改的那行。代码中的 `submit` 是进发送事务的候选，预算、payload 绑定、取消与外部回执的处理见下表。

### 从设置到可撤销的动作

| 时点 | 在本地原子完成的事 | 用户可见结果 |
|---|---|---|
| 收到消息 | 以 source/account/eventId 去重，记录作者、收件人、被提及主体、replyTo、conversation 和 request 链。0 档在此结束。 | 原因可追溯。普通 peer 状态不会引发两个 agent 互答。 |
| 唤醒候选 | 每个目标动作分别解析拨盘。3 档要求 observation 有证据、有效期和本受众披露权。4 档的跟进须锁定未结事项与负责人。 | 私人卡片注明“为何接话”“依据哪条记录”，缺证据留待核验。 |
| 创建准出卡 | 保存 payload 版本、effect key、发件身份和实际 recipients，分别对附件与参数做分类。命中红线时按钮写清“批准本次 push”等可核对的动作。 | 卡上显示 draft/diff、来源与时刻、真实收件人、触发原因、红线、有效设置来源、到期或可撤销时刻。 |
| 进入 auto 倒计时 | outbox 写 queued，待发卡已呈现且有可操作撤销入口后才记录 visible_at / send_after。预留该会话额度。撤销用同一行 CAS，cancelled 即释放名额。 | 明确倒数和“撤销”。60 秒内不调用传输。锁屏、休眠或展示不可确认导致错过窗口时，恢复后退回待复核。 |
| 临发送 | 在同一事务读取最新策略、委托、成员/目标、分类与事实，重新做红线和预算检查。确认卡绑定到同一 digest、actor、effect、截止时间。确认后只跨过该次审批，不取消其他约束。 | 审批超时就关闭此动作。倒计时到期只令普通发送候选具备提交资格。卡上“已批准”“发送中”“已送达”可区分。 |
| 派发与恢复 | 使用稳定 effect key 和 adapter 支持的幂等键。worker 保存 lease 与尝试记录。已发送但未落回执时先查同键。无法消歧则保持待核对并占用名额，直至确认结果。 | 重启不会把同一催办再发一份。有传输回执才计 used。发送后能否撤回由 Source 的能力决定。 |
| 改设置或 Stop | 新事件取新策略。未派发候选用“入队时上限 ∩ 当前上限”。严格化立即止发，放宽不自动释放旧草稿。Stop 取消本人范围内尚未领取的消息、下游任务及 timer。 | 调低到 0 可看见哪条已取消。已越过传输提交点的动作显示实际状态。不能把 Stop 显示成对方已撤回。 |

同一事项向不同受众发言应拆为多个 effect。异常重试保持原 effect key。修改未发出的内容生成新 revision，撤销旧批准和旧倒计时。已经成功送达的内容若需更正，创建一条新的“更正”动作，引用原消息。开始派发和撤销的并发以 durable claim 为界，UI 在对方已可见之前也可能处于“发送中”。

**一笔可验算的例子。** 全局 `default / 1`。工作类别“发布”设 `strict / 2`。发布群设 `auto / 3`。本次话题只设 `initiative=4`。一个待办超过约定时限，普通回复面向原群，解析结果是 `auto（来自群）/ 4（来自话题）`。计时到 40 秒时我把本话题准出改为 default，这份催办立即转待审。把同一话题的准出再改成 bypass 不会补发它。

若随后需要把带日志的修复任务交给另一人的 agent，会话、受众和能力都变了。先检查允许披露哪些字段。L4/未分类披露、首次联系都列在给本人的**同一效果确认卡**上。若用户确认且本来有权分享，才把所批版本送给对方。对方回报“已验证”只是一份由对方署名的观察。本机取得直接证据后才能在发布群按 3 档引用。后续 push 与 open MR 是另两个 effect。

**本机函数验证。** 从本文代码块提取 TypeScript，以 5.9.3 的 strict 模式编译并运行 24 条断言。覆盖逐字段来源、隔离其他 owner、缺省覆盖、0 值、四档准出、2 档仅草拟、4 档事实校验、越出委托和五个红线标识（push、open MR 各一项）。额度事务、UI 撤销、跨机器 grant 与真实发送属于设计验收项，尚未运行。

### 采纳、降档与可复核样例

- 私人草稿页提供“采用”“编辑后采用”“不合适”。记录稳定反馈 ID，区分内容错误、时机错误、受众错误。超时、对方沉默、网络失败与 undo 不自动记为本人拒绝。
- 建议以同一 owner 和具体 scope 计算。近 14 天至少 10 个本人大体原样采用，且最近 10 个已表态草稿中至少 9 个采用、无红线事故，才提议主动性升一级。0 档本来不产出新草稿，须由本人主动开启。接受前展示样本、将多出的行为与当日预算。
- 建议同一 scope 连续 3 次明确拒绝系统自行提出的草稿，自动把主动性降一级，最低到 0。系统只能针对产生反馈的会话或获准统计的关系写更窄覆盖。并发时若旧版本失效就重算。提议、确认、拒绝和降档都不改准出。
- 对 peer 链，建议首期以 root request 限制最多 3 次 agent→agent 主动交接，禁止向自己或未结束的祖先再次派相同工作。每个 request 只接收同一目标的一个终态回执。普通 result/status 只更新事项。owner 发来新请求可以开始一条新链。

| 回放输入 | 预期结果 |
|---|---|
| 会话只覆盖 initiative=0，关系配置 bypass。碰到直接 @agent | 记账静默。0 不会因空值处理而意外继承。 |
| 两个 owner 具有同名群或 bot | 查各自 owner + source/account 下的稳定 ID，各自拨盘独立。 |
| 2 + bypass，有人 DM 我询问进度 | 只有本人可见的草稿。 |
| 2 + bypass，一位新联系人 DM 我，草稿涉及未分类材料 | 先只给我拟稿，点发送时核对首联、分类和实际受众，取得绑定本版的本人确认。 |
| 4 + bypass，拟发进度但引用的 CI 已过期 | 记录待核验，消息不发出。以 followUp 命名也须通过事实检查。 |
| 3 + bypass，普通群提问，只有别的 bot 自报结果 | 暂无资格以事实回答。本地可先核验。 |
| 3 + auto，原稿改了附件或受众 | 旧版撤销并重新分类。若需 L4/未分类披露，进显式批准，倒数不复用。 |
| 4 + bypass，已配对 peer 第一次收到实际外发 | 仍是首次消息。失败和批准本身均不写“首次联系已成功”。 |
| 同一群只剩 1 个 unsolicited 名额，两个 agent 同时提交通报 | 仅一个取得预留。撤销释放。成功转 used。未知结果持续占用。 |
| code agent 产出 diff，另开任务执行 push + open MR | 逐一确认目标 ref/commit、仓库/目标分支。本地 diff 批注通过无法充当任一动作的准出。 |

## 待你决定

1. **冷启动值。** 建议新 owner 用 `default / 1`，只响应明确找 agent 的输入并先给本人审。是否采用？
2. **关系层内部冲突。** 建议具体 person/group/agent 优先于主工种，每字段独立继承。群消息统一按全群受众裁决。是否采用？
3. **3 档发言证据。** 建议必须有本机可回读、仍新鲜、该受众可获知的证据。peer 的单方说法只生成待核事项。是否采用？
4. **预算。** 建议默认每会话每天 2 条非点名外发，可单独调低到 0，按 owner 时区计日。明确指定时点的私人提醒不占外发额度。是否采用？
5. **倒数与改策略。** 建议普通外发默认 60 秒，在撤销入口实际可见后起算。休眠错过窗口退回复核，收紧立即拦截未发动作，放宽只对新候选生效。是否采用？
6. **信任阈值。** 建议先试运行 14 天窗口、至少 10 个原样或小改采用、最近 10 个至少 9 个采纳才提议升一级。连续 3 次明确拒绝降一级。升档由本人点选，不联动准出。是否采用？
7. **组队与交接。** 建议双方 owner 确认配对，首次实际发信单独批准。单个 root request 默认最多 3 次主动交接，普通状态回报不唤醒下一位。是否采用？
8. **代码与业务写入。** 建议每次批准绑定一个可辨认的副作用及精确目标，push、open MR、merge、deploy 分开审。同一副作用触发的多条红线合并到一张卡。是否采用？
