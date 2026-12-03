# 多个 personal agent 组队解决一个问题：流程与协议草案（v0）

状态：草案，待与 Carbon 交叉审阅、待用户拍板。不追求 team 与个人同构；只追求"几个 personal agent 能在一个共享空间里把一件事办完"。

> [!WARNING]
> **前提已更正（用户 17:38）：personal agent 是本人的 AI 分身，一律以本人身份说话（经 larkx 走本人账号）。不设 bot，不做 bot 互 @，不区分"agent 身份"。** 本稿中所有"agent 用自己的 bot 说话"、"bot 私聊对方主人"、"卡片内嵌 JSON"、§6 待决 1 均作废，待按分身前提重写。

## 0. 前提（已定或本稿采用）

- 每个人在自己电脑上跑自己的 personal agent，用自己的凭据、记忆、两根轴（主动性 0–4、准出 strict/default/auto/bypass）。
- 感知底座是主人本人的飞书会话（larkx WebSocket），agent 看到的 = 主人在飞书看到的。
- 协作的前提是**共同感知域**：参与者在同一个飞书群 / 话题里，互相看得见、能 @。没有共同感知域就不组队；不做跨公司。
- agent 以**自己的 bot 身份**在空间里说话（飞书担保"这是 X 的 bot"）；以主人身份说话必须主人批准。（见 §6 待决 1）
- 业务真相以各自 Capability 的权威查询为准（Observation），群聊共识只决定"谁负责什么"。

## 0.5 修订（用户 17:28）：Team / Mission 是领域对象，在群之上

Team 不等于飞书群。Team / Mission 是我们自己的领域模型；飞书群、话题、两个 agent 之间的私聊（以后还有 Slack 频道）都只是它**绑定的通道**。一个 Mission 可以同时绑定多个通道：例如群 G 的一个话题 + 我和 A 的 agent 私聊 + 我和 B 的 agent 私聊。成员资格是领域层的，不等于群成员。前提从"同在一个群"放宽为"彼此可达"（同租户内能 @ 或私聊）。下文 §4.1 的"Mission 空间 = 飞书话题"据此改为"绑定通道之一"，状态权威见 §6 新增待决。

## 1. 核心对象：Mission（协作任务），不是 Team

### 已拍板（17:34）
- Team：常驻 Team 与临时 Team 都支持；Mission 可挂在已有 Team 下，临时 Team 可一键保存为常驻。
- 状态权威：发起人的 agent 是 Mission 的"家"（协调人），记录并定序认领/指派/关闭；协调人可移交；**产品提供交互修改**（改协调人、改派、改状态），人在 UI 上的修改作为人类指令事件写入协调人的日志。
- 绑定通道受众超出成员时，第一级裁剪检查，AI 判断、人纠正，红线人确认。
- 协议消息带 mission_id，可走任何通道。

### larkx 作为入站带来的约束（待拍板）
- agent 之间的私密通道 = 我的 bot 私聊**对方主人**，对方 agent 通过主人的 larkx 会话读到；飞书 bot 之间不能单聊（待核实），且对方主人能看到这些消息（透明，可监督）。
- larkx 会丢消息 → 协议不能假设送达：状态类消息要求目标 agent 回执，未回执重发；任何成员可向协调人请求 `mission.sync` 拿全量快照；定期用 lark-cli 按 mission_id 对账。
- 入站连接器抽象为"飞书用户会话"，当前用 larkx 实现，可替换为 lark-cli 用户 token + 官方事件；协议不依赖 larkx 独有能力。
- larkx 合规性待核实。

Team 不是常驻实体。**一次组队 = 一个 Mission**：围绕一个问题临时成立，问题解决即解散。

| 对象 | 归属 | 存在哪里 | 说明 |
|---|---|---|---|
| Mission | 共享 | 飞书话题（载体即持久日志） | 目标、完成条件、成员、任务表、证据、状态 |
| Task | 共享 | 同上 | Mission 下的一项分工，**有且只有一个持有人** |
| Obligation | 个人 | 各自本地账本 | 每个 Task 在持有人账本里是 `i_owe`，在发起人账本里是 `waiting_on` |
| Observation | 个人 | 各自本地 | 各自查到的事实；发到 Mission 里时标"某某报告" |

个人与团队的连接点只有一条映射：`Task ↔ 持有人的 Obligation`。其余各管各的。

