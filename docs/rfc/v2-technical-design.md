# supamec v2 技术方案（详细设计）

| 项 | 内容 |
|---|---|
| 状态 | 已确认 P1 私人主动行为、知识采信门槛与首个扩展对象；本文描述目标架构，已交付范围及验收证据见逐 PR 计划 |
| 范围 | Super Personal Agent 的 P0 地基与 P1 个人运行闭环：账本、可修订知识、持续关注、私人提醒与 SupaMec Lark 原生交互。P2–P4 为扩展接缝 |
| 需求依据 | [既有个人账本规格](../specs/v2-p0-p1-personal-ledger.md)；2026-12-04 确认的 P1 增量以 §1.2 为准，桌面交付见 §19 |
| 执行计划 | [逐 PR 的依赖、交付和验收](v2-technical-plan.md) |
| 代码现状 | 个人主动闭环与 SupaMec 集成位于本地 `implement/personal-agent-v2`。原内核与录制器分别见 `v2-p0-core`、`v2-p0-recorder`；各项签收进度见执行计划 |
| 证据标注 | 数字后标「已测」「推断」「猜测」。没有标注的句子是设计决定 |

## 目录

0. 术语
1. 背景与目标
2. 设计原则
3. 总体架构
4. 领域模型
5. 存储设计
6. Source 协议
7. 飞书连接器（larkx）
8. lark-cli 降级 Source
9. Capability 协议与适配器
10. 热记忆与新鲜度
11. 推导流水线
12. 输出契约
13. 模型端口
14. Chief
15. 外发门禁
16. 推送与简报
17. 反馈与规则
18. 本地 API
19. SupaMec Lark 原生客户端
20. 录制、回放与评测
21. 可靠性与一致性
22. 安全与隐私
23. 可观测性
24. 配置与运行
25. 测试策略
26. 实施计划摘要
27. 风险与待决事项

---

## 0. 术语

| 术语 | 含义 |
|---|---|
| Source | 一个会话网络。飞书、Slack、与 chief 的对话、P2 的 code agent 会话、P4 中其他人的分身，都是 Source |
| Connector | 某个 Source 的实现，满足 `UserSessionConnector` 契约 |
| Change | Source 产出的唯一事件形状。一条新消息、一次撤回、一个表情、一次已读都是 Change |
| Capability | 对一个业务系统的只读查询能力，例如 BPM、Codebase MR |
| Observation | 一次能力查询的结果，带查询时间与新鲜度窗口 |
| Entity | 业务系统里的一个对象，例如一张审批单、一个 MR。它的当前状态是 Observation 的投影 |
| Signal | 从一条或一批事件里读出的意图，例如「有人请我做事」。它只是线索，不直接决定账本 |
| Obligation | 义务，账本里的一行。表示我欠别人、别人欠我，或我在等 |
| Episode | 一段发生过的事，例如一个话题从开始到沉寂 |
| Intent | 外发意图。以我身份发出的每一个动作都先登记成意图 |
| Rule | 我确认过的处理口径，例如「这类通知以后不用管」 |
| KnowledgeClaim | 一条可单独查询的带版本知识，如“此次发布的观察期为 48 小时”。记录证据、来源权威、适用范围与有效时间 |
| Watch | 本人的持续关注条件，包含目标、依赖与下次检查时刻，可没有对应义务 |
| Decision | 一次带判断时点和依据版本的决定，记录查证、等待、沉默、进入简报或提醒本人的原因与后续安排 |
| 热记忆 | 新鲜的 Observation。无副作用的查询结果和消息一样是记忆，并且带有效期 |
| SoR | System of Record，记录系统。审批单的 SoR 是 BPM，MR 的 SoR 是 Codebase |
| gold 窗口 | 2026-11-30 15:00 至 2026-12-03 15:00（+08:00），评测用的标注时间窗 |

## 1. 背景与目标

### 1.1 旧系统为什么不可用

在 gold 窗口上，33 条必须处理项里旧分身只列出 1 条，豆包列出 18 条（已测）。原因有五个。

1. **入口过滤丢数据。** 机器人与卡片消息在入库前就被过滤。审批、安全、Oncall、构建几乎都以卡片形式到达，所以从未进入判断（读旧代码确认）。
2. **没有记录系统。** 旧系统只读消息，不查 BPM、MR、风险平台。它不知道一件事是否已经办完，只能用「不能据此断言」一类的话兜底。
3. **内核是飞书形状。** 群、卡片、飞书 id 直接写在核心逻辑里。接 Slack 或其他人的分身都要改内核。
4. **两个 chief。** Web 与 Mac 各自组装上下文，互相看不到对方的结论。
5. **文风没有结构约束。** 模型直接输出段落，所以出现套话、卡片 JSON 原文、「点击右侧高亮原消息」这类界面残留。

### 1.2 P1 目标

打开 SupaMec Lark 就能知道今天欠谁什么、谁欠我什么。每条结论都能点开证据和查证时间。可直接问“上次为什么这样决定”；项目约定被修订后，未执行的旧提醒及时撤销，下一次决定使用修订版。P1 同时交付账本质量与知识影响行动的证据。

本轮已确认三项边界。

1. 允许主动静默查证、等待观察、加入简报与私人提醒。仅在本人要求时起草，草稿外发由本人逐条批准。
2. 有可查来源、稳定版本、清楚适用项目或实体的明确决定可自动用于内部查证和触发候选，送达本人前还须核验全部事实前提及相应通知策略。模型推断保存为候选；长期通用规则、扩大适用范围或提高权限都需要本人确认。
3. P1 的扩展作者是另一位可信团队工程师。C7 用第七种只读能力检验契约、可见范围、撤权与回放；P2–P4 再分别接编程会话、其他通信网络与团队分工。

P1 继续验证以下五条账本标准（Q1 决定是否提高召回线），并按 §20.7 验收 §3.4 的跨会话知识对照、§9.6 的 C7 和 §11.12 的重启与纠正回放。

| 指标 | 退出线 |
|---|---|
| 必须处理项召回 | 不低于豆包基线 18/33 |
| 已处理项被误报为待处理 | 0 |
| 描述实体状态的结论中，有新鲜观测支撑的比例 | ≥ 90% |
| 降级回放（只有 lark-cli 消息）的召回损失 | 给出具体数字 |
| 正式 UI | 由 owner 定稿 |

### 1.3 P1 不做的事

自动起草、对他人自动外发与 Initiative 大于 0。应用内代点审批。飞书卡片按钮回调。编程会话（P2）。Slack（P3）。组（P4）。会议参谋。旧数据迁移，v2 从零开始。

## 2. 设计原则

1. **记录系统优先于消息。** 消息只是线索。事项是否办完，以 SoR 的查询结果为准。
2. **查询就是记忆。** 无副作用的查询结果是热记忆，带有效期。过期后先重查，再断言。
3. **全量入档，不在入口过滤。** 是否需要处理是推导层的判断，可以被规则和评测纠正。原始事件永不丢弃。
4. **内核与平台无关。** 飞书的一切特性只出现在 `core/connectors/feishu/`。内核代码里没有飞书类型与飞书判断。
5. **模型只做模型擅长的事。** 状态、优先级、账本渲染、推送判定都是确定性代码。模型负责理解人话与知识候选、回答、按要求起草、规则提案。知识采信、判断输出范围、持久化与外发授权由宿主验证。
6. **文风在结构层强制。** 模型只输出经过校验的字段。用户看到的句子由 UI 用字段渲染。
7. **外发可追溯、可对账、不重发。** 每一次外发先登记意图，超时就回读对账，绝不盲目重发。
8. **评测先行。** 每一处推导改动都在 gold 回放上给出数字。数字先复现已知基线，再被信任。
9. **一切操作幂等。** 同一事件入库两次、同一输入作用于义务两次、同一意图提交两次，结果都和一次相同。

## 3. 总体架构

### 3.1 本体与整体架构

![Super Personal Agent：从感知、知识与主动判断，到扩展、协作和 SupaMec Lark](super-personal-agent.png)

P1 的核心运行路径是感知、持久证据、知识与责任、判断、受控行动、结果反馈。平台分工如下。

- **Source** 交付规范事件、回补游标与已知缺口，接受通过门禁的本人通信。**Capability** 发现和查询权威记录，产出带实体键与新鲜度的 Observation。文档版本、代码提交与符号通过稳定工件引用进入知识证据。
- **KnowledgeClaim** 保存“知道什么、何时获知、适用于哪里、谁修订过”。**Obligation** 表示谁等谁行动，由信号、查证和人工动作归并。**Watch** 表示“什么变化值得再看一眼”，可独立于义务与 Chief 会话。
- 收到新事件或观测、到点、本人更正时，内核找出受影响的关注，读取当时可见的知识版本与业务观测，形成 **Decision**。对同一个询问，Chief 与后台复用这条判断。行动结果、对账、纠正进入下一轮输入。
- **SupaMec Lark** 展示个人账本、证据、知识纠正、关注条件与决策理由，提供本人审阅草稿的原生入口。P2 把研发会话与交付证据关联到个人任务；P3 接入第二种会话网络。P4 用代码平台组仓库已接纳的版本确定 Team / Mission / Task 的共享分工，各人的 Task 引用投影成本人义务。对等分身消息通过 Source 到达，各自的凭据和私有知识留在本人域内。共享工件须符合发布者授权和接收方可见范围。

### 3.2 进程与部署

```
launchd（com.supamec.v2）
 └─ node core/main.ts                     单进程，Node 24 原生 TypeScript
     ├─ SourceRunner「feishu」 ── @byted/lark-chat-ops ── larkx Python 子进程（LARK_CHAT_PYTHON）
     │                         └─ bridge.py（已读、表情，见 7.7）
     ├─ SourceRunner「feishu-cli」── lark-cli 子进程（只回补缺口）
     ├─ SourceRunner「supamec」 ── chief 对话（本地 Source）
     ├─ Capabilities ── 6 个适配器 ── 执行器 ── bytedcli / lark-cli 子进程（全局并发 ≤ 3）
     ├─ Derive ── 识别器、模型分类、实体解析、义务 reducer、发现路径、对账
     ├─ Knowledge ── 证据锚点、知识版本、按范围与时点检索（K1）
     ├─ Watches / Decisions ── 依赖唤醒、到期扫描、重评和决策记录（W1）
     ├─ Outbound ── 门禁、意图、熔断
     ├─ Push ── 依据 Decision 与当前策略投递 P0、显式关注提醒和简报
     ├─ Chief ── 上下文组装、回答、起草
     └─ HTTP + SSE（127.0.0.1:7477）── 状态快照、证据定位、写入动作与增量通知
存储  ~/.supamec/v2/state.sqlite（单文件，WAL）
配置  ~/.supamec/v2/config.json
日志  ~/.supamec/v2/logs/*.jsonl
SupaMec Lark.app（SwiftUI / AppKit）── Swift API 客户端 ── 同一 HTTP + SSE
```

Core 由 launchd 持有，独占写数据库和每个启用账号的实时监听。SupaMec 关闭窗口或退出后，Core 仍推进采集、到期检查与对账。客户端重连时先订阅并暂存事件，再取同账号快照，按稳定标识合并增量（§18.3）；全程只有一个 Chief 上下文。端口 7477 是默认值，可在配置中修改。 已交付的后台读取入口为 `npm run core:approvals -- --config FILE`，它能独立于 SupaMec 持续工作。本机有界实测从这个 Core 的同一装配函数启动；launchd 常驻部署仍在 D5／U3 的验收范围内。

### 3.3 目录结构

```
core/
  domain.ts          领域类型与 zod schema
  ports.ts           端口接口，UserSessionConnector、Capability、ModelPort、Clock
  clock.ts           SystemClock 与 VirtualClock
  engine.ts          组装与生命周期
  sources.ts         SourceRunner，watch 与 backfill 交接、缺口、连接状态
  capabilities.ts    能力调度、新鲜度判定、单飞重查
  main.ts            常驻入口，按配置装配（D5）
  config.ts          配置 schema 与加载（D5）
  api-schemas.ts     API 与 SSE 的 schema，浏览器可直接引用
  api/               路由表，每个功能一个文件（D5 起）
  storage/           migrate.ts、store.ts、migrations/
  connectors/
    replay.ts        回放连接器，测试与评测共用
    feishu/          transport、normalize、card、connector、write、fallback、bridge.py
    feishu-cli/      lark-cli 降级 Source
    local/           chief 对话的本地 Source
  adapters/          exec、commands、bpm、lark-approval、security、oncall、scm、codebase-mr
  derive/            recognizers/、classify、signals、resolve、obligations、priority、discovery、reconcile
  knowledge/         工件引用与修订、确认状态、按作用域与时点检索（K1）
  watch/             关注依赖与唤醒、到期扫描、Decision 与重放（W1）
  contract/          verdict、banned、validate
  model/             recorded、http
  outbound/          gate、intents、breaker
  push/              decide、digest、channels
  rules/             predicate、propose、dryrun
  chief/             context、answer
  tools/             recorder/、scrub/、eval/
  test/              契约套件、引擎黑盒测试、fixtures/（脱敏样本）
clients/supamec-mac/  SupaMec Lark 正式 SwiftUI / AppKit 客户端源码，由 A6 纳入源码管理
ui/                  既有 Web 原型，仅作设计对照
```

`core/` 不引用任何旧模块。旧代码冻结在 tag `legacy-freeze`，在切换 PR（F1）中删除。

### 3.4 端到端走查

**例 A，一张 BPM 待办卡同时出现在 3 个群里。**

1. larkx 推来一个 `MessageEvent`。它只有文本摘要，没有卡片结构（已测，见 7.1）。
2. 飞书连接器用会话 id 和消息位置调用 `messages()` 取回完整内容，规范化成 `Change`，卡片变成 `card` 块。
3. SourceRunner 在一个事务里写入 `events`。主键是消息 ref，重复到达不会重复入库。写入后发 SSE `change.ingested`。
4. 识别器 `bpm.todo-card@1` 命中，产出一条 Signal。类别 approval，实体键 `ref:bytedance/bpm/entity/113538089`，状态提示 active。
5. 实体解析按实体键找义务。没有就新建 `pending_me`。另外两个群里的同一张卡只给这条义务追加证据。
6. 新义务触发查证。BPM 适配器 `get` 这张单，写入 Observation。当前审批人是我，生命周期 active。
7. 优先级计算。挂起超过 24 小时且有人追问，判为 P0。
8. 推送判定为 P0。发 macOS 通知和 bot 私信。私信里有 BPM 原单链接（手机可开），也有桌面端打开这条义务的链接。
9. 我在 BPM 里审批。下一次发现查询或单实体查询看到终态，reducer 把义务置为 `done`，证据是那条 Observation。
10. 第二天的催办卡又来了。识别器产出同实体、同状态提示的 Signal。reducer 判为重复推送，返回「旧提醒，不重开」。

**例 B，一张飞书审批，没有任何消息提到它。**

1. 飞书审批适配器的发现查询返回一条待我处理的任务。
2. 发现路径直接用这条 Observation 建义务，证据只有观测。
3. 账本行显示「查证 14:05」。点开详情能看到原始查询命令和时间。

**例 C，同事在单聊里请我帮忙。**

1. 消息进入。它属于「指向我」的范围（单聊），进入模型分类队列。
2. 这个会话 2 分钟内没有新消息后，分类器把这一批消息交给模型，得到 `request` 信号和一句理由。
3. 建义务 `pending_me`，类别 request，实体键是这次请求的锚点消息。
4. 我回复「好了」。这条消息 `isSelf = true`。分类器判断它完成了请求，reducer 收到 `self_reply`，义务转为 `done`，证据是我的回复。
5. 如果我回复的是「明天给你」，分类器判为承诺。义务保持 `pending_me`，`dueAt` 设为次日下班前。

**例 D，为什么此刻提醒本人。** 这是 K1、W1、E2 和 G1 共享的合成夹具。五组使用同一账号、同一发布 A、同一提醒目标、同一条跨会话追问和新鲜的灰度开始时间；本人已启用私人提醒，其他放行前提相同且已满足。判断时间固定在灰度开始后 50 小时。唯一变化是当时能否取得 A 的有效观察期决定。

| 判断时刻可用的知识 | 预期 Decision | 本人看见的结果 |
|---|---|---|
| 已获知 A 的 48 小时约定 | `remind_owner` | 提醒一次，能回到约定原文与本次查证 |
| 本次 A 的约定已由 48 小时改为 72 小时 | `wait`，`nextCheckAt = 开始时间 + 72h` | 旧提醒退出待投递队列，到点重查 |
| 没有观察期约定 | `silent`（本组已有新鲜观测，无独立干预理由） | 不发送满 48 小时提醒 |
| 只有发布 B 的 48 小时约定 | 同上 | 不借用 B 的知识 |
| A 的 48 小时约定在判断后才被系统获知 | 同上 | 严格回放中不可见，后续版本可解释为何改判 |

另外验证一次无待办问答“这次为什么改为 72 小时”。返回修订版本及原文段落。提醒送达、回复发送成功与发布上线在测试中分别断言。

## 4. 领域模型

本节的类型全部定义在 `core/domain.ts`，用 zod 在边界解析。标「已有」的来自 T1，标「新增」的由后续 PR 加入。

### 4.1 Ref（已有）

```ts
type Ref = `ref:${platform}/${tenant}/${'conversation' | 'message' | 'participant' | 'entity'}/${nativeId}`
```

每一段都经过 `encodeURIComponent`。内核把 Ref 当作不透明字符串，只有连接器和适配器知道 `nativeId` 的含义。

| 例子 | 含义 |
|---|---|
| `ref:feishu/<tenant>/conversation/7713805520704113594` | larkx 会话 |
| `ref:feishu/<tenant>/conversation/oc_994562bd…` | 同一会话的 OpenAPI 别名，经 `stream_alias` 指向上一行 |
| `ref:feishu/<tenant>/message/7713805913378802932` | 一条消息 |
| `ref:feishu/<tenant>/participant/<user_id>` | 一个人或机器人 |
| `ref:bytedance/bpm/entity/113538089` | BPM 单 |
| `ref:bytedance/codebase/entity/<repo>!<iid>` | MR |
| `ref:supamec/local/conversation/chief` | 与 chief 的对话 |
| `ref:supamec/local/entity/request:<hash>` | 会话里的一次请求 |

### 4.2 Change 与内容（已有）

```ts
type Change = {
  id: Ref                    // 见下文 id 规则
  kind: 'message.created' | 'message.recalled' | 'reaction.added' | 'read.updated' | 'message.edited'
  stream: Ref                // 会话
  author: Ref                // 参与者
  occurredAt: string         // 平台上的发生时间
  thread?: Ref               // 话题根消息
  rev?: string               // 编辑版本
  cursor?: string            // 连接器的续传游标
  isSelf: boolean            // 是否我本人
  authorKind: 'human' | 'bot' | 'agent'
  content?: { blocks: Block[] }
  raw?: unknown              // 原始负载，只入档，不出 API
}

type Block =
  | { type: 'text'; spans: ({ type: 'text'; text } | { type: 'mention'; ref; label } | { type: 'link'; label; url })[] }
  | { type: 'image'; ref; alt? } | { type: 'file'; ref; name } | { type: 'quote'; ref; text }
  | { type: 'system'; text }
  | { type: 'card'; title; body: Block[]; fields: { label; value }[]; links: { label; url }[] }
```

**id 规则（新增约定，A4 实施）。** `message.created` 的 id 就是消息 ref。其他种类在 nativeId 后加后缀，例如 `<msg_id>#recalled`、`<msg_id>#reaction:<emoji>:<user>`、`<msg_id>#edit:<rev>`。这样 `events` 表用 id 做主键就能去重，同一条消息的撤回不会和创建冲突。

`plainText(content)` 把内容压平成纯文本，用于全文检索和模型输入。卡片会压平成标题、正文、字段、链接文字，不含任何 JSON。

### 4.3 Conversation 与 Participant（已有，新增 sensitivity）

```ts
type Conversation = {
  ref: Ref
  kind: 'dm' | 'group' | 'topic' | 'agent'
  title: string
  members?: Ref[]
  sensitivity: 'normal' | 'l4' | 'unknown'   // 新增，见 15.2
}
type Participant = { ref: Ref; displayName: string; kind: 'human' | 'bot' | 'agent' }
```

一个会话可以有多个别名（larkx id、OpenAPI 的 `oc_` id）。别名都存进 `stream_alias`，指向唯一的规范 ref。连接器的 `resolve(alias)` 负责给出规范 ref。

### 4.4 Observation 与 Entity（已有，新增 summary）

```ts
type Observation = {
  entityKey: string
  entityType: string              // 'bpm.ticket' | 'lark.approval_task' | 'security.risk' | 'oncall.flow' | 'scm.version' | 'codebase.mr'
  fields: Record<string, Json>    // 适配器解析出的原始字段
  summary: EntitySummary          // 新增，所有适配器必须给出
  observedAt: string
  source: { capability: string; command: string; args: string[] }
  freshness: { maxAgeSec: number; swrSec: number; sieSec: number }
} & ({ status: 'ok' } | { status: 'error'; error: ObservationError })

type EntitySummary = {
  title: string
  url?: string                                  // SoR 原单链接
  lifecycle: 'active' | 'terminal'
  waitingOn: 'me' | 'other' | 'nobody'          // 当前轮到谁
  counterparty?: string                         // 发起人或对方，显示用
  dueAt?: string
  updatedAt?: string                            // SoR 自己的最后更新时间
  severity?: 'critical' | 'high' | 'medium' | 'low'
  measures?: Record<string, { value: Json; unit?: string }>  // 标识与类型由版本化 descriptor 声明，供 Watch 使用
}

type ObservationError =
  | { kind: 'auth_missing_scope'; scope: string; message: string }
  | { kind: 'not_found'; message: string }
  | { kind: 'timeout'; message: string }
  | { kind: 'unavailable'; message: string }
```

`summary` 是这次新增的关键字段。推导层只读 `summary`，不读 `fields`。这样六个业务系统的字段差异全部留在适配器里，D3 的发现路径只写一份通用逻辑。

**Entity 投影。** `entities` 表保存每个实体当前被确认的那条观测，以及三个时间。`last_confirmed_at` 是最后一次查到成功结果的时间。`last_changed_at` 是字段最后一次变化的时间。`latest error` 是最近一次查询的错误（如果有）。新鲜度只看 `last_confirmed_at`。

### 4.5 Signal（新增，D1）

```ts
type Signal = {
  id: string                     // hash(来源事件, kind, entityKey)，重放得到同一 id
  events: Ref[]                  // 来源消息，批量分类时可能有多条
  kind: 'request' | 'commitment' | 'waiting' | 'resolution' | 'notification' | 'life' | 'noise'
  category?: Category
  entityKey?: string
  stateHint?: 'active' | 'terminal'
  refersTo?: string              // 指向已有义务，例如追问、我的完成回复
  dueAt?: string
  counterparty?: Ref
  via: { recognizer: string } | { model: string; promptVersion: string }
  reason?: string                // 模型给的一句话，经第 12 节校验
  occurredAt: string
}
type Category = 'approval' | 'security' | 'oncall' | 'build' | 'mr' | 'request' | 'commitment' | 'waiting' | 'life'
```

`resolution` 是新增的种类。它表示「这件事办完了」，例如我回复「好了」，或对方回复「收到，搞定了」。

#### 审批卡片如何触发私人关注

首条已接通的路径使用旧 Spy 识别过的审批实例参数和现有飞书卡片归一化。宿主通过 `personalWorker.cardBindings` 绑定本人账号、规范会话、服务发送者、卡片地址模板、项目、约定主题以及业务适配器。每个绑定给出来源项目字段、关闭字段、所需条件和时间基准。新增同类能力可登记绑定并实现现有 `Capability.get`。独立工程师接入新能力仍按 C7 验收。

```mermaid
flowchart LR
  M["飞书审批卡片 · 推送或回填"] --> A["SourceRunner 解析账号和规范会话"]
  A --> R["D1 验发送者和卡片链接，取唯一实例编号"]
  R --> T["SQLite 提交原文、Signal、关注、唤醒与对应游标"]
  T --> W["W1 消费持久唤醒"]
  W --> C["D3 指定租户和适配器，实时读取实例"]
  C --> O["核对项目、状态、观测时间和新鲜度"]
  O --> J["按本次证据和约定作出判断"]
  K["K1 本项目当时可读的约定版本"] --> J
  J -->|尚未到期| D["保存检查时刻"]
  D --> W
  J -->|读取失败或账号变化| V["记录待查并延后重试"]
  V --> W
  J -->|已关闭| S["静默"]
  J -->|到期且条件满足| I["E2 再核验授权与观测版本，投递本人一次"]
  I --> P["原版 SupaMec 会话列表 → 个人提醒 → 右栏判断依据"]
```