## 2. 生命周期

```mermaid
stateDiagram-v2
  [*] --> Draft: 发现问题需要别人
  Draft --> Recruiting: 主人批准问题卡
  Recruiting --> Working: 至少一个 Task 有持有人
  Working --> Deciding: 需要人拍板
  Deciding --> Working: 人已决定
  Working --> Verifying: 所有 Task 完成
  Verifying --> Working: 权威核验不通过
  Verifying --> Closed: 完成条件被权威证据满足
  Recruiting --> Abandoned: 无人接 / 发起人取消
  Working --> Abandoned: 发起人取消
  Closed --> [*]
  Abandoned --> [*]
```

1. **发现（Draft）**：我的账本里某件事需要别人的能力或知识（如 BOE /x 500 需要前端、后端、SRE），或有人在群里 @ 我的 agent 求助。我的 agent 起草**问题卡**：目标、完成条件（done-predicate）、已知证据（只含可分享字段）、需要谁做什么（asks）、期望时间。
2. **组队（Recruiting）**：agent 从共同感知域里推荐人选（依据：系统 owner、值班表、已在话题里的人、过往协作记忆）。主人批准问题卡与邀请名单（首次联系属红线）。问题卡发到空间里，**@ 被邀请的 agent**。每个被邀请的 agent 按**它主人的**两根轴独立决定：接受 / 婉拒 / 等主人决定。
3. **分工（Working）**：asks 变成 Task。被邀请 agent 认领（claim）；发起方 agent 无冲突时自动确认（AI 主导），人类随时可改派（人纠正）。持有人在本地账本生成 `i_owe`，发起人生成 `waiting_on`。
4. **执行**：各自用自己的能力和 code agent 干活；进展以 `task.update` 发回话题（附 Observation 摘要与新鲜度）；需要对方能力时发 `request`（一次性授权，查询与披露分开批）；交接用 `handoff`（接收方明确接受才生效）。
5. **拍板（Deciding）**：出现冲突信息或需要取舍（回滚还是热修？），agent 发 `decision.request` 给**人**，列选项与证据。agent 不替别的主人做决定。
6. **核验（Verifying）**：所有 Task 完成后，由**有权威能力的那个 agent**核验完成条件（MR 合入、同 revision 部署、部署后新请求 200）。
7. **关闭（Closed）**：发起方 agent 发 `mission.close` 附证据；各成员本地 Obligation 凭**各自**证据关闭（别人的报告不能关我的账）；各自把这段经历写进自己的记忆（温层 episode，必要时沉淀到知识库）。

**异常**：成员离线超时 → 提示发起人改派；婉拒 → 推荐替补；范围变化 → `mission.revise`（新版本问题卡，已接受的成员需重新确认受影响的 Task）；任何人类发 `stop` → 所有 agent 停止对外动作。

## 3. 一个完整例子（BOE /x 500）

```mermaid
sequenceDiagram
  participant Zhou as 小周(前端)
  participant ZA as 小周的agent
  participant LA as 我的agent
  participant Me as 我(后端)
  participant SA as SRE的agent
  ZA->>Zhou: 账本: /x 在 BOE 500, 疑似后端
  Zhou->>ZA: 批准问题卡, 邀请后端+SRE
  ZA->>LA: mission.open + invite(@我的agent) [群话题]
  ZA->>SA: invite(@SRE的agent)
  LA->>Me: 有人邀请处理 /x 500 (主动性2: 起草接受)
  Me->>LA: 接受
  LA-->>ZA: task.claim(T1 查后端日志并修复)
  SA-->>ZA: task.claim(T2 确认 BOE 部署版本)
  ZA-->>LA: task.assign 确认(无冲突自动)
  LA->>LA: bytedcli 查日志(本地 Observation) + 派 code agent
  LA-->>ZA: task.update T1: 定位到空指针, 修复 MR !81 待合入
  SA-->>ZA: task.update T2: BOE 当前 revision a7c
  LA->>Me: 准出: push / 提 MR 要你批准
  Me->>LA: 批准
  LA-->>ZA: task.update T1 done: !81 已合入(查证 10:16)
  SA-->>ZA: task.update T2 done: a81 已部署 BOE
  ZA->>ZA: 核验: 部署后新请求 200
  ZA-->>LA: mission.close(证据)
```

## 4. 协议（承载在飞书话题上）

### 4.1 载体约定
- **Mission 空间**：问题起源于某个群时，就在该群开一个话题；参与者不共处时，发起人建一个小群（建群需主人批准）。
- **双编码消息**：每条协议消息是一张飞书卡片——人看到一句话摘要和按钮；卡片里嵌入结构化 JSON（agent 通过主人会话读取卡片原始 JSON）。人类普通发言照常是文本，agent 照常理解。
- **私密内容**：不适合全话题看的细节（原始日志、L4）走两个 agent 的 bot 私聊，受一次性授权约束。

### 4.2 消息类型（最小集）

| 类型 | 谁能发 | 作用 |
|---|---|---|
| `mission.open` / `mission.revise` | 发起方 agent（主人批准） | 问题卡：目标、完成条件、asks、证据、期望时间 |
| `mission.invite` | 发起方 agent | @ 某个 agent 邀请加入 |
| `mission.join` / `mission.decline` | 被邀请 agent | 接受 / 婉拒（附原因） |
| `task.claim` | 成员 agent | 认领某个 ask |
| `task.assign` | 发起方 agent 或任何人类 | 确认持有人；人类可改派 |
| `task.update` | 仅持有人 | 进展、Observation 摘要（字段 + 查证时间 + 来源）、阻塞 |
| `handoff` / `handoff.accept` | 持有人 / 接收方 | 交接，接收方接受才生效 |
| `request` / `response` | 任意成员 | 跨人查询；带一次性授权、过期时间、允许返回的字段 |
| `decision.request` / `decision.made` | agent 发起 / 仅人类做出 | 需要人拍板的取舍 |
| `mission.close` / `mission.abandon` | 发起方 agent | 附权威证据关闭 / 放弃 |
| `stop` | 任何人类 | 立即停止所有 agent 对外动作 |

### 4.3 信封

```ts
interface MissionMsg {
  v: "mission/0.1";
  mission_id: string;          // 话题 ID + 发起序号
  msg_id: string;              // 载体消息 ID（幂等）
  type: string;                // 见 4.2
  from_agent: string;          // 发送 bot 的载体 ID（载体担保）
  on_behalf_of: string;        // 主人；由配对记录核验，不信自报
  to?: string[];               // 被 @ 的 agent
  task_id?: string;
  reply_to?: string;           // 因果
  hop: number;                 // agent→agent 跳数，≤2
  expires_at?: string;
  body: Record<string, unknown>;
}
```

### 4.4 状态规则（每个 agent 各自计算，结果一致）
- **顺序**：载体（飞书话题）消息顺序；计算前先补全话题历史。
- **单写者**：只有发起方和人类能 assign / close；只有持有人能 update 自己的 Task；任何成员可 propose / claim。
- **冲突**：两个 claim 同一 ask，先到者暂定；发起方 agent 确认或人类改派。
- **人优先**：人类在话题里的指令覆盖任何 agent 的状态。
- **防刷屏**：只有被 @ 的 agent 处理；`task.update` 不触发别的 agent 发言；`hop ≤ 2`。
- **每个 agent 只按自己主人的两根轴和红线行事**；别的 agent 的请求只是输入，不是命令。

## 5. 与个人部分的边界（明确不同构的地方）

| | 个人 | Mission |
|---|---|---|
| 存储 | 本地 SQLite 分级存储 | 飞书话题即日志；各 agent 本地只存自己的投影 |
| 记忆 | 有（温层、知识库） | 没有自己的记忆；结束后各自写入自己的记忆 |
| 权限 | 主人的凭据与两根轴 | 无凭据；所有动作落到某个成员的 agent 上执行 |
| 真相 | 本地权威 Observation | 只有"谁负责什么"；业务真相引用各自 Observation |

## 6. 待决

1. agent 以自己的 bot 说话（每人一个飞书应用 + bot 互 @ 的 scope），以主人身份说话需批准。
2. Mission 空间：起源于群就开话题；参与者不共处才建小群。
3. 协议消息用"卡片摘要 + 内嵌 JSON"双编码。
4. 分工：成员认领，发起方 agent 无冲突自动确认，人随时改派。
5. 关闭：发起方 agent 凭权威证据关闭 Mission；各成员账本凭各自证据关闭。
6. 邀请名单由 agent 推荐、主人批准；首次联系某人的 agent 属红线。
7. 一期规模：每个 Mission 最多 5 个 agent。