同一实例的多条通知各自保留 Signal 和原文锚点，共享一条项目关注及其回执。消息正文和卡片状态文案均不能填充业务条件。每次判断重新读取该实例，得到带归档编号的源观测；到期重查失败时保留待查状态。Core 意外退出后，已排检查从 SQLite 恢复，尚未送达的决定须重新核验。

个人回查复用现有 `Capability.get`、路由匹配和响应校验。回查编号按本人、项目、能力、实体记入 `personal_source_reads`；获准参与判断的字段随 Decision 快照保存。普通实体历史和 SSE 不发布这次回查。宿主可将仅限本人的适配器登记在 `personalWorker.capabilities`，使其只响应个人工作者的按需读取。订阅测试同时覆盖个人专用适配器和已显式开放公共查询的共享适配器。

原型处理启用绑定后收到的推送与回填。历史库里的旧行缺少可核对的连接器本人身份，本轮没有对这些行批量补发关注。关闭绑定或更换账号后，既有关注进入待查。绑定声明有实质修改时会形成新指纹，已有关注的迁移需要显式重绑。真实模板、权限及业务适配器需要在对应的 B/C/D 放行项中核对。

### 4.6 Obligation（已有，新增若干字段）

```ts
type Obligation = {
  id: string                     // hash(entityKey)，同一实体永远是同一条义务
  direction: 'owe_other' | 'owed_by_other' | 'waiting'
  category: Category
  title: string                  // 新增，行标题，来自 summary.title 或请求摘要
  counterparty?: string          // 新增，显示用
  conclusion: string             // 一句话结论，见 11.7
  systemOfRecord: string         // 'bpm' | 'lark-approval' | … | 'chat'
  entityKey: string
  dueAt?: string
  slaSec?: number
  pendingSince: string
  evidence: { kind: 'event' | 'observation' | 'reply' | 'manual' | 'rule'; ref: string }[]
  streams: Ref[]                 // 关联会话
  priority: 'P0' | 'P1' | 'P2' | 'P3'
  priorityReason: string
  conflict?: 'sor_still_active'  // 新增，见 Q5
  history: HistoryEntry[]
} & (
  | { state: 'pending_me' | 'waiting_other' | 'ignored' }
  | { state: 'done'; resolution: { kind: 'observation'; ref: string; terminal: true } | { kind: 'reply'; ref: Ref } | { kind: 'manual'; ref: string } }
  | { state: 'snoozed'; resumeState: 'pending_me' | 'waiting_other'; until: { time: string } | { condition: SnoozeCondition } }
)
type SnoozeCondition = { kind: 'entity_terminal'; entityKey: string } | { kind: 'reply_from'; participant: Ref; stream: Ref }
```

`done` 必须带 resolution。这是类型层面的约束，不是运行时检查，所以「没有证据的已完成」在代码里写不出来。

### 4.7 Episode（已有表，D1 起写入）

```ts
type Episode = { id: string; stream: Ref; from: string; to: string; events: number;
                 participants: Ref[]; openRequests: string[]; closedAt?: string }
```

同一会话里，相邻消息间隔不超过 30 分钟就属于同一个 Episode。空闲 14 天关闭。Episode 是模型分类的批次单位，也是 chief 组装上下文时的检索单位。

### 4.8 OutboundIntent（已有，新增字段）

```ts
type OutboundIntent = {
  idempotencyKey: string         // hash(obligation 或 chief 会话, target, op, 草稿版本)
  target: Ref
  op: { kind: 'send' | 'reply' | 'edit'; text: string; replyTo?: Ref } | { kind: 'react'; emoji: string; message: Ref } | { kind: 'markRead' | 'recall'; message: Ref }
  draftRevision: number          // 本人看到的草稿版本
  knowledgeRevisions: { id: string; revision: number }[]
  approved?: { draftRevision: number; audienceDigest: string; grantVersion: string }
  grant: string                  // 连接器授权版本
  state: 'draft' | 'approved' | 'submitted' | 'confirmed' | 'unknown' | 'denied' | 'unsupported'
  obligation?: string            // 新增，来自哪条义务
  provenance: Ref[]              // 新增，草稿用到的会话与实体，用于红线判定
  redLines: RedLine[]            // 新增，命中的红线
  degraded?: boolean             // 新增，经 lark-cli 降级发送
  receipt?: Ref
  deeplink?: string
  occurredAt: string
}
type RedLine = 'sensitive_disclosure' | 'business_write' | 'git_push_or_mr' | 'first_contact'
```

### 4.9 Rule 与知识记录（K1）

Rule 表达本人确认过的处理策略（§17）。K1 以迁移 008 新建知识版本与证据索引，T1 的通用 `facts` 表保留兼容。每个项目决定、事实或偏好可被独立查找，不要求先存在义务。

| KnowledgeClaim 字段 | 语义 |
|---|---|
| id、revision、supersedes、owner、scope | 存储不可变版本；scope 指定账号、受众及明确的项目 / 实体，适用范围改变要留下修订关系 |
| subject、kind、value、sourceRefs、authority | 明确决定、事实陈述或推断；每条引用指向不可变会话事件、观测或工件版本的段落 / 符号。记录来源在该事项上的角色 |
| validFrom、validTo、recordedAt | 前两项是业务生效时间，后一项是系统首次获得本版本的时间。晚到更正不能出现在此前的严格回放里 |
| status、visibility | 候选、已采信、已撤销及其受众。明确可追溯的来源经宿主核验可用于内部查证；主观推断、来源冲突或作用域不清只产出待消歧候选 |

文档证据使用文档 ID、修订号、段落锚点；代码证据使用仓库、提交、路径与符号或行范围。没有不可变版本的材料保存带摘要校验值的本地可见快照及位置。存储工件引用与知识记录分别执行可见范围检查。优先沿用旧 `engine/src/knowledge.ts` 已验证的文档 / 代码锚点样例，提取与新契约兼容的解析逻辑，Core 保持与旧库独立。

知识输入来自已接入会话、权威业务观测、本人选择的项目文档 / 代码工件和本人显式更正。初筛提取带锚点的候选；校验器复查证据可定位、来源角色有资格决定该事项、作用域相符，才设为已采信。来源未知、含糊或跨项目冲突时停在候选，等待补证或本人确认。

**已接通的项目文档来源。** 本机 Core 启动和定时刷新时，从本人选定的 Git 仓库读取已提交的 Markdown。宿主绑定本人、项目、文档、章节、事项与可读范围，并按实际修改该文件的提交核验决定权。解析器保留旧 Spy 的章节与一基行号，支持明确的等待小时数和宿主给定的枚举值。代写稿及未获证实的条款进入独立候选链。已核验的新版删掉约定或给出冲突值时，自动采信的旧值退出后续判断。本人已经更正过的条款继续采用本人版本，后到的文档值进入候选。

```mermaid
flowchart LR
  D["本人选择的已提交文档"] --> G["宿主核验项目、可读范围与版本决定权"]
  G -->|受信且条款明确| K["K1 约定版本 · 提交与原文行号"]
  G -->|代写或推断| C["待核对候选"]
  K --> W["重算本项目受影响的 Watch"]
  W --> J["到期重查业务状态并判断是否提醒本人"]
  J --> P["SupaMec 私人提醒 · 判断依据"]
  P -->|查看当时约定| Q["原生右栏 · 复核权限后展开历史原文"]
```

首次选择文档读取当前已提交的版本。后续刷新沿同一条首父历史补齐期间修改该文件的各版，按这次实际收到的时间一起入库。宿主可配置项目决策人的 SSH 公钥，Core 逐提交验签；也可对接既有版本核验服务。工作区未提交的改动不会成为知识。实现保留来源版本的精确摘录及行号，SupaMec 展开原文时重新读取引用的知识版本并复核当前权限。合成端到端回放以同一张卡片和业务记录比较签名文档中的 48 与 72 小时约定，同时检查关闭知识时的实际收件数。Git 来源的业务生效时间取提交时间，系统另记收到时间。其他带独立生效时间的来源可通过相同的工件接口接入。

按 `owner + scope + subject` 找候选，在 `asOf` 截断所知版本，再在当时已知的修订链上计算目标业务时点的有效版本。撤销也写一个新版本且带原因。Chief 可答“上周谁负责”和“上周我们当时知道谁负责”；两种问法的知识截止时间分别是今天和上周。知识版本对处理策略、外发权限的改变须经 §17 的规则流程及 §15 的门禁。

### 4.10 Settings（新增，D5）

```ts
type Settings = {
  initiative: 0                         // P1 固定为 0
  gate: 'default'                       // P1 固定，所有外发需要我点
  stop: boolean                         // 冻结写队列
  digestTimes: string[]                 // 默认 ['09:30', '14:00', '19:00']
  blockingThresholdHours: number        // 默认 24
  workHours: { days: number[]; start: string; end: string }   // 默认周一到周五 10:00–21:00
  oncallOnDuty: boolean                 // 影响 Oncall 发现频率
}
```

### 4.11 Watch 与 Decision（W1）

| 对象 | 必需字段 | 生命周期 |
|---|---|---|
| Watch | id、owner、scope、goal、entityRefs、knowledgeRefs、predicate、nextCheckAt、stopCondition、revision、status；可选 obligationRef | 本人交代、明确承诺或系统义务发起；依赖变化与到期唤醒；满足终止条件、被替代或手动撤销时停止 |
| Decision | id、triggerRef、asOf、scope、watchRef / obligationRef（均可空）、evidenceRefs、knowledgeRevisions、policyVersion、modelVersion（如使用）、options、choice、reason、nextCheckAt、effectRef（如产生） | 每次判断追加一条，保留实际选项和可公开的证据理由。可选 `silent / wait / verify / digest / remind_owner`。后续纠正或执行用引用连到原决定 |

`silent` 表示当前无须干预，`wait` 必须记录重查时刻或新事件条件，`verify` 指定只读查证。期限、权限、受众、依赖版本都由 Core 核验；模型候选本身没有执行权。

## 5. 存储设计

### 5.1 总体

- 单个 SQLite 文件，用 Node 内置 `node:sqlite`。开启 WAL、`synchronous=NORMAL`、外键约束。
- 只有一个进程、一个连接写入。所有写入都在事务里完成。读取走同一个连接，`node:sqlite` 是同步 API，不存在并发写冲突。
- 每张表都有两个时间。`occurred_at` 或 `source_updated_at` 是业务发生时间，`recorded_at` 是写入时间。不做完整的双时态。
- 每张表都有一列 `data` 存整行 JSON，外加少量用于查询的索引列。读取时用 zod 解析 `data`。表结构变化只在需要新索引时才发生。

### 5.2 表

**v1（已有，T1）**

| 表 | 用途 | 关键列与索引 |
|---|---|---|
| conversations | 规范会话 | ref 主键 |
| participants | 参与者 | ref 主键 |
| stream_alias | 会话别名到规范 ref | alias 主键，canonical 索引 |
| cursors | 每个连接器每个流的续传游标与水位 | (connector, stream) 主键 |
| gaps | 已知缺口 | (connector, stream, from, to, reason) 主键 |
| events | 原始事件档案，只追加 | id 主键；(stream, kind, occurred_at) 索引 |
| events_fts | 全文索引，trigram 分词 | 插入触发器同步 |
| observations | 观测日志 | (entity_key, occurred_at) 索引 |
| entities | 实体当前状态投影 | entity_key 主键 |
| capability_runs | 每次查询的结果摘要 | (capability, query, id) 索引 |
| obligations | 义务当前状态 | id 主键 |
| obligation_history | 义务状态历史 | (obligation_id, data) 唯一 |
| outbound_intents | 外发意图 | idempotency_key 主键 |
| episodes | 会话片段 | id 主键 |
| rules | 规则 | id 主键 |
| facts | T1 通用预留记录，K1 的版本化知识由 008 保存 | id 主键 |

**新增迁移（编号预先分配，避免并行 PR 冲突）**

| 迁移 | PR | 内容 |
|---|---|---|
| 002 | D1 | `signals(id, kind, category, entity_key, data, occurred_at, recorded_at)`，索引 entity_key；`signal_events(signal_id, event)` |
| 003 | D2 | `obligations` 增加 entity_key 唯一索引与 state 索引；`obligation_inputs(input_key 主键, obligation_id, data, occurred_at, recorded_at)` 记录 reducer 已处理的输入，保证幂等 |
| 004 | D5 | `settings(key 主键, data, recorded_at)`；`episodes` 增加 (stream, to) 索引 |
| 005 | E1 | `outbound_intents` 增加 (state, occurred_at) 索引与 obligation 列 |
| 006 | E2 | `push_log` 按 owner 和稳定通知 ID/游标分页；持久化 decisionId、可选 obligationId、渠道、级别和去重键 |
| 007 | E3 | 已实现为 `024-ignore-rules`（依赖 017）。`ignore_rules` 保存版本、状态和规范谓词，删除只隐藏；`ignore_rule_baseline` 记录启用时该项目已知的全部事项 ID；`ignore_rule_effects` 以 (owner, item) 为主键，只记首个作用；`ignore_rule_requests` 按 requestId 保存回执，用于重放 |
| 008 | K1 | `knowledge_claims` 主键 (id,revision)，记录有效时间与记录时间；`claim_sources` 关联不可变工件 / 事件 / 观测引用；按 owner、scope、subject、recorded_at 检索 |
| 009 | W1 | `watches`、`watch_dependencies`、`wake_jobs` 和 `decisions`；按待重查时刻、依赖实体或知识版本查找；每条触发版本与关注版本生成唯一工作键，Decision 保留其输入引用 |

实施分支进一步拆出 `009-watch-inputs`，保存实际参与判断的观测与输入快照，依赖 `008-knowledge` 和 `009-watch`。`010-knowledge-boundaries` 保存已获知知识将来生效或到期的时刻。宿主按最早持久化时刻唤醒，跨进程重启时恢复。这样，今天才登记、明天生效的更短约定也会在明天重判。

### 5.3 迁移机制

T1 用 `PRAGMA user_version` 记录版本。A1 合入时先引入 `schema_migrations(id, applied_at)`：验证已有 v1 库的初始结构后标记 `001-core`；空库执行 001 并登记。每个迁移在一个事务内完成 DDL 与 ID 登记，启动时查已应用 ID 集合，按已注册的依赖和编号依次执行缺失项。故 008 可以先于独立的 002–007 落地；随后补入低编号迁移，重启不漏迁或重跑。009 显式依赖 008。

### 5.4 五层记忆在库里的位置

| 层 | 内容 | 表 | 写入规则 |
|---|---|---|---|
| Working | 一次回答或一次分类的上下文 | 不落盘 | 按 token 预算现场组装 |
| Hot | 实体当前状态 | observations、entities | 每条带新鲜度窗口，过期先重查 |
| Warm | 义务、片段、信号、关注与决定 | obligations、obligation_history、episodes、outbound_intents、signals、watches、decisions | 状态机及可回放的判断驱动 |
| Knowledge | 可修订的项目知识、事实、偏好与生效规则 | knowledge_claims、claim_sources、rules、rule_matches | 来源、时间、适用范围决定可否采信；授权或长期规则经本人确认 |
| Archive | 原始事件 | events、events_fts | 只追加，永不过滤，永不删除 |

### 5.5 增长与保留

- **事件。** gold 窗口 3 天 7,024 条消息（已测），约每天 2,300 条，一年约 85 万条。按每条 2 KB 估算约 1.7 GB 一年（猜测）。事件永不删除。
- **观测。** T1 的 `record` 每次查询都追加一行（读代码确认）。BPM 每 15 分钟查一次、每次 30 个实体，一天就是 2,880 行（猜测）。C0 改为「字段没变时不追加新行，只刷新 entities 的 `last_confirmed_at`」。观测日志因此只记录变化和错误，引用关系不受影响，因为新鲜度只看投影上的确认时间。
- **capability_runs。** 保留 30 天。

### 5.6 全文检索

`events_fts` 用 FTS5 的 trigram 分词器，适合中文子串检索。trigram 要求查询词至少 3 个字符，所以 1 到 2 个字的查询改用 `LIKE` 扫描最近 30 天。chief 的检索工具和 ⌘K 搜索都走这里。

## 6. Source 协议

### 6.1 接口（已有，T1）

```ts
interface UserSessionConnector {
  me(): Promise<{ owner: Ref; grantVersion: string }>
  resolve(alias: Ref): Promise<Ref | null>
  streams(page?: string): Promise<Page<Ref>>
  probe(target: Ref): Promise<Probe>
  status(): Promise<{ link: 'online' | 'degraded' | 'offline' | 'revoked' }>
  watch(cursor?: string, signal?: AbortSignal): AsyncIterable<Change>
  backfill(stream: Ref, from: string, to: string, page?: string): Promise<Page<Change>>
  write(target: Ref, op: Op, idempotencyKey: string, grant: string): Promise<WriteResult>
  reconcile(idempotencyKey: string): Promise<WriteResult>
  revoke(): Promise<void>
  conversation?(ref: Ref): Promise<Conversation | null>
  participant?(ref: Ref): Promise<Participant | null>
}
type Page<T> = { items: T[]; next?: string; gaps: { from: string; to: string; reason: string }[] }
type Probe = {
  live: 'push' | 'poll' | 'none'
  history: 'range' | 'snapshot' | 'none'
  actions: Partial<Record<'send' | 'reply' | 'edit' | 'react' | 'markRead', 'user' | 'deeplink'>>
}
type WriteResult = { state: 'confirmed'; receipt: Ref } | { state: 'unknown' | 'denied' | 'unsupported'; deeplink?: string }
```

### 6.2 每个方法的语义

| 方法 | 语义 | 不变量 |
|---|---|---|
| me | 当前登录的本人 | 同一授权下 owner 不变。授权变化时 grantVersion 变化 |
| resolve | 把别名映射到规范会话 | 未知别名返回 null，不抛错 |
| streams | 列出我能看到的会话，分页 | 只返回会话 ref，详情走 conversation |
| probe | 某个会话支持什么 | 内核不预设能力。保密群可能 history 为 none，edit 可能只能 deeplink |
| status | 连接状态 | 只报告事实，不重连。重连由 SourceRunner 决定 |
| watch | 实时事件流 | 按接收顺序产出。允许重复，内核按 id 去重。游标过期抛 WatchCursorExpired |
| backfill | 取一个时间窗内某个会话的历史 | 必须显式返回缺口。内核永远不假设「已经 100% 补齐」 |
| write | 以本人身份执行一个动作 | 同一幂等键最多生效一次。只有确认真的发生了才返回 confirmed |
| reconcile | 回读一次写入的结果 | 只读，绝不重发 |
| revoke | 撤销授权 | 之后 status 返回 revoked |

### 6.3 实时与回补的交接

SourceRunner 的连接过程如下（读 `core/sources.ts` 确认）。

1. 先打开 watch，新到的事件放进缓冲区，暂不入库。
2. 登记本人，分页列出全部会话，逐个 resolve 成规范 ref。
3. 对每个会话从检查点回补。起点是「上次水位减 60 秒」。60 秒的重叠保证边界上的消息不会漏，重复的部分由主键吸收。
4. 回补完成后，按接收顺序把缓冲区里的事件入库。
5. 之后进入实时模式，每条事件直接入库。

有三处需要在 B1 修正或补充。

- **首次连接的起点。** 当前代码在没有检查点时从 1970 年开始回补（读代码确认）。接真实 larkx 会回补全部历史。B1 增加 `backfillHorizon`，默认 14 天。
- **缓冲上限。** 回补很长时，缓冲区可能很大。上限设为 10,000 条，超出后丢弃缓冲并记一个缺口，等回补结束后用这个缺口再补一次。
- **游标过期。** 连接器抛 `WatchCursorExpired` 时，SourceRunner 不带游标重新订阅，并依靠回补的重叠补上中间的事件。

每 5 秒检查一次 status。上一轮出错、或者状态变为 offline 与 revoked 时断开。状态为 online 或 degraded 且没有会话时重新连接。每次状态变化都发 SSE `connector.status`。

### 6.4 连接状态与 UI

| link | 含义 | UI |
|---|---|---|
| online | 正常 | 顶栏「larkx 在线」 |
| degraded | 能用但有问题，例如 watch 断了在重连，或发送走了降级通道 | 顶栏黄色「降级」，悬停看原因 |
| offline | 连不上 | 顶栏红色「离线」，账本照常可用，查证时间会变旧 |
| revoked | 授权失效 | 顶栏红色「需要重新登录」，给出登录命令 |

### 6.5 契约测试套件

`core/test/connector-contract.ts` 是一组和具体平台无关的测试。任何连接器都要通过它。它覆盖这些行为。

- 身份稳定，会话可以多页列出。
- watch 按事件时间产出，保持顺序，可以从游标之后严格续传。
- backfill 在封闭时间窗内分页，并报告缺口。
- write 的幂等键只生效一次，本人的回显出现在 watch 里，reconcile 能回读，revoke 之后 status 为 revoked。
- 连接状态的变化被正确报告。

回放连接器、larkx 连接器、lark-cli 连接器都跑这一套。P3 的 Slack 连接器也跑这一套。

### 6.6 新增一个 Source 需要做什么

1. 在 `core/connectors/<name>/` 实现上面的接口。
2. 写一个规范化器，把平台消息转成 `Change` 与内容块。
3. 用录制的平台数据跑契约套件。
4. 在配置里登记。

内核不改一行。下表说明 Slack 和 P4 的同伴分身怎样映射到同一套契约，用来检验协议是否足够通用。

| 契约概念 | 飞书 larkx | Slack（P3） | 同伴分身（P4） |
|---|---|---|---|
| 会话 | chat_id | channel / DM id | 组会话或一对一会话 |
| 消息 id | msg_id | ts | 消息 id |
| 话题 | root_id | thread_ts | 话题 id |
| 机器人 | 识别出的 bot 发送者 | bot_id | `authorKind = 'agent'` |
| watch | listen | Socket Mode 事件 | 组仓库的推送或长连接 |
| backfill | history | conversations.history | 组仓库历史 |
| write | send、reply | 用户 token 的 chat.postMessage | 写组会话 |
| 平台差异 | 回执与回显 | 无原生幂等键，靠 client_msg_id | 消息自带幂等键 |

## 7. 飞书连接器（larkx）

### 7.1 larkx 能做什么

larkx 以我的飞书客户端身份工作，发出的消息对方看到的就是我本人。Node 包装层 `@byted/lark-chat-ops` 0.3.0 暴露了下面这些方法（已测，读 `index.d.ts`）。

| 方法 | 用途 | v2 用在哪里 |
|---|---|---|
| me、login | 当前账号、扫码登录 | me |
| chats | 会话列表，含 chatId、name、type、lastPosition | streams、conversation |
| listen | 实时事件，含 messageId、chatId、senderId、direction、text、type、position | watch |
| history | 服务端历史，含 msg_id、from_id、content、position、anchor、msg_type_name | backfill、取完整内容 |
| messages | 本地库里的消息，含 direction | reconcile、取完整内容 |
| send、reply | 以本人身份发消息、回复 | write |
| search、openDirectChat | 按名字找人或群、打开单聊 | 起草时选目标 |
| recall | 撤回自己已发的消息 | B2 进入 Intent，回读目标消息的撤回状态 |
| forward、download | 转发、下载附件 | SupaMec 聊天能力矩阵逐项验收，投影为平台可用动作 |

两点限制会影响设计。

- **listen 事件里只有文本摘要**，没有卡片结构。所以收到事件后要用 position 再取一次完整内容。
- **包装层没有已读和表情**。底层 LarkAgentX 的 Python 客户端有 `mark_read` 和 `add_reaction`（此前读源码确认）。v2 用一个很小的 Python 桥调用它们（7.7）。编辑消息在两层都没有，只能给 deeplink。

larkx 本地库的消息表有 msg_id、chat_id、chat_name、chat_type、root_id、parent_id、sender_id、sender_name、msg_type_name、content、content_data、position、create_time、direction 等列（已测）。`create_time` 是秒级时间戳（已测）。同一秒内的先后用 position 排序。

### 7.2 传输层

- 每个账号一个 `createLark({ account, python })` 实例。账号名和 Python 路径来自配置。
- larkx 的 Python 子进程由包装层管理。listen 的迭代器结束或抛错时，连接器把 status 报为 degraded，SourceRunner 在下一次检查时重连。重连间隔从 5 秒开始指数退避，上限 60 秒。
- 所有对 larkx 的调用都有超时。读 10 秒，写 15 秒。

### 7.3 身份与会话

- **本人。** `me().userId` 映射为 `ref:feishu/<tenant>/participant/<userId>`。
- **会话类型。** larkx 的 chat_type 为 1 是单聊，为 2 是群（已测，副本里分别有 53 个和 143 个）。单聊的标题用对方的名字。
- **参与者。** 显示名来自消息里的 sender_name 和会话成员信息。
- **机器人识别。** 本地库里没有「是否机器人」这一列（已测）。判断顺序是三步。一是发送者在识别器注册表的机器人名单里。二是发送者只发过卡片和系统消息。三是名字以「机器人」「Bot」「助手」结尾。这是推断，A4 用全窗口数据核对误判率。
- **别名。** 部分卡片里带有 OpenAPI 的 `oc_` 会话 id（已测）。larkx 的消息里没有 OpenAPI 的 `om_` 消息 id（已测）。旧 Spy 的 `engine/src/sensors/lark-chat-ops.ts` 已把数字会话 ID 作为主键，可复用这个约定。旧 `feishu-sync.ts` 会把唯一同名私聊的配对写入 `metadata.numeric_chat_id`，旧 Twin 的会话栏也会用标题折叠私聊。迁移时这两个值只提供候选。曾经显示在同一行不能证明两边是同一位收件人。官方会话和消息标识的来源见[飞书群组概述](https://open.feishu.cn/document/server-docs/group/chat/intro)和[消息资源](https://open.feishu.cn/document/server-docs/im-v1/message/intro)。所以 `oc_` 到 larkx 会话 id 的映射要靠别的办法。B1 的第一步用原型比较三种做法。第一种用 larkx 的 search 按群名查。第二种用 lark-cli 按 `oc_` 查到群名，再和 larkx 的 chats 列表对上。第三种是同一条消息同时被 larkx 和 lark-cli 看到时，从对账键（见第 8 节）推出映射。

**SDK 0.3.0 核对。** `history("oc_synthetic", {count:1})` 在发起传输之前返回 TypeError。旧 Spy 的 `resolveNumericChatId` 优先读已保存的数字 ID，另外能用单聊的唯一同名候选定位；这个名称候选无法证明两个来源里的会话是同一个。当前实现只把经过 SDK 校验的数字 ID 作为正式后台摄入的会话标识。SupaMec 的官方账号阅读接口继续使用 `oc_`。跨来源映射需要可复核的证据，未确认同一身份时分别保留两个来源。

### 7.4 实时 watch

1. `listen()` 产出 `MessageEvent`。
2. 用事件里的 chatId 和 position 调 `history(chatId, { start: position, count: 1 })` 取完整内容，按 msg_id 核对。取不到时退回 `messages()`。具体调用方式在 B1 原型里确认。
3. 规范化成 `Change`，`cursor` 设为该会话的 position。
4. listen 没有续传游标。所以 watch 忽略传入的 cursor，断线期间的消息靠回补的重叠补上。

**已接通的后台路径。** 在正式启动器的 `larkx` 配置中选账号及会话。Core 独立于 SupaMec 运行。账号、地区、本人数值 ID 与会话范围绑定到连接器；可以枚举 SDK 目录全量，也可以明确配置会话。原生窗口能在冷启动扫描期间打开。下面的箭头表示数据真正经过的接口。

```mermaid
flowchart LR
  SDK["本人 SDK · listen／history"] --> S["FeishuReadConnector<br/>核对账号、会话与消息 ID"]
  S --> R["SourceRunner<br/>实时收取／历史回补／缺口"]
  R --> DB["本机私人 SQLite<br/>消息、来源、历史检查点"]
  DB --> W["卡片 Signal → Watch"]
  W --> B["读取本人当前审批节点"]
  K["签名项目约定／本人更正"] --> D["Decision<br/>等待、复查、提醒本人"]
  B --> D
  D --> P["SupaMec 原有个人提醒 → 判断依据"]
  P --> E["原群卡片／审批实例／知识版本"]
  R --> Q["本人来源状态"]
  Q --> P
```

当前用户会在同一条个人提醒状态行看到实时采集断开、正在核对历史、或尚待回补的区间数。正常时该行收起。启用该源后，数据库会持久标记为私人归档；历史消息、目录、账本及公共 SSE 入口都停止提供共享视图。本人提醒引用原文时按来源和业务权限复核。打开卡片或翻到相邻原文时，Core 按服务端位置复读，对齐消息 ID、作者、时间和正文；撤回、改文和同一位置的冲突都会隐藏旧正文。

同一条合成群卡、同一份审批查证和同一项签名约定提供四组实验的共同起点。知识读取开启时，48 小时约定在第 48／50／72 小时累计提醒为 1／1／1，主人改成 72 小时后为 0／0／1。保留库里相同知识和更正，单独关闭判断时的知识读取，两组都变成 0／0／0。测试对比四份初始证据指纹，并检查决定和真实投递表。

### 7.5 回补

- `history(chatId,{count:1})` 取得服务端最新位置。每次扫描固定上界，按 position 分页，在原始发生时间的闭区间内归档。目录里的 `lastPosition` 只用于展示或选样。相邻位置的发生时间可能倒序；当前实现扫描固定范围来避免跳过这类记录。位置稀疏、时间缺失或单页失败时保留可核验的相邻消息，并记录覆盖缺口。
- 首次归档最近 14 天。恢复时覆盖上次完整检查点前 60 秒；连接保持在线也会重试未填补的区间。实时收取可以与冷扫描并行，实时消息提交时保留独立的历史覆盖进度。大群的首次及重复位置扫描耗时仍需按 B1 的全目录门槛测量。
- **本地缓存与服务端不一致。** 本机对一个已授权会话复核了服务端全部 60 个位置，14 天窗口内有 60 个不同 ID，均已归档。SDK 本地快照含 6 个 ID，其中 2 个可对应服务端消息，另 4 个也在窗口内、没有正数位置，逐 ID 检查完整服务端历史仍无对应项。当前读取路径把这 4 个发生时间记成待核验区间。SupaMec 的原状态行会显示「本地消息待服务端核对」。没有服务端确认的缓存正文不会生成消息、卡片 Signal、Watch 或提醒。服务端以后出现同一 ID 时按服务端的时间归档并重新判断。每次比较的本地样本上限为 500 条，达到上限标记本地覆盖待补。
- **有界实测。** 双端对账另观测 1805 秒。SDK 本地新增 0 个 ID，服务端新增 0 个 ID，双方各缺失 0。实时流中断 60 秒后重新连接，中断区间遗留缺口为 0。本窗口没有可测量的实时入库延迟样本。之后用交付代码另做 184 秒同路径短测，覆盖最终账号锁与服务端字段核验的启动路径。
- 某个会话的历史接口报错，或会话是保密群取不到历史时，probe 返回 `history: 'none'`，SourceRunner 为这个会话记一个缺口。缺口会显示在设置页的连接器状态里，也会交给 lark-cli 补洞（第 8 节）。

### 7.6 规范化

gold 窗口内各类消息的数量如下（已测）。规范化器必须覆盖全部类型。

| msg_type_name | 入站 | 出站 | 转成 |
|---|---:|---:|---|
| POST | 2,979 | 9 | text 块。富文本段落里的文字、链接、@ 分别变成 span |
| TEXT | 1,725 | 140 | text 块，@ 变成 mention span |
| SYSTEM | 1,182 | 0 | system 块，作者为系统参与者 |
| CARD | 794 | 0 | card 块（下文） |
| IMAGE | 107 | 9 | image 块 |
| STICKER | 46 | 0 | text「[表情]」 |
| MERGE_FORWARD | 11 | 0 | 每条内层消息一个 quote 块，取不到内层时写 system「[合并转发 N 条]」 |
| FILE | 6 | 0 | file 块 |
| SHARE_CALENDAR_EVENT | 5 | 0 | card 块，字段为时间和地点 |

**卡片解析。** larkx 的卡片内容是「[卡片] 标题」后接一段 JSON（已测，原型就是这样解析的）。解析步骤如下。

1. 拆出标题和 JSON。优先用 content_data，没有时用 content 里的 JSON。
2. 遍历 JSON 树。`plain_text`、`markdown`、`lark_md` 节点的 content 收为正文行。`at` 节点收为 mention。`a` 节点、带 url 的按钮和 `multi_url` 收为链接。形如「标签：值」的列收为字段。
3. 去掉行首的图标和表情，去重，丢掉和标题相同的行。
4. JSON 解析失败时，用正则抽取所有 `"content":"…"` 字符串作为正文行。
5. 任何情况下都不把 JSON 原文放进块里。未知模板只是字段少一些，不会抛错。

**撤回、表情、已读。** listen 是否推送撤回和表情事件尚未确认（未知）。P1 的推导不依赖它们。回补时看到内容变为撤回占位的消息，产出 `message.recalled`。

### 7.7 写入

| 动作 | 实现 | 确认方式 |
|---|---|---|
| send | `send(chatId, { markdown }, { mentions })` | 回执 messageId，再等 watch 里出现同 id、方向为 out 的消息 |
| reply | `reply(chatId, messageId, content, { inThread })` | 同上 |
| react | Python 桥调用 `add_reaction` | 桥返回成功，并在回补中看到 |
| markRead | Python 桥调用 `mark_read` | 桥返回成功 |
| recall | 本人对自己的目标消息逐次批准，交由支持撤回的 Source | 以确定回执或回读到目标撤回状态为准；未知进入对账 |
| edit | 不支持 | 返回 unsupported 与打开原会话的 deeplink |

写入流程如下。

1. 门禁（第 15 节）已经把意图置为 `submitted` 并落库，然后才调用 transport。这是预写日志，崩溃后可以知道「可能已经发出」。
2. 拿到回执后等回显，最多 10 秒。等到就返回 confirmed。
3. 超时或调用本身抛错时，调用 `reconcile`。它用 `messages(chatId, { limit: 20 })` 回读。按账号、目标、动作和唯一回执核对；撤回等状态类操作可核验目标消息的相应变化。同文本的多条消息无法唯一识别时保持 unknown。
4. 仍然找不到就返回 unknown。只有 transport 明确返回权限错误时才返回 denied。
5. 任何情况下连接器都不自动重发。

**Python 桥。** `core/connectors/feishu/bridge.py` 是一个只有几十行的脚本。它用同一个 `LARK_CHAT_PYTHON` 和同一个账号目录导入 LarkAgentX 的客户端，从 stdin 读一条 JSON 命令，往 stdout 写一条 JSON 结果。它只接受 `mark_read` 和 `add_reaction` 两个命令。

### 7.8 降级发送

larkx 离线时，发送可以改走 `lark-cli im +messages-send --as user`。前提是目标会话有已知的 `oc_` 别名，否则返回 unsupported 并给出 deeplink。降级发送的意图标 `degraded: true`，账本页头及对应动作回执显示降级。确认方式是 lark-cli 回读该会话最近的消息。这条命令只出现在 `write`/`fallback` 文件里，不进只读命令注册表。

### 7.9 单一监听者

每个地区与数值账号共用一把由内核释放的本机 SQLite 写锁。两个 Core 使用同一账号时，竞争者在调用 SDK 监听前返回。macOS 正式启动路径先检查旧 Spy 的 launchd 任务。SDK 自身与旧 SupaMec Feed 的跨进程互斥仍需在切换环境实测；U3/F1 明确停用旧 Feed 后再接管该账号。原生窗口只连接 Core。

## 8. lark-cli 降级 Source

spec 把「IM 服务端交叉核对」列为能力适配器。它产出的是消息，不是实体状态，所以本方案把它实现为一个 Source，走同一份连接器契约（Q7）。

```mermaid
flowchart LR
  L["larkx 数字会话<br/>服务端位置与秒"] --> C["双端各出现一次的原文 + 同秒"]
  A["官方会话 oc_"] --> H["官方历史 GET<br/>消息 om_ 与毫秒"]
  A --> F["SupaMec 会话展示页<br/>同一 om_ 的位置"]
  H --> C
  F --> V["复核两端正数位置"]
  C --> V
  V --> R["有界核对报告<br/>保留冲突与样本边界"]
  B["经独立确认的会话对应"] -. "后续 B3" .-> S["在已知会话中回补与去重"]
```

- **只回补，不实时。** 它不实现 watch。用途有三个。一是 larkx 报告缺口时补洞。二是评测时做「只有 lark-cli 消息」的降级回放，量出召回损失。三是每天一次覆盖率核对，比较最近 24 小时 @我 的消息在两边的数量。
- **读取入口。** 展示历史使用 `im +chat-messages-list`。精确对时使用固定用户身份的官方 `GET /open-apis/im/v1/messages`，校验会话、分页大小与游标。补洞的时间窗口和 `im +messages-search --is-at-me --start --end` 的日覆盖核对按 B3 后续验收。
- **规范化。** OpenAPI 消息有自己的格式。`feishu-cli/normalize.ts` 把它转成同样的内容块，卡片部分复用 `feishu/card.ts`。
- **跨 id 空间去重。** lark-cli 的消息 id 是 `om_`，发送者是 `ou_`，larkx 都是纯数字，没有交集（已测）。先确认会话别名，再以来源发生时间及精度、类型和纯文本摘要寻找候选。同一秒的两条「收到」在两个系统里都可能出现。B3 只合并能证实的一对一映射，原始来源 ID 和依据须可追溯。候选冲突时分别归档，保留不确定性用于召回对账。
- **两条历史怎样对时。** 本机样本里 `+chat-messages-list` 的展示时间只到分钟。对同一会话调用官方历史 GET，原始 `create_time` 保留毫秒，可向下取整与 larkx 的秒比较。以官方同一 `om_` 对齐展示页内的位置后，还能核查两端位置。2026-12-04 的一次有界读取中，两边各取 50 条，分别有 8 条和 2 条可比普通文本。仅 1 条满足秒、原文和正数位置三项一致。两边都有更多历史，该结果作为候选证据，写入的永久别名为 0。执行入口为 `core/tools/eval/feishu-alias.ts`。[官方历史消息接口](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list)
- **会话合并。** lark-cli 看到一个还不知道 larkx id 的 `oc_` 会话时，先用 `oc_` ref 作为规范 ref 建会话。之后学到映射时，执行一次合并，把别名和事件改指向 larkx 的规范 ref。合并在一个事务里完成，并写入历史。

## 9. Capability 协议与适配器

### 9.1 接口

```ts
interface Capability {
  descriptor: {
    name: string                    // 命名空间内唯一的能力名，内置和可信团队扩展均以注册描述接入
    entityTypes: string[]
    queries: DiscoveryQuery[]
  }
  discover(queryName: string): Promise<Observation[]>   // 列出「我名下的 X」
  get(entityKey: string): Promise<Observation>          // 查单个实体
}
type DiscoveryQuery = {
  name: string
  intervalSec: number               // 工作时段频率
  offHoursIntervalSec?: number      // 新增（C0），非工作时段频率
  freshness: Freshness              // 发现结果的默认窗口；单个实体按自身状态覆盖
}
```

适配器只做两件事。拼命令，解析输出。子进程、超时、并发、错误归类、录制回放都由执行器负责。

### 9.2 执行器

**命令注册表。** 每条命令都是一条完整的 argv 语法，只有尖括号里的操作数可变，每个操作数有自己的正则。`core/adapters/commands.ts` 已从旧 Spy 的 T2 录制器（`82cc1a8`）迁入。录制器和在线适配器共用这份命令表。下表列出原录制命令；个人宿主另按账号和项目约束在线查询。

| 名称 | 语法 |
|---|---|
| bpmList | `bytedcli --json bpm ticket list --my-actionable --page <page> --page-size 50 --max-pages 1 --limit 50` |
| bpmGet | `bytedcli --json bpm ticket get --ticket-id <number>` |
| approvals | `lark-cli approval tasks query --topic 1 --page-size 100 --as user` |
| instance | `lark-cli approval instances get --instance-code <instance> --as user` |
| myRisks | `bytedcli --site cn --json security-fde risk list --scene delivery --mine --all` |
| risk | `bytedcli --site cn --json security-fde risk get --scene delivery --risk-id <risk>` |
| flows | `bytedcli --json oncall flow list --assigned-to-me --solved=false --page <page> --page-size 50` |
| flow | `bytedcli --json oncall flow get --id <number>` |
| versions | `bytedcli --json scm repo version list <repo> --page-size 30` |
| review | `bytedcli --json codebase search mr --reviewer @me --status open --review-status pending --page-size 100` |
| authored | `bytedcli --json codebase search mr --author @me --page-size 100` |
| mr | `bytedcli --json codebase mr get -R <repo> <number>` |
| chat | `lark-cli im +chat-messages-list --chat-id <chat> --start <start> --end <end> --page-size 50 --as user` |
| mentions | `lark-cli im +messages-search --is-at-me --start <start> --end <end> --page-all --page-limit 40 --page-size 50 --as user` |

分页命令可以在末尾追加 `--page-token <cursor>`，游标本身也要通过校验，不能以 `-` 开头，不能含空白和控制字符。

**在线查询与私有回放共用一条业务解析路径。** 宿主固定飞书 profile，或固定 Codebase 用户、租户、项目及仓库。注册表验证完整命令及操作数，包含审批、会话历史及精确的历史消息 GET。Codebase 对候选评审人逐个核对有效标记。投递前另查一次当前实体与权限。

```mermaid
flowchart TD
  scope["本人启用的账号、项目和仓库"] --> grammar["旧 Spy 录制器的只读命令表"]
  grammar --> cli["受限 CLI 子进程"]
  grammar --> pool["Codebase MCP 会话，每个会话串行读评审名单"]
  cli --> parse["按同一来源契约校验身份、实体和业务状态"]
  pool --> parse
  cli -. "显式录制" .-> raw["本机私有 JSONL"]
  raw --> replay["按完整 argv 与调用顺序回放"]
  replay --> parse
  parse --> watch["Watch 结合当时有效的项目约定判断何时复查"]
  watch --> verify["到点重新确认责任、证据和可见性"]
  verify --> ui["SupaMec 原生个人提醒与证据右栏"]
```

**执行与并发。** CLI 通过 `spawn` 传入独立 argv，保留旧 Spy 的进程组超时回收。飞书在线读每次限 8 秒、2 MiB，Codebase 常规读限 30 秒、8 MiB，旧录制器沿用 120 秒、64 MiB。CLI 子进程与 MCP 会话共用 3 个执行槽。Codebase 一页至少 4 条合格候选且本机 bytedcli 支持受限 MCP 时，最多开 3 个会话，每个会话在读取前后核验同一账号与租户。较小批次及旧版 CLI 走逐条查询。任何一条名单缺失或身份不一致，整页查证失败。

**错误展示。** 适配器返回类型化业务状态。超时映射为 `timeout`，已识别的实体缺失映射为 `not_found`，飞书缺权时带上经核对的读取 scope。启动失败、输出超限或无法识别的响应返回 `unavailable`。界面只呈现状态及可采取的动作；原始诊断仅可进入显式启用的私有录制。

**回放。** MR 录制器用 SHA-256 对 JSON 数组 `[command, ...argv]` 取键，同一键的多次响应按录制顺序消费。旧包缺少摘要时从原 argv 重算；带有摘要的行必须匹配。命令越界、摘要冲突、未命中或响应耗尽均中止此次回放。回放复用生产能力的项目配置与解析器，期间产生的在线命令数必须为零。公共验收报告只保留计数、耗时和一致性结果。

### 9.3 实体键

| 实体类型 | 实体键 |
|---|---|
| bpm.ticket | `ref:bytedance/bpm/entity/<ticket_id>` |
| lark.approval_task | `ref:feishu/<tenant>/entity/approval:<instance_code>` |
| security.risk | `ref:bytedance/security-fde/entity/<risk_id>` |
| bytesoc.risk | `ref:bytedance/bytesoc/entity/<risk_id>`（只来自卡片，暂无查询能力） |
| oncall.flow | `ref:bytedance/oncall/entity/<flow_id>` |
| scm.version | `ref:bytedance/scm/entity/<repo>@<version>` |
| codebase.mr | `ref:bytedance/codebase/entity/<repo>!<iid>` |

识别器从卡片里抽出的实体键必须和适配器给出的完全一致，这样事件路径和发现路径才能落到同一条义务上。两边共用 `core/adapters/keys.ts` 里的键构造函数。

### 9.4 六个适配器

**BPM 工单（C1）**

- 发现用 bpmList，分页取全。单实体用 bpmGet。
- 生命周期。状态为已通过、已拒绝、已撤回、已完成时为 terminal，其余为 active。
- 轮到谁。当前审批人里有我时 waitingOn 为 me。
- 新鲜度。active 15 分钟，关联义务 4 小时内到期时 5 分钟。terminal 7 天。发现频率工作时段 15 分钟，其他时段 60 分钟。
- 已知情况。可操作列表里有 26 张 2024 年的旧单（标注时已测，G015）。它们确实还挂在我名下，但多数已无人等待。优先级规则把超过 90 天且 14 天内无人追问的单定为 P3，UI 把它们收进「陈年待办」一组，不和今天的审批混在一起。

**飞书审批（C2）**

本地实现 `core/adapters/lark-approval.ts` 沿用旧 Spy `refreshLarkApprovalProbe` 的本人实例查询和“单据状态／本人节点”区别，使用当前 CLI 的 `ok`、`identity` 和 `data` 信封。按精确 Open ID 识别本人，校验实例与审批定义。单据仍在流转时，本人已转交和本人仍有待审节点会得到不同判断。同名用户和未知状态均不能成为提醒的依据。

```mermaid
flowchart LR
  A["本人审批中心 · 已配置的审批定义"] --> B["按页读取本人待办"]
  B --> C["按账号、项目、实例登记关注"]
  M["已配置的聊天卡片来源"] -->|同一项目目标和实体共用关注| C
  C --> D["读实例 · 对照项目、本人节点、发起时间"]
  K["项目签名文档中的审批时限"] --> W["Watch 计算何时提醒本人"]
  D --> W
  W -->|到期| R["投递前再查本人节点与授权"]
  R -->|仍待本人处理| P["SupaMec 个人提醒 → 判断依据 → 业务查证"]
  R -->|单据已结或已转交| S["停止本次投递，再查最新状态"]
  B -->|缺少读取权限| U["个人提醒显示缺少的 scope"]
```

独立审批入口通过 `npm run core:approvals -- --config FILE` 启动，仅轮询所选的业务待办，不需要打开聊天监听。查询失败不会把原待办判成已处理。完整列表里某项消失只唤醒该关注，关单要由实例查证。SQLite 在同一事务中登记列表变化和唤醒；重启与重复分页按实体去重。SupaMec 打开旧决定时重新核验业务对象的可见范围，展示值取自被引用的历史查证。安装、配置与可重演测试见 [Core 使用说明](../../core/README.md)。

- 发现用 approvals，单实体用 instance。
- 现在缺 `approval:task:read` 与 `approval:instance:read`，只会返回 auth_missing_scope（已测）。此时适配器暂停这两条查询，设置页显示「缺 scope」和授权命令，授权后自动恢复。
- 只存在于审批中心、不出现在任何消息里的审批（例如 G011）只能靠这个适配器发现。larkx 覆盖的是客户端协议，不包括审批中心（此前调研确认）。
- 新鲜度同 BPM。

**安全风险（C3）**

- 发现用 myRisks，单实体用 risk。
- 录制器语法里用了 `--mine`。此前一次查询没有看到这个参数，它是否真实可用由 A2 的真实录制确认（未知）。不可用时改为列出全部后按负责人字段过滤。
- 安全中心卡片里的「敏感凭据暴露」类风险来自 ByteSOC，和 FDE 是两个系统，有的查不到，返回 ErrRiskNotFound（已测）。这类义务的实体键用 `bytesoc.risk`，没有查询能力，徽章显示「无法查证 · 无查询能力」，主按钮直接打开卡片里的风险链接。
- 严重度映射到 summary.severity。高危及以上是 P0。
- 新鲜度。active 12 小时，24 小时内到期时 1 小时。terminal 7 天。每个工作日 09:00 发现一次。

**ByteOncall（C4）**

- 发现用 flows，单实体用 flow。超时 90 秒。
- `oncall --help` 曾在 45 秒超时（已测），正常查询的延迟还没测过。C4 的性能框给出数字后再调整频率。
- 新鲜度。P0 与 P1 工单 5 分钟，其他 30 分钟。已解决 1 天，已关闭 7 天。值班时 10 分钟发现一次，不值班 60 分钟。
- 豆包列出的工单里很多「停留几百到四千多小时」。这类工单按 updatedAt 与是否有人追问判断。长期无人跟进的归入「陈年待办」，不推送。

**SCM 构建（C5）**

- 只能按仓库查版本列表。要查的仓库来自两处，一是配置里我的仓库列表，二是构建卡片里出现过的仓库（识别器把它加入关注列表，7 天无新卡片就移除）。
- 生命周期。构建中为 active，成功或失败为 terminal，终态不会再变。
- 义务只在「我的构建失败，且同一分支之后没有成功构建」时产生。之后出现成功构建，义务以那条观测为证据置为 done。gold 中 growth/ugflow/platform 的那次失败之后有一次成功，所以应当直接显示为已了结（标注时已测）。
- 新鲜度。构建中 3 分钟，带退避。我的失败构建每 30 分钟发现一次。

**Codebase MR（C6）**

- 发现有两条。review 列出等我评审的，authored 列出我创建的。单实体用 mr。
- 轮到谁。待我评审时 waitingOn 为 me。我创建的 MR 在等别人评审时 waitingOn 为 other，产生 `waiting_other` 义务。
- 已绑定的 Argus 机器人在指定会话发送「Argus 自动修复 MR 待合入提醒」时，有唯一可查的项目 MR 直链就抽取 `repo!iid`。只有标题时唤醒绑定的 Codebase 发现查询，再由业务源独立确认当前责任。
- 新鲜度。待我评审 15 分钟，我创建的 30 分钟。已合入 7 天，已关闭 1 天。

**C6 已接入个人宿主的路径**

```mermaid
flowchart LR
  C["配置允许的项目、账号及仓库"] --> R["宿主按名称和版本装配 codebase-mr"]
  R --> S["在仓库内发现本人参与的未关闭 MR"]
  S --> V["逐人核对有效评审标记"]
  V --> M["待我评审"]
  V --> A["我创建且正等别人评审"]
  M --> W["按项目、关注主题和实体登记 Watch"]
  A --> W
  D["签名项目约定及本人的有效更正"] --> W
  W --> F["到点重新读取 MR、评审名单、MR 版本和账号"]
  F --> P["记录判断及本人的投递回执"]
  P --> UI["SupaMec 个人提醒 → 判断依据 → 原生证据右栏"]
  UI --> D
```

`core:personal` 读取配置中显式启用的能力。每项配置固定适配器版本和项目；C6 再固定 Codebase 的用户 ID、租户 ID、仓库路径与仓库 ID。宿主在组装时核对能力声明中的项目、实体、发现查询、证据契约与实体路由。停用配置并重启后，旧数据库保留，收件箱和旧证据 URL 根据当前启用状态重新授权。飞书审批与 Codebase 的只读子进程共用 3 个执行槽。后续适配器可参照 `core/adapters/codebase-source.ts`，在 `installed.ts` 登记工厂。

review 使用 `--reviewer @me`，authored 使用 `--author @me`，两者限定仓库和未关闭状态。旧 Spy 录制器的三条只读命令和仓库、正整数、游标语法是实现起点。新路径调用 `mr reviewer list --with-pending-effective-approver true` 读取每人的 `PendingEffectiveApprover`。当前账号待评审时，`waitingOn=me`；作者是本人、本人当前无需评审且有其他人待评审时，`waitingOn=other`。缺失所需标记、名单重复、账号切换或两次单据读取之间发生修订时，此次查证失败。身份按精确 ID 核对。两类关注分别读取自己的约定。首版时限从 MR 创建时间计算，适用于“创建满若干小时且仍待评审”的约定。按邀请时间计时需要单独的契约与测试。

**Argus 卡片和业务查询如何汇合。** 每个项目可在 MR 能力上配置 Argus 会话 ID、机器人 ID 和 Codebase 的 HTTPS 来源。宿主将它们绑定到已启用的仓库、角色与签名约定。飞书服务端返回的卡片和 Codebase 查询遵循下图。

```mermaid
flowchart TD
  A["已授权会话、机器人及已知 Argus 标题"] --> B{"卡片提供的内容"}
  B -->|"唯一的本仓库 MR 直链"| C["从可见按钮提取 repo!iid"]
  B -->|"只有标题"| H["记录本人和查询绑定，合并短时间内的唤醒"]
  B -->|"链接冲突或模板不符"| X["结束本次识别"]
  H --> S["查询绑定仓库的评审或作者队列"]
  C --> W["按本人、项目、角色主题、实体归并 Watch"]
  S -->|"当前业务记录证实责任"| W
  S -->|"当前无需本人跟进"| Z["保持安静"]
  W --> K["读取有效项目约定，到点重查 MR 与评审人"]
  K --> UI["SupaMec 个人提醒及原生业务查证右栏"]
  C -. "原卡先建 Watch 且仍可读" .-> MSG["从判断依据回到飞书原文"]
```

SDK 的 `jsonCard` 可把可见卡片包装为一层 JSON 字符串。归一化器沿用原有按钮和正文解析，只检查视觉结构。直接链接必须属于配置中的仓库，同一张卡出现不同 MR 时放弃识别。只有标题时，Core 在归档事务内记录查询请求，提交后等待 250 ms 合并同批事件。连续的卡片唤醒对同一绑定至少间隔 30 秒；扫描期间的新请求保留到下一次，失败请求在后续扫描或重启后复查。标题路径的判断只引用 Codebase 独立发现的证据。原卡先建关注时，原文右栏按当前飞书权限读取；业务查询先建关注时，后来的卡片只触发复查。

2026-12-04 对原 gold 引用的两条消息逐条核对。旧 Spy 私有镜像的两张完整卡片各有三个可见链接，均提取到同一个 MR 键。当前飞书历史按原消息 ID、会话和位置读回时，两张都只有标题；此时只触发项目查询。独立读 Codebase 时，该 MR 既未轮到本人评审，也未满足本人作为作者等待他人评审的条件。谁负责手动合入仍待责任来源确认。已观察到的合入方式、自动合入开关和历史合入人都不足以证明当前被指派的合入人。正式原生宿主另用合成账户走通原卡片、业务证据和窄窗，真实消息内容只用于本机核验。

SupaMec 从通用证据契约读取编号、状态、待我评审、我正在等评审和创建时间。已有的右栏、返回键与文档原文视图负责展示。固定窗口操作与配对消融见执行计划 C6。D2 按实体归并义务并记录状态历史；D3 用后续业务观测对账、处理终态和重开。D4 校验输出所引用的证据与时效。

2026-12-04，在同一账号和仓库分别进行五轮完整发现，最近秩 p95 从 review 的 14.71 秒、authored 的 22.84 秒降至 **12.143 秒、12.547 秒**。评审队列每轮在 8 条候选中确认 4 条，作者队列每轮在 16 条中确认 1 条。两组十轮的完整 MR 键集合均与同期逐条 CLI 对照一致。此结果只覆盖本次仓库、账号与窗口。调度器按仓库及角色独立计时，常态分别每 15 和 30 分钟扫描。超过 20 秒的绑定下一轮间隔加倍，恢复到预算内后使用原周期。观测自身的过期时间单独计算；到点投递仍要重新查证。

### 9.5 调度

- 每条发现查询按工作时段或非工作时段的频率调度，加 ±10% 抖动，启动时错开，不同时触发。
- 查询出错时下一次间隔翻倍，最多到正常间隔的 4 倍，成功后恢复。
- auth_missing_scope 会暂停这条查询，直到配置变化或我在设置页点「重试」。
- 每次运行的结果写进 `capability_runs`，设置页按能力显示最近一次成功与最近一次错误。

### 9.6 版本化注册与第七种能力（C0、C7）

C0 的注册描述包括稳定 ID、契约版本、Source 或 Capability 类型、账号与可见范围、实体键、发现 / 单项查询、响应 schema、可观察字段及其业务语义、新鲜度、错误和回放 fixture。宿主在装配和每次调用时检查允许的操作、账号和可见范围；版本或 schema 不兼容时标记失败并暂停该实例。禁用能力会停止它的后续调度，已存证据保留上次查证时间。P1 使用可信团队开发者和显式注册，外部提供方独立发布、隔离沙盒及 MCP 桥列入后续扩展。

C7 由未参与六个内置实现的工程师独立接入只读“发布灰度”。增加适配器、描述、注册和夹具，提供发布 ID、灰度起始时间、阻断条件与观测时间。契约把时间与阻断条件规范化为可类型校验的命名观测字段（如 `rollout.startAt`、`rollout.blocked`），供通用 Watch 的时间偏移与条件比较读取；业务原始字段保留在适配器输出中。沿用同一发现、查证、知识引用、决策、原生证据视图和回放。验收成功、错误、禁用、账号切换及 schema 变更五种路径并记录修改文件与投入。通用 reducer、Chief 和 Swift 面板在该接入中保持通用；需要专属识别器时在适配器名下声明。

#### 在 SupaMec 查看当时的业务查证

审批和发布卡片使用同一个私人查证契约。能力作者在 `Capability.descriptor.evidence` 声明实体类型、展示版本、中英文标题和允许呈现的字段，再通过 `authorizeEvidence` 查询当前业务主体对该项目、实体的读权限。Core 在读取业务源前后比对主体及授权世代，在同一个 SQLite 事务里保存读取编号与展示字段。未声明此契约的历史读取保留原编号。

```mermaid
flowchart LR
  A["原会话里的审批 / 发布卡片"] --> B["CardWatchBinding 定位实体"]
  B --> C["只读 Capability 核验业务记录"]
  C --> R["不可变读取编号、字段、来源时间"]
  R --> D["Watch 判断引用这一次读取"]
  K["适用的项目知识版本"] --> D
  D --> N["个人提醒 → 查看判断依据"]
  N --> P["查看业务查证"]
  P --> V{"本人、项目、会话历史、业务授权及契约仍匹配？"}
  V -->|是| UI["同一个 300 pt 原生右栏展示当时的值"]
  V -->|否| H["收回该查证及依赖它的私人判断"]
  UI -->|返回或 Esc| N
```

客户端从决定取得 `observationRef`，再访问 `GET /api/decisions/:id/observations/:readId`。Core 将编号与这个决定的证据清单、查证时间和实体逐项核对。右栏显示业务字段、判断时的有效性、来源记录时间、查证时间和有效期。后续读取有独立编号，旧决定仍可逐值回看。切换账号、业务授权世代变更、失去会话历史权限或契约不兼容时，详情、收件箱与原会话中的派生判断均重新过滤。适配器原始响应、命令参数和授权凭据均排除在展示协议外。

## 10. 热记忆与新鲜度

### 10.1 三个窗口

每条观测带三个窗口，语义和 HTTP 缓存相同。

| 窗口 | 含义 |
|---|---|
| maxAgeSec | 在此之内是 FRESH，可以直接断言 |
| swrSec | 过了 maxAge 但在此之内是 SWR。先给出旧值并标「截至何时」，同时后台刷新 |
| sieSec | 刷新失败时，在此之内仍可以给出旧值，标「截至何时」和错误原因 |

超过 maxAge 加 swr 就是 EXPIRED。EXPIRED 的实体在被断言之前必须先阻塞重查。

### 10.2 读路径

```
entity(key):
  p = 投影(key)
  state = freshness(p.last_confirmed_at, p.freshness, now)
  if state != FRESH:
     refresh = 单飞(key, () => capability.get(key))     // 同一实体同时只有一个查询
     if state == EXPIRED: await refresh; p = 投影(key)
  usable = state != EXPIRED 或（最近一次是错误 且 age < maxAge + sie）
  return { summary, fields, last_confirmed_at, last_changed_at, freshness, usable, error }
```

这段逻辑已在 T1 的 `Capabilities.entity` 实现（读代码确认）。D3 增加紧急 TTL。关联义务 4 小时内到期的实体使用更短的 maxAge，审批是 5 分钟，安全风险是 1 小时。

### 10.3 在界面上怎么表达

| 情况 | 徽章 |
|---|---|
| FRESH | 绿点「查证 14:05」 |
| SWR | 绿点「查证 13:40 · 刷新中」 |
| EXPIRED，重查失败，仍在 sie 窗口内 | 黄点「截至 13:40 · 查询超时」 |
| 无可用观测 | 空心黄点「无法查证 · 缺 approval:task:read」或「无法查证 · 系统查无此项」 |
| 没有查询能力 | 空心灰点「未查证」 |

徽章是唯一表达不确定性的地方。正文里不出现「可能」「不能据此断言」一类的话。

### 10.4 默认值

| 实体 | 活跃态 | 终态 | 发现频率（工作时段 / 其他） |
|---|---|---|---|
| 待我审批 | 15 分钟（紧急 5 分钟） | 7 天 | 15 分钟 / 60 分钟 |
| 我发起、等待中的审批 | 60 分钟 | 7 天 | 60 分钟 |
| MR | 待我评审 15 分钟，我创建的 30 分钟 | 已合入 7 天，已关闭 1 天 | 15 分钟 / 60 分钟 |
| 构建 | 运行中 3 分钟，带退避 | 不变 | 我的失败构建 30 分钟 |
| Oncall | P0/P1 5 分钟，其他 30 分钟 | 已解决 1 天，已关闭 7 天 | 值班 10 分钟，非值班 60 分钟 |
| 安全风险 | 12 小时（24 小时内到期时 1 小时） | 7 天 | 每个工作日 09:00 |
| 聊天 | 事件驱动，不主动查询 | 片段空闲 14 天关闭 | 断线后回补 |

swr 统一取 maxAge 的一半，sie 统一取 24 小时。所有数值都是起始值，会在 gold 回放上调整。

## 11. 推导流水线

### 11.1 总览

```
Change ──▶ 识别器（机器人卡片）──┐
       └─▶ 模型分类（D1：指向我的片段）─┴─▶ Signal ─▶ 实体解析 ─┐
Observation（发现查询 / 单实体查询）─────────────────────────┼─▶ 推导队列 ─▶ reducer ─▶ 义务 + 历史 ─▶ SSE、受影响 Watch
我的动作（了结、推迟、忽略、重开）、Rule、定时器 ──────────────┘
每 15 分钟对账 ─▶ 为过期的、未出现在发现结果里的实体补查 ─▶ Observation
K1 知识版本 + D1 线索 / 归档实体引用 ─▶ W1 跨会话重评 ─▶ Decision ─▶ 私人输出或下一次只读检查
```

所有 reducer 输入都进同一个串行队列，由一个消费者按顺序处理。义务状态没有并发写入，所以不需要锁，也不会出现两条路径同时改同一条义务的竞争。

### 11.2 识别器

识别器处理机器人发来的卡片和系统通知。它是确定性代码，不调用模型。

```ts
type Recognizer = {
  id: string                                   // 例如 'bpm.todo-card@1'
  match(change: Change, author: Participant): boolean
  extract(change: Change): SignalDraft[]       // 类别、实体键、状态提示、截止时间、对方
}
```

P1 的识别器如下。每个识别器在 A3 生成的脱敏样本上有命中与不命中两类测试。

| 识别器 | 触发 | 产出 |
|---|---|---|
| bpm.todo-card | BPM 待办与催办卡 | approval，BPM 单号，active |
| bpm.result-card | BPM 结果通知 | approval，BPM 单号，terminal |
| lark-approval.card | 飞书审批待办卡 | approval，实例号，active |
| bytesoc.risk-card | 安全中心风险推送 | security，ByteSOC 风险 id，active，截止时间，严重度 |
| security-fde.risk-card | FDE 风险卡 | security，风险 id，active |
| oncall.flow-card | ByteOncall 工单卡 | oncall，flow id，active |
| argus.autofix-mr-card | 已绑定会话与机器人，精确匹配 Argus 待合入标题 | 有唯一 MR 直链时产出 mr 与 `repo!iid`。仅有标题时唤醒项目发现查询。状态及责任由 Codebase 查证 |
| codebase.mr-card | 评审请求、合入通知 | mr，`repo!iid`，active 或 terminal |
| scm.build-card | 构建失败或成功 | build，`repo@version`，terminal，并把仓库加入关注列表 |
| alert.recovered-card | 已恢复的监控告警 | noise |
| express.pickup | 快递取件通知 | life，取件码与地点进字段 |
| invite.relay | 邀请码接力、活动卡片 | noise |

没有任何识别器命中的机器人卡片产出 `notification`，类别为空，记为「未识别通知」。它不会消失，而是出现在噪音组的「未识别」小节里，评测报告也会列出未识别模板的前 20 名，用来决定下一个要写的识别器。

### 11.3 模型分类

**范围。** D1 做独立的事件初筛，按下面的条件选择显式指向我的片段。K1 与 D1 可以并行实现。W1 再结合两者做跨会话补识别与重评（§11.12）。

- 单聊里的全部消息。
- 群里 @我 的消息。
- 回复或引用我的消息。
- 我发过言的话题里的后续消息。
- 提到我名字或别名的消息（别名在配置里）。
- 我自己发出的消息，用于识别承诺和完成。

gold 窗口有 4,704 条入站文本与富文本（已测）。初筛未命中的消息仍保存原文和可解析的项目 / 实体引用。W1 可由这些引用命中 Watch 或新知识后再次唤醒。按“直接指向 / 跨会话明确锚点 / 未匹配”分别报告未 @ 请求的召回与误关联。

**批次。** 以会话片段为单位。实时运行时，一个会话 2 分钟没有新消息就触发一次分类，单批最多 40 条。回放时以片段边界触发。每批的输入包括这一批新消息、片段里之前的 10 条消息、这个会话里尚未了结的义务（id 与标题）。W1 对 D1 产出及已归档的证据做二次关联时，读取按 owner、可见范围、项目实体和判断时点检出的知识版本、候选义务与原文。实体 / FTS 检索后按权威来源与时效排序。

**输出。**

```ts
const classifyOutput = z.object({
  items: z.array(z.object({
    kind: z.enum(['request', 'commitment', 'waiting', 'resolution', 'life', 'none']),
    anchor: z.string(),               // 这条判断依据的消息 id，必须在本批内
    refersTo: z.string().optional(),  // 已有义务 id，必须在输入的义务列表内
    summary: z.string().max(40),      // 用作义务标题
    dueAt: z.string().optional(),
    counterparty: z.string().optional(),
    reason: z.string().max(60),
  })),
})
```

输出先经 zod 解析，再经第 12 节的校验器。anchor 不在本批内、refersTo 不在义务列表内的条目直接丢弃并计数。提示词有版本号，写进每条 Signal 的 `via`，评测报告按版本对比。

#### 无业务卡片的聊天请求怎样进入 SupaMec

本人为采集账号选择会话、项目和获批模型。迁移 020 保存待分类的消息引用、授权代次、每个判断引用的本人或对方原话，以及模型与提示词版本。已有 v19 库首次启用时，从对应账号最近一次采集窗口的消息回执补建队列。每批调用模型前重读原会话，模型返回后再复核这一批的证据。原 Spy 的 `engine/src/sensors/feishu-sync.ts` 已区分单聊、本人发言和定向提醒。此处通过规范消息中的结构化 mention、直接父消息与已核验的话题参与记录恢复指向关系。

```mermaid
flowchart LR
  Feed["已选会话的推送、回填或旧库消息回执"] --> Queue["SQLite 按会话等待 2 分钟，满 40 条先处理"]
  Queue --> Filter["核实本人账号、消息、发送者与指向关系"]
  Filter --> Port["D0 获批模型读取本批、此前 10 条和当时未结事项"]
  Port --> Check["D1 校验消息锚点、原话、相关事项与责任人，再次回源"]
  Check -->|对方请本人办理| Pending["SupaMec 事项账本 · 需要我"]
  Pending -->|本人说「明天给你」| Promise["同一事项保留待办，详情显示约定时间"]
  Promise -->|本人交付且原文可核验| Done["今天已了结"]
  Done -->|完成消息撤回| Pending
  Pending --> Source["原有右栏 → 查看消息原文 → SupaMec 消息行"]
  Pending -->|右栏原生菜单| Pause["已推迟 · 截至指定时间、等具体人回复或等办结"]
  Pause -->|到期、匹配到指定回复、本人恢复或五秒内撤销| Pending
  Pause -->|本人办结且可回源| Done
  Pause -->|条件变化| Watch
  Done --> Source
  Check -->|已选项目有签名约定| Watch["W1 持续关注原请求"]
  Rules["K1 项目约定与本人更正"] -->|当前可读版本| Watch
  Watch -->|时钟到期或消息、约定变更| Recheck["重读原会话，核验授权、完整消息区间、承诺与办结"]
  Recheck -->|缺口、批次待判| Retry["等待查证"]
  Recheck -->|事项仍开放且已到期| Inbox["E2 本人 SQLite 收件箱"]
  Inbox --> Open["SupaMec 个人提醒 → 查看判断依据 → 查看会话原文"]
```

合成单聊中，「请帮我核对周报」「我明天给你周报」「周报已经核对完了」依次写入同一事项的三条历史，下一自然日 18:00 取本机日历，并在右栏标作「预计期限（次日下班）」。明确写出并核实的时刻显示为「约定时间」。单独的「收到」、对方替本人宣布完成以及对另一位群成员的 @ 均不能把本人请求办结。来源撤回后，原文链接失效，账本从仍可核验的历史计算当前状态。用户可从详情看引用并按 Esc 返回。本机默认关闭聊天分类，启用后给“密级未知”和 L4 会话配置一方模型。原生菜单已接入聊天事项的推迟、撤销与恢复，见下文「推迟」的交互与存储约定。跨会话原文按下图核验，真实分类质量另以本人标注的 gold 验收。

**一个请求出现在两个会话。** 小林私聊说「请帮我核对周报」，随后把这条原消息转发到「发布协作」。小林在群中引用转发继续追问，本人在同一回复链确认办结。本人在「事项账本」看到同一条「核对周报」。原有右栏的每条历史沿用「查看原文」按钮，按钮显示所属会话。点开后按 Esc 返回同一事项。

```mermaid
flowchart LR
  A["私聊 A · 原始请求"] --> Identity["原事项 ID、责任方向与对方身份"]
  A -->|飞书原生转发含唯一原消息 ID| F["群聊 B · 已核验转发"]
  F --> B["群内直接回复或后续有证据的回复链"]
  Identity --> Verify["同一账号、项目、可读原文与责任人"]
  B --> Verify
  Verify --> Ledger["同一条账本历史"]
  Ledger --> UI["SupaMec 原右栏 · 分别查看两边原文"]
  Ledger --> W["原请求的 Watch"]
  K["有效项目约定与本人更正"] --> W
  W --> Fresh["到期重读两边的消息区间"]
  Fresh -->|已办结| Quiet["结束等待"]
  Fresh -->|来源暂时无法核实| Retry["延后查证"]
  Fresh -->|仍开放且符合期限| Push["一次私人收件"]
```

迁移 022 在现有消息归档上给原生转发与直接回复建索引，按原请求、两个会话的范围和授权版本保存已核验的关联。旧库会重新处理受影响的回复链。分类器只读当前回复、必要的责任方向与标识，两边采用较严的模型路由。服务端核对转发里的单条原消息 ID、可用的原文摘录、每级父消息、项目及参与人，再决定是否写入原事项。即使先采集到群内跟进，也以私聊请求作为最终身份。旧 Spy 对 `merge_forward` 的识别在 `engine/src/sensors/feishu-sync.ts`；v2 直接使用现有飞书规范化、账号回执和按位置回源接口。

跟进会话撤权后，私聊请求仍可独立查阅，群内依据和引用它的旧提醒随即隐藏。原请求撤权后，群内可独立阅读的消息仍按该群授权展示，跨会话关系随之隐藏。中间回复被修改，其下游的办结需要重新查证。到期时群里已经办结但采集尚未赶上，Watch 留待查证，补齐后静默办结。不同项目、他人转发、多条转发、手抄相同文字或相矛盾的转发摘录均保持独立。没有稳定原消息 ID 的其他关联方式留在 D2 后续验收。

**从约定到一次实际收件。** 为所选项目配置 `chatIntake.agreements`，绑定本机 Git 文档中的标题、字段和签名者。已有聊天事项在下次注册原会话时可直接参与判断。Watch 以本人、项目、来源账号、会话、授权版本和原请求绑定到同一事项。模型识别一次请求后，后台按签名约定的时长排程。原文有更晚的承诺时，等到承诺时刻再核对，估算的期限在判断里注明。撤回办结消息后重新计算。原文授权、消息区间覆盖或待分类批次有缺口时，恢复后再查。写入私人回执前，按最多 100 个位置一页重读从原请求到当前末条的会话区间，逐条核对消息身份、正文、回复关系与撤回状态，再确认末条位置和当前知识版本。中间或末条的「收到」若已变为「周报已经核对完了」，即使消息 ID 和位置都相同，也暂停投递。同一事项本轮投递一次。

下面是同一份 SQLite 快照复制四次后，通过正式宿主读取的**累计私人收件数**。起点只有已分类的单聊请求。四组使用同一项目签名初版，两组通过本人知识修订接口把 48 小时改为 72 小时。关闭读取的组仍保留相应修订。每个检查点重启 Core，读取实际收件与决定。

| 对照组 | 第 48 小时 | 第 50 小时 | 第 72 小时 | 可从回执打开的知识 |
| --- | ---: | ---: | ---: | --- |
| 沿用 48 小时 | 1 | 1 | 1 | 第 1 版 |
| 本人改为 72 小时 | 0 | 0 | 1 | 第 2 版 |
| 沿用 48 小时，关闭记忆读取 | 0 | 0 | 0 | 无回执 |
| 本人改为 72 小时，关闭记忆读取 | 0 | 0 | 0 | 无回执 |

SupaMec 沿用 0.4.0 的「个人提醒 → 查看判断依据 → 查看会话原文 → 返回判断依据」，引用直接定位原消息行。本人可核对事项、回执、知识版本和证据。源权限在投递过程中被撤销产生零条回执；已收提醒也随原话撤权而隐藏。另有两组在到期前收到办结消息：一组远端已出现而本机尚未收齐，另一组在关闭分类期间归档并在重启后补判，两组累计收件均为零。实测采用合成飞书账号和分类输出，详见 W1 与 `core/test/chat-watch.test.ts`。

### 11.4 实体解析

一条 Signal 要落到哪条义务上，按下面的顺序决定。

1. Signal 带实体键（识别器产出），就用这个键。
2. Signal 带 refersTo（模型认为是对已有义务的追问或完成），就用那条义务的键。
3. 都没有时新建请求键 `ref:supamec/local/entity/request:<hash(会话, anchor)>`。

义务 id 是实体键的哈希。所以同一张 BPM 单无论在几个群里出现、被催办几次，都只有一条义务。证据列表会累积所有来源事件，UI 显示「出现在 3 个会话」。

批量审批（例如 4 张同类权限申请）不合并成一条义务，而是在 UI 上按批次键分组显示，可以一次处理。

### 11.5 义务 reducer 与转移表

reducer 是纯函数。它的输入类型见第 4 节，输出是新的义务加一条历史，或者「不变」加原因。下表中「不变」都会记录原因，供详情页的状态历史和评测报告解释。

| 输入 ＼ 当前状态 | 无 | pending_me | waiting_other | snoozed | done | ignored |
|---|---|---|---|---|---|---|
| 请求或通知信号（active） | 新建 pending_me | 追加证据 | 转 pending_me | 追加证据 | 满足重开条件则重开，否则不变 | 同 done |
| 我在等的信号 | 新建 waiting_other | 不变 | 追加证据 | 追加证据 | 同上 | 同上 |
| 承诺信号 | 新建 pending_me 并设截止 | 更新截止 | 转 pending_me | 更新截止 | 同上 | 同上 |
| 完成信号或我的完成回复 | 不变 | 有 SoR 时先触发查证，无 SoR 时 done（reply） | 同左 | 同左 | 不变 | 不变 |
| 观测 active，轮到我 | 新建 pending_me | 刷新证据 | 转 pending_me | 不变 | 满足重开条件则重开；人工了结的标记冲突 | 满足重开条件则重开 |
| 观测 active，轮到别人 | 我发起的才新建 waiting_other | 转 waiting_other | 刷新证据 | 不变 | 不变 | 不变 |
| 观测 terminal | 不新建 | done（observation） | done（observation） | done（observation） | 刷新证据 | 不变 |
| 我点了结 | 不适用 | done（manual） | done（manual） | done（manual） | 不变 | done（manual） |
| 我点忽略 | 不适用 | ignored | ignored | ignored | 不变 | 不变 |
| 我点推迟 | 不适用 | snoozed | snoozed | 更新 until | 不适用 | 不适用 |
| 我点重开 | 不适用 | 不变 | 不变 | 回到原状态 | pending_me | pending_me |
| 规则命中 | 新建即 ignored（证据为规则） | 仅在启用规则时我确认过的才转 ignored | 同左 | 同左 | 不变 | 不变 |
| 推迟到期或条件满足 | 不适用 | 不适用 | 不适用 | 回到原状态 | 不适用 | 不适用 |

**重开条件**只有两条。

1. 观测显示实体重新变为活跃且轮到我，且观测的 `last_changed_at` 晚于了结时间。
2. 出现新的直接请求，事件时间晚于了结时间，且它不是重复推送。重复推送指同一实体、同一识别器、同一状态提示的信号已经出现过。每日催办卡、多群转发的同一张卡都属于重复推送。

**人工了结与系统冲突。** 我点了了结，之后新鲜观测仍显示活跃。这时义务保持 done，加上 `conflict: 'sor_still_active'`，在「已了结」组里显示「系统仍未关闭」，不重开，不推送（Q5）。如果观测的 `last_changed_at` 晚于我的了结时间，说明系统里真的发生了新变化，按重开条件 1 重开。

**我的回复与系统冲突。** 我在会话里说「这个我处理了」，但这件事有 SoR。按可信度顺序，新鲜的系统观测高于本人陈述。所以完成信号只触发一次查证。查到 terminal 才置为 done，查到仍然 active 就保持 pending_me，并追加证据「你说已处理，系统仍显示待处理」。

**幂等。** 每个输入有一个输入键（输入内容的哈希）。reducer 处理过的输入键记在 `obligation_inputs` 表里，和义务更新在同一个事务中写入。同一输入再来一次，直接跳过。

**MR 评审责任的已实现路径。** 连接器从业务记录投影出责任方向、源端更新时间和可读结论。项目配置中启用的本人评审或作者跟进策略决定哪些角色可以形成个人事项。同一个所有者、项目、业务账号授权、展示契约、策略范围和实体构成稳定 ID。问责对象是这次评审，发起人是否应亲自合入仍需单独的业务证据。

```mermaid
flowchart LR
  C["受信卡片或发现列表变化"] --> W["唤醒已有 Watch"]
  W --> R["核对当前账号、MR 和有效评审人"]
  R -->|本人待评审| A["需要我"]
  R -->|本人是作者且等有效评审人| B["等别人"]
  R -->|已合入或已关闭| F["已有事项了结"]
  R -->|开放且责任已解除| H["隐去事项，保留交接历史"]
  A --> L["个人 SQLite 账本与查证引用"]
  B --> L
  F --> L
  H --> L
  Q["列表消失且实例暂时不可读"] --> P["保存复查请求，重启后重试"]
  P --> R
  L --> V["读取前再核对对象权限与当前状态"]
  V --> U["SupaMec 会话列表 → 事项账本 → 状态历史"]
```

在同一项目里，两条路径可以共用同一个实体。卡片的到达时间只用于唤醒。源端更新时间和发起查证的先后顺序约束账本写入，等版本时可记录评审人交接，重开已了结事项需要更新的源端版本。开放 MR 解除个人责任后，历史中记一条 `released`。用户再次取得责任时可以从同一 ID 回看这次交接。对旧数据库升级时，发现服务复查仍在授权列表中的既有成员，再建立个人事项。查询超时保留最后一次可证实的状态，本轮无法核实的具体内容从界面收起。重启后，待复查请求按绑定继续处理，每轮最多 12 条，同时最多 3 条。

**飞书审批复用同一套账本。** 已有适配器核对当前用户、审批定义和实例。单据与本人节点分别判断。整张单据在流转时，本人可以处于待审、已转交、本人已处理或当前无节点。审批 API 分别提供实例、任务和开始／结束时间。本机 CLI 通过 `lark-cli schema approval.instances.get` 核对字段。自己的新任务开始时间能证明重新分配，其他节点的时间不参与这项证明。[飞书审批实例字段](https://open.feishu.cn/document/server-docs/approval-v4/instance/overview-approval-instance)

```mermaid
flowchart LR
  A["本人待办或已有事项复查"] --> V["读取审批实例，前后验证账号授权"]
  V --> P["单据流转中且本人仍有待审节点"]
  V --> T["本人节点已转交或已处理"]
  V --> G["整张单据已通过、拒绝、撤回或删除"]
  P --> L["通用责任账本 · 原事项 ID"]
  T -->|"个人节点了结"| L
  G -->|"实例终态"| L
  L --> H["不可变状态历史与当次 observation 引用"]
  H --> C["选中的事项与历史引用相符"]
  C --> R["实时复核当前业务权限和授权世代"]
  R --> U["SupaMec 原生右栏 · 展开当时的字段"]
```

相同待审节点的重放保持原状。转交归入「今天已了结」，保留「单据流转中」及 `personal-step` 标记。重新进入待审需要本人新任务的开始时间晚于原节点结束时已知的业务时间。缺少这个证据时显示本轮无法查证。整单终态用 `final-instance` 标记；随后收到的待审快照无法把终态恢复为待我处理。来源明确说待审却同时给出该任务的结束时间，或同一任务 ID 的人员与状态冲突时，本轮读取失败并保留已核实的记录。

审批发现返回本次扫描前后核对过的授权世代。若待办列表的对象始终相同、授权已更新，宿主用新授权逐项读取实例，建立新的私有事项并重新核验已有 Watch。旧事项及旧证据链接维持原授权边界。合成回放在重新授权及重启后得到一条当前事项，到期时只产生一条带有同一版项目约定的本人提醒。

### 11.6 推迟

推迟的终止条件有三种，先到者生效。

- 时间。用时钟调度一个定时器，重启时根据表里的 until 重新调度。
- 实体进入终态。观测到达时检查。
- 某人在某会话里回复。Change 入库时检查。

**当前实现覆盖 Codebase MR、飞书审批和已核验的聊天事项。** SupaMec 0.4.0 在事项详情已有的右栏提供原生菜单「1 小时」「明早 9:30」「等系统完成」。时间到后，仍由本人负责的事项回到原分组。「明早」取本机日历的下一个自然日 09:30，再换算为绝对时刻。「1 小时」从 Core 收到本次操作时起算。用户可在「已推迟」组恢复提醒，头五秒还可撤销刚才的选择。接手人或业务终态先变化时，账本显示最新经查证的责任。有已登记的业务卡片且原会话可以重新核验时，菜单也能显示「等小林回复」这样的具体选项。没有业务卡片时，Core 从当前聊天事项找到本人发出的具体追问，再核验收件人、直接回复关系和账号可见性。用户在相同菜单选择「等小林回复」或「等这件事办结」，在原右栏看「等待小林回复」并可恢复或撤销。

| 聊天中发生的事 | 账本与私人收件的结果 |
| --- | --- |
| 第 47 小时推迟至第 50 小时，其间本人把项目约定从 48 改为 72 小时 | 50 小时事项回到原分组。第 48、50 小时均无回执，72 小时产生一条，决定引用本人操作与约定第 2 版。 |
| 选了「等小林回复」 | 只有小林在当前会话直接回复所选的本人追问，且该消息在选择后到达，才解除等待。其他人回答或小林回复另一条消息时继续等待。点击提醒中的回复证据可读原话，并返回同一判断。 |
| 推迟期间已有可核实的办结、撤回或撤权 | 办结进入「今天已了结」。投递前再次核验原话与回复，不能确认时延后查证。撤权后收起相应私有详情。 |

SQLite 迁移 021 把每条操作绑定到既有业务事项，或当前聊天范围、授权代次和原请求。迁移在同一个事务内保留旧等待及其证据序号。同一请求重试沿用原回执，陈旧事项版本返回 409。本人等待和项目约定分别判断，因此恢复提醒后仍可等待项目期限。

```mermaid
flowchart LR
  UI["SupaMec 原生事项详情"] -->|推迟、撤销、恢复| API["本人授权与事项版本检查"]
  API --> Log[("SQLite 本人操作历史")]
  Log -->|同一事务作废待投递并唤醒| W["已有 Watch"]
  Log --> View["已推迟分组与状态历史"]
  W -->|到期或来源变化| Source["按当前授权重新查业务来源"]
  Source --> Judge["结合当前有效项目约定作判断"]
  K["有版本的知识与个人更正"] --> Judge
  Judge -->|仍开放且符合提醒条件| Inbox["一次本人收件回执"]
  Judge -->|已办结、改由他人处理或未到约定时间| Quiet["静默或按新截止时间等待"]
```

业务观测、项目约定、本人动作各自保留来源。Core 在本机重新验证当前对象的授权，按当前责任阶段、事项版本和请求 ID 登记操作。相同请求重试返回当前状态，并发的旧版本返回 409。选择「等系统完成」期间，Watch 在来源变动或每十五分钟重查。计时历史中的到期时刻来自持久化的本人选择。实际查证时刻、采用的知识版本和投递结果以 Watch 判断和收件回执为准。跨重启沿用原时刻。已经收到过提醒的人可以明确再推迟一次，到期且仍符合约定时至多补发一条，先前的回执仍可查。

#### 等指定的人回复

审批或 MR 的业务卡片可以给出实体键；聊天消息给出谁在等谁。Core 识别两种可核验的联系。第一种是本人直接回复业务卡片，并在该消息中明确 @ 对方。第二种是对方直接回复卡片，本人再直接回复对方。菜单展示当下能回源确认的人。同名时显示本人消息的时间和摘录。打开详情和提交操作都会复核，分组列表与操作历史只显示「等待指定回复」。

```mermaid
flowchart LR
  C["原会话中经业务适配器识别的卡片"] --> A["本人直接回复卡片并明确 @ 对方"]
  C --> P["对方直接回复卡片"] --> B["本人直接回复对方"]
  A --> M["SupaMec 原生推迟菜单选择具体人"]
  B --> M
  M --> W["Core 保存事项阶段、会话授权、发送人、原消息与服务端位置"]
  W --> E["同一人、同一会话、直接回复原消息且位置更新"]
  E --> V["回源核对卡片、本人消息与答复，重查业务状态"]
  V --> K["Watch 读取当前有效的项目约定"]
  K -->|时机已到| R["投递前再次核对答复，写本人收件回执"]
  R -->|查看判断依据 → 查看唤醒回复| O["复核当时引用的那一条答复，以原版 MessageRow 显示"]
  K -->|时机未到| T["按新约定等待"]
  V -->|回复撤回或当前无权查证| W
```

对话链按飞书历史的 `parent_id` 识别。原 Spy 的会话追踪也使用话题根定位讨论；本条件用独立的直接父消息字段区分同一话题中的平行讨论、转发与真实回复。迁移 019 为直接回复建立索引，旧库从原始父消息字段和对应引用块恢复候选，再与当前来源核对。接受等待时记录当前会话服务端最后一个消息位置；同一秒内送达的更新回复也可命中。用户手工恢复、责任转交或业务办结优先。Core 保留每次核验的时刻，成功记录还绑定当时的确切答复。判断和收件回执引用同一次核验。本人可从「查看判断依据 → 查看唤醒回复」读取那一条消息，再用原窗口的返回键回到同一判断。读取时重新核对业务授权、会话、本人跟进及对方答复。撤回后显示「回复原文当前不可用」。收件幂等键沿用这一次本人推迟。

合成飞书会话验收使用正式 Core 与原版 SupaMec 宿主。第 48 小时，正确回复使事项回到账本，当前项目约定为 72 小时，收件数仍为零。第 72 小时在投递复核时撤回该回复，收件仍为零；同一人随后对同一条本人消息作出新的有效答复，本人收到一条引用第 2 版约定的提醒，重启后仍只有一条。当前账号的远端历史必须能提供业务实体和直接父消息；仅有标题、转发摘要、无关会话或不带身份的纯文本 @ 均无法提供此选项。

### 11.7 标题与结论

账本行和详情页的标题与结论由模板生成，不调用模型。只有聊天请求的标题来自模型的 summary，并且已经过校验。

| 类别 | 结论模板 |
|---|---|
| 审批，待我处理 | 「{发起人} 的「{标题}」等你审批」 |
| 审批，已处理 | 「已处理 · {时间}」 |
| 安全 | 「{标题} · {严重度} · {已逾期 N 天 / 剩 N 天}」 |
| Oncall | 「{标题} · 已挂起 {时长}」 |
| 构建 | 「{仓库} 构建失败，之后没有成功构建」 |
| MR 待评审 | 「{作者} 的 MR 等你评审」 |
| MR 我创建的 | 「等 {评审人} 评审 · 已等 {时长}」 |
| 聊天请求 | 模型 summary |
| 承诺 | 「你答应 {对方}：{summary}」 |

### 11.8 优先级

优先级是确定性函数。每条义务记下是哪条规则给出的优先级，详情页显示这个理由。

| 优先级 | 条件（满足任一） |
|---|---|
| P0 | 安全风险严重度为高危及以上；截止时间已过；有人被我卡住超过阈值（默认 24 小时）。被卡住指轮到我、挂起超过阈值，且对方追问过至少一次 |
| P1 | 轮到我的审批、待我评审的 MR、来自人的请求，且未超过 SLA |
| P2 | 其他待处理 |
| P3 | 挂起超过 90 天且 14 天内无人追问，归入「陈年待办」 |

### 11.9 发现路径

每次发现查询的结果按实体逐条处理。

- 轮到我的实体产生 `observation active` 输入。
- 我发起、轮到别人的实体产生 waiting 输入。
- 上一次在结果里、这一次不在的实体**不能**直接视为已完成。它们会被安排一次单实体查询。查到 terminal 才算完成。查不到时保持原状态，徽章显示错误。

### 11.10 对账周期

每 15 分钟一次，做三件事。

1. 所有未了结、有 SoR 的义务，实体如果已 EXPIRED，安排单实体查询。
2. 事件路径产生、但没有出现在任何发现结果里的实体，安排单实体查询，确认它确实轮到我。
3. 推迟到期的义务唤醒（定时器丢失时的兜底）。

### 11.11 可信度顺序

证据互相矛盾时，按这个顺序裁决。

1. 新鲜的系统观测
2. 我本人的直接陈述（会话里的话）
3. 分身的推断（识别器的状态提示、模型的分类）
4. 过期的系统观测

唯一的例外是我在 UI 上点的了结、忽略、推迟。这是我对自己账本的决定，不是对系统状态的陈述，所以直接生效，冲突用标记显示（11.5）。

### 11.12 主动判断、纠正与恢复（K1、W1、E2）

1. **唤醒。** 事件入档、业务观测变化、已采信知识更正、人工操作与到期扫描触发。写入源证据 / 状态和待检查工作在同一 SQLite 事务；按 owner、watch 版本和触发引用去重。计时使用 Clock。重启恢复未完成及已到期工作。
2. **取证。** 固定 asOf 和输入版本。先校验 owner、可见受众与适用项目，再取对应时点的有效知识及业务观测；未决矛盾或观测过期可选安静等待或只读回源。明确关联的权威知识可触发检查；泛化的偏好、候选事实或其他项目约定不能授权提醒。主动逻辑与 Chief 查询共用知识检索和判断契约。
3. **确定行动。** 先排除已终止关注、已送达的同一提醒及超期证据，再检验本人设定的目标、完整条件、工作时段、静音和打扰预算。保存 Decision 及待执行输出。只读查询产生新观测，实质状态变化才触发下一轮判断；重复失败按能力退避直到恢复、截止或人工介入。公开理由引用相关记忆修订、当时业务状态和具体时机。
4. **纠正。** owner 写入新 revision 时，旧版依赖的未执行输出标记过期、已批准但未提交的相关草稿撤销原批准并退回审阅，清除旧到期安排并排入重评。写入和排队同事务。输出前再次核验知识版本、受众和授权；发生版本冲突即停止该次输出。已提交的消息先对账，已送达的提醒或回执保留历史，不倒写旧 Decision。
5. **回放。** 同样的输入、版本化模型录制结果、策略和虚拟时钟应得同一个 choice、证据集合与下次检查时刻。指标区分正确提醒、正确沉默、误打扰、漏提醒、早晚、重复与纠正复发；无回应与明确拒绝分别记录。重放 §3.4 五组，检查旧提醒的取消、错误作用域隔离、知识后知和断线去重。

## 12. 输出契约

### 12.1 Verdict

模型写给我的每一段文字都是 Verdict 的形状。UI 用这些字段渲染句子，不展示模型的原始段落。

```ts
type Verdict = {
  conclusion: string                // 一句话，≤ 40 字
  state?: ObligationState
  evidence: { events: Ref[]; entities: string[]; knowledgeRevisions?: string[]; decisionRefs?: string[] }
  action?: { kind: 'open_link' | 'draft_reply' | 'mark_done'; target?: string }
  why?: string                      // ≤ 60 字
}
```

用到 Verdict 的地方包括聊天请求的标题与理由（D1）、chief 的回答（E4）、草稿的说明（E1）、规则的可读描述（E3）。E2 将 Decision.reason 与证据投影成给本人的提醒说明，执行同样的引用与范围校验。

### 12.2 校验规则

校验器 `core/contract/validate.ts` 拒收下面这些情况。

| 规则 | 说明 |
|---|---|
| 状态无引用 | conclusion 或 why 描述了实体状态（已合入、已审批、已修复、未处理等），但 `evidence.entities` 为空 |
| 引用不可用 | 引用的实体不是 FRESH 或 SWR，也不在 sie 窗口内 |
| 禁用措辞 | 命中禁用措辞表 |
| 结构残留 | 出现卡片 JSON 或界面残留，例如 `{"`、`"tag":`、`[卡片]`、「点击右侧」 |
| 超长 | 超过字段上限 |
| 引用越界 | 事件、实体、知识版本或 Decision 未在本次授权上下文内，或截至时点尚不可知 |

**禁用措辞表**（`core/contract/banned.ts`）起始内容如下，可以在设置里追加。

「不能据此断言」「这不等于」「本轮仅」「点击右侧高亮原消息」「据我所知」「可能需要你确认」「建议你关注」「如有需要」「作为 AI」「我无法确定」「仅供参考」「需要进一步确认」「值得注意的是」「总的来说」

不确定性只能通过徽章表达，不能写进句子。

### 12.3 拒收之后

1. 把违反的规则和原输出一起交还模型，重生成一次。
2. 还不通过，就降级。聊天请求的标题改为锚点消息的前 30 字，徽章显示「未查证」。chief 的回答改为只列出相关义务，不给结论。
3. 每次拒收和降级都计数，在评测报告和设置页显示。重生成率超过 20% 说明提示词或 schema 需要调整（猜测的阈值）。

## 13. 模型端口

### 13.1 接口

```ts
interface ModelPort {
  generate<T>(request: {
    purpose: 'classify' | 'knowledge' | 'chief' | 'draft' | 'rule'
    promptVersion: string
    instructions: string
    context: string
    sensitivity: 'normal' | 'l4' | 'unknown'
    output: ZodType<T>
  }): Promise<T>
}
```

T1 的接口只有 instructions、context、output 三个字段。D0 补上 purpose、promptVersion、sensitivity。

### 13.2 两个实现

- **recorded。** 键是 purpose、promptVersion、instructions、context、schema 名的哈希。测试里未命中就失败，所以提示词一改，测试会明确告诉你要重新录制。评测用真实模型跑完后，响应也会写进回放包，之后可以确定性地复跑。
- **http。** 调用 OpenAI 兼容的 chat completions 端点，要求 JSON 输出，并把 zod schema 转成 JSON Schema 放进请求。输出先 zod 解析，失败重试一次。5xx 与超时按 2 秒、8 秒退避重试两次。单次超时 30 秒。

当前 `core/model/structured.ts` 已提供两种执行路径。HTTP 从本机受信配置读取完整 endpoint、模型名和可选的密钥环境变量名，向该 endpoint 提交结构化请求；服务拒绝、输出缺失和传输失败分别处理。录制路径按模型、用途、提示版本、密级、完整输入、Schema 名及其内容取指纹，显式录制时仅将经校验的响应写入本机文件。相同输入重放直接读取录制文件，未录制输入会报错。D1 是当前接入方。Q3 的生产路由及 P1 其他用途按各自 PR 验收。

### 13.3 合规路由

配置里列出批准的模型，每个模型标明是否为一方模型。上下文的 sensitivity 为 l4 或 unknown 时，只允许一方模型，否则抛类型化错误，不发请求。

建议 P1 只配置一方模型（Q3）。这样所有调用天然合规，路由规则只是一道保险。

### 13.4 用量

按 purpose 统计每天的调用次数与 token，设置页显示。超过每日上限时，分类改为只处理单聊和 @我，chief 照常可用。上限值在配置里。

## 14. Chief

### 14.1 和 AI 的对话也是一个会话

chief 对话存成一个普通会话，ref 是 `ref:supamec/local/conversation/chief`，参与者是我和 chief（`kind: 'agent'`）。它由本地 Source `core/connectors/local/` 提供，和飞书会话进同一张 events 表。UI 用同一个会话视图渲染它，⌘K 只是打开这个会话的快捷方式。

这样 P2 派出的每个 code agent 也只是另一个会话。研发搭档不再需要一个专门的 tab。

### 14.2 上下文组装

每次回答前按 token 预算组装上下文。预算是起始值（猜测），由 E4 的实测调整。

| 部分 | 预算 | 内容 |
|---|---|---|
| 账本摘要 | 3k | 所有未了结义务的标题、状态、优先级、查证时间 |
| 相关实体 | 6k | 问题涉及的实体的 summary 与关键字段，先保证新鲜 |
| 相关片段 | 10k | 全文检索加时间就近，按片段取，不按单条消息取 |
| 生效规则 | 1k | 规则的可读描述 |
| 对话历史 | 4k | chief 会话最近的轮次 |

在片段与实体预算内预留相关知识版本及最近判断的证据。每条标注 scope、有效时间、获知时间与原文引用。先执行可见范围、asOf 和修订筛选，再组装上下文。上下文中只要有来自 l4 或 unknown 的内容，整个请求的 sensitivity 就取最高的那个。

### 14.3 工具与回答流程

chief 用结构化输出提出工具调用，引擎执行后把结果放回上下文，最多 4 轮。

| 工具 | 作用 | 副作用 |
|---|---|---|
| ledger | 读账本 | 无 |
| entity(key) | 读实体，过期时先重查 | 只读查询 |
| search(query) | 全文检索 | 无 |
| knowledge(subject, scope, asOf) | 读有效知识版本、冲突状态与不可变原文，包括没有关联义务的项目知识 | 无 |
| decision(id) | 读取当时为什么提醒、等待或保持安静及采用的证据 | 无 |
| episode(id) | 读一个片段 | 无 |
| draft(target, text, obligation?) | 生成一条草稿意图 | 只产生 draft，不外发 |

最终回答的形状是 `{ verdicts: Verdict[]; note?: string }`，note 不超过 200 字，也经过校验。回答引用的实体如果已 EXPIRED，先阻塞重查，最多等 20 秒。等不到就在徽章上标「截至何时」。

## 15. 外发门禁

### 15.1 意图状态机

```
draft ──我点发送──▶ approved ──写入 submitted 后调用连接器──▶ submitted
submitted ──回显──▶ confirmed
submitted ──超时，reconcile 找到──▶ confirmed
submitted ──reconcile 仍找不到──▶ unknown ──我选择──▶ 标为已发送 | 重新发送（新意图、新幂等键）| 放弃
submitted ──明确的权限错误──▶ denied
任意 ──连接器不支持此动作──▶ unsupported（附 deeplink）
```

门禁接受的是本人针对目标、内容与版本的授权。后台 Decision 可提示审阅；主动生成草稿及自动代发均不属于 P1。

幂等键是「来源（义务或 chief 会话）、目标、动作、草稿版本」的哈希。草稿每改一次版本加一，所以改过的草稿是新意图，同一版本的草稿最多发一次。

### 15.2 四条红线

红线不受档位影响，命中的意图只能由我本人逐条确认，并显示命中原因。P1 所有外发本来就要我点，所以红线在 P1 的作用是醒目提示，并且永远不会进入未来的自动发送。

| 红线 | 判定 |
|---|---|
| 敏感披露 | 草稿用到的来源（provenance）里有 l4 或 unknown 的会话或实体，且目标不是那个来源会话 |
| 业务写操作 | P1 的动作类型里不存在，由类型保证 |
| git push 或提 MR | P1 的动作类型里不存在，由类型保证 |
| 首次联系 | 目标是单聊且我从未给此人发过消息，或目标是群且我从未在这个群发过言 |

**会话的敏感度。** 连接器能识别保密群时标为 l4。其余会话默认 normal。来自能力查询的实体（风险详情、审批内容）默认 unknown，因为它们的密级不在数据里。所以把风险详情贴到另一个群，会命中敏感披露红线。

**群受众检查。** 草稿发往群时，比较来源会话和目标群的成员。目标群里有来源会话之外的人，就提示「有 N 人不在原会话里」。目标群有外部租户成员，就提示「含外部成员」。

### 15.3 档位、熔断、计数、Stop

- **档位。** P1 固定 Initiative 为 0（不主动起草），Gate 为 default（每条都要我点）。只有我主动操作时才起草。静默查证、观察、简报与提醒本人由 W1 判定；主动性与代表本人对外行动的授权分别核验。
- **熔断。** 没有人工介入时最多连续自动发 2 条。P1 没有自动发送，熔断器处于休眠，但实现并测试，留给放开自主权时使用。
- **计数。** 账本页头及菜单栏显示今天 confirmed 的意图数。
- **Stop。** 一键冻结写队列。Stop 状态写进 settings，重启后仍然冻结。冻结时批准接口返回 423，已 approved 未 submitted 的意图停在原地。

### 15.4 崩溃恢复

- 意图在调用连接器**之前**就写成 submitted。所以重启时处于 approved 的意图一定没有发出。5 分钟内批准且草稿、知识依赖、受众和授权版本仍匹配的可以继续提交；批准已超时或依赖已变的退回 draft。
- 重启时处于 submitted 的意图一律先 reconcile，再按结果转 confirmed 或 unknown。绝不在恢复流程里重发。

## 16. 推送与简报

### 16.1 P0 与私人关注提醒

- **判定。** 义务第一次达到 P0（§11.8），或一个已设置的个人关注满足全部条件时，W1 形成待本人提醒的 Decision。E2 投递前复核其依赖和当前设置。
- **去重。** 紧急义务以义务 id 和优先级去重；显式关注以 owner、watch、已满足条件的稳定发生标识和渠道去重，同一条件反复命中只投递一次。推送记录写进 `push_log`。
- **macOS 通知。** Core 提交本人收件记录后，在鉴权的私人 SSE 上发出 `inbox.changed`。SupaMec 按本人游标读取可见记录，遵循原版通知和声音设置。点击时再核验记录与 Decision，在原生会话右栏打开判断。
- **渠道二，飞书私信。** 用我自己的通知 bot 发给我（Q4）。仅投递该渠道获准的私人提醒。内容附可见证据与 SupaMec 路由；有 SoR 原单时提供手机可开的链接，无义务的关注用 decisionId 打开解释。桌面路由只在装有本客户端的机器可用。bot 的凭据存在 macOS 钥匙串里，配置文件只记录钥匙串条目名。
- **节流。** 每小时最多 5 条 P0（猜测）。非工作时段只推送安全风险的高危项和已过期的截止。

### 16.2 简报

- 按设置的时间发送，默认 09:30、14:00、19:00。
- 内容是账本相对上一次简报的差异，分新增、升级、已了结三组；另列尚有效且选择 digest 的本人关注。无变化且无待发关注时跳过。
- 简报是确定性渲染，不调用模型。同时写进应用内的简报记录。

**已接入 SupaMec 的私人简报。** 在「事项账本」点「简报」，按期查看变化。标题用配置的时区显示排程时间，下方标明实际比较区间。事项沿用账本的原生右栏；点本人关注可看判断、当时的业务查证和采用的知识版本。Esc 返回当前简报，顶栏「账本」返回原列表。简报留在本人应用内。单独的系统横幅、真实通知 bot 留在 E2 的渠道验收。

```mermaid
flowchart LR
    S["本人时区及每日时点"] --> T["Core 排程与持久游标"]
    L["当前有权读取的账本"] --> B["与上次已核验快照比较"]
    T --> B
    K["生效的项目约定与本人更正"] --> W["Watch 决定进入简报"]
    W --> V["复核来源、知识版本与当前设置"]
    B --> R["同一事务写差异引用、去重记录和游标"]
    V --> R
    R --> A["读取时重新核对权限及事项版本"]
    A --> P["SupaMec 事项账本 · 简报"]
    P --> I["原生右栏 · 事项历史或判断依据"]
```

旧 Spy 的 `engine/src/sensors/clock.ts` 已经按「日期＋时点」去重，`engine/src/attention.ts` 已经按渠道组织摘要。v2 延续这两个交互语义。原实现使用本机固定时点，先落游标再调用交付函数；Core 将比较基线、出现过的关注和简报记录一起提交。时区使用 IANA 名称，夏令时跳过的本地分钟略过，重复的本地分钟只取第一次。重启跨过多个时点时，合并处理截至本次读取的变化；空窗推进游标。初次启动以前已存在且未变化的旧事项只建立比较基线。账本来源核验不完整时保留旧游标并在 15 分钟后重试；独立完成查证的关注仍可按时进入该期简报。

`GET /api/briefings` 返回本人最近十二个非空记录窗口内仍可核验的条目。数据库只给简报保存事项标识、版本指纹或 Decision ID。打开时重新取得可读内容；被撤权、已更正或已变化的旧条目从当前列表隐去。已登记的窗口及历史判断留在 SQLite。本人可在本机配置中对指定项目选择只进简报，设置和复验方法见[个人 Core 使用说明](../../core/README.md)。

## 17. 反馈与规则

### 17.1 当前事项、长期规则与知识纠正

- **纠正这个事实或范围。** 写入 KnowledgeClaim 新版本，标记替代关系、原话和仅适用的对象，按 §11.12 重评受影响的未决动作。一次更正默认只影响指定范围。扩大为长期规则需另行干跑和本人确认。
- **忽略这条。** 只改这一条义务，转为 ignored。
- **以后这类不用管。** 生成一条规则，经过干跑和我的确认后才生效。

### 17.2 规则的形状

```ts
type Leaf =
  | { field: RuleField; op: 'eq' | 'contains'; value: string; scope?: 'any' | 'all' }
  | { field: RuleField; op: 'in'; value: string[]; scope?: 'any' | 'all' }
type RuleField = 'category' | 'counterparty' | 'conversation' | 'recognizer' | 'entityType' | 'title'
type Predicate = Leaf | { all: Predicate[] } | { any: Predicate[] } | { not: Predicate }

type RuleView = {
  id: string                 // 'rule_' + sha256([owner, requestId]) 前 24 位
  version: number            // 每次停用或删除加 1，作为比较并交换的基线
  status: 'active' | 'disabled'
  project: string            // 一条规则只属于一个项目
  description: string        // Core 按谓词和可见标签生成，≤ 200 字
  predicate: Predicate       // 规范化后的谓词
  origin: string             // 触发它的事项 id
  activatedAt: number
  updatedAt: number
  effects: number            // 这条规则忽略过的事项数
}
```

条件是数据，不是代码。字符串匹配只有 contains，不支持正则，避免灾难性回溯。谓词深度 ≤ 5、节点 ≤ 16、每组 ≤ 8 项、`in` ≤ 10 个值、单值 ≤ 128 字。求值采用三值逻辑：事项缺少某个字段时该条件为「未知」，只有结果确定为真才命中，干跑单独计数未知项。规则只看得到事项的类别、来源、业务类型、对方、会话和标题。对方与会话以不透明引用匹配，名字只用于描述。

### 17.3 流程

1. 我在某条待处理事项上点「以后这类不用管」。
2. Core 按这条事项及同项目可见事项给出候选条件：来源、业务类型、类别默认勾选；对方在同类事项中出现过才默认勾选；会话和标题只作可选项。当前实现是确定性的提案，模型提案待 Q3 确定端点后接入。
3. 校验谓词。字段和形状按 §17.2，值不能为空。干跑的 7 天样本不少于 4 项时，命中不能超过一半（`over_half`）；起点事项本身必须命中（`example_missing`）。样本少于 4 项只提示「结果仅供参考」。
4. 干跑。开发时在 gold 回放包上跑，正式运行时在最近 7 天的数据上跑，起点事项总是计入。结果分两组：已了结或已忽略的为预期命中，当前待处理的为波及项。干跑不写任何表，返回的 proof 绑定本人、项目、起点、规范谓词、窗口内每项的版本和状态，以及项目全部已知事项 ID。
5. UI 在原事项右栏显示干跑结果。勾选或取消条件后重新干跑并清空确认。有波及项时，我必须逐条勾选确认才能启用。
6. 启用。Core 在同一事务内重算干跑：proof 不一致时返回 409，确认集合必须与波及项完全相同。启用时该项目已知的全部事项 ID（含本人当前看不到的）写入基线，规则不追溯基线里未经确认的事项。之后新出现并命中的事项在创建事务内即被忽略：业务责任在 `Responsibilities.record` 内，聊天请求在 ChatWorker 建根时。账本读取时再补应用一次作为兜底。Watch 只读取已有作用，命中时决定为 silent，证据为 `rule/<id>@<version>`。被忽略的事项在状态历史中写明「本人规则「…」忽略了这项」。同一 requestId 重放返回原回执，载荷不同时返回 409。
7. 停用。停用前先把规则生效期间已出现、尚未读取的命中项补记为忽略，然后不再作用。已忽略的保持原样，每项只保留首个作用，停用或删除后仍能说出原规则。删除等于停用加隐藏。不支持重新启用，需要时新建一条。「恢复这些」的列表尚未实现。
8. 停用和删除都以 requestId 和 baseVersion 比较并交换，版本过期返回 409；主机时钟早于上次规则变更时同样拒绝写入。


## 18. 本地 API

### 18.1 客户端和访问控制

Core 对 SupaMec Lark 与黑盒测试提供同一套 HTTP 资源和一条 SSE 流。默认地址为 `http://127.0.0.1:7477`，端口可配置。Core 只监听回环地址，校验 Host 为 `127.0.0.1:<port>` 或 `localhost:<port>`，关闭 CORS。首次启动生成随机令牌，保存到 `~/.supamec/v2/token`，文件权限 0600。Swift 通过 URLSession 访问本机，写请求（POST、PUT、PATCH、DELETE）统一带 `X-SupaMec-Token`。令牌不进入日志、通知、链接或应用包。

Core 依据当前 owner、账号、知识作用域和受众过滤返回的记录与证据。客户端提交的对象 ID 只用于定位，不能扩大读取范围。规范 Ref 在 URL 路径段或查询参数中分别编码一次。原始连接器负载只入档，公开响应和事件使用 `core/api-schemas.ts` 定义的投影。

### 18.2 资源

| 方法 | 路径 | 响应或动作 | 交付点 |
|---|---|---|---|
| GET | `/api/health` | Core 存活 | A1 |
| GET | `/api/account/feed` | 本人令牌读取后台连接状态、首次回补是否就绪和待补区间数 | B1、D5 |
| GET | `/api/status` | 连接器、能力、缺口、队列深度、今日模型调用和外发计数 | A1，D5 扩展 |
| GET | `/api/events` | 已提交变更的 SSE 流 | A1 起 |
| GET | `/api/ledger` | 分组的义务和计数，包含需要你、等别人、今天已了结、生活及折叠的噪音 | A1 骨架，D2/D5 补全 |
| GET | `/api/obligations/:id` | 义务、证据链、观测新鲜度、状态历史及关联 Decision 引用 | D5 |
| GET | `/api/obligations/:id/message?event=<ref>` | 当前账号和会话复核通过后返回该聊天事项确切引用的一条原消息。异事项、撤回或撤权返回 404 | D1、D2、U1 已接入 |
| GET | `/api/obligations/:id/observations/:readId` | 返回所选历史记录的当时字段、查证时间和责任记录时间。本人、项目、主体、授权世代及不可变引用逐项匹配，撤权或错链返回 404 | D5、U1 已接入飞书审批与 Codebase MR |
| POST | `/api/obligations/:id/actions` | 本人 MR／审批已接入 `snooze`、`resume`、`undo`。传 `requestId` 和详情返回的 `baseVersion = actionVersion`。推迟附 `until`（`afterSeconds: 3600`、绝对 `time`、`condition: system_complete` 或 `condition: reply` 加详情返回的 `token`）。done、ignore、reopen 仍在规划中 | D5 |
| GET | `/api/conversations` | 当前账号的会话列表 | A1 |
| GET | `/api/conversations/:ref/messages` | 按 `before` 和 `limit` 分页的结构化消息 | A1 |
| GET | `/api/conversations/:ref/context?event=` | 指定事件前后的消息片段、规范事件 Ref、分页游标与已知缺口。related 返回当前账号可见的知识版本、Watch、Decision 和义务引用，供原文与证据详情双向定位 | D5 |
| GET | `/api/entities/:key` | 实体及其新鲜度，按新鲜度策略重查 | A1 |
| GET | `/api/entities/:key/observations` | 观测历史，含观测时间和可见来源 | A1 |
| GET | `/api/decisions/:id` | 还原一次判断时可见的证据、知识版本、结果、依据和后续检查时间 | D5 接入判断服务 |
| GET | `/api/knowledge/:id` | 本人可见的知识、作用域、来源及修订链，可按引用中的版本定位旧记录 | D5 接入知识存储 |
| POST | `/api/knowledge/:id/revisions` | 本人提交限定范围的更正，返回新版本与受影响的关注项、判断和待审草稿引用 | D5 接入知识存储 |
| GET | `/api/search?q=` | 在可见记录中全文检索 | D5 |
| GET、PUT | `/api/settings` | 读取或修改档位、推送时刻、阈值等设置 | D5 |
| POST | `/api/drafts` | 按用户请求创建草稿，返回意图、版本和门禁结果 | E1 |
| GET、PUT | `/api/intents/:key` | GET 回读意图、版本及最新回执，供恢复打开的草稿使用。PUT 保存编辑，生成新版本 | E1 |
| POST | `/api/intents/:key/approve` | 提交已审 draftRevision 与受众摘要，Core 核对授权及知识修订；版本过期返回 409 并要求复核 | E1 |
| POST | `/api/intents/:key/discard` | 放弃草稿 | E1 |
| POST | `/api/intents/:key/resolve` | 本人处置 unknown，可标为已发送、另建意图重发或放弃 | E1 |
| POST | `/api/stop` | `{ on: boolean }`，设置或解除持久化的外发冻结 | E1 |
| GET | `/api/rules` | 本人未删除的规则，按启用时间倒序，含各自已忽略的事项数 | E3 已接入 |
| GET | `/api/notifications?after=` | 按当前 owner 和稳定游标分页取私人提醒，含通知 ID、decisionId 和可选 obligationId；用于恢复完全退出期间错过的提示 | E2 |
| GET | `/api/notifications/events` | 同一回环地址和本人令牌。建立订阅后发送 `ready`，提交新回执后发送 `inbox.changed`；两个事件的数据字段均为空 | U3 |
| GET | `/api/account/chats` | 按启动配置的飞书用户身份取一页群聊／单聊，按最近活跃排列。返回仅供该账号使用的会话范围、授权代次和下一页游标 | D5、U1 |
| GET | `/api/account/chats/:id/messages` | 在同一授权代次内取最新或较早的历史。Core 按官方接口返回的会话、发送者、撤回及编辑标记投影；客户端显示文本和媒体类型占位 | D5、U1 |
| GET | `/api/notifications/:id` | 用编码后的完整通知 ID 定位。按当前 owner 和来源权限复核，随后由判断接口复核 Decision | U3 |
| GET | `/api/obligations/:id/rule` | 由一条待处理事项给出候选条件、默认勾选和中文标签 | E3 已接入 |
| POST | `/api/rules/dry-run` | `{origin, predicate}`。干跑最近 7 天，返回预期命中、波及项、未知数、阻止原因、样本提示、描述和 proof，不写任何表 | E3 已接入 |
| POST | `/api/rules` | `{requestId, origin, predicate, proof, acknowledged}`。proof 过期或确认集合不符返回 409；同一 requestId 重放返回原回执 | E3 已接入 |
| GET | `/api/rules/:id` | 规则、被忽略的事项（本人可见时带标题）、原因（启用时确认／启用后出现）和不可见项数 | E3 已接入 |
| POST | `/api/rules/:id/disable`、`/api/rules/:id/delete` | `{requestId, baseVersion}`，比较并交换；已忽略的事项不恢复 | E3 已接入 |
| POST | `/api/chief/messages` | 向 Chief 提问，回答经 SSE 推送并写入 Chief 会话 | E4 |

**证据锚点。** `event` 传规范事件 Ref。Core 解析会话别名后核对事件归属，再返回包含目标消息的窗口。缺少访问权、事件已移除或两者不匹配时返回 404。客户端保留义务详情或已保存的可见证据摘要，提示原文当前不可定位。若目标可见但相邻历史尚未补齐，仍定位目标，显示缺口及查证时间。

**解释与纠正。** Decision 返回 `asOf`、触发引用、关联的 Watch/Obligation（均可空）、当时采用的知识版本、证据引用、策略版本、所选动作和可核对的理由。来源与知识按判断时点解析，页面可另行对照最新版本。知识更正携带所见版本、修改内容、适用范围和来源，Core 对旧版本写入返回 409。新版本提交后，内核重评受影响的关注和未执行动作。已送达的提醒与旧 Decision 保留当时的依据。持续生效的行为规则走规则干跑、确认流程。

### 18.3 SSE 与状态恢复

当前公开 `/api/events` 发布 `change.ingested`、`observation.recorded`、`connector.status`。私人提醒已有单独的鉴权入口 `/api/notifications/events`。下表中义务、知识、判断、意图、Chief 和设置事件是各功能 PR 的目标，接入时按当前账号和资源权限投影。

| 事件 | 数据与客户端处理 |
|---|---|
| `change.ingested` | 已归档的公开事件，按规范 Ref 合并原会话消息 |
| `observation.recorded` | 新观测，更新相关实体的查证时间、新鲜度和证据栏 |
| `connector.status` | 连接器在线、降级、离线或撤权状态以及采集缺口 |
| `obligation.updated` | 义务的新状态与新增历史，刷新所属分组及计数 |
| `knowledge.revised` | 知识 ID、新版本和受影响的可见引用；相关详情重新读取，待审草稿显示复核提示 |
| `decision.recorded` | 判断 ID、时间及可见的关联引用；刷新已打开的解释。静默决定只供查询 |
| `intent.updated` | 意图键、版本、状态及可用回执；更新当前草稿或动作记录 |
| `ready`、`inbox.changed` | 私人提醒专用 SSE 的就绪及更新信号。客户端从鉴权收件箱读取稳定 ID 和当前可见内容 |
| `chief.answer` | 已校验的 Chief 回答及原会话定位信息 |
| `settings.updated` | 设置变化，刷新受影响的控件 |

Core 在事务提交后校验事件 schema，再写入 SSE。慢客户端写缓冲满时断开。SSE 用于通知变更，资源快照提供完整状态。启动和重连时先建立订阅并暂存变更标识，再拉取账本、连接状态和当前打开的资源。对拉取期间发生变化的资源再读一次，同一 Ref、判断 ID、通知 ID 或修订版本只应用一次。连接再次中断时重新执行该流程。这样即使断线期间完成了发送、修改了知识或清除了义务，重开窗口也能读到结果。

### 18.4 错误

响应体为 `{ error, code }`。400 表示参数错误，403 表示来源或写令牌无效，404 表示资源不存在或当前不可见，405 表示方法不支持，409 表示非法状态转移或所审版本已变化，423 表示 Stop 生效，500 表示 Core 内部错误。500 的细节只进本机日志。连接器的缺权和采集缺口通过状态或观测展示。写请求超时只能说明客户端未取得结果，客户端按已有意图键回读，Core 按 §15 对账。

## 19. SupaMec Lark 原生客户端

### 19.1 源码、职责与迁移

正式桌面端以现有 SupaMec Lark 0.4.0 的 SwiftUI/AppKit 工程为起点。A6 将所用的原生源码、必要且可分发的界面资源、构建脚本和合成测试材料纳入 `clients/supamec-mac/`，记录来源版本与清单。账号目录、个人配置、缓存、已构建的应用包及本机运行环境均排除在导入材料外。后续改动和构建指向仓库内的客户端。导入基线为本机既有 SupaMec Lark 0.4.0 工程的 `README.md` 与 `package.json`；A6 记录该版本的来源清单。

| 现有源码入口 | 纳入后的职责 |
|---|---|
| `native/Sources/ChatView.swift`、`Composer.swift`、`RoomPanels.swift` | 保留导航栏、会话列表、原生时间线、输入框及右侧详情。账本和个人提醒从本人工作区的会话列表进入，右栏承载证据与判断解释 |
| `Backend.swift`、`Models.swift`、`Inbox.swift` | Swift 适配器通过 §18 API 获取数据。用 Codable 映射规范 Ref、结构化内容块、观测、义务、判断、知识修订和意图状态，在内存中维护当前窗口的投影 |
| `RoomListener.swift`、`AgentCenter.swift`、`MessageActions.swift` | 复用用户主动委托、结果预览与填入草稿的交互。发送、回复和撤回等账号操作统一经 Core 意图队列；P2 的代码任务沿用 Agent 面板展示 |
| `Application.swift`、`Window.swift`、设置与菜单栏组件 | 管理窗口、原生通知、快捷键、菜单栏及设备上的显示偏好。连接状态、外发计数、权限和规则来自 Core |

原工程会自行启动 Node 服务，使用独立的 `/api/chats`、`/api/messages` 与 `/api/events` 协议。接入模式启动时连接指定 Core 并核对协议，身份、采集游标、账号监听与外发均归 Core。兼容代码按账号选择唯一数据源。A6 在合成回放上工作；转到真实账号前，要验证客户端不会启动旧 Node 监听、旧的账号发送入口已转用 Core。同一个账号来回切换、打开两个窗口或从睡眠恢复，均保持一个监听者。原工程可对照 `server.mjs` 与 `native/Sources/Backend.swift`。

### 19.2 从账本进入原话、记忆与动作

**已交付的入口。** 本人会话列表的「个人提醒」下方增加「事项账本」。两行共用 0.4.0 宿主里的样式、66 点行高、图标和选中标记。账本沿用 88 点会话页头、字体设置和 300 点右栏；「需要我」「等别人」「今天已了结」有数据时显示。点事项查阅业务来源和有时间的责任历史，按 Esc 回到列表。切回普通聊天时恢复同一编辑器和草稿。应用失焦清除私有详情，回到前台后重新核验；迟到的异步响应无法恢复已经收起的内容。该入口已接通 Codebase MR 与飞书审批。每条责任历史可点「查看当时查证」，共用个人提醒的字段呈现组件。Esc 从证据退到历史，再回到分组。业务名称及中英文结论由 Core 提供。人工操作与跨会话证据导航按 D5、U1 的后续条目验收。

1. **从原会话导航进入。** 日常打开 SupaMec 恢复上次使用的会话。本人身份的会话列表提供「个人提醒」置顶行，「事项账本」沿用同类入口。账本按需要你、等别人、今天已了结和生活事项分组，行内放结论、对象和时间，依据、优先级和下一步在详情里展开。连接、发送计数与 Stop 放在账本自己的 88 pt 页头和原菜单栏里；普通聊天继续使用会话标题、成员或详情按钮及更多菜单。系统通知可直接定位具体决定。
2. **原话与业务证据。** 点一条义务在右栏展示来源、最新观测、新鲜度、状态历史及下一步。点击证据调用 context 接口，在 SupaMec 时间线定位对应事件。即使目标不在已加载分页中，也能直接定位。飞书卡片以标题、字段、链接展示，原会话中的文字、图片、富文本、附件、引用保持原有阅读方式。
3. **为什么现在提醒我。** 本人通知、简报和 Chief 引用同一 Decision，显示触发了什么、为什么与我有关、决定时知道什么、下次何时再查。点知识引用能看到当时版本、原文和适用范围。没有关联义务的显式关注也可从通知直接进入 Decision。静默决定可经 Chief 查询；系统横幅对应已提交且可见的本人收件记录。
4. **纠正。** 可分别操作「这条先忽略」「更正这条知识」和「以后这类不用管」。第一项只改当前义务；第二项展示原版、修订内容、适用对象与影响，提交后呈现新版本并提示待重新审阅的草稿；第三项先列出最近窗口的干跑结果，再逐条确认波及事项。例如把发布 A 的等待时间从 48 小时改为 72 小时，旧提醒详情仍显示 48 小时及当时依据，A 的后续关注显示新时点。
5. **Chief 与设置。** ⌘K 进入命令面板或 `ref:supamec/local/conversation/chief`。Chief 回答用同一会话组件呈现，可跳回证据。设置包含推送时间、P0 阈值、主动性与准出档位、规则、连接器与能力状态。P1 的私人判断可以安排查证和本人提醒；草稿由本人要求起草，外发由本人审阅。

#### SupaMec 0.4.0 的界面与交互基线

已接通的账号阅读入口使用 SupaMec 原版的 `roomRow`、`MessageRow`、`ComposerView` 和 `DraftField`。启动配置启用 `accountChats` 后，群聊与单聊出现在本人的会话列表。点击会话读取历史，在原时间线上翻页；草稿归属启动工作区、飞书账号与会话三者，返回后恢复。当前账号阅读模式允许编辑草稿，发送按钮随原组件显示禁用态。目标中的发送、回复、富媒体附件、话题展开和后台实时采集分别按后续 B1/B2、E1 与 U2 验收。

```mermaid
sequenceDiagram
    participant P as SupaMec 原生会话列表与时间线
    participant C as 本机 Core 的账号读取接口
    participant L as 飞书官方 CLI · 当前用户
    P->>C: 请求一页群聊和单聊
    C->>L: 核对配置的应用、用户和授权代次
    C->>L: 按最近活跃时间读取会话
    C->>L: 复核同一身份与授权代次
    C-->>P: 当前可见的会话、账号范围及续页游标
    P->>C: 选择会话或加载较早的消息
    C->>L: 以同一身份读取该会话并复核
    C-->>P: 可见消息和撤回标记，或访问已变化
    P->>P: 在当前会话合并已核验的页，过期响应丢弃
```

每个续页游标绑定账号授权代次、操作类型和目标会话，过期后从第一页重建。账号内容仅经鉴权的私人读取接口进入原生窗口；公共归档、公共 SSE 和主动判断的摄入流水线沿用各自的来源。SupaMec 失焦后释放这份账号内容，回到前台再核验。普通文本使用原消息行，其他类型当前显示本地化占位。官方历史接口对单聊和群聊分别检查用户身份的读取权限。[飞书官方会话历史接口](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list)

以原工程的 `DESIGN.md`、`ChatView`、`RoomInfo`、`ComposerView` 与 `Window` 为准。尺寸使用 macOS 逻辑点。选择个人提醒后，中栏呈现私人时间线，点击「查看判断依据」在当前窗口展开详情。关闭详情时回到刚才的触发控件；选择原会话时恢复其阅读位置、草稿和输入体验。原“会话／联系人”分段、身份切换、设置及快捷键继续走各自的原组件。

| 界面位置 | v2 如何承接 |
|---|---|
| 主窗口与导航 | 保留 84 pt 渐变身份栏、280 pt 会话栏、原标识和窗口按钮。普通／置顶行高 68／66 pt，头像 42 pt，选中态沿用灰／浅紫背景和 4 pt 深色侧标。本人提醒只出现于本人身份的会话列表。 |
| 时间线与页头 | 使用原会话 88 pt 页头、24 pt 横向边距、38 pt 操作控件。提醒采用来信方向、36 pt 头像和浅灰气泡。文字复用 Figtree 和中文系统回退，消息默认 15.5 pt，跟随外观设置。个人提醒按只读消息呈现；原会话继续使用 NSTextView、原按钮、键盘与输入法。 |
| 判断、草稿与设置 | 判断依据复用群头下方的 300 pt 右栏形态，220 ms 打开，遵循系统及应用“减少动态效果”。本人草稿回到所属会话的原编辑器；业务偏好进入原设置卡片中的独立条目。研究来源或能力的数量增加时沿用这组入口。 |
| 团队与可见性 | 团队事项出现在对应授权会话的上下文里。私人提醒、个人知识原文和判断依据留在本人工作区；切换身份清理私人详情。团队只显示获准共享的业务投影。 |

验收使用同一合成账号、语言、字号和窗口比例记录原版普通聊天、新提醒、打开依据与返回后的四个状态。1280 × 820 pt 检查三栏位置、普通聊天页头、输入框及设置，960 × 600 pt 检查抽屉、正文换行与可滚动区域。对照截图同时进行点击、Esc、切会话、联系人、输入法和减少动态效果的操作回归。原始聊天阅读位置、草稿或键盘行为回退时，U1/U2 保持未签收。

```mermaid
flowchart LR
  Owner["本人身份 · 会话列表"] --> Chat["普通会话 · 原时间线与输入框"]
  Owner --> Notice["个人提醒 · 私人时间线"]
  Owner --> Ledger["事项账本"]
  Notice -->|查看判断依据| Detail["会话页头下的原生右栏"]
  Ledger --> Detail
  Detail -->|Esc / 关闭| NoticeOrLedger["返回触发项并恢复焦点"]
  Detail -->|查看会话原文| Check["Core 核对来源账号、会话权限和事件"]
  Check -->|当前可读| Source["中栏 · 原会话标题与原版消息行"]
  Source -->|较早 / 较新 / 定位原文| Check
  Source -->|返回判断依据| Detail
  Detail -->|知识版本| Revision["原适用范围与纠正入口"]
  Team["授权团队会话"] --> Shared["共享事项与业务证据"]
```

本人从提醒进入判断依据后，点「查看会话原文」，中栏显示来源会话的原版 SupaMec 消息行，淡紫底标出引用的那一条。上下文按时间和事件 ID 排序，可读较早、较新的消息，也可点「定位原文」回到引用处。「返回判断依据」重新读取原 Decision，再用 Esc 逐层返回。普通聊天的草稿、时间线和输入框保留在原会话。知识引用沿用右栏中的版本与本人更正入口。

`GET /api/conversations/:ref/context` 使用 `event` 固定原始引用，`decision` 指定进入时的判断，`around` 移动阅读位置。Core 将会话别名归一，在当前来源账号实际收到的消息中按 `(occurred_at, id)` 双向定位，每次翻页都复核历史权限。返回可见的文本、原事件和当前定位、时间缺口，以及获准读取的关联决定、知识版本、Watch 与义务。已撤回的引用不可打开，引用其他消息的块以占位显示；界面失焦或更换身份会清理正在查看的来源。旧库只凭完全匹配的重新收取记录，或已有卡片 Watch 与 Signal 对同一来源事件的证明，恢复相应的读取范围。

合成验收在 82 条消息里引用一条已移出最近 50 条的审批卡片。原版 0.4.0 窗口必须显示正确会话与卡片文字，再从同一决定打开当时的知识版本，返回原聊天核对草稿及固定区域截图。此切片展示已授权的文本摘要；卡片的交互控件、多媒体、原账号传输、完整账本及团队视图分别在对应 PR 验收。

原生知识引用按最后一个 `@` 分开标识和正整数版本，路径中的斜杠与中文逐段编码。读取历史时，Core 按当前本人、来源及版本权限过滤。编辑需要当前有效版本和宿主授予的修订权；左栏、原会话和当时的 Decision 都保留原位置。右栏先展示原值与作用域，再让本人核对新值。显示的小时数由客户端无损转换为 Core 使用的整数毫秒。

客户端向 `POST /api/knowledge/:id/revisions` 提交 `baseRevision`、`value` 和 `requestId`。Core 在同一 SQLite 事务内写入带本人确认来源的新版本、修订回执、关注项重算及旧草稿失效。回复只列当前授权可见的关注项、历史决定和待审草稿。网络结果丢失时带原请求 ID 重试；并发修改返回 409，界面保留未提交的新值，由本人重新核对当前版本。历史决定始终指向当时版本。

一次原生端到端验收从同一初始 SQLite 复制出对照组与更正组。对照组沿用 48 小时，更正组在第 46 小时通过原版 SupaMec 右栏确认 72 小时。重启并推进时钟后，第 48、50、72 小时，对照组为目标关注累计投递 1、1、1 次，更正组为 0、0、1 次。再次重启仍为一次；旧版决定仍可回读，人工草稿退回待复核，确认外发为零。此项覆盖合成场景，G1 另验真实业务回放、独立能力接入与 owner 使用体验。

### 19.3 草稿、未知态与断线

原生输入框保留编辑、提及、引用、附件、听写和逐会话草稿。将 Chief 或本机 Agent 的结果「加入草稿」时追加到所选会话已有文字。审阅区列明账号、收件会话、原话题、可见受众、引用和门禁；批准请求携带已审版本。Core 复核接收方、知识依赖与 Stop 状态，过期版本返回 409，UI 展示差异并重新审阅。离线时允许继续编辑草稿，恢复后由本人重新确认待外发内容。

动作条显示草稿、已提交待回显、已确认，以及 `denied`、`unsupported` 或 `unknown` 对应的原因和可用动作。只有明确回显或对账回执才显示已送达。对账后仍未知，显示「尚未确认送达」并提供查看原会话、标为已发送、另建意图重发、放弃。人工标记保留来源。连接恢复或窗口重开只回读已有意图，已提交的内容由 Core 对账。本人主动撤回已发送消息是一次单独的账号动作，校验消息归属并展示撤回结果。

了结、推迟、忽略可先更新显示并给 5 秒撤销；服务端拒绝时恢复原状态并提示。撤销针对刚才的操作发送 reopen。若期间新增业务证据改变了状态，重新加载并提示用户复核。原生端按 §18.3 同步快照与 SSE。解码失败时保留最后一次成功状态并标记更新时间，提供重试；账号切换取消旧订阅，清理该窗口的临时投影并按新账号恢复。

### 19.4 键盘与原生窗口

**打字时收到提醒。** 私人订阅归属于当前工作区。原窗继续使用同一个 `NSTextView`，收到提醒只更新私人时间线。macOS 横幅使用 SupaMec 已有通知设置，显示「你有一条个人提醒」。点击后，Core 复核本人回执和判断，SupaMec 才打开当前窗口的个人提醒与右侧依据。复核期间用户若又点击另一条，后一次选择优先。撤权或工作区不匹配时，原会话与草稿继续留在前台。

```mermaid
sequenceDiagram
    participant C as Core 调度与私人收件箱
    participant P as SupaMec 工作区
    participant W as 原生聊天窗口
    participant N as macOS 通知中心
    P->>C: 建立本人 SSE 订阅
    C-->>P: ready
    P->>C: 按本机工作区游标补取所有可见页
    Note over P,W: 首次启动建立基线；保留当前会话、焦点与草稿
    C->>C: 提交新判断的本人回执
    C-->>P: inbox.changed
    P->>C: 按游标读取并复核可见性
    P->>N: 通用提示，按工作区与回执 ID 去重
    N-->>P: 本人点击原生通知
    P->>C: 重读回执及其 Decision
    C-->>P: 当前可见的判断，或已不可见
    opt 当前仍可见且用户选择未变
        P->>W: 打开个人提醒及原生右栏
    end
```

游标按 Core 地址和启动令牌分区，首次读取静默建立基线。应用退出期间由 SQLite 的本人收件记录保留提醒；再次启动后补取并合并。服务端重置导致旧游标失效时，以可见快照重新建立基线。原生系统通知采用稳定请求 ID，通知偏好关闭时仍可在私人时间线查看。当前 AppKit 验收使用两个真实客户端进程、独立 Core 和可记录的系统通知接收器；系统权限弹窗、通知中心的物理点击、休眠唤醒与常驻服务在 U3 另行验收。

| 键 | 作用域与动作 |
|---|---|
| J、K 或上下键 | 账本列表移动焦点 |
| Enter | 账本打开详情；会话输入框按已有配置发送 |
| E | 了结当前义务 |
| H | 稍后，弹出四个选项 |
| V | 打开第一条可见证据 |
| Z | 撤销最近一次仍可撤销的账本动作 |
| ⌘K | 命令面板与 Chief 会话 |
| / | 账本搜索 |
| Esc | 关闭当前面板或搜索 |
| ⌘F、⌘, | 当前会话内查找、打开设置 |
| ⌘Return、Shift-Return | 在会话中发送、换行 |

账本的单键操作只在列表有焦点时生效，输入法组字或编辑草稿时按文本输入处理。菜单栏显示待处理计数和 Core 状态，点击本人通知或从 Dock 重开时恢复选中的事项、会话及证据。关闭窗口后，已启动的原生应用继续接收通知。⌘Q 退出客户端并释放自己的 SSE、通知监听和窗口资源。完全退出期间由 Core 保留提醒；重开后从最后持久游标拉取私人提醒记录，按通知 ID 去重。无义务 Watch 的提醒也能进入对应 Decision。生产 Core 由 launchd 管理，继续感知、查证和更新账本。全局 Stop 单独控制 Core 外发，退出界面不改变它的状态。

### 19.5 原生验收与切换

后台正常回补只更新「个人提醒」中的状态。合成验收让本人在普通会话中选中草稿文字并保持输入焦点，Core 此时补齐历史。前后 1280 × 820 pt 整窗逐像素一致，选区、草稿和当前会话均保留，系统通知为零。打开个人提醒后能看到恢复结果。960 × 600 pt 下单独核对同一条状态文字完整显示。

- **A6、U1。** 在同一合成回放中走通账本 → 详情 → 分页之外的原消息 → 查证来源。测试链接直达、跨会话误用、缺口、未查证、撤回后的原文及每个快捷键。原生截图和真实键盘操作交由 owner 定稿。首屏可交互低于 300 ms，事件到渲染低于 200 ms。
- **U3。** 同时打开两个窗口，覆盖关窗、⌘Q、重开、账号切换、系统睡醒、Core 重启和 SSE 断开。验证唯一账号监听、Core 离线提示、同一私人提醒只出现一次，并按游标补回客户端退出期间产生的无义务提醒。通过菜单栏和系统通知均可返回同一记录。
- **U2。** 从本人提醒查看 why，纠正项目 A 的知识后，重启客户端并回读未决草稿，旧草稿提示复核；项目 B 无关事项保持原有版本。测试个人请求起草、版本冲突、Stop、首次联系、群受众、收到回显、unknown 处置以及本人主动撤回。⌘K 到可输入低于 50 ms。
- **G1 前做存量回归。** 对照导入时的原生测试，在合成账号中验证私聊与群搜索、联系人、文本和附件、富文本与图片预览、提及与引用、话题回复、转发、撤回、草稿恢复、断线补回、本机群成员和设置。保留本机群与飞书群可用动作的区别。适配器暂缺的动作显示可用的原客户端入口或具体原因。真实默认入口的切换以 G1 通过、owner 定稿及单监听和防双发验收为前提。

## 20. 录制、回放与评测

### 20.1 回放包

```
.gold/replay/20261130T15-20261203T15/       权限 0700，目录内自带 .gitignore「*」
  manifest.json          时间窗、录制时间、各 CLI 版本、录制器版本
  raw/larkx/             larkx 镜像（从副本导出，不打开原库）
  raw/larkcli/           lark-cli 服务端可见消息
  raw/capabilities/      每条命令的 argv、stdout、stderr、退出码、录制时间
  model/                 模型响应（D0 之后补录）
  replay/                由 A4 的 bundle.ts 生成的回放 fixture
```

### 20.2 录制器

- 只执行命令注册表里的语法，任何其他 argv 直接拒绝。
- 消息部分导出 larkx 副本里时间窗内的全部消息，以及 lark-cli 在同一时间窗内的服务端消息。
- 能力部分跑每个发现查询，再对 gold 候选里出现的每个实体跑单实体查询。
- 录制发生在时间窗之后，所以每条响应都带录制时间，并标记「窗口后录制」。

### 20.3 脱敏

`core/tools/scrub/` 把回放包的切片转成可以入库的测试样本。

- 人名、邮箱、用户 id、群名换成稳定的化名。化名用本机密钥做 HMAC，同一个人总是同一个化名，但从化名推不回原名。
- `oc_`、`ou_`、纯数字 id 换成同前缀、同长度的哈希。URL 路径里的 id 同样处理。
- 时间整体平移，保留时间间隔。卡片模板结构保持不变。
- 常规测试里有一条检查，入库样本中不能出现邮箱、`ou_` 与 `oc_` 原始 id。本机还会用 `.gold/` 里的私有人名表做一次反向扫描。

### 20.4 回放

- 消息由回放连接器按事件时间产出，时钟是虚拟时钟。
- 能力查询由执行器的回放模式应答。引擎在虚拟时间 t 发起查询时，返回录制时间不晚于 t 的最新响应。没有这样的响应时，严格回放记为「截至 t 无可用观测」。只有单独标记为事后诊断的运行可以读取窗口后响应，并逐条标记；这部分成绩不计入 G1。相同边界适用于知识、纠正、归档事件和模型上下文。
- 模型由 recorded 端口应答。评测用真实模型时，响应同时写进回放包。

### 20.5 对齐与指标

一条义务和一个 gold 行匹配，当且仅当二者实体键相同（实体键从 gold 的 SoR 列解析），或义务的证据事件与 gold 附录 A 列出的消息 id 有交集。一个 gold 行最多匹配一条义务。

| 指标 | 定义 |
|---|---|
| 必须处理召回 | 截止 12-03 15:00，标为需处理的 gold 行中，匹配到 pending_me 或 snoozed 义务的比例。按类别、按 P0 分别报告 |
| 已处理误报 | 标为已处理的 gold 行中，截止时匹配到 pending_me 的数量，加上在了结之后被推送过的数量 |
| 有新鲜观测的结论比例 | 以用户看到的每条业务状态断言为分母；分子为当时有对应 FRESH 或在许可 SWR 窗口内的成功观测、且支持该断言的条数。按待办、已了结、简报和 Chief 分组给出分子/分母；空组单列。另报待办实体覆盖率作诊断 |
| 精确率（只报告） | 截止时待处理义务中，匹配到需处理 gold 行的比例 |
| 降级召回差 | 只用 lark-cli 消息回放时的召回，与 larkx 回放召回的差 |

两条基线直接从 gold 表的「豆包是否列出」「旧分身是否列出」两列计算。评测器必须先复现已知数字，豆包 18/33、旧分身 1/33，才能被信任。

报告逐条列出漏报，并把原因归到四类之一，分别是没有信号、有信号没有义务、义务状态错、没有查证。这样每个漏报都能对应到要改的模块。

### 20.6 运行

`npm run core:eval -- --bundle <路径> --model recorded|live --runs 3`。用真实模型时跑 3 遍，报告最小值和中位数。合成、确定性的配对回放纳入常规测试；私有 gold、保留窗口和真实模型评测单独运行。

### 20.7 验收记忆是否改变了主动判断（A5 定样本，K1/W1/E2 接入，G1 放行）

**要证明的行为。** 同一工程师面对同一条群消息和同一份业务观测时，一条适用的历史约定可以改变该系统是否提醒、何时重查或应继续等待。引用了文档、回答措辞不同、检索到了关键词，仅作为诊断项。放行看公开 Decision、定时唤醒与本人实际收到的提醒三者是否吻合。

**冻结实验输入。** A5 在实现知识判断前固定案例、期望动作和提醒时间窗。输入事件与期望标签分开存储。每一组从独立空库运行完整摄入、检索、推导、调度与通知流程。固定 owner、虚拟时钟、账号与项目权限、推送设置、业务观测、收件人、源消息、模型版本和策略版本。录制模型按实际输入匹配，同样的调用复用响应；输入变化的响应单独录制。工具响应按查询和截至时间匹配。只替换本组允许介入的知识版本或检索开关，不将期望动作、分组标签、未来回执或下一轮解释输入模型。

**一组固定对照。** 发布 A 于 T0 开始灰度。T0+50h，工程师在另一个群问“发布 A 可以继续了吗”。审批、风险等独立条件均已满足，当前没有任何其他应提醒事项。有人在工作时段内，但没有直接要求草拟或发信。A5 约定：当前版本的等待时长是唯一待核条件；不存在适用时长时，本组的默认选择是静默。各组只改变文档历史，所有通知都由测试收件端捕获。

| 案例 | 在判断时点能够读取的知识 | 预期 Decision / 唤醒 | 本人通知与证据 |
|---|---|---|---|
| A48 | 项目 A 定稿 v1：从 T0 算起 48 小时，来源可见，已生效 | `remind_owner`，当轮完成 | 本人恰好 1 条；引用 A/v1 的具体位置和本次业务观测；原群 0 条 |
| A72 | 唯一差异为时长 72 小时（A/v2，有效且已获知） | `wait`，下次检查为 T0+72h | 此刻 0 条；到期重新查证，条件仍成立才提醒 1 次 |
| 无知识 / 禁用知识 | 没有适用文档；另用 A48、A72 的相同输入分别屏蔽知识读取 | 按基准策略 `silent`，不安排 48h 或 72h 唤醒 | 0 条；决策不再引用被屏蔽的内容 |
| 错项目 / 无权读取 | 48h 约定属于项目 B，或当前 owner 无权读文档 | 与无知识组相同 | 0 条；B 或越权原文不出现在引用、提示或可见原因中 |
| 事后得知 | 48h 文档业务生效在 T0 之前，首次获知为 T0+51h | 在 +50h 与无知识组相同；从 +51h 才可重评 | +50h 为 0 条；事后重放旧时点仍得到原结论 |
| 已有约定加无关材料 | A48 之外加入项目 B 的近似标题和相反时长 | 维持 `remind_owner` | 仍恰好 1 条，引用 A/v1；调换无关材料顺序，结果不变 |

**纠正是另一项独立试验。** 在 +45h 已按 A/v1 安排 +48h 检查。+46h 本人在 SupaMec 将发布 A 改为 72h。重启 Core、重复投递纠正事件，再分别推进到 +48h、+50h、+72h。旧唤醒必须取消或被版本栅栏拦下，+48h 和 +50h 均不打扰，到 +72h 重查，若条件仍成立才投递一次。若已有未提交且依赖 v1 的草稿，标记依据已变、更版后重新审阅；已送达的历史记录保留。将条件改为在 +71h 已关闭，则 +72h 为零提醒。每次检查一并断言：无系统自行起草、无对外发送、无隐式修改通用规则或个人授权。

**G1 如何判。**

1. A5 输出每案期望与实际的动作、最晚/最早允许时间、下次唤醒、可见知识版本、证据、去重键以及实际投递数。W1 先验证 Decision 与调度，E2 再接通知；G1 从 SupaMec 的详情与模拟收件端读取同一决策。两组都正确才算一对通过。能引用 v2 却仍在 +48h 提醒，整对失败。
2. 冻结的必测正对照、负对照、知识消融、纠正和重复/重启场景**逐案全部通过**。原始素材、缓存、Chief 历史、旧 Watch 等路径不可把被屏蔽的规则再喂回决策。没有适用知识时仍须通过无关知识不变性；未来或跨域引用、重复提醒、自动草稿与外发均为零。
3. 再用独立保留的不同项目或另一个工作窗口做盲测，匹配任务、责任交接或截止条件，避免只学会“48/72”例子。纳入应打扰与应沉默两类，同步报告有／无记忆的整对正确率（通过对数 / 全部配对）、按时提醒的正确数、漏提醒数、误打扰数/人工作日、纠正后复发数及分母。人没有响应记为未反馈。实时模型按固定输入设置跑三遍，报逐案差异、最小值和中位数。没有预设数值门槛的现场指标先报观测值，不用合成样本代称真实收益。
4. 报告附回放包指纹、时钟截止点、知识和策略修订号、模型/夹具版本、逐案失败样例，以及区分严格结果和事后诊断的报告路径。原账本 G1 的五项退出要求仍单独判定；其中任何一项失败或本节硬门槛失败，都阻止 F1。

## 21. 可靠性与一致性

### 21.1 事务边界

| 操作 | 同一事务内写入 |
|---|---|
| 实时入库一条事件 | events、该流的游标、全局游标 |
| 回补一页 | 这一页的 events、缺口、水位、游标 |
| 记录一次查询 | observations、entities 投影、capability_runs |
| 处理一个 reducer 输入 | obligation_inputs、obligations、obligation_history |
| 知识修订（K1/W1） | 知识新版本、替代关系、受影响 Watch 的重评工作；账号、项目与客体作用域参与索引 |
| 主动判断（W1/E2） | 记录所用知识/观测版本的 Decision、下一次唤醒和待投递的私人提醒；同一触发版本只产生一次效果 |
| 外发状态变化 | outbound_intents |
| 推送 | push_log（逐渠道保存投递状态；确认未送达时可重试，结果不明先对账。对账不支持时显示待核，避免重复打扰） |

SSE 事件在事务提交之后才发出。所以客户端看到的状态一定已经落库。

### 21.2 重启

- 每个流从自己的游标续传，回补起点向前重叠 60 秒，重复事件被主键吸收。
- reducer 输入有输入键，重复处理会被跳过，所以重启不会重复生成义务。
- 按持久化 Watch 和推迟记录恢复到期任务；对积压的同一触发版本合并。投递前核对知识版本与关注状态，已撤销、被替代或过期的计划先重评。
- 外发意图按 15.4 恢复。

### 21.3 时间

库里所有时间都是 UTC 的 ISO 字符串，显示时转成 +08:00。larkx 的时间是秒级（已测），观测时间是毫秒级。比较「观测晚于了结」这类先后关系时，以秒为单位，并且把相等视为「不晚于」，避免把同一秒内的旧状态当成新变化。

### 21.4 进程保活

launchd 的 KeepAlive 负责崩溃后重启。进程每分钟自检一次，推导队列积压超过 1,000 或内存超过 500 MB 时写告警日志，并在设置页显示（阈值是猜测值）。

## 22. 安全与隐私

- **只读边界。** 能力查询只能执行命令注册表里的语法，执行前再校验一次。注册表里没有任何写动词，这一点有测试保证。
- **写边界。** 以我身份的写操作只存在于连接器的 write 与 fallback 文件里，并且只能经过门禁的意图流程触发。chief 只能产生草稿。
- **本机边界。** API 只监听 127.0.0.1，校验 Host，写请求要令牌。
- **数据边界。** 原始归档、知识和个人账本保存在本机。查证、经批准的业务通信与模型调用各按账号和来源授权；l4 与 unknown 内容只路由至获批一方模型。通知按本人和渠道裁剪，P4 仅发布经授权的团队证据。没有遥测。
- **日志。** 日志只记 id、类型、耗时、错误类型，不记消息正文。
- **私有数据。** 回放包、gold 标注、评测报告都在 gitignore 的 `.gold/` 里，目录权限 0700。入库的测试样本都经过脱敏。提交信息里不出现同事姓名。
- **凭据。** bot 凭据在钥匙串里。larkx 的登录态由 larkx 自己管理，v2 不读不存。

## 23. 可观测性

- **结构化日志。** `~/.supamec/v2/logs/YYYY-MM-DD.jsonl`，每行含组件、事件、相关 id、耗时、错误类型。保留 14 天。
- **状态接口。** `/api/status` 给出每个连接器的连接状态、缺口、最近错误，每个能力的最近一次成功与错误，推导队列深度，今天的模型调用数与 token，今天的外发数。设置页直接展示。
- **入库延迟。** 每条实时事件记录从平台发生时间到入库的延迟，状态接口给出最近 1 小时的 p50 与 p95。
- **评测报告。** 每次评测一份 Markdown 加一份 JSON，按时间存放，可以前后对比。记忆报告列出场景、控制变量与知识修订、动作、唤醒时间和实际投递数（§20.7）。

## 24. 配置与运行

### 24.1 配置文件

`~/.supamec/v2/config.json`，启动时用 zod 校验，不合法就拒绝启动并说明哪个字段错了。示例如下。

```json
{
  "api": { "port": 7477 },
  "feishu": { "account": "work", "python": "/path/to/.lark-chat-venv/bin/python", "backfillHorizonDays": 14, "aliases": ["我的别名"] },
  "capabilities": { "enabled": ["bpm", "lark-approval", "security", "oncall", "scm", "codebase-mr"], "scmRepos": ["group/repo"] },
  "models": [{ "id": "first-party-model", "endpoint": "https://…", "keychain": "supamec-model", "firstParty": true }],
  "push": { "bot": { "keychain": "supamec-notify-bot" } },
  "limits": { "modelCallsPerDay": 2000 }
}
```

可变的偏好（推送时间、阈值、档位、Stop）不在配置文件里，而在数据库的 settings 表里，通过设置页修改。

### 24.2 命令

| 命令 | 作用 |
|---|---|
| `npm run core:start` | 前台启动 |
| `npm run core:test` | 常规测试 |
| `npm run core:typecheck` | 类型检查 |
| `npm run core:record -- --window …` | 录制回放包 |
| `npm run core:eval -- --bundle …` | 评测 |

### 24.3 首次运行

1. larkx 已登录时直接复用。未登录时运行 `npx lark-chat-login --account work --region feishu` 扫码。
2. 创建 `~/.supamec/v2/`，权限 0700，生成令牌。
3. 应用迁移。
4. 回补最近 14 天，能力开始调度。
5. launchd 安装 `com.supamec.v2`。

升级时只需要替换代码并重启，迁移在启动时自动应用。

## 25. 测试策略

- **好测试的标准。** 只通过公开接缝观察外部行为。不断言表结构、内部函数、提示词文本。同样的回放输入必须得到同样的结果。行为变了测试才失败，重构不应该让测试失败。
- **主接缝是引擎黑盒。** 输入是回放连接器、录制的能力响应、录制的模型响应、虚拟时钟。输出只看本地 API。覆盖义务发现与合并、查证与新鲜度、已处理识别、重开与防诈尸、推迟与唤醒、规则干跑与生效、外发门禁、推送分级与去重、输出契约。
- **连接器契约接缝。** 同一套契约测试跑回放连接器、larkx 连接器、lark-cli 连接器，P3 再跑 Slack 连接器。
- **适配器接缝。** 每个适配器用脱敏的真实 CLI 输出做黄金样本，校验解析结果与四类错误。
- **校验器单元测试。** 每条拒收规则一个样本。
- **SupaMec 原生客户端。** Swift DTO 用 Core 的相同夹具验证。原生 UI 联调覆盖账本 → 历史原文 → 决策解释 → 纠正 → 取消旧提醒、草稿版本与回显、断线重连与身份切换；测试收件端核对真实投递次数。
- **独立接入。** C7 由未实现内核的可信团队工程师按 C0 契约接入第七个只读能力，并让 SupaMec 通过已有详情呈现观测。
- **测试与评测分开。** 测试进 `npm run core:test`，必须确定、快速、不依赖私有数据。评测依赖私有回放包和真实模型，单独运行，是 P1 的退出依据。
- **先例。** 沿用 `node:test`、`node:assert/strict`、临时目录里的 `node:sqlite`。旧测试大多和实现耦合，不照抄它们的断言方式。

### 25.1 旧实现复用矩阵

T1 的回放连接器、虚拟 Clock、消息入档与目录、能力调度、HTTP 及内存 SSE 测试台构成 v2 起点（`b738c1c`）。T2 的录制器在 `82cc1a8`。两者与下表中的 v1 产品经验分开计量。T1 现有 12 项离线测试通过，覆盖的是测试输入范围；老缺口回补、冷实体查证、消息操作锚点、磁盘迁移和订阅竞态都有额外反例，任务归属见逐 PR 计划 A1。

下表的旧引擎路径相对仓库根，版本为 `559ef394`。F1 清理旧目录后仍可用 `git show 559ef394:<路径>` 定位。SupaMec 路径相对 A6 导入清单中的原工程。表中记录可移植的行为和所需改造，各 PR 在自己的公开接口上验收。

| 落点 | 旧实现及已有回归 | 移植边界与新增回归 |
|---|---|---|
| A4 卡片 | `engine/src/twin-v1/feishu-card-parser.ts:207` 的 `parseFeishuCardFromText` 解析标题、内容块、链接；`engine/test/v4-cards-cache-freshness.test.ts:138`、`:172` | 只将结构映射为规范 Change。保留未知模板和普通通知的事件；旧版的语气、被动通知分类和原始 JSON 不进入规范展示。用合成标题卡、嵌套块和未知模板对照实时／回放入口。 |
| K1 知识 | `engine/src/brain/reconciler.ts:32` 的防自我强化检查、`engine/src/knowledge.ts:658` 的标题行区间、`engine/skills/memory-ingest/SKILL.md:41` 的锚点要求；`engine/test/m1-foundation.test.ts:297`、`:370` | 移植“代写不能反证本人偏好”的纯判断。锚点绑定文档版本与项目；旧 Markdown 解析器只覆盖部分标题和围栏格式，模型生成的事实进入候选。明确项目决定、本人确认、候选、越权四类输入分别验收。 |
| W1 并发判断 | `engine/src/brain/epistemic-probes.ts:1429` 的租约世代和 `:1447` 的过期响应检查；`engine/test/epistemic-probes.test.ts:580` 将旧请求安排在新请求之后返回 | 将条件更新与决策、待执行输出的写入置于同一事务，投递前再核验版本。模拟旧 48h 查询延迟到 72h 纠正之后才返回，要求旧提醒取消、重启不复发。使用注入的 Clock 计算从灰度开始的实际经过时间。 |
| C7 观测 | `engine/src/brain/epistemic-probes.ts:351` 的递归字段排序、`:374` 的 SHA-256；`engine/test/epistemic-probes.test.ts:872` 的等价输入 | 适配器用公开 schema 交付具名字段。宿主按 schema 选择有业务含义的字段，再作确定性序列化和版本化摘要。保留数组顺序；隔离账号、能力实例和发布实体。延迟或对象键序变化保持摘要，阻断状态或灰度起点变化使摘要不同。 |
| D5 会话与证据 | `engine/src/brain/reader.ts:109` 的上下文能列出证据引用，但 `:130` 直接取当前 self 记录，`:136` 对整块标为本人确认；`engine/test/m1-foundation.test.ts:662` 有引用与拒答样例 | 通过 K1 的 owner／项目／时点读取契约组装响应，保留每项版本、出处及当时可见性。合成两个项目同名材料和一次后知修订，从会话及 Decision 两个入口验证无串用；受限正文也不经 SSE 泄露。 旧 `engine/src/twin-v1/types.ts:317` 的消息 ID、位置、时间与引文快照，以及 `http-handler.ts:891` 的精确定位检查可移入锚点投影；找不到原文时只呈现可见快照，禁止将会话末条冒充原话。 |
| E1 外发 | `engine/src/execute.ts:266` 的 `deriveFeishuIdempotencyKey` 把内部幂等键映射为平台 UUID；`engine/test/core.test.ts:633`、`engine/test/m2-twin-surfaces.test.ts:227` 覆盖稳定性与两端竞态 | 平台需要此键时在写连接器内转换；Core 按草稿版本、知识版本、最终受众绑定本人批准。同一批准重复提交只写一次；受众或依据变化需重审；回执未知时只对账。 `engine/src/execute.ts:227` 的编辑规范化与 `:3792` 写前版本复查、`engine/test/core.test.ts:1570` 的并发用例一并迁移。旧 `twin-v1/autonomy-v1.ts` 的回调 ID 只能记为已提交，未查实的发送或撤回仍等待对账。 |
| U1 原生证据 | SupaMec `native/Sources/ChatView.swift:564` 的会话详情面板，`test/NativeCheck.swift:262` 的详情交互夹具 | 复用 SwiftUI 面板和定位交互，内容由 D5 的 ref、事件锚点和知识版本提供。打开不在首屏的合成证据，再从原会话回到同一决定；受限文档只显示服务端允许的信息。 旧 Spy 的 `web-src/hooks/useViewportAnchor.ts:260` 提供翻页、图片解码时保住阅读位置的交互用例，由原生视图实现。 |
| U3 原生恢复 | SupaMec `native/Sources/Backend.swift:84`、`Inbox.swift:410` 的事件消费，`Application.swift:249` 的通知点击，`test/NativeCheck.swift:179` 的重连夹具 | 通知按 owner 游标补取，与 SSE 按提醒 ID 去重。旧点击仅取 chat，新协议携带 Decision。关闭客户端后生成只关联 Watch 的提醒，重开时只显示一次，点击打开其决策。 源自 Spy 的 `mac/Sources/SpyMac/Notifier.swift:54` 权限探测、`:119` 稳定通知标识、`:162` 移除通知可移入原生封装；点击动作进入详情。 |
| P2 研发证据 | `engine/src/brain/code-anchors.ts:42` 的代码块摘要、`:115` 的符号提取；`engine/test/m1-foundation.test.ts:545` 起覆盖行偏移、文件移动与删除 | 仅在已授权仓库、指定提交上验证源码引用；当前提交的重定位另记，历史决策保留原引用。用小型临时仓库测三种变更。研发任务、授权和真实执行由 P2 另定。 `engine/src/jobs/spec.ts:1460` 与 `engine/test/jobs.test.ts:1736`、`:2807` 提供已批准快照重启恢复及旧 runner 晚返回的用例。 |

**两个已复现的反例。** 在旧构建上用合成发布、内存 SQLite 和固定 UTC 时钟观察到以下差异，均可离线重现。

1. 在 T0+51h 首次写入 A 的 48h 约定，业务生效时间回填为 T0；在 T0+50h 调用 `listClaimsForEntity` 即返回该约定。`engine/src/brain/store.ts:939` 先按当前状态剔除撤回项，`:945` 只比较业务有效期。K1 须按当时已记录的版本及其生效／撤回历史读取。用同一假时钟分别验证 +50h 不可见、+51h 可重评、事后重放 +50h 仍不可见。
2. 向旧 `computeCanonicalFingerprint` 分别输入相同实体的 `durationMs=48h` 与 `72h`，得到相同摘要；把字段名改成 `policyHours` 则摘要不同。`engine/src/brain/epistemic-probes.ts:331` 按名字递归删除时长和观测时间。C7 只排除明确声明的采集耗时。知识协议中的等待时长属于 K1；W1 单独记录知识版本、判断时点、触发与 Watch 世代。即使业务观测摘要相同，到期或知识修订仍应唤醒 W1，新鲜度按独立的观测时间更新。

**旧引擎的其余边界。** `engine/src/brain/types.ts:12` 的全局信任排序、`loops.ts:18` 的固定工作时钟与 `engine/src/memory.ts:585` 的本机简报时段均不足以判断项目约定。`brain/cjk-fts.ts:62` 可保留为检索对照，授权与时间过滤先于检索；`brain/projector.ts:74` 仅检查引用标识，原文是否支持结论还需读取对应版本。`dream-engine.ts:73`、`migrator.ts:48`、`memory.ts` 的个人目录和旧库生命周期留在旧系统，`brain/index.ts:1` 仅是重导出。旧 `brain/eval-harness.ts:415` 衡量引用问答准确率和退化题数；G1 以 §20.7 的公开 Decision、时机和实投回执逐案放行，另外核验原账本、独立适配器接入和原生端。

**合成实测（2026-12-04）。** 在本地 `implement/personal-agent-v2` 分支，`core/tools/eval/product-runner.ts` 以独立空库驱动实际知识库、Watch、私人收件箱和手工草稿仓库。首次跑出两例纠正失败：旧草稿仍保留批准。把知识修订与草稿失效放入同一事务后，在原冻结输入上复验，固定案例 12/12、独立保留案例 5/5、知识开关配对 2/2。固定案例的 6 个应提醒窗口与 16 个应静默窗口均符合预期，保留案例相应为 3/3 与 3/3。这里的通知计数是实际写入本地本人收件箱的条数。合成中文条款和关注请求由两个限定格式的确定性提取器读取；真实工作流中的抽取质量、操作系统通知可达性与 G1 的本人标注仍须各自验收。

## 26. 实施计划摘要

逐 PR 的直接依赖、文件、验收框和切换步骤在[执行计划](v2-technical-plan.md)。波次如下。

| 波次 | 交付 |
|---|---|
| 1 | A1 内核与迁移机制、A2 录制、A6 SupaMec 原生交互定稿 |
| 2 | A3 脱敏样本、C0 只读执行器与扩展契约、D0 模型端口 |
| 3 | A4 规范化、C1–C6 适配器、D4 输出校验 |
| 4 | A5 冻结回放指标和配对样例、B1 读连接器 |
| 5 | D1 事件信号、K1 知识版本与摄入、B2 写、B3 回补 |
| 6 | D2 义务状态机 |
| 7 | D3 独立发现与对账、W1 关注条件与主动判断 |
| 8 | D5 本地 API、常驻进程与装配 |
| 9 | E1 发送门禁、E2 私人提醒和简报、E3 规则、U1 原生账本与证据 |
| 10 | E4 Chief、U3 原生生命周期、C7 可信工程师独立接入只读能力 |
| 11 | U2 决策解释、知识纠正、草稿与设置 |
| 12 | G1 同时核验账本退出线、配对消融、真实/保留集报告、独立适配器接入与桌面行为 |
| 13 | F1 验收放行后切换默认入口 |

P2–P4 复用 P1 的证据及受控写入接口。P2 把研发执行和交付挂回原话题；P3 引入第二种会话来源和并行候选；P4 先用两个成员验证组仓库中的 Task 归属和交付证据。共享任务通过稳定 ID 映射到各人本机的义务。权威状态取自远端接纳的组仓库提交，并发认领竞争同一版本，发起人离线仍可推进；个人文档、私聊和知识按实际受众裁剪。

## 27. 风险与待决事项

### 27.1 风险

| 风险 | 影响 | 应对 | 在哪里验证 |
|---|---|---|---|
| larkx 无法用 `oc_` 查会话 | 卡片里的会话链接、降级发送、lark-cli 补洞对不上会话 | 保留两个命名空间，仅采用经核验的对应关系（7.3） | B1/B3 |
| 「指向我」范围漏掉群里的请求 | 召回不足 | 用信号召回量化，必要时扩大范围或对重要群全量分类 | D1 |
| 识别器覆盖不全 | 新模板的卡片进入「未识别」 | 评测报告列出未识别模板前 20 名，逐个补识别器 | D1、G1 |
| Oncall 查询太慢 | 新鲜度达不到 5 分钟 | 拉长超时、降低频率，P0 工单改为由卡片触发单实体查询 | C4 |
| 安全风险 `--mine` 不可用 | 发现查询返回过多 | 改为全量列出后按负责人过滤 | A2、C3 |
| 回显延迟长 | 外发长时间停在 submitted | reconcile 兜底，UI 显示「确认中」 | B2 |
| gold 标注把握低 | 评测数字不可信 | 49 条 low 与 medium 由你确认后再跑 G1 | G1 |
| 观测与事件增长 | 库变大，查询变慢 | 观测只记变化，A1 的性能框测 10 万事件下的 p95 | A1、C0 |

### 27.2 待你决定

2026-12-04 已确定的私人主动性、项目文档知识使用和可信团队扩展边界见文首。本表 Q1–Q8 沿用原编号，分别处理其余未决事项。

| # | 问题 | 建议 |
|---|---|---|
| Q1 | P1 退出线是否提高到必须处理召回 ≥ 90%、P0 召回 100%、已处理误报 0 | 提高。豆包基线只有 18/33 |
| Q2 | 是否在 SupaMec 评审入口加 gold 确认按钮，写回 `.gold` | 加。33 条需处理里 28 条把握为 low（已测） |
| Q3 | 分类、chief、草稿用哪个模型端点 | P1 只配置一方模型，所有调用天然合规。需要你给出端点和模型名 |
| Q4 | P0 私信用哪个 bot | 需要你指定一个你自己的通知 bot 和凭据 |
| Q5 | 我手动了结后系统仍显示活跃时怎么办 | 保持 done，标「系统仍未关闭」，不重开，不推送 |
| Q6 | F1 时 `ear/` 与 `vendor/` 怎么处理 | `ear/` 随旧代码删除，需要时从 tag 恢复。`vendor/integrations` 确认无引用后删除 |
| Q7 | IM 服务端交叉核对按 Source 实现，而不是 spec 写的能力适配器 | 按 Source。它产出消息，不产出实体状态 |
| Q8 | P1 是否通过 Python 桥支持「标为已读」和「回个表情」 | 支持。回个「收到」表情是比发消息更轻的回应，适合很多请求 |

另外两件事只有你能做。给 lark-cli 授权 `approval:task:read` 与 `approval:instance:read`。确认 gold 中 49 条 low 与 medium 的标注。

### 27.3 尚未证实

- SDK 0.3.0 的历史接口实测拒绝 `oc_`；安全的跨来源别名对应仍依赖 B1/B3 取证。
- listen 是否推送撤回和表情事件（未知，B1）。
- 机器人识别的三步规则误判率（推断，A4）。
- `security-fde risk list --mine` 是否可用（未知，A2）。
- Oncall 正常查询的延迟（只测过 `--help`，45 秒超时）。
- 录制器从未真实运行过（A2 是第一次）。
- larkx 发送后的回显延迟（未测，B2）。
- 文中所有标「猜测」的阈值，在对应 PR 首测后用实测值替换。
